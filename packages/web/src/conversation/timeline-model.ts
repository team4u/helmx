/**
 * Timeline normalization, helpers, folding, and types (plain .ts, zero React/DOM deps).
 * Converts backend `ConversationEntry[]` + live `ConversationLive` into structured render items.
 */
import { pickDefinedFields, isJsonObject, isPlainObject, MCP_META_TOOL_NAME, TURN_FAILURE_ENTRY_KIND, formatModelDisplay, formatModelShortName, type ModelDisplayResolver } from '@helmx/protocol/browser'
import type {
  ContextReference,
  ConversationAttachmentRef,
  ConversationEntry,
  TimelineRendererProps,
  ConversationInputChannel,
  ConversationLive,
  ExternalTurnSteeredInput,
  ExternalTurnToolStep,
  ExternalTurnTrace,
  InputOrigin,
  TimelineRendererSpec,
  TimelineToolCallSummary,
  ToolResultTruncation,
  ToolViewProps,
  ToolViewSpec,
  WhenBusy,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { normalizeContextReference } from './context-references.js'

export type { ToolResultTruncation }

export interface QualifiedRenderer { pluginId: string; spec: TimelineRendererSpec }
export interface QualifiedToolView { pluginId: string; spec: ToolViewSpec }
export interface HelmxInputData {
  id?: string
  text: string
  origin: InputOrigin
  whenBusy?: WhenBusy
  createdAt?: number
  meta?: Record<string, unknown>
  attachments?: ConversationAttachmentRef[]
  references?: ContextReference[]
  channel?: ConversationInputChannel
}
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
  /** Only an observed tool start or output can establish silence. Message timestamps cannot. */
  quietSince?: number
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
  live?: 'generation' | 'flat'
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
export type AssistantSegment =
  | { kind: 'text'; key: string; text: string; interim?: true }
  | { kind: 'step-group'; key: string; stepCount: number; steps: FoldableStep[]; active?: boolean }
  | { kind: 'tool'; key: string; tool: ToolTrace }
  | TurnFailureSegment
export interface AssistantModelIdentity { provider: string; model: string; thinkingLevel?: string }
export interface AssistantModelBoundaryInfo { readonly model: AssistantModelIdentity; readonly label: string }
export interface AssistantTurn {
  kind: 'assistant'
  key: string
  turnKey?: string
  entryIds: number[]
  segments: AssistantSegment[]
  live: boolean
  /** steer 分片中只有最后一个非空分片可以承担最终回答语义。 */
  isFinalChunk?: boolean
  /** An associated background report immediately followed this turn. */
  followedByReport?: true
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
export interface EditRequestTarget {
  text: string
  withdrawn?: true
  entryId?: number
  truncated?: true
  attachments?: ConversationAttachmentRef[]
  references?: ContextReference[]
}
export interface ExternalTurnTracesInput {
  readonly settled?: ReadonlyArray<ExternalTurnTrace>
  readonly live?: ExternalTurnTrace | null
}
export interface BuildTimelineOptions {
  live?: ConversationLive
  working?: boolean
  compacting?: boolean
  timelineRenderers?: ReadonlyArray<QualifiedRenderer>
  toolViews?: ReadonlyArray<QualifiedToolView>
  externalTraces?: ExternalTurnTracesInput
}
export interface QueuedAgentTextCollapse { collapsed: boolean; preview: string }
export interface AssistantTurnBusyOptions { isLatestTurn?: boolean; activeToolCallIds?: ReadonlySet<string> }
export interface SettledTimelinePrefix {
  readonly items: TimelineItem[]
  readonly tail: TurnAcc | null
  readonly seenInputIds: ReadonlySet<string>
  readonly usedTraces: ReadonlySet<ExternalTurnTrace>
  readonly traces?: readonly ExternalTurnTrace[]
  readonly renderers?: readonly QualifiedRenderer[]
  readonly lookupToolView?: ToolViewLookup
}

// ============================================================================
// Pure Helpers & Matchers
// ============================================================================
const SPILL_ID_RE = /\[Artifact\]\s+id=([A-Za-z0-9][A-Za-z0-9._:-]{0,127})/
const ART_REF_RE = /\bart_[A-Za-z0-9_-]{1,127}\b/
const PREFERRED_TOOL_FIELDS = ['command', 'file_path', 'path', 'pattern', 'prompt', 'query', 'url', 'skill_id'] as const
const SENSITIVE_INPUT_KEY_RE =
  /(?:^|[._-])(?:token|secret|password|passwd|api_?key|access_?key|private_?key|authorization|auth_?header|bearer|credentials?|cookie|session_?id)(?:$|[._-])/
const FAILED_STOP_REASONS: ReadonlySet<string> = new Set(['error', 'aborted', 'deferred'])
const EXTERNAL_TRACE_TIMESTAMP_TOLERANCE_MS = 5_000

const isSafePositiveInt = (v: number): boolean => Number.isSafeInteger(v) && v > 0
const nonEmptyString = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined)
const readPositiveTs = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined)
const readNonNegMs = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)
const mapToolViewStatus = (s: ToolTrace['status']): 'running' | 'error' | 'done' => (s === 'running' ? 'running' : s === 'error' ? 'error' : 'done')
const isFailedMsg = (m: Record<string, unknown>): boolean => typeof m.stopReason === 'string' && FAILED_STOP_REASONS.has(m.stopReason)

export const shouldClampSettledHumanText = (text: string): boolean => text.length > 900 || text.split('\n').length > 14
export const isStringRecord = isJsonObject
export const isPlainRecord = isPlainObject
export const isQueuedTimelineItem = (item: TimelineItem): boolean =>
  (item.kind === 'human' || item.kind === 'plugin-card') && item.queuedMode !== undefined
export const humanItemEntryKind = (item: HumanInputItem): string => (item.fallback ? 'pi.user' : 'helmx.input')
export const sameAssistantModelIdentity = (a: AssistantModelIdentity, b: AssistantModelIdentity): boolean =>
  a.provider === b.provider && a.model === b.model
export const isSensitiveToolInputKey = (key: string): boolean =>
  SENSITIVE_INPUT_KEY_RE.test(key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase())

export function readResultTruncation(message: unknown): ToolResultTruncation | undefined {
  if (!isStringRecord(message) || message['truncated'] !== true) return undefined
  const totalChars = readNonNegMs(message['totalChars'])
  const totalLines = readNonNegMs(message['totalLines'])
  return { truncated: true, ...(totalChars !== undefined ? { totalChars } : {}), ...(totalLines !== undefined ? { totalLines } : {}) }
}

export function filterRewoundEntries(entries: ReadonlyArray<ConversationEntry>): ConversationEntry[] {
  const rewindIds = new Set<number>()
  const ranges: Array<readonly [number, number]> = []
  for (const entry of entries) {
    if (entry.kind !== 'helmx.rewind') continue
    rewindIds.add(entry.id)
    const data = isStringRecord(entry.data) ? entry.data : undefined
    const markerId = entry.id
    const fromId = Number(data?.fromEntryId)
    const throughId = Number(data?.throughEntryId)
    if (isSafePositiveInt(fromId) && isSafePositiveInt(throughId) && throughId >= fromId && isSafePositiveInt(markerId) && markerId > throughId) {
      ranges.push([fromId, throughId])
    }
  }
  if (rewindIds.size === 0) return [...entries]
  return entries.filter((e) => {
    if (rewindIds.has(e.id)) return false
    if (ranges.length === 0) return true
    const id = e.id
    return !Number.isFinite(id) || !ranges.some(([from, through]) => id >= from && id <= through)
  })
}

export function parseInputChannel(raw: unknown): ConversationInputChannel | undefined {
  if (!isStringRecord(raw)) return undefined
  const pluginId = nonEmptyString(raw.pluginId)
  if (!pluginId) return undefined
  const externalMessageId = nonEmptyString(raw.externalMessageId)
  const externalThreadId = nonEmptyString(raw.externalThreadId)
  const senderName = nonEmptyString(raw.senderName)
  return {
    pluginId,
    ...(externalMessageId ? { externalMessageId } : {}),
    ...(externalThreadId ? { externalThreadId } : {}),
    ...(senderName ? { senderName } : {}),
  }
}

export function parseContextReferences(raw: unknown): ContextReference[] {
  return Array.isArray(raw) ? raw.map(normalizeContextReference).filter((r): r is ContextReference => r !== null) : []
}

export function parseHelmxInputData(data: unknown): HelmxInputData | undefined {
  if (!isStringRecord(data) || typeof data.text !== 'string') return undefined
  const origin: InputOrigin = data.origin === 'agent' || data.origin === 'trigger' ? data.origin : 'human'
  const attachments = Array.isArray(data.attachments)
    ? data.attachments.filter((a): a is ConversationAttachmentRef => isStringRecord(a) && typeof a.id === 'string')
    : []
  const references = parseContextReferences(data.references)
  const channel = parseInputChannel(data.channel)
  return {
    ...(typeof data.id === 'string' && data.id !== '' ? { id: data.id } : {}),
    text: data.text,
    origin,
    ...(data.whenBusy === 'steer' || data.whenBusy === 'followUp' || data.whenBusy === 'reject' ? { whenBusy: data.whenBusy } : {}),
    ...(typeof data.createdAt === 'number' && Number.isFinite(data.createdAt) ? { createdAt: data.createdAt } : {}),
    ...(isStringRecord(data.meta) ? { meta: data.meta } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(references.length > 0 ? { references } : {}),
    ...(channel !== undefined ? { channel } : {}),
  }
}

export function contentTextOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const b of content) if (isStringRecord(b) && b.type === 'text' && typeof b.text === 'string') text += b.text
  return text
}

export function extractUserMessageText(entry: { model?: unknown }): string {
  if (!Array.isArray(entry.model)) return ''
  let text = ''
  for (const m of entry.model) if (isStringRecord(m) && m.role === 'user') text += contentTextOf(m.content)
  return text
}

export function editableInputTarget(entry: ConversationEntry): EditRequestTarget | undefined {
  const entryId = entry.id
  if (!isSafePositiveInt(entryId)) return undefined
  const truncated = isStringRecord(entry.data) && entry.data.truncated === true ? { truncated: true as const } : {}
  if (entry.kind === 'helmx.input') {
    const data = parseHelmxInputData(entry.data)
    if (!data || data.origin !== 'human') return undefined
    if (data.text.trim() === '' && !data.attachments?.length && !data.references?.length && !truncated.truncated) return undefined
    return {
      text: data.text, entryId, ...truncated,
      ...(data.attachments?.length ? { attachments: data.attachments } : {}),
      ...(data.references?.length ? { references: data.references } : {}),
    }
  }
  if (entry.kind !== 'pi.user') return undefined
  const text = extractUserMessageText(entry)
  return text.trim() !== '' ? { text, entryId, ...truncated } : undefined
}

export function lastEditableHumanInput(
  entries: ReadonlyArray<ConversationEntry>,
  options?: { readonly afterEntryId?: number },
): EditRequestTarget | undefined {
  const active = filterRewoundEntries(entries)
  const afterId = options?.afterEntryId !== undefined && isSafePositiveInt(options.afterEntryId) ? options.afterEntryId : undefined
  for (let i = active.length - 1; i >= 0; i--) {
    const entry = active[i]!
    if (entry.kind === 'pi.reset' || entry.kind === 'pi.compaction') return undefined
    const numericId = entry.id
    if (afterId !== undefined && isSafePositiveInt(numericId) && numericId <= afterId) return undefined
    const target = editableInputTarget(entry)
    if (target !== undefined) return target
  }
  return undefined
}

export function sortByPriorityDescStable<T extends { spec: { priority?: number } }>(items: ReadonlyArray<T>): T[] {
  return [...items].sort((a, b) => (b.spec.priority ?? 0) - (a.spec.priority ?? 0))
}

function matchSortedTimelineRenderer(entry: TimelineRendererProps['entry'], sorted: ReadonlyArray<QualifiedRenderer> | undefined): QualifiedRenderer | undefined {
  if (!sorted?.length) return undefined
  const data = isStringRecord(entry.data) ? entry.data : undefined
  const meta = data && isStringRecord(data.meta) ? data.meta : undefined
  const metaR = typeof meta?.renderer === 'string' ? meta.renderer : undefined
  const ownR = typeof data?.renderer === 'string' ? data.renderer : undefined
  return sorted.find((r) => {
    const kinds = r.spec.kinds
    if (kinds !== undefined && (!Array.isArray(kinds) || !kinds.includes(entry.kind))) return false
    const want = r.spec.matchMeta?.renderer
    return want === undefined || metaR === want || ownR === want
  })
}

export const matchTimelineRenderer = (entry: ConversationEntry, renderers: ReadonlyArray<QualifiedRenderer> | undefined): QualifiedRenderer | undefined =>
  renderers?.length ? matchSortedTimelineRenderer(entry, sortByPriorityDescStable(renderers)) : undefined

const MCP_TOOL_PREFIX = 'mcp__helmx__'
const ACTION_TOOLS = new Set(['run_action', MCP_META_TOOL_NAME, MCP_TOOL_PREFIX + MCP_META_TOOL_NAME])
type ToolViewLookup = (toolName: string, input: unknown) => QualifiedToolView | undefined

function buildToolViewIndex(toolViews: ReadonlyArray<QualifiedToolView> | undefined): ToolViewLookup | undefined {
  if (!toolViews?.length) return undefined
  // Both indexes use the same rank so ties across name and action matches respect declaration order.
  const sorted = sortByPriorityDescStable(toolViews)
  const byName = new Map<string, number>()
  const byAction = new Map<string, number>()
  for (const [rank, { pluginId, spec }] of sorted.entries()) {
    if (!Array.isArray(spec.toolNames)) continue
    for (const name of spec.toolNames) {
      if (!byName.has(name)) byName.set(name, rank)
      if (spec.actionId && !byName.has(MCP_TOOL_PREFIX + name)) byName.set(MCP_TOOL_PREFIX + name, rank)
    }
    if (spec.actionId) {
      const qualified = `${pluginId}.${spec.actionId}`
      if (!byAction.has(qualified)) byAction.set(qualified, rank)
    }
  }
  return (toolName, input) => {
    let rank = byName.get(toolName)
    if (ACTION_TOOLS.has(toolName) && isPlainRecord(input) && input.describe !== true && input.discover !== true && typeof input.actionId === 'string') {
      const actionRank = byAction.get(input.actionId)
      if (actionRank !== undefined && (rank === undefined || actionRank < rank)) rank = actionRank
    }
    return rank === undefined ? undefined : sorted[rank]
  }
}

export const findToolView = (toolName: string, toolViews: ReadonlyArray<QualifiedToolView> | undefined, input?: unknown): QualifiedToolView | undefined =>
  buildToolViewIndex(toolViews)?.(toolName, input)

export function toolSummaryText(toolName: string, input: unknown): string {
  let raw = ''
  if (toolName === 'ask_user' && isStringRecord(input)) {
    raw = Array.isArray(input.questions) && isStringRecord(input.questions[0]) ? nonEmptyString(input.questions[0].question)?.trim() ?? '' : ''
  }
  if (raw === '' && typeof input === 'string') raw = input
  else if (raw === '' && isStringRecord(input)) {
    for (const key of PREFERRED_TOOL_FIELDS) {
      if (isSensitiveToolInputKey(key)) continue
      const v = input[key]
      if (typeof v === 'string' && v !== '') { raw = v; break }
    }
    if (raw === '') {
      raw = Object.entries(input)
        .filter(([k]) => !isSensitiveToolInputKey(k))
        .slice(0, 3)
        .map(([k, v]) => {
          const s = typeof v === 'string' ? v : JSON.stringify(v) ?? ''
          return `${k}=${s.length > 24 ? `${s.slice(0, 24)}…` : s}`
        })
        .join(' ')
    }
  }
  return raw.split('\n')[0]?.trim() ?? ''
}

export const detectArtifactRef = (text: string | undefined): string | undefined =>
  typeof text === 'string' && text !== '' ? (SPILL_ID_RE.exec(text)?.[1] ?? ART_REF_RE.exec(text)?.[0]) : undefined

const normalizeThinkingLevel = (v: unknown): string | undefined => {
  const s = nonEmptyString(v)?.trim()
  return s && s.toLowerCase() !== 'off' ? s : undefined
}

export function parseAssistantModelIdentity(entry: ConversationEntry): AssistantModelIdentity | undefined {
  if (entry.kind !== 'pi.assistant' || !Array.isArray(entry.model) || entry.model.length === 0) return undefined
  const msg = entry.model[0]
  if (!isStringRecord(msg) || msg.role !== 'assistant') return undefined
  const provider = nonEmptyString(msg.provider)
  const model = nonEmptyString(msg.model)
  if (!provider || !model) return undefined
  const thinkingLevel = normalizeThinkingLevel(msg.thinkingLevel) ?? normalizeThinkingLevel(msg.providerThinkingLevel)
  return { provider, model, ...(thinkingLevel ? { thinkingLevel } : {}) }
}

export function parseLiveModelIdentity(live: ConversationLive | undefined): AssistantModelIdentity | undefined {
  const raw = live?.generation?.model
  if (!isStringRecord(raw)) return undefined
  const provider = nonEmptyString(raw.provider)?.trim()
  const model = nonEmptyString(raw.model)?.trim()
  if (!provider || !model) return undefined
  const thinkingLevel = normalizeThinkingLevel(raw.thinkingLevel)
  return { provider, model, ...(thinkingLevel ? { thinkingLevel } : {}) }
}

const assistantModelRef = ({ provider, model }: AssistantModelIdentity): string => `${provider}/${model}`

export function assistantModelShortLabel(identity: AssistantModelIdentity, display: ModelDisplayResolver = formatModelDisplay): string {
  return display(assistantModelRef(identity)).label ?? formatModelShortName(identity.model)
}

export function assistantModelBoundaryLabel(next: AssistantModelIdentity, prev?: AssistantModelIdentity, display: ModelDisplayResolver = formatModelDisplay): string {
  const nextShort = assistantModelShortLabel(next, display)
  if (!prev) return nextShort
  const sameShort = assistantModelShortLabel(prev, display) === nextShort
  const { label, title } = display(assistantModelRef(next))
  if (label) return sameShort ? title : label
  if (sameShort && next.model === nextShort) return title
  if (prev.provider !== next.provider && (sameShort || next.model.includes('/'))) return title
  return sameShort ? next.model : nextShort
}

export function assistantModelFullLabel(identity: AssistantModelIdentity, t: WebMessageTranslator, display: ModelDisplayResolver = formatModelDisplay): string {
  const base = display(assistantModelRef(identity)).title
  return identity.thinkingLevel ? t('conv.model.thinkingSuffix', { base, level: identity.thinkingLevel }) : base
}

export function buildAssistantModelBoundaries(items: ReadonlyArray<TimelineItem>, display?: ModelDisplayResolver): Map<string, AssistantModelBoundaryInfo> {
  const out = new Map<string, AssistantModelBoundaryInfo>()
  let prev: AssistantTurn | undefined
  for (const item of items) {
    if (item.kind === 'divider') { prev = undefined; continue }
    if (item.kind !== 'assistant') continue
    if (prev?.model && item.model && !sameAssistantModelIdentity(prev.model, item.model)) {
      out.set(item.key, { model: item.model, label: assistantModelBoundaryLabel(item.model, prev.model, display) })
    }
    prev = item
  }
  return out
}

export function* turnTools(segments: readonly AssistantSegment[]) {
  for (const segment of segments) {
    if (segment.kind === 'tool') yield segment.tool
    else if (segment.kind === 'step-group') {
      for (const step of segment.steps) if (step.kind === 'tool') yield step.tool
    }
  }
}

export function collectToolCallsByName(items: ReadonlyArray<TimelineItem>): Map<string, TimelineToolCallSummary[]> {
  const byName = new Map<string, TimelineToolCallSummary[]>()
  let index = 0
  const push = (tool: ToolTrace) => {
    if (!tool.callId || !tool.toolName) return
    const summary: TimelineToolCallSummary = {
      callId: tool.callId,
      toolName: tool.toolName,
      index: index++,
      status: mapToolViewStatus(tool.status),
      ...(tool.input !== undefined ? { input: tool.input } : {}),
      ...(tool.presentationMeta !== undefined ? { presentationMeta: tool.presentationMeta } : {}),
    }
    const list = byName.get(tool.toolName)
    if (list) list.push(summary)
    else byName.set(tool.toolName, [summary])
  }
  for (const item of items) {
    if (item.kind !== 'assistant') continue
    for (const tool of turnTools(item.segments)) push(tool)
  }
  return byName
}

export function lastHumanTextOf(items: ReadonlyArray<TimelineItem>): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.kind === 'human' && item.text.trim() !== '') return item.text
  }
  return undefined
}

export function queuedAgentTextCollapse(text: string): QueuedAgentTextCollapse {
  const lines = text.split('\n')
  if (text.length <= 600 && lines.length <= 8) return { collapsed: false, preview: text }
  const preview = lines.slice(0, 6).join('\n').slice(0, 240)
  return { collapsed: true, preview: preview.length < text.length ? `${preview}…` : preview }
}

export function isAssistantTurnBusy(turn: AssistantTurn, conversation: { id: number; status?: string }, options?: AssistantTurnBusyOptions): boolean {
  if (turn.live || (options?.isLatestTurn && (conversation.status === 'working' || conversation.status === 'blocked'))) return true
  const isRunning = (tool: ToolTrace) =>
    tool.status === 'running' || tool.status === 'unknown' || (tool.callId !== undefined && options?.activeToolCallIds?.has(tool.callId) === true)
  return turn.segments.some(
    (seg) => (seg.kind === 'tool' && isRunning(seg.tool)) || (seg.kind === 'step-group' && (seg.active || seg.steps.some((s) => s.kind === 'tool' && isRunning(s.tool)))),
  )
}

export const toolStatusIcon = (tool: ToolTrace): string =>
  tool.status === 'running' ? 'loader' : tool.isError ? 'x' : tool.status === 'done' ? 'check' : 'circle'

export function buildToolViewProps(tool: ToolTrace, conversationId: number): ToolViewProps {
  return {
    callId: tool.callId ?? '',
    toolName: tool.toolName,
    status: mapToolViewStatus(tool.status),
    ...(tool.resultText !== undefined ? { result: tool.resultText } : {}),
    isError: tool.isError,
    ...pickDefinedFields(tool, 'input', 'resultTruncation', 'presentationMeta', 'startedAt', 'durationMs', 'artifactRef', 'inputEntryId'),
    conversationId,
  }
}

export const buildActiveEntryIndex = (entries: ReadonlyArray<ConversationEntry>): Map<number, ConversationEntry> =>
  new Map(filterRewoundEntries(entries).map((e) => [e.id, e]))

export function resolveAssistantAnchorEntry(entryIds: ReadonlyArray<number>, entriesById: ReadonlyMap<number, ConversationEntry>): ConversationEntry | undefined {
  let lastAssistant: ConversationEntry | undefined
  let lastTextEntry: ConversationEntry | undefined
  for (const id of entryIds) {
    const entry = entriesById.get(id)
    if (entry?.kind !== 'pi.assistant') continue
    lastAssistant = entry
    if (
      Array.isArray(entry.model) &&
      entry.model.some((m) => isStringRecord(m) && m.role === 'assistant' && Array.isArray(m.content) && m.content.some((b) => isStringRecord(b) && b.type === 'text' && typeof b.text === 'string' && b.text !== ''))
    ) lastTextEntry = entry
  }
  return lastTextEntry ?? lastAssistant
}

export function unionDurationMs(intervals: ReadonlyArray<readonly [number, number]>): number | undefined {
  const valid = intervals.filter(([s, e]) => typeof s === 'number' && typeof e === 'number' && Number.isFinite(s) && Number.isFinite(e) && e > s)
  if (valid.length === 0) return undefined
  valid.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let total = 0
  let [curS, curE] = valid[0]!
  for (let i = 1; i < valid.length; i++) {
    const [ns, ne] = valid[i]!
    if (ns <= curE) curE = Math.max(curE, ne)
    else { total += curE - curS; curS = ns; curE = ne }
  }
  total += curE - curS
  return total > 0 ? total : undefined
}

// ============================================================================
// Step-Group Folding
// ============================================================================
type RawSegment = (
  | Extract<AssistantSegment, { kind: 'text' | 'tool' | 'failure' }>
  | ({ kind: 'thinking' } & ThinkingTrace)
) & { failedAttempt?: true }

export function toolRowView(tool: ToolTrace): QualifiedToolView | undefined {
  const view = tool.toolView
  if (view?.spec.detailClient && !view.spec.client && !view.spec.replaceRow) return undefined
  return view
}

export function toolAnswerPlacement(tool: ToolTrace) {
  if (tool.status !== 'done' || tool.isError) return undefined
  const placement = toolRowView(tool)?.spec.placement
  return placement === 'answer' || placement === 'after-answer' ? placement : undefined
}

export function isFoldableStep(step: FoldableStep): boolean {
  if (step.kind === 'thinking') return true
  const view = toolRowView(step.tool)
  return step.tool.toolName !== 'ask_user' && (view === undefined || view.spec.foldable === true)
}

function foldTurnSegments(raw: ReadonlyArray<RawSegment>, live = false): AssistantSegment[] {
  const out: AssistantSegment[] = []
  let textIndex = 0
  // Live and committed blocks have different storage IDs but retain their position within the turn.
  let thinkingIndex = 0
  let buffer: FoldableStep[] = []
  const flush = (trailing = false) => {
    if (!buffer.length) return
    const running = live && buffer.some(step => step.kind === 'tool' && step.tool.status === 'running')
    const active = live && (trailing || running)
    // Only flat thinking after the last tool can be active. Scan once even on long reasoning streams.
    let flatActive = trailing && live && !running
    for (let i = buffer.length - 1; i >= 0; i--) {
      const step = buffer[i]!
      if (step.kind === 'tool') flatActive = false
      else step.thinking.active = step.thinking.live === 'generation' ? live : step.thinking.live === 'flat' && flatActive
    }
    out.push({ kind: 'step-group', key: `group:${out.length}`, stepCount: buffer.length, steps: buffer, active })
    buffer = []
  }
  for (const seg of raw) {
    if (seg.kind === 'thinking') {
      const thinking: ThinkingTrace = { key: `think:${thinkingIndex++}`, text: seg.text ?? '' }
      if (seg.live) thinking.live = seg.live
      if (seg.responseDurationMs !== undefined) thinking.responseDurationMs = seg.responseDurationMs
      buffer.push({ kind: 'thinking', thinking })
    } else if (seg.kind === 'tool') {
      const tool = live && seg.tool.status === 'unknown' ? { ...seg.tool, status: 'running' as const } : seg.tool
      const step = { kind: 'tool', tool } as const
      if (isFoldableStep(step)) buffer.push(step)
      else {
        flush()
        out.push({ kind: 'tool', key: tool.key, tool })
      }
    } else if (seg.kind === 'failure') {
      flush()
      out.push({ kind: 'failure', key: seg.key, attempts: seg.attempts })
    } else if (seg.text) {
      flush()
      const last = out.at(-1)
      if (last?.kind === 'text' && last.interim === seg.interim) last.text += seg.text
      else out.push({ kind: 'text', key: `text:${textIndex++}`, text: seg.text, ...(seg.interim ? { interim: true } : {}) })
    }
  }
  flush(true)
  return out
}

// ============================================================================
// Timeline Normalization (Prefix / Tail / Steered Anchors)
// ============================================================================
interface FailedAttemptTiming { readonly durationMs?: number }
type SteeredTimelineItem = HumanInputItem | PluginCardItem
type TurnRawItem = RawSegment | { readonly kind: 'steered-input'; readonly key: string; readonly item: SteeredTimelineItem }
interface ResolvedSteeredAnchor { readonly afterContentIndex: number; readonly item: SteeredTimelineItem; readonly placementTs?: number }
interface TurnAcc {
  entryIds: number[]
  segments: TurnRawItem[]
  toolsByCallId: Map<string, ToolTrace[]>
  // Unknown entries suppress the label but keep the first model as the split boundary.
  model?: { reference?: AssistantModelIdentity; display?: AssistantModelIdentity }
  hasNonFailedAssistant?: boolean
  startedAt?: number
  settledAt?: number
  modelDurationMs?: number
  timing: ToolTiming
  pendingFailedAttempt?: FailedAttemptTiming
  retryDurationMs?: number
  settledResponseIds: Set<string>
  settledTaskIds: Set<number>
}

const newTurn = (): TurnAcc => ({
  entryIds: [],
  segments: [],
  toolsByCallId: new Map(),
  timing: new ToolTiming(),
  settledResponseIds: new Set(),
  settledTaskIds: new Set(),
})

const entryCreatedAtByItem = new WeakMap<TimelineItem, number>()

const recordItemCreatedAt = (item: TimelineItem, entry: ConversationEntry) => {
  const ts = readPositiveTs(entry.createdAt)
  if (ts !== undefined) entryCreatedAtByItem.set(item, ts)
}

function resolveSteeredAnchors(steered: ReadonlyArray<ExternalTurnSteeredInput> | undefined, available: Map<number, SteeredTimelineItem> | undefined): ResolvedSteeredAnchor[] {
  if (!steered?.length || !available?.size) return []
  const out: ResolvedSteeredAnchor[] = []
  for (const raw of steered) {
    const entryId = raw?.entryId
    const idx = raw?.afterContentIndex
    if (!entryId || typeof idx !== 'number' || !Number.isSafeInteger(idx) || idx < 0) continue
    const item = available.get(entryId)
    if (!item) continue
    available.delete(entryId)
    const placementTs = entryCreatedAtByItem.get(item)
    out.push({ afterContentIndex: idx, item, placementTs })
  }
  if (out.length > 1) out.sort((a, b) => a.afterContentIndex - b.afterContentIndex)
  return out
}

function advanceTurnSettledAt(acc: TurnAcc, ts: number | undefined): void {
  const v = readPositiveTs(ts)
  if (v !== undefined) acc.settledAt = acc.settledAt !== undefined ? Math.max(acc.settledAt, v) : v
}

function supersedeFailed(acc: TurnAcc): void {
  const p = acc.pendingFailedAttempt
  if (!p) return
  if (p.durationMs && p.durationMs > 0) acc.retryDurationMs = (acc.retryDurationMs ?? 0) + p.durationMs
  acc.pendingFailedAttempt = undefined
}

function appendTurnTool(
  acc: TurnAcc, key: string, toolName: string, lookupToolView: ToolViewLookup | undefined,
  opts: Pick<ToolTrace, 'callId' | 'input' | 'inputEntryId' | 'inputTruncated' | 'startedAt'> & Partial<Pick<ToolTrace, 'status' | 'isError'>>,
): ToolTrace {
  const { callId, input, startedAt, status = 'unknown', isError = status === 'error' } = opts
  const bucket = callId ? acc.toolsByCallId.get(callId) : undefined
  if (bucket?.length) key = `repeated-tool:${bucket.length}:${callId}`
  const tool: ToolTrace = { key, toolName, status, isError }
  if (callId !== undefined) tool.callId = callId
  if (input !== undefined) tool.input = input
  if (opts.inputEntryId !== undefined) tool.inputEntryId = opts.inputEntryId
  if (opts.inputTruncated) tool.inputTruncated = true
  if (startedAt !== undefined) tool.startedAt = startedAt
  const view = lookupToolView?.(toolName, input)
  if (view) tool.toolView = view
  acc.segments.push({ kind: 'tool', key, tool })
  if (callId) {
    if (bucket) bucket.push(tool)
    else acc.toolsByCallId.set(callId, [tool])
  }
  return tool
}

/** A single missing time anchor makes the whole union unreliable. Keep cumulative time separately. */
export class ToolTiming {
  total?: number
  private intervals: Array<readonly [number, number]> | undefined = []

  record(duration?: number, end?: number, start?: number) {
    if (duration === undefined || !Number.isFinite(duration) || duration < 0) return
    this.total = (this.total ?? 0) + duration
    if (!duration || !this.intervals) return
    if (end !== undefined && Number.isFinite(end) && end > 0) this.intervals.push([end - duration, end])
    else if (start !== undefined) this.intervals.push([start, start + duration])
    else this.intervals = undefined
  }

  get wall() { return this.intervals && unionDurationMs(this.intervals) }
}

function flushTurn(acc: TurnAcc | null, items: TimelineItem[], live: boolean, fallbackPrevKey = 'root'): void {
  if (!acc) return
  const hasSplits = acc.segments.some((s) => s.kind === 'steered-input')
  const remFailed = !live ? acc.pendingFailedAttempt : undefined
  const interrupted = remFailed !== undefined && acc.segments.some((s) => s.kind !== 'steered-input' && s.failedAttempt === true)
  const effModelMs = remFailed?.durationMs !== undefined ? (acc.modelDurationMs ?? 0) + remFailed.durationMs : acc.modelDurationMs
  const toolWallMs = acc.timing.wall
  const effToolMs = toolWallMs ?? acc.timing.total
  const spanMs = acc.startedAt !== undefined && acc.settledAt !== undefined && acc.settledAt > acc.startedAt ? acc.settledAt - acc.startedAt : undefined
  const fallbackMs = effModelMs !== undefined || acc.retryDurationMs !== undefined || effToolMs !== undefined ? (effModelMs ?? 0) + (acc.retryDurationMs ?? 0) + (effToolMs ?? 0) : undefined
  const durationMs = spanMs ?? fallbackMs
  const turnModel = acc.model?.display
  const turnKey = `turn:${items.at(-1)?.key ?? fallbackPrevKey}`

  // A trailing steer can leave an empty final chunk. Only the last non-empty one owns timing and failures.
  let last: AssistantTurn | undefined
  const emit = (raw: RawSegment[], chunkLive: boolean) => {
    const segments = foldTurnSegments(raw, chunkLive)
    if (!segments.length) return
    last = {
      kind: 'assistant', key: `turn:${items.at(-1)?.key ?? fallbackPrevKey}`,
      ...(hasSplits ? { turnKey, isFinalChunk: false } : {}),
      entryIds: [...acc.entryIds], segments, live: chunkLive,
      ...(turnModel ? { model: turnModel } : {}),
    }
    items.push(last)
  }
  if (hasSplits) {
    let chunk: RawSegment[] = []
    for (const segment of acc.segments) {
      if (segment.kind === 'steered-input') {
        emit(chunk, false)
        items.push(segment.item)
        chunk = []
      } else chunk.push(segment)
    }
    emit(chunk, live)
  } else emit(acc.segments as RawSegment[], live)
  if (!last) return
  if (hasSplits) last.isFinalChunk = true
  if (remFailed) last.endedWithFailure = true
  if (interrupted) last.interrupted = true
  if (acc.startedAt !== undefined) last.startedAt = acc.startedAt
  if (acc.settledAt !== undefined) last.settledAt = acc.settledAt
  if (durationMs !== undefined) last.durationMs = durationMs
  if (effModelMs !== undefined) last.modelDurationMs = effModelMs
  if (acc.timing.total !== undefined) last.toolDurationMs = acc.timing.total
  if (toolWallMs !== undefined) last.toolWallDurationMs = toolWallMs
  if (acc.retryDurationMs && acc.retryDurationMs > 0) last.retryDurationMs = acc.retryDurationMs
}

function changesModel(turn: TurnAcc, next: AssistantModelIdentity | undefined): boolean {
  const first = turn.model?.reference
  return !!first && !!next && !sameAssistantModelIdentity(first, next)
}

function lockTurnModel(acc: TurnAcc, id: AssistantModelIdentity | undefined): void {
  if (!acc.model) acc.model = { reference: id, display: id }
  else if (!id) acc.model.display = undefined
  else if (acc.model.display?.thinkingLevel && id.thinkingLevel !== acc.model.display.thinkingLevel) {
    const { provider, model } = acc.model.display
    acc.model.display = { provider, model }
  }
}

function pruneFailedAttemptSegments(acc: TurnAcc): void {
  if (acc.pendingFailedAttempt) {
    supersedeFailed(acc)
    acc.segments = acc.segments.filter(s => s.kind === 'steered-input' || !s.failedAttempt)
  }
  if (!acc.hasNonFailedAssistant) acc.model = undefined
}

function appendExternalToolStep(acc: TurnAcc, step: ExternalTurnToolStep, lookupToolView: ToolViewLookup | undefined, recordTiming: boolean): void {
  if (typeof step.callId !== 'string' || !step.callId.trim() || typeof step.toolName !== 'string' || !step.toolName.trim() || acc.toolsByCallId.has(step.callId)) return
  const isError = step.isError === true || step.status === 'error'
  const status: ToolTraceStatus = step.status === 'running' ? 'running' : isError ? 'error' : 'done'
  const startedAt = readPositiveTs(step.startedAt)
  const endedAt = readPositiveTs(step.endedAt)
  const durationMs = readNonNegMs(step.durationMs) ?? (status !== 'running' && startedAt !== undefined && endedAt !== undefined && endedAt >= startedAt ? endedAt - startedAt : undefined)
  const resultText = typeof step.resultText === 'string' && step.resultText !== '' ? step.resultText : undefined
  const tool = appendTurnTool(acc, `tool:${step.callId}`, step.toolName, lookupToolView, {
    callId: step.callId, input: step.input, status, isError, startedAt,
  })
  if (resultText !== undefined) tool.resultText = resultText
  if (isPlainRecord(step.presentationMeta)) tool.presentationMeta = step.presentationMeta
  if (endedAt !== undefined) tool.endedAt = endedAt
  if (durationMs !== undefined) tool.durationMs = durationMs
  tool.artifactRef = detectArtifactRef(resultText)
  if (recordTiming) {
    acc.timing.record(durationMs, endedAt, startedAt)
    if (endedAt !== undefined) advanceTurnSettledAt(acc, endedAt)
    else if (startedAt !== undefined && durationMs !== undefined) advanceTurnSettledAt(acc, startedAt + durationMs)
  }
}

/** Schedule each external event once. Same-index tools straddle the whole steer group by start time. */
function scheduleTrace(
  acc: TurnAcc, contentLength: number, steps: readonly ExternalTurnToolStep[], steers: readonly ResolvedSteeredAnchor[],
  lookup: ToolViewLookup | undefined, settled: boolean,
) {
  const slots = new Map<number, { time: number; early: ExternalTurnToolStep[]; inputs: SteeredTimelineItem[]; late: ExternalTurnToolStep[] }>()
  const slot = (index: number) => {
    if (!slots.has(index)) slots.set(index, { time: Infinity, early: [], inputs: [], late: [] })
    return slots.get(index)!
  }
  for (const steer of steers) {
    const group = slot(steer.afterContentIndex)
    group.inputs.push(steer.item)
    group.time = Math.min(group.time, steer.placementTs ?? Infinity)
  }
  // Past the last content block only steers create boundaries. Unplaced tools keep their source order.
  const trailing = [...slots.keys()].filter(index => index >= contentLength)
  let hasTrailing = trailing.length > 0
  trailing.push(Infinity)
  for (const step of steps) {
    const at = Number.isFinite(step.afterContentIndex) ? step.afterContentIndex! : Infinity
    if (at >= contentLength) hasTrailing = true
    const index = Math.max(0, Math.ceil(at))
    if (index >= contentLength) {
      const boundary = trailing.find(i => i > at || (i === at && (!Number.isFinite(step.startedAt) || step.startedAt! < slot(i).time)))
      slot(boundary ?? Infinity).early.push(step)
    } else {
      const group = slot(index)
      const late = index === at && Number.isFinite(step.startedAt) && step.startedAt! >= group.time
      if (late) group.late.push(step)
      else group.early.push(step)
    }
  }
  const emit = (index: number) => {
    const group = slots.get(index)
    if (!group) return
    for (const step of group.early) appendExternalToolStep(acc, step, lookup, settled)
    for (const item of group.inputs) acc.segments.push({ kind: 'steered-input', key: item.key, item })
    for (const step of group.late) appendExternalToolStep(acc, step, lookup, settled)
  }
  return { emit, finish: () => trailing.forEach(emit), hasTrailing }
}

function matchSettledExternalTrace(
  traces: ReadonlyArray<ExternalTurnTrace> | undefined,
  used: Set<ExternalTurnTrace> | undefined,
  entry: ConversationEntry,
  msg: Record<string, unknown>,
  timestamp: number | undefined,
): ExternalTurnTrace | undefined {
  if (!traces?.length) return undefined
  const responseId = nonEmptyString(msg.responseId)?.trim()
  const taskId = Number.isFinite(entry.taskId) ? entry.taskId : undefined
  let attempt: ExternalTurnTrace | undefined, nearest: ExternalTurnTrace | undefined
  let bestDelta = Infinity
  for (const trace of traces) {
    if (used?.has(trace)) continue
    if (responseId && responseId === trace.turnId) return trace
    if (taskId !== undefined && trace.taskId !== undefined) {
      if (taskId === trace.taskId && (!attempt || (trace.attempt ?? 0) >= (attempt.attempt ?? 0))) attempt = trace
      continue
    }
    const time = readPositiveTs(trace.assistantTimestamp)
    if (timestamp === undefined || time === undefined || attempt) continue
    const delta = Math.abs(time - timestamp)
    if (delta <= EXTERNAL_TRACE_TIMESTAMP_TOLERANCE_MS && delta < bestDelta) {
      nearest = trace
      bestDelta = delta
    }
  }
  return attempt ?? nearest
}

function appendFailureAttempt(acc: TurnAcc, attempt: TurnFailureAttempt): void {
  const at = acc.segments.findLastIndex((seg) => seg.kind === 'steered-input' || seg.failedAttempt !== true)
  const prev = acc.segments[at]
  const last = prev?.kind === 'failure' ? prev.attempts.at(-1) : undefined
  if (prev?.kind === 'failure' && last && last.message?.replace(/\s+/g, ' ') === attempt.message?.replace(/\s+/g, ' ')) {
    acc.segments.splice(at, 1)
    prev.attempts.push(attempt)
    acc.segments.push(prev)
  } else {
    acc.segments.push({ kind: 'failure', key: attempt.key, attempts: [attempt] })
  }
}

function appendTurnFailureEntry(acc: TurnAcc, entry: ConversationEntry): void {
  if (!isStringRecord(entry.data)) return
  const reason = nonEmptyString(entry.data.reason)
  const taskId = entry.data.taskId
  if (!reason || typeof taskId !== 'number' || !isSafePositiveInt(taskId)) return
  acc.entryIds.push(entry.id)
  pruneFailedAttemptSegments(acc)
  const detail = nonEmptyString(entry.data.detail)
  const message = detail ? `${reason}: ${detail}` : reason
  const time = readPositiveTs(entry.data.createdAt) ?? readPositiveTs(entry.createdAt)
  advanceTurnSettledAt(acc, time)
  acc.pendingFailedAttempt = {}
  appendFailureAttempt(acc, { key: `failure:${entry.id}`, taskId, message, ...(time !== undefined ? { time } : {}) })
}

function appendAssistantEntry(
  acc: TurnAcc,
  entry: ConversationEntry,
  lookupToolView: ToolViewLookup | undefined,
  modelIdentity: AssistantModelIdentity | undefined,
  settledExternalTraces?: ReadonlyArray<ExternalTurnTrace>,
  usedExternalTraces?: Set<ExternalTurnTrace>,
  deferredSteeredItems?: Map<number, SteeredTimelineItem>,
): void {
  acc.entryIds.push(entry.id)
  const model = entry.model
  if (!Array.isArray(model)) {
    acc.hasNonFailedAssistant = true
    lockTurnModel(acc, modelIdentity)
    const createdAt = readPositiveTs(entry.createdAt)
    if (createdAt !== undefined) { acc.startedAt = acc.startedAt !== undefined ? Math.min(acc.startedAt, createdAt) : createdAt; advanceTurnSettledAt(acc, createdAt) }
    return
  }
  let sawMsg = false, hasNonFailed = false
  for (const m of model) { if (!isStringRecord(m)) continue; sawMsg = true; if (!isFailedMsg(m)) { hasNonFailed = true; break } }
  if (!sawMsg || hasNonFailed) acc.hasNonFailedAssistant = true
  lockTurnModel(acc, modelIdentity)

  for (let mi = 0; mi < model.length; mi++) {
    const msg = model[mi]
    if (!isStringRecord(msg)) continue
    const failed = isFailedMsg(msg)
    if (!failed) { pruneFailedAttemptSegments(acc); acc.hasNonFailedAssistant = true }
    const ts = readPositiveTs(msg.timestamp) ?? readPositiveTs(entry.createdAt)
    const durationMs = readNonNegMs(msg.durationMs)
    if (ts !== undefined) { acc.startedAt = acc.startedAt !== undefined ? Math.min(acc.startedAt, ts) : ts; advanceTurnSettledAt(acc, ts + (durationMs ?? 0)) }
    if (failed) {
      supersedeFailed(acc)
      acc.pendingFailedAttempt = durationMs !== undefined ? { durationMs } : {}
    } else if (durationMs !== undefined) acc.modelDurationMs = (acc.modelDurationMs ?? 0) + durationMs

    let externalSteps: ReadonlyArray<ExternalTurnToolStep> | undefined
    let resolvedSteers: ResolvedSteeredAnchor[] = []
    if (!failed) {
      const respId = nonEmptyString(msg.responseId)?.trim()
      if (respId) acc.settledResponseIds.add(respId)
      if (typeof entry.taskId === 'number' && Number.isFinite(entry.taskId)) acc.settledTaskIds.add(entry.taskId)
      const matched = matchSettledExternalTrace(settledExternalTraces, usedExternalTraces, entry, msg, ts)
      if (matched) {
        usedExternalTraces?.add(matched)
        acc.settledResponseIds.add(matched.turnId)
        if (matched.toolSteps.length > 0) externalSteps = matched.toolSteps
        resolvedSteers = resolveSteeredAnchors(matched.steeredInputs, deferredSteeredItems)
      }
    }

    const content = Array.isArray(msg.content) ? msg.content : undefined
    const emitter = externalSteps || resolvedSteers.length
      ? scheduleTrace(acc, content?.length ?? 0, externalSteps ?? [], resolvedSteers, lookupToolView, true) : undefined
    if (content) {
      // A tool-use message can carry progress text on either side of the call.
      const lastBlock = content.at(-1)
      const interim = msg.stopReason === 'toolUse' || (isStringRecord(lastBlock) && (lastBlock.type === 'toolCall' || lastBlock.type === 'tool_use'))
      let firstThinking: ThinkingTrace | undefined
      let hasTool = false, hasText = false
      for (let bi = 0; bi < content.length; bi++) {
        emitter?.emit(bi)
        const b = content[bi]
        if (!isStringRecord(b)) continue
        const key = `${entry.id}:${mi}:${bi}`
        if (b.type === 'thinking') {
          const thinking = typeof b.thinking === 'string' ? b.thinking : ''
          if (!thinking.trim()) continue
          const segment: RawSegment = { kind: 'thinking', key: `think:${key}`, text: thinking, ...(failed ? { failedAttempt: true } : {}) }
          firstThinking ??= segment
          acc.segments.push(segment)
        } else if (b.type === 'text') {
          if (typeof b.text !== 'string' || !b.text) continue
          hasText = true
          acc.segments.push({ kind: 'text', key: `text:${key}`, text: b.text, ...(interim ? { interim: true } : {}), ...(failed ? { failedAttempt: true } : {}) })
        } else if (b.type === 'toolCall' || b.type === 'tool_use') {
          hasTool = true
          if (failed) continue
          const callId = typeof b.id === 'string' ? b.id : typeof b.callId === 'string' ? b.callId : undefined
          const toolKey = `tool:${callId ?? key}`
          appendTurnTool(acc, toolKey, typeof b.name === 'string' ? b.name : '(unknown tool)', lookupToolView, {
            callId,
            input: 'arguments' in b ? b.arguments : b.input,
            inputEntryId: entry.id,
            ...(isStringRecord(entry.data) && entry.data.truncated === true && isStringRecord(b.arguments) && b.arguments._truncated === true
              ? { inputTruncated: true } : {}),
            startedAt: ts !== undefined && durationMs !== undefined ? ts + durationMs : entry.createdAt,
          })
        }
      }
      // Attribute a process-only response once, even when thinking spans multiple blocks.
      if (firstThinking && hasTool && !hasText && durationMs) firstThinking.responseDurationMs = durationMs
    }
    emitter?.finish()
    if (msg.stopReason === 'error') {
      const message = nonEmptyString(msg.errorMessage)?.trim()
      appendFailureAttempt(acc, {
        key: `failure:${entry.id}:${mi}`,
        ...(entry.taskId !== undefined ? { taskId: entry.taskId } : {}),
        ...(message !== undefined ? { message } : {}),
        ...(modelIdentity !== undefined ? { model: modelIdentity } : {}),
        ...(ts !== undefined ? { time: ts } : {}), ...(durationMs !== undefined ? { durationMs } : {}),
      })
    }
  }
}

function appendToolResultEntry(acc: TurnAcc, entry: ConversationEntry, lookupToolView: ToolViewLookup | undefined): void {
  acc.entryIds.push(entry.id)
  advanceTurnSettledAt(acc, entry.createdAt)
  if (!Array.isArray(entry.model)) return
  for (let mi = 0; mi < entry.model.length; mi++) {
    const m = entry.model[mi]
    if (!isStringRecord(m) || (m.role !== 'toolResult' && m.role !== 'tool')) continue
    const callId = typeof m.toolCallId === 'string' ? m.toolCallId : undefined
    const resultText = contentTextOf(m.content)
    const isError = m.isError === true
    const endedAt = readPositiveTs(m.timestamp) ?? readPositiveTs(entry.createdAt)
    const durationMs = readNonNegMs(m.durationMs)
    const truncation = readResultTruncation(m)
    acc.timing.record(durationMs, endedAt)
    const paired = callId ? acc.toolsByCallId.get(callId)?.findLast(trace =>
      trace.resultText === undefined && trace.status !== 'running') : undefined
    const trace = paired ?? appendTurnTool(
      acc, `tool:${callId ?? `${entry.id}:${mi}`}`, typeof m.toolName === 'string' ? m.toolName : '(unknown tool)',
      lookupToolView, { callId },
    )
    trace.status = isError ? 'error' : 'done'
    trace.isError = isError
    if (resultText !== '') trace.resultText = resultText
    if (isPlainRecord(m.details)) trace.presentationMeta = m.details
    if (endedAt !== undefined) {
      trace.endedAt = endedAt
      advanceTurnSettledAt(acc, endedAt)
    }
    if (durationMs !== undefined) {
      trace.durationMs = durationMs
      if (trace.startedAt !== undefined) advanceTurnSettledAt(acc, trace.startedAt + durationMs)
    }
    trace.artifactRef = detectArtifactRef(trace.resultText)
    if (truncation) {
      trace.resultTruncation = truncation
      trace.resultEntryId = entry.id
    }
  }
}

function isLiveExternalTraceApplicable(acc: TurnAcc, live: ConversationLive | undefined, ext: ExternalTurnTrace | null | undefined): ext is ExternalTurnTrace {
  if (!ext) return false
  const genTaskId = live?.generation?.taskId
  if (genTaskId !== undefined && ext.taskId !== undefined && genTaskId !== ext.taskId) return false
  if (acc.settledResponseIds.has(ext.turnId)) return false
  return !(ext.taskId !== undefined && acc.settledTaskIds.has(ext.taskId))
}

function mergeLiveIntoTurn(
  acc: TurnAcc,
  live: ConversationLive | undefined,
  lookupToolView: ToolViewLookup | undefined,
  externalLive: ExternalTurnTrace | undefined,
  resolvedSteers: ResolvedSteeredAnchor[],
): void {
  const persisted = { text: new Set<string>(), thinking: new Set<string>() }
  const last: { text?: string; thinking?: string } = {}
  for (const segment of acc.segments) {
    if (segment.kind !== 'text' && segment.kind !== 'thinking') continue
    persisted[segment.kind].add(segment.text)
    last[segment.kind] = segment.text
  }
  const genContent = live?.generation?.message?.content
  const interim = genContent?.some((part) => part?.type === 'toolCall')
  const externalSteps = Array.isArray(externalLive?.toolSteps) ? externalLive.toolSteps : []
  const emitter = externalSteps.length || resolvedSteers.length
    ? scheduleTrace(acc, genContent?.length ?? 0, externalSteps, resolvedSteers, lookupToolView, false) : undefined

  if (!genContent?.some((b) => b?.type === 'thinking' && b.thinking.trim() !== '') && typeof live?.thinking === 'string' && live.thinking.trim() !== '' && !last.thinking?.startsWith(live.thinking)) {
    acc.segments.push({ kind: 'thinking', key: 'think:live', text: live.thinking, live: 'flat' })
  }

  let sawGenText = false
  if (genContent) {
    for (let bi = 0; bi < genContent.length; bi++) {
      emitter?.emit(bi)
      const b = genContent[bi]
      if (b?.type === 'thinking') {
        if (!b.thinking.trim() || persisted.thinking.has(b.thinking)) continue
        acc.segments.push({ kind: 'thinking', key: `think:live:${bi}`, text: b.thinking, ...(bi === genContent.length - 1 && !emitter?.hasTrailing ? { live: 'generation' as const } : {}) })
      } else if (b?.type === 'text') {
        if (!b.text.trim()) continue
        sawGenText = true
        if (!persisted.text.has(b.text)) acc.segments.push({ kind: 'text', key: `text:live:${bi}`, text: b.text, ...(interim ? { interim: true } : {}) })
      }
    }
  }
  emitter?.finish()

  // A nested slot may share a call ID with a top-level call. Each frame slot owns a separate row.
  const matched = new Set<ToolTrace>()
  for (const lt of live?.tools ?? []) {
    if (typeof lt?.callId !== 'string' || typeof lt.toolName !== 'string') continue
    const liveResultText = lt.result !== undefined ? (typeof lt.result === 'string' ? lt.result : contentTextOf(lt.result)) : ''
    const observedStart = readPositiveTs(lt.startedAt)
    const quietSince = readPositiveTs(lt.lastOutputAt) ?? (liveResultText ? undefined : observedStart)
    const calls = acc.toolsByCallId.get(lt.callId)
    // A terminal update without its own input completes the preceding live call.
    const terminal = lt.status !== 'running' && lt.input === undefined
    const existing = calls?.findLast(tool => tool.toolName === lt.toolName && (!matched.has(tool) || terminal))
    if (existing) {
      matched.add(existing)
      const awaitingResult = existing.status !== 'done' && existing.status !== 'error'
      if (awaitingResult) {
        existing.status = lt.status
        existing.startedAt = observedStart ?? existing.startedAt
        if (quietSince !== undefined) existing.quietSince = quietSince
      }
      if (lt.status === 'error') { existing.status = 'error'; existing.isError = true }
      if (existing.input === undefined && lt.input !== undefined) {
        existing.input = lt.input
        const view = lookupToolView?.(existing.toolName, lt.input)
        if (view) existing.toolView = view
      }
      if ((awaitingResult || existing.resultText === undefined) && liveResultText !== '') {
        existing.resultText = liveResultText
        existing.artifactRef = detectArtifactRef(liveResultText)
      }
      continue
    }
    const tool = appendTurnTool(acc, `tool:${lt.callId}`, lt.toolName, lookupToolView, {
      callId: lt.callId, input: lt.input, status: lt.status, startedAt: observedStart,
    })
    matched.add(tool)
    if (quietSince !== undefined) tool.quietSince = quietSince
    if (liveResultText) tool.resultText = liveResultText
    tool.artifactRef = detectArtifactRef(tool.resultText)
  }
  if (!sawGenText && typeof live?.text === 'string' && live.text.trim() !== '' && !last.text?.startsWith(live.text)) {
    acc.segments.push({ kind: 'text', key: 'text:live', text: live.text, ...(interim ? { interim: true } : {}) })
  }
}

const isLiftablePrefixSteered = (item: TimelineItem): item is SteeredTimelineItem & { entryId: number } =>
  (item.kind === 'human' || (item.kind === 'plugin-card' && (item.entries?.length ?? 0) <= 1)) && item.entryId !== undefined

function collectSettledSteeredEntryIds(entries: ReadonlyArray<ConversationEntry>, traces: ReadonlyArray<ExternalTurnTrace> | undefined): Set<number> | undefined {
  if (!traces?.some((t) => t.steeredInputs?.length)) return undefined
  const used = new Set<ExternalTurnTrace>(), eligible = new Set<number>(), claimed = new Set<number>()
  for (const entry of entries) {
    if (entry.kind === 'pi.reset' || entry.kind === 'pi.compaction') { eligible.clear(); continue }
    if (entry.kind === 'helmx.input' || entry.kind === 'pi.user') { eligible.add(entry.id); continue }
    if (entry.kind !== 'pi.assistant' || !Array.isArray(entry.model)) continue
    let hasNonFailed = false
    for (const msg of entry.model) {
      if (!isStringRecord(msg) || isFailedMsg(msg)) continue
      hasNonFailed = true
      const matched = matchSettledExternalTrace(traces, used, entry, msg, readPositiveTs(msg.timestamp) ?? readPositiveTs(entry.createdAt))
      if (!matched) continue
      used.add(matched)
      for (const s of matched.steeredInputs ?? []) {
        const id = s?.entryId
        if (id && typeof s.afterContentIndex === 'number' && Number.isSafeInteger(s.afterContentIndex) && s.afterContentIndex >= 0 && eligible.has(id)) claimed.add(id)
      }
    }
    if (hasNonFailed) eligible.clear()
  }
  return claimed.size > 0 ? claimed : undefined
}

function liveSteeredAnchors(items: TimelineItem[], steered?: readonly ExternalTurnSteeredInput[]) {
  if (!steered?.length) return []
  const available = new Map<number, SteeredTimelineItem>()
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.kind === 'assistant' || item.kind === 'divider') break
    if (isLiftablePrefixSteered(item) && !available.has(item.entryId)) available.set(item.entryId, item)
  }
  return resolveSteeredAnchors(steered, available)
}

function humanItemOf(entry: ConversationEntry, data: HelmxInputData, fallback: boolean): HumanInputItem {
  const createdAt = readPositiveTs(data.createdAt) ?? readPositiveTs(entry.createdAt)
  const item: HumanInputItem = {
    kind: 'human',
    key: data.id !== undefined ? `human:id:${data.id}` : `human:${entry.id}`,
    entryId: entry.id,
    ...(data.id !== undefined ? { inputId: data.id } : {}),
    text: data.text,
    ...(isStringRecord(entry.data) && entry.data.truncated === true ? { truncated: true } : {}),
    origin: data.origin,
    ...(data.meta ? { meta: data.meta } : {}),
    ...(data.attachments?.length ? { attachments: data.attachments } : {}),
    ...(data.references?.length ? { references: data.references } : {}),
    ...(data.channel ? { channel: data.channel } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    fallback,
  }
  recordItemCreatedAt(item, entry)
  return item
}

export function backgroundRunId(tool: ToolTrace): string | undefined {
  return tool.presentationMeta?.background === true && !tool.isError ? nonEmptyString(tool.presentationMeta.runId) : undefined
}

// A run can finish several turns after dispatch. Only a matching, adjacent report can demote a reply.
function markBackgroundProgress(items: TimelineItem[]): void {
  const pending = new Map<string, string>()
  let missingStart = true
  for (const [index, item] of items.entries()) {
    if (item.kind === 'assistant') {
      for (const segment of item.segments) {
        if (segment.kind !== 'tool' || !segment.tool.toolView) continue
        const id = backgroundRunId(segment.tool)
        if (id) pending.set(id, segment.tool.toolView.pluginId)
      }
      continue
    }
    if (item.kind === 'divider' && item.divider === 'compaction') continue
    if (item.kind === 'plugin-card' && item.entry.kind === 'helmx.input') {
      const data = item.entry.data
      const meta = isStringRecord(data) && data.origin === 'agent' && isStringRecord(data.meta) ? data.meta : undefined
      const id = nonEmptyString(meta?.backgroundRunId)
      if (id && pending.get(id) === item.renderer.pluginId) {
        pending.delete(id)
        const previous = items[index - 1]
        if (previous?.kind === 'assistant' && !previous.endedWithFailure) {
          const last = previous.segments.findLast(seg => seg.kind !== 'tool' || !toolAnswerPlacement(seg.tool))
          if (last?.kind === 'text') previous.followedByReport = true
        }
        continue
      }
      // At a clipped page head, retain only visible launches explicitly referenced by this report.
      if (id && missingStart && isStringRecord(meta?.report) && Array.isArray(meta.report.otherRunningTasks)) {
        const peers = new Set(meta.report.otherRunningTasks.filter(isStringRecord).map((task) => task.runId))
        for (const [run, owner] of pending) if (owner !== item.renderer.pluginId || !peers.has(run)) pending.delete(run)
        continue
      }
    }
    missingStart = false
    pending.clear()
  }
}

export function buildSettledTimelinePrefix(
  entries: ReadonlyArray<ConversationEntry>,
  options: Pick<BuildTimelineOptions, 'timelineRenderers' | 'toolViews'> & { externalTraces?: Pick<ExternalTurnTracesInput, 'settled'> } = {},
): SettledTimelinePrefix {
  const sortedRenderers = options.timelineRenderers?.length ? sortByPriorityDescStable(options.timelineRenderers) : undefined
  const lookupToolView = buildToolViewIndex(options.toolViews)
  const settledTraces = options.externalTraces?.settled
  const activeEntries = filterRewoundEntries(entries)
  const steeredIds = collectSettledSteeredEntryIds(activeEntries, settledTraces)
  const deferredSteered = steeredIds ? new Map<number, SteeredTimelineItem>() : undefined
  const usedTraces = new Set<ExternalTurnTrace>()
  const items: TimelineItem[] = []
  const seenInputIds = new Set<string>()
  let turn: TurnAcc | null = null
  let lastHumanText: string | undefined

  const flushDeferred = () => {
    if (!deferredSteered?.size) return
    for (const item of deferredSteered.values()) items.push(item)
    deferredSteered.clear()
  }
  const closeTurn = () => {
    flushTurn(turn, items, false)
    turn = null
  }

  for (const entry of activeEntries) {
    const renderer = matchSortedTimelineRenderer(entry, sortedRenderers)
    let data = entry.kind === 'helmx.input' ? parseHelmxInputData(entry.data) : undefined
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
      const deferred = steeredIds?.has(entry.id)
      let item: SteeredTimelineItem
      if (renderer) {
        const previous = items.at(-1)
        if (!deferred && renderer.spec.coalesceAdjacent === true && items.length === previousLength &&
            previous?.kind === 'plugin-card' && previous.entry.id !== undefined &&
            previous.renderer.pluginId === renderer.pluginId && previous.renderer.spec.id === renderer.spec.id) {
          previous.entries ??= [previous.entry]
          previous.entries.push(entry)
          continue
        }
        const key = data?.id !== undefined ? `card:id:${data.id}` : `card:${entry.id}`
        item = { kind: 'plugin-card', key, entryId: entry.id, entry, renderer }
        recordItemCreatedAt(item, entry)
      } else item = humanItemOf(entry, data!, entry.kind === 'pi.user')
      if (deferred) deferredSteered!.set(entry.id, item)
      else items.push(item)
    } else if (entry.kind === 'pi.assistant') {
      const modelId = parseAssistantModelIdentity(entry)
      if (turn) {
        pruneFailedAttemptSegments(turn)
        if (changesModel(turn, modelId)) closeTurn()
      }
      turn ??= newTurn()
      appendAssistantEntry(turn, entry, lookupToolView, modelId, settledTraces, usedTraces, deferredSteered)
    } else if (entry.kind === 'pi.tool-result') {
      turn ??= newTurn()
      appendToolResultEntry(turn, entry, lookupToolView)
    } else if (entry.kind === TURN_FAILURE_ENTRY_KIND) {
      turn ??= newTurn()
      appendTurnFailureEntry(turn, entry)
    } else if (entry.kind === 'pi.reset' || entry.kind === 'pi.compaction') {
      const isReset = entry.kind === 'pi.reset'
      const dataText = isReset && isStringRecord(entry.data) && typeof entry.data.handoff === 'string' ? entry.data.handoff : ''
      const text = dataText || extractUserMessageText(entry)
      closeTurn()
      flushDeferred()
      lastHumanText = undefined
      items.push({ kind: 'divider', key: `divider:${entry.id}`, entryId: entry.id, divider: isReset ? 'reset' : 'compaction', ...(text ? (isReset ? { handoff: text } : { summary: text }) : {}) })
    }
  }
  flushDeferred()
  markBackgroundProgress(items)
  return { items, tail: turn, seenInputIds, usedTraces, traces: settledTraces, renderers: sortedRenderers, lookupToolView }
}

// Live frames only append segments and update tool traces. Keep parsed messages, timings and trace matches
// shared, and isolate the mutable traces (including duplicate call IDs) from earlier and future frames.
function forkLiveTurn(tail: TurnAcc, live: ConversationLive | undefined): TurnAcc {
  const frame = { ...tail, toolsByCallId: new Map(tail.toolsByCallId), segments: tail.segments.slice() }
  const replacements = new Map<ToolTrace, ToolTrace>()
  for (const liveTool of live?.tools ?? []) {
    const calls = tail.toolsByCallId.get(liveTool?.callId)
    if (!calls || frame.toolsByCallId.get(liveTool.callId) !== calls) continue
    frame.toolsByCallId.set(liveTool.callId, calls.map(tool => {
      const copy = { ...tool }
      replacements.set(tool, copy)
      return copy
    }))
  }
  if (replacements.size) {
    for (const [i, segment] of frame.segments.entries()) {
      if (segment.kind !== 'tool') continue
      const tool = replacements.get(segment.tool)
      if (tool) frame.segments[i] = { ...segment, tool }
    }
  }
  return frame
}

type LiveTimelineOptions = Pick<BuildTimelineOptions, 'working' | 'live' | 'compacting'> & { externalLive?: ExternalTurnTrace | null }

export function projectTimeline(prefix: SettledTimelinePrefix, options: LiveTimelineOptions = {}): TimelineItem[] {
  const { tail, traces, lookupToolView, renderers: sortedRenderers } = prefix
  const tailItems: TimelineItem[] = []
  const isLive = options.working ?? options.live !== undefined
  const generation = options.live?.generation
  // The archive can arrive before its assistant entry, after the live trace was cleared.
  const extLive = options.externalLive ?? (generation && isLive
    ? traces?.findLast(trace => trace.taskId === generation.taskId && trace.attempt === generation.attempt && !prefix.usedTraces.has(trace))
    : undefined)
  const merging = options.live !== undefined || (isLive && extLive != null)
  let turn = tail && (merging ? forkLiveTurn(tail, options.live) : { ...tail })
  let history = prefix.items
  if (isLive && turn) pruneFailedAttemptSegments(turn)
  if (merging) {
    const liveModel = parseLiveModelIdentity(options.live)
    if (turn && changesModel(turn, liveModel)) {
      flushTurn(turn, tailItems, false, history.at(-1)?.key)
      turn = newTurn()
    }
    turn ??= newTurn()
    if (!turn.model && liveModel) lockTurnModel(turn, liveModel)
    const trace = isLiveExternalTraceApplicable(turn, options.live, extLive) ? extLive : undefined
    const steers = liveSteeredAnchors(prefix.items, trace?.steeredInputs)
    if (steers.length) {
      const lifted = new Set(steers.map(anchor => anchor.item))
      history = history.filter(item => !isLiftablePrefixSteered(item) || !lifted.has(item))
    }
    mergeLiveIntoTurn(turn, options.live, lookupToolView, trace, steers)
  }
  flushTurn(turn, tailItems, isLive, history.at(-1)?.key)

  if (options.compacting === true) {
    tailItems.push({ kind: 'divider', key: 'divider:compacting', divider: 'compaction', pending: true })
  }

  const queuedInputs = options.live?.queuedInputs
  if (queuedInputs?.length) {
    const tailSeen = new Set<string>()
    for (const q of queuedInputs) {
      if (typeof q?.id !== 'string' || !q.id || typeof q.text !== 'string' || (q.mode !== 'steer' && q.mode !== 'followUp') || prefix.seenInputIds.has(q.id) || tailSeen.has(q.id)) continue
      tailSeen.add(q.id)
      const origin = q.origin === 'agent' || q.origin === 'trigger' ? q.origin : 'human'
      const parsedRefs = parseContextReferences(q.references)
      const createdAt = readPositiveTs(q.createdAt)
      const channel = parseInputChannel(q.channel)
      const shared = {
        ...(isStringRecord(q.meta) ? { meta: q.meta } : {}),
        ...(Array.isArray(q.attachments) && q.attachments.length > 0 ? { attachments: q.attachments } : {}),
        ...(parsedRefs.length > 0 ? { references: parsedRefs } : {}),
        ...(channel ? { channel } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
      }
      if (sortedRenderers) {
        const synthetic: TimelineRendererProps['entry'] = { kind: 'helmx.input', data: { id: q.id, text: q.text, origin, whenBusy: q.mode, ...shared }, ...(createdAt !== undefined ? { createdAt } : {}) }
        const renderer = matchSortedTimelineRenderer(synthetic, sortedRenderers)
        if (renderer) {
          tailItems.push({ kind: 'plugin-card', key: `card:id:${q.id}`, entry: synthetic, renderer, queuedMode: q.mode, origin, queuedSubmissionId: q.submissionId, ...(q.truncated === true ? { queuedTruncated: true } : {}) })
          continue
        }
      }
      tailItems.push({ kind: 'human', key: `human:id:${q.id}`, queuedSubmissionId: q.submissionId, inputId: q.id, text: q.text, origin, ...shared, fallback: false, queuedMode: q.mode, ...(q.truncated === true ? { queuedTruncated: true } : {}) })
    }
  }
  return tailItems.length ? [...history, ...tailItems] : history
}

export function buildTimelineItems(entries: ReadonlyArray<ConversationEntry>, options: BuildTimelineOptions = {}): TimelineItem[] {
  const prefix = buildSettledTimelinePrefix(entries, options)
  return projectTimeline(prefix, { ...options, externalLive: options.externalTraces?.live })
}
