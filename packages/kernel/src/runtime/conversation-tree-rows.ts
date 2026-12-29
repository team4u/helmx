import { CONVERSATION_TREE_BUCKETS, type ConversationTracking, type ConversationTreeBucket } from '@helmx/protocol'

export type Position = readonly [number, number, number, number, number, number, number]
export function comparePosition(a: Position, b: Position): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!
  return 0
}

// The store already provides (createdAt, id) descending. Splitting that stream by bucket and pin
// preserves the complete cursor order without sorting or retaining a JS object for every root.
const WIDTH = 3
const followStates = [undefined, 'open', 'resolved'] as const
interface Partition { rank: number; unpinned: number; entries: number[] }
type Detail = { rowId: number; position: Position; attentionIds?: number[] }

export class ConversationTreeRows<T extends Detail> {
  private readonly partitions: Partition[] = []
  private details?: Map<number, T>
  private current?: Partition
  length = 0
  estimatedBytes = 0

  append(position: Position, tracking?: ConversationTracking, detail?: T) {
    const [rank, unpinned, created, id] = position
    let part = this.current
    if (!part || part.rank !== rank || part.unpinned !== unpinned) {
      part = this.partitions.find(p => p.rank === rank && p.unpinned === unpinned)
      if (!part) {
        part = { rank, unpinned, entries: [] }
        this.partitions.push(part)
        this.partitions.sort((a, b) => a.rank - b.rank || a.unpinned - b.unpinned)
      }
      this.current = part
    }
    const rowId = detail?.rowId ?? -id
    part.entries.push(rowId, created, followStates.indexOf(tracking))
    this.estimatedBytes += WIDTH * 8
    if (detail) {
      this.details ??= new Map()
      this.details.set(rowId, detail)
      this.estimatedBytes += 384 + (detail.attentionIds?.length ?? 0) * 8
    }
    this.length++
  }

  findRow(id: number): number {
    let index = 0
    for (const { entries } of this.partitions) {
      for (let i = 0; i < entries.length; i += WIDTH, index++) if (entries[i] === id) return index
    }
    return -1
  }

  at(index: number): { rowId: number; position: Position; bucket: ConversationTreeBucket; tracking?: ConversationTracking; detail?: T } {
    let offset = index * WIDTH
    for (const { rank, unpinned, entries } of this.partitions) {
      if (offset >= entries.length) { offset -= entries.length; continue }
      const rowId = entries[offset]!
      const detail = this.details?.get(rowId)
      return { rowId, bucket: CONVERSATION_TREE_BUCKETS[rank]!, tracking: followStates[entries[offset + 2]!], detail,
        position: detail?.position ?? [rank, unpinned, entries[offset + 1]!, -rowId, 0, 0, 0] }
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
