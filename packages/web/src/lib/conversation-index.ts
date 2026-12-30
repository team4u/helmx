import { sameJsonValue, type ConversationSummary } from '@helmx/protocol/browser'

type Catalog = readonly ConversationSummary[]
export const compareSummaries = (a: ConversationSummary, b: ConversationSummary) =>
  Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt || b.id - a.id

export function lowerBound<T>(values: readonly T[], value: T, compare: (a: T, b: T) => number): number {
  let lo = 0, hi = values.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (compare(values[mid]!, value) < 0) lo = mid + 1
    else hi = mid
  }
  return lo
}

// Live summaries are immutable. Copy just one ID bucket on an event, keeping old
// Zustand snapshots readable. Iteration still follows the public catalog order.
const BUCKETS = 128
class SummaryIndex implements ReadonlyMap<number, ConversationSummary> {
  private readonly buckets: Map<number, ConversationSummary>[]
  readonly sorted: boolean
  constructor(private readonly list: Catalog, change?: { index: SummaryIndex; id: number; next?: ConversationSummary }) {
    if (change) {
      const { index, id, next } = change
      const slot = id & (BUCKETS - 1)
      this.buckets = index.buckets.slice()
      const bucket = new Map(this.buckets[slot])
      if (next) bucket.set(id, next)
      else bucket.delete(id)
      this.buckets[slot] = bucket
      this.sorted = true
      return
    }
    this.buckets = Array.from({ length: BUCKETS }, () => new Map())
    this.sorted = true
    let last: ConversationSummary | undefined
    for (const item of list) {
      this.buckets[item.id & (BUCKETS - 1)]!.set(item.id, item)
      if (last && compareSummaries(last, item) > 0) this.sorted = false
      last = item
    }
  }
  get size() { return this.list.length }
  get(id: number) { return this.buckets[id & (BUCKETS - 1)]!.get(id) }
  has(id: number) { return this.get(id) !== undefined }
  *keys(): MapIterator<number> { for (const c of this.list) yield c.id }
  values() { return this.list.values() }
  *entries(): MapIterator<[number, ConversationSummary]> { for (const c of this.list) yield [c.id, c] as [number, ConversationSummary] }
  [Symbol.iterator]() { return this.entries() }
  forEach(cb: (value: ConversationSummary, key: number, map: ReadonlyMap<number, ConversationSummary>) => void, thisArg?: unknown) {
    for (const c of this.list) cb.call(thisArg, c, c.id, this)
  }
}

const indexes = new WeakMap<Catalog, SummaryIndex>()
export function conversationIndex(list: Catalog): SummaryIndex {
  let index = indexes.get(list)
  if (!index) indexes.set(list, index = new SummaryIndex(list))
  return index
}

// Never form a strong chain of previous catalogs across streaming events.
export interface SummaryChange {
  readonly from: WeakRef<Catalog>
  readonly before?: ConversationSummary
  readonly after?: ConversationSummary
}
const changes = new WeakMap<Catalog, SummaryChange>()
export const summaryChange = (list: Catalog) => changes.get(list)

export function changeSummary(list: ConversationSummary[], id: number, after?: ConversationSummary): ConversationSummary[] {
  const index = conversationIndex(list)
  const before = index.get(id)
  if (!before && !after) return list
  if (index.sorted && sameJsonValue(before, after)) return list
  const next = list.slice()
  if (!index.sorted) next.sort(compareSummaries)
  if (before) next.splice(lowerBound(next, before, compareSummaries), 1)
  if (after) next.splice(lowerBound(next, after, compareSummaries), 0, after)
  indexes.set(next, new SummaryIndex(next, { index, id, next: after }))
  changes.set(next, { from: new WeakRef(list), before, after })
  return next
}

// Token counts belong to the composer. Lists need compaction, every version field and all other summary facts.
export function sameListSummary(a: ConversationSummary, b: ConversationSummary) {
  if (a === b) return true
  if ((a.contextUsage?.compacting === true) !== (b.contextUsage?.compacting === true)) return false
  return sameJsonValue(a, { ...b, contextUsage: a.contextUsage })
}

export function projectConversationList(previous: ConversationSummary[], next: ConversationSummary[], change?: SummaryChange) {
  if (change) {
    const { before, after } = change
    if (before && after && sameListSummary(before, after)) return previous
    if (change.from.deref() === previous) return next
    // An earlier usage update split the two snapshots. Keep the incremental tree index on the list branch.
    return changeSummary(previous, (after ?? before)!.id, after)
  }
  if (previous.length === next.length && next.every((item, i) => item.id === previous[i]!.id && sameListSummary(previous[i]!, item))) return previous
  return next
}

const components = new WeakMap<SummaryChange, readonly ConversationSummary[]>()

// Only tree components connected to the old or new parent can change.
// Walk both ways so a removed parent also refreshes its now orphaned children.
export function affectedConversations(list: Catalog, change: SummaryChange): Catalog {
  const cached = components.get(change)
  if (cached) return cached
  const byId = conversationIndex(list)
  const children = new Map<number, number[]>()
  for (const c of list) {
    if (c.parentConversationId === undefined) continue
    const siblings = children.get(c.parentConversationId)
    if (siblings) siblings.push(c.id)
    else children.set(c.parentConversationId, [c.id])
  }
  const ids = new Set([(change.after ?? change.before)!.id])
  if (change.before?.parentConversationId !== undefined) ids.add(change.before.parentConversationId)
  const affected: ConversationSummary[] = []
  for (const id of ids) {
    const c = byId.get(id)
    if (c) {
      affected.push(c)
      if (c.parentConversationId !== undefined) ids.add(c.parentConversationId)
    }
    for (const child of children.get(id) ?? []) ids.add(child)
  }
  affected.sort(compareSummaries)
  components.set(change, affected)
  return affected
}
