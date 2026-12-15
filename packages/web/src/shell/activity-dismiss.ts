import type { ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { ToastNotice } from '../lib/types.js'
import { resolveOmniboxItemDismissAction, type OmniboxDismissIndicatorAction } from '../omnibox/item-helpers.js'
import type { OmniboxItem } from '../omnibox/types.js'
import { acknowledgeConversationErrors, clearErrorBatchNotice, markConversationsRead, markReadBatchNotice } from '../overview/overview-actions-model.js'

export interface ActivityDismissDeps {
  conversations: ReadonlyArray<ConversationSummary>
  invokePluginAction: (pluginId: string, actionId: string, input?: Record<string, unknown>) => Promise<unknown>
  pushNotice: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
  t: WebMessageTranslator
}

export async function executeOmniboxDismissAction(action: OmniboxDismissIndicatorAction, deps: ActivityDismissDeps): Promise<boolean> {
  const { conversations, invokePluginAction, pushNotice, t } = deps
  if (action.kind === 'mark-conv-read') {
    const conv = conversations.find((c) => c.id === action.conversationId)
    if (!conv?.unread) return true
    const outcome = await markConversationsRead([conv])
    if (outcome.rejected > 0) { pushNotice(markReadBatchNotice(outcome, t)); return false }
    return true
  }
  if (action.kind === 'clear-conv-error') {
    const targets = action.conversationIds.map((id) => conversations.find((c) => c.id === id)).filter((c): c is ConversationSummary => c?.status === 'error')
    if (targets.length === 0) return true
    const outcome = await acknowledgeConversationErrors(targets)
    if (outcome.rejected > 0) { pushNotice(clearErrorBatchNotice(outcome, t)); return false }
    return true
  }
  try {
    await invokePluginAction(action.pluginId, action.actionId, { [action.itemIdParam]: action.itemId })
    return true
  } catch (err: unknown) {
    pushNotice({
      type: 'notification',
      level: 'error',
      title: t(action.labelKey === 'shell.overview.dismissError' ? 'shell.overview.clearErrorFailedTitle' : 'shell.overview.markReadFailedTitle'),
      body: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

export async function executeMarkAllDoneActivityRead(
  allActivityItems: ReadonlyArray<OmniboxItem>,
  deps: ActivityDismissDeps,
): Promise<ReadonlyArray<string>> {
  const { conversations, invokePluginAction, pushNotice, t } = deps
  const doneItems = allActivityItems.filter((item) => item.activity?.bucket === 'unread_done')
  if (doneItems.length === 0) return []

  const nonDoneKeys = new Set<string>()
  for (const item of allActivityItems) {
    if (item.activity?.bucket === 'unread_done') continue
    const action = resolveOmniboxItemDismissAction(item)
    if (action?.kind === 'mark-plugin-read') nonDoneKeys.add(`${action.pluginId}\0${action.actionId}`)
  }

  const convTargets: Array<{ itemId: string; conv: ConversationSummary }> = []
  const pluginGroups = new Map<string, { pluginId: string; actionId: string; allParam?: string; items: Array<{ itemId: string; itemIdParam: string; pluginItemId: string }> }>()
  for (const item of doneItems) {
    const action = resolveOmniboxItemDismissAction(item)
    if (!action) continue
    if (action.kind === 'mark-conv-read') {
      const conv = conversations.find((c) => c.id === action.conversationId)
      if (conv?.unread) convTargets.push({ itemId: item.id, conv })
    } else if (action.kind === 'mark-plugin-read') {
      const key = `${action.pluginId}\0${action.actionId}`
      let g = pluginGroups.get(key)
      if (!g) {
        g = { pluginId: action.pluginId, actionId: action.actionId, ...(item.activity?.markRead?.allParam ? { allParam: item.activity.markRead.allParam } : {}), items: [] }
        pluginGroups.set(key, g)
      }
      g.items.push({ itemId: item.id, itemIdParam: action.itemIdParam, pluginItemId: action.itemId })
    }
  }

  const failedItemIds: string[] = []
  const tasks: Array<Promise<void>> = []
  const pushPluginErr = (err: unknown) => pushNotice({ type: 'notification', level: 'error', title: t('shell.overview.markReadFailedTitle'), body: err instanceof Error ? err.message : String(err) })

  if (convTargets.length > 0) {
    tasks.push(
      markConversationsRead(convTargets.map((e) => e.conv)).then((outcome) => {
        if (outcome.rejected > 0) { pushNotice(markReadBatchNotice(outcome, t)); for (const e of convTargets) failedItemIds.push(e.itemId) }
      }),
    )
  }
  for (const [key, g] of pluginGroups) {
    if (g.allParam && g.items.length > 1 && !nonDoneKeys.has(key)) {
      tasks.push(invokePluginAction(g.pluginId, g.actionId, { [g.allParam]: true }).then(() => {}, (err) => { pushPluginErr(err); for (const e of g.items) failedItemIds.push(e.itemId) }))
    } else {
      for (const e of g.items) {
        tasks.push(invokePluginAction(g.pluginId, g.actionId, { [e.itemIdParam]: e.pluginItemId }).then(() => {}, (err) => { pushPluginErr(err); failedItemIds.push(e.itemId) }))
      }
    }
  }
  await Promise.all(tasks)
  return failedItemIds
}
