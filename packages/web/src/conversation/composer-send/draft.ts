/**
 * Draft concern of the composer send pipeline: prefill consumption (edit-and-resend,
 * starters), conversation-switch reset, and every wholesale / incremental mutation of the
 * draft triple. Each mutation mirrors the live draft version so post-await readers never
 * act on a stale render snapshot.
 */
import { useCallback, useEffect, useRef } from 'react'
import type { ContextReference } from '@helmx/protocol/browser'
import { insertAtCaret, removeTokenBeforeCaret, replaceSlashToken } from '../../lib/commands-model.js'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import type { HelmxStoreActions } from '../../lib/store/types.js'
import {
  focusComposerInput,
  focusComposerInputWithCaret,
} from '../composer-controller.js'
import {
  attachmentsOfEditTarget,
  draftVersionOf,
  isHistoricalEdit,
  normalizeNextTurnOverride,
  referencesOfEditTarget,
  sameDraftVersion,
  type NextTurnModelOverride,
  type PendingAttachment,
} from '../composer-model.js'
import { mergeContextReferences, removeContextReference } from '../context-references.js'
import { presetOfTemplate, type ApplyStarterOptions, type PromptTemplateModelPreset } from '../prompt-templates-model.js'
import type { EditRequestTarget } from '../timeline-model.js'
import {
  createTemplateSession,
  updateTemplateSessionValue,
  type TemplateSessionState,
} from '../template-slots-model.js'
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
  /** Remove one pending attachment (synchronously advances the live draft version). */
  readonly removeAttachment: (artifactId: string) => void
  /** Stage one structured context reference (deduped by provider + id). */
  readonly stageReference: (reference: ContextReference) => void
  /** Remove one staged context reference (synchronously advances the live draft version). */
  readonly removeReference: (reference: Pick<ContextReference, 'provider' | 'id'>) => void
  /** ↑ history edit: wholesale replacement of text / anchor / attachments
   * (an empty attachment list clears the old draft). */
  readonly applyHistoryEdit: (target: EditRequestTarget) => void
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
  const pendingTextareaFocusRef = useRef<'end' | 'start' | null>(null)
  const recoverableDraft = useRecoverableDraft(conversation.id)

  useEffect(() => {
    if (templateSession !== undefined || pendingTextareaFocusRef.current === null) return
    const mode = pendingTextareaFocusRef.current
    pendingTextareaFocusRef.current = null
    focusComposerInput(textareaRef, mode)
  }, [templateSession, textareaRef])

  // Leaving history-edit mode only when the conversation actually switches
  // (<Activity> wake re-runs effects for the same conversation.id and must
  // preserve any in-progress history edit). In-flight command bookkeeping of
  // the previous conversation is retired with it.
  // Also auto-restores any recoverable draft saved while this Composer was
  // unmounted or pointed elsewhere when the current draft is clean.
  useEffect(() => {
    const switched = prevConversationIdRef.current !== conversation.id
    if (switched) {
      prevConversationIdRef.current = conversation.id
      lastPrefillRef.current = null
      lastPrefillTickRef.current = null
      pendingTextareaFocusRef.current = null
      commandGenRef.current += 1
      commandPendingRef.current = false
      setText('')
      setTemplateSession(undefined)
      setAttachments([])
      setReferences([])
      setEditingEntryId(null)
      setRunningCommand(null)
      syncLiveDraft('', null, [], [])
    }
    const pending = getRecoverableDraft(conversation.id)
    if (pending === null) return
    const live = liveDraftRef.current
    if (
      !switched &&
      sameDraftVersion(
        live,
        draftVersionOf(pending.text, pending.entryId ?? null, pending.attachments, pending.references ?? []),
      )
    ) {
      clearRecoverableDraft(conversation.id)
      return
    }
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
    if (!isClean) return
    const consumed = consumeRecoverableDraft(conversation.id)
    if (consumed === null) return
    const nextEditing = consumed.entryId ?? null
    const nextAttachments = [...consumed.attachments]
    const nextReferences = [...(consumed.references ?? [])]
    setText(consumed.text)
    setTemplateSession(consumed.templateSession)
    setEditingEntryId(nextEditing)
    setAttachments(nextAttachments)
    setReferences(nextReferences)
    syncLiveDraft(consumed.text, nextEditing, nextAttachments, nextReferences)
  }, [conversation.id])

  const warnStarterBlocked = useCallback(
    (key: 'composer.draft.handleBeforeStarter' | 'composer.draft.clearTextBeforeTemplate'): void => {
      pushNotice({
        type: 'notification',
        level: 'warning',
        title: t(key),
        target: { kind: 'conversation', conversationId: conversation.id },
      })
    },
    [conversation.id, pushNotice, t],
  )

  const commitTemplateSession = useCallback(
    (
      templateInit: NonNullable<ReturnType<typeof createTemplateSession>>,
      preset?: PromptTemplateModelPreset,
    ): void => {
      setTemplateSession(templateInit.session)
      setText(templateInit.text)
      syncLiveDraft(templateInit.text, editingEntryId, attachments)
      if (preset !== undefined) {
        onApplyNextTurnOverride?.(preset)
      }
    },
    [attachments, editingEntryId, onApplyNextTurnOverride, setTemplateSession, setText, syncLiveDraft],
  )

  const commitPlainStarter = useCallback(
    (
      next: string,
      nextCaret: number,
      preset?: PromptTemplateModelPreset,
      shouldAutoSend = false,
    ): void => {
      setTemplateSession(undefined)
      setText(next)
      syncLiveDraft(next, editingEntryId, attachments)
      if (preset !== undefined) {
        onApplyNextTurnOverride?.(preset)
      }
      const canAutoSend =
        shouldAutoSend &&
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
      focusComposerInputWithCaret(textareaRef, nextCaret)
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
    ],
  )

  const applyStarter = useCallback(
    (prompt: string, preset?: PromptTemplateModelPreset, options?: ApplyStarterOptions): void => {
      const live = liveDraftRef.current
      if (
        templateSessionRef.current !== undefined ||
        sendingRef.current ||
        uploadingRef.current > 0 ||
        commandPendingRef.current
      ) {
        warnStarterBlocked('composer.draft.handleBeforeStarter')
        return
      }
      const onlyIfEmpty = options?.onlyIfEmpty === true
      const templateInit = createTemplateSession(prompt)
      const el = textareaRef.current
      const currentText = live.text
      const selStart = !onlyIfEmpty && el !== null ? (el.selectionStart ?? currentText.length) : 0
      const selEnd = !onlyIfEmpty && el !== null ? (el.selectionEnd ?? selStart) : 0

      if (templateInit !== null) {
        const remainingText = onlyIfEmpty
          ? currentText.trim()
          : (currentText.slice(0, selStart) + currentText.slice(selEnd)).trim()
        if (remainingText !== '') {
          warnStarterBlocked(onlyIfEmpty ? 'composer.draft.handleBeforeStarter' : 'composer.draft.clearTextBeforeTemplate')
          return
        }
        commitTemplateSession(templateInit, preset)
        return
      }

      const draftTextWasEmpty = currentText.trim() === ''
      const shouldAutoSend = options?.autoSend === true && draftTextWasEmpty

      if (onlyIfEmpty) {
        if (!draftTextWasEmpty) {
          warnStarterBlocked('composer.draft.handleBeforeStarter')
          return
        }
        commitPlainStarter(prompt, prompt.length, preset, shouldAutoSend)
        return
      }

      if (el === null) {
        const appended = currentText + prompt
        commitPlainStarter(appended, appended.length, preset, shouldAutoSend)
        return
      }
      const { next, nextCaret } = insertAtCaret(currentText, selStart, prompt, selEnd)
      commitPlainStarter(next, nextCaret, preset, shouldAutoSend)
    },
    [
      commandPendingRef,
      commitPlainStarter,
      commitTemplateSession,
      liveDraftRef,
      sendingRef,
      templateSessionRef,
      textareaRef,
      uploadingRef,
      warnStarterBlocked,
    ],
  )

  const applySlashTemplate = useCallback(
    (prompt: string, preset?: PromptTemplateModelPreset, options?: { autoSend?: boolean }): void => {
      const live = liveDraftRef.current
      if (
        templateSessionRef.current !== undefined ||
        sendingRef.current ||
        uploadingRef.current > 0 ||
        commandPendingRef.current
      ) {
        warnStarterBlocked('composer.draft.handleBeforeStarter')
        return
      }
      const caret = textareaRef.current?.selectionStart ?? live.text.length
      const remainingText = removeTokenBeforeCaret(live.text, caret).next.trim()
      const templateInit = createTemplateSession(prompt)
      if (templateInit !== null) {
        if (remainingText !== '') {
          warnStarterBlocked('composer.draft.clearTextBeforeTemplate')
          return
        }
        commitTemplateSession(templateInit, preset)
        return
      }
      const { next, nextCaret } = replaceSlashToken(live.text, caret, prompt)
      commitPlainStarter(next, nextCaret, preset, options?.autoSend === true && remainingText === '')
    },
    [
      commandPendingRef,
      commitPlainStarter,
      commitTemplateSession,
      liveDraftRef,
      sendingRef,
      templateSessionRef,
      textareaRef,
      uploadingRef,
      warnStarterBlocked,
    ],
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
    syncLiveDraft('', null, [], [])
    onClearTemplatePreset?.()
  }, [onClearTemplatePreset, setReferences, setTemplateSession, syncLiveDraft])

  const setDraftState = useCallback((next: string): void => {
    if (templateSessionRef.current !== undefined) {
      setTemplateSession(undefined)
    }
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
    pendingTextareaFocusRef.current = 'end'
    setTemplateSession(undefined)
  }, [setTemplateSession, templateSessionRef])

  const clearTemplateSession = useCallback((): void => {
    pendingTextareaFocusRef.current = 'start'
    setTemplateSession(undefined)
    setText('')
    liveDraftRef.current = {
      ...liveDraftRef.current,
      text: '',
    }
    onClearTemplatePreset?.()
  }, [liveDraftRef, onClearTemplatePreset, setTemplateSession, setText])

  const insertTextState = useCallback((fragment: string): void => {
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
      if (wasInTemplate) {
        pendingTextareaFocusRef.current = 'end'
      }
      return
    }
    const caret = el.selectionStart ?? currentText.length
    const { next, nextCaret } = insertAtCaret(currentText, caret, fragment, el.selectionEnd ?? caret)
    setText(next)
    syncLiveDraft(next, editingEntryId, attachments)
    focusComposerInputWithCaret(textareaRef, nextCaret)
  }, [editingEntryId, attachments, setTemplateSession, syncLiveDraft, templateSessionRef, textareaRef])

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

  const readLiveDraft = useCallback((): string => liveDraftRef.current.text, [])

  const restoreRecoverableDraft = useCallback((): void => {
    const consumed = consumeRecoverableDraft(conversation.id)
    if (consumed === null) return
    const nextEditing = consumed.entryId ?? null
    const nextAttachments = [...consumed.attachments]
    const nextReferences = [...(consumed.references ?? [])]
    setTemplateSession(consumed.templateSession)
    setText(consumed.text)
    setEditingEntryId(nextEditing)
    setAttachments(nextAttachments)
    setReferences(nextReferences)
    syncLiveDraft(consumed.text, nextEditing, nextAttachments, nextReferences)
    if (consumed.templateSession === undefined) {
      requestAnimationFrame(() => {
        if (mountedRef.current) focusComposerInput(textareaRef, 'end')
      })
    }
  }, [conversation.id, setReferences, setTemplateSession, syncLiveDraft, textareaRef])

  const dismissRecoverableDraft = useCallback((): void => {
    clearRecoverableDraft(conversation.id)
  }, [conversation.id])

  return {
    text,
    templateSession,
    attachments,
    references,
    editingEntryId,
    recoverableDraft,
    restoreRecoverableDraft,
    dismissRecoverableDraft,
    setDraftState,
    insertTextState,
    applyStarter,
    applySlashTemplate,
    updateTemplateSlot,
    exitTemplateToPlainText,
    clearTemplateSession,
    removeAttachment,
    stageReference,
    removeReference,
    applyHistoryEdit,
    cancelEdit,
    readLiveDraft,
  }
}
