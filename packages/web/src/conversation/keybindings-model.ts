/** Pure Composer/standby keyboard-flow helpers (one function per shortcut). */
import { isDirectHumanInput, type QueuedConversationInput } from '@helmx/protocol/browser'

export const COMPOSER_SHORTCUTS = {
  toggleModelPicker: 'Ctrl+L',
  togglePlusMenu: 'Ctrl+;',
  togglePlanMode: 'Ctrl+.',
  recallQueuedOrHistory: '↑',
  sendOrSteer: 'Enter',
  followUpWhenBusy: 'Mod+Enter',
  newline: 'Shift+Enter',
  dismissOrCancelEdit: 'Esc',
} as const

export interface KeyModifiersShape {
  key: string
  shiftKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
}

export const isPlainArrowUpEvent = (e: KeyModifiersShape): boolean =>
  e.key === 'ArrowUp' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey

export const isComposerSubmitEnterEvent = (e: Pick<KeyModifiersShape, 'key' | 'shiftKey' | 'altKey'>): boolean =>
  e.key === 'Enter' && !e.shiftKey && !e.altKey

export const isCaretAtFirstLine = (value: string, selectionStart: number | null): boolean =>
  !value.slice(0, Math.max(0, Math.min(value.length, selectionStart ?? 0))).includes('\n')

export const canRecallOnArrowUp = (value: string, selectionStart: number | null): boolean =>
  value === '' && isCaretAtFirstLine(value, selectionStart)

export function latestRecallableQueuedInput(
  queuedInputs: ReadonlyArray<QueuedConversationInput> | undefined,
): QueuedConversationInput | undefined {
  if (!Array.isArray(queuedInputs) || queuedInputs.length === 0) return undefined
  let latest: QueuedConversationInput | undefined
  let latestTs = 0
  for (const item of queuedInputs) {
    if (!item || !isDirectHumanInput(item) || !Number.isSafeInteger(item.submissionId) || item.submissionId <= 0 || typeof item.text !== 'string') continue
    const ts = typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : 0
    if (latest === undefined || ts > latestTs || (ts === latestTs && item.submissionId > latest.submissionId)) {
      latest = item
      latestTs = ts
    }
  }
  return latest
}
