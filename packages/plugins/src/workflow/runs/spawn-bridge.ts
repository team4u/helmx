/**
 * runs/spawn-bridge.ts — Unified bridge between HelmxHostApi, WorkflowServiceHost,
 * and DSL WorkflowHost (single spawn assembly, timeoutMs control, guarded abort with
 * state_seq_conflict retry, and shared subagent title derivation).
 */
import {
  HelmxError,
  agentGateResultMissingError,
  errorMessageOf,
  sanitizeAgentExecutionInfo,
  sanitizeAgentGateResult,
  type AgentExecutionInfo,
  type AgentGateResult,
  type AgentSpawnRequest,
  type ConversationSummary,
  type HelmxHostApi,
  type HostSkillReadOptions,
  type MaybePromise,
} from '@helmx/protocol'
import { withWorkflowSpawnMeta, type WorkflowRunSummary } from '../../contracts.js'
import type {
  WorkflowHost,
  WorkflowScriptRef,
  WorkflowScriptSource,
  WorkflowSpawnRequest,
  WorkflowSpawnResult,
} from '../dsl/index.js'
import type { RunsProjection } from '../projection.js'
import { invokeEngineAction, prepareEngineAction } from './action-bridge.js'
import { runTargetNodeScript } from './node-script-runner.js'
import type { ActiveRun, WorkflowServiceHost } from './types.js'

export type { WorkflowServiceHost } from './types.js'

type EngineHostPorts = Pick<
  HelmxHostApi,
  | 'spawnAgent'
  | 'invokeAction'
  | 'prepareAction'
  | 'execEnv'
  | 'listActions'
  | 'getConversation'
  | 'getConversationOwnership'
  | 'abortConversationGuarded'
  | 'emitEvent'
  | 'runGate'
  | 'isClosing'
> &
  Partial<Pick<HelmxHostApi, 'createConversation' | 'executionEnv'>> & {
    hasProfile?: (profileId: string) => boolean | Promise<boolean>
    isProfileRestrictedToCwd?: (profileId: string) => boolean | Promise<boolean>
    isNodeOnline?: (nodeId: string) => boolean
    readSkillFile?: (skillId: string, path?: string, options?: HostSkillReadOptions) => Promise<string>
  }

/** Shared readable title derivation from a subagent prompt (used by sync tool, background runner, and DSL). */
export function deriveSubagentNameFromPrompt(prompt: string, redact: (text: string) => string): string | undefined {
  const withoutContract = prompt.replace(/<structured_output_contract>[\s\S]*?<\/structured_output_contract>/g, '')
  for (const rawLine of withoutContract.split(/\r?\n/)) {
    const cleaned = rawLine
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      .trim()
      .replace(/^(?:#+\s*|[-*]+\s+)+/, '')
      .replace(/^[#\-*]+$/, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (cleaned === '') continue
    // eslint-disable-next-line no-control-regex
    const redacted = redact(cleaned).replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim()
    if (redacted === '') continue
    return redacted.length > 60 ? redacted.slice(0, 60).trimEnd() : redacted
  }
  return undefined
}

/** Normalize kernel thinkingLevel: empty or 'off' returns undefined so non-reasoning models are never fabricated. */
export function normalizeWorkflowThinkingLevel(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' || trimmed === 'off' ? undefined : trimmed
}

/** Read effective model + thinkingLevel snapshot of a conversation when available (best-effort, never throws). */
export function readConversationModelSpec(
  host: Pick<WorkflowServiceHost, 'getConversation'>,
  conversationId: number,
): { model?: string; thinkingLevel?: string } {
  try {
    const conv = host.getConversation(conversationId)
    const model = typeof conv?.model === 'string' ? conv.model.trim() : ''
    const thinkingLevel = normalizeWorkflowThinkingLevel(conv?.thinkingLevel)
    return {
      ...(model !== '' ? { model } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    }
  } catch {
    return {}
  }
}

/** Read the effective model snapshot of a conversation when available (best-effort, never throws). */
export function readConversationModel(
  host: Pick<WorkflowServiceHost, 'getConversation'>,
  conversationId: number,
): string | undefined {
  return readConversationModelSpec(host, conversationId).model
}

/** Adapt `ctx.host` into `WorkflowServiceHost`, with single `state_seq_conflict` retry on guarded aborts. */
export function createWorkflowEngineHost(deps: {
  host: EngineHostPorts
  projection: RunsProjection
  deliverBackgroundReport: (
    run: WorkflowRunSummary,
    info: { parentConversationId: number; agentType?: string; execution?: AgentExecutionInfo },
  ) => Promise<void>
}): WorkflowServiceHost {
  const { host, projection } = deps
  const attemptGuardedAbort = async (id: number): Promise<void> => {
    let guard: { expectedOwnership?: 'helmx'; expectedStateSeq?: number } = {}
    try {
      const ownership = host.getConversationOwnership(id)
      guard =
        ownership === 'human'
          ? {}
          : { expectedOwnership: ownership, expectedStateSeq: host.getConversation(id).stateChangeSeq }
    } catch (error) {
      if (error instanceof HelmxError && error.code === 'not_found') return
      guard = {}
    }
    await host.abortConversationGuarded(id, guard)
  }

  return {
    spawnAgent: (request) => host.spawnAgent(request),
    invokeAction: (pluginId, actionId, input, invokeContext) =>
      host.invokeAction(pluginId, actionId, input, invokeContext),
    prepareAction: (pluginId, actionId, input, prepareContext) =>
      host.prepareAction(pluginId, actionId, input, prepareContext),
    execEnv: (req, signal) => host.execEnv(req, { signal }),
    ...(host.executionEnv !== undefined ? { executionEnv: (nodeId, cwd) => host.executionEnv!(nodeId, cwd) } : {}),
    ...(host.isNodeOnline !== undefined ? { isNodeOnline: (nodeId) => host.isNodeOnline!(nodeId) } : {}),
    ...(host.readSkillFile !== undefined
      ? { readSkillFile: (skillId, path, options) => host.readSkillFile!(skillId, path, options) }
      : {}),
    listActions: () => host.listActions(),
    getConversation: (id) => host.getConversation(id),
    ...(host.createConversation !== undefined
      ? { createConversation: (init) => host.createConversation!(init) }
      : {}),
    ...(host.hasProfile !== undefined ? { hasProfile: (id) => host.hasProfile!(id) } : {}),
    ...(host.isProfileRestrictedToCwd !== undefined
      ? { isProfileRestrictedToCwd: (id) => host.isProfileRestrictedToCwd!(id) }
      : {}),
    abortConversationGuarded: async (id) => {
      try {
        await attemptGuardedAbort(id)
      } catch (error) {
        // Re-read fresh stateChangeSeq once on CAS conflict so concurrent status ticks never crash recovery.
        if (error instanceof HelmxError && error.code === 'state_seq_conflict') {
          await attemptGuardedAbort(id)
          return
        }
        throw error
      }
    },
    emitEvent: async (type, payload) => {
      try {
        if (type === 'workflow.updated') {
          const run = (payload as { run: WorkflowRunSummary }).run
          projection.upsertRun(run)
          await host.emitEvent(type, {
            run: {
              id: run.id,
              ...(run.conversationId !== undefined ? { conversationId: run.conversationId } : {}),
              status: run.status,
            },
          })
          return
        }
        await host.emitEvent(type, payload)
      } catch (error) {
        const message = errorMessageOf(error)
        process.stderr.write(`builtin:workflow: emitEvent ${type} failed: ${message}\n`)
        if (type !== 'notification') {
          try {
            await host.emitEvent('notification', {
              type: 'notification',
              level: 'warning',
              title: '工作流事件投影未同步',
              body: `事件 ${type} 广播或投影失败：${message}`,
            })
          } catch {
            // Avoid infinite recursion if notification delivery itself fails.
          }
        }
      }
    },
    onRunSettled: async (summary) => {
      projection.upsertRun(summary)
      await host.emitEvent('workflow.settled', summary, { broadcast: false })
    },
    onBackgroundAgentSettled: async (summary, info) => {
      projection.upsertRun(summary)
      if (!projection.isStopping()) await deps.deliverBackgroundReport(summary, info)
    },
    runGate: (command, gateOptions) =>
      host.runGate(command, {
        ...(gateOptions.cwd !== undefined ? { cwd: gateOptions.cwd } : {}),
        ...(gateOptions.conversationId !== undefined ? { conversationId: gateOptions.conversationId } : {}),
        ...(gateOptions.signal !== undefined ? { signal: gateOptions.signal } : {}),
        ...(gateOptions.gateTimeoutMs !== undefined ? { gateTimeoutMs: gateOptions.gateTimeoutMs } : {}),
      }),
    isHostClosing: () => host.isClosing,
  }
}

export function abortChildConversation(
  host: WorkflowServiceHost,
  run: ActiveRun,
  conversationId: number,
): Promise<void> {
  if (host.isHostClosing?.() === true) return Promise.resolve()
  const pending = host
    .abortConversationGuarded(conversationId)
    .catch((error: unknown) => {
      process.stderr.write(`workflow ${run.runId}: guarded abort conversation ${conversationId} rejected: ${errorMessageOf(error)}\n`)
    })
    .then(() => {
      run.pendingAborts.delete(pending)
    })
  run.pendingAborts.add(pending)
  return pending
}

export interface EngineHostBridgeDeps {
  host: WorkflowServiceHost
  redact: (text: string) => string
  isClosed(): boolean
  isCancelling(conversationId: number): boolean
  isSuspending(run: ActiveRun): boolean
  ensureSpawnParentConversation(run: ActiveRun): Promise<number>
  persistChildConversationFact(run: ActiveRun, conversationId: number): void
  loadWorkflowRef(ref: WorkflowScriptRef): MaybePromise<WorkflowScriptSource>
}

/** Build the DSL `WorkflowHost` adapter for one active workflow run. */
export function buildEngineHost(
  deps: EngineHostBridgeDeps,
  run: ActiveRun,
  parent: ConversationSummary | undefined,
): WorkflowHost {
  const conversationByAgent = new Map<string, number>()

  const invokeSpawn = async (request: WorkflowSpawnRequest, isResume: boolean): Promise<WorkflowSpawnResult> => {
    if (deps.host.isHostClosing?.() === true) {
      run.abort.abort()
      return { ok: false, error: deps.isSuspending(run) ? 'Workflow suspended.' : 'Workflow aborted.' }
    }
    if (deps.isClosed() || run.abort.signal.aborted) return { ok: false, error: 'Workflow aborted.' }
    if (
      (run.conversationId !== undefined && deps.isCancelling(run.conversationId)) ||
      (run.carrierConversationId !== undefined && deps.isCancelling(run.carrierConversationId))
    ) {
      return { ok: false, error: '[aborted] 发起会话所在任务树正在取消，拒绝派生子代理' }
    }

    let parentConversationId: number
    try {
      parentConversationId = await deps.ensureSpawnParentConversation(run)
    } catch (error) {
      if (deps.host.isHostClosing?.() === true) run.abort.abort()
      if (error instanceof HelmxError) return { ok: false, error: `[${error.code}] ${error.message}` }
      return { ok: false, error: errorMessageOf(error) }
    }
    if (deps.isClosed() || run.abort.signal.aborted) return { ok: false, error: 'Workflow aborted.' }
    if (
      deps.isCancelling(parentConversationId) ||
      (run.conversationId !== undefined && deps.isCancelling(run.conversationId))
    ) {
      return { ok: false, error: '[aborted] 发起会话所在任务树正在取消，拒绝派生子代理' }
    }

    const nativeAgentId = `${run.runId}:${request.agentId}`
    const isReattach = request.reattach !== undefined
    const resumeRef =
      !isReattach && isResume
        ? String(request.resumeRef ?? conversationByAgent.get(request.agentId) ?? nativeAgentId)
        : undefined

    let executionInfo: AgentExecutionInfo | undefined
    let resolvedModel: string | undefined
    let resolvedThinkingLevel: string | undefined
    let gateResult: AgentGateResult | undefined
    const refreshResolvedModel = (): void => {
      if (executionInfo?.conversationId === undefined) return
      const latest = readConversationModelSpec(deps.host, executionInfo.conversationId)
      if (latest.model !== undefined) resolvedModel = deps.redact(latest.model)
      resolvedThinkingLevel = latest.thinkingLevel
    }

    const timeoutMs = request.timeoutMs
    let timeoutController: AbortController | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    const timeoutAborts = new Set<Promise<void>>()
    if (timeoutMs !== undefined) {
      timeoutController = new AbortController()
      const controller = timeoutController
      timeoutTimer = setTimeout(() => {
        timeoutTimer = undefined
        if (run.abort.signal.aborted) return
        timedOut = true
        controller.abort(new DOMException(`子代理回合超过 ${timeoutMs}ms 上限`, 'TimeoutError'))
        const childId = executionInfo?.conversationId ?? conversationByAgent.get(request.agentId)
        if (childId !== undefined) timeoutAborts.add(abortChildConversation(deps.host, run, childId))
      }, timeoutMs)
      timeoutTimer.unref?.()
    }

    const disarmTimeout = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer)
        timeoutTimer = undefined
      }
      timeoutController = undefined
    }
    const timeoutMessage = (cause?: unknown): string =>
      `[agent_timeout] 子代理 ${request.label} 回合超过 ${timeoutMs}ms 上限；已请求取消` +
      (cause === undefined ? '' : `\n${deps.redact(errorMessageOf(cause))}`)

    const freshTitle =
      !isResume && !isReattach && typeof request.label === 'string'
        // eslint-disable-next-line no-control-regex
        ? request.label.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim()
        : ''

    const proto: AgentSpawnRequest = {
      parentConversationId,
      prompt: request.prompt,
      ...(freshTitle !== '' ? { title: freshTitle } : {}),
      agentId: nativeAgentId,
      ...(request.gate !== undefined ? { gate: request.gate } : {}),
      ...(request.agentType !== '' ? { agentType: request.agentType } : {}),
      ...(request.model !== undefined ? { model: request.model } : {}),
      ...(request.effort !== undefined ? { effort: request.effort } : {}),
      ...(request.isolation !== undefined ? { isolation: request.isolation } : {}),
      ...(!isResume && !isReattach && request.nodeId !== undefined ? { nodeId: request.nodeId } : {}),
      ...(!isResume && !isReattach && request.cwd !== undefined ? { cwd: request.cwd } : {}),
      ...(request.gateTimeoutMs !== undefined ? { gateTimeoutMs: request.gateTimeoutMs } : {}),
      meta: withWorkflowSpawnMeta(undefined, {
        runId: run.runId,
        ...(request.maxSubagentDepth !== undefined ? { maxSubagentDepth: request.maxSubagentDepth } : {}),
      }),
      ...(request.schema !== undefined ? { schema: request.schema.schema } : {}),
      ...(request.attachments !== undefined ? { attachments: request.attachments } : {}),
      ...(request.requestId !== undefined ? { requestId: request.requestId } : {}),
      ...(request.reattach !== undefined ? { reattach: request.reattach } : {}),
      ...(resumeRef !== undefined ? { resume: resumeRef } : {}),
      onResolved: (raw: unknown) => {
        const info = sanitizeAgentExecutionInfo(raw, { agentId: nativeAgentId })
        executionInfo = info
        if (info.conversationId !== undefined) {
          conversationByAgent.set(request.agentId, info.conversationId)
          run.childConversations.add(info.conversationId)
          const spec = readConversationModelSpec(deps.host, info.conversationId)
          if (spec.model !== undefined) resolvedModel = deps.redact(spec.model)
          resolvedThinkingLevel = spec.thinkingLevel
          if (run.abort.signal.aborted && !deps.isSuspending(run)) {
            abortChildConversation(deps.host, run, info.conversationId)
          } else if (timedOut) {
            timeoutAborts.add(abortChildConversation(deps.host, run, info.conversationId))
          }
          deps.persistChildConversationFact(run, info.conversationId)
        }
        request.onResolved?.(info, resolvedModel, resolvedThinkingLevel)
      },
      ...(request.gate !== undefined
        ? {
            onGateResult: (raw: unknown) => {
              gateResult = sanitizeAgentGateResult(raw, { agentId: nativeAgentId })
              request.onGateResult?.(gateResult)
            },
          }
        : {}),
      signal:
        timeoutController === undefined
          ? run.abort.signal
          : AbortSignal.any([run.abort.signal, timeoutController.signal]),
    }

    try {
      const raw = await deps.host.spawnAgent(proto)
      refreshResolvedModel()
      if (timedOut) {
        if (timeoutAborts.size > 0) await Promise.allSettled([...timeoutAborts])
        return {
          ok: false,
          error: timeoutMessage(),
          timedOut: true,
          ...(executionInfo !== undefined ? { executionInfo } : {}),
          ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
          ...(resolvedThinkingLevel !== undefined ? { thinkingLevel: resolvedThinkingLevel } : {}),
          ...(gateResult !== undefined ? { gate: gateResult } : {}),
        }
      }
      const text = typeof raw === 'string' ? raw : JSON.stringify(raw)
      if (request.gate !== undefined && gateResult === undefined && executionInfo?.executionId !== undefined) {
        throw agentGateResultMissingError({
          agentId: nativeAgentId,
          executionId: executionInfo.executionId,
          command: request.gate,
        })
      }
      return {
        ok: true,
        text,
        ...(executionInfo !== undefined ? { executionInfo } : {}),
        ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
        ...(resolvedThinkingLevel !== undefined ? { thinkingLevel: resolvedThinkingLevel } : {}),
        ...(gateResult !== undefined ? { gate: gateResult } : {}),
      }
    } catch (error) {
      refreshResolvedModel()
      const retained: Pick<WorkflowSpawnResult, 'executionInfo' | 'gate' | 'model' | 'thinkingLevel'> = {
        ...(executionInfo !== undefined ? { executionInfo } : {}),
        ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
        ...(resolvedThinkingLevel !== undefined ? { thinkingLevel: resolvedThinkingLevel } : {}),
        ...(gateResult !== undefined ? { gate: gateResult } : {}),
      }
      if (deps.host.isHostClosing?.() === true) run.abort.abort()
      if (timedOut) {
        if (timeoutAborts.size > 0) await Promise.allSettled([...timeoutAborts])
        return { ok: false, error: timeoutMessage(error), timedOut: true, ...retained }
      }
      if (error instanceof HelmxError) return { ok: false, error: `[${error.code}] ${error.message}`, ...retained }
      return { ok: false, error: errorMessageOf(error), ...retained }
    } finally {
      disarmTimeout()
    }
  }

  return {
    spawnAgent: (request) => invokeSpawn(request, false),
    resumeAgent: (agentId, prompt, options) =>
      invokeSpawn(
        {
          agentId,
          index: -1,
          prompt,
          label: agentId,
          agentType: '',
          ...(options?.resumeRef !== undefined ? { resumeRef: options.resumeRef } : {}),
          ...(options?.requestId !== undefined ? { requestId: options.requestId } : {}),
          ...(options?.schema !== undefined ? { schema: options.schema } : {}),
          ...(options?.gate !== undefined ? { gate: options.gate } : {}),
          ...(options?.gateTimeoutMs !== undefined ? { gateTimeoutMs: options.gateTimeoutMs } : {}),
          ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(options?.attachments !== undefined ? { attachments: options.attachments } : {}),
          ...(options?.maxSubagentDepth !== undefined ? { maxSubagentDepth: options.maxSubagentDepth } : {}),
          ...(options?.onResolved !== undefined ? { onResolved: options.onResolved } : {}),
          ...(options?.onGateResult !== undefined ? { onGateResult: options.onGateResult } : {}),
        },
        true,
      ),
    abortAgent(agentId: string): void {
      const convId = conversationByAgent.get(agentId)
      if (convId !== undefined) abortChildConversation(deps.host, run, convId)
    },
    ...(deps.host.runGate !== undefined
      ? {
          runGate: (command: string, options: { agentId: string; cwd?: string; gateTimeoutMs?: number }) => {
            const convId =
              conversationByAgent.get(options.agentId) ?? run.conversationId ?? run.carrierConversationId
            let carrierCwd: string | undefined
            if (parent === undefined && run.carrierConversationId !== undefined) {
              try {
                carrierCwd = deps.host.getConversation(run.carrierConversationId).cwd
              } catch {
                carrierCwd = undefined
              }
            }
            const wfCwd = run.header.kind === 'workflow' ? run.header.cwd : undefined
            const effectiveCwd = options.cwd ?? parent?.cwd ?? carrierCwd ?? wfCwd
            return deps.host.runGate!(command, {
              ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
              ...(convId !== undefined ? { conversationId: convId } : {}),
              signal: run.abort.signal,
              ...(options.gateTimeoutMs !== undefined ? { gateTimeoutMs: options.gateTimeoutMs } : {}),
            })
          },
        }
      : {}),
    prepareAction: (actionId, input) => prepareEngineAction(deps.host, run, actionId, input),
    invokeAction: (actionId, input, context) => invokeEngineAction(deps.host, deps.redact, run, actionId, input, context),
    runNodeScript: async (req) => {
      const wfHeader = run.header.kind === 'workflow' ? run.header : undefined
      const effectiveNodeId = req.nodeId ?? parent?.nodeId ?? wfHeader?.nodeId ?? 'local'
      const effectiveCwd = req.cwd ?? parent?.cwd ?? wfHeader?.cwd
      return runTargetNodeScript({
        name: req.name,
        script: req.script,
        args: req.args,
        nodeId: effectiveNodeId,
        ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        ...(req.signal !== undefined ? { signal: req.signal } : {}),
        host: deps.host,
        redact: deps.redact,
        ...(req.onOutput !== undefined ? { onOutput: req.onOutput } : {}),
      })
    },
    loadWorkflow: (ref) => deps.loadWorkflowRef(ref),
  }
}
