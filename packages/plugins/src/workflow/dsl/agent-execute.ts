/**
 * dsl/agent-execute.ts — Full host-side pipeline for one `agent()` / `goal()` call:
 * validation & identity resolution, journal prefix replay, live spawn/resume with
 * ready-gate + semaphore admission (native reattaches bypass both), schema + gate
 * enforcement, bounded retry loop, and best-effort terminal journaling.
 */
import { encodeBoundedJson, MAX_WORKER_MESSAGE_BYTES, WORKFLOW_BUDGET_EXCEEDED } from '../budgets.js'
import { errorMessageOf, type AgentExecutionInfo } from '@helmx/protocol'
import { extractWorktreeExecutionMeta, type WorkflowNodeState } from '../../contracts.js'
import {
  agentRetryPrompt,
  applyGate,
  applySchema,
  compileJsonSchema,
  derivedLabel,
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
  JournalScope,
  JournalWriteInput,
  ResumeAgentOptions,
  WorkerAgentCallPayload,
  WorkflowGateResult,
  WorkflowJournalEntry,
  WorkflowSpawnRequest,
  WorkflowSpawnResult,
} from './types.js'

interface ResolvedAgentCall {
  opts: ValidatedAgentCall
  scope: JournalScope
  workflowRootPath: string
  compiledSchema?: CompiledSchema
  index: number
  attemptLimit: number
  agentId: string
  label: string
  agentType: string
  model?: string
  isolation?: 'worktree'
  nodeId?: string
  node: WorkflowNodeState
  resumed?: CompletedChild
}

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
  info: AgentExecutionInfo | JournalAgentExecution,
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

function applyReplayedMeta(node: WorkflowNodeState, entry: Extract<WorkflowJournalEntry, { type: 'agent' }>): void {
  if (entry.execution !== undefined) applyExecutionToNode(node, entry.execution)
  if (entry.model !== undefined && entry.model.trim() !== '') node.model = entry.model.trim()
  if (entry.gate !== undefined) node.gate = entry.gate
}

function resolveAgentCall(
  run: WorkflowRunState,
  callId: number,
  payload: WorkerAgentCallPayload,
): ResolvedAgentCall | undefined {
  let opts: ValidatedAgentCall
  try { opts = validateAgentCallOptions(payload.prompt, payload.opts, payload.goalMode === true) }
  catch (error) { run.respondOptionError(callId, error); return undefined }

  if (opts.gate !== undefined && run.host.runGate === undefined) {
    run.respondError(callId, 'This workflow host cannot run gate commands.', true)
    return undefined
  }
  if (opts.resume !== undefined && run.host.resumeAgent === undefined) {
    run.respondError(callId, 'This workflow host cannot resume agents.', true)
    return undefined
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
      run.respondError(
        callId,
        `agent() opts.resume: no agent has completed under the label "${opts.resume}" in this run. ${
          known.length === 0 ? 'No agent has completed yet.' : `Known labels: ${known.map((l) => `"${l}"`).join(', ')}.`
        }`,
        true,
      )
      return undefined
    }
  }

  let compiledSchema: CompiledSchema | undefined
  if (opts.schema !== undefined) {
    const comp = compileJsonSchema(opts.schema)
    if (!comp.ok) { run.respondError(callId, comp.message, true); return undefined }
    compiledSchema = comp.compiled
  }

  if (run.agentCount >= run.agentCap) {
    run.respondError(callId, `Workflow exceeded its cap of ${run.agentCap} agents.`, true)
    return undefined
  }

  const index = run.nextCallIndex()
  run.agentCount++
  const maxAttempts = opts.maxAttempts ?? 1
  const previousAttempts = run.retryFailedCalls && maxAttempts > 1 ? run.replay.terminalFailureAttempt(scope) : 0
  const logicalId = scope.scopePath === 'root' ? String(scope.scopeCallIndex) : `${scope.scopePath}:${scope.scopeCallIndex}`
  const agentId = resumed?.agentId ?? `wf-agent-${logicalId}`
  const label = opts.label ?? resumed?.label ?? derivedLabel(opts.prompt)
  const agentType = resumed?.agentType ?? opts.agentType ?? 'assistant'
  const model = resumed !== undefined ? resumed.model : opts.model
  const isolation = resumed !== undefined ? resumed.isolation : opts.isolation
  const nodeId = resumed !== undefined ? undefined : opts.nodeId
  run.openLaunches.set(callId, label)
  run.nodeIndexByCallId.set(callId, index)

  const node: WorkflowNodeState = omitUndefined({
    id: `agent-${index}`, kind: 'agent' as const, status: 'pending' as const, label, agentType, prompt: opts.prompt,
    model, schema: compiledSchema?.schema, phaseIndex: payload.ambientPhaseIndex, phaseTitle: payload.ambientPhaseTitle,
    gateCommand: opts.gate,
  })
  run.emitNode(index, node)

  return {
    opts, scope, workflowRootPath, compiledSchema, index,
    attemptLimit: previousAttempts + maxAttempts,
    agentId, label, agentType, model, isolation, nodeId, node, resumed,
  }
}

class AgentCallRunner {
  private attempt = 1
  private attemptIndex: number
  private attemptPrompt: string
  private attemptKey: string
  private resumeTarget?: CompletedChild
  private reattachEntry?: StartedAgentEntry
  private replayedEntry?: Extract<WorkflowJournalEntry, { type: 'agent' }>

  constructor(
    private readonly run: WorkflowRunState,
    private readonly callId: number,
    private readonly payload: WorkerAgentCallPayload,
    private readonly cfg: ResolvedAgentCall,
  ) {
    this.attemptIndex = cfg.index
    this.attemptPrompt = cfg.opts.prompt
    this.attemptKey = agentJournalKey(cfg.opts)
    this.resumeTarget = cfg.resumed
  }

  private recordAttempt(entry: AgentAttemptRecord): Promise<void> {
    return this.run.recordBestEffort({ type: 'agent', ...this.cfg.scope, ...entry })
  }

  private completedChild(handle: { resumeRef?: string; replayed?: true } = {}): CompletedChild {
    const { agentId, label, agentType, workflowRootPath, isolation, node } = this.cfg
    return omitUndefined({
      agentId, label, agentType, workflowRootPath,
      model: node.model ?? this.cfg.model, isolation, resumeRef: handle.resumeRef, replayed: handle.replayed,
    })
  }

  private recordCompleted(handle?: { resumeRef?: string; replayed?: true }): void {
    const child = this.completedChild(handle)
    this.run.completedByLabel.set(scopedResumeKey(child.workflowRootPath, child.label), child)
  }

  private respondOutcome(params: {
    ok: boolean
    output: unknown
    attempts: number
    error?: string
    timedOut?: boolean
    execution?: JournalAgentExecution
    gate?: WorkflowGateResult
  }): void {
    if (this.payload.withMeta !== true) {
      this.run.respond(this.callId, true, params.ok ? params.output : null)
      return
    }
    const metaRes: AgentWithMetaResult = omitUndefined({
      ok: params.ok, output: params.output, attempts: params.attempts,
      error: params.error,
      timedOut: params.timedOut === true ? true : undefined,
      execution: params.execution as AgentWithMetaResult['execution'],
      gate: params.gate,
    })
    this.run.respond(this.callId, true, metaRes)
  }

  private matchOrReattach(allowFailure: boolean, resumed: boolean): boolean {
    const { run, cfg } = this
    const started =
      run.inPlaceResume && run.replay.history(cfg.scope, this.attempt) === undefined
        ? run.replay.startedAgent(cfg.scope, this.attempt, this.attemptKey)
        : undefined
    if (started !== undefined) {
      this.reattachEntry = started
      this.replayedEntry = undefined
      return false
    }
    const res = run.replay.match(cfg.scope, this.attemptKey, 'agent', { attempt: this.attempt, allowFailure, resumed })
    if (res.conflictError !== undefined) { run.respondError(this.callId, res.conflictError, true); return true }
    this.replayedEntry = res.hit && res.entry?.type === 'agent' ? res.entry : undefined
    return false
  }

  private async replayFailedAttempts(): Promise<boolean> {
    const { run, cfg } = this
    const { opts, scope, attemptLimit, agentId, node } = cfg
    if (this.matchOrReattach((opts.maxAttempts ?? 1) > 1, opts.resume !== undefined)) return true

    while (this.replayedEntry !== undefined && !this.replayedEntry.ok) {
      const failed = this.replayedEntry
      const redactedError = run.redactText(failed.error ?? 'Agent failed.')
      applyReplayedMeta(node, failed)
      Object.assign(node, { attempt: this.attempt, status: 'failed' as const, cached: true, error: redactedError })
      run.replayedCount++
      if (run.shouldPersistReplay()) {
        const { type: _t, v: _v, seq: _s, scopePath: _sp, scopeCallIndex: _sc, ...rest } = failed
        await this.recordAttempt({ ...rest, error: redactedError, index: this.attemptIndex })
      }
      run.emitNode(cfg.index, node)

      const persistedHandle =
        failed.execution?.executionId ??
        (failed.execution?.conversationId !== undefined ? String(failed.execution.conversationId) : undefined)
      if (!(this.attempt < attemptLimit && persistedHandle !== undefined && run.host.resumeAgent !== undefined &&
        (run.retryFailedCalls || !redactedError.startsWith('[model_quota_exhausted]')))) {
        if (run.replay.history(scope, this.attempt + 1) !== undefined) {
          const conflict = run.replay.miss(scope)
          if (conflict.conflictError !== undefined) { run.respondError(this.callId, conflict.conflictError, true); return true }
        }
        if (persistedHandle !== undefined) this.recordCompleted({ resumeRef: persistedHandle })
        this.respondOutcome({
          ok: false, output: null, attempts: this.attempt, error: redactedError,
          timedOut: failed.timedOut === true, execution: failed.execution, gate: failed.gate,
        })
        return true
      }

      this.resumeTarget = this.completedChild({ resumeRef: persistedHandle })
      this.attemptPrompt = agentRetryPrompt(opts.prompt, this.attempt, redactedError)
      this.attempt++
      this.attemptIndex = run.nextCallIndex()
      this.attemptKey = agentJournalKey({ ...opts, prompt: this.attemptPrompt, resume: agentId })
      if (this.matchOrReattach(true, true)) return true
      if (this.reattachEntry !== undefined) break
    }
    return false
  }

  private async replayCachedSuccess(): Promise<boolean> {
    const { run, cfg } = this
    let entry = this.replayedEntry
    if (entry !== undefined && entry.ok && cfg.compiledSchema !== undefined) {
      if (!applySchema({ ok: true, text: entry.text ?? '' }, cfg.compiledSchema).ok) {
        entry = undefined
        const conflict = run.replay.miss(cfg.scope)
        if (conflict.conflictError !== undefined) { run.respondError(this.callId, conflict.conflictError, true); return true }
      }
    }
    if (entry === undefined || !entry.ok) return false

    const { node, compiledSchema } = cfg
    applyReplayedMeta(node, entry)
    const at = Date.now()
    Object.assign(node, {
      prompt: entry.prompt ?? this.attemptPrompt, attempt: entry.attempt ?? this.attempt,
      status: 'done' as const, cached: true, startedAt: at, settledAt: at, durationMs: 0,
    })
    const replayedText = entry.text ?? ''
    const parsedOutput = setNodeOutput(node, replayedText, compiledSchema)
    run.replayedCount++

    const nativeResumeRef =
      entry.execution?.conversationId !== undefined && entry.execution.executionId === undefined
        ? String(entry.execution.conversationId)
        : undefined
    this.recordCompleted(nativeResumeRef !== undefined ? { resumeRef: nativeResumeRef } : { replayed: true })
    run.emitNode(cfg.index, node)
    if (run.shouldPersistReplay()) {
      await this.recordAttempt(omitUndefined({
        index: this.attemptIndex, key: entry.key, ok: true, text: replayedText,
        resumed: entry.resumed === true ? (true as const) : undefined,
        model: entry.model, execution: entry.execution, gate: entry.gate, attempt: entry.attempt, prompt: entry.prompt,
      }))
    }
    this.respondOutcome({
      ok: true, output: parsedOutput, attempts: entry.attempt ?? 1, execution: entry.execution, gate: entry.gate,
    })
    return true
  }

  private async launchAttempt(
    currentReattach: StartedAgentEntry | undefined,
    isNativeReattach: boolean,
    acquiredPermit: boolean,
  ): Promise<{ result: WorkflowSpawnResult; pendingStartedWrite?: Promise<void> }> {
    const { run, cfg, payload } = this
    const { opts, node, agentId, scope, compiledSchema } = cfg
    const spawnRequestId =
      currentReattach?.requestId ??
      (run.options.runId !== undefined
        ? `helmx:spawn:${run.options.runId}:${scope.scopePath}:${scope.scopeCallIndex}:${this.attempt}`
        : undefined)

    let pendingStartedWrite: Promise<void> | undefined
    const markNativeReattachResolved = run.beginNativeReattach(journalCoordKey(scope, this.attempt), isNativeReattach)

    const onResolved = (info: AgentExecutionInfo, resolvedModel?: string, resolvedThinkingLevel?: string): void => {
      applyExecutionToNode(node, info, resolvedModel, resolvedThinkingLevel)
      markNativeReattachResolved()
      if (!run.inflightAgents.has(agentId)) return
      if (currentReattach === undefined && pendingStartedWrite === undefined && spawnRequestId !== undefined) {
        const snap = executionSnapshotOf(node)
        if (snap !== undefined) {
          pendingStartedWrite = run.recordBestEffort({
            type: 'agent_started', ...scope, index: this.attemptIndex, key: this.attemptKey,
            attempt: this.attempt, requestId: spawnRequestId, execution: snap,
          })
        }
      }
      run.emitNode(cfg.index, node)
    }
    const preserveLiveModel = (): void => {
      const latest = run.nodeAt(cfg.index)
      if (latest?.conversationId === undefined || latest.conversationId !== node.conversationId) return
      if (latest.model !== undefined) node.model = latest.model
      if (latest.thinkingLevel !== undefined) node.thinkingLevel = latest.thinkingLevel
      else delete node.thinkingLevel
    }
    const onGateResult = (gateResult: WorkflowGateResult): void => {
      preserveLiveModel()
      node.gate = gateResult
      if (run.inflightAgents.has(agentId)) run.emitNode(cfg.index, node)
    }

    const sharedHostOpts: Omit<ResumeAgentOptions, 'resumeRef'> = omitUndefined({
      requestId: spawnRequestId, schema: compiledSchema, gate: opts.gate,
      gateTimeoutMs: opts.gateTimeoutMs, timeoutMs: opts.timeoutMs,
      attachments: opts.attachments, maxSubagentDepth: opts.maxSubagentDepth,
      onResolved, onGateResult: opts.gate !== undefined ? onGateResult : undefined,
    })

    run.inflightAgents.add(agentId)
    try {
      let result: WorkflowSpawnResult
      if (this.resumeTarget !== undefined && run.host.resumeAgent !== undefined && currentReattach === undefined) {
        result = await run.host.resumeAgent(
          this.resumeTarget.agentId,
          this.attemptPrompt,
          omitUndefined({ resumeRef: this.resumeTarget.resumeRef, ...sharedHostOpts }),
        )
      } else {
        const reattachConvId = currentReattach?.execution.conversationId
        const req: WorkflowSpawnRequest = omitUndefined({
          agentId, index: this.attemptIndex, prompt: this.attemptPrompt, label: cfg.label, agentType: cfg.agentType,
          model: cfg.model, effort: opts.effort, isolation: cfg.isolation,
          phaseIndex: payload.ambientPhaseIndex, phaseTitle: payload.ambientPhaseTitle,
          nodeId: reattachConvId === undefined ? cfg.nodeId : undefined,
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
      if (result.executionInfo !== undefined) {
        applyExecutionToNode(node, result.executionInfo, result.model, result.thinkingLevel)
      } else {
        applyModelAndThinking(node, result.model, result.thinkingLevel)
      }
      if (result.gate !== undefined && node.gate === undefined) node.gate = result.gate
      if (result.ok) {
        this.recordCompleted()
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
      markNativeReattachResolved()
      run.inflightAgents.delete(agentId)
      if (acquiredPermit) run.semaphore.release()
    }
  }

  async execute(): Promise<void> {
    if (await this.replayFailedAttempts()) return
    if (await this.replayCachedSuccess()) return

    const { run, cfg } = this
    const { opts, node, compiledSchema, index, agentId, attemptLimit } = cfg
    if (cfg.resumed?.replayed === true) {
      run.respondError(
        this.callId,
        `agent() opts.resume: "${opts.resume}" only exists as a replayed (cached) context with no live ` +
          'conversation in this run to continue; a replayed context cannot be resumed. Re-run the workflow without resumeFromRunId.',
        true,
      )
      return
    }

    for (;;) {
      const currentReattach = this.reattachEntry
      this.reattachEntry = undefined
      const isNativeReattach =
        currentReattach !== undefined &&
        currentReattach.execution.conversationId !== undefined &&
        currentReattach.execution.executionId === undefined
      const permit = await run.acquireAgentPermit(this.callId, isNativeReattach)
      if (!permit.ok) return

      const startedAt = Date.now()
      Object.assign(node, { status: 'running' as const, attempt: this.attempt, prompt: this.attemptPrompt, startedAt })
      delete node.cached
      delete node.error
      if (this.attempt > 1) delete node.gate
      run.emitNode(index, node)
      if (run.workerStopped) {
        if (permit.acquired) run.semaphore.release()
        return
      }

      const { result, pendingStartedWrite } = await this.launchAttempt(currentReattach, isNativeReattach, permit.acquired)
      if (pendingStartedWrite !== undefined) await pendingStartedWrite
      if (run.workerStopped || run.isSuspended()) return

      const finishedAt = Date.now()
      node.settledAt = finishedAt
      node.durationMs = finishedAt - startedAt
      const execution = executionSnapshotOf(node)
      const baseRecord = omitUndefined({
        index: this.attemptIndex, key: this.attemptKey,
        resumed: this.resumeTarget !== undefined ? (true as const) : undefined,
        attempt: this.attempt, prompt: this.attemptPrompt,
        model: node.model, execution, gate: node.gate,
      })

      if (result.ok) {
        const text = result.text ?? ''
        node.status = 'done'
        const parsedOutput = setNodeOutput(node, text, compiledSchema)
        run.emitNode(index, node)
        await this.recordAttempt({ ...baseRecord, ok: true, text })
        this.respondOutcome({ ok: true, output: parsedOutput, attempts: this.attempt, execution, gate: node.gate })
        return
      }

      const resumeRef = node.executionId ?? (node.conversationId !== undefined ? String(node.conversationId) : undefined)
      const failureHandle = resumeRef !== undefined ? this.completedChild({ resumeRef }) : undefined
      if (failureHandle !== undefined) this.recordCompleted({ resumeRef })
      const redactedErr = run.redactText((result.error ?? 'Agent failed.').slice(0, 8192))
      const failedAttempt: AgentAttemptRecord = omitUndefined({
        ...baseRecord, ok: false as const, error: redactedErr,
        timedOut: result.timedOut === true ? true : undefined,
      })

      if (redactedErr.startsWith(`[${WORKFLOW_BUDGET_EXCEEDED}]`)) {
        node.status = 'failed'
        node.error = redactedErr
        run.emitNode(index, node)
        await this.recordAttempt(failedAttempt)
        run.finish({ status: 'failed', error: redactedErr })
        return
      }

      if (failureHandle !== undefined && this.attempt < attemptLimit && run.host.resumeAgent !== undefined &&
        !redactedErr.startsWith('[model_quota_exhausted]')) {
        await this.recordAttempt(failedAttempt)
        this.attemptPrompt = agentRetryPrompt(opts.prompt, this.attempt, redactedErr)
        this.attempt++
        this.resumeTarget = failureHandle
        this.attemptIndex = run.nextCallIndex()
        this.attemptKey = agentJournalKey({ ...opts, prompt: this.attemptPrompt, resume: agentId })
        node.status = 'pending'
        node.attempt = this.attempt
        run.emitNode(index, node)
        continue
      }

      node.status = 'failed'
      node.error = redactedErr
      run.emitNode(index, node)
      await this.recordAttempt(failedAttempt)
      this.respondOutcome({
        ok: false, output: null, attempts: this.attempt, error: redactedErr,
        timedOut: result.timedOut === true, execution, gate: node.gate,
      })
      return
    }
  }
}

/** Handles one worker `agent()` / `goal()` call end-to-end (config -> replay -> live execution). */
export async function handleAgentCall(
  run: WorkflowRunState,
  callId: number,
  payload: WorkerAgentCallPayload,
): Promise<void> {
  const cfg = resolveAgentCall(run, callId, payload)
  if (cfg === undefined) return
  await new AgentCallRunner(run, callId, payload, cfg).execute()
}
