import { aggregateAttentionTree } from '../shell/attention-tree-index.js'
import type { ConversationActivity } from '../overview/use-conversation-activity.js'
import { useCallback, useMemo, useState } from 'react'
import { conversationActivityBucket, isConversationArchived, type ConversationRelation, type ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { cardFromTree, compareOverviewCards } from '../overview/overview-model.js'
import { conversationRootFilter, type ConversationDirectory } from '../overview/conversation-groups.js'
import { childActivity, type ActivityItem } from './activity-model.js'

export function useRelationOutlets() {
  const [sources, setSources] = useState<readonly (readonly ConversationRelation[])[]>([])
  const registerChanges = useCallback((items: readonly ConversationRelation[]) => {
    setSources(list => [...list, items])
    return () => setSources(list => list.filter(rows => rows !== items))
  }, [])
  const relations = useMemo(() => sources.flat(), [sources])
  const [outlets, attach] = useOutlets()
  const [cardActions, attachActions] = useOutlets()
  return { relations, registerChanges, outlets, attach, cardActions, attachActions }
}

function useOutlets() {
  const [outlets, setOutlets] = useState<ReadonlyMap<number, HTMLElement>>(new Map())
  const attach = useCallback((id: number, node: HTMLElement | null) => {
    setOutlets(previous => {
      const next = new Map(previous)
      if (node) next.set(id, node)
      else next.delete(id)
      return next
    })
  }, [])
  return [outlets, attach] as const
}

export function peerInScope(activity: ConversationActivity, directories: readonly ConversationDirectory[] = activity.directories) {
  const viewer = activity.scope?.conversation
  const project = activity.scope?.project
  const directory = project && directories.find(d => d.key === project.directory.key)
  const include = conversationRootFilter(directory && { directory, group: project?.group }, directories)
  return (peer: Pick<ConversationSummary, 'id' | 'parentConversationId' | 'hasGroupMembership'>) =>
    !!viewer && !activity.directoryIssue && !project?.group?.archived && !isConversationArchived(viewer) &&
    viewer.id !== peer.id && peer.parentConversationId === undefined &&
    (project ? !!directory : !viewer.hasGroupMembership && !peer.hasGroupMembership) && (!include || include(peer))
}

export function hasUnreadMessage(row: ConversationRelation) {
  return !row.restricted && (row.unreadCount === undefined ? row.activity === 'unread_done' : row.unreadCount > 0)
}

export interface RelatedDetails {
  root: ConversationSummary
  items: ActivityItem[]
  requests: (ActivityItem & { ask: NonNullable<ActivityItem['ask']> })[]
  result?: ActivityItem
  resultShown?: boolean
  unread?: boolean
  running?: boolean
  waiting?: boolean
  failed?: boolean
  related: boolean
  visible: boolean
}

export function relatedConversations(items: ActivityItem[], relations: readonly ConversationRelation[],
  t: WebMessageTranslator, sources: ConversationActivity, profiles: ReadonlyMap<string, string>, include?: readonly ConversationSummary[], currentId?: number,
  descendantCounts?: ReadonlyMap<number, number>) {
  const { viewed } = sources
  const roots = sources.byRoot
  const cards = new Map<number, RelatedDetails>()
  const sourceIds = new Set<number>()
  function add(root: ConversationSummary, visible: boolean) {
    let card = cards.get(root.id)
    if (!card) {
      card = { root, items: [], requests: [], related: false, visible }
      cards.set(root.id, card)
    }
    card.visible ||= visible
    return card
  }
  for (const row of relations) {
    const root = roots.get(row.conversationId)?.root
    if (!root || root.id === currentId) continue
    const card = add(root, !row.restricted)
    card.related = true
    if (!row.restricted) {
      card.unread ||= hasUnreadMessage(row)
      card.running ||= row.activity === 'running'
      card.waiting ||= row.activity === 'needs_attention' && !row.failed
      card.failed ||= row.failed
    }
    if (row.completionSeq && row.completionSeq === root.completionSeq) card.resultShown = true
    if (row.source) sourceIds.add(root.id)
  }
  for (const item of items) {
    const card = cards.get(item.root.id) ?? add(item.root, true)
    if (item.ask) {
      card.requests.push({ ...item, ask: item.ask })
      continue
    }
    if (item.kind === 'done') card.result = item
    if (item.kind === 'blocked') card.items.push(item)
  }
  for (const root of include ?? []) add(root, true)
  if (currentId !== undefined) cards.delete(currentId)
  const selected = [...cards.values()].map(({ root, visible, result, running, unread, failed, waiting }) => {
    const tree = visible ? roots.get(root.id) ?? childActivity(root, sources)
      : restrictedTree(root, !!result)
    const card = cardFromTree(tree, visible ? sources.background : emptyBackground, visible ? profiles.get(root.profileId) ?? root.profileId : '', t)
    // Viewing a conversation only suppresses its own receipt. Never mutate the cached overview card.
    const hasError = tree.hasError || !!failed
    const hasWaiting = tree.hasWaiting || !!waiting
    const bucket = conversationActivityBucket({ hasError, hasWaiting, hasMachineActive: tree.hasMachineActive || !!running },
      !!unread || tree.bucket === 'unread_done' && !viewed.has(root.id))
    const serverDescendantCount = visible ? descendantCounts?.get(root.id) : undefined
    return bucket === card.bucket && hasError === card.hasError && hasWaiting === card.hasWaiting && serverDescendantCount === undefined
      ? card : { ...card, bucket, hasError, hasWaiting, serverDescendantCount }
  })
  return { details: cards, cards: selected.sort(compareOverviewCards), sources: sourceIds }
}

const emptyBackground = new Map()
function restrictedTree(root: ConversationSummary, resultShown: boolean) {
  const peer: ConversationSummary = { ...root, status: resultShown ? 'done' : 'idle', unread: resultShown && root.unread,
    pendingAskCount: 0, contextUsage: undefined, lastError: undefined, doing: undefined,
    pinned: false, runStartedAt: undefined, pendingAskSince: undefined, runDurationMs: undefined }
  return aggregateAttentionTree(peer, [peer], emptyBackground)
}
