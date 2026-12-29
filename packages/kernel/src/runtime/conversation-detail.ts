import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Conversation, Harness } from '@earendil-works/pi-durable'
import {
  DEFAULT_CONVERSATION_DETAIL_LIMIT,
  MAX_CONVERSATION_DETAIL_CURSOR_LENGTH,
  validateConversationPaginationInput,
  type PluginUiContribution,
  HelmxError,
  isJsonObject, isPlainObject,
  redactJsonValue,
  type ConversationDetail,
  type ConversationDetailOptions,
  type ConversationEntry,
  type ConversationGrepOptions,
  type ConversationGrepResponse,
  type ConversationSummary, type QuietReplyInputs, type QuietReplySource,
} from '@helmx/protocol'
import type { SecretStash } from '../services/index.js'
import { grepConversationEntries } from './conversation-grep.js'
import { assistantTextOfModel, entryModelText, toConversationEntry } from './entries.js'
import { projectPublicEntry, stripEntrySignatures } from './entry-projection.js'
import {
  classifyDescendingEntry, collectHistoryBoundaries, collectRewind, coveredByRewind, historyPages,
  pageNewerEntries, pageVisibleEntries, pageVisibleTurns, TURN_HARD_ENTRY_CAP, type DetailCursor, type RewindInterval,
} from './conversation-pagination.js'
import { getSdkConversation, requireSdkConversation, readSdkEntryPage, scanSdkEntries } from './sdk-ids.js'
import { describeReadingRow, ReadingCache, type Submissions } from './reading-index.js'
import { publicSource, QuietReading } from './quiet-reading.js'
import { ReadingTools } from './reading-tools.js'
import { readConversationPage } from './conversation-reading.js'
import type { HelmxStore } from './store.js'

export const COMPACT_DETAIL_MAX_BYTES = 256 * 1024
export const FULL_DETAIL_MAX_BYTES = 2 * 1024 * 1024
const REWIND_CACHE_MAX_ENTRIES = 256
const FTS_SKIP_KINDS: ReadonlySet<string> = new Set(['pi.system', 'pi.tool-result', 'pi.compaction', 'pi.reset'])

interface HistoryBoundaries { cuts: RewindInterval[]; hasQuiet?: boolean; latestResetEntryId?: number }
interface RewindCacheEntry extends HistoryBoundaries { readonly stateChangeSeq: number; readonly lastEntryId: number }
interface ConversationDetailHost {
  readonly storage: Submissions
  readonly replySource?: (inputs: QuietReplyInputs) => QuietReplySource
  readonly listUi: () => PluginUiContribution[]
  readonly harness: Pick<Harness, 'conversation'>
  readonly store: Pick<HelmxStore, 'rebuildFts'>
  readonly stash: Pick<SecretStash, 'redact'>
  readonly getConversation: (id: number) => ConversationSummary
  readonly activeRunFirstEntryId: (id: number) => number | undefined
  readonly scheduleContextUsage?: (id: number) => void
  readonly ensureContextUsage?: (id: number) => Promise<void>
}

export function helmxInputText(entry: { data?: unknown; model?: ReadonlyArray<unknown> }): string {
  const data = isJsonObject(entry.data) ? entry.data : undefined
  return typeof data?.text === 'string' && data.text !== '' ? data.text : entryModelText(entry)
}

export class ConversationDetailService {
  private readonly readingCache = new ReadingCache()
  private readonly rewindCache = new Map<number, RewindCacheEntry>()

  constructor(private readonly host: ConversationDetailHost) {}

  private redacted<T>(value: T): T {
    return redactJsonValue(value, text => this.host.stash.redact(text), { stripUndefined: 'plain' }) as T
  }

  private putRewindCache(id: number, stateChangeSeq: number, lastEntryId: number, boundaries: HistoryBoundaries): void {
    if (lastEntryId <= 0) return
    if (!this.rewindCache.has(id) && this.rewindCache.size >= REWIND_CACHE_MAX_ENTRIES) {
      const oldest = this.rewindCache.keys().next().value
      if (oldest !== undefined) this.rewindCache.delete(oldest)
    }
    this.rewindCache.set(id, { stateChangeSeq, lastEntryId, ...boundaries })
  }

  private async resolveHistoryBoundaries(
    id: number, summary: ConversationSummary, conversation: Conversation,
  ): Promise<HistoryBoundaries> {
    const lastEntryId = summary.lastEntryId ?? 0
    const cached = lastEntryId > 0 ? this.rewindCache.get(id) : undefined
    if (cached && cached.stateChangeSeq === summary.stateChangeSeq && cached.lastEntryId === lastEntryId) return cached
    const boundaries = await collectHistoryBoundaries(conversation)
    this.putRewindCache(id, summary.stateChangeSeq, lastEntryId, boundaries)
    return boundaries
  }

  async getConversationDetail(
    id: number, options?: ConversationDetailOptions,
  ): Promise<ConversationDetail> {
    const { view = 'full', turns } = validateConversationPaginationInput(options ?? {}, message => {
      throw new HelmxError('validation_error', message, 400)
    })
    if (view === 'summary') throw new HelmxError('validation_error', 'summary is not a timeline view', 400)
    const summary = this.host.getConversation(id)
    const conversation = await requireSdkConversation(this.host.harness, id)
    const anchorId = options?.aroundEntryId
    const sdkCursor = options?.cursor !== undefined ? this.decodeDetailCursor(id, options.cursor) : undefined
    if (sdkCursor?.withinTurn && view !== 'dialogue') throw new HelmxError('validation_error', 'Expected a dialogue cursor', 400)
    if (view === 'dialogue' || view === 'outline' || view === 'process') {
      const tools = new ReadingTools(this.host.listUi())
      const detail = await this.readingCache.read(id, tools, async index => {
        await index.update(conversation, this.host.storage)
        await index.extend(conversation, this.host.storage, options?.fromEntryId ?? anchorId ?? sdkCursor?.after ?? Infinity,
          view === 'outline' ? Infinity : view === 'process' ? 1 : options?.turns ?? 5)
        const current = this.redacted(this.host.getConversation(id))
        const activeRunFirstEntryId = view === 'dialogue' && !current.quiet ? this.host.activeRunFirstEntryId(id) : undefined
        const page = await readConversationPage(index, conversation, current, options!, sdkCursor,
          cursor => this.encodeDetailCursor(id, cursor), text => this.host.stash.redact(text), FULL_DETAIL_MAX_BYTES,
          { describeSource: this.host.replySource, activeRunFirstEntryId })
        await index.checkVisibility(conversation, this.host.getConversation(id).lastEntryId)
        return page
      })
      this.refreshUsage(id)
      return detail
    }
    const limit = turns === undefined ? (options?.limit ?? (view === 'compact' ? DEFAULT_CONVERSATION_DETAIL_LIMIT : 100)) : undefined
    const collectInline = sdkCursor === undefined && anchorId === undefined
    const boundaries: HistoryBoundaries = collectInline ? { cuts: [] } : await this.resolveHistoryBoundaries(id, summary, conversation)
    const older = (cursor: DetailCursor | undefined, entryLimit = limit, turnLimit = turns) => turnLimit !== undefined
      ? pageVisibleTurns(conversation, turnLimit, cursor, boundaries.cuts, collectInline)
      : pageVisibleEntries(conversation, entryLimit!, cursor, boundaries.cuts, collectInline)
    const newer = (after: number, entryLimit = limit ?? TURN_HARD_ENTRY_CAP, turnLimit = turns) =>
      pageNewerEntries(conversation, { after, order: 'ascending' }, boundaries.cuts, { limit: entryLimit, turns: turnLimit })
    let anchorEntry: ConversationEntry | undefined
    if (anchorId !== undefined) {
      const anchor = (await readSdkEntryPage(conversation, anchorId, BACKGROUND_CONTEXT)).items[0]
      if (anchor?.id === anchorId && classifyDescendingEntry(anchor, boundaries.cuts, false) !== 'hidden') {
        anchorEntry = projectPublicEntry(this.redacted(toConversationEntry(anchor)), view)
      }
      if (!anchorEntry) {
        throw new HelmxError('not_found', `entry ${anchorId} is not visible in conversation ${id}`, 404, { conversationId: id, entryId: anchorId })
      }
    }
    const olderCount = Math.floor((limit ?? TURN_HARD_ENTRY_CAP) / 2)
    const [olderPage, newerPage] = await Promise.all([
      anchorEntry !== undefined ? (limit === 1 ? { collected: [], nextCursor: { after: anchorEntry.id, order: 'descending' } }
        : older({ after: anchorEntry.id, order: 'descending' }, olderCount, turns === undefined ? undefined : Math.ceil(turns / 2)))
        : sdkCursor?.order === 'ascending' ? undefined : older(sdkCursor),
      anchorEntry !== undefined ? newer(anchorEntry.id, Math.max(0, (limit ?? TURN_HARD_ENTRY_CAP) - olderCount - 1), turns === undefined ? undefined : Math.ceil(turns / 2))
        : sdkCursor?.order === 'ascending' ? newer(sdkCursor.after) : undefined,
    ])
    if (collectInline) boundaries.hasQuiet = olderPage?.collected.some(raw => raw.kind === 'helmx.input' && isPlainObject(raw.data) && raw.data.quiet === true)
    if (collectInline && olderPage?.nextCursor === undefined && (summary.lastEntryId ?? 0) > 0) {
      const latestResetEntryId = olderPage?.collected.find((raw) => raw.kind === 'pi.reset')?.id
      this.putRewindCache(id, summary.stateChangeSeq, summary.lastEntryId!, { ...boundaries, latestResetEntryId })
    }

    const first = olderPage?.collected.at(-1) ?? anchorEntry ?? newerPage?.collected[0]
    const partial = collectInline && olderPage?.nextCursor && first?.kind !== 'helmx.input' && first?.kind !== 'helmx.rewind'
    const last = newerPage?.collected.at(-1) ?? anchorEntry ?? olderPage?.collected[0]
    const facts = first && last && (boundaries.hasQuiet || partial) ? await this.readingFacts(id, conversation, first.id, last.id) : undefined
    if (anchorEntry) facts?.(anchorEntry)
    this.refreshUsage(id)
    const latestSummary = this.redacted(this.host.getConversation(id))
    const maxBytes = view === 'compact' ? COMPACT_DETAIL_MAX_BYTES : FULL_DETAIL_MAX_BYTES
    const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))
    const oldestCursor = (after: number) => this.encodeDetailCursor(id, { after, order: 'descending' })
    const newestCursor = (after: number) => this.encodeDetailCursor(id, { after, order: 'ascending' })
    const latestResetEntryId = anchorEntry !== undefined ? boundaries.latestResetEntryId : undefined
    const reset = latestResetEntryId !== undefined ? { latestResetEntryId } : {}
    let budget = maxBytes - bytesOf({ ...latestSummary, ...reset, entries: anchorEntry ? [anchorEntry] : [],
      nextCursor: oldestCursor(Number.MAX_SAFE_INTEGER), newerCursor: newestCursor(Number.MAX_SAFE_INTEGER) })
    const tooLarge = () => new HelmxError('conversation_detail_too_large', `Conversation ${id} timeline page exceeds ${maxBytes} bytes`, 413, { conversationId: id, maxBytes })
    if (budget < 0) throw tooLarge()
    const fitPage = (page: typeof olderPage, edge?: number, reserved = 0) => {
      const entries: ConversationEntry[] = []
      for (const raw of page?.collected ?? []) {
        const original = this.redacted(toConversationEntry(raw))
        facts?.(original)
        const entry = projectPublicEntry(original, view)
        if (entry === undefined) continue
        const size = bytesOf(entry) + 1
        if (budget - reserved < size) {
          const after = entries.at(-1)?.id ?? edge
          if (after === undefined) throw tooLarge()
          return { entries, after }
        }
        entries.push(entry)
        budget -= size
      }
      return { entries, after: (page?.nextCursor as DetailCursor | undefined)?.after }
    }
    const left = fitPage(olderPage, anchorEntry?.id, anchorEntry ? Math.floor(budget / 2) : 0)
    const right = fitPage(newerPage, anchorEntry?.id)
    const entries = [...left.entries.reverse(), ...(anchorEntry ? [anchorEntry] : []), ...right.entries]
    const before = left.after ?? (anchorEntry === undefined && sdkCursor?.order === 'ascending' ? entries[0]?.id ?? sdkCursor.after : undefined)
    return { ...latestSummary, ...reset, entries,
      ...(before !== undefined ? { nextCursor: oldestCursor(before) } : {}),
      ...(right.after !== undefined ? { newerCursor: newestCursor(right.after) } : {}),
    }
  }

  // Raw pages keep all records. Resolve their visibility from the same index as dialogue.
  private readingFacts(id: number, conversation: Conversation, first: number, last = first) {
    return this.readingCache.read(id, new ReadingTools(this.host.listUi()), async index => {
      await index.update(conversation, this.host.storage)
      await index.extend(conversation, this.host.storage, first, 1)
      const facts = new Map<number, Pick<ConversationEntry, 'quiet' | 'replySource' | 'readingTurnId'>>()
      for (let i = index.position(first); i < index.rows.length; i++) {
        const row = index.rows[i]!
        if (row.id > last) break
        if (row.hidden) facts.set(row.id, { quiet: true })
        if (row.publishedBy && !row.published) {
          const input = (await readSdkEntryPage(conversation, row.publishedBy)).items[0]
          if (input) facts.set(row.id, { readingTurnId: row.id, replySource: publicSource(this.redacted(toConversationEntry(input)), this.host.replySource) })
        }
      }
      return (entry: ConversationEntry) => Object.assign(entry, facts.get(entry.id))
    })
  }

  private refreshUsage(id: number) {
    if (this.host.scheduleContextUsage) this.host.scheduleContextUsage(id)
    else if (this.host.ensureContextUsage) {
      try { void Promise.resolve(this.host.ensureContextUsage(id)).catch(() => {}) } catch { /* non-fatal */ }
    }
  }

  async getConversationEntry(id: number, entryId: number): Promise<ConversationEntry> {
    if (!Number.isSafeInteger(entryId) || entryId <= 0) {
      throw new HelmxError('validation_error', `entryId must be a positive safe integer (received ${String(entryId)})`, 400, { conversationId: id, entryId })
    }
    const summary = this.host.getConversation(id)
    const conversation = await requireSdkConversation(this.host.harness, id)
    const raw = (await readSdkEntryPage(conversation, entryId, BACKGROUND_CONTEXT)).items[0]
    if (!raw || raw.id !== entryId) {
      throw new HelmxError('not_found', `entry ${entryId} does not exist in conversation ${id}`, 404, { conversationId: id, entryId })
    }
    if (raw.kind === 'pi.system') {
      throw new HelmxError('not_found', `entry ${entryId} is an internal model record (pi.system) and not visible`, 404, { conversationId: id, entryId })
    }
    const { cuts: rewindCuts, hasQuiet } = await this.resolveHistoryBoundaries(id, summary, conversation)
    if (classifyDescendingEntry(raw, rewindCuts, false) === 'hidden') {
      throw new HelmxError('not_found', `entry ${entryId} was hidden by in-place overwrite & resend`, 404, { conversationId: id, entryId })
    }
    const entry = this.redacted(toConversationEntry(raw))
    if (!entry.replySource && hasQuiet) {
      const project = await this.readingFacts(id, conversation, entryId)
      project(entry)
    }
    return stripEntrySignatures(entry)
  }

  grepConversation(options: ConversationGrepOptions, signal?: AbortSignal): Promise<ConversationGrepResponse> {
    return grepConversationEntries(options, async (id, context) => {
      this.host.getConversation(id)
      return requireSdkConversation(this.host.harness, id, context)
    }, (text) => this.host.stash.redact(text), signal)
  }

  encodeDetailCursor(conversationId: number, sdkCursor: Readonly<Record<string, unknown>>): string {
    return Buffer.from(JSON.stringify({ conversationId, cursor: sdkCursor }), 'utf8').toString('base64url')
  }

  decodeDetailCursor(conversationId: number, encoded: string): DetailCursor {
    if (typeof encoded !== 'string' || encoded.length > MAX_CONVERSATION_DETAIL_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
      throw new HelmxError('validation_error', 'cursor must be a bounded base64url string', 400)
    }
    let decoded: unknown
    try { decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) } catch {
      throw new HelmxError('validation_error', 'cursor is not valid base64url JSON', 400)
    }
    if (!isPlainObject(decoded) || decoded['conversationId'] !== conversationId || !isPlainObject(decoded['cursor'])) {
      throw new HelmxError('validation_error', `cursor does not belong to conversation ${conversationId} or has invalid structure`, 400)
    }
    const { after, order, withinTurn } = decoded['cursor']
    if ((withinTurn !== undefined && withinTurn !== true) || typeof after !== 'number' || !Number.isSafeInteger(after) || after < 1 || (order !== 'descending' && order !== 'ascending')) {
      throw new HelmxError('validation_error', 'cursor does not contain a valid timeline position', 400)
    }
    return withinTurn ? { after, order, withinTurn } : { after, order }
  }

  async rebuildFts(listConversationIds: () => Array<{ id: number; title: string }>): Promise<void> {
    await this.host.store.rebuildFts(async (index) => {
      for (const conv of listConversationIds()) {
        const conversation = await getSdkConversation(this.host.harness, conv.id, BACKGROUND_CONTEXT)
        if (!conversation) continue
        const quiet = new QuietReading()
        const tools = new ReadingTools([])
        const rewindCuts: RewindInterval[] = [], indexed: Array<{ id: number; text: string }> = []
        for await (const entries of historyPages(cursor => scanSdkEntries(conversation, 'ascending', 50, cursor))) {
          for (const r of entries) {
            if (r.kind === 'helmx.rewind') {
              quiet.reset()
              collectRewind(r, rewindCuts)
              continue
            }
            if (FTS_SKIP_KINDS.has(r.kind)) continue
            if (quiet.active || (isPlainObject(r.data) && r.data.quiet === true)) {
              if (quiet.visit(await describeReadingRow(r, this.host.storage, tools)).hidden) continue
            } else if (r.kind === 'pi.assistant' && r.model?.some(m => 'helmxQuiet' in m && m.helmxQuiet)) continue
            const id = Number(r.id)
            if (!Number.isSafeInteger(id) || id <= 0) continue
            const text = r.kind === 'helmx.input' ? helmxInputText(r)
              : r.kind === 'pi.assistant' ? assistantTextOfModel(r.model) || entryModelText(r) : entryModelText(r)
            if (text) indexed.push({ id, text })
          }
        }
        for (const item of indexed) {
          if (!coveredByRewind(item.id, rewindCuts)) index(conv.id, item.id, conv.title, this.host.stash.redact(item.text))
        }
      }
    })
  }
}
