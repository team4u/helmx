import { collectBackgroundBadgeDocs, isConversationRunning, sameJsonValue, type ConversationSummary } from '@helmx/protocol/browser'
import { directorySources } from '../../overview/use-conversation-grouping.js'
import { trackingSources } from '../../overview/use-conversation-tracking.js'
import { summaryChange } from '../conversation-index.js'
import type { LiveState } from '../live-state.js'
import type { HelmxZustandState } from './zustand-state.js'

function summaryChanged(a: ConversationSummary | undefined, b: ConversationSummary | undefined): boolean {
  if (a === b) return false
  if (!a || !b) return true
  // Projection revisions include each member's sequence. Pending approvals can preserve it
  // across flag edits, and recency independently selects representatives and idle roots.
  return a.stateChangeSeq !== b.stateChangeSeq || a.updatedAt !== b.updatedAt || a.createdAt !== b.createdAt ||
    a.parentConversationId !== b.parentConversationId || a.ownedBy !== b.ownedBy || a.hasGroupMembership !== b.hasGroupMembership ||
    a.title !== b.title || a.profileId !== b.profileId || a.nodeId !== b.nodeId || a.cwd !== b.cwd || a.model !== b.model ||
    a.status !== b.status || a.quiet !== b.quiet || a.pinned !== b.pinned || a.unread !== b.unread ||
    a.pendingAskCount !== b.pendingAskCount || a.pendingAskSince !== b.pendingAskSince || a.runStartedAt !== b.runStartedAt ||
    a.completionSeq !== b.completionSeq || a.failureTaskId !== b.failureTaskId ||
    (a.contextUsage?.compacting === true) !== (b.contextUsage?.compacting === true) ||
    (isConversationRunning(b) && !b.quiet && a.doing !== b.doing) || (b.status === 'error' && a.lastError !== b.lastError) ||
    !sameJsonValue(a.tags, b.tags)
}

function queryDocsChanged({ groupedUi, live }: HelmxZustandState, docs: LiveState['pluginDocs']): boolean {
  if (live.pluginDocs === docs) return false
  const changed = (key: string) => live.pluginDocs[key] !== docs[key]
  // The server also queries cold trees outside the local badge projection.
  return collectBackgroundBadgeDocs(groupedUi.workbenchPanels).some(({ pluginId, doc }) => changed(`${pluginId}/${doc}`)) ||
    directorySources(groupedUi.sidebarItems, live.plugins).some(({ key }) => changed(key)) ||
    [...trackingSources(groupedUi.pluginSlots, live.plugins).keys()].some(changed)
}

export function conversationQueryLiveChanged(prev: HelmxZustandState, next: LiveState): boolean {
  const { live } = prev
  if (live.plugins !== next.plugins || live.uiContributions !== next.uiContributions || live.pendingAsks !== next.pendingAsks ||
    queryDocsChanged(prev, next.pluginDocs)) return true
  if (live.conversations === next.conversations) return false
  const delta = summaryChange(next.conversations)
  if (delta?.from.deref() === live.conversations) return summaryChanged(delta.before, delta.after)
  return next.conversations.length !== prev.summaryById.size || next.conversations.some(c => summaryChanged(prev.summaryById.get(c.id), c))
}
