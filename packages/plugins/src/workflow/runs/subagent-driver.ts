/**
 * runs/subagent-driver.ts — Background single-subagent driver, resumeByRunId,
 * in-place reattach, same-runId model-switch restart, and settlement.
 */
import { deferredTask, taskWait } from '../../task-lifetime.js'
import {
  HelmxError,
  MODEL_THINKING_LEVELS,
  agentGateResultMissingError,
  errorMessageOf,
  redactJsonValue,
  sanitizeAgentExecutionInfo,
  sanitizeAgentGateResult,
  type AgentExecutionInfo,
  type AgentGateResult,
  type AgentSpawnRequest,
  type JsonSchema,
} from '@helmx/protocol'
import { encodeBoundedJson, MAX_WORKER_MESSAGE_BYTES, RUN_SETUP_TIMEOUT_MS } from '../budgets.js'
import {
  extractWorktreeExecutionMeta,
  continuedSource, type ExecutionSource, workIdentity,
  type WorkBinding,
  parseWorkflowSpawnMeta,
  withWorkflowSpawnMeta,
  type WorkflowNodeState,
  type WorkflowRunSummary,
} from '../../contracts.js'
import {
  classifyRunFailureCode,
  inspectRunResumability,
  isExternalSubagentWithoutConversation,
} from './recovery.js'
import { writeRedactedStderr } from './diagnostics.js'
import type { ActionOrigin } from '../action-origin.js'
import type { RunCoordinatorCore } from './run-coordinator.js'
import { compactObj, newRunId } from './run-repository.js'
import { applyNodeModelSpec, executionHandle } from '../agent-execution.js'
import { abortChildConversation, deriveSubagentNameFromPrompt, readConversationModelSpec } from './spawn-bridge.js'
import type {
  ActiveRun,
  InPlaceSubagentRestartResult,
  PersistedSubagentSpec,
  RunDetail,
  SubagentRunHeader,
} from './types.js'

const SUBAGENT_RESUME_PROMPT = '前次执行中断或未通过验收，请检查当前工作区状态并继续完成原任务。'
const SUBAGENT_MODEL_SWITCH_PROMPT = '模型已切换，请基于当前工作区与会话上下文继续完成原任务。'

function baseSpawnFromSpec(spec: PersistedSubagentSpec, runId?: string): Partial<AgentSpawnRequest> {
  const hasMeta = runId !== undefined || spec.maxSubagentDepth !== undefined
  return compactObj({
    agentType: spec.agentType,
    isolation: spec.isolation,
    gate: spec.gate,
    gateTimeoutMs: spec.gateTimeoutMs,
    schema: spec.schema,
    meta: hasMeta ? withWorkflowSpawnMeta(undefined, compactObj({ runId, maxSubagentDepth: spec.maxSubagentDepth })) : undefined,
  })
}

export interface BackgroundOptions {
  source?: ExecutionSource
  callerConversationId?: number
  upstream?: ActionOrigin
  work?: WorkBinding
  inputIds?: readonly string[]
  parentToolCallId?: string
  label?: string
  notifyParentOnSettle?: boolean
  replayedFrom?: string
}

function subagentNode(label: string, startedAt: number, spec: Pick<PersistedSubagentSpec, 'agentType' | 'model' | 'gate'>): WorkflowNodeState {
  return compactObj<WorkflowNodeState>({
    id: 'subagent-0',
    kind: 'agent',
    label,
    status: 'running',
    startedAt,
    agentType: spec.agentType,
    model: spec.model,
    gateCommand: spec.gate,
  })
}

type SpawnOutcome = { ok: true; raw: unknown } | { ok: false; error: unknown }

interface SpawnState {
  execution?: AgentExecutionInfo
  gate?: AgentGateResult
  earlyFailure?: unknown
}

export class SubagentRunDriver {
  constructor(private readonly core: RunCoordinatorCore) {}

  async launchBackgroundAgent(
    request: AgentSpawnRequest,
    options: BackgroundOptions | undefined,
  ): Promise<{ run: WorkflowRunSummary; execution?: AgentExecutionInfo }> {
    encodeBoundedJson(request, MAX_WORKER_MESSAGE_BYTES, 'background subagent request')
    const { host, cancellation, redact } = this.core
    this.core.assertNotClosed()
    host.getConversation(request.parentConversationId)
    if (request.signal?.aborted) throw new HelmxError('aborted', 'spawn 请求在创建前已取消', 409)
    cancellation.assertNotCancelling(request.parentConversationId)

    const runId = newRunId()
    const createdAt = Date.now()
    const parentToolCallId = options?.parentToolCallId || request.parentToolCallId || undefined
    const explicitLabel = options?.label?.trim() ?? ''
    const resolvedName = explicitLabel !== '' ? redact(explicitLabel) : deriveSubagentNameFromPrompt(request.prompt, redact)
    const name = resolvedName || (request.agentType ? `subagent:${request.agentType}` : 'subagent')
    const agentId = request.agentId ?? `${runId}:subagent-0`
    const deterministicRequestId = request.requestId ?? `helmx:spawn:${runId}`
    const spawnMeta = parseWorkflowSpawnMeta(request.meta)

    const spec: PersistedSubagentSpec = compactObj({
      agentId,
      requestId: deterministicRequestId,
      prompt: redact(request.prompt),
      label: explicitLabel !== '' ? redact(explicitLabel) : undefined,
      agentType: request.agentType || undefined,
      nodeId: request.nodeId,
      cwd: request.cwd !== undefined ? redact(request.cwd) : undefined,
      isolation: request.isolation === 'worktree' ? ('worktree' as const) : undefined,
      gate: request.gate !== undefined ? redact(request.gate) : undefined,
      gateTimeoutMs: request.gateTimeoutMs,
      schema: request.schema !== undefined ? (redactJsonValue(request.schema, redact) as JsonSchema) : undefined,
      maxSubagentDepth: spawnMeta.maxSubagentDepth,
      model: request.model !== undefined ? redact(request.model) : undefined,
      effort: request.effort,
      fork: request.fork,
      attachments: request.attachments?.map((a) => redact(a)),
      resume: request.resume,
    })

    const requestedModel = request.model?.trim()
    const node = subagentNode(name, createdAt, {
      agentType: request.agentType || undefined,
      model: requestedModel ? redact(requestedModel) : undefined,
      gate: request.gate !== undefined ? redact(request.gate) : undefined,
    })

    const header: SubagentRunHeader = compactObj({
      id: runId,
      kind: 'subagent' as const,
      source: options?.source,
      spawnParent: this.core.spawnParent?.(request.parentConversationId, options?.callerConversationId, options?.upstream?.spawnParent),
      ...workIdentity(options?.work),
      name,
      conversationId: request.parentConversationId,
      parentToolCallId,
      status: 'running' as const,
      phase: 'running' as const,
      createdAt,
      updatedAt: createdAt,
      notifyParentOnSettle: options?.notifyParentOnSettle ?? true,
      agentType: request.agentType || undefined,
      replayedFrom: options?.replayedFrom,
    })
    const detail: RunDetail = { id: runId, subagentSpec: spec }

    const run = await this.core.registerAndPersistActiveRun(header, detail, { initialNode: node })
    this.core.emitEventSafe('workflow.updated', { run: this.core.liveSummaryOf(run) })

    const { ready, state } = this.driveSubagentRun(run, node, spec, request)
    await ready
    if (state.earlyFailure !== undefined) {
      await run.done
      throw state.earlyFailure
    }
    return compactObj({ run: this.core.liveSummaryOf(run), execution: state.execution })
  }

  async resumeSubagentByRunId(
    replayHeader: SubagentRunHeader,
    replayDetail: RunDetail,
    opts: BackgroundOptions & { explicitLabel?: string; hasSources: boolean },
  ): Promise<WorkflowRunSummary> {
    if (opts.hasSources) {
      throw new HelmxError('validation_error', '对单子代理执行 resumeFromRunId 时不允许同时提供 name/script/scriptPath', 400)
    }
    const verdict = inspectRunResumability(replayHeader, replayDetail, this.core.resumabilityContext(), { mode: 'explicit_resume' })
    if (!verdict.resumable) {
      throw new HelmxError(verdict.code, verdict.reason, 400, { runId: replayHeader.id, status: replayHeader.status })
    }
    if (verdict.kind !== 'subagent' || verdict.resumeRef === undefined) {
      throw new HelmxError('validation_error', `后台子代理 ${replayHeader.id} 缺少可续接执行句柄或持久化规格`, 400)
    }
    try {
      this.core.host.getConversation(replayHeader.conversationId)
    } catch {
      throw new HelmxError('not_found', `会话 ${replayHeader.conversationId} 不存在`, 404)
    }

    using _resume = this.core.acquireResume(replayHeader.id)
    const started = await this.launchBackgroundAgent(
      {
        parentConversationId: replayHeader.conversationId,
        prompt: SUBAGENT_RESUME_PROMPT,
        resume: verdict.resumeRef,
        ...baseSpawnFromSpec(verdict.spec),
      },
      compactObj({
        source: opts.upstream?.source ?? continuedSource(opts.source, replayHeader),
        upstream: opts.upstream,
        callerConversationId: opts.callerConversationId,
        work: opts.work,
        parentToolCallId: opts.parentToolCallId,
        label: opts.explicitLabel ?? (replayHeader.name !== '' ? replayHeader.name : undefined),
        notifyParentOnSettle: opts.notifyParentOnSettle ?? true,
        replayedFrom: replayHeader.id,
      }),
    )
    return started.run
  }

  reattachSubagentRun(header: SubagentRunHeader, detail: RunDetail): Promise<void> | undefined {
    const spec = detail.subagentSpec
    if (spec === undefined) {
      throw new HelmxError('missing_subagent_spec', `后台子代理 ${header.id} 缺少 subagentSpec，无法恢复`, 500)
    }
    if (isExternalSubagentWithoutConversation(header, detail)) {
      throw new HelmxError(
        'unsupported_runtime',
        `外部运行时子代理 ${header.id} 无原生 conversationId，禁止原位重跑非幂等任务；应以失败中断收口并经显式 resume 续接`,
        409,
        compactObj({ runId: header.id, executionId: header.execution?.executionId }),
      )
    }
    const resumedSpec = { ...spec }
    const run = this.core.createActiveRun(header, { ...detail, subagentSpec: resumedSpec })
    const existingNode = run.progress.orderedNodes()[0]
    const specModel = spec.model?.trim()
    const node: WorkflowNodeState = existingNode
      ? compactObj({ ...existingNode, status: 'running' as const, model: existingNode.model ?? (specModel || undefined) })
      : subagentNode(header.name, header.createdAt, { ...spec, model: specModel || undefined })
    run.progress.setNode(0, node, true)
    this.core.registerActiveRun(run)

    const { ready } = this.driveSubagentRun(run, node, resumedSpec)
    return run.header.execution?.conversationId !== undefined ? ready : undefined
  }

  private driveSubagentRun(run: ActiveRun<SubagentRunHeader>, node: WorkflowNodeState, spec: PersistedSubagentSpec, request?: AgentSpawnRequest) {
    const { host, redact } = this.core
    const { header } = run
    const state: SpawnState = { execution: header.execution }
    let stage: 'starting' | 'running' | 'settled' | 'timedOut' = 'starting'
    const terminal = () => stage === 'settled' || stage === 'timedOut'
    const parentSignal = request?.signal
    const { promise: ready, resolve: releaseSetup } = taskWait(undefined, {
      signal: parentSignal,
      onAbort: () => { if (!this.core.isRunSuspending(run)) run.abort.abort() },
      timeoutMs: RUN_SETUP_TIMEOUT_MS,
      onTimeout: () => {
        const error = new HelmxError('workflow_setup_timeout', `后台子代理 ${run.runId} 在 ${RUN_SETUP_TIMEOUT_MS}ms 内未建立执行句柄`, 504)
        void finish({ ok: false, error }, true)
        run.abort.abort()
        for (const childId of run.childConversations) abortChildConversation(host, run, childId)
      },
    })
    const finish = (outcome: SpawnOutcome, timedOut = false) => {
      if (terminal()) return
      const rejected = request !== undefined && stage === 'starting' && !outcome.ok
      if (rejected) state.earlyFailure = outcome.error
      stage = timedOut ? 'timedOut' : 'settled'
      releaseSetup()
      return this.settleSubagent(run, node, spec, state, outcome, rejected)
    }

    run.abort.signal.addEventListener(
      'abort',
      () => {
        if (terminal()) return
        if (!this.core.isRunSuspending(run)) {
          for (const childId of [...run.childConversations]) abortChildConversation(host, run, childId)
        }
        queueMicrotask(() => {
          void finish({ ok: false, error: new HelmxError('aborted', '后台子代理执行已取消', 409) })
        })
      },
      { once: true },
    )

    const onResolved = (raw: unknown): void => {
      if (terminal()) {
        if (stage === 'timedOut' && typeof raw === 'object' && raw !== null && 'conversationId' in raw && typeof raw.conversationId === 'number') {
          void abortChildConversation(host, run, raw.conversationId)
        }
        return
      }
      encodeBoundedJson(raw, MAX_WORKER_MESSAGE_BYTES, 'background subagent execution info')
      const info = sanitizeAgentExecutionInfo(raw, { agentId: spec.agentId })
      state.execution = info
      // Register the child for cancellation even if its worktree metadata fails validation.
      Object.assign(node, executionHandle(info))
      if (info.conversationId !== undefined) {
        const resolvedSpec = readConversationModelSpec(host, info.conversationId)
        applyNodeModelSpec(node, resolvedSpec.model !== undefined ? redact(resolvedSpec.model) : undefined, resolvedSpec.thinkingLevel)
        this.core.recordChildConversation(run, info.conversationId)
        if (run.abort.signal.aborted && !this.core.isRunSuspending(run)) abortChildConversation(host, run, info.conversationId)
      }
      Object.assign(node, extractWorktreeExecutionMeta(info))
      header.execution = redactJsonValue(info, redact) as AgentExecutionInfo
      header.updatedAt = Date.now()
      void this.core.persistRun(run, true).catch((e) => writeRedactedStderr(redact, `workflow ${run.runId}: flush onResolved failed`, e))
      this.core.emitEventSafe('workflow.updated', { run: this.core.liveSummaryOf(run) })
      stage = 'running'
      releaseSetup()
      request?.onResolved?.(info)
    }

    const onGateResult = (raw: unknown): void => {
      encodeBoundedJson(raw, MAX_WORKER_MESSAGE_BYTES, 'background subagent gate result')
      const gate = sanitizeAgentGateResult(raw, { agentId: spec.agentId })
      state.gate = gate
      node.gate = compactObj({ ok: gate.ok, output: redact(gate.output), exitCode: gate.exitCode, timedOut: gate.timedOut })
      request?.onGateResult?.(gate)
    }

    let turn = new AbortController()
    // A restarted turn reuses the run id. Only its own callbacks may publish execution facts.
    function callbacks(owner: AbortController) {
      return {
        signal: AbortSignal.any([run.abort.signal, owner.signal]),
        onResolved: (raw: unknown) => { if (!owner.signal.aborted) onResolved(raw) },
        onGateResult: spec.gate === undefined ? undefined : (raw: unknown) => {
          if (!owner.signal.aborted && !terminal()) onGateResult(raw)
        },
      }
    }

    run.restartSubagent = (options) => {
      if (terminal() || run.abort.signal.aborted || this.core.isRunSuspending(run)) {
        return Promise.reject(new HelmxError('switch_model_run_not_running', `运行 ${run.runId} 已终态或正在取消，无法原地重启切换模型`, 409, { runId: run.runId }))
      }
      const childId = node.conversationId
      if (childId === undefined) {
        return Promise.reject(new HelmxError('switch_model_target_not_ready', `运行 ${run.runId} 尚未建立子会话句柄，无法原地重启切换模型`, 409, { runId: run.runId }))
      }
      if (run.pendingRestart) {
        return Promise.reject(new HelmxError('switch_model_restart_in_progress', `运行 ${run.runId} 正在原地切换模型重启中，请勿并发重复提交`, 409, { runId: run.runId }))
      }
      const restart = deferredTask<InPlaceSubagentRestartResult>()
      run.pendingRestart = { options, ...restart }
      turn.abort()
      void abortChildConversation(host, run, childId)
      return restart.promise
    }

    const convId = request ? undefined : header.execution?.conversationId
    const sharedDriverFields = compactObj({
      parentConversationId: header.conversationId,
      agentId: spec.agentId,
      parentToolCallId: header.parentToolCallId,
      ...baseSpawnFromSpec(spec, run.runId),
    })
    if (this.core.closed || this.core.isHostClosing() || parentSignal?.aborted) run.abort.abort()

    void (async () => {
      const { agentId, requestId, prompt, nodeId, cwd, model, effort, fork, attachments, resume } = spec
      let currentProto: AgentSpawnRequest = request
        ? compactObj({
            ...request, ...callbacks(turn), agentId, requestId,
            title: request.title ?? (request.resume === undefined && request.reattach === undefined ? header.name : undefined),
            parentToolCallId: header.parentToolCallId ?? request.parentToolCallId,
            meta: withWorkflowSpawnMeta(request.meta, { runId: run.runId }),
          })
        : compactObj({
            ...sharedDriverFields, prompt, requestId, ...callbacks(turn),
            ...(convId === undefined ? { nodeId, cwd, model, effort, fork, attachments, resume }
              : { reattach: compactObj({ conversationId: convId, effectiveCwd: header.execution?.effectiveCwd }) }),
          })
      let waitForRuntime = !request && convId === undefined
      try {
        while (true) {
          let outcome: SpawnOutcome
          try {
            if (waitForRuntime) await this.core.runtimeReady.promise
            if (run.abort.signal.aborted) throw new HelmxError('aborted', '后台子代理已取消', 409)
            outcome = { ok: true, raw: await host.spawnAgent(currentProto) }
          } catch (error) {
            outcome = { ok: false, error }
          }
          waitForRuntime = false

          const restart = run.pendingRestart
          if (!restart) {
            await finish(outcome)
            return
          }
          turn = new AbortController()
          try {
            if (run.abort.signal.aborted || this.core.isRunSuspending(run)) {
              outcome = { ok: false, error: new HelmxError('aborted', '后台子代理已取消', 409) }
              throw new HelmxError('aborted', `运行 ${run.runId} 已取消，中止原地切模型重启`, 409, { runId: run.runId })
            }
            const childId = node.conversationId
            if (childId === undefined) {
              throw new HelmxError('switch_model_target_not_ready', `运行 ${run.runId} 缺少子会话句柄`, 409, { runId: run.runId })
            }
            const applied = await restart.options.applyModelUpdate(childId)
            const attempt = (node.attempt ?? 1) + 1
            node.attempt = attempt
            this.core.setActiveNodeModel(run, node, redact(applied.model), applied.thinkingLevel)
            delete node.error
            state.gate = undefined
            await this.core.persistRun(run, true)
            this.core.emitEventSafe('workflow.updated', { run: this.core.liveSummaryOf(run) })

            currentProto = compactObj({
              ...sharedDriverFields,
              prompt: restart.options.prompt ?? SUBAGENT_MODEL_SWITCH_PROMPT,
              resume: String(childId),
              requestId: `${requestId}:restart:${attempt}`,
              model: applied.model,
              effort: applied.thinkingLevel,
              ...callbacks(turn),
            })
            run.pendingRestart = undefined
            restart.resolve(compactObj({ nodeId: node.id, conversationId: childId, model: applied.model, thinkingLevel: applied.thinkingLevel, attempt }))
          } catch (error) {
            run.pendingRestart = undefined
            restart.reject(error)
            await finish(outcome)
            return
          }
        }
      } finally {
        run.pendingRestart = undefined
        run.restartSubagent = undefined
      }
    })()

    return { ready, state }
  }

  private async settleSubagent(
    run: ActiveRun<SubagentRunHeader>, node: WorkflowNodeState, spec: PersistedSubagentSpec, state: SpawnState,
    outcome: SpawnOutcome, rejectedBeforeSetup: boolean,
  ): Promise<void> {
    const { redact } = this.core
    let effective = outcome
    if (outcome.ok) {
      try {
        encodeBoundedJson(outcome.raw, MAX_WORKER_MESSAGE_BYTES, 'background subagent result')
        const raw = redactJsonValue(outcome.raw, redact)
        encodeBoundedJson(raw, MAX_WORKER_MESSAGE_BYTES, 'redacted background subagent result')
        if (run.abort.signal.aborted) throw new HelmxError('aborted', '后台子代理执行已取消', 409)
        if (state.gate && !state.gate.ok) throw new HelmxError('gate_failed', state.gate.output, 502)
        if (spec.gate !== undefined && state.gate === undefined && state.execution?.executionId !== undefined) {
          throw agentGateResultMissingError({ agentId: spec.agentId, executionId: state.execution.executionId, command: spec.gate })
        }
        effective = { ok: true, raw }
      } catch (error) {
        effective = { ok: false, error }
      }
    }

    await this.core.executeSettlement(run, (hostClosing) => {
      const completed = effective.ok && !run.abort.signal.aborted && !run.suspended
      const suspending = !completed && this.core.isRunSuspending(run)
      if (!suspending && rejectedBeforeSetup) run.header.notifyParentOnSettle = false
      if (node.conversationId !== undefined) {
        const { model, thinkingLevel } = readConversationModelSpec(this.core.host, node.conversationId)
        const resolved = model === undefined ? undefined : redact(model)
        applyNodeModelSpec(node, resolved, thinkingLevel)
        // An idle switch can change node.model before delivery or a retry after restart.
        if (!suspending && run.header.notifyParentOnSettle && resolved && resolved.length <= 200) {
          run.header.settledModel = compactObj({
            model: resolved,
            thinkingLevel: MODEL_THINKING_LEVELS.find(level => level === thinkingLevel),
          })
        }
      }
      if (suspending) {
        node.status = 'running'
        return { kind: 'suspended' }
      }
      const now = Date.now()
      node.settledAt = now
      node.durationMs = now - (node.startedAt ?? run.header.createdAt)
      if (effective.ok && completed) {
        node.status = 'done'
        node.output = effective.raw
        return { kind: 'completed', value: effective.raw }
      }
      const error = effective.ok ? undefined : effective.error
      const aborted = !effective.ok && (hostClosing || run.abort.signal.aborted || (error instanceof HelmxError && error.code === 'aborted'))
      const message = effective.ok ? '宿主正在关停，后台子代理执行已中止'
        : error instanceof HelmxError ? `[${error.code}] ${error.message}`
        : errorMessageOf(error)
      node.status = aborted ? 'aborted' : 'failed'
      node.error = redact(message.slice(0, 8192))
      return {
        kind: 'terminated', status: node.status, error: node.error,
        errorCode: aborted ? undefined : classifyRunFailureCode(error, message, 'subagent_failed'),
      }
    })
  }
}
