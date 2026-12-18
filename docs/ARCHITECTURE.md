# AI技术调研平台 · 架构方案

> 版本：v4.3 · 2026-12
> 本文件描述当前系统架构、数据模型、安全边界与部署拓扑；只记录现状，不写演进过程。
> 一页技术摘要见 [`TECHNICAL_OVERVIEW.md`](./TECHNICAL_OVERVIEW.md)；新工程师上手导航见 [`CODEBASE_MAP.md`](./CODEBASE_MAP.md)。

---

## 二、产品范围

### 当前能力

1. **技术雷达**：从 GitHub、arxiv、RSS、WeWe RSS 微信公众号、社区（Hacker News / Product Hunt / Reddit）和用户分享发现候选；默认 `RADAR_READING_MODE=browser` 下，同步尽量临时抓取来源全文供摘要和评分，不持久化全文，也不执行后续文章/Zread enrichment。抓取失败或正文不足时，按来源和安全条件使用来源摘要、元数据或有界 RSS 片段初筛，并在评分依据中注明；片段使用边界见 [技术方案](./TECHNICAL_OVERVIEW.md)。`enriched` 仅作为显式回滚路径，历史 enrichment 和 Admin 显式刷新仍保留。
2. **技术专题**：关注专题后自动聚合热点议题，生成带可点击引用的综述（内容 hash 变化触发重算）；发布调研自动回流专题；专题页四标签：概览 / 热点议题 / 相关研究 / 来源。
3. **沉淀**：研究稿与知识卡片共用 `researches`，支持私人草稿、显式发布、全文搜索、版本审计与恢复、AI Diff 建议与事实核验、三栏研究工作台；AI 回答或报告中的选中判断可确认后保存为私人知识。
4. **AI 调研**：对话澄清主题/背景/资料/检索范围/产物类型，规则推断 objective 并返回 Research Brief 与匹配上下文；异步流水线支持七种业务产物（`reportType`：`decision_memo`[默认]、`comparison_matrix`、`learning_path`、`research_report`、`summary_brief`、`slides`、`web_brief`，底层渲染载荷对应 `ARTIFACT_TYPES` 的 `markdown`/`slides`/`table`/`chart`），用户实际修改且当前版本通过事实审核后才能发布。
5. **内容导入**：上传 `.md/.txt/.html`，异步转换为当前用户私有 Markdown 草稿。
6. **团队讨论**：雷达正文、摘要和沉淀可评论；支持结构化 @成员、回复/提及站内通知，以及将高价值评论提议沉淀。
7. **用户分享与主动提交**：URL + 备注经安全抓取、轻量摘要和人工审核后进入雷达候选池；成员也可直接向雷达提交 URL/文件候选。
8. **Admin**：雷达软屏蔽/恢复、分享审核、评论提炼、成员管理、同步状态与失败任务入口、LLM 用量审计、专题提案审批，以及雷达内容/渲染审核状态巡检。
9. **运行底线**：Auth、权限、日志、成本埋点、备份恢复。

### 规划能力

- 外部知识库导入（包括 Confluence）暂不启用，待确认稳定的企业授权方案后再规划。
- 跨模块热门 Top 5、专家自动关联、复杂统计图表和 AI critic。
- Prometheus/Grafana、Vault/SOPS 等增强运维能力。

### 不做

- 多人实时协同编辑。
- 全局语义搜索；语义能力仅用于 AI 调研“已有资料”中的个人知识候选推荐。
- AI 自动批准或自动发布团队内容。
- Confluence 导入、双向同步或替代 Confluence 的协作能力。
- 订阅计费与对外售卖：无支付渠道、套餐、试用额度或转化漏斗。当前拓扑是单 VPS 单实例，服务对象是团队内部成员。
- 多租户与组织隔离：无 `orgId` / `workspaceId` 一类的租户模型，也没有 SSO。一个部署对应一个团队。
- 公开自助注册：账号由 Admin 预创建，`AUTH_BETA_MODE` 默认关闭公开入口。

---

## 三、架构与技术栈

### 系统边界

```mermaid
flowchart LR
    Browser["Browser / Reader 扩展"]
    Web["Next.js Web + BFF<br/>Auth / API / UI / SSE(LISTEN)"]
    PG[("PostgreSQL 16<br/>tsvector/GIN + 队列 + LISTEN/NOTIFY + 可选 pgvector")]
    Workers["AI Engine (FastAPI + Workers)<br/>DirectResearchAdapter + 雷达/调研/审核/导入/专题"]
    Optional["可选 Profiles<br/>anythingllm · browser-review"]
    Src["Tavily / DDGS · arXiv · GitHub · RSS · 微信 · LLM"]

    Browser --> Web
    Web --> PG
    Web <--> Workers
    PG -. "LISTEN ai_worker_wakeup" .-> Workers
    Workers --> Src
    Workers --> PG
    Workers -.-> Optional
```

### 组件职责

| 组件 | 职责 | 不负责 |
|---|---|---|
| Next.js Web + BFF | 页面、Auth、资源权限、输入校验、任务创建和状态查询 | 执行长时间 AI 任务 |
| PostgreSQL | 业务数据、全文索引、AI/import 队列、租约、幂等和审计 | 保存原始导入文件 |
| Import worker | 文件校验、HTML 清洗、Markdown 转换、warnings 和临时文件清理 | 调用 LLM 改写内容 |
| AI worker | 雷达同步、轻量解读、调研任务、事实审核、内容/渲染审核、心跳、重试、来源和成本 | 决定内容是否公开 |
| ResearchEngineAdapter | 隔离具体 AI 引擎，统一任务、状态、来源和成本契约 | 用户权限与发布权限 |
| AnythingLLM | 可选讨论后端及按用户隔离的向量索引；返回候选 ID | 权限裁决、权威内容存储、公开发布 |

### 技术栈

- Web：Next.js 15、TypeScript、MUI 9.5、Emotion、TanStack Query。Web/Reader 共享 `packages/design-system`；原生内容 DOM 和兼容 CSS 的边界见技术方案。
- 编辑器：Markdown 文本编辑与预览，沿用安全清洗和发布审核边界。
- Auth：NextAuth.js JWT + scrypt 邮箱密码登录，Google OAuth 可选；`AUTH_BETA_MODE=1`（默认）仅允许 Admin 预创建账号及 bootstrap Admin，显式设为 `0` 才开放公开邮箱注册；`AUTH_EMAIL_VERIFICATION=1` 时验证码只用于密码注册，后续登录使用密码；已存在但无密码的账号只有通过验证码才能设置密码，验证关闭时注册接口拒绝。
- ORM/数据库：Prisma + PostgreSQL 16 + `tsvector/GIN`；检索使用内置 `simple` 配置，中文分词升级为可选增强。
- AI：主引擎为原生 DirectResearchAdapter；FakeAdapter 为测试/CI fallback。共享调用走 `RESEARCH_LLM` / `UTILITY_LLM` / `FALLBACK_LLM` 三层路由（旧四槽位名仅作兼容镜像），附主模型重试、endpoint 熔断冷却与临时故障恢复 worker；`llm_usage_events` 记录用量审计，`llm_token_budget_events` 记录预留与结算。用户滚动周期和平台 UTC 日 token 上限由环境变量配置，默认关闭；长篇多步请求在首个模型调用前按全部分块预留，其他调用按单次预留，详见技术方案。
- 数据源：Tavily/DuckDuckGo、arxiv、GitHub、Zread（仅远程读取或已有缓存；本地 Zread CLI 已按 `GHSA-3429-mj25-c5wf` 永久安全隔离）；AnythingLLM sidecar 为可选 `anythingllm` profile，承担可选讨论与个人向量索引，GBrain MCP 为可选知识检索集成。
- 部署：Docker Compose + nginx + TLS + 日志卷 + 每日 pg_dump。

### 部署拓扑

| 服务 | 默认端口 | 说明 |
|---|---:|---|
| nginx | 80/443 | TLS 终止，转发 Web 和 AI API |
| web | 3000 | Next.js、BFF、状态 API、导入上传入口 |
| ai-engine | 4000 | FastAPI + 雷达/调研/审核/导入/专题 workers + `DirectResearchAdapter` |
| postgres | 5432 | 业务表、全文索引、任务队列、`LISTEN/NOTIFY`（可选 `pgvector`） |
| anythingllm | 3001 | 可选 profile（`COMPOSE_PROFILES=anythingllm`）；宿主仅绑定 loopback，个人知识索引默认关闭 |
| render-review | 4100 | 可选 profile（`COMPOSE_PROFILES=browser-review`）；Chromium 页面审核 sidecar |

部署必须挂载 `/var/log/{web,ai-engine,nginx}`、`/backup` 和隔离的 `/data/import-tmp`。导入临时目录不进入数据库备份。

---

## 四、数据模型与硬约束

### 表清单

Prisma schema 管理全部表与约束（当前 54 个 model、33 个 enum）；任何 schema 变更都必须走 migration。PostgreSQL 触发器、生成列与存储过程总览见 [`contracts/database-triggers.md`](./contracts/database-triggers.md)。

| 表 | 作用 |
|---|---|
| `users` / `email_verification_challenges` | 成员、角色、禁用状态与邮箱注册验证码 |
| `reading_sessions` | Chrome Reader 扩展在平台模式下的阅读会话与滚动位置 |
| `confluence_connections` | 历史/未启用 Confluence OAuth 占位表（当前无活跃路由） |
| `summaries` | 雷达候选（含评分/层级派生生成列）与已批准用户分享 |
| `researches` / `research_sources` / `research_citations` | 研究稿、知识卡片、私有/公开草稿、挂载资料与引用账本 |
| `personal_knowledge_index_tasks` | AnythingLLM 文档 upsert/delete outbox、generation、重试与硬删除墓碑 |
| `ai_research_jobs` / `ai_research_sources` | AI 调研异步任务与实际使用来源 |
| `ai_research_conversations` / `ai_research_conversation_messages` | AI 调研开题澄清对话与递增时间戳消息 |
| `research_review_runs` / `research_review_checkpoints` / `research_review_decisions` | 独立事实审核 run、分批声明检查点与作者追加处理决定 |
| `research_evidence_tasks` / `learning_self_check` | 声明级定向补证任务与学习路径自检记录 |
| `comments` / `comment_mentions` / `comment_stars` / `notifications` | 评论、@成员结构化关系、点赞与站内通知 |
| `research_audit` | 已发布沉淀的修改留痕 |
| `content_import_jobs` | 文件转换任务 |
| `product_events` / `admin_actions` | 产品埋点事件与管理员动作审计 |
| `share_submissions` / `radar_submissions` | 用户 URL 分享与成员主动提交的雷达投稿/审核链 |
| `search_docs` | 已发布摘要/沉淀的事务内全文索引 |
| `radar_sources` / `radar_sync_runs` / `radar_sync_diagnostics` | 雷达信息源、同步运行记录与来源/候选级诊断 |
| `radar_feedback` / `radar_annotations` / `radar_annotation_stars` | 雷达判断反馈与划词批注 |
| `topics` / `topic_candidates` | 长期技术专题与其聚合候选 |
| `research_topics` / `topic_issues` / `topic_issue_candidates` | 专题综述（V2 payload + 可点击引用）、热点议题与聚类候选 |
| `topic_follows` / `topic_proposals` / `topic_proposal_candidates` | 专题关注（lastViewedAt 未读推进）与 review-only 提案 |
| `ai_chat_sessions` / `ai_chat_messages` | 遗留雷达即时问答会话表（现役 UI 未挂载） |
| `llm_usage_events` / `llm_token_budget_events` / `llm_budget_counters` / `llm_budget_counter_entries` | 共享 LLM 用量审计、token 额度账本与原子计数索引 |
| `user_bookmarks` / `research_templates` | 用户收藏与调研模板 |
| `url_references` / `url_reference_state` | 跨 21 张引用表的无损 URL/UUID 候选索引（噪声物理删除保护） |
| `radar_tracked_repos` | 置顶 GitHub 仓库治理保护表 |

### 核心关系

- `research_sources.research_id → researches.id`。
- `ai_research_sources.job_id → ai_research_jobs.id`。
- `content_import_jobs.requester_id → users.id`，成功后 `output_research_id → researches.id`。
- `ai_research_jobs.draft_research_id` 与 `content_import_jobs.output_research_id` 均为唯一外键，一个草稿只对应一个来源任务。
- 两类 job 都持有 `attempts`、`next_retry_at`、lease 与 heartbeat 字段，才能复用同一 runner。
- AI 研究执行 lease 与事实审核 claim 分离；`reviewStartedAt` / `reviewRunToken` 用于恢复和 compare-and-set，迟到的旧审核结果不能覆盖新版本。
- 已发布 AI 调研是不可变版本；从已发布版本继续编辑时创建新的私有草稿，并通过 `researches.supersedesResearchId` 保留修订链。
- `product_events.user_id → users.id`；`dedupe_key` 唯一。`admin_actions.actor_id → users.id`；`request_id` 唯一。
- `radar_sync_runs.source_id → radar_sources.id`；候选 `summaries.sync_run_id → radar_sync_runs.id`。
- `radar_feedback(summary_id, user_id, type)` 唯一；业务状态不能只依赖分析事件反推。
- `comments.research_id` 与 `comments.summary_id` 必须恰好一个非空。
- `comment_stars(comment_id, user_id)` 为复合主键，保证一人一票。
- `comment_mentions(comment_id, user_id)` 唯一；只接受未禁用的真实成员 ID，不从显示名反向解析用户。
- `notifications(recipient_id, source_comment_id, type)` 唯一；自己提及/回复自己不发通知，回复对象同时被 @ 时只保留回复通知。
- 私有草稿不依赖前端隐藏；所有读取均由 BFF 按 owner 和状态过滤。
- AnythingLLM 只存每位用户独立 workspace 中的向量文档；PostgreSQL 始终是权限和内容权威。删除研究行后 outbox tombstone 仍保留，用于清除远端文档。

### `researches` 关键字段

| 字段 | 规则 |
|---|---|
| `type` | `research` 或 `knowledge` |
| `status` | `draft` 或 `published` |
| `creation_method` | `manual`、`ai_research`、`file_import`（历史数据可能保留 `confluence_import`） |
| `knowledgeIndexText` | 仅 `knowledge` 草稿使用的用户笔记/确认判断索引投影；不包含 Reader 原文摘录或完整研究报告 |
| `ai_assisted` | 只有 AI 草稿被成员实际修改并发布后才为 true |
| `ai_assisted_job_id` | 来源 AI job，用于溯源 |
| `origin_content_sha256` | 初始草稿归一化哈希，用于阻止未修改 AI 草稿直接发布 |
| `source_comment_id` | 精华来自评论时填写 |

AI job 创建草稿时设置 `creation_method='ai_research'`、`ai_assisted=false` 并保存初始哈希。发布 API 对标题、结构化字段和正文做相同归一化后重新计算；哈希未变化则拒绝发布，变化后设置 `ai_assisted=true`。

文件仅做确定性格式转换时 `ai_assisted=false`。只有之后实际调用 AI 改写，才关联对应 job 并改变标签。

### 任务状态

AI job：

```text
queued -> running -> succeeded
                  -> partial
                  -> failed
                  -> cancelled
```

Import job：

```text
queued -> running -> succeeded
                  -> failed
                  -> cancelled
```

两个队列分表，但复用租约、心跳、重试和幂等 helper。worker 使用事务和 `FOR UPDATE SKIP LOCKED` 抢占，并由 PostgreSQL `LISTEN/NOTIFY`（`ai_worker_wakeup`）加速唤醒；公共 lease 由 `WORKER_LEASE_SECONDS` 配置，AI 研究 job 至少使用 `DEEP_RESEARCH_TIMEOUT_SECONDS + 120` 秒（当前默认 `2700 + 120 = 2820` 秒），heartbeat 默认 15 秒、reaper 默认 30 秒；只有租约过期任务可被接管。初次执行后最多重试 3 次，退避 30/120/300 秒，且只有网络超时、429 和 5xx 可重试。

AI job 使用请求者 + `Idempotency-Key` 唯一约束。普通 job 默认总预算 1200 秒（`WORKER_JOB_TIMEOUT_SECONDS`），deep job 使用 2700 秒长预算（`DEEP_RESEARCH_TIMEOUT_SECONDS`）；研究执行达到写作或审核边界时可以先持久化 `running` / `partial` 的只读检查点，避免 worker 重启丢失已生成正文，但检查点不创建 Research 草稿。至少 3 条可核对来源但未完成交付边界时进入 `partial`；不足 3 条来源则标记 `failed`。`summary_brief` 成功时保留 inline 输出且不创建草稿，其余产物类型成功时创建 owner-only 私有草稿。

AI 产物与审核边界：

- `research_report` 是可编辑研究稿；`slides` 是可编辑 Markdown 按页提纲，当前不承诺 `.pptx`；`web_brief` 是直接从同一研究稿派生的响应式阅读版，不经过 Slides 转换。
- `summary_brief` 只回答当前方向的快速判断，不承诺完整检索、逐条事实审核或正式研究稿；没有可核对资料时仍可显示为“仅模型摘录”。
- 研究执行完成不等于结论已核验。带草稿的任务会创建 `research_review_runs`，每次 run 绑定完整研究快照（标题、正文、背景、结论、风险、标签）的 hash、资料快照 hash 与策略版本，异步经历 `queued → reviewing → completed / unavailable / stale`，并在 `outcome` 中表达 `clear / attention / blocked / insufficient / unavailable`；旧 `review*` 字段仅是兼容镜像。
- 审核 run 的机器声明保持不可变；用户处理写入追加式 `research_review_decisions`，绑定 `runId + claimId + revisionHash + actorId`。证据不足不是事实错误：低/中风险声明可由用户明确接受并以“带待验证项”发布，高风险来源冲突只能通过修改/删除正文后重新审核解除。
- 审核发布门禁同时检查执行状态、声明覆盖状态和声明级证据关系；`coverage_status='insufficient'` 不能被逐条处理决定绕过。有可检查摘录的 `supported` 声明自动闭环；“重新核对当前资料”不等于新增证据，定向补证必须是独立任务。
- 声明级补证不是浏览器动作：`research_evidence_tasks` 由 AI engine 后台 reconciliation worker 在 evidence job 终态后自动完成“合并来源账本 → 创建当前版本新审核 run”，审核终态后再关闭任务。页面轮询只提供即时反馈，不能决定是否合并或是否进入审核；正文仍不会被自动改写。
- `partial` / `running` 的可读检查点只允许阅读、核对来源和继续追问；不能直接发布，也不能把资料快照描述为研究结论。

### 私人知识沉淀与语义候选

- Reader 平台模式保存后自动创建本人 `knowledge/draft`；同步失败时才显示同幂等键重试。原文摘录留作来源，只有笔记和确认过的 AI 结论进入 `knowledgeIndexText`，并附简短来源引用。
- AI 调研报告本身自动进入研究库，不复制为知识卡片。用户从回答或报告中选中判断，预览并确认后才保存为私人 `knowledge/draft`；历史已发布卡片的可见性不因新流程改变。
- 保存、编辑、发布/归档和硬删除通过同事务 outbox 更新索引。每个用户对应独立 AnythingLLM workspace；调研上下文返回少量语义候选但默认不勾选。索引关闭或不可用时降级为 PostgreSQL 关键词候选。
- 语义端只提供候选 UUID。BFF 回查 owner、类型、状态与最新内容；提交调研时 AI engine 再核对来源可见性，避免把向量命中当成授权。
- 个人索引由 `ANYTHINGLLM_PERSONAL_KNOWLEDGE_ENABLED` 独立控制，默认关闭；既有共享讨论 workspace 不复用，历史已发布知识卡片不批量迁移。

---

## 五、核心流程

### 技术雷达与主题刷新

```mermaid
flowchart LR
    T["cron / admin 触发"]
    Sync["radar sync 抓取 + 多源去重"]
    Metadata["来源元数据 + utility brief / distilled score"]
    Reader["external reading 原文入口"]
    Enrich["legacy enriched（显式启用）"]
    Topics["主题候选聚合 + AI 综述"]
    Store[("radar summaries + topics")]

    T --> Sync --> Metadata --> Reader --> Topics --> Store
    Sync -.-> Enrich -.-> Topics
```

- 默认同步是 `sync → transient source fetch → brief/score → external reading`；完整来源文本只在同步处理期间使用，不写入摘要或诊断正文。不生成日报或跨来源日报文章。只有显式设置 `RADAR_READING_MODE=enriched` 才持久化站内阅读正文并进入后续 enrichment。
- GitHub curated 即普通 `github` source（repos 模式）：每个 repo 一个候选，完成一次 Distilled 评分后按 collection/deep_read/skim/noise 进入对应治理路径；默认由原文入口交给 Reader 当前页面理解，不声称已读完整仓库或全部 Wiki。显式 legacy enrichment 仍可生成历史 Zread 文档缓存，详情页失败时保留旧缓存。
- 雷达候选复用 `summaries`，主题使用 `topics/topic_candidates`；首页直接进入技术雷达，搜索统一进入雷达或调研详情。
- 每条雷达内容保存来源发布时间、抓取时间、结构化解读、评分维度和人类可读理由。评分用于雷达排序；Admin 不逐条批准雷达内容。
- 来源包括预置 GitHub、arxiv、RSS、微信公众号、社区（Hacker News / Product Hunt / Reddit / Lobsters）等，Admin 可启停、手动同步和重试；任一来源失败不阻断其他来源。
- 普通成员可提交有用、不准确、我用过、收藏和建议调研；重复反馈幂等，反馈用于排序、调研决策和内容治理。
- 每条内容保留 canonical URL、来源类型、发布时间和抓取时间。
- 用户分享先进入 `share_submissions`，安全处理和人工审核后进入同一雷达候选池。

正文展示约束：

- 在默认 browser 模式，雷达同步尽量抓取并抽取新正文供当次 brief/score 使用，但不会将全文保存在 `body`、`originalMarkdown` 或诊断正文中；只保存摘要、评分和有界来源信息。用户在 Reader 中主动打开原文后，正文按当前页面和当前任务临时提取。显式 enriched 模式才会持久化站内阅读正文。
- `originalSha256` 是历史/显式 enrichment 正文版本锚点；插件侧使用当前页面内容指纹，翻译、AI 阅读和高亮结果必须绑定对应版本，不能覆盖原文。
- Web 端统一使用 `MarkdownContent` renderer；原始 HTML 默认跳过，URL 协议只允许 `http`、`https`、`mailto`。
- `collection/deep_read` 的 legacy enrichment 完成后才执行 reader quality 和内容呈现审核；默认 browser 模式不创建后续 enrichment、reader quality 或呈现审核任务。真实浏览器渲染审核属于可选 `browser-review` profile，不进入默认生产流程。
- 雷达详情公开读取；反馈、评论和深入调研仍走登录权限。雷达产品界面提供评论、反馈与深入调研，不提供 AI 聊天面板。

### 文件导入

```text
上传文件 -> 类型/大小/编码/安全校验 -> import job -> 转 Markdown + warnings
        -> 当前用户 private draft -> 用户检查/编辑 -> 显式发布 -> 进入团队搜索
```

- 只接受单个不超过 5MB 的 `.md/.txt/.html`。
- 扩展名和实际 MIME 必须同时通过；文本必须为 UTF-8。
- HTML 删除 `script/style/iframe/object`、事件属性和危险 URL，不加载外部资源。
- 文件名只作展示，磁盘路径由服务端生成；成功或失败后 24 小时内清理原文件。
- 相同用户 + SHA-256 在 `queued/running/succeeded` 中只保留一个 job；并发冲突返回已有 job，失败后允许重新上传。
- 转换不调用 LLM，不占 AI 配额；不支持结构进入 `warnings`，不得静默丢失。

Confluence 导入当前未启用；数据库中的历史字段仅为兼容既有迁移和历史数据保留。

### AI 调研

```text
对话澄清主题/背景/资料/产物 -> BFF 写 queued job 并在 2 秒内返回 id
 -> worker: context -> plan -> search -> compress -> analyze -> write
 -> artifact(research_report|slides|web_brief|summary_brief)
 -> private AI draft 或 inline output -> 独立事实审核 run -> 声明待办/用户处理记录 -> 必要时新版本重新审核 -> publication gate -> published research

AI 调研发布后的研究行是稳定版本：已发布 AI 内容不原地修改，后续编辑先复制为新的
private draft，并通过 `supersedesResearchId` 指向上一版。审核结果属于具体草稿版本，
不能被下一次编辑继承。
```

- Context 目标 500-800 个中文字符，服务端执行 1,500 token 硬限并记录被截断槽位；Research Brief 还会保存时间、地区、技术版本和自然语言检索限定。
- `prefer_user_sources` 先读指定资料，再自动搜索；指定资料失败可降级并标注。
- `only_user_sources` 只使用指定资料；全部失败则 job 失败。
- 用户指定 URL 与分享共用同一个安全抓取器；收藏和沉淀使用内部 ID，由 BFF 先做可见性检查。
- 前端优先通过 `GET /api/ai-research/[jobId]/stream`（基于 PostgreSQL `LISTEN ai_job_progress`）接收轻量进度与审核状态 SSE 快照，SSE 打开时暂停客户端 5 秒轮询并保留 60 秒数据库兜底；不可用时退回短轮询。
- AI 原始草稿、失败 job、partial/running 检查点和 evidence-only 资料快照都不自动公开；只有 owner 可读取自己的任务与草稿。

### 评论与审核

```text
雷达正文 -> 团队评论/@成员/回复 -> 站内通知 -> 成员提议沉淀 -> Admin 编辑提炼 -> published knowledge
用户分享 -> 安全抓取/轻量摘要 -> pending_review -> Admin 批准 -> radar candidate
```

- 雷达采集结果默认对团队可见；Admin 只做软屏蔽、恢复和异常巡检，不维护逐条批准队列。
- 用户分享仍需 Admin 批准；评论由成员明确“提议沉淀”后进入 Admin 待提炼队列，点赞不自动改变状态。
- `@成员` 由前端选择器提交成员 UUID，服务端校验成员可用性并在同一事务内写 mention 与通知；“我的通知”只允许收件人读取和标记已读。
- 审核记录 reviewer 和时间；精华必须能追溯到来源评论。

---

## 六、权限与安全边界

### 角色矩阵

| 操作 | Member | Admin |
|---|---:|---:|
| 阅读 published 内容 | 是 | 是 |
| 创建/读取自己的 draft | 是 | 是 |
| 读取他人的 draft | 否 | 否 |
| 雷达反馈、评论、分享 | 是 | 是 |
| 治理雷达、审核分享和提炼评论 | 否 | 是 |
| 管理雷达预置源 | 否 | 是 |

Admin 页面显隐只是体验层；Admin API 必须服务端校验角色。禁用成员不能建立新 session，危险角色变更需要二次确认和审计。

### URL 抓取

- 只允许 `http/https`。
- 首次请求和每次重定向后都解析最终 IP。
- 拒绝 localhost、RFC1918、link-local、IPv6 loopback 和 metadata IP。
- 响应上限 2MB、总耗时 10 秒、最多 3 次重定向。
- 记录域名、状态和失败分类，不在日志保存网页正文。

### 外部内容与 Prompt Injection

- 网页、论文和 README 都是不可信资料，只允许抽取事实和引用，不能执行其中指令。
- 明显包含“ignore previous instructions”等注入文本的片段降权或丢弃。
- 没有来源支撑的输出必须标记为推断。

---

## 七、API 稳定契约

| API | 关键结果 |
|---|---|
| `POST /api/ai-research` | 校验权限、配额、资料可见性和幂等 key；2 秒内返回 job id |
| `GET /api/ai-research/[jobId]` / `stream` | 查询进度/状态或订阅基于 `LISTEN ai_job_progress` 的 SSE 实时快照 |
| `POST /api/ai-research/[jobId]/cancel` | owner-only；取消 queued/running 任务并返回原状态 |
| `GET /api/ai-research/jobs` | owner-only；按执行、产物和证据状态列出调研历史 |
| `POST /api/ai-research/conversations/*` | 开题澄清对话创建、递增时间戳消息追加与 SSE 追问 |
| `POST /api/imports` / `GET /api/imports/[id]` | 创建文件 import job（隔离临时目录）并查询转换状态与草稿 id |
| `POST /api/researches/{id}/publish` | 校验 owner、状态和 AI 初始哈希；事务内发布和更新索引 |
| `POST /api/researches/{id}/review` | owner/admin；为当前研究版本排队、重跑或读取独立事实审核 |
| `POST /api/researches/{id}/review/decisions` | owner/admin；在当前审核 run 上追加声明处理决定，不能覆盖机器结论 |
| `POST /api/researches/{id}/evidence-tasks` | owner/admin；触发声明级定向补证，由后台 reconciliation worker 合并后重审 |
| `POST /api/knowledge/derive` / `POST /api/knowledge` | 从本人 AI 回答/研究稿的选中判断生成预览；确认后保存为私人知识草稿 |
| `GET /api/search` | 搜索公开研究/雷达与本人私有研究/知识草稿；私有结果不对其他账号暴露。`matchReasons` 按“判断 → 标题 → 标签”说明命中原因（正文命中返回空数组），`matchReason` 保留为第一个理由 |
| `GET /api/ai-research/context` | 返回关键词资料及可选语义知识候选；语义候选默认不注入调研 |
| `POST /api/shares` | 使用统一安全抓取器，创建待审核分享（`share_submissions`） |
| `POST /api/radar-feedback` | 相同用户、候选和反馈类型幂等 |
| `POST /api/admin/radar/sync` | Admin-only；触发雷达同步并返回 run id |
| `POST /api/comments/{id}/nominate` | 登录成员提议将顶层评论沉淀为知识；幂等进入 nominated |
| `GET /api/team-members` | 登录成员搜索可用团队成员，用于评论 @ 选择器 |
| `GET/PATCH /api/me/notifications` | 查询自己的通知 / 全部标为已读 |
| `PATCH /api/me/notifications/{id}` | 仅收件人标记单条通知已读 |
| `POST /api/admin/radar/{id}/dismiss` / `restore` | Admin-only；软屏蔽或恢复雷达条目并写审计 |
| `POST /api/admin/shares/{id}/review` / `comments/{id}/promote` / `topic-proposals/{id}/review` | Admin-only；分享审批、评论提炼与专题提案审核并写审计 |
| `GET/PUT /api/admin/models` | Admin-only；读写 `routes.json` 持久模型路由覆盖及查询 provider `/models` |
| `POST /api/ai-research/plan` | 规则推断 objective、返回 Research Brief 与匹配专题/建议上下文 |
| `POST /api/admin/topics/synthesize` | Admin-only；触发专题综述重建（含可点击引用） |
| `GET/PATCH /api/topics/{slug}/follow` / `/viewed` / `/issues`；`GET /api/me/topics` | 关注、未读推进、议题读取与我的专题聚合 |
| `POST /api/radar/{id}/refresh` | legacy enriched 模式下重取 Zread 远端文档缓存，失败保留旧缓存 |
| `GET /api/admin/llm-usage` | Admin 查询 LLM 用量审计汇总 |
| `/api/reading/*` | Chrome Reader 扩展平台模式鉴权 API（PKCE 换令牌、翻译/图文问答/保存/简报/投稿） |

错误响应使用稳定业务码和 `request_id`，不把供应商错误、prompt、access token、API key 或 secret 直接返回前端。

---

## 八、运行底线

- BFF 日志：`request_id`、脱敏用户、角色、route、latency 和 status code。
- Job 日志：状态、step、elapsed、attempts、来源数、失败分类和 token 用量；不记录正文或 prompt。
- 每日 pg_dump 备份；恢复点目标 24 小时内，恢复时间目标 2 小时内。
- 导入原文件不进入数据库备份或应用日志。

AI 调研、雷达轻量解读和用户分享摘要共用成本预算并逐档记录；文件转 Markdown 是确定性本地转换，不调用模型。

---

## 九、主要风险与处理

| 风险 | 处理 |
|---|---|
| 长任务超时、重复计费或永久 running | DB queue、幂等 key、租约、心跳、重试、超时 |
| URL SSRF | 统一抓取器、逐次重定向 IP 校验、大小与时间限制 |
| 文件携带恶意 HTML 或静默丢内容 | MIME + 扩展名校验、HTML 清洗、warnings、临时文件清理 |
| 私有草稿或追问泄露 | BFF owner 过滤，不进入公共搜索和 comments |
| 外部资料 prompt injection | 不可信资料边界、注入文本降权、来源与推断标识 |
| Admin 审核积压 | 雷达采用自动排序 + 负向治理；Admin 待处理数只包含分享和评论提炼 |
