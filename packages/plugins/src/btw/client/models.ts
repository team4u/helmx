/** Pure parsers and attention-gated view-model helpers for `builtin:btw` (zero React/DOM deps). */
import type { ConversationLive, ConversationSummary } from '@helmx/protocol/browser'
import type { HelmxLocale } from '@helmx/ui'
import { BTW_COPY, resolveBtwCopy } from './copy.ts'
import { BTW_TAG, type BtwSessionState } from './types.ts'

export type BtwParentTrayLightStatus = 'running' | 'blocked' | 'error' | 'done'

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const isPositiveSafeInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1
const collapseSingleLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

export const isBtwConversation = (summary: ConversationSummary | undefined): boolean =>
  summary !== undefined && summary.ownedBy === 'helmx' && summary.tags.includes(BTW_TAG)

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
  return {
    id,
    parentConversationId: raw['parentConversationId'],
    btwConversationId: raw['btwConversationId'],
    question,
    readOnly: raw['readOnly'],
    startedAt: raw['startedAt'],
  }
}

export function parseBtwParentPointer(raw: unknown, parentConversationId: number): BtwSessionState | null {
  const parsed = parseBtwSessionState(raw)
  return parsed !== null && parsed.parentConversationId === parentConversationId ? parsed : null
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
