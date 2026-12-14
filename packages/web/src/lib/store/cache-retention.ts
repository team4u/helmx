/**
 * Bounded conversation detail/artifact cache retention, LRU access tracking,
 * artifact/loadError mutators, and idle/excess eviction backed by Zustand state.
 */
import type { ArtifactMetadata, ConversationDetail } from '@helmx/protocol/browser'
import { collectRightStageConversationIds } from '../right-stage-model.js'
import { modalConversationId } from '../types.js'
import { DEFAULT_CONVERSATION_WINDOW_LIMIT } from '../../conversation/conversation-window-model.js'
import { errorText } from '../error-text.js'
import { evictConversationDetails, type LiveState } from '../live-state.js'
import type { StoreRequestManager } from '../request-manager.js'
import { applyUpdater, hasChangedRecordKeys, hasChangedStringKeys } from './helpers.js'
import type { NavSlice, StoreUpdater } from './types.js'
import type { HelmxZustandState } from './zustand-state.js'

export interface StoreCacheRetentionDeps {
  readonly getState: () => HelmxZustandState
  readonly commitPatch: (patch: Partial<HelmxZustandState>) => void
  readonly updateLive: (update: (state: LiveState) => LiveState) => void
  readonly runInBatch: <T>(fn: () => T) => T
  readonly hasConversationDetailListeners: (id: number) => boolean
  readonly hasConversationArtifactListeners: (id: number) => boolean
  readonly requests: StoreRequestManager
  readonly isDisposed: () => boolean
}

export type WindowStageKind = 'primary' | 'right'

interface WindowStageLease {
  readonly kind: WindowStageKind
  ids: Set<number>
}

export class StoreCacheRetentionController {
  private readonly deps: StoreCacheRetentionDeps
  private pruningCaches = false
  private readonly windowStages = new Map<symbol, WindowStageLease>()
  private readonly pendingIdlePruneIds = new Set<number>()
  private idlePruneScheduled = false
  private readonly detailAccessOrder = new Set<number>()

  constructor(deps: StoreCacheRetentionDeps) {
    this.deps = deps
  }

  clearWindowTracking(): void {
    for (const lease of this.windowStages.values()) lease.ids.clear()
    this.pendingIdlePruneIds.clear()
    this.detailAccessOrder.clear()
  }

  dispose(): void {
    this.windowStages.clear()
    this.pendingIdlePruneIds.clear()
    this.detailAccessOrder.clear()
  }

  attachWindowStage(token: symbol, kind: WindowStageKind = 'primary'): void {
    if (this.deps.isDisposed()) return
    if (!this.windowStages.has(token)) {
      this.windowStages.set(token, { kind, ids: new Set() })
    }
  }

  detachWindowStage(token: symbol): void {
    queueMicrotask(() => {
      if (this.deps.isDisposed()) return
      const lease = this.windowStages.get(token)
      if (lease === undefined) return
      const previous = [...lease.ids]
      this.windowStages.delete(token)
      if (previous.length > 0) this.pruneConversationCaches(previous)
    })
  }

  syncRetainedConversationWindows(token: symbol, ids: readonly number[]): void {
    if (this.deps.isDisposed()) return
    const lease = this.windowStages.get(token)
    if (lease === undefined) return
    const next = new Set(ids)
    const dropped: number[] = []
    for (const prevId of lease.ids) {
      if (!next.has(prevId)) dropped.push(prevId)
    }
    lease.ids = next
    for (const id of ids) this.touchDetailAccessOrder(id)
    if (dropped.length > 0) this.pruneConversationCaches(dropped)
  }

  private hasPrimaryWindowStage(): boolean {
    for (const lease of this.windowStages.values()) {
      if (lease.kind === 'primary') return true
    }
    return false
  }

  private isRetainedByAnyWindowStage(id: number): boolean {
    for (const lease of this.windowStages.values()) {
      if (lease.ids.has(id)) return true
    }
    return false
  }

  touchDetailAccessOrder(id: number): void {
    this.detailAccessOrder.delete(id)
    this.detailAccessOrder.add(id)
  }

  scheduleIdleConversationPrune(id: number): void {
    if (this.deps.isDisposed()) return
    this.pendingIdlePruneIds.add(id)
    if (this.idlePruneScheduled) return
    this.idlePruneScheduled = true
    queueMicrotask(() => {
      this.idlePruneScheduled = false
      if (this.deps.isDisposed() || this.pendingIdlePruneIds.size === 0) return
      const candidates = [...this.pendingIdlePruneIds]
      this.pendingIdlePruneIds.clear()
      this.pruneConversationCaches(candidates)
    })
  }

  onLiveDetailsChanged(
    prevDetails: Record<number, ConversationDetail>,
    nextDetails: Record<number, ConversationDetail>,
  ): void {
    if (nextDetails === prevDetails) return
    for (const key of Object.keys(prevDetails)) {
      const id = Number(key)
      if (!Object.hasOwn(nextDetails, id)) this.detailAccessOrder.delete(id)
    }
    for (const key of Object.keys(nextDetails)) {
      const id = Number(key)
      if (!Object.hasOwn(prevDetails, id)) this.touchDetailAccessOrder(id)
    }
    if (!this.pruningCaches && !this.hasPrimaryWindowStage()) {
      this.pruneUnstagedExcessDetails()
    }
  }

  onNavCommitted(info: {
    readonly primaryChanged: boolean
    readonly nextPrimaryTarget: NavSlice['primaryTarget']
    readonly removedSecondaryIds: ReadonlyArray<number>
  }): void {
    if (info.nextPrimaryTarget.kind === 'conversation') {
      this.touchDetailAccessOrder(info.nextPrimaryTarget.conversationId)
    }
    if (info.removedSecondaryIds.length > 0) {
      this.pruneConversationCaches(info.removedSecondaryIds)
    } else if (info.primaryChanged && !this.hasPrimaryWindowStage()) {
      this.pruneUnstagedExcessDetails()
    }
  }

  setConversationArtifacts = (update: StoreUpdater<Record<number, ArtifactMetadata[]>>): void => {
    this.deps.runInBatch(() => {
      const prev = this.deps.getState().conversationArtifacts
      const next = applyUpdater(prev, update)
      if (!hasChangedRecordKeys(prev, next)) return
      this.deps.commitPatch({ conversationArtifacts: next })
      if (!this.pruningCaches && !this.hasPrimaryWindowStage()) {
        for (const key of Object.keys(next)) {
          const id = Number(key)
          if (!Object.hasOwn(prev, id)) {
            this.touchDetailAccessOrder(id)
          }
        }
        this.pruneUnstagedExcessDetails()
      }
    })
  }

  setLoadErrors = (update: StoreUpdater<Record<string, string>>): void => {
    const prev = this.deps.getState().loadErrors
    const next = applyUpdater(prev, update)
    if (!hasChangedStringKeys(prev, next)) return
    this.deps.commitPatch({ loadErrors: next })
  }

  reportLoad = (key: string, error?: unknown): void => {
    const loadErrors = this.deps.getState().loadErrors
    if (error === undefined && !Object.hasOwn(loadErrors, key)) return
    const nextMessage = error === undefined ? undefined : errorText(error)
    if (error !== undefined && loadErrors[key] === nextMessage) return
    const next = { ...loadErrors }
    if (nextMessage === undefined) delete next[key]
    else next[key] = nextMessage
    this.setLoadErrors(next)
  }

  private isConversationDetailProtected(id: number): boolean {
    if (this.isRetainedByAnyWindowStage(id)) return true
    const navState = this.deps.getState().nav
    if (navState.primaryTarget.kind === 'conversation' && navState.primaryTarget.conversationId === id) {
      return true
    }
    if (collectRightStageConversationIds(navState.rightStage).includes(id)) return true
    if (modalConversationId(navState.activeModal) === id) return true
    if (navState.highlightedEntry?.conversationId === id) return true
    if (this.deps.hasConversationDetailListeners(id)) return true
    if (this.deps.requests.loadingDetailIds.has(id) || this.deps.requests.inFlight.has(`history:${id}`)) return true
    return false
  }

  private isConversationArtifactsProtected(id: number): boolean {
    return (
      this.isConversationDetailProtected(id) ||
      this.deps.hasConversationArtifactListeners(id) ||
      this.deps.requests.artifactsInFlight.has(id)
    )
  }

  private pruneConversationCaches(candidateIds: Iterable<number>): void {
    if (this.deps.isDisposed() || this.pruningCaches) return
    this.pruningCaches = true
    try {
      this.deps.runInBatch(() => {
        const state = this.deps.getState()
        const liveState = state.live
        const artifactsState = state.conversationArtifacts
        const loadErrorsState = state.loadErrors
        const evictDetailIds: number[] = []
        const evictArtifactIds: number[] = []
        for (const id of candidateIds) {
          if (
            !this.isConversationDetailProtected(id) &&
            (Object.hasOwn(liveState.conversationDetails, id) ||
              Object.hasOwn(liveState.pendingEntries, id) ||
              Object.hasOwn(loadErrorsState, `conversation:${id}`) ||
              Object.hasOwn(loadErrorsState, `history:${id}`))
          ) {
            evictDetailIds.push(id)
          }
          if (
            !this.isConversationArtifactsProtected(id) &&
            (Object.hasOwn(artifactsState, id) ||
              this.deps.requests.artifactsWatermarks.has(id) ||
              this.deps.requests.dirtyArtifacts.has(id) ||
              Object.hasOwn(loadErrorsState, `artifacts:${id}`))
          ) {
            evictArtifactIds.push(id)
          }
        }
        if (evictDetailIds.length === 0 && evictArtifactIds.length === 0) return

        if (evictDetailIds.length > 0) {
          this.deps.updateLive((s) => evictConversationDetails(s, evictDetailIds))
          for (const id of evictDetailIds) this.detailAccessOrder.delete(id)
        }
        if (evictArtifactIds.length > 0) {
          const evictArtifactSet = new Set(evictArtifactIds)
          let artifactsChanged = false
          const nextArtifacts: Record<number, ArtifactMetadata[]> = {}
          for (const [key, value] of Object.entries(artifactsState)) {
            const numId = Number(key)
            if (evictArtifactSet.has(numId)) artifactsChanged = true
            else nextArtifacts[numId] = value
          }
          for (const id of evictArtifactIds) {
            this.deps.requests.artifactsWatermarks.delete(id)
            this.deps.requests.dirtyArtifacts.delete(id)
          }
          if (artifactsChanged) {
            this.deps.commitPatch({ conversationArtifacts: nextArtifacts })
          }
        }
        let errorsChanged = false
        const nextErrors = { ...loadErrorsState }
        for (const id of evictDetailIds) {
          for (const key of [`conversation:${id}`, `history:${id}`]) {
            if (Object.hasOwn(nextErrors, key)) {
              delete nextErrors[key]
              errorsChanged = true
            }
          }
        }
        for (const id of evictArtifactIds) {
          const key = `artifacts:${id}`
          if (Object.hasOwn(nextErrors, key)) {
            delete nextErrors[key]
            errorsChanged = true
          }
        }
        if (errorsChanged) {
          this.setLoadErrors(nextErrors)
        }
      })
    } finally {
      this.pruningCaches = false
    }
  }

  private pruneUnstagedExcessDetails(): void {
    const state = this.deps.getState()
    const details = state.live.conversationDetails
    const artifactsState = state.conversationArtifacts
    const detailKeys = Object.keys(details)
    const artifactKeys = Object.keys(artifactsState)
    if (
      detailKeys.length <= DEFAULT_CONVERSATION_WINDOW_LIMIT &&
      artifactKeys.length <= DEFAULT_CONVERSATION_WINDOW_LIMIT
    ) {
      return
    }
    const orderedIds = new Set<number>()
    for (const id of this.detailAccessOrder) orderedIds.add(id)
    for (const key of detailKeys) orderedIds.add(Number(key))
    for (const key of artifactKeys) orderedIds.add(Number(key))

    const victims = new Set<number>()
    let remainingDetails = detailKeys.length
    let remainingArtifacts = artifactKeys.length
    for (const id of orderedIds) {
      const hasDetail = Object.hasOwn(details, id)
      const hasArtifact = Object.hasOwn(artifactsState, id)
      const needDetailEvict = remainingDetails > DEFAULT_CONVERSATION_WINDOW_LIMIT && hasDetail
      const needArtifactEvict = remainingArtifacts > DEFAULT_CONVERSATION_WINDOW_LIMIT && hasArtifact
      if (!needDetailEvict && !needArtifactEvict) continue
      let evicted = false
      if (needDetailEvict && !this.isConversationDetailProtected(id)) {
        remainingDetails -= 1
        evicted = true
      }
      if (needArtifactEvict && !this.isConversationArtifactsProtected(id)) {
        remainingArtifacts -= 1
        evicted = true
      }
      if (evicted) victims.add(id)
    }
    if (victims.size > 0) this.pruneConversationCaches(victims)
  }
}
