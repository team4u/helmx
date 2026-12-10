/**
 * Pure projection model for the Profile Detail drawer Activity section:
 * reuses `overview-model` (`buildOverviewCards`, `filterOverviewCards`, `overviewBucketCounts`)
 * as the single source of truth for root conversation trees, status buckets, and honest counts.
 */
import type { ConversationSummary, Profile } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import type { PluginActivityLike } from '../../lib/live-state.js'
import type { ResolvedTarget } from '../../lib/types.js'
import type { ConversationBackgroundIndex } from '../../shell/conversation-status-model.js'
import {
  buildOverviewCards,
  filterOverviewCards,
  overviewBucketCounts,
  type OverviewCard,
} from '../../overview/overview-model.js'

/** Maximum number of recent root conversations listed inside the Profile Detail drawer. */
export const PROFILE_ACTIVITY_RECENT_LIMIT = 5

export interface ProfileActivityView {
  needsAttentionCount: number
  workingCount: number
  totalCount: number
  recentCards: OverviewCard[]
}

function profileActivityBucketRank(bucket: OverviewCard['bucket']): number {
  if (bucket === 'needs_attention') return 0
  if (bucket === 'running') return 1
  return 2
}

/**
 * Derive honest live counts (`needs_attention`, `working`, `total`) and prioritized recent root
 * conversations for a single Profile (`needs_attention` > `running` > newest).
 */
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
  if (profileId === '') {
    return { needsAttentionCount: 0, workingCount: 0, totalCount: 0, recentCards: [] }
  }
  const allCards = buildOverviewCards({
    conversations: input.conversations,
    background: input.background,
    profiles: input.profiles,
    plugins: input.plugins,
    t: input.t,
  })
  const counts = overviewBucketCounts(allCards, { profileId, source: 'all' })
  const scoped = filterOverviewCards(allCards, {
    bucket: 'all',
    profileId,
    nodeId: '',
    source: 'all',
  })
  const limit = input.limit ?? PROFILE_ACTIVITY_RECENT_LIMIT
  const recentCards = [...scoped]
    .sort(
      (a, b) =>
        profileActivityBucketRank(a.bucket) - profileActivityBucketRank(b.bucket) ||
        b.root.updatedAt - a.root.updatedAt ||
        b.root.createdAt - a.root.createdAt ||
        b.root.id - a.root.id,
    )
    .slice(0, limit)

  return {
    needsAttentionCount: counts.needs_attention,
    workingCount: counts.running,
    totalCount: counts.all,
    recentCards,
  }
}

/**
 * Build the single-Hash navigation target to `#/overview` pre-filtered to `profileId`
 * across both human and automated runs (`sp.profile=<id>&sp.source=all`).
 */
export function buildProfileOverviewTarget(profileId: string): Extract<ResolvedTarget, { kind: 'overview' }> {
  return {
    kind: 'overview',
    params: {
      profile: profileId.trim(),
      source: 'all',
    },
  }
}
