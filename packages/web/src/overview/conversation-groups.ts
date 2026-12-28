import { readGroupCatalog, readGroupDirectory, type ConversationGroup } from '../lib/conversation-directory.js'
import { isRecord, parseNavigationTarget, resolveLocalizedText, type ConversationSummary, type HelmxLocale, type SidebarItemSpec } from '@helmx/protocol/browser'
import type { QualifiedUiSpec, ResolvedTarget } from '../lib/types.js'

export type ConversationGroupKey = `groups:${string}/${string}`

export interface ConversationDirectory {
  key: ConversationGroupKey
  pluginId: string
  label: string
  icon: string
  target: Extract<ResolvedTarget, { kind: 'screen' }>
  groupParam: string
  homeParams?: Record<string, string>
  links?: Array<{ label: string; icon: string; params?: Record<string, string>; activeOnly?: boolean }>
  groups: ReadonlyMap<string, ConversationGroup>
  byConversation: Pick<ReadonlyMap<number, ConversationGroup>, 'get' | 'has'>
  membership?: { name: string; revision: number; snapshot: object; values?: ReadonlyMap<number, string | null> }
}

export interface ConversationScope {
  directory: ConversationDirectory
  /** An absent group selects unlinked conversations. No scope selects everything. */
  group?: ConversationGroup
}

export function readConversationDirectory(
  { pluginId, spec }: QualifiedUiSpec<SidebarItemSpec>, doc: unknown, locale: HelmxLocale,
): ConversationDirectory | undefined {
  const source = spec.conversationGroups
  const target = parseNavigationTarget(spec.target)
  if (!source || target?.kind !== 'screen') return
  const point = !!source.membershipField && isRecord(doc) && doc.membership === 'session' && typeof doc.revision === 'number'
  const data = point ? undefined : readGroupDirectory(doc)
  const groups = point ? readGroupCatalog(doc) : data?.groups
  if (!groups) return
  const byConversation = data?.byConversation ?? new Map<number, ConversationGroup>()
  return {
    key: `groups:${pluginId}/${source.doc}`, pluginId, target, groupParam: source.groupParam,
    homeParams: source.homeParams,
    links: source.links?.map(link => ({ ...link, label: resolveLocalizedText(link.label, locale) })),
    label: resolveLocalizedText(source.label, locale), icon: spec.icon ?? 'layers', groups, byConversation,
    ...(point ? { membership: { name: source.doc, revision: doc.revision as number, snapshot: doc } } : {}),
  }
}

export const isConversationGroupKey = (value: string): value is ConversationGroupKey => /^groups:[^/]+\/[A-Za-z0-9._-]+$/.test(value)
export const conversationScopeKey = (directory: ConversationDirectory, id = '') => `${directory.key}/${id}`

export function conversationGroupMatchesQuery(group: ConversationGroup | undefined, needle: string): boolean {
  return !!group && !group.archived && (!needle || [group.label, group.nodeId, group.cwd].some(value => value?.toLowerCase().includes(needle)))
}

export function projectOf(directories: readonly ConversationDirectory[], rootId: number): ConversationScope | undefined {
  for (const directory of directories) {
    const group = directory.byConversation.get(rootId)
    if (group) return { directory, group }
  }
}

export function resolveConversationScope(directories: readonly ConversationDirectory[], key?: string): ConversationScope | undefined {
  if (!key) return
  for (const directory of directories) {
    const prefix = conversationScopeKey(directory)
    if (!key.startsWith(prefix)) continue
    if (key === prefix) return { directory }
    const group = directory.groups.get(key.slice(prefix.length))
    if (group) return { directory, group }
  }
}

export function findScopedOverviewGroup(
  target: Extract<ResolvedTarget, { kind: 'overview' }>, items: readonly QualifiedUiSpec<SidebarItemSpec>[],
  docs: Readonly<Record<string, unknown>> | undefined, locale: HelmxLocale,
): ConversationScope | undefined {
  if (target.params?.fixed !== '1' || !target.params.scope?.startsWith('groups:')) return
  for (const item of items) {
    const doc = item.spec.conversationGroups?.doc
    if (!doc) continue
    const directory = readConversationDirectory(item, docs?.[`${item.pluginId}/${doc}`], locale)
    const scope = directory && resolveConversationScope([directory], target.params.scope)
    if (scope?.group) return scope
  }
}

export type TrackedGroupMemberships = ReadonlyMap<object, ReadonlyMap<number, string | null>>

export function withTrackedGroupMemberships(directory: ConversationDirectory, tracked?: TrackedGroupMemberships) {
  return withDirectoryMembers(directory, directory.membership && tracked?.get(directory.membership.snapshot))
}

export function withDirectoryMembers(directory: ConversationDirectory, values: ReadonlyMap<number, string | null> | undefined): ConversationDirectory {
  if (!directory.membership || !values) return directory
  return { ...directory, membership: { ...directory.membership, values }, byConversation: {
    get: id => directory.groups.get(values.get(id) ?? ''),
    has: id => typeof values.get(id) === 'string',
  } }
}

export const isIndependent = (directories: readonly ConversationDirectory[], rootId: number) =>
  directories.every(directory => directory.membership ? directory.membership.values?.get(rootId) === null : !directory.byConversation.has(rootId))

// Keep attention, descendant jumps and bulk selection on the same complete root tree.
export function conversationRootFilter(scope?: ConversationScope, independentOf?: readonly ConversationDirectory[]) {
  if (scope) return ({ id }: Pick<ConversationSummary, 'id' | 'hasGroupMembership'>) => scope.directory.membership
    ? scope.directory.membership.values?.get(id) === (scope.group?.id ?? null) : scope.directory.byConversation.get(id) === scope.group
  if (independentOf?.length) return (root: Pick<ConversationSummary, 'id' | 'hasGroupMembership'>) => !root.hasGroupMembership && isIndependent(independentOf, root.id)
}

export function scopedAgentTarget(profileId: string, scope?: ConversationScope) {
  const target = { kind: 'agent' as const, profileId }
  if (!scope?.group) return target
  const { id, nodeId, cwd } = scope.group
  return {
    ...target, ...(nodeId ? { nodeId } : {}), ...(cwd ? { cwd } : {}),
    draftScope: { pluginId: scope.directory.pluginId, id },
  }
}

export function conversationGroupTarget(directory: ConversationDirectory, groupId?: string, params?: Record<string, string>) {
  const { target, groupParam } = directory
  if (!groupId && !params) return target
  return { ...target, params: { ...target.params, ...params, ...(groupId && { [groupParam]: groupId }) } }
}
