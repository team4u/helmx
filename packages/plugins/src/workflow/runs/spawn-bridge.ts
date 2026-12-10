/**
 * runs/spawn-bridge.ts — Unified bridge between HelmxHostApi, WorkflowServiceHost,
 * and DSL WorkflowHost: action resolution & built-in `env.exec`, single spawn assembly,
 * timeoutMs control, guarded abort with state_seq_conflict retry, and subagent title derivation.
 */
import {
  ENV_EXEC_MAX_TIMEOUT_MS,
  HelmxError,
  agentGateResultMissingError,
  errorMessageOf,
  isAbsoluteTargetPath,
  isCoreNamespace,
  isValidNodeId,
  sanitizeAgentExecutionInfo,
  sanitizeAgentGateResult,
  type AgentExecutionInfo,
  type AgentGateResult,
  type AgentSpawnRequest,
  type ConversationSummary,
  type EnvExecResponse,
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
import {
  buildStandaloneLaunchNotification,
  buildStandaloneSettlementNotification,
} from '../standalone-notify.js'
import { runTargetNodeScript } from './node-script-runner.js'
import type { ActiveRun, WorkflowServiceHost } from './types.js'

export type { WorkflowServiceHost } from './types.js'

export const BUILTIN_ENV_EXEC_PLUGIN = 'env'
export const BUILTIN_ENV_EXEC_ACTION = 'exec'

export interface ValidatedEnvExecInput {
  command: string | string[]
  nodeId?: string
  cwd?: string
  env?: Record<string, string>
  timeoutMs?: number
  allowFailure?: boolean
}

const ENV_EXEC_KEYS = new Set(['command', 'nodeId', 'cwd', 'env', 'timeoutMs', 'allowFailure'])

export function resolveActionId(
  host: WorkflowServiceHost,
  qualified: string,
): { pluginId: string; actionId: string; builtin?: 'env.exec' } {
  if (qualified === `${BUILTIN_ENV_EXEC_PLUGIN}.${BUILTIN_ENV_EXEC_ACTION}`) {
    return { pluginId: BUILTIN_ENV_EXEC_PLUGIN, actionId: BUILTIN_ENV_EXEC_ACTION, builtin: 'env.exec' }
  }
  const manifests = host.listActions()
  const pluginManifests = manifests.filter((m) => !isCoreNamespace(m.pluginId))
  if (qualified === BUILTIN_ENV_EXEC_ACTION) {
    const sameShort = pluginManifests.filter(
      (m) => m.id === BUILTIN_ENV_EXEC_ACTION && (m.visibility ?? 'public') === 'public',
    )
    if (sameShort.length === 0) {
      return { pluginId: BUILTIN_ENV_EXEC_PLUGIN, actionId: BUILTIN_ENV_EXEC_ACTION, builtin: 'env.exec' }
    }
    throw new HelmxError(
      'ambiguous_action',
      `动作短 id "${qualified}" 命中多个动作（含内建 env.exec），请用全限定 id：env.exec, ${sameShort.map((m) => `${m.pluginId}.${m.id}`).join(', ')}`,
      400,
      { qualified },
    )
  }
  for (const manifest of manifests) {
    if (`${manifest.pluginId}.${manifest.id}` === qualified) {
      if (manifest.visibility === 'ui' || manifest.visibility === 'internal') {
        throw new HelmxError(
          'action_visibility_forbidden',
          `动作 "${qualified}" 可见性为 '${manifest.visibility}'，禁止在工作流脚本中调用`,
          403,
          { pluginId: manifest.pluginId, actionId: manifest.id, visibility: manifest.visibility },
        )
      }
      return { pluginId: manifest.pluginId, actionId: manifest.id }
    }
  }
  const sameShort = pluginManifests.filter((m) => m.id === qualified)
  const publicShort = sameShort.filter((m) => (m.visibility ?? 'public') === 'public')
  if (publicShort.length === 1) return { pluginId: publicShort[0]!.pluginId, actionId: publicShort[0]!.id }
  if (publicShort.length > 1) {
    throw new HelmxError(
      'ambiguous_action',
      `动作短 id "${qualified}" 命中多个插件，请用全限定 id：${publicShort.map((m) => `${m.pluginId}.${m.id}`).join(', ')}`,
      400,
      { qualified },
    )
  }
  if (sameShort.length > 0) {
    const blocked = sameShort[0]!
    throw new HelmxError(
      'action_visibility_forbidden',
      `动作 "${blocked.pluginId}.${blocked.id}" 可见性为 '${blocked.visibility}'，禁止在工作流脚本中调用`,
      403,
      { pluginId: blocked.pluginId, actionId: blocked.id, visibility: blocked.visibility },
    )
  }
  const coreShort = manifests.filter(
    (m) => isCoreNamespace(m.pluginId) && m.id === qualified && (m.visibility ?? 'public') === 'public',
  )
  if (coreShort.length > 0) {
    const coreCandidates = coreShort.map((m) => `${m.pluginId}.${m.id}`)
    throw new HelmxError(
      'unknown_action',
      `未注册的插件动作短 id "${qualified}"（core:* 核心动作不支持短名解析，请使用全限定 id：${coreCandidates.join(', ')}）`,
      404,
      { qualified, coreCandidates },
    )
  }
  throw new HelmxError('unknown_action', `未注册的动作：${qualified}`, 404, { qualified })
}

export function validateEnvExecInput(host: WorkflowServiceHost, input: unknown): ValidatedEnvExecInput {
  if (host.execEnv === undefined) {
    throw new HelmxError('not_supported', '当前工作流宿主未配置 env.exec 命令执行端口', 501)
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new HelmxError('validation_error', 'env.exec 入参必须是 JSON 对象', 400)
  }
  const raw = input as Record<string, unknown>
  for (const key of Object.keys(raw)) {
    if (!ENV_EXEC_KEYS.has(key)) throw new HelmxError('validation_error', `env.exec 发现未知选项 "${key}"`, 400)
  }

  let command: string | string[]
  if (typeof raw['command'] === 'string') {
    if (raw['command'].trim().length === 0) throw new HelmxError('validation_error', 'env.exec command 不能为空字符串', 400)
    command = raw['command']
  } else if (Array.isArray(raw['command'])) {
    if (
      raw['command'].length === 0 ||
      !raw['command'].every((i) => typeof i === 'string') ||
      (raw['command'][0] as string).trim().length === 0
    ) {
      throw new HelmxError('validation_error', 'env.exec command 数组必须非空且首项为非空字符串', 400)
    }
    command = raw['command'] as string[]
  } else {
    throw new HelmxError('validation_error', 'env.exec command 必须是非空字符串或非空字符串数组', 400)
  }

  if (raw['nodeId'] !== undefined && !isValidNodeId(raw['nodeId'])) {
    throw new HelmxError('validation_error', 'env.exec nodeId 需匹配 /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/', 400)
  }
  if (
    raw['cwd'] !== undefined &&
    (typeof raw['cwd'] !== 'string' || raw['cwd'].trim().length === 0 || !isAbsoluteTargetPath(raw['cwd']))
  ) {
    throw new HelmxError('validation_error', 'env.exec cwd 必须为跨平台绝对路径（POSIX/Windows/UNC）', 400)
  }
  if (raw['env'] !== undefined) {
    if (typeof raw['env'] !== 'object' || raw['env'] === null || Array.isArray(raw['env'])) {
      throw new HelmxError('validation_error', 'env.exec env 必须是键值对象', 400)
    }
    for (const [k, v] of Object.entries(raw['env'] as Record<string, unknown>)) {
      if (typeof v !== 'string') throw new HelmxError('validation_error', `env.exec env.${k} 必须为字符串`, 400)
    }
  }
  if (
    raw['timeoutMs'] !== undefined &&
    (typeof raw['timeoutMs'] !== 'number' ||
      !Number.isInteger(raw['timeoutMs']) ||
      raw['timeoutMs'] < 1 ||
      raw['timeoutMs'] > ENV_EXEC_MAX_TIMEOUT_MS)
  ) {
    throw new HelmxError(
      'validation_error',
      `env.exec timeoutMs 必须是 1 到 ${ENV_EXEC_MAX_TIMEOUT_MS} 之间的整数`,
      400,
    )
  }
  if (raw['allowFailure'] !== undefined && typeof raw['allowFailure'] !== 'boolean') {
    throw new HelmxError('validation_error', 'env.exec allowFailure 必须为 boolean', 400)
  }

  return {
    command,
    nodeId: raw['nodeId'] as string | undefined,
    cwd: raw['cwd'] as string | undefined,
    env: raw['env'] as Record<string, string> | undefined,
    timeoutMs: raw['timeoutMs'] as number | undefined,
    allowFailure: raw['allowFailure'] as boolean | undefined,
  }
}

export async function prepareEngineAction(
  host: WorkflowServiceHost,
  run: ActiveRun,
  actionId: string,
  input: unknown,
): Promise<{ pluginId: string; actionId: string; idempotent?: boolean }> {
  if (host.isHostClosing?.() === true) {
    run.abort.abort()
    throw new HelmxError('aborted', '宿主正在关停，中止动作调用', 409)
  }
  const resolved = resolveActionId(host, actionId)
  if (resolved.builtin === 'env.exec') {
    validateEnvExecInput(host, input)
    return { pluginId: resolved.pluginId, actionId: resolved.actionId, idempotent: false }
  }
  if (host.prepareAction !== undefined) {
    const prepCtx = run.conversationId !== undefined ? { conversationId: run.conversationId } : undefined
    const prep = host.prepareAction(resolved.pluginId, resolved.actionId, input, prepCtx)
    return { pluginId: resolved.pluginId, actionId: resolved.actionId, idempotent: prep?.idempotent }
  }
  const manifest = host.listActions().find((m) => m.pluginId === resolved.pluginId && m.id === resolved.actionId)
  return { pluginId: resolved.pluginId, actionId: resolved.actionId, idempotent: manifest?.idempotent }
}

export async function invokeEngineAction(
  host: WorkflowServiceHost,
  redact: (text: string) => string,
  run: ActiveRun,
  actionId: string,
  input: unknown,
  context: { index: number; signal?: AbortSignal },
): Promise<{ pluginId: string; actionId: string; result: unknown }> {
  const resolved = resolveActionId(host, actionId)
  if (resolved.builtin === 'env.exec') {
    const parsed = validateEnvExecInput(host, input)
    const wfHeader = run.header.kind === 'workflow' ? run.header : undefined
    const effectiveNodeId = parsed.nodeId ?? wfHeader?.nodeId
    const effectiveCwd = parsed.cwd ?? wfHeader?.cwd
    const execPromise = host.execEnv?.(
      {
        command: parsed.command,
        ...(effectiveNodeId !== undefined ? { nodeId: effectiveNodeId } : {}),
        ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
        ...(parsed.env !== undefined ? { env: parsed.env } : {}),
        ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
        ...(run.conversationId !== undefined ? { conversationId: run.conversationId } : {}),
      },
      context.signal,
    )
    if (execPromise === undefined) {
      throw new HelmxError('not_supported', '当前工作流宿主未配置 env.exec 命令执行端口', 501)
    }
    run.pendingExecs.add(execPromise)
    let res: EnvExecResponse
    try {
      res = await execPromise
    } finally {
      run.pendingExecs.delete(execPromise)
    }
    const redactedOutput = redact(res.output)
    const succeeded = res.ok && res.exitCode === 0 && !res.timedOut
    if (!succeeded && parsed.allowFailure !== true) {
      const tail = redactedOutput.length > 2000 ? redactedOutput.slice(-2000) : redactedOutput
      throw new HelmxError(
        'env_exec_failed',
        `命令执行失败${res.timedOut ? '（超时）' : ''}（exitCode=${String(res.exitCode)}）${tail ? ': ' + tail : ''}`,
        502,
        { exitCode: res.exitCode, timedOut: res.timedOut },
      )
    }
    return {
      pluginId: 'env',
      actionId: 'exec',
      result: { ok: succeeded, exitCode: res.exitCode, output: redactedOutput, timedOut: res.timedOut },
    }
  }
  const result = await host.invokeAction(resolved.pluginId, resolved.actionId, input, {
    ...(run.conversationId !== undefined ? { conversationId: run.conversationId } : {}),
    ...(context.signal !== undefined ? { signal: context.signal } : {}),
  })
  return { pluginId: resolved.pluginId, actionId: resolved.actionId, result }
}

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
    onRunStarted: async (summary) => {
      if (!projection.isStopping() && !host.isClosing) {
        const notice = buildStandaloneLaunchNotification(summary)
        if (notice !== null) {
          try {
            await host.emitEvent('notification', notice)
          } catch (notifyError) {
            process.stderr.write(
              `builtin:workflow: standalone launch notification failed (${summary.id}): ${errorMessageOf(notifyError)}\n`,
            )
          }
        }
      }
    },
    onRunSettled: async (summary) => {
      projection.upsertRun(summary)
      await host.emitEvent('workflow.settled', summary, { broadcast: false })
      if (!projection.isStopping() && !host.isClosing) {
        const notice = buildStandaloneSettlementNotification(summary)
        if (notice !== null) {
          try {
            await host.emitEvent('notification', notice)
          } catch (notifyError) {
            process.stderr.write(
              `builtin:workflow: standalone settlement notification failed (${summary.id}): ${errorMessageOf(notifyError)}\n`,
            )
          }
        }
      }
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
      process.stderr.write(
        `workflow ${run.runId}: guarded abort conversation ${conversationId} rejected: ${errorMessageOf(error)}\n`,
      )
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

    const retainedSnapshot = (): Pick<WorkflowSpawnResult, 'executionInfo' | 'gate' | 'model' | 'thinkingLevel'> => ({
      ...(executionInfo !== undefined ? { executionInfo } : {}),
      ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
      ...(resolvedThinkingLevel !== undefined ? { thinkingLevel: resolvedThinkingLevel } : {}),
      ...(gateResult !== undefined ? { gate: gateResult } : {}),
    })

    try {
      const raw = await deps.host.spawnAgent(proto)
      refreshResolvedModel()
      if (timedOut) {
        if (timeoutAborts.size > 0) await Promise.allSettled([...timeoutAborts])
        return { ok: false, error: timeoutMessage(), timedOut: true, ...retainedSnapshot() }
      }
      const text = typeof raw === 'string' ? raw : JSON.stringify(raw)
      if (request.gate !== undefined && gateResult === undefined && executionInfo?.executionId !== undefined) {
        throw agentGateResultMissingError({
          agentId: nativeAgentId,
          executionId: executionInfo.executionId,
          command: request.gate,
        })
      }
      return { ok: true, text, ...retainedSnapshot() }
    } catch (error) {
      refreshResolvedModel()
      const retained = retainedSnapshot()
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
    invokeAction: (actionId, input, context) =>
      invokeEngineAction(deps.host, deps.redact, run, actionId, input, context),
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
