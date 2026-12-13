/**
 * Send pipeline of the composer: the host's real send (gating, plugin command / session
 * command dispatch, optimistic clear with rollback by live draft version, whenBusy policy),
 * explicit text submission, and the queued-input withdraw re-edit.
 */
import { useCallback, useRef } from 'react'
import type { QueuedConversationInput, WhenBusy } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import { conversationsApi } from '../../lib/api.js'
import { matchPluginSlash } from '../../lib/commands-model.js'
import type { HelmxStoreActions } from '../../lib/store/types.js'
import {
  attachmentsOfEditTarget,
  draftVersionOf,
  normalizeNextTurnOverride,
  referencesOfEditTarget,
  shouldRestoreEditOnFailure,
  type NextTurnModelOverride,
} from '../composer-model.js'
import type { EditRequestTarget } from '../timeline-model.js'
import type { ComposerSendCore } from './core.js'
import type { ComposerDraft } from './draft.js'
import type { ComposerEnvBlocker } from './env-blocker.js'
import type { ComposerNotices } from './notices.js'
import {
  formatRecoverableDraftSummary,
  setRecoverableDraft,
} from './recoverable-draft.js'
import type { ComposerSlashCommands } from './slash-commands.js'
import type { ComposerSendInput } from './types.js'

export interface ComposerSendPipeline {
  /** A real send request is in flight (optimistic clear already applied). */
  readonly sending: boolean
  /** Host's real send flow (optimistic clear + rollback by live draft version
   * on failure + whenBusy policy). */
  readonly send: (busyMode?: WhenBusy, strict?: boolean, overrideModel?: NextTurnModelOverride) => Promise<void>
  /** Submit explicit text (consumes no draft / edit anchor / attachments;
   * rejects honestly on failure). */
  readonly sendExplicit: (raw: string, whenBusy?: WhenBusy) => Promise<void>
  /** ↑ queued-withdraw re-edit: withdraws the newest recallable queued input from
   * queuedInputs and prefills the draft (no history-rollback banner). */
  readonly withdrawQueuedInput: (queued: QueuedConversationInput) => Promise<void>
}

export function useComposerSendPipeline(
  core: ComposerSendCore,
  input: ComposerSendInput,
  ctx: {
    t: WebMessageTranslator
    pushNotice: HelmxStoreActions['pushNotice']
    notices: ComposerNotices
    env: ComposerEnvBlocker
    commands: ComposerSlashCommands
    draft: ComposerDraft
  },
): ComposerSendPipeline {
  const { conversation, onSendingChange, slashPluginCommands, working } = input
  const nextTurnOverrideRef = useRef<NextTurnModelOverride | null | undefined>(input.nextTurnOverride)
  nextTurnOverrideRef.current = input.nextTurnOverride
  const onConsumeNextTurnOverrideRef = useRef(input.onConsumeNextTurnOverride)
  onConsumeNextTurnOverrideRef.current = input.onConsumeNextTurnOverride
  const onSubmittedInputRef = useRef(input.onSubmittedInput)
  onSubmittedInputRef.current = input.onSubmittedInput
  const pendingAskCountRef = useRef(conversation.pendingAskCount)
  pendingAskCountRef.current = conversation.pendingAskCount
  const { t, pushNotice } = ctx
  const { notifyErrorFor } = ctx.notices
  const { envBlocker } = ctx.env
  const { executePluginCommand, runSlashCommand } = ctx.commands
  const { applyHistoryEdit, clearSavedSessionDraft } = ctx.draft
  const {
    attachments,
    editingEntryId,
    sending,
    setSending,
    sendingRef,
    uploadingRef,
    commandPendingRef,
    withdrawingRef,
    liveDraftRef,
    syncLiveDraft,
    setText,
    setTemplateSession,
    templateSessionRef,
    setAttachments,
    setReferences,
    referencesRef,
    setEditingEntryId,
    envBlockedRef,
    isActiveConversation,
    isActiveMountedConversation,
    publishHiddenDirty,
  } = core

  /** ↑ queued-withdraw re-edit: withdraw the newest recallable queued input from
   * pi.inbox first, then prefill text and attachments. */
  const withdrawQueuedInput = useCallback(async (queued: QueuedConversationInput): Promise<void> => {
    if (withdrawingRef.current || sendingRef.current || uploadingRef.current > 0 || commandPendingRef.current) return
    const targetConversationId = conversation.id
    withdrawingRef.current = true
    try {
      const res = await conversationsApi.withdraw(targetConversationId, queued.submissionId)
      const baseTarget: EditRequestTarget = {
        text: queued.text,
        ...(queued.attachments !== undefined && queued.attachments.length > 0
          ? { attachments: queued.attachments }
          : {}),
        ...(queued.references !== undefined && queued.references.length > 0
          ? { references: queued.references }
          : {}),
      }
      const withdrawnAttachments = attachmentsOfEditTarget(baseTarget)
      const withdrawnReferences = referencesOfEditTarget(baseTarget)
      const summary = formatRecoverableDraftSummary(queued.text, withdrawnAttachments, 'withdrawn', t, withdrawnReferences)
      const activeAndMounted = isActiveMountedConversation(targetConversationId)
      const sameConversation = isActiveConversation(targetConversationId)
      const live = liveDraftRef.current
      const draftModified =
        live.text !== '' ||
        templateSessionRef.current !== undefined ||
        live.targetEntryId !== null ||
        live.attachments.length > 0 ||
        live.references.length > 0
      if (res.status === 'withdrawn') {
        if (sameConversation && !draftModified) {
          applyHistoryEdit(baseTarget)
          publishHiddenDirty()
        }
        if (!activeAndMounted || draftModified) {
          setRecoverableDraft({
            conversationId: targetConversationId,
            text: queued.text,
            attachments: withdrawnAttachments,
            ...(withdrawnReferences.length > 0 ? { references: withdrawnReferences } : {}),
            kind: 'withdrawn',
          })
          pushNotice({
            type: 'notification',
            level: 'info',
            title: t('composer.send.withdrawnTitle'),
            body:
              withdrawnAttachments.length > 0 || withdrawnReferences.length > 0 || !activeAndMounted
                ? activeAndMounted
                  ? t('composer.send.withdrawnBodyWithSummary', { summary: summary || queued.text })
                  : summary || queued.text
                : t('composer.send.withdrawnBody', { text: queued.text }),
            target: { kind: 'conversation', conversationId: targetConversationId },
          })
          return
        }
      } else if ((res.status === 'already_placed' || res.status === 'settled') && res.entryId !== undefined) {
        if (sameConversation && !draftModified) {
          applyHistoryEdit({ ...baseTarget, entryId: res.entryId })
          publishHiddenDirty()
        }
        if (!activeAndMounted || draftModified) {
          setRecoverableDraft({
            conversationId: targetConversationId,
            text: queued.text,
            entryId: res.entryId,
            attachments: withdrawnAttachments,
            ...(withdrawnReferences.length > 0 ? { references: withdrawnReferences } : {}),
            kind: 'withdrawn',
          })
          const baseBody = t('composer.send.enteredExecutionBody')
          pushNotice({
            type: 'notification',
            level: 'warning',
            title: t('composer.send.enteredExecutionTitle'),
            body: summary ? (activeAndMounted ? `${baseBody}\n${summary}` : summary) : baseBody,
            target: { kind: 'conversation', conversationId: targetConversationId },
          })
          return
        }
      } else {
        pushNotice({
          type: 'notification',
          level: 'warning',
          title: t('composer.send.cannotWithdrawTitle'),
          body: t('composer.send.cannotWithdrawBody', { status: res.status }),
          target: { kind: 'conversation', conversationId: targetConversationId },
        })
      }
    } catch (err) {
      notifyErrorFor(targetConversationId, t('composer.send.withdrawFailed'), err)
    } finally {
      withdrawingRef.current = false
    }
  }, [
    conversation.id,
    applyHistoryEdit,
    isActiveConversation,
    isActiveMountedConversation,
    notifyErrorFor,
    publishHiddenDirty,
    pushNotice,
    t,
  ])

  const send = useCallback(async (busyMode: WhenBusy = 'steer', strict = false, overrideModel?: NextTurnModelOverride): Promise<void> => {
    const draft = liveDraftRef.current.text
    const payload = draft.trim()
    const hasAttachments = liveDraftRef.current.attachments.length > 0
    const hasReferences = liveDraftRef.current.references.length > 0
    if ((payload === '' && !hasAttachments && !hasReferences) || sendingRef.current || uploadingRef.current > 0 || commandPendingRef.current) {
      if (strict) throw new Error(t('composer.send.busyOrEmpty'))
      return
    }
    const targetConversationId = conversation.id
    // Sending is disallowed while the environment is unsaved or still saving
    // (covers both Enter and the send button).
    if (envBlockedRef.current) {
      pushNotice({
        type: 'notification',
        level: 'warning',
        title: t('composer.env.saveOrCancelFirst'),
        body: envBlocker.reason ?? undefined,
        target: { kind: 'conversation', conversationId: targetConversationId },
      })
      if (strict) throw new Error(t('composer.env.saveOrCancelFirst'))
      return
    }
    // Plugin slash commands: executed when the draft's first token hits an in-scope
    // plugin command (non-editing mode only).
    const matchedPluginCmd = payload !== '' ? matchPluginSlash(payload, slashPluginCommands) : undefined
    const editing = editingEntryId !== null
    if (!editing && matchedPluginCmd !== undefined) {
      await executePluginCommand(matchedPluginCmd.cmd, 'clear', strict, {
        ...(matchedPluginCmd.args !== '' ? { args: matchedPluginCmd.args } : {}),
        source: 'slash',
      })
      return
    }
    // Management commands like /new appearing inside edited text are just the
    // edited message's text, never executed immediately; only non-editing
    // input executes them as session management commands.
    if (!editing && payload !== '') {
      const slash = await runSlashCommand(payload, strict)
      if (slash) return
    }
    const targetEntryId = editingEntryId
    const frozenTemplateSession = templateSessionRef.current
    const frozenAttachments = [...attachments]
    const frozenReferences = [...referencesRef.current]
    const sentAttachments = new Set(frozenAttachments.map((attachment) => attachment.artifactId))
    const canApplyOneTurn =
      !working &&
      pendingAskCountRef.current === 0
    const stagedOneTurn = canApplyOneTurn
      ? normalizeNextTurnOverride(overrideModel ?? nextTurnOverrideRef.current)
      : undefined
    // Freeze the draft at the send instant: on failure the rollback only
    // applies while the Composer is still in the expected post-optimistic-clear
    // state (no new input, no other target, no attachment or reference change) — an old
    // target must never bind to new input.
    const frozenDraft = draftVersionOf(draft, targetEntryId, frozenAttachments, frozenReferences)
    const expectedAfterClear = draftVersionOf('', null, frozenAttachments, [])
    sendingRef.current = true
    setSending(true)
    onSendingChange?.(true)
    clearSavedSessionDraft(targetConversationId)
    setText('')
    setTemplateSession(undefined)
    setReferences([])
    // Optimistically exit edit mode; on failure roll back per the frozen version.
    setEditingEntryId(null)
    syncLiveDraft('', null, frozenAttachments, [])
    // Restore text, references, and edit target only while the Composer is still in the
    // expected post-clear state; if the user already started new input or
    // picked another edit target, keep the present state — the old target
    // never flows back.
    const restoreDraftIfUntouched = (): void => {
      if (templateSessionRef.current !== undefined || !shouldRestoreEditOnFailure(liveDraftRef.current, expectedAfterClear)) return
      setText(draft)
      setTemplateSession(frozenTemplateSession)
      setReferences(frozenReferences)
      if (frozenDraft.targetEntryId !== null) setEditingEntryId(frozenDraft.targetEntryId)
      syncLiveDraft(draft, frozenDraft.targetEntryId, frozenAttachments, frozenReferences)
    }
    const notifyFailure = (err: unknown): void => {
      const detail = err instanceof Error ? err.message : String(err)
      const summary = formatRecoverableDraftSummary(draft, frozenAttachments, 'failed', t, frozenReferences)
      const body = summary === '' ? detail : detail !== '' ? `${detail}\n${summary}` : summary
      pushNotice({
        type: 'notification',
        level: 'error',
        title: targetEntryId !== null ? t('composer.send.updateFailed') : t('composer.send.sendFailed'),
        body,
        target: { kind: 'conversation', conversationId: targetConversationId },
      })
    }
    try {
      await conversationsApi.submitInput(targetConversationId, {
        text: payload,
        origin: 'human',
        ...(targetEntryId !== null ? { replaceFromEntryId: targetEntryId } : working ? { whenBusy: busyMode } : {}),
        ...(stagedOneTurn?.model !== undefined ? { model: stagedOneTurn.model } : {}),
        ...(stagedOneTurn?.thinkingLevel !== undefined ? { thinkingLevel: stagedOneTurn.thinkingLevel } : {}),
        ...(stagedOneTurn?.modelScope !== undefined ? { modelScope: stagedOneTurn.modelScope } : {}),
        ...(frozenAttachments.length > 0 ? { attachments: frozenAttachments.map((a) => a.artifactId) } : {}),
        ...(frozenReferences.length > 0 ? { references: frozenReferences } : {}),
      })
      onSubmittedInputRef.current?.(payload, frozenReferences)
      clearSavedSessionDraft(targetConversationId)
      if (isActiveConversation(targetConversationId)) {
        if (stagedOneTurn !== undefined) {
          onConsumeNextTurnOverrideRef.current?.(stagedOneTurn)
        }
        liveDraftRef.current = {
          ...liveDraftRef.current,
          attachments: liveDraftRef.current.attachments.filter((artifactId) => !sentAttachments.has(artifactId)),
        }
        setAttachments((current) => current.filter((attachment) => !sentAttachments.has(attachment.artifactId)))
      }
    } catch (err) {
      const sameConversation = isActiveConversation(targetConversationId)
      const activeAndMounted = isActiveMountedConversation(targetConversationId)
      const canRestoreInline =
        sameConversation &&
        templateSessionRef.current === undefined &&
        shouldRestoreEditOnFailure(liveDraftRef.current, expectedAfterClear)
      if (canRestoreInline) {
        restoreDraftIfUntouched()
      }
      if (!canRestoreInline || !activeAndMounted) {
        setRecoverableDraft({
          conversationId: targetConversationId,
          text: draft,
          ...(frozenTemplateSession !== undefined ? { templateSession: frozenTemplateSession } : {}),
          ...(frozenDraft.targetEntryId !== null ? { entryId: frozenDraft.targetEntryId } : {}),
          attachments: frozenAttachments,
          ...(frozenReferences.length > 0 ? { references: frozenReferences } : {}),
          kind: 'failed',
        })
      }
      notifyFailure(err)
      if (strict) throw err
    } finally {
      sendingRef.current = false
      if (isActiveConversation(targetConversationId)) {
        setSending(false)
        publishHiddenDirty()
      }
      onSendingChange?.(false)
    }
  }, [
    attachments,
    editingEntryId,
    working,
    runSlashCommand,
    syncLiveDraft,
    onSendingChange,
    pushNotice,
    conversation.id,
    envBlocker,
    executePluginCommand,
    isActiveConversation,
    isActiveMountedConversation,
    slashPluginCommands,
    publishHiddenDirty,
    referencesRef,
    setReferences,
    clearSavedSessionDraft,
    t,
  ])

  // Explicit text submission: consumes no draft / edit anchor / attachments
  // (content not typed by the user, e.g. plugin command output). Shares the
  // sendingRef concurrency guard and onSendingChange in-flight feedback with
  // send; rejects honestly on failure.
  const sendExplicit = useCallback(async (raw: string, whenBusy?: WhenBusy): Promise<void> => {
    const payload = raw.trim()
    if (payload === '' || sendingRef.current || uploadingRef.current > 0) {
      throw new Error(t('composer.send.busyOrEmpty'))
    }
    const targetConversationId = conversation.id
    if (envBlockedRef.current) {
      pushNotice({
        type: 'notification',
        level: 'warning',
        title: t('composer.env.saveOrCancelFirst'),
        body: envBlocker.reason ?? undefined,
        target: { kind: 'conversation', conversationId: targetConversationId },
      })
      throw new Error(t('composer.env.saveOrCancelFirst'))
    }
    sendingRef.current = true
    setSending(true)
    onSendingChange?.(true)
    try {
      await conversationsApi.submitInput(targetConversationId, {
        text: payload,
        origin: 'human',
        ...(working ? { whenBusy: whenBusy ?? 'steer' } : {}),
      })
    } catch (err) {
      if (isActiveMountedConversation(targetConversationId)) {
        notifyErrorFor(targetConversationId, t('composer.send.sendFailed'), err)
      }
      throw err
    } finally {
      sendingRef.current = false
      if (isActiveConversation(targetConversationId)) {
        setSending(false)
        publishHiddenDirty()
      }
      onSendingChange?.(false)
    }
  }, [working, onSendingChange, notifyErrorFor, pushNotice, conversation.id, envBlocker, isActiveConversation, isActiveMountedConversation, publishHiddenDirty, t])

  return { sending, send, sendExplicit, withdrawQueuedInput }
}
