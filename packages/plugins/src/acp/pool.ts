/**
 * ACP process pool, conversation slot lifecycle manager, cold/warm resume, cancellable FIFO capacity
 * waiter queue, conversation MCP wiring, `probe`, and secret redaction management for `builtin:acp`.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { canAccess } from '../resource-access.js'
import { assertAgent, assertNode } from './access.js'
import { PendingTasks, deferredTask, hold, taskWait, watchTask } from '../task-lifetime.js'
import {
  DEFAULT_NODE_ID,
  HelmxError,
  errorMessageOf,
  isJsonObject,
  type HelmxPluginContext,
  type PluginDocHandle,
  type ScopedProcessTokenHandle,
} from '@helmx/protocol'
import { EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID, type ExternalMcpExtraActionsCapability } from '../contracts.js'
import { synthesizeExternalProfileAllowActions } from '../external-mcp-allowlist.js'
import { getConversationOrUndefined } from '../shared-helpers.js'
import { isConsultation } from '../projects/visibility.js'
import { handleAcpInboundRequest, isDisguisedInteractionQuestion, type AcpPermissionRequestParams } from './ask-bridge.js'
import {
  ACP_CANCEL_DRAIN_MS,
  ACP_IDLE_SWEEP_INTERVAL_MS,
  ACP_DEFAULT_IDLE_TIMEOUT_SEC,
  ACP_PIPE_OPEN_TIMEOUT_MS,
  ACP_PROBE_TIMEOUT_MS,
  assertValidOptionalCwd,
  effortOrderIndex,
  hasEffortModelIds,
  isLockedInlineEffortModel,
  secretEnvKey,
  type AcpAgentConfig,
  type AcpAgentStatusCounts,
  type AcpContextOccupancy,
  type AcpModelOption,
  type AcpProbeInput,
  type AcpProbeResult,
  type AcpStatusDoc,
  type AcpUsage,
} from './contracts.js'
import type { AcpConversationBinding, AcpMcpStatus } from './session-doc-types.js'
import {
  buildInitializeParams,
  classifyAcpSoftError,
  closestEffort,
  extractConfigOptionsState,
  extractInlineModelEffort,
  findReadOnlySessionModeId,
  isAcpRetryNoiseChunk,
  isAcpSessionInvalidatedError,
  orderAuthMethodsForHeadless,
  parseAcpContextOccupancy,
  parseInitializeResult,
  parseSessionOpenResult,
  prepareAcpLaunch,
  resolveDefaultSessionModeId,
  settleAcpUsage,
  type AcpConfigOptionsState,
  type AcpInitializeOptions,
  type AcpSessionModeOption,
  type ParsedInitializeInfo,
  type ParsedSessionCatalog,
  type PreparedLaunchSpec,
} from './dialects.js'
import { normalizeEffortMap } from './model-options.js'
import { AcpJsonRpcTransport, drainUntil } from './protocol.js'
import { buildMcpHttpSpec, resolveOptionalHubUrlForNode, type AcpMcpServerHttpSpec } from './mcp-config.js'
import type { AcpRawToolCallState } from './tool-normalize.js'

export type { AcpMcpServerHttpSpec }

export interface AcpPoolOptions {
  ctx: HelmxPluginContext
  getAgents: () => readonly AcpAgentConfig[]
  getAgent: (agentId: string) => AcpAgentConfig | undefined
  statusDoc: PluginDocHandle<AcpStatusDoc>
  onSlotClosed?: (slot: AcpSessionSlot) => void
  cancelDrainMs?: number
  idleSweepIntervalMs?: number
  probeTimeoutMs?: number
}

interface SlotTarget {
  readonly assertRun: () => void
  readonly conversationId: number
  readonly nodeId: string
  readonly cwd: string
  onContextOccupancyUpdate?: (occupancy: AcpContextOccupancy) => void
}

export interface AcpSessionSlot extends SlotTarget {
  readonly agentId: string
  acpSessionId: string
  transport: AcpJsonRpcTransport
  initInfo: ParsedInitializeInfo
  config?: AcpConfigOptionsState
  availableModes?: AcpSessionModeOption[]
  defaultModeId?: string
  currentModeId?: string
  logFilePath?: string
  resources: DisposableStack
  status: 'running' | 'awaiting_ask' | 'idle'
  lastActiveAt: number
  allowActionsKey?: string
  hadExtraMcpActions?: boolean
  mcpStatus: AcpMcpStatus
  contextOccupancy?: AcpContextOccupancy
}

interface OpenSlotOptions extends SlotTarget {
  agent: AcpAgentConfig
  mcpPlan?: AcpConversationMcpPlan
  resume?: AcpConversationBinding
  modelOption: AcpModelOption
  thinkingLevel?: string
  isSyntheticDefault?: boolean
  requireMcpHttp?: boolean
  nestedFromParentConversationId?: number
  enableFormElicitation?: boolean
  signal?: AbortSignal
}

export interface AcpTurnRunOptions {
  slot: AcpSessionSlot
  agent: AcpAgentConfig
  promptBlocks: Array<Record<string, unknown>>
  signal?: AbortSignal
  steerCancelSignal?: AbortSignal
  isReadOnly?: () => boolean
  onThinkingDelta?: (delta: string) => void
  onTextDelta?: (delta: string) => void
  onToolCallUpdate?: (toolCalls: readonly AcpRawToolCallState[]) => void
  onPermissionToolCall?: (toolCallId: string) => void
  onUsageUpdate?: (usage: AcpUsage) => void
  onPromptDispatched?: () => void
  onAskStateChange?: (awaitingAsk: boolean) => void
}

export interface AcpTurnRunResult {
  text: string
  rawToolCalls: AcpRawToolCallState[]
  usage?: AcpUsage
  cancelledForSteer?: boolean
  slotSurvived?: boolean
}

export interface AcpConversationMcpPlan {
  hubUrl?: string
  allowActions: string[]
  allowActionsKey: string
  hubUrlMissing: boolean
  hadExtraMcpActions: boolean
}

interface ConnectOptions extends AcpInitializeOptions {
  nodeId: string
  cwd: string
  timeoutMs: number
  signal?: AbortSignal
  onNotification: (method: string, params: unknown) => void
}

interface AcpConnection {
  transport: AcpJsonRpcTransport
  initInfo: ParsedInitializeInfo
  cwd: string
  requestOptions: { timeoutMs: number; signal?: AbortSignal }
}

interface AcpCapacityWaiter {
  readonly assertRun: () => void
  readonly signal?: AbortSignal
  resolve: (release: () => void) => void
  reject: (error: unknown) => void
}

const PROBE_PASSTHROUGH_CODES = new Set([
  'resource_forbidden',
  'config_corrupt',
  'resource_changed',
  'project_membership_conflict',
  'action_not_read_only',
  'node_offline',
  'node_draining',
  'node_capability_unsupported',
  'aborted',
  'validation_error',
])

export const conversationSlotExecutionId = (conversationId: number): string => `conv_${conversationId}`

const isSlotActive = (slot: AcpSessionSlot): boolean => slot.status === 'running' || slot.status === 'awaiting_ask'

function truncatePreview(value: unknown, maxLen = 512): string | undefined {
  if (value === undefined || value === null) return undefined
  const raw = typeof value === 'string' ? value : JSON.stringify(value)
  if (!raw) return undefined
  return raw.length > maxLen ? `${raw.slice(0, maxLen - 3)}...` : raw
}

function extractRawConfigArray(raw: unknown): unknown[] | undefined {
  if (Array.isArray(raw)) return raw
  return isJsonObject(raw) && Array.isArray(raw['configOptions']) ? raw['configOptions'] : undefined
}

export class AcpProcessPool {
  private readonly ctx: HelmxPluginContext
  private readonly getAgents: () => readonly AcpAgentConfig[]
  private readonly getAgent: (agentId: string) => AcpAgentConfig | undefined
  private readonly statusDoc: PluginDocHandle<AcpStatusDoc>
  private readonly onSlotClosed?: (slot: AcpSessionSlot) => void
  private readonly cancelDrainMs: number
  private readonly idleSweepIntervalMs: number
  private readonly probeTimeoutMs: number

  private readonly slots = new Map<number, AcpSessionSlot>()
  private readonly inFlightExecutions = new Map<string, number>()
  private readonly openings = new Set<OpenSlotOptions>()
  private readonly probes = new PendingTasks()
  private readonly openingByAgent = new Map<string, number>()
  private readonly capacityWaiters = new Map<string, Set<AcpCapacityWaiter>>()
  private readonly redactions = new Map<string, () => void>()
  private idleTimer: ReturnType<typeof setInterval> | undefined
  private lifetime = new AbortController()

  constructor(options: AcpPoolOptions) {
    this.ctx = options.ctx
    this.getAgents = options.getAgents
    this.getAgent = options.getAgent
    this.statusDoc = options.statusDoc
    this.onSlotClosed = options.onSlotClosed
    this.cancelDrainMs = options.cancelDrainMs ?? ACP_CANCEL_DRAIN_MS
    this.idleSweepIntervalMs = options.idleSweepIntervalMs ?? ACP_IDLE_SWEEP_INTERVAL_MS
    this.probeTimeoutMs = options.probeTimeoutMs ?? ACP_PROBE_TIMEOUT_MS
  }

  // -------------------------------------------------------------------------
  // Lifecycle & Secrets Redaction
  // -------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.lifetime.signal.aborted) this.lifetime = new AbortController()
    const { signal } = this.lifetime
    await this.syncAllSecretRedactions(signal)
    if (signal.aborted) return
    this.publishStatus()
    this.idleTimer = setInterval(() => this.evictExpiredIdleSlots(), this.idleSweepIntervalMs)
    this.idleTimer.unref?.()
  }

  async stop(): Promise<void> {
    this.lifetime.abort()
    if (this.idleTimer !== undefined) {
      clearInterval(this.idleTimer)
      this.idleTimer = undefined
    }
    for (const [agentId, queue] of this.capacityWaiters) {
      const error = new HelmxError('aborted', 'ACP process pool stopped', 499, { agentId })
      for (const waiter of queue) waiter.reject(error)
    }
    for (const slot of [...this.slots.values()]) this.destroySlot(slot, { notifyWaiters: false })
    await this.probes.drain()
    this.releaseAllRedactions()
    this.publishStatus()
  }

  trackInFlight(key: string): () => void {
    return hold(this.inFlightExecutions, key)
  }

  liveTasks(): string[] {
    const active = new Set<string>()
    for (const slot of this.slots.values()) {
      if (isSlotActive(slot)) active.add(`acp:${conversationSlotExecutionId(slot.conversationId)}`)
    }
    for (const execId of this.inFlightExecutions.keys()) active.add(`acp:${execId}`)
    return [...active]
  }

  nodeBusyReason(nodeId: string): string | undefined {
    for (const slot of this.slots.values()) {
      if (slot.nodeId === nodeId && isSlotActive(slot)) {
        return `ACP execution ${conversationSlotExecutionId(slot.conversationId)} is active on node ${nodeId}`
      }
    }
    return undefined
  }

  counts(agentId?: string): AcpAgentStatusCounts {
    const counts = { active: 0, idle: 0 }
    if (agentId === undefined) {
      for (const opening of this.openingByAgent.values()) counts.active += opening
    } else counts.active = this.openingByAgent.get(agentId) ?? 0
    for (const slot of this.slots.values()) {
      if (agentId === undefined || slot.agentId === agentId) counts[isSlotActive(slot) ? 'active' : 'idle'] += 1
    }
    return counts
  }

  visibleCounts(agentId: string): AcpAgentStatusCounts {
    const counts = { active: 0, idle: 0 }
    const readable = (slot: SlotTarget) => canAccess(() => {
      assertNode(this.ctx.host, slot.nodeId, 'read')
      this.ctx.host.guardConversationAccess(slot.conversationId, 'read')
    })
    for (const opening of this.openings) if (opening.agent.id === agentId && readable(opening)) counts.active++
    for (const slot of this.slots.values()) {
      if (slot.agentId === agentId && readable(slot)) counts[isSlotActive(slot) ? 'active' : 'idle']++
    }
    return counts
  }

  hasActiveExecutionsForAgent(agentId: string): boolean {
    return this.capacityWaiters.has(agentId) || this.counts(agentId).active > 0
  }

  registerSecretRedaction(storeKey: string, value: string): void {
    const prev = this.redactions.get(storeKey)
    this.redactions.set(storeKey, this.ctx.host.secrets.addRedaction(value))
    prev?.()
  }

  releaseSecretRedaction(storeKey: string): void {
    const prev = this.redactions.get(storeKey)
    if (!prev) return
    this.redactions.delete(storeKey)
    prev()
  }

  private async syncAllSecretRedactions(signal: AbortSignal): Promise<void> {
    for (const agent of this.getAgents()) {
      for (const varName of agent.secretEnvKeys) {
        const key = secretEnvKey(agent.id, varName)
        const val = await this.ctx.host.secrets.get(key)
        if (signal.aborted) return
        if (val) this.registerSecretRedaction(key, val)
      }
    }
  }

  private releaseAllRedactions(): void {
    for (const release of this.redactions.values()) {
      try {
        release()
      } catch {
        // Ignore teardown errors.
      }
    }
    this.redactions.clear()
  }

  async loadAgentSecrets(agent: AcpAgentConfig): Promise<Record<string, string>> {
    const secrets: Record<string, string> = {}
    for (const varName of agent.secretEnvKeys) {
      const val = await this.ctx.host.secrets.get(secretEnvKey(agent.id, varName))
      if (val !== undefined) secrets[varName] = val
    }
    return secrets
  }

  // -------------------------------------------------------------------------
  // Park / Cleanup
  // -------------------------------------------------------------------------

  private parkIdle(matches: (slot: AcpSessionSlot) => boolean, publishAlways = false) {
    const closed: AcpSessionSlot[] = []
    let busySkipped = 0
    for (const slot of [...this.slots.values()]) {
      if (!matches(slot)) continue
      if (slot.status === 'idle') {
        this.destroySlot(slot)
        closed.push(slot)
      } else busySkipped += 1
    }
    if (publishAlways || closed.length) this.publishStatus()
    return { closed, busySkipped }
  }

  private assertControl(slot: AcpSessionSlot) {
    assertAgent(this.ctx.host, slot.agentId, 'control')
    assertNode(this.ctx.host, slot.nodeId, 'control')
    this.ctx.host.guardConversationAccess(slot.conversationId, 'control')
  }

  assertParkAccess(filter: { agentId?: string; nodeId?: string }) {
    const matches = (slot: AcpSessionSlot) => (filter.agentId === undefined || slot.agentId === filter.agentId) &&
      (filter.nodeId === undefined || slot.nodeId === filter.nodeId)
    if (filter.agentId !== undefined) assertAgent(this.ctx.host, filter.agentId, 'control')
    if (filter.nodeId !== undefined) assertNode(this.ctx.host, filter.nodeId, 'control')
    for (const slot of this.slots.values()) if (matches(slot)) this.assertControl(slot)
    return matches
  }

  park(filter: { agentId?: string; nodeId?: string }): { parkedProcesses: number; busySkipped: number } {
    const { closed, busySkipped } = this.parkIdle(this.assertParkAccess(filter), true)
    return { parkedProcesses: closed.length, busySkipped }
  }

  parkConversationIfIdle(conversationId: number): boolean {
    const slot = this.getConversationSlot(conversationId)
    if (!slot || slot.status !== 'idle') return false
    this.destroySlot(slot)
    this.publishStatus()
    return true
  }

  async releaseIdleHoldersForPath(nodeId: string, dirPath: string, conversationId?: number): Promise<number> {
    const normTarget = normalizePathForPrefixMatch(dirPath)
    if (normTarget === '') return 0
    const matches = (slot: AcpSessionSlot) => {
      if (slot.status !== 'idle' || slot.nodeId !== nodeId) return false
      if (conversationId !== undefined && slot.conversationId === conversationId) return true
      const cwd = normalizePathForPrefixMatch(slot.cwd)
      return cwd === normTarget || cwd.startsWith(`${normTarget}/`)
    }
    for (const slot of this.slots.values()) if (matches(slot)) this.assertControl(slot)
    const { closed } = this.parkIdle(matches)
    if (closed.length) await Promise.allSettled(closed.map((slot) => slot.transport.waitForExit(2_000)))
    return closed.length
  }

  hasExtraMcpActionsForConversation(conversationId: number): boolean {
    if (typeof this.ctx.consume !== 'function') return false
    for (const provider of this.ctx.consume<ExternalMcpExtraActionsCapability>(EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID)) {
      if (typeof provider.impl?.resolveExtraActions === 'function' && provider.impl.resolveExtraActions({ conversationId }).length > 0) {
        return true
      }
    }
    return false
  }

  async handleConversationDeleted(conversationId: number): Promise<void> {
    const slot = this.getConversationSlot(conversationId)
    if (slot) this.destroySlot(slot)
    this.publishStatus()
  }

  getConversationSlot(conversationId: number): AcpSessionSlot | undefined {
    return this.slots.get(conversationId)
  }

  claimWarmSlot(slot: AcpSessionSlot): void {
    this.setSlotActivity(slot, 'running')
  }

  private isLiveSlot(slot: AcpSessionSlot): boolean {
    return !slot.transport.isClosed && this.slots.get(slot.conversationId) === slot
  }

  markSlotIdle(slot: AcpSessionSlot): void {
    if (!this.isLiveSlot(slot)) return
    this.setSlotActivity(slot, 'idle')
    this.notifyCapacityWaiters(slot.agentId)
  }

  private setSlotActivity(slot: AcpSessionSlot, status: 'running' | 'idle'): void {
    slot.status = status
    slot.lastActiveAt = Date.now()
    this.publishStatus()
  }

  hasActiveSlotInAncestorChain(conversationId: number, agentId: string): boolean {
    const visited = new Set<number>()
    let cur: number | undefined = conversationId
    for (let depth = 0; depth < 32 && cur !== undefined; depth += 1) {
      if (visited.has(cur)) break
      visited.add(cur)
      const slot = this.getConversationSlot(cur)
      if (slot && slot.agentId === agentId && isSlotActive(slot)) return true
      cur = getConversationOrUndefined(this.ctx.host, cur)?.parentConversationId
    }
    return false
  }

  assertNestedSpawnCapacity(agent: AcpAgentConfig, parentConversationId: number): void {
    if (!this.hasActiveSlotInAncestorChain(parentConversationId, agent.id)) return
    const busyCount = this.counts(agent.id).active
    if (busyCount + 1 > agent.maxConcurrentSessions) {
      throw new HelmxError(
        'acp_nested_capacity_risk',
        `Nested synchronous spawn for ACP agent '${agent.id}' risks pool self-starvation (${busyCount}/${agent.maxConcurrentSessions} busy slots occupied while parent is running); use background subagent dispatch or increase maxConcurrentSessions`,
        429,
        { agentId: agent.id, activeCount: busyCount, maxConcurrentSessions: agent.maxConcurrentSessions },
      )
    }
  }

  // -------------------------------------------------------------------------
  // Probe
  // -------------------------------------------------------------------------

  probe(input: AcpProbeInput, checkAccess: () => void, signal?: AbortSignal): Promise<AcpProbeResult> {
    const lifetime = this.lifetime.signal
    return this.probes.track(this.runProbe(input, checkAccess, signal ? AbortSignal.any([lifetime, signal]) : lifetime))
  }

  private async runProbe(input: AcpProbeInput, checkAccess: () => void, signal: AbortSignal): Promise<AcpProbeResult> {
    const check = () => {
      if (signal.aborted) throw new HelmxError('aborted', 'ACP probe aborted', 499)
      checkAccess()
    }
    check()
    const existing = input.id ? this.getAgent(input.id) : undefined
    if (input.id !== undefined && existing === undefined && input.command === undefined) {
      throw new HelmxError('not_found', `ACP agent '${input.id}' not found`, 404, { id: input.id })
    }

    const nodeId = input.nodeId ?? existing?.defaultNodeId ?? DEFAULT_NODE_ID
    const explicitCwd = assertValidOptionalCwd(input.cwd, 'cwd')
    const defaultCwd = existing && nodeId === existing.defaultNodeId ? existing.defaultCwd : undefined
    const command = (input.command ?? existing?.command ?? '').trim()
    if (command === '') throw new HelmxError('validation_error', 'command is required to probe an ACP agent', 400)
    const args = input.args ?? existing?.args ?? []
    const env = { ...(existing?.env ?? {}), ...(input.env ?? {}) }

    using resources = new DisposableStack()
    const secretEnv: Record<string, string> = existing ? await this.loadAgentSecrets(existing) : {}
    if (existing) check()
    if (input.secretEnv) {
      for (const [k, v] of Object.entries(input.secretEnv)) {
        secretEnv[k] = v
        if (v !== '') resources.defer(this.ctx.host.secrets.addRedaction(v))
      }
    }

    const diagnostics: string[] = []

    try {
      const cwd = explicitCwd ?? defaultCwd ?? (nodeId === DEFAULT_NODE_ID ? process.cwd() : '.')
      const launch = prepareAcpLaunch({
        command,
        args,
        env,
        secretEnv,
        nodeId,
        dataDir: this.ctx.dataDir,
        logKey: `probe_${Date.now()}`,
      })

      const probeDeadline = Date.now() + this.probeTimeoutMs
      let probedContextSize: number | undefined
      let captureInitialContextSize = true
      const connection = await this.connect(resources, launch, {
        nodeId, cwd, timeoutMs: this.probeTimeoutMs, signal,
        onNotification: (method, params) => {
          if (!captureInitialContextSize) return
          const size = extractUsageUpdateSize(method, params)
          if (size !== undefined) probedContextSize = size
        },
      })
      const { transport, initInfo } = connection
      if (initInfo.agentVersion) diagnostics.push(`agentVersion=${initInfo.agentVersion}`)

      check()
      const sessionRaw = await this.openSession(connection, [])
      captureInitialContextSize = false
      const sessionCatalog = parseSessionOpenResult(sessionRaw, initInfo.initModels)
      const refinedModels = await this.probePerModelCapabilities({
        transport,
        catalog: sessionCatalog,
        probeDeadline,
        diagnostics,
        signal,
      })
      check()
      const availableModels = applyProbedContextWindow(refinedModels, sessionCatalog.currentModelId, probedContextSize)
      if (probedContextSize !== undefined) diagnostics.push(`contextWindow=${probedContextSize}`)

      return {
        ok: true,
        nodeId,
        ...(initInfo.agentVersion ? { agentVersion: initInfo.agentVersion } : {}),
        resumable: initInfo.resumable,
        loadable: initInfo.loadable,
        supportsImages: initInfo.supportsImages,
        supportsMcpHttp: initInfo.supportsMcpHttp,
        availableModels,
        diagnostics,
      }
    } catch (err) {
      if (err instanceof HelmxError) {
        if (PROBE_PASSTHROUGH_CODES.has(err.code)) throw err
        if (err.code === 'acp_rpc_timeout' || err.status === 504) {
          throw new HelmxError('acp_probe_timeout', this.ctx.host.redact(err.message), 504, { nodeId })
        }
      }
      throw new HelmxError(
        'acp_probe_failed',
        `ACP probe failed on node '${nodeId}': ${this.ctx.host.redact(errorMessageOf(err))}`,
        502,
        { nodeId },
      )
    }
  }

  private async probePerModelCapabilities(opts: {
    transport: AcpJsonRpcTransport
    catalog: ParsedSessionCatalog
    probeDeadline: number
    diagnostics: string[]
    signal?: AbortSignal
  }): Promise<AcpModelOption[]> {
    const models = opts.catalog.models.map((m) => ({ ...m }))
    const modelConfigId = opts.catalog.modelConfigOptionId
    if (!opts.catalog.sessionId || !opts.catalog.hasConfigOptions || !modelConfigId || models.length === 0) return models

    const explicitSet = new Set(opts.catalog.explicitThinkingModelIds ?? [])
    const selectableValues = opts.catalog.configOptionsState?.modelOptionValues

    const applyAuthoritative = (model: AcpModelOption, state: AcpConfigOptionsState): AcpModelOption => {
      const next: AcpModelOption = { ...model }
      delete next.thinkingOptionId
      delete next.supportedThinkingValues
      delete next.defaultEffort
      if (state.thinkingValues?.length) {
        next.thinkingOptionId = state.thinkingConfigOptionId ?? opts.catalog.thinkingConfigOptionId ?? 'thought_level'
        next.supportedThinkingValues = [...state.thinkingValues]
        const rawDefault = state.currentThinkingValue?.trim().toLowerCase()
        if (rawDefault && state.thinkingValues.some((v) => v.trim().toLowerCase() === rawDefault)) {
          next.defaultEffort = rawDefault
        }
      }
      return next
    }

    const candidateIndices: number[] = []
    for (const [index, model] of models.entries()) {
      if (isLockedInlineEffortModel(model) || hasEffortModelIds(model) || explicitSet.has(model.id)) continue
      if (model.id === opts.catalog.currentModelId) {
        if (opts.catalog.configOptionsState) models[index] = applyAuthoritative(model, opts.catalog.configOptionsState)
      } else if (!selectableValues || selectableValues.includes(model.id)) {
        candidateIndices.push(index)
      }
    }
    if (candidateIndices.length === 0) return models

    const targets = candidateIndices.slice(0, 32)
    if (candidateIndices.length > targets.length) {
      opts.diagnostics.push(`perModelProbeCapped=${targets.length}/${candidateIndices.length}`)
    }

    let activeProbeModelId: string | undefined
    let pendingNotifState: AcpConfigOptionsState | undefined
    opts.transport.setHandlers({
      onNotification: (method, params) => {
        const rawConfig = configOptionsOf(extractSessionUpdateEnvelope(method, params, opts.catalog.sessionId))
        if (!rawConfig?.length) return
        const st = extractConfigOptionsState(rawConfig)
        if (st && (st.currentModelId === undefined || st.currentModelId === activeProbeModelId)) pendingNotifState = st
      },
    })

    let probedCount = 0
    for (const idx of targets) {
      if (opts.signal?.aborted) throw new HelmxError('aborted', 'ACP probe aborted', 499)
      const remainingMs = opts.probeDeadline - Date.now()
      if (remainingMs <= 1_000) {
        opts.diagnostics.push(`perModelProbeTruncated=${probedCount}/${targets.length}`)
        break
      }

      const targetModel = models[idx]!
      activeProbeModelId = targetModel.id
      pendingNotifState = undefined
      try {
        const resp = await opts.transport.request(
          'session/set_config_option',
          { sessionId: opts.catalog.sessionId, configId: modelConfigId, value: targetModel.id },
          { timeoutMs: Math.min(5_000, remainingMs), signal: opts.signal },
        )
        const respRaw = extractRawConfigArray(resp)
        const authoritativeState = (respRaw?.length ? extractConfigOptionsState(respRaw) : undefined) ?? pendingNotifState
        if (authoritativeState) {
          models[idx] = applyAuthoritative(targetModel, authoritativeState)
          probedCount += 1
        }
      } catch (err) {
        if (opts.signal?.aborted) throw err
        if (isMethodNotFoundError(err)) {
          opts.diagnostics.push('perModelProbeSkipped=method_not_found')
          break
        }
        opts.diagnostics.push(`perModelProbeError(${targetModel.id})=${this.ctx.host.redact(errorMessageOf(err))}`)
      }
    }

    if (probedCount > 0) opts.diagnostics.push(`perModelProbed=${probedCount}/${targets.length}`)
    return models
  }

  // -------------------------------------------------------------------------
  // Session Open / Cold Resume / Prompt Execution
  // -------------------------------------------------------------------------

  async applyModelAndThinking(
    slot: AcpSessionSlot,
    modelOption: AcpModelOption,
    thinkingLevel: string | undefined,
    signal?: AbortSignal,
    isSyntheticDefault = false,
  ): Promise<void> {
    const request = (method: string, params: Record<string, unknown>) =>
      slot.transport.request(method, { sessionId: slot.acpSessionId, ...params }, { timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS, signal })

    const setConfigOption = async (configId: string, value: string) =>
      this.applyConfigOptionsUpdate(slot, await request('session/set_config_option', { configId, value }))

    const setModelViaConfigOrLegacy = async (modelId: string, preferSetModel = false): Promise<void> => {
      const viaConfig = () => setConfigOption(slot.config?.modelConfigOptionId ?? 'model', modelId)
      const viaModel = async () => this.applyConfigOptionsUpdate(slot, await request('session/set_model', { modelId }))
      const configFirst = !preferSetModel && Boolean(slot.config?.modelConfigOptionId)
      try {
        await (configFirst ? viaConfig() : viaModel())
      } catch (err) {
        if (!isMethodNotFoundError(err)) throw err
        await (configFirst ? viaModel() : viaConfig())
      }
    }

    const applyLiveThoughtLevel = async (requestedEffort: string): Promise<void> => {
      const values = slot.config?.thinkingValues
      if (!values?.length) return
      const resolved = closestEffort(requestedEffort, values)
      if (!resolved) return
      const configId = slot.config?.thinkingConfigOptionId ?? modelOption.thinkingOptionId ?? 'thought_level'
      await setConfigOption(configId, resolved)
    }

    const trimmedThinking = thinkingLevel?.trim() ?? ''
    const lowerThinking = trimmedThinking.toLowerCase()
    const hasRequestedThinking = trimmedThinking !== '' && lowerThinking !== 'off' && lowerThinking !== 'none'

    if (isSyntheticDefault) {
      if (hasRequestedThinking) {
        if (slot.config) await applyLiveThoughtLevel(trimmedThinking)
        else await setConfigOption(modelOption.thinkingOptionId ?? 'thought_level', trimmedThinking)
      }
      return
    }

    // Aggregated families and locked inline IDs both prefer the exact variant,
    // then the base model with a live thought level if the agent exposes it.
    const effortMap = normalizeEffortMap(modelOption.effortModelIds)
    const inline = extractInlineModelEffort(modelOption.id)
    const availableEfforts = Object.keys(effortMap).sort((a, b) => {
      const ai = effortOrderIndex(a)
      const bi = effortOrderIndex(b)
      return ai === bi ? 0 : ai === -1 ? 1 : bi === -1 ? -1 : ai - bi
    })
    const selectVariant = async (variant: string, base: string, effort: string, locked: boolean) => {
      const live = slot.config?.modelOptionValues
      if (live?.includes(variant)) return setModelViaConfigOrLegacy(variant)
      if (!live?.includes(base)) return setModelViaConfigOrLegacy(variant, locked || Boolean(live?.length) || !slot.config?.modelConfigOptionId)
      await setModelViaConfigOrLegacy(base)
      await applyLiveThoughtLevel(effort)
    }
    if (availableEfforts.length) {
      const defaultKey = modelOption.defaultEffort?.trim().toLowerCase()
      const fallback = defaultKey && effortMap[defaultKey] ? defaultKey : availableEfforts[0]!
      const effort = hasRequestedThinking ? closestEffort(lowerThinking, availableEfforts) ?? fallback : fallback
      return selectVariant(effortMap[effort]!, modelOption.id, effort, false)
    }
    if (inline) return selectVariant(modelOption.id, inline.baseId, inline.effort, true)

    // Bare model without inline suffix or `effortModelIds`.
    await setModelViaConfigOrLegacy(modelOption.id)
    if (!hasRequestedThinking) return
    if (slot.config) {
      await applyLiveThoughtLevel(trimmedThinking)
    } else if (modelOption.supportedThinkingValues?.length) {
      const resolved = closestEffort(trimmedThinking, modelOption.supportedThinkingValues) ?? trimmedThinking
      await setConfigOption(modelOption.thinkingOptionId ?? 'thought_level', resolved)
    }
  }

  async syncReadOnlyMode(slot: AcpSessionSlot, readOnly: boolean, signal?: AbortSignal): Promise<void> {
    if (!slot.availableModes?.length) return
    const targetModeId = readOnly ? findReadOnlySessionModeId(slot.availableModes) : slot.defaultModeId
    if (targetModeId === undefined || slot.currentModeId === targetModeId) return
    try {
      await slot.transport.request(
        'session/set_mode',
        { sessionId: slot.acpSessionId, modeId: targetModeId },
        { timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS, signal },
      )
      slot.currentModeId = targetModeId
    } catch (err) {
      if (isMethodNotFoundError(err)) return
      throw err
    }
  }

  async runSessionPrompt(opts: AcpTurnRunOptions): Promise<AcpTurnRunResult> {
    const { slot, agent } = opts
    const executionId = conversationSlotExecutionId(slot.conversationId)
    this.claimWarmSlot(slot)

    const output = this.createPromptOutput(opts)
    const { signal, steerCancelSignal } = opts
    const cancellation = deferredTask()
    let cancelKind: 'abort' | 'steer' | undefined
    let promptSettled = false
    let closeError: Error | undefined
    const abortError = () => new HelmxError('aborted', `ACP execution '${executionId}' aborted`, 499, { executionId })
    const requestCancellation = (kind: 'abort' | 'steer'): void => {
      if (kind === 'steer' && (cancelKind || promptSettled)) return
      cancelKind = kind
      cancellation.resolve()
    }
    using _abort = watchTask({ signal, onAbort: () => requestCancellation('abort') })
    using _steer = watchTask({ signal: steerCancelSignal, onAbort: () => requestCancellation('steer') })

    slot.transport.setHandlers({
      onNotification: output.onNotification,
      // A warm pipe belongs to the opening turn. Apply the current turn's ceiling as well.
      onRequest: AsyncLocalStorage.bind(async (method: string, params: unknown) => {
        slot.assertRun()
        slot.lastActiveAt = Date.now()
        const response = await handleAcpInboundRequest(method, params, {
          host: this.ctx.host,
          agentId: agent.id,
          parentConversationId: slot.conversationId,
          approvalMode: agent.approvalMode,
          ...(opts.isReadOnly !== undefined ? { isReadOnly: opts.isReadOnly } : {}),
          onEnterAsk: (permissionReq) => {
            if (permissionReq?.toolCallId && !isDisguisedInteractionQuestion(permissionReq)) {
              opts.onPermissionToolCall?.(permissionReq.toolCallId)
            }
            slot.status = 'awaiting_ask'
            this.publishStatus()
            opts.onAskStateChange?.(true)
          },
          onLeaveAsk: () => {
            if (!cancelKind && !slot.transport.isClosed) {
              slot.status = 'running'
              this.publishStatus()
            }
            opts.onAskStateChange?.(false)
          },
          onRecordAutoApproval: output.onRecordAutoApproval,
        })
        slot.assertRun()
        return response
      }),
      onClose: (error) => {
        this.retireClosedSlot(slot)
        // The response frame can precede a fatal frame in the same read.
        if (!cancelKind && !promptSettled) closeError = error ?? new HelmxError('acp_transport_closed', 'ACP process closed during turn', 502)
      },
    })

    try {
      if (signal?.aborted) throw abortError()
      if (steerCancelSignal?.aborted) {
        requestCancellation('steer')
        return { text: '', rawToolCalls: [], cancelledForSteer: true, slotSurvived: this.isLiveSlot(slot) }
      }

      slot.assertRun()
      const prompt = slot.transport.request('session/prompt', { sessionId: slot.acpSessionId, prompt: opts.promptBlocks }).then(
        (response) => { promptSettled = true; return { response, ok: true as const } },
        (error: unknown) => { promptSettled = true; return { error, ok: false as const } },
      )
      opts.onPromptDispatched?.()
      let outcome = await Promise.race([prompt, cancellation.promise])
      if (closeError) throw closeError
      if (cancelKind) {
        slot.transport.notify('session/cancel', { sessionId: slot.acpSessionId })
        if (outcome === undefined) {
          outcome = await drainUntil(prompt, this.cancelDrainMs)
        }
        if (cancelKind === 'abort') throw abortError()
        if (outcome === undefined || !this.isLiveSlot(slot)) this.destroySlot(slot)
      } else if (outcome && !outcome.ok) {
        throw outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error))
      }
      const result = output.finish(outcome?.ok ? outcome.response : undefined)
      if (cancelKind === 'steer') return { ...result, cancelledForSteer: true, slotSurvived: outcome !== undefined && this.isLiveSlot(slot) }

      const softErr = classifyAcpSoftError(result.text, result.usage, slot.logFilePath, (t) => this.ctx.host.redact(t))
      if (softErr) {
        throw new HelmxError(softErr.errorCode, softErr.message, softErr.errorCode === 'acp_auth_required' ? 401 : 502, {
          executionId,
          agentId: agent.id,
          ...(softErr.sessionInvalidated ? { sessionInvalidated: true } : {}),
        })
      }

      return result
    } catch (err) {
      if (slot.transport.isClosed || cancelKind === 'abort' || (err instanceof HelmxError && err.code === 'aborted') || isAcpSessionInvalidatedError(err)) {
        this.destroySlot(slot)
      }
      throw err
    } finally {
      if (!slot.transport.isClosed) this.installIdleSlotHandlers(slot)
      if (!this.isLiveSlot(slot)) this.publishStatus()
      // A steer keeps the slot reserved until the provider resumes, declines, or aborts the relay.
      else if (cancelKind === 'steer') this.claimWarmSlot(slot)
      else this.markSlotIdle(slot)
    }
  }

  // -------------------------------------------------------------------------
  // Internal Helpers
  // -------------------------------------------------------------------------

  private createPromptOutput(opts: AcpTurnRunOptions) {
    const { slot } = opts
    const calls = new Map<string, AcpRawToolCallState>()
    let text = ''
    let usage: AcpUsage | undefined

    // Permissions and tool frames may arrive in either order for the same call.
    const recordCall = (toolCallId: string, fields: Partial<AcpRawToolCallState>, now: number) => {
      const prev = calls.get(toolCallId)
      calls.set(toolCallId, { ...prev, ...fields, toolCallId, startedAt: prev?.startedAt ?? now, updatedAt: now })
      opts.onToolCallUpdate?.([...calls.values()])
    }
    const onRecordAutoApproval = (req: AcpPermissionRequestParams, optionId: string) => {
      const id = req.toolCallId || `perm_${calls.size + 1}`
      const prev = calls.get(id)
      recordCall(id, {
        title: prev?.title ?? req.title,
        kind: prev?.kind ?? 'permission',
        status: prev?.status ?? `approved:${optionId}`,
      }, Date.now())
    }
    const onNotification = (method: string, params: unknown) => {
      const env = extractSessionUpdateEnvelope(method, params, slot.acpSessionId)
      if (!env || (isJsonObject(env.obj['_meta']) && env.obj['_meta']['isReplay'] === true)) return
      const { kind, update } = env
      const thought = kind === 'agent_thought_chunk' || kind === 'thought_chunk'
      if (thought || kind === 'agent_message_chunk' || kind === 'message_chunk') {
        const delta = extractChunkText(update)
        if (!delta || (!thought && isAcpRetryNoiseChunk(delta))) return
        slot.lastActiveAt = Date.now()
        if (thought) opts.onThinkingDelta?.(delta)
        else {
          text += delta
          opts.onTextDelta?.(delta)
        }
        return
      }
      if (kind !== '') slot.lastActiveAt = Date.now()
      if (kind === 'tool_call' || kind === 'tool_call_update') {
        const id = typeof update.toolCallId === 'string' ? update.toolCallId : typeof update.id === 'string' ? update.id : `tc_${calls.size + 1}`
        const prev = calls.get(id)
        const rawInput = update.rawInput !== undefined ? update.rawInput : update.input
        const rawOutput = update.rawOutput !== undefined ? update.rawOutput : update.output
        recordCall(id, {
          title: typeof update.title === 'string' ? update.title : prev?.title,
          kind: typeof update.kind === 'string' ? update.kind : prev?.kind,
          toolName: extractAcpToolName(update) ?? prev?.toolName,
          status: typeof update.status === 'string' ? update.status : prev?.status ?? 'running',
          inputPreview: truncatePreview(rawInput) ?? prev?.inputPreview,
          outputPreview: truncatePreview(rawOutput ?? update.content) ?? prev?.outputPreview,
          rawInput: rawInput !== undefined ? rawInput : prev?.rawInput,
          rawOutput: rawOutput !== undefined ? rawOutput : prev?.rawOutput,
          content: update.content !== undefined ? update.content : prev?.content,
          locations: update.locations !== undefined ? update.locations : prev?.locations,
        }, slot.lastActiveAt)
        return
      }
      this.applySlotUpdate(slot, env)
      if (isUsageUpdate(env)) {
        const parsed = settleAcpUsage(update.usage ?? update)
        if (parsed) {
          usage = parsed
          opts.onUsageUpdate?.(parsed)
        }
      }
    }
    const finish = (response: unknown): AcpTurnRunResult => {
      const result = isJsonObject(response) ? response : {}
      const meta = isJsonObject(result._meta) ? result._meta : undefined
      // The response can repeat streamed text and give a more accurate final token count.
      return {
        text: text || promptResponseText(result),
        rawToolCalls: [...calls.values()],
        usage: settleAcpUsage(result.usage) ?? settleAcpUsage(meta?.usage) ?? usage,
      }
    }
    return { onNotification, onRecordAutoApproval, finish }
  }

  // Probe, fresh start and cold recovery all retry the same operation once after authentication.
  private async openSession(
    connection: AcpConnection,
    mcpServers: AcpMcpServerHttpSpec[],
    resume?: { sessionId: string; executionId: string },
  ): Promise<unknown> {
    const { transport, initInfo, cwd, requestOptions } = connection
    const open = () => resume
      ? this.resumeOrLoadSession(connection, resume, mcpServers)
      : transport.request('session/new', { cwd, mcpServers }, requestOptions)
    try {
      return await open()
    } catch (err) {
      if (!initInfo.authMethods.length || !isAuthRequiredRpcError(err)) throw err
    }
    let lastErr: unknown
    for (const method of orderAuthMethodsForHeadless(initInfo.authMethods)) {
      try {
        await transport.request('authenticate', { methodId: method.id }, requestOptions)
      } catch (err) {
        lastErr = err
        continue
      }
      return open()
    }
    throw new HelmxError('acp_auth_failed', `ACP authentication failed: ${this.ctx.host.redact(errorMessageOf(lastErr))}`, 502)
  }

  async openSlot(params: OpenSlotOptions): Promise<AcpSessionSlot> {
    const { agent, cwd, nodeId, conversationId, mcpPlan, resume } = params
    // A reservation can outlive stop(), even across a subsequent start() of the same pool.
    const lifetime = this.lifetime.signal
    const signal = params.signal ? AbortSignal.any([lifetime, params.signal]) : lifetime
    const checkOpening = () => {
      params.assertRun()
      if (lifetime.aborted) throw new HelmxError('aborted', 'ACP process pool stopped', 499, { agentId: agent.id })
      if (signal.aborted) throw new HelmxError('aborted', `ACP slot open aborted for agent '${agent.id}'`, 499, { agentId: agent.id })
    }
    const executionId = conversationSlotExecutionId(conversationId)
    let tokenHandle: ScopedProcessTokenHandle | undefined
    let releaseOpening: (() => void) | undefined
    try {
      using resources = new DisposableStack()
      checkOpening()
      const mcpServers: AcpMcpServerHttpSpec[] = []
      if (mcpPlan?.hubUrl !== undefined && mcpPlan.allowActions.length) {
        tokenHandle = this.ctx.host.issueScopedProcessToken({
          nodeId, conversationId, principal: `plugin:builtin:acp:conv:${conversationId}`, allowActions: mcpPlan.allowActions,
        })
        resources.defer(() => tokenHandle?.dispose())
        mcpServers.push(buildMcpHttpSpec(mcpPlan.hubUrl, tokenHandle.token))
      }
      const sessionId = resume?.acpSessionId.trim()
      if (resume && !sessionId) {
        throw new HelmxError('acp_session_unresumable', `ACP execution '${executionId}' has no persisted acpSessionId and cannot be resumed`, 409, { executionId })
      }
      const releaseCapacity = await this.acquireOpeningCapacity(agent, params)
      this.openings.add(params)
      releaseOpening = () => { this.openings.delete(params); releaseCapacity() }
      checkOpening()
      const secretEnv = await this.loadAgentSecrets(agent)
      checkOpening()
      const launch = prepareAcpLaunch({
        command: agent.command,
        args: agent.args,
        env: agent.env,
        secretEnv,
        nodeId,
        dataDir: this.ctx.dataDir,
        logKey: executionId,
      })
      let openOccupancy: AcpContextOccupancy | undefined
      let openConfigOptionsRaw: unknown[] | undefined
      const connection = await this.connect(resources, launch, {
        nodeId, cwd, timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS, signal,
        enableFormElicitation: params.enableFormElicitation,
        onNotification: (method, notifParams) => {
          const update = extractSessionUpdateEnvelope(method, notifParams)
          const configRaw = configOptionsOf(update)
          if (configRaw !== undefined) openConfigOptionsRaw = configRaw
          if (!isUsageUpdate(update)) return
          const occupancy = parseAcpContextOccupancy(update.update)
          if (!occupancy) return
          openOccupancy = occupancy
          params.onContextOccupancyUpdate?.(occupancy)
        },
      })

      const { transport, initInfo } = connection
      if (params.requireMcpHttp && !initInfo.supportsMcpHttp) {
        throw new HelmxError(
          'acp_mcp_http_unsupported',
          `ACP agent '${agent.id}' does not advertise agentCapabilities.mcpCapabilities.http = true`,
          400,
          { agentId: agent.id },
        )
      }

      const useMcp = mcpServers.length > 0 && initInfo.supportsMcpHttp
      if (!useMcp && tokenHandle) {
        tokenHandle.dispose()
        tokenHandle = undefined
      }
      const mcpStatus: AcpMcpStatus = !initInfo.supportsMcpHttp ? 'unsupported' : mcpPlan?.hubUrlMissing ? 'hub_url_missing' : useMcp ? 'mounted' : 'unsupported'

      // The routing decision compared the previous connection's session context.
      if (resume && (resume.mcpStatus === 'mounted') !== useMcp) {
        throw new HelmxError('acp_session_unresumable', 'ACP MCP connection changed since the session opened', 409)
      }
      if (resume && !initInfo.resumable && !initInfo.loadable) {
        throw new HelmxError(
          'acp_session_unresumable',
          `ACP agent '${agent.id}' supports neither session/resume nor session/load; cannot resume '${executionId}'`,
          409,
          { executionId, agentId: agent.id },
        )
      }
      checkOpening()
      const raw = await this.openSession(connection, useMcp ? mcpServers : [], sessionId ? { sessionId, executionId } : undefined)
      const catalog = parseSessionOpenResult(raw, initInfo.initModels)
      const acpSessionId = catalog.sessionId || sessionId
      if (!acpSessionId) {
        throw new HelmxError('acp_protocol_error', `ACP agent '${agent.id}' returned empty sessionId from session/new`, 502)
      }
      const slot: AcpSessionSlot = {
        assertRun: params.assertRun,
        agentId: agent.id,
        conversationId,
        nodeId,
        cwd,
        acpSessionId,
        transport,
        initInfo,
        config: catalog.hasConfigOptions ? catalog.configOptionsState : undefined,
        availableModes: catalog.availableModes,
        defaultModeId: resolveDefaultSessionModeId(catalog.availableModes, catalog.currentModeId),
        currentModeId: catalog.currentModeId,
        logFilePath: launch.logFilePath,
        resources,
        status: 'running',
        lastActiveAt: Date.now(),
        allowActionsKey: mcpPlan?.allowActionsKey,
        hadExtraMcpActions: mcpPlan?.hadExtraMcpActions,
        mcpStatus,
        contextOccupancy: openOccupancy,
        onContextOccupancyUpdate: params.onContextOccupancyUpdate,
      }
      if (!slot.config && openConfigOptionsRaw) this.applyConfigOptionsUpdate(slot, openConfigOptionsRaw)
      this.installIdleSlotHandlers(slot)

      await this.applyModelAndThinking(slot, params.modelOption, params.thinkingLevel, signal, params.isSyntheticDefault === true)
      checkOpening()
      transport.assertOpen()
      // Publish only once the slot can take ownership of every resource acquired during opening.
      slot.resources = resources.move()
      this.slots.set(conversationId, slot)
      releaseOpening()
      releaseOpening = undefined
      this.publishStatus()
      return slot
    } catch (err) {
      if (releaseOpening) {
        releaseOpening()
        this.notifyCapacityWaiters(agent.id)
      }
      throw err
    }
  }

  private async connect(resources: DisposableStack, launch: PreparedLaunchSpec, opts: ConnectOptions): Promise<AcpConnection> {
    // Let an already settled pipe exit close the transport before the first RPC.
    const transport = await this.openAcpTransport(resources, launch, opts)
    transport.setHandlers({ onNotification: opts.onNotification })
    const requestOptions = { timeoutMs: opts.timeoutMs, signal: opts.signal }
    const init = await transport.request('initialize', buildInitializeParams(opts), requestOptions)
    return { transport, initInfo: parseInitializeResult(init), cwd: opts.cwd, requestOptions }
  }

  private async openAcpTransport(resources: DisposableStack, launch: PreparedLaunchSpec, opts: ConnectOptions): Promise<AcpJsonRpcTransport> {
    const { nodeId, cwd, signal, timeoutMs } = opts
    if (launch.cleanupLogFile) resources.defer(launch.cleanupLogFile)
    const pipe = await this.ctx.host.openPipeProcess(
      nodeId,
      { command: launch.command, args: launch.args, cwd, env: launch.env, detachable: true, timeoutMs },
      signal,
    )
    const transport = new AcpJsonRpcTransport({ pipe, redact: (text) => this.ctx.host.redact(text) })
    resources.defer(() => transport.close())
    return transport
  }

  private async resumeOrLoadSession(
    connection: AcpConnection,
    target: { executionId: string; sessionId: string },
    mcpServers: AcpMcpServerHttpSpec[],
  ): Promise<unknown> {
    const { transport, initInfo, cwd, requestOptions } = connection
    const session = { sessionId: target.sessionId, cwd, mcpServers }
    let lastError: unknown
    for (const [enabled, method] of [
      [initInfo.resumable, 'session/resume'],
      [initInfo.loadable, 'session/load'],
    ] as const) {
      if (!enabled) continue
      try {
        return await transport.request(method, session, requestOptions)
      } catch (err) {
        if (isAuthRequiredRpcError(err)) throw err
        lastError = err
      }
    }
    throw new HelmxError(
      'acp_session_unresumable',
      `Failed to resume ACP session '${target.sessionId}' for execution '${target.executionId}': ${this.ctx.host.redact(errorMessageOf(lastError))}`,
      409,
      { executionId: target.executionId, acpSessionId: target.sessionId },
    )
  }

  private tryReserveOpeningCapacity(agentId: string): (() => void) | undefined {
    const agent = this.getAgent(agentId)
    if (!agent) return undefined
    const agentSlots = [...this.slots.values()].filter((s) => s.agentId === agentId)
    const openingCount = this.openingByAgent.get(agentId) ?? 0
    const needed = agentSlots.length + openingCount - agent.maxConcurrentSessions + 1
    if (needed > 0) {
      const idle = agentSlots.filter((s) => s.status === 'idle').sort((a, b) => a.lastActiveAt - b.lastActiveAt)
      if (idle.length < needed) return undefined
      for (const slot of idle.slice(0, needed)) this.destroySlot(slot, { notifyWaiters: false })
    }
    const release = hold(this.openingByAgent, agentId)
    if (needed > 0) this.publishStatus()
    return release
  }

  private slotWaitAborted(agentId: string): HelmxError {
    return new HelmxError('aborted', `ACP slot wait aborted for agent '${agentId}'`, 499, { agentId })
  }

  private notifyCapacityWaiters(agentId: string): void {
    const queue = this.capacityWaiters.get(agentId)
    if (this.lifetime.signal.aborted || !queue) return
    const agent = this.getAgent(agentId)
    if (!agent?.enabled) {
      const error = agent
        ? new HelmxError('acp_agent_disabled', `ACP agent '${agentId}' is disabled`, 409, { agentId })
        : new HelmxError('acp_agent_not_found', `ACP agent '${agentId}' is no longer configured`, 404, { agentId })
      for (const waiter of queue) waiter.reject(error)
      return
    }
    for (const waiter of queue) {
      if (waiter.signal?.aborted) {
        waiter.reject(this.slotWaitAborted(agentId))
        continue
      }
      try { waiter.assertRun() } catch (error) { waiter.reject(error); continue }
      const release = this.tryReserveOpeningCapacity(agentId)
      if (!release) break
      waiter.resolve(release)
    }
  }

  private async acquireOpeningCapacity(
    agent: AcpAgentConfig,
    { nestedFromParentConversationId, signal, assertRun }: OpenSlotOptions,
  ): Promise<() => void> {
    const agentId = agent.id
    if (this.lifetime.signal.aborted) throw new HelmxError('aborted', 'ACP process pool stopped', 499, { agentId })
    if (signal?.aborted) throw this.slotWaitAborted(agentId)
    const existing = this.capacityWaiters.get(agentId)
    const release = !existing && this.tryReserveOpeningCapacity(agentId)
    if (release) return release
    if (nestedFromParentConversationId !== undefined) this.assertNestedSpawnCapacity(agent, nestedFromParentConversationId)

    const queue = existing ?? new Set<AcpCapacityWaiter>()
    // The previous slot owner's callback wakes this waiter under a different invocation.
    const waiter = Object.assign(taskWait<() => void>(() => {
      queue.delete(waiter)
      if (!queue.size) this.capacityWaiters.delete(agentId)
    }, {
      signal,
      onAbort: () => {
        waiter.reject(this.slotWaitAborted(agentId))
        this.notifyCapacityWaiters(agentId)
      },
    }), { assertRun: AsyncLocalStorage.bind(assertRun) })
    queue.add(waiter)
    this.capacityWaiters.set(agentId, queue)
    return waiter.promise
  }

  private evictExpiredIdleSlots(): void {
    if (this.lifetime.signal.aborted) return
    const now = Date.now()
    this.parkIdle((slot) => {
      if (slot.status !== 'idle') return false
      try { slot.assertRun() } catch { return true }
      return now - slot.lastActiveAt >= (this.getAgent(slot.agentId)?.idleTimeoutSec ?? ACP_DEFAULT_IDLE_TIMEOUT_SEC) * 1000
    })
  }

  async resolveConversationMcpPlan(input: {
    conversationId: number
    profileId: string
    nodeId: string
    isTopLevel: boolean
  }): Promise<AcpConversationMcpPlan> {
    const hadExtraMcpActions = this.hasExtraMcpActionsForConversation(input.conversationId)
    const emptyPlan: AcpConversationMcpPlan = { allowActions: [], allowActionsKey: '', hubUrlMissing: false, hadExtraMcpActions }
    if (
      typeof this.ctx.host.issueScopedProcessToken !== 'function' ||
      typeof this.ctx.host.profiles?.get !== 'function' ||
      typeof this.ctx.host.skills?.list !== 'function' ||
      typeof this.ctx.host.listPlugins !== 'function' ||
      typeof this.ctx.host.listActions !== 'function'
    ) {
      return emptyPlan
    }
    let allowActions: string[]
    try {
      const profile = await this.ctx.host.profiles.get(input.profileId)
      if (!profile) return emptyPlan
      const conversation = getConversationOrUndefined(this.ctx.host, input.conversationId)
      allowActions = await synthesizeExternalProfileAllowActions(this.ctx, {
        profile,
        conversationId: input.conversationId,
        isTopLevel: input.isTopLevel,
        // Consultation restrictions last for the entire session. Exclude denied actions before MCP
        // discovery, but keep transient read-only guards out of reusable sessions' binding keys.
        applyConversationGuards: !!conversation && isConsultation(conversation),
      })
    } catch (err) {
      if (err instanceof HelmxError && err.code === 'unsupported' && err.status === 501) return emptyPlan
      throw err
    }
    const { allowActions: allowed } = this.ctx.host.captureDelegation()
    if (allowed) allowActions = allowActions.filter(action => allowed.includes(action))
    const hubUrl = resolveOptionalHubUrlForNode(this.ctx, input.nodeId)
    const scope = input.isTopLevel ? 'top' : 'child'
    return {
      ...(hubUrl !== undefined ? { hubUrl } : {}),
      allowActions,
      allowActionsKey: `${hubUrl ?? 'hub_url_missing'}\0${scope}\0${allowActions.join('\n')}`,
      hubUrlMissing: hubUrl === undefined,
      hadExtraMcpActions,
    }
  }

  private applyConfigOptionsUpdate(slot: AcpSessionSlot, raw: unknown): void {
    const options = extractRawConfigArray(raw)
    // An empty list clears an existing live configuration, but cannot establish one.
    if (options && (options.length || slot.config)) slot.config = extractConfigOptionsState(options)
  }

  private recordSlotContextOccupancy(slot: AcpSessionSlot, occupancy: AcpContextOccupancy): void {
    slot.contextOccupancy = occupancy
    try {
      slot.onContextOccupancyUpdate?.(occupancy)
    } catch {
      // Isolate occupancy observer errors from transport loop.
    }
  }

  private applySlotUpdate(slot: AcpSessionSlot, update: SessionUpdate): void {
    if (update.kind === 'config_option_update') {
      this.applyConfigOptionsUpdate(slot, configOptionsOf(update))
    } else if (update.kind === 'current_mode_update') {
      const id = update.update['currentModeId']
      if (typeof id === 'string' && id.trim() !== '') slot.currentModeId = id.trim()
    } else if (isUsageUpdate(update)) {
      const occupancy = parseAcpContextOccupancy(update.update)
      if (occupancy !== undefined) this.recordSlotContextOccupancy(slot, occupancy)
    }
  }

  private installIdleSlotHandlers(slot: AcpSessionSlot): void {
    slot.transport.setHandlers({
      onNotification: (method, params) => {
        const update = extractSessionUpdateEnvelope(method, params, slot.acpSessionId)
        if (update) this.applySlotUpdate(slot, update)
      },
      onClose: () => this.retireClosedSlot(slot),
    })
  }

  private retireClosedSlot(slot: AcpSessionSlot): void {
    if (this.slots.get(slot.conversationId) !== slot) return
    this.destroySlot(slot, { notifyWaiters: false })
    this.publishStatus()
    this.notifyCapacityWaiters(slot.agentId)
  }

  destroySlot(slot: AcpSessionSlot, opts?: { notifyWaiters?: boolean }): void {
    const current = this.slots.get(slot.conversationId) === slot
    if (current) this.slots.delete(slot.conversationId)
    slot.resources.dispose()
    if (current) this.onSlotClosed?.(slot)
    if (opts?.notifyWaiters !== false) this.notifyCapacityWaiters(slot.agentId)
  }

  publishStatus(): void {
    try {
      this.statusDoc.set({ byAgent: Object.fromEntries(this.getAgents().map(agent => [agent.id, this.counts(agent.id)])) })
    } catch {
      // Ignore doc updates during plugin teardown.
    }
  }
}

function normalizePathForPrefixMatch(raw: string): string {
  const replaced = raw.trim().replace(/\\/g, '/')
  return replaced === '' || replaced === '/' ? replaced : replaced.replace(/\/+$/, '')
}

interface SessionUpdate {
  obj: Record<string, unknown>
  update: Record<string, unknown>
  kind: string
}

function extractSessionUpdateEnvelope(
  method: string,
  params: unknown,
  expectedSessionId?: string,
): SessionUpdate | undefined {
  if (method !== 'session/update' || !isJsonObject(params)) return undefined
  if (
    expectedSessionId !== undefined &&
    typeof params['sessionId'] === 'string' &&
    params['sessionId'] !== '' &&
    params['sessionId'] !== expectedSessionId
  ) {
    return undefined
  }
  const update = isJsonObject(params['update']) ? params['update'] : params
  const kind = typeof update['sessionUpdate'] === 'string' ? update['sessionUpdate'] : typeof update['type'] === 'string' ? update['type'] : ''
  return { obj: params, update, kind }
}

function configOptionsOf(env: SessionUpdate | undefined): unknown[] | undefined {
  if (env?.kind !== 'config_option_update') return undefined
  return extractRawConfigArray(env.update) ?? extractRawConfigArray(env.obj)
}

function isUsageUpdate(env: SessionUpdate | undefined): env is SessionUpdate & { kind: 'usage_update' | 'usage' } {
  return env?.kind === 'usage_update' || env?.kind === 'usage'
}

function extractUsageUpdateSize(method: string, params: unknown): number | undefined {
  const env = extractSessionUpdateEnvelope(method, params)
  if (!isUsageUpdate(env)) return undefined
  const { update } = env
  const parsed = parseAcpContextOccupancy(update)
  if (parsed?.size !== undefined) return parsed.size
  const rawSize = update['size'] ?? (isJsonObject(update['usage']) ? update['usage']['size'] : undefined)
  return typeof rawSize === 'number' && Number.isSafeInteger(rawSize) && rawSize > 0 ? rawSize : undefined
}

function applyProbedContextWindow(
  models: readonly AcpModelOption[],
  currentModelId: string | undefined,
  probedContextSize: number | undefined,
): AcpModelOption[] {
  if (!probedContextSize || probedContextSize <= 0 || models.length === 0) return [...models]
  const matches = (m: AcpModelOption, id: string) => m.id === id || Object.values(m.effortModelIds ?? {}).includes(id)
  const target = currentModelId !== undefined ? models.find((m) => matches(m, currentModelId)) : models.length === 1 ? models[0] : undefined
  if (!target) return [...models]
  return models.map((m) => (m.id === target.id && m.contextWindow === undefined ? { ...m, contextWindow: probedContextSize } : m))
}

function extractAcpToolName(update: Record<string, unknown>): string | undefined {
  const meta = isJsonObject(update['_meta']) ? update['_meta'] : undefined
  const claudeMeta = meta && isJsonObject(meta['claudeCode']) ? meta['claudeCode'] : undefined
  for (const val of [update['toolName'], update['name'], meta?.['toolName'], claudeMeta?.['toolName']]) {
    if (typeof val === 'string' && val.trim() !== '') return val.trim()
  }
  return undefined
}

function promptResponseText(result: Record<string, unknown>): string {
  if (typeof result.text === 'string') return result.text
  if (!Array.isArray(result.content)) return ''
  let text = ''
  for (const block of result.content) {
    if (isJsonObject(block) && block.type === 'text' && typeof block.text === 'string') text += block.text
  }
  return text
}

function extractChunkText(update: Record<string, unknown>): string {
  const content = update['content']
  if (typeof content === 'string') return content
  if (isJsonObject(content) && content['type'] === 'text' && typeof content['text'] === 'string') return content['text']
  return typeof update['text'] === 'string' ? update['text'] : ''
}

function isMethodNotFoundError(err: unknown): boolean {
  return err instanceof HelmxError && err.code === 'acp_rpc_error' && (err.details as { rpcCode?: unknown } | undefined)?.rpcCode === -32601
}

function isAuthRequiredRpcError(err: unknown): boolean {
  if (!(err instanceof HelmxError) || err.code !== 'acp_rpc_error') return false
  const rpcCode = (err.details as { rpcCode?: unknown } | undefined)?.rpcCode
  return rpcCode === -32000 || rpcCode === -32001 || /\bauth(?:entication|orization)?\s+required\b/i.test(err.message)
}
