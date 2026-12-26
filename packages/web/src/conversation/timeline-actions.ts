/** Timeline row-level action service (fork / withdraw / discard / promote / continue / clearError / regenerate). */
import { useEffect, useLayoutEffect, useRef } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { HelmxStoreActions } from '../lib/store/types.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useRightStage, useStoreActions } from '../lib/store-context.js'
import { isNarrowViewportForSplit } from '../lib/types.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { attachmentsOfEditTarget } from './composer-model.js'
import { formatRecoverableDraftSummary, setRecoverableDraft, type RecoverableComposerDraft } from './conversation-stores.js'
import { loadFullEditTarget } from './history-edit.js'
import type { EditRequestTarget } from './timeline-model.js'

export type TimelineEntryActions = ReturnType<typeof useTimelineEntryActions>

/** Both ArrowUp and the row action must use the complete server input, including a late placement. */
export async function withdrawForEdit(
  conversationId: number, submissionId: number, preview: EditRequestTarget,
  restore: (target: EditRequestTarget, conversationId: number, placed: boolean) => RecoverableComposerDraft | null,
  pushNotice: HelmxStoreActions['pushNotice'], t: WebMessageTranslator,
) {
  const target = { kind: 'conversation', conversationId } as const
  try {
    const { status, entryId, input } = await conversationsApi.withdraw(conversationId, submissionId)
    const placed = (status === 'already_placed' || status === 'settled') && entryId !== undefined
    if (!placed && status !== 'withdrawn') {
      pushNotice({ type: 'notification', level: 'warning', target, title: t('conv.withdraw.cannotTitle'), body: t('conv.withdraw.enteredExecutionBody', { status }) })
      return
    }
    const edit = { ...preview, ...input, ...(placed ? { entryId } : {}) }
    const pending = restore(edit, conversationId, placed)
    if (!pending) return
    setRecoverableDraft(pending)
    pushNotice({
      type: 'notification', level: placed ? 'warning' : 'success', target,
      title: t(placed ? 'composer.send.enteredExecutionTitle' : 'composer.send.withdrawnTitle'),
      body: formatRecoverableDraftSummary(edit.text, pending.attachments, 'withdrawn', t, pending.references) || edit.text,
    })
  } catch (err) {
    pushNotice({ type: 'notification', level: 'error', target, title: t('conv.withdraw.failedTitle'), body: errorText(err) })
  }
}

export function useTimelineEntryActions(
  conversation: ConversationSummary,
  onRequestEdit: (target: EditRequestTarget) => void,
) {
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

  const withdrawQueuedForEdit = useStableCallback((subId: number, preview: EditRequestTarget) =>
    withdrawForEdit(conversation.id, subId, preview, (edit, id, placed) => {
      const { text, entryId, attachments } = edit
      const references = edit.references?.length ? { references: [...edit.references] } : {}
      if (!mountedRef.current || activeConversationIdRef.current !== id) {
        return { conversationId: id, text, ...(placed ? { entryId } : {}), attachments: attachmentsOfEditTarget(edit), ...references, kind: 'withdrawn' }
      }
      // Once placed, edit the real entry. Drop queue-only fields, including its preview truncation flag.
      const target = placed ? { text, entryId, ...(attachments ? { attachments } : {}), ...references } : edit
      onRequestEdit({ ...target, withdrawn: true })
      return null
    }, pushNotice, t))

  const changeQueue = async (action: 'discard' | 'promote', subId: number) => {
    const cid = conversation.id
    try {
      const discard = action === 'discard'
      const result = discard ? await conversationsApi.withdraw(cid, subId) : await conversationsApi.promote(cid, subId)
      if (discard ? result.status === 'withdrawn' : result === undefined || result.status === 'promoted' || result.status === 'already_steer') return
      notify('warning', t('conv.withdraw.cannotTitle'), t('conv.withdraw.enteredExecutionBody', { status: result.status }), cid)
    } catch (err) {
      notify('error', t(action === 'discard' ? 'conv.withdraw.discardFailedTitle' : 'conv.queued.flushFailed'), errorText(err), cid)
    }
  }
  const discardQueued = useStableCallback((subId: number) => changeQueue('discard', subId))
  const promoteQueued = useStableCallback((subId: number) => changeQueue('promote', subId))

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
