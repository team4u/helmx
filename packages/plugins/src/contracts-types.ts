/**
 * Browser-safe pure DTO types shared by builtin:workflow client UI surfaces and
 * `contracts.ts` (imports ONLY `@helmx/protocol/browser`, keeping client typechecks free
 * of server-only SDK/TypeBox declarations).
 */
import type { AgentGateResult, ScreenActivityItem, SidebarBadgeTone } from '@helmx/protocol/browser'
import type { WorkflowDateRule } from './workflow/date-rule-contract.js'
export { WORKFLOW_DATE_RULE_PRESETS, type WorkflowDateRule } from './workflow/date-rule-contract.js'
export * from './git-diff/git-diff-types.js'

export const CHANGES_PLUGIN_ID = 'builtin:changes' as const
export const CHANGES_SCREEN_ID = 'inspector' as const
export const CHANGES_PANEL_ID = 'changes' as const

export const WORKFLOW_NOTIFY_POLICIES = ['always', 'auto', 'never'] as const
export type WorkflowNotifyPolicy = typeof WORKFLOW_NOTIFY_POLICIES[number]

export interface WorkflowTrigger {
  kind: 'cron' | 'webhook'
  id: string
  rev: string
  deliveryId: string
}

export type WorkflowRunStatus = 'running' | 'completed' | 'failed' | 'aborted'

export type WorkflowRuntimeKind = 'workflow' | 'node'

export type WorkflowNodeStatus = 'pending' | 'running' | 'done' | 'failed' | 'aborted'

/** Reference to a companion workflow script inside a Skill bundle (e.g. `{ skillId: 'code-review', path: 'workflows/review.js' }`). */
export interface WorkflowSkillRef {
  skillId: string
  path: string
}

export const WORKFLOW_NON_RESUMABLE_CODES = [
  'workflow_action_uncertain',
  'journal_read_failed',
  'missing_script_source',
  'missing_subagent_spec',
  'missing_execution_handle',
  'validation_error',
  'syntax_error',
  'crash_recovery_limit',
] as const

export type WorkflowNonResumableCode = (typeof WORKFLOW_NON_RESUMABLE_CODES)[number]

const VALID_NON_RESUMABLE_CODES: ReadonlySet<string> = new Set(WORKFLOW_NON_RESUMABLE_CODES)

export function isWorkflowNonResumableCode(value: unknown): value is WorkflowNonResumableCode {
  return typeof value === 'string' && VALID_NON_RESUMABLE_CODES.has(value)
}

/** 受管 worktree 描述（execution meta 业务形状）。 */
export type WorktreeExecutionDescriptor = {
  /** worktree 绝对路径。 */
  path: string
  branch: string
  /** Helmx 受管登记 ID；供 cleanup_worktree 精确定位。 */
  id?: string
  repoRoot?: string
  baseCommit?: string
  /** 创建 Worktree 时源目录检出的本地分支名（detached HEAD 时缺省）。 */
  baseBranch?: string
  /** 源目录本身是受管 Worktree 时记录其 worktreeId（多级派生父子关系）。 */
  parentWorktreeId?: string
  dirtySource?: boolean
}

/** DAG 单节点状态（agent / action / gate / script 等统一形状）。 */
export interface WorkflowNodeState {
  id: string
  /** 节点类型：'agent' | 'action' | 'gate' | 'script' 等。 */
  kind: string
  status: WorkflowNodeStatus
  /** 直接复用成功账本结果，未新建执行上下文。HTTP、CLI 与事件使用同一字段。 */
  cached?: boolean
  /** agent 节点的执行 Profile ID。 */
  agentType?: string
  /** 展示名（脚本 label / 派生描述）。 */
  label?: string
  /** 实际执行节点。 */
  nodeId?: string
  /** agent 节点实际执行的会话 ID。 */
  conversationId?: number
  /** 外部运行时执行标识（保留供第三方扩展使用）。 */
  executionId?: string
  /** 实际生效工作目录。 */
  effectiveCwd?: string
  /** isolation: 'worktree' 分配的隔离工作树（见 WorktreeExecutionDescriptor）。 */
  worktree?: WorktreeExecutionDescriptor
  phaseIndex?: number
  phaseTitle?: string
  /** agent 节点的原始提示词（审计/重放展示用）。 */
  prompt?: string
  /** 结构化输出 JSON Schema。 */
  schema?: Record<string, unknown>
  /** 脚本声明的 gate 验收命令原文。 */
  gateCommand?: string
  /** gate 执行结果（已在执行环境内恰好一次执行）。 */
  gate?: AgentGateResult
  /** 节点实际或请求的模型标识。 */
  model?: string
  /** 节点实际生效的思考等级（内核钳制后的真实值；无推理或 'off' 时省略）。 */
  thinkingLevel?: string
  /** 节点执行尝试次数（重试时 > 1）。 */
  attempt?: number
  tokens?: number
  durationMs?: number
  startedAt?: number
  settledAt?: number
  /** 节点实时流式日志尾部（目标节点脚本运行期持续更新，经 SecretStash 脱敏、有界截断）。 */
  streamOutput?: string
  /** 结构化输出（Schema 校验通过后）。 */
  output?: unknown
  /** 投影/头信息瘦身时保留的单行脱敏输出摘要（≤160 字符）。 */
  outputPreview?: string
  error?: string
}

/**
 * 观察用进度行（inspect / Web 检查器渲染）。
 * agent 与 action 节点的权威状态在 `WorkflowRunSummary.nodes`；
 * 这里只保留 phase 声明与脚本 log 两类时间线事件。
 */
export type WorkflowProgressEntry =
  | { at: number; kind: 'phase'; index: number; title: string }
  | { at: number; kind: 'log'; message: string }

export const WORKFLOW_RUNS_SIGNAL_DOC = 'runs-signal' as const

export interface WorkflowRunsSignalDocState {
  rev: number
  runningCount: number
  standaloneRunningCount: number
  /**
   * 工作流库入口语义色（宿主 `SidebarBadgeTone` 子集，由 `sidebar.item` badge 的 `toneField` 读取）：
   * 有独立运行等待审批为 `warn`，否则有独立运行在途为 `accent`，否则静息 `neutral`。
   * 入口必须显式声明语义色——宿主对无语义色的计数徽标缺省按 `warn`（需处理）解释。
   */
  tone: Extract<SidebarBadgeTone, 'accent' | 'warn' | 'neutral'>
  /** Active / awaiting-approval / unread-settled standalone runs projected for Global Activity Overview. */
  activityItems: ScreenActivityItem[]
  updatedAt: number
}

/** Only a real turn supplies message IDs. A standalone workflow can still own nested actions. */
export type ExecutionSource = {
  conversationId: number
  requestId: string
  inputId: string
  upstreamExecutionId?: string
} | {
  conversationId?: number
  requestId?: never
  inputId?: never
  upstreamExecutionId: string
}

/** builtin:workflow 的 run/runs/inspect 动作与会话投影使用的运行摘要。 */
export interface WorkflowRunSummary {
  source?: ExecutionSource
  /** Last parent correction placed in the child. Its proven input revision only routes review. */
  guidance?: { inputId: string; revision?: number }
  workId?: string
  revision?: number
  id: string
  name: string
  /** 关联父会话 ID；独立运行（standalone）时缺省。 */
  conversationId?: number
  /** 独立运行首次调用 agent() 时惰性创建的 helmx 载体会话 ID（仅用于后端挂载与 UI 子树查看）。 */
  carrierConversationId?: number
  /** 独立运行目标节点 ID（关联会话运行时不设）。 */
  nodeId?: string
  /** 独立运行目标工作目录（关联会话运行时不设）。 */
  cwd?: string
  /** 独立运行目标 Profile ID（关联会话运行时不设）。 */
  profileId?: string
  /** run 种类：DSL 编排工作流（缺省/'workflow'）或后台单子代理（'subagent'）。 */
  kind?: 'workflow' | 'subagent'
  /** 脚本执行运行时：'workflow'（Hub 确定性编排，缺省）或 'node'（目标节点原生流式脚本）。 */
  runtime?: WorkflowRuntimeKind
  /** 目标节点脚本实时流式输出尾部（经 SecretStash 脱敏、有界保留，供 inspect 与抽屉实时滚动展示）。 */
  liveOutput?: string
  /** 触发本次 run 的已保存工作流名（按保存定义重跑的稳定入口；内联脚本无此字段）。 */
  savedName?: string
  /** 触发本次 run 的快捷预设 ID（经 preset 启动或从预设运行重跑时保留）。 */
  presetId?: string
  /** 触发本次 run 的快捷预设展示名快照。 */
  presetName?: string
  /** 由自动触发能力记录的运行来源。 */
  trigger?: WorkflowTrigger
  /** 独立运行启动时确定的通知策略。 */
  notify?: WorkflowNotifyPolicy
  /** 触发本次 run 的技能包伴生脚本来源（从 `skill: { skillId, path }` 启动时保留）。 */
  skillSource?: WorkflowSkillRef
  /** 经 inspect 返回的已脱敏运行参数（列表投影与高频 sessionDoc 不携带）。 */
  args?: unknown
  /** 运行参数落盘时是否触发过 SecretStash 脱敏（true 时禁止直接用于自动重跑或免填克隆预设）。 */
  argsRedacted?: boolean
  /** 脚本 meta.description 描述。 */
  description?: string
  /** 脚本 meta.phases 声明的阶段蓝图。 */
  phases?: Array<{ title: string; detail?: string; model?: string }>
  /**
   * 触发本次 run 的父会话 SubagentWorkflow 工具调用 ID（内核受信注入，
   * 非用户可写字段；HTTP/CLI 仅输出透传）。前端据此精确关联运行卡。
   */
  parentToolCallId?: string
  status: WorkflowRunStatus
  createdAt: number
  updatedAt: number
  /** 首次进入终态（completed / failed / aborted）的时间戳（epoch ms）；后续 notifiedAt / resumedByRunId 写回不覆盖，用于防耗时漂移。 */
  settledAt?: number
  result?: unknown
  error?: string
  /** 结构化错误码（如 validation_error / workflow_action_uncertain / crash_recovery_limit 等；取代错误文本子串猜测）。 */
  errorCode?: string
  /** 引擎权威判定的可续跑标记（仅 status='failed' | 'aborted' 且账本/规格完整可恢复且未被活跃接管时为 true）。 */
  resumable?: boolean
  /** 不可续跑原因的结构化代码（仅 status='failed' | 'aborted' 且 resumable=false 且未被接管时提供，供 UI 本地化展示）。 */
  nonResumableCode?: WorkflowNonResumableCode
  /** 投影分片瘦身：runs 会话分片剥离大体积原始 result 时保留的单行截断预览与存在标记（完整 result 经 inspect 动作按需读取）。 */
  resultPreview?: string
  hasResult?: boolean
  nodes?: WorkflowNodeState[]
  /** 观察用时间线（phase / log）；跨重启从 summary 旁文件恢复。 */
  progress?: WorkflowProgressEntry[]
  /** 从 journal 前缀重放恢复的 run 携带的源 run ID。 */
  replayedFrom?: string
  /** 已被新续跑 run 接管的源记录标识，供前端隐藏重复恢复入口。 */
  resumedByRunId?: string
  /**
   * 账本记账失败的诊断明细（agent 行写失败；恢复重放的损行计数）。
   * 只读诊断面：只影响下次 resume 的重放优化，不影响本次 run 结果；
   * HTTP/CLI/Web 仅透传展示，不据其做任何重放决策。
   */
  journalIoErrors?: string[]
}

/** 快捷预设健康状态（显式反映关联定义缺失、元数据异常或 schema 变更导致的参数失效）。 */
export type WorkflowPresetHealthStatus = 'ok' | 'missing_workflow' | 'metadata_error' | 'invalid_args'

export interface WorkflowPresetHealth {
  status: WorkflowPresetHealthStatus
  message?: string
}

/** 预设最近一次按 presetId 严格隔离的运行摘要（由后端内存索引 O(1) 投影）。 */
export interface WorkflowPresetLastRun {
  id: string
  status: WorkflowRunStatus
  createdAt: number
  updatedAt: number
  settledAt?: number
  resultPreview?: string
  error?: string
}

/** 服务端持久化的工作流运行预设（存在 `ctx.kv('presets')`，桌面与手机双端同步）。 */
export interface WorkflowPreset {
  id: string
  name: string
  description?: string
  workflowName: string
  nodeId?: string
  cwd?: string
  profileId?: string
  args?: Record<string, unknown>
  dateRules?: WorkflowDateRule[]
  notify?: WorkflowNotifyPolicy
  confirmBeforeRun?: boolean
  pinned?: boolean
  createdAt: number
  updatedAt: number
}

/** 预设列表/保存接口返回的完整视图（含 O(1) 聚合的 health 与 lastRun）。 */
export interface WorkflowPresetView extends WorkflowPreset {
  health: WorkflowPresetHealth
  lastRun?: WorkflowPresetLastRun
}

export interface ConversationExecution {
  source?: ExecutionSource
  workId?: string
  revision?: number
  childConversationIds?: number[]
  kind: 'workflow' | 'subagent' | 'swarm'
  id: string
  title: string
  status: 'running' | 'idle'
  target?: string
}
