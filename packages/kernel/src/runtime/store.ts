import type { ConversationListSort, ConversationOwnership, ConversationSearchResponse } from '@helmx/protocol'
import { ENCRYPTED_RESET_DOC_PREFIX, ENCRYPTED_SESSION_DOC_PREFIX } from '../plugins/encrypted-session-doc.js'
import type { KernelDiagnosticSink } from './diagnostics.js'
import type { SearchOptions } from './fts-search.js'
import type { HelmxDatabase } from './sqlite.js'
import { AskRepo, type AskRow } from './store/ask-repo.js'
import { ArtifactRepo, type ArtifactRow } from './store/artifact-repo.js'
import { ConversationRepo, summaryOf, type ConvMeta, type ConversationListPosition, type ConversationSummaryInput } from './store/conversation-repo.js'
import { ConversationRequestRepo } from './store/conversation-request-repo.js'
import { FtsRepo } from './store/fts-repo.js'
import { PluginDocRepo, PluginKvRepo, PluginSessionDocRepo } from './store/scoped-json-mirror-repo.js'
import { SeqRepo } from './store/seq-repo.js'
import { TombstoneRepo } from './store/tombstone-repo.js'
import { SqliteMirrorQueue } from './store/write-queue.js'

export { summaryOf, type ConvMeta, type ConversationListPosition, type ConversationSummaryInput }

interface HelmxStoreOptions {
  readonly onError?: (error: unknown) => void
  readonly onDiagnostic?: KernelDiagnosticSink
  readonly redact?: (text: string) => string
}

export class HelmxStore {
  private readonly db: HelmxDatabase['db']
  private readonly queue: SqliteMirrorQueue
  readonly conversationRequests: ConversationRequestRepo
  private readonly convRepo: ConversationRepo
  private readonly askRepo: AskRepo
  private askVersion = 0
  private readonly artifactRepo: ArtifactRepo
  private readonly docRepo: PluginDocRepo
  private readonly sessionDocRepo: PluginSessionDocRepo
  private readonly kvRepo: PluginKvRepo
  private readonly seqRepo: SeqRepo
  private readonly tombstoneRepo: TombstoneRepo
  private readonly ftsRepo: FtsRepo
  ftsRedact: (text: string) => string = (t) => t
  private encryptedDocWrite?: Promise<void>
  private readonly sessionResets = new Map<number, number>()
  get pendingEncryptedDocWrites(): Promise<void> | undefined { return this.encryptedDocWrite }

  constructor(database: HelmxDatabase, options: HelmxStoreOptions = {}) {
    this.db = database.db
    this.queue = new SqliteMirrorQueue(this.db, {
      onError: options.onError, onDiagnostic: options.onDiagnostic, redact: options.redact, fallbackRedact: () => this.ftsRedact,
    })
    this.tombstoneRepo = new TombstoneRepo(this.queue)
    this.conversationRequests = new ConversationRequestRepo(this.queue, id => this.isDeleted(id), options.redact ?? (text => this.ftsRedact(text)))
    this.convRepo = new ConversationRepo(this.queue, (id) => this.tombstoneRepo.isDeleted(id))
    this.askRepo = new AskRepo(this.queue)
    this.artifactRepo = new ArtifactRepo(this.queue)
    this.docRepo = new PluginDocRepo(this.queue)
    this.sessionDocRepo = new PluginSessionDocRepo(this.queue)
    this.kvRepo = new PluginKvRepo(this.queue)
    this.seqRepo = new SeqRepo(this.queue)
    this.ftsRepo = new FtsRepo(this.queue, {
      redact: (t) => this.ftsRedact(t),
      isDeleted: (id) => this.tombstoneRepo.isDeleted(id),
      getLiveTitle: (id) => this.convRepo.getLiveTitle(id),
      getLiveSearchMeta: (id) => this.convRepo.getLiveSearchMeta(id),
      markFtsRebuiltInTx: (tx) => this.seqRepo.markFtsRebuiltInTx(tx),
      onFtsRebuilt: () => this.seqRepo.markFtsSchemaCurrent(),
    })
  }

  get error(): unknown { return this.queue.error }
  get needsFtsRebuild(): boolean { return this.seqRepo.needsFtsRebuild }
  get eventSeqNow(): number { return this.seqRepo.eventSeqNow }
  isDeleted(id: number): boolean { return this.tombstoneRepo.isDeleted(id) }
  tombstoneParentOf(id: number): number | undefined { return this.tombstoneRepo.parentOf(id) }
  setEventSeq(seq: number): void { this.seqRepo.setEventSeq(seq) }

  async load(): Promise<void> {
    await this.tombstoneRepo.load()
    await this.convRepo.load(this.db)
    await this.sessionDocRepo.load(this.db)
    for (const r of [this.askRepo, this.artifactRepo, this.docRepo, this.kvRepo, this.seqRepo]) {
      await r.load()
    }
  }

  get conversationQueryRevision(): number { return this.convRepo.queryRevision }
  listConvs(): ConvMeta[] { return this.convRepo.list() }
  scanConvs(sort: ConversationListSort, after?: ConversationListPosition, conversationIds?: readonly number[]) {
    return this.convRepo.scan(sort, after, conversationIds)
  }
  scanConvsByRecency() { return this.convRepo.scanByRecency() }
  scanConversationParents(): Iterable<{ id: number; parentConversationId: number }> { return this.convRepo.scanParents() }
  conversationChildren(id: number) { return this.convRepo.childrenOf(id) }
  getConv(id: number): ConvMeta | undefined { return this.convRepo.get(id) }
  async hasPersistedConversationReferences(id: number): Promise<boolean> {
    // Session documents can outlive the plugin registration that defined their membership field.
    const row = await this.db.get(`SELECT 1 FROM (SELECT ? AS id) AS target WHERE
      EXISTS (SELECT 1 FROM helmx_plugin_session_docs WHERE conversation_id = target.id) OR
      EXISTS (SELECT 1 FROM helmx_conversation_requests WHERE conversation_id = target.id) OR
      EXISTS (SELECT 1 FROM helmx_asks WHERE conversation_id = target.id) OR
      EXISTS (SELECT 1 FROM helmx_artifacts WHERE conversation_id = target.id) OR
      EXISTS (SELECT 1 FROM helmx_fts_map WHERE conversation_id = target.id) OR
      EXISTS (SELECT 1 FROM helmx_conversations WHERE parent_conversation_id = target.id) OR
      EXISTS (SELECT 1 FROM helmx_tombstone_parents WHERE parent_conversation_id = target.id)`, id)
    return row !== undefined
  }
  setLastEntryId(id: number, lastEntryId: number): void { this.convRepo.setLastEntryId(id, lastEntryId) }
  getConversationTouch(id: number) { return this.convRepo.getTouch(id) }
  setConversationTouch(id: number, touchedAt: number, through: number): boolean { return this.convRepo.setTouch(id, touchedAt, through) }
  setConvOwnership(id: number, owner: ConversationOwnership): boolean {
    return this.convRepo.setOwnership(id, owner)
  }
  async registerConv(meta: ConvMeta, creationKey: string | undefined, plan?: {
    membership: { pluginId: string; name: string; json: string }
    reserve(id: number): (committed: boolean) => void
  }): Promise<void> {
    const settle = plan?.reserve(meta.id)
    let committed = false
    try {
      this.upsertConv(meta, creationKey, plan?.membership)
      await this.flushPublic()
      committed = true
    } finally { settle?.(committed) }
  }
  upsertConv(meta: ConvMeta, creationKey?: string, membership?: { pluginId: string; name: string; json: string }): void {
    const id = meta.id
    const doc = membership && this.sessionDocRepo.stage(membership.pluginId, membership.name, id, membership.json)
    this.convRepo.upsert(meta, {
      redactTitle: (t) => this.ftsRedact(t),
      recordTitleChangeOverlay: (id, t) => this.ftsRepo.recordTitleChangeOverlay(id, t),
      updateTitleInTx: (tx, id, t) => this.ftsRepo.updateTitleInTx(tx, id, t),
    }, creationKey === undefined ? doc?.write : async tx => {
      await doc?.write(tx)
      await this.conversationRequests.bindCreationInTx(tx, creationKey, id)
    }, doc?.publish)
  }
  deleteConv(id: number, opts?: { preserveArtifacts?: boolean }): void {
    this.queue.assertWritable()
    const preserveArtifacts = opts?.preserveArtifacts === true
    const retainedParentId = preserveArtifacts ? this.convRepo.get(id)?.parentConversationId : undefined
    this.convRepo.deleteInMemory(id)
    this.tombstoneRepo.markDeletedInMemory(id, retainedParentId)
    this.ftsRepo.recordDeleteConvOverlay(id)
    this.askRepo.deleteByConversationInMemory(id)
    if (!preserveArtifacts) this.artifactRepo.deleteByConversationInMemory(id)
    this.sessionDocRepo.deleteByConversationInMemory(id)
    this.sessionResets.delete(id)
    this.queue.enqueue(() =>
      this.db.transaction(async (tx) => {
        await this.tombstoneRepo.insertInTx(tx, id, Date.now(), retainedParentId)
        await this.convRepo.deleteInTx(tx, id)
        await this.conversationRequests.clearResultsInTx(tx, id)
        await this.askRepo.deleteByConversationInTx(tx, id)
        if (!preserveArtifacts) await this.artifactRepo.deleteByConversationInTx(tx, id)
        await this.ftsRepo.deleteByConversationInTx(tx, id)
        await this.sessionDocRepo.deleteByConversationInTx(tx, id)
      }),
    )
  }

  /** A pending-set bump preserves only AskDocs already current at the previous conversation sequence. */
  advancePendingAskState(conversationId: number): void {
    this.queue.assertWritable()
    const updatedAt = Date.now()
    const previous = this.convRepo.advanceStateInMemory(conversationId, updatedAt)
    if (previous === undefined) return
    const next = previous + 1
    this.askRepo.advancePendingWatermarksInMemory(conversationId, previous, next)
    this.queue.enqueue(() => this.db.transaction(async (tx) => {
      await this.convRepo.advanceStateInTx(tx, conversationId, next, updatedAt)
      await this.askRepo.advancePendingWatermarksInTx(tx, conversationId, previous, next)
    }))
  }

  listAsks(status?: string): AskRow[] { return this.askRepo.list(status) }
  listAsksByConversation(conversationId: number, status?: string): AskRow[] { return this.askRepo.listByConversation(conversationId, status) }
  countAsksByConversation(conversationId: number, status?: string): number { return this.askRepo.countByConversation(conversationId, status) }
  getAsk(id: string): AskRow | undefined { return this.askRepo.get(id) }
  earliestPendingAskCreatedAt(conversationId: number): number | undefined { return this.askRepo.earliestPendingCreatedAt(conversationId) }
  // Tree queries can see the pending set before the corresponding public events are flushed.
  get askQueryRevision(): number { return this.askVersion }
  putAsk(row: AskRow): void {
    this.askRepo.put(row)
    this.askVersion++
  }
  deletePendingAsk(id: string): boolean {
    if (!this.askRepo.deletePending(id)) return false
    this.askVersion++
    return true
  }

  listArtifacts(conversationId?: number): ArtifactRow[] { return this.artifactRepo.list(conversationId) }
  getArtifact(id: string): ArtifactRow | undefined { return this.artifactRepo.get(id) }
  putArtifact(row: ArtifactRow): void { this.artifactRepo.put(row) }
  deleteArtifactsByConversation(conversationId: number): string[] { return this.artifactRepo.deleteByConversation(conversationId) }

  getPluginDoc(pluginId: string, name: string): string | undefined { return this.docRepo.get(pluginId, name) }
  putPluginDoc(pluginId: string, name: string, valueJson: string, options?: { prevalidated?: boolean }): void { this.docRepo.put(pluginId, name, valueJson, options) }
  deleteGlobalPluginDocs(pluginId: string): void { this.docRepo.deleteGlobalPluginDocs(pluginId) }

  getPluginSessionDoc(pluginId: string, name: string, conversationId: number): string | undefined { return this.sessionDocRepo.get(pluginId, name, conversationId) }
  putPluginSessionDoc(pluginId: string, name: string, conversationId: number, valueJson: string, options?: { prevalidated?: boolean }): void {
    this.sessionDocRepo.put(pluginId, name, conversationId, valueJson, options)
    if (name.startsWith(ENCRYPTED_SESSION_DOC_PREFIX) || name.startsWith(ENCRYPTED_RESET_DOC_PREFIX)) this.trackEncryptedDocWrites()
  }
  private trackEncryptedDocWrites(): void {
    const write = this.queue.flushPublic()
    this.encryptedDocWrite = write
    void write.then(() => {
      if (this.encryptedDocWrite === write) this.encryptedDocWrite = undefined
    }, () => { /* Keep the rejected barrier so the next transcript commit cannot proceed. */ })
  }
  deletePluginSessionDoc(pluginId: string, name: string, conversationId: number): void { this.sessionDocRepo.delete(pluginId, name, conversationId) }
  deletePluginSessionDocs(pluginId: string): void { this.sessionDocRepo.deleteByPlugin(pluginId) }
  listPluginSessionDocConversations(pluginId: string, name: string): number[] { return this.sessionDocRepo.listConversations(pluginId, name) }
  encryptedSessionContexts() { return this.sessionDocRepo.encryptedContexts() }
  applyEncryptedSessionReset(conversationId: number, resetEntryId: number, model: readonly unknown[] | undefined): void {
    this.sessionResets.set(conversationId, resetEntryId)
    if (this.sessionDocRepo.applyEncryptedReset(conversationId, resetEntryId, model)) this.trackEncryptedDocWrites()
  }
  activateEncryptedSessionContext(doc: ReturnType<HelmxStore['encryptedSessionContexts']>[number], entryId: number): void {
    this.sessionDocRepo.activate(doc, entryId)
  }
  lastSessionReset(conversationId: number): number | undefined { return this.sessionResets.get(conversationId) }

  getPluginKv(pluginId: string, namespace: string, key: string): { valueJson: string; updatedAt: number } | undefined { return this.kvRepo.get(pluginId, namespace, key) }
  putPluginKv(pluginId: string, namespace: string, key: string, valueJson: string, options?: { prevalidated?: boolean; updatedAt?: number }): number {
    return this.kvRepo.put(pluginId, namespace, key, valueJson, options)
  }
  deletePluginKvKey(pluginId: string, namespace: string, key: string): boolean { return this.kvRepo.deleteKey(pluginId, namespace, key) }
  listPluginKv(pluginId: string, namespace: string, opts?: { prefix?: string; limit?: number; cursor?: string }) { return this.kvRepo.list(pluginId, namespace, opts) }
  clearPluginKvNamespace(pluginId: string, namespace: string): void { this.kvRepo.clearNamespace(pluginId, namespace) }
  deletePluginKv(pluginId: string): void { this.kvRepo.deletePlugin(pluginId) }

  indexFts(conversationId: number, entryId: number, title: string, body: string): void { this.ftsRepo.index(conversationId, entryId, title, body) }
  search(query: string, options?: SearchOptions): Promise<ConversationSearchResponse> { return this.ftsRepo.search(query, options) }
  removeFtsEntries(conversationId: number, entryIds: ReadonlyArray<number>): void { this.ftsRepo.removeEntries(conversationId, entryIds) }
  rebuildFts(replay: (index: (conversationId: number, entryId: number, title: string, body: string) => void) => Promise<void>): Promise<void> {
    return this.ftsRepo.rebuild(replay)
  }

  flushPublic(): Promise<void> { return this.queue.flushPublic() }
  async close(): Promise<unknown> { await this.ftsRepo.waitForRebuild(); return this.queue.close() }
}
