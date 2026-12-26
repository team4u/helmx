/**
 * Shared reachability helpers for conversation lineage (fork chains + parent/owner edges).
 *
 * Runtime artifact GC and boot-time durable tombstone GC both need the complete closure.
 * Only attachment access checks bound the depth and stop on finding a particular target.
 */

type ParentsOf = (id: number) => Iterable<number | undefined>

/** Breadth first so bounded authorization always uses the shortest path, even across a fork diamond. */
export function collectReachableConversationIds(
  roots: Iterable<number | undefined>, parentsOf: ParentsOf,
  { maxDepth = Infinity, exclude, target }: { maxDepth?: number; exclude?: number; target?: number } = {},
): Set<number> {
  const seen = new Set<number>()
  const queue: number[] = []
  const enqueue = (id: number | undefined) => {
    if (id === undefined || id === exclude || !Number.isSafeInteger(id) || id <= 0 || seen.has(id)) return
    seen.add(id)
    queue.push(id)
  }
  for (const id of roots) enqueue(id)
  for (let start = 0, depth = 0; start < queue.length; depth++) {
    const end = queue.length
    while (start < end) {
      const id = queue[start++]!
      if (target !== undefined && seen.has(target)) return seen
      if (depth < maxDepth) for (const parent of parentsOf(id)) enqueue(parent)
    }
  }
  return seen
}

/** Never traverse back through the conversation being deleted. */
export function collectReclaimableTombstonedIds(
  startId: number, initialSeeds: Iterable<number | undefined>, parentsOf: ParentsOf,
  isDeleted: (id: number) => boolean, retained: ReadonlySet<number>,
): number[] {
  return [...collectReachableConversationIds(initialSeeds, parentsOf, { exclude: startId })].filter(id => isDeleted(id) && !retained.has(id))
}
