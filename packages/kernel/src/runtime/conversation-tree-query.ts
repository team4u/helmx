import { createHash, hash } from 'node:crypto'
import {
  ARCHIVED_TAG, CONVERSATION_TREE_BUCKETS, CONVERSATION_TREE_DEFAULT_LIMIT, CONVERSATION_TREE_MAX_ANCESTORS,
  collectBackgroundBadgeDocs, collectBackgroundBadgePanels, createPluginBackgroundActivityProjection,
  normalizeProjectPathKey, projectPathLabels, HelmxError, isConversationArchived, isProfileOwnerActive, OVERVIEW_CARD_META_SLOT,
  isPlainObject, isRecord, isVisibleConversationRun, parseCanonicalId, parseNavigationTarget, parsePluginUiContribution, readConversationTrackingHistory,
  projectConversationAttention, projectConversationTracking, resolveConversationTreeRootId, resolveLocalizedText, summarizeConversationActivity,
  type BackgroundBadgeCandidate, type ConversationTrackingScope, type ConversationTracking, type ConversationSummary, type ConversationTreeBucket, type ConversationTreeCardConversation, type ConversationTreeQuery,
  type ConversationTreeQueryResult, type ConversationTreeRow, type Profile,
} from '@helmx/protocol'
import type { PluginHost } from '../plugins/plugin-host.js'
import { conversationSubtreeRevision } from './conversation-subtree.js'
import { comparePosition, ConversationTreeRows, type Position } from './conversation-tree-rows.js'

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

function treeMember(source: ConversationTreeSource, meta: RootMeta): TreeMember {
  if (source.hasActivity(meta)) return source.read(meta.id)
  return { ...meta, status: meta.unread ? 'done' : 'idle', pendingAskCount: 0 }
}

const compacting = (c: TreeMember) => c.contextUsage?.compacting === true
const waiting = (c: TreeMember) => c.status === 'blocked' || c.pendingAskCount > 0
const statusRank = { error: 4, blocked: 3, working: 2, done: 1, idle: 0 } as const
const attentionRank = (c: TreeMember, background: boolean) => Number(isVisibleConversationRun(c) || background || waiting(c) || c.status === 'error')

function treeActivity(root: TreeMember, members: readonly TreeMember[], viewed: ReadonlySet<number>, archived: boolean,
  pluginBackground?: (c: BackgroundBadgeCandidate) => boolean) {
  if (archived) return {
    bucket: 'archived' as const, representative: root, targetConversationId: root.id, activeSourceId: undefined,
    hasError: false, hasWaiting: false, compacting: false, activeDescendantCount: 0, backgroundActive: false, backgroundIds: undefined,
    waitingSince: undefined, runningSince: undefined,
  }
  const backgroundIds = new Set<number>()
  let hasCompacting = false
  let waitingSince: number | undefined, descendantRunningSince: number | undefined
  for (const c of members) {
    if (c.pendingAskCount > 0 && c.pendingAskSince !== undefined) {
      waitingSince = Math.min(waitingSince ?? c.pendingAskSince, c.pendingAskSince)
    }
    if (c.id !== root.id && isVisibleConversationRun(c) && c.runStartedAt !== undefined) {
      descendantRunningSince = Math.min(descendantRunningSince ?? c.runStartedAt, c.runStartedAt)
    }
    const isCompacting = compacting(c)
    hasCompacting ||= isCompacting
    if (isCompacting || pluginBackground?.(c)) backgroundIds.add(c.id)
  }
  const visible = members.filter(c => c.status !== 'working' || isVisibleConversationRun(c) || c.pendingAskCount || backgroundIds.has(c.id))
  const facts = summarizeConversationActivity(root, visible, id => backgroundIds.has(id))
  function score(c: TreeMember) {
    return (isVisibleConversationRun(c) ? 4 : backgroundIds.has(c.id) ? 2 : 0) + Number(c.id === root.id)
  }
  let representative = root, active: TreeMember | undefined
  for (const c of members) {
    if ((statusRank[c.status] - statusRank[representative.status] || c.updatedAt - representative.updatedAt || c.id - representative.id) > 0) representative = c
    if ((!isVisibleConversationRun(c) && !backgroundIds.has(c.id)) || c.pendingAskCount) continue
    if (!active || (score(c) - score(active) || c.id - active.id) > 0) active = c
  }
  const bucket: ConversationTreeBucket = facts.hasError || facts.hasWaiting ? 'needs_attention' : facts.hasMachineActive ? 'running'
    : root.ownedBy !== 'helmx' && root.status === 'done' && root.unread && !viewed.has(root.id) ? 'unread_done' : 'quiet'
  const runningSince = (isVisibleConversationRun(root) ? root.runStartedAt : undefined) ?? descendantRunningSince
  return { ...facts, bucket, representative, activeSourceId: active?.id, waitingSince, runningSince,
    compacting: hasCompacting, backgroundActive: backgroundIds.size > 0, backgroundIds }
}

type Tree = Omit<ReturnType<typeof treeActivity>, 'representative'> & {
  root: RootMeta; representative: RootMeta; descendantCount: number; profileLabel: string
  tracking?: ConversationTracking; trackedAttention?: true; trackedFailure?: true
  attentionIds?: number[]
  subtreeRevision?: string
}
type Candidate = Omit<Tree, 'root' | 'representative' | 'bucket' | 'backgroundIds'> & {
  childBackgroundActive?: true
  bucket: ConversationTreeBucket
  rootId: number
  representativeId: number
  rowId: number
  position: Position
}
type Section = { group: Group; rows: ConversationTreeRows<Candidate> }
interface ConversationTreeIndex {
  sections: ReadonlyMap<string, Section>
  profileNames: ReadonlyMap<string, string>
  coldBranches: ReadonlyMap<number, { representativeId: number; descendants: number[] }>
  estimatedRowBytes: number
  hasOptions: boolean
  rowsRevision: string
  metadata: Pick<ConversationTreeQueryResult, 'groups' | 'coverage' | 'counts'> & { options: Options }
  catalogs: Map<boolean, MetadataCatalog>
}
type ReadConversation = (id: number) => ConversationSummary | undefined

function rootPosition(bucket: ConversationTreeBucket, root: RootMeta): Position {
  return [CONVERSATION_TREE_BUCKETS.indexOf(bucket), Number(bucket !== 'archived' && !root.pinned), -root.createdAt, -root.id, 0, 0, 0]
}

function candidateOf(tree: Tree): Candidate {
  const { root, bucket, representative, backgroundIds: _, ...facts } = tree
  return { ...facts, bucket, rootId: root.id, representativeId: representative.id, rowId: root.id, position: rootPosition(bucket, root) }
}

// A project can have a single conversation. Avoid keeping native hash contexts alive per group.
function appendRevision(previous: string, part: string): string {
  const value = previous + part
  return value.length < 4096 ? value : hash('sha256', value, 'base64url')
}

function singleton(root: RootMeta, bucket: ConversationTreeBucket, profileLabel: string): Tree {
  return {
    root, representative: root, targetConversationId: root.id, profileLabel, bucket, descendantCount: 0,
    activeSourceId: undefined, activeDescendantCount: 0, compacting: false, backgroundActive: false,
    hasError: false, hasWaiting: false, backgroundIds: undefined, waitingSince: undefined, runningSince: undefined,
  }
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

function cardConversation(c: ConversationSummary, redact: Redact): ConversationTreeCardConversation {
  return {
    id: c.id, title: redact(c.title), profileId: redact(c.profileId), nodeId: redact(c.nodeId || 'local'), cwd: redact(c.cwd),
    tags: c.tags.map(redact), model: redact(c.model), thinkingLevel: redact(c.thinkingLevel),
    parentConversationId: c.parentConversationId, ownedBy: c.ownedBy ?? 'human', hasGroupMembership: c.hasGroupMembership, status: c.status, quiet: c.quiet,
    unread: c.unread, pinned: c.pinned, pendingAskCount: c.pendingAskCount, pendingAskSince: c.pendingAskSince,
    stateChangeSeq: c.stateChangeSeq, completionSeq: c.completionSeq, failureTaskId: c.failureTaskId, lastEntryId: c.lastEntryId,
    runStartedAt: c.runStartedAt, runDurationMs: c.runDurationMs, createdAt: c.createdAt, updatedAt: c.updatedAt,
    doing: isVisibleConversationRun(c) && c.doing !== undefined ? redact(c.doing) : undefined,
    lastError: c.status === 'error' && c.lastError !== undefined ? redact(c.lastError) : undefined,
    archived: isConversationArchived(c), compacting: compacting(c),
  }
}

function projectRow(candidate: Candidate, read: ReadConversation, query: ReturnType<typeof prepareConversationTreeQuery>, redact: Redact): ConversationTreeRow {
  const { rootId, rowId, bucket, profileLabel, hasError, hasWaiting, activeDescendantCount, descendantCount } = candidate
  const requireRow = (id: number) => {
    const summary = read(id)
    if (!summary) throw new HelmxError('conversation_query_catalog_changed', 'A conversation disappeared while reading the page', 409)
    return summary
  }
  const root = requireRow(rootId)
  const child = rowId === rootId ? undefined : requireRow(rowId)
  const targetId = query.needle || (query.profileId && (hasError || hasWaiting)) ? rowId : candidate.targetConversationId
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
  return {
    rowId, root: cardConversation(root, redact), childMatch: child && cardConversation(child, redact), bucket, profileLabel,
    ancestorPath: ancestorPath.reverse(), ancestorPathTruncated: parentId !== undefined,
    targetConversationId: target.id, targetStateChangeSeq: target.stateChangeSeq,
    representative: cardConversation(rootHit || candidate.representativeId === rootId ? root : requireRow(candidate.representativeId), redact),
    activeSourceId: candidate.activeSourceId,
    activeSource: candidate.activeSourceId !== undefined && candidate.activeSourceId !== rootId && (rootHit || candidate.activeSourceId !== candidate.representativeId)
      ? cardConversation(requireRow(candidate.activeSourceId), redact) : undefined,
    waitingConversationId: hasWaiting && !rootHit ? candidate.targetConversationId : undefined,
    runningSince: candidate.runningSince, waitingSince: rootHit ? root.pendingAskSince : candidate.waitingSince,
    compacting: candidate.compacting,
    backgroundActive: candidate.backgroundActive || undefined, childBackgroundActive: candidate.childBackgroundActive,
    tracking: candidate.tracking, trackedAttention: rootHit ? undefined : candidate.trackedAttention,
    trackedFailure: rootHit ? undefined : candidate.trackedFailure,
    attentionIds: query.needle || query.rootsOnly ? undefined : candidate.attentionIds,
    hasError: rootHit ? bucket !== 'archived' && root.status === 'error' : hasError,
    hasWaiting: rootHit ? bucket !== 'archived' && waiting(root) : hasWaiting,
    descendantCount, activeDescendantCount,
    subtreeRevision: rowId === rootId ? candidate.subtreeRevision : undefined,
  }
}

function cursorPosition(token: string, scope: string): Position {
  const [match, ...parts] = token.split('.')
  const values = parts.map(Number)
  if (match !== scope || parts.length !== 7 || parts.some((part, i) => !Number.isSafeInteger(values[i]) || String(values[i]) !== part)) {
    throw new HelmxError('validation_error', 'Cursor is invalid or does not match the conversation query and group', 400)
  }
  return values as unknown as Position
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
  const digest = createHash('sha256').update(JSON.stringify([
    bootId, needle, bucket, source, groupBy, scope, profileId, nodeId, project, locale, rootsOnly, includeDirectoryMatches, recentQuiet,
    groupBy === 'date' ? [timeZone, date!.today] : null, [...viewed].sort((a, b) => a - b),
  ])).digest('base64url')
  // A card-only query can skip catalog construction without changing cursor identity.
  const options = recentQuiet === undefined && input.includeOptions !== false && input.groupKey === undefined
  return { bucket, source, groupBy, scope, profileId, nodeId, project, viewed, needle, date, digest, options, rootsOnly, includeDirectoryMatches, recentQuiet }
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

export function indexConversationTreeQuery(query: ReturnType<typeof prepareConversationTreeQuery>, snapshot: QuerySnapshot): ConversationTreeIndex {
  const { conversations, profiles, activePlugins, redact } = snapshot
  const { directories, unavailableDirectories } = snapshot.directories
  const { bucket, source, groupBy, scope, profileId, nodeId, project, viewed, needle, date, rootsOnly, includeDirectoryMatches, recentQuiet } = query
  const numeric = /^#?\d+$/.test(needle)
  const searchId = numeric ? Number(needle.replace(/^#/, '')) : undefined
  const exactId = numeric && needle.startsWith('#')
  const includes = (value?: string) => value?.toLowerCase().includes(needle) === true
  const matches = (c: RootMeta, live?: TreeMember) => c.id === searchId || !exactId && (
    includes(redact(c.title)) || (live && isVisibleConversationRun(live) && live.doing !== undefined && includes(redact(live.doing))) ||
    (live?.status === 'error' && live.lastError !== undefined && includes(redact(live.lastError)))
  )
  const { acceptsRoot, trackingScope } = resolveScope(scope, snapshot.directories)
  const linked = directories.get(groupBy)
  if (groupBy.startsWith('groups:') && !linked) {
    if (unavailableDirectories.has(groupBy)) throw new HelmxError('conversation_directory_unavailable', 'The grouping directory is unavailable', 409)
    throw new HelmxError('validation_error', 'Unknown conversation grouping directory', 400)
  }
  const flat = (groupBy === 'status' && bucket !== 'all') || (groupBy === 'profile' && !!profileId) ||
    (groupBy === 'node' && !!nodeId) || (groupBy === 'project' && !!project) || (linked && scope?.startsWith(`${linked.key}/`))
  const sections = new Map<string, Section>()
  const revisions = new Map<string, { order: string; projection: string; lastRoot?: number }>()
  const profileNames = new Map<string, string>()
  const coldBranches = new Map<number, { representativeId: number; descendants: number[] }>()
  let estimatedRowBytes = 0
  function append(group: Omit<Group, 'count'>, position: Position, stateSeq: number, tracking?: ConversationTracking,
    detail?: Candidate, members?: readonly TreeMember[], childBackground?: boolean) {
    let section = sections.get(group.key)
    if (!section) {
      section = { group: { ...group, count: 0 }, rows: new ConversationTreeRows(needle && !rootsOnly ? 7 : 3) }
      sections.set(group.key, section)
      revisions.set(group.key, { order: '', projection: '' })
    }
    section.group.count++
    if (position[0] === CONVERSATION_TREE_BUCKETS.indexOf('unread_done') && !position[4]) {
      section.group.unreadRootCount = (section.group.unreadRootCount ?? 0) + 1
    }
    section.rows.append(position, tracking, detail, childBackground)
    const revision = revisions.get(group.key)!
    revision.order = appendRevision(revision.order, `\n${position.join(',')}`)
    if (childBackground) revision.projection = appendRevision(revision.projection, `+${-position[6]}`)
    const rootId = detail?.rootId ?? -position[3]
    if (revision.lastRoot === rootId) return
    revision.lastRoot = rootId
    let projection = appendRevision(revision.projection, `\n${rootId},${stateSeq},${tracking ?? ''}`)
    if (detail) projection = appendRevision(projection, JSON.stringify([
      detail.representativeId, detail.targetConversationId, detail.activeSourceId, detail.hasError, detail.hasWaiting,
      detail.backgroundActive, detail.trackedAttention, detail.trackedFailure, detail.descendantCount, detail.activeDescendantCount,
      detail.runningSince, detail.waitingSince, detail.compacting, detail.attentionIds, detail.subtreeRevision,
    ]))
    // Ancestors, representative and attention targets can change without moving a single hit.
    if (members) for (const member of members) if (member.id !== rootId) {
      projection = appendRevision(projection, `:${member.id},${member.parentConversationId},${member.stateChangeSeq}`)
    }
    revision.projection = projection
  }
  const counts = { all: 0, needs_attention: 0, running: 0, unread_done: 0, quiet: 0, archived: 0 }
  const sources = { human: 0, automated: 0, archived: 0 }
  const searchDirectories = includeDirectoryMatches ? [...directories.values()] : []
  const profileCatalog = new Map(profiles.map(p => [p.id, p]))
  const profileLabels = new Map<string, string>()
  const profileOrder = new Map<string, Position>(), nodes = new Map<string, Position>(), projects = new Map<string, Position>()
  const recordOption = (options: Map<string, Position>, key: string, position: Position) => {
    const previous = options.get(key)
    if (!previous || comparePosition(position, previous) < 0) options.set(key, position)
  }
  const orderedOptions = (options: Map<string, Position>) => [...options.keys()].sort((a, b) => comparePosition(options.get(a)!, options.get(b)!))
  const tracking = snapshot.trackingDocs && projectConversationTracking({
    docs: snapshot.trackingDocs, directories: [...directories.values()], scope: trackingScope,
    byId: { has: id => !!conversations.meta(id), get: id => conversations.meta(id) && conversations.read(id) },
  })
  const recent: Array<{ candidate: Candidate; stateChangeSeq: number; members: TreeMember[] }> = []
  let automatedNeedsAttention = 0
  const branches = branchesOf(conversations)
  // An exact root search has at most one hit. Global choices and path disambiguation still need the whole scope.
  const direct = rootsOnly && exactId && !query.options && groupBy !== 'project'
  const target = direct && searchId ? conversations.meta(searchId) : undefined
  const ordered = direct ? (target ? [target] : []) : conversations.ordered
  let previousCwd: string | undefined, projectPath = ''
  for (const root of ordered) {
    const branch = branches.get(root.id)
    if (root.parentConversationId !== undefined && (!branch || rootsOnly)) continue
    const profile = profileCatalog.get(root.profileId)
    if (!acceptsRoot(root.id) || (scope === 'independent' && conversations.hasGroupMembership(root.id)) ||
        !isProfileOwnerActive(profile?.managedByPlugin, activePlugins)) continue
    const archived = root.tags.includes(ARCHIVED_TAG), automated = root.ownedBy === 'helmx'
    if (archived && (automated || root.parentConversationId !== undefined)) continue
    const rootProfile = redact(root.profileId), profileLabel = redact(profile?.name || root.profileId)
    if ((query.options || groupBy === 'project' || project || needle && !exactId) && previousCwd !== root.cwd) {
      previousCwd = root.cwd
      projectPath = normalizeProjectPathKey(redact(root.cwd))
    }
    const rootNode = redact(root.nodeId || 'local'), rootProject = projectPath
    if (query.options) {
      profileLabels.set(rootProfile, profileLabel)
      sources[archived ? 'archived' : automated ? 'automated' : 'human']++
    }
    const matchesFilters = (!profileId || profileId === rootProfile) && (!nodeId || nodeId === rootNode) && (!project || project === rootProject)
    const matchesSource = archived || source === 'all' || (source === 'automated') === automated
    const detailed = !!branch || conversations.hasActivity(root) || !!snapshot.pluginBackground?.(root) ||
      !!snapshot.pendingAskConversationIds?.has(root.id) || !!tracking?.attention.has(root.id) || !!tracking?.failures.has(root.id)
    const live = detailed ? treeMember(conversations, root) : undefined
    const rootMatches = !needle || matches(root, live) || (!exactId && (
      includes(profileLabel) || includes(rootNode) || includes(rootProject) || searchDirectories.some(directory => {
        const group = directory.byConversation.get(root.id)
        return group && !group.archived && [group.label, group.nodeId, group.cwd].some(includes)
      })
    ))
    const members: TreeMember[] = []
    let tree: Tree
    if (live) {
      if (root.parentConversationId === undefined) members.push(live)
      if (branch) for (const id of branch) members.push(id === root.id ? live : treeMember(conversations, conversations.meta(id)!))
      const activity = treeActivity(live, members, viewed, archived, snapshot.pluginBackground)
      tree = { ...activity, root: live, profileLabel, descendantCount: members.length - Number(members.includes(live)) }
    } else {
      const status = archived ? 'archived' : !automated && root.unread && !viewed.has(root.id) ? 'unread_done' : 'quiet'
      tree = singleton(root, status, profileLabel)
    }
    if (!archived) tree.tracking = tracking?.tracking.get(root.id)
    if (!archived && live) {
      const pending = !tree.hasWaiting && snapshot.pendingAskConversationIds?.size
        ? members.filter(c => snapshot.pendingAskConversationIds?.has(c.id))
          .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt || b.id - a.id)[0] : undefined
      Object.assign(tree, projectConversationAttention(tree, tracking?.attention, tracking?.failures, pending?.id))
      if (tree.bucket === 'needs_attention' && !needle && !rootsOnly) {
        const ids = members.filter(c => c.id !== root.id && (waiting(c) || c.status === 'error' || snapshot.pendingAskConversationIds?.has(c.id))).map(c => c.id)
        if (ids.length) tree.attentionIds = ids
      }
    }
    const position = rootPosition(tree.bucket, root)
    if (query.options) {
      recordOption(profileOrder, rootProfile, position)
      recordOption(nodes, rootNode, position)
      if (automated && tree.bucket === 'needs_attention') automatedNeedsAttention++
    }
    if (query.options || groupBy === 'project') recordOption(projects, rootProject, position)
    if (!matchesFilters || !matchesSource || (rootsOnly && !rootMatches)) continue
    // Inactive subtrees need only the representative and child identities. Compute the deletion
    // guard on the requested page, and include the same identities in the group revision.
    const compactBranch = branch && (!needle || rootsOnly) && root.parentConversationId === undefined &&
      !tree.hasError && !tree.hasWaiting && !tree.trackedAttention && !tree.backgroundActive &&
      !tree.activeSourceId && tree.runningSince === undefined && !tree.activeDescendantCount
    if (detailed && !compactBranch && !rootsOnly && rootMatches && root.parentConversationId === undefined) {
      tree.subtreeRevision = conversationSubtreeRevision(root.id, branch ?? [])
    }
    let trackingRead = archived || root.parentConversationId !== undefined || tree.tracking !== undefined
    let candidate: Candidate | undefined
    function count(child?: TreeMember) {
      counts[tree.bucket]++
      if (!archived) counts.all++
      if (bucket !== tree.bucket && (bucket !== 'all' || archived)) return
      if (recentQuiet !== undefined) {
        if (tree.bucket !== 'quiet' || tree.tracking === 'open' || root.pinned) return
        const position: Position = [0, 0, -root.updatedAt, -root.createdAt, -root.id, 0, 0]
        if (recent.length === recentQuiet && comparePosition(position, recent.at(-1)!.candidate.position) >= 0) return
        recent.push({ candidate: { ...candidateOf(tree), position }, stateChangeSeq: root.stateChangeSeq, members })
        recent.sort((a, b) => comparePosition(a.candidate.position, b.candidate.position))
        if (recent.length > recentQuiet) recent.pop()
        return
      }
      if (!trackingRead) {
        trackingRead = true
        if (snapshot.trackingHistory?.isResolved(root.id)) tree.tracking = 'resolved'
      }
      let group: Omit<Group, 'count'>
      if (source === 'all' && automated) group = { key: 'partition:automated', kind: 'source' }
      else if (flat) group = { key: 'flat', kind: 'flat' }
      else if (linked) {
        const link = linked.byConversation.get(root.id)
        group = { key: `${linked.key}/${link ? redact(link.id) : ''}`, kind: 'linked', label: link?.label }
      } else if (groupBy === 'profile') group = { key: `profile:${rootProfile}`, kind: 'profile', label: profileLabel }
      else if (groupBy === 'node') group = { key: `node:${rootNode}`, kind: 'node' }
      else if (groupBy === 'project') group = { key: rootProject ? `project:${rootProject}` : 'project', kind: 'project' }
      else if (groupBy === 'date') {
        const time = needle && !child ? root.updatedAt : Math.max(root.updatedAt, tree.representative.updatedAt)
        group = { key: `date:${date!.classify(time)}`, kind: 'date' }
      } else {
        const status = tree.bucket === 'quiet' && tree.tracking ? tree.tracking === 'open' ? 'following' : 'resolved' : tree.bucket
        group = { key: `bucket:${status}`, kind: 'bucket' }
      }
      if (detailed && !compactBranch) candidate ??= candidateOf(tree)
      if (!candidate && profile?.name) profileNames.set(root.profileId, profileLabel)
      const background = child && tree.backgroundIds?.has(child.id)
      const at: Position = child ? [position[0], position[1], position[2], position[3],
        2 - attentionRank(child, !!background), -child.createdAt, -child.id] : position
      append(group, at, root.stateChangeSeq, tree.tracking, candidate, members, background)
      if (!candidate && branch) {
        const representativeId = tree.representative.id
        coldBranches.set(root.id, { representativeId, descendants: branch })
        estimatedRowBytes += 144 + branch.length * 8
        const revision = revisions.get(group.key)!
        revision.projection = appendRevision(revision.projection, `=${representativeId}`)
      }
    }
    if (rootMatches) count()
    if (needle && !rootsOnly && branch) {
      const hits = members.filter(child => child.id !== root.id && matches(child, child))
      const rank = (child: TreeMember) => attentionRank(child, tree.backgroundIds?.has(child.id) === true)
      hits.sort((a, b) => rank(b) - rank(a) || b.createdAt - a.createdAt || b.id - a.id)
      for (const child of hits) count(child)
    }
  }

  if (recent.length) {
    for (const { candidate, stateChangeSeq, members } of recent) {
      if (!candidate.tracking && snapshot.trackingHistory?.isResolved(candidate.rootId)) candidate.tracking = 'resolved'
      append({ key: 'bucket:quiet', kind: 'bucket' }, candidate.position, stateChangeSeq, candidate.tracking, candidate, members)
    }
  }
  const projectLabels = projectPathLabels(orderedOptions(projects))
  for (const { group } of sections.values()) {
    if (group.kind === 'project') group.label = projectLabels.get(group.key.slice('project:'.length))
  }
  const groups = [...sections.values()].filter(section => section.group.kind !== 'source')
    .sort((a, b) => comparePosition(a.rows.at(0).position, b.rows.at(0).position)).map(section => section.group)
  if (groupBy === 'date') {
    const order = ['date:today', 'date:yesterday', 'date:earlier']
    groups.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key))
  }
  if (groupBy === 'status' && !flat) {
    const order = ['bucket:needs_attention', 'bucket:unread_done', 'bucket:running', 'bucket:following', 'bucket:quiet', 'bucket:resolved', 'bucket:archived']
    groups.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key))
  }
  const automated = sections.get('partition:automated')
  if (automated) groups.push(automated.group)

  // Cursor validation protects membership and order. Card changes refresh only their own group.
  const rowHash = createHash('sha256').update(query.digest)
  for (const group of groups) {
    const { order, projection } = revisions.get(group.key)!
    const positions = hash('sha256', order, 'base64url')
    rowHash.update(`\n${JSON.stringify(group.key)}:${positions}`)
    group.projectionRevision = hash('sha256', projection + positions, 'base64url')
    estimatedRowBytes += sections.get(group.key)!.rows.estimatedBytes
  }
  const rowsRevision = rowHash.digest('base64url')
  const duplicateLabels = new Map<string, number>()
  for (const label of profileLabels.values()) duplicateLabels.set(label, (duplicateLabels.get(label) ?? 0) + 1)
  return { sections, profileNames, coldBranches, estimatedRowBytes, hasOptions: query.options, rowsRevision, catalogs: new Map(), metadata: {
    counts, groups,
    coverage: { activity: 'native', tracking: tracking?.complete && snapshot.trackingHistory?.complete !== false && !unavailableDirectories.size ? 'public' : 'unavailable', unavailableDirectories: [...unavailableDirectories] },
    options: {
      profiles: orderedOptions(profileOrder).map(id => {
        const label = profileLabels.get(id)!
        return { id, label: duplicateLabels.get(label)! > 1 ? `${label} · @${id}` : label }
      }),
      nodes: orderedOptions(nodes), projects: Array.from(projectLabels, ([id, label]) => ({ id, label })), hasUnspecifiedProject: projects.has(''), sources, automatedNeedsAttention,
      directories: !query.options ? [] : Array.from(directories.values(), ({ key, label, groups }) => ({
        key, label, groups: Array.from(groups, ([id, { label, archived }]) => ({ id, label, archived })),
      })),
    },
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
  input: ConversationTreeQuery, prepared: ReturnType<typeof prepareConversationTreeQuery>, index: ConversationTreeIndex,
  { bootId, seq, read, redact }: { bootId: string; seq: number; read: ReadConversation; redact: Redact },
): ConversationTreeQueryResult {
  const { groupsOnly, anchorRowId, after, before } = input
  const groupKey = prepared.recentQuiet === undefined ? input.groupKey : 'bucket:quiet'
  const limit = prepared.recentQuiet ?? input.limit ?? CONVERSATION_TREE_DEFAULT_LIMIT
  const { sections, metadata, rowsRevision } = index
  if (input.rowsRevision !== undefined && input.rowsRevision !== rowsRevision) {
    throw new HelmxError('conversation_query_rows_changed', 'The conversation rows changed while reading the view', 409)
  }
  const { groups } = metadata
  const { digest } = prepared
  if (groupsOnly) return { ...metadataPage(index, input, digest), counts: metadata.counts, bootId, seq, rowsRevision, page: null }
  const cursorScope = (key: string) => createHash('sha256').update(JSON.stringify([digest, key])).digest('base64url')
  const requestedGroup = groupKey === undefined ? undefined : redact(groupKey)
  const position = after || before ? cursorPosition((after ?? before)!, cursorScope(requestedGroup!)) : undefined
  let page: ConversationTreeQueryResult['page'] = null
  let key = requestedGroup
  if (anchorRowId !== undefined && key === undefined) {
    key = [...sections.values()].find(s => s.rows.findRow(anchorRowId) >= 0)?.group.key
  } else key ??= groups[0]?.key
  const candidates = (key === undefined ? undefined : sections.get(key)?.rows) ?? new ConversationTreeRows<Candidate>()
  const anchor = anchorRowId === undefined ? undefined : candidates.findRow(anchorRowId)
  if (anchor === -1) throw new HelmxError('not_found', 'Anchor row does not match the conversation query and group', 404)
  if (key !== undefined && (candidates.length || position)) {
    let start = 0, end = Math.min(limit, candidates.length)
    if (position && before) {
      end = candidates.seek(position, false)
      start = Math.max(0, end - limit)
    } else if (position) {
      start = candidates.seek(position, true)
      end = Math.min(candidates.length, start + limit)
    } else if (anchor !== undefined) {
      start = Math.max(0, Math.min(anchor - Math.floor(limit / 2), candidates.length - limit))
      end = Math.min(candidates.length, start + limit)
    }
    const boundary = (at: Position) => [cursorScope(key!), ...at].join('.')
    const selected = Array.from({ length: end - start }, (_, offset) => {
      const { detail, rowId, bucket, tracking, position, childBackgroundActive } = candidates.at(start + offset)
      if (detail) return rowId === detail.rootId ? detail : { ...detail, rowId, position, childBackgroundActive }
      const root = read(rowId)
      if (!root) throw new HelmxError('conversation_query_catalog_changed', 'A conversation disappeared while reading the page', 409)
      const tree = singleton(root, bucket, index.profileNames.get(root.profileId) ?? redact(root.profileId))
      tree.tracking = tracking
      const branch = index.coldBranches.get(rowId)
      tree.descendantCount = branch?.descendants.length ?? 0
      if (!prepared.rootsOnly) tree.subtreeRevision = conversationSubtreeRevision(rowId, branch?.descendants ?? [])
      const candidate = candidateOf(tree)
      if (branch) candidate.representativeId = branch.representativeId
      return candidate
    })
    page = {
      groupKey: key, startIndex: start,
      rows: selected.map(c => projectRow(c, read, prepared, redact)),
      // An empty end page can navigate back into the entire surviving range.
      previousCursor: start > 0 ? boundary(selected[0]?.position ?? [CONVERSATION_TREE_BUCKETS.length, 0, 0, 0, 0, 0, 0]) : undefined,
      nextCursor: end < candidates.length ? boundary(selected.at(-1)?.position ?? [-1, 0, 0, 0, 0, 0, 0]) : undefined,
    }
  }

  const extra = groupKey === undefined ? metadataPage(index, input, digest) : {
    groups: sections.has(requestedGroup!) ? [sections.get(requestedGroup!)!.group] : [],
    coverage: { ...metadata.coverage, unavailableDirectories: [] },
  }
  return { ...extra, counts: metadata.counts, bootId, seq, rowsRevision, page }
}

const MAX_QUERY_VIEWS = 3
const MAX_QUERY_INDEX_BYTES = 32 * 1024 * 1024
const MAX_QUERY_METADATA_BYTES = 16 * 1024 * 1024

/** A view keeps ordered IDs and counts. Summaries are projected only for the requested page. */
export class ConversationTreeQueryCache {
  private readonly views = new Map<string, { index: ConversationTreeIndex; bytes: number }>()
  private revision?: string
  private rowBytes = 0
  private bytes = 0

  get({ digest: key, options }: ReturnType<typeof prepareConversationTreeQuery>, revision: string): ConversationTreeIndex | undefined {
    if (this.revision !== revision) {
      this.clear()
      this.revision = revision
    }
    const hit = this.views.get(key)
    if (!hit || options && !hit.index.hasOptions) return
    this.views.delete(key)
    this.views.set(key, hit)
    return hit.index
  }

  set(key: string, index: ConversationTreeIndex): void {
    const bytes = Buffer.byteLength(JSON.stringify(index.metadata))
    if (index.estimatedRowBytes > MAX_QUERY_INDEX_BYTES || bytes > MAX_QUERY_METADATA_BYTES) return
    this.delete(key)
    while (this.views.size >= MAX_QUERY_VIEWS || this.rowBytes + index.estimatedRowBytes > MAX_QUERY_INDEX_BYTES || this.bytes + bytes > MAX_QUERY_METADATA_BYTES) {
      this.delete(this.views.keys().next().value!)
    }
    this.views.set(key, { index, bytes })
    this.rowBytes += index.estimatedRowBytes
    this.bytes += bytes
  }

  private clear(): void {
    this.views.clear()
    this.rowBytes = 0
    this.bytes = 0
  }

  private delete(key: string): void {
    const view = this.views.get(key)
    if (!view) return
    this.rowBytes -= view.index.estimatedRowBytes
    this.bytes -= view.bytes
    this.views.delete(key)
  }
}
