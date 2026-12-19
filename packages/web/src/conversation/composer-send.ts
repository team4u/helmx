/**
 * Unified composer send-pipeline hook: draft/prefill/session/recoverable draft
 * restoration, env-blocker gating, uploads, slash/plugin commands, optimistic
 * send with rollback, queued withdrawal, and dirty reporting.
 */
import { MODEL_THINKING_LEVELS } from '@helmx/protocol/browser'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  DEFAULT_HELMX_LOCALE,
  type ContextReference,
  type ConversationAttachmentRef,
  type ConversationSummary,
  type PromptModelScope,
  type QueuedConversationInput,
  type WhenBusy,
} from '@helmx/protocol/browser'
import type { ComposerCommandInvokeMeta, ComposerCommandRegistry } from '@helmx/plugin-client'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { insertAtCaret, matchPluginSlash, removeTokenBeforeCaret, type QualifiedCommand } from '../lib/commands-model.js'
import { useHelmxExternalStore, useOptionalLocale, useStoreActions } from '../lib/store-context.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import {
  ENV_BLOCKER_CLEAR,
  attachmentsOfEditTarget,
  draftVersionOf,
  isHistoricalEdit,
  normalizeNextTurnOverride,
  parseCompactSlashCommand,
  referencesOfEditTarget,
  resolveSlashTemplateApplication,
  resolveStarterApplication,
  sameDraftVersion,
  shouldRestoreEditOnFailure,
  type ComposerDraftVersion,
  type NextTurnModelOverride,
  type PendingAttachment,
  type SessionEnvBlocker,
  type TemplateApplyDecision,
  type TemplateApplyReasonKey,
} from './composer-model.js'
import { useTemplateExitFocus } from './composer-shell-props.js'
import { contextReferenceKey, mergeContextReferences, removeContextReference } from './context-references.js'
import {
  clearComposerDirty,
  clearRecoverableDraft,
  consumeRecoverableDraft,
  conversationDraftScopeKey,
  focusComposerInput,
  focusComposerInputWithCaret,
  formatRecoverableDraftSummary,
  getRecoverableDraft,
  setComposerDirty,
  setRecoverableDraft,
  useComposerDraftPersistence,
  useRecoverableDraft,
  type ComposerDirtySnapshot,
  type PersistedSessionDraft,
} from './conversation-stores.js'
import { loadFullEditTarget } from './history-edit.js'
import type { ConversationDirtySink } from './conversation-window-model.js'
import { isConversationTailTrimmed } from './entry-window-model.js'
import { dispatchPluginSlashCommand } from './plugin-command-exec.js'
import { presetOfTemplate, type ApplyStarterOptions, type PromptTemplateModelPreset } from './prompt-templates-model.js'
import { updateTemplateSessionValue, type TemplateSessionState } from './template-slots-model.js'
import type { EditRequestTarget } from './timeline-model.js'

export interface UploadFileTask {
  readonly key: string; readonly file: File; readonly name: string; readonly size: number
  readonly mimeType: string; readonly status: 'uploading' | 'failed'; readonly error?: string
}

export interface ComposerPrefill {
  text: string; entryId?: number; truncated?: true; attachments?: ConversationAttachmentRef[]; references?: ContextReference[]
  tick: number; onlyIfEmpty?: boolean; activateTemplate?: boolean; autoSend?: boolean
  model?: string; thinkingLevel?: string; modelScope?: PromptModelScope
}

export interface ComposerSendInput {
  conversation: ConversationSummary
  prefill: ComposerPrefill | null
  onSendingChange?: (sending: boolean) => void
  onNewThread?: () => void
  textareaRef: { current: HTMLTextAreaElement | null }
  slashPluginCommands: ReadonlyArray<QualifiedCommand>
  envConfigurable: boolean
  working: boolean
  dirtyKey?: string
  dirtySink?: ConversationDirtySink | null
  commandRegistry?: ComposerCommandRegistry
  nextTurnOverride?: NextTurnModelOverride | null
  onApplyNextTurnOverride?: (preset: PromptTemplateModelPreset) => void
  onClearTemplatePreset?: () => void
  onConsumeNextTurnOverride?: (consumed: NextTurnModelOverride) => void
  onSubmittedInput?: (text: string, references?: ReadonlyArray<ContextReference>) => void
}

let uploadTaskSeq = 0

export function useComposerSend(input: ComposerSendInput, tOverride?: WebMessageTranslator) {
  const {
    conversation, prefill, onSendingChange, onNewThread, textareaRef, slashPluginCommands,
    envConfigurable, working, dirtyKey, dirtySink, commandRegistry, onApplyNextTurnOverride, onClearTemplatePreset,
  } = input
  const conversationId = conversation.id
  const { invokePluginAction, pushNotice, loadConversationDetail } = useStoreActions()
  const externalStore = useHelmxExternalStore()
  const { t: localeT } = useWebLocale()
  const t = tOverride ?? localeT
  const locale = useOptionalLocale() ?? DEFAULT_HELMX_LOCALE

  const [text, setText] = useState('')
  const [templateSession, setTemplateSessionState] = useState<TemplateSessionState | undefined>(undefined)
  const [attachments, setAttachments] = useState<PendingAttachment[]>([])
  const [references, setReferencesState] = useState<ContextReference[]>([])
  const [editingEntryId, setEditingEntryId] = useState<number | null>(null)
  const [sending, setSending] = useState(false)
  const [uploading, setUploading] = useState(0)
  const [runningCommand, setRunningCommand] = useState<QualifiedCommand | null>(null)
  const [envBlocker, setEnvBlocker] = useState<SessionEnvBlocker>(ENV_BLOCKER_CLEAR)
  const [uploadTasks, setUploadTasks] = useState<UploadFileTask[]>([])
  const [savedSessionDraft, setSavedSessionDraft] = useState<PersistedSessionDraft | null>(null)
  const [hydratedScopeKey, setHydratedScopeKey] = useState<string | null>(null)

  const templateSessionRef = useRef<TemplateSessionState | undefined>(undefined)
  const referencesRef = useRef<ContextReference[]>([])
  const uploadTasksRef = useRef<UploadFileTask[]>([])
  uploadTasksRef.current = uploadTasks
  const sendingRef = useRef(false)
  const uploadingRef = useRef(0)
  const envBlockedRef = useRef(false)
  const commandPendingRef = useRef(false)
  const commandGenRef = useRef(0)
  const withdrawingRef = useRef(false)
  const mountedRef = useRef(true)
  const liveDraftRef = useRef<ComposerDraftVersion>(draftVersionOf('', null, [], []))
  const dirtySinkRef = useRef(dirtySink); dirtySinkRef.current = dirtySink
  const activeConvIdRef = useRef(conversationId)
  // A submitted input lands at the live end; a window trimmed by deep paging must reload the latest page to show it.
  const revealSubmittedInput = useStableCallback((targetId: number): void => {
    if (isConversationTailTrimmed(externalStore?.getConversationDetail(targetId))) void loadConversationDetail(targetId, true, { silent: true, latest: true })
  })
  const workingRef = useRef(working); workingRef.current = working
  const pendingAskCountRef = useRef(conversation.pendingAskCount); pendingAskCountRef.current = conversation.pendingAskCount
  const nextTurnOverrideRef = useRef(input.nextTurnOverride); nextTurnOverrideRef.current = input.nextTurnOverride
  const onConsumeNextTurnOverrideRef = useRef(input.onConsumeNextTurnOverride); onConsumeNextTurnOverrideRef.current = input.onConsumeNextTurnOverride
  const onSubmittedInputRef = useRef(input.onSubmittedInput); onSubmittedInputRef.current = input.onSubmittedInput
  const autoSendTriggerRef = useRef<((overrideModel?: NextTurnModelOverride) => void) | null>(null)

  const setTemplateSession = useCallback((next: TemplateSessionState | undefined) => {
    templateSessionRef.current = next; setTemplateSessionState(next)
  }, [])
  const setReferences = useCallback((next: ContextReference[]) => {
    referencesRef.current = next; setReferencesState(next)
  }, [])

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])
  useLayoutEffect(() => { activeConvIdRef.current = conversationId }, [conversationId])

  const isActiveConv = useCallback((id: number) => activeConvIdRef.current === id, [])
  const isActiveMountedConv = useCallback((id: number) => mountedRef.current && activeConvIdRef.current === id, [])

  const publishHiddenDirty = useCallback(() => {
    const sink = dirtySinkRef.current
    if (sink == null) return
    const live = liveDraftRef.current
    const snap: ComposerDirtySnapshot = {
      hasDraftText: live.text.trim() !== '' || templateSessionRef.current !== undefined,
      editingEntry: live.targetEntryId !== null,
      hasAttachments: live.attachments.length > 0,
      hasReferences: live.references.length > 0,
      busy: sendingRef.current || uploadingRef.current > 0 || commandPendingRef.current,
    }
    sink.current = snap
    sink.publish?.(snap)
  }, [])

  const syncLiveDraft = useCallback(
    (nextText: string, target: number | null, nextAttachments: ReadonlyArray<PendingAttachment>, nextRefs?: ReadonlyArray<ContextReference>) => {
      liveDraftRef.current = draftVersionOf(nextText, target, nextAttachments, nextRefs ?? referencesRef.current)
      publishHiddenDirty()
    },
    [publishHiddenDirty],
  )
  const syncLiveReferences = useCallback((nextRefs: ReadonlyArray<ContextReference>) => {
    liveDraftRef.current = { ...liveDraftRef.current, references: nextRefs.map(contextReferenceKey) }
    publishHiddenDirty()
  }, [publishHiddenDirty])

  const replaceFullDraft = useCallback(
    (nextText: string, nextEditing: number | null, nextAtts: PendingAttachment[], nextRefs: ContextReference[], nextTemplate?: TemplateSessionState) => {
      setSavedSessionDraft(null)
      setTemplateSession(nextTemplate)
      setText(nextText)
      setEditingEntryId(nextEditing)
      setAttachments(nextAtts)
      setReferences(nextRefs)
      syncLiveDraft(nextText, nextEditing, nextAtts, nextRefs)
    },
    [setReferences, setTemplateSession, syncLiveDraft],
  )

  const handleEnvBlocker = useStableCallback((blocker: SessionEnvBlocker) => {
    envBlockedRef.current = blocker.blocked; setEnvBlocker(blocker)
  })
  useEffect(() => {
    if (envConfigurable) return
    envBlockedRef.current = false; setEnvBlocker(ENV_BLOCKER_CLEAR)
  }, [envConfigurable])

  // ---- Draft & Persistence ----
  const lastPrefillRef = useRef<ComposerPrefill | null>(null)
  const lastPrefillTickRef = useRef<number | null>(null)
  const prevConvIdRef = useRef(conversationId)
  const restoredOnMountRef = useRef<string | null>(null)
  const scheduleExitFocus = useTemplateExitFocus(templateSession, textareaRef)
  const recoverableDraft = useRecoverableDraft(conversationId)
  const draftPersistence = useComposerDraftPersistence()
  const sessionScopeKey = conversationDraftScopeKey(conversationId)

  const focusEndNextFrame = useCallback(() => {
    requestAnimationFrame(() => { if (mountedRef.current) focusComposerInput(textareaRef, 'end') })
  }, [textareaRef])

  useEffect(() => {
    const switched = prevConvIdRef.current !== conversationId
    if (switched) {
      prevConvIdRef.current = conversationId
      restoredOnMountRef.current = null
      lastPrefillRef.current = null
      lastPrefillTickRef.current = null
      scheduleExitFocus(null)
      commandGenRef.current += 1
      commandPendingRef.current = false
      setRunningCommand(null)
      replaceFullDraft('', null, [], [], undefined)
    }
    const pending = getRecoverableDraft(conversationId)
    if (pending !== null && !switched && sameDraftVersion(liveDraftRef.current, draftVersionOf(pending.text, pending.entryId ?? null, pending.attachments, pending.references ?? []))) {
      clearRecoverableDraft(conversationId)
      setHydratedScopeKey(sessionScopeKey)
      return
    }
    const live = liveDraftRef.current
    const isClean = (switched || (live.text === '' && templateSessionRef.current === undefined && live.targetEntryId === null && live.attachments.length === 0 && live.references.length === 0))
      && !sendingRef.current && uploadingRef.current === 0 && !commandPendingRef.current
    const consumed = isClean && pending !== null ? consumeRecoverableDraft(conversationId) : null
    if (consumed !== null) {
      replaceFullDraft(consumed.text, consumed.entryId ?? null, [...consumed.attachments], [...(consumed.references ?? [])], consumed.templateSession)
      setHydratedScopeKey(sessionScopeKey)
      return
    }
    if ((switched || isClean) && restoredOnMountRef.current !== sessionScopeKey) {
      restoredOnMountRef.current = sessionScopeKey
      const candidate = draftPersistence.readSavedDraft(sessionScopeKey)
      setSavedSessionDraft(candidate && (candidate.text.trim() !== '' || candidate.references.length > 0) ? candidate : null)
    }
    setHydratedScopeKey(sessionScopeKey)
  }, [conversationId, draftPersistence, sessionScopeKey])

  useEffect(() => {
    if (hydratedScopeKey !== sessionScopeKey || prevConvIdRef.current !== conversationId) return
    if (sendingRef.current || editingEntryId !== null || templateSession !== undefined) return
    if (savedSessionDraft !== null && text === '' && references.length === 0) return
    draftPersistence.writeSavedDraft(sessionScopeKey, { text, references })
  }, [conversationId, draftPersistence, hydratedScopeKey, sessionScopeKey, text, references, editingEntryId, templateSession, savedSessionDraft])

  const warnBlocked = useCallback(
    (key: TemplateApplyReasonKey) => pushNotice({ type: 'notification', level: 'warning', title: t(key), target: { kind: 'conversation', conversationId } }),
    [conversationId, pushNotice, t],
  )

  const applyTemplateDecision = useCallback(
    (decision: TemplateApplyDecision, preset?: PromptTemplateModelPreset) => {
      if (decision.kind === 'blocked') { warnBlocked(decision.reasonKey); return }
      setSavedSessionDraft(null)
      if (decision.kind === 'template') {
        setTemplateSession(decision.init.session)
        setText(decision.init.text)
        syncLiveDraft(decision.init.text, editingEntryId, attachments)
        if (preset) onApplyNextTurnOverride?.(preset)
        return
      }
      setTemplateSession(undefined)
      setText(decision.text)
      syncLiveDraft(decision.text, editingEntryId, attachments)
      if (preset) onApplyNextTurnOverride?.(preset)
      if (decision.shouldAutoSend && !workingRef.current && pendingAskCountRef.current === 0 && liveDraftRef.current.targetEntryId === null && !envBlockedRef.current && autoSendTriggerRef.current) {
        const norm = preset ? normalizeNextTurnOverride(preset) : undefined
        autoSendTriggerRef.current(norm ? { ...norm, modelScope: preset?.modelScope ?? 'nextTurn', fromTemplate: true } : undefined)
        return
      }
      focusComposerInputWithCaret(textareaRef, decision.nextCaret)
    },
    [attachments, editingEntryId, onApplyNextTurnOverride, setTemplateSession, syncLiveDraft, textareaRef, warnBlocked],
  )

  const applyPromptKind = useCallback(
    (kind: 'starter' | 'slash', prompt: string, preset?: PromptTemplateModelPreset, options?: ApplyStarterOptions) => {
      if (sendingRef.current || uploadingRef.current > 0 || commandPendingRef.current) { warnBlocked('composer.draft.handleBeforeStarter'); return }
      const resolver = kind === 'starter' ? resolveStarterApplication : resolveSlashTemplateApplication
      applyTemplateDecision(resolver(liveDraftRef.current.text, templateSessionRef.current !== undefined, textareaRef.current, prompt, options), preset)
    },
    [applyTemplateDecision, textareaRef, warnBlocked],
  )
  const applyStarter = useCallback((prompt: string, preset?: PromptTemplateModelPreset, options?: ApplyStarterOptions) => applyPromptKind('starter', prompt, preset, options), [applyPromptKind])
  const applySlashTemplate = useCallback((prompt: string, preset?: PromptTemplateModelPreset, options?: { autoSend?: boolean }) => applyPromptKind('slash', prompt, preset, options), [applyPromptKind])

  const historyEditRequest = useRef(0)
  const applyHistoryEdit = useCallback((target: EditRequestTarget) => {
    const request = ++historyEditRequest.current
    const apply = (full: EditRequestTarget) => {
      replaceFullDraft(full.text, full.entryId ?? null, attachmentsOfEditTarget(full), referencesOfEditTarget(full))
      focusEndNextFrame()
    }
    if (!target.truncated) { apply(target); return }
    const draft = liveDraftRef.current
    void loadFullEditTarget(conversationId, target).then((full) => {
      if (historyEditRequest.current === request && isActiveMountedConv(conversationId) && liveDraftRef.current === draft && !sendingRef.current) apply(full)
    }).catch((error: unknown) => {
      if (historyEditRequest.current !== request || !isActiveMountedConv(conversationId)) return
      pushNotice({ type: 'notification', level: 'error', title: t('conv.human.cannotEditTitle'), body: error instanceof Error ? error.message : String(error), target: { kind: 'conversation', conversationId } })
    })
  }, [conversationId, isActiveMountedConv, focusEndNextFrame, pushNotice, replaceFullDraft, t])

  useEffect(() => {
    if (!prefill || prefill === lastPrefillRef.current || prefill.tick === lastPrefillTickRef.current) return
    lastPrefillRef.current = prefill
    lastPrefillTickRef.current = prefill.tick
    if (prefill.truncated) { applyHistoryEdit(prefill); return }
    historyEditRequest.current++
    if (prefill.activateTemplate && prefill.onlyIfEmpty) {
      applyStarter(prefill.text, presetOfTemplate(prefill), { onlyIfEmpty: true, ...(prefill.autoSend ? { autoSend: true } : {}) })
      return
    }
    if (prefill.onlyIfEmpty) {
      const live = liveDraftRef.current
      if (live.text.trim() !== '' || templateSessionRef.current !== undefined || live.attachments.length > 0 || live.references.length > 0 || live.targetEntryId !== null || sendingRef.current || uploadingRef.current > 0 || commandPendingRef.current) {
        warnBlocked('composer.draft.handleBeforeStarter'); return
      }
    }
    const target: EditRequestTarget = {
      text: prefill.text,
      ...(prefill.entryId !== undefined ? { entryId: prefill.entryId } : {}),
      ...(prefill.attachments !== undefined ? { attachments: prefill.attachments } : {}),
      ...(prefill.references !== undefined ? { references: prefill.references } : {}),
    }
    replaceFullDraft(prefill.text, isHistoricalEdit(target) ? prefill.entryId! : null, attachmentsOfEditTarget(target), referencesOfEditTarget(target))
    focusComposerInput(textareaRef, 'end')
  }, [prefill, applyHistoryEdit, applyStarter, replaceFullDraft, warnBlocked, textareaRef])

  const cancelEdit = useCallback(() => {
    draftPersistence.clearSavedDraft(sessionScopeKey)
    replaceFullDraft('', null, [], [])
    onClearTemplatePreset?.()
  }, [draftPersistence, onClearTemplatePreset, replaceFullDraft, sessionScopeKey])

  const restoreSavedSessionDraft = useCallback(() => {
    const candidate = savedSessionDraft ?? draftPersistence.readSavedDraft(sessionScopeKey)
    if (!candidate) return
    replaceFullDraft(candidate.text, null, attachments, candidate.references)
    focusEndNextFrame()
  }, [attachments, draftPersistence, focusEndNextFrame, replaceFullDraft, savedSessionDraft, sessionScopeKey])

  const dismissSavedSessionDraft = useCallback(() => {
    setSavedSessionDraft(null); draftPersistence.clearSavedDraft(sessionScopeKey)
  }, [draftPersistence, sessionScopeKey])

  const clearSavedSessionDraft = useCallback((targetId?: number) => {
    const id = targetId ?? conversationId
    if (id === conversationId) setSavedSessionDraft(null)
    draftPersistence.clearSavedDraft(conversationDraftScopeKey(id))
  }, [conversationId, draftPersistence])

  const setDraftState = useCallback((next: string) => {
    if (templateSessionRef.current !== undefined) setTemplateSession(undefined)
    setSavedSessionDraft(null); setText(next)
    syncLiveDraft(next, editingEntryId, attachments)
  }, [editingEntryId, attachments, setTemplateSession, syncLiveDraft])

  const updateTemplateSlot = useCallback((name: string, value: string) => {
    const cur = templateSessionRef.current
    if (!cur) return
    const next = updateTemplateSessionValue(cur, name, value)
    setTemplateSession(next.session); setText(next.text)
    liveDraftRef.current = { ...liveDraftRef.current, text: next.text }
  }, [setTemplateSession])

  const exitTemplateToPlainText = useCallback(() => {
    if (!templateSessionRef.current) return
    scheduleExitFocus('end'); setTemplateSession(undefined)
  }, [scheduleExitFocus, setTemplateSession])

  const clearTemplateSession = useCallback(() => {
    scheduleExitFocus('start'); setTemplateSession(undefined); setText('')
    liveDraftRef.current = { ...liveDraftRef.current, text: '' }
    onClearTemplatePreset?.()
  }, [onClearTemplatePreset, scheduleExitFocus, setTemplateSession])

  const insertTextState = useCallback((fragment: string) => {
    setSavedSessionDraft(null)
    const wasInTemplate = templateSessionRef.current !== undefined
    if (wasInTemplate) setTemplateSession(undefined)
    const el = textareaRef.current
    const currentText = liveDraftRef.current.text
    if (!el) {
      const appended = currentText + fragment
      setText(appended); syncLiveDraft(appended, editingEntryId, attachments)
      if (wasInTemplate) scheduleExitFocus('end')
      return
    }
    const caret = el.selectionStart ?? currentText.length
    const { next, nextCaret } = insertAtCaret(currentText, caret, fragment, el.selectionEnd ?? caret)
    setText(next); syncLiveDraft(next, editingEntryId, attachments)
    focusComposerInputWithCaret(textareaRef, nextCaret)
  }, [editingEntryId, attachments, scheduleExitFocus, setTemplateSession, syncLiveDraft, textareaRef])

  const stageAttachment = useCallback((att: PendingAttachment) => {
    if (sendingRef.current) return
    setAttachments((prev) => {
      if (prev.some((a) => a.artifactId === att.artifactId)) return prev
      const next = [...prev, att]
      syncLiveDraft(liveDraftRef.current.text, liveDraftRef.current.targetEntryId, next)
      return next
    })
  }, [syncLiveDraft])

  const removeAttachment = useCallback((artifactId: string) => {
    setAttachments((prev) => {
      const next = prev.filter((a) => a.artifactId !== artifactId)
      syncLiveDraft(liveDraftRef.current.text, liveDraftRef.current.targetEntryId, next)
      return next
    })
  }, [syncLiveDraft])

  const stageReference = useCallback((ref: ContextReference) => {
    if (sendingRef.current) return
    const merged = mergeContextReferences(referencesRef.current, [ref])
    if (!merged.changed) return
    setSavedSessionDraft(null); setReferences(merged.references); syncLiveReferences(merged.references)
  }, [setReferences, syncLiveReferences])

  const removeReference = useCallback((target: Pick<ContextReference, 'provider' | 'id'>) => {
    const next = removeContextReference(referencesRef.current, target)
    if (next.length === referencesRef.current.length) return
    setReferences(next); syncLiveReferences(next)
  }, [setReferences, syncLiveReferences])

  const applyHistoryRecall = useCallback(
    (recalledText: string, recalledReferences?: ReadonlyArray<ContextReference>, mode: 'replace' | 'append' = 'replace') => {
      if (sendingRef.current) return
      const curText = liveDraftRef.current.text
      const nextText = mode === 'append' && curText.trim() !== '' ? `${curText.replace(/\s+$/, '')}\n\n${recalledText}` : recalledText
      const baseRefs = mode === 'append' ? referencesRef.current : []
      const nextRefs = recalledReferences?.length ? mergeContextReferences(baseRefs, recalledReferences).references : [...baseRefs]
      setSavedSessionDraft(null); setTemplateSession(undefined); setText(nextText); setReferences(nextRefs)
      syncLiveDraft(nextText, editingEntryId, attachments, nextRefs)
      focusEndNextFrame()
    },
    [attachments, editingEntryId, focusEndNextFrame, setReferences, setTemplateSession, syncLiveDraft],
  )

  const readLiveDraft = useCallback(() => liveDraftRef.current.text, [])
  const restoreRecoverableDraft = useCallback(() => {
    const consumed = consumeRecoverableDraft(conversationId)
    if (!consumed) return
    replaceFullDraft(consumed.text, consumed.entryId ?? null, [...consumed.attachments], [...(consumed.references ?? [])], consumed.templateSession)
    if (consumed.templateSession === undefined) focusEndNextFrame()
  }, [conversationId, focusEndNextFrame, replaceFullDraft])
  const dismissRecoverableDraft = useCallback(() => clearRecoverableDraft(conversationId), [conversationId])

  // ---- Notices & Uploads ----
  const notifyErrorFor = useCallback(
    (targetId: number, title: string, err: unknown) =>
      pushNotice({ type: 'notification', level: 'error', title, body: err instanceof Error ? err.message : String(err), target: { kind: 'conversation', conversationId: targetId } }),
    [pushNotice],
  )
  const notifyError = useCallback((title: string, err: unknown) => notifyErrorFor(conversationId, title, err), [notifyErrorFor, conversationId])

  useEffect(() => { uploadTasksRef.current = []; setUploadTasks([]) }, [conversationId])

  const uploadFiles = useCallback(async (files: ReadonlyArray<File>) => {
    if (files.length === 0) return
    const targetId = conversationId
    const created: UploadFileTask[] = files.map((file) => ({
      key: `up-${++uploadTaskSeq}`, file, name: file.name || t('composer.standby.unnamedFile'),
      size: file.size, mimeType: file.type || 'application/octet-stream', status: 'uploading',
    }))
    if (isActiveConv(targetId)) setUploadTasks((prev) => { const next = [...prev, ...created]; uploadTasksRef.current = next; return next })
    uploadingRef.current += files.length
    setUploading(uploadingRef.current)
    for (const task of created) {
      try {
        if (task.file.size > 15 * 1024 * 1024) throw new Error(t('composer.attach.tooLarge'))
        const meta = await conversationsApi.uploadArtifact(targetId, task.file)
        if (!isActiveConv(targetId)) continue
        const isImg = task.file.type.toLowerCase().startsWith('image/') || meta.mimeType.toLowerCase().startsWith('image/')
        const uploaded: PendingAttachment = { artifactId: meta.id, name: meta.name, size: meta.size, mimeType: meta.mimeType, ...(isImg ? { localFile: task.file } : {}) }
        if (!liveDraftRef.current.attachments.includes(meta.id)) {
          liveDraftRef.current = { ...liveDraftRef.current, attachments: [...liveDraftRef.current.attachments, meta.id] }
        }
        setAttachments((prev) => (prev.some((a) => a.artifactId === meta.id) ? prev : [...prev, uploaded]))
        setUploadTasks((prev) => { const next = prev.filter((i) => i.key !== task.key); uploadTasksRef.current = next; return next })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (isActiveConv(targetId)) {
          setUploadTasks((prev) => { const next = prev.map((i) => (i.key === task.key ? { ...i, status: 'failed' as const, error: msg } : i)); uploadTasksRef.current = next; return next })
        }
        if (isActiveMountedConv(targetId)) notifyErrorFor(targetId, t('composer.attach.uploadFailedTitle', { name: task.name }), err)
      } finally {
        uploadingRef.current--
        if (isActiveConv(targetId)) { setUploading(uploadingRef.current); publishHiddenDirty() }
      }
    }
  }, [conversationId, isActiveConv, isActiveMountedConv, notifyErrorFor, publishHiddenDirty, t])

  const dismissUpload = useCallback((key: string) => {
    setUploadTasks((prev) => { const next = prev.filter((i) => i.key !== key); uploadTasksRef.current = next; return next })
  }, [])
  const retryUpload = useCallback(async (key: string) => {
    const target = uploadTasksRef.current.find((i) => i.key === key && i.status === 'failed')
    if (!target) return
    dismissUpload(key)
    await uploadFiles([target.file])
  }, [dismissUpload, uploadFiles])

  // ---- Slash & Plugin Commands ----
  const executePluginCommand = useCallback(
    async (cmd: QualifiedCommand, mode: 'token' | 'clear' | 'none', strict: boolean, invokeMeta?: ComposerCommandInvokeMeta) => {
      if (commandPendingRef.current) { if (strict) throw new Error(t('composer.send.busyOrEmpty')); return }
      const targetId = conversationId
      const gen = ++commandGenRef.current
      const before = liveDraftRef.current
      const beforeTemplate = templateSessionRef.current
      const caret = textareaRef.current?.selectionStart ?? before.text.length
      const resolved = mode === 'token' ? removeTokenBeforeCaret(before.text, caret) : { next: '', nextCaret: 0 }
      const expectedAfterClear = draftVersionOf(resolved.next, before.targetEntryId, attachments, referencesRef.current)
      try {
        await dispatchPluginSlashCommand({
          cmd, generation: gen, isCurrentGeneration: (g) => g === commandGenRef.current,
          commandRegistry, conversationId: targetId, invokePluginAction, pushNotice, locale, t,
          awaitLocalResult: true, noticeTarget: { kind: 'conversation', conversationId: targetId },
          ...(invokeMeta !== undefined ? { invokeMeta } : {}),
          prefillTarget: {
            readDraft: () => liveDraftRef.current.text,
            replaceDraft: (next) => {
              if (!isActiveMountedConv(targetId)) return
              setTemplateSession(undefined); setText(next); syncLiveDraft(next, before.targetEntryId, attachments)
              focusComposerInputWithCaret(textareaRef, next.length); publishHiddenDirty()
            },
            focusEnd: () => { if (isActiveMountedConv(targetId)) focusComposerInput(textareaRef, 'end') },
          },
          applyDraftUpdate: () => {
            if (mode === 'none' || !isActiveMountedConv(targetId)) return
            setTemplateSession(undefined); setText(resolved.next); syncLiveDraft(resolved.next, before.targetEntryId, attachments)
            if (mode === 'token') focusComposerInputWithCaret(textareaRef, resolved.nextCaret)
          },
          restoreDraftIfUntouched: () => {
            if (mode !== 'none' && isActiveMountedConv(targetId) && gen === commandGenRef.current && templateSessionRef.current === undefined && shouldRestoreEditOnFailure(liveDraftRef.current, expectedAfterClear)) {
              setTemplateSession(beforeTemplate); setText(before.text); syncLiveDraft(before.text, before.targetEntryId, attachments)
            }
          },
          setPending: (pending, command) => {
            commandPendingRef.current = pending
            if (isActiveConv(targetId)) setRunningCommand(command)
          },
          afterStateChange: () => { if (isActiveConv(targetId)) publishHiddenDirty() },
        })
      } catch (err) { if (strict) throw err }
    },
    [attachments, commandRegistry, conversationId, invokePluginAction, isActiveConv, isActiveMountedConv, locale, publishHiddenDirty, pushNotice, setTemplateSession, syncLiveDraft, t, textareaRef],
  )

  const runPluginCommand = useStableCallback((cmd: QualifiedCommand) => { void executePluginCommand(cmd, 'token', false, { source: 'menu' }) })
  const runPluginCommandDirect = useStableCallback((cmd: QualifiedCommand, meta?: ComposerCommandInvokeMeta) => { void executePluginCommand(cmd, 'none', false, meta ?? { source: 'menu' }) })

  const runSessionCommand = async (
    strict: boolean, operation: () => Promise<unknown>,
    successKey: 'conv.context.resetDone' | 'conv.context.compactionSubmitted',
    failureKey: 'composer.compaction.resetFailed' | 'conv.context.compactionFailed',
  ): Promise<boolean> => {
    if (commandPendingRef.current) { if (strict) throw new Error(t('composer.send.busyOrEmpty')); return true }
    const targetId = conversationId
    const gen = ++commandGenRef.current
    const before = liveDraftRef.current
    const beforeTemplate = templateSessionRef.current
    const expectedAfterClear = draftVersionOf('', before.targetEntryId, attachments, referencesRef.current)
    commandPendingRef.current = true
    if (isActiveMountedConv(targetId)) {
      setTemplateSession(undefined); setText(''); syncLiveDraft('', before.targetEntryId, attachments); publishHiddenDirty()
    }
    try {
      await operation()
      if (isActiveMountedConv(targetId)) pushNotice({ type: 'notification', level: 'info', title: t(successKey), target: { kind: 'conversation', conversationId: targetId } })
      return true
    } catch (err) {
      if (isActiveMountedConv(targetId) && gen === commandGenRef.current && templateSessionRef.current === undefined && shouldRestoreEditOnFailure(liveDraftRef.current, expectedAfterClear)) {
        setTemplateSession(beforeTemplate); setText(before.text); syncLiveDraft(before.text, before.targetEntryId, attachments)
      }
      notifyErrorFor(targetId, t(failureKey), err)
      if (strict) throw err
      return true
    } finally {
      if (gen === commandGenRef.current) commandPendingRef.current = false
      if (isActiveConv(targetId)) publishHiddenDirty()
    }
  }

  const runSlashCommand = async (raw: string, strict = false): Promise<boolean> => {
    const cmd = raw.trim()
    if (cmd === '/new') {
      if (commandPendingRef.current) { if (strict) throw new Error(t('composer.send.busyOrEmpty')); return true }
      setTemplateSession(undefined); setText(''); syncLiveDraft('', liveDraftRef.current.targetEntryId, attachments)
      if (onNewThread) onNewThread()
      else pushNotice({ type: 'notification', level: 'warning', title: t('composer.send.newTopicFromTopBar'), target: { kind: 'conversation', conversationId } })
      return true
    }
    if (cmd === '/clear') return runSessionCommand(strict, () => conversationsApi.reset(conversationId), 'conv.context.resetDone', 'composer.compaction.resetFailed')
    const compactCmd = parseCompactSlashCommand(cmd)
    if (compactCmd !== null) {
      if (conversation.contextUsage?.compacting === true) {
        setText(''); syncLiveDraft('', liveDraftRef.current.targetEntryId, attachments)
        pushNotice({ type: 'notification', level: 'info', title: t('composer.compaction.inProgress'), target: { kind: 'conversation', conversationId } })
        return true
      }
      return runSessionCommand(strict, () => conversationsApi.compact(conversationId, compactCmd.instructions), 'conv.context.compactionSubmitted', 'conv.context.compactionFailed')
    }
    return false
  }

  // ---- Send & Withdraw ----
  const withdrawQueuedInput = useCallback(async (queued: QueuedConversationInput) => {
    if (withdrawingRef.current || sendingRef.current || uploadingRef.current > 0 || commandPendingRef.current) return
    const targetId = conversationId
    withdrawingRef.current = true
    try {
      const res = await conversationsApi.withdraw(targetId, queued.submissionId)
      const baseTarget: EditRequestTarget = res.input ?? queued
      const wAtts = attachmentsOfEditTarget(baseTarget)
      const wRefs = referencesOfEditTarget(baseTarget)
      const summary = formatRecoverableDraftSummary(baseTarget.text, wAtts, 'withdrawn', t, wRefs)
      const activeAndMounted = isActiveMountedConv(targetId)
      const sameConv = isActiveConv(targetId)
      const live = liveDraftRef.current
      const modified = live.text !== '' || templateSessionRef.current !== undefined || live.targetEntryId !== null || live.attachments.length > 0 || live.references.length > 0
      const isExecuted = (res.status === 'already_placed' || res.status === 'settled') && res.entryId !== undefined
      if (res.status === 'withdrawn' || isExecuted) {
        if (sameConv && !modified) {
          applyHistoryEdit(isExecuted ? { ...baseTarget, entryId: res.entryId } : baseTarget)
          publishHiddenDirty()
        }
        if (!activeAndMounted || modified) {
          setRecoverableDraft({ conversationId: targetId, text: baseTarget.text, ...(isExecuted ? { entryId: res.entryId } : {}), attachments: wAtts, ...(wRefs.length > 0 ? { references: wRefs } : {}), kind: 'withdrawn' })
          if (isExecuted) {
            const baseBody = t('composer.send.enteredExecutionBody')
            pushNotice({ type: 'notification', level: 'warning', title: t('composer.send.enteredExecutionTitle'), body: summary ? (activeAndMounted ? `${baseBody}\n${summary}` : summary) : baseBody, target: { kind: 'conversation', conversationId: targetId } })
          } else {
            pushNotice({
              type: 'notification', level: 'info', title: t('composer.send.withdrawnTitle'),
              body: wAtts.length > 0 || wRefs.length > 0 || !activeAndMounted
                ? (activeAndMounted ? t('composer.send.withdrawnBodyWithSummary', { summary: summary || baseTarget.text }) : summary || baseTarget.text)
                : t('composer.send.withdrawnBody', { text: baseTarget.text }),
              target: { kind: 'conversation', conversationId: targetId },
            })
          }
        }
      } else {
        pushNotice({ type: 'notification', level: 'warning', title: t('conv.withdraw.cannotTitle'), body: t('conv.withdraw.enteredExecutionBody', { status: res.status }), target: { kind: 'conversation', conversationId: targetId } })
      }
    } catch (err) {
      notifyErrorFor(targetId, t('conv.withdraw.failedTitle'), err)
    } finally {
      withdrawingRef.current = false
    }
  }, [conversationId, applyHistoryEdit, isActiveConv, isActiveMountedConv, notifyErrorFor, publishHiddenDirty, pushNotice, t])

  const send = useCallback(async (busyMode: WhenBusy = 'steer', strict = false, overrideModel?: NextTurnModelOverride) => {
    const draft = liveDraftRef.current.text
    const payload = draft.trim()
    if ((payload === '' && liveDraftRef.current.attachments.length === 0 && liveDraftRef.current.references.length === 0) || sendingRef.current || uploadingRef.current > 0 || commandPendingRef.current) {
      if (strict) throw new Error(t('composer.send.busyOrEmpty'))
      return
    }
    const targetId = conversationId
    if (envBlockedRef.current) {
      pushNotice({ type: 'notification', level: 'warning', title: t('composer.env.saveOrCancelFirst'), body: envBlocker.reason ?? undefined, target: { kind: 'conversation', conversationId: targetId } })
      if (strict) throw new Error(t('composer.env.saveOrCancelFirst'))
      return
    }
    const editing = editingEntryId !== null
    if (editing && (working || pendingAskCountRef.current > 0)) {
      if (strict) throw new Error(t('conv.composer.editingWorking'))
      return
    }
    const matchedPluginCmd = !editing && payload !== '' ? matchPluginSlash(payload, slashPluginCommands) : undefined
    if (matchedPluginCmd) {
      await executePluginCommand(matchedPluginCmd.cmd, 'clear', strict, { ...(matchedPluginCmd.args ? { args: matchedPluginCmd.args } : {}), source: 'slash' })
      return
    }
    if (!editing && payload !== '' && await runSlashCommand(payload, strict)) return

    const targetEntryId = editingEntryId
    const frozenTemplate = templateSessionRef.current
    const frozenAtts = [...attachments]
    const frozenRefs = [...referencesRef.current]
    const sentAttIds = new Set(frozenAtts.map((a) => a.artifactId))
    const stagedOneTurn = !working && pendingAskCountRef.current === 0 ? normalizeNextTurnOverride(overrideModel ?? nextTurnOverrideRef.current) : undefined
    const expectedAfterClear = draftVersionOf('', null, frozenAtts, [])

    sendingRef.current = true; setSending(true); onSendingChange?.(true)
    clearSavedSessionDraft(targetId)
    setText(''); setTemplateSession(undefined); setReferences([]); setEditingEntryId(null)
    syncLiveDraft('', null, frozenAtts, [])

    try {
      const thinkingLevel = MODEL_THINKING_LEVELS.find(level => level === stagedOneTurn?.thinkingLevel)
      const message = {
        text: payload,
        ...(stagedOneTurn?.model !== undefined ? { model: stagedOneTurn.model } : {}),
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
        ...(stagedOneTurn?.modelScope !== undefined ? { modelScope: stagedOneTurn.modelScope } : {}),
        ...(frozenAtts.length > 0 ? { attachments: frozenAtts.map((a) => a.artifactId) } : {}),
        ...(frozenRefs.length > 0 ? { references: frozenRefs } : {}),
      }
      if (targetEntryId !== null) {
        await conversationsApi.rewrite(targetId, { ...message, entryId: targetEntryId, expectedStateSeq: conversation.stateChangeSeq })
      } else {
        await conversationsApi.submitInput(targetId, { ...message, ...(working ? { whenBusy: busyMode } : {}) })
      }
      onSubmittedInputRef.current?.(payload, frozenRefs)
      revealSubmittedInput(targetId)
      clearSavedSessionDraft(targetId)
      if (isActiveConv(targetId)) {
        if (stagedOneTurn) onConsumeNextTurnOverrideRef.current?.(stagedOneTurn)
        liveDraftRef.current = { ...liveDraftRef.current, attachments: liveDraftRef.current.attachments.filter((id) => !sentAttIds.has(id)) }
        setAttachments((cur) => cur.filter((a) => !sentAttIds.has(a.artifactId)))
      }
    } catch (err) {
      const canRestore = isActiveConv(targetId) && templateSessionRef.current === undefined && shouldRestoreEditOnFailure(liveDraftRef.current, expectedAfterClear)
      if (canRestore) {
        setText(draft); setTemplateSession(frozenTemplate); setReferences(frozenRefs)
        if (targetEntryId !== null) setEditingEntryId(targetEntryId)
        syncLiveDraft(draft, targetEntryId, frozenAtts, frozenRefs)
      }
      if (!canRestore || !isActiveMountedConv(targetId)) {
        setRecoverableDraft({
          conversationId: targetId, text: draft,
          ...(frozenTemplate !== undefined ? { templateSession: frozenTemplate } : {}),
          ...(targetEntryId !== null ? { entryId: targetEntryId } : {}),
          attachments: frozenAtts, ...(frozenRefs.length > 0 ? { references: frozenRefs } : {}), kind: 'failed',
        })
      }
      const detail = err instanceof Error ? err.message : String(err)
      const summary = formatRecoverableDraftSummary(draft, frozenAtts, 'failed', t, frozenRefs)
      pushNotice({
        type: 'notification', level: 'error',
        title: targetEntryId !== null ? t('composer.send.updateFailed') : t('composer.send.sendFailed'),
        body: summary === '' ? detail : detail !== '' ? `${detail}\n${summary}` : summary,
        target: { kind: 'conversation', conversationId: targetId },
      })
      if (strict) throw err
    } finally {
      sendingRef.current = false
      if (isActiveConv(targetId)) { setSending(false); publishHiddenDirty() }
      onSendingChange?.(false)
    }
  }, [attachments, editingEntryId, working, runSlashCommand, syncLiveDraft, onSendingChange, pushNotice, conversationId, conversation.stateChangeSeq, envBlocker, executePluginCommand, isActiveConv, isActiveMountedConv, slashPluginCommands, publishHiddenDirty, setReferences, setTemplateSession, clearSavedSessionDraft, revealSubmittedInput, t])

  autoSendTriggerRef.current = (overrideModel) => { void send('followUp', false, overrideModel) }

  const sendExplicit = useCallback(async (raw: string, whenBusy?: WhenBusy) => {
    const payload = raw.trim()
    if (payload === '' || sendingRef.current || uploadingRef.current > 0) throw new Error(t('composer.send.busyOrEmpty'))
    const targetId = conversationId
    if (envBlockedRef.current) {
      pushNotice({ type: 'notification', level: 'warning', title: t('composer.env.saveOrCancelFirst'), body: envBlocker.reason ?? undefined, target: { kind: 'conversation', conversationId: targetId } })
      throw new Error(t('composer.env.saveOrCancelFirst'))
    }
    sendingRef.current = true; setSending(true); onSendingChange?.(true)
    try {
      await conversationsApi.submitInput(targetId, { text: payload, ...(working ? { whenBusy: whenBusy ?? 'steer' } : {}) })
      revealSubmittedInput(targetId)
    } catch (err) {
      if (isActiveMountedConv(targetId)) notifyErrorFor(targetId, t('composer.send.sendFailed'), err)
      throw err
    } finally {
      sendingRef.current = false
      if (isActiveConv(targetId)) { setSending(false); publishHiddenDirty() }
      onSendingChange?.(false)
    }
  }, [working, onSendingChange, notifyErrorFor, pushNotice, conversationId, envBlocker, isActiveConv, isActiveMountedConv, publishHiddenDirty, revealSubmittedInput, t])

  const dirtySnapshot = useMemo<ComposerDirtySnapshot>(
    () => ({
      hasDraftText: text.trim() !== '' || templateSession !== undefined,
      editingEntry: editingEntryId !== null,
      hasAttachments: attachments.length > 0,
      hasReferences: references.length > 0,
      busy: sending || uploading > 0 || runningCommand !== null,
    }),
    [text, templateSession, editingEntryId, attachments, references, sending, uploading, runningCommand],
  )
  if (dirtySink != null) dirtySink.current = dirtySnapshot
  useEffect(() => { if (dirtyKey !== undefined) setComposerDirty(dirtyKey, dirtySnapshot, conversationId) }, [dirtyKey, dirtySnapshot, conversationId])
  useEffect(() => { if (dirtyKey !== undefined) return () => clearComposerDirty(dirtyKey) }, [dirtyKey])

  return {
    text, templateSession, attachments, uploadTasks, references, editingEntryId, sending, uploading,
    runningCommand, envBlocker, recoverableDraft, savedSessionDraft, restoreSavedSessionDraft,
    dismissSavedSessionDraft, restoreRecoverableDraft, dismissRecoverableDraft,
    sendInFlight: sending || uploading > 0 || runningCommand !== null,
    setDraftState, insertTextState, applyStarter, applySlashTemplate, updateTemplateSlot,
    exitTemplateToPlainText, clearTemplateSession, readLiveDraft, cancelEdit, uploadFiles,
    retryUpload, dismissUpload, stageAttachment, removeAttachment, stageReference, removeReference,
    applyHistoryEdit, applyHistoryRecall, withdrawQueuedInput, send, sendExplicit,
    runPluginCommand, runPluginCommandDirect, handleEnvBlocker, notifyError,
  }
}

export type ComposerSendApi = ReturnType<typeof useComposerSend>
