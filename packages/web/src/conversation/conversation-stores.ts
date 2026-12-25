/**
 * Consolidated conversation external stores, focus/insert bridges, standby draft
 * store, composer controller, session draft/history persistence, and slash prefs.
 * Pure .ts module (hooks + pure functions + TS types; Fast Refresh & SSR safe).
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import {
  isCoreNamespace, isPluginSummaryActive,
  MODEL_TIER_PREFIX,
  MODEL_THINKING_LEVELS,
  MODEL_REF_PATTERN,
  type ModelThinkingLevel,
  formatModelDisplay, type ModelDisplayResolver,
  parseModelTierRef,
  type PublicArtifactMetadata,
  type ComposerController,
  type ContextReference,
  type ConversationEntry,
  type ConversationInit,
  type ConversationSummary,
  type DraftScope,
  type HostModelsSlice,
  type Profile,
  type WhenBusy,
} from '@helmx/protocol/browser'
import { matchesPaneShortcut } from '@helmx/plugin-client'
import { resolveEffectiveThinkingLevel } from '@helmx/plugin-client/pure'
import { useIsomorphicLayoutEffect, usePersistedState, useUiStateStore, type UiStateStore } from '@helmx/ui'
import { subscribeWithSelector } from 'zustand/middleware'
import { createStore } from 'zustand/vanilla'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { SlashMenuItem } from '../lib/commands-model.js'
import { isElementVisibleInDocument } from '../lib/dom-visibility.js'
import { errorText } from '../lib/error-text.js'
import { matchesVisiblePaneShortcut, PaneShortcutContext } from '../lib/pane-shortcuts.js'
import { resolveFocusedPanel } from '../lib/panel-focus.js'
import { useHelmxExternalStore } from '../lib/store-context.js'
import type { AgentTarget } from '../lib/target-path-model.js'
import type { ActiveModal, FocusedPanel } from '../lib/types.js'
import { hasDialogOpen, type HelmxShortcutDetail } from '../shell/shortcuts-model.js'
import { isTextInputElement } from '../shell/version-watch-model.js'
import { normalizeDroppedArtifact, type DroppedArtifactDescriptor } from './composer-drag-drop.js'
import { envDraftError, normalizeNextTurnOverride, parseCompactSlashCommand, type EnvDraft, type NextTurnModelOverride, type PendingAttachment } from './composer-model.js'
import { mergeContextReferences, normalizeContextReference } from './context-references.js'
import type { TemplateSessionState } from './template-slots-model.js'
import { filterRewoundEntries, parseHelmxInputData } from './timeline-model.js'

const sameList = <T>(a: ReadonlyArray<T>, b: ReadonlyArray<T>): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i])

const firstNonEmpty = (...values: ReadonlyArray<string | undefined>): string | undefined =>
  values.find((v) => v !== undefined && v !== '')

// ============================================================================
// 1. Composer & Conversation Form Dirty Store
// ============================================================================
export interface ComposerDirtySnapshot {
  hasDraftText: boolean
  editingEntry: boolean
  hasAttachments: boolean
  hasReferences?: boolean
  busy: boolean
}
export interface ComposerDirtySummary {
  readonly anyDirty: boolean
  readonly conversationIds: ReadonlyArray<number>
  readonly hasUnscopedDirty: boolean
}

export const EMPTY_COMPOSER_DIRTY_SUMMARY: ComposerDirtySummary = {
  anyDirty: false,
  conversationIds: [],
  hasUnscopedDirty: false,
}

const dirtyReports = new Map<string, number | null>()
const composerDirty = createStore<ComposerDirtySummary>(() => EMPTY_COMPOSER_DIRTY_SUMMARY)
export const getComposerDirtySummary = composerDirty.getState
export const subscribeComposerDirty = composerDirty.subscribe

export const isComposerDirtySnapshot = (s: ComposerDirtySnapshot): boolean =>
  s.hasDraftText || s.editingEntry || s.hasAttachments || s.hasReferences === true || s.busy

function updateDirtyReport(key: string, scope: number | null | undefined): void {
  if (dirtyReports.get(key) === scope) return
  if (scope === undefined) dirtyReports.delete(key)
  else dirtyReports.set(key, scope)

  const scopes = new Set(dirtyReports.values())
  const hasUnscopedDirty = scopes.delete(null)
  const conversationIds = [...scopes].filter((id) => id !== null).sort((a, b) => a - b)
  const previous = composerDirty.getState()
  if (hasUnscopedDirty === previous.hasUnscopedDirty && sameList(conversationIds, previous.conversationIds)) return
  composerDirty.setState(dirtyReports.size > 0
    ? { anyDirty: true, conversationIds, hasUnscopedDirty }
    : EMPTY_COMPOSER_DIRTY_SUMMARY, true)
}

export function setComposerDirty(key: string, snapshot: ComposerDirtySnapshot, conversationId?: number): void {
  updateDirtyReport(`composer:${key}`, isComposerDirtySnapshot(snapshot) ? conversationId ?? null : undefined)
}

export function clearComposerDirty(key: string): void {
  updateDirtyReport(`composer:${key}`, undefined)
}

export function setConversationFormDirty(key: string, dirty: boolean, conversationId?: number): void {
  updateDirtyReport(`form:${key}`, dirty ? conversationId ?? null : undefined)
}

export function clearConversationFormDirty(key: string): void {
  updateDirtyReport(`form:${key}`, undefined)
}

// ============================================================================
// 2. Recoverable Composer Draft Store
// ============================================================================
export interface RecoverableComposerDraft {
  conversationId: number
  text: string
  templateSession?: TemplateSessionState
  entryId?: number
  attachments: PendingAttachment[]
  references?: ContextReference[]
  kind: 'failed' | 'withdrawn' | 'draft'
  modelOverride?: NextTurnModelOverride
}

const recoverableDrafts = createStore<ReadonlyMap<number, readonly RecoverableComposerDraft[]>>(() => new Map())

export const getRecoverableDraft = (conversationId: number): RecoverableComposerDraft | null =>
  recoverableDrafts.getState().get(conversationId)?.[0] ?? null

export function setRecoverableDraft(draft: RecoverableComposerDraft): void {
  const { templateSession, references, attachments, ...details } = draft
  const next = new Map(recoverableDrafts.getState())
  const recovered = {
    ...details,
    ...(templateSession !== undefined ? { templateSession: { ...templateSession, values: { ...templateSession.values } } } : {}),
    attachments: [...attachments],
    ...(references !== undefined && references.length > 0 ? { references: [...references] } : {}),
  }
  const pending = next.get(draft.conversationId) ?? []
  next.set(draft.conversationId, draft.kind === 'draft' ? [...pending, recovered] : [recovered, ...pending])
  recoverableDrafts.setState(next, true)
}

export function consumeRecoverableDraft(conversationId: number): RecoverableComposerDraft | null {
  const pending = recoverableDrafts.getState().get(conversationId)
  if (pending === undefined) return null
  const next = new Map(recoverableDrafts.getState())
  if (pending.length === 1) next.delete(conversationId)
  else next.set(conversationId, pending.slice(1))
  recoverableDrafts.setState(next, true)
  return pending[0] ?? null
}

export function clearRecoverableDraft(conversationId: number): void {
  consumeRecoverableDraft(conversationId)
}

export function resetRecoverableDrafts(): void {
  if (recoverableDrafts.getState().size > 0) recoverableDrafts.setState(new Map(), true)
}

const nullSnapshot = (): null => null

export function useRecoverableDraft(conversationId: number): RecoverableComposerDraft | null {
  const getSnapshot = useCallback(() => getRecoverableDraft(conversationId), [conversationId])
  return useSyncExternalStore(recoverableDrafts.subscribe, getSnapshot, nullSnapshot)
}

export function formatRecoverableDraftSummary(
  text: string,
  attachments: ReadonlyArray<Pick<PendingAttachment, 'name' | 'artifactId'>>,
  kind: 'failed' | 'withdrawn',
  t: WebMessageTranslator,
  references?: ReadonlyArray<Pick<ContextReference, 'label' | 'id'>>,
): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  const preview = normalized.length <= 80 ? normalized : `${normalized.slice(0, 80)}…`
  const parts: string[] = []
  for (const ref of references ?? []) {
    const label = ref.label.trim() || ref.id
    if (label !== '') parts.push(label)
  }
  for (const att of attachments) {
    const label = att.name.trim() || att.artifactId
    if (label !== '') parts.push(label)
  }
  const attachmentList = parts.join(', ')
  const failed = kind === 'failed'
  if (preview && attachmentList) return t(failed ? 'composer.send.unsentContentBoth' : 'composer.send.withdrawnContentBoth', { text: preview, attachments: attachmentList })
  if (preview) return t(failed ? 'composer.send.unsentContentText' : 'composer.send.withdrawnContentText', { text: preview })
  if (attachmentList) return t(failed ? 'composer.send.unsentContentAttachments' : 'composer.send.withdrawnContentAttachments', { attachments: attachmentList })
  return ''
}

// ============================================================================
// 3. Composer Insert Bridge
// ============================================================================
const PENDING_TTL_MS = 15_000
const MAX_PENDING_CONVERSATIONS = 16
const MAX_PENDING_PER_CONVERSATION = 12

export interface ComposerInsertAttachment {
  readonly artifactId: string
  readonly name: string
  readonly mimeType: string
  readonly size: number
  readonly sourceConversationId?: number
}
export interface ComposerInsertPayload {
  readonly conversationId: number
  readonly panel?: 'primary' | 'split'
  readonly references?: ReadonlyArray<ContextReference>
  readonly attachments?: ReadonlyArray<ComposerInsertAttachment>
  readonly insertText?: string
  readonly focus?: boolean
}
export interface NormalizedComposerInsertPayload {
  readonly conversationId: number
  readonly panel?: 'primary' | 'split'
  readonly references: ContextReference[]
  readonly attachments: DroppedArtifactDescriptor[]
  readonly insertText?: string
  readonly focus: boolean
}
export interface ComposerInsertTarget {
  readonly conversationId: number
  readonly panel: 'primary' | 'split'
  readonly isActive: () => boolean
  readonly apply: (payload: NormalizedComposerInsertPayload) => void
}

const insertTargets = new Set<ComposerInsertTarget>()
const pendingInserts = new Map<number, Array<{ readonly payload: NormalizedComposerInsertPayload; readonly expiresAt: number }>>()
let scheduledInsertFlushRaf: number | null = null

function cancelScheduledInsertFlush(): void {
  if (scheduledInsertFlushRaf !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
    window.cancelAnimationFrame(scheduledInsertFlushRaf)
  }
  scheduledInsertFlushRaf = null
}

function scheduleNextFrameInsertFlush(): void {
  if (scheduledInsertFlushRaf !== null || typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return
  scheduledInsertFlushRaf = window.requestAnimationFrame(() => {
    scheduledInsertFlushRaf = null
    flushPendingComposerInserts()
  })
}

function pruneExpiredInserts(now: number): void {
  for (const [convId, queue] of pendingInserts.entries()) {
    const fresh = queue.filter((e) => e.expiresAt > now)
    if (fresh.length === 0) pendingInserts.delete(convId)
    else if (fresh.length !== queue.length) pendingInserts.set(convId, fresh)
  }
}

export function dispatchComposerInsert(raw: ComposerInsertPayload): boolean {
  if (!Number.isSafeInteger(raw.conversationId) || raw.conversationId <= 0) return false
  const references = (raw.references ?? []).map(normalizeContextReference).filter((r): r is ContextReference => r !== null)
  const attachments = (raw.attachments ?? []).map(normalizeDroppedArtifact).filter((a): a is DroppedArtifactDescriptor => a !== null)
  const hasText = typeof raw.insertText === 'string' && raw.insertText.trim() !== ''
  if (references.length === 0 && attachments.length === 0 && !hasText) return false

  const payload: NormalizedComposerInsertPayload = {
    conversationId: raw.conversationId,
    ...(raw.panel !== undefined ? { panel: raw.panel } : {}),
    references,
    attachments,
    ...(hasText ? { insertText: raw.insertText } : {}),
    focus: raw.focus !== false,
  }
  for (const target of insertTargets) {
    if (target.conversationId === payload.conversationId && (payload.panel === undefined || target.panel === payload.panel) && target.isActive()) {
      target.apply(payload)
      return true
    }
  }
  const now = Date.now()
  pruneExpiredInserts(now)
  const next = [...(pendingInserts.get(payload.conversationId) ?? []), { payload, expiresAt: now + PENDING_TTL_MS }].slice(-MAX_PENDING_PER_CONVERSATION)
  pendingInserts.delete(payload.conversationId)
  pendingInserts.set(payload.conversationId, next)
  while (pendingInserts.size > MAX_PENDING_CONVERSATIONS) {
    const oldest = pendingInserts.keys().next().value
    if (oldest === undefined) break
    pendingInserts.delete(oldest)
  }
  for (const t of insertTargets) {
    if (t.conversationId === payload.conversationId) {
      scheduleNextFrameInsertFlush()
      break
    }
  }
  return false
}

export function consumePendingComposerInserts(conversationId: number, panel?: 'primary' | 'split'): NormalizedComposerInsertPayload[] {
  pruneExpiredInserts(Date.now())
  const queue = pendingInserts.get(conversationId)
  if (!queue?.length) return []
  const matched: NormalizedComposerInsertPayload[] = []
  const remaining: typeof queue = []
  for (const entry of queue) {
    if (panel !== undefined && entry.payload.panel !== undefined && entry.payload.panel !== panel) remaining.push(entry)
    else matched.push(entry.payload)
  }
  if (remaining.length === 0) pendingInserts.delete(conversationId)
  else pendingInserts.set(conversationId, remaining)
  return matched
}

export function flushPendingComposerInserts(conversationId?: number, panel?: 'primary' | 'split'): number {
  let delivered = 0
  for (const target of insertTargets) {
    if (conversationId !== undefined && target.conversationId !== conversationId) continue
    if (panel !== undefined && target.panel !== panel) continue
    if (!target.isActive()) continue
    for (const payload of consumePendingComposerInserts(target.conversationId, target.panel)) {
      target.apply(payload)
      delivered += 1
    }
  }
  return delivered
}

export function registerComposerInsertTarget(target: ComposerInsertTarget): () => void {
  insertTargets.add(target)
  if (target.isActive()) {
    for (const payload of consumePendingComposerInserts(target.conversationId, target.panel)) target.apply(payload)
  }
  return () => { insertTargets.delete(target) }
}

export function clearPendingComposerInserts(conversationId?: number): void {
  if (conversationId === undefined) {
    pendingInserts.clear()
    cancelScheduledInsertFlush()
  } else {
    pendingInserts.delete(conversationId)
    if (pendingInserts.size === 0) cancelScheduledInsertFlush()
  }
}

// ============================================================================
// 4. Standby Draft & Focus Store + Pure Standby Helpers
// ============================================================================
export interface StandbyLocalFile {
  key: string
  file: File
  name: string
  size: number
  mimeType: string
}
export interface StandbyUploadedAttachment {
  artifactId: string
  name: string
  size: number
  mimeType: string
}
export interface StandbyDraftState {
  text: string
  /** An untouched suggestion must not evict a user draft from the session quota. */
  uneditedPrefill?: true
  templateSession?: TemplateSessionState
  references: ContextReference[]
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

export interface StandbyFocusRequest {
  readonly seq: number
  readonly panel: 'primary' | 'split'
  readonly profileId: string
  readonly explicit: boolean
  readonly draftScope?: DraftScope
  readonly caret?: 'start' | 'end'
}

const STANDBY_FILE_MAX_BYTES = 15 * 1024 * 1024
const FORBIDDEN_META_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
export const EMPTY_STANDBY_DIRTY_KEYS: ReadonlyArray<string> = []

interface StandbyEditor {
  key: string
  panel: FocusedPanel
  embedded: boolean
  focus: () => void
}

interface StandbyStoreState {
  readonly editors: readonly (StandbyEditor & { isProviderActive: (id: string) => boolean })[]
  readonly drafts: ReadonlyMap<string, StandbyDraftState>
  readonly focus: StandbyFocusRequest | null
  readonly focusSeq: number
  readonly epoch: number
  readonly dirtyKeys: ReadonlyArray<string>
}

const standbyStore = createStore<StandbyStoreState>()(subscribeWithSelector((): StandbyStoreState => ({
  drafts: new Map<string, StandbyDraftState>(),
  editors: [],
  focus: null,
  focusSeq: 0,
  epoch: 0,
  dirtyKeys: EMPTY_STANDBY_DIRTY_KEYS,
})))

let localFileSeq = 0

const hasStandbyUserContent = (d: StandbyDraftState): boolean =>
  d.text.trim() !== '' || d.templateSession !== undefined || d.references.length > 0 || d.localFiles.length > 0

const isStandbyRecordDirty = (d: StandbyDraftState): boolean =>
  hasStandbyUserContent(d) || d.uploaded.length > 0 || d.sending || d.conversationId !== undefined

export const canRestoreStandbyDraft = (draft: StandbyDraftState): boolean =>
  draft.text === '' && !isStandbyRecordDirty(draft)

function dirtyKeysOf(drafts: ReadonlyMap<string, StandbyDraftState>): ReadonlyArray<string> {
  const keys = [...drafts.entries()].filter(([, draft]) => isStandbyRecordDirty(draft)).map(([key]) => key).sort()
  return keys.length === 0 ? EMPTY_STANDBY_DIRTY_KEYS : keys
}

function setStandbyDrafts(drafts: Map<string, StandbyDraftState>): void {
  standbyStore.setState({ drafts, dirtyKeys: dirtyKeysOf(drafts) })
}

export const subscribeStandbyDrafts = (listener: () => void): (() => void) =>
  standbyStore.subscribe((state) => state.drafts, () => listener())
const subscribeStandbyFocus = (listener: () => void): (() => void) =>
  standbyStore.subscribe((state) => state.focus, () => listener())

export function requestStandbyFocus(input: { panel: 'primary' | 'split'; profileId: string; draftScope?: DraftScope; explicit?: boolean; caret?: 'start' | 'end' }): number {
  const seq = standbyStore.getState().focusSeq + 1
  standbyStore.setState({
    focusSeq: seq,
    focus: {
      seq,
      panel: input.panel,
      profileId: input.profileId,
      explicit: input.explicit !== false,
      ...(input.draftScope && { draftScope: input.draftScope }),
      ...(input.caret !== undefined ? { caret: input.caret } : {}),
    },
  })
  return seq
}
export const getStandbyFocusRequest = (): StandbyFocusRequest | null => standbyStore.getState().focus
export function clearStandbyFocusRequest(seq?: number): void {
  const current = standbyStore.getState().focus
  if (seq === undefined || current?.seq === seq) standbyStore.setState({ focus: null })
}
export const useStandbyFocusRequest = (): StandbyFocusRequest | null =>
  useSyncExternalStore(subscribeStandbyFocus, getStandbyFocusRequest, nullSnapshot)

export function isStandbyDraftDirty(key: string): boolean {
  const draft = standbyStore.getState().drafts.get(key)
  return draft !== undefined && isStandbyRecordDirty(draft)
}

export const standbyDirtyDraftKeys = (): ReadonlyArray<string> => standbyStore.getState().dirtyKeys

export interface StandbyCoordinate extends Omit<AgentTarget, 'kind'> {
  panel: 'primary' | 'split'
}

export function standbyDraftKey(c: StandbyCoordinate): string {
  // A scoped target owns a single editor even when moved between panels.
  const normalized: StandbyCoordinate = { panel: c.draftScope ? 'primary' : c.panel, profileId: c.profileId }
  if (c.draftScope) normalized.draftScope = { pluginId: c.draftScope.pluginId, id: c.draftScope.id }
  if (c.nodeId) normalized.nodeId = c.nodeId
  if (c.cwd) normalized.cwd = c.cwd
  return JSON.stringify(normalized)
}

// A visible full page takes precedence over an embed. Activity disconnects the registration on hide.
const standbyEditorFor = (key: string) => standbyStore.getState().editors.find(entry => entry.key === key)
const subscribeEditors = (listener: () => void) => standbyStore.subscribe(state => state.editors, listener)
export function useOtherStandbyEditor({ key, panel, embedded, focus }: StandbyEditor, active: boolean): StandbyEditor | null {
  const store = useHelmxExternalStore()
  const editor = useMemo(() => ({
    key, panel, embedded, focus,
    isProviderActive: (id: string) => !!store?.getPlugins().some(p => p.id === id && isPluginSummaryActive(p)),
  }), [key, panel, embedded, focus, store])
  useIsomorphicLayoutEffect(() => {
    if (!active) return
    standbyStore.setState(({ editors }) => ({ editors: [...editors, editor].sort((a, b) =>
      Number(a.embedded) - Number(b.embedded) || Number(a.panel === 'split') - Number(b.panel === 'split')) }))
    return () => standbyStore.setState(({ editors }) => ({ editors: editors.filter(entry => entry !== editor) }))
  }, [active, editor])
  const owner = useSyncExternalStore(subscribeEditors, () => standbyEditorFor(key), () => undefined)
  return owner && owner !== editor ? owner : null
}

export const getStandbyDraft = (key: string): StandbyDraftState => standbyStore.getState().drafts.get(key) ?? EMPTY_STANDBY_DRAFT

export function updateStandbyDraft(key: string, patch: Partial<StandbyDraftState>): StandbyDraftState {
  const previous = getStandbyDraft(key)
  const next = { ...previous, ...patch }
  if (previous.uneditedPrefill && (next.text !== previous.text || next.references !== previous.references)) {
    delete next.uneditedPrefill
  }
  const drafts = new Map(standbyStore.getState().drafts)
  drafts.set(key, next)
  setStandbyDrafts(drafts)
  return next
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
  if (metaKey === '' || FORBIDDEN_META_KEYS.has(metaKey)) return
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

function patchStandbyDraftIfPresent(key: string, patch: Partial<StandbyDraftState>): void {
  if (standbyStore.getState().drafts.has(key)) updateStandbyDraft(key, patch)
}

export function clearStandbyDraft(key: string): void {
  const drafts = new Map(standbyStore.getState().drafts)
  if (!drafts.delete(key)) return
  setStandbyDrafts(drafts)
}

function detachAnchoredRecord(drafts: Map<string, StandbyDraftState>, key: string, draft: StandbyDraftState): boolean {
  if (draft.conversationId === undefined || draft.sending) return false
  if (!hasStandbyUserContent(draft)) {
    drafts.delete(key)
    return true
  }
  drafts.set(key, { ...draft, conversationId: undefined, uploaded: [], error: null, thinkingLevelSynced: undefined })
  return true
}

export const isAnchoredConversationProgressed = (
  c: Pick<ConversationSummary, 'completionSeq' | 'status' | 'pendingAskCount'>,
): boolean => c.completionSeq > 0 || c.status !== 'idle' || c.pendingAskCount > 0

export function releaseStandbyAnchor(key: string): boolean {
  const state = standbyStore.getState()
  const draft = state.drafts.get(key)
  if (draft === undefined) return false
  const drafts = new Map(state.drafts)
  if (!detachAnchoredRecord(drafts, key, draft)) return false
  setStandbyDrafts(drafts)
  return true
}

function detachStandbyDraftsWhere(shouldDetach: (conversationId: number) => boolean): boolean {
  const drafts = new Map(standbyStore.getState().drafts)
  let changed = false
  for (const [key, draft] of drafts) {
    if (draft.conversationId !== undefined && shouldDetach(draft.conversationId) && detachAnchoredRecord(drafts, key, draft)) changed = true
  }
  if (changed) setStandbyDrafts(drafts)
  return changed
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
  const state = standbyStore.getState()
  standbyStore.setState({
    drafts: new Map(),
    dirtyKeys: EMPTY_STANDBY_DIRTY_KEYS,
    focus: null,
    epoch: state.epoch + 1,
  })
}

export const currentStandbyDraftEpoch = (): number => standbyStore.getState().epoch

export function resetEnvStandbyDraft(from: string, to: string): boolean {
  const state = standbyStore.getState()
  const record = state.drafts.get(from)
  if (from !== to && state.drafts.has(to)) return false
  if (record === undefined) return true
  const drafts = new Map(state.drafts)
  drafts.set(to, { ...record, envCustomized: false, envNodeId: undefined, envCwd: undefined })
  if (from !== to) drafts.delete(from)
  setStandbyDrafts(drafts)
  return true
}

export type StandbyDraftTransferResult = 'none' | 'moved' | 'target-occupied'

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

export function isCoarseTouchViewport(matchMediaFn?: (query: string) => { matches: boolean }): boolean {
  const mm = matchMediaFn ?? (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? (q: string) => window.matchMedia(q) : undefined)
  if (mm === undefined) return false
  try { return mm('(hover: none) and (pointer: coarse)').matches === true } catch { return false }
}

export interface StandbyAutoFocusInput {
  panel: 'primary' | 'split'
  focusedPanel: FocusedPanel
  rightOpen: boolean
  rightMaximized?: boolean
  rightOverlayOpen: boolean
  activeModal: ActiveModal
  isMobile: boolean
  explicitFocus?: boolean
  textarea?: Element | null
  paneEl?: Element | null
  hasOpenDialog?: boolean
  activeElement?: Element | null
  matchMedia?: (query: string) => { matches: boolean }
}

function isEditableFocusTarget(el: Element | null): boolean {
  if (el === null) return false
  if (isTextInputElement(el)) return true
  const attr = typeof el.getAttribute === 'function' ? el.getAttribute('contenteditable') : null
  if (attr !== null) return attr.trim().toLowerCase() !== 'false'
  if ((el as Partial<HTMLElement>).isContentEditable === true) return true
  const hostAttr = typeof el.closest === 'function' ? el.closest('[contenteditable]')?.getAttribute('contenteditable') : null
  return hostAttr != null && hostAttr.trim().toLowerCase() !== 'false'
}

export function shouldAutoFocusStandbyTextarea(input: StandbyAutoFocusInput): boolean {
  const effectiveFocused = input.rightMaximized && input.rightOpen ? 'split' : input.focusedPanel
  if (input.panel !== resolveFocusedPanel(effectiveFocused, input.rightOpen)) return false
  if (input.panel === 'primary' && (input.rightMaximized || input.rightOverlayOpen)) return false
  if (input.activeModal !== null || (input.hasOpenDialog ?? hasDialogOpen())) return false
  if (!input.explicitFocus && (input.isMobile || isCoarseTouchViewport(input.matchMedia))) return false
  const activeEl = input.activeElement !== undefined ? input.activeElement : typeof document !== 'undefined' ? document.activeElement : null
  if (activeEl !== null && activeEl !== input.textarea && isElementVisibleInDocument(activeEl) && isEditableFocusTarget(activeEl)) {
    if (input.paneEl?.contains(activeEl)) return false
    if (!input.explicitFocus && input.rightOpen && typeof activeEl.closest === 'function') {
      const activePanel = activeEl.closest('[data-helmx-panel]')?.getAttribute('data-helmx-panel')
      if ((activePanel === 'primary' || activePanel === 'split') && activePanel !== input.panel) return false
    }
  }
  return true
}

export const useStandbyDraft = (key: string): StandbyDraftState =>
  useSyncExternalStore(subscribeStandbyDrafts, () => getStandbyDraft(key), () => EMPTY_STANDBY_DRAFT)

export const inheritedEnvOf = (target: { nodeId?: string; cwd?: string }): { nodeId?: string; cwd?: string } => ({
  ...(target.nodeId ? { nodeId: target.nodeId } : {}),
  ...(target.cwd ? { cwd: target.cwd } : {}),
})

/** Route coordinates survive a cleared draft. Only an explicit edit shadows them. */
export function resolveStandbyDraft(draft: StandbyDraftState, target: Pick<AgentTarget, 'nodeId' | 'cwd'>): StandbyDraftState {
  if (draft.envCustomized || (!target.nodeId && !target.cwd)) return draft
  return { ...draft, envCustomized: true, envNodeId: target.nodeId, envCwd: target.cwd }
}

export type StandbyManageAction = { kind: 'clear-draft' } | { kind: 'needs-conversation'; command: string } | null
export function standbyManageAction(payload: string): StandbyManageAction {
  const cmd = payload.trim()
  if (cmd === '/new') return { kind: 'clear-draft' }
  if (cmd === '/clear' || parseCompactSlashCommand(cmd) !== null) {
    return { kind: 'needs-conversation', command: cmd === '/clear' ? '/clear' : '/compact' }
  }
  return null
}

export const resolveStandbyEffectiveModel = (
  draftModel: string | undefined,
  profileModel: string | undefined,
  globalDefaultModel: string | undefined,
): string | undefined => firstNonEmpty(draftModel, profileModel, globalDefaultModel)

export type StandbyModelReadiness = 'ready' | 'no-usable-models' | 'no-default-model'
export function resolveStandbyModelReadiness(input: {
  readonly catalogLoaded: boolean
  readonly hasUsableModel: boolean
  readonly effectiveModel: string | undefined
  readonly nextTurnModel: string | undefined
}): StandbyModelReadiness {
  if (!input.catalogLoaded) return 'ready'
  if ((input.effectiveModel?.trim() ?? '') !== '' || (input.nextTurnModel?.trim() ?? '') !== '') return 'ready'
  return input.hasUsableModel ? 'no-default-model' : 'no-usable-models'
}

export const resolveStandbyThinkingLevel = (
  levels: ReadonlyArray<string>,
  draftLevel: string | undefined,
  perModelDefaultLevel: string | undefined,
  profileLevel: string | undefined,
  globalDefaultLevel: string | undefined,
): string => resolveEffectiveThinkingLevel(levels, firstNonEmpty(draftLevel, perModelDefaultLevel, profileLevel, globalDefaultLevel) ?? '')

export const standbyEnvError = (
  draft: Pick<StandbyDraftState, 'envCustomized' | 'envNodeId' | 'envCwd'>,
  t: WebMessageTranslator,
): string | null =>
  draft.envCustomized ? envDraftError({ nodeId: draft.envNodeId || 'local', cwd: draft.envCwd ?? '' } satisfies EnvDraft, t) : null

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
    else if (file.size > STANDBY_FILE_MAX_BYTES) rejected.push({ file, reason: t('composer.attach.tooLarge') })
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

export interface StandbyModelDefaultEnv {
  readonly nodeId?: string
  readonly cwd?: string
}

export function resolveStandbyModelDefaultEnv(
  effectiveModel: string | undefined,
  catalog: Pick<HostModelsSlice, 'models' | 'modelTiers'> | undefined,
): StandbyModelDefaultEnv | undefined {
  const ref = effectiveModel?.trim() ?? ''
  if (ref === '' || catalog === undefined) return undefined
  let nodeId: string | undefined
  let cwd: string | undefined
  if (parseModelTierRef(ref) !== undefined) {
    const tier = catalog.modelTiers?.find((item) => `${MODEL_TIER_PREFIX}/${item.id}` === ref)
    if (tier !== undefined) {
      const concrete = catalog.models.find((m) => m.id === tier.model)
      nodeId = firstNonEmpty(tier.defaultNodeId?.trim(), concrete?.defaultNodeId?.trim())
      cwd = firstNonEmpty(tier.defaultCwd?.trim(), concrete?.defaultCwd?.trim())
    }
  } else {
    const concrete = catalog.models.find((m) => m.id === ref)
    nodeId = concrete?.defaultNodeId?.trim() || undefined
    cwd = concrete?.defaultCwd?.trim() || undefined
  }
  if (nodeId === undefined && cwd === undefined) return undefined
  return { ...(nodeId !== undefined ? { nodeId } : {}), ...(cwd !== undefined ? { cwd } : {}) }
}

export interface StandbyDefaultEnv {
  nodeId: string
  cwd?: string
}

/** Single source of truth for the environment shown on the standby page and used by conversation creation. */
export function resolveStandbyDefaultEnv(
  draft: Pick<StandbyDraftState, 'envCustomized' | 'envNodeId' | 'envCwd'>,
  profile?: Pick<Profile, 'nodeId' | 'cwd'>,
  modelDefaultEnv?: StandbyModelDefaultEnv,
): StandbyDefaultEnv {
  if (draft.envCustomized) {
    const cwd = (draft.envCwd ?? '').trim()
    return { nodeId: draft.envNodeId || 'local', ...(cwd ? { cwd } : {}) }
  }
  const nodeId = modelDefaultEnv?.nodeId ?? profile?.nodeId ?? 'local'
  const cwd = modelDefaultEnv?.cwd ??
    (profile === undefined || profile.nodeId === undefined || profile.nodeId === nodeId ? profile?.cwd?.trim() || undefined : undefined)
  return { nodeId, ...(cwd ? { cwd } : {}) }
}

export function buildStandbyCreateInit(
  profileId: string,
  draft: Pick<StandbyDraftState, 'envCustomized' | 'envNodeId' | 'envCwd' | 'model'>,
  modelDefaultEnv?: StandbyModelDefaultEnv,
  profile?: Pick<Profile, 'nodeId' | 'cwd'>,
): ConversationInit {
  const envInit = resolveStandbyDefaultEnv(draft, profile, modelDefaultEnv)
  return { profileId, ...envInit, ...(draft.model ? { model: draft.model } : {}) }
}

export interface StandbySendDeps {
  isScopeAvailable: (scope: DraftScope) => boolean
  create: (init: ConversationInit) => Promise<ConversationSummary>
  patchThinkingLevel: (conversationId: number, thinkingLevel: string) => Promise<unknown>
  upload: (conversationId: number, file: File) => Promise<PublicArtifactMetadata>
  submit: (
    conversationId: number,
    payload: {
      text: string
      model?: string
      thinkingLevel?: ModelThinkingLevel
      meta?: Record<string, unknown>
      attachments?: string[]
      references?: ContextReference[]
    },
  ) => Promise<unknown>
  notifyError: (title: string, err: unknown, conversationId?: number) => void
  notifySentInBackground: (conversationId: number) => void
  navigateToConversation: (conversationId: number) => void
  isStillViewing: () => boolean
  onCreated?: (profileId: string) => void
  onSubmitted?: (submitted: { readonly conversationId: number; readonly text: string; readonly references: ContextReference[] }) => void
}
export type StandbySendResult = 'sent' | 'invalid' | 'busy' | 'failed' | 'stale'
export interface StandbySendModelPreflight {
  readonly known: boolean
  readonly baselineModel?: string
}

export async function executeStandbySend(
  coordinate: StandbyCoordinate,
  deps: StandbySendDeps,
  t: WebMessageTranslator,
  modelDefaultEnv?: StandbyModelDefaultEnv,
  modelPreflight?: StandbySendModelPreflight,
  profile?: Pick<Profile, 'nodeId' | 'cwd'>,
): Promise<StandbySendResult> {
  const { profileId, draftScope: scope } = coordinate
  const key = standbyDraftKey(coordinate)
  const record = resolveStandbyDraft(getStandbyDraft(key), coordinate)
  const payload = record.text.trim()
  const initialRefs = mergeContextReferences([], record.references).references
  if (payload === '' && record.localFiles.length === 0 && record.uploaded.length === 0 && initialRefs.length === 0) return 'invalid'
  if (record.sending) return 'busy'
  const envErr = standbyEnvError(record, t)
  if (envErr !== null) {
    deps.notifyError(t('composer.standby.fixEnvFirst'), envErr)
    return 'invalid'
  }
  if (
    record.conversationId === undefined &&
    modelPreflight?.known === true &&
    firstNonEmpty(record.model, modelPreflight.baselineModel, record.nextTurnModel?.trim()) === undefined
  ) {
    const message = t('composer.standby.noModelSelectedError')
    updateStandbyDraft(key, { error: message })
    deps.notifyError(t('composer.standby.noModelSelectedTitle'), message)
    return 'failed'
  }
  updateStandbyDraft(key, { sending: true, error: null })
  const epoch = currentStandbyDraftEpoch()
  const stale = (): boolean => epoch !== currentStandbyDraftEpoch()
  let conversationId = record.conversationId
  // Keep the live getter even if the editor moves or closes during an upload.
  const editor = standbyEditorFor(key)
  const checkProviders = (draft: StandbyDraftState, references: readonly ContextReference[]): void => {
    const missing = editor && references.find(ref => !isCoreNamespace(ref.provider) && !editor.isProviderActive(ref.provider))
    if (missing) throw new Error(t('conv.attachment.targetUnavailable', { target: `${missing.label} · ${missing.provider}` }))
    if (!scope) return
    if (!deps.isScopeAvailable(scope)) throw new Error(`${t('shell.nav.targetNotReady')} · ${scope.pluginId}`)
    if (draft.inputMeta && Object.hasOwn(draft.inputMeta, scope.pluginId)) {
      throw new Error(`${t('shell.nav.invalidTarget')} · draftScope / inputMeta conflict (${scope.pluginId})`)
    }
  }
  try {
    checkProviders(record, initialRefs)
    if (conversationId === undefined) {
      const created = await deps.create(buildStandbyCreateInit(profileId, record, modelDefaultEnv, profile))
      if (stale()) return 'stale'
      conversationId = created.id
      updateStandbyDraft(key, { conversationId })
      deps.onCreated?.(created.profileId)
    }
    if (record.thinkingLevel && !record.thinkingLevelSynced) {
      await deps.patchThinkingLevel(conversationId, record.thinkingLevel)
      if (stale()) return 'stale'
      updateStandbyDraft(key, { thinkingLevelSynced: true })
    }
    for (const local of record.localFiles) {
      const meta = await deps.upload(conversationId, local.file)
      if (stale()) return 'stale'
      const current = getStandbyDraft(key)
      updateStandbyDraft(key, {
        localFiles: current.localFiles.filter((i) => i.key !== local.key),
        uploaded: [...current.uploaded, { artifactId: meta.id, name: meta.name, size: meta.size, mimeType: meta.mimeType }],
      })
    }
    const latest = getStandbyDraft(key)
    const attachments = latest.uploaded.map((i) => i.artifactId)
    const references = mergeContextReferences([], latest.references).references
    const nextTurnModel = latest.nextTurnModel?.trim()
    const nextTurnThinkingLevel = MODEL_THINKING_LEVELS.find(level => level === latest.nextTurnThinkingLevel?.trim())
    // Creation and uploads can outlive the plugin that owns this draft.
    checkProviders(latest, references)
    const meta = scope ? { ...latest.inputMeta, [scope.pluginId]: { scopeId: scope.id } } : latest.inputMeta
    await deps.submit(conversationId, {
      text: payload,
      ...(nextTurnModel ? { model: nextTurnModel } : {}),
      ...(nextTurnThinkingLevel ? { thinkingLevel: nextTurnThinkingLevel } : {}),
      ...(meta && Object.keys(meta).length > 0 ? { meta } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(references.length > 0 ? { references } : {}),
    })
    if (stale()) return 'stale'
    clearStandbyDraft(key)
    deps.onSubmitted?.({ conversationId, text: payload, references })
    if (deps.isStillViewing()) deps.navigateToConversation(conversationId)
    else deps.notifySentInBackground(conversationId)
    return 'sent'
  } catch (err) {
    if (stale()) return 'stale'
    patchStandbyDraftIfPresent(key, { error: errorText(err) })
    deps.notifyError(t(conversationId !== undefined ? 'composer.standby.sendFailedRetryTitle' : 'composer.standby.createFailedTitle'), err, conversationId)
    return 'failed'
  } finally {
    if (!stale()) patchStandbyDraftIfPresent(key, { sending: false })
  }
}

export interface StandbyProfileOption {
  profileId: string
  label: string
  remoteNodeId: string | null
  cwd?: string
  boundModel?: string
  boundModelShort?: string
  tags: ReadonlyArray<string>
}

export function buildStandbyProfileOptions(
  candidates: ReadonlyArray<{ profileId: string; label: string }>,
  profiles: ReadonlyArray<Profile>,
  displayModel: ModelDisplayResolver = formatModelDisplay,
): StandbyProfileOption[] {
  const byId = new Map(profiles.map((p) => [p.id, p] as const))
  return candidates.map((c) => {
    const p = byId.get(c.profileId)
    const cwd = p?.cwd?.trim() || undefined
    const boundModel = p?.model?.trim() || undefined
    const boundModelShort = displayModel(boundModel).name
    return {
      profileId: c.profileId,
      label: c.label,
      remoteNodeId: p?.nodeId && p.nodeId !== 'local' ? p.nodeId : null,
      ...(cwd ? { cwd } : {}),
      ...(boundModel ? { boundModel } : {}),
      ...(boundModelShort ? { boundModelShort } : {}),
      tags: p?.tags ?? [],
    }
  })
}

export function filterStandbyProfileOptions(options: ReadonlyArray<StandbyProfileOption>, query: string): StandbyProfileOption[] {
  const q = query.trim().toLowerCase()
  if (q === '') return [...options]
  return options.filter((o) =>
    [o.label, o.profileId, o.remoteNodeId, o.cwd, o.boundModel, o.boundModelShort, ...o.tags].some((v) => v != null && v.toLowerCase().includes(q)),
  )
}

export function formatStandbyProfileMeta(o: Pick<StandbyProfileOption, 'profileId' | 'label' | 'cwd' | 'boundModelShort'>): string {
  const parts: string[] = []
  if (o.label.trim().toLowerCase() !== o.profileId.trim().toLowerCase()) parts.push(o.profileId)
  if (o.cwd) parts.push(o.cwd)
  if (o.boundModelShort) parts.push(o.boundModelShort)
  return parts.join(' · ')
}

export const stepStandbyProfileIndex = (current: number, length: number, delta: 1 | -1): number =>
  length <= 0 ? -1 : current < 0 || current >= length ? (delta > 0 ? 0 : length - 1) : (current + delta + length) % length

export function initialStandbyProfileActiveIndex(
  options: ReadonlyArray<Pick<StandbyProfileOption, 'profileId'>>,
  currentProfileId: string | undefined,
  query: string,
): number {
  if (options.length === 0) return -1
  if (query.trim() !== '') return 0
  const idx = options.findIndex((o) => o.profileId === currentProfileId)
  return idx >= 0 ? idx : 0
}

// ============================================================================
// 5. Composer Controller & Focus Helpers
// ============================================================================
const focusRequestListeners = new WeakMap<object, () => void>()

export function registerComposerFocusRequestListener(ref: object, listener: (() => void) | null): void {
  if (listener === null) focusRequestListeners.delete(ref)
  else focusRequestListeners.set(ref, listener)
}

export function focusWithCaret(el: HTMLTextAreaElement, caret: number): void {
  try { el.focus() } catch { /* ignore when unmounted */ }
  requestAnimationFrame(() => {
    if (!el.isConnected) return
    const active = el.ownerDocument.activeElement
    if (active !== null && active !== el && active !== el.ownerDocument.body && active !== el.ownerDocument.documentElement) return
    el.focus()
    el.setSelectionRange(caret, caret)
  })
}

export function focusComposerInput(ref: { current: HTMLTextAreaElement | null }, pos?: 'start' | 'end'): boolean {
  focusRequestListeners.get(ref)?.()
  const el = ref.current
  if (el === null || !el.isConnected || el.disabled) return false
  try { el.focus({ preventScroll: true }) } catch { return false }
  if (pos !== undefined) {
    const caret = pos === 'end' ? el.value.length : 0
    el.setSelectionRange(caret, caret)
  }
  return true
}

export function focusComposerInputWithCaret(ref: { current: HTMLTextAreaElement | null }, caret: number): void {
  focusRequestListeners.get(ref)?.()
  if (ref.current !== null) focusWithCaret(ref.current, caret)
}

export interface FocusComposerShortcutTarget {
  readonly focusFirstSlot: () => void
  readonly getRootElement?: () => HTMLElement | null
}
export interface FocusComposerShortcutOptions {
  textareaRef: { current: HTMLTextAreaElement | null }
  templateComposerRef?: { current: FocusComposerShortcutTarget | null }
  panel?: 'primary' | 'split'
  staged?: boolean
}

export function useFocusComposerShortcut({ textareaRef, templateComposerRef, panel = 'primary', staged = true }: FocusComposerShortcutOptions): void {
  const paneId = useContext(PaneShortcutContext)
  useEffect(() => {
    if (!staged || typeof window === 'undefined') return
    const onShortcut = (event: Event): void => {
      const detail = (event as CustomEvent<Partial<HelmxShortcutDetail> | undefined>).detail
      if (event.defaultPrevented || detail?.action !== 'focus-composer') return
      const el = textareaRef.current
      if (el !== null && el.isConnected && !el.disabled) {
        if (!matchesVisiblePaneShortcut(el, detail, panel, paneId)) return
        el.focus({ preventScroll: true })
        if (el.ownerDocument.activeElement === el) event.preventDefault()
        return
      }
      const handle = templateComposerRef?.current ?? null
      if (handle === null) return
      const rootEl = handle.getRootElement?.() ?? null
      if (rootEl !== null ? !matchesVisiblePaneShortcut(rootEl, detail, panel, paneId) : !matchesPaneShortcut(null, detail, panel, paneId)) return
      handle.focusFirstSlot()
      if (rootEl?.contains(rootEl.ownerDocument.activeElement)) event.preventDefault()
    }
    window.addEventListener('helmx:shortcut', onShortcut)
    return () => window.removeEventListener('helmx:shortcut', onShortcut)
  }, [textareaRef, templateComposerRef, panel, paneId, staged])
}

export interface ComposerControllerBindings {
  text: string
  readDraft?: () => string
  attachments: ReadonlyArray<{ artifactId: string; name: string; size: number; mimeType: string }>
  sending: boolean
  textareaRef: { current: HTMLTextAreaElement | null }
  setDraftState: (text: string) => void
  insertTextState: (fragment: string) => void
  submitDraft: (whenBusy?: WhenBusy) => Promise<void>
  submitExplicitText: (text: string, whenBusy?: WhenBusy) => Promise<void>
}

export function useComposerController(bindings: ComposerControllerBindings): ComposerController {
  const explicitInFlightRef = useRef(false)
  const latest = useRef(bindings)
  latest.current = bindings

  const setDraft = useCallback((text: string) => {
    latest.current.setDraftState(text)
    focusComposerInputWithCaret(latest.current.textareaRef, text.length)
  }, [])
  const insertText = useCallback((fragment: string) => { latest.current.insertTextState(fragment) }, [])
  const submit = useCallback((text?: string, options?: { whenBusy?: WhenBusy }) => {
    if (text === undefined) return latest.current.submitDraft(options?.whenBusy)
    if (explicitInFlightRef.current) return Promise.reject(new Error('composer_busy'))
    explicitInFlightRef.current = true
    return latest.current.submitExplicitText(text, options?.whenBusy).finally(() => { explicitInFlightRef.current = false })
  }, [])

  return useMemo<ComposerController>(
    () => ({
      get draft() { return latest.current.readDraft?.() ?? latest.current.text },
      get attachments() {
        return latest.current.attachments.map((a) => ({ id: a.artifactId, name: a.name, mimeType: a.mimeType, size: a.size }))
      },
      get sending() { return latest.current.sending },
      setDraft,
      insertText,
      submit,
    }),
    [setDraft, insertText, submit],
  )
}

// ============================================================================
// 6. Session Draft Persistence & Input History
// ============================================================================
export const COMPOSER_DRAFT_KEY = 'composer-draft' as const
export const COMPOSER_INPUT_HISTORY_KEY = 'composer-input-history' as const
export const MAX_INPUT_HISTORY_ITEMS = 25
export const MAX_HISTORY_TEXT_CHARS = 4000
export const MAX_PERSISTED_DRAFT_CHARS = 16_000

const SENSITIVE_PATTERNS: ReadonlyArray<RegExp> = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/i,
  /(?<![A-Za-z0-9_])(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key)\s*[:=]\s*['"]?[^\s'"]{6,}/i,
]

export const containsSensitiveCredentialPattern = (text: string): boolean =>
  text.trim() !== '' && SENSITIVE_PATTERNS.some((p) => p.test(text))

export interface PersistedSessionDraft {
  readonly text: string
  readonly references: ContextReference[]
  readonly updatedAt: number
  readonly modelOverride?: NextTurnModelOverride
}
export interface InputHistoryItem {
  readonly id: string
  readonly text: string
  readonly references?: ContextReference[]
  readonly createdAt?: number
  readonly source: 'session' | 'timeline'
}

export const conversationDraftScopeKey = (conversationId: number): string => `conv:${conversationId}`
export const standbyDraftScopeKey = (draftKey: string): string => `standby:${draftKey}`

export function parsePersistedSessionDraft(raw: unknown): PersistedSessionDraft | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const rawText = typeof obj['text'] === 'string' ? obj['text'] : ''
  if (containsSensitiveCredentialPattern(rawText)) return null
  const text = rawText.slice(0, MAX_PERSISTED_DRAFT_CHARS)
  const references = mergeContextReferences([], (Array.isArray(obj['references']) ? obj['references'] : []) as ContextReference[]).references
  const rawModel = obj['modelOverride']
  let modelOverride: NextTurnModelOverride | undefined
  if (rawModel !== null && typeof rawModel === 'object' && !Array.isArray(rawModel)) {
    const fields = rawModel as Record<string, unknown>
    const model = fields['model']
    const thinkingLevel = MODEL_THINKING_LEVELS.find((level) => level === fields['thinkingLevel'])
    modelOverride = normalizeNextTurnOverride({
      model: typeof model === 'string' && MODEL_REF_PATTERN.test(model) ? model : undefined,
      thinkingLevel,
      modelScope: fields['modelScope'] === 'session' ? 'session' : undefined,
    })
  }
  if (text.trim() === '' && references.length === 0 && modelOverride === undefined) return null
  const updatedAt = typeof obj['updatedAt'] === 'number' && Number.isFinite(obj['updatedAt']) && obj['updatedAt'] > 0 ? obj['updatedAt'] : Date.now()
  return { text, references, updatedAt, ...(modelOverride === undefined ? {} : { modelOverride }) }
}

export function parsePersistedInputHistory(raw: unknown): InputHistoryItem[] {
  if (!Array.isArray(raw)) return []
  const out: InputHistoryItem[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (out.length >= MAX_INPUT_HISTORY_ITEMS) break
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const obj = entry as Record<string, unknown>
    if (typeof obj['text'] !== 'string') continue
    const text = obj['text'].slice(0, MAX_HISTORY_TEXT_CHARS)
    const trimmed = text.trim()
    if (trimmed === '' || seen.has(trimmed) || containsSensitiveCredentialPattern(text)) continue
    seen.add(trimmed)
    const references = mergeContextReferences([], (Array.isArray(obj['references']) ? obj['references'] : []) as ContextReference[]).references
    const createdAt = typeof obj['createdAt'] === 'number' && Number.isFinite(obj['createdAt']) ? obj['createdAt'] : undefined
    out.push({
      id: typeof obj['id'] === 'string' && obj['id'] !== '' ? obj['id'] : `s:${out.length}`,
      text,
      ...(references.length > 0 ? { references } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      source: 'session',
    })
  }
  return out
}

export function pushSessionInputHistory(
  existing: ReadonlyArray<InputHistoryItem>,
  text: string,
  references?: ReadonlyArray<ContextReference>,
  now: number = Date.now(),
): InputHistoryItem[] {
  const trimmed = text.trim()
  if (trimmed === '' || containsSensitiveCredentialPattern(text)) return [...existing]
  const validRefs = references?.length ? mergeContextReferences([], references).references : []
  const nextItem: InputHistoryItem = {
    id: `s:${now}`,
    text: text.slice(0, MAX_HISTORY_TEXT_CHARS),
    ...(validRefs.length > 0 ? { references: validRefs } : {}),
    createdAt: now,
    source: 'session',
  }
  return [nextItem, ...existing.filter((i) => i.text.trim() !== trimmed)].slice(0, MAX_INPUT_HISTORY_ITEMS)
}

export function buildMergedInputHistory(
  sessionHistory: ReadonlyArray<InputHistoryItem>,
  entries?: ReadonlyArray<ConversationEntry>,
  query = '',
): InputHistoryItem[] {
  const seen = new Set<string>()
  const merged: InputHistoryItem[] = []
  for (const item of sessionHistory) {
    const key = item.text.trim()
    if (key === '' || seen.has(key)) continue
    seen.add(key)
    merged.push(item)
  }
  if (entries?.length) {
    const active = filterRewoundEntries(entries)
    for (let i = active.length - 1; i >= 0 && merged.length < MAX_INPUT_HISTORY_ITEMS; i -= 1) {
      const entry = active[i]!
      if (entry.kind !== 'helmx.input') continue
      const parsed = parseHelmxInputData(entry.data)
      if (!parsed || parsed.origin !== 'human' || containsSensitiveCredentialPattern(parsed.text)) continue
      const key = parsed.text.trim()
      if (key === '' || seen.has(key)) continue
      seen.add(key)
      const validRefs = parsed.references?.length ? mergeContextReferences([], parsed.references).references : []
      const ts = parsed.createdAt ?? (typeof entry.createdAt === 'number' ? entry.createdAt : undefined)
      merged.push({
        id: `t:${entry.id}`,
        text: parsed.text.slice(0, MAX_HISTORY_TEXT_CHARS),
        ...(validRefs.length > 0 ? { references: validRefs } : {}),
        ...(ts !== undefined ? { createdAt: ts } : {}),
        source: 'timeline',
      })
    }
  }
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return merged
  return merged.filter((item) => {
    const lower = item.text.toLowerCase()
    return tokens.every((tok) => lower.includes(tok))
  })
}

export function recallComposerHistory(
  draft: { text: string; references: ContextReference[] },
  recalledText: string,
  recalledReferences: ReadonlyArray<ContextReference> | undefined,
  mode: 'replace' | 'append',
): { text: string; references: ContextReference[]; templateSession: undefined } {
  const append = mode === 'append'
  const text = append && draft.text.trim() !== '' ? `${draft.text.trimEnd()}\n\n${recalledText}` : recalledText
  const baseRefs = append ? draft.references : []
  const references = recalledReferences?.length ? mergeContextReferences(baseRefs, recalledReferences).references : baseRefs
  return { text, references, templateSession: undefined }
}

const EMPTY_HISTORY: InputHistoryItem[] = []
const SESSION_DRAFT_OPTIONS = { tier: 'session', parse: (value: unknown) => parsePersistedSessionDraft(value) ?? undefined } as const
const SESSION_HISTORY_OPTIONS = { tier: 'session', parse: parsePersistedInputHistory } as const
const draftAddress = (scopeKey: string) => ({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey })

export const readSavedComposerDraft = (store: UiStateStore | null, scopeKey: string): PersistedSessionDraft | null =>
  scopeKey ? store?.get(draftAddress(scopeKey), null, SESSION_DRAFT_OPTIONS) ?? null : null

export function useComposerDraftPersistence() {
  const store = useUiStateStore()
  return useMemo(() => {
    const clearSavedDraft = (scopeKey: string): void => {
      if (scopeKey) store?.clear(draftAddress(scopeKey), SESSION_DRAFT_OPTIONS)
    }
    return {
      clearSavedDraft,
      readSavedDraft: (scopeKey: string) => readSavedComposerDraft(store, scopeKey),
      writeSavedDraft(scopeKey: string, draft: { text: string; references: ReadonlyArray<ContextReference>; modelOverride?: NextTurnModelOverride }): void {
        if (!store || !scopeKey) return
        const saved = parsePersistedSessionDraft({ ...draft, updatedAt: Date.now() })
        if (saved === null) clearSavedDraft(scopeKey)
        else store.set(draftAddress(scopeKey), saved, { tier: 'session', debounceMs: 250 })
      },
      recordInputHistory(scopeKey: string, text: string, references?: ReadonlyArray<ContextReference>): void {
        if (!store || !scopeKey || text.trim() === '' || containsSensitiveCredentialPattern(text)) return
        const address = { owner: 'host', key: COMPOSER_INPUT_HISTORY_KEY, scopeKey }
        const existing = store.get(address, EMPTY_HISTORY, SESSION_HISTORY_OPTIONS)
        store.set(address, pushSessionInputHistory(existing, text, references), SESSION_HISTORY_OPTIONS)
      },
    }
  }, [store])
}

export function useComposerInputHistory(scopeKey: string): InputHistoryItem[] {
  const [history] = usePersistedState(COMPOSER_INPUT_HISTORY_KEY, EMPTY_HISTORY, { ...SESSION_HISTORY_OPTIONS, scopeKey, owner: 'host' })
  return history
}

// ============================================================================
// 7. Slash Menu Preferences & Fuzzy Partitioning
// ============================================================================
export const COMPOSER_SLASH_FAVORITES_KEY = 'composer-slash-favorites' as const
export const COMPOSER_SLASH_RECENT_KEY = 'composer-slash-recent' as const
export const COMPOSER_PINNED_ACTIONS_KEY = 'composer-pinned-actions' as const
export const MAX_SLASH_FAVORITES = 24
export const MAX_SLASH_RECENT = 8
export const MAX_PINNED_ACTIONS = 8

export interface SlashMenuPrefs {
  readonly favoriteIds: ReadonlyArray<string>
  readonly recentIds: ReadonlyArray<string>
}
export type SlashSectionKind = 'favorites' | 'recent' | 'all'
export interface SlashMenuSection<T extends SlashMenuItem = SlashMenuItem> {
  readonly kind: SlashSectionKind
  readonly items: T[]
}

export function parseSlashIdList(raw: unknown, max: number): string[] {
  if (!Array.isArray(raw)) return []
  const cap = Math.max(0, Math.trunc(max))
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw) {
    if (out.length >= cap) break
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (trimmed === '' || trimmed.length > 256 || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

export function toggleSlashId(list: ReadonlyArray<string>, id: string, max: number): string[] {
  const trimmed = id.trim()
  if (trimmed === '') return [...list]
  return list.includes(trimmed) ? list.filter((i) => i !== trimmed) : [trimmed, ...list].slice(0, max)
}

export function pushRecentSlashId(list: ReadonlyArray<string>, id: string, max: number = MAX_SLASH_RECENT): string[] {
  const trimmed = id.trim()
  return trimmed === '' ? [...list] : [trimmed, ...list.filter((i) => i !== trimmed)].slice(0, max)
}

function isSubsequence(haystack: string, needle: string): boolean {
  let pos = 0
  for (let i = 0; i < needle.length; i += 1) {
    const idx = haystack.indexOf(needle[i]!, pos)
    if (idx === -1) return false
    pos = idx + 1
  }
  return true
}

function scoreSlashToken(item: SlashMenuItem, token: string): number {
  const label = item.label.toLowerCase()
  const id = item.id.toLowerCase()
  const labelClean = label.startsWith('/') ? label.slice(1) : label
  const idClean = id.startsWith('/') ? id.slice(1) : id
  const search = item.searchText?.toLowerCase() ?? ''
  const hint = item.hint?.toLowerCase() ?? ''
  if (labelClean.startsWith(token) || idClean.startsWith(token) || label.startsWith(token)) return 400
  if (label.includes(token) || id.includes(token) || (search !== '' && search.includes(token))) return 300
  if (hint !== '' && hint.includes(token)) return 200
  if (isSubsequence(labelClean, token) || isSubsequence(idClean, token) || (search !== '' && isSubsequence(search, token))) return 100
  return 0
}

export function fuzzyScoreSlashItem(
  item: SlashMenuItem,
  query: string,
  favoriteSet?: ReadonlySet<string>,
  recentRank?: ReadonlyMap<string, number>,
): number {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return 1
  let minScore = Infinity
  let totalScore = 0
  for (const tok of tokens) {
    const s = scoreSlashToken(item, tok)
    if (s === 0) return 0
    if (s < minScore) minScore = s
    totalScore += s
  }
  const recentIdx = recentRank?.get(item.id)
  const boost = (favoriteSet?.has(item.id) ? 30 : 0) + (recentIdx !== undefined ? Math.max(1, 15 - recentIdx) : 0)
  return minScore + Math.floor(totalScore / (tokens.length * 10)) + boost
}

export function partitionSlashMenuItems<T extends SlashMenuItem>(
  items: ReadonlyArray<T>,
  query: string,
  prefs: SlashMenuPrefs,
): { sections: SlashMenuSection<T>[]; flat: T[] } {
  const normalized = query.trim()
  const favSet = new Set(prefs.favoriteIds)
  const recentRank = new Map(prefs.recentIds.map((id, i) => [id, i] as const))
  if (normalized !== '') {
    const flat = items
      .map((item, index) => ({ item, score: fuzzyScoreSlashItem(item, normalized, favSet, recentRank), index }))
      .filter((e) => e.score > 0)
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .map((e) => e.item)
    return { sections: flat.length > 0 ? [{ kind: 'all', items: flat }] : [], flat }
  }
  if (prefs.favoriteIds.length === 0 && prefs.recentIds.length === 0) {
    const all = [...items]
    return { sections: all.length > 0 ? [{ kind: 'all', items: all }] : [], flat: all }
  }
  const byId = new Map(items.map((item) => [item.id, item] as const))
  const used = new Set<string>()
  const pick = (ids: ReadonlyArray<string>): T[] => {
    const list: T[] = []
    for (const id of ids) {
      const hit = byId.get(id)
      if (hit !== undefined && !used.has(id)) {
        used.add(id)
        list.push(hit)
      }
    }
    return list
  }
  const favorites = pick(prefs.favoriteIds)
  const recent = pick(prefs.recentIds)
  const rest = items.filter((item) => !used.has(item.id))
  const sections: SlashMenuSection<T>[] = []
  if (favorites.length > 0) sections.push({ kind: 'favorites', items: favorites })
  if (recent.length > 0) sections.push({ kind: 'recent', items: recent })
  if (rest.length > 0) sections.push({ kind: 'all', items: rest })
  return { sections, flat: [...favorites, ...recent, ...rest] }
}

export function resolvePinnedQuickActions<T extends SlashMenuItem>(
  items: ReadonlyArray<T>,
  pinnedIds: ReadonlyArray<string>,
): T[] {
  if (pinnedIds.length === 0 || items.length === 0) return []
  const byId = new Map(items.map((item) => [item.id, item] as const))
  const seen = new Set<string>()
  const out: T[] = []
  for (const id of pinnedIds) {
    if (seen.has(id)) continue
    const item = byId.get(id)
    if (item !== undefined) {
      seen.add(id)
      out.push(item)
    }
  }
  return out
}

export interface UseComposerSlashPrefsResult {
  readonly favoriteIds: string[]
  readonly recentIds: string[]
  readonly pinnedIds: string[]
  readonly toggleFavorite: (id: string) => void
  readonly recordRecent: (id: string) => void
  readonly togglePinned: (id: string) => void
  readonly unpin: (id: string) => void
}

const EMPTY_IDS: string[] = []

export function useComposerSlashPrefs(): UseComposerSlashPrefsResult {
  const parseFav = useCallback((raw: unknown) => parseSlashIdList(raw, MAX_SLASH_FAVORITES), [])
  const parseRec = useCallback((raw: unknown) => parseSlashIdList(raw, MAX_SLASH_RECENT), [])
  const parsePin = useCallback((raw: unknown) => parseSlashIdList(raw, MAX_PINNED_ACTIONS), [])
  const [favoriteIds, setFavoriteIds] = usePersistedState<string[]>(COMPOSER_SLASH_FAVORITES_KEY, EMPTY_IDS, { tier: 'local', parse: parseFav })
  const [recentIds, setRecentIds] = usePersistedState<string[]>(COMPOSER_SLASH_RECENT_KEY, EMPTY_IDS, { tier: 'local', parse: parseRec })
  const [pinnedIds, setPinnedIds] = usePersistedState<string[]>(COMPOSER_PINNED_ACTIONS_KEY, EMPTY_IDS, { tier: 'local', parse: parsePin })
  const toggleFavorite = useCallback((id: string) => setFavoriteIds((p) => toggleSlashId(p, id, MAX_SLASH_FAVORITES)), [setFavoriteIds])
  const recordRecent = useCallback((id: string) => setRecentIds((p) => pushRecentSlashId(p, id, MAX_SLASH_RECENT)), [setRecentIds])
  const togglePinned = useCallback((id: string) => setPinnedIds((p) => toggleSlashId(p, id, MAX_PINNED_ACTIONS)), [setPinnedIds])
  const unpin = useCallback((id: string) => setPinnedIds((p) => p.filter((i) => i !== id)), [setPinnedIds])
  return useMemo(
    () => ({ favoriteIds, recentIds, pinnedIds, toggleFavorite, recordRecent, togglePinned, unpin }),
    [favoriteIds, recentIds, pinnedIds, toggleFavorite, recordRecent, togglePinned, unpin],
  )
}
