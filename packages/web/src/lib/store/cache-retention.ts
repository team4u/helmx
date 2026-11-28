/**
 * Bounded conversation detail/artifact cache retention, LRU access tracking,
 * artifact/loadError slices, and idle/excess eviction for HelmxExternalStore.
 */
import type { ArtifactMetadata, ConversationDetail } from '@helmx/protocol/browser'
import { DEFAULT_CONVERSATION_WINDOW_LIMIT } from '../../conversation/conversation-window-model.js'
import { errorText } from '../error-text.js'
import { evictConversationDetails, type LiveState } from '../live-state.js'
import type { StoreRequestManager } from '../request-manager.js'
import { addChangedRecordKeys, addChangedStringKeys, applyUpdater, emptyPlan } from './helpers.js'
import type { StoreLiveController } from './live-index.js'
import type { StoreSubscriptionBus } from './subscriptions.js'
import type { NavSlice, NotifyPlan, StoreUpdater } from './types.js'

export interface StoreCacheRetentionDeps {
  readonly live: StoreLiveController
  readonly bus: StoreSubscriptionBus
  readonly requests: StoreRequestManager
  readonly getNavSlice: () => NavSlice
  readonly isDisposed: () => boolean
  readonly onEmit: (plan: NotifyPlan) => void
}

export class StoreCacheRetentionController {
  private readonly live: StoreLiveController
  private readonly bus: StoreSubscriptionBus
  private readonly requests: StoreRequestManager
  private readonly getNavSlice: () => NavSlice
  private readonly isDisposed: () => boolean
  private readonly emit: (plan: NotifyPlan) => void

  private pruningCaches = false
  private activeWindowStageToken: symbol | null = null
  private retainedWindowIds = new Set<number>()
  private readonly pendingIdlePruneIds = new Set<number>()
  private idlePruneScheduled = false
  private readonly detailAccessOrder = new Set<number>()
  private artifactsState: Record<number, ArtifactMetadata[]> = {}
  private loadErrorsState: Record<string, string> = {}

  constructor(deps: StoreCacheRetentionDeps) {
    this.live = deps.live
    this.bus = deps.bus
    this.requests = deps.requests
    this.getNavSlice = deps.getNavSlice
    this.isDisposed = deps.isDisposed
    this.emit = deps.onEmit
  }

  getConversationArtifactsMap = (): Record<number, ArtifactMetadata[]> => this.artifactsState
  getConversationArtifacts = (id: number): ArtifactMetadata[] | undefined => this.artifactsState[id]
  getLoadErrorsMap = (): Record<string, string> => this.loadErrorsState
  getLoadError = (key: string): string | undefined => this.loadErrorsState[key]

  clearWindowTracking(): void {
    this.retainedWindowIds.clear()
    this.pendingIdlePruneIds.clear()
    this.detailAccessOrder.clear()
  }

  dispose(): void {
    this.activeWindowStageToken = null
    this.clearWindowTracking()
  }

  attachWindowStage(token: symbol): void {
    if (this.isDisposed()) return
    this.activeWindowStageToken = token
  }

  detachWindowStage(token: symbol): void {
    queueMicrotask(() => {
      if (this.isDisposed() || this.activeWindowStageToken !== token) return
      this.activeWindowStageToken = null
      const previous = [...this.retainedWindowIds]
      this.retainedWindowIds.clear()
      if (previous.length > 0) this.pruneConversationCaches(previous)
    })
  }

  syncRetainedConversationWindows(token: symbol, ids: readonly number[]): void {
    if (this.isDisposed() || this.activeWindowStageToken !== token) return
    const next = new Set(ids)
    const dropped: number[] = []
    for (const prevId of this.retainedWindowIds) {
      if (!next.has(prevId)) dropped.push(prevId)
    }
    this.retainedWindowIds = next
    for (const id of ids) this.touchDetailAccessOrder(id)
    if (dropped.length > 0) this.pruneConversationCaches(dropped)
  }

  touchDetailAccessOrder(id: number): void {
    this.detailAccessOrder.delete(id)
    this.detailAccessOrder.add(id)
  }

  scheduleIdleConversationPrune(id: number): void {
    if (this.isDisposed()) return
    this.pendingIdlePruneIds.add(id)
    if (this.idlePruneScheduled) return
    this.idlePruneScheduled = true
    queueMicrotask(() => {
      this.idlePruneScheduled = false
      if (this.isDisposed() || this.pendingIdlePruneIds.size === 0) return
      const candidates = [...this.pendingIdlePruneIds]
      this.pendingIdlePruneIds.clear()
      this.pruneConversationCaches(candidates)
    })
  }

  onLiveDetailsChanged(
    prevDetails: Record<number, ConversationDetail>,
    nextDetails: Record<number, ConversationDetail>,
    plan: NotifyPlan,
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
    if (!this.pruningCaches && this.activeWindowStageToken === null) {
      this.pruneUnstagedExcessDetails(plan, true)
    }
  }

  onNavCommitted(info: {
    readonly primaryChanged: boolean
    readonly nextPrimaryTarget: NavSlice['primaryTarget']
    readonly removedSecondaryIds: ReadonlyArray<number>
    readonly plan: NotifyPlan
  }): void {
    if (info.nextPrimaryTarget.kind === 'conversation') {
      this.touchDetailAccessOrder(info.nextPrimaryTarget.conversationId)
    }
    if (info.removedSecondaryIds.length > 0) {
      this.pruneConversationCaches(info.removedSecondaryIds, info.plan, true)
    } else if (info.primaryChanged && this.activeWindowStageToken === null) {
      this.pruneUnstagedExcessDetails(info.plan, true)
    }
  }

  setConversationArtifacts = (
    update: StoreUpdater<Record<number, ArtifactMetadata[]>>,
    plan = emptyPlan(),
    deferEmit = false,
  ): void => {
    const prev = this.artifactsState
    const next = applyUpdater(prev, update)
    if (next === prev) return
    addChangedRecordKeys(prev, next, plan.artifactIds)
    if (plan.artifactIds.size === 0) return
    this.artifactsState = next
    plan.domains.add('conversationArtifactsMap')
    plan.domains.add('all')
    if (!this.pruningCaches && this.activeWindowStageToken === null) {
      for (const id of plan.artifactIds) {
        if (Object.hasOwn(next, id) && !Object.hasOwn(prev, id)) {
          this.touchDetailAccessOrder(id)
        }
      }
      this.pruneUnstagedExcessDetails(plan, true)
    }
    if (!deferEmit) this.emit(plan)
  }

  setLoadErrors = (
    update: StoreUpdater<Record<string, string>>,
    plan = emptyPlan(),
    deferEmit = false,
  ): void => {
    const prev = this.loadErrorsState
    const next = applyUpdater(prev, update)
    if (next === prev) return
    addChangedStringKeys(prev, next, plan.loadErrorKeys)
    if (plan.loadErrorKeys.size === 0) return
    this.loadErrorsState = next
    plan.domains.add('loadErrorsMap')
    plan.domains.add('all')
    if (!deferEmit) this.emit(plan)
  }

  reportLoad = (key: string, error?: unknown): void => {
    if (error === undefined && !Object.hasOwn(this.loadErrorsState, key)) return
    const nextMessage = error === undefined ? undefined : errorText(error)
    if (error !== undefined && this.loadErrorsState[key] === nextMessage) return
    const next = { ...this.loadErrorsState }
    if (nextMessage === undefined) delete next[key]
    else next[key] = nextMessage
    this.setLoadErrors(next)
  }

  private isConversationDetailProtected(id: number): boolean {
    if (this.retainedWindowIds.has(id)) return true
    const navState = this.getNavSlice()
    if (navState.primaryTarget.kind === 'conversation' && navState.primaryTarget.conversationId === id) {
      return true
    }
    if (navState.splitTarget?.kind === 'conversation' && navState.splitTarget.conversationId === id) {
      return true
    }
    if (navState.drawerStack.some((frame) => frame.conversationId === id)) return true
    const modal = navState.activeModal
    if (
      (modal?.kind === 'artifact-preview' || modal?.kind === 'workspace-file') &&
      modal.conversationId === id
    ) {
      return true
    }
    if (navState.highlightedEntry?.conversationId === id) return true
    if (this.bus.hasConversationDetailListeners(id)) return true
    if (this.requests.loadingDetailIds.has(id) || this.requests.inFlight.has(`history:${id}`)) return true
    return false
  }

  private isConversationArtifactsProtected(id: number): boolean {
    return (
      this.isConversationDetailProtected(id) ||
      this.bus.hasConversationArtifactListeners(id) ||
      this.requests.artifactsInFlight.has(id)
    )
  }

  private pruneConversationCaches(
    candidateIds: Iterable<number>,
    externalPlan?: NotifyPlan,
    deferEmit = false,
  ): void {
    if (this.isDisposed() || this.pruningCaches) return
    this.pruningCaches = true
    try {
      const liveState: LiveState = this.live.getLiveState()
      const evictDetailIds: number[] = []
      const evictArtifactIds: number[] = []
      for (const id of candidateIds) {
        if (
          !this.isConversationDetailProtected(id) &&
          (Object.hasOwn(liveState.conversationDetails, id) ||
            Object.hasOwn(liveState.pendingEntries, id) ||
            Object.hasOwn(this.loadErrorsState, `conversation:${id}`) ||
            Object.hasOwn(this.loadErrorsState, `history:${id}`))
        ) {
          evictDetailIds.push(id)
        }
        if (
          !this.isConversationArtifactsProtected(id) &&
          (Object.hasOwn(this.artifactsState, id) ||
            this.requests.artifactsWatermarks.has(id) ||
            this.requests.dirtyArtifacts.has(id) ||
            Object.hasOwn(this.loadErrorsState, `artifacts:${id}`))
        ) {
          evictArtifactIds.push(id)
        }
      }
      if (evictDetailIds.length === 0 && evictArtifactIds.length === 0) return

      const plan = externalPlan ?? emptyPlan()
      if (evictDetailIds.length > 0) {
        this.live.updateLive((state) => evictConversationDetails(state, evictDetailIds), plan, true)
        for (const id of evictDetailIds) this.detailAccessOrder.delete(id)
      }
      if (evictArtifactIds.length > 0) {
        const evictArtifactSet = new Set(evictArtifactIds)
        let artifactsChanged = false
        const nextArtifacts: Record<number, ArtifactMetadata[]> = {}
        for (const [key, value] of Object.entries(this.artifactsState)) {
          const numId = Number(key)
          if (evictArtifactSet.has(numId)) artifactsChanged = true
          else nextArtifacts[numId] = value
        }
        for (const id of evictArtifactIds) {
          this.requests.artifactsWatermarks.delete(id)
          this.requests.dirtyArtifacts.delete(id)
        }
        if (artifactsChanged) {
          this.artifactsState = nextArtifacts
          for (const id of evictArtifactIds) plan.artifactIds.add(id)
          plan.domains.add('conversationArtifactsMap')
          plan.domains.add('all')
        }
      }
      let errorsChanged = false
      const nextErrors = { ...this.loadErrorsState }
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
        this.setLoadErrors(nextErrors, plan, true)
      }
      if (!deferEmit) this.emit(plan)
    } finally {
      this.pruningCaches = false
    }
  }

  private pruneUnstagedExcessDetails(plan: NotifyPlan, deferEmit: boolean): void {
    const details = this.live.getConversationDetailsMap()
    const detailKeys = Object.keys(details)
    const artifactKeys = Object.keys(this.artifactsState)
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
      const hasArtifact = Object.hasOwn(this.artifactsState, id)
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
    if (victims.size > 0) this.pruneConversationCaches(victims, plan, deferEmit)
  }
}
