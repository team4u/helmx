import { useCallback, useEffect, useRef } from 'react'
import { CoreRpcError, type ConversationSummary } from '@helmx/protocol/browser'
import { createWebTranslator } from '../i18n/catalog.js'
import { conversationsApi } from './api.js'
import { canMarkResultRead, conversationSubtreeStatus } from '../shell/background-activity-model.js'
import { isPageActive } from './browser-notification.js'
import { activeRightStageFrame } from './right-stage-model.js'
import { errorText } from './error-text.js'
import type { HelmxExternalStore } from './helmx-store.js'
import { ensureConversationArtifacts } from './sync-watermarks.js'
import { modalConversationId, type ActiveModal, type ResolvedTarget, type RightStageState } from './types.js'

export interface UseUnreadSyncOptions {
  store: HelmxExternalStore
  authenticated: boolean
  primaryTarget: ResolvedTarget
  rightOpen: boolean
  rightStage: RightStageState
  activeModal: ActiveModal
}

export type UseUnreadSyncResult = ReturnType<typeof useUnreadSync>

export function useUnreadSync({
  store,
  authenticated,
  primaryTarget,
  rightOpen,
  rightStage,
  activeModal,
}: UseUnreadSyncOptions) {
  const unreadClearInFlight = useRef(new Set<number>())
  const unreadClearedSeq = useRef(new Map<number, number>())

  const visibleConversationIds = useCallback((): number[] => {
    const ids = new Set<number>()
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
      const summary = candidate ?? store.getConversationSummary(id)
      if (!summary) return
      const clearedSeq = unreadClearedSeq.current.get(id)
      if (!summary.unread) {
        if (clearedSeq !== undefined && summary.stateChangeSeq > clearedSeq) unreadClearedSeq.current.delete(id)
        return
      }
      const state = store.getState()
      if (summary.status !== 'done') return
      const tree = conversationSubtreeStatus(summary, state.live.conversations, state.conversationBackground.snapshot.byConversation, state.workspaceTabs.trackedAttention)
      if (!canMarkResultRead(tree)) return
      if (!store.getAuthenticated() || !isPageActive() || unreadClearInFlight.current.has(id)) return
      if (clearedSeq !== undefined && summary.stateChangeSeq <= clearedSeq) return
      const epoch = store.requests.sessionEpoch
      const requestedSeq = summary.stateChangeSeq
      unreadClearInFlight.current.add(id)
      void conversationsApi
        .patch(id, { unread: false, expectedStateSeq: requestedSeq })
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
          // A new execution may have started between the visible frame and the write.
          if (err instanceof CoreRpcError && (err.code === 'conversation_result_not_ready' || err.code === 'state_seq_conflict')) {
            const latest = store.getConversationSummary(id)
            if (latest && latest.stateChangeSeq > requestedSeq && visibleConversationIds().includes(id)) clearUnread(id, latest)
            return
          }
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
    const visible = visibleConversationIds()
    for (const id of visible) {
      void store.actions.loadConversationDetail(id)
      ensureConversationArtifacts(store, id)
      clearVisibleConversationUnread(id)
    }
    if (rightOpen) {
      const right = activeRightStageFrame(rightStage)
      if (right?.kind === 'workbench' && right.conversationId !== undefined && !visible.includes(right.conversationId)) {
        ensureConversationArtifacts(store, right.conversationId)
      }
    }
  }, [authenticated, primaryTarget, rightOpen, rightStage, activeModal, store, visibleConversationIds, clearVisibleConversationUnread])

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
