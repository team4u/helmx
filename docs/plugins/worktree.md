# 受管工作树插件（`builtin:worktree`）

`builtin:worktree` 让当前会话原地取得自己的受管 Git Worktree（`worktree_attach_current` / `worktree_detach_current`），并为子代理与协同成员提供跨节点受管 Worktree 分配、持久化租约与持有锁、轻量两段式只读检视，以及带六道安全门禁的清理机制。

## 为什么好用 / 适用场景

- **隔离不再逼着委派**：需要把改动落在隔离工作树的会话可以自己 `worktree_attach_current`，执行目录原地切到工作树，后续 `read` / `write` / `edit` / `bash` 与下一轮模型请求都在树里执行，历史仍是同一会话；只有真实收益（用户要求协作、独立子任务并行、盲审等独立上下文）才需要派子代理或 Swarm 成员。
- **并发改代码互不踩踏**：多个子代理或 Swarm 写手同时修改同一仓库的不同模块时，各自获得独立的 `.helmx-worktrees/<repo>-<shortId>` 目录与 `helmx/spawn-<shortId>` 分支，彻底避开工作区冲突与 `.git/index.lock` 争用。
- **不丢未合入代码、不误删人类目录**：清理前强制经过仓库级串行锁、主工作树/软链校验、未提交与未合入检查、以及 Linux `/proc` 进程占用扫描，绝不靠裸 `rm -rf` 或盲目 `git worktree remove` 赌运气。
- **崩溃可追溯、恢复不竞态**：`git worktree add` 之前先写入持久化租约，异常重启后若无法确认子执行已停止则拒绝盲删，恢复期间清理动作会等待锁释放，不会边恢复边误删。

## 资源授权

[本机策略](../guides/resource-access.md)中使用 `provider = builtin:worktree`、`kind = worktree`，`id` 取登记中的完整 `worktreeId`（`<nodeId>:<path>`）。按会话、路径或登记 ID 查询均检查同一个实例。实例可继承 `worktrees / all`，单独授权实例即可检视或复用该实例。已绑定子会话时只校验该会话，解绑后的保留树或无原生会话的外部执行按来源会话校验。

| 操作 | 权限项与检查范围 |
| --- | --- |
| `list_worktrees`、`resolve_worktree`、检视和单文件差异 | 工作树、关联会话和节点的 `read`。清单逐条过滤，包括已清理的审计记录。当前目录无登记时按 `<nodeId>:<cwd>` 查询。实际执行 Git 命令还需节点的 `run` |
| 绑定、解绑和派生 | 当前会话切换需要会话和工作树的 `write`。创建时检查集合 `write` 和目标节点写入权，在 `git worktree add` 前复核新实例。续接已有子代理检查原实例和节点的 `run` |
| 清理与持有锁 | 清理、加锁和释放锁需要 `manage`，创建带锁工作树检查集合 `manage`。清理还需要节点写入权。带清理的解绑在变更目录前先检查授权。授权通过后仍执行持有方、占用、合入和仓库归属检查 |

拒绝返回 `403 resource_forbidden`。`force` 和 `allowUnverifiedUsage` 均不能越过授权。启动对账、会话删除后的登记回收和租约收尾按原有生命周期执行。插件回收孤儿工作树仍须匹配持有方和 `holdId`。

## 快速上手

### 当前会话自己取得工作树（不派子代理）

在会话内让助手「先拿一个受管 worktree 再改」，或自己调用：

- **模型工具**：`worktree_attach_current({})` → 会话执行目录原地切到新分配的工作树（`<worktree_context>` 每轮注入）；改完 `git add` / `git commit` 后 `worktree_detach_current({ cleanup?: true })` 回到原目录。
- **CLI**：`helmx worktrees attach --current` / `helmx worktrees detach --current [--cleanup]`（`--current` 读取 `HELMX_CONVERSATION_ID`；动作不接受指定其他会话）。

重复调用幂等：已绑定的活跃工作树会被复用（包括 detach 后保留的那棵），并发调用只分配一次；再次 attach 时若会话已不在树上会把目录对齐回去。源仓有未提交改动（`409 worktree_dirty_source`，新树只能基于源 HEAD 创建、不会带过去）、Profile 开启 `restrictToCwd`（`403 path_outside_workspace`）、节点离线（`409 node_offline`）、非 Git / 裸仓目录均显式拒绝并给出下一步。分配成功但会话切换失败时自动解绑并按清理规则回收，不留孤儿工作树。

`detach` 默认保留工作树与分支供检视 / 合入（未合入分支绝不自动删除）；传 `cleanup: true` 则复用 `cleanup_worktree` 的全部门禁（脏 / 未合入 / 占用 / 持有锁照常拒绝），拒绝原因写入结果的 `cleanupRefused` 而不是被吞掉。

### 在编排中启用隔离

只需要在派生子代理或 Swarm 成员时声明 `isolation: 'worktree'`（上层插件对本插件零静态依赖）：

- **单子代理**：`subagent({ prompt: "修复导出模块并跑单测", isolation: "worktree" })`
- **工作流 DSL**：`await agent("重构模块", { isolation: "worktree", gate: "pnpm test" })`
- **Swarm 成员**：`swarm_dispatch_worker({ ..., isolation: "worktree", access: "readwrite" })`

进入受管工作树会话后，`before_turn` 会自动注入 `<worktree_context>`，告知当前 `worktreeId`、`path`、`branch`、`baseCommit` 及源工作区是否脏，并提醒回合结束前执行 `git add` 与 `git commit`。需要隔离工作树本身不是委派理由：当前会话能自己 attach 时优先自己 attach，`subagent` / `SubagentWorkflow` / Swarm 的内置指引也按此口径投影。

### CLI 速用示例

```bash
# 0. 当前会话原地取得受管工作树 / 回到原目录（--current 读取 HELMX_CONVERSATION_ID）
helmx worktrees attach --current
helmx worktrees detach --current [--cleanup --delete-branch]

# 1. 列出全部受管工作树登记（含已清理记录与持久 hold 状态）
helmx worktrees list --json

# 2. 两段式只读检视（CLI 需传 <worktreeId> 位置参数或 --worktree-id；按 conversationId/path 查请改用 --input）：
helmx worktrees inspect local:/repo/.helmx-worktrees/repo-ab12cd34 --json
helmx worktrees file local:/repo/.helmx-worktrees/repo-ab12cd34 --file-path src/app.ts --json
#    按会话 ID 查询时使用完整 --input JSON（--input 与其它属性标志、位置参数互斥）：
helmx worktrees inspect --input '{"conversationId":42}' --json
helmx worktrees file --input '{"conversationId":42,"filePath":"src/app.ts"}' --json

# 3. 合入到目标分支后安全清理工作树并一并删除 helmx/spawn-* 分支
helmx worktrees cleanup --conversation-id 42 --merged-into main --delete-branch

# 4. 非 Linux 节点（如 macOS/Windows）遇到 501 worktree_usage_unverifiable 时，
#    人工确认无终端或进程占用目录后再显式传 --allow-unverified-usage 清理：
helmx worktrees cleanup --worktree-id mac-node:/repo/.helmx-worktrees/repo-ab12cd34 --delete-branch --allow-unverified-usage
```

> [!CAUTION]
> 严禁对受管工作树目录手工执行 `rm -rf` 或直接运行 `git worktree remove`。绕过插件清理会留下孤儿登记/租约（触发 `409 worktree_missing`），并跳过进程占用与未合入提交保护；始终使用 `cleanup_worktree` 工具或 `helmx worktrees cleanup`。

## 核心能力与工作机制

### 1. 分配、`agent_spawn` 钩子与上下文注入

- **分配与路径规范**：在 `agent_spawn` around 钩子（`priority: 200`，位于 `builtin:workflow` 深度守卫 `300` 之内）拦截 `isolation: 'worktree'`、续接与重挂请求。分配时先经 `resolveSpawnTarget` 解析目标节点（支持显式 `nodeId` 覆盖）与源目录，通过单次 `git rev-parse` 与 `git worktree list --porcelain -z` 定位真正主仓（即使源目录本身已是某个 worktree，也不会嵌套创建），拒绝裸仓库与非常规布局（`400 worktree_unsupported_layout` / `not_a_git_repo`）。隔离树建在主工作树同级 `.helmx-worktrees/<repo>-<shortId>`，分支为 `helmx/spawn-<shortId>`（基于锁定瞬间 `baseCommit` 创建，并记录 `baseBranch`、`parentWorktreeId`、`dirtySource`）。
- **续接与重挂边界**：已绑定工作树的子会话在 `resume` / `reattach` 时严格沿用原节点与原工作树路径——传 `nodeId` 报 `400 validation_error`，改写 `cwd` 或未隔离会话试图中途切隔离报 `409 resume_cwd_conflict`，目录已清理报 `409 worktree_missing`。
- **单轨 `<worktree_context>` 注入**：`before_turn` 钩子与外部 Agent 上下文按实际 `(nodeId, cwd)` 匹配活跃记录并注入 `builtin:worktree.context` 系统段落；清理后自动撤除（`cleanup_worktree` / `worktree_attach_current` / `worktree_detach_current` 工具自身保持静态注册，不随活跃数剥离，避免触发模型前缀缓存抖动）。
- **当前会话原地切换**：`worktree_attach_current` 在会话级串行锁内完成 Profile 守卫与节点在线检查、分配（`rejectDirtySource`）并记录原始目录 `attachOrigin`，然后经内核 `ctx.host.updateConversation` 切换 `(nodeId, cwd)`（SDK `conversation.configure({ cwd })` + 持久化 + EnvFabric 缓存驱逐）；运行中的回合里，下一轮工具调用与下一次模型请求即真实使用新目录（`<runtime_environment>`、`<worktree_context>` 与 AGENTS.md 段落随之重投影），不派生子会话。`worktree_detach_current` 把会话切回 `attachOrigin`（会话已不在树上则保留现状并如实报告 `cwdRestored: false`）、解除绑定，再按需走 `cleanup_worktree` 门禁。
- **子代理派生的工作树不可 detach**：没有 `attachOrigin` 的登记（子代理 / Swarm 成员）调用 detach 报 `409 worktree_not_attached`，收尾仍走 `cleanup_worktree`。

### 2. 仓库级串行锁与工作树锁（并发与恢复同步）

- **仓库级串行锁（`withRepoLock`）**：以 `${nodeId}\0${canonicalCommonDir}` 为键维护进程内串行队列，保护 `git worktree add` 与 `cleanup`（移除工作树、删分支、`git worktree prune`），杜绝同一仓库并发操作抢占 `.git/config.lock`。
- **工作树级串行锁（`withWorktreeLock`）**：按 `worktreeId` 串行化 `cleanupWorktree`、`resumeWithWorktree` 与 `reattachWithWorktree`（固定加锁顺序：先 `worktreeLock` 再 `repoLock`）。当恢复验证持锁校验目录或重挂租约时，`cleanup_worktree` 会阻塞等待；当清理持锁移除目录后，并发进来的 `resume` / `reattach` 等待完读取最新 `status === 'removed'` 后确定性拒绝。

### 3. 持久化租约、持有锁（`hold`）与重启恢复

- **占位先于副作用**：执行 `git worktree add` 前先经 `openPendingLease` 在 `ctx.kv('leases')` 持久化写入 `phase: 'pending'` 租约，并同步登记内存 `liveLeaseTokens`；执行启动后更新为 `phase: 'running'`。执行成功、未启动即失败或宿主确认子会话已停止时才释放本次租约。
- **失败闭环（`worktree_execution_unknown`）**：进程崩溃或未正常收敛导致残留租约且无法证明对应子执行已停止时，清理前 `assertNoUnknownExecution` 会显式拒绝 `409 worktree_execution_unknown` 交由人工核实。
- **重启对账（`reconcileAfter: ['builtin:workflow']`）**：Hub 重启后在统一 `reconcile()` 阶段先等 `builtin:workflow` 完成恢复重挂与遗留子会话收敛，再由 `reconcileStoppedNativeLeases()` 清理确认已停止的原生崩溃租约（跳过 `liveLeaseTokens` 保护中的活跃挂起/重挂租约与外部执行租约）。
- **跨插件持有锁（`ManagedWorktreeHold`）**：如 [`builtin:swarm`](swarm.md) 在协同期间通过内部动作 `acquire_worktree` / `release_worktree_hold` 挂载持久持有锁（归属取自宿主盖章的 `callerPluginId`），防止协同尚未结单时工作树被意外清理。持锁清理由内部动作 `cleanup_held_worktree` 在锁内核验 `worktreeId`、宿主盖章的插件和精确 `holdId`。同一插件持有的其他锁也会阻止清理。公开 `cleanup_worktree` 和独立子代理续接均不可越过持有锁。

### 4. 六道清理安全检查与进程占用扫描

```mermaid
flowchart TD
    Start["cleanup_worktree 请求 (withWorktreeLock)"] --> C1["1. 占用与持有锁检查 (hold / 在跑会话 / 租约)"]
    C1 --> C2["2. 前缀检查 (helmx/spawn-) & 目录存在检查"]
    C2 --> Lock["进入 withRepoLock"]
    Lock --> C3["3. 权威登记、主根保护、realpath 防软链、locked/branch/HEAD 校验"]
    C3 --> C4["4. 脏工作区与未合入提交检查 (可被 force 放行)"]
    C4 --> C5["5. 目标节点进程占用扫描 (Linux /proc | 非 Linux 需 allowUnverifiedUsage)"]
    C5 --> C6["6. git worktree remove + 可选 deleteBranch"]
```

六道检查分工明确，其中除第 4 项外 **`force: true` 均不可绕过**：

| 阶段 | 检查内容 | 失败错误码 | `force` / 例外机制 |
| :--- | :--- | :--- | :--- |
| 1. 占用与持有锁 | 其他插件 `hold`（或交叉路径 hold）、关联子会话 `working`/`blocked`、在途 spawn 或租约 | `409 worktree_in_use` | 不可越过（同一插件只能放行自身持有的记录） |
| 2. 权威与主根 | 分支须带 `helmx/spawn-`；目录缺失（非 `force`）；未在 `git worktree list`；指向主仓；realpath 软链跳转；`prunable` / 分支改签 / HEAD 不可读 | `400 validation_error` / `409 worktree_missing` / `worktree_owner_mismatch` | 目录确认缺失时传 `force: true` 二次复核后执行 `git worktree prune` 并标 `removedReason: 'directory_missing_forced'` |
| 3. Git 锁状态 | 已被 `git worktree lock` 锁定 | `409 worktree_locked` | 不可越过（须先解锁） |
| 4. 脏工作区与未合入 | 含未提交修改、未跟踪文件，或相对参考提交（`mergedInto` > `baseBranch` > 主仓 `HEAD`）存在未合入提交 | `409 worktree_dirty` | **`force: true` 可越过**（放弃未合入内容） |
| 5. 进程占用扫描 | 目标节点上仍有进程以其为 cwd 或打开其中文件句柄（Linux `/proc` 不完整且 0 命中时短退避复查至多 2 次） | `409 worktree_process_in_use` / `501 worktree_usage_unverifiable` / `502 worktree_process_check_failed` | 仅非 Linux 平台报 `path_usage_not_supported` -> `worktree_usage_unverifiable` 时，人工确认无占用后可传 **`allowUnverifiedUsage: true`** 放行并留痕 `unverifiedUsage: true`；Linux 上绝不跳过扫描 |
| 6. 移除与删分支 | `git worktree remove` 与可选 `deleteBranch` | `502 worktree_remove_failed` / `502 branch_delete_failed` | 若目录已删但删分支失败，状态先固化为 `removed`（`branchDeleted: false`），可安全重试 `cleanup` 传 `deleteBranch: true` |

## 动作、工具与 CLI 速查

| 动作 ID | 可见性 / 工具 | CLI 命令 | 说明 |
| :--- | :--- | :--- | :--- |
| `worktree_attach_current` | `public` / 模型工具 `worktree_attach_current` | `helmx worktrees attach --current` | 当前会话原地取得受管工作树并切换执行目录（幂等复用；拒绝脏源仓 / `restrictToCwd` / 离线节点 / 非 Git 目录）；不接受 `conversationId` |
| `worktree_detach_current` | `public` / 模型工具 `worktree_detach_current` | `helmx worktrees detach --current` | 恢复原目录并解绑；默认保留工作树与分支，`cleanup: true` 复用 `cleanup_worktree` 门禁并在 `cleanupRefused` 如实报告拒绝 |
| `cleanup_worktree` | `public` / 模型工具 `cleanup_worktree` | `helmx worktrees cleanup` | 安全清理受管工作树；支持 `--delete-branch`、`--merged-into <ref>`、`--force`、`--allow-unverified-usage` |
| `resolve_worktree` | `public` / `exposeToPrompt: false` (`idempotent: true`, `readOnly: true`) | 通用 Action，需当前会话上下文 | 读取当前会话的 `conversationId`、`nodeId`、`cwd` 和工作树识别结果 `kind` |
| `list_worktrees` | `public` / `exposeToPrompt: false` (`idempotent: true`) | `helmx worktrees list` | 列出全部受管工作树登记（含已清理记录与 `hold` 信息） |
| `inspect_worktree` | `public` / `exposeToPrompt: false` (`idempotent: true`) | `helmx worktrees inspect <worktreeId>` | 只读元数据 + 两段式 Git 摘要（`scope: all \| committed \| uncommitted`、`commit`） |
| `inspect_worktree_file` | `public` / `exposeToPrompt: false` (`idempotent: true`) | `helmx worktrees file <worktreeId> --file-path <path>` | 单文件结构化 Diff 或未跟踪文件有界安全预览（`contextLines` `0..20`） |
| `acquire_worktree` | `internal` | — | 仅供插件经 `ctx.host.invokeAction` 分配工作树并原子挂载 `ManagedWorktreeHold` |
| `release_worktree_hold` | `internal` | — | 仅供插件经 `ctx.host.invokeAction` 释放自身 `pluginId + holdId` 持有锁（不匹配报 `409 worktree_hold_mismatch`） |

**选择器互斥约束**：`cleanup_worktree`、`inspect_worktree` 与 `inspect_worktree_file` 接受 `worktreeId`（`<nodeId>:<path>`）、`conversationId` 或 `path` 三选一互斥；`nodeId` 仅可配合 `path` 用于跨节点同名路径消歧。其中 `inspect_worktree` 与 `inspect_worktree_file` 在 CLI 中声明了必填位置参数 `<worktreeId>`，直接传 `--conversation-id` 或 `--path` 而不传 `<worktreeId>` / `--worktree-id` 会触发 `missing_positional`；按 `conversationId` 或 `path` 经 CLI 查询须改传完整 `--input` JSON（如 `--input '{"conversationId":42}'` 或 `--input '{"conversationId":42,"filePath":"src/app.ts"}'`，且 `--input` 与其它属性标志、位置参数互斥）。`cleanup_worktree` 无必填位置参数，省略全部选择器时默认使用当前会话（`--current`）；传 `conversationId` 与调用上下文冲突时报 `400 validation_error`。`worktree_attach_current` / `worktree_detach_current` 永远只作用于调用上下文里的当前会话，输入 Schema 不含 `conversationId`，没有会话上下文（CLI 未传 `--current`）报 `400 validation_error`。

## 配置、数据边界与停用语义

- **输入区只读徽标**。会话环境锁定后，插件通过 `COMPOSER_ENV_SLOT` 在桌面和移动端显示「工作树」。宿主显示完整目录，改动检视仍由 [`builtin:changes`](changes.md) 提供。
- **识别依据**。`resolve_worktree` 从宿主读取当前会话。会话 ID、节点和目录与 `active` 登记完全一致时直接返回 `managed`，离线时也可显示该登记。其他情况仅在目标节点在线时运行 `git rev-parse`。当 Git 目录与公共目录不同时，再用 `git worktree list --porcelain -z` 确认顶层目录对应有效的关联工作树。工作树根目录和主仓路径与活跃登记一致时返回 `managed`，否则返回 `linked`。主工作树返回 `none`，无法确认时返回 `unknown`，两者均无徽标。手工创建的工作树可任意命名，插件不会为其创建登记。
- **刷新时机**。插件挂载、切换会话、节点、目录或离线状态时重新查询。输入草稿不触发查询。插件不监听磁盘变化。重新打开会话会再次查询，精确匹配的受管绑定仍以登记为准。
- **按条目独立 KV 存储**：登记表、租约表与 `agentId` 绑定分别写入 `ctx.kv('worktrees')`、`ctx.kv('leases')` 与 `ctx.kv('agent-bindings')`（`state.sqlite` `helmx_plugin_kv`，Key 超 256 字符或含控制字符时单射编码为 `sha256:<hex>`），避免整表写入与 2 MiB 文档上限；持久化前经 `assertMetadataSecretFree` 阻断已登记机密写入坐标（`worktree_metadata_secret`）。
- **会话删除裁剪**：`conversation.deleted` 事件触发 `pruneConversation`，清除相关 `agent-bindings` 及无租约、无 hold 的已清理（`removed`）历史登记（活跃记录与租约保留）。
- **停用语义**：
  - 停用后输入区徽标、`cleanup_worktree` / `worktree_attach_current` / `worktree_detach_current` 工具、`helmx worktrees` CLI 与受管技能 `worktree` 即时消失，不留幻影提示词；已 attach 的会话仍停留在其工作树目录（登记保留），重新启用后可继续 detach / 清理；[`builtin:changes`](changes.md) 对普通工作区的检视不受影响；
  - 存在活跃 `ManagedWorktreeHold` 时停用报 `409 plugin_in_use`（`--force` 可绕过，磁盘登记保留）；
  - 停用期间 KV 中的登记与租约不清除，重新启用后仍可定位清理；停用期间新的 `isolation: 'worktree'` 请求会在内核边界显式返回 `unsupported_runtime`（不静默降级），非隔离派生照常运行。

## 源码与测试入口 + 相关文档

| 内容 | 位置 |
| :--- | :--- |
| 插件入口与服务/Hook 装配 | [`packages/plugins/src/worktree.ts`](../../packages/plugins/src/worktree.ts) |
| 环境徽标 | [`packages/plugins/src/worktree/client/index.tsx`](../../packages/plugins/src/worktree/client/index.tsx) |
| 受管技能资产 | [`packages/plugins/src/worktree/skill/SKILL.md`](../../packages/plugins/src/worktree/skill/SKILL.md) |
| 分配、隔离、锁、清理、检视与动作实现 | `packages/plugins/src/worktree/`（`worktree.ts`、`worktree-store.ts`、`worktree-cleanup.ts`、`worktree-inspect.ts`、`worktree-git.ts`、`worktree-context.ts`、`isolation.ts`、`isolation-spawn.ts`、`actions.ts`） |
| 共享只读 Git 探测引擎 | `packages/plugins/src/git-diff/` |
| 单测与集成测试 | [`packages/plugins/test/worktree-attach-current.integration.test.ts`](../../packages/plugins/test/worktree-attach-current.integration.test.ts)（当前会话 attach / detach 真实内核端到端）、[`packages/plugins/test/native-worktree-allocation.test.ts`](../../packages/plugins/test/native-worktree-allocation.test.ts)、[`packages/plugins/test/native-worktree-cleanup.test.ts`](../../packages/plugins/test/native-worktree-cleanup.test.ts)、[`packages/plugins/test/native-worktree-isolation.test.ts`](../../packages/plugins/test/native-worktree-isolation.test.ts)、[`packages/plugins/test/worktree-process-usage.test.ts`](../../packages/plugins/test/worktree-process-usage.test.ts)、[`packages/plugins/test/contracts.test.ts`](../../packages/plugins/test/contracts.test.ts)、[`packages/hub/test/worktree-inspect.integration.test.ts`](../../packages/hub/test/worktree-inspect.integration.test.ts)、[`packages/hub/test/worktree-runtime.integration.test.ts`](../../packages/hub/test/worktree-runtime.integration.test.ts) |

相关文档：
- [Git Worktree 与代码门禁](../workflows/worktree-and-gate.md)
- [工作流与子代理编排插件（`builtin:workflow`）](workflow.md)
- [Swarm 对等协同插件（`builtin:swarm`）](swarm.md)
- [通用改动检视插件（`builtin:changes`）](changes.md)
- [CLI 命令参考](../cli/reference.md)
