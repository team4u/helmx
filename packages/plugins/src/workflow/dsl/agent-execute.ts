/**
 * dsl/agent-execute.ts — Full host-side pipeline for one `agent()` / `goal()` call:
 * call validation & identity resolution, journal prefix replay, live spawn/resume with
 * ready-gate + semaphore admission (native reattaches bypass both), schema + gate
 * enforcement, bounded retry loop, and best-effort terminal journaling.
 */
import { errorMessageOf, type AgentExecutionInfo } from '@helmx/protocol'
import { extractWorktreeExecutionMeta, type WorkflowNodeState } from '../../contracts.js'
import {
  agentRetryPrompt,
  applyGate,
  applySchema,
  compileJsonSchema,
  derivedLabel,
  executionSnapshotOf,
  readCallScope,
  scopedResumeKey,
  ScriptCallOptionError,
  validateAgentCallOptions,
  type ValidatedAgentCall,
} from './boundary.js'
import {
  agentJournalKey,
  journalCoordKey,
  type AgentJournalKeyInput,
  type StartedAgentEntry,
} from './journal.js'
import {
  respondWorkflowAborted,
  waitReadyGate,
  type CompletedChild,
  type RecordAgentAttempt,
  type RuntimeSharedContext,
} from './runtime.js'
import type {
  AgentWithMetaResult,
  CompiledSchema,
  JournalAgentExecution,
  JournalScope,
  ResumeAgentOptions,
  WorkerAgentCallPayload,
  WorkflowGateResult,
  WorkflowHost,
  WorkflowJournalEntry,
  WorkflowSpawnRequest,
  WorkflowSpawnResult,
} from './types.js'

interface ResolvedAgentCallConfig {
  opts: ValidatedAgentCall
  scope: JournalScope
  workflowRootPath: string
  compiledSchema: CompiledSchema | undefined
  index: number
  attemptLimit: number
  agentId: string
  label: string
  agentType: string
  model: string | undefined
  isolation: 'worktree' | undefined
  nodeId: string | undefined
  node: WorkflowNodeState
  keyInput: AgentJournalKeyInput
  resumed: CompletedChild | undefined
}

interface AgentReplayOutcome {
  handled: boolean
  attempt: number
  attemptIndex: number
  attemptPrompt: string
  attemptKey: string
  resumeTarget: CompletedChild | undefined
  reattachEntry: StartedAgentEntry | undefined
  replayedEntry: Extract<WorkflowJournalEntry, { type: 'agent' }> | undefined
}

interface AgentAttemptState {
  attempt: number
  index: number
  prompt: string
  key: string
  resumeTarget: CompletedChild | undefined
  reattachEntry: StartedAgentEntry | undefined
}

interface AgentLaunchContext {
  callId: number
  payload: WorkerAgentCallPayload
  recordAttempt: RecordAgentAttempt
  currentReattach: StartedAgentEntry | undefined
  isNativeReattach: boolean
  acquiredPermit: boolean
  spawnRequestId: string | undefined
  runGate: WorkflowHost['runGate']
  resumeAgent: WorkflowHost['resumeAgent']
}

interface AgentCallbacks {
  onResolved: (info: AgentExecutionInfo, resolvedModel?: string, resolvedThinkingLevel?: string) => void
  onGateResult: (gateResult: WorkflowGateResult) => void
}

function parseStructuredOutput(text: string, compiled: CompiledSchema | undefined): unknown {
  if (compiled === undefined) return text
  try {
    return JSON.parse(text)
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
  if (resolvedModel !== undefined && resolvedModel.trim() !== '') node.model = resolvedModel.trim()
  if (resolvedThinkingLevel !== undefined) {
    const trimmed = resolvedThinkingLevel.trim()
    if (trimmed !== '' && trimmed !== 'off') node.thinkingLevel = trimmed
    else delete node.thinkingLevel
  }
  if ('meta' in info && info.meta !== undefined) {
    const wt = extractWorktreeExecutionMeta(info)
    if (wt.worktree !== undefined) node.worktree = wt.worktree
  } else if ('worktree' in info && info.worktree !== undefined) {
    node.worktree = info.worktree as WorkflowNodeState['worktree']
  }
}

function recordCompletedLabel(completedByLabel: Map<string, CompletedChild>, child: CompletedChild): void {
  completedByLabel.set(scopedResumeKey(child.workflowRootPath, child.label), child)
}

function completedChildOf(
  cfg: ResolvedAgentCallConfig,
  handle: { resumeRef?: string; replayed?: true } = {},
): CompletedChild {
  const { agentId, label, agentType, workflowRootPath, isolation, node } = cfg
  const model = node.model ?? cfg.model
  return {
    agentId,
    label,
    agentType,
    workflowRootPath,
    ...(model !== undefined ? { model } : {}),
    ...(isolation !== undefined ? { isolation } : {}),
    ...(handle.resumeRef !== undefined ? { resumeRef: handle.resumeRef } : {}),
    ...(handle.replayed === true ? { replayed: true } : {}),
  }
}

function buildAgentWithMetaResult(params: {
  ok: boolean
  output: unknown
  attempts: number
  error?: string
  timedOut?: boolean
  execution?: JournalAgentExecution
  gate?: WorkflowGateResult
}): AgentWithMetaResult {
  return {
    ok: params.ok,
    output: params.output,
    attempts: params.attempts,
    ...(params.error !== undefined ? { error: params.error } : {}),
    ...(params.timedOut === true ? { timedOut: true } : {}),
    ...(params.execution !== undefined ? { execution: params.execution as AgentWithMetaResult['execution'] } : {}),
    ...(params.gate !== undefined ? { gate: params.gate } : {}),
  }
}

function resolveAgentCallConfig(
  ctx: RuntimeSharedContext,
  callId: number,
  payload: WorkerAgentCallPayload,
): ResolvedAgentCallConfig | undefined {
  let opts: ValidatedAgentCall
  try {
    opts = validateAgentCallOptions(payload.prompt, payload.opts, payload.goalMode === true)
  } catch (error) {
    ctx.respond(
      callId,
      false,
      undefined,
      error instanceof ScriptCallOptionError ? error.message : errorMessageOf(error),
      !(error instanceof ScriptCallOptionError),
    )
    return undefined
  }

  if (opts.gate !== undefined && ctx.host.runGate === undefined) {
    ctx.respond(callId, false, undefined, 'This workflow host cannot run gate commands.', true)
    return undefined
  }
  if (opts.resume !== undefined && ctx.host.resumeAgent === undefined) {
    ctx.respond(callId, false, undefined, 'This workflow host cannot resume agents.', true)
    return undefined
  }

  const scope = readCallScope(payload)
  const workflowRootPath =
    typeof payload.workflowRootPath === 'string' && payload.workflowRootPath !== ''
      ? payload.workflowRootPath
      : 'root'

  let resumed: CompletedChild | undefined
  if (opts.resume !== undefined) {
    resumed = ctx.completedByLabel.get(scopedResumeKey(workflowRootPath, opts.resume))
    if (resumed === undefined) {
      const known = [...ctx.completedByLabel.values()]
        .filter((child) => child.workflowRootPath === workflowRootPath)
        .map((child) => child.label)
      ctx.respond(
        callId,
        false,
        undefined,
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
    if (!comp.ok) {
      ctx.respond(callId, false, undefined, comp.message, true)
      return undefined
    }
    compiledSchema = comp.compiled
  }

  if (ctx.agentCount() >= ctx.agentCap) {
    ctx.respond(callId, false, undefined, `Workflow exceeded its cap of ${ctx.agentCap} agents.`, true)
    return undefined
  }

  const index = ctx.nextCallIndex()
  ctx.incrementAgentCount()
  const maxAttempts = opts.maxAttempts ?? 1
  const previousAttempts =
    ctx.retryFailedCalls && maxAttempts > 1 ? ctx.replay.terminalFailureAttempt(scope) : 0
  const logicalId =
    scope.scopePath === 'root' ? String(scope.scopeCallIndex) : `${scope.scopePath}:${scope.scopeCallIndex}`
  const agentId = resumed?.agentId ?? `wf-agent-${logicalId}`
  const label = opts.label ?? resumed?.label ?? derivedLabel(opts.prompt)
  const agentType = resumed?.agentType ?? opts.agentType ?? 'assistant'
  const model = resumed !== undefined ? resumed.model : opts.model
  const isolation = resumed !== undefined ? resumed.isolation : opts.isolation
  const nodeId = resumed !== undefined ? undefined : opts.nodeId
  ctx.openLaunches.set(callId, label)
  ctx.nodeIndexByCallId.set(callId, index)

  const node: WorkflowNodeState = {
    id: `agent-${index}`,
    kind: 'agent',
    status: 'pending',
    label,
    agentType,
    prompt: opts.prompt,
    ...(model !== undefined ? { model } : {}),
    ...(compiledSchema !== undefined ? { schema: compiledSchema.schema } : {}),
    ...(payload.ambientPhaseIndex !== undefined ? { phaseIndex: payload.ambientPhaseIndex } : {}),
    ...(payload.ambientPhaseTitle !== undefined ? { phaseTitle: payload.ambientPhaseTitle } : {}),
    ...(opts.gate !== undefined ? { gateCommand: opts.gate } : {}),
  }
  ctx.emitNode(index, node)

  return {
    opts,
    scope,
    workflowRootPath,
    compiledSchema,
    index,
    attemptLimit: previousAttempts + maxAttempts,
    agentId,
    label,
    agentType,
    model,
    isolation,
    nodeId,
    node,
    keyInput: {
      prompt: opts.prompt,
      label: opts.label,
      model: opts.model,
      agentType: opts.agentType,
      effort: opts.effort,
      isolation: opts.isolation,
      gate: opts.gate,
      resume: opts.resume,
      attachments: opts.attachments,
      maxSubagentDepth: opts.maxSubagentDepth,
      cwd: opts.cwd,
      nodeId: opts.nodeId,
      schema: opts.schema,
    },
    resumed,
  }
}

async function replayFailedAttempts(
  ctx: RuntimeSharedContext,
  cfg: ResolvedAgentCallConfig,
  callId: number,
  payload: WorkerAgentCallPayload,
  recordAttempt: RecordAgentAttempt,
): Promise<AgentReplayOutcome> {
  const { opts, scope, attemptLimit, agentId, node, keyInput } = cfg
  const maxAttempts = opts.maxAttempts ?? 1
  const resumeAgent = ctx.host.resumeAgent

  const state: AgentReplayOutcome = {
    handled: false,
    attempt: 1,
    attemptIndex: cfg.index,
    attemptPrompt: opts.prompt,
    attemptKey: agentJournalKey(keyInput),
    resumeTarget: cfg.resumed,
    reattachEntry: undefined,
    replayedEntry: undefined,
  }

  const firstStarted =
    ctx.inPlaceResume && ctx.replay.history(scope, 1) === undefined
      ? ctx.replay.startedAgent(scope, 1, state.attemptKey)
      : undefined
  if (firstStarted !== undefined) {
    state.reattachEntry = firstStarted
  } else {
    const res = ctx.replay.match(scope, state.attemptKey, 'agent', {
      attempt: 1,
      allowFailure: maxAttempts > 1,
      resumed: opts.resume !== undefined,
    })
    if (res.conflictError !== undefined) {
      ctx.respond(callId, false, undefined, res.conflictError, true)
      return { ...state, handled: true }
    }
    if (res.hit && res.entry?.type === 'agent') state.replayedEntry = res.entry
  }

  while (state.replayedEntry !== undefined && !state.replayedEntry.ok) {
    const failed = state.replayedEntry
    const redactedError = ctx.redactText(failed.error ?? 'Agent failed.')
    if (failed.execution !== undefined) applyExecutionToNode(node, failed.execution)
    if (failed.model !== undefined && failed.model.trim() !== '') node.model = failed.model.trim()
    if (failed.gate !== undefined) node.gate = failed.gate
    node.attempt = state.attempt
    node.status = 'failed'
    node.cached = true
    node.error = redactedError
    ctx.incrementReplayedCount()
    if (!ctx.inPlaceResume || ctx.inheritedEntries?.has(failed) === true) {
      const { type: _t, v: _v, seq: _s, scopePath: _sp, scopeCallIndex: _sc, ...rest } = failed
      await recordAttempt({ ...rest, error: redactedError, index: state.attemptIndex })
    }
    ctx.emitNode(cfg.index, node)

    const persistedHandle =
      failed.execution?.executionId ??
      (failed.execution?.conversationId !== undefined ? String(failed.execution.conversationId) : undefined)
    const canRetry = state.attempt < attemptLimit && persistedHandle !== undefined && resumeAgent !== undefined
    if (!canRetry) {
      if (ctx.replay.history(scope, state.attempt + 1) !== undefined) {
        const conflict = ctx.replay.miss(scope)
        if (conflict.conflictError !== undefined) {
          ctx.respond(callId, false, undefined, conflict.conflictError, true)
          return { ...state, handled: true }
        }
      }
      if (persistedHandle !== undefined) {
        recordCompletedLabel(ctx.completedByLabel, completedChildOf(cfg, { resumeRef: persistedHandle }))
      }
      const metaRes = buildAgentWithMetaResult({
        ok: false,
        output: null,
        attempts: state.attempt,
        error: redactedError,
        timedOut: failed.timedOut === true,
        execution: failed.execution,
        gate: failed.gate,
      })
      ctx.respond(callId, true, payload.withMeta === true ? metaRes : null)
      return { ...state, handled: true }
    }

    state.resumeTarget = completedChildOf(cfg, { resumeRef: persistedHandle })
    state.attemptPrompt = agentRetryPrompt(opts.prompt, state.attempt, redactedError)
    state.attempt++
    state.attemptIndex = ctx.nextCallIndex()
    state.attemptKey = agentJournalKey({ ...keyInput, prompt: state.attemptPrompt, resume: agentId })
    const nextStarted =
      ctx.inPlaceResume && ctx.replay.history(scope, state.attempt) === undefined
        ? ctx.replay.startedAgent(scope, state.attempt, state.attemptKey)
        : undefined
    if (nextStarted !== undefined) {
      state.reattachEntry = nextStarted
      state.replayedEntry = undefined
      break
    }
    const next = ctx.replay.match(scope, state.attemptKey, 'agent', {
      attempt: state.attempt,
      allowFailure: true,
      resumed: true,
    })
    if (next.conflictError !== undefined) {
      ctx.respond(callId, false, undefined, next.conflictError, true)
      return { ...state, handled: true }
    }
    state.replayedEntry = next.hit && next.entry?.type === 'agent' ? next.entry : undefined
  }

  return state
}

async function replayCachedSuccess(
  ctx: RuntimeSharedContext,
  cfg: ResolvedAgentCallConfig,
  replayState: AgentReplayOutcome,
  callId: number,
  payload: WorkerAgentCallPayload,
  recordAttempt: RecordAgentAttempt,
): Promise<boolean> {
  let replayedEntry = replayState.replayedEntry
  if (replayedEntry !== undefined && replayedEntry.ok && cfg.compiledSchema !== undefined) {
    const recheck = applySchema({ ok: true, text: replayedEntry.text ?? '' }, cfg.compiledSchema)
    if (!recheck.ok) {
      replayedEntry = undefined
      const conflict = ctx.replay.miss(cfg.scope)
      if (conflict.conflictError !== undefined) {
        ctx.respond(callId, false, undefined, conflict.conflictError, true)
        return true
      }
    }
  }
  if (replayedEntry === undefined || !replayedEntry.ok) return false

  const { node, compiledSchema } = cfg
  if (replayedEntry.execution !== undefined) applyExecutionToNode(node, replayedEntry.execution)
  if (replayedEntry.model !== undefined && replayedEntry.model.trim() !== '') node.model = replayedEntry.model.trim()
  if (replayedEntry.gate !== undefined) node.gate = replayedEntry.gate
  node.prompt = replayedEntry.prompt ?? replayState.attemptPrompt
  node.attempt = replayedEntry.attempt ?? replayState.attempt
  node.status = 'done'
  node.cached = true
  const at = Date.now()
  node.startedAt = at
  node.settledAt = at
  node.durationMs = 0
  const replayedText = replayedEntry.text ?? ''
  const parsedOutput = parseStructuredOutput(replayedText, compiledSchema)
  if (compiledSchema !== undefined) {
    if (parsedOutput !== null) node.output = parsedOutput
  } else if (replayedText.trim() !== '') {
    node.output = replayedText
  }
  ctx.incrementReplayedCount()

  const nativeResumeRef =
    replayedEntry.execution?.conversationId !== undefined && replayedEntry.execution.executionId === undefined
      ? String(replayedEntry.execution.conversationId)
      : undefined
  recordCompletedLabel(
    ctx.completedByLabel,
    completedChildOf(cfg, nativeResumeRef !== undefined ? { resumeRef: nativeResumeRef } : { replayed: true }),
  )
  ctx.emitNode(cfg.index, node)
  if (!ctx.inPlaceResume || ctx.inheritedEntries?.has(replayedEntry) === true) {
    await recordAttempt({
      index: replayState.attemptIndex,
      key: replayedEntry.key,
      ok: true,
      text: replayedText,
      ...(replayedEntry.resumed === true ? { resumed: true } : {}),
      ...(replayedEntry.model !== undefined ? { model: replayedEntry.model } : {}),
      ...(replayedEntry.execution !== undefined ? { execution: replayedEntry.execution } : {}),
      ...(replayedEntry.gate !== undefined ? { gate: replayedEntry.gate } : {}),
      ...(replayedEntry.attempt !== undefined ? { attempt: replayedEntry.attempt } : {}),
      ...(replayedEntry.prompt !== undefined ? { prompt: replayedEntry.prompt } : {}),
    })
  }
  const metaRes = buildAgentWithMetaResult({
    ok: true,
    output: parsedOutput,
    attempts: replayedEntry.attempt ?? 1,
    execution: replayedEntry.execution,
    gate: replayedEntry.gate,
  })
  ctx.respond(callId, true, payload.withMeta === true ? metaRes : parsedOutput)
  return true
}

function isNativeReattachOf(entry: StartedAgentEntry | undefined): boolean {
  return entry !== undefined && entry.execution.conversationId !== undefined && entry.execution.executionId === undefined
}

async function acquireAgentPermit(ctx: RuntimeSharedContext, isNativeReattach: boolean): Promise<boolean | undefined> {
  if (!isNativeReattach) await waitReadyGate(ctx.options.runtimeReadyGate, ctx.enterReadyGate, ctx.leaveReadyGate)
  if (ctx.isAborted() || ctx.isWorkerStopped()) return undefined
  const acquiredPermit = !isNativeReattach
  if (acquiredPermit) await ctx.semaphore.acquire()
  if (ctx.isAborted() || ctx.isWorkerStopped()) {
    if (acquiredPermit) ctx.semaphore.release()
    return undefined
  }
  return acquiredPermit
}

function spawnRequestIdOf(
  ctx: RuntimeSharedContext,
  cfg: ResolvedAgentCallConfig,
  state: AgentAttemptState,
  currentReattach: StartedAgentEntry | undefined,
): string | undefined {
  if (currentReattach !== undefined) return currentReattach.requestId
  if (ctx.options.runId === undefined) return undefined
  return `helmx:spawn:${ctx.options.runId}:${cfg.scope.scopePath}:${cfg.scope.scopeCallIndex}:${state.attempt}`
}

function resumeAgentOptionsOf(
  cfg: ResolvedAgentCallConfig,
  resumeTarget: CompletedChild,
  spawnRequestId: string | undefined,
  callbacks: AgentCallbacks,
): ResumeAgentOptions {
  const { opts, compiledSchema } = cfg
  return {
    ...(resumeTarget.resumeRef !== undefined ? { resumeRef: resumeTarget.resumeRef } : {}),
    ...(spawnRequestId !== undefined ? { requestId: spawnRequestId } : {}),
    ...(compiledSchema !== undefined ? { schema: compiledSchema } : {}),
    ...(opts.gate !== undefined ? { gate: opts.gate } : {}),
    ...(opts.gateTimeoutMs !== undefined ? { gateTimeoutMs: opts.gateTimeoutMs } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.attachments !== undefined ? { attachments: opts.attachments } : {}),
    ...(opts.maxSubagentDepth !== undefined ? { maxSubagentDepth: opts.maxSubagentDepth } : {}),
    onResolved: callbacks.onResolved,
    ...(opts.gate !== undefined ? { onGateResult: callbacks.onGateResult } : {}),
  }
}

function spawnRequestOf(
  cfg: ResolvedAgentCallConfig,
  state: AgentAttemptState,
  launch: AgentLaunchContext,
  callbacks: AgentCallbacks,
): WorkflowSpawnRequest {
  const { opts, agentId, label, agentType, model, isolation, nodeId, compiledSchema } = cfg
  const { payload, currentReattach } = launch
  const reattachConvId = currentReattach?.execution.conversationId
  return {
    agentId,
    index: state.index,
    prompt: state.prompt,
    label,
    agentType,
    ...(model !== undefined ? { model } : {}),
    ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
    ...(opts.maxSubagentDepth !== undefined ? { maxSubagentDepth: opts.maxSubagentDepth } : {}),
    ...(compiledSchema !== undefined ? { schema: compiledSchema } : {}),
    ...(isolation !== undefined ? { isolation } : {}),
    ...(payload.ambientPhaseIndex !== undefined ? { phaseIndex: payload.ambientPhaseIndex } : {}),
    ...(payload.ambientPhaseTitle !== undefined ? { phaseTitle: payload.ambientPhaseTitle } : {}),
    ...(opts.gate !== undefined ? { gate: opts.gate } : {}),
    ...(opts.gateTimeoutMs !== undefined ? { gateTimeoutMs: opts.gateTimeoutMs } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.attachments !== undefined ? { attachments: opts.attachments } : {}),
    ...(reattachConvId === undefined && nodeId !== undefined ? { nodeId } : {}),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    ...(launch.spawnRequestId !== undefined ? { requestId: launch.spawnRequestId } : {}),
    ...(reattachConvId !== undefined
      ? {
          reattach: {
            conversationId: reattachConvId,
            ...(currentReattach?.execution.effectiveCwd !== undefined
              ? { effectiveCwd: currentReattach.execution.effectiveCwd }
              : {}),
          },
        }
      : {}),
    onResolved: callbacks.onResolved,
    ...(opts.gate !== undefined ? { onGateResult: callbacks.onGateResult } : {}),
  }
}

async function launchAgentAttempt(
  ctx: RuntimeSharedContext,
  cfg: ResolvedAgentCallConfig,
  state: AgentAttemptState,
  launch: AgentLaunchContext,
): Promise<{ result: WorkflowSpawnResult; pendingStartedWrite: Promise<void> | undefined }> {
  const { node, agentId, scope } = cfg
  const { currentReattach, isNativeReattach, acquiredPermit } = launch
  let pendingStartedWrite: Promise<void> | undefined
  let nativeReattachResolved = false
  const coordKey = journalCoordKey(scope, state.attempt)
  if (isNativeReattach) ctx.enterNativeReattachSetup()
  const markNativeReattachResolved = (): void => {
    if (!isNativeReattach || nativeReattachResolved) return
    nativeReattachResolved = true
    ctx.leaveNativeReattachSetup()
    ctx.pendingNativeReattaches.delete(coordKey)
    if (ctx.pendingNativeReattaches.size === 0) ctx.fireReattachHorizon()
  }

  const callbacks: AgentCallbacks = {
    onResolved(info, resolvedModel, resolvedThinkingLevel) {
      applyExecutionToNode(node, info, resolvedModel, resolvedThinkingLevel)
      markNativeReattachResolved()
      if (!ctx.inflightAgents.has(agentId)) return
      if (currentReattach === undefined && pendingStartedWrite === undefined && launch.spawnRequestId !== undefined) {
        const snap = executionSnapshotOf(node)
        if (snap !== undefined) {
          pendingStartedWrite = ctx.recordAgentBestEffort({
            type: 'agent_started',
            ...scope,
            index: state.index,
            key: state.key,
            attempt: state.attempt,
            requestId: launch.spawnRequestId,
            execution: snap,
          })
        }
      }
      ctx.emitNode(cfg.index, node)
    },
    onGateResult(gateResult) {
      node.gate = gateResult
      if (ctx.inflightAgents.has(agentId)) ctx.emitNode(cfg.index, node)
    },
  }

  ctx.inflightAgents.add(agentId)
  try {
    let result =
      state.resumeTarget !== undefined && launch.resumeAgent !== undefined && currentReattach === undefined
        ? await launch.resumeAgent(
            state.resumeTarget.agentId,
            state.prompt,
            resumeAgentOptionsOf(cfg, state.resumeTarget, launch.spawnRequestId, callbacks),
          )
        : await ctx.host.spawnAgent(spawnRequestOf(cfg, state, launch, callbacks))

    if (result.executionInfo !== undefined) {
      applyExecutionToNode(node, result.executionInfo, result.model, result.thinkingLevel)
    } else {
      if (result.model !== undefined && result.model.trim() !== '') node.model = result.model.trim()
      if (result.thinkingLevel !== undefined) {
        const trimmed = result.thinkingLevel.trim()
        if (trimmed !== '' && trimmed !== 'off') node.thinkingLevel = trimmed
        else delete node.thinkingLevel
      }
    }
    if (result.gate !== undefined && node.gate === undefined) node.gate = result.gate
    if (result.ok) {
      recordCompletedLabel(ctx.completedByLabel, completedChildOf(cfg))
      if (cfg.compiledSchema !== undefined) result = applySchema(result, cfg.compiledSchema)
      if (result.ok && cfg.opts.gate !== undefined) {
        result = await applyGate({
          result,
          command: cfg.opts.gate,
          agentId: cfg.agentId,
          runGate: launch.runGate,
          reported: cfg.node.gate,
          gateTimeoutMs: cfg.opts.gateTimeoutMs,
          effectiveCwd: cfg.node.effectiveCwd,
        })
        if (result.gate !== undefined) cfg.node.gate = result.gate
      }
    }
    if (node.gate?.timedOut === true) result = { ...result, timedOut: true }
    return { result, pendingStartedWrite }
  } catch (error) {
    return { result: { ok: false, error: ctx.redactText(errorMessageOf(error)) }, pendingStartedWrite }
  } finally {
    markNativeReattachResolved()
    ctx.inflightAgents.delete(agentId)
    if (acquiredPermit) ctx.semaphore.release()
  }
}

async function executeAndSettleAgent(
  ctx: RuntimeSharedContext,
  cfg: ResolvedAgentCallConfig,
  initial: AgentReplayOutcome,
  callId: number,
  payload: WorkerAgentCallPayload,
  recordAttempt: RecordAgentAttempt,
): Promise<void> {
  const { opts, node, compiledSchema, index, agentId, keyInput, attemptLimit } = cfg
  if (cfg.resumed?.replayed === true) {
    ctx.respond(
      callId,
      false,
      undefined,
      `agent() opts.resume: "${opts.resume}" only exists as a replayed (cached) context with no live ` +
        'conversation in this run to continue; a replayed context cannot be resumed. Re-run the workflow without resumeFromRunId.',
      true,
    )
    return
  }
  const runGate = ctx.host.runGate?.bind(ctx.host)
  const resumeAgent = ctx.host.resumeAgent?.bind(ctx.host)
  const state: AgentAttemptState = {
    attempt: initial.attempt,
    index: initial.attemptIndex,
    prompt: initial.attemptPrompt,
    key: initial.attemptKey,
    resumeTarget: initial.resumeTarget,
    reattachEntry: initial.reattachEntry,
  }

  for (;;) {
    const currentReattach = state.reattachEntry
    state.reattachEntry = undefined
    const isNativeReattach = isNativeReattachOf(currentReattach)
    const acquiredPermit = await acquireAgentPermit(ctx, isNativeReattach)
    if (acquiredPermit === undefined) {
      respondWorkflowAborted(ctx, callId)
      return
    }

    const startedAt = Date.now()
    node.status = 'running'
    node.attempt = state.attempt
    node.prompt = state.prompt
    node.startedAt = startedAt
    delete node.cached
    delete node.error
    if (state.attempt > 1) delete node.gate
    ctx.emitNode(index, node)

    const launchContext: AgentLaunchContext = {
      callId,
      payload,
      recordAttempt,
      currentReattach,
      isNativeReattach,
      acquiredPermit,
      spawnRequestId: spawnRequestIdOf(ctx, cfg, state, currentReattach),
      runGate,
      resumeAgent,
    }
    const { result, pendingStartedWrite } = await launchAgentAttempt(ctx, cfg, state, launchContext)
    if (pendingStartedWrite !== undefined) await pendingStartedWrite
    if (ctx.isWorkerStopped() || ctx.isSuspended()) return

    const finishedAt = Date.now()
    node.settledAt = finishedAt
    node.durationMs = finishedAt - startedAt
    const execution = executionSnapshotOf(node)

    if (result.ok) {
      const text = result.text ?? ''
      const parsedOutput = parseStructuredOutput(text, compiledSchema)
      node.status = 'done'
      if (compiledSchema !== undefined) {
        if (parsedOutput !== null) node.output = parsedOutput
      } else if (text.trim() !== '') {
        node.output = text
      }
      ctx.emitNode(index, node)
      await recordAttempt({
        index: state.index,
        key: state.key,
        ok: true,
        text,
        ...(state.resumeTarget !== undefined ? { resumed: true } : {}),
        attempt: state.attempt,
        prompt: state.prompt,
        ...(node.model !== undefined ? { model: node.model } : {}),
        ...(execution !== undefined ? { execution } : {}),
        ...(node.gate !== undefined ? { gate: node.gate } : {}),
      })
      const metaRes = buildAgentWithMetaResult({ ok: true, output: parsedOutput, attempts: state.attempt, execution, gate: node.gate })
      ctx.respond(callId, true, payload.withMeta === true ? metaRes : parsedOutput)
      return
    }

    const resumeRef = node.executionId ?? (node.conversationId !== undefined ? String(node.conversationId) : undefined)
    const failureHandle = resumeRef !== undefined ? completedChildOf(cfg, { resumeRef }) : undefined
    if (failureHandle !== undefined) recordCompletedLabel(ctx.completedByLabel, failureHandle)
    const redactedErr = ctx.redactText(result.error ?? 'Agent failed.')
    const failedAttempt = {
      index: state.index,
      key: state.key,
      ok: false as const,
      ...(state.resumeTarget !== undefined ? { resumed: true as const } : {}),
      attempt: state.attempt,
      prompt: state.prompt,
      error: redactedErr,
      ...(node.model !== undefined ? { model: node.model } : {}),
      ...(result.timedOut === true ? { timedOut: true } : {}),
      ...(execution !== undefined ? { execution } : {}),
      ...(node.gate !== undefined ? { gate: node.gate } : {}),
    }

    if (failureHandle !== undefined && state.attempt < attemptLimit && resumeAgent !== undefined) {
      await recordAttempt(failedAttempt)
      state.prompt = agentRetryPrompt(opts.prompt, state.attempt, redactedErr)
      state.attempt++
      state.resumeTarget = failureHandle
      state.index = ctx.nextCallIndex()
      state.key = agentJournalKey({ ...keyInput, prompt: state.prompt, resume: agentId })
      node.status = 'pending'
      node.attempt = state.attempt
      ctx.emitNode(index, node)
      continue
    }

    node.status = 'failed'
    node.error = redactedErr
    ctx.emitNode(index, node)
    await recordAttempt(failedAttempt)
    const metaRes = buildAgentWithMetaResult({
      ok: false,
      output: null,
      attempts: state.attempt,
      error: redactedErr,
      timedOut: result.timedOut === true,
      execution,
      gate: node.gate,
    })
    ctx.respond(callId, true, payload.withMeta === true ? metaRes : null)
    return
  }
}

/** Handles one worker `agent()` / `goal()` call end-to-end (config -> replay -> live execution). */
export async function handleAgentCall(
  ctx: RuntimeSharedContext,
  callId: number,
  payload: WorkerAgentCallPayload,
): Promise<void> {
  const cfg = resolveAgentCallConfig(ctx, callId, payload)
  if (cfg === undefined) return
  const recordAttempt: RecordAgentAttempt = (entry) => ctx.recordAgentBestEffort({ type: 'agent', ...cfg.scope, ...entry })
  const replayOutcome = await replayFailedAttempts(ctx, cfg, callId, payload, recordAttempt)
  if (replayOutcome.handled) return
  if (await replayCachedSuccess(ctx, cfg, replayOutcome, callId, payload, recordAttempt)) return
  await executeAndSettleAgent(ctx, cfg, replayOutcome, callId, payload, recordAttempt)
}
