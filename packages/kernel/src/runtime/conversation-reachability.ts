/**
 * Shared reachability helpers for conversation lineage (fork chains + parent/owner edges).
 *
 * Used identically by runtime artifact GC (`ConversationLifecycleService`) and boot-time durable
 * tombstone GC (`purgeUnreferencedTombstones`) so both paths share one unbounded graph traversal
 * with zero depth truncation.
 */

function isPositiveSafeId(id: number | undefined): id is number {
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0
}

/**
 * Compute the full upward closure of conversation IDs reachable from `roots` along `parentsOf`.
 * Cycle-safe via `retained` set with no depth cap.
 */
export function collectReachableConversationIds(
  roots: Iterable<number>,
  parentsOf: (id: number) => Iterable<number | undefined>,
): Set<number> {
  const retained = new Set<number>()
  const queue: number[] = []
  for (const root of roots) {
    if (!isPositiveSafeId(root) || retained.has(root)) continue
    retained.add(root)
    queue.push(root)
  }
  for (let i = 0; i < queue.length; i += 1) {
    const id = queue[i]!
    for (const parent of parentsOf(id)) {
      if (!isPositiveSafeId(parent) || retained.has(parent)) continue
      retained.add(parent)
      queue.push(parent)
    }
  }
  return retained
}

/**
 * Walk ancestors upward from `initialSeeds` (excluding `startId`) and collect every tombstoned
 * ancestor that is no longer retained by any live conversation. Cycle-safe with no depth cap.
 */
export function collectReclaimableTombstonedIds(
  startId: number,
  initialSeeds: Iterable<number | undefined>,
  parentsOf: (id: number) => Iterable<number | undefined>,
  isDeleted: (id: number) => boolean,
  retained: ReadonlySet<number>,
): number[] {
  const visited = new Set<number>([startId])
  const queue: number[] = []
  const reclaimable: number[] = []
  for (const seed of initialSeeds) {
    if (!isPositiveSafeId(seed) || visited.has(seed)) continue
    visited.add(seed)
    queue.push(seed)
  }
  for (let i = 0; i < queue.length; i += 1) {
    const id = queue[i]!
    if (isDeleted(id) && !retained.has(id)) {
      reclaimable.push(id)
    }
    for (const parent of parentsOf(id)) {
      if (!isPositiveSafeId(parent) || visited.has(parent)) continue
      visited.add(parent)
      queue.push(parent)
    }
  }
  return reclaimable
}
