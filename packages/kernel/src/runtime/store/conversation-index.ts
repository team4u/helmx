import { CONVERSATION_LIST_SORTS, type ConversationListSort, type ConversationOwnership } from '@helmx/protocol'
import type { ConvMeta, ConversationListPosition, ReadonlyConvMeta } from './conversation-repo.js'

export const HELMX_OWNER = 1
export const UNREAD = 2
export const PINNED = 4

export const ownerOf = (flags: number): ConversationOwnership => (flags & HELMX_OWNER) !== 0 ? 'helmx' : 'human'

export type SharedFields = Pick<ReadonlyConvMeta, 'profileId' | 'tags' | 'nodeId' | 'model' | 'thinkingLevel'>
export type ExtraFields = Pick<ReadonlyConvMeta, 'parentConversationId' | 'parentToolCallId' | 'modelOverride' | 'thinkingLevelOverride' | 'runStartedAt' | 'failureAckTaskId'>

type StoredFields = Pick<ReadonlyConvMeta, 'title' | 'cwd' | 'stateChangeSeq' | 'completionSeq' | 'runDurationMs' | 'createdAt' | 'updatedAt' | 'touchedAt' | 'touchThrough' | 'lastEntryId'> & {
  flags: number
  shared: SharedFields
  extra: ExtraFields | undefined
}

const enum Column {
  Id,
  CreatedAt,
  UpdatedAt,
  TouchedAt,
  TouchThrough,
  StateChangeSeq,
  CompletionSeq,
  RunDurationMs,
  LastEntryId,
  Flags,
  Width,
}

const enum Field {
  Title,
  Cwd,
  Shared,
  Extra,
  Width,
}

const SORT_COLUMNS: Record<ConversationListSort, Column> = { id: Column.Id, createdAt: Column.CreatedAt, updatedAt: Column.UpdatedAt }
const NUMBER_TO_FIELD_STRIDE = Column.Width / Field.Width
const NO_ENTRY = -1

type ProjectedConversation<Tags extends readonly string[]> = Omit<ConvMeta, 'tags'> & { tags: Tags }

export class ConversationIndex {
  private readonly offsets = new Map<number, number>()
  // Store numbers unboxed and keep index entries as offsets into the same rows. Offsets are recycled on delete.
  private numbers = new Float64Array(0)
  private readonly fields: (string | SharedFields | ExtraFields | undefined)[] = []
  private readonly free: number[] = []
  private children?: Map<number, number[]>
  private readonly ordered: Record<ConversationListSort, number[]> = { id: [], createdAt: [], updatedAt: [] }

  private allocate(id: number): number {
    const offset = this.free.pop() ?? this.fields.length * NUMBER_TO_FIELD_STRIDE
    if (offset >= this.numbers.length) {
      const grown = new Float64Array(Math.max(256 * Column.Width, this.numbers.length * 2))
      grown.set(this.numbers)
      this.numbers = grown
    }
    this.offsets.set(id, offset)
    this.numbers[offset + Column.Id] = id
    return offset
  }

  private write(offset: number, row: StoredFields): void {
    const i = offset / NUMBER_TO_FIELD_STRIDE
    this.fields[i + Field.Title] = row.title
    this.fields[i + Field.Cwd] = row.cwd
    this.fields[i + Field.Shared] = row.shared
    if (this.children && (this.fields[i + Field.Extra] as ExtraFields | undefined)?.parentConversationId !== row.extra?.parentConversationId) this.children = undefined
    this.fields[i + Field.Extra] = row.extra
    const n = this.numbers
    n[offset + Column.CreatedAt] = row.createdAt
    n[offset + Column.UpdatedAt] = row.updatedAt
    n[offset + Column.TouchedAt] = row.touchedAt
    n[offset + Column.TouchThrough] = row.touchThrough
    n[offset + Column.StateChangeSeq] = row.stateChangeSeq
    n[offset + Column.CompletionSeq] = row.completionSeq
    n[offset + Column.RunDurationMs] = row.runDurationMs
    n[offset + Column.LastEntryId] = row.lastEntryId ?? NO_ENTRY
    n[offset + Column.Flags] = row.flags
  }

  appendLoaded(id: number, row: StoredFields): void {
    const offset = this.allocate(id)
    this.write(offset, row)
    this.ordered.id.push(offset)
  }

  finishLoading(): void {
    const n = this.numbers
    this.ordered.createdAt = this.ordered.id.slice().sort((a, b) => n[a + Column.CreatedAt]! - n[b + Column.CreatedAt]! || n[a]! - n[b]!)
    this.ordered.updatedAt = this.ordered.id.slice().sort((a, b) => n[a + Column.UpdatedAt]! - n[b + Column.UpdatedAt]! || n[a]! - n[b]!)
  }

  private lowerBound(sort: ConversationListSort, value: number, id: number): number {
    const offsets = this.ordered[sort]
    const column = SORT_COLUMNS[sort]
    const n = this.numbers
    let start = 0
    let end = offsets.length
    while (start < end) {
      const mid = Math.floor((start + end) / 2)
      const offset = offsets[mid]!
      if ((n[offset + column]! - value || n[offset]! - id) < 0) start = mid + 1
      else end = mid
    }
    return start
  }

  upsert(id: number, row: StoredFields): void {
    const previous = this.offsets.get(id)
    const offset = previous ?? this.allocate(id)
    const n = this.numbers
    for (const sort of CONVERSATION_LIST_SORTS) {
      const value = sort === 'id' ? id : row[sort]
      const offsets = this.ordered[sort]
      if (previous !== undefined) {
        const oldValue = n[previous + SORT_COLUMNS[sort]]!
        if (oldValue === value) continue
        offsets.splice(this.lowerBound(sort, oldValue, id), 1)
      }
      offsets.splice(this.lowerBound(sort, value, id), 0, offset)
    }
    this.write(offset, row)
  }

  setOwner(id: number, owner: ConversationOwnership): boolean {
    const offset = this.offsets.get(id)
    if (offset === undefined) return false
    const flags = this.numbers[offset + Column.Flags]!
    if (ownerOf(flags) === owner) return false
    this.numbers[offset + Column.Flags] = owner === 'helmx' ? flags | HELMX_OWNER : flags & ~HELMX_OWNER
    return true
  }

  advanceState(id: number, updatedAt: number): number | undefined {
    const offset = this.offsets.get(id)
    if (offset === undefined) return undefined
    const n = this.numbers
    const previous = n[offset + Column.StateChangeSeq]!
    const oldUpdatedAt = n[offset + Column.UpdatedAt]!
    if (oldUpdatedAt !== updatedAt) {
      const offsets = this.ordered.updatedAt
      offsets.splice(this.lowerBound('updatedAt', oldUpdatedAt, id), 1)
      offsets.splice(this.lowerBound('updatedAt', updatedAt, id), 0, offset)
      n[offset + Column.UpdatedAt] = updatedAt
    }
    n[offset + Column.StateChangeSeq] = previous + 1
    return previous
  }

  getTouch(id: number) {
    const offset = this.offsets.get(id)
    if (offset === undefined) return
    const n = this.numbers
    return { id, createdAt: n[offset + Column.CreatedAt]!, touchedAt: n[offset + Column.TouchedAt]!, touchThrough: n[offset + Column.TouchThrough]! }
  }

  setTouch(id: number, touchedAt: number, through: number): boolean | undefined {
    const offset = this.offsets.get(id)
    if (offset === undefined) return
    const changed = this.numbers[offset + Column.TouchedAt] !== touchedAt
    this.numbers[offset + Column.TouchedAt] = touchedAt
    this.numbers[offset + Column.TouchThrough] = through
    return changed
  }

  setLastEntryId(id: number, lastEntryId: number): void {
    const offset = this.offsets.get(id)
    if (offset !== undefined) this.numbers[offset + Column.LastEntryId] = lastEntryId
  }

  delete(id: number): boolean {
    const offset = this.offsets.get(id)
    if (offset === undefined) return false
    for (const sort of CONVERSATION_LIST_SORTS) {
      this.ordered[sort].splice(this.lowerBound(sort, this.numbers[offset + SORT_COLUMNS[sort]]!, id), 1)
    }
    this.offsets.delete(id)
    const i = offset / NUMBER_TO_FIELD_STRIDE
    if ((this.fields[i + Field.Extra] as ExtraFields | undefined)?.parentConversationId !== undefined) this.children = undefined
    this.fields.fill(undefined, i, i + Field.Width)
    this.free.push(offset)
    return true
  }

  previousFields(id: number): Pick<ConvMeta, 'title' | 'ownedBy' | 'lastEntryId' | 'touchedAt' | 'touchThrough'> | undefined {
    const offset = this.offsets.get(id)
    if (offset === undefined) return undefined
    const n = this.numbers
    const lastEntryId = n[offset + Column.LastEntryId]!
    return {
      title: this.fields[offset / NUMBER_TO_FIELD_STRIDE + Field.Title] as string,
      ownedBy: ownerOf(n[offset + Column.Flags]!),
      touchedAt: n[offset + Column.TouchedAt]!, touchThrough: n[offset + Column.TouchThrough]!,
      lastEntryId: lastEntryId === NO_ENTRY ? undefined : lastEntryId,
    }
  }

  getTitle(id: number): string | undefined {
    const offset = this.offsets.get(id)
    return offset === undefined ? undefined : this.fields[offset / NUMBER_TO_FIELD_STRIDE + Field.Title] as string
  }

  getSearchMeta(id: number): { title: string; profileId: string; ownedBy: ConversationOwnership; updatedAt: number } | undefined {
    const offset = this.offsets.get(id)
    if (offset === undefined) return undefined
    const i = offset / NUMBER_TO_FIELD_STRIDE
    return {
      title: this.fields[i + Field.Title] as string,
      profileId: (this.fields[i + Field.Shared] as SharedFields).profileId,
      ownedBy: ownerOf(this.numbers[offset + Column.Flags]!),
      updatedAt: this.numbers[offset + Column.UpdatedAt]!,
    }
  }

  private project(offset: number, cloneTags: true): ConvMeta
  private project(offset: number, cloneTags: false): ReadonlyConvMeta
  private project(offset: number, cloneTags: boolean): ProjectedConversation<readonly string[]> {
    const i = offset / NUMBER_TO_FIELD_STRIDE
    const fields = this.fields
    const shared = fields[i + Field.Shared] as SharedFields
    const extra = fields[i + Field.Extra] as ExtraFields | undefined
    const n = this.numbers
    const flags = n[offset + Column.Flags]!
    const meta: ProjectedConversation<readonly string[]> = {
      id: n[offset]!, title: fields[i + Field.Title] as string, profileId: shared.profileId,
      tags: cloneTags ? [...shared.tags] : shared.tags,
      parentConversationId: extra?.parentConversationId, parentToolCallId: extra?.parentToolCallId,
      ownedBy: ownerOf(flags), nodeId: shared.nodeId, cwd: fields[i + Field.Cwd] as string, model: shared.model, modelOverride: extra?.modelOverride,
      thinkingLevel: shared.thinkingLevel, thinkingLevelOverride: extra?.thinkingLevelOverride,
      unread: (flags & UNREAD) !== 0, pinned: (flags & PINNED) !== 0,
      stateChangeSeq: n[offset + Column.StateChangeSeq]!, completionSeq: n[offset + Column.CompletionSeq]!, runDurationMs: n[offset + Column.RunDurationMs]!,
      createdAt: n[offset + Column.CreatedAt]!, updatedAt: n[offset + Column.UpdatedAt]!,
      touchedAt: n[offset + Column.TouchedAt]!, touchThrough: n[offset + Column.TouchThrough]!,
    }
    if (extra?.runStartedAt !== undefined) meta.runStartedAt = extra.runStartedAt
    if (extra?.failureAckTaskId !== undefined) meta.failureAckTaskId = extra.failureAckTaskId
    const anchor = n[offset + Column.LastEntryId]!
    if (anchor !== NO_ENTRY) meta.lastEntryId = anchor
    return meta
  }

  get(id: number): ConvMeta | undefined {
    const offset = this.offsets.get(id)
    return offset === undefined ? undefined : this.project(offset, true)
  }

  list(): ConvMeta[] { return this.ordered.id.map(offset => this.project(offset, true)).reverse() }

  *scan(sort: ConversationListSort, after?: ConversationListPosition, conversationIds?: readonly number[]): IterableIterator<ReadonlyConvMeta> {
    if (conversationIds !== undefined) {
      const n = this.numbers
      const column = SORT_COLUMNS[sort]
      const candidates: number[] = []
      for (const id of new Set(conversationIds)) {
        const offset = this.offsets.get(id)
        if (offset !== undefined && (after === undefined || (n[offset + column]! - after.value || id - after.id) < 0)) candidates.push(offset)
      }
      candidates.sort((a, b) => n[b + column]! - n[a + column]! || n[b]! - n[a]!)
      // Capture candidate IDs before yielding so a reused offset cannot add an unrelated conversation.
      for (let i = 0; i < candidates.length; i++) candidates[i] = n[candidates[i]!]!
      for (const id of candidates) {
        const offset = this.offsets.get(id)
        if (offset !== undefined) yield this.project(offset, false)
      }
      return
    }
    const offsets = this.ordered[sort]
    const start = after === undefined ? offsets.length : this.lowerBound(sort, after.value, after.id)
    for (let i = start - 1; i >= 0; i--) {
      const offset = offsets[i]
      if (offset !== undefined) yield this.project(offset, false)
    }
  }

  // Read receipts advance the query revision, but an entire batch can reuse the same topology.
  childrenOf(id: number): readonly number[] | undefined {
    if (!this.children) {
      this.children = new Map()
      for (const edge of this.scanParents()) {
        const list = this.children.get(edge.parentConversationId)
        if (list) list.push(edge.id)
        else this.children.set(edge.parentConversationId, [edge.id])
      }
    }
    return this.children.get(id)
  }

  *scanParents(): IterableIterator<{ id: number; parentConversationId: number }> {
    const offsets = this.ordered.id
    for (let i = offsets.length - 1; i >= 0; i--) {
      const offset = offsets[i]
      if (offset === undefined) continue
      const parentConversationId = (this.fields[offset / NUMBER_TO_FIELD_STRIDE + Field.Extra] as ExtraFields | undefined)?.parentConversationId
      if (parentConversationId !== undefined) yield { id: this.numbers[offset]!, parentConversationId }
    }
  }
}
