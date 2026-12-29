import { useCallback, useEffect, useRef } from 'react'
import { CoreRpcError, type ConversationSummary } from '@helmx/protocol/browser'
import { createWebTranslator } from '../i18n/catalog.js'
import { conversationsApi } from './api.js'
import { canMarkResultRead, conversationSubtreeStatus } from '../shell/background-activity-model.js'
import { isPageActive } from './browser-notification.js'
import { activeRightStageFrame } from './right-stage-model.js'
import { errorText } from './error-text.js'
import type { HelmxExternalStore, HelmxZustandState } from './helmx-store.js'
import { collectViewedConversationIds } from '../shell/attention-model.js'
import { useRightMaximized } from './store-context.js'
import { useMinWidthMediaQuery } from './use-media-query.js'
import { ensureConversationArtifacts } from './sync-watermarks.js'
import { primaryPaneVisible, RIGHT_STAGE_INLINE_MIN_WIDTH, type ActiveModal, type ResolvedTarget, type RightStageState } from './types.js'

function resultReady(state: HelmxZustandState, summary?: ConversationSummary) {
  return !!summary?.unread && summary.status === 'done' && canMarkResultRead(conversationSubtreeStatus(summary,
    state.live.conversations, state.conversationBackground.snapshot.byConversation, state.workspaceTabs.trackedAttention, state.pendingAsksByConv))
}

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

  const primaryVisible = primaryPaneVisible(rightOpen, useRightMaximized(), useMinWidthMediaQuery(RIGHT_STAGE_INLINE_MIN_WIDTH))
  const becameReady = useRef(new Set<number>())
  const visibleConversationIds = useCallback((): number[] => {
    const nav = store.getNavSlice()
    return [...collectViewedConversationIds({ primaryTarget: primaryPaneVisible(nav.rightOpen, nav.rightMaximized) ? nav.primaryTarget : null,
      rightTarget: nav.rightTarget, activeModal: nav.activeModal })]
  }, [store])

  const resetUnreadSync = useCallback(() => {
    unreadClearInFlight.current.clear()
    unreadClearedSeq.current.clear()
    becameReady.current.clear()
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
      if (!resultReady(store.getState(), summary)) return
      if (!store.getAuthenticated() || !isPageActive() || unreadClearInFlight.current.has(id)) return
      if (clearedSeq !== undefined && summary.stateChangeSeq <= clearedSeq) return
      const epoch = store.requests.sessionEpoch
      const requestedSeq = summary.stateChangeSeq
      becameReady.current.delete(id)
      unreadClearInFlight.current.add(id)
      void conversationsApi
        .patch(id, { unread: false, expectedStateSeq: requestedSeq })
        .then((updated) => {
          if (epoch !== store.requests.sessionEpoch) return
          unreadClearInFlight.current.delete(id)
          becameReady.current.delete(id)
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
            if (latest && (becameReady.current.delete(id) || latest.stateChangeSeq > requestedSeq) && visibleConversationIds().includes(id)) clearUnread(id, latest)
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
    // Child runs, pending asks and plugin projections can settle without a root upsert.
    const subscriptions = visible.map(id => store.zustand.subscribe(s => resultReady(s, s.summaryById.get(id)), ready => {
      if (!ready || !visibleConversationIds().includes(id)) return
      if (unreadClearInFlight.current.has(id)) becameReady.current.add(id)
      else clearVisibleConversationUnread(id)
    }))
    return () => { for (const unsubscribe of subscriptions) unsubscribe() }
  }, [authenticated, primaryTarget, primaryVisible, rightOpen, rightStage, activeModal, store, visibleConversationIds, clearVisibleConversationUnread])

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
