import { CONVERSATION_TREE_BUCKETS, type ConversationTracking, type ConversationTreeBucket } from '@helmx/protocol'

export type Position = readonly [number, number, number, number, number, number, number]
export function comparePosition(a: Position, b: Position): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!
  return 0
}

// The store already provides (createdAt, id) descending. Splitting that stream by bucket and pin
// preserves the complete cursor order without sorting or retaining a JS object for every root.
// Search hits add root ID, child rank, creation time and background flag. The rest of the
// projection is shared by every match on the same root, including its attention list.
const followStates = [undefined, 'open', 'resolved'] as const
interface Partition { rank: number; unpinned: number; entries: number[] }
type Detail = { rowId: number; position: Position; attentionIds?: number[] }

export class ConversationTreeRows<T extends Detail> {
  private partitions?: Partition[]
  private details?: Map<number, T>
  private current?: Partition
  length = 0
  estimatedBytes = 0

  constructor(private readonly width: 3 | 7 = 3) {}

  append(position: Position, tracking?: ConversationTracking, detail?: T, childBackground?: boolean) {
    const [rank, unpinned, created, id] = position
    const rootId = detail?.rowId ?? -id
    const rowId = position[6] ? -position[6] : rootId
    const follow = followStates.indexOf(tracking)
    let part = this.current
    if (!part || part.rank !== rank || part.unpinned !== unpinned) {
      part = this.partitions?.find(p => p.rank === rank && p.unpinned === unpinned)
    }
    if (part) part.entries.push(rowId, created, follow)
    else {
      part = { rank, unpinned, entries: [rowId, created, follow] }
      if (!this.partitions) this.partitions = [part]
      else {
        this.partitions.push(part)
        this.partitions.sort((a, b) => a.rank - b.rank || a.unpinned - b.unpinned)
      }
    }
    this.current = part
    if (this.width === 7) part.entries.push(rootId, position[4], position[5], Number(!!childBackground))
    this.estimatedBytes += this.width * 8
    if (detail && !this.details?.has(rootId)) {
      this.details ??= new Map()
      this.details.set(rootId, detail)
      this.estimatedBytes += 384 + (detail.attentionIds?.length ?? 0) * 8
    }
    this.length++
  }

  findRow(id: number): number {
    let index = 0
    for (const { entries } of this.partitions ?? []) {
      for (let i = 0; i < entries.length; i += this.width, index++) if (entries[i] === id) return index
    }
    return -1
  }

  at(index: number): { rowId: number; position: Position; bucket: ConversationTreeBucket; tracking?: ConversationTracking; detail?: T; childBackgroundActive?: true } {
    let offset = index * this.width
    for (const { rank, unpinned, entries } of this.partitions ?? []) {
      if (offset >= entries.length) { offset -= entries.length; continue }
      const rowId = entries[offset]!
      const rootId = this.width === 7 ? entries[offset + 3]! : rowId
      const detail = this.details?.get(rootId)
      return { rowId, bucket: CONVERSATION_TREE_BUCKETS[rank]!, tracking: followStates[entries[offset + 2]!], detail,
        childBackgroundActive: this.width === 7 && entries[offset + 6] ? true : undefined,
        position: rowId !== rootId ? [rank, unpinned, entries[offset + 1]!, -rootId, entries[offset + 4]!, entries[offset + 5]!, -rowId]
          : detail?.position ?? [rank, unpinned, entries[offset + 1]!, -rowId, 0, 0, 0] }
    }
    throw new RangeError(`Conversation row ${index} outside index`)
  }

  seek(position: Position, inclusive: boolean) {
    let lo = 0, hi = this.length
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2)
      const cmp = comparePosition(this.at(mid).position, position)
      if (cmp < 0 || (inclusive && cmp === 0)) lo = mid + 1
      else hi = mid
    }
    return lo
  }
}
