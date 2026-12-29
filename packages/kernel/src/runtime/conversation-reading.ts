import { setImmediate } from 'node:timers/promises'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Conversation, EntryRecord } from '@earendil-works/pi-durable'
import {
  agentInputSummary, HelmxError, MAX_CONVERSATION_DETAIL_LIMIT, RECENT_PROCESS_ENTRIES, isPlainObject, omitUndefined, redactJsonValue,
  type QuietReplyInputs, type QuietReplySource, type ConversationDetail, type ConversationDetailOptions, type ConversationEntry,
  type ConversationOutlineItem, type ConversationProcessData, type ConversationSummary,
} from '@helmx/protocol'
import { publicSource } from './quiet-reading.js'
import type { DetailCursor } from './conversation-pagination.js'
import { textContentOf, toConversationEntry } from './entries.js'
import { MAX_PUBLIC_ENTRY_BYTES, projectPublicEntry, stripEntrySignatures } from './entry-projection.js'
import { asEntryId, readSdkEntryPage } from './sdk-ids.js'
import { retainTools } from './reading-tools.js'
import type { ReadingIndex, ReadingRow, ReadingTurn } from './reading-index.js'

type Load = (id: number) => Promise<ConversationEntry>

function textOf(entry: ConversationEntry) {
  if (entry.kind === 'helmx.input' && isPlainObject(entry.data) && typeof entry.data.text === 'string') return entry.data.text
  return (entry.model ?? []).filter(isPlainObject).map(msg => textContentOf(msg.content)).join('\n')
}

function excerpt(text: string, sentence = false) {
  const line = text.trimStart().split(/\r?\n/, 1)[0]!.replace(/^#{1,6}\s+/, '').trim()
  const first = sentence ? line.match(/^.*?(?:[。！？]|[.!?](?=\s|$))/u)?.[0] ?? line : line
  return first.length <= 200 ? first : first.slice(0, 199) + '…'
}

async function outlineItem(index: ReadingIndex, turn: ReadingTurn, ordinal: number, load: Load, query?: string, backwards = false): Promise<ConversationOutlineItem | undefined> {
  const rows = index.rows
  const head = rows[turn.head]!
  if (head.publishedBy) {
    const entry = await load(head.id)
    const text = textOf(entry)
    const question = entry.replySource!.label
    if (query && !question.toLowerCase().includes(query) && !text.toLowerCase().includes(query)) return
    return {
      entryId: head.id, origin: 'agent', turnIndex: ordinal, question, replySource: entry.replySource,
      answerEntryId: head.id, answer: excerpt(text, true), hasChildren: !!head.heading,
      ...omitUndefined({ createdAt: head.startedAt, matchEntryId: query ? head.id : undefined }),
    }
  }
  if (!head.origin || head.hidden) return
  let reply: ReadingRow | undefined, matchEntryId: number | undefined
  if (query) {
    for (let n = 0; n < turn.end - turn.start; n++) {
      const row = rows[backwards ? turn.end - n - 1 : turn.start + n]!
      if (row.hidden || !(row.origin || row.text)) continue
      if (textOf(await load(row.id)).toLowerCase().includes(query)) {
        matchEntryId = row.id
        if (!backwards || row.origin) break
      }
    }
    if (!matchEntryId) return
  }
  let hasChildren = false
  for (let i = turn.start; i < turn.end; i++) {
    const row = rows[i]!
    if (row.hidden) continue
    if (row.reply) {
      if (reply) hasChildren = true
      reply = row
    } else if (i !== turn.head && row.kind !== 'helmx.rewind') hasChildren = true
    if (row.heading || row.thoughts) hasChildren = true
  }
  const input = await load(head.id)
  const data = isPlainObject(input.data) ? input.data : undefined
  const labels = [data?.references, data?.attachments].flatMap(items => Array.isArray(items)
    ? items.filter(isPlainObject).map(item => item.label ?? item.name).filter(value => typeof value === 'string') : [])
  const message = input.model?.[0]
  const createdAt = data?.createdAt ?? (isPlainObject(message) ? message.timestamp : undefined)
  return {
    entryId: head.id, origin: head.origin, turnIndex: ordinal, question: excerpt(agentInputSummary(data) ?? textOf(input)) || excerpt(labels.join(' · ')), hasChildren,
    ...omitUndefined({ matchEntryId, answerEntryId: reply?.id, answer: reply ? excerpt(textOf(await load(reply.id)), true) : undefined,
      createdAt: typeof createdAt === 'number' && Number.isSafeInteger(createdAt) && createdAt >= 0 ? createdAt : undefined }),
  }
}

function body(entry: ConversationEntry): ConversationEntry {
  if (entry.kind === 'helmx.input' && isPlainObject(entry.data) && typeof entry.data.text === 'string') {
    const { model: _model, ...input } = entry
    return input
  }
  if (entry.kind !== 'pi.assistant') return projectPublicEntry(entry)!
  const model = entry.model?.filter(isPlainObject).map(msg => ({ ...msg,
    content: Array.isArray(msg.content) ? msg.content.filter(b => isPlainObject(b) && b.type === 'text') : msg.content,
  }))
  return stripEntrySignatures({ ...entry, model })
}

async function recentProcessTail(rows: readonly ReadingRow[], turn: ReadingTurn, load: Load, activeFirst: number, budget: number) {
  const entries = new Map<number, ConversationEntry>()
  const readingTurnId = rows[turn.head]!.id
  const target = Math.max(turn.start, turn.end - RECENT_PROCESS_ENTRIES)
  // The oldest selected call can cross the target, within a fixed scan and wire budget.
  const floor = Math.max(turn.start, turn.end - 2 * RECENT_PROCESS_ENTRIES)
  let bytes = 0
  let first: number | undefined
  for (let end = turn.end; end > target;) {
    let start = end - 1
    const last = rows[start]!
    if (last.id < activeFirst || last.hidden || last.publishedBy) break
    if (last.kind !== 'pi.assistant' && last.kind !== 'pi.tool-result') { end = start; continue }
    while (start > floor && rows[start]!.kind === 'pi.tool-result') start--
    const call = rows[start]!
    if (call.kind !== 'pi.assistant' || call.id < activeFirst || call.hidden || call.publishedBy) break
    if (call.failure || (!call.thoughts && !call.toolRound)) { end = start; continue }
    const batch: ConversationEntry[] = []
    let size = 0
    for (let i = start; i < end; i++) {
      const row = rows[i]!
      if (row.hidden) break
      const entry = projectPublicEntry({ ...await load(row.id), readingTurnId })!
      // The per-entry hard cap can omit blocks. Let the range count them in that case.
      if (isPlainObject(entry.data) && entry.data.truncated === true) break
      size += Buffer.byteLength(JSON.stringify(entry)) + 1
      if (bytes + size > budget) break
      batch.push(entry)
    }
    if (batch.length !== end - start) break
    for (const entry of batch) entries.set(entry.id, entry)
    first = call.id
    bytes += size
    end = start
  }
  return { entries, first, bytes }
}

async function dialogueTurn(index: ReadingIndex, turn: ReadingTurn, load: Load, maxBytes: number, seek?: number, activeFirst?: number) {
  const entries: ConversationEntry[] = []
  const { rows } = index
  const readingTurnId = rows[turn.head]!.id
  const recent = activeFirst === undefined ? undefined : await recentProcessTail(rows, turn, load, activeFirst,
    Math.min(4 * MAX_PUBLIC_ENTRY_BYTES, Math.floor(maxBytes / 4)))
  let process: ConversationProcessData | undefined
  let kept = new Map<number, ConversationEntry>()
  let size = 0
  let start = turn.start, end = turn.end
  for (let i = turn.start; i < turn.end; i++) {
    const row = rows[i]!
    if (row.hidden) {
      process = undefined
      continue
    }
    const detail = recent?.entries.get(row.id)
    let visibleTools = 0
    if (row.candidate && !detail) {
      const results: ConversationEntry[] = []
      for (let j = i + 1; j < turn.end && rows[j]!.kind === 'pi.tool-result'; j++) results.push(await load(rows[j]!.id))
      const selected = retainTools(index.tools, await load(row.id), results)
      kept = selected.kept
      visibleTools = selected.visibleTools
    }
    const receipt = kept.get(row.id)
    const assistant = row.kind === 'pi.assistant'
    const showBody = assistant ? row.reply || row.failure : row.kind !== 'pi.tool-result'
    let entry = detail ?? receipt ?? (showBody ? body(await load(row.id)) : undefined)
    // Large steers keep their IDs and use the same expandable preview as the live feed.
    if (seek !== undefined && entry && !receipt && !detail) entry = projectPublicEntry(entry, row.origin ? 'compact' : 'full')
    // A turn can have more *visible* records than a page can carry, even after previewing
    // large messages. Keep one slice at a time, without cutting ordinary process runs.
    const fragmentFull = detail
      ? row.id === recent?.first && size + recent.bytes > maxBytes
      : (entry || !process) && size > maxBytes - 2 * MAX_PUBLIC_ENTRY_BYTES - 1024
    if (seek !== undefined && fragmentFull) {
      if (seek < i) { end = i; break }
      start = i
      process = undefined
      entries.length = 0
      size = 0
    }
    const omitted = !entry || (!row.publishedBy && row.thoughts) || (row.tools ?? 0) > visibleTools || (row.toolRound && row.text)
    if (!detail && (omitted || (receipt && process))) {
      if (!process) {
        process = { throughEntryId: row.id, toolCount: 0, thinkingCount: 0 }
        // A mixed response needs one stable ID for both the retained blocks and the process anchor.
        if (entry) entry.process = process
        else entries.push({ id: row.id, readingTurnId, kind: 'helmx.process', data: process })
        // Reserve the maximum serialized size of the evolving summary, including timestamps.
        size += 256
      }
      process.throughEntryId = row.id
      process.toolCount += (row.tools ?? 0) - visibleTools
      process.thinkingCount += row.thoughts ?? 0
      if (row.startedAt !== undefined) process.startedAt ??= row.startedAt
      if (row.endedAt !== undefined) process.endedAt = row.endedAt
    } else process = undefined
    if (entry) {
      entry.readingTurnId = readingTurnId
      entries.push(entry)
      size += Buffer.byteLength(JSON.stringify(entry)) + 1
    }
    if (size > maxBytes) break
  }
  return { entries, size, start, end }
}

/** Keep a call and its contiguous receipt batch together when the hard wire caps permit it. */
async function processPage(index: ReadingIndex, options: ConversationDetailOptions, cursor: DetailCursor | undefined, load: Load, budget: number) {
  const { rows } = index
  const from = index.position(options.fromEntryId!), through = index.position(options.throughEntryId!)
  for (let i = from; i <= through; i++) {
    if (rows[i]!.hidden) throw new HelmxError('not_found', 'Process range contains an internal entry', 404)
  }
  const anchor = options.aroundEntryId !== undefined ? index.position(options.aroundEntryId) : undefined
  const pivot = cursor ? index.position(cursor.after) : undefined
  if (pivot !== undefined && (pivot < from || pivot > through)) throw new HelmxError('validation_error', 'Cursor outside process range', 400)
  const limit = options.limit ?? 50
  let left = anchor ?? (cursor?.order === 'ascending' ? pivot! + 1 : pivot ?? through + 1)
  let right = left
  const entries: ConversationEntry[] = []
  const append = async (forward: boolean, count: number) => {
    while (budget > 0 && entries.length < count && (forward ? right <= through : left > from)) {
      let start = forward ? right : left - 1, end = start + 1
      if (forward && rows[start]!.kind === 'pi.assistant') {
        while (end <= through && rows[end]!.kind === 'pi.tool-result' && end - start < MAX_CONVERSATION_DETAIL_LIMIT) end++
      } else if (!forward) {
        while (start > from && rows[start]!.kind === 'pi.tool-result' && end - start < MAX_CONVERSATION_DETAIL_LIMIT) start--
      }
      if (entries.length && entries.length + end - start > count) break
      const batch: ConversationEntry[] = []
      let size = 0
      for (let i = forward ? start : end - 1; i >= start && i < end; i += forward ? 1 : -1) {
        const entry = projectPublicEntry(await load(rows[i]!.id))!
        const bytes = Buffer.byteLength(JSON.stringify(entry)) + 1
        if (size + bytes > budget) {
          if (entries.length) return
          // A single parallel round can exceed the byte budget. Always include the anchor.
          if (anchor !== undefined && start + batch.length <= anchor) {
            const target = projectPublicEntry(await load(rows[anchor]!.id))!
            if (Buffer.byteLength(JSON.stringify(target)) > budget) return
            left = anchor
            right = anchor + 1
            entries.push(target)
            budget = 0
            return
          }
          break
        }
        batch.push(entry)
        size += bytes
      }
      if (!batch.length) return
      budget -= size
      if (forward) { entries.push(...batch); right += batch.length } else { entries.unshift(...batch.reverse()); left -= batch.length }
    }
  }
  if (anchor !== undefined) {
    while (left > from && rows[left]!.kind === 'pi.tool-result' && anchor - left < MAX_CONVERSATION_DETAIL_LIMIT - 1) left--
    if (rows[left]!.kind === 'pi.tool-result') left = anchor
    right = left
    await append(true, Math.ceil(limit / 2))
    await append(false, limit)
    await append(true, limit)
  } else await append(cursor?.order === 'ascending', limit)
  return { entries, before: left > from ? rows[left]?.id : undefined, after: right <= through ? rows[right - 1]?.id : undefined }
}

export async function readConversationPage(
  index: ReadingIndex, conversation: Conversation, summary: ConversationSummary, options: ConversationDetailOptions,
  cursor: DetailCursor | undefined, encode: (cursor: DetailCursor) => string, redact: (text: string) => string, maxBytes: number,
  { describeSource, activeRunFirstEntryId }: { describeSource?: (inputs: QuietReplyInputs) => QuietReplySource; activeRunFirstEntryId?: number },
): Promise<ConversationDetail> {
  // Search can visit every turn. Keep just one batch of candidate records and yield to live traffic.
  const batch = new Map<number, EntryRecord>()
  let batches = 0
  const load: Load = async id => {
    if (options.q && !batch.has(id)) {
      if (++batches % 8 === 0) await setImmediate()
      batch.clear()
      const ascending = cursor?.order === 'ascending'
      const page = await conversation.entries(ascending
        ? { minEntryId: asEntryId(id), order: 'ascending' }
        : { maxEntryId: asEntryId(id), order: 'descending' }, 48, undefined, BACKGROUND_CONTEXT)
      for (const item of page.items) batch.set(item.id, item)
    }
    const raw = options.q ? batch.get(id) : (await readSdkEntryPage(conversation, id)).items[0]
    if (raw?.id !== id) throw new HelmxError('not_found', `Entry ${id} is not visible`, 404)
    const entry = redactJsonValue(toConversationEntry(raw), redact) as ConversationEntry
    const row = index.rows[index.position(id)]!
    if (row.hidden) entry.quiet = true
    if (row.publishedBy) {
      entry.readingTurnId = id
      entry.replySource ??= publicSource(await load(row.publishedBy), describeSource)
    }
    return entry
  }
  const result = { ...summary, ...omitUndefined({ latestResetEntryId: index.latestResetEntryId }) }
  const page = (entries: ConversationEntry[], before?: number, after?: number, outline?: ConversationOutlineItem[]): ConversationDetail => ({
    ...result, entries, ...omitUndefined({ outline,
      nextCursor: before === undefined ? undefined : encode({ after: before, order: 'descending' }),
      newerCursor: after === undefined ? undefined : encode({ after, order: 'ascending' }),
    }),
  })
  let budget = maxBytes - Buffer.byteLength(JSON.stringify(page([], Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, [])))
  const tooLarge = () => new HelmxError('conversation_detail_too_large', `Conversation ${summary.id} page exceeds ${maxBytes} bytes`, 413)
  if (budget <= 0) throw tooLarge()
  if (options.view === 'process') {
    const { entries, before, after } = await processPage(index, options, cursor, load, budget)
    if ((!entries.length && !cursor) || (options.aroundEntryId && !entries.some(entry => entry.id === options.aroundEntryId))) throw tooLarge()
    return page(entries, before, after)
  }
  const { rows, turns } = index
  const anchor = options.aroundEntryId === undefined ? undefined : index.turnOf(index.position(options.aroundEntryId))
  const pivot = cursor ? index.turnOf(index.position(cursor.after)) : undefined
  const outline = options.view === 'outline' ? [] as ConversationOutlineItem[] : undefined
  const limit = options.turns ?? (outline ? 30 : 5)
  const query = options.q?.trim().toLowerCase()
  const chunks: ConversationEntry[][] = []
  const headId = (i: number) => turns[i] ? rows[turns[i]!.head]!.id : undefined
  let left = anchor ?? (cursor?.order === 'ascending' ? pivot! + 1 : pivot ?? turns.length)
  let right = left
  const count = () => outline?.length ?? chunks.length
  const readTurn = (at: number, seek?: number) => dialogueTurn(index, turns[at]!, load, budget, seek,
    at === turns.length - 1 ? activeRunFirstEntryId : undefined)
  const fragment = async (at: number, seek: number) => {
    const turn = turns[at]!
    const slice = await readTurn(at, seek)
    const part = page(slice.entries, at ? headId(at) : undefined, at + 1 < turns.length ? headId(at) : undefined)
    if (slice.start > turn.start) part.nextCursor = encode({ after: rows[slice.start - 1]!.id, order: 'descending', withinTurn: true })
    if (slice.end < turn.end) part.newerCursor = encode({ after: rows[slice.end]!.id, order: 'ascending', withinTurn: true })
    return part
  }
  if (cursor?.withinTurn) return fragment(pivot!, index.position(cursor.after))
  let oversized: ConversationDetail | undefined
  const append = async (forward: boolean, target: number) => {
    if (oversized) return
    while (forward ? right < turns.length : left > 0) {
      const at = forward ? right : left - 1
      const turn = turns[at]!
      if (outline) {
        const item = await outlineItem(index, turn, at + 1, load, query, cursor?.order !== 'ascending')
        if (item) {
          if (count() >= target) break
          const size = Buffer.byteLength(JSON.stringify(item)) + 1
          if (size > budget) {
            if (!count()) throw tooLarge()
            break
          }
          budget -= size
          if (forward) outline.push(item); else outline.unshift(item)
        }
      } else {
        if (count() >= target) break
        const chunk = await readTurn(at)
        if (chunk.size > budget) {
          if (!count()) oversized = await fragment(at, options.aroundEntryId !== undefined
            ? index.position(options.aroundEntryId) : forward ? turn.start : turn.end - 1)
          break
        }
        budget -= chunk.size
        if (forward) chunks.push(chunk.entries); else chunks.unshift(chunk.entries)
      }
      if (forward) right++; else left--
    }
  }
  if (anchor !== undefined) {
    await append(true, Math.ceil(limit / 2))
    await append(false, limit)
    await append(true, limit)
  } else await append(cursor?.order === 'ascending', limit)
  return oversized ?? page(chunks.flat(), left > 0 ? headId(left) : undefined, right < turns.length ? headId(right - 1) : undefined, outline)
}
