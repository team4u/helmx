/**
 * ACP process pool, conversation slot lifecycle manager, cold/warm resume, cancellable FIFO capacity
 * waiter queue, conversation MCP wiring, `probe`, and secret redaction management for `builtin:acp`.
 */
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
import { handleAcpInboundRequest } from './ask-bridge.js'
import {
  ACP_CANCEL_DRAIN_MS,
  ACP_IDLE_SWEEP_INTERVAL_MS,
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
import type { AcpMcpStatus } from './session-doc-types.js'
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
  type AcpSessionModeOption,
  type ParsedInitializeInfo,
  type ParsedSessionCatalog,
  type PreparedLaunchSpec,
} from './dialects.js'
import { AcpJsonRpcTransport } from './protocol.js'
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

export interface AcpSessionSlot {
  executionId: string
  agentId: string
  conversationId?: number
  parentConversationId: number
  nodeId: string
  cwd: string
  acpSessionId: string
  transport: AcpJsonRpcTransport
  initInfo: ParsedInitializeInfo
  hasLiveConfigOptions?: boolean
  modelConfigOptionId?: string
  modelOptionValues?: string[]
  thinkingConfigOptionId?: string
  currentThinkingValues?: string[]
  currentModelId?: string
  currentThinkingValue?: string
  availableModes?: AcpSessionModeOption[]
  defaultModeId?: string
  currentModeId?: string
  logFilePath?: string
  cleanupLogFile?: () => void
  status: 'running' | 'awaiting_ask' | 'idle'
  lastActiveAt: number
  dedicated: boolean
  activeTurnAbort?: AbortController
  tokenHandle?: ScopedProcessTokenHandle
  allowActionsKey?: string
  hadExtraMcpActions?: boolean
  mcpStatus?: AcpMcpStatus
  contextOccupancy?: AcpContextOccupancy
  onContextOccupancyUpdate?: (occupancy: AcpContextOccupancy) => void
}

export interface AcpFreshSlotOptions {
  agent: AcpAgentConfig
  executionId: string
  conversationId?: number
  parentConversationId: number
  nodeId: string
  cwd: string
  modelOption: AcpModelOption
  thinkingLevel?: string
  isSyntheticDefault?: boolean
  dedicated: boolean
  mcpServers: AcpMcpServerHttpSpec[]
  requireMcpHttp?: boolean
  hubUrlMissing?: boolean
  nestedFromParentConversationId?: number
  tokenHandle?: ScopedProcessTokenHandle
  allowActionsKey?: string
  hadExtraMcpActions?: boolean
  enableFormElicitation?: boolean
  onContextOccupancyUpdate?: (occupancy: AcpContextOccupancy) => void
  signal?: AbortSignal
}

export interface AcpColdResumeOptions extends AcpFreshSlotOptions {
  acpSessionId: string
  expectedMcpConnected: boolean
}

export interface AcpTurnRunOptions {
  slot: AcpSessionSlot
  agent: AcpAgentConfig
  promptBlocks: Array<Record<string, unknown>>
  parentConversationId: number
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
  thoughtSummary?: string
  rawToolCalls: AcpRawToolCallState[]
  usage?: AcpUsage
  stopReason?: string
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

interface AcpCapacityWaiter {
  readonly signal?: AbortSignal
  settle: (error?: Error) => void
}

const PROBE_PASSTHROUGH_CODES = new Set([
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

  private readonly slots = new Map<string, AcpSessionSlot>()
  private readonly inFlightExecutions = new Set<string>()
  private readonly openingByAgent = new Map<string, number>()
  private readonly capacityWaiters = new Map<string, Set<AcpCapacityWaiter>>()
  private readonly redactions = new Map<string, () => void>()
  private idleTimer: ReturnType<typeof setInterval> | undefined
  private stopped = false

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
    this.stopped = false
    await this.syncAllSecretRedactions()
    this.publishStatus()
    this.idleTimer = setInterval(() => this.evictExpiredIdleSlots(), this.idleSweepIntervalMs)
    this.idleTimer.unref?.()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.idleTimer !== undefined) {
      clearInterval(this.idleTimer)
      this.idleTimer = undefined
    }
    for (const [agentId, queue] of this.capacityWaiters) {
      const error = new HelmxError('aborted', 'ACP process pool stopped', 499, { agentId })
      for (const waiter of queue) waiter.settle(error)
    }
    for (const slot of [...this.slots.values()]) this.destroySlot(slot, { notifyWaiters: false })
    this.releaseAllRedactions()
    this.publishStatus()
  }

  trackInFlight(key: string): () => void {
    this.inFlightExecutions.add(key)
    return () => {
      this.inFlightExecutions.delete(key)
    }
  }

  liveTasks(): string[] {
    const active = new Set<string>()
    for (const slot of this.slots.values()) {
      if (isSlotActive(slot)) active.add(`acp:${slot.executionId}`)
    }
    for (const execId of this.inFlightExecutions) active.add(`acp:${execId}`)
    return [...active]
  }

  nodeBusyReason(nodeId: string): string | undefined {
    for (const slot of this.slots.values()) {
      if (slot.nodeId === nodeId && isSlotActive(slot)) {
        return `ACP execution ${slot.executionId} is active on node ${nodeId}`
      }
    }
    return undefined
  }

  countsForAgent(agentId: string): AcpAgentStatusCounts {
    let active = this.openingByAgent.get(agentId) ?? 0
    let idle = 0
    for (const slot of this.slots.values()) {
      if (slot.agentId !== agentId) continue
      if (isSlotActive(slot)) active += 1
      else idle += 1
    }
    return { active, idle }
  }

  totalCounts(): { activeExecutions: number; warmIdleProcesses: number } {
    let activeExecutions = 0
    for (const n of this.openingByAgent.values()) activeExecutions += n
    let warmIdleProcesses = 0
    for (const slot of this.slots.values()) {
      if (isSlotActive(slot)) activeExecutions += 1
      else warmIdleProcesses += 1
    }
    return { activeExecutions, warmIdleProcesses }
  }

  hasActiveExecutionsForAgent(agentId: string): boolean {
    return this.countsForAgent(agentId).active > 0 || this.capacityWaiters.has(agentId)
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

  async syncAllSecretRedactions(): Promise<void> {
    for (const agent of this.getAgents()) {
      for (const varName of agent.secretEnvKeys) {
        const key = secretEnvKey(agent.id, varName)
        const val = await this.ctx.host.secrets.get(key)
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

  park(filter?: { agentId?: string; nodeId?: string }): { parkedProcesses: number; busySkipped: number } {
    let parkedProcesses = 0
    let busySkipped = 0
    for (const slot of [...this.slots.values()]) {
      if (filter?.agentId !== undefined && slot.agentId !== filter.agentId) continue
      if (filter?.nodeId !== undefined && slot.nodeId !== filter.nodeId) continue
      if (slot.status === 'idle') {
        this.destroySlot(slot)
        parkedProcesses += 1
      } else {
        busySkipped += 1
      }
    }
    this.publishStatus()
    return { parkedProcesses, busySkipped }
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
    const closed: AcpSessionSlot[] = []
    for (const slot of [...this.slots.values()]) {
      if (slot.status !== 'idle' || slot.nodeId !== nodeId) continue
      const matchesConv = conversationId !== undefined && slot.conversationId === conversationId
      const normSlotCwd = normalizePathForPrefixMatch(slot.cwd)
      const matchesPath = normSlotCwd !== '' && (normSlotCwd === normTarget || normSlotCwd.startsWith(`${normTarget}/`))
      if (!matchesConv && !matchesPath) continue
      this.destroySlot(slot)
      closed.push(slot)
    }
    if (closed.length > 0) {
      this.publishStatus()
      await Promise.allSettled(closed.map((slot) => slot.transport.waitForExit(2_000)))
    }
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
    for (const slot of [...this.slots.values()]) {
      if (slot.parentConversationId === conversationId || slot.conversationId === conversationId) this.destroySlot(slot)
    }
    this.publishStatus()
  }

  getSlot(executionId: string): AcpSessionSlot | undefined {
    return this.slots.get(executionId)
  }

  getConversationSlot(conversationId: number): AcpSessionSlot | undefined {
    return this.slots.get(conversationSlotExecutionId(conversationId))
  }

  claimWarmSlot(slot: AcpSessionSlot): void {
    slot.status = 'running'
    slot.lastActiveAt = Date.now()
    this.publishStatus()
  }

  markSlotIdle(slot: AcpSessionSlot): void {
    if (this.slots.get(slot.executionId) !== slot || slot.transport.isClosed) return
    this.setSlotIdle(slot)
    this.notifyCapacityWaiters(slot.agentId)
  }

  private setSlotIdle(slot: AcpSessionSlot): void {
    slot.status = 'idle'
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

  nonEvictableCountForAgent(agentId: string): number {
    let busy = this.openingByAgent.get(agentId) ?? 0
    for (const slot of this.slots.values()) {
      if (slot.agentId === agentId && (slot.status !== 'idle' || slot.dedicated)) busy += 1
    }
    return busy
  }

  assertNestedSpawnCapacity(agent: AcpAgentConfig, parentConversationId: number): void {
    if (!this.hasActiveSlotInAncestorChain(parentConversationId, agent.id)) return
    const busyCount = this.nonEvictableCountForAgent(agent.id)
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

  async probe(input: AcpProbeInput, signal?: AbortSignal): Promise<AcpProbeResult> {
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

    const tempRedactions: Array<() => void> = []
    const secretEnv: Record<string, string> = { ...(existing ? await this.loadAgentSecrets(existing) : {}) }
    if (input.secretEnv) {
      for (const [k, v] of Object.entries(input.secretEnv)) {
        secretEnv[k] = v
        if (v !== '') tempRedactions.push(this.ctx.host.secrets.addRedaction(v))
      }
    }

    const diagnostics: string[] = []
    let transport: AcpJsonRpcTransport | undefined
    let launchCleanup: (() => void) | undefined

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
      launchCleanup = launch.cleanupLogFile

      const probeDeadline = Date.now() + this.probeTimeoutMs
      const probeTransport = await this.openAcpTransport(launch, { nodeId, cwd, timeoutMs: this.probeTimeoutMs, signal })
      transport = probeTransport
      let probedContextSize: number | undefined
      let captureInitialContextSize = true
      probeTransport.setHandlers({
        onNotification: (method, params) => {
          if (!captureInitialContextSize) return
          const size = extractUsageUpdateSize(method, params)
          if (size !== undefined) probedContextSize = size
        },
      })
      const initInfo = await this.initializeTransport(probeTransport, this.probeTimeoutMs, signal)
      if (initInfo.agentVersion) diagnostics.push(`agentVersion=${initInfo.agentVersion}`)

      const sessionRaw = await this.requestSessionOpenWithAuth({
        transport,
        authMethods: initInfo.authMethods,
        timeoutMs: this.probeTimeoutMs,
        signal,
        open: () => probeTransport.request('session/new', { cwd, mcpServers: [] }, { timeoutMs: this.probeTimeoutMs, signal }),
      })
      captureInitialContextSize = false
      const sessionCatalog = parseSessionOpenResult(sessionRaw, initInfo.initModels)
      const refinedModels = await this.probePerModelCapabilities({
        transport: probeTransport,
        catalog: sessionCatalog,
        probeDeadline,
        diagnostics,
        signal,
      })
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
    } finally {
      transport?.close()
      launchCleanup?.()
      for (const release of tempRedactions) release()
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

    if (opts.catalog.currentModelId !== undefined && opts.catalog.configOptionsState !== undefined) {
      const idx = models.findIndex((m) => m.id === opts.catalog.currentModelId)
      if (idx !== -1) {
        const cur = models[idx]!
        if (!isLockedInlineEffortModel(cur) && !hasEffortModelIds(cur) && !explicitSet.has(cur.id)) {
          models[idx] = applyAuthoritative(cur, opts.catalog.configOptionsState)
        }
      }
    }

    const candidateIndices = models.reduce<number[]>((acc, m, i) => {
      if (
        m.id !== opts.catalog.currentModelId &&
        !isLockedInlineEffortModel(m) &&
        !hasEffortModelIds(m) &&
        !explicitSet.has(m.id) &&
        (selectableValues === undefined || selectableValues.includes(m.id))
      ) {
        acc.push(i)
      }
      return acc
    }, [])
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

  async openFreshSlot(opts: AcpFreshSlotOptions): Promise<AcpSessionSlot> {
    return this.openSlot(opts, async ({ transport, initInfo, mcpServers }) => {
      const sessionRaw = await this.requestSessionOpenWithAuth({
        transport,
        authMethods: initInfo.authMethods,
        timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS,
        signal: opts.signal,
        open: () => transport.request('session/new', { cwd: opts.cwd, mcpServers }, { timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS, signal: opts.signal }),
      })
      const catalog = parseSessionOpenResult(sessionRaw, initInfo.initModels)
      if (!catalog.sessionId) {
        throw new HelmxError('acp_protocol_error', `ACP agent '${opts.agent.id}' returned empty sessionId from session/new`, 502)
      }
      return catalog
    })
  }

  async openColdResumedSlot(opts: AcpColdResumeOptions): Promise<AcpSessionSlot> {
    const persistedSessionId = opts.acpSessionId.trim()
    if (!persistedSessionId) {
      opts.tokenHandle?.dispose()
      throw new HelmxError(
        'acp_session_unresumable',
        `ACP execution '${opts.executionId}' has no persisted acpSessionId and cannot be resumed`,
        409,
        { executionId: opts.executionId },
      )
    }
    return this.openSlot(opts, async ({ transport, initInfo, mcpServers }) => {
      // The session context was evaluated against the previous connection before routing.
      if (opts.expectedMcpConnected !== (mcpServers.length > 0)) {
        throw new HelmxError('acp_session_unresumable', 'ACP MCP connection changed since the session opened', 409)
      }
      if (!initInfo.resumable && !initInfo.loadable) {
        throw new HelmxError(
          'acp_session_unresumable',
          `ACP agent '${opts.agent.id}' supports neither session/resume nor session/load; cannot resume '${opts.executionId}'`,
          409,
          { executionId: opts.executionId, agentId: opts.agent.id },
        )
      }
      const sessionRaw = await this.requestSessionOpenWithAuth({
        transport,
        authMethods: initInfo.authMethods,
        timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS,
        signal: opts.signal,
        open: () =>
          this.resumeOrLoadSession(
            transport,
            { executionId: opts.executionId, acpSessionId: persistedSessionId, cwd: opts.cwd },
            initInfo,
            mcpServers,
            opts.signal,
          ),
      })
      const catalog = parseSessionOpenResult(sessionRaw, initInfo.initModels)
      return { ...catalog, sessionId: catalog.sessionId || persistedSessionId }
    })
  }

  async applyModelAndThinking(
    slot: AcpSessionSlot,
    modelOption: AcpModelOption,
    thinkingLevel: string | undefined,
    signal?: AbortSignal,
    isSyntheticDefault = false,
  ): Promise<void> {
    const request = (method: string, params: Record<string, unknown>) =>
      slot.transport.request(method, { sessionId: slot.acpSessionId, ...params }, { timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS, signal })

    const setConfigOption = async (configId: string, value: string): Promise<boolean> =>
      this.applyConfigOptionsUpdate(slot, await request('session/set_config_option', { configId, value }))

    const setModelViaConfigOrLegacy = async (modelId: string, preferSetModel = false): Promise<void> => {
      const useConfigFirst = !preferSetModel && Boolean(slot.modelConfigOptionId)
      const primary = () =>
        useConfigFirst
          ? setConfigOption(slot.modelConfigOptionId!, modelId)
          : request('session/set_model', { modelId }).then((r) => this.applyConfigOptionsUpdate(slot, r))
      const fallback = () =>
        useConfigFirst
          ? request('session/set_model', { modelId }).then((r) => this.applyConfigOptionsUpdate(slot, r))
          : setConfigOption(slot.modelConfigOptionId ?? 'model', modelId)

      let updated: boolean
      try {
        updated = await primary()
      } catch (err) {
        if (!isMethodNotFoundError(err)) throw err
        updated = await fallback()
      }
      if (!updated) slot.currentModelId = modelId
    }

    const applyLiveThoughtLevel = async (requestedEffort: string): Promise<void> => {
      const values = slot.currentThinkingValues
      if (!values?.length) return
      const resolved = closestEffort(requestedEffort, values)
      if (!resolved) return
      const configId = slot.thinkingConfigOptionId ?? modelOption.thinkingOptionId ?? 'thought_level'
      if (!(await setConfigOption(configId, resolved))) slot.currentThinkingValue = resolved
    }

    const trimmedThinking = thinkingLevel?.trim() ?? ''
    const lowerThinking = trimmedThinking.toLowerCase()
    const hasRequestedThinking = trimmedThinking !== '' && lowerThinking !== 'off' && lowerThinking !== 'none'

    if (isSyntheticDefault) {
      if (hasRequestedThinking) {
        if (slot.hasLiveConfigOptions) await applyLiveThoughtLevel(trimmedThinking)
        else await setConfigOption(modelOption.thinkingOptionId ?? slot.thinkingConfigOptionId ?? 'thought_level', trimmedThinking)
      }
      return
    }

    // Path A: aggregated effort-suffixed model family (`modelOption.effortModelIds`).
    const effortMap: Record<string, string> = {}
    for (const [k, v] of Object.entries(modelOption.effortModelIds ?? {})) {
      const key = k.trim().toLowerCase()
      const val = typeof v === 'string' ? v.trim() : ''
      if (key && val) effortMap[key] = val
    }
    const availableEfforts = Object.keys(effortMap).sort((a, b) => {
      const ai = effortOrderIndex(a)
      const bi = effortOrderIndex(b)
      return ai === bi ? 0 : ai === -1 ? 1 : bi === -1 ? -1 : ai - bi
    })
    if (availableEfforts.length > 0) {
      const defaultKey = modelOption.defaultEffort?.trim().toLowerCase()
      const fallbackEffort = defaultKey && effortMap[defaultKey] ? defaultKey : availableEfforts[0]!
      const resolvedEffort = hasRequestedThinking ? (closestEffort(lowerThinking, availableEfforts) ?? fallbackEffort) : fallbackEffort
      const targetModelId = effortMap[resolvedEffort]!
      const liveModels = slot.modelOptionValues
      if (liveModels?.includes(targetModelId)) {
        await setModelViaConfigOrLegacy(targetModelId)
      } else if (liveModels?.includes(modelOption.id)) {
        await setModelViaConfigOrLegacy(modelOption.id)
        await applyLiveThoughtLevel(resolvedEffort)
      } else {
        await setModelViaConfigOrLegacy(targetModelId, Boolean(liveModels?.length) || !slot.modelConfigOptionId)
      }
      return
    }

    // Path B: locked inline-suffixed model ID (ignores conversation `thinkingLevel`).
    const inline = extractInlineModelEffort(modelOption.id)
    if (inline !== undefined) {
      const liveModels = slot.modelOptionValues
      if (liveModels?.includes(modelOption.id)) {
        await setModelViaConfigOrLegacy(modelOption.id)
      } else if (liveModels?.includes(inline.baseId)) {
        await setModelViaConfigOrLegacy(inline.baseId)
        await applyLiveThoughtLevel(inline.effort)
      } else {
        await setModelViaConfigOrLegacy(modelOption.id, true)
      }
      return
    }

    // Path C: bare model without inline suffix or `effortModelIds`.
    await setModelViaConfigOrLegacy(modelOption.id)
    if (!hasRequestedThinking) return
    if (slot.hasLiveConfigOptions) {
      await applyLiveThoughtLevel(trimmedThinking)
    } else if (modelOption.supportedThinkingValues?.length) {
      const resolved = closestEffort(trimmedThinking, modelOption.supportedThinkingValues) ?? trimmedThinking
      await setConfigOption(modelOption.thinkingOptionId ?? slot.thinkingConfigOptionId ?? 'thought_level', resolved)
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
    const turnAbort = new AbortController()
    slot.activeTurnAbort = turnAbort
    slot.status = 'running'
    slot.lastActiveAt = Date.now()
    this.publishStatus()

    let assistantText = ''
    let thoughtText = ''
    const toolCallsById = new Map<string, AcpRawToolCallState>()
    let settledUsage: AcpUsage | undefined
    const { signal, steerCancelSignal } = opts
    let signalCancellation!: () => void
    const cancellation = new Promise<void>((resolve) => { signalCancellation = resolve })
    let cancelKind: 'abort' | 'steer' | undefined
    let promptSettled = false
    let closeError: Error | undefined
    const abortError = () => new HelmxError('aborted', `ACP execution '${slot.executionId}' aborted`, 499, { executionId: slot.executionId })
    const requestCancellation = (kind: 'abort' | 'steer'): void => {
      if (kind === 'steer' && (cancelKind || promptSettled)) return
      const first = cancelKind === undefined
      cancelKind = kind
      if (first) signalCancellation()
    }
    const abort = () => requestCancellation('abort')
    const cancelForSteer = () => requestCancellation('steer')
    signal?.addEventListener('abort', abort, { once: true })
    steerCancelSignal?.addEventListener('abort', cancelForSteer, { once: true })
    turnAbort.signal.addEventListener('abort', abort, { once: true })

    slot.transport.setHandlers({
      onNotification: (method, params) => {
        const env = extractSessionUpdateEnvelope(method, params, slot.acpSessionId)
        if (!env) return
        const meta = isJsonObject(env.obj['_meta']) ? env.obj['_meta'] : undefined
        if (meta?.['isReplay'] === true) return
        const { update, kind } = env

        if (kind === 'agent_message_chunk' || kind === 'message_chunk') {
          const text = extractChunkText(update)
          if (text !== '' && !isAcpRetryNoiseChunk(text)) {
            assistantText += text
            slot.lastActiveAt = Date.now()
            opts.onTextDelta?.(text)
          }
        } else if (kind === 'agent_thought_chunk' || kind === 'thought_chunk') {
          const text = extractChunkText(update)
          if (text !== '') {
            thoughtText += text
            slot.lastActiveAt = Date.now()
            opts.onThinkingDelta?.(text)
          }
        } else if (kind === 'tool_call' || kind === 'tool_call_update') {
          const toolCallId =
            typeof update['toolCallId'] === 'string'
              ? update['toolCallId']
              : typeof update['id'] === 'string'
                ? update['id']
                : `tc_${toolCallsById.size + 1}`
          const prev = toolCallsById.get(toolCallId)
          const now = Date.now()
          const rawInput = update['rawInput'] !== undefined ? update['rawInput'] : update['input']
          const rawOutput = update['rawOutput'] !== undefined ? update['rawOutput'] : update['output']
          toolCallsById.set(toolCallId, {
            toolCallId,
            title: typeof update['title'] === 'string' ? update['title'] : prev?.title,
            kind: typeof update['kind'] === 'string' ? update['kind'] : prev?.kind,
            toolName: extractAcpToolName(update) ?? prev?.toolName,
            status: typeof update['status'] === 'string' ? update['status'] : prev?.status ?? 'running',
            startedAt: prev?.startedAt ?? now,
            updatedAt: now,
            inputPreview: truncatePreview(rawInput) ?? prev?.inputPreview,
            outputPreview: truncatePreview(rawOutput ?? update['content']) ?? prev?.outputPreview,
            rawInput: rawInput !== undefined ? rawInput : prev?.rawInput,
            rawOutput: rawOutput !== undefined ? rawOutput : prev?.rawOutput,
            content: update['content'] !== undefined ? update['content'] : prev?.content,
            locations: update['locations'] !== undefined ? update['locations'] : prev?.locations,
          })
          slot.lastActiveAt = now
          opts.onToolCallUpdate?.([...toolCallsById.values()])
        } else {
          if (kind !== '') slot.lastActiveAt = Date.now()
          this.applySlotUpdate(slot, env)
          if (isUsageUpdate(env)) {
            const parsed = settleAcpUsage(update['usage'] ?? update)
            if (parsed) {
              settledUsage = parsed
              opts.onUsageUpdate?.(parsed)
            }
          }
        }
      },
      onRequest: (method, params) => {
        slot.lastActiveAt = Date.now()
        return handleAcpInboundRequest(method, params, {
          host: this.ctx.host,
          agentId: agent.id,
          parentConversationId: opts.parentConversationId,
          approvalMode: agent.approvalMode,
          ...(opts.isReadOnly !== undefined ? { isReadOnly: opts.isReadOnly } : {}),
          onEnterAsk: (permissionReq) => {
            if (permissionReq?.toolCallId && !permissionReq.toolCallId.startsWith('interaction_')) {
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
          onRecordAutoApproval: (req, optionId) => {
            const tcId = req.toolCallId || `perm_${toolCallsById.size + 1}`
            const existing = toolCallsById.get(tcId)
            const now = Date.now()
            toolCallsById.set(tcId, {
              ...existing,
              toolCallId: tcId,
              title: existing?.title ?? req.title,
              kind: existing?.kind ?? 'permission',
              status: existing?.status ?? `approved:${optionId}`,
              startedAt: existing?.startedAt ?? now,
              updatedAt: now,
            })
            opts.onToolCallUpdate?.([...toolCallsById.values()])
          },
        })
      },
      onClose: (error) => {
        this.retireClosedSlot(slot)
        // The response frame can precede a fatal frame in the same read.
        if (!cancelKind && !promptSettled) closeError = error ?? new HelmxError('acp_transport_closed', 'ACP process closed during turn', 502)
      },
    })

    try {
      if (signal?.aborted) throw abortError()
      const slotIsLive = () => !slot.transport.isClosed && this.slots.get(slot.executionId) === slot
      if (steerCancelSignal?.aborted) {
        cancelForSteer()
        if (slotIsLive()) this.setSlotIdle(slot)
        else this.publishStatus()
        return { text: '', rawToolCalls: [], stopReason: 'cancelled', cancelledForSteer: true, slotSurvived: slotIsLive() }
      }

      const prompt = slot.transport.request('session/prompt', { sessionId: slot.acpSessionId, prompt: opts.promptBlocks }).then(
        (response) => { promptSettled = true; return { response, ok: true as const } },
        (error: unknown) => { promptSettled = true; return { error, ok: false as const } },
      )
      opts.onPromptDispatched?.()
      let outcome = await Promise.race([prompt, cancellation])
      if (closeError) throw closeError
      let slotSurvived: boolean | undefined
      if (cancelKind) {
        slot.transport.notify('session/cancel', { sessionId: slot.acpSessionId })
        if (outcome === undefined) {
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            outcome = await Promise.race([prompt, new Promise<void>((resolve) => {
              timer = setTimeout(resolve, this.cancelDrainMs)
              timer.unref?.()
            })])
          } finally {
            clearTimeout(timer)
          }
        }
        if (cancelKind === 'abort') throw abortError()
        slotSurvived = outcome !== undefined && slotIsLive()
        if (!slotSurvived) this.destroySlot(slot)
      } else if (outcome && !outcome.ok) {
        throw outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error))
      }
      const resp = outcome?.ok ? outcome.response : undefined
      const respObj = isJsonObject(resp) ? resp : {}
      const respUsage =
        settleAcpUsage(respObj['usage']) ?? (isJsonObject(respObj['_meta']) ? settleAcpUsage(respObj['_meta']['usage']) : undefined)
      if (respUsage) settledUsage = respUsage

      if (assistantText === '') {
        if (typeof respObj['text'] === 'string') {
          assistantText = respObj['text']
        } else if (Array.isArray(respObj['content'])) {
          for (const block of respObj['content']) {
            if (isJsonObject(block) && block['type'] === 'text' && typeof block['text'] === 'string') assistantText += block['text']
          }
        }
      }

      const baseResult: AcpTurnRunResult = {
        text: assistantText,
        ...(thoughtText !== '' ? { thoughtSummary: thoughtText } : {}),
        rawToolCalls: [...toolCallsById.values()],
        ...(settledUsage !== undefined ? { usage: settledUsage } : {}),
      }

      if (cancelKind === 'steer') {
        if (slotSurvived) this.setSlotIdle(slot)
        else this.publishStatus()
        return {
          ...baseResult,
          stopReason: typeof respObj['stopReason'] === 'string' ? respObj['stopReason'] : 'cancelled',
          cancelledForSteer: true,
          slotSurvived,
        }
      }

      const softErr = classifyAcpSoftError(assistantText, settledUsage, slot.logFilePath, (t) => this.ctx.host.redact(t))
      if (softErr) {
        throw new HelmxError(softErr.errorCode, softErr.message, softErr.errorCode === 'acp_auth_required' ? 401 : 502, {
          executionId: slot.executionId,
          agentId: agent.id,
          ...(softErr.sessionInvalidated ? { sessionInvalidated: true } : {}),
        })
      }

      this.setSlotIdle(slot)
      return {
        ...baseResult,
        ...(typeof respObj['stopReason'] === 'string' ? { stopReason: respObj['stopReason'] } : {}),
      }
    } catch (err) {
      const isAbortErr = cancelKind === 'abort' || (err instanceof HelmxError && err.code === 'aborted')
      if (!slot.transport.isClosed && !isAbortErr && !isAcpSessionInvalidatedError(err)) {
        this.setSlotIdle(slot)
      } else {
        this.destroySlot(slot)
        this.publishStatus()
      }
      throw err
    } finally {
      slot.activeTurnAbort = undefined
      signal?.removeEventListener('abort', abort)
      steerCancelSignal?.removeEventListener('abort', cancelForSteer)
      turnAbort.signal.removeEventListener('abort', abort)
      if (!slot.transport.isClosed) {
        this.installIdleSlotHandlers(slot)
        if (!isSlotActive(slot) && cancelKind !== 'steer') this.notifyCapacityWaiters(slot.agentId)
      }
    }
  }

  abortSlot(executionId: string): void {
    this.slots.get(executionId)?.activeTurnAbort?.abort()
  }

  // -------------------------------------------------------------------------
  // Internal Helpers
  // -------------------------------------------------------------------------

  private async requestSessionOpenWithAuth<T>(opts: {
    transport: AcpJsonRpcTransport
    authMethods: ReadonlyArray<{ id: string; name?: string }>
    timeoutMs: number
    signal?: AbortSignal
    open: () => Promise<T>
  }): Promise<T> {
    try {
      return await opts.open()
    } catch (err) {
      if (opts.authMethods.length > 0 && isAuthRequiredRpcError(err)) {
        await this.authenticateTransport(opts.transport, opts.authMethods, opts.timeoutMs, opts.signal)
        return opts.open()
      }
      throw err
    }
  }

  private async authenticateTransport(
    transport: AcpJsonRpcTransport,
    authMethods: ReadonlyArray<{ id: string; name?: string }>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    let lastErr: unknown
    for (const method of orderAuthMethodsForHeadless(authMethods)) {
      try {
        await transport.request('authenticate', { methodId: method.id }, { timeoutMs, signal })
        return
      } catch (err) {
        lastErr = err
      }
    }
    throw new HelmxError('acp_auth_failed', `ACP authentication failed: ${this.ctx.host.redact(errorMessageOf(lastErr))}`, 502)
  }

  private async openSlot(
    params: AcpFreshSlotOptions,
    openSession: (ctx: { transport: AcpJsonRpcTransport; initInfo: ParsedInitializeInfo; mcpServers: AcpMcpServerHttpSpec[] }) => Promise<ParsedSessionCatalog>,
  ): Promise<AcpSessionSlot> {
    let openingReserved = false
    const releaseOpening = (notifyWaiters: boolean): void => {
      if (!openingReserved) return
      openingReserved = false
      const next = (this.openingByAgent.get(params.agent.id) ?? 1) - 1
      if (next <= 0) this.openingByAgent.delete(params.agent.id)
      else this.openingByAgent.set(params.agent.id, next)
      if (notifyWaiters) this.notifyCapacityWaiters(params.agent.id)
    }

    let transport: AcpJsonRpcTransport | undefined
    let cleanupLogFile: (() => void) | undefined
    try {
      await this.acquireOpeningCapacity(params.agent, {
        nestedFromParentConversationId: params.nestedFromParentConversationId,
        signal: params.signal,
      })
      openingReserved = true
      if (params.signal?.aborted) {
        throw new HelmxError('aborted', `ACP slot open aborted for agent '${params.agent.id}'`, 499, { agentId: params.agent.id })
      }

      const launch = prepareAcpLaunch({
        command: params.agent.command,
        args: params.agent.args,
        env: params.agent.env,
        secretEnv: await this.loadAgentSecrets(params.agent),
        nodeId: params.nodeId,
        dataDir: this.ctx.dataDir,
        logKey: params.executionId,
      })
      cleanupLogFile = launch.cleanupLogFile
      transport = await this.openAcpTransport(launch, {
        nodeId: params.nodeId,
        cwd: params.cwd,
        timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS,
        signal: params.signal,
      })

      let openOccupancy: AcpContextOccupancy | undefined
      let openConfigOptionsRaw: unknown[] | undefined
      transport.setHandlers({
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

      const initInfo = await this.initializeTransport(transport, ACP_PIPE_OPEN_TIMEOUT_MS, params.signal, {
        enableFormElicitation: params.enableFormElicitation === true,
      })
      if (params.requireMcpHttp && !initInfo.supportsMcpHttp) {
        throw new HelmxError(
          'acp_mcp_http_unsupported',
          `ACP agent '${params.agent.id}' does not advertise agentCapabilities.mcpCapabilities.http = true`,
          400,
          { agentId: params.agent.id },
        )
      }

      const useMcp = params.mcpServers.length > 0 && initInfo.supportsMcpHttp
      const tokenHandle = useMcp ? params.tokenHandle : undefined
      if (!useMcp) params.tokenHandle?.dispose()
      const mcpStatus: AcpMcpStatus = !initInfo.supportsMcpHttp ? 'unsupported' : params.hubUrlMissing ? 'hub_url_missing' : useMcp ? 'mounted' : 'unsupported'

      const catalog = await openSession({ transport, initInfo, mcpServers: useMcp ? params.mcpServers : [] })
      const defaultModeId = resolveDefaultSessionModeId(catalog.availableModes, catalog.currentModeId)
      const configState = catalog.hasConfigOptions ? catalog.configOptionsState : undefined

      const slot: AcpSessionSlot = {
        executionId: params.executionId,
        agentId: params.agent.id,
        ...(params.conversationId !== undefined ? { conversationId: params.conversationId } : {}),
        parentConversationId: params.parentConversationId,
        nodeId: params.nodeId,
        cwd: params.cwd,
        acpSessionId: catalog.sessionId,
        transport,
        initInfo,
        ...(catalog.hasConfigOptions ? { hasLiveConfigOptions: true } : {}),
        ...(configState?.modelConfigOptionId ?? catalog.modelConfigOptionId
          ? { modelConfigOptionId: configState?.modelConfigOptionId ?? catalog.modelConfigOptionId }
          : {}),
        ...(configState?.modelOptionValues !== undefined ? { modelOptionValues: configState.modelOptionValues } : {}),
        ...(configState?.thinkingConfigOptionId ?? catalog.thinkingConfigOptionId
          ? { thinkingConfigOptionId: configState?.thinkingConfigOptionId ?? catalog.thinkingConfigOptionId }
          : {}),
        ...(configState?.thinkingValues !== undefined ? { currentThinkingValues: configState.thinkingValues } : {}),
        ...(configState?.currentModelId ?? catalog.currentModelId
          ? { currentModelId: configState?.currentModelId ?? catalog.currentModelId }
          : {}),
        ...(configState?.currentThinkingValue !== undefined ? { currentThinkingValue: configState.currentThinkingValue } : {}),
        ...(catalog.availableModes !== undefined ? { availableModes: catalog.availableModes } : {}),
        ...(defaultModeId !== undefined ? { defaultModeId } : {}),
        ...(catalog.currentModeId !== undefined ? { currentModeId: catalog.currentModeId } : {}),
        ...(launch.logFilePath ? { logFilePath: launch.logFilePath } : {}),
        ...(cleanupLogFile ? { cleanupLogFile } : {}),
        status: 'running',
        lastActiveAt: Date.now(),
        dedicated: params.dedicated,
        ...(tokenHandle !== undefined ? { tokenHandle } : {}),
        ...(params.allowActionsKey !== undefined ? { allowActionsKey: params.allowActionsKey } : {}),
        ...(params.hadExtraMcpActions === true ? { hadExtraMcpActions: true } : {}),
        mcpStatus,
        ...(openOccupancy !== undefined ? { contextOccupancy: openOccupancy } : {}),
        ...(params.onContextOccupancyUpdate !== undefined ? { onContextOccupancyUpdate: params.onContextOccupancyUpdate } : {}),
      }
      if (!slot.hasLiveConfigOptions && openConfigOptionsRaw !== undefined) {
        this.applyConfigOptionsUpdate(slot, openConfigOptionsRaw)
      }
      this.installIdleSlotHandlers(slot)

      await this.applyModelAndThinking(slot, params.modelOption, params.thinkingLevel, params.signal, params.isSyntheticDefault === true)
      this.slots.set(params.executionId, slot)
      releaseOpening(false)
      this.publishStatus()
      return slot
    } catch (err) {
      releaseOpening(true)
      params.tokenHandle?.dispose()
      transport?.close()
      cleanupLogFile?.()
      throw err
    }
  }

  private async openAcpTransport(
    launch: PreparedLaunchSpec,
    opts: { nodeId: string; cwd: string; timeoutMs: number; signal?: AbortSignal },
  ): Promise<AcpJsonRpcTransport> {
    const pipe = await this.ctx.host.openPipeProcess(
      opts.nodeId,
      { command: launch.command, args: launch.args, cwd: opts.cwd, env: launch.env, detachable: true, timeoutMs: opts.timeoutMs },
      opts.signal,
    )
    return new AcpJsonRpcTransport({ pipe, redact: (text) => this.ctx.host.redact(text) })
  }

  private async initializeTransport(
    transport: AcpJsonRpcTransport,
    timeoutMs: number,
    signal?: AbortSignal,
    opts?: { enableFormElicitation?: boolean },
  ): Promise<ParsedInitializeInfo> {
    return parseInitializeResult(await transport.request('initialize', buildInitializeParams(opts), { timeoutMs, signal }))
  }

  private async resumeOrLoadSession(
    transport: AcpJsonRpcTransport,
    target: { executionId: string; acpSessionId: string; cwd: string },
    initInfo: ParsedInitializeInfo,
    mcpServers: AcpMcpServerHttpSpec[],
    signal?: AbortSignal,
  ): Promise<unknown> {
    const session = { sessionId: target.acpSessionId, cwd: target.cwd, mcpServers }
    const requestOpts = { timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS, signal }
    let lastError: unknown
    for (const [enabled, method] of [
      [initInfo.resumable, 'session/resume'],
      [initInfo.loadable, 'session/load'],
    ] as const) {
      if (!enabled) continue
      try {
        return await transport.request(method, session, requestOpts)
      } catch (err) {
        if (isAuthRequiredRpcError(err)) throw err
        lastError = err
      }
    }
    throw new HelmxError(
      'acp_session_unresumable',
      `Failed to resume ACP session '${target.acpSessionId}' for execution '${target.executionId}': ${this.ctx.host.redact(errorMessageOf(lastError))}`,
      409,
      { executionId: target.executionId, acpSessionId: target.acpSessionId },
    )
  }

  private tryReserveOpeningCapacity(agentId: string): boolean {
    const agent = this.getAgent(agentId)
    if (!agent) return false
    const agentSlots = [...this.slots.values()].filter((s) => s.agentId === agentId)
    const openingCount = this.openingByAgent.get(agentId) ?? 0
    const totalCount = agentSlots.length + openingCount
    if (totalCount < agent.maxConcurrentSessions) {
      this.openingByAgent.set(agentId, openingCount + 1)
      return true
    }
    const idleCandidates = agentSlots
      .filter((s) => s.status === 'idle' && !s.dedicated)
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt)
    const needed = totalCount - agent.maxConcurrentSessions + 1
    if (idleCandidates.length < needed) return false
    for (let i = 0; i < needed; i += 1) this.destroySlot(idleCandidates[i]!, { notifyWaiters: false })
    this.openingByAgent.set(agentId, openingCount + 1)
    this.publishStatus()
    return true
  }

  private slotWaitAborted(agentId: string): HelmxError {
    return new HelmxError('aborted', `ACP slot wait aborted for agent '${agentId}'`, 499, { agentId })
  }

  private notifyCapacityWaiters(agentId: string): void {
    const queue = this.capacityWaiters.get(agentId)
    if (this.stopped || !queue) return
    const agent = this.getAgent(agentId)
    if (!agent?.enabled) {
      const error = agent
        ? new HelmxError('acp_agent_disabled', `ACP agent '${agentId}' is disabled`, 409, { agentId })
        : new HelmxError('acp_agent_not_found', `ACP agent '${agentId}' is no longer configured`, 404, { agentId })
      for (const waiter of queue) waiter.settle(error)
      return
    }
    for (const waiter of queue) {
      if (waiter.signal?.aborted) waiter.settle(this.slotWaitAborted(agentId))
      else if (this.tryReserveOpeningCapacity(agentId)) waiter.settle()
      else break
    }
  }

  private async acquireOpeningCapacity(
    agent: AcpAgentConfig,
    { nestedFromParentConversationId, signal }: { nestedFromParentConversationId?: number; signal?: AbortSignal },
  ): Promise<void> {
    const agentId = agent.id
    if (this.stopped) throw new HelmxError('aborted', 'ACP process pool stopped', 499, { agentId })
    if (signal?.aborted) throw this.slotWaitAborted(agentId)
    const existing = this.capacityWaiters.get(agentId)
    if (!existing && this.tryReserveOpeningCapacity(agentId)) return
    if (nestedFromParentConversationId !== undefined) this.assertNestedSpawnCapacity(agent, nestedFromParentConversationId)

    await new Promise<void>((resolve, reject) => {
      const queue = existing ?? new Set<AcpCapacityWaiter>()
      const onAbort = () => {
        waiter.settle(this.slotWaitAborted(agentId))
        this.notifyCapacityWaiters(agentId)
      }
      const waiter: AcpCapacityWaiter = {
        signal,
        settle: (error) => {
          if (!queue.delete(waiter)) return
          if (!queue.size) this.capacityWaiters.delete(agentId)
          signal?.removeEventListener('abort', onAbort)
          if (error) reject(error)
          else resolve()
        },
      }
      queue.add(waiter)
      this.capacityWaiters.set(agentId, queue)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
    })
  }

  private evictExpiredIdleSlots(): void {
    if (this.stopped) return
    const now = Date.now()
    let changed = false
    for (const slot of [...this.slots.values()]) {
      if (slot.status !== 'idle') continue
      const timeoutMs = (this.getAgent(slot.agentId)?.idleTimeoutSec ?? 600) * 1000
      if (now - slot.lastActiveAt >= timeoutMs) {
        this.destroySlot(slot)
        changed = true
      }
    }
    if (changed) this.publishStatus()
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
      allowActions = await synthesizeExternalProfileAllowActions(this.ctx, {
        profile,
        conversationId: input.conversationId,
        isTopLevel: input.isTopLevel,
        // Decouple transient read-only guards from static mcpAllowKey; /api/mcp enforces guards live.
        applyConversationGuards: false,
      })
    } catch (err) {
      if (err instanceof HelmxError && err.code === 'unsupported' && err.status === 501) return emptyPlan
      throw err
    }
    const hubUrl = resolveOptionalHubUrlForNode(this.ctx, input.nodeId)
    const scope = input.isTopLevel ? 'top' : 'child'
    if (hubUrl === undefined) {
      return { allowActions, allowActionsKey: `hub_url_missing\0${scope}\0${allowActions.join('\n')}`, hubUrlMissing: true, hadExtraMcpActions }
    }
    return {
      hubUrl,
      allowActions,
      allowActionsKey: `${hubUrl}\0${scope}\0${allowActions.join('\n')}`,
      hubUrlMissing: false,
      hadExtraMcpActions,
    }
  }

  mintConversationMcpSpec(
    conversationId: number,
    nodeId: string,
    plan: AcpConversationMcpPlan,
  ): { mcpServers: AcpMcpServerHttpSpec[]; tokenHandle?: ScopedProcessTokenHandle } {
    if (plan.hubUrl === undefined || plan.allowActions.length === 0) return { mcpServers: [] }
    const tokenHandle = this.ctx.host.issueScopedProcessToken({
      nodeId,
      principal: `plugin:builtin:acp:conv:${conversationId}`,
      conversationId,
      allowActions: plan.allowActions,
    })
    return { mcpServers: [buildMcpHttpSpec(plan.hubUrl, tokenHandle.token)], tokenHandle }
  }

  private applyConfigOptionsUpdate(slot: AcpSessionSlot, raw: unknown): boolean {
    const state = extractConfigOptionsState(raw)
    if (state === undefined) return false
    const rawArr = extractRawConfigArray(raw) ?? []
    if (rawArr.length === 0 && !slot.hasLiveConfigOptions) return false
    slot.hasLiveConfigOptions = true
    slot.modelConfigOptionId = state.modelConfigOptionId
    slot.modelOptionValues = state.modelOptionValues
    slot.thinkingConfigOptionId = state.thinkingConfigOptionId
    slot.currentThinkingValues = state.thinkingValues
    slot.currentModelId = state.currentModelId
    slot.currentThinkingValue = state.currentThinkingValue
    return true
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

  private releaseSlotResources(slot: AcpSessionSlot): void {
    slot.tokenHandle?.dispose()
    slot.tokenHandle = undefined
    slot.cleanupLogFile?.()
    slot.cleanupLogFile = undefined
  }

  private retireClosedSlot(slot: AcpSessionSlot): void {
    if (this.slots.get(slot.executionId) !== slot) return
    this.releaseSlot(slot, false)
    this.publishStatus()
    this.notifyCapacityWaiters(slot.agentId)
  }

  destroySlot(slot: AcpSessionSlot, opts?: { notifyWaiters?: boolean }): void {
    this.releaseSlot(slot, true)
    if (opts?.notifyWaiters !== false) this.notifyCapacityWaiters(slot.agentId)
  }

  private releaseSlot(slot: AcpSessionSlot, closeTransport: boolean): void {
    const current = this.slots.get(slot.executionId) === slot
    if (current) this.slots.delete(slot.executionId)
    if (closeTransport) slot.transport.close()
    this.releaseSlotResources(slot)
    if (current) this.onSlotClosed?.(slot)
  }

  publishStatus(): void {
    const byAgent: Record<string, AcpAgentStatusCounts> = {}
    for (const agent of this.getAgents()) byAgent[agent.id] = { active: 0, idle: 0 }
    for (const slot of this.slots.values()) {
      const entry = (byAgent[slot.agentId] ??= { active: 0, idle: 0 })
      if (isSlotActive(slot)) entry.active += 1
      else entry.idle += 1
    }
    try {
      this.statusDoc.set({ byAgent })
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
