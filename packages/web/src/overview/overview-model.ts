import type { ConversationSummary, Profile } from '@helmx/protocol/browser'
import { isConversationArchived } from '../conversation/archive-model.js'
import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'
import type { PluginActivityLike } from '../lib/live-state.js'
import { readStorageItem, writeStorageItem, type StorageReader, type StorageWriter } from '../lib/storage.js'
import { aggregateAttentionTrees, composeHonestTreeSummary, type AttentionBucket } from '../shell/attention-model.js'
import { collectEnabledPluginIds, isProfileVisible, type ConversationBackgroundIndex } from '../shell/conversation-status-model.js'
import { resolveNotificationRootId } from '../shell/quiet-notify-model.js'
import {
  buildProjectDisplayLabels,
  normalizeProjectPath,
  resolveDateBucket,
  type AgentStanding,
  type SidebarDateBucket,
} from '../shell/sidebar-model.js'

export * from './overview-timing.js'
export * from './conversation-item-model.js'
export * from './overview-actions-model.js'

export type OverviewCardBucket = AttentionBucket | 'quiet' | 'archived'
export type OverviewBucketFilter = 'all' | AttentionBucket | 'archived'
export type OverviewSourceFilter = 'human' | 'automated' | 'all'
export type OverviewGroupBy = 'status' | 'profile' | 'node' | 'project'

export interface OverviewCardGroup {
  key: string
  kind: 'bucket' | 'profile' | 'node' | 'project'
  bucket?: OverviewCardBucket
  nodeId?: string
  projectKey?: string
  label: string
  cards: OverviewCard[]
}

export interface OverviewDescendant {
  conv: ConversationSummary
  backgroundActive: boolean
  direct?: boolean
  subtreeActiveCount?: number
  subtreeErrorCount?: number
  subtreeWaitingCount?: number
  subtreeDescendantCount?: number
  subtreeConversationIds?: number[]
}

export interface OverviewCard {
  root: ConversationSummary
  bucket: OverviewCardBucket
  hasWaiting: boolean
  hasError: boolean
  representative: ConversationSummary
  backgroundActive: boolean
  backgroundSummary: string
  activeDescendantCount: number
  targetConversationId: number
  profileLabel: string
  summaryText: string
  automated: boolean
  memberIds: number[]
  errorMembers: ConversationSummary[]
  waitingMembers: ConversationSummary[]
  descendants: OverviewDescendant[]
  directDescendants: OverviewDescendant[]
  hiddenDescendantCount: number
}

export interface OverviewCardFilter {
  bucket: OverviewBucketFilter
  profileId: string
  nodeId: string
  project?: string
  source?: OverviewSourceFilter
  query?: string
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

export interface SidebarWorkingSet {
  cards: OverviewCard[]
  totalRootCount: number
  omittedQuietCount: number
  searchActive: boolean
}

export type SidebarGroupBy = OverviewGroupBy | 'project' | 'date'

export interface SidebarWorkingSetGroup extends Omit<OverviewCardGroup, 'kind'> {
  kind: OverviewCardGroup['kind'] | 'pinned' | 'project' | 'date'
  profileId?: string
  canCreateConversation?: boolean
  projectPath?: string
  dateBucket?: SidebarDateBucket
  totalGroupCount: number
}

export interface SidebarGroupedWorkingSet {
  groups: SidebarWorkingSetGroup[]
  totalRootCount: number
  omittedQuietCount: number
  searchActive: boolean
}

export interface SidebarOverviewDescendantsSlice {
  visible: OverviewDescendant[]
  hiddenCount: number
  hasCollapsibleQuiet: boolean
}

export const OVERVIEW_DESCENDANT_LIMIT = 5
export const SIDEBAR_DESCENDANT_AUTO_LIMIT = 3
export const SIDEBAR_RECENT_QUIET_LIMIT = 8
export const SIDEBAR_PER_GROUP_QUIET_LIMIT = 5
export const SIDEBAR_GROUP_BY_STORAGE_KEY = 'helmx:sidebar-group-by'
export const OVERVIEW_FILTER_PARAM_KEYS = ['bucket', 'profile', 'node', 'project', 'source', 'q', 'group'] as const
export type OverviewFilterParamKey = (typeof OVERVIEW_FILTER_PARAM_KEYS)[number]

const ORDERED_BUCKETS: readonly OverviewCardBucket[] = [
  'needs_attention',
  'unread_done',
  'running',
  'quiet',
  'archived',
]
const CARD_BUCKET_ORDER: Record<OverviewCardBucket, number> = {
  needs_attention: 0,
  unread_done: 1,
  running: 2,
  quiet: 3,
  archived: 4,
}
const BUCKET_LABEL_KEYS: Record<OverviewCardBucket, WebMessageKey> = {
  needs_attention: 'shell.overview.sectionNeeds',
  running: 'shell.overview.sectionRunning',
  unread_done: 'shell.overview.sectionUnread',
  quiet: 'shell.overview.sectionQuiet',
  archived: 'shell.archived.groupTitle',
}
const OVERVIEW_DEFAULT_FILTER: OverviewFilterState = {
  bucket: 'all',
  profileId: '',
  nodeId: '',
  project: '',
  source: 'human',
  query: '',
  groupBy: 'status',
}
const VALID_PARAM_SETS = {
  bucket: new Set(['needs_attention', 'unread_done', 'running', 'archived']),
  source: new Set(['automated', 'all']),
  group: new Set(['profile', 'node', 'project']),
}

export const isOverviewDescendantActive = ({ conv, backgroundActive }: OverviewDescendant): boolean =>
  conv.status === 'working' ||
  conv.status === 'blocked' ||
  conv.status === 'error' ||
  backgroundActive ||
  conv.pendingAskCount > 0

export const overviewNodeKey = (conv: Pick<ConversationSummary, 'nodeId'>): string =>
  conv.nodeId === undefined || conv.nodeId === '' ? 'local' : conv.nodeId

/** Normalize a conversation's `cwd` into a canonical project key (preserving `/` and drive roots like `C:\`). */
export function overviewProjectKey(conv: Pick<ConversationSummary, 'cwd'>): string {
  const trimmed = conv.cwd.trim()
  if (trimmed === '') return ''
  if (trimmed === '/' || trimmed === '\\' || /^[A-Za-z]:[/\\]$/.test(trimmed)) return trimmed
  return trimmed.replace(/[/\\]+$/, '')
}

function splitPathSegments(projectKey: string): string[] {
  return projectKey.split(/[/\\]+/).filter((seg) => seg !== '')
}

/** Human-readable short project label derived from `cwd`, disambiguating colliding leaf names via parent segments. */
export function overviewProjectLabel(projectKey: string, allKeys?: ReadonlyArray<string>): string {
  if (projectKey === '') return ''
  const parts = splitPathSegments(projectKey)
  if (parts.length === 0) return projectKey
  const base = parts[parts.length - 1]!
  if (allKeys === undefined || allKeys.length <= 1) return base
  const hasCollision = allKeys.some((other) => {
    if (other === '' || other === projectKey) return false
    const otherParts = splitPathSegments(other)
    return otherParts.length > 0 && otherParts[otherParts.length - 1] === base
  })
  if (!hasCollision || parts.length < 2) return base
  return `${parts[parts.length - 2]}/${base}`
}

function sortOverviewDescendants(
  members: ReadonlyArray<ConversationSummary>,
  rootId: number,
  background: ConversationBackgroundIndex,
): OverviewDescendant[] {
  const byId = new Map(members.map((m) => [m.id, m] as const))
  const byParent = new Map<number, ConversationSummary[]>()
  for (const m of members) {
    if (m.parentConversationId === undefined) continue
    const list = byParent.get(m.parentConversationId)
    if (list) list.push(m)
    else byParent.set(m.parentConversationId, [m])
  }
  const makeEntry = (conv: ConversationSummary): OverviewDescendant => ({
    conv,
    backgroundActive: background.get(conv.id)?.active === true,
  })
  const directChildren = byParent.get(rootId) ?? []
  const directIds = new Set(directChildren.map((c) => c.id))
  const directEntries = directChildren.map((member) => {
    const subtree = new Set<number>()
    const queue = [member.id]
    let subtreeActiveCount = 0
    let subtreeErrorCount = 0
    let subtreeWaitingCount = 0
    for (let i = 0; i < queue.length; i++) {
      const id = queue[i]!
      if (subtree.has(id)) continue
      subtree.add(id)
      const c = byId.get(id)
      if (c) {
        if (c.status === 'error') subtreeErrorCount += 1
        if (c.status === 'blocked' || c.pendingAskCount > 0) subtreeWaitingCount += 1
        if (c.status === 'working' || c.status === 'blocked' || background.get(c.id)?.active === true) {
          subtreeActiveCount += 1
        }
      }
      for (const child of byParent.get(id) ?? []) queue.push(child.id)
    }
    return {
      ...makeEntry(member),
      direct: true,
      subtreeActiveCount,
      subtreeErrorCount,
      subtreeWaitingCount,
      subtreeDescendantCount: Math.max(0, subtree.size - 1),
      subtreeConversationIds: [...subtree],
    }
  })
  const deeperEntries = members.filter((m) => m.id !== rootId && !directIds.has(m.id)).map(makeEntry)
  return [...directEntries, ...deeperEntries].sort(
    (a, b) =>
      Number(isOverviewDescendantActive(b)) - Number(isOverviewDescendantActive(a)) ||
      b.conv.createdAt - a.conv.createdAt ||
      b.conv.id - a.conv.id,
  )
}

export function buildOverviewCards(input: {
  conversations: ReadonlyArray<ConversationSummary>
  background: ConversationBackgroundIndex
  profiles: ReadonlyArray<Profile>
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>
  viewedConversationIds?: ReadonlySet<number>
  t: WebMessageTranslator
}): OverviewCard[] {
  const profileNames = new Map(input.profiles.map((p) => [p.id, p.name] as const))
  const directRank = (d: OverviewDescendant) =>
    (d.subtreeErrorCount ?? 0) > 0 || (d.subtreeWaitingCount ?? 0) > 0 ? 1 : (d.subtreeActiveCount ?? 0) > 0 ? 0 : -1
  return aggregateAttentionTrees(input)
    .map((agg): OverviewCard => {
      const descendants = sortOverviewDescendants(agg.members, agg.root.id, input.background)
      const directDescendants = descendants
        .filter((d) => d.direct === true)
        .sort((a, b) => directRank(b) - directRank(a) || a.conv.createdAt - b.conv.createdAt || a.conv.id - b.conv.id)
      const bucket: OverviewCardBucket = agg.bucket ?? 'quiet'
      const membersByRecency = [...agg.members].sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)
      const errorMembers = membersByRecency.filter((m) => m.status === 'error')
      const waitingMembers = membersByRecency.filter((m) => m.status === 'blocked' || m.pendingAskCount > 0)
      return {
        root: agg.root,
        bucket,
        hasWaiting: agg.hasWaiting,
        hasError: agg.hasError,
        representative: agg.representative,
        backgroundActive: agg.backgroundActive,
        backgroundSummary: agg.backgroundSummary,
        activeDescendantCount: agg.activeDescendantCount,
        targetConversationId: agg.targetConversationId,
        profileLabel: profileNames.get(agg.root.profileId) ?? agg.root.profileId,
        summaryText: composeHonestTreeSummary({
          representative: agg.representative,
          root: agg.root,
          backgroundActive: agg.backgroundActive,
          backgroundSummary: agg.backgroundSummary,
          activeDescendantCount: agg.activeDescendantCount,
          t: input.t,
        }),
        automated: agg.root.ownedBy === 'helmx',
        memberIds: agg.members.map((m) => m.id),
        errorMembers,
        waitingMembers,
        descendants,
        directDescendants,
        hiddenDescendantCount: Math.max(0, descendants.length - OVERVIEW_DESCENDANT_LIMIT),
      }
    })
    .sort(
      (a, b) =>
        CARD_BUCKET_ORDER[a.bucket] - CARD_BUCKET_ORDER[b.bucket] ||
        Number(Boolean(b.root.pinned)) - Number(Boolean(a.root.pinned)) ||
        b.root.createdAt - a.root.createdAt ||
        b.root.id - a.root.id,
    )
}

export function buildArchivedOverviewCards(input: {
  conversations: ReadonlyArray<ConversationSummary>
  background: ConversationBackgroundIndex
  profiles: ReadonlyArray<Profile>
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>
}): OverviewCard[] {
  const byId = new Map(input.conversations.map((c) => [c.id, c] as const))
  const enabledPluginIds = collectEnabledPluginIds(input.plugins)
  const profileNames = new Map(input.profiles.map((p) => [p.id, p.name] as const))
  const trees = new Map<number, ConversationSummary[]>()
  for (const c of input.conversations) {
    const rootId = resolveNotificationRootId(byId, c.id)
    const list = trees.get(rootId)
    if (list) list.push(c)
    else trees.set(rootId, [c])
  }
  const cards: OverviewCard[] = []
  for (const [rootId, members] of trees) {
    const root = byId.get(rootId)
    if (
      !root ||
      !isConversationArchived(root) ||
      root.parentConversationId !== undefined ||
      (root.ownedBy ?? 'human') !== 'human'
    ) {
      continue
    }
    const rootProfile = input.profiles.find((p) => p.id === root.profileId)
    if (rootProfile && !isProfileVisible(rootProfile, enabledPluginIds)) continue
    const descendants = sortOverviewDescendants(members, root.id, input.background)
    cards.push({
      root,
      bucket: 'archived',
      hasWaiting: false,
      hasError: false,
      representative: root,
      backgroundActive: false,
      backgroundSummary: '',
      activeDescendantCount: 0,
      targetConversationId: root.id,
      profileLabel: profileNames.get(root.profileId) ?? root.profileId,
      summaryText: '',
      automated: false,
      memberIds: members.map((m) => m.id),
      errorMembers: [],
      waitingMembers: [],
      descendants,
      directDescendants: descendants.filter((d) => d.direct === true),
      hiddenDescendantCount: Math.max(0, descendants.length - OVERVIEW_DESCENDANT_LIMIT),
    })
  }
  return cards.sort((a, b) => b.root.createdAt - a.root.createdAt || b.root.id - a.root.id)
}

export function overviewDescendantMatchesQuery(descendant: OverviewDescendant, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (needle === '') return false
  const idNeedle = needle.startsWith('#') ? needle.slice(1) : needle
  return /^\d+$/.test(idNeedle)
    ? descendant.conv.id === Number(idNeedle)
    : descendant.conv.title.toLowerCase().includes(needle)
}

function overviewCardMatchesQuery(card: OverviewCard, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (needle === '') return true
  if (
    card.root.title.toLowerCase().includes(needle) ||
    card.profileLabel.toLowerCase().includes(needle) ||
    overviewNodeKey(card.root).toLowerCase().includes(needle) ||
    overviewProjectKey(card.root).toLowerCase().includes(needle) ||
    card.summaryText.toLowerCase().includes(needle)
  ) return true
  const idNeedle = needle.startsWith('#') ? needle.slice(1) : needle
  if (/^\d+$/.test(idNeedle)) {
    const wanted = Number(idNeedle)
    return card.root.id === wanted || card.descendants.some((d) => d.conv.id === wanted)
  }
  return card.descendants.some((d) => overviewDescendantMatchesQuery(d, needle))
}

export function filterOverviewCards(cards: ReadonlyArray<OverviewCard>, filter: OverviewCardFilter): OverviewCard[] {
  return cards.filter(
    (card) =>
      (filter.bucket === 'all' || card.bucket === filter.bucket) &&
      (filter.profileId === '' || card.root.profileId === filter.profileId) &&
      (filter.nodeId === '' || overviewNodeKey(card.root) === filter.nodeId) &&
      (filter.project === undefined || filter.project === '' || overviewProjectKey(card.root) === filter.project) &&
      (filter.source !== 'human' || !card.automated) &&
      (filter.source !== 'automated' || card.automated) &&
      overviewCardMatchesQuery(card, filter.query ?? ''),
  )
}

export function overviewBucketCounts(
  cards: ReadonlyArray<OverviewCard>,
  context: { profileId?: string; nodeId?: string; project?: string; source?: OverviewSourceFilter; query?: string } = {},
  archivedCards: ReadonlyArray<OverviewCard> = [],
): { all: number; needs_attention: number; running: number; unread_done: number; archived: number } {
  const base = {
    bucket: 'all' as const,
    profileId: context.profileId ?? '',
    nodeId: context.nodeId ?? '',
    ...(context.project !== undefined ? { project: context.project } : {}),
    ...(context.query !== undefined ? { query: context.query } : {}),
  }
  const scoped = filterOverviewCards(cards, {
    ...base,
    ...(context.source !== undefined ? { source: context.source } : {}),
  })
  const scopedArchived = archivedCards.length === 0 ? [] : filterOverviewCards(archivedCards, base)
  const counts = { all: scoped.length, needs_attention: 0, running: 0, unread_done: 0, archived: scopedArchived.length }
  for (const card of scoped) {
    if (card.bucket === 'needs_attention' || card.bucket === 'running' || card.bucket === 'unread_done') {
      counts[card.bucket] += 1
    }
  }
  return counts
}

export function overviewProfileOptions(cards: ReadonlyArray<OverviewCard>): Array<{ id: string; label: string }> {
  const seen = new Set<string>()
  const out: Array<{ id: string; label: string }> = []
  for (const c of cards) {
    if (!seen.has(c.root.profileId)) {
      seen.add(c.root.profileId)
      out.push({ id: c.root.profileId, label: c.profileLabel })
    }
  }
  return out
}

export const overviewNodeOptions = (cards: ReadonlyArray<OverviewCard>): string[] =>
  [...new Set(cards.map((c) => overviewNodeKey(c.root)))]

export function overviewProjectOptions(cards: ReadonlyArray<OverviewCard>): Array<{ id: string; label: string }> {
  const keys = [...new Set(cards.map((c) => overviewProjectKey(c.root)).filter((k) => k !== ''))]
  return keys.map((key) => ({ id: key, label: overviewProjectLabel(key, keys) }))
}

export function groupOverviewCards(
  cards: ReadonlyArray<OverviewCard>,
  groupBy: OverviewGroupBy,
  t: WebMessageTranslator,
): OverviewCardGroup[] {
  if (cards.length === 0) return []
  const byKey = new Map<string, OverviewCardGroup>()
  const push = (id: string, init: () => OverviewCardGroup, card: OverviewCard) => {
    let g = byKey.get(id)
    if (!g) {
      g = init()
      byKey.set(id, g)
    }
    g.cards.push(card)
  }
  const allProjectKeys =
    groupBy === 'project'
      ? [...new Set(cards.map((c) => overviewProjectKey(c.root)).filter((k) => k !== ''))]
      : undefined
  for (const card of cards) {
    if (groupBy === 'status') {
      push(
        card.bucket,
        () => ({
          key: `bucket:${card.bucket}`,
          kind: 'bucket',
          bucket: card.bucket,
          label: t(BUCKET_LABEL_KEYS[card.bucket]),
          cards: [],
        }),
        card,
      )
    } else if (groupBy === 'profile') {
      const pid = card.root.profileId
      push(pid, () => ({ key: `profile:${pid}`, kind: 'profile', label: card.profileLabel || pid, cards: [] }), card)
    } else if (groupBy === 'project') {
      const pk = overviewProjectKey(card.root)
      push(
        pk,
        () => ({
          key: `project:${pk || 'none'}`,
          kind: 'project',
          projectKey: pk,
          label: pk === '' ? t('shell.overview.noProject') : overviewProjectLabel(pk, allProjectKeys),
          cards: [],
        }),
        card,
      )
    } else {
      const nk = overviewNodeKey(card.root)
      push(
        nk,
        () => ({
          key: `node:${nk}`,
          kind: 'node',
          nodeId: nk,
          label: nk === 'local' ? t('shell.overview.localNode') : nk,
          cards: [],
        }),
        card,
      )
    }
  }
  return groupBy === 'status'
    ? ORDERED_BUCKETS.map((b) => byKey.get(b)).filter((g): g is OverviewCardGroup => g !== undefined)
    : [...byKey.values()]
}

/** Flatten cards when a single-value filter already pins the active group axis to avoid a redundant section header. */
export const overviewShouldShowSectionHeaders = (
  filter: Pick<OverviewFilterState, 'groupBy' | 'bucket' | 'profileId' | 'nodeId'> & { project?: string },
): boolean =>
  !(
    (filter.groupBy === 'status' && filter.bucket !== 'all') ||
    (filter.groupBy === 'profile' && filter.profileId !== '') ||
    (filter.groupBy === 'node' && filter.nodeId !== '') ||
    (filter.groupBy === 'project' && (filter.project ?? '') !== '')
  )

export function parseOverviewFilterParams(params: Record<string, string> | undefined): OverviewFilterState {
  if (params === undefined) return OVERVIEW_DEFAULT_FILTER
  return {
    bucket: VALID_PARAM_SETS.bucket.has(params.bucket ?? '') ? (params.bucket as OverviewBucketFilter) : 'all',
    profileId: params.profile ?? '',
    nodeId: params.node ?? '',
    project: params.project ?? '',
    source: VALID_PARAM_SETS.source.has(params.source ?? '') ? (params.source as OverviewSourceFilter) : 'human',
    query: params.q ?? '',
    groupBy: VALID_PARAM_SETS.group.has(params.group ?? '') ? (params.group as OverviewGroupBy) : 'status',
  }
}

export function overviewFilterParamsRepair(
  params: Record<string, string> | undefined,
): Record<string, undefined> | null {
  if (params === undefined) return null
  const deletions: Record<string, undefined> = {}
  let repairNeeded = false
  for (const key of Object.keys(params)) {
    const knownKey = (OVERVIEW_FILTER_PARAM_KEYS as readonly string[]).includes(key)
    const invalidChoice =
      key in VALID_PARAM_SETS && !VALID_PARAM_SETS[key as keyof typeof VALID_PARAM_SETS].has(params[key] ?? '')
    if (!knownKey || invalidChoice) {
      deletions[key] = undefined
      repairNeeded = true
    }
  }
  return repairNeeded ? deletions : null
}

// Sidebar working set helpers

const SIDEBAR_GROUP_BY_SET: ReadonlySet<string> = new Set(['status', 'profile', 'node', 'project', 'date'])

export function loadSidebarGroupBy(storage?: StorageReader | null): SidebarGroupBy {
  const raw = readStorageItem(SIDEBAR_GROUP_BY_STORAGE_KEY, storage)
  return raw !== null && SIDEBAR_GROUP_BY_SET.has(raw) ? (raw as SidebarGroupBy) : 'status'
}

export function saveSidebarGroupBy(groupBy: SidebarGroupBy, storage?: StorageWriter | null): SidebarGroupBy {
  writeStorageItem(SIDEBAR_GROUP_BY_STORAGE_KEY, groupBy, storage)
  return groupBy
}

function sliceQuietGroup(
  groupCards: ReadonlyArray<OverviewCard>,
  activeIds: ReadonlySet<number>,
  quietLimit: number,
): { cards: OverviewCard[]; omittedQuietCount: number } {
  const pinnedActive: OverviewCard[] = []
  const pinnedQuiet: OverviewCard[] = []
  const active: OverviewCard[] = []
  const quiet: OverviewCard[] = []
  for (const c of groupCards) {
    if (c.root.pinned) {
      if (c.bucket === 'quiet') pinnedQuiet.push(c)
      else pinnedActive.push(c)
    } else if (c.bucket === 'quiet') {
      quiet.push(c)
    } else {
      active.push(c)
    }
  }
  const byRecency = (a: OverviewCard, b: OverviewCard) =>
    b.root.updatedAt - a.root.updatedAt || b.root.createdAt - a.root.createdAt || b.root.id - a.root.id
  pinnedQuiet.sort(byRecency)
  quiet.sort(byRecency)
  const cap = Math.max(0, quietLimit)
  const kept = quiet.filter(
    (c, i) => i < cap || activeIds.has(c.root.id) || c.descendants.some((d) => activeIds.has(d.conv.id)),
  )
  return {
    cards: [...pinnedActive, ...pinnedQuiet, ...active, ...kept],
    omittedQuietCount: quiet.length - kept.length,
  }
}

const searchHumanCards = (humanCards: ReadonlyArray<OverviewCard>, query: string) =>
  filterOverviewCards(humanCards, { bucket: 'all', profileId: '', nodeId: '', source: 'all', query })

function sortPinnedSidebarCards(cards: ReadonlyArray<OverviewCard>): OverviewCard[] {
  return [...cards].sort(
    (a, b) =>
      CARD_BUCKET_ORDER[a.bucket] - CARD_BUCKET_ORDER[b.bucket] ||
      b.root.updatedAt - a.root.updatedAt ||
      b.root.createdAt - a.root.createdAt ||
      b.root.id - a.root.id,
  )
}

function partitionPinnedCards(cards: ReadonlyArray<OverviewCard>): {
  pinned: OverviewCard[]
  unpinned: OverviewCard[]
} {
  const pinned: OverviewCard[] = []
  const unpinned: OverviewCard[] = []
  for (const c of cards) {
    if (c.root.pinned) pinned.push(c)
    else unpinned.push(c)
  }
  return { pinned: sortPinnedSidebarCards(pinned), unpinned }
}

const DATE_BUCKET_ORDER: readonly SidebarDateBucket[] = ['today', 'yesterday', 'earlier']
const DATE_BUCKET_LABEL_KEYS: Record<SidebarDateBucket, WebMessageKey> = {
  today: 'shell.sidebar.dateToday',
  yesterday: 'shell.sidebar.dateYesterday',
  earlier: 'shell.sidebar.dateEarlier',
}

export function buildSidebarWorkingSet(input: {
  cards: ReadonlyArray<OverviewCard>
  activeConversationIds: ReadonlySet<number>
  query?: string
  recentLimit?: number
}): SidebarWorkingSet {
  const { cards, activeConversationIds, query = '', recentLimit = SIDEBAR_RECENT_QUIET_LIMIT } = input
  const humanCards = cards.filter((c) => !c.automated)
  const trimmed = query.trim()
  if (trimmed !== '') {
    return {
      cards: searchHumanCards(humanCards, trimmed),
      totalRootCount: humanCards.length,
      omittedQuietCount: 0,
      searchActive: true,
    }
  }
  const sliced = sliceQuietGroup(humanCards, activeConversationIds, recentLimit)
  return {
    cards: sliced.cards,
    totalRootCount: humanCards.length,
    omittedQuietCount: sliced.omittedQuietCount,
    searchActive: false,
  }
}

export function buildSidebarGroupedWorkingSet(input: {
  groupBy: SidebarGroupBy
  cards: ReadonlyArray<OverviewCard>
  activeConversationIds: ReadonlySet<number>
  agentStandings?: ReadonlyArray<AgentStanding>
  query?: string
  recentLimit?: number
  perGroupQuietLimit?: number
  nowMs?: number
  t: WebMessageTranslator
}): SidebarGroupedWorkingSet {
  const {
    groupBy, cards, activeConversationIds, agentStandings, query = '',
    recentLimit = SIDEBAR_RECENT_QUIET_LIMIT, perGroupQuietLimit = SIDEBAR_PER_GROUP_QUIET_LIMIT,
    nowMs, t,
  } = input

  const humanCards = cards.filter((c) => !c.automated)
  const totalRootCount = humanCards.length
  const trimmed = query.trim()
  const searchActive = trimmed !== ''

  if (groupBy === 'status' || groupBy === 'project' || groupBy === 'date') {
    const scopedCards = searchActive ? searchHumanCards(humanCards, trimmed) : humanCards
    const { pinned, unpinned } = partitionPinnedCards(scopedCards)
    const groups: SidebarWorkingSetGroup[] = []
    if (pinned.length > 0) {
      groups.push({
        key: 'pinned',
        kind: 'pinned',
        label: t('shell.sidebar.pinnedGroup'),
        cards: pinned,
        totalGroupCount: pinned.length,
      })
    }

    let omittedQuietCount = 0
    if (groupBy === 'status') {
      const rest = searchActive
        ? unpinned
        : (() => {
            const sliced = sliceQuietGroup(unpinned, activeConversationIds, recentLimit)
            omittedQuietCount = sliced.omittedQuietCount
            return sliced.cards
          })()
      for (const g of groupOverviewCards(rest, 'status', t)) {
        groups.push({ ...g, totalGroupCount: g.cards.length })
      }
      return { groups, totalRootCount, omittedQuietCount, searchActive }
    }

    if (groupBy === 'date') {
      const byBucket = new Map<SidebarDateBucket, OverviewCard[]>()
      for (const c of unpinned) {
        const ts = Math.max(c.root.updatedAt, c.representative.updatedAt)
        const bucket = resolveDateBucket(ts, nowMs)
        const list = byBucket.get(bucket)
        if (list) list.push(c)
        else byBucket.set(bucket, [c])
      }
      for (const bucket of DATE_BUCKET_ORDER) {
        const rawCards = byBucket.get(bucket)
        if (rawCards === undefined || rawCards.length === 0) continue
        if (searchActive) {
          const sorted = sortPinnedSidebarCards(rawCards)
          groups.push({
            key: `date:${bucket}`,
            kind: 'date',
            dateBucket: bucket,
            label: t(DATE_BUCKET_LABEL_KEYS[bucket]),
            cards: sorted,
            totalGroupCount: rawCards.length,
          })
          continue
        }
        const limit = bucket === 'today' ? recentLimit : perGroupQuietLimit
        const sliced = sliceQuietGroup(rawCards, activeConversationIds, limit)
        omittedQuietCount += sliced.omittedQuietCount
        groups.push({
          key: `date:${bucket}`,
          kind: 'date',
          dateBucket: bucket,
          label: t(DATE_BUCKET_LABEL_KEYS[bucket]),
          cards: sliced.cards,
          totalGroupCount: rawCards.length,
        })
      }
      return { groups, totalRootCount, omittedQuietCount, searchActive }
    }

    // groupBy === 'project'
    const byProject = new Map<string, OverviewCard[]>()
    for (const c of unpinned) {
      const pKey = normalizeProjectPath(c.root.cwd)
      const list = byProject.get(pKey)
      if (list) list.push(c)
      else byProject.set(pKey, [c])
    }
    const labels = buildProjectDisplayLabels([...byProject.keys()], t('shell.sidebar.noProject'))
    const projectEntries = [...byProject.entries()].sort(([pathA, cardsA], [pathB, cardsB]) => {
      if ((pathA === '') !== (pathB === '')) return pathA === '' ? 1 : -1
      const activeA = cardsA.some((c) => c.bucket !== 'quiet')
      const activeB = cardsB.some((c) => c.bucket !== 'quiet')
      if (activeA !== activeB) return activeA ? -1 : 1
      const latestA = Math.max(...cardsA.map((c) => c.root.updatedAt))
      const latestB = Math.max(...cardsB.map((c) => c.root.updatedAt))
      return latestB - latestA || pathA.localeCompare(pathB)
    })
    for (const [pKey, rawCards] of projectEntries) {
      const label = labels.get(pKey) ?? (pKey || t('shell.sidebar.noProject'))
      const key = pKey === '' ? 'project:__none__' : `project:${pKey}`
      if (searchActive) {
        groups.push({
          key,
          kind: 'project',
          projectPath: pKey,
          label,
          cards: sortPinnedSidebarCards(rawCards),
          totalGroupCount: rawCards.length,
        })
        continue
      }
      const sliced = sliceQuietGroup(rawCards, activeConversationIds, perGroupQuietLimit)
      omittedQuietCount += sliced.omittedQuietCount
      groups.push({
        key,
        kind: 'project',
        projectPath: pKey,
        label,
        cards: sliced.cards,
        totalGroupCount: rawCards.length,
      })
    }
    return { groups, totalRootCount, omittedQuietCount, searchActive }
  }

  const standingByProfile = new Map((agentStandings ?? []).map((s) => [s.profileId, s] as const))

  if (searchActive) {
    const groups = groupOverviewCards(searchHumanCards(humanCards, trimmed), groupBy, t).map((g) => {
      const sorted = sortPinnedSidebarCards(g.cards)
      if (groupBy !== 'profile') return { ...g, cards: sorted, totalGroupCount: g.cards.length }
      const profileId = g.cards[0]!.root.profileId
      const standing = standingByProfile.get(profileId)
      return {
        ...g,
        cards: sorted,
        profileId,
        label: standing?.label || g.label,
        canCreateConversation: standing?.canCreateConversation === true,
        totalGroupCount: g.cards.length,
      }
    })
    return { groups, totalRootCount, omittedQuietCount: 0, searchActive: true }
  }

  let omittedQuietCount = 0
  if (groupBy === 'node') {
    const groups = groupOverviewCards(humanCards, 'node', t).map((g) => {
      const sliced = sliceQuietGroup(g.cards, activeConversationIds, perGroupQuietLimit)
      omittedQuietCount += sliced.omittedQuietCount
      return { ...g, cards: sliced.cards, totalGroupCount: g.cards.length }
    })
    return { groups, totalRootCount, omittedQuietCount, searchActive: false }
  }

  const byProfile = new Map<string, OverviewCard[]>()
  for (const c of humanCards) {
    const list = byProfile.get(c.root.profileId)
    if (list) list.push(c)
    else byProfile.set(c.root.profileId, [c])
  }
  const seen = new Set<string>()
  const groups: SidebarWorkingSetGroup[] = []
  const appendProfileGroup = (
    profileId: string,
    label: string,
    canCreateConversation: boolean,
    rawCards: OverviewCard[],
  ) => {
    const sliced = sliceQuietGroup(rawCards, activeConversationIds, perGroupQuietLimit)
    omittedQuietCount += sliced.omittedQuietCount
    groups.push({
      key: `profile:${profileId}`,
      kind: 'profile',
      profileId,
      label,
      canCreateConversation,
      cards: sliced.cards,
      totalGroupCount: rawCards.length,
    })
    seen.add(profileId)
  }
  for (const s of agentStandings ?? []) {
    const raw = byProfile.get(s.profileId) ?? []
    if (raw.length > 0 || s.canCreateConversation) appendProfileGroup(s.profileId, s.label, s.canCreateConversation, raw)
  }
  for (const [pid, raw] of byProfile) {
    if (!seen.has(pid)) appendProfileGroup(pid, raw[0]!.profileLabel || pid, false, raw)
  }
  return {
    groups: [...groups.filter((g) => g.cards.length > 0), ...groups.filter((g) => g.cards.length === 0)],
    totalRootCount,
    omittedQuietCount,
    searchActive: false,
  }
}

export function resolveSidebarOverviewDescendants(input: {
  card: OverviewCard
  expanded: boolean
  activeConversationIds: ReadonlySet<number>
  query?: string
}): SidebarOverviewDescendantsSlice {
  const { card, expanded, activeConversationIds, query = '' } = input
  const descendants = card.directDescendants
  if (descendants.length === 0) return { visible: [], hiddenCount: 0, hasCollapsibleQuiet: false }

  const branchByConv = new Map<number, number>()
  for (const d of descendants) for (const id of d.subtreeConversationIds ?? [d.conv.id]) branchByConv.set(id, d.conv.id)

  const currentBranches = new Set<number>()
  for (const id of activeConversationIds) {
    const b = branchByConv.get(id)
    if (b !== undefined) currentBranches.add(b)
  }

  const matchedBranches = new Set<number>()
  const trimmed = query.trim()
  if (trimmed !== '') {
    for (const c of card.descendants) {
      if (overviewDescendantMatchesQuery(c, trimmed)) {
        const b = branchByConv.get(c.conv.id)
        if (b !== undefined) matchedBranches.add(b)
      }
    }
  }

  const isAttention = (d: OverviewDescendant) => (d.subtreeErrorCount ?? 0) > 0 || (d.subtreeWaitingCount ?? 0) > 0
  const ranked = [...descendants].sort(
    (a, b) =>
      Number(currentBranches.has(b.conv.id)) - Number(currentBranches.has(a.conv.id)) ||
      Number(matchedBranches.has(b.conv.id)) - Number(matchedBranches.has(a.conv.id)) ||
      Number(isAttention(b)) - Number(isAttention(a)) ||
      a.conv.createdAt - b.conv.createdAt ||
      a.conv.id - b.conv.id,
  )
  const selected = expanded
    ? ranked
    : ranked
        .filter((d) => currentBranches.has(d.conv.id) || matchedBranches.has(d.conv.id) || isAttention(d))
        .slice(0, SIDEBAR_DESCENDANT_AUTO_LIMIT)
  const selectedIds = new Set(selected.map((d) => d.conv.id))
  const visible = descendants.filter((d) => selectedIds.has(d.conv.id))
  return { visible, hiddenCount: Math.max(0, ranked.length - visible.length), hasCollapsibleQuiet: ranked.length > 0 }
}

export function resolveSidebarOverviewPrimaryTarget(
  card: OverviewCard,
  visibleDescendants: ReadonlyArray<OverviewDescendant>,
): number {
  return card.targetConversationId !== card.root.id &&
    visibleDescendants.some((d) => d.conv.id === card.targetConversationId)
    ? card.root.id
    : card.targetConversationId
}
