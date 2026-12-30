# Pi Durable 会话引擎与状态闭环

> **读者、解决的问题与核心速览**
> - **适用读者**：微内核运行时开发者、CLI/HTTP 接口维护者与需要理解会话状态机及安全边界的插件作者。
> - **解决的问题**：保证多轮推理、并发插话、失败原地续跑、分叉血缘、人机审批与 Hub 重启后的会话状态始终一致且可追溯，并在人机全平权协作下守住来源诚实、防自毁自批与 CAS 并发边界。
> - **核心速览**：
>   - **单写者状态机 + 双水位**：每个会话由串行互斥锁保护，`appendWatermark` 与 `dispatchWatermark` 分离落盘真相与队列调度，支持 `steer | followUp | reject` 与失败回合原地 `continue`。
>   - **单连接双层持久化 + 增量缩容**：`state.sqlite` 以单连接 WAL 承载 `pi-durable` 持久真相表（`pi_*`）与 Helmx 镜像/FTS5 派生索引（`helmx_*`，`FTS_SCHEMA_VERSION = 4`，新库默认启用 `auto_vacuum = INCREMENTAL`），并支持 `view=compact` 紧凑审计视图与启动安全点无引用墓碑物理回收。
>   - **全平权协作与诚实边界**：`ownedBy`（`human` / `helmx`）负责 Web 前后台降噪分类与内部后台 GC `*Guarded` 核验，而非人机写权限墙；Agent、`process` Token 与插件全平权协作，内核强制来源诚实（`origin: 'agent'` / `ctx.humanChannel`）、防自毁自批（`409 self_mutation_forbidden`）、Plan Mode 只读守卫与只读 `forkedFrom` 血缘。

---

## 1. 核心定位与存储分层

Pi Durable 引擎以"确定性持久化优先"为目标，将单个会话拆分为三层职责明确的存储与运行态结构：

| 层级 | 载体 | 定位与恢复保证 |
| :--- | :--- | :--- |
| **真相层** | `state.sqlite` 中的 `pi_*` 持久表（`pi-durable` `SqliteStorage`） | 单连接 WAL 持久真相，记录会话分叉血缘、条目、任务、提交与文档修订；仅允许单点 `pi-gc.ts` 在启动前物理回收无引用墓碑整会话行。 |
| **镜像与派生索引层** | `state.sqlite` 中的 `helmx_*` 表（含 `helmx_conversations`、`helmx_tombstones`、`helmx_plugin_session_docs`、`helmx_fts*`） | 承载会话元数据、永久墓碑、单会话级联插件持久态与可重建 FTS5 全文索引；新库自动固化 `auto_vacuum = INCREMENTAL`。 |
| **内存运行层** | `ConversationLiveState`、`AskDoc`、`EventHub` 环形缓冲 | 承载 `bootId`、当前运行状态、双水位、`runFailure`、待审批 `AskDoc` 与实时 SSE 增量切片。 |

---

## 创建和发送的请求回执

`conversations.create` 和 `conversations.send` 在同一份 `state.sqlite` 中按操作和可选的 `requestId` 去重。`helmx_conversation_requests` 保存键摘要、规范化载荷指纹、内部输入 ID、会话 ID 和脱敏结果。客户端应生成 UUID。服务端接受 1 至 128 位 ASCII 标识符，首位为字母或数字，其余还允许 `._:-`。输入正文和附件内容不复制到回执表。

1. 校验参数后，按操作和键合并并发调用。先持久占用唯一键，再运行创建或输入钩子。指纹包含人类或智能体来源、目标、`expectedStateSeq` 与 `meta` 等规范化参数。对象字段顺序、`wait` 和 `verifyOnly` 不影响指纹。发送时设置 `verifyOnly: true` 只核实已有记录，未登记过的键返回 `404 request_id_missing`。指纹不同返回 `409 request_id_conflict`。
2. 同键重放先查结果，跳过已成功请求的状态及分组检查。创建返回原摘要，发送返回 `accepted` 和原 `submissionId`，或钩子消费后的 `handled`。`wait` 通过原提交等待回复，断开等待不会取消提交。Web 用户 HTTP 仍是直接人类输入，受管进程和智能体仍按 `agent` 处理。内部 SDK 输入 ID 独立生成。
3. 创建指纹包含 `scope` 与 `workspaceId`。提交前复核范围和配置，在同一事务中登记 `helmx_conversations`、写入顶层会话的初始归属文档并绑定请求的会话 ID。提交成功后才发布。首发只校验预期归属，重放已成功的请求不会重新选项目或撤销移动。绑定后若尚未保存摘要就中断，重放读取该会话的当前摘要。发送若缺少回执，按内部 ID 调用 SDK 的 `submissionByRequest` 核实提交。已占键却无法证明执行结果时返回 `409 request_id_uncertain`，包括登记前中断、钩子已消费却未写回执、先前报错后没有提交等情形。禁止据此自动重新执行。
4. 回执无自动过期。删除会话时同事务级联清除归属文档并清空回执结果，保留键防止重复创建，对已删除会话的重放返回 `404`。去重依赖同一份持久库。创建、上传、修改配置和发送是独立操作，上传及配置修改不在这两个键的保护范围内。

## 2. 会话五态模型与迁移

`CONVERSATION_STATUSES` 定义任意会话在任意时刻的五个互斥状态：**`working` | `blocked` | `done` | `idle` | `error`**（见 [conversation.ts](../../packages/protocol/src/conversation.ts)）：

```mermaid
flowchart LR
  Idle["idle (空闲可读)"]
  Working["working (推理、执行工具或等待子代理)"]
  Blocked["blocked (等待 AskDoc 审批或终端确认)"]
  Done["done (任务完成，待人类审阅 unread=true)"]
  Error["error (最新回合异常失败)"]

  Idle -->|"提交输入 / 原地 continue"| Working
  Working -->|"挂起 AskDoc 或等待确认"| Blocked
  Blocked -->|"审批通过且 CAS 命中"| Working
  Blocked -->|"拒绝 / supersede / 撤销"| Idle
  Working -->|"成功结算且 unread=true"| Done
  Done -->|"已读清除未读 / 发起新输入"| Idle
  Working -->|"用户或外部中止"| Idle
  Working -->|"未捕获异常失败"| Error
  Error -->|"原地 continue / 提交新输入"| Working
```

每次状态变更、Rewind 或归档切换都会单调递增会话级 **`stateChangeSeq`**。该序号是所有并发互斥与乐观锁校验的唯一时钟基准；当 Hub 进程意外重启并重新拉起时，内存运行层通过新的 `bootId` 重新接续持久化未决状态与恢复队列，无需独立持久态枚举。

---

## 3. 双水位控制与并发策略（`WhenBusy`）

为了将"消息已经可靠落盘"与"推理引擎何时吸收该消息"解耦，内核对每个活跃会话维护两条水位线：

1. **`appendWatermark`（落盘水位）**：输入已通过入口校验、权限复核与 `JSONL` 追加写，并由 `state.sqlite` 记录待调度条目。
2. **`dispatchWatermark`（派发水位）**：正在运行的 Agent 回合已真正从收件队列提取并吸收该条输入。

当会话处于忙碌态（`working`）时，新的提交按 `whenBusy` 策略处理：

| 策略值 | 适用场景 | 行为 |
| :--- | :--- | :--- |
| **`steer`**（默认） | 人类输入、Agent 汇报、直接注入已有会话的触发消息 | 在最近安全检查点立即注入当前活跃回合，改变后续推理与工具执行方向。 |
| **`followUp`** | 主动排队、专用触发会话等需要独立回合的输入 | 追加到待执行队列尾部，等待当前回合彻底结算（`turn_settled`）后再启动下一回合。 |
| **`reject`** | 严格独占式自动化控制 | 若会话非 `idle`，立即返回 `409 conversation_busy`，不写入队列。 |

静默标记控制内部内容的可见性和结算通知。运行状态、开始时间和公开步骤仍参与会话树聚合。纯内部成功保留已有未读，不新增未读。

静默运行期间，内核在接收输入的同一事务内核对活动运行的首条输入。此时 `steer` 以 `followUp` 入队，`reject` 仍拒绝忙时提交。队列可见且可撤回，跨入静默运行的提升请求返回 `409 conversation_busy`。原地续跑静默运行时保留队列，避免把待答的用户问题交给内部处理。在静默运行中或其失败待重试时，手动压缩返回 `409 conversation_busy`，避免摘要写入提前消费队列。

SDK 在最终边界会合并全部待发输入。允许排队的静默投递单独保存在会话范围的 `helmx.quiet-inbox` 文档中，沿用原提交 ID 和共享队列限额。前台队列处理完毕后，再通过 SDK 启动静默运行。启动时检查未消费的投递。

插件通过 `QuietReplyCapability` 提供公开答复和来源。内核将公开来源写入最终答复。历史读取按静默输入、提交对应的答复和模型消息的可见性标记分轮。公开结果本身是阅读锚点，`readingTurnId` 等于该条目的 `id`，大纲使用 `replySource.label`。插件可提供 `replySource.detail`，用 `pi.assistant` 的时间线渲染器在正文上方展示可点开的来源。公开条目只保存所选引用 ID 和展示信息，原文由插件按当前会话范围按需查询。停用插件后，时间线仍显示来源文字与正式答复。没有公开结果的静默运行不占阅读轮次。完整记录仍供审计，公开事件流和对话视图省略内部输入、执行过程和中断片段。

每条输入必须携带 **`origin: 'human' | 'agent' | 'trigger'`**，该来源标记在整轮执行期间保持透传，并最终传递给 `turn_settled` Hook 供插件判断是否触发自动化后续策略。

---

## 4. 失败回合原地续跑（Continue-in-Place）

当大模型请求因网络抖动、速率限制或超时中断导致回合异常失败，但历史末尾实际上已经留有待响应的 `user` 输入或 `toolResult` 条目（或队列中有未消费的待发送条目）时，会话无需回退历史、也不必伪造一条"请继续"的用户消息，而是直接执行**原地续跑**。

- **暴露入口**：
  - 内核服务：`continueConversation` / `continueConversationGuarded`
  - HTTP：`POST /api/conversations/:id/continue`
  - 核心动作与 CLI：`core:conversations.continue`、`helmx conversations continue [id] [--current] [--wait]`
  - 交互渠道句柄：`HumanChannelHandle.continueConversation`
- **不变量与状态门控**：
  1. **不增生条目**：续跑直接沿用历史尾部 `user` / `toolResult` 作为触发上下文重新唤醒推理，不在 `JSONL` 追加冗余消息；
  2. **待审批互斥**：若会话存在未决 `AskDoc`，拒绝续跑并返回 `409 ask_pending`；
  3. **尾部可续跑校验**：若末尾既不是 `user` / `toolResult`，队列中又无待处理条目，返回 `409 nothing_to_continue`；
  4. **失败关联追踪**：异常中断回合记录的 `live.runFailure.first` 用于标识关联的首次失败输入并在成功接续或显式重置时清理。

Web 在失败发生的位置显示错误。当前待处理失败显示重试和忽略操作。确认失败、重新发起请求或续跑成功后，原位置保留可展开的历史。相邻的相同错误合并展示，详情保留每次失败的脱敏原文与已有的模型和耗时信息。

时间线复用 `pi.assistant` 的失败条目。阻塞式上下文压缩失败等缺少对应消息的终止错误，由内核在原会话追加 `helmx.turn_failure`。这类条目按失败任务去重，作为展示数据随会话历史读取。模型上下文只消费具有模型消息的条目。

---

## 5. 全平权协作边界、分叉血缘与安全不变量

会话在创建时由 `helmx_conversations.owned_by` 持久化分类标记 **`ownedBy: 'human' | 'helmx'`**（未指定时默认 `'human'`）。该标记的职责是 **Web 前台/后台降噪分类** 与 **内部后台 GC 例程的防误删核验**，**绝不是阻断 Agent 与人类互通的写权限墙**：

- **人机全平权协作**：Agent（`run_action`）、`process` Token（`helmx` CLI / HTTP）与插件（内置及外部）均可自由操作 `human` 与 `helmx` 会话（含 `create`、`fork`、`update`、`runtime_model`、`send`、`continue`、`withdraw`、`promote`、`abort`、`reset`、`compact`、`delete`、`bulk_delete`、产物上传、宿主治理写接口以及跨会话 `asks.answer` / `asks.cancel`）；人类亦可在 Web 端无缝介入任意 `helmx` / 子代理会话。

### 5.1 内部后台 GC `*Guarded` 核验与可选 CAS 乐观锁

常规跨会话写操作经 `core:conversations.*`、HTTP 路由（`authKind === 'user' | 'process'`）及 `ctx.host` 开放给 `human` 与 `helmx` 两类会话，同时在调用方传入可选 **`expectedStateSeq`** 时仍执行 CAS 乐观锁核验。

面向内部后台自动化回路（如 `triggers` `keepLast` 保留清理、`workflow` 恢复与级联中止、`swarm` 成员唤醒与清理、`spawn` 中止桥等），内核保留受保护的 `*Guarded` 端口：

- `submitInputGuarded` / `submitDurableInput(assertMutationGuard)`
- `continueConversationGuarded`
- `abortConversationGuarded`
- `updateConversationGuarded`
- `deleteConversationsGuarded` / `deleteConversationGuarded`
- `resetConversationGuarded`
- `compactConversationGuarded`

在落盘或改变运行时状态前的最后一刻，`*Guarded` 守卫在会话互斥锁内同步复核 **`expectedOwnership`（要求目标仍为 `'helmx'`，绝不误删人类对话）** 与 **`expectedStateSeq`**，消除锁等待期间归属变更或状态跃迁带来的后台清理竞态。

### 5.2 来源诚实、`ctx.humanChannel` 与插件调用面

| 调用方 | 全平权协作范围 | 内核强制的诚实与安全边界 |
| :--- | :--- | :--- |
| **Agent（`run_action`）与 `process` Token（`helmx` CLI / HTTP）** | 可对任意其他 `human` / `helmx` 会话执行读写与控制，可调用全部宿主治理写接口（模型、供应商、Profile、节点、插件、技能、模板、Hub 更新）及跨会话 `asks.answer` / `asks.cancel` | `send` 强制写入诚实来源 **`origin: 'agent'`**；破坏性自操作与自批自身 `AskDoc` 报 **`409 self_mutation_forbidden`**；受当前会话 Plan Mode 守卫约束（`403 action_read_only_violation`）；`credentials.*` 维持 `action: false` 以免明文密钥进入 LLM 工具上下文（CLI / `process` Token 可正常调用） |
| **插件（内置 `builtin:*` 与外部插件）`ctx.host` / `invokeAction`** | 可通过 `ctx.host` 操作 `human` 与 `helmx` 会话（`createConversation` 默认 `'human'`、`forkConversation` 默认继承源 `ownedBy`、`updateConversation`、`setConversationRuntimeModel`、`deliverAgentReport`、`markConversationOwnership`）及经 `invokeAction` 调用 `core:*` 动作 | `deliverAgentReport` 保持结构化汇报契约（锁定 `origin: 'agent'`、必填 `requestId` 与 `meta.renderer`、支持 `'followUp' \| 'steer' \| 'reject'`，禁历史截断）；`invokeAction` 受 `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` 约束；后台自动化插件（`triggers`/`workflow`/`swarm`）按策略显式以 `ownedBy: 'helmx'` 创建后台会话 |
| **人类交互渠道插件**（声明 `ctx.humanChannel(spec)`） | 经专属 `HumanChannelHandle` 将外部真实人类聊天终端（微信、飞书、Telegram、Discord 等）桥接至 `ownedBy === 'human'` 会话，支持投递、新建、分叉、续跑、中止、重置、压缩与答复 `AskDoc` | 入口与 `assertBeforeCommit` 均复核目标会话为 `ownedBy === 'human'`（操作 `'helmx'` 会话报 `409 ownership_conflict`）；强制盖章 **`origin: 'human'`** 与不可伪造的 **`input.channel`**；停用或重载立即吊销（`409 plugin_context_expired`） |

**不可伪造的 `input.channel` 盖章**：通过 `ctx.humanChannel(spec)` 注册的渠道插件在调用 `handle.submitInput()` 时，内核通过 `assertBeforeCommit` 再次确认目标会话为 `ownedBy === 'human'`，并由宿主按该句柄绑定身份直接盖章 `input.channel`（真实字段定义在 [conversation.ts](../../packages/protocol/src/conversation.ts)：**`pluginId`、`externalMessageId?`、`externalThreadId?`、`senderName?`**），任何 `onInput` 钩子或外部调用方提交的伪造 `channel` 都会被拒绝或覆盖（`500 invalid_hook_result`）。

### 5.3 防自毁、防自批（`self_mutation_forbidden`）与 Plan Mode 守卫

`KernelRuntime` 为会话内拉起的受控工具子进程签发作用域绑定到 `(nodeId, conversationId)` 的 HMAC `hxp~` 临时 `process` Token（`authKind === 'process'`）。该 Token 与人工用户及会话内 `run_action` 享有同等跨会话与宿主管理能力，同时服从以下两条核心运行态护栏：

1. **防自毁与防自批（`409 self_mutation_forbidden`）**：无论通过 `run_action` 还是通过携带 `processScope.conversationId` 的 HTTP `process` Token，对**自身会话**调用破坏性控制操作（`continue`、`abort`、`reset`、`delete`、含自身的 `bulk_delete`）或试图审批**自身会话**挂起的 `AskDoc`（`asks.answer` 且 `callerConversationId === ask.conversationId`），内核均统一拦截返回 **`409 self_mutation_forbidden`**。对**其他会话**执行上述操作（包括跨会话答复或取消 `AskDoc`）则正常放行并尊重可选 `expectedStateSeq` CAS 校验。
2. **用户可控的 Plan Mode 只读守卫（`CONVERSATION_ACTION_GUARD_CAPABILITY_ID`）**：当用户主动为会话开启 `builtin:plan` 规划模式时，无论是该会话内的 `run_action` / `invokeAction` 还是其子进程携带 `process` Token 发起的非幂等 HTTP 写请求，均由 `assertConversationActionGuard` 统一拦截并返回 **`403 action_read_only_violation`**。

### 5.4 分叉血缘（`forkedFrom`）与项目归属

- **顶层分叉**。`conversations.fork` 从任意层级创建顶层会话（`parentConversationId: undefined`），按提交时来源根会话的项目登记归属。此后可分别移动。所有入口均支持显式传入 `ownedBy`。未传 `ownedBy` 时：`core:conversations.fork`、`ctx.host.forkConversation` 与 HTTP `POST /api/conversations/:id/fork`（`authKind === 'process'`）**继承源会话的 `ownedBy`**；而人类 HTTP / Web / CLI（`authKind === 'user'`）**缺省为 `'human'`**（便于人类从 `helmx` 子代理或自动化会话分叉出独立人类对话继续跟进）。
- **只读正交血缘 `forkedFrom`**：`ConversationSummary` 提供只读可选字段 **`forkedFrom?: ConversationForkSource`**（`{ conversationId: number; entryId?: number }`），与 `parentConversationId` 严格正交。无论是常规 `forkConversation`、带 `fork: true` 的 `spawnAgent` 派生，还是冷重启后的 `recoverExistingConversations` 恢复（校验正整数 `entryId` 后投影），均在运行态与持久化恢复路径上保持一致输出。
- **分叉与父子关系混合时的产物保留**。内核用 `forkSources` 记录分叉来源。删除仍有存活分叉引用的子会话时，内核在写入墓碑的同一事务中将父会话编号保存到 `helmx_tombstone_parents`。例如从 A 的子会话 B 分叉出 F，级联删除 A 和 B 后，F 仍可沿 `F → B → A` 读取原先有权访问的产物。删除最后一个引用后，内核回收相关产物，下次启动时清除无引用的父子关系，保留永久墓碑。

### 5.5 `#1` Tombstone、两阶段物理回收、失败封闭恢复与级联删树屏障

- **两阶段删除与启动安全点物理 GC（`store/pi-gc.ts`）**：
  - **在线阶段**：删除会话在同一事务内写入永久 `helmx_tombstones` 行并清除 `helmx_conversations`、`helmx_asks`、`helmx_fts*` 与所有 `helmx_plugin_session_docs`（即使插件处于停用状态亦零残留）；若无存活后代引用则同步删除 `helmx_artifacts` 与磁盘产物（运行期与启动期共用无深度截断的可达闭包纯函数 `conversation-reachability.ts`）。运行期绝不绕过 `Harness` 直删 `pi_*` 热表。
  - **启动安全点回收**：在 `store.load()` 与 `Harness.open()` 之前，`purgeUnreferencedTombstones` 通过 `EXISTS` 筛出仍有残留的墓碑，校验 `pi_durable_schema` 版本与 9 张 `pi_%` 表白名单（不匹配即 fail-safe 跳过并告警），以 `pi_conversations \ helmx_tombstones` ∪ `helmx_conversations \ helmx_tombstones` 为存活根（兼容崩溃未镜像分叉窗口）计算无截断可达保护集；对所有无引用墓碑**先幂等删磁盘 `artifacts/<id>`，再按叶子到根顺序分批事务清除 7 张 `pi_*` 表与 `helmx_artifacts`**（保留 `helmx_tombstones` 单调不变式与 `pi_durable_metadata.next_id`），随后执行有界 `PRAGMA incremental_vacuum` 归还空闲页。
- **`#1` 短路、墓碑环境隔离与残留活任务收敛**：`ensureInitialConversation` 入口先判 `store.isDeleted(1)` 短路返回，确保 `#1` 物理回收后永不重建或主键冲突；`setEnvResolver` 拦截所有 `store.isDeleted(conversationId)` 请求（抛 `404 not_found`，绝不静默回退 `'local'`）；对因分叉引用而暂时保留在 `pi_*` 中的墓碑会话，若启动恢复检测到残留非终态任务，在 `harness.resume()` 后立即通过 SDK `conversation.abort()` 收敛。
- **失败封闭恢复与级联删树屏障**：启动恢复（`recoverExistingConversations`）若发现 SDK 会话缺失 `helmx_conversations` 镜像：若自身零自有条目，直接记录警告并写入 tombstone；若包含自有历史条目，显式报 **`store_data_corrupted` 失败封闭**，绝不伪造回退成 `'human'` / `'local'` / 默认 Profile。插件通过 `ctx.host.manageConversation` 声明托管的会话未解除托管前拒绝删除（`409 conversation_managed_by_plugin`）。级联删除父子会话时，内核在零 `await` 排序互斥门内原子预留整棵子树并登记 `deletingConversations` 屏障再执行异步中止与清理，防止删除期间向子会话并发投递产生不可见僵尸回合。

---

## 6. 索引机制：整数 `entryId` FTS5 检索与紧凑视图

`state.sqlite` 的全文检索结构采用 `FTS_SCHEMA_VERSION = 4`：

- **正整数 `entryId` 映射**：`helmx_fts_map` 表以 `entry_id INTEGER NOT NULL` 严格映射每一条已索引消息条目，检索链路在读取时使用 `assertValidFtsEntryId` 校验整型范围；若检测到非整型或损坏索引行，立即显式报错 `fts_corrupt` 并允许安全重建，绝不返回错误条目或静默吞错。
- **全文检索与单条直达**：
  - `GET /api/search` 的内容正文命中在 `SearchHit.entryId` 返回精确的正整数 `entryId`（仅命中标题时省略 `entryId`）；
  - 取得 `entryId` 后，前端与 CLI 可直接请求 **`GET /api/conversations/:id/entries/:entryId`**（核心动作 `core:conversations.entry`、CLI `helmx conversations entry <id> <entryId>`）获取该条目上下文，无需拉取全量历史即可在 Omnibox 中完成精准跳转高亮。
  - **分页与元数据过滤**：`GET /api/search`（`core:conversations.search`）返回 `{ hits, hasMore }`，`limit`（默认 20，上限 100）配合 `offset`（上限 10000）翻页；`conversationId`、`profileId`、`ownedBy`、`topLevelOnly`、`tag` 与 `updatedAfter` / `updatedBefore` 按会话元数据收窄范围。仅当带元数据过滤时才 JOIN `helmx_conversations`，无过滤查询不关联镜像表，没有会话镜像行的索引行仍可被搜到；存活会话的命中附带 `profileId` / `ownedBy` / `updatedAt`。
- **紧凑视图（`view=compact`）**：
  - `GET /api/conversations/:id?view=compact` 与 CLI `helmx conversations get <id> --view compact` 专门用于轻量回看长会话：完整保留每条消息的角色、`entryId`、时间戳、持续时长、调用工具名与 Artifact 引用标记，同时对大段正文与冗长工具输出做紧凑摘要裁剪。

### 6.1 按问答读取历史

HTTP `GET /api/conversations/:id`、`core:conversations.get` 和 CLI `helmx conversations get` 共用以下视图。首次请求从最新一页开始，页内按原条目顺序返回。用 `aroundEntryId` 打开可见锚点所在页，或将 `nextCursor`、`newerCursor` 作为 `cursor` 读取更早、更新的记录。继续翻页时保留视图、搜索词和区间。

| 查询 | 返回内容 |
| --- | --- |
| `?view=dialogue&turns=5` | 默认 5 组，最多 50 组。`entries[].readingTurnId` 指向组首输入。常显输入、正式回答、卡片、失败和文件变更摘要。普通工具、思考和中间说明合并为 `helmx.process`，`id` 是首条真实记录，`data` 有 `throughEntryId`、`toolCount`、`thinkingCount` 和可用的起止时间 `startedAt`、`endedAt`。若首条同时含常显内容，摘要放在该条目的 `process` 字段，保留唯一 ID。 |
| `?view=outline&turns=30&q=部署` | 默认 30 组，最多 50 组。`entries` 为空，`outline` 按组给出 `entryId`、`question`、`origin`、从 1 开始的 `turnIndex`、`hasChildren`，以及可用的 `createdAt`、最近正式回答的 `answerEntryId` 和首句 `answer`。可选 `q` 按不区分大小写的字面文本搜索问题、回复和过程说明，命中条目为 `matchEntryId`。用 `view=dialogue&turns=1&aroundEntryId=…` 展开整组。 |
| `?view=process&fromEntryId=42&throughEntryId=98&limit=50` | 两端都是可见条目 ID，范围含两端。返回该区间的 `full` 展示记录。默认 50 条，单个调用批次可跨过目标条数以保留调用和结果，最多 500 条。`aroundEntryId` 必须落在区间内。需要未截断内容时使用 `conversations.entry`。 |

读取通过 SDK 的分叉历史与输入提交关系归组。同一执行接纳的插话共享回答，压缩和后台汇报保留在组内。重置分隔上下文，覆盖重发隐藏旧条目。时间线从尾部按需建立索引，大纲首次读取补齐全局序号。索引保留位置、计数和展示标记，正文按需读取并在摘要裁剪前脱敏。服务端按最近使用顺序回收索引，保留最近一次读取的会话索引，即使该会话单独超过缓存预算。大纲搜索分批读取原文，定期让出事件循环。

单页上限为 2 MiB。问答优先按完整组分页。单组过大时先改用可展开的消息预览，原文通过 `conversations.entry` 读取。如果预览和卡片仍超过上限，游标会在组内继续分页，`readingTurnId` 保持不变。实时插话被接纳时记录当前执行的首条目 `steeredInto`，即使执行最终失败或中止也能恢复所属问答。

---

## 7. `SecretStash` 凭据防泄露边界

内核提供统一的 `SecretStash` 运行时脱敏设施，对已登记的供应商密钥、`process` Token、Node Join Token 与插件受管机密执行运行时替换：

- **强制覆盖链路**：模型上下文输入组装、工具输出摘要、`JSONL` 写入、`EventHub` SSE 事件广播以及插件动态 HTTP 路由响应体（包括解压后的流式/JSON 载荷）。
- **诚实的安全边界**：`SecretStash` **不承诺**对进程内受信任代码（拥有完整宿主对象引用的插件后端）或用户在工作区终端通过 `bash` 显式读取宿主机环境变量/配置文件实现物理级防泄露；隔离进程级机密依赖系统用户与节点权限边界。

---

## 8. `EventHub` SSE 实时分发与增量恢复

`EventHub` 向 Web 与外部订阅端提供单向 SSE 事件流：

- Hub 启动时生成唯一的 `bootId`。持久事件携带递增的 `seq`，回放环最多保留 1,024 帧和 4 MiB。
- 客户端通过 `?afterSeq=<seq>&bootId=<id>` 续接。回放范围连续时，Hub 发送 `resumed` 和后续事件。新连接、跨启动周期或超出回放范围时，Hub 发送 `snapshot`。
- Hub 启动时流式读取会话元数据和插件会话文档。历史空闲会话按需挂载 SDK 观察器，已确认空闲且可安全释放的观察器最多保留 128 个。运行中、待审批、压缩中或仍需跟踪故障的会话不计入这一限额。重新挂载时沿用上一轮的结算边界，防止继续会话时重复返回历史回答。
- `helmx_conversations.touched_at` 保存有效交流时间，`touch_through` 保存已投影的条目水位。用户输入采用实际入史时间，正式答复采用消息结束时间。内部回报只标记受众，不改变历史可见性。重启通过 SDK 核对尾部，水位落后只重放缺失部分，水位超前按本会话有效记录重建。覆盖重发在同一事务记录保留前缀的交流时间，重复覆盖沿用前次截断边界。分叉不计入继承历史。
- `snapshot` 的 `conversationCoverage: sparse` 表示会话工作集。快照在已有索引扫描中按 `touchedAt` 保留最近 64 个安静的人类根会话，以及置顶、未读、待处理、运行中、声明的导航目标和必要祖先。历史列表和总览通过带游标的查询读取。
- 总览按游标连续加载。Hub 缓存最多 3 个查询视图，按估算的行索引大小和序列化目录大小分别限制在 32 MiB 和 16 MiB。这两个预算只约束缓存留存，构建视图时仍需扫描符合范围的元数据。`rowsRevision` 校验成员和顺序，分组的 `projectionRevision` 还跟踪树内会话的状态版本，用于卡片复用和批选复核。镜像、运行活动、待审批和插件投影分别使查询失效。单纯的上下文用量变化继续发布摘要，复用查询索引。压缩启停会改变工作状态，需要重新计算。Web 为完整卡片保留约 5 页的浏览窗口，另外保留已访问位置的轻量索引，滚回已淘汰的区域时重新读取卡片。
- 运行 `pnpm exec tsx --tsconfig tsconfig.dev.json packages/kernel/test/conversation-list.bench.ts` 可独立测量三档合成会话树的冷查询、缓存读取和工作集筛选。构建后加 `--runtime` 可用独立 SQLite 数据目录测量重启和连续 100 次用量更新后的查询，输出索引构建次数、摘要事件数及 JSON 字节数。日常测试只校验确定性工作量。
- 客户端可以淘汰工作集外的会话摘要。稀疏快照中缺失的保活会话由 `conversations.list` 按 ID 核验。回复必须来自同一 `bootId`，且 `seq` 至少达到快照水位。只有明确的删除事件或权威缺失才能回收对应的标签页和草稿。
- `snapshot` 或 `resumed` 带有 `more: true` 时，后续 `snapshot.part` 携带同一 `seq` 和对应集合的数据。客户端收到 `snapshot.end` 后提交快照和序列水位，随后应用回放与实时事件。
- HTTP 按读取速度编码快照和回放。SSE 和 NDJSON 共用 64 个流名额。实时待发队列默认预算为每连接 4 MiB。持续停读 30 秒时，Hub 回收订阅和缓冲。命令已经退出的 NDJSON 响应仍占用名额，直到输出读完、取消或超时。
- 会话实时视图有独立的内容预算。过长的排队输入展示预览。撤回编辑从服务端取回完整草稿。

---

## 9. `AskDoc` 门控与 CAS 乐观锁集成

`ask_user` 工具（作用域锁定为 `topLevelOnly: true` 且 `ownedBy === 'human'`）与插件交互审批统一在内存挂起 `AskDoc`，将状态置为 `blocked`，并附带当前会话 `expectedStateSeq`。人类、其他会话的 Agent（`run_action`）与 `process` Token 均可跨会话答复或取消待决 `AskDoc`，但对自身会话的 `asks.answer` 自批一律拒绝返回 **`409 self_mutation_forbidden`**；提交答复时通过 CAS 复核序列号，若会话状态已越过挂起卡的有效水位，答复方收到 `409 ask_state_conflict`，原请求结算为 `superseded`。完整交互协议与渠道适配见 [ask-doc-channels.md](./ask-doc-channels.md)。
