// NextAuth v5 配置 —— 密码登录 / Google / GitHub OAuth + JWT 策略。
//
// 关键决策（Week 1 复评 ADR 0002 + 当前 schema freeze）：
//   - schema 已 freeze，且**没有** Account / Session / VerificationToken 表。
//   - @auth/prisma-adapter 需要这三张表，接入会违反「不许改 schema」约束。
//   - 因此 NextAuth 使用 JWT strategy（无 DB adapter），用户身份在 jwt callback
//     里读 DB 注入；session callback 把 id / role / disabledAt 透传到 session.user。
//   - signIn callback 做邮箱 allowlist + disabledAt 双重校验，未通过直接 false，
//     NextAuth 会跳到 ?error=AccessDenied 页面。
//
// 正式 password Credentials provider 使用数据库里的 scrypt 哈希。
// E2E 模式（process.env.E2E === '1'）额外启用 e2e-credentials，方便 Playwright 注入 session。
//
// 注意：env 解析在 lib/env.ts 完成；本文件只引用 getWebEnv()。

import NextAuth, { type NextAuthConfig } from 'next-auth';
import Credentials from 'next-auth/providers/credentials';
import GitHub from 'next-auth/providers/github';
import Google from 'next-auth/providers/google';
import { getWebEnv } from '../env';
import { prisma } from '../db';
import { canEstablishSession } from './allowlist';
import { verifyPassword } from './password';
import { isBootstrapAdminEmail } from './invitation';
import { canCreateAccountInBeta } from './beta-access';
import { log } from '../log';
import { isOAuthEmailTrusted } from './oauth-email';
import { isProductionAuthAllowed } from './transport';
import { canUseE2EProvider, isAllowedE2EIdentity } from './e2e-access';

const isE2E = process.env.E2E === '1';

export const authConfig: NextAuthConfig = {
  providers: [
    ...(getWebEnv().AUTH_GOOGLE_ONLY
      ? []
      : [
          Credentials({
            id: 'password',
            name: 'Email and password',
            credentials: {
              email: { label: 'Email', type: 'email' },
              password: { label: 'Password', type: 'password' },
            },
            async authorize(credentials, request) {
              const env = getWebEnv();
              if (!isProductionAuthAllowed(request.headers, env.NODE_ENV, request.url, env.AUTH_ALLOW_INSECURE_HTTP)) return null;
              const email = (credentials?.email as string | undefined)?.trim().toLowerCase();
              const password = credentials?.password as string | undefined;
              if (!email || !password) return null;
              const u = await prisma.user.findUnique({ where: { email } });
              if (!u || !u.passwordHash || !canEstablishSession(u)) return null;
              if (!(await verifyPassword(password, u.passwordHash))) return null;

              return {
                id: u.id,
                email: u.email,
                name: u.name,
                role: u.role,
                image: u.avatarUrl,
                disabledAt: u.disabledAt,
              };
            },
          }),
        ]),
    ...(isE2E
      ? [
          Credentials({
            id: 'e2e-credentials',
            name: 'E2E Test Login',
            credentials: {
              email: { label: 'Email', type: 'email' },
              role: { label: 'Role', type: 'text' },
              e2eToken: { label: 'E2E token', type: 'password' },
            },
            async authorize(credentials, request) {
              const email = (credentials?.email as string | undefined)?.toLowerCase();
              const role = (credentials?.role as 'member' | 'admin' | undefined) ?? 'member';
              const allowed = canUseE2EProvider({
                nodeEnv: process.env.NODE_ENV,
                requestUrl: request.url,
                suppliedToken: credentials?.e2eToken as string | undefined,
                expectedToken: process.env.E2E_CREDENTIALS_TOKEN,
              });
              if (!allowed || !email || !isAllowedE2EIdentity(email, role)) return null;
              const accountRole = role;
              const u = await prisma.user.upsert({
                where: { email },
                create: { email, name: email.split('@')[0], role: accountRole },
                update: { name: email.split('@')[0], role: accountRole },
              });
              if (!canEstablishSession(u)) return null;
              return {
                id: u.id,
                email: u.email,
                name: u.name,
                role: u.role,
                image: u.avatarUrl,
                disabledAt: u.disabledAt,
              };
            },
          }),
        ]
      : []),
    // 本地 quick / UI-only 模式允许两个凭证都为空；此时不注册 Google provider，
    // /signin 会展示“登录未配置”状态，页面和 health endpoint 不会 500。
    ...(getWebEnv().GOOGLE_CLIENT_ID && getWebEnv().GOOGLE_CLIENT_SECRET
      ? [
          Google({
            clientId: getWebEnv().GOOGLE_CLIENT_ID,
            clientSecret: getWebEnv().GOOGLE_CLIENT_SECRET,
            // 强制提供 email + profile；allowlist 校验依赖 email
            authorization: {
              params: {
                prompt: 'consent',
                access_type: 'offline',
                scope: 'openid email profile',
              },
            },
          }),
        ]
      : []),
    ...(getWebEnv().AUTH_GOOGLE_ONLY
      ? []
      : getWebEnv().GITHUB_CLIENT_ID && getWebEnv().GITHUB_CLIENT_SECRET
        ? [
            GitHub({
              clientId: getWebEnv().GITHUB_CLIENT_ID,
              clientSecret: getWebEnv().GITHUB_CLIENT_SECRET,
              authorization: {
                params: {
                  scope: 'read:user user:email',
                },
              },
            }),
          ]
        : []),
  ],
  // JWT session；详见文件头注释。maxAge 与 cookie 名走 NextAuth 默认。
  session: { strategy: 'jwt', maxAge: 60 * 60 * 24 * 7 },
  trustHost: true,
  pages: {
    signIn: '/signin',
    error: '/signin',
  },
  callbacks: {
    /**
     * OAuth callback 进入前的校验。返回 false → NextAuth 跳到 ?error=AccessDenied。
     *
     * 所有登录方式都要求邮箱可用；被禁用账号拒绝建立新 session。
     */
    async signIn({ user, profile, account }) {
      const email = user.email ?? profile?.email ?? null;
      if (!email) {
        log.warn('auth.signin', 'no email in profile', { provider: account?.provider });
        return false;
      }
      // 按邮箱关联账号前必须确认 IdP 已验证该邮箱，否则可被未验证邮箱接管他人账号。
      if (!(await isOAuthEmailTrusted({
        provider: account?.provider,
        email,
        profile: profile as { email_verified?: unknown } | null | undefined,
        accessToken: account?.access_token ?? null,
      }))) {
        log.warn('auth.signin', 'oauth email not verified', { provider: account?.provider });
        return false;
      }
      const env = getWebEnv();
      // 已存在用户：检查 disabledAt；不存在用户：交给下面的 jwt callback 首次创建。
      const existing = await prisma.user.findUnique({ where: { email: email.toLowerCase() } });
      if (!canEstablishSession(existing)) {
        log.warn('auth.signin', 'account disabled', { email: email.toLowerCase() });
        return false;
      }
      if (!canCreateAccountInBeta({
        betaMode: env.AUTH_BETA_MODE,
        email: email.toLowerCase(),
        existingUser: existing,
        bootstrapAdminEmail: env.BOOTSTRAP_ADMIN_EMAIL,
      })) {
        log.warn('auth.signin', 'account not invited during beta', {
          email: email.toLowerCase(),
          provider: account?.provider,
        });
        return false;
      }
      // 记录 IdP 供 jwt callback 的 upsert 写入 oauthProviders（不额外访问 DB）。
      const provider = account?.provider;
      if (provider === 'google' || provider === 'github') {
        const known = existing?.oauthProviders ?? [];
        (user as { oauthProviders?: string[] }).oauthProviders = known.includes(provider)
          ? known
          : [...known, provider];
      }
      return true;
    },

    /**
     * JWT 注入。每当新 session 创建或现有 token 触发刷新时调用。
     * 首次登录（user 非空）时从 DB 读 user 注入 uid/role/disabledAt。
     * 后续请求（user 为空）也再读一次 DB，让 admin 设的 disable 立即生效。
     */
    async jwt({ token, user, account }) {
      const env = getWebEnv();
      if (user?.email) {
        // 首次登录；upsert User（不在 signIn 内做是为了让 signIn 失败时 DB 干净）
        const email = user.email.toLowerCase();
        const provider = account?.provider;
        const isOAuth = provider === 'google' || provider === 'github';
        const oauthProviders = isOAuth
          ? ((user as { oauthProviders?: string[] }).oauthProviders ?? [provider])
          : undefined;
        const u = await prisma.user.upsert({
          where: { email },
          create: {
            email,
            name: user.name ?? email.split('@')[0],
            avatarUrl: user.image ?? null,
            ...(oauthProviders ? { oauthProviders } : {}),
            role: isBootstrapAdminEmail(email, env.BOOTSTRAP_ADMIN_EMAIL) ? 'admin' : 'member',
          },
          update: {
            name: user.name ?? undefined,
            avatarUrl: user.image ?? undefined,
            ...(oauthProviders ? { oauthProviders: { set: oauthProviders } } : {}),
            role: isBootstrapAdminEmail(email, env.BOOTSTRAP_ADMIN_EMAIL) ? 'admin' : undefined,
          },
        });
        token.uid = u.id;
        token.role = u.role;
        token.disabledAt = u.disabledAt ? u.disabledAt.toISOString() : null;
        token.email = email;
        token.envHash = envHash(env);
      } else if (typeof token.uid === 'string') {
        // 后续请求；重新读一次 user（admin 禁用立即生效；性能开销可接受）
        const u = await prisma.user.findUnique({
          where: { id: token.uid },
          select: { id: true, role: true, disabledAt: true },
        });

        // W9 安全复审修订：envHash 此前写入 JWT 但从不校验。
        // secret / GOOGLE_CLIENT_ID 轮换后旧 JWT 继续有效直到 7 天自然过期。
        // 现在在每次后续请求上比对；env 变化 → 立即失效登出。
        if (token.envHash && token.envHash !== envHash(env)) {
          return null as unknown as typeof token;
        }

        if (!u) {
          // user row 缺失（不应发生）；清空 token 触发登出
          return null as unknown as typeof token;
        }
        token.role = u.role;
        token.disabledAt = u.disabledAt ? u.disabledAt.toISOString() : null;
        if (!isAccountActiveForSession(u.disabledAt)) {
          // 已被禁用；返回 null 让 NextAuth 终止 session
          return null as unknown as typeof token;
        }
      }
      return token;
    },

    /**
     * 把 token 里的字段复制到 session.user，方便 BFF 用 session.user.id / .role。
     * disabledAt 透传是为了让 getCurrentUser() 在 helper 里再次校验（避免 jwt 阶段漏判）。
     *
     * JWT 策略下，session callback 拿到的是 { session, token }；user 字段仅 database 策略可用。
     */
    async session({ session, token }) {
      if (typeof token.uid === 'string') session.user.id = token.uid;
      if (token.role === 'admin' || token.role === 'member') session.user.role = token.role;
      session.user.disabledAt = (token.disabledAt as string | null) ?? null;
      if (typeof token.email === 'string') session.user.email = token.email;
      return session;
    },
  },
  events: {
    async signIn(message) {
      log.info('auth.signin', 'session established', {
        provider: message.account?.provider,
        isNewUser: Boolean(message.isNewUser),
        userId: typeof message.user?.id === 'string' ? message.user.id : undefined,
      });
    },
    async signOut(message) {
      const userId =
        'token' in message && message.token && typeof message.token.uid === 'string'
          ? message.token.uid
          : undefined;
      log.info('auth.signout', 'session ended', { userId });
    },
  },
};

function isAccountActiveForSession(disabledAt: Date | null): boolean {
  return disabledAt === null;
}

function envHash(env: {
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  NEXTAUTH_SECRET: string;
  AUTH_GOOGLE_ONLY: boolean;
}): string {
  // 把认证关键字段拼成短 hash，env 变化时让旧 token 失效；避免 secret 轮换后旧 JWT 残留。
  // 这里只用 env 字段，不引入 hash 库，保持依赖最小。
  let h = 0;
  const s =
    env.GOOGLE_CLIENT_ID +
    '|' +
    env.GOOGLE_CLIENT_SECRET +
    '|' +
    env.GITHUB_CLIENT_ID +
    '|' +
    env.GITHUB_CLIENT_SECRET +
    '|' +
    env.NEXTAUTH_SECRET +
    '|' +
    (env.AUTH_GOOGLE_ONLY ? 'google-only' : 'password');
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return String(h);
}

export const { handlers, auth, signIn, signOut } = NextAuth(authConfig);
