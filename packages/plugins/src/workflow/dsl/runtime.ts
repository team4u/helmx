/**
 * dsl/runtime.ts — Host-side deterministic workflow runner (`runWorkflow`):
 * `Semaphore`, `settleInflightNodes`, and `WorkflowRunState` encapsulating run state,
 * timeline ring, node projection, WAL journaling, action/sleep/node-script execution,
 * worker lifecycle, and cancellation handling.
 */
import { PendingTasks, wakeAfter } from '../../task-lifetime.js'
import { RunProgress } from './progress.js'
import { Worker } from 'node:worker_threads'
import { assertPin, errorMessageOf, HelmxError, pinAction, validateOrThrow, type ReceiptRead } from '@helmx/protocol'
import {
  encodeBoundedJson, MAX_PROGRESS_BYTES, MAX_RUN_NODES_BYTES, MAX_WORKER_MESSAGE_BYTES, MAX_WORKER_TRANSFER_BYTES,
  RUN_SETUP_TIMEOUT_MS, WorkflowBudgetError,
} from '../budgets.js'
import type { WorkflowNodeState, WorkflowProgressEntry } from '../../contracts.js'
import {
  assertBoundarySafe, defaultWorkflowConcurrency, MAX_SCRIPT_LENGTH, normalizeWorkflowArgs, omitUndefined,
  readCallScope, redactPlainValue, ScriptCallOptionError, unawaitedLaunchMessage, validateActionCallOptions,
  validateNodeWorkflowCallOptions, validateSleepCallOptions, validateWorkflowInputArgs,
  WORKFLOW_ACTION_CAP, WORKFLOW_AGENT_CAP, WORKFLOW_ITEM_CAP, WORKFLOW_NESTED_CAP, WORKFLOW_TIMELINE_CAP,
  WorkflowRuntimeError, type ValidatedActionCall, type ValidatedNodeWorkflowCallOptions, type ValidatedSleepCall,
} from './boundary.js'
import { validateScript } from './meta.js'
import {
  actionJournalKey, journalCoordKey, JournalReplay, JournalWriteError, nodeScriptJournalKey, receiptDisclosure, sleepJournalKey,
} from './journal.js'
import { handleAgentCall } from './agent-execute.js'
import type {
  ActionBinding, JournalScope, JournalWriteInput, PreparedAction, RunWorkflowOptions, WorkerActionCallPayload, WorkerMessage,
  WorkerSleepCallPayload, WorkerWorkflowCallPayload, WorkflowHost, WorkflowMeta, WorkflowRunResult,
} from './types.js'
import { MAX_WORKFLOW_NESTING_DEPTH, WORKER_SOURCE } from './worker-source.js'

const MAX_JOURNAL_NODE_BYTES = 2 * MAX_WORKER_MESSAGE_BYTES

/** Counting semaphore bounding concurrent host-side calls of one workflow run. */
export class Semaphore {
  private available: number
  private readonly waiters: Array<() => void> = []

  constructor(permits: number) { this.available = Math.max(1, permits) }

  acquire(): Promise<void> {
    if (this.available > 0) { this.available--; return Promise.resolve() }
    return new Promise<void>((resolve) => { this.waiters.push(resolve) })
  }

  release(): void {
    const next = this.waiters.shift()
    if (next !== undefined) next()
    else this.available++
  }

  drain(): void { while (this.waiters.length > 0) this.waiters.shift()?.() }
}

export interface CompletedChild {
  agentId: string; label: string; agentType: string; workflowRootPath: string
  model?: string; isolation?: 'worktree'; resumeRef?: string; replayed?: true
}

interface CallSlot {
  index: number
  node: WorkflowNodeState
}

export class WorkflowRunState {
  readonly host: WorkflowHost
  readonly redactText: (text: string) => string
  readonly semaphore: Semaphore
  readonly replay: JournalReplay
  readonly inPlaceResume: boolean
  readonly retryFailedCalls: boolean
  readonly appendJournal: NonNullable<RunWorkflowOptions['journal']>['append']
  readonly agentCap: number
  readonly actionCap: number
  readonly inflightAgents = new Map<string, number>()
  readonly inflightActions = new PendingTasks()
  readonly inflightActionWrites = new PendingTasks()
  readonly activeSleepWakeups = new Set<() => void>()
  readonly completedByLabel = new Map<string, CompletedChild>()
  readonly openLaunches = new Map<number, string>()
  readonly nodeIndexByCallId = new Map<number, number>()
  readonly pendingNativeReattaches: Set<string>
  readonly journalIoErrors: string[] = []

  private readonly executionAbort = new AbortController()
  private readonly nodeSizes = new Map<number, number>()
  private retainedNodeBytes = 0
  private responseBytes = 0
  private actionResultBytes = 0
  private progressBytes = 0
  private horizonTimer?: ReturnType<typeof setTimeout>
  private callIndex = 0
  private horizonFired = false; private activeNativeReattachSetups = 0; private waitingOnReadyGate = 0
  private worker?: Worker; private resolveRun?: (result: WorkflowRunResult) => void

  agentCount = 0; actionCount = 0; replayedCount = 0
  aborted = false; workerStopped = false; settled = false

  private readonly boundOnAbort = (): void => {
    this.aborted = true
    this.finish({ status: 'killed', error: this.isSuspended() ? 'Workflow suspended.' : 'Workflow aborted.' })
  }

  constructor(readonly options: RunWorkflowOptions, readonly meta: WorkflowMeta, private readonly progress: RunProgress) {
    this.host = options.host
    this.redactText = options.redact ?? ((text: string) => text)
    this.agentCap = options.agentCap ?? WORKFLOW_AGENT_CAP
    this.actionCap = options.actionCap ?? WORKFLOW_ACTION_CAP
    this.semaphore = new Semaphore(options.concurrency ?? defaultWorkflowConcurrency())
    this.inPlaceResume = options.journal?.inPlaceResume === true
    this.retryFailedCalls = options.journal?.retryFailedCalls === true
    this.appendJournal = options.journal?.append
    this.replay = new JournalReplay(options.journal?.entries ?? [])
    this.pendingNativeReattaches = new Set(
      this.inPlaceResume
        ? this.replay
            .unsettledStartedAgents()
            .filter((e) => e.execution.conversationId !== undefined && e.execution.executionId === undefined)
            .map((e) => journalCoordKey(e, e.attempt ?? 1))
        : [],
    )
    if (this.pendingNativeReattaches.size === 0) this.fireReattachHorizon()
  }

  isSuspended = (): boolean => this.options.isSuspended?.() === true
  nextCallIndex = (): number => this.callIndex++
  shouldPersistReplay = (): boolean => this.options.journal?.copyReplayResults ?? !this.inPlaceResume

  fireReattachHorizon(): void {
    if (this.horizonFired) return
    this.horizonFired = true
    clearTimeout(this.horizonTimer)
    this.options.onReattachHorizon?.()
  }

  beginNativeReattach(coordKey: string, isNative: boolean): () => void {
    if (!isNative) return () => {}
    let resolved = false
    this.activeNativeReattachSetups++
    return () => {
      if (resolved) return
      resolved = true
      this.activeNativeReattachSetups--
      this.pendingNativeReattaches.delete(coordKey)
      if (this.pendingNativeReattaches.size === 0) this.fireReattachHorizon()
    }
  }

  async waitReadyGate(): Promise<void> {
    const gate = this.options.runtimeReadyGate
    if (gate === undefined) return
    this.waitingOnReadyGate++
    if (!this.horizonFired && this.activeNativeReattachSetups === 0) {
      setImmediate(() => {
        if (!this.horizonFired && this.activeNativeReattachSetups === 0 && this.waitingOnReadyGate > 0 && this.openLaunches.size === this.waitingOnReadyGate) {
          this.fireReattachHorizon()
        }
      })
    }
    try { await gate } finally { this.waitingOnReadyGate-- }
  }

  async acquireAgentPermit(callId: number, bypass: boolean): Promise<{ ok: true; acquired: boolean } | { ok: false }> {
    if (!bypass) await this.waitReadyGate()
    if (this.aborted || this.workerStopped) { this.respondAborted(callId); return { ok: false } }
    const acquired = !bypass
    if (acquired) await this.semaphore.acquire()
    if (this.aborted || this.workerStopped) {
      if (acquired) this.semaphore.release()
      this.respondAborted(callId)
      return { ok: false }
    }
    return { ok: true, acquired }
  }

  emitTimeline(entry: WorkflowProgressEntry): void {
    const bounded = entry.kind === 'phase'
      ? { ...entry, title: this.redactText(entry.title) }
      : { ...entry, message: this.redactText(entry.message) }
    this.progressBytes += Buffer.byteLength(bounded.kind === 'phase' ? bounded.title : bounded.message)
    if (this.progressBytes > MAX_PROGRESS_BYTES) {
      this.fail(new WorkflowBudgetError(`workflow progress exceeds ${MAX_PROGRESS_BYTES} bytes`))
      return
    }
    entry = bounded
    this.progress.append(entry)
    this.options.onEvent?.(
      entry.kind === 'phase'
        ? { type: 'phase', index: entry.index, title: entry.title, at: entry.at }
        : { type: 'log', message: entry.message, at: entry.at },
    )
  }

  nodeAt(index: number): WorkflowNodeState | undefined {
    return this.progress.nodeAt(index)
  }

  emitNode(index: number, node: WorkflowNodeState): void {
    if (this.workerStopped) return
    const snapshot = { ...node }
    try {
      const bytes = Buffer.byteLength(encodeBoundedJson(snapshot, MAX_JOURNAL_NODE_BYTES, 'workflow node')!)
      const total = this.retainedNodeBytes - (this.nodeSizes.get(index) ?? 0) + bytes
      if (total > MAX_RUN_NODES_BYTES) throw new WorkflowBudgetError(`workflow nodes exceed ${MAX_RUN_NODES_BYTES} bytes in total`)
      this.retainedNodeBytes = total
      this.nodeSizes.set(index, bytes)
    } catch (error) {
      this.fail(error)
      return
    }
    this.progress.setNode(index, snapshot)
    this.options.onEvent?.({ type: 'node', node: snapshot })
  }

  async recordBestEffort(entry: JournalWriteInput): Promise<void> {
    if (this.appendJournal === undefined) return
    try { await this.appendJournal(entry) }
    catch (error) {
      if (error instanceof WorkflowBudgetError) this.fail(error)
      else if (this.journalIoErrors.length < 8) this.journalIoErrors.push(this.redactText(`journal ${entry.type} write failed: ${errorMessageOf(error).slice(0, 1024)}`))
    }
  }

  respond(callId: number, ok: boolean, value?: unknown, error?: string, fatal?: boolean): void {
    this.openLaunches.delete(callId)
    const boundNodeIndex = this.nodeIndexByCallId.get(callId)
    this.nodeIndexByCallId.delete(callId)
    if (this.workerStopped) return
    const safeError = error === undefined ? undefined : this.redactText(error.slice(0, 8192))
    if (fatal) {
      const fatalError = safeError ?? 'Fatal workflow error.'
      const existing = boundNodeIndex !== undefined ? this.nodeAt(boundNodeIndex) : undefined
      if (existing !== undefined && (existing.status === 'running' || existing.status === 'pending')) {
        const at = Date.now()
        this.emitNode(boundNodeIndex!, omitUndefined({
          ...existing, status: 'failed' as const, settledAt: at,
          durationMs: existing.startedAt !== undefined ? Math.max(0, at - existing.startedAt) : undefined,
          error: fatalError,
        }))
      }
      this.finish({ status: 'failed', error: fatalError })
      return
    }
    const response = { type: 'response', callId, ok, value, error: safeError, fatal }
    try {
      this.responseBytes += Buffer.byteLength(encodeBoundedJson(response, MAX_WORKER_MESSAGE_BYTES, 'workflow host response')!)
      if (this.responseBytes > MAX_WORKER_TRANSFER_BYTES) throw new WorkflowBudgetError('workflow host response budget exhausted')
      this.worker?.postMessage(response)
    } catch (error) { this.fail(error) }
  }

  respondError = (callId: number, error: string, fatal = false): void => this.respond(callId, false, undefined, error, fatal)
  respondAborted = (callId: number): void => this.respondError(callId, 'Workflow aborted.', true)

  respondOptionError(callId: number, error: unknown): void {
    const isOpt = error instanceof ScriptCallOptionError
    this.respond(callId, false, undefined, isOpt ? error.message : errorMessageOf(error), !isOpt)
  }

  allocateSlot(
    callId: number,
    kind: 'action' | 'sleep' | 'script' | 'agent',
    label: string,
    phase: { ambientPhaseIndex?: number; ambientPhaseTitle?: string },
    openName = label,
    extra?: Partial<WorkflowNodeState>,
  ): CallSlot | undefined {
    const agent = kind === 'agent'
    const cap = agent ? this.agentCap : this.actionCap
    if ((agent ? this.agentCount : this.actionCount) >= cap) {
      this.respondError(callId, `Workflow exceeded its cap of ${cap} ${agent ? 'agents' : 'actions'}.`, true)
      return undefined
    }
    const index = this.nextCallIndex()
    if (agent) this.agentCount++
    else this.actionCount++
    this.openLaunches.set(callId, openName)
    this.nodeIndexByCallId.set(callId, index)
    const node: WorkflowNodeState = omitUndefined({
      id: `${kind}-${index}`, kind, status: 'pending' as const, label,
      ...extra, phaseIndex: phase.ambientPhaseIndex, phaseTitle: phase.ambientPhaseTitle,
    })
    this.emitNode(index, node)
    return { index, node }
  }

  /** Unified replay + permit + WAL `action_started`/`action` pipeline for `action()` and nested node scripts. */
  private async runJournaledAction(
    callId: number,
    { index, node }: CallSlot,
    scope: JournalScope,
    key: string,
    options: { idempotent?: boolean; withMeta?: boolean; prepare?: (expected?: ActionBinding, readResult?: boolean) => PreparedAction },
    execute: (binding: ActionBinding | 'node-script', commit: (result: unknown, reads?: readonly ReceiptRead[]) => Promise<void>) =>
      Promise<void | Pick<WorkflowNodeState, 'output' | 'streamOutput' | 'nodeId' | 'effectiveCwd'>>,
  ): Promise<void> {
    if (this.workerStopped) return
    const { prepare, withMeta } = options
    const coordinate = { index, key, ...scope }
    const script = node.kind === 'script'
    const kindLabel = script ? 'node script' : 'action'
    const deliveryFailed = (error: unknown) => {
      const code = error instanceof HelmxError ? error.code : 'delivery_denied'
      this.respondError(callId, `[workflow_delivery_failed] ${code}: ${kindLabel} completed but its result cannot be delivered`, true)
    }
    const deliver = (binding: ActionBinding | 'node-script', result: unknown, cached = false) => {
      if (this.workerStopped) return
      try {
        if (binding === 'node-script' ? !script : !prepare) throw new Error('Action binding mismatch')
        if (binding !== 'node-script' && prepare) {
          assertPin(binding.pin, pinAction(binding.manifest, binding.pin.version))
          assertBoundarySafe(result, 'action result', false)
          validateOrThrow(binding.manifest.outputSchema, result, 'Invalid recorded action output', 'contract_mismatch', 409)
          prepare(binding, true)
        }
        node.status = 'done'
        if (cached) { node.cached = true; this.replayedCount++ }
        if (result !== undefined) node.output = result
        this.emitNode(index, node)
        if (this.workerStopped) return
        // Synchronous event listeners can revoke access before the worker receives its response.
        if (binding !== 'node-script' && prepare) prepare(binding, true)
        this.respond(callId, true, script ? { kind: 'node', result } : withMeta ? { ok: true, output: result ?? null } : result ?? null)
      } catch (error) { deliveryFailed(error) }
    }
    const fail = (error: string, overBudget = false) => {
      node.status = 'failed'
      node.error = error
      this.emitNode(index, node)
      if (overBudget) this.finish({ status: 'failed', error })
      else if (withMeta) this.respond(callId, true, { ok: false, output: null, error })
      else this.respondError(callId, error)
    }
    const uncertain = (error: unknown) => this.respondError(callId, `workflow_action_uncertain: ${errorMessageOf(error)}`, true)
    const replayed = this.replay.match(scope, key, 'action')
    if (replayed.conflictError !== undefined) { this.respondError(callId, replayed.conflictError, true); return }
    if (replayed.hit && replayed.entry?.type === 'action') {
      const entry = replayed.entry
      if (entry.binding === 'preflight') return uncertain('Invalid preflight receipt')
      const result = redactPlainValue(entry.result, this.redactText)
      if (this.shouldPersistReplay()) {
        try {
          await this.appendJournal?.({
            type: 'action', ...coordinate, binding: entry.binding, ok: true, result,
            ...(entry.idempotent ? { idempotent: true } : {}),
          })
        } catch (error) {
          if (error instanceof WorkflowBudgetError) { this.fail(error); return }
          const msg = error instanceof JournalWriteError ? error.message : String(error)
          this.respondError(callId, `workflow journal replay bookkeeping failed; aborting to keep the run resumable: ${msg}`, true)
          return
        }
      }
      node.startedAt = node.settledAt = Date.now()
      node.durationMs = 0
      this.replay.consumeAction(entry)
      return deliver(entry.binding, result, true)
    }

    if (!(await this.acquireAgentPermit(callId, false)).ok) return
    try {
      let binding: ActionBinding | 'node-script' = 'node-script'
      let idempotent = options.idempotent
      if (prepare) {
        const previous = this.replay.history(scope)
        const expected = previous?.type === 'action' && typeof previous.binding === 'object' ? previous.binding : undefined
        try {
          const prepared = prepare(expected)
          binding = prepared.binding
          idempotent = prepared.idempotent && binding.manifest.idempotent === true && options.idempotent !== false
          if (this.options.redact && JSON.stringify(redactPlainValue(binding, this.redactText)) !== JSON.stringify(binding)) {
            throw new Error('Action contract contains a registered secret')
          }
        } catch (error) {
          if (this.aborted || this.workerStopped) return this.respondAborted(callId)
          const message = this.redactText(errorMessageOf(error))
          // A rejected retry must not overwrite the binding inherited from the previous run.
          if (expected) return this.respondError(callId, message, true)
          try { await this.appendJournal?.({ type: 'action', ...coordinate, binding: 'preflight', ok: false, idempotent: true, error: message }) }
          catch (writeError) { return uncertain(writeError) }
          node.startedAt = node.settledAt = Date.now()
          node.durationMs = 0
          return fail(message)
        }
        if (this.aborted || this.workerStopped) return this.respondAborted(callId)
      }
      const intent = { ...coordinate, binding, ...(idempotent ? { idempotent: true as const } : {}) }
      const startedAt = Date.now()
      try { await this.appendJournal?.({ type: 'action_started', ...intent }) }
      catch (error) {
        if (error instanceof WorkflowBudgetError) this.fail(error)
        else uncertain(error)
        return
      }
      if (this.aborted || this.workerStopped) { if (script) this.respondAborted(callId); return }

      node.status = 'running'; node.startedAt = startedAt
      this.emitNode(index, node)
      if (this.workerStopped) return

      const task = (async () => {
        type Receipt = { ok: true; result: unknown } | { ok: false; error: string }
        let completed = intent.binding
        const persist = (receipt: Receipt) => this.inflightActionWrites.track(Promise.resolve().then(() =>
          this.appendJournal?.({ type: 'action', ...intent, binding: completed, ...receipt })))
        let committing = false
        let committed = false
        let result: unknown
        // The host may still deny delivery after committing. Never append a second terminal row.
        const commit = async (output: unknown, reads: readonly ReceiptRead[] = []) => {
          if (committing || this.settled) throw new Error('Cannot accept this action receipt')
          committing = true
          const json = encodeBoundedJson(output, MAX_WORKER_MESSAGE_BYTES, `${kindLabel} result`)
          this.actionResultBytes += json === undefined ? 0 : Buffer.byteLength(json)
          if (this.actionResultBytes > MAX_WORKER_TRANSFER_BYTES) throw new WorkflowBudgetError('cumulative action and node script result budget exhausted')
          assertBoundarySafe(output, `${kindLabel} result`, script)
          result = script ? output : redactPlainValue(output, this.redactText)
          if (!script) encodeBoundedJson(result, MAX_WORKER_MESSAGE_BYTES, `redacted ${kindLabel} result`)
          if (intent.binding !== 'node-script') {
            if (this.options.redact && JSON.stringify(redactPlainValue(reads, this.redactText)) !== JSON.stringify(reads)) {
              throw new Error('Resource evidence contains a registered secret')
            }
            completed = { ...intent.binding, disclosure: receiptDisclosure(intent.binding, reads) }
          }
          await persist({ ok: true, result })
          committed = true
        }
        try {
          const update = await execute(intent.binding, commit)
          if (update) {
            await commit(update.output)
            Object.assign(node, update)
          }
          if (!committed) return uncertain('Host did not acknowledge the action receipt')
        } catch (error) {
          if (this.settled || this.aborted || this.isSuspended()) return
          if (committed) return deliveryFailed(error)
          if (committing) return uncertain(`${kindLabel} executed but its outcome could not be journaled (${errorMessageOf(error)}). The side effect may have happened; do not re-run blindly.`)
          const message = this.redactText(errorMessageOf(error).slice(0, 8192))
          if (error instanceof HelmxError && error.code === 'invalid_plugin_output') return uncertain('Host rejected action output after execution')
          try { await persist({ ok: false, error: message }) }
          catch (writeError) { return uncertain(writeError) }
          node.settledAt = Date.now()
          node.durationMs = node.settledAt - startedAt
          return fail(message, error instanceof WorkflowBudgetError)
        }
        node.settledAt = Date.now()
        node.durationMs = Math.max(0, node.settledAt - startedAt)
        deliver(completed, result)
      })()

      await this.inflightActions.track(task)
    } finally { this.semaphore.release() }
  }

  private async handleActionCall(callId: number, payload: WorkerActionCallPayload): Promise<void> {
    let opts: ValidatedActionCall
    try { opts = validateActionCallOptions(payload.actionId, payload.input, payload.opts) }
    catch (error) { this.respondOptionError(callId, error); return }
    const scope = readCallScope(payload)
    const slot = this.allocateSlot(callId, 'action', opts.label ?? opts.actionId, payload, opts.actionId)
    if (slot === undefined) return
    const key = actionJournalKey(opts.actionId, opts.input)
    if (!Number.isInteger(payload.depth) || payload.depth < (this.options.nestingDepth ?? 0) || payload.depth > MAX_WORKFLOW_NESTING_DEPTH) {
      throw new WorkflowRuntimeError('Invalid workflow action nesting depth')
    }
    const context = { index: slot.index, signal: this.executionAbort.signal, depth: payload.depth }
    const prepare = (expected?: ActionBinding, readResult?: boolean) => {
      if (!this.host.prepareAction) throw new Error('Action preparation is unavailable')
      return this.host.prepareAction(opts.actionId, opts.input, { ...context, expected, readResult })
    }
    const options = { prepare, idempotent: opts.idempotent, withMeta: payload.withMeta === true }
    await this.runJournaledAction(callId, slot, scope, key, options, async (binding, onCommitted) => {
      if (binding === 'node-script') throw new Error('Missing action binding')
      await this.host.invokeAction(opts.actionId, opts.input, { ...context, binding, onCommitted })
    })
  }

  private async handleSleepCall(callId: number, payload: WorkerSleepCallPayload): Promise<void> {
    let opts: ValidatedSleepCall
    try { opts = validateSleepCallOptions(payload.ms, payload.opts) }
    catch (error) { this.respondOptionError(callId, error); return }
    const scope = readCallScope(payload)
    const defaultLabel = opts.ms < 1_000 ? `sleep ${opts.ms}ms` : opts.ms % 1_000 === 0 ? `sleep ${opts.ms / 1_000}s` : `sleep ${(opts.ms / 1_000).toFixed(1)}s`
    const slot = this.allocateSlot(callId, 'sleep', opts.label ?? defaultLabel, payload)
    if (slot === undefined) return
    const { index, node } = slot
    const key = sleepJournalKey(opts.ms)

    const resumedStart = this.inPlaceResume ? this.replay.startedSleep(scope, key) : undefined
    if (resumedStart === undefined) {
      const replayed = this.replay.match(scope, key, 'sleep')
      if (replayed.conflictError !== undefined) { this.respondError(callId, replayed.conflictError, true); return }
      if (replayed.hit && replayed.entry?.type === 'sleep') {
        if (this.shouldPersistReplay()) await this.recordBestEffort({ type: 'sleep', ...scope, index, key, ok: true, durationMs: opts.ms })
        this.replayedCount++
        const at = Date.now()
        Object.assign(node, { status: 'done' as const, cached: true, startedAt: at, settledAt: at, durationMs: 0 })
        this.emitNode(index, node)
        this.respond(callId, true, undefined)
        return
      }
    }

    await this.waitReadyGate()
    if (this.aborted || this.workerStopped) { this.respondAborted(callId); return }
    const startedAt = resumedStart?.startedAt ?? Date.now()
    const remainingMs = resumedStart !== undefined ? Math.max(0, resumedStart.startedAt + resumedStart.durationMs - Date.now()) : opts.ms
    if (resumedStart === undefined) await this.recordBestEffort({ type: 'sleep_started', ...scope, index, key, startedAt, durationMs: opts.ms })
    if (this.aborted || this.workerStopped) { this.respondAborted(callId); return }

    node.status = 'running'; node.startedAt = startedAt
    this.emitNode(index, node)
    if (remainingMs > 0) await wakeAfter(this.activeSleepWakeups, remainingMs, { ref: true }).promise
    if (this.settled || this.isSuspended() || this.aborted || this.workerStopped) {
      if (!this.isSuspended() && !this.workerStopped) this.respondAborted(callId)
      return
    }
    await this.recordBestEffort({ type: 'sleep', ...scope, index, key, ok: true, durationMs: opts.ms })
    const finishedAt = Date.now()
    Object.assign(node, { status: 'done' as const, settledAt: finishedAt, durationMs: Math.max(0, finishedAt - startedAt) })
    this.emitNode(index, node)
    this.respond(callId, true, undefined)
  }

  private async executeNestedNodeScript(
    callId: number, payload: WorkerWorkflowCallPayload, childMeta: WorkflowMeta, scriptSource: string, effectiveArgs: unknown,
  ): Promise<void> {
    let callOpts: ValidatedNodeWorkflowCallOptions
    try { callOpts = validateNodeWorkflowCallOptions(payload.opts) }
    catch (error) { this.respondOptionError(callId, error); return }
    const runNodeScript = this.host.runNodeScript?.bind(this.host)
    if (runNodeScript === undefined) { this.respondError(callId, 'This workflow host cannot execute target-native node scripts.'); return }
    const scope = readCallScope({ scopePath: payload.scopePath ?? 'root', scopeCallIndex: payload.scopeCallIndex ?? 0 })
    const label = callOpts.label ?? childMeta.name
    const slot = this.allocateSlot(callId, 'script', label, payload, label, { nodeId: callOpts.nodeId, effectiveCwd: callOpts.cwd })
    if (slot === undefined) return
    const { index, node } = slot
    const idempotent = childMeta.idempotent === true && callOpts.idempotent !== false
    const request = { name: childMeta.name, script: scriptSource, args: effectiveArgs, nodeId: callOpts.nodeId, cwd: callOpts.cwd }
    const key = nodeScriptJournalKey(request)

    await this.runJournaledAction(callId, slot, scope, key, { idempotent }, async () => {
      const res = await runNodeScript(omitUndefined({
        ...request, timeoutMs: callOpts.timeoutMs ?? childMeta.timeoutMs, signal: this.executionAbort.signal,
        onOutput: (snapshot: string) => {
          if (this.settled || this.aborted) return
          node.streamOutput = this.redactText(snapshot)
          this.emitNode(index, node)
        },
      }))
      encodeBoundedJson(res, MAX_WORKER_MESSAGE_BYTES, 'node script result')
      assertBoundarySafe(res.result, `workflow('${childMeta.name}') result`, true)
      return omitUndefined({
        output: redactPlainValue(res.result, this.redactText),
        streamOutput: res.output !== undefined ? this.redactText(res.output) : undefined,
        nodeId: res.nodeId, effectiveCwd: res.effectiveCwd,
      })
    })
  }

  private async handleLoadWorkflow(callId: number, payload: WorkerWorkflowCallPayload): Promise<void> {
    const loadWorkflow = this.host.loadWorkflow?.bind(this.host)
    if (loadWorkflow === undefined) { this.respondError(callId, 'This workflow host cannot run nested workflows.', true); return }
    const ref = payload.ref
    const sourceCount = Number(ref?.name !== undefined) + Number(ref?.script !== undefined) + Number(ref?.scriptPath !== undefined) + Number(ref?.skill !== undefined)
    if (sourceCount !== 1) { this.respondError(callId, 'workflow() requires exactly one of name, script, scriptPath, or skill.'); return }
    let source
    if (ref.script !== undefined) {
      if (typeof ref.script !== 'string' || ref.script.trim() === '') { this.respondError(callId, 'workflow({ script }) requires a non-empty string.'); return }
      if (ref.script.length > MAX_SCRIPT_LENGTH) { this.respondError(callId, `workflow({ script }) is ${ref.script.length} chars, over the cap of ${MAX_SCRIPT_LENGTH}.`); return }
      source = { ok: true as const, script: ref.script }
    } else {
      try { source = await loadWorkflow(ref) } catch (error) { this.respondError(callId, errorMessageOf(error)); return }
    }
    if (this.workerStopped) return
    if (!source.ok) { this.respondError(callId, source.message); return }
    try {
      const child = validateScript(source.script)
      let effectiveArgs = payload.args
      let hasArgs = false
      if (child.meta.inputSchema !== undefined) {
        const checked = validateWorkflowInputArgs(child.meta.inputSchema, payload.args)
        if (!checked.ok) { this.respondError(callId, checked.message); return }
        effectiveArgs = checked.args; hasArgs = true
      }
      if (child.meta.runtime === 'node') { await this.executeNestedNodeScript(callId, payload, child.meta, source.script, effectiveArgs); return }
      if (payload.opts !== undefined) { this.respondError(callId, 'workflow(ref, args, opts): opts is only supported when calling a `runtime: "node"` script.'); return }
      this.respond(callId, true, hasArgs
        ? { kind: 'workflow', name: child.meta.name, body: child.body, hasArgs: true, args: effectiveArgs }
        : { kind: 'workflow', name: child.meta.name, body: child.body, hasArgs: false })
    } catch (error) { this.respondError(callId, errorMessageOf(error)) }
  }

  private handleMessage(message: WorkerMessage): void {
    if (this.workerStopped) return
    if (message.type === 'progress') {
      const now = Date.now()
      for (const e of message.entries) {
        if (this.workerStopped) break
        this.emitTimeline(e.type === 'workflow_phase' ? { at: now, kind: 'phase', index: e.index, title: e.title } : { at: now, kind: 'log', message: e.message })
      }
    } else if (message.type === 'call') {
      const run =
        message.method === 'workflow' ? this.handleLoadWorkflow(message.callId, message.payload)
          : message.method === 'action' ? this.handleActionCall(message.callId, message.payload)
          : message.method === 'sleep' ? this.handleSleepCall(message.callId, message.payload)
          : handleAgentCall(this, message.callId, message.payload)
      void run.catch((error: unknown) => this.fail(error))
    } else if (message.type === 'complete') {
      const unawaited = [...this.openLaunches.values()]
      if (unawaited.length > 0) this.finish({ status: 'failed', error: unawaitedLaunchMessage(unawaited) })
      else this.finish({ status: 'completed', ...(message.value === undefined ? {} : { value: message.value }) })
    } else if (message.type === 'error') {
      this.finish({ status: 'failed', error: message.message })
    }
  }

  fail(error: unknown): void { this.finish({ status: 'failed', error: errorMessageOf(error) }) }

  finish(result: Omit<WorkflowRunResult, 'meta' | 'nodes' | 'timeline' | 'agentCount' | 'replayedCount' | 'journalIoErrors'>): void {
    if (this.workerStopped) return
    this.workerStopped = true
    this.executionAbort.abort()
    this.fireReattachHorizon()
    this.options.signal?.removeEventListener('abort', this.boundOnAbort)
    if (!this.isSuspended()) for (const agentId of this.inflightAgents.keys()) this.host.abortAgent(agentId)
    this.inflightAgents.clear()
    for (const wake of this.activeSleepWakeups) wake()
    this.activeSleepWakeups.clear()
    this.semaphore.drain()

    const finalized = result.error !== undefined ? { ...result, error: this.redactText(result.error.slice(0, 8192)) } : result
    void (async () => {
      if (this.isSuspended() && this.inflightActions.size > 0) await this.inflightActions.drain()
      while (this.inflightActionWrites.size > 0) await this.inflightActionWrites.drain()
      this.settled = true
      await this.worker?.terminate().catch(() => {})
      if (!this.isSuspended() && finalized.status !== 'completed') {
        this.progress.settleInflight(omitUndefined({ status: 'aborted' as const, settledAt: Date.now(), error: finalized.status === 'killed' ? finalized.error : undefined }))
      }
      const { nodes, progress } = this.progress.snapshot()
      this.resolveRun?.({
        ...finalized, meta: this.meta, nodes: nodes ?? [], timeline: progress ?? [],
        agentCount: this.agentCount, replayedCount: this.replayedCount,
        ...(this.journalIoErrors.length > 0 ? { journalIoErrors: [...this.journalIoErrors] } : {}),
      })
    })()
  }

  run(body: string, normalizedArgs: unknown): Promise<WorkflowRunResult> {
    return new Promise<WorkflowRunResult>((resolve) => {
      this.resolveRun = resolve
      if (this.options.signal?.aborted) { this.boundOnAbort(); return }
      this.options.signal?.addEventListener('abort', this.boundOnAbort, { once: true })
      if (!this.horizonFired) {
        this.horizonTimer = setTimeout(() => this.finish({ status: 'failed', error: `[workflow_setup_timeout] Workflow did not reattach within ${RUN_SETUP_TIMEOUT_MS}ms.` }), RUN_SETUP_TIMEOUT_MS)
        this.horizonTimer.unref?.()
      }
      const worker = new Worker(WORKER_SOURCE, {
        eval: true,
        resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
        workerData: {
          body, argsJson: normalizedArgs === undefined ? undefined : JSON.stringify(normalizedArgs), depth: this.options.nestingDepth ?? 0,
          itemCap: this.options.itemCap ?? WORKFLOW_ITEM_CAP, nestedCap: this.options.nestedCap ?? WORKFLOW_NESTED_CAP,
        },
      })
      this.worker = worker
      worker.on('message', (message: string) => {
        if (this.workerStopped) return
        try { this.handleMessage(JSON.parse(message) as WorkerMessage) } catch (error) { this.fail(error) }
      })
      worker.on('error', (error: NodeJS.ErrnoException) => this.fail(
        error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? new WorkflowBudgetError('workflow worker exhausted its V8 heap limit') : error,
      ))
      worker.on('exit', () => this.finish({ status: 'failed', error: 'Workflow worker exited before completing.' }))
    })
  }
}

export async function runWorkflow(options: RunWorkflowOptions): Promise<WorkflowRunResult> {
  return runWorkflowWithProgress(options, new RunProgress(Math.max(1, options.timelineCap ?? WORKFLOW_TIMELINE_CAP)))
}

export async function runWorkflowWithProgress(options: RunWorkflowOptions, progress: RunProgress): Promise<WorkflowRunResult> {
  const argsPrepared = options.argsPrepared === true || options.journal?.inPlaceResume === true
  let normalizedArgs = argsPrepared ? options.args : normalizeWorkflowArgs(options.args)
  encodeBoundedJson(normalizedArgs, MAX_WORKER_MESSAGE_BYTES, 'workflow args')
  assertBoundarySafe(normalizedArgs, 'args', true)
  const { meta, body } = validateScript(options.script)
  if (meta.inputSchema !== undefined) {
    const checked = validateWorkflowInputArgs(meta.inputSchema, normalizedArgs, {
      applyDefaults: !argsPrepared,
    })
    if (!checked.ok) throw new WorkflowRuntimeError(checked.message)
    normalizedArgs = checked.args
  }
  encodeBoundedJson(normalizedArgs, MAX_WORKER_MESSAGE_BYTES, 'workflow args')
  return new WorkflowRunState(options, meta, progress).run(body, normalizedArgs)
}
