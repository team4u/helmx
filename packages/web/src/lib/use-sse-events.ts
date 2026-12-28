/**
 * SSE 实时订阅、短断线续传（bootId + seq 水位与快照回退）、
 * 空闲看门狗及指数退避重连状态机 hook。
 */
import { useEffect } from 'react'
import {
  omitUndefined,
  createEventSnapshotAssembler,
  parseUiPreferencesOrNull,
  type ConversationLive,
  type ConversationSummary,
  type HelmxEvent,
  type HelmxEventFrame,
  type HelmxResumedFrame,
  type HelmxSnapshot,
  type HelmxTransientLiveDeltaFrame,
  type HelmxTransientLiveFrame,
} from '@helmx/protocol/browser'
import { isConversationArchived } from '../conversation/archive-model.js'
import {
  detachAnchoredStandbyDraft, isAnchoredConversationProgressed, reconcileAnchoredStandbyDrafts,
} from '../conversation/agent-standby/standby-drafts.js'
import { isPageActive, readBrowserNotificationPermission, showBrowserNotification } from './browser-notification.js'
import { changeSummary, conversationIndex } from './conversation-index.js'
import { errorText } from './error-text.js'
import type { HelmxExternalStore } from './helmx-store.js'
import {
  applyEventFrame,
  applyResumedConversationLives,
  applySnapshot,
  applyTransientLiveDeltaFrame,
  applyTransientLiveFrame,
  extractDocErrorPluginId,
  evictConversationDetails,
  withoutKeys,
  isPluginSummaryActive,
  omitPluginDocLoadErrors,
  parseResumedConversationLives,
  pluginChanges,
  sseClientTimings,
  type SseCursor,
} from './live-state.js'
import { planNotificationEventDelivery } from './notice-delivery-model.js'
import { evictPluginClientCache, reconcilePluginClientCache } from './plugin-client.js'
import { activeRightStageFrame } from './right-stage-model.js'
import { observeServerEpoch } from './server-clock.js'
import {
  evictSessionDocsOfConversation,
  reconcileSessionDocs,
  evictSessionDocSubscriptions,
  restoreSessionDocSubscriptions,
} from './session-docs.js'
import { standbyFallbackTarget } from './space-navigation.js'
import { readResilientSseStream } from './sse-stream.js'
import { artifactWatermark, ensureConversationArtifacts, isCurrentAtRest, isConversationStatusActive } from './sync-watermarks.js'
import type { UseUnreadSyncResult } from './use-unread-sync.js'

export interface UseSseEventsOptions {
  store: HelmxExternalStore
  authenticated: boolean
  logout: () => void
  unreadSync: Pick<
    UseUnreadSyncResult,
    'unreadClearInFlight' | 'unreadClearedSeq' | 'visibleConversationIds' | 'clearVisibleConversationUnread'
  >
}

interface StreamSessionState {
  mode: 'fresh' | 'resumed' | null
  resumedHeadSeq: number
  liveAnnounced: boolean
  pendingResumedLives: Record<number, ConversationLive> | null
}

interface FrameHandlerContext {
  store: HelmxExternalStore
  unreadSync: UseSseEventsOptions['unreadSync']
  streamState: StreamSessionState
  signal: AbortSignal
  announceLive: () => void
  resetRetry: () => void
}

const buildSseEventsUrl = (cursor: SseCursor | null): string =>
  cursor ? `/api/events?afterSeq=${cursor.seq}&bootId=${encodeURIComponent(cursor.bootId)}` : '/api/events'

const computeReconnectBackoffMs = (retry: number): number =>
  Math.min(sseClientTimings.reconnectBaseMs * 2 ** retry, sseClientTimings.reconnectCapMs) +
  Math.random() * sseClientTimings.reconnectJitterMs

function observeLiveFrameClocks(lives: ReadonlyArray<{ updatedAt?: unknown }> | undefined): void {
  if (!Array.isArray(lives)) return
  for (const live of lives) if (typeof live?.updatedAt === 'number') observeServerEpoch(live.updatedAt)
}

function observeOptionalEpoch(serverTime: unknown): void {
  if (typeof serverTime === 'number' && Number.isFinite(serverTime) && serverTime > 0) observeServerEpoch(serverTime)
}

function handleSnapshotFrame(payload: unknown, ctx: FrameHandlerContext): void {
  if (ctx.streamState.mode !== null) throw new Error('Live connection received a duplicate snapshot control frame')
  const snap = payload as HelmxSnapshot
  if (!snap || typeof snap !== 'object' || typeof snap.bootId !== 'string' || snap.bootId === '') {
    throw new Error('Invalid kernel live snapshot format (no valid bootId)')
  }
  const { store, unreadSync } = ctx
  const prevLive = store.getLiveState()
  // Validate the replacement before invalidating any retained resource.
  const nextLive = applySnapshot(prevLive, snap)
  const prevDetails = prevLive.conversationDetails
  const prevPlugins = store.getState().pluginById
  const coverage = snap.conversationCoverage ?? 'complete'
  const sparse = coverage === 'sparse'
  const nextConvIds = new Set(snap.conversations.map((c) => c.id))
  const missingFromSnapshot = (id: number): boolean => !sparse && !nextConvIds.has(id)
  const deletedIds = store.navActions.acceptConversationSnapshot(nextConvIds, coverage)

  ctx.streamState.mode = 'fresh'
  store.requests.resetOnSnapshot(snap)
  unreadSync.unreadClearInFlight.current.clear()
  unreadSync.unreadClearedSeq.current.clear()
  reconcilePluginClientCache(snap.plugins)
  if (sparse) {
    for (const summary of snap.conversations) {
      if (isAnchoredConversationProgressed(summary)) detachAnchoredStandbyDraft(summary.id)
    }
  } else reconcileAnchoredStandbyDrafts(snap.conversations)

  const changes = pluginChanges(prevPlugins, snap.plugins, 'snapshot')
  reconcileSessionDocs(changes, deletedIds)
  for (const id of deletedIds) {
    store.requests.forgetConversation(id)
    store.requestActions.conversationSummaries.observeFrame(id, snap.seq, true)
  }

  store.setLoadErrors((prev) =>
    withoutKeys(prev, Object.keys(prev).filter(key => {
      const docPluginId = extractDocErrorPluginId(key)
      if (docPluginId !== undefined) return prevPlugins.has(docPluginId) ? changes.invalidatedDocPluginIds.has(docPluginId) : changes.inactivePluginIds.has(docPluginId)
      if (key.startsWith('conversation:') || key.startsWith('history:') || key.startsWith('artifacts:')) {
        const id = Number(key.slice(key.indexOf(':') + 1))
        return Number.isInteger(id) && missingFromSnapshot(id)
      }
      return false
    })),
  )

  store.observeConversationSnapshot(snap, nextLive.conversations)
  store.updateLive(() => sparse ? { ...nextLive, conversationDetails: { ...prevDetails, ...nextLive.conversationDetails } } : nextLive)
  if (snap.uiPreferences !== undefined) {
    const parsed = parseUiPreferencesOrNull(snap.uiPreferences)
    if (parsed !== null) store.applyServerUiPreferences(parsed)
  }
  observeOptionalEpoch(snap.serverTime)
  observeLiveFrameClocks(snap.conversationLives)
  const cursor = store.sseCursor = { bootId: snap.bootId, seq: snap.seq }
  store.setKernelBootId(snap.bootId)

  store.setConversationArtifacts(prev => withoutKeys(prev, Object.keys(prev).map(Number).filter(missingFromSnapshot)))

  if (deletedIds.size) {
    const previousSummaries = conversationIndex(prevLive.conversations)
    for (const id of deletedIds) store.navActions.applyConversationDeletion(id, previousSummaries.get(id) ?? prevDetails[id])
  }
  ctx.resetRetry()
  const readTargets = new Set(unreadSync.visibleConversationIds())
  const detailTargets = new Set(sparse ? [] : readTargets)
  // Embedded readers retain detail without participating in read receipts.
  for (const id of nextConvIds) if (readTargets.has(id) || store.hasDetailListeners(id)) detailTargets.add(id)
  for (const id of detailTargets) refreshSnapshotReader(id, readTargets.has(id), prevLive.seq < 0, ctx)

  if (sparse && verifySparseSnapshot(cursor, nextConvIds, prevLive.conversations, ctx) && store.getHomeLandingPending()) return
  ctx.announceLive()
}

function refreshSnapshotReader(id: number, visible: boolean, initial: boolean, { store, unreadSync }: FrameHandlerContext): void {
  const detail = store.getConversationDetail(id)
  const summary = store.getConversationSummary(id)
  if (!isCurrentAtRest(summary, detail)) {
    void store.actions.loadConversationDetail(id, true, detail ? { silent: true } : undefined)
  } else if (visible && initial && summary && store.getConversationArtifactsMap()[id] && !store.requests.artifactsWatermarks.has(id)) {
    // Before the first snapshot, deep links can finish both reads without a summary to sample.
    store.requests.artifactsWatermarks.set(id, artifactWatermark(summary))
  }
  if (visible) {
    ensureConversationArtifacts(store, id, detail !== undefined)
    unreadSync.clearVisibleConversationUnread(id)
  }
}

function verifySparseSnapshot(cursor: SseCursor, nextIds: ReadonlySet<number>, previous: ConversationSummary[], ctx: FrameHandlerContext): boolean {
  const { store, signal, unreadSync } = ctx
  const ids = [...store.collectConversationSnapshotTargets()].filter(id =>
    Number.isSafeInteger(id) && id > 0 && !nextIds.has(id) && !store.isConversationKnownDeleted(id))
  if (ids.length === 0) return false
  const previousById = conversationIndex(previous)
  const fallbacks = new Map(ids.map(id => [id, previousById.get(id)]))
  const epoch = store.requests.sessionEpoch
  const invalidateResume = () => {
    // Replaying events alone cannot finish a cancelled sparse directory check.
    if (epoch === store.requests.sessionEpoch) store.sseCursor = null
  }
  signal.addEventListener('abort', invalidateResume, { once: true })
  void store.requestActions.conversationSummaries.verifySnapshot(ids, cursor, signal, (id, summary, seq) => {
    if (summary) {
      store.navActions.observeConversationUpsert(id)
      store.updateLive(live => ({ ...live, conversations: changeSummary(live.conversations, id, summary) }))
      if (isAnchoredConversationProgressed(summary)) detachAnchoredStandbyDraft(id)
      const visible = unreadSync.visibleConversationIds().includes(id)
      if (visible || store.hasDetailListeners(id)) refreshSnapshotReader(id, visible, false, ctx)
    } else {
      const fallback = store.getConversationDetail(id) ?? fallbacks.get(id)
      store.observeConversationDeletion(id, seq)
      store.requestActions.conversationSummaries.observeFrame(id, seq, true)
      store.updateLive(live => evictConversationDetails({
        ...live,
        conversationLives: withoutKeys(live.conversationLives, [id]),
        pendingAsks: live.pendingAsks.filter(ask => ask.conversationId !== id),
      }, [id]))
      cleanUpDeletedConversation(id, fallback, ctx)
    }
  }).then(() => {
    signal.removeEventListener('abort', invalidateResume)
    if (!signal.aborted && epoch === store.requests.sessionEpoch && store.getAuthenticated()) ctx.announceLive()
  })
  return true
}

function handleResumedFrame(payload: unknown, ctx: FrameHandlerContext): void {
  if (ctx.streamState.mode !== null) throw new Error('Live connection received a duplicate resumed control frame')
  const { store } = ctx
  const resumed = payload as HelmxResumedFrame
  const current = store.sseCursor
  if (
    !current ||
    !resumed ||
    typeof resumed !== 'object' ||
    resumed.bootId !== current.bootId ||
    resumed.seq !== current.seq ||
    !Number.isSafeInteger(resumed.headSeq) ||
    resumed.headSeq < current.seq
  ) {
    throw new Error('Live connection resume handshake mismatch; full re-sync in progress')
  }
  ctx.streamState.mode = 'resumed'
  ctx.streamState.resumedHeadSeq = resumed.headSeq
  const parsedLives = parseResumedConversationLives(resumed)
  if (parsedLives !== null && store.getLiveState().seq >= resumed.headSeq) {
    ctx.streamState.pendingResumedLives = null
    store.updateLive((s) => applyResumedConversationLives(s, parsedLives))
  } else {
    ctx.streamState.pendingResumedLives = parsedLives
  }
  observeOptionalEpoch(resumed.serverTime)
  observeLiveFrameClocks(resumed.conversationLives)
  ctx.resetRetry()
  if (store.getLiveState().seq >= resumed.headSeq) ctx.announceLive()
}

function dispatchFrameSideEffects(
  event: HelmxEvent,
  deletedId: number | undefined,
  deletedSummary: ConversationSummary | undefined,
  archivedSummary: ConversationSummary | undefined,
  configOnlyPluginChange: boolean,
  ctx: FrameHandlerContext,
): void {
  const { store, unreadSync } = ctx
  if (event.type === 'notification' && 'title' in event) {
    const auth = store.getAuthSlice()
    const prefs = store.getPrefsSlice()
    const nav = store.getNavSlice()
    const plan = planNotificationEventDelivery({
      event,
      locale: prefs.locale,
      conversations: store.getConversations(),
      primaryTarget: nav.primaryTarget,
      rightStage: nav.rightStage,
      rightCollapsed: nav.rightCollapsed,
      authenticated: auth.authenticated,
      quietNotifyEnabled: prefs.quietNotifyEnabled,
      permission: readBrowserNotificationPermission(),
      sseConnected: auth.sseConnected,
      pageActive: isPageActive(),
    })
    if (plan.toast !== null) store.pushNotice({ ...plan.toast, source: 'event' })
    if (plan.dismissToast !== undefined) store.dismissMatchingNotice({ ...plan.dismissToast, source: 'event' })
    if (plan.browserNotification !== null) {
      const { title, body, tag, url, target } = plan.browserNotification
      showBrowserNotification({
        title,
        ...omitUndefined({ body, tag, url }),
        ...(target !== null ? { onClick: () => store.actions.openTarget(target) } : {}),
      })
    }
  }
  if (event.type === 'plugin.changed' && 'plugin' in event && !configOnlyPluginChange) {
    store.requests.invalidatePluginDocRequests(event.plugin.id)
    store.setLoadErrors((prev) => omitPluginDocLoadErrors(prev, new Set([event.plugin.id])))
    evictPluginClientCache(event.plugin.id)
    if (isPluginSummaryActive(event.plugin)) restoreSessionDocSubscriptions(event.plugin.id)
    else evictSessionDocSubscriptions(event.plugin.id)
    void store.actions.refreshAssets()
  }
  if (event.type === 'plugin.doc.updated' && 'doc' in event) {
    if (store.getLiveState().plugins.some((p) => p.id === event.doc.pluginId && isPluginSummaryActive(p))) {
      const key = `doc:${event.doc.pluginId}/${event.doc.name}`
      store.requests.acceptPluginDoc(key)
      store.reportLoad(key)
    }
  }
  if (event.type === 'models.changed' || event.type === 'profile.changed' || event.type === 'templates.changed') {
    void store.actions.refreshAssets()
  }
  if (event.type === 'ui_preferences.changed' && 'preferences' in event) {
    const parsed = parseUiPreferencesOrNull(event.preferences)
    if (parsed !== null) store.applyServerUiPreferences(parsed)
  }
  if (event.type === 'conversation.entry' && 'entry' in event && (event.entry.kind === 'pi.reset' || event.entry.kind === 'helmx.rewind')) {
    const id = event.conversationId
    store.requests.abortRequestKey(`conversation:${id}`)
    store.requests.abortRequestKey(`history:${id}`)
    store.uiState.clear({ owner: 'host', key: 'reading-position', scopeKey: `conv:${id}` })
    if (store.hasDetailListeners(id) || unreadSync.visibleConversationIds().includes(id)) {
      void store.actions.loadConversationDetail(id, true, { silent: true, latest: true })
    }
  }
  if (event.type === 'conversation.upsert' && 'conversation' in event) {
    const conv = event.conversation
    store.navActions.observeConversationUpsert(conv.id)
    if (isAnchoredConversationProgressed(conv)) detachAnchoredStandbyDraft(conv.id)
    const clearedSeq = unreadSync.unreadClearedSeq.current.get(conv.id)
    if (!conv.unread && clearedSeq !== undefined && conv.stateChangeSeq > clearedSeq) {
      unreadSync.unreadClearedSeq.current.delete(conv.id)
    }
    if (unreadSync.visibleConversationIds().includes(conv.id)) {
      if (!isConversationStatusActive(conv.status)) ensureConversationArtifacts(store, conv.id)
      if (conv.unread) unreadSync.clearVisibleConversationUnread(conv.id, conv)
    }
  }
  if (archivedSummary) {
    const fallback = standbyFallbackTarget(archivedSummary)
    const primary = store.getPrimaryTarget()
    const rightStage = store.getRightStage()
    const activeRight = activeRightStageFrame(rightStage)
    const primaryHit = primary.kind === 'conversation' && primary.conversationId === archivedSummary.id
    const rightTopHit = activeRight?.kind === 'conversation' && activeRight.conversationId === archivedSummary.id
    if (primaryHit || rightTopHit) store.pendingHistoryMode = 'replace'
    if (primaryHit) store.navActions.applyPrimaryTarget(fallback)
    if (rightTopHit) {
      store.navActions.pruneConversationFromRightStage(archivedSummary.id)
      if (rightStage.tabs.length === 1 && archivedSummary.parentConversationId === undefined) {
        store.navActions.openTarget(fallback, { split: true, focus: false })
      }
    }
  }
  if (deletedId !== undefined) cleanUpDeletedConversation(deletedId, deletedSummary, ctx)
}

function cleanUpDeletedConversation(id: number, summary: ConversationSummary | undefined, { store, unreadSync }: FrameHandlerContext): void {
  unreadSync.unreadClearInFlight.current.delete(id)
  unreadSync.unreadClearedSeq.current.delete(id)
  const dropKeys = store.requests.abortConversation(id)
  store.requests.forgetConversation(id)
  store.navActions.applyConversationDeletion(id, summary)
  detachAnchoredStandbyDraft(id)
  store.setLoadErrors(prev => withoutKeys(prev, dropKeys))
  store.setConversationArtifacts(prev => withoutKeys(prev, [id]))
  evictSessionDocsOfConversation(id)
}

function handleEventFrame(payload: unknown, ctx: FrameHandlerContext): void {
  if (ctx.streamState.mode === null) throw new Error('Live connection missing the initial snapshot')
  const frame = payload as HelmxEventFrame
  if (!frame || typeof frame !== 'object' || !frame.event || typeof frame.event !== 'object' || typeof frame.event.type !== 'string') {
    throw new Error('Invalid live event frame format (missing event)')
  }
  const { store } = ctx
  const prevLive = store.getLiveState()
  const oldSeq = prevLive.seq
  const { event } = frame
  const deletedId = event.type === 'conversation.deleted' && 'conversationId' in event ? event.conversationId : undefined
  const deletedSummary = deletedId === undefined ? undefined : store.getConversationSummary(deletedId) ?? prevLive.conversationDetails[deletedId]
  const changed = event.type === 'conversation.upsert' && 'conversation' in event ? event.conversation : undefined
  const before = changed && store.getConversationSummary(changed.id)
  const archivedSummary = changed && before && !isConversationArchived(before) && isConversationArchived(changed) ? changed : undefined

  const reading = event.type === 'conversation.entry' && 'entry' in event && store.isReadingTimeline(event.conversationId)
  store.updateLive((s) => applyEventFrame(s, frame, { pendingDetailIds: store.requests.loadingDetailIds, reading }))
  const { seq: nextSeq, uiContributions } = store.getLiveState()
  if (store.sseCursor && nextSeq > store.sseCursor.seq) store.sseCursor = { bootId: store.sseCursor.bootId, seq: nextSeq }
  if (ctx.streamState.mode === 'resumed' && nextSeq >= ctx.streamState.resumedHeadSeq) {
    if (ctx.streamState.pendingResumedLives !== null) {
      const pending = ctx.streamState.pendingResumedLives
      ctx.streamState.pendingResumedLives = null
      store.updateLive((s) => applyResumedConversationLives(s, pending))
    }
    ctx.announceLive()
  }
  if (frame.seq <= oldSeq) return
  if (changed) {
    store.observeConversationUpsert(changed.id, frame.seq)
    store.requestActions.conversationSummaries.observeFrame(changed.id, frame.seq, false)
  }
  if (deletedId !== undefined) {
    store.observeConversationDeletion(deletedId, frame.seq)
    store.requestActions.conversationSummaries.observeFrame(deletedId, frame.seq, true)
  }
  // A plugin.changed frame keeps the contribution array only for a config-only change.
  dispatchFrameSideEffects(event, deletedId, deletedSummary, archivedSummary, uiContributions === prevLive.uiContributions, ctx)
}

export function useSseEvents({ store, authenticated, logout, unreadSync }: UseSseEventsOptions): void {
  const { unreadClearInFlight, unreadClearedSeq, visibleConversationIds, clearVisibleConversationUnread } = unreadSync

  useEffect(() => {
    if (!authenticated) return
    let active = true
    let retry = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let controller: AbortController | undefined
    let connecting = false
    let immediateReconnect = false
    let hadLiveSession = false
    let lastDataAt = 0
    const syncFacade = { unreadClearInFlight, unreadClearedSeq, visibleConversationIds, clearVisibleConversationUnread }

    const connect = async (): Promise<void> => {
      connecting = true
      lastDataAt = Date.now()
      controller = new AbortController()
      const myController = controller
      store.setSseConnectionMeta({ ssePhase: hadLiveSession || retry > 0 ? 'reconnecting' : 'connecting', sseReconnectAttempt: retry })
      let loggedOut = false
      const cursor = store.sseCursor
      const streamState: StreamSessionState = { mode: null, resumedHeadSeq: 0, liveAnnounced: false, pendingResumedLives: null }
      const announceLive = (): void => {
        if (streamState.liveAnnounced) return
        streamState.liveAnnounced = true
        // Full snapshots omit the asset catalog. Login loads it once, and incremental resume replays change events.
        if (hadLiveSession && streamState.mode === 'fresh') void store.actions.refreshAssets()
        hadLiveSession = true
        store.runInBatch(() => {
          store.setSseConnected(true)
          store.setConnectionError(null)
          store.setSseConnectionMeta({ ssePhase: 'connected', sseReconnectAttempt: 0 })
        })
      }
      const ctx: FrameHandlerContext = { store, unreadSync: syncFacade, streamState, signal: myController.signal, announceLive, resetRetry: () => { retry = 0 } }

      const assembleSnapshot = createEventSnapshotAssembler()
      try {
        await readResilientSseStream({
          url: buildSseEventsUrl(cursor),
          signal: myController.signal,
          idleTimeoutMs: sseClientTimings.idleTimeoutMs,
          idleErrorMessage: 'Live connection idle timeout; reconnecting',
          closedErrorMessage: 'Live connection lost; re-syncing',
          isActive: () => active,
          onUnauthorized: () => { loggedOut = true; logout() },
          onTokenRotated: () => { immediateReconnect = true },
          onResponse: (res) => {
            if (cursor !== null && res.status === 400) {
              store.sseCursor = null
              throw new Error('Live resume request rejected by the kernel (HTTP 400); falling back to full re-sync')
            }
            return 'continue'
          },
          onOpen: () => { lastDataAt = Date.now() },
          onChunk: () => { lastDataAt = Date.now() },
          batchPush: (run) => store.runInBatch(run),
          onMessage: (message) => {
            try {
              const frame = assembleSnapshot(message.event, JSON.parse(message.data))
              if (!frame) return
              const { event, payload } = frame
              if (event === 'snapshot') handleSnapshotFrame(payload, ctx)
              else if (event === 'resumed') handleResumedFrame(payload, ctx)
              else if (event === 'conversation.live') {
                if (streamState.mode === null) throw new Error('Live connection missing the initial snapshot')
                store.updateLive((s) => applyTransientLiveFrame(s, payload as HelmxTransientLiveFrame))
                observeLiveFrameClocks([(payload as HelmxTransientLiveFrame).live])
              } else if (event === 'conversation.live.delta') {
                if (streamState.mode === null) throw new Error('Live connection missing the initial snapshot')
                const f = payload as HelmxTransientLiveDeltaFrame
                store.updateLive((s) => applyTransientLiveDeltaFrame(s, f))
                observeLiveFrameClocks([f?.delta])
              } else {
                handleEventFrame(payload, ctx)
              }
            } catch (error) {
              store.sseCursor = null
              throw error
            }
          },
        })
      } catch (error) {
        if (active && !myController.signal.aborted) store.setConnectionError(errorText(error))
      } finally {
        myController.abort()
        connecting = false
        controller = undefined
        if (active && !loggedOut) {
          store.setSseConnected(false)
          if (immediateReconnect) {
            immediateReconnect = false
            retry = 0
            store.setSseConnectionMeta({ ssePhase: 'reconnecting', sseReconnectAttempt: 1 })
            void connect()
          } else {
            const backoff = computeReconnectBackoffMs(retry)
            retry += 1
            store.setSseConnectionMeta({ ssePhase: 'reconnecting', sseReconnectAttempt: retry })
            timer = setTimeout(() => { timer = undefined; void connect() }, backoff)
          }
        }
      }
    }

    const wakeup = (opts?: { force?: boolean }): void => {
      if (!active || immediateReconnect) return
      if (timer !== undefined) { clearTimeout(timer); timer = undefined; retry = 0; void connect(); return }
      if (connecting && controller) {
        if (opts?.force === true || Date.now() - lastDataAt >= sseClientTimings.staleWakeupMs) {
          immediateReconnect = true
          controller.abort()
        }
        return
      }
      retry = 0
      void connect()
    }

    store.registerSseWakeup(wakeup)
    const onOnline = (): void => wakeup()
    const onVisibility = (): void => { if (typeof document === 'undefined' || !document.hidden) wakeup() }
    if (typeof window !== 'undefined') window.addEventListener('online', onOnline)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)

    void connect()
    return () => {
      active = false
      store.registerSseWakeup(null)
      if (timer !== undefined) clearTimeout(timer)
      if (typeof window !== 'undefined') window.removeEventListener('online', onOnline)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
      controller?.abort()
    }
  }, [authenticated, store, logout, unreadClearInFlight, unreadClearedSeq, visibleConversationIds, clearVisibleConversationUnread])
}
