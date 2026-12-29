import type { AskSpec, ConversationSummary, Profile, SkillSummary } from '@helmx/protocol/browser'
import { type CONVERSATION_ACTIVITY_BUCKETS, hasUnreadConversationResult, isProfileOwnerActive, isSkillOwnerActive } from '@helmx/protocol/browser'
import { STATUS_LIGHT_PRIORITY } from '@helmx/ui'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { isPluginSummaryActive, type PluginActivityLike } from '../lib/live-state.js'

// Only mixed workspace indicators apply conversation priority. Screen-specific signals keep their own ordering.
export const ACTIVITY_PRIORITY = { ...STATUS_LIGHT_PRIORITY, working: 4, background: 3, done: 2 }

export function conversationTone(bucket: (typeof CONVERSATION_ACTIVITY_BUCKETS)[number], failed = false) {
  switch (bucket) {
    case 'needs_attention': return failed ? 'failed' : 'blocked'
    case 'running': return 'working'
    case 'unread_done': return 'done'
    case 'idle': return null
  }
}

export const unreadCompletion = (conv: ConversationSummary, viewed?: ReadonlySet<number>) =>
  hasUnreadConversationResult(conv) && !viewed?.has(conv.id)

export type PendingRequests = ReadonlyMap<number, readonly AskSpec[]>

export const isWaitingForUser = (conv: ConversationSummary) => conv.status === 'blocked' || conv.pendingAskCount > 0

export const byRecency = (a: ConversationSummary, b: ConversationSummary) => b.updatedAt - a.updatedAt || b.id - a.id

export interface ConversationBackgroundActivity {
  active: boolean
  summary: string
}

export type ConversationBackgroundIndex = ReadonlyMap<number, ConversationBackgroundActivity>

// Store snapshots support identity checks. Standalone model inputs also accept
// caller-owned Maps whose contents can change between projections.
const immutableIndexes = new WeakSet<ConversationBackgroundIndex>()
export function publishBackgroundIndex(index: ConversationBackgroundIndex): ConversationBackgroundIndex {
  immutableIndexes.add(index)
  return index
}
export const isPublishedBackgroundIndex = (index: ConversationBackgroundIndex) => immutableIndexes.has(index)

type ConversationLinks = ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId'>>
const childIndexes = new WeakMap<ConversationLinks, Map<number, number[]>>()

// Set iteration visits newly added children in breadth-first order, even for overlapping roots or cycles.
export function conversationSubtreeIds(conversations: ConversationLinks, roots: Iterable<number>, immutable = false): Set<number> {
  let children = immutable && childIndexes.get(conversations)
  if (!children) {
    children = new Map<number, number[]>()
    for (const { id, parentConversationId } of conversations) {
      if (parentConversationId === undefined) continue
      const siblings = children.get(parentConversationId)
      if (siblings) siblings.push(id)
      else children.set(parentConversationId, [id])
    }
    if (immutable) childIndexes.set(conversations, children)
  }
  const ids = new Set(roots)
  for (const id of ids) for (const child of children.get(id) ?? []) ids.add(child)
  return ids
}

export const collectEnabledPluginIds = (plugins: ReadonlyArray<{ id: string } & PluginActivityLike>): Set<string> =>
  new Set(plugins.filter((p) => isPluginSummaryActive(p)).map((p) => p.id))

export const isProfileVisible = (profile: Profile, enabledPluginIds: ReadonlySet<string>): boolean =>
  isProfileOwnerActive(profile.managedByPlugin, enabledPluginIds)

export const isHumanSelectableProfile = (profile: Profile, enabledPluginIds: ReadonlySet<string>): boolean =>
  isProfileVisible(profile, enabledPluginIds)

export const isSkillVisible = (skill: SkillSummary, enabledPluginIds: ReadonlySet<string>): boolean =>
  isSkillOwnerActive(skill.managedByPlugin, enabledPluginIds)

const STATUS_LABEL_KEYS = {
  working: 'status.running',
  blocked: 'status.awaitingConfirmation',
  done: 'status.completed',
  idle: 'status.idle',
  error: 'status.error',
} as const

export const conversationStatusLabel = (status: ConversationSummary['status'], t: WebMessageTranslator): string =>
  status in STATUS_LABEL_KEYS ? t(STATUS_LABEL_KEYS[status]) : status

export function conversationStatusTooltip(
  status: ConversationSummary['status'],
  lastError: string | undefined,
  t: WebMessageTranslator,
): string {
  const base = conversationStatusLabel(status, t)
  if (status === 'error' && lastError?.trim()) return `${base}: ${lastError.trim()}`
  return base
}
