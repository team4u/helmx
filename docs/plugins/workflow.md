# 工作流与子代理编排插件（`builtin:workflow`）

`builtin:workflow` 提供单任务委派工具 `subagent`、确定性 JavaScript 多智能体编排工具 `SubagentWorkflow`、后台纠偏工具 `workflow_steer` 与在途切模工具 `workflow_switch_model`，配套运行账本断点恢复、单层默认嵌套防线与并发重复调用拦截。

## 为什么好用 / 适用场景

- **小任务轻量委派，大流水线确定重放**：只派一个独立子任务（单次 blind review、定向调研或带验收门禁的隔离改造）时用 `subagent`，省去脚本与黑板开销；需要固定拓扑的多路并发或分阶段流水线时用 `SubagentWorkflow`，既能强制输出 `schema` 与 `gate` 验收，也能从失败或重启节点断点续跑。
- **不阻塞对话，可随时插话纠偏**：人类会话默认在后台启动子代理与工作流，完成后自动把结构化结果汇报回父会话；运行途中发现方向跑偏时，可用 `workflow_steer` 直接向运行中的原生后台子代理插话，不必等它跑完重来。
- **恢复稳健、不瞎重跑副作用**：已完成的确定性步骤在恢复时零消耗直接复用结果；如果中途触及或包含不确定状态的非幂等步骤，引擎显式报错阻断，绝不冒风险重复执行外部副作用。

## 快速上手

<a id="lead"></a>

### 主导执行（`/skill:lead`）

```text
/skill:lead 给 CSV 导出加取消功能。取消后应停止读库，补上回归测试，先不要合并。
```

当前助手保持原模型，负责制定方案、处理决策、检查改动和测试结果。它根据规划后剩余工作的难度和风险，从可用档位中选择执行模型，也可以采用你指定的模型。没有合适档位时，会提供本次可用的模型供选择。返工沿用原子会话和工作目录。

只有显式调用或明确要求这种分工时才使用该技能。你继续在当前会话沟通。只需一项独立调查时可直接委派 `subagent`，需要另一角色接管后续对话时用 `/handoff`。

### 对话与 Web 入口

- **对话内派工**：直接让助理委派独立子任务（触发 `subagent`）或执行多步并行编排（触发 `SubagentWorkflow`）；当存在运行中的后台原生子代理时，模型工具列表会自动提供 `workflow_steer` 与 `workflow_switch_model`。
- **工作台与活动托盘**：右侧工作台「工作流与子代理」（`workbenchPanel: tasks`）通过共享 `<ExecutionCard>` + `<ModelBadge>` 汇总本会话及后代发起的执行树、模型与有效思考强度（`thinkingLevel`）及运行结果（面板头不重复面板名，只留真实数字徽章与「工作流库」/ 批量恢复动作；运行卡默认折叠，失败或中止的运行在卡头直接露出原因，展开后由详情错误提示承接；详情只在运行自身状态与子树有效状态不同时才显示「状态」行）；有任务在途或受阻时，输入框上方出现活动托盘可一键展开查看进度与跳转详情（为防移动端误触，卡片头与托盘行不放中止按钮；原生子代理从任务行预览完整会话并可在其中停止，多步工作流与外部运行时在展开详情底部或运行弹窗底部经二次确认中止）。
- **对话中的工作流引用**。在输入框任意位置输入 `@` 并选择「工作流」分组，或直接按名称和描述搜索。可在同一条消息里附多个定义。「绑定新会话」将同样的引用放进待命草稿，首次发送时才创建会话。可以引用定义来提问、比较或讨论修改。助手会看到名称、描述、用途与参数 Schema，源码通过 `builtin:workflow.get` 按需读取。
- **对话中的运行确认**。请求运行引用的定义时，助手可以预填已知参数。`run`、`run_graph` 和 `SubagentWorkflow` 共用启动确认。引擎解析执行目标和相对日期，AskDoc 按定义的参数 Schema 展示默认值和预填值。你可以补充必填项或修改参数，再选择「确认并运行」。服务端校验提交的最终值。校验失败时可在原卡片修正。批准只授权这一次启动。取消、拒绝、超时或请求中断会结束待确认请求。审批期间定义内容或执行环境改变时，需要重新申请。获批启动后，断点恢复沿用已确认的源码与参数快照。当前回合里的引用按实际启动的定义匹配，包括其他会话转发的引用。转发本身不授予执行权限。运行较早消息里的引用可传 `reference` 字段。工作流库独立运行、预设、自动化编排和 DSL 嵌套沿用原入口。
- 工作台将等待审批的任务排在最前，其次是运行中的任务，两组均按创建时间倒序。已结束任务按结束时间倒序，首屏最多显示最近 20 条已结束的顶层任务，点击「加载更多」继续查看。卡片保留子任务和续跑关系，数量徽章显示总数。
- **工作流库**。从侧边栏打开「工作流库」，可查看工作流定义、快捷预设和运行记录。快捷预设跨设备同步执行目标、参数、日期规则与运行通知。点击行尾按钮或在全局搜索中按 `Alt+Enter` 可直接运行。设置了 `confirmBeforeRun` 的预设会先请求确认。打开定义可填写本次参数。启动后表单自动关闭。
- **运行记录**。定义和预设的历史记录每页显示 20 条。可以搜索历史、查看实时步骤与结果、处理审批、中止、全新重跑、断点重放，或把结果带进对话。入口指示灯在运行时显示蓝色，等待审批时显示黄色。

### 独立运行通知

在工作流定义的「运行」页选择本次通知方式，或在快捷预设里保存常用设置。命令行对应 `workflows run --notify` 和 `workflows preset-save --notify`。

| 运行通知 | 手动启动时 | 运行结束时 |
| --- | --- | --- |
| 全部通知 `always` | 页面提示已启动 | 成功、失败、中止都通知 |
| 按需通知 `auto` | 无 | 失败或中止时通知。成功时仅当结果对象含 `notify: true` 才通知 |
| 静默运行 `never` | 无 | 无通知，也不显示完成或失败的未读标记 |

单次指定优先于预设。预设未指定时，手动运行默认全部通知，Cron 和 Webhook 默认按需通知。触发器可单独覆盖预设，自动运行始终跳过启动提示。`runs` 和 `inspect` 的 `notify` 显示启动时确定的策略。修改预设只影响之后通过该预设启动的运行。重跑、续跑和 `--from-run-id` 克隆默认沿用原运行的策略，可显式覆盖。

三种方式都保留运行状态、日志和结果。静默时，参数错误、节点离线等启动错误仍会直接返回，等待审批仍会提醒。启动、审批与结束通知使用同一个运行标识，只显示状态、运行 ID 和可用的耗时。点「查看」打开运行详情，按当前权限查看结果、错误和审批内容。Hub 重启后会按启动时的策略补发未确认的结束通知。`--wait` 仍会返回运行结果或报告失败。会话内运行保留原有结果汇报机制，绑定会话时不能显式传入 `notify`。

### CLI 速用示例

```bash
# 1. 保存编排脚本为跨会话资产（支持本地文件位置参数、跨节点 --script-path 或 --skill；默认取脚本内的 meta.name）
helmx workflows save ./code-review.workflow.js
helmx workflows save --script-path /srv/repo/workflows/review.js --node-id gpu-1
helmx workflows save --skill '{"skillId":"code-review","path":"workflows/review.js"}'

# 2. 独立脚本无会话运行与快捷预设：支持已保存名、预设、本地文件、跨节点 --script-path 或 --skill
helmx workflows preset-save --id deploy-staging --name "发布测试服" --workflow-name deploy --node-id gpu-1 --cwd /srv/app --args '{"env":"staging"}'
helmx workflows run --preset deploy-staging --notify never --wait --result-only
echo '{"branch":"main"}' | helmx workflows run code-review-pipeline --args-file - --wait --result-only
helmx workflows run --skill '{"skillId":"code-review","path":"workflows/review.js"}' --args '{"branch":"main"}' --wait

# 3. 绑定当前会话启动运行
helmx workflows run code-review-pipeline --args '{"branch":"main"}' --current --wait --json

# 4. 按状态/模式/预设筛选、观察详情、全新重跑、向运行中子代理插话纠偏、断点续跑或批量恢复
helmx workflows runs --standalone --preset-id deploy-staging --json
helmx workflows inspect wf_1a2b3c4d5e6f --json
helmx workflows run --rerun-from-run-id wf_1a2b3c4d5e6f --wait
helmx workflows steer wf_1a2b3c4d5e6f --text "只扫描 packages/plugins 目录即可"
helmx workflows run --resume-from-run-id wf_1a2b3c4d5e6f --wait
helmx workflows resume-failed --standalone
```

## 核心能力与工作机制

### 1. 模型工具（`subagent`、`SubagentWorkflow` 与动态 `workflow_steer`）

- **派工门槛（每回合投影到 `prompt.tools.guidelines`）**：`subagent` / `SubagentWorkflow` 与 `builtin:swarm` 共用「默认在当前回合直接完成」的同一套指引；只有用户明确要求委派或协作、独立子任务明显并行、需要独立上下文（盲审、避免撑爆本会话）才委派。需要隔离工作树 / 分支是工作区要求而非委派理由：当前会话应自己取得受管工作树（[`builtin:worktree`](worktree.md) 的 `worktree_attach_current`，可用时）而不是为了拿工作树派子代理；`isolation: 'worktree'` 只在已经决定委派时为子代理分配隔离树。
- **`subagent`（单子代理派生）**：
  - 支持 `agentType`（Profile ID 或插件外部运行时 `<namespace>:<kind>`，不得填 `tier/<id>` 或具体模型）、`model` / `effort`（支持 `tier/<id>` 或 `provider/model`）、`nodeId`（显式 `'local'` 切回 Hub 本机，远端节点需兼容 `cwd`，与 `resume` 互斥）、`cwd`、`fork`（从父会话上下文分叉，与 `resume` 互斥）、`isolation: 'worktree'`（经 `agent_spawn` 交 [`builtin:worktree`](worktree.md) 分配）、`schema`、`gate`（退出码非 0 判失败）、`attachments`（产物 ID 数组）、`maxSubagentDepth` 及 `resume`（凭 `runId`、`execution.conversationId` 或 `executionId` 续接已结束子代理；对仍运行中的子代理或工作流调用 `resume` 会被显式拒绝，仅在 `notifyParentOnSettle === true` 时如实说明将自动结算汇报，并按归属/运行时能力按需引导 `workflow_steer`）。
  - **并发相同调用防护（`InflightSubagentRegistry`）**：同一父会话、同一来源下若已存在语义完全相同的在途 `subagent` 调用或活跃后台子代理运行（`subagentCallSignature` 覆盖 `prompt`、`label`、`agentType`、`nodeId`、`cwd`、`isolation`、`fork`、`resume`、`model`、`effort`、`gate`、`maxSubagentDepth`、`schema`、`attachments`，排除 `callId`、`requestId`、`agentId` 与 `background`），第二次调用立即被拒绝（`duplicate_subagent_call`）。需要并行多份副本时，传入不同的 `label` 即可区分。
- **`SubagentWorkflow`（确定性 JS DSL 编排）**：
  - 每次必须且仅提供四选一互斥脚本来源：`script`（内联）、`scriptPath`（按会话节点与 `cwd` 经 EnvFabric 跨节点读取，远端离线报 `409 node_offline` 绝不回退本机磁盘）、`name`（已保存工作流）或 `skill`（`{ skillId, path }`，经宿主 Skill 端口按 `Profile.skills` 白名单、插件启停与 [技能来源优先级](../guides/profiles-skills-memory.md#2-技能来源优先级与目录继承)直接读取，Agent 无需复读脚本源码），或传 `resumeFromRunId` 续跑；可选 `label` 与 JSON `args`（按脚本 `meta.inputSchema` 校验），新启动支持 `dateRules`。从 `skill` 启动的 run 展示名优先取 `meta.name` 其次 `skillId/path`，并将源码快照落入 `RunDetail` 与 `skillSource` 元信息以完整支持断点续跑与重启恢复。在独立 Worker 线程与受限 `node:vm` 上下文内运行。
- **后台策略与汇报投递（`deliverAgentReport`）**：
  - 默认策略按**目标父会话归属**判定：`human` 会话缺省后台运行，完成后经 `ctx.host.deliverAgentReport` 自动把结果推回父会话。普通回合忙时默认插话，临时切模、来源消息和追加指导均不改变投递策略。若父会话在级联取消边界内则跳过，已删除则发 `notification`。`helmx` 自动化会话缺省同步等待，显式传 `background: true` 一律拒绝（`background_not_allowed`）。
  - **派工后按需结束回合，禁止阻塞等待**：策略单一来源集中在 `packages/plugins/src/dispatch-guidelines.ts`——每回合注入 `prompt.tools.guidelines` 的 `BACKGROUND_DELEGATION_GUIDELINE` 定义后台行为规则（可继续独立工作；当后续推进依赖后台结果时简告用户并结束回合，由宿主自动投递结果并唤醒空闲会话；禁止通过轮询或阻塞把当前回合挂住），后台 `running` 句柄附带的 `BACKGROUND_STARTED_INSTRUCTION` 仅简洁重申当前状态与下一步动作；工具/参数描述与运行中拒绝消息各自聚焦用途、约束与诚实的通知语义，不在多个位置重复拷贝长段机制说明。
  - 从会话消息启动的同步和后台子代理、工作流均持久化到现有运行账本。`runs`、`inspect` 和后台结果保留 `source`，包括发起会话 `conversationId`、初始请求 `requestId`、本次输入 `inputId` 和可确认的上游执行 `upstreamExecutionId`。同一会话续接时保留原始请求并关联上一运行。直接调用同步子代理同样登记运行编号，没有宿主消息时不推测消息归属。`rerunFromRunId` 使用新请求的来源，`resumeFromRunId` 保留续接关系。
  - 从当前会话消息调用 `workflow.run`，异步执行完成或失败时向本会话投递一次结果。指定 `wait: true` 时直接返回结果。后台汇报按运行 ID 去重。中止的运行、已被续跑接管的旧运行和已被其他运行接管的原生子会话不再补发旧结果，仍可通过 `inspect` 查看。其他请求的到来不会取消原运行的汇报。
  - 同一来源的重复调用会被拒绝。不同步骤、不同请求可以独立执行。有意并行执行相同规格的副本时使用不同 `label`。用 `runId` 定位结果或停止指定运行。子会话被后续运行复用后，旧运行不能再向它插话、切换模型或中止它。
- **`workflow_steer`（动态在途纠偏）**：
  - 用 `runId` 指定运行中的原生后台子代理，允许跨会话插话。消息记录调用会话和实际父会话。DSL 多节点工作流及外部执行不支持插话。
  - 目标必须属于运行的子树、归属 `helmx` 且未进入级联取消。`ctx.host.submitInputGuarded` 在提交时原子复核归属与 `expectedStateSeq`。`steered: true` 表示投递成功。
  - 父会话的追加要求沿用同一个 `runId`。原始 `source` 保持不变。结算时按子会话提交顺序核对回执，`guidance.inputId` 记录最后一条实际进入子会话的父会话输入。排队中、已撤回或没有回执的输入不会覆盖它。重启只对账，避免重复发送指令。
- **`workflow_switch_model`（运行中热切换 / 原地重启切模）**：
  - 通过 `switch_model` 动作的 `exposeAsTool` 开放给有权编排的会话（叶子/`helmx` 会话在 `before_turn` 自动剥离，并在 `helmx.planning-orchestration-tools` 声明）；
  - 支持对单个后台子代理或指定 `nodeId` 的工作流原生 `agent()` 节点切换 `model`（`provider/model` 或 `tier/<id>`）与 `effort`；默认 `restart: false` 走运行中热切（`appliedMode: 'live'`，不中断在途工具，下一次 LLM 请求生效；若节点存在待审批 `AskDoc`，原子拒报 `409 ask_pending`）；仅单子代理运行支持 `restart: true`（在**同一个 `runId` 下原地中止当前回合、换模型并重启新回合**，完整保留 worktree hold 且不发假中止汇报；多步 DSL 工作流传 `restart: true` 显式报 `400` 拒绝）。
  - 已结束的单个原生子代理可通过 `builtin:workflow.switch_model` 原地切换模型。省略 `restart` 和 `prompt`，确认返回 `appliedMode: 'idle'` 后再用 `subagent` 的 `resume` 传入最近的 `runId` 续接。切换本身不会启动任务。

### 2. 单层默认嵌套上限与三道防线（`maxSubagentDepth`）

受管子代理（含 `subagent`、编排引擎以及经 `helmx.conversation-depth` 上报 `depth = 1` 的 [`builtin:swarm`](swarm.md) 成员）默认嵌套上限为 **1 层**（主会话为第 0 层），即第一层子代理默认即为编排叶子，不能继续派生子代理、启动工作流或创建协同群：

- 非分叉子代理仅当插件配置 `maxSubagentDepth` 设为 `2..5` 或调用时显式传入 `maxSubagentDepth`（`2..5`，不能超过继承上限）才允许继续嵌套；
- `fork: true` 子代理即使在全局调高配置时，仍默认收口为当前深度叶子（持久化 `forked: true`，并在 `before_turn` 注入 `<forked_subagent_context>` 边界规则防止重复执行继承来的派工指令），仅在显式传入且不超上限的 `maxSubagentDepth` 时放开；
- **三道防线**：① `before_turn` 剥离叶子回合的全部派工工具（消费活跃 `helmx.dispatch-tools` 提供方，同步抑制 `<available_profiles>`）；② 工具/动作入口前置检查 `assertCanSpawn`（`403 subagent_depth_exceeded`）；③ `agent_spawn` 钩子（`priority: 300`）兜底拦截。人工会话级 `conversations fork` 不进登记表、不受限。DSL `workflow()` 脚本自身组合深度上限为 `2` 层（`MAX_WORKFLOW_NESTING_DEPTH = 2`），与子代理层级分别计数。

### 3. 恢复语义、非幂等保护与 `cleanup_worktree` 并发等待

```mermaid
sequenceDiagram
    participant Host as Hub 重启屏障
    participant WF as builtin:workflow 恢复
    participant WT as builtin:worktree 对账
    participant Tool as cleanup_worktree 与 resume
    Host->>WF: 1. prepareRecovery 标定计划并中止不可恢复子会话
    Host->>WF: 2. init 按 replayedFrom 合并前缀并重挂健康运行
    Host->>WF: 3. reconcile 放行 runtimeReadyGate 并等待遗留子会话空闲
    WF-->>WT: 4. 按 reconcileAfter 软序接棒
    WT->>WT: 5. reconcileStoppedNativeLeases 回收已停止崩溃租约 (跳过 liveLeaseTokens)
    Note over WT,Tool: resume/reattach 持有 withWorktreeLock 期间，cleanup_worktree 阻塞等待而非并发删除
```

- **非幂等步骤在恢复时不重跑**：
  - `action()` 预检后固定全限定 ID、契约、请求和目标，再写入 `action_started`。脚本只可收紧服务端的幂等声明，内建 `env.exec` 恒定非幂等。宿主通过 `onCommitted` 把脱敏回执写入 `action`，交付失败保留成功终态。
  - 运行完成后撤销目标读权，`inspect` 仍返回原状态，并以 `workflow_delivery_failed` 说明内容已隐藏。`wait` 对已完成运行返回同码的 403。恢复读权后可再次查看原结果。涉及资源回执的共享任务投影和历史摘要省略结果预览、步骤内容和日志。
  - `resumeFromRunId` 与重启恢复沿 `replayedFrom` 合并前缀。首次交付与重放在节点和脚本接收结果前复核原委托、运行读取权、资源目标与输出契约。撤写保读时可读取已完成步骤。交付受阻报 `workflow_delivery_failed`，任何缺少终态的调用都以 `workflow_action_uncertain` 阻断重发。详见[账本与恢复](../workflows/journaling-recovery.md)。
- **恢复期间 `cleanup_worktree` 会等待**：
  - 启动三阶段恢复中，`builtin:worktree` 声明 `reconcileAfter: ['builtin:workflow']`，等工作流引擎放行 `runtimeReadyGate` 并确认待清理遗留子会话收敛至空闲后，才执行 `reconcileStoppedNativeLeases()`（同时跳过内存 `liveLeaseTokens` 保护的在途挂起与重挂租约）；
  - 对于绑定了隔离工作树的运行，[`builtin:worktree`](worktree.md) 在 `resumeWithWorktree`、`reattachWithWorktree` 与 `cleanupWorktree` 三条路径上共享同一把按 `worktreeId` 加锁的 `withWorktreeLock`（固定顺序：先 `worktreeLock` 后 `repoLock`）。因此恢复验证或重挂持有锁期间，`cleanup_worktree` 会阻塞等待，不会一边恢复一边删除目录。

### 4. 触发器启动预设

Cron 与 Webhook 可以绑定已保存的快捷预设，按原生流程校验参数并独立启动。打开触发器详情可追溯对应的工作流运行。CLI 可用 `helmx workflows runs --trigger-kind cron --trigger-id <id>` 查询同一来源。通知策略与重新绑定方式见[触发器](triggers.md#3-直接运行工作流预设)。

### 5. 受管技能与前端界面

- **受管技能 `lead`** 与 `workflow` 一同注册和停用，分别受 Profile 技能白名单控制。`lead` 定义单执行者的协作分工，工具用法见 `workflow`。
- **技能中心**通过 `SKILL_CATALOG_SLOT` 和 `SKILL_BADGE_SLOT` 显示 `workflows/` 中的脚本数量和文件分组。停用工作流插件后，这些脚本仍可作为普通参考文件阅读。
- **受管技能 `workflow`**：服务启动通过 `ctx.host.skills.ensureSkill` 自举（含 `references/dsl.md` 与 `references/subagents.md`），停用本插件后即时消失；使用 `isolation: 'worktree'` 且 `worktree` 技能可用时指引按需加载 `worktree` 技能，不硬编码跨插件动作。委派门槛、后台默认与「盲审」指引单一来源在 `SKILL.md`，`subagents.md` 只保留选项级细节：盲审用独立上下文（不 `fork`）加只含最小证据的自包含简报（diff 或提交区间、带退出码的失败命令与裁剪输出、约束），`fork` 继承父会话框架与盲点、不算盲审；确定性约束（测试、类型、lint）走 `gate` 而非按规范类别加审查 Agent。
- **前端 5 个贡献面**：
  - 子代理汇报、工作流汇报和子代理收到的纠偏各占一条独立消息。单行显示类型和任务名或来源会话，失败和损坏也保持单行。点击打开详情，可查看和复制原文、阅读 Markdown 结果或错误诊断，并按可用资源打开来源会话、子会话、工作台、工作树或外部执行。
    - 汇报的 `meta.backgroundRunId` 标识实际运行，`meta.source` 和 `meta.guidance` 分别记录启动与追加输入的来源。消息端可以通过 `helmx.conversation-activity` 的 `lookup(parentId, runId, childId?)` 核对父会话、运行和可选的子会话，查询在途或已结算的状态与来源。
    - 汇报从 `meta.report` 读取结算快照。单子代理显示结算时记录的模型、有效思考强度和执行耗时。工作流显示节点总数和从创建到结算的耗时。缺失的事实留空，续跑和后续切模都不会改写已送达的汇报。模型收到的消息正文保持原样。
  - `subagent` 和 `SubagentWorkflow` 各占一条普通执行记录。异步派工获接纳后即显示成功，耗时只计算本次调用。后台执行的状态和耗时可在活动托盘、工作台和按需打开的详情中查看。详情保留子会话、工作台和工作树检视入口。`workflow_switch_model` 同样使用可折叠的普通工具行，展示模型、目标会话和生效方式。详情提供子会话和运行记录入口。
  - `slot` `active-tray`（`COMPOSER_DOCK_SLOT`）：仅在有在途或受阻任务时挂载，空闲返回 `null`；
  - 工作台的子代理与工作流节点和 Swarm 成员共用 `ExecutionTaskCard`。会话预览与展开详情各有独立入口。同一运行内多个步骤复用会话时，执行树优先将会话和后代挂在在途步骤下。已结算步骤保留记录的模型与结果，后续回合的审批和失败不改变历史结果。即使父步骤已结束，仍在执行的后代也会继续提供自己的状态和审批入口。
  - 详情里的 `worktree-actions` 和 `external-execution-inspect` 插槽提供 `onNavigate`。插槽按钮在自己的点击处理函数中先调用 `onNavigate?.()` 关闭详情，再打开目标。
  - `workbenchPanel` `tasks`：订阅按会话分片的 `runs`（单卡折叠仅渲染 `resultPreview`，展开结果才调 `inspect` 按需拉取并缓存完整 `result`），并通过 `WorktreeAction` 的 `worktree-actions` 插槽对接 [`builtin:changes`](changes.md)；面板头用 `<PaneToolbar>` 只承载真实数字与动作，面板名由右侧舞台标签承载；
  - `sidebarItem` + `screen` `library` + `command` + `helmx.search`：一级侧边栏「工作流库」独立快捷入口（`quickEntry: true`，`order: 21`，位于终端下方、不重复进入视图列表）附 `standaloneRunningCount` 与 `tone` 语义色状态指示灯（运行中 `accent` / 等待审批 `warn`）；全屏视图支持顶置「快捷预设」卡片面板（一键运行与 `confirmBeforeRun` 二次确认）、无必填参定义行尾一键运行、工作流定义/运行记录双视图、`meta.inputSchema` 表单、独立运行启动、单一互斥三弹窗（定义 / 预设 / `WorkflowRunDrawer` 实时观察、参数展示、全新重跑、断点重放与存为预设）；配套 `screenIds: ['library']` 上下文命令（`view-definitions`、`view-runs`）以及支持空态 `suggest`（快捷预设优先于定义）的 `helmx.search` 提供方。

## 动作、工具与 CLI 速查

### 模型工具

- `subagent`（`replay: 'safe'`）
- `SubagentWorkflow`（`replay: 'safe'`）
- `workflow_steer`（由 `steer` 动作 `exposeAsTool` 在存在运行中后台原生子代理时动态提供）
- `workflow_switch_model`（由 `switch_model` 动作 `exposeAsTool` 提供，叶子会话自动剥离）

### 公开动作与 CLI（均设 `exposeToPrompt: false`）

| 动作 ID | CLI 命令 | 说明 |
| :--- | :--- | :--- |
| `list` | `helmx workflows list` | 列出已保存定义（携带 `updatedAt` / `size` 与服务端投影的 `canRunWithoutArgs`：按与无参启动相同的「`{}` 补全 `default` 后校验」判定，未声明 `inputSchema` 恒 `true`、`metadataError` 条目恒 `false`，工作流库一键运行与全局搜索直跑只消费该字段；元数据非法条目保留并附 `metadataError`，`idempotent: true`） |
| `complete_workflows` | `helmx workflows complete-workflows` | 公开只读动作。按可选的 `query` 查询可引用的已保存工作流。 |
| `get` | `helmx workflows get <name>` | 读取完整定义源码与元数据（只读，`idempotent: true`） |
| `save` | `helmx workflows save [file]` | 保存脚本为跨会话资产（`script` / 跨节点 `scriptPath` / `skill: { skillId, path }` 三选一互斥；位置参数支持读本地文件，亦支持 `--script-path` / `--skill` / `--node-id` / `--cwd`；缺省名取 `meta.name`；默认拒覆盖，需 `--overwrite`；保存前语法预检） |
| `delete` | `helmx workflows delete <name>` | 删除已保存定义文件（不影响历史运行记录） |
| `preset_list` | `helmx workflows presets` | 列出服务端持久化的快捷预设，O(1) 聚合按 `presetId` 隔离的 `lastRun` 与实时健康状态（`idempotent: true`） |
| `preset_save` | `helmx workflows preset-save` | 新建或更新（`--overwrite`）快捷预设（自动生成稳定 ID 或显式 `--id`；`args` 保存时按 `meta.inputSchema` 连同 `default` 补全一起校验，但按原样持久化、不固化 `default`；可保存 `--date-rules` 和 `--notify`；支持 `--from-run-id` 从历史运行克隆靶点与未脱敏的实际参数，禁止持久化明文机密、`[REDACTED]` 或原型污染键） |
| `preset_delete` | `helmx workflows preset-delete <id>` | 删除快捷预设（不影响原工作流定义与历史运行记录） |
| `run` | `helmx workflows run [nameOrFile]` | 启动运行（`name` / `--reference <name>`（对话中审批启动）/ `script` / 跨节点 `scriptPath` / `skill` / `--preset <id>` / `--rerun-from-run-id <runId>` / `--resume-from-run-id <runId>` 互斥；`--preset` 继承预设靶点、通知策略与参数，`--notify` 可覆盖本次独立运行的通知策略，`--args` 作为本次输入按 `meta.inputSchema.properties` 合并（仅显式声明且自带 `properties` 的对象递归合并，数组 / 未声明键 / `null` 整体替换，合并后再统一补全 `default` 并校验；原型污染键与非 JSON 值带字段路径 `400` 拒绝），远端节点离线 0ms 报 `409 node_offline`；`--rerun-from-run-id` 发起全新重跑且拦截已脱敏参数 `409 redacted_args_cannot_replay`；默认无会话独立运行，支持 `--node-id` / `--cwd` / `--profile-id` 与 `--current` / `--conversation-id` 互斥、`--args-file <path\|->`、`--wait --result-only`） |
| `runs` | `helmx workflows runs` | 列出运行记录。支持按会话、独立运行、工作流定义、预设、状态和关键词筛选。用 `--limit <n>` 分页，后续请求可将 `nextCursor` 传给 `--before <cursor>`，或使用 `--offset <n>`。返回匹配总数 `total`。加 `--order display` 可按工作流库的审批、运行和结束时间顺序查看。 |
| `task_page` | `helmx workflows task-page` | 查询会话执行树的顶层任务。首页带活跃任务，后续用 `--before <cursor>` 查看更早的已结束任务。`--focus-run-id <id>` 可随首页返回目标运行所在任务。 |
| `child_links` | `helmx workflows child-links --pairs <json>` | 用 `--current` 或 `--conversation-id` 指定任务树。按输入顺序返回每个 `{ parentConversationId, parentToolCallId }` 的候选结果。`none` 表示零候选，`unique` 附子会话 ID，`multiple` 表示有歧义。 |
| `inspect` | `helmx workflows inspect <runId>` | 查询单个运行详情（节点状态、进度时间线与已脱敏 `args`/`argsRedacted`，`idempotent: true`） |
| `abort` | `helmx workflows abort <runId>` | 中止运行中的工作流或后台子代理 |
| `steer` | `helmx workflows steer <runId> --text "<指导>"` | 向运行中的后台原生子代理插话纠偏（CAS 守卫） |
| `switch_model` | `helmx workflows switch-model <runId> --model <ref> [--effort <level>] [--restart] [--node-id <id>]` | 在运行中或终态原地切换后台子代理或工作流节点的模型与思考强度（默认热切下次请求生效；单子代理支持 `--restart` 同 `runId` 原地重启） |
| `resume_failed` | `helmx workflows resume-failed [--conversation-id <id> \| --current \| --standalone \| --all]` | 批量续跑可恢复的 `failed` 工作流与后台单子代理；支持仅扫独立运行（`--standalone`），不可恢复项记入 `skipped` |
| `mark_read` | `helmx workflows mark-read [<runId> \| --all]` | 将单个或全部未读终态独立运行标为已读（`idempotent: true`；`WorkflowRunDrawer` 打开未读条目时自动调用并跨端同步清除） |

### 从会话选择执行目标和历史范围

- `run` 启动新运行、`save` 读取脚本时默认使用当前会话。传 `conversationId` 可选其他会话。传 `standalone: true` 或任一 `nodeId`、`cwd`、`profileId` 可独立执行，不能同时传 `conversationId`。例如 `run_action({ actionId: "builtin:workflow.run", input: { name: "report", standalone: true, nodeId: "build", cwd: "/srv/report", profileId: "ops" } })`。使用自带环境的预设时传 `standalone: true`。需要引用审批的启动必须绑定会话。
- `subagent`、`run_graph`、`task_page` 和 `child_links` 通过 `conversationId` 选父会话，省略时使用当前会话。跨会话操作的 `source.conversationId` 保留实际调用方。后台结果汇报给目标父会话。引用审批留在调用会话，审批卡标出目标会话和环境。脚本的插件动作沿用发起会话身份，`env.exec`、脚本读取和派工使用运行目标。
- `runs` 和 `resume_failed` 默认限当前会话。可显式选择 `conversationId`、`standalone: true` 或 `all: true`。无调用会话时，查询默认全局，批量恢复须明确范围。`resume_failed` 按创建时间恢复并返回逐项跳过原因。通过 `runId` 检视、中止、纠偏和切模可以跨会话。重跑与续跑沿用原会话归属。
- 受限主体按绑定会话校验。`restrictToCwd` 会阻止改用其他执行环境。派生深度、编组成员边界和 Plan 守卫继续生效。不能中止包含自身的运行或重启自身，不能自批。

### 相对日期规则

在「工作流库」打开启动或快捷预设弹窗，在「日期范围规则」里选择起止字段、日期范围和时区。表单会从手填参数中隐藏规则负责的日期字段。移除规则后可继续编辑手填日期。JSON 模式下，显式填写规则负责的日期会在服务端返回冲突错误。

用 `preset_save` 保存相对日期规则，用 `run` 或 `run_graph` 为单次新运行传入规则。CLI 使用 `--date-rules` 传 JSON 数组。下面的报表预设要求 `report` 在 `meta.inputSchema` 中声明 `startDate` 和 `endDate` 为日期字符串。字段路径与时区规则见 [DSL 指南](../workflows/dsl-guide.md#启动时解析相对日期)。

```bash
helmx workflows preset-save --id weekly-report --name '上周报表' --workflow-name report \
  --date-rules '[{"preset":"lastWeek","timezone":"Asia/Shanghai","start":"/startDate","end":"/endDate"}]'
helmx workflows run --preset weekly-report --wait
```

- 保存和健康检查使用同一套规则与参数校验。预设保存显式 `args` 和 `dateRules`，日期在每次新启动时计算。`fromRunId` 从历史运行克隆实际参数。
- 本次省略 `dateRules` 时继承预设规则。要手动覆盖一条继承规则，必须在本次 `args` 中同时给出两个端点。只给出一个端点会返回 `400 validation_error`。
- 本次提供 `dateRules` 时整组替换预设规则。传 `[]` 清空本次规则。本次 `args` 里若出现新规则的端点会返回 `400 validation_error`。新规则会覆盖预设在这些端点保存的固定值。
- 查看运行详情可读取实际 `args`。重跑、断点续跑和进程重启恢复复用该快照，跳过默认值补全。重跑或断点续跑时可显式提交替换参数，服务端按当前 Schema 补全和校验。

### 独立运行与懒载体会话模型

- **独立运行**时，纯 `action()` / `env.exec()` 脚本不创建会话，直接继承运行级 `nodeId` / `cwd`。
- **Single-flight 懒载体会话**：独立运行首次调用 `agent()` 时，并发合并（single-flight）懒创建至多 1 个 `ownedBy: 'helmx'` 根载体会话（`carrierConversationId`，标记 `['workflow', 'workflow:standalone', ...]` 并透传 `profileId`/`nodeId`/`cwd`）供子代理父链与 worktree 审计锚定。未指定项目时，根会话及其子会话归入个人空间。运行期间不会向人类对话静默投递汇报。

## 配置、数据边界与停用语义

### 插件配置

| 配置项 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `maxConcurrentAgents` | `number` | 按 CPU 并行度计算（`2..32`） | 单次工作流中子代理与动作共用的并发数（整数 `1..128`），各次运行独立计数 |
| `maxSubagentDepth` | `number` | `1` | 受管子代理嵌套深度上限（整数 `1..5`；主会话为 0，只影响新派生任务树） |
| `autoRecoverOnRestart` | `boolean` | `true` | 重启后自动挂起并原位恢复在途任务；设为 `false` 或 `HELMX_AUTO_RECOVER=0` 时关停中止任务并标失败 |

### 存储、投影与能力提供

- **私有 KV 与详情文件**：`ctx.kv('runs')` 按 `runId` 存储紧凑 `RunHeader`（含可选 `presetId`/`presetName`；接管关系 `resumedByRunId` 由单键 `replayedFrom` 内存派生），`ctx.kv('presets')` 存储跨端同步的快捷预设 `WorkflowPreset`，完整详情原子写至 `<ctx.dataDir>/runs/<runId>.detail.json`（`128` 项 LRU 缓存，含已脱敏 `args` 与 `argsRedacted` 标记），JSONL 账本平铺位于 `<ctx.dataDir>/runs/<runId>.jsonl`；`ctx.kv('depth')` 按会话 ID 持久化子代理深度事实；工作流定义文件保存在 `<ctx.dataDir>/workflows/<name>.js`。
- `ConversationActivityCapability.activityDocs` 声明公开的会话级瞬态文档 `run-activity`。绑定会话的运行进入或离开在途集合、首次关联某个子会话时，`rev` 递增。订阅方收到变化后用 `active()` 读取运行与子会话。重复关联、进度更新和独立运行不触发这个信号。工作流可独立于协作插件启停。
- **公共瞬态投影（`durable: false`）**：`runs`（`ctx.sessionDoc`，单会话分片保留全部 `running` + 最新终态最多 `100` 条，`MAX_PROJECTED_RUNS_PER_CONVERSATION = 100`，绝不含独立运行）、`run-badges`（`ctx.doc`，仅计会话绑定的一级 run）与 `runs-signal`（`ctx.doc`，含 `{ rev, runningCount, standaloneRunningCount, tone, updatedAt, activityItems }`：`tone` 驱动入口语义色；`activityItems` 通过 `library` 屏 `ScreenSpec.activity` 仅投影在途与未读终态独立运行至桌面命令面板与移动端切换器的「活动」列表，`quietNotify: false` 避免与 `standalone-notify` 重复弹系统通知）；启动时从 `ctx.kv('runs')` 重建（历史已终态运行不标未读），停用不落盘。
- **进程内事件与能力提供**：发布 `workflow.updated` 与 `workflow.settled`（`broadcast: false`）；向宿主提供 `helmx.dispatch-tools`（`['subagent', 'SubagentWorkflow']`）、`helmx.planning-orchestration-tools`（含 `workflow_steer`）与 `helmx.search`。

### 停用与失败语义

- **停用硬阻断**：有任务处于 `running` 状态时停用报 `409 plugin_has_live_tasks`，`--force` 不可绕过；停用时先停止发布 `runs` / `run-badges`，再按 `isClosing && effectiveAutoRecover` 执行 `suspend()`（写 `phase: 'suspended'` 并保持租约）或 `close()`（中止收敛为 `aborted`）并刷新 KV。
- **失败保护**：连续崩溃超过 `MAX_CRASH_RECOVERIES = 3` 触发 `crash_recovery_limit` 熔断；索引结构损坏报 `workflow_index_corrupt`；父会话中止当前回合不连坐取消已进入后台的子代理与工作流（同步调用随 `context.signal` 中止；子代理子会话自身中止经 `turn_settled` 取消承载它的单子代理运行及其后代，显式 `workflow.abort` 与删除会话仍级联取消子树运行，中止子会话前均经 `abortConversationGuarded` 复核归属）；停用本插件不影响独立的 [`builtin:worktree`](worktree.md) 继续工作。

## 源码与测试入口 + 相关文档

| 内容 | 位置 |
| :--- | :--- |
| 插件入口与服务组装 | [`packages/plugins/src/workflow.ts`](../../packages/plugins/src/workflow.ts) |
| 受管技能与参考手册 | [`packages/plugins/src/workflow/skill/SKILL.md`](../../packages/plugins/src/workflow/skill/SKILL.md)、`references/{dsl.md,subagents.md}`、[主导执行](../../packages/plugins/src/workflow/assets/lead/SKILL.md) |
| DSL 运行时、账本、重放与边界校验 | `packages/plugins/src/workflow/dsl/`（`types.ts`、`meta.ts`、`boundary.ts`、`journal.ts`、`worker-source.ts`、`runtime.ts`、`action-execute.ts`、`agent-execute.ts`、`agent-replay.ts`） |
| Run 协调、仓储、恢复、可恢复性判定与工作流库 | `packages/plugins/src/workflow/runs/`（`run-repository.ts`、`run-coordinator.ts`、`recovery.ts`、`resumability.ts`、`action-bridge.ts`、`spawn-bridge.ts`、`cancellation.ts`、`dsl-driver.ts`、`subagent-driver.ts`、`library-store.ts`） |
| 适配器与投影 | `packages/plugins/src/workflow/`（`config.ts`、`depth.ts`、`background.ts`、`steer.ts`、`subagent-dedup.ts`、`projection.ts`、`hooks.ts`、`tools.ts`、`actions.ts`、`ui.ts`） |
| 前端 UI 模块 | `packages/plugins/src/workflow/client/` |
| 主要测试 | `packages/plugins/test/workflow*.test.ts`（含 `workflow.test.ts`、`workflow-service-core.test.ts`、`workflow-steer.test.ts`、`workflow-scope-replay.test.ts`、`workflow-resume-replay.test.ts`、`workflow-abort-cascade.integration.test.ts`、`workflow-shutdown.integration.test.ts`、`workflow-recovery-{native-subagent,dsl-sync,resume-failed}.integration.test.ts`（原 `workflow-seamless-recovery` 按 T1 / T2-T3 / T5 拆分，共享夹具 `test/helpers/workflow-recovery-harness.ts`）、`subagent-workflow-tools.test.ts`、`subagent-depth.test.ts`）、[`packages/plugins/test/background-restart.integration.test.ts`](../../packages/plugins/test/background-restart.integration.test.ts)、[`packages/hub/test/workflow-goal.integration.test.ts`](../../packages/hub/test/workflow-goal.integration.test.ts) |

相关文档：
- [第一个工作流](../getting-started/first-workflow.md)
- [原生 JavaScript 编排 DSL 手册](../workflows/dsl-guide.md)
- [Git Worktree 与代码门禁](../workflows/worktree-and-gate.md)
- [状态流水与故障恢复](../workflows/journaling-recovery.md)
- [受管工作树插件（`builtin:worktree`）](worktree.md)
- [Swarm 对等协同插件（`builtin:swarm`）](swarm.md)
