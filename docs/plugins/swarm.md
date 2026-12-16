# Swarm 对等协同插件（`builtin:swarm`）

`builtin:swarm` 在顶层人类直连会话内提供按需创建的共享顺序黑板，支持动态增派异构成员、点对点交接与审阅返修、受管工作树隔离以及事件驱动的防掉棒自愈。

## 为什么好用 / 适用场景

- **适合开放式、需要互相配合的复杂任务**：当多块代码修改需要彼此对齐接口、需要「编写者 <-> 只读审阅者」多轮返修，或做到一半才发现需要临时加派专家或更换模型时，预先写死的流水线不够灵活，而普通单子代理之间又无法直接对话交接。
- **黑板 `#seq` 零拷贝交接，主控不堵车**：成员派工后异步运行，主控会话正常回复用户即可；需要看细节时按 `#seq` 读取记录或在右侧面板点开预览浮卡，配合 `builtin:worktree` 隔离改动分支，并在工作台直接跳转到只读 Diff 检视与一键结单。

## 快速上手

### 对话与 Web 入口

1. **一句话开启协作**：在顶层人类会话输入 `/skill:swarm <任务描述>`，插件会在当前会话自动建立（或复用）活跃协同编组，并在同回合解锁 `swarm_*` 工具；也可以直接用自然语言让助理拆队协同（模型会先调用 `swarm_create_group`）。
2. **右侧「Swarm 协同编组」面板**：通过共享 `<ExecutionCard>` + `<ModelBadge>` 实时展示编组目标、各成员状态、模型与思考强度（`thinkingLevel`）、分支与最近黑板动态。成员卡只为只读审阅成员标注权限（可写是缺省，不再逐个出徽章），「执行中 / 待命 / 空闲」名单可直接从成员卡读出，不再单独渲染一行态势摘要（无成员的派工引导与阻断 / 停滞 / 结单摘要保留）。存在多个历史组时，面板顶部提供**编组切换器**（聚合当前活跃组与最近最多 50 个已结单历史编组）；点击时间线回执卡或工具轨迹行可按 `groupId`（及可选 `postSeq`）深链直达目标编组。
3. **主控活动托盘**：有成员正在执行或等待人工审批（`blocked`）时，输入框上方显示活动托盘，支持一键查看成员会话详情（停止成员位于详情会话抽屉内，卡片头部与托盘行不放中止按钮以防移动端误触）。

### CLI 速用示例

```bash
# 1. 在会话 42 上建组并记录返回的 groupId
group_id=$(helmx swarm create-group --conversation-id 42 --title "重构导出模块" --json | jq -r '.groupId')

# 2. 派工一名隔离工作树写手和一名空闲待命的只读审阅者（写手完工 handoff 时自动合包唤醒）
helmx swarm dispatch-worker --group-id "$group_id" --name author \
  --isolation worktree --access readwrite \
  --prompt "修改 src/export.ts 并补全单测；提交后用 swarm_board_post 发 handoff 给 @verifier。"

helmx swarm dispatch-worker --group-id "$group_id" --name verifier \
  --access readonly --isolation inherit --wake=false \
  --prompt "检视 @author 的 worktree 分支与测试结果；有问题发 review 给 @author，通过后发 done 给 coordinator。"

# 3. 合入代码后结单（如分支尚未合入，传 --keep-worktree 保留待合入分支）
helmx swarm close-group --group-id "$group_id" --abort-running --keep-worktree
```

## 核心能力与工作机制

### 1. 建组、成员派生与单轨隔离

- **按需建组与严格归属**：仅顶层人类直连会话可创建活跃协作组（插件启动不会创建常驻后台会话）。派工成员在 `createConversation` / `forkConversation` 边界原子写入 `ownedBy: 'helmx'`。
- **异构成员配置与空闲待命（`wake: false`）**：每个成员可独立指定 `profileId`、计算节点 `nodeId`（显式 `'local'` 切回 Hub 本机；远端节点须提供 `cwd` 或兼容 Profile `cwd`，节点离线在建会话前即报 `409 node_offline`）、工作目录 `cwd`、`model`（`provider/model` 或 `tier/<id>`）、`effort`、`access`（`readwrite` / `readonly`，`readonly` 为任务约定而非硬工具沙箱）、`isolation`（`inherit` / `worktree`）与 `wake`（默认 `true` 立即唤醒；传 `false` 则仅记录初始 `brief` 并在零回合待命态挂入花名册，待首次被同伴 `handoff` 或主控唤醒时自动将初始 `brief` 与该唤醒帖合并送达，优先搭配 `readonly` + `inherit` 审阅角色使用）。
- **并发写隔离与分支合入**：需要改代码或集成验证的成员应传 `isolation: 'worktree'`，由 [`builtin:worktree`](worktree.md) 分配受管工作树、挂载持久持有锁（`ManagedWorktreeHold`），并在 `before_turn` 单轨注入 `<worktree_context>`。注意主控本机的 `git merge` 仅适用于同节点工作树，跨节点工作树需在各自节点合入。
- **隔离不是建组或派工的理由**：`swarm_create_group` 的指引与 `subagent` / `SubagentWorkflow` 共用同一套「默认自己做」门槛（且不点名可能已停用的其他插件工具）；改动只是需要落在隔离工作树时，当前会话自己 `worktree_attach_current` 即可，不要为了拿工作树招募成员。
- **热分叉上下文边界（`forkFrom` / `forkEntryId`）**：支持从 `'coordinator'` 或既有成员名分叉（并可指定 `core:conversations.get` 返回的整数 `forkEntryId`）。分叉成员持久记录 `forked: true`，每回合注入 `<active_swarm_group>` 上下文边界规则（将分叉前历史视为只读背景，不再重放旧委托），且始终保持叶子收口。
- **单轨护栏与深度上限**：
  - 主控活跃期间，`before_turn` 消费 `helmx.dispatch-tools` 与 `helmx.planning-orchestration-tools` 剥离外部派工/规划协调工具（如 `subagent` / `SubagentWorkflow`），同时 `agent_spawn`（`priority: 350`）与 `helmx.conversation-spawn-guard` 对外轨派生返回 `409 swarm_coordinator_active`，结单后自动恢复；
  - Swarm 成员通过 `helmx.conversation-depth` 上报 `depth = 1`，复用 [`builtin:workflow`](workflow.md) 的 `maxSubagentDepth` 上限（默认 `1`，叶子收口）。

### 2. 共享黑板、对等寻址与正交唤醒

```mermaid
flowchart LR
    C["主控 (coordinator)"] -->|"brief (wake=true)"| A["作者 (@author, worktree)"]
    A -->|"handoff + worktreeSnapshot (不抄送主控)"| V["审阅 (@verifier, readonly)"]
    V -->|"review (问题退回)"| A
    V -->|"done (wake=true)"| C
    A -.->|"blocker / stall (强制上报)"| C
```

- **消息类型与 `#seq` 引用**：支持 `brief`、`handoff`、`review`、`comment`、`blocker`、`done`（`stall` 为系统保留类型，手动发帖报 `400 validation_error`）。正文上限 `32,768` 字符；`refs: [seq]` 与正文 `#seq` 引用历史记录。带 worktree 的成员发 `handoff` 或 `done` 时自动附带 `worktreeSnapshot`（`worktreeId`、`branch`、`commitsAhead`、`dirtyCount`、`additions`、`deletions`、`changedFilesPreview`）。
- **对等寻址、花名册可见性与无抄送纪律**：`to` 填 `'coordinator'`、活跃成员名（可选前导 `@`）或 `'all'`（仅主控和人工可用，成员用 `'all'` 报 `403 swarm_broadcast_forbidden`）；未知或已归档目标报 `404 swarm_unknown_target`。当 `wake: true` 时，剔除发帖者自身后若无活跃可唤醒目标，直接返回 `409 swarm_no_active_targets` 防止静默掉棒；当 `wake: false` 且指向活跃同伴时，工具回执会显式提醒本次未唤醒目标以防误发被动消息。成员唤醒信封 `<swarm_board_wakeup>` 自动附带当前活跃同伴花名册（`Active peers`），主控汇报 `<swarm_board_report>` 与 `board_status` 同步展示空闲/待命成员（`standby`）。因为 `wake` 作用于整个 `to` 列表（`comment` 默认 `false`，其余默认 `true`），**对等交接只点名下一跳责任人，严禁把 `coordinator` 或旁观者写进 `to` 做 CC**。
- **成员唤醒 CAS 水位重试（v0.8.0）**：唤醒成员（及静默退出补发提醒）统一经 `ctx.host.submitInputGuarded` 投递，并携带 `{ expectedOwnership: 'helmx', expectedStateSeq: summary.stateChangeSeq }`；遇到并发状态推进触发 `state_seq_conflict` 时，自动重新读取状态并最多重试 `2` 次（`MAX_STATE_SEQ_CONFLICT_RETRIES = 2`），不轻易丢单或误判失败。
- **主控汇报投递（`deliverAgentReport`）**：主控 `<swarm_board_report>` 汇总经 50ms 微批窗口合并，通过 `ctx.host.deliverAgentReport(..., { whenBusy: 'followUp' })` 投递：
  - `blocker` 与 `stall` 无论 `to` 或 `wake` 如何，均强制立即上报主控；
  - 寻址含 `coordinator` 且 `wake: true` 的非 `done` 消息（`handoff` / `review` / `brief` / 显式唤醒 `comment`）立即触发主控汇报冲刷，不阻塞发帖成员同回合继续工作；
  - 寻址含 `coordinator` 且 `wake: true` 的 `done` 仅等待发帖成员自身回合结束即上报主控（不必等其他慢成员，主控可先着手审阅或合入切片；若当时仍有活跃成员且后者随后被动结束，全组空闲时自动补发 `idleCatchup` 汇报）。

### 3. 工作台深度协同、时间线与 Diff 直达

- **面板交互**：支持按 `groupId`（及可选 `postSeq`）深链跳转；顶部**编组切换器**列出当前活跃组及最近最多 `50` 个已结单历史编组（展示标题、状态与创建时间）；消息正文里的 `#seq` 支持点击弹出**引用速览浮卡**（浮卡内可连续点击更早引用并回退、通过 `seqs` 精确补拉早期帖子，点「定位到列表」后出现 `← 返回 #seq` 回跳栈）；非默认 `wake` 会在帖子头展示轻量状态标签；「查看完整记录」一次加载最多 200 条，可继续「加载更早记录」。
- **无缝衔接改动检视**：活跃工作树成员行、结单后的「保留待合入分支」行及看板 `worktreeSnapshot` 行均通过 `worktree-actions` 插槽开放给 [`builtin:changes`](changes.md)，一键直达对应工作树的只读彩色 Diff。
- **输入框 `@` 补全与成员管理**：参与者会话输入 `@` 可补全活跃成员、`@coordinator` 或 `@all`；`swarm_switch_worker_model` 支持在**成员空闲、失败或正在运行（`working`）**时原位更换模型（`provider/model` 或 `tier/<id>`）与思考强度（保留会话历史与工作树持有锁）：默认 `restart: false` 走运行中热切换（`appliedMode: 'live'`，不中断在途工具，当前回合下一次 LLM 请求即切到新模型），显式传 `restart: true` 则中止当前回合、等待结算、切模并立即唤醒续跑（`appliedMode: 'restarted'`）；若目标成员存在待审批 `AskDoc`，在内核串行域原子拒报 `409 ask_pending`（`restart: true` 会先行中止并释放审批后再切模）；`swarm_create_group`、`swarm_dispatch_worker`、`swarm_archive_worker`、`swarm_board_status` 与 `<swarm_board_report>` 均前置披露单组并发活跃成员上限 `maxWorkersPerGroup`（默认 `12`）与剩余名额，便于主控分批派工并归档闲置成员；`swarm_abort_worker` 在中止前携带 `expectedStateSeq` 做受守护中止（遇同轮并发状态推进最多重试 2 次）、等待成员回合结算至空闲，并撤防尚未投递的 `pendingWakeupSeq`（不丢弃未读帖子，后续新 `brief` 或带 `prompt` 切模会自动一并扫入）同时返回 `settled` 与可选 `pausedWakeupCount`；`swarm_board_status` 对存在已暂停未读唤醒的空闲成员附带 `pausedWakeups=N`。

### 4. 结单、分支保留（`keepWorktree`）与非 Linux 清理（`allowUnverifiedUsage`）

- `swarm_archive_worker`（单个归档）与 `swarm_close_group`（整组结单）：
  1. 若成员仍在执行，默认拒绝 `409 swarm_worker_busy`（`close_group` 传 `abortRunning: true` 先并发对全部忙碌成员发起受守护中止，再统一等待结算至空闲；仍未空闲则拒报 `409 swarm_worker_busy`）；
  2. 检查受管工作树是否有未提交修改或未合入提交，发现即拒报 `409 swarm_worktree_unmerged`；
  3. **`keepWorktree: true`**：释放 `ManagedWorktreeHold` 持有锁并归档成员，但保留有改动或未合入的工作树与分支，结果写入 `retainedWorktrees`（含 `memberName`、`nodeId`、`worktreeId`、`branch`、`path`、`commitsAhead`）；`close_group` 期间已干净合入的其他工作树仍正常清理；
  4. **`allowUnverifiedUsage: true`（CLI `--allow-unverified-usage`）**：若目标节点不支持进程占用扫描（如 macOS / Windows），默认策略会安全释放持有锁并正常完成结单/归档，但**保留未删除的干净工作树目录**并在 `uncleanedWorktrees` / `uncleanedWorktree`（`reason: 'usage_unverifiable'`）显式提示；人工确认无进程占用后可单独调用 `cleanup_worktree` 或直接传 `allowUnverifiedUsage: true` 清理；
  5. **`force: true`**：仅越过脏工作区/未合入守卫（放弃未合入改动），占用（持有锁、在跑成员、进程扫描）、归属、Git `locked` 校验及 `swarm_worker_busy` 仍严格拒绝。

## 动作、工具与 CLI 速查

| 动作 ID | 模型工具 | CLI 命令 | 作用域与说明 |
| :--- | :--- | :--- | :--- |
| `create_group` | `swarm_create_group` | `helmx swarm create-group` | 顶层人类会话建立活跃协作组（支持可选 `objective`） |
| `update_group` | `swarm_update_group` | `helmx swarm update-group` | 修改当前活跃组的 `title` 或 `objective`（主控） |
| `dispatch_worker` | `swarm_dispatch_worker` | `helmx swarm dispatch-worker` | 派工并唤醒成员，或传 `wake: false` 预建零回合待命成员（可选 `profileId`/`nodeId`/`cwd`/`isolation`/`forkFrom`/`forkEntryId`/`model`/`effort`/`access`/`wake`）（主控） |
| `board_post` | `swarm_board_post` | `helmx swarm board-post` | 发黑板消息（`to`/`kind`/`body`/`wake`/`refs`）（全组成员） |
| `board_read` | `swarm_board_read` | `helmx swarm board-read` | 分页读黑板（`sinceSeq`/`seqs`/`limit` 1..200，`idempotent: true`）；可先按 `q`（正文、发送者、类型与 @目标的关键词 AND 匹配）、`from`（发送者精确匹配）与 `kind`（帖子类型）过滤，过滤先于 `sinceSeq`/`seqs`/`limit` 生效（全组成员及历史成员） |
| `board_status` | `swarm_board_status` | `helmx swarm board-status` | 查编组态势、成员游标、实时状态与保留工作树（`idempotent: true`）（全组成员及历史成员） |
| `abort_worker` | `swarm_abort_worker` | `helmx swarm abort-worker` | 原位中止成员当前回合、撤防待唤醒门铃并等待结算空闲，保留历史、未读帖与工作树（主控） |
| `switch_worker_model` | `swarm_switch_worker_model` | `helmx swarm switch-model` | 给空闲或运行中成员原位换模型与思考档位（默认运行中热切下次请求生效，传 `restart: true` 中止并立即用新模型重启；支持可选 `prompt`）（主控） |
| `inspect_worker` | `swarm_inspect_worker` | `helmx swarm inspect-worker` | 查成员近期时间线、产物列表与工作树 ID（`idempotent: true`）（全组成员） |
| `archive_worker` | `swarm_archive_worker` | `helmx swarm archive-worker` | 归档闲置成员并处理工作树租约（支持 `keepWorktree`/`force`/`allowUnverifiedUsage`）（主控） |
| `close_group` | `swarm_close_group` | `helmx swarm close-group` | 结单、归档全员并清理或保留工作树（支持 `keepWorktree`/`abortRunning`/`force`/`allowUnverifiedUsage`/`summary`）（主控） |
| `list_groups` | —（经 `run_action`） | `helmx swarm list-groups` | 列出活跃或已结单协作组有界摘要（可按 `status` / `coordinatorConversationId` 过滤，`exposeToPrompt: false`，`idempotent: true`） |
| `complete_board_members` | —（`visibility: 'ui'`） | — | 为输入框 `@` 补全返回活跃协同成员的结构化 `ContextReference` 候选（`idempotent: true`；`member:<name>` / `member:all` / `member:coordinator`，并由本插件 `helmx.context-resolver` 解析成员实时状态与看板发帖规约） |

工具可见性随当前会话的组内身份自动收敛（主控端开放统筹与派工工具，成员端开放 `swarm_board_read` / `swarm_board_post` / `swarm_board_status` / `swarm_inspect_worker`）。

## 配置、数据边界与停用语义

### 插件配置

| 配置项 | 类型 | 默认值 | 校验范围 |
| :--- | :--- | :--- | :--- |
| `maxWorkersPerGroup` | `number` | `12` | 单组同时处于活跃生命周期的成员上限（整数 `2..32`） |
| `boardPreviewLimit` | `number` | `80` | `board_status` 状态查询中保留的最近消息数（整数 `20..200`） |
| `maxPeerHopsWithoutCoordinator` | `number` | `16` | 自上次主控介入起允许的连续对等互唤跳数上限，超限自动 0-Token 熔断上报 `blocker`（整数 `2..100`） |

非法配置在初始化阶段报 `500 swarm_config_invalid` 拒绝带病运行。

### 持久化、公共投影与自愈恢复

- **磁盘存储（`<dataDir>/groups/<groupId>/`）**：`board.jsonl` 先同步追加写盘，再以 `meta.json` 的 `headSeq` 提交。重启时若发现单条未提交尾行自动安全截断；超出多行或已提交行损坏报 `500 swarm_doc_corrupt`。建组、派工与发帖均按会话与 `callId` 去重防重放重复。
- **公共文档投影**：`index`（`ctx.doc`，保留全部活跃组与最多 `MAX_INDEX_CLOSED_GROUPS = 50` 个最近已结单组）与 `board-badges`（`ctx.doc`）提供全局索引与计数；`board-state`（`ctx.sessionDoc`）按主控会话分片推送轻量编排态势与成员摘要（不含完整帖子正文列表，避免高频工具调用触发大包重传；右侧工作台打开后按 `headSeq` 经 `board_read` 增量拉取帖子）。主控与成员通过会话标签 `swarm-coordinator`、`swarm-worker`、`swarm-coordinator-archived`、`swarm-worker-archived` 标识。
- **防掉棒与重启恢复**：
  - 成员回合失败或被主动中止后均撤防待投递唤醒（不自动用原模型续跑，保留未读帖子游标）；失败回合将脱敏错误与暂停唤醒提示写为 `blocker` 报给主控等待切模或新 `brief` 介入；收到派工/交接/审阅但结束回合未发帖的成员，最多自动补发 `1` 次恢复提醒（同样走 CAS 重试），仍无回应则记录受阻；全组空闲却未交付时由静默守卫生成 `stall` 诊断已知线索。
  - 启动对账在 `reconcileAfter: ['builtin:workflow', 'builtin:worktree']` 之后执行，优先核对会话标签、释放已删除成员孤儿工作树 hold 并清理孤儿工作树，再补送需要恢复的唤醒与汇报。

### 停用语义

- **受管技能 `swarm`**：停用插件后即时从技能目录消失，不留幻影提示词；
- **两级停用守卫**：存在在途唤醒、汇报任务或运行中/结算中成员时，停用被拒报 `409 plugin_has_live_tasks`（不可 `--force`）；仍有活跃协作组时停用报 `409 plugin_in_use`（`--force` 可强制停用）；
- 持有受管工作树的成员同时占用 [`builtin:worktree`](worktree.md) 的 `ManagedWorktreeHold` 持久资源。

## 源码与测试入口 + 相关文档

| 内容 | 位置 |
| :--- | :--- |
| 插件入口与服务生命周期 | [`packages/plugins/src/swarm.ts`](../../packages/plugins/src/swarm.ts) |
| 受管技能资产 | [`packages/plugins/src/swarm/assets/swarm/SKILL.md`](../../packages/plugins/src/swarm/assets/swarm/SKILL.md) |
| 契约、Schema、动作、路由器、自愈与恢复 | `packages/plugins/src/swarm/`（`contracts.ts`、`actions*.ts`、`board-router.ts`、`board-stall.ts`、`wake-dispatcher.ts`、`member-healing.ts`、`recovery.ts`、`hooks.ts`、`ui.ts`） |
| 前端组件与状态模型 | `packages/plugins/src/swarm/client/` |
| 单测、集成与前端测试 | [`packages/plugins/test/swarm.test.ts`](../../packages/plugins/test/swarm.test.ts)、[`packages/plugins/test/swarm-single-track.test.ts`](../../packages/plugins/test/swarm-single-track.test.ts)、[`packages/plugins/test/swarm-close-group.test.ts`](../../packages/plugins/test/swarm-close-group.test.ts)、[`packages/plugins/test/swarm-workbench-guards.test.ts`](../../packages/plugins/test/swarm-workbench-guards.test.ts)、[`packages/plugins/test/swarm-lifecycle.integration.test.ts`](../../packages/plugins/test/swarm-lifecycle.integration.test.ts)、[`packages/plugins/test/swarm-routing.integration.test.ts`](../../packages/plugins/test/swarm-routing.integration.test.ts)、[`packages/plugins/test/swarm-recovery.integration.test.ts`](../../packages/plugins/test/swarm-recovery.integration.test.ts)、[`packages/plugins/test/swarm-worktree.integration.test.ts`](../../packages/plugins/test/swarm-worktree.integration.test.ts)、[`packages/plugins/test/swarm-worktree-recovery.integration.test.ts`](../../packages/plugins/test/swarm-worktree-recovery.integration.test.ts)、[`packages/web/test/swarm-client-interactions.test.tsx`](../../packages/web/test/swarm-client-interactions.test.tsx)、[`packages/web/test/swarm-client-panel-interactions.test.tsx`](../../packages/web/test/swarm-client-panel-interactions.test.tsx) |

相关文档：
- [多智能体编排指南](../getting-started/orchestration-guide.md)
- [工作流与子代理编排插件（`builtin:workflow`）](workflow.md)
- [受管工作树插件（`builtin:worktree`）](worktree.md)
- [通用改动检视插件（`builtin:changes`）](changes.md)
- [Git Worktree 与代码门禁](../workflows/worktree-and-gate.md)
- [CLI 命令参考](../cli/reference.md)
