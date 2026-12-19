import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Harness } from '@earendil-works/pi-durable'
import {
  DEFAULT_CONVERSATION_DETAIL_LIMIT,
  MAX_CONVERSATION_DETAIL_CURSOR_LENGTH,
  MAX_CONVERSATION_DETAIL_LIMIT,
  MAX_CONVERSATION_DETAIL_TURNS,
  HelmxError,
  isPlainObject,
  redactJsonValue,
  type ConversationDetail,
  type ConversationDetailOptions,
  type ConversationEntry,
  type ConversationGrepOptions,
  type ConversationGrepResponse,
  type ConversationSummary,
} from '@helmx/protocol'
import type { SecretStash } from '../services/index.js'
import { grepConversationEntries } from './conversation-grep.js'
import { assistantTextOfModel, entryModelText, toConversationEntry } from './entries.js'
import { projectPublicEntry, stripEntrySignatures } from './entry-projection.js'
import { coveredByRewind, rewindIntervalOf, type RewindInterval } from './conversation-service/input-rewind.js'
import { classifyDescendingEntry, pageNewerEntries, pageVisibleEntries, pageVisibleTurns, TURN_HARD_ENTRY_CAP, type DetailCursor, type RawDetailEntry } from './conversation-pagination.js'
import { getSdkConversation, readSdkEntryPage, scanSdkEntries } from './sdk-ids.js'
import type { HelmxStore } from './store.js'

export const COMPACT_DETAIL_MAX_BYTES = 256 * 1024
export const FULL_DETAIL_MAX_BYTES = 2 * 1024 * 1024
const REWIND_CACHE_MAX_ENTRIES = 256
const FTS_SKIP_KINDS: ReadonlySet<string> = new Set(['pi.system', 'pi.tool-result', 'pi.compaction', 'pi.reset'])

interface HistoryBoundaries { cuts: RewindInterval[]; latestResetEntryId?: number }
interface RewindCacheEntry extends HistoryBoundaries { readonly stateChangeSeq: number; readonly lastEntryId: number }
interface ConversationDetailHost {
  readonly harness: Harness
  readonly store: HelmxStore
  readonly stash: SecretStash
  readonly getConversation: (id: number) => ConversationSummary
  readonly collectHistoryBoundaries: (conversation: NonNullable<Awaited<ReturnType<Harness['conversation']>>>) => Promise<HistoryBoundaries>
  readonly scheduleContextUsage?: (id: number) => void
  readonly ensureContextUsage?: (id: number) => Promise<void>
}

export function helmxInputText(entry: { data?: unknown; model?: ReadonlyArray<unknown> }): string {
  const data = entry.data !== null && typeof entry.data === 'object' && !Array.isArray(entry.data) ? (entry.data as { text?: unknown }) : undefined
  return typeof data?.text === 'string' && data.text !== '' ? data.text : entryModelText(entry)
}

export class ConversationDetailService {
  private readonly rewindCache = new Map<number, RewindCacheEntry>()

  constructor(private readonly host: ConversationDetailHost) {}

  private putRewindCache(id: number, stateChangeSeq: number, lastEntryId: number, boundaries: HistoryBoundaries): void {
    if (lastEntryId <= 0) return
    if (!this.rewindCache.has(id) && this.rewindCache.size >= REWIND_CACHE_MAX_ENTRIES) {
      const oldest = this.rewindCache.keys().next().value
      if (oldest !== undefined) this.rewindCache.delete(oldest)
    }
    this.rewindCache.set(id, { stateChangeSeq, lastEntryId, ...boundaries })
  }

  private async resolveHistoryBoundaries(
    id: number, summary: ConversationSummary, conversation: NonNullable<Awaited<ReturnType<Harness['conversation']>>>,
  ): Promise<HistoryBoundaries> {
    const lastEntryId = summary.lastEntryId ?? 0
    const cached = lastEntryId > 0 ? this.rewindCache.get(id) : undefined
    if (cached && cached.stateChangeSeq === summary.stateChangeSeq && cached.lastEntryId === lastEntryId) return cached
    const boundaries = await this.host.collectHistoryBoundaries(conversation)
    if (lastEntryId > 0) this.putRewindCache(id, summary.stateChangeSeq, lastEntryId, boundaries)
    return boundaries
  }

  async getConversationDetail(
    id: number, options?: ConversationDetailOptions,
  ): Promise<ConversationDetail> {
    if (options?.view !== undefined && options.view !== 'full' && options.view !== 'compact') {
      throw new HelmxError('validation_error', `view must be 'full' or 'compact' (received ${String(options.view)})`, 400, { view: options.view })
    }
    if (options?.limit !== undefined && options?.turns !== undefined) {
      throw new HelmxError('validation_error', 'limit and turns are mutually exclusive', 400)
    }
    const view = options?.view ?? 'full', turns = options?.turns
    if (turns !== undefined && (!Number.isInteger(turns) || turns < 1 || turns > MAX_CONVERSATION_DETAIL_TURNS)) {
      throw new HelmxError('validation_error', `turns must be an integer between 1 and ${MAX_CONVERSATION_DETAIL_TURNS} (received ${turns})`, 400, { turns })
    }
    const summary = this.host.getConversation(id)
    const limit = turns === undefined ? (options?.limit ?? (view === 'compact' ? DEFAULT_CONVERSATION_DETAIL_LIMIT : 100)) : undefined
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > MAX_CONVERSATION_DETAIL_LIMIT)) {
      throw new HelmxError('validation_error', `limit must be an integer between 1 and ${MAX_CONVERSATION_DETAIL_LIMIT} (received ${limit})`, 400, { limit })
    }
    const conversation = await getSdkConversation(this.host.harness, id, BACKGROUND_CONTEXT)
    if (!conversation) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)

    const anchorId = options?.aroundEntryId
    if (anchorId !== undefined && (!Number.isSafeInteger(anchorId) || anchorId < 1 || options?.cursor !== undefined)) {
      throw new HelmxError('validation_error', 'aroundEntryId must be a positive safe integer and cannot be combined with cursor', 400)
    }
    const sdkCursor = options?.cursor !== undefined ? this.decodeDetailCursor(id, options.cursor) : undefined
    const collectInline = sdkCursor === undefined && anchorId === undefined
    const boundaries: HistoryBoundaries = collectInline ? { cuts: [] } : await this.resolveHistoryBoundaries(id, summary, conversation)
    const older = (cursor: DetailCursor | undefined, entryLimit = limit, turnLimit = turns) => turnLimit !== undefined
      ? pageVisibleTurns(conversation, turnLimit, cursor, boundaries.cuts, collectInline)
      : pageVisibleEntries(conversation, entryLimit!, cursor, boundaries.cuts, collectInline)
    const newer = (after: number, entryLimit = limit ?? TURN_HARD_ENTRY_CAP, turnLimit = turns) =>
      pageNewerEntries(conversation, { after, order: 'ascending' }, boundaries.cuts, { limit: entryLimit, turns: turnLimit })
    let anchor: RawDetailEntry | undefined
    if (anchorId !== undefined) {
      anchor = (await readSdkEntryPage(conversation, anchorId, BACKGROUND_CONTEXT)).items[0]
      if (anchor?.id !== anchorId || classifyDescendingEntry(anchor, boundaries.cuts, false) === 'hidden' || !projectPublicEntry(toConversationEntry(anchor), view)) {
        throw new HelmxError('not_found', `entry ${anchorId} is not visible in conversation ${id}`, 404, { conversationId: id, entryId: anchorId })
      }
    }
    const olderCount = Math.floor((limit ?? TURN_HARD_ENTRY_CAP) / 2)
    const [olderPage, newerPage] = await Promise.all([
      anchor !== undefined ? (limit === 1 ? { collected: [], nextCursor: { after: anchor.id, order: 'descending' } }
        : older({ after: anchor.id, order: 'descending' }, olderCount, turns === undefined ? undefined : Math.ceil(turns / 2)))
        : sdkCursor?.order === 'ascending' ? undefined : older(sdkCursor),
      anchor !== undefined ? newer(anchor.id, Math.max(0, (limit ?? TURN_HARD_ENTRY_CAP) - olderCount - 1), turns === undefined ? undefined : Math.ceil(turns / 2))
        : sdkCursor?.order === 'ascending' ? newer(sdkCursor.after) : undefined,
    ])
    if (collectInline && olderPage?.nextCursor === undefined && (summary.lastEntryId ?? 0) > 0) {
      const latestResetEntryId = olderPage?.collected.find((raw) => raw.kind === 'pi.reset')?.id
      this.putRewindCache(id, summary.stateChangeSeq, summary.lastEntryId!, { cuts: boundaries.cuts, latestResetEntryId })
    }

    if (this.host.scheduleContextUsage) this.host.scheduleContextUsage(id)
    else if (this.host.ensureContextUsage) {
      try { void Promise.resolve(this.host.ensureContextUsage(id)).catch(() => {}) } catch { /* non-fatal */ }
    }

    const latestSummary = { ...summary, ...this.host.getConversation(id) }
    const maxBytes = view === 'compact' ? COMPACT_DETAIL_MAX_BYTES : FULL_DETAIL_MAX_BYTES
    const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(
      redactJsonValue(value, (text) => this.host.stash.redact(text), { stripUndefined: 'plain' }),
    ))
    const oldestCursor = (after: number) => this.encodeDetailCursor(id, { after, order: 'descending' })
    const newestCursor = (after: number) => this.encodeDetailCursor(id, { after, order: 'ascending' })
    const latestResetEntryId = anchor !== undefined ? boundaries.latestResetEntryId : undefined
    const reset = latestResetEntryId !== undefined ? { latestResetEntryId } : {}
    const anchorEntry = anchor !== undefined ? projectPublicEntry(toConversationEntry(anchor), view)! : undefined
    let budget = maxBytes - bytesOf({ ...latestSummary, ...reset, entries: anchorEntry ? [anchorEntry] : [],
      nextCursor: oldestCursor(Number.MAX_SAFE_INTEGER), newerCursor: newestCursor(Number.MAX_SAFE_INTEGER) })
    const tooLarge = () => new HelmxError('conversation_detail_too_large', `Conversation ${id} timeline page exceeds ${maxBytes} bytes`, 413, { conversationId: id, maxBytes })
    if (budget < 0) throw tooLarge()
    const fitPage = (page: typeof olderPage, edge?: number, reserved = 0) => {
      const entries: ConversationEntry[] = []
      for (const raw of page?.collected ?? []) {
        const entry = projectPublicEntry(toConversationEntry(raw), view)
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
    const left = fitPage(olderPage, anchor?.id, anchor ? Math.floor(budget / 2) : 0)
    const right = fitPage(newerPage, anchor?.id)
    const entries = [...left.entries.reverse(), ...(anchorEntry ? [anchorEntry] : []), ...right.entries]
    const before = left.after ?? (anchor === undefined && sdkCursor?.order === 'ascending' ? entries[0]?.id ?? sdkCursor.after : undefined)
    return { ...latestSummary, ...reset, entries,
      ...(before !== undefined ? { nextCursor: oldestCursor(before) } : {}),
      ...(right.after !== undefined ? { newerCursor: newestCursor(right.after) } : {}),
    }
  }

  async getConversationEntry(id: number, entryId: number): Promise<ConversationEntry> {
    if (!Number.isSafeInteger(entryId) || entryId <= 0) {
      throw new HelmxError('validation_error', `entryId must be a positive safe integer (received ${String(entryId)})`, 400, { conversationId: id, entryId })
    }
    const summary = this.host.getConversation(id)
    const conversation = await getSdkConversation(this.host.harness, id, BACKGROUND_CONTEXT)
    if (!conversation) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
    const raw = (await readSdkEntryPage(conversation, entryId, BACKGROUND_CONTEXT)).items[0]
    if (!raw || raw.id !== entryId) {
      throw new HelmxError('not_found', `entry ${entryId} does not exist in conversation ${id}`, 404, { conversationId: id, entryId })
    }
    if (raw.kind === 'pi.system') {
      throw new HelmxError('not_found', `entry ${entryId} is an internal model record (pi.system) and not visible`, 404, { conversationId: id, entryId })
    }
    const { cuts: rewindCuts } = await this.resolveHistoryBoundaries(id, summary, conversation)
    if (raw.kind !== 'helmx.rewind' && coveredByRewind(entryId, rewindCuts)) {
      throw new HelmxError('not_found', `entry ${entryId} was hidden by in-place overwrite & resend`, 404, { conversationId: id, entryId })
    }
    return stripEntrySignatures(toConversationEntry(raw))
  }

  grepConversation(options: ConversationGrepOptions, signal?: AbortSignal): Promise<ConversationGrepResponse> {
    return grepConversationEntries(options, async (id, context) => {
      this.host.getConversation(id)
      const conversation = await getSdkConversation(this.host.harness, id, context)
      if (!conversation) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
      return conversation
    }, (text) => this.host.stash.redact(text), signal)
  }

  encodeDetailCursor(conversationId: number, sdkCursor: Readonly<Record<string, unknown>>): string {
    return Buffer.from(JSON.stringify({ conversationId, cursor: sdkCursor }), 'utf8').toString('base64url')
  }

  decodeDetailCursor(conversationId: number, encoded: string): DetailCursor {
    if (encoded.length > MAX_CONVERSATION_DETAIL_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
      throw new HelmxError('validation_error', 'cursor must be a bounded base64url string', 400)
    }
    let decoded: unknown
    try { decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) } catch {
      throw new HelmxError('validation_error', 'cursor is not valid base64url JSON', 400)
    }
    if (!isPlainObject(decoded) || decoded['conversationId'] !== conversationId || !isPlainObject(decoded['cursor'])) {
      throw new HelmxError('validation_error', `cursor does not belong to conversation ${conversationId} or has invalid structure`, 400)
    }
    const { after, order } = decoded['cursor']
    if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < 1 || (order !== 'descending' && order !== 'ascending')) {
      throw new HelmxError('validation_error', 'cursor does not contain a valid timeline position', 400)
    }
    return { after, order }
  }

  async rebuildFts(listConversationIds: () => Array<{ id: number; title: string }>): Promise<void> {
    await this.host.store.rebuildFts(async (index) => {
      for (const conv of listConversationIds()) {
        const conversation = await getSdkConversation(this.host.harness, conv.id, BACKGROUND_CONTEXT)
        if (!conversation) continue
        const rewindCuts: RewindInterval[] = [], indexed: Array<{ id: number; text: string }> = []
        for (let cursor: unknown = undefined; ; ) {
          const page = await scanSdkEntries(conversation, 'ascending', 50, cursor, BACKGROUND_CONTEXT)
          for (const r of page.items) {
            if (r.kind === 'helmx.rewind') { const iv = rewindIntervalOf(r); if (iv) rewindCuts.push(iv); continue }
            if (FTS_SKIP_KINDS.has(r.kind)) continue
            const id = Number(r.id)
            if (!Number.isSafeInteger(id) || id <= 0) continue
            const text = r.kind === 'helmx.input' ? helmxInputText(r)
              : r.kind === 'pi.assistant' ? assistantTextOfModel(r.model) || entryModelText(r) : entryModelText(r)
            if (text) indexed.push({ id, text })
          }
          if (!page.next) break
          cursor = page.next
        }
        for (const item of indexed) {
          if (!coveredByRewind(item.id, rewindCuts)) index(conv.id, item.id, conv.title, this.host.stash.redact(item.text))
        }
      }
    })
  }
}
