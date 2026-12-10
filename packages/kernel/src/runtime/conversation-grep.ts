/**
 * Single-conversation chronological grep over redacted visible entries.
 *
 * Design invariants:
 * - Zero direct `pi_*` SQL: reads exclusively through `pi-durable` SDK entry pagination (`scanSdkEntries`);
 * - Same visibility contract as `getConversationDetail` / `getConversationEntry`: excludes `pi.system`
 *   and entries covered by closed `helmx.rewind` intervals;
 * - Security-first redaction: every extracted text segment passes through `SecretStash.redact` BEFORE
 *   matching so grep/regex can never act as a secret-probing oracle;
 * - Bounded scan + cursor continuation: scans at most `MAX_GREP_SCAN_ENTRIES` entries per call and
 *   returns an opaque base64url cursor bound to `conversationId` when more entries remain.
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Conversation } from '@earendil-works/pi-durable'
import {
  CONVERSATION_GREP_SCOPES,
  HelmxError,
  isPlainObject,
  type ConversationGrepHit,
  type ConversationGrepOptions,
  type ConversationGrepResponse,
  type ConversationGrepScope,
} from '@helmx/protocol'
import { coveredByRewind, type RewindInterval } from './conversation-rewind.js'
import { entryModelText, type EntryRecordLike } from './entries.js'
import { scanSdkEntries } from './sdk-ids.js'

const DEFAULT_GREP_LIMIT = 20
const MAX_GREP_LIMIT = 100
const MAX_PATTERN_CHARS = 500
const MAX_CURSOR_CHARS = 512
const MAX_GREP_SCAN_ENTRIES = 2_000
const SCAN_PAGE_SIZE = 50
const MAX_SNIPPETS_PER_HIT = 3
const SNIPPET_CONTEXT_BEFORE = 60
const SNIPPET_CONTEXT_AFTER = 120
const MAX_MATCHES_PER_ENTRY = 200

const VALID_SCOPES: ReadonlySet<string> = new Set(CONVERSATION_GREP_SCOPES)
const BACKREFERENCE_RE = /(^|[^\\])\\[1-9]/

interface GrepCursorPayload {
  conversationId: number
  afterEntryId: number
  minEntryId?: number
}

interface ExtractedSegment {
  role: ConversationGrepScope
  toolName?: string
  text: string
}

interface CompiledMatcher {
  findMatches(text: string): Array<{ start: number; end: number }>
}

/** Reject obviously catastrophic regex constructs (backreferences or nested quantifiers) before compiling. */
function assertSafeRegexPattern(pattern: string): void {
  if (BACKREFERENCE_RE.test(pattern)) {
    throw new HelmxError(
      'validation_error',
      'regex backreferences are not allowed in conversations.grep; use a simpler regex or literal matching',
      400,
      { pattern },
    )
  }
  // Track nested group depth and whether any quantifier occurred inside an open group.
  const groupHasQuantifier: boolean[] = []
  let inCharClass = false
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!
    if (ch === '\\') {
      i += 1
      continue
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false
      continue
    }
    if (ch === '[') {
      inCharClass = true
      continue
    }
    if (ch === '(') {
      groupHasQuantifier.push(false)
      continue
    }
    if (ch === ')') {
      const innerHadQuantifier = groupHasQuantifier.pop() ?? false
      const next = pattern[i + 1]
      const groupIsQuantified = next === '+' || next === '*' || next === '{'
      if (innerHadQuantifier && groupIsQuantified) {
        throw new HelmxError(
          'validation_error',
          'nested quantifiers in regex pattern are rejected to prevent backtracking; simplify the pattern or set regex: false',
          400,
          { pattern },
        )
      }
      if ((innerHadQuantifier || groupIsQuantified) && groupHasQuantifier.length > 0) {
        groupHasQuantifier[groupHasQuantifier.length - 1] = true
      }
      continue
    }
    if ((ch === '+' || ch === '*' || ch === '{') && groupHasQuantifier.length > 0) {
      groupHasQuantifier[groupHasQuantifier.length - 1] = true
    }
  }
}

export function compileGrepMatcher(
  pattern: string,
  options: { regex: boolean; ignoreCase: boolean },
): CompiledMatcher {
  if (options.regex) {
    assertSafeRegexPattern(pattern)
    let re: RegExp
    try {
      re = new RegExp(pattern, options.ignoreCase ? 'giu' : 'gu')
    } catch (err) {
      throw new HelmxError(
        'validation_error',
        `invalid regular expression pattern: ${err instanceof Error ? err.message : String(err)}`,
        400,
        { pattern },
      )
    }
    return {
      findMatches(text: string): Array<{ start: number; end: number }> {
        const matches: Array<{ start: number; end: number }> = []
        re.lastIndex = 0
        for (;;) {
          const m = re.exec(text)
          if (m === null) break
          const start = m.index
          const end = start + m[0].length
          matches.push({ start, end: Math.max(end, start + 1) })
          if (matches.length >= MAX_MATCHES_PER_ENTRY) break
          if (m[0].length === 0) {
            re.lastIndex += 1
            if (re.lastIndex > text.length) break
          }
        }
        return matches
      },
    }
  }

  const needle = options.ignoreCase ? pattern.toLowerCase() : pattern
  return {
    findMatches(text: string): Array<{ start: number; end: number }> {
      const haystack = options.ignoreCase ? text.toLowerCase() : text
      const matches: Array<{ start: number; end: number }> = []
      let from = 0
      while (from <= haystack.length - needle.length) {
        const idx = haystack.indexOf(needle, from)
        if (idx === -1) break
        matches.push({ start: idx, end: idx + needle.length })
        if (matches.length >= MAX_MATCHES_PER_ENTRY) break
        from = idx + Math.max(1, needle.length)
      }
      return matches
    },
  }
}

export function parseGrepScopes(raw: string | undefined): Set<ConversationGrepScope> {
  if (raw === undefined) return new Set(CONVERSATION_GREP_SCOPES)
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  if (parts.length === 0) {
    throw new HelmxError(
      'validation_error',
      `scope must include at least one of: ${CONVERSATION_GREP_SCOPES.join(', ')}`,
      400,
      { scope: raw },
    )
  }
  const scopes = new Set<ConversationGrepScope>()
  for (const part of parts) {
    if (!VALID_SCOPES.has(part)) {
      throw new HelmxError(
        'validation_error',
        `invalid grep scope '${part}'; valid values: ${CONVERSATION_GREP_SCOPES.join(', ')}`,
        400,
        { scope: raw, invalid: part },
      )
    }
    scopes.add(part as ConversationGrepScope)
  }
  return scopes
}

function encodeGrepCursor(payload: GrepCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

function decodeGrepCursor(conversationId: number, raw: string): GrepCursorPayload {
  if (raw.length === 0 || raw.length > MAX_CURSOR_CHARS) {
    throw new HelmxError('validation_error', 'grep cursor is empty or exceeds maximum length', 400)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw new HelmxError('validation_error', 'grep cursor is not valid base64url JSON', 400)
  }
  if (!isPlainObject(parsed)) {
    throw new HelmxError('validation_error', 'grep cursor has invalid structure', 400)
  }
  const cid = Number(parsed['conversationId'])
  const afterEntryId = Number(parsed['afterEntryId'])
  const minEntryIdRaw = parsed['minEntryId']
  const minEntryId = minEntryIdRaw === undefined ? undefined : Number(minEntryIdRaw)
  if (
    cid !== conversationId ||
    !Number.isSafeInteger(afterEntryId) ||
    afterEntryId < 0 ||
    (minEntryId !== undefined && (!Number.isSafeInteger(minEntryId) || minEntryId < 0))
  ) {
    throw new HelmxError(
      'validation_error',
      `grep cursor does not belong to conversation ${conversationId} or has invalid structure`,
      400,
    )
  }
  return {
    conversationId: cid,
    afterEntryId,
    ...(minEntryId !== undefined ? { minEntryId } : {}),
  }
}

function stringifyUnknownText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (!isPlainObject(block)) continue
    if (block['type'] === 'text' && typeof block['text'] === 'string' && block['text'] !== '') {
      parts.push(block['text'])
    }
  }
  return parts.join('\n')
}

export function extractGrepSegments(record: EntryRecordLike): ExtractedSegment[] {
  const kind = record.kind
  if (kind === 'pi.system' || kind === 'helmx.rewind' || kind === 'pi.reset') {
    return []
  }
  if (kind === 'helmx.input' || kind === 'pi.user') {
    const dataText =
      isPlainObject(record.data) && typeof record.data['text'] === 'string' && record.data['text'] !== ''
        ? record.data['text']
        : entryModelText(record)
    return dataText !== '' ? [{ role: 'user', text: dataText }] : []
  }
  if (kind === 'pi.compaction') {
    const summaryText = entryModelText(record)
    return summaryText !== '' ? [{ role: 'assistant', text: summaryText }] : []
  }

  const out: ExtractedSegment[] = []
  if (Array.isArray(record.model)) {
    for (const msg of record.model) {
      if (!isPlainObject(msg)) continue
      const msgRole = msg['role']
      if (msgRole === 'user') {
        const text = extractContentText(msg['content'])
        if (text !== '') out.push({ role: 'user', text })
        continue
      }
      if (msgRole === 'toolResult') {
        const toolName = typeof msg['toolName'] === 'string' && msg['toolName'] !== '' ? msg['toolName'] : undefined
        const text = extractContentText(msg['content']) || stringifyUnknownText(msg['content'])
        if (text !== '') {
          out.push({ role: 'tool', ...(toolName !== undefined ? { toolName } : {}), text })
        }
        continue
      }
      if (msgRole === 'assistant') {
        const content = msg['content']
        if (typeof content === 'string' && content !== '') {
          out.push({ role: 'assistant', text: content })
          continue
        }
        if (!Array.isArray(content)) continue
        for (const block of content) {
          if (!isPlainObject(block)) continue
          const blockType = block['type']
          if (blockType === 'text' && typeof block['text'] === 'string' && block['text'] !== '') {
            out.push({ role: 'assistant', text: block['text'] })
          } else if (blockType === 'thinking' && typeof block['thinking'] === 'string' && block['thinking'] !== '') {
            out.push({ role: 'thinking', text: block['thinking'] })
          } else if (blockType === 'toolCall') {
            const toolName = typeof block['name'] === 'string' && block['name'] !== '' ? block['name'] : undefined
            const argsText = stringifyUnknownText(block['arguments'])
            const combined = toolName !== undefined ? (argsText !== '' ? `${toolName} ${argsText}` : toolName) : argsText
            if (combined !== '') {
              out.push({ role: 'tool', ...(toolName !== undefined ? { toolName } : {}), text: combined })
            }
          }
        }
      }
    }
  }
  return out
}

function buildSnippet(text: string, start: number, end: number): string {
  const sliceStart = Math.max(0, start - SNIPPET_CONTEXT_BEFORE)
  const sliceEnd = Math.min(text.length, end + SNIPPET_CONTEXT_AFTER)
  const prefix = sliceStart > 0 ? '…' : ''
  const suffix = sliceEnd < text.length ? '…' : ''
  const raw = text.slice(sliceStart, sliceEnd).replace(/\s+/g, ' ').trim()
  return `${prefix}${raw}${suffix}`
}

async function findLatestResetEntryId(
  conversation: Conversation,
  rewindCuts: readonly RewindInterval[],
): Promise<number> {
  let cursor: unknown = undefined
  for (;;) {
    const page = await scanSdkEntries(conversation, 'descending', SCAN_PAGE_SIZE, cursor, BACKGROUND_CONTEXT)
    for (const record of page.items) {
      const id = Number(record.id)
      if (!Number.isSafeInteger(id) || id <= 0) continue
      if (record.kind === 'pi.reset' && !coveredByRewind(id, rewindCuts)) {
        return id
      }
    }
    if (!page.next) return 0
    cursor = page.next
  }
}

export async function grepConversationEntries(params: {
  conversationId: number
  conversation: Conversation
  rewindCuts: readonly RewindInterval[]
  options: ConversationGrepOptions
  redact: (text: string) => string
}): Promise<ConversationGrepResponse> {
  const { conversationId, conversation, rewindCuts, options, redact } = params
  if (typeof options.pattern !== 'string' || options.pattern.length === 0 || options.pattern.length > MAX_PATTERN_CHARS) {
    throw new HelmxError(
      'validation_error',
      `pattern must be a string between 1 and ${MAX_PATTERN_CHARS} characters`,
      400,
    )
  }
  const regex = options.regex === true
  const ignoreCase = options.ignoreCase !== false
  const afterResetOnly = options.afterResetOnly === true
  const limit = options.limit ?? DEFAULT_GREP_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_GREP_LIMIT) {
    throw new HelmxError('validation_error', `limit must be an integer between 1 and ${MAX_GREP_LIMIT}`, 400, {
      limit,
    })
  }
  const allowedScopes = parseGrepScopes(options.scope)
  const matcher = compileGrepMatcher(options.pattern, { regex, ignoreCase })

  const decodedCursor =
    options.cursor !== undefined ? decodeGrepCursor(conversationId, options.cursor) : undefined
  const minEntryId =
    decodedCursor?.minEntryId ??
    (afterResetOnly ? await findLatestResetEntryId(conversation, rewindCuts) : 0)
  const afterEntryId = Math.max(decodedCursor?.afterEntryId ?? 0, minEntryId)

  const hits: ConversationGrepHit[] = []
  let scannedEntries = 0
  let lastProcessedEntryId = afterEntryId
  let hitBudgetReached = false
  let scanCapReached = false
  let sdkHasMore = false

  let sdkCursor: unknown = undefined
  outer: for (;;) {
    const page = await scanSdkEntries(conversation, 'ascending', SCAN_PAGE_SIZE, sdkCursor, BACKGROUND_CONTEXT)
    const items = page.items
    for (let i = 0; i < items.length; i += 1) {
      const record = items[i]!
      const entryId = Number(record.id)
      if (!Number.isSafeInteger(entryId) || entryId <= 0) continue
      if (entryId <= afterEntryId) continue
      if (record.kind === 'pi.system' || record.kind === 'helmx.rewind' || record.kind === 'pi.reset') {
        lastProcessedEntryId = entryId
        continue
      }
      if (coveredByRewind(entryId, rewindCuts)) {
        lastProcessedEntryId = entryId
        continue
      }

      if (scannedEntries >= MAX_GREP_SCAN_ENTRIES) {
        scanCapReached = true
        sdkHasMore = true
        break outer
      }
      scannedEntries += 1

      const segments = extractGrepSegments(record).filter((seg) => allowedScopes.has(seg.role))
      let totalMatches = 0
      const snippets: string[] = []
      let matchedRole: ConversationGrepScope | undefined
      let matchedToolName: string | undefined

      for (const seg of segments) {
        const safeText = redact(seg.text)
        const matches = matcher.findMatches(safeText)
        if (matches.length === 0) continue
        if (matchedRole === undefined) {
          matchedRole = seg.role
          matchedToolName = seg.toolName
        } else if (matchedToolName === undefined && seg.toolName !== undefined) {
          matchedToolName = seg.toolName
        }
        totalMatches += matches.length
        for (const m of matches) {
          if (snippets.length >= MAX_SNIPPETS_PER_HIT) break
          snippets.push(buildSnippet(safeText, m.start, m.end))
        }
      }

      if (totalMatches > 0 && matchedRole !== undefined) {
        if (hits.length >= limit) {
          hitBudgetReached = true
          sdkHasMore = true
          break outer
        }
        hits.push({
          entryId,
          kind: record.kind,
          role: matchedRole,
          ...(matchedToolName !== undefined ? { toolName: matchedToolName } : {}),
          matchCount: totalMatches,
          snippets,
        })
      }

      lastProcessedEntryId = entryId
    }

    if (!page.next) {
      sdkHasMore = false
      break
    }
    sdkCursor = page.next
  }

  const hasMore = hitBudgetReached || scanCapReached || sdkHasMore
  return {
    conversationId,
    hits,
    hasMore,
    ...(hasMore
      ? {
          nextCursor: encodeGrepCursor({
            conversationId,
            afterEntryId: lastProcessedEntryId,
            ...(minEntryId > 0 ? { minEntryId } : {}),
          }),
        }
      : {}),
    scannedEntries,
  }
}
