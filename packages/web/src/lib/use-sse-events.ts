/**
 * SSE 实时订阅、短断线续传（bootId + seq 水位与失败回退全量 snapshot）、
 * 空闲看门狗及指数退避重连状态机 hook。
 */
import { useEffect } from 'react'
import {
  createEventSnapshotAssembler,
  parseUiPreferencesOrNull,
  type PublicArtifactMetadata,
  type ConversationLive,
  type ConversationSummary,
  type HelmxEvent,
  type HelmxEventFrame,
  type HelmxResumedFrame,
  type HelmxSnapshot,
  type HelmxTransientLiveDeltaFrame,
  type HelmxTransientLiveFrame,
  type LocalizedText,
  type NotificationEvent,
} from '@helmx/protocol/browser'
import { isConversationArchived } from '../conversation/archive-model.js'
import {
  detachAnchoredStandbyDraft,
  isAnchoredConversationProgressed,
  reconcileAnchoredStandbyDrafts,
} from '../conversation/conversation-stores.js'
import { isPageActive, readBrowserNotificationPermission, showBrowserNotification } from './browser-notification.js'
import { errorText } from './error-text.js'
import type { HelmxExternalStore } from './helmx-store.js'
import {
  applyEventFrame,
  applyResumedConversationLives,
  applySnapshot,
  applyTransientLiveDeltaFrame,
  applyTransientLiveFrame,
  extractDocErrorPluginId,
  isConfigOnlyPluginChange,
  isPluginSummaryActive,
  omitPluginDocLoadErrors,
  parseResumedConversationLives,
  sameClientHashes,
  sseClientTimings,
  type SseCursor,
} from './live-state.js'
import { planNotificationEventDelivery } from './notice-delivery-model.js'
import { evictPluginClientCache, reconcilePluginClientCache } from './plugin-client.js'
import { activeRightStageFrame, collectRightStageConversationIds } from './right-stage-model.js'
import { observeServerEpoch } from './server-clock.js'
import {
  evictSessionDocsOfConversation,
  evictSessionDocSubscriptions,
  restoreSessionDocSubscriptions,
} from './session-docs.js'
import { standbyFallbackTarget } from './space-navigation.js'
import { readResilientSseStream } from './sse-stream.js'
import { isArtifactsWatermarkCurrent, isConversationStatusActive } from './sync-watermarks.js'
import { modalConversationId, type ToastNotice } from './types.js'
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

function omitKeys<T>(prev: Record<string, T>, shouldDrop: (key: string) => boolean): Record<string, T> {
  let changed = false
  const next: Record<string, T> = {}
  for (const [k, v] of Object.entries(prev)) {
    if (shouldDrop(k)) changed = true
    else next[k] = v
  }
  return changed ? next : prev
}

function syncDeletedConversationNav(
  store: HelmxExternalStore,
  deletedId: number,
  deletedSummary: ConversationSummary | undefined,
): void {
  const fallback = standbyFallbackTarget(deletedSummary)
  const primary = store.getPrimaryTarget()
  const primaryHit = primary.kind === 'conversation' && primary.conversationId === deletedId
  const rightHit = collectRightStageConversationIds(store.getRightStage()).includes(deletedId)
  const modalHit = modalConversationId(store.getActiveModal()) === deletedId
  if (primaryHit || rightHit || modalHit) store.pendingHistoryMode = 'replace'
  if (primaryHit) store.navActions.applyPrimaryTarget(fallback)
  store.navActions.pruneConversationFromRightStage(deletedId)
  store.pruneDeletedConversation(deletedId)
  detachAnchoredStandbyDraft(deletedId)
  if (modalHit) store.actions.setActiveModal(null)
}

function handleSnapshotFrame(payload: unknown, ctx: FrameHandlerContext): void {
  if (ctx.streamState.mode !== null) throw new Error('Live connection received a duplicate snapshot control frame')
  const snap = payload as HelmxSnapshot
  if (!snap || typeof snap !== 'object' || typeof snap.bootId !== 'string' || snap.bootId === '') {
    throw new Error('Invalid kernel live snapshot format (no valid bootId)')
  }
  const { store, unreadSync } = ctx
  const prevLive = store.getLiveState()
  const prevDetails = prevLive.conversationDetails
  const nextConvIds = new Set(snap.conversations.map((c) => c.id))
  const deletedConvs = new Map<number, ConversationSummary>()
  for (const c of prevLive.conversations) if (!nextConvIds.has(c.id)) deletedConvs.set(c.id, c)

  ctx.streamState.mode = 'fresh'
  store.requests.resetOnSnapshot()
  unreadSync.unreadClearInFlight.current.clear()
  unreadSync.unreadClearedSeq.current.clear()
  reconcilePluginClientCache(snap.plugins)
  reconcileAnchoredStandbyDrafts(snap.conversations)

  const prevPluginById = new Map(prevLive.plugins.map((p) => [p.id, p]))
  const nextPluginById = new Map(snap.plugins.map((p) => [p.id, p]))
  const stalePluginIds = new Set<string>()
  for (const prev of prevLive.plugins) {
    const next = nextPluginById.get(prev.id)
    const inactive = !next || !isPluginSummaryActive(next)
    if (inactive || !sameClientHashes(prev.clientHashes, next.clientHashes) || !isPluginSummaryActive(prev)) {
      stalePluginIds.add(prev.id)
    }
    if (inactive) evictSessionDocSubscriptions(prev.id)
  }
  for (const next of snap.plugins) {
    if (!isPluginSummaryActive(next)) { stalePluginIds.add(next.id); evictSessionDocSubscriptions(next.id) }
  }
  for (const id of deletedConvs.keys()) {
    evictSessionDocsOfConversation(id)
    store.requests.artifactsWatermarks.delete(id)
    store.requests.prevVisibleConversationIds.delete(id)
  }
  for (const next of snap.plugins) {
    if (!isPluginSummaryActive(next)) continue
    const prev = prevPluginById.get(next.id)
    const becameOrReloaded = !prev || !isPluginSummaryActive(prev) || !sameClientHashes(prev.clientHashes, next.clientHashes)
    restoreSessionDocSubscriptions(next.id, { includePermanentErrors: becameOrReloaded })
  }

  store.setLoadErrors((prev) =>
    omitKeys(prev, (key) => {
      const docPluginId = extractDocErrorPluginId(key)
      if (docPluginId !== undefined) return stalePluginIds.has(docPluginId)
      if (key.startsWith('conversation:') || key.startsWith('history:') || key.startsWith('artifacts:')) {
        const id = Number(key.slice(key.indexOf(':') + 1))
        return Number.isInteger(id) && !nextConvIds.has(id)
      }
      return false
    }),
  )

  store.updateLive((state) => applySnapshot(state, snap))
  if (snap.uiPreferences !== undefined) {
    const parsed = parseUiPreferencesOrNull(snap.uiPreferences)
    if (parsed !== null) store.applyServerUiPreferences(parsed)
  }
  observeOptionalEpoch(snap.serverTime)
  observeLiveFrameClocks(snap.conversationLives)
  store.sseCursor = { bootId: snap.bootId, seq: snap.seq }
  store.setKernelBootId(snap.bootId)

  store.setConversationArtifacts((prev) => {
    let changed = false
    const next: Record<number, PublicArtifactMetadata[]> = {}
    for (const [k, list] of Object.entries(prev)) {
      const numId = Number(k)
      if (nextConvIds.has(numId)) next[numId] = list
      else changed = true
    }
    return changed ? next : prev
  })

  for (const [id, summary] of deletedConvs) syncDeletedConversationNav(store, id, summary)
  ctx.resetRetry()
  ctx.announceLive()

  const artifactsMap = store.getConversationArtifactsMap()
  for (const id of unreadSync.visibleConversationIds()) {
    const prevDetail = prevDetails[id]
    const nextSummary = snap.conversations.find((c) => c.id === id)
    const unchanged =
      prevDetail !== undefined &&
      nextSummary !== undefined &&
      !isConversationStatusActive(nextSummary.status) &&
      prevDetail.stateChangeSeq === nextSummary.stateChangeSeq &&
      prevDetail.lastEntryId !== undefined &&
      prevDetail.lastEntryId === nextSummary.lastEntryId
    if (!unchanged) {
      const silentOpt = prevDetail !== undefined ? { silent: true } : undefined
      void store.actions.loadConversationDetail(id, true, silentOpt)
      void store.actions.loadConversationArtifacts(id, silentOpt)
    } else if (artifactsMap[id] === undefined) {
      void store.actions.loadConversationArtifacts(id, { silent: true })
    } else if (!store.requests.artifactsWatermarks.has(id)) {
      store.requests.artifactsWatermarks.set(id, {
        stateChangeSeq: nextSummary.stateChangeSeq,
        lastEntryId: nextSummary.lastEntryId,
      })
    }
    unreadSync.clearVisibleConversationUnread(id)
  }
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

export function notificationEventToToastNotice(
  event: NotificationEvent,
  translate: (text: LocalizedText) => string,
): Omit<ToastNotice, 'id' | 'createdAt'> {
  const { conversationId, title, body, browser: _b, suppressWhenViewing: _s, ...rest } = event
  return {
    ...rest,
    title: translate(title),
    ...(body !== undefined ? { body: translate(body) } : {}),
    ...(conversationId !== undefined ? { target: { kind: 'conversation', conversationId } } : {}),
  }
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
    if (plan.toast !== null) store.pushNotice(plan.toast)
    if (plan.browserNotification !== null) {
      const { title, body, tag, url, target } = plan.browserNotification
      showBrowserNotification({
        title,
        ...(body !== undefined ? { body } : {}),
        ...(tag !== undefined ? { tag } : {}),
        ...(url !== undefined ? { url } : {}),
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
      store.requests.clearDocFailure(key)
      store.setLoadErrors((prev) => omitKeys(prev, (k) => k === key))
    }
  }
  if (event.type === 'models.changed' || event.type === 'profile.changed' || event.type === 'templates.changed') {
    void store.actions.refreshAssets()
  }
  if (event.type === 'ui_preferences.changed' && 'preferences' in event) {
    const parsed = parseUiPreferencesOrNull(event.preferences)
    if (parsed !== null) store.applyServerUiPreferences(parsed)
  }
  if (event.type === 'conversation.entry' && 'entry' in event && event.entry.kind === 'pi.reset') {
    const id = event.conversationId
    store.uiState.clear({ owner: 'host', key: 'reading-position', scopeKey: `conv:${id}` })
    if (unreadSync.visibleConversationIds().includes(id)) void store.actions.loadConversationDetail(id, true, { silent: true, latest: true })
  }
  if (event.type === 'conversation.upsert' && 'conversation' in event) {
    const conv = event.conversation
    if (isAnchoredConversationProgressed(conv)) detachAnchoredStandbyDraft(conv.id)
    const clearedSeq = unreadSync.unreadClearedSeq.current.get(conv.id)
    if (!conv.unread && clearedSeq !== undefined && conv.stateChangeSeq > clearedSeq) {
      unreadSync.unreadClearedSeq.current.delete(conv.id)
    }
    if (unreadSync.visibleConversationIds().includes(conv.id)) {
      if (!isConversationStatusActive(conv.status)) {
        const cached = store.getConversationArtifactsMap()[conv.id]
        if (!isArtifactsWatermarkCurrent(cached, conv, store.requests.artifactsWatermarks.get(conv.id))) {
          void store.actions.loadConversationArtifacts(conv.id)
        }
      }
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
  if (deletedId !== undefined) {
    unreadSync.unreadClearInFlight.current.delete(deletedId)
    unreadSync.unreadClearedSeq.current.delete(deletedId)
    const dropKeys = new Set([`conversation:${deletedId}`, `history:${deletedId}`, `artifacts:${deletedId}`])
    for (const k of dropKeys) store.requests.abortRequestKey(k)
    store.requests.artifactsWatermarks.delete(deletedId)
    store.requests.prevVisibleConversationIds.delete(deletedId)
    syncDeletedConversationNav(store, deletedId, deletedSummary)
    store.setLoadErrors((prev) => omitKeys(prev, (k) => dropKeys.has(k)))
    store.setConversationArtifacts((prev) => {
      if (!Object.hasOwn(prev, deletedId)) return prev
      const next = { ...prev }
      delete next[deletedId]
      return next
    })
    evictSessionDocsOfConversation(deletedId)
  }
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
  const deletedEvent = frame.event.type === 'conversation.deleted' && 'conversationId' in frame.event ? frame.event : undefined
  const deletedSummary = deletedEvent ? prevLive.conversations.find((c) => c.id === deletedEvent.conversationId) : undefined
  const upsertEvent = frame.event.type === 'conversation.upsert' && 'conversation' in frame.event ? frame.event : undefined
  const prevUpserted = upsertEvent ? prevLive.conversations.find((c) => c.id === upsertEvent.conversation.id) : undefined
  const archivedSummary =
    upsertEvent && prevUpserted && !isConversationArchived(prevUpserted) && isConversationArchived(upsertEvent.conversation)
      ? upsertEvent.conversation
      : undefined
  const pluginChanged = frame.event.type === 'plugin.changed' && 'plugin' in frame.event ? frame.event : undefined
  const configOnlyPluginChange =
    pluginChanged !== undefined &&
    Array.isArray(pluginChanged.ui) &&
    isConfigOnlyPluginChange(
      prevLive.plugins.find((p) => p.id === pluginChanged.plugin.id),
      prevLive.uiContributions.filter((item) => item.pluginId === pluginChanged.plugin.id),
      pluginChanged.plugin,
      pluginChanged.ui,
    )

  store.updateLive((s) => applyEventFrame(s, frame, { pendingDetailIds: store.requests.loadingDetailIds }))
  const nextSeq = store.getLiveState().seq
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
  dispatchFrameSideEffects(frame.event, deletedEvent?.conversationId, deletedSummary, archivedSummary, configOnlyPluginChange, ctx)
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
        hadLiveSession = true
        store.runInBatch(() => {
          store.setSseConnected(true)
          store.setConnectionError(null)
          store.setSseConnectionMeta({ ssePhase: 'connected', sseReconnectAttempt: 0 })
        })
      }
      const ctx: FrameHandlerContext = { store, unreadSync: syncFacade, streamState, announceLive, resetRetry: () => { retry = 0 } }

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
        myController.abort()
      } finally {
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
