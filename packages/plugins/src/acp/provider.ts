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
 * - Emits pure `thinking_delta` + `text_delta` streams (`stopReason: 'stop'`) and projects dual-channel
 *   tool traces to public `acp_turns` and ephemeral `acp_runtime` sessionDocs.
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
} from '@earendil-works/pi-ai'
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry'
import {
  HelmxError,
  errorMessageOf,
  type HelmxPluginContext,
  type PluginSessionDocHandle,
  type TurnRequestContext,
} from '@helmx/protocol'
import {
  ACP_DEFAULT_MODEL_SEGMENT,
  ACP_PROVIDER_ID,
  isAgentDefaultModelAllowed,
  parseAcpModelId,
  resolveAgentModelAndThinking,
  type AcpAgentConfig,
  type AcpContextOccupancy,
  type AcpExecutionRecord,
  type AcpToolCallRecord,
  type AcpUsage,
} from './contracts.js'
import { ignoreConversationNotFound } from '../shared-helpers.js'
import {
  buildAcpPromptBlocksFromUsers,
  buildAcpWorkspaceHandoffSummary,
  buildConversationHistoryHandoff,
  computeNonSystemPrefixHash,
  decideAcpTurnRoute,
  extractNonSystemMessages,
} from './cursor.js'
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
  type AcpTurnToolCall,
  type AcpTurnTrace,
  type AcpTurnsSessionDoc,
} from './session-doc-types.js'

const ACP_COMPAT_DEFAULT_CONTEXT_WINDOW = 128_000
const ACP_COMPAT_DEFAULT_MAX_TOKENS = 16_384
const MAX_DISPATCHED_TASK_IDS = 512
const MAX_STORED_TOOL_CALLS_PER_TURN = 60
const MAX_PREVIEW_CHARS = 512
const MAX_OUTPUT_PREVIEW_CHARS = 4096
const MAX_THOUGHT_PREVIEW_CHARS = 2048

const PI_STANDARD_THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

const INTERRUPTION_RECOVERY_NOTICE =
  '<interruption_recovery>The previous turn in this conversation was interrupted mid-flight by a host restart. Check the current workspace state before continuing.</interruption_recovery>'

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
  readonly buildBeforeTurnHandoffSection: (conversationId: number) => string | undefined
  readonly markLlmTurnSettled: (conversationId: number) => Promise<void>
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
  for (const level of PI_STANDARD_THINKING_LEVELS) {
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
        const thinking = buildThinkingLevelMap(opt.supportedThinkingValues)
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

function isToolCallSettled(status: string | undefined): boolean {
  const norm = status?.trim().toLowerCase() ?? ''
  return norm !== '' && norm !== 'running' && norm !== 'pending' && norm !== 'in_progress' && norm !== 'working'
}

function trimPreview(text: string | undefined, maxLen: number): string | undefined {
  if (text === undefined || text === '') return undefined
  return text.length > maxLen ? `${text.slice(0, maxLen - 3)}...` : text
}

function sanitizeToolCallsForDoc(
  toolCalls: readonly AcpToolCallRecord[],
  redact: (s: string) => string,
): AcpTurnToolCall[] {
  return toolCalls.slice(-MAX_STORED_TOOL_CALLS_PER_TURN).map((tc) => ({
    toolCallId: tc.toolCallId,
    ...(tc.title !== undefined ? { title: trimPreview(redact(tc.title), 160) } : {}),
    ...(tc.kind !== undefined ? { kind: tc.kind } : {}),
    ...(tc.status !== undefined ? { status: tc.status } : {}),
    ...(tc.startedAt !== undefined ? { startedAt: tc.startedAt } : {}),
    ...(tc.updatedAt !== undefined ? { updatedAt: tc.updatedAt } : {}),
    ...(tc.inputPreview !== undefined ? { inputPreview: trimPreview(redact(tc.inputPreview), MAX_PREVIEW_CHARS) } : {}),
    ...(tc.outputPreview !== undefined ? { outputPreview: trimPreview(redact(tc.outputPreview), MAX_PREVIEW_CHARS) } : {}),
  }))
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

export function createAcpProvider(deps: AcpProviderDeps): AcpProviderHandle {
  const { ctx, pool, getAgents, getAgent, sessionDoc, turnsDoc, runtimeDoc, resolveTurnRequest } = deps

  let cachedModels: PiAcpModel[] = projectAcpModels(getAgents())
  const dispatchedTaskIds = new Set<number>()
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
    },
  ): void => {
    try {
      runtimeDoc.set(conversationId, {
        ...info,
        updatedAt: Date.now(),
      })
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
      })

      const activeHandler = activeTurnOccupancyHandlers.get(conversationId)
      if (activeHandler) {
        activeHandler(occupancy)
        return
      }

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
        turnsDoc.set(conversationId, {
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
    const requestedEffort = typeof options?.reasoning === 'string' ? options.reasoning : undefined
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

    const updateActiveTurnDoc = (
      trace: AcpTurnTrace,
      opts?: { clearStaleBindingOccupancy?: boolean },
    ): void => {
      try {
        const existing = turnsDoc.get(conversationId)
        const nextLastBinding = existing?.lastBinding !== undefined
          ? (opts?.clearStaleBindingOccupancy === true
              ? stripBindingOccupancy(existing.lastBinding, true)
              : existing.lastBinding)
          : undefined
        turnsDoc.set(conversationId, {
          activeTurn: trace,
          turns: existing?.turns ?? [],
          ...(nextLastBinding !== undefined ? { lastBinding: nextLastBinding } : {}),
        })
      } catch {
        // Ignore doc errors during shutdown/delete.
      }
    }

    const archiveTurnDoc = async (
      trace: AcpTurnTrace,
      bindingSummary?: AcpBindingSummary,
    ): Promise<void> => {
      try {
        const existing = turnsDoc.get(conversationId)
        const prevTurns = existing?.turns ?? []
        const nextTurns = [...prevTurns, trace].slice(-ACP_TURNS_MAX_ARCHIVED)
        turnsDoc.set(conversationId, {
          activeTurn: null,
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

      const { modelOption, thinkingLevel, isSyntheticDefault } = resolveAgentModelAndThinking(
        agent,
        parsedModel.upstreamModelId,
        requestedEffort,
      )
      if (thinkingLevel !== undefined) {
        partial.providerThinkingLevel = thinkingLevel
      }

      // Strict location rule: existing conversations ALWAYS execute on `(turnCtx.nodeId, turnCtx.cwd)`.
      const nodeId = turnCtx.nodeId
      const cwd = turnCtx.cwd
      const isTopLevel = turnCtx.parentConversationId === undefined
      const slotExecId = conversationSlotExecutionId(conversationId)

      const nonSystem = extractNonSystemMessages(context.messages)
      bindingBeforePrompt = sessionDoc.get(conversationId)

      const mcpPlan = await pool.resolveConversationMcpPlan({
        conversationId,
        profileId: turnCtx.profileId,
        nodeId,
        isTopLevel,
      })
      mcpAllowKey = mcpPlan.allowActionsKey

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
          thinkingLevel,
          isSyntheticDefault,
          dedicated: false,
          mcpServers: minted.mcpServers,
          hubUrlMissing: mcpPlan.hubUrlMissing,
          ...(turnCtx.parentConversationId !== undefined
            ? { nestedFromParentConversationId: turnCtx.parentConversationId }
            : {}),
          ...(minted.tokenHandle !== undefined ? { tokenHandle: minted.tokenHandle } : {}),
          allowActionsKey: mcpAllowKey,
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
        const syntheticRecord: AcpExecutionRecord = {
          executionId: slotExecId,
          agentId: agent.id,
          parentConversationId: conversationId,
          nodeId,
          cwd,
          model: modelOption.id,
          ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
          acpSessionId: binding.acpSessionId,
          status: 'idle',
          toolCalls: [],
          outputPreview: '',
          resumable: binding.resumable,
          loadable: binding.loadable,
          createdAt: startedAt,
          updatedAt: startedAt,
        }
        const opened = await pool.openColdResumedSlot({
          agent,
          record: syntheticRecord,
          conversationId,
          modelOption,
          thinkingLevel,
          isSyntheticDefault,
          dedicated: false,
          mcpServers: minted.mcpServers,
          hubUrlMissing: mcpPlan.hubUrlMissing,
          ...(turnCtx.parentConversationId !== undefined
            ? { nestedFromParentConversationId: turnCtx.parentConversationId }
            : {}),
          ...(minted.tokenHandle !== undefined ? { tokenHandle: minted.tokenHandle } : {}),
          allowActionsKey: mcpAllowKey,
          onContextOccupancyUpdate,
          signal: options?.signal,
        })
        slotRef.current = opened
        return opened
      }

      let promptBlocks: Array<Record<string, unknown>>
      let slot: AcpSessionSlot

      if (route.kind === 'incremental_warm') {
        slot = existingSlot!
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
        await pool.applyModelAndThinking(slot, modelOption, thinkingLevel, options?.signal, isSyntheticDefault)
        promptBlocks = buildAcpPromptBlocksFromUsers(route.tailUsers, {
          supportsImages: slot.initInfo.supportsImages,
        })
      } else if (route.kind === 'incremental_cold_resume') {
        try {
          slot = await openColdResumedConversationSlot(bindingBeforePrompt!)
          promptBlocks = buildAcpPromptBlocksFromUsers(route.tailUsers, {
            supportsImages: slot.initInfo.supportsImages,
          })
        } catch (err) {
          if (err instanceof HelmxError && err.code === 'acp_session_unresumable') {
            slot = await openFreshConversationSlot()
            const { prior, currentUsers } = {
              prior: nonSystem.slice(0, nonSystem.length - route.tailUsers.length),
              currentUsers: route.tailUsers,
            }
            promptBlocks = buildAcpPromptBlocksFromUsers(currentUsers, {
              supportsImages: slot.initInfo.supportsImages,
              handoffPrefix: buildConversationHistoryHandoff(prior),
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
        promptBlocks = buildAcpPromptBlocksFromUsers(route.currentUsers, {
          supportsImages: slot.initInfo.supportsImages,
          handoffPrefix: buildConversationHistoryHandoff(route.prior),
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
          } catch {
            slot = await openFreshConversationSlot()
          }
        } else {
          slot = await openFreshConversationSlot()
        }
        const needHandoff = !recoveredViaResume || !route.prefixMatched
        promptBlocks = buildAcpPromptBlocksFromUsers(
          needHandoff ? route.currentUsers : route.tailUsers,
          {
            supportsImages: slot.initInfo.supportsImages,
            ...(needHandoff ? { handoffPrefix: buildConversationHistoryHandoff(route.prior) } : {}),
            interruptionNotice: INTERRUPTION_RECOVERY_NOTICE,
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
        promptBlocks = buildAcpPromptBlocksFromUsers(route.currentUsers, {
          supportsImages: slot.initInfo.supportsImages,
          handoffPrefix: buildConversationHistoryHandoff(route.prior),
        })
      }

      activeSlot = slot
      resolvedMcpStatus = slot.mcpStatus ?? (mcpPlan.hubUrlMissing ? 'hub_url_missing' : 'unsupported')

      const preservedLlmSummarizedTurnId = bindingBeforePrompt?.lastLlmSummarizedTurnId
      const keptCount =
        route.kind === 'incremental_warm' || route.kind === 'incremental_cold_resume'
          ? (bindingBeforePrompt?.syncedNonSystemCount ?? 0)
          : 0
      const keptHash =
        route.kind === 'incremental_warm' || route.kind === 'incremental_cold_resume'
          ? (bindingBeforePrompt?.syncedNonSystemHash ?? '')
          : ''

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
        ...(preservedLlmSummarizedTurnId !== undefined
          ? { lastLlmSummarizedTurnId: preservedLlmSummarizedTurnId }
          : {}),
      }
      sessionDoc.set(conversationId, inFlightBinding)
      await sessionDoc.flush()
      bindingWrittenInFlight = true

      // Initialize public `acp_turns.activeTurn` and ephemeral `acp_runtime`.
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
        agentId: agent.id,
        agentName: agent.name,
        model: canonicalModelRef,
        upstreamModelId: modelOption.id,
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
        nodeId,
        cwd,
        status: 'running',
        completedToolCount: 0,
        toolCalls: [],
        outputPreview: '',
        ...occupancyFields(initialOccupancy),
        mcpStatus: resolvedMcpStatus,
        assistantTimestamp: startedAt,
        startedAt,
        updatedAt: startedAt,
      }
      updateActiveTurnDoc(activeTrace, {
        clearStaleBindingOccupancy: openedFreshSession && initialOccupancy === undefined,
      })
      setRuntimeState(conversationId, {
        agentId: agent.id,
        agentName: agent.name,
        nodeId,
        cwd,
        processState: 'running',
        mcpStatus: resolvedMcpStatus,
        ...occupancyFields(initialOccupancy),
      })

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
        updateActiveTurnDoc(activeTrace)
      })

      stream.push({ type: 'start', partial })

      const turnRecord: AcpExecutionRecord = {
        executionId: turnId,
        agentId: agent.id,
        parentConversationId: conversationId,
        nodeId,
        cwd,
        model: modelOption.id,
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
        acpSessionId: slot.acpSessionId,
        status: 'running',
        toolCalls: [],
        outputPreview: '',
        resumable: slot.initInfo.resumable,
        loadable: slot.initInfo.loadable,
        createdAt: startedAt,
        updatedAt: startedAt,
      }

      let sawTextChunks = false

      const result = await pool.runSessionPrompt({
        slot,
        agent,
        promptBlocks,
        parentConversationId: conversationId,
        record: turnRecord,
        signal: options?.signal,
        skipPersistExecutionRecord: true,
        onPromptDispatched: () => {
          promptDispatched = true
          recordDispatchedTask(turnCtx.taskId)
        },
        onThinkingDelta: (delta) => {
          pushThinkingDelta(delta)
          if (activeTrace) {
            activeTrace = {
              ...activeTrace,
              thoughtSummary: trimPreview(ctx.host.redact(turnRecord.thoughtSummary ?? ''), MAX_THOUGHT_PREVIEW_CHARS),
              updatedAt: Date.now(),
            }
            updateActiveTurnDoc(activeTrace)
          }
        },
        onTextDelta: (delta) => {
          sawTextChunks = true
          pushTextDelta(delta)
          if (activeTrace) {
            activeTrace = {
              ...activeTrace,
              outputPreview: trimPreview(ctx.host.redact(turnRecord.outputPreview), MAX_OUTPUT_PREVIEW_CHARS) ?? '',
              updatedAt: Date.now(),
            }
            updateActiveTurnDoc(activeTrace)
          }
        },
        onToolCallUpdate: (toolCalls, activeTool) => {
          if (!activeTrace) return
          const sanitizedCalls = sanitizeToolCallsForDoc(toolCalls, (s) => ctx.host.redact(s))
          const completedToolCount = sanitizedCalls.filter((tc) => isToolCallSettled(tc.status)).length
          const runningCall = [...sanitizedCalls].reverse().find((tc) => !isToolCallSettled(tc.status))
          const currentTool = runningCall
            ? (runningCall.title ?? runningCall.kind ?? activeTool)
            : undefined
          activeTrace = {
            ...activeTrace,
            ...(currentTool !== undefined ? { currentTool } : {}),
            completedToolCount,
            toolCalls: sanitizedCalls,
            updatedAt: Date.now(),
          }
          if (currentTool === undefined) {
            delete activeTrace.currentTool
          }
          updateActiveTurnDoc(activeTrace)
        },
        onUsageUpdate: (usage) => {
          partial.usage = mapAcpUsageToPiUsage(usage)
          if (activeTrace) {
            activeTrace = {
              ...activeTrace,
              usage,
              updatedAt: Date.now(),
            }
            updateActiveTurnDoc(activeTrace)
          }
        },
        onAskStateChange: (awaitingAsk) => {
          const nextStatus: AcpTurnStatus = awaitingAsk ? 'awaiting_ask' : 'running'
          const currentOcc = slot.contextOccupancy ?? latestObservedOccupancy
          setRuntimeState(conversationId, {
            agentId: agent.id,
            agentName: agent.name,
            nodeId,
            cwd,
            processState: awaitingAsk ? 'awaiting_ask' : 'running',
            mcpStatus: resolvedMcpStatus,
            ...occupancyFields(currentOcc),
          })
          if (activeTrace) {
            activeTrace = {
              ...activeTrace,
              status: nextStatus,
              updatedAt: Date.now(),
            }
            updateActiveTurnDoc(activeTrace)
          }
        },
      })

      // If the upstream agent returned final text only in the `session/prompt` response without chunks:
      if (!sawTextChunks && result.text !== '') {
        pushTextDelta(result.text)
      }

      closeThinkingBlock()
      closeTextBlock()

      partial.usage = mapAcpUsageToPiUsage(result.usage)
      partial.stopReason = 'stop'

      const finishedAt = Date.now()
      const absorbedNonSystem = [...nonSystem, partial]
      const settledBinding: AcpConversationBinding = {
        agentId: agent.id,
        acpSessionId: slot.acpSessionId,
        nodeId,
        cwd,
        syncedNonSystemCount: absorbedNonSystem.length,
        syncedNonSystemHash: computeNonSystemPrefixHash(absorbedNonSystem),
        mcpAllowKey,
        mcpStatus: resolvedMcpStatus,
        inFlight: false,
        resumable: slot.initInfo.resumable,
        loadable: slot.initInfo.loadable,
        ...(preservedLlmSummarizedTurnId !== undefined
          ? { lastLlmSummarizedTurnId: preservedLlmSummarizedTurnId }
          : {}),
      }
      sessionDoc.set(conversationId, settledBinding)
      await sessionDoc.flush()
      bindingWrittenInFlight = false

      const finalOccupancy = slot.contextOccupancy ?? latestObservedOccupancy
      const finalCalls = sanitizeToolCallsForDoc(result.toolCalls, (s) => ctx.host.redact(s))
      const archivedTrace: AcpTurnTrace = {
        ...activeTrace,
        status: 'completed',
        completedToolCount: finalCalls.filter((tc) => isToolCallSettled(tc.status)).length,
        toolCalls: finalCalls,
        ...(result.thoughtSummary !== undefined
          ? { thoughtSummary: trimPreview(ctx.host.redact(result.thoughtSummary), MAX_THOUGHT_PREVIEW_CHARS) }
          : {}),
        outputPreview: trimPreview(ctx.host.redact(result.text), MAX_OUTPUT_PREVIEW_CHARS) ?? '',
        ...(result.usage !== undefined ? { usage: result.usage } : {}),
        ...occupancyFields(finalOccupancy),
        updatedAt: finishedAt,
        finishedAt,
      }
      delete archivedTrace.currentTool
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

      if (bindingWrittenInFlight) {
        const prevBinding = sessionDoc.get(conversationId)
        if (prevBinding) {
          // If prompt was already dispatched before crash/abort, clear cursor count so the next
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
      if (activeTrace) {
        const archivedTrace: AcpTurnTrace = {
          ...activeTrace,
          status: isAbort ? 'aborted' : 'failed',
          ...occupancyFields(finalOccupancy),
          lastError: errorMessage,
          updatedAt: finishedAt,
          finishedAt,
        }
        delete archivedTrace.currentTool
        if (finalOccupancy !== undefined && finalOccupancy.size === undefined) {
          delete archivedTrace.contextSize
        }
        const failureBindingSummary: AcpBindingSummary | undefined =
          resolvedAgent && finalOccupancy !== undefined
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
        })
      }

      partial.stopReason = isAbort ? 'aborted' : 'error'
      if (!isAbort) {
        partial.errorMessage = errorMessage
      }
      stream.push({ type: 'error', reason: isAbort ? 'aborted' : 'error', error: partial })
      stream.end(partial)
    } finally {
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

  const getUnsyncedTurnsForLlm = (conversationId: number): AcpTurnTrace[] => {
    const doc = turnsDoc.get(conversationId)
    if (!doc || doc.turns.length === 0) return []
    const binding = sessionDoc.get(conversationId)
    const lastId = binding?.lastLlmSummarizedTurnId
    if (lastId === undefined) return doc.turns
    const idx = doc.turns.findIndex((t) => t.turnId === lastId)
    return idx === -1 ? doc.turns : doc.turns.slice(idx + 1)
  }

  const buildBeforeTurnHandoffSection = (conversationId: number): string | undefined => {
    const unsynced = getUnsyncedTurnsForLlm(conversationId)
    if (unsynced.length === 0) return undefined
    return buildAcpWorkspaceHandoffSummary(unsynced, (s) => ctx.host.redact(s))
  }

  const markLlmTurnSettled = async (conversationId: number): Promise<void> => {
    const doc = turnsDoc.get(conversationId)
    if (!doc || doc.turns.length === 0) return
    const latestTurnId = doc.turns[doc.turns.length - 1]!.turnId
    const binding = sessionDoc.get(conversationId)
    if (!binding || binding.lastLlmSummarizedTurnId === latestTurnId) return
    sessionDoc.set(conversationId, {
      ...binding,
      lastLlmSummarizedTurnId: latestTurnId,
    })
    await sessionDoc.flush().catch(() => {})
  }

  return {
    provider,
    syncModels,
    handleSlotClosed,
    invalidateConversationContextOccupancy,
    buildBeforeTurnHandoffSection,
    markLlmTurnSettled,
    resetDispatchedGuards: () => dispatchedTaskIds.clear(),
  }
}
