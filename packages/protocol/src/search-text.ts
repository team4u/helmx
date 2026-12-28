import type { SearchHighlightRange } from './http.js'

const WORD_SEPARATOR_RE = /[\s\-_/:.&()[\]{},·]+/
const ALNUM_RE = /^[a-z0-9]+$/

export function normalizeHighlightSpans(textLength: number, spans: readonly SearchHighlightRange[]): SearchHighlightRange[] {
  if (textLength <= 0 || spans.length === 0) return []
  const valid = spans
    .filter((s) => Number.isInteger(s.start) && Number.isInteger(s.end) && s.start >= 0 && s.end <= textLength && s.start < s.end)
    .map((s) => ({ start: s.start, end: s.end }))
    .sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: SearchHighlightRange[] = []
  for (const span of valid) {
    const prev = merged[merged.length - 1]
    if (prev !== undefined && span.start <= prev.end) prev.end = Math.max(prev.end, span.end)
    else merged.push(span)
  }
  return merged
}

function extractWordInitials(text: string): Array<{ char: string; index: number }> {
  const initials: Array<{ char: string; index: number }> = []
  let atBoundary = true
  let prevWasLower = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (WORD_SEPARATOR_RE.test(ch)) { atBoundary = true; prevWasLower = false; continue }
    const isUpper = ch >= 'A' && ch <= 'Z'
    if (atBoundary || (isUpper && prevWasLower)) { initials.push({ char: ch.toLowerCase(), index: i }); atBoundary = false }
    prevWasLower = ch >= 'a' && ch <= 'z'
  }
  return initials
}

export function matchWordInitialAcronym(text: string, queryLower: string): { exact: boolean; spans: SearchHighlightRange[] } | null {
  if (queryLower.length < 2 || !ALNUM_RE.test(queryLower)) return null
  const initials = extractWordInitials(text)
  if (initials.length < queryLower.length) return null
  const initialStr = initials.map((item) => item.char).join('')
  if (!initialStr.startsWith(queryLower)) return null
  return {
    exact: initialStr.length === queryLower.length,
    spans: normalizeHighlightSpans(text.length, initials.slice(0, queryLower.length).map((item) => ({ start: item.index, end: item.index + 1 }))),
  }
}

export function matchFuzzySubsequence(text: string, queryLower: string): { spans: SearchHighlightRange[]; score: number } | null {
  if (queryLower.length < 2 || /\s/.test(queryLower)) return null
  const lower = text.toLowerCase()
  if (queryLower.length > lower.length) return null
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
      if (i === 0 || WORD_SEPARATOR_RE.test(text[i - 1]!) || (text[i]! >= 'A' && text[i]! <= 'Z')) { found = i; boundaryHits += 1; break }
      if (firstInterior === -1) firstInterior = i
    }
    if (found === -1) found = firstInterior
    if (found === -1) return null
    if (positions.length > 0 && found === positions[positions.length - 1]! + 1) consecutiveBonus += 1
    positions.push(found)
    cursor = found + 1
  }
  const spanLen = positions[positions.length - 1]! - positions[0]! + 1
  if (spanLen > queryLower.length * 3 + 4 || (boundaryHits === 0 && consecutiveBonus < queryLower.length - 1)) return null
  const compactness = Math.max(0, 40 - (spanLen - queryLower.length) * 4)
  return {
    spans: normalizeHighlightSpans(text.length, positions.map((pos) => ({ start: pos, end: pos + 1 }))),
    score: Math.min(520, 400 + compactness + boundaryHits * 18 + consecutiveBonus * 10),
  }
}
