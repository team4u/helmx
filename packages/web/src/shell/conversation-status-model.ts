import type { ConversationSummary, Profile, SkillSummary } from '@helmx/protocol/browser'
import { isProfileOwnerActive, isSkillOwnerActive } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { isPluginSummaryActive, type PluginActivityLike } from '../lib/live-state.js'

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
