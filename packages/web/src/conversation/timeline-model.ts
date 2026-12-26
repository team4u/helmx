/** Assemble the stable history once, then project the open turn and queued inputs per frame. */
import {
  isJsonObject, omitUndefined, TURN_FAILURE_ENTRY_KIND, type ContextReference, type ConversationAttachmentRef,
  type ConversationEntry, type ConversationInputChannel, type ConversationLive, type ExternalTurnTrace,
  type InputOrigin, type TimelineRendererProps, type ToolResultTruncation,
} from '@helmx/protocol/browser'
import { isQuiet } from '../lib/quiet-turn.js'
import { filterRewoundEntries, readPositiveTs } from './timeline-entries.js'
import { extractUserMessageText, inputItem, parseHelmxInputData } from './timeline-input.js'
import { parseAssistantModelIdentity, type AssistantModelIdentity } from './timeline-model-identity.js'
import {
  buildToolViewIndex, matchSortedTimelineRenderer, sortByPriorityDescStable,
  type QualifiedRenderer, type QualifiedToolView, type ToolViewLookup,
} from './timeline-plugins.js'
import { indexSettledTraces, steerPlacementTime, type SteeredTimelineItem } from './timeline-trace-order.js'
import { emitTurn, HistoryTurn, projectTail, type TurnFacts } from './timeline-turn.js'

export { isJsonObject as isStringRecord, isPlainObject as isPlainRecord, type ToolResultTruncation } from '@helmx/protocol/browser'
export { hasPendingTool, isAssistantTurnBusy, toolStatusIcon, turnTools, type AssistantTurnBusyOptions } from './timeline-assistant.js'
export { buildActiveEntryIndex, contentTextOf, filterRewoundEntries, resolveAssistantAnchorEntry } from './timeline-entries.js'
export {
  editableInputTarget, extractUserMessageText, humanItemEntryKind, isQueuedTimelineItem, lastEditableHumanInput, lastHumanTextOf,
  parseContextReferences, parseHelmxInputData, parseInputChannel, queuedAgentTextCollapse, shouldClampSettledHumanText,
  type EditRequestTarget, type HelmxInputData, type QueuedAgentTextCollapse,
} from './timeline-input.js'
export {
  assistantModelBoundaryLabel, assistantModelFullLabel, assistantModelShortLabel, buildAssistantModelBoundaries,
  parseAssistantModelIdentity, parseLiveModelIdentity, sameAssistantModelIdentity, type AssistantModelBoundaryInfo, type AssistantModelIdentity,
} from './timeline-model-identity.js'
export {
  actionToolInput, buildToolViewProps, collectToolCallsByName, findToolView, isActionTool, matchTimelineRenderer,
  sortByPriorityDescStable, type QualifiedRenderer, type QualifiedToolView,
} from './timeline-plugins.js'
export { ToolTiming, unionDurationMs } from './timeline-timing.js'
export { detectArtifactRef, readResultTruncation } from './timeline-tools.js'

export type ToolTraceStatus = 'running' | 'done' | 'error' | 'unknown'
export interface ToolTrace {
  key: string
  toolName: string
  callId?: string
  input?: unknown
  status: ToolTraceStatus
  isError: boolean
  resultText?: string
  resultTruncation?: ToolResultTruncation
  resultEntryId?: number
  inputEntryId?: number
  inputTruncated?: true
  startedAt?: number
  endedAt?: number
  durationMs?: number
  artifactRef?: string
  presentationMeta?: Readonly<Record<string, unknown>>
  toolView?: QualifiedToolView
}
export interface ThinkingTrace {
  key: string
  text: string
  active?: boolean
  responseDurationMs?: number
}
export type FoldableStep = { kind: 'thinking'; thinking: ThinkingTrace } | { kind: 'tool'; tool: ToolTrace }
export interface TurnFailureAttempt {
  readonly key: string
  readonly taskId?: number
  readonly message?: string
  readonly model?: AssistantModelIdentity
  readonly time?: number
  readonly durationMs?: number
}
export interface TurnFailureSegment {
  kind: 'failure'
  key: string
  attempts: TurnFailureAttempt[]
}
/** Shared by the text fragments of exactly one model message, independent of the turn's lifecycle. */
export interface AssistantResponse {
  readonly state: 'streaming' | 'settled' | 'tool' | 'failed'
  readonly stopReason?: string
  readonly taskId?: number
}
export type AssistantSegment =
  | { kind: 'text'; key: string; text: string; response: AssistantResponse }
  | (FoldableStep & { key: string })
  | TurnFailureSegment
export interface AssistantTurn {
  kind: 'assistant'
  key: string
  turnKey?: string
  entryIds: number[]
  segments: AssistantSegment[]
  live: boolean
  /** steer 分片中只有最后一个非空分片可以承担最终回答语义。 */
  isFinalChunk?: boolean
  /** 最后一次尝试以失败或中止结算，即使未产生输出。 */
  endedWithFailure?: true
  /** 输出以中止/失败收尾且保留了截断文本：未闭合代码块据此与「仍在生成」区分（闭合代码块不受影响）。 */
  interrupted?: boolean
  model?: AssistantModelIdentity
  startedAt?: number
  settledAt?: number
  durationMs?: number
  modelDurationMs?: number
  toolDurationMs?: number
  toolWallDurationMs?: number
  retryDurationMs?: number
}
export interface HumanInputItem {
  kind: 'human'
  key: string
  entryId?: number
  text: string
  truncated?: true
  origin: InputOrigin
  meta?: Record<string, unknown>
  attachments?: ConversationAttachmentRef[]
  references?: ContextReference[]
  channel?: ConversationInputChannel
  inputId?: string
  queuedMode?: 'steer' | 'followUp'
  queuedSubmissionId?: number
  /** 实时预览被传输预算裁剪：须按 submissionId 读取完整输入后再展示/复制/编辑。 */
  queuedTruncated?: true
  fallback: boolean
  createdAt?: number
}
export interface DividerItem {
  kind: 'divider'
  key: string
  entryId?: number
  divider: 'reset' | 'compaction'
  pending?: boolean
  handoff?: string
  summary?: string
}
export interface PluginCardItem {
  kind: 'plugin-card'
  key: string
  entryId?: number
  entry: TimelineRendererProps['entry']
  entries?: ConversationEntry[]
  renderer: QualifiedRenderer
  queuedMode?: 'steer' | 'followUp'
  origin?: InputOrigin
  queuedSubmissionId?: number
  queuedTruncated?: true
}
export type TimelineItem = HumanInputItem | DividerItem | PluginCardItem | AssistantTurn
export interface ExternalTurnTracesInput {
  readonly settled?: ReadonlyArray<ExternalTurnTrace>
  readonly live?: ExternalTurnTrace | null
}
export interface BuildTimelineOptions {
  live?: ConversationLive
  working?: boolean
  quiet?: boolean
  compacting?: boolean
  timelineRenderers?: ReadonlyArray<QualifiedRenderer>
  toolViews?: ReadonlyArray<QualifiedToolView>
  externalTraces?: ExternalTurnTracesInput
}
export interface SettledTimelinePrefix {
  readonly items: TimelineItem[]
  readonly tail: TurnFacts | null
  readonly steerTimes: ReadonlyMap<number, number>
  readonly seenInputIds: ReadonlySet<string>
  readonly usedTraces: ReadonlySet<ExternalTurnTrace>
  readonly traces?: readonly ExternalTurnTrace[]
  readonly renderers?: readonly QualifiedRenderer[]
  readonly lookupToolView?: ToolViewLookup
}

export function buildSettledTimelinePrefix(
  entries: ReadonlyArray<ConversationEntry>,
  options: Pick<BuildTimelineOptions, 'timelineRenderers' | 'toolViews'> & { externalTraces?: Pick<ExternalTurnTracesInput, 'settled'> } = {},
): SettledTimelinePrefix {
  const sortedRenderers = options.timelineRenderers?.length ? sortByPriorityDescStable(options.timelineRenderers) : undefined
  const lookupToolView = buildToolViewIndex(options.toolViews)
  const settledTraces = options.externalTraces?.settled
  const activeEntries = filterRewoundEntries(entries)
  const { matches, claimed, used: usedTraces } = indexSettledTraces(activeEntries, settledTraces)
  const deferredSteered = new Map<number, SteeredTimelineItem>()
  const items: TimelineItem[] = []
  const seenInputIds = new Set<string>()
  const steerTimes = new Map<number, number>()
  let turn: HistoryTurn | null = null
  let lastHumanText: string | undefined
  let quietTools = false

  const flushDeferred = () => {
    if (!deferredSteered.size) return
    for (const item of deferredSteered.values()) items.push(item)
    deferredSteered.clear()
  }
  const closeTurn = () => {
    if (turn) emitTurn(items, turn.close())
    turn = null
  }

  for (const entry of activeEntries) {
    let data = entry.kind === 'helmx.input' ? parseHelmxInputData(entry.data) : undefined
    // Keep the turn boundary and suppress duplicate SDK echoes, even when a plugin renders these inputs.
    if (isQuiet(entry)) {
      closeTurn()
      quietTools = entry.kind === 'pi.assistant'
      if (data) {
        lastHumanText = data.text
        if (data.id !== undefined) seenInputIds.add(data.id)
      }
      continue
    }
    if (quietTools && entry.kind === 'pi.tool-result') continue
    quietTools = false
    const renderer = matchSortedTimelineRenderer(entry, sortedRenderers)
    if (!renderer && entry.kind === 'pi.user') {
      const text = extractUserMessageText(entry)
      if (!text || lastHumanText === text) continue
      data = { text, origin: 'human' }
    }
    if (data || renderer) {
      if (data) {
        lastHumanText = data.text
        if (data.id !== undefined) seenInputIds.add(data.id)
      }
      const previousLength = items.length
      closeTurn()
      const deferred = claimed.has(entry.id)
      const time = steerPlacementTime(entry)
      if (time !== undefined) steerTimes.set(entry.id, time)
      const previous = items.at(-1)
      if (!deferred && renderer?.spec.coalesceAdjacent && items.length === previousLength &&
          previous?.kind === 'plugin-card' && previous.entry.id !== undefined &&
          previous.renderer.pluginId === renderer.pluginId && previous.renderer.spec.id === renderer.spec.id) {
        previous.entries ??= [previous.entry]
        previous.entries.push(entry)
        continue
      }
      const item = inputItem(entry, data, renderer)
      if (deferred) deferredSteered.set(entry.id, item)
      else items.push(item)
    } else if (entry.kind === 'pi.assistant') {
      const modelId = parseAssistantModelIdentity(entry)
      if (turn?.prepareAssistant(modelId)) closeTurn()
      turn ??= new HistoryTurn(lookupToolView)
      turn.assistant(entry, modelId, matches, deferredSteered, steerTimes)
    } else if (entry.kind === 'pi.tool-result') {
      turn ??= new HistoryTurn(lookupToolView)
      turn.results(entry)
    } else if (entry.kind === TURN_FAILURE_ENTRY_KIND) {
      turn ??= new HistoryTurn(lookupToolView)
      turn.failureEntry(entry)
    } else if (entry.kind === 'pi.reset' || entry.kind === 'pi.compaction') {
      const isReset = entry.kind === 'pi.reset'
      const dataText = isReset && isJsonObject(entry.data) && typeof entry.data.handoff === 'string' ? entry.data.handoff : ''
      const text = dataText || extractUserMessageText(entry)
      closeTurn()
      flushDeferred()
      lastHumanText = undefined
      items.push({ kind: 'divider', key: `divider:${entry.id}`, entryId: entry.id, divider: isReset ? 'reset' : 'compaction', ...(text ? (isReset ? { handoff: text } : { summary: text }) : {}) })
    }
  }
  flushDeferred()
  return { items, tail: turn?.close() ?? null, steerTimes, seenInputIds, usedTraces, traces: settledTraces, renderers: sortedRenderers, lookupToolView }
}

type LiveTimelineOptions = Pick<BuildTimelineOptions, 'working' | 'live' | 'compacting' | 'quiet'> & { externalLive?: ExternalTurnTrace | null }

export function projectTimeline(prefix: SettledTimelinePrefix, options: LiveTimelineOptions = {}): TimelineItem[] {
  const { traces, renderers: sortedRenderers } = prefix
  const isLive = !options.quiet && (options.working ?? options.live !== undefined)
  const generation = options.live?.generation
  // The archive can arrive before its assistant entry, after the live trace was cleared.
  const extLive = options.externalLive ?? (generation && isLive
    ? traces?.findLast(trace => trace.taskId === generation.taskId && trace.attempt === generation.attempt && !prefix.usedTraces.has(trace))
    : undefined)
  const { history, items: tailItems } = projectTail(prefix, isLive, options.quiet ? undefined : options.live, extLive)

  if (options.compacting === true) {
    tailItems.push({ kind: 'divider', key: 'divider:compacting', divider: 'compaction', pending: true })
  }

  const queuedInputs = options.live?.queuedInputs
  if (queuedInputs?.length) {
    const tailSeen = new Set<string>()
    for (const q of queuedInputs) {
      if (!q || isQuiet(q) || (q.mode !== 'steer' && q.mode !== 'followUp') || prefix.seenInputIds.has(q.id) || tailSeen.has(q.id)) continue
      const data = parseHelmxInputData(q)
      if (!data?.id) continue
      tailSeen.add(data.id)
      data.whenBusy = q.mode
      const entry = { kind: 'helmx.input', data, ...omitUndefined({ createdAt: readPositiveTs(data.createdAt) }) }
      tailItems.push(inputItem(entry, data, matchSortedTimelineRenderer(entry, sortedRenderers), q))
    }
  }
  return tailItems.length ? [...history, ...tailItems] : history
}

export function buildTimelineItems(entries: ReadonlyArray<ConversationEntry>, options: BuildTimelineOptions = {}): TimelineItem[] {
  const prefix = buildSettledTimelinePrefix(entries, options)
  return projectTimeline(prefix, { ...options, externalLive: options.externalTraces?.live })
}
