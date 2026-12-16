/** Diagnostic suggestions only. All inputs must already be redacted before slicing or classifying. */
import type { TextEditError, TextEditHint, TextEditHintKind } from './text-edit.js'

const MAX_MATCHES_SHOWN = 4
const MAX_HINTS = 3
const COMPARISON_BUDGET = 100_000
const MAX_CANDIDATE_LINE_CHARS = 500
const RETRY_TEXT_MAX_CHARS = 1_024
const RETRY_TEXT_MAX_LINES = 20
const SNIPPET_BACK_CHARS = 8
const SNIPPET_RADIUS_CHARS = 24
const MAX_CONTEXT_GROWTH_LINES = 10
const MAX_CONTEXT_CHARS = 512
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/
const SMART_QUOTE_RE = /[\u2018\u2019\u201A\u201B\u201C\u201D\u201E\u201F]/
const DASH_RE = /[\u2010-\u2011\u2012\u2013\u2014\u2015\u2212]/
const FULLWIDTH_RE = /[\uFF01-\uFF5E]/
const UNICODE_SPACE_RE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/

const CODE_POINT_NAMES: Readonly<Record<number, string>> = {
  0x0020: 'SPACE', 0x0009: 'TAB', 0x00a0: 'NO-BREAK SPACE', 0x00ad: 'SOFT HYPHEN',
  0x2000: 'EN QUAD', 0x2001: 'EM QUAD', 0x2002: 'EN SPACE', 0x2003: 'EM SPACE', 0x2004: 'THREE-PER-EM SPACE',
  0x2005: 'FOUR-PER-EM SPACE', 0x2006: 'SIX-PER-EM SPACE', 0x2007: 'FIGURE SPACE', 0x2008: 'PUNCTUATION SPACE',
  0x2009: 'THIN SPACE', 0x200a: 'HAIR SPACE', 0x200b: 'ZERO WIDTH SPACE', 0x200c: 'ZERO WIDTH NON-JOINER',
  0x200d: 'ZERO WIDTH JOINER', 0x2010: 'HYPHEN', 0x2011: 'NON-BREAKING HYPHEN', 0x2012: 'FIGURE DASH',
  0x2013: 'EN DASH', 0x2014: 'EM DASH', 0x2015: 'HORIZONTAL BAR', 0x2018: 'LEFT SINGLE QUOTATION MARK',
  0x2019: 'RIGHT SINGLE QUOTATION MARK', 0x201a: 'SINGLE LOW-9 QUOTATION MARK', 0x201b: 'SINGLE HIGH-REVERSED-9 QUOTATION MARK',
  0x201c: 'LEFT DOUBLE QUOTATION MARK', 0x201d: 'RIGHT DOUBLE QUOTATION MARK', 0x201e: 'DOUBLE LOW-9 QUOTATION MARK',
  0x201f: 'DOUBLE HIGH-REVERSED-9 QUOTATION MARK', 0x202f: 'NARROW NO-BREAK SPACE', 0x205f: 'MEDIUM MATHEMATICAL SPACE',
  0x2212: 'MINUS SIGN', 0x3000: 'IDEOGRAPHIC SPACE', 0xfeff: 'ZERO WIDTH NO-BREAK SPACE (BOM)',
}

const normalizeCluster = (text: string): string =>
  text
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')

const normalizeForDiagnosis = (line: string): string => normalizeCluster(line).trimEnd()

const cpLabel = (cp: number): string => {
  const name = CODE_POINT_NAMES[cp]
  return `U+${cp.toString(16).toUpperCase().padStart(4, '0')}${name ? ` ${name}` : ''}`
}

/** Printable ASCII is shown as one JSON string; anything else code point by code point (`U+XXXX NAME`). */
const describeCodePoints = (text: string): string => {
  const cps = [...text]
  if (cps.every((c) => c.length === 1 && c >= ' ' && c <= '~')) {
    return cps.length <= 24 ? JSON.stringify(text) : `${JSON.stringify(text.slice(0, 24))} (+${cps.length - 24} more)`
  }
  const shown = cps.slice(0, 4).map((c) => {
    const cp = c.codePointAt(0)!
    return cp >= 0x20 && cp <= 0x7e ? JSON.stringify(c) : cpLabel(cp)
  })
  return shown.join(', ') + (cps.length > shown.length ? `, +${cps.length - shown.length} more` : '')
}

const describeWhitespace = (ws: string): string => {
  if (ws === '') return 'nothing'
  const cps = [...ws]
  const allSpaces = cps.every((c) => c === ' ')
  const allTabs = cps.every((c) => c === '\t')
  if (allSpaces) return `${cps.length} space${cps.length === 1 ? '' : 's'}`
  if (allTabs) return `${cps.length} tab${cps.length === 1 ? '' : 's'}`
  return describeCodePoints(ws)
}

interface ClassifiedDifference {
  kind: TextEditHintKind
  message: string
  fileCodePoints: readonly string[]
  oldTextCodePoints: readonly string[]
}

/** Classify the first differing middle segment between a file line part and the corresponding `oldText` line part. */
function classifyDifference(fileLine: string, oldLine: string, line: number, startColumn: number): { column: number } & ClassifiedDifference {
  let prefix = 0
  const minLen = Math.min(fileLine.length, oldLine.length)
  while (prefix < minLen && fileLine[prefix] === oldLine[prefix]) prefix += 1
  let suffix = 0
  while (suffix < minLen - prefix && fileLine[fileLine.length - 1 - suffix] === oldLine[oldLine.length - 1 - suffix]) suffix += 1
  const fileMid = fileLine.slice(prefix, fileLine.length - suffix)
  const oldMid = oldLine.slice(prefix, oldLine.length - suffix)
  const column = prefix + startColumn
  const at = `line ${line} col ${column}`
  const where = `(${at})`
  const fileCps = [...fileMid].slice(0, 4).map((c) => cpLabel(c.codePointAt(0)!))
  const oldCps = [...oldMid].slice(0, 4).map((c) => cpLabel(c.codePointAt(0)!))
  const whitespaceOnly = /^\s*$/.test(fileMid) && /^\s*$/.test(oldMid)
  const atEnd = prefix + fileMid.length >= fileLine.length && prefix + oldMid.length >= oldLine.length
  const atStart = prefix === 0 && startColumn === 1
  if (whitespaceOnly) {
    if (atEnd) {
      return {
        column,
        kind: 'trailing_whitespace',
        fileCodePoints: fileCps,
        oldTextCodePoints: oldCps,
        message:
          fileMid !== '' && oldMid === ''
            ? `the file line ends with ${describeWhitespace(fileMid)} that oldText lacks ${where}`
            : oldMid !== '' && fileMid === ''
              ? `oldText ends with ${describeWhitespace(oldMid)} that the file line lacks ${where}`
              : `trailing whitespace differs ${where}: file has ${describeWhitespace(fileMid)}, oldText has ${describeWhitespace(oldMid)}`,
      }
    }
    if (atStart) {
      return {
        column,
        kind: 'indentation',
        fileCodePoints: fileCps,
        oldTextCodePoints: oldCps,
        message: `indentation differs ${where}: file has ${describeWhitespace(fileMid)}, oldText has ${describeWhitespace(oldMid)}`,
      }
    }
    return {
      column,
      kind: 'unicode_space',
      fileCodePoints: fileCps,
      oldTextCodePoints: oldCps,
      message: `whitespace differs ${where}: file has ${describeWhitespace(fileMid)}, oldText has ${describeWhitespace(oldMid)}`,
    }
  }
  const pairIsUnicodeSpace = UNICODE_SPACE_RE.test(fileMid) || UNICODE_SPACE_RE.test(oldMid)
  if (ZERO_WIDTH_RE.test(fileMid) || ZERO_WIDTH_RE.test(oldMid)) {
    return {
      column, kind: 'zero_width', fileCodePoints: fileCps, oldTextCodePoints: oldCps,
      message: oldMid === ''
        ? `the file contains a zero-width character ${where} that oldText lacks: ${describeCodePoints(fileMid)}`
        : fileMid === ''
          ? `oldText contains a zero-width character ${where} that the file lacks: ${describeCodePoints(oldMid)}`
          : `zero-width characters differ ${where}: file has ${describeCodePoints(fileMid)}, oldText has ${describeCodePoints(oldMid)}`,
    }
  }
  if (pairIsUnicodeSpace) {
    return {
      column, kind: 'unicode_space', fileCodePoints: fileCps, oldTextCodePoints: oldCps,
      message: `whitespace differs ${where}: ${describeDifference(fileMid, oldMid, column)}`,
    }
  }
  if (SMART_QUOTE_RE.test(fileMid) || SMART_QUOTE_RE.test(oldMid)) {
    return {
      column, kind: 'smart_quote', fileCodePoints: fileCps, oldTextCodePoints: oldCps,
      message: `quote characters differ ${where}: ${describeDifference(fileMid, oldMid, column)}`,
    }
  }
  if (DASH_RE.test(fileMid) || DASH_RE.test(oldMid)) {
    return {
      column, kind: 'dash', fileCodePoints: fileCps, oldTextCodePoints: oldCps,
      message: `dash characters differ ${where}: ${describeDifference(fileMid, oldMid, column)}`,
    }
  }
  if (FULLWIDTH_RE.test(fileMid) || FULLWIDTH_RE.test(oldMid)) {
    return {
      column, kind: 'fullwidth', fileCodePoints: fileCps, oldTextCodePoints: oldCps,
      message: `fullwidth characters differ ${where}: ${describeDifference(fileMid, oldMid, column)}`,
    }
  }
  if (normalizeCluster(fileMid) === normalizeCluster(oldMid)) {
    return {
      column, kind: 'nfkc', fileCodePoints: fileCps, oldTextCodePoints: oldCps,
      message: `Unicode compatibility forms differ ${where}: ${describeDifference(fileMid, oldMid, column)}`,
    }
  }
  return {
    column, kind: 'character', fileCodePoints: fileCps, oldTextCodePoints: oldCps,
    message: fileMid === ''
      ? `oldText has ${describeCodePoints(oldMid)} ${where} that the file lacks`
      : oldMid === ''
        ? `the file has ${describeCodePoints(fileMid)} ${where} that oldText lacks`
        : `the file has ${describeCodePoints(fileMid)} ${where} where oldText has ${describeCodePoints(oldMid)}`,
  }
}

/** `“ (U+201C) vs " (U+0022) at col 1; ...` for equal-length look-alike substitutions (at most 3 pairs). */
function pairDifferences(fileMid: string, oldMid: string, column: number): string | undefined {
  const fc = [...fileMid]
  const oc = [...oldMid]
  if (fc.length === 0 || fc.length !== oc.length) return undefined
  const parts: string[] = []
  let more = 0
  for (let i = 0; i < fc.length; i++) {
    if (fc[i] === oc[i]) continue
    if (parts.length >= MAX_HINTS) { more += 1; continue }
    parts.push(`${describeChar(fc[i]!)} vs ${describeChar(oc[i]!)} at col ${column + fc.slice(0, i).join('').length}`)
  }
  if (parts.length === 0) return undefined
  return parts.join('; ') + (more > 0 ? `; +${more} more` : '')
}

const describeChar = (c: string): string => (c.length === 1 && c >= ' ' && c <= '~' ? JSON.stringify(c) : cpLabel(c.codePointAt(0)!))

/** `file has X where oldText has Y`, or for look-alike substitutions the per-position pairs. */
const describeDifference = (fileMid: string, oldMid: string, column: number): string =>
  pairDifferences(fileMid, oldMid, column) ?? `file has ${describeCodePoints(fileMid)} where oldText has ${describeCodePoints(oldMid)}`

const formatSnippetAround = (text: string, index: number): string =>
  JSON.stringify(text.slice(Math.max(0, index - SNIPPET_BACK_CHARS), Math.min(text.length, index + SNIPPET_RADIUS_CHARS)))

/** Redact first, then bound the retryable real text so a secret is never split back into view. */
function boundRetryText(text: string): { text: string; clipped: boolean } {
  const lines = text.split('\n')
  const clippedLines = lines.length > RETRY_TEXT_MAX_LINES
  const kept = clippedLines ? lines.slice(0, RETRY_TEXT_MAX_LINES) : lines
  let joined = kept.join('\n')
  let clippedChars = false
  if (joined.length > RETRY_TEXT_MAX_CHARS) {
    joined = joined.slice(0, RETRY_TEXT_MAX_CHARS).replace(/[\uD800-\uDBFF]$/, '')
    clippedChars = true
  }
  if (clippedLines) joined += `\n... (+${lines.length - RETRY_TEXT_MAX_LINES} more lines)`
  else if (clippedChars) joined += '...'
  return { text: joined, clipped: clippedLines || clippedChars }
}

function charSimilarity(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length)
  if (maxLen === 0) return 1
  if (a.length > MAX_CANDIDATE_LINE_CHARS || b.length > MAX_CANDIDATE_LINE_CHARS) return 0
  const minLen = Math.min(a.length, b.length)
  let prefix = 0
  while (prefix < minLen && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix += 1
  let suffix = 0
  while (suffix < minLen - prefix && a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)) {
    suffix += 1
  }
  return (prefix + suffix) / maxLen
}

const lineRangeLabel = (startLine: number, endLine: number): string =>
  startLine === endLine ? `line ${startLine}` : `lines ${startLine}-${endLine}`

/** Only the first normalized hit is shown. There is no need to map the whole file back to writable spans. */
function findCandidate(lines: string[], wanted: string[]) {
  const pattern = wanted.map(normalizeForDiagnosis).join('\n')
  if (pattern) {
    const normalized = lines.map(normalizeForDiagnosis).join('\n')
    const hit = normalized.indexOf(pattern)
    if (hit !== -1) {
      let start = 0
      for (let i = 0; i < hit; i++) if (normalized.charCodeAt(i) === 10) start++
      const offset = hit - normalized.lastIndexOf('\n', hit - 1) - 1
      return { start, offset: Math.max(0, offset), normalized: true, multiple: normalized.indexOf(pattern, hit + 1) >= 0 }
    }
  }
  // Charge work to the number of lines actually compared, not just file length.
  const windows = Math.max(1, lines.length - wanted.length + 1)
  if (windows * wanted.length > COMPARISON_BUDGET) return undefined
  let best = 0, start = -1
  for (let i = 0; i < windows; i++) {
    let score = 0, count = 0
    for (let j = 0; j < wanted.length; j++) {
      const actual = lines[i + j] ?? '', expected = wanted[j]!
      if (!actual.trim() && !expected.trim()) continue
      score += charSimilarity(actual, expected)
      count++
    }
    if (count && score / count > best) { best = score / count; start = i }
  }
  if (best >= 0.55) return { start, offset: 0, normalized: false, multiple: false }
  return undefined
}

function differenceHint(line: string, expected: string, number: number, offset: number, partial: boolean): TextEditHint | undefined {
  // Normalization may contract or expand code points. Only trim a prefix when its original column is known.
  const start = offset && normalizeCluster(line.slice(0, offset)).length === offset ? offset : 0
  const rest = line.slice(start)
  const short = rest.slice(0, expected.trimEnd().length)
  let actual = partial && normalizeCluster(short) === normalizeForDiagnosis(expected) && rest.slice(short.length).trim() ? short : rest
  if (actual === expected) return undefined
  if (actual.trimEnd() !== expected.trimEnd()) {
    actual = actual.trimEnd()
    expected = expected.trimEnd()
  }
  return { line: number, ...classifyDifference(actual, expected, number, start + 1) }
}

export function diagnoseMissingText(
  editIndex: number, source: string, needle: string, label: string, displayPath: string, firstLine: number, redacted: boolean,
): TextEditError {
  const base = `${label} was not found in ${displayPath} (edit rejected)`
  const lines = source.split('\n'), wanted = needle.split('\n')
  const candidate = findCandidate(lines, wanted)
  if (!candidate) {
    const prefix = wanted[0]!.trim()
    const hits: number[] = []
    if (prefix) {
      for (let i = 0; i < lines.length && hits.length < MAX_MATCHES_SHOWN; i++) {
        if (lines[i]!.trim().startsWith(prefix)) hits.push(firstLine + i)
      }
    }
    if (hits.length) return { code: 'not_found', editIndex, matchLines: hits, message: `${base}. The first line of oldText occurs at ${hits.map((n) => `line ${n}`).join(', ')}. Check the surrounding lines.` }
    return { code: 'not_found', editIndex, message: `${base}. No similar text found. Read the file to copy the exact text.` }
  }
  const { start, offset, normalized, multiple } = candidate
  const startLine = firstLine + start
  const actual = lines.slice(start, start + wanted.length)
  const trailingBreak = wanted.length > 1 && wanted.at(-1) === '' && actual.length === wanted.length
  if (trailingBreak) actual[actual.length - 1] = ''
  const endLine = startLine + Math.max(0, actual.length - 1 - Number(trailingBreak))
  const hints: TextEditHint[] = []
  if (normalized && wanted.length === 1 && needle.trimEnd() !== needle) {
    const token = /^[\p{ID_Continue}$]+/u.exec(actual[0]!.slice(offset))?.[0]
    if (token?.startsWith(needle.trimEnd()) && token.length > needle.trimEnd().length) {
      hints.push({ kind: 'embedded_identifier', line: startLine, column: offset + 1, fileCodePoints: [], oldTextCodePoints: [],
        message: `the normalized match is embedded inside the identifier "${token.slice(0, 80)}" (line ${startLine} col ${offset + 1})` })
    }
  }
  for (let i = 0; i < actual.length && hints.length < MAX_HINTS; i++) {
    const hint = differenceHint(actual[i]!, wanted[i]!, startLine + i, i ? 0 : offset, normalized && i === wanted.length - 1)
    if (hint) hints.push(hint)
  }
  const first = hints[0] ?? { line: startLine, column: 1 }
  const text = actual.join('\n')
  const retry = boundRetryText(text)
  const location = lineRangeLabel(startLine, endLine)
  const note = normalized ? `Match near ${location} only after normalization` : `Closest match near ${location} differs from oldText`
  const canRetry = !redacted && !retry.clipped && !multiple && unique(source, text)
  const feedback = canRetry && normalized ? 'Retry with oldText copied exactly from the file' : `Real file text of ${location}${retry.clipped ? ' (clipped)' : ''}${redacted ? ' (redacted)' : ''}`
  return {
    code: 'not_found', editIndex,
    closestMatch: {
      line: first.line, column: first.column, endLine, normalizedMatch: normalized, fileText: retry.text,
      fileSnippet: formatSnippetAround(lines[first.line - firstLine] ?? '', first.column - 1),
      expectedSnippet: formatSnippetAround(wanted[first.line - startLine] ?? '', Math.max(0, first.column - 1 - offset)),
      hints, unicodeClues: [...new Set(hints.map((h) => h.kind))],
    },
    message: [`${base}. ${note}:`, ...hints.map((h) => `- ${h.message}`), `${feedback}: ${JSON.stringify(retry.text)}`,
      canRetry ? 'Keep unchanged context in newText.' : 'Check the current file and copy an exact, unique span.'].join('\n'),
  }
}

function unique(source: string, text: string): boolean {
  if (!text) return false
  const first = source.indexOf(text)
  return first >= 0 && source.indexOf(text, first + 1) < 0
}

/** Grow by total context, including combinations that require both sides to disambiguate. */
function contextFor(source: string, needle: string, lines: readonly string[], from: number, to: number): string | undefined {
  for (let growth = 0; growth <= MAX_CONTEXT_GROWTH_LINES; growth++) {
    for (let up = Math.min(from, growth); up >= 0; up--) {
      const end = to + growth - up
      if (end >= lines.length) continue
      const text = lines.slice(from - up, end + 1).join('\n') + (needle.endsWith('\n') && end < lines.length - 1 ? '\n' : '')
      if (text.length <= MAX_CONTEXT_CHARS && unique(text, needle) && unique(source, text)) return text
    }
  }
  return undefined
}

export function diagnoseAmbiguousText(
  editIndex: number, source: string, needle: string, label: string, displayPath: string, firstLine: number,
  matched: readonly { line: number; endLine: number }[], count: number, redacted: boolean,
): TextEditError {
  const lines = source.split('\n')
  const matches = matched.map(({ line, endLine }) => {
    const context = needle.length <= MAX_CONTEXT_CHARS ? contextFor(source, needle, lines, line - firstLine, endLine - firstLine) : undefined
    return { line, endLine, ...(context !== undefined ? { distinguishingOldText: context } : {}) }
  })
  const rows = matches.map(({ line, endLine, distinguishingOldText: text }, i) => {
    const action = text === undefined ? 'not unique even with surrounding lines. Read the file to choose a precise range.'
      : `${redacted ? 'redacted context' : 'retry with oldText'} ${JSON.stringify(text)}`
    return `- Match ${i + 1} (${lineRangeLabel(line, endLine)}): ${action}`
  })
  if (count > matched.length) rows.push(`... and ${count - matched.length} more occurrences.`)
  return {
    code: 'ambiguous', editIndex, matchCount: count, matchLines: matched.map((m) => m.line), matches,
    message: `${label} appeared ${count} times in ${displayPath}. Keep surrounding context in both oldText and newText, or pass replaceAll: true for every occurrence.\n${rows.join('\n')}`,
  }
}
