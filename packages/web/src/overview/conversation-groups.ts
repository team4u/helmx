import { parseNavigationTarget, resolveLocalizedText, type HelmxLocale, type SidebarItemSpec } from '@helmx/protocol/browser'
import type { QualifiedUiSpec, ResolvedTarget } from '../lib/types.js'
import { summarizeAttentionTrees, type AttentionTreeAggregate } from '../shell/attention-model.js'
import type { ConversationBackgroundIndex } from '../shell/conversation-status-model.js'
import type { OverviewCard } from './overview-model.js'

export type ConversationGroupKey = `groups:${string}/${string}`

interface ConversationGroup {
  id: string
  label: string
  profileId?: string
  nodeId?: string
  cwd?: string
  archived?: boolean
  mainConversationId?: number
}

export interface ConversationDirectory {
  key: ConversationGroupKey
  pluginId: string
  label: string
  icon: string
  target: Extract<ResolvedTarget, { kind: 'screen' }>
  groupParam: string
  groups: ReadonlyMap<string, ConversationGroup>
  byConversation: ReadonlyMap<number, ConversationGroup>
}

export interface ConversationScope {
  directory: ConversationDirectory
  /** An absent group selects unlinked conversations. No scope selects everything. */
  group?: ConversationGroup
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const nonBlank = (value: unknown): value is string => typeof value === 'string' && !!value.trim()
const isGroup = (value: unknown): value is ConversationGroup => isRecord(value) && nonBlank(value.id) && nonBlank(value.label)
  && ['profileId', 'nodeId', 'cwd'].every((field) => value[field] === undefined || nonBlank(value[field]))
  && (value.archived === undefined || typeof value.archived === 'boolean')
  && (value.mainConversationId === undefined || (Number.isSafeInteger(value.mainConversationId) && Number(value.mainConversationId) > 0))

export function readConversationDirectory(
  { pluginId, spec }: QualifiedUiSpec<SidebarItemSpec>, doc: unknown, locale: HelmxLocale,
): ConversationDirectory | undefined {
  const source = spec.conversationGroups
  const target = parseNavigationTarget(spec.target)
  if (!source || target?.kind !== 'screen' || !isRecord(doc) || !Number.isFinite(doc.revision) || !Array.isArray(doc.groups) || !isRecord(doc.byConversation)) return
  const groups = new Map<string, ConversationGroup>()
  for (const group of doc.groups) {
    if (!isGroup(group) || groups.has(group.id)) return
    groups.set(group.id, group)
  }
  const byConversation = new Map<number, ConversationGroup>()
  for (const [key, id] of Object.entries(doc.byConversation)) {
    if (typeof id !== 'string' || !/^[1-9]\d*$/.test(key) || !Number.isSafeInteger(Number(key))) return
    const group = groups.get(id)
    if (group) byConversation.set(Number(key), group)
  }
  return {
    key: `groups:${pluginId}/${source.doc}`, pluginId, target, groupParam: source.groupParam,
    label: resolveLocalizedText(source.label, locale), icon: spec.icon ?? 'layers', groups, byConversation,
  }
}

export const isConversationGroupKey = (value: string): value is ConversationGroupKey => /^groups:[^/]+\/[A-Za-z0-9._-]+$/.test(value)
export const conversationScopeKey = (directory: ConversationDirectory, id = '') => `${directory.key}/${id}`

export function resolveConversationScope(directories: readonly ConversationDirectory[], key?: string): ConversationScope | undefined {
  if (!key) return
  for (const directory of directories) {
    const prefix = conversationScopeKey(directory)
    if (!key.startsWith(prefix)) continue
    if (key === prefix) return { directory }
    const group = directory.groups.get(key.slice(prefix.length))
    if (group && !group.archived) return { directory, group }
  }
}

// Keep attention, descendant jumps and bulk selection on the same complete root tree.
export const scopeOverviewCards = (cards: OverviewCard[], scope?: ConversationScope): OverviewCard[] =>
  scope ? cards.filter((card) => scope.directory.byConversation.get(card.root.id) === scope.group) : cards

export function scopedAgentTarget(profileId: string, scope?: ConversationScope) {
  const target = { kind: 'agent' as const, profileId }
  if (!scope?.group) return target
  const { id, nodeId, cwd } = scope.group
  return {
    ...target, ...(nodeId ? { nodeId } : {}), ...(cwd ? { cwd } : {}),
    draftScope: { pluginId: scope.directory.pluginId, id },
  }
}

export function conversationGroupTarget(directory: ConversationDirectory, groupId?: string, create = false) {
  const { target, groupParam } = directory
  if (create) return { ...target, params: { ...target.params, dialog: 'create' } }
  return groupId ? { ...target, params: { ...target.params, [groupParam]: groupId } } : target
}

/** The empty key represents unlinked trees. Every root contributes once per directory. */
export function summarizeConversationGroupAttention(
  directory: ConversationDirectory, trees: readonly AttentionTreeAggregate[], background: ConversationBackgroundIndex, viewed: ReadonlySet<number>,
) {
  const byGroup = new Map<string, AttentionTreeAggregate[]>()
  for (const tree of trees) {
    const key = directory.byConversation.get(tree.root.id)?.id ?? ''
    const members = byGroup.get(key)
    if (members) members.push(tree)
    else byGroup.set(key, [tree])
  }
  return new Map(Array.from(byGroup, ([key, members]) => [key, summarizeAttentionTrees(members, background, viewed)]))
}
