import { useCallback, useContext, useEffect, useRef } from 'react'
import type { ContextReference, HelmxLocale } from '@helmx/protocol/browser'
import { ConversationPreviewContext } from '@helmx/plugin-client'
import { useKeepAliveCleanup, useUiStateStore } from '@helmx/ui'
import { useStoreActions } from '../lib/store-context.js'
import {
  EMPTY_DRAFT, hasDraft, mergeSavedDraft, recoveredDraft, sameComposerDraft, uploadsInFlight,
  type ComposerDraft, type ComposerEditor, type EditorState,
} from './composer-editor.js'
import { sameComposerGroups } from './composer-groups.js'
import { conversationDraftScopeKey, draftAddress, useComposerDraftPersistence } from './composer-persistence.js'
import { consumeRecoverableDraft, getRecoverableDraft, useRecoverableDraft } from './composer-recovery.js'
import { mergeContextReferences, quoteMergeIssue } from './context-references.js'

/** Saved session content and queued in-memory drafts share an editor, but have independent lifetimes. */
export function useComposerSession(
  editor: ComposerEditor, state: EditorState, staged: boolean | undefined, focusEndNextFrame: () => void, locale: HelmxLocale,
) {
  const { id: conversationId, read, update, replace: replaceFullDraft, isBusy } = editor
  const { draft, savedSessionDraft } = state
  const { pushNotice } = useStoreActions()
  const inPreview = !!useContext(ConversationPreviewContext).dismiss
  // History edits and template fields never go to session storage. Keep them on true preview teardown only.
  useKeepAliveCleanup(() => {
    if (!inPreview || editor.stale() || uploadsInFlight(read())) return
    const current = read().draft
    if (current.editingEntryId === null && !current.templateSession) return
    editor.preserve(current)
  })
  const recoverableDraft = useRecoverableDraft(conversationId)
  const draftPersistence = useComposerDraftPersistence()
  const sessionScopeKey = conversationDraftScopeKey(conversationId)
  const uiState = useUiStateStore()
  // Hidden Activity trees disconnect effects, but their editors can still own unsaved input.
  const unload = useRef<(() => void) | undefined>(undefined)
  useKeepAliveCleanup(() => { unload.current?.(); unload.current = undefined })
  useEffect(() => {
    unload.current?.()
    const guard = (event: BeforeUnloadEvent) => {
      const { draft, uploadTasks } = read()
      if (!uploadTasks.length && (!hasDraft(draft) || (editor.persisted.draft === draft && editor.persisted.saved &&
          uiState?.isSaved(draftAddress(sessionScopeKey), 'session')))) return
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', guard)
    unload.current = () => window.removeEventListener('beforeunload', guard)
  }, [editor, read, sessionScopeKey, uiState])

  useEffect(() => {
    const live = read().draft
    const pending = getRecoverableDraft(conversationId)
    if (pending && sameComposerDraft(live, recoveredDraft(pending))) {
      consumeRecoverableDraft(pending)
      return
    }
    if (hasDraft(live) || isBusy()) return
    // A kept-alive empty editor can wake after the other pane saved a draft for this conversation.
    editor.persisted = { draft: live }
    const savedSessionDraft = draftPersistence.readSavedDraft(sessionScopeKey)
    const recovered = savedSessionDraft && pending?.kind !== 'failed' ? null : consumeRecoverableDraft(pending)
    if (!recovered) {
      if (read().savedSessionDraft !== savedSessionDraft) update({ savedSessionDraft })
      return
    }
    // A failed send takes precedence, but the saved draft may belong to a newer editor.
    const restored = recoveredDraft(recovered)
    if (savedSessionDraft) {
      const saved = mergeSavedDraft(savedSessionDraft, live)
      if (!sameComposerDraft(saved, restored)) editor.preserve(saved)
    }
    replaceFullDraft(restored)
  }, [editor, draftPersistence, sessionScopeKey])

  useEffect(() => {
    if (editor.stale() || draft.editingEntryId !== null || draft.templateSession !== undefined) return
    if (draft !== read().draft || draft === editor.persisted.draft) return
    const saved = savedSessionDraft && !draft.text && !draft.references.length
      ? mergeSavedDraft(savedSessionDraft, draft)
      : draft
    editor.persisted = { draft, saved: draftPersistence.writeSavedDraft(sessionScopeKey, saved) }
  }, [draftPersistence, editor, sessionScopeKey, draft, savedSessionDraft])

  useEffect(() => {
    if (staged === false || !editor.idle() || (recoverableDraft?.kind !== 'withdrawn' && recoverableDraft?.kind !== 'prefill')) return
    if (recoverableDraft !== getRecoverableDraft(conversationId)) return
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
      if (!consumeRecoverableDraft(recoverableDraft)) return
      replaceFullDraft({ ...base, editingEntryId: null, attachments: base.attachments ?? [], references: merged.references,
        text: [base.text, recoverableDraft.text].filter(Boolean).join('\n\n') })
      focusEndNextFrame()
      return
    }
    const recovered = consumeRecoverableDraft(recoverableDraft)
    if (recovered === null) return
    replaceFullDraft(recoveredDraft(recovered))
    focusEndNextFrame()
  }, [editor, staged, recoverableDraft])

  const cancelEdit = useCallback(() => {
    if (!editor.idle()) return
    draftPersistence.clearSavedDraft(sessionScopeKey)
    replaceFullDraft(EMPTY_DRAFT)
  }, [draftPersistence, editor, replaceFullDraft, sessionScopeKey])

  const restoreSavedSessionDraft = useCallback(() => {
    const { draft, savedSessionDraft: candidate } = read()
    if (!editor.idle() || !candidate || candidate !== savedSessionDraft) return
    replaceFullDraft(mergeSavedDraft(candidate, draft))
    focusEndNextFrame()
  }, [editor, focusEndNextFrame, savedSessionDraft])

  const dismissSavedSessionDraft = useCallback(() => {
    if (!editor.active() || !savedSessionDraft || read().savedSessionDraft !== savedSessionDraft) return
    update({ savedSessionDraft: null })
    draftPersistence.clearSavedDraft(sessionScopeKey)
  }, [draftPersistence, editor, savedSessionDraft, sessionScopeKey])

  const restoreRecoverableDraft = useCallback(() => {
    if (!editor.idle()) return
    const consumed = consumeRecoverableDraft(recoverableDraft)
    if (!consumed) return
    const current = read().draft
    const restored = recoveredDraft(consumed)
    editor.preserveSavedDraft()
    if (hasDraft(current) && !sameComposerDraft(current, restored)) editor.preserve(current)
    replaceFullDraft(restored)
    if (consumed.templateSession === undefined) focusEndNextFrame()
  }, [editor, focusEndNextFrame, recoverableDraft])
  const dismissRecoverableDraft = useCallback(() => {
    if (editor.active()) consumeRecoverableDraft(recoverableDraft)
  }, [editor, recoverableDraft])

  return {
    controls: {
      recoverableDraft, savedSessionDraft, restoreSavedSessionDraft, dismissSavedSessionDraft,
      restoreRecoverableDraft, dismissRecoverableDraft, cancelEdit,
    },
    beginDraftSend(before: ComposerDraft) {
      const cleared = { ...EMPTY_DRAFT }
      editor.persisted = { draft: cleared }
      update({ sending: { attachments: before.attachments }, draft: cleared, savedSessionDraft: null })
      draftPersistence.clearSavedDraft(sessionScopeKey)
      return cleared
    },
    captureInputHistory() {
      const record = draftPersistence.captureInputHistory()
      return (text: string, refs: ContextReference[]) => record(sessionScopeKey, text, refs)
    },
    settleCommand(before: ComposerDraft, revision: symbol) {
      const settled = editor.settleCommand(before, revision)
      // Another editor can persist an identical draft while this command is pending.
      if (!editor.mounted && !hasDraft(settled) && !read().savedSessionDraft && editor.persisted.draft === before &&
        editor.persisted.saved && draftPersistence.readSavedDraft(sessionScopeKey) === editor.persisted.saved) {
        draftPersistence.clearSavedDraft(sessionScopeKey)
      }
    },
  }
}
