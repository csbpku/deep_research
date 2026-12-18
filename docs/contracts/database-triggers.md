# PostgreSQL 触发器、生成列与存储过程契约

> **单一真相视图**：本文件汇总当前在 PostgreSQL 线上生效的所有触发器、生成列（`GENERATED ALWAYS AS ... STORED`）与关键数据库函数，以及它们最后一次被定义/修改的 migration 文件路径。
>
> **为什么必须先看这里**：Web 走 Prisma，AI Engine 走 psycopg 裸 SQL。部分核心业务规则（评分公开资格、外部阅读层级推导、全文索引、事件唤醒、21 张表的噪声删除保护、Token 额度原子预留）**直接由数据库保证**；修改相关表结构或写 SQL 前必须核对以下不变量。

---

## 1. 事件唤醒（`LISTEN / NOTIFY`）

| 对象 | 目标表 / 触发条件 | 作用与频道 | 最新 Migration |
|---|---|---|---|
| `notify_worker_queue()` | `ai_research_jobs`、`researches`、`share_submissions`、`content_import_jobs`、`radar_submissions`、`research_evidence_tasks`、`research_review_runs` | 状态或 `nextRetryAt` 变更时向 `ai_worker_wakeup` 发送队列名（`ai` / `review` / `share` / `import` / `submission` / `evidence`）以加速唤醒 | `20261209000000_event_wakeups` |
| `notify_ai_job_progress()` | `ai_research_jobs`（`AFTER INSERT OR UPDATE` 关键进度/终态字段） | 向 `ai_job_progress` 发送 `job.id`，驱动 Web BFF SSE 实时推送 | `20261209000000_event_wakeups` |
| `notify_review_job_progress()` | `research_review_runs`（`AFTER INSERT OR UPDATE` 审核字段） | 若 `aiResearchJobId` 非空，向 `ai_job_progress` 推送审核快照更新 | `20261209000000_event_wakeups` |

**不变量**：`NOTIFY` 仅作为延迟加速器，不替代持久队列；消费者仍使用 `FOR UPDATE SKIP LOCKED` 抢锁，启动/重连与 60 秒兜底巡检保证消息丢失可恢复。

---

## 2. `summaries`（技术雷达）派生列与层级触发器

### 2.1 生成列（`STORED`）

| 表.列 | 底层函数 | 规则摘要 | 最新 Migration |
|---|---|---|---|
| `summaries."isPublicScoreValid"` | `radar_public_score_valid("distilledScore", "distilledTier", tags)` | 校验 7 维评分非默认、维值在 `0..3` 且不全为 0、`total` 在 `0..100`、`profile`/`version`/`tier` 合法，且外部阅读标签下 `tier` 须与评分 `tier` 一致 | `20261208000001_hotpath_projections` |
| `summaries."isReaderItem"` | `radar_reader_item("originalKind", "canonicalUrl")` | 排除 `github_issue` / `github_pr` / `github_release` 及对应 URL 路径，作为公开阅读与专题入选门槛 | `20261208000001_hotpath_projections` |
| `summaries.excerpt` / `researches.excerpt` | 内联 `left(body, 1201)` | 为列表页提供有界预览，避免 TOAST 大正文解包；第 1201 字符保留 JS UTF-16 截断检测 | `20261208000001_hotpath_projections` |
| `summaries.search_tsv` | `radar_search_vector(...)` + `radar_search_body(...)` | 站外阅读（`external_reading` 标签）或未过审高阶条目在搜索向量中隐藏正文，仅索引标题/解读/标签 | `20261208000003_search_projections` |
| `summaries.search_body_prefix` / `search_snippet` | `radar_search_body(...)` | 同样遵循写时脱敏（redaction），防止外部阅读模式泄露缓存正文 | `20261208000003_search_projections` |
| `researches.search_tsv` | `research_search_vector(title, conclusion, body)` | 研究稿与知识卡片实时全文索引向量（`simple` 分词） | `20261208000003_search_projections` |

### 2.2 层级与 Legacy Enrichment 保护触发器

| 触发器 / 函数 | 目标表 / 时机 | 规则摘要 | 最新 Migration |
|---|---|---|---|
| `radar_queue_summary_enrichment` + `radar_enrichment_contract_ready(...)` | `summaries`（`BEFORE INSERT OR UPDATE`） | 区分两条路径：<br>1. 含 `external_reading` 标签的条目：**保留 `distilledTargetTier`**，不要求服务端 `enrichmentStatus='ready'`，并清理挂起的 `pending/retryable` enrichment。<br>2. 非 `external_reading` 的传统站内条目：若目标为 `collection`/`deep_read` 但 enrichment/readerQuality/Zread 契约未就绪，**自动将 `distilledTier` 降级为 `skim`** 并入队 `enrichmentStatus='pending'` | `20260924000002_external_reading_tier_contract`（依赖 `20260915000001_enforce_radar_enrichment_tier`） |

---

## 3. 全文搜索同步（`search_docs`）

| 触发器 / 函数 | 目标表 / 时机 | 规则摘要 | 最新 Migration |
|---|---|---|---|
| `sync_search_docs_summary` / `sync_search_docs_from_summary()` | `summaries`（`AFTER INSERT OR UPDATE OR DELETE`） | 仅当 `status = 'published'` 且 `publishedAt IS NOT NULL` 时事务内写入/更新 `search_docs(type='summary')`；草稿或删除立即清除 | `20260723000001_w4_triggers_and_constraints` |
| `sync_search_docs_research` / `sync_search_docs_from_research()` | `researches`（`AFTER INSERT OR UPDATE OR DELETE`） | 仅已发布（`status = 'published'` 且 `publishedAt IS NOT NULL`）同步至 `search_docs`（`long_research` 或 `knowledge`）；同时索引 `judgement` 与 `judgementScope` | `20261117000007_search_docs_knowledge_judgement` |
| `zz_search_ranking_metadata` / `sync_search_ranking_metadata()` | `researches`（`AFTER INSERT OR UPDATE`，按字母序在 upsert 后执行） | 同步 `search_docs."searchJudgement"` 与 `"searchJudgementReviewAt"`，保证 `LIMIT` 之前的判断时效加权排序稳定 | `20261208000003_search_projections` |

---

## 4. 确认噪声删除保护（`url_references`）

| 对象 | 覆盖范围 | 规则摘要 | 最新 Migration |
|---|---|---|---|
| `sync_url_references` & `truncate_url_references`（调用 `url_reference_tokens()` / `refresh_url_references()` / `url_reference_url_key()` / `url_reference_source_key()`） | **21 张引用源表**：`comments`, `user_bookmarks`, `radar_feedback`, `radar_annotations`, `share_submissions`, `researches`, `research_sources`, `research_citations`, `ai_research_jobs`, `ai_research_sources`, `ai_chat_sessions`, `ai_chat_messages`, `ai_research_conversations`, `ai_research_conversation_messages`, `radar_submissions`, `topic_candidates`, `topic_issue_candidates`, `topic_proposal_candidates`, `topics`, `radar_tracked_repos`, `research_review_checkpoints` | 任意写入/更新/删除/截断时实时提取文本中的 URL、UUID 及置顶仓库标识符写入 `url_references`；物理删除确认噪声前由 Python 侧二次做严格规范化核对。`url_reference_state.ready=false` 时禁止作出无引用判断 | `20261208000030_url_reference_index` + `20261209000013_review_delta_url_references` |

**重要约定**：新增任何包含外部 URL、Summary UUID 或研究引用的表时，必须评估是否需要纳入 `url_references_source_check` 约束与触发器清单。

---

## 5. LLM Token 额度原子计数器

| 对象 | 目标表 / 时机 | 规则摘要 | 最新 Migration |
|---|---|---|---|
| `reserve_llm_budget(...)` | 存储过程（AI Engine 事务调用） | 按用户滚动天数（`user:<uuid>:<days>`）与平台 UTC 自然日（`platform_daily`）以 `FOR UPDATE` 稳定加锁、清理过期条目的贡献后检查上限；超限抛出 SQLSTATE `P0429`，通过则在 `llm_token_budget_events` 写入 `reserved` 预留行 | `20261208000040_llm_budget_counters` |
| `sync_llm_budget_counters` / `truncate_llm_budget_counters` | `llm_token_budget_events`（`AFTER INSERT OR UPDATE OR DELETE` / `TRUNCATE`） | 保持 `llm_budget_counters` 与 `llm_budget_counter_entries` 与原始账本事务一致（包括裸 SQL 写入） | `20261208000040_llm_budget_counters` |
| `delete_llm_user_counters` | `users`（`AFTER DELETE`） | 清理被删除用户的计数器行 | `20261208000040_llm_budget_counters` |

---

## 6. 时间戳自动维护（`updatedAt`）

| 触发器 / 函数 | 目标表 | 最新 Migration |
|---|---|---|
| `<table >_touch_updated_at` / `touch_updated_at()` | `users`, `summaries`, `researches`, `research_sources`, `ai_research_jobs`, `ai_research_sources`, `comments`, `comment_stars`, `content_import_jobs` | `20260717000000_init_constraints` |
| `radar_tracked_repos_touch_updated_at` / `touch_radar_tracked_repo_updated_at()` | `radar_tracked_repos` | `20260806000013_setup_reconciliation` |
| `research_evidence_tasks_updated_at` / `set_research_evidence_tasks_updated_at()` | `research_evidence_tasks` | `20260907000009_claim_evidence_tasks` |
