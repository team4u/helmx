/** Pure parsers and attention-gated view-model helpers for `builtin:btw` (zero React/DOM deps). */
import { isPosInt, isRecord, readTrimmedString, truncateText } from '@helmx/plugin-client'
import type { ConversationSummary, TimelineRendererProps } from '@helmx/protocol/browser'
import type { HelmxLocale } from '@helmx/ui'
import { BTW_COPY, resolveBtwCopy } from './copy.ts'
import { BTW_TAG, type BtwSessionState, type BtwTurn } from './types.ts'

export type BtwParentTrayLightStatus = 'running' | 'blocked' | 'error' | 'done'

const BTW_SLASH_PROFILE_RE = /^@([a-z0-9][a-z0-9-]{0,63})\s+([\s\S]+)$/

const isPlainObject = isRecord
const isPositiveSafeInt = isPosInt
const collapseSingleLine = (text: string): string => text.replace(/\s+/g, ' ').trim()
const truncateEllipsis = (text: string, max: number): string => truncateText(text, max, { trimEnd: true })
const trimmedStr = (obj: Record<string, unknown> | undefined, key: string): string | undefined =>
  obj ? readTrimmedString(obj, key) : undefined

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
  const interruption = raw['interruption']
  if (interruption !== undefined && interruption !== 'timeout' && interruption !== 'aborted') return null
  const rawBaseline = raw['baselineEntryId']
  const baselineEntryId = typeof rawBaseline === 'number' && Number.isSafeInteger(rawBaseline) && rawBaseline > 0 ? rawBaseline : undefined
  return {
    id, parentConversationId: raw['parentConversationId'], btwConversationId: raw['btwConversationId'],
    question, readOnly: raw['readOnly'], startedAt: raw['startedAt'],
    ...(profileId !== undefined ? { profileId } : {}),
    ...(parentProfileId !== undefined ? { parentProfileId } : {}),
    ...(interruption ? { interruption } : {}),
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

export function requireBtwConversationId(result: unknown, sourceId: number, zh: boolean) {
  const id = extractBtwConversationId(result)
  if (!id || id === sourceId) throw new Error(zh ? '未收到临时会话编号。' : 'Missing side conversation ID.')
  return id
}

export function btwInterruptionHint(pointer: BtwSessionState | null, summary: ConversationSummary | undefined) {
  if (summary?.status !== 'idle' || !pointer?.interruption) return undefined
  return pointer.interruption === 'timeout' ? BTW_COPY.statusTimeout : BTW_COPY.statusAborted
}

export const shouldShowBtwParentTray = (summary: ConversationSummary | undefined, pointer: BtwSessionState | null = null): boolean =>
  summary !== undefined && (summary.status === 'working' || summary.status === 'blocked' || summary.status === 'error' || summary.unread === true || !!btwInterruptionHint(pointer, summary))

export const btwParentTrayStatusLight = (summary: ConversationSummary): BtwParentTrayLightStatus =>
  summary.status === 'working' ? 'running' : summary.status === 'blocked' ? 'blocked' : summary.status === 'error' ? 'error' : 'done'

export const btwParentTrayStatusLabel = (summary: ConversationSummary, locale: HelmxLocale): string =>
  resolveBtwCopy(
    summary.status === 'working' ? BTW_COPY.statusWorking
      : summary.status === 'blocked' ? BTW_COPY.statusBlocked
        : summary.status === 'error' ? BTW_COPY.statusError : BTW_COPY.statusReady,
    locale,
  )

export function deriveBtwTraySnippet(pointer: BtwSessionState, summary: ConversationSummary, locale: HelmxLocale): string {
  if (summary.status === 'error') return (summary.lastError ? collapseSingleLine(summary.lastError) : '') || resolveBtwCopy(BTW_COPY.statusError, locale)
  const hint = btwInterruptionHint(pointer, summary)
  return hint ? resolveBtwCopy(hint, locale) : collapseSingleLine(pointer.question) || resolveBtwCopy(BTW_COPY.readyHint, locale)
}

export interface BtwJoinReportView {
  fromProfileId?: string; btwConversationId?: number; note?: string; turns: BtwTurn[]; summary: string
}

export function parseBtwJoinReportEntry(entry: TimelineRendererProps['entry']): BtwJoinReportView {
  const data = isPlainObject(entry.data) ? entry.data : undefined
  const meta = data && isPlainObject(data['meta']) ? data['meta'] : undefined
  const turns = Array.isArray(meta?.['turns']) ? meta['turns'].filter((v): v is BtwTurn =>
    isPlainObject(v) && isPositiveSafeInt(v['id']) && typeof v['question'] === 'string' && typeof v['answer'] === 'string') : []
  const fromProfileId = trimmedStr(meta, 'fromProfileId')
  const btwConversationId = meta && isPositiveSafeInt(meta['btwConversationId']) ? meta['btwConversationId'] : undefined
  const source = fromProfileId ? `@${fromProfileId}` : btwConversationId ? `#${btwConversationId}` : undefined
  const question = turns.find(turn => turn.question.trim())?.question
  return {
    fromProfileId, btwConversationId,
    note: trimmedStr(meta, 'note'), turns,
    summary: truncateEllipsis(collapseSingleLine([source, question].filter(Boolean).join(' · ')), 80),
  }
}
