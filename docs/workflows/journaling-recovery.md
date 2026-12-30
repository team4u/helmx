# 运行记录、断点续跑与重启恢复

> [!NOTE]
> **Quick Overview / 何时使用**
> - **一句话定位**：Helmx 为每次工作流运行维护一份可校验的追加写 NDJSON 账本（`<ctx.dataDir>/runs/<runId>.jsonl`），支撑失败后按步骤精准续跑（`resumeFromRunId` / `helmx workflows resume-failed`）以及 Hub 进程重启后的 3 阶段无感自动恢复。
> - 完成的 Action 只在原契约、目标和读取权通过复核后交付。交付失败保留回执。结果不明时以 `workflow_action_uncertain` 阻断重发，账本缺失则报 `journal_read_failed`。
> - **常用入口**：`helmx workflows resume-failed --current`（或 `--standalone` / `--all`）、`helmx workflows run <file> --resume-from-run-id <runId>`、`helmx workflows inspect <runId>`。

---

## 一、运行落盘布局与原子启动

每次工作流运行数据按 `runId` 平铺落在 `builtin:workflow` 插件目录的 `<ctx.dataDir>/runs/` 下（独立运行与会话绑定运行统一存储，不再依赖 `<conversationId>` 子目录）：

- **账本文件**：`runs/<runId>.jsonl`（逐行 JSON 记录，`action` 写入启用 `fsyncActions` 强持久化）。
- `runs/<runId>.detail.json` 保存 DSL 版本、根脚本快照、宿主签发的委托范围，以及经脱敏的结果、参数、实时输出尾部和节点详情。重启和省略源码的续跑使用快照。更新库定义后，使用 `rerunFromRunId` 可按新定义全新执行。`inspect` 按需读取单条记录，文件上限为 16 MiB。详情缓存最多保留 128 条记录或 32 MiB 序列化数据，先达到任一上限就逐出最久未访问的记录。KV header 和会话投影只保留列表所需的有界预览。
- **原子创建时序**：新建 `runId` 时，协调器先用排他标志 `openSync(journalPath, 'wx')` + `fsyncSync` 建好账本文件，再持久化 detail 与 header；若 header 尚未保存前发生失败，自动清理空账本，绝不留下无账本的幽灵运行记录。

---

## 二、账本条目结构与确定性坐标

成功 Action 的 `binding.disclosure` 保存来源清单与摘要。每项包含资源链和调用主体，涉及会话时还会记下根会话及项目归属代次。`env.exec` 的成功输出绑定实际执行节点。重新读取结果只需相应的读取权限，无需再次执行命令。工作流主动移项时，回执采用本次提交的归属，后续再次移项会使旧回执失效。

详情的 `receiptKeys` 只索引本次运行实际交付过的回执。进度头用 `receiptIndexes` 记录其在祖先到当前账本中的序号，用 `receiptDigest` 校验委托和回执集合。进度头领先详情时，按这些序号恢复。任一来源被拒或校验失败时，保留执行状态，隐藏步骤内容和结果。列表与活动摘要省略受保护的正文，通过 `inspect` 复核后读取。

引擎通过双因子定位每一次调用：**作用域调用坐标 `(scopePath, scopeCallIndex)`**（例如根脚本 `root` 第 0、1 次调用，或 `parallel` 分支 `root/0/1`）与 **32 位 SHA-256 指纹 `key`**（`agentJournalKey` `v: 5` 对规范化排序的提示词、参数、`workflowRootPath` 等求哈希）。

| 条目 `type` | 记录时机 | 关键字段与恢复用途 |
| --- | --- | --- |
| `agent_started` (`v: 1`) | 派发子代理并创建会话后 | `seq, scopePath, scopeCallIndex, index, key, attempt?, requestId, execution`（`execution` 内含 `nodeId? / conversationId? / executionId? / effectiveCwd? / worktree?`）；重启恢复优先据此原地 **reattach** 原原生子会话 |
| `agent` | `agent` / `goal` 终态或单次尝试结束 | `ok, output / error, timedOut, attempts, execution, gate, label?`；重放命中时 `agent.withMeta` 与 `goal` 完整还原 `execution`（含 Worktree 信息）与 `gate` |
| `action_started` | `prepareAction` 通过后、派发前 | `binding` 固定原运行、全限定操作、版本、指纹、契约快照、请求摘要和资源目标摘要。`idempotent` 由服务端声明和调用方限制共同决定 |
| `action` | 收到执行回执或明确失败后 | 记录相同绑定及 `ok, result? / error?`。预检拒绝单独标记为 `preflight`，没有派发意图 |

多级工作流与并行的 `label` 均以 `${workflowRootPath}:${label}`（见 [DSL 手册](dsl-guide.md)）登记，同名 `label` 在不同嵌套层级与并发分支之间天然隔离，互不串写。

---

## 三、前缀重放、分叉边界与非幂等动作保护

```mermaid
flowchart TD
  Start["发起恢复 (resumeFromRunId 或 Hub 重启)"] --> ReadJ{"检查账本文件"}
  ReadJ -- "文件缺失 (ENOENT)" --> FailMissing["拒绝恢复: journal_read_failed"]
  ReadJ -- "存在孤立意图、损坏回执或非幂等失败" --> FailUncertain["拒绝恢复: workflow_action_uncertain"]
  ReadJ -- "账本健康" --> Walk["按 (scopePath, scopeCallIndex) 逐步比对"]
  Walk -- "坐标与指纹一致" --> CacheHit["复用 agent 缓存，Action 按原契约复核目标和读取权"]
  Walk -- "发生脚本/参数分叉 (miss)" --> SuffixCheck{"剩余后缀是否存在未消费非幂等 action?"}
  SuffixCheck -- "是" --> FailUncertain
  SuffixCheck -- "否" --> LiveExec["安全从分叉点继续实时执行"]
```

### 1. 既有运行账本缺失直接拒跑

虽然 `readJournal` 在底层对 `ENOENT` 返回 `{ ..., missing: true }`，但 `inspectRunResumability` 对**显式恢复（`explicit_resume`）**与**重启原地恢复（`startup_in_place`）**均执行严格校验：**既有运行的账本一旦丢失，直接以 `journal_read_failed` 报错终止**，绝不将缺失账本视为空账本从头重跑。

### 2. 非幂等 `action()` 绝不在恢复中重跑

只有服务端声明幂等且脚本未指定 `idempotent: false` 的动作才允许对明确失败的步骤重试。`env.exec` 恒定非幂等。嵌套 Node 脚本以自身 `meta.idempotent` 为上限。以下情形会触发 `workflow_action_uncertain`。

1. **孤立的 `action_started`** 没有后续匹配的终态。即使动作声明幂等，仍需人工核对提供方回执。旧的终态不能抵消后来的意图。
2. **非幂等失败记录**：旧账本已记下非幂等 `action` 且 `ok: false`。
3. **前缀分叉波及未消费后缀**：用户修改了脚本/入参或分支条件变化导致在某点命中 `JournalReplay.miss` 时，只要对应作用域后续未消费条目中（同作用域 `>= scopeCallIndex`、子孙作用域、祖先作用域或未知作用域）仍存在未标记 `idempotent: true` 的 `action` 或 `action_started`，即视为存在已生效但位置发生错位的外部副作用，拒绝恢复执行。

### 3. 执行成功后交付失败

宿主校验并脱敏结果后调用 `onCommitted`。Workflow 先把成功回执同步到磁盘，再核验当前读取权。首次执行和前缀命中都按原输出 Schema 校验结果，在发布节点输出和响应脚本前分别调用 `prepareAction`，传入 `readResult: true`、原契约、原目标及持久委托。续跑合并原委托和新调用者的限制。脚本中的短名只在首次发现时解析。

撤销目标写权但保留读取权时，可以复用成功回执。原写处理器下线后，原提供方可以通过 `ctx.resourceReceipt({ contract, kind, resolve })` 为指定指纹保留只读定位器。定位器只复核原始目标和当前读取权，不注册可执行动作。若提供方停用、找不到匹配的动作或定位器、资源改绑、输出不合法或读取被拒，运行以 `workflow_delivery_failed` 停止。恢复读取条件后可以继续交付已有回执。请保留原账本，避免用全新重跑代替续跑。回执写入失败则属于结果不明。

### 4. 读取已完成的结果

`inspect`、`getRun`、`wait` 和结算通知每次交付内容前都要复核读取权。资源动作的账本行保留宿主返回的规范资源链（`provider`、`kind`、`id`），不为定位回执保存动作入参或凭据。运行详情用 `receiptKeys` 标记实际交付过的资源，运行头用 `receiptDigest` 绑定运行 ID、持久委托和这组键。原位恢复沿用该索引，显式续跑只登记本次消费的回执。

读取时，Workflow 从当前运行与祖先的账本找到成功回执，用 `assertReceiptAccess` 在原委托限制下核验契约、目标和当前读权。资源可移动或改绑时，提供方需通过 `assertCurrent(resources)` 复核资源链。任一目标无法确认时，详情仍显示原运行状态及 `workflow_delivery_failed`，隐藏返回值、节点内容、日志和错误原文。等待已完成运行的调用方收到同码的 403。恢复读权后可直接读取，无需重跑。脚本可以把回执复制到其他步骤，因此共享投影和历史列表只展示这类运行的状态与元数据。

### 5. 多跳恢复链（`replayedFrom` 链合并）

当对一次运行连续多次执行 `resumeFromRunId` 时，引擎按 `replayedFrom` 指针回溯整条恢复链（内置环路检测），合并祖先确定性前缀作为只读 `inheritedEntries`。整条回放链最多读取 64 份账本、16 MiB 和 20,000 行。引擎分块读取，每行最多 4 MiB。旧账本超出任一上限时返回 `journal_read_failed` 并保留原文件。

- 祖先中已确定的成功条目可直接贯穿复用；
- 一旦当前脚本发生显式脚本覆盖（`hasExplicitScriptOverride`）或实跑重试引起作用域分叉，该作用域分叉点之后的剩余继承条目自动失效；
- 续跑从原账本读取命中的结果。新账本只追加本次执行产生的记录。回收运行时，仍有存续运行引用的祖先账本继续保留。

---

运行被 `resumeFromRunId` 接管后，工作台和失败角标关注接管后的运行。旧运行保留原始状态和错误，可从运行历史或续跑关联打开。全新重跑有独立的运行记录。

## 四、Hub 进程重启 3 阶段自动恢复

默认配置下（`autoRecoverOnRestart: true`，可通过环境变量 `HELMX_AUTO_RECOVER=0` 或 `false` 关闭），Hub 重启时由 `builtin:workflow` 协同内核执行严格时序的恢复流程：

1. **阶段一 · `prepareRecovery()`（`init` 之前）**：扫描 `RunRepository` 中所有处于 `running`、`suspended`、`cleanup_pending` 的非终态运行，校验崩溃恢复计数。连续异常恢复超过 3 次时记录 `crash_recovery_limit`。按创建时间和 `runId` 升序检查所有恢复候选。计划只保留运行标识、远程节点和清理所需的信息。
2. **阶段二 · `init` 与 `reconcile()`（HTTP 对外开放前）**：
   - 启动时逐条重读获准恢复的详情和账本。原生子会话的重新挂载若超过 60 秒，运行以 `workflow_setup_timeout` 结算。
   - 先运行 `workflow` 恢复逻辑，再依 `reconcileAfter: [WORKFLOW_PLUGIN_ID]` 由 `builtin:worktree` 执行 `reconcileStoppedNativeLeases()` 校准停机遗留工作树租约。
   - **原生子会话原地 Reattach**：对中断时已在目标节点跑起来的原生子会话，恢复引擎绕过工作流 `runtimeReadyGate` 与 `semaphore` 并发配额直接重新挂载监听（避免恢复本身死锁），并保留已有 `execution` 现场。
   - **Cleanup 并发等待保护（v0.8.0）**：`reattachWithWorktree` 持有对应工作树的 `store.withWorktreeLock`，因此恢复过程中收到 `cleanup_worktree` 会安全排队等待恢复落锁，不会抢删正在被 reattach 的工作区；同时 HTTP 网关在 `harness.resume()` 与全部插件 `reconcile()` 完成前统一返回 **`503 hub_starting`**。
3. **阶段三 · 终态结算与后台投递边界**：
   - **后台工作流 / 后台子代理**：绑定 `conversationId` 的运行恢复到终态后，通过 `ctx.host.deliverAgentReport` 向父会话递交结算汇报。普通回合忙时默认插话，临时切模期间也使用当前回合。重试沿用同一运行的汇报请求编号。未绑定会话的独立运行在重启期间同样可结算或原地续跑，无需向人类会话发送汇报。
   - **孤儿同步任务防护**：重启前已失去前端/CLI 连接的同步工作流，在恢复时安全守卫中止其遗留原生 `childConversationIds` 以免在后台空耗资源，且不向父会话发送后台报告通知。

---

## 五、不可恢复错误码与批量恢复

以下 7 类错误属于结构性或副作用不确定阻断（`NON_RETRYABLE_ERROR_CODES`），无法通过原地续跑自动修复：

- `workflow_action_uncertain` 表示动作结果未知、回执损坏或分叉后缀含未消费副作用
- `journal_read_failed`：既有运行的账本丢失、无法读取或超出回放预算
- `validation_error` / `syntax_error`：参数或脚本语法/静态校验未通过
- `crash_recovery_limit`：连续重启崩溃恢复已达 3 次上限
- `missing_subagent_spec` / `missing_script_source`：缺少恢复所需的子代理定义或脚本源码快照

使用 `helmx workflows resume-failed --current`（或 `--standalone` / `--all`）批量恢复失败任务时，引擎会先调用 `inspectResumability` 逐条体检：命中上述不可恢复错误码或已被后续 `resumedByRunId` 接管的运行记录，会如实列入返回结果的 `skipped` 数组并附原因说明，绝不跳过校验强行重启。

相关参考：[JavaScript 工作流 DSL 手册](dsl-guide.md) · [Git Worktree、测试门禁与清理](worktree-and-gate.md) · [CLI 命令参考](../cli/reference.md)。

## 六、单次运行预算

独立运行之间不共享并发名额。每个 DSL 工作流通过 `maxConcurrentAgents` 单独控制并发，超出该工作流并发数的调用等待空位。

- 每个 DSL Worker 的 V8 老生代上限为 64 MiB，新生代上限为 16 MiB。Worker 同时最多等待 128 个宿主调用。单条消息上限为 2 MiB，两个方向各有 16 MiB 的累计预算。
- 每个 DSL 运行最多声明 512 个执行阶段并发出 4,096 条进度。阶段或日志单行上限为 8 KiB，累计 256 KiB。单次动作和脚本返回值上限为 2 MiB，DSL 节点状态累计上限为 8 MiB。目标节点原生脚本的输出累计上限为 8 MiB，检查器继续保留有界尾部。
- 超限会结算为失败，并保留已经写入的账本。当非幂等动作已经启动而无法记录可信结果时，后续回放以 `workflow_action_uncertain` 拒绝重复执行。旧详情文件超出读取预算时，`inspect` 返回 `workflow_detail_too_large`，列表仍可读取 header。
