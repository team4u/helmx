/**
 * Phase 2 `helmx.swarm-member-driver` provider for `builtin:acp`.
 *
 * Implements the exact structural contract posted by `builtin:swarm` (`SwarmMemberDriverCapability`)
 * and consumes `ctx.host.issueScopedProcessToken` (`hxr~` scoped process token) to inject
 * per-member `/api/mcp` HTTP MCP servers into dedicated ACP sessions with cold-resume token rotation.
 */
import {
  DEFAULT_NODE_ID,
  HelmxError,
  errorMessageOf,
  type ConversationStatus,
  type HelmxPluginContext,
  type PluginKvHandle,
  type TurnOutcome,
} from '@helmx/protocol'
import { createKeyedQueue, getConversationOrUndefined, listAllKvEntries } from '../shared-helpers.js'
import {
  ACP_EXECUTION_TTL_MS,
  generateExecutionId,
  resolveAgentModelAndThinking,
  type AcpAgentConfig,
  type AcpExecutionRecord,
} from './contracts.js'
import type { AcpMcpServerHttpSpec, AcpProcessPool, AcpSessionSlot } from './pool.js'

// ---------------------------------------------------------------------------
// Structural-compatible SwarmMemberDriverCapability & ScopedProcessToken types
// (aligned character-for-character with @swarm-driver #7 and @kernel-mcp #9)
// ---------------------------------------------------------------------------

export const SWARM_MEMBER_DRIVER_CAPABILITY_ID = 'helmx.swarm-member-driver' as const

export type SwarmMemberDriverStatus = ConversationStatus

export interface SwarmMemberDriverSpawnRequest {
  groupId: string
  memberName: string
  agentType: string
  parentConversationId: number
  nodeId: string
  cwd: string
  model?: string
  effort?: string
  principal: string
  allowActions: readonly string[]
  systemSection?: string
  signal?: AbortSignal
}

export interface SwarmMemberDriverSpawnResult {
  executionId: string
  nodeId: string
  cwd: string
  model?: string
  thinkingLevel?: string
}

export interface SwarmMemberDriverLiveSnapshot {
  executionId: string
  status: SwarmMemberDriverStatus
  stateChangeSeq: number
  completionSeq: number
  model?: string
  thinkingLevel?: string
  doing?: string | null
  lastError?: string
  runDurationMs?: number
  runStartedAt?: number
  pendingAskSince?: number
}

export interface SwarmMemberDriverDeliverOptions {
  requestId: string
  expectedStateSeq?: number
  parentConversationId?: number
  principal?: string
  allowActions?: readonly string[]
  signal?: AbortSignal
}

export interface SwarmMemberDriverAbortOptions {
  expectedStateSeq?: number
  signal?: AbortSignal
}

export interface SwarmMemberDriverSwitchModelSpec {
  model: string
  effort?: string
}

export interface SwarmMemberDriverSwitchModelResult {
  model: string
  thinkingLevel?: string
}

export interface SwarmMemberDriverToolCallEntry {
  id: string
  name: string
  status: 'running' | 'completed' | 'failed'
  title?: string
  detail?: string
}

export interface SwarmMemberDriverUsageSummary {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  totalTokens?: number
}

export interface SwarmMemberDriverInspectResult {
  executionId: string
  agentType: string
  nodeId: string
  cwd: string
  model?: string
  thinkingLevel?: string
  status: SwarmMemberDriverStatus
  doing?: string | null
  completionSeq: number
  stateChangeSeq: number
  toolCalls: SwarmMemberDriverToolCallEntry[]
  thoughtSummary?: string
  outputPreview: string
  usage?: SwarmMemberDriverUsageSummary
  lastError?: string
  updatedAt: number
}

export interface SwarmMemberDriverSettledEvent {
  executionId: string
  groupId: string
  memberName: string
  completionSeq: number
  stateChangeSeq: number
  outcome: TurnOutcome
  error?: string
  lastReplySummary: string
}

export interface SwarmMemberDriverCapability {
  supportsAgentType(agentType: string): boolean
  resolveDefaultNodeId?(agentType: string): string | undefined
  spawn(request: SwarmMemberDriverSpawnRequest): Promise<SwarmMemberDriverSpawnResult>
  getLiveSnapshot(executionId: string): SwarmMemberDriverLiveSnapshot | undefined
  deliverInput(executionId: string, envelope: string, opts: SwarmMemberDriverDeliverOptions): Promise<void>
  abort(executionId: string, opts?: SwarmMemberDriverAbortOptions): Promise<void>
  switchModel(executionId: string, spec: SwarmMemberDriverSwitchModelSpec): Promise<SwarmMemberDriverSwitchModelResult>
  dispose(executionId: string): Promise<void>
  inspect(executionId: string): Promise<SwarmMemberDriverInspectResult>
  onSettled(listener: (event: SwarmMemberDriverSettledEvent) => void): () => void
  onSnapshotChange?(listener: (snapshot: SwarmMemberDriverLiveSnapshot) => void): () => void
}

interface ScopedProcessTokenScope {
  readonly nodeId: string
  readonly conversationId?: number
  readonly principal?: string
  readonly allowActions?: readonly string[]
}

interface ScopedProcessTokenHandle {
  readonly token: string
  readonly principal: string
  dispose(): void
}

interface HostWithScopedProcessToken {
  issueScopedProcessToken?(scope: ScopedProcessTokenScope): ScopedProcessTokenHandle
}

// ---------------------------------------------------------------------------
// Persisted per-member Swarm state
// ---------------------------------------------------------------------------

export interface PersistedSwarmMemberState {
  executionId: string
  groupId: string
  memberName: string
  agentId: string
  agentType: string
  parentConversationId: number
  nodeId: string
  cwd: string
  model: string
  thinkingLevel?: string
  principal: string
  allowActions: string[]
  systemSection?: string
  stateChangeSeq: number
  completionSeq: number
  runDurationMs: number
  lastError?: string
  lastDeliveredRequestId?: string
  updatedAt: number
}

interface LiveSwarmMemberState extends PersistedSwarmMemberState {
  status: SwarmMemberDriverStatus
  doing: string | null
  runStartedAt?: number
  pendingAskSince?: number
  tokenHandle?: ScopedProcessTokenHandle
  systemSectionSentInSlot: boolean
  activeTurnAbort?: AbortController
}

export interface AcpSwarmDriverOptions {
  ctx: HelmxPluginContext
  pool: AcpProcessPool
  getAgent: (agentId: string) => AcpAgentConfig | undefined
  swarmMembersKv: PluginKvHandle<PersistedSwarmMemberState>
}

export class AcpSwarmMemberDriver {
  private readonly ctx: HelmxPluginContext
  private readonly pool: AcpProcessPool
  private readonly getAgent: (agentId: string) => AcpAgentConfig | undefined
  private readonly swarmMembersKv: PluginKvHandle<PersistedSwarmMemberState>

  private readonly members = new Map<string, LiveSwarmMemberState>()
  private readonly settledListeners = new Set<(event: SwarmMemberDriverSettledEvent) => void>()
  private readonly snapshotListeners = new Set<(snapshot: SwarmMemberDriverLiveSnapshot) => void>()
  private readonly deliveryQueue = createKeyedQueue<string>()
  private disposed = false

  readonly capability: SwarmMemberDriverCapability

  constructor(options: AcpSwarmDriverOptions) {
    this.ctx = options.ctx
    this.pool = options.pool
    this.getAgent = options.getAgent
    this.swarmMembersKv = options.swarmMembersKv

    this.capability = {
      supportsAgentType: (agentType) => this.supportsAgentType(agentType),
      resolveDefaultNodeId: (agentType) => this.resolveDefaultNodeId(agentType),
      spawn: (request) => this.spawn(request),
      getLiveSnapshot: (executionId) => this.getLiveSnapshot(executionId),
      deliverInput: (executionId, envelope, opts) => this.deliverInput(executionId, envelope, opts),
      abort: (executionId, opts) => this.abort(executionId, opts),
      switchModel: (executionId, spec) => this.switchModel(executionId, spec),
      dispose: (executionId) => this.dispose(executionId),
      inspect: (executionId) => this.inspect(executionId),
      onSettled: (listener) => this.onSettled(listener),
      onSnapshotChange: (listener) => this.onSnapshotChange(listener),
    }
  }

  liveTasks(): string[] {
    const out: string[] = []
    for (const m of this.members.values()) {
      if (m.status === 'working' || m.status === 'blocked') {
        out.push(`acp-swarm:${m.executionId}`)
      }
    }
    return out
  }

  start(): void {
    this.disposed = false
  }

  async handleConversationDeleted(conversationId: number): Promise<void> {
    let dirty = false
    for (const [execId, state] of [...this.members.entries()]) {
      if (state.parentConversationId !== conversationId) continue
      state.activeTurnAbort?.abort()
      state.tokenHandle?.dispose()
      state.tokenHandle = undefined
      this.members.delete(execId)
      if (this.swarmMembersKv.delete(execId)) dirty = true
    }
    const entries = listAllKvEntries(this.swarmMembersKv)
    for (const entry of entries) {
      if (entry.value.parentConversationId === conversationId) {
        if (this.swarmMembersKv.delete(entry.key)) dirty = true
      }
    }
    if (dirty) await this.swarmMembersKv.flush()
  }

  async reconcile(): Promise<void> {
    const now = Date.now()
    const entries = listAllKvEntries(this.swarmMembersKv)
    let dirty = false
    for (const entry of entries) {
      const convExists = getConversationOrUndefined(this.ctx.host, entry.value.parentConversationId) !== undefined
      const agentExists = this.getAgent(entry.value.agentId) !== undefined
      const expired = now - entry.value.updatedAt > ACP_EXECUTION_TTL_MS
      if (!convExists || !agentExists || expired) {
        const live = this.members.get(entry.key)
        if (live) {
          live.activeTurnAbort?.abort()
          live.tokenHandle?.dispose()
          live.tokenHandle = undefined
          this.members.delete(entry.key)
        }
        if (this.swarmMembersKv.delete(entry.key)) dirty = true
        continue
      }
      if (!this.members.has(entry.key)) {
        this.members.set(entry.key, this.hydrateFromPersisted(entry.value))
      }
    }
    if (dirty) await this.swarmMembersKv.flush()
  }

  async stop(): Promise<void> {
    this.disposed = true
    for (const m of this.members.values()) {
      m.activeTurnAbort?.abort()
      m.tokenHandle?.dispose()
      m.tokenHandle = undefined
    }
    await this.deliveryQueue.drain()
    this.members.clear()
    this.settledListeners.clear()
    this.snapshotListeners.clear()
  }

  // -------------------------------------------------------------------------
  // Capability Methods
  // -------------------------------------------------------------------------

  supportsAgentType(agentType: string): boolean {
    return typeof agentType === 'string' && agentType.startsWith('acp:') && agentType.length > 4
  }

  resolveDefaultNodeId(agentType: string): string | undefined {
    if (!this.supportsAgentType(agentType)) return undefined
    const agentId = agentType.slice(4)
    return this.getAgent(agentId)?.defaultNodeId
  }

  async spawn(request: SwarmMemberDriverSpawnRequest): Promise<SwarmMemberDriverSpawnResult> {
    if (!this.supportsAgentType(request.agentType)) {
      throw new HelmxError(
        'unsupported_runtime',
        `Unsupported ACP agentType '${request.agentType}'`,
        400,
        { agentType: request.agentType },
      )
    }

    const agentId = request.agentType.slice(4)
    const agent = this.requireEnabledAgent(agentId)
    const { modelOption, thinkingLevel } = resolveAgentModelAndThinking(agent, request.model, request.effort)

    const hubUrl = this.resolveHubUrlForNode(request.nodeId)
    const tokenHandle = this.issueScopedToken({
      nodeId: request.nodeId,
      principal: request.principal,
      allowActions: request.allowActions,
    })

    const executionId = generateExecutionId()
    const mcpSpec = buildMcpHttpSpec(hubUrl, tokenHandle.token)

    try {
      const slot = await this.pool.openFreshSlot({
        agent,
        executionId,
        parentConversationId: request.parentConversationId,
        nodeId: request.nodeId,
        cwd: request.cwd,
        modelOption,
        thinkingLevel,
        dedicated: true,
        mcpServers: [mcpSpec],
        requireMcpHttp: true,
        signal: request.signal,
      })

      const now = Date.now()
      const record: AcpExecutionRecord = {
        executionId,
        agentId,
        parentConversationId: request.parentConversationId,
        nodeId: request.nodeId,
        cwd: request.cwd,
        model: modelOption.id,
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
        acpSessionId: slot.acpSessionId,
        status: 'idle',
        toolCalls: [],
        outputPreview: '',
        resumable: slot.initInfo.resumable,
        loadable: slot.initInfo.loadable,
        createdAt: now,
        updatedAt: now,
      }
      await this.pool.persistExecutionRecord(record)

      const memberState: LiveSwarmMemberState = {
        executionId,
        groupId: request.groupId,
        memberName: request.memberName,
        agentId,
        agentType: request.agentType,
        parentConversationId: request.parentConversationId,
        nodeId: request.nodeId,
        cwd: request.cwd,
        model: modelOption.id,
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
        principal: tokenHandle.principal,
        allowActions: [...request.allowActions],
        ...(request.systemSection !== undefined ? { systemSection: request.systemSection } : {}),
        stateChangeSeq: 0,
        completionSeq: 0,
        runDurationMs: 0,
        status: 'idle',
        doing: null,
        tokenHandle,
        systemSectionSentInSlot: false,
        updatedAt: now,
      }

      this.members.set(executionId, memberState)
      await this.persistMemberState(memberState)

      return {
        executionId,
        nodeId: request.nodeId,
        cwd: request.cwd,
        model: modelOption.id,
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      }
    } catch (err) {
      tokenHandle.dispose()
      throw err
    }
  }

  getLiveSnapshot(executionId: string): SwarmMemberDriverLiveSnapshot | undefined {
    const state = this.getOrHydrateMember(executionId)
    if (!state) return undefined
    return toLiveSnapshot(state)
  }

  async deliverInput(
    executionId: string,
    envelope: string,
    opts: SwarmMemberDriverDeliverOptions,
  ): Promise<void> {
    const state = this.getOrHydrateMember(executionId)
    if (!state) {
      throw new HelmxError('not_found', `ACP Swarm member '${executionId}' not found`, 404, { executionId })
    }
    if (opts.expectedStateSeq !== undefined && state.stateChangeSeq !== opts.expectedStateSeq) {
      throw new HelmxError(
        'state_seq_conflict',
        `Swarm member '${executionId}' stateChangeSeq mismatch (expected ${opts.expectedStateSeq}, actual ${state.stateChangeSeq})`,
        409,
        { executionId, expectedStateSeq: opts.expectedStateSeq, actualStateSeq: state.stateChangeSeq },
      )
    }
    if (opts.requestId !== '' && state.lastDeliveredRequestId === opts.requestId) {
      return
    }
    if (state.status === 'working' || state.status === 'blocked') {
      throw new HelmxError(
        'state_seq_conflict',
        `Swarm member '${executionId}' is currently busy (${state.status})`,
        409,
        { executionId, status: state.status },
      )
    }

    if (opts.parentConversationId !== undefined) state.parentConversationId = opts.parentConversationId
    if (opts.principal !== undefined && opts.principal.trim() !== '') state.principal = opts.principal
    if (opts.allowActions !== undefined && opts.allowActions.length > 0) {
      state.allowActions = [...opts.allowActions]
    }

    const now = Date.now()
    state.lastDeliveredRequestId = opts.requestId
    state.status = 'working'
    state.doing = null
    state.lastError = undefined
    state.runStartedAt = now
    state.pendingAskSince = undefined
    state.stateChangeSeq += 1
    state.updatedAt = now
    await this.persistMemberState(state)
    this.emitSnapshot(state)

    // Kick off turn asynchronously so `deliverInput` returns once accepted (matching Swarm semantics).
    const turnAbort = new AbortController()
    state.activeTurnAbort = turnAbort
    if (opts.signal) {
      if (opts.signal.aborted) turnAbort.abort()
      else opts.signal.addEventListener('abort', () => turnAbort.abort(), { once: true })
    }

    void this.deliveryQueue.enqueue(executionId, async () => {
      await this.executeMemberTurn(state, envelope, turnAbort.signal)
    })
  }

  async abort(executionId: string, opts?: SwarmMemberDriverAbortOptions): Promise<void> {
    const state = this.getOrHydrateMember(executionId)
    if (!state) {
      throw new HelmxError('not_found', `ACP Swarm member '${executionId}' not found`, 404, { executionId })
    }
    if (opts?.expectedStateSeq !== undefined && state.stateChangeSeq !== opts.expectedStateSeq) {
      throw new HelmxError(
        'state_seq_conflict',
        `Swarm member '${executionId}' stateChangeSeq mismatch on abort (expected ${opts.expectedStateSeq}, actual ${state.stateChangeSeq})`,
        409,
        { executionId, expectedStateSeq: opts.expectedStateSeq, actualStateSeq: state.stateChangeSeq },
      )
    }
    state.activeTurnAbort?.abort()
    this.pool.abortSlot(executionId)
  }

  async switchModel(
    executionId: string,
    spec: SwarmMemberDriverSwitchModelSpec,
  ): Promise<SwarmMemberDriverSwitchModelResult> {
    const state = this.getOrHydrateMember(executionId)
    if (!state) {
      throw new HelmxError('not_found', `ACP Swarm member '${executionId}' not found`, 404, { executionId })
    }
    const agent = this.requireEnabledAgent(state.agentId)
    const { modelOption, thinkingLevel } = resolveAgentModelAndThinking(agent, spec.model, spec.effort)

    const slot = this.pool.getSlot(executionId)
    if (slot && !slot.transport.isClosed) {
      await this.pool.applyModelAndThinking(slot, modelOption, thinkingLevel)
    }

    state.model = modelOption.id
    state.thinkingLevel = thinkingLevel
    state.stateChangeSeq += 1
    state.updatedAt = Date.now()
    await this.persistMemberState(state)

    const rec = this.pool.getExecutionRecord(executionId)
    if (rec) {
      await this.pool.persistExecutionRecord({
        ...rec,
        model: modelOption.id,
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
        updatedAt: state.updatedAt,
      })
    }

    this.emitSnapshot(state)
    return {
      model: modelOption.id,
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    }
  }

  async dispose(executionId: string): Promise<void> {
    const state = this.members.get(executionId)
    if (state) {
      state.activeTurnAbort?.abort()
      state.tokenHandle?.dispose()
      state.tokenHandle = undefined
      this.members.delete(executionId)
    }
    if (this.swarmMembersKv.delete(executionId)) {
      await this.swarmMembersKv.flush()
    }
    await this.pool.deleteExecution(executionId)
  }

  async inspect(executionId: string): Promise<SwarmMemberDriverInspectResult> {
    const state = this.getOrHydrateMember(executionId)
    if (!state) {
      throw new HelmxError('not_found', `ACP Swarm member '${executionId}' not found`, 404, { executionId })
    }
    const rec = this.pool.getExecutionRecord(executionId)
    const toolCalls: SwarmMemberDriverToolCallEntry[] = (rec?.toolCalls ?? []).map((tc) => ({
      id: tc.toolCallId,
      name: tc.title || tc.kind || tc.toolCallId,
      status: mapToolCallStatus(tc.status),
      ...(tc.title ? { title: tc.title } : {}),
      ...(tc.outputPreview || tc.inputPreview ? { detail: tc.outputPreview ?? tc.inputPreview } : {}),
    }))

    return {
      executionId: state.executionId,
      agentType: state.agentType,
      nodeId: state.nodeId,
      cwd: state.cwd,
      model: state.model,
      ...(state.thinkingLevel !== undefined ? { thinkingLevel: state.thinkingLevel } : {}),
      status: state.status,
      doing: state.doing,
      completionSeq: state.completionSeq,
      stateChangeSeq: state.stateChangeSeq,
      toolCalls,
      ...(rec?.thoughtSummary !== undefined ? { thoughtSummary: rec.thoughtSummary } : {}),
      outputPreview: rec?.outputPreview ?? '',
      ...(rec?.usage !== undefined
        ? {
            usage: {
              inputTokens: rec.usage.inputTokens,
              outputTokens: rec.usage.outputTokens,
              ...(rec.usage.cacheReadTokens !== undefined ? { cacheReadTokens: rec.usage.cacheReadTokens } : {}),
              ...(rec.usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: rec.usage.cacheWriteTokens } : {}),
              totalTokens: rec.usage.totalTokens,
            },
          }
        : {}),
      ...(state.lastError !== undefined ? { lastError: state.lastError } : {}),
      updatedAt: Math.max(state.updatedAt, rec?.updatedAt ?? 0),
    }
  }

  onSettled(listener: (event: SwarmMemberDriverSettledEvent) => void): () => void {
    this.settledListeners.add(listener)
    return () => {
      this.settledListeners.delete(listener)
    }
  }

  onSnapshotChange(listener: (snapshot: SwarmMemberDriverLiveSnapshot) => void): () => void {
    this.snapshotListeners.add(listener)
    return () => {
      this.snapshotListeners.delete(listener)
    }
  }

  // -------------------------------------------------------------------------
  // Internal Turn Runner & Helpers
  // -------------------------------------------------------------------------

  private async executeMemberTurn(
    state: LiveSwarmMemberState,
    envelope: string,
    signal: AbortSignal,
  ): Promise<void> {
    const startedAt = state.runStartedAt ?? Date.now()
    let outcome: TurnOutcome = 'completed'
    let errorMsg: string | undefined
    let lastReplySummary = ''

    try {
      const agent = this.requireEnabledAgent(state.agentId)
      const { modelOption, thinkingLevel } = resolveAgentModelAndThinking(agent, state.model, state.thinkingLevel)

      let record = this.pool.getExecutionRecord(state.executionId)
      if (!record) {
        record = {
          executionId: state.executionId,
          agentId: state.agentId,
          parentConversationId: state.parentConversationId,
          nodeId: state.nodeId,
          cwd: state.cwd,
          model: modelOption.id,
          ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
          status: 'running',
          toolCalls: [],
          outputPreview: '',
          createdAt: startedAt,
          updatedAt: startedAt,
        }
      }

      let slot: AcpSessionSlot | undefined = this.pool.getSlot(state.executionId)
      if (slot && slot.transport.isClosed) {
        this.pool.destroySlot(slot)
        slot = undefined
      }

      if (!slot) {
        // Cold resume after Hub restart or idle eviction: rotate fresh `hxr~` token and pass via `session/resume.mcpServers`!
        const hubUrl = this.resolveHubUrlForNode(state.nodeId)
        const nextToken = this.issueScopedToken({
          nodeId: state.nodeId,
          principal: state.principal,
          allowActions: state.allowActions,
        })
        const prevToken = state.tokenHandle
        state.tokenHandle = nextToken
        prevToken?.dispose()

        const mcpSpec = buildMcpHttpSpec(hubUrl, nextToken.token)
        slot = await this.pool.openColdResumedSlot({
          agent,
          record,
          modelOption,
          thinkingLevel,
          dedicated: true,
          mcpServers: [mcpSpec],
          requireMcpHttp: true,
          signal,
        })
        state.systemSectionSentInSlot = false
      }

      const promptText =
        !state.systemSectionSentInSlot && state.systemSection !== undefined && state.systemSection.trim() !== ''
          ? `${state.systemSection}\n\n${envelope}`
          : envelope
      state.systemSectionSentInSlot = true

      const turnResult = await this.pool.runSessionPrompt({
        slot,
        agent,
        promptBlocks: [{ type: 'text', text: promptText }],
        parentConversationId: state.parentConversationId,
        record,
        signal,
        onProgress: (_rec, doing) => {
          if (doing !== undefined && doing !== state.doing) {
            state.doing = doing
            this.emitSnapshot(state)
          }
        },
        onAskStateChange: (awaitingAsk) => {
          const ts = Date.now()
          if (awaitingAsk) {
            state.status = 'blocked'
            state.pendingAskSince = ts
          } else if (state.status === 'blocked') {
            state.status = 'working'
            state.pendingAskSince = undefined
          }
          state.stateChangeSeq += 1
          state.updatedAt = ts
          this.emitSnapshot(state)
        },
      })

      lastReplySummary = this.ctx.host.redact(turnResult.text).trim().slice(0, 500)
      outcome = 'completed'
    } catch (err) {
      const isAbort = signal.aborted || (err instanceof HelmxError && err.code === 'aborted')
      outcome = isAbort ? 'aborted' : 'failed'
      errorMsg = this.ctx.host.redact(errorMessageOf(err))
    } finally {
      const finishedAt = Date.now()
      state.activeTurnAbort = undefined
      state.runDurationMs += Math.max(0, finishedAt - startedAt)
      state.runStartedAt = undefined
      state.pendingAskSince = undefined
      state.doing = null
      state.completionSeq += 1
      state.stateChangeSeq += 1
      state.updatedAt = finishedAt
      if (outcome === 'completed') {
        state.status = 'done'
        state.lastError = undefined
      } else if (outcome === 'aborted') {
        state.status = 'idle'
        state.lastError = undefined
      } else {
        state.status = 'error'
        state.lastError = errorMsg
      }

      if (!this.disposed && this.members.has(state.executionId)) {
        await this.persistMemberState(state).catch(() => {})
        this.emitSnapshot(state)
        this.emitSettled({
          executionId: state.executionId,
          groupId: state.groupId,
          memberName: state.memberName,
          completionSeq: state.completionSeq,
          stateChangeSeq: state.stateChangeSeq,
          outcome,
          ...(errorMsg !== undefined ? { error: errorMsg } : {}),
          lastReplySummary,
        })
      }
    }
  }

  private requireEnabledAgent(agentId: string): AcpAgentConfig {
    const agent = this.getAgent(agentId)
    if (!agent) {
      throw new HelmxError('acp_agent_not_found', `ACP agent '${agentId}' is not configured`, 404, { agentId })
    }
    if (!agent.enabled) {
      throw new HelmxError('acp_agent_disabled', `ACP agent '${agentId}' is disabled`, 409, { agentId })
    }
    return agent
  }

  private resolveHubUrlForNode(nodeId: string): string {
    const direct = this.ctx.host.nodeIpc.getNodeHubUrl?.(nodeId)?.trim()
    if (direct && direct !== '') return direct

    if (nodeId !== DEFAULT_NODE_ID) {
      throw new HelmxError(
        'acp_remote_hub_url_unconfigured',
        `Remote compute node '${nodeId}' has no reachable Hub URL reported; cannot inject /api/mcp for external ACP Swarm member (never falling back to 127.0.0.1)`,
        409,
        { nodeId },
      )
    }

    const nodes = this.ctx.host.nodeIpc.listNodes?.()
    const localNode = nodes?.find((n) => n.id === DEFAULT_NODE_ID)
    if (localNode?.hubUrl && localNode.hubUrl.trim() !== '') {
      return localNode.hubUrl.trim()
    }
    if (localNode?.hubAccess) {
      const loopback = localNode.hubAccess.endpoints.find((e) => e.kind === 'loopback')
      if (loopback?.url) return loopback.url
      if (localNode.hubAccess.endpoints[0]?.url) return localNode.hubAccess.endpoints[0].url
      if (localNode.hubAccess.listenPort > 0) {
        return `http://127.0.0.1:${localNode.hubAccess.listenPort}`
      }
    }
    const envPort = process.env['HELMX_PORT']
    const port = envPort && /^\d+$/.test(envPort) ? envPort : '3202'
    return `http://127.0.0.1:${port}`
  }

  private issueScopedToken(scope: ScopedProcessTokenScope): ScopedProcessTokenHandle {
    const hostWithToken = this.ctx.host as unknown as HostWithScopedProcessToken
    if (typeof hostWithToken.issueScopedProcessToken !== 'function') {
      throw new HelmxError(
        'not_supported',
        'Host does not support issueScopedProcessToken; cannot spawn authenticated external Swarm member',
        501,
      )
    }
    return hostWithToken.issueScopedProcessToken(scope)
  }

  private getOrHydrateMember(executionId: string): LiveSwarmMemberState | undefined {
    const existing = this.members.get(executionId)
    if (existing) return existing
    const persisted = this.swarmMembersKv.get(executionId)
    if (!persisted) return undefined
    const hydrated = this.hydrateFromPersisted(persisted)
    this.members.set(executionId, hydrated)
    return hydrated
  }

  private hydrateFromPersisted(persisted: PersistedSwarmMemberState): LiveSwarmMemberState {
    return {
      ...persisted,
      allowActions: [...persisted.allowActions],
      status: 'idle',
      doing: null,
      systemSectionSentInSlot: false,
    }
  }

  private async persistMemberState(state: LiveSwarmMemberState): Promise<void> {
    const persisted: PersistedSwarmMemberState = {
      executionId: state.executionId,
      groupId: state.groupId,
      memberName: state.memberName,
      agentId: state.agentId,
      agentType: state.agentType,
      parentConversationId: state.parentConversationId,
      nodeId: state.nodeId,
      cwd: state.cwd,
      model: state.model,
      ...(state.thinkingLevel !== undefined ? { thinkingLevel: state.thinkingLevel } : {}),
      principal: state.principal,
      allowActions: [...state.allowActions],
      ...(state.systemSection !== undefined ? { systemSection: state.systemSection } : {}),
      stateChangeSeq: state.stateChangeSeq,
      completionSeq: state.completionSeq,
      runDurationMs: state.runDurationMs,
      ...(state.lastError !== undefined ? { lastError: state.lastError } : {}),
      ...(state.lastDeliveredRequestId !== undefined ? { lastDeliveredRequestId: state.lastDeliveredRequestId } : {}),
      updatedAt: state.updatedAt,
    }
    this.swarmMembersKv.set(state.executionId, persisted)
    await this.swarmMembersKv.flush()
  }

  private emitSnapshot(state: LiveSwarmMemberState): void {
    const snapshot = toLiveSnapshot(state)
    for (const listener of [...this.snapshotListeners]) {
      try {
        listener(snapshot)
      } catch {
        // Isolate listener failures.
      }
    }
  }

  private emitSettled(event: SwarmMemberDriverSettledEvent): void {
    for (const listener of [...this.settledListeners]) {
      try {
        listener(event)
      } catch {
        // Isolate listener failures.
      }
    }
  }
}

function toLiveSnapshot(state: LiveSwarmMemberState): SwarmMemberDriverLiveSnapshot {
  return {
    executionId: state.executionId,
    status: state.status,
    stateChangeSeq: state.stateChangeSeq,
    completionSeq: state.completionSeq,
    model: state.model,
    ...(state.thinkingLevel !== undefined ? { thinkingLevel: state.thinkingLevel } : {}),
    doing: state.doing,
    ...(state.lastError !== undefined ? { lastError: state.lastError } : {}),
    runDurationMs: state.runDurationMs,
    ...(state.runStartedAt !== undefined ? { runStartedAt: state.runStartedAt } : {}),
    ...(state.pendingAskSince !== undefined ? { pendingAskSince: state.pendingAskSince } : {}),
  }
}

function buildMcpHttpSpec(hubUrl: string, token: string): AcpMcpServerHttpSpec {
  const base = hubUrl.replace(/\/+$/, '')
  return {
    type: 'http',
    name: 'helmx',
    url: `${base}/api/mcp`,
    headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
  }
}

function mapToolCallStatus(status: string | undefined): 'running' | 'completed' | 'failed' {
  if (!status) return 'completed'
  const lower = status.toLowerCase()
  if (lower.includes('fail') || lower.includes('err') || lower.includes('cancel')) return 'failed'
  if (lower.includes('run') || lower.includes('pend') || lower.includes('progress')) return 'running'
  return 'completed'
}
