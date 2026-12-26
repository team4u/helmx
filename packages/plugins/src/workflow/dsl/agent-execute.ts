/**
 * dsl/agent-execute.ts — Full host-side pipeline for one `agent()` / `goal()` call:
 * validation & identity resolution, journal prefix replay, live spawn/resume with
 * ready-gate + semaphore admission (native reattaches bypass both), schema + gate
 * enforcement, bounded retry loop, and best-effort terminal journaling.
 */
import { hold } from '../../task-lifetime.js'
import { encodeBoundedJson, MAX_WORKER_MESSAGE_BYTES, WORKFLOW_BUDGET_EXCEEDED } from '../budgets.js'
import { errorMessageOf, type AgentExecutionInfo } from '@helmx/protocol'
import { extractWorktreeExecutionMeta, type WorkflowNodeState } from '../../contracts.js'
import {
  agentRetryPrompt,
  applyGate,
  applySchema,
  compileJsonSchema,
  derivedLabel,
  executionResumeRef,
  executionSnapshotOf,
  omitUndefined,
  readCallScope,
  scopedResumeKey,
  validateAgentCallOptions,
  type ValidatedAgentCall,
} from './boundary.js'
import { agentJournalKey, journalCoordKey, type StartedAgentEntry } from './journal.js'
import type { CompletedChild, WorkflowRunState } from './runtime.js'
import type {
  AgentWithMetaResult,
  CompiledSchema,
  JournalAgentExecution,
  JournalWriteInput,
  ResumeAgentOptions,
  WorkerAgentCallPayload,
  WorkflowGateResult,
  WorkflowJournalEntry,
  WorkflowSpawnRequest,
  WorkflowSpawnResult,
} from './types.js'

type AgentAttemptRecord = Omit<
  Extract<JournalWriteInput, { type: 'agent' }>,
  'type' | 'seq' | 'scopePath' | 'scopeCallIndex'
>

function applyModelAndThinking(node: WorkflowNodeState, model?: string, thinkingLevel?: string): void {
  if (model !== undefined && model.trim() !== '') node.model = model.trim()
  if (thinkingLevel !== undefined) {
    const trimmed = thinkingLevel.trim()
    if (trimmed !== '' && trimmed !== 'off') node.thinkingLevel = trimmed
    else delete node.thinkingLevel
  }
}

function setNodeOutput(node: WorkflowNodeState, text: string, compiledSchema?: CompiledSchema): unknown {
  if (compiledSchema === undefined) {
    if (text.trim() !== '') node.output = text
    return text
  }
  try {
    const parsed = JSON.parse(text)
    if (parsed !== null) node.output = parsed
    return parsed
  } catch {
    return null
  }
}

function applyExecutionToNode(
  node: WorkflowNodeState,
  info: AgentExecutionInfo | JournalAgentExecution = {},
  resolvedModel?: string,
  resolvedThinkingLevel?: string,
): void {
  if (info.nodeId !== undefined) node.nodeId = info.nodeId
  if (info.conversationId !== undefined) node.conversationId = info.conversationId
  if (info.executionId !== undefined) node.executionId = info.executionId
  if (info.effectiveCwd !== undefined) node.effectiveCwd = info.effectiveCwd
  applyModelAndThinking(node, resolvedModel, resolvedThinkingLevel)
  if ('meta' in info && info.meta !== undefined) {
    const wt = extractWorktreeExecutionMeta(info)
    if (wt.worktree !== undefined) node.worktree = wt.worktree
  } else if ('worktree' in info && info.worktree !== undefined) {
    node.worktree = info.worktree as WorkflowNodeState['worktree']
  }
}

function prepareAgentCall(run: WorkflowRunState, callId: number, payload: WorkerAgentCallPayload) {
  const reject = (error: string) => run.respondError(callId, error, true)
  let opts: ValidatedAgentCall
  try { opts = validateAgentCallOptions(payload.prompt, payload.opts, payload.goalMode === true) }
  catch (error) { return run.respondOptionError(callId, error) }

  if (opts.gate !== undefined && run.host.runGate === undefined) {
    return reject('This workflow host cannot run gate commands.')
  }
  if (opts.resume !== undefined && run.host.resumeAgent === undefined) {
    return reject('This workflow host cannot resume agents.')
  }

  const scope = readCallScope(payload)
  const workflowRootPath =
    typeof payload.workflowRootPath === 'string' && payload.workflowRootPath !== '' ? payload.workflowRootPath : 'root'

  let resumed: CompletedChild | undefined
  if (opts.resume !== undefined) {
    resumed = run.completedByLabel.get(scopedResumeKey(workflowRootPath, opts.resume))
    if (resumed === undefined) {
      const known = [...run.completedByLabel.values()]
        .filter((child) => child.workflowRootPath === workflowRootPath)
        .map((child) => child.label)
      return reject(
        `agent() opts.resume: no agent has completed under the label "${opts.resume}" in this run. ${
          known.length === 0 ? 'No agent has completed yet.' : `Known labels: ${known.map((l) => `"${l}"`).join(', ')}.`
        }`,
      )
    }
  }

  let compiledSchema: CompiledSchema | undefined
  if (opts.schema !== undefined) {
    const comp = compileJsonSchema(opts.schema)
    if (!comp.ok) return reject(comp.message)
    compiledSchema = comp.compiled
  }

  return { opts, scope, resumed, compiledSchema, workflowRootPath }
}

export async function handleAgentCall(run: WorkflowRunState, callId: number, payload: WorkerAgentCallPayload): Promise<void> {
  const call = prepareAgentCall(run, callId, payload)
  if (!call) return
  const { opts, scope, resumed, compiledSchema, workflowRootPath } = call
  const label = opts.label ?? resumed?.label ?? derivedLabel(opts.prompt)
  const agentType = resumed?.agentType ?? opts.agentType ?? 'assistant'
  const { model, isolation } = resumed ?? opts
  const slot = run.allocateSlot(callId, 'agent', label, payload, label, {
    agentType, prompt: opts.prompt, model, schema: compiledSchema?.schema, gateCommand: opts.gate,
  })
  if (!slot) return
  const logicalId = scope.scopePath === 'root' ? String(scope.scopeCallIndex) : `${scope.scopePath}:${scope.scopeCallIndex}`
  const agentId = resumed?.agentId ?? `wf-agent-${logicalId}`
  const maxAttempts = opts.maxAttempts ?? 1
  const attemptLimit = maxAttempts + (run.retryFailedCalls && maxAttempts > 1 ? run.replay.terminalFailureAttempt(scope) : 0)
  const { index, node } = slot
  const emit = () => run.emitNode(index, node)
  const reject = (error: string) => run.respondError(callId, error, true)
  let attempt = 1
  let attemptIndex = index
  let prompt = opts.prompt
  let key = agentJournalKey(opts)
  let resumeTarget = resumed

  const record = (entry: AgentAttemptRecord) => run.recordBestEffort({ type: 'agent', ...scope, ...entry })
  const child = (handle?: { resumeRef?: string; replayed?: true }): CompletedChild =>
    omitUndefined({ agentId, label, agentType, workflowRootPath, model: node.model ?? model, isolation, ...handle })
  const remember = (target: CompletedChild) => run.completedByLabel.set(scopedResumeKey(workflowRootPath, label), target)
  const respond = (entry: AgentAttemptRecord, output: unknown) => {
    if (payload.withMeta !== true) return run.respond(callId, true, output)
    const meta: AgentWithMetaResult = omitUndefined({
      ok: entry.ok, output, attempts: entry.attempt ?? 1,
      error: entry.ok ? undefined : entry.error,
      timedOut: !entry.ok && entry.timedOut === true ? true : undefined,
      execution: entry.execution as AgentWithMetaResult['execution'],
      gate: entry.gate,
    })
    run.respond(callId, true, meta)
  }

  async function launchAttempt(
    currentReattach: StartedAgentEntry | undefined,
    isNativeReattach: boolean,
    acquiredPermit: boolean,
  ): Promise<{ result: WorkflowSpawnResult; pendingStartedWrite?: Promise<void> }> {
    const spawnRequestId =
      currentReattach?.requestId ??
      (run.options.runId !== undefined
        ? `helmx:spawn:${run.options.runId}:${scope.scopePath}:${scope.scopeCallIndex}:${attempt}`
        : undefined)

    let pendingStartedWrite: Promise<void> | undefined
    const markNativeReattachResolved = run.beginNativeReattach(journalCoordKey(scope, attempt), isNativeReattach)

    // Retries and concurrent resumes share agentId. A previous attempt must never write the next handle.
    let accepting = true
    const onResolved = (info: AgentExecutionInfo, resolvedModel?: string, resolvedThinkingLevel?: string): void => {
      if (!accepting || run.workerStopped) return
      applyExecutionToNode(node, info, resolvedModel, resolvedThinkingLevel)
      markNativeReattachResolved()
      if (currentReattach === undefined && pendingStartedWrite === undefined && spawnRequestId !== undefined) {
        const snap = executionSnapshotOf(node)
        if (snap !== undefined) {
          pendingStartedWrite = run.recordBestEffort({
            type: 'agent_started', ...scope, index: attemptIndex, key,
            attempt, requestId: spawnRequestId, execution: snap,
          })
        }
      }
      emit()
    }
    const preserveLiveModel = (): void => {
      const latest = run.nodeAt(index)
      if (latest?.conversationId === undefined || latest.conversationId !== node.conversationId) return
      if (latest.model !== undefined) node.model = latest.model
      if (latest.thinkingLevel !== undefined) node.thinkingLevel = latest.thinkingLevel
      else delete node.thinkingLevel
    }
    const onGateResult = (gateResult: WorkflowGateResult): void => {
      if (!accepting || run.workerStopped) return
      preserveLiveModel()
      node.gate = gateResult
      emit()
    }

    const sharedHostOpts: Omit<ResumeAgentOptions, 'resumeRef'> = omitUndefined({
      requestId: spawnRequestId, schema: compiledSchema, gate: opts.gate,
      gateTimeoutMs: opts.gateTimeoutMs, timeoutMs: opts.timeoutMs,
      attachments: opts.attachments, maxSubagentDepth: opts.maxSubagentDepth,
      onResolved, onGateResult: opts.gate !== undefined ? onGateResult : undefined,
    })

    const release = hold(run.inflightAgents, agentId)
    try {
      let result: WorkflowSpawnResult
      if (resumeTarget !== undefined && run.host.resumeAgent !== undefined && currentReattach === undefined) {
        result = await run.host.resumeAgent(
          resumeTarget.agentId,
          prompt,
          omitUndefined({ resumeRef: resumeTarget.resumeRef, ...sharedHostOpts }),
        )
      } else {
        const reattachConvId = currentReattach?.execution.conversationId
        const req: WorkflowSpawnRequest = omitUndefined({
          agentId, index: attemptIndex, prompt, label, agentType,
          model, effort: opts.effort, isolation,
          phaseIndex: payload.ambientPhaseIndex, phaseTitle: payload.ambientPhaseTitle,
          nodeId: reattachConvId === undefined ? opts.nodeId : undefined,
          cwd: opts.cwd,
          reattach: reattachConvId !== undefined
            ? omitUndefined({ conversationId: reattachConvId, effectiveCwd: currentReattach?.execution.effectiveCwd })
            : undefined,
          ...sharedHostOpts,
        })
        result = await run.host.spawnAgent(req)
      }

      encodeBoundedJson(result, MAX_WORKER_MESSAGE_BYTES, 'workflow agent outcome')
      preserveLiveModel()
      applyExecutionToNode(node, result.executionInfo, result.model, result.thinkingLevel)
      if (result.gate !== undefined && node.gate === undefined) node.gate = result.gate
      if (result.ok) {
        remember(child())
        if (compiledSchema !== undefined) result = applySchema(result, compiledSchema)
        if (result.ok && opts.gate !== undefined) {
          result = await applyGate({
            result, command: opts.gate, agentId, runGate: run.host.runGate?.bind(run.host),
            reported: node.gate, gateTimeoutMs: opts.gateTimeoutMs, effectiveCwd: node.effectiveCwd,
          })
          encodeBoundedJson(result.gate, MAX_WORKER_MESSAGE_BYTES, 'workflow agent gate result')
          if (result.gate !== undefined) node.gate = result.gate
        }
      }
      if (node.gate?.timedOut === true) result = { ...result, timedOut: true }
      return { result, pendingStartedWrite }
    } catch (error) {
      return { result: { ok: false, error: run.redactText(errorMessageOf(error)) }, pendingStartedWrite }
    } finally {
      accepting = false
      markNativeReattachResolved()
      release()
      if (acquiredPermit) run.semaphore.release()
    }
  }

  // A replay prefix ends at the first cache miss or unfinished launch. All later attempts are live.
  let replaying = true
  for (;;) {
    const reattach = replaying && run.inPlaceResume ? run.replay.startedAgent(scope, attempt, key) : undefined
    let cached: Extract<WorkflowJournalEntry, { type: 'agent' }> | undefined
    if (replaying && !reattach) {
      const match = run.replay.match(scope, key, 'agent', { attempt, allowFailure: maxAttempts > 1, resumed: resumeTarget !== undefined })
      if (match.conflictError !== undefined) return reject(match.conflictError)
      if (match.entry?.type === 'agent') cached = match.entry
      if (cached?.ok && compiledSchema && !applySchema({ ok: true, text: cached.text ?? '' }, compiledSchema).ok) {
        const miss = run.replay.miss(scope)
        if (miss.conflictError !== undefined) return reject(miss.conflictError)
        cached = undefined
      }
    }

    let entry: AgentAttemptRecord
    if (cached) {
      const { type: _type, v: _v, seq: _seq, scopePath: _path, scopeCallIndex: _call, ...rest } = cached
      entry = { ...rest, index: attemptIndex }
      applyExecutionToNode(node, cached.execution, cached.model)
      if (cached.gate !== undefined) node.gate = cached.gate
      node.cached = true
      node.attempt = attempt
      run.replayedCount++
    } else {
      replaying = false
      if (resumed?.replayed === true) {
        return reject(`agent() opts.resume: "${opts.resume}" only exists as a replayed (cached) context with no live ` +
          'conversation in this run to continue; a replayed context cannot be resumed. Re-run the workflow without resumeFromRunId.')
      }
      const native = reattach?.execution.conversationId !== undefined && reattach.execution.executionId === undefined
      const permit = await run.acquireAgentPermit(callId, native)
      if (!permit.ok) return
      const startedAt = Date.now()
      Object.assign(node, { status: 'running', attempt, prompt, startedAt })
      delete node.cached
      delete node.error
      if (attempt > 1) delete node.gate
      emit()
      if (run.workerStopped) {
        if (permit.acquired) run.semaphore.release()
        return
      }
      const { result, pendingStartedWrite } = await launchAttempt(reattach, native, permit.acquired)
      if (pendingStartedWrite !== undefined) await pendingStartedWrite
      if (run.workerStopped || run.isSuspended()) return

      node.settledAt = Date.now()
      node.durationMs = node.settledAt - startedAt
      entry = omitUndefined({
        index: attemptIndex, key, resumed: resumeTarget ? true as const : undefined, attempt, prompt,
        model: node.model, execution: executionSnapshotOf(node), gate: node.gate, ok: result.ok,
        text: result.ok ? result.text ?? '' : undefined,
        error: result.ok ? undefined : (result.error ?? 'Agent failed.').slice(0, 8192),
        timedOut: !result.ok && result.timedOut === true ? true : undefined,
      })
    }

    if (entry.ok) {
      const text = entry.text ?? ''
      if (cached) {
        const at = Date.now()
        Object.assign(node, { prompt: entry.prompt ?? prompt, startedAt: at, settledAt: at, durationMs: 0 })
        const exec = entry.execution
        remember(child(exec?.conversationId !== undefined && exec.executionId === undefined
          ? { resumeRef: String(exec.conversationId) } : { replayed: true }))
      }
      node.status = 'done'
      const output = setNodeOutput(node, text, compiledSchema)
      emit()
      if (!cached) await record(entry)
      else if (run.shouldPersistReplay()) {
        await record(omitUndefined({
          index: attemptIndex, key, ok: true, text, resumed: entry.resumed === true ? true as const : undefined,
          model: entry.model, execution: entry.execution, gate: entry.gate, attempt: entry.attempt, prompt: entry.prompt,
        }))
      }
      return respond(entry, output)
    }

    const error = run.redactText(entry.error ?? 'Agent failed.')
    entry.error = error
    const resumeRef = executionResumeRef(entry.execution)
    const target = resumeRef === undefined ? undefined : child({ resumeRef })
    const overBudget = !cached && error.startsWith(`[${WORKFLOW_BUDGET_EXCEEDED}]`)
    const quotaBlocked = error.startsWith('[model_quota_exhausted]') && !(cached && run.retryFailedCalls)
    const retry = !overBudget && !quotaBlocked && attempt < attemptLimit && target !== undefined && run.host.resumeAgent !== undefined
    // A live failure publishes its handle immediately. Replayed failures only publish at the end of the prefix.
    if (!cached && target) remember(target)
    if (cached || !retry) {
      node.status = 'failed'
      node.error = error
      if (cached && run.shouldPersistReplay()) await record(entry)
      emit()
    }
    if (!cached) await record(entry)
    if (overBudget) return run.finish({ status: 'failed', error })
    if (!retry) {
      if (cached && run.replay.history(scope, attempt + 1) !== undefined) {
        const miss = run.replay.miss(scope)
        if (miss.conflictError !== undefined) return reject(miss.conflictError)
      }
      if (cached && target) remember(target)
      return respond(entry, null)
    }

    prompt = agentRetryPrompt(opts.prompt, attempt, error)
    attempt++
    resumeTarget = target
    attemptIndex = run.nextCallIndex()
    key = agentJournalKey({ ...opts, prompt, resume: agentId })
    if (!cached) {
      node.status = 'pending'
      node.attempt = attempt
      emit()
    }
  }
}
