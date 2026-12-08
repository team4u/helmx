/**
 * 内置插件间共享编排契约（非 protocol 核心）。
 *
 * 本模块是编排业务形状的唯一权威定义，消费方为 builtin:workflow（引擎 /
 * 隔离层 / steer / 客户端投影）与 builtin:worktree。内核 envelope（@helmx/protocol）只保留通用字段与
 * 命名空间 meta（JSON-safe），不理解以下任何业务结构：
 * - workflow 运行 / 节点 / 进度 / 保存定义与文档形状（迁自 protocol workflow.ts）；
 * - 受管 worktree 清理契约（迁自 protocol worktree.ts）；
 * - AgentSpawnRequest.meta / AgentExecutionInfo.meta 的 'builtin:workflow' 与
 *   'builtin:worktree' 命名空间业务形状（runId / 派生深度上限 / worktree 描述）及其边界校验。
 *
 * 纪律：本模块只做形状定义、边界校验（复用 @helmx/protocol 的 Schema 校验基础设施）与
 * 跨插件能力契约的纯投影 helper，不携带运行时服务；业务值在消费方边界用这里的
 * schema 显式验证，非法输入显式拒绝、诊断不退化。protocol 不再出口这些类型。
 */
import {
  DISPATCH_TOOLS_CAPABILITY_ID,
  HelmxError,
  SCHEMA_PRIMITIVES,
  isAbsoluteAgentPath,
  parseOrThrow,
  s,
  sanitizeAgentNamespacedMeta,
  type AgentExecutionInfo,
  type AgentNamespacedMeta,
  type ConversationStatus,
  type HelmxPluginContext,
  type Infer,
  type JsonSafeObject,
  type JsonSafeValue,
  type JsonSchema,
  type LocalizedText,
  type TurnOutcome,
} from '@helmx/protocol'
import type {
  GitDiffCommitEntry,
  GitDiffFileEntry,
  GitDiffSummary,
  WorkflowPresetView,
  WorkflowRunSummary,
  WorkflowSkillRef,
  WorktreeDiffScope,
  WorktreeExecutionDescriptor,
} from './contracts-types.js'

export * from './git-diff/git-diff-types.js'
import type { WorkflowRuntimeKind } from './contracts-types.js'
export {
  CHANGES_PANEL_ID,
  CHANGES_PLUGIN_ID,
  CHANGES_SCREEN_ID,
  WORKFLOW_NON_RESUMABLE_CODES,
  WORKFLOW_RUNS_SIGNAL_DOC,
  isWorkflowNonResumableCode,
  type WorkflowNodeState,
  type WorkflowNodeStatus,
  type WorkflowNonResumableCode,
  type WorkflowPreset,
  type WorkflowPresetHealth,
  type WorkflowPresetHealthStatus,
  type WorkflowPresetLastRun,
  type WorkflowPresetView,
  type WorkflowProgressEntry,
  type WorkflowRunStatus,
  type WorkflowRunSummary,
  type WorkflowRunsSignalDocState,
  type WorkflowRuntimeKind,
  type WorkflowSkillRef,
  type WorktreeExecutionDescriptor,
} from './contracts-types.js'

// ---------------------------------------------------------------------------
// workflow 运行 / 定义 / 投影契约（迁自 @helmx/protocol workflow.ts）
// ---------------------------------------------------------------------------

/** builtin:workflow/list 动作返回的已保存工作流摘要。 */
export interface SavedWorkflowSummary {
  name: string
  path?: string
  /** 定义文件最后修改时间（epoch ms；真实 fs stat，非缓存副本）。 */
  updatedAt: number
  /** 定义文件字节数（真实 fs stat）。 */
  size: number
  /** 元数据校验失败时保留目录条目，并显式返回诊断。 */
  metadataError?: string
  description?: string
  runtime?: WorkflowRuntimeKind
  whenToUse?: string
  phases?: Array<{ title: string; detail?: string; model?: string }>
  inputSchema?: JsonSchema
}

/** builtin:workflow/get 动作返回的完整定义（只读源码 + 元数据 + 文件事实）。 */
export interface SavedWorkflowDetail extends SavedWorkflowSummary {
  /** 完整脚本源码：仅供只读展示与 AI 读取；Web 端不提供编辑能力。 */
  script: string
}

/** builtin:workflow/save 动作入参（script / scriptPath / skill 三选一互斥）。 */
export interface WorkflowSaveRequest {
  /** 完整脚本源码（与 scriptPath、skill 三选一互斥）。 */
  script?: string
  /** 脚本文件路径（与 script、skill 三选一互斥；会话内按会话 nodeId+cwd 跨节点解析，独立调用支持 nodeId/cwd）。 */
  scriptPath?: string
  /** 技能包伴生脚本来源（与 script、scriptPath 三选一互斥）。 */
  skill?: WorkflowSkillRef
  /** 保存名称；缺省用 meta.name，与 meta.name 不一致时显式拒绝。 */
  name?: string
  /** 覆盖同名定义（默认拒绝，显式 true 才覆盖）。 */
  overwrite?: boolean
  /** 独立调用读取 scriptPath 或节点技能时的目标节点 ID（缺省 'local'；会话上下文禁止指定）。 */
  nodeId?: string
  /** 独立调用读取相对 scriptPath 或工作区技能时的工作目录（绝对路径；会话上下文禁止指定）。 */
  cwd?: string
}

/** builtin:workflow/save 动作结果（保存后按真实 fs 重新构建的摘要）。 */
export interface WorkflowSaveResult {
  /** true 新建；false 显式 overwrite 覆盖了既有定义。 */
  created: boolean
  workflow: SavedWorkflowSummary
}

/** builtin:workflow/delete 动作结果（只删除定义文件，历史 run 记录不受影响）。 */
export interface WorkflowDeleteResult {
  deleted: true
  name: string
  path: string
}

/** 工作流引擎运行请求（经 builtin:workflow 动作或内核编排调用）。 */
export interface WorkflowRunRequest {
  /** 已保存工作流的名称。name、script、scriptPath、skill、preset、rerunFromRunId 与 resumeFromRunId 互斥。 */
  name?: string
  script?: string
  scriptPath?: string
  skill?: WorkflowSkillRef
  /** 已保存快捷预设 ID（自动加载关联工作流、靶点与预填参数，并盖章 presetId）。 */
  preset?: string
  /** 基于历史 DSL 运行发起全新重跑（复制源脚本/定义、靶点与未脱敏参数，不复用旧账本）。 */
  rerunFromRunId?: string
  /** 可选展示名（显式覆盖脚本 meta.name / preset.name / scriptPath 基名）。 */
  label?: string
  /** 原样传给脚本 args，不限于对象（配合 preset 使用时与预设对象参数浅合并覆盖）。 */
  args?: unknown
  resumeFromRunId?: string
  /** 目标会话；省略时作为无会话独立运行（standalone），与 nodeId/cwd/profileId 互斥。 */
  conversationId?: number
  /** 独立运行目标计算节点 ID（缺省为 'local'）。 */
  nodeId?: string
  /** 独立运行目标工作目录（绝对路径）。 */
  cwd?: string
  /** 独立运行目标 Profile ID。 */
  profileId?: string
}

/** builtin:workflow/preset_save 动作入参。 */
export interface WorkflowPresetSaveRequest {
  id?: string
  name: string
  description?: string
  workflowName?: string
  nodeId?: string
  cwd?: string
  profileId?: string
  args?: Record<string, unknown>
  confirmBeforeRun?: boolean
  pinned?: boolean
  overwrite?: boolean
  /** 可选：从指定历史独立运行克隆 workflowName / nodeId / cwd / profileId / args（拦截已脱敏参数）。 */
  fromRunId?: string
}

export interface WorkflowPresetSaveResult {
  created: boolean
  preset: WorkflowPresetView
}

export interface WorkflowPresetDeleteResult {
  deleted: true
  id: string
}

/**
 * 受管子代理（含 subagent、工作流节点与 Swarm 成员）默认派生深度上限：主会话为第 0 层，
 * 主会话直接派生的第 1 层默认即为编排叶子（不可再派生子代理或工作流）。
 * 派生请求（spawn meta 的 'builtin:workflow' 命名空间 maxSubagentDepth）与
 * `builtin:workflow` 插件配置可显式授予更深（1..HARD_MAX_SUBAGENT_DEPTH）。
 */
export const DEFAULT_MAX_SUBAGENT_DEPTH = 1 as const

/**
 * 派生深度绝对上限：插件配置与 spawn meta maxSubagentDepth 的共同
 * 校验边界（越界显式拒绝，防失控递归派生）。
 */
export const HARD_MAX_SUBAGENT_DEPTH = 5 as const

/**
 * 跨插件会话深度能力契约（由 builtin:swarm 等派生子会话的插件提供，builtin:workflow 统一消费）：
 * 查询指定会话是否为受管派生会话及其当前深度（非受管返回 undefined）。
 */
export const CONVERSATION_DEPTH_CAPABILITY_ID = 'helmx.conversation-depth' as const

export interface ConversationDepthFact {
  /** 会话当前派生深度（主会话为 0，直接派生子成员为 1）。 */
  depth: number
  /** 可选：强制收口为当前深度叶子（如 forkFrom 分叉成员，即使全局上限更高也不继续派发）。 */
  leaf?: boolean
}

export interface ConversationDepthCapability {
  depthOf(conversationId: number): ConversationDepthFact | undefined
}

/**
 * 跨插件会话派工前置守卫契约（由 builtin:swarm 等管理会话独占编排模式的插件提供，builtin:workflow 统一消费）：
 * 在 `subagent` / `SubagentWorkflow` / `builtin:workflow.run` / `resume_failed` 入口同步校验，
 * 不允许继续派工时直接抛错拒绝（避免产生孤儿 Run 或绕过 `onAgentSpawn`）。
 */
export const CONVERSATION_SPAWN_GUARD_CAPABILITY_ID = 'helmx.conversation-spawn-guard' as const

export interface ConversationSpawnGuardCapability {
  assertCanSpawn(conversationId: number): void
}

/** 内置编排插件 ID、托管技能 ID 与公共运行态文档名。 */
export const WORKFLOW_PLUGIN_ID = 'builtin:workflow' as const
export const WORKFLOW_SKILL_ID = 'workflow' as const
export const WORKFLOW_RUNS_DOC = 'runs' as const

/** 全局紧凑角标文档名（仅每会话 count/tone/footerText，不含完整 run 摘要）。 */
export const WORKFLOW_RUN_BADGES_DOC = 'run-badges' as const

interface WorkflowConversationBadgeSummary {
  count: number
  tone?: 'warn' | 'accent' | 'neutral'
  footerText?: LocalizedText
}

/** `builtin:workflow` 会话级文档 `runs` 的分片快照（当前会话及后代的 run，保留直接归属）。 */
export interface WorkflowRunSessionDocState {
  runs: WorkflowRunSummary[]
}

/** `builtin:workflow` 全局紧凑角标文档 `run-badges` 的结构化快照。 */
export interface WorkflowRunBadgesDocState {
  byConversation: Record<string, WorkflowConversationBadgeSummary>
}

// ---------------------------------------------------------------------------
// spawn / execution meta 的 'builtin:workflow' / 'builtin:worktree' 命名空间业务形状与边界校验
// ---------------------------------------------------------------------------

/**
 * 编排命名空间键：AgentSpawnRequest.meta 中归 builtin:workflow 所有的业务槽（runId / 派生深度上限）。
 */
export const WORKFLOW_META_NAMESPACE = WORKFLOW_PLUGIN_ID

/**
 * 受管工作树命名空间键：AgentExecutionInfo.meta 中归 builtin:worktree 所有的
 * worktree 业务槽（隔离描述）。
 */
export const WORKTREE_PLUGIN_ID = 'builtin:worktree' as const
export const WORKTREE_META_NAMESPACE = WORKTREE_PLUGIN_ID
export const SWARM_PLUGIN_ID = 'builtin:swarm' as const

const workflowSpawnMetaSchema = s.object({
  runId: s.optional(SCHEMA_PRIMITIVES.nonEmptyString),
  maxSubagentDepth: s.optional(s.integer({ minimum: 1, maximum: HARD_MAX_SUBAGENT_DEPTH })),
})

/** spawn meta 业务形状（meta['builtin:workflow']；派生请求侧）。 */
type WorkflowSpawnMeta = Infer<typeof workflowSpawnMetaSchema>

const worktreeDescriptorSchema = s.object({
  path: SCHEMA_PRIMITIVES.nonEmptyString,
  branch: SCHEMA_PRIMITIVES.nonEmptyString,
  id: s.optional(SCHEMA_PRIMITIVES.nonEmptyString),
  repoRoot: s.optional(SCHEMA_PRIMITIVES.nonEmptyString),
  baseCommit: s.optional(SCHEMA_PRIMITIVES.nonEmptyString),
  baseBranch: s.optional(SCHEMA_PRIMITIVES.nonEmptyString),
  parentWorktreeId: s.optional(SCHEMA_PRIMITIVES.nonEmptyString),
  dirtySource: s.optional(s.boolean()),
})

const worktreeExecutionMetaSchema = s.object({
  worktree: s.optional(worktreeDescriptorSchema),
})

/** execution meta 业务形状（meta['builtin:worktree']；onResolved 回传侧，仅隔离工作树描述）。 */
export type WorktreeExecutionMeta = {
  /** isolation: 'worktree' 兑现后的隔离工作树描述。 */
  worktree?: WorktreeExecutionDescriptor
}

/**
 * 读取并校验 spawn meta 的 workflow 命名空间业务值（消费方边界）：
 * 缺失命名空间返回空对象；存在即按 schema 严格校验（未知字段 / 越界深度 /
 * 空 runId 显式拒绝，不静默丢弃）。envelope（JSON-safe）在消费方边界复验：
 * spawnAgent 入口与原生执行行入口的校验不覆盖 around continuation / transform
 * 改写后的中间窗口，本函数是业务消费前的最后防线（坏 envelope 显式拒绝，
 * 绝不把损坏 meta 静默当空）。
 */
export function parseWorkflowSpawnMeta(meta: AgentNamespacedMeta | undefined): WorkflowSpawnMeta {
  if (meta === undefined) return {}
  const sanitized = sanitizeAgentNamespacedMeta(meta, {
    agentId: WORKFLOW_META_NAMESPACE,
    field: 'spawn request meta',
  })
  const slot = sanitized[WORKFLOW_META_NAMESPACE]
  if (slot === undefined) return {}
  return parseOrThrow(
    workflowSpawnMetaSchema,
    slot,
    `spawn meta['${WORKFLOW_META_NAMESPACE}'] 业务值非法`,
    'validation_error',
    400,
  )
}

/**
 * 合并写入 spawn meta 的 workflow 命名空间业务值（生产方辅助；返回新对象，
 * 保留其他命名空间与既有业务键）。值为 undefined 的键不写入。
 */
export function withWorkflowSpawnMeta(
  meta: AgentNamespacedMeta | undefined,
  patch: WorkflowSpawnMeta,
): AgentNamespacedMeta {
  const existing = meta?.[WORKFLOW_META_NAMESPACE] ?? {}
  const next: { [key: string]: JsonSafeValue | undefined } = { ...existing }
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) next[key] = value
  }
  return { ...(meta ?? {}), [WORKFLOW_META_NAMESPACE]: next }
}

function metaInvalidError(namespace: string, reason: string): HelmxError {
  return new HelmxError(
    'meta_invalid',
    `execution meta['${namespace}'] 业务值非法：${reason}`,
    502,
    { namespace, reason },
  )
}

/**
 * 读取并校验 execution meta 的 worktree 命名空间业务值（消费方边界）。
 * 入参为已过内核 envelope 校验的 AgentExecutionInfo；命名空间缺失返回
 * 空对象；存在即严格校验 worktree 描述形状，坏值显式拒绝、绝不静默丢弃。
 */
export function extractWorktreeExecutionMeta(info: AgentExecutionInfo): WorktreeExecutionMeta {
  if (info.meta === undefined) return {}
  // envelope 复验（与 parseWorkflowSpawnMeta 同理）：不信任中间链改写后的
  // 形状，坏 envelope 在业务消费前显式拒绝。
  const sanitized = sanitizeAgentNamespacedMeta(info.meta, {
    agentId: WORKTREE_META_NAMESPACE,
    field: 'onResolved meta',
  })
  const slot = sanitized[WORKTREE_META_NAMESPACE]
  if (slot === undefined) return {}
  const parsed = parseOrThrow(
    worktreeExecutionMetaSchema,
    slot,
    `execution meta['${WORKTREE_META_NAMESPACE}'] 业务值非法`,
    'meta_invalid',
    502,
    { namespace: WORKTREE_META_NAMESPACE },
  )
  const wt = parsed.worktree
  if (wt === undefined) return {}
  if (!isAbsoluteAgentPath(wt.path)) {
    throw metaInvalidError(WORKTREE_META_NAMESPACE, 'worktree 必须是 { path: 绝对路径, branch: 非空 }')
  }
  if (wt.repoRoot !== undefined && !isAbsoluteAgentPath(wt.repoRoot)) {
    throw metaInvalidError(WORKTREE_META_NAMESPACE, 'worktree.repoRoot 非法')
  }
  return { worktree: { ...wt } }
}

/**
 * 构造/合并 execution meta 的 worktree 命名空间（生产方辅助；隔离层回填
 * 受管登记 id 时使用）。传入 existing 时合并进既有 meta：其他命名空间
 * 经 envelope sanitizer 防御性克隆/校验后原样保留；worktree 命名空间按
 * 键覆盖合并（未提及的既有键保留），给其他插件链留出的命名空间不因本轮写
 * 入丢失。
 */
export function worktreeExecutionMeta(
  value: WorktreeExecutionMeta,
  existing?: AgentNamespacedMeta,
): AgentNamespacedMeta {
  const merged: Record<string, JsonSafeObject> =
    existing === undefined
      ? {}
      : { ...sanitizeAgentNamespacedMeta(existing, {
          agentId: WORKTREE_META_NAMESPACE,
          field: 'execution meta 合并基底',
        }) }
  const previous = merged[WORKTREE_META_NAMESPACE] ?? {}
  const slot: { [key: string]: JsonSafeValue | undefined } = { ...previous }
  if (value.worktree !== undefined) slot['worktree'] = value.worktree
  merged[WORKTREE_META_NAMESPACE] = slot as JsonSafeObject
  return merged
}
// ---------------------------------------------------------------------------
// 受管 Git Worktree 共享契约（builtin:worktree 真源产出，builtin:swarm 等跨插件消费）
// ---------------------------------------------------------------------------

/** 跨回合持久持有锁（供上层协同插件阻止空闲期 worktree 被误清理）。 */
export interface ManagedWorktreeHold {
  /** 持有锁的插件 ID（如 'builtin:swarm'）。 */
  pluginId: string
  /** 插件内稳定持有标识（如 '<groupId>:<workerName>'）。 */
  holdId: string
  /** 面向拒绝诊断与列表展示的可读说明（写入前经 redact 脱敏）。 */
  label: string
  acquiredAt: number
}

/** 单条受管 worktree 记录。 */
export interface ManagedWorktreeRecord {
  /** 唯一标识（`${nodeId}:${path}`）。 */
  id: string
  nodeId: string
  /** 主工作树路径（权威 `git worktree list` 首条登记）。 */
  repoRoot: string
  path: string
  branch: string
  baseCommit: string
  /** 创建时源目录检出的本地分支名（detached HEAD 时缺省）。 */
  baseBranch?: string
  /** 源目录本身是受管 Worktree 时记录其登记 ID（多级派生父子关系）。 */
  parentWorktreeId?: string
  dirtySource: boolean
  parentConversationId: number
  conversationId?: number
  origin: 'native'
  status: 'active' | 'removed'
  /**
   * 当前会话经 `worktree_attach_current` 取得本工作树时的原始执行目录：detach 据此恢复，
   * 子代理 / Swarm 成员派生的工作树不含此字段。
   */
  attachOrigin?: { nodeId: string; cwd: string }
  createdAt: number
  removedAt?: number
  /** 登记清除原因（目录缺失下 force 恢复路径：复核确证缺失后清除登记，git 侧经 prune 收敛）。 */
  removedReason?: 'directory_missing_forced'
  /** 分支是否已删除（worktree 已移除但分支删除部分失败时为 false，可重试 cleanup deleteBranch）。 */
  branchDeleted?: boolean
  /** 分支删除失败的最后诊断（已脱敏；重试成功后清除）。 */
  branchDeleteError?: string
  /** 清理时目标节点不支持进程占用扫描，调用方通过 allowUnverifiedUsage 显式承担风险放行时置为 true。 */
  unverifiedUsage?: true
  /** 可选持久持有锁（活跃期间即便是 force: true 清理也显式拒绝）。 */
  hold?: ManagedWorktreeHold
}

/** builtin:worktree inspect_worktree 只读检视结果契约（纯结构化概览，不跑全量 diff）。 */
export interface WorktreeInspectResult {
  record: ManagedWorktreeRecord
  exists: boolean
  unavailableReason?: 'removed' | 'directory_missing'
  currentBranch?: string
  currentHead?: string
  branchChanged?: boolean
  commitsAhead?: number
  /** 相对目标合入参考提交（baseBranch 优先，回退主工作树 HEAD）仍未合入的提交数。 */
  unmergedCommits?: number
  diffBase: 'baseCommit' | 'HEAD' | 'upstream' | 'commit'
  scope: WorktreeDiffScope
  selectedCommit?: string
  commits: GitDiffCommitEntry[]
  commitsTruncated: boolean
  summary: GitDiffSummary
  files: GitDiffFileEntry[]
  filesTruncated: boolean
}

/** builtin:worktree acquire_worktree 动作返回结果契约。 */
export interface AcquireWorktreeResult {
  worktreeId: string
  path: string
  branch: string
  baseCommit: string
  nodeId: string
}

// ---------------------------------------------------------------------------
// 协作工具能力契约：派工（dispatch）/ 规划协调（planning-orchestration）工具名清单
// ---------------------------------------------------------------------------

/**
 * 派工工具能力契约 ID。契约 ID 与契约类型 `DispatchToolsCapability` 均由 `@helmx/protocol`
 * 权威定义并在此统一转出口，供协作/编排内置插件共享，避免散落硬编码字符串：
 * - builtin:workflow 叶子会话剥离：达到深度上限的受管子代理禁止一切派工工具（含提供方自家）；
 * - builtin:swarm 单轨守卫：主控 / 分叉 Worker 剥离外部派工工具；
 * - builtin:mentions 以存活派工工具解锁 `<available_profiles>`。
 */
export { DISPATCH_TOOLS_CAPABILITY_ID }

/** 能力契约：协作规划/协调工具白名单（如 Swarm Coordinator / Workflow steer 工具集，供单轨守卫剥离外部轨道）。 */
export const PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID = 'helmx.planning-orchestration-tools' as const

/** 工具名清单能力的公共形状（派工与规划协调共用；与 protocol `DispatchToolsCapability` 结构兼容）。 */
export interface ToolNamesCapability {
  readonly toolNames: readonly string[]
}

export type PlanningOrchestrationToolsCapability = ToolNamesCapability

/** 全部协作轨道的工具能力（派工 + 规划协调）：供"剥离所有外部协作轨道"类消费者一次汇总。 */
export const COLLABORATION_TOOL_CAPABILITY_IDS = [
  DISPATCH_TOOLS_CAPABILITY_ID,
  PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID,
] as const

/**
 * 汇总协作工具能力清单的统一入口：合并 `capabilityIds` 下全部活跃提供方的非空工具名（去重，保持提供方声明顺序）。
 * - `excludePluginId`：单轨守卫"保留自家轨道工具"（如 Swarm 主控保留 swarm_* 面板工具）；
 * - 形状不合规的条目显式跳过：能力注册表只校验 ID 与非空 impl，不校验业务形状。
 * builtin:workflow 叶子剥离与 builtin:swarm 单轨守卫均经此汇总；
 * builtin:mentions 按宿主插件摘要二次过滤活跃状态，直接消费同一 ID 常量。
 */
/** 能力契约：终端工作区坐标解析（供 builtin:changes 等插件仅凭已注册 terminalId 安全获取只读 (nodeId, cwd)，严禁接受任意客户端路径）。 */
export const TERMINAL_WORKSPACE_RESOLVER_CAPABILITY_ID = 'helmx.terminal-workspace-resolver' as const

export interface TerminalWorkspaceResolverCapability {
  resolveWorkspace(terminalId: string): {
    id: string
    nodeId: string
    cwd: string
    title: string
  } | undefined
}

// ---------------------------------------------------------------------------
// 异构 Swarm 外部成员薄驱动能力契约（由外部运行时插件提供，builtin:swarm 插件无关消费）
// ---------------------------------------------------------------------------

/** 能力契约 ID：外部运行时接入 builtin:swarm 异构成员的统一薄驱动接口。 */
export const SWARM_MEMBER_DRIVER_CAPABILITY_ID = 'helmx.swarm-member-driver' as const

export type SwarmMemberDriverStatus = ConversationStatus

export interface SwarmMemberDriverSpawnRequest {
  /** Swarm 协作组 ID。 */
  groupId: string
  /** 成员名（组内唯一小写标识）。 */
  memberName: string
  /** 外部运行时标识（`<namespace>:<kind>`）。 */
  agentType: string
  /** 主控会话 ID（供外部驱动转发 AskDoc 审批/提问及追踪父归属）。 */
  parentConversationId: number
  /** 目标计算节点 ID。 */
  nodeId: string
  /** 最终工作目录（`isolation: 'worktree'` 时为已分配的 worktree 路径）。 */
  cwd: string
  /** 可选模型覆盖。 */
  model?: string
  /** 可选思考/推理档位覆盖。 */
  effort?: string
  /** 宿主签发受限令牌所绑定的不可伪造主体标识（格式 `plugin:builtin:swarm:<groupId>:<memberName>`）。 */
  principal: string
  /** 成员允许通过 `/api/mcp` 调用的动作 ID 白名单。 */
  allowActions: readonly string[]
  /** 可选系统规则段（如 `<active_swarm_group ...>`），供驱动缓存用于首轮或冷恢复。 */
  systemSection?: string
  signal?: AbortSignal
}

export interface SwarmMemberDriverSpawnResult {
  /** 驱动分配的全局唯一执行 ID。 */
  executionId: string
  /** 实际生效节点 ID。 */
  nodeId: string
  /** 实际生效工作目录。 */
  cwd: string
  /** 实际生效模型标识。 */
  model?: string
  /** 实际生效思考等级。 */
  thinkingLevel?: string
}

export interface SwarmMemberDriverLiveSnapshot {
  executionId: string
  status: SwarmMemberDriverStatus
  /** 单调递增状态变更水位（任何状态迁移或回合启停均递增，供 Swarm CAS 防重）。 */
  stateChangeSeq: number
  /** 单调递增回合完成序号（每次回合 settle 递增，供 Swarm 唤醒与停滞水位判定）。 */
  completionSeq: number
  model?: string
  thinkingLevel?: string
  doing?: string | null
  lastError?: string
  runDurationMs?: number
  runStartedAt?: number
  pendingAskSince?: number
}

export interface SwarmMemberDriverDeliverOptions {
  /** 幂等请求 ID（如 `swarm-wakeup:...` / `swarm-nudge:...`）。 */
  requestId: string
  /** 可选 CAS 乐观锁水位：若当前 `stateChangeSeq !== expectedStateSeq`，驱动应抛 `409 state_seq_conflict`。 */
  expectedStateSeq?: number
  /** 主控会话 ID（冷恢复时补齐 AskDoc 归属）。 */
  parentConversationId?: number
  /** 成员主体标识与动作白名单（Hub 重启冷恢复重签 `hxr~` 令牌时使用）。 */
  principal?: string
  allowActions?: readonly string[]
  signal?: AbortSignal
}

export interface SwarmMemberDriverAbortOptions {
  /** 可选 CAS 乐观锁水位：不匹配时抛 `409 state_seq_conflict`。 */
  expectedStateSeq?: number
  signal?: AbortSignal
}

export interface SwarmMemberDriverSwitchModelSpec {
  model: string
  effort?: string
}

export interface SwarmMemberDriverSwitchModelResult {
  model: string
  thinkingLevel?: string
}

export interface SwarmMemberDriverToolCallEntry {
  id: string
  name: string
  status: 'running' | 'completed' | 'failed'
  title?: string
  detail?: string
}

export interface SwarmMemberDriverUsageSummary {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  totalTokens?: number
}

export interface SwarmMemberDriverInspectResult {
  executionId: string
  agentType: string
  nodeId: string
  cwd: string
  model?: string
  thinkingLevel?: string
  status: SwarmMemberDriverStatus
  doing?: string | null
  completionSeq: number
  stateChangeSeq: number
  toolCalls: SwarmMemberDriverToolCallEntry[]
  thoughtSummary?: string
  outputPreview: string
  usage?: SwarmMemberDriverUsageSummary
  lastError?: string
  updatedAt: number
}

export interface SwarmMemberDriverSettledEvent {
  executionId: string
  groupId: string
  memberName: string
  completionSeq: number
  stateChangeSeq: number
  outcome: TurnOutcome
  error?: string
  lastReplySummary: string
}

export interface SwarmMemberDriverDefaultTarget {
  nodeId?: string
  cwd?: string
}

export interface SwarmMemberDriverCapability {
  /** 判断该驱动是否承接指定 `<namespace>:<kind>` 外部运行时。 */
  supportsAgentType(agentType: string): boolean
  /** 可选：在 worktree 分配前解析该外部运行时的默认节点与默认工作目录（cwd 仅在解析节点与默认节点一致时生效）。 */
  resolveDefaultTarget?(agentType: string): SwarmMemberDriverDefaultTarget | undefined
  /** 为 Swarm 外部成员创建独立会话与受限令牌绑定（返回时处于空闲态，等待 `deliverInput` 投递首轮简报）。 */
  spawn(request: SwarmMemberDriverSpawnRequest): Promise<SwarmMemberDriverSpawnResult>
  /** 同步读取外部成员实时状态快照（不存在或已销毁返回 `undefined`）。 */
  getLiveSnapshot(executionId: string): SwarmMemberDriverLiveSnapshot | undefined
  /** 向外部成员投递简报/唤醒/续催信封（异步执行回合，结束后通过 `onSettled` 回调通知；CAS 冲突抛 `409 state_seq_conflict`）。 */
  deliverInput(
    executionId: string,
    envelope: string,
    opts: SwarmMemberDriverDeliverOptions,
  ): Promise<void>
  /** 中止外部成员当前在途回合（CAS 冲突抛 `409 state_seq_conflict`）。 */
  abort(executionId: string, opts?: SwarmMemberDriverAbortOptions): Promise<void>
  /** 切换外部成员模型与可选思考等级（返回实际生效值）。 */
  switchModel(
    executionId: string,
    spec: SwarmMemberDriverSwitchModelSpec,
  ): Promise<SwarmMemberDriverSwitchModelResult>
  /** 销毁外部成员会话、关闭子进程并吊销其专属受限令牌（幂等）。 */
  dispose(executionId: string): Promise<void>
  /** 只读检视外部成员执行轨迹（供 `swarm_inspect_worker` 与 Web 只读抽屉展示）。 */
  inspect(executionId: string): Promise<SwarmMemberDriverInspectResult>
  /** 订阅外部成员回合结算事件，返回取消订阅函数。 */
  onSettled(listener: (event: SwarmMemberDriverSettledEvent) => void): () => void
  /** 可选：订阅状态快照变更（如 `working <-> blocked`），用于实时刷新 Swarm 看板投影。 */
  onSnapshotChange?(listener: (snapshot: SwarmMemberDriverLiveSnapshot) => void): () => void
}

export {
  TERMINAL_CHANNEL_ID,
  TERMINAL_IDENTITY_DOC,
  TERMINAL_PANEL_ID,
  TERMINAL_PLUGIN_ID,
  TERMINAL_PRESETS_DOC,
  TERMINAL_SCREEN_ID,
  TERMINAL_SESSIONS_DOC,
  TERMINAL_SKILL_ID,
  TERMINAL_SUMMARY_DOC,
  type NodeTmuxCapabilities,
  type TerminalAgentSignal,
  type TerminalAgentSignalKind,
  type TerminalDetailedRuntime,
  type TerminalPreset,
  type TerminalProcessState,
  type TerminalSession,
  type TerminalSummaryDoc,
  type TerminalSummaryEntry,
  type TerminalViewItem,
} from './terminal/contracts.js'

export function collectCapabilityToolNames(
  ctx: Pick<HelmxPluginContext, 'consume'>,
  capabilityIds: readonly string[],
  options?: { excludePluginId?: string },
): Set<string> {
  const names = new Set<string>()
  for (const capabilityId of capabilityIds) {
    for (const entry of ctx.consume<ToolNamesCapability>(capabilityId)) {
      if (options?.excludePluginId !== undefined && entry.pluginId === options.excludePluginId) continue
      const toolNames = entry.impl?.toolNames
      if (!Array.isArray(toolNames)) continue
      for (const name of toolNames) {
        if (typeof name === 'string' && name.length > 0) names.add(name)
      }
    }
  }
  return names
}
