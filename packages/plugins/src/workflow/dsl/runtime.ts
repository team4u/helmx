/**
 * dsl/runtime.ts — Host-side deterministic workflow runner (`runWorkflow`):
 * `Semaphore`, `settleInflightNodes`, and `WorkflowRunState` encapsulating run state,
 * timeline ring, node projection, WAL journaling, action/sleep/node-script execution,
 * worker lifecycle, and cancellation handling.
 */
import { Worker } from 'node:worker_threads'
import { errorMessageOf } from '@helmx/protocol'
import {
  encodeBoundedJson, MAX_PROGRESS_BYTES, MAX_RUN_NODES_BYTES, MAX_WORKER_MESSAGE_BYTES, MAX_WORKER_TRANSFER_BYTES,
  RUN_SETUP_TIMEOUT_MS, WorkflowBudgetError,
} from '../budgets.js'
import type { WorkflowNodeState, WorkflowProgressEntry } from '../../contracts.js'
import {
  assertBoundarySafe, defaultWorkflowConcurrency, MAX_SCRIPT_LENGTH, normalizeWorkflowArgs, omitUndefined,
  readCallScope, redactPlainValue, ScriptCallOptionError, unawaitedLaunchMessage, validateActionCallOptions,
  validateNodeWorkflowCallOptions, validateScript, validateSleepCallOptions, validateWorkflowInputArgs,
  WORKFLOW_ACTION_CAP, WORKFLOW_AGENT_CAP, WORKFLOW_ITEM_CAP, WORKFLOW_NESTED_CAP, WORKFLOW_TIMELINE_CAP,
  WorkflowRuntimeError, type ValidatedActionCall, type ValidatedNodeWorkflowCallOptions, type ValidatedSleepCall,
} from './boundary.js'
import {
  actionJournalKey, journalCoordKey, JournalReplay, JournalWriteError, nodeScriptJournalKey, sleepJournalKey,
} from './journal.js'
import { handleAgentCall } from './agent-execute.js'
import type {
  JournalScope, JournalWriteInput, RunWorkflowOptions, WorkerActionCallPayload, WorkerMessage,
  WorkerSleepCallPayload, WorkerWorkflowCallPayload, WorkflowHost, WorkflowJournalEntry, WorkflowMeta, WorkflowRunResult,
} from './types.js'
import { WORKER_SOURCE } from './worker-source.js'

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

type ActionJournalPayload =
  | Omit<Extract<JournalWriteInput, { type: 'action' }>, 'scopePath' | 'scopeCallIndex'>
  | Omit<Extract<JournalWriteInput, { type: 'action_started' }>, 'scopePath' | 'scopeCallIndex'>

type TaskOutcome<TExtra = undefined> = { ok: true; result: unknown; extra?: TExtra } | { ok: false; error: string }

interface JournaledActionSpec<TExtra = undefined> {
  callId: number; index: number; scope: JournalScope; key: string; node: WorkflowNodeState
  kindLabel: 'action' | 'node script'
  abortOnPostStartCancel?: boolean; redactJournalResult?: boolean; clampDuration?: boolean
  replayIdempotent: (entry: Extract<WorkflowJournalEntry, { type: 'action' }>) => boolean
  replayResponse: (result: unknown) => unknown
  prepare?: () => Promise<{ ok: true; effectiveIdempotent: boolean } | { ok: false }>
  execute: () => Promise<TaskOutcome<TExtra>>
  onSuccess: (result: unknown, extra: TExtra | undefined) => void
  onFailure: (error: string) => void
}

/** Settles remaining in-flight (`running`/`pending`) nodes on non-completed termination, preserving settled nodes. */
export function settleInflightNodes(
  nodes: readonly WorkflowNodeState[],
  settlement: { status: 'aborted' | 'failed'; settledAt: number; error?: string },
): WorkflowNodeState[] {
  const { status, settledAt, error } = settlement
  return nodes.map((node) => {
    if (node.status !== 'running' && node.status !== 'pending') return node
    const durationMs = node.startedAt !== undefined ? Math.max(0, settledAt - node.startedAt) : undefined
    return omitUndefined({ ...node, status, settledAt, durationMs, error })
  })
}

export class WorkflowRunState {
  readonly host: WorkflowHost
  readonly redactText: (text: string) => string
  readonly semaphore: Semaphore
  readonly replay: JournalReplay
  readonly inheritedEntries?: ReadonlySet<WorkflowJournalEntry>
  readonly inPlaceResume: boolean
  readonly retryFailedCalls: boolean
  readonly appendJournal: NonNullable<RunWorkflowOptions['journal']>['append']
  readonly agentCap: number
  readonly actionCap: number
  readonly nodesByIndex = new Map<number, WorkflowNodeState>()
  readonly inflightAgents = new Set<string>()
  readonly inflightActions = new Set<Promise<void>>()
  readonly inflightActionWrites = new Set<Promise<void>>()
  readonly activeSleepWakeups = new Set<() => void>()
  readonly completedByLabel = new Map<string, CompletedChild>()
  readonly openLaunches = new Map<number, string>()
  readonly nodeIndexByCallId = new Map<number, number>()
  readonly pendingNativeReattaches: Set<string>
  readonly journalIoErrors: string[] = []

  private readonly executionAbort = new AbortController()
  private readonly nodeSizes = new Map<number, number>()
  private retainedNodeBytes = 0
  private requestBytes = 0
  private responseBytes = 0
  private actionResultBytes = 0
  private progressBytes = 0
  private horizonTimer?: ReturnType<typeof setTimeout>
  private readonly timelineCap: number
  private readonly ring: Array<WorkflowProgressEntry | undefined> = []
  private ringHead = 0; private ringSize = 0; private callIndex = 0
  private horizonFired = false; private activeNativeReattachSetups = 0; private waitingOnReadyGate = 0
  private worker?: Worker; private resolveRun?: (result: WorkflowRunResult) => void

  agentCount = 0; actionCount = 0; replayedCount = 0
  aborted = false; workerStopped = false; settled = false

  private readonly boundOnAbort = (): void => {
    this.aborted = true
    this.finish({ status: 'killed', error: this.isSuspended() ? 'Workflow suspended.' : 'Workflow aborted.' })
  }

  constructor(readonly options: RunWorkflowOptions, readonly meta: WorkflowMeta) {
    this.host = options.host
    this.redactText = options.redact ?? ((text: string) => text)
    this.agentCap = options.agentCap ?? WORKFLOW_AGENT_CAP
    this.actionCap = options.actionCap ?? WORKFLOW_ACTION_CAP
    this.timelineCap = Math.max(1, options.timelineCap ?? WORKFLOW_TIMELINE_CAP)
    this.semaphore = new Semaphore(options.concurrency ?? defaultWorkflowConcurrency())
    this.inPlaceResume = options.journal?.inPlaceResume === true
    this.inheritedEntries = options.journal?.inheritedEntries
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
  shouldPersistReplay = (entry: WorkflowJournalEntry): boolean => !this.inPlaceResume || this.inheritedEntries?.has(entry) === true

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
    if (this.ringSize < this.timelineCap) { this.ring.push(entry); this.ringSize++ }
    else { this.ring[this.ringHead] = entry; this.ringHead = (this.ringHead + 1) % this.timelineCap }
    this.options.onEvent?.(
      entry.kind === 'phase'
        ? { type: 'phase', index: entry.index, title: entry.title, at: entry.at }
        : { type: 'log', message: entry.message, at: entry.at },
    )
  }

  private timelineSnapshot(): WorkflowProgressEntry[] {
    if (this.ringSize < this.timelineCap || this.ringHead === 0) return this.ring.slice(0, this.ringSize) as WorkflowProgressEntry[]
    return [...(this.ring.slice(this.ringHead) as WorkflowProgressEntry[]), ...(this.ring.slice(0, this.ringHead) as WorkflowProgressEntry[])]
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
    this.nodesByIndex.set(index, snapshot)
    this.options.onEvent?.({ type: 'node', node: snapshot })
  }

  private orderedNodes = (): WorkflowNodeState[] =>
    [...this.nodesByIndex.entries()].sort(([a], [b]) => a - b).map(([, n]) => n)

  async recordBestEffort(entry: JournalWriteInput): Promise<void> {
    if (this.appendJournal === undefined) return
    try { await this.appendJournal(entry) }
    catch (error) {
      if (error instanceof WorkflowBudgetError) this.fail(error)
      else if (this.journalIoErrors.length < 8) this.journalIoErrors.push(this.redactText(`journal ${entry.type} write failed: ${errorMessageOf(error).slice(0, 1024)}`))
    }
  }

  private recordAction = (scope: JournalScope, entry: ActionJournalPayload): Promise<void> | void =>
    this.appendJournal?.({ ...entry, ...scope })

  respond(callId: number, ok: boolean, value?: unknown, error?: string, fatal?: boolean): void {
    this.openLaunches.delete(callId)
    const boundNodeIndex = this.nodeIndexByCallId.get(callId)
    this.nodeIndexByCallId.delete(callId)
    if (this.workerStopped) return
    const safeError = error === undefined ? undefined : this.redactText(error.slice(0, 8192))
    if (fatal) {
      const fatalError = safeError ?? 'Fatal workflow error.'
      const existing = boundNodeIndex !== undefined ? this.nodesByIndex.get(boundNodeIndex) : undefined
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

  private allocateActionSlot(
    callId: number,
    kind: 'action' | 'sleep' | 'script',
    label: string,
    phase: { ambientPhaseIndex?: number; ambientPhaseTitle?: string },
    openName = label,
    extra?: Partial<WorkflowNodeState>,
  ): { index: number; node: WorkflowNodeState } | undefined {
    if (this.actionCount >= this.actionCap) {
      this.respondError(callId, `Workflow exceeded its cap of ${this.actionCap} actions.`, true)
      return undefined
    }
    const index = this.nextCallIndex()
    this.actionCount++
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
  private async runJournaledAction<TExtra = undefined>(spec: JournaledActionSpec<TExtra>): Promise<void> {
    const { callId, index, scope, key, node, kindLabel } = spec
    if (this.workerStopped) return
    const replayed = this.replay.match(scope, key, 'action')
    if (replayed.conflictError !== undefined) { this.respondError(callId, replayed.conflictError, true); return }
    if (replayed.hit && replayed.entry?.type === 'action') {
      const entry = replayed.entry
      if (this.shouldPersistReplay(entry)) {
        try {
          await this.recordAction(scope, {
            type: 'action', index, key, ok: true, result: redactPlainValue(entry.result, this.redactText),
            ...(spec.replayIdempotent(entry) ? { idempotent: true } : {}),
          })
        } catch (error) {
          if (error instanceof WorkflowBudgetError) { this.fail(error); return }
          const msg = error instanceof JournalWriteError ? error.message : String(error)
          this.respondError(callId, `workflow journal replay bookkeeping failed; aborting to keep the run resumable: ${msg}`, true)
          return
        }
      }
      this.replayedCount++
      const at = Date.now()
      Object.assign(node, omitUndefined({ status: 'done' as const, cached: true as const, startedAt: at, settledAt: at, durationMs: 0, output: entry.result }))
      this.emitNode(index, node)
      this.replay.consumeAction(entry)
      this.respond(callId, true, spec.replayResponse(entry.result))
      return
    }

    if (!(await this.acquireAgentPermit(callId, false)).ok) return
    try {
      const prep = spec.prepare ? await spec.prepare() : { ok: true as const, effectiveIdempotent: spec.replayIdempotent({} as Extract<WorkflowJournalEntry, { type: 'action' }>) }
      if (!prep.ok) return
      const idempotentTag = prep.effectiveIdempotent ? ({ idempotent: true } as const) : {}
      const startedAt = Date.now()
      try { await this.recordAction(scope, { type: 'action_started', index, key, ...idempotentTag }) }
      catch (error) {
        if (error instanceof WorkflowBudgetError) this.fail(error)
        else this.respondError(callId, `workflow_action_uncertain: ${errorMessageOf(error)}`, true)
        return
      }
      if (this.aborted || this.workerStopped) { if (spec.abortOnPostStartCancel) this.respondAborted(callId); return }

      node.status = 'running'; node.startedAt = startedAt
      this.emitNode(index, node)
      if (this.workerStopped) return

      const task = (async () => {
        let outcome: TaskOutcome<TExtra>
        let overBudget = false
        let journalResult: unknown
        try {
          outcome = await spec.execute()
          if (outcome.ok) {
            const json = encodeBoundedJson(outcome.result, MAX_WORKER_MESSAGE_BYTES, `${kindLabel} result`)
            this.actionResultBytes += json === undefined ? 0 : Buffer.byteLength(json)
            if (this.actionResultBytes > MAX_WORKER_TRANSFER_BYTES) throw new WorkflowBudgetError('cumulative action and node script result budget exhausted')
            journalResult = spec.redactJournalResult ? redactPlainValue(outcome.result, this.redactText) : outcome.result
            if (spec.redactJournalResult) encodeBoundedJson(journalResult, MAX_WORKER_MESSAGE_BYTES, `redacted ${kindLabel} result`)
          }
        } catch (error) {
          overBudget = error instanceof WorkflowBudgetError
          outcome = { ok: false, error: this.redactText(errorMessageOf(error).slice(0, 8192)) }
        }
        finally { this.openLaunches.delete(callId) }
        if (this.settled || ((this.isSuspended() || this.aborted) && !outcome.ok)) return

        const finishedAt = Date.now()
        const writeTerminal = Promise.resolve().then(() => this.recordAction(
          scope,
          outcome.ok
            ? { type: 'action', index, key, ok: true, result: journalResult, ...idempotentTag }
            : { type: 'action', index, key, ok: false, error: outcome.error, ...idempotentTag },
        ))
        this.inflightActionWrites.add(writeTerminal)
        try { await writeTerminal }
        catch (error) {
          const msg = errorMessageOf(error)
          this.respondError(
            callId,
            outcome.ok
              ? `workflow_action_uncertain: ${kindLabel} executed but its outcome could not be journaled (${msg}). The side effect may have happened; do not re-run blindly.`
              : `workflow_action_uncertain: ${kindLabel} failed and the failure could not be journaled (${msg}).`,
            true,
          )
          return
        } finally { this.inflightActionWrites.delete(writeTerminal) }

        node.settledAt = finishedAt
        node.durationMs = spec.clampDuration ? Math.max(0, finishedAt - startedAt) : finishedAt - startedAt
        if (outcome.ok) { node.status = 'done'; spec.onSuccess(outcome.result, outcome.extra) }
        else {
          node.status = 'failed'; node.error = outcome.error; this.emitNode(index, node)
          if (overBudget) this.finish({ status: 'failed', error: outcome.error })
          else spec.onFailure(outcome.error)
        }
      })()

      this.inflightActions.add(task)
      try { await task } finally { this.inflightActions.delete(task) }
    } finally { this.semaphore.release() }
  }

  private async handleActionCall(callId: number, payload: WorkerActionCallPayload): Promise<void> {
    let opts: ValidatedActionCall
    try { opts = validateActionCallOptions(payload.actionId, payload.input, payload.opts) }
    catch (error) { this.respondOptionError(callId, error); return }
    const scope = readCallScope(payload)
    const slot = this.allocateActionSlot(callId, 'action', opts.label ?? opts.actionId, payload, opts.actionId)
    if (slot === undefined) return
    const { index, node } = slot
    const withMeta = payload.withMeta === true
    const key = actionJournalKey(opts.actionId, opts.input)
    const actionCtx = omitUndefined({ index, signal: this.executionAbort.signal })

    await this.runJournaledAction({
      callId, index, scope, key, node, kindLabel: 'action', redactJournalResult: true,
      replayIdempotent: (entry) => opts.idempotent ?? entry.idempotent === true,
      replayResponse: (result) => (withMeta ? { ok: true, output: result ?? null } : (result ?? null)),
      prepare: async () => {
        let prepared: { idempotent?: boolean } | undefined
        if (this.host.prepareAction !== undefined) {
          try { prepared = await this.host.prepareAction(opts.actionId, opts.input, actionCtx) }
          catch (error) {
            if (this.aborted || this.workerStopped) { this.respondAborted(callId); return { ok: false } }
            const errMsg = this.redactText(errorMessageOf(error))
            try { await this.recordAction(scope, { type: 'action', index, key, ok: false, idempotent: true, error: errMsg }) }
            catch (jErr) { this.respondError(callId, `workflow_action_uncertain: ${errorMessageOf(jErr)}`, true); return { ok: false } }
            const at = Date.now()
            Object.assign(node, { status: 'failed' as const, startedAt: at, settledAt: at, durationMs: 0, error: errMsg })
            this.emitNode(index, node)
            if (withMeta) this.respond(callId, true, { ok: false, output: null, error: errMsg })
            else this.respondError(callId, errMsg, false)
            return { ok: false }
          }
        }
        if (this.aborted || this.workerStopped) { this.respondAborted(callId); return { ok: false } }
        return { ok: true, effectiveIdempotent: opts.idempotent ?? prepared?.idempotent === true }
      },
      execute: async () => {
        const invoked = await this.host.invokeAction(opts.actionId, opts.input, actionCtx)
        encodeBoundedJson(invoked.result, MAX_WORKER_MESSAGE_BYTES, 'action result')
        assertBoundarySafe(invoked.result, `action('${opts.actionId}') result`, false)
        return { ok: true, result: invoked.result }
      },
      onSuccess: (result) => {
        node.output = result
        this.emitNode(index, node)
        this.respond(callId, true, withMeta ? { ok: true, output: result ?? null } : (result ?? null))
      },
      onFailure: (error) => {
        if (withMeta) this.respond(callId, true, { ok: false, output: null, error })
        else this.respondError(callId, error, false)
      },
    })
  }

  private async handleSleepCall(callId: number, payload: WorkerSleepCallPayload): Promise<void> {
    let opts: ValidatedSleepCall
    try { opts = validateSleepCallOptions(payload.ms, payload.opts) }
    catch (error) { this.respondOptionError(callId, error); return }
    const scope = readCallScope(payload)
    const defaultLabel = opts.ms < 1_000 ? `sleep ${opts.ms}ms` : opts.ms % 1_000 === 0 ? `sleep ${opts.ms / 1_000}s` : `sleep ${(opts.ms / 1_000).toFixed(1)}s`
    const slot = this.allocateActionSlot(callId, 'sleep', opts.label ?? defaultLabel, payload)
    if (slot === undefined) return
    const { index, node } = slot
    const key = sleepJournalKey(opts.ms)

    const resumedStart = this.inPlaceResume ? this.replay.startedSleep(scope, key) : undefined
    if (resumedStart === undefined) {
      const replayed = this.replay.match(scope, key, 'sleep')
      if (replayed.conflictError !== undefined) { this.respondError(callId, replayed.conflictError, true); return }
      if (replayed.hit && replayed.entry?.type === 'sleep') {
        if (this.shouldPersistReplay(replayed.entry)) await this.recordBestEffort({ type: 'sleep', ...scope, index, key, ok: true, durationMs: opts.ms })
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
    if (remainingMs > 0) {
      await new Promise<void>((resolveSleep) => {
        let done = false
        const finishWait = (): void => { if (done) return; done = true; clearTimeout(timer); this.activeSleepWakeups.delete(finishWait); resolveSleep() }
        const timer = setTimeout(finishWait, remainingMs)
        this.activeSleepWakeups.add(finishWait)
      })
    }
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
    const slot = this.allocateActionSlot(callId, 'script', label, payload, label, omitUndefined({ nodeId: callOpts.nodeId, effectiveCwd: callOpts.cwd }))
    if (slot === undefined) return
    const { index, node } = slot
    const effectiveIdempotent = callOpts.idempotent ?? childMeta.idempotent ?? false
    const key = nodeScriptJournalKey({ name: childMeta.name, script: scriptSource, args: effectiveArgs, nodeId: callOpts.nodeId, cwd: callOpts.cwd })

    await this.runJournaledAction<{ output?: string; nodeId?: string; effectiveCwd?: string }>({
      callId, index, scope, key, node, kindLabel: 'node script', abortOnPostStartCancel: true, clampDuration: true,
      replayIdempotent: () => effectiveIdempotent,
      replayResponse: (result) => ({ kind: 'node', result }),
      execute: async () => {
        const res = await runNodeScript(omitUndefined({
          name: childMeta.name, script: scriptSource, args: effectiveArgs,
          nodeId: callOpts.nodeId, cwd: callOpts.cwd, timeoutMs: callOpts.timeoutMs ?? childMeta.timeoutMs, signal: this.executionAbort.signal,
          onOutput: (snapshot: string) => { if (!this.settled && !this.aborted) { node.streamOutput = this.redactText(snapshot); this.emitNode(index, node) } },
        }))
        encodeBoundedJson(res, MAX_WORKER_MESSAGE_BYTES, 'node script result')
        assertBoundarySafe(res.result, `workflow('${childMeta.name}') result`, true)
        return {
          ok: true, result: redactPlainValue(res.result, this.redactText),
          extra: omitUndefined({ output: res.output !== undefined ? this.redactText(res.output) : undefined, nodeId: res.nodeId, effectiveCwd: res.effectiveCwd }),
        }
      },
      onSuccess: (result, extra) => {
        if (extra?.nodeId !== undefined) node.nodeId = extra.nodeId
        if (extra?.effectiveCwd !== undefined) node.effectiveCwd = extra.effectiveCwd
        if (extra?.output !== undefined) node.streamOutput = extra.output
        if (result !== undefined) node.output = result
        this.emitNode(index, node)
        this.respond(callId, true, { kind: 'node', result })
      },
      onFailure: (error) => this.respondError(callId, error),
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
    if (!this.isSuspended()) for (const agentId of this.inflightAgents) this.host.abortAgent(agentId)
    this.inflightAgents.clear()
    for (const wake of this.activeSleepWakeups) wake()
    this.activeSleepWakeups.clear()
    this.semaphore.drain()

    const finalized = result.error !== undefined ? { ...result, error: this.redactText(result.error.slice(0, 8192)) } : result
    void (async () => {
      if (this.isSuspended() && this.inflightActions.size > 0) await Promise.allSettled([...this.inflightActions])
      while (this.inflightActionWrites.size > 0) await Promise.allSettled([...this.inflightActionWrites])
      this.settled = true
      await this.worker?.terminate().catch(() => {})
      const nodes = !this.isSuspended() && finalized.status !== 'completed'
        ? settleInflightNodes(this.orderedNodes(), omitUndefined({ status: 'aborted' as const, settledAt: Date.now(), error: finalized.status === 'killed' ? finalized.error : undefined }))
        : this.orderedNodes()
      this.resolveRun?.({
        ...finalized, meta: this.meta, nodes, timeline: this.timelineSnapshot(),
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
          body, argsJson: normalizedArgs === undefined ? undefined : JSON.stringify(normalizedArgs),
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
  let normalizedArgs = normalizeWorkflowArgs(options.args)
  encodeBoundedJson(normalizedArgs, MAX_WORKER_MESSAGE_BYTES, 'workflow args')
  assertBoundarySafe(normalizedArgs, 'args', true)
  const { meta, body } = validateScript(options.script)
  if (meta.inputSchema !== undefined) {
    const checked = validateWorkflowInputArgs(meta.inputSchema, normalizedArgs, {
      applyDefaults: options.journal?.inPlaceResume !== true,
    })
    if (!checked.ok) throw new WorkflowRuntimeError(checked.message)
    normalizedArgs = checked.args
  }
  encodeBoundedJson(normalizedArgs, MAX_WORKER_MESSAGE_BYTES, 'workflow args')
  return new WorkflowRunState(options, meta).run(body, normalizedArgs)
}
