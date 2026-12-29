import { isPlainObject, isRecord, parseCanonicalId, type DraftScope, type SidebarItemSpec } from '@helmx/protocol/browser'

export interface ConversationGroup {
  id: string
  label: string
  profileId?: string
  nodeId?: string
  cwd?: string
  archived?: boolean
}

const nonBlank = (value: unknown): value is string => typeof value === 'string' && !!value.trim()
const isGroup = (value: unknown): value is ConversationGroup => isRecord(value) && nonBlank(value.id) && nonBlank(value.label)
  && ['profileId', 'nodeId', 'cwd'].every((field) => value[field] === undefined || nonBlank(value[field]))
  && (value.archived === undefined || typeof value.archived === 'boolean')

interface GroupDirectory {
  groups: ReadonlyMap<string, ConversationGroup>
  byConversation: ReadonlyMap<number, ConversationGroup>
}

// A single immutable document snapshot is shared by the sidebar, drafts and tab labels.
const directories = new WeakMap<object, GroupDirectory>()
const catalogs = new WeakMap<object, ReadonlyMap<string, ConversationGroup>>()

export function readGroupCatalog(doc: unknown): ReadonlyMap<string, ConversationGroup> | undefined {
  if (!isRecord(doc) || !Number.isFinite(doc.revision) || !Array.isArray(doc.groups)) return
  const cached = catalogs.get(doc)
  if (cached) return cached
  const groups = new Map<string, ConversationGroup>()
  for (const group of doc.groups) {
    if (!isGroup(group) || groups.has(group.id)) return
    groups.set(group.id, group)
  }
  if (doc.defaultGroupId !== undefined && (!nonBlank(doc.defaultGroupId) || !groups.has(doc.defaultGroupId) || groups.get(doc.defaultGroupId)?.archived)) return
  catalogs.set(doc, groups)
  return groups
}

export function readGroupDirectory(doc: unknown): GroupDirectory | undefined {
  if (!isRecord(doc) || !isRecord(doc.byConversation)) return
  const cached = directories.get(doc)
  if (cached) return cached
  const groups = readGroupCatalog(doc)
  if (!groups) return
  const byConversation = new Map<number, ConversationGroup>()
  for (const [key, id] of Object.entries(doc.byConversation)) {
    const conversationId = parseCanonicalId(key)
    if (typeof id !== 'string' || conversationId === undefined) return
    const group = groups.get(id)
    if (group) byConversation.set(conversationId, group)
  }
  const directory = { groups, byConversation }
  directories.set(doc, directory)
  return directory
}

export function draftGroup(scope: DraftScope, items: ReadonlyArray<{ pluginId: string; spec: SidebarItemSpec }>, getDoc: (key: string) => unknown) {
  for (const { pluginId, spec } of items) {
    const doc = spec.conversationGroups?.doc
    if (pluginId !== scope.pluginId || !doc) continue
    const value = getDoc(`${pluginId}/${doc}`)
    const groups = spec.conversationGroups?.membershipField ? readGroupCatalog(value) : readGroupDirectory(value)?.groups
    const group = groups?.get(scope.id)
    if (group) return group
  }
}

export function defaultDraftScope(items: ReadonlyArray<{ pluginId: string; spec: SidebarItemSpec }>, getDoc: (key: string) => unknown): DraftScope | undefined {
  for (const { pluginId, spec } of items) {
    const name = spec.conversationGroups?.doc
    if (!name) continue
    const doc = getDoc(`${pluginId}/${name}`)
    if (isRecord(doc) && nonBlank(doc.defaultGroupId) && readGroupCatalog(doc)) return { pluginId, id: doc.defaultGroupId }
  }
}

export function hasProjectChoice(groups: ReadonlyMap<string, ConversationGroup>) {
  let count = 0
  for (const group of groups.values()) if (!group.archived && ++count > 1) return true
  return false
}

export function readSessionGroup(value: unknown, field: string): string | undefined {
  const group = isPlainObject(value) ? value[field] : undefined
  return typeof group === 'string' && group.length ? group : undefined
}
