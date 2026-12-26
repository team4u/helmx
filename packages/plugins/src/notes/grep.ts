/**
 * Single-note literal line search (`builtin:notes.grep`) for `builtin:notes`.
 * Literal substring matching only (no RegExp), SecretStash-redacted, 1-based lines, 32 KiB cap.
 */
import { HelmxError, type ScopedNodeFs } from '@helmx/protocol'
import {
  NOTES_GREP_DEFAULT_CONTEXT_LINES,
  NOTES_GREP_DEFAULT_MATCHES,
  NOTES_GREP_MAX_CONTEXT_LINES,
  NOTES_GREP_MAX_LINE_CHARS,
  NOTES_GREP_MAX_MATCHES,
  NOTES_GREP_MAX_OUTPUT_BYTES,
  NOTES_GREP_MAX_QUERIES,
  NOTES_MAX_FILE_BYTES,
  type GrepNoteInput,
  type GrepNoteMatch,
  type GrepNoteResult,
} from './contracts.js'
import { mapScopedFsNoteError, splitNoteLines } from './vault.js'
import { normalizeNoteRelPath } from './vault-path.js'

interface NormalizedGrepParams {
  relPath: string; needles: string[]; ignoreCase: boolean; contextLines: number; maxMatches: number
}

function clipGrepLine(line: string, maxChars: number = NOTES_GREP_MAX_LINE_CHARS): string {
  if (line.length <= maxChars) return line
  const chars = Array.from(line)
  return chars.length <= maxChars ? line : `${chars.slice(0, Math.max(1, maxChars - 3)).join('')}...`
}

function validateBoundedInt(name: string, raw: unknown, def: number, min: number, max: number): number {
  if (raw === undefined) return def
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min || raw > max) {
    throw new HelmxError('validation_error', `"${name}" must be an integer between ${min} and ${max}`, 400, { [name]: raw })
  }
  return raw
}

function validateGrepParams(input: GrepNoteInput): NormalizedGrepParams {
  const relPath = normalizeNoteRelPath(input.path)
  const hasQuery = input.query !== undefined
  const hasQueries = input.queries !== undefined
  if (hasQuery && hasQueries) throw new HelmxError('validation_error', 'Provide either "query" or "queries", not both', 400)
  if (!hasQuery && !hasQueries) throw new HelmxError('validation_error', 'Either "query" or "queries" must be provided for notes.grep', 400)

  const needles: string[] = []
  if (hasQuery) {
    if (typeof input.query !== 'string' || !input.query.trim()) throw new HelmxError('validation_error', '"query" must be a non-empty string', 400)
    needles.push(input.query)
  } else {
    if (!Array.isArray(input.queries) || input.queries.length === 0) throw new HelmxError('validation_error', '"queries" must be a non-empty array of strings', 400)
    if (input.queries.length > NOTES_GREP_MAX_QUERIES) {
      throw new HelmxError('validation_error', `"queries" cannot exceed ${NOTES_GREP_MAX_QUERIES} items`, 400, { maxQueries: NOTES_GREP_MAX_QUERIES, count: input.queries.length })
    }
    for (let i = 0; i < input.queries.length; i += 1) {
      const item = input.queries[i]
      if (typeof item !== 'string' || !item.trim()) throw new HelmxError('validation_error', `"queries[${i}]" must be a non-empty string`, 400, { index: i })
      needles.push(item)
    }
  }
  if (input.ignoreCase !== undefined && typeof input.ignoreCase !== 'boolean') {
    throw new HelmxError('validation_error', '"ignoreCase" must be a boolean', 400)
  }
  return {
    relPath,
    needles,
    ignoreCase: input.ignoreCase ?? true,
    contextLines: validateBoundedInt('contextLines', input.contextLines, NOTES_GREP_DEFAULT_CONTEXT_LINES, 0, NOTES_GREP_MAX_CONTEXT_LINES),
    maxMatches: validateBoundedInt('maxMatches', input.maxMatches, NOTES_GREP_DEFAULT_MATCHES, 1, NOTES_GREP_MAX_MATCHES),
  }
}

export function grepNoteContent(
  relPath: string,
  rawContent: string,
  params: Pick<NormalizedGrepParams, 'needles' | 'ignoreCase' | 'contextLines' | 'maxMatches'>,
  redact: (text: string) => string,
): GrepNoteResult {
  const rawLines = splitNoteLines(rawContent)
  const totalLines = rawLines.length
  if (totalLines === 0) return { path: relPath, totalLines: 0, matches: [], truncated: false }

  const safeLines = rawLines.map((line) => redact(line))
  const foldedNeedles = [...new Set(params.ignoreCase ? params.needles.map((n) => n.toLowerCase()) : params.needles)]
  const matches: GrepNoteMatch[] = []
  let accumulatedBytes = 2
  let truncated = false

  for (let i = 0; i < totalLines; i += 1) {
    const safeLine = safeLines[i]!
    const haystack = params.ignoreCase ? safeLine.toLowerCase() : safeLine
    if (!foldedNeedles.some((n) => haystack.includes(n))) continue
    if (matches.length >= params.maxMatches) { truncated = true; break }

    const entry: GrepNoteMatch = { line: i + 1, text: clipGrepLine(safeLine) }
    if (params.contextLines > 0) {
      const beforeStart = Math.max(0, i - params.contextLines)
      if (beforeStart < i) entry.before = safeLines.slice(beforeStart, i).map((l) => clipGrepLine(l))
      const afterEnd = Math.min(totalLines, i + 1 + params.contextLines)
      if (i + 1 < afterEnd) entry.after = safeLines.slice(i + 1, afterEnd).map((l) => clipGrepLine(l))
    }

    let entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf-8') + (matches.length > 0 ? 1 : 0)
    if (accumulatedBytes + entryBytes > NOTES_GREP_MAX_OUTPUT_BYTES) {
      if (matches.length === 0 && (entry.before !== undefined || entry.after !== undefined)) {
        delete entry.before
        delete entry.after
        entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf-8')
        matches.push(entry)
        accumulatedBytes += entryBytes
      }
      truncated = true
      break
    }
    matches.push(entry)
    accumulatedBytes += entryBytes
  }
  return { path: relPath, totalLines, matches, truncated }
}

export async function grepVaultNoteWithFs(
  fs: ScopedNodeFs,
  input: GrepNoteInput,
  deps: { redact: (text: string) => string; signal?: AbortSignal },
): Promise<GrepNoteResult> {
  const params = validateGrepParams(input)
  if (params.needles.some((n) => deps.redact(n) !== n)) {
    return { path: params.relPath, totalLines: 0, matches: [], truncated: false }
  }
  const read = await fs.readText(params.relPath, { maxBytes: NOTES_MAX_FILE_BYTES, signal: deps.signal }).catch((err) => mapScopedFsNoteError(err, params.relPath))
  return grepNoteContent(params.relPath, read.content, params, deps.redact)
}
