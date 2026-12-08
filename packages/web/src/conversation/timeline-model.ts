/**
 * Timeline normalization pure-function layer (plain .ts, zero React/DOM deps).
 * Converts backend `ConversationEntry[]` + live `ConversationLive` into structured render items.
 */
import type { ConversationEntry, ConversationLive, ToolResultTruncation } from '@helmx/protocol/browser'
import { foldTurnSegments, isFoldableStep, type RawSegment } from './timeline-folding.js'
import {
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
  AssistantModelIdentity,
  AssistantSegment,
  AssistantTurn,
  AssistantTurnBusyOptions,
  BuildTimelineOptions,
  DividerItem,
  EditRequestTarget,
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
  AssistantModelIdentity,
  AssistantSegment,
  AssistantTurn,
  AssistantTurnBusyOptions,
  BuildTimelineOptions,
  DividerItem,
  EditRequestTarget,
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

interface TurnAcc {
  entryIds: string[]
  segments: RawSegment[]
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
}

const newTurn = (): TurnAcc => ({ entryIds: [], segments: [], toolsByCallId: new Map(), toolIntervals: [] })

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
  if (live) {
    for (const seg of acc.segments) {
      if (seg.kind === 'tool' && seg.tool !== undefined && seg.tool.status === 'unknown') seg.tool.status = 'running'
    }
  }
  const segments = foldTurnSegments(acc.segments, live)
  if (segments.length === 0) return
  const prevKey = items.length > 0 ? items[items.length - 1]!.key : fallbackPrevKey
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
  items.push({
    kind: 'assistant',
    key: `turn:${prevKey}`,
    entryIds: [...acc.entryIds],
    segments,
    live,
    ...(turnModel !== undefined ? { model: turnModel } : {}),
    ...(acc.startedAt !== undefined ? { startedAt: acc.startedAt } : {}),
    ...(acc.settledAt !== undefined ? { settledAt: acc.settledAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(effectiveModelDurationMs !== undefined ? { modelDurationMs: effectiveModelDurationMs } : {}),
    ...(acc.toolDurationMs !== undefined ? { toolDurationMs: acc.toolDurationMs } : {}),
    ...(toolWallDurationMs !== undefined ? { toolWallDurationMs } : {}),
    ...(acc.retryCount !== undefined && acc.retryCount > 0 ? { retryCount: acc.retryCount } : {}),
    ...(acc.retryDurationMs !== undefined && acc.retryDurationMs > 0 ? { retryDurationMs: acc.retryDurationMs } : {}),
    ...(acc.lastRetryReason !== undefined ? { lastRetryReason: acc.lastRetryReason } : {}),
  })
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
  const next = acc.segments.filter((seg) => seg.failedAttempt !== true)
  if (next.length !== acc.segments.length) acc.segments = next
  if (acc.hasNonFailedAssistant !== true) {
    acc.model = undefined
    acc.modelReference = undefined
    acc.modelThinkingLevel = undefined
    acc.modelThinkingMixed = undefined
    acc.modelLocked = false
  }
}

function appendAssistantEntry(
  acc: TurnAcc,
  entry: ConversationEntry,
  toolViewByName: ReadonlyMap<string, QualifiedToolView> | undefined,
  modelIdentity: AssistantModelIdentity | undefined,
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

    if (!Array.isArray(msg.content)) continue
    const responseMs = durationMs !== undefined && durationMs > 0 && isEligibleProcessContent(msg.content) ? durationMs : undefined
    let responseAttached = responseMs === undefined
    for (let bi = 0; bi < msg.content.length; bi++) {
      const b = msg.content[bi]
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

function mergeLiveIntoTurn(
  acc: TurnAcc,
  live: ConversationLive,
  toolViewByName: ReadonlyMap<string, QualifiedToolView> | undefined,
): void {
  const genContent = live.generation?.message?.content
  if (genContent !== undefined) {
    for (let bi = 0; bi < genContent.length; bi++) {
      const block = genContent[bi]
      if (block?.type !== 'thinking' || block.thinking.trim() === '') continue
      if (acc.segments.some((s) => s.kind === 'thinking' && s.text === block.thinking)) continue
      acc.segments.push({
        kind: 'thinking',
        key: `think:live:${bi}`,
        text: block.thinking,
        ...(bi === genContent.length - 1 ? { live: 'generation' as const } : {}),
      })
    }
  } else if (typeof live.thinking === 'string' && live.thinking.trim() !== '') {
    const persisted = acc.segments.findLast((s) => s.kind === 'thinking')?.text
    if (!persisted?.startsWith(live.thinking)) {
      acc.segments.push({ kind: 'thinking', key: 'think:live', text: live.thinking, live: 'flat' })
    }
  }
  for (const lt of live.tools) {
    if (typeof lt?.callId !== 'string' || typeof lt.toolName !== 'string') continue
    const existing = acc.toolsByCallId.get(lt.callId)?.[0]
    if (existing !== undefined) {
      if (existing.status !== 'done' && existing.status !== 'error') existing.status = lt.status
      if (lt.status === 'error') {
        existing.status = 'error'
        existing.isError = true
      }
      if (existing.input === undefined && lt.input !== undefined) existing.input = lt.input
      if (existing.resultText === undefined && lt.result !== undefined) {
        const text = typeof lt.result === 'string' ? lt.result : contentTextOf(lt.result)
        if (text !== '') existing.resultText = text
      }
      continue
    }
    const key = `tool:${lt.callId}`
    const tool = makeToolTrace(key, lt.toolName, {
      callId: lt.callId,
      ...(lt.input !== undefined ? { input: lt.input } : {}),
      status: lt.status,
      toolViewByName,
    })
    acc.segments.push({ kind: 'tool', key, tool })
    registerTurnTool(acc, tool)
  }
  if (typeof live.text === 'string' && live.text.trim() !== '') {
    const persisted = acc.segments.findLast((s) => s.kind === 'text')?.text
    if (!persisted?.startsWith(live.text)) acc.segments.push({ kind: 'text', key: 'text:live', text: live.text })
  }
}

export interface SettledTimelinePrefix {
  readonly items: TimelineItem[]
  readonly tailTurnEntries: ReadonlyArray<ConversationEntry>
  readonly seenInputIds: ReadonlySet<string>
  readonly lastItemKey: string
}

function humanItemOf(entry: ConversationEntry, data: HelmxInputData, fallback: boolean): HumanInputItem {
  const createdAt = readPositiveTs(data.createdAt) ?? readPositiveTs(entry.createdAt)
  return {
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
}

export function buildSettledTimelinePrefix(
  entries: ReadonlyArray<ConversationEntry>,
  options: Pick<BuildTimelineOptions, 'timelineRenderers' | 'toolViews'> = {},
): SettledTimelinePrefix {
  const sortedRenderers =
    options.timelineRenderers !== undefined && options.timelineRenderers.length > 0
      ? sortByPriorityDescStable(options.timelineRenderers)
      : undefined
  const toolViewByName = buildToolViewIndex(options.toolViews)
  const items: TimelineItem[] = []
  const seenInputIds = new Set<string>()
  let turn: TurnAcc | null = null
  let tailTurnEntries: ConversationEntry[] = []
  let lastHumanInputText: string | undefined

  const closeTurn = (): void => {
    flushTurn(turn, items, false)
    turn = null
    tailTurnEntries = []
  }
  const noteInput = (data: HelmxInputData): void => {
    lastHumanInputText = data.text
    if (data.id !== undefined) seenInputIds.add(data.id)
  }

  for (const entry of filterRewoundEntries(entries)) {
    const renderer = matchSortedTimelineRenderer(entry, sortedRenderers)
    if (renderer !== undefined) {
      const data = entry.kind === 'helmx.input' ? parseHelmxInputData(entry.data) : undefined
      if (data !== undefined) noteInput(data)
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
        items.push({
          kind: 'plugin-card',
          key: data?.id !== undefined ? `card:id:${data.id}` : `card:${entry.id}`,
          entryId: entry.id,
          entry,
          renderer,
        })
      }
      continue
    }

    switch (entry.kind) {
      case 'helmx.input': {
        const data = parseHelmxInputData(entry.data)
        if (data !== undefined) {
          noteInput(data)
          closeTurn()
          items.push(humanItemOf(entry, data, false))
        }
        break
      }
      case 'pi.user': {
        const text = extractUserMessageText(entry)
        if (text !== '' && lastHumanInputText !== text) {
          lastHumanInputText = text
          closeTurn()
          items.push(humanItemOf(entry, { text, origin: 'human' }, true))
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
        appendAssistantEntry(turn, entry, toolViewByName, modelIdentity)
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

  return {
    items,
    tailTurnEntries,
    seenInputIds,
    lastItemKey: items.length > 0 ? items[items.length - 1]!.key : 'root',
  }
}

export function buildLiveTimelineTail(prefix: SettledTimelinePrefix, options: BuildTimelineOptions = {}): TimelineItem[] {
  const toolViewByName = buildToolViewIndex(options.toolViews)
  const tailItems: TimelineItem[] = []
  let turn: TurnAcc | null = null

  for (const entry of prefix.tailTurnEntries) {
    if (entry.kind === 'pi.assistant') {
      turn ??= newTurn()
      appendAssistantEntry(turn, entry, toolViewByName, parseAssistantModelIdentity(entry))
    } else if (entry.kind === 'pi.tool-result') {
      turn ??= newTurn()
      appendToolResultEntry(turn, entry, toolViewByName)
    }
  }

  const isLive = options.working ?? options.live !== undefined
  if (isLive && turn !== null) pruneFailedAttemptSegments(turn)
  if (options.live !== undefined) {
    turn ??= newTurn()
    mergeLiveIntoTurn(turn, options.live, toolViewByName)
  }
  flushTurn(turn, tailItems, isLive, prefix.lastItemKey)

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
  return tailItems
}

export function buildTimelineItems(entries: ReadonlyArray<ConversationEntry>, options: BuildTimelineOptions = {}): TimelineItem[] {
  const prefix = buildSettledTimelinePrefix(entries, options)
  const tail = buildLiveTimelineTail(prefix, options)
  return tail.length === 0 ? prefix.items : [...prefix.items, ...tail]
}
