import type { ConversationSummary, Profile } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import type { PluginActivityLike } from '../../lib/live-state.js'
import type { ResolvedTarget } from '../../lib/types.js'
import type { ConversationBackgroundIndex } from '../../shell/conversation-status-model.js'
import { buildOverviewCards, filterOverviewCards, overviewBucketCounts, type OverviewCard } from '../../overview/overview-model.js'

export const PROFILE_ACTIVITY_RECENT_LIMIT = 5

export interface ProfileActivityView {
  needsAttentionCount: number
  workingCount: number
  totalCount: number
  recentCards: OverviewCard[]
}

const bucketRank = (bucket: OverviewCard['bucket']): number =>
  bucket === 'needs_attention' ? 0 : bucket === 'running' ? 1 : 2

export function buildProfileActivityView(input: {
  profileId: string
  conversations: ReadonlyArray<ConversationSummary>
  background: ConversationBackgroundIndex
  profiles: ReadonlyArray<Profile>
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>
  t: WebMessageTranslator
  limit?: number
}): ProfileActivityView {
  const profileId = input.profileId.trim()
  if (profileId === '') return { needsAttentionCount: 0, workingCount: 0, totalCount: 0, recentCards: [] }
  const allCards = buildOverviewCards(input)
  const counts = overviewBucketCounts(allCards, { profileId, source: 'all' })
  const recentCards = filterOverviewCards(allCards, { bucket: 'all', profileId, nodeId: '', source: 'all' })
    .sort(
      (a, b) =>
        bucketRank(a.bucket) - bucketRank(b.bucket) ||
        b.root.updatedAt - a.root.updatedAt ||
        b.root.createdAt - a.root.createdAt ||
        b.root.id - a.root.id,
    )
    .slice(0, input.limit ?? PROFILE_ACTIVITY_RECENT_LIMIT)
  return { needsAttentionCount: counts.needs_attention, workingCount: counts.running, totalCount: counts.all, recentCards }
}

export function buildProfileOverviewTarget(profileId: string): Extract<ResolvedTarget, { kind: 'overview' }> {
  return { kind: 'overview', params: { profile: profileId.trim(), source: 'all' } }
}
