/**
 * Foreground-visibility-gated automatic unread clearing and visible-conversation
 * first-load sync hook.
 */
import { useCallback, useEffect, useRef, type MutableRefObject } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { createWebTranslator } from '../i18n/catalog.js'
import { conversationsApi } from './api.js'
import { isPageActive } from './browser-notification.js'
import { activeRightStageFrame } from './right-stage-model.js'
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
  const unreadClearInFlight = useRef(new Set<number>())
  const unreadClearedSeq = useRef(new Map<number, number>())

  const visibleConversationIds = useCallback((): number[] => {
    const ids = new Set<number>()
    const primary = store.getPrimaryTarget()
    if (primary.kind === 'conversation') ids.add(primary.conversationId)
    if (store.getRightOpen()) {
      const activeRight = activeRightStageFrame(store.getRightStage())
      if (activeRight?.kind === 'conversation') {
        ids.add(activeRight.conversationId)
      }
    }
    const modalConvId = modalConversationId(store.getActiveModal())
    if (modalConvId !== undefined) ids.add(modalConvId)
    return [...ids]
  }, [store])

  const resetUnreadSync = useCallback(() => {
    unreadClearInFlight.current.clear()
    unreadClearedSeq.current.clear()
  }, [])

  /**
   * Foreground-visibility-gated automatic unread clearing (single-flight +
   * stateChangeSeq watermark dedup).
   */
  const clearVisibleConversationUnread = useCallback(
    function clearUnread(id: number, candidate?: ConversationSummary): void {
      const summary = candidate ?? store.getConversationSummary(id)
      if (summary === undefined) return
      if (!summary.unread) {
        const clearedSeq = unreadClearedSeq.current.get(id)
        if (clearedSeq !== undefined && summary.stateChangeSeq > clearedSeq) unreadClearedSeq.current.delete(id)
        return
      }
      if (!store.getAuthenticated() || !isPageActive()) return
      if (unreadClearInFlight.current.has(id)) return
      const clearedSeq = unreadClearedSeq.current.get(id)
      if (clearedSeq !== undefined && summary.stateChangeSeq <= clearedSeq) return
      const epoch = store.requests.sessionEpoch
      const requestedSeq = summary.stateChangeSeq
      unreadClearInFlight.current.add(id)
      void conversationsApi
        .patch(id, { unread: false })
        .then((updated) => {
          if (epoch !== store.requests.sessionEpoch) return
          unreadClearInFlight.current.delete(id)
          const updatedSeq =
            typeof updated?.stateChangeSeq === 'number' && updated.unread === false
              ? updated.stateChangeSeq
              : requestedSeq
          const ackSeq = Math.max(requestedSeq, updatedSeq)
          unreadClearedSeq.current.set(id, ackSeq)
          if (updated?.unread === false) {
            store.updateLive((state) => {
              const current = state.conversations.find((conv) => conv.id === id)
              if (current === undefined) return state
              if (typeof updated.stateChangeSeq === 'number' && current.stateChangeSeq > updated.stateChangeSeq) return state
              return {
                ...state,
                conversations: state.conversations.map((conv) =>
                  conv.id === id ? { ...conv, ...updated } : conv,
                ),
              }
            })
          }
          const latest = store.getConversationSummary(id)
          if (latest !== undefined && !latest.unread) return
          if (
            latest !== undefined &&
            latest.unread &&
            latest.stateChangeSeq > ackSeq &&
            visibleConversationIds().includes(id)
          ) {
            unreadClearedSeq.current.set(id, ackSeq)
            clearUnread(id, latest)
          }
        })
        .catch((error: unknown) => {
          if (epoch === store.requests.sessionEpoch) {
            unreadClearInFlight.current.delete(id)
            const tt = createWebTranslator(store.getLocale())
            store.pushNotice({
              type: 'notification',
              level: 'error',
              title: tt('shell.unread.markFailed'),
              body: errorText(error),
            })
          }
        })
    },
    [store, visibleConversationIds],
  )

  useEffect(() => {
    if (!authenticated) return
    const ensureArtifactsFresh = (id: number): void => {
      const cachedArtifacts = store.getConversationArtifactsMap()[id]
      const summary = store.getConversationSummary(id)
      const wm = store.requests.artifactsWatermarks.get(id)
      if (!isArtifactsWatermarkCurrent(cachedArtifacts, summary, wm)) {
        void store.actions.loadConversationArtifacts(id)
      }
    }
    const visible = visibleConversationIds()
    for (const id of visible) {
      void store.actions.loadConversationDetail(id)
      ensureArtifactsFresh(id)
      clearVisibleConversationUnread(id)
    }
    if (rightOpen) {
      const activeRight = activeRightStageFrame(rightStage)
      if (
        activeRight?.kind === 'workbench' &&
        activeRight.conversationId !== undefined &&
        !visible.includes(activeRight.conversationId)
      ) {
        ensureArtifactsFresh(activeRight.conversationId)
      }
    }
  }, [
    authenticated,
    primaryTarget,
    rightOpen,
    rightStage,
    activeModal,
    store,
    visibleConversationIds,
    clearVisibleConversationUnread,
  ])

  useEffect(() => {
    if (!authenticated || typeof document === 'undefined' || typeof window === 'undefined') return
    const onPageActive = () => {
      if (!isPageActive()) return
      for (const id of visibleConversationIds()) {
        clearVisibleConversationUnread(id)
      }
    }
    document.addEventListener('visibilitychange', onPageActive)
    window.addEventListener('focus', onPageActive)
    return () => {
      document.removeEventListener('visibilitychange', onPageActive)
      window.removeEventListener('focus', onPageActive)
    }
  }, [authenticated, visibleConversationIds, clearVisibleConversationUnread])

  return {
    unreadClearInFlight,
    unreadClearedSeq,
    visibleConversationIds,
    clearVisibleConversationUnread,
    resetUnreadSync,
  }
}
