# 共享契约入口

这里记录 Web、AI engine、共享类型和运维流程需要遵守的现役约定。系统行为以 [技术方案](../TECHNICAL_OVERVIEW.md) 和当前代码为准；Agent 规则、完整内部契约与日期化验收记录保留在本地维护层。

| 文件 | 内容 | 何时查阅 |
|---|---|---|
| [env-and-scripts.md](env-and-scripts.md) | 环境变量、脚本及服务命名 | 修改运行配置时 |
| [database-triggers.md](database-triggers.md) | PostgreSQL 当前生效触发器、生成列与存储过程总览 | 修改表结构、队列或雷达/研究写路径时 |
| [radar-governance.md](radar-governance.md) | 条件治理、补救预算、确认噪声删除与恢复 | 维护生产雷达与核验重试时 |
| [radar-quality-checklist.md](radar-quality-checklist.md) | 每条雷达必需内容、例外、公开门槛与逐条检查 | 检查完整性和质量证据时 |
| [reader-model-requests.md](reader-model-requests.md) | Reader 扩展与平台模式模型请求契约 | 修改 Reader 模型调用与流式传输时 |
| [research-publication.md](research-publication.md) | 发布版本确认、事务并发边界及读者核验披露 | 修改研究发布、重新核验或导出时 |

修改契约时同时核对对应代码及消费者：跨语言唯一真值定义在 `packages/shared/contracts/`（`canonical.json` 与 `fixtures/`），共享 TypeScript/Python 类型位于 `packages/shared/` 和 `packages/ai-engine/ai_engine/contracts/`（由双端一致性测试校验），数据库定义位于 `apps/web/prisma/schema.prisma`（触发器文档由 `scripts/check-db-triggers-contract.mjs` 自动对账）。按项目规则评审 schema/migration；接口或状态行为变化同步相关文档，并执行适用的跨运行时验证。架构决策保存在本地维护层，不引用历史实施计划作为现役流程。

快照、用户原文、备份和逐条生产清单只保留在私有证据目录；新增公开契约及脱敏报告须逐文件审阅后纳入 Git，不整体强制加入忽略目录。
