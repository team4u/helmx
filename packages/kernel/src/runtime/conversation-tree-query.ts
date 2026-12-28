import { createHash } from 'node:crypto'
import {
  CONVERSATION_TREE_BUCKETS, CONVERSATION_TREE_DEFAULT_LIMIT, CONVERSATION_TREE_MAX_ANCESTORS,
  collectBackgroundBadgeDocs, collectBackgroundBadgePanels, createPluginBackgroundActivityProjection,
  normalizeProjectPathKey, projectPathLabels, HelmxError, isConversationArchived, isProfileOwnerActive, OVERVIEW_CARD_META_SLOT,
  isPlainObject, isRecord, isVisibleConversationRun, parseCanonicalId, parseNavigationTarget, parsePluginUiContribution, readConversationTrackingHistory,
  projectConversationAttention, projectConversationTracking, resolveConversationTreeRootId, resolveLocalizedText, summarizeConversationActivity,
  type ConversationTrackingScope, type ConversationTracking, type ConversationSummary, type ConversationTreeBucket, type ConversationTreeCardConversation, type ConversationTreeQuery,
  type ConversationTreeQueryResult, type ConversationTreeRow, type Profile,
} from '@helmx/protocol'
import type { PluginHost } from '../plugins/plugin-host.js'
import { conversationSubtreeRevision } from './conversation-subtree.js'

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

export function conversationTreeTracking(host: DirectoryHost & Pick<PluginHost, 'getManifest' | 'getPublicSessionDoc'>) {
  const sources = conversationTreeTrackingSources(host)
  let complete = true
  const histories = sources.flatMap(({ pluginId, doc }) => {
    const history = isPlainObject(doc) && readConversationTrackingHistory(doc)
    if (!history) return []
    if (host.getManifest(pluginId).docs.some(entry => entry.kind === 'sessionDoc' && entry.public && entry.name === history.sessionDoc)) {
      return [{ pluginId, name: history.sessionDoc }]
    }
    complete = false
    return []
  })
  return {
    docs: sources.map(({ doc }) => doc),
    get complete() { return complete },
    isResolved(id: number) {
      let resolved = false
      for (const { pluginId, name } of histories) {
        try {
          const { value } = host.getPublicSessionDoc(pluginId, name, id)
          if (value === 'resolved') resolved = true
          else if (value !== null && value !== 'open') complete = false
        } catch (error) {
          if (!(error instanceof HelmxError && ['plugin_doc_not_found', 'global_doc_unexpected_conversation', 'not_found'].includes(error.code))) throw error
          complete = false
        }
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

function* collectTrees(byId: ReadonlyMap<number, ConversationSummary>): Generator<[ConversationSummary, readonly ConversationSummary[]]> {
  const branches = new Map<number, ConversationSummary[]>()
  const roots = new Map<number, number>()
  const findRoot = (id: number) => {
    const path = new Set<number>()
    let current = id
    while (!roots.has(current)) {
      const parent = byId.get(current)?.parentConversationId
      if (parent === undefined || !byId.has(parent)) break
      if (path.has(parent)) return resolveConversationTreeRootId(byId, id)
      path.add(current)
      current = parent
    }
    const root = roots.get(current) ?? current
    for (const member of path) roots.set(member, root)
    return root
  }
  // Singleton roots do not need a retained array while the rest of the catalog is indexed.
  for (const conversation of byId.values()) {
    if (conversation.parentConversationId === undefined) continue
    const rootId = findRoot(conversation.id)
    const tree = branches.get(rootId)
    if (tree) tree.push(conversation)
    else branches.set(rootId, [conversation])
  }
  for (const root of byId.values()) {
    const branch = branches.get(root.id)
    if (root.parentConversationId === undefined) {
      yield [root, branch ? [root, ...branch] : [root]]
    } else if (branch) yield [root, branch]
  }
}

const compacting = (c: ConversationSummary) => c.contextUsage?.compacting === true
const waiting = (c: ConversationSummary) => c.status === 'blocked' || c.pendingAskCount > 0
const statusRank = { error: 4, blocked: 3, working: 2, done: 1, idle: 0 } as const
const attentionRank = (c: ConversationSummary, background: boolean) => Number(isVisibleConversationRun(c) || background || waiting(c) || c.status === 'error')

function treeActivity(root: ConversationSummary, members: readonly ConversationSummary[], viewed: ReadonlySet<number>, archived: boolean,
  pluginBackground?: (c: ConversationSummary) => boolean) {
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
  function score(c: ConversationSummary) {
    return (isVisibleConversationRun(c) ? 4 : backgroundIds.has(c.id) ? 2 : 0) + Number(c.id === root.id)
  }
  let representative = root, active: ConversationSummary | undefined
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

type Tree = ReturnType<typeof treeActivity> & {
  root: ConversationSummary; descendantCount: number; profileLabel: string; project: string; nodeId: string
  tracking?: ConversationTracking; trackedAttention?: true; trackedFailure?: true
  attentionIds?: number[]
  subtreeRevision?: string
}
type Position = readonly [number, number, number, number, number, number, number]
type Candidate = Omit<Tree, 'root' | 'representative' | 'project' | 'nodeId' | 'bucket' | 'backgroundIds'> & {
  childBackgroundActive?: true
  bucket: ConversationTreeBucket
  rootId: number
  representativeId: number
  rowId: number
  position: Position
}
type Section = { group: Group; candidates: Candidate[] }
interface ConversationTreeIndex {
  sections: ReadonlyMap<string, Section>
  rowCount: number
  rowsRevision: string
  metadata: Pick<ConversationTreeQueryResult, 'groups' | 'coverage' | 'counts'> & { options: Options }
  catalogs: Map<boolean, MetadataCatalog>
}
type ReadConversation = (id: number) => ConversationSummary | undefined

function rootPosition(bucket: ConversationTreeBucket, root: ConversationSummary): Position {
  return [CONVERSATION_TREE_BUCKETS.indexOf(bucket), Number(bucket !== 'archived' && !root.pinned), -root.createdAt, -root.id, 0, 0, 0]
}

function candidateOf(tree: Tree, child?: ConversationSummary): Candidate {
  const { root, bucket, representative, backgroundIds, project: _project, nodeId: _node, ...facts } = tree
  const childBackgroundActive = child && backgroundIds?.has(child.id) ? true : undefined
  const [rank, unpinned, createdAt, id] = rootPosition(bucket, root)
  return {
    ...facts, bucket, childBackgroundActive, rootId: root.id, representativeId: representative.id, rowId: child?.id ?? root.id,
    position: [rank, unpinned, createdAt, id,
      child ? 2 - attentionRank(child, childBackgroundActive === true) : 0, -(child?.createdAt ?? 0), -(child?.id ?? 0)],
  }
}

function comparePosition(a: Position, b: Position): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!
  return 0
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

function seek(rows: readonly Candidate[], position: Position, inclusive: boolean) {
  let lo = 0, hi = rows.length
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2)
    const cmp = comparePosition(rows[mid]!.position, position)
    if (cmp < 0 || (inclusive && cmp === 0)) lo = mid + 1
    else hi = mid
  }
  return lo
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
  return { bucket, source, groupBy, scope, profileId, nodeId, project, viewed, needle, date, digest, rootsOnly, includeDirectoryMatches, recentQuiet }
}

interface QuerySnapshot {
  conversations: readonly ConversationSummary[]
  profiles: readonly Profile[]
  activePlugins: ReadonlySet<string>
  directories: ReturnType<typeof conversationTreeDirectories>
  trackingDocs?: Iterable<unknown>
  trackingHistory?: Pick<ReturnType<typeof conversationTreeTracking>, 'isResolved' | 'complete'>
  pendingAskConversationIds?: ReadonlySet<number>
  pluginBackground?: (conversation: ConversationSummary) => boolean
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
  const matches = (c: ConversationSummary) => c.id === searchId || !exactId && (
    includes(redact(c.title)) || (isVisibleConversationRun(c) && c.doing !== undefined && includes(redact(c.doing))) ||
    (c.status === 'error' && c.lastError !== undefined && includes(redact(c.lastError)))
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
  const byId = new Map(conversations.map(c => [c.id, c]))
  const tracking = snapshot.trackingDocs && projectConversationTracking({
    docs: snapshot.trackingDocs, directories: [...directories.values()], byId, scope: trackingScope,
  })
  const recent: Candidate[] = []
  let rowCount = 0, automatedNeedsAttention = 0
  for (const [root, members] of collectTrees(byId)) {
    const profile = profileCatalog.get(root.profileId)
    if (rootsOnly && root.parentConversationId !== undefined || !acceptsRoot(root.id) ||
      (scope === 'independent' && root.hasGroupMembership) || !isProfileOwnerActive(profile?.managedByPlugin, activePlugins)) continue
    const archived = isConversationArchived(root), automated = root.ownedBy === 'helmx'
    if (archived && (automated || root.parentConversationId !== undefined)) continue
    const rootProfile = redact(root.profileId), profileLabel = redact(profile?.name || root.profileId)
    const rootNode = redact(root.nodeId || 'local'), rootProject = normalizeProjectPathKey(redact(root.cwd))
    profileLabels.set(rootProfile, profileLabel)
    sources[archived ? 'archived' : automated ? 'automated' : 'human']++
    const matchesFilters = (!profileId || profileId === rootProfile) && (!nodeId || nodeId === rootNode) && (!project || project === rootProject)
    const matchesSource = archived || source === 'all' || (source === 'automated') === automated
    const rootMatches = !needle || matches(root) || (!exactId && (
      includes(profileLabel) || includes(rootNode) || includes(rootProject) || searchDirectories.some(directory => {
        const group = directory.byConversation.get(root.id)
        return group && !group.archived && [group.label, group.nodeId, group.cwd].some(includes)
      })
    ))
    const activity = treeActivity(root, members, viewed, archived, snapshot.pluginBackground)
    const tree: Tree = { ...activity, root, profileLabel, project: rootProject, nodeId: rootNode, descendantCount: members.length - Number(members.includes(root)) }
    if (!archived) {
      tree.tracking = tracking?.tracking.get(root.id)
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
    recordOption(profileOrder, rootProfile, position)
    recordOption(nodes, rootNode, position)
    recordOption(projects, rootProject, position)
    if (automated && tree.bucket === 'needs_attention') automatedNeedsAttention++
    if (!matchesFilters || !matchesSource || (rootsOnly && !rootMatches)) continue
    if (!rootsOnly && rootMatches && root.parentConversationId === undefined) {
      tree.subtreeRevision = conversationSubtreeRevision(root.id, members.map(member => member.id))
    }
    let trackingRead = archived || root.parentConversationId !== undefined || tree.tracking !== undefined
    function count(child?: ConversationSummary) {
      counts[tree.bucket]++
      if (!archived) counts.all++
      if (bucket !== tree.bucket && (bucket !== 'all' || archived)) return
      if (recentQuiet !== undefined) {
        if (tree.bucket !== 'quiet' || tree.tracking === 'open' || root.pinned) return
        const position: Position = [0, 0, -root.updatedAt, -root.createdAt, -root.id, 0, 0]
        if (recent.length === recentQuiet && comparePosition(position, recent.at(-1)!.position) >= 0) return
        recent.push({ ...candidateOf(tree), position })
        recent.sort((a, b) => comparePosition(a.position, b.position))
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
      let section = sections.get(group.key)
      if (!section) sections.set(group.key, section = { group: { ...group, count: 0 }, candidates: [] })
      section.group.count++
      if (!child && tree.bucket === 'unread_done') section.group.unreadRootCount = (section.group.unreadRootCount ?? 0) + 1
      section.candidates.push(candidateOf(tree, child))
      rowCount++
    }
    if (rootMatches) count()
    if (needle && !rootsOnly) for (const child of members) if (child !== root && matches(child)) count(child)
  }

  if (recent.length) {
    for (const candidate of recent) {
      if (!candidate.tracking && byId.get(candidate.rootId)?.parentConversationId === undefined &&
        snapshot.trackingHistory?.isResolved(candidate.rootId)) candidate.tracking = 'resolved'
    }
    const group: Group = { key: 'bucket:quiet', kind: 'bucket', count: recent.length }
    sections.set(group.key, { group, candidates: recent })
    rowCount = recent.length
  }
  const projectLabels = projectPathLabels(orderedOptions(projects))
  for (const { group, candidates } of sections.values()) {
    candidates.sort((a, b) => comparePosition(a.position, b.position))
    if (group.kind === 'project') group.label = projectLabels.get(group.key.slice('project:'.length))
  }
  const groups = [...sections.values()].filter(section => section.group.kind !== 'source')
    .sort((a, b) => comparePosition(a.candidates[0]!.position, b.candidates[0]!.position)).map(section => section.group)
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
    rowHash.update(`\n${JSON.stringify(group.key)}`)
    const projection = createHash('sha256')
    for (const row of sections.get(group.key)!.candidates) {
      rowHash.update(`\n${JSON.stringify(row.position)}`)
      projection.update(`\n${JSON.stringify([
        row.position, row.representativeId, row.targetConversationId, row.activeSourceId, row.hasError, row.hasWaiting,
        byId.get(row.rootId)?.stateChangeSeq, byId.get(row.rowId)?.stateChangeSeq,
        row.backgroundActive, row.childBackgroundActive, row.tracking, row.trackedAttention, row.trackedFailure,
        row.descendantCount, row.activeDescendantCount, row.runningSince, row.waitingSince, row.compacting, row.attentionIds, row.subtreeRevision,
      ])}`)
    }
    group.projectionRevision = projection.digest('base64url')
  }
  const rowsRevision = rowHash.digest('base64url')
  const duplicateLabels = new Map<string, number>()
  for (const label of profileLabels.values()) duplicateLabels.set(label, (duplicateLabels.get(label) ?? 0) + 1)
  return { sections, rowCount, rowsRevision, catalogs: new Map(), metadata: {
    counts, groups,
    coverage: { activity: 'native', tracking: tracking?.complete && snapshot.trackingHistory?.complete !== false && !unavailableDirectories.size ? 'public' : 'unavailable', unavailableDirectories: [...unavailableDirectories] },
    options: {
      profiles: orderedOptions(profileOrder).map(id => {
        const label = profileLabels.get(id)!
        return { id, label: duplicateLabels.get(label)! > 1 ? `${label} · @${id}` : label }
      }),
      nodes: orderedOptions(nodes), projects: Array.from(projectLabels, ([id, label]) => ({ id, label })), hasUnspecifiedProject: projects.has(''), sources, automatedNeedsAttention,
      directories: Array.from(directories.values(), ({ key, label, groups }) => ({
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
    key = [...sections.values()].find(s => s.candidates.some(c => c.rowId === anchorRowId))?.group.key
  } else key ??= groups[0]?.key
  const candidates = key === undefined ? [] : sections.get(key)?.candidates ?? []
  const anchor = anchorRowId === undefined ? undefined : candidates.findIndex(c => c.rowId === anchorRowId)
  if (anchor === -1) throw new HelmxError('not_found', 'Anchor row does not match the conversation query and group', 404)
  if (key !== undefined && (candidates.length || position)) {
    let start = 0, end = Math.min(limit, candidates.length)
    if (position && before) {
      end = seek(candidates, position, false)
      start = Math.max(0, end - limit)
    } else if (position) {
      start = seek(candidates, position, true)
      end = Math.min(candidates.length, start + limit)
    } else if (anchor !== undefined) {
      start = Math.max(0, Math.min(anchor - Math.floor(limit / 2), candidates.length - limit))
      end = Math.min(candidates.length, start + limit)
    }
    const boundary = (at: Position) => [cursorScope(key!), ...at].join('.')
    const selected = candidates.slice(start, end)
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
const MAX_QUERY_INDEX_ROWS = 100_000
const MAX_QUERY_METADATA_BYTES = 16 * 1024 * 1024

/** A view keeps ordered IDs and counts. Summaries are projected only for the requested page. */
export class ConversationTreeQueryCache {
  private readonly views = new Map<string, { index: ConversationTreeIndex; bytes: number }>()
  private revision?: string
  private rows = 0
  private bytes = 0

  get(key: string, revision: string): ConversationTreeIndex | undefined {
    if (this.revision !== revision) {
      this.clear()
      this.revision = revision
    }
    const hit = this.views.get(key)
    if (!hit) return
    this.views.delete(key)
    this.views.set(key, hit)
    return hit.index
  }

  set(key: string, index: ConversationTreeIndex): void {
    const bytes = Buffer.byteLength(JSON.stringify(index.metadata))
    if (index.rowCount > MAX_QUERY_INDEX_ROWS || bytes > MAX_QUERY_METADATA_BYTES) return
    this.delete(key)
    while (this.views.size >= MAX_QUERY_VIEWS || this.rows + index.rowCount > MAX_QUERY_INDEX_ROWS || this.bytes + bytes > MAX_QUERY_METADATA_BYTES) {
      this.delete(this.views.keys().next().value!)
    }
    this.views.set(key, { index, bytes })
    this.rows += index.rowCount
    this.bytes += bytes
  }

  private clear(): void {
    this.views.clear()
    this.rows = 0
    this.bytes = 0
  }

  private delete(key: string): void {
    const view = this.views.get(key)
    if (!view) return
    this.rows -= view.index.rowCount
    this.bytes -= view.bytes
    this.views.delete(key)
  }
}
