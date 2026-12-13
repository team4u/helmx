/**
 * Pure helper functions for timeline rewind filtering, input/model parsing,
 * plugin matcher arbitration, tool/artifact formatting, and view queries.
 */
import type {
  ContextReference,
  ConversationAttachmentRef,
  ConversationEntry,
  ConversationInputChannel,
  ConversationLive,
  InputOrigin,
  TimelineToolCallSummary,
  ToolResultTruncation,
  ToolViewProps,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { normalizeContextReference } from './context-references.js'
import type {
  AssistantModelBoundaryInfo,
  AssistantModelIdentity,
  AssistantSegment,
  AssistantTurn,
  AssistantTurnBusyOptions,
  EditRequestTarget,
  HelmxInputData,
  HumanInputItem,
  QualifiedRenderer,
  QualifiedToolView,
  QueuedAgentTextCollapse,
  TimelineItem,
  ToolTrace,
} from './timeline-types.js'

const SPILL_ID_RE = /\[Artifact\]\s+id=([A-Za-z0-9][A-Za-z0-9._:-]{0,127})/
const ART_REF_RE = /\bart_[A-Za-z0-9_-]{1,127}\b/
const PREFERRED_TOOL_FIELDS = ['command', 'file_path', 'path', 'pattern', 'prompt', 'query', 'url', 'skill_id'] as const

const isSafePositiveInt = (v: number): boolean => Number.isSafeInteger(v) && v > 0
const nonEmptyString = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined)
const nonNegativeFinite = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined
const mapToolViewStatus = (status: ToolTrace['status']): 'running' | 'error' | 'done' =>
  status === 'running' ? 'running' : status === 'error' ? 'error' : 'done'

export const shouldClampSettledHumanText = (text: string): boolean => text.length > 900 || text.split('\n').length > 14

export function isStringRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isStringRecord(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function readResultTruncation(message: unknown): ToolResultTruncation | undefined {
  if (!isStringRecord(message) || message['truncated'] !== true) return undefined
  const totalChars = nonNegativeFinite(message['totalChars'])
  const totalLines = nonNegativeFinite(message['totalLines'])
  return {
    truncated: true,
    ...(totalChars !== undefined ? { totalChars } : {}),
    ...(totalLines !== undefined ? { totalLines } : {}),
  }
}

export function filterRewoundEntries(entries: ReadonlyArray<ConversationEntry>): ConversationEntry[] {
  const rewindIds = new Set<string>()
  const ranges: Array<readonly [number, number]> = []
  for (const entry of entries) {
    if (entry.kind !== 'helmx.rewind') continue
    rewindIds.add(entry.id)
    const data = isStringRecord(entry.data) ? entry.data : undefined
    const markerId = Number(entry.id)
    const fromId = Number(data?.fromEntryId)
    const throughId = Number(data?.throughEntryId)
    if (isSafePositiveInt(fromId) && isSafePositiveInt(throughId) && throughId >= fromId && isSafePositiveInt(markerId) && markerId > throughId) {
      ranges.push([fromId, throughId])
    }
  }
  if (rewindIds.size === 0) return [...entries]
  return entries.filter((entry) => {
    if (rewindIds.has(entry.id)) return false
    if (ranges.length === 0) return true
    const id = Number(entry.id)
    return !Number.isFinite(id) || !ranges.some(([from, through]) => id >= from && id <= through)
  })
}

export function parseInputChannel(raw: unknown): ConversationInputChannel | undefined {
  if (!isStringRecord(raw)) return undefined
  const pluginId = nonEmptyString(raw.pluginId)
  if (pluginId === undefined) return undefined
  const externalMessageId = nonEmptyString(raw.externalMessageId)
  const externalThreadId = nonEmptyString(raw.externalThreadId)
  const senderName = nonEmptyString(raw.senderName)
  return {
    pluginId,
    ...(externalMessageId !== undefined ? { externalMessageId } : {}),
    ...(externalThreadId !== undefined ? { externalThreadId } : {}),
    ...(senderName !== undefined ? { senderName } : {}),
  }
}

export function parseContextReferences(raw: unknown): ContextReference[] {
  if (!Array.isArray(raw)) return []
  const out: ContextReference[] = []
  for (const item of raw) {
    const normalized = normalizeContextReference(item)
    if (normalized !== null) out.push(normalized)
  }
  return out
}

export function parseHelmxInputData(data: unknown): HelmxInputData | undefined {
  if (!isStringRecord(data) || typeof data.text !== 'string') return undefined
  const origin: InputOrigin = data.origin === 'agent' || data.origin === 'trigger' ? data.origin : 'human'
  const attachments: ConversationAttachmentRef[] = Array.isArray(data.attachments)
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
  for (const block of content) {
    if (isStringRecord(block) && block.type === 'text' && typeof block.text === 'string') text += block.text
  }
  return text
}

export function extractUserMessageText(entry: ConversationEntry): string {
  if (!Array.isArray(entry.model)) return ''
  let text = ''
  for (const msg of entry.model) {
    if (isStringRecord(msg) && msg.role === 'user') text += contentTextOf(msg.content)
  }
  return text
}

export function lastEditableHumanInput(
  entries: ReadonlyArray<ConversationEntry>,
  options?: { readonly afterEntryId?: number },
): EditRequestTarget | undefined {
  const active = filterRewoundEntries(entries)
  const afterEntryId = options?.afterEntryId !== undefined && isSafePositiveInt(options.afterEntryId) ? options.afterEntryId : undefined
  for (let i = active.length - 1; i >= 0; i--) {
    const entry = active[i]!
    if (entry.kind === 'pi.reset' || entry.kind === 'pi.compaction') return undefined
    const numericId = Number(entry.id)
    if (afterEntryId !== undefined && isSafePositiveInt(numericId) && numericId <= afterEntryId) return undefined
    if (!isSafePositiveInt(numericId)) continue
    if (entry.kind === 'helmx.input') {
      const data = parseHelmxInputData(entry.data)
      if (data === undefined || data.origin !== 'human') continue
      if (data.text.trim() !== '' || (data.attachments?.length ?? 0) > 0 || (data.references?.length ?? 0) > 0) {
        return {
          text: data.text,
          entryId: numericId,
          ...(data.attachments !== undefined && data.attachments.length > 0 ? { attachments: data.attachments } : {}),
          ...(data.references !== undefined && data.references.length > 0 ? { references: data.references } : {}),
        }
      }
    } else if (entry.kind === 'pi.user') {
      const text = extractUserMessageText(entry)
      if (text.trim() !== '') return { text, entryId: numericId }
    }
  }
  return undefined
}

export function sortByPriorityDescStable<T extends { spec: { priority?: number } }>(items: ReadonlyArray<T>): T[] {
  return items
    .map((item, index) => ({ item, index, priority: item.spec.priority ?? 0 }))
    .sort((a, b) => (a.priority !== b.priority ? b.priority - a.priority : a.index - b.index))
    .map((entry) => entry.item)
}

export function matchSortedTimelineRenderer(
  entry: ConversationEntry,
  sortedRenderers: ReadonlyArray<QualifiedRenderer> | undefined,
): QualifiedRenderer | undefined {
  if (!sortedRenderers || sortedRenderers.length === 0) return undefined
  const data = isStringRecord(entry.data) ? entry.data : undefined
  const meta = data && isStringRecord(data.meta) ? data.meta : undefined
  const metaRenderer = typeof meta?.renderer === 'string' ? meta.renderer : undefined
  const ownRenderer = typeof data?.renderer === 'string' ? data.renderer : undefined
  return sortedRenderers.find((r) => {
    const kinds = r.spec.kinds
    if (kinds !== undefined && (!Array.isArray(kinds) || !kinds.includes(entry.kind))) return false
    const want = r.spec.matchMeta?.renderer
    return want === undefined || metaRenderer === want || ownRenderer === want
  })
}

export function matchTimelineRenderer(
  entry: ConversationEntry,
  renderers: ReadonlyArray<QualifiedRenderer> | undefined,
): QualifiedRenderer | undefined {
  return renderers && renderers.length > 0 ? matchSortedTimelineRenderer(entry, sortByPriorityDescStable(renderers)) : undefined
}

export function buildToolViewIndex(
  toolViews: ReadonlyArray<QualifiedToolView> | undefined,
): ReadonlyMap<string, QualifiedToolView> | undefined {
  if (!toolViews || toolViews.length === 0) return undefined
  const byToolName = new Map<string, QualifiedToolView>()
  for (const tv of sortByPriorityDescStable(toolViews)) {
    if (!Array.isArray(tv.spec.toolNames)) continue
    for (const toolName of tv.spec.toolNames) {
      if (!byToolName.has(toolName)) byToolName.set(toolName, tv)
    }
  }
  return byToolName
}

export function findToolView(
  toolName: string,
  toolViews: ReadonlyArray<QualifiedToolView> | undefined,
): QualifiedToolView | undefined {
  return toolViews
    ? sortByPriorityDescStable(toolViews).find((tv) => Array.isArray(tv.spec.toolNames) && tv.spec.toolNames.includes(toolName))
    : undefined
}

const SENSITIVE_INPUT_KEY_RE =
  /(?:^|[._-])(?:token|secret|password|passwd|api_?key|access_?key|private_?key|authorization|auth_?header|bearer|credentials?|cookie|session_?id)(?:$|[._-])/

/** Whether a tool input key name represents credentials/secrets that must be masked or omitted from summaries. */
export function isSensitiveToolInputKey(key: string): boolean {
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
  return SENSITIVE_INPUT_KEY_RE.test(normalized)
}

function summarizeValue(value: unknown): string {
  const raw = typeof value === 'string' ? value : JSON.stringify(value) ?? ''
  return raw.length > 24 ? `${raw.slice(0, 24)}…` : raw
}

export function toolSummaryText(toolName: string, input: unknown): string {
  let raw = ''
  if (toolName === 'ask_user' && isStringRecord(input)) {
    const title = nonEmptyString(input.title)?.trim() ?? ''
    if (title !== '') raw = title
    else if (Array.isArray(input.questions) && isStringRecord(input.questions[0])) {
      raw = nonEmptyString(input.questions[0].question)?.trim() ?? ''
    }
  }
  if (raw === '' && typeof input === 'string') {
    raw = input
  } else if (raw === '' && isStringRecord(input)) {
    for (const key of PREFERRED_TOOL_FIELDS) {
      if (isSensitiveToolInputKey(key)) continue
      const v = input[key]
      if (typeof v === 'string' && v !== '') {
        raw = v
        break
      }
    }
    if (raw === '') {
      raw = Object.entries(input)
        .filter(([k]) => !isSensitiveToolInputKey(k))
        .slice(0, 3)
        .map(([k, v]) => `${k}=${summarizeValue(v)}`)
        .join(' ')
    }
  }
  return raw.split('\n')[0]?.trim() ?? ''
}

export function detectArtifactRef(text: string | undefined): string | undefined {
  if (typeof text !== 'string' || text === '') return undefined
  return SPILL_ID_RE.exec(text)?.[1] ?? ART_REF_RE.exec(text)?.[0]
}

function normalizeThinkingLevel(value: unknown): string | undefined {
  const raw = nonEmptyString(value)?.trim()
  if (raw === undefined || raw.toLowerCase() === 'off') return undefined
  return raw
}

export function parseAssistantModelIdentity(entry: ConversationEntry): AssistantModelIdentity | undefined {
  if (entry.kind !== 'pi.assistant' || !Array.isArray(entry.model) || entry.model.length === 0) return undefined
  const msg = entry.model[0]
  if (!isStringRecord(msg) || msg.role !== 'assistant') return undefined
  const provider = nonEmptyString(msg.provider)
  const model = nonEmptyString(msg.model)
  if (provider === undefined || model === undefined) return undefined
  const thinkingLevel = normalizeThinkingLevel(msg.thinkingLevel) ?? normalizeThinkingLevel(msg.providerThinkingLevel)
  return { provider, model, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) }
}

export function parseLiveModelIdentity(live: ConversationLive | undefined): AssistantModelIdentity | undefined {
  const raw = live?.generation?.model
  if (!isStringRecord(raw)) return undefined
  const provider = nonEmptyString(raw.provider)?.trim()
  const model = nonEmptyString(raw.model)?.trim()
  if (provider === undefined || model === undefined) return undefined
  const thinkingLevel = normalizeThinkingLevel(raw.thinkingLevel)
  return { provider, model, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) }
}

export const sameAssistantModelIdentity = (a: AssistantModelIdentity, b: AssistantModelIdentity): boolean =>
  a.provider === b.provider && a.model === b.model

export function assistantModelShortLabel(identity: AssistantModelIdentity): string {
  const model = identity.model.trim()
  const slashIdx = model.lastIndexOf('/')
  if (slashIdx >= 0 && slashIdx < model.length - 1) {
    const lastSegment = model.slice(slashIdx + 1)
    if (lastSegment.toLowerCase() === 'default' && slashIdx > 0) {
      const prevSlashIdx = model.lastIndexOf('/', slashIdx - 1)
      const prevSegment = model.slice(prevSlashIdx + 1, slashIdx)
      if (prevSegment.trim() !== '') {
        return `${prevSegment}/${lastSegment}`
      }
    }
    return lastSegment
  }
  return model
}

export function assistantModelBoundaryLabel(
  next: AssistantModelIdentity,
  prev?: AssistantModelIdentity,
): string {
  const nextShort = assistantModelShortLabel(next)
  if (prev === undefined) return nextShort
  const sameShort = assistantModelShortLabel(prev) === nextShort
  if (prev.provider !== next.provider && (sameShort || next.model.includes('/'))) {
    return `${next.provider}/${next.model}`
  }
  if (sameShort) {
    return next.model
  }
  return nextShort
}

export function assistantModelFullLabel(identity: AssistantModelIdentity, t: WebMessageTranslator): string {
  const base = `${identity.provider}/${identity.model}`
  return identity.thinkingLevel !== undefined ? t('conv.model.thinkingSuffix', { base, level: identity.thinkingLevel }) : base
}

export function buildAssistantModelBoundaries(items: ReadonlyArray<TimelineItem>): Map<string, AssistantModelBoundaryInfo> {
  const boundaries = new Map<string, AssistantModelBoundaryInfo>()
  let prevAssistant: AssistantTurn | undefined
  for (const item of items) {
    if (item.kind === 'divider') {
      prevAssistant = undefined
      continue
    }
    if (item.kind !== 'assistant') continue
    if (prevAssistant?.model !== undefined && item.model !== undefined && !sameAssistantModelIdentity(prevAssistant.model, item.model)) {
      boundaries.set(item.key, {
        model: item.model,
        label: assistantModelBoundaryLabel(item.model, prevAssistant.model),
      })
    }
    prevAssistant = item
  }
  return boundaries
}

function forEachTurnToolTrace(segments: ReadonlyArray<AssistantSegment>, visit: (tool: ToolTrace) => void): void {
  for (const seg of segments) {
    if (seg.kind === 'tool') visit(seg.tool)
    else if (seg.kind === 'step-group') {
      for (const step of seg.steps) {
        if (step.kind === 'tool') visit(step.tool)
      }
    }
  }
}

export function collectToolCallsByName(items: ReadonlyArray<TimelineItem>): Map<string, TimelineToolCallSummary[]> {
  const byName = new Map<string, TimelineToolCallSummary[]>()
  let index = 0
  const pushTool = (tool: ToolTrace): void => {
    if (!tool.callId || tool.toolName === '') return
    const summary: TimelineToolCallSummary = {
      callId: tool.callId,
      toolName: tool.toolName,
      index: index++,
      status: mapToolViewStatus(tool.status),
      ...(tool.input !== undefined ? { input: tool.input } : {}),
      ...(tool.presentationMeta !== undefined ? { presentationMeta: tool.presentationMeta } : {}),
    }
    const bucket = byName.get(tool.toolName)
    if (bucket !== undefined) bucket.push(summary)
    else byName.set(tool.toolName, [summary])
  }
  for (const item of items) {
    if (item.kind === 'assistant') forEachTurnToolTrace(item.segments, pushTool)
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

export const humanItemEntryKind = (item: HumanInputItem): string => (item.fallback ? 'pi.user' : 'helmx.input')

export function queuedAgentTextCollapse(text: string): QueuedAgentTextCollapse {
  const lines = text.split('\n')
  if (text.length <= 600 && lines.length <= 8) return { collapsed: false, preview: text }
  const preview = lines.slice(0, 6).join('\n').slice(0, 240)
  return { collapsed: true, preview: preview.length < text.length ? `${preview}…` : preview }
}

export function isAssistantTurnBusy(
  turn: AssistantTurn,
  conversation: { id: number; status?: string },
  options?: AssistantTurnBusyOptions,
): boolean {
  if (turn.live || (options?.isLatestTurn && (conversation.status === 'working' || conversation.status === 'blocked'))) {
    return true
  }
  const isRunning = (tool: ToolTrace): boolean =>
    tool.status === 'running' ||
    tool.status === 'unknown' ||
    (tool.callId !== undefined && options?.activeToolCallIds?.has(tool.callId) === true)
  return turn.segments.some(
    (seg) =>
      (seg.kind === 'tool' && isRunning(seg.tool)) ||
      (seg.kind === 'step-group' && (seg.active || seg.steps.some((step) => step.kind === 'tool' && isRunning(step.tool)))),
  )
}

export function toolStatusIcon(tool: ToolTrace): string {
  if (tool.status === 'running') return 'loader'
  if (tool.isError) return 'x'
  return tool.status === 'done' ? 'check' : 'circle'
}

export function buildToolViewProps(tool: ToolTrace, conversationId: number): ToolViewProps {
  return {
    callId: tool.callId ?? '',
    toolName: tool.toolName,
    ...(tool.input !== undefined ? { input: tool.input } : {}),
    status: mapToolViewStatus(tool.status),
    ...(tool.resultText !== undefined ? { result: tool.resultText } : {}),
    ...(tool.resultTruncation !== undefined ? { resultTruncation: tool.resultTruncation } : {}),
    ...(tool.presentationMeta !== undefined ? { presentationMeta: tool.presentationMeta } : {}),
    isError: tool.isError,
    ...(tool.startedAt !== undefined ? { startedAt: tool.startedAt } : {}),
    ...(tool.durationMs !== undefined ? { durationMs: tool.durationMs } : {}),
    ...(tool.artifactRef !== undefined ? { artifactRef: tool.artifactRef } : {}),
    conversationId,
  }
}

export function buildActiveEntryIndex(entries: ReadonlyArray<ConversationEntry>): Map<string, ConversationEntry> {
  return new Map(filterRewoundEntries(entries).map((entry) => [entry.id, entry]))
}

function hasAssistantText(entry: ConversationEntry): boolean {
  if (!Array.isArray(entry.model)) return false
  return entry.model.some(
    (msg) =>
      isStringRecord(msg) &&
      msg.role === 'assistant' &&
      Array.isArray(msg.content) &&
      msg.content.some((block) => isStringRecord(block) && block.type === 'text' && typeof block.text === 'string' && block.text !== ''),
  )
}

export function resolveAssistantAnchorEntry(
  entryIds: ReadonlyArray<string>,
  entriesById: ReadonlyMap<string, ConversationEntry>,
): ConversationEntry | undefined {
  let lastAssistant: ConversationEntry | undefined
  let lastTextEntry: ConversationEntry | undefined
  for (const id of entryIds) {
    const entry = entriesById.get(id)
    if (entry?.kind !== 'pi.assistant') continue
    lastAssistant = entry
    if (hasAssistantText(entry)) lastTextEntry = entry
  }
  return lastTextEntry ?? lastAssistant
}

export function findLatestProcessTurnKey(items: ReadonlyArray<TimelineItem>): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.kind === 'assistant' && item.segments.some((seg) => seg.kind === 'step-group')) return item.key
  }
  return undefined
}

export function unionDurationMs(intervals: ReadonlyArray<readonly [number, number]>): number | undefined {
  const valid = intervals.filter(
    ([start, end]) => typeof start === 'number' && typeof end === 'number' && Number.isFinite(start) && Number.isFinite(end) && end > start,
  )
  if (valid.length === 0) return undefined
  valid.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]))
  let total = 0
  let [curStart, curEnd] = valid[0]!
  for (let i = 1; i < valid.length; i += 1) {
    const [nextStart, nextEnd] = valid[i]!
    if (nextStart <= curEnd) {
      if (nextEnd > curEnd) curEnd = nextEnd
    } else {
      total += curEnd - curStart
      curStart = nextStart
      curEnd = nextEnd
    }
  }
  total += curEnd - curStart
  return total > 0 ? total : undefined
}
