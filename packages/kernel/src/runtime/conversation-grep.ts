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
import { coveredByRewind, type RewindInterval } from './conversation-service/input-rewind.js'
import { entryModelText, textContentOf, type EntryRecordLike } from './entries.js'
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
const HIDDEN_KINDS: ReadonlySet<string> = new Set(['pi.system', 'helmx.rewind', 'pi.reset'])

interface GrepCursorPayload { conversationId: number; afterEntryId: number; minEntryId?: number }
interface ExtractedSegment { role: ConversationGrepScope; toolName?: string; text: string }
interface CompiledMatcher { findMatches(text: string): Array<{ start: number; end: number }> }

function assertSafeRegexPattern(pattern: string): void {
  if (BACKREFERENCE_RE.test(pattern)) {
    throw new HelmxError('validation_error', 'regex backreferences are not allowed in conversations.grep; use a simpler regex or literal matching', 400, { pattern })
  }
  const groupHasQ: boolean[] = []
  let inClass = false
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!
    if (ch === '\\') { i += 1; continue }
    if (inClass) { if (ch === ']') inClass = false; continue }
    if (ch === '[') { inClass = true; continue }
    if (ch === '(') { groupHasQ.push(false); continue }
    if (ch === ')') {
      const inner = groupHasQ.pop() ?? false
      const next = pattern[i + 1]
      const outer = next === '+' || next === '*' || next === '{'
      if (inner && outer) {
        throw new HelmxError('validation_error', 'nested quantifiers in regex pattern are rejected to prevent backtracking; simplify the pattern or set regex: false', 400, { pattern })
      }
      if ((inner || outer) && groupHasQ.length > 0) groupHasQ[groupHasQ.length - 1] = true
    } else if ((ch === '+' || ch === '*' || ch === '{') && groupHasQ.length > 0) {
      groupHasQ[groupHasQ.length - 1] = true
    }
  }
}

export function compileGrepMatcher(pattern: string, options: { regex: boolean; ignoreCase: boolean }): CompiledMatcher {
  if (options.regex) {
    assertSafeRegexPattern(pattern)
    let re: RegExp
    try { re = new RegExp(pattern, options.ignoreCase ? 'giu' : 'gu') } catch (err) {
      throw new HelmxError('validation_error', `invalid regular expression pattern: ${err instanceof Error ? err.message : String(err)}`, 400, { pattern })
    }
    return {
      findMatches(text) {
        const matches: Array<{ start: number; end: number }> = []
        re.lastIndex = 0
        for (let m = re.exec(text); m !== null; m = re.exec(text)) {
          matches.push({ start: m.index, end: Math.max(m.index + m[0].length, m.index + 1) })
          if (matches.length >= MAX_MATCHES_PER_ENTRY) break
          if (m[0].length === 0 && ++re.lastIndex > text.length) break
        }
        return matches
      },
    }
  }
  const needle = options.ignoreCase ? pattern.toLowerCase() : pattern
  return {
    findMatches(text) {
      const hay = options.ignoreCase ? text.toLowerCase() : text
      const matches: Array<{ start: number; end: number }> = []
      for (let from = 0; from <= hay.length - needle.length; ) {
        const idx = hay.indexOf(needle, from)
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
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean)
  if (parts.length === 0) throw new HelmxError('validation_error', `scope must include at least one of: ${CONVERSATION_GREP_SCOPES.join(', ')}`, 400, { scope: raw })
  const scopes = new Set<ConversationGrepScope>()
  for (const part of parts) {
    if (!VALID_SCOPES.has(part)) throw new HelmxError('validation_error', `invalid grep scope '${part}'; valid values: ${CONVERSATION_GREP_SCOPES.join(', ')}`, 400, { scope: raw, invalid: part })
    scopes.add(part as ConversationGrepScope)
  }
  return scopes
}

function decodeGrepCursor(conversationId: number, raw: string): GrepCursorPayload {
  if (!raw || raw.length > MAX_CURSOR_CHARS) throw new HelmxError('validation_error', 'grep cursor is empty or exceeds maximum length', 400)
  let parsed: unknown
  try { parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) } catch {
    throw new HelmxError('validation_error', 'grep cursor is not valid base64url JSON', 400)
  }
  if (!isPlainObject(parsed)) throw new HelmxError('validation_error', 'grep cursor has invalid structure', 400)
  const cid = Number(parsed['conversationId']), afterEntryId = Number(parsed['afterEntryId'])
  const minEntryId = parsed['minEntryId'] === undefined ? undefined : Number(parsed['minEntryId'])
  if (cid !== conversationId || !Number.isSafeInteger(afterEntryId) || afterEntryId < 0 || (minEntryId !== undefined && (!Number.isSafeInteger(minEntryId) || minEntryId < 0))) {
    throw new HelmxError('validation_error', `grep cursor does not belong to conversation ${conversationId} or has invalid structure`, 400)
  }
  return { conversationId: cid, afterEntryId, ...(minEntryId !== undefined ? { minEntryId } : {}) }
}

const stringifyUnknown = (v: unknown): string => {
  if (typeof v === 'string') return v
  if (v === undefined || v === null) return ''
  try { return JSON.stringify(v) } catch { return '' }
}

export function extractGrepSegments(record: EntryRecordLike): ExtractedSegment[] {
  if (HIDDEN_KINDS.has(record.kind)) return []
  if (record.kind === 'helmx.input' || record.kind === 'pi.user') {
    const t = isPlainObject(record.data) && typeof record.data['text'] === 'string' && record.data['text'] ? record.data['text'] : entryModelText(record)
    return t ? [{ role: 'user', text: t }] : []
  }
  if (record.kind === 'pi.compaction') {
    const t = entryModelText(record)
    return t ? [{ role: 'assistant', text: t }] : []
  }
  const out: ExtractedSegment[] = []
  for (const msg of Array.isArray(record.model) ? record.model : []) {
    if (!isPlainObject(msg)) continue
    const role = msg['role']
    if (role === 'user') {
      const t = textContentOf(msg['content'])
      if (t) out.push({ role: 'user', text: t })
    } else if (role === 'toolResult') {
      const toolName = typeof msg['toolName'] === 'string' && msg['toolName'] ? msg['toolName'] : undefined
      const t = textContentOf(msg['content']) || stringifyUnknown(msg['content'])
      if (t) out.push({ role: 'tool', ...(toolName !== undefined ? { toolName } : {}), text: t })
    } else if (role === 'assistant') {
      const content = msg['content']
      if (typeof content === 'string' && content) { out.push({ role: 'assistant', text: content }); continue }
      if (!Array.isArray(content)) continue
      for (const b of content) {
        if (!isPlainObject(b)) continue
        if (b['type'] === 'text' && typeof b['text'] === 'string' && b['text']) out.push({ role: 'assistant', text: b['text'] })
        else if (b['type'] === 'thinking' && typeof b['thinking'] === 'string' && b['thinking']) out.push({ role: 'thinking', text: b['thinking'] })
        else if (b['type'] === 'toolCall') {
          const toolName = typeof b['name'] === 'string' && b['name'] ? b['name'] : undefined
          const args = stringifyUnknown(b['arguments'])
          const combined = toolName ? (args ? `${toolName} ${args}` : toolName) : args
          if (combined) out.push({ role: 'tool', ...(toolName !== undefined ? { toolName } : {}), text: combined })
        }
      }
    }
  }
  return out
}

function buildSnippet(text: string, start: number, end: number): string {
  const s = Math.max(0, start - SNIPPET_CONTEXT_BEFORE), e = Math.min(text.length, end + SNIPPET_CONTEXT_AFTER)
  return `${s > 0 ? '…' : ''}${text.slice(s, e).replace(/\s+/g, ' ').trim()}${e < text.length ? '…' : ''}`
}

async function findLatestResetEntryId(conversation: Conversation, rewindCuts: readonly RewindInterval[]): Promise<number> {
  for (let cursor: unknown = undefined; ; ) {
    const page = await scanSdkEntries(conversation, 'descending', SCAN_PAGE_SIZE, cursor, BACKGROUND_CONTEXT)
    for (const r of page.items) {
      const id = Number(r.id)
      if (Number.isSafeInteger(id) && id > 0 && r.kind === 'pi.reset' && !coveredByRewind(id, rewindCuts)) return id
    }
    if (!page.next) return 0
    cursor = page.next
  }
}

export async function grepConversationEntries(params: {
  conversationId: number; conversation: Conversation; rewindCuts: readonly RewindInterval[]
  options: ConversationGrepOptions; redact: (text: string) => string
}): Promise<ConversationGrepResponse> {
  const { conversationId, conversation, rewindCuts, options, redact } = params
  if (typeof options.pattern !== 'string' || !options.pattern || options.pattern.length > MAX_PATTERN_CHARS) {
    throw new HelmxError('validation_error', `pattern must be a string between 1 and ${MAX_PATTERN_CHARS} characters`, 400)
  }
  const limit = options.limit ?? DEFAULT_GREP_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_GREP_LIMIT) {
    throw new HelmxError('validation_error', `limit must be an integer between 1 and ${MAX_GREP_LIMIT}`, 400, { limit })
  }
  const allowedScopes = parseGrepScopes(options.scope)
  const matcher = compileGrepMatcher(options.pattern, { regex: options.regex === true, ignoreCase: options.ignoreCase !== false })
  const decodedCursor = options.cursor !== undefined ? decodeGrepCursor(conversationId, options.cursor) : undefined
  const minEntryId = decodedCursor?.minEntryId ?? (options.afterResetOnly === true ? await findLatestResetEntryId(conversation, rewindCuts) : 0)
  const afterEntryId = Math.max(decodedCursor?.afterEntryId ?? 0, minEntryId)

  const hits: ConversationGrepHit[] = []
  let scannedEntries = 0, lastProcessedEntryId = afterEntryId, hitBudgetReached = false, scanCapReached = false, sdkHasMore = false
  let sdkCursor: unknown = undefined
  outer: for (;;) {
    const page = await scanSdkEntries(conversation, 'ascending', SCAN_PAGE_SIZE, sdkCursor, BACKGROUND_CONTEXT)
    for (const record of page.items) {
      const entryId = Number(record.id)
      if (!Number.isSafeInteger(entryId) || entryId <= 0 || entryId <= afterEntryId) continue
      if (HIDDEN_KINDS.has(record.kind) || coveredByRewind(entryId, rewindCuts)) { lastProcessedEntryId = entryId; continue }
      if (scannedEntries >= MAX_GREP_SCAN_ENTRIES) { scanCapReached = true; sdkHasMore = true; break outer }
      scannedEntries += 1

      let totalMatches = 0, matchedRole: ConversationGrepScope | undefined, matchedToolName: string | undefined
      const snippets: string[] = []
      for (const seg of extractGrepSegments(record)) {
        if (!allowedScopes.has(seg.role)) continue
        const safeText = redact(seg.text)
        const matches = matcher.findMatches(safeText)
        if (matches.length === 0) continue
        if (matchedRole === undefined) { matchedRole = seg.role; matchedToolName = seg.toolName }
        else matchedToolName ??= seg.toolName
        totalMatches += matches.length
        for (const m of matches) {
          if (snippets.length >= MAX_SNIPPETS_PER_HIT) break
          snippets.push(buildSnippet(safeText, m.start, m.end))
        }
      }
      if (totalMatches > 0 && matchedRole !== undefined) {
        if (hits.length >= limit) { hitBudgetReached = true; sdkHasMore = true; break outer }
        hits.push({ entryId, kind: record.kind, role: matchedRole, ...(matchedToolName !== undefined ? { toolName: matchedToolName } : {}), matchCount: totalMatches, snippets })
      }
      lastProcessedEntryId = entryId
    }
    if (!page.next) { sdkHasMore = false; break }
    sdkCursor = page.next
  }

  const hasMore = hitBudgetReached || scanCapReached || sdkHasMore
  return {
    conversationId, hits, hasMore, scannedEntries,
    ...(hasMore ? { nextCursor: Buffer.from(JSON.stringify({ conversationId, afterEntryId: lastProcessedEntryId, ...(minEntryId > 0 ? { minEntryId } : {}) }), 'utf8').toString('base64url') } : {}),
  }
}
