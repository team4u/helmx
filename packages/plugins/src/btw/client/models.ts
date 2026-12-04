/**
 * Pure parsers and attention-gated view-model helpers for `builtin:btw` (zero React/DOM deps).
 */
import type { ConversationLive, ConversationSummary } from '@helmx/protocol/browser'
import type { HelmxLocale } from '@helmx/ui'
import { BTW_COPY, resolveBtwCopy } from './copy.ts'
import { BTW_TAG, type BtwSessionState } from './types.ts'

export type BtwParentTrayLightStatus = 'running' | 'blocked' | 'error' | 'done'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

/** True when a conversation is an active managed temporary `#btw` thread. */
export function isBtwConversation(summary: ConversationSummary | undefined): boolean {
  return summary !== undefined && summary.ownedBy === 'helmx' && summary.tags.includes(BTW_TAG)
}

/** Parse a `BtwSessionState` pointer from `ctx.sessionDoc('btw')`. */
export function parseBtwSessionState(raw: unknown): BtwSessionState | null {
  if (!isPlainObject(raw)) return null
  const id = typeof raw['id'] === 'string' ? raw['id'] : ''
  const parentConversationId = raw['parentConversationId']
  const btwConversationId = raw['btwConversationId']
  const question = typeof raw['question'] === 'string' ? raw['question'] : ''
  const readOnly = raw['readOnly']
  const startedAt = raw['startedAt']

  if (
    id === '' ||
    !isPositiveSafeInt(parentConversationId) ||
    !isPositiveSafeInt(btwConversationId) ||
    question === '' ||
    typeof readOnly !== 'boolean' ||
    typeof startedAt !== 'number' ||
    !Number.isFinite(startedAt)
  ) {
    return null
  }

  return {
    id,
    parentConversationId,
    btwConversationId,
    question,
    readOnly,
    startedAt,
  }
}

/** Parse the `#parent` pointer and verify it belongs to `parentConversationId`. */
export function parseBtwParentPointer(raw: unknown, parentConversationId: number): BtwSessionState | null {
  const parsed = parseBtwSessionState(raw)
  if (parsed === null || parsed.parentConversationId !== parentConversationId) return null
  return parsed
}

/** Extract `btwConversationId` from an `ask` action response payload. */
export function extractBtwConversationId(raw: unknown): number | undefined {
  if (!isPlainObject(raw)) return undefined
  const id = raw['btwConversationId']
  return isPositiveSafeInt(id) ? id : undefined
}

/**
 * Attention-gated visibility rule for `#parent`'s composer dock tray:
 * only show while `#btw` needs attention (`working | blocked | error` or `unread === true`).
 * Once read in the right stage (`unread === false` and `status === 'idle'`), returns `false` (`0px`).
 */
export function shouldShowBtwParentTray(summary: ConversationSummary | undefined): boolean {
  if (summary === undefined) return false
  return (
    summary.status === 'working' ||
    summary.status === 'blocked' ||
    summary.status === 'error' ||
    summary.unread === true
  )
}

export function btwParentTrayStatusLight(summary: ConversationSummary): BtwParentTrayLightStatus {
  if (summary.status === 'working') return 'running'
  if (summary.status === 'blocked') return 'blocked'
  if (summary.status === 'error') return 'error'
  return 'done'
}

export function btwParentTrayStatusLabel(summary: ConversationSummary, locale: HelmxLocale): string {
  if (summary.status === 'working') return resolveBtwCopy(BTW_COPY.statusWorking, locale)
  if (summary.status === 'blocked') return resolveBtwCopy(BTW_COPY.statusBlocked, locale)
  if (summary.status === 'error') return resolveBtwCopy(BTW_COPY.statusError, locale)
  return resolveBtwCopy(BTW_COPY.statusReady, locale)
}

function collapseSingleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function lastNonEmptyLine(text: string): string {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim() ?? ''
    if (trimmed !== '') return collapseSingleLine(trimmed)
  }
  return ''
}

/** Derive a concise single-line summary for `#parent`'s attention-gated dock row. */
export function deriveBtwTraySnippet(
  pointer: BtwSessionState,
  summary: ConversationSummary,
  live: ConversationLive | undefined,
  locale: HelmxLocale,
): string {
  if (summary.status === 'error') {
    const err = summary.lastError !== undefined ? collapseSingleLine(summary.lastError) : ''
    return err !== '' ? err : resolveBtwCopy(BTW_COPY.statusError, locale)
  }
  if (summary.status === 'blocked') {
    const doing = summary.doing !== undefined ? collapseSingleLine(summary.doing) : ''
    return doing !== '' ? doing : resolveBtwCopy(BTW_COPY.statusBlocked, locale)
  }
  if (summary.status === 'working') {
    const doing = summary.doing !== undefined ? collapseSingleLine(summary.doing) : ''
    if (doing !== '') return doing
    if (live !== undefined) {
      const line = lastNonEmptyLine(live.text)
      if (line !== '') return line
      const runningTool = [...live.tools].reverse().find((t) => t.status === 'running')
      if (runningTool !== undefined && runningTool.toolName !== '') {
        return runningTool.toolName
      }
    }
    return collapseSingleLine(pointer.question) || resolveBtwCopy(BTW_COPY.statusWorking, locale)
  }
  const q = collapseSingleLine(pointer.question)
  return q !== '' ? q : resolveBtwCopy(BTW_COPY.readyHint, locale)
}
