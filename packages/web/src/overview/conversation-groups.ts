import { readGroupDirectory, type ConversationGroup } from '../lib/conversation-directory.js'
import { parseNavigationTarget, resolveLocalizedText, type HelmxLocale, type SidebarItemSpec } from '@helmx/protocol/browser'
import type { QualifiedUiSpec, ResolvedTarget } from '../lib/types.js'

export type ConversationGroupKey = `groups:${string}/${string}`

export interface ConversationDirectory {
  key: ConversationGroupKey
  pluginId: string
  label: string
  tabLabel: string
  icon: string
  target: Extract<ResolvedTarget, { kind: 'screen' }>
  groupParam: string
  homeParams?: Record<string, string>
  links?: Array<{ label: string; icon: string; params?: Record<string, string>; activeOnly?: boolean }>
  groups: ReadonlyMap<string, ConversationGroup>
  byConversation: ReadonlyMap<number, ConversationGroup>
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
  const data = readGroupDirectory(doc)
  if (!source || target?.kind !== 'screen' || !data) return
  const { groups, byConversation } = data
  return {
    key: `groups:${pluginId}/${source.doc}`, pluginId, target, groupParam: source.groupParam,
    homeParams: source.homeParams,
    links: source.links?.map(link => ({ ...link, label: resolveLocalizedText(link.label, locale) })),
    label: resolveLocalizedText(source.label, locale), tabLabel: resolveLocalizedText(spec.label, locale), icon: spec.icon ?? 'layers', groups, byConversation,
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

export const isIndependent = (directories: readonly ConversationDirectory[], rootId: number) =>
  !directories.some(directory => directory.byConversation.has(rootId))

// Keep attention, descendant jumps and bulk selection on the same complete root tree.
export function conversationRootFilter(scope?: ConversationScope, independentOf?: readonly ConversationDirectory[]) {
  if (scope) return ({ id }: { id: number }) => scope.directory.byConversation.get(id) === scope.group
  if (independentOf?.length) return ({ id }: { id: number }) => isIndependent(independentOf, id)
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
