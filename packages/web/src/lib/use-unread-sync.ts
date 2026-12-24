import { useCallback, useEffect, useRef, type MutableRefObject } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { createWebTranslator } from '../i18n/catalog.js'
import { conversationsApi } from './api.js'
import { isPageActive } from './browser-notification.js'
import { activeRightStageFrame } from './right-stage-model.js'
import { useHelmxSelector } from './store-context.js'
import { errorText } from './error-text.js'
import type { HelmxExternalStore } from './helmx-store.js'
import { isArtifactsWatermarkCurrent } from './sync-watermarks.js'
import { modalConversationId, type ActiveModal, type ResolvedTarget, type RightStageState } from './types.js'

export interface UseUnreadSyncOptions {
  store: HelmxExternalStore
  authenticated: boolean
  primaryTarget: ResolvedTarget
  rightOpen: boolean
  rightStage: RightStageState
  activeModal: ActiveModal
}

export interface UseUnreadSyncResult {
  unreadClearInFlight: MutableRefObject<Set<number>>
  unreadClearedSeq: MutableRefObject<Map<number, number>>
  visibleConversationIds: () => number[]
  clearVisibleConversationUnread: (id: number, candidate?: ConversationSummary) => void
  resetUnreadSync: () => void
}

export function useUnreadSync({
  store,
  authenticated,
  primaryTarget,
  rightOpen,
  rightStage,
  activeModal,
}: UseUnreadSyncOptions): UseUnreadSyncResult {
  const paneIds = useHelmxSelector((s) => s.visiblePaneConversationIds)
  const readingTarget = useHelmxSelector((s) => s.readingPaneTarget)
  const unreadClearInFlight = useRef(new Set<number>())
  const unreadClearedSeq = useRef(new Map<number, number>())

  const visibleConversationIds = useCallback((): number[] => {
    const ids = new Set(store.getState().visiblePaneConversationIds)
    const primary = store.getPrimaryTarget()
    if (primary.kind === 'conversation') ids.add(primary.conversationId)
    if (store.getRightOpen()) {
      const activeRight = activeRightStageFrame(store.getRightStage())
      if (activeRight?.kind === 'conversation') ids.add(activeRight.conversationId)
    }
    const modalConvId = modalConversationId(store.getActiveModal())
    if (modalConvId !== undefined) ids.add(modalConvId)
    return [...ids]
  }, [store])

  const resetUnreadSync = useCallback(() => {
    unreadClearInFlight.current.clear()
    unreadClearedSeq.current.clear()
  }, [])

  const clearVisibleConversationUnread = useCallback(
    function clearUnread(id: number, candidate?: ConversationSummary): void {
      // Monitoring a live pane is independent of acknowledging its result, including after SSE reconnect.
      const { readingPaneTarget, visiblePaneConversationIds } = store.getState()
      if (readingPaneTarget !== null || visiblePaneConversationIds.includes(id)) {
        if (readingPaneTarget?.kind !== 'conversation' || readingPaneTarget.conversationId !== id) return
      }
      const summary = candidate ?? store.getConversationSummary(id)
      if (!summary) return
      const clearedSeq = unreadClearedSeq.current.get(id)
      if (!summary.unread) {
        if (clearedSeq !== undefined && summary.stateChangeSeq > clearedSeq) unreadClearedSeq.current.delete(id)
        return
      }
      if (!store.getAuthenticated() || !isPageActive() || unreadClearInFlight.current.has(id)) return
      if (clearedSeq !== undefined && summary.stateChangeSeq <= clearedSeq) return
      const epoch = store.requests.sessionEpoch
      const requestedSeq = summary.stateChangeSeq
      unreadClearInFlight.current.add(id)
      void conversationsApi
        .patch(id, { unread: false })
        .then((updated) => {
          if (epoch !== store.requests.sessionEpoch) return
          unreadClearInFlight.current.delete(id)
          const ackSeq = Math.max(
            requestedSeq,
            typeof updated?.stateChangeSeq === 'number' && updated.unread === false ? updated.stateChangeSeq : requestedSeq,
          )
          unreadClearedSeq.current.set(id, ackSeq)
          if (updated?.unread === false) {
            store.updateLive((s) => {
              const cur = s.conversations.find((c) => c.id === id)
              if (!cur || (typeof updated.stateChangeSeq === 'number' && cur.stateChangeSeq > updated.stateChangeSeq)) return s
              return { ...s, conversations: s.conversations.map((c) => (c.id === id ? { ...c, ...updated } : c)) }
            })
          }
          const latest = store.getConversationSummary(id)
          if (latest?.unread && latest.stateChangeSeq > ackSeq && visibleConversationIds().includes(id)) {
            unreadClearedSeq.current.set(id, ackSeq)
            clearUnread(id, latest)
          }
        })
        .catch((err: unknown) => {
          if (epoch !== store.requests.sessionEpoch) return
          unreadClearInFlight.current.delete(id)
          store.pushNotice({
            type: 'notification',
            level: 'error',
            title: createWebTranslator(store.getLocale())('shell.unread.markFailed'),
            body: errorText(err),
          })
        })
    },
    [store, visibleConversationIds],
  )

  useEffect(() => {
    if (!authenticated) return
    const ensureArtifacts = (id: number) => {
      if (!isArtifactsWatermarkCurrent(store.getConversationArtifactsMap()[id], store.getConversationSummary(id), store.requests.artifactsWatermarks.get(id))) {
        void store.actions.loadConversationArtifacts(id)
      }
    }
    const visible = visibleConversationIds()
    for (const id of visible) {
      void store.actions.loadConversationDetail(id)
      ensureArtifacts(id)
      clearVisibleConversationUnread(id)
    }
    if (rightOpen) {
      const right = activeRightStageFrame(rightStage)
      if (right?.kind === 'workbench' && right.conversationId !== undefined && !visible.includes(right.conversationId)) {
        ensureArtifacts(right.conversationId)
      }
    }
  }, [authenticated, primaryTarget, rightOpen, rightStage, activeModal, store, visibleConversationIds, clearVisibleConversationUnread, paneIds])

  useEffect(() => {
    if (readingTarget?.kind === 'conversation') clearVisibleConversationUnread(readingTarget.conversationId)
  }, [readingTarget, clearVisibleConversationUnread])

  useEffect(() => {
    if (!authenticated || typeof document === 'undefined' || typeof window === 'undefined') return
    const onActive = () => {
      if (!isPageActive()) return
      for (const id of visibleConversationIds()) clearVisibleConversationUnread(id)
    }
    document.addEventListener('visibilitychange', onActive)
    window.addEventListener('focus', onActive)
    return () => {
      document.removeEventListener('visibilitychange', onActive)
      window.removeEventListener('focus', onActive)
    }
  }, [authenticated, visibleConversationIds, clearVisibleConversationUnread])

  return { unreadClearInFlight, unreadClearedSeq, visibleConversationIds, clearVisibleConversationUnread, resetUnreadSync }
}
