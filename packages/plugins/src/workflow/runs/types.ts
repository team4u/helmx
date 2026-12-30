/**
 * runs/types.ts — Discriminated union RunHeader (compact KV row), RunDetail (lazy disk file),
 * explicit RunPhase state machine, and ActiveRun runtime handle.
 */
import type { PendingTasks } from '../../task-lifetime.js'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import type {
  HelmxHostApi,
  AgentExecutionInfo,
  AgentSpawnRequest,
  ConversationSummary,
  EnvExecRequest,
  EnvExecResponse,
  HostSkillReadOptions,
  PluginActionContext,
  PreparedPluginAction,
  ResourceDelegation,
} from '@helmx/protocol'
import type { ActionOrigin, SpawnParent, WorkflowNesting } from '../action-origin.js'
import type { WorkflowRunSummary } from '../../contracts.js'
import type { ActionBinding } from '../dsl/types.js'
import type { RunProgress, RunProgressSnapshot } from '../dsl/progress.js'

export interface BackgroundReportInfo {
  parentConversationId: number
  agentType?: string
  execution?: AgentExecutionInfo
  settledModel?: { model: string; thinkingLevel?: string }
  nodeCount?: number
}

/** Test-injectable host seam for WorkflowService (shared leaf breaking spawn-bridge <-> action-bridge cycle). */
export interface WorkflowServiceHost extends Pick<HelmxHostApi, 'spawnAgent' | 'listActions' | 'getConversation' | 'assertResourceAccess' | 'assertReceiptAccess' | 'captureDelegation'> {
  abortConversationGuarded(id: number, lateChild?: { parentConversationId: number }, runId?: string): Promise<void>
  invokeAction(
    pluginId: string,
    actionId: string,
    input: unknown,
    context: Omit<PluginActionContext, 'readResult'>,
    origin: ActionOrigin,
  ): Promise<unknown>
  prepareAction?(
    pluginId: string,
    actionId: string,
    input: unknown,
    context?: PluginActionContext,
  ): Omit<PreparedPluginAction, 'readOnly'>
  execEnv?(req: Omit<EnvExecRequest, 'stream'>, signal?: AbortSignal): Promise<EnvExecResponse>
  executionEnv?(nodeId: string, cwd: string): ExecutionEnv
  isNodeOnline?(nodeId: string): boolean
  readSkillFile?(skillId: string, path?: string, options?: HostSkillReadOptions): Promise<string>
  createConversation?(init: {
    title?: string
    profileId?: string
    nodeId?: string
    cwd?: string
    tags?: string[]
    ownedBy?: 'helmx'
  }): Promise<ConversationSummary>
  hasProfile?(profileId: string): boolean | Promise<boolean>
  isProfileRestrictedToCwd?(profileId: string): boolean | Promise<boolean>
  emitEvent(type: string, payload: unknown): void
  onRunStarted?(summary: WorkflowRunSummary): Promise<void> | void
  onRunSettled?(summary: WorkflowRunSummary): Promise<void> | void
  /** True once the host has emitted the notice or the run's policy suppresses it. */
  notifyStandaloneSettlement?(summary: WorkflowRunSummary): Promise<boolean>
  onBackgroundAgentSettled?(
    summary: WorkflowRunSummary,
    info: BackgroundReportInfo,
  ): Promise<void> | void
  runGate?(
    command: string,
    options: { cwd?: string; conversationId?: number; signal?: AbortSignal; gateTimeoutMs?: number },
  ): Promise<{ ok: boolean; output: string; exitCode?: number | null; timedOut?: boolean }>
  isHostClosing?(): boolean
}

/** Persisted run lifecycle phase; whether an ActiveRun is currently suspended stays a transient runtime flag, never part of RunHeader. */
export type RunPhase = 'running' | 'suspended' | 'cleanup_pending' | 'settled'

/** Sanitized single-subagent spawn specification (stored in RunDetail for restart reattach & explicit resume). */
export interface PersistedSubagentSpec extends Pick<AgentSpawnRequest,
  'prompt' | 'agentType' | 'nodeId' | 'cwd' | 'gate' | 'gateTimeoutMs' | 'schema' |
  'model' | 'effort' | 'fork' | 'attachments' | 'resume'
> {
  agentId: string
  requestId: string
  label?: string
  isolation?: 'worktree'
  maxSubagentDepth?: number
}

interface RunHeaderBase extends RunProgressSnapshot, Pick<WorkflowRunSummary,
  'id' | 'name' | 'source' | 'guidance' | 'conversationId' | 'parentToolCallId' | 'status' | 'createdAt' | 'updatedAt' |
  'settledAt' | 'error' | 'errorCode' | 'resumable' | 'nonResumableCode' | 'hasResult' |
  'resultPreview' | 'replayedFrom' | 'journalIoErrors'
> {
  phase: RunPhase
  /** Snapshot before switching conversations or creating a standalone carrier. */
  spawnParent?: SpawnParent
  /** Sequence of the progress snapshot, shared by its KV and detail projections. */
  snapshotSeq?: number
  notifyParentOnSettle?: boolean
  /** Settlement outbox acknowledgement, including standalone notices suppressed by policy. */
  notifiedAt?: number
  crashRecoveries?: number
  childConversationIds?: number[]
}

export type PendingGuidance = NonNullable<WorkflowRunSummary['guidance']> & { requestId: string; childId: number }

export interface SubagentRunHeader extends RunHeaderBase {
  kind: 'subagent'
  /** A guarded submission may already exist while its acknowledgement is missing. */
  pendingGuidance?: PendingGuidance[]
  guidanceSubmissionId?: number
  conversationId: number
  agentType?: string
  execution?: AgentExecutionInfo
  settledModel?: BackgroundReportInfo['settledModel']
  modelSpec?: Pick<PersistedSubagentSpec, 'model' | 'effort'>
}

export interface DslWorkflowRunHeader extends RunHeaderBase, Pick<WorkflowRunSummary,
  'runtime' | 'savedName' | 'presetId' | 'presetName' | 'skillSource' | 'description' | 'phases' |
  'carrierConversationId' | 'nodeId' | 'cwd' | 'profileId' | 'trigger' | 'notify'
> {
  kind: 'workflow'
  /** The initiating conversation remains the actor for plugin actions even after recovery. */
  callerConversationId?: number
  nesting?: WorkflowNesting
  automationSourceHash?: string
  dispatchKey?: string
  receiptDigest?: string
  /** Delivered keys in disclosure order, indexed into the append-only journal history. */
  receiptIndexes?: number[]
  settledNodeCount?: number
  journalPath: string
  scriptPath?: string
}

/** Compact persisted header stored per-key in `ctx.kv('runs')` (~1–3 KiB typical). */
export type RunHeader = SubagentRunHeader | DslWorkflowRunHeader

/** Heavy per-run detail stored lazily on disk (`runs/<runId>.detail.json`). */
export interface RunDetail extends RunProgressSnapshot, Pick<WorkflowRunSummary,
  'id' | 'error' | 'result' | 'liveOutput' | 'description' | 'phases'
> {
  snapshotSeq?: number
  script?: string
  dslVersion?: number
  delegation?: ResourceDelegation
  receiptKeys?: string[]
  args?: unknown
  /** True when `args` contained registered secrets replaced with `[REDACTED]` during persistence. */
  argsRedacted?: boolean
  subagentSpec?: PersistedSubagentSpec
  subagentMeta?: { agentType?: string; execution?: AgentExecutionInfo }
}

export interface InPlaceSubagentRestartOptions {
  model: string
  effort?: string
  prompt?: string
  applyModelUpdate: (childConversationId: number) => Promise<{ model: string; thinkingLevel?: string }>
}

export interface InPlaceSubagentRestartResult {
  nodeId: string
  conversationId: number
  model: string
  thinkingLevel?: string
  attempt: number
}

/** In-flight runtime handle held through the last notification. */
export interface ActiveRun<H extends RunHeader = RunHeader> {
  readonly runId: string
  readonly conversationId?: number
  readonly abort: AbortController
  header: H
  detail: RunDetail
  done: Promise<void>
  resolveDone(): void
  phase: 'active' | 'notifying'
  readonly carrierConversationId?: number
  carrierCreatePromise?: Promise<number>
  readonly progress: RunProgress
  receipts?: Map<string, ActionBinding>
  receiptOrdinals?: Map<string, number>
  pendingAborts: PendingTasks
  pendingExecs: PendingTasks
  childConversations: Set<number>
  lastEventAt: number
  pendingEventTimer?: ReturnType<typeof setTimeout>
  userAborted?: boolean
  suspended?: boolean
  /** True while an active subagent run is executing a same-runId in-place model-switch restart. */
  pendingRestart?: {
    options: InPlaceSubagentRestartOptions
    resolve(result: InPlaceSubagentRestartResult): void
    reject(error: unknown): void
  }
  /** Hook installed by SubagentRunDriver to abort only the current turn and restart in place under the same runId. */
  restartSubagent?: (options: InPlaceSubagentRestartOptions) => Promise<InPlaceSubagentRestartResult>
  settleError?: unknown
}
