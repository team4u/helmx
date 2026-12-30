import { compareConversationRecency, type ConversationSummary } from './conversation.js'
import { parseNavigationTarget } from './navigation-target.js'
import { DEFAULT_PROFILE_ID } from './profile-validation.js'
import { ARCHIVED_TAG, type PluginUiContribution } from './ui.js'

export const RECENT_CONVERSATION_ROOTS = 64

type Candidate = Pick<ConversationSummary, 'id' | 'parentConversationId' | 'ownedBy' | 'profileId' | 'pinned' | 'unread' | 'updatedAt' | 'createdAt' | 'touchedAt'> & {
  tags: readonly string[]
}

export function conversationWorkingSetTargets(ui: readonly PluginUiContribution[]) {
  const ids = new Set<number>(), profiles = new Set<string>(), tags = new Set<string>()
  for (const { spec } of ui) {
    if (!spec || typeof spec !== 'object' || !('target' in spec) || typeof spec.target !== 'string') continue
    const target = parseNavigationTarget(spec.target)
    if (target?.kind === 'conversation') ids.add(target.conversationId)
    if (target?.kind === 'conversation_profile') profiles.add(target.profileId)
    if (target?.kind === 'conversation_tag') tags.add(target.tag)
  }
  return { ids, profiles, tags }
}

const newest = (a: Candidate, b: Candidate) => a.updatedAt - b.updatedAt || a.id - b.id
const priority = (a: Candidate, b: Candidate) => Number(!!a.pinned) - Number(!!b.pinned) || newest(a, b)

/** Runtime update order still resolves navigation targets. Only exchanges rank the recent roots. */
export function selectConversationWorkingSet<T extends Candidate>({ ordered, read, required, isActive, inDefaultGroup, targets }: {
  ordered: Iterable<T>
  read: (id: number) => T | undefined
  required: Iterable<number>
  targets: ReturnType<typeof conversationWorkingSetTargets>
  isActive: (conversation: T) => boolean
  inDefaultGroup: (conversation: T) => boolean
}): Set<number> {
  const ids = new Set<number>()
  const retain = (conversation: T) => {
    let candidate: T | undefined = conversation
    while (candidate && !ids.has(candidate.id)) {
      ids.add(candidate.id)
      const parent: number | undefined = candidate.parentConversationId
      candidate = parent === undefined ? undefined : read(parent)
    }
  }
  for (const id of new Set([...required, ...targets.ids])) {
    const conversation = read(id)
    if (conversation) retain(conversation)
  }
  const recent: T[] = []
  let assistant: T | undefined
  const profileTargets = new Map<string, T>(), tagTargets = new Map<string, T>()
  for (const conversation of ordered) {
    const { profileId, tags, parentConversationId } = conversation
    if (targets.profiles.has(profileId)) {
      const previous = profileTargets.get(profileId)
      if (!previous || (Number(previous.parentConversationId !== undefined) - Number(parentConversationId !== undefined) || priority(conversation, previous)) > 0) {
        profileTargets.set(profileId, conversation)
      }
    }
    if (targets.tags.size) for (const tag of tags) if (targets.tags.has(tag)) {
      const previous = tagTargets.get(tag)
      if (!previous || priority(conversation, previous) > 0) tagTargets.set(tag, conversation)
    }
    if (isActive(conversation)) { retain(conversation); continue }
    if (conversation.tags.includes(ARCHIVED_TAG)) continue
    const humanRoot = conversation.parentConversationId === undefined && conversation.ownedBy !== 'helmx'
    if (conversation.pinned || humanRoot && conversation.unread) retain(conversation)
    if (!humanRoot) continue
    if (!conversation.pinned && !conversation.unread && (recent.length < RECENT_CONVERSATION_ROOTS ||
        compareConversationRecency(conversation, recent[recent.length - 1]!) < 0)) {
      let i = recent.length
      while (i && compareConversationRecency(conversation, recent[i - 1]!) < 0) i--
      recent.splice(i, 0, conversation)
      if (recent.length > RECENT_CONVERSATION_ROOTS) recent.pop()
    }
    // The assistant shortcut resolves independently of the global recent list and pin order.
    if (profileId === DEFAULT_PROFILE_ID && (!assistant || newest(conversation, assistant) > 0) && inDefaultGroup(conversation)) {
      assistant = conversation
    }
  }
  for (const conversation of recent) retain(conversation)
  if (assistant) retain(assistant)
  for (const target of profileTargets.values()) retain(target)
  for (const target of tagTargets.values()) retain(target)
  return ids
}
