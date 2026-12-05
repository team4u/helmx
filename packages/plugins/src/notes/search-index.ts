/**
 * Plugin-isolated derived SQLite FTS5 + backlinks search engine for `builtin:notes`.
 *
 * Architecture invariants:
 * - Stored strictly inside `<ctx.dataDir>/notes-index.sqlite` via Node's built-in
 *   `node:sqlite` (`DatabaseSync`). Never touches kernel's `state.sqlite`.
 * - Pure derived cache: Markdown files on disk are the sole source of truth.
 *   Schema mismatches or corrupted/missing DB files automatically rebuild cleanly
 *   with zero migration baggage.
 * - Hybrid CJK + ASCII search: terms with >= 3 Unicode code points query FTS5
 *   `trigram` (`MATCH` with literal phrase quoting); 1..2 code-point terms
 *   (e.g. 2-char Chinese words `缓存`, `鉴权`) use parameterized `LIKE` against
 *   `title`, `tags_text`, `rel_path`, and `body`.
 */
import { mkdirSync, unlinkSync } from 'node:fs'
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { HelmxError, type HelmxHostApi, type ScopedNodeFs } from '@helmx/protocol'
import { compactOneLine } from '../search-utils.js'
import { extractSourceConversationFromFields } from './capture.js'
import {
  NOTES_IGNORED_DIR_NAMES,
  NOTES_MAX_FILE_BYTES,
  NOTES_MAX_SCAN_FILES,
  type NotesVaultInfo,
  type SearchNoteHit,
} from './contracts.js'
import { parseNoteMarkdown } from './frontmatter.js'
import { extractStandardMarkdownNoteLinks } from './markdown-links.js'
import { normalizeVaultIdParam } from './sources.js'
import {
  isPathInsideRoot,
  normalizeNoteRelPath,
  resolveVaultRealRoot,
  sha256Hex,
} from './vault.js'

export const NOTES_SEARCH_INDEX_FILENAME = 'notes-index.sqlite' as const
export const NOTES_INDEX_SCHEMA_VERSION = 1 as const

const DEFAULT_SEARCH_LIMIT = 20
const MAX_SEARCH_LIMIT = 100
const MAX_SEARCH_TERMS = 32
const MAX_SEARCH_QUERY_CHARS = 1000
const SNIPPET_MAX_CHARS = 140
const SNIPPET_LEAD_CHARS = 40
const CANDIDATE_OVERFETCH_LIMIT = 250

export interface NotesIndexScanCandidate {
  path: string
  modifiedAt: number
  size: number
  mtimeMs?: number
  title?: string
  tags?: readonly string[]
  excerpt?: string
  sha256?: string
  /** Optional full raw Markdown content including frontmatter (avoids re-reading disk when supplied). */
  content?: string
  /** Optional Markdown body fallback when neither `content` nor readable `vaultRoot` is provided. */
  body?: string
  /** Compatible with `ScannedNoteRecord.searchBody`. */
  searchBody?: string
}

export interface NotesIndexVaultSyncHooks {
  /** Cross-node candidate lister (e.g. via `ScopedNodeFs.scanTree`), bypassing local `node:fs`. */
  listCandidates?: () => Promise<ReadonlyArray<NotesIndexScanCandidate>>
  /** Cross-node note reader (e.g. via `ScopedNodeFs.readText`), bypassing local `node:fs`. */
  readNote?: (
    relPath: string,
  ) => Promise<{ content: string; size: number; modifiedAt: number; sha256: string } | null>
}

export interface NotesIndexVaultSyncTarget extends NotesIndexVaultSyncHooks {
  id: string
  root: string
  scannedNotes?: ReadonlyArray<NotesIndexScanCandidate>
}

export interface NotesSyncAllVaultsOptions {
  /** Mounted vault IDs whose host node is currently offline; their cached FTS5/backlink rows MUST be preserved. */
  preserveVaultIds?: Iterable<string>
}

export interface NotesVaultSyncSummary {
  vaultId: string
  updated: number
  skipped: number
  removed: number
}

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
  modifiedAt: number
  size: number
  mtimeMs?: number
}

export interface NotesSearchQuery {
  query: string
  vault?: string
  /** Optional whitelist of online Vault IDs (empty array returns `[]` immediately). */
  vaultIds?: ReadonlyArray<string>
  tag?: string
  limit?: number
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
CREATE TABLE IF NOT EXISTS note_index_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS note_files (
  vault_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  mtime_ms INTEGER NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  title TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  source_conv_id INTEGER,
  excerpt TEXT NOT NULL,
  modified_at INTEGER NOT NULL,
  PRIMARY KEY (vault_id, rel_path)
);
CREATE VIRTUAL TABLE IF NOT EXISTS note_fts USING fts5(
  vault_id UNINDEXED,
  rel_path UNINDEXED,
  title,
  tags_text,
  body,
  tokenize='trigram'
);
CREATE TABLE IF NOT EXISTS note_links (
  from_vault TEXT NOT NULL,
  from_path TEXT NOT NULL,
  to_vault TEXT NOT NULL,
  to_path TEXT NOT NULL,
  raw_target TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_note_links_to ON note_links (to_vault, to_path);
CREATE INDEX IF NOT EXISTS idx_note_links_from ON note_links (from_vault, from_path);
`

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (ch) => ch.toLowerCase())
}

function escapeLikePattern(term: string): string {
  return term.replace(/[\\_%]/g, '\\$&')
}

function quoteFtsPhrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function parseQueryTerms(rawQuery: string): {
  cleanedQuery: string
  terms: string[]
  trigramTerms: string[]
  shortTerms: string[]
} {
  const cleanedQuery = rawQuery.replace(/\0/g, ' ').trim()
  if (cleanedQuery === '') {
    return { cleanedQuery: '', terms: [], trigramTerms: [], shortTerms: [] }
  }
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
  for (const token of cleanedQuery.split(/\s+/)) {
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
    if (Array.from(token).length >= 3) {
      trigramTerms.push(token)
    } else {
      shortTerms.push(token)
    }
  }
  return { cleanedQuery, terms, trigramTerms, shortTerms }
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_SEARCH_LIMIT
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) {
    return DEFAULT_SEARCH_LIMIT
  }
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
  if (end < text.length && isLowSurrogate(text.charCodeAt(end))) {
    end -= 1
  }
  return `${text.slice(0, end).trimEnd()}…`
}

function buildPlainSnippet(
  rawBody: string,
  fallbackExcerpt: string,
  terms: readonly string[],
): string {
  const plain = normalizePlainText(rawBody)
  if (plain === '') {
    return clipPlainText(fallbackExcerpt.replace(/\s+/g, ' ').trim(), SNIPPET_MAX_CHARS)
  }

  let firstMatchStart = -1
  let firstMatchEnd = -1
  for (const term of terms) {
    if (term === '') continue
    const re = new RegExp(escapeRegExp(term), 'i')
    const hit = re.exec(plain)
    if (hit !== null) {
      if (firstMatchStart === -1 || hit.index < firstMatchStart) {
        firstMatchStart = hit.index
        firstMatchEnd = hit.index + hit[0].length
      }
    }
  }

  if (firstMatchStart === -1) {
    const fallback = fallbackExcerpt.replace(/\s+/g, ' ').trim()
    return clipPlainText(fallback !== '' ? fallback : plain, SNIPPET_MAX_CHARS)
  }

  if (plain.length <= SNIPPET_MAX_CHARS) {
    return plain
  }

  let start = Math.max(0, firstMatchStart - SNIPPET_LEAD_CHARS)
  const windowWidth = Math.max(SNIPPET_MAX_CHARS, firstMatchEnd - start)
  let end = Math.min(plain.length, start + windowWidth)
  if (end === plain.length) {
    start = Math.max(0, end - windowWidth)
  }
  if (start > 0 && start < plain.length && isLowSurrogate(plain.charCodeAt(start))) {
    start += 1
  }
  if (end > start && end < plain.length && isLowSurrogate(plain.charCodeAt(end))) {
    end -= 1
  }

  while (start < end && plain[start] === ' ') start += 1
  while (end > start && plain[end - 1] === ' ') end -= 1

  const prefix = start > 0 ? '…' : ''
  const suffix = end < plain.length ? '…' : ''
  return `${prefix}${plain.slice(start, end)}${suffix}`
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

  // Strict tier ordering:
  // title exact (1000) > title prefix (900) > title match (700..800)
  // > tag match (500..600) > path match (350..400) > body BM25/match (200..295).
  let base: number
  if (titleLower === qLower) {
    base = 1000
  } else if (titleLower.startsWith(qLower)) {
    base = 900
  } else if (titleLower.includes(qLower) || allInTitle) {
    base = 800
  } else if (anyInTitle) {
    base = 700
  } else if (exactTag || allInTags) {
    base = 600
  } else if (anyInTags) {
    base = 500
  } else if (pathLower.includes(qLower) || allInPath) {
    base = 400
  } else if (anyInPath) {
    base = 350
  } else {
    // SQLite FTS5 `bm25()` returns negative values where more negative = stronger relevance.
    const bm25Rank = row.fts_rank
    const bm25Bonus =
      bm25Rank !== null && Number.isFinite(bm25Rank)
        ? Math.min(95, Math.max(0, Math.round(-bm25Rank * 10)))
        : 0
    base = 200 + bm25Bonus
  }

  // Bounded secondary bonus (< 30) so multi-field hits beat single-field hits inside the same tier.
  let secondaryBonus = 0
  if (base >= 700) {
    if (anyInTags) secondaryBonus += 10
    if (anyInBody) secondaryBonus += 10
  } else if (base >= 500 && anyInBody) {
    secondaryBonus += 10
  } else if (base >= 350 && anyInBody) {
    secondaryBonus += 10
  }

  return base + secondaryBonus
}

function candidateMatchesAllTerms(row: SearchCandidateRow, terms: readonly string[]): boolean {
  if (terms.length === 0) return true
  const titleLower = row.title.toLowerCase()
  const tagsLower = row.tags_text.toLowerCase()
  const pathLower = row.rel_path.toLowerCase()
  const bodyLower = row.body.toLowerCase()
  return terms.every((term) => {
    const needle = term.toLowerCase()
    return (
      titleLower.includes(needle) ||
      tagsLower.includes(needle) ||
      pathLower.includes(needle) ||
      bodyLower.includes(needle)
    )
  })
}

async function readContainedVaultMarkdown(
  vaultReal: string,
  relPath: string,
): Promise<{ content: string; size: number; modifiedAt: number; sha256: string } | null> {
  const segments = relPath.split('/')
  let cursor = vaultReal
  for (const seg of segments) {
    cursor = path.join(cursor, seg)
    let st
    try {
      st = await lstat(cursor)
    } catch {
      return null
    }
    if (st.isSymbolicLink()) {
      let targetReal: string
      try {
        targetReal = await realpath(cursor)
      } catch {
        return null
      }
      if (!isPathInsideRoot(vaultReal, targetReal)) return null
      const targetRel = path.relative(vaultReal, targetReal).split(path.sep)
      if (targetRel.some((part) => part.startsWith('.'))) return null
    }
  }

  let finalReal: string
  try {
    finalReal = await realpath(cursor)
  } catch {
    return null
  }
  if (!isPathInsideRoot(vaultReal, finalReal)) return null

  let info
  try {
    info = await stat(finalReal)
  } catch {
    return null
  }
  if (!info.isFile() || info.size > NOTES_MAX_FILE_BYTES) return null

  let buf: Buffer
  try {
    buf = await readFile(finalReal)
  } catch {
    return null
  }
  return {
    content: buf.toString('utf-8'),
    size: info.size,
    modifiedAt: Math.round(info.mtimeMs),
    sha256: sha256Hex(buf),
  }
}

async function statWalkVaultMarkdown(vaultReal: string): Promise<NotesIndexScanCandidate[]> {
  const visitedDirs = new Set<string>([vaultReal])
  const results: NotesIndexScanCandidate[] = []
  let hitLimit = false

  const walk = async (absDir: string, relPrefix: string): Promise<void> => {
    if (hitLimit) return
    let entries
    try {
      entries = await readdir(absDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (hitLimit) return
      if (entry.name.startsWith('.')) continue
      if (entry.isDirectory() && NOTES_IGNORED_DIR_NAMES.has(entry.name)) continue

      const entryAbs = path.join(absDir, entry.name)
      const entryRel = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`
      let isDir = entry.isDirectory()
      let isFile = entry.isFile()

      if (entry.isSymbolicLink()) {
        let targetReal: string
        try {
          targetReal = await realpath(entryAbs)
        } catch {
          continue
        }
        if (!isPathInsideRoot(vaultReal, targetReal)) continue
        const targetParts = path.relative(vaultReal, targetReal).split(path.sep)
        if (targetParts.some((part) => part.startsWith('.'))) continue
        try {
          const st = await stat(targetReal)
          isDir = st.isDirectory()
          isFile = st.isFile()
        } catch {
          continue
        }
        if (isDir) {
          if (NOTES_IGNORED_DIR_NAMES.has(entry.name)) continue
          if (targetParts.some((part) => NOTES_IGNORED_DIR_NAMES.has(part))) continue
          if (visitedDirs.has(targetReal)) continue
          visitedDirs.add(targetReal)
        } else if (targetParts.slice(0, -1).some((part) => NOTES_IGNORED_DIR_NAMES.has(part))) {
          continue
        }
      }

      if (isDir) {
        await walk(entryAbs, entryRel)
        continue
      }
      if (!isFile || !/\.md$/i.test(entry.name)) continue
      if (results.length >= NOTES_MAX_SCAN_FILES) {
        hitLimit = true
        return
      }
      let info
      try {
        info = await stat(entryAbs)
      } catch {
        continue
      }
      if (!info.isFile() || info.size > NOTES_MAX_FILE_BYTES) continue
      results.push({
        path: entryRel,
        modifiedAt: Math.round(info.mtimeMs),
        mtimeMs: Math.round(info.mtimeMs),
        size: info.size,
      })
    }
  }

  await walk(vaultReal, '')
  return results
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
  modifiedAt: number
  searchBody: string
  links: Array<{ toVault: string; toPath: string; rawTarget: string }>
}

function prepareNoteRow(vaultId: string, relPath: string, input: {
  content?: string
  body?: string
  title?: string
  tags?: readonly string[]
  excerpt?: string
  sha256?: string
  modifiedAt: number
  mtimeMs: number
  size: number
}): PreparedNoteRow {
  let title: string
  let tags: string[]
  let excerpt: string
  let searchBody: string
  let linkSourceText: string
  let sourceConvId: number | null = null

  if (input.content !== undefined) {
    const parsed = parseNoteMarkdown(input.content, relPath)
    title = input.title !== undefined && input.title.trim() !== '' ? input.title.trim() : parsed.title
    tags = input.tags !== undefined ? [...input.tags] : parsed.tags
    excerpt = input.excerpt !== undefined ? input.excerpt : parsed.excerpt
    const combinedBody =
      parsed.rawRecord !== undefined && parsed.rawRecord !== ''
        ? `${parsed.body}\n\n${parsed.rawRecord}`
        : parsed.body
    searchBody = input.body !== undefined ? input.body : combinedBody
    linkSourceText = combinedBody
    sourceConvId = extractSourceConversationFromFields(parsed.extraFields)?.conversationId ?? null
  } else {
    const rawBody = input.body ?? ''
    const fallbackName = path.posix.basename(relPath).replace(/\.md$/i, '') || relPath
    title = input.title !== undefined && input.title.trim() !== '' ? input.title.trim() : fallbackName
    tags = input.tags !== undefined ? [...input.tags] : []
    excerpt = input.excerpt ?? clipPlainText(normalizePlainText(rawBody), 160)
    searchBody = rawBody
    linkSourceText = rawBody
  }

  const sha256 =
    input.sha256 !== undefined && input.sha256 !== ''
      ? input.sha256
      : sha256Hex(input.content ?? searchBody)
  const links = extractStandardMarkdownNoteLinks(linkSourceText, vaultId, relPath)

  return {
    vaultId,
    relPath,
    mtimeMs: Math.round(input.mtimeMs),
    size: Math.max(0, Math.round(input.size)),
    sha256,
    title,
    tags,
    sourceConvId,
    excerpt,
    modifiedAt: Math.round(input.modifiedAt),
    searchBody,
    links,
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
  private closed = false
  private rebuilt = false

  constructor(dbPath: string) {
    this.dbPath = dbPath
    this.db = this.openOrRebuildDatabase()
  }

  /** True when the database file had to be recreated or rebuilt due to missing/mismatched/corrupt state. */
  get wasRebuiltOnOpen(): boolean {
    return this.rebuilt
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
    if (this.dbPath !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL;')
    }
    db.exec('PRAGMA synchronous = NORMAL;')
    db.exec('PRAGMA busy_timeout = 5000;')
  }

  private isSchemaHealthy(db: DatabaseSync): boolean {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>
    const tableNames = new Set(tables.map((row) => row.name))
    if (
      !tableNames.has('note_index_meta') ||
      !tableNames.has('note_files') ||
      !tableNames.has('note_fts') ||
      !tableNames.has('note_links')
    ) {
      return false
    }

    const versionRow = db
      .prepare("SELECT value FROM note_index_meta WHERE key = 'schema_version'")
      .get() as { value?: string } | undefined
    if (versionRow?.value !== String(NOTES_INDEX_SCHEMA_VERSION)) {
      return false
    }

    // Smoke-probe all three derived tables so truncated/corrupted virtual tables trigger rebuild.
    db.prepare('SELECT 1 FROM note_files LIMIT 1').get()
    db.prepare('SELECT 1 FROM note_fts LIMIT 1').get()
    db.prepare('SELECT 1 FROM note_links LIMIT 1').get()
    return true
  }

  private rebuildSchemaInPlace(db: DatabaseSync): void {
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(`
        DROP TABLE IF EXISTS note_links;
        DROP TABLE IF EXISTS note_fts;
        DROP TABLE IF EXISTS note_files;
        DROP TABLE IF EXISTS note_index_meta;
      `)
      db.exec(INDEX_DDL)
      db.prepare(
        "INSERT OR REPLACE INTO note_index_meta (key, value) VALUES ('schema_version', ?)",
      ).run(String(NOTES_INDEX_SCHEMA_VERSION))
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
    this.db
      .prepare(
        `INSERT INTO note_files (
          vault_id, rel_path, mtime_ms, size, sha256, title, tags_json,
          source_conv_id, excerpt, modified_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(vault_id, rel_path) DO UPDATE SET
          mtime_ms = excluded.mtime_ms,
          size = excluded.size,
          sha256 = excluded.sha256,
          title = excluded.title,
          tags_json = excluded.tags_json,
          source_conv_id = excluded.source_conv_id,
          excerpt = excluded.excerpt,
          modified_at = excluded.modified_at`,
      )
      .run(
        row.vaultId,
        row.relPath,
        row.mtimeMs,
        row.size,
        row.sha256,
        row.title,
        JSON.stringify(row.tags),
        row.sourceConvId,
        row.excerpt,
        row.modifiedAt,
      )

    this.db
      .prepare('DELETE FROM note_fts WHERE vault_id = ? AND rel_path = ?')
      .run(row.vaultId, row.relPath)
    this.db
      .prepare(
        'INSERT INTO note_fts (vault_id, rel_path, title, tags_text, body) VALUES (?, ?, ?, ?, ?)',
      )
      .run(row.vaultId, row.relPath, row.title, row.tags.join(' '), row.searchBody)

    this.db
      .prepare('DELETE FROM note_links WHERE from_vault = ? AND from_path = ?')
      .run(row.vaultId, row.relPath)
    if (row.links.length > 0) {
      const insertLink = this.db.prepare(
        'INSERT INTO note_links (from_vault, from_path, to_vault, to_path, raw_target) VALUES (?, ?, ?, ?, ?)',
      )
      for (const link of row.links) {
        insertLink.run(row.vaultId, row.relPath, link.toVault, link.toPath, link.rawTarget)
      }
    }
  }

  private deleteNoteRow(vaultId: string, relPath: string): void {
    this.db
      .prepare('DELETE FROM note_files WHERE vault_id = ? AND rel_path = ?')
      .run(vaultId, relPath)
    this.db
      .prepare('DELETE FROM note_fts WHERE vault_id = ? AND rel_path = ?')
      .run(vaultId, relPath)
    this.db
      .prepare('DELETE FROM note_links WHERE from_vault = ? AND from_path = ?')
      .run(vaultId, relPath)
  }

  /**
   * Incrementally sync a single Vault by `(vault_id, rel_path, mtime_ms, size)`:
   * skips unchanged notes, updates new/modified notes (including standard Markdown
   * links & `source: helmx://conversation/<id>` frontmatter), and prunes deleted files.
   */
  async syncVault(
    vaultId: string,
    vaultRoot: string,
    scannedNotes?: ReadonlyArray<NotesIndexScanCandidate>,
    hooks?: NotesIndexVaultSyncHooks,
  ): Promise<NotesVaultSyncSummary> {
    this.assertOpen()
    const normVault = normalizeVaultIdParam(vaultId)
    const useRemoteHooks = hooks?.listCandidates !== undefined || hooks?.readNote !== undefined
    const vaultReal =
      !useRemoteHooks && vaultRoot.trim() !== ''
        ? await resolveVaultRealRoot(vaultRoot)
        : undefined

    const candidates: ReadonlyArray<NotesIndexScanCandidate> =
      scannedNotes !== undefined
        ? scannedNotes
        : hooks?.listCandidates !== undefined
          ? await hooks.listCandidates()
          : vaultReal !== undefined
            ? await statWalkVaultMarkdown(vaultReal)
            : []

    const existingRows = this.db
      .prepare('SELECT rel_path, mtime_ms, size FROM note_files WHERE vault_id = ?')
      .all(normVault) as Array<{ rel_path: string; mtime_ms: number; size: number }>
    const existingByPath = new Map<string, { mtimeMs: number; size: number }>()
    for (const row of existingRows) {
      existingByPath.set(row.rel_path, { mtimeMs: row.mtime_ms, size: row.size })
    }

    const seenPaths = new Set<string>()
    const toUpsert: PreparedNoteRow[] = []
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

      if (candidate.content !== undefined) {
        toUpsert.push(
          prepareNoteRow(normVault, relPath, {
            content: candidate.content,
            ...(candidate.title !== undefined ? { title: candidate.title } : {}),
            ...(candidate.tags !== undefined ? { tags: candidate.tags } : {}),
            ...(candidate.excerpt !== undefined ? { excerpt: candidate.excerpt } : {}),
            ...(candidate.sha256 !== undefined ? { sha256: candidate.sha256 } : {}),
            modifiedAt: candidate.modifiedAt,
            mtimeMs,
            size,
          }),
        )
        continue
      }

      if (hooks?.readNote !== undefined) {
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
          continue
        }
      } else if (vaultReal !== undefined) {
        const diskFile = await readContainedVaultMarkdown(vaultReal, relPath)
        if (diskFile !== null) {
          toUpsert.push(
            prepareNoteRow(normVault, relPath, {
              content: diskFile.content,
              sha256: diskFile.sha256,
              modifiedAt: diskFile.modifiedAt,
              mtimeMs: candidate.mtimeMs ?? diskFile.modifiedAt,
              size: diskFile.size,
            }),
          )
          continue
        }
      }

      // Fallback when caller supplied in-memory metadata without disk access.
      const fallbackBody = candidate.body ?? candidate.searchBody ?? ''
      toUpsert.push(
        prepareNoteRow(normVault, relPath, {
          body: fallbackBody,
          ...(candidate.title !== undefined ? { title: candidate.title } : {}),
          ...(candidate.tags !== undefined ? { tags: candidate.tags } : {}),
          ...(candidate.excerpt !== undefined ? { excerpt: candidate.excerpt } : {}),
          ...(candidate.sha256 !== undefined ? { sha256: candidate.sha256 } : {}),
          modifiedAt: candidate.modifiedAt,
          mtimeMs,
          size,
        }),
      )
    }

    const toRemove: string[] = []
    for (const relPath of existingByPath.keys()) {
      if (!seenPaths.has(relPath)) {
        toRemove.push(relPath)
      }
    }

    if (toUpsert.length > 0 || toRemove.length > 0) {
      this.runInTransaction(() => {
        for (const row of toUpsert) {
          this.writePreparedRow(row)
        }
        for (const relPath of toRemove) {
          this.deleteNoteRow(normVault, relPath)
        }
      })
    }

    return {
      vaultId: normVault,
      updated: toUpsert.length,
      skipped,
      removed: toRemove.length,
    }
  }

  /**
   * Incrementally sync all online mounted Vaults and prune ONLY unmounted Vaults.
   * Any Vault ID passed in `options.preserveVaultIds` (temporarily offline mounted
   * remote vaults) keeps all cached FTS5 / metadata / backlink rows intact!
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
      const hooks =
        vault.listCandidates !== undefined || vault.readNote !== undefined
          ? {
              ...(vault.listCandidates !== undefined ? { listCandidates: vault.listCandidates } : {}),
              ...(vault.readNote !== undefined ? { readNote: vault.readNote } : {}),
            }
          : undefined
      const summary = await this.syncVault(vault.id, vault.root, vault.scannedNotes, hooks)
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

    const indexedVaultRows = this.db
      .prepare('SELECT DISTINCT vault_id FROM note_files')
      .all() as Array<{ vault_id: string }>
    const staleVaults = indexedVaultRows
      .map((row) => row.vault_id)
      .filter((id) => !keepIds.has(id))

    if (staleVaults.length > 0) {
      this.runInTransaction(() => {
        for (const staleId of staleVaults) {
          this.db.prepare('DELETE FROM note_files WHERE vault_id = ?').run(staleId)
          this.db.prepare('DELETE FROM note_fts WHERE vault_id = ?').run(staleId)
          this.db.prepare('DELETE FROM note_links WHERE from_vault = ?').run(staleId)
        }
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

  /** 0ms post-write single-note index update (runs in one atomic transaction). */
  upsertSingleNote(vaultId: string, note: UpsertSingleNoteInput): void {
    this.assertOpen()
    const normVault = normalizeVaultIdParam(vaultId)
    const relPath = normalizeNoteRelPath(note.path)
    const prepared = prepareNoteRow(normVault, relPath, {
      ...(note.content !== undefined ? { content: note.content } : {}),
      ...(note.body !== undefined ? { body: note.body } : {}),
      ...(note.title !== undefined ? { title: note.title } : {}),
      ...(note.tags !== undefined ? { tags: note.tags } : {}),
      ...(note.excerpt !== undefined ? { excerpt: note.excerpt } : {}),
      ...(note.sha256 !== undefined ? { sha256: note.sha256 } : {}),
      modifiedAt: note.modifiedAt,
      mtimeMs: note.mtimeMs ?? note.modifiedAt,
      size: note.size,
    })
    this.runInTransaction(() => {
      this.writePreparedRow(prepared)
    })
  }

  /** 0ms post-delete single-note removal from files, FTS, and outgoing links. */
  removeSingleNote(vaultId: string, relPath: string): void {
    this.assertOpen()
    const normVault = normalizeVaultIdParam(vaultId)
    const normPath = normalizeNoteRelPath(relPath)
    this.runInTransaction(() => {
      this.deleteNoteRow(normVault, normPath)
    })
  }

  /** Remove all indexed entries belonging to an unmounted Vault. */
  removeVault(vaultId: string): void {
    this.assertOpen()
    const normVault = normalizeVaultIdParam(vaultId)
    this.runInTransaction(() => {
      this.db.prepare('DELETE FROM note_files WHERE vault_id = ?').run(normVault)
      this.db.prepare('DELETE FROM note_fts WHERE vault_id = ?').run(normVault)
      this.db.prepare('DELETE FROM note_links WHERE from_vault = ?').run(normVault)
    })
  }

  /**
   * Hybrid FTS5 `trigram` + short-term parameterized `LIKE` search across indexed
   * Vaults, with deterministic tier ranking and safe plain-text body snippets.
   */
  search(options: NotesSearchQuery): NotesSearchHit[] {
    this.assertOpen()
    const limit = normalizeLimit(options.limit)
    const vaultFilter =
      options.vault !== undefined && options.vault.trim() !== ''
        ? normalizeVaultIdParam(options.vault)
        : undefined
    const tagFilter =
      typeof options.tag === 'string' && options.tag.trim() !== ''
        ? options.tag.trim().toLowerCase()
        : undefined

    const { cleanedQuery, terms, trigramTerms, shortTerms } = parseQueryTerms(options.query ?? '')

    const filterClauses: string[] = []
    const filterParams: Array<string | number> = []
    if (vaultFilter !== undefined) {
      filterClauses.push('AND nf.vault_id = ?')
      filterParams.push(vaultFilter)
    } else if (options.vaultIds !== undefined) {
      const normalizedIds = [...new Set(options.vaultIds.map((id) => normalizeVaultIdParam(id)))]
      if (normalizedIds.length === 0) return []
      filterClauses.push(`AND nf.vault_id IN (${normalizedIds.map(() => '?').join(', ')})`)
      filterParams.push(...normalizedIds)
    }
    if (tagFilter !== undefined) {
      filterClauses.push(
        'AND EXISTS (SELECT 1 FROM json_each(nf.tags_json) je WHERE lower(je.value) = ?)',
      )
      filterParams.push(tagFilter)
    }
    const filterSql = filterClauses.join(' ')

    // Empty query: return most recently modified notes honoring optional vault/tag filters.
    if (terms.length === 0) {
      const rows = this.db
        .prepare(
          `SELECT
            nf.vault_id, nf.rel_path, nf.title, nf.tags_json, nf.excerpt,
            nf.modified_at, nf.source_conv_id
          FROM note_files nf
          WHERE 1 = 1 ${filterSql}
          ORDER BY nf.modified_at DESC, nf.rel_path ASC, nf.vault_id ASC
          LIMIT ?`,
        )
        .all(...filterParams, limit) as Array<{
        vault_id: string
        rel_path: string
        title: string
        tags_json: string
        excerpt: string
        modified_at: number
        source_conv_id: number | null
      }>

      return rows.map((row, idx) => ({
        vault: row.vault_id,
        path: row.rel_path,
        title: row.title,
        tags: parseTagsJson(row.tags_json),
        excerpt: row.excerpt,
        snippet: clipPlainText(row.excerpt, SNIPPET_MAX_CHARS),
        modifiedAt: row.modified_at,
        score: Math.max(1, 100 - idx),
        ...(row.source_conv_id !== null ? { sourceConversationId: row.source_conv_id } : {}),
      }))
    }

    const candidatesByKey = new Map<string, SearchCandidateRow>()
    const fetchCap = Math.max(CANDIDATE_OVERFETCH_LIMIT, limit * 5)

    const buildLikeTermClauses = (
      likeTerms: readonly string[],
    ): { clauses: string[]; params: string[] } => {
      const clauses: string[] = []
      const params: string[] = []
      for (const term of likeTerms) {
        const pattern = `%${escapeLikePattern(asciiLower(term))}%`
        clauses.push(
          "(lower(f.title) LIKE ? ESCAPE '\\' OR lower(f.tags_text) LIKE ? ESCAPE '\\' OR lower(nf.rel_path) LIKE ? ESCAPE '\\' OR lower(f.body) LIKE ? ESCAPE '\\')",
        )
        params.push(pattern, pattern, pattern, pattern)
      }
      return { clauses, params }
    }

    if (trigramTerms.length > 0) {
      // 1. Primary inverted FTS5 trigram MATCH query.
      const matchExpr = trigramTerms.map(quoteFtsPhrase).join(' ')
      const shortLike = buildLikeTermClauses(shortTerms)
      const shortWhere =
        shortLike.clauses.length > 0 ? `AND ${shortLike.clauses.join(' AND ')}` : ''
      const ftsRows = this.db
        .prepare(
          `SELECT
            f.vault_id, f.rel_path, f.title, f.tags_text, f.body,
            nf.tags_json, nf.excerpt, nf.modified_at, nf.source_conv_id,
            bm25(note_fts, 0.0, 0.0, 4.0, 2.0, 1.0) AS fts_rank
          FROM note_fts f
          JOIN note_files nf ON nf.vault_id = f.vault_id AND nf.rel_path = f.rel_path
          WHERE note_fts MATCH ?
            ${shortWhere}
            ${filterSql}
          ORDER BY fts_rank ASC, nf.modified_at DESC
          LIMIT ?`,
        )
        .all(
          matchExpr,
          ...shortLike.params,
          ...filterParams,
          fetchCap,
        ) as unknown as SearchCandidateRow[]

      for (const row of ftsRows) {
        candidatesByKey.set(`${row.vault_id}\0${row.rel_path}`, row)
      }

      // 2. Path-match supplement because `rel_path` is UNINDEXED in `note_fts`:
      // ensures queries matching a directory/filename (e.g. `topics/adr`) also match.
      const anyTrigramInPathClauses = trigramTerms.map(() => "lower(nf.rel_path) LIKE ? ESCAPE '\\'")
      const anyTrigramInPathParams = trigramTerms.map(
        (t) => `%${escapeLikePattern(asciiLower(t))}%`,
      )
      const allTermsLike = buildLikeTermClauses(terms)
      const pathRows = this.db
        .prepare(
          `SELECT
            f.vault_id, f.rel_path, f.title, f.tags_text, f.body,
            nf.tags_json, nf.excerpt, nf.modified_at, nf.source_conv_id,
            NULL AS fts_rank
          FROM note_files nf
          JOIN note_fts f ON f.vault_id = nf.vault_id AND f.rel_path = nf.rel_path
          WHERE (${anyTrigramInPathClauses.join(' OR ')})
            AND ${allTermsLike.clauses.join(' AND ')}
            ${filterSql}
          ORDER BY nf.modified_at DESC
          LIMIT ?`,
        )
        .all(
          ...anyTrigramInPathParams,
          ...allTermsLike.params,
          ...filterParams,
          fetchCap,
        ) as unknown as SearchCandidateRow[]

      for (const row of pathRows) {
        const key = `${row.vault_id}\0${row.rel_path}`
        if (!candidatesByKey.has(key)) {
          candidatesByKey.set(key, row)
        }
      }
    } else {
      // Pure 1..2 code-point query (e.g. 2-char CJK words like `缓存`, `鉴权`):
      // trigram FTS5 produces zero tokens for <3 code points, so use parameterized LIKE.
      const allShortLike = buildLikeTermClauses(shortTerms)
      const shortRows = this.db
        .prepare(
          `SELECT
            f.vault_id, f.rel_path, f.title, f.tags_text, f.body,
            nf.tags_json, nf.excerpt, nf.modified_at, nf.source_conv_id,
            NULL AS fts_rank
          FROM note_files nf
          JOIN note_fts f ON f.vault_id = nf.vault_id AND f.rel_path = nf.rel_path
          WHERE ${allShortLike.clauses.join(' AND ')}
            ${filterSql}
          ORDER BY nf.modified_at DESC
          LIMIT ?`,
        )
        .all(
          ...allShortLike.params,
          ...filterParams,
          fetchCap,
        ) as unknown as SearchCandidateRow[]

      for (const row of shortRows) {
        candidatesByKey.set(`${row.vault_id}\0${row.rel_path}`, row)
      }
    }

    const scored: NotesSearchHit[] = []
    for (const row of candidatesByKey.values()) {
      if (!candidateMatchesAllTerms(row, terms)) continue
      const tags = parseTagsJson(row.tags_json)
      const score = scoreCandidate(row, cleanedQuery, terms, tags)
      const snippet = buildPlainSnippet(row.body, row.excerpt, terms)
      scored.push({
        vault: row.vault_id,
        path: row.rel_path,
        title: row.title,
        tags,
        excerpt: row.excerpt,
        snippet,
        modifiedAt: row.modified_at,
        score,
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

    return scored.slice(0, limit)
  }

  /**
   * Return all notes linking to `(vaultId, relPath)` ordered by `modified_at DESC`,
   * excluding self-links.
   */
  getBacklinks(vaultId: string, relPath: string): NoteBacklinkItem[] {
    this.assertOpen()
    const normVault = normalizeVaultIdParam(vaultId)
    const normPath = normalizeNoteRelPath(relPath)

    const rows = this.db
      .prepare(
        `SELECT DISTINCT
          nf.vault_id AS vault,
          nf.rel_path AS path,
          nf.title AS title,
          nf.excerpt AS excerpt,
          nf.modified_at AS modified_at
        FROM note_links nl
        JOIN note_files nf
          ON nf.vault_id = nl.from_vault AND nf.rel_path = nl.from_path
        WHERE nl.to_vault = ?
          AND nl.to_path = ?
          AND NOT (nl.from_vault = ? AND nl.from_path = ?)
        ORDER BY nf.modified_at DESC, nf.rel_path ASC, nf.vault_id ASC`,
      )
      .all(normVault, normPath, normVault, normPath) as Array<{
      vault: string
      path: string
      title: string
      excerpt: string
      modified_at: number
    }>

    return rows.map((row) => ({
      vault: row.vault,
      path: row.path,
      title: row.title,
      ...(row.excerpt !== '' ? { excerpt: row.excerpt } : {}),
    }))
  }

  /** Diagnostic/test helper returning indexed counts. */
  getStats(): NotesIndexStats {
    this.assertOpen()
    const fileCount =
      (this.db.prepare('SELECT COUNT(*) AS count FROM note_files').get() as { count: number })
        ?.count ?? 0
    const linkCount =
      (this.db.prepare('SELECT COUNT(*) AS count FROM note_links').get() as { count: number })
        ?.count ?? 0
    const vaultCount =
      (
        this.db
          .prepare('SELECT COUNT(DISTINCT vault_id) AS count FROM note_files')
          .get() as { count: number }
      )?.count ?? 0
    return { fileCount, linkCount, vaultCount }
  }

  /** Close the underlying `DatabaseSync` handle cleanly and idempotently. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}

// ---------------------------------------------------------------------------
// Host-facing sync coordination for one plugin instance
// ---------------------------------------------------------------------------

/** Remote vaults are re-scanned at most this often by `syncAllVaults` (zero background polling). */
const REMOTE_VAULT_SYNC_TTL_MS = 5_000

/** Map an internal `NotesSearchHit` to the public `SearchNoteHit`, redacting every text field. */
export function redactSearchHit(
  hit: NotesSearchHit,
  redact: (text: string) => string,
): SearchNoteHit {
  return {
    vault: hit.vault,
    path: hit.path,
    title: compactOneLine(redact(hit.title)) ?? redact(hit.path),
    tags: hit.tags.map((tag) => redact(tag)),
    excerpt: redact(hit.excerpt),
    snippet: redact(hit.snippet),
    modifiedAt: hit.modifiedAt,
    score: hit.score,
    ...(hit.sourceConversationId !== undefined
      ? { sourceConversationId: hit.sourceConversationId }
      : {}),
  }
}

/**
 * Adapt a `ScopedNodeFs` rooted at a vault to the index's cross-node sync hooks: a bounded
 * `.md` tree scan (hidden / ignored dirs and oversized files skipped; a vanished vault yields no
 * candidates) and bounded `readText` per note.
 */
function makeSyncTargetFromFs(
  fs: ScopedNodeFs,
  vault: { id: string; path: string },
  signal?: AbortSignal,
): NotesIndexVaultSyncTarget {
  return {
    id: vault.id,
    root: vault.path,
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
          const relPath = normalizeNoteRelPath(entry.relPath)
          out.push({
            path: relPath,
            modifiedAt: Math.round(entry.mtimeMs),
            mtimeMs: Math.round(entry.mtimeMs),
            size: entry.size,
          })
        } catch {
          // Ignore invalid/hidden paths.
        }
      }
      return out
    },
    async readNote(relPath: string) {
      try {
        const read = await fs.readText(relPath, { maxBytes: NOTES_MAX_FILE_BYTES, signal })
        return {
          content: read.content,
          size: read.size,
          modifiedAt: Math.round(read.mtimeMs),
          sha256: read.sha256,
        }
      } catch {
        return null
      }
    },
  }
}

export type NotesIndexSyncHost = Pick<HelmxHostApi, 'scopedFs'>

export interface NotesIndexSyncDeps {
  /** Plugin data dir hosting the SQLite index (`<dataDir>/notes-index.sqlite`). */
  readonly dataDir: string
  readonly host: NotesIndexSyncHost
  /** Default + external vaults with `online` / `exists` probes (vault registry). */
  readonly listAllVaults: (signal?: AbortSignal) => Promise<NotesVaultInfo[]>
}

export interface NotesIndexSync {
  /** Re-arm after `stop()` (services may restart on the same plugin closure). */
  start(): void
  /** Lazily opened index; re-created after `stop()` if accessed again. */
  get(): NotesSearchIndex
  /**
   * Incrementally sync every online vault (remote vaults at most once per TTL unless `force`)
   * and return the vault list; rows of offline vaults are always preserved.
   */
  syncAllVaults(signal?: AbortSignal, opts?: { force?: boolean }): Promise<NotesVaultInfo[]>
  /** Scan and sync one vault right now (right after `add_vault`), bypassing the TTL. */
  syncVault(vault: { id: string; nodeId: string; path: string }, signal?: AbortSignal): Promise<void>
  /** Record `vaultId` as freshly synced so `syncAllVaults` skips it within the TTL. */
  markSynced(vaultId: string): void
  /** Drop the TTL of `vaultIds` so the next `syncAllVaults` rescans them (reconnect / removal). */
  invalidateSyncTtl(vaultIds: Iterable<string>): void
  /** Mark stopped (pending syncs become no-ops) and close the index. */
  stop(): void
}

export function createNotesIndexSync(deps: NotesIndexSyncDeps): NotesIndexSync {
  const { dataDir, host, listAllVaults } = deps

  let searchIndex: NotesSearchIndex | null = null
  let stopped = false
  const lastVaultSyncMs = new Map<string, number>()

  const get = (): NotesSearchIndex => {
    if (searchIndex === null) {
      searchIndex = new NotesSearchIndex(resolveNotesIndexDbPath(dataDir))
    }
    return searchIndex
  }

  const makeSyncTarget = (
    vault: { id: string; nodeId: string; path: string },
    signal?: AbortSignal,
  ): NotesIndexVaultSyncTarget =>
    makeSyncTargetFromFs(host.scopedFs({ nodeId: vault.nodeId, rootPath: vault.path }), vault, signal)

  const syncAllVaults = async (
    signal?: AbortSignal,
    opts: { force?: boolean } = {},
  ): Promise<NotesVaultInfo[]> => {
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
      if (!v.exists || v.path === '') {
        continue
      }
      if (v.nodeId !== 'local' && opts.force !== true) {
        const lastSync = lastVaultSyncMs.get(v.id)
        if (lastSync !== undefined && now - lastSync < REMOTE_VAULT_SYNC_TTL_MS) {
          preserveVaultIds.push(v.id)
          continue
        }
      }
      onlineTargets.push(makeSyncTarget(v, signal))
    }

    await get().syncAllVaults(onlineTargets, { preserveVaultIds })
    const syncedAt = Date.now()
    for (const t of onlineTargets) {
      lastVaultSyncMs.set(t.id, syncedAt)
    }
    return vaults
  }

  return {
    start() {
      stopped = false
    },
    get,
    syncAllVaults,
    async syncVault(vault, signal) {
      const target = makeSyncTarget(vault, signal)
      await get().syncVault(vault.id, vault.path, undefined, {
        listCandidates: target.listCandidates,
        readNote: target.readNote,
      })
      lastVaultSyncMs.set(vault.id, Date.now())
    },
    markSynced(vaultId) {
      lastVaultSyncMs.set(vaultId, Date.now())
    },
    invalidateSyncTtl(vaultIds) {
      for (const vid of vaultIds) {
        lastVaultSyncMs.delete(vid)
      }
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
