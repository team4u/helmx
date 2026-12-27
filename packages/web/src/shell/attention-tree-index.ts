import { isConversationArchived, summarizeConversationActivity, type ConversationSummary, type Profile } from '@helmx/protocol/browser'
import { affectedConversations, compareSummaries, conversationIndex, lowerBound, summaryChange, type SummaryChange } from '../lib/conversation-index.js'
import type { PluginActivityLike } from '../lib/live-state.js'
import type { AttentionTreeAggregate } from './attention-model.js'
import { resolveStandingStatusIndicator } from './background-activity-model.js'
import { unreadCompletion, collectEnabledPluginIds, isProfileVisible, isPublishedBackgroundIndex, isVisibleRun, type ConversationBackgroundActivity, type ConversationBackgroundIndex } from './conversation-status-model.js'
import { resolveNotificationRootId } from './quiet-notify-model.js'

export interface AttentionTreeInput {
  conversations: readonly ConversationSummary[]
  background: ConversationBackgroundIndex
  profiles: readonly Profile[]
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>
  includeRoot?: (root: ConversationSummary) => boolean
}

type TreeList = readonly AttentionTreeAggregate[]
const byCreation = (a: ConversationSummary, b: ConversationSummary) => b.createdAt - a.createdAt || b.id - a.id
const sameActivity = (a?: ConversationBackgroundActivity, b?: ConversationBackgroundActivity) =>
  a === b || (a?.active === b?.active && a?.summary === b?.summary)

export function visibleRootFilter(input: Pick<AttentionTreeInput, 'profiles' | 'plugins' | 'includeRoot'>, archived: boolean) {
  const enabled = collectEnabledPluginIds(input.plugins)
  const hidden = new Set(input.profiles.filter(p => !isProfileVisible(p, enabled)).map(p => p.id))
  return (root: ConversationSummary) => isConversationArchived(root) === archived && !hidden.has(root.profileId) &&
    (!archived || (root.parentConversationId === undefined && (root.ownedBy ?? 'human') === 'human')) &&
    (!input.includeRoot || input.includeRoot(root))
}

// Resolve membership against the complete catalog. Filtering individual children
// would break approval jumps and orphan promotion after deleting a parent.
export function groupVisibleTrees(input: AttentionTreeInput, archived: boolean, subset = input.conversations) {
  const byId = conversationIndex(input.conversations)
  const accept = visibleRootFilter(input, archived)
  const groups = new Map<ConversationSummary, ConversationSummary[] | null>()
  for (const c of subset) {
    const root = c.parentConversationId === undefined ? c : byId.get(resolveNotificationRootId(byId, c.id))!
    let members = groups.get(root)
    if (members === undefined) {
      members = accept(root) ? [] : null
      if (!members && c === root) continue
      groups.set(root, members)
    }
    members?.push(c)
  }
  return groups
}

// Cache only this tree's activity values. Holding the entire background map on
// each long-lived root would retain unrelated historical snapshots.
const perRoot = new WeakMap<ConversationSummary, {
  tree: AttentionTreeAggregate
  activity: (ConversationBackgroundActivity | undefined)[]
}>()
export function aggregateAttentionTree(root: ConversationSummary, members: readonly ConversationSummary[], background: ConversationBackgroundIndex): AttentionTreeAggregate {
  const prior = perRoot.get(root)
  if (prior && prior.tree.members.length === members.length && members.every((c, i) =>
    c === prior.tree.members[i] && sameActivity(prior.activity[i], background.get(c.id)))) return prior.tree
  // Keep the original busy state for actions. Only the visible activity excludes internal turns.
  const hidden = (c: ConversationSummary) => c.status === 'working' && !isVisibleRun(c) && !c.pendingAskCount && !background.get(c.id)?.active
  const visible = members.some(hidden) ? members.filter(c => !hidden(c)) : members
  const facts = summarizeConversationActivity(root, visible, id => background.get(id)?.active === true)
  // Foreground wins over background. Stable IDs avoid changing the live source on sibling tool events.
  let activeSource: ConversationSummary | undefined
  let best = 0
  for (const member of visible) {
    if (member.pendingAskCount) continue
    const activity = isVisibleRun(member) ? 2 : background.get(member.id)?.active ? 1 : 0
    if (!activity) continue
    const rank = activity * 2 + Number(member === root)
    if (rank > best || rank === best && member.id > activeSource!.id) {
      activeSource = member
      best = rank
    }
  }
  const standing = resolveStandingStatusIndicator(members.length === 1 ? members : [...members].sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id), background)!
  const tree: AttentionTreeAggregate = {
    root, members, ...facts, ...standing, activeSource,
    bucket: facts.hasError || facts.hasWaiting ? 'needs_attention'
      : facts.hasMachineActive ? 'running'
        : root.ownedBy !== 'helmx' && unreadCompletion(root) ? 'unread_done' : null,
  }
  const immutable = isPublishedBackgroundIndex(background)
  const activity = members.map(c => {
    const value = background.get(c.id)
    return value && !immutable ? { ...value } : value
  })
  perRoot.set(root, { tree, activity })
  return tree
}

interface Snapshot {
  background: ConversationBackgroundIndex
  profiles: AttentionTreeInput['profiles']
  plugins: AttentionTreeInput['plugins']
  trees: TreeList
}
const snapshots = new WeakMap<AttentionTreeInput['conversations'], Snapshot>()

// A structural edit can promote or merge several roots. Only regroup their
// connected components. Ordinary edits below need just one binary lookup.
function regroup(input: AttentionTreeInput, trees: TreeList, change: SummaryChange): TreeList {
  const affected = affectedConversations(input.conversations, change)
  const ids = new Set(affected.map(c => c.id))
  if (change.before) ids.add(change.before.id)
  const next = trees.filter(tree => !ids.has(tree.root.id))
  for (const [root, members] of groupVisibleTrees(input, false, affected)) {
    if (members) next.push(aggregateAttentionTree(root, members, input.background))
  }
  return next.sort((a, b) => byCreation(a.root, b.root))
}

function patchTrees(input: AttentionTreeInput, previous: Snapshot, update?: ConversationSummary): TreeList | undefined {
  const { background, conversations } = input
  const byId = conversationIndex(conversations)
  const roots = new Set<ConversationSummary>()
  function touch(id: number) {
    const c = byId.get(id)
    if (c) roots.add(c.parentConversationId === undefined ? c : byId.get(resolveNotificationRootId(byId, id))!)
  }
  if (update) {
    // Under the depth cap a non-root member can also be a root for a
    // deeper subtree. Regroup it instead of leaving its root reference stale.
    if (update.parentConversationId !== undefined && byId.has(update.parentConversationId)) {
      const at = lowerBound<Pick<AttentionTreeAggregate, 'root'>>(previous.trees, { root: update }, (a, b) => byCreation(a.root, b.root))
      if (previous.trees[at]?.root.id === update.id) return
    }
    touch(update.id)
  }
  if (previous.background !== background) {
    for (const [id, old] of previous.background) if (!sameActivity(old, background.get(id))) touch(id)
    for (const id of background.keys()) if (!previous.background.has(id)) touch(id)
  }
  const trees = previous.trees
  let next: AttentionTreeAggregate[] | undefined
  for (const root of roots) {
    // Cycles and depth-limited ancestry can give a member and its subtree
    // different notification roots. Let the canonical resolver group them.
    if (root.parentConversationId !== undefined && byId.has(root.parentConversationId)) return
    const at = lowerBound<Pick<AttentionTreeAggregate, 'root'>>(trees, { root }, (a, b) => byCreation(a.root, b.root))
    const old = trees[at]
    if (old?.root.id !== root.id) continue
    let members = old.members
    if (update && members.some(m => m.id === update.id)) {
      const ordered = members.filter(m => m.id !== update.id)
      ordered.splice(lowerBound(ordered, update, compareSummaries), 0, update)
      members = ordered
    }
    const tree = aggregateAttentionTree(root, members, background)
    if (tree !== old) (next ??= trees.slice())[at] = tree
  }
  return next ?? trees
}

export function collectAttentionTrees(input: AttentionTreeInput): TreeList {
  const { conversations, background, profiles, plugins, includeRoot } = input
  const current = snapshots.get(conversations)
  let trees: TreeList | undefined
  if (current && current.profiles === profiles && current.plugins === plugins) {
    trees = current.background === background ? current.trees : patchTrees(input, current)
  } else {
    const change = summaryChange(conversations)
    const from = change?.from.deref()
    const previous = from && snapshots.get(from)
    const before = change?.before, after = change?.after
    if (change && previous && from && conversationIndex(from).sorted && previous.profiles === profiles && previous.plugins === plugins) {
      if (before && after && before.parentConversationId === after.parentConversationId && before.createdAt === after.createdAt &&
          before.profileId === after.profileId && isConversationArchived(before) === isConversationArchived(after)) {
        trees = patchTrees(input, previous, after)
      } else if (background === previous.background) {
        // Patch the shared catalog first, regardless of which scoped reader runs first.
        trees = regroup({ ...input, includeRoot: undefined }, previous.trees, change)
      }
    }
  }
  if (!trees) {
    const out: AttentionTreeAggregate[] = []
    for (const [root, members] of groupVisibleTrees(input, false)) {
      if (members) out.push(aggregateAttentionTree(root, members, background))
    }
    trees = out.sort((a, b) => byCreation(a.root, b.root))
    if (includeRoot) return trees
  }
  if (!current || trees !== current.trees || current.profiles !== profiles || current.plugins !== plugins ||
      (current.background !== background && isPublishedBackgroundIndex(background))) {
    const activity = isPublishedBackgroundIndex(background) ? background : new Map(Array.from(background, ([id, value]) => [id, { ...value }]))
    snapshots.set(conversations, { background: activity, profiles, plugins, trees })
  }
  return includeRoot ? trees.filter(tree => includeRoot(tree.root)) : trees
}
