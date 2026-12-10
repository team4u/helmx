/**
 * FTS5 trigram search query builder, safe plain-text snippet windowing, and UTF-16 highlight computation.
 *
 * Design notes (empirically verified on Node 24 / SQLite 3.50.4):
 * - SQLite FTS5 `trigram` indexes 3-code-point sliding windows: terms with >= 3 Unicode code points use
 *   the inverted trigram index via `MATCH` (AND across whitespace-separated phrases) with `bm25()` ranking.
 * - Terms with < 3 Unicode code points (e.g. two-character CJK words like "登录"/"配置" or short ASCII
 *   tokens like "AI"/"x") produce zero trigrams: trigram `MATCH` returns 0 rows alone and silently ignores
 *   < 3 phrases inside multi-word AND queries. Therefore < 3 terms are never placed in `MATCH`; instead
 *   they are enforced via `instr(lower(title), ?) > 0 OR instr(lower(body), ?) > 0` (matching SQLite's
 *   ASCII-only `lower()`, with zero LIKE `%`/`_` wildcard pitfalls and avoiding `MULTI-INDEX OR` overhead).
 * - Per-conversation caps run inside a nested CTE + `ROW_NUMBER()` over `rowid` before joining back to
 *   fetch `title`/`body` for only the final `<= limit` hits, preventing a single verbose conversation from
 *   crowding out all other conversations.
 * - Snippets and highlight ranges are computed uniformly on plain redacted text (zero HTML tags or control
 *   sentinels), guaranteeing sorted, non-overlapping UTF-16 `[start, end)` spans in `0 <= start < end <= snippet.length`.
 */

import {
  HelmxError,
  splitSearchTerms,
  type ConversationOwnership,
  type ConversationSearchOptions,
  type SearchHighlightRange,
} from '@helmx/protocol'

export const DEFAULT_SEARCH_LIMIT = 20
const MAX_SEARCH_LIMIT = 100
const MAX_SEARCH_OFFSET = 10_000
const DEFAULT_MAX_PER_CONVERSATION = 2
const MAX_SEARCH_PER_CONVERSATION = 20
export const MAX_SEARCH_TERMS = 32
export const MAX_SEARCH_QUERY_CHARS = 1000
const SNIPPET_MAX_CHARS = 140
const SNIPPET_LEAD_CHARS = 36
const WORD_SNAP_MAX = 16
const MAX_ANCHOR_HITS_PER_TERM = 16

export interface SearchOptions extends ConversationSearchOptions {
  /** Maximum total hits returned (positive integer `1..100`; defaults to 20). */
  limit?: number
  /** Number of ranked hits to skip for pagination (non-negative integer `0..10000`; defaults to 0). */
  offset?: number
  /** Maximum hits returned from any single conversation (positive integer `1..20`; defaults to 2). */
  maxPerConversation?: number
  /** Restrict hits to a single conversation ID (positive safe integer). */
  conversationId?: number
  /** Restrict hits to conversations bound to this Profile ID. */
  profileId?: string
  /** Restrict hits by conversation ownership (`'human' | 'helmx'`). */
  ownedBy?: ConversationOwnership
  /** When true, restrict hits to top-level conversations (`parent_conversation_id IS NULL`). */
  topLevelOnly?: boolean
  /** Restrict hits to conversations carrying this exact tag. */
  tag?: string
  /** Restrict hits to conversations updated at or after this epoch ms timestamp. */
  updatedAfter?: number
  /** Restrict hits to conversations updated at or before this epoch ms timestamp. */
  updatedBefore?: number
}

/** Strict boundary validation for conversation search options (shared across HTTP, host API, and store). */
export function validateSearchOptions(options?: SearchOptions): SearchOptions | undefined {
  if (options === undefined) return undefined
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new HelmxError('validation_error', 'search options must be an object', 400)
  }
  if (
    options.conversationId !== undefined &&
    (typeof options.conversationId !== 'number' ||
      !Number.isSafeInteger(options.conversationId) ||
      options.conversationId < 1)
  ) {
    throw new HelmxError(
      'validation_error',
      'conversationId must be a positive safe integer',
      400,
      { conversationId: options.conversationId },
    )
  }
  if (options.profileId !== undefined && (typeof options.profileId !== 'string' || options.profileId.trim() === '')) {
    throw new HelmxError('validation_error', 'profileId must be a non-empty string', 400, {
      profileId: options.profileId,
    })
  }
  if (options.ownedBy !== undefined && options.ownedBy !== 'human' && options.ownedBy !== 'helmx') {
    throw new HelmxError('validation_error', "ownedBy must be 'human' or 'helmx'", 400, {
      ownedBy: options.ownedBy,
    })
  }
  if (options.topLevelOnly !== undefined && typeof options.topLevelOnly !== 'boolean') {
    throw new HelmxError('validation_error', 'topLevelOnly must be a boolean', 400, {
      topLevelOnly: options.topLevelOnly,
    })
  }
  if (options.tag !== undefined && (typeof options.tag !== 'string' || options.tag.length === 0)) {
    throw new HelmxError('validation_error', 'tag must be a non-empty string', 400, {
      tag: options.tag,
    })
  }
  if (
    options.updatedAfter !== undefined &&
    (typeof options.updatedAfter !== 'number' ||
      !Number.isSafeInteger(options.updatedAfter) ||
      options.updatedAfter < 0)
  ) {
    throw new HelmxError('validation_error', 'updatedAfter must be a non-negative safe integer', 400, {
      updatedAfter: options.updatedAfter,
    })
  }
  if (
    options.updatedBefore !== undefined &&
    (typeof options.updatedBefore !== 'number' ||
      !Number.isSafeInteger(options.updatedBefore) ||
      options.updatedBefore < 0)
  ) {
    throw new HelmxError('validation_error', 'updatedBefore must be a non-negative safe integer', 400, {
      updatedBefore: options.updatedBefore,
    })
  }
  if (
    options.updatedAfter !== undefined &&
    options.updatedBefore !== undefined &&
    options.updatedAfter > options.updatedBefore
  ) {
    throw new HelmxError('validation_error', 'updatedAfter must be less than or equal to updatedBefore', 400, {
      updatedAfter: options.updatedAfter,
      updatedBefore: options.updatedBefore,
    })
  }
  if (
    options.limit !== undefined &&
    (typeof options.limit !== 'number' ||
      !Number.isSafeInteger(options.limit) ||
      options.limit < 1 ||
      options.limit > MAX_SEARCH_LIMIT)
  ) {
    throw new HelmxError(
      'validation_error',
      `limit must be an integer between 1 and ${MAX_SEARCH_LIMIT}`,
      400,
      { limit: options.limit, min: 1, max: MAX_SEARCH_LIMIT },
    )
  }
  if (
    options.offset !== undefined &&
    (typeof options.offset !== 'number' ||
      !Number.isSafeInteger(options.offset) ||
      options.offset < 0 ||
      options.offset > MAX_SEARCH_OFFSET)
  ) {
    throw new HelmxError(
      'validation_error',
      `offset must be an integer between 0 and ${MAX_SEARCH_OFFSET}`,
      400,
      { offset: options.offset, min: 0, max: MAX_SEARCH_OFFSET },
    )
  }
  if (
    options.maxPerConversation !== undefined &&
    (typeof options.maxPerConversation !== 'number' ||
      !Number.isSafeInteger(options.maxPerConversation) ||
      options.maxPerConversation < 1 ||
      options.maxPerConversation > MAX_SEARCH_PER_CONVERSATION)
  ) {
    throw new HelmxError(
      'validation_error',
      `maxPerConversation must be an integer between 1 and ${MAX_SEARCH_PER_CONVERSATION}`,
      400,
      { maxPerConversation: options.maxPerConversation, min: 1, max: MAX_SEARCH_PER_CONVERSATION },
    )
  }
  return options
}

export interface ParsedSearchQuery {
  /** All deduplicated search terms (in original user order, capped at `MAX_SEARCH_TERMS`). */
  terms: string[]
  /** Terms with >= 3 Unicode code points (indexed by FTS5 `trigram`). */
  trigramTerms: string[]
  /** Terms with 1..2 Unicode code points (filtered via `instr(lower(...))`). */
  shortTerms: string[]
}

export interface FtsSqlQuery {
  sql: string
  params: Array<string | number>
  /** Normalized final hit limit to enforce after collapsing duplicate title-only rows. */
  limit: number
  /** Normalized non-negative hit offset to skip after collapsing duplicate title-only rows. */
  offset: number
}

/** Match SQLite built-in `lower()` behavior (ASCII A-Z only; leaves non-ASCII unchanged). */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (ch) => ch.toLowerCase())
}

/**
 * Parse a user search query into deduplicated AND terms split by trigram eligibility (>= 3 Unicode code points).
 * Strips NUL bytes (`\0`) which terminate C strings inside SQLite's FTS5 query parser.
 * Rejects queries exceeding `MAX_SEARCH_QUERY_CHARS` or `MAX_SEARCH_TERMS` explicitly with `400 validation_error`
 * instead of silently dropping trailing terms (honest multi-term AND semantics).
 */
export function parseSearchTerms(query: string): ParsedSearchQuery {
  const cleaned = query.replace(/\0/g, ' ').trim()
  if (cleaned.length === 0) return { terms: [], trigramTerms: [], shortTerms: [] }
  if (cleaned.length > MAX_SEARCH_QUERY_CHARS) {
    throw new HelmxError(
      'validation_error',
      `search query exceeds maximum length of ${MAX_SEARCH_QUERY_CHARS} characters`,
      400,
      { maxLength: MAX_SEARCH_QUERY_CHARS, length: cleaned.length },
    )
  }
  const seen = new Set<string>()
  const terms: string[] = []
  const trigramTerms: string[] = []
  const shortTerms: string[] = []
  for (const raw of splitSearchTerms(cleaned)) {
    if (raw.length === 0) continue
    const key = raw.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    if (terms.length >= MAX_SEARCH_TERMS) {
      throw new HelmxError(
        'validation_error',
        `search query exceeds maximum of ${MAX_SEARCH_TERMS} distinct terms`,
        400,
        { maxTerms: MAX_SEARCH_TERMS },
      )
    }
    terms.push(raw)
    if (Array.from(raw).length >= 3) {
      trigramTerms.push(raw)
    } else {
      shortTerms.push(raw)
    }
  }
  return { terms, trigramTerms, shortTerms }
}

/** Quote a literal phrase for FTS5 `MATCH` (escaping `"` as `""` prevents syntax injection). */
function quoteFtsPhrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`
}

/** Build an FTS5 implicit-AND `MATCH` expression from trigram-eligible terms (>= 3 code points). */
function buildFtsMatchExpr(trigramTerms: readonly string[]): string {
  return trigramTerms.map(quoteFtsPhrase).join(' ')
}

/**
 * Build the parameterized SQLite query for ranked, per-conversation-capped FTS5 search.
 * Returns `undefined` when the parsed query contains zero terms.
 */
export function buildFtsSearchSql(
  parsed: ParsedSearchQuery,
  options?: SearchOptions,
): FtsSqlQuery | undefined {
  const validated = validateSearchOptions(options)
  if (parsed.terms.length === 0) return undefined
  const limit = validated?.limit ?? DEFAULT_SEARCH_LIMIT
  const offset = validated?.offset ?? 0
  const maxPerConv =
    validated?.maxPerConversation ??
    (validated?.conversationId !== undefined
      ? Math.min(limit, MAX_SEARCH_PER_CONVERSATION)
      : DEFAULT_MAX_PER_CONVERSATION)
  // Fetch enough rows for `offset + limit + 1` (to compute `hasMore`) plus extra margin so
  // collapsing duplicate title-only hits per conversation never under-fills the page.
  const targetCount = offset + limit + 1
  const fetchLimit = targetCount + Math.min(targetCount, 200)

  // Only join `helmx_conversations` when metadata filters are requested; standalone FTS queries without
  // metadata filters stay unjoined so derived-index rows without conversation mirror rows remain searchable.
  const needsConvJoin =
    validated?.profileId !== undefined ||
    validated?.ownedBy !== undefined ||
    validated?.topLevelOnly === true ||
    validated?.tag !== undefined ||
    validated?.updatedAfter !== undefined ||
    validated?.updatedBefore !== undefined
  const joinClause = needsConvJoin
    ? 'JOIN helmx_conversations c ON c.id = helmx_conversation_fts.conversation_id'
    : ''
  const convClauses: string[] = []
  const convParams: Array<string | number> = []
  if (validated?.conversationId !== undefined) {
    convClauses.push('AND helmx_conversation_fts.conversation_id = ?')
    convParams.push(validated.conversationId)
  }
  if (validated?.profileId !== undefined) {
    convClauses.push('AND c.profile_id = ?')
    convParams.push(validated.profileId)
  }
  if (validated?.ownedBy !== undefined) {
    convClauses.push("AND COALESCE(c.owned_by, 'human') = ?")
    convParams.push(validated.ownedBy)
  }
  if (validated?.topLevelOnly === true) {
    convClauses.push('AND c.parent_conversation_id IS NULL')
  }
  if (validated?.tag !== undefined) {
    convClauses.push('AND EXISTS (SELECT 1 FROM json_each(c.tags) je WHERE je.value = ?)')
    convParams.push(validated.tag)
  }
  if (validated?.updatedAfter !== undefined) {
    convClauses.push('AND c.updated_at >= ?')
    convParams.push(validated.updatedAfter)
  }
  if (validated?.updatedBefore !== undefined) {
    convClauses.push('AND c.updated_at <= ?')
    convParams.push(validated.updatedBefore)
  }

  if (parsed.trigramTerms.length > 0) {
    // Prioritize entries whose `body` actually contains at least one query term ahead of short title-only
    // entries inside the same conversation (BM25 length normalization can otherwise rank a short "ok"
    // message above a longer message in the same conversation that genuinely discusses the query).
    const bodyMatchExpr = parsed.terms.map(() => 'instr(lower(helmx_conversation_fts.body), ?) > 0').join(' OR ')
    const params: Array<string | number> = [
      ...parsed.terms.map(asciiLower),
      buildFtsMatchExpr(parsed.trigramTerms),
    ]
    const extraClauses: string[] = []
    for (const term of parsed.shortTerms) {
      const needle = asciiLower(term)
      extraClauses.push(
        'AND (instr(lower(helmx_conversation_fts.title), ?) > 0 OR instr(lower(helmx_conversation_fts.body), ?) > 0)',
      )
      params.push(needle, needle)
    }
    extraClauses.push(...convClauses)
    params.push(...convParams)
    params.push(maxPerConv, fetchLimit)
    const sql = `
      WITH matched AS (
        SELECT
          helmx_conversation_fts.rowid AS rid,
          helmx_conversation_fts.conversation_id AS conversation_id,
          (CASE WHEN (${bodyMatchExpr}) THEN 1 ELSE 0 END) AS has_body_match,
          bm25(helmx_conversation_fts, 0.0, 0.0, 2.0, 1.0) AS score
        FROM helmx_conversation_fts
        ${joinClause}
        WHERE helmx_conversation_fts MATCH ?
        ${extraClauses.join('\n        ')}
      ),
      ranked AS (
        SELECT
          rid,
          score,
          ROW_NUMBER() OVER (PARTITION BY conversation_id ORDER BY has_body_match DESC, score ASC, rid DESC) AS rn
        FROM matched
      ),
      top_hits AS (
        SELECT rid, score
        FROM ranked
        WHERE rn <= ?
        ORDER BY score ASC, rid DESC
        LIMIT ?
      )
      SELECT f.conversation_id, f.entry_id, f.title, f.body
      FROM top_hits t
      JOIN helmx_conversation_fts f ON f.rowid = t.rid
      ORDER BY t.score ASC, t.rid DESC
    `
    return { sql, params, limit, offset }
  }

  // All query terms have < 3 code points: trigram MATCH cannot match them, so scan honestly with
  // `instr(lower(...))` AND predicates, ranking title hits above body-only hits and newer entries first,
  // while still preferring body-matching entries over title-only entries within the same conversation.
  const needles = parsed.shortTerms.map(asciiLower)
  const titleScoreExpr = needles
    .map(() => '(CASE WHEN instr(lower(helmx_conversation_fts.title), ?) > 0 THEN 1 ELSE 0 END)')
    .join(' + ')
  const bodyScoreExpr = needles
    .map(() => '(CASE WHEN instr(lower(helmx_conversation_fts.body), ?) > 0 THEN 1 ELSE 0 END)')
    .join(' + ')
  const whereClauses = needles
    .map(() => '(instr(lower(helmx_conversation_fts.title), ?) > 0 OR instr(lower(helmx_conversation_fts.body), ?) > 0)')
    .join(' AND ')
  const params: Array<string | number> = []
  for (const needle of needles) params.push(needle)
  for (const needle of needles) params.push(needle)
  for (const needle of needles) params.push(needle, needle)
  params.push(...convParams)
  params.push(maxPerConv, fetchLimit)
  const sql = `
    WITH matched AS (
      SELECT
        helmx_conversation_fts.rowid AS rid,
        helmx_conversation_fts.conversation_id AS conversation_id,
        (${titleScoreExpr}) AS title_hits,
        (${bodyScoreExpr}) AS body_hits
      FROM helmx_conversation_fts
      ${joinClause}
      WHERE ${whereClauses}
      ${convClauses.join('\n      ')}
    ),
    ranked AS (
      SELECT
        rid,
        title_hits,
        body_hits,
        ROW_NUMBER() OVER (
          PARTITION BY conversation_id
          ORDER BY (CASE WHEN body_hits > 0 THEN 1 ELSE 0 END) DESC, title_hits DESC, body_hits DESC, rid DESC
        ) AS rn
      FROM matched
    ),
    top_hits AS (
      SELECT rid, title_hits, body_hits
      FROM ranked
      WHERE rn <= ?
      ORDER BY title_hits DESC, body_hits DESC, rid DESC
      LIMIT ?
    )
    SELECT f.conversation_id, f.entry_id, f.title, f.body
    FROM top_hits t
    JOIN helmx_conversation_fts f ON f.rowid = t.rid
    ORDER BY t.title_hits DESC, t.body_hits DESC, t.rid DESC
  `
  return { sql, params, limit, offset }
}

/**
 * Compute sorted, non-overlapping UTF-16 `[start, end)` highlight spans for all `terms` in `text`.
 * Runs case-insensitive RegExp directly against `text` so UTF-16 offsets never drift on Unicode case folding.
 */
function findHighlightRanges(text: string, terms: readonly string[]): SearchHighlightRange[] {
  if (text.length === 0 || terms.length === 0) return []
  const raw: SearchHighlightRange[] = []
  for (const term of terms) {
    if (term.length === 0) continue
    const re = new RegExp(escapeRegExp(term), 'gi')
    let match: RegExpExecArray | null
    while ((match = re.exec(text)) !== null) {
      if (match[0].length === 0) {
        re.lastIndex += 1
        continue
      }
      raw.push({ start: match.index, end: match.index + match[0].length })
    }
  }
  if (raw.length === 0) return []
  raw.sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: SearchHighlightRange[] = [raw[0]!]
  for (let i = 1; i < raw.length; i += 1) {
    const next = raw[i]!
    const prev = merged[merged.length - 1]!
    if (next.start <= prev.end) {
      if (next.end > prev.end) prev.end = next.end
    } else {
      merged.push({ start: next.start, end: next.end })
    }
  }
  return merged
}

/**
 * Extract a compact plain-text snippet window from `rawBody` around the densest matched term cluster,
 * returning both the final plain-text `snippet` and exact UTF-16 `highlights` into that `snippet`.
 * Synthetic leading/trailing `'...'` ellipses are never included in highlight ranges.
 */
export function buildSearchSnippet(
  rawBody: string,
  terms: readonly string[],
): { snippet: string; highlights: SearchHighlightRange[] } {
  const body = rawBody.replace(/\s+/g, ' ').trim()
  if (body.length === 0) return { snippet: '', highlights: [] }

  if (body.length <= SNIPPET_MAX_CHARS) {
    return { snippet: body, highlights: findHighlightRanges(body, terms) }
  }

  const anchor = pickBestSnippetAnchor(body, terms)
  let winStart: number
  let winEnd: number
  if (anchor === undefined) {
    winStart = 0
    winEnd = SNIPPET_MAX_CHARS
  } else {
    // Always cover the entire matched anchor (bounded by MAX_SEARCH_QUERY_CHARS) plus leading context
    // so a long single-token body match is never clipped into empty highlights and misclassified as title-only.
    winStart = Math.max(0, anchor.start - SNIPPET_LEAD_CHARS)
    const windowWidth = Math.max(SNIPPET_MAX_CHARS, anchor.end - winStart)
    winEnd = Math.min(body.length, winStart + windowWidth)
    if (winEnd === body.length) {
      winStart = Math.max(0, winEnd - windowWidth)
    }
  }

  // Avoid cutting ASCII words mid-identifier when nearby whitespace exists (CJK slices cleanly at char bounds).
  const minEnd = anchor !== undefined ? Math.min(body.length, Math.max(anchor.end, winStart + 1)) : winStart + 1
  const maxStart = anchor !== undefined ? anchor.start : winStart
  winStart = snapWindowStart(body, winStart, maxStart)
  winEnd = snapWindowEnd(body, winEnd, minEnd)

  // Never slice inside a UTF-16 surrogate pair.
  winStart = avoidSurrogateSplitStart(body, winStart)
  winEnd = avoidSurrogateSplitEnd(body, winStart, winEnd)

  // Trim whitespace at clipped window edges while preserving exact slice offsets.
  while (winStart < winEnd && body[winStart] === ' ') winStart += 1
  while (winEnd > winStart && body[winEnd - 1] === ' ') winEnd -= 1

  const windowText = body.slice(winStart, winEnd)
  const prefix = winStart > 0 ? '...' : ''
  const suffix = winEnd < body.length ? '...' : ''
  const snippet = `${prefix}${windowText}${suffix}`

  // Compute highlights strictly inside `windowText` and shift by `prefix.length` so synthetic ellipses never match.
  const windowRanges = findHighlightRanges(windowText, terms)
  const highlights =
    prefix.length === 0
      ? windowRanges
      : windowRanges.map((r) => ({ start: r.start + prefix.length, end: r.end + prefix.length }))

  return { snippet, highlights }
}

interface AnchorHit {
  start: number
  end: number
  termIndex: number
}

function pickBestSnippetAnchor(body: string, terms: readonly string[]): AnchorHit | undefined {
  const hits: AnchorHit[] = []
  for (let termIndex = 0; termIndex < terms.length; termIndex += 1) {
    const term = terms[termIndex]!
    if (term.length === 0) continue
    const re = new RegExp(escapeRegExp(term), 'gi')
    let count = 0
    let match: RegExpExecArray | null
    while (count < MAX_ANCHOR_HITS_PER_TERM && (match = re.exec(body)) !== null) {
      if (match[0].length === 0) {
        re.lastIndex += 1
        continue
      }
      hits.push({ start: match.index, end: match.index + match[0].length, termIndex })
      count += 1
    }
  }
  if (hits.length === 0) return undefined
  hits.sort((a, b) => a.start - b.start || a.end - b.end)
  if (terms.length <= 1) return hits[0]

  let best = hits[0]!
  let bestDistinct = 0
  for (let i = 0; i < hits.length; i += 1) {
    const candidate = hits[i]!
    const wStart = Math.max(0, candidate.start - SNIPPET_LEAD_CHARS)
    const wEnd = wStart + SNIPPET_MAX_CHARS
    const covered = new Set<number>()
    for (let j = 0; j < hits.length; j += 1) {
      const h = hits[j]!
      if (h.start >= wEnd) break
      if (h.start >= wStart && h.end <= wEnd) covered.add(h.termIndex)
    }
    if (covered.size > bestDistinct) {
      bestDistinct = covered.size
      best = candidate
      if (bestDistinct === terms.length) break
    }
  }
  return best
}

function isAsciiWordChar(ch: string | undefined): boolean {
  if (ch === undefined) return false
  const c = ch.charCodeAt(0)
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95
}

function snapWindowStart(body: string, start: number, maxStart: number): number {
  if (start <= 0 || !isAsciiWordChar(body[start - 1]) || !isAsciiWordChar(body[start])) return start
  const limit = Math.min(maxStart, start + WORD_SNAP_MAX)
  for (let i = start; i < limit; i += 1) {
    if (body[i] === ' ' && i + 1 <= maxStart) return i + 1
  }
  return start
}

function snapWindowEnd(body: string, end: number, minEnd: number): number {
  if (end >= body.length || !isAsciiWordChar(body[end - 1]) || !isAsciiWordChar(body[end])) return end
  const floor = Math.max(minEnd, end - WORD_SNAP_MAX)
  for (let i = end; i > floor; i -= 1) {
    if (body[i - 1] === ' ' && i - 1 >= minEnd) return i - 1
  }
  return end
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function avoidSurrogateSplitStart(text: string, start: number): number {
  if (start > 0 && start < text.length && isLowSurrogate(text.charCodeAt(start))) {
    return start + 1
  }
  return start
}

function avoidSurrogateSplitEnd(text: string, start: number, end: number): number {
  if (end > start && end < text.length && isLowSurrogate(text.charCodeAt(end))) {
    return end - 1
  }
  return end
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
