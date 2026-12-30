# 计划模式插件（`builtin:plan`）

`builtin:plan` 为顶层会话（`parentConversationId === undefined`，涵盖 `human` 与 `helmx` 会话）提供受控的只读调研、结构化澄清、实施计划审批与目标驱动交接闭环：在动手改代码前先把约束和改动范围对齐清楚，再按需切入干净上下文、指定执行模型，或围绕一个目标把计划与后续纠正提炼成可编辑开场交接给另一个角色落地。

## 为什么好用 / 适用场景

- **先查明事实再动手，减少大改返工**：面对跨包改造、接口重构或方案存在歧义的任务，进入计划模式后写操作与派工工具会被全部收起，避免模型边猜边改、改到一半推倒重来。
- **调研充分且交互顺畅**：只读模式下仍保留 `read`、`bash`（检索/构建/测试/只读 `git`）、`run_action`（仅放行只读幂等查询）与内核提问工具 `ask_user`，遇到分歧可先弹窗向你澄清再落笔写计划。
- **审批前支持对比与人工直改**：右侧「执行计划」面板可随时对比上一版草稿的增删差异，也能点「编辑」直接修改标题和 Markdown 正文（带乐观并发版本校验），批准后自动归档为 `plan-v<N>.md` 产物并可选以全新上下文与指定模型立即开跑。

## 资源授权

计划沿用[会话及其所属项目的授权](../guides/resource-access.md)。`get`、计划面板和徽标要求 `read`。徽标按读取者过滤，无法读取交接目标时，源会话的审批摘要隐藏目标编号与执行角色。切换模式、保存或修改草稿、提请审批要求 `write`。进入队列时记录会话归属，排队结束、取消旧审批、等待人类答复后再核验。审批期间撤销写权会清理待审批标记，保留草稿和计划模式。切换运行模型及原会话重置还需 `control`。

交接读取源会话，按目标角色 ID 核验 `core:profiles / profile` 的 `read`，并核验项目、目标节点和工作区。按目标调用模型提炼材料还需源会话 `run`。创建新会话受目标项目 `write` 约束，发送开场消息由内核核验目标会话的 `send` 和 `run`。交接沿用原委托，继续执行只读模式、审批序号、草稿版本、工作目录与确认坐标检查。发送成功后若失去读取权，停止交付结果，保留已接收消息的目标会话。

## 快速上手

### Web 入口

| 入口 | 操作方式 | 适用时机 |
| :--- | :--- | :--- |
| 快捷键 | 在主屏、分屏或待命页按 `Ctrl+.` | 最快开关计划模式 |
| 输入框 `+` 菜单 | 点左下角 `+` 按钮，选择「计划模式」 | 鼠标操作或查看当前开关状态 |
| 斜杠命令 | 输入 `/plan` 切换模式，或直接发送 `/plan <任务描述>`；输入 `/handoff [@<角色>] <目标>` 把计划或会话围绕目标交接给角色（缺省当前角色），有目标时先生成可编辑开场、确认后才创建会话 | 一句话进入计划模式，或一键目标交接 |
| 激活态胶囊 | 开启后模型选择器旁出现「计划 / 待审批」胶囊（启用模式的唯一常驻指示），点 `×` 退出 | 确认当前处于计划模式或一键退出 |
| 输入区上方托盘 | 仅一行「计划中 / 等待审批 · 草稿标题」+「查看计划」，展开后摘要行仍保留草稿标题，下方是按需的 Markdown 预览；不再重复版本徽标、第二行明细或第二个退出按钮 | 不打开工作台也能看到当前草稿并快速预览 |

> [!TIP]
> 在新建会话待命页（`#/a/<profileId>`）切入计划模式时，系统只在本地草稿元信息中预武装（`inputMeta['builtin:plan'] = { mode: 'planning' }`），不会创建空会话；发出首条消息时才在 `onInput` 原子进入计划模式，并自动剥离 `/plan ` 前缀后生成干净标题。

### CLI 速用示例

```bash
# 查看当前会话的计划模式状态、草稿与最近批准记录
helmx plan get --current --json

# 显式开启或退出计划模式（也可用 helmx plan toggle --current 切换）
helmx plan set_mode --current --input '{"mode":"planning"}'

# 人工从脚本/终端修订计划草稿（带 expectedVersion 防并发覆盖）
helmx plan update_draft --current --input '{"title":"重构导出流程","markdown":"## Goal\n统一导出入口并补齐单测。","expectedVersion":1}'

# 无目标交接：优先交接当前计划草稿/已批准计划，否则序列化近期对话为中性 <upstream_context>（零模型调用）
helmx plan handoff --profile-id reviewer --current

# 目标驱动交接：围绕目标提炼可编辑开场（只提炼不建会话），编辑确认后原文发送到同一目标环境
helmx plan handoff_draft --profile-id reviewer --current --goal "核查缓存修复的边界与单测" --json
# 将草稿保存到 handoff-draft.md 并编辑。以下项目、节点和目录须替换为本次草稿返回的值。
jq -Rs . < ./handoff-draft.md | helmx plan handoff --current --profile-id reviewer --draft-file - \
  --title "核查缓存修复" --expected-scope '{"pluginId":"builtin:projects","id":"personal"}' \
  --expected-node-id local --expected-cwd /repo
```

## 核心能力与工作机制

### 1. 端到端闭环流程

```mermaid
flowchart TD
    Enter["进入计划模式 (/plan / Ctrl+. / + 菜单)"] --> Research["只读调研 (8 工具白名单 + run_action 只读守卫)"]
    Research --> Clarify{"存在阻塞歧义？"}
    Clarify -->|"是"| Ask["ask_user (1..4 题结构化澄清)"]
    Ask --> Research
    Clarify -->|"否"| Draft["plan_save 保存草稿 (或面板人工编辑)"]
    Draft --> Propose["plan_propose 发起 AskDoc 审批"]
    Propose -->|"revise / cancelled / superseded"| Research
    Propose -->|"approve (当前上下文) / approve_handoff (新上下文)"| Switch{"选择了 executionModel？"}
    Switch -->|"失败"| Stay["报错并留在 planning，不归档"]
    Switch -->|"未选或切换成功"| Archive["归档 plan-vN.md，切回 normal 并执行"]
```

### 2. 会话作用域约束

计划模式面向**顶层会话**（`parentConversationId === undefined`，涵盖 `human` 与 `helmx` 会话）：

- 子代理会话调用 `toggle` / `set_mode` / `update_draft` 会被显式拒绝（`400 plan_unsupported_conversation`）；`get` 返回空默认视图 `{ mode: 'normal', awaitingApproval: false }`；
- `before_turn` 钩子自动忽略非顶层子会话，不向其注入计划模式提示词或工具；`input` 钩子仅在顶层会话且输入为 `origin === 'human'` 时处理 `/plan` 斜杠与草稿预武装（其他来源可通过动作或 CLI 显式切换模式）。

### 3. `before_turn` 工具白名单与 `run_action` 只读守卫

`before_turn` 钩子（`priority: -50`）在普通模式与计划模式之间动态收敛可用工具：

- **普通模式（`mode === 'normal'`）**：剔除 `plan_save` 与 `plan_propose`（保留内核 `ask_user`），不注入计划模式系统段落。
- **计划模式（`mode === 'planning'`）**：严格收紧为 `PLAN_MODE_TOOL_WHITELIST` 的 **8 个工具**：
  `read`、`read_artifact`、`load_skill`、`ask_user`、`bash`、`run_action`、`plan_save`、`plan_propose`（明确不含执行阶段使用的 `update_steps`）。`write`、`edit`、`register_artifact`、`subagent`、`SubagentWorkflow`、`cleanup_worktree`、`update_memory`、`swarm_*` 等文件修改与派工工具全部剥离；因本钩子在 `builtin:mentions`（`priority: -100`）之前运行且剔除了派工工具，系统提示词中的 `<available_profiles>` 目录也会同步省略。
- **`run_action` 强制只读守卫（v0.8.0）**：插件向宿主注册 `CONVERSATION_ACTION_GUARD_CAPABILITY_ID`，当会话处于 `planning` 模式时，经 `run_action`（或 `plugin` 调用面）发起的动作若未声明 `idempotent: true`，会在运行时直接拦截并抛出 `403 action_read_only_violation`；仅放行 `discover: true`、`describe: true` 与声明幂等的只读查询动作（如 `builtin:plan.get`、`core:models.list`、`core:conversations.list`）。
- **`bash` 模型级只读约束**：通过 `plan.mode` 系统段落约束 `bash` 仅用于代码搜索、构建、类型检查、测试与只读 `git` 命令，禁止写入工作区或变更宿主机状态（不设静态 Shell 命令校验器）。

### 4. 结构化草拟、版本对比与面板人工编辑

- **`plan_save({ title, markdown, expectedVersion? })`**：写入或更新草稿（`title` 1..120 字符，`markdown` 1..98,304 UTF-8 字节，经 `ctx.host.redact` 脱敏）。若脱敏后的标题与正文与当前草稿完全一致，幂等跳过版本递增与基线覆盖；有改动则递增 `version` 并维护 `previousDraft`（`plan_propose` 时记录 `lastProposedVersion`，使提审后的多轮修改统一对比到最近一次提审版本，直至下次提审）。
- **自包含计划格式**：由于用户批准时常选全新上下文交接，执行者将看不到此前调研聊天记录，因此 `plan.mode` 引导草稿自带完整文件路径、关键符号、分步改动与验收命令，并按需包含 `## Goal`、`## User Review Required`（GitHub Alerts）、`## Proposed Changes`（`[MODIFY]`/`[NEW]`/`[DELETE]` 标记与工作区文件链接）及 `## Verification Plan`；同时要求不在聊天正文重复粘贴计划全文。
- **工作台「执行计划」面板（`PlanWorkbenchPanel`）**：
  - 支持直接点「编辑」修改草稿标题与正文，保存时调用 `update_draft` 并携带 `expectedVersion` 做 CAS 乐观锁校验（外部已更新时编辑器内提前弹出警告并支持「加载最新版」，冲突保存返回 `409 plan_draft_conflict`）；
  - 存在 `previousDraft` 时，卡片顶部提供「预览 / 对比 vM」分段切换与 `+A / -R` 行统计（基于 LCS 行级对比 + 3 行上下文折叠；变化行超过 `1,500` 行或 DP 单元格超过 `2,500,000` 时提示切回「预览」）；切换会话或进入编辑时自动复位为预览。
  - 面板头只保留模式徽章（计划中 / 待审批 / 已批准等）与「进入 / 退出计划模式」开关，不重复面板名；当前计划草稿卡常驻，已批准计划历史默认收起为一行摘要（版本 + 标题），展开态按会话记忆；详情不再显示重复的「产物 ID」行，仅在实际发生过交接时显示交接结果。

### 5. `plan_propose` 审批、产物归档与上下文/模型交接

调用 `plan_propose({ summary })`（`summary` 为 1..300 字符纯文本，拒绝 ```` ``` ```` 代码围栏）会生成 `kind: 'approval'` 的 `AskDoc` 审批单。当 `awaitingApproval` 变为 `true` 时，宿主仅在桌面主会话可见、工作台空闲且无弹窗或待保护草稿时自动展示「执行计划」。在会话预览内可主动点击「查看计划」打开工作台。审批单绑定提交时的草稿版本、标题、正文及会话的 `expectedStateSeq`。

审批期间，修改草稿标题或正文会作废旧审批，保留计划模式。修改后的草稿需要重新提交审批。保存相同内容会保留原审批。并发改稿和批准按 Plan 会话队列结算。改稿先结算时，已收到的旧答复也会作废。批准先结算时，仅归档并继续执行已提交的版本。

审批表单提供以下选项。

1. **审批决定（`decision`）**：
   - `approve_handoff`（默认推荐，「批准并在新上下文执行」）：
     - **同角色（未选 `executionProfileId` 或等于当前会话 `profileId`）**：将审批单绑定的草稿版本归档为会话 Artifact `plan-v<N>.md`（`text/markdown`）、切回 `normal` 恢复全量工具、登记 `markExpectedHandoffReset` 并返回 `control: { handoff }`（经 SecretStash 脱敏，UTF-8 上限 `131,072` 字节 / 128 KiB），由内核在同回合追加可见 `pi.reset` 后在干净上下文中继续执行；
     - **跨角色（选中不同于当前会话 `profileId` 的 `executionProfileId`）**：先校验目标角色存在且所属插件活跃（`404`/`400`）、经 `ctx.host.resolveSpawnTarget` 解析 `(nodeId, sourceCwd)`（目标远端节点离线立即报 `409 node_offline`，绝不回退本机）并校验所选 `executionModel` / `executionThinkingLevel`；任意校验失败均停留在 `planning` 模式且不归档产物、不产生残留会话。通过后沿用来源项目，在源会话 A 归档 `plan-v<N>.md`，在目标角色与 `(nodeId, sourceCwd)` 下创建新的顶层 `ownedBy: 'human'` 会话 B 并提交自包含交接提示词（含计划正文、可选补充说明、`conversation:<sourceId>` 与归档产物引用），源会话 A 退出 `planning` 模式（不做 `pi.reset`）并在 `approved.handoffConversationId` / `approved.executionProfileId` 中记录交接会话，可从工作台或「提交计划」详情打开会话 B；
   - `approve`（「批准并在当前上下文继续」）：归档 `plan-v<N>.md` 并切回 `normal`，沿用当前上下文在下一回合继续；
   - `revise` / `cancelled` / `superseded`：清除 `pendingAskId`、停留在 `planning` 模式，不生成 Artifact。审批挂起期间用户直接在输入框发新消息，会先以 `'superseded'` 结算挂起审批单并保持 `planning` 模式。
2. **可选执行角色（`executionProfileId`）**：`select` 字段动态列出经 `isProfileOwnerActive` 过滤的活跃 Profile，默认选中当前会话 `profileId`；仅在 `approve_handoff` 时生效。
3. **可选执行模型（`executionModel` 与 `executionThinkingLevel`）**：默认预填插件配置项 `executionModel`（支持 `provider/model` 或 `tier/<id>`）。同角色批准选中非空模型后，通过 `ctx.host.setConversationRuntimeModel(..., { resetOnRunEnd: true })` 执行本轮临时运行期切模；跨角色交接则直接应用到新建目标会话 B。若模型校验或切模失败（如 `409 model_disabled` 或 `404 model_tier_not_found`），直接报错并停留在 `planning` 模式，不生成产物也不静默回退。
4. **可选补充说明（`feedback`）**：审阅意见随批准结果或 `handoff` 文本一并交给执行阶段。

### 6. 目标交接（`builtin:plan.handoff_draft` / `handoff`）与 `/handoff` 命令

在任意顶层会话中，无需先走完 `plan_propose` 审批，即可通过 `/handoff [@<profileId>] <目标>`、CLI 或 `run_action` 在来源项目新建顶层会话，把上下文交给目标角色。角色缺省为源会话当前 Profile；`@<profileId>` 只有出现在参数首位才算角色，目标文本里的 `@`（邮箱、文件引用）保持为正文。两个动作同一套入参解析（`args` 与显式 `profileId` / `goal` 冲突报 `400`）：

- **`handoff_draft`（`idempotent: true`，只提炼、不建会话、不写任何状态）**：解析并校验目标后返回 `{ sourceConversationId, profileId, profileName?, scope, nodeId, cwd, kind, goal, title, draft, sources }`，`draft` 是确认后将原样发送的完整开场，`kind` 决定前端是否需要确认：
  - `goal`（给了目标）：经 `ctx.host.completeText` 围绕目标提炼开场——早期决策与约束、后续纠正/反转（要求写明「先决定什么、后改为什么、当前以何为准」）、只来自工具结果的验证依据（没有就写「未知」，不得编造）、开放问题，每条事实内联 `conversation:<源id>#<entryId>` 引用。材料来自共享的有界证据选择（`packages/plugins/src/conversation-evidence.ts`）：只取最后一次 `/clear` 之后的历史，不含思考块，工具调用与结果合并为短摘录，头部（早期约束）与尾部（后续纠正）优先，渲染后按字节重新收窄到 32 KiB，密集对话不会挤掉尾部纠正。源会话已有计划（草稿或已批准）时计划只以有界摘录（≤ 8 KiB）+ 读取指针进入材料，由模型按新目标筛选，绝不整份拼接。模型输出为空、超出 16 KiB、引用了材料之外的条目或没有任何引用均报 `502 handoff_distill_failed`；模型/节点/角色失败原样透传，且此时还没有创建任何会话；
  - `plan` / `context`（无目标）：确定性零模型路径。有计划则 `plan`，把计划原文（`Approved Plan Handoff` / `Plan Draft Handoff` + 源会话与产物引用）作为开场；无计划则 `context`，将 `pi.reset` 之后的有界近期轮次序列化为中性防讨好 `<upstream_context>`（全量脱敏、零 LLM、绝不以 `role: 'assistant'` 注入上游回复）。没有计划、没有轮次也没有目标时报 `400`。
- **`handoff`（提交）**：给了 `draft`（用户确认/编辑后的开场原文）就只脱敏并按与 `handoff_draft` 输出相同的 128 KiB 上限校验后原样发送，不再二次组装；没给 `draft` 则服务端按上述规则自行准备（CLI / Agent / Workflow 直用，`goal` 路径会调一次 `completeText`）。任何提炼都发生在创建会话之前，提炼或校验失败不会留下空会话；`send` 失败回滚删除刚建的会话。目标解析复用 `resolveSpawnTarget`（远端离线即 `409 node_offline`，绝不回退本机）。
- **项目与执行环境**。新会话归属来源项目，使用该项目的默认工作区。没有默认工作区时使用系统默认环境。提交 `draft` 时必须将 `handoff_draft` 返回的 `scope`、`nodeId` 和 `cwd` 分别传入 `expectedScope`、`expectedNodeId` 和 `expectedCwd`。项目变化时，即使两个项目共用同一目录，服务端也会拒绝发送并返回 `409 handoff_target_changed`。项目、节点或目录变化后请重新生成草稿。未传 `draft` 时可单独校验项目，节点和目录须成对提供。
- **来源诚实**：`sources` 是参与提炼的**材料条目数**（去重，结果未返回的 `pending` / `abandoned` 工具调用不计入、也不可引用；工具单元锚定结果条目，模型引用落在调用或结果条目均有效），不是模型实际引用数；目标会话开场末尾附「按需回查」指引（`core:conversations.get / grep / entry / artifacts_list` + `read_artifact`），并声明该简报是另一会话的未验证摘要。源会话尾部若有未回答的用户输入、未返回或被放弃的工具调用，开场会显式标注，避免被写成结论；Agent 在自己回合里经 `run_action` 请求草稿时，这次调用本身不进入材料。
- **不复制状态、不转移 worktree**：交接只创建一个 `ownedBy: 'human'` 的新顶层会话并发送开场；源会话的计划模式、草稿、审批与 worktree 归属保持不变。
- **权限边界**：人类直接发起的 `/handoff`、CLI 与 `plan_propose` 审批跨角色交接不受源会话 `Profile.restrictToCwd` 拦截，而 Agent 经 `run_action` 或 `process` Token 在受限会话内发起越界跨目录/跨节点交接仍以 `403 path_outside_workspace` 显式拒绝并提示由用户执行 `/handoff @<profileId>`；`handoff_draft` 为只读动作，计划模式下也可经 `run_action` 调用（`handoff` 非幂等，照常被只读守卫拦截）。
- **Web 流程**：`/handoff`（无参）保留输入框预填；`/handoff <args>` 一律先调 `handoff_draft`，`kind === 'goal'` 弹出可编辑开场（显示目标角色与来源），确认后才调用 `handoff` 并跳转；`plan` / `context` 直接提交并跳转。取消只丢弃迟到结果（HTTP 动作调用没有 abort 通道，服务端 `handoff_draft` 无副作用）。斜杠命令声明 `requiresClient: true` 且在协议上绑定只读的 `handoff_draft`：插件界面未加载或失败时，宿主显式提示「`/handoff` 不可用：插件界面未加载 / 未执行任何操作」并保留输入草稿，不会回退执行任何动作；即便宿主未实现该契约，回退也只准备草稿。两层叠加保证**绝不**在未经确认的情况下创建会话。
- **CLI 等待与输入**：两个动作都声明 `cli.timeoutMs: 0`（同 `memory dream`），因为提炼耗时不可预估，而提交超时的结果是有歧义的（服务端可能已建会话）。长草稿用 `--draft-file <path|->`，它是通用的 JSON 文件/标准输入入口，**只接受 JSON 字符串**（Markdown 原文请 `jq -Rs . < draft.md | helmx plan handoff --draft-file - …`）；短草稿直接 `--draft <text>`。动作 Schema 不含任何 CLI 专用字段，HTTP/Agent/CLI 同权。

## 动作、工具与 CLI 速查

### 模型工具（计划模式可用）

| 工具名 | 必填参数 | 约束与说明 |
| :--- | :--- | :--- |
| `plan_save` | `title`, `markdown`, `expectedVersion?` | 版本不匹配返回 `plan_draft_conflict`，不会覆盖其他编辑。 仅顶层会话 `planning` 模式可用；`title` 1..120 字符、`markdown` 1..98,304 UTF-8 字节；同内容幂等跳过版本递增 |
| `plan_propose` | `summary` | 要求已有草稿且无并发挂起审批；`summary` 1..300 字符纯文本（拒绝代码围栏）；提交后挂起等待人类审批 |

注：计划模式下同时保留只读与澄清工具 `read`、`read_artifact`、`load_skill`、`ask_user`、`bash`、`run_action`（受只读幂等守卫约束）。

### 公开动作、命令与 CLI（均设 `exposeToPrompt: false`）

| 动作 ID | CLI 命令 | 说明 |
| :--- | :--- | :--- |
| `toggle` | `helmx plan toggle [--conversation-id <id> \| --current]` | 在 `normal` 与 `planning` 间切换（退出到 `normal` 会取消挂起审批）；全局命令 `toggle-plan`（`/plan`，`Ctrl+.`）绑定此动作 |
| `set_mode` | `helmx plan set_mode [--conversation-id <id> \| --current] --input '{"mode":"planning"}'` | 显式设置模式（`normal` \| `planning`） |
| `get` | `helmx plan get [--conversation-id <id> \| --current]` | 读取 `PlanSessionView`（`idempotent: true`，规划模式 `run_action` 可安全调用） |
| `update_draft` | `helmx plan update_draft [--conversation-id <id> \| --current] --input '{...}'` | 更新草稿标题与正文，支持可选 `expectedVersion` 乐观并发检查（冲突报 `409 plan_draft_conflict`） |
| `handoff_draft` | `helmx plan handoff_draft [--profile-id <id>] [--goal <text>] [--args <str>] [--conversation-id <id> \| --current]` | 只提炼：按目标生成可编辑开场（`kind: 'goal'`，`idempotent: true`），无目标时返回计划原文或中性摘录的确定性开场；不创建会话；对话命令 `handoff`（`/handoff [@<profileId>] <目标>`）在协议上绑定此只读动作，作为无客户端处理器时的安全回退 |
| `handoff` | `helmx plan handoff [--profile-id <id>] [--goal <text>] [--args <str>] [--draft <text> \| --draft-file <path\|->（JSON 字符串）] [--title <t>] [--expected-scope <json>] [--expected-node-id <id> --expected-cwd <dir>] [--conversation-id <id> \| --current] [--model <ref>] [--thinking-level <level>]` | 提交交接：`draft` 原文发送（需锚点）或服务端按目标/计划/近期对话准备开场，创建目标角色顶层新会话；标题缺省取同一次构建的建议标题（计划标题 / `Handoff: <源会话标题或目标>`），显式 `--title` 优先 |

HTTP 端点为 `POST /api/actions/builtin%3Aplan/<actionId>`；入参 `conversationId` 与调用上下文冲突时统一报 `400 validation_error`。

## 配置、数据边界与停用语义

### 插件配置

| 配置项 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `executionModel` | `string`（`format: 'model'`） | `""` | 可选默认执行模型或档位（如 `tier/strong`）；作为 `plan_propose` 审批单的默认预选项，留空则沿用会话当前模型 |

### 存储、公开投影与前端贡献

- **持久化 KV（`ctx.kv('plans')`）**：按 `conversationId` 存储 `{ mode, pendingAskId?, draft?, previousDraft?, lastProposedVersion?, approved? }`，所有状态变更均先 `await flushKv()` 再同步投影。
- **公开文档**：
  - `plan`（`ctx.sessionDoc`, `public: true, durable: false`）：按会话分片推送 `PlanSessionView`（仅当 `previousDraft.version !== draft.version` 时投影 `previousDraft`，内部锚点 `lastProposedVersion` 不对外暴露）；
  - `plan-badges`（`ctx.doc`, `public: true, durable: false`）：全局角标摘要（`warn` 等待审批 / `accent` 计划中 / `neutral` 已批准或已有草稿），上限 `MAX_PLAN_BADGE_ENTRIES = 200`，超限按时间淘汰最旧的 `neutral` 终态条目。
- **前端组件（`packages/plugins/src/plan/client/`）**：`PlanMenuItem`（`COMPOSER_MENU_SLOT`）、`PlanToolbarButton`（`COMPOSER_TOOLBAR_SLOT`，普通态零占位仅注册快捷键命令）、`PlanActiveTray`（`COMPOSER_DOCK_SLOT`，单行状态 + 草稿标题 + 「查看计划」；摘要行经 `DockTray` 的 `count` 槽投影，展开态仍可见草稿标题，展开区仅含可滚动计划预览；退出与版本归工具栏胶囊 / 工作台面板，不重复）、`PlanWorkbenchPanel`（`workbenchPanel: 'plan'`）。
- 「保存计划」`plan_save` 和「提交计划」`plan_propose` 各自注册可折叠的普通工具行。执行过程里的 `presentationMeta.summary` 只显示版本号和脱敏后的单行标题，计划正文、提案说明和反馈留在详情中。
- 只有批准、批准并交接、退回修改或主动取消当前审批时，`plan_propose` 才提供双语 `presentationMeta.decision`。宿主单独展示决定和计划名，跨角色交接还会标明角色及目标会话号。审批被取代、中止执行、退出计划模式、停机或调用失败时，记录只留在执行过程里。
- 点击工具行打开 `PlanToolDetail`，可查看本次保存的正文或本次提交的说明、审批结果、选定的执行模型和生效的思考级别。「查看当前计划」打开工作台，产物与交接会话各有独立入口。

### 生命周期与停用语义

- **受管技能 `plan`**：`start()` 通过 `ctx.host.skills.ensureSkill` 自举受管技能 `plan`（`managedByPlugin: builtin:plan`），停用后即时从可用技能目录消失，不留幻影提示词。
- **重启对账与对话事件**：Hub 重启时将挂起的计划审批标为 `superseded`，插件通过 `reconcile()` 清理孤儿 `pendingAskId`。人工 `/clear`（非本插件 `handoff` 豁免的 `pi.reset`）清空计划模式、草稿与角标；时间线编辑重发（`helmx.rewind`）仅结算挂起 Ask 并保留计划模式与草稿；`conversation.deleted` 自动取消残留审批并清理 KV 与投影。
- **两级停用保护**：存在待处理计划审批时停用报 `409 plugin_has_live_tasks`（不可 `--force`）；存在空闲 `planning` 会话时停用报 `409 plugin_in_use`，传入 `--force` 可强制停用并立即恢复普通工具面。

## 源码与测试入口 + 相关文档

| 内容 | 位置 |
| :--- | :--- |
| 插件入口（配置 / 动作 / 命令 / 守卫 / UI / 服务） | [`packages/plugins/src/plan.ts`](../../packages/plugins/src/plan.ts) |
| 受管技能资产 | [`packages/plugins/src/plan/skill/SKILL.md`](../../packages/plugins/src/plan/skill/SKILL.md) |
| 契约、白名单、Schema 与守卫 | [`packages/plugins/src/plan/contracts.ts`](../../packages/plugins/src/plan/contracts.ts) |
| 状态管理与投影水合 | [`packages/plugins/src/plan/state.ts`](../../packages/plugins/src/plan/state.ts) |
| Hook 与事件监听 | [`packages/plugins/src/plan/hooks.ts`](../../packages/plugins/src/plan/hooks.ts) |
| 模型工具（`plan_save` / `plan_propose`） | [`packages/plugins/src/plan/tools.ts`](../../packages/plugins/src/plan/tools.ts) |
| 目标交接、草稿提炼、目标锚点与上下文序列化 | [`packages/plugins/src/plan/handoff.ts`](../../packages/plugins/src/plan/handoff.ts) |
| 共享有界对话证据选择（`/capture` 与 `/handoff` 共用，纯函数） | [`packages/plugins/src/conversation-evidence.ts`](../../packages/plugins/src/conversation-evidence.ts) |
| 前端组件与行级对比 | `packages/plugins/src/plan/client/` |
| 内核 `AskDoc` 与工具 `control` 契约 | [`packages/protocol/src/ask.ts`](../../packages/protocol/src/ask.ts)、[`packages/kernel/src/runtime/asks.ts`](../../packages/kernel/src/runtime/asks.ts)、[`packages/kernel/src/runtime/tools/tool-result-contract.ts`](../../packages/kernel/src/runtime/tools/tool-result-contract.ts) |
| 单测、集成与前端测试 | [`packages/plugins/test/plan-plugin.test.ts`](../../packages/plugins/test/plan-plugin.test.ts)、[`packages/plugins/test/plan-plugin.integration.test.ts`](../../packages/plugins/test/plan-plugin.integration.test.ts)、[`packages/web/test/plan-client-interactions.test.tsx`](../../packages/web/test/plan-client-interactions.test.tsx) |

相关文档：
- [插件系统设计与契约](overview.md)
- [实时步骤清单插件（`builtin:steps`）](steps.md)
- [Swarm 对等协同插件（`builtin:swarm`）](swarm.md)
- [微内核架构总览](../architecture/overview.md)
- [后端生命周期 Hook 与全界面扩展点](../architecture/extension-points.md)
