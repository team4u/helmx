# Git Worktree、测试门禁与清理

> [!NOTE]
> **Quick Overview / 何时使用**
> - **一句话定位**：`builtin:worktree` 让当前会话原地取得自己的隔离 Git 工作树（不派子代理），并为并发改代码的子代理分配独立工作树与 `helmx/spawn-*` 分支，结合工作流 `gate` 验收门禁与六道安全清理，避免多个代理在同一目录互相覆盖或未合入即被误删。
> - **何时使用**：当前会话要把改动落在隔离工作树 / 分支时直接 `worktree_attach_current`（隔离是工作区要求，不是委派理由）；多个子代理同时修改同一 Git 仓库代码、需要独立分支跑 `gate` 测试门禁后再审阅合入，或需要在后台长期保留改动工作区时再在派工时传 `isolation: 'worktree'`。只读分析或互不碰同一工作区的单次任务无需隔离。
> - **核心入口**：当前会话用 `worktree_attach_current` / `worktree_detach_current`（CLI `helmx worktrees attach|detach --current`）；编排中在 `agent()` / `goal()` / `subagent` / `swarm_dispatch_worker` 中传 `isolation: 'worktree'`；审阅与清理用 `helmx worktrees list|inspect|file|cleanup` 或工具 `cleanup_worktree`。

---

## 一、隔离分配与上下文注入流程

```mermaid
flowchart LR
  A["agent_spawn 请求 (isolation: 'worktree')"] --> B["前置强校验: 节点在线 + 非裸 Git 仓库"]
  B --> C["withRepoLock 创建工作树 (helmx/spawn-*) 与 durable 租约"]
  C --> D["onBeforeTurn 动态注入 builtin:worktree.context"]
  D --> E["子代理改代码 -> 单次执行 gate (默认 2m / 上限 30m)"]
  E --> F["withWorktreeLock 排队并执行六道清理校验"]
```

1. **前置强校验（无静默回退）**：在 `agent_spawn` 钩子（`aroundSpawn`，优先级 `200`）创建 Worktree 前，系统先解析 `(nodeId, cwd)` 并确认目标节点在线（离线报 `409 node_offline`，绝不回退 `local`），再确认 `cwd` 属于真实的非裸 Git 仓库（`bare repository` 或非 Git 目录均显式拒绝）。
2. **创建隔离分支与目录**：在 `(nodeId, canonicalCommonDir)` 维度仓库锁 `withRepoLock` 保护下执行 `git worktree add`，在仓库公共目录旁生成受管工作树并切出 `helmx/spawn-<shortId>` 分支，记录创建时基线 `baseCommit`，并将子会话的 `cwd` 覆写为该 Worktree 路径。
3. **动态注入 `<worktree_context>`**：`builtin:worktree` 通过 `ctx.hook.onBeforeTurn`（段 ID `builtin:worktree.context`）在每轮推理前动态注入隔离目录路径、分支名、基线提交及注意事项。凡状态为 `'active'` 的 Worktree 会话（含 `agent_spawn`、`resume`、重启 `reattach` 或按 `(nodeId, cwd)` 命中的会话）均会自动获得该系统段；**一旦 Worktree 完成清理退出 `'active'` 状态，上下文段随即消失**。

---

## 二、Durable 租约、Fail-Closed 保护与重启恢复

- **持久租约（Durable Leases）**：Worktree 分配记录与插件持仓（`holds` / `acquire_worktree`）持久化在插件存储中。仅当某条 Worktree 的全部持仓与绑定会话已释放时，才允许进入安全删除；仍被持仓占用时会拒绝删除（`worktree_lease_held`）。
- **Crash-Safe Fail-Closed（`worktree_execution_unknown`）**：若在 `git worktree add` 之后、落盘登记完成前或执行状态无法确认时发生异常，插件宁可将该工作树标记为 `worktree_execution_unknown` 保留现场等待人工或恢复流程确认，也不贸然 `rm -rf`。
- **Hub 重启恢复与清理并发串行化（v0.8.0）**：
  - `cleanup_worktree` 在校验进程占用与获取 `withRepoLock` 之前，必须先获取目标记录的 **`store.withWorktreeLock(record.id, ...)`**。
  - 重启恢复期间的 `reattachWithWorktree`（及原会话 `resumeWithWorktree`）同样持有该 `withWorktreeLock`，因此**重启恢复与清理请求不会发生竞态，`cleanup_worktree` 会等待恢复持仓完成再执行**。
  - 启动顺序由 `reconcileAfter: [WORKFLOW_PLUGIN_ID]` 协同，待工作流恢复结束后执行 `reconcileStoppedNativeLeases()` 校准停机遗留原生租约；在此之前 HTTP 层返回 `503 hub_starting`，杜绝恢复尚未落定就放行外部清理调用。

---

## 三、`gate` 测试门禁语义

在工作流 `agent(prompt, { gate, gateTimeoutMs })` 或 `goal({ objective, gate, gateTimeoutMs })` 中，`gate` 用于以客观命令退出码判定子代理交付是否合格：

- **执行位置与频率**：`gate` 在子代理本轮执行**结束（settled）后执行且仅执行一次**，运行于子代理的生效 `effectiveCwd`（若启用了 Worktree，即运行在隔离 Worktree 内）及所属 `nodeId` 上，底层经 EnvFabric `runGate` 调用对应节点执行。
- **超时约束（v0.8.0）**：`gateTimeoutMs` 默认 **`120_000` ms（2 分钟）**，可调范围 `1_000 .. 1_800_000` ms，**上限为 30 分钟（`1_800_000` ms，即 `ENV_EXEC_MAX_TIMEOUT_MS`）**。
- **判定逻辑**：仅当命令 `exitCode === 0 && !timedOut` 时 `gate.passed = true`；非零退出码或超时时，若使用 `agent()` 且未达到/无 `maxAttempts` 预算则直接抛出门禁失败错误，若使用 `agent.withMeta()` 或 `goal()` 且仍有重试配额，则携带门禁输出摘要进入下一轮修复。
- **输出只作诊断**：门禁输出（stdout + stderr）只保留末尾约 64 KiB，超出部分截断并在尾部标注；输出多少不影响判定，完整的 `pnpm verify` 日志不会再因超过输出上限被误判为失败。
- **并行合入建议**：多分支分别用 Worktree 跑通各自 `gate` 后，**切忌直接盲合进主分支**；推荐在独立集成 Worktree（或协调者检查各分支 `inspect_worktree` 差异）中合并后再跑一次全量集成验证，确认无交叉冲突后再合入主线。

---

## 四、六道清理安全校验与进程占用探测

调用 `cleanup_worktree`（或 `helmx worktrees cleanup`）清理受管 Worktree 时，除非明确传入覆盖开关，否则必须在锁保护下依次通过以下**六道安全检查**：

1. **持仓与活跃会话校验**：核对当前无活跃会话正在运行（`conversation` 仍在 `working`）且无其他插件持久化 `hold` 仍未释放。
2. **进程占用探测（Process Usage Probe）**：检查是否仍有外部进程的工作目录（cwd）或打开文件句柄落在该 Worktree 路径内：
   - **Linux 节点**：通过 EnvFabric 在目标节点扫描同 UID 可观测 `/proc/<pid>` 视图；若确认存在占用进程，明确拒绝并列出占用 PID（`worktree_in_use`）。若非权限原因导致探测不完整（`complete: false`）或节点探测失败（`usage_probe_failed`），同样拒绝将其视为零占用。
   - **非 Linux 节点（macOS / Windows 等）**：节点无通用进程占用扫描视图时会显式上报 `usage_probe_unsupported` / 未验证状态，**不会静默假装零占用直接删目录**。操作者在自行确认无进程占用后，可显式传 **`allowUnverifiedUsage: true`**（CLI `--allow-unverified-usage`）放行清理。
3. **受管路径与托管分支归属校验**：核实目标确实为 Helmx 登记的受管 Worktree 路径与受管分支（`helmx/spawn-*`），拒绝把用户手建工作区当托管 Worktree 删掉。
4. **工作区脏状态检查（`git status --porcelain`）**：存在未暂存修改、已暂存未提交改动或未追踪文件时拒绝删除（保留现场防止代码丢失）。
5. **分支合入与提交领先检查**：比对当前 `HEAD` 与目标基线（`mergedInto` 指定分支、Worktree 记录的 `baseCommit` 或仓库主干），若存在尚未合入的独立提交（unmerged commits），拒绝直接删除工作树或分支。
6. **分支删除安全检查（`deleteBranch: true`）**：若同时要求删分支，二次确认目标分支未处于其他 worktree 检出状态且未丢失唯一提交，完成后执行 `git worktree remove`、`git worktree prune` 并更新登记表状态为 `removed`。

> [!IMPORTANT]
> **`force` 与 `allowUnverifiedUsage` 的正交职责**
> - `allowUnverifiedUsage: true` **只解决**「非 Linux 节点（或无法完整探测 `/proc` 时）无法证明无进程占用」的问题，**不会跳过**未提交改动或未合入提交检查！
> - `force: true` **只解决**「强行丢弃未提交改动 / 未合入提交（或目录已预先缺失时清理登记条目）」的问题，**通常不能绕过活跃运行会话或仍受保护的独占锁**。两者的设计刻意正交，避免为了跳过平台探测误删了未合入代码。
> - 注意：`builtin:worktree.cleanup_worktree` 在动作契约上**未声明 `idempotent: true`**（尽管对已 `removed` 且无需重删分支的记录返回 `{ removed: false }`，工作流中涉及清理时仍应遵守非幂等动作恢复规则）。

---

## 五、常用 CLI 与查看命令

- **列出受管 Worktree（含已清理历史记录）**：`helmx worktrees list`
- **只读查看变更摘要与提交列表**：`helmx worktrees inspect <worktreeId> [--scope all|committed|uncommitted]`
- **单文件 diff 或未追踪预览**：`helmx worktrees file <worktreeId> --file-path <repoRelPath>`
- **安全清理 Worktree（附带删分支 / 非 Linux 放行）**：
  - `helmx worktrees cleanup --worktree-id <id> --delete-branch`
  - 非 Linux 节点确认无占用后：`helmx worktrees cleanup --worktree-id <id> --delete-branch --allow-unverified-usage`
  - 放弃实验分支并强删：`helmx worktrees cleanup --worktree-id <id> --delete-branch --force`

完整参数说明见 [CLI 命令参考](../cli/reference.md) 与 [builtin:worktree 插件文档](../plugins/worktree.md)。
