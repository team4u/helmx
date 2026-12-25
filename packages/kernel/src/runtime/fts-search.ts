import { HelmxError, MAX_SEARCH_CONVERSATION_IDS, splitSearchTerms, type ConversationSearchOptions, type SearchHighlightRange } from '@helmx/protocol'

export const DEFAULT_SEARCH_LIMIT = 20
export const MAX_SEARCH_TERMS = 32
export const MAX_SEARCH_QUERY_CHARS = 1000
const MAX_SEARCH_LIMIT = 100
const MAX_SEARCH_OFFSET = 10_000
const DEFAULT_MAX_PER_CONVERSATION = 2
const MAX_SEARCH_PER_CONVERSATION = 20
const SNIPPET_MAX_CHARS = 140
const SNIPPET_LEAD_CHARS = 36
const WORD_SNAP_MAX = 16
const MAX_ANCHOR_HITS_PER_TERM = 16

export type SearchOptions = ConversationSearchOptions

export interface ParsedSearchQuery { terms: string[]; trigramTerms: string[]; shortTerms: string[] }
export interface FtsSqlQuery { sql: string; params: Array<string | number>; limit: number }

const isIntInRange = (v: unknown, min: number, max?: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min && (max === undefined || v <= max)

export function validateSearchOptions(options?: SearchOptions): SearchOptions | undefined {
  if (options === undefined) return undefined
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new HelmxError('validation_error', 'search options must be an object', 400)
  }
  const fail = (msg: string, details: Record<string, unknown>): never => { throw new HelmxError('validation_error', msg, 400, details) }
  if (options.conversationId !== undefined && !isIntInRange(options.conversationId, 1)) fail('conversationId must be a positive safe integer', { conversationId: options.conversationId })
  const ids = options.conversationIds
  if (ids !== undefined) {
    if (options.conversationId !== undefined) fail('conversationId and conversationIds are mutually exclusive', {})
    if (!Array.isArray(ids) || ids.length > MAX_SEARCH_CONVERSATION_IDS) {
      fail(`conversationIds must be an array of at most ${MAX_SEARCH_CONVERSATION_IDS} IDs`, { maxItems: MAX_SEARCH_CONVERSATION_IDS })
    }
    for (const id of ids) {
      if (!isIntInRange(id, 1)) fail('conversationIds must contain only positive safe integers', { conversationId: id })
    }
  }
  if (options.profileId !== undefined && (typeof options.profileId !== 'string' || options.profileId.trim() === '')) fail('profileId must be a non-empty string', { profileId: options.profileId })
  if (options.ownedBy !== undefined && options.ownedBy !== 'human' && options.ownedBy !== 'helmx') fail("ownedBy must be 'human' or 'helmx'", { ownedBy: options.ownedBy })
  if (options.topLevelOnly !== undefined && typeof options.topLevelOnly !== 'boolean') fail('topLevelOnly must be a boolean', { topLevelOnly: options.topLevelOnly })
  if (options.tag !== undefined && (typeof options.tag !== 'string' || options.tag.length === 0)) fail('tag must be a non-empty string', { tag: options.tag })
  if (options.updatedAfter !== undefined && !isIntInRange(options.updatedAfter, 0)) fail('updatedAfter must be a non-negative safe integer', { updatedAfter: options.updatedAfter })
  if (options.updatedBefore !== undefined && !isIntInRange(options.updatedBefore, 0)) fail('updatedBefore must be a non-negative safe integer', { updatedBefore: options.updatedBefore })
  if (options.updatedAfter !== undefined && options.updatedBefore !== undefined && options.updatedAfter > options.updatedBefore) {
    fail('updatedAfter must be less than or equal to updatedBefore', { updatedAfter: options.updatedAfter, updatedBefore: options.updatedBefore })
  }
  if (options.limit !== undefined && !isIntInRange(options.limit, 1, MAX_SEARCH_LIMIT)) {
    fail(`limit must be an integer between 1 and ${MAX_SEARCH_LIMIT}`, { limit: options.limit, min: 1, max: MAX_SEARCH_LIMIT })
  }
  if (options.offset !== undefined && !isIntInRange(options.offset, 0, MAX_SEARCH_OFFSET)) {
    fail(`offset must be an integer between 0 and ${MAX_SEARCH_OFFSET}`, { offset: options.offset, min: 0, max: MAX_SEARCH_OFFSET })
  }
  if (options.maxPerConversation !== undefined && !isIntInRange(options.maxPerConversation, 1, MAX_SEARCH_PER_CONVERSATION)) {
    fail(`maxPerConversation must be an integer between 1 and ${MAX_SEARCH_PER_CONVERSATION}`, { maxPerConversation: options.maxPerConversation, min: 1, max: MAX_SEARCH_PER_CONVERSATION })
  }
  return ids === undefined ? options : { ...options, conversationIds: [...new Set(ids)] }
}

const asciiLower = (t: string): string => t.replace(/[A-Z]/g, (ch) => ch.toLowerCase())
const escapeRegExp = (t: string): string => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function parseSearchTerms(query: string): ParsedSearchQuery {
  const cleaned = query.replace(/\0/g, ' ').trim()
  if (cleaned.length === 0) return { terms: [], trigramTerms: [], shortTerms: [] }
  if (cleaned.length > MAX_SEARCH_QUERY_CHARS) {
    throw new HelmxError('validation_error', `search query exceeds maximum length of ${MAX_SEARCH_QUERY_CHARS} characters`, 400, { maxLength: MAX_SEARCH_QUERY_CHARS, length: cleaned.length })
  }
  const seen = new Set<string>(), terms: string[] = [], trigramTerms: string[] = [], shortTerms: string[] = []
  for (const raw of splitSearchTerms(cleaned)) {
    if (!raw) continue
    const key = raw.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    if (terms.length >= MAX_SEARCH_TERMS) {
      throw new HelmxError('validation_error', `search query exceeds maximum of ${MAX_SEARCH_TERMS} distinct terms`, 400, { maxTerms: MAX_SEARCH_TERMS })
    }
    terms.push(raw)
    if (Array.from(raw).length >= 3) trigramTerms.push(raw)
    else shortTerms.push(raw)
  }
  return { terms, trigramTerms, shortTerms }
}

export function buildFtsSearchSql(parsed: ParsedSearchQuery, options?: SearchOptions): FtsSqlQuery | undefined {
  const v = validateSearchOptions(options)
  if (parsed.terms.length === 0 || v?.conversationIds?.length === 0) return undefined
  const limit = v?.limit ?? DEFAULT_SEARCH_LIMIT
  const offset = v?.offset ?? 0
  const maxPerConv = v?.maxPerConversation ?? (v?.conversationId === undefined ? DEFAULT_MAX_PER_CONVERSATION : undefined)
  const needsJoin = v?.profileId !== undefined || v?.ownedBy !== undefined || v?.topLevelOnly === true || v?.tag !== undefined || v?.updatedAfter !== undefined || v?.updatedBefore !== undefined
  const joinClause = needsJoin ? 'JOIN helmx_conversations c ON c.id = helmx_conversation_fts.conversation_id' : ''
  const convClauses = ['AND NOT EXISTS (SELECT 1 FROM helmx_tombstones d WHERE d.id = helmx_conversation_fts.conversation_id)']
  const convParams: Array<string | number> = []
  const addFilter = (clause: string, param?: string | number) => { convClauses.push(clause); if (param !== undefined) convParams.push(param) }
  if (v?.conversationId !== undefined) addFilter('AND helmx_conversation_fts.conversation_id = ?', v.conversationId)
  if (v?.conversationIds !== undefined) addFilter('AND helmx_conversation_fts.conversation_id IN (SELECT value FROM json_each(?))', JSON.stringify(v.conversationIds))
  if (v?.profileId !== undefined) addFilter('AND c.profile_id = ?', v.profileId)
  if (v?.ownedBy !== undefined) addFilter("AND COALESCE(c.owned_by, 'human') = ?", v.ownedBy)
  if (v?.topLevelOnly === true) addFilter('AND c.parent_conversation_id IS NULL')
  if (v?.tag !== undefined) addFilter('AND EXISTS (SELECT 1 FROM json_each(c.tags) je WHERE je.value = ?)', v.tag)
  if (v?.updatedAfter !== undefined) addFilter('AND c.updated_at >= ?', v.updatedAfter)
  if (v?.updatedBefore !== undefined) addFilter('AND c.updated_at <= ?', v.updatedBefore)

  const needles = parsed.shortTerms.map(asciiLower)
  const shortWhere = needles.map(() => '(instr(lower(helmx_conversation_fts.title), ?) > 0 OR instr(lower(helmx_conversation_fts.body), ?) > 0)')
  const shortParams = needles.flatMap((needle) => [needle, needle])
  const bodyIn = 'instr(lower(helmx_conversation_fts.body), ?) > 0'
  const titleIn = 'instr(lower(helmx_conversation_fts.title), ?) > 0'
  const bodyTerms = needles.map(() => bodyIn)
  let select: string
  let order: string
  let matchWhere: string[]
  let params: Array<string | number>
  if (parsed.trigramTerms.length > 0) {
    const quoted = parsed.trigramTerms.map((term) => `"${term.replace(/"/g, '""')}"`)
    // Keep title-only classification in SQLite so duplicate title rows never consume the page budget.
    const bodyMatch = ['helmx_conversation_fts.rowid IN (SELECT rowid FROM helmx_conversation_fts WHERE body MATCH ?)', ...bodyTerms].join(' OR ')
    select = `CASE WHEN ${bodyMatch} THEN 1 ELSE 0 END AS body_hits,
          bm25(helmx_conversation_fts, 0.0, 0.0, 2.0, 1.0) AS score`
    order = 'score ASC, rid DESC'
    matchWhere = ['helmx_conversation_fts MATCH ?', ...shortWhere]
    params = [quoted.join(' OR '), ...needles, quoted.join(' '), ...shortParams]
  } else {
    const titleScore = needles.map(() => `(CASE WHEN ${titleIn} THEN 1 ELSE 0 END)`).join(' + ')
    const bodyScore = bodyTerms.map((term) => `(CASE WHEN ${term} THEN 1 ELSE 0 END)`).join(' + ')
    select = `(${titleScore}) AS title_hits, (${bodyScore}) AS body_hits`
    order = 'title_hits DESC, body_hits DESC, rid DESC'
    matchWhere = shortWhere
    params = [...needles, ...needles, ...shortParams]
  }
  const bodyLimit = maxPerConv === undefined ? 'body_hits > 0' : '(body_hits > 0 AND rn <= ?)'
  return {
    sql: `
    WITH matched AS (
      SELECT helmx_conversation_fts.rowid AS rid, helmx_conversation_fts.conversation_id AS conversation_id, ${select}
      FROM helmx_conversation_fts ${joinClause}
      WHERE ${matchWhere.join(' AND ')}
      ${convClauses.join('\n      ')}
    ),
    ranked AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY conversation_id ORDER BY (body_hits > 0) DESC, ${order}) AS rn
      FROM matched
    ),
    top_hits AS (
      SELECT * FROM ranked WHERE ${bodyLimit} OR rn = 1
      ORDER BY ${order} LIMIT ? OFFSET ?
    )
    SELECT f.conversation_id, f.entry_id, f.title, f.body, t.body_hits
    FROM top_hits t JOIN helmx_conversation_fts f ON f.rowid = t.rid
    ORDER BY ${order}`,
    params: [...params, ...convParams, ...(maxPerConv === undefined ? [] : [maxPerConv]), limit + 1, offset],
    limit,
  }
}

function findHighlightRanges(text: string, terms: readonly string[]): SearchHighlightRange[] {
  if (!text || terms.length === 0) return []
  const raw: SearchHighlightRange[] = []
  for (const term of terms) {
    if (!term) continue
    const re = new RegExp(escapeRegExp(term), 'gi')
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      if (m[0].length === 0) { re.lastIndex += 1; continue }
      raw.push({ start: m.index, end: m.index + m[0].length })
    }
  }
  if (raw.length === 0) return []
  raw.sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: SearchHighlightRange[] = [raw[0]!]
  for (let i = 1; i < raw.length; i += 1) {
    const next = raw[i]!, prev = merged[merged.length - 1]!
    if (next.start <= prev.end) { if (next.end > prev.end) prev.end = next.end }
    else merged.push({ start: next.start, end: next.end })
  }
  return merged
}

const isWord = (ch: string | undefined): boolean => ch !== undefined && /\w/.test(ch)
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff

function pickBestSnippetAnchor(body: string, terms: readonly string[]) {
  const hits: Array<{ start: number; end: number; termIndex: number }> = []
  for (let termIndex = 0; termIndex < terms.length; termIndex += 1) {
    const term = terms[termIndex]!
    if (!term) continue
    const re = new RegExp(escapeRegExp(term), 'gi')
    for (let count = 0, m = re.exec(body); count < MAX_ANCHOR_HITS_PER_TERM && m !== null; m = re.exec(body)) {
      if (m[0].length === 0) { re.lastIndex += 1; continue }
      hits.push({ start: m.index, end: m.index + m[0].length, termIndex })
      count += 1
    }
  }
  if (hits.length === 0) return undefined
  hits.sort((a, b) => a.start - b.start || a.end - b.end)
  if (terms.length <= 1) return hits[0]
  let best = hits[0]!, bestDistinct = 0
  for (const cand of hits) {
    const wStart = Math.max(0, cand.start - SNIPPET_LEAD_CHARS), wEnd = wStart + SNIPPET_MAX_CHARS
    const covered = new Set<number>()
    for (const h of hits) {
      if (h.start >= wEnd) break
      if (h.start >= wStart && h.end <= wEnd) covered.add(h.termIndex)
    }
    if (covered.size > bestDistinct) { bestDistinct = covered.size; best = cand; if (bestDistinct === terms.length) break }
  }
  return best
}

export function buildSearchSnippet(rawBody: string, terms: readonly string[]): { snippet: string; highlights: SearchHighlightRange[] } {
  const body = rawBody.replace(/\s+/g, ' ').trim()
  if (!body) return { snippet: '', highlights: [] }
  if (body.length <= SNIPPET_MAX_CHARS) return { snippet: body, highlights: findHighlightRanges(body, terms) }

  const anchor = pickBestSnippetAnchor(body, terms)
  let winStart = anchor ? Math.max(0, anchor.start - SNIPPET_LEAD_CHARS) : 0
  const winWidth = anchor ? Math.max(SNIPPET_MAX_CHARS, anchor.end - winStart) : SNIPPET_MAX_CHARS
  let winEnd = Math.min(body.length, winStart + winWidth)
  if (anchor && winEnd === body.length) winStart = Math.max(0, winEnd - winWidth)

  const minEnd = anchor ? Math.min(body.length, Math.max(anchor.end, winStart + 1)) : winStart + 1
  const maxStart = anchor ? anchor.start : winStart
  if (winStart > 0 && isWord(body[winStart - 1]) && isWord(body[winStart])) {
    const limit = Math.min(maxStart, winStart + WORD_SNAP_MAX)
    for (let i = winStart; i < limit; i += 1) { if (body[i] === ' ' && i + 1 <= maxStart) { winStart = i + 1; break } }
  }
  if (winEnd < body.length && isWord(body[winEnd - 1]) && isWord(body[winEnd])) {
    const floor = Math.max(minEnd, winEnd - WORD_SNAP_MAX)
    for (let i = winEnd; i > floor; i -= 1) { if (body[i - 1] === ' ' && i - 1 >= minEnd) { winEnd = i - 1; break } }
  }
  if (winStart > 0 && winStart < body.length && isLowSurrogate(body.charCodeAt(winStart))) winStart += 1
  if (winEnd > winStart && winEnd < body.length && isLowSurrogate(body.charCodeAt(winEnd))) winEnd -= 1
  while (winStart < winEnd && body[winStart] === ' ') winStart += 1
  while (winEnd > winStart && body[winEnd - 1] === ' ') winEnd -= 1

  const windowText = body.slice(winStart, winEnd)
  const prefix = winStart > 0 ? '...' : ''
  const suffix = winEnd < body.length ? '...' : ''
  const ranges = findHighlightRanges(windowText, terms)
  return {
    snippet: `${prefix}${windowText}${suffix}`,
    highlights: prefix ? ranges.map((r) => ({ start: r.start + prefix.length, end: r.end + prefix.length })) : ranges,
  }
}
