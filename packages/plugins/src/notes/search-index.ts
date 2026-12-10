/**
 * Plugin-isolated derived SQLite FTS5 + backlinks search engine for `builtin:notes`.
 *
 * Stored strictly inside `<ctx.dataDir>/notes-index.sqlite` via `node:sqlite`.
 * Pure derived cache (Markdown files on disk are source of truth); schema mismatches
 * or corruption auto-rebuild cleanly. Hybrid CJK + ASCII search: >= 3 code-point terms
 * query FTS5 `trigram`, 1..2 code-point terms use parameterized `LIKE`.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { HelmxError, splitSearchTerms, type HelmxHostApi, type ScopedNodeFs } from '@helmx/protocol'
import { compactOneLine } from '../search-utils.js'
import { extractSourceConversationFromFields } from './capture.js'
import {
  NOTES_IGNORED_DIR_NAMES,
  NOTES_MAX_FILE_BYTES,
  NOTES_MAX_SCAN_FILES,
  type NoteSummary,
  type NotesVaultInfo,
  type SearchNoteHit,
} from './contracts.js'
import { parseNoteMarkdown } from './frontmatter.js'
import { extractStandardMarkdownNoteLinks } from './markdown-links.js'
import { buildNoteDeepLinkTarget, normalizeVaultIdParam } from './sources.js'
import { normalizeNoteFolderRelPath, normalizeNoteRelPath } from './vault.js'

export const NOTES_SEARCH_INDEX_FILENAME = 'notes-index.sqlite' as const
export const NOTES_INDEX_SCHEMA_VERSION = 2 as const
const SYNC_CONCURRENT_READS = 8

const DEFAULT_SEARCH_LIMIT = 20
const MAX_SEARCH_LIMIT = 100
const MAX_SEARCH_OFFSET = 10_000
const MAX_SEARCH_TERMS = 32
const MAX_SEARCH_QUERY_CHARS = 1000
const SNIPPET_MAX_CHARS = 140
const SNIPPET_LEAD_CHARS = 40
const CANDIDATE_OVERFETCH_LIMIT = 250
const REMOTE_VAULT_SYNC_TTL_MS = 5_000

export interface NotesIndexScanCandidate {
  path: string
  modifiedAt: number
  size: number
  mtimeMs?: number
  title?: string
  tags?: readonly string[]
  excerpt?: string
  preview?: string
  body?: string
  searchBody?: string
}

export interface NotesIndexReadNoteResult {
  content: string
  size: number
  modifiedAt: number
  sha256: string
}

export interface NotesIndexVaultSyncHooks {
  readNote: (relPath: string) => Promise<NotesIndexReadNoteResult | null>
  listCandidates?: () => Promise<ReadonlyArray<NotesIndexScanCandidate>>
}

export interface NotesIndexVaultSyncTarget extends NotesIndexVaultSyncHooks {
  id: string
  scannedNotes?: ReadonlyArray<NotesIndexScanCandidate>
}

export interface NotesSyncAllVaultsOptions {
  /** Mounted vault IDs whose host node is currently offline; cached FTS5/backlink rows MUST be preserved. */
  preserveVaultIds?: Iterable<string>
}

export interface NotesVaultSyncSummary {
  vaultId: string
  updated: number
  skipped: number
  removed: number
}

export interface NotesVaultSyncChangePaths {
  updatedPaths: string[]
  removedPaths: string[]
}

export interface NotesVaultSyncSummaryWithChanges extends NotesVaultSyncSummary, NotesVaultSyncChangePaths {}

export interface NotesAllVaultsSyncSummary {
  syncedVaults: number
  updatedNotes: number
  skippedNotes: number
  removedNotes: number
  removedVaults: number
}

export interface UpsertSingleNoteInput {
  path: string
  title?: string
  tags?: readonly string[]
  body?: string
  content?: string
  sha256?: string
  excerpt?: string
  preview?: string
  modifiedAt: number
  size: number
  mtimeMs?: number
}

export interface NotesSearchQuery {
  query: string
  vault?: string
  vaultIds?: ReadonlyArray<string>
  tag?: string
  folder?: string
  sourceConversationId?: number
  limit?: number
  offset?: number
}

export interface NotesSearchPageResult {
  hits: NotesSearchHit[]
  hasMore: boolean
}

export interface NotesSearchHit {
  vault: string
  path: string
  title: string
  tags: string[]
  excerpt: string
  snippet: string
  modifiedAt: number
  score: number
  sourceConversationId?: number
}

export interface NoteBacklinkItem {
  vault: string
  path: string
  title: string
  excerpt?: string
}

export interface NotesIndexStats {
  fileCount: number
  linkCount: number
  vaultCount: number
}

export function resolveNotesIndexDbPath(dataDir: string): string {
  return path.join(dataDir, NOTES_SEARCH_INDEX_FILENAME)
}

const INDEX_DDL = `
CREATE TABLE IF NOT EXISTS note_index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS note_files (
  vault_id TEXT NOT NULL, rel_path TEXT NOT NULL, mtime_ms INTEGER NOT NULL,
  size INTEGER NOT NULL, sha256 TEXT NOT NULL, title TEXT NOT NULL,
  tags_json TEXT NOT NULL, source_conv_id INTEGER, excerpt TEXT NOT NULL,
  preview TEXT NOT NULL DEFAULT '',
  modified_at INTEGER NOT NULL, PRIMARY KEY (vault_id, rel_path)
);
CREATE VIRTUAL TABLE IF NOT EXISTS note_fts USING fts5(
  vault_id UNINDEXED, rel_path UNINDEXED, title, tags_text, body, tokenize='trigram'
);
CREATE TABLE IF NOT EXISTS note_links (
  from_vault TEXT NOT NULL, from_path TEXT NOT NULL,
  to_vault TEXT NOT NULL, to_path TEXT NOT NULL, raw_target TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_note_links_to ON note_links (to_vault, to_path);
CREATE INDEX IF NOT EXISTS idx_note_links_from ON note_links (from_vault, from_path);
`

const REQUIRED_TABLES = ['note_index_meta', 'note_files', 'note_fts', 'note_links'] as const

const SQL = {
  upsertFile: `INSERT INTO note_files (
    vault_id, rel_path, mtime_ms, size, sha256, title, tags_json, source_conv_id, excerpt, preview, modified_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(vault_id, rel_path) DO UPDATE SET
    mtime_ms = excluded.mtime_ms, size = excluded.size, sha256 = excluded.sha256,
    title = excluded.title, tags_json = excluded.tags_json, source_conv_id = excluded.source_conv_id,
    excerpt = excluded.excerpt, preview = excluded.preview, modified_at = excluded.modified_at`,
  deleteFile: 'DELETE FROM note_files WHERE vault_id = ? AND rel_path = ?',
  deleteFts: 'DELETE FROM note_fts WHERE vault_id = ? AND rel_path = ?',
  insertFts: 'INSERT INTO note_fts (vault_id, rel_path, title, tags_text, body) VALUES (?, ?, ?, ?, ?)',
  deleteLinks: 'DELETE FROM note_links WHERE from_vault = ? AND from_path = ?',
  insertLink: 'INSERT INTO note_links (from_vault, from_path, to_vault, to_path, raw_target) VALUES (?, ?, ?, ?, ?)',
  deleteVaultFiles: 'DELETE FROM note_files WHERE vault_id = ?',
  deleteVaultFts: 'DELETE FROM note_fts WHERE vault_id = ?',
  deleteVaultLinks: 'DELETE FROM note_links WHERE from_vault = ?',
  listVaultFiles: 'SELECT rel_path, mtime_ms, size FROM note_files WHERE vault_id = ?',
  listVaultSummaries: `SELECT rel_path, title, tags_json, excerpt, preview, modified_at, size
    FROM note_files WHERE vault_id = ?
    ORDER BY modified_at DESC, rel_path ASC`,
  listDistinctVaults: 'SELECT DISTINCT vault_id FROM note_files',
  backlinks: `SELECT DISTINCT
    nf.vault_id AS vault, nf.rel_path AS path, nf.title AS title,
    nf.excerpt AS excerpt, nf.modified_at AS modified_at
  FROM note_links nl
  JOIN note_files nf ON nf.vault_id = nl.from_vault AND nf.rel_path = nl.from_path
  WHERE nl.to_vault = ? AND nl.to_path = ? AND NOT (nl.from_vault = ? AND nl.from_path = ?)
  ORDER BY nf.modified_at DESC, nf.rel_path ASC, nf.vault_id ASC`,
  countFiles: 'SELECT COUNT(*) AS count FROM note_files',
  countLinks: 'SELECT COUNT(*) AS count FROM note_links',
  countVaults: 'SELECT COUNT(DISTINCT vault_id) AS count FROM note_files',
} as const

const CANDIDATE_SELECT_PREFIX =
  'f.vault_id, f.rel_path, f.title, f.tags_text, f.body, nf.tags_json, nf.excerpt, nf.modified_at, nf.source_conv_id'

const LIKE_TERM_EXPR =
  "(lower(f.title) LIKE ? ESCAPE '\\' OR lower(f.tags_text) LIKE ? ESCAPE '\\' OR lower(nf.rel_path) LIKE ? ESCAPE '\\' OR lower(f.body) LIKE ? ESCAPE '\\')"

const sha256Hex = (input: string): string => createHash('sha256').update(input, 'utf8').digest('hex')
const asciiLower = (text: string): string => text.replace(/[A-Z]/g, (ch) => ch.toLowerCase())
const escapeLikePattern = (term: string): string => term.replace(/[\\_%]/g, '\\$&')
const quoteFtsPhrase = (term: string): string => `"${term.replace(/"/g, '""')}"`
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff

function parseQueryTerms(rawQuery: string): {
  cleanedQuery: string
  terms: string[]
  trigramTerms: string[]
  shortTerms: string[]
} {
  const cleanedQuery = rawQuery.replace(/\0/g, ' ').trim()
  if (cleanedQuery === '') return { cleanedQuery: '', terms: [], trigramTerms: [], shortTerms: [] }
  if (cleanedQuery.length > MAX_SEARCH_QUERY_CHARS) {
    throw new HelmxError(
      'validation_error',
      `Search query exceeds maximum length of ${MAX_SEARCH_QUERY_CHARS} characters`,
      400,
      { maxLength: MAX_SEARCH_QUERY_CHARS, length: cleanedQuery.length },
    )
  }
  const seen = new Set<string>()
  const terms: string[] = []
  const trigramTerms: string[] = []
  const shortTerms: string[] = []
  for (const token of splitSearchTerms(cleanedQuery)) {
    if (token === '') continue
    const key = token.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    if (terms.length >= MAX_SEARCH_TERMS) {
      throw new HelmxError(
        'validation_error',
        `Search query exceeds maximum of ${MAX_SEARCH_TERMS} distinct terms`,
        400,
        { maxTerms: MAX_SEARCH_TERMS },
      )
    }
    terms.push(token)
    ;(Array.from(token).length >= 3 ? trigramTerms : shortTerms).push(token)
  }
  return { cleanedQuery, terms, trigramTerms, shortTerms }
}

function normalizeLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) return DEFAULT_SEARCH_LIMIT
  return Math.min(MAX_SEARCH_LIMIT, Math.floor(limit))
}

function parseTagsJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string' && item !== '')
    }
  } catch {
    // Corrupted JSON cell falls back cleanly to empty tags.
  }
  return []
}

function normalizePlainText(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[^\n]*\n?|```/g, ' '))
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_`~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function clipPlainText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  let end = Math.max(1, maxChars - 1)
  if (end < text.length && isLowSurrogate(text.charCodeAt(end))) end -= 1
  return `${text.slice(0, end).trimEnd()}…`
}

function buildPlainSnippet(rawBody: string, fallbackExcerpt: string, terms: readonly string[]): string {
  const plain = normalizePlainText(rawBody)
  if (plain === '') {
    return clipPlainText(fallbackExcerpt.replace(/\s+/g, ' ').trim(), SNIPPET_MAX_CHARS)
  }

  let firstMatchStart = -1
  let firstMatchEnd = -1
  for (const term of terms) {
    if (term === '') continue
    const hit = new RegExp(escapeRegExp(term), 'i').exec(plain)
    if (hit !== null && (firstMatchStart === -1 || hit.index < firstMatchStart)) {
      firstMatchStart = hit.index
      firstMatchEnd = hit.index + hit[0].length
    }
  }

  if (firstMatchStart === -1) {
    const fallback = fallbackExcerpt.replace(/\s+/g, ' ').trim()
    return clipPlainText(fallback !== '' ? fallback : plain, SNIPPET_MAX_CHARS)
  }
  if (plain.length <= SNIPPET_MAX_CHARS) return plain

  let start = Math.max(0, firstMatchStart - SNIPPET_LEAD_CHARS)
  const windowWidth = Math.max(SNIPPET_MAX_CHARS, firstMatchEnd - start)
  let end = Math.min(plain.length, start + windowWidth)
  if (end === plain.length) start = Math.max(0, end - windowWidth)
  if (start > 0 && start < plain.length && isLowSurrogate(plain.charCodeAt(start))) start += 1
  if (end > start && end < plain.length && isLowSurrogate(plain.charCodeAt(end))) end -= 1
  while (start < end && plain[start] === ' ') start += 1
  while (end > start && plain[end - 1] === ' ') end -= 1

  return `${start > 0 ? '…' : ''}${plain.slice(start, end)}${end < plain.length ? '…' : ''}`
}

interface SearchCandidateRow {
  vault_id: string
  rel_path: string
  title: string
  tags_text: string
  body: string
  tags_json: string
  excerpt: string
  modified_at: number
  source_conv_id: number | null
  fts_rank: number | null
}

function scoreCandidate(
  row: SearchCandidateRow,
  cleanedQuery: string,
  terms: readonly string[],
  tags: readonly string[],
): number {
  const qLower = cleanedQuery.toLowerCase()
  const termLowers = terms.map((t) => t.toLowerCase())
  const titleLower = row.title.toLowerCase()
  const pathLower = row.rel_path.toLowerCase()
  const bodyLower = row.body.toLowerCase()
  const tagsLower = tags.map((t) => t.toLowerCase())

  const allInTitle = termLowers.every((t) => titleLower.includes(t))
  const anyInTitle = termLowers.some((t) => titleLower.includes(t))
  const exactTag = tagsLower.some((tag) => tag === qLower)
  const allInTags = termLowers.every((t) => tagsLower.some((tag) => tag.includes(t)))
  const anyInTags = termLowers.some((t) => tagsLower.some((tag) => tag.includes(t)))
  const allInPath = termLowers.every((t) => pathLower.includes(t))
  const anyInPath = termLowers.some((t) => pathLower.includes(t))
  const anyInBody = termLowers.some((t) => bodyLower.includes(t))

  // Strict tier ordering: title (700..1000) > tag (500..600) > path (350..400) > body BM25 (200..295).
  let base: number
  if (titleLower === qLower) base = 1000
  else if (titleLower.startsWith(qLower)) base = 900
  else if (titleLower.includes(qLower) || allInTitle) base = 800
  else if (anyInTitle) base = 700
  else if (exactTag || allInTags) base = 600
  else if (anyInTags) base = 500
  else if (pathLower.includes(qLower) || allInPath) base = 400
  else if (anyInPath) base = 350
  else {
    const bm25Rank = row.fts_rank
    const bm25Bonus =
      bm25Rank !== null && Number.isFinite(bm25Rank)
        ? Math.min(95, Math.max(0, Math.round(-bm25Rank * 10)))
        : 0
    base = 200 + bm25Bonus
  }

  let secondaryBonus = 0
  if (base >= 700) {
    if (anyInTags) secondaryBonus += 10
    if (anyInBody) secondaryBonus += 10
  } else if (base >= 350 && anyInBody) {
    secondaryBonus += 10
  }
  return base + secondaryBonus
}

function candidateMatchesAllTerms(row: SearchCandidateRow, terms: readonly string[]): boolean {
  if (terms.length === 0) return true
  const haystacks = [
    row.title.toLowerCase(),
    row.tags_text.toLowerCase(),
    row.rel_path.toLowerCase(),
    row.body.toLowerCase(),
  ]
  return terms.every((term) => {
    const needle = term.toLowerCase()
    return haystacks.some((h) => h.includes(needle))
  })
}

function buildLikeTermClauses(likeTerms: readonly string[]): { clauses: string[]; params: string[] } {
  const clauses: string[] = []
  const params: string[] = []
  for (const term of likeTerms) {
    const pattern = `%${escapeLikePattern(asciiLower(term))}%`
    clauses.push(LIKE_TERM_EXPR)
    params.push(pattern, pattern, pattern, pattern)
  }
  return { clauses, params }
}

interface PreparedNoteRow {
  vaultId: string
  relPath: string
  mtimeMs: number
  size: number
  sha256: string
  title: string
  tags: string[]
  sourceConvId: number | null
  excerpt: string
  preview: string
  modifiedAt: number
  searchBody: string
  links: Array<{ toVault: string; toPath: string; rawTarget: string }>
}

function prepareNoteRow(
  vaultId: string,
  relPath: string,
  input: {
    content?: string
    body?: string
    title?: string
    tags?: readonly string[]
    excerpt?: string
    preview?: string
    sha256?: string
    modifiedAt: number
    mtimeMs: number
    size: number
  },
): PreparedNoteRow {
  let title: string
  let tags: string[]
  let excerpt: string
  let preview: string
  let searchBody: string
  let linkSourceText: string
  let sourceConvId: number | null = null

  if (input.content !== undefined) {
    const parsed = parseNoteMarkdown(input.content, relPath)
    title = input.title?.trim() || parsed.title
    tags = input.tags !== undefined ? [...input.tags] : parsed.tags
    excerpt = input.excerpt ?? parsed.excerpt
    preview = input.preview ?? parsed.preview
    const combinedBody =
      parsed.rawRecord !== undefined && parsed.rawRecord !== ''
        ? `${parsed.body}\n\n${parsed.rawRecord}`
        : parsed.body
    searchBody = input.body ?? combinedBody
    linkSourceText = combinedBody
    sourceConvId = extractSourceConversationFromFields(parsed.extraFields)?.conversationId ?? null
  } else {
    const rawBody = input.body ?? ''
    const fallbackName = path.posix.basename(relPath).replace(/\.md$/i, '') || relPath
    title = input.title?.trim() || fallbackName
    tags = input.tags !== undefined ? [...input.tags] : []
    excerpt = input.excerpt ?? clipPlainText(normalizePlainText(rawBody), 160)
    preview = input.preview ?? excerpt
    searchBody = rawBody
    linkSourceText = rawBody
  }

  return {
    vaultId,
    relPath,
    mtimeMs: Math.round(input.mtimeMs),
    size: Math.max(0, Math.round(input.size)),
    sha256: input.sha256 || sha256Hex(input.content ?? searchBody),
    title,
    tags,
    sourceConvId,
    excerpt,
    preview,
    modifiedAt: Math.round(input.modifiedAt),
    searchBody,
    links: extractStandardMarkdownNoteLinks(linkSourceText, vaultId, relPath),
  }
}

function unlinkDbSidecarsBestEffort(dbPath: string): void {
  if (dbPath === ':memory:') return
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      unlinkSync(file)
    } catch {
      // Ignore missing or already-removed files.
    }
  }
}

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

  get wasRebuiltOnOpen(): boolean {
    return this.rebuilt
  }

  private stmt(sql: string): StatementSync {
    let cached = this.stmts.get(sql)
    if (cached === undefined) {
      cached = this.db.prepare(sql)
      this.stmts.set(sql, cached)
    }
    return cached
  }

  private openOrRebuildDatabase(): DatabaseSync {
    if (this.dbPath !== ':memory:') {
      mkdirSync(path.dirname(this.dbPath), { recursive: true })
    }
    let handle: DatabaseSync | undefined
    try {
      handle = new DatabaseSync(this.dbPath)
      this.configurePragmas(handle)
      if (!this.isSchemaHealthy(handle)) {
        this.rebuildSchemaInPlace(handle)
        this.rebuilt = true
      }
      return handle
    } catch {
      if (handle !== undefined) {
        try {
          handle.close()
        } catch {
          // Ignore secondary close failure on corrupted DB.
        }
      }
      unlinkDbSidecarsBestEffort(this.dbPath)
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
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>
    const tableNames = new Set(tables.map((row) => row.name))
    if (REQUIRED_TABLES.some((t) => !tableNames.has(t))) return false

    const versionRow = db
      .prepare("SELECT value FROM note_index_meta WHERE key = 'schema_version'")
      .get() as { value?: string } | undefined
    if (versionRow?.value !== String(NOTES_INDEX_SCHEMA_VERSION)) return false

    // Smoke-probe all derived tables so truncated/corrupted virtual tables trigger rebuild.
    for (const table of ['note_files', 'note_fts', 'note_links'] as const) {
      db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()
    }
    return true
  }

  private rebuildSchemaInPlace(db: DatabaseSync): void {
    this.stmts.clear()
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(
        'DROP TABLE IF EXISTS note_links; DROP TABLE IF EXISTS note_fts; DROP TABLE IF EXISTS note_files; DROP TABLE IF EXISTS note_index_meta;',
      )
      db.exec(INDEX_DDL)
      db.prepare("INSERT OR REPLACE INTO note_index_meta (key, value) VALUES ('schema_version', ?)").run(
        String(NOTES_INDEX_SCHEMA_VERSION),
      )
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Ignore rollback failure.
      }
      throw err
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new HelmxError('notes_index_closed', 'Notes search index has been closed', 500)
    }
  }

  private runInTransaction(fn: () => void): void {
    this.assertOpen()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      fn()
      this.db.exec('COMMIT')
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // Ignore rollback failure.
      }
      throw err
    }
  }

  private writePreparedRow(row: PreparedNoteRow): void {
    this.stmt(SQL.upsertFile).run(
      row.vaultId,
      row.relPath,
      row.mtimeMs,
      row.size,
      row.sha256,
      row.title,
      JSON.stringify(row.tags),
      row.sourceConvId,
      row.excerpt,
      row.preview,
      row.modifiedAt,
    )
    this.stmt(SQL.deleteFts).run(row.vaultId, row.relPath)
    this.stmt(SQL.insertFts).run(row.vaultId, row.relPath, row.title, row.tags.join(' '), row.searchBody)
    this.stmt(SQL.deleteLinks).run(row.vaultId, row.relPath)
    if (row.links.length > 0) {
      const insertLink = this.stmt(SQL.insertLink)
      for (const link of row.links) {
        insertLink.run(row.vaultId, row.relPath, link.toVault, link.toPath, link.rawTarget)
      }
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

  async syncVault(
    vaultId: string,
    hooks: NotesIndexVaultSyncHooks,
    scannedNotes?: ReadonlyArray<NotesIndexScanCandidate>,
  ): Promise<NotesVaultSyncSummary> {
    const result = await this.syncVaultWithChanges(vaultId, hooks, scannedNotes)
    return {
      vaultId: result.vaultId,
      updated: result.updated,
      skipped: result.skipped,
      removed: result.removed,
    }
  }

  async syncVaultWithChanges(
    vaultId: string,
    hooks: NotesIndexVaultSyncHooks,
    scannedNotes?: ReadonlyArray<NotesIndexScanCandidate>,
  ): Promise<NotesVaultSyncSummaryWithChanges> {
    this.assertOpen()
    const normVault = normalizeVaultIdParam(vaultId)
    const candidates: ReadonlyArray<NotesIndexScanCandidate> =
      scannedNotes ?? (hooks.listCandidates !== undefined ? await hooks.listCandidates() : [])

    const existingRows = this.stmt(SQL.listVaultFiles).all(normVault) as Array<{
      rel_path: string
      mtime_ms: number
      size: number
    }>
    const existingByPath = new Map(
      existingRows.map((r) => [r.rel_path, { mtimeMs: r.mtime_ms, size: r.size }]),
    )

    const seenPaths = new Set<string>()
    const changedItems: Array<{ candidate: NotesIndexScanCandidate; relPath: string; mtimeMs: number; size: number }> = []
    let skipped = 0

    for (const candidate of candidates) {
      let relPath: string
      try {
        relPath = normalizeNoteRelPath(candidate.path)
      } catch {
        continue
      }
      if (seenPaths.has(relPath)) continue
      seenPaths.add(relPath)

      const mtimeMs = Math.round(candidate.mtimeMs ?? candidate.modifiedAt)
      const size = Math.max(0, Math.round(candidate.size))
      const existing = existingByPath.get(relPath)
      if (existing !== undefined && existing.mtimeMs === mtimeMs && existing.size === size) {
        skipped += 1
        continue
      }
      changedItems.push({ candidate, relPath, mtimeMs, size })
    }

    const toUpsert: PreparedNoteRow[] = []
    if (changedItems.length > 0) {
      const workerCount = Math.min(SYNC_CONCURRENT_READS, changedItems.length)
      let cursor = 0
      const workers = Array.from({ length: workerCount }, async () => {
        while (cursor < changedItems.length) {
          const item = changedItems[cursor]!
          cursor += 1
          const { candidate, relPath, mtimeMs, size } = item
          const remoteFile = await hooks.readNote(relPath)
          if (remoteFile !== null) {
            toUpsert.push(
              prepareNoteRow(normVault, relPath, {
                content: remoteFile.content,
                sha256: remoteFile.sha256,
                modifiedAt: remoteFile.modifiedAt,
                mtimeMs: candidate.mtimeMs ?? remoteFile.modifiedAt,
                size: remoteFile.size,
              }),
            )
          } else if (
            candidate.body !== undefined ||
            candidate.searchBody !== undefined ||
            candidate.excerpt !== undefined ||
            candidate.title !== undefined
          ) {
            toUpsert.push(
              prepareNoteRow(normVault, relPath, {
                body: candidate.body ?? candidate.searchBody ?? '',
                ...(candidate.title !== undefined ? { title: candidate.title } : {}),
                ...(candidate.tags !== undefined ? { tags: candidate.tags } : {}),
                ...(candidate.excerpt !== undefined ? { excerpt: candidate.excerpt } : {}),
                ...(candidate.preview !== undefined ? { preview: candidate.preview } : {}),
                modifiedAt: candidate.modifiedAt,
                mtimeMs,
                size,
              }),
            )
          } else {
            // File disappeared or became unreadable between tree scan and read: do not insert a ghost row.
            seenPaths.delete(relPath)
          }
        }
      })
      await Promise.all(workers)
    }

    const toRemove = [...existingByPath.keys()].filter((p) => !seenPaths.has(p))
    if (toUpsert.length > 0 || toRemove.length > 0) {
      this.runInTransaction(() => {
        for (const row of toUpsert) this.writePreparedRow(row)
        for (const relPath of toRemove) this.deleteNoteRow(normVault, relPath)
      })
    }

    return {
      vaultId: normVault,
      updated: toUpsert.length,
      skipped,
      removed: toRemove.length,
      updatedPaths: toUpsert.map((row) => row.relPath),
      removedPaths: toRemove,
    }
  }

  listVaultSummaries(vaultId: string): NoteSummary[] {
    this.assertOpen()
    const normVault = normalizeVaultIdParam(vaultId)
    const rows = this.stmt(SQL.listVaultSummaries).all(normVault) as Array<{
      rel_path: string
      title: string
      tags_json: string
      excerpt: string
      preview: string
      modified_at: number
      size: number
    }>
    return rows.map((row) => {
      const slashIdx = row.rel_path.lastIndexOf('/')
      return {
        path: row.rel_path,
        title: row.title,
        excerpt: row.excerpt,
        ...(row.preview !== '' ? { preview: row.preview } : {}),
        tags: parseTagsJson(row.tags_json),
        modifiedAt: row.modified_at,
        size: row.size,
        folder: slashIdx === -1 ? '' : row.rel_path.slice(0, slashIdx),
      }
    })
  }

  /**
   * Incrementally sync all online mounted Vaults and prune ONLY unmounted Vaults.
   * Any Vault ID in `options.preserveVaultIds` keeps all cached FTS5 / metadata / backlink rows intact.
   */
  async syncAllVaults(
    vaults: ReadonlyArray<NotesIndexVaultSyncTarget>,
    options: NotesSyncAllVaultsOptions = {},
  ): Promise<NotesAllVaultsSyncSummary> {
    this.assertOpen()
    const syncedIds = new Set<string>()
    const keepIds = new Set<string>()
    let updatedNotes = 0
    let skippedNotes = 0
    let removedNotes = 0

    for (const vault of vaults) {
      const summary = await this.syncVault(vault.id, vault, vault.scannedNotes)
      syncedIds.add(summary.vaultId)
      keepIds.add(summary.vaultId)
      updatedNotes += summary.updated
      skippedNotes += summary.skipped
      removedNotes += summary.removed
    }

    if (options.preserveVaultIds !== undefined) {
      for (const rawPreserveId of options.preserveVaultIds) {
        try {
          keepIds.add(normalizeVaultIdParam(rawPreserveId))
        } catch {
          // Ignore invalid vault IDs in preserve list.
        }
      }
    }

    const indexedVaultRows = this.stmt(SQL.listDistinctVaults).all() as Array<{ vault_id: string }>
    const staleVaults = indexedVaultRows.map((r) => r.vault_id).filter((id) => !keepIds.has(id))

    if (staleVaults.length > 0) {
      this.runInTransaction(() => {
        for (const staleId of staleVaults) this.deleteVaultRows(staleId)
      })
    }

    return {
      syncedVaults: syncedIds.size,
      updatedNotes,
      skippedNotes,
      removedNotes,
      removedVaults: staleVaults.length,
    }
  }

  upsertSingleNote(vaultId: string, note: UpsertSingleNoteInput): void {
    this.assertOpen()
    const prepared = prepareNoteRow(normalizeVaultIdParam(vaultId), normalizeNoteRelPath(note.path), {
      ...(note.content !== undefined ? { content: note.content } : {}),
      ...(note.body !== undefined ? { body: note.body } : {}),
      ...(note.title !== undefined ? { title: note.title } : {}),
      ...(note.tags !== undefined ? { tags: note.tags } : {}),
      ...(note.excerpt !== undefined ? { excerpt: note.excerpt } : {}),
      ...(note.preview !== undefined ? { preview: note.preview } : {}),
      ...(note.sha256 !== undefined ? { sha256: note.sha256 } : {}),
      modifiedAt: note.modifiedAt,
      mtimeMs: note.mtimeMs ?? note.modifiedAt,
      size: note.size,
    })
    this.runInTransaction(() => this.writePreparedRow(prepared))
  }

  removeSingleNote(vaultId: string, relPath: string): void {
    this.assertOpen()
    const normVault = normalizeVaultIdParam(vaultId)
    const normPath = normalizeNoteRelPath(relPath)
    this.runInTransaction(() => this.deleteNoteRow(normVault, normPath))
  }

  removeVault(vaultId: string): void {
    this.assertOpen()
    const normVault = normalizeVaultIdParam(vaultId)
    this.runInTransaction(() => this.deleteVaultRows(normVault))
  }

  search(options: NotesSearchQuery): NotesSearchHit[] {
    return this.searchPage(options).hits
  }

  searchPage(options: NotesSearchQuery): NotesSearchPageResult {
    this.assertOpen()
    const limit = normalizeLimit(options.limit)
    const offset =
      options.offset !== undefined && Number.isFinite(options.offset)
        ? Math.max(0, Math.min(MAX_SEARCH_OFFSET, Math.floor(options.offset)))
        : 0
    const vaultFilter =
      options.vault !== undefined && options.vault.trim() !== ''
        ? normalizeVaultIdParam(options.vault)
        : undefined
    const tagFilter =
      typeof options.tag === 'string' && options.tag.trim() !== ''
        ? options.tag.trim().toLowerCase()
        : undefined
    const folderFilter =
      options.folder !== undefined && options.folder.trim() !== ''
        ? normalizeNoteFolderRelPath(options.folder)
        : undefined
    let sourceConversationIdFilter: number | undefined
    if (options.sourceConversationId !== undefined) {
      if (
        typeof options.sourceConversationId !== 'number' ||
        !Number.isSafeInteger(options.sourceConversationId) ||
        options.sourceConversationId < 1
      ) {
        throw new HelmxError(
          'validation_error',
          'sourceConversationId must be a positive safe integer',
          400,
          { sourceConversationId: options.sourceConversationId },
        )
      }
      sourceConversationIdFilter = options.sourceConversationId
    }

    const { cleanedQuery, terms, trigramTerms, shortTerms } = parseQueryTerms(options.query ?? '')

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
    if (tagFilter !== undefined) {
      filterClauses.push('AND EXISTS (SELECT 1 FROM json_each(nf.tags_json) je WHERE lower(je.value) = ?)')
      filterParams.push(tagFilter)
    }
    if (folderFilter !== undefined && folderFilter !== '') {
      filterClauses.push("AND nf.rel_path LIKE ? ESCAPE '\\'")
      filterParams.push(`${escapeLikePattern(folderFilter)}/%`)
    }
    if (sourceConversationIdFilter !== undefined) {
      filterClauses.push('AND nf.source_conv_id = ?')
      filterParams.push(sourceConversationIdFilter)
    }
    const filterSql = filterClauses.join(' ')

    if (terms.length === 0) {
      const rows = this.db
        .prepare(
          `SELECT nf.vault_id, nf.rel_path, nf.title, nf.tags_json, nf.excerpt, nf.modified_at, nf.source_conv_id
           FROM note_files nf WHERE 1 = 1 ${filterSql}
           ORDER BY nf.modified_at DESC, nf.rel_path ASC, nf.vault_id ASC LIMIT ? OFFSET ?`,
        )
        .all(...filterParams, limit + 1, offset) as Array<{
        vault_id: string
        rel_path: string
        title: string
        tags_json: string
        excerpt: string
        modified_at: number
        source_conv_id: number | null
      }>

      const hasMore = rows.length > limit
      const pageRows = hasMore ? rows.slice(0, limit) : rows
      return {
        hits: pageRows.map((row, idx) => ({
          vault: row.vault_id,
          path: row.rel_path,
          title: row.title,
          tags: parseTagsJson(row.tags_json),
          excerpt: row.excerpt,
          snippet: clipPlainText(row.excerpt, SNIPPET_MAX_CHARS),
          modifiedAt: row.modified_at,
          score: Math.max(1, 100 - (offset + idx)),
          ...(row.source_conv_id !== null ? { sourceConversationId: row.source_conv_id } : {}),
        })),
        hasMore,
      }
    }

    const candidatesByKey = new Map<string, SearchCandidateRow>()
    const fetchCap = Math.max(CANDIDATE_OVERFETCH_LIMIT, (offset + limit + 1) * 5)
    const addCandidates = (rows: SearchCandidateRow[], keepExisting = false): void => {
      for (const row of rows) {
        const key = `${row.vault_id}\0${row.rel_path}`
        if (!keepExisting || !candidatesByKey.has(key)) candidatesByKey.set(key, row)
      }
    }

    if (trigramTerms.length > 0) {
      const matchExpr = trigramTerms.map(quoteFtsPhrase).join(' ')
      const shortLike = buildLikeTermClauses(shortTerms)
      const shortWhere = shortLike.clauses.length > 0 ? `AND ${shortLike.clauses.join(' AND ')}` : ''
      addCandidates(
        this.db
          .prepare(
            `SELECT ${CANDIDATE_SELECT_PREFIX}, bm25(note_fts, 0.0, 0.0, 4.0, 2.0, 1.0) AS fts_rank
             FROM note_fts f JOIN note_files nf ON nf.vault_id = f.vault_id AND nf.rel_path = f.rel_path
             WHERE note_fts MATCH ? ${shortWhere} ${filterSql}
             ORDER BY fts_rank ASC, nf.modified_at DESC LIMIT ?`,
          )
          .all(matchExpr, ...shortLike.params, ...filterParams, fetchCap) as unknown as SearchCandidateRow[],
      )

      // Path-match supplement because `rel_path` is UNINDEXED in `note_fts`.
      const pathClauses = trigramTerms.map(() => "lower(nf.rel_path) LIKE ? ESCAPE '\\'")
      const pathParams = trigramTerms.map((t) => `%${escapeLikePattern(asciiLower(t))}%`)
      const allTermsLike = buildLikeTermClauses(terms)
      addCandidates(
        this.db
          .prepare(
            `SELECT ${CANDIDATE_SELECT_PREFIX}, NULL AS fts_rank
             FROM note_files nf JOIN note_fts f ON f.vault_id = nf.vault_id AND f.rel_path = nf.rel_path
             WHERE (${pathClauses.join(' OR ')}) AND ${allTermsLike.clauses.join(' AND ')} ${filterSql}
             ORDER BY nf.modified_at DESC LIMIT ?`,
          )
          .all(...pathParams, ...allTermsLike.params, ...filterParams, fetchCap) as unknown as SearchCandidateRow[],
        true,
      )
    } else {
      const allShortLike = buildLikeTermClauses(shortTerms)
      addCandidates(
        this.db
          .prepare(
            `SELECT ${CANDIDATE_SELECT_PREFIX}, NULL AS fts_rank
             FROM note_files nf JOIN note_fts f ON f.vault_id = nf.vault_id AND f.rel_path = nf.rel_path
             WHERE ${allShortLike.clauses.join(' AND ')} ${filterSql}
             ORDER BY nf.modified_at DESC LIMIT ?`,
          )
          .all(...allShortLike.params, ...filterParams, fetchCap) as unknown as SearchCandidateRow[],
      )
    }

    const scored: NotesSearchHit[] = []
    for (const row of candidatesByKey.values()) {
      if (!candidateMatchesAllTerms(row, terms)) continue
      const tags = parseTagsJson(row.tags_json)
      scored.push({
        vault: row.vault_id,
        path: row.rel_path,
        title: row.title,
        tags,
        excerpt: row.excerpt,
        snippet: buildPlainSnippet(row.body, row.excerpt, terms),
        modifiedAt: row.modified_at,
        score: scoreCandidate(row, cleanedQuery, terms, tags),
        ...(row.source_conv_id !== null ? { sourceConversationId: row.source_conv_id } : {}),
      })
    }

    scored.sort(
      (a, b) =>
        b.score - a.score ||
        b.modifiedAt - a.modifiedAt ||
        a.path.localeCompare(b.path) ||
        a.vault.localeCompare(b.vault),
    )
    return {
      hits: scored.slice(offset, offset + limit),
      hasMore: scored.length > offset + limit,
    }
  }

  getBacklinks(vaultId: string, relPath: string): NoteBacklinkItem[] {
    this.assertOpen()
    const normVault = normalizeVaultIdParam(vaultId)
    const normPath = normalizeNoteRelPath(relPath)
    const rows = this.stmt(SQL.backlinks).all(normVault, normPath, normVault, normPath) as Array<{
      vault: string
      path: string
      title: string
      excerpt: string
    }>
    return rows.map((row) => ({
      vault: row.vault,
      path: row.path,
      title: row.title,
      ...(row.excerpt !== '' ? { excerpt: row.excerpt } : {}),
    }))
  }

  getStats(): NotesIndexStats {
    this.assertOpen()
    const countOf = (sql: string): number => (this.stmt(sql).get() as { count: number } | undefined)?.count ?? 0
    return {
      fileCount: countOf(SQL.countFiles),
      linkCount: countOf(SQL.countLinks),
      vaultCount: countOf(SQL.countVaults),
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.stmts.clear()
    this.db.close()
  }
}

// ---------------------------------------------------------------------------
// Host-facing sync coordination for one plugin instance
// ---------------------------------------------------------------------------

export function redactSearchHit(
  hit: NotesSearchHit,
  redact: (text: string) => string,
  nodeId: string = 'local',
): SearchNoteHit {
  return {
    vault: hit.vault,
    nodeId,
    path: hit.path,
    target: buildNoteDeepLinkTarget(hit.path, hit.vault),
    title: compactOneLine(redact(hit.title)) ?? redact(hit.path),
    tags: hit.tags.map((tag) => redact(tag)),
    excerpt: redact(hit.excerpt),
    snippet: redact(hit.snippet),
    modifiedAt: hit.modifiedAt,
    score: hit.score,
    ...(hit.sourceConversationId !== undefined ? { sourceConversationId: hit.sourceConversationId } : {}),
  }
}

export function makeNotesIndexReadNoteHook(
  fs: ScopedNodeFs,
  signal?: AbortSignal,
): NotesIndexVaultSyncHooks['readNote'] {
  return async (relPath) => {
    try {
      const read = await fs.readText(relPath, { maxBytes: NOTES_MAX_FILE_BYTES, signal })
      return {
        content: read.content,
        size: read.size,
        modifiedAt: Math.round(read.mtimeMs),
        sha256: read.sha256,
      }
    } catch (err) {
      if (err instanceof HelmxError && (err.code === 'node_offline' || err.code === 'aborted')) throw err
      return null
    }
  }
}

function makeSyncTargetFromFs(
  fs: ScopedNodeFs,
  vaultId: string,
  signal?: AbortSignal,
): NotesIndexVaultSyncTarget {
  return {
    id: vaultId,
    readNote: makeNotesIndexReadNoteHook(fs, signal),
    async listCandidates(): Promise<ReadonlyArray<NotesIndexScanCandidate>> {
      let tree
      try {
        tree = await fs.scanTree(
          {
            ignoreDirs: [...NOTES_IGNORED_DIR_NAMES],
            ignoreHidden: true,
            extensions: ['.md'],
            maxEntries: NOTES_MAX_SCAN_FILES,
          },
          signal,
        )
      } catch (err) {
        if (err instanceof HelmxError && err.code === 'not_found') return []
        throw err
      }
      const out: NotesIndexScanCandidate[] = []
      for (const entry of tree.entries) {
        if (entry.size > NOTES_MAX_FILE_BYTES) continue
        try {
          const mtime = Math.round(entry.mtimeMs)
          out.push({ path: normalizeNoteRelPath(entry.relPath), modifiedAt: mtime, mtimeMs: mtime, size: entry.size })
        } catch {
          // Ignore invalid/hidden paths.
        }
      }
      return out
    },
  }
}

export type NotesIndexSyncHost = Pick<HelmxHostApi, 'scopedFs'>

export interface NotesIndexSyncDeps {
  readonly dataDir: string
  readonly host: NotesIndexSyncHost
  readonly listAllVaults: (signal?: AbortSignal) => Promise<NotesVaultInfo[]>
}

export interface NotesIndexSync {
  start(): void
  get(): NotesSearchIndex
  syncAllVaults(signal?: AbortSignal, opts?: { force?: boolean }): Promise<NotesVaultInfo[]>
  syncVault(vault: { id: string; nodeId: string; path: string }, signal?: AbortSignal): Promise<NotesVaultSyncChangePaths>
  markSynced(vaultId: string): void
  invalidateSyncTtl(vaultIds: Iterable<string>): void
  stop(): void
}

export function createNotesIndexSync(deps: NotesIndexSyncDeps): NotesIndexSync {
  const { dataDir, host, listAllVaults } = deps
  let searchIndex: NotesSearchIndex | null = null
  let stopped = false
  let syncChain: Promise<void> = Promise.resolve()
  const lastVaultSyncMs = new Map<string, number>()

  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = syncChain.then(fn, fn)
    syncChain = next.then(() => undefined, () => undefined)
    return next
  }

  const get = (): NotesSearchIndex => (searchIndex ??= new NotesSearchIndex(resolveNotesIndexDbPath(dataDir)))

  const makeSyncTarget = (
    vault: { id: string; nodeId: string; path: string },
    signal?: AbortSignal,
  ): NotesIndexVaultSyncTarget =>
    makeSyncTargetFromFs(host.scopedFs({ nodeId: vault.nodeId, rootPath: vault.path }), vault.id, signal)

  return {
    start() {
      stopped = false
    },
    get,
    async syncAllVaults(signal, opts = {}) {
      return runSerialized(async () => {
        if (signal?.aborted || stopped) return []
        const vaults = await listAllVaults(signal)
        if (signal?.aborted || stopped) return vaults

        const now = Date.now()
        const onlineTargets: NotesIndexVaultSyncTarget[] = []
        const preserveVaultIds: string[] = []

        for (const v of vaults) {
          if (!v.online) {
            // Temporarily offline remote vault: NEVER delete cached FTS5/backlink rows!
            preserveVaultIds.push(v.id)
            continue
          }
          if (!v.exists || v.path === '') continue
          if (v.nodeId !== 'local' && opts.force !== true) {
            const lastSync = lastVaultSyncMs.get(v.id)
            if (lastSync !== undefined && now - lastSync < REMOTE_VAULT_SYNC_TTL_MS) {
              preserveVaultIds.push(v.id)
              continue
            }
          }
          onlineTargets.push(makeSyncTarget(v, signal))
        }

        if (signal?.aborted || stopped) return vaults
        await get().syncAllVaults(onlineTargets, { preserveVaultIds })
        const syncedAt = Date.now()
        for (const t of onlineTargets) lastVaultSyncMs.set(t.id, syncedAt)
        return vaults
      })
    },
    async syncVault(vault, signal) {
      return runSerialized(async () => {
        if (signal?.aborted || stopped) return { updatedPaths: [], removedPaths: [] }
        const diff = await get().syncVaultWithChanges(vault.id, makeSyncTarget(vault, signal))
        lastVaultSyncMs.set(vault.id, Date.now())
        return { updatedPaths: diff.updatedPaths, removedPaths: diff.removedPaths }
      })
    },
    markSynced(vaultId) {
      lastVaultSyncMs.set(vaultId, Date.now())
    },
    invalidateSyncTtl(vaultIds) {
      for (const vid of vaultIds) lastVaultSyncMs.delete(vid)
    },
    stop() {
      stopped = true
      if (searchIndex !== null) {
        searchIndex.close()
        searchIndex = null
      }
    },
  }
}
