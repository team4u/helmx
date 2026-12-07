/**
 * dsl/runtime.ts — Host-side entry of the deterministic workflow runner (`runWorkflow`): worker
 * lifecycle, abort/suspend settlement, the shared runtime context, and dispatch of worker calls to
 * the agent / action modules. Re-exports `Semaphore` for callers of the engine.
 *
 * The call pipeline lives in sibling modules: `agent-call-config.ts` (validation + identity),
 * `agent-replay.ts` (journal prefix replay), `agent-execute.ts` (live agent execution),
 * `action-execute.ts` (action execution + journaling); shared contract in `runtime-shared.ts`.
 */
import { Worker } from 'node:worker_threads'
import {
  assertBoundarySafe,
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
  WorkflowRuntimeError,
  MAX_SCRIPT_LENGTH,
  WORKFLOW_ACTION_CAP,
  WORKFLOW_AGENT_CAP,
  WORKFLOW_ITEM_CAP,
  WORKFLOW_NESTED_CAP,
  WORKFLOW_TIMELINE_CAP,
  defaultWorkflowConcurrency,
  type ValidatedActionCall,
  type ValidatedNodeWorkflowCallOptions,
  type ValidatedSleepCall,
} from './boundary.js'
import {
  JournalReplay,
  JournalWriteError,
  actionJournalKey,
  journalCoordKey,
  nodeScriptJournalKey,
  sleepJournalKey,
} from './journal.js'
import { Semaphore } from './semaphore.js'
import { createTimelineBuffer } from './timeline-buffer.js'
import { executeAndJournalAction } from './action-execute.js'
import { executeAndSettleAgent } from './agent-execute.js'
import { resolveAgentCallConfig } from './agent-call-config.js'
import { replayCachedSuccess, replayFailedAttempts } from './agent-replay.js'
import {
  errorMessageOf,
  respondWorkflowAborted,
  settleInflightNodes,
  waitReadyGate,
  type ActionJournalPayload,
  type CompletedChild,
  type RecordAgentAttempt,
  type RuntimeSharedContext,
} from './runtime-shared.js'
import type { WorkflowNodeState } from '../../contracts.js'
import type {
  JournalWriteInput,
  RunWorkflowOptions,
  WorkerActionCallPayload,
  WorkerAgentCallPayload,
  WorkerMessage,
  WorkerSleepCallPayload,
  WorkerWorkflowCallPayload,
  WorkflowJournalEntry,
  WorkflowRunResult,
} from './types.js'
import { WORKER_SOURCE } from './worker-source.js'

export { Semaphore }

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

      const finalize = async (): Promise<void> => {
        // Wait for any already-started actions during suspend() (or already-queued terminal writes)
        // before resolving and closing the journal writer (fixes suspend() dangling action_started).
        if (isSuspended() && inflightActions.size > 0) {
          await Promise.allSettled([...inflightActions])
        }
        while (inflightActionWrites.size > 0) {
          await Promise.allSettled([...inflightActionWrites])
        }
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
      }
      void finalize()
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

    const handleAgentCall = async (callId: number, payload: WorkerAgentCallPayload): Promise<void> => {
      const cfg = resolveAgentCallConfig(runtimeCtx, callId, payload)
      if (cfg === undefined) return
      const recordAttempt: RecordAgentAttempt = (entry) => recordAgentBestEffort({ type: 'agent', ...cfg.scope, ...entry })

      const replayOutcome = await replayFailedAttempts(runtimeCtx, cfg, callId, payload, recordAttempt)
      if (replayOutcome.handled) return
      if (await replayCachedSuccess(runtimeCtx, cfg, replayOutcome, callId, payload, recordAttempt)) return
      await executeAndSettleAgent(runtimeCtx, cfg, replayOutcome, callId, payload, recordAttempt)
    }

    const handleActionCall = async (callId: number, payload: WorkerActionCallPayload): Promise<void> => {
      let opts: ValidatedActionCall
      try {
        opts = validateActionCallOptions(payload.actionId, payload.input, payload.opts)
      } catch (error) {
        if (error instanceof ScriptCallOptionError) {
          respond(callId, false, undefined, error.message, false)
          return
        }
        respond(callId, false, undefined, errorMessageOf(error), true)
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
        const effectiveIdempotent = opts.idempotent ?? replayed.entry.idempotent === true
        if (!inPlaceResume || inheritedEntries?.has(replayed.entry) === true) {
          try {
            await recordAction({
              type: 'action',
              index,
              key,
              ok: true,
              result: redactPlainValue(replayed.entry.result, redactText),
              ...(effectiveIdempotent ? { idempotent: true } : {}),
            })
          } catch (error) {
            const msg = error instanceof JournalWriteError ? error.message : String(error)
            respond(callId, false, undefined, `workflow journal replay bookkeeping failed; aborting to keep the run resumable: ${msg}`, true)
            return
          }
        }
        replayedCount++
        const at = Date.now()
        node.status = 'done'
        node.cached = true
        node.startedAt = at
        node.settledAt = at
        node.durationMs = 0
        if (replayed.entry.result !== undefined) node.output = replayed.entry.result
        emitNode(index, node)
        replay.consumeAction(replayed.entry)
        respond(
          callId,
          true,
          payload.withMeta === true
            ? { ok: true, output: replayed.entry.result ?? null }
            : (replayed.entry.result ?? null),
        )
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
        if (error instanceof ScriptCallOptionError) {
          respond(callId, false, undefined, error.message, false)
          return
        }
        respond(callId, false, undefined, errorMessageOf(error), true)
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
            await recordAgentBestEffort({
              type: 'sleep',
              ...scope,
              index,
              key,
              ok: true,
              durationMs: opts.ms,
            })
          }
          replayedCount++
          const at = Date.now()
          node.status = 'done'
          node.cached = true
          node.startedAt = at
          node.settledAt = at
          node.durationMs = 0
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
        await recordAgentBestEffort({
          type: 'sleep_started',
          ...scope,
          index,
          key,
          startedAt,
          durationMs: opts.ms,
        })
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

      await recordAgentBestEffort({
        type: 'sleep',
        ...scope,
        index,
        key,
        ok: true,
        durationMs: opts.ms,
      })
      const finishedAt = Date.now()
      node.status = 'done'
      node.settledAt = finishedAt
      node.durationMs = Math.max(0, finishedAt - startedAt)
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
        if (error instanceof ScriptCallOptionError) {
          respond(callId, false, undefined, error.message, false)
          return
        }
        respond(callId, false, undefined, errorMessageOf(error), true)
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
        if (!inPlaceResume || inheritedEntries?.has(replayed.entry) === true) {
          try {
            await recordAction({
              type: 'action',
              index,
              key,
              ok: true,
              result: redactPlainValue(replayed.entry.result, redactText),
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
        node.status = 'done'
        node.cached = true
        node.startedAt = at
        node.settledAt = at
        node.durationMs = 0
        if (replayed.entry.result !== undefined) node.output = replayed.entry.result
        emitNode(index, node)
        replay.consumeAction(replayed.entry)
        respond(callId, true, { kind: 'node', result: replayed.entry.result })
        return
      }

      await waitReadyGate(options.runtimeReadyGate, runtimeCtx.enterReadyGate, runtimeCtx.leaveReadyGate)
      if (aborted || workerStopped) {
        respondWorkflowAborted(runtimeCtx, callId)
        return
      }
      await semaphore.acquire()
      if (aborted || workerStopped) {
        semaphore.release()
        respondWorkflowAborted(runtimeCtx, callId)
        return
      }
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
        respond(
          callId,
          false,
          undefined,
          'workflow() requires exactly one of name, script, scriptPath, or skill.',
          false,
        )
        return
      }
      let source
      if (ref.script !== undefined) {
        if (typeof ref.script !== 'string' || ref.script.trim() === '') {
          respond(callId, false, undefined, 'workflow({ script }) requires a non-empty string.', false)
          return
        }
        if (ref.script.length > MAX_SCRIPT_LENGTH) {
          respond(
            callId,
            false,
            undefined,
            `workflow({ script }) is ${ref.script.length} chars, over the cap of ${MAX_SCRIPT_LENGTH}.`,
            false,
          )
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
        if (hasArgs) {
          respond(callId, true, { kind: 'workflow', name: child.meta.name, body: child.body, hasArgs: true, args: effectiveArgs })
          return
        }
        respond(callId, true, { kind: 'workflow', name: child.meta.name, body: child.body, hasArgs: false })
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
            if (entry.type === 'workflow_phase') {
              timeline.emit({ at: now, kind: 'phase', index: entry.index, title: entry.title })
            } else {
              timeline.emit({ at: now, kind: 'log', message: entry.message })
            }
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
                  : handleAgentCall(message.callId, message.payload)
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
