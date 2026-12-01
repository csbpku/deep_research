// 启动期 env 校验。规则见 docs/contracts/env-and-scripts.md §2 + §7。
//
// 命名规则（§4）：全大写下划线；时间量带完整单位后缀。
// 这里只解析 apps/web 自己关心的变量；ai-engine 的 secret（Tavily / Anthropic /
// OpenAI）禁止出现在 web 进程（env-and-scripts.md §2 "禁止"）。
//
// 校验失败必须立即抛出，不允许静默退化。OAuth provider 均为可选；
// 未配置的 provider 不会出现在登录页。Google-only 模式仍要求 Google 凭证。

import { z } from 'zod';
import { DEFAULT_BOOTSTRAP_ADMIN_EMAIL } from './auth/invitation';

const csvDomains = z
  .string()
  .default('')
  .transform((s) =>
    s
      .split(',')
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean),
  );

const positiveInt = z
  .string()
  .transform((s) => Number(s))
  .pipe(z.number().int().positive());

const positiveNumber = z
  .string()
  .transform((s) => Number(s))
  .pipe(z.number().positive());

const betaDownloadUrl = z
  .string()
  .refine((value) => {
    if (value === '') return true;
    try {
      const protocol = new URL(value).protocol;
      return protocol === 'http:' || protocol === 'https:';
    } catch {
      return false;
    }
  }, 'READING_EXTENSION_BETA_URL must be an HTTP(S) URL');

/** apps/web env schema —— 与 docs/contracts/env-and-scripts.md §2 对齐 */
const webEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),

    DATABASE_URL: z
      .string()
      .min(1, 'DATABASE_URL is required')
      // 形状校验；不强制解析具体驱动，避免 web 进程耦合 PG 版本。
      .refine((s) => /^postgres(ql)?:\/\//.test(s), 'DATABASE_URL must be a postgres:// URL'),

    NEXTAUTH_URL: z.string().url('NEXTAUTH_URL must be a URL').default('http://localhost:3000'),
    NEXTAUTH_SECRET: z
      .string()
      .min(8, 'NEXTAUTH_SECRET must be at least 8 chars; rotate in real deployments'),

    AI_ENGINE_URL: z.string().url('AI_ENGINE_URL must be a URL').default('http://localhost:4000'),

    // Beta Reader distribution. Prefer a release/object-storage URL in
    // production; a mounted path is useful for self-hosted deployments.
    READING_EXTENSION_BETA_URL: betaDownloadUrl.default(''),
    READING_EXTENSION_BETA_PATH: z.string().default(''),
    READING_EXTENSION_BETA_VERSION: z
      .string()
      .regex(/^[A-Za-z0-9._-]+$/, 'READING_EXTENSION_BETA_VERSION contains unsupported characters')
      .default('0.2.2'),
    READING_EXTENSION_BETA_SHA256: z
      .string()
      .refine(
        (value) => value === '' || /^[a-f0-9]{64}$/i.test(value),
        'READING_EXTENSION_BETA_SHA256 must be a SHA-256 hex digest',
      )
      .default(''),

    GOOGLE_CLIENT_ID: z.string().default(''),
    GOOGLE_CLIENT_SECRET: z.string().default(''),
    GITHUB_CLIENT_ID: z.string().default(''),
    GITHUB_CLIENT_SECRET: z.string().default(''),
    // Compatibility mode: removes password and GitHub authentication surfaces.
    AUTH_GOOGLE_ONLY: z.enum(['0', '1']).default('0').transform((value) => value === '1'),
    // Team-internal deployment: new accounts must be pre-created by an Admin.
    // Defaults to closed so a fresh clone cannot silently expose public signup;
    // set to 0 only when a deployment intentionally serves open registration.
    AUTH_BETA_MODE: z.enum(['0', '1']).default('1').transform((value) => value === '1'),
    AUTH_EMAIL_VERIFICATION: z.enum(['0', '1']).default('0').transform((value) => value === '1'),
    SMTP_HOST: z.string().default(''),
    SMTP_PORT: positiveInt.default('587'),
    SMTP_SECURE: z.enum(['0', '1']).default('0').transform((value) => value === '1'),
    SMTP_USER: z.string().default(''),
    SMTP_PASSWORD: z.string().default(''),
    SMTP_FROM: z.string().default(''),
    ALLOWED_EMAIL_DOMAINS: csvDomains,
    AUTH_INVITE_CODE: z.string().default(''),
    // Temporary emergency switch for IP/HTTP-only deployments. Keep disabled
    // once the public HTTPS endpoint is available again.
    AUTH_ALLOW_INSECURE_HTTP: z.enum(['0', '1']).default('0').transform((value) => value === '1'),
    BOOTSTRAP_ADMIN_EMAIL: z.string().default(DEFAULT_BOOTSTRAP_ADMIN_EMAIL),

    MAX_UPLOAD_SIZE_MB: positiveInt.default('5'),
    TIME_VALUE_USD_PER_HOUR: positiveNumber.default('50'),

    // P1-A2: shared service token used by Web BFF when calling ai-engine.
    // Required in production; in development/test we fall back to a stub so
    // local mocks don't need a real secret. Production deployments MUST set
    // this — see docs/archive/2026-09-08-p1-plan.md §"P1-A2" and infra/.env.example.
    INTERNAL_SERVICE_TOKEN: z.string().default(''),
  })
  .passthrough() // Next.js 注入大量内部 env keys；只校验已知变量，放过未知 key
  .superRefine((env, ctx) => {
    if (env.AUTH_GOOGLE_ONLY && (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['GOOGLE_CLIENT_ID'],
        message: 'Google OAuth credentials are required when AUTH_GOOGLE_ONLY=1',
      });
    }
    if (env.AUTH_EMAIL_VERIFICATION) {
      if (!env.SMTP_HOST) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['SMTP_HOST'], message: 'SMTP_HOST is required when AUTH_EMAIL_VERIFICATION=1' });
      }
      if (!env.SMTP_FROM) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['SMTP_FROM'], message: 'SMTP_FROM is required when AUTH_EMAIL_VERIFICATION=1' });
      }
      if (Boolean(env.SMTP_USER) !== Boolean(env.SMTP_PASSWORD)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['SMTP_USER'], message: 'SMTP_USER and SMTP_PASSWORD must be configured together' });
      }
    }
  });

export type WebEnv = z.infer<typeof webEnvSchema>;

/**
 * 解析并校验 process.env；启动期失败立即抛错。
 *
 * 调用方：apps/web/src/lib/auth/config.ts、任何读取 env 的代码。
 * 注意：Next.js dev 模式下 .env 变化会触发模块重载；调用一次即可。
 */
export function parseWebEnv(source: NodeJS.ProcessEnv = process.env): WebEnv {
  const result = webEnvSchema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join('.') || '<root>'}: ${i.message}`)
      .join('\n');
    // 直接抛错并退出。Next.js dev 会显示堆栈，方便开发者定位 .env 缺什么。
    throw new Error(`Invalid apps/web environment:\n${issues}`);
  }
  return result.data;
}

// 启动期解析一次。如果失败进程会在这里崩；这是设计目标（env-and-scripts.md §7）。
// 注意：vitest 在测试环境会替换 process.env；测试里请使用 parseWebEnv(env) 显式传入。
let _cached: WebEnv | null = null;

/**
 * 解析后的 env 单例。生产路径上等于 `parseWebEnv()`，但允许测试在 setup 阶段
 * 注入一个 process.env stub（vitest 内部不会污染模块顶层副作用）。
 */
export function getWebEnv(): WebEnv {
  if (!_cached) _cached = parseWebEnv();
  return _cached;
}

// 模块顶层立即解析（仅在非测试环境）。在 vitest 里通常 NODE_ENV=test 且缺关键 env，
// 因此加 NODE_ENV 判断跳过顶层解析；测试与运行时代码统一走 getWebEnv() / parseWebEnv()。
if ((process.env.NODE_ENV ?? 'development') !== 'test') {
  _cached = parseWebEnv();
}

/** 提取邮箱域名（@ 后的小写串）。空 email / 空本地部分返回 ''。 */
export function emailDomain(email: string): string {
  if (typeof email !== 'string' || email.length === 0) return '';
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1) return '';
  return email.slice(at + 1).toLowerCase();
}
