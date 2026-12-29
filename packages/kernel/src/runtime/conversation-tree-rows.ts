import { hash } from 'node:crypto'
import { CONVERSATION_TREE_BUCKETS, type ConversationTracking, type ConversationTreeQueryResult } from '@helmx/protocol'

export type Position = readonly [bucket: number, unpinned: number, ...keys: number[]]
export function comparePosition(a: Position, b: Position): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!
  return 0
}

type Group = ConversationTreeQueryResult['groups'][number]
const followStates = [undefined, 'open', 'resolved'] as const

// Bound temporary strings without retaining one native hash context per project.
export function extendRevision(previous: string, part: string) {
  const value = previous + part
  return value.length < 4096 ? value : hash('sha256', value, 'base64url')
}

// Roots arrive in descending (createdAt, id) order, with their matching children already sorted.
// Partitioning by bucket and pin preserves that order. Only search pages need child columns.
export class ConversationTreeRows {
  readonly group: Group
  private readonly partitions: number[][] = []
  private order = ''
  private projection = ''
  private lastRoot?: number

  constructor(group: Omit<Group, 'count'>, public first: Position, private readonly width: 2 | 4) {
    this.group = { ...group, count: 0 }
  }

  append(position: Position, rootId: number, tracking: ConversationTracking | undefined, projection: string,
    childId?: number, background?: boolean) {
    const partition = position[0] * 2 + position[1]
    const entries = this.partitions[partition] ??= []
    entries.push(childId ?? rootId, followStates.indexOf(tracking))
    if (this.width === 4) entries.push(rootId, Number(!!background))
    if (comparePosition(position, this.first) < 0) this.first = position
    this.group.count++
    if (!childId && CONVERSATION_TREE_BUCKETS[position[0]] === 'unread_done') {
      this.group.unreadRootCount = (this.group.unreadRootCount ?? 0) + 1
    }
    this.order = extendRevision(this.order, `\n${position.join(',')}`)
    if (this.lastRoot !== rootId) {
      this.lastRoot = rootId
      this.projection = extendRevision(this.projection, projection)
    }
    if (background) this.projection = extendRevision(this.projection, `+${childId}`)
  }

  finish() {
    const order = hash('sha256', this.order, 'base64url')
    this.group.projectionRevision = hash('sha256', this.projection + order, 'base64url')
    this.order = this.projection = ''
    return { order, bytes: this.group.count * this.width * 8 }
  }

  findRow(id: number): number {
    let index = 0
    for (const entries of this.partitions) {
      if (!entries) continue
      for (let i = 0; i < entries.length; i += this.width, index++) if (entries[i] === id) return index
    }
    return -1
  }

  at(index: number) {
    let offset = index * this.width
    for (const [partition, entries] of this.partitions.entries()) {
      if (!entries) continue
      if (offset >= entries.length) { offset -= entries.length; continue }
      const rowId = entries[offset]!
      return { rowId, rootId: this.width === 4 ? entries[offset + 2]! : rowId,
        bucket: CONVERSATION_TREE_BUCKETS[Math.floor(partition / 2)]!, tracking: followStates[entries[offset + 1]!],
        childBackgroundActive: this.width === 4 && entries[offset + 3] ? true as const : undefined }
    }
    throw new RangeError(`Conversation row ${index} outside index`)
  }
}
