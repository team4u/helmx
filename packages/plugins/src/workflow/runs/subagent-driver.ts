/**
 * runs/subagent-driver.ts — Background single-subagent driver, resumeByRunId,
 * in-place reattach, same-runId model-switch restart, and settlement.
 */
import {
  HelmxError,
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
import { encodeBoundedJson, MAX_WORKER_MESSAGE_BYTES, reserveRun, RUN_SETUP_TIMEOUT_MS } from '../budgets.js'
import {
  extractWorktreeExecutionMeta,
  parseWorkflowSpawnMeta,
  withWorkflowSpawnMeta,
  type WorkflowNodeState,
  type WorkflowRunRequest,
  type WorkflowRunSummary,
} from '../../contracts.js'
import {
  applyTerminalResumability,
  classifyRunFailureCode,
  inspectRunResumability,
  isExternalSubagentWithoutConversation,
} from './recovery.js'
import { assertResumeConversationMatch, writeRedactedStderr, type RunCoordinatorCore } from './run-coordinator.js'
import { applyNodeModelSpec, childIdsOfHeader, compactObj, newRunId } from './run-repository.js'
import { abortChildConversation, deriveSubagentNameFromPrompt, readConversationModelSpec, trackRunWork } from './spawn-bridge.js'
import type {
  ActiveRun,
  InPlaceSubagentRestartOptions,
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

export type SubagentSpawnMode =
  | { isReattach: false; originalRequest: AgentSpawnRequest }
  | { isReattach: true }

export interface SettleSubagentOptions {
  run: ActiveRun
  node: WorkflowNodeState
  outcome: { ok: true; raw: unknown } | { ok: false; error: unknown }
  executionInfo: AgentExecutionInfo | undefined
  gateResult: AgentGateResult | undefined
  agentId: string
  gateCommand: string | undefined
  isReattach: boolean
  onResolvedFiredAtSettle: boolean
  onPreResolveCallerRejection?: (error: unknown) => void
}

export class SubagentRunDriver {
  constructor(
    private readonly core: RunCoordinatorCore,
    private readonly runtimeReadyGate: Promise<void>,
  ) {}

  async startBackgroundAgent(
    request: AgentSpawnRequest,
    options?: { parentToolCallId?: string; label?: string; notifyParentOnSettle?: boolean; replayedFrom?: string },
  ): Promise<{ run: WorkflowRunSummary; execution?: AgentExecutionInfo }> {
    const release = reserveRun()
    let transferred = false
    try {
      return await this.launchBackgroundAgent(request, options, () => { transferred = true; return release })
    } finally {
      if (!transferred) release()
    }
  }

  private async launchBackgroundAgent(
    request: AgentSpawnRequest,
    options: { parentToolCallId?: string; label?: string; notifyParentOnSettle?: boolean; replayedFrom?: string } | undefined,
    transferAdmission: () => () => void,
  ): Promise<{ run: WorkflowRunSummary; execution?: AgentExecutionInfo }> {
    encodeBoundedJson(request, MAX_WORKER_MESSAGE_BYTES, 'background subagent request')
    const { host, cancellation, redact } = this.core.deps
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
    const node: WorkflowNodeState = compactObj({
      id: 'subagent-0',
      kind: 'agent' as const,
      label: name,
      status: 'running' as const,
      startedAt: createdAt,
      agentType: request.agentType || undefined,
      model: requestedModel ? redact(requestedModel) : undefined,
      gateCommand: request.gate !== undefined ? redact(request.gate) : undefined,
    })

    const header: SubagentRunHeader = compactObj({
      id: runId,
      kind: 'subagent' as const,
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
      nodes: [node],
    })
    const detail: RunDetail = { id: runId, subagentSpec: spec, nodes: [node] }

    const run = await this.core.registerAndPersistActiveRun(header, detail, transferAdmission(), { initialNode: node })
    this.core.emitEventSafe('workflow.updated', { run: this.core.liveSummaryOf(run) })

    const { horizonGate, preResolveError, getExecution } = this.driveSubagentRun(run, node, spec, {
      isReattach: false,
      originalRequest: request,
    })

    await horizonGate
    const earlyFailure = preResolveError()
    if (earlyFailure !== undefined) {
      await run.done
      throw earlyFailure
    }
    return compactObj({ run: this.core.liveSummaryOf(run), execution: getExecution() })
  }

  async resumeSubagentByRunId(
    replayHeader: SubagentRunHeader,
    replayDetail: RunDetail,
    request: WorkflowRunRequest,
    opts: { parentToolCallId?: string; explicitLabel?: string; notifyParentOnSettle?: boolean; hasSources: boolean },
    transferAdmission: () => () => void,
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
    assertResumeConversationMatch(replayHeader, request.conversationId)
    try {
      this.core.deps.host.getConversation(replayHeader.conversationId)
    } catch {
      throw new HelmxError('not_found', `会话 ${replayHeader.conversationId} 不存在`, 404)
    }

    this.core.resumingLocks.add(replayHeader.id)
    try {
      const started = await this.launchBackgroundAgent(
        {
          parentConversationId: replayHeader.conversationId,
          prompt: SUBAGENT_RESUME_PROMPT,
          resume: verdict.resumeRef,
          ...baseSpawnFromSpec(verdict.spec),
        },
        compactObj({
          parentToolCallId: opts.parentToolCallId,
          label: opts.explicitLabel ?? (replayHeader.name !== '' ? replayHeader.name : undefined),
          notifyParentOnSettle: opts.notifyParentOnSettle ?? true,
          replayedFrom: replayHeader.id,
        }),
        transferAdmission,
      )
      return started.run
    } finally {
      this.core.resumingLocks.delete(replayHeader.id)
    }
  }

  reattachSubagentRun(header: SubagentRunHeader, detail: RunDetail, releaseAdmission: () => void): Promise<void> | undefined {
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
    const existingNode = detail.nodes?.[0] ?? header.nodes?.[0]
    const specModel = spec.model?.trim()
    const node: WorkflowNodeState = existingNode
      ? compactObj({ ...existingNode, status: 'running' as const, model: existingNode.model ?? (specModel || undefined) })
      : compactObj({
          id: 'subagent-0',
          kind: 'agent' as const,
          label: header.name,
          status: 'running' as const,
          startedAt: header.createdAt,
          agentType: spec.agentType,
          model: specModel || undefined,
          gateCommand: spec.gate,
        })
    const run = this.core.createActiveRun(header, detail, releaseAdmission)
    run.nodesByIndex.set(0, node)
    for (const id of childIdsOfHeader(header)) run.childConversations.add(id)
    this.core.active.set(header.id, run)

    const { horizonGate } = this.driveSubagentRun(run, node, spec, { isReattach: true })
    return header.execution?.conversationId !== undefined ? horizonGate : undefined
  }

  private driveSubagentRun(
    run: ActiveRun,
    node: WorkflowNodeState,
    spec: PersistedSubagentSpec,
    mode: SubagentSpawnMode,
  ): { horizonGate: Promise<void>; preResolveError: () => unknown; getExecution: () => AgentExecutionInfo | undefined } {
    const { host, repo, redact } = this.core.deps
    const header = run.header as SubagentRunHeader
    let executionInfo: AgentExecutionInfo | undefined = header.execution
    let gateResult: AgentGateResult | undefined
    let onResolvedFired = false
    let setupTimedOut = false
    let earlyFailure: unknown
    let settledOnce = false

    let resolveHorizon: () => void = () => {}
    const horizonGate = new Promise<void>((r) => {
      resolveHorizon = r
    })

    const setupTimer = setTimeout(() => {
      const error = new HelmxError('workflow_setup_timeout', `后台子代理 ${run.runId} 在 ${RUN_SETUP_TIMEOUT_MS}ms 内未建立执行句柄`, 504)
      setupTimedOut = true
      earlyFailure = error
      detachParentSignal()
      resolveHorizon()
      void settleOnce({ ok: false, error })
      run.abort.abort()
      for (const childId of run.childConversations) abortChildConversation(host, run, childId)
    }, RUN_SETUP_TIMEOUT_MS)
    setupTimer.unref?.()
    const settleOnce = (outcome: { ok: true; raw: unknown } | { ok: false; error: unknown }): Promise<void> => {
      if (settledOnce) return Promise.resolve()
      settledOnce = true
      clearTimeout(setupTimer)
      if (!outcome.ok && !mode.isReattach && !onResolvedFired) earlyFailure ??= outcome.error
      const settled = this.settleSubagent({
        run,
        node,
        outcome,
        executionInfo,
        gateResult,
        agentId: spec.agentId,
        gateCommand: spec.gate,
        isReattach: mode.isReattach,
        onResolvedFiredAtSettle: onResolvedFired,
        onPreResolveCallerRejection: (err) => {
          earlyFailure ??= err
          resolveHorizon()
        },
      })
      resolveHorizon()
      return settled
    }

    const originalRequest = mode.isReattach ? undefined : mode.originalRequest
    const parentSignal = originalRequest?.signal
    const onParentAbort = (): void => {
      if (!settledOnce && !this.core.isRunSuspending(run) && !onResolvedFired) run.abort.abort()
    }
    parentSignal?.addEventListener('abort', onParentAbort, { once: true })
    const detachParentSignal = () => parentSignal?.removeEventListener('abort', onParentAbort)

    run.abort.signal.addEventListener(
      'abort',
      () => {
        if (settledOnce) return
        if (!this.core.isRunSuspending(run)) {
          for (const childId of [...run.childConversations]) abortChildConversation(host, run, childId)
        }
        queueMicrotask(() => {
          void settleOnce({ ok: false, error: new HelmxError('aborted', '后台子代理执行已取消', 409) })
        })
      },
      { once: true },
    )

    const onResolved = (raw: unknown): void => {
      if (settledOnce) {
        if (setupTimedOut && typeof raw === 'object' && raw !== null && 'conversationId' in raw && typeof raw.conversationId === 'number') {
          void abortChildConversation(host, run, raw.conversationId)
        }
        return
      }
      encodeBoundedJson(raw, MAX_WORKER_MESSAGE_BYTES, 'background subagent execution info')
      const info = sanitizeAgentExecutionInfo(raw, { agentId: spec.agentId })
      executionInfo = info
      if (info.nodeId !== undefined) node.nodeId = info.nodeId
      if (info.conversationId !== undefined) {
        node.conversationId = info.conversationId
        const resolvedSpec = readConversationModelSpec(host, info.conversationId)
        applyNodeModelSpec(node, resolvedSpec.model !== undefined ? redact(resolvedSpec.model) : undefined, resolvedSpec.thinkingLevel)
        run.childConversations.add(info.conversationId)
        if (run.abort.signal.aborted && !this.core.isRunSuspending(run)) abortChildConversation(host, run, info.conversationId)
      }
      if (info.executionId !== undefined) node.executionId = info.executionId
      if (info.effectiveCwd !== undefined) node.effectiveCwd = info.effectiveCwd
      const wt = extractWorktreeExecutionMeta(info)
      if (wt.worktree !== undefined) node.worktree = wt.worktree
      const redactedExec = redactJsonValue(info, redact) as AgentExecutionInfo
      header.execution = redactedExec
      header.childConversationIds = [...run.childConversations]
      header.nodes = [node]
      header.updatedAt = Date.now()
      run.detail.nodes = [node]
      run.detail.subagentMeta = compactObj({ agentType: spec.agentType, execution: redactedExec })
      repo.saveHeader(header)
      void repo.saveDetail(run.detail).then(() => repo.flush()).catch((e) => writeRedactedStderr(redact, `workflow ${run.runId}: flush onResolved failed`, e))
      this.core.emitEventSafe('workflow.updated', { run: this.core.liveSummaryOf(run) })
      onResolvedFired = true
      clearTimeout(setupTimer)
      detachParentSignal()
      resolveHorizon()
      originalRequest?.onResolved?.(info)
    }

    const onGateResult = (raw: unknown): void => {
      encodeBoundedJson(raw, MAX_WORKER_MESSAGE_BYTES, 'background subagent gate result')
      const gate = sanitizeAgentGateResult(raw, { agentId: spec.agentId })
      gateResult = gate
      node.gate = compactObj({ ok: gate.ok, output: redact(gate.output), exitCode: gate.exitCode, timedOut: gate.timedOut })
      originalRequest?.onGateResult?.(gate)
    }

    let currentTurnAbort = new AbortController()
    const forwardRunAbortToTurn = (): void => currentTurnAbort.abort()
    run.abort.signal.addEventListener('abort', forwardRunAbortToTurn, { once: true })

    type PendingRestart = {
      options: InPlaceSubagentRestartOptions
      resolve: (res: InPlaceSubagentRestartResult) => void
      reject: (err: unknown) => void
    }
    let pendingRestart: PendingRestart | undefined

    run.restartSubagent = (options: InPlaceSubagentRestartOptions): Promise<InPlaceSubagentRestartResult> => {
      if (settledOnce || run.abort.signal.aborted || this.core.isRunSuspending(run)) {
        return Promise.reject(new HelmxError('switch_model_run_not_running', `运行 ${run.runId} 已终态或正在取消，无法原地重启切换模型`, 409, { runId: run.runId }))
      }
      const childId = node.conversationId
      if (childId === undefined) {
        return Promise.reject(new HelmxError('switch_model_target_not_ready', `运行 ${run.runId} 尚未建立子会话句柄，无法原地重启切换模型`, 409, { runId: run.runId }))
      }
      if (pendingRestart !== undefined || run.restartingInPlace === true) {
        return Promise.reject(new HelmxError('switch_model_restart_in_progress', `运行 ${run.runId} 正在原地切换模型重启中，请勿并发重复提交`, 409, { runId: run.runId }))
      }
      return new Promise<InPlaceSubagentRestartResult>((resolve, reject) => {
        run.restartingInPlace = true
        pendingRestart = { options, resolve, reject }
        currentTurnAbort.abort()
        void abortChildConversation(host, run, childId)
      })
    }

    const convId = mode.isReattach ? header.execution?.conversationId : undefined
    const sharedDriverFields = compactObj({
      parentConversationId: header.conversationId,
      agentId: spec.agentId,
      parentToolCallId: header.parentToolCallId,
      ...baseSpawnFromSpec(spec, run.runId),
      onResolved,
      onGateResult: spec.gate !== undefined ? onGateResult : undefined,
    })
    const buildInitialProto = (signal: AbortSignal): AgentSpawnRequest =>
      mode.isReattach
        ? compactObj({
            ...sharedDriverFields,
            prompt: spec.prompt,
            requestId: spec.requestId,
            ...(convId !== undefined
              ? { reattach: compactObj({ conversationId: convId, effectiveCwd: header.execution?.effectiveCwd }) }
              : {
                  nodeId: spec.nodeId,
                  cwd: spec.cwd,
                  model: spec.model,
                  effort: spec.effort,
                  fork: spec.fork,
                  attachments: spec.attachments,
                  resume: spec.resume,
                }),
            signal,
          })
        : compactObj({
            ...mode.originalRequest,
            title:
              mode.originalRequest.title ??
              (mode.originalRequest.resume === undefined && mode.originalRequest.reattach === undefined ? header.name : undefined),
            parentToolCallId: header.parentToolCallId ?? mode.originalRequest.parentToolCallId,
            agentId: spec.agentId,
            requestId: spec.requestId,
            meta: withWorkflowSpawnMeta(mode.originalRequest.meta, { runId: run.runId }),
            onResolved,
            onGateResult: spec.gate !== undefined ? onGateResult : undefined,
            signal,
          })

    if (this.core.closed || this.core.isHostClosing() || parentSignal?.aborted) run.abort.abort()

    void (async () => {
      let currentProto = buildInitialProto(currentTurnAbort.signal)
      let firstAttempt = true
      const finish = async (outcome: { ok: true; raw: unknown } | { ok: false; error: unknown }): Promise<void> => {
        detachParentSignal()
        resolveHorizon()
        await settleOnce(outcome)
      }
      try {
        while (true) {
          let outcome: { ok: true; raw: unknown } | { ok: false; error: unknown }
          try {
            if (firstAttempt && mode.isReattach && convId === undefined) await this.runtimeReadyGate
            if (run.abort.signal.aborted) throw new HelmxError('aborted', '后台子代理已取消', 409)
            outcome = { ok: true, raw: await trackRunWork(run, host.spawnAgent(currentProto)) }
          } catch (error) {
            outcome = { ok: false, error }
          }
          firstAttempt = false

          const restartReq = pendingRestart
          if (restartReq !== undefined) {
            pendingRestart = undefined
            if (run.abort.signal.aborted || this.core.isRunSuspending(run)) {
              run.restartingInPlace = false
              restartReq.reject(new HelmxError('aborted', `运行 ${run.runId} 已取消，中止原地切模型重启`, 409, { runId: run.runId }))
              await finish({ ok: false, error: new HelmxError('aborted', '后台子代理已取消', 409) })
              return
            }
            const childId = node.conversationId
            if (childId === undefined) {
              run.restartingInPlace = false
              restartReq.reject(new HelmxError('switch_model_target_not_ready', `运行 ${run.runId} 缺少子会话句柄`, 409, { runId: run.runId }))
              await finish(outcome)
              return
            }
            try {
              const applied = await restartReq.options.applyModelUpdate(childId)
              const nextAttempt = (node.attempt ?? 1) + 1
              node.attempt = nextAttempt
              applyNodeModelSpec(node, redact(applied.model), applied.thinkingLevel)
              delete node.error
              gateResult = undefined
              spec.model = redact(applied.model)
              if (applied.thinkingLevel !== undefined) spec.effort = applied.thinkingLevel
              else delete spec.effort
              header.nodes = [node]
              header.updatedAt = Date.now()
              run.detail.nodes = [node]
              run.detail.subagentSpec = spec
              repo.saveHeader(header)
              await repo.saveDetail(run.detail)
              await repo.flush()
              this.core.emitEventSafe('workflow.updated', { run: this.core.liveSummaryOf(run) })

              currentTurnAbort = new AbortController()
              if (run.abort.signal.aborted) currentTurnAbort.abort()
              currentProto = compactObj({
                ...sharedDriverFields,
                prompt: restartReq.options.prompt ?? SUBAGENT_MODEL_SWITCH_PROMPT,
                resume: String(childId),
                requestId: `${spec.requestId}:restart:${nextAttempt}`,
                model: applied.model,
                effort: applied.thinkingLevel,
                signal: currentTurnAbort.signal,
              })
              run.restartingInPlace = false
              restartReq.resolve(
                compactObj({ nodeId: node.id, conversationId: childId, model: applied.model, thinkingLevel: applied.thinkingLevel, attempt: nextAttempt }),
              )
              continue
            } catch (restartErr) {
              run.restartingInPlace = false
              restartReq.reject(restartErr)
              await finish(outcome)
              return
            }
          }

          if (!outcome.ok && !onResolvedFired) earlyFailure ??= outcome.error
          await finish(outcome)
          return
        }
      } finally {
        run.restartingInPlace = false
        run.restartSubagent = undefined
        run.abort.signal.removeEventListener('abort', forwardRunAbortToTurn)
      }
    })()

    return { horizonGate, preResolveError: () => earlyFailure, getExecution: () => executionInfo }
  }

  private async settleSubagent(options: SettleSubagentOptions): Promise<void> {
    const { run, node, outcome, executionInfo, gateResult, agentId, gateCommand, isReattach, onResolvedFiredAtSettle, onPreResolveCallerRejection } = options
    const { redact } = this.core.deps
    let effective = outcome
    if (effective.ok) {
      try {
        encodeBoundedJson(effective.raw, MAX_WORKER_MESSAGE_BYTES, 'background subagent result')
        const redacted = redactJsonValue(effective.raw, redact)
        encodeBoundedJson(redacted, MAX_WORKER_MESSAGE_BYTES, 'redacted background subagent result')
        effective = { ok: true, raw: redacted }
      }
      catch (error) { effective = { ok: false, error } }
    }
    if (effective.ok && run.abort.signal.aborted) {
      effective = { ok: false, error: new HelmxError('aborted', '后台子代理执行已取消', 409) }
    }
    if (effective.ok && gateResult !== undefined && !gateResult.ok) {
      effective = { ok: false, error: new HelmxError('gate_failed', gateResult.output, 502) }
    }
    if (effective.ok && gateCommand !== undefined && gateResult === undefined && executionInfo?.executionId !== undefined) {
      effective = { ok: false, error: agentGateResultMissingError({ agentId, executionId: executionInfo.executionId, command: gateCommand }) }
    }

    await this.core.executeSettlement(run, {
      applyOutcome: (hostClosing) => {
        const header = run.header as SubagentRunHeader
        const now = Date.now()
        const startedAt = node.startedAt ?? header.createdAt
        const completed = effective.ok && !run.abort.signal.aborted && !run.suspended
        const suspending = !completed && this.core.isRunSuspending(run)
        const aborted =
          !effective.ok &&
          (hostClosing || run.abort.signal.aborted || (effective.error instanceof HelmxError && effective.error.code === 'aborted'))

        if (!suspending && !isReattach && !onResolvedFiredAtSettle && !outcome.ok) {
          header.notifyParentOnSettle = false
          onPreResolveCallerRejection?.(outcome.error)
        }

        if (suspending) {
          this.core.applyHeaderStatusTransition(header, run.detail, { kind: 'suspended' })
          node.status = 'running'
        } else if (effective.ok && completed) {
          const redactedVal = effective.raw
          node.status = 'done'
          node.settledAt = now
          node.durationMs = now - startedAt
          node.output = redactedVal
          this.core.applyHeaderStatusTransition(header, run.detail, { kind: 'completed', value: redactedVal })
        } else {
          const status = aborted ? 'aborted' : 'failed'
          node.status = status
          node.settledAt = now
          node.durationMs = now - startedAt
          const message = effective.ok
            ? '宿主正在关停，后台子代理执行已中止'
            : effective.error instanceof HelmxError
              ? `[${effective.error.code}] ${effective.error.message}`
              : errorMessageOf(effective.error)
          node.error = redact(message.slice(0, 8192))
          this.core.applyHeaderStatusTransition(header, run.detail, {
            kind: 'terminated',
            status,
            error: node.error,
            errorCode: status === 'failed' ? classifyRunFailureCode(effective.ok ? undefined : effective.error, message, 'subagent_failed') : undefined,
          })
        }
        if (node.conversationId !== undefined) {
          const settledSpec = readConversationModelSpec(this.core.deps.host, node.conversationId)
          applyNodeModelSpec(node, settledSpec.model !== undefined ? redact(settledSpec.model) : undefined, settledSpec.thinkingLevel)
        }
        header.nodes = [node]
        run.detail.nodes = [node]
        if (!suspending) applyTerminalResumability(header, run.detail, this.core.resumabilityContext())
        return { suspending }
      },
      getNotifyInfo: () => {
        const header = run.header as SubagentRunHeader
        return compactObj({
          parentConversationId: run.conversationId,
          agentType: header.agentType,
          execution: executionInfo !== undefined ? (redactJsonValue(executionInfo, redact) as AgentExecutionInfo) : undefined,
        })
      },
    })
  }
}
