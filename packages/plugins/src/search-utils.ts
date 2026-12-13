/**
 * Shared lightweight matching, scoring, and text normalization helpers for
 * built-in plugin `helmx.search` capability providers.
 */
import { splitSearchTerms } from '@helmx/protocol'

export interface SearchableTextFields {
  /** Primary identifiers or display names (highest match weight). */
  primary: ReadonlyArray<string | undefined>
  /** Secondary descriptors (descriptions, schedules, model refs, endpoints). */
  secondary?: ReadonlyArray<string | undefined>
  /** Category/alias keywords (lower standalone weight, assists multi-token queries). */
  keywords?: ReadonlyArray<string | undefined>
}

export interface RankSearchOptions<T, R> {
  query: string
  limit: number
  signal?: AbortSignal
  items: Iterable<T>
  fields: (item: T) => SearchableTextFields
  tieBreaker: (item: T) => string
  /** Optional additive score boost applied to matched candidates before sorting & slicing (clamped to 1..100). */
  scoreBoost?: (item: T) => number
  toResult: (item: T, score: number) => R
}

const WORD_SEPARATOR_RE = /[\s\-_/:.&()[\]{},·]+/

/** Collapse whitespace/newlines to a single line and truncate cleanly for compact search subtitles. */
export function compactOneLine(text: string | undefined, maxLength = 140): string | undefined {
  if (typeof text !== 'string') return undefined
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length === 0) return undefined
  if (collapsed.length <= maxLength) return collapsed
  return `${collapsed.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`
}

/** Normalize a requested search result limit into a non-negative integer bound. */
export function normalizeSearchLimit(limit: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return 0
  return Math.floor(limit)
}

/** Assign a deterministic descending suggestion score in `1..100` for an ordered candidate index. */
export function descendingSuggestScore(index: number, base = 100): number {
  return Math.max(1, Math.min(100, base - index))
}

function collapseRaw(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function normalizeText(value: string): string {
  return collapseRaw(value).toLowerCase()
}

function normalizeRawList(values: ReadonlyArray<string | undefined> | undefined): string[] {
  if (values === undefined || values.length === 0) return []
  const out: string[] = []
  for (const raw of values) {
    if (typeof raw !== 'string') continue
    const clean = collapseRaw(raw)
    if (clean.length > 0) out.push(clean)
  }
  return out
}

function normalizeList(values: ReadonlyArray<string | undefined> | undefined): string[] {
  return normalizeRawList(values).map((text) => text.toLowerCase())
}

const DIGITS_ONLY_RE = /^\d+$/

/**
 * Word-initial acronym match (`pf` -> `port-forward`, `cd` -> `CanaryDeploy`).
 * Returns `exact: true` when the query covers all word initials, or `null` when unmatched.
 */
function matchWordInitialAcronym(text: string, queryLower: string): { exact: boolean } | null {
  if (queryLower.length < 2 || !/^[a-z0-9]+$/.test(queryLower) || DIGITS_ONLY_RE.test(queryLower)) return null
  let initials = ''
  let atBoundary = true
  let prevWasLower = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (WORD_SEPARATOR_RE.test(ch)) {
      atBoundary = true
      prevWasLower = false
      continue
    }
    const isUpper = ch >= 'A' && ch <= 'Z'
    const isLower = ch >= 'a' && ch <= 'z'
    if (atBoundary || (isUpper && prevWasLower)) {
      initials += ch.toLowerCase()
      atBoundary = false
    }
    prevWasLower = isLower
  }
  if (initials.length < queryLower.length || !initials.startsWith(queryLower)) return null
  return { exact: initials.length === queryLower.length }
}

/**
 * Compact ordered fuzzy subsequence match with word-boundary quality checks so scattered
 * unrelated characters never pollute results. Returns score in `49..55`, or `undefined`.
 */
function matchCompactSubsequenceScore(text: string, queryLower: string): number | undefined {
  // Why: pure numeric queries (ports, numeric IDs) have exact/prefix/substring paths above;
  // matching scattered digits across random IDs or prose only produces false positives.
  if (queryLower.length < 2 || /\s/.test(queryLower) || DIGITS_ONLY_RE.test(queryLower)) return undefined
  const lower = text.toLowerCase()
  const positions: number[] = []
  let cursor = 0
  let boundaryHits = 0
  let consecutiveBonus = 0

  for (let qi = 0; qi < queryLower.length; qi += 1) {
    const target = queryLower[qi]!
    let found = -1
    let firstInterior = -1
    for (let i = cursor; i < lower.length; i += 1) {
      if (lower[i] !== target) continue
      const isBoundary =
        i === 0 || WORD_SEPARATOR_RE.test(text[i - 1]!) || (text[i]! >= 'A' && text[i]! <= 'Z')
      if (isBoundary) {
        found = i
        boundaryHits += 1
        break
      }
      if (firstInterior === -1) firstInterior = i
    }
    if (found === -1) found = firstInterior
    if (found === -1) return undefined
    if (positions.length > 0 && found === positions[positions.length - 1]! + 1) {
      consecutiveBonus += 1
    }
    positions.push(found)
    cursor = found + 1
  }

  const spanLen = positions[positions.length - 1]! - positions[0]! + 1
  if (spanLen > queryLower.length * 3 + 4) return undefined
  if (boundaryHits === 0 && consecutiveBonus < queryLower.length - 1) return undefined

  const tightness = Math.max(0, 4 - Math.floor((spanLen - queryLower.length) / 2))
  return Math.min(55, 49 + tightness + (boundaryHits >= 2 ? 2 : 0))
}

function matchPrimaryAcronymScore(primaryRaw: readonly string[], token: string): number | undefined {
  let best: number | undefined
  for (const text of primaryRaw) {
    const acronym = matchWordInitialAcronym(text, token)
    if (acronym === null) continue
    const score = acronym.exact ? 72 : 68
    if (best === undefined || score > best) best = score
    if (best === 72) break
  }
  return best
}

function matchPrimaryFuzzyScore(primaryRaw: readonly string[], token: string): number | undefined {
  let best: number | undefined
  for (const text of primaryRaw) {
    const score = matchCompactSubsequenceScore(text, token)
    if (score !== undefined && (best === undefined || score > best)) best = score
  }
  return best
}

function tokenScore(
  token: string,
  primaryRaw: readonly string[],
  primary: readonly string[],
  secondary: readonly string[],
  keywords: readonly string[],
): { score: number; keywordOnly: boolean } | undefined {
  for (const text of primary) {
    if (text === token) return { score: 92, keywordOnly: false }
  }
  for (const text of primary) {
    if (text.startsWith(token)) return { score: 84, keywordOnly: false }
  }
  for (const text of primary) {
    if (text.includes(token)) return { score: 74, keywordOnly: false }
  }
  const acronymScore = matchPrimaryAcronymScore(primaryRaw, token)
  if (acronymScore !== undefined) return { score: acronymScore, keywordOnly: false }
  for (const text of secondary) {
    if (text.startsWith(token)) return { score: 64, keywordOnly: false }
  }
  for (const text of secondary) {
    if (text.includes(token)) return { score: 54, keywordOnly: false }
  }
  const fuzzyScore = matchPrimaryFuzzyScore(primaryRaw, token)
  if (fuzzyScore !== undefined) return { score: fuzzyScore, keywordOnly: false }
  for (const text of keywords) {
    if (text === token) return { score: 44, keywordOnly: true }
  }
  for (const text of keywords) {
    if (text.startsWith(token)) return { score: 38, keywordOnly: true }
  }
  for (const text of keywords) {
    if (text.includes(token)) return { score: 32, keywordOnly: true }
  }
  return undefined
}

/**
 * Score a candidate's text fields against a search query.
 * Supports paired `"exact phrase"` tokens, word-initial acronyms, and compact ordered
 * subsequence matching on primary fields.
 * Returns a finite score in `1..100` on match, or `undefined` when unmatched.
 */
export function scoreSearchFields(query: string, fields: SearchableTextFields): number | undefined {
  const rawTerms = splitSearchTerms(query)
  if (rawTerms.length === 0) return undefined
  const tokens = rawTerms.map((term) => term.toLowerCase())
  const fullPhrase = tokens.length === 1 ? tokens[0]! : normalizeText(query)

  const primaryRaw = normalizeRawList(fields.primary)
  const primary = primaryRaw.map((text) => text.toLowerCase())
  const secondary = normalizeList(fields.secondary)
  const keywords = normalizeList(fields.keywords)

  // Fast full-query phrase checks (highest fidelity).
  for (const text of primary) {
    if (text === fullPhrase) return 100
  }
  for (const text of primary) {
    if (text.startsWith(fullPhrase)) return 90
  }
  for (const text of primary) {
    if (text.includes(fullPhrase)) return 78
  }
  if (tokens.length === 1) {
    const acronymScore = matchPrimaryAcronymScore(primaryRaw, fullPhrase)
    if (acronymScore !== undefined) return acronymScore
  }
  for (const text of secondary) {
    if (text.startsWith(fullPhrase)) return 66
  }
  for (const text of secondary) {
    if (text.includes(fullPhrase)) return 56
  }

  if (tokens.length === 1) {
    const fuzzyScore = matchPrimaryFuzzyScore(primaryRaw, fullPhrase)
    if (fuzzyScore !== undefined) return fuzzyScore
    for (const text of keywords) {
      if (text === fullPhrase) return 48
    }
    for (const text of keywords) {
      if (text.startsWith(fullPhrase)) return 42
    }
    for (const text of keywords) {
      if (text.includes(fullPhrase)) return 36
    }
    return undefined
  }

  // Multi-token AND match across primary (incl. acronym/subsequence), secondary, and keywords.
  let sum = 0
  let allKeywordOnly = true
  for (const token of tokens) {
    const match = tokenScore(token, primaryRaw, primary, secondary, keywords)
    if (match === undefined) return undefined
    sum += match.score
    if (!match.keywordOnly) allKeywordOnly = false
  }
  const avg = Math.round(sum / tokens.length)
  return allKeywordOnly ? Math.min(45, avg) : Math.min(95, Math.max(1, avg))
}

/**
 * Match, score, sort deterministically, and slice candidates up to `limit`
 * while honoring `AbortSignal` before and during iteration.
 */
export function rankSearchCandidates<T, R>(options: RankSearchOptions<T, R>): R[] {
  const { query, limit, signal, items, fields, tieBreaker, scoreBoost, toResult } = options
  if (signal?.aborted) return []
  const maxResults = normalizeSearchLimit(limit)
  if (maxResults === 0) return []
  if (splitSearchTerms(query).length === 0) return []

  const matched: Array<{ item: T; score: number; key: string }> = []
  for (const item of items) {
    if (signal?.aborted) return []
    const baseScore = scoreSearchFields(query, fields(item))
    if (baseScore !== undefined) {
      const boost = scoreBoost !== undefined ? scoreBoost(item) : 0
      const score =
        Number.isFinite(boost) && boost !== 0
          ? Math.min(100, Math.max(1, baseScore + boost))
          : baseScore
      matched.push({ item, score, key: tieBreaker(item) })
    }
  }

  matched.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
  return matched.slice(0, maxResults).map((entry) => toResult(entry.item, entry.score))
}
