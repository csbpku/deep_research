# apps/web/prisma

> 数据库 schema 与迁移契约。当前包含 **54 个 model、33 个 enum、135+ 个历史 migration**，以及若干 PostgreSQL 触发器、生成列和存储过程。
> 修改 schema 或新增 migration 必须显式 review，并同步更新 [`docs/ARCHITECTURE.md`](../../../docs/ARCHITECTURE.md)、[`docs/contracts/database-triggers.md`](../../../docs/contracts/database-triggers.md) 与跨语言契约。

## 常用命令

```bash
pnpm --filter @deep-research/web exec prisma validate
pnpm db:generate
pnpm db:deploy
```

- 新增迁移后如需做约束冒烟检查，可使用事务内回滚脚本：
  `psql postgresql://postgres:postgres@localhost:5432/deep_research -f apps/web/prisma/preflight-smoke.sql`
- 线上与开发环境中已生效的 PostgreSQL 函数、触发器与生成列单一视图见 [`docs/contracts/database-triggers.md`](../../../docs/contracts/database-triggers.md)。
- 无损空间维护、迁移锁与恢复步骤见 [`docs/operations/database-maintenance.md`](../../../docs/operations/database-maintenance.md)。
