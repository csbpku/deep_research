# PostgreSQL 触发器、生成列与存储过程契约

> **单一真相视图**：本文件汇总当前在 PostgreSQL 线上生效的所有触发器、生成列（`GENERATED ALWAYS AS ... STORED`）与关键数据库函数，以及它们最后一次被定义/修改的 migration 文件路径。
>
> **为什么必须先看这里**：Web 走 Prisma，AI Engine 走 psycopg 裸 SQL。部分核心业务规则（评分公开资格、外部阅读条目资格、全文索引、事件唤醒、19 张表的噪声删除保护、Token 额度原子预留）**直接由数据库保证**；修改相关表结构或写 SQL 前必须核对以下不变量。本文件由 `scripts/check-db-triggers-contract.mjs`（并经 `pnpm test`）与 `apps/web/prisma/migrations/*/migration.sql` 自动对账。

---

## 1. 事件唤醒（`LISTEN / NOTIFY`）

| 触发器 / 函数 | 目标表 / 触发条件 | 作用与频道 | 最新 Migration |
|---|---|---|---|
| `ai_queue_wakeup` / `notify_worker_queue('ai')` | `ai_research_jobs`（status, `nextRetryAt`） | 向 `ai_worker_wakeup` 发送 `ai` 加速任务认领 | `20261209000000_event_wakeups` |
| `ai_review_wakeup` / `notify_worker_queue('review')` | `ai_research_jobs`（`reviewStatus`） | 向 `ai_worker_wakeup` 发送 `review` | `20261209000000_event_wakeups` |
| `research_review_wakeup` / `notify_worker_queue('review')` | `researches`（`reviewStatus`） | 向 `ai_worker_wakeup` 发送 `review` | `20261209000000_event_wakeups` |
| `review_run_queue_wakeup` / `notify_worker_queue('review')` | `research_review_runs`（`executionStatus`） | 向 `ai_worker_wakeup` 发送 `review` | `20261209000000_event_wakeups` |
| `share_queue_wakeup` / `notify_worker_queue('share')` | `share_submissions`（status） | 向 `ai_worker_wakeup` 发送 `share` | `20261209000000_event_wakeups` |
| `import_queue_wakeup` / `notify_worker_queue('import')` | `content_import_jobs`（status, `nextRetryAt`） | 向 `ai_worker_wakeup` 发送 `import` | `20261209000000_event_wakeups` |
| `submission_queue_wakeup` / `notify_worker_queue('submission')` | `radar_submissions`（status, `nextRetryAt`） | 向 `ai_worker_wakeup` 发送 `submission` | `20261209000000_event_wakeups` |
| `evidence_queue_wakeup` / `notify_worker_queue('evidence')` | `research_evidence_tasks`（status） | 向 `ai_worker_wakeup` 发送 `evidence` | `20261209000000_event_wakeups` |
| `evidence_job_wakeup` / `notify_worker_queue('evidence')` | `ai_research_jobs`（UPDATE OF status） | 向 `ai_worker_wakeup` 发送 `evidence` | `20261209000000_event_wakeups` |
| `ai_job_progress_wakeup` / `notify_ai_job_progress()` | `ai_research_jobs`（`AFTER INSERT OR UPDATE` 关键进度/终态字段） | 向 `ai_job_progress` 发送 `job.id`，驱动 Web BFF SSE 实时推送 | `20261209000000_event_wakeups` |
| `review_job_progress_wakeup` / `notify_review_job_progress()` | `research_review_runs`（`AFTER INSERT OR UPDATE` 审核字段） | 若 `aiResearchJobId` 非空，向 `ai_job_progress` 推送审核快照更新 | `20261209000000_event_wakeups` |

**不变量**：`NOTIFY` 仅作为延迟加速器，不替代持久队列；消费者仍使用 `FOR UPDATE SKIP LOCKED` 抢锁，启动/重连与 60 秒兜底巡检保证消息丢失可恢复。

---

## 2. `summaries` 与 `researches` 派生列（生成列 `STORED`）

| 表.列 | 底层函数 | 规则摘要 | 最新 Migration |
|---|---|---|---|
| `summaries."isPublicScoreValid"` | `radar_public_score_valid("distilledScore", "distilledTier", tags)` | 校验 7 维评分非默认、维值在 `0..3` 且不全为 0、`total` 在 `0..100`、`profile`/`version`/`tier` 合法，且外部阅读标签下 `tier` 须与评分 `tier` 一致 | `20261208000001_hotpath_projections` |
| `summaries."isReaderItem"` | `radar_reader_item("originalKind", "canonicalUrl")` | 排除 `github_issue` / `github_pr` / `github_release` 及对应 URL 路径，作为公开阅读与专题入选门槛 | `20261208000001_hotpath_projections` |
| `summaries.excerpt` | 内联 `left(body, 1201)` | 为列表页提供有界预览，避免 TOAST 大正文解包；第 1201 字符保留 JS UTF-16 截断检测 | `20261208000001_hotpath_projections` |
| `researches.excerpt` | 内联 `left(body, 1201)` | 为调研列表页提供有界预览 | `20261208000001_hotpath_projections` |
| `summaries.search_tsv` | `radar_search_vector(title, interpretation, tags, body, "distilledTier")` + `radar_search_tags(tags)` + `radar_search_body(body, "distilledTier", tags)` | 站外阅读（`external_reading` 标签）或非 `skim` 条目在搜索向量中隐藏正文，仅索引标题/解读/标签 | `20261218000002_drop_legacy_radar_enrichment`（标签函数定义于 `20261208000003_search_projections`） |
| `summaries.search_body_prefix` | `radar_search_body(body, "distilledTier", tags)` | 同样遵循写时脱敏（redaction），防止外部阅读模式泄露缓存正文（`lower(left(..., 2000))`） | `20261218000002_drop_legacy_radar_enrichment` |
| `summaries.search_snippet` | `radar_search_body(body, "distilledTier", tags)` | 优先取 `interpretation`，否则按 3 参数 `radar_search_body` 取前缀片段 | `20261218000002_drop_legacy_radar_enrichment` |
| `researches.search_tsv` | `research_search_vector(title, conclusion, body)` | 研究稿与知识卡片实时全文索引向量（`simple` 分词） | `20261208000003_search_projections` |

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
| `sync_url_references` & `truncate_url_references`（调用 `url_reference_tokens()` / `refresh_url_references()` / `url_reference_url_key()` / `url_reference_source_key()`） | **19 张引用源表**：`comments`, `user_bookmarks`, `radar_feedback`, `radar_annotations`, `share_submissions`, `researches`, `research_sources`, `research_citations`, `ai_research_jobs`, `ai_research_sources`, `ai_research_conversations`, `ai_research_conversation_messages`, `radar_submissions`, `topic_candidates`, `topic_issue_candidates`, `topic_proposal_candidates`, `topics`, `radar_tracked_repos`, `research_review_checkpoints` | 任意写入/更新/删除/截断时实时提取文本中的 URL、UUID 及置顶仓库标识符写入 `url_references`；物理删除确认噪声前由 Python 侧二次做严格规范化核对。`url_reference_state.ready=false` 时禁止作出无引用判断 | `20261208000030_url_reference_index` + `20261209000013_review_delta_url_references` + `20261218000001_drop_legacy_radar_chat` |

**重要约定**：新增或删除任何包含外部 URL、Summary UUID 或研究引用的表时，必须同步更新 `url_references_source_check` 约束、触发器清单与本文档。

---

## 5. LLM Token 额度原子计数器

| 对象 | 目标表 / 时机 | 规则摘要 | 最新 Migration |
|---|---|---|---|
| `reserve_llm_budget(...)` | 存储过程（AI Engine 事务调用） | 按用户滚动天数（`user:<uuid>:<days>`）与平台 UTC 自然日（`platform_daily`）以 `FOR UPDATE` 稳定加锁、清理过期条目的贡献后检查上限；超限抛出 SQLSTATE `P0429`，通过则在 `llm_token_budget_events` 写入 `reserved` 预留行 | `20261208000040_llm_budget_counters` |
| `llm_budget_deadline(...)` / `llm_budget_initialize(...)` / `llm_budget_refresh(...)` | 存储过程内部辅助函数 | 计算平台 UTC 日切边界、按历史账本回填/初始化及刷新周期计数器状态 | `20261208000040_llm_budget_counters` |
| `sync_llm_budget_counters` / `truncate_llm_budget_counters` | `llm_token_budget_events`（`AFTER INSERT OR UPDATE OR DELETE` / `TRUNCATE`） | 保持 `llm_budget_counters` 与 `llm_budget_counter_entries` 与原始账本事务一致（包括裸 SQL 写入） | `20261208000040_llm_budget_counters` |
| `delete_llm_user_counters` | `users`（`AFTER DELETE`） | 清理被删除用户的计数器行 | `20261208000040_llm_budget_counters` |

---

## 6. 时间戳自动维护（`updatedAt`）

| 触发器 / 函数 | 目标表 | 最新 Migration |
|---|---|---|
| `<table >_touch_updated_at` / `touch_updated_at()` | `users`, `summaries`, `researches`, `ai_research_jobs`, `comments`（其余 4 张无 `updatedAt` 列的表已于 `20260722000000` 移除触发器） | `20260717000000_init_constraints`（缩减于 `20260722000000_remove_invalid_updated_at_triggers`） |
| `radar_tracked_repos_touch_updated_at` / `touch_radar_tracked_repo_updated_at()` | `radar_tracked_repos` | `20260806000013_setup_reconciliation` |
| `research_evidence_tasks_updated_at` / `set_research_evidence_tasks_updated_at()` | `research_evidence_tasks` | `20260907000009_claim_evidence_tasks` |

---

## 已移除的历史数据库对象（仅作审计记录）

- `ai_chat_sessions` / `ai_chat_messages`（及其 `sync_url_references` / `truncate_url_references` 触发器）：已随 `20261218000001_drop_legacy_radar_chat` 删除。
- `radar_queue_summary_enrichment` / `radar_enrichment_contract_ready`（以及旧 4 参 `radar_search_body` / 6 参 `radar_search_vector`）：已随 `20261218000002_drop_legacy_radar_enrichment` 移除或简化。
- `research_sources` / `ai_research_sources` / `comment_stars` / `content_import_jobs` 上的 `*_touch_updated_at`：已于 `20260722000000_remove_invalid_updated_at_triggers` 移除。
