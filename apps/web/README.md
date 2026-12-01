# apps/web — Web 应用、BFF 与 Prisma

Next.js 15 App Router 应用，负责页面、认证授权、Web BFF、搜索/内容工作流和 Prisma 数据访问。跨运行时契约以根目录 `docs/contracts/`、`packages/shared/` 和 `apps/web/prisma/schema.prisma` 为准。

## 当前能力

- 页面：技术雷达与详情、主题、研究库/知识卡片、文件导入、AI 调研、搜索、登录和 Admin。
- AI 调研：研究稿、快速判断、Slides 提纲、独立网页简报；深度任务会展示实际证据进度，运行中/部分完成的研究稿可读但仍受事实审核和发布门禁约束。
- 雷达阅读：摘要先行并直接进入原文阅读插件；默认 browser 模式同步时可能临时抓取来源正文用于摘要和评分，但不持久化全文或创建后续 enrichment，历史/显式 legacy enrichment 的审核状态仍单独展示，日报生成链路已移除。
- API：researches、knowledge、imports、radar、shares、search、AI research、chat session/message、auth、admin 与 `/api/reading/*` routes；阅读接口支持按需翻译、原文上下文解读/追问、一次性授权码 + PKCE、流式回答和显式保存摘录草稿。
- 基础设施：NextAuth JWT + scrypt 邮箱密码登录、可选 Google OAuth（生产可切换 Google-only）、角色/owner 权限 helper、统一错误响应、结构化脱敏日志、TanStack Query、Prisma；开发环境默认使用 `.next-dev`，隔离构建可用 `NEXT_DIST_DIR`。

## 目录

```text
apps/web/
├── prisma/                 # schema、migrations、seed、preflight smoke
├── src/app/                # App Router 页面和 api/* BFF routes
├── src/components/         # 共享 UI 与交互组件
├── src/lib/                # auth、db、env、errors、logging、radar、search、chat BFF
└── src/types/              # NextAuth 类型扩展
```

## 本地开发

从仓库根目录执行：

```bash
pnpm install
pnpm --filter @deep-research/web exec prisma validate
pnpm db:generate
pnpm dev:web                 # http://localhost:3000
```

首次启动前，在仓库根目录执行 `./scripts/setup.sh --quick`（或准备好 `.env` 后执行 `pnpm db:deploy`），确保 PostgreSQL 已在 `localhost:5432` 运行。setup 会自动补齐默认雷达源；手工只执行 migration 时，可运行 `pnpm --filter @deep-research/web bootstrap:radar`。若使用 launchd 常驻 Web，则先执行 `pnpm --filter @deep-research/web build`，因为模板启动的是 `next start` 而不是开发服务器。

数据库 schema 和 migration 是共享契约；除非任务明确授权，不创建、修改或执行 migration。

## 验证

```bash
pnpm --filter @deep-research/web typecheck
pnpm --filter @deep-research/web test
pnpm --filter @deep-research/web build
```

不要在 README 固化测试数量；以当前命令输出和 CI 为准。

## 登录

1. 默认是团队内部部署：`AUTH_BETA_MODE` 默认为 `1`，新账号必须先由 Admin 在“成员”页加入邮箱白名单，密码注册与 OAuth 首次开户都会执行同一检查。需要开放公开注册时显式设置 `AUTH_BETA_MODE=0`。`ALLOWED_EMAIL_DOMAINS` 仅作为旧激活接口的兼容配置。设置 `AUTH_GOOGLE_ONLY=1` 可关闭密码和 GitHub 登录，仅保留 Google。
2. 设置 `AUTH_EMAIL_VERIFICATION=1` 后，密码注册必须先完成 6 位邮箱验证码校验；同时配置 `SMTP_HOST`、`SMTP_PORT`、`SMTP_SECURE`、`SMTP_FROM`，需要认证的 SMTP 再配置 `SMTP_USER` 与 `SMTP_PASSWORD`。验证码 10 分钟有效、60 秒后可重发，最多尝试 5 次。
3. 密码使用 Node `crypto.scrypt` 哈希保存；最小长度为 12 个字符。
4. `BOOTSTRAP_ADMIN_EMAIL` 默认是 `shaobo.chen@shopee.com`；该邮箱首次注册或通过 OAuth 登录时会获得 Admin 角色。
5. Google 和 GitHub OAuth 都是可选 provider；回调 URI 分别是 `{NEXTAUTH_URL}/api/auth/callback/google` 和 `{NEXTAUTH_URL}/api/auth/callback/github`。Google-only 模式要求 `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`。
6. 公网使用邮箱密码登录前必须启用 HTTPS；HTTP 只适合本机或受控内网联调。

## Radar bootstrap

`apps/web/scripts/bootstrap-radar-sources.ts` 是安装和容器启动共用的幂等入口。它会补齐 `DEFAULT_RADAR_SOURCES` 中缺失的固定 ID，不会更新已存在的 `radar_sources` 行；管理员可以继续在控制台调整启停和配置。

## 边界

- AI adapter、worker、抓取与长任务执行位于 `packages/ai-engine/`，不要放入 Next.js 请求进程。
- 错误码、状态和 schema 变更必须同步对应契约与跨语言镜像。
- 历史周交付记录只作为证据，不替代当前代码、测试与本 README。
