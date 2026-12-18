# packages/ai-engine — AI 与后台任务服务

FastAPI/Python 服务，负责 AI 调研适配、异步任务、技术雷达抓取与解读、导入/分享 worker、SSRF-safe URL fetch，以及摘要上下文 AI 讨论。

## 当前能力

- `adapters/`：统一 `ResearchEngineAdapter` 协议，当前运行时使用
  `direct`，`fake` 仅用于测试/CI 或无凭证的 UI walkthrough。
- `settings.py`：Pydantic/实时环境配置层，集中管理 worker 开关、调度周期、API 与研究超时预算。
- `job_runner/`：内存/数据库 store、幂等 replay、日配额、lease、reaper、PostgreSQL `LISTEN/NOTIFY` 唤醒、深度研究检查点和独立事实审核队列。
- `radar/`：GitHub、arXiv、RSS、社区、Hugging Face 等来源抓取、同步、Score-First 评分与导读、治理/修复、专题聚合；默认 `RADAR_READING_MODE=browser` 不运行 enrichment，legacy `enriched` 与真实浏览器渲染审核为显式/可选路径。
- `fetcher/`：SSRF-safe URL fetch 与 source URL 处理；`DirectResearchAdapter` 使用 Tavily 或线程化的 DDGS 检索。
- `server/`：FastAPI app（`app.py`）、声明式后台 worker 注册与循环（`workers.py`）、模型路由（`model_routing.py`）、调研追问（`research_chat.py`）、个人知识检索（`personal_knowledge.py`）和遗留雷达会话接口（`chat.py`）。
- 顶层 worker：文件导入（`import_worker.py`）、分享提交（`share_submission_worker.py`）、声明补证协调（`evidence_reconciliation.py`）与个人知识索引（`personal_knowledge_index.py`）。

AI 调研当前支持七种业务产物：`decision_memo`（决策备忘，默认）、`comparison_matrix`（对比矩阵）、`learning_path`（学习路径）、`research_report`（完整研究稿）、`summary_brief`（快速判断，不承诺完整检索或逐条事实审核）、`slides`（可编辑 Markdown 按页提纲，不承诺 `.pptx`）和 `web_brief`（从同一研究稿直接派生的响应式阅读版）。`succeeded` 表示研究执行产出了可读结果；事实审核通过前不能把结论描述为已核验或允许发布。深度任务可在写作/审核边界保留只读检查点，不能借此创建可发布草稿。

`DirectResearchAdapter` 是当前运行时主适配；`fake` 是测试/CI fallback。Claude 适配（`adapters/claude.py`）已从 `build_adapter` 工厂移除，历史 spike 报告保留在 `reports/`，引擎选型见 `docs/decisions/0004-ai-engine-selection.md`。检索通过 `RETRIEVER` env 选择 Tavily 或 DDGS；只有使用 Tavily 时才需要 `TAVILY_API_KEY`。

### LLM 配置真相源

- 运行时核心路由以 `<provider>:<model>` 格式配置：`RESEARCH_LLM`（完整调研）、
  `UTILITY_LLM`（评分、摘要、审核、聊天）、`FALLBACK_LLM`（统一备用），以及可选的
  `TRANSLATION_LLM`（Reader 文本翻译）、`READING_VISION_LLM`（Reader 图像翻译，默认跟随 `UTILITY_LLM`）。
  支持 `minimax`、`deepseek`、`openai`、`anthropic`、`gemini`、`groq`、`openrouter`；
  Admin「模型选择」保存的 `routes.json`（`LLM_ROUTING_CONFIG_PATH`）优先于环境变量基线。
  `SMART_LLM` / `FAST_LLM` / `STRATEGIC_LLM` / `BRIEF_LLM` 仅作为旧配置兼容镜像，不应再作为业务模块的配置入口。
- `scripts/setup.sh` 会按兼容端点的 `/models` 返回值选择模型，接口不可发现时
  允许手动输入，并把所选模型写入对应槽位。`--quick`/fake 模式会写入
  `anthropic:deepseek-v4-flash`，但不会发起真实 LLM 调用。
- `MINIMAX_*` / `DEEPSEEK_*` 等直连 profile 与 `ANTHROPIC_*` / `OPENAI_*` 兼容端点按供应商匹配凭据；重型研究优先使用对应的 `*_HEAVY` 配置，未设置时回退到普通配置。`LLM_FALLBACK_LLM` 仅为旧配置兼容别名。
- 每个模型遵循“主模型 → 同模型重试 → fallback → fallback 重试”的顺序；
  endpoint 连续失败会熔断，冷却后半开探测。若业务最终使用规则/原文/默认分数，
  会以 `status=degraded` 写入审计。
- 本地部署可使用 cc-switch（Anthropic 兼容）、ais-switch 或 vibeproxy
  （OpenAI 兼容）；模型名必须来自该端点实际支持的 `/models`，不要直接照抄
  `.env.example` 的示例值。

默认 `RADAR_READING_MODE=browser` 不持久化全文，也不运行 GitHub Zread enrichment。
在显式启用 `RADAR_READING_MODE=enriched` 时，GitHub Repo 的 Zread 文档仅读取远端 Zread 已经公开生成的页面并按索引 commit 缓存；远端不可用时回退到 GitHub README（并显式标记为不完整）。**本地 `zread` CLI 已因 `GHSA-3429-mj25-c5wf` 永久安全隔离，运行时固定禁用，不会发现或执行本地 CLI。**

## 目录

```text
packages/ai-engine/
├── ai_engine/
│   ├── settings.py         # 集中式实时环境配置（worker / api / research）
│   ├── adapters/           # direct / fake adapter
│   ├── contracts/          # packages/shared 状态和错误码的 Python 镜像
│   ├── fetcher/            # SSRF-safe fetch、Tavily、source URLs
│   ├── ingestion/          # 摘要摄取流水线
│   ├── job_runner/         # stores、runner、wakeups、任务模型
│   ├── llm/                # 路由解析、熔断、限流冷却、token 预算与审计
│   ├── radar/              # sources、fetchers、scoring、governance、topics、legacy enrichment
│   ├── reading/            # Reader 翻译、图文运输与联网搜索
│   └── server/             # app.py、workers.py、model_routing.py、research_chat.py、chat.py
├── scripts/                # 运维/修复/治理 CLI
├── tests/
├── tools/                  # spike 与运维工具
└── reports/                # 历史 spike 输出
```

## 本地开发

```bash
cd packages/ai-engine
uv sync
uv run uvicorn ai_engine.server.app:app --port 4000
```

从仓库根目录执行 `pnpm dev:ai` 等价，并把 uv cache 放到 `/tmp`。

## 主要端点

- 健康与预检：`GET /health`、`GET /healthz`、`GET /health/preflight`
- AI 调研任务与追问：`POST /api/ai/jobs`、`GET /api/ai/jobs`、`GET /api/ai/jobs/{id}`、`POST /api/ai/jobs/{id}/cancel`、`POST /api/ai/research/follow-up`
- 雷达同步、专题与治理：`POST /api/ai/radar/sync`、`POST /api/ai/radar/enrich`、`GET /api/ai/radar/runs`、`POST /api/ai/radar/governance`、`POST /api/ai/topics/*`
- 用户分享入队：`POST /api/shares`
- Reader 扩展与研究助手：`POST /api/ai/reading/{search,translate,translate-image,answer-image}`、`GET /api/ai/reading/translation-profile`、`POST /api/ai/research-assistant`、`/stream`
- Admin 模型路由（需 `x-internal-token`）：`GET/PUT /internal/llm-routing`、`GET /internal/llm-routing/directory`
- 个人知识与遗留雷达会话：`POST /api/ai/personal-knowledge/search`、`/api/chat/sessions/*`（遗留）

精确请求/响应、错误码和状态机以 `docs/contracts/` 为准。

## 验证

```bash
cd packages/ai-engine
uv run pytest -q
uv run ruff check .
uv run mypy ai_engine tools
```

需要真实 PostgreSQL 或真实 provider key 的验证必须单独标注；没有凭证时不要把 mock/fake 结果描述成真实链路通过。

## 边界

- `apps/web/prisma/schema.prisma`、`packages/shared/` 和 `docs/contracts/` 是共享契约；修改需要显式 review。
- TypeScript 与 Python 的错误码/状态镜像必须同时更新并测试。
- API secret 只通过环境注入，变量名以 `docs/contracts/env-and-scripts.md` 和 `.env.example` 为准。
