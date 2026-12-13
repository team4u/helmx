/**
 * Timeline normalization pure-function layer (plain .ts, zero React/DOM deps).
 * Converts backend `ConversationEntry[]` + live `ConversationLive` into structured render items.
 */
import type {
  ConversationEntry,
  ConversationLive,
  ExternalTurnSteeredInput,
  ExternalTurnToolStep,
  ExternalTurnTrace,
  ToolResultTruncation,
} from '@helmx/protocol/browser'
import { foldTurnSegments, isFoldableStep, type RawSegment } from './timeline-folding.js'
import {
  assistantModelBoundaryLabel,
  assistantModelFullLabel,
  assistantModelShortLabel,
  buildActiveEntryIndex,
  buildAssistantModelBoundaries,
  buildToolViewIndex,
  buildToolViewProps,
  collectToolCallsByName,
  contentTextOf,
  detectArtifactRef,
  extractUserMessageText,
  filterRewoundEntries,
  findLatestProcessTurnKey,
  findToolView,
  humanItemEntryKind,
  isAssistantTurnBusy,
  isPlainRecord,
  isStringRecord,
  lastEditableHumanInput,
  lastHumanTextOf,
  matchSortedTimelineRenderer,
  matchTimelineRenderer,
  parseAssistantModelIdentity,
  parseContextReferences,
  parseHelmxInputData,
  parseInputChannel,
  parseLiveModelIdentity,
  queuedAgentTextCollapse,
  readResultTruncation,
  resolveAssistantAnchorEntry,
  sameAssistantModelIdentity,
  shouldClampSettledHumanText,
  sortByPriorityDescStable,
  toolStatusIcon,
  toolSummaryText,
  unionDurationMs,
} from './timeline-helpers.js'
import type {
  AssistantModelBoundaryInfo,
  AssistantModelIdentity,
  AssistantSegment,
  AssistantTurn,
  AssistantTurnBusyOptions,
  BuildTimelineOptions,
  DividerItem,
  EditRequestTarget,
  ExternalTurnTracesInput,
  FoldableStep,
  HelmxInputData,
  HumanInputItem,
  PluginCardItem,
  ProcessShortcutCommand,
  QualifiedRenderer,
  QualifiedToolView,
  QueuedAgentTextCollapse,
  ThinkingTrace,
  TimelineItem,
  ToolTrace,
  ToolTraceStatus,
} from './timeline-types.js'

export type {
  AssistantModelBoundaryInfo,
  AssistantModelIdentity,
  AssistantSegment,
  AssistantTurn,
  AssistantTurnBusyOptions,
  BuildTimelineOptions,
  DividerItem,
  EditRequestTarget,
  ExternalTurnTracesInput,
  FoldableStep,
  HelmxInputData,
  HumanInputItem,
  PluginCardItem,
  ProcessShortcutCommand,
  QualifiedRenderer,
  QualifiedToolView,
  QueuedAgentTextCollapse,
  ThinkingTrace,
  TimelineItem,
  ToolResultTruncation,
  ToolTrace,
  ToolTraceStatus,
}

export {
  assistantModelBoundaryLabel,
  assistantModelFullLabel,
  assistantModelShortLabel,
  buildActiveEntryIndex,
  buildAssistantModelBoundaries,
  buildToolViewProps,
  collectToolCallsByName,
  detectArtifactRef,
  extractUserMessageText,
  filterRewoundEntries,
  findLatestProcessTurnKey,
  findToolView,
  foldTurnSegments,
  humanItemEntryKind,
  isAssistantTurnBusy,
  isFoldableStep,
  isQueuedTimelineItem,
  lastEditableHumanInput,
  lastHumanTextOf,
  matchTimelineRenderer,
  parseAssistantModelIdentity,
  parseContextReferences,
  parseHelmxInputData,
  parseLiveModelIdentity,
  queuedAgentTextCollapse,
  readResultTruncation,
  resolveAssistantAnchorEntry,
  sameAssistantModelIdentity,
  shouldClampSettledHumanText,
  sortByPriorityDescStable,
  toolStatusIcon,
  toolSummaryText,
}

const FAILED_STOP_REASONS: ReadonlySet<string> = new Set(['error', 'aborted', 'deferred'])
const RETRY_REASON_MAX_CHARS = 160
const EXTERNAL_TRACE_TIMESTAMP_TOLERANCE_MS = 5_000

const readPositiveTs = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined)
const readNonNegMs = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)
const isFailedMsg = (m: Record<string, unknown>): boolean => typeof m.stopReason === 'string' && FAILED_STOP_REASONS.has(m.stopReason)

function isQueuedTimelineItem(item: TimelineItem): boolean {
  return (item.kind === 'human' || item.kind === 'plugin-card') && item.queuedMode !== undefined
}

interface FailedAttemptTiming {
  readonly durationMs?: number
  readonly stopReason: string
  readonly errorMessage?: string
}

type SteeredTimelineItem = HumanInputItem | PluginCardItem

interface SteeredInputMarker {
  readonly kind: 'steered-input'
  readonly key: string
  readonly item: SteeredTimelineItem
}

type TurnRawItem = RawSegment | SteeredInputMarker

interface ResolvedSteeredAnchor {
  readonly entryId: string
  readonly afterContentIndex: number
  readonly item: SteeredTimelineItem
  readonly placementTs?: number
}

interface TurnAcc {
  entryIds: string[]
  segments: TurnRawItem[]
  toolsByCallId: Map<string, ToolTrace[]>
  model?: { provider: string; model: string }
  modelReference?: { provider: string; model: string }
  modelThinkingLevel?: string
  modelThinkingMixed?: boolean
  modelLocked?: boolean
  hasNonFailedAssistant?: boolean
  startedAt?: number
  settledAt?: number
  modelDurationMs?: number
  toolDurationMs?: number
  toolIntervals: Array<readonly [number, number]>
  hasUnanchoredToolDuration?: boolean
  pendingFailedAttempt?: FailedAttemptTiming
  retryCount?: number
  retryDurationMs?: number
  lastRetryReason?: string
  settledExternalTurnIds: Set<string>
  settledResponseIds: Set<string>
  settledTaskIds: Set<number>
  matchedExternalTraces: ExternalTurnTrace[]
  consumedSteeredItems: Array<readonly [string, SteeredTimelineItem]>
}

const newTurn = (): TurnAcc => ({
  entryIds: [],
  segments: [],
  toolsByCallId: new Map(),
  toolIntervals: [],
  settledExternalTurnIds: new Set(),
  settledResponseIds: new Set(),
  settledTaskIds: new Set(),
  matchedExternalTraces: [],
  consumedSteeredItems: [],
})

const liftedPrefixEntryIdsByTail = new WeakMap<ReadonlyArray<TimelineItem>, ReadonlySet<string>>()
const entryCreatedAtByItem = new WeakMap<TimelineItem, number>()

function recordItemEntryCreatedAt(item: TimelineItem, entry: ConversationEntry): void {
  const ts = readPositiveTs(entry.createdAt)
  if (ts !== undefined) entryCreatedAtByItem.set(item, ts)
}

function resolveSteeredAnchors(
  steeredInputs: ReadonlyArray<ExternalTurnSteeredInput> | undefined,
  availableByEntryId: Map<string, SteeredTimelineItem> | undefined,
): ResolvedSteeredAnchor[] {
  if (
    steeredInputs === undefined ||
    steeredInputs.length === 0 ||
    availableByEntryId === undefined ||
    availableByEntryId.size === 0
  ) {
    return []
  }
  const resolved: ResolvedSteeredAnchor[] = []
  for (const raw of steeredInputs) {
    if (typeof raw?.entryId !== 'string') continue
    const entryId = raw.entryId.trim()
    if (entryId === '') continue
    const idx = raw.afterContentIndex
    if (typeof idx !== 'number' || !Number.isSafeInteger(idx) || idx < 0) continue
    const item = availableByEntryId.get(entryId)
    if (item === undefined) continue
    availableByEntryId.delete(entryId)
    const placementTs = entryCreatedAtByItem.get(item)
    resolved.push({
      entryId,
      afterContentIndex: idx,
      item,
      ...(placementTs !== undefined ? { placementTs } : {}),
    })
  }
  if (resolved.length > 1) {
    resolved.sort((a, b) => a.afterContentIndex - b.afterContentIndex)
  }
  return resolved
}

function minPlacementTsAtIndex(
  steers: ReadonlyArray<ResolvedSteeredAnchor>,
  cursor: number,
  targetIndex: number,
): number | undefined {
  let minTs: number | undefined
  for (let i = cursor; i < steers.length; i++) {
    const anchor = steers[i]!
    if (anchor.afterContentIndex > targetIndex) break
    if (anchor.afterContentIndex === targetIndex && anchor.placementTs !== undefined) {
      minTs = minTs !== undefined ? Math.min(minTs, anchor.placementTs) : anchor.placementTs
    }
  }
  return minTs
}

function advanceTurnSettledAt(acc: TurnAcc, timestamp: number | undefined): void {
  const ts = readPositiveTs(timestamp)
  if (ts !== undefined) acc.settledAt = acc.settledAt !== undefined ? Math.max(acc.settledAt, ts) : ts
}

function supersedePendingFailedAttempt(acc: TurnAcc): void {
  const pending = acc.pendingFailedAttempt
  if (pending === undefined) return
  acc.retryCount = (acc.retryCount ?? 0) + 1
  if (pending.durationMs !== undefined && pending.durationMs > 0) acc.retryDurationMs = (acc.retryDurationMs ?? 0) + pending.durationMs
  acc.lastRetryReason = pending.errorMessage ?? pending.stopReason
  acc.pendingFailedAttempt = undefined
}

function registerTurnTool(acc: TurnAcc, tool: ToolTrace): void {
  if (tool.callId === undefined) return
  const bucket = acc.toolsByCallId.get(tool.callId)
  if (bucket !== undefined) bucket.push(tool)
  else acc.toolsByCallId.set(tool.callId, [tool])
}

function makeToolTrace(
  key: string,
  toolName: string,
  opts: Partial<Omit<ToolTrace, 'key' | 'toolName' | 'toolView'>> & {
    toolViewByName?: ReadonlyMap<string, QualifiedToolView>
  },
): ToolTrace {
  const status: ToolTraceStatus = opts.status ?? 'unknown'
  const toolView = opts.toolViewByName?.get(toolName)
  return {
    key,
    toolName,
    ...(opts.callId !== undefined ? { callId: opts.callId } : {}),
    ...(opts.input !== undefined ? { input: opts.input } : {}),
    status,
    isError: opts.isError ?? status === 'error',
    ...(opts.resultText !== undefined ? { resultText: opts.resultText } : {}),
    ...(opts.resultTruncation !== undefined ? { resultTruncation: opts.resultTruncation } : {}),
    ...(opts.resultEntryId !== undefined ? { resultEntryId: opts.resultEntryId } : {}),
    ...(opts.presentationMeta !== undefined ? { presentationMeta: opts.presentationMeta } : {}),
    ...(opts.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
    ...(opts.startedAt !== undefined ? { startedAt: opts.startedAt } : {}),
    ...(opts.endedAt !== undefined ? { endedAt: opts.endedAt } : {}),
    ...(toolView !== undefined ? { toolView } : {}),
  }
}

function flushTurn(acc: TurnAcc | null, items: TimelineItem[], live: boolean, fallbackPrevKey = 'root'): void {
  if (acc === null) return
  const hasSteeredSplits = acc.segments.some((seg) => seg.kind === 'steered-input')
  const remainingFailed = !live ? acc.pendingFailedAttempt : undefined
  const effectiveModelDurationMs =
    remainingFailed?.durationMs !== undefined ? (acc.modelDurationMs ?? 0) + remainingFailed.durationMs : acc.modelDurationMs
  const toolWallDurationMs = acc.hasUnanchoredToolDuration !== true ? unionDurationMs(acc.toolIntervals) : undefined
  const effectiveToolDurationMs = toolWallDurationMs ?? acc.toolDurationMs
  const spanDurationMs =
    acc.startedAt !== undefined && acc.settledAt !== undefined && acc.settledAt > acc.startedAt
      ? acc.settledAt - acc.startedAt
      : undefined
  const fallbackDurationMs =
    effectiveModelDurationMs !== undefined || acc.retryDurationMs !== undefined || effectiveToolDurationMs !== undefined
      ? (effectiveModelDurationMs ?? 0) + (acc.retryDurationMs ?? 0) + (effectiveToolDurationMs ?? 0)
      : undefined
  const durationMs = spanDurationMs ?? fallbackDurationMs
  const turnModel: AssistantModelIdentity | undefined =
    acc.model !== undefined
      ? {
          ...acc.model,
          ...(acc.modelThinkingMixed !== true && acc.modelThinkingLevel !== undefined
            ? { thinkingLevel: acc.modelThinkingLevel }
            : {}),
        }
      : undefined

  const turnKey = `turn:${items.at(-1)?.key ?? fallbackPrevKey}`
  const pushAssistantChunk = (
    segments: AssistantSegment[],
    chunkLive: boolean,
    includeTiming: boolean,
  ): void => {
    const prevKey = items.length > 0 ? items[items.length - 1]!.key : fallbackPrevKey
    items.push({
      kind: 'assistant',
      key: `turn:${prevKey}`,
      ...(hasSteeredSplits ? { turnKey } : {}),
      entryIds: [...acc.entryIds],
      segments,
      live: chunkLive,
      ...(turnModel !== undefined ? { model: turnModel } : {}),
      ...(includeTiming && acc.startedAt !== undefined ? { startedAt: acc.startedAt } : {}),
      ...(includeTiming && acc.settledAt !== undefined ? { settledAt: acc.settledAt } : {}),
      ...(includeTiming && durationMs !== undefined ? { durationMs } : {}),
      ...(includeTiming && effectiveModelDurationMs !== undefined ? { modelDurationMs: effectiveModelDurationMs } : {}),
      ...(includeTiming && acc.toolDurationMs !== undefined ? { toolDurationMs: acc.toolDurationMs } : {}),
      ...(includeTiming && toolWallDurationMs !== undefined ? { toolWallDurationMs } : {}),
      ...(includeTiming && acc.retryCount !== undefined && acc.retryCount > 0 ? { retryCount: acc.retryCount } : {}),
      ...(includeTiming && acc.retryDurationMs !== undefined && acc.retryDurationMs > 0
        ? { retryDurationMs: acc.retryDurationMs }
        : {}),
      ...(includeTiming && acc.lastRetryReason !== undefined ? { lastRetryReason: acc.lastRetryReason } : {}),
    })
  }

  if (!hasSteeredSplits) {
    const rawSegments = acc.segments as RawSegment[]
    if (live) {
      for (const seg of rawSegments) {
        if (seg.kind === 'tool' && seg.tool !== undefined && seg.tool.status === 'unknown') seg.tool.status = 'running'
      }
    }
    const segments = foldTurnSegments(rawSegments, live)
    if (segments.length === 0) return
    pushAssistantChunk(segments, live, true)
    return
  }

  const chunks: RawSegment[][] = [[]]
  const steeredBetween: SteeredTimelineItem[] = []
  for (const seg of acc.segments) {
    if (seg.kind === 'steered-input') {
      steeredBetween.push(seg.item)
      chunks.push([])
    } else {
      chunks[chunks.length - 1]!.push(seg)
    }
  }

  const foldedChunks: AssistantSegment[][] = []
  let lastNonEmptyChunkIndex = -1
  for (let ci = 0; ci < chunks.length; ci++) {
    const chunk = chunks[ci]!
    const chunkLive = live && ci === chunks.length - 1
    if (chunkLive) {
      for (const seg of chunk) {
        if (seg.kind === 'tool' && seg.tool !== undefined && seg.tool.status === 'unknown') seg.tool.status = 'running'
      }
    }
    const folded = foldTurnSegments(chunk, chunkLive)
    foldedChunks.push(folded)
    if (folded.length > 0) lastNonEmptyChunkIndex = ci
  }

  for (let ci = 0; ci < chunks.length; ci++) {
    const folded = foldedChunks[ci]!
    if (folded.length > 0) {
      const chunkLive = live && ci === chunks.length - 1
      pushAssistantChunk(folded, chunkLive, ci === lastNonEmptyChunkIndex)
    }
    if (ci < steeredBetween.length) {
      items.push(steeredBetween[ci]!)
    }
  }
}

function isEligibleProcessContent(content: unknown): boolean {
  if (!Array.isArray(content)) return false
  let hasThinking = false
  let hasToolCall = false
  let hasVisibleText = false
  for (const block of content) {
    if (!isStringRecord(block)) continue
    if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim() !== '') hasThinking = true
    else if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') hasVisibleText = true
    else if (block.type === 'toolCall' || block.type === 'tool_use') hasToolCall = true
  }
  return hasThinking && hasToolCall && !hasVisibleText
}

function lockTurnModel(acc: TurnAcc, modelIdentity: AssistantModelIdentity | undefined): void {
  if (acc.modelLocked !== true) {
    if (modelIdentity !== undefined) {
      const core = { provider: modelIdentity.provider, model: modelIdentity.model }
      acc.model = core
      acc.modelReference = core
      acc.modelThinkingLevel = modelIdentity.thinkingLevel
    }
    acc.modelLocked = true
  } else if (modelIdentity === undefined) {
    acc.model = undefined
  } else if (acc.modelReference !== undefined && modelIdentity.thinkingLevel !== acc.modelThinkingLevel) {
    acc.modelThinkingMixed = true
  }
}

function pruneFailedAttemptSegments(acc: TurnAcc): void {
  supersedePendingFailedAttempt(acc)
  const next = acc.segments.filter((seg) => seg.kind === 'steered-input' || seg.failedAttempt !== true)
  if (next.length !== acc.segments.length) acc.segments = next
  if (acc.hasNonFailedAssistant !== true) {
    acc.model = undefined
    acc.modelReference = undefined
    acc.modelThinkingLevel = undefined
    acc.modelThinkingMixed = undefined
    acc.modelLocked = false
  }
}

function appendExternalToolStep(
  acc: TurnAcc,
  step: ExternalTurnToolStep,
  toolViewByName: ReadonlyMap<string, QualifiedToolView> | undefined,
  recordTiming: boolean,
): void {
  if (typeof step.callId !== 'string' || step.callId.trim() === '' || typeof step.toolName !== 'string' || step.toolName.trim() === '') {
    return
  }
  if (acc.toolsByCallId.has(step.callId)) return
  const isError = step.isError === true || step.status === 'error'
  const status: ToolTraceStatus = step.status === 'running' ? 'running' : isError ? 'error' : 'done'
  const startedAt = readPositiveTs(step.startedAt)
  const endedAt = readPositiveTs(step.endedAt)
  const durationMs =
    readNonNegMs(step.durationMs) ??
    (status !== 'running' && startedAt !== undefined && endedAt !== undefined && endedAt >= startedAt
      ? endedAt - startedAt
      : undefined)
  const resultText = typeof step.resultText === 'string' && step.resultText !== '' ? step.resultText : undefined
  const presentationMeta = isPlainRecord(step.presentationMeta)
    ? (step.presentationMeta as Readonly<Record<string, unknown>>)
    : undefined
  const key = `tool:${step.callId}`
  const tool = makeToolTrace(key, step.toolName, {
    callId: step.callId,
    ...(step.input !== undefined ? { input: step.input } : {}),
    status,
    isError,
    ...(resultText !== undefined ? { resultText } : {}),
    ...(presentationMeta !== undefined ? { presentationMeta } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    toolViewByName,
  })
  tool.artifactRef = detectArtifactRef(tool.resultText)
  acc.segments.push({ kind: 'tool', key, tool })
  registerTurnTool(acc, tool)

  if (recordTiming) {
    if (durationMs !== undefined) {
      acc.toolDurationMs = (acc.toolDurationMs ?? 0) + durationMs
      if (durationMs > 0) {
        if (endedAt !== undefined) acc.toolIntervals.push([endedAt - durationMs, endedAt])
        else if (startedAt !== undefined) acc.toolIntervals.push([startedAt, startedAt + durationMs])
        else acc.hasUnanchoredToolDuration = true
      }
    }
    if (endedAt !== undefined) advanceTurnSettledAt(acc, endedAt)
    else if (startedAt !== undefined && durationMs !== undefined) advanceTurnSettledAt(acc, startedAt + durationMs)
  }
}

function matchSettledExternalTrace(
  settledTraces: ReadonlyArray<ExternalTurnTrace> | undefined,
  usedTraces: Set<ExternalTurnTrace> | undefined,
  entry: ConversationEntry,
  msg: Record<string, unknown>,
  timestamp: number | undefined,
): ExternalTurnTrace | undefined {
  if (settledTraces === undefined || settledTraces.length === 0) return undefined
  const isAvailable = (trace: ExternalTurnTrace): boolean => usedTraces === undefined || !usedTraces.has(trace)

  const responseId = typeof msg.responseId === 'string' && msg.responseId.trim() !== '' ? msg.responseId.trim() : undefined
  if (responseId !== undefined) {
    for (const trace of settledTraces) {
      if (!isAvailable(trace)) continue
      if (trace.turnId === responseId) return trace
    }
  }

  const entryTaskId = typeof entry.taskId === 'number' && Number.isFinite(entry.taskId) ? entry.taskId : undefined
  if (entryTaskId !== undefined) {
    let bestByTask: ExternalTurnTrace | undefined
    for (const trace of settledTraces) {
      if (!isAvailable(trace)) continue
      if (trace.taskId !== entryTaskId) continue
      if (bestByTask === undefined || (trace.attempt ?? 0) >= (bestByTask.attempt ?? 0)) {
        bestByTask = trace
      }
    }
    if (bestByTask !== undefined) return bestByTask
  }

  if (timestamp !== undefined) {
    let bestByTime: ExternalTurnTrace | undefined
    let bestDelta = EXTERNAL_TRACE_TIMESTAMP_TOLERANCE_MS + 1
    for (const trace of settledTraces) {
      if (!isAvailable(trace)) continue
      if (entryTaskId !== undefined && trace.taskId !== undefined && trace.taskId !== entryTaskId) continue
      const traceTs = readPositiveTs(trace.assistantTimestamp)
      if (traceTs === undefined) continue
      const delta = Math.abs(traceTs - timestamp)
      if (delta <= EXTERNAL_TRACE_TIMESTAMP_TOLERANCE_MS && delta < bestDelta) {
        bestDelta = delta
        bestByTime = trace
      }
    }
    if (bestByTime !== undefined) return bestByTime
  }

  return undefined
}

function appendAssistantEntry(
  acc: TurnAcc,
  entry: ConversationEntry,
  toolViewByName: ReadonlyMap<string, QualifiedToolView> | undefined,
  modelIdentity: AssistantModelIdentity | undefined,
  settledExternalTraces?: ReadonlyArray<ExternalTurnTrace>,
  usedExternalTraces?: Set<ExternalTurnTrace>,
  deferredSteeredItems?: Map<string, SteeredTimelineItem>,
): void {
  acc.entryIds.push(entry.id)
  pruneFailedAttemptSegments(acc)
  const model = entry.model
  if (!Array.isArray(model)) {
    acc.hasNonFailedAssistant = true
    lockTurnModel(acc, modelIdentity)
    const createdAt = readPositiveTs(entry.createdAt)
    if (createdAt !== undefined) {
      acc.startedAt = acc.startedAt !== undefined ? Math.min(acc.startedAt, createdAt) : createdAt
      advanceTurnSettledAt(acc, createdAt)
    }
    return
  }
  let sawMsg = false
  let hasNonFailed = false
  for (const msg of model) {
    if (!isStringRecord(msg)) continue
    sawMsg = true
    if (!isFailedMsg(msg)) {
      hasNonFailed = true
      break
    }
  }
  if (!sawMsg || hasNonFailed) acc.hasNonFailedAssistant = true
  lockTurnModel(acc, modelIdentity)

  for (let mi = 0; mi < model.length; mi++) {
    const msg = model[mi]
    if (!isStringRecord(msg)) continue
    const failedAttempt = isFailedMsg(msg)
    if (!failedAttempt) {
      pruneFailedAttemptSegments(acc)
      acc.hasNonFailedAssistant = true
    }
    const timestamp = readPositiveTs(msg.timestamp) ?? readPositiveTs(entry.createdAt)
    const durationMs = readNonNegMs(msg.durationMs)
    if (timestamp !== undefined) {
      acc.startedAt = acc.startedAt !== undefined ? Math.min(acc.startedAt, timestamp) : timestamp
      advanceTurnSettledAt(acc, timestamp + (durationMs ?? 0))
    }
    if (failedAttempt) {
      supersedePendingFailedAttempt(acc)
      const errRaw = typeof msg.errorMessage === 'string' ? msg.errorMessage.replace(/\s+/g, ' ').trim() : ''
      const errorMessage = errRaw !== '' ? errRaw.slice(0, RETRY_REASON_MAX_CHARS) : undefined
      const stopReason = typeof msg.stopReason === 'string' && msg.stopReason !== '' ? msg.stopReason : 'error'
      acc.pendingFailedAttempt = {
        ...(durationMs !== undefined ? { durationMs } : {}),
        stopReason,
        ...(errorMessage !== undefined ? { errorMessage } : {}),
      }
    } else if (durationMs !== undefined) {
      acc.modelDurationMs = (acc.modelDurationMs ?? 0) + durationMs
    }

    let externalSteps: ReadonlyArray<ExternalTurnToolStep> | undefined
    let resolvedSteers: ResolvedSteeredAnchor[] = []
    if (!failedAttempt) {
      if (typeof msg.responseId === 'string' && msg.responseId.trim() !== '') {
        acc.settledResponseIds.add(msg.responseId.trim())
      }
      if (typeof entry.taskId === 'number' && Number.isFinite(entry.taskId)) {
        acc.settledTaskIds.add(entry.taskId)
      }
      const matchedTrace = matchSettledExternalTrace(settledExternalTraces, usedExternalTraces, entry, msg, timestamp)
      if (matchedTrace !== undefined) {
        usedExternalTraces?.add(matchedTrace)
        acc.settledExternalTurnIds.add(matchedTrace.turnId)
        acc.matchedExternalTraces.push(matchedTrace)
        if (matchedTrace.toolSteps.length > 0) externalSteps = matchedTrace.toolSteps
        resolvedSteers = resolveSteeredAnchors(matchedTrace.steeredInputs, deferredSteeredItems)
        for (const anchor of resolvedSteers) {
          acc.consumedSteeredItems.push([anchor.entryId, anchor.item])
        }
      }
    }

    const content = Array.isArray(msg.content) ? msg.content : undefined
    if (content === undefined && externalSteps === undefined && resolvedSteers.length === 0) continue
    const emittedExternal = externalSteps !== undefined ? new Uint8Array(externalSteps.length) : undefined
    const emitExternalUpTo = (maxIndex: number | null, maxStartedBeforeTs?: number): void => {
      if (externalSteps === undefined || emittedExternal === undefined) return
      for (let si = 0; si < externalSteps.length; si++) {
        if (emittedExternal[si] === 1) continue
        const step = externalSteps[si]!
        if (maxIndex !== null) {
          if (typeof step.afterContentIndex !== 'number' || !Number.isFinite(step.afterContentIndex) || step.afterContentIndex > maxIndex) {
            continue
          }
          if (
            step.afterContentIndex === maxIndex &&
            maxStartedBeforeTs !== undefined &&
            typeof step.startedAt === 'number' &&
            Number.isFinite(step.startedAt) &&
            step.startedAt >= maxStartedBeforeTs
          ) {
            continue
          }
        }
        emittedExternal[si] = 1
        appendExternalToolStep(acc, step, toolViewByName, true)
      }
    }
    let steerCursor = 0
    const emitSteersUpTo = (maxIndex: number): boolean => {
      let emitted = false
      while (steerCursor < resolvedSteers.length && resolvedSteers[steerCursor]!.afterContentIndex <= maxIndex) {
        const anchor = resolvedSteers[steerCursor++]!
        acc.segments.push({ kind: 'steered-input', key: anchor.item.key, item: anchor.item })
        emitted = true
      }
      return emitted
    }

    if (content !== undefined) {
      const responseMs = durationMs !== undefined && durationMs > 0 && isEligibleProcessContent(content) ? durationMs : undefined
      let responseAttached = responseMs === undefined
      for (let bi = 0; bi < content.length; bi++) {
        const steerTsAtBi = minPlacementTsAtIndex(resolvedSteers, steerCursor, bi)
        emitExternalUpTo(bi, steerTsAtBi)
        if (emitSteersUpTo(bi)) {
          emitExternalUpTo(bi)
        }
        const b = content[bi]
        if (!isStringRecord(b)) continue
        const key = `${entry.id}:${mi}:${bi}`
        if (b.type === 'thinking') {
          const thinking = typeof b.thinking === 'string' ? b.thinking : ''
          if (thinking.trim() === '') continue
          acc.segments.push({
            kind: 'thinking',
            key: `think:${key}`,
            text: thinking,
            ...(!responseAttached && responseMs !== undefined ? { responseDurationMs: responseMs } : {}),
            ...(failedAttempt ? { failedAttempt: true } : {}),
          })
          responseAttached = true
        } else if (b.type === 'text') {
          if (typeof b.text === 'string' && b.text !== '') {
            acc.segments.push({ kind: 'text', key: `text:${key}`, text: b.text, ...(failedAttempt ? { failedAttempt: true } : {}) })
          }
        } else if ((b.type === 'toolCall' || b.type === 'tool_use') && !failedAttempt) {
          const callId = typeof b.id === 'string' ? b.id : typeof b.callId === 'string' ? b.callId : undefined
          const name = typeof b.name === 'string' ? b.name : '(unknown tool)'
          const startedAt = timestamp !== undefined && durationMs !== undefined ? timestamp + durationMs : entry.createdAt
          const toolKey = `tool:${callId ?? key}`
          const tool = makeToolTrace(toolKey, name, {
            callId,
            input: 'arguments' in b ? b.arguments : b.input,
            startedAt,
            toolViewByName,
          })
          acc.segments.push({ kind: 'tool', key: toolKey, tool })
          registerTurnTool(acc, tool)
        }
      }
    }
    while (steerCursor < resolvedSteers.length) {
      const nextIndex = resolvedSteers[steerCursor]!.afterContentIndex
      const steerTs = minPlacementTsAtIndex(resolvedSteers, steerCursor, nextIndex)
      emitExternalUpTo(nextIndex, steerTs)
      emitSteersUpTo(nextIndex)
    }
    emitExternalUpTo(null)
  }
}

function appendToolResultEntry(
  acc: TurnAcc,
  entry: ConversationEntry,
  toolViewByName: ReadonlyMap<string, QualifiedToolView> | undefined,
): void {
  acc.entryIds.push(entry.id)
  advanceTurnSettledAt(acc, entry.createdAt)
  if (!Array.isArray(entry.model)) return
  for (let mi = 0; mi < entry.model.length; mi++) {
    const m = entry.model[mi]
    if (!isStringRecord(m) || (m.role !== 'toolResult' && m.role !== 'tool')) continue
    const callId = typeof m.toolCallId === 'string' ? m.toolCallId : undefined
    const toolName = typeof m.toolName === 'string' ? m.toolName : '(unknown tool)'
    const resultText = contentTextOf(m.content)
    const isError = m.isError === true
    const endedAt = readPositiveTs(m.timestamp) ?? readPositiveTs(entry.createdAt)
    const durationMs = readNonNegMs(m.durationMs)
    const truncation = readResultTruncation(m)
    const presentationMeta = isPlainRecord(m.details) ? (m.details as Readonly<Record<string, unknown>>) : undefined

    if (durationMs !== undefined) {
      acc.toolDurationMs = (acc.toolDurationMs ?? 0) + durationMs
      if (durationMs > 0) {
        if (endedAt !== undefined) acc.toolIntervals.push([endedAt - durationMs, endedAt])
        else acc.hasUnanchoredToolDuration = true
      }
    }

    const candidates = callId !== undefined ? acc.toolsByCallId.get(callId) : undefined
    let paired = false
    if (candidates !== undefined) {
      for (let i = candidates.length - 1; i >= 0; i--) {
        const trace = candidates[i]!
        if (trace.resultText !== undefined || trace.status === 'running') continue
        trace.status = isError ? 'error' : 'done'
        trace.isError = isError
        if (resultText !== '') trace.resultText = resultText
        if (presentationMeta !== undefined) trace.presentationMeta = presentationMeta
        if (endedAt !== undefined) {
          trace.endedAt = endedAt
          advanceTurnSettledAt(acc, endedAt)
        }
        if (durationMs !== undefined) {
          trace.durationMs = durationMs
          if (trace.startedAt !== undefined) advanceTurnSettledAt(acc, trace.startedAt + durationMs)
        }
        trace.artifactRef = detectArtifactRef(trace.resultText)
        if (truncation !== undefined) {
          trace.resultTruncation = truncation
          trace.resultEntryId = entry.id
        }
        paired = true
        break
      }
    }
    if (paired) continue

    if (endedAt !== undefined) advanceTurnSettledAt(acc, endedAt)
    const key = `tool:${callId ?? `${entry.id}:${mi}`}`
    const tool = makeToolTrace(key, toolName, {
      callId,
      status: isError ? 'error' : 'done',
      isError,
      ...(resultText !== '' ? { resultText } : {}),
      ...(truncation !== undefined ? { resultTruncation: truncation, resultEntryId: entry.id } : {}),
      ...(presentationMeta !== undefined ? { presentationMeta } : {}),
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      toolViewByName,
    })
    tool.artifactRef = detectArtifactRef(tool.resultText)
    acc.segments.push({ kind: 'tool', key, tool })
    registerTurnTool(acc, tool)
  }
}

function isLiveExternalTraceApplicable(
  acc: TurnAcc,
  live: ConversationLive | undefined,
  externalLive: ExternalTurnTrace | null | undefined,
): externalLive is ExternalTurnTrace {
  if (externalLive === null || externalLive === undefined) return false
  const genTaskId = live?.generation?.taskId
  if (genTaskId !== undefined && externalLive.taskId !== undefined && genTaskId !== externalLive.taskId) {
    return false
  }
  if (acc.settledExternalTurnIds.has(externalLive.turnId) || acc.settledResponseIds.has(externalLive.turnId)) {
    return false
  }
  if (externalLive.taskId !== undefined && acc.settledTaskIds.has(externalLive.taskId)) {
    return false
  }
  return true
}

function resolveLiveExternalSteps(
  acc: TurnAcc,
  live: ConversationLive | undefined,
  externalLive: ExternalTurnTrace | null | undefined,
): ReadonlyArray<ExternalTurnToolStep> {
  if (!isLiveExternalTraceApplicable(acc, live, externalLive)) return []
  if (!Array.isArray(externalLive.toolSteps) || externalLive.toolSteps.length === 0) return []
  return externalLive.toolSteps
}

function mergeLiveIntoTurn(
  acc: TurnAcc,
  live: ConversationLive | undefined,
  toolViewByName: ReadonlyMap<string, QualifiedToolView> | undefined,
  externalLive?: ExternalTurnTrace | null,
  liveSteeredItems?: Map<string, SteeredTimelineItem>,
): void {
  const persistedSegments = acc.segments.slice()
  const persistedLastThinking = persistedSegments.findLast((s): s is RawSegment => s.kind === 'thinking')?.text
  const persistedLastText = persistedSegments.findLast((s): s is RawSegment => s.kind === 'text')?.text
  const genContent = live?.generation?.message?.content
  const externalSteps = resolveLiveExternalSteps(acc, live, externalLive)
  const resolvedSteers = isLiveExternalTraceApplicable(acc, live, externalLive)
    ? resolveSteeredAnchors(externalLive.steeredInputs, liveSteeredItems)
    : []
  const emittedExternal = externalSteps.length > 0 ? new Uint8Array(externalSteps.length) : undefined
  const emitExternalUpTo = (maxIndex: number | null, maxStartedBeforeTs?: number): void => {
    if (emittedExternal === undefined) return
    for (let si = 0; si < externalSteps.length; si++) {
      if (emittedExternal[si] === 1) continue
      const step = externalSteps[si]!
      if (maxIndex !== null) {
        if (typeof step.afterContentIndex !== 'number' || !Number.isFinite(step.afterContentIndex) || step.afterContentIndex > maxIndex) {
          continue
        }
        if (
          step.afterContentIndex === maxIndex &&
          maxStartedBeforeTs !== undefined &&
          typeof step.startedAt === 'number' &&
          Number.isFinite(step.startedAt) &&
          step.startedAt >= maxStartedBeforeTs
        ) {
          continue
        }
      }
      emittedExternal[si] = 1
      appendExternalToolStep(acc, step, toolViewByName, false)
    }
  }
  let steerCursor = 0
  const emitSteersUpTo = (maxIndex: number): boolean => {
    let emitted = false
    while (steerCursor < resolvedSteers.length && resolvedSteers[steerCursor]!.afterContentIndex <= maxIndex) {
      const anchor = resolvedSteers[steerCursor++]!
      acc.segments.push({ kind: 'steered-input', key: anchor.item.key, item: anchor.item })
      emitted = true
    }
    return emitted
  }

  const genHasThinking = genContent?.some((b) => b?.type === 'thinking' && b.thinking.trim() !== '') === true
  if (!genHasThinking && typeof live?.thinking === 'string' && live.thinking.trim() !== '') {
    if (!persistedLastThinking?.startsWith(live.thinking)) {
      acc.segments.push({ kind: 'thinking', key: 'think:live', text: live.thinking, live: 'flat' })
    }
  }

  let sawGenText = false
  if (genContent !== undefined) {
    const hasTrailingExternalSteps = externalSteps.some(
      (step) =>
        typeof step.afterContentIndex !== 'number' ||
        !Number.isFinite(step.afterContentIndex) ||
        step.afterContentIndex >= genContent.length,
    )
    const hasTrailingSteeredInputs = resolvedSteers.some((anchor) => anchor.afterContentIndex >= genContent.length)
    for (let bi = 0; bi < genContent.length; bi++) {
      const steerTsAtBi = minPlacementTsAtIndex(resolvedSteers, steerCursor, bi)
      emitExternalUpTo(bi, steerTsAtBi)
      if (emitSteersUpTo(bi)) {
        emitExternalUpTo(bi)
      }
      const block = genContent[bi]
      if (block?.type === 'thinking') {
        if (block.thinking.trim() === '') continue
        if (persistedSegments.some((s) => s.kind === 'thinking' && s.text === block.thinking)) continue
        acc.segments.push({
          kind: 'thinking',
          key: `think:live:${bi}`,
          text: block.thinking,
          ...(bi === genContent.length - 1 && !hasTrailingExternalSteps && !hasTrailingSteeredInputs
            ? { live: 'generation' as const }
            : {}),
        })
      } else if (block?.type === 'text') {
        if (block.text.trim() === '') continue
        sawGenText = true
        if (persistedSegments.some((s) => s.kind === 'text' && s.text === block.text)) continue
        acc.segments.push({
          kind: 'text',
          key: `text:live:${bi}`,
          text: block.text,
        })
      }
    }
  }
  while (steerCursor < resolvedSteers.length) {
    const nextIndex = resolvedSteers[steerCursor]!.afterContentIndex
    const steerTs = minPlacementTsAtIndex(resolvedSteers, steerCursor, nextIndex)
    emitExternalUpTo(nextIndex, steerTs)
    emitSteersUpTo(nextIndex)
  }
  emitExternalUpTo(null)

  for (const lt of live?.tools ?? []) {
    if (typeof lt?.callId !== 'string' || typeof lt.toolName !== 'string') continue
    const liveResultText =
      lt.result !== undefined
        ? typeof lt.result === 'string'
          ? lt.result
          : contentTextOf(lt.result)
        : ''
    const existing = acc.toolsByCallId.get(lt.callId)?.[0]
    if (existing !== undefined) {
      if (existing.status !== 'done' && existing.status !== 'error') existing.status = lt.status
      if (lt.status === 'error') {
        existing.status = 'error'
        existing.isError = true
      }
      if (existing.input === undefined && lt.input !== undefined) existing.input = lt.input
      if (existing.resultText === undefined && liveResultText !== '') {
        existing.resultText = liveResultText
        existing.artifactRef = detectArtifactRef(liveResultText)
      }
      continue
    }
    const key = `tool:${lt.callId}`
    const tool = makeToolTrace(key, lt.toolName, {
      callId: lt.callId,
      ...(lt.input !== undefined ? { input: lt.input } : {}),
      ...(liveResultText !== '' ? { resultText: liveResultText } : {}),
      status: lt.status,
      toolViewByName,
    })
    tool.artifactRef = detectArtifactRef(tool.resultText)
    acc.segments.push({ kind: 'tool', key, tool })
    registerTurnTool(acc, tool)
  }
  if (!sawGenText && typeof live?.text === 'string' && live.text.trim() !== '') {
    if (!persistedLastText?.startsWith(live.text)) acc.segments.push({ kind: 'text', key: 'text:live', text: live.text })
  }
}

export interface SettledTimelinePrefix {
  readonly items: TimelineItem[]
  readonly tailTurnEntries: ReadonlyArray<ConversationEntry>
  readonly seenInputIds: ReadonlySet<string>
  readonly lastItemKey: string
  readonly consumedExternalTraces?: ReadonlySet<ExternalTurnTrace>
  readonly tailSteeredItems?: ReadonlyArray<readonly [string, HumanInputItem | PluginCardItem]>
}

function isLiftablePrefixSteeredItem(item: TimelineItem): item is SteeredTimelineItem {
  return (
    item.kind === 'human' ||
    (item.kind === 'plugin-card' && !(item.entries !== undefined && item.entries.length > 1))
  )
}

function collectSettledSteeredEntryIds(
  filteredEntries: ReadonlyArray<ConversationEntry>,
  settledTraces: ReadonlyArray<ExternalTurnTrace> | undefined,
): Set<string> | undefined {
  if (settledTraces === undefined || settledTraces.length === 0) return undefined
  let hasAnySteers = false
  for (const trace of settledTraces) {
    if (trace.steeredInputs !== undefined && trace.steeredInputs.length > 0) {
      hasAnySteers = true
      break
    }
  }
  if (!hasAnySteers) return undefined

  const usedTraces = new Set<ExternalTurnTrace>()
  const eligibleInputIds = new Set<string>()
  const claimedIds = new Set<string>()

  for (const entry of filteredEntries) {
    if (entry.kind === 'pi.reset' || entry.kind === 'pi.compaction') {
      eligibleInputIds.clear()
      continue
    }
    if (entry.kind === 'helmx.input' || entry.kind === 'pi.user') {
      eligibleInputIds.add(entry.id)
      continue
    }
    if (entry.kind !== 'pi.assistant' || !Array.isArray(entry.model)) continue

    let hasNonFailed = false
    for (const msg of entry.model) {
      if (!isStringRecord(msg) || isFailedMsg(msg)) continue
      hasNonFailed = true
      const timestamp = readPositiveTs(msg.timestamp) ?? readPositiveTs(entry.createdAt)
      const matched = matchSettledExternalTrace(settledTraces, usedTraces, entry, msg, timestamp)
      if (matched === undefined) continue
      usedTraces.add(matched)
      if (matched.steeredInputs === undefined || matched.steeredInputs.length === 0) continue
      for (const steered of matched.steeredInputs) {
        if (typeof steered?.entryId !== 'string') continue
        const entryId = steered.entryId.trim()
        if (entryId === '') continue
        if (
          typeof steered.afterContentIndex !== 'number' ||
          !Number.isSafeInteger(steered.afterContentIndex) ||
          steered.afterContentIndex < 0
        ) {
          continue
        }
        if (eligibleInputIds.has(entryId) && !claimedIds.has(entryId)) {
          claimedIds.add(entryId)
        }
      }
    }
    if (hasNonFailed) {
      eligibleInputIds.clear()
    }
  }

  return claimedIds.size > 0 ? claimedIds : undefined
}

function extractLiveSteeredCandidates(
  prefix: SettledTimelinePrefix,
  steeredInputs: ReadonlyArray<ExternalTurnSteeredInput> | undefined,
): Map<string, SteeredTimelineItem> | undefined {
  if (steeredInputs === undefined || steeredInputs.length === 0 || prefix.items.length === 0) {
    return undefined
  }
  const wantedIds = new Set<string>()
  for (const raw of steeredInputs) {
    if (typeof raw?.entryId !== 'string') continue
    const id = raw.entryId.trim()
    if (id === '') continue
    if (
      typeof raw.afterContentIndex !== 'number' ||
      !Number.isSafeInteger(raw.afterContentIndex) ||
      raw.afterContentIndex < 0
    ) {
      continue
    }
    wantedIds.add(id)
  }
  if (wantedIds.size === 0) return undefined

  const available = new Map<string, SteeredTimelineItem>()
  for (let i = prefix.items.length - 1; i >= 0; i--) {
    const item = prefix.items[i]!
    if (item.kind === 'assistant' || item.kind === 'divider') break
    if (!isLiftablePrefixSteeredItem(item)) continue
    if (wantedIds.has(item.entryId) && !available.has(item.entryId)) {
      available.set(item.entryId, item)
    }
  }
  return available.size > 0 ? available : undefined
}

function humanItemOf(entry: ConversationEntry, data: HelmxInputData, fallback: boolean): HumanInputItem {
  const createdAt = readPositiveTs(data.createdAt) ?? readPositiveTs(entry.createdAt)
  const item: HumanInputItem = {
    kind: 'human',
    key: data.id !== undefined ? `human:id:${data.id}` : `human:${entry.id}`,
    entryId: entry.id,
    ...(data.id !== undefined ? { inputId: data.id } : {}),
    text: data.text,
    origin: data.origin,
    ...(data.meta !== undefined ? { meta: data.meta } : {}),
    ...(data.attachments !== undefined && data.attachments.length > 0 ? { attachments: data.attachments } : {}),
    ...(data.references !== undefined && data.references.length > 0 ? { references: data.references } : {}),
    ...(data.channel !== undefined ? { channel: data.channel } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    fallback,
  }
  recordItemEntryCreatedAt(item, entry)
  return item
}

export function buildSettledTimelinePrefix(
  entries: ReadonlyArray<ConversationEntry>,
  options: Pick<BuildTimelineOptions, 'timelineRenderers' | 'toolViews'> & {
    externalTraces?: Pick<ExternalTurnTracesInput, 'settled'>
  } = {},
): SettledTimelinePrefix {
  const sortedRenderers =
    options.timelineRenderers !== undefined && options.timelineRenderers.length > 0
      ? sortByPriorityDescStable(options.timelineRenderers)
      : undefined
  const toolViewByName = buildToolViewIndex(options.toolViews)
  const settledExternalTraces = options.externalTraces?.settled
  const activeEntries = filterRewoundEntries(entries)
  const settledSteeredEntryIds = collectSettledSteeredEntryIds(activeEntries, settledExternalTraces)
  const deferredSteeredItems =
    settledSteeredEntryIds !== undefined ? new Map<string, SteeredTimelineItem>() : undefined
  const usedExternalTraces = settledExternalTraces !== undefined && settledExternalTraces.length > 0 ? new Set<ExternalTurnTrace>() : undefined
  const closedExternalTraces = usedExternalTraces !== undefined ? new Set<ExternalTurnTrace>() : undefined
  const items: TimelineItem[] = []
  const seenInputIds = new Set<string>()
  let turn: TurnAcc | null = null
  let tailTurnEntries: ConversationEntry[] = []
  let lastHumanInputText: string | undefined

  const flushUnclaimedDeferred = (): void => {
    if (deferredSteeredItems === undefined || deferredSteeredItems.size === 0) return
    for (const item of deferredSteeredItems.values()) {
      items.push(item)
    }
    deferredSteeredItems.clear()
  }

  const closeTurn = (): void => {
    if (turn !== null && closedExternalTraces !== undefined) {
      for (const trace of turn.matchedExternalTraces) closedExternalTraces.add(trace)
    }
    flushTurn(turn, items, false)
    turn = null
    tailTurnEntries = []
  }
  const noteInput = (data: HelmxInputData): void => {
    lastHumanInputText = data.text
    if (data.id !== undefined) seenInputIds.add(data.id)
  }

  for (const entry of activeEntries) {
    const renderer = matchSortedTimelineRenderer(entry, sortedRenderers)
    if (renderer !== undefined) {
      const data = entry.kind === 'helmx.input' ? parseHelmxInputData(entry.data) : undefined
      if (data !== undefined) noteInput(data)
      if (settledSteeredEntryIds?.has(entry.id) === true) {
        closeTurn()
        const cardItem: PluginCardItem = {
          kind: 'plugin-card',
          key: data?.id !== undefined ? `card:id:${data.id}` : `card:${entry.id}`,
          entryId: entry.id,
          entry,
          renderer,
        }
        recordItemEntryCreatedAt(cardItem, entry)
        deferredSteeredItems!.set(entry.id, cardItem)
        continue
      }
      const prevLen = items.length
      closeTurn()
      const prev = items[items.length - 1]
      if (
        renderer.spec.coalesceAdjacent === true &&
        items.length === prevLen &&
        prev?.kind === 'plugin-card' &&
        prev.renderer.pluginId === renderer.pluginId &&
        prev.renderer.spec.id === renderer.spec.id
      ) {
        prev.entries = prev.entries !== undefined ? [...prev.entries, entry] : [prev.entry, entry]
      } else {
        const cardItem: PluginCardItem = {
          kind: 'plugin-card',
          key: data?.id !== undefined ? `card:id:${data.id}` : `card:${entry.id}`,
          entryId: entry.id,
          entry,
          renderer,
        }
        recordItemEntryCreatedAt(cardItem, entry)
        items.push(cardItem)
      }
      continue
    }

    switch (entry.kind) {
      case 'helmx.input': {
        const data = parseHelmxInputData(entry.data)
        if (data !== undefined) {
          noteInput(data)
          closeTurn()
          const item = humanItemOf(entry, data, false)
          if (settledSteeredEntryIds?.has(entry.id) === true) {
            deferredSteeredItems!.set(entry.id, item)
          } else {
            items.push(item)
          }
        }
        break
      }
      case 'pi.user': {
        const text = extractUserMessageText(entry)
        if (text !== '' && lastHumanInputText !== text) {
          lastHumanInputText = text
          closeTurn()
          const item = humanItemOf(entry, { text, origin: 'human' }, true)
          if (settledSteeredEntryIds?.has(entry.id) === true) {
            deferredSteeredItems!.set(entry.id, item)
          } else {
            items.push(item)
          }
        }
        break
      }
      case 'pi.assistant': {
        const modelIdentity = parseAssistantModelIdentity(entry)
        if (turn !== null) {
          pruneFailedAttemptSegments(turn)
          if (
            turn.modelLocked === true &&
            turn.modelReference !== undefined &&
            modelIdentity !== undefined &&
            !sameAssistantModelIdentity(modelIdentity, turn.modelReference)
          ) {
            closeTurn()
          }
        }
        turn ??= newTurn()
        appendAssistantEntry(
          turn,
          entry,
          toolViewByName,
          modelIdentity,
          settledExternalTraces,
          usedExternalTraces,
          deferredSteeredItems,
        )
        tailTurnEntries.push(entry)
        break
      }
      case 'pi.tool-result': {
        turn ??= newTurn()
        appendToolResultEntry(turn, entry, toolViewByName)
        tailTurnEntries.push(entry)
        break
      }
      case 'pi.reset':
      case 'pi.compaction': {
        const isReset = entry.kind === 'pi.reset'
        const dataText = isReset && isStringRecord(entry.data) && typeof entry.data.handoff === 'string' ? entry.data.handoff : ''
        const text = dataText !== '' ? dataText : extractUserMessageText(entry)
        closeTurn()
        flushUnclaimedDeferred()
        lastHumanInputText = undefined
        items.push({
          kind: 'divider',
          key: `divider:${entry.id}`,
          entryId: entry.id,
          divider: isReset ? 'reset' : 'compaction',
          ...(text !== '' ? (isReset ? { handoff: text } : { summary: text }) : {}),
        })
        break
      }
      default:
        break
    }
  }

  flushUnclaimedDeferred()
  const tailSteeredItems =
    turn !== null && turn.consumedSteeredItems.length > 0 ? [...turn.consumedSteeredItems] : undefined

  return {
    items,
    tailTurnEntries,
    seenInputIds,
    lastItemKey: items.length > 0 ? items[items.length - 1]!.key : 'root',
    ...(closedExternalTraces !== undefined && closedExternalTraces.size > 0
      ? { consumedExternalTraces: closedExternalTraces }
      : {}),
    ...(tailSteeredItems !== undefined ? { tailSteeredItems } : {}),
  }
}

export function buildLiveTimelineTail(prefix: SettledTimelinePrefix, options: BuildTimelineOptions = {}): TimelineItem[] {
  const toolViewByName = buildToolViewIndex(options.toolViews)
  const settledExternalTraces = options.externalTraces?.settled
  const usedExternalTraces =
    settledExternalTraces !== undefined && settledExternalTraces.length > 0
      ? new Set<ExternalTurnTrace>(prefix.consumedExternalTraces)
      : undefined
  const settledSteeredMap =
    prefix.tailSteeredItems !== undefined && prefix.tailSteeredItems.length > 0
      ? new Map<string, SteeredTimelineItem>(prefix.tailSteeredItems)
      : undefined
  const tailItems: TimelineItem[] = []
  let turn: TurnAcc | null = null

  for (const entry of prefix.tailTurnEntries) {
    if (entry.kind === 'pi.assistant') {
      turn ??= newTurn()
      appendAssistantEntry(
        turn,
        entry,
        toolViewByName,
        parseAssistantModelIdentity(entry),
        settledExternalTraces,
        usedExternalTraces,
        settledSteeredMap,
      )
    } else if (entry.kind === 'pi.tool-result') {
      turn ??= newTurn()
      appendToolResultEntry(turn, entry, toolViewByName)
    }
  }
  if (settledSteeredMap !== undefined && settledSteeredMap.size > 0) {
    for (const item of settledSteeredMap.values()) {
      tailItems.push(item)
    }
    settledSteeredMap.clear()
  }

  const isLive = options.working ?? options.live !== undefined
  const externalLive = options.externalTraces?.live
  const liftedEntryIds = new Set<string>()
  if (isLive && turn !== null) pruneFailedAttemptSegments(turn)
  if (options.live !== undefined || (isLive && externalLive != null)) {
    const liveModel = parseLiveModelIdentity(options.live)
    if (
      turn !== null &&
      turn.modelLocked === true &&
      turn.modelReference !== undefined &&
      liveModel !== undefined &&
      !sameAssistantModelIdentity(liveModel, turn.modelReference)
    ) {
      flushTurn(turn, tailItems, false, prefix.lastItemKey)
      turn = newTurn()
    }
    turn ??= newTurn()
    if (turn.modelLocked !== true && liveModel !== undefined) {
      lockTurnModel(turn, liveModel)
    }
    const liveSteeredCandidates = isLiveExternalTraceApplicable(turn, options.live, externalLive)
      ? extractLiveSteeredCandidates(prefix, externalLive.steeredInputs)
      : undefined
    const candidateIds = liveSteeredCandidates !== undefined ? [...liveSteeredCandidates.keys()] : []
    mergeLiveIntoTurn(turn, options.live, toolViewByName, externalLive, liveSteeredCandidates)
    if (liveSteeredCandidates !== undefined) {
      for (const id of candidateIds) {
        if (!liveSteeredCandidates.has(id)) {
          liftedEntryIds.add(id)
        }
      }
    }
  }
  let fallbackPrevKey = prefix.lastItemKey
  if (liftedEntryIds.size > 0) {
    fallbackPrevKey = 'root'
    for (let i = prefix.items.length - 1; i >= 0; i--) {
      const item = prefix.items[i]!
      if (isLiftablePrefixSteeredItem(item) && liftedEntryIds.has(item.entryId)) continue
      fallbackPrevKey = item.key
      break
    }
  }
  flushTurn(turn, tailItems, isLive, fallbackPrevKey)

  if (options.compacting === true) {
    tailItems.push({ kind: 'divider', key: 'divider:compacting', entryId: 'compacting:live', divider: 'compaction', pending: true })
  }

  const queuedInputs = options.live?.queuedInputs
  if (queuedInputs !== undefined && queuedInputs.length > 0) {
    const sortedRenderers =
      options.timelineRenderers !== undefined && options.timelineRenderers.length > 0
        ? sortByPriorityDescStable(options.timelineRenderers)
        : undefined
    const tailSeenIds = new Set<string>()
    for (const q of queuedInputs) {
      if (typeof q?.id !== 'string' || q.id === '' || typeof q.text !== 'string') continue
      if (q.mode !== 'steer' && q.mode !== 'followUp') continue
      if (prefix.seenInputIds.has(q.id) || tailSeenIds.has(q.id)) continue
      tailSeenIds.add(q.id)
      const origin = q.origin === 'agent' || q.origin === 'trigger' ? q.origin : 'human'
      const channel = parseInputChannel(q.channel)
      const meta = isStringRecord(q.meta) ? q.meta : undefined
      const attachments = Array.isArray(q.attachments) && q.attachments.length > 0 ? q.attachments : undefined
      const parsedRefs = parseContextReferences(q.references)
      const references = parsedRefs.length > 0 ? parsedRefs : undefined
      const createdAt = readPositiveTs(q.createdAt)
      const entryId = `queued:${q.submissionId}`
      const sharedFields = {
        ...(meta !== undefined ? { meta } : {}),
        ...(attachments !== undefined ? { attachments } : {}),
        ...(references !== undefined ? { references } : {}),
        ...(channel !== undefined ? { channel } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
      }
      if (sortedRenderers !== undefined) {
        const syntheticEntry: ConversationEntry = {
          id: entryId,
          kind: 'helmx.input',
          data: { id: q.id, text: q.text, origin, whenBusy: q.mode, ...sharedFields },
          ...(createdAt !== undefined ? { createdAt } : {}),
        }
        const renderer = matchSortedTimelineRenderer(syntheticEntry, sortedRenderers)
        if (renderer !== undefined) {
          tailItems.push({
            kind: 'plugin-card',
            key: `card:id:${q.id}`,
            entryId,
            entry: syntheticEntry,
            renderer,
            queuedMode: q.mode,
            origin,
            queuedSubmissionId: q.submissionId,
          })
          continue
        }
      }
      tailItems.push({
        kind: 'human',
        key: `human:id:${q.id}`,
        entryId,
        inputId: q.id,
        text: q.text,
        origin,
        ...sharedFields,
        fallback: false,
        queuedMode: q.mode,
      })
    }
  }
  if (liftedEntryIds.size > 0) {
    liftedPrefixEntryIdsByTail.set(tailItems, liftedEntryIds)
  }
  return tailItems
}

/** Combine a memoized settled prefix with its live tail, lifting any live-steered prefix items into their anchored tail positions. */
export function mergeTimelinePrefixAndTail(
  prefix: SettledTimelinePrefix,
  tail: ReadonlyArray<TimelineItem>,
): TimelineItem[] {
  if (tail.length === 0) return prefix.items
  const liftedIds = liftedPrefixEntryIdsByTail.get(tail)
  if (liftedIds === undefined || liftedIds.size === 0) {
    return [...prefix.items, ...tail]
  }
  const keptPrefix = prefix.items.filter(
    (item) => !(isLiftablePrefixSteeredItem(item) && liftedIds.has(item.entryId)),
  )
  return [...keptPrefix, ...tail]
}

export function buildTimelineItems(entries: ReadonlyArray<ConversationEntry>, options: BuildTimelineOptions = {}): TimelineItem[] {
  const prefix = buildSettledTimelinePrefix(entries, options)
  const tail = buildLiveTimelineTail(prefix, options)
  return mergeTimelinePrefixAndTail(prefix, tail)
}
