/**
 * ACP process pool, execution lifecycle manager, cold/warm resume, conversation/Swarm MCP wiring,
 * `probe`, secret redaction management, and KV reconciliation for `builtin:acp`.
 */
import {
  DEFAULT_NODE_ID,
  HelmxError,
  errorMessageOf,
  isJsonObject,
  type HelmxPluginContext,
  type PluginDocHandle,
  type PluginKvHandle,
  type ScopedProcessTokenHandle,
} from '@helmx/protocol'
import {
  synthesizeExternalProfileAllowActions,
  type SynthesizeExternalAllowActionsOptions,
} from '../external-mcp-allowlist.js'
import {
  getConversationOrUndefined,
  listAllKvEntries,
} from '../shared-helpers.js'
import { handleAcpInboundRequest } from './ask-bridge.js'
import {
  ACP_CANCEL_DRAIN_MS,
  ACP_EXECUTION_MAX_ENTRIES,
  ACP_EXECUTION_TTL_MS,
  ACP_IDLE_SWEEP_INTERVAL_MS,
  ACP_INACTIVITY_TIMEOUT_MS,
  ACP_PIPE_OPEN_TIMEOUT_MS,
  ACP_PROBE_TIMEOUT_MS,
  assertValidOptionalCwd,
  boundExecutionRecord,
  effortOrderIndex,
  secretEnvKey,
  type AcpAgentConfig,
  type AcpAgentStatusCounts,
  type AcpContextOccupancy,
  type AcpExecutionRecord,
  type AcpInspectOutput,
  type AcpModelOption,
  type AcpProbeInput,
  type AcpProbeResult,
  type AcpStatusDoc,
  type AcpToolCallRecord,
  type AcpUsage,
} from './contracts.js'
import type { AcpMcpStatus } from './session-doc-types.js'
import {
  buildInitializeParams,
  closestEffort,
  extractAgySoftErrorDetail,
  extractConfigOptionsState,
  extractInlineModelEffort,
  findReadOnlySessionModeId,
  orderAuthMethodsForHeadless,
  parseAcpContextOccupancy,
  parseInitializeResult,
  parseSessionOpenResult,
  prepareAcpLaunch,
  resolveDefaultSessionModeId,
  settleAcpUsage,
  type AcpSessionModeOption,
  type ParsedInitializeInfo,
  type ParsedSessionCatalog,
  type PreparedLaunchSpec,
} from './dialects.js'
import { AcpJsonRpcTransport } from './protocol.js'
import {
  buildMcpHttpSpec,
  resolveOptionalHubUrlForNode,
  type AcpMcpServerHttpSpec,
} from './mcp-config.js'
import type { AcpRawToolCallState } from './tool-normalize.js'

export type { AcpMcpServerHttpSpec }

export interface AcpPoolOptions {
  ctx: HelmxPluginContext
  getAgents: () => readonly AcpAgentConfig[]
  getAgent: (agentId: string) => AcpAgentConfig | undefined
  statusDoc: PluginDocHandle<AcpStatusDoc>
  executionsKv: PluginKvHandle<AcpExecutionRecord>
  onSlotClosed?: (slot: AcpSessionSlot) => void
  inactivityTimeoutMs?: number
  cancelDrainMs?: number
  idleSweepIntervalMs?: number
  probeTimeoutMs?: number
}

export interface AcpSessionSlot {
  executionId: string
  agentId: string
  /** Set when this slot backs a first-class Helmx conversation (`acp/*` runtime provider). */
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
  liveRecord?: AcpExecutionRecord
  tokenHandle?: ScopedProcessTokenHandle
  allowActionsKey?: string
  mcpStatus?: AcpMcpStatus
  contextOccupancy?: AcpContextOccupancy
  onContextOccupancyUpdate?: (occupancy: AcpContextOccupancy) => void
}

/** Inputs of a fresh slot open; `openColdResumedSlot` derives the identity fields from `record` instead. */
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
  /** When set, capacity exhaustion with an active ancestor slot for the same agent throws `429 acp_nested_capacity_risk`. */
  nestedFromParentConversationId?: number
  /** Handed over on entry: disposed whenever the open fails, owned by the slot once it succeeds. */
  tokenHandle?: ScopedProcessTokenHandle
  allowActionsKey?: string
  onContextOccupancyUpdate?: (occupancy: AcpContextOccupancy) => void
  signal?: AbortSignal
}

export type AcpColdResumeOptions = Omit<
  AcpFreshSlotOptions,
  'executionId' | 'parentConversationId' | 'nodeId' | 'cwd'
> & {
  record: AcpExecutionRecord
}

export interface AcpTurnRunOptions {
  slot: AcpSessionSlot
  agent: AcpAgentConfig
  promptBlocks: Array<Record<string, unknown>>
  parentConversationId: number
  record: AcpExecutionRecord
  signal?: AbortSignal
  /** Skip writing `record` to global `executionsKv` (conversation turns persist in `acp_turns` sessionDoc). */
  skipPersistExecutionRecord?: boolean
  /** Live read-only check forwarded to `handleAcpInboundRequest` (disables auto-approval for mutating tools). */
  isReadOnly?: () => boolean
  onProgress?: (record: AcpExecutionRecord, doing?: string | null) => void
  onThinkingDelta?: (delta: string) => void
  onTextDelta?: (delta: string) => void
  onToolCallUpdate?: (
    toolCalls: AcpToolCallRecord[],
    activeTool: string | undefined,
    rawToolCalls?: readonly AcpRawToolCallState[],
  ) => void
  onPermissionToolCall?: (toolCallId: string) => void
  onUsageUpdate?: (usage: AcpUsage) => void
  onPromptDispatched?: () => void
  onAskStateChange?: (awaitingAsk: boolean) => void
}

export interface AcpTurnRunResult {
  text: string
  thoughtSummary?: string
  toolCalls: AcpToolCallRecord[]
  rawToolCalls: AcpRawToolCallState[]
  usage?: AcpUsage
  stopReason?: string
}

export interface AcpConversationMcpPlan {
  hubUrl?: string
  allowActions: string[]
  allowActionsKey: string
  hubUrlMissing: boolean
}

export function conversationSlotExecutionId(conversationId: number): string {
  return `conv_${conversationId}`
}

function truncatePreview(value: unknown, maxLen = 512): string | undefined {
  if (value === undefined || value === null) return undefined
  const raw = typeof value === 'string' ? value : JSON.stringify(value)
  if (!raw) return undefined
  return raw.length > maxLen ? `${raw.slice(0, maxLen - 3)}...` : raw
}

export class AcpProcessPool {
  private readonly ctx: HelmxPluginContext
  private readonly getAgents: () => readonly AcpAgentConfig[]
  private readonly getAgent: (agentId: string) => AcpAgentConfig | undefined
  private readonly statusDoc: PluginDocHandle<AcpStatusDoc>
  private readonly executionsKv: PluginKvHandle<AcpExecutionRecord>
  private readonly onSlotClosed?: (slot: AcpSessionSlot) => void
  private readonly inactivityTimeoutMs: number
  private readonly cancelDrainMs: number
  private readonly idleSweepIntervalMs: number
  private readonly probeTimeoutMs: number

  private readonly slots = new Map<string, AcpSessionSlot>()
  private readonly inFlightExecutions = new Set<string>()
  private readonly openingByAgent = new Map<string, number>()
  private readonly redactions = new Map<string, () => void>()
  private idleTimer: ReturnType<typeof setInterval> | undefined
  private stopped = false

  constructor(options: AcpPoolOptions) {
    this.ctx = options.ctx
    this.getAgents = options.getAgents
    this.getAgent = options.getAgent
    this.statusDoc = options.statusDoc
    this.executionsKv = options.executionsKv
    this.onSlotClosed = options.onSlotClosed
    this.inactivityTimeoutMs = options.inactivityTimeoutMs ?? ACP_INACTIVITY_TIMEOUT_MS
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
    this.idleTimer = setInterval(() => {
      this.evictExpiredIdleSlots()
    }, this.idleSweepIntervalMs)
    this.idleTimer.unref?.()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.idleTimer !== undefined) {
      clearInterval(this.idleTimer)
      this.idleTimer = undefined
    }
    for (const slot of [...this.slots.values()]) {
      this.destroySlot(slot)
    }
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
    const active: string[] = []
    for (const slot of this.slots.values()) {
      if (slot.status === 'running' || slot.status === 'awaiting_ask') {
        active.push(`acp:${slot.executionId}`)
      }
    }
    for (const execId of this.inFlightExecutions) {
      const label = `acp:${execId}`
      if (!active.includes(label)) active.push(label)
    }
    return active
  }

  nodeBusyReason(nodeId: string): string | undefined {
    for (const slot of this.slots.values()) {
      if (slot.nodeId === nodeId && (slot.status === 'running' || slot.status === 'awaiting_ask')) {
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
      if (slot.status === 'running' || slot.status === 'awaiting_ask') active += 1
      else idle += 1
    }
    return { active, idle }
  }

  totalCounts(): { activeExecutions: number; warmIdleProcesses: number } {
    let activeExecutions = 0
    for (const n of this.openingByAgent.values()) activeExecutions += n
    let warmIdleProcesses = 0
    for (const slot of this.slots.values()) {
      if (slot.status === 'running' || slot.status === 'awaiting_ask') activeExecutions += 1
      else warmIdleProcesses += 1
    }
    return { activeExecutions, warmIdleProcesses }
  }

  hasActiveExecutionsForAgent(agentId: string): boolean {
    return this.countsForAgent(agentId).active > 0
  }

  registerSecretRedaction(storeKey: string, value: string): void {
    const prev = this.redactions.get(storeKey)
    const release = this.ctx.host.secrets.addRedaction(value)
    this.redactions.set(storeKey, release)
    prev?.()
  }

  releaseSecretRedaction(storeKey: string): void {
    const prev = this.redactions.get(storeKey)
    if (prev) {
      this.redactions.delete(storeKey)
      prev()
    }
  }

  async syncAllSecretRedactions(): Promise<void> {
    for (const agent of this.getAgents()) {
      for (const varName of agent.secretEnvKeys) {
        const key = secretEnvKey(agent.id, varName)
        const val = await this.ctx.host.secrets.get(key)
        if (val !== undefined && val !== '') {
          this.registerSecretRedaction(key, val)
        }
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
      const key = secretEnvKey(agent.id, varName)
      const val = await this.ctx.host.secrets.get(key)
      if (val !== undefined) {
        secrets[varName] = val
      }
    }
    return secrets
  }

  // -------------------------------------------------------------------------
  // Park / Cleanup / Reconcile / Inspect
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

  async handleConversationDeleted(conversationId: number): Promise<void> {
    for (const slot of [...this.slots.values()]) {
      if (slot.parentConversationId === conversationId || slot.conversationId === conversationId) {
        this.destroySlot(slot)
      }
    }
    const entries = listAllKvEntries(this.executionsKv)
    let dirty = false
    for (const entry of entries) {
      if (entry.value.parentConversationId === conversationId) {
        this.executionsKv.delete(entry.key)
        dirty = true
      }
    }
    if (dirty) await this.executionsKv.flush()
    this.publishStatus()
  }

  async reconcile(): Promise<void> {
    const now = Date.now()
    const agentIds = new Set(this.getAgents().map((a) => a.id))
    const entries = listAllKvEntries(this.executionsKv)
    const surviving: Array<{ key: string; value: AcpExecutionRecord }> = []
    let dirty = false

    for (const entry of entries) {
      const rec = entry.value
      const convExists = getConversationOrUndefined(this.ctx.host, rec.parentConversationId) !== undefined
      const agentExists = agentIds.has(rec.agentId)
      const expired = now - rec.updatedAt > ACP_EXECUTION_TTL_MS
      if (!convExists || !agentExists || expired) {
        this.executionsKv.delete(entry.key)
        dirty = true
      } else {
        // After Hub restart, any previously 'running' / 'awaiting_ask' record with no live slot is now idle/interrupted.
        if (
          !this.slots.has(rec.executionId) &&
          (rec.status === 'running' || rec.status === 'awaiting_ask')
        ) {
          const updated: AcpExecutionRecord = { ...rec, status: 'idle', updatedAt: now }
          this.executionsKv.set(entry.key, boundExecutionRecord(updated))
          surviving.push({ key: entry.key, value: updated })
          dirty = true
        } else {
          surviving.push(entry)
        }
      }
    }

    if (this.evictOverflowEntries(surviving)) dirty = true

    if (dirty) await this.executionsKv.flush()
  }

  getExecutionRecord(executionId: string): AcpExecutionRecord | undefined {
    return this.executionsKv.get(executionId)
  }

  getSlot(executionId: string): AcpSessionSlot | undefined {
    return this.slots.get(executionId)
  }

  getConversationSlot(conversationId: number): AcpSessionSlot | undefined {
    return this.slots.get(conversationSlotExecutionId(conversationId))
  }

  /**
   * Returns true if `conversationId` or any ancestor (up to 32 hops) currently holds an active
   * (`running` or `awaiting_ask`) ACP slot for `agentId`.
   */
  hasActiveSlotInAncestorChain(conversationId: number, agentId: string): boolean {
    const visited = new Set<number>()
    let cur: number | undefined = conversationId
    for (let depth = 0; depth < 32 && cur !== undefined; depth += 1) {
      if (visited.has(cur)) break
      visited.add(cur)
      const slot = this.getConversationSlot(cur)
      if (
        slot !== undefined &&
        slot.agentId === agentId &&
        (slot.status === 'running' || slot.status === 'awaiting_ask')
      ) {
        return true
      }
      const summary = getConversationOrUndefined(this.ctx.host, cur)
      cur = summary?.parentConversationId
    }
    return false
  }

  /**
   * Non-evictable busy slot count for `agentId` (`opening` + `running` + `awaiting_ask` + `dedicated`).
   */
  nonEvictableCountForAgent(agentId: string): number {
    let busy = this.openingByAgent.get(agentId) ?? 0
    for (const slot of this.slots.values()) {
      if (slot.agentId !== agentId) continue
      if (slot.status !== 'idle' || slot.dedicated) busy += 1
    }
    return busy
  }

  /**
   * Guard against same-agent synchronous nested spawn pool self-starvation:
   * when an ancestor conversation holds an active slot for `agent.id`, verify that opening a
   * child slot will not exceed `agent.maxConcurrentSessions` (keeping spare capacity so the
   * waiting parent cannot deadlock).
   */
  assertNestedSpawnCapacity(agent: AcpAgentConfig, parentConversationId: number): void {
    if (!this.hasActiveSlotInAncestorChain(parentConversationId, agent.id)) return
    const busyCount = this.nonEvictableCountForAgent(agent.id)
    if (busyCount + 1 > agent.maxConcurrentSessions) {
      throw new HelmxError(
        'acp_nested_capacity_risk',
        `Nested synchronous spawn for ACP agent '${agent.id}' risks pool self-starvation (${busyCount}/${agent.maxConcurrentSessions} busy slots occupied while parent is running); use background subagent dispatch or increase maxConcurrentSessions`,
        429,
        {
          agentId: agent.id,
          activeCount: busyCount,
          maxConcurrentSessions: agent.maxConcurrentSessions,
        },
      )
    }
  }

  inspectExecution(executionId: string): AcpInspectOutput {
    const slot = this.slots.get(executionId)
    const rawRec = slot?.liveRecord ?? this.executionsKv.get(executionId)
    if (!rawRec) {
      throw new HelmxError('not_found', `ACP execution '${executionId}' not found`, 404, { executionId })
    }
    const rec = this.sanitizeExecutionRecord(rawRec)
    const status = slot ? slot.status : rec.status
    return {
      executionId: rec.executionId,
      agentId: rec.agentId,
      nodeId: rec.nodeId,
      cwd: rec.cwd,
      model: rec.model,
      ...(rec.thinkingLevel !== undefined ? { thinkingLevel: rec.thinkingLevel } : {}),
      status,
      toolCalls: rec.toolCalls,
      ...(rec.thoughtSummary !== undefined ? { thoughtSummary: rec.thoughtSummary } : {}),
      outputPreview: rec.outputPreview,
      ...(rec.usage !== undefined ? { usage: rec.usage } : {}),
      ...(rec.lastError !== undefined ? { lastError: rec.lastError } : {}),
      updatedAt: rec.updatedAt,
    }
  }

  private sanitizeExecutionRecord(record: AcpExecutionRecord): AcpExecutionRecord {
    const redacted: AcpExecutionRecord = {
      executionId: record.executionId,
      agentId: record.agentId,
      parentConversationId: record.parentConversationId,
      nodeId: record.nodeId,
      cwd: record.cwd,
      model: record.model,
      ...(record.thinkingLevel !== undefined ? { thinkingLevel: record.thinkingLevel } : {}),
      ...(record.acpSessionId !== undefined ? { acpSessionId: record.acpSessionId } : {}),
      status: record.status,
      outputPreview: this.ctx.host.redact(record.outputPreview),
      ...(record.thoughtSummary !== undefined ? { thoughtSummary: this.ctx.host.redact(record.thoughtSummary) } : {}),
      ...(record.usage !== undefined ? { usage: record.usage } : {}),
      ...(record.lastError !== undefined ? { lastError: this.ctx.host.redact(record.lastError) } : {}),
      ...(record.resumable !== undefined ? { resumable: record.resumable } : {}),
      ...(record.loadable !== undefined ? { loadable: record.loadable } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      toolCalls: record.toolCalls.map((tc) => ({
        toolCallId: tc.toolCallId,
        ...(tc.title !== undefined ? { title: this.ctx.host.redact(tc.title) } : {}),
        ...(tc.kind !== undefined ? { kind: tc.kind } : {}),
        ...(tc.status !== undefined ? { status: tc.status } : {}),
        ...(tc.startedAt !== undefined ? { startedAt: tc.startedAt } : {}),
        ...(tc.updatedAt !== undefined ? { updatedAt: tc.updatedAt } : {}),
        ...(tc.inputPreview !== undefined ? { inputPreview: this.ctx.host.redact(tc.inputPreview) } : {}),
        ...(tc.outputPreview !== undefined ? { outputPreview: this.ctx.host.redact(tc.outputPreview) } : {}),
      })),
    }
    return boundExecutionRecord(redacted)
  }

  async persistExecutionRecord(record: AcpExecutionRecord): Promise<void> {
    this.executionsKv.set(record.executionId, this.sanitizeExecutionRecord(record))
    this.evictOverflowEntries(listAllKvEntries(this.executionsKv), record.executionId)
    await this.executionsKv.flush()
  }

  async deleteExecution(executionId: string): Promise<void> {
    const slot = this.slots.get(executionId)
    if (slot) {
      const exited = slot.transport.pipeHandle.exited
      this.destroySlot(slot)
      // Wait briefly for the child process to fully exit so immediate callers (such as
      // Swarm archive_worker -> cleanup_worktree) do not observe the terminating process
      // still holding the worktree cwd in /proc.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3_000)
        timer.unref?.()
        void exited.then(
          () => {
            clearTimeout(timer)
            resolve()
          },
          () => {
            clearTimeout(timer)
            resolve()
          },
        )
      })
    }
    if (this.executionsKv.delete(executionId)) {
      await this.executionsKv.flush()
    }
    this.publishStatus()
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
    if (command === '') {
      throw new HelmxError('validation_error', 'command is required to probe an ACP agent', 400)
    }
    const args = input.args ?? existing?.args ?? []
    const env = { ...(existing?.env ?? {}), ...(input.env ?? {}) }

    const storedSecrets = existing ? await this.loadAgentSecrets(existing) : {}
    const tempRedactions: Array<() => void> = []
    const secretEnv: Record<string, string> = { ...storedSecrets }
    if (input.secretEnv) {
      for (const [k, v] of Object.entries(input.secretEnv)) {
        secretEnv[k] = v
        if (v !== '') {
          tempRedactions.push(this.ctx.host.secrets.addRedaction(v))
        }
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

      // Take ownership of the transport first so the `finally` below keeps closing it in the original order.
      const probeTransport = await this.openAcpTransport(launch, { nodeId, cwd, timeoutMs: this.probeTimeoutMs, signal })
      transport = probeTransport
      let probedContextSize: number | undefined
      probeTransport.setHandlers({
        onNotification: (method, params) => {
          const size = extractUsageUpdateSize(method, params)
          if (size !== undefined) {
            probedContextSize = size
          }
        },
      })
      const initInfo = await this.initializeTransport(probeTransport, this.probeTimeoutMs, signal)
      if (initInfo.agentVersion) diagnostics.push(`agentVersion=${initInfo.agentVersion}`)

      const sessionRaw = await this.requestSessionOpenWithAuth({
        transport,
        authMethods: initInfo.authMethods,
        timeoutMs: this.probeTimeoutMs,
        signal,
        open: () =>
          probeTransport.request(
            'session/new',
            { cwd, mcpServers: [] },
            { timeoutMs: this.probeTimeoutMs, signal },
          ),
      })
      const sessionCatalog = parseSessionOpenResult(sessionRaw, initInfo.initModels)
      const availableModels = applyProbedContextWindow(
        sessionCatalog.models,
        sessionCatalog.currentModelId,
        probedContextSize,
      )
      if (probedContextSize !== undefined) {
        diagnostics.push(`contextWindow=${probedContextSize}`)
      }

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
        if (
          err.code === 'node_offline' ||
          err.code === 'node_draining' ||
          err.code === 'node_capability_unsupported' ||
          err.code === 'aborted' ||
          err.code === 'validation_error'
        ) {
          throw err
        }
        if (err.code === 'acp_rpc_timeout' || err.status === 504) {
          throw new HelmxError(
            'acp_probe_timeout',
            this.ctx.host.redact(err.message),
            504,
            { nodeId },
          )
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

  // -------------------------------------------------------------------------
  // Shared Session Open / Cold Resume / Prompt Execution (reused by Provider & Swarm driver)
  // -------------------------------------------------------------------------

  async openFreshSlot(opts: AcpFreshSlotOptions): Promise<AcpSessionSlot> {
    return this.openSlot(opts, async ({ transport, initInfo, mcpServers }) => {
      const sessionRaw = await this.requestSessionOpenWithAuth({
        transport,
        authMethods: initInfo.authMethods,
        timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS,
        signal: opts.signal,
        open: () =>
          transport.request(
            'session/new',
            { cwd: opts.cwd, mcpServers },
            { timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS, signal: opts.signal },
          ),
      })
      const catalog = parseSessionOpenResult(sessionRaw, initInfo.initModels)
      if (!catalog.sessionId) {
        throw new HelmxError(
          'acp_protocol_error',
          `ACP agent '${opts.agent.id}' returned empty sessionId from session/new`,
          502,
        )
      }
      return catalog
    })
  }

  async openColdResumedSlot(opts: AcpColdResumeOptions): Promise<AcpSessionSlot> {
    const { record, ...rest } = opts
    const persistedSessionId = record.acpSessionId
    if (!persistedSessionId) {
      // Rejected before `openSlot` takes over, so the handed-over token is released here.
      opts.tokenHandle?.dispose()
      throw new HelmxError(
        'acp_session_unresumable',
        `ACP execution '${record.executionId}' has no persisted acpSessionId and cannot be resumed`,
        409,
        { executionId: record.executionId },
      )
    }
    return this.openSlot(
      {
        ...rest,
        executionId: record.executionId,
        parentConversationId: record.parentConversationId,
        nodeId: record.nodeId,
        cwd: record.cwd,
      },
      async ({ transport, initInfo, mcpServers }) => {
        if (!initInfo.resumable && !initInfo.loadable) {
          throw new HelmxError(
            'acp_session_unresumable',
            `ACP agent '${opts.agent.id}' supports neither session/resume nor session/load; cannot resume '${record.executionId}'`,
            409,
            { executionId: record.executionId, agentId: opts.agent.id },
          )
        }
        const sessionRaw = await this.requestSessionOpenWithAuth({
          transport,
          authMethods: initInfo.authMethods,
          timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS,
          signal: opts.signal,
          open: () => this.resumeOrLoadSession(transport, record, initInfo, mcpServers, opts.signal),
        })
        const catalog = parseSessionOpenResult(sessionRaw, initInfo.initModels)
        return { ...catalog, sessionId: catalog.sessionId || persistedSessionId }
      },
    )
  }

  async applyModelAndThinking(
    slot: AcpSessionSlot,
    modelOption: AcpModelOption,
    thinkingLevel: string | undefined,
    signal?: AbortSignal,
    isSyntheticDefault = false,
  ): Promise<void> {
    const request = (method: string, params: Record<string, unknown>): Promise<unknown> =>
      slot.transport.request(
        method,
        { sessionId: slot.acpSessionId, ...params },
        { timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS, signal },
      )

    const setConfigOption = async (configId: string, value: string): Promise<boolean> => {
      const resp = await request('session/set_config_option', { configId, value })
      return this.applyConfigOptionsUpdate(slot, resp)
    }

    const setModelViaConfigOrLegacy = async (modelId: string, preferSetModel = false): Promise<void> => {
      const modelConfigId = slot.modelConfigOptionId
      if (!preferSetModel && modelConfigId) {
        try {
          const updated = await setConfigOption(modelConfigId, modelId)
          if (!updated) slot.currentModelId = modelId
          return
        } catch (err) {
          if (!isMethodNotFoundError(err)) throw err
        }
        const resp = await request('session/set_model', { modelId })
        if (!this.applyConfigOptionsUpdate(slot, resp)) slot.currentModelId = modelId
        return
      }

      try {
        const resp = await request('session/set_model', { modelId })
        if (!this.applyConfigOptionsUpdate(slot, resp)) slot.currentModelId = modelId
      } catch (err) {
        if (!isMethodNotFoundError(err)) throw err
        const updated = await setConfigOption(modelConfigId ?? 'model', modelId)
        if (!updated) slot.currentModelId = modelId
      }
    }

    const applyLiveThoughtLevel = async (requestedEffort: string): Promise<void> => {
      const values = slot.currentThinkingValues
      if (!values || values.length === 0) return
      const resolved = closestEffort(requestedEffort, values)
      if (!resolved) return
      const configId = slot.thinkingConfigOptionId ?? modelOption.thinkingOptionId ?? 'thought_level'
      const updated = await setConfigOption(configId, resolved)
      if (!updated) slot.currentThinkingValue = resolved
    }

    const trimmedThinking = thinkingLevel?.trim() ?? ''
    const lowerThinking = trimmedThinking.toLowerCase()
    const hasRequestedThinking =
      trimmedThinking !== '' && lowerThinking !== 'off' && lowerThinking !== 'none'

    if (isSyntheticDefault) {
      if (hasRequestedThinking) {
        if (slot.hasLiveConfigOptions) {
          await applyLiveThoughtLevel(trimmedThinking)
        } else {
          const configId = modelOption.thinkingOptionId ?? slot.thinkingConfigOptionId ?? 'thought_level'
          await setConfigOption(configId, trimmedThinking)
        }
      }
      return
    }

    // Path A: aggregated effort-suffixed model family (`modelOption.effortModelIds`).
    const effortMap: Record<string, string> = {}
    if (modelOption.effortModelIds) {
      for (const [k, v] of Object.entries(modelOption.effortModelIds)) {
        const key = k.trim().toLowerCase()
        const val = typeof v === 'string' ? v.trim() : ''
        if (key !== '' && val !== '') effortMap[key] = val
      }
    }
    const availableEfforts = Object.keys(effortMap).sort((a, b) => {
      const ai = effortOrderIndex(a)
      const bi = effortOrderIndex(b)
      if (ai === -1 && bi === -1) return 0
      if (ai === -1) return 1
      if (bi === -1) return -1
      return ai - bi
    })
    if (availableEfforts.length > 0) {
      const defaultKey = modelOption.defaultEffort?.trim().toLowerCase()
      const fallbackEffort =
        defaultKey !== undefined && effortMap[defaultKey] !== undefined
          ? defaultKey
          : availableEfforts[0]!
      const resolvedEffort = hasRequestedThinking
        ? (closestEffort(lowerThinking, availableEfforts) ?? fallbackEffort)
        : fallbackEffort
      const targetModelId = effortMap[resolvedEffort]!
      const liveModels = slot.modelOptionValues

      if (liveModels?.includes(targetModelId)) {
        await setModelViaConfigOrLegacy(targetModelId)
      } else if (liveModels?.includes(modelOption.id)) {
        await setModelViaConfigOrLegacy(modelOption.id)
        await applyLiveThoughtLevel(resolvedEffort)
      } else {
        const preferSetModel = (liveModels !== undefined && liveModels.length > 0) || !slot.modelConfigOptionId
        await setModelViaConfigOrLegacy(targetModelId, preferSetModel)
      }
      return
    }

    // Path B: locked inline-suffixed model ID (e.g. `gemini-4-hydrogen-high`).
    // Conversation `thinkingLevel` is ignored completely so session defaults never downgrade it.
    const inline = extractInlineModelEffort(modelOption.id)
    if (inline !== undefined) {
      const { baseId, effort: inlineEffort } = inline
      const liveModels = slot.modelOptionValues
      if (liveModels?.includes(modelOption.id)) {
        await setModelViaConfigOrLegacy(modelOption.id)
      } else if (liveModels?.includes(baseId)) {
        await setModelViaConfigOrLegacy(baseId)
        await applyLiveThoughtLevel(inlineEffort)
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
    } else if (modelOption.supportedThinkingValues !== undefined && modelOption.supportedThinkingValues.length > 0) {
      const resolved = closestEffort(trimmedThinking, modelOption.supportedThinkingValues) ?? trimmedThinking
      const configId = modelOption.thinkingOptionId ?? slot.thinkingConfigOptionId ?? 'thought_level'
      await setConfigOption(configId, resolved)
    }
  }

  async syncReadOnlyMode(
    slot: AcpSessionSlot,
    readOnly: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!slot.availableModes || slot.availableModes.length === 0) return
    const targetModeId = readOnly
      ? findReadOnlySessionModeId(slot.availableModes)
      : slot.defaultModeId
    if (targetModeId === undefined || slot.currentModeId === targetModeId) return
    try {
      await slot.transport.request(
        'session/set_mode',
        { sessionId: slot.acpSessionId, modeId: targetModeId },
        { timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS, signal },
      )
      slot.currentModeId = targetModeId
    } catch (err) {
      // Upstream may advertise modes without supporting `session/set_mode` (-32601);
      // layers 2 (permission escalation) and 3 (prompt constraint) still protect the turn.
      if (isMethodNotFoundError(err)) return
      throw err
    }
  }

  async runSessionPrompt(opts: AcpTurnRunOptions): Promise<AcpTurnRunResult> {
    const { slot, agent, record } = opts
    const turnAbort = new AbortController()
    slot.activeTurnAbort = turnAbort
    slot.liveRecord = record
    slot.status = 'running'
    slot.lastActiveAt = Date.now()
    this.publishStatus()

    let assistantText = ''
    let thoughtText = ''
    const toolCallsById = new Map<string, AcpToolCallRecord>()
    const rawToolCallsById = new Map<string, AcpRawToolCallState>()
    for (const prev of record.toolCalls) {
      toolCallsById.set(prev.toolCallId, { ...prev })
      rawToolCallsById.set(prev.toolCallId, { ...prev })
    }
    let settledUsage: AcpUsage | undefined

    let watchdogTimer: ReturnType<typeof setTimeout> | undefined
    let watchdogPaused = false
    let timedOut = false
    let aborted = false
    let resolveTurn!: (v: unknown) => void
    let rejectTurn!: (e: Error) => void
    const racePromise = new Promise<unknown>((res, rej) => {
      resolveTurn = res
      rejectTurn = rej
    })

    const clearWatchdog = (): void => {
      if (watchdogTimer !== undefined) {
        clearTimeout(watchdogTimer)
        watchdogTimer = undefined
      }
    }

    let promptSettled = false
    let promptSettledResolve: (() => void) | undefined
    const promptSettledPromise = new Promise<void>((res) => {
      promptSettledResolve = res
    })

    const triggerCancelAndDrain = async (err: HelmxError): Promise<void> => {
      clearWatchdog()
      slot.transport.notify('session/cancel', { sessionId: slot.acpSessionId })
      await Promise.race([
        promptSettledPromise,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, this.cancelDrainMs)
          t.unref?.()
        }),
      ])
      if (!promptSettled) {
        this.destroySlot(slot)
      }
      rejectTurn(err)
    }

    const armWatchdog = (): void => {
      clearWatchdog()
      if (watchdogPaused || timedOut || aborted) return
      watchdogTimer = setTimeout(() => {
        timedOut = true
        void triggerCancelAndDrain(
          new HelmxError(
            'acp_turn_timeout',
            `ACP execution '${slot.executionId}' produced no progress for ${this.inactivityTimeoutMs}ms`,
            504,
            { executionId: slot.executionId, timeoutMs: this.inactivityTimeoutMs },
          ),
        )
      }, this.inactivityTimeoutMs)
      watchdogTimer.unref?.()
    }

    const handleAbort = (): void => {
      if (aborted || timedOut) return
      aborted = true
      void triggerCancelAndDrain(
        new HelmxError('aborted', `ACP execution '${slot.executionId}' aborted`, 499, {
          executionId: slot.executionId,
        }),
      )
    }

    if (opts.signal?.aborted) {
      handleAbort()
    }
    const onExternalAbort = (): void => handleAbort()
    opts.signal?.addEventListener('abort', onExternalAbort, { once: true })
    turnAbort.signal.addEventListener('abort', onExternalAbort, { once: true })

    slot.transport.setHandlers({
      onNotification: (method, params) => {
        if (method !== 'session/update') return
        const obj = isJsonObject(params) ? params : undefined
        if (
          obj &&
          typeof obj['sessionId'] === 'string' &&
          obj['sessionId'] !== '' &&
          obj['sessionId'] !== slot.acpSessionId
        ) {
          return
        }
        const update = obj && isJsonObject(obj['update']) ? obj['update'] : obj
        if (!update) return
        const kind = typeof update['sessionUpdate'] === 'string'
          ? update['sessionUpdate']
          : typeof update['type'] === 'string'
            ? update['type']
            : ''

        if (kind === 'agent_message_chunk' || kind === 'message_chunk') {
          const text = extractChunkText(update)
          if (text !== '') {
            assistantText += text
            slot.lastActiveAt = Date.now()
            armWatchdog()
            record.outputPreview = assistantText.slice(0, 8192)
            record.updatedAt = slot.lastActiveAt
            opts.onTextDelta?.(text)
            opts.onProgress?.(record, null)
          }
        } else if (kind === 'agent_thought_chunk' || kind === 'thought_chunk') {
          const text = extractChunkText(update)
          if (text !== '') {
            thoughtText += text
            slot.lastActiveAt = Date.now()
            armWatchdog()
            record.thoughtSummary = thoughtText.slice(-4096)
            record.updatedAt = slot.lastActiveAt
            opts.onThinkingDelta?.(text)
            opts.onProgress?.(record, 'Thinking')
          }
        } else if (kind === 'tool_call' || kind === 'tool_call_update') {
          const toolCallId =
            typeof update['toolCallId'] === 'string'
              ? update['toolCallId']
              : typeof update['id'] === 'string'
                ? update['id']
                : `tc_${toolCallsById.size + 1}`
          const prev = toolCallsById.get(toolCallId)
          const prevRaw = rawToolCallsById.get(toolCallId)
          const now = Date.now()
          const nextTitle = typeof update['title'] === 'string' ? update['title'] : prev?.title
          const nextKind = typeof update['kind'] === 'string' ? update['kind'] : prev?.kind
          const nextToolName = extractAcpToolName(update) ?? prevRaw?.toolName
          const nextStatus = typeof update['status'] === 'string' ? update['status'] : prev?.status ?? 'running'
          const rawInput = update['rawInput'] !== undefined ? update['rawInput'] : update['input']
          const rawOutput = update['rawOutput'] !== undefined ? update['rawOutput'] : update['output']
          const rawContent = update['content']
          const rawLocations = update['locations']
          const nextInputPreview = truncatePreview(rawInput) ?? prev?.inputPreview
          const nextOutputPreview =
            truncatePreview(rawOutput ?? rawContent) ?? prev?.outputPreview
          const next: AcpToolCallRecord = {
            toolCallId,
            ...(nextTitle !== undefined ? { title: nextTitle } : {}),
            ...(nextKind !== undefined ? { kind: nextKind } : {}),
            status: nextStatus,
            startedAt: prev?.startedAt ?? now,
            updatedAt: now,
            ...(nextInputPreview !== undefined ? { inputPreview: nextInputPreview } : {}),
            ...(nextOutputPreview !== undefined ? { outputPreview: nextOutputPreview } : {}),
          }
          const nextRaw: AcpRawToolCallState = {
            toolCallId,
            ...(nextTitle !== undefined ? { title: nextTitle } : {}),
            ...(nextKind !== undefined ? { kind: nextKind } : {}),
            ...(nextToolName !== undefined ? { toolName: nextToolName } : {}),
            status: nextStatus,
            startedAt: prevRaw?.startedAt ?? prev?.startedAt ?? now,
            updatedAt: now,
            ...(rawInput !== undefined
              ? { rawInput }
              : prevRaw?.rawInput !== undefined
                ? { rawInput: prevRaw.rawInput }
                : {}),
            ...(rawOutput !== undefined
              ? { rawOutput }
              : prevRaw?.rawOutput !== undefined
                ? { rawOutput: prevRaw.rawOutput }
                : {}),
            ...(rawContent !== undefined
              ? { content: rawContent }
              : prevRaw?.content !== undefined
                ? { content: prevRaw.content }
                : {}),
            ...(rawLocations !== undefined
              ? { locations: rawLocations }
              : prevRaw?.locations !== undefined
                ? { locations: prevRaw.locations }
                : {}),
            ...(nextInputPreview !== undefined ? { inputPreview: nextInputPreview } : {}),
            ...(nextOutputPreview !== undefined ? { outputPreview: nextOutputPreview } : {}),
          }
          toolCallsById.set(toolCallId, next)
          rawToolCallsById.set(toolCallId, nextRaw)
          slot.lastActiveAt = now
          armWatchdog()
          const toolList = [...toolCallsById.values()]
          const rawToolList = [...rawToolCallsById.values()]
          record.toolCalls = toolList
          record.updatedAt = now
          const activeLabel = next.title ?? next.kind ?? 'Running tool'
          opts.onToolCallUpdate?.(toolList, activeLabel, rawToolList)
          opts.onProgress?.(record, activeLabel)
        } else if (kind === 'current_mode_update') {
          const nextMode =
            typeof update['currentModeId'] === 'string' && update['currentModeId'].trim() !== ''
              ? update['currentModeId'].trim()
              : undefined
          if (nextMode !== undefined) {
            slot.currentModeId = nextMode
          }
        } else if (kind === 'config_option_update') {
          const rawConfig = Array.isArray(update['configOptions']) ? update['configOptions'] : obj?.['configOptions']
          this.applyConfigOptionsUpdate(slot, rawConfig)
        } else if (kind === 'usage_update' || kind === 'usage') {
          const occupancy = parseAcpContextOccupancy(update)
          if (occupancy !== undefined) {
            this.recordSlotContextOccupancy(slot, occupancy)
          }
          const parsed = settleAcpUsage(update['usage'] ?? update)
          if (parsed) {
            settledUsage = parsed
            record.usage = parsed
            opts.onUsageUpdate?.(parsed)
          }
        }
      },
      onRequest: (method, params) =>
        handleAcpInboundRequest(method, params, {
          host: this.ctx.host,
          agentId: agent.id,
          parentConversationId: opts.parentConversationId,
          approvalMode: agent.approvalMode,
          ...(opts.isReadOnly !== undefined ? { isReadOnly: opts.isReadOnly } : {}),
          onEnterAsk: (permissionReq) => {
            if (permissionReq && permissionReq.toolCallId !== '' && !permissionReq.toolCallId.startsWith('interaction_')) {
              opts.onPermissionToolCall?.(permissionReq.toolCallId)
            }
            watchdogPaused = true
            clearWatchdog()
            slot.status = 'awaiting_ask'
            record.status = 'awaiting_ask'
            record.updatedAt = Date.now()
            this.publishStatus()
            opts.onAskStateChange?.(true)
            if (!opts.skipPersistExecutionRecord) {
              void this.persistExecutionRecord(record)
            }
          },
          onLeaveAsk: () => {
            watchdogPaused = false
            if (!timedOut && !aborted && !slot.transport.isClosed) {
              slot.status = 'running'
              record.status = 'running'
              record.updatedAt = Date.now()
              this.publishStatus()
              armWatchdog()
            }
            opts.onAskStateChange?.(false)
          },
          onRecordAutoApproval: (req, optionId) => {
            const tcId = req.toolCallId || `perm_${toolCallsById.size + 1}`
            const existingTc = toolCallsById.get(tcId)
            const existingRaw = rawToolCallsById.get(tcId)
            const now = Date.now()
            toolCallsById.set(tcId, {
              ...existingTc,
              toolCallId: tcId,
              title: existingTc?.title ?? req.title,
              kind: existingTc?.kind ?? 'permission',
              status: existingTc?.status ?? `approved:${optionId}`,
              startedAt: existingTc?.startedAt ?? now,
              updatedAt: now,
            })
            rawToolCallsById.set(tcId, {
              ...existingRaw,
              toolCallId: tcId,
              title: existingRaw?.title ?? existingTc?.title ?? req.title,
              kind: existingRaw?.kind ?? existingTc?.kind ?? 'permission',
              status: existingRaw?.status ?? existingTc?.status ?? `approved:${optionId}`,
              startedAt: existingRaw?.startedAt ?? existingTc?.startedAt ?? now,
              updatedAt: now,
            })
            const toolList = [...toolCallsById.values()]
            const rawToolList = [...rawToolCallsById.values()]
            record.toolCalls = toolList
            opts.onToolCallUpdate?.(toolList, undefined, rawToolList)
            armWatchdog()
          },
        }),
      onClose: (err) => {
        this.retireClosedSlot(slot)
        if (!timedOut && !aborted) {
          rejectTurn(err ?? new HelmxError('acp_transport_closed', 'ACP process closed during turn', 502))
        }
      },
    })

    armWatchdog()

    try {
      const promptPromise = slot.transport.request('session/prompt', {
        sessionId: slot.acpSessionId,
        prompt: opts.promptBlocks,
      })
      opts.onPromptDispatched?.()
      void promptPromise.then(
        (val) => {
          promptSettled = true
          promptSettledResolve?.()
          if (!timedOut && !aborted) resolveTurn(val)
        },
        (err) => {
          promptSettled = true
          promptSettledResolve?.()
          if (!timedOut && !aborted) rejectTurn(err instanceof Error ? err : new Error(String(err)))
        },
      )

      const promptResp = await racePromise
      clearWatchdog()

      const respObj = isJsonObject(promptResp) ? promptResp : {}
      const respUsage =
        settleAcpUsage(respObj['usage']) ??
        (isJsonObject(respObj['_meta']) ? settleAcpUsage(respObj['_meta']['usage']) : undefined)
      if (respUsage) settledUsage = respUsage

      if (assistantText === '' && typeof respObj['text'] === 'string') {
        assistantText = respObj['text']
      } else if (assistantText === '' && Array.isArray(respObj['content'])) {
        for (const block of respObj['content']) {
          if (isJsonObject(block) && block['type'] === 'text' && typeof block['text'] === 'string') {
            assistantText += block['text']
          }
        }
      }

      const softErr = extractAgySoftErrorDetail(
        assistantText,
        settledUsage,
        slot.logFilePath,
        (t) => this.ctx.host.redact(t),
      )
      if (softErr !== undefined) {
        throw new HelmxError('acp_upstream_error', softErr, 502, {
          executionId: slot.executionId,
          agentId: agent.id,
        })
      }

      const now = Date.now()
      slot.status = 'idle'
      slot.lastActiveAt = now
      slot.activeTurnAbort = undefined
      record.status = 'completed'
      record.toolCalls = [...toolCallsById.values()]
      record.outputPreview = assistantText.slice(0, 8192)
      if (thoughtText !== '') record.thoughtSummary = thoughtText.slice(-4096)
      if (settledUsage) record.usage = settledUsage
      delete record.lastError
      record.updatedAt = now
      this.publishStatus()
      if (!opts.skipPersistExecutionRecord) {
        await this.persistExecutionRecord(record)
      }

      return {
        text: assistantText,
        ...(thoughtText !== '' ? { thoughtSummary: thoughtText } : {}),
        toolCalls: [...toolCallsById.values()],
        rawToolCalls: [...rawToolCallsById.values()],
        ...(settledUsage !== undefined ? { usage: settledUsage } : {}),
        ...(typeof respObj['stopReason'] === 'string' ? { stopReason: respObj['stopReason'] } : {}),
      }
    } catch (err) {
      clearWatchdog()
      slot.activeTurnAbort = undefined
      const now = Date.now()
      const isAbortErr = aborted || (err instanceof HelmxError && err.code === 'aborted')
      record.status = isAbortErr ? 'aborted' : 'failed'
      record.toolCalls = [...toolCallsById.values()]
      record.outputPreview = assistantText.slice(0, 8192)
      if (thoughtText !== '') record.thoughtSummary = thoughtText.slice(-4096)
      if (settledUsage) record.usage = settledUsage
      record.lastError = this.ctx.host.redact(errorMessageOf(err))
      record.updatedAt = now
      if (!slot.transport.isClosed && !timedOut && !isAbortErr) {
        slot.status = 'idle'
        slot.lastActiveAt = now
      } else {
        this.destroySlot(slot)
      }
      this.publishStatus()
      if (!opts.skipPersistExecutionRecord) {
        await this.persistExecutionRecord(record)
      }
      throw err
    } finally {
      slot.liveRecord = undefined
      opts.signal?.removeEventListener('abort', onExternalAbort)
      turnAbort.signal.removeEventListener('abort', onExternalAbort)
      // Restore slot-level idle notification & close handlers once turn settles.
      if (!slot.transport.isClosed) {
        this.installIdleSlotHandlers(slot)
      }
    }
  }

  abortSlot(executionId: string): void {
    const slot = this.slots.get(executionId)
    if (!slot) return
    if (slot.activeTurnAbort) {
      slot.activeTurnAbort.abort()
    }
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
    throw new HelmxError(
      'acp_auth_failed',
      `ACP authentication failed: ${this.ctx.host.redact(errorMessageOf(lastErr))}`,
      502,
    )
  }

  /**
   * Reserves capacity, launches + initializes the CLI, binds the MCP token, then lets `openSession` run the
   * session RPC (`session/new` vs resume/load). Every failure releases in order: reservation, handed-over token,
   * process, log file.
   */
  private async openSlot(
    params: AcpFreshSlotOptions,
    openSession: (ctx: {
      transport: AcpJsonRpcTransport
      initInfo: ParsedInitializeInfo
      mcpServers: AcpMcpServerHttpSpec[]
    }) => Promise<ParsedSessionCatalog>,
  ): Promise<AcpSessionSlot> {
    let openingReserved = false
    const releaseOpening = (): void => {
      if (!openingReserved) return
      openingReserved = false
      const next = (this.openingByAgent.get(params.agent.id) ?? 1) - 1
      if (next <= 0) this.openingByAgent.delete(params.agent.id)
      else this.openingByAgent.set(params.agent.id, next)
    }

    let transport: AcpJsonRpcTransport | undefined
    let cleanupLogFile: (() => void) | undefined
    try {
      // Capacity is checked synchronously, before the first await, so concurrent openers cannot overshoot.
      this.ensureCapacityForAgent(params.agent, params.nestedFromParentConversationId)
      this.openingByAgent.set(params.agent.id, (this.openingByAgent.get(params.agent.id) ?? 0) + 1)
      openingReserved = true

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
      let openConfigOptionsRaw: unknown
      let openedSlot: AcpSessionSlot | undefined
      transport.setHandlers({
        onNotification: (method, notifParams) => {
          const configRaw = extractConfigOptionUpdatePayload(method, notifParams, openedSlot?.acpSessionId)
          if (configRaw !== undefined) {
            if (openedSlot !== undefined) {
              this.applyConfigOptionsUpdate(openedSlot, configRaw)
            } else {
              openConfigOptionsRaw = configRaw
            }
          }
          const occupancy = extractUsageUpdateOccupancy(method, notifParams, openedSlot?.acpSessionId)
          if (occupancy === undefined) return
          if (openedSlot !== undefined) {
            this.recordSlotContextOccupancy(openedSlot, occupancy)
          } else {
            openOccupancy = occupancy
            try {
              params.onContextOccupancyUpdate?.(occupancy)
            } catch {
              // Isolate occupancy observer errors from transport loop.
            }
          }
        },
      })
      const initInfo = await this.initializeTransport(transport, ACP_PIPE_OPEN_TIMEOUT_MS, params.signal)

      if (params.requireMcpHttp && !initInfo.supportsMcpHttp) {
        throw new HelmxError(
          'acp_mcp_http_unsupported',
          `ACP agent '${params.agent.id}' does not advertise agentCapabilities.mcpCapabilities.http = true`,
          400,
          { agentId: params.agent.id },
        )
      }
      // Without MCP HTTP support the caller's token is useless: dispose it now instead of binding it to the slot.
      const useMcp = params.mcpServers.length > 0 && initInfo.supportsMcpHttp
      const tokenHandle = useMcp ? params.tokenHandle : undefined
      if (!useMcp) params.tokenHandle?.dispose()
      const mcpStatus: AcpMcpStatus = !initInfo.supportsMcpHttp
        ? 'unsupported'
        : params.hubUrlMissing
          ? 'hub_url_missing'
          : useMcp
            ? 'mounted'
            : 'unsupported'

      const catalog = await openSession({
        transport,
        initInfo,
        mcpServers: useMcp ? params.mcpServers : [],
      })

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
        ...(configState?.currentThinkingValue !== undefined
          ? { currentThinkingValue: configState.currentThinkingValue }
          : {}),
        ...(catalog.availableModes !== undefined ? { availableModes: catalog.availableModes } : {}),
        ...(defaultModeId !== undefined ? { defaultModeId } : {}),
        ...(catalog.currentModeId !== undefined ? { currentModeId: catalog.currentModeId } : {}),
        ...(launch.logFilePath ? { logFilePath: launch.logFilePath } : {}),
        ...(cleanupLogFile ? { cleanupLogFile } : {}),
        status: 'idle',
        lastActiveAt: Date.now(),
        dedicated: params.dedicated,
        ...(tokenHandle !== undefined ? { tokenHandle } : {}),
        ...(params.allowActionsKey !== undefined ? { allowActionsKey: params.allowActionsKey } : {}),
        mcpStatus,
        ...(openOccupancy !== undefined ? { contextOccupancy: openOccupancy } : {}),
        ...(params.onContextOccupancyUpdate !== undefined
          ? { onContextOccupancyUpdate: params.onContextOccupancyUpdate }
          : {}),
      }
      if (!slot.hasLiveConfigOptions && openConfigOptionsRaw !== undefined) {
        this.applyConfigOptionsUpdate(slot, openConfigOptionsRaw)
      }
      openedSlot = slot
      this.installIdleSlotHandlers(slot)

      await this.applyModelAndThinking(
        slot,
        params.modelOption,
        params.thinkingLevel,
        params.signal,
        params.isSyntheticDefault === true,
      )

      this.slots.set(params.executionId, slot)
      releaseOpening()
      this.publishStatus()
      return slot
    } catch (err) {
      releaseOpening()
      params.tokenHandle?.dispose()
      transport?.close()
      cleanupLogFile?.()
      throw err
    }
  }

  /** Starts the prepared launch and wraps the pipe in a JSON-RPC transport; the caller owns closing both. */
  private async openAcpTransport(
    launch: PreparedLaunchSpec,
    opts: { nodeId: string; cwd: string; timeoutMs: number; signal?: AbortSignal },
  ): Promise<AcpJsonRpcTransport> {
    const pipe = await this.ctx.host.openPipeProcess(
      opts.nodeId,
      {
        command: launch.command,
        args: launch.args,
        cwd: opts.cwd,
        env: launch.env,
        detachable: true,
        timeoutMs: opts.timeoutMs,
      },
      opts.signal,
    )
    return new AcpJsonRpcTransport({ pipe, redact: (text) => this.ctx.host.redact(text) })
  }

  private async initializeTransport(
    transport: AcpJsonRpcTransport,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ParsedInitializeInfo> {
    const initRaw = await transport.request('initialize', buildInitializeParams(), { timeoutMs, signal })
    return parseInitializeResult(initRaw)
  }

  /**
   * `session/resume`, falling back to `session/load` when resume is unsupported or fails; callers have already
   * rejected agents supporting neither. Historical replay `session/update` notifications emitted during
   * `session/load` are ignored by `openSlot`'s notification handler while still capturing `usage_update`.
   */
  private async resumeOrLoadSession(
    transport: AcpJsonRpcTransport,
    record: AcpExecutionRecord,
    initInfo: ParsedInitializeInfo,
    mcpServers: AcpMcpServerHttpSpec[],
    signal?: AbortSignal,
  ): Promise<unknown> {
    const session = { sessionId: record.acpSessionId, cwd: record.cwd, mcpServers }
    const requestOpts = { timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS, signal }
    let lastError: unknown
    if (initInfo.resumable) {
      try {
        return await transport.request('session/resume', session, requestOpts)
      } catch (err) {
        if (isAuthRequiredRpcError(err)) throw err
        lastError = err
      }
    }
    if (initInfo.loadable) {
      try {
        return await transport.request('session/load', session, requestOpts)
      } catch (err) {
        if (isAuthRequiredRpcError(err)) throw err
        lastError = err
      }
    }
    throw new HelmxError(
      'acp_session_unresumable',
      `Failed to resume ACP session '${record.acpSessionId}' for execution '${record.executionId}': ${this.ctx.host.redact(errorMessageOf(lastError))}`,
      409,
      { executionId: record.executionId, acpSessionId: record.acpSessionId },
    )
  }

  private ensureCapacityForAgent(
    agent: AcpAgentConfig,
    nestedFromParentConversationId?: number,
  ): void {
    const agentSlots = [...this.slots.values()].filter((s) => s.agentId === agent.id)
    const openingCount = this.openingByAgent.get(agent.id) ?? 0
    const totalCount = agentSlots.length + openingCount
    if (totalCount < agent.maxConcurrentSessions) return

    const idleCandidates = agentSlots
      .filter((s) => s.status === 'idle' && !s.dedicated)
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt)

    const needed = totalCount - agent.maxConcurrentSessions + 1
    if (idleCandidates.length < needed) {
      if (
        nestedFromParentConversationId !== undefined &&
        this.hasActiveSlotInAncestorChain(nestedFromParentConversationId, agent.id)
      ) {
        const busyCount = this.nonEvictableCountForAgent(agent.id)
        throw new HelmxError(
          'acp_nested_capacity_risk',
          `Nested synchronous spawn for ACP agent '${agent.id}' risks pool self-starvation (${busyCount}/${agent.maxConcurrentSessions} busy slots occupied while parent is running); use background subagent dispatch or increase maxConcurrentSessions`,
          429,
          {
            agentId: agent.id,
            activeCount: busyCount,
            maxConcurrentSessions: agent.maxConcurrentSessions,
          },
        )
      }
      throw new HelmxError(
        'acp_agent_capacity_exhausted',
        `ACP agent '${agent.id}' reached maxConcurrentSessions (${agent.maxConcurrentSessions}) with all slots busy`,
        429,
        { agentId: agent.id, maxConcurrentSessions: agent.maxConcurrentSessions },
      )
    }

    for (let i = 0; i < needed; i += 1) {
      this.destroySlot(idleCandidates[i]!)
    }
    this.publishStatus()
  }

  private evictExpiredIdleSlots(): void {
    if (this.stopped) return
    const now = Date.now()
    let changed = false
    for (const slot of [...this.slots.values()]) {
      if (slot.status !== 'idle') continue
      const agent = this.getAgent(slot.agentId)
      const timeoutMs = (agent?.idleTimeoutSec ?? 600) * 1000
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
    if (
      typeof this.ctx.host.issueScopedProcessToken !== 'function' ||
      typeof this.ctx.host.profiles?.get !== 'function' ||
      typeof this.ctx.host.skills?.list !== 'function' ||
      typeof this.ctx.host.listPlugins !== 'function' ||
      typeof this.ctx.host.listActions !== 'function'
    ) {
      return { allowActions: [], allowActionsKey: '', hubUrlMissing: false }
    }
    let allowActions: string[]
    try {
      const profile = await this.ctx.host.profiles.get(input.profileId)
      if (!profile) {
        return { allowActions: [], allowActionsKey: '', hubUrlMissing: false }
      }
      const allowOpts: SynthesizeExternalAllowActionsOptions = {
        profile,
        conversationId: input.conversationId,
        isTopLevel: input.isTopLevel,
        // Decouple transient conversation read-only guards from the static hxr~ mcpAllowKey so
        // toggling /plan never kills warm ACP slots; /api/mcp enforces guards live on every call.
        applyConversationGuards: false,
      }
      allowActions = await synthesizeExternalProfileAllowActions(this.ctx, allowOpts)
    } catch (err) {
      if (err instanceof HelmxError && err.code === 'unsupported' && err.status === 501) {
        return { allowActions: [], allowActionsKey: '', hubUrlMissing: false }
      }
      throw err
    }
    const hubUrl = resolveOptionalHubUrlForNode(this.ctx, input.nodeId)
    if (hubUrl === undefined) {
      return {
        allowActions,
        allowActionsKey: `hub_url_missing\0${input.isTopLevel ? 'top' : 'child'}\0${allowActions.join('\n')}`,
        hubUrlMissing: true,
      }
    }
    if (allowActions.length === 0) {
      return {
        hubUrl,
        allowActions: [],
        allowActionsKey: `${hubUrl}\0${input.isTopLevel ? 'top' : 'child'}\0`,
        hubUrlMissing: false,
      }
    }
    return {
      hubUrl,
      allowActions,
      allowActionsKey: `${hubUrl}\0${input.isTopLevel ? 'top' : 'child'}\0${allowActions.join('\n')}`,
      hubUrlMissing: false,
    }
  }

  mintConversationMcpSpec(
    conversationId: number,
    nodeId: string,
    plan: AcpConversationMcpPlan,
  ): { mcpServers: AcpMcpServerHttpSpec[]; tokenHandle?: ScopedProcessTokenHandle } {
    if (plan.hubUrl === undefined || plan.allowActions.length === 0) {
      return { mcpServers: [] }
    }
    const tokenHandle = this.ctx.host.issueScopedProcessToken({
      nodeId,
      principal: `plugin:builtin:acp:conv:${conversationId}`,
      conversationId,
      allowActions: plan.allowActions,
    })
    return {
      mcpServers: [buildMcpHttpSpec(plan.hubUrl, tokenHandle.token)],
      tokenHandle,
    }
  }

  /**
   * Deletes the oldest-updated KV records beyond `ACP_EXECUTION_MAX_ENTRIES`, never touching live slots or `keep`.
   * Sorts `entries` in place; returns whether anything was deleted.
   */
  private evictOverflowEntries(
    entries: Array<{ key: string; value: AcpExecutionRecord }>,
    keep?: string,
  ): boolean {
    if (entries.length <= ACP_EXECUTION_MAX_ENTRIES) return false
    entries.sort((a, b) => a.value.updatedAt - b.value.updatedAt)
    let excess = entries.length - ACP_EXECUTION_MAX_ENTRIES
    let dropped = 0
    for (const item of entries) {
      if (excess <= 0) break
      if (item.key === keep || this.slots.has(item.key)) continue
      this.executionsKv.delete(item.key)
      excess -= 1
      dropped += 1
    }
    return dropped > 0
  }

  private applyConfigOptionsUpdate(slot: AcpSessionSlot, raw: unknown): boolean {
    const state = extractConfigOptionsState(raw)
    if (state === undefined) return false
    const rawArr = Array.isArray(raw)
      ? raw
      : isJsonObject(raw) && Array.isArray(raw['configOptions'])
        ? raw['configOptions']
        : []
    if (rawArr.length === 0 && !slot.hasLiveConfigOptions) {
      return false
    }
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

  private installIdleSlotHandlers(slot: AcpSessionSlot): void {
    slot.transport.setHandlers({
      onNotification: (method, params) => {
        const configRaw = extractConfigOptionUpdatePayload(method, params, slot.acpSessionId)
        if (configRaw !== undefined) {
          this.applyConfigOptionsUpdate(slot, configRaw)
          return
        }
        const modeId = extractCurrentModeUpdate(method, params, slot.acpSessionId)
        if (modeId !== undefined) {
          slot.currentModeId = modeId
          return
        }
        const occupancy = extractUsageUpdateOccupancy(method, params, slot.acpSessionId)
        if (occupancy !== undefined) {
          this.recordSlotContextOccupancy(slot, occupancy)
        }
      },
      onClose: () => this.retireClosedSlot(slot),
    })
  }

  private releaseSlotResources(slot: AcpSessionSlot): void {
    slot.liveRecord = undefined
    slot.tokenHandle?.dispose()
    slot.tokenHandle = undefined
    slot.cleanupLogFile?.()
  }

  /** Forgets a closed slot and releases its resources, unless it was already removed or replaced. */
  private retireClosedSlot(slot: AcpSessionSlot): void {
    if (this.slots.get(slot.executionId) !== slot) return
    this.slots.delete(slot.executionId)
    this.releaseSlotResources(slot)
    this.onSlotClosed?.(slot)
    this.publishStatus()
  }

  destroySlot(slot: AcpSessionSlot): void {
    const existed = this.slots.delete(slot.executionId)
    slot.transport.close()
    this.releaseSlotResources(slot)
    if (existed) {
      this.onSlotClosed?.(slot)
    }
  }

  publishStatus(): void {
    const byAgent: Record<string, AcpAgentStatusCounts> = {}
    for (const agent of this.getAgents()) {
      byAgent[agent.id] = { active: 0, idle: 0 }
    }
    for (const slot of this.slots.values()) {
      const entry = (byAgent[slot.agentId] ??= { active: 0, idle: 0 })
      if (slot.status === 'running' || slot.status === 'awaiting_ask') entry.active += 1
      else entry.idle += 1
    }
    try {
      this.statusDoc.set({ byAgent })
    } catch {
      // Ignore doc updates during plugin teardown.
    }
  }
}

function extractSessionUpdateEnvelope(
  method: string,
  params: unknown,
  expectedSessionId?: string,
): { obj: Record<string, unknown>; update: Record<string, unknown>; kind: string } | undefined {
  if (method !== 'session/update') return undefined
  const obj = isJsonObject(params) ? params : undefined
  if (!obj) return undefined
  if (
    expectedSessionId !== undefined &&
    typeof obj['sessionId'] === 'string' &&
    obj['sessionId'] !== '' &&
    obj['sessionId'] !== expectedSessionId
  ) {
    return undefined
  }
  const update = isJsonObject(obj['update']) ? obj['update'] : obj
  const kind =
    typeof update['sessionUpdate'] === 'string'
      ? update['sessionUpdate']
      : typeof update['type'] === 'string'
        ? update['type']
        : ''
  return { obj, update, kind }
}

function extractConfigOptionUpdatePayload(
  method: string,
  params: unknown,
  expectedSessionId?: string,
): unknown[] | undefined {
  const env = extractSessionUpdateEnvelope(method, params, expectedSessionId)
  if (!env || env.kind !== 'config_option_update') return undefined
  if (Array.isArray(env.update['configOptions'])) return env.update['configOptions']
  if (Array.isArray(env.obj['configOptions'])) return env.obj['configOptions']
  return undefined
}

function extractCurrentModeUpdate(
  method: string,
  params: unknown,
  expectedSessionId?: string,
): string | undefined {
  const env = extractSessionUpdateEnvelope(method, params, expectedSessionId)
  if (!env || env.kind !== 'current_mode_update') return undefined
  return typeof env.update['currentModeId'] === 'string' && env.update['currentModeId'].trim() !== ''
    ? env.update['currentModeId'].trim()
    : undefined
}

function extractUsageUpdatePayload(
  method: string,
  params: unknown,
  expectedSessionId?: string,
): Record<string, unknown> | undefined {
  const env = extractSessionUpdateEnvelope(method, params, expectedSessionId)
  if (!env) return undefined
  if (env.kind !== 'usage_update' && env.kind !== 'usage') return undefined
  return env.update
}

function extractUsageUpdateOccupancy(
  method: string,
  params: unknown,
  expectedSessionId?: string,
): AcpContextOccupancy | undefined {
  const update = extractUsageUpdatePayload(method, params, expectedSessionId)
  return update !== undefined ? parseAcpContextOccupancy(update) : undefined
}

function extractUsageUpdateSize(method: string, params: unknown): number | undefined {
  const update = extractUsageUpdatePayload(method, params)
  if (!update) return undefined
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
  if (probedContextSize === undefined || probedContextSize <= 0 || models.length === 0) {
    return [...models]
  }
  const matchesModel = (m: AcpModelOption, id: string): boolean =>
    m.id === id || (m.effortModelIds !== undefined && Object.values(m.effortModelIds).includes(id))
  const targetModel =
    currentModelId !== undefined
      ? models.find((m) => matchesModel(m, currentModelId))
      : models.length === 1
        ? models[0]
        : undefined
  if (targetModel === undefined) {
    return [...models]
  }
  return models.map((m) =>
    m.id === targetModel.id && m.contextWindow === undefined
      ? { ...m, contextWindow: probedContextSize }
      : m,
  )
}

function extractAcpToolName(update: Record<string, unknown>): string | undefined {
  if (typeof update['toolName'] === 'string' && update['toolName'].trim() !== '') {
    return update['toolName'].trim()
  }
  if (typeof update['name'] === 'string' && update['name'].trim() !== '') {
    return update['name'].trim()
  }
  const meta = isJsonObject(update['_meta']) ? update['_meta'] : undefined
  if (meta) {
    if (typeof meta['toolName'] === 'string' && meta['toolName'].trim() !== '') {
      return meta['toolName'].trim()
    }
    const claudeMeta = isJsonObject(meta['claudeCode']) ? meta['claudeCode'] : undefined
    if (claudeMeta && typeof claudeMeta['toolName'] === 'string' && claudeMeta['toolName'].trim() !== '') {
      return claudeMeta['toolName'].trim()
    }
  }
  return undefined
}

function extractChunkText(update: Record<string, unknown>): string {
  const content = update['content']
  if (typeof content === 'string') return content
  if (isJsonObject(content) && content['type'] === 'text' && typeof content['text'] === 'string') {
    return content['text']
  }
  if (typeof update['text'] === 'string') return update['text']
  return ''
}

function isMethodNotFoundError(err: unknown): boolean {
  if (!(err instanceof HelmxError)) return false
  if (err.code !== 'acp_rpc_error') return false
  const details = err.details as { rpcCode?: unknown } | undefined
  return details?.rpcCode === -32601
}

function isAuthRequiredRpcError(err: unknown): boolean {
  if (!(err instanceof HelmxError)) return false
  if (err.code !== 'acp_rpc_error') return false
  const details = err.details as { rpcCode?: unknown } | undefined
  if (details?.rpcCode === -32000 || details?.rpcCode === -32001) return true
  return /\bauth(?:entication|orization)?\s+required\b/i.test(err.message)
}
