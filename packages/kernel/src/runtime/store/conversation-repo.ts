import { CONVERSATION_LIST_SORTS, HelmxError, parseModelTierRef, type ConversationListSort, type ConversationOwnership, type ConversationSummary } from '@helmx/protocol'
import type { SqliteExecutor } from '@earendil-works/chord/sqlite'
import { mirrorSql, parseStoredStringArray } from './shared.js'
import type { SqliteMirrorQueue } from './write-queue.js'

export interface ConvMeta extends Pick<ConversationSummary,
  | 'id' | 'title' | 'profileId' | 'tags' | 'parentConversationId' | 'parentToolCallId' | 'ownedBy'
  | 'cwd' | 'model' | 'modelOverride' | 'thinkingLevel' | 'thinkingLevelOverride' | 'unread' | 'pinned'
  | 'stateChangeSeq' | 'completionSeq' | 'runStartedAt' | 'lastEntryId' | 'createdAt' | 'updatedAt'
> {
  nodeId: string
  runDurationMs: number
  failureAckTaskId?: number
}

export type ReadonlyConvMeta = Readonly<Omit<ConvMeta, 'tags'>> & { readonly tags: readonly string[] }
export interface ConversationListPosition { value: number; id: number }

export function initialConversationState(now: number) {
  return {
    unread: false,
    pinned: false,
    stateChangeSeq: 1,
    completionSeq: 0,
    runDurationMs: 0,
    createdAt: now,
    updatedAt: now,
  }
}

export interface ConvTitleFtsBridge {
  redactTitle(title: string): string
  recordTitleChangeOverlay(conversationId: number, redactedTitle: string): void
  updateTitleInTx(tx: SqliteExecutor, conversationId: number, redactedTitle: string): Promise<void>
}

export interface ConversationSummaryInput extends Pick<ConversationSummary,
  | 'status' | 'pendingAskCount' | 'doing' | 'lastError' | 'failureTaskId' | 'lastEntryId'
  | 'pendingAskSince' | 'effectiveModelRef' | 'runtimeModelOverride' | 'forkedFrom'
> {
  meta: ConvMeta
}

const sql = mirrorSql('helmx_conversations', [
  'id', 'title', 'profile_id', 'tags', 'parent_conversation_id', 'parent_tool_call_id', 'owned_by', 'node_id', 'cwd',
  'model', 'model_override', 'thinking_level', 'thinking_level_override', 'unread', 'pinned', 'state_change_seq',
  'completion_seq', 'run_duration_ms', 'run_started_at', 'failure_ack_task_id', 'created_at', 'updated_at',
], ['created_at'])

type ConversationRow = {
  id: number; title: string; profile_id: string; tags: string; parent_conversation_id: number | null; parent_tool_call_id: string | null
  owned_by: string | null; node_id: string | null; cwd: string; model: string; model_override: string | null; thinking_level: string | null
  thinking_level_override: string | null; unread: number; pinned: number; state_change_seq: number; completion_seq: number
  run_duration_ms: number; run_started_at: number | null; failure_ack_task_id: number | null; created_at: number; updated_at: number
}

const LOAD_PAGE_SIZE = 2048
const FIRST_LOAD_PAGE = `${sql.select} ORDER BY id LIMIT ${LOAD_PAGE_SIZE}`
const NEXT_LOAD_PAGE = `${sql.select} WHERE id > ? ORDER BY id LIMIT ${LOAD_PAGE_SIZE}`

const normalizeOwner = (o: unknown): ConversationOwnership => (o === 'helmx' ? 'helmx' : 'human')
const cloneConv = (meta: ReadonlyConvMeta): ConvMeta => ({ ...meta, ownedBy: normalizeOwner(meta.ownedBy), tags: [...meta.tags], runDurationMs: meta.runDurationMs ?? 0 })
const comparePosition = (meta: ReadonlyConvMeta, sort: ConversationListSort, value: number, id: number) => meta[sort] - value || meta.id - id

export class ConversationRepo {
  private readonly convs = new Map<number, ConvMeta>()
  private queryVersion = 0
  get queryRevision(): number { return this.queryVersion }
  // Keep ascending indexes so new conversations usually append and descending pages can seek backward.
  private readonly orderedIds: Record<ConversationListSort, number[]> = { id: [], createdAt: [], updatedAt: [] }
  constructor(private readonly queue: SqliteMirrorQueue) {}

  async load(): Promise<void> {
    // Populate the synchronous mirror from one SQLite snapshot without materializing every raw row at once.
    await this.queue.db.transaction(async tx => {
      let rows = await tx.all<ConversationRow>(FIRST_LOAD_PAGE)
      for (;;) {
        for (const row of rows) this.loadRow(row)
        if (rows.length < LOAD_PAGE_SIZE) break
        rows = await tx.all<ConversationRow>(NEXT_LOAD_PAGE, rows.at(-1)!.id)
      }
    })
    this.queryVersion++
    for (const sort of CONVERSATION_LIST_SORTS) {
      this.orderedIds[sort] = [...this.convs.keys()].sort((a, b) => comparePosition(this.convs.get(a)!, sort, this.convs.get(b)![sort], b))
    }
  }

  private loadRow(r: ConversationRow): void {
    if (r.owned_by !== null && r.owned_by !== 'human' && r.owned_by !== 'helmx') {
      throw new HelmxError('store_data_corrupted', `Persisted data corrupted (helmx_conversations#${r.id}.owned_by): invalid ownership '${String(r.owned_by)}'`, 500, { id: r.id, ownedBy: r.owned_by })
    }
    this.convs.set(r.id, {
      id: r.id, title: r.title, profileId: r.profile_id, tags: parseStoredStringArray(`helmx_conversations#${r.id}.tags`, r.tags),
      parentConversationId: r.parent_conversation_id ?? undefined, parentToolCallId: r.parent_tool_call_id || undefined,
      ownedBy: normalizeOwner(r.owned_by), nodeId: r.node_id || 'local', cwd: r.cwd, model: r.model,
      modelOverride: r.model_override ?? undefined, thinkingLevel: r.thinking_level ?? '',
      thinkingLevelOverride: r.thinking_level_override ?? undefined, unread: r.unread === 1, pinned: r.pinned === 1,
      stateChangeSeq: r.state_change_seq, completionSeq: r.completion_seq, runDurationMs: r.run_duration_ms,
      ...(r.run_started_at !== null ? { runStartedAt: r.run_started_at } : {}),
      ...(r.failure_ack_task_id !== null ? { failureAckTaskId: r.failure_ack_task_id } : {}),
      createdAt: r.created_at, updatedAt: r.updated_at,
    })
  }
  private lowerBound(sort: ConversationListSort, value: number, id: number): number {
    const ids = this.orderedIds[sort]
    let start = 0
    let end = ids.length
    while (start < end) {
      const mid = Math.floor((start + end) / 2)
      const meta = this.convs.get(ids[mid]!)!
      if (comparePosition(meta, sort, value, id) < 0) start = mid + 1
      else end = mid
    }
    return start
  }

  private setInMemory(meta: ConvMeta, previous: ConvMeta | undefined): void {
    for (const sort of CONVERSATION_LIST_SORTS) {
      if (previous?.[sort] === meta[sort]) continue
      const ids = this.orderedIds[sort]
      if (previous !== undefined) ids.splice(this.lowerBound(sort, previous[sort], meta.id), 1)
      ids.splice(this.lowerBound(sort, meta[sort], meta.id), 0, meta.id)
    }
    this.convs.set(meta.id, meta)
    this.queryVersion++
  }

  /** Iterate the live mirror synchronously so callers can stop as soon as the page is full. */
  *scan(sort: ConversationListSort, after?: ConversationListPosition, conversationIds?: readonly number[]): IterableIterator<ReadonlyConvMeta> {
    if (conversationIds !== undefined) {
      const candidates: ConvMeta[] = []
      for (const id of new Set(conversationIds)) {
        const meta = this.convs.get(id)
        if (meta && (after === undefined || comparePosition(meta, sort, after.value, after.id) < 0)) candidates.push(meta)
      }
      yield* candidates.sort((a, b) => comparePosition(b, sort, a[sort], a.id))
      return
    }

    const ids = this.orderedIds[sort]
    const start = after === undefined ? ids.length : this.lowerBound(sort, after.value, after.id)
    for (let i = start - 1; i >= 0; i--) yield this.convs.get(ids[i]!)!
  }

  list(): ConvMeta[] { return Array.from(this.scan('id'), cloneConv) }
  get(id: number): ConvMeta | undefined { const m = this.convs.get(id); return m ? cloneConv(m) : undefined }
  getLiveTitle(id: number): string | undefined { return this.convs.get(id)?.title }
  getLiveSearchMeta(id: number): { title: string; profileId: string; ownedBy: ConversationOwnership; updatedAt: number } | undefined {
    const m = this.convs.get(id)
    return m ? { title: m.title, profileId: m.profileId, ownedBy: normalizeOwner(m.ownedBy), updatedAt: m.updatedAt } : undefined
  }

  setLastEntryId(id: number, lastEntryId: number): void {
    if (!Number.isSafeInteger(lastEntryId) || lastEntryId < 0) {
      throw new HelmxError('validation_error', `lastEntryId must be a non-negative safe integer, received: ${String(lastEntryId)}`, 400)
    }
    const existing = this.convs.get(id)
    // Entry anchors are read fresh when projecting a selected row.
    if (existing) this.convs.set(id, { ...existing, lastEntryId })
  }

  advanceStateInMemory(id: number, updatedAt: number): number | undefined {
    const existing = this.convs.get(id)
    if (!existing) return undefined
    const previous = existing.stateChangeSeq
    this.setInMemory({ ...existing, stateChangeSeq: previous + 1, updatedAt }, existing)
    return previous
  }

  advanceStateInTx(tx: SqliteExecutor, id: number, next: number, updatedAt: number): Promise<void> {
    return tx.run('UPDATE helmx_conversations SET state_change_seq = ?, updated_at = ? WHERE id = ?', next, updatedAt, id)
  }

  setOwnership(id: number, owner: ConversationOwnership, isDeleted: (id: number) => boolean): boolean {
    this.queue.assertWritable()
    const existing = this.convs.get(id)
    if (!existing || isDeleted(id) || normalizeOwner(existing.ownedBy) === owner) return false
    this.setInMemory({ ...existing, ownedBy: owner }, existing)
    this.queue.enqueue(() => this.queue.db.run('UPDATE helmx_conversations SET owned_by = ? WHERE id = ?', owner, id))
    return true
  }

  upsert(meta: ConvMeta, fts: ConvTitleFtsBridge): void {
    this.queue.assertWritable()
    if (!Array.isArray(meta.tags) || meta.tags.some((t) => typeof t !== 'string')) {
      throw new HelmxError('validation_error', `Invalid conversation tags for conversation ${meta.id}: expected string array`, 400, { id: meta.id })
    }
    const prev = this.convs.get(meta.id)
    const titleChanged = prev?.title !== meta.title
    const snap = cloneConv({ ...meta, ownedBy: meta.ownedBy ?? prev?.ownedBy ?? 'human' })
    if (snap.lastEntryId === undefined && prev?.lastEntryId !== undefined) snap.lastEntryId = prev.lastEntryId
    this.setInMemory(snap, prev)
    if (titleChanged) fts.recordTitleChangeOverlay(snap.id, fts.redactTitle(snap.title))
    const params = [
      snap.id, snap.title, snap.profileId, JSON.stringify(snap.tags),
      snap.parentConversationId ?? null, snap.parentToolCallId || null, normalizeOwner(snap.ownedBy),
      snap.nodeId || 'local', snap.cwd, snap.model, snap.modelOverride ?? null, snap.thinkingLevel || '',
      snap.thinkingLevelOverride ?? null, snap.unread ? 1 : 0, snap.pinned ? 1 : 0,
      snap.stateChangeSeq, snap.completionSeq, snap.runDurationMs,
      snap.runStartedAt ?? null, snap.failureAckTaskId ?? null, snap.createdAt, snap.updatedAt,
    ] as const
    this.queue.enqueue(async () => {
      if (!titleChanged) { await this.queue.db.run(sql.upsert, ...params); return }
      const redactedTitle = fts.redactTitle(snap.title)
      await this.queue.db.transaction(async (tx) => {
        await tx.run(sql.upsert, ...params)
        await fts.updateTitleInTx(tx, snap.id, redactedTitle)
      })
    })
  }

  deleteInMemory(id: number): void {
    const existing = this.convs.get(id)
    if (existing === undefined) return
    for (const sort of CONVERSATION_LIST_SORTS) {
      this.orderedIds[sort].splice(this.lowerBound(sort, existing[sort], id), 1)
    }
    this.convs.delete(id)
    this.queryVersion++
  }
  deleteInTx(tx: SqliteExecutor, id: number): Promise<void> { return tx.run('DELETE FROM helmx_conversations WHERE id = ?', id) }
}

export function summaryOf({
  meta, status, pendingAskCount, doing, lastError, failureTaskId, lastEntryId, pendingAskSince, effectiveModelRef, runtimeModelOverride, forkedFrom,
}: ConversationSummaryInput): ConversationSummary {
  return {
    id: meta.id, title: meta.title, profileId: meta.profileId, tags: meta.tags,
    parentConversationId: meta.parentConversationId,
    ...(meta.parentToolCallId ? { parentToolCallId: meta.parentToolCallId } : {}),
    ...(forkedFrom ? { forkedFrom: { conversationId: forkedFrom.conversationId, ...(forkedFrom.entryId !== undefined ? { entryId: forkedFrom.entryId } : {}) } } : {}),
    ownedBy: normalizeOwner(meta.ownedBy), nodeId: meta.nodeId || 'local', cwd: meta.cwd, model: meta.model,
    ...(meta.modelOverride ? { modelOverride: meta.modelOverride } : {}),
    ...(effectiveModelRef !== undefined && parseModelTierRef(effectiveModelRef) !== undefined ? { effectiveModelRef } : {}),
    ...(runtimeModelOverride === true ? { runtimeModelOverride: true } : {}),
    thinkingLevel: meta.thinkingLevel,
    ...(meta.thinkingLevelOverride !== undefined ? { thinkingLevelOverride: meta.thinkingLevelOverride } : {}),
    status, doing,
    ...(lastError ? { lastError } : {}),
    ...(failureTaskId !== undefined ? { failureTaskId } : {}),
    stateChangeSeq: meta.stateChangeSeq, completionSeq: meta.completionSeq, lastEntryId: lastEntryId ?? meta.lastEntryId ?? 0,
    unread: meta.unread, pinned: meta.pinned, pendingAskCount, runDurationMs: meta.runDurationMs,
    ...(meta.runStartedAt !== undefined ? { runStartedAt: meta.runStartedAt } : {}),
    ...(pendingAskCount > 0 && pendingAskSince !== undefined ? { pendingAskSince } : {}),
    createdAt: meta.createdAt, updatedAt: meta.updatedAt,
  }
}
