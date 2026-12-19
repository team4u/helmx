/**
 * runs/types.ts — Discriminated union RunHeader (compact KV row), RunDetail (lazy disk file),
 * explicit RunPhase state machine, and ActiveRun runtime handle.
 */
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import type {
  ActionManifest,
  AgentExecutionInfo,
  AgentSpawnRequest,
  ConversationSummary,
  EnvExecRequest,
  EnvExecResponse,
  HostSkillReadOptions,
  JsonSchema,
} from '@helmx/protocol'
import type {
  WorkflowNodeState,
  WorkflowNonResumableCode,
  WorkflowProgressEntry,
  WorkflowRunStatus,
  WorkflowRunSummary,
  WorkflowRuntimeKind,
  WorkflowSkillRef,
} from '../../contracts.js'
import type { JournalWriter, WorkflowPhaseMeta } from '../dsl/index.js'
import type { RunProgress } from '../dsl/progress.js'

/** Test-injectable host seam for WorkflowService (shared leaf breaking spawn-bridge <-> action-bridge cycle). */
export interface WorkflowServiceHost {
  spawnAgent(request: AgentSpawnRequest): Promise<unknown>
  abortConversationGuarded(id: number): Promise<void>
  invokeAction(
    pluginId: string,
    actionId: string,
    input: unknown,
    context?: { conversationId?: number; signal?: AbortSignal },
  ): Promise<unknown>
  prepareAction?(
    pluginId: string,
    actionId: string,
    input: unknown,
    context?: { conversationId?: number },
  ): { idempotent?: boolean }
  execEnv?(req: Omit<EnvExecRequest, 'stream'>, signal?: AbortSignal): Promise<EnvExecResponse>
  executionEnv?(nodeId: string, cwd: string): ExecutionEnv
  isNodeOnline?(nodeId: string): boolean
  readSkillFile?(skillId: string, path?: string, options?: HostSkillReadOptions): Promise<string>
  listActions(): ActionManifest[]
  getConversation(id: number): ConversationSummary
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
  onBackgroundAgentSettled?(
    summary: WorkflowRunSummary,
    info: { parentConversationId: number; agentType?: string; execution?: AgentExecutionInfo },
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
export interface PersistedSubagentSpec {
  agentId: string
  requestId: string
  prompt: string
  label?: string
  agentType?: string
  nodeId?: string
  cwd?: string
  isolation?: 'worktree'
  gate?: string
  gateTimeoutMs?: number
  schema?: JsonSchema
  maxSubagentDepth?: number
  model?: string
  effort?: string
  fork?: boolean
  attachments?: string[]
  resume?: string
}

interface RunHeaderBase {
  id: string
  name: string
  conversationId?: number
  parentToolCallId?: string
  status: WorkflowRunStatus
  phase: RunPhase
  createdAt: number
  updatedAt: number
  /** Advances when a model switch changes the effective model or clears its thinking level. */
  modelRevision?: number
  settledAt?: number
  error?: string
  errorCode?: string
  resumable?: boolean
  nonResumableCode?: WorkflowNonResumableCode
  hasResult?: boolean
  resultPreview?: string
  replayedFrom?: string
  notifyParentOnSettle?: boolean
  notifiedAt?: number
  crashRecoveries?: number
  childConversationIds?: number[]
  /** Compact slimmed nodes for zero-IO list/projection rendering (bounded prompt/error/gate; no schema/output). */
  nodes?: WorkflowNodeState[]
  /** Compact bounded phase/log timeline for zero-IO Workbench display. */
  progress?: WorkflowProgressEntry[]
  journalIoErrors?: string[]
}

export interface SubagentRunHeader extends RunHeaderBase {
  kind: 'subagent'
  conversationId: number
  agentType?: string
  execution?: AgentExecutionInfo
}

export interface DslWorkflowRunHeader extends RunHeaderBase {
  kind: 'workflow'
  runtime?: WorkflowRuntimeKind
  journalPath: string
  savedName?: string
  presetId?: string
  presetName?: string
  skillSource?: WorkflowSkillRef
  description?: string
  phases?: WorkflowPhaseMeta[]
  scriptPath?: string
  carrierConversationId?: number
  nodeId?: string
  cwd?: string
  profileId?: string
}

/** Compact persisted header stored per-key in `ctx.kv('runs')` (~1–3 KiB typical). */
export type RunHeader = SubagentRunHeader | DslWorkflowRunHeader

/** Heavy per-run detail stored lazily on disk (`runs/<runId>.detail.json`). */
export interface RunDetail {
  id: string
  modelRevision?: number
  error?: string
  result?: unknown
  liveOutput?: string
  description?: string
  phases?: WorkflowPhaseMeta[]
  script?: string
  args?: unknown
  /** True when `args` contained registered secrets replaced with `[REDACTED]` during persistence. */
  argsRedacted?: boolean
  nodes?: WorkflowNodeState[]
  progress?: WorkflowProgressEntry[]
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

/** In-flight runtime handle held exclusively in `WorkflowService.active`. */
export interface ActiveRun {
  readonly runId: string
  readonly conversationId?: number
  readonly abort: AbortController
  header: RunHeader
  detail: RunDetail
  done: Promise<void>
  resolveDone(): void
  releaseAdmission(): void
  writer?: JournalWriter
  readonly carrierConversationId?: number
  carrierCreatePromise?: Promise<number>
  readonly progress: RunProgress
  pendingAborts: Set<Promise<void>>
  pendingExecs: Set<Promise<unknown>>
  pendingWork: Set<Promise<unknown>>
  childConversations: Set<number>
  lastEventAt: number
  pendingEventTimer?: ReturnType<typeof setTimeout>
  userAborted?: boolean
  suspended?: boolean
  /** True while an active subagent run is executing a same-runId in-place model-switch restart. */
  restartingInPlace?: boolean
  /** Hook installed by SubagentRunDriver to abort only the current turn and restart in place under the same runId. */
  restartSubagent?: (options: InPlaceSubagentRestartOptions) => Promise<InPlaceSubagentRestartResult>
  settleError?: unknown
}
