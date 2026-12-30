import { HelmxError, parseModelTierRef, type ConversationListSort, type ConversationOwnership, type ConversationSummary } from '@helmx/protocol'
import type { SqliteExecutor } from '@earendil-works/chord/sqlite'
import type { HelmxDatabase } from '../sqlite.js'
import { ConversationIndex, HELMX_OWNER, PINNED, UNREAD, type ExtraFields, type SharedFields } from './conversation-index.js'
import { mirrorSql, parseStoredStringArray } from './shared.js'
import type { SqliteMirrorQueue } from './write-queue.js'

export interface ConvMeta extends Pick<ConversationSummary,
  | 'id' | 'title' | 'profileId' | 'tags' | 'parentConversationId' | 'parentToolCallId' | 'ownedBy'
  | 'cwd' | 'model' | 'modelOverride' | 'thinkingLevel' | 'thinkingLevelOverride' | 'unread' | 'pinned'
  | 'stateChangeSeq' | 'completionSeq' | 'runStartedAt' | 'lastEntryId' | 'createdAt' | 'updatedAt' | 'touchedAt'
> {
  nodeId: string
  runDurationMs: number
  /** Last visible SDK entry accounted for by touchedAt, including non-exchanges. */
  touchThrough: number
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
    touchedAt: now,
    touchThrough: 0,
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
  'touched_at', 'touch_through',
], ['created_at', 'touched_at', 'touch_through'])

type ConversationRow = [
  id: number, title: string, profileId: string, tags: string, parentConversationId: number | null, parentToolCallId: string | null,
  ownedBy: string | null, nodeId: string | null, cwd: string, model: string, modelOverride: string | null, thinkingLevel: string | null,
  thinkingLevelOverride: string | null, unread: number, pinned: number, stateChangeSeq: number, completionSeq: number,
  runDurationMs: number, runStartedAt: number | null, failureAckTaskId: number | null, createdAt: number, updatedAt: number,
  touchedAt: number, touchThrough: number,
]

const SHARED_FIELDS_CACHE_LIMIT = 512

function cacheField<K, V>(cache: Map<K, V>, key: K, value: V): V {
  if (cache.size === SHARED_FIELDS_CACHE_LIMIT) cache.clear()
  cache.set(key, value)
  return value
}

function assertValidLastEntryId(lastEntryId: number): void {
  if (!Number.isSafeInteger(lastEntryId) || lastEntryId < 0) {
    throw new HelmxError('validation_error', `lastEntryId must be a non-negative safe integer, received: ${String(lastEntryId)}`, 400)
  }
}

const normalizeOwner = (o: unknown): ConversationOwnership => (o === 'helmx' ? 'helmx' : 'human')

function optionalFields({ parentConversationId, parentToolCallId, modelOverride, thinkingLevelOverride, runStartedAt, failureAckTaskId }: ExtraFields): ExtraFields | undefined {
  if (parentConversationId === undefined && parentToolCallId === undefined && modelOverride === undefined &&
    thinkingLevelOverride === undefined && runStartedAt === undefined && failureAckTaskId === undefined) return undefined
  return { parentConversationId, parentToolCallId, modelOverride, thinkingLevelOverride, runStartedAt, failureAckTaskId }
}

export class ConversationRepo {
  // Synchronous callers also run while the serialized SQLite connection is inside an async transaction.
  private index = new ConversationIndex()
  // A unique cwd must not prevent the other fields from sharing strings and parsed tags.
  private readonly sharedFieldsCache = new Map<string, SharedFields>()
  private readonly cwdCache = new Map<string, string>()
  private queryVersion = 0
  get queryRevision(): number { return this.queryVersion }
  constructor(private readonly queue: SqliteMirrorQueue, private readonly isDeleted: (id: number) => boolean) {}

  async load(db: HelmxDatabase['db']): Promise<void> {
    const index = new ConversationIndex()
    await db.readRows<ConversationRow>(`${sql.select} ORDER BY id`, (row) => {
      if (!this.isDeleted(row[0])) this.loadRow(index, row)
    })
    index.finishLoading()
    this.index = index
    this.queryVersion++
  }

  private shareCwd(cwd: string): string {
    const cached = this.cwdCache.get(cwd)
    if (cached !== undefined) return cached
    return cacheField(this.cwdCache, cwd, cwd)
  }

  private shareFields(id: number, profileId: string, tagsJson: string, nodeId: string, model: string, thinkingLevel: string): SharedFields {
    const key = JSON.stringify([profileId, tagsJson, nodeId, model, thinkingLevel])
    const cached = this.sharedFieldsCache.get(key)
    if (cached !== undefined) return cached
    const tags = Object.freeze(parseStoredStringArray(`helmx_conversations#${id}.tags`, tagsJson))
    return cacheField(this.sharedFieldsCache, key, { profileId, tags, nodeId, model, thinkingLevel })
  }

  private loadRow(index: ConversationIndex, [
    id, title, profileId, tags, parentConversationId, parentToolCallId, ownedBy, nodeId, cwd, model, modelOverride,
    thinkingLevel, thinkingLevelOverride, unread, pinned, stateChangeSeq, completionSeq, runDurationMs, runStartedAt,
    failureAckTaskId, createdAt, updatedAt, touchedAt, touchThrough,
  ]: ConversationRow): void {
    if (ownedBy !== null && ownedBy !== 'human' && ownedBy !== 'helmx') {
      throw new HelmxError('store_data_corrupted', `Persisted data corrupted (helmx_conversations#${id}.owned_by): invalid ownership '${String(ownedBy)}'`, 500, { id, ownedBy })
    }
    if ((parentConversationId !== null && !Number.isSafeInteger(parentConversationId)) ||
      !Number.isFinite(stateChangeSeq) || !Number.isFinite(completionSeq) || !Number.isFinite(runDurationMs) ||
      !Number.isFinite(createdAt) || !Number.isFinite(updatedAt) || !Number.isSafeInteger(touchedAt) || touchedAt < createdAt ||
      !Number.isSafeInteger(touchThrough) || touchThrough < 0) {
      throw new HelmxError('store_data_corrupted', `Persisted data corrupted (helmx_conversations#${id}): invalid numeric metadata`, 500, { id })
    }
    index.appendLoaded(id, {
      title, cwd: this.shareCwd(cwd),
      shared: this.shareFields(id, profileId, tags, nodeId || 'local', model, thinkingLevel ?? ''),
      flags: (ownedBy === 'helmx' ? HELMX_OWNER : 0) | (unread === 1 ? UNREAD : 0) | (pinned === 1 ? PINNED : 0),
      extra: optionalFields({
        parentConversationId: parentConversationId ?? undefined, parentToolCallId: parentToolCallId || undefined,
        modelOverride: modelOverride ?? undefined, thinkingLevelOverride: thinkingLevelOverride ?? undefined,
        runStartedAt: runStartedAt ?? undefined, failureAckTaskId: failureAckTaskId ?? undefined,
      }),
      lastEntryId: undefined,
      stateChangeSeq, completionSeq, runDurationMs, createdAt, updatedAt, touchedAt, touchThrough,
    })
  }

  scan(sort: ConversationListSort, after?: ConversationListPosition, conversationIds?: readonly number[]): IterableIterator<ReadonlyConvMeta> {
    return this.index.scan(sort, after, conversationIds)
  }
  scanByRecency() { return this.index.scanByRecency() }
  scanParents(): IterableIterator<{ id: number; parentConversationId: number }> { return this.index.scanParents() }
  childrenOf(id: number) { return this.index.childrenOf(id) }
  list(): ConvMeta[] { return this.index.list() }
  get(id: number): ConvMeta | undefined { return this.index.get(id) }
  getLiveTitle(id: number): string | undefined { return this.index.getTitle(id) }
  getLiveSearchMeta(id: number) { return this.index.getSearchMeta(id) }

  setLastEntryId(id: number, lastEntryId: number): void {
    assertValidLastEntryId(lastEntryId)
    // Entry anchors are read fresh when projecting a selected row.
    this.index.setLastEntryId(id, lastEntryId)
  }

  getTouch(id: number) { return this.index.getTouch(id) }

  setTouch(id: number, touchedAt: number, through: number): boolean {
    this.queue.assertWritable()
    if (!Number.isSafeInteger(touchedAt) || touchedAt < 0 || !Number.isSafeInteger(through) || through < 0) {
      throw new HelmxError('validation_error', `Invalid exchange checkpoint for conversation ${id}`, 400, { id, touchedAt, through })
    }
    const changed = this.index.setTouch(id, touchedAt, through)
    if (changed === undefined) return false
    if (changed) this.queryVersion++
    this.queue.enqueue(() => this.queue.db.run('UPDATE helmx_conversations SET touched_at = ?, touch_through = ? WHERE id = ?', touchedAt, through, id))
    return changed
  }

  advanceStateInMemory(id: number, updatedAt: number): number | undefined {
    const previous = this.index.advanceState(id, updatedAt)
    if (previous !== undefined) this.queryVersion++
    return previous
  }

  advanceStateInTx(tx: SqliteExecutor, id: number, next: number, updatedAt: number): Promise<void> {
    return tx.run('UPDATE helmx_conversations SET state_change_seq = ?, updated_at = ? WHERE id = ?', next, updatedAt, id)
  }

  setOwnership(id: number, owner: ConversationOwnership): boolean {
    this.queue.assertWritable()
    if (!this.index.setOwner(id, owner)) return false
    this.queryVersion++
    this.queue.enqueue(() => this.queue.db.run('UPDATE helmx_conversations SET owned_by = ? WHERE id = ?', owner, id))
    return true
  }

  upsert(
    meta: ConvMeta, fts: ConvTitleFtsBridge,
    onRegistered?: (tx: SqliteExecutor) => Promise<void>, publishMembership?: () => void,
  ): void {
    this.queue.assertWritable()
    if (this.isDeleted(meta.id)) throw new HelmxError('not_found', `conversation not found: ${meta.id}`, 404, { conversationId: meta.id })
    if (meta.lastEntryId !== undefined) assertValidLastEntryId(meta.lastEntryId)
    const tags = Array.isArray(meta.tags) ? [...meta.tags] : undefined
    if (!tags || tags.some((tag) => typeof tag !== 'string')) {
      throw new HelmxError('validation_error', `Invalid conversation tags for conversation ${meta.id}: expected string array`, 400, { id: meta.id })
    }
    const { id, title, profileId, nodeId, cwd, model, thinkingLevel, stateChangeSeq, completionSeq, createdAt, updatedAt } = meta
    const prev = this.index.previousFields(id)
    // Only the history projection can change these columns, even if an administrative write held an older snapshot.
    const { touchedAt, touchThrough } = prev ?? meta
    const titleChanged = prev?.title !== title
    const ownedBy = normalizeOwner(meta.ownedBy ?? prev?.ownedBy)
    const flags = (ownedBy === 'helmx' ? HELMX_OWNER : 0) | (meta.unread ? UNREAD : 0) | (meta.pinned ? PINNED : 0)
    const tagsJson = JSON.stringify(tags)
    const runDurationMs = meta.runDurationMs ?? 0
    const extra = optionalFields(meta)
    const lastEntryId = meta.lastEntryId ?? prev?.lastEntryId
    const params = [
      id, title, profileId, tagsJson,
      extra?.parentConversationId ?? null, extra?.parentToolCallId || null, ownedBy,
      nodeId || 'local', cwd, model, extra?.modelOverride ?? null, thinkingLevel || '',
      extra?.thinkingLevelOverride ?? null, (flags & UNREAD) !== 0 ? 1 : 0, (flags & PINNED) !== 0 ? 1 : 0,
      stateChangeSeq, completionSeq, runDurationMs,
      extra?.runStartedAt ?? null, extra?.failureAckTaskId ?? null, createdAt, updatedAt, touchedAt, touchThrough,
    ] as const
    const row = {
      title, cwd: this.shareCwd(cwd), shared: this.shareFields(id, profileId, tagsJson, nodeId, model, thinkingLevel), flags, extra, lastEntryId,
      stateChangeSeq, completionSeq, runDurationMs, createdAt, updatedAt, touchedAt, touchThrough,
    }
    const publish = (redactedTitle?: string) => {
      this.index.upsert(id, row)
      this.queryVersion++
      if (titleChanged) fts.recordTitleChangeOverlay(id, redactedTitle ?? fts.redactTitle(title))
      publishMembership?.()
    }
    // A new root must become addressable in the same synchronous step as its initial membership.
    const defer = !prev && publishMembership !== undefined
    if (!defer) publish()
    this.queue.enqueue(async () => {
      if (!titleChanged && !onRegistered) { await this.queue.db.run(sql.upsert, ...params); return }
      const redactedTitle = await this.queue.db.transaction(async (tx) => {
        await tx.run(sql.upsert, ...params)
        const safeTitle = titleChanged ? fts.redactTitle(title) : undefined
        if (safeTitle !== undefined) await fts.updateTitleInTx(tx, id, safeTitle)
        await onRegistered?.(tx)
        return safeTitle
      })
      if (defer && !this.isDeleted(id)) publish(redactedTitle)
    })
  }

  deleteInMemory(id: number): void {
    if (this.index.delete(id)) this.queryVersion++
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
    createdAt: meta.createdAt, touchedAt: meta.touchedAt, updatedAt: meta.updatedAt,
  }
}
