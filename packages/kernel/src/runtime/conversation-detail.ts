import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Harness } from '@earendil-works/pi-durable'
import {
  HelmxError,
  type ConversationDetail,
  type ConversationEntry,
  type ConversationGrepOptions,
  type ConversationGrepResponse,
  type ConversationSummary,
} from '@helmx/protocol'
import type { SecretStash } from '../services/index.js'
import { grepConversationEntries } from './conversation-grep.js'
import { assistantTextOfModel, entryModelText, toConversationEntry } from './entries.js'
import { projectCompactDetailEntry, projectDetailEntry, stripEntrySignatures } from './entry-projection.js'
import { coveredByRewind, rewindIntervalOf, type RewindInterval } from './conversation-service/input-rewind.js'
import { pageVisibleEntries, pageVisibleTurns } from './conversation-pagination.js'
import { getSdkConversation, readSdkEntryPage, scanSdkEntries } from './sdk-ids.js'
import type { HelmxStore } from './store.js'

const DETAIL_CURSOR_MAX_LENGTH = 2048
const REWIND_CACHE_MAX_ENTRIES = 256
const FTS_SKIP_KINDS: ReadonlySet<string> = new Set(['pi.system', 'pi.tool-result', 'pi.compaction', 'pi.reset'])
export const MAX_PAGE_TURNS = 50

interface RewindCacheEntry { readonly stateChangeSeq: number; readonly lastEntryId: number; readonly cuts: RewindInterval[] }
interface ConversationDetailHost {
  readonly harness: Harness
  readonly store: HelmxStore
  readonly stash: SecretStash
  readonly getConversation: (id: number) => ConversationSummary
  readonly collectRewindIntervals: (conversation: NonNullable<Awaited<ReturnType<Harness['conversation']>>>) => Promise<RewindInterval[]>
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

  private putRewindCache(id: number, stateChangeSeq: number, lastEntryId: number, cuts: RewindInterval[]): void {
    if (lastEntryId <= 0) return
    if (!this.rewindCache.has(id) && this.rewindCache.size >= REWIND_CACHE_MAX_ENTRIES) {
      const oldest = this.rewindCache.keys().next().value
      if (oldest !== undefined) this.rewindCache.delete(oldest)
    }
    this.rewindCache.set(id, { stateChangeSeq, lastEntryId, cuts })
  }

  private async resolveRewindIntervals(
    id: number, summary: ConversationSummary, conversation: NonNullable<Awaited<ReturnType<Harness['conversation']>>>,
  ): Promise<RewindInterval[]> {
    const lastEntryId = summary.lastEntryId ?? 0
    const cached = lastEntryId > 0 ? this.rewindCache.get(id) : undefined
    if (cached && cached.stateChangeSeq === summary.stateChangeSeq && cached.lastEntryId === lastEntryId) return cached.cuts
    const cuts = await this.host.collectRewindIntervals(conversation)
    if (lastEntryId > 0) this.putRewindCache(id, summary.stateChangeSeq, lastEntryId, cuts)
    return cuts
  }

  async getConversationDetail(
    id: number, options?: { limit?: number; turns?: number; cursor?: string; view?: 'full' | 'compact' },
  ): Promise<ConversationDetail> {
    if (options?.view !== undefined && options.view !== 'full' && options.view !== 'compact') {
      throw new HelmxError('validation_error', `view must be 'full' or 'compact' (received ${String(options.view)})`, 400, { view: options.view })
    }
    if (options?.limit !== undefined && options?.turns !== undefined) {
      throw new HelmxError('validation_error', 'limit and turns are mutually exclusive', 400)
    }
    const view = options?.view ?? 'full', turns = options?.turns
    if (turns !== undefined && (!Number.isInteger(turns) || turns < 1 || turns > MAX_PAGE_TURNS)) {
      throw new HelmxError('validation_error', `turns must be an integer between 1 and ${MAX_PAGE_TURNS} (received ${turns})`, 400, { turns })
    }
    const summary = this.host.getConversation(id)
    const limit = turns === undefined ? (options?.limit ?? 100) : undefined
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) {
      throw new HelmxError('validation_error', `limit must be an integer between 1 and 500 (received ${limit})`, 400, { limit })
    }
    const conversation = await getSdkConversation(this.host.harness, id, BACKGROUND_CONTEXT)
    if (!conversation) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)

    const sdkCursor = options?.cursor !== undefined ? this.decodeDetailCursor(id, options.cursor) : undefined
    const collectInline = sdkCursor === undefined
    const rewindCuts = collectInline ? [] : await this.resolveRewindIntervals(id, summary, conversation)
    const { collected, nextCursor } = turns !== undefined
      ? await pageVisibleTurns(conversation, turns, sdkCursor, rewindCuts, collectInline)
      : await pageVisibleEntries(conversation, limit!, sdkCursor, rewindCuts, collectInline)
    if (collectInline && nextCursor === undefined && (summary.lastEntryId ?? 0) > 0) {
      this.putRewindCache(id, summary.stateChangeSeq, summary.lastEntryId!, [...rewindCuts])
    }

    const project = view === 'compact' ? projectCompactDetailEntry : projectDetailEntry
    const entries: ConversationEntry[] = []
    for (const raw of collected.reverse()) {
      const projected = project(toConversationEntry(raw as { id: number; kind: string }))
      if (projected !== undefined) entries.push(projected)
    }

    if (this.host.scheduleContextUsage) this.host.scheduleContextUsage(id)
    else if (this.host.ensureContextUsage) {
      try { void Promise.resolve(this.host.ensureContextUsage(id)).catch(() => {}) } catch { /* non-fatal */ }
    }

    return {
      ...summary, ...this.host.getConversation(id), entries,
      ...(nextCursor !== undefined ? { nextCursor: this.encodeDetailCursor(id, nextCursor as Readonly<Record<string, unknown>>) } : {}),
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
    if (!raw || Number(raw.id) !== entryId) {
      throw new HelmxError('not_found', `entry ${entryId} does not exist in conversation ${id}`, 404, { conversationId: id, entryId })
    }
    if (raw.kind === 'pi.system') {
      throw new HelmxError('not_found', `entry ${entryId} is an internal model record (pi.system) and not visible`, 404, { conversationId: id, entryId })
    }
    const rewindCuts = await this.resolveRewindIntervals(id, summary, conversation)
    if (raw.kind !== 'helmx.rewind' && coveredByRewind(entryId, rewindCuts)) {
      throw new HelmxError('not_found', `entry ${entryId} was hidden by in-place overwrite & resend`, 404, { conversationId: id, entryId })
    }
    return stripEntrySignatures(toConversationEntry(raw))
  }

  async grepConversation(id: number, options: ConversationGrepOptions): Promise<ConversationGrepResponse> {
    const summary = this.host.getConversation(id)
    const conversation = await getSdkConversation(this.host.harness, id, BACKGROUND_CONTEXT)
    if (!conversation) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
    return grepConversationEntries({
      conversationId: id, conversation,
      rewindCuts: await this.resolveRewindIntervals(id, summary, conversation),
      options, redact: (text) => this.host.stash.redact(text),
    })
  }

  encodeDetailCursor(conversationId: number, sdkCursor: Readonly<Record<string, unknown>>): string {
    return Buffer.from(JSON.stringify({ conversationId, cursor: sdkCursor }), 'utf8').toString('base64url')
  }

  decodeDetailCursor(conversationId: number, encoded: string): unknown {
    if (encoded.length > DETAIL_CURSOR_MAX_LENGTH) throw new HelmxError('validation_error', 'cursor exceeds maximum length', 400)
    let decoded: unknown
    try { decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) } catch {
      throw new HelmxError('validation_error', 'cursor is not valid base64url JSON', 400)
    }
    const shape = decoded as { conversationId?: unknown; cursor?: unknown }
    if (!shape || typeof shape !== 'object' || Number(shape.conversationId) !== conversationId || typeof shape.cursor !== 'object' || shape.cursor === null) {
      throw new HelmxError('validation_error', `cursor does not belong to conversation ${conversationId} or has invalid structure`, 400)
    }
    return shape.cursor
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
