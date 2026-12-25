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
  type DraftScope,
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
  modelSendBlockerKey,
  normalizeNextTurnOverride,
  parseCompactSlashCommand,
  referencesOfEditTarget,
  resolveSlashTemplateApplication,
  resolveStarterApplication,
  sameDraftVersion,
  type NextTurnModelOverride,
  type PendingAttachment,
  type SessionEnvBlocker,
  type TemplateApplyDecision,
  type TemplateApplyReasonKey,
} from './composer-model.js'
import {
  composerGroupLabels, readComposerGroups, sameComposerGroups, useConversationDraftPersistence, type ConversationSessionDraft,
} from './composer-groups.js'
import { useComposerTemplateControls } from './composer-shell-props.js'
import { mergeContextReferences, removeContextReference } from './context-references.js'
import {
  clearComposerDirty,
  clearRecoverableDraft,
  consumeRecoverableDraft,
  conversationDraftScopeKey,
  focusComposerInput,
  focusComposerInputWithCaret,
  formatRecoverableDraftSummary,
  getRecoverableDraft,
  recallComposerHistory,
  setComposerDirty,
  setRecoverableDraft,
  useRecoverableDraft,
  type ComposerDirtySnapshot,
} from './conversation-stores.js'
import { loadFullEditTarget } from './history-edit.js'
import type { ConversationDirtySink } from './conversation-window-model.js'
import { isConversationTailTrimmed } from './entry-window-model.js'
import { dispatchPluginSlashCommand } from './plugin-command-exec.js'
import { presetOfTemplate, type ApplyStarterOptions, type PromptTemplateModelPreset } from './prompt-templates-model.js'
import type { TemplateSessionState } from './template-slots-model.js'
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
  confirmGroupChange: (question: string) => Promise<boolean>
  conversation: ConversationSummary
  prefill: ComposerPrefill | null
  onSendingChange?: (sending: boolean) => void
  onNewThread?: () => void
  textareaRef: { current: HTMLTextAreaElement | null }
  slashPluginCommands: ReadonlyArray<QualifiedCommand>
  envConfigurable: boolean
  working: boolean
  staged?: boolean
  dirtyKey?: string
  dirtySink?: ConversationDirtySink | null
  commandRegistry?: ComposerCommandRegistry
}

interface ComposerDraft {
  groups?: DraftScope[]
  text: string
  templateSession?: TemplateSessionState
  attachments: PendingAttachment[]
  references: ContextReference[]
  editingEntryId: number | null
  modelOverride?: NextTurnModelOverride
}

const EMPTY_DRAFT: ComposerDraft = { text: '', attachments: [], references: [], editingEntryId: null }

const versionOf = (draft: ComposerDraft) => draftVersionOf(draft.text, draft.editingEntryId, draft.attachments, draft.references, draft.modelOverride)

const describeDirtyDraft = (draft: ComposerDraft, busy: boolean): ComposerDirtySnapshot => ({
  hasDraftText: draft.text.trim() !== '' || draft.templateSession !== undefined || draft.modelOverride !== undefined,
  editingEntry: draft.editingEntryId !== null,
  hasAttachments: draft.attachments.length > 0,
  hasReferences: draft.references.length > 0,
  busy,
})

const hasDraft = (draft: ComposerDraft): boolean =>
  draft.text !== '' || draft.templateSession !== undefined || draft.editingEntryId !== null ||
  draft.attachments.length > 0 || draft.references.length > 0 || draft.modelOverride !== undefined

let uploadTaskSeq = 0

export function useComposerSend(input: ComposerSendInput, tOverride?: WebMessageTranslator) {
  const {
    conversation, prefill, onSendingChange, onNewThread, textareaRef, slashPluginCommands,
    envConfigurable, working, dirtyKey, dirtySink, commandRegistry,
  } = input
  const conversationId = conversation.id
  const { invokePluginAction, pushNotice, loadConversationDetail } = useStoreActions()
  const externalStore = useHelmxExternalStore()
  const { t: localeT } = useWebLocale()
  const t = tOverride ?? localeT
  const locale = useOptionalLocale() ?? DEFAULT_HELMX_LOCALE

  const [draft, setRenderedDraft] = useState(EMPTY_DRAFT)
  const { text, templateSession, attachments, references, editingEntryId, modelOverride } = draft
  const draftRef = useRef(draft)
  const [sending, setSending] = useState(false)
  const [uploading, setUploading] = useState(0)
  const [runningCommand, setRunningCommand] = useState<QualifiedCommand | null>(null)
  const [envBlocker, setEnvBlocker] = useState<SessionEnvBlocker>(ENV_BLOCKER_CLEAR)
  const [uploadTasks, setUploadTasks] = useState<UploadFileTask[]>([])
  const [savedSessionDraft, setSavedSessionDraft] = useState<ConversationSessionDraft | null>(null)
  const [hydratedScopeKey, setHydratedScopeKey] = useState<string | null>(null)

  const uploadTasksRef = useRef<UploadFileTask[]>([])
  const sendingRef = useRef(false)
  const uploadingRef = useRef(0)
  const envBlockedRef = useRef(false)
  const commandPendingRef = useRef(false)
  const commandGenRef = useRef(0)
  const withdrawingRef = useRef(false)
  const mountedRef = useRef(true)
  const activeConvIdRef = useRef(conversationId)
  // A submitted input lands at the live end; a window trimmed by deep paging must reload the latest page to show it.
  const revealSubmittedInput = useStableCallback((targetId: number): void => {
    if (isConversationTailTrimmed(externalStore?.getConversationDetail(targetId))) void loadConversationDetail(targetId, true, { silent: true, latest: true })
  })

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])
  useLayoutEffect(() => { activeConvIdRef.current = conversationId }, [conversationId])

  const isActiveConv = useCallback((id: number) => activeConvIdRef.current === id, [])
  const isActiveMountedConv = useCallback((id: number) => mountedRef.current && activeConvIdRef.current === id, [])

  const isBusy = (): boolean => sendingRef.current || uploadingRef.current > 0 || commandPendingRef.current

  const publishHiddenDirty = useStableCallback(() => {
    if (dirtySink == null) return
    const snapshot = describeDirtyDraft(draftRef.current, isBusy())
    dirtySink.current = snapshot
    dirtySink.publish?.(snapshot)
  })

  const patchDraft = useCallback((patch: Partial<ComposerDraft>): ComposerDraft => {
    // Submit, uploads and editor events must see changes before React commits the next render.
    const next = { ...draftRef.current, ...patch }
    if (!hasDraft(next) && uploadingRef.current === 0) next.groups = undefined
    else next.groups ??= readComposerGroups(externalStore, conversationId).groups
    draftRef.current = next
    setRenderedDraft(next)
    publishHiddenDirty()
    return next
  }, [conversationId, externalStore, publishHiddenDirty])

  const replaceFullDraft = useCallback((next: ComposerDraft) => {
    setSavedSessionDraft(null)
    patchDraft({ ...next, groups: next.groups, templateSession: next.templateSession, modelOverride: next.modelOverride })
  }, [patchDraft])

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
  const persistedDraftRef = useRef<ComposerDraft>(EMPTY_DRAFT)
  const readTemplateSession = useCallback(() => draftRef.current.templateSession, [])
  const handleClearTemplate = useCallback(() => {
    patchDraft({ text: '', templateSession: undefined, ...(draftRef.current.modelOverride?.fromTemplate ? { modelOverride: undefined } : {}) })
  }, [patchDraft])
  const setModelOverride = useCallback((value: NextTurnModelOverride | null) => {
    patchDraft({ modelOverride: normalizeNextTurnOverride(value) })
  }, [patchDraft])
  const clearModelOverride = useCallback((expected: NextTurnModelOverride | undefined) => {
    if (expected !== undefined && activeConvIdRef.current === conversationId && draftRef.current.modelOverride === expected) {
      patchDraft({ modelOverride: undefined })
    }
  }, [conversationId, patchDraft])
  const { scheduleExitFocus, updateTemplateSlot, exitTemplateToPlainText, clearTemplateSession } = useComposerTemplateControls({
    templateSession,
    textareaRef,
    readSession: readTemplateSession,
    onPatch: patchDraft,
    onClear: handleClearTemplate,
  })
  const recoverableDraft = useRecoverableDraft(conversationId)
  const draftPersistence = useConversationDraftPersistence()
  const sessionScopeKey = conversationDraftScopeKey(conversationId)

  const focusEndNextFrame = useCallback(() => {
    requestAnimationFrame(() => { if (mountedRef.current) focusComposerInput(textareaRef, 'end') })
  }, [textareaRef])

  useEffect(() => {
    const switched = prevConvIdRef.current !== conversationId
    if (switched) {
      prevConvIdRef.current = conversationId
      lastPrefillRef.current = null
      lastPrefillTickRef.current = null
      scheduleExitFocus(null)
      commandGenRef.current += 1
      commandPendingRef.current = false
      setRunningCommand(null)
      replaceFullDraft(EMPTY_DRAFT)
    }
    const pending = getRecoverableDraft(conversationId)
    if (pending !== null && !switched && sameDraftVersion(versionOf(draftRef.current), draftVersionOf(pending.text, pending.entryId ?? null, pending.attachments, pending.references ?? [], pending.modelOverride))) {
      clearRecoverableDraft(conversationId)
      setHydratedScopeKey(sessionScopeKey)
      return
    }
    const live = draftRef.current
    const isClean = (switched || !hasDraft(live))
      && !sendingRef.current && uploadingRef.current === 0 && !commandPendingRef.current
    if (switched || isClean) {
      // A kept-alive empty editor can wake after the other pane saved a draft for this conversation.
      persistedDraftRef.current = draftRef.current
      const saved = draftPersistence.readSavedDraft(sessionScopeKey)
      if (pending?.kind === 'withdrawn' && saved !== null) {
        setSavedSessionDraft(saved)
        setHydratedScopeKey(sessionScopeKey)
        return
      }
      const recovered = isClean && pending !== null ? consumeRecoverableDraft(conversationId) : null
      if (recovered !== null) replaceFullDraft({ ...recovered, editingEntryId: recovered.entryId ?? null, references: recovered.references ?? [] })
      else setSavedSessionDraft(saved)
    }
    setHydratedScopeKey(sessionScopeKey)
  }, [conversationId, draftPersistence, sessionScopeKey])

  useEffect(() => {
    if (hydratedScopeKey !== sessionScopeKey || prevConvIdRef.current !== conversationId) return
    if (sending || editingEntryId !== null || templateSession !== undefined) return
    if (draft !== draftRef.current || draft === persistedDraftRef.current) return
    persistedDraftRef.current = draft
    if (savedSessionDraft !== null && text === '' && references.length === 0) {
      draftPersistence.writeSavedDraft(sessionScopeKey, { ...savedSessionDraft, modelOverride: modelOverride ?? savedSessionDraft.modelOverride })
      return
    }
    draftPersistence.writeSavedDraft(sessionScopeKey, { text, references, modelOverride, groups: draft.groups })
  }, [conversationId, draftPersistence, hydratedScopeKey, sessionScopeKey, draft, text, references, modelOverride, editingEntryId, templateSession, savedSessionDraft, sending])

  const warnBlocked = useCallback(
    (key: TemplateApplyReasonKey) => pushNotice({ type: 'notification', level: 'warning', title: t(key), target: { kind: 'conversation', conversationId } }),
    [conversationId, pushNotice, t],
  )

  const applyTemplateDecision = useStableCallback((decision: TemplateApplyDecision, preset?: PromptTemplateModelPreset) => {
    if (decision.kind === 'blocked') { warnBlocked(decision.reasonKey); return }
    setSavedSessionDraft(null)
    const normalized = normalizeNextTurnOverride(preset)
    const previous = draftRef.current.modelOverride
    const nextOverride = normalized !== undefined
      ? { ...normalized, modelScope: preset?.modelScope ?? 'nextTurn' as const, fromTemplate: true }
      : previous?.fromTemplate ? undefined : previous
    patchDraft({
      ...(decision.kind === 'template'
        ? { text: decision.init.text, templateSession: decision.init.session }
        : { text: decision.text, templateSession: undefined }),
      modelOverride: nextOverride,
    })
    if (decision.kind === 'template') return
    if (decision.shouldAutoSend && !working && conversation.pendingAskCount === 0 &&
      draftRef.current.editingEntryId === null && !envBlockedRef.current) {
      void send()
      return
    }
    focusComposerInputWithCaret(textareaRef, decision.nextCaret)
  })

  const applyPromptKind = useCallback(
    (kind: 'starter' | 'slash', prompt: string, preset?: PromptTemplateModelPreset, options?: ApplyStarterOptions) => {
      if (isBusy()) { warnBlocked('composer.draft.handleBeforeStarter'); return }
      const resolver = kind === 'starter' ? resolveStarterApplication : resolveSlashTemplateApplication
      applyTemplateDecision(resolver(draftRef.current.text, draftRef.current.templateSession !== undefined, textareaRef.current, prompt, options), preset)
    },
    [applyTemplateDecision, textareaRef, warnBlocked],
  )
  const applyStarter = useCallback((prompt: string, preset?: PromptTemplateModelPreset, options?: ApplyStarterOptions) => applyPromptKind('starter', prompt, preset, options), [applyPromptKind])
  const applySlashTemplate = useCallback((prompt: string, preset?: PromptTemplateModelPreset, options?: { autoSend?: boolean }) => applyPromptKind('slash', prompt, preset, options), [applyPromptKind])

  const restoreWithdrawnInput = useStableCallback((target: EditRequestTarget, targetId: number): boolean => {
    const withdrawn = {
      text: target.text,
      editingEntryId: target.entryId ?? null,
      attachments: attachmentsOfEditTarget(target),
      references: referencesOfEditTarget(target),
    }
    if (isActiveMountedConv(targetId) && savedSessionDraft === null && !hasDraft(draftRef.current) && !isBusy()) {
      replaceFullDraft(withdrawn)
      focusEndNextFrame()
      return true
    }
    setRecoverableDraft({ ...withdrawn, conversationId: targetId, entryId: target.entryId, kind: 'withdrawn' })
    return false
  })

  const autoRestoreWithdrawal = useStableCallback(() => {
    if (input.staged === false || hydratedScopeKey !== sessionScopeKey || recoverableDraft?.kind !== 'withdrawn' || recoverableDraft !== getRecoverableDraft(conversationId) ||
      savedSessionDraft !== null || hasDraft(draftRef.current) || isBusy()) return
    const recovered = consumeRecoverableDraft(conversationId)
    if (recovered === null) return
    replaceFullDraft({ ...recovered, editingEntryId: recovered.entryId ?? null, references: recovered.references ?? [] })
    focusEndNextFrame()
  })
  useEffect(() => { autoRestoreWithdrawal() }, [autoRestoreWithdrawal, hydratedScopeKey, input.staged, recoverableDraft])

  const historyEditRequest = useRef(0)
  const applyHistoryEdit = useCallback((target: EditRequestTarget) => {
    const request = ++historyEditRequest.current
    const apply = (full: EditRequestTarget) => {
      replaceFullDraft({ text: full.text, editingEntryId: full.entryId ?? null, attachments: attachmentsOfEditTarget(full), references: referencesOfEditTarget(full) })
      focusEndNextFrame()
    }
    if (!target.truncated) { apply(target); return }
    const draft = draftRef.current
    void loadFullEditTarget(conversationId, target).then((full) => {
      if (historyEditRequest.current === request && isActiveMountedConv(conversationId) && draftRef.current === draft && !sendingRef.current) apply(full)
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
      const live = draftRef.current
      if (live.text.trim() !== '' || draftRef.current.templateSession !== undefined || live.attachments.length > 0 || live.references.length > 0 || live.editingEntryId !== null || sendingRef.current || uploadingRef.current > 0 || commandPendingRef.current) {
        warnBlocked('composer.draft.handleBeforeStarter'); return
      }
    }
    const target: EditRequestTarget = {
      text: prefill.text,
      ...(prefill.entryId !== undefined ? { entryId: prefill.entryId } : {}),
      ...(prefill.attachments !== undefined ? { attachments: prefill.attachments } : {}),
      ...(prefill.references !== undefined ? { references: prefill.references } : {}),
    }
    replaceFullDraft({ text: prefill.text, editingEntryId: target.entryId ?? null, attachments: attachmentsOfEditTarget(target), references: referencesOfEditTarget(target) })
    focusComposerInput(textareaRef, 'end')
  }, [prefill, applyHistoryEdit, applyStarter, replaceFullDraft, warnBlocked, textareaRef])

  const cancelEdit = useCallback(() => {
    draftPersistence.clearSavedDraft(sessionScopeKey)
    replaceFullDraft(EMPTY_DRAFT)
  }, [draftPersistence, replaceFullDraft, sessionScopeKey])

  const restoreSavedSessionDraft = useCallback(() => {
    const candidate = savedSessionDraft ?? draftPersistence.readSavedDraft(sessionScopeKey)
    if (!candidate) return
    replaceFullDraft({ ...candidate, modelOverride: draftRef.current.modelOverride ?? candidate.modelOverride, editingEntryId: null, attachments: draftRef.current.attachments })
    focusEndNextFrame()
  }, [draftPersistence, focusEndNextFrame, replaceFullDraft, savedSessionDraft, sessionScopeKey])

  const dismissSavedSessionDraft = useCallback(() => {
    setSavedSessionDraft(null); draftPersistence.clearSavedDraft(sessionScopeKey)
  }, [draftPersistence, sessionScopeKey])

  const setDraftState = useCallback((next: string) => {
    setSavedSessionDraft(null)
    patchDraft({ text: next, templateSession: undefined })
  }, [patchDraft])

  const insertTextState = useCallback((fragment: string) => {
    const { text: current, templateSession: activeTemplate } = draftRef.current
    const el = textareaRef.current
    if (!el) {
      setDraftState(current + fragment)
      if (activeTemplate !== undefined) scheduleExitFocus('end')
      return
    }
    const caret = el.selectionStart ?? current.length
    const { next, nextCaret } = insertAtCaret(current, caret, fragment, el.selectionEnd ?? caret)
    setDraftState(next)
    focusComposerInputWithCaret(textareaRef, nextCaret)
  }, [scheduleExitFocus, setDraftState, textareaRef])

  const addAttachment = useCallback((attachment: PendingAttachment) => {
    const current = draftRef.current.attachments
    if (!current.some((item) => item.artifactId === attachment.artifactId)) patchDraft({ attachments: [...current, attachment] })
  }, [patchDraft])

  const stageAttachment = useCallback((attachment: PendingAttachment) => {
    if (!sendingRef.current) addAttachment(attachment)
  }, [addAttachment])

  const removeAttachment = useCallback((artifactId: string) => {
    patchDraft({ attachments: draftRef.current.attachments.filter((item) => item.artifactId !== artifactId) })
  }, [patchDraft])

  const stageReferences = useCallback((incoming: ReadonlyArray<ContextReference>) => {
    if (sendingRef.current) return
    const merged = mergeContextReferences(draftRef.current.references, incoming)
    if (!merged.changed) return
    setSavedSessionDraft(null)
    patchDraft({ references: merged.references })
  }, [patchDraft])

  const stageReference = useCallback((ref: ContextReference) => stageReferences([ref]), [stageReferences])

  const removeReference = useCallback((target: Pick<ContextReference, 'provider' | 'id'>) => {
    const current = draftRef.current.references
    const next = removeContextReference(current, target)
    if (next.length !== current.length) patchDraft({ references: next })
  }, [patchDraft])

  const applyHistoryRecall = useCallback(
    (recalledText: string, recalledReferences?: ReadonlyArray<ContextReference>, mode: 'replace' | 'append' = 'replace') => {
      if (sendingRef.current) return
      setSavedSessionDraft(null)
      patchDraft(recallComposerHistory(draftRef.current, recalledText, recalledReferences, mode))
      focusEndNextFrame()
    },
    [focusEndNextFrame, patchDraft],
  )

  const readLiveDraft = useCallback(() => draftRef.current.text, [])
  const restoreRecoverableDraft = useCallback(() => {
    const consumed = consumeRecoverableDraft(conversationId)
    if (!consumed) return
    const current = draftRef.current
    if (consumed.kind !== 'failed') {
      const displaced = savedSessionDraft ?? (hasDraft(current) ? current : null)
      if (displaced !== null) setRecoverableDraft({
        ...current, ...displaced, modelOverride: current.modelOverride ?? displaced.modelOverride,
        conversationId, entryId: current.editingEntryId ?? undefined, kind: 'draft',
      })
    }
    replaceFullDraft({ ...consumed, editingEntryId: consumed.entryId ?? null, references: consumed.references ?? [] })
    if (consumed.templateSession === undefined) focusEndNextFrame()
  }, [conversationId, focusEndNextFrame, replaceFullDraft, savedSessionDraft])
  const dismissRecoverableDraft = useCallback(() => clearRecoverableDraft(conversationId), [conversationId])

  // ---- Notices & Uploads ----
  const notifyErrorFor = useCallback(
    (targetId: number, title: string, err: unknown) =>
      pushNotice({ type: 'notification', level: 'error', title, body: err instanceof Error ? err.message : String(err), target: { kind: 'conversation', conversationId: targetId } }),
    [pushNotice],
  )
  const notifyError = useCallback((title: string, err: unknown) => notifyErrorFor(conversationId, title, err), [notifyErrorFor, conversationId])

  const updateUploadTasks = useCallback((update: (tasks: UploadFileTask[]) => UploadFileTask[]) => {
    const next = update(uploadTasksRef.current)
    uploadTasksRef.current = next
    setUploadTasks(next)
  }, [])
  useEffect(() => { updateUploadTasks(() => []) }, [conversationId, updateUploadTasks])

  const uploadFiles = useCallback(async (files: ReadonlyArray<File>) => {
    if (files.length === 0) return
    const targetId = conversationId
    const created: UploadFileTask[] = files.map((file) => ({
      key: `up-${++uploadTaskSeq}`, file, name: file.name || t('composer.standby.unnamedFile'),
      size: file.size, mimeType: file.type || 'application/octet-stream', status: 'uploading',
    }))
    if (isActiveConv(targetId)) updateUploadTasks((tasks) => [...tasks, ...created])
    uploadingRef.current += files.length
    setUploading(uploadingRef.current)
    // Capture a file-only draft when the file is selected, before the upload can race a move.
    if (isActiveConv(targetId) && !draftRef.current.groups) patchDraft({})
    for (const task of created) {
      try {
        if (task.file.size > 15 * 1024 * 1024) throw new Error(t('composer.attach.tooLarge'))
        const meta = await conversationsApi.uploadArtifact(targetId, task.file)
        if (!isActiveConv(targetId)) continue
        const isImg = task.file.type.toLowerCase().startsWith('image/') || meta.mimeType.toLowerCase().startsWith('image/')
        const uploaded: PendingAttachment = { artifactId: meta.id, name: meta.name, size: meta.size, mimeType: meta.mimeType, ...(isImg ? { localFile: task.file } : {}) }
        addAttachment(uploaded)
        updateUploadTasks((tasks) => tasks.filter((item) => item.key !== task.key))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (isActiveConv(targetId)) {
          updateUploadTasks((tasks) => tasks.map((item) => item.key === task.key ? { ...item, status: 'failed', error: msg } : item))
        }
        if (isActiveMountedConv(targetId)) notifyErrorFor(targetId, t('composer.attach.uploadFailedTitle', { name: task.name }), err)
      } finally {
        uploadingRef.current--
        if (isActiveConv(targetId)) {
          setUploading(uploadingRef.current)
          if (uploadingRef.current === 0 && !hasDraft(draftRef.current)) patchDraft({})
          else publishHiddenDirty()
        }
      }
    }
  }, [addAttachment, conversationId, isActiveConv, isActiveMountedConv, notifyErrorFor, patchDraft, publishHiddenDirty, t, updateUploadTasks])

  const dismissUpload = useCallback((key: string) => {
    updateUploadTasks((tasks) => tasks.filter((item) => item.key !== key))
  }, [updateUploadTasks])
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
      const before = draftRef.current
      const caret = textareaRef.current?.selectionStart ?? before.text.length
      const resolved = mode === 'token' ? removeTokenBeforeCaret(before.text, caret) : { next: '', nextCaret: 0 }
      const expectedAfterClear = versionOf({ ...before, text: resolved.next })
      try {
        await dispatchPluginSlashCommand({
          cmd, generation: gen, isCurrentGeneration: (g) => g === commandGenRef.current,
          commandRegistry, conversationId: targetId, invokePluginAction, pushNotice, locale, t,
          awaitLocalResult: true, noticeTarget: { kind: 'conversation', conversationId: targetId },
          ...(invokeMeta !== undefined ? { invokeMeta } : {}),
          prefillTarget: {
            readDraft: () => draftRef.current.text,
            replaceDraft: (next) => {
              if (!isActiveMountedConv(targetId)) return
              patchDraft({ text: next, templateSession: undefined, editingEntryId: before.editingEntryId })
              focusComposerInputWithCaret(textareaRef, next.length)
            },
            focusEnd: () => { if (isActiveMountedConv(targetId)) focusComposerInput(textareaRef, 'end') },
          },
          applyDraftUpdate: () => {
            if (mode === 'none' || !isActiveMountedConv(targetId)) return
            patchDraft({ text: resolved.next, templateSession: undefined })
            if (mode === 'token') focusComposerInputWithCaret(textareaRef, resolved.nextCaret)
          },
          restoreDraftIfUntouched: () => {
            if (mode !== 'none' && isActiveMountedConv(targetId) && gen === commandGenRef.current && draftRef.current.templateSession === undefined && sameDraftVersion(versionOf(draftRef.current), expectedAfterClear)) {
              patchDraft({ text: before.text, templateSession: before.templateSession, groups: before.groups })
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
    [commandRegistry, conversationId, invokePluginAction, isActiveConv, isActiveMountedConv, locale, patchDraft, publishHiddenDirty, pushNotice, t, textareaRef],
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
    const before = draftRef.current
    const expectedAfterClear = versionOf({ ...before, text: '' })
    commandPendingRef.current = true
    if (isActiveMountedConv(targetId)) {
      patchDraft({ text: '', templateSession: undefined })
    }
    try {
      await operation()
      if (isActiveMountedConv(targetId)) pushNotice({ type: 'notification', level: successKey === 'conv.context.resetDone' ? 'success' : 'info', title: t(successKey) })
      return true
    } catch (err) {
      if (isActiveMountedConv(targetId) && gen === commandGenRef.current && draftRef.current.templateSession === undefined && sameDraftVersion(versionOf(draftRef.current), expectedAfterClear)) {
        patchDraft({ text: before.text, templateSession: before.templateSession, groups: before.groups })
      }
      notifyErrorFor(targetId, t(failureKey), err)
      if (strict) throw err
      return true
    } finally {
      if (gen === commandGenRef.current) commandPendingRef.current = false
      if (isActiveConv(targetId)) publishHiddenDirty()
    }
  }

  const runSlashCommand = (raw: string, strict: boolean): boolean | Promise<boolean> => {
    const cmd = raw.trim()
    if (cmd === '/new') {
      if (commandPendingRef.current) { if (strict) throw new Error(t('composer.send.busyOrEmpty')); return true }
      patchDraft({ text: '', templateSession: undefined })
      if (onNewThread) onNewThread()
      else pushNotice({ type: 'notification', level: 'warning', title: t('composer.send.newTopicFromTopBar'), target: { kind: 'conversation', conversationId } })
      return true
    }
    if (cmd === '/clear') return runSessionCommand(strict, () => conversationsApi.reset(conversationId), 'conv.context.resetDone', 'composer.compaction.resetFailed')
    const compactCmd = parseCompactSlashCommand(cmd)
    if (compactCmd !== null) {
      if (conversation.contextUsage?.compacting === true) {
        patchDraft({ text: '' })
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
      const baseTarget: EditRequestTarget = { ...queued, ...res.input }
      const wAtts = attachmentsOfEditTarget(baseTarget)
      const wRefs = referencesOfEditTarget(baseTarget)
      const summary = formatRecoverableDraftSummary(baseTarget.text, wAtts, 'withdrawn', t, wRefs)
      const isExecuted = (res.status === 'already_placed' || res.status === 'settled') && res.entryId !== undefined
      if (res.status === 'withdrawn' || isExecuted) {
        if (restoreWithdrawnInput({ ...baseTarget, ...(isExecuted ? { entryId: res.entryId } : {}) }, targetId)) return
        pushNotice({
          type: 'notification', level: isExecuted ? 'warning' : 'success',
          title: t(isExecuted ? 'composer.send.enteredExecutionTitle' : 'composer.send.withdrawnTitle'),
          body: summary || baseTarget.text,
          target: { kind: 'conversation', conversationId: targetId },
        })
      } else {
        pushNotice({ type: 'notification', level: 'warning', title: t('conv.withdraw.cannotTitle'), body: t('conv.withdraw.enteredExecutionBody', { status: res.status }), target: { kind: 'conversation', conversationId: targetId } })
      }
    } catch (err) {
      notifyErrorFor(targetId, t('conv.withdraw.failedTitle'), err)
    } finally {
      withdrawingRef.current = false
    }
  }, [conversationId, notifyErrorFor, pushNotice, restoreWithdrawnInput, t])

  const hasQueuedInputs = (): boolean => (externalStore?.getConversationLive(conversationId)?.queuedInputs?.length ?? 0) > 0

  const send = useStableCallback(async (busyMode?: WhenBusy, strict: boolean = false) => {
    const before = draftRef.current
    const { text: submittedText, editingEntryId: targetEntryId, attachments: frozenAtts, references: frozenRefs, modelOverride: stagedModel } = before
    const payload = submittedText.trim()
    if ((payload === '' && frozenAtts.length === 0 && frozenRefs.length === 0) || isBusy()) {
      if (strict) throw new Error(t('composer.send.busyOrEmpty'))
      return
    }
    const targetId = conversationId
    if (envBlockedRef.current) {
      pushNotice({ type: 'notification', level: 'warning', title: t('composer.env.saveOrCancelFirst'), body: envBlocker.reason ?? undefined, target: { kind: 'conversation', conversationId: targetId } })
      if (strict) throw new Error(t('composer.env.saveOrCancelFirst'))
      return
    }
    const pendingAsk = conversation.pendingAskCount > 0
    if (targetEntryId !== null && (working || pendingAsk)) {
      if (strict) throw new Error(t('conv.composer.editingWorking'))
      return
    }
    if (targetEntryId === null && payload !== '') {
      const matched = matchPluginSlash(payload, slashPluginCommands)
      if (matched) {
        await executePluginCommand(matched.cmd, 'clear', strict, { ...(matched.args ? { args: matched.args } : {}), source: 'slash' })
        return
      }
      const handled = runSlashCommand(payload, strict)
      if (handled !== false) { await handled; return }
    }

    const modelBlocked = modelSendBlockerKey(stagedModel, hasQueuedInputs(), working, pendingAsk)
    if (modelBlocked !== undefined) {
      const message = t(modelBlocked)
      if (strict) throw new Error(message)
      pushNotice({ type: 'notification', level: 'warning', title: message, target: { kind: 'conversation', conversationId: targetId } })
      return
    }

    const current = readComposerGroups(externalStore, targetId)
    if (before.groups && !sameComposerGroups(before.groups, current.groups)) {
      const label = (groups: DraftScope[]) => composerGroupLabels(externalStore, groups) || t('composer.send.ungrouped')
      const question = t('composer.send.groupChanged', { from: label(before.groups), to: label(current.groups) })
      const confirmed = await input.confirmGroupChange(question)
      if (!confirmed || !isActiveMountedConv(targetId) || draftRef.current !== before || isBusy() ||
          !sameComposerGroups(current.groups, readComposerGroups(externalStore, targetId).groups)) {
        if (strict) throw new Error(t('composer.send.groupCancelled'))
        return
      }
    }

    const sentAttIds = new Set(frozenAtts.map((attachment) => attachment.artifactId))
    sendingRef.current = true; setSending(true); onSendingChange?.(true)
    dismissSavedSessionDraft()
    const expectedAfterClear = versionOf(patchDraft({ text: '', templateSession: undefined, references: [], editingEntryId: null, modelOverride: undefined }))

    try {
      const thinkingLevel = MODEL_THINKING_LEVELS.find(level => level === stagedModel?.thinkingLevel)
      const message = {
        text: payload, ...current.input,
        ...(stagedModel?.model !== undefined ? { model: stagedModel.model } : {}),
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
        ...(stagedModel?.modelScope !== undefined ? { modelScope: stagedModel.modelScope } : {}),
        ...(frozenAtts.length > 0 ? { attachments: frozenAtts.map((a) => a.artifactId) } : {}),
        ...(frozenRefs.length > 0 ? { references: frozenRefs } : {}),
      }
      if (targetEntryId !== null) {
        await conversationsApi.rewrite(targetId, { ...message, entryId: targetEntryId, expectedStateSeq: conversation.stateChangeSeq })
      } else {
        await conversationsApi.submitInput(targetId, { ...message, ...(working ? { whenBusy: busyMode ?? 'steer' } : {}) })
      }
      draftPersistence.recordInputHistory(sessionScopeKey, payload, frozenRefs)
      revealSubmittedInput(targetId)
      if (isActiveConv(targetId)) {
        patchDraft({ attachments: draftRef.current.attachments.filter((attachment) => !sentAttIds.has(attachment.artifactId)) })
      }
    } catch (err) {
      const canRestore = isActiveConv(targetId) && draftRef.current.templateSession === undefined && sameDraftVersion(versionOf(draftRef.current), expectedAfterClear)
      if (canRestore) patchDraft(before)
      if (!canRestore || !isActiveMountedConv(targetId)) {
        setRecoverableDraft({ ...before, conversationId: targetId, entryId: targetEntryId ?? undefined, kind: 'failed' })
      }
      const detail = err instanceof Error ? err.message : String(err)
      const summary = formatRecoverableDraftSummary(submittedText, frozenAtts, 'failed', t, frozenRefs)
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
  })

  const sendExplicit = useStableCallback(async (raw: string, whenBusy?: WhenBusy) => {
    const payload = raw.trim()
    if (payload === '' || sendingRef.current || uploadingRef.current > 0) throw new Error(t('composer.send.busyOrEmpty'))
    const targetId = conversationId
    if (envBlockedRef.current) {
      pushNotice({ type: 'notification', level: 'warning', title: t('composer.env.saveOrCancelFirst'), body: envBlocker.reason ?? undefined, target: { kind: 'conversation', conversationId: targetId } })
      throw new Error(t('composer.env.saveOrCancelFirst'))
    }
    sendingRef.current = true; setSending(true); onSendingChange?.(true)
    try {
      await conversationsApi.submitInput(targetId, { text: payload, ...readComposerGroups(externalStore, targetId).input, ...(working ? { whenBusy: whenBusy ?? 'steer' } : {}) })
      revealSubmittedInput(targetId)
    } catch (err) {
      if (isActiveMountedConv(targetId)) notifyErrorFor(targetId, t('composer.send.sendFailed'), err)
      throw err
    } finally {
      sendingRef.current = false
      if (isActiveConv(targetId)) { setSending(false); publishHiddenDirty() }
      onSendingChange?.(false)
    }
  })

  const dirtySnapshot = useMemo(() => describeDirtyDraft(draft, sending || uploading > 0 || runningCommand !== null),
    [draft, sending, uploading, runningCommand],
  )
  if (dirtySink != null) dirtySink.current = dirtySnapshot
  useEffect(() => { if (dirtyKey !== undefined) setComposerDirty(dirtyKey, dirtySnapshot, conversationId) }, [dirtyKey, dirtySnapshot, conversationId])
  useEffect(() => { if (dirtyKey !== undefined) return () => clearComposerDirty(dirtyKey) }, [dirtyKey])

  return {
    text, templateSession, attachments, uploadTasks, references, editingEntryId, sending, uploading,
    runningCommand, envBlocker, recoverableDraft, savedSessionDraft, restoreSavedSessionDraft,
    dismissSavedSessionDraft, restoreRecoverableDraft, dismissRecoverableDraft,
    sendInFlight: sending || uploading > 0 || runningCommand !== null,
    modelOverride, setModelOverride, clearModelOverride, setDraftState, insertTextState, applyStarter, applySlashTemplate, updateTemplateSlot,
    exitTemplateToPlainText, clearTemplateSession, readLiveDraft, cancelEdit, uploadFiles,
    retryUpload, dismissUpload, stageAttachment, removeAttachment, stageReference, stageReferences, removeReference,
    applyHistoryEdit, applyHistoryRecall, withdrawQueuedInput, send, sendExplicit,
    runPluginCommand, runPluginCommandDirect, handleEnvBlocker, notifyError,
  }
}

export type ComposerSendApi = ReturnType<typeof useComposerSend>
