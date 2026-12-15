import { HelmxError, type ConversationOwnership, type ConversationSearchResponse, type SearchHit } from '@helmx/protocol'
import type { SqliteExecutor } from '@earendil-works/chord/sqlite'
import { buildFtsSearchSql, buildSearchSnippet, parseSearchTerms, validateSearchOptions, type SearchOptions } from '../fts-search.js'
import type { SqliteMirrorQueue } from './write-queue.js'

type FtsOverlayOp =
  | { op: 'upsert'; conversationId: number; entryId: number; title: string; body: string }
  | { op: 'removeEntries'; conversationId: number; entryIds: readonly number[] }
  | { op: 'deleteConv'; conversationId: number }
  | { op: 'updateTitle'; conversationId: number; title: string }

type FtsReplay = (index: (conversationId: number, entryId: number, title: string, body: string) => void) => Promise<void>
type RebuildRow = [conversationId: number, entryId: number, title: string, body: string]
const rowKey = (conversationId: number, entryId: number): string => `${conversationId}\0${entryId}`

function assertValidFtsEntryId(entryId: number): void {
  if (typeof entryId !== 'number' || !Number.isSafeInteger(entryId) || entryId <= 0) {
    throw new HelmxError('validation_error', `FTS entryId must be a positive safe integer (received ${String(entryId)})`, 400, { entryId })
  }
}

export interface FtsRepoDeps {
  redact(text: string): string
  isDeleted(conversationId: number): boolean
  getLiveTitle(conversationId: number): string | undefined
  getLiveSearchMeta?(conversationId: number): { title: string; profileId: string; ownedBy: ConversationOwnership; updatedAt: number } | undefined
  markFtsRebuiltInTx(tx: SqliteExecutor): Promise<void>
  onFtsRebuilt(): void
}

export class FtsRepo {
  private ftsRebuildChain: Promise<void> = Promise.resolve()
  private ftsRebuildOverlay: FtsOverlayOp[] | null = null

  constructor(private readonly queue: SqliteMirrorQueue, private readonly deps: FtsRepoDeps) {}

  recordTitleChangeOverlay(conversationId: number, redactedTitle: string): void {
    this.ftsRebuildOverlay?.push({ op: 'updateTitle', conversationId, title: redactedTitle })
  }
  recordDeleteConvOverlay(conversationId: number): void {
    this.ftsRebuildOverlay?.push({ op: 'deleteConv', conversationId })
  }
  updateTitleInTx(tx: SqliteExecutor, conversationId: number, redactedTitle: string): Promise<void> {
    return tx.run('UPDATE helmx_conversation_fts SET title = ? WHERE rowid IN (SELECT fts_rowid FROM helmx_fts_map WHERE conversation_id = ?)', redactedTitle, conversationId)
  }
  async deleteByConversationInTx(tx: SqliteExecutor, conversationId: number): Promise<void> {
    await tx.run('DELETE FROM helmx_conversation_fts WHERE rowid IN (SELECT fts_rowid FROM helmx_fts_map WHERE conversation_id = ?)', conversationId)
    await tx.run('DELETE FROM helmx_fts_map WHERE conversation_id = ?', conversationId)
  }

  private async deleteEntryInTx(tx: SqliteExecutor, conversationId: number, entryId: number): Promise<void> {
    const existing = await tx.get<{ fts_rowid: number }>('SELECT fts_rowid FROM helmx_fts_map WHERE conversation_id = ? AND entry_id = ?', conversationId, entryId)
    if (existing !== undefined) {
      await tx.run('DELETE FROM helmx_conversation_fts WHERE rowid = ?', existing.fts_rowid)
      await tx.run('DELETE FROM helmx_fts_map WHERE conversation_id = ? AND entry_id = ?', conversationId, entryId)
    }
  }

  index(conversationId: number, entryId: number, title: string, body: string): void {
    assertValidFtsEntryId(entryId)
    this.queue.assertWritable()
    const safeTitle = this.deps.redact(title), safeBody = this.deps.redact(body)
    this.ftsRebuildOverlay?.push({ op: 'upsert', conversationId, entryId, title: safeTitle, body: safeBody })
    this.queue.enqueue(() =>
      this.queue.db.transaction(async (tx) => {
        await this.deleteEntryInTx(tx, conversationId, entryId)
        await tx.run('INSERT INTO helmx_conversation_fts (conversation_id, entry_id, title, body) VALUES (?, ?, ?, ?)', conversationId, entryId, safeTitle, safeBody)
        const inserted = await tx.get<{ rid: number }>('SELECT last_insert_rowid() AS rid')
        await tx.run('INSERT INTO helmx_fts_map (conversation_id, entry_id, fts_rowid) VALUES (?, ?, ?)', conversationId, entryId, inserted!.rid)
      }),
    )
  }

  async search(query: string, options?: SearchOptions): Promise<ConversationSearchResponse> {
    const validated = validateSearchOptions(options)
    await this.queue.flushPublic()
    const parsed = parseSearchTerms(query)
    const sqlQuery = buildFtsSearchSql(parsed, validated)
    if (!sqlQuery) return { hits: [], hasMore: false }
    const rows = await this.queue.db.all<{ conversation_id: number; entry_id: unknown; title: string; body: string }>(sqlQuery.sql, ...sqlQuery.params)
    const seen = new Set<string>(), bodyMatchedConvs = new Set<number>(), titleOnlyConvs = new Set<number>()
    const candidates: Array<{ hit: SearchHit; isBodyMatch: boolean }> = []
    for (const r of rows) {
      if (this.deps.isDeleted(r.conversation_id)) continue
      if (typeof r.entry_id !== 'number' || !Number.isSafeInteger(r.entry_id) || r.entry_id <= 0) {
        throw new HelmxError('fts_corrupt', `Corrupt FTS row: expected positive integer entry_id, got ${typeof r.entry_id} (${String(r.entry_id)})`, 500, { conversationId: r.conversation_id, entryId: r.entry_id })
      }
      const key = rowKey(r.conversation_id, r.entry_id)
      if (seen.has(key)) continue
      seen.add(key)
      const liveMeta = this.deps.getLiveSearchMeta?.(r.conversation_id)
      const title = this.deps.redact(liveMeta?.title ?? this.deps.getLiveTitle(r.conversation_id) ?? r.title)
      const metaFields = liveMeta ? { profileId: liveMeta.profileId, ownedBy: liveMeta.ownedBy, updatedAt: liveMeta.updatedAt } : {}
      const { snippet, highlights } = buildSearchSnippet(this.deps.redact(r.body), parsed.terms)
      if (highlights.length > 0) {
        bodyMatchedConvs.add(r.conversation_id)
        candidates.push({ isBodyMatch: true, hit: { conversationId: r.conversation_id, entryId: r.entry_id, ...(title ? { title } : {}), ...metaFields, snippet, highlights } })
      } else if (!titleOnlyConvs.has(r.conversation_id) && !bodyMatchedConvs.has(r.conversation_id)) {
        titleOnlyConvs.add(r.conversation_id)
        candidates.push({ isBodyMatch: false, hit: { conversationId: r.conversation_id, ...(title ? { title } : {}), ...metaFields, snippet, highlights } })
      }
    }
    const targetCount = sqlQuery.offset + sqlQuery.limit + 1
    const out: SearchHit[] = []
    for (const c of candidates) {
      if (!c.isBodyMatch && bodyMatchedConvs.has(c.hit.conversationId)) continue
      out.push(c.hit)
      if (out.length >= targetCount) break
    }
    return { hits: out.slice(sqlQuery.offset, sqlQuery.offset + sqlQuery.limit), hasMore: out.length > sqlQuery.offset + sqlQuery.limit }
  }

  removeEntries(conversationId: number, entryIds: ReadonlyArray<number>): void {
    if (entryIds.length === 0) return
    for (const entryId of entryIds) assertValidFtsEntryId(entryId)
    this.queue.assertWritable()
    const ids = [...entryIds]
    this.ftsRebuildOverlay?.push({ op: 'removeEntries', conversationId, entryIds: ids })
    this.queue.enqueue(() =>
      this.queue.db.transaction(async (tx) => {
        for (const entryId of ids) await this.deleteEntryInTx(tx, conversationId, entryId)
      }),
    )
  }

  async rebuild(replay: FtsReplay): Promise<void> {
    this.queue.assertWritable()
    const run = this.ftsRebuildChain.then(() => this.runRebuild(replay))
    this.ftsRebuildChain = run.then(() => undefined, () => undefined)
    return run
  }
  waitForRebuild(): Promise<void> { return this.ftsRebuildChain }

  private async runRebuild(replay: FtsReplay): Promise<void> {
    this.queue.assertWritable()
    await this.queue.flushPublic()
    const overlay: FtsOverlayOp[] = []
    this.ftsRebuildOverlay = overlay
    try {
      const batch = new Map<string, RebuildRow>()
      await replay((conversationId, entryId, title, body) => {
        assertValidFtsEntryId(entryId)
        batch.set(rowKey(conversationId, entryId), [conversationId, entryId, this.deps.redact(title), this.deps.redact(body)])
      })
      await this.queue.drainQuiescent()
      this.queue.assertWritable()
      for (const op of overlay) {
        if (op.op === 'upsert') batch.set(rowKey(op.conversationId, op.entryId), [op.conversationId, op.entryId, op.title, op.body])
        else if (op.op === 'removeEntries') { for (const id of op.entryIds) batch.delete(rowKey(op.conversationId, id)) }
        else if (op.op === 'deleteConv') {
          const prefix = `${op.conversationId}\0`
          for (const k of [...batch.keys()]) { if (k.startsWith(prefix)) batch.delete(k) }
        } else {
          const prefix = `${op.conversationId}\0`
          for (const [k, row] of batch) { if (k.startsWith(prefix)) row[2] = op.title }
        }
      }
      for (const [key, row] of [...batch.entries()]) {
        if (this.deps.isDeleted(row[0])) { batch.delete(key); continue }
        const liveTitle = this.deps.getLiveTitle(row[0])
        if (liveTitle !== undefined) row[2] = this.deps.redact(liveTitle)
      }
      this.ftsRebuildOverlay = null
      await this.queue.db.transaction(async (tx) => {
        await tx.exec('DELETE FROM helmx_conversation_fts')
        await tx.exec('DELETE FROM helmx_fts_map')
        let nextRowId = 0
        for (const [conversationId, entryId, title, body] of batch.values()) {
          nextRowId += 1
          await tx.run('INSERT INTO helmx_conversation_fts (rowid, conversation_id, entry_id, title, body) VALUES (?, ?, ?, ?, ?)', nextRowId, conversationId, entryId, title, body)
          await tx.run('INSERT INTO helmx_fts_map (conversation_id, entry_id, fts_rowid) VALUES (?, ?, ?)', conversationId, entryId, nextRowId)
        }
        await this.deps.markFtsRebuiltInTx(tx)
      })
      this.deps.onFtsRebuilt()
    } finally {
      if (this.ftsRebuildOverlay === overlay) this.ftsRebuildOverlay = null
    }
  }
}
