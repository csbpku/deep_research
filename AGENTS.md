# Project Agent Guide

## Project

Personal technical-research platform: radar discovery, topic follow-up, saved research, imports, AI research, search, sharing, and admin workflows.

## Run And Verify

- Install: `pnpm install`
- Web: `pnpm dev:web` (`http://localhost:3000`)
- AI engine: `pnpm dev:ai` (`http://localhost:4000`)
- Generate Prisma client: `pnpm db:generate`
- Typecheck: `pnpm typecheck`
- Tests: `pnpm test`
- Python quality gates: `cd packages/ai-engine && uv run ruff check . && uv run mypy ai_engine tools`

## Stack

- Next.js 15, React 19, TypeScript, Vitest, Tailwind, NextAuth, Prisma
- Python 3.11, FastAPI, Pydantic, psycopg, pytest, ruff, mypy
- PostgreSQL 16; pnpm workspace + uv

## Layout And Conventions

- `apps/web/`: pages, BFF routes, auth, Prisma client, and Web tests
- `packages/ai-engine/`: adapters, workers, radar ingestion, job runner, chat API, and Python tests
- `packages/shared/`: cross-runtime states, errors, and schemas; keep TypeScript and Python mirrors aligned
- `apps/web/prisma/`: shared database contract; schema or migration changes require explicit review
- `docs/contracts/`: API, state, error, metric, and environment contracts (including [`docs/contracts/database-triggers.md`](./docs/contracts/database-triggers.md))
- `docs/CODEBASE_MAP.md`: 新工程师 1 页架构导航（活跃路径 vs 可选/遗留路径、命名对照、常见改动入口）
- `docs/TECHNICAL_OVERVIEW.md`: 当前技术方案、运行拓扑和本地/生产服务边界
- `packages/ai-engine/ai_engine/settings.py` & `server/workers.py`: Python 运行时配置与后台 worker 注册表
- `docs/PROJECT_STATUS.md`: 本地维护记录；按 `.gitignore` 忽略。若已被 Git 跟踪，需先解除索引跟踪才不会随提交发布
- `docs/weekly/`: 本地历史交付证据；按 `.gitignore` 忽略。若已被 Git 跟踪，需先解除索引跟踪才不会随提交发布
- Web 与 Reader 共用 `packages/design-system` 的 MUI/Emotion 主题与生成 CSS；基础 token 修改后运行生成器及 `--check`，不维护第二套色值。Web 使用 Next 15 MUI SSR cache，生产 `/mui-demo` 返回 404。
- Preserve unrelated working-tree changes. Do not delete branches, worktrees, reports, caches, or temporary artifacts without post-report user confirmation.

## Branch And Release Workflow

- Stable baseline is GitHub `origin/main`. Read [`CONTRIBUTING.md`](./CONTRIBUTING.md) before development, merging or publishing.
- Start each task with `git fetch origin`, then create a short-lived `codex/<task>` branch from `origin/main`; do not reuse a historical task branch or develop directly on `main`.
- Different computers use separate clones and synchronize through GitHub branches/PRs. Same-machine parallel tasks use separate worktrees; do not switch another agent's working checkout.
- Commit only task changes, push the task branch and open a PR targeting `main`. CI must pass before merging; preserve unrelated changes and report authentication or CI failures explicitly.
- Merging `main` triggers the CI/release path; `scripts/ci-changed-paths.sh` classifies changes as `documentation`, `ci-only`, or `deployable`, with skips and exceptions described below and in [`CONTRIBUTING.md`](./CONTRIBUTING.md). Markdown shipped in the Reader Beta bundle counts as deployable; detection failures run the full path. Obtain explicit authorization for merge/release; creating a PR or passing CI does not authorize deployment. Once authorized, follow CI → merge → Actions deploy → production verification without asking again.
- Normal releases use GitHub Actions and immutable commit-SHA images. A request to deploy/release authorizes this CI path, not a bypass. Direct VPS/source-snapshot releases require explicit exceptional authorization and must be reconciled back into a PR; report pushed, merged, deployed and live-verified states separately.
- Delete task branches/worktrees only after reporting the result and receiving cleanup confirmation.

## Production VPS Access

- Production VPS (US SFO3, 1 vCPU / 2 GB; host IP stored only in GitHub `production` Environment `VPS_HOST` and private operator inventory, not tracked in Git): use `deploy` with `~/.ssh/deep-research-actions` for deployment operations; this key is also the one installed in `/home/deploy/.ssh/authorized_keys` and the account can run Docker.
- Use `root` with `~/.ssh/digitalocean` only for root-level server administration. Verify authentication at the time of use and report failures; a documented key path does not guarantee access.
- The previous SG VPS was destroyed on 2026-12-14. Its former IP is no longer a managed deployment or rollback target; do not connect to it. Disaster recovery requires a verified backup and a newly provisioned host.
- Do not interchange these key/user pairs. `digitalocean` with `deploy` fails because that public key is not authorized for the `deploy` account.

## Current State

- **入口文档**：[`docs/TECHNICAL_OVERVIEW.md`](./docs/TECHNICAL_OVERVIEW.md) — 当前技术方案；本地维护记录见 `docs/PROJECT_STATUS.md`（忽略、不发布），文档分层见 [`docs/README.md`](./docs/README.md)。
- `main` 已包含 Hugging Face 可配置请求源、Zread 限流恢复、enrichment 限流隔离、可选 browser-review profile 和 HTTP UUID 兼容；当前实现以 [`docs/TECHNICAL_OVERVIEW.md`](./docs/TECHNICAL_OVERVIEW.md) 与代码为准，发布与线上事实以经核验的当前运行证据为准；内部证据留在本地维护记录。
- AI engine: `DirectResearchAdapter` is primary, `FakeAdapter` is the test/CI fallback. Canonical LLM slots 是 `<provider>:<model>` 形式的 `RESEARCH_LLM` / `UTILITY_LLM` / `FALLBACK_LLM`（fallback 兼容读取旧名 `LLM_FALLBACK_LLM`；`SMART_LLM` 等旧槽位仅作旧配置兼容镜像，派生逻辑见 `ai_engine/llm/config.py`）；`scripts/setup.sh` discovers `/models` and writes the selected model to the canonical slots, while `--quick`/fake uses `anthropic:deepseek-v4-flash`. Heavy calls prefer `*_HEAVY` credentials and fall back to the light pair. 只有 `RETRIEVER=tavily` 时才需要 `TAVILY_API_KEY`。
- 历史交付可按日期保留在本地 `docs/weekly/`；该目录按规则忽略，已跟踪文件需先解除索引跟踪，也不得当作当前行为说明。
- 现有能力包括研究文章三栏工作台、雷达评论/反馈与治理、AI 事实核验与结论审查、知识卡片显式提炼、研究库状态/类型筛选、AI 调研七种产物（决策备忘[默认]、对比矩阵、学习路径、完整报告、快速判断、Slides 提纲、网页简报）和独立审核边界；日报生成链路已删除。Confluence 导入当前未启用（仅保留 `confluence_connections` 数据库占位表）；雷达 AI 聊天面板当前工作区未挂载，旧 API 和历史会话仍存在但不能当作现役 UI，内部核验记录留在本地维护文件。
- 雷达默认站外阅读，摘要/判断先行；等级统一为精读/速读/噪声，个人收藏独立。已有有效评分及版本保留，阅读迁移默认不调用模型，仅显式选定的旧噪声可按当前标准复核。旧站内正文及审核保留作历史证据，现役门槛与治理入口见 `docs/contracts/radar-governance.md`、`docs/contracts/radar-quality-checklist.md`。
- 部署脚手架 `infra/` 已就绪，Docker Compose 镜像构建及备份恢复演练已完成。
- 默认生产 Compose 只运行 PostgreSQL、Web、AI engine 和 nginx。AnythingLLM 与 Chromium 审核分别通过 `anythingllm` / `browser-review` profile 显式启用；个人小机保持关闭，未启用 AnythingLLM 时也清空其 URL，避免可选助手路由访问不存在的服务。个人知识索引默认关闭；生产配置与凭据只留在 VPS `.env`。
- 本地运行：`launchd` 模板（`infra/launchd/`）支持常驻 AI engine（uvicorn 直接运行，无 `--reload`）和 Next.js 服务。
- **收口门禁**：以本次实际验证为准；内部证据写入本地忽略的 `docs/PROJECT_STATUS.md`，不要把历史记录或未重跑的数量写成新基线。
- **CI 与部署分档**：`scripts/ci-changed-paths.sh` 把改动分为 `documentation`（跳过重量 CI 与发布）、`ci-only`（跑完整 CI，但跳过镜像构建、Reader Beta 发布与 VPS 部署）和 `deployable`（全跑）。CI 脚手架改动属于 `ci-only`；镜像实际 COPY 的文件（`scripts/docker-entrypoint-web.sh`、`infra/*.Dockerfile`）属于 `deployable`。`main` 的 required checks 已包含 `CI gate`，它是防"skipped 被当成绿灯"的硬门槛。Playwright 系统依赖走 `scripts/install-playwright-deps.sh`，`.deb` 缓存在 `/var/cache/apt/playwright` 并由 CI 持久化，避免 Ubuntu 镜像源限流拖垮 E2E。
- **已移除/废弃**：`apps/web/src/app/api/admin/radar/[id]/select/route.ts`（逐条选入日报接口已移除；当前雷达由自动排序与 Admin 负向治理处理）。
- **Next 构建目录**：开发环境默认使用 `apps/web/.next-dev`，production/隔离构建默认使用 `.next`；`NEXT_DIST_DIR` 仍可覆盖输出目录。`.next-*` 是本地构建残留，未经确认不要删除。
