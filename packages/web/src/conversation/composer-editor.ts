import { useEffect, useLayoutEffect, useMemo } from 'react'
import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import { sameJsonValue, type PromptModelScope } from '@helmx/protocol/browser'
import { getAuthTokenEpoch } from '../lib/api.js'
import type { QualifiedCommand } from '../lib/commands-model.js'
import { useHelmxExternalStore } from '../lib/store-context.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { clearComposerDirty, setComposerDirty, type ComposerDirtySnapshot } from './composer-dirty.js'
import { readComposerGroups, sameComposerGroups, useComposerMembership } from './composer-groups.js'
import {
  attachmentsOfEditTarget, ENV_BLOCKER_CLEAR, patchComposerContent, referencesOfEditTarget,
  sameNextTurnOverride, textRevision, type ComposerContent, type NextTurnModelOverride, type PendingAttachment, type SessionEnvBlocker,
} from './composer-model.js'
import type { ComposerDraftScope, PersistedSessionDraft } from './composer-persistence.js'
import { createDraftInvalidationCheck, getRecoverableDraft, setRecoverableDraft, type RecoverableComposerDraft } from './composer-recovery.js'
import { contextReferenceKey } from './context-references.js'
import type { ConversationDirtySink } from './conversation-window-model.js'
import type { EditRequestTarget } from './timeline-input.js'

export interface UploadFileTask {
  readonly groups?: ComposerDraftScope['groups']
  readonly personalAssistant?: true
  readonly key: string; readonly file: File; readonly name: string; readonly size: number
  readonly mimeType: string; readonly status: 'uploading' | 'failed'; readonly error?: string
}

export interface ComposerPrefill extends Omit<EditRequestTarget, 'withdrawn'> {
  tick: number; onlyIfEmpty?: boolean; activateTemplate?: boolean; autoSend?: boolean
  model?: string; thinkingLevel?: string; modelScope?: PromptModelScope
}

export interface ComposerDraft extends ComposerContent, ComposerDraftScope {
  attachments: PendingAttachment[]
  editingEntryId: number | null
  expectedStateSeq?: number
  modelOverride?: NextTurnModelOverride
}

export const EMPTY_DRAFT: ComposerDraft = { text: '', attachments: [], references: [], editingEntryId: null }

export function mergeSavedDraft(saved: PersistedSessionDraft, draft: ComposerDraft): ComposerDraft {
  const files = [...(saved.attachments ?? []), ...draft.attachments]
  return {
    ...saved, personalAssistant: saved.personalAssistant ?? draft.personalAssistant, editingEntryId: null,
    modelOverride: draft.modelOverride ?? saved.modelOverride,
    attachments: [...new Map(files.map(file => [file.artifactId, file])).values()],
  }
}

export function editDraft(target: EditRequestTarget): ComposerDraft {
  return {
    text: target.text,
    editingEntryId: target.entryId ?? null,
    expectedStateSeq: target.expectedStateSeq,
    attachments: attachmentsOfEditTarget(target),
    references: referencesOfEditTarget(target),
  }
}

export function withdrawnDraft(conversationId: number, target: EditRequestTarget): RecoverableComposerDraft {
  return {
    ...target.withdrawn, conversationId, kind: 'withdrawn', text: target.text, entryId: target.entryId, expectedStateSeq: target.expectedStateSeq,
    attachments: attachmentsOfEditTarget(target), references: referencesOfEditTarget(target),
  }
}

/** Compare recovered content, including its destination. In-flight callbacks use snapshot identity instead. */
export function sameComposerDraft(a: ComposerDraft, b: ComposerDraft): boolean {
  return a === b || (a.text === b.text && a.editingEntryId === b.editingEntryId &&
    a.expectedStateSeq === b.expectedStateSeq && a.personalAssistant === b.personalAssistant &&
    sameComposerGroups(a.groups ?? [], b.groups ?? []) && sameJsonValue(a.commandOwner, b.commandOwner) &&
    sameJsonValue(a.templateSession, b.templateSession) && sameNextTurnOverride(a.modelOverride, b.modelOverride) &&
    a.attachments.length === b.attachments.length && a.attachments.every((file, i) => file.artifactId === b.attachments[i]!.artifactId) &&
    a.references.length === b.references.length && a.references.every((ref, i) => contextReferenceKey(ref) === contextReferenceKey(b.references[i]!)))
}

export function recoveredDraft({ entryId, kind: _kind, conversationId: _id, ...draft }: RecoverableComposerDraft): ComposerDraft {
  return { ...draft, editingEntryId: entryId ?? null, references: draft.references ?? [] }
}

const describeDirtyDraft = (draft: ComposerDraft, busy: boolean): ComposerDirtySnapshot => ({
  hasDraftText: draft.text.trim() !== '' || draft.templateSession !== undefined || draft.modelOverride !== undefined,
  editingEntry: draft.editingEntryId !== null,
  hasAttachments: draft.attachments.length > 0,
  hasReferences: draft.references.length > 0,
  busy,
})

export const hasDraft = (draft: ComposerDraft): boolean =>
  draft.text !== '' || draft.templateSession !== undefined || draft.editingEntryId !== null ||
  draft.attachments.length > 0 || draft.references.length > 0 || draft.modelOverride !== undefined

export interface EditorState {
  draft: ComposerDraft
  savedSessionDraft: PersistedSessionDraft | null
  sending: false | { attachments: PendingAttachment[] } | 'explicit' | 'confirming'
  uploadTasks: (UploadFileTask & { hidden?: boolean })[]
  command: QualifiedCommand | 'management' | null
  envBlocker: SessionEnvBlocker
}

// Pending chips stay visible, but never become part of the next input or its session snapshot.
export const visibleAttachments = ({ sending, draft }: EditorState) =>
  typeof sending === 'object' ? sending.attachments : draft.attachments

export const uploadsInFlight = (state: EditorState) => state.uploadTasks.reduce((n, task) => task.status === 'uploading' ? n + 1 : n, 0)
const busy = (state: EditorState) => !!state.sending || state.command !== null || uploadsInFlight(state) > 0

// Each conversation switch creates a new owner. An old promise still refers to its original
// editor, even when the user switches back to the same conversation before it settles.
function createEditor(
  id: number, host: ReturnType<typeof useHelmxExternalStore>, sink: ConversationDirtySink | null | undefined,
  epoch: number, personalAssistant: () => boolean, commands: () => readonly QualifiedCommand[],
) {
  const store = createStore<EditorState>(() => ({
    draft: EMPTY_DRAFT, savedSessionDraft: null, sending: false, uploadTasks: [], command: null, envBlocker: ENV_BLOCKER_CLEAR,
  }))
  const read = store.getState
  const edit = {
    pendingCaret: undefined as { revision: symbol; offset: number } | undefined,
    id, store, read, mounted: false, withdrawing: false, generation: 0, historyRequest: 0,
    prefill: null as ComposerPrefill | null,
    persisted: { draft: EMPTY_DRAFT } as { draft: ComposerDraft; saved?: PersistedSessionDraft },
    isBusy: () => busy(read()),
    active: () => edit.mounted && !edit.stale(),
    idle: () => edit.active() && !edit.isBusy(),
    preserve({ editingEntryId, ...draft }: ComposerDraft, kind: 'draft' | 'failed' = 'draft') {
      setRecoverableDraft({ ...draft, conversationId: id, entryId: editingEntryId ?? undefined, kind })
    },
    stale: createDraftInvalidationCheck(host, id, epoch),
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
      // Preserve the original membership across project moves while the draft is open.
      if (!hasDraft(draft) && !uploadsInFlight(current)) {
        draft.groups = undefined
        draft.personalAssistant = undefined
      } else {
        const membership = readComposerGroups(host, id)
        if (membership.ready) draft.groups ??= membership.groups
        if (personalAssistant()) draft.personalAssistant = true
      }
      // A pending prefill hides the saved-draft banner. Typing should not silently dismiss it.
      if (mode === 'edit' && current.savedSessionDraft && getRecoverableDraft(id)?.kind === 'prefill') edit.preserveSavedDraft()
      edit.update({ draft, ...(mode !== 'merge' && { savedSessionDraft: null }) })
      return draft
    },
    replace: (draft: ComposerDraft) => edit.patch(draft, 'replace'),
    settleCommand(before: ComposerDraft, revision: symbol) {
      const live = read().draft
      const sentRefs = new Set(before.references.map(contextReferenceKey))
      return edit.patch({
        ...(textRevision(live) === revision && { text: '', templateSession: undefined }),
        ...(live.modelOverride === before.modelOverride && { modelOverride: undefined }),
        attachments: live.attachments.filter(file => !before.attachments.includes(file)),
        references: live.references.filter(ref => !sentRefs.has(contextReferenceKey(ref))),
      })
    },
  }
  return edit
}

export type ComposerEditor = ReturnType<typeof createEditor>

export function useComposerEditor(conversationId: number, input: {
  personalAssistant?: boolean
  slashPluginCommands: readonly QualifiedCommand[]
  dirtyKey?: string
  dirtySink?: ConversationDirtySink | null
}) {
  const { dirtyKey, dirtySink, slashPluginCommands } = input
  const externalStore = useHelmxExternalStore()
  const account = getAuthTokenEpoch()
  const personalAssistant = useStableCallback(() => input.personalAssistant === true)
  const commands = useStableCallback(() => slashPluginCommands)
  const editor = useMemo(() => createEditor(conversationId, externalStore, dirtySink, account, personalAssistant, commands),
    [conversationId, externalStore, dirtySink, account, personalAssistant, commands])
  const state = useStore(editor.store)
  const membershipRevision = useComposerMembership(conversationId)
  useEffect(() => {
    const { draft } = editor.read()
    if (!editor.active() || !hasDraft(draft) || draft.groups !== undefined) return
    const membership = readComposerGroups(externalStore, conversationId)
    if (membership.ready) editor.patch({ groups: membership.groups })
  }, [editor, externalStore, conversationId, membershipRevision])
  useLayoutEffect(() => {
    editor.mounted = true
    return () => { editor.mounted = false }
  }, [editor])

  const dirtySnapshot = useMemo(() => describeDirtyDraft(state.draft, busy(state)), [state])
  if (dirtySink != null) dirtySink.current = dirtySnapshot
  useEffect(() => { if (dirtyKey !== undefined) setComposerDirty(dirtyKey, dirtySnapshot, conversationId) }, [dirtyKey, dirtySnapshot, conversationId])
  useEffect(() => { if (dirtyKey !== undefined) return () => clearComposerDirty(dirtyKey) }, [dirtyKey])

  return { editor, state, sendInFlight: dirtySnapshot.busy }
}
