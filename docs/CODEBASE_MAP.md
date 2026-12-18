# Codebase Map：新工程师 1 页架构导航

> 目标：帮助不了解历史演进的新工程师在 **15 分钟内** 分清哪些代码是**现役主路径**、哪些属于**可选 Profile**、哪些是**遗留/占位模块**，以及容易混淆的命名与暗藏在数据库里的逻辑。
>
> 更多细节：系统职责见 [`TECHNICAL_OVERVIEW.md`](./TECHNICAL_OVERVIEW.md)，完整数据模型与 API 见 [`ARCHITECTURE.md`](./ARCHITECTURE.md)，数据库触发器见 [`contracts/database-triggers.md`](./contracts/database-triggers.md)。

---

## 1. 一句话心智模型

本仓库是 **3 个运行时 + 1 个 PostgreSQL 脊柱** 的单体工作区：

1. **`apps/web/`（Next.js 15 + Prisma）**：页面 UI、NextAuth 鉴权、权限校验、BFF API，以及通过 `LISTEN ai_job_progress` 推送的 SSE 进度流。
2. **`packages/ai-engine/`（FastAPI + Python 3.11）**：所有后台重活——雷达同步/评分、专题聚合、`DirectResearchAdapter` 异步调研、独立事实核验、文件导入、投稿处理、模型路由。通过独立 `LISTEN ai_worker_wakeup` + `FOR UPDATE SKIP LOCKED` 消费任务。
3. **`apps/extension/`（Chrome MV3 + WXT + React）**：原网页阅读侧栏，模块化组织在 `src/{sidepanel,content,backend,lib}/`（`callback.js`/`callback.html`/`reader-ui.css` 与清单保留在包根目录）。支持独立连接兼容模型，也可通过 PKCE + `/api/reading/*` 连接平台。
4. **`PostgreSQL 16`**：不仅是业务库，还同时承担**任务队列、事件总线（`LISTEN/NOTIFY`）、全文索引（`tsvector/GIN`）、原子额度计数和引用保护触发器**。

---

## 2. 活跃路径 vs 可选 Profile vs 历史占位

改代码前先对号入座，避免在默认关闭的模块上浪费时间：

| 状态 | 模块 / 路径 | 说明 |
|---|---|---|
| **现役核心** | `packages/ai-engine/ai_engine/radar/`（`sync_runner.py`、`pipeline.py` + `fetchers/`、`scoring/`、`topics/`、`governance/`） | 站外阅读单轨路径：同步时临时抓取原文生成摘要和 Distilled 5.1 评分，**不持久化全文** |
| **现役核心** | `packages/ai-engine/ai_engine/adapters/direct.py` & `reviewer.py` | `DirectResearchAdapter` 异步调研流水线 + 独立分批事实核验 |
| **现役核心** | `packages/ai-engine/ai_engine/server/`（`app.py`、`deps.py`、`workers.py`、`review_orchestrator.py`、`routers/*`）& `ai_engine/settings.py` | 按职责拆分的 FastAPI 路由、集中式实时配置与声明式后台 worker 注册表 |
| **现役核心** | `apps/web/src/lib/{research,reading}/`、`apps/web/src/app/admin/tabs/*`、`apps/web/src/app/researches/[id]/edit/` | 按领域分包的研究/阅读核心库，以及按 Tab / 侧栏模块拆分的 Admin 与编辑器 UI |
| **现役核心** | `apps/extension/src/{sidepanel,content,backend,lib}/` | Chrome Reader 扩展（UI / 原网页注入 / 后端适配 / 运行时核心库与扩展单测） |
| **现役核心** | `packages/shared/`（`contracts/canonical.json` & `fixtures/`）↔ `ai_engine/contracts/` | 跨语言唯一真值契约、状态枚举、错误码、Zod/Pydantic 校验与自动化一致性测试 |
| **可选 Profile** | `infra/docker-compose.yml` 中的 `anythingllm` | 默认个人小机关闭；需 `COMPOSE_PROFILES=anythingllm` 开启 |
| **可选 Profile** | `infra/pgvector/` & `PGVECTOR_PERSONAL_SEARCH_ENABLED` | 默认关闭；需显式使用 `pgvector/pgvector:pg16-alpine` 并执行专用 SQL |
| **可选维护** | `infra/docker-compose.radar-repair.yml` & `packages/ai-engine/scripts/repair_radar.py` | 独立一次性/按需运行容器，用于补分、补导读和确认噪声归档删除 |
| **历史兼容 / 占位** | `/api/auth/activate`、`ALLOWED_EMAIL_DOMAINS`、`AUTH_INVITE_CODE` | 仅服务历史激活接口；现行登录由 `AUTH_BETA_MODE`（默认 `1`）+ 邮箱验证码/OAuth 控制 |
| **未启用占位** | `confluence_connections` 表 | 数据库保留表结构，当前无活跃页面与导入路由 |

> 注：遗留雷达即时问答表（`ai_chat_sessions`/`ai_chat_messages`）及旧站内 `enrichment` / `zread_cli` / `browser-review` 渲染审核流水线已随 `20261218000001` 与 `20261218000002` 迁移退役清理。

---

## 3. 容易混淆的命名对照表（Glossary）

| 代码里的名称 | 真实业务含义 | 常见误解 / 注意点 |
|---|---|---|
| `Summary` / `summaries` | **技术雷达条目**（以及已批准的用户分享） | 历史日报时代遗留命名；所有候选按站外阅读 + Distilled 5.1 评分运行 |
| `Review` | **4 种不同场景共用此词** | 1) 调研事实核验：`ResearchReviewRun` / `reviewer.py`<br>2) 用户分享人工审核：`/api/admin/shares/[id]/review`<br>3) 专题提案审批：`/api/admin/topic-proposals/[id]/review`<br>4) 待办队列：`/review` |
| `share_submissions` vs `radar_submissions` | **两套并存的投稿链路** | `/api/shares` 走 `share_submissions`（URL 分享）；`/api/radar/submissions` 走 `radar_submissions`（成员 URL/文件主动投稿），各有独立 worker |
| 两套会话表 | **两个不同产品模块** | `ai_research_conversations`（现役 AI 调研开题对话）、`reading_sessions`（现役 Reader 扩展会话） |
| `reportType` vs `ARTIFACT_TYPES` | **业务产物类型 vs 渲染载荷格式** | `schemas.ts` 的 `reportType` 有 7 种公开业务产物（默认 `decision_memo`，另有内部 `evidence_search`）；`artifacts.ts` 的 `ARTIFACT_TYPES` 是底层渲染格式（`markdown`/`slides`/`table`/`chart`） |
| LLM 路由槽位 | **按用途选模型，Admin 覆盖优先** | 现役变量：`RESEARCH_LLM`、`UTILITY_LLM`、`FALLBACK_LLM`、`TRANSLATION_LLM`、`READING_VISION_LLM`；Admin 保存的 `routes.json` 覆盖环境变量基线；`SMART_LLM` 等仅作兼容镜像 |

---

## 4. 按任务快速找入口

- **修改环境变量或服务配置**：先看 [`contracts/env-and-scripts.md`](./contracts/env-and-scripts.md)，Python 端运行时读取集中在 [`packages/ai-engine/ai_engine/settings.py`](../packages/ai-engine/ai_engine/settings.py)，Web 端在 [`apps/web/src/lib/env.ts`](../apps/web/src/lib/env.ts)。
- **新增或调整后台 worker**：看 [`packages/ai-engine/ai_engine/server/workers.py`](../packages/ai-engine/ai_engine/server/workers.py) 的声明式 `WorkerSpec` 注册表，以及 [`packages/ai-engine/ai_engine/job_runner/wakeups.py`](../packages/ai-engine/ai_engine/job_runner/wakeups.py)。
- **修改 FastAPI 接口路由**：按领域分布在 [`packages/ai-engine/ai_engine/server/routers/`](../packages/ai-engine/ai_engine/server/routers/)（`health`、`jobs`、`reading`、`assistant`、`shares`）。
- **修改雷达抓取 / 评分 / 专题 / 治理**：核心主链路 [`sync_runner.py`](../packages/ai-engine/ai_engine/radar/sync_runner.py) 与各子包 [`fetchers/`](../packages/ai-engine/ai_engine/radar/fetchers/)、[`scoring/distilled_scorer.py`](../packages/ai-engine/ai_engine/radar/scoring/distilled_scorer.py)、[`topics/`](../packages/ai-engine/ai_engine/radar/topics/)、[`governance/`](../packages/ai-engine/ai_engine/radar/governance/)；若涉及 `summaries` 评分/标签写入，务必先核对 [`contracts/database-triggers.md`](./contracts/database-triggers.md) 中的生成列与触发器规则。
- **修改 AI 调研与事实核验**：Web BFF 在 `apps/web/src/app/api/ai-research/`；研究域库在 `apps/web/src/lib/research/`；编辑器拆分在 `apps/web/src/app/researches/[id]/edit/`；Python 流水线在 `packages/ai-engine/ai_engine/adapters/direct.py`、`reviewer.py` 和 `job_runner/db_store.py`。
- **修改原网页阅读 / Reader 扩展**：Web BFF 在 `apps/web/src/app/api/reading/` 与 `apps/web/src/lib/reading/`；扩展源码统一在 `apps/extension/src/{sidepanel,content,backend,lib}/`。
- **修改跨语言契约或数据库触发器**：共享真值在 `packages/shared/contracts/`（由 TS 与 Python 测试自动校验）；PostgreSQL 触发器与生成列由 `scripts/check-db-triggers-contract.mjs` 与 `docs/contracts/database-triggers.md` 自动对账。
- **修改 Admin 控制台**：页面外壳 [`apps/web/src/app/admin/AdminConsole.tsx`](../apps/web/src/app/admin/AdminConsole.tsx)，各 Tab 实现拆分在 `apps/web/src/app/admin/tabs/`。
- **修改数据库表结构或迁移**：先读 [`apps/web/prisma/schema.prisma`](../apps/web/prisma/schema.prisma) 与 [`contracts/database-triggers.md`](./contracts/database-triggers.md)，注意触发器和生成列在 Prisma schema 中不会自动体现全部函数体。
