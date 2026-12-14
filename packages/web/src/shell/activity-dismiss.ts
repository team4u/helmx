/**
 * Shared dismiss / mark-read execution helpers for Omnibox (`activity` and all
 * other scopes) and mobile `<GlobalActivityList>` inline preview.
 *
 * Reuses `markConversationsRead` / `acknowledgeConversationErrors` (CAS
 * `expectedStateSeq` watermarks) and declarative plugin `markRead` actions
 * (zero plugin-ID hardcoding).
 */
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { ToastNotice } from '../lib/types.js'
import {
  resolveOmniboxItemDismissAction,
  type OmniboxDismissIndicatorAction,
} from '../omnibox/item-helpers.js'
import type { OmniboxItem } from '../omnibox/types.js'
import {
  acknowledgeConversationErrors,
  clearErrorBatchNotice,
  markConversationsRead,
  markReadBatchNotice,
} from '../overview/overview-actions-model.js'

export interface ActivityDismissDeps {
  conversations: ReadonlyArray<ConversationSummary>
  invokePluginAction: (pluginId: string, actionId: string, input?: Record<string, unknown>) => Promise<unknown>
  pushNotice: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
  t: WebMessageTranslator
}

export async function executeOmniboxDismissAction(
  action: OmniboxDismissIndicatorAction,
  deps: ActivityDismissDeps,
): Promise<boolean> {
  const { conversations, invokePluginAction, pushNotice, t } = deps
  if (action.kind === 'mark-conv-read') {
    const conv = conversations.find((c) => c.id === action.conversationId)
    if (conv === undefined || !conv.unread) return true
    const outcome = await markConversationsRead([conv])
    if (outcome.rejected > 0) {
      pushNotice(markReadBatchNotice(outcome, t))
      return false
    }
    return true
  }

  if (action.kind === 'clear-conv-error') {
    const targets = action.conversationIds
      .map((id) => conversations.find((c) => c.id === id))
      .filter((c): c is ConversationSummary => c !== undefined && c.status === 'error')
    if (targets.length === 0) return true
    const outcome = await acknowledgeConversationErrors(targets)
    if (outcome.rejected > 0) {
      pushNotice(clearErrorBatchNotice(outcome, t))
      return false
    }
    return true
  }

  try {
    await invokePluginAction(action.pluginId, action.actionId, {
      [action.itemIdParam]: action.itemId,
    })
    return true
  } catch (err: unknown) {
    const isFailed = action.labelKey === 'shell.overview.dismissError'
    pushNotice({
      type: 'notification',
      level: 'error',
      title: isFailed
        ? t('shell.overview.clearErrorFailedTitle')
        : t('shell.overview.markReadFailedTitle'),
      body: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

/**
 * Batch-dismiss all eligible items in the `unread_done` bucket.
 *
 * For plugins that declare `allParam` (e.g. `all: true`), only uses batch `all`
 * when that plugin has NO dismissible items outside `unread_done` (so clicking
 * "Mark all read" on `Completed` never silently clears unacknowledged `failed`
 * items in `Needs attention`).
 */
export async function executeMarkAllDoneActivityRead(
  allActivityItems: ReadonlyArray<OmniboxItem>,
  deps: ActivityDismissDeps,
): Promise<ReadonlyArray<string>> {
  const { conversations, invokePluginAction, pushNotice, t } = deps
  const doneItems = allActivityItems.filter((item) => item.activity?.bucket === 'unread_done')
  if (doneItems.length === 0) return []

  const nonDonePluginActionKeys = new Set<string>()
  for (const item of allActivityItems) {
    if (item.activity?.bucket === 'unread_done') continue
    const action = resolveOmniboxItemDismissAction(item)
    if (action?.kind === 'mark-plugin-read') {
      nonDonePluginActionKeys.add(`${action.pluginId}\0${action.actionId}`)
    }
  }

  const convTargets: Array<{ itemId: string; conv: ConversationSummary }> = []
  const pluginGroups = new Map<
    string,
    {
      pluginId: string
      actionId: string
      allParam?: string
      items: Array<{ itemId: string; itemIdParam: string; pluginItemId: string }>
    }
  >()

  for (const item of doneItems) {
    const action = resolveOmniboxItemDismissAction(item)
    if (action === null) continue
    if (action.kind === 'mark-conv-read') {
      const conv = conversations.find((c) => c.id === action.conversationId)
      if (conv !== undefined && conv.unread) {
        convTargets.push({ itemId: item.id, conv })
      }
    } else if (action.kind === 'mark-plugin-read') {
      const key = `${action.pluginId}\0${action.actionId}`
      let group = pluginGroups.get(key)
      if (group === undefined) {
        group = {
          pluginId: action.pluginId,
          actionId: action.actionId,
          ...(item.activity?.markRead?.allParam !== undefined
            ? { allParam: item.activity.markRead.allParam }
            : {}),
          items: [],
        }
        pluginGroups.set(key, group)
      }
      group.items.push({
        itemId: item.id,
        itemIdParam: action.itemIdParam,
        pluginItemId: action.itemId,
      })
    }
  }

  const failedItemIds: string[] = []

  const tasks: Array<Promise<void>> = []
  if (convTargets.length > 0) {
    tasks.push(
      markConversationsRead(convTargets.map((entry) => entry.conv)).then((outcome) => {
        if (outcome.rejected > 0) {
          pushNotice(markReadBatchNotice(outcome, t))
          for (const entry of convTargets) failedItemIds.push(entry.itemId)
        }
      }),
    )
  }

  for (const [key, group] of pluginGroups) {
    const canUseBatchAll =
      group.allParam !== undefined &&
      group.items.length > 1 &&
      !nonDonePluginActionKeys.has(key)

    if (canUseBatchAll) {
      tasks.push(
        invokePluginAction(group.pluginId, group.actionId, { [group.allParam!]: true }).then(
          () => {},
          (err: unknown) => {
            pushNotice({
              type: 'notification',
              level: 'error',
              title: t('shell.overview.markReadFailedTitle'),
              body: err instanceof Error ? err.message : String(err),
            })
            for (const entry of group.items) failedItemIds.push(entry.itemId)
          },
        ),
      )
    } else {
      for (const entry of group.items) {
        tasks.push(
          invokePluginAction(group.pluginId, group.actionId, {
            [entry.itemIdParam]: entry.pluginItemId,
          }).then(
            () => {},
            (err: unknown) => {
              pushNotice({
                type: 'notification',
                level: 'error',
                title: t('shell.overview.markReadFailedTitle'),
                body: err instanceof Error ? err.message : String(err),
              })
              failedItemIds.push(entry.itemId)
            },
          ),
        )
      }
    }
  }

  await Promise.all(tasks)
  return failedItemIds
}
