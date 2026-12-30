# 会话协作（`builtin:collaboration`）

在当前会话说明要谁处理什么、是否需要回复。助手可以新建会话，也可以把追加要求发给原会话。你可以继续聊天。收到结果后，发起会话核对原问题、后续消息和证据，再向你汇总结论。

## 资源授权

指定来源会话、接收方或项目只选择业务对象。宿主按[当前策略](../guides/resource-access.md)检查调用者、委托链、实际会话和项目归属。拒绝单个操作返回 `403 resource_forbidden`。检索先过滤无权读取的记录，再计算总数和分页。项目移动仍须等待全部在途工作结束。

| 操作 | 检查范围 |
| --- | --- |
| `activity`、`artifacts`、`handoff_candidates` | 读取会话、执行子会话和候选成员。产物查询返回前复核所有计入总数的来源。 |
| `suggest_discussion`、`discussion_source`、`topics`、`bring_back` | 建议和草稿只读。关联在输入实际落位后建立。带回结论需要两端和话题的 `write`，选用产物还要能读取产物所在的会话。 |
| `send`、`retry`、`brief_assistant` | 检查来源和目标的 `send`，实际投递还检查目标的 `run` 和证据读取权。新建会话沿用宿主的项目权限。 |
| `messages`、`relations`、`publish_reply` | 读取消息、参与会话和有关证据。公开回复前重新核对原请求、实际回复和接收方。 |
| `stop_waiting`、`withdraw`、`handoff`、`takeover` | 检查消息及原接收方的 `control`。撤回还需要队列所在会话的 `control`，改投要核对新接收方的 `send` 和 `run`。 |
| `wait`、`waits`、`wait_cancel` | 注册和唤醒检查目标的 `send`、`run` 及事件来源读取权。列表只显示可读的等待和证据。取消需要 `control`。 |
| `consult`、`consult_status`、`consult_cancel` | 发起时核对来源、目标和所选资料，在新会话投递。并发等待者及查询者各自复核读取权。取消检查 `control`，销毁临时会话检查 `manage`。 |
| `effect`、`effects`、`effect_check`、`effect_cancel` | 区分审批会话和回执所在会话。批准后复核写权限及提供方目标。查询已有回执检查读取权，撤销待批请求检查 `control`。 |

`builtin:collaboration` 使用 `message`、`topic`、`wait`、`consultation` 和 `effect` 五种实例。消息由 `messageId` 标识，话题用 `来源会话 ID:讨论会话 ID`。等待、咨询和外部操作用 `会话 ID:请求号摘要`，其中摘要取 `SHA-256(JSON.stringify([requestId]))` 的前 32 个十六进制字符。消息发送与重试、等待注册使用 `send`，咨询发起使用 `run`，外部操作登记与回执核实使用 `write`，控制操作使用 `control`。读取实例不能代替会话或资料的读取权。

队列回复、缺失回复通知、等待唤醒、咨询恢复和临时会话回收按持久化的原委托执行。重启、重试和授权变更后重新检查权限。委托不包含凭据，公开结果不返回委托。回执能证明已受理或已执行，不能授权重发。已有回执关联提供方资源时，读取还会核对原契约、目标和当前权限。

## 发送和回复

`collaboration_send` 与 `builtin:collaboration.send` 使用同一份输入。指定 `targetConversationId` 时沿用接收方的角色、项目和环境。新建默认沿用来源项目，传 `targetScope` 可选择目标项目。按目标项目解析默认角色和环境，也可显式选 `profileId`、项目工作区或执行位置。`workspaceId` 与显式 `nodeId`、`cwd` 互斥。跨项目只传获准共享的附件和引用。`sourceConversationId` 默认取当前会话，受限令牌仍受调用范围约束。

每次新消息都用独立的 `requestId`。网络中断后按原参数和原编号重试。返回的 `messageId` 标识这条消息，`submissionId` 表示收件方已受理。是否已经得到答复可用 `messages` 回查。

| 意图 | 使用方式 |
| --- | --- |
| `request` | 发出请求，默认需要回复 |
| `append` | 用 `replyTo` 指向原消息或结果，补充要求或继续返工。需要回复的追加消息送达后，按新要求等待。原消息的回执仍单独核对 |
| `result` | 回复具体请求，可附消息、运行或产物证据 |
| `blocked` | 说明遇到的障碍和需要协调的内容 |
| `ack` | 只记录收悉，不唤醒对方，也不结束等待 |

`request` 和 `append` 在收件会话忙时默认插话（`steer`）。显式传入的 `whenBusy` 优先。用 `followUp` 排到后续回合，或用 `reject` 在忙时拒绝投递。静默回合保持隔离，有待答审批时拒绝投递。`queued` 表示已入队，实际进入回合后才变为 `delivered`。

`result` 和 `blocked` 自动选择投递方式，不能指定 `whenBusy`。发起会话的普通回合仍在处理发出该请求的输入时，回复可直接插话。系统在提交前再次核对回合归属。其他事项、已交接或被新要求取代的请求、无法核实来源的回复都等收件会话空闲后单独静默验收，不与当前回合的插话合批。任一方有待答审批时暂存回复，审批解除后重新判断。静默验收中，核实的结果可以直接形成答复。阻塞确需用户决策时，才用 `publish_reply` 指定相关消息并设置 `needsUser: true`。

普通进展由执行状态呈现。结果到达时由发起会话复核。点击正式答复上方的「协作回复」或「协作受阻」可查看、复制本次汇报原文，预览来源会话。多条汇报一起复核时，详情逐条展示本次采用的消息。单条汇报在能确认对应执行回合时展示模型及从该回合开始到发出汇报的用时。迟到的回复仍指向原消息。收到回复不会自动认定新要求已满足，也不授予执行外部操作的权限。

## 查询、交接与停止

- `relations` 按会话返回关联。`messages` 支持按 `related`、`project`、`global` 范围检索，使用 `q` 搜索、`messageId` 定位消息、`rootMessageId` 查阅同一请求下的追加与回复。用 `intent: "result"` 过滤结果。按创建时间倒序分页，`after` 取末项的 `createdAt` 和 `messageId`。
- `activity` 查看实际运行、待答与会话的未读结果。`artifacts` 检索会话及执行子会话的产物。查阅 `unavailable` 判断数据是否完整。进入「关联 → 历史记录」可搜索消息和查看来源。
- `withdraw` 撤回排队消息。`stop_waiting` 停止等待回复，保留历史和已有执行。停止具体执行时，使用相应提供方的运行编号或成员身份。归档、删除和停止执行各自独立。
- 明确交接或接管时，用 `handoff_candidates` 核对目标，调用 `handoff` 或 `takeover` 时提交当前回复会话、交接版本和目标范围。若有人已变更收件方，请重新核对。
- `wait` 可等待时间、一次条件检查、节点上线、指定回复、审批、消息、附件或触发输入。用 `waits` 查看，`wait_cancel` 取消。外部操作使用[审批与回执](work-effects.md)，结果不确定时只查原回执。

工作树只管理执行环境。完成后可合入并回收，后续仍可向原会话回复或发送追加要求。若指定了必须使用的目录、节点或工作树，执行前须核实，失效时如实说明原因。

## 选择下一步

| 想做什么 | 操作 | 保留的上下文 |
| --- | --- | --- |
| 从头开始 | 新话题 | 新输入框，沿用选定的角色和环境 |
| 单独聊一个问题 | 开始讨论 | 可编辑的简短背景、来源会话引用 |
| 回到已有话题 | 继续讨论 | 原会话的历史和草稿 |
| 从历史某一步换个方向 | 分叉会话 | 截至所选位置的会话历史 |
| 临时追问 | [临时问](btw.md) | 当前对话里的临时上下文 |
| 请另一个会话独立完成工作 | 在当前对话中明确要求派工 | 明确的要求、收件会话和回报关系 |


### 选择讨论的位置

「单独讨论」默认在当前范围新建会话。点「新建会话」可以搜索并改选同一范围的已有会话。要去另一个项目，先在「位置」选择项目，再决定新建还是选其中的已有会话。会话菜单里的「单独讨论」使用同一窗口，可以从空白正文开始。指定项目的讨论建议会预选并锁定该项目，建议点名的会话只能换成在该项目新建。

新建时直接使用完整草稿。可以切换角色和模型、调整思考档位与执行环境、使用模板和输入历史、展开编辑、添加附件和引用。切换位置会保留已编辑的正文，按新位置加载默认配置。首次发送失败且已创建会话时，重试仍发往该会话。

讨论转到已有会话时，先在目标输入框里添加附件再发送。若新建草稿已有本地附件或未完成的模板，窗口会提示先处理，避免遗漏内容。新增附件只写入目标会话。

系统会核对来源和目标归属。会话移动、项目归档或目录不可用时，窗口保留编辑内容并暂停提交。可复制草稿，核对位置后重新选择。跨项目讨论只带入所选背景和引用，不自动附上来源历史和项目记忆。跨项目带回结论时不能勾选「记为项目约定」。

## 追溯独立讨论和带回结论

保留来源引用并发送草稿后，等输入实际进入讨论会话，两端就能相互回查。只打开草稿、发送被拒或排队后撤回都不会建立新关联。同一来源与讨论会话保留首次关联。发起讨论无需先委托。结论归最初发起讨论的会话。分叉会话不继承关联。

在讨论会话顶栏点「带回」，核对目标会话后即可确认。首次默认填入最新回答的完整正文，也可选择其他回答或自行编辑。原会话时间线用一行「开启讨论」记录入口，点击可就地预览讨论会话。派工沿用已有派工记录。在「关联」中查看实时进度和带回的结论摘要，点「查看结论」可定位到讨论会话，点「修订」可更新结论。可以并排预览两份图片成果，选择其中一份随结论带回。其他文件使用预览入口。可选的文件和原文引用与结论文字分开保存。修订结论时需重新勾选才会追加项目约定。来源会话的下次对话会收到简短的回查提示，助手可按需读取最新结论。带回只保存资料，不向来源发送消息，不启动新回合。

只有显式选择记为项目约定时，才会把确认的文字追加到当前项目的 `MEMORY.md`。已有的相同整段文字会复用，其他记忆保留。再次编辑结论不会撤销此前写入的约定。要修改或移除旧约定，请在[项目记忆](memory.md)中核对后编辑。记忆插件不可用、项目禁用记忆、容量超限或写入失败时操作报错，不会改写角色记忆。

### 动作契约

- `discussion_source` 用 `conversationId`、可选来源位置和 `expectedScope`（如 `{ pluginId: "builtin:projects", id: "personal" }`，不能传 `null`）核对来源，返回引用、角色和工作环境。此查询不接收草稿正文，不创建会话。
- `suggest_discussion` 仍为只读提议。打开所选建议时，可额外传顶层 `sourceEntryId` 和 `sourceCallId`。前者须是来源会话的可见条目，后者须匹配讨论建议调用。只传调用编号时，查最近 60 条原生记录和可用的外部执行轨迹。较早的原生建议应同时提供条目编号。无法核实的锚点会报错。发送时原样保留返回的 `reference`，也支持没有锚点的普通来源引用。
- `topics({conversationId})` 只读返回 `{topics}`，按建立时间倒序列出该顶层会话参与的有效关联。每条记录含 `sourceConversationId`、`targetConversationId`、可选来源锚点、`createdAt`、`scope` 和 `canRemember`。已有结论时，`conclusion` 含 `text`、可选原文 `entryId`、`createdAt` 和本次是否记为约定的 `remembered`。传 `preview: true` 可只取长结论的片段，`conclusion.truncated: true` 表示正文不完整。指定 `peerConversationId` 并省略 `preview`，可读取与该会话关联的完整结论。用 `messages` 查阅协作请求和回复。
- `bring_back` 的 `conversationId` 是讨论方，`sourceConversationId` 是最初的来源。`text` 为确认后的非空文本。带回结论不单设字数上限，仍受通用请求体和存储容量约束。可选 `entryId` 必须指向讨论方的助手回答。`artifact` 传入 `{ id, conversationId }`，只接受该讨论及其执行后代的真实成果。可以从其他会话指定这两个已关联的端点来首次保存或修订结论。`scope` 原样取自 `topics`。有 `targetScope` 时一并原样传回。只有 `canRemember` 为真时才可选择 `remember: true`。成功后返回更新的关联。
- 必填 `expectedCreatedAt` 取自当前 `conclusion.createdAt`，首次带回传 `null`。若返回 `discussion_conflict`，请重新查询并核对最新结论。每次编辑提供新的非空 `requestId`，最多 256 字符。网络重试沿用相同标识和参数，返回原提交结果，不覆盖后续编辑。同一讨论会话复用标识提交不同内容会报 `request_id_conflict`。

任一会话归档、离开原归属，或项目归档、目录不可用时，原项目关联隐藏并拒绝带回。恢复原归属后可再次查看。删除任一会话会清除关联，已经写入的项目约定随项目保留。协作插件恢复时会核对尚未确认的投递凭据，并清理已删除会话的关联。项目记忆文件和讨论记录分开持久化。若记忆已写入后结论保存中断，请核对记录并用相同请求重试。

## 会话活动与结果

在会话顶栏打开「关联」。来源会话单列，同一个会话只显示一张卡。点击卡片可以预览会话、处理审批或继续沟通。项目会话可切到整个项目，个人助手可切到全局。跨范围的受限关联不展示请求、执行或未读细节。

展开卡片上的「请求」，可按原始请求查看追加要求和结果。点击标题查看最新消息，点「原问题」回到来源，点「查看结果」阅读回复、证据和附件。查看消息详情不会改变会话的已读状态。历史记录支持按标题、编号和正文检索。

卡片沿用会话总览的四种状态，按「需处理」「已完成」「进行中」「空闲」排序。待答、审批、阻塞和失败优先显示。实际执行期间显示「进行中」，包括静默执行。单纯等待回复的请求显示「尚未收到回复」。只有会话本身有未读结果时，卡片才会显示「已完成」。

`relations` 指定 `conversationId` 返回按会话去重的摘要。另传 `peerConversationId`，可用 `offset` 和 `limit` 分页读取该会话的请求。`latestMessageId` 定位最新有效消息，`resultMessageId` 定位最近一次有效结果。新要求送达后才收到的旧回复仍可在 `messages` 中查阅。

桌面端在主窗格的「更多会话操作」里选「选择会话在右侧对照」，搜索会话或输入编号。右栏锁定、有未保存的内容或屏幕较窄时，菜单会隐藏该入口。时间线上的「查看原文」仍可使用。工作台的「产物」支持预览、下载和引用。关联会话的历史已加载时，「定位到对话」可以打开引用文件的具体消息。

## 咨询项目或已有会话

| 目标 | 咨询 `consult` | 发消息 `send` |
| --- | --- | --- |
| 省略目标 | 使用来源项目的默认设置新建临时会话 | 在来源项目内新建工作会话 |
| 只指定项目 `targetScope` | 按项目环境新建临时会话，即使项目还没有会话也能咨询 | 在项目内新建工作会话 |
| 指定会话 `targetConversationId` | 新建临时会话，沿用指定会话的角色和执行环境，可按需回查原会话历史 | 复用指定会话，在原有上下文中执行 |

`builtin:collaboration.consult` 需要问题 `text` 和 `requestId`，省略目标时默认咨询来源项目。项目用 `targetScope: { pluginId: "builtin:projects", id: "<项目 ID>" }` 指定。同时提供 `targetConversationId` 时，系统校验该会话属于指定项目。每次咨询都新建临时会话，不自动分叉，也不会向原会话发送问题或登记工作。需要继承截至某一步的完整历史时，请在原会话显式选择「分叉会话」。

- 要核对具体消息，必须明确指定 `targetConversationId`，再用 `entryIds` 选择该会话中至多四条消息。
- 要核对项目资料，用 `resources` 指定至多两项。每项传 `resourceId`，可加 `offset`。对笔记库或目录可用 `path` 读取单篇笔记，或用 `query` 搜索。
- 咨询可按正常权限使用工具，仍受角色权限、目录限制和 [Plan Mode](plan.md) 约束。只问意见时只核查和回答，不擅自执行。核对结论时请检查原文和资料是否截断。
- 省略目标或只指定项目时，可以用 `workspaceId` 选择项目内的工作区。指定会话时采用其实际节点和目录，不能再传 `workspaceId`。目标正在处理别的消息也无需排队。
- 用 `requestId` 防重。重试同一次咨询须沿用原标识和参数。新问题用新标识。回复包含实际模型、节点、目录、引用及回答，`truncated` 标记回答是否截断。
- 等待中断后，在发起会话用原 `requestId` 调用 `consult_status` 查询。`running` 表示还在处理，`completed` 可查看 `result`。用 `consult_cancel` 明确停止咨询。`cancelled` 或 `interrupted` 都无法证明外部操作没有发生，先查真实回执。

## 向个人助手发送项目事件

用户或已配置的触发器（`trigger`）明确要求通知时，可调用 `builtin:collaboration.brief_assistant`。用 `conversationId` 指定有效的项目成员会话，提供项目 `scope`、原始输入的 `sourceEntryId`、简短的 `summary` 和明确指定的 `assistantConversationId`。可以引用此前回合中可核实的原始输入。收件人必须是个人空间（`personal`）中未归档的 `@assistant` 顶层人类会话。用户发送时用 `@` 选择一个具体的会话，触发器则在配置中指定 `replyToConversationId`。原始输入必须与本次的收件人一致。只写号码、只提角色、引用多个会话或在 Webhook 正文中提供地址都不能确定收件人。系统不会根据最近活动推断收件人。

例如，你有日程和开发两个个人助手会话。若发布触发器明确要求通知开发会话，就必须传开发会话的编号。即使日程会话刚刚更新，收件人也保持不变。

每条来源输入只通知一次，首次尝试即固定收件人和内容。`brief_assistant` 在普通回合忙时默认插话。`submissionId` 只表示已受理。不能把其他 Agent 的消息当作新事件转发。协作结果直接回复原消息，不重复通知个人助手。

## CLI 示例

```bash
helmx collaboration suggest_discussion --conversation-id 12 --suggestions '[{"title":"远程缓存","description":"定位不同节点命中率差异的原因。","draft":"缓存在哪个节点失效？"},{"title":"依赖治理","draft":"继续上次的依赖分析。","targetConversationId":18}]' --json
helmx collaboration topics --conversation-id 18 --json
helmx collaboration bring_back --input '{"conversationId":18,"sourceConversationId":12,"text":"在 Linux 节点执行发布构建。","scope":{"pluginId":"builtin:projects","id":"personal"},"expectedCreatedAt":null,"requestId":"release-linux-1"}' --json
helmx collaboration activity --range global --json
helmx collaboration activity --conversation-ids '[12,18]' --json
helmx collaboration artifacts --conversation-ids '[12,18]' --q '设计' --limit 10 --json
helmx collaboration send --input '{"sourceConversationId":12,"targetConversationId":18,"text":"核对设计与实现，回复差异","requestId":"review-1"}' --json
helmx collaboration messages --conversation-id 12 --range related --json
helmx collaboration send --input '{"sourceConversationId":18,"replyTo":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","intent":"result","text":"核对完成，详见测试记录。","requestId":"review-answer-1"}' --json
```

`bring_back` 示例假定两个会话都在个人空间，请使用 `topics` 返回的实际范围。`replyTo` 请替换为实际请求返回的 `messageId`。
