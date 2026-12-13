/**
 * Draft concern of the composer send pipeline: prefill consumption (edit-and-resend,
 * starters), conversation-switch reset, and every wholesale / incremental mutation of the
 * draft triple. Each mutation mirrors the live draft version so post-await readers never
 * act on a stale render snapshot.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ContextReference } from '@helmx/protocol/browser'
import { insertAtCaret } from '../../lib/commands-model.js'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import type { HelmxStoreActions } from '../../lib/store/types.js'
import {
  focusComposerInput,
  focusComposerInputWithCaret,
} from '../composer-controller.js'
import {
  conversationDraftScopeKey,
  useComposerDraftPersistence,
  type PersistedSessionDraft,
} from '../composer-history-draft.js'
import {
  attachmentsOfEditTarget,
  draftVersionOf,
  isHistoricalEdit,
  normalizeNextTurnOverride,
  referencesOfEditTarget,
  resolveSlashTemplateApplication,
  resolveStarterApplication,
  sameDraftVersion,
  type NextTurnModelOverride,
  type PendingAttachment,
  type TemplateApplyDecision,
  type TemplateApplyReasonKey,
} from '../composer-model.js'
import { useTemplateExitFocus } from '../composer-shell-props.js'
import { mergeContextReferences, removeContextReference } from '../context-references.js'
import { presetOfTemplate, type ApplyStarterOptions, type PromptTemplateModelPreset } from '../prompt-templates-model.js'
import type { EditRequestTarget } from '../timeline-model.js'
import { updateTemplateSessionValue, type TemplateSessionState } from '../template-slots-model.js'
import type { ComposerSendCore } from './core.js'
import {
  clearRecoverableDraft,
  consumeRecoverableDraft,
  getRecoverableDraft,
  useRecoverableDraft,
  type RecoverableComposerDraft,
} from './recoverable-draft.js'
import type { ComposerPrefill, ComposerSendInput } from './types.js'

export interface ComposerDraft {
  readonly text: string
  readonly templateSession: TemplateSessionState | undefined
  readonly attachments: PendingAttachment[]
  readonly references: ContextReference[]
  readonly editingEntryId: number | null
  readonly recoverableDraft: RecoverableComposerDraft | null
  readonly savedSessionDraft: PersistedSessionDraft | null
  readonly restoreSavedSessionDraft: () => void
  readonly dismissSavedSessionDraft: () => void
  readonly clearSavedSessionDraft: (targetConversationId?: number) => void
  readonly restoreRecoverableDraft: () => void
  readonly dismissRecoverableDraft: () => void
  /** Replace the whole draft text (advances the live draft version like user
   * typing; anchor/attachments untouched). */
  readonly setDraftState: (next: string) => void
  /** Insert a fragment at the caret (focusWithCaret restores the caret). */
  readonly insertTextState: (fragment: string) => void
  /** Apply a starter prompt (plain prompts insert at caret/selection; slotted templates open slot mode when unselected text is empty). */
  readonly applyStarter: (
    prompt: string,
    preset?: PromptTemplateModelPreset,
    options?: ApplyStarterOptions,
  ) => void
  /** Apply a template selected from the `/` slash menu (plain prompts replace the `/` token; slotted templates open slot mode when remaining text is empty). */
  readonly applySlashTemplate: (
    prompt: string,
    preset?: PromptTemplateModelPreset,
    options?: { autoSend?: boolean },
  ) => void
  /** Update one variable in the active template session and synchronously derive `text`. */
  readonly updateTemplateSlot: (name: string, value: string) => void
  /** Exit template slot mode while keeping the rendered text inside the plain textarea. */
  readonly exitTemplateToPlainText: () => void
  /** Exit template slot mode and clear the draft text. */
  readonly clearTemplateSession: () => void
  /** Stage an authorized existing artifact directly as a pending attachment (deduped). */
  readonly stageAttachment: (attachment: PendingAttachment) => void
  /** Remove one pending attachment (synchronously advances the live draft version). */
  readonly removeAttachment: (artifactId: string) => void
  /** Stage one structured context reference (deduped by provider + id). */
  readonly stageReference: (reference: ContextReference) => void
  /** Remove one staged context reference (synchronously advances the live draft version). */
  readonly removeReference: (reference: Pick<ContextReference, 'provider' | 'id'>) => void
  /** ↑ history edit: wholesale replacement of text / anchor / attachments
   * (an empty attachment list clears the old draft). */
  readonly applyHistoryEdit: (target: EditRequestTarget) => void
  /** Recall a prompt from input history as a fresh draft (never sets historical-edit anchor). */
  readonly applyHistoryRecall: (
    recalledText: string,
    recalledReferences?: ReadonlyArray<ContextReference>,
    mode?: 'replace' | 'append',
  ) => void
  /** Exit history-edit mode and clear the draft. */
  readonly cancelEdit: () => void
  /** Live draft text (for render-time reads such as the controller). */
  readonly readLiveDraft: () => string
}

export function useComposerDraft(
  core: ComposerSendCore,
  input: ComposerSendInput,
  t: WebMessageTranslator,
  pushNotice: HelmxStoreActions['pushNotice'],
  autoSendTriggerRef?: { current: ((overrideModel?: NextTurnModelOverride) => void) | null },
): ComposerDraft {
  const { conversation, prefill, textareaRef, onApplyNextTurnOverride, onClearTemplatePreset } = input
  const workingRef = useRef(input.working)
  workingRef.current = input.working
  const pendingAskCountRef = useRef(conversation.pendingAskCount)
  pendingAskCountRef.current = conversation.pendingAskCount
  const {
    text,
    templateSession,
    attachments,
    references,
    editingEntryId,
    setText,
    setTemplateSession,
    templateSessionRef,
    setAttachments,
    setReferences,
    referencesRef,
    setEditingEntryId,
    liveDraftRef,
    syncLiveDraft,
    syncLiveReferences,
    sendingRef,
    uploadingRef,
    commandPendingRef,
    commandGenRef,
    setRunningCommand,
    mountedRef,
  } = core

  // Consume each prefill request at most once (by reference and tick):
  // <Activity> keep-alive re-runs effects on wake while preserving parent
  // prefill state, and locale/callback dep updates must never re-inject an
  // already sent or manually cleared prefill back into the textarea.
  const lastPrefillRef = useRef<ComposerPrefill | null>(null)
  const lastPrefillTickRef = useRef<number | null>(null)
  const prevConversationIdRef = useRef(conversation.id)
  const scheduleExitFocus = useTemplateExitFocus(templateSession, textareaRef)
  const recoverableDraft = useRecoverableDraft(conversation.id)
  const draftPersistence = useComposerDraftPersistence()
  const [savedSessionDraft, setSavedSessionDraft] = useState<PersistedSessionDraft | null>(null)
  const sessionScopeKey = conversationDraftScopeKey(conversation.id)
  const [hydratedScopeKey, setHydratedScopeKey] = useState<string | null>(null)
  const restoredOnMountRef = useRef<string | null>(null)

  const applyConsumedRecoverableDraft = useCallback(
    (consumed: RecoverableComposerDraft): void => {
      const nextEditing = consumed.entryId ?? null
      const nextAttachments = [...consumed.attachments]
      const nextReferences = [...(consumed.references ?? [])]
      setTemplateSession(consumed.templateSession)
      setText(consumed.text)
      setEditingEntryId(nextEditing)
      setAttachments(nextAttachments)
      setReferences(nextReferences)
      syncLiveDraft(consumed.text, nextEditing, nextAttachments, nextReferences)
    },
    [setAttachments, setEditingEntryId, setReferences, setTemplateSession, setText, syncLiveDraft],
  )

  // Leaving history-edit mode only when the conversation actually switches
  // (<Activity> wake re-runs effects for the same conversation.id and must
  // preserve any in-progress history edit). In-flight command bookkeeping of
  // the previous conversation is retired with it.
  // Also auto-restores any recoverable draft saved while this Composer was
  // unmounted or pointed elsewhere when the current draft is clean.
  useEffect(() => {
    const previousConversationId = prevConversationIdRef.current
    const switched = previousConversationId !== conversation.id
    if (switched) {
      prevConversationIdRef.current = conversation.id
      restoredOnMountRef.current = null
      lastPrefillRef.current = null
      lastPrefillTickRef.current = null
      scheduleExitFocus(null)
      commandGenRef.current += 1
      commandPendingRef.current = false
      setText('')
      setTemplateSession(undefined)
      setAttachments([])
      setReferences([])
      setEditingEntryId(null)
      setRunningCommand(null)
      setSavedSessionDraft(null)
      syncLiveDraft('', null, [], [])
    }
    const pending = getRecoverableDraft(conversation.id)
    if (pending !== null) {
      const live = liveDraftRef.current
      if (
        !switched &&
        sameDraftVersion(
          live,
          draftVersionOf(pending.text, pending.entryId ?? null, pending.attachments, pending.references ?? []),
        )
      ) {
        clearRecoverableDraft(conversation.id)
        setHydratedScopeKey(sessionScopeKey)
        return
      }
    }
    const live = liveDraftRef.current
    const effectiveTarget = switched ? null : live.targetEntryId
    const isClean =
      (switched ||
        (live.text === '' &&
          templateSessionRef.current === undefined &&
          effectiveTarget === null &&
          live.attachments.length === 0 &&
          live.references.length === 0)) &&
      !sendingRef.current &&
      uploadingRef.current === 0 &&
      !commandPendingRef.current
    const consumed = isClean && pending !== null ? consumeRecoverableDraft(conversation.id) : null
    if (consumed !== null) {
      setSavedSessionDraft(null)
      applyConsumedRecoverableDraft(consumed)
      setHydratedScopeKey(sessionScopeKey)
      return
    }
    if ((switched || isClean) && restoredOnMountRef.current !== sessionScopeKey) {
      restoredOnMountRef.current = sessionScopeKey
      const candidate = draftPersistence.readSavedDraft(sessionScopeKey)
      setSavedSessionDraft(
        candidate !== null && (candidate.text.trim() !== '' || candidate.references.length > 0)
          ? candidate
          : null,
      )
    }
    setHydratedScopeKey(sessionScopeKey)
  }, [conversation.id, draftPersistence, sessionScopeKey])

  // Persist unsent non-editing plain drafts to session-tier UiStateStore (auto-cleared on send/cancel/logout/conv-delete).
  // Wait until the current `sessionScopeKey` has hydrated so neither initial mount nor the first render frame
  // of a conversation switch (which still holds the previous conversation's state closure) can overwrite or wipe
  // the new conversation's persisted draft.
  useEffect(() => {
    if (hydratedScopeKey !== sessionScopeKey || prevConversationIdRef.current !== conversation.id) return
    if (sendingRef.current || editingEntryId !== null || templateSession !== undefined) return
    if (savedSessionDraft !== null && text === '' && references.length === 0) return
    draftPersistence.writeSavedDraft(sessionScopeKey, { text, references })
  }, [conversation.id, draftPersistence, hydratedScopeKey, sessionScopeKey, text, references, editingEntryId, templateSession, savedSessionDraft])

  const warnStarterBlocked = useCallback(
    (key: TemplateApplyReasonKey): void => {
      pushNotice({
        type: 'notification',
        level: 'warning',
        title: t(key),
        target: { kind: 'conversation', conversationId: conversation.id },
      })
    },
    [conversation.id, pushNotice, t],
  )

  const applyTemplateDecision = useCallback(
    (decision: TemplateApplyDecision, preset?: PromptTemplateModelPreset): void => {
      if (decision.kind === 'blocked') {
        warnStarterBlocked(decision.reasonKey)
        return
      }
      if (decision.kind === 'template') {
        setSavedSessionDraft(null)
        setTemplateSession(decision.init.session)
        setText(decision.init.text)
        syncLiveDraft(decision.init.text, editingEntryId, attachments)
        if (preset !== undefined) onApplyNextTurnOverride?.(preset)
        return
      }
      setSavedSessionDraft(null)
      setTemplateSession(undefined)
      setText(decision.text)
      syncLiveDraft(decision.text, editingEntryId, attachments)
      if (preset !== undefined) onApplyNextTurnOverride?.(preset)
      const canAutoSend =
        decision.shouldAutoSend &&
        !workingRef.current &&
        pendingAskCountRef.current === 0 &&
        liveDraftRef.current.targetEntryId === null &&
        !core.envBlockedRef.current
      if (canAutoSend && autoSendTriggerRef?.current !== null && autoSendTriggerRef?.current !== undefined) {
        const normalizedPreset = preset !== undefined ? normalizeNextTurnOverride(preset) : undefined
        const stagedOverride: NextTurnModelOverride | undefined =
          normalizedPreset !== undefined
            ? { ...normalizedPreset, modelScope: preset?.modelScope ?? 'nextTurn', fromTemplate: true }
            : undefined
        autoSendTriggerRef.current(stagedOverride)
        return
      }
      focusComposerInputWithCaret(textareaRef, decision.nextCaret)
    },
    [
      attachments,
      autoSendTriggerRef,
      core.envBlockedRef,
      editingEntryId,
      liveDraftRef,
      onApplyNextTurnOverride,
      setTemplateSession,
      setText,
      syncLiveDraft,
      textareaRef,
      warnStarterBlocked,
    ],
  )

  const applyStarter = useCallback(
    (prompt: string, preset?: PromptTemplateModelPreset, options?: ApplyStarterOptions): void => {
      if (sendingRef.current || uploadingRef.current > 0 || commandPendingRef.current) {
        warnStarterBlocked('composer.draft.handleBeforeStarter')
        return
      }
      applyTemplateDecision(
        resolveStarterApplication(liveDraftRef.current.text, templateSessionRef.current !== undefined, textareaRef.current, prompt, options),
        preset,
      )
    },
    [applyTemplateDecision, commandPendingRef, liveDraftRef, sendingRef, templateSessionRef, textareaRef, uploadingRef, warnStarterBlocked],
  )

  const applySlashTemplate = useCallback(
    (prompt: string, preset?: PromptTemplateModelPreset, options?: { autoSend?: boolean }): void => {
      if (sendingRef.current || uploadingRef.current > 0 || commandPendingRef.current) {
        warnStarterBlocked('composer.draft.handleBeforeStarter')
        return
      }
      applyTemplateDecision(
        resolveSlashTemplateApplication(liveDraftRef.current.text, templateSessionRef.current !== undefined, textareaRef.current, prompt, options),
        preset,
      )
    },
    [applyTemplateDecision, commandPendingRef, liveDraftRef, sendingRef, templateSessionRef, textareaRef, uploadingRef, warnStarterBlocked],
  )

  // Prefill (edit and resend): any prefill reference change triggers it, and
  // repeated prefills of the same text also apply. Each picked edit target
  // wholly replaces the attachments (cleared when the target has none);
  // residue from the previous target is never kept.
  useEffect(() => {
    if (prefill === null) return
    if (prefill === lastPrefillRef.current || prefill.tick === lastPrefillTickRef.current) return
    lastPrefillRef.current = prefill
    lastPrefillTickRef.current = prefill.tick
    if (prefill.activateTemplate === true && prefill.onlyIfEmpty === true) {
      applyStarter(prefill.text, presetOfTemplate(prefill), {
        onlyIfEmpty: true,
        ...(prefill.autoSend === true ? { autoSend: true } : {}),
      })
      return
    }
    // onlyIfEmpty: refuse prefill while the draft is non-empty/editing/in
    // flight (read via ref; no extra effect deps).
    if (prefill.onlyIfEmpty === true) {
      const live = liveDraftRef.current
      if (
        live.text.trim() !== '' ||
        templateSessionRef.current !== undefined ||
        live.attachments.length > 0 ||
        live.references.length > 0 ||
        live.targetEntryId !== null ||
        sendingRef.current ||
        uploadingRef.current > 0 ||
        commandPendingRef.current
      ) {
        pushNotice({
          type: 'notification',
          level: 'warning',
          title: t('composer.draft.handleBeforeStarter'),
          target: { kind: 'conversation', conversationId: conversation.id },
        })
        return
      }
    }
    const target = {
      text: prefill.text,
      ...(prefill.entryId !== undefined ? { entryId: prefill.entryId } : {}),
      ...(prefill.attachments !== undefined ? { attachments: prefill.attachments } : {}),
      ...(prefill.references !== undefined ? { references: prefill.references } : {}),
    }
    const nextEditing = isHistoricalEdit(target) ? prefill.entryId! : null
    const nextAttachments = attachmentsOfEditTarget(target)
    const nextReferences = referencesOfEditTarget(target)
    setSavedSessionDraft(null)
    setTemplateSession(undefined)
    setText(prefill.text)
    setEditingEntryId(nextEditing)
    setAttachments(nextAttachments)
    setReferences(nextReferences)
    syncLiveDraft(prefill.text, nextEditing, nextAttachments, nextReferences)
    focusComposerInput(textareaRef, 'end')
  }, [prefill, applyStarter, setReferences, syncLiveDraft, setTemplateSession, t, pushNotice, conversation.id, textareaRef])

  const cancelEdit = useCallback((): void => {
    setEditingEntryId(null)
    setTemplateSession(undefined)
    setText('')
    setAttachments([])
    setReferences([])
    setSavedSessionDraft(null)
    draftPersistence.clearSavedDraft(sessionScopeKey)
    syncLiveDraft('', null, [], [])
    onClearTemplatePreset?.()
  }, [draftPersistence, onClearTemplatePreset, sessionScopeKey, setReferences, setTemplateSession, syncLiveDraft])

  const restoreSavedSessionDraft = useCallback((): void => {
    const candidate = savedSessionDraft ?? draftPersistence.readSavedDraft(sessionScopeKey)
    if (candidate === null) return
    setSavedSessionDraft(null)
    setTemplateSession(undefined)
    setText(candidate.text)
    setEditingEntryId(null)
    setReferences(candidate.references)
    syncLiveDraft(candidate.text, null, attachments, candidate.references)
    requestAnimationFrame(() => {
      if (mountedRef.current) focusComposerInput(textareaRef, 'end')
    })
  }, [attachments, draftPersistence, mountedRef, savedSessionDraft, sessionScopeKey, setReferences, setTemplateSession, syncLiveDraft, textareaRef])

  const dismissSavedSessionDraft = useCallback((): void => {
    setSavedSessionDraft(null)
    draftPersistence.clearSavedDraft(sessionScopeKey)
  }, [draftPersistence, sessionScopeKey])

  const setDraftState = useCallback((next: string): void => {
    if (templateSessionRef.current !== undefined) {
      setTemplateSession(undefined)
    }
    setSavedSessionDraft(null)
    setText(next)
    syncLiveDraft(next, editingEntryId, attachments)
  }, [editingEntryId, attachments, setTemplateSession, syncLiveDraft, templateSessionRef])

  const updateTemplateSlot = useCallback((name: string, value: string): void => {
    const current = templateSessionRef.current
    if (current === undefined) return
    const next = updateTemplateSessionValue(current, name, value)
    setTemplateSession(next.session)
    setText(next.text)
    liveDraftRef.current = {
      ...liveDraftRef.current,
      text: next.text,
    }
  }, [liveDraftRef, setTemplateSession, setText, templateSessionRef])

  const exitTemplateToPlainText = useCallback((): void => {
    if (templateSessionRef.current === undefined) return
    scheduleExitFocus('end')
    setTemplateSession(undefined)
  }, [scheduleExitFocus, setTemplateSession, templateSessionRef])

  const clearTemplateSession = useCallback((): void => {
    scheduleExitFocus('start')
    setTemplateSession(undefined)
    setText('')
    liveDraftRef.current = {
      ...liveDraftRef.current,
      text: '',
    }
    onClearTemplatePreset?.()
  }, [liveDraftRef, onClearTemplatePreset, scheduleExitFocus, setTemplateSession, setText])

  const insertTextState = useCallback((fragment: string): void => {
    setSavedSessionDraft(null)
    const wasInTemplate = templateSessionRef.current !== undefined
    if (wasInTemplate) {
      setTemplateSession(undefined)
    }
    const el = textareaRef.current
    const currentText = liveDraftRef.current.text
    if (el === null) {
      const appended = currentText + fragment
      setText(appended)
      syncLiveDraft(appended, editingEntryId, attachments)
      if (wasInTemplate) scheduleExitFocus('end')
      return
    }
    const caret = el.selectionStart ?? currentText.length
    const { next, nextCaret } = insertAtCaret(currentText, caret, fragment, el.selectionEnd ?? caret)
    setText(next)
    syncLiveDraft(next, editingEntryId, attachments)
    focusComposerInputWithCaret(textareaRef, nextCaret)
  }, [editingEntryId, attachments, scheduleExitFocus, setTemplateSession, syncLiveDraft, templateSessionRef, textareaRef])

  const stageAttachment = useCallback((attachment: PendingAttachment): void => {
    if (sendingRef.current) return
    setAttachments((prev) => {
      if (prev.some((a) => a.artifactId === attachment.artifactId)) return prev
      const next = [...prev, attachment]
      syncLiveDraft(liveDraftRef.current.text, liveDraftRef.current.targetEntryId, next)
      return next
    })
  }, [liveDraftRef, sendingRef, setAttachments, syncLiveDraft])

  const removeAttachment = useCallback((artifactId: string): void => {
    setAttachments((prev) => {
      const next = prev.filter((a) => a.artifactId !== artifactId)
      syncLiveDraft(liveDraftRef.current.text, liveDraftRef.current.targetEntryId, next)
      return next
    })
  }, [syncLiveDraft])

  const stageReference = useCallback((reference: ContextReference): void => {
    if (sendingRef.current) return
    const merged = mergeContextReferences(referencesRef.current, [reference])
    if (!merged.changed) return
    setSavedSessionDraft(null)
    setReferences(merged.references)
    syncLiveReferences(merged.references)
  }, [referencesRef, sendingRef, setReferences, syncLiveReferences])

  const removeReference = useCallback((target: Pick<ContextReference, 'provider' | 'id'>): void => {
    const next = removeContextReference(referencesRef.current, target)
    if (next.length === referencesRef.current.length) return
    setReferences(next)
    syncLiveReferences(next)
  }, [referencesRef, setReferences, syncLiveReferences])

  const applyHistoryEdit = useCallback((target: EditRequestTarget): void => {
    const nextAttachments = attachmentsOfEditTarget(target)
    const nextReferences = referencesOfEditTarget(target)
    setSavedSessionDraft(null)
    setTemplateSession(undefined)
    setText(target.text)
    setEditingEntryId(target.entryId ?? null)
    // Entering a history edit also wholly replaces attachments and references
    // (an empty list clears the old draft).
    setAttachments(nextAttachments)
    setReferences(nextReferences)
    syncLiveDraft(target.text, target.entryId ?? null, nextAttachments, nextReferences)
    requestAnimationFrame(() => {
      if (mountedRef.current) focusComposerInput(textareaRef, 'end')
    })
  }, [setReferences, setTemplateSession, syncLiveDraft, textareaRef])

  const applyHistoryRecall = useCallback(
    (
      recalledText: string,
      recalledReferences?: ReadonlyArray<ContextReference>,
      mode: 'replace' | 'append' = 'replace',
    ): void => {
      if (sendingRef.current) return
      setSavedSessionDraft(null)
      setTemplateSession(undefined)
      const currentText = liveDraftRef.current.text
      const nextText =
        mode === 'append' && currentText.trim() !== ''
          ? `${currentText.replace(/\s+$/, '')}\n\n${recalledText}`
          : recalledText
      const baseRefs = mode === 'append' ? referencesRef.current : []
      const nextRefs =
        recalledReferences !== undefined && recalledReferences.length > 0
          ? mergeContextReferences(baseRefs, recalledReferences).references
          : [...baseRefs]
      setText(nextText)
      setReferences(nextRefs)
      syncLiveDraft(nextText, editingEntryId, attachments, nextRefs)
      requestAnimationFrame(() => {
        if (mountedRef.current) focusComposerInput(textareaRef, 'end')
      })
    },
    [attachments, editingEntryId, liveDraftRef, mountedRef, referencesRef, sendingRef, setReferences, setTemplateSession, setText, syncLiveDraft, textareaRef],
  )

  const readLiveDraft = useCallback((): string => liveDraftRef.current.text, [])

  const restoreRecoverableDraft = useCallback((): void => {
    const consumed = consumeRecoverableDraft(conversation.id)
    if (consumed === null) return
    setSavedSessionDraft(null)
    applyConsumedRecoverableDraft(consumed)
    if (consumed.templateSession === undefined) {
      requestAnimationFrame(() => {
        if (mountedRef.current) focusComposerInput(textareaRef, 'end')
      })
    }
  }, [applyConsumedRecoverableDraft, conversation.id, textareaRef])

  const dismissRecoverableDraft = useCallback((): void => {
    clearRecoverableDraft(conversation.id)
  }, [conversation.id])

  const clearSavedSessionDraft = useCallback(
    (targetConversationId?: number): void => {
      const targetId = targetConversationId ?? conversation.id
      if (targetId === conversation.id) {
        setSavedSessionDraft(null)
      }
      draftPersistence.clearSavedDraft(conversationDraftScopeKey(targetId))
    },
    [conversation.id, draftPersistence],
  )

  return {
    text,
    templateSession,
    attachments,
    references,
    editingEntryId,
    recoverableDraft,
    savedSessionDraft,
    restoreSavedSessionDraft,
    dismissSavedSessionDraft,
    clearSavedSessionDraft,
    restoreRecoverableDraft,
    dismissRecoverableDraft,
    setDraftState,
    insertTextState,
    applyStarter,
    applySlashTemplate,
    updateTemplateSlot,
    exitTemplateToPlainText,
    clearTemplateSession,
    stageAttachment,
    removeAttachment,
    stageReference,
    removeReference,
    applyHistoryEdit,
    applyHistoryRecall,
    cancelEdit,
    readLiveDraft,
  }
}
