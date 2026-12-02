# Pi Durable 会话引擎与状态闭环

> **读者、解决的问题与核心速览**
> - **适用读者**：微内核运行时开发者、CLI/HTTP 接口维护者与需要理解会话状态机及安全边界的插件作者。
> - **解决的问题**：保证多轮推理、并发插话、失败原地续跑、人机审批与 Hub 重启后的会话状态始终一致且可追溯，同时在底层锁死自动化进程对人类对话的越权篡改。
> - **核心速览**：
>   - **单写者状态机 + 双水位**：每个会话由串行互斥锁保护，`appendWatermark` 与 `dispatchWatermark` 分离落盘真相与队列调度，支持 `steer | followUp | reject` 与失败回合原地 `continue`。
>   - **可重建整数索引**：`JSONL` 为事实真源，`state.sqlite`（`FTS_SCHEMA_VERSION = 4`）提供正整数 `entryId` 的 FTS5 搜索与单条直查，并支持 `view=compact` 紧凑审计视图。
>   - **严格归属权闭环**：`human` 与 `helmx` 会话通过 `*Guarded` 原子复核、`process` Token 拦截、`deliverAgentReport` 与 `ctx.humanChannel` 实现全链路防伪隔离。

---

## 1. 核心定位与存储分层

Pi Durable 引擎以"确定性持久化优先"为目标，将单个会话拆分为三层职责明确的存储与运行态结构：

| 层级 | 载体 | 定位与恢复保证 |
| :--- | :--- | :--- |
| **真相层** | `JSONL` 会话日志文件 | 追加写为唯一事实源，包含用户输入、模型推理、工具调用/结果与 Rewind 分段记录。 |
| **派生索引层** | `state.sqlite`（含 `helmx_conversations`、`helmx_fts`、`helmx_fts_map`） | **纯可重建派生索引**，删除后可从 `JSONL` 与元数据全量重建；不承载任何私有专有表语义。 |
| **内存运行层** | `ConversationLiveState`、`AskDoc`、`EventHub` 环形缓冲 | 承载 `bootId`、当前运行状态、双水位、`runFailure`、待审批 `AskDoc` 与实时 SSE 增量切片。 |

---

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
| **`steer`**（默认） | 人类实时交互纠偏、加塞指令 | 在最近安全检查点立即注入当前活跃回合，改变后续推理与工具执行方向。 |
| **`followUp`** | 批处理、定时触发、异步协作回传 | 追加到待执行队列尾部，等待当前回合彻底结算（`turn_settled`）后再启动下一回合。 |
| **`reject`** | 严格独占式自动化控制 | 若会话非 `idle`，立即返回 `409 conversation_busy`，不写入队列。 |

同时，每条输入必须携带 **`origin: 'human' | 'agent' | 'trigger'`**，该来源标记在整轮执行期间保持透传，并最终传递给 `turn_settled` Hook 供插件判断是否触发自动化后续策略。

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

---

## 5. 归属权红线、交互渠道闭环与 `process` Token 边界

会话在创建时由 `helmx_conversations.owned_by` 持久化归属权 **`ownedBy: 'human' | 'helmx'`**（未指定时默认 `'human'`），并在微内核层锁死以下不可绕过的安全边界：

### 5.1 `*Guarded` 原子复核与 `ownedBy` 分流

所有可能跨边界发起的会话写操作（提交输入、续跑、中止、更新元数据、重置、压缩、删除）在内核互斥锁内部强制走受保护通道：

- `submitInputGuarded` / `submitDurableInput(assertMutationGuard)`
- `continueConversationGuarded`
- `abortConversationGuarded`
- `updateConversationGuarded`
- `deleteConversationsGuarded`

在落盘或改变运行时状态前的最后一刻，守卫同步复核 **`expectedOwnership`** 与 **`expectedStateSeq`**，彻底消除锁等待期间归属变更或状态跃迁带来的竞态漏洞。

### 5.2 插件写权与 `ctx.humanChannel` / `deliverAgentReport`

| 调用方 | 允许的操作与渠道边界 | 严禁的越权行为 |
| :--- | :--- | :--- |
| **非内置插件** | 仅可创建或管理自身 `ownedBy === 'helmx'` 受管会话，以及通过插件 Tool / Action / KV 协作 | 调用 **`ctx.host.deliverAgentReport`（仅限 `builtin:*` 内置插件，非内置调用直接 `403 forbidden`）**；对 `human` 会话输入/续跑/中止/重置/压缩、创建或分叉 `human` 会话，或经 `invokeAction` 调用非幂等 `core:*` 动作 |
| **内置插件（`builtin:*`）** | 可通过 `host.updateConversation` 修补 `human` 会话的 `title` 与 `tags`，并通过 `deliverAgentReport` 递交结构化汇报 | 通过 `host` 创建或分叉 `human` 会话、私自越权篡改 `human` 对话输入 |
| **人类交互渠道插件**（声明 `ctx.humanChannel(spec)`） | 经专属 `HumanChannelHandle` 向 `ownedBy === 'human'` 会话投递 **`origin: 'human'`** 输入、创建新的 `human` 会话、原地续跑或中止当前人类会话 | 操作 `ownedBy === 'helmx'` 会话；自行伪造消息渠道标签 |

**不可伪造的 `input.channel` 盖章**：通过 `ctx.humanChannel(spec)` 注册的渠道插件在调用 `handle.submitInput()` 时，内核通过 `assertBeforeCommit` 再次确认目标会话为 `ownedBy === 'human'`，并由宿主按该句柄绑定身份直接盖章 `input.channel`（真实字段定义在 [conversation.ts](../../packages/protocol/src/conversation.ts)：**`pluginId`、`externalMessageId?`、`externalThreadId?`、`senderName?`**），任何外部调用方提交的伪造 `channel` 都会被覆盖或拒绝。

### 5.3 子进程 `process` Token 强制隔离

`KernelRuntime` 为会话内拉起的受控工具子进程签发作用域绑定到 `(nodeId, conversationId)` 的 HMAC `hxp~` 临时 `process` Token（`authKind === 'process'`），并在直连 HTTP 路由与 `POST /api/actions/core:*` 动作层实行双重拦截（`resolveProcessRequestAuth` + `assertProcessRequestAuth`）：

1. **会话读写与产物边界**：HTTP 对话写操作（`create`、`fork`、`update`、`send`、`continue`、`withdraw`、`abort`、`reset`、`compact`、`delete`、`bulk_delete`）在 `authKind === 'process'` 时强制走 `*Guarded` 并固定 **`expectedOwnership: 'helmx'`**；`create`/`fork` 显式传入 `'human'` 时直接拒绝返回 `403`；`send` 强制将 `origin` 锁定为 `'agent'`。`POST /api/conversations/:id/artifacts` 同样核验目标会话非自身 `human` 会话且未跨权写入非归属对话。
2. **禁止自改、自批与管理面治理（`forbid` / `local-human-governance`）**：会话内部子进程通过 `core:conversations.*` 修改当前会话本身触发 **`403 ownership_violation`**；`asks.answer/cancel`、`credentials.set/delete` 与 `hub-update/apply` 对 `authKind === 'process'` 执行 **`forbid`** 无条件拒绝（`403 forbidden`）；插件写路由（`/api/plugins/*`）、模型/供应商/Profile/节点写管理与 `/api/env/exec`（含对应的非幂等 `POST /api/actions/core:*`）实施 **`local-human-governance`** 守卫，仅放行本机人工/受管非自动权限范围内且目标非自我的合法操作，阻断远端节点子进程跨节点提升为宿主管理员。

### 5.4 `#1` Tombstone、失败封闭恢复与级联删树屏障

- **`#1` Tombstone 与镜像一致性**：会话创建在 `upsertConv` 后立即调用 `flushPublic()` 同步镜像，缩减崩溃窗口；`#1` 主会话删除后写入持久化 tombstone，重启不会复活。启动恢复（`recoverExistingConversations`）若发现 SDK 会话缺失 `helmx_conversations` 镜像：若自身零自有条目，直接记录警告并写入 tombstone，若包含自有历史条目，显式报 **`store_data_corrupted` 失败封闭**，绝不伪造回退成 `'human'` / `'local'` / 默认 Profile。
- **受管保护与级联删树互斥屏障**：插件通过 `ctx.host.manageConversation` 声明托管的会话未解除托管前拒绝删除（`409 conversation_managed_by_plugin`）。级联删除父子会话时，内核在零 `await` 排序互斥门内原子预留整棵子树并登记 `deletingConversations` 屏障再执行异步中止与清理，防止删除期间向子会话并发投递产生不可见僵尸回合，同时避免跨 `abort()` 持有锁导致与派生信号桥死锁。

---

## 6. 索引机制：整数 `entryId` FTS5 检索与紧凑视图

`state.sqlite` 的全文检索结构采用 `FTS_SCHEMA_VERSION = 4`：

- **正整数 `entryId` 映射**：`helmx_fts_map` 表以 `entry_id INTEGER NOT NULL` 严格映射每一条已索引消息条目，检索链路在读取时使用 `assertValidFtsEntryId` 校验整型范围；若检测到非整型或损坏索引行，立即显式报错 `fts_corrupt` 并允许安全重建，绝不返回错误条目或静默吞错。
- **全文检索与单条直达**：
  - `GET /api/search` 的内容正文命中在 `SearchHit.entryId` 返回精确的正整数 `entryId`（仅命中标题时省略 `entryId`）；
  - 取得 `entryId` 后，前端与 CLI 可直接请求 **`GET /api/conversations/:id/entries/:entryId`**（核心动作 `core:conversations.entry`、CLI `helmx conversations entry <id> <entryId>`）获取该条目上下文，无需拉取全量历史即可在 Omnibox 中完成精准跳转高亮。
- **紧凑视图（`view=compact`）**：
  - `GET /api/conversations/:id?view=compact` 与 CLI `helmx conversations get <id> --view compact` 专门用于轻量回看长会话：完整保留每条消息的角色、`entryId`、时间戳、持续时长、调用工具名与 Artifact 引用标记，同时对大段正文与冗长工具输出做紧凑摘要裁剪。

---

## 7. `SecretStash` 凭据防泄露边界

内核提供统一的 `SecretStash` 运行时脱敏设施，对已登记的供应商密钥、`process` Token、Node Join Token 与插件受管机密执行运行时替换：

- **强制覆盖链路**：模型上下文输入组装、工具输出摘要、`JSONL` 写入、`EventHub` SSE 事件广播以及插件动态 HTTP 路由响应体（包括解压后的流式/JSON 载荷）。
- **诚实的安全边界**：`SecretStash` **不承诺**对进程内受信任代码（拥有完整宿主对象引用的插件后端）或用户在工作区终端通过 `bash` 显式读取宿主机环境变量/配置文件实现物理级防泄露；隔离进程级机密依赖系统用户与节点权限边界。

---

## 8. `EventHub` SSE 实时分发与增量恢复

`EventHub` 向 Web 与外部订阅端提供单向 SSE 事件流：

- 每个运行中 Hub 实例生成唯一 **`bootId`**，所有外发事件携带单调递增 **`seq`** 并缓存在固定容量的内存环形缓冲区；
- 客户端断线重连携带 `Last-Event-ID` 时，服务端比对请求 `bootId` 与缓冲下界：区间连续则零丢失增量补发；若 `bootId` 变化（Hub 已重启）或序号已滑出缓冲窗口，则显式发出 **`snapshot`** 事件通知订阅端执行全量视图对齐。

---

## 9. `AskDoc` 门控与 CAS 乐观锁集成

`ask_user` 工具（作用域锁定为 `topLevelOnly: true` 且 `ownedBy === 'human'`）与插件交互审批统一在内存挂起 `AskDoc`，将状态置为 `blocked`，并附带当前会话 `expectedStateSeq`。提交答复时通过 CAS 复核序列号，若会话状态已在外部推进则直接拒绝并返回 `409 ask_state_conflict` 或转为 `superseded`。完整交互协议与渠道适配见 [ask-doc-channels.md](./ask-doc-channels.md)。
