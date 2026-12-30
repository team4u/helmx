import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { ContextView, ConversationView, Harness } from '@earendil-works/pi-durable'
import type { Models } from '@earendil-works/pi-ai'
import type { ConversationContextUsage, ConversationSummary } from '@helmx/protocol'
import type { LiveStateShape } from './conversation-mirror.js'
import type { ConvMeta, HelmxStore } from './store.js'
import { knownContextWindowOf } from './models.js'
import { assembleContextUsage, compactionLiveKeyOf, compactingOf, contextUsageKeyOf, estimateContextUsage } from './context-usage.js'
import { emitDiagnostic, type KernelDiagnosticEmitter } from './diagnostics.js'
import { getSdkConversation } from './sdk-ids.js'

const BOUNDARY_KINDS: ReadonlySet<string> = new Set(['pi.assistant', 'pi.compaction', 'pi.reset', 'helmx.rewind'])

export interface ContextUsageHost {
  readonly harness: Harness
  readonly store: HelmxStore
  onSummaryChanged(summary: ConversationSummary, usageOnly: boolean): void
  modelsOf(): Models | undefined
  generationOf(conversationId: number): symbol | undefined
  liveOf(conversationId: number): LiveStateShape | undefined
  summaryOf(conversationId: number): ConversationSummary
  onRefreshIdle(conversationId: number): void
  isClosing?(): boolean
  emitDiagnostic?: KernelDiagnosticEmitter
}

export class ContextUsageRefresh {
  private static readonly MAX_CONCURRENT_REFRESHES = 4
  private readonly cache = new Map<number, ConversationContextUsage>()
  private readonly keys = new Map<number, string>()
  private readonly entryWatermark = new Map<number, number>()
  private readonly waiters = new Map<number, Array<() => void>>()
  private readonly pending = new Set<number>()
  private readonly dirty = new Set<number>()
  private readonly notifyInitial = new Set<number>()
  private closed = false
  private activeSlots = 0
  private readonly slotWaiters: Array<() => void> = []

  constructor(private readonly host: ContextUsageHost) {}

  private async withConcurrencySlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeSlots >= ContextUsageRefresh.MAX_CONCURRENT_REFRESHES) {
      await new Promise<void>((r) => this.slotWaiters.push(r))
    }
    this.activeSlots += 1
    try { return await fn() } finally {
      this.activeSlots -= 1
      this.slotWaiters.shift()?.()
    }
  }

  private wakeWaiters(id: number): void {
    const list = this.waiters.get(id)
    if (!list) return
    this.waiters.delete(id)
    for (const r of list) r()
  }

  peek(conversationId: number): ConversationContextUsage | undefined { return this.cache.get(conversationId) }
  cachedConversationIds(): number[] { return [...this.cache.keys()] }
  isRefreshing(conversationId: number): boolean { return this.pending.has(conversationId) || this.waiters.has(conversationId) }
  forgetWatermark(conversationId: number): void { this.entryWatermark.delete(conversationId) }

  schedule(conversationId: number, options?: { publishWhenReady?: boolean }): void {
    if (this.host.isClosing?.() || !this.host.store.getConv(conversationId)) return
    if (options?.publishWhenReady === true && !this.cache.has(conversationId)) this.notifyInitial.add(conversationId)
    if (this.pending.has(conversationId)) { this.dirty.add(conversationId); return }
    this.pending.add(conversationId)
    void this.withConcurrencySlot(() => this.refreshOnce(conversationId))
      .catch((error: unknown) => {
        if (this.host.isClosing?.()) return
        const event = { level: 'error' as const, source: 'tracker.context_usage', message: 'context usage refresh failed', error, conversationId }
        if (this.host.emitDiagnostic) this.host.emitDiagnostic(event)
        else emitDiagnostic(undefined, undefined, event)
      })
      .finally(() => {
        this.pending.delete(conversationId)
        if (this.dirty.delete(conversationId)) this.schedule(conversationId)
        this.wakeWaiters(conversationId)
        this.host.onRefreshIdle(conversationId)
      })
  }

  async ensure(conversationId: number): Promise<void> {
    if (!this.cache.has(conversationId) && this.host.store.getConv(conversationId) && !this.host.isClosing?.()) {
      this.notifyInitial.add(conversationId)
    }
    for (let round = 0; round < 8; round += 1) {
      if ((this.cache.has(conversationId) && !this.pending.has(conversationId)) || !this.host.store.getConv(conversationId)) return
      if (!this.pending.has(conversationId)) {
        this.schedule(conversationId)
        if (!this.pending.has(conversationId)) return
      }
      await new Promise<void>((resolve) => {
        const list = this.waiters.get(conversationId) ?? []
        list.push(resolve)
        this.waiters.set(conversationId, list)
      })
    }
  }

  advanceWatermarkTo(conversationId: number, value: number): void {
    if (value > (this.entryWatermark.get(conversationId) ?? 0)) this.entryWatermark.set(conversationId, value)
  }

  noteBoundary(id: number, view: ConversationView, prev: LiveStateShape | undefined, live: LiveStateShape | undefined): void {
    const old = this.entryWatermark.get(id) ?? 0
    let watermark = old, boundary = false
    for (const raw of view.entries) {
      const n = Number(raw.id)
      if (!Number.isFinite(n) || n <= old) continue
      if (n > watermark) watermark = n
      if (BOUNDARY_KINDS.has(raw.kind)) boundary = true
    }
    this.entryWatermark.set(id, watermark)
    if (boundary || compactionLiveKeyOf(prev) !== compactionLiveKeyOf(live ?? {})) this.schedule(id)
  }

  clearConversation(conversationId: number): void {
    this.cache.delete(conversationId)
    this.keys.delete(conversationId)
    this.dirty.delete(conversationId)
    this.notifyInitial.delete(conversationId)
    this.entryWatermark.delete(conversationId)
    this.wakeWaiters(conversationId)
  }

  close(): void {
    this.closed = true
    this.cache.clear()
    this.keys.clear()
    this.dirty.clear()
    this.notifyInitial.clear()
    this.entryWatermark.clear()
    for (const id of this.waiters.keys()) this.wakeWaiters(id)
  }

  private async refreshOnce(conversationId: number): Promise<void> {
    if (this.host.isClosing?.()) return
    const meta = this.host.store.getConv(conversationId)
    if (!meta) return
    const generation = this.host.generationOf(conversationId)
    const conversation = await getSdkConversation(this.host.harness, conversationId, BACKGROUND_CONTEXT)
    if (!conversation) return
    const view = await conversation.context(BACKGROUND_CONTEXT)
    if (this.closed || this.host.generationOf(conversationId) !== generation || !this.host.store.getConv(conversationId)) return
    this.apply(conversationId, meta, view)
  }

  private apply(conversationId: number, meta: ConvMeta, view: ContextView): void {
    const slash = meta.model.indexOf('/'), models = this.host.modelsOf()
    const model = slash > 0 && slash < meta.model.length - 1 && models ? models.getModel(meta.model.slice(0, slash), meta.model.slice(slash + 1)) : undefined
    const contextWindow = knownContextWindowOf(model)
    const compacting = compactingOf(this.host.liveOf(conversationId)?.compactions)
    const usage = assembleContextUsage({
      estimate: estimateContextUsage(view),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(compacting !== undefined ? { compacting } : {}),
    })
    const key = contextUsageKeyOf(usage), previousKey = this.keys.get(conversationId)
    const shouldPublishInitial = this.notifyInitial.delete(conversationId)
    const usageOnly = this.cache.get(conversationId)?.compacting === usage.compacting
    this.cache.set(conversationId, usage)
    this.keys.set(conversationId, key)
    if (previousKey === undefined && usageOnly && !shouldPublishInitial) return
    if (key !== previousKey) this.host.onSummaryChanged(this.host.summaryOf(conversationId), usageOnly)
  }
}
