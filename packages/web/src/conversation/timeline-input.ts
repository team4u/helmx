import {
  isJsonObject, omitUndefined, type ContextReference, type ConversationAttachmentRef, type ConversationEntry,
  type ConversationInputChannel, type DraftScope, type InputOrigin, type QueuedConversationInput, type TimelineRendererProps, type WhenBusy,
} from '@helmx/protocol/browser'
import { normalizeContextReference } from './context-references.js'
import { contentTextOf, filterRewoundEntries, isSafePositiveInt, nonEmptyString, readPositiveTs } from './timeline-entries.js'
import type { HumanInputItem, PluginCardItem, TimelineItem } from './timeline-model.js'
import type { QualifiedRenderer } from './timeline-plugins.js'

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
export interface EditRequestTarget {
  text: string
  withdrawn?: { groups: DraftScope[]; independent?: true }
  entryId?: number
  truncated?: true
  attachments?: ConversationAttachmentRef[]
  references?: ContextReference[]
}

export function parseInputChannel(raw: unknown): ConversationInputChannel | undefined {
  if (!isJsonObject(raw)) return undefined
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
  if (!isJsonObject(data) || typeof data.text !== 'string') return undefined
  const origin: InputOrigin = data.origin === 'agent' || data.origin === 'trigger' ? data.origin : 'human'
  const attachments = Array.isArray(data.attachments)
    ? data.attachments.filter((a): a is ConversationAttachmentRef => isJsonObject(a) && typeof a.id === 'string')
    : []
  const references = parseContextReferences(data.references)
  const channel = parseInputChannel(data.channel)
  return {
    ...(typeof data.id === 'string' && data.id !== '' ? { id: data.id } : {}),
    text: data.text,
    origin,
    ...(data.whenBusy === 'steer' || data.whenBusy === 'followUp' || data.whenBusy === 'reject' ? { whenBusy: data.whenBusy } : {}),
    ...(typeof data.createdAt === 'number' && Number.isFinite(data.createdAt) ? { createdAt: data.createdAt } : {}),
    ...(isJsonObject(data.meta) ? { meta: data.meta } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(references.length > 0 ? { references } : {}),
    ...(channel !== undefined ? { channel } : {}),
  }
}

export function extractUserMessageText(entry: { model?: unknown }): string {
  if (!Array.isArray(entry.model)) return ''
  let text = ''
  for (const m of entry.model) if (isJsonObject(m) && m.role === 'user') text += contentTextOf(m.content)
  return text
}

export function editableInputTarget(entry: ConversationEntry): EditRequestTarget | undefined {
  const entryId = entry.id
  if (!isSafePositiveInt(entryId)) return undefined
  const truncated = isJsonObject(entry.data) && entry.data.truncated === true ? { truncated: true as const } : {}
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
    if (entry.replySource || entry.kind === 'pi.reset' || entry.kind === 'pi.compaction') return undefined
    const numericId = entry.id
    if (afterId !== undefined && isSafePositiveInt(numericId) && numericId <= afterId) return undefined
    const target = editableInputTarget(entry)
    if (target !== undefined) return target
  }
  return undefined
}

export function inputItem(
  entry: TimelineRendererProps['entry'], data: HelmxInputData | undefined, renderer: QualifiedRenderer | undefined,
  queued?: QueuedConversationInput,
): HumanInputItem | PluginCardItem {
  const identity = data?.id ? `id:${data.id}` : entry.id
  const shared = queued ? omitUndefined({
    queuedMode: queued.mode, queuedSubmissionId: queued.submissionId, queuedTruncated: queued.truncated,
  }) : { entryId: entry.id }
  if (renderer) return {
    kind: 'plugin-card', key: `card:${identity}`, entry, renderer, ...shared,
    ...omitUndefined({ origin: data?.origin }),
  }
  const { text, origin, id, meta, attachments, references, channel, createdAt } = data!
  return {
    kind: 'human', key: `human:${identity}`, text, origin, ...shared, fallback: entry.kind === 'pi.user',
    ...omitUndefined({ inputId: id, meta, attachments, references, channel, createdAt: readPositiveTs(createdAt) ?? readPositiveTs(entry.createdAt) }),
    ...(isJsonObject(entry.data) && entry.data.truncated === true ? { truncated: true as const } : {}),
  }
}

export const shouldClampSettledHumanText = (text: string): boolean => text.length > 900 || text.split('\n').length > 14
export const isQueuedTimelineItem = (item: TimelineItem): boolean =>
  (item.kind === 'human' || item.kind === 'plugin-card') && item.queuedMode !== undefined
export const humanItemEntryKind = (item: HumanInputItem): string => (item.fallback ? 'pi.user' : 'helmx.input')

export function lastHumanTextOf(items: ReadonlyArray<TimelineItem>): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    if (item.kind === 'human' && item.text.trim() !== '') return item.text
  }
  return undefined
}

// Trigger inputs carry the escaped envelope sent to the model. Keep the original for copying.
export function triggerInputContent(text: string): { source: string; text: string } | undefined {
  const start = /^<external_event id="[^"]*" source="([^"]*)"(?: replyToConversationId="[1-9]\d*")? untrusted="true">\n/.exec(text)
  if (!start) return
  const decode = (value: string) => value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&amp;', '&')
  return { source: decode(start[1]!), text: decode(text.slice(start[0].length).replace(/\n<\/external_event>$/, '')) }
}
