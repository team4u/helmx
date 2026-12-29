import { HELMX_LOCALES, resolveLocalizedText, type HelmxLocale, type LocalizedText, type ScreenActivityMarkReadSpec } from '@helmx/protocol/browser'
import type { OmniboxItem } from './types.js'

export function extractLocalizedStrings(text: LocalizedText | undefined): string[] {
  if (text === undefined) return []
  if (typeof text === 'string') {
    const t = text.trim()
    return t !== '' ? [t] : []
  }
  const seen = new Set<string>()
  const out: string[] = []
  const push = (val: unknown) => {
    if (typeof val !== 'string') return
    const t = val.trim()
    if (t !== '' && !seen.has(t)) { seen.add(t); out.push(t) }
  }
  for (const loc of HELMX_LOCALES) push(text[loc])
  for (const val of Object.values(text)) push(val)
  return out
}

export function resolveOptionalLocalizedText(text: LocalizedText | undefined, locale: HelmxLocale): string | undefined {
  if (text === undefined) return undefined
  const resolved = resolveLocalizedText(text, locale).trim()
  return resolved !== '' ? resolved : undefined
}

export function dedupeStrings(values: ReadonlyArray<string | undefined | null>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values) {
    if (typeof raw !== 'string') continue
    const t = raw.trim()
    if (t === '') continue
    const key = t.toLowerCase()
    if (!seen.has(key)) { seen.add(key); out.push(t) }
  }
  return out
}

export function canSplitOmniboxItem(item: OmniboxItem): boolean {
  if (item.intent.type === 'new-topic' || item.intent.type === 'navigate' || item.intent.type === 'workspace-file') return true
  return (item.intent.type === 'activate-tab' || item.intent.type === 'reopen-closed-tab') && item.intent.splitTarget !== undefined
}

export type OmniboxDismissIndicatorAction =
  | { readonly kind: 'mark-conv-read'; readonly conversationId: number; readonly labelKey: 'shell.overview.markRead'; readonly footerKey: 'modals.omnibox.footerMarkRead' }
  | { readonly kind: 'clear-conv-error'; readonly conversationIds: ReadonlyArray<number>; readonly labelKey: 'shell.overview.dismissError'; readonly footerKey: 'modals.omnibox.footerDismissError' }
  | {
      readonly kind: 'mark-plugin-read'
      readonly pluginId: string
      readonly actionId: string
      readonly itemIdParam: string
      readonly itemId: string
      readonly labelKey: 'shell.overview.markRead' | 'shell.overview.dismissError'
      readonly footerKey: 'modals.omnibox.footerMarkRead' | 'modals.omnibox.footerDismissError'
    }

export const clearConvError = (conversationIds: ReadonlyArray<number>): OmniboxDismissIndicatorAction => ({
  kind: 'clear-conv-error', conversationIds, labelKey: 'shell.overview.dismissError', footerKey: 'modals.omnibox.footerDismissError',
})
export const markConvRead = (conversationId: number): OmniboxDismissIndicatorAction => ({
  kind: 'mark-conv-read', conversationId, labelKey: 'shell.overview.markRead', footerKey: 'modals.omnibox.footerMarkRead',
})

export function markPluginRead(
  pluginId: string, itemId: string, markRead: ScreenActivityMarkReadSpec, failed: boolean,
): OmniboxDismissIndicatorAction {
  return {
    kind: 'mark-plugin-read', pluginId, itemId, actionId: markRead.actionId, itemIdParam: markRead.itemIdParam ?? 'id',
    labelKey: failed ? 'shell.overview.dismissError' : 'shell.overview.markRead',
    footerKey: failed ? 'modals.omnibox.footerDismissError' : 'modals.omnibox.footerMarkRead',
  }
}

export function resolveOmniboxItemDismissAction(item: OmniboxItem | undefined): OmniboxDismissIndicatorAction | null {
  if (item === undefined) return null
  const act = item.activity
  if (act !== undefined) {
    if (act.sourceKind === 'conversation') {
      if (act.erroredConversationIds?.length) return clearConvError(act.erroredConversationIds)
      return act.unreadConversationId !== undefined ? markConvRead(act.unreadConversationId) : null
    }
    if (act.markRead !== undefined && act.pluginId !== undefined && act.pluginItemId !== undefined) {
      return markPluginRead(act.pluginId, act.pluginItemId, act.markRead, act.statusTone === 'failed')
    }
    return null
  }
  if (item.conv !== undefined) {
    if (item.conv.status === 'error') return clearConvError([item.conv.id])
    if ((!item.workspaceTabStatusTone || item.workspaceTabStatusTone === 'done') && item.conv.unread && item.conv.status === 'done') return markConvRead(item.conv.id)
  }
  return null
}

export function canPreviewOmniboxItem(item: OmniboxItem): boolean {
  return item.intent.type === 'workspace-file'
    || item.conv !== undefined
    || item.kind === 'message'
    || item.activity !== undefined
    || item.subtitle !== undefined
    || item.providerModels !== undefined
    || item.breadcrumb !== undefined
    || item.statusBadge !== undefined
}
