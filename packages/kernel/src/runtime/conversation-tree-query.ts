import { createHash, hash } from 'node:crypto'
import {
  ARCHIVED_TAG, CONVERSATION_TREE_BUCKETS, CONVERSATION_TREE_DEFAULT_LIMIT, CONVERSATION_TREE_MAX_ANCESTORS,
  collectBackgroundBadgeDocs, collectBackgroundBadgePanels, createPluginBackgroundActivityProjection,
  normalizeProjectPathKey, projectPathLabels, HelmxError, isConversationArchived, isProfileOwnerActive, OVERVIEW_CARD_META_SLOT,
  isPlainObject, isRecord, isVisibleConversationRun, parseCanonicalId, parseNavigationTarget, parsePluginUiContribution, readConversationTrackingHistory,
  projectConversationAttention, projectConversationTracking, resolveConversationTreeRootId, resolveLocalizedText, summarizeConversationActivity,
  type BackgroundBadgeCandidate, type ConversationTrackingScope, type ConversationSummary, type ConversationTreeBucket, type ConversationTreeCardConversation, type ConversationTreeQuery,
  type ConversationTreeQueryResult, type ConversationTreeRow, type Profile,
} from '@helmx/protocol'
import type { PluginHost } from '../plugins/plugin-host.js'
import { conversationSubtreeRevision } from './conversation-subtree.js'
import { comparePosition, ConversationTreeRows, extendRevision, type Position } from './conversation-tree-rows.js'

type Redact = (text: string) => string
type Group = ConversationTreeQueryResult['groups'][number]
type Options = NonNullable<ConversationTreeQueryResult['options']>
type DirectoryOption = Options['directories'][number]
type MetadataPage = Pick<ConversationTreeQueryResult, 'groups' | 'coverage' | 'options' | 'nextMetadataOffset'>
type MetadataCatalog = { revision: string; pages: Map<number, MetadataPage> }
type DirectoryGroup = DirectoryOption['groups'][number] & { nodeId?: string; cwd?: string }
type Memberships = Pick<ReadonlyMap<number, DirectoryGroup>, 'get' | 'has'>
type Directory = { key: string; pluginId: string; label: string; groups: Map<string, DirectoryGroup>; byConversation: Memberships }
type DirectoryHost = Pick<PluginHost, 'listUi' | 'getPublicDoc'>

function publicQueryDoc(host: DirectoryHost, pluginId: string, name: string): unknown {
  try { return host.getPublicDoc(pluginId, name).value }
  catch (error) {
    if (!(error instanceof HelmxError && ['plugin_doc_not_found', 'session_doc_requires_conversation'].includes(error.code))) throw error
  }
}

function readDirectory(value: unknown, redact: Redact, readMembership?: (id: number) => string | null) {
  if (!isRecord(value) || !Number.isFinite(value.revision) || !Array.isArray(value.groups)) return
  const groups = new Map<string, DirectoryGroup>()
  for (const group of value.groups) {
    if (!isRecord(group) || typeof group.id !== 'string' || !group.id.trim() || groups.has(group.id) ||
      typeof group.label !== 'string' || !group.label.trim() ||
      [group.profileId, group.nodeId, group.cwd].some(v => v !== undefined && (typeof v !== 'string' || !v.trim())) ||
      (group.archived !== undefined && typeof group.archived !== 'boolean')) return
    groups.set(group.id, {
      id: group.id, label: redact(group.label), archived: group.archived === true,
      nodeId: typeof group.nodeId === 'string' ? redact(group.nodeId) : undefined,
      cwd: typeof group.cwd === 'string' ? redact(group.cwd) : undefined,
    })
  }
  const publicGroups = new Map(Array.from(groups.values(), group => [redact(group.id), group]))
  if (publicGroups.size !== groups.size) return
  if (readMembership) {
    const byConversation: Memberships = {
      get: id => groups.get(readMembership(id) ?? ''),
      has: id => readMembership(id) !== null,
    }
    return { groups: publicGroups, byConversation }
  }
  if (!isRecord(value.byConversation)) return
  const byConversation = new Map<number, DirectoryGroup>()
  for (const [key, id] of Object.entries(value.byConversation)) {
    const conversationId = parseCanonicalId(key)
    if (typeof id !== 'string' || conversationId === undefined) return
    const group = groups.get(id)
    if (group) byConversation.set(conversationId, group)
  }
  return { groups: publicGroups, byConversation }
}

export function conversationTreeDirectories(host: DirectoryHost & Pick<PluginHost, 'conversationGroupMembershipReader'>, locale: NonNullable<ConversationTreeQuery['locale']>, redact: Redact) {
  const items = host.listUi().flatMap(raw => {
    if (raw.surface !== 'sidebar.item') return []
    const item = parsePluginUiContribution(raw)
    return item?.surface === 'sidebar.item' && item.spec.conversationGroups && parseNavigationTarget(item.spec.target)?.kind === 'screen' ? [item] : []
  }).sort((a, b) => (a.spec.order ?? 100) - (b.spec.order ?? 100) || `${a.pluginId}/${a.spec.id}`.localeCompare(`${b.pluginId}/${b.spec.id}`))
  const directories = new Map<string, Directory>(), unavailableDirectories = new Set<string>()
  for (const { pluginId, spec } of items) {
    const source = spec.conversationGroups!
    const key = redact(`groups:${pluginId}/${source.doc}`)
    if (directories.has(key) || unavailableDirectories.has(key)) continue
    const read = source.membershipField ? host.conversationGroupMembershipReader(pluginId, source.doc) : undefined
    const data = (!source.membershipField || read) && readDirectory(publicQueryDoc(host, pluginId, source.doc), redact, read)
    if (data) directories.set(key, { key, pluginId, label: redact(resolveLocalizedText(source.label, locale)), ...data })
    else unavailableDirectories.add(key)
  }
  return { directories, unavailableDirectories }
}

function conversationTreeTrackingSources(host: DirectoryHost) {
  const seen = new Set<string>()
  const sources: { pluginId: string; doc: unknown }[] = []
  for (const raw of host.listUi()) {
    if (raw.surface !== 'plugin.slot') continue
    const item = parsePluginUiContribution(raw)
    if (item?.surface !== 'plugin.slot' || item.spec.target !== OVERVIEW_CARD_META_SLOT || !item.spec.trackingDoc) continue
    const key = `${item.pluginId}/${item.spec.trackingDoc}`
    if (seen.has(key)) continue
    seen.add(key)
    sources.push({ pluginId: item.pluginId, doc: publicQueryDoc(host, item.pluginId, item.spec.trackingDoc) })
  }
  return sources
}

export function conversationTreeTrackingDocs(host: DirectoryHost): unknown[] {
  return conversationTreeTrackingSources(host).map(({ doc }) => doc)
}

export function conversationTreeTracking(host: DirectoryHost & Pick<PluginHost, 'publicSessionProjection'>) {
  const sources = conversationTreeTrackingSources(host)
  let complete = true
  const histories = sources.flatMap(({ pluginId, doc }) => {
    const history = isPlainObject(doc) && readConversationTrackingHistory(doc)
    if (!history) return []
    const read = host.publicSessionProjection(pluginId, history.sessionDoc)
    if (read) return [read]
    complete = false
    return []
  })
  return {
    docs: sources.map(({ doc }) => doc),
    get complete() { return complete },
    isResolved(id: number) {
      let resolved = false
      for (const read of histories) {
        const value = read(id)
        if (value === 'resolved') resolved = true
        else if (value !== null && value !== 'open') complete = false
      }
      return resolved
    },
  }
}

export function conversationTreeBackground(host: DirectoryHost) {
  const panels = collectBackgroundBadgePanels(host.listUi())
  const docs = Object.fromEntries(collectBackgroundBadgeDocs(panels).map(({ pluginId, doc }) =>
    [`${pluginId}/${doc}`, publicQueryDoc(host, pluginId, doc)]))
  return createPluginBackgroundActivityProjection({ panels, pluginDocs: docs }).has
}

function resolveScope(scope: string | undefined, { directories, unavailableDirectories }: ReturnType<typeof conversationTreeDirectories>): {
  acceptsRoot: (id: number) => boolean; trackingScope?: ConversationTrackingScope
} {
  if (!scope) return { acceptsRoot: () => true }
  if (scope === 'independent') {
    if (unavailableDirectories.size) throw new HelmxError('conversation_directory_unavailable', 'A public conversation directory is unavailable', 409)
    const all = [...directories.values()]
    return { acceptsRoot: id => !all.some(d => d.byConversation.has(id)) }
  }
  const separator = scope.indexOf('/', scope.indexOf('/') + 1)
  const key = scope.slice(0, separator), groupId = scope.slice(separator + 1)
  if (unavailableDirectories.has(key)) throw new HelmxError('conversation_directory_unavailable', 'The selected conversation directory is unavailable', 409)
  const directory = directories.get(key)
  const group = directory?.groups.get(groupId)
  if (!directory || (groupId && !group)) throw new HelmxError('validation_error', 'Unknown conversation directory scope', 400)
  return {
    acceptsRoot: id => group ? directory.byConversation.get(id) === group : !directory.byConversation.has(id),
    trackingScope: { directory, group },
  }
}

type RootMeta = BackgroundBadgeCandidate & Pick<ConversationSummary, 'title' | 'nodeId' | 'cwd' | 'pinned' | 'unread' | 'createdAt' | 'updatedAt' | 'stateChangeSeq'> & { failureAckTaskId?: number }

/** All reads in a query share one synchronous mirror revision. */
export interface ConversationTreeSource {
  /** Descending (createdAt, id), including orphaned descendants. */
  ordered: Iterable<RootMeta>
  parents: Iterable<{ id: number; parentConversationId: number }>
  meta(id: number): RootMeta | undefined
  read(id: number): ConversationSummary
  hasGroupMembership(id: number): boolean
  hasActivity(meta: RootMeta): boolean
}

function branchesOf(source: ConversationTreeSource) {
  const parents = new Map<number, { parentConversationId: number }>()
  for (const link of source.parents) parents.set(link.id, link)
  const branches = new Map<number, number[]>()
  const roots = new Map<number, number>()
  const findRoot = (id: number) => {
    const path = new Set<number>()
    let current = id
    while (!roots.has(current)) {
      const parent = parents.get(current)?.parentConversationId
      if (parent === undefined || !parents.has(parent) && !source.meta(parent)) break
      if (path.has(parent)) return resolveConversationTreeRootId(parents, id)
      path.add(current)
      current = parent
    }
    const root = roots.get(current) ?? current
    for (const member of path) roots.set(member, root)
    return root
  }
  for (const id of parents.keys()) {
    const rootId = findRoot(id)
    const tree = branches.get(rootId)
    if (tree) tree.push(id)
    else branches.set(rootId, [id])
  }
  return branches
}

type TreeMember = RootMeta & Pick<ConversationSummary, 'status' | 'pendingAskCount' | 'pendingAskSince' | 'runStartedAt' | 'quiet' | 'contextUsage' | 'doing' | 'lastError'>

const idleStatus = (meta: RootMeta) => meta.unread ? 'done' : 'idle'
function treeMember(source: ConversationTreeSource, meta: RootMeta): TreeMember {
  return source.hasActivity(meta) ? source.read(meta.id) : { ...meta, status: idleStatus(meta), pendingAskCount: 0 }
}

const compacting = (c: TreeMember) => c.contextUsage?.compacting === true
const waiting = (c: TreeMember) => c.status === 'blocked' || c.pendingAskCount > 0
const statusRank = { error: 4, blocked: 3, working: 2, done: 1, idle: 0 } as const
const attentionRank = (c: TreeMember, background: boolean) => Number(isVisibleConversationRun(c) || background || waiting(c) || c.status === 'error')

type Query = ReturnType<typeof prepareConversationTreeQuery>
type Tracking = ReturnType<typeof projectConversationTracking>
type Activity = Pick<ConversationTreeRow, 'targetConversationId' | 'activeSourceId' | 'activeDescendantCount' | 'hasError' | 'hasWaiting' |
  'waitingSince' | 'runningSince' | 'compacting' | 'backgroundActive' | 'trackedAttention' | 'trackedFailure' | 'attentionIds'>
type Detail = { status: TreeMember['status']; representativeId: number; descendants?: number[]; activity?: Activity }
interface ConversationTreeIndex {
  sections: ReadonlyMap<string, ConversationTreeRows>
  profileNames: ReadonlyMap<string, string>
  details: ReadonlyMap<number, Detail>
  meta: ConversationTreeSource['meta']
  estimatedRowBytes: number
  hasOptions: boolean
  rowsRevision: string
  metadata: Pick<ConversationTreeQueryResult, 'groups' | 'coverage' | 'counts'> & { options: Options }
  catalogs: Map<boolean, MetadataCatalog>
}
type ReadConversation = (id: number) => ConversationSummary | undefined

const noBackground: ReadonlySet<number> = new Set()
const noMembers: readonly TreeMember[] = []
function treeFacts(meta: RootMeta, branch: number[] | undefined, query: Query, snapshot: QuerySnapshot, tracking?: Tracking) {
  const { conversations, pluginBackground, pendingAskConversationIds: asks } = snapshot
  const root = treeMember(conversations, meta), archived = root.tags.includes(ARCHIVED_TAG)
  const follow = archived ? undefined : tracking?.tracking.get(root.id)
  const resting = archived ? 'archived' : root.ownedBy !== 'helmx' && root.status === 'done' && root.unread && !query.viewed.has(root.id) ? 'unread_done' : 'quiet'
  // A lone resting root needs neither a member list nor activity aggregation.
  if (!branch && root.status === idleStatus(root) && (archived || !root.pendingAskCount && !compacting(root) &&
    !asks?.has(root.id) && !tracking?.attention.has(root.id) && !tracking?.failures.has(root.id) && !pluginBackground?.(root))) {
    return { root, members: noMembers, representative: root, background: noBackground, detail: undefined,
      bucket: resting as ConversationTreeBucket, position: rootPosition(root, resting), tracking: follow }
  }
  const descendants = root.parentConversationId === undefined ? branch : branch?.filter(id => id !== root.id)
  const members = [root]
  if (descendants) for (const id of descendants) members.push(treeMember(conversations, conversations.meta(id)!))
  const background = new Set<number>()
  let representative = root, active: TreeMember | undefined, pending: TreeMember | undefined
  let waitingSince: number | undefined, runningSince: number | undefined, hasCompacting = false
  const score = (c: TreeMember) => (isVisibleConversationRun(c) ? 4 : background.has(c.id) ? 2 : 0) + Number(c === root)
  const visible: TreeMember[] = []
  if (!archived) for (const c of members) {
    if (c.pendingAskCount && c.pendingAskSince !== undefined) waitingSince = Math.min(waitingSince ?? Infinity, c.pendingAskSince)
    if (isVisibleConversationRun(c) && c.runStartedAt !== undefined) runningSince = Math.min(runningSince ?? Infinity, c.runStartedAt)
    const busy = compacting(c)
    hasCompacting ||= busy
    if (busy || pluginBackground?.(c)) background.add(c.id)
    if ((statusRank[c.status] - statusRank[representative.status] || c.updatedAt - representative.updatedAt || c.id - representative.id) > 0) representative = c
    if (asks?.has(c.id) && (!pending || (Number(c.pinned) - Number(pending.pinned) || c.updatedAt - pending.updatedAt || c.id - pending.id) > 0)) pending = c
    if (score(c) >= 2 && !c.pendingAskCount && (!active || (score(c) - score(active) || c.id - active.id) > 0)) active = c
    if (c.status !== 'working' || isVisibleConversationRun(c) || c.pendingAskCount || background.has(c.id)) visible.push(c)
  }
  const facts = summarizeConversationActivity(root, visible, id => background.has(id))
  const native: ConversationTreeBucket = archived ? 'archived' : facts.hasError || facts.hasWaiting ? 'needs_attention' : facts.hasMachineActive ? 'running'
    : resting
  const attention = archived ? undefined : projectConversationAttention({ root, bucket: native, ...facts }, tracking?.attention, tracking?.failures, facts.hasWaiting ? undefined : pending?.id)
  const bucket = attention?.bucket ?? native
  const activity: Activity | undefined = bucket === 'running' || bucket === 'needs_attention' ? {
    ...facts, ...attention, activeSourceId: active?.id, waitingSince,
    runningSince: (isVisibleConversationRun(root) ? root.runStartedAt : undefined) ?? runningSince,
    compacting: hasCompacting, backgroundActive: background.size ? true : undefined,
  } : undefined
  if (activity && bucket === 'needs_attention' && !query.needle && !query.rootsOnly) {
    const ids = members.filter(c => c !== root && (waiting(c) || c.status === 'error' || asks?.has(c.id))).map(c => c.id)
    if (ids.length) activity.attentionIds = ids
  }
  const detail = branch || activity || root.status !== idleStatus(root)
    ? { status: root.status, representativeId: representative.id, descendants, activity } : undefined
  return { root, members, representative, background, detail, bucket, position: rootPosition(root, bucket), tracking: follow }
}

function rootPosition(root: RootMeta, bucket: ConversationTreeBucket): Position {
  return [CONVERSATION_TREE_BUCKETS.indexOf(bucket), Number(bucket !== 'archived' && !root.pinned), -root.createdAt, -root.id]
}

function dateGrouping(timeZone: string, now: number) {
  let formatter: Intl.DateTimeFormat
  try { formatter = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' }) }
  catch (err) {
    if (!(err instanceof RangeError)) throw err
    throw new HelmxError('validation_error', 'Invalid overview timeZone', 400)
  }
  function day(time: number) {
    const [month, date, year] = formatter.format(time).split('/').map(Number)
    return Date.UTC(year!, month! - 1, date!)
  }
  const today = day(now)
  return {
    today,
    classify: (time: number) => {
      const date = time > 0 ? day(time) : 0
      return date >= today ? 'today' : date === today - 86_400_000 ? 'yesterday' : 'earlier'
    },
  }
}

function selectionRoot(c: RootMeta, status: TreeMember['status'], redact: Redact) {
  return { id: c.id, ownedBy: c.ownedBy ?? 'human', status, pinned: c.pinned, unread: c.unread, tags: c.tags.map(redact), stateChangeSeq: c.stateChangeSeq }
}

function cardConversation(c: ConversationSummary, redact: Redact): ConversationTreeCardConversation {
  return {
    ...selectionRoot(c, c.status, redact), title: redact(c.title), profileId: redact(c.profileId), nodeId: redact(c.nodeId || 'local'), cwd: redact(c.cwd),
    model: redact(c.model), thinkingLevel: redact(c.thinkingLevel), parentConversationId: c.parentConversationId,
    hasGroupMembership: c.hasGroupMembership, quiet: c.quiet, pendingAskCount: c.pendingAskCount, pendingAskSince: c.pendingAskSince,
    completionSeq: c.completionSeq, failureTaskId: c.failureTaskId, lastEntryId: c.lastEntryId,
    runStartedAt: c.runStartedAt, runDurationMs: c.runDurationMs, createdAt: c.createdAt, updatedAt: c.updatedAt,
    doing: isVisibleConversationRun(c) && c.doing !== undefined ? redact(c.doing) : undefined,
    lastError: c.status === 'error' && c.lastError !== undefined ? redact(c.lastError) : undefined,
    archived: isConversationArchived(c), compacting: compacting(c),
  }
}

type Hit = ReturnType<ConversationTreeRows['at']>
function required<T>(value: T | undefined): T {
  if (!value) throw new HelmxError('conversation_query_catalog_changed', 'A conversation disappeared while reading the page', 409)
  return value
}

function rowFields({ rootId, rowId, bucket }: Hit, detail: Detail | undefined, query: Query, root?: RootMeta) {
  const descendants = detail?.descendants ?? []
  return { rowId, bucket, descendantCount: descendants.length,
    subtreeRevision: !query.rootsOnly && root && root.parentConversationId === undefined && rootId === rowId
      ? conversationSubtreeRevision(rootId, descendants) : undefined }
}

function projectSelection(hit: Hit, index: ConversationTreeIndex, query: Query, redact: Redact) {
  const detail = index.details.get(hit.rootId)
  const root = hit.rowId === hit.rootId ? required(index.meta(hit.rootId)) : undefined
  const fields = rowFields(hit, detail, query, root)
  return root && root.parentConversationId === undefined ? { ...fields, root: selectionRoot(root, detail?.status ?? idleStatus(root), redact) } : fields
}

function projectRow(hit: Hit, index: ConversationTreeIndex, read: ReadConversation, query: Query, redact: Redact): ConversationTreeRow {
  const { rootId, rowId, bucket, tracking, childBackgroundActive } = hit
  const detail = index.details.get(rootId), activity = detail?.activity
  const { hasError = false, hasWaiting = false, targetConversationId = rootId, activeSourceId } = activity ?? {}
  const requireRow = (id: number) => required(read(id))
  const root = requireRow(rootId)
  const child = rowId === rootId ? undefined : requireRow(rowId)
  const targetId = query.needle || (query.profileId && (hasError || hasWaiting)) ? rowId : targetConversationId
  const rootHit = !!query.needle && !child && !query.rootsOnly
  const target = targetId === rootId ? root : targetId === child?.id ? child : requireRow(targetId)
  const ancestorPath: ConversationTreeRow['ancestorPath'] = []
  let parentId = target.id === root.id ? undefined : target.parentConversationId
  while (parentId !== undefined && ancestorPath.length < CONVERSATION_TREE_MAX_ANCESTORS) {
    const parent = read(parentId)
    if (!parent) break
    ancestorPath.push({ id: parent.id, title: redact(parent.title) })
    parentId = parent.id === root.id ? undefined : parent.parentConversationId
  }
  const representativeId = rootHit ? rootId : detail?.representativeId ?? rootId
  const card = cardConversation(root, redact)
  return {
    ...rowFields(hit, detail, query, root), root: card, childMatch: child && cardConversation(child, redact),
    profileLabel: index.profileNames.get(root.profileId) ?? redact(root.profileId),
    ancestorPath: ancestorPath.reverse(), ancestorPathTruncated: parentId !== undefined,
    targetConversationId: target.id, targetStateChangeSeq: target.stateChangeSeq,
    representative: representativeId === rootId ? card : cardConversation(requireRow(representativeId), redact),
    activeSourceId, activeSource: activeSourceId !== undefined && activeSourceId !== rootId && activeSourceId !== representativeId
      ? cardConversation(requireRow(activeSourceId), redact) : undefined,
    waitingConversationId: hasWaiting && !rootHit ? targetConversationId : undefined,
    runningSince: activity?.runningSince, waitingSince: rootHit ? root.pendingAskSince : activity?.waitingSince,
    compacting: activity?.compacting ?? false, backgroundActive: activity?.backgroundActive, childBackgroundActive,
    tracking, trackedAttention: rootHit ? undefined : activity?.trackedAttention,
    trackedFailure: rootHit ? undefined : activity?.trackedFailure, attentionIds: activity?.attentionIds,
    hasError: rootHit ? bucket !== 'archived' && root.status === 'error' : hasError,
    hasWaiting: rootHit ? bucket !== 'archived' && waiting(root) : hasWaiting,
    activeDescendantCount: activity?.activeDescendantCount ?? 0,
  }
}

export function prepareConversationTreeQuery(input: ConversationTreeQuery, bootId: string, now: number) {
  const { bucket = 'all', source = 'human', groupBy = 'status', scope, profileId, nodeId, project,
    timeZone = 'UTC', locale = 'en' } = input
  const recentQuiet = input.recentQuiet ? input.limit ?? 8 : undefined
  const rootsOnly = input.rootsOnly === true || recentQuiet !== undefined
  const includeDirectoryMatches = !recentQuiet && input.includeDirectoryMatches !== false
  const viewed = new Set(input.viewedConversationIds)
  const needle = input.q?.trim().toLowerCase() ?? ''
  const date = groupBy === 'date' || input.timeZone !== undefined ? dateGrouping(timeZone, now) : undefined
  const filters = hash('sha256', JSON.stringify([
    needle, bucket, source, groupBy, scope, profileId, nodeId, project, locale, rootsOnly, includeDirectoryMatches, recentQuiet,
    groupBy === 'date' ? timeZone : null, [...viewed].sort((a, b) => a - b),
  ]), 'base64url')
  const digest = hash('sha256', JSON.stringify([bootId, filters, groupBy === 'date' && date!.today]), 'base64url')
  const options = recentQuiet === undefined && input.includeOptions !== false && input.groupKey === undefined
  return { bucket, source, groupBy, scope, profileId, nodeId, project, viewed, needle, date, filters, digest, options, rootsOnly, includeDirectoryMatches, recentQuiet }
}

interface QuerySnapshot {
  conversations: ConversationTreeSource
  profiles: readonly Profile[]
  activePlugins: ReadonlySet<string>
  directories: ReturnType<typeof conversationTreeDirectories>
  trackingDocs?: Iterable<unknown>
  trackingHistory?: Pick<ReturnType<typeof conversationTreeTracking>, 'isResolved' | 'complete'>
  pendingAskConversationIds?: ReadonlySet<number>
  pluginBackground?: (conversation: BackgroundBadgeCandidate) => boolean
  redact: Redact
}

type Tree = ReturnType<typeof treeFacts> & { profile: string; label: string; node: string; project: string }

function treeSearch(query: Query, snapshot: QuerySnapshot) {
  const { needle, rootsOnly } = query, { conversations, redact } = snapshot
  const exact = /^#\d+$/.test(needle)
  const id = exact ? Number(needle.slice(1)) : /^\d+$/.test(needle) ? Number(needle) : undefined
  const directories = query.includeDirectoryMatches ? [...snapshot.directories.directories.values()] : []
  const includes = (value?: string) => value?.toLowerCase().includes(needle) === true
  const matches = (c: TreeMember) => c.id === id || !exact && (includes(redact(c.title)) ||
    isVisibleConversationRun(c) && c.doing !== undefined && includes(redact(c.doing)) ||
    c.status === 'error' && c.lastError !== undefined && includes(redact(c.lastError)))
  // Project labels and filter options require the whole scope even for an exact root hit.
  const direct = rootsOnly && exact && !query.options && query.groupBy !== 'project'
  const target = direct ? conversations.meta(id!) : undefined
  return {
    ordered: direct ? (target ? [target] : []) : conversations.ordered,
    hits({ root, members, label, node, project, background }: Tree) {
      if (!needle) return [root]
      const rootHit = matches(root) || !exact && ([label, node, project].some(includes) || directories.some(directory => {
        const group = directory.byConversation.get(root.id)
        return group && !group.archived && [group.label, group.nodeId, group.cwd].some(includes)
      }))
      const hits = rootsOnly ? [] : members.filter(c => c !== root && matches(c))
      const rank = (c: TreeMember) => attentionRank(c, background.has(c.id))
      hits.sort((a, b) => rank(b) - rank(a) || b.createdAt - a.createdAt || b.id - a.id)
      return rootHit ? [root, ...hits] : hits
    },
  }
}

function treeGrouping(query: Query, { directories: { directories, unavailableDirectories }, redact }: QuerySnapshot) {
  const { groupBy, scope, source, needle, date } = query
  const linked = directories.get(groupBy)
  if (groupBy.startsWith('groups:') && !linked) {
    if (unavailableDirectories.has(groupBy)) throw new HelmxError('conversation_directory_unavailable', 'The grouping directory is unavailable', 409)
    throw new HelmxError('validation_error', 'Unknown conversation grouping directory', 400)
  }
  const flat = groupBy === 'status' && query.bucket !== 'all' || groupBy === 'profile' && query.profileId ||
    groupBy === 'node' && query.nodeId || groupBy === 'project' && query.project || linked && scope?.startsWith(`${linked.key}/`)
  return ({ root, representative, bucket, profile, label, node, project, tracking }: Tree, child: boolean): Omit<Group, 'count'> => {
    if (query.recentQuiet) return { key: 'bucket:quiet', kind: 'bucket' }
    if (source === 'all' && root.ownedBy === 'helmx') return { key: 'partition:automated', kind: 'source' }
    if (flat) return { key: 'flat', kind: 'flat' }
    if (linked) {
      const link = linked.byConversation.get(root.id)
      return { key: `${linked.key}/${link ? redact(link.id) : ''}`, kind: 'linked', label: link?.label }
    }
    if (groupBy === 'profile') return { key: `profile:${profile}`, kind: 'profile', label }
    if (groupBy === 'node') return { key: `node:${node}`, kind: 'node' }
    if (groupBy === 'project') return { key: project ? `project:${project}` : 'project', kind: 'project' }
    if (groupBy === 'date') {
      const time = needle && !child ? root.updatedAt : Math.max(root.updatedAt, representative.updatedAt)
      return { key: `date:${date!.classify(time)}`, kind: 'date' }
    }
    const status = bucket === 'quiet' && tracking ? tracking === 'open' ? 'following' : 'resolved' : bucket
    return { key: `bucket:${status}`, kind: 'bucket' }
  }
}

function filterOptions(query: Query, directories: ReadonlyMap<string, Directory>) {
  const sources = { human: 0, automated: 0, archived: 0 }
  let automatedNeedsAttention = 0
  const labels = new Map<string, string>()
  const profiles = new Map<string, Position>(), nodes = new Map<string, Position>(), projects = new Map<string, Position>()
  const record = (options: Map<string, Position>, key: string, position: Position) => {
    const previous = options.get(key)
    if (!previous || comparePosition(position, previous) < 0) options.set(key, position)
  }
  const ordered = (options: Map<string, Position>) => [...options.keys()].sort((a, b) => comparePosition(options.get(a)!, options.get(b)!))
  return {
    add({ profile, label, node, project, position, root, bucket }: Tree) {
      if (query.options || query.groupBy === 'project') record(projects, project, position)
      if (!query.options) return
      labels.set(profile, label)
      record(profiles, profile, position)
      record(nodes, node, position)
      const automated = root.ownedBy === 'helmx'
      sources[bucket === 'archived' ? 'archived' : automated ? 'automated' : 'human']++
      if (automated && bucket === 'needs_attention') automatedNeedsAttention++
    },
    finish(groups: Group[]): Options {
      const paths = projectPathLabels(ordered(projects))
      for (const group of groups) if (group.kind === 'project') group.label = paths.get(group.key.slice('project:'.length))
      const duplicates = new Map<string, number>()
      for (const label of labels.values()) duplicates.set(label, (duplicates.get(label) ?? 0) + 1)
      return {
        profiles: ordered(profiles).map(id => {
          const label = labels.get(id)!
          return { id, label: duplicates.get(label)! > 1 ? `${label} · @${id}` : label }
        }),
        nodes: ordered(nodes), projects: Array.from(paths, ([id, label]) => ({ id, label })), hasUnspecifiedProject: projects.has(''), sources, automatedNeedsAttention,
        directories: !query.options ? [] : Array.from(directories.values(), ({ key, label, groups }) => ({
          key, label, groups: Array.from(groups, ([id, { label, archived }]) => ({ id, label, archived })),
        })),
      }
    },
  }
}

function rowIndex(query: Query, snapshot: QuerySnapshot) {
  const groupOf = treeGrouping(query, snapshot)
  const sections = new Map<string, ConversationTreeRows>(), details = new Map<number, Detail>()
  let estimatedRowBytes = 0
  function append(tree: Tree, hits: TreeMember[]) {
    const { root, bucket, detail, members, background, position } = tree
    if (!tree.tracking && bucket !== 'archived' && root.parentConversationId === undefined && snapshot.trackingHistory?.isResolved(root.id)) tree.tracking = 'resolved'
    let projection = `\n${root.id},${root.stateChangeSeq},${tree.tracking ?? ''},${JSON.stringify(tree.label)}`
    if (detail) {
      details.set(root.id, detail)
      estimatedRowBytes += (detail.activity ? 384 : 144) + 8 * ((detail.descendants?.length ?? 0) + (detail.activity?.attentionIds?.length ?? 0))
      // Ancestor and representative changes invalidate cards without disturbing pagination.
      projection += JSON.stringify([detail.status, detail.representativeId, detail.activity])
      for (const c of members) if (c !== root) projection = extendRevision(projection, `:${c.id},${c.parentConversationId},${c.stateChangeSeq}`)
    }
    // Date grouping can place a root and its matching descendants in different groups.
    let childGroup: Omit<Group, 'count'> | undefined
    for (const hit of hits) {
      const child = hit !== root, busy = child && background.has(hit.id)
      const at: Position = child ? [...position, 2 - attentionRank(hit, busy), -hit.createdAt, -hit.id] : [...position, 0, 0, 0]
      const group = child ? childGroup ??= groupOf(tree, true) : groupOf(tree, false)
      let rows = sections.get(group.key)
      if (!rows) {
        rows = new ConversationTreeRows(group, at, query.needle && !query.rootsOnly ? 4 : 2)
        sections.set(group.key, rows)
      }
      rows.append(at, root.id, tree.tracking, projection, child ? hit.id : undefined, busy)
    }
  }
  function finish() {
    const order = query.groupBy === 'date' ? ['date:today', 'date:yesterday', 'date:earlier'] : query.groupBy === 'status'
      ? ['bucket:needs_attention', 'bucket:unread_done', 'bucket:running', 'bucket:following', 'bucket:quiet', 'bucket:resolved', 'bucket:archived'] : []
    const sorted = [...sections.values()].sort((a, b) => Number(a.group.kind === 'source') - Number(b.group.kind === 'source') ||
      order.indexOf(a.group.key) - order.indexOf(b.group.key) || comparePosition(a.first, b.first))
    const revision = createHash('sha256').update(query.digest)
    for (const rows of sorted) {
      const { order, bytes } = rows.finish()
      revision.update(`\n${JSON.stringify(rows.group.key)}:${order}`)
      estimatedRowBytes += bytes
    }
    return { groups: sorted.map(rows => rows.group), sections, details, estimatedRowBytes, rowsRevision: revision.digest('base64url') }
  }
  return { append, finish }
}

export function indexConversationTreeQuery(query: Query, snapshot: QuerySnapshot): ConversationTreeIndex {
  const { conversations, profiles, activePlugins, redact } = snapshot
  const { directories, unavailableDirectories } = snapshot.directories
  const { acceptsRoot, trackingScope } = resolveScope(query.scope, snapshot.directories)
  const rows = rowIndex(query, snapshot), options = filterOptions(query, directories)
  const tracking = snapshot.trackingDocs && projectConversationTracking({
    docs: snapshot.trackingDocs, directories: [...directories.values()], scope: trackingScope,
    byId: { has: id => !!conversations.meta(id), get: id => {
      const c = conversations.meta(id)
      return c && { id, tags: [...c.tags], parentConversationId: c.parentConversationId, hasGroupMembership: conversations.hasGroupMembership(id) }
    } },
  })
  const counts = { all: 0, needs_attention: 0, running: 0, unread_done: 0, quiet: 0, archived: 0 }
  const profileNames = new Map(profiles.map(p => [p.id, redact(p.name || p.id)]))
  const hidden = new Set(profiles.filter(p => !isProfileOwnerActive(p.managedByPlugin, activePlugins)).map(p => p.id))
  const branches = branchesOf(conversations), search = treeSearch(query, snapshot)
  const recent: Tree[] = []
  const needProject = query.options || query.groupBy === 'project' || query.project || query.needle && !/^#\d+$/.test(query.needle)
  let previousCwd: string | undefined, project = ''
  for (const root of search.ordered) {
    const branch = branches.get(root.id), archived = root.tags.includes(ARCHIVED_TAG), automated = root.ownedBy === 'helmx'
    if (root.parentConversationId !== undefined && (!branch || query.rootsOnly || archived) || archived && automated) continue
    if (hidden.has(root.profileId) || !acceptsRoot(root.id) || query.scope === 'independent' && conversations.hasGroupMembership(root.id)) continue
    if (needProject && previousCwd !== root.cwd) {
      previousCwd = root.cwd
      project = normalizeProjectPathKey(redact(root.cwd))
    }
    const profile = redact(root.profileId), node = redact(root.nodeId || 'local')
    const tree = { ...treeFacts(root, branch, query, snapshot, tracking), profile, label: profileNames.get(root.profileId) ?? profile, node, project }
    options.add(tree)
    if (query.profileId && query.profileId !== profile || query.nodeId && query.nodeId !== node || query.project && query.project !== project) continue
    if (!archived && query.source !== 'all' && (query.source === 'automated') !== automated) continue
    const hits = search.hits(tree)
    if (!hits.length) continue
    counts[tree.bucket] += hits.length
    if (!archived) counts.all += hits.length
    if (query.bucket === 'all' ? archived : query.bucket !== tree.bucket) continue
    if (!query.recentQuiet) rows.append(tree, hits)
    else if (tree.bucket === 'quiet' && !root.pinned && tree.tracking !== 'open') {
      tree.position = [tree.position[0], 0, -root.updatedAt, -root.createdAt, -root.id]
      if (recent.length === query.recentQuiet && comparePosition(tree.position, recent.at(-1)!.position) >= 0) continue
      recent.push(tree)
      recent.sort((a, b) => comparePosition(a.position, b.position))
      if (recent.length > query.recentQuiet) recent.pop()
    }
  }
  for (const tree of recent) rows.append(tree, [tree.root])
  const { groups, ...index } = rows.finish()
  const complete = tracking?.complete && snapshot.trackingHistory?.complete !== false && !unavailableDirectories.size
  return { ...index, profileNames, meta: conversations.meta, hasOptions: query.options, catalogs: new Map(), metadata: {
    counts, groups, options: options.finish(groups),
    coverage: { activity: 'native', tracking: complete ? 'public' : 'unavailable', unavailableDirectories: [...unavailableDirectories] },
  } }
}

const MAX_METADATA_PAGE_ITEMS = 256
const MAX_METADATA_PAGE_BYTES = 256 * 1024

function metadataPage(index: ConversationTreeIndex, input: ConversationTreeQuery, digest: string): MetadataPage & { metadataRevision: string } {
  const withOptions = input.includeOptions !== false
  let catalog = index.catalogs.get(withOptions)
  if (!catalog) {
    const { coverage, options } = index.metadata
    const hash = createHash('sha256').update(JSON.stringify([digest, withOptions, coverage.tracking,
      withOptions ? [options.hasUnspecifiedProject, options.sources, options.automatedNeedsAttention] : null]))
    const pages = new Map<number, MetadataPage>()
    const newPage = (): MetadataPage => ({
      groups: [], coverage: { ...coverage, unavailableDirectories: [] },
      options: withOptions ? { ...options, profiles: [], nodes: [], projects: [], directories: [] } : undefined,
    })
    let page = newPage()
    let offset = 0, start = 0, bytes = 0
    function append(kind: string, value: unknown, write: (target: MetadataPage) => void) {
      const line = JSON.stringify([kind, value]) + '\n'
      const size = Buffer.byteLength(line)
      if (offset > start && (offset - start >= MAX_METADATA_PAGE_ITEMS || bytes + size > MAX_METADATA_PAGE_BYTES)) {
        page.nextMetadataOffset = offset
        pages.set(start, page)
        page = newPage()
        start = offset
        bytes = 0
      }
      hash.update(line)
      write(page)
      offset++
      bytes += size
    }
    for (const group of index.metadata.groups) append('group', group, target => target.groups.push(group))
    for (const key of coverage.unavailableDirectories) append('unavailable', key, target => target.coverage.unavailableDirectories.push(key))
    if (withOptions) {
      for (const option of options.profiles) append('profile', option, target => target.options!.profiles.push(option))
      for (const node of options.nodes) append('node', node, target => target.options!.nodes.push(node))
      for (const option of options.projects) append('project', option, target => target.options!.projects.push(option))
      for (const { key, label, groups } of options.directories) {
        if (!groups.length) append('directory', [key, label], target => target.options!.directories.push({ key, label, groups: [] }))
        for (const group of groups) append('directoryGroup', [key, label, group], target => {
          const directories = target.options!.directories
          const last = directories.at(-1)
          if (last?.key === key) last.groups.push(group)
          else directories.push({ key, label, groups: [group] })
        })
      }
    }
    pages.set(start, page)
    catalog = { revision: hash.digest('base64url'), pages }
    index.catalogs.set(withOptions, catalog)
  }
  if (input.metadataOffset !== undefined && input.metadataRevision !== catalog.revision) {
    throw new HelmxError('conversation_query_metadata_changed', 'The conversation group catalog changed while reading metadata', 409)
  }
  const page = catalog.pages.get(input.metadataOffset ?? 0)
  if (!page) throw new HelmxError('validation_error', 'Invalid conversation query metadata offset', 400)
  return { ...page, metadataRevision: catalog.revision }
}

export function readConversationTreeQuery(
  input: ConversationTreeQuery, prepared: Query, index: ConversationTreeIndex,
  { bootId, seq, read, redact }: { bootId: string; seq: number; read: ReadConversation; redact: Redact },
): ConversationTreeQueryResult {
  const { anchorRowId, after, before, selectionOnly } = input
  const { sections, metadata, rowsRevision } = index
  const checkRevision = (revision?: string) => {
    if (revision !== undefined && revision !== rowsRevision) {
      throw new HelmxError('conversation_query_rows_changed', 'The conversation rows changed while reading the view', 409)
    }
  }
  checkRevision(input.rowsRevision)
  const result = { counts: metadata.counts, bootId, seq, rowsRevision, page: null }
  const groupKey = prepared.recentQuiet ? 'bucket:quiet' : input.groupKey && redact(input.groupKey)
  const key = groupKey ?? (anchorRowId === undefined ? metadata.groups[0]?.key
    : [...sections.values()].find(rows => rows.findRow(anchorRowId) >= 0)?.group.key)
  const rows = key === undefined ? undefined : sections.get(key)
  const extra = groupKey === undefined ? metadataPage(index, input, prepared.digest) : {
    groups: rows ? [rows.group] : [], coverage: { ...metadata.coverage, unavailableDirectories: [] },
  }
  // Every boundary is valid only for this entire ordered view, including all other groups.
  const boundary = (offset: number, revision = rowsRevision) => {
    const scope = hash('sha256', JSON.stringify([prepared.filters, key, revision, offset]), 'base64url')
    return Buffer.from(`${scope}.${revision}.${offset}`).toString('base64url')
  }
  const token = after ?? before
  const count = rows?.group.count ?? 0
  const limit = prepared.recentQuiet ?? input.limit ?? CONVERSATION_TREE_DEFAULT_LIMIT
  let start = 0, end = count
  if (token) {
    const [, revision, value] = Buffer.from(token, 'base64url').toString().split('.')
    const offset = Number(value)
    if (revision?.length !== 43 || !Number.isSafeInteger(offset) || offset < 1 || token !== boundary(offset, revision)) {
      throw new HelmxError('validation_error', 'Cursor is invalid or does not match the conversation query and group', 400)
    }
    checkRevision(revision)
    if (offset >= count) throw new HelmxError('validation_error', 'Cursor is outside the conversation group', 400)
    if (before) {
      end = offset
      start = Math.max(0, end - limit)
    } else start = offset
  } else if (anchorRowId !== undefined) {
    const anchor = rows?.findRow(anchorRowId) ?? -1
    if (anchor < 0) throw new HelmxError('not_found', 'Anchor row does not match the conversation query and group', 404)
    start = Math.max(0, Math.min(anchor - Math.floor(limit / 2), count - limit))
  }
  if (input.groupsOnly || !rows) return { ...extra, ...result }
  end = Math.min(end, start + limit)
  const hits = Array.from({ length: end - start }, (_, i) => rows.at(start + i))
  return { ...extra, ...result, page: {
    groupKey: rows.group.key, startIndex: start,
    rows: selectionOnly ? [] : hits.map(hit => projectRow(hit, index, read, prepared, redact)),
    selection: selectionOnly ? hits.map(hit => projectSelection(hit, index, prepared, redact)) : undefined,
    previousCursor: start ? boundary(start) : undefined, nextCursor: end < count ? boundary(end) : undefined,
  } }
}

const MAX_QUERY_VIEWS = 3
const MAX_QUERY_INDEX_BYTES = 32 * 1024 * 1024
const MAX_QUERY_METADATA_BYTES = 16 * 1024 * 1024

/** A view keeps ordered IDs and counts. Summaries are projected only for the requested page. */
export class ConversationTreeQueryCache {
  private readonly views = new Map<string, { index: ConversationTreeIndex; bytes: number }>()
  private revision?: string

  get({ digest: key, options }: Query, revision: string): ConversationTreeIndex | undefined {
    if (this.revision !== revision) {
      this.views.clear()
      this.revision = revision
    }
    const hit = this.views.get(key)
    if (!hit || options && !hit.index.hasOptions) return
    this.views.delete(key)
    this.views.set(key, hit)
    return hit.index
  }

  set(key: string, index: ConversationTreeIndex): void {
    if (index.estimatedRowBytes > MAX_QUERY_INDEX_BYTES) return
    const bytes = Buffer.byteLength(JSON.stringify(index.metadata)) + Buffer.byteLength(JSON.stringify([...index.profileNames]))
    if (bytes > MAX_QUERY_METADATA_BYTES) return
    this.views.delete(key)
    this.views.set(key, { index, bytes })
    // At most four entries, including the new view. Keep the newest prefix that fits both budgets.
    let rows = 0, metadata = 0, count = 0
    for (const [id, view] of [...this.views].reverse()) {
      rows += view.index.estimatedRowBytes
      metadata += view.bytes
      if (++count > MAX_QUERY_VIEWS || rows > MAX_QUERY_INDEX_BYTES || metadata > MAX_QUERY_METADATA_BYTES) this.views.delete(id)
    }
  }
}
