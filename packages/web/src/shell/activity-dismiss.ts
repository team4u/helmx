import type { ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { HelmxExternalStore } from '../lib/helmx-store.js'
import { batchResultNotice } from '../lib/batch-result-notice.js'
import type { ToastNotice } from '../lib/types.js'
import { resolveOmniboxItemDismissAction, type OmniboxDismissIndicatorAction } from '../omnibox/item-helpers.js'
import type { OmniboxItem } from '../omnibox/types.js'
import { acknowledgeConversationErrors, clearErrorBatchNotice, markConversationsRead, markReadBatchNotice } from '../overview/overview-actions-model.js'

export interface ActivityDismissDeps {
  getConversation: (id: number) => ConversationSummary | undefined
  invokePluginAction: (pluginId: string, actionId: string, input?: Record<string, unknown>) => Promise<unknown>
  pushNotice: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
  t: WebMessageTranslator
}

export function readActivityConversation(store: HelmxExternalStore | null, id: number): ConversationSummary | undefined {
  const cached = store?.requestActions.conversationSummaries.getConversationSummaryState(id)
  return cached ? cached.summary : store?.getConversationSummary(id)
}

export async function executeOmniboxDismissAction(action: OmniboxDismissIndicatorAction, deps: ActivityDismissDeps): Promise<boolean> {
  const { getConversation, invokePluginAction, pushNotice, t } = deps
  if (action.kind === 'mark-conv-read') {
    const conv = getConversation(action.conversationId)
    if (!conv?.unread) return true
    const outcome = await markConversationsRead([conv])
    if (outcome.rejected > 0) { pushNotice(markReadBatchNotice(outcome, t)); return false }
    return true
  }
  if (action.kind === 'clear-conv-error') {
    const targets = action.conversationIds.map(getConversation).filter((c): c is ConversationSummary => c?.status === 'error')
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
  const { getConversation, invokePluginAction, pushNotice, t } = deps
  const convTargets: Array<{ itemId: string; conv: ConversationSummary }> = []
  const pluginTargets: Array<{ itemId: string; action: Extract<OmniboxDismissIndicatorAction, { kind: 'mark-plugin-read' }> }> = []
  for (const item of allActivityItems) {
    if (item.activity?.bucket !== 'unread_done') continue
    const action = resolveOmniboxItemDismissAction(item)
    if (action?.kind === 'mark-conv-read') {
      const conv = getConversation(action.conversationId)
      if (conv?.unread) convTargets.push({ itemId: item.id, conv })
    } else if (action?.kind === 'mark-plugin-read') {
      pluginTargets.push({ itemId: item.id, action })
    }
  }

  const tasks: Array<Promise<{ failedIds: string[]; firstError?: string }>> = []
  if (convTargets.length > 0) {
    tasks.push(markConversationsRead(convTargets.map(({ conv }) => conv)).then((outcome) => {
      const failed = new Set(outcome.failedIds)
      return { failedIds: convTargets.filter(({ conv }) => failed.has(conv.id)).map(({ itemId }) => itemId), firstError: outcome.firstError }
    }))
  }
  // The visible list is a snapshot. A plugin-wide action could also clear activity created since the click.
  for (const { itemId, action } of pluginTargets) {
    tasks.push(invokePluginAction(action.pluginId, action.actionId, { [action.itemIdParam]: action.itemId }).then(
      () => ({ failedIds: [] }),
      (err: unknown) => ({ failedIds: [itemId], firstError: err instanceof Error ? err.message : String(err) }),
    ))
  }
  const results = await Promise.all(tasks)
  const attempted = convTargets.length + pluginTargets.length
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
