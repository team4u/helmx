/** Timeline row-level action service (fork / withdraw / discard / promote / continue / clearError / regenerate). */
import { useEffect, useLayoutEffect, useRef } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useRightStage, useStoreActions } from '../lib/store-context.js'
import { isNarrowViewportForSplit } from '../lib/types.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { attachmentsOfEditTarget } from './composer-model.js'
import { formatRecoverableDraftSummary, setRecoverableDraft } from './conversation-stores.js'
import { loadFullEditTarget } from './history-edit.js'
import type { EditRequestTarget } from './timeline-model.js'

export interface TimelineEntryActions {
  forkFromHere: (entryId: number) => Promise<void>
  withdrawQueuedForEdit: (subId: number, target: EditRequestTarget) => Promise<void>
  discardQueued: (subId: number) => Promise<void>
  promoteQueued: (subId: number) => Promise<void>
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
  const pending = useRef({ retry: new Set<number>(), clear: new Set<number>() })

  const notify = (level: 'success' | 'warning' | 'error', title: string, body: string, conversationId: number): void => {
    pushNotice({ type: 'notification', level, title, body, target: { kind: 'conversation', conversationId } })
  }

  const forkFromHere = useStableCallback(async (entryId: number): Promise<void> => {
    try {
      const forked = await conversationsApi.fork(conversation.id, entryId)
      openTarget({ kind: 'conversation', conversationId: forked.id }, { split: rightStage.tabs.length === 0 && !isNarrowViewportForSplit() })
      pushNotice({ type: 'notification', level: 'success', title: t('conv.fork.createdTitle', { id: forked.id }), target: { kind: 'conversation', conversationId: forked.id } })
    } catch (err) {
      notify('error', t('conv.fork.failedTitle'), errorText(err), conversation.id)
    }
  })

  const withdrawQueuedForEdit = useStableCallback(async (subId: number, preview: EditRequestTarget): Promise<void> => {
    const cid = conversation.id
    try {
      const res = await conversationsApi.withdraw(cid, subId)
      const target = { ...preview, ...res.input }
      const isActive = mountedRef.current && activeConversationIdRef.current === cid
      const attachments = attachmentsOfEditTarget(target)
      const references = target.references !== undefined && target.references.length > 0 ? [...target.references] : undefined
      const summary = formatRecoverableDraftSummary(target.text, attachments, 'withdrawn', t, references)
      if (res.status === 'withdrawn') {
        if (isActive) { onRequestEdit({ ...target, withdrawn: true }); return }
        setRecoverableDraft({ conversationId: cid, text: target.text, attachments, ...(references ? { references } : {}), kind: 'withdrawn' })
        notify('success', t('composer.send.withdrawnTitle'), summary || target.text, cid)
      } else if ((res.status === 'already_placed' || res.status === 'settled') && res.entryId !== undefined) {
        if (isActive) {
          onRequestEdit({ text: target.text, entryId: res.entryId, withdrawn: true, ...(target.attachments ? { attachments: target.attachments } : {}), ...(references ? { references } : {}) })
          return
        }
        setRecoverableDraft({ conversationId: cid, text: target.text, entryId: res.entryId, attachments, ...(references ? { references } : {}), kind: 'withdrawn' })
        notify('warning', t('composer.send.enteredExecutionTitle'), summary || target.text, cid)
      } else {
        notify('warning', t('conv.withdraw.cannotTitle'), t('conv.withdraw.enteredExecutionBody', { status: res.status }), cid)
      }
    } catch (err) {
      notify('error', t('conv.withdraw.failedTitle'), errorText(err), cid)
    }
  })

  const discardQueued = useStableCallback(async (subId: number): Promise<void> => {
    const cid = conversation.id
    try {
      const res = await conversationsApi.withdraw(cid, subId)
      if (res.status !== 'withdrawn') notify('warning', t('conv.withdraw.cannotTitle'), t('conv.withdraw.enteredExecutionBody', { status: res.status }), cid)
    } catch (err) {
      notify('error', t('conv.withdraw.discardFailedTitle'), errorText(err), cid)
    }
  })

  const promoteQueued = useStableCallback(async (subId: number): Promise<void> => {
    const cid = conversation.id
    try {
      const res = await conversationsApi.promote(cid, subId)
      if (res !== undefined && res.status !== 'promoted' && res.status !== 'already_steer') {
        notify('warning', t('conv.withdraw.cannotTitle'), t('conv.withdraw.enteredExecutionBody', { status: res.status }), cid)
      }
    } catch (err) {
      notify('error', t('conv.queued.flushFailed'), errorText(err), cid)
    }
  })

  const runTurnAction = async (kind: 'retry' | 'clear', errorTitle?: string) => {
    const { id, stateChangeSeq: expectedStateSeq } = conversation
    const inFlight = pending.current[kind]
    if (inFlight.has(id)) return
    inFlight.add(id)
    try {
      if (kind === 'retry') await conversationsApi.continue(id, { expectedStateSeq })
      else await conversationsApi.patch(id, { clearError: true, expectedStateSeq })
    } catch (err) {
      notify('error', errorTitle ?? t(kind === 'retry' ? 'conv.turnFailed.retryFailedTitle' : 'conv.turnFailed.ignoreFailedTitle'), errorText(err), id)
    } finally {
      inFlight.delete(id)
    }
  }
  const continueTurn = useStableCallback((errorTitle?: string) => runTurnAction('retry', errorTitle))
  const clearTurnError = useStableCallback(() => runTurnAction('clear'))

  const regenerateTurn = useStableCallback(async (preview: EditRequestTarget): Promise<void> => {
    try {
      const target = preview.truncated ? await loadFullEditTarget(conversation.id, preview) : preview
      if (target.entryId === undefined) return
      const attachmentIds = target.attachments?.map((a) => a.id).filter(Boolean)
      const references = target.references !== undefined && target.references.length > 0 ? target.references : undefined
      await conversationsApi.rewrite(conversation.id, {
        text: target.text,
        entryId: target.entryId,
        expectedStateSeq: conversation.stateChangeSeq,
        ...(attachmentIds && attachmentIds.length > 0 ? { attachments: attachmentIds } : {}),
        ...(references ? { references } : {}),
      })
    } catch (err) {
      notify('error', t('conv.turnFailed.retryFailedTitle'), errorText(err), conversation.id)
    }
  })

  return { forkFromHere, withdrawQueuedForEdit, discardQueued, promoteQueued, continueTurn, clearTurnError, regenerateTurn }
}
