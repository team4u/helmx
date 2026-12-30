/**
 * dsl/types.ts — Pure deterministic DSL engine contracts (zero kernel/storage dependencies).
 */
import type { ActionManifest, ActionPin, AgentExecutionInfo, AgentGateResult, AgentSpawnRequest, ReceiptRead, ResourceRef } from '@helmx/protocol'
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

type AgentExecutionBase = Omit<AgentExecutionInfo, 'meta'>

export interface JournalAgentExecution extends AgentExecutionBase {
  worktree?: Record<string, unknown>
}

export type WorkflowGateResult = AgentGateResult

export interface AgentWithMetaExecution extends AgentExecutionBase {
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

export interface ActionBinding {
  runId: string
  pin: ActionPin
  manifest: ActionManifest
  request: string
  target?: string
  resources?: readonly ResourceRef[]
  /** Known only after successful execution, never part of the intent. */
  disclosure?: { reads: readonly ReceiptRead[]; digest: string }
}

export interface PreparedAction {
  binding: ActionBinding
  idempotent: boolean
}

type EntryBase = { index: number; key: string }

type JournalEntryBody =
  | (EntryBase & {
      type: 'agent'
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
    })
  | (EntryBase & { type: 'agent_started'; attempt?: number; requestId: string; execution: JournalAgentExecution })
  | (EntryBase & { type: 'action_started'; binding: ActionBinding | 'node-script'; idempotent?: true })
  | (EntryBase & { type: 'action'; binding: ActionBinding | 'node-script' | 'preflight'; ok: boolean; result?: unknown; error?: string; idempotent?: true })
  | (EntryBase & { type: 'sleep_started'; startedAt: number; durationMs: number })
  | (EntryBase & { type: 'sleep'; ok: true; durationMs: number })

export type JournalWriteInput = JournalScope & JournalEntryBody & { seq?: number }
export type WorkflowJournalEntry = JournalScope & JournalEntryBody & { v: 1; seq: number }

export interface CompiledSchema {
  readonly schema: Record<string, unknown>
  check(value: unknown): true | string
}

interface AgentCallHostOptions extends Pick<AgentSpawnRequest,
  'requestId' | 'gate' | 'gateTimeoutMs' | 'attachments'
> {
  schema?: CompiledSchema
  timeoutMs?: number
  maxSubagentDepth?: number
  onResolved?: (info: AgentExecutionInfo, resolvedModel?: string, resolvedThinkingLevel?: string) => void
  onGateResult?: (gate: WorkflowGateResult) => void
}

export interface WorkflowSpawnRequest extends AgentCallHostOptions, Pick<AgentSpawnRequest,
  'prompt' | 'model' | 'effort' | 'nodeId' | 'cwd' | 'reattach'
> {
  agentId: string
  index: number
  label: string
  agentType: string
  isolation?: 'worktree'
  phaseIndex?: number
  phaseTitle?: string
  resumeRef?: string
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

export interface ResumeAgentOptions extends AgentCallHostOptions {
  resumeRef?: string
}

export interface WorkflowScriptRef {
  name?: string
  script?: string
  scriptPath?: string
  skill?: WorkflowSkillRef
}

export type WorkflowScriptSource = { ok: true; script: string; path?: string } | { ok: false; message: string }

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
  runGate?(command: string, options: { agentId: string; cwd?: string; gateTimeoutMs?: number }): Promise<WorkflowGateResult>
  prepareAction?(
    actionId: string,
    input: unknown,
    context: { index: number; signal?: AbortSignal; expected?: ActionBinding; readResult?: boolean },
  ): PreparedAction
  invokeAction(
    actionId: string,
    input: unknown,
    context: { index: number; signal?: AbortSignal; depth: number; binding: ActionBinding; onCommitted(result: unknown, reads?: readonly ReceiptRead[]): Promise<void> },
  ): Promise<void>
  runNodeScript?(
    request: WorkflowNodeScriptCallRequest,
  ): Promise<{ result: unknown; output?: string; nodeId?: string; effectiveCwd?: string }>
  loadWorkflow?(ref: WorkflowScriptRef): Promise<WorkflowScriptSource> | WorkflowScriptSource
}

export type WorkflowRuntimeEvent =
  | { type: 'node'; node: WorkflowNodeState }
  | { type: 'phase'; index: number; title: string; at: number }
  | { type: 'log'; message: string; at: number }

export interface RunRuntimeCaps {
  concurrency: number
  agentCap: number
  actionCap: number
  timelineCap: number
  itemCap: number
  nestedCap: number
}

export interface RunWorkflowOptions extends Partial<RunRuntimeCaps> {
  nestingDepth?: number
  runId?: string
  script: string
  args?: unknown
  /** The service already normalized args and applied any launch-time defaults. */
  argsPrepared?: boolean
  host: WorkflowHost
  signal?: AbortSignal
  isSuspended?: () => boolean
  runtimeReadyGate?: Promise<void>
  onReattachHorizon?: () => void
  redact?: (text: string) => string
  onEvent?: (event: WorkflowRuntimeEvent) => void
  journal?: {
    entries?: readonly WorkflowJournalEntry[]
    copyReplayResults?: boolean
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

interface WorkerCallMetaBase {
  ambientPhaseIndex?: number
  ambientPhaseTitle?: string
  scopePrefix?: string
}

type WorkerScopedPayloadBase = WorkerCallMetaBase & JournalScope

export interface WorkerAgentCallPayload extends WorkerScopedPayloadBase {
  workflowRootPath: string
  prompt: unknown
  opts: unknown
  withMeta?: boolean
  goalMode?: boolean
}

export interface WorkerActionCallPayload extends WorkerScopedPayloadBase {
  depth: number
  actionId: unknown
  input: unknown
  opts: unknown
  withMeta?: boolean
}

export interface WorkerSleepCallPayload extends WorkerScopedPayloadBase {
  ms: unknown
  opts: unknown
}

export interface WorkerWorkflowCallPayload extends WorkerCallMetaBase, Partial<JournalScope> {
  ref: WorkflowScriptRef
  args?: unknown
  opts?: unknown
}

export type WorkerMessage =
  | {
      type: 'progress'
      entries: Array<{ type: 'workflow_phase'; index: number; title: string } | { type: 'workflow_log'; message: string }>
    }
  | { type: 'call'; callId: number; method: 'agent'; payload: WorkerAgentCallPayload }
  | { type: 'call'; callId: number; method: 'action'; payload: WorkerActionCallPayload }
  | { type: 'call'; callId: number; method: 'sleep'; payload: WorkerSleepCallPayload }
  | { type: 'call'; callId: number; method: 'workflow'; payload: WorkerWorkflowCallPayload }
  | { type: 'complete'; value?: unknown }
  | { type: 'error'; message: string; stack?: string }
