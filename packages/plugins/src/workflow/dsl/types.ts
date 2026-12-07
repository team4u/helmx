/**
 * dsl/types.ts — Pure deterministic DSL engine contracts (zero kernel/storage dependencies).
 */
import type { AgentExecutionInfo, AgentGateResult } from '@helmx/protocol'
import type {
  WorkflowNodeState,
  WorkflowProgressEntry,
  WorkflowRuntimeKind,
  WorkflowSkillRef,
  WorktreeExecutionDescriptor,
} from '../../contracts.js'

export type { WorkflowRuntimeKind }

export interface WorkflowPhaseMeta {
  title: string
  detail?: string
  model?: string
}

export interface WorkflowMeta {
  name: string
  description: string
  runtime?: WorkflowRuntimeKind
  idempotent?: boolean
  timeoutMs?: number
  whenToUse?: string
  phases?: WorkflowPhaseMeta[]
  inputSchema?: Record<string, unknown>
}

export interface MetaExtraction {
  meta: WorkflowMeta
  body: string
}

export interface JournalScope {
  scopePath: string
  scopeCallIndex: number
}

export interface JournalAgentExecution {
  nodeId?: string
  conversationId?: number
  executionId?: string
  effectiveCwd?: string
  worktree?: Record<string, unknown>
}

export type WorkflowGateResult = AgentGateResult

export interface AgentWithMetaExecution {
  nodeId?: string
  conversationId?: number
  executionId?: string
  effectiveCwd?: string
  worktree?: WorktreeExecutionDescriptor
}

export interface AgentWithMetaResult<T = unknown> {
  ok: boolean
  output: T | null
  attempts: number
  error?: string
  timedOut?: boolean
  execution?: AgentWithMetaExecution
  gate?: WorkflowGateResult
}

export type JournalWriteInput = JournalScope & (
  | {
      type: 'agent'
      index: number
      key: string
      ok: boolean
      text?: string
      resumed?: true
      model?: string
      execution?: JournalAgentExecution
      gate?: WorkflowGateResult
      attempt?: number
      prompt?: string
      error?: string
      timedOut?: boolean
      seq?: number
    }
  | {
      type: 'agent_started'
      index: number
      key: string
      attempt?: number
      requestId: string
      execution: JournalAgentExecution
      seq?: number
    }
  | {
      type: 'action_started'
      index: number
      key: string
      seq?: number
      idempotent?: true
    }
  | {
      type: 'action'
      index: number
      key: string
      ok: boolean
      result?: unknown
      error?: string
      seq?: number
      idempotent?: true
    }
  | {
      type: 'sleep_started'
      index: number
      key: string
      startedAt: number
      durationMs: number
      seq?: number
    }
  | {
      type: 'sleep'
      index: number
      key: string
      ok: true
      durationMs: number
      seq?: number
    }
)

export type WorkflowJournalEntry = JournalScope & (
  | {
      type: 'agent'
      v: 1
      seq: number
      index: number
      key: string
      ok: boolean
      text?: string
      resumed?: true
      model?: string
      execution?: JournalAgentExecution
      gate?: WorkflowGateResult
      attempt?: number
      prompt?: string
      error?: string
      timedOut?: boolean
    }
  | {
      type: 'agent_started'
      v: 1
      seq: number
      index: number
      key: string
      attempt?: number
      requestId: string
      execution: JournalAgentExecution
    }
  | {
      type: 'action_started'
      v: 1
      seq: number
      index: number
      key: string
      idempotent?: true
    }
  | {
      type: 'action'
      v: 1
      seq: number
      index: number
      key: string
      ok: boolean
      result?: unknown
      error?: string
      idempotent?: true
    }
  | {
      type: 'sleep_started'
      v: 1
      seq: number
      index: number
      key: string
      startedAt: number
      durationMs: number
    }
  | {
      type: 'sleep'
      v: 1
      seq: number
      index: number
      key: string
      ok: true
      durationMs: number
    }
)

export interface CompiledSchema {
  readonly schema: Record<string, unknown>
  check(value: unknown): true | string
}

export interface WorkflowSpawnRequest {
  agentId: string
  index: number
  prompt: string
  label: string
  agentType: string
  model?: string
  effort?: string
  isolation?: 'worktree'
  phaseIndex?: number
  phaseTitle?: string
  gate?: string
  gateTimeoutMs?: number
  timeoutMs?: number
  schema?: CompiledSchema
  attachments?: string[]
  maxSubagentDepth?: number
  nodeId?: string
  cwd?: string
  requestId?: string
  reattach?: {
    conversationId: number
    effectiveCwd?: string
  }
  resumeRef?: string
  onResolved?: (info: AgentExecutionInfo, resolvedModel?: string, resolvedThinkingLevel?: string) => void
  onGateResult?: (gate: WorkflowGateResult) => void
}

export interface WorkflowSpawnResult {
  ok: boolean
  text?: string
  error?: string
  timedOut?: boolean
  model?: string
  thinkingLevel?: string
  executionInfo?: AgentExecutionInfo
  gate?: WorkflowGateResult
}

export interface ResumeAgentOptions {
  resumeRef?: string
  requestId?: string
  schema?: CompiledSchema
  gate?: string
  gateTimeoutMs?: number
  timeoutMs?: number
  attachments?: string[]
  maxSubagentDepth?: number
  onResolved?: (info: AgentExecutionInfo, resolvedModel?: string, resolvedThinkingLevel?: string) => void
  onGateResult?: (gate: WorkflowGateResult) => void
}

export interface WorkflowScriptRef {
  name?: string
  script?: string
  scriptPath?: string
  skill?: WorkflowSkillRef
}

export type WorkflowScriptSource =
  | { ok: true; script: string; path?: string }
  | { ok: false; message: string }

export interface WorkflowNodeScriptCallRequest {
  name: string
  script: string
  args: unknown
  nodeId?: string
  cwd?: string
  timeoutMs?: number
  signal?: AbortSignal
  onOutput?: (snapshot: string) => void
}

export interface WorkflowHost {
  spawnAgent(request: WorkflowSpawnRequest): Promise<WorkflowSpawnResult>
  resumeAgent?(agentId: string, prompt: string, options?: ResumeAgentOptions): Promise<WorkflowSpawnResult>
  abortAgent(agentId: string): void
  runGate?(
    command: string,
    options: { agentId: string; cwd?: string; gateTimeoutMs?: number },
  ): Promise<WorkflowGateResult>
  prepareAction?(
    actionId: string,
    input: unknown,
    context: { index: number; signal?: AbortSignal },
  ): Promise<{ pluginId: string; actionId: string; idempotent?: boolean }>
  invokeAction(
    actionId: string,
    input: unknown,
    context: { index: number; signal?: AbortSignal },
  ): Promise<{ pluginId: string; actionId: string; result: unknown }>
  runNodeScript?(
    request: WorkflowNodeScriptCallRequest,
  ): Promise<{ result: unknown; output?: string; nodeId?: string; effectiveCwd?: string }>
  loadWorkflow?(ref: WorkflowScriptRef): Promise<WorkflowScriptSource> | WorkflowScriptSource
}

export type WorkflowRuntimeEvent =
  | { type: 'node'; node: WorkflowNodeState }
  | { type: 'phase'; index: number; title: string; at: number }
  | { type: 'log'; message: string; at: number }

export interface RunWorkflowOptions {
  runId?: string
  script: string
  args?: unknown
  host: WorkflowHost
  signal?: AbortSignal
  isSuspended?: () => boolean
  /** Optional startup gate: when provided, live actions and fresh agents wait until the host is ready (reconcile). */
  runtimeReadyGate?: Promise<void>
  /** Fires once all unsettled native `agent_started` children have triggered `onResolved` (or the worker settles/blocks). */
  onReattachHorizon?: () => void
  concurrency?: number
  agentCap?: number
  actionCap?: number
  timelineCap?: number
  itemCap?: number
  nestedCap?: number
  redact?: (text: string) => string
  onEvent?: (event: WorkflowRuntimeEvent) => void
  journal?: {
    entries?: readonly WorkflowJournalEntry[]
    /** Read-only inherited entries from `replayedFrom` not yet persisted in this run's journal (must still be written on match). */
    inheritedEntries?: ReadonlySet<WorkflowJournalEntry>
    inPlaceResume?: boolean
    retryFailedCalls?: boolean
    append?: (entry: JournalWriteInput) => Promise<void> | void
  }
}

export interface WorkflowRunResult {
  status: 'completed' | 'failed' | 'killed'
  value?: unknown
  error?: string
  meta: WorkflowMeta
  nodes: WorkflowNodeState[]
  timeline: WorkflowProgressEntry[]
  agentCount: number
  replayedCount: number
  journalIoErrors?: string[]
}

export interface WorkerAgentCallPayload {
  workflowRootPath: string
  scopePath: string
  scopeCallIndex: number
  prompt: unknown
  opts: unknown
  withMeta?: boolean
  goalMode?: boolean
  ambientPhaseIndex?: number
  ambientPhaseTitle?: string
  scopePrefix?: string
}

export interface WorkerActionCallPayload {
  scopePath: string
  scopeCallIndex: number
  actionId: unknown
  input: unknown
  opts: unknown
  withMeta?: boolean
  ambientPhaseIndex?: number
  ambientPhaseTitle?: string
  scopePrefix?: string
}

export interface WorkerSleepCallPayload {
  scopePath: string
  scopeCallIndex: number
  ms: unknown
  opts: unknown
  ambientPhaseIndex?: number
  ambientPhaseTitle?: string
  scopePrefix?: string
}

export interface WorkerWorkflowCallPayload {
  scopePath?: string
  scopeCallIndex?: number
  ref: WorkflowScriptRef
  args?: unknown
  opts?: unknown
  ambientPhaseIndex?: number
  ambientPhaseTitle?: string
  scopePrefix?: string
}

export type WorkerMessage =
  | { type: 'progress'; entries: Array<{ type: 'workflow_phase'; index: number; title: string } | { type: 'workflow_log'; message: string }> }
  | { type: 'call'; callId: number; method: 'agent'; payload: WorkerAgentCallPayload }
  | { type: 'call'; callId: number; method: 'action'; payload: WorkerActionCallPayload }
  | { type: 'call'; callId: number; method: 'sleep'; payload: WorkerSleepCallPayload }
  | { type: 'call'; callId: number; method: 'workflow'; payload: WorkerWorkflowCallPayload }
  | { type: 'complete'; resultJson?: string }
  | { type: 'error'; message: string; stack?: string }
