/**
 * Plugin-isolated derived SQLite FTS5 + backlinks search engine and Omnibox / `@`
 * completion presenters for `builtin:notes`.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import {
  HelmxError,
  pickDefinedFields,
  splitSearchTerms,
  type ContextReference,
  type HelmxHostApi,
  type PluginSearchItem,
  type ScopedNodeFs,
} from '@helmx/protocol'
import { compactOneLine } from '../search-utils.js'
import { createSerialQueue } from '../shared-helpers.js'
import {
  NOTES_DEFAULT_VAULT_ID,
  NOTES_PLUGIN_ID,
  type NoteSummary,
  type NoteCompletionItem,
  type NoteBacklink,
  type NotesVaultInfo,
  type SearchNoteHit,
  type SearchNotesInput,
} from './contracts.js'
import type { MarkdownSection } from './markdown-headings.js'
import { extractNoteLinkOccurrences } from './link-occurrences.js'
import { normalizeNoteSourceText, parseNoteMarkdown } from './note-markdown.js'
import { countLineBreaks } from './text-primitives.js'
import { buildNoteDeepLinkTarget, formatNoteReferenceId, normalizeVaultIdParam } from './sources.js'
import { withNoteBinding } from './navigation.js'
import type { VaultRegistry } from './vault-registry.js'
import {
  mapVaultFiles, readScannedNote, scanVaultTreeEntriesWithFs, type ScannedVaultTreeSnapshot, type RawNoteSaveResult,
} from './vault.js'
import { normalizeNoteFolderRelPath, normalizeNoteRelPath } from './vault-path.js'

export const NOTES_SEARCH_INDEX_FILENAME = 'notes-index.sqlite' as const
export const NOTES_INDEX_SCHEMA_VERSION = 6 as const

const REMOTE_VAULT_SYNC_TTL_MS = 5000
const DEFAULT_SEARCH_LIMIT = 20
const MAX_SEARCH_LIMIT = 100
const MAX_SEARCH_OFFSET = 10_000
const MAX_SEARCH_TERMS = 32
const MAX_SEARCH_QUERY_CHARS = 1000
const SNIPPET_MAX_CHARS = 140
const SNIPPET_LEAD_CHARS = 40
const CANDIDATE_OVERFETCH_LIMIT = 250

interface SyncTarget {
  id: string
  fs: ScopedNodeFs
  signal?: AbortSignal
  tree?: ScannedVaultTreeSnapshot
  verifyContent?: true | ReadonlySet<string>
}
export type UpsertSingleNoteInput = Omit<RawNoteSaveResult, 'sha256'> & { title?: string; sha256?: string }
export interface NotesSearchQuery extends SearchNotesInput {
  vaultIds?: readonly string[]
  visible?: (vault: string, path: string) => boolean
}
export type NotesSearchHit = Omit<SearchNoteHit, 'target' | 'nodeId'>
export interface NotesSearchPageResult { hits: NotesSearchHit[]; hasMore: boolean }
export interface NotesIndexStats { fileCount: number; linkCount: number; vaultCount: number }

export const resolveNotesIndexDbPath = (dataDir: string): string => path.join(dataDir, NOTES_SEARCH_INDEX_FILENAME)

const INDEX_DDL = `
CREATE TABLE IF NOT EXISTS note_index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS note_files (
  vault_id TEXT NOT NULL, rel_path TEXT NOT NULL, mtime_ms INTEGER NOT NULL,
  size INTEGER NOT NULL, sha256 TEXT NOT NULL, title TEXT NOT NULL,
  excerpt TEXT NOT NULL, preview TEXT NOT NULL DEFAULT '',
  modified_at INTEGER NOT NULL, PRIMARY KEY (vault_id, rel_path)
);
CREATE VIRTUAL TABLE IF NOT EXISTS note_fts USING fts5(
  vault_id UNINDEXED, rel_path UNINDEXED, title, body, tokenize='trigram'
);
CREATE TABLE IF NOT EXISTS note_links (
  from_vault TEXT NOT NULL, from_path TEXT NOT NULL,
  to_vault TEXT NOT NULL, to_path TEXT NOT NULL, raw_target TEXT NOT NULL,
  line INTEGER NOT NULL, end_line INTEGER NOT NULL, excerpt TEXT NOT NULL, heading TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_note_links_to ON note_links (to_vault, to_path);
CREATE INDEX IF NOT EXISTS idx_note_links_from ON note_links (from_vault, from_path);`

const REQUIRED_TABLES = ['note_index_meta', 'note_files', 'note_fts', 'note_links'] as const
const VAULT_FILES = 'SELECT rel_path, mtime_ms, size, sha256 FROM note_files WHERE vault_id = ?'
const SQL = {
  upsertFile: `INSERT INTO note_files (vault_id, rel_path, mtime_ms, size, sha256, title, excerpt, preview, modified_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(vault_id, rel_path) DO UPDATE SET
      mtime_ms = excluded.mtime_ms, size = excluded.size, sha256 = excluded.sha256,
      title = excluded.title, excerpt = excluded.excerpt, preview = excluded.preview, modified_at = excluded.modified_at`,
  deleteFile: 'DELETE FROM note_files WHERE vault_id = ? AND rel_path = ?',
  deleteFts: 'DELETE FROM note_fts WHERE vault_id = ? AND rel_path = ?',
  insertFts: 'INSERT INTO note_fts (vault_id, rel_path, title, body) VALUES (?, ?, ?, ?)',
  deleteLinks: 'DELETE FROM note_links WHERE from_vault = ? AND from_path = ?',
  insertLink: 'INSERT INTO note_links (from_vault, from_path, to_vault, to_path, raw_target, line, end_line, excerpt, heading) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  deleteVaultFiles: 'DELETE FROM note_files WHERE vault_id = ?',
  deleteVaultFts: 'DELETE FROM note_fts WHERE vault_id = ?',
  deleteVaultLinks: 'DELETE FROM note_links WHERE from_vault = ?',
  listVaultFiles: VAULT_FILES,
  listChangedFiles: `${VAULT_FILES} AND rel_path IN (SELECT value FROM json_each(?))`,
  listVaultSummaries: 'SELECT rel_path, title, excerpt, preview, modified_at, size FROM note_files WHERE vault_id = ? ORDER BY modified_at DESC, rel_path ASC',
  listDistinctVaults: 'SELECT DISTINCT vault_id FROM note_files',
  backlinks: `SELECT nf.vault_id AS vault, nf.rel_path AS path, nf.title AS title, nl.line AS line, nl.end_line AS end_line, nl.excerpt AS excerpt, nl.heading AS heading, nf.sha256 AS revision
    FROM note_links nl JOIN note_files nf ON nf.vault_id = nl.from_vault AND nf.rel_path = nl.from_path
    WHERE nl.to_vault = ? AND nl.to_path = ? AND NOT (nl.from_vault = ? AND nl.from_path = ?)
    ORDER BY nf.modified_at DESC, nf.rel_path ASC, nf.vault_id ASC, nl.line ASC, nl.end_line ASC`,
  countFiles: 'SELECT COUNT(*) AS count FROM note_files',
  countLinks: 'SELECT COUNT(*) AS count FROM note_links',
  countVaults: 'SELECT COUNT(DISTINCT vault_id) AS count FROM note_files',
} as const

const HIT_FIELDS = 'nf.vault_id AS vault, nf.rel_path AS path, nf.title, nf.excerpt, nf.modified_at AS modifiedAt, nf.sha256 AS revision'
const LIKE_TERM_EXPR = "(lower(f.title) LIKE ? ESCAPE '\\' OR lower(nf.rel_path) LIKE ? ESCAPE '\\' OR lower(f.body) LIKE ? ESCAPE '\\')"

const sha256Hex = (input: string): string => createHash('sha256').update(input, 'utf8').digest('hex')
const asciiLower = (text: string): string => text.replace(/[A-Z]/g, (ch) => ch.toLowerCase())
const escapeLikePattern = (term: string): string => term.replace(/[\\_%]/g, '\\$&')
const likePattern = (term: string) => `%${escapeLikePattern(asciiLower(term))}%`
const quoteFtsPhrase = (term: string): string => `"${term.replace(/"/g, '""')}"`
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff

function parseQueryTerms(rawQuery: string) {
  const cleanedQuery = rawQuery.replace(/\0/g, ' ').trim()
  if (cleanedQuery.length > MAX_SEARCH_QUERY_CHARS) {
    throw new HelmxError('validation_error', `Search query exceeds maximum length of ${MAX_SEARCH_QUERY_CHARS} characters`, 400, {
      maxLength: MAX_SEARCH_QUERY_CHARS, length: cleanedQuery.length,
    })
  }
  const seen = new Set<string>()
  const terms: string[] = []
  const trigramTerms: string[] = []
  const shortTerms: string[] = []
  for (const token of splitSearchTerms(cleanedQuery)) {
    if (!token) continue
    const key = token.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    if (terms.length >= MAX_SEARCH_TERMS) {
      throw new HelmxError('validation_error', `Search query exceeds maximum of ${MAX_SEARCH_TERMS} distinct terms`, 400, { maxTerms: MAX_SEARCH_TERMS })
    }
    terms.push(token)
    ;(Array.from(token).length >= 3 ? trigramTerms : shortTerms).push(token)
  }
  return { query: cleanedQuery.toLowerCase(), folded: [...seen], terms, trigramTerms, shortTerms }
}

const normalizeLimit = (limit: number | undefined): number =>
  typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1 ? DEFAULT_SEARCH_LIMIT : Math.min(MAX_SEARCH_LIMIT, Math.floor(limit))

const normalizePlainText = (raw: string): string =>
  raw
    .replace(/```[\s\S]*?```/g, (b) => b.replace(/```[^\n]*\n?|```/g, ' '))
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_`~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

function clipPlainText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  let end = Math.max(1, maxChars - 1)
  if (end < text.length && isLowSurrogate(text.charCodeAt(end))) end -= 1
  return `${text.slice(0, end).trimEnd()}…`
}

function buildPlainSnippet(rawBody: string, fallbackExcerpt: string, terms: readonly string[]): string {
  const plain = normalizePlainText(rawBody)
  if (!plain) return clipPlainText(fallbackExcerpt.replace(/\s+/g, ' ').trim(), SNIPPET_MAX_CHARS)

  let firstStart = -1
  let firstEnd = -1
  for (const term of terms) {
    if (!term) continue
    const hit = new RegExp(escapeRegExp(term), 'i').exec(plain)
    if (hit && (firstStart === -1 || hit.index < firstStart)) { firstStart = hit.index; firstEnd = hit.index + hit[0].length }
  }
  if (firstStart === -1) return clipPlainText(fallbackExcerpt.replace(/\s+/g, ' ').trim() || plain, SNIPPET_MAX_CHARS)
  if (plain.length <= SNIPPET_MAX_CHARS) return plain

  let start = Math.max(0, firstStart - SNIPPET_LEAD_CHARS)
  const width = Math.max(SNIPPET_MAX_CHARS, firstEnd - start)
  let end = Math.min(plain.length, start + width)
  if (end === plain.length) start = Math.max(0, end - width)
  if (start > 0 && start < plain.length && isLowSurrogate(plain.charCodeAt(start))) start += 1
  if (end > start && end < plain.length && isLowSurrogate(plain.charCodeAt(end))) end -= 1
  while (start < end && plain[start] === ' ') start += 1
  while (end > start && plain[end - 1] === ' ') end -= 1
  return `${start > 0 ? '…' : ''}${plain.slice(start, end)}${end < plain.length ? '…' : ''}`
}

type HitFields = Pick<NotesSearchHit, 'vault' | 'path' | 'title' | 'excerpt' | 'modifiedAt' | 'revision'>
type SearchCandidateRow = HitFields & { body: string; fts_rank: number | null }

function scoreCandidate(row: SearchCandidateRow, query: string, terms: readonly string[]): number | undefined {
  const title = row.title.toLowerCase()
  const path = row.path.toLowerCase()
  const body = row.body.toLowerCase()
  if (!terms.every(t => title.includes(t) || path.includes(t) || body.includes(t))) return undefined

  // Strict tier ordering: title (700..1000) > path (350..400) > body BM25 (200..295).
  let base: number
  if (title === query) base = 1000
  else if (title.startsWith(query)) base = 900
  else if (title.includes(query) || terms.every((t) => title.includes(t))) base = 800
  else if (terms.some((t) => title.includes(t))) base = 700
  else if (path.includes(query) || terms.every((t) => path.includes(t))) base = 400
  else if (terms.some((t) => path.includes(t))) base = 350
  else {
    const bonus = row.fts_rank !== null && Number.isFinite(row.fts_rank) ? Math.min(95, Math.max(0, Math.round(-row.fts_rank * 10))) : 0
    base = 200 + bonus
  }
  return base + (base >= 350 && terms.some((t) => body.includes(t)) ? 10 : 0)
}

/** Earliest occurrence of any term in the LF-normalized raw source (ties keep the longest term), as raw file lines. */
function locateFirstTermRange(source: string, terms: readonly string[]): { line: number; endLine?: number } | undefined {
  // Same folding as `scoreCandidate`; when toLowerCase() changes the length, positions no longer align
  // and a position-exact regex is used instead.
  const lowerSource = source.toLowerCase()
  const lengthStable = lowerSource.length === source.length
  let best: { start: number; end: number } | undefined
  for (const term of terms) {
    if (!term) continue
    let hit: { start: number; end: number } | undefined
    if (lengthStable) {
      const lowerTerm = term.toLowerCase()
      const idx = lowerSource.indexOf(lowerTerm)
      if (idx !== -1) hit = { start: idx, end: idx + lowerTerm.length }
    } else {
      const match = new RegExp(escapeRegExp(term), 'iu').exec(source)
      if (match) hit = { start: match.index, end: match.index + match[0].length }
    }
    if (hit && (best === undefined || hit.start < best.start || (hit.start === best.start && hit.end > best.end))) best = hit
  }
  if (best === undefined) return undefined
  const line = 1 + countLineBreaks(source, 0, best.start)
  const endLine = line + countLineBreaks(source, best.start, best.end)
  return endLine > line ? { line, endLine } : { line }
}

function prepareNoteRow(vaultId: string, relPath: string, note: UpsertSingleNoteInput) {
  const { title, excerpt, preview } = parseNoteMarkdown(note.content, relPath)
  // Untrimmed normalized source keeps both FTS offsets and backlinks on raw file lines.
  const searchBody = normalizeNoteSourceText(note.content)
  return {
    vaultId, relPath, modifiedAt: Math.round(note.modifiedAt), size: Math.max(0, Math.round(note.size)),
    sha256: note.sha256 || sha256Hex(note.content), title: note.title?.trim() || title, excerpt, preview, searchBody,
    links: extractNoteLinkOccurrences(searchBody, vaultId, relPath),
  }
}

type PreparedNoteRow = ReturnType<typeof prepareNoteRow>

export class NotesSearchIndex {
  private readonly dbPath: string
  private db: DatabaseSync
  private readonly stmts = new Map<string, StatementSync>()
  private closed = false
  private rebuilt = false

  constructor(dbPath: string) {
    this.dbPath = dbPath
    this.db = this.openOrRebuildDatabase()
  }

  get wasRebuiltOnOpen(): boolean { return this.rebuilt }

  private stmt(sql: string): StatementSync {
    let cached = this.stmts.get(sql)
    if (!cached) { cached = this.db.prepare(sql); this.stmts.set(sql, cached) }
    return cached
  }

  private openOrRebuildDatabase(): DatabaseSync {
    if (this.dbPath !== ':memory:') mkdirSync(path.dirname(this.dbPath), { recursive: true })
    let handle: DatabaseSync | undefined
    try {
      handle = new DatabaseSync(this.dbPath)
      this.configurePragmas(handle)
      if (!this.isSchemaHealthy(handle)) { this.rebuildSchemaInPlace(handle); this.rebuilt = true }
      return handle
    } catch {
      try { handle?.close() } catch {}
      if (this.dbPath !== ':memory:') {
        for (const f of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) { try { unlinkSync(f) } catch {} }
      }
      const fresh = new DatabaseSync(this.dbPath)
      this.configurePragmas(fresh)
      this.rebuildSchemaInPlace(fresh)
      this.rebuilt = true
      return fresh
    }
  }

  private configurePragmas(db: DatabaseSync): void {
    if (this.dbPath !== ':memory:') db.exec('PRAGMA journal_mode = WAL;')
    db.exec('PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;')
  }

  private isSchemaHealthy(db: DatabaseSync): boolean {
    const names = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name))
    if (REQUIRED_TABLES.some((t) => !names.has(t))) return false
    const versionRow = db.prepare("SELECT value FROM note_index_meta WHERE key = 'schema_version'").get() as { value?: string } | undefined
    if (versionRow?.value !== String(NOTES_INDEX_SCHEMA_VERSION)) return false
    for (const table of ['note_files', 'note_fts', 'note_links'] as const) db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()
    return true
  }

  private rebuildSchemaInPlace(db: DatabaseSync): void {
    this.stmts.clear()
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec('DROP TABLE IF EXISTS note_links; DROP TABLE IF EXISTS note_fts; DROP TABLE IF EXISTS note_files; DROP TABLE IF EXISTS note_index_meta;')
      db.exec(INDEX_DDL)
      db.prepare("INSERT OR REPLACE INTO note_index_meta (key, value) VALUES ('schema_version', ?)").run(String(NOTES_INDEX_SCHEMA_VERSION))
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch {}
      throw err
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new HelmxError('notes_index_closed', 'Notes search index has been closed', 500)
  }

  private runInTransaction(fn: () => void): void {
    this.assertOpen()
    this.db.exec('BEGIN IMMEDIATE')
    try { fn(); this.db.exec('COMMIT') } catch (err) { try { this.db.exec('ROLLBACK') } catch {} throw err }
  }

  private writePreparedRow(row: PreparedNoteRow): void {
    this.stmt(SQL.upsertFile).run(row.vaultId, row.relPath, row.modifiedAt, row.size, row.sha256, row.title, row.excerpt, row.preview, row.modifiedAt)
    this.stmt(SQL.deleteFts).run(row.vaultId, row.relPath)
    this.stmt(SQL.insertFts).run(row.vaultId, row.relPath, row.title, row.searchBody)
    this.stmt(SQL.deleteLinks).run(row.vaultId, row.relPath)
    if (row.links.length > 0) {
      const insertLink = this.stmt(SQL.insertLink)
      for (const link of row.links) insertLink.run(row.vaultId, row.relPath, link.toVault, link.toPath, link.rawTarget, link.line, link.endLine, link.excerpt, link.heading ?? '')
    }
  }

  private deleteNoteRow(vaultId: string, relPath: string): void {
    this.stmt(SQL.deleteFile).run(vaultId, relPath)
    this.stmt(SQL.deleteFts).run(vaultId, relPath)
    this.stmt(SQL.deleteLinks).run(vaultId, relPath)
  }

  private deleteVaultRows(vaultId: string): void {
    this.stmt(SQL.deleteVaultFiles).run(vaultId)
    this.stmt(SQL.deleteVaultFts).run(vaultId)
    this.stmt(SQL.deleteVaultLinks).run(vaultId)
  }

  async syncVault({ id, fs, signal, tree, verifyContent }: SyncTarget) {
    this.assertOpen()
    const vaultId = normalizeVaultIdParam(id)
    const snapshot = tree ?? await scanVaultTreeEntriesWithFs(fs, { signal })
    const { onlyPaths } = snapshot
    const rows = onlyPaths
      ? this.stmt(SQL.listChangedFiles).all(vaultId, JSON.stringify([...onlyPaths]))
      : this.stmt(SQL.listVaultFiles).all(vaultId)
    const existing = new Map(rows.map(row => [row.rel_path as string, row]))
    const seen = new Set<string>()
    const changed: string[] = []
    for (const file of snapshot.entries) {
      let path: string
      try { path = normalizeNoteRelPath(file.relPath) } catch { continue }
      if (seen.has(path)) continue
      seen.add(path)
      const prior = existing.get(path)
      const verify = onlyPaths !== undefined || verifyContent === true || verifyContent?.has(path)
      if (!verify && prior && prior.mtime_ms === Math.round(file.mtimeMs) && prior.size === Math.max(0, Math.round(file.size))) continue
      changed.push(path)
    }

    const reads = await mapVaultFiles(changed, signal, async path => {
      const read = await readScannedNote(fs, path, signal)
      if (!read) return null
      const prior = existing.get(path)
      const modifiedAt = Math.round(read.mtimeMs)
      if (prior && prior.sha256 === read.sha256 && prior.mtime_ms === modifiedAt && prior.size === read.size) return
      return prepareNoteRow(vaultId, path, { ...read, path, modifiedAt })
    })
    signal?.throwIfAborted()
    const updates = reads.filter(row => row != null)
    // A partial scan stat-ed each queried path. A failed read of an existing file cannot undo a sibling’s confirmed absence.
    const complete = snapshot.complete && !reads.includes(null)
    const canRemove = complete || (snapshot.complete && onlyPaths !== undefined)
    const removedPaths = canRemove ? [...existing.keys()].filter(p => !seen.has(p)) : []
    if (updates.length || removedPaths.length) {
      this.runInTransaction(() => {
        for (const row of updates) this.writePreparedRow(row)
        for (const path of removedPaths) this.deleteNoteRow(vaultId, path)
      })
    }
    return {
      complete, updatedPaths: updates.map(row => row.relPath), removedPaths,
      summary: { vaultId, updated: updates.length, skipped: seen.size - updates.length, removed: removedPaths.length },
    }
  }

  listVaultSummaries(vaultId: string): NoteSummary[] {
    this.assertOpen()
    const rows = this.stmt(SQL.listVaultSummaries).all(normalizeVaultIdParam(vaultId)) as Array<{
      rel_path: string; title: string; excerpt: string; preview: string; modified_at: number; size: number
    }>
    return rows.map((row) => {
      const slashIdx = row.rel_path.lastIndexOf('/')
      return {
        path: row.rel_path, title: row.title, excerpt: row.excerpt,
        ...(row.preview ? { preview: row.preview } : {}),
        modifiedAt: row.modified_at, size: row.size,
        folder: slashIdx === -1 ? '' : row.rel_path.slice(0, slashIdx),
      }
    })
  }

  async syncAllVaults(vaults: readonly SyncTarget[], { preserveVaultIds = [], onComplete }: {
    preserveVaultIds?: Iterable<string>; onComplete?: (vaultId: string) => void
  } = {}) {
    this.assertOpen()
    const keepIds = new Set<string>()
    const completeIds: string[] = []
    let updatedNotes = 0
    let skippedNotes = 0
    let removedNotes = 0
    for (const vault of vaults) {
      const { summary, complete } = await this.syncVault(vault)
      keepIds.add(summary.vaultId)
      if (complete && !vault.tree?.onlyPaths) completeIds.push(vault.id)
      updatedNotes += summary.updated
      skippedNotes += summary.skipped
      removedNotes += summary.removed
    }
    const syncedVaults = keepIds.size
    for (const rawId of preserveVaultIds) {
      try { keepIds.add(normalizeVaultIdParam(rawId)) } catch {}
    }
    const staleVaults = (this.stmt(SQL.listDistinctVaults).all() as Array<{ vault_id: string }>)
      .map((r) => r.vault_id)
      .filter((id) => !keepIds.has(id))
    if (staleVaults.length > 0) this.runInTransaction(() => { for (const id of staleVaults) this.deleteVaultRows(id) })
    for (const id of completeIds) onComplete?.(id)
    return { syncedVaults, updatedNotes, skippedNotes, removedNotes, removedVaults: staleVaults.length }
  }

  upsertSingleNote(vaultId: string, note: UpsertSingleNoteInput): void {
    this.assertOpen()
    const prepared = prepareNoteRow(normalizeVaultIdParam(vaultId), normalizeNoteRelPath(note.path), note)
    this.runInTransaction(() => this.writePreparedRow(prepared))
  }

  removeSingleNote(vaultId: string, relPath: string): void {
    this.assertOpen()
    const v = normalizeVaultIdParam(vaultId)
    const p = normalizeNoteRelPath(relPath)
    this.runInTransaction(() => this.deleteNoteRow(v, p))
  }

  removeVault(vaultId: string): void {
    this.assertOpen()
    const v = normalizeVaultIdParam(vaultId)
    this.runInTransaction(() => this.deleteVaultRows(v))
  }

  search(options: NotesSearchQuery): NotesSearchHit[] { return this.searchPage(options).hits }

  searchPage(options: NotesSearchQuery): NotesSearchPageResult {
    this.assertOpen()
    const limit = normalizeLimit(options.limit)
    const offset = options.offset !== undefined && Number.isFinite(options.offset) ? Math.max(0, Math.min(MAX_SEARCH_OFFSET, Math.floor(options.offset))) : 0
    const vaultFilter = options.vault?.trim() ? normalizeVaultIdParam(options.vault) : undefined
    const folderFilter = options.folder?.trim() ? normalizeNoteFolderRelPath(options.folder) : undefined
    const { query, folded, terms, trigramTerms, shortTerms } = parseQueryTerms(options.query ?? '')

    const filterClauses: string[] = []
    const filterParams: Array<string | number> = []
    if (vaultFilter !== undefined) {
      filterClauses.push('AND nf.vault_id = ?')
      filterParams.push(vaultFilter)
    } else if (options.vaultIds !== undefined) {
      const normalizedIds = [...new Set(options.vaultIds.map((id) => normalizeVaultIdParam(id)))]
      if (normalizedIds.length === 0) return { hits: [], hasMore: false }
      filterClauses.push(`AND nf.vault_id IN (${normalizedIds.map(() => '?').join(', ')})`)
      filterParams.push(...normalizedIds)
    }
    if (folderFilter) {
      filterClauses.push("AND nf.rel_path LIKE ? ESCAPE '\\'")
      filterParams.push(`${escapeLikePattern(folderFilter)}/%`)
    }
    const filterSql = filterClauses.join(' ')

    // Filter before offset and candidate caps so inaccessible hits neither fill pages nor affect hasMore.
    const visibleRows = <T extends HitFields>(sql: string, args: (string | number)[], count: number, skip = 0): T[] => {
      if (!options.visible) return this.db.prepare(`${sql} LIMIT ? OFFSET ?`).all(...args, count, skip) as T[]
      const result: T[] = []
      for (const row of this.db.prepare(sql).iterate(...args) as Iterable<T>) {
        if (!options.visible(row.vault, row.path)) continue
        if (skip > 0) { skip--; continue }
        result.push(row)
        if (result.length === count) break
      }
      return result
    }
    if (terms.length === 0) {
      const rows = visibleRows<HitFields>(`SELECT ${HIT_FIELDS} FROM note_files nf WHERE 1 = 1 ${filterSql}
        ORDER BY nf.modified_at DESC, nf.rel_path ASC, nf.vault_id ASC`, filterParams, limit + 1, offset)
      return {
        hits: rows.slice(0, limit).map((row, idx) => ({
          ...row, snippet: clipPlainText(row.excerpt, SNIPPET_MAX_CHARS), score: Math.max(1, 100 - (offset + idx)),
        })),
        hasMore: rows.length > limit,
      }
    }

    const candidates = new Map<string, SearchCandidateRow>()
    const fetchCap = Math.max(CANDIDATE_OVERFETCH_LIMIT, (offset + limit + 1) * 5)
    const paths = trigramTerms.map(() => "lower(nf.rel_path) LIKE ? ESCAPE '\\'")
    // FTS ranks first. A second pass covers paths (and, without trigrams, all short matches).
    const collect = (fts: boolean) => {
      const where: string[] = []
      const params: string[] = []
      if (fts) {
        where.push('note_fts MATCH ?')
        params.push(trigramTerms.map(quoteFtsPhrase).join(' '))
      } else if (paths.length) {
        where.push(`(${paths.join(' OR ')})`)
        params.push(...trigramTerms.map(likePattern))
      }
      for (const term of fts ? shortTerms : terms) {
        const pattern = likePattern(term)
        where.push(LIKE_TERM_EXPR)
        params.push(pattern, pattern, pattern)
      }
      const rank = fts ? 'bm25(note_fts, 0.0, 0.0, 4.0, 1.0)' : 'NULL'
      const rows = visibleRows<SearchCandidateRow>(`SELECT ${HIT_FIELDS}, f.body, ${rank} AS fts_rank
        FROM note_files nf JOIN note_fts f ON f.vault_id = nf.vault_id AND f.rel_path = nf.rel_path
        WHERE ${where.join(' AND ')} ${filterSql} ORDER BY ${fts ? 'fts_rank ASC, ' : ''}nf.modified_at DESC`,
      [...params, ...filterParams], fetchCap)
      for (const row of rows) {
        const key = `${row.vault}\0${row.path}`
        if (fts || !candidates.has(key)) candidates.set(key, row)
      }
    }
    if (trigramTerms.length) collect(true)
    collect(false)

    const scored: (SearchCandidateRow & { score: number })[] = []
    for (const row of candidates.values()) {
      const score = scoreCandidate(row, query, folded)
      if (score !== undefined) scored.push({ ...row, score })
    }
    scored.sort((a, b) => b.score - a.score || b.modifiedAt - a.modifiedAt || a.path.localeCompare(b.path) || a.vault.localeCompare(b.vault))
    // Build previews only for the requested page. Line numbers always refer to the raw source.
    const hits = scored.slice(offset, offset + limit).map(({ body, fts_rank: _rank, ...hit }) => ({
      ...hit, snippet: buildPlainSnippet(body, hit.excerpt, terms), ...locateFirstTermRange(body, terms),
    }))
    return { hits, hasMore: scored.length > offset + limit }
  }

  getBacklinks(vaultId: string, relPath: string): NoteBacklink[] {
    this.assertOpen()
    const v = normalizeVaultIdParam(vaultId)
    const p = normalizeNoteRelPath(relPath)
    const rows = this.stmt(SQL.backlinks).all(v, p, v, p) as Array<{ vault: string; path: string; title: string; line: number; end_line: number; excerpt: string; heading: string; revision?: string }>
    return rows.map((r) => ({
      vault: r.vault, path: r.path, title: r.title, line: r.line, excerpt: r.excerpt,
      ...(r.end_line > r.line ? { endLine: r.end_line } : {}),
      ...(r.heading ? { heading: r.heading } : {}),
      ...(r.revision ? { revision: r.revision } : {}),
    }))
  }

  getStats(): NotesIndexStats {
    this.assertOpen()
    const countOf = (sql: string): number => (this.stmt(sql).get() as { count: number } | undefined)?.count ?? 0
    return { fileCount: countOf(SQL.countFiles), linkCount: countOf(SQL.countLinks), vaultCount: countOf(SQL.countVaults) }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.stmts.clear()
    this.db.close()
  }
}

// Host-facing sync coordination
const hitAnchor = (hit: Pick<NotesSearchHit, 'line' | 'endLine'>): { line: number; endLine?: number } | undefined =>
  hit.line === undefined ? undefined : { line: hit.line, ...(hit.endLine !== undefined ? { endLine: hit.endLine } : {}) }
const hitTarget = (hit: Pick<NotesSearchHit, 'path' | 'vault' | 'line' | 'endLine' | 'revision'>): string =>
  buildNoteDeepLinkTarget(hit.path, hit.vault, hitAnchor(hit), hit.revision)

export function redactSearchHit(hit: NotesSearchHit, redact: (text: string) => string, nodeId = 'local'): SearchNoteHit {
  return {
    vault: hit.vault, nodeId, path: hit.path, target: hitTarget(hit),
    ...pickDefinedFields(hit, 'line', 'endLine', 'revision'), modifiedAt: hit.modifiedAt, score: hit.score,
    title: compactOneLine(redact(hit.title)) ?? redact(hit.path), excerpt: redact(hit.excerpt), snippet: redact(hit.snippet),
  }
}

export type NotesIndexSyncHost = Pick<HelmxHostApi, 'scopedFs' | 'isClosing'>
export interface NotesIndexSyncDeps extends Pick<VaultRegistry, 'listAllVaults' | 'resolveDefaultVaultCoordinates'> {
  readonly dataDir: string; readonly host: NotesIndexSyncHost
}
export interface NotesIndexSync {
  run<T>(fn: (index: NotesSearchIndex) => Promise<T>): Promise<T>
  isWatched: (id: string) => boolean
  start(): void; get(): NotesSearchIndex
  syncAllVaults(signal?: AbortSignal, opts?: { force?: boolean }): Promise<NotesVaultInfo[]>
  syncVault(vault: { id: string; nodeId: string; path: string }, signal?: AbortSignal): Promise<void>
  markSynced(vaultId: string): void; invalidateSyncTtl(vaultIds: Iterable<string>): void; stop(): void
}

export function createNotesIndexSync(deps: NotesIndexSyncDeps): NotesIndexSync {
  const { dataDir, host, listAllVaults } = deps
  let searchIndex: NotesSearchIndex | null = null
  let stopped = false
  const syncQueue = createSerialQueue()
  const lastSync = new Map<string, number>()

  const get = (): NotesSearchIndex => {
    if (stopped) throw new HelmxError('notes_index_closed', 'Notes search index has been closed', 500)
    return searchIndex ??= new NotesSearchIndex(resolveNotesIndexDbPath(dataDir))
  }
  const makeTarget = (v: { id: string; nodeId: string; path: string }, signal?: AbortSignal) => {
    // A failed or incomplete refresh must not inherit a previous successful scan's TTL.
    lastSync.delete(v.id)
    return { id: v.id, fs: host.scopedFs({ nodeId: v.nodeId, rootPath: v.path }), signal }
  }

  return {
    isWatched: () => false,
    run: fn => syncQueue.enqueue(async () => fn(get())),
    start() { stopped = false },
    get,
    syncAllVaults(signal, opts = {}) {
      return syncQueue.enqueue(async () => {
        if (signal?.aborted || stopped) return []
        const vaults = await listAllVaults(signal)
        if (signal?.aborted || stopped) return vaults
        const onlineTargets: SyncTarget[] = []
        const preserveVaultIds: string[] = []
        for (const v of vaults) {
          const at = lastSync.get(v.id)
          const fresh = at !== undefined && (this.isWatched(v.id) || (v.nodeId !== 'local' && Date.now() - at < REMOTE_VAULT_SYNC_TTL_MS))
          if (!v.online || (!opts.force && fresh)) { preserveVaultIds.push(v.id); continue }
          if (!v.exists || !v.path) continue
          onlineTargets.push(makeTarget(v, signal))
        }
        if (signal?.aborted || stopped) return vaults
        await get().syncAllVaults(onlineTargets, { preserveVaultIds, onComplete: this.markSynced })
        return vaults
      })
    },
    syncVault(vault, signal) {
      return syncQueue.enqueue(async () => {
        if (signal?.aborted || stopped || host.isClosing) return
        if (vault.id === NOTES_DEFAULT_VAULT_ID) {
          // The new Vault configuration can reach storage before plugin.changed reaches this listener.
          const current = await deps.resolveDefaultVaultCoordinates()
          if (signal?.aborted || stopped || host.isClosing || current.nodeId !== vault.nodeId || current.vaultDir !== vault.path) return
        }
        const diff = await get().syncVault(makeTarget(vault, signal))
        if (diff.complete) this.markSynced(vault.id)
      })
    },
    markSynced(id) { lastSync.set(id, Date.now()) },
    invalidateSyncTtl(ids) { for (const id of ids) lastSync.delete(id) },
    stop() { lastSync.clear(); stopped = true; searchIndex?.close(); searchIndex = null },
  }
}

// Omnibox & composer `@` completion presenters
const NOTE_OMNIBOX_KEYWORDS: ReadonlySet<string> = new Set(['note', 'notes', 'vault', 'markdown', 'capture', 'inbox', '笔记', '笔记库'])

export function splitOmniboxQuery(rawQuery: string): { effectiveQuery: string; isKeywordOnly: boolean } {
  const nonKeywords = rawQuery.split(/\s+/).filter((tok) => tok && !NOTE_OMNIBOX_KEYWORDS.has(tok.toLowerCase()))
  return { effectiveQuery: nonKeywords.join(' '), isKeywordOnly: nonKeywords.length === 0 }
}

function matchesSurfaceScopeHit(hit: NotesSearchHit, params: Record<string, string> | undefined): boolean {
  const activeVault = params?.vault?.trim() ?? ''
  const activeFolder = (params?.folder ?? '').trim().replace(/^\/+|\/+$/g, '')
  if (!activeVault && !activeFolder) return false
  if (hit.vault !== (activeVault || NOTES_DEFAULT_VAULT_ID)) return false
  const slashIdx = hit.path.lastIndexOf('/')
  const hitFolder = slashIdx === -1 ? '' : hit.path.slice(0, slashIdx)
  return !activeFolder || hitFolder === activeFolder || hitFolder.startsWith(`${activeFolder}/`)
}

const byHitIdentity = (a: NotesSearchHit, b: NotesSearchHit): number =>
  formatNoteReferenceId(a.vault, a.path).localeCompare(formatNoteReferenceId(b.vault, b.path))

function mapOmniboxScore(rawScore: number, isKeywordOnly: boolean): number {
  if (isKeywordOnly) return 50
  if (rawScore >= 1000) return 96
  if (rawScore >= 900) return 88
  if (rawScore >= 700) return 78
  if (rawScore >= 500) return 68
  if (rawScore >= 350) return 60
  return Math.min(58, Math.max(25, 40 + Math.round((rawScore - 200) / 6)))
}

export function rankNoteSearchHits(
  rawHits: ReadonlyArray<NotesSearchHit>,
  isKeywordOnly: boolean,
  surfaceParams: Record<string, string> | undefined,
): Array<{ hit: NotesSearchHit; finalScore: number }> {
  return rawHits
    .map((hit) => ({ hit, finalScore: Math.min(100, mapOmniboxScore(hit.score, isKeywordOnly) + (matchesSurfaceScopeHit(hit, surfaceParams) ? 6 : 0)) }))
    .sort((a, b) => b.finalScore - a.finalScore || b.hit.score - a.hit.score || b.hit.modifiedAt - a.hit.modifiedAt || byHitIdentity(a.hit, b.hit))
}

export function orderNoteSearchHitsForSuggest(
  hits: ReadonlyArray<NotesSearchHit>,
  surfaceParams: Record<string, string> | undefined,
): NotesSearchHit[] {
  const prio = (h: NotesSearchHit): number => (matchesSurfaceScopeHit(h, surfaceParams) ? 0 : 1)
  return [...hits].sort((a, b) => prio(a) - prio(b) || b.modifiedAt - a.modifiedAt || byHitIdentity(a, b))
}

export function toNoteSearchItem(
  hit: NotesSearchHit,
  vaultMap: ReadonlyMap<string, NotesVaultInfo>,
  score: number,
  redact: (text: string) => string,
): PluginSearchItem {
  const v = vaultMap.get(hit.vault) ?? { label: hit.vault, isDefault: hit.vault === NOTES_DEFAULT_VAULT_ID, nodeId: 'local' }
  const parts: string[] = []
  if (!v.isDefault) parts.push(v.nodeId && v.nodeId !== 'local' ? `${v.label} (${v.nodeId})` : v.label)
  parts.push(hit.path)
  const preview = hit.snippet || hit.excerpt
  if (preview) parts.push(preview)
  const subtitle = compactOneLine(redact(parts.join(' · ')), 160)
  return {
    id: v.isDefault ? `note:${hit.path}` : `note:${hit.vault}:${hit.path}`,
    kind: 'resource',
    title: compactOneLine(redact(hit.title)) ?? redact(hit.path),
    ...(subtitle !== undefined ? { subtitle } : {}),
    breadcrumb: [{ en: 'Notes Library', 'zh-CN': '笔记库' }],
    icon: 'file-text',
    badge: { en: 'Note', 'zh-CN': '笔记' },
    target: hitTarget(hit),
    score,
  }
}

export function toCompletionItemFromHit(
  hit: NotesSearchHit,
  vaultMap: ReadonlyMap<string, NotesVaultInfo>,
  redact: (text: string) => string,
): NoteCompletionItem {
  const v = vaultMap.get(hit.vault)
  if (!v) throw new HelmxError('resource_changed', 'Notes Vault is no longer available', 409)
  const isDefault = v.isDefault
  const id = formatNoteReferenceId(hit.vault, hit.path)
  const label = compactOneLine(redact(hit.title), 256) ?? compactOneLine(redact(hit.path), 256) ?? hit.path
  const hint = compactOneLine(redact(isDefault ? hit.path : `${v.label} · ${hit.path}`), 512) ?? hit.path
  // A whole-note chip references the entire note (no anchor): only search hits and section chips are line-located.
  const target = withNoteBinding(buildNoteDeepLinkTarget(hit.path, hit.vault), v.bindingId)
  const reference: ContextReference = { provider: NOTES_PLUGIN_ID, id, label, hint, icon: 'file-text', target }
  return { id, label, insertText: '', hint, icon: 'file-text', reference }
}

const SECTION_COMPLETION_LABEL_MAX_CHARS = 256
const SECTION_COMPLETION_HINT_MAX_CHARS = 512

/**
 * `@<note>#<section>` completion: every ATX section of one note as a chip whose reference id keeps the existing
 * `#L<start>[-L<end>]` line fragment and whose target opens the note at that anchor.
 */
export function toSectionCompletionItems(
  hit: NotesSearchHit,
  sections: ReadonlyArray<MarkdownSection>,
  vaultMap: ReadonlyMap<string, NotesVaultInfo>,
  redact: (text: string) => string,
  limit: number,
  revision?: string,
): NoteCompletionItem[] {
  const v = vaultMap.get(hit.vault)
  if (!v) throw new HelmxError('resource_changed', 'Notes Vault is no longer available', 409)
  const isDefault = v.isDefault
  const baseRefId = formatNoteReferenceId(hit.vault, hit.path)
  const noteTitle = compactOneLine(redact(hit.title), 256) ?? redact(hit.path)
  const pathHint = compactOneLine(redact(isDefault ? hit.path : `${v.label} · ${hit.path}`), 256) ?? hit.path
  const out: NoteCompletionItem[] = []
  for (const section of sections) {
    if (out.length >= limit) break
    const rangeTag = section.endLine === section.line ? `L${section.line}` : `L${section.line}-L${section.endLine}`
    const heading = compactOneLine(redact(section.text), 256) ?? `L${section.line}`
    const reference: ContextReference = {
      provider: NOTES_PLUGIN_ID, id: `${baseRefId}#${rangeTag}`,
      label: compactOneLine(`${noteTitle}#${heading}`, SECTION_COMPLETION_LABEL_MAX_CHARS) ?? heading,
      hint: compactOneLine(`${pathHint}#${rangeTag}`, SECTION_COMPLETION_HINT_MAX_CHARS),
      icon: 'file-text',
      target: withNoteBinding(buildNoteDeepLinkTarget(hit.path, hit.vault, { line: section.line, endLine: section.endLine }, revision), v.bindingId),
    }
    out.push({ id: reference.id, label: heading, insertText: '', hint: reference.hint ?? pathHint, icon: 'file-text', reference })
  }
  return out
}
