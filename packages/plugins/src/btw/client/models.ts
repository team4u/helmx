/** Pure parsers and attention-gated view-model helpers for `builtin:btw` (zero React/DOM deps). */
import type { ConversationDetail, ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol/browser'
import type { HelmxLocale } from '@helmx/ui'
import { BTW_COPY, resolveBtwCopy } from './copy.ts'
import { BTW_TAG, type BtwSessionState } from './types.ts'

export type BtwParentTrayLightStatus = 'running' | 'blocked' | 'error' | 'done'

const BTW_SLASH_PROFILE_RE = /^@([a-z0-9][a-z0-9-]{0,63})\s+([\s\S]+)$/
const MAX_CHECKLIST_ITEMS = 50
const MAX_CHECKLIST_ITEM_CHARS = 2_000

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const isPositiveSafeInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1
const collapseSingleLine = (text: string): string => text.replace(/\s+/g, ' ').trim()
const truncateEllipsis = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`)
const trimmedStr = (obj: Record<string, unknown> | undefined, key: string): string | undefined => {
  const v = obj?.[key]
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

export const isBtwConversation = (summary: ConversationSummary | undefined): boolean =>
  summary !== undefined && summary.ownedBy === 'helmx' && summary.tags.includes(BTW_TAG)

export function parseBtwSlashArgs(rawArgs: string): { profileId?: string; question: string } {
  const trimmed = rawArgs.trim()
  const match = BTW_SLASH_PROFILE_RE.exec(trimmed)
  if (match !== null) {
    const question = match[2]!.trim()
    if (question !== '') return { profileId: match[1]!, question }
  }
  return { question: trimmed }
}

export function parseBtwSessionState(raw: unknown): BtwSessionState | null {
  if (!isPlainObject(raw)) return null
  const id = typeof raw['id'] === 'string' ? raw['id'] : ''
  const question = typeof raw['question'] === 'string' ? raw['question'] : ''
  if (
    id === '' || !isPositiveSafeInt(raw['parentConversationId']) || !isPositiveSafeInt(raw['btwConversationId']) ||
    question === '' || typeof raw['readOnly'] !== 'boolean' || typeof raw['startedAt'] !== 'number' || !Number.isFinite(raw['startedAt'])
  ) return null
  const profileId = trimmedStr(raw, 'profileId')
  const parentProfileId = trimmedStr(raw, 'parentProfileId')
  const baselineEntryId = typeof raw['baselineEntryId'] === 'string' && raw['baselineEntryId'] !== '' ? raw['baselineEntryId'] : undefined
  return {
    id, parentConversationId: raw['parentConversationId'], btwConversationId: raw['btwConversationId'],
    question, readOnly: raw['readOnly'], startedAt: raw['startedAt'],
    ...(profileId !== undefined ? { profileId } : {}),
    ...(parentProfileId !== undefined ? { parentProfileId } : {}),
    ...(baselineEntryId !== undefined ? { baselineEntryId } : {}),
  }
}

export function parseBtwParentPointer(raw: unknown, parentConversationId: number): BtwSessionState | null {
  const parsed = parseBtwSessionState(raw)
  return parsed !== null && parsed.parentConversationId === parentConversationId ? parsed : null
}

export function resolveBtwCrossProfileId(pointer: BtwSessionState | null, fallbackParentProfileId?: string, fallbackBtwProfileId?: string): string | undefined {
  const targetProfile = pointer?.profileId ?? fallbackBtwProfileId
  const parentProfile = pointer?.parentProfileId ?? fallbackParentProfileId
  return targetProfile && parentProfile && targetProfile !== parentProfile ? targetProfile : undefined
}

export const extractBtwConversationId = (raw: unknown): number | undefined =>
  isPlainObject(raw) && isPositiveSafeInt(raw['btwConversationId']) ? raw['btwConversationId'] : undefined

export const shouldShowBtwParentTray = (summary: ConversationSummary | undefined): boolean =>
  summary !== undefined && (summary.status === 'working' || summary.status === 'blocked' || summary.status === 'error' || summary.unread === true)

export const btwParentTrayStatusLight = (summary: ConversationSummary): BtwParentTrayLightStatus =>
  summary.status === 'working' ? 'running' : summary.status === 'blocked' ? 'blocked' : summary.status === 'error' ? 'error' : 'done'

export const btwParentTrayStatusLabel = (summary: ConversationSummary, locale: HelmxLocale): string =>
  resolveBtwCopy(
    summary.status === 'working' ? BTW_COPY.statusWorking
      : summary.status === 'blocked' ? BTW_COPY.statusBlocked
        : summary.status === 'error' ? BTW_COPY.statusError : BTW_COPY.statusReady,
    locale,
  )

function lastNonEmptyLine(text: string): string {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim() ?? ''
    if (trimmed !== '') return collapseSingleLine(trimmed)
  }
  return ''
}

export function deriveBtwTraySnippet(pointer: BtwSessionState, summary: ConversationSummary, live: ConversationLive | undefined, locale: HelmxLocale): string {
  if (summary.status === 'error') return (summary.lastError ? collapseSingleLine(summary.lastError) : '') || resolveBtwCopy(BTW_COPY.statusError, locale)
  if (summary.status === 'blocked') return (summary.doing ? collapseSingleLine(summary.doing) : '') || resolveBtwCopy(BTW_COPY.statusBlocked, locale)
  if (summary.status === 'working') {
    const doing = summary.doing ? collapseSingleLine(summary.doing) : ''
    if (doing !== '') return doing
    if (live !== undefined) {
      const line = lastNonEmptyLine(live.text)
      if (line !== '') return line
      const runningTool = [...live.tools].reverse().find((t) => t.status === 'running')
      if (runningTool?.toolName) return runningTool.toolName
    }
    return collapseSingleLine(pointer.question) || resolveBtwCopy(BTW_COPY.statusWorking, locale)
  }
  return collapseSingleLine(pointer.question) || resolveBtwCopy(BTW_COPY.readyHint, locale)
}

function extractAssistantTextFromEntry(entry: ConversationEntry): string {
  if (entry.kind !== 'pi.assistant' || !Array.isArray(entry.model)) return ''
  const chunks: string[] = []
  for (const msg of entry.model) {
    if (!isPlainObject(msg) || msg['role'] !== 'assistant' || msg['stopReason'] === 'error' || msg['stopReason'] === 'aborted' || !Array.isArray(msg['content'])) continue
    const texts: string[] = []
    for (const block of msg['content']) {
      if (isPlainObject(block) && block['type'] === 'text' && typeof block['text'] === 'string' && block['text'] !== '') texts.push(block['text'])
    }
    if (texts.length > 0) chunks.push(texts.join('\n'))
  }
  return chunks.join('\n\n').trim()
}

export function extractLatestBtwReplyFromDetail(detail: ConversationDetail | undefined, pointer: BtwSessionState | null): string {
  if (!detail || !Array.isArray(detail.entries) || detail.entries.length === 0) return ''
  let entries = detail.entries
  if (pointer?.baselineEntryId !== undefined) {
    const idx = entries.findIndex((item) => item.id === pointer.baselineEntryId)
    if (idx !== -1) entries = entries.slice(idx + 1)
  }
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]!.kind !== 'pi.assistant') continue
    const text = extractAssistantTextFromEntry(entries[i]!)
    if (text !== '') return text
  }
  return ''
}

export function extractMarkdownChecklistItems(replyText: string): string[] {
  if (replyText.trim() === '') return []
  const items: string[] = []
  let fence: string | undefined
  for (const rawLine of replyText.split(/\r?\n/)) {
    const trimmedStart = rawLine.trimStart()
    if (fence !== undefined) { if (trimmedStart.startsWith(fence)) fence = undefined; continue }
    const fenceMatch = /^(```|~~~)/.exec(trimmedStart)
    if (fenceMatch !== null) { fence = fenceMatch[1]!; continue }
    const listMatch = /^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(trimmedStart)
    if (listMatch === null) continue
    const cleaned = collapseSingleLine(listMatch[1]!)
    if (cleaned === '') continue
    items.push(truncateEllipsis(cleaned, MAX_CHECKLIST_ITEM_CHARS))
    if (items.length >= MAX_CHECKLIST_ITEMS) break
  }
  return items
}

export interface BtwJoinReportView {
  fromProfileId?: string; parentProfileId?: string; btwConversationId?: number; question?: string
  note?: string; selected: string[]; excerpt: string; summary: string; dismissed: boolean
}

export function parseBtwJoinReportEntry(entry: ConversationEntry): BtwJoinReportView {
  const data = isPlainObject(entry.data) ? entry.data : undefined
  const meta = data && isPlainObject(data['meta']) ? data['meta'] : undefined
  const rawText = data && typeof data['text'] === 'string' ? data['text'] : ''

  const fromProfileId = trimmedStr(meta, 'fromProfileId')
  const parentProfileId = trimmedStr(meta, 'parentProfileId')
  const btwConversationId = meta && isPositiveSafeInt(meta['btwConversationId']) ? meta['btwConversationId'] : undefined
  const question = trimmedStr(meta, 'question')
  const note = trimmedStr(meta, 'note')
  const selected = meta && Array.isArray(meta['selected'])
    ? meta['selected'].filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => v.trim())
    : []
  const excerpt = trimmedStr(meta, 'excerpt') ?? rawText.trim()
  const rawSummary = collapseSingleLine(trimmedStr(meta, 'summary') ?? note ?? (selected.length > 0 ? selected.join(' · ') : excerpt))

  return {
    ...(fromProfileId !== undefined ? { fromProfileId } : {}),
    ...(parentProfileId !== undefined ? { parentProfileId } : {}),
    ...(btwConversationId !== undefined ? { btwConversationId } : {}),
    ...(question !== undefined ? { question } : {}),
    ...(note !== undefined ? { note } : {}),
    selected,
    excerpt,
    summary: truncateEllipsis(rawSummary, 180),
    dismissed: meta?.['dismissed'] === true,
  }
}
