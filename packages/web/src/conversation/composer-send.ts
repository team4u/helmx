/**
 * Unified composer send-pipeline hook: draft/prefill/session/recoverable draft
 * restoration, env-blocker gating, uploads, slash/plugin commands, optimistic
 * send with rollback, queued withdrawal, and dirty reporting.
 */
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo } from 'react'
import {
  CORE_CONVERSATION_GROUPS, DEFAULT_HELMX_LOCALE,
  type ComposerController,
  type ContextReference,
  type ConversationAttachmentRef,
  type ConversationSummary,
  type DraftScope,
  type PromptModelScope,
  type QueuedConversationInput,
  type WhenBusy,
} from '@helmx/protocol/browser'
import { useKeepAliveCleanup } from '@helmx/ui'
import { ConversationPreviewContext, type ComposerCommandInvokeMeta, type ComposerCommandRegistry } from '@helmx/plugin-client'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { assertAssistantTarget, canUseAssistant } from '../assistant/personal.js'
import { HELMX_MAX_ATTACHMENT_BYTES } from './composer-drag-drop.js'
import { conversationsApi, getAuthTokenEpoch } from '../lib/api.js'
import { insertAtCaret, type QualifiedCommand } from '../lib/commands-model.js'
import { useHelmxExternalStore, useOptionalLocale, useStoreActions } from '../lib/store-context.js'
import { isQuiet } from '../lib/quiet-turn.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import {
  composerInput, patchComposerContent, textRevision, uploadedAttachment, type ComposerContent,
  ENV_BLOCKER_CLEAR,
  attachmentsOfEditTarget,
  draftVersionOf,
  isHistoricalEdit,
  modelSendBlockerKey,
  normalizeNextTurnOverride,
  resolveComposerCommand,
  referencesOfEditTarget,
  sameDraftVersion,
  type ComposerCommand,
  type NextTurnModelOverride,
  type PendingAttachment,
  type SessionEnvBlocker,
  type TemplateApplyReasonKey,
} from './composer-model.js'
import {
  composerGroupLabels, readComposerGroups, sameComposerGroups,
} from './composer-groups.js'
import { contextReferenceKey, mergeContextReferences, quoteMergeIssue } from './context-references.js'
import { useComposerPrompts, useComposerTemplateControls } from './composer-shell-props.js'
import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import { errorText } from '../lib/error-text.js'
import { clearComposerDirty, setComposerDirty, type ComposerDirtySnapshot } from './composer-dirty.js'
import {
  clearRecoverableDraft, consumeRecoverableDraft, formatRecoverableDraftSummary, getRecoverableDraft,
  setRecoverableDraft, useRecoverableDraft, type RecoverableComposerDraft,
} from './composer-recovery.js'
import {
  conversationDraftScopeKey, useComposerDraftPersistence, type PersistedSessionDraft,
  type ComposerDraftScope,
} from './composer-persistence.js'
import { focusComposerInput, focusComposerInputWithCaret, takePendingCaret } from './composer-focus.js'
import { useComposerEdits } from './use-composer-edits.js'
import { loadFullEditTarget } from './history-edit.js'
import type { ConversationDirtySink } from './conversation-window-model.js'
import { isConversationTailTrimmed } from './entry-window-model.js'
import { commandEdit, dispatchPluginSlashCommand, useCommandMenu } from './plugin-command-exec.js'
import { presetOfTemplate } from './prompt-templates-model.js'
import { withdrawForEdit } from './timeline-actions.js'
import type { EditRequestTarget } from './timeline-input.js'

export interface UploadFileTask {
  readonly independent?: true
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
  onTimelineEditApplied?: () => void
  onSendingChange?: (sending: boolean) => void
  independent?: boolean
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

interface ComposerDraft extends ComposerContent, ComposerDraftScope {
  attachments: PendingAttachment[]
  editingEntryId: number | null
  modelOverride?: NextTurnModelOverride
}

const EMPTY_DRAFT: ComposerDraft = { text: '', attachments: [], references: [], editingEntryId: null }

function mergeDraftAttachments(saved: PendingAttachment[] = [], current: PendingAttachment[]): PendingAttachment[] {
  return [...new Map([...saved, ...current].map(attachment => [attachment.artifactId, attachment])).values()]
}

function editDraft(target: EditRequestTarget): ComposerDraft {
  return {
    text: target.text,
    editingEntryId: target.entryId ?? null,
    attachments: attachmentsOfEditTarget(target),
    references: referencesOfEditTarget(target),
  }
}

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

interface EditorState {
  draft: ComposerDraft
  savedSessionDraft: PersistedSessionDraft | null
  sending: false | 'draft' | 'explicit' | 'confirming'
  uploadTasks: (UploadFileTask & { hidden?: boolean })[]
  command: QualifiedCommand | 'management' | null
  envBlocker: SessionEnvBlocker
}

const uploadsInFlight = (state: EditorState) => state.uploadTasks.filter(task => task.status === 'uploading').length
const busy = (state: EditorState) => !!state.sending || state.command !== null || uploadsInFlight(state) > 0

// Each conversation switch creates a new owner. An old promise still refers to its original
// editor, even when the user switches back to the same conversation before it settles.
function createEditor(
  id: number, host: ReturnType<typeof useHelmxExternalStore>, sink: ComposerSendInput['dirtySink'],
  epoch: number, independent: () => boolean, commands: () => readonly QualifiedCommand[],
) {
  const store = createStore<EditorState>(() => ({
    draft: EMPTY_DRAFT, savedSessionDraft: null, sending: false, uploadTasks: [], command: null, envBlocker: ENV_BLOCKER_CLEAR,
  }))
  const read = store.getState
  // A tab may close while sending. Only deletion invalidates the recovery path for its conversation.
  const listed = host?.getConversationSummary(id) !== undefined
  const edit = {
    pendingCaret: undefined as { revision: symbol; offset: number } | undefined,
    store, read, mounted: false, withdrawing: false, generation: 0, historyRequest: 0,
    prefill: null as ComposerPrefill | null, persisted: EMPTY_DRAFT,
    isBusy: () => busy(read()),
    stale: () => getAuthTokenEpoch() !== epoch || (listed && host.getConversationSummary(id) === undefined),
    update(change: Partial<EditorState>) {
      store.setState(change)
      if (sink && (edit.mounted || sink.isHidden)) {
        sink.current = describeDirtyDraft(read().draft, edit.isBusy())
        sink.publish?.(sink.current)
      }
    },
    preserveSavedDraft() {
      const saved = read().savedSessionDraft
      if (saved) setRecoverableDraft({ ...saved, attachments: saved.attachments ?? [], conversationId: id, kind: 'draft' })
    },
    // Submit, uploads and editor events must see changes before React commits the next render.
    patch(change: Partial<ComposerDraft>, mode: 'merge' | 'edit' | 'replace' = 'merge') {
      const current = read()
      const draft = mode === 'replace' ? { ...EMPTY_DRAFT, ...change } : patchComposerContent(current.draft, change)
      // Bind the draft to its original handler even across plugin unloads and page reloads.
      const token = /^\s*(\/\S+)/.exec(draft.text)?.[1]
      if (draft.commandOwner && token !== `/${draft.commandOwner.slash}`) draft.commandOwner = undefined
      if (!draft.commandOwner && draft.editingEntryId === null && token) {
        const command = commands().find(({ spec }) => spec.composerDraft && token === `/${spec.slash}`)
        if (command) draft.commandOwner = { slash: token.slice(1), pluginId: command.pluginId, id: command.spec.id }
      }
      // A personal conversation may join a project while this draft is still open.
      if (!hasDraft(draft) && !uploadsInFlight(current)) {
        draft.groups = undefined
        draft.independent = undefined
      } else {
        draft.groups ??= readComposerGroups(host, id).groups
        if (independent()) draft.independent = true
      }
      // A pending prefill hides the saved-draft banner. Typing should not silently dismiss it.
      if (mode === 'edit' && current.savedSessionDraft && getRecoverableDraft(id)?.kind === 'prefill') edit.preserveSavedDraft()
      edit.update({ draft, ...(mode !== 'merge' && { savedSessionDraft: null }) })
      return draft
    },
    replace: (draft: ComposerDraft) => edit.patch(draft, 'replace'),
    restore(recovered: RecoverableComposerDraft) {
      edit.replace({ ...recovered, editingEntryId: recovered.entryId ?? null, references: recovered.references ?? [] })
    },
  }
  return edit
}

let uploadTaskSeq = 0

export function useComposerSend(input: ComposerSendInput, tOverride?: WebMessageTranslator) {
  const {
    conversation, prefill, onTimelineEditApplied, onSendingChange, onNewThread, textareaRef, slashPluginCommands,
    envConfigurable, working, dirtyKey, dirtySink, commandRegistry,
  } = input
  const conversationId = conversation.id
  const { invokePluginAction, pushNotice, loadConversationDetail } = useStoreActions()
  const externalStore = useHelmxExternalStore()
  const { t: localeT } = useWebLocale()
  const t = tOverride ?? localeT
  const locale = useOptionalLocale() ?? DEFAULT_HELMX_LOCALE

  const account = getAuthTokenEpoch()
  const independent = useStableCallback(() => input.independent === true)
  const commands = useStableCallback(() => slashPluginCommands)
  const editor = useMemo(() => createEditor(conversationId, externalStore, dirtySink, account, independent, commands),
    [conversationId, externalStore, dirtySink, account, independent, commands])
  const validAssistant = () => externalStore && canUseAssistant(externalStore.zustand.getState(), conversationId, conversation)
  const { read, update, patch: patchDraft, replace: replaceFullDraft, isBusy } = editor
  const state = useStore(editor.store)
  const { draft, command, envBlocker, uploadTasks, savedSessionDraft } = state
  const sending = !!state.sending
  const runningCommand = command === 'management' ? null : command
  const { text, templateSession, attachments, references, editingEntryId, modelOverride } = draft
  const uploading = uploadsInFlight(state)
  useLayoutEffect(() => {
    editor.mounted = true
    return () => { editor.mounted = false }
  }, [editor])

  // A submitted input lands at the live end; a window trimmed by deep paging must reload the latest page to show it.
  const revealSubmittedInput = useStableCallback((targetId: number): void => {
    if (isConversationTailTrimmed(externalStore?.getConversationDetail(targetId))) void loadConversationDetail(targetId, true, { silent: true, latest: true })
  })
  const handleEnvBlocker = useStableCallback((envBlocker: SessionEnvBlocker) => update({ envBlocker }))
  useEffect(() => {
    if (!envConfigurable && read().envBlocker.blocked) handleEnvBlocker(ENV_BLOCKER_CLEAR)
  }, [envConfigurable, editor])

  // ---- Draft & Persistence ----
  const setModelOverride = useCallback((value: NextTurnModelOverride | null) => {
    patchDraft({ modelOverride: normalizeNextTurnOverride(value) })
  }, [patchDraft])
  const clearModelOverride = useCallback((expected: NextTurnModelOverride | undefined) => {
    if (expected !== undefined && !editor.stale() && read().draft.modelOverride === expected) {
      patchDraft({ modelOverride: undefined })
    }
  }, [editor, patchDraft])
  const { scheduleExitFocus, updateTemplateSlot, exitTemplateToPlainText, clearTemplateSession } = useComposerTemplateControls({
    templateSession,
    textareaRef,
    readSession: () => read().draft.templateSession,
    onPatch: patchDraft,
    onClear: () => patchDraft({ text: '', templateSession: undefined, ...(read().draft.modelOverride?.fromTemplate && { modelOverride: undefined }) }),
  })
  const inPreview = !!useContext(ConversationPreviewContext).dismiss
  // History edits and template fields never go to session storage. Keep them on true preview teardown only.
  useKeepAliveCleanup(() => {
    if (!inPreview || editor.stale() || uploadsInFlight(read())) return
    const current = read().draft
    if (current.editingEntryId === null && !current.templateSession) return
    setRecoverableDraft({ ...current, conversationId, entryId: current.editingEntryId ?? undefined, kind: 'draft' })
  })
  const recoverableDraft = useRecoverableDraft(conversationId)
  const draftPersistence = useComposerDraftPersistence()
  const sessionScopeKey = conversationDraftScopeKey(conversationId)

  const focusEndNextFrame = useCallback(() => {
    const revision = textRevision(read().draft)
    requestAnimationFrame(() => { if (editor.mounted && textRevision(read().draft) === revision) focusComposerInput(textareaRef, 'end') })
  }, [editor, textareaRef])

  useEffect(() => {
    const live = read().draft
    const pending = getRecoverableDraft(conversationId)
    if (pending && pending.independent === live.independent && sameDraftVersion(versionOf(live),
      draftVersionOf(pending.text, pending.entryId ?? null, pending.attachments, pending.references ?? [], pending.modelOverride))) {
      clearRecoverableDraft(conversationId)
      return
    }
    if (hasDraft(live) || isBusy()) return
    // A kept-alive empty editor can wake after the other pane saved a draft for this conversation.
    editor.persisted = live
    const savedSessionDraft = draftPersistence.readSavedDraft(sessionScopeKey)
    const recovered = savedSessionDraft && pending?.kind !== 'failed' ? null : consumeRecoverableDraft(conversationId)
    if (recovered) editor.restore(recovered)
    else if (read().savedSessionDraft !== savedSessionDraft) update({ savedSessionDraft })
  }, [editor, draftPersistence, sessionScopeKey])

  useEffect(() => {
    if (editor.stale() || sending || editingEntryId !== null || templateSession !== undefined) return
    if (draft !== read().draft || draft === editor.persisted) return
    editor.persisted = draft
    const saved = savedSessionDraft && !text && !references.length
      ? { ...savedSessionDraft, attachments: mergeDraftAttachments(savedSessionDraft.attachments, attachments), modelOverride: modelOverride ?? savedSessionDraft.modelOverride }
      : draft
    draftPersistence.writeSavedDraft(sessionScopeKey, saved)
  }, [draftPersistence, editor, sessionScopeKey, draft, savedSessionDraft, sending])

  const notifyError = useCallback((title: string, err: unknown) => pushNotice({
    type: 'notification', level: 'error', title, body: errorText(err), target: { kind: 'conversation', conversationId },
  }), [conversationId, pushNotice])
  const warnBlocked = useCallback(
    (key: TemplateApplyReasonKey | 'composer.send.busyOrEmpty') => pushNotice({ type: 'notification', level: 'warning', title: t(key), target: { kind: 'conversation', conversationId } }),
    [conversationId, pushNotice, t],
  )

  const { applyStarter, applySlashTemplate } = useComposerPrompts({
    textareaRef, warn: warnBlocked,
    read() {
      if (!isBusy()) return read().draft
      warnBlocked('composer.draft.handleBeforeStarter')
    },
    apply(change, preset) {
      const previous = read().draft.modelOverride
      const normalized = preset && presetOfTemplate(preset)
      const modelOverride = normalized
        ? { ...normalized, fromTemplate: true }
        : previous?.fromTemplate ? undefined : previous
      patchDraft({ ...change, modelOverride }, 'edit')
    },
    autoSend() {
      if (working || conversation.pendingAskCount || read().draft.editingEntryId !== null || read().envBlocker.blocked) return false
      void send()
      return true
    },
  })

  const restoreWithdrawnInput = (target: EditRequestTarget, targetId: number): RecoverableComposerDraft | null => {
    if (editor.stale()) return null
    const withdrawn = editDraft(target)
    if (input.independent) withdrawn.independent = true
    if (!editor.mounted || targetId !== conversationId || read().savedSessionDraft !== null || hasDraft(read().draft) || isBusy()) {
      return { ...withdrawn, conversationId: targetId, entryId: target.entryId, kind: 'withdrawn' }
    }
    replaceFullDraft(withdrawn)
    focusEndNextFrame()
    return null
  }

  useEffect(() => {
    if (input.staged === false || (recoverableDraft?.kind !== 'withdrawn' && recoverableDraft?.kind !== 'prefill') || recoverableDraft !== getRecoverableDraft(conversationId) ||
      isBusy()) return
    const current = read().draft
    const saved = read().savedSessionDraft
    if (saved || hasDraft(current)) {
      // Merge a selected passage once, without replacing a pending edit, template or unrelated draft.
      if (recoverableDraft.kind !== 'prefill' || !recoverableDraft.references?.some(ref => ref.quote) ||
        current.templateSession || current.editingEntryId !== null || (saved && hasDraft(current))) return
      const base = saved ?? current
      if (!sameComposerGroups(base.groups ?? [], recoverableDraft.groups ?? [])) return
      const merged = mergeContextReferences(base.references, recoverableDraft.references)
      const issue = quoteMergeIssue(merged, locale)
      if (issue) { pushNotice({ type: 'notification', level: 'error', title: issue }); return }
      consumeRecoverableDraft(conversationId)
      replaceFullDraft({ ...base, editingEntryId: null, attachments: base.attachments ?? [], references: merged.references,
        text: [base.text, recoverableDraft.text].filter(Boolean).join('\n\n') })
      focusEndNextFrame()
      return
    }
    const recovered = consumeRecoverableDraft(conversationId)
    if (recovered === null) return
    editor.restore(recovered)
    focusEndNextFrame()
  }, [editor, input.staged, recoverableDraft])

  const applyHistoryEdit = useCallback((target: EditRequestTarget, onApplied?: () => void) => {
    if (isBusy()) return
    const request = ++editor.historyRequest
    const apply = (full: EditRequestTarget) => {
      replaceFullDraft({ ...editDraft(full), ...(input.independent && { independent: true }) })
      focusEndNextFrame()
      onApplied?.()
    }
    if (!target.truncated) { apply(target); return }
    const draft = read().draft
    const current = () => !editor.stale() && editor.historyRequest === request && editor.mounted
    void loadFullEditTarget(conversationId, target).then((full) => {
      if (current() && read().draft === draft && !isBusy()) apply(full)
    }).catch((error: unknown) => {
      if (current()) notifyError(t('conv.human.cannotEditTitle'), error)
    })
  }, [conversationId, editor, focusEndNextFrame, input.independent, notifyError, replaceFullDraft, t])

  useEffect(() => {
    if (!prefill || prefill === editor.prefill || prefill.tick === editor.prefill?.tick) return
    editor.prefill = prefill
    if (isBusy()) { warnBlocked('composer.draft.handleBeforeStarter'); return }
    if (prefill.truncated) { applyHistoryEdit(prefill, onTimelineEditApplied); return }
    editor.historyRequest++
    if (prefill.activateTemplate && prefill.onlyIfEmpty) {
      applyStarter(prefill.text, presetOfTemplate(prefill), { onlyIfEmpty: true, ...(prefill.autoSend ? { autoSend: true } : {}) })
      return
    }
    if (prefill.onlyIfEmpty) {
      const live = read().draft
      if (live.text.trim() !== '' || live.templateSession !== undefined || live.attachments.length > 0 || live.references.length > 0 || live.editingEntryId !== null) {
        warnBlocked('composer.draft.handleBeforeStarter'); return
      }
    }
    replaceFullDraft(editDraft(prefill))
    focusComposerInput(textareaRef, 'end')
    if (isHistoricalEdit(prefill)) onTimelineEditApplied?.()
  }, [prefill, onTimelineEditApplied, applyHistoryEdit, applyStarter, replaceFullDraft, warnBlocked, textareaRef])

  const cancelEdit = useCallback(() => {
    if (isBusy()) return
    draftPersistence.clearSavedDraft(sessionScopeKey)
    replaceFullDraft(EMPTY_DRAFT)
  }, [draftPersistence, replaceFullDraft, sessionScopeKey])

  const restoreSavedSessionDraft = useCallback(() => {
    const { draft, savedSessionDraft: candidate } = read()
    if (!editor.mounted || editor.stale() || isBusy() || !candidate || candidate !== savedSessionDraft) return
    replaceFullDraft({ ...candidate, independent: candidate.independent ?? draft.independent,
      modelOverride: draft.modelOverride ?? candidate.modelOverride, editingEntryId: null, attachments: mergeDraftAttachments(candidate.attachments, draft.attachments) })
    focusEndNextFrame()
  }, [editor, focusEndNextFrame, savedSessionDraft])

  const dismissSavedSessionDraft = useCallback(() => {
    update({ savedSessionDraft: null }); draftPersistence.clearSavedDraft(sessionScopeKey)
  }, [draftPersistence, sessionScopeKey])

  const edits = useComposerEdits(
    () => read().draft, () => !!read().sending,
    (change, source) => patchDraft(change, source === 'remove' ? 'merge' : 'edit'), focusEndNextFrame,
  )
  const { setDraftState } = edits
  useLayoutEffect(() => {
    const pending = editor.pendingCaret
    if (!pending || draft !== read().draft) return
    editor.pendingCaret = undefined
    if (pending.revision === textRevision(draft)) textareaRef.current?.setSelectionRange(pending.offset, pending.offset)
  }, [draft, editor, textareaRef])
  const insertTextState = useStableCallback((fragment: string) => {
    const live = read().draft
    const { text: current, templateSession: activeTemplate } = live
    const el = textareaRef.current
    if (!el) {
      setDraftState(current + fragment)
      if (activeTemplate !== undefined) scheduleExitFocus('end')
      return
    }
    // A second insert can arrive before React has replaced the old DOM selection.
    const pending = editor.pendingCaret
    const scheduled = takePendingCaret(el)
    const offset = pending && pending.revision === textRevision(live) ? pending.offset : el.value !== current ? scheduled : undefined
    const { next, nextCaret } = insertAtCaret(current, offset ?? el.selectionStart, fragment, offset ?? el.selectionEnd)
    const updated = patchDraft({ text: next, templateSession: undefined }, 'edit')
    editor.pendingCaret = { revision: textRevision(updated), offset: nextCaret }
    focusComposerInput(textareaRef)
  })

  const addAttachment = useCallback((attachment: PendingAttachment) => {
    const current = read().draft.attachments
    if (!current.some((item) => item.artifactId === attachment.artifactId)) patchDraft({ attachments: [...current, attachment] })
  }, [patchDraft])

  const stageAttachment = useCallback((attachment: PendingAttachment) => {
    if (!read().sending) addAttachment(attachment)
  }, [addAttachment])

  const removeAttachment = useCallback((artifactId: string) => {
    patchDraft({ attachments: read().draft.attachments.filter((item) => item.artifactId !== artifactId) })
  }, [patchDraft])

  const restoreRecoverableDraft = useCallback(() => {
    if (!editor.mounted || editor.stale() || isBusy() || recoverableDraft !== getRecoverableDraft(conversationId)) return
    const consumed = consumeRecoverableDraft(conversationId)
    if (!consumed) return
    const current = read().draft
    if (consumed.kind !== 'failed') {
      editor.preserveSavedDraft()
      if (hasDraft(current)) setRecoverableDraft({
        ...current, conversationId, entryId: current.editingEntryId ?? undefined, kind: 'draft',
      })
    }
    editor.restore(consumed)
    if (consumed.templateSession === undefined) focusEndNextFrame()
  }, [conversationId, editor, focusEndNextFrame, recoverableDraft])
  const dismissRecoverableDraft = useCallback(() => clearRecoverableDraft(conversationId), [conversationId])

  // ---- Notices & Uploads ----
  const dismissUpload = useCallback((key: string) => {
    // Dismissing a progress chip does not cancel its upload or release the send lock.
    update({ uploadTasks: read().uploadTasks.flatMap(task => {
      if (task.key !== key) return [task]
      return task.status === 'failed' ? [] : [{ ...task, hidden: true }]
    }) })
  }, [editor])

  const uploadFiles = useCallback(async (files: readonly File[], retry?: UploadFileTask) => {
    if (!files.length || !editor.mounted || editor.stale()) return
    if (isBusy()) { warnBlocked('composer.send.busyOrEmpty'); return }
    if (retry) dismissUpload(retry.key)
    const privateUpload = input.independent || read().draft.independent || retry?.independent
    const created: UploadFileTask[] = files.map(file => ({
      ...(privateUpload && { independent: true }),
      key: `up-${++uploadTaskSeq}`, file, name: file.name || t('composer.standby.unnamedFile'),
      size: file.size, mimeType: file.type || 'application/octet-stream', status: 'uploading',
    }))
    update({ uploadTasks: [...read().uploadTasks, ...created] })
    // Capture a file-only draft when the file is selected, before the upload can race a move.
    if (!read().draft.groups) patchDraft({})
    let uploadedAny = false
    for (const task of created) {
      if (editor.stale()) return
      try {
        if (task.size > HELMX_MAX_ATTACHMENT_BYTES) throw new Error(t('composer.attach.tooLarge'))
        if (privateUpload) {
          if (!validAssistant()) throw new Error(t('shell.assistant.unavailable'))
          await assertAssistantTarget(externalStore, conversationId, t)
          if (editor.stale()) return
        }
        const uploaded = await conversationsApi.uploadArtifact(conversationId, task.file)
        if (editor.stale()) return
        if (privateUpload && !read().draft.independent) patchDraft({ independent: true })
        addAttachment(uploadedAttachment(uploaded, task.file))
        uploadedAny = true
        update({ uploadTasks: read().uploadTasks.filter(item => item.key !== task.key) })
      } catch (err) {
        if (editor.stale()) return
        update({ uploadTasks: read().uploadTasks.flatMap(item => {
          if (item.key !== task.key) return [item]
          return item.hidden ? [] : [{ ...item, status: 'failed' as const, error: errorText(err) }]
        }) })
        if (!uploadsInFlight(read()) && !hasDraft(read().draft)) patchDraft({})
        if (editor.mounted) notifyError(t('composer.attach.uploadFailedTitle', { name: task.name }), err)
      }
    }
    if (uploadedAny && !editor.mounted) {
      const draft = read().draft
      setRecoverableDraft({ ...draft, conversationId, entryId: draft.editingEntryId ?? undefined, kind: 'draft' })
    }
  }, [input.independent, conversation, externalStore, editor, addAttachment, dismissUpload, notifyError, t, warnBlocked])

  const retryUpload = useCallback(async (key: string) => {
    const target = read().uploadTasks.find(task => task.key === key && task.status === 'failed')
    if (!target) return
    await uploadFiles([target.file], target)
  }, [editor, uploadFiles])

  // ---- Slash & Plugin Commands ----
  const submitCommandDraft = async (cmd: QualifiedCommand, args: string, source: 'menu' | 'slash', strict: boolean) => {
    const before = read().draft
    const revision = textRevision(before)
    const sentRefs = new Set(before.references.map(contextReferenceKey))
    const current = readComposerGroups(externalStore, conversationId).groups
    const original = before.groups ?? current
    const { model, thinkingLevel, modelScope, attachments, references } = composerInput(before, before.attachments, before.modelOverride)
    const title = t('composer.command.failed', { command: `/${cmd.spec.slash}` })
    update({ command: cmd })
    try {
      if (read().uploadTasks.length) throw new Error(t('composer.command.checkUploads'))
      if (read().envBlocker.blocked) throw new Error(t('composer.env.saveOrCancelFirst'))
      if (original.length > 1 || !sameComposerGroups(original, current)) throw new Error(t('composer.command.checkGroup'))
      if ((input.independent || before.independent) && !validAssistant()) throw new Error(t('shell.assistant.unavailable'))
      const invoked = commandRegistry?.invoke(cmd.pluginId, cmd.spec.id, {
        args, source, draft: {
          expectedScope: original[0] ?? null, profileId: conversation.profileId,
          ...(attachments && { attachments }), ...(references && { references }),
          ...(model && (modelScope === 'session' ? { model } : { nextTurnModel: model })),
          ...(thinkingLevel && (modelScope === 'session' ? { thinkingLevel } : { nextTurnThinkingLevel: thinkingLevel })),
        },
      })
      if (!invoked?.handled) throw new Error(t('composer.command.clientUnavailableHint'))
      await invoked.result
      if (editor.stale()) return
      const live = read().draft
      const settled = patchDraft({
        ...(textRevision(live) === revision && { text: '', templateSession: undefined }),
        ...(live.modelOverride === before.modelOverride && { modelOverride: undefined }),
        attachments: live.attachments.filter(file => !before.attachments.includes(file)),
        references: live.references.filter(ref => !sentRefs.has(contextReferenceKey(ref))),
      })
      if (!editor.mounted && !hasDraft(settled) && !read().savedSessionDraft) {
        const saved = draftPersistence.readSavedDraft(sessionScopeKey)
        if (saved && sameDraftVersion(versionOf(before), draftVersionOf(saved.text, null, saved.attachments ?? [], saved.references, saved.modelOverride))) {
          draftPersistence.clearSavedDraft(sessionScopeKey)
        }
      }
    } catch (error) {
      if (!editor.stale() && (!editor.mounted || !sameDraftVersion(versionOf(before), versionOf(read().draft)))) {
        setRecoverableDraft({ ...before, conversationId, kind: 'draft' })
      }
      notifyError(title, error)
      if (strict) throw error
    } finally { update({ command: null }) }
  }

  const executeCommand = async (
    command: ComposerCommand,
    mode: 'token' | 'clear' | 'none', strict: boolean, invokeMeta?: ComposerCommandInvokeMeta,
  ) => {
    if (isBusy()) { if (strict) throw new Error(t('composer.send.busyOrEmpty')); return }
    const target = { kind: 'conversation', conversationId } as const
    if (command.kind === 'new') {
      patchDraft({ text: '', templateSession: undefined })
      if (onNewThread) onNewThread()
      else pushNotice({ type: 'notification', level: 'warning', title: t('composer.send.newTopicFromTopBar'), target })
      return
    }
    if (command.kind === 'compact' && conversation.contextUsage?.compacting) {
      patchDraft({ text: '' })
      pushNotice({ type: 'notification', level: 'info', title: t('composer.compaction.inProgress'), target })
      return
    }

    if (command.kind === 'plugin' && command.cmd.spec.composerDraft && command.args) {
      return submitCommandDraft(command.cmd, command.args, invokeMeta?.source === 'menu' ? 'menu' : 'slash', strict)
    }
    const generation = ++editor.generation
    const isCurrentGeneration = () => generation === editor.generation
    const edit = commandEdit(mode, textareaRef, () => read().draft,
      change => patchDraft({ ...change, templateSession: undefined }),
      before => patchDraft({ text: before.text, templateSession: before.templateSession, groups: before.groups, independent: before.independent }),
      () => editor.mounted && !editor.stale() && isCurrentGeneration())
    if (command.kind === 'plugin') {
      try {
        await dispatchPluginSlashCommand({
          cmd: command.cmd, generation, isCurrentGeneration, commandRegistry, conversationId,
          invokePluginAction, pushNotice, locale, t, awaitLocalResult: true, noticeTarget: target,
          invokeMeta: invokeMeta ?? { source: 'slash', ...(command.args ? { args: command.args } : {}) },
          ...edit,
          setPending: (_, command) => update({ command }),
        })
      } catch (err) { if (strict) throw err }
      return
    }

    update({ command: 'management' })
    edit.applyDraftUpdate()
    const reset = command.kind === 'clear'
    try {
      if (reset) await conversationsApi.reset(conversationId)
      else await conversationsApi.compact(conversationId, command.instructions)
      if (editor.mounted) pushNotice({ type: 'notification', level: reset ? 'success' : 'info', title: t(reset ? 'conv.context.resetDone' : 'conv.context.compactionSubmitted') })
    } catch (err) {
      edit.restoreDraftIfUntouched()
      notifyError(t(reset ? 'composer.compaction.resetFailed' : 'conv.context.compactionFailed'), err)
      if (strict) throw err
    } finally {
      if (isCurrentGeneration()) update({ command: null })
    }
  }

  const menuCommands = useCommandMenu((cmd, mode, meta) => void executeCommand({ kind: 'plugin', cmd }, mode, false, meta))

  const runDraftCommand = useStableCallback((cmd: QualifiedCommand) => {
    const live = read().draft
    if (isBusy() || editor.stale() || live.editingEntryId !== null || live.templateSession || !slashPluginCommands.includes(cmd)) return
    const payload = live.text.trim()
    const existing = resolveComposerCommand(payload, slashPluginCommands)
    if (existing) {
      if (existing.kind === 'plugin' && existing.cmd === cmd) void send()
      return
    }
    void executeCommand({ kind: 'plugin', cmd, args: payload }, 'none', false, { source: 'menu' })
  })

  // ---- Send & Withdraw ----
  const withdrawQueuedInput = useStableCallback(async (queued: QueuedConversationInput) => {
    if (editor.withdrawing || isBusy()) return
    editor.withdrawing = true
    try {
      await withdrawForEdit(conversationId, queued.submissionId, queued, restoreWithdrawnInput, pushNotice, t)
    } finally {
      editor.withdrawing = false
    }
  })

  const hasQueuedInputs = (): boolean => (externalStore?.getConversationLive(conversationId)?.queuedInputs?.length ?? 0) > 0

  const submit = useStableCallback(async (busyMode: WhenBusy | undefined, strict: boolean, explicit?: string) => {
    // Explicit plugin messages bypass commands, history and optimistic draft changes.
    const direct = explicit !== undefined
    const before = direct ? { ...EMPTY_DRAFT, text: explicit } : read().draft
    const { text: submittedText, editingEntryId: entryId, attachments, references, modelOverride } = before
    const message = composerInput(before, attachments, modelOverride)
    const pendingAsk = conversation.pendingAskCount > 0
    const target = { kind: 'conversation', conversationId } as const
    const reject = (title: string) => { if (strict) throw new Error(title) }
    if (editor.stale() || (!message.text && !attachments.length && !references.length) || isBusy()) {
      return reject(t('composer.send.busyOrEmpty'))
    }
    const blocker = read().envBlocker
    if (blocker.blocked) {
      const title = t('composer.env.saveOrCancelFirst')
      pushNotice({ type: 'notification', level: 'warning', title, body: blocker.reason ?? undefined, target })
      return reject(title)
    }
    if (entryId !== null && (working || pendingAsk)) return reject(t('conv.composer.editingWorking'))
    const requiresIndependent = input.independent || before.independent
    if (requiresIndependent && !validAssistant()) {
      const title = t('shell.assistant.unavailable')
      pushNotice({ type: 'notification', level: 'warning', title, target })
      return reject(title)
    }
    const command = !direct && entryId === null && resolveComposerCommand(message.text, slashPluginCommands)
    const owner = before.commandOwner
    if (owner && (!command || command.kind !== 'plugin' || !command.cmd.spec.composerDraft ||
        command.cmd.pluginId !== owner.pluginId || command.cmd.spec.id !== owner.id)) {
      const title = t('composer.command.clientUnavailable', { command: `/${owner.slash}` })
      pushNotice({ type: 'notification', level: 'error', title, target })
      return reject(title)
    }
    if (command) return executeCommand(command, 'clear', strict)
    const modelBlocked = modelSendBlockerKey(modelOverride, hasQueuedInputs(), working, pendingAsk)
    if (modelBlocked) {
      const title = t(modelBlocked)
      reject(title)
      pushNotice({ type: 'notification', level: 'warning', title, target })
      return
    }

    const current = readComposerGroups(externalStore, conversationId)
    if (before.groups && !sameComposerGroups(before.groups, current.groups)) {
      const label = (groups: DraftScope[]) => composerGroupLabels(externalStore, groups) || t('composer.send.ungrouped')
      const question = t('composer.send.groupChanged', { from: label(before.groups), to: label(current.groups) })
      update({ sending: 'confirming' })
      let confirmed: boolean
      try { confirmed = await input.confirmGroupChange(question) }
      finally { update({ sending: false }) }
      if (!confirmed || editor.stale() || !editor.mounted || read().draft !== before || isBusy() ||
          !sameComposerGroups(current.groups, readComposerGroups(externalStore, conversationId).groups)) {
        return reject(t('composer.send.groupCancelled'))
      }
    }

    update({ sending: direct ? 'explicit' : 'draft' })
    onSendingChange?.(true)
    const cleared = direct ? null : replaceFullDraft({ ...EMPTY_DRAFT, attachments, groups: before.groups, independent: before.independent })
    if (cleared) draftPersistence.clearSavedDraft(sessionScopeKey)
    try {
      const scope = requiresIndependent ? { meta: { [CORE_CONVERSATION_GROUPS]: { scopeId: null } } } : current.input
      const payload = { ...message, ...scope }
      if (entryId !== null) {
        await conversationsApi.rewrite(conversationId, { ...payload, entryId, expectedStateSeq: conversation.stateChangeSeq })
      } else {
        const whenBusy = busyMode ?? (isQuiet(conversation) ? 'followUp' : 'steer')
        await conversationsApi.submitInput(conversationId, { ...payload, ...(working && { whenBusy }) })
      }
      if (editor.stale()) return
      revealSubmittedInput(conversationId)
      if (cleared) {
        draftPersistence.recordInputHistory(sessionScopeKey, message.text, references)
        if (attachments.length) patchDraft({ attachments: read().draft.attachments.filter(item => !attachments.includes(item)) })
      }
    } catch (err) {
      if (editor.stale()) {
        if (strict) throw err
        return
      }
      const title = t(entryId !== null ? 'composer.send.updateFailed' : 'composer.send.sendFailed')
      if (cleared) {
        const untouched = read().draft === cleared
        if (untouched) replaceFullDraft(before)
        if (!untouched || !editor.mounted) setRecoverableDraft({ ...before, conversationId, entryId: entryId ?? undefined, kind: 'failed' })
        const summary = formatRecoverableDraftSummary(submittedText, attachments, 'failed', t, references)
        pushNotice({ type: 'notification', level: 'error', title, body: [errorText(err), summary].filter(Boolean).join('\n'), target })
      } else if (editor.mounted) notifyError(title, err)
      if (strict) throw err
    } finally {
      update({ sending: false })
      onSendingChange?.(false)
    }
  })
  const send = useStableCallback((whenBusy?: WhenBusy, strict: boolean = false) => submit(whenBusy, strict))
  const sendExplicit = useStableCallback((text: string, whenBusy?: WhenBusy) => submit(whenBusy, true, text))

  // Plugins retain the controller. Keep its identity stable and read edits made before React commits.
  const composer = useMemo<ComposerController>(() => {
    return {
      get draft() { return read().draft.text },
      get attachments() {
        return read().draft.attachments.map(({ artifactId: id, name, mimeType, size }) => ({ id, name, mimeType, size }))
      },
      get sending() { return !!read().sending },
      setDraft(value) {
        if (!editor.mounted) return
        setDraftState(value)
        focusComposerInputWithCaret(textareaRef, value.length)
      },
      insertText(fragment) { if (editor.mounted) insertTextState(fragment) },
      submit(value, options) {
        if (!editor.mounted) return Promise.reject(new Error('composer_busy'))
        if (value === undefined) return send(options?.whenBusy, true)
        if (read().sending === 'explicit') return Promise.reject(new Error('composer_busy'))
        return sendExplicit(value, options?.whenBusy)
      },
    }
  }, [editor, insertTextState, setDraftState, send, sendExplicit, textareaRef])

  const dirtySnapshot = useMemo(() => describeDirtyDraft(draft, busy(state)), [state])
  if (dirtySink != null) dirtySink.current = dirtySnapshot
  useEffect(() => { if (dirtyKey !== undefined) setComposerDirty(dirtyKey, dirtySnapshot, conversationId) }, [dirtyKey, dirtySnapshot, conversationId])
  useEffect(() => { if (dirtyKey !== undefined) return () => clearComposerDirty(dirtyKey) }, [dirtyKey])

  return {
    composer, ...edits, text, draftGroups: draft.groups, templateSession, attachments, uploadTasks: uploadTasks.filter(task => !task.hidden), references, editingEntryId, sending, uploading,
    runningCommand, envBlocker, recoverableDraft, savedSessionDraft, restoreSavedSessionDraft,
    dismissSavedSessionDraft, restoreRecoverableDraft, dismissRecoverableDraft,
    sendInFlight: busy(state),
    modelOverride, setModelOverride, clearModelOverride, insertTextState, applyStarter, applySlashTemplate, updateTemplateSlot,
    exitTemplateToPlainText, clearTemplateSession, cancelEdit, uploadFiles,
    retryUpload, dismissUpload, stageAttachment, removeAttachment,
    applyHistoryEdit, withdrawQueuedInput, send, sendExplicit,
    ...menuCommands, runDraftCommand, handleEnvBlocker, notifyError,
  }
}

export type ComposerSendApi = ReturnType<typeof useComposerSend>
