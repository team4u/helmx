/**
 * Bounded conversation detail/artifact cache retention, LRU access tracking,
 * artifact/loadError mutators, idle/excess eviction backed by Zustand state, and
 * latest-page rebases for entry windows that outgrew their budget behind an un-trimmable head.
 */
import type { PublicArtifactMetadata, ConversationDetail } from '@helmx/protocol/browser'
import { DEFAULT_CONVERSATION_WINDOW_LIMIT } from '../../conversation/conversation-window-model.js'
import { readEntryWindow } from '../../conversation/entry-window-model.js'
import { errorText } from '../error-text.js'
import type { HelmxExternalStore } from '../helmx-store.js'
import { evictConversationDetails } from '../live-state.js'
import { collectRightStageConversationIds } from '../right-stage-model.js'
import { modalConversationId } from '../types.js'
import type { NavSlice, StoreUpdater } from './types.js'
import { applyUpdater, shallowEqualObj } from './zustand-state.js'

export type WindowStageKind = 'primary' | 'right'

/** A failed latest-page rebase is retried on the next live change, at most this often. */
const OVERFLOW_REBASE_RETRY_MS = 5_000

export class StoreCacheRetentionController {
  private readonly store: HelmxExternalStore
  private pruningCaches = false
  private readonly windowStages = new Map<symbol, { readonly kind: WindowStageKind; ids: Set<number> }>()
  private readonly pendingIdlePruneIds = new Set<number>()
  private idlePruneScheduled = false
  private readonly detailAccessOrder = new Set<number>()
  private readonly overflowRetryAt = new Map<number, number>()

  constructor(store: HelmxExternalStore) {
    this.store = store
  }

  clearWindowTracking(): void {
    for (const lease of this.windowStages.values()) lease.ids.clear()
    this.pendingIdlePruneIds.clear()
    this.detailAccessOrder.clear()
    this.overflowRetryAt.clear()
  }

  dispose(): void {
    this.windowStages.clear()
    this.pendingIdlePruneIds.clear()
    this.detailAccessOrder.clear()
    this.overflowRetryAt.clear()
  }

  attachWindowStage(token: symbol, kind: WindowStageKind = 'primary'): void {
    if (!this.store.isDisposed() && !this.windowStages.has(token)) this.windowStages.set(token, { kind, ids: new Set() })
  }

  detachWindowStage(token: symbol): void {
    queueMicrotask(() => {
      if (this.store.isDisposed()) return
      const lease = this.windowStages.get(token)
      if (!lease) return
      const previous = [...lease.ids]
      this.windowStages.delete(token)
      if (previous.length > 0) this.pruneConversationCaches(previous)
    })
  }

  syncRetainedConversationWindows(token: symbol, ids: readonly number[]): void {
    if (this.store.isDisposed()) return
    const lease = this.windowStages.get(token)
    if (!lease) return
    const next = new Set(ids)
    const dropped = [...lease.ids].filter((id) => !next.has(id))
    lease.ids = next
    for (const id of ids) this.touchDetailAccessOrder(id)
    if (dropped.length > 0) this.pruneConversationCaches(dropped)
  }

  private hasPrimaryWindowStage(): boolean {
    for (const lease of this.windowStages.values()) if (lease.kind === 'primary') return true
    return false
  }

  private isRetainedByAnyWindowStage(id: number): boolean {
    for (const lease of this.windowStages.values()) if (lease.ids.has(id)) return true
    return false
  }

  touchDetailAccessOrder(id: number): void {
    const { live, conversationArtifacts } = this.store.getStateInternal()
    // Unloaded navigation targets never enter the eviction candidate set.
    if (!Object.hasOwn(live.conversationDetails, id) && !Object.hasOwn(conversationArtifacts, id)) return
    this.detailAccessOrder.delete(id)
    this.detailAccessOrder.add(id)
  }

  scheduleIdleConversationPrune(id: number): void {
    if (this.store.isDisposed()) return
    this.pendingIdlePruneIds.add(id)
    if (this.idlePruneScheduled) return
    this.idlePruneScheduled = true
    queueMicrotask(() => {
      this.idlePruneScheduled = false
      if (this.store.isDisposed() || this.pendingIdlePruneIds.size === 0) return
      const candidates = [...this.pendingIdlePruneIds]
      this.pendingIdlePruneIds.clear()
      this.pruneConversationCaches(candidates)
    })
  }

  onLiveDetailsChanged(prev: Record<number, ConversationDetail>, next: Record<number, ConversationDetail>): void {
    if (next === prev) return
    for (const k of Object.keys(prev)) { const id = Number(k); if (!Object.hasOwn(next, id)) { this.detailAccessOrder.delete(id); this.overflowRetryAt.delete(id) } }
    for (const k of Object.keys(next)) { const id = Number(k); if (!Object.hasOwn(prev, id)) this.touchDetailAccessOrder(id) }
    this.rebaseOverflowedEntryWindows(next)
    if (!this.pruningCaches && !this.hasPrimaryWindowStage()) this.pruneUnstagedExcessDetails()
  }

  /**
   * A live-growing window whose head is the latest page cannot trim itself; re-fetch the latest
   * page so the merge rebases onto it (dropped history stays reachable through its `nextCursor`).
   */
  private rebaseOverflowedEntryWindows(details: Record<number, ConversationDetail>): void {
    if (this.store.isDisposed()) return
    const now = Date.now()
    for (const [k, detail] of Object.entries(details)) {
      if (!readEntryWindow(detail).overflow) continue
      const id = Number(k)
      if ((this.overflowRetryAt.get(id) ?? 0) > now) continue
      this.overflowRetryAt.set(id, now + OVERFLOW_REBASE_RETRY_MS)
      void this.store.requestActions.loadConversationDetail(id, true, { silent: true })
    }
  }

  onNavCommitted(info: { primaryChanged: boolean; nextPrimaryTarget: NavSlice['primaryTarget']; removedSecondaryIds: ReadonlyArray<number> }): void {
    if (info.nextPrimaryTarget.kind === 'conversation') this.touchDetailAccessOrder(info.nextPrimaryTarget.conversationId)
    if (info.removedSecondaryIds.length > 0) this.pruneConversationCaches(info.removedSecondaryIds)
    else if (info.primaryChanged && !this.hasPrimaryWindowStage()) this.pruneUnstagedExcessDetails()
  }

  setConversationArtifacts = (update: StoreUpdater<Record<number, PublicArtifactMetadata[]>>): void => {
    this.store.runInBatch(() => {
      const prev = this.store.getStateInternal().conversationArtifacts
      const next = applyUpdater(prev, update)
      if (shallowEqualObj(prev, next)) return
      this.store.commitInternal({ conversationArtifacts: next })
      for (const key of Object.keys(prev)) {
        const id = Number(key)
        if (!Object.hasOwn(next, id) && !this.store.getConversationDetail(id)) this.detailAccessOrder.delete(id)
      }
      if (!this.pruningCaches && !this.hasPrimaryWindowStage()) {
        for (const k of Object.keys(next)) { const id = Number(k); if (!Object.hasOwn(prev, id)) this.touchDetailAccessOrder(id) }
        this.pruneUnstagedExcessDetails()
      }
    })
  }

  setLoadErrors = (update: StoreUpdater<Record<string, string>>): void => {
    const prev = this.store.getStateInternal().loadErrors
    const next = applyUpdater(prev, update)
    if (!shallowEqualObj(prev, next)) this.store.commitInternal({ loadErrors: next })
  }

  reportLoad = (key: string, error?: unknown): void => {
    const loadErrors = this.store.getStateInternal().loadErrors
    if (error === undefined && !Object.hasOwn(loadErrors, key)) return
    const nextMessage = error === undefined ? undefined : errorText(error)
    if (error !== undefined && loadErrors[key] === nextMessage) return
    const next = { ...loadErrors }
    if (nextMessage === undefined) delete next[key]
    else next[key] = nextMessage
    this.setLoadErrors(next)
  }

  private isDetailProtected(id: number): boolean {
    if (this.isRetainedByAnyWindowStage(id)) return true
    const nav = this.store.getStateInternal().nav
    return (
      (nav.primaryTarget.kind === 'conversation' && nav.primaryTarget.conversationId === id) ||
      collectRightStageConversationIds(nav.rightStage).includes(id) ||
      modalConversationId(nav.activeModal) === id ||
      nav.highlightedEntry?.conversationId === id ||
      this.store.hasDetailListeners(id) ||
      this.store.requests.loadingDetailIds.has(id) ||
      this.store.requests.inFlight.has(`history:${id}`)
    )
  }

  private isArtifactsProtected(id: number): boolean {
    return this.isDetailProtected(id) || this.store.hasArtifactListeners(id) || this.store.requests.artifactsInFlight.has(id)
  }

  private pruneConversationCaches(candidateIds: Iterable<number>): void {
    if (this.store.isDisposed() || this.pruningCaches) return
    this.pruningCaches = true
    try {
      this.store.runInBatch(() => {
        const { live, conversationArtifacts: artifacts, loadErrors } = this.store.getStateInternal()
        const evictDetails: number[] = []
        const evictArtifacts: number[] = []
        for (const id of candidateIds) {
          if (!this.isDetailProtected(id) && (Object.hasOwn(live.conversationDetails, id) || Object.hasOwn(live.pendingEntries, id) || Object.hasOwn(loadErrors, `conversation:${id}`) || Object.hasOwn(loadErrors, `history:${id}`))) {
            evictDetails.push(id)
          }
          if (!this.isArtifactsProtected(id) && (Object.hasOwn(artifacts, id) || this.store.requests.artifactsWatermarks.has(id) || this.store.requests.dirtyArtifacts.has(id) || Object.hasOwn(loadErrors, `artifacts:${id}`))) {
            evictArtifacts.push(id)
          }
        }
        if (evictDetails.length === 0 && evictArtifacts.length === 0) return
        if (evictDetails.length > 0) {
          this.store.updateLive((s) => evictConversationDetails(s, evictDetails))
          for (const id of evictDetails) this.detailAccessOrder.delete(id)
        }
        if (evictArtifacts.length > 0) {
          const dropSet = new Set(evictArtifacts)
          let changed = false
          const next: Record<number, PublicArtifactMetadata[]> = {}
          for (const [k, v] of Object.entries(artifacts)) {
            const numId = Number(k)
            if (dropSet.has(numId)) changed = true
            else next[numId] = v
          }
          for (const id of evictArtifacts) { this.store.requests.artifactsWatermarks.delete(id); this.store.requests.dirtyArtifacts.delete(id) }
          if (changed) {
            this.store.commitInternal({ conversationArtifacts: next })
            for (const id of evictArtifacts) if (!this.store.getConversationDetail(id)) this.detailAccessOrder.delete(id)
          }
        }
        let errorsChanged = false
        const nextErrors = { ...loadErrors }
        const dropErrorKey = (k: string): void => { if (Object.hasOwn(nextErrors, k)) { delete nextErrors[k]; errorsChanged = true } }
        for (const id of evictDetails) { dropErrorKey(`conversation:${id}`); dropErrorKey(`history:${id}`) }
        for (const id of evictArtifacts) dropErrorKey(`artifacts:${id}`)
        if (errorsChanged) this.setLoadErrors(nextErrors)
      })
    } finally {
      this.pruningCaches = false
    }
  }

  private pruneUnstagedExcessDetails(): void {
    const { live: { conversationDetails: details }, conversationArtifacts: artifacts } = this.store.getStateInternal()
    const detailKeys = Object.keys(details)
    const artifactKeys = Object.keys(artifacts)
    if (detailKeys.length <= DEFAULT_CONVERSATION_WINDOW_LIMIT && artifactKeys.length <= DEFAULT_CONVERSATION_WINDOW_LIMIT) return
    const orderedIds = new Set<number>([...this.detailAccessOrder, ...detailKeys.map(Number), ...artifactKeys.map(Number)])
    const victims = new Set<number>()
    let remDetails = detailKeys.length
    let remArtifacts = artifactKeys.length
    for (const id of orderedIds) {
      const needD = remDetails > DEFAULT_CONVERSATION_WINDOW_LIMIT && Object.hasOwn(details, id)
      const needA = remArtifacts > DEFAULT_CONVERSATION_WINDOW_LIMIT && Object.hasOwn(artifacts, id)
      if (!needD && !needA) continue
      let evicted = false
      if (needD && !this.isDetailProtected(id)) { remDetails -= 1; evicted = true }
      if (needA && !this.isArtifactsProtected(id)) { remArtifacts -= 1; evicted = true }
      if (evicted) victims.add(id)
    }
    if (victims.size > 0) this.pruneConversationCaches(victims)
  }
}
