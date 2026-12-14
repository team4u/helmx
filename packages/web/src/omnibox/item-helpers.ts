/**
 * Pure bilingual extraction and text helpers shared across Omnibox domain modules.
 */
import { HELMX_LOCALES, resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/protocol/browser'
import type { OmniboxItem } from './types.js'

/** Extracts every non-empty localized variant from a `LocalizedText` for bilingual indexing. */
export function extractLocalizedStrings(text: LocalizedText | undefined): string[] {
  if (text === undefined) return []
  if (typeof text === 'string') {
    const trimmed = text.trim()
    return trimmed !== '' ? [trimmed] : []
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const loc of HELMX_LOCALES) {
    const val = text[loc]
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed !== '' && !seen.has(trimmed)) {
        seen.add(trimmed)
        out.push(trimmed)
      }
    }
  }
  for (const val of Object.values(text)) {
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed !== '' && !seen.has(trimmed)) {
        seen.add(trimmed)
        out.push(trimmed)
      }
    }
  }
  return out
}

export function resolveOptionalLocalizedText(
  text: LocalizedText | undefined,
  locale: HelmxLocale,
): string | undefined {
  if (text === undefined) return undefined
  const resolved = resolveLocalizedText(text, locale).trim()
  return resolved !== '' ? resolved : undefined
}

export function dedupeStrings(values: ReadonlyArray<string | undefined | null>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed === '') continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

export function canSplitOmniboxItem(item: OmniboxItem): boolean {
  if (item.intent.type === 'navigate' || item.intent.type === 'workspace-file') return true
  if (item.intent.type === 'activate-tab' || item.intent.type === 'reopen-closed-tab') {
    return item.intent.splitTarget !== undefined
  }
  return false
}

export type OmniboxDismissIndicatorAction =
  | {
      readonly kind: 'mark-conv-read'
      readonly conversationId: number
      readonly labelKey: 'shell.overview.markRead'
      readonly footerKey: 'modals.omnibox.footerMarkRead'
    }
  | {
      readonly kind: 'clear-conv-error'
      readonly conversationIds: ReadonlyArray<number>
      readonly labelKey: 'shell.overview.dismissError'
      readonly footerKey: 'modals.omnibox.footerDismissError'
    }
  | {
      readonly kind: 'mark-plugin-read'
      readonly pluginId: string
      readonly actionId: string
      readonly itemIdParam: string
      readonly itemId: string
      readonly labelKey: 'shell.overview.markRead' | 'shell.overview.dismissError'
      readonly footerKey: 'modals.omnibox.footerMarkRead' | 'modals.omnibox.footerDismissError'
    }

/**
 * Resolve whether an Omnibox/Activity item carries an honestly dismissible
 * status indicator (`unread_done` mark-read, conversation tree `clearError`,
 * or declarative plugin `markRead`). Never dismisses live `working` or `blocked`.
 */
export function resolveOmniboxItemDismissAction(
  item: OmniboxItem | undefined,
): OmniboxDismissIndicatorAction | null {
  if (item === undefined) return null
  const act = item.activity
  if (act !== undefined) {
    if (act.sourceKind === 'conversation') {
      if (act.erroredConversationIds !== undefined && act.erroredConversationIds.length > 0) {
        return {
          kind: 'clear-conv-error',
          conversationIds: act.erroredConversationIds,
          labelKey: 'shell.overview.dismissError',
          footerKey: 'modals.omnibox.footerDismissError',
        }
      }
      if (act.unreadConversationId !== undefined) {
        return {
          kind: 'mark-conv-read',
          conversationId: act.unreadConversationId,
          labelKey: 'shell.overview.markRead',
          footerKey: 'modals.omnibox.footerMarkRead',
        }
      }
      return null
    }
    if (act.markRead !== undefined && act.pluginId !== undefined && act.pluginItemId !== undefined) {
      const isFailed = act.statusTone === 'failed'
      return {
        kind: 'mark-plugin-read',
        pluginId: act.pluginId,
        actionId: act.markRead.actionId,
        itemIdParam: act.markRead.itemIdParam ?? 'id',
        itemId: act.pluginItemId,
        labelKey: isFailed ? 'shell.overview.dismissError' : 'shell.overview.markRead',
        footerKey: isFailed ? 'modals.omnibox.footerDismissError' : 'modals.omnibox.footerMarkRead',
      }
    }
    return null
  }
  if (item.conv !== undefined) {
    if (item.conv.status === 'error') {
      return {
        kind: 'clear-conv-error',
        conversationIds: [item.conv.id],
        labelKey: 'shell.overview.dismissError',
        footerKey: 'modals.omnibox.footerDismissError',
      }
    }
    if (item.conv.unread === true && item.conv.status === 'done') {
      return {
        kind: 'mark-conv-read',
        conversationId: item.conv.id,
        labelKey: 'shell.overview.markRead',
        footerKey: 'modals.omnibox.footerMarkRead',
      }
    }
  }
  return null
}

export function canPreviewOmniboxItem(item: OmniboxItem): boolean {
  if (item.intent.type === 'workspace-file') return true
  if (item.conv !== undefined || item.kind === 'message' || item.activity !== undefined) return true
  return (
    item.subtitle !== undefined ||
    item.providerModels !== undefined ||
    item.breadcrumb !== undefined ||
    item.statusBadge !== undefined
  )
}
