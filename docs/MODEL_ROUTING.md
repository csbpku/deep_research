# Admin 模型选择

Admin 的「模型选择」分别配置 utility（日常雷达/问答）、research（研究分析写作）、translation（正文翻译）与 fallback。建议模型不是可用性或免费资格承诺；可填写已开通的精确 provider:model。服务商支持 MiniMax、DeepSeek、OpenAI、Anthropic、Gemini、Groq、OpenRouter。

## 生效与持久化

保存只写模型 ID，不写密钥、端点或任意环境变量；密钥仍由服务端环境配置。保存前校验该用途的凭据；备用需同时具备 light/heavy 凭据。重型凭据沿用 `*_API_KEY_HEAVY` 及成对 URL 解析规则。建议项不执行模型权限验证，不发起推理调用。

环境配置为基线，已保存的用途覆盖对应 canonical 槽位；显式的调用级模型配置（如 READING_VISION_LLM、RESEARCH_ASSISTANT_LLM、独立审核配置）仍具有优先级。恢复默认会移除全部覆盖；不是清空环境密钥。关闭 fallback 记录 null，明确阻止代码默认 DeepSeek 回退。

新的模型请求读取当前配置；已发出的请求不取消。在途多步骤任务可能在后续阶段采用新配置；需要同一模型跑完整任务时，应等任务结束再切换。独立 Reader 与 AnythingLLM 不受这里控制。图片接口未设置 READING_VISION_LLM 时跟随 utility；选择无视觉能力的模型前应配置独立视觉模型。不会重评历史雷达或自动重跑失败任务。

`LLM_ROUTING_CONFIG_PATH` 指向可写的绝对文件路径；未配置时页面只读。Compose 固定使用 `/data/llm-config/routes.json` 与专用 `llm-config` 持久卷，镜像预置目录所有权，不修改数据库 schema。备份/恢复需同时保留该卷；数据库备份不包含此配置。独立 worker/维护容器如需跟随配置，必须挂载相同卷并使用相同路径；未挂载的维护脚本沿用自己的环境。当前部署为单实例；未来多机需替换为共享配置存储。

文件写入采用固定锁文件、乐观 revision、临时文件 fsync 和原子替换；记录最近修改人及时间。版本冲突返回 409，不覆盖别人的选择。读取失败时关闭调用，不静默退回其他可能收费的模型。删除配置文件会恢复环境基线，应作为显式恢复操作。

## 免费层边界

OpenRouter 的 `openrouter/free` 或模型目录中实际存在的 `:free` 型号可供试用。选择它们时必须关闭 fallback 或选择另一个免费 OpenRouter 模型，避免回退到收费型号。不得把任意模型加上 :free 当作有效型号。路由名称不会保证第三方自定义代理的计费；端点和账号权限由运维负责核实。

Gemini/Groq 是否免费取决于服务商项目/账号套餐，API key 本身不暴露计费层级。不要把免费的试用额度当作全天后台容量保证；RPM/TPM/每日额度均需核对。此页面不提供自动购买、切换计费层级或超额转付费。

## API 边界

- Web `GET/PUT /api/admin/models`：requireAdmin + 统一同源变更校验；仅接受 revision/routes，不接受 actorId、URL、API Key。由会话填充 actorId。
- Engine `GET/PUT /internal/llm-routing`：既有 x-internal-token 中间件保护；响应仅含模型、凭据是否配置、revision 和最近编辑信息。
- 失败返回固定配置诊断，不透传供应商错误正文。此功能不调用付费探针；研究 preflight 继续只读目录检查。

## Reader 风格选择界面

每个用途采用服务商图标与搜索面板、可搜索模型列表，以及折叠的手动 ID。首次载入展示有效模型并标注跟随默认，不会自动产生写入；未显式配置模型时，日常任务、研究与翻译默认使用 `minimax:MiniMax-M4`。已有环境变量与 Admin 保存的选择仍优先，不随代码默认值自动迁移。切换服务商会清空该卡片的待选模型，补齐模型及凭据后才能保存。

读取列表通过 `GET /api/admin/models?provider=...&slot=...` 代理到 `GET /internal/llm-routing/directory`，服务端使用该用途的 light/heavy 凭据请求固定端点的 `/models`。不跟随重定向、限制响应大小及超时；只返回清理后的 ID/显示名，不透传凭据或错误正文。不发起推理调用。目录不可用时保留建议项和手动 ID；目录列出模型不表示当前账号具备推理额度。


## MiniMax M4 默认模型

标准模型 ID 为 `MiniMax-M4`，Admin 建议列表保留 `MiniMax-M3.1-Flash` 供显式切回。M4 与 M3.1 一样不支持关闭思考，默认 max；统一客户端继续将日常/翻译设为 low、研究设为 high，显式请求不思考时降到 low，并使用 max_completion_tokens，避免空正文截断或 400。此修改不改变凭据、端点或 DeepSeek 备用配置，也不重评历史雷达。独立 Reader 使用自己的配置。

依据：[MiniMax 官方 OpenAI 兼容接口](https://platform.minimaxi.com/docs/api-reference/text-openai-api)。这里选择标准 M4；官方文档标明 M4-Highspeed 仅按量付费开放，不作为套餐默认。具体套餐的 M4 权限和额度以账号为准，未通过真实推理验证。
