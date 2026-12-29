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
  type ContextReference,
  type HelmxPluginContext,
  type Infer,
  type JsonSafeObject,
  type JsonSafeValue,
  type JsonSchema,
  type LocalizedText,
  type DispatchToolsCapability, type ToolNamesCapability,
} from '@helmx/protocol'
import { WORKFLOW_PLUGIN_ID } from './workflow/reference-model.js'
import { actionOrigin, type SpawnParent } from './workflow/action-origin.js'
export { actionOrigin, type SpawnParent }
import type {
  ConversationExecution,
  ExecutionSource,
  GitDiffCommitEntry,
  GitDiffFileEntry,
  GitDiffSummary,
  WorkflowDateRule,
  WorkflowNotifyPolicy,
  WorkflowPresetView,
  WorkflowRunSummary,
  WorkflowSkillRef,
  WorktreeDiffScope,
  WorktreeExecutionDescriptor,
} from './contracts-types.js'

import { WORKFLOW_DATE_RULE_PRESETS, WORKFLOW_NOTIFY_POLICIES, type WorkflowRuntimeKind } from './contracts-types.js'
export * from './contracts-types.js'

// ---------------------------------------------------------------------------
// workflow 运行 / 定义 / 投影契约（迁自 @helmx/protocol workflow.ts）
// ---------------------------------------------------------------------------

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
  /**
   * 是否可无参一键运行：服务端按与实际启动完全相同的路径判定（省略 `args` 视为 `{}`，按 `inputSchema` 补全 `default`
   * 后严格校验）；未声明 `inputSchema` 恒为 true，`metadataError` 条目恒为 false。list / get / save 结果均投影该字段。
   */
  canRunWithoutArgs?: boolean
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

export const WORKFLOW_NOTIFY_SCHEMA = s.enum(WORKFLOW_NOTIFY_POLICIES, {
  description: 'Standalone workflow notifications. always: every result and manual starts. auto: failures, aborts and results with notify=true. never: silent. Approvals still notify. Defaults to always for manual runs and auto for triggers unless set by preset.',
})

const DATE_FIELD_POINTER = s.string({ pattern: /^(?:\/(?:[^~/]|~[01])*)+$/, description: 'JSON Pointer to a declared string field with format: date' })

export const WORKFLOW_DATE_RULES_SCHEMA = s.array(s.object({
  preset: s.enum(WORKFLOW_DATE_RULE_PRESETS),
  timezone: s.string({ minLength: 1, description: 'IANA time zone, e.g. Asia/Shanghai or UTC' }),
  start: DATE_FIELD_POINTER,
  end: DATE_FIELD_POINTER,
  days: s.optional(s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: 'Required for lastNDays, including today. Omit for other presets' })),
}), { description: 'Relative date ranges to materialize at launch. When supplied with a saved preset, replaces its entire date rule list (including an empty list)' })

/** 工作流引擎运行请求（经 builtin:workflow 动作或内核编排调用）。 */
export interface WorkflowRunRequest {
  workId?: string
  /** 已保存工作流的名称。name、script、scriptPath、skill、preset、rerunFromRunId 与 resumeFromRunId 互斥。 */
  name?: string
  /** 已引用的保存定义名称。用于显式绑定对话中的运行确认。 */
  reference?: string
  script?: string
  scriptPath?: string
  skill?: WorkflowSkillRef
  /** 已保存快捷预设 ID（自动加载关联工作流、靶点与预填参数，并盖章 presetId）。 */
  preset?: string
  /** 基于历史 DSL 运行发起全新重跑（复制源脚本/定义、靶点与未脱敏参数，不复用旧账本）。 */
  rerunFromRunId?: string
  /** 可选展示名（显式覆盖脚本 meta.name / preset.name / scriptPath 基名）。 */
  label?: string
  /** 原样传给脚本 args，不限于对象（配合 preset 时与预设对象参数合并：仅 `inputSchema.properties` 显式声明且自带 `properties` 的对象递归合并，数组、未声明键与 `null` 整体替换；resumeFromRunId / rerunFromRunId 未显式传入 args 时沿用快照，显式传入时整体替换）。 */
  args?: unknown
  /** 启动时物化的日期规则。省略时继承预设，显式传入时整组替换。重跑和续跑禁止传入。 */
  dateRules?: WorkflowDateRule[]
  notify?: WorkflowNotifyPolicy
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
  dateRules?: WorkflowDateRule[]
  notify?: WorkflowNotifyPolicy
  confirmBeforeRun?: boolean
  pinned?: boolean
  overwrite?: boolean
  /** 可选：从指定历史独立运行克隆 workflowName / nodeId / cwd / profileId / args / notify（拦截已脱敏参数）。 */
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
  maxSubagentDepth?: number
  /** 可选：强制收口为当前深度叶子（如 forkFrom 分叉成员，即使全局上限更高也不继续派发）。 */
  leaf?: boolean
}

export interface ConversationDepthCapability {
  depthOf(conversationId: number): ConversationDepthFact | undefined
}

/**
 * 跨插件派工前置守卫，分别核实发起会话和目标会话的派生权限。
 * 在 `subagent` / `SubagentWorkflow` / `builtin:workflow.run` / `resume_failed` 入口同步校验，
 * 不允许继续派工时直接抛错拒绝（避免产生孤儿 Run 或绕过 `onAgentSpawn`）。
 */
export const CONVERSATION_SPAWN_GUARD_CAPABILITY_ID = 'helmx.conversation-spawn-guard' as const

export interface ConversationSpawnGuardCapability {
  assertCanSpawn(conversationId: number, inherited?: SpawnParent): void | SpawnParent
}

export function assertCanDispatch(ctx: Pick<HelmxPluginContext, 'consume'>, sourceId: number, actor = sourceId, inherited?: SpawnParent) {
  for (const guard of ctx.consume<ConversationSpawnGuardCapability>(CONVERSATION_SPAWN_GUARD_CAPABILITY_ID)) {
    if (actor !== sourceId) inherited = guard.impl.assertCanSpawn(actor, inherited) ?? inherited
    inherited = guard.impl.assertCanSpawn(sourceId, inherited) ?? inherited
  }
  return inherited
}

/** 内置编排插件 ID、托管技能 ID 与公共运行态文档名。 */
export { WORKFLOW_PLUGIN_ID }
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

export const WORKTREE_ATTACHMENT_CAPABILITY_ID = 'helmx.worktree-attachment' as const
export interface WorktreeOrigin { cwd: string; repoRoot: string }
export interface WorktreeAttachmentCapability {
  /** Only live, owner-bound attachments resolve to their original working directory. */
  resolve(conversationId: number, nodeId: string, cwd: string): Promise<{
    origin: WorktreeOrigin
    isCurrent(): boolean
  } | undefined>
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
 * - builtin:swarm 分叉 Worker 剥离外部派工工具；
 * - builtin:mentions 以存活派工工具解锁 `<available_profiles>`。
 */
export { DISPATCH_TOOLS_CAPABILITY_ID }

export function roleDispatchTools(roleTargets: NonNullable<DispatchToolsCapability['roleTargets']>): DispatchToolsCapability {
  return { toolNames: Object.keys(roleTargets), roleTargets }
}

/** 能力契约：协作规划/协调工具白名单（如 Swarm Coordinator / Workflow steer 工具集，供单轨守卫剥离外部轨道）。 */
export const PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID = 'helmx.planning-orchestration-tools' as const

export type { ToolNamesCapability }

export type PlanningOrchestrationToolsCapability = ToolNamesCapability

/** 全部协作轨道的工具能力（派工 + 规划协调）：供"剥离所有外部协作轨道"类消费者一次汇总。 */
export const COLLABORATION_TOOL_CAPABILITY_IDS = [
  DISPATCH_TOOLS_CAPABILITY_ID,
  PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID,
] as const

/**
 * 汇总协作工具能力清单的统一入口：合并 `capabilityIds` 下全部活跃提供方的非空工具名（去重，保持提供方声明顺序）。
 * - `excludePluginId` 可为分叉成员保留所属编组工具；
 * - 形状不合规的条目显式跳过：能力注册表只校验 ID 与非空 impl，不校验业务形状。
 * builtin:workflow 叶子与 builtin:swarm 分叉成员均经此汇总；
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
// 外部 MCP 协议附加动作与模型 MCP 就绪门禁能力契约（插件无关跨插件契约）
// ---------------------------------------------------------------------------

/** 能力契约 ID：按会话动态补充外部 MCP 协议动作白名单（如协作插件向成员会话授予协议动作）。 */
export const EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID = 'helmx.external-mcp-extra-actions' as const

export interface ExternalMcpExtraActionsCapability {
  resolveExtraActions(input: { conversationId: number }): readonly string[]
}

/** 能力契约 ID：模型级 MCP 就绪前置门禁（创建/派发依赖 MCP 回路的会话前做显式就绪校验）。 */
export const MODEL_MCP_READINESS_CAPABILITY_ID = 'helmx.model-mcp-readiness' as const

export interface ModelMcpReadinessCapability {
  assertConversationMcpReady(input: { modelRef: string; nodeId: string }): Promise<void> | void
}

/** 能力契约 ID：清理目录/工作树前释放本插件持有的空闲驻留进程（仅释放空闲进程，绝不强杀活跃任务）。 */
export const IDLE_PATH_RELEASE_CAPABILITY_ID = 'helmx.idle-path-release' as const

export interface IdlePathReleaseCapability {
  releaseIdleHolders(input: { nodeId: string; path: string; conversationId?: number; signal?: AbortSignal }): Promise<void> | void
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

export { PROJECT_CONTEXT_CAPABILITY_ID, PROJECT_DELETED_EVENT, PROJECT_MEMORY_SLOT, PROJECTS_PLUGIN_ID, type ProjectContextCapability } from './projects/contracts.js'

export const WORK_BINDING_CAPABILITY_ID = 'helmx.work-binding' as const
export const WORK_ID_PATTERN = /^[0-9a-f]{32}$/
export const WORK_ID_INPUT = s.optional(s.string({
  pattern: WORK_ID_PATTERN,
  description: 'Work ID assigned to this conversation. Specify it when several work items are active.',
}))

export interface WorkBinding {
  workId: string
  revision: number
  /** Revision evidenced by the last supplied input. Assignment alone proves no revision. */
  inputRevision?: number
  /** Only a confirmed correction to an existing run may use this notification route. */
  reviewRevision?: number
  references?: readonly ContextReference[]
}

export interface WorkBindingCapability {
  settlement(conversationId: number, workId: string, revision: number): 'internal' | 'direct' | 'retain'
  resolve(conversationId: number, requestedWorkId?: string, inputIds?: readonly string[], purpose?: 'guidance'): WorkBinding | undefined
}

/** An unbound report goes directly to its parent. Only a live assignment can authorize a bound wake. */
export function workReportOptions(
  ctx: Pick<HelmxPluginContext, 'consume'>, conversationId: number, { workId, revision }: Partial<WorkBinding>,
): { quiet?: true } | undefined {
  if (workId === undefined && revision === undefined) return {}
  if (workId === undefined || revision === undefined) return
  const providers = ctx.consume<WorkBindingCapability>(WORK_BINDING_CAPABILITY_ID)
  if (providers.length !== 1) return
  switch (providers[0]!.impl.settlement(conversationId, workId, revision)) {
    case 'direct': return {}
    case 'internal': return { quiet: true }
    case 'retain': return
  }
}

export const EXECUTION_SOURCE_SCHEMA = s.union([
  s.object({
    conversationId: s.integer({ minimum: 1 }), requestId: s.string({ minLength: 1 }), inputId: s.string({ minLength: 1 }),
    upstreamExecutionId: s.optional(s.string({ minLength: 1 })),
  }),
  s.object({ conversationId: s.optional(s.integer({ minimum: 1 })), upstreamExecutionId: s.string({ minLength: 1 }) }),
] as const)

/** No inference from the target's current conversation, prompt or last stored message. */
export function turnSource(ctx: Pick<HelmxPluginContext, 'consume'>, context: { conversationId?: number; turnInputs?: readonly { id: string }[]; callerPluginId?: string }): ExecutionSource | undefined {
  const { conversationId, turnInputs } = context
  if (!conversationId || !turnInputs?.length) return actionOrigin(context)?.source
  const parents = ctx.consume<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)
    .map(({ impl }) => impl.parentExecutionId?.(conversationId)).filter(id => id !== undefined)
  if (parents.length > 1) throw new HelmxError('ownership_conflict', '无法确定唯一上游执行', 409)
  return { conversationId, requestId: turnInputs[0]!.id, inputId: turnInputs.at(-1)!.id, ...(parents.length && { upstreamExecutionId: parents[0] }) }
}

export function continuedSource(source: ExecutionSource | undefined, prior?: { id: string; source?: ExecutionSource }): ExecutionSource | undefined {
  if (!prior || !source?.requestId) return source
  const requestId = prior.source?.conversationId === source.conversationId ? prior.source.requestId ?? source.requestId : source.requestId
  return { ...source, requestId, upstreamExecutionId: prior.id }
}

export function sameInput(a?: ExecutionSource, b?: ExecutionSource) {
  return a?.conversationId === b?.conversationId && a?.inputId === b?.inputId
}

export function sameSource(a?: ExecutionSource, b?: ExecutionSource) {
  return sameInput(a, b) && a?.requestId === b?.requestId && a?.upstreamExecutionId === b?.upstreamExecutionId
}

export function assertIndependentBrief(ctx: HelmxPluginContext, conversationId: number, source: ExecutionSource | undefined, prompt: string, binding?: Partial<WorkBinding>) {
  if (!source) return
  const brief = ctx.host.redact(prompt.trim())
  for (const { pluginId, impl } of ctx.consume<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)) {
    if (pluginId !== ctx.pluginId && impl.hasBrief?.(conversationId, source, brief, binding)) {
      throw new HelmxError('duplicate_assignment', `本次请求已有相同派工在 ${pluginId} 执行`, 409)
    }
  }
}

export function turnInputIds(context: { conversationId?: number; turnInputs?: readonly { id: string }[] }) {
  return context.turnInputs?.map(input => input.id)
}

/** Only the provider can stamp a work revision. References stay in the launch path. */
export function resolveWorkBinding(ctx: Pick<HelmxPluginContext, 'consume'>, conversationId: number, requestedWorkId?: string, inputIds?: readonly string[], purpose?: 'guidance'): WorkBinding | undefined {
  const providers = ctx.consume<WorkBindingCapability>(WORK_BINDING_CAPABILITY_ID)
  if (providers.length > 1) throw new HelmxError('work_binding_ambiguous', '无法确定唯一的工作归属服务', 409)
  const binding = providers[0]?.impl.resolve(conversationId, requestedWorkId, inputIds, purpose)
  if (binding === undefined) {
    if (requestedWorkId !== undefined) throw new HelmxError('work_binding_unavailable', `会话 #${conversationId} 无法关联指定工作`, 409)
    return undefined
  }
  if (typeof binding.workId !== 'string' || !WORK_ID_PATTERN.test(binding.workId) ||
      (requestedWorkId !== undefined && requestedWorkId !== binding.workId) || !Number.isSafeInteger(binding.revision) || binding.revision < 1) {
    throw new HelmxError('work_binding_invalid', `会话 #${conversationId} 的工作归属无效`, 409)
  }
  const { inputRevision } = binding
  if (inputRevision !== undefined && (!inputIds?.length || !Number.isSafeInteger(inputRevision) || inputRevision < 1 || inputRevision > binding.revision)) {
    throw new HelmxError('work_binding_invalid', `会话 #${conversationId} 的输入版本无效`, 409)
  }
  if (!purpose && inputRevision !== undefined && inputRevision !== binding.revision) {
    throw new HelmxError('work_revision_conflict', '当前输入对应旧要求，请核对最新要求后重新执行', 409)
  }
  const reviewRevision = purpose && !inputRevision && inputIds?.length && binding.reviewRevision === binding.revision ? binding.revision : undefined
  return { workId: binding.workId, revision: binding.revision, references: binding.references, ...(inputRevision && { inputRevision }), ...(reviewRevision && { reviewRevision }) }
}

export function workIdentity(binding?: { workId?: string; revision?: number }) {
  return binding?.workId === undefined ? {} : { workId: binding.workId, revision: binding.revision }
}

/** Cross-conversation projections and revision-scoped cancellation, without exposing journals or group internals. */
export const CONVERSATION_ACTIVITY_CAPABILITY_ID = 'helmx.conversation-activity' as const
export interface ConversationActivityCapability {
  /** Public session projections that signal changes to the owning conversation's executions. */
  readonly activityDocs: readonly string[]
  active(conversationIds: ReadonlySet<number>): Array<{ conversationId: number; execution: ConversationExecution }>
  abortWork?(workId: string, revision: number): Promise<void>
  parentExecutionId?(conversationId: number): string | undefined
  hasBrief?(conversationId: number, source: ExecutionSource, brief: string, binding?: Partial<WorkBinding>): boolean
  /** Includes settled records. When supplied, conversationId must be the direct parent or a recorded child. */
  ownsRun?(workId: string, revision: number, runId: string, conversationId?: number): boolean
}

export { COLLABORATION_PLUGIN_ID, COLLABORATION_CAPABILITY_ID, COLLABORATION_SCOPE_CAPABILITY_ID, type Collaboration, type ScopeProvider, type Tracking, type ConversationReport } from './collaboration/contracts.js'
