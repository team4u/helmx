import type { ConversationOwnership, ConversationSummary } from '@helmx/protocol'
import { HelmxError, parseModelTierRef } from '@helmx/protocol'
import type { SqliteExecutor } from '@earendil-works/chord/sqlite'
import { parseStoredStringArray } from './shared.js'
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

const UPSERT_CONV_SQL = `INSERT INTO helmx_conversations (id, title, profile_id, tags, parent_conversation_id, parent_tool_call_id, owned_by, node_id, cwd, model, model_override, thinking_level, thinking_level_override, unread, pinned, state_change_seq, completion_seq, run_duration_ms, run_started_at, failure_ack_task_id, created_at, updated_at)
 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT(id) DO UPDATE SET title=excluded.title, profile_id=excluded.profile_id, tags=excluded.tags, parent_conversation_id=excluded.parent_conversation_id, parent_tool_call_id=excluded.parent_tool_call_id, owned_by=excluded.owned_by, node_id=excluded.node_id, cwd=excluded.cwd, model=excluded.model, model_override=excluded.model_override, thinking_level=excluded.thinking_level, thinking_level_override=excluded.thinking_level_override, unread=excluded.unread, pinned=excluded.pinned, state_change_seq=excluded.state_change_seq, completion_seq=excluded.completion_seq, run_duration_ms=excluded.run_duration_ms, run_started_at=excluded.run_started_at, failure_ack_task_id=excluded.failure_ack_task_id, updated_at=excluded.updated_at`

const normalizeOwner = (o: unknown): ConversationOwnership => (o === 'helmx' ? 'helmx' : 'human')
const cloneConv = (meta: ConvMeta): ConvMeta => ({ ...meta, ownedBy: normalizeOwner(meta.ownedBy), tags: [...meta.tags], runDurationMs: meta.runDurationMs ?? 0 })

export class ConversationRepo {
  private readonly convs = new Map<number, ConvMeta>()
  constructor(private readonly queue: SqliteMirrorQueue) {}

  async load(): Promise<void> {
    const rows = await this.queue.db.all<{
      id: number; title: string; profile_id: string; tags: string; parent_conversation_id: number | null; parent_tool_call_id: string | null
      owned_by: string | null; node_id: string | null; cwd: string; model: string; model_override: string | null; thinking_level: string | null
      thinking_level_override: string | null; unread: number; pinned: number; state_change_seq: number; completion_seq: number
      run_duration_ms: number; run_started_at: number | null; failure_ack_task_id: number | null; created_at: number; updated_at: number
    }>(
      'SELECT id, title, profile_id, tags, parent_conversation_id, parent_tool_call_id, owned_by, node_id, cwd, model, model_override, thinking_level, thinking_level_override, unread, pinned, state_change_seq, completion_seq, run_duration_ms, run_started_at, failure_ack_task_id, created_at, updated_at FROM helmx_conversations',
    )
    for (const r of rows) {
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
  }

  list(): ConvMeta[] { return [...this.convs.values()].map(cloneConv).sort((a, b) => b.id - a.id) }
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
    if (existing) this.convs.set(id, { ...existing, lastEntryId })
  }

  advanceStateInMemory(id: number, updatedAt: number): number | undefined {
    const existing = this.convs.get(id)
    if (!existing) return undefined
    const previous = existing.stateChangeSeq
    this.convs.set(id, { ...existing, stateChangeSeq: previous + 1, updatedAt })
    return previous
  }

  advanceStateInTx(tx: SqliteExecutor, id: number, next: number, updatedAt: number): Promise<void> {
    return tx.run('UPDATE helmx_conversations SET state_change_seq = ?, updated_at = ? WHERE id = ?', next, updatedAt, id)
  }

  setOwnership(id: number, owner: ConversationOwnership, isDeleted: (id: number) => boolean): boolean {
    this.queue.assertWritable()
    const existing = this.convs.get(id)
    if (!existing || isDeleted(id) || normalizeOwner(existing.ownedBy) === owner) return false
    this.convs.set(id, { ...existing, ownedBy: owner })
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
    this.convs.set(snap.id, snap)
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
      if (!titleChanged) { await this.queue.db.run(UPSERT_CONV_SQL, ...params); return }
      const redactedTitle = fts.redactTitle(snap.title)
      await this.queue.db.transaction(async (tx) => {
        await tx.run(UPSERT_CONV_SQL, ...params)
        await fts.updateTitleInTx(tx, snap.id, redactedTitle)
      })
    })
  }

  deleteInMemory(id: number): void { this.convs.delete(id) }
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
