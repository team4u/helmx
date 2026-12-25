import type { DraftScope, SidebarItemSpec } from '@helmx/protocol/browser'

export interface ConversationGroup {
  id: string
  label: string
  profileId?: string
  nodeId?: string
  cwd?: string
  archived?: boolean
  mainConversationId?: number
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const nonBlank = (value: unknown): value is string => typeof value === 'string' && !!value.trim()
const isGroup = (value: unknown): value is ConversationGroup => isRecord(value) && nonBlank(value.id) && nonBlank(value.label)
  && ['profileId', 'nodeId', 'cwd'].every((field) => value[field] === undefined || nonBlank(value[field]))
  && (value.archived === undefined || typeof value.archived === 'boolean')
  && (value.mainConversationId === undefined || (Number.isSafeInteger(value.mainConversationId) && Number(value.mainConversationId) > 0))

interface GroupDirectory {
  groups: ReadonlyMap<string, ConversationGroup>
  byConversation: ReadonlyMap<number, ConversationGroup>
}

// A single immutable document snapshot is shared by the sidebar, drafts and tab labels.
const directories = new WeakMap<object, GroupDirectory>()
export function readGroupDirectory(doc: unknown): GroupDirectory | undefined {
  if (!isRecord(doc) || !Number.isFinite(doc.revision) || !Array.isArray(doc.groups) || !isRecord(doc.byConversation)) return
  const cached = directories.get(doc)
  if (cached) return cached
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
  const directory = { groups, byConversation }
  directories.set(doc, directory)
  return directory
}

export function draftGroup(scope: DraftScope, items: ReadonlyArray<{ pluginId: string; spec: SidebarItemSpec }>, getDoc: (key: string) => unknown) {
  for (const { pluginId, spec } of items) {
    const doc = spec.conversationGroups?.doc
    if (pluginId !== scope.pluginId || !doc) continue
    const group = readGroupDirectory(getDoc(`${pluginId}/${doc}`))?.groups.get(scope.id)
    if (group) return group
  }
}
