import type { ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { hasConversationStatusLight, type StatusAggregateCounts } from '../shell/background-activity-model.js'
import { unreadCompletion, type ConversationBackgroundActivity } from '../shell/conversation-status-model.js'
import { isConversationArchivable, isConversationBulkSelectable, isConversationDeletable } from '../shell/sidebar-model.js'
import { unreadResultTarget } from './overview-actions-model.js'
import type { OverviewCard, OverviewDescendant } from './overview-model.js'
import { resolveOverviewCardRunStartedAt, resolveOverviewCardWaitingSince, resolveOverviewDescendantChipAnchor } from './overview-timing.js'

export const hasConversationRowActions = (options: {
  conversation: Pick<ConversationSummary, 'id' | 'parentConversationId' | 'ownedBy' | 'tags' | 'status'>
  enableDelete?: boolean
  prependItemsCount?: number
}): boolean =>
  (options.prependItemsCount ?? 0) > 0 ||
  isConversationArchivable(options.conversation) ||
  (options.enableDelete === true && isConversationDeletable(options.conversation))

export const conversationItemTitle = (conv: Pick<ConversationSummary, 'id' | 'title'>, t: WebMessageTranslator): string =>
  conv.title || t('conv.labelWithId', { id: conv.id })

export const conversationRemoteNodeId = (conv: Pick<ConversationSummary, 'nodeId'>): string | null =>
  conv.nodeId !== undefined && conv.nodeId !== 'local' ? conv.nodeId : null

export const batchToggleLabel = (titleText: string, t: WebMessageTranslator): string => `${titleText} · ${t('shell.overview.batchToggleCard')}`
export const batchModeToggleLabel = (batchMode: boolean, t: WebMessageTranslator): string => t(batchMode ? 'shell.agents.exitBulk' : 'shell.agents.manageBulk')

export interface ConversationStatusIndication {
  conv: ConversationSummary
  background: ConversationBackgroundActivity | undefined
  aggregate: StatusAggregateCounts | undefined
  showDone: boolean
  hasLight: boolean
}

function resolveConversationStatusIndication(input: Omit<ConversationStatusIndication, 'hasLight'>): ConversationStatusIndication {
  return { ...input, hasLight: hasConversationStatusLight(input) }
}

export interface ConversationTreeItemModel {
  root: ConversationSummary
  titleText: string
  errorText: string | undefined
  remoteNodeId: string | null
  waitingSince: number | undefined
  runningSince: number | undefined
  selectable: boolean
  status: ConversationStatusIndication
}

export function conversationCardStatus(card: OverviewCard, viewedConversationIds: ReadonlySet<number>) {
  return resolveConversationStatusIndication({
    conv: card.root,
    aggregate: {
      errorCount: Number(card.hasError || !!card.trackedFailure),
      waitingCount: Number(card.hasWaiting),
      needsAttention: card.trackedAttention,
      activeCount: Number(card.bucket === 'running' && !card.backgroundActive),
    },
    background: { active: card.backgroundActive, summary: card.backgroundSummary },
    showDone: !!unreadResultTarget(card, viewedConversationIds),
  })
}

export const buildConversationTreeItemModel = (
  card: OverviewCard,
  viewedConversationIds: ReadonlySet<number>,
  t: WebMessageTranslator,
): ConversationTreeItemModel => ({
  root: card.root,
  titleText: conversationItemTitle(card.root, t),
  errorText: card.representative.status === 'error' ? card.representative.lastError?.trim() : undefined,
  remoteNodeId: conversationRemoteNodeId(card.root),
  waitingSince: resolveOverviewCardWaitingSince(card),
  runningSince: resolveOverviewCardRunStartedAt(card),
  selectable: isConversationBulkSelectable(card.root),
  status: conversationCardStatus(card, viewedConversationIds),
})

export interface ConversationDescendantModel {
  descendant: OverviewDescendant
  conv: ConversationSummary
  titleText: string
  anchor: { kind: 'waiting' | 'running'; since: number } | undefined
  status: ConversationStatusIndication
}

export const buildConversationDescendantModel = (
  descendant: OverviewDescendant,
  viewedConversationIds: ReadonlySet<number>,
  t: WebMessageTranslator,
): ConversationDescendantModel => ({
  descendant,
  conv: descendant.conv,
  titleText: conversationItemTitle(descendant.conv, t),
  anchor: resolveOverviewDescendantChipAnchor(descendant),
  status: resolveConversationStatusIndication({
    conv: descendant.conv,
    background: descendant.backgroundActive ? { active: true, summary: '' } : undefined,
    aggregate: {
      activeCount: descendant.subtreeActiveCount,
      errorCount: descendant.subtreeErrorCount,
      waitingCount: descendant.subtreeWaitingCount,
    },
    showDone: unreadCompletion(descendant.conv, viewedConversationIds),
  }),
})
