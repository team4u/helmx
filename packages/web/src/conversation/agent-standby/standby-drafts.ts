import type { WebMessageTranslator } from '../../i18n/catalog.js'
import { useSyncExternalStore } from 'react'
import { CORE_WORKSPACE_REF_PROVIDER, isPrototypeParamKey, type ConversationSummary } from '@helmx/protocol/browser'
import { subscribeWithSelector } from 'zustand/middleware'
import { createStore } from 'zustand/vanilla'
import { agentStandbyTarget, isDraftId, type AgentTarget } from '../../lib/target-path-model.js'
import { HELMX_MAX_ATTACHMENT_BYTES } from '../composer-drag-drop.js'
import { patchComposerContent, type ComposerContent, type PendingAttachment } from '../composer-model.js'
import { clearStandbyFocusRequest } from '../standby-focus.js'
import type { StandbyPendingRequest } from './standby-request.js'
import type { HelmxExternalStore } from '../../lib/helmx-store.js'
import { resolveStandbyDefaultEnv, resolveStandbyDraft, resolveStandbyEffectiveModel, resolveStandbyModelDefaultEnv } from './standby-model.js'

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
  submitRequestId?: string
  /** An untouched suggestion must not evict a user draft from the session quota. */
  uneditedPrefill?: true
  restored?: true
  referenceEnvironment?: string
  selection?: { start: number; end: number; direction: 'forward' | 'backward' | 'none'; scrollTop: number }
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
  hasStandbyUserContent(d) || d.uploaded.length > 0 || !!d.pendingRequest || d.sending || d.conversationId !== undefined || !!d.inputMeta || d.envCustomized ||
  !!(d.model || d.nextTurnModel || d.thinkingLevel || d.nextTurnThinkingLevel)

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

type Topic = AgentTarget & { draftId: string }
// Tabs and embedded editors refer to the same draft even when its destination changes.
const topics = new Map<string, Topic>()
export const topicById = (id: string) => topics.get(id)
export const forgetTopic = (id: string) => topics.delete(id)
export function registerTopic(target: AgentTarget) {
  if (target.draftId && !topics.has(target.draftId)) topics.set(target.draftId, { ...target, draftId: target.draftId })
}
export const subscribeStandbyDrafts = standbyStore.subscribe

type TopicCatalog = Pick<HelmxExternalStore, 'getProfilesSlice' | 'getHostModelsSlice'> | null

function topicEnvironment(target: AgentTarget, draft: StandbyDraftState, store?: TopicCatalog) {
  const profile = store?.getProfilesSlice().profiles.find(p => p.id === target.profileId)
  const models = store?.getHostModelsSlice()
  const record = resolveStandbyDraft(draft, target)
  const effective = resolveStandbyEffectiveModel(record.model, profile?.model, models?.defaultModel)
  const env = resolveStandbyDefaultEnv(record, profile, resolveStandbyModelDefaultEnv(effective, models))
  // Do not associate a fixed path with an unresolved model or an incomplete node selection.
  return { ...env, incomplete: record.envCustomized && !env.cwd, unresolved: !!store && !models && !record.envCustomized }
}

function sameEnvironment(a: ReturnType<typeof topicEnvironment>, b: ReturnType<typeof topicEnvironment>) {
  return a.nodeId === b.nodeId && a.cwd === b.cwd && a.incomplete === b.incomplete && a.unresolved === b.unresolved
}

function findTopics(target: AgentTarget, store?: TopicCatalog, desiredDraft = EMPTY_STANDBY_DRAFT, exclude?: string) {
  const desired = topicEnvironment(target, desiredDraft, store)
  let empty: Topic | undefined
  let occupied: Topic | undefined
  for (const [id, topic] of topics) {
    if (id === exclude || target.profileId !== topic.profileId || target.draftScope?.pluginId !== topic.draftScope?.pluginId ||
        target.draftScope?.id !== topic.draftScope?.id) continue
    const draft = getStandbyDraft(id)
    if (!sameEnvironment(desired, topicEnvironment(topic, draft, store))) continue
    if (canRestoreStandbyDraft(draft)) empty = topic
    else if (occupied) return { topic: occupied, ambiguous: true }
    else occupied = topic
  }
  return { topic: occupied ?? empty, ambiguous: false }
}

export function matchingTopic(target: AgentTarget, store?: TopicCatalog): Topic | undefined {
  const match = findTopics(target, store)
  return match.ambiguous ? undefined : match.topic
}

export function resolveTopicDraft(target: AgentTarget): Topic
export function resolveTopicDraft(target: AgentTarget, store: TopicCatalog): Topic | undefined
export function resolveTopicDraft(target: AgentTarget, store?: TopicCatalog): Topic | undefined {
  const known = target.draftId && topicById(target.draftId)
  if (known) return known
  const match = findTopics(target, store)
  if (match.ambiguous && store !== undefined) return
  if (match.topic) return match.topic
  const draftId = isDraftId(target.draftId) ? target.draftId : Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
  const topic = { ...agentStandbyTarget(target.profileId, target.draftScope, target), draftId }
  topics.set(draftId, topic)
  return topic
}

/** Catalog refresh can make formerly distinct destinations equal. Only an explicit draft identifies the user's intent. */
export function topicForNavigation(target: AgentTarget, store: HelmxExternalStore | null): Topic | undefined {
  const topic = resolveTopicDraft(target, store)
  if (topic) return topic
  store?.actions.pushNotice({ type: 'notification', level: 'warning', title: store.ttInternal('composer.standby.ambiguousTarget') })
}

export function conflictingTopic(draftId: string, target: AgentTarget, store?: TopicCatalog, proposed = EMPTY_STANDBY_DRAFT): Topic | undefined {
  const other = findTopics(target, store, proposed, draftId).topic
  if (other && !canRestoreStandbyDraft(getStandbyDraft(other.draftId))) return other
}

function changesToOccupiedEnvironment(topic: Topic, current: StandbyDraftState, next: StandbyDraftState, store: TopicCatalog) {
  return !sameEnvironment(topicEnvironment(topic, current, store), topicEnvironment(topic, next, store)) &&
    !!conflictingTopic(topic.draftId, topic, store, next)
}

/** Apply a session preset and its content together, including when a template restores the previous model. */
export function applyStandbyModelPatch(store: HelmxExternalStore | null, key: string, patch: Partial<StandbyDraftState>): boolean {
  const topic = topicById(key)
  const current = getStandbyDraft(key)
  if (topic && current.conversationId === undefined && 'model' in patch && patch.model !== current.model &&
      changesToOccupiedEnvironment(topic, current, { ...current, ...patch }, store)) {
    store?.actions.pushNotice({ type: 'notification', level: 'warning', title: store.ttInternal('composer.standby.targetOccupied') })
    return false
  }
  updateStandbyDraft(key, patch)
  return true
}

export function configureTopic(draftId: string, target: AgentTarget, store?: TopicCatalog): Topic | undefined {
  if (conflictingTopic(draftId, target, store, { ...EMPTY_STANDBY_DRAFT, model: getStandbyDraft(draftId).model })) return
  const topic = { ...target, draftId }
  topics.set(draftId, topic)
  updateStandbyDraft(draftId, { envCustomized: false, envNodeId: undefined, envCwd: undefined, error: null })
  return topic
}

export function standbyDraftKey(c: StandbyCoordinate): string {
  if (c.purpose !== undefined) return JSON.stringify([c.draftScope?.pluginId, c.draftScope?.id, c.purpose])
  return c.draftId ?? resolveTopicDraft(agentStandbyTarget(c.profileId, c.draftScope, c)).draftId
}

export const getStandbyDraft = (key: string): StandbyDraftState => standbyStore.getState().drafts.get(key) ?? EMPTY_STANDBY_DRAFT

export function updateStandbyDraft(key: string, patch: Partial<StandbyDraftState>): StandbyDraftState {
  const previous = getStandbyDraft(key)
  const next = patchComposerContent(previous, patch)
  if (next.text !== previous.text) {
    if (!patch.restored) delete next.restored
    delete next.selection
  }
  if (patch.references && !next.references.some(ref => ref.provider === CORE_WORKSPACE_REF_PROVIDER)) delete next.referenceEnvironment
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

export function clearStandbyDraft(key: string, store?: TopicCatalog): void {
  const drafts = new Map(standbyStore.getState().drafts)
  const current = drafts.get(key)
  if (!current) return
  const topic = topicById(key)
  if (store && topic && changesToOccupiedEnvironment(topic, current, EMPTY_STANDBY_DRAFT, store)) {
    const { envCustomized, envNodeId, envCwd, model } = current
    drafts.set(key, { ...EMPTY_STANDBY_DRAFT, envCustomized, envNodeId, envCwd, model })
  } else drafts.delete(key)
  setStandbyDrafts(drafts, key)
}

export const isAnchoredConversationProgressed = (
  c: Pick<ConversationSummary, 'completionSeq' | 'status' | 'pendingAskCount'>,
): boolean => c.completionSeq > 0 || c.status !== 'idle' || c.pendingAskCount > 0

export const releaseStandbyAnchor = (key: string): boolean => detachStandbyDraftsWhere((_, candidate) => candidate === key, true)

// Uploaded IDs belong to the anchored conversation, even if a drop finished during submission.
export function unanchored(draft: StandbyDraftState): StandbyDraftState {
  return patchComposerContent(draft, { conversationId: undefined, pendingRequest: undefined, submitRequestId: undefined, uploaded: [], error: null, thinkingLevelSynced: undefined })
}

function detachStandbyDraftsWhere(shouldDetach: (id: number, key: string) => boolean, explicit = false): boolean {
  const current = standbyStore.getState().drafts
  let drafts: Map<string, StandbyDraftState> | undefined
  for (const [key, draft] of current) {
    // Progress may be the result of a submission whose response was lost.
    if (!explicit && draft.pendingRequest?.kind === 'submit') continue
    if ((!explicit && draft.sending) || draft.conversationId === undefined || !shouldDetach(draft.conversationId, key)) continue
    drafts ??= new Map(current)
    if (!hasStandbyUserContent(draft)) drafts.delete(key)
    else {
      const next = unanchored(draft)
      next.sending = false
      delete next[attempt]
      drafts.set(key, next)
    }
  }
  if (drafts) setStandbyDrafts(drafts)
  return !!drafts
}

export const detachAnchoredStandbyDraft = (conversationId: number, deleted = false): boolean =>
  detachStandbyDraftsWhere((id) => id === conversationId, deleted)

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
  topics.clear()
  clearStandbyFocusRequest()
  const state = standbyStore.getState()
  standbyStore.setState({
    drafts: new Map(),
    dirtyKeys: EMPTY_STANDBY_DIRTY_KEYS,
    epoch: state.epoch + 1,
  })
}

export const currentStandbyDraftEpoch = (): number => standbyStore.getState().epoch

export const useStandbyDraft = (key: string | undefined): StandbyDraftState =>
  useSyncExternalStore(standbyStore.subscribe, () => key ? getStandbyDraft(key) : EMPTY_STANDBY_DRAFT, () => EMPTY_STANDBY_DRAFT)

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
