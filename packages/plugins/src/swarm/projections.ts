/**
 * builtin:swarm derived projections (single source of truth: groupsById):
 * - public doc `index` (active workers + bounded group summaries);
 * - session doc `board-state` (keyed by coordinatorConversationId, lightweight state without post bodies, digest-deduped);
 * - public doc `board-badges` (per-conversation badge lookup).
 */
import {
  MAX_INDEX_CLOSED_GROUPS, toGroupSummary,
  type BoardBadgeEntry, type BoardBadgesDoc, type BoardPost, type CollabGroupRecord,
  type GroupMemberState, type MemberLiveSnapshot, type SwarmCoordinator, type SwarmWorkerPointer,
} from './contracts.js'
import { isWorkerBusy } from './actions-group.js'
import { synthesizeBoardState } from './board-router.js'

export interface ProjectionPorts {
  readonly getCoordinator: () => SwarmCoordinator; readonly isStopping: () => boolean
  readonly getActiveGroups: () => Iterable<CollabGroupRecord>
  readonly getRecentClosedGroups: (limit: number) => CollabGroupRecord[]
  readonly getPosts: (groupId: string) => readonly BoardPost[] | undefined
  readonly getArchivedMembers?: (group: CollabGroupRecord) => { members: GroupMemberState[]; next?: number }
  readonly resolveMemberLive: (member: GroupMemberState) => MemberLiveSnapshot
}

export interface BoardProjections {
  syncIndex(): void; syncProjections(): void; syncCoordinatorProjection(coordinatorConversationId: number): void
  reset(): void; forgetCoordinator(conversationId: number): void
}

function pickPreferredGroup(existing: CollabGroupRecord | undefined, candidate: CollabGroupRecord): CollabGroupRecord {
  if (existing === undefined) return candidate
  if (existing.status !== candidate.status) return candidate.status === 'active' ? candidate : existing
  if (candidate.updatedAt !== existing.updatedAt) return candidate.updatedAt > existing.updatedAt ? candidate : existing
  return candidate.createdAt > existing.createdAt ? candidate : existing
}

export function createBoardProjections(ports: ProjectionPorts): BoardProjections {
  const writtenViewDigests = new Map<number, string>()
  const cachedBadgesByCoord = new Map<number, Record<string, BoardBadgeEntry>>()
  let writtenIndexJson = '', writtenBadgesJson = ''

  const flushBadgesDoc = (coord: SwarmCoordinator): void => {
    const byConversation: BoardBadgesDoc['byConversation'] = {}
    for (const entries of cachedBadgesByCoord.values()) Object.assign(byConversation, entries)
    const nextJson = JSON.stringify(byConversation)
    if (nextJson !== writtenBadgesJson) { coord.getDocs().boardBadges.set({ byConversation }); writtenBadgesJson = nextJson }
  }

  const clearCoordinatorSlot = (coordId: number, coord: SwarmCoordinator, hasConv: boolean): void => {
    if (writtenViewDigests.has(coordId) && hasConv) coord.getDocs().boardState.set(coordId, null)
    writtenViewDigests.delete(coordId)
    cachedBadgesByCoord.delete(coordId)
  }

  const projectSingleCoordinator = (coordId: number, group: CollabGroupRecord | undefined, coord: SwarmCoordinator): void => {
    const coordConv = coord.readConversationOrUndefined(coordId)
    const posts = group !== undefined ? ports.getPosts(group.id) : undefined
    if (group === undefined || posts === undefined) { clearCoordinatorSlot(coordId, coord, coordConv !== undefined); return }

    const archive = ports.getArchivedMembers?.(group)
    const { state, badge } = synthesizeBoardState({
      // Wakeup and settlement can change the activity capability without changing worker status.
      isBusy: (member, status) => isWorkerBusy(coord, member, status, group.id),
      group, posts, archivedMembers: archive?.members, nextArchivedBefore: archive?.next, maxWorkersPerGroup: coord.getConfig().maxWorkersPerGroup, resolveMemberLive: ports.resolveMemberLive,
    })

    if (coordConv !== undefined && !group.coordinatorDetached) {
      const digest = JSON.stringify(state)
      if (writtenViewDigests.get(coordId) !== digest) {
        coord.getDocs().boardState.set(coordId, state)
        writtenViewDigests.set(coordId, digest)
      }
    } else writtenViewDigests.delete(coordId)

    if (group.status === 'active') {
      const slice: Record<string, BoardBadgeEntry> = {}
      if (coordConv !== undefined && !group.coordinatorDetached) slice[String(coordId)] = badge
      for (const m of group.members) if (m.lifecycle === 'active' && coord.readConversationOrUndefined(m.conversationId) !== undefined) slice[String(m.conversationId)] = badge
      if (Object.keys(slice).length > 0) cachedBadgesByCoord.set(coordId, slice)
      else cachedBadgesByCoord.delete(coordId)
    } else cachedBadgesByCoord.delete(coordId)
  }

  return {
    syncIndex() {
      const coord = ports.getCoordinator()
      if (ports.isStopping() || coord.isShutdown()) return
      const activeGroups = [...ports.getActiveGroups()].sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      const closedGroups = ports.getRecentClosedGroups(MAX_INDEX_CLOSED_GROUPS).sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      const workers: SwarmWorkerPointer[] = activeGroups.flatMap((g) =>
        g.members.filter((m) => m.lifecycle === 'active').map((m) => ({
          conversationId: m.conversationId, coordinatorConversationId: g.coordinatorConversationId, profileId: m.profileId,
          groupId: g.id, name: m.name, createdAt: m.createdAt,
        })),
      )
      const nextIndex = { workers, groups: [...activeGroups, ...closedGroups].map(toGroupSummary) }
      const nextJson = JSON.stringify(nextIndex)
      if (nextJson !== writtenIndexJson) { coord.writeIndex(nextIndex); writtenIndexJson = nextJson }
    },

    syncProjections() {
      const coord = ports.getCoordinator()
      if (ports.isStopping() || coord.isShutdown()) return
      const targetByCoord = new Map<number, CollabGroupRecord>()
      for (const g of ports.getActiveGroups()) targetByCoord.set(g.coordinatorConversationId, pickPreferredGroup(targetByCoord.get(g.coordinatorConversationId), g))
      for (const [coordId, group] of targetByCoord) projectSingleCoordinator(coordId, group, coord)
      for (const coordId of new Set([...writtenViewDigests.keys(), ...cachedBadgesByCoord.keys()])) {
        if (!targetByCoord.has(coordId)) projectSingleCoordinator(coordId, undefined, coord)
      }
      flushBadgesDoc(coord)
    },

    syncCoordinatorProjection(coordinatorConversationId: number) {
      const coord = ports.getCoordinator()
      if (ports.isStopping() || coord.isShutdown()) return
      let target: CollabGroupRecord | undefined
      for (const g of ports.getActiveGroups()) if (g.coordinatorConversationId === coordinatorConversationId) target = pickPreferredGroup(target, g)
      projectSingleCoordinator(coordinatorConversationId, target, coord)
      flushBadgesDoc(coord)
    },

    reset() { writtenViewDigests.clear(); cachedBadgesByCoord.clear(); writtenIndexJson = ''; writtenBadgesJson = '' },
    forgetCoordinator(conversationId: number) { writtenViewDigests.delete(conversationId) },
  }
}
