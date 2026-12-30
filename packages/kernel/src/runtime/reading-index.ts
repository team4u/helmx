import { setImmediate } from 'node:timers/promises'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Conversation, EntryRecord, Storage, SubmissionId } from '@earendil-works/pi-durable'
import { createKeyedMutex } from '@helmx/env-io'
import { HelmxError, isPlainObject, type InputOrigin } from '@helmx/protocol'
import { isBackgroundInput, publicInputOrigin } from './conversation-mirror.js'
import { classifyDescendingEntry, historyPages, type RewindInterval } from './conversation-pagination.js'
import { textContentOf } from './entries.js'
import { asEntryId, scanSdkEntriesSince } from './sdk-ids.js'
import { QuietReading, stampedSource } from './quiet-reading.js'
import type { ReadingTools } from './reading-tools.js'

const SCAN_BATCH = 48
const CACHE_ROW_LIMIT = 128_000
const CACHE_CONVERSATION_WEIGHT = 1024

export type Submissions = Pick<Storage, 'submissionByRequest' | 'submission'>

// Only identities and presentation facts survive a page read. Text (including excerpts),
// arguments, results and model records stay in the SDK and are redacted at read time.
export interface ReadingRow {
  id: number
  kind: string
  origin?: InputOrigin
  background?: boolean
  quiet?: boolean
  published?: boolean
  publishedBy?: number
  hidden?: boolean
  toolRound?: boolean
  answer?: number
  steeredInto?: number
  pending?: SubmissionId
  reply?: boolean
  failure?: boolean
  text?: boolean
  heading?: boolean
  candidate?: boolean
  tools?: number
  thoughts?: number
  startedAt?: number
  endedAt?: number
}

export interface ReadingTurn { start: number; head: number; end: number }

export async function describeReadingRow(raw: EntryRecord, storage: Submissions, tools: ReadingTools): Promise<ReadingRow> {
  const row: ReadingRow = { id: raw.id, kind: raw.kind }
  const data = isPlainObject(raw.data) ? raw.data : undefined
  if (raw.kind === 'helmx.input' || raw.kind === 'pi.user') {
    row.origin = publicInputOrigin(data?.origin)
    row.quiet = row.origin === 'agent' && data?.quiet === true
    row.background = isBackgroundInput(data)
    if (typeof data?.id === 'string') {
      // Inherited entries belong to the original conversation, even after a fork.
      const sub = await storage.submissionByRequest(raw.conversationId, data.id, BACKGROUND_CONTEXT)
      if (sub?.type === 'input' && sub.entry === raw.id) {
        row.answer = sub.answer
        if (typeof data.steeredInto === 'number' && data.steeredInto < raw.id) row.steeredInto = data.steeredInto
        if (sub.status === 'placed') row.pending = sub.id
      }
    }
  }
  if (raw.kind !== 'pi.assistant' && raw.kind !== 'pi.tool-result') return row
  if (raw.kind === 'pi.assistant' && stampedSource(raw.model)) row.published = true
  describeMessages(row, raw.model, tools)
  return row
}

/** Use the same text, failure, tool and duration rules for the timeline and the durable exchange clock. */
export function replyTime(raw: EntryRecord): number | undefined {
  return describeMessages({ id: raw.id, kind: raw.kind }, raw.model)
}

function describeMessages(row: ReadingRow, model: readonly unknown[] | undefined, tools?: ReadingTools) {
  let touchedAt: number | undefined
  for (const msg of model ?? []) {
    if (!isPlainObject(msg)) continue
    const at = msg.timestamp
    const timed = typeof at === 'number' && Number.isSafeInteger(at) && at >= 0
    if (timed) {
      const duration = typeof msg.durationMs === 'number' && msg.durationMs >= 0 ? Math.round(msg.durationMs) : 0
      row.startedAt ??= msg.role === 'assistant' ? at : Math.max(0, at - duration)
      row.endedAt = msg.role === 'assistant' && Number.isSafeInteger(at + duration) ? at + duration : at
    }
    if (msg.role !== 'assistant') continue
    const failed = msg.stopReason === 'error' || msg.stopReason === 'aborted' || msg.stopReason === 'deferred'
    if (failed) row.failure = true
    let toolRound = msg.stopReason === 'toolUse'
    if (Array.isArray(msg.content)) for (const block of msg.content) {
      if (!isPlainObject(block)) continue
      if (block.type === 'thinking') row.thoughts = (row.thoughts ?? 0) + 1
      if (block.type !== 'toolCall' && block.type !== 'tool_use') continue
      row.tools = (row.tools ?? 0) + 1
      toolRound = true
      if (tools?.match(block)) row.candidate = true
    }
    if (msg.helmxQuiet === true) row.quiet = true
    if (toolRound) row.toolRound = true
    const text = textContentOf(msg.content)
    if (text.trim()) {
      row.text = true
      if (!toolRound && !failed && msg.helmxQuiet !== true) {
        row.reply = true
        if (timed && msg.helmxInternalReply !== true && (msg.stopReason === 'stop' || msg.stopReason === 'length')) {
          touchedAt = Math.max(touchedAt ?? 0, row.endedAt!)
        }
      }
      if (tools && /^ {0,3}#{1,6}\s+\S|^.+\n {0,3}(?:=+|-+)\s*$/m.test(text)) row.heading = true
    }
  }
  return touchedAt
}

function sameExecution(a: ReadingRow, b: ReadingRow) {
  return (a.answer !== undefined && a.answer === b.answer) || (a.pending !== undefined && b.pending !== undefined) ||
    (a.steeredInto ?? a.id) === (b.steeredInto ?? b.id)
}

function group(rows: ReadingRow[], turns: ReadingTurn[], start: number) {
  const quiet = new QuietReading()
  let quietStart = start
  let boundary = start
  for (let i = start; i < rows.length; i++) {
    const row = rows[i]!
    const previous = turns.at(-1)
    const head = previous && rows[previous.head]!
    if (row.origin && row.quiet) quietStart = i
    const result = quiet.visit(row, !!head && !!row.origin && sameExecution(head, row))
    row.hidden = result.hidden
    row.publishedBy = result.publishedBy
    if (row.hidden) continue
    if (row.kind === 'pi.reset') {
      // Tool handoffs reset model context inside a run. A later answer still belongs to its input.
      if (!head || (head.answer ?? 0) < row.id) boundary = i
    }
    if (!row.origin && !row.publishedBy) continue
    if (!row.publishedBy && previous && head && previous.head >= boundary && !head.publishedBy) {
      if (row.background) continue
      if (sameExecution(head, row)) {
        if (head.background) previous.head = i
        continue
      }
    }
    // Keep the causal input inside the same incremental rescan window as its answer.
    const first = !previous ? 0 : row.publishedBy && row.publishedBy !== row.id ? quietStart : boundary > previous.head ? boundary : i
    if (previous) previous.end = first
    turns.push({ start: first, head: i, end: rows.length })
  }
  // Passive writes and a reset with no following question are still navigable.
  if (!turns.length) {
    const head = rows.findIndex(row => !row.hidden)
    if (head >= 0) turns.push({ start: 0, head, end: rows.length })
  }
  if (turns.length) turns.at(-1)!.end = rows.length
}

function lowerBound<T>(array: T[], value: number, key: (item: T) => number): number {
  let left = 0, right = array.length
  while (left < right) {
    const mid = Math.floor((left + right) / 2)
    if (key(array[mid]!) < value) left = mid + 1
    else right = mid
  }
  return left
}

export class ReadingIndex {
  rows: ReadingRow[] = []
  turns: ReadingTurn[] = []
  private readonly cuts: RewindInterval[] = []
  private before?: number
  private complete = false
  private get tail() { return this.rows.at(-1)?.id }
  latestResetEntryId?: number

  constructor(readonly tools: ReadingTools) {}

  position(id: number) {
    const i = lowerBound(this.rows, id, row => row.id)
    if (this.rows[i]?.id !== id) throw new HelmxError('not_found', `Entry ${id} is not visible in this conversation`, 404, { entryId: id })
    return i
  }

  turnOf(position: number) { return lowerBound(this.turns, position + 1, turn => turn.end) }

  async update(conversation: Conversation, storage: Submissions) {
    const tail = this.tail
    if (tail === undefined) return
    const additions: ReadingRow[] = []
    let batches = 0
    for await (const entries of historyPages(cursor => scanSdkEntriesSince(conversation, tail + 1, SCAN_BATCH, cursor))) {
      if (++batches % 8 === 0) await setImmediate()
      for (const raw of entries) {
        if (raw.kind === 'helmx.rewind') {
          // An overwrite can invalidate an arbitrary prefix of the cached window.
          this.rows = []; this.turns = []; this.cuts.length = 0
          this.before = this.latestResetEntryId = undefined
          this.complete = false
          return
        }
        if (raw.kind === 'pi.reset') this.latestResetEntryId = raw.id
        if (raw.kind !== 'pi.system') additions.push(await describeReadingRow(raw, storage, this.tools))
      }
    }
    if (!additions.length) return
    const start = this.turns.pop()?.start ?? 0
    for (let i = start; i < this.rows.length; i++) {
      const row = this.rows[i]!
      if (!row.pending) continue
      const sub = await storage.submission(row.pending, BACKGROUND_CONTEXT)
      if (sub?.status !== 'placed') { row.answer = sub?.answer; row.pending = undefined }
    }
    for (const row of additions) this.rows.push(row)
    group(this.rows, this.turns, start)
  }

  async checkVisibility(conversation: Conversation, lastEntryId: number | undefined) {
    if (!this.tail || (lastEntryId ?? 0) <= this.tail) return
    const appended = await scanSdkEntriesSince(conversation, this.tail + 1, SCAN_BATCH, undefined)
    if (appended.next !== undefined || appended.items.some(row => row.kind === 'helmx.rewind')) {
      throw new HelmxError('conversation_history_changed', 'Conversation history changed during the read. Retry without a cursor.', 409)
    }
  }

  /** Grow from the tail, stopping once the requested page and a preceding head are known.
   * Outline needs the absolute ordinal, so its first read finishes the metadata pass. */
  async extend(conversation: Conversation, storage: Submissions, target: number, count: number) {
    if (this.complete) return
    const offset = lowerBound(this.turns, target, turn => this.rows[turn.head]!.id)
    let needed = count + (target === Infinity ? 1 : 2) - offset
    if (needed <= 0) return
    const earlier: ReadingRow[] = []
    let previous: ReadingRow | undefined
    let batches = 0
    while (!this.complete && needed > 0) {
      if (++batches % 8 === 0) await setImmediate()
      const page = await conversation.entries({ order: 'descending', ...(this.before ? { maxEntryId: asEntryId(this.before - 1) } : {}) }, SCAN_BATCH, undefined, BACKGROUND_CONTEXT)
      for (const raw of page.items) {
        this.before = raw.id
        if (classifyDescendingEntry(raw, this.cuts, true) === 'hidden') continue
        if (raw.kind === 'pi.reset') this.latestResetEntryId ??= raw.id
        const row = await describeReadingRow(raw, storage, this.tools)
        if ((row.published || (row.origin && !row.background)) && row.id < target) {
          if (!previous || !sameExecution(row, previous)) needed--
          previous = row
        }
        earlier.push(row)
      }
      this.complete = page.next === undefined || this.before === 1
    }
    if (!earlier.length) return
    this.rows = earlier.reverse().concat(this.rows)
    this.turns = []
    group(this.rows, this.turns, 0)
  }
}

export class ReadingCache {
  private readonly indexes = new Map<number, ReadingIndex>()
  private readonly locks = createKeyedMutex<number>()

  read<T>(id: number, tools: ReadingTools, fn: (index: ReadingIndex) => Promise<T>): Promise<T> {
    return this.locks.run(id, async () => {
      const cached = this.indexes.get(id)
      this.indexes.delete(id)
      const index = cached?.tools.key === tools.key ? cached : new ReadingIndex(tools)
      const result = await fn(index)
      if (index.rows.length > 0) this.indexes.set(id, index)
      let size = 0
      for (const [key, item] of [...this.indexes].reverse()) {
        size += item.rows.length + CACHE_CONVERSATION_WEIGHT
        // The active conversation is the minimum working set, even for a very long history.
        if (key !== id && size > CACHE_ROW_LIMIT) this.indexes.delete(key)
      }
      return result
    })
  }
}
