import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal, type Context } from '@earendil-works/chord/context'
import type { Conversation, Cursor } from '@earendil-works/pi-durable'
import {
  HelmxError,
  REQUEST_SCHEMAS,
  isPlainObject,
  validateOrThrow,
  type ConversationGrepHit,
  type ConversationGrepOptions,
  type ConversationGrepResponse,
  type ConversationGrepRole,
} from '@helmx/protocol'
import { coveredByRewind, rewindIntervalOf, type RewindInterval } from './conversation-service/input-rewind.js'
import { entryModelText, textContentOf, type EntryRecordLike } from './entries.js'
import { asEntryId, scanSdkEntries } from './sdk-ids.js'

const DEFAULT_GREP_LIMIT = 20
const MAX_GREP_SCAN_ENTRIES = 2_000
const SCAN_PAGE_SIZE = 50
const SUMMARY_LENGTH = 240
const DEFAULT_ROLES: readonly ConversationGrepRole[] = ['user', 'assistant', 'tool']
const cursorKey = randomBytes(32)

type GrepEvent = Omit<ConversationGrepHit, 'conversationId' | 'entryId' | 'kind' | 'summary'> & { text: string }
interface ScanPosition {
  tail: number
  maxEntryId: number
  eventOffset?: number
  rewind?: RewindInterval
}
interface GrepCursor { index: number; position?: ScanPosition }

function cursorSignature(query: string, payload: string): Buffer {
  return createHmac('sha256', cursorKey).update(query).update('\0').update(payload).digest()
}

function decodeCursor(query: string, cursor: string): GrepCursor {
  const parts = /^([\w-]+)\.([\w-]{43})$/.exec(cursor)
  if (parts) {
    const payload = parts[1]!, signature = parts[2]!
    if (timingSafeEqual(cursorSignature(query, payload), Buffer.from(signature, 'base64url'))) {
      return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as GrepCursor
    }
  }
  throw new HelmxError('validation_error', 'Invalid grep cursor for this query. Start again without a cursor.', 400)
}

const stringField = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined

function toolErrorCode(record: EntryRecordLike, message: Record<string, unknown>): string | undefined {
  const diagnostics = isPlainObject(record.data) ? record.data['diagnostics'] : undefined
  if (Array.isArray(diagnostics)) {
    for (const diagnostic of diagnostics) {
      if (!isPlainObject(diagnostic) || diagnostic['severity'] !== 'error') continue
      const code = stringField(diagnostic['code'])
      if (code !== undefined) return code
    }
  }
  const details = message['details']
  if (!isPlainObject(details)) return undefined
  const error = details['error']
  return stringField(details['errorCode']) ?? (isPlainObject(error) ? stringField(error['code']) : undefined)
}

function* grepEvents(record: EntryRecordLike): Generator<GrepEvent> {
  if (record.kind === 'helmx.input' || record.kind === 'pi.user' || record.kind === 'pi.compaction') {
    const input = isPlainObject(record.data) && record.kind !== 'pi.compaction' ? stringField(record.data['text']) : undefined
    const text = input ?? entryModelText(record)
    if (text) yield { role: record.kind === 'pi.compaction' ? 'assistant' : 'user', text }
    return
  }
  for (const message of record.model ?? []) {
    if (!isPlainObject(message)) continue
    switch (message['role']) {
      case 'user': {
        const text = textContentOf(message['content'])
        if (text) yield { role: 'user', text }
        break
      }
      case 'toolResult': {
        const toolName = stringField(message['toolName'])
        const toolCallId = stringField(message['toolCallId'])
        const isError = typeof message['isError'] === 'boolean' ? message['isError'] : undefined
        const errorCode = isError === true ? toolErrorCode(record, message) : undefined
        const duration = message['durationMs']
        yield {
          role: 'tool', phase: 'result', text: textContentOf(message['content']),
          ...(toolName !== undefined ? { toolName } : {}),
          ...(toolCallId !== undefined ? { toolCallId } : {}),
          ...(isError !== undefined ? { isError } : {}),
          ...(errorCode !== undefined ? { errorCode } : {}),
          ...(typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 ? { durationMs: duration } : {}),
        }
        break
      }
      case 'assistant': {
        const content = message['content']
        if (typeof content === 'string' && content) yield { role: 'assistant', text: content }
        if (!Array.isArray(content)) break
        for (const block of content) {
          if (!isPlainObject(block)) continue
          if (block['type'] === 'text' && typeof block['text'] === 'string' && block['text']) yield { role: 'assistant', text: block['text'] }
          if (block['type'] === 'thinking' && typeof block['thinking'] === 'string' && block['thinking']) yield { role: 'thinking', text: block['thinking'] }
          if (block['type'] !== 'toolCall') continue
          const toolName = stringField(block['name'])
          const toolCallId = stringField(block['id'])
          yield {
            role: 'tool', phase: 'call', text: JSON.stringify(block['arguments']) ?? '',
            ...(toolName !== undefined ? { toolName } : {}),
            ...(toolCallId !== undefined ? { toolCallId } : {}),
          }
        }
        break
      }
    }
  }
}

function summarize(text: string, matchAt: number, patternLength: number): string {
  const start = Math.max(0, matchAt - 60)
  const end = Math.min(text.length, start + Math.max(SUMMARY_LENGTH, 60 + patternLength))
  return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${end < text.length ? '…' : ''}`
}

export async function grepConversationEntries(
  options: ConversationGrepOptions,
  load: (id: number, context: Context) => Promise<Pick<Conversation, 'entries'>>,
  redact: (text: string) => string,
  signal?: AbortSignal,
): Promise<ConversationGrepResponse> {
  validateOrThrow(REQUEST_SCHEMAS.conversationGrep, options, 'Invalid conversations.grep input')
  signal?.throwIfAborted()
  const { conversationIds, toolName, toolCallId, toolPhase, isError, afterResetOnly, cursor } = options
  if (conversationIds === undefined) {
    throw new HelmxError('validation_error', 'Pass conversationIds when calling conversations.grep outside a conversation', 400)
  }
  const roles = [...(options.roles ?? DEFAULT_ROLES)].sort()
  const needle = options.pattern?.toLowerCase()
  const limit = options.limit ?? DEFAULT_GREP_LIMIT
  const query = JSON.stringify([conversationIds, options.pattern, roles, toolName, toolCallId, toolPhase, isError, afterResetOnly === true])
  const resume = cursor === undefined ? { index: 0 } : decodeCursor(query, cursor)
  const context = signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT)
  const conversations = await awaitWithContext(Promise.all(conversationIds.map((id) => load(id, context))), context)
  const tails = new Map<number, number>()
  const readTail = async (index: number, expected?: number): Promise<number> => {
    signal?.throwIfAborted()
    const conversation = conversations[index]!
    const page = await awaitWithContext(scanSdkEntries(conversation, 'descending', 1, undefined, context), context)
    const tail = Number(page.items[0]?.id ?? 0)
    if (expected === undefined || tail === expected) return tail
    if (tail > expected) {
      // A bounded check of newer entries keeps the cursor stable across appends without crossing a new rewind/reset.
      const appended = await awaitWithContext(conversation.entries({
        order: 'ascending', minEntryId: asEntryId(expected + 1), maxEntryId: asEntryId(tail),
      }, SCAN_PAGE_SIZE, undefined, context), context)
      if (appended.next === undefined && !appended.items.some(({ kind }) => kind === 'helmx.rewind' || (afterResetOnly && kind === 'pi.reset'))) return tail
    }
    throw new HelmxError('grep_history_changed', 'Conversation history changed during grep. Start again without a cursor.', 409, { conversationId: conversationIds[index] })
  }
  const hits: ConversationGrepHit[] = []
  let scannedEntries = 0
  const finish = async (next?: GrepCursor): Promise<ConversationGrepResponse> => {
    await Promise.all([...tails].map(async ([index, tail]) => tails.set(index, await readTail(index, tail))))
    signal?.throwIfAborted()
    if (next === undefined) return { hits, hasMore: false, scannedEntries }
    if (next.position !== undefined) next.position.tail = tails.get(next.index)!
    const payload = Buffer.from(JSON.stringify(next), 'utf8').toString('base64url')
    return { hits, hasMore: true, scannedEntries, nextCursor: `${payload}.${cursorSignature(query, payload).toString('base64url')}` }
  }
  for (let index = resume.index; index < conversations.length; index += 1) {
    if (scannedEntries === MAX_GREP_SCAN_ENTRIES) return finish({ index })
    const position = index === resume.index ? resume.position : undefined
    const tail = await readTail(index, position?.tail)
    tails.set(index, tail)
    if (tail === 0) continue
    let rewind = position?.rewind
    let sdkCursor: Cursor | undefined
    const maxEntryId = asEntryId(position?.maxEntryId ?? tail)
    scan: for (;;) {
      signal?.throwIfAborted()
      const page = await awaitWithContext(conversations[index]!.entries(
        { order: 'descending', maxEntryId }, Math.min(SCAN_PAGE_SIZE, MAX_GREP_SCAN_ENTRIES - scannedEntries), sdkCursor, context,
      ), context)
      signal?.throwIfAborted()
      for (const record of page.items) {
        scannedEntries += 1
        const entryId = Number(record.id)
        const marker = rewindIntervalOf(record)
        if (marker !== undefined) {
          // A rewind covers through the predecessor of its marker. Nested cuts merge as we scan backwards.
          rewind = rewind && coveredByRewind(entryId, [rewind])
            ? { ...rewind, from: Math.min(rewind.from, marker.from) }
            : marker
        }
        if (record.kind === 'helmx.rewind' || record.kind === 'pi.system' || (rewind && coveredByRewind(entryId, [rewind]))) continue
        if (rewind && entryId < rewind.from) rewind = undefined
        if (record.kind === 'pi.reset') {
          if (afterResetOnly) break scan
          continue
        }
        let offset = 0
        for (const { text, ...event } of grepEvents(record)) {
          const eventOffset = offset++
          if (entryId === position?.maxEntryId && eventOffset < (position.eventOffset ?? 0)) continue
          if (!roles.includes(event.role) || (toolPhase !== undefined && toolPhase !== event.phase) || (isError !== undefined && isError !== event.isError)) continue
          const safeName = event.toolName === undefined ? undefined : redact(event.toolName)
          const safeCallId = event.toolCallId === undefined ? undefined : redact(event.toolCallId)
          if ((toolName !== undefined && toolName !== safeName) || (toolCallId !== undefined && toolCallId !== safeCallId)) continue
          const safeText = redact([event.toolName, text].filter(Boolean).join(' '))
          const matchAt = needle === undefined ? 0 : safeText.toLowerCase().indexOf(needle)
          if (matchAt < 0) continue
          if (hits.length === limit) return finish({ index, position: { tail, maxEntryId: entryId, eventOffset, rewind } })
          const hit: ConversationGrepHit = { conversationId: conversationIds[index]!, entryId, kind: redact(record.kind), role: event.role, summary: summarize(safeText, matchAt, needle?.length ?? 0) }
          if (safeName !== undefined) hit.toolName = safeName
          if (safeCallId !== undefined) hit.toolCallId = safeCallId
          if (event.phase !== undefined) hit.phase = event.phase
          if (event.isError !== undefined) hit.isError = event.isError
          if (event.errorCode !== undefined) hit.errorCode = redact(event.errorCode)
          if (event.durationMs !== undefined) hit.durationMs = event.durationMs
          hits.push(hit)
        }
      }
      if (page.next === undefined) break
      if (scannedEntries === MAX_GREP_SCAN_ENTRIES) {
        return finish({ index, position: { tail, maxEntryId: Number(page.items.at(-1)!.id) - 1, rewind } })
      }
      sdkCursor = page.next
      await yieldToEventLoop()
    }
  }
  return finish()
}
