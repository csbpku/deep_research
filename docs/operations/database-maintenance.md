# PostgreSQL 热路径迁移与无损空间维护

适用环境仍为 2 vCPU / 1.8 GiB VPS；本页是操作手册，不会自动执行生产维护。合并、发布与生产数据库操作均需另行授权。

## P0-2 迁移顺序与恢复

先验证备份可在独立 PostgreSQL 16 实例恢复。使用仓库发布流程执行 `prisma migrate deploy`，不能使用 `db push` 覆盖生产结构。

- `20261208000001` / `00003` 添加 STORED 生成列，需要表重写及 ACCESS EXCLUSIVE 锁。应在维护窗口暂停入口与后台写入；预留完整表、索引、临时文件及 WAL 空间，并持续观察磁盘及复制滞后。`lock_timeout=5s` 仅限制等待锁，不限制实际重写时间。
- `00002`、`00005`–`00009`、`00011`–`00022` 每个迁移只执行一条 `CREATE INDEX CONCURRENTLY`。Prisma 使用多语句隐式事务，不能把多个 CONCURRENTLY 命令并到同一个文件。`00010` 仅删除与保留索引完全重复的 `summaries_source_createdAt_idx`；历史低扫描次数不足以证明其它索引可删。
- `00030` 先安装 20 表同步引用触发器，`00031` 用 `FOR UPDATE` 锁定回填行；并发 UPDATE 读取最新版本，DELETE 不会被旧快照复活。准备标记与完整回填同事务提交；未就绪时引用查询 fail-closed。维护窗口应避免大批量写入；失败后不得手工把 ready 改为 true。
- `00040` 安装同步预算派生计数，`00041` 在短暂账本写锁内回填平台计数。用户滑动窗口首次使用时按用户初始化；每次新预留必须等待 PostgreSQL 原子事务提交。仅 best-effort usage audit 异步缓冲，容量 2048、批次 64、50ms 刷新。入队不等待数据库或队列空间；满队列及关闭后的记录会降级丢弃，写结构化告警并累计 `writer.dropped`，不反压模型主路径。数据/约束错误使批次降级为独立逐行事务，仅跳过毒丸行；连接/池等瞬态错误继续退避重试。关闭先停止生产者，再调用 `close(timeout_seconds=10.0)`（调用方可覆盖期限）；正常时完整 drain 后再关池，期限到仍未确认落盘的记录会计数告警、取消重试并释放队列。关闭哨兵有独立保留槽位，入队不持锁等待；驱动取消/回滚清理也不会无限延长该 drain 期限。这些降级仅用于 usage audit，额度账本仍同步 fail-closed。

迁移失败应保留原始日志，核对 `_prisma_migrations`、索引 `indisvalid` 及函数/列状态。失败的并发索引可能留下 INVALID 索引：核实失败对象后，在获授权的修复窗口删除该 INVALID 对象，按 Prisma `migrate resolve --rolled-back <失败迁移>` 流程重试；不得盲目标记 applied 或修改已发布迁移。整个 P0-2 迁移须通过独立空库完整重放与 `scripts/check-schema-drift.sh`。

应用回退可运行旧镜像，保留新增列、表与触发器。旧代码仍写原始账本和引用源表，新触发器同步派生状态；不通过删数据/删列实现回退。结构回退另建前向迁移并审核，不能编辑已经发布的 migration。

## 无损空间回收

历史噪声数据只能经现有审计入口 `python -m scripts.purge_scored_noise` 的计划、备份、归档、CAS 与审计流程处理。本流程不删除任何业务记录或历史正文，不改变其保留期限。

1. 记录 `pg_database_size(current_database())`、`pg_total_relation_size`、行数与关键约束，检查长事务及可用磁盘。仅统计物理大小不能区分空洞、活数据和索引，必要时在克隆库使用 `pgstattuple`。
2. 使用 `infra/pg-backup.sh` 创建备份并实际恢复到独立实例，核验行数、约束、引用等价性和应用健康。确认备份在数据库所在磁盘以外也可用。
3. 选择以下一种方式，逐表执行，观察锁、磁盘、WAL 与服务健康。先小表演练；失败立即停止后续表，保留证据。

维护窗口方案（阻塞目标表读写；独立 psql 会话，不能放入事务）：

```sql
SET lock_timeout = '5s';
-- 由维护者按实测体积和窗口设置 statement_timeout；不要盲目中断重写。
VACUUM (FULL, ANALYZE, VERBOSE) public.summaries;
-- 其余表按实测空洞单独决定：ai_research_sources / ai_research_jobs 等。
```

在线方案：确认 PostgreSQL 16 对应 `pg_repack` 扩展、客户端版本与主键要求，在恢复克隆中先演练，再按该工具文档逐表执行。工具需要额外磁盘且切换时仍需短暂强锁；不要因锁超时自动终止生产会话。未安装该扩展时优先采用已演练的维护窗口 VACUUM FULL，不在发布中临时安装扩展。

4. 重跑统计、精确行数/关键数据摘要、20 表引用保护等价验证、schema drift、索引有效性与核心读写冒烟。若业务数据校验失败，停止入口写入并按已演练备份恢复流程处理；物理重写不能用事务 rollback 撤销。

本地 dump/restore 本身会消除空洞，不能把恢复后的数据库变小全部算作 P0-2 查询优化收益。报告必须分别列出原始数据库、同一恢复基线与迁移后空间；只有实际执行且校验过的维护才能声称回收了空间。

## 派生索引的正确性边界

`isPublicScoreValid` 为 STORED 生成列，其 IMMUTABLE SQL 包装函数逐字使用 `RADAR_PUBLIC_SCORE_SQL`（只替换参数名），测试同时比对 PostgreSQL 表达式、原始 SQL 与 TypeScript 判定。规则更新必须同步函数迁移、重算生成值及等价性测试，不能只修改 Web 常量。

`url_references` 保存带索引的无损候选 token，查询使用 `lookup_key`，最终仍由既有 Python `reference_tokens` 判定。这里刻意不另写一份 SQL URL canonicalizer：跟踪参数、百分号编码、Unicode、自由文本 UUID 边界都必须保持旧行为。宽松 key/哈希冲突只扩大候选集，不改变最终保护结果；Unicode 路径使用保守的 host key，Unicode host 使用共享兜底 key。同步触发器涵盖 INSERT/UPDATE/DELETE/TRUNCATE 以及复合主键。`tools/verify_url_references.py` 保留旧 20 表只读 oracle，可用于迁移后的完整等价性校验。
