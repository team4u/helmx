# 运行记录、断点续跑与重启恢复

> [!NOTE]
> **Quick Overview / 何时使用**
> - **一句话定位**：Helmx 为每次工作流运行维护一份可校验的追加写 NDJSON 账本（`<ctx.dataDir>/runs/<runId>.jsonl`），支撑失败后按步骤精准续跑（`resumeFromRunId` / `helmx workflows resume-failed`）以及 Hub 进程重启后的 3 阶段无感自动恢复。
> - **核心铁律**：已完成且签名匹配的 `agent()` / `goal()` / `action()` 直接复用账本缓存；**未标注 `idempotent: true` 的 `action()` 一旦结果不明或脚本发生分叉，引擎绝不重复执行**，直接以 `workflow_action_uncertain` 阻断；既有运行账本缺失同样直接拒跑（`journal_read_failed`）。
> - **常用入口**：`helmx workflows resume-failed --current`（或 `--standalone` / `--all`）、`helmx workflows run <file> --resume-from-run-id <runId>`、`helmx workflows inspect <runId>`。

---

## 一、运行落盘布局与原子启动

每次工作流运行数据按 `runId` 平铺落在 `builtin:workflow` 插件目录的 `<ctx.dataDir>/runs/` 下（独立运行与会话绑定运行统一存储，不再依赖 `<conversationId>` 子目录）：

- **账本文件**：`runs/<runId>.jsonl`（逐行 JSON 记录，`action` 写入启用 `fsyncActions` 强持久化）。
- `runs/<runId>.detail.json` 保存经脱敏的结果、参数、实时输出尾部和节点详情。`inspect` 按需读取单条记录，文件上限为 16 MiB。详情缓存最多保留 128 条记录或 32 MiB 序列化数据，先达到任一上限就逐出最久未访问的记录。KV header 和会话投影只保留列表所需的有界预览。
- **原子创建时序**：新建 `runId` 时，协调器先用排他标志 `openSync(journalPath, 'wx')` + `fsyncSync` 建好账本文件，再持久化 detail 与 header；若 header 尚未保存前发生失败，自动清理空账本，绝不留下无账本的幽灵运行记录。

---

## 二、账本条目结构与确定性坐标

引擎通过双因子定位每一次调用：**作用域调用坐标 `(scopePath, scopeCallIndex)`**（例如根脚本 `root` 第 0、1 次调用，或 `parallel` 分支 `root/0/1`）与 **32 位 SHA-256 指纹 `key`**（`agentJournalKey` `v: 5` 对规范化排序的提示词、参数、`workflowRootPath` 等求哈希）。

| 条目 `type` | 记录时机 | 关键字段与恢复用途 |
| --- | --- | --- |
| `agent_started` (`v: 1`) | 派发子代理并创建会话后 | `seq, scopePath, scopeCallIndex, index, key, attempt?, requestId, execution`（`execution` 内含 `nodeId? / conversationId? / executionId? / effectiveCwd? / worktree?`）；重启恢复优先据此原地 **reattach** 原原生子会话 |
| `agent` | `agent` / `goal` 终态或单次尝试结束 | `ok, output / error, timedOut, attempts, execution, gate, label?`；重放命中时 `agent.withMeta` 与 `goal` 完整还原 `execution`（含 Worktree 信息）与 `gate` |
| `action_started` | `prepareAction` 预检通过后、handler 执行前 | `scopePath, scopeCallIndex, key, idempotent?`；作为外部副作用「已发起尚未收口」的不可抹除凭证 |
| `action` | `action()` handler 正常返回或抛错后 | `ok, result? / error?, idempotent?`；成功且签名匹配时直接复用 `result` |

多级工作流与并行的 `label` 均以 `${workflowRootPath}:${label}`（见 [DSL 手册](dsl-guide.md)）登记，同名 `label` 在不同嵌套层级与并发分支之间天然隔离，互不串写。

---

## 三、前缀重放、分叉边界与非幂等动作保护

```mermaid
flowchart TD
  Start["发起恢复 (resumeFromRunId 或 Hub 重启)"] --> ReadJ{"检查账本文件"}
  ReadJ -- "文件缺失 (ENOENT)" --> FailMissing["拒绝恢复: journal_read_failed"]
  ReadJ -- "存在孤立非幂等 action_started 或失败" --> FailUncertain["拒绝恢复: workflow_action_uncertain"]
  ReadJ -- "账本健康" --> Walk["按 (scopePath, scopeCallIndex) 逐步比对"]
  Walk -- "坐标与指纹一致" --> CacheHit["复用 agent / action 缓存结果; 失败 agent 允许按配额重试"]
  Walk -- "发生脚本/参数分叉 (miss)" --> SuffixCheck{"剩余后缀是否存在未消费非幂等 action?"}
  SuffixCheck -- "是" --> FailUncertain
  SuffixCheck -- "否" --> LiveExec["安全从分叉点继续实时执行"]
```

### 1. 既有运行账本缺失直接拒跑

虽然 `readJournal` 在底层对 `ENOENT` 返回 `{ ..., missing: true }`，但 `inspectJournalHealth` 对**显式恢复（`explicit_resume`）**与**重启原地恢复（`startup_in_place`）**均执行严格校验：**既有运行的账本一旦丢失，直接以 `journal_read_failed` 报错终止**，绝不将缺失账本视为空账本从头重跑。

### 2. 非幂等 `action()` 绝不在恢复中重跑

在 DSL 中调用 `action(actionId, input, opts)` 若未显式传 `{ idempotent: true }`，即按**不可自动重放的外部副作用动作**对待。以下任一情形触发 Fail-Closed 拦截（`workflow_action_uncertain`）：

1. **孤立的 `action_started`**：存在没有对应终态 `action` 行的非幂等 `action_started`（说明 Hub 恰好在外部调用期间崩掉，结果不可知）。
2. **非幂等失败记录**：旧账本已记下非幂等 `action` 且 `ok: false`。
3. **前缀分叉波及未消费后缀**：用户修改了脚本/入参或分支条件变化导致在某点命中 `JournalReplay.miss` 时，只要对应作用域后续未消费条目中（同作用域 `>= scopeCallIndex`、子孙作用域、祖先作用域或未知作用域）仍存在未标记 `idempotent: true` 的 `action` 或 `action_started`，即视为存在已生效但位置发生错位的外部副作用，拒绝恢复执行。

与之相对，显式标注 **`{ idempotent: true }`** 的动作（例如只读查询、幂等检查）允许在重启或分叉重试时覆盖/重放同坐标记录，两次重启也不会误报 `duplicate journal coordinate`。

### 3. 多跳恢复链（`replayedFrom` 链合并）

当对一次运行连续多次执行 `resumeFromRunId` 时，引擎按 `replayedFrom` 指针回溯整条恢复链（内置环路检测），合并祖先确定性前缀作为只读 `inheritedEntries`。整条回放链最多读取 64 份账本、16 MiB 和 20,000 行。引擎分块读取，每行最多 4 MiB。旧账本超出任一上限时返回 `journal_read_failed` 并保留原文件。

- 祖先中已确定的成功条目可直接贯穿复用；
- 一旦当前脚本发生显式脚本覆盖（`hasExplicitScriptOverride`）或实跑重试引起作用域分叉，该作用域分叉点之后的剩余继承条目自动失效；
- 续跑从原账本读取命中的结果。新账本只追加本次执行产生的记录。回收运行时，仍有存续运行引用的祖先账本继续保留。

---

运行被 `resumeFromRunId` 接管后，工作台和失败角标关注接管后的运行。旧运行保留原始状态和错误，可从运行历史或续跑关联打开。全新重跑有独立的运行记录。

## 四、Hub 进程重启 3 阶段自动恢复

默认配置下（`autoRecoverOnRestart: true`，可通过环境变量 `HELMX_AUTO_RECOVER=0` 或 `false` 关闭），Hub 重启时由 `builtin:workflow` 协同内核执行严格时序的恢复流程：

1. **阶段一 · `prepareRecovery()`（`init` 之前）**：扫描 `RunRepository` 中所有处于 `running`、`suspended`、`cleanup_pending` 的非终态运行，校验崩溃恢复计数。连续异常恢复超过 3 次时记录 `crash_recovery_limit`。恢复候选按创建时间和 `runId` 升序占用进程名额。计划只保留运行标识、远程节点和清理所需的信息。容量用尽时，其余候选以 `workflow_recovery_capacity` 结算，并按会话归属守卫取消遗留子会话。账本仍可检查，符合条件的运行仍可显式续跑。
2. **阶段二 · `init` 与 `reconcile()`（HTTP 对外开放前）**：
   - 启动时逐条重读获准恢复的详情和账本。原生子会话的重新挂载若超过 60 秒，运行以 `workflow_setup_timeout` 结算。
   - 先运行 `workflow` 恢复逻辑，再依 `reconcileAfter: [WORKFLOW_PLUGIN_ID]` 由 `builtin:worktree` 执行 `reconcileStoppedNativeLeases()` 校准停机遗留工作树租约。
   - **原生子会话原地 Reattach**：对中断时已在目标节点跑起来的原生子会话，恢复引擎绕过工作流 `runtimeReadyGate` 与 `semaphore` 并发配额直接重新挂载监听（避免恢复本身死锁），并保留已有 `execution` 现场。
   - **Cleanup 并发等待保护（v0.8.0）**：`reattachWithWorktree` 持有对应工作树的 `store.withWorktreeLock`，因此恢复过程中收到 `cleanup_worktree` 会安全排队等待恢复落锁，不会抢删正在被 reattach 的工作区；同时 HTTP 网关在 `harness.resume()` 与全部插件 `reconcile()` 完成前统一返回 **`503 hub_starting`**。
3. **阶段三 · 终态结算与后台投递边界**：
   - **后台工作流 / 后台子代理**：绑定 `conversationId` 的运行恢复到终态后，通过 `ctx.host.deliverAgentReport` 向父会话递交结算汇报（父会话正 `working` 且开启临时模型覆写 `runtimeModelOverride === true` 时使用 `followUp`，常规使用 `steer`；遇到 `state_seq_conflict` 自动重试一次），全链路经由内核 `deliverAgentReport` 契约与 CAS 水位线校验守护；未绑定会话的独立运行（`conversationId === undefined`；0-agent 时亦无需载体会话）在重启期间同样安全结算为终态或原地续跑，且不向人类会话发送虚假汇报。
   - **孤儿同步任务防护**：重启前已失去前端/CLI 连接的同步工作流，在恢复时安全守卫中止其遗留原生 `childConversationIds` 以免在后台空耗资源，且不向父会话发送后台报告通知。

---

## 五、不可恢复错误码与批量恢复

以下 7 类错误属于结构性或副作用不确定阻断（`NON_RETRYABLE_ERROR_CODES`），无法通过原地续跑自动修复：

- `workflow_action_uncertain`：非幂等动作结果未知或分叉后缀含未消费副作用
- `journal_read_failed`：既有运行的账本丢失、无法读取或超出回放预算
- `validation_error` / `syntax_error`：参数或脚本语法/静态校验未通过
- `crash_recovery_limit`：连续重启崩溃恢复已达 3 次上限
- `missing_subagent_spec` / `missing_script_source`：缺少恢复所需的子代理定义或脚本源码快照

使用 `helmx workflows resume-failed --current`（或 `--standalone` / `--all`）批量恢复失败任务时，引擎会先调用 `inspectResumability` 逐条体检：命中上述不可恢复错误码或已被后续 `resumedByRunId` 接管的运行记录，会如实列入返回结果的 `skipped` 数组并附原因说明，绝不跳过校验强行重启。

相关参考：[JavaScript 工作流 DSL 手册](dsl-guide.md) · [Git Worktree、测试门禁与清理](worktree-and-gate.md) · [CLI 命令参考](../cli/reference.md)。

## 六、进程与单次运行预算

每个 Hub 进程最多接纳 8 个运行，涵盖 DSL 工作流、目标节点原生脚本和后台子代理。启动和结算期间占用名额。容量满时立即返回 HTTP `429 workflow_run_capacity`。底层调用收到取消后若仍在执行，会继续占用原有名额直到返回，以限制此类调用的总量。

- 每个 DSL Worker 的 V8 老生代上限为 64 MiB，新生代上限为 16 MiB。Worker 同时最多等待 128 个宿主调用。单条消息上限为 2 MiB，两个方向各有 16 MiB 的累计预算。
- 每个 DSL 运行最多声明 512 个执行阶段并发出 4,096 条进度。阶段或日志单行上限为 8 KiB，累计 256 KiB。单次动作和脚本返回值上限为 2 MiB，DSL 节点状态累计上限为 8 MiB。目标节点原生脚本的输出累计上限为 8 MiB，检查器继续保留有界尾部。
- 超限会结算为失败，并保留已经写入的账本。当非幂等动作已经启动而无法记录可信结果时，后续回放以 `workflow_action_uncertain` 拒绝重复执行。旧详情文件超出读取预算时，`inspect` 返回 `workflow_detail_too_large`，列表仍可读取 header。
