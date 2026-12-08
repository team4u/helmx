/**
 * dsl/runtime.ts — Host-side entry of the deterministic workflow runner (`runWorkflow`):
 * `Semaphore`, `settleInflightNodes`, bounded progress timeline ring, worker lifecycle,
 * abort/suspend settlement, action/sleep/nested-node-script execution, and dispatch to `agent-execute.ts`.
 */
import { Worker } from 'node:worker_threads'
import { errorMessageOf } from '@helmx/protocol'
import type { WorkflowNodeState, WorkflowProgressEntry } from '../../contracts.js'
import {
  assertBoundarySafe,
  defaultWorkflowConcurrency,
  MAX_SCRIPT_LENGTH,
  normalizeWorkflowArgs,
  readCallScope,
  redactPlainValue,
  ScriptCallOptionError,
  unawaitedLaunchMessage,
  validateActionCallOptions,
  validateNodeWorkflowCallOptions,
  validateScript,
  validateSleepCallOptions,
  validateWorkflowInputArgs,
  WORKFLOW_ACTION_CAP,
  WORKFLOW_AGENT_CAP,
  WORKFLOW_ITEM_CAP,
  WORKFLOW_NESTED_CAP,
  WORKFLOW_TIMELINE_CAP,
  WorkflowRuntimeError,
  type ValidatedActionCall,
  type ValidatedNodeWorkflowCallOptions,
  type ValidatedSleepCall,
} from './boundary.js'
import {
  actionJournalKey,
  journalCoordKey,
  JournalReplay,
  JournalWriteError,
  nodeScriptJournalKey,
  sleepJournalKey,
} from './journal.js'
import { handleAgentCall } from './agent-execute.js'
import type {
  JournalScope,
  JournalWriteInput,
  RunWorkflowOptions,
  WorkerActionCallPayload,
  WorkerMessage,
  WorkerSleepCallPayload,
  WorkerWorkflowCallPayload,
  WorkflowJournalEntry,
  WorkflowRunResult,
} from './types.js'
import { WORKER_SOURCE } from './worker-source.js'

/** Counting semaphore bounding concurrent host-side calls of one workflow run. */
export class Semaphore {
  private available: number
  private readonly waiters: Array<() => void> = []

  constructor(permits: number) {
    this.available = Math.max(1, permits)
  }

  acquire(): Promise<void> {
    if (this.available > 0) {
      this.available--
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve)
    })
  }

  release(): void {
    const next = this.waiters.shift()
    if (next !== undefined) next()
    else this.available++
  }

  drain(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters.shift()
      if (next !== undefined) next()
    }
  }
}

export interface CompletedChild {
  agentId: string
  label: string
  agentType: string
  workflowRootPath: string
  model?: string
  isolation?: 'worktree'
  resumeRef?: string
  replayed?: true
}

export type RecordAgentAttempt = (
  entry: Omit<Extract<JournalWriteInput, { type: 'agent' }>, 'type' | 'seq' | 'scopePath' | 'scopeCallIndex'>,
) => Promise<void>

type ActionJournalPayload =
  | Omit<Extract<JournalWriteInput, { type: 'action' }>, 'scopePath' | 'scopeCallIndex'>
  | Omit<Extract<JournalWriteInput, { type: 'action_started' }>, 'scopePath' | 'scopeCallIndex'>

export interface RuntimeSharedContext {
  options: RunWorkflowOptions
  host: RunWorkflowOptions['host']
  redactText: (text: string) => string
  semaphore: Semaphore
  replay: JournalReplay
  inheritedEntries?: ReadonlySet<WorkflowJournalEntry>
  inPlaceResume: boolean
  retryFailedCalls: boolean
  appendJournal: NonNullable<RunWorkflowOptions['journal']>['append']
  agentCap: number
  actionCap: number
  nodesByIndex: Map<number, WorkflowNodeState>
  inflightAgents: Set<string>
  inflightActions: Set<Promise<void>>
  inflightActionWrites: Set<Promise<void>>
  completedByLabel: Map<string, CompletedChild>
  openLaunches: Map<number, string>
  nodeIndexByCallId: Map<number, number>
  pendingNativeReattaches: Set<string>
  isAborted: () => boolean
  isWorkerStopped: () => boolean
  isSettled: () => boolean
  isSuspended: () => boolean
  nextCallIndex: () => number
  agentCount: () => number
  incrementAgentCount: () => void
  actionCount: () => number
  incrementActionCount: () => void
  incrementReplayedCount: () => void
  emitNode: (index: number, node: WorkflowNodeState) => void
  recordAgentBestEffort: (entry: JournalWriteInput) => Promise<void>
  respond: (callId: number, ok: boolean, value?: unknown, error?: string, fatal?: boolean) => void
  enterReadyGate: () => void
  leaveReadyGate: () => void
  enterNativeReattachSetup: () => void
  leaveNativeReattachSetup: () => void
  fireReattachHorizon: () => void
}

export function respondWorkflowAborted(ctx: RuntimeSharedContext, callId: number): void {
  ctx.respond(callId, false, undefined, 'Workflow aborted.', true)
}

/**
 * Settles any remaining in-flight (`running` / `pending`) nodes when a workflow run terminates
 * non-completed (aborted, fatal error, or unrecoverable crash recovery), preserving already-settled
 * nodes and `startedAt`-based `durationMs` without synthesizing bogus durations for `pending` nodes.
 */
export function settleInflightNodes(
  nodes: readonly WorkflowNodeState[],
  settlement: { status: 'aborted' | 'failed'; settledAt: number; error?: string },
): WorkflowNodeState[] {
  const { status, settledAt, error } = settlement
  return nodes.map((node) => {
    if (node.status !== 'running' && node.status !== 'pending') return node
    const durationMs = node.startedAt !== undefined ? Math.max(0, settledAt - node.startedAt) : undefined
    return {
      ...node,
      status,
      settledAt,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(error !== undefined ? { error } : {}),
    }
  })
}

export async function waitReadyGate(
  gate: Promise<void> | undefined,
  onEnter: () => void,
  onLeave: () => void,
): Promise<void> {
  if (gate === undefined) return
  onEnter()
  try {
    await gate
  } finally {
    onLeave()
  }
}

function createTimelineBuffer(timelineCap: number, onEvent: RunWorkflowOptions['onEvent']) {
  const ring: Array<WorkflowProgressEntry | undefined> = []
  let head = 0
  let size = 0
  return {
    emit(entry: WorkflowProgressEntry) {
      if (size < timelineCap) {
        ring.push(entry)
        size++
      } else {
        ring[head] = entry
        head = (head + 1) % timelineCap
      }
      if (entry.kind === 'phase') {
        onEvent?.({ type: 'phase', index: entry.index, title: entry.title, at: entry.at })
      } else {
        onEvent?.({ type: 'log', message: entry.message, at: entry.at })
      }
    },
    snapshot(): WorkflowProgressEntry[] {
      if (size < timelineCap || head === 0) return ring.slice(0, size) as WorkflowProgressEntry[]
      return [
        ...(ring.slice(head) as WorkflowProgressEntry[]),
        ...(ring.slice(0, head) as WorkflowProgressEntry[]),
      ]
    },
  }
}

async function acquirePermitForCall(ctx: RuntimeSharedContext, callId: number): Promise<boolean> {
  await waitReadyGate(ctx.options.runtimeReadyGate, ctx.enterReadyGate, ctx.leaveReadyGate)
  if (ctx.isAborted() || ctx.isWorkerStopped()) {
    respondWorkflowAborted(ctx, callId)
    return false
  }
  await ctx.semaphore.acquire()
  if (ctx.isAborted() || ctx.isWorkerStopped()) {
    ctx.semaphore.release()
    respondWorkflowAborted(ctx, callId)
    return false
  }
  return true
}

function hostActionContext(ctx: RuntimeSharedContext, index: number): { index: number; signal?: AbortSignal } {
  const signal = ctx.options.signal
  return { index, ...(signal !== undefined ? { signal } : {}) }
}

interface ActionCallParams {
  callId: number
  index: number
  scope: JournalScope
  key: string
  opts: ValidatedActionCall
  withMeta?: boolean
  node: WorkflowNodeState
  recordAction: (entry: ActionJournalPayload) => Promise<void> | void
}

async function executeAndJournalAction(ctx: RuntimeSharedContext, params: ActionCallParams): Promise<void> {
  if (!(await acquirePermitForCall(ctx, params.callId))) return
  try {
    const { callId, index, key, opts, node, recordAction } = params
    let prepared: { pluginId: string; actionId: string; idempotent?: boolean } | undefined
    if (ctx.host.prepareAction !== undefined) {
      try {
        prepared = await ctx.host.prepareAction(opts.actionId, opts.input, hostActionContext(ctx, index))
      } catch (error) {
        if (ctx.isAborted() || ctx.isWorkerStopped()) {
          respondWorkflowAborted(ctx, callId)
          return
        }
        const errMsg = ctx.redactText(errorMessageOf(error))
        try {
          await recordAction({ type: 'action', index, key, ok: false, idempotent: true, error: errMsg })
        } catch (jErr) {
          ctx.respond(callId, false, undefined, `workflow_action_uncertain: ${errorMessageOf(jErr)}`, true)
          return
        }
        const at = Date.now()
        Object.assign(node, { status: 'failed' as const, startedAt: at, settledAt: at, durationMs: 0, error: errMsg })
        ctx.emitNode(index, node)
        if (params.withMeta === true) ctx.respond(callId, true, { ok: false, output: null, error: errMsg })
        else ctx.respond(callId, false, undefined, errMsg, false)
        return
      }
    }
    if (ctx.isAborted() || ctx.isWorkerStopped()) {
      respondWorkflowAborted(ctx, callId)
      return
    }

    const effectiveIdempotent = opts.idempotent ?? prepared?.idempotent === true
    const startedAt = Date.now()
    try {
      await recordAction({
        type: 'action_started',
        index,
        key,
        ...(effectiveIdempotent ? { idempotent: true } : {}),
      })
    } catch (error) {
      ctx.respond(callId, false, undefined, `workflow_action_uncertain: ${errorMessageOf(error)}`, true)
      return
    }
    if (ctx.isAborted() || ctx.isWorkerStopped()) return

    node.status = 'running'
    node.startedAt = startedAt
    ctx.emitNode(index, node)

    const actionTask = (async () => {
      let outcome: { ok: true; result: unknown } | { ok: false; error: string }
      try {
        const invoked = await ctx.host.invokeAction(opts.actionId, opts.input, hostActionContext(ctx, index))
        assertBoundarySafe(invoked.result, `action('${opts.actionId}') result`, false)
        outcome = { ok: true, result: invoked.result }
      } catch (error) {
        outcome = { ok: false, error: ctx.redactText(errorMessageOf(error)) }
      } finally {
        ctx.openLaunches.delete(callId)
      }

      if (ctx.isSettled() || ((ctx.isSuspended() || ctx.isAborted()) && !outcome.ok)) return

      const finishedAt = Date.now()
      const writeTerminal = (async () => {
        await recordAction(
          outcome.ok
            ? {
                type: 'action',
                index,
                key,
                ok: true,
                result: redactPlainValue(outcome.result, ctx.redactText),
                ...(effectiveIdempotent ? { idempotent: true } : {}),
              }
            : {
                type: 'action',
                index,
                key,
                ok: false,
                error: outcome.error,
                ...(effectiveIdempotent ? { idempotent: true } : {}),
              },
        )
      })()
      ctx.inflightActionWrites.add(writeTerminal)
      try {
        await writeTerminal
      } catch (error) {
        const msg = errorMessageOf(error)
        ctx.respond(
          callId,
          false,
          undefined,
          outcome.ok
            ? `workflow_action_uncertain: action executed but its outcome could not be journaled (${msg}). The side effect may have happened; do not re-run blindly.`
            : `workflow_action_uncertain: action failed and the failure could not be journaled (${msg}).`,
          true,
        )
        return
      } finally {
        ctx.inflightActionWrites.delete(writeTerminal)
      }

      node.settledAt = finishedAt
      node.durationMs = finishedAt - startedAt
      node.status = outcome.ok ? 'done' : 'failed'
      if (outcome.ok) node.output = outcome.result
      else node.error = outcome.error
      ctx.emitNode(index, node)
      if (params.withMeta === true) {
        ctx.respond(
          callId,
          true,
          outcome.ok ? { ok: true, output: outcome.result ?? null } : { ok: false, output: null, error: outcome.error },
        )
      } else if (outcome.ok) {
        ctx.respond(callId, true, outcome.result ?? null)
      } else {
        ctx.respond(callId, false, undefined, outcome.error, false)
      }
    })()

    ctx.inflightActions.add(actionTask)
    try {
      await actionTask
    } finally {
      ctx.inflightActions.delete(actionTask)
    }
  } finally {
    ctx.semaphore.release()
  }
}

export async function runWorkflow(options: RunWorkflowOptions): Promise<WorkflowRunResult> {
  const { script, host } = options
  let normalizedArgs = normalizeWorkflowArgs(options.args)
  assertBoundarySafe(normalizedArgs, 'args', true)

  const inPlaceResume = options.journal?.inPlaceResume === true
  const { meta, body } = validateScript(script)
  if (meta.inputSchema !== undefined) {
    const checked = validateWorkflowInputArgs(meta.inputSchema, normalizedArgs, {
      applyDefaults: !inPlaceResume,
    })
    if (!checked.ok) throw new WorkflowRuntimeError(checked.message)
    normalizedArgs = checked.args
  }
  const agentCap = options.agentCap ?? WORKFLOW_AGENT_CAP
  const actionCap = options.actionCap ?? WORKFLOW_ACTION_CAP
  const timelineCap = Math.max(1, options.timelineCap ?? WORKFLOW_TIMELINE_CAP)
  const itemCap = options.itemCap ?? WORKFLOW_ITEM_CAP
  const semaphore = new Semaphore(options.concurrency ?? defaultWorkflowConcurrency())
  const redactText = options.redact ?? ((text: string) => text)

  const nodesByIndex = new Map<number, WorkflowNodeState>()
  const timeline = createTimelineBuffer(timelineCap, options.onEvent)
  const inflightAgents = new Set<string>()
  const inflightActions = new Set<Promise<void>>()
  const inflightActionWrites = new Set<Promise<void>>()
  const activeSleepWakeups = new Set<() => void>()
  const completedByLabel = new Map<string, CompletedChild>()
  const openLaunches = new Map<number, string>()
  const nodeIndexByCallId = new Map<number, number>()
  const journalIoErrors: string[] = []

  let callIndex = 0
  let agentCount = 0
  let actionCount = 0
  let replayedCount = 0
  let aborted = false
  let workerStopped = false
  let settled = false

  const journalEntries: readonly WorkflowJournalEntry[] = options.journal?.entries ?? []
  const inheritedEntries = options.journal?.inheritedEntries
  const retryFailedCalls = options.journal?.retryFailedCalls === true
  const appendJournal = options.journal?.append
  const replay = new JournalReplay(journalEntries)
  const isSuspended = () => options.isSuspended?.() === true

  const pendingNativeReattaches = new Set<string>(
    inPlaceResume
      ? replay
          .unsettledStartedAgents()
          .filter((e) => e.execution.conversationId !== undefined && e.execution.executionId === undefined)
          .map((e) => journalCoordKey(e, e.attempt ?? 1))
      : [],
  )
  let horizonFired = false
  let activeNativeReattachSetups = 0
  let waitingOnReadyGate = 0
  const fireReattachHorizon = (): void => {
    if (horizonFired) return
    horizonFired = true
    options.onReattachHorizon?.()
  }
  const checkQuiescentHorizon = (): void => {
    if (horizonFired || activeNativeReattachSetups > 0) return
    setImmediate(() => {
      if (!horizonFired && activeNativeReattachSetups === 0 && waitingOnReadyGate > 0 && openLaunches.size === waitingOnReadyGate) {
        fireReattachHorizon()
      }
    })
  }
  if (pendingNativeReattaches.size === 0) fireReattachHorizon()

  const recordAgentBestEffort = async (entry: JournalWriteInput): Promise<void> => {
    if (appendJournal === undefined) return
    try {
      await appendJournal(entry)
    } catch (error) {
      journalIoErrors.push(redactText(`journal ${entry.type} write failed: ${errorMessageOf(error)}`))
    }
  }

  const emitNode = (index: number, node: WorkflowNodeState): void => {
    if (settled) return
    const snapshot = { ...node }
    nodesByIndex.set(index, snapshot)
    options.onEvent?.({ type: 'node', node: snapshot })
  }

  const orderedNodes = (): WorkflowNodeState[] =>
    [...nodesByIndex.entries()].sort(([a], [b]) => a - b).map(([, n]) => n)

  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: {
      body,
      argsJson: normalizedArgs === undefined ? undefined : JSON.stringify(normalizedArgs),
      itemCap,
      nestedCap: options.nestedCap ?? WORKFLOW_NESTED_CAP,
    },
  })

  return await new Promise<WorkflowRunResult>((resolve) => {
    const respond = (callId: number, ok: boolean, value?: unknown, error?: string, fatal?: boolean): void => {
      openLaunches.delete(callId)
      const boundNodeIndex = nodeIndexByCallId.get(callId)
      nodeIndexByCallId.delete(callId)
      if (workerStopped) return
      const safeError = error === undefined ? undefined : redactText(error)
      if (fatal) {
        const fatalError = safeError ?? 'Fatal workflow error.'
        if (boundNodeIndex !== undefined) {
          const existing = nodesByIndex.get(boundNodeIndex)
          if (existing !== undefined && (existing.status === 'running' || existing.status === 'pending')) {
            const at = Date.now()
            emitNode(boundNodeIndex, {
              ...existing,
              status: 'failed',
              settledAt: at,
              ...(existing.startedAt !== undefined ? { durationMs: Math.max(0, at - existing.startedAt) } : {}),
              error: fatalError,
            })
          }
        }
        finish({ status: 'failed', error: fatalError })
        return
      }
      worker.postMessage({ type: 'response', callId, ok, value, error: safeError, fatal })
    }

    const finish = (
      result: Omit<WorkflowRunResult, 'meta' | 'nodes' | 'timeline' | 'agentCount' | 'replayedCount' | 'journalIoErrors'>,
    ): void => {
      if (workerStopped) return
      workerStopped = true
      fireReattachHorizon()
      options.signal?.removeEventListener('abort', onAbort)
      if (!isSuspended()) {
        for (const agentId of inflightAgents) host.abortAgent(agentId)
      }
      inflightAgents.clear()
      for (const wake of activeSleepWakeups) wake()
      activeSleepWakeups.clear()
      semaphore.drain()

      const finalizedResult =
        result.error !== undefined ? { ...result, error: redactText(result.error) } : result

      void (async () => {
        if (isSuspended() && inflightActions.size > 0) await Promise.allSettled([...inflightActions])
        while (inflightActionWrites.size > 0) await Promise.allSettled([...inflightActionWrites])
        settled = true
        await worker.terminate().catch(() => {})
        const nodes =
          !isSuspended() && finalizedResult.status !== 'completed'
            ? settleInflightNodes(orderedNodes(), {
                status: 'aborted',
                settledAt: Date.now(),
                ...(finalizedResult.status === 'killed' && finalizedResult.error !== undefined
                  ? { error: finalizedResult.error }
                  : {}),
              })
            : orderedNodes()
        resolve({
          ...finalizedResult,
          meta,
          nodes,
          timeline: timeline.snapshot(),
          agentCount,
          replayedCount,
          ...(journalIoErrors.length > 0 ? { journalIoErrors: [...journalIoErrors] } : {}),
        })
      })()
    }

    function onAbort(): void {
      aborted = true
      finish({ status: 'killed', error: isSuspended() ? 'Workflow suspended.' : 'Workflow aborted.' })
    }

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort()
        return
      }
      options.signal.addEventListener('abort', onAbort, { once: true })
    }

    const runtimeCtx: RuntimeSharedContext = {
      options,
      host,
      redactText,
      semaphore,
      replay,
      ...(inheritedEntries !== undefined ? { inheritedEntries } : {}),
      inPlaceResume,
      retryFailedCalls,
      appendJournal,
      agentCap,
      actionCap,
      nodesByIndex,
      inflightAgents,
      inflightActions,
      inflightActionWrites,
      completedByLabel,
      openLaunches,
      nodeIndexByCallId,
      pendingNativeReattaches,
      isAborted: () => aborted,
      isWorkerStopped: () => workerStopped,
      isSettled: () => settled,
      isSuspended,
      nextCallIndex: () => callIndex++,
      agentCount: () => agentCount,
      incrementAgentCount: () => {
        agentCount++
      },
      actionCount: () => actionCount,
      incrementActionCount: () => {
        actionCount++
      },
      incrementReplayedCount: () => {
        replayedCount++
      },
      emitNode,
      recordAgentBestEffort,
      respond,
      enterReadyGate: () => {
        waitingOnReadyGate++
        checkQuiescentHorizon()
      },
      leaveReadyGate: () => {
        waitingOnReadyGate--
      },
      enterNativeReattachSetup: () => {
        activeNativeReattachSetups++
      },
      leaveNativeReattachSetup: () => {
        activeNativeReattachSetups--
      },
      fireReattachHorizon,
    }

    const respondCallOptionError = (callId: number, error: unknown): void => {
      respond(
        callId,
        false,
        undefined,
        error instanceof ScriptCallOptionError ? error.message : errorMessageOf(error),
        !(error instanceof ScriptCallOptionError),
      )
    }

    const replayActionLikeEntry = async (params: {
      callId: number
      index: number
      key: string
      node: WorkflowNodeState
      effectiveIdempotent: boolean
      recordAction: (entry: ActionJournalPayload) => Promise<void> | void
      replayedEntry: Extract<WorkflowJournalEntry, { type: 'action' }>
      responseValue: unknown
    }): Promise<void> => {
      const { callId, index, key, node, effectiveIdempotent, recordAction, replayedEntry, responseValue } = params
      if (!inPlaceResume || inheritedEntries?.has(replayedEntry) === true) {
        try {
          await recordAction({
            type: 'action',
            index,
            key,
            ok: true,
            result: redactPlainValue(replayedEntry.result, redactText),
            ...(effectiveIdempotent ? { idempotent: true } : {}),
          })
        } catch (error) {
          const msg = error instanceof JournalWriteError ? error.message : String(error)
          respond(
            callId,
            false,
            undefined,
            `workflow journal replay bookkeeping failed; aborting to keep the run resumable: ${msg}`,
            true,
          )
          return
        }
      }
      replayedCount++
      const at = Date.now()
      Object.assign(node, {
        status: 'done' as const,
        cached: true,
        startedAt: at,
        settledAt: at,
        durationMs: 0,
        ...(replayedEntry.result !== undefined ? { output: replayedEntry.result } : {}),
      })
      emitNode(index, node)
      replay.consumeAction(replayedEntry)
      respond(callId, true, responseValue)
    }

    const handleActionCall = async (callId: number, payload: WorkerActionCallPayload): Promise<void> => {
      let opts: ValidatedActionCall
      try {
        opts = validateActionCallOptions(payload.actionId, payload.input, payload.opts)
      } catch (error) {
        respondCallOptionError(callId, error)
        return
      }
      const scope = readCallScope(payload)
      if (actionCount >= actionCap) {
        respond(callId, false, undefined, `Workflow exceeded its cap of ${actionCap} actions.`, true)
        return
      }
      const index = callIndex++
      actionCount++
      openLaunches.set(callId, opts.actionId)
      nodeIndexByCallId.set(callId, index)

      const node: WorkflowNodeState = {
        id: `action-${index}`,
        kind: 'action',
        status: 'pending',
        label: opts.label ?? opts.actionId,
        ...(payload.ambientPhaseIndex !== undefined ? { phaseIndex: payload.ambientPhaseIndex } : {}),
        ...(payload.ambientPhaseTitle !== undefined ? { phaseTitle: payload.ambientPhaseTitle } : {}),
      }
      emitNode(index, node)

      const recordAction = (entry: ActionJournalPayload) => appendJournal?.({ ...entry, ...scope })
      const key = actionJournalKey(opts.actionId, opts.input)
      const replayed = replay.match(scope, key, 'action')
      if (replayed.conflictError !== undefined) {
        respond(callId, false, undefined, replayed.conflictError, true)
        return
      }
      if (replayed.hit && replayed.entry?.type === 'action') {
        await replayActionLikeEntry({
          callId,
          index,
          key,
          node,
          effectiveIdempotent: opts.idempotent ?? replayed.entry.idempotent === true,
          recordAction,
          replayedEntry: replayed.entry,
          responseValue:
            payload.withMeta === true
              ? { ok: true, output: replayed.entry.result ?? null }
              : (replayed.entry.result ?? null),
        })
        return
      }
      await executeAndJournalAction(runtimeCtx, {
        callId,
        index,
        scope,
        key,
        opts,
        withMeta: payload.withMeta === true,
        node,
        recordAction,
      })
    }

    const handleSleepCall = async (callId: number, payload: WorkerSleepCallPayload): Promise<void> => {
      let opts: ValidatedSleepCall
      try {
        opts = validateSleepCallOptions(payload.ms, payload.opts)
      } catch (error) {
        respondCallOptionError(callId, error)
        return
      }
      const scope = readCallScope(payload)
      if (actionCount >= actionCap) {
        respond(callId, false, undefined, `Workflow exceeded its cap of ${actionCap} actions.`, true)
        return
      }
      const index = callIndex++
      actionCount++
      const defaultLabel =
        opts.ms < 1_000
          ? `sleep ${opts.ms}ms`
          : opts.ms % 1_000 === 0
            ? `sleep ${opts.ms / 1_000}s`
            : `sleep ${(opts.ms / 1_000).toFixed(1)}s`
      const label = opts.label ?? defaultLabel
      openLaunches.set(callId, label)
      nodeIndexByCallId.set(callId, index)

      const node: WorkflowNodeState = {
        id: `sleep-${index}`,
        kind: 'sleep',
        status: 'pending',
        label,
        ...(payload.ambientPhaseIndex !== undefined ? { phaseIndex: payload.ambientPhaseIndex } : {}),
        ...(payload.ambientPhaseTitle !== undefined ? { phaseTitle: payload.ambientPhaseTitle } : {}),
      }
      emitNode(index, node)

      const key = sleepJournalKey(opts.ms)
      const resumedStart = inPlaceResume ? replay.startedSleep(scope, key) : undefined
      if (resumedStart === undefined) {
        const replayed = replay.match(scope, key, 'sleep')
        if (replayed.conflictError !== undefined) {
          respond(callId, false, undefined, replayed.conflictError, true)
          return
        }
        if (replayed.hit && replayed.entry?.type === 'sleep') {
          if (!inPlaceResume || inheritedEntries?.has(replayed.entry) === true) {
            await recordAgentBestEffort({ type: 'sleep', ...scope, index, key, ok: true, durationMs: opts.ms })
          }
          replayedCount++
          const at = Date.now()
          Object.assign(node, { status: 'done' as const, cached: true, startedAt: at, settledAt: at, durationMs: 0 })
          emitNode(index, node)
          respond(callId, true, undefined)
          return
        }
      }

      await waitReadyGate(options.runtimeReadyGate, runtimeCtx.enterReadyGate, runtimeCtx.leaveReadyGate)
      if (aborted || workerStopped) {
        respondWorkflowAborted(runtimeCtx, callId)
        return
      }

      const startedAt = resumedStart?.startedAt ?? Date.now()
      const remainingMs =
        resumedStart !== undefined ? Math.max(0, resumedStart.startedAt + resumedStart.durationMs - Date.now()) : opts.ms
      if (resumedStart === undefined) {
        await recordAgentBestEffort({ type: 'sleep_started', ...scope, index, key, startedAt, durationMs: opts.ms })
      }
      if (aborted || workerStopped) {
        respondWorkflowAborted(runtimeCtx, callId)
        return
      }

      node.status = 'running'
      node.startedAt = startedAt
      emitNode(index, node)

      if (remainingMs > 0) {
        await new Promise<void>((resolveSleep) => {
          let done = false
          const finishWait = (): void => {
            if (done) return
            done = true
            clearTimeout(timer)
            activeSleepWakeups.delete(finishWait)
            resolveSleep()
          }
          const timer = setTimeout(finishWait, remainingMs)
          activeSleepWakeups.add(finishWait)
        })
      }

      if (settled || isSuspended() || aborted || workerStopped) {
        if (!isSuspended() && !workerStopped) respondWorkflowAborted(runtimeCtx, callId)
        return
      }

      await recordAgentBestEffort({ type: 'sleep', ...scope, index, key, ok: true, durationMs: opts.ms })
      const finishedAt = Date.now()
      Object.assign(node, { status: 'done' as const, settledAt: finishedAt, durationMs: Math.max(0, finishedAt - startedAt) })
      emitNode(index, node)
      respond(callId, true, undefined)
    }

    const executeNestedNodeScript = async (
      callId: number,
      payload: WorkerWorkflowCallPayload,
      childMeta: ReturnType<typeof validateScript>['meta'],
      scriptSource: string,
      effectiveArgs: unknown,
    ): Promise<void> => {
      let callOpts: ValidatedNodeWorkflowCallOptions
      try {
        callOpts = validateNodeWorkflowCallOptions(payload.opts)
      } catch (error) {
        respondCallOptionError(callId, error)
        return
      }
      const runNodeScript = host.runNodeScript?.bind(host)
      if (runNodeScript === undefined) {
        respond(callId, false, undefined, 'This workflow host cannot execute target-native node scripts.', false)
        return
      }
      const scope = readCallScope({
        scopePath: payload.scopePath ?? 'root',
        scopeCallIndex: payload.scopeCallIndex ?? 0,
      })
      if (actionCount >= actionCap) {
        respond(callId, false, undefined, `Workflow exceeded its cap of ${actionCap} actions.`, true)
        return
      }
      const index = callIndex++
      actionCount++
      const label = callOpts.label ?? childMeta.name
      openLaunches.set(callId, label)
      nodeIndexByCallId.set(callId, index)

      const node: WorkflowNodeState = {
        id: `script-${index}`,
        kind: 'script',
        status: 'pending',
        label,
        ...(callOpts.nodeId !== undefined ? { nodeId: callOpts.nodeId } : {}),
        ...(callOpts.cwd !== undefined ? { effectiveCwd: callOpts.cwd } : {}),
        ...(payload.ambientPhaseIndex !== undefined ? { phaseIndex: payload.ambientPhaseIndex } : {}),
        ...(payload.ambientPhaseTitle !== undefined ? { phaseTitle: payload.ambientPhaseTitle } : {}),
      }
      emitNode(index, node)

      const recordAction = (entry: ActionJournalPayload) => appendJournal?.({ ...entry, ...scope })
      const key = nodeScriptJournalKey({
        name: childMeta.name,
        script: scriptSource,
        args: effectiveArgs,
        nodeId: callOpts.nodeId,
        cwd: callOpts.cwd,
      })
      const replayed = replay.match(scope, key, 'action')
      if (replayed.conflictError !== undefined) {
        respond(callId, false, undefined, replayed.conflictError, true)
        return
      }
      const effectiveIdempotent = callOpts.idempotent ?? childMeta.idempotent ?? false
      if (replayed.hit && replayed.entry?.type === 'action') {
        await replayActionLikeEntry({
          callId,
          index,
          key,
          node,
          effectiveIdempotent,
          recordAction,
          replayedEntry: replayed.entry,
          responseValue: { kind: 'node', result: replayed.entry.result },
        })
        return
      }

      if (!(await acquirePermitForCall(runtimeCtx, callId))) return
      try {
        const startedAt = Date.now()
        try {
          await recordAction({
            type: 'action_started',
            index,
            key,
            ...(effectiveIdempotent ? { idempotent: true } : {}),
          })
        } catch (error) {
          respond(callId, false, undefined, `workflow_action_uncertain: ${errorMessageOf(error)}`, true)
          return
        }
        if (aborted || workerStopped) {
          respondWorkflowAborted(runtimeCtx, callId)
          return
        }
        node.status = 'running'
        node.startedAt = startedAt
        emitNode(index, node)

        const task = (async (): Promise<void> => {
          let outcome:
            | { ok: true; result: unknown; output?: string; nodeId?: string; effectiveCwd?: string }
            | { ok: false; error: string }
          try {
            const res = await runNodeScript({
              name: childMeta.name,
              script: scriptSource,
              args: effectiveArgs,
              ...(callOpts.nodeId !== undefined ? { nodeId: callOpts.nodeId } : {}),
              ...(callOpts.cwd !== undefined ? { cwd: callOpts.cwd } : {}),
              ...(callOpts.timeoutMs !== undefined
                ? { timeoutMs: callOpts.timeoutMs }
                : childMeta.timeoutMs !== undefined
                  ? { timeoutMs: childMeta.timeoutMs }
                  : {}),
              ...(options.signal !== undefined ? { signal: options.signal } : {}),
              onOutput: (snapshot) => {
                if (settled || aborted) return
                node.streamOutput = redactText(snapshot)
                emitNode(index, node)
              },
            })
            assertBoundarySafe(res.result, `workflow('${childMeta.name}') result`, true)
            outcome = {
              ok: true,
              result: redactPlainValue(res.result, redactText),
              ...(res.output !== undefined ? { output: redactText(res.output) } : {}),
              ...(res.nodeId !== undefined ? { nodeId: res.nodeId } : {}),
              ...(res.effectiveCwd !== undefined ? { effectiveCwd: res.effectiveCwd } : {}),
            }
          } catch (error) {
            outcome = { ok: false, error: redactText(errorMessageOf(error)) }
          } finally {
            openLaunches.delete(callId)
          }

          if (settled || ((isSuspended() || aborted) && !outcome.ok)) return

          const finishedAt = Date.now()
          const writeTerminal = (async () => {
            await recordAction(
              outcome.ok
                ? {
                    type: 'action',
                    index,
                    key,
                    ok: true,
                    result: outcome.result,
                    ...(effectiveIdempotent ? { idempotent: true } : {}),
                  }
                : {
                    type: 'action',
                    index,
                    key,
                    ok: false,
                    error: outcome.error,
                    ...(effectiveIdempotent ? { idempotent: true } : {}),
                  },
            )
          })()
          inflightActionWrites.add(writeTerminal)
          try {
            await writeTerminal
          } catch (error) {
            const msg = errorMessageOf(error)
            respond(
              callId,
              false,
              undefined,
              outcome.ok
                ? `workflow_action_uncertain: node script executed but its outcome could not be journaled (${msg}). The side effect may have happened; do not re-run blindly.`
                : `workflow_action_uncertain: node script failed and the failure could not be journaled (${msg}).`,
              true,
            )
            return
          } finally {
            inflightActionWrites.delete(writeTerminal)
          }

          node.settledAt = finishedAt
          node.durationMs = Math.max(0, finishedAt - startedAt)
          if (outcome.ok) {
            node.status = 'done'
            if (outcome.nodeId !== undefined) node.nodeId = outcome.nodeId
            if (outcome.effectiveCwd !== undefined) node.effectiveCwd = outcome.effectiveCwd
            if (outcome.output !== undefined) node.streamOutput = outcome.output
            if (outcome.result !== undefined) node.output = outcome.result
            emitNode(index, node)
            respond(callId, true, { kind: 'node', result: outcome.result })
          } else {
            node.status = 'failed'
            node.error = outcome.error
            emitNode(index, node)
            respond(callId, false, undefined, outcome.error, false)
          }
        })()

        inflightActions.add(task)
        try {
          await task
        } finally {
          inflightActions.delete(task)
        }
      } finally {
        semaphore.release()
      }
    }

    const handleLoadWorkflow = async (callId: number, payload: WorkerWorkflowCallPayload): Promise<void> => {
      const loadWorkflow = host.loadWorkflow?.bind(host)
      if (loadWorkflow === undefined) {
        respond(callId, false, undefined, 'This workflow host cannot run nested workflows.', true)
        return
      }
      const ref = payload.ref
      const sourceCount =
        (ref?.name !== undefined ? 1 : 0) +
        (ref?.script !== undefined ? 1 : 0) +
        (ref?.scriptPath !== undefined ? 1 : 0) +
        (ref?.skill !== undefined ? 1 : 0)
      if (sourceCount !== 1) {
        respond(callId, false, undefined, 'workflow() requires exactly one of name, script, scriptPath, or skill.', false)
        return
      }
      let source
      if (ref.script !== undefined) {
        if (typeof ref.script !== 'string' || ref.script.trim() === '') {
          respond(callId, false, undefined, 'workflow({ script }) requires a non-empty string.', false)
          return
        }
        if (ref.script.length > MAX_SCRIPT_LENGTH) {
          respond(callId, false, undefined, `workflow({ script }) is ${ref.script.length} chars, over the cap of ${MAX_SCRIPT_LENGTH}.`, false)
          return
        }
        source = { ok: true as const, script: ref.script }
      } else {
        try {
          source = await loadWorkflow(ref)
        } catch (error) {
          respond(callId, false, undefined, errorMessageOf(error), false)
          return
        }
      }
      if (!source.ok) {
        respond(callId, false, undefined, source.message, false)
        return
      }
      try {
        const child = validateScript(source.script)
        let effectiveArgs = payload.args
        let hasArgs = false
        if (child.meta.inputSchema !== undefined) {
          const checked = validateWorkflowInputArgs(child.meta.inputSchema, payload.args)
          if (!checked.ok) {
            respond(callId, false, undefined, checked.message, false)
            return
          }
          effectiveArgs = checked.args
          hasArgs = true
        }
        if (child.meta.runtime === 'node') {
          await executeNestedNodeScript(callId, payload, child.meta, source.script, effectiveArgs)
          return
        }
        if (payload.opts !== undefined) {
          respond(
            callId,
            false,
            undefined,
            'workflow(ref, args, opts): opts is only supported when calling a `runtime: "node"` script.',
            false,
          )
          return
        }
        respond(
          callId,
          true,
          hasArgs
            ? { kind: 'workflow', name: child.meta.name, body: child.body, hasArgs: true, args: effectiveArgs }
            : { kind: 'workflow', name: child.meta.name, body: child.body, hasArgs: false },
        )
      } catch (error) {
        respond(callId, false, undefined, errorMessageOf(error), false)
      }
    }

    worker.on('message', (message: WorkerMessage) => {
      if (workerStopped) return
      switch (message.type) {
        case 'progress': {
          const now = Date.now()
          for (const entry of message.entries) {
            timeline.emit(
              entry.type === 'workflow_phase'
                ? { at: now, kind: 'phase', index: entry.index, title: entry.title }
                : { at: now, kind: 'log', message: entry.message },
            )
          }
          break
        }
        case 'call': {
          const run =
            message.method === 'workflow'
              ? handleLoadWorkflow(message.callId, message.payload)
              : message.method === 'action'
                ? handleActionCall(message.callId, message.payload)
                : message.method === 'sleep'
                  ? handleSleepCall(message.callId, message.payload)
                  : handleAgentCall(runtimeCtx, message.callId, message.payload)
          void run.catch((error: unknown) => {
            finish({ status: 'failed', error: errorMessageOf(error) })
          })
          break
        }
        case 'complete': {
          const unawaited = [...openLaunches.values()]
          if (unawaited.length > 0) {
            finish({ status: 'failed', error: unawaitedLaunchMessage(unawaited) })
            break
          }
          finish({
            status: 'completed',
            ...(message.resultJson === undefined ? {} : { value: JSON.parse(message.resultJson) }),
          })
          break
        }
        case 'error':
          finish({ status: 'failed', error: message.message })
          break
      }
    })

    worker.on('error', (error) => {
      finish({ status: 'failed', error: errorMessageOf(error) })
    })
    worker.on('exit', () => {
      finish({ status: 'failed', error: 'Workflow worker exited before completing.' })
    })
  })
}
