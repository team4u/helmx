/** Timeline row-level action service (fork / withdraw / discard / promote / continue / clearError / regenerate). */
import { useEffect, useLayoutEffect, useRef } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { useRightStage, useStoreActions } from '../lib/store-context.js'
import { isNarrowViewportForSplit } from '../lib/types.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { attachmentsOfEditTarget } from './composer-model.js'
import { formatRecoverableDraftSummary, setRecoverableDraft } from './conversation-stores.js'
import { loadFullEditTarget } from './history-edit.js'
import type { EditRequestTarget } from './timeline-model.js'

export interface TimelineEntryActions {
  forkFromHere: (entryId: string) => Promise<void>
  withdrawQueuedForEdit: (subId: string, target: EditRequestTarget) => Promise<void>
  discardQueued: (subId: string) => Promise<void>
  promoteQueued: (subId: string) => Promise<void>
  continueTurn: (errorTitle?: string) => Promise<void>
  clearTurnError: () => Promise<void>
  regenerateTurn: (target: EditRequestTarget) => Promise<void>
}

export function useTimelineEntryActions(
  conversation: ConversationSummary,
  onRequestEdit: (target: EditRequestTarget) => void,
): TimelineEntryActions {
  const rightStage = useRightStage()
  const { openTarget, pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const activeConversationIdRef = useRef(conversation.id)
  useLayoutEffect(() => { activeConversationIdRef.current = conversation.id }, [conversation.id])
  const continueInFlightIdsRef = useRef<Set<number>>(new Set())
  const clearErrorInFlightIdsRef = useRef<Set<number>>(new Set())

  const notify = (level: 'info' | 'warning' | 'error', title: string, body: string, conversationId: number): void => {
    pushNotice({ type: 'notification', level, title, body, target: { kind: 'conversation', conversationId } })
  }
  const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err))

  const forkFromHere = useStableCallback(async (entryId: string): Promise<void> => {
    try {
      const forked = await conversationsApi.fork(conversation.id, entryId)
      openTarget({ kind: 'conversation', conversationId: forked.id }, { split: rightStage.tabs.length === 0 && !isNarrowViewportForSplit() })
      notify('info', t('conv.fork.createdTitle'), `#${forked.id} ${forked.title}`, forked.id)
    } catch (err) {
      notify('error', t('conv.fork.failedTitle'), errMsg(err), conversation.id)
    }
  })

  const withdrawQueuedForEdit = useStableCallback(async (subId: string, preview: EditRequestTarget): Promise<void> => {
    const cid = conversation.id
    try {
      const res = await conversationsApi.withdraw(cid, subId)
      const target = res.input ?? preview
      const isActive = mountedRef.current && activeConversationIdRef.current === cid
      const attachments = attachmentsOfEditTarget(target)
      const references = target.references !== undefined && target.references.length > 0 ? [...target.references] : undefined
      const summary = formatRecoverableDraftSummary(target.text, attachments, 'withdrawn', t, references)
      if (res.status === 'withdrawn') {
        if (isActive) { onRequestEdit(target); return }
        setRecoverableDraft({ conversationId: cid, text: target.text, attachments, ...(references ? { references } : {}), kind: 'withdrawn' })
        notify('info', t('composer.send.withdrawnTitle'), summary || target.text, cid)
      } else if ((res.status === 'already_placed' || res.status === 'settled') && res.entryId !== undefined) {
        if (isActive) {
          onRequestEdit({ text: target.text, entryId: res.entryId, ...(target.attachments ? { attachments: target.attachments } : {}), ...(references ? { references } : {}) })
          return
        }
        setRecoverableDraft({ conversationId: cid, text: target.text, entryId: res.entryId, attachments, ...(references ? { references } : {}), kind: 'withdrawn' })
        notify('warning', t('composer.send.enteredExecutionTitle'), summary || target.text, cid)
      } else {
        notify('warning', t('conv.withdraw.cannotTitle'), t('conv.withdraw.enteredExecutionBody', { status: res.status }), cid)
      }
    } catch (err) {
      notify('error', t('conv.withdraw.failedTitle'), errMsg(err), cid)
    }
  })

  const discardQueued = useStableCallback(async (subId: string): Promise<void> => {
    const cid = conversation.id
    const numericId = Number(subId)
    if (!Number.isSafeInteger(numericId) || numericId <= 0) {
      notify('warning', t('conv.withdraw.cannotTitle'), t('conv.withdraw.enteredExecutionBody', { status: subId }), cid)
      return
    }
    try {
      const res = await conversationsApi.withdraw(cid, numericId)
      if (res.status !== 'withdrawn') notify('warning', t('conv.withdraw.cannotTitle'), t('conv.withdraw.enteredExecutionBody', { status: res.status }), cid)
    } catch (err) {
      notify('error', t('conv.withdraw.discardFailedTitle'), errMsg(err), cid)
    }
  })

  const promoteQueued = useStableCallback(async (subId: string): Promise<void> => {
    const cid = conversation.id
    const numericId = Number(subId)
    if (!Number.isSafeInteger(numericId) || numericId <= 0) {
      notify('warning', t('conv.queued.flushFailed'), subId, cid)
      return
    }
    try {
      const res = await conversationsApi.promote(cid, numericId)
      if (res !== undefined && res.status !== 'promoted' && res.status !== 'already_steer') {
        notify('warning', t('conv.withdraw.cannotTitle'), t('conv.withdraw.enteredExecutionBody', { status: res.status }), cid)
      }
    } catch (err) {
      notify('error', t('conv.queued.flushFailed'), errMsg(err), cid)
    }
  })

  const continueTurn = useStableCallback(async (errorTitle?: string): Promise<void> => {
    const targetId = conversation.id, targetSeq = conversation.stateChangeSeq
    if (continueInFlightIdsRef.current.has(targetId)) return
    continueInFlightIdsRef.current.add(targetId)
    try {
      await conversationsApi.continue(targetId, { expectedStateSeq: targetSeq })
    } catch (err) {
      notify('error', errorTitle ?? t('conv.turnFailed.retryFailedTitle'), errMsg(err), targetId)
    } finally {
      continueInFlightIdsRef.current.delete(targetId)
    }
  })

  const clearTurnError = useStableCallback(async (): Promise<void> => {
    const targetId = conversation.id, targetSeq = conversation.stateChangeSeq
    if (clearErrorInFlightIdsRef.current.has(targetId)) return
    clearErrorInFlightIdsRef.current.add(targetId)
    try {
      await conversationsApi.patch(targetId, { clearError: true, expectedStateSeq: targetSeq })
    } catch (err) {
      notify('error', t('conv.turnFailed.ignoreFailedTitle'), errMsg(err), targetId)
    } finally {
      clearErrorInFlightIdsRef.current.delete(targetId)
    }
  })

  const regenerateTurn = useStableCallback(async (preview: EditRequestTarget): Promise<void> => {
    try {
      const target = preview.truncated ? await loadFullEditTarget(conversation.id, preview) : preview
      const attachmentIds = target.attachments?.map((a) => a.id).filter(Boolean)
      const references = target.references !== undefined && target.references.length > 0 ? target.references : undefined
      await conversationsApi.submitInput(conversation.id, {
        text: target.text,
        origin: 'human',
        replaceFromEntryId: target.entryId,
        ...(attachmentIds && attachmentIds.length > 0 ? { attachments: attachmentIds } : {}),
        ...(references ? { references } : {}),
      })
    } catch (err) {
      notify('error', t('conv.turnFailed.retryFailedTitle'), errMsg(err), conversation.id)
    }
  })

  return { forkFromHere, withdrawQueuedForEdit, discardQueued, promoteQueued, continueTurn, clearTurnError, regenerateTurn }
}
