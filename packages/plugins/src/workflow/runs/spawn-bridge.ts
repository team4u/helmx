/**
 * runs/spawn-bridge.ts — Unified bridge between HelmxHostApi, WorkflowServiceHost,
 * and DSL WorkflowHost: action resolution & built-in `env.exec`, single spawn assembly,
 * timeoutMs control, guarded abort with state_seq_conflict retry, and subagent title derivation.
 */
import { normalizeThinkingLevel } from '../../shared-helpers.js'
import { withActionOrigin } from '../action-origin.js'
import { watchTask } from '../../task-lifetime.js'
import {
  ENV_EXEC_MAX_TIMEOUT_MS,
  HelmxError,
  agentGateResultMissingError,
  assertPin,
  pinAction,
  errorMessageOf,
  isAbsoluteTargetPath,
  isCoreNamespace,
  isPlainObject,
  isValidNodeId,
  sanitizeAgentExecutionInfo,
  sanitizeAgentGateResult,
  type AgentExecutionInfo,
  type AgentGateResult,
  type AgentSpawnRequest,
  type ConversationSummary,
  type EnvExecRequest,
  type HelmxHostApi,
  type HostSkillReadOptions,
  type NotificationEvent,
} from '@helmx/protocol'
import { encodeBoundedJson, MAX_WORKER_MESSAGE_BYTES } from '../budgets.js'
import { withWorkflowSpawnMeta, type WorkflowRunSummary } from '../../contracts.js'
import type {
  WorkflowHost,
  WorkflowScriptRef,
  WorkflowScriptSource,
  WorkflowSpawnRequest,
  WorkflowSpawnResult,
} from '../dsl/index.js'
import { actionJournalKey } from '../dsl/journal.js'
import type { ActionBinding, PreparedAction } from '../dsl/types.js'
import type { RunsProjection } from '../projection.js'
import { buildStandaloneLaunchNotification, buildStandaloneSettlementNotification } from '../standalone-notify.js'
import { assertRunAccess, assertWorkflowReceipt, envExecManifest, rememberReceipt } from './access.js'
import { workflowDefinitionRef } from '../reference-model.js'
import { resolveWorkflowLocation } from './launch.js'
import { runTargetNodeScript } from './node-script-runner.js'
import { compactObj } from './run-repository.js'
import type { RunCoordinatorCore } from './run-coordinator.js'
import type { ActiveRun, BackgroundReportInfo, DslWorkflowRunHeader, WorkflowServiceHost } from './types.js'

export type { WorkflowServiceHost } from './types.js'

export const BUILTIN_ENV_EXEC_PLUGIN = envExecManifest.pluginId
export const BUILTIN_ENV_EXEC_ACTION = envExecManifest.id

export interface ValidatedEnvExecInput extends Omit<EnvExecRequest, 'conversationId' | 'stream'> {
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
  const isPublic = (m: (typeof manifests)[number]): boolean => (m.visibility ?? 'public') === 'public'
  const forbid = (m: (typeof manifests)[number]): never => {
    throw new HelmxError(
      'action_visibility_forbidden',
      `动作 "${m.pluginId}.${m.id}" 可见性为 '${m.visibility}'，禁止在工作流脚本中调用`,
      403,
      { pluginId: m.pluginId, actionId: m.id, visibility: m.visibility },
    )
  }

  if (qualified === BUILTIN_ENV_EXEC_ACTION) {
    const sameShort = pluginManifests.filter((m) => m.id === BUILTIN_ENV_EXEC_ACTION && isPublic(m))
    if (sameShort.length === 0) return { pluginId: BUILTIN_ENV_EXEC_PLUGIN, actionId: BUILTIN_ENV_EXEC_ACTION, builtin: 'env.exec' }
    throw new HelmxError(
      'ambiguous_action',
      `动作短 id "${qualified}" 命中多个动作（含内建 env.exec），请用全限定 id：env.exec, ${sameShort.map((m) => `${m.pluginId}.${m.id}`).join(', ')}`,
      400,
      { qualified },
    )
  }
  for (const manifest of manifests) {
    if (`${manifest.pluginId}.${manifest.id}` === qualified) {
      if (manifest.visibility === 'ui' || manifest.visibility === 'internal') forbid(manifest)
      return { pluginId: manifest.pluginId, actionId: manifest.id }
    }
  }
  const sameShort = pluginManifests.filter((m) => m.id === qualified)
  const publicShort = sameShort.filter(isPublic)
  if (publicShort.length === 1) return { pluginId: publicShort[0]!.pluginId, actionId: publicShort[0]!.id }
  if (publicShort.length > 1) {
    throw new HelmxError(
      'ambiguous_action',
      `动作短 id "${qualified}" 命中多个插件，请用全限定 id：${publicShort.map((m) => `${m.pluginId}.${m.id}`).join(', ')}`,
      400,
      { qualified },
    )
  }
  if (sameShort.length > 0) forbid(sameShort[0]!)
  const coreShort = manifests.filter((m) => isCoreNamespace(m.pluginId) && m.id === qualified && isPublic(m))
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
  if (host.execEnv === undefined) throw new HelmxError('not_supported', '当前工作流宿主未配置 env.exec 命令执行端口', 501)
  if (!isPlainObject(input)) throw new HelmxError('validation_error', 'env.exec 入参必须是 JSON 对象', 400)
  const bad = (msg: string): never => {
    throw new HelmxError('validation_error', msg, 400)
  }
  for (const key of Object.keys(input)) {
    if (!ENV_EXEC_KEYS.has(key)) bad(`env.exec 发现未知选项 "${key}"`)
  }
  const cmd = input['command']
  let command: string | string[]
  if (typeof cmd === 'string') {
    if (cmd.trim().length === 0) bad('env.exec command 不能为空字符串')
    command = cmd
  } else if (Array.isArray(cmd)) {
    if (cmd.length === 0 || !cmd.every((i) => typeof i === 'string') || (cmd[0] as string).trim().length === 0) {
      bad('env.exec command 数组必须非空且首项为非空字符串')
    }
    command = cmd as string[]
  } else {
    bad('env.exec command 必须是非空字符串或非空字符串数组')
    command = ''
  }

  if (input['nodeId'] !== undefined && !isValidNodeId(input['nodeId'])) {
    bad('env.exec nodeId 需匹配 /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/')
  }
  if (input['cwd'] !== undefined && (typeof input['cwd'] !== 'string' || input['cwd'].trim().length === 0 || !isAbsoluteTargetPath(input['cwd']))) {
    bad('env.exec cwd 必须为跨平台绝对路径（POSIX/Windows/UNC）')
  }
  if (input['env'] !== undefined) {
    if (!isPlainObject(input['env'])) bad('env.exec env 必须是键值对象')
    for (const [k, v] of Object.entries(input['env'] as Record<string, unknown>)) {
      if (typeof v !== 'string') bad(`env.exec env.${k} 必须为字符串`)
    }
  }
  if (
    input['timeoutMs'] !== undefined &&
    (typeof input['timeoutMs'] !== 'number' || !Number.isInteger(input['timeoutMs']) || input['timeoutMs'] < 1 || input['timeoutMs'] > ENV_EXEC_MAX_TIMEOUT_MS)
  ) {
    bad(`env.exec timeoutMs 必须是 1 到 ${ENV_EXEC_MAX_TIMEOUT_MS} 之间的整数`)
  }
  if (input['allowFailure'] !== undefined && typeof input['allowFailure'] !== 'boolean') {
    bad('env.exec allowFailure 必须为 boolean')
  }
  return {
    command,
    nodeId: input['nodeId'] as string | undefined,
    cwd: input['cwd'] as string | undefined,
    env: input['env'] as Record<string, string> | undefined,
    timeoutMs: input['timeoutMs'] as number | undefined,
    allowFailure: input['allowFailure'] as boolean | undefined,
  }
}

// Plugin guards and sender attribution use the actor. Environment execution uses the run target.
function actionCaller(run: ActiveRun): number | undefined {
  return run.header.kind === 'workflow' ? run.header.callerConversationId ?? run.conversationId : run.conversationId
}

function actionTarget(host: WorkflowServiceHost, run: ActiveRun, qualified: string, input: unknown): string {
  const target = run.header.kind === 'workflow' ? run.header : undefined
  const env = qualified === 'env.exec'
    ? resolveWorkflowLocation(validateEnvExecInput(host, input), run.conversationId === undefined ? target : host.getConversation(run.conversationId))
    : undefined
  // Store a digest only. Arguments can contain credentials and private resource paths.
  return actionJournalKey(qualified, { input, caller: actionCaller(run), conversation: run.conversationId, env })
}

export function prepareEngineAction(
  host: WorkflowServiceHost,
  run: ActiveRun,
  actionId: string,
  input: unknown,
  context: Parameters<NonNullable<WorkflowHost['prepareAction']>>[2],
): PreparedAction {
  if (host.isHostClosing?.() === true) {
    run.abort.abort()
    throw new HelmxError('aborted', '宿主正在关停，中止动作调用', 409)
  }
  const { expected, readResult } = context
  // Short names are for discovery only. Neither retry nor delivery can select a new provider.
  const { pluginId, actionId: id } = expected?.pin ?? resolveActionId(host, actionId)
  const qualified = `${pluginId}.${id}`
  const request = actionTarget(host, run, qualified, input)
  const conversationId = actionCaller(run)
  const delegation = run.detail.delegation
  if (expected && (expected.request !== request || (actionId !== id && actionId !== qualified))) {
    throw new HelmxError('request_conflict', '工作流动作目标已改变', 409)
  }
  assertRunAccess(host, run.runId, readResult ? 'read' : 'run', conversationId, delegation)
  if (readResult && expected && expected.runId !== run.runId) assertRunAccess(host, expected.runId, 'read', conversationId, delegation)
  if (qualified === 'env.exec') {
    if (delegation?.query || (delegation?.allowActions && !delegation.allowActions.includes(qualified))) {
      throw new HelmxError('resource_forbidden', '当前委托未允许 env.exec', 403)
    }
    const pin = pinAction(envExecManifest)
    if (expected) assertPin(expected.pin, pin)
    if (readResult && expected) {
      assertWorkflowReceipt(host, expected, conversationId, delegation)
      rememberReceipt(run, expected)
      return { binding: expected, idempotent: false }
    }
    return { binding: { pin, manifest: envExecManifest, request, runId: run.runId }, idempotent: false }
  }
  if (!host.prepareAction) throw new HelmxError('not_supported', '工作流宿主缺少动作预检端口', 501)
  let binding: ActionBinding
  if (readResult && expected) binding = expected
  else {
    const active = host.listActions().find(m => m.pluginId === pluginId && m.id === id)
    if (!active?.contract || (active.visibility ?? 'public') !== 'public') throw new HelmxError('contract_mismatch', `动作 ${qualified} 缺少可用契约`, 409)
    const pin = pinAction(active)
    assertPin(active.contract, pin)
    if (expected) assertPin(expected.pin, pin)
    const { inputSchema, outputSchema, visibility, idempotent, readOnly, acceptsFiles, scope, resource } = active
    const manifest = structuredClone(compactObj({ pluginId, id, description: '', inputSchema, outputSchema, visibility, idempotent, readOnly, acceptsFiles, scope, resource }))
    binding = { pin, manifest, request, runId: run.runId }
  }
  const prepared = host.prepareAction(pluginId, id, structuredClone(input), compactObj({
    conversationId, delegation, expectedContract: binding.pin, expectedTarget: expected?.target, readResult,
  }))
  if ((binding.manifest.resource && (!prepared.target || !prepared.resources?.length)) || (expected && expected.target !== prepared.target)) {
    throw new HelmxError('resource_changed', '无法核实原动作目标', 409)
  }
  if (readResult && expected && (expected.manifest.resource || expected.disclosure?.reads.length)) {
    assertWorkflowReceipt(host, expected, conversationId, delegation)
    rememberReceipt(run, expected)
  }
  return { binding: compactObj({ ...binding, target: prepared.target, resources: prepared.resources }), idempotent: prepared.idempotent }
}

export async function invokeEngineAction(
  host: WorkflowServiceHost,
  redact: (text: string) => string,
  run: ActiveRun,
  input: unknown,
  context: Parameters<WorkflowHost['invokeAction']>[2],
): Promise<void> {
  const { pin, request, target } = context.binding
  const conversationId = actionCaller(run)
  const delegation = run.detail.delegation
  assertRunAccess(host, run.runId, 'run', conversationId, delegation)
  const { pluginId, actionId } = pin
  const qualified = `${pluginId}.${actionId}`
  if (request !== actionTarget(host, run, qualified, input)) throw new HelmxError('request_conflict', '工作流动作目标已改变', 409)
  if (qualified === 'env.exec') {
    const parsed = validateEnvExecInput(host, input)
    const wfHeader = run.header.kind === 'workflow' ? run.header : undefined
    const location = resolveWorkflowLocation(parsed, run.conversationId === undefined ? wfHeader : host.getConversation(run.conversationId))
    const chain = [{ provider: 'core:nodes', kind: 'node', id: location.nodeId ?? 'local' }]
    host.assertResourceAccess(chain, 'run', conversationId, delegation)
    const subjects = new Set(delegation?.subjects ?? host.captureDelegation().subjects)
    if (run.conversationId !== undefined) subjects.add(`agent:${run.conversationId}`)
    const execPromise = host.execEnv?.(
      compactObj({
        command: parsed.command,
        ...resolveWorkflowLocation(parsed, wfHeader),
        env: parsed.env,
        timeoutMs: parsed.timeoutMs,
        conversationId: run.conversationId,
      }),
      context.signal,
    )
    if (execPromise === undefined) throw new HelmxError('not_supported', '当前工作流宿主未配置 env.exec 命令执行端口', 501)
    const res = await run.pendingExecs.track(execPromise)
    encodeBoundedJson(res.output, MAX_WORKER_MESSAGE_BYTES, 'env.exec output')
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
    return context.onCommitted({ ok: succeeded, exitCode: res.exitCode, output: redactedOutput, timedOut: res.timedOut },
      [{ chain, subjects: [...subjects] }])
  }
  const nesting = run.header.kind === 'workflow' ? run.header.nesting : undefined
  await withActionOrigin({
    source: { ...(run.header.source ?? compactObj({ conversationId })), upstreamExecutionId: run.runId },
    spawnParent: run.header.spawnParent,
    nesting: { depth: context.depth, scripts: nesting?.scripts ?? [] },
  }, () => host.invokeAction(pluginId, actionId, structuredClone(input), compactObj({
    conversationId, delegation, signal: context.signal, expectedContract: pin, expectedTarget: target, onCommitted: context.onCommitted,
  })))
}

type EngineHostPorts = Pick<
  HelmxHostApi,
  | 'spawnAgent'
  | 'invokeAction'
  | 'assertResourceAccess'
  | 'assertReceiptAccess'
  | 'captureDelegation'
  | 'prepareAction'
  | 'execEnv'
  | 'listActions'
  | 'getConversation'
  | 'getConversationOwnership'
  | 'emitEvent'
  | 'runGate'
  | 'isClosing'
> &
  { abortConversationGuarded(id: number, guard: Parameters<HelmxHostApi['abortConversationGuarded']>[1], runId?: string): Promise<void> } &
  Partial<Pick<HelmxHostApi, 'createConversation' | 'executionEnv'>> &
  Pick<WorkflowServiceHost, 'hasProfile' | 'isProfileRestrictedToCwd' | 'isNodeOnline' | 'readSkillFile'>

/** Shared readable title derivation from a subagent prompt. */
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
    if (redacted !== '') return redacted.length > 60 ? redacted.slice(0, 60).trimEnd() : redacted
  }
  return undefined
}

export function readConversationModelSpec(
  host: Pick<WorkflowServiceHost, 'getConversation'>,
  conversationId: number,
): { model?: string; thinkingLevel?: string } {
  try {
    const conv = host.getConversation(conversationId)
    const model = typeof conv?.model === 'string' ? conv.model.trim() : ''
    return compactObj({ model: model !== '' ? model : undefined, thinkingLevel: normalizeThinkingLevel(conv?.thinkingLevel) })
  } catch {
    return {}
  }
}

/** Adapt `ctx.host` into `WorkflowServiceHost`, with single `state_seq_conflict` retry on guarded aborts. */
export function createWorkflowEngineHost(deps: {
  host: EngineHostPorts
  projection: Pick<RunsProjection, 'upsertRun' | 'isStopping'>
  deliverBackgroundReport: (
    run: WorkflowRunSummary,
    info: BackgroundReportInfo,
  ) => Promise<void>
}): WorkflowServiceHost {
  const { host, projection } = deps
  const attemptGuardedAbort = async (id: number, runId?: string): Promise<void> => {
    const child = host.getConversation(id)
    if (host.getConversationOwnership(id) !== 'helmx') throw new HelmxError('ownership_conflict', '目标不属于受管执行', 409)
    await host.abortConversationGuarded(id, { expectedOwnership: 'helmx', expectedStateSeq: child.stateChangeSeq }, runId)
  }
  const emitStandaloneNotice = async (kind: 'launch' | 'settlement', summary: WorkflowRunSummary, notice: NotificationEvent | null): Promise<boolean> => {
    if (notice === null) return true
    if (projection.isStopping() || host.isClosing) return false
    try {
      await host.emitEvent('notification', notice)
      return true
    } catch (err) {
      process.stderr.write(`builtin:workflow: standalone ${kind} notification failed (${summary.id}): ${errorMessageOf(err)}\n`)
      return false
    }
  }

  return compactObj({
    spawnAgent: (request) => host.spawnAgent(request),
    captureDelegation: () => host.captureDelegation(),
    assertResourceAccess: (...args) => host.assertResourceAccess(...args),
    assertReceiptAccess: (...args) => host.assertReceiptAccess(...args),
    invokeAction: (pluginId, actionId, input, invokeContext) => host.invokeAction(pluginId, actionId, input, invokeContext),
    prepareAction: (pluginId, actionId, input, prepareContext) => host.prepareAction(pluginId, actionId, input, prepareContext),
    execEnv: (req, signal) => host.execEnv(req, { signal }),
    executionEnv: host.executionEnv !== undefined ? (nodeId: string, cwd: string) => host.executionEnv!(nodeId, cwd) : undefined,
    isNodeOnline: host.isNodeOnline !== undefined ? (nodeId: string) => host.isNodeOnline!(nodeId) : undefined,
    readSkillFile: host.readSkillFile !== undefined ? (skillId: string, path?: string, options?: HostSkillReadOptions) => host.readSkillFile!(skillId, path, options) : undefined,
    listActions: () => host.listActions(),
    getConversation: (id) => host.getConversation(id),
    createConversation: host.createConversation !== undefined ? (init: Parameters<NonNullable<WorkflowServiceHost['createConversation']>>[0]) => host.createConversation!(init) : undefined,
    hasProfile: host.hasProfile !== undefined ? (id: string) => host.hasProfile!(id) : undefined,
    isProfileRestrictedToCwd: host.isProfileRestrictedToCwd !== undefined ? (id: string) => host.isProfileRestrictedToCwd!(id) : undefined,
    abortConversationGuarded: async (id, lateChild, runId) => {
      if (lateChild) {
        // A stale callback cannot authorize a second abort against a newer turn.
        const child = host.getConversation(id)
        if (child.parentConversationId !== lateChild.parentConversationId || host.getConversationOwnership(id) !== 'helmx') return
        return host.abortConversationGuarded(id, { expectedOwnership: 'helmx', expectedStateSeq: child.stateChangeSeq }, runId)
      }
      try {
        await attemptGuardedAbort(id, runId)
      } catch (error) {
        if (error instanceof HelmxError && error.code === 'state_seq_conflict') {
          await attemptGuardedAbort(id, runId)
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
          await host.emitEvent(type, { run: compactObj({ id: run.id, conversationId: run.conversationId, status: run.status }) })
          return
        }
        await host.emitEvent(type, payload)
      } catch (error) {
        const message = errorMessageOf(error)
        process.stderr.write(`builtin:workflow: emitEvent ${type} failed: ${message}\n`)
        if (type !== 'notification') {
          await Promise.resolve(
            host.emitEvent('notification', {
              type: 'notification',
              level: 'warning',
              title: '工作流事件投影未同步',
              body: `事件 ${type} 广播或投影失败：${message}`,
            }),
          ).catch(() => {})
        }
      }
    },
    onRunStarted: async (summary) => {
      await emitStandaloneNotice('launch', summary, buildStandaloneLaunchNotification(summary))
    },
    onRunSettled: async (summary) => {
      projection.upsertRun(summary, 'settled')
      await host.emitEvent('workflow.settled', summary, { broadcast: false })
    },
    notifyStandaloneSettlement: (summary) => emitStandaloneNotice('settlement', summary, buildStandaloneSettlementNotification(summary)),
    onBackgroundAgentSettled: async (summary, info) => {
      projection.upsertRun(summary)
      if (!projection.isStopping()) await deps.deliverBackgroundReport(summary, info)
    },
    runGate: (command, gateOptions) => host.runGate(command, compactObj(gateOptions)),
    isHostClosing: () => host.isClosing,
  })
}

export function abortChildConversation(
  host: WorkflowServiceHost,
  run: ActiveRun,
  conversationId: number,
  lateChild?: { parentConversationId: number },
): Promise<void> {
  if (host.isHostClosing?.() === true) return Promise.resolve()
  const pending = host
    .abortConversationGuarded(conversationId, lateChild, run.runId)
    .catch((error: unknown) => {
      process.stderr.write(`workflow ${run.runId}: guarded abort conversation ${conversationId} rejected: ${errorMessageOf(error)}\n`)
    })
  return run.pendingAborts.track(pending)
}

/** Build the DSL `WorkflowHost` adapter for one active workflow run. */
export function buildEngineHost(
  core: RunCoordinatorCore,
  run: ActiveRun,
  parent: ConversationSummary | undefined,
  ensureParent: () => Promise<number>,
): WorkflowHost {
  const { host, redact, cancellation } = core
  const loadWorkflowRef = async (ref: WorkflowScriptRef): Promise<WorkflowScriptSource> => {
    try {
      const header = run.header as DslWorkflowRunHeader
      if (header.trigger !== undefined) {
        return { ok: false, message: 'Automated workflows must inline nested workflows in the approved source using workflow({ script }).' }
      }
      let effectiveParent = parent
      if (run.conversationId !== undefined) {
        try { effectiveParent = host.getConversation(run.conversationId) } catch { /* fall back to launch snapshot */ }
        if (effectiveParent === undefined && ref.scriptPath !== undefined) {
          throw new HelmxError(
            'not_found',
            `会话 ${run.conversationId} 不存在，无法校验嵌套 workflow({ scriptPath }) 的工作目录边界`,
            404,
            { conversationId: run.conversationId },
          )
        }
      }
      const target = run.conversationId === undefined ? header : effectiveParent ?? {}
      if (ref.name) host.assertResourceAccess([workflowDefinitionRef(ref.name)], 'run', actionCaller(run), run.detail.delegation)
      const loaded = await core.resolveSource(ref, run.conversationId, target, { signal: run.abort.signal, nested: true })
      if (loaded.savedName) host.assertResourceAccess([workflowDefinitionRef(loaded.savedName)], 'run', actionCaller(run), run.detail.delegation)
      return compactObj({ ok: true as const, script: loaded.script, path: loaded.scriptPath })
    } catch (error) {
      return { ok: false, message: errorMessageOf(error) }
    }
  }

  const conversationByAgent = new Map<string, number>()
  type SpawnAttempt = { timeoutAbort?: Promise<void> }
  const latestAttempt = new Map<string, SpawnAttempt>()

  const invokeSpawn = async (request: WorkflowSpawnRequest, isResume: boolean): Promise<WorkflowSpawnResult> => {
    if (core.isHostClosing()) {
      run.abort.abort()
      return { ok: false, error: core.isRunSuspending(run) ? 'Workflow suspended.' : 'Workflow aborted.' }
    }
    if (core.closed || run.abort.signal.aborted) return { ok: false, error: 'Workflow aborted.' }
    const isTreeCancelling = (extraId?: number): boolean =>
      (extraId !== undefined && cancellation.isCancelling(extraId)) ||
      (run.conversationId !== undefined && cancellation.isCancelling(run.conversationId)) ||
      (run.carrierConversationId !== undefined && cancellation.isCancelling(run.carrierConversationId))
    if (isTreeCancelling()) return { ok: false, error: '[aborted] 发起会话所在任务树正在取消，拒绝派生子代理' }

    let parentConversationId: number
    try {
      assertRunAccess(host, run.runId, 'run', actionCaller(run), run.detail.delegation)
      parentConversationId = await ensureParent()
      // A late child may have started cleanup after the previous spawn returned.
      const previousAbort = latestAttempt.get(request.agentId)?.timeoutAbort
      if (previousAbort) await previousAbort
    } catch (error) {
      if (core.isHostClosing()) run.abort.abort()
      return { ok: false, error: error instanceof HelmxError ? `[${error.code}] ${error.message}` : errorMessageOf(error) }
    }
    if (core.closed || run.abort.signal.aborted) return { ok: false, error: 'Workflow aborted.' }
    if (isTreeCancelling(parentConversationId)) return { ok: false, error: '[aborted] 发起会话所在任务树正在取消，拒绝派生子代理' }

    const nativeAgentId = `${run.runId}:${request.agentId}`
    const isReattach = request.reattach !== undefined
    const isFresh = !isResume && !isReattach
    const resumeRef = !isReattach && isResume ? String(request.resumeRef ?? conversationByAgent.get(request.agentId) ?? nativeAgentId) : undefined

    let executionInfo: AgentExecutionInfo | undefined
    let resolvedModel: string | undefined
    let resolvedThinkingLevel: string | undefined
    let gateResult: AgentGateResult | undefined
    const refreshResolvedModel = (): void => {
      if (executionInfo?.conversationId === undefined) return
      const latest = readConversationModelSpec(host, executionInfo.conversationId)
      if (latest.model !== undefined) resolvedModel = redact(latest.model)
      resolvedThinkingLevel = latest.thinkingLevel
    }

    const timeoutMs = request.timeoutMs
    const timeout = timeoutMs === undefined ? undefined : new AbortController()
    const owner: SpawnAttempt = {}
    latestAttempt.set(request.agentId, owner)
    const reclaimLateChild = (raw: unknown): void => {
      // The executor may reject before reporting its child. A retry can already own
      // the execution even before its own onResolved callback arrives.
      if (!timeout?.signal.aborted || owner.timeoutAbort || latestAttempt.get(request.agentId) !== owner) return
      if (core.closed || core.isRunSuspending(run) || core.hasTakeover(run.runId)) return
      if (!isPlainObject(raw)) return
      const childId = raw['conversationId']
      if (typeof childId !== 'number' || !Number.isSafeInteger(childId) || childId < 1 || run.childConversations.has(childId)) return
      owner.timeoutAbort = abortChildConversation(host, run, childId, { parentConversationId })
    }
    const timeoutMessage = (cause?: unknown): string =>
      `[agent_timeout] 子代理 ${request.label} 回合超过 ${timeoutMs}ms 上限；已请求取消` +
      (cause === undefined ? '' : `\n${redact(errorMessageOf(cause).slice(0, 8192))}`)

    const freshTitle =
      isFresh && typeof request.label === 'string'
        // eslint-disable-next-line no-control-regex
        ? request.label.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim()
        : ''

    const proto: AgentSpawnRequest = compactObj({
      parentConversationId,
      prompt: request.prompt,
      title: freshTitle !== '' ? freshTitle : undefined,
      agentId: nativeAgentId,
      gate: request.gate,
      agentType: request.agentType !== '' ? request.agentType : undefined,
      model: request.model,
      effort: request.effort,
      isolation: request.isolation,
      nodeId: isFresh ? request.nodeId : undefined,
      cwd: isFresh ? request.cwd : undefined,
      gateTimeoutMs: request.gateTimeoutMs,
      meta: withWorkflowSpawnMeta(undefined, compactObj({ runId: run.runId, maxSubagentDepth: request.maxSubagentDepth })),
      schema: request.schema?.schema,
      attachments: request.attachments,
      requestId: request.requestId,
      reattach: request.reattach,
      resume: resumeRef,
      onResolved: (raw: unknown) => {
        if (attempt.disposed) return reclaimLateChild(raw)
        encodeBoundedJson(raw, MAX_WORKER_MESSAGE_BYTES, 'workflow agent execution info')
        const info = sanitizeAgentExecutionInfo(raw, { agentId: nativeAgentId })
        executionInfo = info
        if (info.conversationId !== undefined) {
          conversationByAgent.set(request.agentId, info.conversationId)
          core.recordChildConversation(run, info.conversationId)
          refreshResolvedModel()
          if (run.abort.signal.aborted && !core.isRunSuspending(run)) abortChildConversation(host, run, info.conversationId)
          else if (timeout?.signal.aborted) owner.timeoutAbort ??= abortChildConversation(host, run, info.conversationId)
          core.persistChildConversationFact(run, info.conversationId)
        }
        request.onResolved?.(info, resolvedModel, resolvedThinkingLevel)
      },
      onGateResult:
        request.gate !== undefined
          ? (raw: unknown) => {
              if (attempt.disposed) return
              encodeBoundedJson(raw, MAX_WORKER_MESSAGE_BYTES, 'workflow agent gate result')
              gateResult = sanitizeAgentGateResult(raw, { agentId: nativeAgentId })
              request.onGateResult?.(gateResult)
            }
          : undefined,
      signal: timeout ? AbortSignal.any([run.abort.signal, timeout.signal]) : run.abort.signal,
    })

    const retainedSnapshot = (): Pick<WorkflowSpawnResult, 'executionInfo' | 'gate' | 'model' | 'thinkingLevel'> =>
      compactObj({ executionInfo, model: resolvedModel, thinkingLevel: resolvedThinkingLevel, gate: gateResult })

    const attempt = watchTask({
      timeoutMs,
      onTimeout: () => {
        if (!timeout || run.abort.signal.aborted) return
        timeout.abort(new DOMException(`子代理回合超过 ${timeoutMs}ms 上限`, 'TimeoutError'))
        const childId = executionInfo?.conversationId ?? conversationByAgent.get(request.agentId)
        if (childId !== undefined) owner.timeoutAbort ??= abortChildConversation(host, run, childId)
      },
    })
    try {
      assertRunAccess(host, run.runId, 'run', actionCaller(run), run.detail.delegation)
      const raw = await host.spawnAgent(proto)
      refreshResolvedModel()
      if (timeout?.signal.aborted) {
        return { ok: false, error: timeoutMessage(), timedOut: true, ...retainedSnapshot() }
      }
      const encoded = encodeBoundedJson(raw, MAX_WORKER_MESSAGE_BYTES, 'workflow agent result')
      const text = typeof raw === 'string' ? raw : encoded
      if (request.gate !== undefined && gateResult === undefined && executionInfo?.executionId !== undefined) {
        throw agentGateResultMissingError({ agentId: nativeAgentId, executionId: executionInfo.executionId, command: request.gate })
      }
      return { ok: true, text, ...retainedSnapshot() }
    } catch (error) {
      refreshResolvedModel()
      const retained = retainedSnapshot()
      if (core.isHostClosing()) run.abort.abort()
      if (timeout?.signal.aborted) {
        return { ok: false, error: timeoutMessage(error), timedOut: true, ...retained }
      }
      return { ok: false, error: error instanceof HelmxError ? `[${error.code}] ${error.message.slice(0, 8192)}` : errorMessageOf(error).slice(0, 8192), ...retained }
    } finally {
      // Close publication before waiting for the abort that must precede a retry.
      attempt.dispose()
      if (owner.timeoutAbort) await owner.timeoutAbort
    }
  }

  return compactObj({
    spawnAgent: (request) => invokeSpawn(request, false),
    resumeAgent: (agentId, prompt, options) =>
      invokeSpawn(compactObj({ agentId, index: -1, prompt, label: agentId, agentType: '', ...options }), true),
    abortAgent(agentId: string): void {
      const convId = conversationByAgent.get(agentId)
      if (convId !== undefined) abortChildConversation(host, run, convId)
    },
    runGate:
      host.runGate !== undefined
        ? (command: string, options: { agentId: string; cwd?: string; gateTimeoutMs?: number }) => {
            const convId = conversationByAgent.get(options.agentId) ?? run.conversationId ?? run.carrierConversationId
            let carrierCwd: string | undefined
            if (parent === undefined && run.carrierConversationId !== undefined) {
              try { carrierCwd = host.getConversation(run.carrierConversationId).cwd } catch { carrierCwd = undefined }
            }
            const wfCwd = run.header.kind === 'workflow' ? run.header.cwd : undefined
            assertRunAccess(host, run.runId, 'run', actionCaller(run), run.detail.delegation)
            return host.runGate!(
              command,
              compactObj({ cwd: options.cwd ?? parent?.cwd ?? carrierCwd ?? wfCwd, conversationId: convId, signal: run.abort.signal, gateTimeoutMs: options.gateTimeoutMs }),
            )
          }
        : undefined,
    prepareAction: (actionId, input, context) => prepareEngineAction(host, run, actionId, input, context),
    invokeAction: (_actionId, input, context) => invokeEngineAction(host, redact, run, input, context),
    runNodeScript: async (req) => {
      assertRunAccess(host, run.runId, 'run', actionCaller(run), run.detail.delegation)
      const wfHeader = run.header.kind === 'workflow' ? run.header : undefined
      const location = resolveWorkflowLocation(req, parent ?? wfHeader)
      return runTargetNodeScript(
        compactObj({
          name: req.name,
          script: req.script,
          args: req.args,
          nodeId: location.nodeId ?? 'local',
          cwd: location.cwd,
          timeoutMs: req.timeoutMs,
          signal: req.signal,
          host,
          redact,
          onOutput: req.onOutput,
        }),
      )
    },
    loadWorkflow: loadWorkflowRef,
  })
}
