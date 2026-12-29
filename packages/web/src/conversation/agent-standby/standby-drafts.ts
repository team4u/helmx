import type { WebMessageTranslator } from '../../i18n/catalog.js'
import { useSyncExternalStore } from 'react'
import { isPrototypeParamKey, type ConversationSummary } from '@helmx/protocol/browser'
import type { UiStateStore } from '@helmx/ui'
import { subscribeWithSelector } from 'zustand/middleware'
import { createStore } from 'zustand/vanilla'
import type { AgentTarget } from '../../lib/target-path-model.js'
import { HELMX_MAX_ATTACHMENT_BYTES } from '../composer-drag-drop.js'
import { patchComposerContent, type ComposerContent, type PendingAttachment } from '../composer-model.js'
import { moveSavedStandbyDraft } from '../composer-persistence.js'
import { clearStandbyFocusRequest } from '../standby-focus.js'
import type { StandbyPendingRequest } from './standby-request.js'

interface StandbyLocalFile {
  key: string
  file: File
  name: string
  size: number
  mimeType: string
}
type StandbyUploadedAttachment = Omit<PendingAttachment, 'localFile'>
const attempt = Symbol('standby send')
export interface StandbyDraftState extends ComposerContent {
  [attempt]?: symbol
  pendingRequest?: StandbyPendingRequest
  /** An untouched suggestion must not evict a user draft from the session quota. */
  uneditedPrefill?: true
  localFiles: StandbyLocalFile[]
  uploaded: StandbyUploadedAttachment[]
  model: string | undefined
  thinkingLevel: string | undefined
  thinkingLevelSynced?: boolean
  nextTurnModel: string | undefined
  nextTurnThinkingLevel: string | undefined
  templateModelRollback?: {
    model?: string
    thinkingLevel?: string
    nextTurnModel?: string
    nextTurnThinkingLevel?: string
  }
  envCustomized: boolean
  envNodeId: string | undefined
  envCwd: string | undefined
  conversationId: number | undefined
  inputMeta: Readonly<Record<string, unknown>> | undefined
  sending: boolean
  error: string | null
}
export const EMPTY_STANDBY_DRAFT: StandbyDraftState = {
  text: '',
  references: [],
  localFiles: [],
  uploaded: [],
  model: undefined,
  thinkingLevel: undefined,
  nextTurnModel: undefined,
  nextTurnThinkingLevel: undefined,
  envCustomized: false,
  envNodeId: undefined,
  envCwd: undefined,
  conversationId: undefined,
  inputMeta: undefined,
  sending: false,
  error: null,
}

export const EMPTY_STANDBY_DIRTY_KEYS: ReadonlyArray<string> = []

interface StandbyStoreState {
  readonly drafts: ReadonlyMap<string, StandbyDraftState>
  readonly epoch: number
  readonly dirtyKeys: ReadonlyArray<string>
}

const standbyStore = createStore<StandbyStoreState>()(subscribeWithSelector((): StandbyStoreState => ({
  drafts: new Map<string, StandbyDraftState>(),
  epoch: 0,
  dirtyKeys: EMPTY_STANDBY_DIRTY_KEYS,
})))

const hasStandbyUserContent = (d: StandbyDraftState): boolean =>
  d.text.trim() !== '' || d.templateSession !== undefined || d.references.length > 0 || d.localFiles.length > 0

const isStandbyRecordDirty = (d: StandbyDraftState): boolean =>
  hasStandbyUserContent(d) || d.uploaded.length > 0 || d.sending || d.conversationId !== undefined

export const canRestoreStandbyDraft = (draft: StandbyDraftState): boolean =>
  draft.text === '' && !isStandbyRecordDirty(draft)

function setStandbyDrafts(drafts: Map<string, StandbyDraftState>, changedKey?: string): void {
  // Typing changes content on every keystroke. Tabs and the reload guard care only about membership.
  const previous = standbyStore.getState().dirtyKeys
  if (changedKey !== undefined && isStandbyDraftDirty(changedKey) === isStandbyRecordDirty(drafts.get(changedKey) ?? EMPTY_STANDBY_DRAFT)) {
    standbyStore.setState({ drafts })
    return
  }
  const keys = Array.from(drafts.keys()).filter(key => isStandbyRecordDirty(drafts.get(key)!)).sort()
  const same = previous.length === keys.length && previous.every((key, i) => key === keys[i])
  standbyStore.setState({ drafts, dirtyKeys: same ? previous : keys.length ? keys : EMPTY_STANDBY_DIRTY_KEYS })
}

export const subscribeDirtyStandbyDrafts = (listener: () => void): (() => void) =>
  standbyStore.subscribe(state => state.dirtyKeys, listener)

export function isStandbyDraftDirty(key: string): boolean {
  return isStandbyRecordDirty(getStandbyDraft(key))
}

export const standbyDirtyDraftKeys = (): ReadonlyArray<string> => standbyStore.getState().dirtyKeys

export interface StandbyCoordinate extends Omit<AgentTarget, 'kind'> {
  purpose?: string
  panel: 'primary' | 'split'
}

export function standbyDraftKey(c: StandbyCoordinate): string {
  // A scoped target owns a single editor even when moved between panels.
  const normalized: StandbyCoordinate = { panel: c.draftScope ? 'primary' : c.panel, profileId: c.profileId }
  if (c.draftScope) normalized.draftScope = { pluginId: c.draftScope.pluginId, id: c.draftScope.id }
  if (c.purpose !== undefined) normalized.purpose = c.purpose
  if (c.nodeId) normalized.nodeId = c.nodeId
  if (c.cwd) normalized.cwd = c.cwd
  return JSON.stringify(normalized)
}

export const getStandbyDraft = (key: string): StandbyDraftState => standbyStore.getState().drafts.get(key) ?? EMPTY_STANDBY_DRAFT

export function updateStandbyDraft(key: string, patch: Partial<StandbyDraftState>): StandbyDraftState {
  const previous = getStandbyDraft(key)
  const next = patchComposerContent(previous, patch)
  if (!next.sending) delete next[attempt]
  if (previous.uneditedPrefill && (next.text !== previous.text || next.references !== previous.references)) {
    delete next.uneditedPrefill
  }
  const drafts = new Map(standbyStore.getState().drafts)
  drafts.set(key, next)
  setStandbyDrafts(drafts, key)
  return next
}

/** A reset or a new send at the same coordinate invalidates all outstanding callbacks. */
export function beginStandbySend(key: string) {
  const ticket = Symbol()
  updateStandbyDraft(key, { sending: true, error: null, [attempt]: ticket })
  return () => getStandbyDraft(key)[attempt] !== ticket
}

export function mergeStandbyDraftAppendText(
  existingText: string,
  appendText: string,
  dedupeToken?: string,
): { text: string; changed: boolean } {
  if (appendText.trim() === '') return { text: existingText, changed: false }
  const token = dedupeToken?.trim() || appendText.trim()
  if (existingText.includes(token)) return { text: existingText, changed: false }
  if (existingText.trim() === '') return { text: appendText, changed: true }
  return { text: `${existingText}${existingText.endsWith('\n') ? '' : '\n'}${appendText}`, changed: true }
}

export function setStandbyDraftInputMeta(key: string, metaKey: string, value: unknown): void {
  if (metaKey === '' || isPrototypeParamKey(metaKey)) return
  const current = getStandbyDraft(key)
  const next: Record<string, unknown> = current.inputMeta !== undefined ? { ...current.inputMeta } : {}
  if (value === undefined) {
    if (!Object.hasOwn(next, metaKey)) return
    delete next[metaKey]
  } else {
    next[metaKey] = value
  }
  updateStandbyDraft(key, { inputMeta: Object.keys(next).length > 0 ? next : undefined })
}

export function clearStandbyDraft(key: string): void {
  const drafts = new Map(standbyStore.getState().drafts)
  if (!drafts.delete(key)) return
  setStandbyDrafts(drafts, key)
}

export const isAnchoredConversationProgressed = (
  c: Pick<ConversationSummary, 'completionSeq' | 'status' | 'pendingAskCount'>,
): boolean => c.completionSeq > 0 || c.status !== 'idle' || c.pendingAskCount > 0

export const releaseStandbyAnchor = (key: string): boolean => detachStandbyDraftsWhere((_, candidate) => candidate === key, true)

// Uploaded IDs belong to the anchored conversation, even if a drop finished during submission.
export function unanchored(draft: StandbyDraftState): StandbyDraftState {
  return patchComposerContent(draft, { conversationId: undefined, pendingRequest: undefined, uploaded: [], error: null, thinkingLevelSynced: undefined })
}

function detachStandbyDraftsWhere(shouldDetach: (id: number, key: string) => boolean, explicit = false): boolean {
  const current = standbyStore.getState().drafts
  let drafts: Map<string, StandbyDraftState> | undefined
  for (const [key, draft] of current) {
    // Progress may be the result of a submission whose response was lost.
    if (!explicit && draft.pendingRequest?.kind === 'submit') continue
    if (draft.sending || draft.conversationId === undefined || !shouldDetach(draft.conversationId, key)) continue
    drafts ??= new Map(current)
    if (!hasStandbyUserContent(draft)) drafts.delete(key)
    else drafts.set(key, unanchored(draft))
  }
  if (drafts) setStandbyDrafts(drafts)
  return !!drafts
}

export const detachAnchoredStandbyDraft = (conversationId: number): boolean =>
  detachStandbyDraftsWhere((id) => id === conversationId)

export function reconcileAnchoredStandbyDrafts(
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'completionSeq' | 'status' | 'pendingAskCount'>>,
): boolean {
  const byId = new Map(conversations.map((c) => [c.id, c] as const))
  return detachStandbyDraftsWhere((id) => {
    const summary = byId.get(id)
    return summary === undefined || isAnchoredConversationProgressed(summary)
  })
}

export function resetStandbyDrafts(): void {
  clearStandbyFocusRequest()
  const state = standbyStore.getState()
  standbyStore.setState({
    drafts: new Map(),
    dirtyKeys: EMPTY_STANDBY_DIRTY_KEYS,
    epoch: state.epoch + 1,
  })
}

export const currentStandbyDraftEpoch = (): number => standbyStore.getState().epoch

export function resetEnvStandbyDraft(from: string, to: string): boolean {
  const state = standbyStore.getState()
  const record = state.drafts.get(from)
  if (record?.sending || record?.conversationId !== undefined || (from !== to && state.drafts.has(to))) return false
  if (record === undefined) return true
  const drafts = new Map(state.drafts)
  drafts.set(to, patchComposerContent(record, { envCustomized: false, envNodeId: undefined, envCwd: undefined }))
  if (from !== to) drafts.delete(from)
  setStandbyDrafts(drafts)
  return true
}

/** A panel move keeps attachments, environment and model together. An in-flight send owns its original address. */
export function moveStandbyDraft(store: UiStateStore, target: AgentTarget, destination: 'primary' | 'split', canPersist: boolean): boolean {
  const from = standbyDraftKey({ ...target, panel: destination === 'primary' ? 'split' : 'primary' })
  const to = standbyDraftKey({ ...target, panel: destination })
  if (from === to) return true
  const state = standbyStore.getState()
  const draft = state.drafts.get(from)
  if (draft?.sending || isStandbyDraftDirty(to)) return false
  const saved = moveSavedStandbyDraft(store, from, to, canPersist)
  if (saved === false) return false
  const base = draft ?? EMPTY_STANDBY_DRAFT
  const next = saved && canRestoreStandbyDraft(base)
    ? patchComposerContent(base, { text: saved.text, references: saved.references })
    : draft
  if (next) {
    const drafts = new Map(state.drafts)
    drafts.delete(from)
    drafts.set(to, next)
    setStandbyDrafts(drafts)
  }
  return true
}

type StandbyDraftTransferResult = 'none' | 'moved' | 'target-occupied'

export function transferStandbyDraftOnProfileSwitch(fromKey: string, toKey: string, preserveEnvironment = false): StandbyDraftTransferResult {
  if (fromKey === toKey) return 'none'
  const state = standbyStore.getState()
  const from = state.drafts.get(fromKey)
  if (from === undefined || from.sending || from.conversationId !== undefined) return 'none'
  const hasMeta = from.inputMeta !== undefined && Object.keys(from.inputMeta).length > 0
  if (!hasStandbyUserContent(from) && !hasMeta) return 'none'
  const target = state.drafts.get(toKey)
  if (target !== undefined && (isStandbyRecordDirty(target) || target.inputMeta !== undefined)) return 'target-occupied'
  const drafts = new Map(state.drafts)
  drafts.set(toKey, {
    ...EMPTY_STANDBY_DRAFT,
    ...(preserveEnvironment && { envCustomized: from.envCustomized, envNodeId: from.envNodeId, envCwd: from.envCwd }),
    text: from.text,
    ...(from.uneditedPrefill && { uneditedPrefill: true }),
    ...(from.templateSession !== undefined ? { templateSession: from.templateSession } : {}),
    references: from.references,
    localFiles: from.localFiles,
    inputMeta: hasMeta ? from.inputMeta : undefined,
  })
  drafts.delete(fromKey)
  setStandbyDrafts(drafts)
  return 'moved'
}

export const useStandbyDraft = (key: string): StandbyDraftState =>
  useSyncExternalStore(standbyStore.subscribe, () => getStandbyDraft(key), () => EMPTY_STANDBY_DRAFT)

let localFileSeq = 0

export function admitStandbyFiles(
  draft: Pick<StandbyDraftState, 'localFiles'>,
  files: ReadonlyArray<File>,
  t: WebMessageTranslator,
): { draft: Pick<StandbyDraftState, 'localFiles'>; accepted: File[]; rejected: Array<{ file: File; reason: string }> } {
  const next = [...draft.localFiles]
  const accepted: File[] = []
  const rejected: Array<{ file: File; reason: string }> = []
  for (const file of files) {
    const readable =
      file !== null &&
      typeof file === 'object' &&
      typeof Blob !== 'undefined' &&
      file instanceof Blob &&
      typeof (file as Partial<Blob>).arrayBuffer === 'function' &&
      typeof (file as Partial<Blob>).size === 'number' &&
      typeof (file as { name?: unknown }).name === 'string'
    if (!readable) rejected.push({ file, reason: t('composer.attach.unsupportedSource') })
    else if (file.size > HELMX_MAX_ATTACHMENT_BYTES) rejected.push({ file, reason: t('composer.attach.tooLarge') })
    else {
      next.push({
        key: `standby-file-${++localFileSeq}`,
        file,
        name: file.name || 'attachment.bin',
        size: file.size,
        mimeType: file.type || 'application/octet-stream',
      })
      accepted.push(file)
    }
  }
  return { draft: { localFiles: next }, accepted, rejected }
}
