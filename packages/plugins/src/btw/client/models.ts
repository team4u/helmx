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

export const isBtwConversation = (summary: ConversationSummary | undefined): boolean =>
  summary !== undefined && summary.ownedBy === 'helmx' && summary.tags.includes(BTW_TAG)

/** Parse leading `@<profileId> <question>` from composer `/btw` args without throwing. */
export function parseBtwSlashArgs(rawArgs: string): { profileId?: string; question: string } {
  const trimmed = rawArgs.trim()
  const match = BTW_SLASH_PROFILE_RE.exec(trimmed)
  if (match !== null) {
    const profileId = match[1]!
    const question = match[2]!.trim()
    if (question !== '') return { profileId, question }
  }
  return { question: trimmed }
}

export function parseBtwSessionState(raw: unknown): BtwSessionState | null {
  if (!isPlainObject(raw)) return null
  const id = typeof raw['id'] === 'string' ? raw['id'] : ''
  const question = typeof raw['question'] === 'string' ? raw['question'] : ''
  if (
    id === '' ||
    !isPositiveSafeInt(raw['parentConversationId']) ||
    !isPositiveSafeInt(raw['btwConversationId']) ||
    question === '' ||
    typeof raw['readOnly'] !== 'boolean' ||
    typeof raw['startedAt'] !== 'number' ||
    !Number.isFinite(raw['startedAt'])
  ) {
    return null
  }
  const profileId = typeof raw['profileId'] === 'string' && raw['profileId'].trim() !== '' ? raw['profileId'].trim() : undefined
  const parentProfileId =
    typeof raw['parentProfileId'] === 'string' && raw['parentProfileId'].trim() !== '' ? raw['parentProfileId'].trim() : undefined
  const baselineEntryId =
    typeof raw['baselineEntryId'] === 'string' && raw['baselineEntryId'] !== '' ? raw['baselineEntryId'] : undefined
  return {
    id,
    parentConversationId: raw['parentConversationId'],
    btwConversationId: raw['btwConversationId'],
    question,
    readOnly: raw['readOnly'],
    startedAt: raw['startedAt'],
    ...(profileId !== undefined ? { profileId } : {}),
    ...(parentProfileId !== undefined ? { parentProfileId } : {}),
    ...(baselineEntryId !== undefined ? { baselineEntryId } : {}),
  }
}

export function parseBtwParentPointer(raw: unknown, parentConversationId: number): BtwSessionState | null {
  const parsed = parseBtwSessionState(raw)
  return parsed !== null && parsed.parentConversationId === parentConversationId ? parsed : null
}

/** Return the target `profileId` only when `#btw` runs under a different Profile than its parent. */
export function resolveBtwCrossProfileId(
  pointer: BtwSessionState | null,
  fallbackParentProfileId?: string,
  fallbackBtwProfileId?: string,
): string | undefined {
  const targetProfile = pointer?.profileId ?? fallbackBtwProfileId
  const parentProfile = pointer?.parentProfileId ?? fallbackParentProfileId
  if (!targetProfile || !parentProfile) return undefined
  return targetProfile !== parentProfile ? targetProfile : undefined
}

export function extractBtwConversationId(raw: unknown): number | undefined {
  return isPlainObject(raw) && isPositiveSafeInt(raw['btwConversationId']) ? raw['btwConversationId'] : undefined
}

export const shouldShowBtwParentTray = (summary: ConversationSummary | undefined): boolean =>
  summary !== undefined &&
  (summary.status === 'working' || summary.status === 'blocked' || summary.status === 'error' || summary.unread === true)

export const btwParentTrayStatusLight = (summary: ConversationSummary): BtwParentTrayLightStatus =>
  summary.status === 'working' ? 'running' : summary.status === 'blocked' ? 'blocked' : summary.status === 'error' ? 'error' : 'done'

export const btwParentTrayStatusLabel = (summary: ConversationSummary, locale: HelmxLocale): string =>
  resolveBtwCopy(
    summary.status === 'working'
      ? BTW_COPY.statusWorking
      : summary.status === 'blocked'
        ? BTW_COPY.statusBlocked
        : summary.status === 'error'
          ? BTW_COPY.statusError
          : BTW_COPY.statusReady,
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

export function deriveBtwTraySnippet(
  pointer: BtwSessionState,
  summary: ConversationSummary,
  live: ConversationLive | undefined,
  locale: HelmxLocale,
): string {
  if (summary.status === 'error') {
    return (summary.lastError ? collapseSingleLine(summary.lastError) : '') || resolveBtwCopy(BTW_COPY.statusError, locale)
  }
  if (summary.status === 'blocked') {
    return (summary.doing ? collapseSingleLine(summary.doing) : '') || resolveBtwCopy(BTW_COPY.statusBlocked, locale)
  }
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
    if (!isPlainObject(msg) || msg['role'] !== 'assistant') continue
    const stopReason = msg['stopReason']
    if (stopReason === 'error' || stopReason === 'aborted') continue
    const content = msg['content']
    if (!Array.isArray(content)) continue
    const texts: string[] = []
    for (const block of content) {
      if (!isPlainObject(block)) continue
      if (block['type'] === 'text' && typeof block['text'] === 'string' && block['text'] !== '') {
        texts.push(block['text'])
      }
    }
    if (texts.length > 0) chunks.push(texts.join('\n'))
  }
  return chunks.join('\n\n').trim()
}

/**
 * Extract the latest settled assistant reply text from a `#btw` conversation's detail entries
 * (respecting `pointer.baselineEntryId` when present so forked parent history is never mistaken for a reply).
 */
export function extractLatestBtwReplyFromDetail(
  detail: ConversationDetail | undefined,
  pointer: BtwSessionState | null,
): string {
  if (detail === undefined || !Array.isArray(detail.entries) || detail.entries.length === 0) return ''
  let entries = detail.entries
  if (pointer?.baselineEntryId !== undefined) {
    const idx = entries.findIndex((item) => item.id === pointer.baselineEntryId)
    if (idx !== -1) entries = entries.slice(idx + 1)
  }
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!
    if (entry.kind !== 'pi.assistant') continue
    const text = extractAssistantTextFromEntry(entry)
    if (text !== '') return text
  }
  return ''
}

/**
 * Extract markdown checklist / bullet / numbered list items from a settled `#btw` reply
 * so the user can selectively uncheck points before sending back to the main conversation.
 */
export function extractMarkdownChecklistItems(replyText: string): string[] {
  if (replyText.trim() === '') return []
  const items: string[] = []
  let fence: string | undefined

  for (const rawLine of replyText.split(/\r?\n/)) {
    const trimmedStart = rawLine.trimStart()
    if (fence !== undefined) {
      if (trimmedStart.startsWith(fence)) fence = undefined
      continue
    }
    const fenceMatch = /^(```|~~~)/.exec(trimmedStart)
    if (fenceMatch !== null) {
      fence = fenceMatch[1]!
      continue
    }

    const listMatch = /^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(trimmedStart)
    if (listMatch === null) continue
    const cleaned = collapseSingleLine(listMatch[1]!)
    if (cleaned === '') continue
    const bounded =
      cleaned.length <= MAX_CHECKLIST_ITEM_CHARS
        ? cleaned
        : `${cleaned.slice(0, MAX_CHECKLIST_ITEM_CHARS - 1).trimEnd()}…`
    items.push(bounded)
    if (items.length >= MAX_CHECKLIST_ITEMS) break
  }

  return items
}

export interface BtwJoinReportView {
  fromProfileId?: string
  parentProfileId?: string
  btwConversationId?: number
  question?: string
  note?: string
  selected: string[]
  excerpt: string
  summary: string
  dismissed: boolean
}

/** Parse a `helmx.input` entry carrying `meta.renderer === 'btw:join-report'` into a display view model. */
export function parseBtwJoinReportEntry(entry: ConversationEntry): BtwJoinReportView {
  const data = isPlainObject(entry.data) ? entry.data : undefined
  const meta = data !== undefined && isPlainObject(data['meta']) ? data['meta'] : undefined
  const rawText = data !== undefined && typeof data['text'] === 'string' ? data['text'] : ''

  const fromProfileId =
    meta !== undefined && typeof meta['fromProfileId'] === 'string' && meta['fromProfileId'].trim() !== ''
      ? meta['fromProfileId'].trim()
      : undefined
  const parentProfileId =
    meta !== undefined && typeof meta['parentProfileId'] === 'string' && meta['parentProfileId'].trim() !== ''
      ? meta['parentProfileId'].trim()
      : undefined
  const btwConversationId =
    meta !== undefined && isPositiveSafeInt(meta['btwConversationId']) ? meta['btwConversationId'] : undefined
  const question =
    meta !== undefined && typeof meta['question'] === 'string' && meta['question'].trim() !== ''
      ? meta['question'].trim()
      : undefined
  const note =
    meta !== undefined && typeof meta['note'] === 'string' && meta['note'].trim() !== ''
      ? meta['note'].trim()
      : undefined
  const selected =
    meta !== undefined && Array.isArray(meta['selected'])
      ? meta['selected'].filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => v.trim())
      : []
  const excerpt =
    meta !== undefined && typeof meta['excerpt'] === 'string' && meta['excerpt'].trim() !== ''
      ? meta['excerpt'].trim()
      : rawText.trim()
  const rawSummary =
    meta !== undefined && typeof meta['summary'] === 'string' && meta['summary'].trim() !== ''
      ? collapseSingleLine(meta['summary'])
      : collapseSingleLine(note ?? (selected.length > 0 ? selected.join(' · ') : excerpt))
  const summary = rawSummary.length <= 180 ? rawSummary : `${rawSummary.slice(0, 179).trimEnd()}…`
  const dismissed = meta !== undefined && meta['dismissed'] === true

  return {
    ...(fromProfileId !== undefined ? { fromProfileId } : {}),
    ...(parentProfileId !== undefined ? { parentProfileId } : {}),
    ...(btwConversationId !== undefined ? { btwConversationId } : {}),
    ...(question !== undefined ? { question } : {}),
    ...(note !== undefined ? { note } : {}),
    selected,
    excerpt,
    summary,
    dismissed,
  }
}
