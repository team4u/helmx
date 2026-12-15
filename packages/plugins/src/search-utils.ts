/**
 * Shared lightweight matching, scoring, and text normalization helpers for
 * built-in plugin `helmx.search` capability providers.
 */
import { splitSearchTerms } from '@helmx/protocol'

export interface SearchableTextFields {
  primary: ReadonlyArray<string | undefined>
  secondary?: ReadonlyArray<string | undefined>
  keywords?: ReadonlyArray<string | undefined>
}

export interface RankSearchOptions<T, R> {
  query: string; limit: number; signal?: AbortSignal; items: Iterable<T>
  fields: (item: T) => SearchableTextFields; tieBreaker: (item: T) => string
  scoreBoost?: (item: T) => number; toResult: (item: T, score: number) => R
}

const WORD_SEPARATOR_RE = /[\s\-_/:.&()[\]{},·]+/
const DIGITS_ONLY_RE = /^\d+$/

export function compactOneLine(text: string | undefined, maxLength = 140): string | undefined {
  if (typeof text !== 'string') return undefined
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length === 0) return undefined
  return collapsed.length <= maxLength ? collapsed : `${collapsed.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`
}

export const normalizeSearchLimit = (limit: number): number =>
  typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0

export const descendingSuggestScore = (index: number, base = 100): number => Math.max(1, Math.min(100, base - index))

const collapseRaw = (value: string): string => value.replace(/\s+/g, ' ').trim()
const normalizeRawList = (values: ReadonlyArray<string | undefined> | undefined): string[] => {
  if (!values?.length) return []
  const out: string[] = []
  for (const raw of values) { if (typeof raw === 'string') { const c = collapseRaw(raw); if (c) out.push(c) } }
  return out
}
const normalizeList = (values: ReadonlyArray<string | undefined> | undefined): string[] => normalizeRawList(values).map((t) => t.toLowerCase())

function matchWordInitialAcronym(text: string, queryLower: string): { exact: boolean } | null {
  if (queryLower.length < 2 || !/^[a-z0-9]+$/.test(queryLower) || DIGITS_ONLY_RE.test(queryLower)) return null
  let initials = '', atBoundary = true, prevWasLower = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (WORD_SEPARATOR_RE.test(ch)) { atBoundary = true; prevWasLower = false; continue }
    const isUpper = ch >= 'A' && ch <= 'Z', isLower = ch >= 'a' && ch <= 'z'
    if (atBoundary || (isUpper && prevWasLower)) { initials += ch.toLowerCase(); atBoundary = false }
    prevWasLower = isLower
  }
  return initials.length >= queryLower.length && initials.startsWith(queryLower) ? { exact: initials.length === queryLower.length } : null
}

function matchCompactSubsequenceScore(text: string, queryLower: string): number | undefined {
  if (queryLower.length < 2 || /\s/.test(queryLower) || DIGITS_ONLY_RE.test(queryLower)) return undefined
  const lower = text.toLowerCase(), positions: number[] = []
  let cursor = 0, boundaryHits = 0, consecutiveBonus = 0
  for (let qi = 0; qi < queryLower.length; qi += 1) {
    const target = queryLower[qi]!
    let found = -1, firstInterior = -1
    for (let i = cursor; i < lower.length; i += 1) {
      if (lower[i] !== target) continue
      if (i === 0 || WORD_SEPARATOR_RE.test(text[i - 1]!) || (text[i]! >= 'A' && text[i]! <= 'Z')) { found = i; boundaryHits += 1; break }
      if (firstInterior === -1) firstInterior = i
    }
    if (found === -1) found = firstInterior
    if (found === -1) return undefined
    if (positions.length > 0 && found === positions[positions.length - 1]! + 1) consecutiveBonus += 1
    positions.push(found); cursor = found + 1
  }
  const spanLen = positions[positions.length - 1]! - positions[0]! + 1
  if (spanLen > queryLower.length * 3 + 4 || (boundaryHits === 0 && consecutiveBonus < queryLower.length - 1)) return undefined
  return Math.min(55, 49 + Math.max(0, 4 - Math.floor((spanLen - queryLower.length) / 2)) + (boundaryHits >= 2 ? 2 : 0))
}

function matchPrimaryAcronymScore(primaryRaw: readonly string[], token: string): number | undefined {
  let best: number | undefined
  for (const text of primaryRaw) {
    const acronym = matchWordInitialAcronym(text, token)
    if (!acronym) continue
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

function scoreSingleTerm(
  term: string, primaryRaw: readonly string[], primary: readonly string[], secondary: readonly string[], keywords: readonly string[],
  weights: { pExact: number; pPrefix: number; pSub: number; sPrefix: number; sSub: number; kExact: number; kPrefix: number; kSub: number },
  allowAcronym: boolean, allowFuzzyAndKeywords: boolean,
): { score: number; keywordOnly: boolean } | undefined {
  if (primary.some((t) => t === term)) return { score: weights.pExact, keywordOnly: false }
  if (primary.some((t) => t.startsWith(term))) return { score: weights.pPrefix, keywordOnly: false }
  if (primary.some((t) => t.includes(term))) return { score: weights.pSub, keywordOnly: false }
  if (allowAcronym) { const a = matchPrimaryAcronymScore(primaryRaw, term); if (a !== undefined) return { score: a, keywordOnly: false } }
  if (secondary.some((t) => t.startsWith(term))) return { score: weights.sPrefix, keywordOnly: false }
  if (secondary.some((t) => t.includes(term))) return { score: weights.sSub, keywordOnly: false }
  if (!allowFuzzyAndKeywords) return undefined
  const f = matchPrimaryFuzzyScore(primaryRaw, term)
  if (f !== undefined) return { score: f, keywordOnly: false }
  if (keywords.some((t) => t === term)) return { score: weights.kExact, keywordOnly: true }
  if (keywords.some((t) => t.startsWith(term))) return { score: weights.kPrefix, keywordOnly: true }
  if (keywords.some((t) => t.includes(term))) return { score: weights.kSub, keywordOnly: true }
  return undefined
}

const FULL_WEIGHTS = { pExact: 100, pPrefix: 90, pSub: 78, sPrefix: 66, sSub: 56, kExact: 48, kPrefix: 42, kSub: 36 }
const TOKEN_WEIGHTS = { pExact: 92, pPrefix: 84, pSub: 74, sPrefix: 64, sSub: 54, kExact: 44, kPrefix: 38, kSub: 32 }

export function scoreSearchFields(query: string, fields: SearchableTextFields): number | undefined {
  const rawTerms = splitSearchTerms(query)
  if (rawTerms.length === 0) return undefined
  const tokens = rawTerms.map((term) => term.toLowerCase())
  const fullPhrase = tokens.length === 1 ? tokens[0]! : collapseRaw(query).toLowerCase()
  const primaryRaw = normalizeRawList(fields.primary), primary = primaryRaw.map((t) => t.toLowerCase())
  const secondary = normalizeList(fields.secondary), keywords = normalizeList(fields.keywords)

  const fullHit = scoreSingleTerm(fullPhrase, primaryRaw, primary, secondary, keywords, FULL_WEIGHTS, tokens.length === 1, tokens.length === 1)
  if (fullHit !== undefined) return fullHit.score
  if (tokens.length === 1) return undefined

  let sum = 0, allKeywordOnly = true
  for (const token of tokens) {
    const match = scoreSingleTerm(token, primaryRaw, primary, secondary, keywords, TOKEN_WEIGHTS, true, true)
    if (match === undefined) return undefined
    sum += match.score
    if (!match.keywordOnly) allKeywordOnly = false
  }
  const avg = Math.round(sum / tokens.length)
  return allKeywordOnly ? Math.min(45, avg) : Math.min(95, Math.max(1, avg))
}

export function rankSearchCandidates<T, R>(options: RankSearchOptions<T, R>): R[] {
  const { query, limit, signal, items, fields, tieBreaker, scoreBoost, toResult } = options
  if (signal?.aborted) return []
  const maxResults = normalizeSearchLimit(limit)
  if (maxResults === 0 || splitSearchTerms(query).length === 0) return []

  const matched: Array<{ item: T; score: number; key: string }> = []
  for (const item of items) {
    if (signal?.aborted) return []
    const baseScore = scoreSearchFields(query, fields(item))
    if (baseScore !== undefined) {
      const boost = scoreBoost !== undefined ? scoreBoost(item) : 0
      const score = Number.isFinite(boost) && boost !== 0 ? Math.min(100, Math.max(1, baseScore + boost)) : baseScore
      matched.push({ item, score, key: tieBreaker(item) })
    }
  }
  matched.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
  return matched.slice(0, maxResults).map((entry) => toResult(entry.item, entry.score))
}
