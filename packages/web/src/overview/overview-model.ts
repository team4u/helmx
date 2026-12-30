import {
  CONVERSATION_TREE_BUCKETS, CONVERSATION_TREE_MAX_QUERY_LENGTH, compareConversationRecency, isConversationRunning,
  type ConversationSummary, type ConversationTreeBucket, type ConversationTreeQueryResult, type ConversationTreeRow,
} from '@helmx/protocol/browser'
import type { SseCursor } from '../lib/live-state.js'
import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'
import { composeHonestTreeSummary, resolveViewedAttentionBucket, type AttentionTreeAggregate } from '../shell/attention-model.js'
import { byRecency, conversationSubtreeIds, isWaitingForUser, type ConversationBackgroundIndex } from '../shell/conversation-status-model.js'
import { isConversationGroupKey, type ConversationDirectory, type ConversationGroupKey, type ConversationScope } from './conversation-groups.js'
import { overviewProjectLabel } from './project-path-model.js'

export { byRecency, overviewProjectLabel }
export * from './overview-timing.js'
export * from './conversation-item-model.js'
export * from './overview-actions-model.js'

export type OverviewCardBucket = ConversationTreeBucket
export type OverviewBucketFilter = 'all' | ConversationTreeBucket
export type OverviewSourceFilter = 'human' | 'automated' | 'all'
export type OverviewGroupBy = ConversationGroupKey | 'status' | 'profile' | 'node' | 'project' | 'date'

export function conversationGroupOptions(directories: readonly ConversationDirectory[], t: WebMessageTranslator) {
  const options: Array<{ value: OverviewGroupBy; label: string; icon: string }> = [
    { value: 'status', label: t('shell.overview.groupByStatus'), icon: 'activity' },
    ...directories.map((d) => ({ value: d.key, label: t('shell.scope.by', { name: d.label }), icon: d.icon })),
    { value: 'project', label: t('shell.overview.groupByProject'), icon: 'folder' },
    { value: 'date', label: t('shell.overview.groupByDate'), icon: 'clock' },
    { value: 'profile', label: t('shell.overview.groupByProfile'), icon: 'bot' },
    { value: 'node', label: t('shell.overview.groupByNode'), icon: 'server' },
  ]
  return options
}

type QueryGroup = Pick<ConversationTreeQueryResult['groups'][number], 'key' | 'kind' | 'label'>
interface OverviewCardGroup {
  key: string
  kind: Exclude<QueryGroup['kind'], 'flat'>
  bucket?: OverviewCardBucket
  nodeId?: string
  projectKey?: string
  label: string
}

export interface OverviewDescendant {
  conv: ConversationSummary
  backgroundActive: boolean
  direct?: boolean
  subtreeActiveCount?: number
  subtreeErrorCount?: number
  subtreeWaitingCount?: number
  subtreeDescendantCount?: number
  ancestorPath?: ConversationTreeRow['ancestorPath']
}

export interface OverviewCard {
  root: ConversationSummary
  bucket: OverviewCardBucket
  activeSource?: ConversationSummary
  /** Only wire projections need a watermark. A row can mix local and remote summaries. */
  rootCursor?: SseCursor
  activeSourceCursor?: SseCursor
  hasWaiting: boolean
  hasError: boolean
  representative: ConversationSummary
  backgroundActive: boolean
  backgroundSummary: string
  activeDescendantCount: number
  targetConversationId: number
  directOpen?: true
  /** The root still owns the scope, grouping and bucket. Only this child is shown. */
  childMatch?: OverviewDescendant
  profileLabel: string
  summaryText: string
  automated: boolean
  tree: OverviewCardTree
  errorMembers: readonly ConversationSummary[]
  waitingMembers: readonly ConversationSummary[]
  searchMatch?: true
  serverDescendantCount?: number
  subtreeRevision?: string
  waitingConversationId?: number
  waitingSince?: number
  runningSince?: number
}

interface OverviewCardTree {
  members: readonly ConversationSummary[]
  descendantCount: number
  backgroundIds?: ReadonlySet<number>
}

export interface OverviewFilterState {
  bucket: OverviewBucketFilter
  profileId: string
  nodeId: string
  project: string
  source: OverviewSourceFilter
  query: string
  groupBy: OverviewGroupBy
}

export interface SidebarWorkingSetGroup {
  key: string
  kind: 'bucket' | 'pinned'
  bucket?: OverviewCardBucket
  label: string
  cards: OverviewCard[]
}

export interface SidebarGroupedWorkingSet {
  groups: SidebarWorkingSetGroup[]
  totalRootCount: number
  singleMatchId?: number
  searchActive: boolean
}

export const OVERVIEW_DESCENDANT_LIMIT = 5
export const SIDEBAR_RECENT_LIMIT = 8
export const OVERVIEW_FILTER_PARAM_KEYS = ['bucket', 'profile', 'node', 'project', 'source', 'q', 'group', 'scope', 'fixed'] as const
export type OverviewFilterParamKey = (typeof OVERVIEW_FILTER_PARAM_KEYS)[number]

const compareBuckets = (a: OverviewCard, b: OverviewCard) => CONVERSATION_TREE_BUCKETS.indexOf(a.bucket) - CONVERSATION_TREE_BUCKETS.indexOf(b.bucket)
export const BUCKET_LABEL_KEYS: Record<OverviewCardBucket, WebMessageKey> = {
  needs_attention: 'status.needsAttention',
  running: 'status.running',
  unread_done: 'status.completed',
  idle: 'status.idle',
  archived: 'shell.archived.groupTitle',
}
const OVERVIEW_DEFAULT_FILTER: OverviewFilterState = { bucket: 'all', profileId: '', nodeId: '', project: '', source: 'human', query: '', groupBy: 'status' }
const VALID_PARAM_SETS = {
  bucket: new Set<string>(CONVERSATION_TREE_BUCKETS),
  source: new Set(['automated', 'all']),
}
const isOverviewGrouping = (value: string): value is OverviewGroupBy =>
  value === 'date' || value === 'profile' || value === 'node' || value === 'project' || isConversationGroupKey(value)
type DateBucket = 'today' | 'yesterday' | 'earlier'
const DATE_BUCKET_LABEL_KEYS: Record<DateBucket, WebMessageKey> = {
  today: 'shell.overview.dateToday',
  yesterday: 'shell.overview.dateYesterday',
  earlier: 'shell.overview.dateEarlier',
}

export const isRunningOverviewDescendant = ({ conv, backgroundActive }: OverviewDescendant): boolean =>
  isConversationRunning(conv) || backgroundActive

function descendantActive(row: OverviewDescendant) {
  return isRunningOverviewDescendant(row) || isWaitingForUser(row.conv) || row.conv.status === 'error'
}

function directRank(row: OverviewDescendant) {
  if (row.subtreeErrorCount || row.subtreeWaitingCount) return 2
  return row.subtreeActiveCount ? 1 : 0
}

const EMPTY_DESCENDANTS: readonly OverviewDescendant[] = []
const EMPTY_MEMBERS: readonly ConversationSummary[] = []
const descendantRows = new WeakMap<OverviewCardTree, { all: readonly OverviewDescendant[]; direct: readonly OverviewDescendant[] }>()
const noDescendants = { all: EMPTY_DESCENDANTS, direct: EMPTY_DESCENDANTS }

export function overviewDescendantRows(card: OverviewCard) {
  const { tree, root } = card
  if (card.searchMatch || !tree.descendantCount) return noDescendants
  const cached = descendantRows.get(tree)
  if (cached) return cached
  const all: OverviewDescendant[] = []
  const direct: OverviewDescendant[] = []
  const byId = new Map(tree.members.map(member => [member.id, member]))
  for (const conv of tree.members) {
    if (conv.id === root.id) continue
    const row: OverviewDescendant = { conv, backgroundActive: tree.backgroundIds?.has(conv.id) === true }
    all.push(row)
    if (conv.parentConversationId !== root.id) continue
    const subtree = conversationSubtreeIds(tree.members, [conv.id], true)
    let active = 0, errors = 0, waiting = 0
    for (const id of subtree) {
      const member = byId.get(id)!
      if (member.status === 'error') errors++
      if (isWaitingForUser(member)) waiting++
      if (isConversationRunning(member) || member.status === 'blocked' || tree.backgroundIds?.has(id)) active++
    }
    row.direct = true
    row.subtreeDescendantCount = subtree.size - 1
    row.subtreeActiveCount = active
    row.subtreeErrorCount = errors
    row.subtreeWaitingCount = waiting
    direct.push(row)
  }
  all.sort((a, b) => Number(descendantActive(b)) - Number(descendantActive(a)) || b.conv.createdAt - a.conv.createdAt || b.conv.id - a.conv.id)
  direct.sort((a, b) => directRank(b) - directRank(a) || a.conv.createdAt - b.conv.createdAt || a.conv.id - b.conv.id)
  const rows = { all, direct }
  descendantRows.set(tree, rows)
  return rows
}

function overviewCardTree(rootId: number, members: readonly ConversationSummary[], background: ConversationBackgroundIndex): OverviewCardTree {
  // A cached card only retains background signals for its own execution tree.
  let backgroundIds: Set<number> | undefined
  if (background.size) for (const { id } of members) {
    if (background.get(id)?.active) (backgroundIds ??= new Set()).add(id)
  }
  // A depth-limited group can contain descendants without the ancestor row.
  const descendantCount = members.length - Number(members.some(member => member.id === rootId))
  return { members, descendantCount, backgroundIds }
}

export const compareOverviewCards = (a: OverviewCard, b: OverviewCard): number =>
  compareBuckets(a, b) ||
  Number(Boolean(b.root.pinned)) - Number(Boolean(a.root.pinned)) ||
  b.root.createdAt - a.root.createdAt || b.root.id - a.root.id

const viewedCards = new WeakMap<OverviewCard, OverviewCard>()
const cardsByTree = new WeakMap<AttentionTreeAggregate, { t: WebMessageTranslator; card: OverviewCard }>()

export function projectViewedOverviewCards(cards: OverviewCard[], viewed: ReadonlySet<number>, compare = compareOverviewCards): OverviewCard[] {
  if (!viewed.size || !cards.some((card) => card.bucket === 'unread_done' && viewed.has(card.root.id))) return cards
  return cards.map((card): OverviewCard => {
    if (card.bucket !== 'unread_done' || !viewed.has(card.root.id)) return card
    let idle = viewedCards.get(card)
    if (!idle) viewedCards.set(card, idle = { ...card, bucket: 'idle' })
    return idle
  }).sort(compare)
}

export function conversationCardState(tree: AttentionTreeAggregate, viewed?: ReadonlySet<number>) {
  const { root, hasError, hasWaiting, activeSource, backgroundActive, backgroundSummary, targetConversationId } = tree
  const bucket: OverviewCardBucket = (viewed ? resolveViewedAttentionBucket(tree, viewed) : tree.bucket) ?? 'idle'
  return { root, bucket, hasError, hasWaiting, activeSource, backgroundActive, backgroundSummary, targetConversationId }
}

export function cardFromTree(agg: AttentionTreeAggregate, background: ConversationBackgroundIndex, profileLabel: string, t: WebMessageTranslator): OverviewCard {
  const cached = cardsByTree.get(agg)
  if (cached?.t === t && cached.card.profileLabel === profileLabel) return cached.card
  const { members, representative, activeDescendantCount } = agg
  const card = {
    ...conversationCardState(agg), representative, activeDescendantCount, profileLabel,
    tree: overviewCardTree(agg.root.id, members, background),
    summaryText: composeHonestTreeSummary({ ...agg, t }),
    automated: agg.root.ownedBy === 'helmx',
    errorMembers: agg.hasError ? members.filter(m => m.status === 'error').sort(byRecency) : EMPTY_MEMBERS,
    waitingMembers: agg.hasWaiting ? members.filter(isWaitingForUser).sort(byRecency) : EMPTY_MEMBERS,
  }
  cardsByTree.set(agg, { t, card })
  return card
}

export function projectQueryCard(row: ConversationTreeRow, cursor: SseCursor, read: (wire: ConversationSummary, seq: number) => ConversationSummary,
  localMembers: readonly ConversationSummary[], background: ConversationBackgroundIndex, t: WebMessageTranslator,
  profileName?: string, searching = false, profileFiltered = false): OverviewCard {
  const { seq } = cursor
  const root = read(row.root, seq)
  const representative = read(row.representative, seq)
  const child = row.childMatch && read(row.childMatch, seq)
  const wireActive = row.activeSource ?? (row.activeSourceId === root.id ? row.root : row.activeSourceId === representative.id ? row.representative : undefined)
  const activeSource = wireActive && read(wireActive, seq)
  const members = new Map(localMembers.map(member => [member.id, member]))
  for (const member of [root, representative, child, activeSource]) if (member) members.set(member.id, member)
  const tree = { members: [...members.values()], descendantCount: row.descendantCount }
  const direct = searching || profileFiltered && (row.hasWaiting || row.hasError)
  const common = {
    rootCursor: root === row.root ? cursor : undefined,
    serverDescendantCount: row.descendantCount,
    subtreeRevision: row.subtreeRevision,
    targetConversationId: row.targetConversationId,
    searchMatch: searching ? true as const : undefined,
    directOpen: direct ? true as const : undefined,
    childMatch: child && { conv: child, backgroundActive: row.childBackgroundActive === true, ancestorPath: row.ancestorPath },
  }
  const profileLabel = profileName || row.profileLabel
  if (row.bucket === 'archived') return { ...archivedOverviewCard(root, profileLabel, tree), ...common }
  const displayedMembers = searching ? [child ?? root] : tree.members
  const backgroundSummary = (activeSource && background.get(activeSource.id)?.summary) || background.get(root.id)?.summary || (row.compacting ? t('shell.background.compacting') : '')
  const facts = { root, representative, backgroundActive: row.backgroundActive === true,
    backgroundSummary, activeDescendantCount: row.activeDescendantCount }
  return {
    ...common, ...facts, tree, activeSource, profileLabel,
    activeSourceCursor: wireActive && activeSource === wireActive ? cursor : undefined,
    bucket: row.bucket, hasWaiting: row.hasWaiting, hasError: row.hasError,
    waitingConversationId: row.waitingConversationId, waitingSince: row.waitingSince, runningSince: row.runningSince,
    automated: root.ownedBy === 'helmx', summaryText: composeHonestTreeSummary({ ...facts, t }),
    errorMembers: row.hasError ? displayedMembers.filter(member => member.status === 'error').sort(byRecency) : [],
    waitingMembers: row.hasWaiting ? displayedMembers.filter(isWaitingForUser).sort(byRecency) : [],
  }
}

export function archivedOverviewCard(root: ConversationSummary, profileLabel: string, tree: OverviewCardTree): OverviewCard {
  return {
    root, profileLabel, tree, bucket: 'archived',
    hasWaiting: false, hasError: false, representative: root, backgroundActive: false, backgroundSummary: '',
    activeDescendantCount: 0, targetConversationId: root.id, summaryText: '', automated: false,
    errorMembers: EMPTY_MEMBERS, waitingMembers: EMPTY_MEMBERS,
  }
}

// A browsing row may open a pending child. Its key must stay on the root until a search singles out the child.
export const overviewRowId = (card: Pick<OverviewCard, 'root' | 'childMatch'>) => card.childMatch?.conv.id ?? card.root.id

export type OverviewActiveFilterKind = 'project' | 'profile' | 'node' | 'source'

export interface OverviewActiveFilter {
  kind: OverviewActiveFilterKind | 'scope'
  param: OverviewFilterParamKey
  icon: 'folder' | 'bot' | 'server' | 'cpu' | 'layers'
  label: string
  clearLabel: string
}

const ACTIVE_FILTER_META: Record<OverviewActiveFilterKind, { param: OverviewFilterParamKey; icon: OverviewActiveFilter['icon']; nameKey: WebMessageKey }> = {
  project: { param: 'project', icon: 'folder', nameKey: 'shell.overview.filterNameProject' },
  profile: { param: 'profile', icon: 'bot', nameKey: 'shell.overview.filterNameProfile' },
  node: { param: 'node', icon: 'server', nameKey: 'shell.overview.filterNameNode' },
  source: { param: 'source', icon: 'cpu', nameKey: 'shell.overview.filterNameSource' },
}

/** 已生效的高级筛选条件（写入 sp.* / ssp.* 的那一份状态），供可见可清除的条件标签渲染。 */
export function buildOverviewActiveFilters(input: {
  project: string
  profileId: string
  nodeId: string
  source: OverviewSourceFilter
  archivedView: boolean
  scope?: ConversationScope
  profileOptions: ReadonlyArray<{ id: string; label: string }>
  t: WebMessageTranslator
}): OverviewActiveFilter[] {
  const { t } = input
  const out: OverviewActiveFilter[] = []
  const push = (kind: OverviewActiveFilterKind, valueLabel: string) => {
    const meta = ACTIVE_FILTER_META[kind]
    const name = t(meta.nameKey)
    out.push({ kind, param: meta.param, icon: meta.icon, label: `${name} ${valueLabel}`, clearLabel: t('shell.overview.clearFilterChip', { name, value: valueLabel }) })
  }
  if (input.scope) {
    const name = input.scope.directory.label
    const value = input.scope.group.label
    out.push({ kind: 'scope', param: 'scope', icon: 'layers', label: `${name} ${value}`, clearLabel: t('shell.overview.clearFilterChip', { name, value }) })
  }
  if (input.project !== '') push('project', overviewProjectLabel(input.project) || input.project)
  if (input.profileId !== '') push('profile', input.profileOptions.find((o) => o.id === input.profileId)?.label ?? input.profileId)
  if (input.nodeId !== '') push('node', input.nodeId === 'local' ? t('common.localMachine') : input.nodeId)
  if (!input.archivedView && input.source !== 'human') push('source', t(input.source === 'automated' ? 'shell.overview.sourceAutomated' : 'shell.overview.sourceFilter'))
  return out
}

function statusGroup(bucket: OverviewCardBucket, t: WebMessageTranslator) {
  return { key: `bucket:${bucket}`, kind: 'bucket' as const, bucket, label: t(BUCKET_LABEL_KEYS[bucket]) }
}

function groupByStatus(cards: readonly OverviewCard[], t: WebMessageTranslator) {
  const groups = new Map<OverviewCardBucket, OverviewCard[]>()
  for (const card of cards) {
    const group = groups.get(card.bucket)
    if (group) group.push(card)
    else groups.set(card.bucket, [card])
  }
  return CONVERSATION_TREE_BUCKETS.flatMap(bucket => {
    const rows = groups.get(bucket)
    return rows ? [{ ...statusGroup(bucket, t), cards: rows }] : []
  })
}

export interface ConversationListSection {
  key: string
  group?: OverviewCardGroup
  items: readonly OverviewCard[]
  rows: readonly OverviewCard[]
  /** Server counts include unfetched pages. */
  count?: number
  unreadRootCount?: number
  collapsed?: boolean
}

export function overviewGroupFromQuery(group: QueryGroup, t: WebMessageTranslator): OverviewCardGroup | undefined {
  const { key, kind } = group
  if (kind === 'flat' || kind === 'source') return
  if (kind === 'pinned') return { key, kind, label: t('shell.sidebar.pinnedGroup') }
  if (kind === 'bucket') return statusGroup(key.slice('bucket:'.length) as OverviewCardBucket, t)
  if (kind === 'date') return { key, kind, label: t(DATE_BUCKET_LABEL_KEYS[key.slice('date:'.length) as DateBucket]) }
  if (kind === 'node') {
    const nodeId = key.slice('node:'.length)
    return { key, kind, nodeId, label: nodeId === 'local' ? t('common.localMachine') : nodeId }
  }
  if (kind === 'project') {
    const projectKey = key.slice('project:'.length)
    return { key, kind, projectKey, label: group.label || projectKey || t('shell.overview.noProject') }
  }
  return { key, kind, label: group.label ?? (kind === 'linked' ? key : key.slice('profile:'.length)) }
}

export function conversationSections(cards: OverviewCard[], t: WebMessageTranslator, { sources, collapsed }: {
  sources?: ReadonlySet<number>
  collapsed: ReadonlySet<string>
}): ConversationListSection[] {
  const sections: ConversationListSection[] = []
  const append = (group: OverviewCardGroup, items: OverviewCard[]) => {
    sections.push({ key: group.key, group, items, rows: items, collapsed: collapsed.has(group.key) })
  }
  if (sources?.size) {
    const items = cards.filter(card => sources.has(card.root.id))
    if (items.length) append({ key: 'source', kind: 'source', label: t('shell.related.sources') }, items)
    cards = cards.filter(card => !sources.has(card.root.id))
  }
  for (const group of groupByStatus(cards, t)) append(group, group.cards)
  return sections
}

export function limitOverviewSearch(query: string): string {
  if (query.length <= CONVERSATION_TREE_MAX_QUERY_LENGTH) return query
  return query.slice(0, CONVERSATION_TREE_MAX_QUERY_LENGTH).replace(/[\uD800-\uDBFF]$/u, '')
}

export function parseOverviewFilterParams(params: Record<string, string> | undefined): OverviewFilterState {
  if (!params) return OVERVIEW_DEFAULT_FILTER
  return {
    bucket: VALID_PARAM_SETS.bucket.has(params.bucket ?? '') ? (params.bucket as OverviewBucketFilter) : 'all',
    profileId: params.profile ?? '',
    nodeId: params.node ?? '',
    project: params.project ?? '',
    source: VALID_PARAM_SETS.source.has(params.source ?? '') ? (params.source as OverviewSourceFilter) : 'human',
    query: limitOverviewSearch(params.q ?? ''),
    groupBy: params.group && isOverviewGrouping(params.group) ? params.group : 'status',
  }
}

export function overviewFilterParamsRepair(params: Record<string, string> | undefined): Record<string, string | undefined> | null {
  if (!params) return null
  const repair: Record<string, string | undefined> = {}
  for (const key of Object.keys(params)) {
    const known = (OVERVIEW_FILTER_PARAM_KEYS as readonly string[]).includes(key)
    const value = params[key] ?? ''
    const invalid = key === 'fixed' ? value !== '1'
      : key === 'group' ? !isOverviewGrouping(value)
      : (key === 'bucket' || key === 'source') && !VALID_PARAM_SETS[key].has(value)
    if (!known || invalid) repair[key] = undefined
    else if (key === 'q' && value.length > CONVERSATION_TREE_MAX_QUERY_LENGTH) repair.q = limitOverviewSearch(value)
  }
  return Object.keys(repair).length ? repair : null
}

export function compareSidebarCards(a: OverviewCard, b: OverviewCard) {
  if (a.bucket === b.bucket && !!a.root.pinned === !!b.root.pinned && (a.root.pinned || a.bucket === 'idle')) {
    return compareConversationRecency(a.root, b.root)
  }
  return compareOverviewCards(a, b)
}

export function buildSidebarGroupedWorkingSet(input: {
  retainedIds?: ReadonlySet<number>
  cards: ReadonlyArray<OverviewCard>
  profileId?: string
  query?: string
  t: WebMessageTranslator
}): SidebarGroupedWorkingSet {
  const { cards, retainedIds, t } = input
  // The server has already matched roots. Live display fields may have changed since the query.
  const searchActive = !!input.query?.trim() || !!input.profileId
  const groups: SidebarWorkingSetGroup[] = []
  const pinned: OverviewCard[] = []
  const unpinned: OverviewCard[] = []
  for (const card of cards) {
    if (card.automated || card.root.parentConversationId !== undefined) continue
    if (card.root.pinned) pinned.push(card)
    else unpinned.push(card)
  }
  const totalRootCount = pinned.length + unpinned.length
  const single = searchActive && totalRootCount === 1 ? pinned[0] ?? unpinned[0] : undefined
  if (pinned.length) {
    pinned.sort(compareSidebarCards)
    groups.push({ key: 'pinned', kind: 'pinned', label: t('shell.sidebar.pinnedGroup'), cards: pinned })
  }
  for (const group of groupByStatus(unpinned, t)) {
    const recent = group.bucket === 'idle'
    if (recent) {
      group.cards.sort(compareSidebarCards)
      group.label = t('shell.sidebar.recent')
    }
    if (!searchActive && recent && group.cards.length > SIDEBAR_RECENT_LIMIT) {
      // Keep open panes and inline edits reachable, even when they refer to a deep child.
      group.cards = group.cards.filter((card, index) =>
        index < SIDEBAR_RECENT_LIMIT || (retainedIds?.size && card.tree.members.some(({ id }) => retainedIds.has(id))))
    }
    groups.push(group)
  }
  return { groups, totalRootCount, searchActive, ...(single && { singleMatchId: single.root.id }) }
}
