# pgvector 个人知识检索实验

现有应用使用 PostgreSQL 保存研究和知识草稿，个人语义候选由可选的 [AnythingLLM 检索端点](../../packages/ai-engine/ai_engine/server/personal_knowledge.py) 提供。单独设置 `PGVECTOR_PERSONAL_SEARCH_ENABLED=1`、更换数据库镜像或执行本目录的 SQL 都不会切换应用的检索后端。

## 实验范围

- [local-semantic-schema.sql](./local-semantic-schema.sql) 面向单独准备的 pgvector 测试库，定义 `halfvec(1536)` 表、索引和混合检索函数。查询约束所有者、模型、知识类型、草稿状态及非空的确认索引文本。该 SQL 独立于 Prisma 迁移。
- [Python 查询助手](../../packages/ai-engine/ai_engine/personal_knowledge_vector.py) 接收调用者提供的向量，返回研究 ID。[基准 SQL](../../apps/web/scripts/pgvector-hybrid-benchmark.sql) 用于独立评估。
- 应用尚未向实验表写入向量，也未从检索端点调用查询助手。实际接入前需实现向量生成、更新和删除同步，验证所有者隔离、结果回查、索引失效与关键词回退。
