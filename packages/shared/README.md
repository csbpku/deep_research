# @deep-research/shared

> Web（TypeScript）与 AI Engine（Python）共用的业务契约：错误码、状态枚举、Zod 请求校验、研究产物定义与产品事件。

## 模块

- `errors.ts` —— 稳定错误码、HTTP 状态映射与 `ApiError` 类型
- `states.ts` —— 业务状态枚举（AI job / import / summary / research / review / submission / role）
- `schemas.ts` —— Zod 输入校验（含 `reportType` 七种 AI 调研产物枚举）
- `artifacts.ts` —— 跨端产物渲染载荷契约（`ARTIFACT_TYPES`: `markdown | slides | table | chart`）
- `metrics.ts` —— 产品埋点事件名与 Admin 操作审计类型

## 使用

```ts
import { ERROR_CODES, AI_JOB_STATUS } from '@deep-research/shared';
import { CreateAiJobInput } from '@deep-research/shared/schemas';
```

## 修改与跨语言同步规则

1. 错误码、状态或产物契约变动时，必须同步更新 Python 镜像：`packages/ai-engine/ai_engine/contracts/{errors,states,artifacts}.py`（以及相关 `reading.py`）。
2. 同步核对 [`docs/contracts/README.md`](../../docs/contracts/README.md) 下的现役契约文档。
3. 修改后执行 `pnpm typecheck`、`pnpm test` 与 `cd packages/ai-engine && uv run pytest -q && uv run mypy ai_engine tools` 验证两端一致。
