/**
 * Single-note literal line search (`builtin:notes.grep`) for `builtin:notes`.
 *
 * Security & honesty invariants:
 * - Requires a strict Vault-relative POSIX `.md` `path` (never performs pathless vault scans);
 * - Literal substring matching only (`String.prototype.includes`, ZERO `new RegExp(query)`),
 *   preventing ReDoS;
 * - Rejects conflicting/empty `query` & `queries` and out-of-range numeric bounds with
 *   `400 validation_error`;
 * - Applies `SecretStash` redaction to needles (returning empty matches if any needle contains
 *   a registered secret) and to every scanned line so secrets cannot be leaked or oracle-probed;
 * - Line numbers are strictly 1-based raw file line numbers (including YAML frontmatter),
 *   matching `builtin:notes.read(offset, limit)` and `#L<start>-L<end>`;
 * - Bounds each returned line to `<= 500` characters and total serialized match payload to `<= 32 KiB`.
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
import { mapScopedFsNoteError, normalizeNoteRelPath, splitNoteLines } from './vault.js'

interface NormalizedGrepParams {
  relPath: string
  needles: string[]
  ignoreCase: boolean
  contextLines: number
  maxMatches: number
}

function clipGrepLine(line: string, maxChars: number = NOTES_GREP_MAX_LINE_CHARS): string {
  if (line.length <= maxChars) return line
  const chars = Array.from(line)
  if (chars.length <= maxChars) return line
  const keep = Math.max(1, maxChars - 3)
  return `${chars.slice(0, keep).join('')}...`
}

function validateGrepParams(input: GrepNoteInput): NormalizedGrepParams {
  const relPath = normalizeNoteRelPath(input.path)

  const hasQuery = input.query !== undefined
  const hasQueries = input.queries !== undefined
  if (hasQuery && hasQueries) {
    throw new HelmxError(
      'validation_error',
      'Provide either "query" or "queries", not both',
      400,
    )
  }
  if (!hasQuery && !hasQueries) {
    throw new HelmxError(
      'validation_error',
      'Either "query" or "queries" must be provided for notes.grep',
      400,
    )
  }

  const rawNeedles: string[] = []
  if (hasQuery) {
    if (typeof input.query !== 'string' || input.query.trim().length === 0) {
      throw new HelmxError(
        'validation_error',
        '"query" must be a non-empty string',
        400,
      )
    }
    rawNeedles.push(input.query)
  } else {
    if (!Array.isArray(input.queries) || input.queries.length === 0) {
      throw new HelmxError(
        'validation_error',
        '"queries" must be a non-empty array of strings',
        400,
      )
    }
    if (input.queries.length > NOTES_GREP_MAX_QUERIES) {
      throw new HelmxError(
        'validation_error',
        `"queries" cannot exceed ${NOTES_GREP_MAX_QUERIES} items`,
        400,
        { maxQueries: NOTES_GREP_MAX_QUERIES, count: input.queries.length },
      )
    }
    for (let i = 0; i < input.queries.length; i += 1) {
      const item = input.queries[i]
      if (typeof item !== 'string' || item.trim().length === 0) {
        throw new HelmxError(
          'validation_error',
          `"queries[${i}]" must be a non-empty string`,
          400,
          { index: i },
        )
      }
      rawNeedles.push(item)
    }
  }

  if (input.ignoreCase !== undefined && typeof input.ignoreCase !== 'boolean') {
    throw new HelmxError('validation_error', '"ignoreCase" must be a boolean', 400)
  }
  const ignoreCase = input.ignoreCase ?? true

  let contextLines: number = NOTES_GREP_DEFAULT_CONTEXT_LINES
  if (input.contextLines !== undefined) {
    if (
      typeof input.contextLines !== 'number' ||
      !Number.isSafeInteger(input.contextLines) ||
      input.contextLines < 0 ||
      input.contextLines > NOTES_GREP_MAX_CONTEXT_LINES
    ) {
      throw new HelmxError(
        'validation_error',
        `"contextLines" must be an integer between 0 and ${NOTES_GREP_MAX_CONTEXT_LINES}`,
        400,
        { contextLines: input.contextLines },
      )
    }
    contextLines = input.contextLines
  }

  let maxMatches: number = NOTES_GREP_DEFAULT_MATCHES
  if (input.maxMatches !== undefined) {
    if (
      typeof input.maxMatches !== 'number' ||
      !Number.isSafeInteger(input.maxMatches) ||
      input.maxMatches < 1 ||
      input.maxMatches > NOTES_GREP_MAX_MATCHES
    ) {
      throw new HelmxError(
        'validation_error',
        `"maxMatches" must be an integer between 1 and ${NOTES_GREP_MAX_MATCHES}`,
        400,
        { maxMatches: input.maxMatches },
      )
    }
    maxMatches = input.maxMatches
  }

  return { relPath, needles: rawNeedles, ignoreCase, contextLines, maxMatches }
}

/** Pure in-memory literal line search over a single note's raw content. */
export function grepNoteContent(
  relPath: string,
  rawContent: string,
  params: Pick<NormalizedGrepParams, 'needles' | 'ignoreCase' | 'contextLines' | 'maxMatches'>,
  redact: (text: string) => string,
): GrepNoteResult {
  const rawLines = splitNoteLines(rawContent)
  const totalLines = rawLines.length
  if (totalLines === 0) {
    return { path: relPath, totalLines: 0, matches: [], truncated: false }
  }

  // Redact per line so registered secrets are never leaked or oracle-probed while preserving exact 1-based line numbers.
  const safeLines = rawLines.map((line) => redact(line))
  const foldedNeedles = Array.from(
    new Set(params.ignoreCase ? params.needles.map((n) => n.toLowerCase()) : params.needles),
  )

  const matches: GrepNoteMatch[] = []
  let accumulatedBytes = 2 // JSON array brackets `[]`
  let truncated = false

  for (let i = 0; i < totalLines; i += 1) {
    const safeLine = safeLines[i]!
    const haystack = params.ignoreCase ? safeLine.toLowerCase() : safeLine
    let hit = false
    for (const needle of foldedNeedles) {
      if (haystack.includes(needle)) {
        hit = true
        break
      }
    }
    if (!hit) continue

    if (matches.length >= params.maxMatches) {
      truncated = true
      break
    }

    const matchEntry: GrepNoteMatch = {
      line: i + 1,
      text: clipGrepLine(safeLine),
    }

    if (params.contextLines > 0) {
      const beforeStart = Math.max(0, i - params.contextLines)
      if (beforeStart < i) {
        matchEntry.before = safeLines.slice(beforeStart, i).map((l) => clipGrepLine(l))
      }
      const afterEnd = Math.min(totalLines, i + 1 + params.contextLines)
      if (i + 1 < afterEnd) {
        matchEntry.after = safeLines.slice(i + 1, afterEnd).map((l) => clipGrepLine(l))
      }
    }

    let entryBytes = Buffer.byteLength(JSON.stringify(matchEntry), 'utf-8') + (matches.length > 0 ? 1 : 0)
    if (accumulatedBytes + entryBytes > NOTES_GREP_MAX_OUTPUT_BYTES) {
      if (matches.length === 0 && (matchEntry.before !== undefined || matchEntry.after !== undefined)) {
        // Extreme multibyte single-match edge case: drop context lines so at least 1 match stays within 32 KiB.
        delete matchEntry.before
        delete matchEntry.after
        entryBytes = Buffer.byteLength(JSON.stringify(matchEntry), 'utf-8')
        matches.push(matchEntry)
        accumulatedBytes += entryBytes
      }
      truncated = true
      break
    }

    matches.push(matchEntry)
    accumulatedBytes += entryBytes
  }

  return {
    path: relPath,
    totalLines,
    matches,
    truncated,
  }
}

/** Execute `builtin:notes.grep` over a local or remote Vault via `ScopedNodeFs`. */
export async function grepVaultNoteWithFs(
  fs: ScopedNodeFs,
  input: GrepNoteInput,
  deps: { redact: (text: string) => string; signal?: AbortSignal },
): Promise<GrepNoteResult> {
  const params = validateGrepParams(input)

  // Mirror `notes.search`: refuse to probe registered secrets via query needles.
  if (params.needles.some((needle) => deps.redact(needle) !== needle)) {
    return {
      path: params.relPath,
      totalLines: 0,
      matches: [],
      truncated: false,
    }
  }

  let read
  try {
    read = await fs.readText(params.relPath, {
      maxBytes: NOTES_MAX_FILE_BYTES,
      signal: deps.signal,
    })
  } catch (err) {
    mapScopedFsNoteError(err, params.relPath)
  }

  return grepNoteContent(params.relPath, read.content, params, deps.redact)
}
