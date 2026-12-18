# 技术方案总览

> 当前现役技术方案摘要；描述稳定的系统行为与边界。

## 1. 项目边界

Deep Research 是面向个人和小团队的技术调研平台，负责：

- 从 GitHub、arXiv、RSS、厂商更新和社区来源发现技术候选；
- 对候选做正文抽取、AI 解读、Distilled 评分和阅读等级分层；
- 按专题聚合候选，生成热点议题和带引用的专题综述；
- 支持 AI 调研七种产物（决策备忘[默认]、对比矩阵、学习路径、完整报告、快速判断、Slides 提纲、网页简报）和知识卡片；
- 提供独立 Chrome MV3 原网页阅读助手（`apps/extension/src/` 模块化架构）：在公开技术网页中按需全文翻译（含图片文字覆盖）、选段解读、连续追问、续读和本地收藏；雷达与研究库同步是可选连接；
- 支持登录、收藏、批注、评论、分享、全文搜索和 Admin 治理。
- AI 开题按关键词及专题自动展示本人已有判断和研究，只有明确选择的资料才带入调研；手动搜索和可选语义检索继续可用。语义索引只接收用户确认的笔记/判断，不收 Reader 摘录或完整报告。
- 雷达概览/详情支持记录个人判断，Reader 保存可携带经服务端校验的雷达身份并继承专题。保存确认与公开发布独立：本人已确认知识草稿可在专题和相关雷达再次出现，其他人仅能看到已发布研究。Reader 同页重读展示已有本地收藏和本人平台判断，保留来源及版本提示。“打开原文”是不拦截阅读的直链；“用 Reader 阅读”是次级入口，兼容扩展可唤起原生侧栏。安装说明只在显式请求时出现：用户可选择“未安装，前往商店”或“不用，直接阅读”，商店页面不承载动态原文返回链接。旧安装引导页直接重定向商店。
- 雷达“记录判断”的未提交笔记按 `radarSummaryId` 保留在本地（`dr:radar-judgment-draft:*`），重新打开对话框时恢复并提示“草稿已保留”，只有显式“丢弃草稿”或保存成功才清除；摘录与 AI 摘要不入库。
- 研究库的搜索与排序在服务端执行（`q` + `sort=newest|updated|title`）。客户端只过滤当前页会让“没有匹配项”在第 21 条之后变成假象，排序也会看起来像全库顺序。

当前不追求高可用多机部署或异地数据库自动切换。生产目标是单 VPS、受控账号、可恢复后台任务和可验证的内容质量；这是面向团队内部使用的单实例部署，不提供公开注册或订阅计费。`AUTH_BETA_MODE` 默认 `1`，新账号必须由 Admin 预先加入白名单；只有显式设为 `0` 才对外公开注册。

## 2. 运行拓扑

| 部件 | 责任 | 本地原生 | Docker / VPS |
|---|---|---|---|
| `apps/web` | Next.js 页面、BFF、NextAuth、Prisma | `3000` | `web:3000` |
| `packages/ai-engine` | FastAPI、LLM、雷达和后台 worker | `4000` | `ai-engine:4000` |
| PostgreSQL | 业务数据、队列、全文索引 | `5432` | `postgres:5432` |
| nginx | 公网反代、上传限制、健康路由 | 可选 | `80/443` |
| `apps/extension` | 独立 Chrome 侧栏、正文/图片处理、会话与收藏 | 加载解压目录 | Chrome 116+ |
| AnythingLLM | AI 调研助手的可选集成、个人知识语义索引及遗留雷达会话 API | 可选独立服务 | Compose 内网服务；宿主只绑定 loopback |

默认生产 Compose 运行 PostgreSQL、Web、AI engine 和 nginx，四服务内存上限合计 1,472 MiB（512/384/512/64 MiB）。原生 DirectResearchAdapter 不再依赖 `gpt-researcher`、`litellm`、`langchain-*`、`unstructured`、`spacy` 或 `numba`。AnythingLLM 通过 `anythingllm` profile 显式启用，功能与数据卷保留，UI/API 只绑定 VPS loopback；Chromium `render-review` 使用 `browser-review` profile。可选服务不属于默认生产资源预算；启用配置与边缘/备份契约见 [infra/README.md](../infra/README.md)。
个人知识索引使用独立于旧共享讨论 workspace 的 per-user workspace，`ANYTHINGLLM_PERSONAL_KNOWLEDGE_ENABLED` 默认关闭。

个人网站当前部署在 DigitalOcean US SFO3 的 1 vCPU / 2 GB / 50 GB VPS；可选服务保持关闭，后台批处理使用较低并发。Cloudflare 负责公网代理与严格 TLS，云防火墙和主机防火墙共同限制入口。旧 SG 主机已销毁，灾难恢复依赖有效备份和新建主机。私密配置、调度与恢复边界见 [infra/README.md](../infra/README.md#个人网站生产配置)。

## 3. 核心数据流

### 后台队列与进度

AI engine 用一条独立非池化 PostgreSQL `LISTEN` 连接唤醒调研、事实审核、分享抓取、导入、雷达投稿与证据交接 worker。通知只携带队列名；启动及重连执行全量检查，独立巡检每 60 秒用一个 SQL 快照检查待处理状态与过期租约。通知不替代持久队列，领取仍用 `FOR UPDATE SKIP LOCKED`，保留重试时间、心跳和租约恢复；导入与调研共享进程连接池及统一 reaper。退出时先取消并等待全部 worker 与统一 reaper，再 drain 审计，随后关闭 LISTEN 与 HTTP 池，最后关闭数据库连接池；中间资源关闭异常时仍按该顺序完成后续清理。

调研 checkpoint 做脏值校验，同阶段最多每 4 秒落盘一次，阶段变化和终态立即落盘；来源仅 upsert 新增或变更项，成功终态仍清理最终未采用来源。Web 用共享 `LISTEN ai_job_progress` 读取轻量 SSE 快照，保留重连检查、60 秒数据库兜底及 20 秒无查询心跳；SSE 打开时暂停客户端 5 秒轮询，隐藏页面暂停监听和定时刷新。`?view=progress` 支持私有 ETag/304，任务列表直接读 Prisma。完整结果以 `artifact.content` 和 `reviewRun.claims` 为准，原始正文可通过 `?include=raw` 显式读取。

鉴权没有跨请求的允许结果缓存：JWT 每次窄查 `id / role / disabledAt`，Reader 每次用一条 SQL 同查用户和令牌吊销；客户端会话只用于展示。Admin 数据聚合缓存 10 秒，每次 HTTP 请求仍重新鉴权。待审与未读横幅在独立 Suspense 中加载。

HTTP 调用在应用 lifespan 内共享 HTTP/2 keep-alive transport，Cookie 与请求头按客户端隔离；SSRF 抓取逐跳异步解析并验证全部 IP，固定 IP 的连接池按原始 origin 隔离。HTML/PDF 等同步解析在线程中执行，最多一个解析并发，取消后待线程结束才释放容量。应用存活期间将 CPython GIL 调度片限制至 0.5ms，最后一个 lifespan 结束后恢复。该调度优化不改变解析内容、预算校验或 Reader/OCR 协议。

### 雷达

```text
source sync
  -> transient original-source fetch (prefer full text; source snippet fallback)
  -> utility LLM brief + distilled score from the fetched text
  -> persist brief, score, URL and bounded source metadata; never persist full source text
  -> external reading entry (browser mode, default)
  -> topic workers retain their full-enrichment and review gates

legacy enriched mode (explicit opt-in only)
  candidate persistence -> 正文抓取 / enrichment -> reader quality -> content review
```

浏览器模式仍会在同步期间尽量抓取来源原文，供摘要和评分使用；全文只在处理期间暂存，不写入 summaries 或诊断正文，也不启动后续正文 enrichment。抓取失败或只拿到短内容时，按来源和安全条件使用来源摘要或有界 RSS 片段，并在评分依据中标明；片段的限制见下方雷达说明。用户阅读、翻译和保存由原文/Reader 完成。显式启用 legacy enriched mode 时才持久化站内阅读正文并执行后续质量与内容审核。网络失败、正文不完整、评分缺失、内容审核未完成和主题聚类失败不能互相伪装成成功。

评分和摘要对较长正文按章节/段落及离线保守 token 估算分块（默认每块约 6,000 token-equivalent），逐块提取证据/要点，再聚合全文结论；评分引用会对照当次抓取的原文校验。模型没有 tokenizer 可用时使用偏保守的混合文本估算，仍受来源抓取响应大小上限约束。分块正文不持久化。

### Enrichment 与审核

- 阅读等级统一为精读（`deep_read`）、速读（`skim`）、噪声（`noise`），原 `collection` 并入精读，用户收藏保持独立。新评分使用 Distilled 5.1，已有有效分数及版本保留；站外阅读迁移使用显式 Admin 来源核验和审计，默认不重评分。只有单独选定的旧噪声允许按当前标准复核。
- `distilledTargetTier` 保存评分得到的目标层级；`distilledTier` 表示雷达展示层级。传统服务端阅读模式下，目标为 `collection/deep_read` 但 enrichment 未完成时，实际层级为 `skim`；带 `external_reading` 标记的候选通过原文 URL/Reader 阅读，不要求服务端 enrichment，可保留评分层级。数据库 trigger 区分两种阅读路径，详情接口仍不返回外部阅读候选的缓存原文。
- `enrichmentStatus` 表示来源正文资产是否完成；
- `readerQualityStatus` 表示正文是否满足阅读质量门槛；
- `contentReviewStatus` 表示当前正文内容审核结果；
- `renderReviewStatus` 只属于可选 Chromium 页面审核，不是默认交付门槛。

当前默认审核路径是“正文质量检查 + 内容审核 + 可恢复 reconciliation”。历史 Chromium `unavailable` 不能代表当前内容审核失败；关闭 browser-review 时不会启动 Chromium，也不会重新创建 render 队列。

### AI 调研

Web 先创建可追踪任务，AI engine 通过 durable job store 异步执行研究、草拟、来源绑定、事实核验和产物入库。HTTP 请求只负责提交、查询和取消，不在请求线程内等待完整研究。

开题对话接受明确的命名对象与学习意图，不以固定关键词或句子长度要求用户补写决策背景。自动匹配的专题属于规划输出，不反向触发新一轮规划；问题或显式专题输入改变才重新匹配。对话创建时按输入顺序分配递增时间戳，追加规划消息及 SSE 追问时在同一事务内锁定会话、分配后续时间戳，避免同毫秒批量落库后被随机 UUID 打乱。

确认方案按“研究什么 / 交付什么 / 投入多少 / 参考什么”分组，产物、研究深度和来源策略分别为独立单选。未启动方案草稿按账户和会话隔离保存在当前浏览器，包含编辑后的重点、来源和输入；服务端会话保存与浏览器草稿保存是不同范围，不承诺跨设备恢复。已启动任务的配置回执以服务端持久化配置为准。保存消息失败不会重试启动研究；提交响应不确定时禁止重复提交，并引导查询任务历史。同浏览器的多个标签页通过账户/会话粒度的 Web Lock 串行提交并共享任务标记；成功后恢复既有任务，结果未知保留防重，缺少锁或本地存储时明确提示。

比较研究的对象只提取命名方案，排除场景和输出指令；维度优先采用用户确认的设置，再按问题推断相关维度。明确排除的部署、磁盘或回滚不计入覆盖门禁；用户明确要求这些维度时仍保留对应证据要求。

报告写作的可重试服务异常可进入基于已抓取资料的有界恢复；恢复仍无可读正文时只保留资料快照，不创建研究稿。备用模型与主模型相同时不进行虚假的切换，原始超时不会被覆盖成“没有报告”的内部错误；调用审计按真实异常类型记录，不把所有可重试异常都标成配额失败。

主写稿在 `DEEP_REPORT_WRITE_TIMEOUT_SECONDS` 总预算内给不同主备模型分配单次等待时间（预留 5 秒收尾），不再对同一长稿发起两次 75 秒短请求。MiniMax M4/M3.1 写稿使用独立的 `REPORT_WRITER_REASONING_EFFORT`（默认 `low`），不改变 heavy 凭据或正文输出预算；检索/规划仍保留原思考档位。主稿和恢复稿都检查长度截断，恢复输出在发布前同样完成引用回链；恢复不完整时不能创建完整研究稿。

小团队默认不启用每日任务/追问次数配额（`BUDGET_USER_DAILY` / `BUDGET_TEAM_DAILY=0`），正数仍可启用。普通/深度任务总预算分别为 1200/2700 秒，主稿 360 秒，基于已有证据的恢复写稿共享 420 秒；保留取消、租约、并发和网络安全保护。输出预算随 brief/standard/deep 为 4096/8192/16384 token，可显式覆盖；恢复遇截断时增加输出额度，不再强制降成千字摘要。模型或供应商上限不能被本地配置取消。已有部署的显式环境变量优先，不会因升级默认值自动放开。

研究问题和累计背景各允许 20000 字，超过边界明确提示，不再静默丢掉后续要求。数据库旧 `topic` / `context` 列仅保留展示摘要；完整问题、背景和引擎指令存于现有 `brief` JSON，队列获取时恢复完整指令，无需 schema 迁移。资料快照每来源保留最多 12000 字，列级摘要仍为 2000 字；写稿证据包默认 120000 字符，先为全部来源预留引用，再公平分配摘录，避免后面的来源完全消失。

指定网页先提取可读正文；长 API 文档按问题中的命名对象匹配真实定义章节/锚点，在 12000 字来源快照预算内保留多个相关章节，未匹配则回退有界正文。写稿、资料展示与审核使用可核对的持久快照；短数据库字段保留为预览。长快照必须与当前来源身份、标题和短账本一致才能用于当前审核，修改过的来源不能被旧快照覆盖。自动审核与 Web 使用同一完整研究 revision hash，正文 origin hash 仍单独表示原正文。新审核以 canonical-v1 标记统一证据哈希，在领取和完成前再次核对来源；来源变化会将审核标为 stale，历史未标记记录保留兼容路径。无可用来源在检索阶段停止，不启动无证据写作。

完成后的追问复用当前研究的来源账本和匹配的长快照，删除或改动过的来源不能从旧任务恢复；每来源最多 12000 字符，总证据包最多 120000 字符，并保留程序标识符。没有正式草稿的任务只在当前短预览与快照身份一致时升级正文。提问先于长报告写入模型上下文，保证长报告不会把本次问题截掉；外部原文始终作为不可信数据处理。

Slides 提供“精确技术 / 编辑式研究 / 明亮教学”三种风格，偏好仅保存在当前浏览器；切换不重新生成或改写研究内容。演示提炼少量要点，列表保留完整原文与引用。对照分栏和流程只使用原稿明确的分组或箭头序列。编号页独立计数，文稿前言进入封面，参考文献作为页外附录；在既有3–12页边界内，明确页数不会被每页要点数量覆盖，超出页数时保全内容合并，不静默删除章节。

研究助手对长草稿的改写、摘要和反方观点按全文分块处理；事实核验的声明抽取也覆盖完整报告。Reader 选择“整页”问答/解释时，正文按章节/段落和离线 token 估算分块、逐块分析并汇总；单块或汇总失败会明确失败，不返回伪装成全文结论的部分结果。默认每块约 6,000 token-equivalent，可分别用 `RESEARCH_ASSISTANT_CHUNK_TOKENS`、`RESEARCH_REVIEW_CHUNK_TOKENS` 和 `READER_ANSWER_CHUNK_TOKENS` 调整。分块正文仅在请求处理中使用，不持久化。

### 研究库与个人语义索引

PostgreSQL `Research` 是研究库权威数据源；AnythingLLM 只提供可选的个人知识语义候选，不另建个人聊天入口，也不复用旧共享雷达/讨论 workspace。

可选的原生 pgvector 路径放在 `infra/pgvector/`，默认关闭；只有运维显式切换
`pgvector/pgvector:pg16-alpine` 并应用专用 SQL 后才生效。检索函数在 SQL 内强制
`authorId`、`knowledge` 与 `draft` 三重边界，外部 embedding 以 `halfvec(1536)`
保存，主服务不引入本地 PyTorch 或额外 sidecar。

- Reader 在平台模式下保存为本人私人草稿；原文摘录与锚点保留为来源，不进入向量文本。索引只含本人笔记和确认过的 AI 结论。AI 调研稿自动入研究库、不复制整份报告；用户选中一条回答或报告判断并确认后，才另存为私人知识草稿。
- 知识索引文本与持久 outbox 操作在同一数据库事务提交。outbox 不设 Research 外键，以便硬删除后保留清理墓碑；worker 从数据库读取当前有效草稿和来源引用，再执行 upsert/delete，失败时退避重试。编辑会生成新一代任务；发布、归档和硬删除会排队移除向量文档。
- 每位用户使用独立的 `dr-private-<user UUID>` workspace。AnythingLLM 检索 API 只返回记录 UUID；Web BFF 按当前用户、`knowledge` 类型和 `draft` 状态回查数据库最新版本，不信任向量返回的文本。候选在“已有资料”中默认不勾选，用户确认后才写入调研 `sourceRefs`；AnythingLLM 关闭、超时或索引滞后时保留关键词结果。AI engine 还会重新校验调研来源权限。
- `ANYTHINGLLM_PERSONAL_KNOWLEDGE_ENABLED` 默认 `0`。旧共享讨论 workspace 不复用，历史已发布知识卡片不批量导入。

### 原网页阅读

独立 Beta 在用户点击扩展按钮后通过 `activeTab` / `scripting` 注入当前页，提取正文块、选段和正文图片。两种模式的全文翻译都由 MV3 worker 执行，关闭侧栏不会中断；独立模式直接使用用户配置的模型端点，平台模式只经鉴权的 Web `/api/reading/*` BFF。正文、图片和页面内容始终是不可信资料，排除表单、密码和 `contenteditable`；模型密钥不会进入网页或任务输入。

翻译按当前视口与一屏预取范围排序，保留全文覆盖；长文首批缩小，后续最多 24 块、约 3,000 字符。正常批次逐行处理 NDJSON `{"i":0,"t":"译文"}`；正文不携带重复的相邻 before/after 窗口，标题、紧凑提纲与术语置于固定系统前缀。JSON-only 供应商与旧平台客户端仍有兼容路径。缺失或冲突项只补对应段落；未完整结束的流撤销本批临时显示并保留失败项，不写成功缓存。

IndexedDB 使用各运行上下文的持久连接，翻译缓存上限 10,000 块，按时间索引淘汰旧写入。平台每次任务先鉴权读取模型配置身份；服务端共享缓存受 10,000 项与 16MiB 双重上限约束，按模型/端点/协议/提示词版本、语言、原文及术语版本区分。少于 80 个 Unicode 字符的段落额外保留标题身份；fallback 结果不会冒充主模型缓存。网页结果通过合批 IPC 与 rAF 读写分离应用，共享一个来自设计系统 token 的调色板样式；图片仍逐张高清处理并逐张展示。

阅读会话、选段、讨论和收藏留在 IndexedDB；滚动位置使用独立的小记录，云端 `PATCH /api/reading/session` 只合并位置字段，避免重传讨论历史。已关联的收藏直接 PUT 更新，仍保留幂等、所属用户与草稿状态校验。整页问答保留全文，单次提示词只携带一份正文；用于分块路由的阅读估算单独校准，金额账本仍使用保守估算与同步 PostgreSQL fail-closed 预留。超长文分析与每轮归并有界并发，失败时取消同轮任务。新平台客户端可先显示 Markdown 回答，再接收 JSON 证据尾部；逐字引用与安全锚点继续由服务端和客户端核对。

Reader 聊天提供默认关闭、记忆选择的“联网补充”。只有显式追问按需规划关键词并检索公开来源，翻译/总结快捷动作不搜索。独立模式直接查询获授权的 Brave/Bing 站点，平台模式经鉴权的 `/api/reading/search` 复用 utility 模型（兼容 `RESEARCH_ASSISTANT_LLM`）和搜索客户端；模型规划调用计入现有额度账本。只向搜索服务发送关键词，不发送原文正文、聊天历史、图片或模型凭据；网络摘要作为单独的有界 `webContext` 输入，最多四条，不能进入原文证据数组。原文 `[1]` 与网络 `[W1]` 分开标记，来源随对应对话保存/同步；失败回到原文回答并明确未联网核实。

界面语言默认跟随浏览器，当前提供简体中文和英文；中文浏览器区域变体统一使用简体中文，其他语言回退英文。翻译目标语言独立选择并记忆，不限制为界面语言。聊天按用户提问语言回答。

平台连接是可选层：连接后才调用 `/api/reading/answer`、`/api/reading/answer/stream`、`/api/reading/translate`、`/api/reading/translate-image`、`/api/reading/answer-image` 和 `/api/reading/save`，将用户确认的成果同步到研究库；平台不可用时，独立翻译、图片处理、讨论和本地收藏仍可用。研究库同步继续保留数据库幂等键和安全锚点校验。雷达的新外部原文入口不依赖 enrichment；`RADAR_READING_MODE=browser` 只停止全文持久化和后续 enrichment，不停止同步期间的临时全文抓取与评分。

平台翻译执行器最多四个并发批次；独立供应商调度仍保持每端点总并发四、后台翻译三。AI engine 的全局上限继续由 `RADAR_LLM_CONCURRENCY` 控制，并区分 Reader/Chat 交互通道与 Radar/Research 后台通道：后台保留一个交互空位，交互优先且对后台作有界公平让行，不抢占已发送的请求。槽位覆盖完整响应，最后一次失败不再等待无下一次调用的退避。专用 `TRANSLATION_LLM` 为空时兼容回退工具型模型；支持的非思考型号使用明确参数，MiniMax M4/M3.1 保持 low 而不强行关闭推理。

图像请求在 BFF 中只做鉴权、Origin、MIME 和流式字节上限检查，通过 `duplex: 'half'` 原样流转；AI engine 校验完整字段、6MiB 图像上限、规范 base64 与 PNG/JPEG/WebP 签名。请求流总上限 10MiB 为合法正文/历史的 JSON 编码留足空间。Web 不解码或重新编码图像，也不转发浏览器 Cookie/Authorization 给内部服务；响应、取消和超时覆盖完整流生命周期。`answer-image` 支持 SSE，浏览器仍可接收旧 JSON 响应。显式无文字且置信度 ≥0.9 时跳过第二次视觉调用；其余高清串行 OCR 与原图保留契约不变。应用层流式透传仍有网络缓冲，不代表内核零拷贝或零外部内存。

Reader 与 Monica 原网页交互的对照、技术阅读差异化、双模式权威数据边界和明确非目标见 [`READER_PRODUCT_DECISIONS.md`](./READER_PRODUCT_DECISIONS.md)。

雷达迁移由 `RADAR_READING_MODE` 控制，默认值为 `browser`。新同步尽量抓取来源正文用于当次摘要和评分，但不持久化全文；后续 enrichment/recovery 队列保持关闭。`originalKind` 描述内容形态（仓库/论文/Issue/文章），与全文是否入库解耦，站外阅读模式同样写入，消费端在字段缺失时按 URL 推导形态。专题刷新、议题提取与综合采用统一的公开阅读门槛：已评分的 external-reading 高价值候选使用入库摘要/判断参与专题，不要求持久化正文；旧站内阅读候选仍要求 enrichment、正文质量和内容审核通过。专题关联匹配标题、URL、内容标签及保存的摘要/判断，预设关键词支持中英文；噪声、未评分、已屏蔽/归档、未审核分享和 GitHub Issue/PR/Release 不进入专题。候选成员变化（包括总数不变时的替换）会清除综述缓存与输入 hash，下一轮重新生成。显式设置为 `enriched` 才运行旧的站内正文链路；历史行和显式 Admin enrichment 保留，便于渐进迁移和回滚。

初次同步、缺分补处理与修复统一按来源类型和文档 URL 选择评分 profile：RSS、厂商新闻和 sitemap 中，`docs.` 主机或独立 `/docs` 路径视为工程文档；其他内容沿用来源 profile。文档形态不表示来源权威或事实已核验。该路由只作用于后续评分，不隐式重评已有有效分数。

RSS 同步分别保留来源摘要和有长度限制的内容片段作为当次输入，仍优先抓取文章原文。原文暂不可用时，仅在 feed 配置、最终响应与文章的主机匹配等条件满足且不是限流、鉴权或安全拦截时，才使用片段生成摘要和初筛评分；片段不视为完整原文，界面保留证据提示，片段正文不写入全文或诊断。片段初筛为噪声时进入待核验诊断，不生成永久噪声回执；后续原文可读取时才按原文判断。管理员不能直接将片段诊断提升为普通候选。跨进程同时同步仍可能重复调用模型，不提供严格的全局至多一次保证。

雷达另提供可切换的「本次精选」视图：在当前筛选条件下读取公开排序前 100 条，按来源类别轮选并优先覆盖不同来源，最多展示 10 条。候选不足时保留可用内容；该选择不修改评分、公开资格或原列表，也不调用模型。完整排序与来源浏览仍可切换。

管理员可在雷达治理中显式添加预设的 Simon Willison 长文 Atom 或 NVIDIA Developer Blog RSS。预设不会随启动自动添加；添加前按规范化 feed URL 检查现有来源，不修改已存在来源的配置或启停状态。该入口使用事务锁处理并发添加，其他写入路径仍需遵守同一去重约定。

同步中的模型额度熔断：账户额度耗尽（区别于可自行恢复的临时 429）时，同一次同步停止后续模型调用；未处理候选记为 `MODEL_QUOTA_STOPPED` 诊断，不写摘要，下一轮自动重拾。源级重跑与缺分补写、enrichment 一并跳过，run 标记为 `partial` 并带 `AI_QUOTA_EXCEEDED`，不计入来源连续失败。

雷达导读按内容形态提问：工程文章、论文、开源项目和版本变化各有一组关注问题，混合来源（RSS、Hacker News、Reddit 等）保持通用导读。导读仍为 4–7 句纯文本段落，评分、层级与已有导读不变；成功写入的类型化导读带 `brief_typed_v1` 标签，前端不展示该标签。

可选管理告警：设置 `ADMIN_ALERT_WEBHOOK_URL`（飞书或通用 JSON，必须 https）后，多数来源失败、额度停止、增强失败、评分规则告警和来源自动暂停会推送给运维。同一告警键在去重窗口内只发一次，默认关闭；告警失败不影响同步结果，日志不记录 webhook 地址。

雷达状态治理通过 Admin 批量预检/执行和同源 SSH 维护核心完成，保留正文、历史诊断及引用，支持审计、条件写入、断点补救和安全回滚。已授权的确认噪声使用独立物理删除流程，要求当前有效噪声评分及无引用保护，原文抓取失败或片段不阻止处置，并先保留库外恢复归档；接口、预算和操作边界见 [`contracts/radar-governance.md`](./contracts/radar-governance.md)。

每条雷达的必需内容、条件字段与检查状态见 [质量清单](./contracts/radar-quality-checklist.md)。`scripts.audit_radar_quality` 在一致性只读快照下检查全部保留雷达，有效评分噪声单列；生产内存受限时使用隔离流式检查，执行边界见清单。字段齐全、评分有效、公开资格和语义质量分别记录。公开详情、列表/搜索、调研来源回查及专题管线复用有效评分门槛；专题候选、热点证据和趋势读取时也重新核对旧关联资格，不以历史关联直接授予公开资格。

来源轮询遇到有效运行租约时保留“仍到期”状态，下个 tick 再核查；部署中断留下的过期运行会先标记 `STALE_RUN_REAPED` 再按正常链路重试，避免一次跳过消耗整个轮询窗口。确定性抓取失败上限按来源、规范 URL、规范标题与出版时间共同判断，不阻断相同 URL 上的不同出版内容。

### 统一设计系统

Web 与 Reader 共享 `packages/design-system` 的字体、间距、色彩、断点和语义状态，使用真实的 MUI 9.5 与 Emotion。Web 通过 Next.js 15 的 `AppRouterCacheProvider` 收集服务端样式，领域组件位于 `apps/web/src/components/material/`；Reader 使用相同主题并对侧栏密度作适配。Markdown、网页译文覆盖层和复杂布局继续使用受共享 token 约束的原生 DOM/CSS。

Web 的主题模式由 next-themes 和 `dr-theme` 统一管理；旧 CSS 变量的生成桥接只用于尚需原生 DOM 的内容，不另维护颜色真值。修改基础值后运行设计系统生成器，提交生成 CSS 并执行 `--check` 和对比度测试。`/mui-demo` 仅为开发环境的真实雷达复用入口，生产返回 404。

### 原生研究候选与审核写入

`AI_ENGINE_ADAPTER=direct` 是默认原生异步研究引擎，`fake` 保持测试契约。Direct 使用结构化规划、并发检索、单次 URL 抓取与官方域补全，再流式写稿；截断后保留已生成正文并续写。官方域、证据编号和产物格式规则位于共享模块。独立事实审核与发布门槛继续由现有 worker 和 Web API 执行。

`RADAR_FUSED_SCORE_BRIEF=1` 为显式试验开关：单块完整来源直接进入同一次结构化评分和类型化导读调用；完整 5.1 scoring prompt 保持不变，只在末尾追加同一 JSON 的 `brief` 契约。生产默认继续使用零漂移 Score-First 顺序：先完成 Distilled 5.1 评分，仅为非噪声候选生成导读。融合路径因语义门禁未通过仍默认关闭。

事实审核的声明清单只记录一次，裁决按批次写入 `research_review_checkpoints`，并带 `claimToken` 和批次键；过期租约不能追加当前审核记录。Web 只为正在审核的 run 重建进度，最终不可变审核结果仍落在原有账本。批次使用滑动并发，保留失败隔离、原文逐字绑定和完整覆盖检查。同一输入的专题综述最多自动尝试3次，使用独立退避时间；新成员变化或管理员显式重试才重置次数，成功快照在替换提交前保留。

用量审计批次按 `requestId` 汇总供应商真实 token 回写研究任务，使用每任务行锁保证多进程汇总不丢计数；进度写入不能覆盖回0。预算预留继续走同步 PostgreSQL fail-closed 路径，审计仍为非阻塞、毒丸隔离且有界关停。

## 4. LLM 路由

业务代码只选择用途，不直接绑定供应商：

| 用途 | 环境变量 | 默认职责 |
|---|---|---|
| 重量级研究 | `RESEARCH_LLM` | DirectResearchAdapter 主流程 |
| 工具型调用 | `UTILITY_LLM` | 评分、摘要、审核、聊天、热点聚类 |
| 统一备用 | `FALLBACK_LLM` | 主路由失败后的 fallback |
| Reader 文本翻译 | `TRANSLATION_LLM` | 可选快速模型；为空兼容 RESEARCH_ASSISTANT_LLM / UTILITY_LLM |
| Reader 图像翻译 | `READING_VISION_LLM` | 默认跟随 `UTILITY_LLM`；可单独指定可接收图片的模型 |

Admin 的「模型选择」（[`MODEL_ROUTING.md`](./MODEL_ROUTING.md)）按日常任务、深度研究、正文翻译和备用模型设置持久覆盖（`LLM_ROUTING_CONFIG_PATH`），支持 Gemini、Groq、OpenRouter 的 OpenAI 兼容端点及既有服务商；密钥只从服务端环境读取，免费 OpenRouter 路由不能搭配收费备用，独立 Reader 与 AnythingLLM 不受该配置控制。

格式统一为 `<provider>:<model>`。当前默认模型路由为 MiniMax M4（`minimax:MiniMax-M4`）主模型、DeepSeek fallback；凭据只通过运行时环境注入。旧的 `SMART_LLM`、`FAST_LLM`、`STRATEGIC_LLM`、`BRIEF_LLM` 只作为兼容镜像，不是业务真相源。M4/M3.1 不支持关闭思考：共享客户端的工具型调用使用 `low`，重量级研究默认使用 `high`。

有效 fallback 与主路由相同时会被归一化为 `None`；清空变量仍可能使用代码默认值。AnythingLLM 的对话供应商独立配置，切换模型时需分别核对 AI Engine 有效路由与 AnythingLLM 设置。生产 registry Compose 可从 VPS 私有文件 `infra/anythingllm/.env` 加载设置快照，避免容器重建丢失供应商选择；通过 AnythingLLM API/UI 修改供应商后需同步更新该文件，不得提交凭据。嵌入模型与生成模型分别管理。

### 雷达缺分与判断维护

雷达摘要和评分先构造模型专用的可读文本，再按 token 分块：内嵌图片 data URI 不作为普通文本发送，SVG 中的可读标签、正文、图注和表格保留，阅读展示仍使用原始 Markdown。每次摘要/评分请求校验完整 prompt（包括章节、标题和指令）的输入预算；章节路径限制为160字符，不将超长单行或截断前缀当作标题；已完成分块的 token 用量在后续失败或取消时也保留。请求日志只记录字符数、token 估算及供应商响应 ID，不记录正文。

默认外部阅读模式的 arXiv 新发现只使用官方来源摘要做初筛，不自动通读每篇论文；其他长文一次提取最多3个均匀分布的原文块，摘要与最终评分复用同一份证据。未覆盖全文时标记为有限证据，上述摘要/抽样的低分不能写入永久噪声处置；GitHub 元数据判级与已有有效评分保持原规则。同步按单篇、来源和整个 pipeline 设置独立调用次数/token预算（见环境契约），失败、格式修正及传输重试共用预算；来源重试不重置 pipeline 预算。预算不足保留诊断，不当作供应商额度耗尽，也不在同一 pipeline 重跑该来源。运行 token 计数覆盖提取、摘要、评分及失败前已报告的用量；未知失败按保守预留量占用预算，但不伪造实际 usage。

本地真实模型默认关闭。使用独立测试凭据、`LLM_ALLOW_LIVE_CALLS=1` 和正数 `LLM_TOKEN_BUDGET_PLATFORM_DAILY_LIMIT` 后才允许真实验收；生产 Compose 显式设置 `LLM_RUNTIME_ENV=production`。普通 pytest 不加载 `.env` 的模型凭据，阻断外网与本机模型代理端口，默认关闭usage审计写入；SDK mock 仍可运行，审计持久化测试需显式指向隔离测试库并启用。显式 `live_llm` 测试还须传入 `--run-live-llm`，并满足同样的启用与预算条件。数据库中的测试审计不等于供应商实付，原生第三方SDK未报告 token 的调用仍须按未知用量看待。

供应商硬额度耗尽与瞬时 RPM/TPM 限流分别处理。MiniMax Token Plan 2056（含中文消息）会触发额度停止机制，跳过同路线立即重试，并在同一进程各 worker 间按端点和凭据共享冷却；独立备用路线仍可尝试。国内官方 MiniMax 路线通过只读余量 API 对齐耗尽窗口的重置时间，并每 5 分钟检查充值恢复；其他端点或查询失败按 `LLM_QUOTA_COOLDOWN_SECONDS` 冷却。冷却跳过不记成真实供应商调用。相同主备规格仍视为没有独立备用。

默认外部阅读模式在同步阶段尝试初评；初评降级后会保留缺分内容和诊断，URL 去重不会补分。`scripts.repair_radar` 提供独立于 enrichment 的持久恢复进程，覆盖现有自动雷达和已批准分享，包含归档/拒绝项；优先补有效评分，再补摘要与判断。每次至多两次单次模型请求，评分和摘要分阶段审计落库，已有有效评分保留；失败有明确代码、退避与次数上限，断点和调用预留先写持久卷。当前有效噪声评分且无用户/研究引用的自动雷达允许物理删除，原文抓取失败或片段不阻止处置，先将内容与关联诊断归档到库外，再同事务写审计和删除；审计中的最小出版身份阻止同篇噪声重新入库。新同步确认噪声后直接跳过入库，只保留无正文/摘要的已处置身份记录，避免同篇重复抓取和评分。操作、重排队及恢复边界见 [治理契约](./contracts/radar-governance.md)。

仍缺有效评分或摘要、经当前来源核验确认无法取得可用内容且无引用的自动雷达，可按独立来源处置策略删除；模型错误、临时限流、体积超限或未确认的 README 路径不直接进入删除清单。来源删除保留库内诊断历史，只结束对应当前待办；逐条恢复校验归档、提交审计和保留后整行指纹，拒绝覆盖后续修改。该策略通过显式 Admin 维护执行，具体资格与预检条件见同一治理契约。

摘要完成检查同时识别明确的来源不可读回复和仅凭标题推断的占位内容；有实质信息的论文摘要及诚实的证据限制继续保留。补救只替换缺失或占位字段，不覆盖有效评分。可读来源的七维全零结果仍不作为有效评分；仅显式 Admin 证据复核可独立确认其为噪声，须匹配真实模型调用、原文引句、来源hash及未变化的行，沿用引用保护、归档和事务审计；不会自动补造非零分数。细则见同一治理契约。

`packages/ai-engine/scripts/rescore_active_radar.py` 只补 `distilledScore IS NULL` 的条目，选取、处理前检查及落库均保护已有评分，包括旧版本评分；禁止 enrichment。`--minimax-only --state-file <path>` 必须成对使用，要求 research/utility 的 light/heavy 主路由均为 MiniMax 且有效 fallback 为 `None`。断点固定目标清单，按评分版本和证据范围隔离；普通失败进入 unresolved，需显式 `--retry-unresolved` 才重试。

`--include-archived` 同样要求 MiniMax 断点模式，默认仅使用库内已有证据；评分脚本可另外显式指定 `--transient-external` 临时获取原文，不落全文缓存。`backfill_radar_briefs.py` 只补空判断：活跃 external-reading 条目临时获取原文，归档条目在 `--include-archived` 模式下仅使用已有快照。证据或判断不足保持未解决，不根据标题生成占位内容。两种脚本的归档/活跃范围使用独立断点，不得混用。

评分脚本遇额度/429错误会取消同批未完成任务并保存断点；`--quota-wait-seconds` 默认18000秒，但当前循环最多等待900秒即清空等待截止时间并再次探测，因此不能保证实际退避5小时。判断脚本按15分钟暂停重试。两者均非已知供应商账户重置时间。评分日志记录各阶段耗时、调用和分块数量，模型审计 `requestId` 可与 `llm_usage_events` 对照，不记录正文。

持久雷达补救通过 `infra/docker-compose.radar-repair.yml` 运行 `python -m scripts.repair_radar`；一次性的补评与摘要回填脚本应在主 Compose 网络与凭据环境中显式执行，不自动运行部署。

Reader 平台模式图片翻译与图示问答仅接收扩展从当前页面读取的 PNG/JPEG/WebP 图片字节，不接收远程 URL 供服务端抓取。默认复用 `UTILITY_LLM`，因此该路由必须支持图片输入；若部署提供独立视觉模型，可设置 `READING_VISION_LLM` 覆盖。定位不足时保留原图并以关联说明呈现译文，避免错误覆盖原图内容。

共享 LLM client 负责有限重试、fallback、endpoint 熔断和 token usage 审计。业务 worker 仍必须提供自己的确定性降级或可恢复状态，不能用空结果冒充成功。

Token 用量预算由 `LLM_TOKEN_BUDGET_USER_LIMIT`、`LLM_TOKEN_BUDGET_USER_PERIOD_DAYS` 和 `LLM_TOKEN_BUDGET_PLATFORM_DAILY_LIMIT` 配置，两个额度上限默认 `0`（关闭）。个人额度按滚动天数计算，平台额度按 UTC 自然日计算；输入和输出 token 均计入。启用额度时，长篇 Reader 整页问答/解释、研究助手全文改写/摘要/反方观点、事实核验的声明清单会在首个模型调用前按全部分块预留额度，结束后按实际 usage 结算；其他调用仍按单次模型调用预留。供应商不返回 usage 时按预留量结算，未完成的预留在 TTL 到期后回收。额度触顶时当前明确暂停新任务并返回额度错误，不做排队；账本或数据库不可用时失败关闭，返回服务不可用状态。

### 数据库热路径与派生状态

Radar 列表和 summary surface 使用数据库生成的 `isPublicScoreValid`、`isReaderItem` 与有界 excerpt，公开分页最多 100 项。搜索使用持久向量及 GIN 候选、单次窗口计数，分页后再高亮和补齐研究详情；排序仍保留判断时效与个人草稿权限。研究库列表返回 excerpt，详情保留完整正文与安全披露，历史审核快照通过 `?include=audits` 按需加载。

噪声引用保护使用同步维护的 `url_references` 候选索引（原 20 表加 `research_review_checkpoints` 作为第 21 个引用来源，覆盖 P2-1 审核 delta 自由文本 URL），最终比较复用原有 URL/UUID 规范化规则，索引回填未就绪时拒绝作出无引用判断。导入 worker 复用应用连接池，表级租约恢复规则由进程统一 reaper 执行。预算原子计数与原始账本同事务提交，用户窗口精确滚动、平台窗口按 UTC；Radar 单篇首次真实模型调用前统一预留，缓存/墓碑跳过不写额度账本。独立 CLI 保留显式连接生命周期。usage audit 单独使用非阻塞的有界异步批量队列：溢出或毒丸行告警计数后降级，瞬态故障退避重试；服务退出在关闭连接池前尝试 drain，默认 10 秒截止，逾期取消并告警未确认落盘数量。无损空间维护、迁移锁、触发器总览与恢复步骤见 [数据库维护手册](./operations/database-maintenance.md) 与 [DB 触发器契约](./contracts/database-triggers.md)。

## 5. 认证与权限

- `AUTH_BETA_MODE` 默认 `1`：密码注册、OAuth 首次开户和旧激活接口都只接受 Admin 预先加入白名单的邮箱；显式设为 `0` 才会开放公开邮箱密码注册/登录；
- `AUTH_EMAIL_VERIFICATION=1` 时，密码注册必须先通过 SMTP 邮件中的一次性验证码；已存在但无密码的账号（Admin 预创建或仅 OAuth）只能在验证通过后设置密码，验证关闭时 `/api/auth/register` 直接拒绝，避免任何人凭邮箱地址接管账号；验证码仅以 HMAC 形式持久化，并有过期、重发和尝试次数限制；
- OAuth 首次登录要求邮箱已验证（Google `email_verified`，GitHub 取已验证邮箱）；`Origin: null` 的写请求被 CSRF 检查拒绝；限流用的客户端 IP 只取 nginx 设置的 `x-real-ip`（设置 `TRUSTED_PROXY_HOPS` 才信任 XFF）；雷达 `refresh` 仅管理员，`migrate`/`transform` 需登录；
- Google 和 GitHub OAuth 可选，均不限制邮箱域；`AUTH_GOOGLE_ONLY=1` 是兼容旧部署的开关，仅保留 Google；
- `ALLOWED_EMAIL_DOMAINS` 和 `AUTH_INVITE_CODE` 仅供旧 `/api/auth/activate` 兼容接口使用，不参与公开注册或 OAuth；该接口只能给 Admin 预建、`users.oauthProviders` 为空的普通成员设密码，admin 或任何 OAuth 登录过的账号一律 403（OAuth 成功登录时写入 `oauthProviders`，迁移已对有头像或无密码 admin 的存量用户保守回填）；
- `shaobo.chen@shopee.com` 是默认 bootstrap Admin；
- Admin、成员和匿名访问由 Web BFF 服务端校验，前端隐藏不是权限边界；
- 生产密码登录必须使用 HTTPS。

## 6. 本地服务生命周期

日常开发使用：

```bash
pnpm dev:web    # http://localhost:3000
pnpm dev:ai     # http://localhost:4000
brew services start postgresql@16
```

如果使用 `infra/launchd/` 的 macOS 常驻模板，模板中的 `KeepAlive=true` 会在子进程退出后自动拉起服务。彻底停止本地常驻服务时，必须同时卸载 launchd job 和 PostgreSQL：

```bash
launchctl bootout gui/$(id -u)/com.deep-research.web
launchctl bootout gui/$(id -u)/com.deep-research.ai
brew services stop postgresql@16
```

这不会删除 plist、代码或数据库。以后恢复时按顺序启动：

```bash
brew services start postgresql@16

launchctl bootstrap gui/$(id -u) \
  "$HOME/Library/LaunchAgents/com.deep-research.ai.plist"
launchctl bootstrap gui/$(id -u) \
  "$HOME/Library/LaunchAgents/com.deep-research.web.plist"
```

检查服务：

```bash
launchctl list | rg 'com\.deep-research'
brew services list | rg 'postgresql@16'
lsof -nP -iTCP:3000 -sTCP:LISTEN
lsof -nP -iTCP:4000 -sTCP:LISTEN
lsof -nP -iTCP:5432 -sTCP:LISTEN
curl -fsS http://127.0.0.1:3000/api/healthz
curl -fsS http://127.0.0.1:4000/healthz
```

代码变更后，launchd Web 使用的是 `next start`，需要先重新构建：

```bash
pnpm --filter @deep-research/web build
```

## 7. 部署策略

### 新克隆 / 本地 Docker

```bash
./scripts/setup.sh --quick
pnpm db:deploy
pnpm db:generate
```

Web entrypoint 和 setup 都会幂等补齐默认雷达源，并引导 bootstrap Admin。默认源、认证、环境变量和脚本契约分别见：

- [`docs/contracts/env-and-scripts.md`](./contracts/env-and-scripts.md)
- [`apps/web/.env.example`](../apps/web/.env.example)
- [`packages/ai-engine/.env.example`](../packages/ai-engine/.env.example)

### GHCR + 固定 SHA + VPS

GitHub Actions 在 CI 通过后构建 Web 和 AI engine 的 Linux/amd64 镜像，推送不可变 commit SHA 标签；VPS 只拉取该 SHA，不在生产机重新构建。VPS `.env`、数据库卷、备份和日志不进入镜像。

CI 保存同 SHA 的变更计划和已验证 Reader ZIP，Deploy 复用这两类产物。镜像并行构建，实际生产切换串行；部署文件先暂存，再与旧配置快照一起交给独立发布脚本处理。发布顺序、版本门禁和回滚边界以 [`infra/README.md`](../infra/README.md) 为准。

发布后至少验证：

```bash
docker compose ps
curl -fsS https://<host>/healthz   # liveness
curl -fsS https://<host>/readyz    # readiness（web 经 prisma SELECT 1，2 秒超时，失败 503）
curl -fsS https://<host>/ai-healthz
```

健康检查不等于功能验收。雷达同步、评分、enrichment、内容审核、热点议题和真实 LLM 调研要按 [`FUNCTIONAL_CHECKLIST.md`](./FUNCTIONAL_CHECKLIST.md) 验证。

## 8. 文档入口

- [`CODEBASE_MAP.md`](./CODEBASE_MAP.md)：新工程师 1 页代码地图（活跃路径 vs 可选/遗留路径与术语表）。
- [`ARCHITECTURE.md`](./ARCHITECTURE.md)：产品边界、数据模型、安全与部署架构。
- [`MODEL_ROUTING.md`](./MODEL_ROUTING.md)：Admin 模型路由持久配置与免费层边界。
- [`FUNCTIONAL_CHECKLIST.md`](./FUNCTIONAL_CHECKLIST.md)：功能验证路径与恢复场景。
- [`contracts/`](./contracts/README.md)：API、数据库触发器、环境与治理契约。
- 架构决策与日期化验收记录保留在本地维护层，不随公开文档发布。
- [`infra/README.md`](../infra/README.md)：部署与运维操作。
