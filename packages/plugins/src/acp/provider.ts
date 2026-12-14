/**
 * `builtin:acp` runtime model provider (`provider: 'acp'`, `executionMode: 'agent_turn'`).
 *
 * Bridges `pi-durable`'s single-writer `GenerationTask` into `AcpProcessPool` without adding
 * parallel session tables:
 * - Projects enabled `AcpAgentConfig` entries into `acp/<agentId>/<modelId>` (or `acp/<agentId>/default`);
 * - Rejects stateless completions (`resolveTurnRequest(signal) === undefined`) with `409 acp_stateless_completion_unsupported`;
 * - Runs strictly on `(turnCtx.nodeId, turnCtx.cwd)` (never drifts to `defaultNodeId`/`defaultCwd`);
 * - Synchronizes non-system message cursors (`acp_session`), handles all 4 routing cases incl.
 *   32 KiB `<conversation_history_handoff>`, unresumable rebuild notices, and `inFlight` crash recovery;
 * - Guards against post-dispatch side-effect replay per `taskId` with non-retryable terminal errors;
 * - Emits pure `thinking_delta` + `text_delta` streams (`stopReason: 'stop'`), splitting blocks at every
 *   new tool call with exact `afterContentIndex` anchoring, and projects normalized tool traces to
 *   ephemeral `acp_runtime.activeTurn` (live) and durable `acp_turns.turns` (settled-once).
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
import {
  isAcpSessionInvalidatedError,
} from './dialects.js'
import {
  conversationSlotExecutionId,
  type AcpProcessPool,
  type AcpSessionSlot,
} from './pool.js'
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
import {
  normalizeAcpToolCallSteps,
  type AcpRawToolCallState,
} from './tool-normalize.js'
import {
  compactAcpRuntimeDoc,
  compactAcpTurnsDoc,
} from './turn-doc-budget.js'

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
  readonly invalidateConversationContextOccupancy: (
    conversationId: number,
    opts: { clearSize: boolean },
  ) => void
  readonly attachAssistantEntryId: (conversationId: number, turnId: string, entryId: string) => void
  readonly handleConversationReset: (conversationId: number) => void
  readonly handleConversationRewind: (conversationId: number, omittedEntryIds: readonly string[]) => void
  readonly inheritForkedTurns: (childId: number, sourceId: number, forkEntryId?: number) => Promise<void>
  readonly forgetConversation: (conversationId: number) => void
  readonly buildBeforeTurnHandoffSection: (conversationId: number, conversation: ConversationSummary) => string | undefined
  readonly resetDispatchedGuards: () => void
}

function buildThinkingLevelMap(
  supportedValues: readonly string[] | undefined,
): { reasoning: boolean; thinkingLevelMap?: Record<string, string | null> } {
  if (!supportedValues || supportedValues.length === 0) {
    return { reasoning: false }
  }
  const byLower = new Map<string, string>()
  for (const val of supportedValues) {
    const trimmed = val.trim()
    if (trimmed !== '' && !byLower.has(trimmed.toLowerCase())) {
      byLower.set(trimmed.toLowerCase(), trimmed)
    }
  }
  const map: Record<string, string | null> = {}
  let matchedAny = false
  for (const level of ACP_EFFORT_ORDER) {
    const matched = byLower.get(level)
    if (matched !== undefined) {
      map[level] = matched
      matchedAny = true
    } else {
      map[level] = null
    }
  }
  if (!matchedAny) {
    return { reasoning: false }
  }
  const offMatch = byLower.get('off') ?? byLower.get('none')
  if (offMatch !== undefined) {
    map['off'] = offMatch
  }
  return { reasoning: true, thinkingLevelMap: map }
}

/**
 * Project all enabled `AcpAgentConfig` entries into `pi-ai` `Model` objects under provider `'acp'`.
 */
export function projectAcpModels(agents: readonly AcpAgentConfig[]): PiAcpModel[] {
  const out: PiAcpModel[] = []
  for (const agent of agents) {
    if (!agent.enabled) continue
    const input: ModelInputModality[] =
      agent.lastProbe?.supportsImages === false ? ['text'] : ['text', 'image']
    const baseUrl = `acp://${agent.defaultNodeId}/${agent.id}`
    const locationMeta = {
      helmxDefaultNodeId: agent.defaultNodeId,
      ...(agent.defaultCwd !== undefined ? { helmxDefaultCwd: agent.defaultCwd } : {}),
    }

    if (agent.selectedModels.length > 0) {
      for (const opt of agent.selectedModels) {
        const hasKnownWindow =
          typeof opt.contextWindow === 'number' &&
          Number.isSafeInteger(opt.contextWindow) &&
          opt.contextWindow > 0
        const thinking = isLockedInlineEffortModel(opt)
          ? { reasoning: false }
          : buildThinkingLevelMap(opt.supportedThinkingValues)
        const model: PiAcpModel = {
          id: `${agent.id}/${opt.id}`,
          name: opt.displayName?.trim() || `${agent.name} · ${opt.id}`,
          api: 'acp-stdio',
          provider: ACP_PROVIDER_ID,
          baseUrl,
          input: [...input],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          reasoning: thinking.reasoning,
          ...(thinking.thinkingLevelMap !== undefined ? { thinkingLevelMap: thinking.thinkingLevelMap } : {}),
          contextWindow: hasKnownWindow ? opt.contextWindow! : ACP_COMPAT_DEFAULT_CONTEXT_WINDOW,
          maxTokens: ACP_COMPAT_DEFAULT_MAX_TOKENS,
          helmxContextWindowKnown: hasKnownWindow,
          ...locationMeta,
        }
        out.push(model)
      }
    } else if (isAgentDefaultModelAllowed(agent)) {
      out.push({
        id: `${agent.id}/${ACP_DEFAULT_MODEL_SEGMENT}`,
        name: `${agent.name} (Default)`,
        api: 'acp-stdio',
        provider: ACP_PROVIDER_ID,
        baseUrl,
        input: [...input],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow: ACP_COMPAT_DEFAULT_CONTEXT_WINDOW,
        maxTokens: ACP_COMPAT_DEFAULT_MAX_TOKENS,
        helmxContextWindowKnown: false,
        ...locationMeta,
      })
    }
  }
  return out
}

function zeroUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function mapAcpUsageToPiUsage(usage: AcpUsage | undefined): Usage {
  if (!usage) return zeroUsage()
  return {
    input: usage.inputTokens,
    output: usage.outputTokens,
    cacheRead: usage.cacheReadTokens ?? 0,
    cacheWrite: usage.cacheWriteTokens ?? 0,
    ...(usage.thoughtTokens !== undefined ? { reasoning: usage.thoughtTokens } : {}),
    totalTokens: usage.totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function addAcpUsage(a: AcpUsage | undefined, b: AcpUsage | undefined): AcpUsage | undefined {
  if (!a) return b
  if (!b) return a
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
      : steer.content.map((block) =>
          block.type === 'text'
            ? { type: 'text' as const, text: block.text }
            : { type: 'image' as const, data: block.data, mimeType: block.mimeType },
        )
  return {
    role: 'user',
    content,
    timestamp: steer.timestamp,
  }
}

function scopeSegmentToolCallId(segmentIndex: number, toolCallId: string): string {
  return segmentIndex === 0 ? toolCallId : `seg${segmentIndex}:${toolCallId}`
}

/**
 * Guarantee that any post-dispatch failure produces an `AssistantMessage.errorMessage`
 * for which `pi-ai`'s `isRetryableAssistantError` returns `false`, so `GenerationTask`
 * settles directly to `error` state instead of replaying side-effectful `session/prompt`.
 */
export function formatNonRetryablePostDispatchError(err: unknown, redact: (s: string) => string): string {
  const code = err instanceof HelmxError ? err.code : 'acp_turn_failed'
  const raw = redact(errorMessageOf(err)).replace(/\s+/g, ' ').trim().slice(0, 300)
  const makeMsg = (detail: string): string =>
    `ACP turn halted after side-effect dispatch [${code}] (automatic replay disabled; inspect workspace before continuing): ${detail}`
  const candidate = makeMsg(raw)
  if (!isRetryableAssistantError({ stopReason: 'error', errorMessage: candidate } as AssistantMessage)) {
    return candidate
  }
  const softened = makeMsg(raw.replace(/\bterminated\b/gi, 'halted').replace(/\btimeout\b/gi, 'inactivity_limit'))
  if (!isRetryableAssistantError({ stopReason: 'error', errorMessage: softened } as AssistantMessage)) {
    return softened
  }
  const safeCode = code.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/timeout/gi, 'inactivity')
  const fallback = `ACP turn halted after side-effect dispatch [${safeCode}] (automatic replay disabled; inspect workspace and run Continue manually)`
  return isRetryableAssistantError({ stopReason: 'error', errorMessage: fallback } as AssistantMessage)
    ? 'ACP turn halted after side-effect dispatch (automatic replay disabled; inspect workspace and run Continue manually)'
    : fallback
}

function occupancyFields(
  occupancy: AcpContextOccupancy | undefined,
): { contextUsed?: number; contextSize?: number } {
  if (occupancy === undefined) return {}
  return {
    contextUsed: occupancy.used,
    ...(occupancy.size !== undefined ? { contextSize: occupancy.size } : {}),
  }
}

function stripBindingOccupancy(
  binding: AcpBindingSummary,
  clearSize: boolean,
): AcpBindingSummary {
  const next: AcpBindingSummary = { ...binding }
  delete next.contextUsed
  if (clearSize) delete next.contextSize
  return next
}

function isConversationReadOnly(
  ctx: Pick<HelmxPluginContext, 'consume'>,
  conversationId: number,
): boolean {
  if (typeof ctx.consume !== 'function') return false
  for (const provider of ctx.consume<ConversationActionGuardCapability>(
    CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  )) {
    if (!provider.impl || typeof provider.impl.assertActionAllowed !== 'function') continue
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

function resolvePermittedMcpManifests(
  ctx: Pick<HelmxPluginContext, 'host'>,
  allowActions: readonly string[],
): McpProjectableAction[] {
  if (allowActions.length === 0 || typeof ctx.host.listActions !== 'function') {
    return []
  }
  const allowSet = new Set(allowActions)
  const permitted: McpProjectableAction[] = []
  for (const manifest of ctx.host.listActions()) {
    if (manifest.visibility !== undefined && manifest.visibility !== 'public') continue
    if (!allowSet.has(`${manifest.pluginId}.${manifest.id}`)) continue
    permitted.push(manifest)
  }
  permitted.sort((a, b) => compareCodeUnit(`${a.pluginId}.${a.id}`, `${b.pluginId}.${b.id}`))
  return permitted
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
  if (typeof params.ctx.consume !== 'function' || params.conversation === undefined) {
    return { sessionOpen, turnConstraint }
  }
  const providers = params.ctx.consume<ExternalAgentContextCapability>(
    HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  )
  if (providers.length === 0) {
    return { sessionOpen, turnConstraint }
  }

  const mcpConnected = params.slot.mcpStatus === 'mounted'
  const permittedManifests = mcpConnected
    ? resolvePermittedMcpManifests(params.ctx, params.allowActions)
    : []
  const mcp = createExternalMcpActionToolResolver(permittedManifests, mcpConnected)

  const input: ExternalAgentContextInput = {
    conversation: params.conversation,
    nodeId: params.nodeId,
    cwd: params.cwd,
    isTopLevel: params.isTopLevel,
    readOnly: params.readOnly,
    mcp,
    ...(params.signal !== undefined ? { signal: params.signal } : {}),
  }

  for (const provider of providers) {
    if (params.signal?.aborted) {
      throw new HelmxError(
        'aborted',
        `ACP external context collection aborted for conversation ${params.conversation.id}`,
        499,
      )
    }
    if (!provider.impl || typeof provider.impl.buildContext !== 'function') continue
    let items: readonly ExternalAgentContextContribution[]
    try {
      items = await provider.impl.buildContext(input)
    } catch (err: unknown) {
      if (params.signal?.aborted || (err instanceof HelmxError && err.code === 'aborted')) {
        throw err
      }
      const detail = params.ctx.host.redact(errorMessageOf(err)).replace(/\s+/g, ' ').trim().slice(0, 300)
      process.stderr.write(
        `[builtin:acp] external-agent-context provider '${provider.pluginId}' failed: ${detail}\n`,
      )
      continue
    }
    if (!Array.isArray(items)) continue
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      if (typeof item.id !== 'string' || item.id.trim() === '' || typeof item.text !== 'string') continue
      if (item.scope !== 'session_open' && item.scope !== 'turn_constraint') continue
      const resolved: ResolvedExternalAgentContextContribution = {
        pluginId: provider.pluginId,
        id: item.id,
        ...(typeof item.priority === 'number' && Number.isFinite(item.priority) ? { priority: item.priority } : {}),
        ...(item.coversReadOnly === true ? { coversReadOnly: true } : {}),
        text: item.text,
      }
      if (item.scope === 'session_open') {
        sessionOpen.push(resolved)
      } else {
        turnConstraint.push(resolved)
      }
    }
  }

  if (params.signal?.aborted) {
    throw new HelmxError(
      'aborted',
      `ACP external context collection aborted for conversation ${params.conversation.id}`,
      499,
    )
  }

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
      if (typeof text === 'string' && text.trim() !== '') {
        return text.trim()
      }
    } catch {
      // Missing SYSTEM.md or unwired profiles port in lightweight tests: fall back cleanly.
    }
  }
  if (typeof ctx.host.profiles?.get === 'function') {
    try {
      const profile = await ctx.host.profiles.get(profileId)
      const inlinePrompt = (profile as { systemPrompt?: unknown } | undefined)?.systemPrompt
      if (typeof inlinePrompt === 'string' && inlinePrompt.trim() !== '') {
        return inlinePrompt.trim()
      }
    } catch {
      // Ignore profile lookup failures.
    }
  }
  const sectionPrompt = systemSections.get('profile.system')
  return sectionPrompt !== undefined && sectionPrompt.trim() !== '' ? sectionPrompt.trim() : undefined
}

export function createAcpProvider(deps: AcpProviderDeps): AcpProviderHandle {
  const { ctx, pool, getAgents, getAgent, sessionDoc, turnsDoc, runtimeDoc, resolveTurnRequest } = deps

  let cachedModels: PiAcpModel[] = projectAcpModels(getAgents())
  const dispatchedTaskIds = new Set<number>()
  const forkInheritedIds = new Set<number>()
  /**
   * Turns whose hand-over could not be written to a full archive (`413`), keyed by turn: they count as handed
   * over for this plugin instance only, so the summary repeats at most once more after a reload or restart.
   * Entries are pruned whenever the archive is read, so they never outlive their turns.
   */
  const volatileHandover = new Map<number, Map<string, number>>()
  const activeTurnOccupancyHandlers = new Map<number, (occupancy: AcpContextOccupancy) => void>()

  const syncModels = (): PiAcpModel[] => {
    cachedModels = projectAcpModels(getAgents())
    return cachedModels
  }

  const recordDispatchedTask = (taskId: number): void => {
    if (dispatchedTaskIds.has(taskId)) return
    if (dispatchedTaskIds.size >= MAX_DISPATCHED_TASK_IDS) {
      const oldest = dispatchedTaskIds.values().next().value
      if (oldest !== undefined) dispatchedTaskIds.delete(oldest)
    }
    dispatchedTaskIds.add(taskId)
  }

  const writeTurnsDoc = (conversationId: number, doc: AcpTurnsSessionDoc): void => {
    turnsDoc.set(conversationId, compactAcpTurnsDoc(doc))
  }

  const setRuntimeState = (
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
  ): void => {
    try {
      runtimeDoc.set(
        conversationId,
        compactAcpRuntimeDoc({
          ...info,
          updatedAt: Date.now(),
        }),
      )
    } catch {
      // Ignore transient doc update errors during shutdown/delete.
    }
  }

  const clearStaleRuntimeOccupancy = (conversationId: number, clearSize: boolean): void => {
    ignoreConversationNotFound(() => {
      const prev = runtimeDoc.get(conversationId)
      if (!prev) return
      if (prev.contextUsed === undefined && (!clearSize || prev.contextSize === undefined)) return
      const next: AcpSessionRuntimeDoc = {
        ...prev,
        updatedAt: Date.now(),
      }
      delete next.contextUsed
      if (clearSize) delete next.contextSize
      runtimeDoc.set(conversationId, next)
    })
  }

  const invalidateConversationContextOccupancy = (
    conversationId: number,
    opts: { clearSize: boolean },
  ): void => {
    const slot = pool.getConversationSlot(conversationId)
    if (slot) {
      slot.contextOccupancy = undefined
    }
    clearStaleRuntimeOccupancy(conversationId, opts.clearSize)
    let needsFlush = false
    ignoreConversationNotFound(() => {
      const prevTurns = turnsDoc.get(conversationId)
      if (!prevTurns?.lastBinding) return
      const b = prevTurns.lastBinding
      if (b.contextUsed === undefined && (!opts.clearSize || b.contextSize === undefined)) return
      turnsDoc.set(conversationId, {
        ...prevTurns,
        lastBinding: {
          ...stripBindingOccupancy(b, opts.clearSize),
          updatedAt: Date.now(),
        },
      })
      needsFlush = true
    })
    if (needsFlush) {
      void turnsDoc.flush().catch(() => {})
    }
  }

  const attachAssistantEntryId = (conversationId: number, turnId: string, entryId: string): void => {
    let needsFlush = false
    ignoreConversationNotFound(() => {
      const prevTurns = turnsDoc.get(conversationId)
      if (!prevTurns || prevTurns.turns.length === 0) return
      const idx = prevTurns.turns.findIndex((t) => t.turnId === turnId)
      if (idx === -1) return
      const target = prevTurns.turns[idx]!
      if (target.assistantEntryId === entryId) return
      const nextTurns = prevTurns.turns.map((t, i) =>
        i === idx ? { ...t, assistantEntryId: entryId } : t,
      )
      writeTurnsDoc(conversationId, {
        ...prevTurns,
        turns: nextTurns,
      })
      needsFlush = true
    })
    if (needsFlush) {
      void turnsDoc.flush().catch(() => {})
    }
  }

  const handleConversationReset = (conversationId: number): void => {
    forkInheritedIds.add(conversationId)
    volatileHandover.delete(conversationId)
    const slot = pool.getConversationSlot(conversationId)
    if (slot) {
      slot.contextOccupancy = undefined
    }
    clearStaleRuntimeOccupancy(conversationId, true)

    let turnsFlush = false
    ignoreConversationNotFound(() => {
      const prevTurns = turnsDoc.get(conversationId)
      if (!prevTurns) return
      const nextBinding = prevTurns.lastBinding
        ? {
            ...stripBindingOccupancy(prevTurns.lastBinding, true),
            updatedAt: Date.now(),
          }
        : undefined
      const hadTurns = prevTurns.turns.length > 0
      const hadOccupancy =
        prevTurns.lastBinding?.contextUsed !== undefined ||
        prevTurns.lastBinding?.contextSize !== undefined
      if (!hadTurns && !hadOccupancy) return
      turnsDoc.set(conversationId, {
        turns: [],
        ...(nextBinding !== undefined ? { lastBinding: nextBinding } : {}),
      })
      turnsFlush = true
    })
    if (turnsFlush) {
      void turnsDoc.flush().catch(() => {})
    }

  }

  const handleConversationRewind = (
    conversationId: number,
    omittedEntryIds: readonly string[],
  ): void => {
    const slot = pool.getConversationSlot(conversationId)
    if (slot) {
      slot.contextOccupancy = undefined
    }
    clearStaleRuntimeOccupancy(conversationId, false)

    const omittedSet = new Set(omittedEntryIds)
    let turnsFlush = false
    ignoreConversationNotFound(() => {
      const prevTurns = turnsDoc.get(conversationId)
      if (!prevTurns) return
      const nextTurns =
        omittedSet.size > 0
          ? prevTurns.turns.filter(
              (t) => t.assistantEntryId === undefined || !omittedSet.has(t.assistantEntryId),
            )
          : prevTurns.turns
      const prunedAny = nextTurns.length !== prevTurns.turns.length
      const hadUsedOccupancy = prevTurns.lastBinding?.contextUsed !== undefined
      if (!prunedAny && !hadUsedOccupancy) return
      const nextBinding = prevTurns.lastBinding
        ? {
            ...stripBindingOccupancy(prevTurns.lastBinding, false),
            updatedAt: Date.now(),
          }
        : undefined
      turnsDoc.set(conversationId, {
        turns: nextTurns,
        ...(nextBinding !== undefined ? { lastBinding: nextBinding } : {}),
      })
      turnsFlush = true
    })
    if (turnsFlush) {
      void turnsDoc.flush().catch(() => {})
    }

  }

  const inheritForkedTurns = async (
    childId: number,
    sourceId: number,
    forkEntryId?: number,
  ): Promise<void> => {
    if (childId === sourceId || forkInheritedIds.has(childId)) return
    const existingChild = ignoreConversationNotFound(() => turnsDoc.get(childId))
    if (existingChild !== null && existingChild !== undefined) {
      if (existingChild.turns.length > 0 || existingChild.lastBinding !== undefined) {
        forkInheritedIds.add(childId)
        return
      }
    }
    const sourceDoc = ignoreConversationNotFound(() => turnsDoc.get(sourceId))
    forkInheritedIds.add(childId)
    if (!sourceDoc || sourceDoc.turns.length === 0) return

    const eligible =
      forkEntryId !== undefined && Number.isFinite(forkEntryId)
        ? sourceDoc.turns.filter((turn) => {
            if (turn.assistantEntryId === undefined) return false
            const parsed = Number(turn.assistantEntryId)
            return Number.isFinite(parsed) && parsed <= forkEntryId
          })
        : sourceDoc.turns

    if (eligible.length === 0) return
    // A fork has not seen the parent replies that absorbed those turns: every inherited turn starts unannounced.
    const clonedTurns = structuredClone(eligible.slice(-ACP_TURNS_MAX_ARCHIVED)).map((turn): AcpTurnTrace => {
      const { llmHandedOverAt: _handedAt, ...rest } = turn
      return rest
    })
    let wrote = false
    ignoreConversationNotFound(() => {
      writeTurnsDoc(childId, { turns: clonedTurns })
      wrote = true
    })
    if (wrote) {
      await ignoreConversationNotFound(turnsDoc.flush()).catch(() => {})
    }
  }

  const forgetConversation = (conversationId: number): void => {
    forkInheritedIds.delete(conversationId)
    volatileHandover.delete(conversationId)
  }

  const makeSlotOccupancyObserver = (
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
  ): ((occupancy: AcpContextOccupancy) => void) => {
    return (occupancy: AcpContextOccupancy): void => {
      meta.onObserve?.(occupancy)

      const activeHandler = activeTurnOccupancyHandlers.get(conversationId)
      if (activeHandler) {
        activeHandler(occupancy)
        return
      }

      const currentSlot = meta.getSlot()
      const processState: AcpProcessState = currentSlot
        ? currentSlot.transport.isClosed
          ? 'standby'
          : currentSlot.status === 'idle'
            ? 'warm'
            : currentSlot.status
        : 'running'
      const mcpStatus = currentSlot?.mcpStatus ?? meta.fallbackMcpStatus

      setRuntimeState(conversationId, {
        agentId: meta.agentId,
        agentName: meta.agentName,
        nodeId: meta.nodeId,
        cwd: meta.cwd,
        processState,
        mcpStatus,
        ...occupancyFields(occupancy),
        activeTurn: null,
      })

      // Idle / between-turn / session-open updates keep `lastBinding` fresh across restarts/refreshes.
      let flushed = false
      ignoreConversationNotFound(() => {
        const existingTurns = turnsDoc.get(conversationId)
        if (!existingTurns?.lastBinding || existingTurns.lastBinding.agentId !== meta.agentId) return
        const nextBinding: AcpBindingSummary = {
          ...existingTurns.lastBinding,
          ...occupancyFields(occupancy),
          updatedAt: Date.now(),
        }
        if (occupancy.size === undefined) {
          delete nextBinding.contextSize
        }
        writeTurnsDoc(conversationId, {
          ...existingTurns,
          lastBinding: nextBinding,
        })
        flushed = true
      })
      if (flushed) {
        void turnsDoc.flush().catch(() => {})
      }
    }
  }

  const emitConversationNotice = async (
    conversationId: number,
    level: 'info' | 'warning',
    title: string,
    body: string,
  ): Promise<void> => {
    try {
      await ctx.host.emitEvent('notification', {
        type: 'notification',
        level,
        title,
        body: ctx.host.redact(body),
        conversationId,
      })
    } catch {
      // Best-effort user notification; never fail the turn on notification dispatch.
    }
  }

  const handleSlotClosed = (slot: AcpSessionSlot): void => {
    if (slot.conversationId === undefined) return
    // While a turn is actively running (including mid-turn steer fallback rebuild), `runConversationTurn`
    // owns `runtimeDoc` transitions so we avoid flickering `activeTurn: null` mid-run.
    if (activeTurnOccupancyHandlers.has(slot.conversationId)) return
    let prev: AcpSessionRuntimeDoc | null
    try {
      prev = runtimeDoc.get(slot.conversationId)
    } catch {
      // Conversation may already have been deleted (e.g. during `conversation.deleted` cleanup).
      return
    }
    if (!prev) return
    if (prev.agentId !== slot.agentId) return
    const occ = slot.contextOccupancy
    const contextUsed = occ?.used ?? prev.contextUsed
    const contextSize = occ !== undefined ? occ.size : prev.contextSize
    setRuntimeState(slot.conversationId, {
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

  const startTurnStream = (
    model: Model<string>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream => {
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
    const requestedEffort =
      typeof options?.reasoning === 'string' &&
      (model.reasoning || model.id.endsWith(`/${ACP_DEFAULT_MODEL_SEGMENT}`))
        ? options.reasoning
        : undefined
    const canonicalModelRef = `${ACP_PROVIDER_ID}/${model.id}`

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

    let thinkingBlockIdx: number | undefined
    let textBlockIdx: number | undefined

    const closeThinkingBlock = (): void => {
      if (thinkingBlockIdx === undefined) return
      const block = partial.content[thinkingBlockIdx] as ThinkingContent
      stream.push({
        type: 'thinking_end',
        contentIndex: thinkingBlockIdx,
        content: block.thinking,
        partial,
      })
      thinkingBlockIdx = undefined
    }

    const closeTextBlock = (): void => {
      if (textBlockIdx === undefined) return
      const block = partial.content[textBlockIdx] as TextContent
      stream.push({
        type: 'text_end',
        contentIndex: textBlockIdx,
        content: block.text,
        partial,
      })
      textBlockIdx = undefined
    }

    const pushThinkingDelta = (rawDelta: string): void => {
      const delta = ctx.host.redact(rawDelta)
      if (delta === '') return
      if (textBlockIdx !== undefined) closeTextBlock()
      if (thinkingBlockIdx === undefined) {
        thinkingBlockIdx = partial.content.length
        partial.content.push({ type: 'thinking', thinking: '' })
        stream.push({ type: 'thinking_start', contentIndex: thinkingBlockIdx, partial })
      }
      const block = partial.content[thinkingBlockIdx] as ThinkingContent
      block.thinking += delta
      stream.push({ type: 'thinking_delta', contentIndex: thinkingBlockIdx, delta, partial })
    }

    const pushTextDelta = (rawDelta: string): void => {
      const delta = ctx.host.redact(rawDelta)
      if (delta === '') return
      if (thinkingBlockIdx !== undefined) closeThinkingBlock()
      if (textBlockIdx === undefined) {
        textBlockIdx = partial.content.length
        partial.content.push({ type: 'text', text: '' })
        stream.push({ type: 'text_start', contentIndex: textBlockIdx, partial })
      }
      const block = partial.content[textBlockIdx] as TextContent
      block.text += delta
      stream.push({ type: 'text_delta', contentIndex: textBlockIdx, delta, partial })
    }

    // Side-effect non-replay guard: if an earlier attempt of this exact `taskId` already dispatched
    // `session/prompt`, block automatic replay immediately so side effects are never re-executed.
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

    const toolAnchorById = new Map<string, number>()
    let priorSegmentToolSteps: ExternalTurnToolStep[] = []
    let latestSegmentRawToolCalls: readonly AcpRawToolCallState[] = []
    let currentSegmentIndex = 0
    let accumulatedUsage: AcpUsage | undefined
    const steeredInputs: ExternalTurnSteeredInput[] = []
    const consumedSteerUsers: UserMessage[] = []
    let activeSteerCancelController: AbortController | undefined
    let unsubscribeSteer: (() => void) | undefined

    const anchorToolCall = (scopedToolCallId: string): number => {
      const existing = toolAnchorById.get(scopedToolCallId)
      if (existing !== undefined) return existing
      closeThinkingBlock()
      closeTextBlock()
      const idx = partial.content.length
      toolAnchorById.set(scopedToolCallId, idx)
      return idx
    }

    const buildSegmentToolSteps = (
      segIndex: number,
      rawCalls: readonly AcpRawToolCallState[],
      nodeId: string,
      opts?: { markRunningAsError?: boolean },
    ): ExternalTurnToolStep[] => {
      const now = Date.now()
      return rawCalls
        .slice(-MAX_STORED_TOOL_CALLS_PER_TURN)
        .flatMap((tc) => {
          const scopedId = scopeSegmentToolCallId(segIndex, tc.toolCallId)
          const afterContentIndex = anchorToolCall(scopedId)
          const scopedRaw: AcpRawToolCallState =
            scopedId === tc.toolCallId ? tc : { ...tc, toolCallId: scopedId }
          const steps = normalizeAcpToolCallSteps(scopedRaw, {
            afterContentIndex,
            nodeId,
            redact: (s) => ctx.host.redact(s),
          })
          if (opts?.markRunningAsError !== true) return steps
          return steps.map((step) =>
            step.status === 'running'
              ? {
                  ...step,
                  status: 'error' as const,
                  isError: true,
                  endedAt: now,
                  ...(step.startedAt !== undefined ? { durationMs: Math.max(0, now - step.startedAt) } : {}),
                }
              : step,
          )
        })
        .slice(-MAX_STORED_TOOL_CALLS_PER_TURN)
    }

    const archiveTurnDoc = async (
      trace: AcpTurnTrace,
      bindingSummary?: AcpBindingSummary,
    ): Promise<void> => {
      try {
        const existing = turnsDoc.get(conversationId)
        const prevTurns = existing?.turns ?? []
        const nextTurns = [...prevTurns, trace].slice(-ACP_TURNS_MAX_ARCHIVED)
        writeTurnsDoc(conversationId, {
          turns: nextTurns,
          ...(bindingSummary !== undefined
            ? { lastBinding: bindingSummary }
            : existing?.lastBinding !== undefined
              ? { lastBinding: existing.lastBinding }
              : {}),
        })
        await turnsDoc.flush()
      } catch {
        // Best-effort persistence on teardown.
      }
    }

    try {
      const parsedModel = parseAcpModelId(model.id)
      if (!parsedModel) {
        throw new HelmxError(
          'acp_model_not_allowed',
          `Invalid ACP model reference '${canonicalModelRef}'`,
          400,
          { model: canonicalModelRef },
        )
      }

      const agent = getAgent(parsedModel.agentId)
      if (!agent) {
        throw new HelmxError(
          'acp_agent_not_found',
          `ACP agent '${parsedModel.agentId}' is not configured`,
          404,
          { agentId: parsedModel.agentId },
        )
      }
      if (!agent.enabled) {
        throw new HelmxError(
          'acp_agent_disabled',
          `ACP agent '${parsedModel.agentId}' is disabled`,
          409,
          { agentId: parsedModel.agentId },
        )
      }
      resolvedAgent = agent

      const {
        modelOption,
        thinkingLevel: initialThinkingLevel,
        isSyntheticDefault,
      } = resolveAgentModelAndThinking(
        agent,
        parsedModel.upstreamModelId,
        requestedEffort,
      )
      let currentThinkingLevel = initialThinkingLevel
      if (currentThinkingLevel !== undefined) {
        partial.providerThinkingLevel = currentThinkingLevel
      }

      const readLatestConversationSummary = (): ConversationSummary | undefined => {
        if (typeof ctx.host.getConversation !== 'function') return undefined
        try {
          return ignoreConversationNotFound(() => ctx.host.getConversation(conversationId))
        } catch {
          return undefined
        }
      }

      // Strict location rule: existing conversations ALWAYS execute on `(turnCtx.nodeId, turnCtx.cwd)`.
      const nodeId = turnCtx.nodeId
      const cwd = turnCtx.cwd
      const isTopLevel = turnCtx.parentConversationId === undefined
      const initialConvSummary = readLatestConversationSummary()
      // Only advertise `elicitation.form` for interactive human-owned top-level conversations so
      // headless subagents / workflows / Swarm workers never stall awaiting human form input.
      const enableFormElicitation = isTopLevel && (initialConvSummary?.ownedBy ?? 'human') === 'human'
      const slotExecId = conversationSlotExecutionId(conversationId)

      const nonSystem = extractNonSystemMessages(context.messages)
      const systemSections = extractSystemSections(context.messages)
      const readOnlyActive = isConversationReadOnly(ctx, conversationId)
      bindingBeforePrompt = sessionDoc.get(conversationId)
      const archivedTurnsForHandoff = ignoreConversationNotFound(() => turnsDoc.get(conversationId))?.turns

      const buildHandoff = (prior: readonly NonSystemMessage[]): string | undefined =>
        buildConversationHistoryHandoff(prior, ACP_HANDOFF_BUDGET_BYTES, {
          ...(archivedTurnsForHandoff !== undefined && archivedTurnsForHandoff.length > 0
            ? { archivedTurns: archivedTurnsForHandoff }
            : {}),
          redact: (s) => ctx.host.redact(s),
        })

      const mcpPlan = await pool.resolveConversationMcpPlan({
        conversationId,
        profileId: turnCtx.profileId,
        nodeId,
        isTopLevel,
      })
      mcpAllowKey = mcpPlan.allowActionsKey

      const buildExternalPromptContext = async (
        targetSlot: AcpSessionSlot,
        opts: { includeSessionOpen: boolean; readOnly: boolean },
      ): Promise<{ sessionContextPrefix?: string; turnConstraint?: string }> => {
        const collected = await collectExternalAgentContext({
          ctx,
          conversation: readLatestConversationSummary(),
          nodeId,
          cwd,
          isTopLevel,
          readOnly: opts.readOnly,
          slot: targetSlot,
          allowActions: mcpPlan.allowActions,
          signal: options?.signal,
        })
        const redact = (s: string): string => ctx.host.redact(s)
        let sessionContextPrefix: string | undefined
        if (opts.includeSessionOpen) {
          const profileSystemPrompt = await resolveProfileSystemPrompt(ctx, turnCtx.profileId, systemSections)
          sessionContextPrefix = buildAcpSessionContextPrefix({
            ...(profileSystemPrompt !== undefined ? { profileSystemPrompt } : {}),
            contributions: collected.sessionOpen,
            redact,
          })
        }
        const turnConstraint = buildAcpTurnConstraints({
          contributions: collected.turnConstraint,
          readOnly: opts.readOnly,
          redact,
        })
        return {
          ...(sessionContextPrefix !== undefined ? { sessionContextPrefix } : {}),
          ...(turnConstraint !== undefined ? { turnConstraint } : {}),
        }
      }

      let existingSlot = pool.getConversationSlot(conversationId)
      if (existingSlot && existingSlot.transport.isClosed) {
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

      const fallbackMcpStatus: AcpMcpStatus = mcpPlan.hubUrlMissing ? 'hub_url_missing' : 'unsupported'

      const openFreshConversationSlot = async (): Promise<AcpSessionSlot> => {
        openedFreshSession = true
        latestObservedOccupancy = undefined
        if (existingSlot) {
          pool.destroySlot(existingSlot)
          existingSlot = undefined
        }
        clearStaleRuntimeOccupancy(conversationId, true)
        const slotRef: { current?: AcpSessionSlot } = {}
        const onContextOccupancyUpdate = makeSlotOccupancyObserver(conversationId, {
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
        const opened = await pool.openFreshSlot({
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
        })
        slotRef.current = opened
        return opened
      }

      const openColdResumedConversationSlot = async (
        binding: AcpConversationBinding,
      ): Promise<AcpSessionSlot> => {
        if (existingSlot) {
          pool.destroySlot(existingSlot)
          existingSlot = undefined
        }
        const slotRef: { current?: AcpSessionSlot } = {}
        const onContextOccupancyUpdate = makeSlotOccupancyObserver(conversationId, {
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
        const opened = await pool.openColdResumedSlot({
          agent,
          executionId: slotExecId,
          conversationId,
          parentConversationId: conversationId,
          nodeId,
          cwd,
          acpSessionId: binding.acpSessionId,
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
        })
        slotRef.current = opened
        return opened
      }

      let promptBlocks: Array<Record<string, unknown>>
      let slot: AcpSessionSlot
      let currentSegmentUsers: UserMessage[]

      let recoveredViaCrashResume = false
      if (route.kind === 'incremental_warm') {
        slot = existingSlot!
        activeSlot = slot
        pool.claimWarmSlot(slot)
        const warmSlot = slot
        warmSlot.onContextOccupancyUpdate = makeSlotOccupancyObserver(conversationId, {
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
        const { turnConstraint } = await buildExternalPromptContext(slot, {
          includeSessionOpen: false,
          readOnly: readOnlyActive,
        })
        currentSegmentUsers = route.tailUsers
        promptBlocks = buildAcpPromptBlocksFromUsers(route.tailUsers, {
          supportsImages: slot.initInfo.supportsImages,
          ...(turnConstraint !== undefined ? { turnConstraint } : {}),
        })
      } else if (route.kind === 'incremental_cold_resume') {
        try {
          slot = await openColdResumedConversationSlot(bindingBeforePrompt!)
          activeSlot = slot
          const { turnConstraint } = await buildExternalPromptContext(slot, {
            includeSessionOpen: false,
            readOnly: readOnlyActive,
          })
          currentSegmentUsers = route.tailUsers
          promptBlocks = buildAcpPromptBlocksFromUsers(route.tailUsers, {
            supportsImages: slot.initInfo.supportsImages,
            ...(turnConstraint !== undefined ? { turnConstraint } : {}),
          })
        } catch (err) {
          if (err instanceof HelmxError && err.code === 'acp_session_unresumable') {
            slot = await openFreshConversationSlot()
            activeSlot = slot
            const { prior, currentUsers } = {
              prior: nonSystem.slice(0, nonSystem.length - route.tailUsers.length),
              currentUsers: route.tailUsers,
            }
            currentSegmentUsers = currentUsers
            const { sessionContextPrefix, turnConstraint } = await buildExternalPromptContext(slot, {
              includeSessionOpen: true,
              readOnly: readOnlyActive,
            })
            promptBlocks = buildAcpPromptBlocksFromUsers(currentUsers, {
              supportsImages: slot.initInfo.supportsImages,
              ...(sessionContextPrefix !== undefined ? { sessionContextPrefix } : {}),
              handoffPrefix: buildHandoff(prior),
              ...(turnConstraint !== undefined ? { turnConstraint } : {}),
            })
            await emitConversationNotice(
              conversationId,
              'info',
              `ACP 会话已重建（${agent.name}）`,
              '该 ACP 代理会话已失效或无法跨进程恢复，已基于当前会话历史重建新进程会话。',
            )
          } else {
            throw err
          }
        }
      } else if (route.kind === 'unresumable_rebuild') {
        slot = await openFreshConversationSlot()
        activeSlot = slot
        currentSegmentUsers = route.currentUsers
        const { sessionContextPrefix, turnConstraint } = await buildExternalPromptContext(slot, {
          includeSessionOpen: true,
          readOnly: readOnlyActive,
        })
        promptBlocks = buildAcpPromptBlocksFromUsers(route.currentUsers, {
          supportsImages: slot.initInfo.supportsImages,
          ...(sessionContextPrefix !== undefined ? { sessionContextPrefix } : {}),
          handoffPrefix: buildHandoff(route.prior),
          ...(turnConstraint !== undefined ? { turnConstraint } : {}),
        })
        await emitConversationNotice(
          conversationId,
          'info',
          `ACP 会话已重建（${agent.name}）`,
          '该 ACP 代理不支持跨进程恢复，已基于当前会话历史重建新进程会话。',
        )
      } else if (route.kind === 'crash_recovery') {
        let recoveredViaResume = false
        if (route.canAttemptColdResume && bindingBeforePrompt !== null) {
          try {
            slot = await openColdResumedConversationSlot(bindingBeforePrompt)
            recoveredViaResume = true
          } catch (err) {
            if (options?.signal?.aborted || (err instanceof HelmxError && err.code === 'aborted')) {
              throw err
            }
            slot = await openFreshConversationSlot()
          }
        } else {
          slot = await openFreshConversationSlot()
        }
        activeSlot = slot
        recoveredViaCrashResume = recoveredViaResume
        // When the original ACP session was cold-resumed, it already retains prior context;
        // only fall back to the 32 KiB history handoff when opening a fresh replacement session.
        const needHandoff = !recoveredViaResume
        const { sessionContextPrefix, turnConstraint } = await buildExternalPromptContext(slot, {
          includeSessionOpen: openedFreshSession,
          readOnly: readOnlyActive,
        })
        currentSegmentUsers = recoveredViaResume && route.prefixMatched ? route.tailUsers : route.currentUsers
        promptBlocks = buildAcpPromptBlocksFromUsers(
          currentSegmentUsers,
          {
            supportsImages: slot.initInfo.supportsImages,
            ...(sessionContextPrefix !== undefined ? { sessionContextPrefix } : {}),
            ...(needHandoff ? { handoffPrefix: buildHandoff(route.prior) } : {}),
            interruptionNotice: INTERRUPTION_RECOVERY_NOTICE,
            ...(turnConstraint !== undefined ? { turnConstraint } : {}),
          },
        )
        await emitConversationNotice(
          conversationId,
          'warning',
          `ACP 中断恢复（${agent.name}）`,
          recoveredViaResume
            ? '检测到上次 ACP 回合在执行中意外中断，已尝试冷恢复并附带中断核对提示。'
            : '检测到上次 ACP 回合在执行中意外中断，已基于当前会话历史重建新 ACP 会话。',
        )
      } else {
        // Case 2: fresh_new (no binding, target/model/MCP changed, rewind, reset, compact, or LLM switch)
        slot = await openFreshConversationSlot()
        activeSlot = slot
        currentSegmentUsers = route.currentUsers
        const { sessionContextPrefix, turnConstraint } = await buildExternalPromptContext(slot, {
          includeSessionOpen: true,
          readOnly: readOnlyActive,
        })
        promptBlocks = buildAcpPromptBlocksFromUsers(route.currentUsers, {
          supportsImages: slot.initInfo.supportsImages,
          ...(sessionContextPrefix !== undefined ? { sessionContextPrefix } : {}),
          handoffPrefix: buildHandoff(route.prior),
          ...(turnConstraint !== undefined ? { turnConstraint } : {}),
        })
        if (route.reason === 'mcp_allow_changed' && route.prior.length > 0) {
          await emitConversationNotice(
            conversationId,
            'info',
            `ACP 会话已重建（${agent.name}）`,
            'MCP 工具权限配置已变更，已重建 ACP 会话并交接近期对话历史以应用最新权限。',
          )
        }
      }

      activeSlot = slot

      // Layer 1 (protocol mode): switch ACP session mode in-place when entering/leaving read-only mode.
      await pool.syncReadOnlyMode(slot, readOnlyActive, options?.signal)

      resolvedMcpStatus = slot.mcpStatus ?? (mcpPlan.hubUrlMissing ? 'hub_url_missing' : 'unsupported')

      const keepSyncedPrefix =
        route.kind === 'incremental_warm' ||
        route.kind === 'incremental_cold_resume' ||
        (route.kind === 'crash_recovery' && recoveredViaCrashResume && route.prefixMatched)
      const keptCount = keepSyncedPrefix ? (bindingBeforePrompt?.syncedNonSystemCount ?? 0) : 0
      const keptHash = keepSyncedPrefix ? (bindingBeforePrompt?.syncedNonSystemHash ?? '') : ''

      // Flush `inFlight: true` durably BEFORE sending `session/prompt` (crash recovery anchor).
      const inFlightBinding: AcpConversationBinding = {
        agentId: agent.id,
        acpSessionId: slot.acpSessionId,
        nodeId,
        cwd,
        syncedNonSystemCount: keptCount,
        syncedNonSystemHash: keptHash,
        mcpAllowKey,
        mcpStatus: resolvedMcpStatus,
        inFlight: true,
        resumable: slot.initInfo.resumable,
        loadable: slot.initInfo.loadable,
      }
      sessionDoc.set(conversationId, inFlightBinding)
      await sessionDoc.flush()
      bindingWrittenInFlight = true

      // Initialize ephemeral `acp_runtime` (including live `activeTurn`).
      // Durable `acp_turns` is intentionally NOT touched mid-turn (zero SQLite churn + stable settledTimelinePrefix).
      let initialOccupancy: AcpContextOccupancy | undefined = slot.contextOccupancy
      if (initialOccupancy === undefined && !openedFreshSession) {
        const prevBinding = turnsDoc.get(conversationId)?.lastBinding
        if (prevBinding !== undefined && prevBinding.agentId === agent.id && prevBinding.contextUsed !== undefined) {
          initialOccupancy = prevBinding.contextSize !== undefined
            ? { used: prevBinding.contextUsed, size: prevBinding.contextSize }
            : { used: prevBinding.contextUsed }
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

      const publishLiveRuntime = (
        trace: AcpTurnTrace,
        processState: AcpProcessState,
        occupancy?: AcpContextOccupancy,
      ): void => {
        const occ = occupancy ?? slot.contextOccupancy ?? latestObservedOccupancy
        setRuntimeState(conversationId, {
          agentId: agent.id,
          agentName: agent.name,
          nodeId,
          cwd,
          processState,
          mcpStatus: resolvedMcpStatus,
          ...occupancyFields(occ),
          activeTurn: trace,
        })
      }

      publishLiveRuntime(activeTrace, 'running', initialOccupancy)

      activeTurnOccupancyHandlers.set(conversationId, (occupancy) => {
        latestObservedOccupancy = occupancy
        if (!activeTrace) return
        activeTrace = {
          ...activeTrace,
          ...occupancyFields(occupancy),
          updatedAt: Date.now(),
        }
        if (occupancy.size === undefined) {
          delete activeTrace.contextSize
        }
        publishLiveRuntime(
          activeTrace,
          slot.status === 'awaiting_ask' ? 'awaiting_ask' : 'running',
          occupancy,
        )
      })

      stream.push({ type: 'start', partial })

      let steerRelayCount = 0

      const triggerSteerCancelIfPossible = (): void => {
        if (options?.signal?.aborted) return
        if (steerRelayCount >= MAX_STEER_RELAYS_PER_TURN) return
        if (activeSteerCancelController && !activeSteerCancelController.signal.aborted) {
          activeSteerCancelController.abort()
        }
      }

      unsubscribeSteer = turnCtx.onSteerAvailable?.(() => {
        triggerSteerCancelIfPossible()
      })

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
            // Catch any steer that arrived during slot startup before this prompt dispatched.
            if (
              steerRelayCount < MAX_STEER_RELAYS_PER_TURN &&
              !options?.signal?.aborted &&
              (turnCtx.peekQueuedSteers?.().length ?? 0) > 0
            ) {
              triggerSteerCancelIfPossible()
            }
          },
          onThinkingDelta: (delta) => {
            pushThinkingDelta(delta)
          },
          onTextDelta: (delta) => {
            sawTextChunksInSegment = true
            segmentText += ctx.host.redact(delta)
            pushTextDelta(delta)
          },
          onPermissionToolCall: (toolCallId) => {
            anchorToolCall(scopeSegmentToolCallId(segIndex, toolCallId))
          },
          onToolCallUpdate: (_toolCalls, _activeTool, rawToolCalls) => {
            if (!activeTrace) return
            const rawList = rawToolCalls ?? []
            latestSegmentRawToolCalls = rawList
            const segSteps = buildSegmentToolSteps(segIndex, rawList, nodeId)
            const allSteps = [...priorSegmentToolSteps, ...segSteps].slice(-MAX_STORED_TOOL_CALLS_PER_TURN)
            activeTrace = {
              ...activeTrace,
              toolSteps: allSteps,
              updatedAt: Date.now(),
            }
            publishLiveRuntime(
              activeTrace,
              segSlot.status === 'awaiting_ask' ? 'awaiting_ask' : 'running',
            )
          },
          onUsageUpdate: (usage) => {
            const combinedUsage = addAcpUsage(accumulatedUsage, usage)
            partial.usage = mapAcpUsageToPiUsage(combinedUsage)
            if (activeTrace && combinedUsage) {
              activeTrace = {
                ...activeTrace,
                usage: combinedUsage,
                updatedAt: Date.now(),
              }
              publishLiveRuntime(
                activeTrace,
                segSlot.status === 'awaiting_ask' ? 'awaiting_ask' : 'running',
              )
            }
          },
          onAskStateChange: (awaitingAsk) => {
            const nextStatus: AcpTurnStatus = awaitingAsk ? 'awaiting_ask' : 'running'
            const nextProcessState: AcpProcessState = awaitingAsk ? 'awaiting_ask' : 'running'
            if (activeTrace) {
              activeTrace = {
                ...activeTrace,
                status: nextStatus,
                updatedAt: Date.now(),
              }
              publishLiveRuntime(activeTrace, nextProcessState)
            } else {
              const currentOcc = segSlot.contextOccupancy ?? latestObservedOccupancy
              setRuntimeState(conversationId, {
                agentId: agent.id,
                agentName: agent.name,
                nodeId,
                cwd,
                processState: nextProcessState,
                mcpStatus: resolvedMcpStatus,
                ...occupancyFields(currentOcc),
                activeTurn: null,
              })
            }
          },
        })

        activeSteerCancelController = undefined

        if (options?.signal?.aborted) {
          throw new HelmxError('aborted', `ACP execution '${slotExecId}' aborted`, 499, {
            executionId: slotExecId,
          })
        }

        // If the upstream agent returned final text only in the `session/prompt` response without chunks:
        if (!sawTextChunksInSegment && result.text !== '') {
          segmentText += ctx.host.redact(result.text)
          pushTextDelta(result.text)
        }

        accumulatedUsage = addAcpUsage(accumulatedUsage, result.usage)

        const shouldCheckSteers =
          steerRelayCount < MAX_STEER_RELAYS_PER_TURN &&
          typeof turnCtx.consumeQueuedSteers === 'function' &&
          (result.cancelledForSteer === true || (turnCtx.peekQueuedSteers?.().length ?? 0) > 0)

        if (!shouldCheckSteers) {
          const finalSegSteps = buildSegmentToolSteps(segIndex, result.rawToolCalls, nodeId, {
            markRunningAsError: result.cancelledForSteer === true,
          })
          priorSegmentToolSteps = [...priorSegmentToolSteps, ...finalSegSteps].slice(
            -MAX_STORED_TOOL_CALLS_PER_TURN,
          )
          latestSegmentRawToolCalls = []
          if (result.cancelledForSteer === true && result.slotSurvived === true && !segSlot.transport.isClosed) {
            pool.markSlotIdle(segSlot)
          }
          break
        }

        const warmSlotUsable = result.slotSurvived !== false && !segSlot.transport.isClosed

        // Inspect live conversation config BEFORE consuming queued steers:
        // Case A — model switched mid-turn: leave queued steers untouched in `pi.inbox` and settle
        // cleanly so `pi-durable` immediately starts a fresh GenerationTask on the new model.
        const latestSummary = readLatestConversationSummary()
        const nextModel = latestSummary?.model?.trim() ?? ''
        if (nextModel !== '' && nextModel !== canonicalModelRef) {
          const finalSegSteps = buildSegmentToolSteps(segIndex, result.rawToolCalls, nodeId, {
            markRunningAsError: result.cancelledForSteer === true,
          })
          priorSegmentToolSteps = [...priorSegmentToolSteps, ...finalSegSteps].slice(
            -MAX_STORED_TOOL_CALLS_PER_TURN,
          )
          latestSegmentRawToolCalls = []
          if (warmSlotUsable && !segSlot.transport.isClosed) {
            pool.markSlotIdle(segSlot)
          }
          break
        }

        // Synchronously re-claim the warm slot before awaiting `consumeQueuedSteers` so no concurrent
        // capacity waiter can evict it mid-relay.
        if (warmSlotUsable) {
          pool.claimWarmSlot(segSlot)
        }

        const consumed = await turnCtx.consumeQueuedSteers!()

        if (options?.signal?.aborted) {
          throw new HelmxError('aborted', `ACP execution '${slotExecId}' aborted`, 499, {
            executionId: slotExecId,
          })
        }

        if (!consumed || consumed.length === 0) {
          // Steer was withdrawn during cancel drain (or already consumed): finish cleanly with current output.
          const finalSegSteps = buildSegmentToolSteps(segIndex, result.rawToolCalls, nodeId, {
            markRunningAsError: result.cancelledForSteer === true,
          })
          priorSegmentToolSteps = [...priorSegmentToolSteps, ...finalSegSteps].slice(
            -MAX_STORED_TOOL_CALLS_PER_TURN,
          )
          latestSegmentRawToolCalls = []
          if (warmSlotUsable && !segSlot.transport.isClosed) {
            pool.markSlotIdle(segSlot)
          }
          break
        }

        // Case B — same model: check whether `thinkingLevel` changed mid-turn and stay in this warm run.
        const thinkingSummary = readLatestConversationSummary() ?? latestSummary
        const thinkingSummaryModel = thinkingSummary?.model?.trim() ?? ''
        const rawNextThinking = thinkingSummary?.thinkingLevel?.trim() ?? ''
        let thinkingLevelChanged = false
        if (
          thinkingSummary !== undefined &&
          (thinkingSummaryModel === canonicalModelRef || (thinkingSummaryModel === '' && rawNextThinking !== ''))
        ) {
          const nextRequestedEffort =
            rawNextThinking !== '' &&
            (model.reasoning || model.id.endsWith(`/${ACP_DEFAULT_MODEL_SEGMENT}`))
              ? rawNextThinking
              : undefined
          let nextThinkingLevel = currentThinkingLevel
          try {
            nextThinkingLevel = resolveAgentModelAndThinking(
              agent,
              parsedModel.upstreamModelId,
              nextRequestedEffort,
            ).thinkingLevel
          } catch {
            // Keep currentThinkingLevel if the latest summary carries an unsupported effort value.
          }
          if (nextThinkingLevel !== currentThinkingLevel) {
            currentThinkingLevel = nextThinkingLevel
            thinkingLevelChanged = true
            if (currentThinkingLevel !== undefined) {
              partial.providerThinkingLevel = currentThinkingLevel
            } else {
              delete partial.providerThinkingLevel
            }
          }
        }

        // Finalize interrupted segment's tool steps (marking any still-running tool as error/cancelled).
        const finishedSegSteps = buildSegmentToolSteps(segIndex, result.rawToolCalls, nodeId, {
          markRunningAsError: true,
        })
        priorSegmentToolSteps = [...priorSegmentToolSteps, ...finishedSegSteps].slice(
          -MAX_STORED_TOOL_CALLS_PER_TURN,
        )
        latestSegmentRawToolCalls = []

        // Close open blocks and record exact `afterContentIndex` anchor for every consumed steer.
        closeThinkingBlock()
        closeTextBlock()
        const anchorIndex = partial.content.length
        for (const c of consumed) {
          steeredInputs.push({
            entryId: String(c.entryId),
            afterContentIndex: anchorIndex,
          })
        }

        // Publish live runtime `activeTrace.steeredInputs` immediately so Web renders the split live.
        activeTrace = {
          ...activeTrace,
          status: 'running',
          toolSteps: [...priorSegmentToolSteps],
          steeredInputs: [...steeredInputs],
          ...(currentThinkingLevel !== undefined ? { thinkingLevel: currentThinkingLevel } : {}),
          ...(accumulatedUsage !== undefined ? { usage: accumulatedUsage } : {}),
          updatedAt: Date.now(),
        }
        if (currentThinkingLevel === undefined) {
          delete activeTrace.thinkingLevel
        }
        publishLiveRuntime(activeTrace, 'running')

        const newSteerUsers = consumed.map(consumedSteerToUserMessage)
        const priorConsumedSteers = [...consumedSteerUsers]
        consumedSteerUsers.push(...newSteerUsers)

        // Re-check read-only mode live (Plan Mode could have been toggled mid-turn).
        const nextReadOnlyActive = isConversationReadOnly(ctx, conversationId)

        if (warmSlotUsable && !segSlot.transport.isClosed) {
          // Warm continuation on the surviving slot: sync updated thinking level / read-only mode,
          // then send `<steered_turn_context>` + fresh turn constraints + new steer user(s).
          if (thinkingLevelChanged) {
            await pool.applyModelAndThinking(
              segSlot,
              modelOption,
              currentThinkingLevel,
              options?.signal,
              isSyntheticDefault,
            )
          }
          await pool.syncReadOnlyMode(segSlot, nextReadOnlyActive, options?.signal)
          const { turnConstraint: nextTurnConstraint } = await buildExternalPromptContext(segSlot, {
            includeSessionOpen: false,
            readOnly: nextReadOnlyActive,
          })
          const steeredTurnContext = buildSteeredTurnContextPrefix({
            interruptedUsers: currentSegmentUsers,
            partialAssistantText: segmentText,
            toolSteps: finishedSegSteps,
            redact: (s) => ctx.host.redact(s),
          })
          promptBlocks = buildAcpPromptBlocksFromUsers(newSteerUsers, {
            supportsImages: segSlot.initInfo.supportsImages,
            ...(steeredTurnContext !== undefined ? { steeredTurnContext } : {}),
            ...(nextTurnConstraint !== undefined ? { turnConstraint: nextTurnConstraint } : {}),
            redact: (s) => ctx.host.redact(s),
          })
        } else {
          // Cancel drain timed out (or transport closed) and slot was destroyed: honestly fall back to
          // opening a fresh slot + 32 KiB handoff inside the SAME `streamSimple` loop.
          activeSlot = undefined
          slot = await openFreshConversationSlot()
          activeSlot = slot
          resolvedMcpStatus = slot.mcpStatus ?? (mcpPlan.hubUrlMissing ? 'hub_url_missing' : 'unsupported')
          await pool.syncReadOnlyMode(slot, nextReadOnlyActive, options?.signal)

          // Update durable in-flight binding to the replacement `acpSessionId` for crash recovery honesty.
          const replacementInFlightBinding: AcpConversationBinding = {
            agentId: agent.id,
            acpSessionId: slot.acpSessionId,
            nodeId,
            cwd,
            syncedNonSystemCount: 0,
            syncedNonSystemHash: '',
            mcpAllowKey,
            mcpStatus: resolvedMcpStatus,
            inFlight: true,
            resumable: slot.initInfo.resumable,
            loadable: slot.initInfo.loadable,
          }
          sessionDoc.set(conversationId, replacementInFlightBinding)
          await sessionDoc.flush()

          const partialSnapshot: AssistantMessage = {
            ...partial,
            content: partial.content.map((b) => ({ ...b })),
            stopReason: 'stop',
          }
          const snapshotTrace: AcpTurnTrace = {
            ...activeTrace,
            toolSteps: [...priorSegmentToolSteps],
          }
          const handoffTurns = archivedTurnsForHandoff
            ? [...archivedTurnsForHandoff, snapshotTrace]
            : [snapshotTrace]
          const { sessionContextPrefix, turnConstraint: nextTurnConstraint } = await buildExternalPromptContext(slot, {
            includeSessionOpen: true,
            readOnly: nextReadOnlyActive,
          })
          const handoffPrefix = buildConversationHistoryHandoff(
            [...nonSystem, ...priorConsumedSteers, partialSnapshot],
            ACP_HANDOFF_BUDGET_BYTES,
            {
              archivedTurns: handoffTurns,
              redact: (s) => ctx.host.redact(s),
            },
          )
          promptBlocks = buildAcpPromptBlocksFromUsers(newSteerUsers, {
            supportsImages: slot.initInfo.supportsImages,
            ...(sessionContextPrefix !== undefined ? { sessionContextPrefix } : {}),
            ...(handoffPrefix !== undefined ? { handoffPrefix } : {}),
            ...(nextTurnConstraint !== undefined ? { turnConstraint: nextTurnConstraint } : {}),
            redact: (s) => ctx.host.redact(s),
          })
        }

        currentSegmentUsers = newSteerUsers
        currentSegmentIndex += 1
        steerRelayCount += 1
      }

      closeThinkingBlock()
      closeTextBlock()

      partial.usage = mapAcpUsageToPiUsage(accumulatedUsage)
      partial.stopReason = 'stop'

      const finishedAt = Date.now()
      const absorbedNonSystem = [...nonSystem, ...consumedSteerUsers, partial]
      const slotClosedAtEnd = slot.transport.isClosed
      const settledBinding: AcpConversationBinding = {
        agentId: agent.id,
        acpSessionId: slot.acpSessionId,
        nodeId,
        cwd,
        syncedNonSystemCount: slotClosedAtEnd ? 0 : absorbedNonSystem.length,
        syncedNonSystemHash: slotClosedAtEnd ? '' : computeNonSystemPrefixHash(absorbedNonSystem),
        mcpAllowKey,
        mcpStatus: resolvedMcpStatus,
        inFlight: false,
        resumable: slot.initInfo.resumable,
        loadable: slot.initInfo.loadable,
      }
      sessionDoc.set(conversationId, settledBinding)
      await sessionDoc.flush()
      bindingWrittenInFlight = false

      const finalOccupancy = slot.contextOccupancy ?? latestObservedOccupancy
      const finalToolSteps = priorSegmentToolSteps
      const archivedTrace: AcpTurnTrace = {
        ...activeTrace,
        status: 'completed',
        toolSteps: finalToolSteps,
        ...(steeredInputs.length > 0 ? { steeredInputs: [...steeredInputs] } : {}),
        ...(accumulatedUsage !== undefined ? { usage: accumulatedUsage } : {}),
        ...occupancyFields(finalOccupancy),
        updatedAt: finishedAt,
        finishedAt,
      }
      if (finalOccupancy !== undefined && finalOccupancy.size === undefined) {
        delete archivedTrace.contextSize
      }

      const bindingSummary: AcpBindingSummary = {
        agentId: agent.id,
        agentName: agent.name,
        nodeId,
        cwd,
        mcpStatus: resolvedMcpStatus,
        ...occupancyFields(finalOccupancy),
        updatedAt: finishedAt,
      }
      await archiveTurnDoc(archivedTrace, bindingSummary)

      setRuntimeState(conversationId, {
        agentId: agent.id,
        agentName: agent.name,
        nodeId,
        cwd,
        processState: slot.transport.isClosed ? 'standby' : 'warm',
        mcpStatus: resolvedMcpStatus,
        ...occupancyFields(finalOccupancy),
        activeTurn: null,
      })

      stream.push({ type: 'done', reason: 'stop', message: partial })
      stream.end(partial)
    } catch (err) {
      closeThinkingBlock()
      closeTextBlock()

      const finishedAt = Date.now()
      const isAbort =
        Boolean(options?.signal?.aborted) ||
        (err instanceof HelmxError && err.code === 'aborted')
      // During graceful host shutdown (`ctx.host.isClosing`), `pi-durable` reverts the in-flight
      // `GenerationTask` back to `pending` via `writeAtClose()` so it resumes automatically on next
      // boot. Preserve the durable `inFlight: true` anchor & cursor (and avoid archiving a phantom
      // `aborted` trace) so next boot converges onto the exact same `crash_recovery` path as a crash.
      const preserveInFlightForRestart = isAbort && promptDispatched && ctx.host.isClosing === true

      const sessionInvalidated = !isAbort && isAcpSessionInvalidatedError(err)
      if (activeSlot && sessionInvalidated) {
        pool.destroySlot(activeSlot)
      } else if (activeSlot && !activeSlot.transport.isClosed && activeSlot.status === 'running') {
        pool.markSlotIdle(activeSlot)
      }

      if (!preserveInFlightForRestart && sessionInvalidated) {
        // Poisoned/lost upstream session: discard binding so the next turn starts cleanly with a fresh session.
        sessionDoc.set(conversationId, null)
        await sessionDoc.flush().catch(() => {})
      } else if (bindingWrittenInFlight && !preserveInFlightForRestart) {
        const prevBinding = sessionDoc.get(conversationId)
        if (prevBinding) {
          // If prompt was already dispatched before manual abort/error, clear cursor count so the next
          // turn (e.g. manual Continue) rebuilds cleanly instead of assuming an intact cursor.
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
          ? formatNonRetryablePostDispatchError(err, (s) => ctx.host.redact(s))
          : ctx.host.redact(errorMessageOf(err))

      const finalOccupancy = activeSlot?.contextOccupancy ?? latestObservedOccupancy
      if (activeTrace && !preserveInFlightForRestart) {
        const latestSegSteps = buildSegmentToolSteps(
          currentSegmentIndex,
          latestSegmentRawToolCalls,
          turnCtx.nodeId,
          { markRunningAsError: true },
        )
        const finalToolSteps = [...priorSegmentToolSteps, ...latestSegSteps].slice(
          -MAX_STORED_TOOL_CALLS_PER_TURN,
        )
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
        if (finalOccupancy !== undefined && finalOccupancy.size === undefined) {
          delete archivedTrace.contextSize
        }
        const failureBindingSummary: AcpBindingSummary | undefined =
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
        await archiveTurnDoc(archivedTrace, failureBindingSummary)
      }

      if (resolvedAgent) {
        setRuntimeState(conversationId, {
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
      if (!isAbort) {
        partial.errorMessage = errorMessage
      }
      stream.push({ type: 'error', reason: isAbort ? 'aborted' : 'error', error: partial })
      stream.end(partial)
    } finally {
      activeSteerCancelController = undefined
      unsubscribeSteer?.()
      activeTurnOccupancyHandlers.delete(conversationId)
      releaseInFlight()
    }
  }

  const provider: Provider = {
    id: ACP_PROVIDER_ID,
    name: 'ACP Agents',
    auth: {
      apiKey: {
        name: 'Configured ACP Agent',
        check: async () => ({
          type: 'api_key',
          source: 'builtin:acp configured external agents',
        }),
        resolve: async ({ signal }) => {
          signal.throwIfAborted()
          return {
            auth: { apiKey: 'acp-runtime' },
            source: 'builtin:acp configured external agents',
          }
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
    stream: (model, context, options) =>
      startTurnStream(model, context, options as SimpleStreamOptions | undefined),
    streamSimple: (model, context, options) =>
      startTurnStream(model, context, options),
  }

  const handedTo = (conversationId: number, turn: AcpTurnTrace): number | undefined =>
    turn.llmHandedOverAt ?? volatileHandover.get(conversationId)?.get(turn.turnId)

  /** Drops in-memory hand-overs of turns that have left the archive (rewind or the 50-turn cap). */
  const pruneVolatileHandover = (conversationId: number, turns: readonly AcpTurnTrace[]): void => {
    const volatile = volatileHandover.get(conversationId)
    if (volatile === undefined) return
    const archived = new Set(turns.map((turn) => turn.turnId))
    for (const turnId of volatile.keys()) if (!archived.has(turnId)) volatile.delete(turnId)
    if (volatile.size === 0) volatileHandover.delete(conversationId)
  }

  /**
   * Records the hand-over on the archived turns before the summary leaves, whatever becomes of the run that
   * receives it. Only a full archive (`413`) falls back to this plugin instance's memory. Any other write
   * failure leaves the turns unrecorded (the summary may repeat until a record succeeds) and is reported as a
   * notification; when the store itself is failing the kernel already reports that fault.
   */
  const recordHandover = (conversationId: number, turns: readonly AcpTurnTrace[], runSeq: number): void => {
    let full = false
    const write = (): void => {
      const doc = turnsDoc.get(conversationId)
      if (!doc) return
      const ids = new Set(turns.map((turn) => turn.turnId))
      turnsDoc.set(conversationId, {
        ...doc,
        turns: doc.turns.map((turn): AcpTurnTrace => (ids.has(turn.turnId) ? { ...turn, llmHandedOverAt: runSeq } : turn)),
      })
      void turnsDoc.flush().catch(() => {})
    }
    try {
      // A deleted conversation simply has nothing left to record.
      ignoreConversationNotFound(write)
    } catch (error) {
      if (!(error instanceof HelmxError && error.code === 'plugin_doc_too_large')) {
        void emitConversationNotice(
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
    const volatile = volatileHandover.get(conversationId) ?? new Map<string, number>()
    for (const turn of turns) volatile.set(turn.turnId, runSeq)
    volatileHandover.set(conversationId, volatile)
  }

  /** Derived from the archive and the conversation summary, so a Hub restart or plugin reload changes nothing. */
  const buildBeforeTurnHandoffSection = (conversationId: number, conversation: ConversationSummary): string | undefined => {
    const turns = ignoreConversationNotFound(() => turnsDoc.get(conversationId))?.turns ?? []
    pruneVolatileHandover(conversationId, turns)
    // The receiving run is identified by the completion count it started at: that count only advances when
    // a run settles, so the run's later model requests keep the summary while any later run gets nothing twice.
    const carried = turns.filter((turn) => handedTo(conversationId, turn) === conversation.completionSeq)
    const fresh = turns.filter((turn) => handedTo(conversationId, turn) === undefined)
    if (fresh.length > 0) recordHandover(conversationId, fresh, conversation.completionSeq)
    const handed = [...carried, ...fresh]
    return handed.length === 0 ? undefined : buildAcpWorkspaceHandoffSummary(handed, (s) => ctx.host.redact(s))
  }

  return {
    provider,
    syncModels,
    handleSlotClosed,
    invalidateConversationContextOccupancy,
    attachAssistantEntryId,
    handleConversationReset,
    handleConversationRewind,
    inheritForkedTurns,
    forgetConversation,
    buildBeforeTurnHandoffSection,
    resetDispatchedGuards: () => {
      dispatchedTaskIds.clear()
      forkInheritedIds.clear()
    },
  }
}
