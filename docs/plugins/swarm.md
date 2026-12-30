# Swarm 对等协同插件（`builtin:swarm`）

`builtin:swarm` 在顶层人类直连会话内提供按需创建的共享顺序黑板，支持动态增派异构成员、点对点交接与审阅返修、受管工作树隔离以及事件驱动的防掉棒自愈。

## 为什么好用 / 适用场景

- **适合开放式、需要互相配合的复杂任务**：当多块代码修改需要彼此对齐接口、需要「编写者 <-> 只读审阅者」多轮返修，或做到一半才发现需要临时加派专家或更换模型时，预先写死的流水线不够灵活，而普通单子代理之间又无法直接对话交接。
- **黑板 `#seq` 零拷贝交接，主控不堵车**：成员派工后异步运行，主控会话正常回复用户即可；需要看细节时按 `#seq` 读取记录或在右侧面板点开预览浮卡，配合 `builtin:worktree` 隔离改动分支，并在工作台直接跳转到只读 Diff 检视与一键结单。

## 资源授权

[本机策略](../guides/resource-access.md)中使用 `provider = builtin:swarm`。组的 `kind = group`、`id = <groupId>`，成员的 `kind = member`、`id = <groupId>:<name>`。同一成员按名称或会话 ID 查找会得到同一资源。成员向上继承所属组，再继承 `groups / all`。单独授予成员权限不会开放同组其他成员。会话及其项目、执行节点、受管工作树分别校验。

| 操作 | 权限项与检查范围 |
| --- | --- |
| 建组、改组 | 建组需要 `groups / all` 的 `write` 和主控会话写入权。修改标题或目标检查组的 `write` |
| 列组、读黑板、查看状态、补全 | 每组检查 `read` 和主控会话可读性。清单先过滤再分页。成员资料、相关帖子及分块读取还会检查成员、成员会话、节点和关联工作树。成员检视可单独授权 |
| 发帖、派工 | 发帖检查组的 `send`，定向投递校验目标成员与会话。唤醒另查 `run`。派工检查组、拟建成员、主控会话与实际执行节点的 `run`，分叉另查来源。创建子会话和分配工作树还受各自的写入权限约束 |
| 中止、切模型、归档、结单 | 中止和切模型检查成员 `control`。归档检查成员 `manage`，结单检查组及活跃成员 `manage`。会话写入和[工作树持有锁](worktree.md)仍独立检查，`force` 不放宽授权 |

`index`、`board-badges` 和 `board-state` 公开文档按读取者过滤。角标可能包含成员错误摘要，任一活跃成员不可见时隐藏该组角标。过滤结果不会覆盖共享缓存。

`swarm.sqlite` 的 `posts.delegation` 私有列与帖子同事务保存宿主委托，黑板接口与投递回执不返回该列。唤醒、静默续催与主控汇报在投递时按当前策略重验。合并投递保留触发帖身份，并叠加所含帖子的主体限制与动作白名单。撤权后被拒的投递不会被记为已送达。旧表结构无法通过启动校验，开发期不提供迁移或旧格式读取。

## 快速上手

### 对话与 Web 入口

1. **一句话开启协作**：在顶层人类会话输入 `/skill:swarm <任务描述>`，插件会在当前会话自动建立（或复用）活跃协同编组，并在同回合解锁 `swarm_*` 工具；也可以直接用自然语言让助理拆队协同（模型会先调用 `swarm_create_group`）。
2. **右侧「Swarm 协同编组」面板**：通过共享 `<ExecutionCard>` + `<ModelBadge>` 实时展示编组目标、各成员状态、模型与思考强度（`thinkingLevel`）、分支与最近黑板动态。成员卡只为只读审阅成员标注权限（可写是缺省，不再逐个出徽章），「执行中 / 待命 / 空闲」名单可直接从成员卡读出，不再单独渲染一行态势摘要（无成员的派工引导与阻断 / 停滞 / 结单摘要保留）。存在多个历史组时，面板顶部提供**编组切换器**（聚合当前活跃组与最近最多 50 个已结单历史编组）；在时间线详情中点击「打开黑板」可按 `groupId` 和可选的 `postSeq` 定位到编组或帖子。
3. **主控活动托盘**：有成员正在执行或等待人工审批（`blocked`）时，输入框上方显示活动托盘，点击成员行就地预览会话（可在预览内停止成员，卡片头部与托盘行不放中止按钮以防移动端误触）。

4. **派工记录**。每次 `swarm_dispatch_worker` 在执行过程中显示一行。派工成功包括按要求让成员待命。点开详情可查看任务全文、启动方式、模型和工作树，并打开成员会话或黑板原文。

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

### 1. 建组、成员派生与执行隔离

- **按需建组与严格归属**：仅顶层人类直连会话可创建活跃协作组（插件启动不会创建常驻后台会话）。派工成员在 `createConversation` / `forkConversation` 边界原子写入 `ownedBy: 'helmx'`。
- **异构成员配置与空闲待命（`wake: false`）**：每个成员可独立指定 `profileId`、计算节点 `nodeId`（显式 `'local'` 切回 Hub 本机；切换到远端节点须提供该节点的 `cwd`，节点离线在建会话前即报 `409 node_offline`）、工作目录 `cwd`、`model`（`provider/model` 或 `tier/<id>`）、`effort`、`access`（`readwrite` / `readonly`，`readonly` 为任务约定而非硬工具沙箱）、`isolation`（`inherit` / `worktree`）与 `wake`（默认 `true` 立即唤醒；传 `false` 则仅记录初始 `brief` 并在零回合待命态挂入花名册，待首次被同伴 `handoff` 或主控唤醒时自动将初始 `brief` 与该唤醒帖合并送达，优先搭配 `readonly` + `inherit` 审阅角色使用）。
- **并发写隔离与分支合入**：需要改代码或集成验证的成员应传 `isolation: 'worktree'`，由 [`builtin:worktree`](worktree.md) 分配受管工作树、挂载持久持有锁（`ManagedWorktreeHold`），并在 `before_turn` 单轨注入 `<worktree_context>`。注意主控本机的 `git merge` 仅适用于同节点工作树，跨节点工作树需在各自节点合入。
- **隔离不是建组或派工的理由**：`swarm_create_group` 的指引与 `subagent` / `SubagentWorkflow` 共用同一套「默认自己做」门槛（且不点名可能已停用的其他插件工具）；改动只是需要落在隔离工作树时，当前会话自己 `worktree_attach_current` 即可，不要为了拿工作树招募成员。
- **热分叉上下文边界（`forkFrom` / `forkEntryId`）**：支持从 `'coordinator'` 或既有成员名分叉（并可指定 `core:conversations.get` 返回的整数 `forkEntryId`）。分叉成员持久记录 `forked: true`，每回合注入 `<active_swarm_group>` 上下文边界规则（将分叉前历史视为只读背景，不再重放旧委托），且始终保持叶子收口。
- **并行执行与深度上限**
  - 同一主控仍限一个活跃编组。主控可继续聊天、启动独立子代理和工作流、跨会话委托。成员的续接和工作树由所属组管理，独立子代理不能接管。先划分文件范围，避免并行改写同一文件。
  - `board_status` 中的组和成员分别保留建组、招募时的消息来源 `source`。追加指令可用 `board_post` 发送，按帖子序号追溯来源。主控汇报携带组 ID、建组来源和本批帖子范围，重启后按汇报回执和通知游标补发。同一输入在组内招募成员后，重复启动相同说明的无标签子代理会被拒绝，反向派工也会检查。不同输入可使用相同说明。该检查只比较脱敏后去掉首尾空白的原始说明，无法识别同义改写。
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

- **消息类型与 `#seq` 引用**：支持 `brief`、`handoff`、`review`、`comment`、`blocker`、`done`（`stall` 为系统保留类型，手动发帖报 `400 validation_error`）。发帖正文上限为 `32,768` 个 UTF-16 码元和 `96 KiB` UTF-8 字节，派工 brief 和切模提示也受 `96 KiB` 字节上限约束。序列化黑板记录上限为 `240 KiB`，目标和引用各至多 200 项。`refs: [seq]` 与正文 `#seq` 引用历史记录。带 worktree 的成员发 `handoff` 或 `done` 时自动附带 `worktreeSnapshot`（`worktreeId`、`branch`、`commitsAhead`、`dirtyCount`、`additions`、`deletions`、`changedFilesPreview`）。
- **对等寻址、花名册可见性与无抄送纪律**：`to` 填 `'coordinator'`、活跃成员名（可选前导 `@`）或 `'all'`（主控和组外操作者可用，组内成员用 `'all'` 报 `403 swarm_broadcast_forbidden`）；未知或已归档目标报 `404 swarm_unknown_target`。当 `wake: true` 时，剔除发帖者自身后若无活跃可唤醒目标，直接返回 `409 swarm_no_active_targets` 防止静默掉棒；当 `wake: false` 且指向活跃同伴时，工具回执会显式提醒本次未唤醒目标以防误发被动消息。成员唤醒信封 `<swarm_board_wakeup>` 自动附带当前活跃同伴花名册（`Active peers`），主控汇报 `<swarm_board_report>` 与 `board_status` 同步展示空闲/待命成员（`standby`）。因为 `wake` 作用于整个 `to` 列表（`comment` 默认 `false`，其余默认 `true`），**对等交接只点名下一跳责任人，严禁把 `coordinator` 或旁观者写进 `to` 做 CC**。
- **成员唤醒 CAS 水位重试（v0.8.0）**：唤醒成员（及静默退出补发提醒）统一经 `ctx.host.submitInputGuarded` 投递，并携带 `{ expectedOwnership: 'helmx', expectedStateSeq: summary.stateChangeSeq }`；遇到并发状态推进触发 `state_seq_conflict` 时，自动重新读取状态并最多重试 `2` 次（`MAX_STATE_SEQ_CONFLICT_RETRIES = 2`），不轻易丢单或误判失败。
- **主控汇报投递（`deliverAgentReport`）**：主控 `<swarm_board_report>` 汇总经 50ms 微批窗口合并，通过 `ctx.host.deliverAgentReport` 投递，主控普通回合忙时默认插话。成员唤醒仍等成员空闲后合并投递。
  - `blocker` 与 `stall` 无论 `to` 或 `wake` 如何，均强制立即上报主控；
  - 寻址含 `coordinator` 且 `wake: true` 的非 `done` 消息（`handoff` / `review` / `brief` / 显式唤醒 `comment`）立即触发主控汇报冲刷，不阻塞发帖成员同回合继续工作；
  - 主控有待答审批时暂存汇报，审批解除后重新投递。混合批次中先投递阻塞等已就绪的消息，记录尚未结算的 `done` 序号，重启后按回执恢复。
  - 寻址含 `coordinator` 且 `wake: true` 的 `done` 仅等待发帖成员自身回合结束即上报主控（不必等其他慢成员，主控可先着手审阅或合入切片；若当时仍有活跃成员且后者随后被动结束，全组空闲时自动补发 `idleCatchup` 汇报）。

### 3. 工作台深度协同、时间线与 Diff 直达

黑板汇报、成员唤醒和静默退场续催各占一行。行内显示类型、来源或成员、序号与消息数，正文留在详情。相邻汇报合并后按序号去重，优先显示受阻、停滞信号。点击行可阅读和复制消息、打开成员会话或定位到黑板。带工作树快照的消息还可查看改动。

10 个专用工具随执行过程折叠。每个工具使用独立的短标题，摘要显示编组标题、成员、发帖目标、数量或操作结果。派工和切换模型同时显示模型与思考等级。派工回执保留初始模型，工作台显示活跃会话的当前模型，归档时记录最终模型。详情保留派工指令、发帖受众、读板消息、工作树及相应的跳转入口。宿主负责连续浏览、完整输出和截断诊断。

- **查看协作记录**。用编组切换器选择活跃组或最近的结单组，超过 50 个结单组可继续翻页。点正文里的 `#seq` 预览原帖，点「定位到列表」或预览中的其他引用可直接定位，再用「返回」回到刚才的阅读位置。通过 `groupId` 和 `postSeq` 也能直接定位。
- **查看历史**。「查看完整记录」支持加载更早记录和回到最新。消息统一通过 `board_read` 读取，首次打开已结单编组也会加载最近消息。最近窗口最多 200 条和 `256 KiB`，另保留当前浏览的历史页。实时追赶以服务端游标或最后实际收到的序号为准。
- 成员卡、输入框托盘和累计耗时共用成员快照。编组保持开放且没有在途成员或需关注事项时显示空闲。待答成员优先显示等待状态，已归档成员和已结单编组不会随会话的新回合重新进入托盘。点击成员卡预览会话，黑板帖子、引用定位与结单操作仍在原面板。
- **无缝衔接改动检视**：活跃工作树成员行、结单后的「保留待合入分支」行及看板 `worktreeSnapshot` 行均通过 `worktree-actions` 插槽开放给 [`builtin:changes`](changes.md)，一键直达对应工作树的只读彩色 Diff。
- **输入框 `@` 补全与成员管理**：参与者会话输入 `@` 可补全活跃成员、`@coordinator` 或 `@all`；`swarm_switch_worker_model` 支持在**成员空闲、失败或正在运行（`working`）**时原位更换模型（`provider/model` 或 `tier/<id>`）与思考强度（保留会话历史与工作树持有锁）：默认 `restart: false` 走运行中热切换（`appliedMode: 'live'`，不中断在途工具，当前回合下一次 LLM 请求即切到新模型），显式传 `restart: true` 则中止当前回合、等待结算、切模并立即唤醒续跑（`appliedMode: 'restarted'`）；若目标成员存在待审批 `AskDoc`，在内核串行域原子拒报 `409 ask_pending`（`restart: true` 会先行中止并释放审批后再切模）；`swarm_create_group`、`swarm_dispatch_worker`、`swarm_archive_worker`、`swarm_board_status` 与 `<swarm_board_report>` 均前置披露单组并发活跃成员上限 `maxWorkersPerGroup`（默认 `12`）与剩余名额，便于主控分批派工并归档闲置成员；`swarm_abort_worker` 在中止前携带 `expectedStateSeq` 做受守护中止（遇同轮并发状态推进最多重试 2 次）、等待成员回合结算至空闲，并撤防尚未投递的 `pendingWakeupSeq`（不丢弃未读帖子，后续新 `brief` 或带 `prompt` 切模会自动一并扫入）同时返回 `settled` 与可选 `pausedWakeupCount`；`swarm_board_status` 对存在已暂停未读唤醒的空闲成员附带 `pausedWakeups=N`。

### 4. 结单、分支保留（`keepWorktree`）与非 Linux 清理（`allowUnverifiedUsage`）

- `swarm_archive_worker`（单个归档）与 `swarm_close_group`（整组结单）：
  1. 若成员仍在执行，默认返回 `409 swarm_worker_busy`。`close_group` 传 `abortRunning: true` 时先逐个请求中止，处理在途唤醒后再统一等待结算。若检测到新回合或成员仍忙，结单返回 `409 swarm_worker_busy`。
  2. 归档、结组和复查保留分支都按当前合入基准判断。黑板快照的 `commitsAhead` 记录相对创建时基线的领先数，分支合入后仍可能为正。`retainedWorktrees` 的同名字段优先取检视结果的 `unmergedCommits`。默认情况下，活跃成员的工作树有未提交修改或未合入提交时，操作返回 `409 swarm_worktree_unmerged`。Worktree 在实际清理前还会在锁内复核。
  3. **`keepWorktree: true`**：释放 `ManagedWorktreeHold` 持有锁并归档成员，但保留有改动或未合入的工作树与分支，结果写入 `retainedWorktrees`（含 `memberName`、`nodeId`、`worktreeId`、`branch`、`path`、`commitsAhead`）；`close_group` 期间已干净合入的其他工作树仍正常清理；
  4. **`allowUnverifiedUsage: true`（CLI `--allow-unverified-usage`）**：若目标节点不支持进程占用扫描（如 macOS / Windows），默认策略会安全释放持有锁并正常完成结单/归档，但**保留未删除的干净工作树目录**并在 `uncleanedWorktrees` / `uncleanedWorktree`（`reason: 'usage_unverifiable'`）显式提示；人工确认无进程占用后可单独调用 `cleanup_worktree` 或直接传 `allowUnverifiedUsage: true` 清理；
  5. **`force: true`**：仅越过脏工作区/未合入守卫（放弃未合入改动），占用（持有锁、在跑成员、进程扫描）、归属、Git `locked` 校验及 `swarm_worker_busy` 仍严格拒绝。

## 动作、工具与 CLI 速查

专用工具按当前会话的组内身份展示。用 `run_action({ discover: true, pluginId: "builtin:swarm" })` 可发现全部公开动作。表中的角色说明省略目标时的用法。

- `create_group` 可传 `conversationId` 选择顶层人类会话作为主控。默认使用当前会话。先用 `list_groups` 查到 `groupId`，再指定该组读写黑板、更新、派工或结单。成员操作可传 `workerConversationId`，也可传 `groupId` 和 `name`。例如 `run_action({ actionId: "builtin:swarm.board_status", input: { groupId: "grp_review" } })`。
- `board_post` 由宿主确定发帖人。组内使用主控或成员身份，组外使用 `conversation:<id>`，无会话时使用 `external:unbound`。跨会话派工和切模产生的指令同样保留来源。目标组的主控、成员归属和执行环境不随调用方变化。
- 受限主体仍按绑定会话和角色校验。`restrictToCwd` 禁止借其他主控的环境派工。Plan 模式继续拦截写操作。成员不能中止、重启或归档自己，也不能通过结单移除自己。

| 动作 ID | 模型工具 | CLI 命令 | 默认角色与说明 |
| :--- | :--- | :--- | :--- |
| `create_group` | `swarm_create_group` | `helmx swarm create-group` | 顶层人类会话建立活跃协作组（支持可选 `objective`） |
| `update_group` | `run_action` 调用 `builtin:swarm.update_group` | `helmx swarm update-group` | 修改当前活跃组的 `title` 或 `objective`（主控） |
| `dispatch_worker` | `swarm_dispatch_worker` | `helmx swarm dispatch-worker` | 派工并唤醒成员，或传 `wake: false` 预建零回合待命成员（可选 `profileId`/`nodeId`/`cwd`/`isolation`/`forkFrom`/`forkEntryId`/`model`/`effort`/`access`/`wake`）（主控） |
| `board_post` | `swarm_board_post` | `helmx swarm board-post` | 发黑板消息（`to`/`kind`/`body`/`wake`/`refs`）（全组成员） |
| `board_read` | `swarm_board_read` | `helmx swarm board-read` | 分页读黑板，支持 `sinceSeq`、`beforeSeq`、`seqs`、`limit` 和 `postOffset`。可按 `q`（关键词 AND 匹配正文、发送者、类型或目标）、`from` 和 `kind` 过滤（全组成员及历史成员） |
| `board_status` | `swarm_board_status` | `helmx swarm board-status` | 查编组状态、最新序号、告警、活跃成员、保留工作树和归档成员的一页。消息正文用 `board_read` 查询。传 `archivedBefore` 继续读取较早的归档成员（全组成员及历史成员） |
| `abort_worker` | `swarm_abort_worker` | `helmx swarm abort-worker` | 原位中止成员当前回合、撤防待唤醒门铃并等待结算空闲，保留历史、未读帖与工作树（主控） |
| `switch_worker_model` | `swarm_switch_worker_model` | `helmx swarm switch-model` | 给空闲或运行中成员原位换模型与思考档位（默认运行中热切下次请求生效，传 `restart: true` 中止并立即用新模型重启；支持可选 `prompt`）（主控） |
| `inspect_worker` | `swarm_inspect_worker` | `helmx swarm inspect-worker` | 查成员近期时间线、产物列表与工作树 ID（`idempotent: true`）（全组成员） |
| `archive_worker` | `swarm_archive_worker` | `helmx swarm archive-worker` | 归档闲置成员并处理工作树租约（支持 `keepWorktree`/`force`/`allowUnverifiedUsage`）（主控） |
| `close_group` | `swarm_close_group` | `helmx swarm close-group` | 结单、归档全员并清理或保留工作树（支持 `keepWorktree`/`abortRunning`/`force`/`allowUnverifiedUsage`/`summary`）（主控） |
| `list_groups` | —（经 `run_action`） | `helmx swarm list-groups` | 按创建时间倒序读取编组摘要。支持 `status`、`coordinatorConversationId`、`limit`，以及续页的 `afterGroupId`（`exposeToPrompt: false`，`idempotent: true`） |
| `complete_board_members` | `run_action` | `helmx swarm complete-board-members` | 公开只读动作。传 `conversationId` 和可选 `query`，获取该会话可提及的活跃成员及 `@all` 或 `@coordinator` 候选。 |

`board_read` 默认返回最新一页。传 `sinceSeq` 从后一条向前读，续页用 `nextSinceSeq`。传 `beforeSeq` 向较早记录翻页，续页用 `nextBeforeSeq`。两种游标互斥，页内均按 `#seq` 升序返回。精确查询 `seqs` 最多指定 200 个序号，默认向前分页，续页时保留原序号集合和过滤条件。普通查询和精确查询都默认最多 50 条，`limit` 可设为 1 至 200，整页 JSON 至多 `256 KiB`。`headSeq` 是编组水位，继续读取时使用返回的分页游标。

超出单页预算的历史帖子在列表中返回带原序号的摘录，`excerptedSeqs` 标出这些帖子。用 `seqs: [序号]` 和 `postOffset: 0` 读取完整记录的 JSON 文本，每段最多 `32 KiB` UTF-8。按 `postChunk.nextOffset` 继续，并依次拼接 `postChunk.text` 还原记录。

`board_status` 每页返回至多 20 名归档成员，`archivedMemberCount` 是总数，`nextArchivedBefore` 用于读取前一页。归档页额外限制累计 `96 KiB` 成员 JSON，单条超过该预算的历史成员单独返回。`list_groups` 默认 50 条，允许 1 至 200 条，整页至多 `256 KiB`。有更多结果时用 `nextAfterGroupId` 作为 `afterGroupId`，并保留原过滤条件。

## 配置、数据边界与停用语义

### 插件配置

| 配置项 | 类型 | 默认值 | 校验范围 |
| :--- | :--- | :--- | :--- |
| `maxWorkersPerGroup` | `number` | `12` | 单组同时处于活跃生命周期的成员上限（整数 `2..32`） |
| `maxPeerHopsWithoutCoordinator` | `number` | `16` | 自上次主控介入起允许的连续对等互唤跳数上限，超限自动 0-Token 熔断上报 `blocker`（整数 `2..100`） |

非法配置在初始化阶段报 `500 swarm_config_invalid` 拒绝带病运行。

### 持久化、公共投影与自愈恢复

- **持久化**。插件私有的 `swarm.sqlite` 保存编组、成员和黑板消息。新消息、幂等键、唤醒和汇报水位在同一事务中提交。触发互唤上限时，原帖和告警一起提交。成员失败、退场或投递重试耗尽时，状态变更和对应告警也一起提交。每个编组按序写入，成员归档后仍可按页查询。
- **宿主投递**。提交后再唤醒成员或向主控汇报。投递前记录请求 ID，重启后向宿主核对提交状态，避免重复唤醒。会话和受管工作树仍由各自的服务管理。
- **工作树保护**。数据库为空却仍有活跃协作标签或 Swarm 工作树持有锁时，停止恢复并报告 `swarm_state_missing`。请核对数据目录与备份。正常对账时，自动回收不会强制删除未提交或未合入的工作。若孤儿工作树存在改动，或平台无法确认进程占用，释放对应持有锁并保留目录，按诊断核查。
- **确认已处理的失败**。确认任务已验收、由接手者交付或已明确撤销后，单独归档时可传 `acknowledgeError: true`。关闭协作组时可传 `acknowledgeWorkerErrors: true` 确认本组所有成员在归档时的失败，包括提前归档的成员。确认只取消待处理提示，协作板和会话仍保留失败记录。关组与归档默认保留告警。Hub 重启时会补做已记录的确认，成员后来发生的新失败仍会报告。
- **唤醒与汇报**。每次投递仍覆盖记录的 `fromSeq..toSeq`。信封最多展示 16 个帖子，正文和 XML 转义计入 `48 KiB` UTF-8 预算，回执中的帖子快照总计至多 `24 KiB`。休眠成员的初始 brief 优先保留，汇报优先保留最近的阻断或停滞信息。超出预算时，信封给出原序号、摘录或省略条数，全文可通过 `board_read` 获取。请求 ID 仍按原区间生成，只有提交成功或恢复确认提交后才推进相应水位。原有 `wake`、失败重试及主控汇报条件继续生效。
- **写入接纳**。派工、切模和发帖在异步采样前预留容量，带工作树快照的发帖计入采样预算。该入口单组最多 24 项和 `1 MiB`，全局最多 128 项和 `8 MiB`。载荷写队列单组最多 48 项和 `1 MiB`，全局最多 256 项和 `8 MiB`。水位与生命周期写入使用独立预留容量，在同一组内保持串行。容量耗尽返回 `429 swarm_overloaded`，可用原幂等键重试。
- **公共文档投影**：`index`（`ctx.doc`，保留全部活跃组与最多 `MAX_INDEX_CLOSED_GROUPS = 50` 个最近已结单组）与 `board-badges`（`ctx.doc`）提供全局索引与计数；`board-state`（`ctx.sessionDoc`）按主控会话分片推送轻量编排态势与成员摘要（不含完整帖子正文列表，避免高频工具调用触发大包重传；右侧工作台打开后按 `headSeq` 经 `board_read` 增量拉取帖子）。主控与成员通过会话标签 `swarm-coordinator`、`swarm-worker`、`swarm-coordinator-archived`、`swarm-worker-archived` 标识。
- **防掉棒与重启恢复**：
  - 成员回合失败或被主动中止后均撤防待投递唤醒（不自动用原模型续跑，保留未读帖子游标）；失败回合将脱敏错误与暂停唤醒提示写为 `blocker` 报给主控等待切模或新 `brief` 介入；收到派工/交接/审阅但结束回合未发帖的成员，最多自动补发 `1` 次恢复提醒（同样走 CAS 重试），仍无回应则记录受阻；全组空闲却未交付时由静默守卫生成 `stall` 诊断已知线索。
  - 启动对账在 `reconcileAfter: ['builtin:workflow', 'builtin:worktree']` 之后执行，优先核对会话标签、释放已删除成员孤儿工作树 hold 并清理孤儿工作树，再补送需要恢复的唤醒与汇报。

### 切换存储格式与备份

旧版黑板记录无法在新版中浏览。旧会话和已写入时间线的回执仍保存在会话存储中，回执链接无法再打开旧编组。需要查阅旧黑板时，请用配套旧版本在隔离环境中打开备份。

1. 在旧版本用 `helmx swarm list-groups --status active --json` 查看活跃编组。完成或安全结单后，确认在途唤醒和汇报已经结束。用 `helmx worktrees list --json` 核实持有锁、保留的目录和未合入分支。不要强制清理仍有工作成果的分支。
2. 停止 Hub 后完整备份数据目录，保留配套版本及工作树。先确认备份可读。若配置了 `boardPreviewLimit`，在切换前移除该项。
3. 确认接受历史断代后，将旧的 `plugins/builtin%3Aswarm` 目录移到数据目录之外保存，再启动新版。不要将旧文件混入新库。若新库缺失或损坏，先停机核查并从一致备份恢复，不要创建空库覆盖。
4. 启动后核对工作树与会话。以后备份请在停机后复制完整数据目录，包含 `swarm.sqlite`、配套的 `swarm.sqlite.id` 库身份文件及 SQLite 日志。恢复时须使用同一份备份中的文件。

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
