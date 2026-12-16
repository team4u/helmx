# 计划模式插件（`builtin:plan`）

`builtin:plan` 为顶层会话（`parentConversationId === undefined`，涵盖 `human` 与 `helmx` 会话）提供受控的只读调研、结构化澄清与实施计划审批闭环：在动手改代码前先把约束和改动范围对齐清楚，再按需切入干净上下文或指定执行模型落地。

## 为什么好用 / 适用场景

- **先查明事实再动手，减少大改返工**：面对跨包改造、接口重构或方案存在歧义的任务，进入计划模式后写操作与派工工具会被全部收起，避免模型边猜边改、改到一半推倒重来。
- **调研充分且交互顺畅**：只读模式下仍保留 `read`、`bash`（检索/构建/测试/只读 `git`）、`run_action`（仅放行只读幂等查询）与内核提问工具 `ask_user`，遇到分歧可先弹窗向你澄清再落笔写计划。
- **审批前支持对比与人工直改**：右侧「执行计划」面板可随时对比上一版草稿的增删差异，也能点「编辑」直接修改标题和 Markdown 正文（带乐观并发版本校验），批准后自动归档为 `plan-v<N>.md` 产物并可选以全新上下文与指定模型立即开跑。

## 快速上手

### Web 入口

| 入口 | 操作方式 | 适用时机 |
| :--- | :--- | :--- |
| 快捷键 | 在主屏、分屏或待命页按 `Ctrl+.` | 最快开关计划模式 |
| 输入框 `+` 菜单 | 点左下角 `+` 按钮，选择「计划模式」 | 鼠标操作或查看当前开关状态 |
| 斜杠命令 | 输入 `/plan` 切换模式，或直接发送 `/plan <任务描述>`；输入 `/handoff @<profileId> [说明]` 将计划或会话上下文交接给指定角色 | 一句话进入计划模式，或一键跨角色交接 |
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

# 独立跨角色交接（优先交接当前计划草稿/已批准计划，否则序列化近期对话为中性 <upstream_context>）
helmx plan handoff --profile-id reviewer --current --note "重点核查边界与单测"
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

- **`plan_save({ title, markdown })`**：写入或更新草稿（`title` 1..120 字符，`markdown` 1..98,304 UTF-8 字节，经 `ctx.host.redact` 脱敏）。若脱敏后的标题与正文与当前草稿完全一致，幂等跳过版本递增与基线覆盖；有改动则递增 `version` 并维护 `previousDraft`（`plan_propose` 时记录 `lastProposedVersion`，使提审后的多轮修改统一对比到最近一次提审版本，直至下次提审）。
- **自包含计划格式**：由于用户批准时常选全新上下文交接，执行者将看不到此前调研聊天记录，因此 `plan.mode` 引导草稿自带完整文件路径、关键符号、分步改动与验收命令，并按需包含 `## Goal`、`## User Review Required`（GitHub Alerts）、`## Proposed Changes`（`[MODIFY]`/`[NEW]`/`[DELETE]` 标记与工作区文件链接）及 `## Verification Plan`；同时要求不在聊天正文重复粘贴计划全文。
- **工作台「执行计划」面板（`PlanWorkbenchPanel`）**：
  - 支持直接点「编辑」修改草稿标题与正文，保存时调用 `update_draft` 并携带 `expectedVersion` 做 CAS 乐观锁校验（外部已更新时编辑器内提前弹出警告并支持「加载最新版」，冲突保存返回 `409 plan_draft_conflict`）；
  - 存在 `previousDraft` 时，卡片顶部提供「预览 / 对比 vM」分段切换与 `+A / -R` 行统计（基于 LCS 行级对比 + 3 行上下文折叠；变化行超过 `1,500` 行或 DP 单元格超过 `2,500,000` 时提示切回「预览」）；切换会话或进入编辑时自动复位为预览。
  - 面板头只保留模式徽章（计划中 / 待审批 / 已批准等）与「进入 / 退出计划模式」开关，不重复面板名；当前计划草稿卡常驻，已批准计划历史默认收起为一行摘要（版本 + 标题），展开态按会话记忆；详情不再显示重复的「产物 ID」行，仅在实际发生过交接时显示交接结果。

### 5. `plan_propose` 审批、产物归档与上下文/模型交接

调用 `plan_propose({ summary })`（`summary` 为 1..300 字符纯文本，拒绝 ```` ``` ```` 代码围栏）会生成 `kind: 'approval'` 的 `AskDoc` 审批单（绑定 `expectedStateSeq` 乐观锁），并在桌面端（`innerWidth > 900`）当 `awaitingApproval` 变为 `true` 时自动展开右侧「执行计划」面板。审批表单支持：

1. **审批决定（`decision`）**：
   - `approve_handoff`（默认推荐，「批准并在新上下文执行」）：
     - **同角色（未选 `executionProfileId` 或等于当前会话 `profileId`）**：将最新草稿（含审批期间人工编辑版）归档为会话 Artifact `plan-v<N>.md`（`text/markdown`）、切回 `normal` 恢复全量工具、登记 `markExpectedHandoffReset` 并返回 `control: { handoff }`（经 SecretStash 脱敏，UTF-8 上限 `131,072` 字节 / 128 KiB），由内核在同回合追加可见 `pi.reset` 后在干净上下文中继续执行；
     - **跨角色（选中不同于当前会话 `profileId` 的 `executionProfileId`）**：先校验目标角色存在且所属插件活跃（`404`/`400`）、经 `ctx.host.resolveSpawnTarget` 解析 `(nodeId, sourceCwd)`（目标远端节点离线立即报 `409 node_offline`，绝不回退本机）并校验所选 `executionModel` / `executionThinkingLevel`；任意校验失败均停留在 `planning` 模式且不归档产物、不产生残留会话。通过后在源会话 A 归档 `plan-v<N>.md`，在目标角色与 `(nodeId, sourceCwd)` 下创建新的顶层 `ownedBy: 'human'` 会话 B 并提交自包含交接提示词（含计划正文、可选补充说明、`conversation:<sourceId>` 与归档产物引用），源会话 A 退出 `planning` 模式（不做 `pi.reset`）并在 `approved.handoffConversationId` / `approved.executionProfileId` 中记录交接会话，工作台与时间线行提供直接跳转按钮打开会话 B；
   - `approve`（「批准并在当前上下文继续」）：归档 `plan-v<N>.md` 并切回 `normal`，沿用当前上下文在下一回合继续；
   - `revise` / `cancelled` / `superseded`：清除 `pendingAskId`、停留在 `planning` 模式，不生成 Artifact。审批挂起期间用户直接在输入框发新消息，会先以 `'superseded'` 结算挂起审批单并保持 `planning` 模式。
2. **可选执行角色（`executionProfileId`）**：`select` 字段动态列出经 `isProfileOwnerActive` 过滤的活跃 Profile，默认选中当前会话 `profileId`；仅在 `approve_handoff` 时生效。
3. **可选执行模型（`executionModel` 与 `executionThinkingLevel`）**：默认预填插件配置项 `executionModel`（支持 `provider/model` 或 `tier/<id>`）。同角色批准选中非空模型后，通过 `ctx.host.setConversationRuntimeModel(..., { resetOnRunEnd: true })` 执行本轮临时运行期切模；跨角色交接则直接应用到新建目标会话 B。若模型校验或切模失败（如 `409 model_disabled` 或 `404 model_tier_not_found`），直接报错并停留在 `planning` 模式，不生成产物也不静默回退。
4. **可选补充说明（`feedback`）**：审阅意见随批准结果或 `handoff` 文本一并交给执行阶段。

### 6. 独立交接动作（`builtin:plan.handoff`）与 `/handoff` 命令

在任意顶层会话中，无需先走完 `plan_propose` 审批，也可直接通过 `/handoff @<profileId> [说明]` 或 CLI `helmx plan handoff` 将上下文交接给指定角色的新会话：

- **上下文选取**：若源会话存在计划草稿或已批准计划，直接交接该计划（附带源会话 `conversation:<id>` 与可选归档产物引用）；否则自动将 `pi.reset` 之后的有界近期轮次序列化为中性防讨好 `<upstream_context>`（全量经 `ctx.host.redact` 脱敏、零额外 LLM 调用、绝不以 `role: 'assistant'` 注入上游回复）；
- **目标解析与诚实失败**：校验目标 Profile 存在且活跃，通过 `ctx.host.resolveSpawnTarget` 解析 `(nodeId, sourceCwd)`（远端离线即报 `409 node_offline`），创建新的顶层 `ownedBy: 'human'` 会话并提交交接提示词，返回 `{ conversationId, profileId, nodeId, cwd, sourceConversationId }`；人类直接发起的 `/handoff`、CLI 与 `plan_propose` 审批跨角色交接不受源会话 `Profile.restrictToCwd` 拦截，而 Agent 经 `run_action` 或 `process` Token 在受限会话内发起越界跨目录/跨节点交接仍会以 `403 path_outside_workspace` 显式拒绝并提示由用户执行 `/handoff @<profileId>`；
- **Web 自动跳转**：在 Composer 执行 `/handoff @<profileId> [说明]` 成功后自动导航打开新会话；无参触发 `/handoff` 时自动在输入框预填 `/handoff `，缺少 `@<profileId>` 时给出明确错误提示。

> [!NOTE]
> 计划审批通过后直接在当前会话归档计划、切回正常模式并恢复全量工具（可选以全新上下文或临时运行期切模执行），不存在额外的独立编排器交接阶段；如需并行多智能体或固定流水线执行，恢复全量工具后即可直接启用 Swarm 或工作流。

## 动作、工具与 CLI 速查

### 模型工具（计划模式可用）

| 工具名 | 必填参数 | 约束与说明 |
| :--- | :--- | :--- |
| `plan_save` | `title`, `markdown` | 仅顶层会话 `planning` 模式可用；`title` 1..120 字符、`markdown` 1..98,304 UTF-8 字节；同内容幂等跳过版本递增 |
| `plan_propose` | `summary` | 要求已有草稿且无并发挂起审批；`summary` 1..300 字符纯文本（拒绝代码围栏）；提交后挂起等待人类审批 |

注：计划模式下同时保留只读与澄清工具 `read`、`read_artifact`、`load_skill`、`ask_user`、`bash`、`run_action`（受只读幂等守卫约束）。

### 公开动作、命令与 CLI（均设 `exposeToPrompt: false`）

| 动作 ID | CLI 命令 | 说明 |
| :--- | :--- | :--- |
| `toggle` | `helmx plan toggle [--conversation-id <id> \| --current]` | 在 `normal` 与 `planning` 间切换（退出到 `normal` 会取消挂起审批）；全局命令 `toggle-plan`（`/plan`，`Ctrl+.`）绑定此动作 |
| `set_mode` | `helmx plan set_mode [--conversation-id <id> \| --current] --input '{"mode":"planning"}'` | 显式设置模式（`normal` \| `planning`） |
| `get` | `helmx plan get [--conversation-id <id> \| --current]` | 读取 `PlanSessionView`（`idempotent: true`，规划模式 `run_action` 可安全调用） |
| `update_draft` | `helmx plan update_draft [--conversation-id <id> \| --current] --input '{...}'` | 更新草稿标题与正文，支持可选 `expectedVersion` 乐观并发检查（冲突报 `409 plan_draft_conflict`） |
| `handoff` | `helmx plan handoff [--profile-id <id>] [--conversation-id <id> \| --current] [--note <text>] [--model <ref>] [--thinking-level <level>]` | 将当前计划草稿/已批准计划或有界近期对话（中性 `<upstream_context>`）交接给目标角色的顶层新会话；对话命令 `handoff`（`/handoff @<profileId> [说明]`）绑定此动作 |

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
- **前端组件（`packages/plugins/src/plan/client/`）**：`PlanMenuItem`（`COMPOSER_MENU_SLOT`）、`PlanToolbarButton`（`COMPOSER_TOOLBAR_SLOT`，普通态零占位仅注册快捷键命令）、`PlanActiveTray`（`COMPOSER_DOCK_SLOT`，单行状态 + 草稿标题 + 「查看计划」；摘要行经 `DockTray` 的 `count` 槽投影，展开态仍可见草稿标题，展开区仅含可滚动计划预览；退出与版本归工具栏胶囊 / 工作台面板，不重复）、`PlanWorkbenchPanel`（`workbenchPanel: 'plan'`）、`PlanToolRow`（`toolView` 以公共 `<TimelineRow>` 渲染 `plan_save` 与 `plan_propose`：行首 chevron 经 `props.disclosure` 承接宿主输入/输出折叠，标题起为独立导航按钮打开计划工作台；版本 / 结果徽标与耗时永不截断，仅计划标题摘要可省略；调用自身失败只保留行左侧红叉，不出失败徽标与失败灯，非失败的审批结论徽标照常）。

### 生命周期与停用语义

- **受管技能 `plan`**：`start()` 通过 `ctx.host.skills.ensureSkill` 自举受管技能 `plan`（`managedByPlugin: builtin:plan`），停用后即时从可用技能目录消失，不留幻影提示词。
- **重启对账与对话事件**：`reconcile()` 扫描孤儿 `pendingAskId` 并以 `'superseded'` 清理以解除会话 `blocked`；人工 `/clear`（非本插件 `handoff` 豁免的 `pi.reset`）清空计划模式、草稿与角标；时间线编辑重发（`helmx.rewind`）仅结算挂起 Ask 并保留计划模式与草稿；`conversation.deleted` 自动取消残留审批并清理 KV 与投影。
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
| 跨角色交接与上下文序列化 | [`packages/plugins/src/plan/handoff.ts`](../../packages/plugins/src/plan/handoff.ts) |
| 前端组件与行级对比 | `packages/plugins/src/plan/client/` |
| 内核 `AskDoc` 与工具 `control` 契约 | [`packages/protocol/src/ask.ts`](../../packages/protocol/src/ask.ts)、[`packages/kernel/src/runtime/asks.ts`](../../packages/kernel/src/runtime/asks.ts)、[`packages/kernel/src/runtime/tools/tool-result-contract.ts`](../../packages/kernel/src/runtime/tools/tool-result-contract.ts) |
| 单测、集成与前端测试 | [`packages/plugins/test/plan-plugin.test.ts`](../../packages/plugins/test/plan-plugin.test.ts)、[`packages/plugins/test/plan-plugin.integration.test.ts`](../../packages/plugins/test/plan-plugin.integration.test.ts)、[`packages/web/test/plan-client-interactions.test.tsx`](../../packages/web/test/plan-client-interactions.test.tsx) |

相关文档：
- [插件系统设计与契约](overview.md)
- [实时步骤清单插件（`builtin:steps`）](steps.md)
- [Swarm 对等协同插件（`builtin:swarm`）](swarm.md)
- [微内核架构总览](../architecture/overview.md)
- [后端生命周期 Hook 与全界面扩展点](../architecture/extension-points.md)
