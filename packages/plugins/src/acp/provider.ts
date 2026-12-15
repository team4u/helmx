/**
 * `builtin:acp` runtime model provider (`provider: 'acp'`, `executionMode: 'agent_turn'`).
 *
 * Bridges `pi-durable`'s single-writer `GenerationTask` into `AcpProcessPool` with strict
 * `(turnCtx.nodeId, turnCtx.cwd)` binding, 409 stateless rejection, non-replay `dispatchedTaskIds`
 * guard, 32 KiB history handoff, in-run steer relay, and `afterContentIndex` tool anchoring.
 */
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type ModelInputModality,
  type Provider,
  type RefreshModelsContext,
  type SimpleStreamOptions,
  type TextContent,
  type ThinkingContent,
  type TranscriptContext,
  type Usage,
  type UserMessage,
} from '@earendil-works/pi-ai'
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry'
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  HelmxError,
  compareCodeUnit,
  createExternalMcpActionToolResolver,
  errorMessageOf,
  type ConsumedTurnSteer,
  type ConversationActionGuardCapability,
  type ConversationSummary,
  type ExternalAgentContextCapability,
  type ExternalAgentContextContribution,
  type ExternalAgentContextInput,
  type ExternalTurnSteeredInput,
  type ExternalTurnToolStep,
  type HelmxPluginContext,
  type McpProjectableAction,
  type PluginSessionDocHandle,
  type TurnRequestContext,
} from '@helmx/protocol'
import {
  ACP_DEFAULT_MODEL_SEGMENT,
  ACP_EFFORT_ORDER,
  ACP_PLUGIN_ID,
  ACP_PROVIDER_ID,
  isAgentDefaultModelAllowed,
  isLockedInlineEffortModel,
  parseAcpModelId,
  resolveAgentModelAndThinking,
  type AcpAgentConfig,
  type AcpContextOccupancy,
  type AcpUsage,
} from './contracts.js'
import { ignoreConversationNotFound, isConversationNotFoundError } from '../shared-helpers.js'
import {
  ACP_HANDOFF_BUDGET_BYTES,
  buildAcpPromptBlocksFromUsers,
  buildAcpSessionContextPrefix,
  buildAcpTurnConstraints,
  buildAcpWorkspaceHandoffSummary,
  buildConversationHistoryHandoff,
  buildSteeredTurnContextPrefix,
  computeNonSystemPrefixHash,
  decideAcpTurnRoute,
  extractNonSystemMessages,
  extractSystemSections,
  type NonSystemMessage,
  type ResolvedExternalAgentContextContribution,
} from './cursor.js'
import { isAcpSessionInvalidatedError } from './dialects.js'
import { conversationSlotExecutionId, type AcpProcessPool, type AcpSessionSlot } from './pool.js'
import {
  ACP_TURNS_MAX_ARCHIVED,
  type AcpBindingSummary,
  type AcpConversationBinding,
  type AcpMcpStatus,
  type AcpProcessState,
  type AcpSessionRuntimeDoc,
  type AcpTurnStatus,
  type AcpTurnTrace,
  type AcpTurnsSessionDoc,
} from './session-doc-types.js'
import { normalizeAcpToolCallSteps, type AcpRawToolCallState } from './tool-normalize.js'
import { compactAcpRuntimeDoc, compactAcpTurnsDoc } from './turn-doc-budget.js'

const ACP_COMPAT_DEFAULT_CONTEXT_WINDOW = 128_000
const ACP_COMPAT_DEFAULT_MAX_TOKENS = 16_384
const MAX_DISPATCHED_TASK_IDS = 512
const MAX_STORED_TOOL_CALLS_PER_TURN = 60
const MAX_STEER_RELAYS_PER_TURN = 32

const INTERRUPTION_RECOVERY_NOTICE =
  '<interruption_recovery>The previous turn in this conversation was interrupted mid-flight by a host restart. Inspect the current workspace state and prior progress before continuing, and avoid duplicating already-applied changes.</interruption_recovery>'

export type PiAcpModel = Model<'acp-stdio'> & {
  helmxContextWindowKnown?: boolean
  helmxDefaultNodeId?: string
  helmxDefaultCwd?: string
}

export interface AcpProviderDeps {
  readonly ctx: HelmxPluginContext
  readonly pool: AcpProcessPool
  readonly getAgents: () => readonly AcpAgentConfig[]
  readonly getAgent: (agentId: string) => AcpAgentConfig | undefined
  readonly sessionDoc: PluginSessionDocHandle<AcpConversationBinding | null>
  readonly turnsDoc: PluginSessionDocHandle<AcpTurnsSessionDoc | null>
  readonly runtimeDoc: PluginSessionDocHandle<AcpSessionRuntimeDoc | null>
  readonly resolveTurnRequest: (signal?: AbortSignal) => TurnRequestContext | undefined
}

export interface AcpProviderHandle {
  readonly provider: Provider
  readonly syncModels: () => PiAcpModel[]
  readonly handleSlotClosed: (slot: AcpSessionSlot) => void
  readonly invalidateConversationContextOccupancy: (conversationId: number, opts: { clearSize: boolean }) => void
  readonly attachAssistantEntryId: (conversationId: number, turnId: string, entryId: string) => void
  readonly handleConversationReset: (conversationId: number) => void
  readonly handleConversationRewind: (conversationId: number, omittedEntryIds: readonly string[]) => void
  readonly inheritForkedTurns: (childId: number, sourceId: number, forkEntryId?: number) => Promise<void>
  readonly forgetConversation: (conversationId: number) => void
  readonly buildBeforeTurnHandoffSection: (conversationId: number, conversation: ConversationSummary) => string | undefined
  readonly resetDispatchedGuards: () => void
}

function buildThinkingLevelMap(supportedValues: readonly string[] | undefined): {
  reasoning: boolean
  thinkingLevelMap?: Record<string, string | null>
} {
  if (!supportedValues?.length) return { reasoning: false }
  const byLower = new Map<string, string>()
  for (const val of supportedValues) {
    const trimmed = val.trim()
    if (trimmed && !byLower.has(trimmed.toLowerCase())) byLower.set(trimmed.toLowerCase(), trimmed)
  }
  const map: Record<string, string | null> = {}
  let matchedAny = false
  for (const level of ACP_EFFORT_ORDER) {
    const matched = byLower.get(level)
    map[level] = matched ?? null
    if (matched !== undefined) matchedAny = true
  }
  if (!matchedAny) return { reasoning: false }
  const offMatch = byLower.get('off') ?? byLower.get('none')
  if (offMatch !== undefined) map['off'] = offMatch
  return { reasoning: true, thinkingLevelMap: map }
}

/** Project all enabled `AcpAgentConfig` entries into `pi-ai` `Model` objects under provider `'acp'`. */
export function projectAcpModels(agents: readonly AcpAgentConfig[]): PiAcpModel[] {
  const out: PiAcpModel[] = []
  for (const agent of agents) {
    if (!agent.enabled) continue
    const input: ModelInputModality[] = agent.lastProbe?.supportsImages === false ? ['text'] : ['text', 'image']
    const shared = {
      api: 'acp-stdio' as const,
      provider: ACP_PROVIDER_ID,
      baseUrl: `acp://${agent.defaultNodeId}/${agent.id}`,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      maxTokens: ACP_COMPAT_DEFAULT_MAX_TOKENS,
      helmxDefaultNodeId: agent.defaultNodeId,
      ...(agent.defaultCwd !== undefined ? { helmxDefaultCwd: agent.defaultCwd } : {}),
    }

    if (agent.selectedModels.length > 0) {
      for (const opt of agent.selectedModels) {
        const hasKnownWindow = typeof opt.contextWindow === 'number' && Number.isSafeInteger(opt.contextWindow) && opt.contextWindow > 0
        const thinking = isLockedInlineEffortModel(opt) ? { reasoning: false } : buildThinkingLevelMap(opt.supportedThinkingValues)
        out.push({
          ...shared,
          id: `${agent.id}/${opt.id}`,
          name: opt.displayName?.trim() || `${agent.name} · ${opt.id}`,
          input: [...input],
          reasoning: thinking.reasoning,
          ...(thinking.thinkingLevelMap !== undefined ? { thinkingLevelMap: thinking.thinkingLevelMap } : {}),
          contextWindow: hasKnownWindow ? opt.contextWindow! : ACP_COMPAT_DEFAULT_CONTEXT_WINDOW,
          helmxContextWindowKnown: hasKnownWindow,
        })
      }
    } else if (isAgentDefaultModelAllowed(agent)) {
      out.push({
        ...shared,
        id: `${agent.id}/${ACP_DEFAULT_MODEL_SEGMENT}`,
        name: `${agent.name} (Default)`,
        input: [...input],
        reasoning: false,
        contextWindow: ACP_COMPAT_DEFAULT_CONTEXT_WINDOW,
        helmxContextWindowKnown: false,
      })
    }
  }
  return out
}

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }

const zeroUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...ZERO_COST } })

function mapAcpUsageToPiUsage(usage: AcpUsage | undefined): Usage {
  if (!usage) return zeroUsage()
  return {
    input: usage.inputTokens,
    output: usage.outputTokens,
    cacheRead: usage.cacheReadTokens ?? 0,
    cacheWrite: usage.cacheWriteTokens ?? 0,
    ...(usage.thoughtTokens !== undefined ? { reasoning: usage.thoughtTokens } : {}),
    totalTokens: usage.totalTokens,
    cost: { ...ZERO_COST },
  }
}

function addAcpUsage(a: AcpUsage | undefined, b: AcpUsage | undefined): AcpUsage | undefined {
  if (!a || !b) return a ?? b
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    ...(a.cacheReadTokens !== undefined || b.cacheReadTokens !== undefined
      ? { cacheReadTokens: (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0) }
      : {}),
    ...(a.cacheWriteTokens !== undefined || b.cacheWriteTokens !== undefined
      ? { cacheWriteTokens: (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0) }
      : {}),
    ...(a.thoughtTokens !== undefined || b.thoughtTokens !== undefined
      ? { thoughtTokens: (a.thoughtTokens ?? 0) + (b.thoughtTokens ?? 0) }
      : {}),
    totalTokens: a.totalTokens + b.totalTokens,
  }
}

function consumedSteerToUserMessage(steer: ConsumedTurnSteer): UserMessage {
  const content: UserMessage['content'] =
    typeof steer.content === 'string'
      ? steer.content
      : steer.content.map((b) =>
          b.type === 'text' ? { type: 'text' as const, text: b.text } : { type: 'image' as const, data: b.data, mimeType: b.mimeType },
        )
  return { role: 'user', content, timestamp: steer.timestamp }
}

const scopeSegmentToolCallId = (segmentIndex: number, toolCallId: string): string =>
  segmentIndex === 0 ? toolCallId : `seg${segmentIndex}:${toolCallId}`

/** Guarantee post-dispatch failures are non-retryable so `GenerationTask` never replays side-effectful prompts. */
export function formatNonRetryablePostDispatchError(err: unknown, redact: (s: string) => string): string {
  const code = err instanceof HelmxError ? err.code : 'acp_turn_failed'
  const raw = redact(errorMessageOf(err)).replace(/\s+/g, ' ').trim().slice(0, 300)
  const makeMsg = (detail: string) =>
    `ACP turn halted after side-effect dispatch [${code}] (automatic replay disabled; inspect workspace before continuing): ${detail}`
  const isRetryable = (msg: string) => isRetryableAssistantError({ stopReason: 'error', errorMessage: msg } as AssistantMessage)
  const candidate = makeMsg(raw)
  if (!isRetryable(candidate)) return candidate
  const softened = makeMsg(raw.replace(/\bterminated\b/gi, 'halted').replace(/\btimeout\b/gi, 'inactivity_limit'))
  if (!isRetryable(softened)) return softened
  const safeCode = code.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/timeout/gi, 'inactivity')
  const fallback = `ACP turn halted after side-effect dispatch [${safeCode}] (automatic replay disabled; inspect workspace and run Continue manually)`
  return isRetryable(fallback)
    ? 'ACP turn halted after side-effect dispatch (automatic replay disabled; inspect workspace and run Continue manually)'
    : fallback
}

const occupancyFields = (occ: AcpContextOccupancy | undefined): { contextUsed?: number; contextSize?: number } =>
  occ ? { contextUsed: occ.used, ...(occ.size !== undefined ? { contextSize: occ.size } : {}) } : {}

function stripBindingOccupancy(binding: AcpBindingSummary, clearSize: boolean): AcpBindingSummary {
  const next: AcpBindingSummary = { ...binding }
  delete next.contextUsed
  if (clearSize) delete next.contextSize
  return next
}

function isConversationReadOnly(ctx: Pick<HelmxPluginContext, 'consume'>, conversationId: number): boolean {
  if (typeof ctx.consume !== 'function') return false
  for (const provider of ctx.consume<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID)) {
    if (typeof provider.impl?.assertActionAllowed !== 'function') continue
    try {
      provider.impl.assertActionAllowed({
        conversationId,
        pluginId: ACP_PLUGIN_ID,
        actionId: 'read_only_probe',
        idempotent: false,
        surface: 'run_action',
      })
    } catch (err: unknown) {
      if (err instanceof HelmxError && err.code === 'action_read_only_violation') return true
      if (isConversationNotFoundError(err)) return false
      return true
    }
  }
  return false
}

function resolvePermittedMcpManifests(ctx: Pick<HelmxPluginContext, 'host'>, allowActions: readonly string[]): McpProjectableAction[] {
  if (allowActions.length === 0 || typeof ctx.host.listActions !== 'function') return []
  const allowSet = new Set(allowActions)
  return ctx.host
    .listActions()
    .filter((m) => (m.visibility === undefined || m.visibility === 'public') && allowSet.has(`${m.pluginId}.${m.id}`))
    .sort((a, b) => compareCodeUnit(`${a.pluginId}.${a.id}`, `${b.pluginId}.${b.id}`))
}

async function collectExternalAgentContext(params: {
  readonly ctx: Pick<HelmxPluginContext, 'consume' | 'host'>
  readonly conversation: ConversationSummary | undefined
  readonly nodeId: string
  readonly cwd: string
  readonly isTopLevel: boolean
  readonly readOnly: boolean
  readonly slot: AcpSessionSlot
  readonly allowActions: readonly string[]
  readonly signal?: AbortSignal
}): Promise<{
  readonly sessionOpen: ResolvedExternalAgentContextContribution[]
  readonly turnConstraint: ResolvedExternalAgentContextContribution[]
}> {
  const sessionOpen: ResolvedExternalAgentContextContribution[] = []
  const turnConstraint: ResolvedExternalAgentContextContribution[] = []
  if (typeof params.ctx.consume !== 'function' || !params.conversation) return { sessionOpen, turnConstraint }
  const providers = params.ctx.consume<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID)
  if (providers.length === 0) return { sessionOpen, turnConstraint }

  const mcpConnected = params.slot.mcpStatus === 'mounted'
  const input: ExternalAgentContextInput = {
    conversation: params.conversation,
    nodeId: params.nodeId,
    cwd: params.cwd,
    isTopLevel: params.isTopLevel,
    readOnly: params.readOnly,
    mcp: createExternalMcpActionToolResolver(
      mcpConnected ? resolvePermittedMcpManifests(params.ctx, params.allowActions) : [],
      mcpConnected,
    ),
    ...(params.signal !== undefined ? { signal: params.signal } : {}),
  }
  const checkAborted = () => {
    if (params.signal?.aborted) {
      throw new HelmxError('aborted', `ACP external context collection aborted for conversation ${params.conversation!.id}`, 499)
    }
  }

  for (const provider of providers) {
    checkAborted()
    if (typeof provider.impl?.buildContext !== 'function') continue
    let items: readonly ExternalAgentContextContribution[]
    try {
      items = await provider.impl.buildContext(input)
    } catch (err: unknown) {
      if (params.signal?.aborted || (err instanceof HelmxError && err.code === 'aborted')) throw err
      const detail = params.ctx.host.redact(errorMessageOf(err)).replace(/\s+/g, ' ').trim().slice(0, 300)
      process.stderr.write(`[builtin:acp] external-agent-context provider '${provider.pluginId}' failed: ${detail}\n`)
      continue
    }
    if (!Array.isArray(items)) continue
    for (const item of items) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || item.id.trim() === '' || typeof item.text !== 'string') continue
      if (item.scope !== 'session_open' && item.scope !== 'turn_constraint') continue
      const resolved: ResolvedExternalAgentContextContribution = {
        pluginId: provider.pluginId,
        id: item.id,
        ...(typeof item.priority === 'number' && Number.isFinite(item.priority) ? { priority: item.priority } : {}),
        ...(item.coversReadOnly === true ? { coversReadOnly: true } : {}),
        text: item.text,
      }
      ;(item.scope === 'session_open' ? sessionOpen : turnConstraint).push(resolved)
    }
  }
  checkAborted()
  return { sessionOpen, turnConstraint }
}

async function resolveProfileSystemPrompt(
  ctx: Pick<HelmxPluginContext, 'host'>,
  profileId: string,
  systemSections: ReadonlyMap<string, string>,
): Promise<string | undefined> {
  if (typeof ctx.host.profiles?.getSystem === 'function') {
    try {
      const text = await ctx.host.profiles.getSystem(profileId)
      if (typeof text === 'string' && text.trim() !== '') return text.trim()
    } catch {
      // Missing SYSTEM.md or unwired profiles port: fall back cleanly.
    }
  }
  if (typeof ctx.host.profiles?.get === 'function') {
    try {
      const inlinePrompt = (await ctx.host.profiles.get(profileId) as { systemPrompt?: unknown } | undefined)?.systemPrompt
      if (typeof inlinePrompt === 'string' && inlinePrompt.trim() !== '') return inlinePrompt.trim()
    } catch {
      // Ignore profile lookup failures.
    }
  }
  const sectionPrompt = systemSections.get('profile.system')?.trim()
  return sectionPrompt || undefined
}

function createTurnStreamEmitter(
  stream: AssistantMessageEventStream,
  partial: AssistantMessage,
  redact: (s: string) => string,
) {
  let thinkingBlockIdx: number | undefined
  let textBlockIdx: number | undefined
  const toolAnchorById = new Map<string, number>()

  const closeThinking = (): void => {
    if (thinkingBlockIdx === undefined) return
    const block = partial.content[thinkingBlockIdx] as ThinkingContent
    stream.push({ type: 'thinking_end', contentIndex: thinkingBlockIdx, content: block.thinking, partial })
    thinkingBlockIdx = undefined
  }
  const closeText = (): void => {
    if (textBlockIdx === undefined) return
    const block = partial.content[textBlockIdx] as TextContent
    stream.push({ type: 'text_end', contentIndex: textBlockIdx, content: block.text, partial })
    textBlockIdx = undefined
  }

  return {
    closeAll(): void {
      closeThinking()
      closeText()
    },
    pushThinking(rawDelta: string): void {
      const delta = redact(rawDelta)
      if (delta === '') return
      closeText()
      if (thinkingBlockIdx === undefined) {
        thinkingBlockIdx = partial.content.length
        partial.content.push({ type: 'thinking', thinking: '' })
        stream.push({ type: 'thinking_start', contentIndex: thinkingBlockIdx, partial })
      }
      ;(partial.content[thinkingBlockIdx] as ThinkingContent).thinking += delta
      stream.push({ type: 'thinking_delta', contentIndex: thinkingBlockIdx, delta, partial })
    },
    pushText(rawDelta: string): void {
      const delta = redact(rawDelta)
      if (delta === '') return
      closeThinking()
      if (textBlockIdx === undefined) {
        textBlockIdx = partial.content.length
        partial.content.push({ type: 'text', text: '' })
        stream.push({ type: 'text_start', contentIndex: textBlockIdx, partial })
      }
      ;(partial.content[textBlockIdx] as TextContent).text += delta
      stream.push({ type: 'text_delta', contentIndex: textBlockIdx, delta, partial })
    },
    anchorToolCall(scopedToolCallId: string): number {
      const existing = toolAnchorById.get(scopedToolCallId)
      if (existing !== undefined) return existing
      closeThinking()
      closeText()
      const idx = partial.content.length
      toolAnchorById.set(scopedToolCallId, idx)
      return idx
    },
  }
}

/** Encapsulates sessionDoc/turnsDoc/runtimeDoc mutations, occupancy invalidation, fork inheritance, and LLM switchback handover. */
class AcpSessionDocHelper {
  readonly forkInheritedIds = new Set<number>()
  readonly volatileHandover = new Map<number, Map<string, number>>()
  readonly activeTurnOccupancyHandlers = new Map<number, (occupancy: AcpContextOccupancy) => void>()

  constructor(
    private readonly ctx: HelmxPluginContext,
    private readonly pool: AcpProcessPool,
    private readonly turnsDoc: PluginSessionDocHandle<AcpTurnsSessionDoc | null>,
    private readonly runtimeDoc: PluginSessionDocHandle<AcpSessionRuntimeDoc | null>,
  ) {}

  writeTurnsDoc(conversationId: number, doc: AcpTurnsSessionDoc): void {
    this.turnsDoc.set(conversationId, compactAcpTurnsDoc(doc))
  }

  mutateTurnsDoc(conversationId: number, updater: (prev: AcpTurnsSessionDoc | null) => AcpTurnsSessionDoc | undefined, compact = false): void {
    let needsFlush = false
    ignoreConversationNotFound(() => {
      const next = updater(this.turnsDoc.get(conversationId))
      if (!next) return
      if (compact) this.writeTurnsDoc(conversationId, next)
      else this.turnsDoc.set(conversationId, next)
      needsFlush = true
    })
    if (needsFlush) void this.turnsDoc.flush().catch(() => {})
  }

  setRuntimeState(
    conversationId: number,
    info: {
      agentId: string
      agentName: string
      nodeId: string
      cwd: string
      processState: AcpProcessState
      mcpStatus: AcpMcpStatus
      contextUsed?: number
      contextSize?: number
      activeTurn: AcpTurnTrace | null
    },
  ): void {
    try {
      this.runtimeDoc.set(conversationId, compactAcpRuntimeDoc({ ...info, updatedAt: Date.now() }))
    } catch {
      // Ignore transient doc update errors during shutdown/delete.
    }
  }

  clearStaleRuntimeOccupancy(conversationId: number, clearSize: boolean): void {
    ignoreConversationNotFound(() => {
      const prev = this.runtimeDoc.get(conversationId)
      if (!prev || (prev.contextUsed === undefined && (!clearSize || prev.contextSize === undefined))) return
      const next: AcpSessionRuntimeDoc = { ...prev, updatedAt: Date.now() }
      delete next.contextUsed
      if (clearSize) delete next.contextSize
      this.runtimeDoc.set(conversationId, next)
    })
  }

  invalidateConversationContextOccupancy(conversationId: number, opts: { clearSize: boolean }): void {
    const slot = this.pool.getConversationSlot(conversationId)
    if (slot) slot.contextOccupancy = undefined
    this.clearStaleRuntimeOccupancy(conversationId, opts.clearSize)
    this.mutateTurnsDoc(conversationId, (prev) => {
      const b = prev?.lastBinding
      if (!prev || !b || (b.contextUsed === undefined && (!opts.clearSize || b.contextSize === undefined))) return undefined
      return { ...prev, lastBinding: { ...stripBindingOccupancy(b, opts.clearSize), updatedAt: Date.now() } }
    })
  }

  attachAssistantEntryId(conversationId: number, turnId: string, entryId: string): void {
    this.mutateTurnsDoc(
      conversationId,
      (prev) => {
        if (!prev?.turns.length) return undefined
        const idx = prev.turns.findIndex((t) => t.turnId === turnId)
        if (idx === -1 || prev.turns[idx]!.assistantEntryId === entryId) return undefined
        return { ...prev, turns: prev.turns.map((t, i) => (i === idx ? { ...t, assistantEntryId: entryId } : t)) }
      },
      true,
    )
  }

  handleConversationReset(conversationId: number): void {
    this.forkInheritedIds.add(conversationId)
    this.volatileHandover.delete(conversationId)
    const slot = this.pool.getConversationSlot(conversationId)
    if (slot) slot.contextOccupancy = undefined
    this.clearStaleRuntimeOccupancy(conversationId, true)
    this.mutateTurnsDoc(conversationId, (prev) => {
      if (!prev) return undefined
      const hadOccupancy = prev.lastBinding?.contextUsed !== undefined || prev.lastBinding?.contextSize !== undefined
      if (prev.turns.length === 0 && !hadOccupancy) return undefined
      const nextBinding = prev.lastBinding ? { ...stripBindingOccupancy(prev.lastBinding, true), updatedAt: Date.now() } : undefined
      return { turns: [], ...(nextBinding ? { lastBinding: nextBinding } : {}) }
    })
  }

  handleConversationRewind(conversationId: number, omittedEntryIds: readonly string[]): void {
    const slot = this.pool.getConversationSlot(conversationId)
    if (slot) slot.contextOccupancy = undefined
    this.clearStaleRuntimeOccupancy(conversationId, false)
    const omittedSet = new Set(omittedEntryIds)
    this.mutateTurnsDoc(conversationId, (prev) => {
      if (!prev) return undefined
      const nextTurns = omittedSet.size > 0 ? prev.turns.filter((t) => !t.assistantEntryId || !omittedSet.has(t.assistantEntryId)) : prev.turns
      if (nextTurns.length === prev.turns.length && prev.lastBinding?.contextUsed === undefined) return undefined
      const nextBinding = prev.lastBinding ? { ...stripBindingOccupancy(prev.lastBinding, false), updatedAt: Date.now() } : undefined
      return { turns: nextTurns, ...(nextBinding ? { lastBinding: nextBinding } : {}) }
    })
  }

  async inheritForkedTurns(childId: number, sourceId: number, forkEntryId?: number): Promise<void> {
    if (childId === sourceId || this.forkInheritedIds.has(childId)) return
    const existingChild = ignoreConversationNotFound(() => this.turnsDoc.get(childId))
    if (existingChild && (existingChild.turns.length > 0 || existingChild.lastBinding !== undefined)) {
      this.forkInheritedIds.add(childId)
      return
    }
    const sourceDoc = ignoreConversationNotFound(() => this.turnsDoc.get(sourceId))
    this.forkInheritedIds.add(childId)
    if (!sourceDoc?.turns.length) return

    const eligible =
      forkEntryId !== undefined && Number.isFinite(forkEntryId)
        ? sourceDoc.turns.filter((t) => {
            const parsed = t.assistantEntryId !== undefined ? Number(t.assistantEntryId) : Number.NaN
            return Number.isFinite(parsed) && parsed <= forkEntryId
          })
        : sourceDoc.turns
    if (eligible.length === 0) return

    const clonedTurns = structuredClone(eligible.slice(-ACP_TURNS_MAX_ARCHIVED)).map(({ llmHandedOverAt: _, ...rest }): AcpTurnTrace => rest)
    let wrote = false
    ignoreConversationNotFound(() => {
      this.writeTurnsDoc(childId, { turns: clonedTurns })
      wrote = true
    })
    if (wrote) await ignoreConversationNotFound(this.turnsDoc.flush()).catch(() => {})
  }

  forgetConversation(conversationId: number): void {
    this.forkInheritedIds.delete(conversationId)
    this.volatileHandover.delete(conversationId)
  }

  async archiveTurnDoc(conversationId: number, trace: AcpTurnTrace, bindingSummary?: AcpBindingSummary): Promise<void> {
    try {
      const existing = this.turnsDoc.get(conversationId)
      const lastBinding = bindingSummary ?? existing?.lastBinding
      this.writeTurnsDoc(conversationId, {
        turns: [...(existing?.turns ?? []), trace].slice(-ACP_TURNS_MAX_ARCHIVED),
        ...(lastBinding !== undefined ? { lastBinding } : {}),
      })
      await this.turnsDoc.flush()
    } catch {
      // Best-effort persistence on teardown.
    }
  }

  makeSlotOccupancyObserver(
    conversationId: number,
    meta: {
      agentId: string
      agentName: string
      nodeId: string
      cwd: string
      getSlot: () => AcpSessionSlot | undefined
      fallbackMcpStatus: AcpMcpStatus
      onObserve?: (occupancy: AcpContextOccupancy) => void
    },
  ): (occupancy: AcpContextOccupancy) => void {
    return (occupancy) => {
      meta.onObserve?.(occupancy)
      const activeHandler = this.activeTurnOccupancyHandlers.get(conversationId)
      if (activeHandler) {
        activeHandler(occupancy)
        return
      }
      const currentSlot = meta.getSlot()
      const processState: AcpProcessState = !currentSlot
        ? 'running'
        : currentSlot.transport.isClosed
          ? 'standby'
          : currentSlot.status === 'idle'
            ? 'warm'
            : currentSlot.status
      this.setRuntimeState(conversationId, {
        agentId: meta.agentId,
        agentName: meta.agentName,
        nodeId: meta.nodeId,
        cwd: meta.cwd,
        processState,
        mcpStatus: currentSlot?.mcpStatus ?? meta.fallbackMcpStatus,
        ...occupancyFields(occupancy),
        activeTurn: null,
      })
      this.mutateTurnsDoc(
        conversationId,
        (existing) => {
          if (!existing?.lastBinding || existing.lastBinding.agentId !== meta.agentId) return undefined
          const nextBinding: AcpBindingSummary = { ...existing.lastBinding, ...occupancyFields(occupancy), updatedAt: Date.now() }
          if (occupancy.size === undefined) delete nextBinding.contextSize
          return { ...existing, lastBinding: nextBinding }
        },
        true,
      )
    }
  }

  handleSlotClosed(slot: AcpSessionSlot): void {
    if (slot.conversationId === undefined || this.activeTurnOccupancyHandlers.has(slot.conversationId)) return
    let prev: AcpSessionRuntimeDoc | null
    try {
      prev = this.runtimeDoc.get(slot.conversationId)
    } catch {
      return
    }
    if (!prev || prev.agentId !== slot.agentId) return
    const occ = slot.contextOccupancy
    const contextUsed = occ?.used ?? prev.contextUsed
    const contextSize = occ !== undefined ? occ.size : prev.contextSize
    this.setRuntimeState(slot.conversationId, {
      agentId: prev.agentId,
      agentName: prev.agentName,
      nodeId: prev.nodeId,
      cwd: prev.cwd,
      processState: 'standby',
      mcpStatus: slot.mcpStatus ?? prev.mcpStatus,
      ...(contextUsed !== undefined ? { contextUsed } : {}),
      ...(contextSize !== undefined ? { contextSize } : {}),
      activeTurn: null,
    })
  }

  async emitConversationNotice(conversationId: number, level: 'info' | 'warning', title: string, body: string): Promise<void> {
    try {
      await this.ctx.host.emitEvent('notification', {
        type: 'notification',
        level,
        title,
        body: this.ctx.host.redact(body),
        conversationId,
      })
    } catch {
      // Best-effort user notification.
    }
  }

  buildBeforeTurnHandoffSection(conversationId: number, conversation: ConversationSummary): string | undefined {
    const turns = ignoreConversationNotFound(() => this.turnsDoc.get(conversationId))?.turns ?? []
    const volatile = this.volatileHandover.get(conversationId)
    if (volatile) {
      const archived = new Set(turns.map((t) => t.turnId))
      for (const turnId of volatile.keys()) if (!archived.has(turnId)) volatile.delete(turnId)
      if (volatile.size === 0) this.volatileHandover.delete(conversationId)
    }
    const handedTo = (turn: AcpTurnTrace) => turn.llmHandedOverAt ?? this.volatileHandover.get(conversationId)?.get(turn.turnId)
    const carried = turns.filter((t) => handedTo(t) === conversation.completionSeq)
    const fresh = turns.filter((t) => handedTo(t) === undefined)
    if (fresh.length > 0) this.recordHandover(conversationId, fresh, conversation.completionSeq)
    const handed = [...carried, ...fresh]
    return handed.length === 0 ? undefined : buildAcpWorkspaceHandoffSummary(handed, (s) => this.ctx.host.redact(s))
  }

  private recordHandover(conversationId: number, turns: readonly AcpTurnTrace[], runSeq: number): void {
    let full = false
    try {
      ignoreConversationNotFound(() => {
        const doc = this.turnsDoc.get(conversationId)
        if (!doc) return
        const ids = new Set(turns.map((t) => t.turnId))
        this.turnsDoc.set(conversationId, {
          ...doc,
          turns: doc.turns.map((t): AcpTurnTrace => (ids.has(t.turnId) ? { ...t, llmHandedOverAt: runSeq } : t)),
        })
        void this.turnsDoc.flush().catch(() => {})
      })
    } catch (error) {
      if (!(error instanceof HelmxError && error.code === 'plugin_doc_too_large')) {
        void this.emitConversationNotice(
          conversationId,
          'warning',
          'ACP 交接标记未能记录',
          `工作区摘要已交付，但归档写入失败，之后的回合可能再收到一次：${errorMessageOf(error)}`,
        )
        return
      }
      full = true
    }
    if (!full) return
    const volatile = this.volatileHandover.get(conversationId) ?? new Map<string, number>()
    for (const turn of turns) volatile.set(turn.turnId, runSeq)
    this.volatileHandover.set(conversationId, volatile)
  }
}

export function createAcpProvider(deps: AcpProviderDeps): AcpProviderHandle {
  const { ctx, pool, getAgents, getAgent, sessionDoc, turnsDoc, runtimeDoc, resolveTurnRequest } = deps
  const docs = new AcpSessionDocHelper(ctx, pool, turnsDoc, runtimeDoc)
  let cachedModels: PiAcpModel[] = projectAcpModels(getAgents())
  const dispatchedTaskIds = new Set<number>()

  const syncModels = (): PiAcpModel[] => (cachedModels = projectAcpModels(getAgents()))
  const recordDispatchedTask = (taskId: number): void => {
    if (dispatchedTaskIds.has(taskId)) return
    if (dispatchedTaskIds.size >= MAX_DISPATCHED_TASK_IDS) {
      const oldest = dispatchedTaskIds.values().next().value
      if (oldest !== undefined) dispatchedTaskIds.delete(oldest)
    }
    dispatchedTaskIds.add(taskId)
  }

  const startTurnStream = (model: Model<string>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream => {
    const turnCtx = resolveTurnRequest(options?.signal)
    if (turnCtx === undefined) {
      throw new HelmxError(
        'acp_stateless_completion_unsupported',
        `Model '${ACP_PROVIDER_ID}/${model.id}' is a stateful external ACP agent and does not support stateless single-shot completion`,
        409,
        { provider: ACP_PROVIDER_ID, modelId: model.id },
      )
    }
    const stream = createAssistantMessageEventStream()
    void runConversationTurn(stream, model, context, turnCtx, options)
    return stream
  }

  const runConversationTurn = async (
    stream: AssistantMessageEventStream,
    model: Model<string>,
    context: TranscriptContext,
    turnCtx: TurnRequestContext,
    options?: SimpleStreamOptions,
  ): Promise<void> => {
    const startedAt = Date.now()
    const conversationId = turnCtx.conversationId
    const turnId = `acp_turn_${conversationId}_${turnCtx.taskId}_${turnCtx.attempt}`
    const canonicalModelRef = `${ACP_PROVIDER_ID}/${model.id}`
    const supportsEffort = model.reasoning || model.id.endsWith(`/${ACP_DEFAULT_MODEL_SEGMENT}`)
    const requestedEffort = typeof options?.reasoning === 'string' && supportsEffort ? options.reasoning : undefined
    const redact = (s: string) => ctx.host.redact(s)

    const partial: AssistantMessage = {
      role: 'assistant',
      content: [],
      api: model.api,
      provider: ACP_PROVIDER_ID,
      model: model.id,
      responseId: turnId,
      usage: zeroUsage(),
      stopReason: 'pending',
      timestamp: startedAt,
    }
    const emitter = createTurnStreamEmitter(stream, partial, redact)

    // Non-replay guard: block automatic replay once `session/prompt` was already dispatched for this `taskId`.
    if (dispatchedTaskIds.has(turnCtx.taskId)) {
      partial.stopReason = 'error'
      partial.errorMessage = `ACP side-effect replay blocked for task ${turnCtx.taskId}: previous attempt already dispatched session/prompt; inspect workspace and run Continue manually`
      stream.push({ type: 'error', reason: 'error', error: partial })
      stream.end(partial)
      return
    }

    const releaseInFlight = pool.trackInFlight(turnId)
    let promptDispatched = false
    let activeSlot: AcpSessionSlot | undefined
    let activeTrace: AcpTurnTrace | undefined
    let bindingBeforePrompt: AcpConversationBinding | null = null
    let bindingWrittenInFlight = false
    let resolvedAgent: AcpAgentConfig | undefined
    let resolvedMcpStatus: AcpMcpStatus = 'unsupported'
    let mcpAllowKey = ''
    let openedFreshSession = false
    let latestObservedOccupancy: AcpContextOccupancy | undefined

    let priorSegmentToolSteps: ExternalTurnToolStep[] = []
    let latestSegmentRawToolCalls: readonly AcpRawToolCallState[] = []
    let currentSegmentIndex = 0
    let accumulatedUsage: AcpUsage | undefined
    const steeredInputs: ExternalTurnSteeredInput[] = []
    const consumedSteerUsers: UserMessage[] = []
    let activeSteerCancelController: AbortController | undefined
    let unsubscribeSteer: (() => void) | undefined

    const buildSegmentToolSteps = (
      segIndex: number,
      rawCalls: readonly AcpRawToolCallState[],
      nodeId: string,
      markRunningAsError = false,
    ): ExternalTurnToolStep[] => {
      const now = Date.now()
      return rawCalls
        .slice(-MAX_STORED_TOOL_CALLS_PER_TURN)
        .flatMap((tc) => {
          const scopedId = scopeSegmentToolCallId(segIndex, tc.toolCallId)
          const steps = normalizeAcpToolCallSteps(scopedId === tc.toolCallId ? tc : { ...tc, toolCallId: scopedId }, {
            afterContentIndex: emitter.anchorToolCall(scopedId),
            nodeId,
            redact,
          })
          return markRunningAsError
            ? steps.map((s) =>
                s.status === 'running'
                  ? { ...s, status: 'error' as const, isError: true, endedAt: now, ...(s.startedAt !== undefined ? { durationMs: Math.max(0, now - s.startedAt) } : {}) }
                  : s,
              )
            : steps
        })
        .slice(-MAX_STORED_TOOL_CALLS_PER_TURN)
    }

    try {
      // === Phase 1: Resolve agent/model, route session, open/claim slot & build initial prompt ===
      const parsedModel = parseAcpModelId(model.id)
      if (!parsedModel) {
        throw new HelmxError('acp_model_not_allowed', `Invalid ACP model reference '${canonicalModelRef}'`, 400, { model: canonicalModelRef })
      }
      const agent = getAgent(parsedModel.agentId)
      if (!agent) throw new HelmxError('acp_agent_not_found', `ACP agent '${parsedModel.agentId}' is not configured`, 404, { agentId: parsedModel.agentId })
      if (!agent.enabled) throw new HelmxError('acp_agent_disabled', `ACP agent '${parsedModel.agentId}' is disabled`, 409, { agentId: parsedModel.agentId })
      resolvedAgent = agent

      const { modelOption, thinkingLevel: initialThinkingLevel, isSyntheticDefault } = resolveAgentModelAndThinking(
        agent,
        parsedModel.upstreamModelId,
        requestedEffort,
      )
      let currentThinkingLevel = initialThinkingLevel
      if (currentThinkingLevel !== undefined) partial.providerThinkingLevel = currentThinkingLevel

      const readLatestConv = (): ConversationSummary | undefined => {
        if (typeof ctx.host.getConversation !== 'function') return undefined
        try {
          return ignoreConversationNotFound(() => ctx.host.getConversation(conversationId))
        } catch {
          return undefined
        }
      }

      // Strict location rule: existing conversations ALWAYS execute on `(turnCtx.nodeId, turnCtx.cwd)`.
      const { nodeId, cwd } = turnCtx
      const isTopLevel = turnCtx.parentConversationId === undefined
      const enableFormElicitation = isTopLevel && (readLatestConv()?.ownedBy ?? 'human') === 'human'
      const slotExecId = conversationSlotExecutionId(conversationId)

      const nonSystem = extractNonSystemMessages(context.messages)
      const systemSections = extractSystemSections(context.messages)
      const readOnlyActive = isConversationReadOnly(ctx, conversationId)
      bindingBeforePrompt = sessionDoc.get(conversationId)
      const archivedTurnsForHandoff = ignoreConversationNotFound(() => turnsDoc.get(conversationId))?.turns

      const buildHandoff = (prior: readonly NonSystemMessage[]) =>
        buildConversationHistoryHandoff(prior, ACP_HANDOFF_BUDGET_BYTES, {
          ...(archivedTurnsForHandoff?.length ? { archivedTurns: archivedTurnsForHandoff } : {}),
          redact,
        })

      const mcpPlan = await pool.resolveConversationMcpPlan({ conversationId, profileId: turnCtx.profileId, nodeId, isTopLevel })
      mcpAllowKey = mcpPlan.allowActionsKey
      const fallbackMcpStatus: AcpMcpStatus = mcpPlan.hubUrlMissing ? 'hub_url_missing' : 'unsupported'

      const buildExternalPromptContext = async (targetSlot: AcpSessionSlot, includeSessionOpen: boolean, readOnly: boolean) => {
        const collected = await collectExternalAgentContext({
          ctx,
          conversation: readLatestConv(),
          nodeId,
          cwd,
          isTopLevel,
          readOnly,
          slot: targetSlot,
          allowActions: mcpPlan.allowActions,
          signal: options?.signal,
        })
        const sessionContextPrefix = includeSessionOpen
          ? buildAcpSessionContextPrefix({
              profileSystemPrompt: await resolveProfileSystemPrompt(ctx, turnCtx.profileId, systemSections),
              contributions: collected.sessionOpen,
              redact,
            })
          : undefined
        const turnConstraint = buildAcpTurnConstraints({ contributions: collected.turnConstraint, readOnly, redact })
        return {
          ...(sessionContextPrefix !== undefined ? { sessionContextPrefix } : {}),
          ...(turnConstraint !== undefined ? { turnConstraint } : {}),
        }
      }

      let existingSlot = pool.getConversationSlot(conversationId)
      if (existingSlot?.transport.isClosed) {
        pool.destroySlot(existingSlot)
        existingSlot = undefined
      }

      const hasWarmSlot =
        existingSlot !== undefined &&
        bindingBeforePrompt !== null &&
        existingSlot.acpSessionId === bindingBeforePrompt.acpSessionId &&
        existingSlot.agentId === agent.id &&
        existingSlot.nodeId === nodeId &&
        existingSlot.cwd === cwd &&
        existingSlot.allowActionsKey === mcpAllowKey

      const route = decideAcpTurnRoute({
        binding: bindingBeforePrompt,
        hasWarmSlot,
        agentId: agent.id,
        nodeId,
        cwd,
        mcpAllowKey,
        nonSystem,
      })

      const openConversationSlot = async (resumeBinding?: AcpConversationBinding): Promise<AcpSessionSlot> => {
        if (!resumeBinding) {
          openedFreshSession = true
          latestObservedOccupancy = undefined
          docs.clearStaleRuntimeOccupancy(conversationId, true)
        }
        if (existingSlot) {
          pool.destroySlot(existingSlot)
          existingSlot = undefined
        }
        const slotRef: { current?: AcpSessionSlot } = {}
        const onContextOccupancyUpdate = docs.makeSlotOccupancyObserver(conversationId, {
          agentId: agent.id,
          agentName: agent.name,
          nodeId,
          cwd,
          getSlot: () => slotRef.current,
          fallbackMcpStatus,
          onObserve: (occ) => {
            latestObservedOccupancy = occ
          },
        })
        const minted = pool.mintConversationMcpSpec(conversationId, nodeId, mcpPlan)
        const baseOpts = {
          agent,
          executionId: slotExecId,
          conversationId,
          parentConversationId: conversationId,
          nodeId,
          cwd,
          modelOption,
          thinkingLevel: currentThinkingLevel,
          isSyntheticDefault,
          dedicated: false,
          mcpServers: minted.mcpServers,
          hubUrlMissing: mcpPlan.hubUrlMissing,
          ...(minted.tokenHandle !== undefined ? { tokenHandle: minted.tokenHandle } : {}),
          allowActionsKey: mcpAllowKey,
          hadExtraMcpActions: mcpPlan.hadExtraMcpActions,
          enableFormElicitation,
          onContextOccupancyUpdate,
          signal: options?.signal,
        }
        const opened = resumeBinding
          ? await pool.openColdResumedSlot({ ...baseOpts, acpSessionId: resumeBinding.acpSessionId })
          : await pool.openFreshSlot(baseOpts)
        slotRef.current = opened
        return opened
      }

      const buildFreshPromptBlocks = async (
        targetSlot: AcpSessionSlot,
        users: UserMessage[],
        prior: readonly NonSystemMessage[],
        includeSessionOpen: boolean,
        interruptionNotice?: string,
      ) => {
        const ext = await buildExternalPromptContext(targetSlot, includeSessionOpen, readOnlyActive)
        return buildAcpPromptBlocksFromUsers(users, {
          supportsImages: targetSlot.initInfo.supportsImages,
          ...ext,
          ...(includeSessionOpen || interruptionNotice ? { handoffPrefix: prior.length > 0 ? buildHandoff(prior) : undefined } : {}),
          ...(interruptionNotice ? { interruptionNotice } : {}),
        })
      }

      let slot: AcpSessionSlot
      let currentSegmentUsers: UserMessage[]
      let promptBlocks: Array<Record<string, unknown>>
      let recoveredViaCrashResume = false

      if (route.kind === 'incremental_warm') {
        slot = existingSlot!
        activeSlot = slot
        pool.claimWarmSlot(slot)
        const warmSlot = slot
        warmSlot.onContextOccupancyUpdate = docs.makeSlotOccupancyObserver(conversationId, {
          agentId: agent.id,
          agentName: agent.name,
          nodeId,
          cwd,
          getSlot: () => warmSlot,
          fallbackMcpStatus,
          onObserve: (occ) => {
            latestObservedOccupancy = occ
          },
        })
        await pool.applyModelAndThinking(slot, modelOption, currentThinkingLevel, options?.signal, isSyntheticDefault)
        currentSegmentUsers = route.tailUsers
        promptBlocks = await buildFreshPromptBlocks(slot, route.tailUsers, [], false)
      } else if (route.kind === 'incremental_cold_resume') {
        try {
          slot = await openConversationSlot(bindingBeforePrompt!)
          activeSlot = slot
          currentSegmentUsers = route.tailUsers
          promptBlocks = await buildFreshPromptBlocks(slot, route.tailUsers, [], false)
        } catch (err) {
          if (!(err instanceof HelmxError && err.code === 'acp_session_unresumable')) throw err
          slot = await openConversationSlot()
          activeSlot = slot
          currentSegmentUsers = route.tailUsers
          promptBlocks = await buildFreshPromptBlocks(slot, route.tailUsers, nonSystem.slice(0, nonSystem.length - route.tailUsers.length), true)
          await docs.emitConversationNotice(
            conversationId,
            'info',
            `ACP 会话已重建（${agent.name}）`,
            '该 ACP 代理会话已失效或无法跨进程恢复，已基于当前会话历史重建新进程会话。',
          )
        }
      } else if (route.kind === 'unresumable_rebuild') {
        slot = await openConversationSlot()
        activeSlot = slot
        currentSegmentUsers = route.currentUsers
        promptBlocks = await buildFreshPromptBlocks(slot, route.currentUsers, route.prior, true)
        await docs.emitConversationNotice(
          conversationId,
          'info',
          `ACP 会话已重建（${agent.name}）`,
          '该 ACP 代理不支持跨进程恢复，已基于当前会话历史重建新进程会话。',
        )
      } else if (route.kind === 'crash_recovery') {
        if (route.canAttemptColdResume && bindingBeforePrompt !== null) {
          try {
            slot = await openConversationSlot(bindingBeforePrompt)
            recoveredViaCrashResume = true
          } catch (err) {
            if (options?.signal?.aborted || (err instanceof HelmxError && err.code === 'aborted')) throw err
            slot = await openConversationSlot()
          }
        } else {
          slot = await openConversationSlot()
        }
        activeSlot = slot
        currentSegmentUsers = recoveredViaCrashResume && route.prefixMatched ? route.tailUsers : route.currentUsers
        const ext = await buildExternalPromptContext(slot, openedFreshSession, readOnlyActive)
        promptBlocks = buildAcpPromptBlocksFromUsers(currentSegmentUsers, {
          supportsImages: slot.initInfo.supportsImages,
          ...ext,
          ...(!recoveredViaCrashResume ? { handoffPrefix: buildHandoff(route.prior) } : {}),
          interruptionNotice: INTERRUPTION_RECOVERY_NOTICE,
        })
        await docs.emitConversationNotice(
          conversationId,
          'warning',
          `ACP 中断恢复（${agent.name}）`,
          recoveredViaCrashResume
            ? '检测到上次 ACP 回合在执行中意外中断，已尝试冷恢复并附带中断核对提示。'
            : '检测到上次 ACP 回合在执行中意外中断，已基于当前会话历史重建新 ACP 会话。',
        )
      } else {
        slot = await openConversationSlot()
        activeSlot = slot
        currentSegmentUsers = route.currentUsers
        promptBlocks = await buildFreshPromptBlocks(slot, route.currentUsers, route.prior, true)
        if (route.reason === 'mcp_allow_changed' && route.prior.length > 0) {
          await docs.emitConversationNotice(
            conversationId,
            'info',
            `ACP 会话已重建（${agent.name}）`,
            'MCP 工具权限配置已变更，已重建 ACP 会话并交接近期对话历史以应用最新权限。',
          )
        }
      }

      activeSlot = slot
      await pool.syncReadOnlyMode(slot, readOnlyActive, options?.signal)
      resolvedMcpStatus = slot.mcpStatus ?? fallbackMcpStatus

      const makeBinding = (targetSlot: AcpSessionSlot, count: number, hash: string, inFlight: boolean): AcpConversationBinding => ({
        agentId: agent.id,
        acpSessionId: targetSlot.acpSessionId,
        nodeId,
        cwd,
        syncedNonSystemCount: count,
        syncedNonSystemHash: hash,
        mcpAllowKey,
        mcpStatus: resolvedMcpStatus,
        inFlight,
        resumable: targetSlot.initInfo.resumable,
        loadable: targetSlot.initInfo.loadable,
      })

      const keepSyncedPrefix =
        route.kind === 'incremental_warm' ||
        route.kind === 'incremental_cold_resume' ||
        (route.kind === 'crash_recovery' && recoveredViaCrashResume && route.prefixMatched)
      sessionDoc.set(
        conversationId,
        makeBinding(
          slot,
          keepSyncedPrefix ? (bindingBeforePrompt?.syncedNonSystemCount ?? 0) : 0,
          keepSyncedPrefix ? (bindingBeforePrompt?.syncedNonSystemHash ?? '') : '',
          true,
        ),
      )
      await sessionDoc.flush()
      bindingWrittenInFlight = true

      let initialOccupancy: AcpContextOccupancy | undefined = slot.contextOccupancy
      if (initialOccupancy === undefined && !openedFreshSession) {
        const prevB = turnsDoc.get(conversationId)?.lastBinding
        if (prevB && prevB.agentId === agent.id && prevB.contextUsed !== undefined) {
          initialOccupancy = prevB.contextSize !== undefined ? { used: prevB.contextUsed, size: prevB.contextSize } : { used: prevB.contextUsed }
        }
      }
      latestObservedOccupancy = initialOccupancy

      activeTrace = {
        turnId,
        taskId: turnCtx.taskId,
        attempt: turnCtx.attempt,
        assistantTimestamp: startedAt,
        toolSteps: [],
        agentId: agent.id,
        agentName: agent.name,
        model: canonicalModelRef,
        upstreamModelId: modelOption.id,
        ...(currentThinkingLevel !== undefined ? { thinkingLevel: currentThinkingLevel } : {}),
        nodeId,
        cwd,
        status: 'running',
        ...occupancyFields(initialOccupancy),
        mcpStatus: resolvedMcpStatus,
        startedAt,
        updatedAt: startedAt,
      }

      const publishLiveRuntime = (trace: AcpTurnTrace, processState: AcpProcessState, occupancy?: AcpContextOccupancy): void => {
        docs.setRuntimeState(conversationId, {
          agentId: agent.id,
          agentName: agent.name,
          nodeId,
          cwd,
          processState,
          mcpStatus: resolvedMcpStatus,
          ...occupancyFields(occupancy ?? slot.contextOccupancy ?? latestObservedOccupancy),
          activeTurn: trace,
        })
      }

      publishLiveRuntime(activeTrace, 'running', initialOccupancy)
      docs.activeTurnOccupancyHandlers.set(conversationId, (occupancy) => {
        latestObservedOccupancy = occupancy
        if (!activeTrace) return
        activeTrace = { ...activeTrace, ...occupancyFields(occupancy), updatedAt: Date.now() }
        if (occupancy.size === undefined) delete activeTrace.contextSize
        publishLiveRuntime(activeTrace, slot.status === 'awaiting_ask' ? 'awaiting_ask' : 'running', occupancy)
      })

      stream.push({ type: 'start', partial })

      // === Phase 2: Prompt & in-run steer relay loop ===
      let steerRelayCount = 0
      const triggerSteerCancelIfPossible = (): void => {
        if (options?.signal?.aborted || steerRelayCount >= MAX_STEER_RELAYS_PER_TURN) return
        if (activeSteerCancelController && !activeSteerCancelController.signal.aborted) activeSteerCancelController.abort()
      }
      unsubscribeSteer = turnCtx.onSteerAvailable?.(triggerSteerCancelIfPossible)

      while (true) {
        const segIndex = currentSegmentIndex
        const segSlot = slot
        const segmentSteerCancel = new AbortController()
        activeSteerCancelController = segmentSteerCancel
        let sawTextChunksInSegment = false
        let segmentText = ''
        latestSegmentRawToolCalls = []

        const result = await pool.runSessionPrompt({
          slot: segSlot,
          agent,
          promptBlocks,
          parentConversationId: conversationId,
          signal: options?.signal,
          steerCancelSignal: segmentSteerCancel.signal,
          isReadOnly: () => isConversationReadOnly(ctx, conversationId),
          onPromptDispatched: () => {
            promptDispatched = true
            recordDispatchedTask(turnCtx.taskId)
            if (steerRelayCount < MAX_STEER_RELAYS_PER_TURN && !options?.signal?.aborted && (turnCtx.peekQueuedSteers?.().length ?? 0) > 0) {
              triggerSteerCancelIfPossible()
            }
          },
          onThinkingDelta: (delta) => emitter.pushThinking(delta),
          onTextDelta: (delta) => {
            sawTextChunksInSegment = true
            segmentText += redact(delta)
            emitter.pushText(delta)
          },
          onPermissionToolCall: (toolCallId) => emitter.anchorToolCall(scopeSegmentToolCallId(segIndex, toolCallId)),
          onToolCallUpdate: (_toolCalls, _activeTool, rawToolCalls) => {
            if (!activeTrace) return
            latestSegmentRawToolCalls = rawToolCalls ?? []
            const allSteps = [...priorSegmentToolSteps, ...buildSegmentToolSteps(segIndex, latestSegmentRawToolCalls, nodeId)].slice(
              -MAX_STORED_TOOL_CALLS_PER_TURN,
            )
            activeTrace = { ...activeTrace, toolSteps: allSteps, updatedAt: Date.now() }
            publishLiveRuntime(activeTrace, segSlot.status === 'awaiting_ask' ? 'awaiting_ask' : 'running')
          },
          onUsageUpdate: (usage) => {
            const combined = addAcpUsage(accumulatedUsage, usage)
            partial.usage = mapAcpUsageToPiUsage(combined)
            if (activeTrace && combined) {
              activeTrace = { ...activeTrace, usage: combined, updatedAt: Date.now() }
              publishLiveRuntime(activeTrace, segSlot.status === 'awaiting_ask' ? 'awaiting_ask' : 'running')
            }
          },
          onAskStateChange: (awaitingAsk) => {
            const nextState: AcpProcessState = awaitingAsk ? 'awaiting_ask' : 'running'
            if (activeTrace) {
              activeTrace = { ...activeTrace, status: nextState as AcpTurnStatus, updatedAt: Date.now() }
              publishLiveRuntime(activeTrace, nextState)
            } else {
              docs.setRuntimeState(conversationId, {
                agentId: agent.id,
                agentName: agent.name,
                nodeId,
                cwd,
                processState: nextState,
                mcpStatus: resolvedMcpStatus,
                ...occupancyFields(segSlot.contextOccupancy ?? latestObservedOccupancy),
                activeTurn: null,
              })
            }
          },
        })

        activeSteerCancelController = undefined
        if (options?.signal?.aborted) {
          throw new HelmxError('aborted', `ACP execution '${slotExecId}' aborted`, 499, { executionId: slotExecId })
        }
        if (!sawTextChunksInSegment && result.text !== '') {
          segmentText += redact(result.text)
          emitter.pushText(result.text)
        }
        accumulatedUsage = addAcpUsage(accumulatedUsage, result.usage)

        const finishSegmentAndSettle = (shouldIdle: boolean): void => {
          const finalSegSteps = buildSegmentToolSteps(segIndex, result.rawToolCalls, nodeId, result.cancelledForSteer === true)
          priorSegmentToolSteps = [...priorSegmentToolSteps, ...finalSegSteps].slice(-MAX_STORED_TOOL_CALLS_PER_TURN)
          latestSegmentRawToolCalls = []
          if (shouldIdle && !segSlot.transport.isClosed) pool.markSlotIdle(segSlot)
        }

        const shouldCheckSteers =
          steerRelayCount < MAX_STEER_RELAYS_PER_TURN &&
          typeof turnCtx.consumeQueuedSteers === 'function' &&
          (result.cancelledForSteer === true || (turnCtx.peekQueuedSteers?.().length ?? 0) > 0)
        if (!shouldCheckSteers) {
          finishSegmentAndSettle(result.cancelledForSteer === true && result.slotSurvived === true)
          break
        }

        const warmSlotUsable = result.slotSurvived !== false && !segSlot.transport.isClosed
        const latestSummary = readLatestConv()
        const nextModel = latestSummary?.model?.trim() ?? ''
        if (nextModel !== '' && nextModel !== canonicalModelRef) {
          finishSegmentAndSettle(warmSlotUsable)
          break
        }

        if (warmSlotUsable) pool.claimWarmSlot(segSlot)
        const consumed = await turnCtx.consumeQueuedSteers!()
        if (options?.signal?.aborted) {
          throw new HelmxError('aborted', `ACP execution '${slotExecId}' aborted`, 499, { executionId: slotExecId })
        }
        if (!consumed?.length) {
          finishSegmentAndSettle(warmSlotUsable)
          break
        }

        // Same model: check mid-turn `thinkingLevel` change.
        const thinkingSummary = readLatestConv() ?? latestSummary
        const thinkingSummaryModel = thinkingSummary?.model?.trim() ?? ''
        const rawNextThinking = thinkingSummary?.thinkingLevel?.trim() ?? ''
        let thinkingLevelChanged = false
        if (thinkingSummary && (thinkingSummaryModel === canonicalModelRef || (thinkingSummaryModel === '' && rawNextThinking !== ''))) {
          let nextThinkingLevel = currentThinkingLevel
          try {
            nextThinkingLevel = resolveAgentModelAndThinking(
              agent,
              parsedModel.upstreamModelId,
              rawNextThinking && supportsEffort ? rawNextThinking : undefined,
            ).thinkingLevel
          } catch {
            // Keep currentThinkingLevel if summary carries an unsupported effort value.
          }
          if (nextThinkingLevel !== currentThinkingLevel) {
            currentThinkingLevel = nextThinkingLevel
            thinkingLevelChanged = true
            if (currentThinkingLevel !== undefined) partial.providerThinkingLevel = currentThinkingLevel
            else delete partial.providerThinkingLevel
          }
        }

        const finishedSegSteps = buildSegmentToolSteps(segIndex, result.rawToolCalls, nodeId, true)
        priorSegmentToolSteps = [...priorSegmentToolSteps, ...finishedSegSteps].slice(-MAX_STORED_TOOL_CALLS_PER_TURN)
        latestSegmentRawToolCalls = []

        emitter.closeAll()
        const anchorIndex = partial.content.length
        for (const c of consumed) steeredInputs.push({ entryId: String(c.entryId), afterContentIndex: anchorIndex })

        activeTrace = {
          ...activeTrace,
          status: 'running',
          toolSteps: [...priorSegmentToolSteps],
          steeredInputs: [...steeredInputs],
          ...(currentThinkingLevel !== undefined ? { thinkingLevel: currentThinkingLevel } : {}),
          ...(accumulatedUsage !== undefined ? { usage: accumulatedUsage } : {}),
          updatedAt: Date.now(),
        }
        if (currentThinkingLevel === undefined) delete activeTrace.thinkingLevel
        publishLiveRuntime(activeTrace, 'running')

        const newSteerUsers = consumed.map(consumedSteerToUserMessage)
        const priorConsumedSteers = [...consumedSteerUsers]
        consumedSteerUsers.push(...newSteerUsers)
        const nextReadOnlyActive = isConversationReadOnly(ctx, conversationId)

        if (warmSlotUsable && !segSlot.transport.isClosed) {
          if (thinkingLevelChanged) {
            await pool.applyModelAndThinking(segSlot, modelOption, currentThinkingLevel, options?.signal, isSyntheticDefault)
          }
          await pool.syncReadOnlyMode(segSlot, nextReadOnlyActive, options?.signal)
          const { turnConstraint } = await buildExternalPromptContext(segSlot, false, nextReadOnlyActive)
          const steeredTurnContext = buildSteeredTurnContextPrefix({
            interruptedUsers: currentSegmentUsers,
            partialAssistantText: segmentText,
            toolSteps: finishedSegSteps,
            redact,
          })
          promptBlocks = buildAcpPromptBlocksFromUsers(newSteerUsers, {
            supportsImages: segSlot.initInfo.supportsImages,
            ...(steeredTurnContext !== undefined ? { steeredTurnContext } : {}),
            ...(turnConstraint !== undefined ? { turnConstraint } : {}),
            redact,
          })
        } else {
          activeSlot = undefined
          slot = await openConversationSlot()
          activeSlot = slot
          resolvedMcpStatus = slot.mcpStatus ?? fallbackMcpStatus
          await pool.syncReadOnlyMode(slot, nextReadOnlyActive, options?.signal)
          sessionDoc.set(conversationId, makeBinding(slot, 0, '', true))
          await sessionDoc.flush()

          const partialSnapshot: AssistantMessage = { ...partial, content: partial.content.map((b) => ({ ...b })), stopReason: 'stop' }
          const snapshotTrace: AcpTurnTrace = { ...activeTrace, toolSteps: [...priorSegmentToolSteps] }
          const ext = await buildExternalPromptContext(slot, true, nextReadOnlyActive)
          const handoffPrefix = buildConversationHistoryHandoff([...nonSystem, ...priorConsumedSteers, partialSnapshot], ACP_HANDOFF_BUDGET_BYTES, {
            archivedTurns: archivedTurnsForHandoff ? [...archivedTurnsForHandoff, snapshotTrace] : [snapshotTrace],
            redact,
          })
          promptBlocks = buildAcpPromptBlocksFromUsers(newSteerUsers, {
            supportsImages: slot.initInfo.supportsImages,
            ...ext,
            ...(handoffPrefix !== undefined ? { handoffPrefix } : {}),
            redact,
          })
        }

        currentSegmentUsers = newSteerUsers
        currentSegmentIndex += 1
        steerRelayCount += 1
      }

      // === Phase 3: Settle completed turn ===
      emitter.closeAll()
      partial.usage = mapAcpUsageToPiUsage(accumulatedUsage)
      partial.stopReason = 'stop'

      const finishedAt = Date.now()
      const absorbedNonSystem = [...nonSystem, ...consumedSteerUsers, partial]
      const slotClosedAtEnd = slot.transport.isClosed
      sessionDoc.set(
        conversationId,
        makeBinding(slot, slotClosedAtEnd ? 0 : absorbedNonSystem.length, slotClosedAtEnd ? '' : computeNonSystemPrefixHash(absorbedNonSystem), false),
      )
      await sessionDoc.flush()
      bindingWrittenInFlight = false

      const finalOccupancy = slot.contextOccupancy ?? latestObservedOccupancy
      const archivedTrace: AcpTurnTrace = {
        ...activeTrace,
        status: 'completed',
        toolSteps: priorSegmentToolSteps,
        ...(steeredInputs.length > 0 ? { steeredInputs: [...steeredInputs] } : {}),
        ...(accumulatedUsage !== undefined ? { usage: accumulatedUsage } : {}),
        ...occupancyFields(finalOccupancy),
        updatedAt: finishedAt,
        finishedAt,
      }
      if (finalOccupancy && finalOccupancy.size === undefined) delete archivedTrace.contextSize

      await docs.archiveTurnDoc(conversationId, archivedTrace, {
        agentId: agent.id,
        agentName: agent.name,
        nodeId,
        cwd,
        mcpStatus: resolvedMcpStatus,
        ...occupancyFields(finalOccupancy),
        updatedAt: finishedAt,
      })
      docs.setRuntimeState(conversationId, {
        agentId: agent.id,
        agentName: agent.name,
        nodeId,
        cwd,
        processState: slotClosedAtEnd ? 'standby' : 'warm',
        mcpStatus: resolvedMcpStatus,
        ...occupancyFields(finalOccupancy),
        activeTurn: null,
      })

      stream.push({ type: 'done', reason: 'stop', message: partial })
      stream.end(partial)
    } catch (err) {
      emitter.closeAll()
      const finishedAt = Date.now()
      const isAbort = Boolean(options?.signal?.aborted) || (err instanceof HelmxError && err.code === 'aborted')
      const preserveInFlightForRestart = isAbort && promptDispatched && ctx.host.isClosing === true
      const sessionInvalidated = !isAbort && isAcpSessionInvalidatedError(err)

      if (activeSlot && sessionInvalidated) pool.destroySlot(activeSlot)
      else if (activeSlot && !activeSlot.transport.isClosed && activeSlot.status === 'running') pool.markSlotIdle(activeSlot)

      if (!preserveInFlightForRestart && sessionInvalidated) {
        sessionDoc.set(conversationId, null)
        await sessionDoc.flush().catch(() => {})
      } else if (bindingWrittenInFlight && !preserveInFlightForRestart) {
        const prevBinding = sessionDoc.get(conversationId)
        if (prevBinding) {
          sessionDoc.set(conversationId, {
            ...prevBinding,
            inFlight: false,
            ...(promptDispatched ? { syncedNonSystemCount: 0, syncedNonSystemHash: '' } : {}),
          })
          await sessionDoc.flush().catch(() => {})
        }
      }

      const errorMessage = isAbort
        ? 'ACP turn aborted'
        : promptDispatched
          ? formatNonRetryablePostDispatchError(err, redact)
          : redact(errorMessageOf(err))

      const finalOccupancy = activeSlot?.contextOccupancy ?? latestObservedOccupancy
      if (activeTrace && !preserveInFlightForRestart) {
        const finalToolSteps = [
          ...priorSegmentToolSteps,
          ...buildSegmentToolSteps(currentSegmentIndex, latestSegmentRawToolCalls, turnCtx.nodeId, true),
        ].slice(-MAX_STORED_TOOL_CALLS_PER_TURN)
        const archivedTrace: AcpTurnTrace = {
          ...activeTrace,
          status: isAbort ? 'aborted' : 'failed',
          toolSteps: finalToolSteps,
          ...(steeredInputs.length > 0 ? { steeredInputs: [...steeredInputs] } : {}),
          ...occupancyFields(finalOccupancy),
          lastError: errorMessage,
          updatedAt: finishedAt,
          finishedAt,
        }
        if (finalOccupancy && finalOccupancy.size === undefined) delete archivedTrace.contextSize
        const failureSummary: AcpBindingSummary | undefined =
          resolvedAgent && (finalOccupancy !== undefined || openedFreshSession)
            ? {
                agentId: resolvedAgent.id,
                agentName: resolvedAgent.name,
                nodeId: turnCtx.nodeId,
                cwd: turnCtx.cwd,
                mcpStatus: resolvedMcpStatus,
                ...occupancyFields(finalOccupancy),
                updatedAt: finishedAt,
              }
            : undefined
        await docs.archiveTurnDoc(conversationId, archivedTrace, failureSummary)
      }

      if (resolvedAgent) {
        docs.setRuntimeState(conversationId, {
          agentId: resolvedAgent.id,
          agentName: resolvedAgent.name,
          nodeId: turnCtx.nodeId,
          cwd: turnCtx.cwd,
          processState: activeSlot && !activeSlot.transport.isClosed ? 'warm' : 'standby',
          mcpStatus: resolvedMcpStatus,
          ...occupancyFields(finalOccupancy),
          activeTurn: null,
        })
      }

      partial.stopReason = isAbort ? 'aborted' : 'error'
      if (!isAbort) partial.errorMessage = errorMessage
      stream.push({ type: 'error', reason: isAbort ? 'aborted' : 'error', error: partial })
      stream.end(partial)
    } finally {
      activeSteerCancelController = undefined
      unsubscribeSteer?.()
      docs.activeTurnOccupancyHandlers.delete(conversationId)
      releaseInFlight()
    }
  }

  const provider: Provider = {
    id: ACP_PROVIDER_ID,
    name: 'ACP Agents',
    auth: {
      apiKey: {
        name: 'Configured ACP Agent',
        check: async () => ({ type: 'api_key', source: 'builtin:acp configured external agents' }),
        resolve: async ({ signal }) => {
          signal.throwIfAborted()
          return { auth: { apiKey: 'acp-runtime' }, source: 'builtin:acp configured external agents' }
        },
      },
    },
    getModels: () => cachedModels,
    getAllModels: () => cachedModels,
    async refreshModels(context: RefreshModelsContext): Promise<void> {
      const next = projectAcpModels(getAgents())
      await context.publish({
        update: () => {
          cachedModels = next
        },
      })
    },
    stream: (model, context, options) => startTurnStream(model, context, options as SimpleStreamOptions | undefined),
    streamSimple: (model, context, options) => startTurnStream(model, context, options),
  }

  return {
    provider,
    syncModels,
    handleSlotClosed: (slot) => docs.handleSlotClosed(slot),
    invalidateConversationContextOccupancy: (id, opts) => docs.invalidateConversationContextOccupancy(id, opts),
    attachAssistantEntryId: (id, turnId, entryId) => docs.attachAssistantEntryId(id, turnId, entryId),
    handleConversationReset: (id) => docs.handleConversationReset(id),
    handleConversationRewind: (id, omitted) => docs.handleConversationRewind(id, omitted),
    inheritForkedTurns: (childId, sourceId, forkEntryId) => docs.inheritForkedTurns(childId, sourceId, forkEntryId),
    forgetConversation: (id) => docs.forgetConversation(id),
    buildBeforeTurnHandoffSection: (id, conv) => docs.buildBeforeTurnHandoffSection(id, conv),
    resetDispatchedGuards: () => {
      dispatchedTaskIds.clear()
      docs.forkInheritedIds.clear()
    },
  }
}
