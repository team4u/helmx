import { createHash } from 'node:crypto'
import {
  CONVERSATION_TREE_BUCKETS, CONVERSATION_TREE_DEFAULT_LIMIT, CONVERSATION_TREE_MAX_ANCESTORS,
  conversationTreeProjectKey, conversationTreeProjectLabels, HelmxError, isConversationArchived, isProfileOwnerActive,
  isRecord, isVisibleConversationRun, parseCanonicalId, parseNavigationTarget, parsePluginUiContribution,
  resolveLocalizedText, summarizeConversationActivity,
  type ConversationSummary, type ConversationTreeBucket, type ConversationTreeCardConversation, type ConversationTreeQuery,
  type ConversationTreeQueryResult, type ConversationTreeRow, type Profile,
} from '@helmx/protocol'
import type { PluginHost } from '../plugins/plugin-host.js'

type Redact = (text: string) => string
type Group = ConversationTreeQueryResult['groups'][number]
type DirectoryOption = ConversationTreeQueryResult['options']['directories'][number]
type DirectoryGroup = DirectoryOption['groups'][number] & { nodeId?: string; cwd?: string }
type Directory = { key: string; label: string; groups: Map<string, DirectoryGroup>; byConversation: Map<number, DirectoryGroup> }
type DirectoryHost = Pick<PluginHost, 'listUi' | 'getPublicDoc'>

function readDirectory(value: unknown, redact: Redact) {
  if (!isRecord(value) || !Number.isFinite(value.revision) || !Array.isArray(value.groups) || !isRecord(value.byConversation)) return
  const groups = new Map<string, DirectoryGroup>()
  const byConversation = new Map<number, DirectoryGroup>()
  for (const group of value.groups) {
    if (!isRecord(group) || typeof group.id !== 'string' || !group.id.trim() || groups.has(group.id) ||
      typeof group.label !== 'string' || !group.label.trim() ||
      [group.profileId, group.nodeId, group.cwd].some(v => v !== undefined && (typeof v !== 'string' || !v.trim())) ||
      (group.archived !== undefined && typeof group.archived !== 'boolean')) return
    groups.set(group.id, {
      id: redact(group.id), label: redact(group.label), archived: group.archived === true,
      nodeId: typeof group.nodeId === 'string' ? redact(group.nodeId) : undefined,
      cwd: typeof group.cwd === 'string' ? redact(group.cwd) : undefined,
    })
  }
  if (new Set(Array.from(groups.values(), group => group.id)).size !== groups.size) return
  for (const [key, id] of Object.entries(value.byConversation)) {
    const conversationId = parseCanonicalId(key)
    if (typeof id !== 'string' || conversationId === undefined) return
    const group = groups.get(id)
    if (group) byConversation.set(conversationId, group)
  }
  return { groups: new Map(Array.from(groups.values(), group => [group.id, group])), byConversation }
}

export function conversationTreeDirectories(host: DirectoryHost, locale: NonNullable<ConversationTreeQuery['locale']>, redact: Redact) {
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
    let data: ReturnType<typeof readDirectory>
    try { data = readDirectory(host.getPublicDoc(pluginId, source.doc).value, redact) }
    catch (err) {
      if (!(err instanceof HelmxError && ['plugin_doc_not_found', 'session_doc_requires_conversation'].includes(err.code))) throw err
    }
    if (data) directories.set(key, { key, label: redact(resolveLocalizedText(source.label, locale)), ...data })
    else unavailableDirectories.add(key)
  }
  return { directories, unavailableDirectories }
}

function resolveScope(scope: string | undefined, { directories, unavailableDirectories }: ReturnType<typeof conversationTreeDirectories>) {
  if (!scope) return () => true
  if (scope === 'independent') {
    if (unavailableDirectories.size) throw new HelmxError('conversation_directory_unavailable', 'A public conversation directory is unavailable', 409)
    const all = [...directories.values()]
    return (id: number) => !all.some(d => d.byConversation.has(id))
  }
  const separator = scope.indexOf('/', scope.indexOf('/') + 1)
  const key = scope.slice(0, separator), groupId = scope.slice(separator + 1)
  if (unavailableDirectories.has(key)) throw new HelmxError('conversation_directory_unavailable', 'The selected conversation directory is unavailable', 409)
  const directory = directories.get(key)
  const group = directory?.groups.get(groupId)
  if (!directory || (groupId && !group)) throw new HelmxError('validation_error', 'Unknown conversation directory scope', 400)
  return (id: number) => directory.byConversation.get(id) === group
}

function collectTrees(byId: ReadonlyMap<number, ConversationSummary>) {
  const roots = new Map<number, ConversationSummary>()
  const members = new Map<ConversationSummary, ConversationSummary[]>()
  for (const conversation of byId.values()) {
    const path = new Map<number, ConversationSummary>()
    let current = conversation
    while (!roots.has(current.id) && !path.has(current.id)) {
      path.set(current.id, current)
      const parent = current.parentConversationId === undefined ? undefined : byId.get(current.parentConversationId)
      if (!parent) break
      current = parent
    }
    // A missing parent promotes the closest surviving ancestor. Use one stable root even if stored links form a cycle.
    let root = roots.get(current.id) ?? current
    if (current.parentConversationId !== undefined && path.has(current.parentConversationId)) {
      let inCycle = false
      for (const member of path.values()) {
        inCycle ||= current.id === member.id
        if (inCycle && member.id < root.id) root = member
      }
    }
    for (const id of path.keys()) roots.set(id, root)
    const tree = members.get(root)
    if (tree) tree.push(conversation)
    else members.set(root, [conversation])
  }
  return members
}

const compacting = (c: ConversationSummary) => c.contextUsage?.compacting === true
const waiting = (c: ConversationSummary) => c.status === 'blocked' || c.pendingAskCount > 0
const statusRank = { error: 4, blocked: 3, working: 2, done: 1, idle: 0 } as const
const attentionRank = (c: ConversationSummary) => Number(isVisibleConversationRun(c) || compacting(c) || waiting(c) || c.status === 'error')

function treeActivity(root: ConversationSummary, members: readonly ConversationSummary[], viewed: ReadonlySet<number>, archived: boolean) {
  if (archived) return {
    bucket: 'archived' as const, representative: root, targetConversationId: root.id, activeSourceId: undefined,
    hasError: false, hasWaiting: false, compacting: false, activeDescendantCount: 0,
  }
  const visible = members.filter(c => c.status !== 'working' || isVisibleConversationRun(c) || c.pendingAskCount || compacting(c))
  const compactingIds = new Set(visible.filter(compacting).map(c => c.id))
  const facts = summarizeConversationActivity(root, visible, id => compactingIds.has(id))
  function score(c: ConversationSummary) {
    return (isVisibleConversationRun(c) ? 4 : compacting(c) ? 2 : 0) + Number(c.id === root.id)
  }
  let representative = root, active: ConversationSummary | undefined
  for (const c of members) {
    if ((statusRank[c.status] - statusRank[representative.status] || c.updatedAt - representative.updatedAt || c.id - representative.id) > 0) representative = c
    if ((!isVisibleConversationRun(c) && !compacting(c)) || c.pendingAskCount) continue
    if (!active || (score(c) - score(active) || c.id - active.id) > 0) active = c
  }
  const bucket: ConversationTreeBucket = facts.hasError || facts.hasWaiting ? 'needs_attention' : facts.hasMachineActive ? 'running'
    : root.ownedBy !== 'helmx' && root.status === 'done' && root.unread && !viewed.has(root.id) ? 'unread_done' : 'quiet'
  return { ...facts, bucket, representative, activeSourceId: active?.id, compacting: compactingIds.size > 0 }
}

type Tree = ReturnType<typeof treeActivity> & { root: ConversationSummary; descendantCount: number; profileLabel: string; project: string; nodeId: string }
type Position = readonly [number, number, number, number, number, number, number]
type Candidate = { tree: Tree; child?: ConversationSummary; rowId: number; position: Position }
type Section = { group: Group; candidates: Candidate[] }

function candidateOf(tree: Tree, child?: ConversationSummary): Candidate {
  const { root, bucket } = tree
  const archived = bucket === 'archived'
  return {
    tree, child, rowId: child?.id ?? root.id,
    position: [CONVERSATION_TREE_BUCKETS.indexOf(bucket), Number(!archived && !root.pinned), -root.createdAt, -root.id,
      child ? archived ? 1 + Number(!child.pinned) : 2 - attentionRank(child) : 0,
      child ? -(archived ? child.updatedAt : child.createdAt) : 0, -(child?.id ?? 0)],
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
    parentConversationId: c.parentConversationId, ownedBy: c.ownedBy ?? 'human', status: c.status, quiet: c.quiet,
    unread: c.unread, pinned: c.pinned, pendingAskCount: c.pendingAskCount, pendingAskSince: c.pendingAskSince,
    stateChangeSeq: c.stateChangeSeq, completionSeq: c.completionSeq, failureTaskId: c.failureTaskId, lastEntryId: c.lastEntryId,
    runStartedAt: c.runStartedAt, runDurationMs: c.runDurationMs, createdAt: c.createdAt, updatedAt: c.updatedAt,
    doing: isVisibleConversationRun(c) && c.doing !== undefined ? redact(c.doing) : undefined,
    lastError: c.status === 'error' && c.lastError !== undefined ? redact(c.lastError) : undefined,
    archived: isConversationArchived(c), compacting: compacting(c),
  }
}

function projectRow({ tree, child, rowId }: Candidate, byId: ReadonlyMap<number, ConversationSummary>, search: boolean, directProfile: boolean, redact: Redact): ConversationTreeRow {
  const { root, bucket, profileLabel, hasError, hasWaiting, activeDescendantCount, descendantCount } = tree
  const targetId = search || (directProfile && (hasError || hasWaiting)) ? rowId : tree.targetConversationId
  const rootHit = search && !child
  const target = byId.get(targetId)!
  const ancestorPath: ConversationTreeRow['ancestorPath'] = []
  let parentId = target.id === root.id ? undefined : target.parentConversationId
  while (parentId !== undefined && ancestorPath.length < CONVERSATION_TREE_MAX_ANCESTORS) {
    const parent = byId.get(parentId)
    if (!parent) break
    ancestorPath.push({ id: parent.id, title: redact(parent.title) })
    parentId = parent.id === root.id ? undefined : parent.parentConversationId
  }
  return {
    rowId, root: cardConversation(root, redact), childMatch: child && cardConversation(child, redact), bucket, profileLabel,
    ancestorPath: ancestorPath.reverse(), ancestorPathTruncated: parentId !== undefined,
    targetConversationId: target.id, targetStateChangeSeq: target.stateChangeSeq,
    representative: cardConversation(rootHit ? root : tree.representative, redact),
    activeSourceId: tree.activeSourceId, compacting: tree.compacting,
    hasError: rootHit ? bucket !== 'archived' && root.status === 'error' : hasError,
    hasWaiting: rootHit ? bucket !== 'archived' && waiting(root) : hasWaiting,
    descendantCount, activeDescendantCount,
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

export function queryConversationTrees(input: ConversationTreeQuery, snapshot: {
  conversations: readonly ConversationSummary[]
  profiles: readonly Profile[]
  activePlugins: ReadonlySet<string>
  directories: ReturnType<typeof conversationTreeDirectories>
  bootId: string
  seq: number
  now: number
  redact: Redact
}): ConversationTreeQueryResult {
  const { conversations, profiles, activePlugins, bootId, seq, now, redact } = snapshot
  const { directories, unavailableDirectories } = snapshot.directories
  const { bucket = 'all', source = 'human', groupBy = 'status', groupKey, scope, profileId, nodeId, project,
    timeZone = 'UTC', locale = 'en', limit = CONVERSATION_TREE_DEFAULT_LIMIT, anchorRowId, after, before } = input
  const viewed = new Set(input.viewedConversationIds)
  const needle = input.q?.trim().toLowerCase() ?? ''
  const numeric = /^#?\d+$/.test(needle)
  const searchId = numeric ? Number(needle.replace(/^#/, '')) : undefined
  const exactId = numeric && needle.startsWith('#')
  const includes = (value?: string) => value?.toLowerCase().includes(needle) === true
  const matches = (c: ConversationSummary) => c.id === searchId || !exactId && (
    includes(redact(c.title)) || (isVisibleConversationRun(c) && c.doing !== undefined && includes(redact(c.doing))) ||
    (c.status === 'error' && c.lastError !== undefined && includes(redact(c.lastError)))
  )
  const acceptsRoot = resolveScope(scope, snapshot.directories)
  const linked = directories.get(groupBy)
  if (groupBy.startsWith('groups:') && !linked) {
    if (unavailableDirectories.has(groupBy)) throw new HelmxError('conversation_directory_unavailable', 'The grouping directory is unavailable', 409)
    throw new HelmxError('validation_error', 'Unknown conversation grouping directory', 400)
  }
  const date = groupBy === 'date' || input.timeZone !== undefined ? dateGrouping(timeZone, now) : undefined
  const digest = createHash('sha256').update(JSON.stringify([
    bootId, needle, bucket, source, groupBy, scope, profileId, nodeId, project, locale,
    groupBy === 'date' ? [timeZone, date!.today] : null, [...viewed].sort((a, b) => a - b),
  ])).digest('base64url')
  const cursorScope = (key: string) => createHash('sha256').update(JSON.stringify([digest, key])).digest('base64url')
  const requestedGroup = groupKey === undefined ? undefined : redact(groupKey)
  const position = after || before ? cursorPosition((after ?? before)!, cursorScope(requestedGroup!)) : undefined
  const counts = { all: 0, needs_attention: 0, running: 0, unread_done: 0, quiet: 0, archived: 0 }
  const sources = { human: 0, automated: 0, archived: 0 }
  const searchDirectories = [...directories.values()]
  const profileCatalog = new Map(profiles.map(p => [p.id, p]))
  const profileLabels = new Map<string, string>(), nodes = new Set<string>(), projects = new Set<string>()
  const byId = new Map(conversations.map(c => [c.id, c]))
  const rows: Candidate[] = []

  for (const [root, members] of collectTrees(byId)) {
    const profile = profileCatalog.get(root.profileId)
    if (!acceptsRoot(root.id) || !isProfileOwnerActive(profile?.managedByPlugin, activePlugins)) continue
    const archived = isConversationArchived(root), automated = root.ownedBy === 'helmx'
    if (archived && (automated || root.parentConversationId !== undefined)) continue
    const rootProfile = redact(root.profileId), profileLabel = redact(profile?.name || root.profileId)
    const rootNode = redact(root.nodeId || 'local'), rootProject = conversationTreeProjectKey(redact(root.cwd))
    profileLabels.set(rootProfile, profileLabel)
    nodes.add(rootNode)
    projects.add(rootProject)
    sources[archived ? 'archived' : automated ? 'automated' : 'human']++
    if (profileId && profileId !== rootProfile || nodeId && nodeId !== rootNode || project && project !== rootProject) continue
    if (!archived && source !== 'all' && (source === 'automated') !== automated) continue
    const activity = treeActivity(root, members, viewed, archived)
    const tree: Tree = { ...activity, root, profileLabel, project: rootProject, nodeId: rootNode, descendantCount: members.length - 1 }
    function count(child?: ConversationSummary) {
      counts[tree.bucket]++
      if (!archived) counts.all++
      if (bucket === tree.bucket || (bucket === 'all' && !archived)) rows.push(candidateOf(tree, child))
    }
    if (!needle) { count(); continue }
    const directoryMatch = !exactId && searchDirectories.some(directory => {
      const group = directory.byConversation.get(root.id)
      return group && !group.archived && [group.label, group.nodeId, group.cwd].some(includes)
    })
    if (matches(root) || (!exactId && (includes(profileLabel) || includes(rootNode) || includes(rootProject) || directoryMatch))) count()
    for (const child of members) if (child !== root && matches(child)) count(child)
  }

  const flat = (groupBy === 'status' && bucket !== 'all') || (groupBy === 'profile' && !!profileId) ||
    (groupBy === 'node' && !!nodeId) || (groupBy === 'project' && !!project) || (linked && scope?.startsWith(`${linked.key}/`))
  const projectLabels = conversationTreeProjectLabels(projects)
  const sections = new Map<string, Section>()
  for (const candidate of rows.sort((a, b) => comparePosition(a.position, b.position))) {
    const { tree, child } = candidate
    const { root } = tree
    let group: Omit<Group, 'count'>
    if (source === 'all' && root.ownedBy === 'helmx') group = { key: 'partition:automated', kind: 'source' }
    else if (flat) group = { key: 'flat', kind: 'flat' }
    else if (linked) {
      const link = linked.byConversation.get(root.id)
      group = { key: `${linked.key}/${link?.id ?? ''}`, kind: 'linked', label: link?.label }
    } else if (groupBy === 'profile') group = { key: `profile:${redact(root.profileId)}`, kind: 'profile', label: tree.profileLabel }
    else if (groupBy === 'node') group = { key: `node:${tree.nodeId}`, kind: 'node' }
    else if (groupBy === 'project') group = { key: `project:${tree.project || 'none'}`, kind: 'project', label: projectLabels.get(tree.project) }
    else if (groupBy === 'date') {
      const time = needle && !child ? root.updatedAt : Math.max(root.updatedAt, tree.representative.updatedAt)
      group = { key: `date:${date!.classify(time)}`, kind: 'date' }
    } else group = { key: `bucket:${tree.bucket}`, kind: 'bucket' }
    let section = sections.get(group.key)
    if (!section) sections.set(group.key, section = { group: { ...group, count: 0 }, candidates: [] })
    section.group.count++
    section.candidates.push(candidate)
  }
  const groups = [...sections.values()].filter(s => s.group.kind !== 'source').map(s => s.group)
  if (groupBy === 'date') {
    const order = ['date:today', 'date:yesterday', 'date:earlier']
    groups.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key))
  }
  const automated = sections.get('partition:automated')
  if (automated) groups.push(automated.group)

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
      rows: selected.map(c => projectRow(c, byId, !!needle, !!profileId, redact)),
      // An empty end page can navigate back into the entire surviving range.
      previousCursor: start > 0 ? boundary(selected[0]?.position ?? [CONVERSATION_TREE_BUCKETS.length, 0, 0, 0, 0, 0, 0]) : undefined,
      nextCursor: end < candidates.length ? boundary(selected.at(-1)?.position ?? [-1, 0, 0, 0, 0, 0, 0]) : undefined,
    }
  }

  const duplicateLabels = new Map<string, number>()
  for (const label of profileLabels.values()) duplicateLabels.set(label, (duplicateLabels.get(label) ?? 0) + 1)
  return {
    bootId, seq, counts, groups, page,
    coverage: { activity: 'native', tracking: 'unavailable', unavailableDirectories: [...unavailableDirectories] },
    options: {
      profiles: Array.from(profileLabels, ([id, label]) => ({ id, label: duplicateLabels.get(label)! > 1 ? `${label} · @${id}` : label })),
      nodes: [...nodes], projects: Array.from(projectLabels, ([id, label]) => ({ id, label })), hasUnspecifiedProject: projects.has(''), sources,
      directories: Array.from(directories.values(), ({ key, label, groups }) => ({
        key, label, groups: Array.from(groups.values(), ({ id, label, archived }) => ({ id, label, archived })),
      })),
    },
  }
}
