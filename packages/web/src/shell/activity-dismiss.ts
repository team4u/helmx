import type { ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { batchResultNotice } from '../lib/batch-result-notice.js'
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

  const tasks: Array<Promise<{ failedIds: string[]; firstError?: string }>> = []
  if (convTargets.length > 0) {
    tasks.push(markConversationsRead(convTargets.map(({ conv }) => conv)).then((outcome) => {
      const failed = new Set(outcome.failedIds)
      return { failedIds: convTargets.filter(({ conv }) => failed.has(conv.id)).map(({ itemId }) => itemId), firstError: outcome.firstError }
    }))
  }
  for (const [key, group] of pluginGroups) {
    const markRead = (input: Record<string, unknown>, itemIds: string[]) =>
      invokePluginAction(group.pluginId, group.actionId, input).then(
        () => ({ failedIds: [] }),
        (err: unknown) => ({ failedIds: itemIds, firstError: err instanceof Error ? err.message : String(err) }),
      )
    if (group.allParam && group.items.length > 1 && !nonDoneKeys.has(key)) {
      tasks.push(markRead({ [group.allParam]: true }, group.items.map(({ itemId }) => itemId)))
    } else {
      for (const item of group.items) tasks.push(markRead({ [item.itemIdParam]: item.pluginItemId }, [item.itemId]))
    }
  }
  const results = await Promise.all(tasks)
  const attempted = convTargets.length + [...pluginGroups.values()].reduce((total, group) => total + group.items.length, 0)
  const failedIds = results.flatMap((result) => result.failedIds)
  if (attempted > 0) {
    const firstError = results.find((result) => result.firstError !== undefined)?.firstError
    const fulfilled = attempted - failedIds.length
    pushNotice(batchResultNotice(t, { fulfilled, rejected: failedIds.length, firstError }, {
      success: t('shell.activity.markReadCompleted', { count: fulfilled }),
      partial: t('shell.activity.markReadPartial'),
      failure: t('shell.overview.markReadFailedTitle'),
    }))
  }
  return failedIds
}
