/**
 * ACP process pool, execution lifecycle manager, cold/warm resume, `onAgentSpawn` execution,
 * `probe`, secret redaction management, and KV reconciliation for `builtin:acp`.
 */
import {
  DEFAULT_NODE_ID,
  HelmxError,
  errorMessageOf,
  isJsonObject,
  redactJsonValue,
  type AgentSpawnRequest,
  type HelmxPluginContext,
  type PluginDocHandle,
  type PluginKvHandle,
  type ScopedProcessTokenHandle,
} from '@helmx/protocol'
import { synthesizeExternalProfileAllowActions } from '../external-mcp-allowlist.js'
import {
  createKeyedQueue,
  getConversationOrUndefined,
  listAllKvEntries,
} from '../shared-helpers.js'
import {
  buildSchemaPromptSuffix,
  buildSchemaRetryPrompt,
  extractAndValidateJsonForSchema,
  handleAcpInboundRequest,
} from './ask-bridge.js'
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
  defaultArgsForDialect,
  defaultCommandForDialect,
  generateExecutionId,
  resolveAcpRequestedTarget,
  resolveAgentModelAndThinking,
  secretEnvKey,
  type AcpAgentConfig,
  type AcpAgentStatusCounts,
  type AcpDialect,
  type AcpExecutionRecord,
  type AcpInspectOutput,
  type AcpModelOption,
  type AcpProbeInput,
  type AcpProbeResult,
  type AcpStatusDoc,
  type AcpToolCallRecord,
  type AcpUsage,
} from './contracts.js'
import {
  buildInitializeParams,
  extractAgySoftErrorDetail,
  orderAuthMethodsForHeadless,
  parseInitializeResult,
  parseSessionOpenResult,
  prepareDialectLaunch,
  resolveDialectAuthMode,
  settleAcpUsage,
  type ParsedInitializeInfo,
} from './dialects.js'
import { AcpJsonRpcTransport } from './protocol.js'
import {
  buildMcpHttpSpec,
  resolveOptionalHubUrlForNode,
  type AcpMcpServerHttpSpec,
} from './mcp-config.js'

export type { AcpMcpServerHttpSpec }

export interface AcpPoolOptions {
  ctx: HelmxPluginContext
  getAgents: () => readonly AcpAgentConfig[]
  getAgent: (agentId: string) => AcpAgentConfig | undefined
  statusDoc: PluginDocHandle<AcpStatusDoc>
  executionsKv: PluginKvHandle<AcpExecutionRecord>
  inactivityTimeoutMs?: number
  cancelDrainMs?: number
  idleSweepIntervalMs?: number
  probeTimeoutMs?: number
}

export interface AcpSessionSlot {
  executionId: string
  agentId: string
  parentConversationId: number
  nodeId: string
  cwd: string
  acpSessionId: string
  transport: AcpJsonRpcTransport
  initInfo: ParsedInitializeInfo
  modelConfigOptionId?: string
  thinkingConfigOptionId?: string
  logFilePath?: string
  cleanupLogFile?: () => void
  status: 'running' | 'awaiting_ask' | 'idle'
  lastActiveAt: number
  dedicated: boolean
  activeTurnAbort?: AbortController
  liveRecord?: AcpExecutionRecord
  tokenHandle?: ScopedProcessTokenHandle
  allowActionsKey?: string
}

export interface AcpTurnRunOptions {
  slot: AcpSessionSlot
  agent: AcpAgentConfig
  promptBlocks: Array<Record<string, unknown>>
  parentConversationId: number
  record: AcpExecutionRecord
  signal?: AbortSignal
  onProgress?: (record: AcpExecutionRecord, doing?: string | null) => void
  onAskStateChange?: (awaitingAsk: boolean) => void
}

export interface AcpTurnRunResult {
  text: string
  thoughtSummary?: string
  toolCalls: AcpToolCallRecord[]
  usage?: AcpUsage
  stopReason?: string
}

const TEXT_MIME_EXACT = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/typescript',
  'application/x-yaml',
  'application/yaml',
  'application/toml',
  'application/markdown',
  'application/sql',
  'application/x-sh',
])

function isTextMimeType(mimeType: string): boolean {
  const lower = mimeType.toLowerCase().split(';')[0]!.trim()
  if (lower.startsWith('text/')) return true
  if (TEXT_MIME_EXACT.has(lower)) return true
  if (lower.endsWith('+json') || lower.endsWith('+xml')) return true
  return false
}

function isProbablyUtf8Text(bytes: Uint8Array): boolean {
  for (let i = 0; i < Math.min(bytes.length, 4096); i += 1) {
    if (bytes[i] === 0x00) return false
  }
  return true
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
  private readonly inactivityTimeoutMs: number
  private readonly cancelDrainMs: number
  private readonly idleSweepIntervalMs: number
  private readonly probeTimeoutMs: number

  private readonly slots = new Map<string, AcpSessionSlot>()
  private readonly inFlightExecutions = new Set<string>()
  private readonly openingByAgent = new Map<string, number>()
  private readonly queue = createKeyedQueue<string>()
  private readonly redactions = new Map<string, () => void>()
  private idleTimer: ReturnType<typeof setInterval> | undefined
  private stopped = false

  constructor(options: AcpPoolOptions) {
    this.ctx = options.ctx
    this.getAgents = options.getAgents
    this.getAgent = options.getAgent
    this.statusDoc = options.statusDoc
    this.executionsKv = options.executionsKv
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
    await this.queue.drain()
    this.releaseAllRedactions()
    this.publishStatus()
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
      if (slot.parentConversationId === conversationId) {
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

    if (surviving.length > ACP_EXECUTION_MAX_ENTRIES) {
      surviving.sort((a, b) => a.value.updatedAt - b.value.updatedAt)
      const toDrop = surviving.length - ACP_EXECUTION_MAX_ENTRIES
      let dropped = 0
      for (const item of surviving) {
        if (dropped >= toDrop) break
        if (this.slots.has(item.key)) continue
        this.executionsKv.delete(item.key)
        dropped += 1
        dirty = true
      }
    }

    if (dirty) await this.executionsKv.flush()
  }

  getExecutionRecord(executionId: string): AcpExecutionRecord | undefined {
    return this.executionsKv.get(executionId)
  }

  getSlot(executionId: string): AcpSessionSlot | undefined {
    return this.slots.get(executionId)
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
    // Keep total KV entries bounded by ACP_EXECUTION_MAX_ENTRIES.
    const all = listAllKvEntries(this.executionsKv)
    if (all.length > ACP_EXECUTION_MAX_ENTRIES) {
      all.sort((a, b) => a.value.updatedAt - b.value.updatedAt)
      const excess = all.length - ACP_EXECUTION_MAX_ENTRIES
      let removed = 0
      for (const item of all) {
        if (removed >= excess) break
        if (item.key === record.executionId || this.slots.has(item.key)) continue
        this.executionsKv.delete(item.key)
        removed += 1
      }
    }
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

    const dialect: AcpDialect = input.dialect ?? existing?.dialect ?? 'generic'
    const nodeId = input.nodeId ?? existing?.defaultNodeId ?? DEFAULT_NODE_ID
    const explicitCwd = assertValidOptionalCwd(input.cwd, 'cwd')
    const defaultCwd = existing && nodeId === existing.defaultNodeId ? existing.defaultCwd : undefined
    const command = (input.command ?? existing?.command ?? defaultCommandForDialect(dialect)).trim()
    if (command === '') {
      throw new HelmxError('validation_error', 'command is required to probe an ACP agent', 400)
    }
    const args = input.args ?? existing?.args ?? defaultArgsForDialect(dialect)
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
      const launch = prepareDialectLaunch({
        dialect,
        command,
        args,
        env,
        secretEnv,
        nodeId,
        dataDir: this.ctx.dataDir,
        logKey: `probe_${Date.now()}`,
      })
      launchCleanup = launch.cleanupLogFile

      const pipe = await this.ctx.host.openPipeProcess(
        nodeId,
        {
          command: launch.command,
          args: launch.args,
          cwd,
          env: launch.env,
          detachable: true,
          timeoutMs: this.probeTimeoutMs,
        },
        signal,
      )
      transport = new AcpJsonRpcTransport({
        pipe,
        redact: (text) => this.ctx.host.redact(text),
      })

      const initRaw = await transport.request('initialize', buildInitializeParams(), {
        timeoutMs: this.probeTimeoutMs,
        signal,
      })
      const initInfo = parseInitializeResult(initRaw)
      if (initInfo.agentVersion) diagnostics.push(`agentVersion=${initInfo.agentVersion}`)

      const sessionRaw = await this.requestSessionOpenWithAuth({
        transport,
        dialect,
        authMethods: initInfo.authMethods,
        timeoutMs: this.probeTimeoutMs,
        signal,
        open: () =>
          transport!.request(
            'session/new',
            { cwd, mcpServers: [] },
            { timeoutMs: this.probeTimeoutMs, signal },
          ),
      })
      const sessionCatalog = parseSessionOpenResult(sessionRaw, initInfo.initModels)

      return {
        ok: true,
        nodeId,
        ...(initInfo.agentVersion ? { agentVersion: initInfo.agentVersion } : {}),
        resumable: initInfo.resumable,
        loadable: initInfo.loadable,
        supportsImages: initInfo.supportsImages,
        supportsMcpHttp: initInfo.supportsMcpHttp,
        availableModels: sessionCatalog.models,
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
            { nodeId, dialect },
          )
        }
      }
      throw new HelmxError(
        'acp_probe_failed',
        `ACP probe failed on node '${nodeId}': ${this.ctx.host.redact(errorMessageOf(err))}`,
        502,
        { nodeId, dialect },
      )
    } finally {
      transport?.close()
      launchCleanup?.()
      for (const release of tempRedactions) release()
    }
  }

  // -------------------------------------------------------------------------
  // `onAgentSpawn` Execution (`agentType: 'acp:<id>'`)
  // -------------------------------------------------------------------------

  async executeAgentSpawn(request: AgentSpawnRequest, agentId: string): Promise<unknown> {
    const agent = this.getAgent(agentId)
    if (!agent) {
      throw new HelmxError('acp_agent_not_found', `ACP agent '${agentId}' is not configured`, 404, { agentId })
    }
    if (!agent.enabled) {
      throw new HelmxError('acp_agent_disabled', `ACP agent '${agentId}' is disabled`, 409, { agentId })
    }

    const { modelOption, thinkingLevel } = resolveAgentModelAndThinking(agent, request.model, request.effort)

    let executionId: string
    let nodeId: string
    let effectiveCwd: string
    let existingRecord: AcpExecutionRecord | undefined

    if (request.resume !== undefined) {
      executionId = request.resume
      existingRecord = this.executionsKv.get(executionId)
      if (!existingRecord || existingRecord.parentConversationId !== request.parentConversationId) {
        throw new HelmxError(
          'not_found',
          `ACP execution '${executionId}' not found for parent conversation ${request.parentConversationId}`,
          404,
          { executionId, parentConversationId: request.parentConversationId },
        )
      }
      if (existingRecord.agentId !== agentId) {
        throw new HelmxError(
          'resume_agent_mismatch',
          `ACP execution '${executionId}' belongs to agent '${existingRecord.agentId}', not '${agentId}'`,
          409,
          { executionId, expectedAgentId: existingRecord.agentId, requestedAgentId: agentId },
        )
      }
      if (request.nodeId !== undefined && request.nodeId !== existingRecord.nodeId) {
        throw new HelmxError(
          'resume_cwd_conflict',
          `Cannot change nodeId on resume (original '${existingRecord.nodeId}', requested '${request.nodeId}')`,
          409,
          { executionId, originalNodeId: existingRecord.nodeId, requestedNodeId: request.nodeId },
        )
      }
      if (request.cwd !== undefined && request.cwd !== existingRecord.cwd) {
        throw new HelmxError(
          'resume_cwd_conflict',
          `Cannot change cwd on resume (original '${existingRecord.cwd}', requested '${request.cwd}')`,
          409,
          { executionId, originalCwd: existingRecord.cwd, requestedCwd: request.cwd },
        )
      }
      nodeId = existingRecord.nodeId
      effectiveCwd = existingRecord.cwd
    } else {
      const target = resolveAcpRequestedTarget(agent, {
        nodeId: request.nodeId,
        cwd: request.cwd,
      })
      const resolved = await this.ctx.host.resolveSpawnTarget({
        parentConversationId: request.parentConversationId,
        profileId: `acp:${agentId}`,
        requestNodeId: target.nodeId,
        ...(target.cwd !== undefined ? { requestCwd: target.cwd } : {}),
      })
      nodeId = resolved.nodeId
      effectiveCwd = resolved.sourceCwd
      executionId = generateExecutionId()
    }

    if (this.inFlightExecutions.has(executionId)) {
      throw new HelmxError(
        'subagent_in_use',
        `ACP execution '${executionId}' already has a turn in flight; concurrent re-entry is not allowed`,
        409,
        { executionId },
      )
    }

    this.inFlightExecutions.add(executionId)
    try {
      return await this.queue.enqueue(executionId, async () => {
        request.onResolved?.({ executionId, nodeId, effectiveCwd })

        const now = Date.now()
        const record: AcpExecutionRecord = existingRecord
          ? {
              ...existingRecord,
              model: modelOption.id,
              ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
              status: 'running',
              updatedAt: now,
            }
          : {
              executionId,
              agentId,
              parentConversationId: request.parentConversationId,
              nodeId,
              cwd: effectiveCwd,
              model: modelOption.id,
              ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
              status: 'running',
              toolCalls: [],
              outputPreview: '',
              createdAt: now,
              updatedAt: now,
            }

        let slot = this.slots.get(executionId)
        if (slot && slot.transport.isClosed) {
          this.destroySlot(slot)
          slot = undefined
        }

        const subagentMcp = await this.resolveSubagentMcpPlan(request.parentConversationId, nodeId)
        if (slot && slot.allowActionsKey !== undefined && slot.allowActionsKey !== subagentMcp.allowActionsKey) {
          if (slot.initInfo.resumable || slot.initInfo.loadable) {
            this.destroySlot(slot)
            slot = undefined
          } else if (slot.tokenHandle !== undefined) {
            slot.tokenHandle.dispose()
            slot.tokenHandle = undefined
            slot.allowActionsKey = ''
          }
        }

        if (!slot) {
          const minted = this.mintSubagentMcpSpec(executionId, nodeId, subagentMcp)
          if (existingRecord !== undefined) {
            slot = await this.openColdResumedSlot({
              agent,
              record,
              modelOption,
              thinkingLevel,
              dedicated: false,
              mcpServers: minted.mcpServers,
              ...(minted.tokenHandle !== undefined ? { tokenHandle: minted.tokenHandle } : {}),
              allowActionsKey: subagentMcp.allowActionsKey,
              signal: request.signal,
            })
          } else {
            slot = await this.openFreshSlot({
              agent,
              executionId,
              parentConversationId: request.parentConversationId,
              nodeId,
              cwd: effectiveCwd,
              modelOption,
              thinkingLevel,
              dedicated: false,
              mcpServers: minted.mcpServers,
              ...(minted.tokenHandle !== undefined ? { tokenHandle: minted.tokenHandle } : {}),
              allowActionsKey: subagentMcp.allowActionsKey,
              signal: request.signal,
            })
          }
          record.acpSessionId = slot.acpSessionId
          record.resumable = slot.initInfo.resumable
          record.loadable = slot.initInfo.loadable
        } else {
          // Warm reuse: ensure model/thinking are always synchronized to current request.
          await this.applyModelAndThinking(slot, modelOption, thinkingLevel, request.signal)
        }

        await this.persistExecutionRecord(record)

        const promptText =
          request.schema !== undefined
            ? `${request.prompt}${buildSchemaPromptSuffix(request.schema)}`
            : request.prompt
        const promptBlocks = await this.buildPromptContentBlocks(
          promptText,
          request.parentConversationId,
          request.attachments,
          slot.initInfo.supportsImages,
        )

        let turnResult = await this.runSessionPrompt({
          slot,
          agent,
          promptBlocks,
          parentConversationId: request.parentConversationId,
          record,
          signal: request.signal,
        })

        let finalReturnValue: unknown = this.ctx.host.redact(turnResult.text)

        if (request.schema !== undefined) {
          const firstCheck = extractAndValidateJsonForSchema(turnResult.text, request.schema)
          if (firstCheck.ok) {
            finalReturnValue = firstCheck.value
          } else if (!slot.transport.isClosed && !request.signal?.aborted) {
            // Up to 1 corrective retry in the same ACP session.
            const retryBlocks = [{ type: 'text', text: buildSchemaRetryPrompt(request.schema, firstCheck.reason) }]
            turnResult = await this.runSessionPrompt({
              slot,
              agent,
              promptBlocks: retryBlocks,
              parentConversationId: request.parentConversationId,
              record,
              signal: request.signal,
            })
            const secondCheck = extractAndValidateJsonForSchema(turnResult.text, request.schema)
            finalReturnValue = secondCheck.ok
              ? secondCheck.value
              : secondCheck.parsed !== undefined
                ? secondCheck.parsed
                : this.ctx.host.redact(turnResult.text)
          } else {
            finalReturnValue =
              firstCheck.parsed !== undefined ? firstCheck.parsed : this.ctx.host.redact(turnResult.text)
          }
          finalReturnValue = redactJsonValue(finalReturnValue, (t) => this.ctx.host.redact(t))
        }

        if (request.gate !== undefined) {
          const gate = await this.ctx.host.runGate(request.gate, {
            nodeId,
            cwd: effectiveCwd,
            ...(request.gateTimeoutMs !== undefined ? { gateTimeoutMs: request.gateTimeoutMs } : {}),
            ...(request.signal !== undefined ? { signal: request.signal } : {}),
          })
          request.onGateResult?.({
            ok: gate.exitCode === 0 && !gate.timedOut,
            exitCode: gate.exitCode,
            output: gate.output,
            timedOut: gate.timedOut,
          })
        }

        return finalReturnValue
      })
    } finally {
      this.inFlightExecutions.delete(executionId)
    }
  }

  // -------------------------------------------------------------------------
  // Shared Session Open / Cold Resume / Prompt Execution (reused by Swarm driver)
  // -------------------------------------------------------------------------

  async openFreshSlot(opts: {
    agent: AcpAgentConfig
    executionId: string
    parentConversationId: number
    nodeId: string
    cwd: string
    modelOption: AcpModelOption
    thinkingLevel?: string
    dedicated: boolean
    mcpServers: AcpMcpServerHttpSpec[]
    requireMcpHttp?: boolean
    tokenHandle?: ScopedProcessTokenHandle
    allowActionsKey?: string
    signal?: AbortSignal
  }): Promise<AcpSessionSlot> {
    this.ensureCapacityForAgent(opts.agent)
    this.openingByAgent.set(opts.agent.id, (this.openingByAgent.get(opts.agent.id) ?? 0) + 1)
    let reservedReleased = false
    const releaseOpening = (): void => {
      if (reservedReleased) return
      reservedReleased = true
      const next = (this.openingByAgent.get(opts.agent.id) ?? 1) - 1
      if (next <= 0) this.openingByAgent.delete(opts.agent.id)
      else this.openingByAgent.set(opts.agent.id, next)
    }

    const secretEnv = await this.loadAgentSecrets(opts.agent)
    const launch = prepareDialectLaunch({
      dialect: opts.agent.dialect,
      command: opts.agent.command,
      args: opts.agent.args,
      env: opts.agent.env,
      secretEnv,
      nodeId: opts.nodeId,
      dataDir: this.ctx.dataDir,
      logKey: opts.executionId,
    })

    let transport: AcpJsonRpcTransport | undefined
    try {
      const pipe = await this.ctx.host.openPipeProcess(
        opts.nodeId,
        {
          command: launch.command,
          args: launch.args,
          cwd: opts.cwd,
          env: launch.env,
          detachable: true,
          timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS,
        },
        opts.signal,
      )
      transport = new AcpJsonRpcTransport({
        pipe,
        redact: (text) => this.ctx.host.redact(text),
      })

      const initRaw = await transport.request('initialize', buildInitializeParams(), {
        timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS,
        signal: opts.signal,
      })
      const initInfo = parseInitializeResult(initRaw)

      if (opts.requireMcpHttp && !initInfo.supportsMcpHttp) {
        throw new HelmxError(
          'acp_mcp_http_unsupported',
          `ACP agent '${opts.agent.id}' does not advertise agentCapabilities.mcpCapabilities.http = true`,
          400,
          { agentId: opts.agent.id },
        )
      }

      const useMcp = opts.mcpServers.length > 0 && initInfo.supportsMcpHttp
      const effectiveMcpServers = useMcp ? opts.mcpServers : []
      let boundTokenHandle = useMcp ? opts.tokenHandle : undefined
      if (!useMcp && opts.tokenHandle !== undefined) {
        opts.tokenHandle.dispose()
      }

      const sessionRaw = await this.requestSessionOpenWithAuth({
        transport,
        dialect: opts.agent.dialect,
        authMethods: initInfo.authMethods,
        timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS,
        signal: opts.signal,
        open: () =>
          transport!.request(
            'session/new',
            { cwd: opts.cwd, mcpServers: effectiveMcpServers },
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

      const slot: AcpSessionSlot = {
        executionId: opts.executionId,
        agentId: opts.agent.id,
        parentConversationId: opts.parentConversationId,
        nodeId: opts.nodeId,
        cwd: opts.cwd,
        acpSessionId: catalog.sessionId,
        transport,
        initInfo,
        ...(catalog.modelConfigOptionId ? { modelConfigOptionId: catalog.modelConfigOptionId } : {}),
        ...(catalog.thinkingConfigOptionId ? { thinkingConfigOptionId: catalog.thinkingConfigOptionId } : {}),
        ...(launch.logFilePath ? { logFilePath: launch.logFilePath } : {}),
        ...(launch.cleanupLogFile ? { cleanupLogFile: launch.cleanupLogFile } : {}),
        status: 'idle',
        lastActiveAt: Date.now(),
        dedicated: opts.dedicated,
        ...(boundTokenHandle !== undefined ? { tokenHandle: boundTokenHandle } : {}),
        ...(opts.allowActionsKey !== undefined ? { allowActionsKey: useMcp ? opts.allowActionsKey : '' } : {}),
      }
      boundTokenHandle = undefined

      transport.setHandlers({
        onClose: () => {
          if (this.slots.get(slot.executionId) === slot) {
            this.slots.delete(slot.executionId)
            this.releaseSlotResources(slot)
            this.publishStatus()
          }
        },
      })

      await this.applyModelAndThinking(slot, opts.modelOption, opts.thinkingLevel, opts.signal)

      this.slots.set(slot.executionId, slot)
      releaseOpening()
      this.publishStatus()
      return slot
    } catch (err) {
      releaseOpening()
      opts.tokenHandle?.dispose()
      transport?.close()
      launch.cleanupLogFile?.()
      throw err
    }
  }

  async openColdResumedSlot(opts: {
    agent: AcpAgentConfig
    record: AcpExecutionRecord
    modelOption: AcpModelOption
    thinkingLevel?: string
    dedicated: boolean
    mcpServers: AcpMcpServerHttpSpec[]
    requireMcpHttp?: boolean
    tokenHandle?: ScopedProcessTokenHandle
    allowActionsKey?: string
    signal?: AbortSignal
  }): Promise<AcpSessionSlot> {
    if (!opts.record.acpSessionId) {
      throw new HelmxError(
        'acp_session_unresumable',
        `ACP execution '${opts.record.executionId}' has no persisted acpSessionId and cannot be resumed`,
        409,
        { executionId: opts.record.executionId },
      )
    }

    this.ensureCapacityForAgent(opts.agent)
    this.openingByAgent.set(opts.agent.id, (this.openingByAgent.get(opts.agent.id) ?? 0) + 1)
    let reservedReleased = false
    const releaseOpening = (): void => {
      if (reservedReleased) return
      reservedReleased = true
      const next = (this.openingByAgent.get(opts.agent.id) ?? 1) - 1
      if (next <= 0) this.openingByAgent.delete(opts.agent.id)
      else this.openingByAgent.set(opts.agent.id, next)
    }

    const secretEnv = await this.loadAgentSecrets(opts.agent)
    const launch = prepareDialectLaunch({
      dialect: opts.agent.dialect,
      command: opts.agent.command,
      args: opts.agent.args,
      env: opts.agent.env,
      secretEnv,
      nodeId: opts.record.nodeId,
      dataDir: this.ctx.dataDir,
      logKey: opts.record.executionId,
    })

    let transport: AcpJsonRpcTransport | undefined
    try {
      const pipe = await this.ctx.host.openPipeProcess(
        opts.record.nodeId,
        {
          command: launch.command,
          args: launch.args,
          cwd: opts.record.cwd,
          env: launch.env,
          detachable: true,
          timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS,
        },
        opts.signal,
      )
      transport = new AcpJsonRpcTransport({
        pipe,
        redact: (text) => this.ctx.host.redact(text),
      })

      const initRaw = await transport.request('initialize', buildInitializeParams(), {
        timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS,
        signal: opts.signal,
      })
      const initInfo = parseInitializeResult(initRaw)

      if (opts.requireMcpHttp && !initInfo.supportsMcpHttp) {
        throw new HelmxError(
          'acp_mcp_http_unsupported',
          `ACP agent '${opts.agent.id}' does not advertise agentCapabilities.mcpCapabilities.http = true`,
          400,
          { agentId: opts.agent.id },
        )
      }

      const useMcp = opts.mcpServers.length > 0 && initInfo.supportsMcpHttp
      const effectiveMcpServers = useMcp ? opts.mcpServers : []
      let boundTokenHandle = useMcp ? opts.tokenHandle : undefined
      if (!useMcp && opts.tokenHandle !== undefined) {
        opts.tokenHandle.dispose()
      }

      if (!initInfo.resumable && !initInfo.loadable) {
        throw new HelmxError(
          'acp_session_unresumable',
          `ACP agent '${opts.agent.id}' supports neither session/resume nor session/load; cannot resume '${opts.record.executionId}'`,
          409,
          { executionId: opts.record.executionId, agentId: opts.agent.id },
        )
      }

      const openResult = await this.requestSessionOpenWithAuth({
        transport,
        dialect: opts.agent.dialect,
        authMethods: initInfo.authMethods,
        timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS,
        signal: opts.signal,
        open: async () => {
          let result: unknown
          let resumed = false
          let lastResumeErr: unknown

          if (initInfo.resumable) {
            try {
              result = await transport!.request(
                'session/resume',
                {
                  sessionId: opts.record.acpSessionId,
                  cwd: opts.record.cwd,
                  mcpServers: effectiveMcpServers,
                },
                { timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS, signal: opts.signal },
              )
              resumed = true
            } catch (err) {
              if (isAuthRequiredRpcError(err)) throw err
              lastResumeErr = err
            }
          }

          if (!resumed && initInfo.loadable) {
            // Suppress historical replay `session/update` notifications while `session/load` is in flight.
            let loading = true
            transport!.setHandlers({
              onNotification: () => {
                if (loading) return
              },
            })
            try {
              result = await transport!.request(
                'session/load',
                {
                  sessionId: opts.record.acpSessionId,
                  cwd: opts.record.cwd,
                  mcpServers: effectiveMcpServers,
                },
                { timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS, signal: opts.signal },
              )
              resumed = true
            } catch (err) {
              if (isAuthRequiredRpcError(err)) throw err
              lastResumeErr = err
            } finally {
              loading = false
            }
          }

          if (!resumed) {
            throw new HelmxError(
              'acp_session_unresumable',
              `Failed to resume ACP session '${opts.record.acpSessionId}' for execution '${opts.record.executionId}': ${this.ctx.host.redact(errorMessageOf(lastResumeErr))}`,
              409,
              { executionId: opts.record.executionId, acpSessionId: opts.record.acpSessionId },
            )
          }

          return result
        },
      })

      const catalog = parseSessionOpenResult(openResult, initInfo.initModels)
      const effectiveSessionId = catalog.sessionId || opts.record.acpSessionId

      const slot: AcpSessionSlot = {
        executionId: opts.record.executionId,
        agentId: opts.agent.id,
        parentConversationId: opts.record.parentConversationId,
        nodeId: opts.record.nodeId,
        cwd: opts.record.cwd,
        acpSessionId: effectiveSessionId,
        transport,
        initInfo,
        ...(catalog.modelConfigOptionId ? { modelConfigOptionId: catalog.modelConfigOptionId } : {}),
        ...(catalog.thinkingConfigOptionId ? { thinkingConfigOptionId: catalog.thinkingConfigOptionId } : {}),
        ...(launch.logFilePath ? { logFilePath: launch.logFilePath } : {}),
        ...(launch.cleanupLogFile ? { cleanupLogFile: launch.cleanupLogFile } : {}),
        status: 'idle',
        lastActiveAt: Date.now(),
        dedicated: opts.dedicated,
        ...(boundTokenHandle !== undefined ? { tokenHandle: boundTokenHandle } : {}),
        ...(opts.allowActionsKey !== undefined ? { allowActionsKey: useMcp ? opts.allowActionsKey : '' } : {}),
      }
      boundTokenHandle = undefined

      transport.setHandlers({
        onClose: () => {
          if (this.slots.get(slot.executionId) === slot) {
            this.slots.delete(slot.executionId)
            this.releaseSlotResources(slot)
            this.publishStatus()
          }
        },
      })

      // Unconditionally re-apply model & thinkingLevel after cold resume/load!
      await this.applyModelAndThinking(slot, opts.modelOption, opts.thinkingLevel, opts.signal)

      this.slots.set(slot.executionId, slot)
      releaseOpening()
      this.publishStatus()
      return slot
    } catch (err) {
      releaseOpening()
      opts.tokenHandle?.dispose()
      transport?.close()
      launch.cleanupLogFile?.()
      throw err
    }
  }

  async applyModelAndThinking(
    slot: AcpSessionSlot,
    modelOption: AcpModelOption,
    thinkingLevel: string | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    if (slot.modelConfigOptionId) {
      try {
        await slot.transport.request(
          'session/set_config_option',
          {
            sessionId: slot.acpSessionId,
            configId: slot.modelConfigOptionId,
            value: modelOption.id,
          },
          { timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS, signal },
        )
      } catch (err) {
        if (isMethodNotFoundError(err)) {
          await slot.transport.request(
            'session/set_model',
            { sessionId: slot.acpSessionId, modelId: modelOption.id },
            { timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS, signal },
          )
        } else {
          throw err
        }
      }
    } else {
      try {
        await slot.transport.request(
          'session/set_model',
          { sessionId: slot.acpSessionId, modelId: modelOption.id },
          { timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS, signal },
        )
      } catch (err) {
        if (isMethodNotFoundError(err)) {
          await slot.transport.request(
            'session/set_config_option',
            { sessionId: slot.acpSessionId, configId: 'model', value: modelOption.id },
            { timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS, signal },
          )
        } else {
          throw err
        }
      }
    }

    if (thinkingLevel !== undefined && thinkingLevel !== '') {
      const configId = modelOption.thinkingOptionId ?? slot.thinkingConfigOptionId ?? 'thought_level'
      await slot.transport.request(
        'session/set_config_option',
        { sessionId: slot.acpSessionId, configId, value: thinkingLevel },
        { timeoutMs: ACP_PIPE_OPEN_TIMEOUT_MS, signal },
      )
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
    for (const prev of record.toolCalls) {
      toolCallsById.set(prev.toolCallId, { ...prev })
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
          const now = Date.now()
          const nextTitle = typeof update['title'] === 'string' ? update['title'] : prev?.title
          const nextKind = typeof update['kind'] === 'string' ? update['kind'] : prev?.kind
          const nextStatus = typeof update['status'] === 'string' ? update['status'] : prev?.status ?? 'running'
          const nextInputPreview = truncatePreview(update['rawInput'] ?? update['input']) ?? prev?.inputPreview
          const nextOutputPreview =
            truncatePreview(update['rawOutput'] ?? update['output'] ?? update['content']) ?? prev?.outputPreview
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
          toolCallsById.set(toolCallId, next)
          slot.lastActiveAt = now
          armWatchdog()
          record.toolCalls = [...toolCallsById.values()]
          record.updatedAt = now
          opts.onProgress?.(record, next.title ?? next.kind ?? 'Running tool')
        } else if (kind === 'usage_update' || kind === 'usage') {
          const parsed = settleAcpUsage(update['usage'] ?? update)
          if (parsed) {
            settledUsage = parsed
            record.usage = parsed
          }
        }
      },
      onRequest: (method, params) =>
        handleAcpInboundRequest(method, params, {
          host: this.ctx.host,
          agentId: agent.id,
          parentConversationId: opts.parentConversationId,
          approvalMode: agent.approvalMode,
          onEnterAsk: () => {
            watchdogPaused = true
            clearWatchdog()
            slot.status = 'awaiting_ask'
            record.status = 'awaiting_ask'
            record.updatedAt = Date.now()
            this.publishStatus()
            opts.onAskStateChange?.(true)
            void this.persistExecutionRecord(record)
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
            const now = Date.now()
            toolCallsById.set(tcId, {
              toolCallId: tcId,
              title: existingTc?.title ?? req.title,
              kind: existingTc?.kind ?? 'permission',
              status: existingTc?.status ?? `approved:${optionId}`,
              startedAt: existingTc?.startedAt ?? now,
              updatedAt: now,
            })
            record.toolCalls = [...toolCallsById.values()]
            armWatchdog()
          },
        }),
      onClose: (err) => {
        if (this.slots.get(slot.executionId) === slot) {
          this.slots.delete(slot.executionId)
          this.releaseSlotResources(slot)
          this.publishStatus()
        }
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

      if (agent.dialect === 'agy') {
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
      await this.persistExecutionRecord(record)

      return {
        text: assistantText,
        ...(thoughtText !== '' ? { thoughtSummary: thoughtText } : {}),
        toolCalls: [...toolCallsById.values()],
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
      await this.persistExecutionRecord(record)
      throw err
    } finally {
      slot.liveRecord = undefined
      opts.signal?.removeEventListener('abort', onExternalAbort)
      turnAbort.signal.removeEventListener('abort', onExternalAbort)
      // Restore passive close handler once turn settles.
      if (!slot.transport.isClosed) {
        slot.transport.setHandlers({
          onClose: () => {
            if (this.slots.get(slot.executionId) === slot) {
              this.slots.delete(slot.executionId)
              this.releaseSlotResources(slot)
              this.publishStatus()
            }
          },
        })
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
    dialect: AcpDialect
    authMethods: ReadonlyArray<{ id: string; name?: string }>
    timeoutMs: number
    signal?: AbortSignal
    open: () => Promise<T>
  }): Promise<T> {
    const authMode = resolveDialectAuthMode(opts.dialect, opts.authMethods)
    if (authMode === 'eager') {
      await this.authenticateTransport(opts.transport, opts.authMethods, opts.timeoutMs, opts.signal)
      return opts.open()
    }
    try {
      return await opts.open()
    } catch (err) {
      if (authMode === 'on_demand' && isAuthRequiredRpcError(err)) {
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

  private async buildPromptContentBlocks(
    promptText: string,
    parentConversationId: number,
    attachments: readonly string[] | undefined,
    supportsImages: boolean,
  ): Promise<Array<Record<string, unknown>>> {
    const blocks: Array<Record<string, unknown>> = [{ type: 'text', text: promptText }]
    if (!attachments || attachments.length === 0) return blocks

    for (const artifactId of attachments) {
      const { metadata, bytes } = await this.ctx.host.readArtifact(parentConversationId, artifactId)
      const mimeType = metadata.mimeType || 'application/octet-stream'
      if (mimeType.toLowerCase().startsWith('image/')) {
        if (!supportsImages) {
          throw new HelmxError(
            'acp_attachment_unsupported',
            `ACP agent does not support image attachments (artifact '${metadata.name}', mimeType '${mimeType}')`,
            400,
            { artifactId, mimeType },
          )
        }
        blocks.push({
          type: 'image',
          data: Buffer.from(bytes).toString('base64'),
          mimeType,
        })
      } else if (isTextMimeType(mimeType) || isProbablyUtf8Text(bytes)) {
        const decoded = Buffer.from(bytes).toString('utf8')
        blocks.push({
          type: 'text',
          text: `<attachment name="${metadata.name}" mimeType="${mimeType}">\n${decoded}\n</attachment>`,
        })
      } else {
        throw new HelmxError(
          'acp_attachment_unsupported',
          `Unsupported binary attachment '${metadata.name}' (${mimeType}) for ACP agent`,
          400,
          { artifactId, mimeType },
        )
      }
    }
    return blocks
  }

  private ensureCapacityForAgent(agent: AcpAgentConfig): void {
    const agentSlots = [...this.slots.values()].filter((s) => s.agentId === agent.id)
    const openingCount = this.openingByAgent.get(agent.id) ?? 0
    const totalCount = agentSlots.length + openingCount
    if (totalCount < agent.maxConcurrentSessions) return

    const idleCandidates = agentSlots
      .filter((s) => s.status === 'idle' && !s.dedicated)
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt)

    const needed = totalCount - agent.maxConcurrentSessions + 1
    if (idleCandidates.length < needed) {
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

  private async resolveSubagentMcpPlan(
    parentConversationId: number,
    nodeId: string,
  ): Promise<{ hubUrl?: string; allowActions: string[]; allowActionsKey: string }> {
    if (
      typeof this.ctx.host.issueScopedProcessToken !== 'function' ||
      typeof this.ctx.host.profiles?.get !== 'function' ||
      typeof this.ctx.host.skills?.list !== 'function' ||
      typeof this.ctx.host.listPlugins !== 'function' ||
      typeof this.ctx.host.listActions !== 'function'
    ) {
      return { allowActions: [], allowActionsKey: '' }
    }
    const parentConv = getConversationOrUndefined(this.ctx.host, parentConversationId)
    const profileId = parentConv?.profileId ?? 'assistant'
    let profile
    let allowActions: string[]
    try {
      profile = await this.ctx.host.profiles.get(profileId)
      if (!profile) {
        return { allowActions: [], allowActionsKey: '' }
      }
      allowActions = await synthesizeExternalProfileAllowActions(this.ctx, {
        profile,
        conversationId: parentConversationId,
      })
    } catch (err) {
      if (err instanceof HelmxError && err.code === 'unsupported' && err.status === 501) {
        return { allowActions: [], allowActionsKey: '' }
      }
      throw err
    }
    if (allowActions.length === 0) {
      return { allowActions: [], allowActionsKey: '' }
    }
    const hubUrl = resolveOptionalHubUrlForNode(this.ctx, nodeId)
    if (hubUrl === undefined) {
      return { allowActions: [], allowActionsKey: '' }
    }
    return {
      hubUrl,
      allowActions,
      allowActionsKey: `${hubUrl}\0${allowActions.join('\n')}`,
    }
  }

  private mintSubagentMcpSpec(
    executionId: string,
    nodeId: string,
    plan: { hubUrl?: string; allowActions: string[] },
  ): { mcpServers: AcpMcpServerHttpSpec[]; tokenHandle?: ScopedProcessTokenHandle } {
    if (plan.hubUrl === undefined || plan.allowActions.length === 0) {
      return { mcpServers: [] }
    }
    const tokenHandle = this.ctx.host.issueScopedProcessToken({
      nodeId,
      principal: `plugin:builtin:acp:exec:${executionId}`,
      allowActions: plan.allowActions,
    })
    return {
      mcpServers: [buildMcpHttpSpec(plan.hubUrl, tokenHandle.token)],
      tokenHandle,
    }
  }

  private releaseSlotResources(slot: AcpSessionSlot): void {
    slot.liveRecord = undefined
    slot.tokenHandle?.dispose()
    slot.tokenHandle = undefined
    slot.cleanupLogFile?.()
  }

  destroySlot(slot: AcpSessionSlot): void {
    this.slots.delete(slot.executionId)
    slot.transport.close()
    this.releaseSlotResources(slot)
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
