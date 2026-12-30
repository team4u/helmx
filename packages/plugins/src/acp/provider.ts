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
import { canReadAgent, canReadBinding, guardExecution } from './access.js'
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
  computeSessionContextHash,
  decideAcpTurnRoute,
  selectTurnMessages,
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
  type AcpSessionRuntimeDoc,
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
const EMPTY_CURSOR = { syncedNonSystemCount: 0, syncedNonSystemHash: '' }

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
}

type SlotIdentity = Pick<AcpBindingSummary, 'agentId' | 'agentName' | 'nodeId' | 'cwd'>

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

    const synthetic = isAgentDefaultModelAllowed(agent)
    const options: AcpAgentConfig['selectedModels'] = synthetic
      ? [{ id: ACP_DEFAULT_MODEL_SEGMENT }]
      : agent.selectedModels
    for (const opt of options) {
      const hasKnownWindow = typeof opt.contextWindow === 'number' && Number.isSafeInteger(opt.contextWindow) && opt.contextWindow > 0
      out.push({
        ...shared,
        id: `${agent.id}/${opt.id}`,
        name: synthetic ? `${agent.name} (Default)` : opt.displayName?.trim() || `${agent.name} · ${opt.id}`,
        input: [...input],
        ...buildThinkingLevelMap(isLockedInlineEffortModel(opt) ? undefined : opt.supportedThinkingValues),
        contextWindow: hasKnownWindow ? opt.contextWindow! : ACP_COMPAT_DEFAULT_CONTEXT_WINDOW,
        helmxContextWindowKnown: hasKnownWindow,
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
  const combined: AcpUsage = {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  }
  for (const key of ['cacheReadTokens', 'cacheWriteTokens', 'thoughtTokens'] as const) {
    if (a[key] !== undefined || b[key] !== undefined) combined[key] = (a[key] ?? 0) + (b[key] ?? 0)
  }
  return combined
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

function hasOccupancy(summary: { contextUsed?: number; contextSize?: number } | undefined, clearSize: boolean): boolean {
  return summary?.contextUsed !== undefined || (clearSize && summary?.contextSize !== undefined)
}

function clearOccupancy<T extends { contextUsed?: number; contextSize?: number; updatedAt: number }>(summary: T, clearSize: boolean): T {
  const next = { ...summary, updatedAt: Date.now() }
  delete next.contextUsed
  if (clearSize) delete next.contextSize
  return next
}

function isTurnAborted(signal: AbortSignal | undefined, err: unknown): boolean {
  return signal?.aborted === true || (err instanceof HelmxError && err.code === 'aborted')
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
  readonly mcpConnected: boolean
  readonly profileResources?: string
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
  if (!params.profileResources && providers.length === 0) return { sessionOpen, turnConstraint }

  const { mcpConnected } = params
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

  if (params.profileResources) {
    const lines: string[] = []
    for (const [id, fields] of [['get', 'id'], ['read_resource', 'id, resourceId']] as const) {
      const tool = input.mcp.resolveActionTool(`core:profiles.${id}`)
      if (tool) lines.push(`Profile ${id} via ${tool.kind === 'direct' ? tool.toolName : `${tool.metaToolName}(${tool.actionId})`} with ${fields}.`)
    }
    lines.push(params.profileResources)
    turnConstraint.push({ pluginId: 'core:profiles', id: 'profile.resources', priority: 55, text: lines.join('\n') })
  }
  for (const provider of providers) {
    checkAborted()
    if (typeof provider.impl?.buildContext !== 'function') continue
    let items: readonly ExternalAgentContextContribution[]
    try {
      items = await provider.impl.buildContext(input)
    } catch (err: unknown) {
      if (isTurnAborted(params.signal, err)) throw err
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
  const toolAnchorById = new Map<string, number>()
  let block: ThinkingContent | TextContent | undefined
  let contentIndex = 0

  const closeAll = (): void => {
    if (!block) return
    const content = block.type === 'thinking' ? block.thinking : block.text
    stream.push({ type: `${block.type}_end`, contentIndex, content, partial })
    block = undefined
  }
  const push = (type: 'thinking' | 'text', raw: string) => {
    const delta = redact(raw)
    if (!delta) return ''
    if (block?.type !== type) {
      closeAll()
      contentIndex = partial.content.length
      block = type === 'thinking' ? { type, thinking: '' } : { type, text: '' }
      partial.content.push(block)
      stream.push({ type: `${type}_start`, contentIndex, partial })
    }
    if (block.type === 'thinking') block.thinking += delta
    else block.text += delta
    stream.push({ type: `${type}_delta`, contentIndex, delta, partial })
    return delta
  }
  return {
    closeAll,
    pushThinking: (delta: string) => push('thinking', delta),
    pushText: (delta: string) => push('text', delta),
    anchorToolCall(scopedToolCallId: string): number {
      const existing = toolAnchorById.get(scopedToolCallId)
      if (existing !== undefined) return existing
      closeAll()
      const idx = partial.content.length
      toolAnchorById.set(scopedToolCallId, idx)
      return idx
    },
  }
}

// Only the current segment can still change. Keep earlier segments frozen even if the
// agent reuses call IDs after a steer or a process replacement.
function createTurnTools(nodeId: string, redact: (s: string) => string, anchor: (id: string) => number) {
  let settled: ExternalTurnToolStep[] = []
  let pending: readonly AcpRawToolCallState[] = []
  const scopedId = (segment: number, id: string) => segment === 0 ? id : `seg${segment}:${id}`
  const combined = (steps: ExternalTurnToolStep[]) => [...settled, ...steps].slice(-MAX_STORED_TOOL_CALLS_PER_TURN)

  const project = (segment: number, calls: readonly AcpRawToolCallState[], interrupted: boolean) => {
    const endedAt = Date.now()
    const steps = calls.slice(-MAX_STORED_TOOL_CALLS_PER_TURN).flatMap(call => {
      const toolCallId = scopedId(segment, call.toolCallId)
      return normalizeAcpToolCallSteps(segment ? { ...call, toolCallId } : call, {
        afterContentIndex: anchor(toolCallId), nodeId, redact,
      })
    }).slice(-MAX_STORED_TOOL_CALLS_PER_TURN)
    if (!interrupted) return steps
    return steps.map(step => step.status !== 'running' ? step : {
      ...step, status: 'error' as const, isError: true, endedAt,
      ...(step.startedAt !== undefined ? { durationMs: Math.max(0, endedAt - step.startedAt) } : {}),
    })
  }

  return {
    anchorPermission: (segment: number, id: string) => anchor(scopedId(segment, id)),
    update(segment: number, calls: readonly AcpRawToolCallState[]) {
      pending = calls
      return combined(project(segment, calls, false))
    },
    finish(segment: number, calls: readonly AcpRawToolCallState[], interrupted: boolean) {
      const steps = project(segment, calls, interrupted)
      settled = combined(steps)
      pending = []
      return steps
    },
    snapshot(segment: number) {
      return pending.length ? combined(project(segment, pending, true)) : settled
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

  setRuntimeState(conversationId: number, info: Omit<AcpSessionRuntimeDoc, 'updatedAt'>): void {
    try {
      this.runtimeDoc.set(conversationId, compactAcpRuntimeDoc({ ...info, updatedAt: Date.now() }))
    } catch {
      // Ignore transient doc update errors during shutdown/delete.
    }
  }

  clearStaleRuntimeOccupancy(conversationId: number, clearSize: boolean): void {
    ignoreConversationNotFound(() => {
      const prev = this.runtimeDoc.get(conversationId)
      if (prev && hasOccupancy(prev, clearSize)) this.runtimeDoc.set(conversationId, clearOccupancy(prev, clearSize))
    })
  }

  invalidateProjection(conversationId: number, clearSize: boolean, selectTurns?: (turns: AcpTurnTrace[]) => AcpTurnTrace[]): void {
    const slot = this.pool.getConversationSlot(conversationId)
    if (slot) slot.contextOccupancy = undefined
    this.clearStaleRuntimeOccupancy(conversationId, clearSize)
    this.mutateTurnsDoc(conversationId, (prev) => {
      if (!prev) return undefined
      const turns = selectTurns?.(prev.turns) ?? prev.turns
      if (turns.length === prev.turns.length && !hasOccupancy(prev.lastBinding, clearSize)) return undefined
      return { turns, ...(prev.lastBinding ? { lastBinding: clearOccupancy(prev.lastBinding, clearSize) } : {}) }
    })
  }

  attachAssistantEntryId(conversationId: number, turnId: string, entryId: number): void {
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
    this.invalidateProjection(conversationId, true, () => [])
  }

  handleConversationRewind(conversationId: number, omittedEntryIds: readonly number[]): void {
    const omitted = new Set(omittedEntryIds)
    this.invalidateProjection(conversationId, false, (turns) => turns.filter((t) => !t.assistantEntryId || !omitted.has(t.assistantEntryId)))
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
        ? sourceDoc.turns.filter((t) => t.assistantEntryId !== undefined && t.assistantEntryId <= forkEntryId)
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

  observeOccupancy(conversationId: number, identity: SlotIdentity, slot: AcpSessionSlot | undefined, fallback: AcpMcpStatus, occupancy: AcpContextOccupancy): void {
    const active = this.activeTurnOccupancyHandlers.get(conversationId)
    if (active) return active(occupancy)

    const fields = occupancyFields(occupancy)
    this.setRuntimeState(conversationId, {
      ...identity,
      processState: !slot ? 'running' : slot.transport.isClosed ? 'standby' : slot.status === 'idle' ? 'warm' : slot.status,
      mcpStatus: slot?.mcpStatus ?? fallback,
      ...fields,
      activeTurn: null,
    })
    this.mutateTurnsDoc(conversationId, (existing) => {
      if (existing?.lastBinding?.agentId !== identity.agentId) return undefined
      const lastBinding = { ...existing.lastBinding, ...fields, updatedAt: Date.now() }
      if (occupancy.size === undefined) delete lastBinding.contextSize
      return { ...existing, lastBinding }
    }, true)
  }

  watchIdleSlot(slot: AcpSessionSlot, identity: SlotIdentity): void {
    // A warm process can outlive the turn. Its listener must not retain the stream or transcript.
    slot.onContextOccupancyUpdate = occupancy => this.observeOccupancy(slot.conversationId, identity, slot, slot.mcpStatus, occupancy)
  }

  handleSlotClosed(slot: AcpSessionSlot): void {
    if (this.activeTurnOccupancyHandlers.has(slot.conversationId)) return
    let prev: AcpSessionRuntimeDoc | null
    try {
      prev = this.runtimeDoc.get(slot.conversationId)
    } catch {
      return
    }
    if (!prev || prev.agentId !== slot.agentId) return
    const binding = slot.contextOccupancy ? clearOccupancy(prev, true) : prev
    this.setRuntimeState(slot.conversationId, {
      ...binding,
      ...occupancyFields(slot.contextOccupancy),
      processState: 'standby',
      mcpStatus: slot.mcpStatus,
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
    const turns = ignoreConversationNotFound(() => this.turnsDoc.get(conversationId))?.turns
      .filter(turn => canReadBinding(this.ctx.host, turn, conversationId)) ?? []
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
    try {
      const ids = new Set(turns.map((t) => t.turnId))
      this.mutateTurnsDoc(conversationId, (doc) => doc ? {
        ...doc,
        turns: doc.turns.map((t) => ids.has(t.turnId) ? { ...t, llmHandedOverAt: runSeq } : t),
      } : undefined)
      return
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
    }
    const volatile = this.volatileHandover.get(conversationId) ?? new Map<string, number>()
    for (const turn of turns) volatile.set(turn.turnId, runSeq)
    this.volatileHandover.set(conversationId, volatile)
  }
}

export function createAcpProvider(deps: AcpProviderDeps) {
  const { ctx, pool, getAgents, getAgent, sessionDoc, turnsDoc, runtimeDoc } = deps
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
    const turnCtx = ctx.host.resolveTurnRequest(options?.signal)
    if (turnCtx === undefined) {
      throw new HelmxError(
        'acp_stateless_completion_unsupported',
        `Model '${ACP_PROVIDER_ID}/${model.id}' is a stateful external ACP agent and does not support stateless single-shot completion`,
        409,
        { provider: ACP_PROVIDER_ID, modelId: model.id },
      )
    }
    const stream = createAssistantMessageEventStream()
    const ceiling = ctx.host.captureDelegation()
    const subjects = [...ceiling.subjects, `agent:${turnCtx.conversationId}`]
    void ctx.host.withDelegation({ ...ceiling, subjects }, () => runConversationTurn(stream, model, context, turnCtx, options))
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
    const { conversationId, nodeId, cwd } = turnCtx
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

    using lifetime = new DisposableStack()
    lifetime.defer(pool.trackInFlight(turnId))
    let promptDispatched = false
    let slot: AcpSessionSlot | undefined
    let activeTrace: AcpTurnTrace | undefined
    let bindingWrittenInFlight = false
    let location: SlotIdentity | undefined
    let resolvedMcpStatus: AcpMcpStatus = 'unsupported'
    let openedFreshSession = false
    let latestObservedOccupancy: AcpContextOccupancy | undefined

    const tools = createTurnTools(nodeId, redact, emitter.anchorToolCall)
    let currentSegmentIndex = 0
    let accumulatedUsage: AcpUsage | undefined
    const steeredInputs: ExternalTurnSteeredInput[] = []
    const consumedSteerUsers: UserMessage[] = []

    // Only successful turns replace live usage with the accumulated segment total.
    // A failed warm resume without an occupancy sample keeps the previous binding.
    const settleTurn = async (
      finishedAt: number,
      outcome: { status: 'completed'; slotClosed: boolean } | { status: 'failed' | 'aborted'; error: string; preserveInFlight: boolean },
    ) => {
      if (!location) return
      const occupancy = slot?.contextOccupancy ?? latestObservedOccupancy
      const summary = { ...location, mcpStatus: resolvedMcpStatus, ...occupancyFields(occupancy) }
      const completed = outcome.status === 'completed'
      if (activeTrace && (completed || !outcome.preserveInFlight)) {
        const trace: AcpTurnTrace = {
          ...activeTrace,
          status: outcome.status,
          toolSteps: tools.snapshot(currentSegmentIndex),
          ...(steeredInputs.length ? { steeredInputs: [...steeredInputs] } : {}),
          ...(completed && accumulatedUsage ? { usage: accumulatedUsage } : {}),
          ...occupancyFields(occupancy),
          ...(!completed ? { lastError: outcome.error } : {}),
          updatedAt: finishedAt,
          finishedAt,
        }
        if (occupancy && occupancy.size === undefined) delete trace.contextSize
        const binding = completed || occupancy || openedFreshSession ? { ...summary, updatedAt: finishedAt } : undefined
        await docs.archiveTurnDoc(conversationId, trace, binding)
      }
      const closed = completed ? outcome.slotClosed : !slot || slot.transport.isClosed
      docs.setRuntimeState(conversationId, { ...summary, processState: closed ? 'standby' : 'warm', activeTurn: null })
    }

    try {
      // === Phase 1: Resolve agent/model, route session, open/claim slot & build initial prompt ===
      const parsedModel = parseAcpModelId(model.id)
      if (!parsedModel) {
        throw new HelmxError('acp_model_not_allowed', `Invalid ACP model reference '${canonicalModelRef}'`, 400, { model: canonicalModelRef })
      }
      const assertRun = guardExecution(ctx.host, conversationId, parsedModel.agentId, nodeId)
      assertRun()
      const agent = getAgent(parsedModel.agentId)
      if (!agent) throw new HelmxError('acp_agent_not_found', `ACP agent '${parsedModel.agentId}' is not configured`, 404, { agentId: parsedModel.agentId })
      if (!agent.enabled) throw new HelmxError('acp_agent_disabled', `ACP agent '${parsedModel.agentId}' is disabled`, 409, { agentId: parsedModel.agentId })
      const identity = { agentId: agent.id, agentName: agent.name, nodeId, cwd }
      location = identity
      lifetime.defer(() => {
        if (slot && !slot.transport.isClosed) docs.watchIdleSlot(slot, identity)
      })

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
          return ctx.host.getConversation(conversationId)
        } catch {
          return undefined
        }
      }

      // Strict location rule: existing conversations ALWAYS execute on `(turnCtx.nodeId, turnCtx.cwd)`.
      const isTopLevel = turnCtx.parentConversationId === undefined
      const enableFormElicitation = isTopLevel && (readLatestConv()?.ownedBy ?? 'human') === 'human'
      const slotExecId = conversationSlotExecutionId(conversationId)

      const nonSystem = extractNonSystemMessages(context.messages)
      const systemSections = extractSystemSections(context.messages)
      const readOnlyActive = isConversationReadOnly(ctx, conversationId)
      const bindingBeforePrompt = sessionDoc.get(conversationId)
      const buildHandoff = (prior: readonly NonSystemMessage[], trace?: AcpTurnTrace) => {
        const archived = ignoreConversationNotFound(() => turnsDoc.get(conversationId))?.turns
          .filter(turn => canReadBinding(ctx.host, turn, conversationId)) ?? []
        return buildConversationHistoryHandoff(prior, ACP_HANDOFF_BUDGET_BYTES, {
          archivedTurns: trace ? [...archived, trace] : archived,
          redact,
        })
      }

      const mcpPlan = await pool.resolveConversationMcpPlan({ conversationId, profileId: turnCtx.profileId, nodeId, isTopLevel })
      const mcpAllowKey = mcpPlan.allowActionsKey
      const fallbackMcpStatus: AcpMcpStatus = mcpPlan.hubUrlMissing ? 'hub_url_missing' : 'unsupported'

      const buildExternalPromptContext = async (mcpConnected: boolean, readOnly: boolean) => {
        const collected = await collectExternalAgentContext({
          ctx,
          conversation: readLatestConv(),
          nodeId,
          cwd,
          isTopLevel,
          readOnly,
          mcpConnected,
          profileResources: systemSections.get('profile.resources'),
          allowActions: mcpPlan.allowActions,
          signal: options?.signal,
        })
        const sessionContextPrefix = buildAcpSessionContextPrefix({
          profileSystemPrompt: await resolveProfileSystemPrompt(ctx, turnCtx.profileId, systemSections),
          contributions: collected.sessionOpen,
          redact,
        })
        return {
          mcpConnected,
          sessionContextPrefix,
          sessionContextHash: computeSessionContextHash(sessionContextPrefix),
          turnConstraint: buildAcpTurnConstraints({ contributions: collected.turnConstraint, readOnly, redact }),
        }
      }

      // Check the exact bounded, redacted prefix before sending session/resume or session/load.
      const candidateContext = bindingBeforePrompt && await buildExternalPromptContext(bindingBeforePrompt.mcpStatus === 'mounted', readOnlyActive)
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
        existingSlot.allowActionsKey === mcpAllowKey &&
        existingSlot.mcpStatus === bindingBeforePrompt.mcpStatus

      const route = decideAcpTurnRoute({
        binding: bindingBeforePrompt,
        hasWarmSlot,
        agentId: agent.id,
        nodeId,
        cwd,
        mcpAllowKey,
        sessionContextHash: candidateContext?.sessionContextHash,
        nonSystem,
      })

      const observeSlotOccupancy = (occupancy: AcpContextOccupancy) => {
        latestObservedOccupancy = occupancy
        docs.observeOccupancy(conversationId, identity, slot, fallbackMcpStatus, occupancy)
      }

      const checkLaunch = () => {
        assertRun()
        if (agent !== getAgent(agent.id)) throw new HelmxError('resource_changed', 'ACP configuration changed before launch', 409)
      }
      const openConversationSlot = async (resumeBinding?: AcpConversationBinding): Promise<AcpSessionSlot> => {
        checkLaunch()
        if (!resumeBinding) {
          openedFreshSession = true
          latestObservedOccupancy = undefined
          docs.clearStaleRuntimeOccupancy(conversationId, true)
        }
        const currentSlot = pool.getConversationSlot(conversationId)
        if (currentSlot) pool.destroySlot(currentSlot)
        return pool.openSlot({
          agent, assertRun,
          conversationId,
          nodeId,
          cwd,
          modelOption,
          thinkingLevel: currentThinkingLevel,
          isSyntheticDefault,
          mcpPlan,
          resume: resumeBinding,
          enableFormElicitation,
          onContextOccupancyUpdate: observeSlotOccupancy,
          signal: options?.signal,
        })
      }

      const crash = route.kind === 'crash_recovery'
      if (route.kind === 'incremental_warm') {
        checkLaunch()
        slot = existingSlot!
        slot.assertRun()
        pool.claimWarmSlot(slot)
        slot.onContextOccupancyUpdate = observeSlotOccupancy
        await pool.applyModelAndThinking(slot, modelOption, currentThinkingLevel, options?.signal, isSyntheticDefault)
      } else if (route.resume) {
        try {
          slot = await openConversationSlot(route.resume)
        } catch (err) {
          if (err instanceof HelmxError && ['resource_forbidden', 'config_corrupt', 'resource_changed', 'project_membership_conflict'].includes(err.code)) throw err
          if (crash) {
            if (isTurnAborted(options?.signal, err)) throw err
          } else if (!(err instanceof HelmxError && err.code === 'acp_session_unresumable')) throw err
        }
      }
      slot ??= await openConversationSlot()
      const { prior, currentUsers } = selectTurnMessages(route, nonSystem, openedFreshSession)
      let currentSegmentUsers = currentUsers
      const notifyRebuild = (body: string) => docs.emitConversationNotice(conversationId, 'info', `ACP 会话已重建（${agent.name}）`, body)
      if (crash) {
        await docs.emitConversationNotice(conversationId, 'warning', `ACP 中断恢复（${agent.name}）`, openedFreshSession
          ? '检测到上次 ACP 回合在执行中意外中断，已基于当前会话历史重建新 ACP 会话。'
          : '检测到上次 ACP 回合在执行中意外中断，已尝试冷恢复并附带中断核对提示。')
      } else if (openedFreshSession && route.resume) {
        await notifyRebuild('该 ACP 代理会话已失效或无法跨进程恢复，已基于当前会话历史重建新进程会话。')
      } else if (route.kind === 'unresumable_rebuild') {
        await notifyRebuild('该 ACP 代理不支持跨进程恢复，已基于当前会话历史重建新进程会话。')
      } else if (route.reason === 'mcp_allow_changed' && prior.length > 0) {
        await notifyRebuild('MCP 工具权限配置已变更，已重建 ACP 会话并交接近期对话历史以应用最新权限。')
      }

      await pool.syncReadOnlyMode(slot, readOnlyActive, options?.signal)
      resolvedMcpStatus = slot.mcpStatus

      const mounted = resolvedMcpStatus === 'mounted'
      let external = candidateContext?.mcpConnected === mounted ? candidateContext : await buildExternalPromptContext(mounted, readOnlyActive)
      const buildPrompt = (target: AcpSessionSlot, users: readonly UserMessage[], fresh: boolean, prefixes: {
        handoffPrefix?: string
        interruptionNotice?: string
        steeredTurnContext?: string
      }) => buildAcpPromptBlocksFromUsers(users, {
        supportsImages: target.initInfo.supportsImages,
        sessionContextPrefix: fresh ? external.sessionContextPrefix : undefined,
        turnConstraint: external.turnConstraint,
        redact,
        ...prefixes,
      })
      let promptBlocks = buildPrompt(slot, currentSegmentUsers, openedFreshSession, {
        handoffPrefix: buildHandoff(prior),
        interruptionNotice: crash ? INTERRUPTION_RECOVERY_NOTICE : undefined,
      })

      const writeBinding = async (target: AcpSessionSlot, inFlight: boolean, cursor = EMPTY_CURSOR) => {
        sessionDoc.set(conversationId, {
          agentId: agent.id,
          acpSessionId: target.acpSessionId,
          nodeId,
          cwd,
          syncedNonSystemCount: cursor.syncedNonSystemCount,
          syncedNonSystemHash: cursor.syncedNonSystemHash,
          sessionContextHash: external.sessionContextHash,
          mcpAllowKey,
          mcpStatus: target.mcpStatus,
          inFlight,
          resumable: target.initInfo.resumable,
          loadable: target.initInfo.loadable,
        })
        await sessionDoc.flush()
        bindingWrittenInFlight = inFlight
      }

      const prefix = !openedFreshSession && route.tailUsers ? bindingBeforePrompt : undefined
      await writeBinding(slot, true, prefix ?? EMPTY_CURSOR)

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
        ...identity,
        model: canonicalModelRef,
        upstreamModelId: modelOption.id,
        ...(currentThinkingLevel !== undefined ? { thinkingLevel: currentThinkingLevel } : {}),
        status: 'running',
        ...occupancyFields(initialOccupancy),
        mcpStatus: resolvedMcpStatus,
        startedAt,
        updatedAt: startedAt,
      }

      const publishLiveRuntime = (
        patch?: Partial<AcpTurnTrace>, explicitState?: 'awaiting_ask' | 'running', occupancy = slot?.contextOccupancy ?? latestObservedOccupancy,
      ): void => {
        const processState = explicitState ?? (slot?.status === 'awaiting_ask' ? 'awaiting_ask' : 'running')
        if (activeTrace && patch) {
          activeTrace = { ...activeTrace, ...patch, updatedAt: Date.now() }
          if (activeTrace.thinkingLevel === undefined) delete activeTrace.thinkingLevel
        }
        if (activeTrace && occupancy && occupancy.size === undefined) delete activeTrace.contextSize
        docs.setRuntimeState(conversationId, {
          ...identity,
          processState,
          mcpStatus: resolvedMcpStatus,
          ...occupancyFields(occupancy),
          activeTurn: activeTrace ?? null,
        })
      }

      publishLiveRuntime()
      docs.activeTurnOccupancyHandlers.set(conversationId, (occupancy) => {
        publishLiveRuntime(occupancyFields(occupancy), undefined, occupancy)
      })
      lifetime.defer(() => docs.activeTurnOccupancyHandlers.delete(conversationId))

      stream.push({ type: 'start', partial })

      // === Phase 2: Prompt & in-run steer relay loop ===
      const checkAbort = () => {
        if (options?.signal?.aborted) throw new HelmxError('aborted', `ACP execution '${slotExecId}' aborted`, 499, { executionId: slotExecId })
      }
      let activeSteerCancelController: AbortController | undefined
      const canRelay = () => currentSegmentIndex < MAX_STEER_RELAYS_PER_TURN && !options?.signal?.aborted
      const unsubscribeSteer = turnCtx.onSteerAvailable?.(() => {
        if (canRelay()) activeSteerCancelController?.abort()
      })
      lifetime.defer(() => {
        activeSteerCancelController = undefined
        unsubscribeSteer?.()
      })

      while (true) {
        const segIndex = currentSegmentIndex
        const segSlot = slot
        const segmentSteerCancel = new AbortController()
        activeSteerCancelController = segmentSteerCancel
        let segmentText: string | undefined

        assertRun()
        const result = await pool.runSessionPrompt({
          slot: segSlot,
          agent,
          promptBlocks,
          signal: options?.signal,
          steerCancelSignal: segmentSteerCancel.signal,
          isReadOnly: () => isConversationReadOnly(ctx, conversationId),
          onPromptDispatched: () => {
            promptDispatched = true
            recordDispatchedTask(turnCtx.taskId)
            if (canRelay() && turnCtx.peekQueuedSteers?.().length) segmentSteerCancel.abort()
          },
          onThinkingDelta: emitter.pushThinking,
          onTextDelta: (delta) => {
            segmentText = (segmentText ?? '') + emitter.pushText(delta)
          },
          onPermissionToolCall: (id) => tools.anchorPermission(segIndex, id),
          onToolCallUpdate: (calls) => publishLiveRuntime({ toolSteps: tools.update(segIndex, calls) }),
          onUsageUpdate: (usage) => {
            const combined = addAcpUsage(accumulatedUsage, usage)
            partial.usage = mapAcpUsageToPiUsage(combined)
            publishLiveRuntime({ usage: combined })
          },
          onAskStateChange: (awaitingAsk) => {
            const status = awaitingAsk ? 'awaiting_ask' : 'running'
            publishLiveRuntime({ status }, status)
          },
        })

        activeSteerCancelController = undefined
        checkAbort()
        if (segmentText === undefined && result.text) segmentText = emitter.pushText(result.text)
        accumulatedUsage = addAcpUsage(accumulatedUsage, result.usage)

        const shouldCheckSteers =
          segIndex < MAX_STEER_RELAYS_PER_TURN &&
          typeof turnCtx.consumeQueuedSteers === 'function' &&
          (result.cancelledForSteer || (turnCtx.peekQueuedSteers?.().length ?? 0) > 0)
        const latestSummary = shouldCheckSteers ? readLatestConv() : undefined
        const nextModel = latestSummary?.model?.trim()
        const warmSlotUsable = result.slotSurvived !== false && !segSlot.transport.isClosed
        let consumed: readonly ConsumedTurnSteer[] | undefined
        // A model switch leaves the queue untouched for the next provider.
        if (shouldCheckSteers && (!nextModel || nextModel === canonicalModelRef)) {
          if (warmSlotUsable && !result.cancelledForSteer) pool.claimWarmSlot(segSlot)
          consumed = await turnCtx.consumeQueuedSteers!()
          checkAbort()
        }
        const interrupted = result.cancelledForSteer || Boolean(consumed?.length)
        const finishedSegSteps = tools.finish(segIndex, result.rawToolCalls, interrupted)
        if (!consumed?.length) {
          if (warmSlotUsable && (shouldCheckSteers || result.cancelledForSteer)) pool.markSlotIdle(segSlot)
          break
        }

        // Same model: check mid-turn `thinkingLevel` change.
        const thinkingSummary = readLatestConv() ?? latestSummary
        const thinkingSummaryModel = thinkingSummary?.model?.trim() ?? ''
        const rawNextThinking = thinkingSummary?.thinkingLevel?.trim() ?? ''
        const previousThinking = currentThinkingLevel
        if (thinkingSummary && (thinkingSummaryModel === canonicalModelRef || (thinkingSummaryModel === '' && rawNextThinking !== ''))) {
          try {
            currentThinkingLevel = resolveAgentModelAndThinking(
              agent,
              parsedModel.upstreamModelId,
              rawNextThinking && supportsEffort ? rawNextThinking : undefined,
            ).thinkingLevel
          } catch {
            // Keep currentThinkingLevel if summary carries an unsupported effort value.
          }
          if (currentThinkingLevel !== undefined) partial.providerThinkingLevel = currentThinkingLevel
          else delete partial.providerThinkingLevel
        }

        emitter.closeAll()
        const anchorIndex = partial.content.length
        for (const c of consumed) steeredInputs.push({ entryId: c.entryId, afterContentIndex: anchorIndex })

        publishLiveRuntime({
          status: 'running',
          toolSteps: tools.snapshot(segIndex),
          steeredInputs: [...steeredInputs],
          thinkingLevel: currentThinkingLevel,
          ...(accumulatedUsage !== undefined ? { usage: accumulatedUsage } : {}),
        }, 'running')

        const newSteerUsers = consumed.map(consumedSteerToUserMessage)
        const nextReadOnlyActive = isConversationReadOnly(ctx, conversationId)

        const nextContext = warmSlotUsable && !segSlot.transport.isClosed
          ? await buildExternalPromptContext(segSlot.mcpStatus === 'mounted', nextReadOnlyActive)
          : undefined

        let steeredTurnContext: string | undefined
        let handoffPrefix: string | undefined
        const reuse = nextContext?.sessionContextHash === external.sessionContextHash && !segSlot.transport.isClosed
        if (reuse) {
          assertRun()
          external = nextContext
          if (previousThinking !== currentThinkingLevel) {
            await pool.applyModelAndThinking(segSlot, modelOption, currentThinkingLevel, options?.signal, isSyntheticDefault)
          }
          await pool.syncReadOnlyMode(segSlot, nextReadOnlyActive, options?.signal)
          steeredTurnContext = buildSteeredTurnContextPrefix({
            interruptedUsers: currentSegmentUsers,
            partialAssistantText: segmentText,
            toolSteps: finishedSegSteps,
            redact,
          })
        } else {
          slot = undefined
          slot = await openConversationSlot()
          resolvedMcpStatus = slot.mcpStatus
          await pool.syncReadOnlyMode(slot, nextReadOnlyActive, options?.signal)
          const connected = resolvedMcpStatus === 'mounted'
          external = nextContext?.mcpConnected === connected ? nextContext : await buildExternalPromptContext(connected, nextReadOnlyActive)
          await writeBinding(slot, true)

          handoffPrefix = buildHandoff([...nonSystem, ...consumedSteerUsers, { ...partial, stopReason: 'stop' }], activeTrace)
        }

        promptBlocks = buildPrompt(slot, newSteerUsers, !reuse, { handoffPrefix, steeredTurnContext })
        consumedSteerUsers.push(...newSteerUsers)
        currentSegmentUsers = newSteerUsers
        currentSegmentIndex += 1
      }

      // === Phase 3: Settle completed turn ===
      emitter.closeAll()
      partial.usage = mapAcpUsageToPiUsage(accumulatedUsage)
      partial.stopReason = 'stop'

      const finishedAt = Date.now()
      const absorbedNonSystem = [...nonSystem, ...consumedSteerUsers, partial]
      const slotClosedAtEnd = slot.transport.isClosed
      await writeBinding(slot, false, slotClosedAtEnd ? EMPTY_CURSOR : {
        syncedNonSystemCount: absorbedNonSystem.length,
        syncedNonSystemHash: computeNonSystemPrefixHash(absorbedNonSystem),
      })

      await settleTurn(finishedAt, { status: 'completed', slotClosed: slotClosedAtEnd })

      stream.push({ type: 'done', reason: 'stop', message: partial })
      stream.end(partial)
    } catch (err) {
      emitter.closeAll()
      const finishedAt = Date.now()
      const isAbort = isTurnAborted(options?.signal, err)
      const preserveInFlightForRestart = isAbort && promptDispatched && ctx.host.isClosing === true
      const sessionInvalidated = !isAbort && isAcpSessionInvalidatedError(err)

      if (err instanceof HelmxError && ['resource_forbidden', 'config_corrupt', 'project_membership_conflict'].includes(err.code)) {
        pool.parkConversationIfIdle(conversationId)
        if (slot && !slot.transport.isClosed) pool.destroySlot(slot)
      } else if (slot && sessionInvalidated) pool.destroySlot(slot)
      else if (slot && !slot.transport.isClosed && slot.status === 'running') pool.markSlotIdle(slot)

      if (sessionInvalidated) {
        sessionDoc.set(conversationId, null)
        await sessionDoc.flush().catch(() => {})
      } else if (bindingWrittenInFlight && !preserveInFlightForRestart) {
        const previous = sessionDoc.get(conversationId)
        if (previous) {
          sessionDoc.set(conversationId, { ...previous, inFlight: false, ...(promptDispatched ? EMPTY_CURSOR : {}) })
          await sessionDoc.flush().catch(() => {})
        }
      }

      const errorMessage = isAbort
        ? 'ACP turn aborted'
        : promptDispatched
          ? formatNonRetryablePostDispatchError(err, redact)
          : redact(errorMessageOf(err))

      await settleTurn(finishedAt, {
        status: isAbort ? 'aborted' : 'failed',
        error: errorMessage,
        preserveInFlight: preserveInFlightForRestart,
      })

      partial.stopReason = isAbort ? 'aborted' : 'error'
      if (!isAbort) partial.errorMessage = errorMessage
      stream.push({ type: 'error', reason: isAbort ? 'aborted' : 'error', error: partial })
      stream.end(partial)
    }
  }

  const visibleModels = () => {
    const visible = new Set(getAgents().filter(agent => canReadAgent(ctx.host, agent)).map(agent => agent.id))
    return cachedModels.filter(model => visible.has(model.id.split('/', 1)[0]!))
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
    getModels: visibleModels,
    getAllModels: visibleModels,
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
    docs,
    resetDispatchedGuards: () => {
      dispatchedTaskIds.clear()
      docs.forkInheritedIds.clear()
    },
  }
}
