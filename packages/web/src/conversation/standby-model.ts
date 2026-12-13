/**
 * Agent standby pane pure logic and draft storage (pure .ts + single useSyncExternalStore binding).
 */
import { useSyncExternalStore } from 'react'
import {
  MODEL_TIER_PREFIX,
  formatModelShortName,
  parseModelTierRef,
  type ArtifactMetadata,
  type ContextReference,
  type ConversationInit,
  type ConversationSummary,
  type HostModelsSlice,
  type Profile,
} from '@helmx/protocol/browser'
import { resolveEffectiveThinkingLevel } from '@helmx/plugin-client/pure'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { isElementVisibleInDocument } from '../lib/dom-visibility.js'
import { errorText } from '../lib/error-text.js'
import { resolveFocusedPanel } from '../lib/panel-focus.js'
import type { ActiveModal, FocusedPanel } from '../lib/types.js'
import { hasDialogOpen } from '../shell/shortcuts-model.js'
import { isTextInputElement } from '../shell/version-watch-model.js'
import { envDraftError, parseCompactSlashCommand, type EnvDraft } from './composer-model.js'
import { mergeContextReferences } from './context-references.js'
import type { TemplateSessionState } from './template-slots-model.js'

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

const STANDBY_FILE_MAX_BYTES = 15 * 1024 * 1024
const FORBIDDEN_META_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const COARSE_TOUCH_MEDIA_QUERY = '(hover: none) and (pointer: coarse)'

const firstNonEmpty = (...values: ReadonlyArray<string | undefined>): string | undefined =>
  values.find((v) => v !== undefined && v !== '')

function isReadableFileLike(file: unknown): file is File {
  if (file === null || typeof file !== 'object' || typeof Blob === 'undefined' || !(file instanceof Blob)) return false
  const c = file as Partial<Blob> & { name?: unknown }
  return typeof c.arrayBuffer === 'function' && typeof c.size === 'number' && typeof c.name === 'string'
}

export interface StandbyFocusRequest {
  readonly seq: number
  readonly panel: 'primary' | 'split'
  readonly profileId: string
  readonly explicit: boolean
  readonly caret?: 'start' | 'end'
}

type DraftListener = () => void

const drafts = new Map<string, StandbyDraftState>()
const listeners = new Set<DraftListener>()
const focusListeners = new Set<DraftListener>()
let pendingStandbyFocus: StandbyFocusRequest | null = null
let standbyFocusSeq = 0
let localFileSeq = 0
export const EMPTY_STANDBY_DIRTY_KEYS: ReadonlyArray<string> = []
let dirtyKeysCache: ReadonlyArray<string> = EMPTY_STANDBY_DIRTY_KEYS
let draftEpoch = 0

function notifyFocusListeners(): void {
  for (const listener of focusListeners) listener()
}

function subscribeStandbyFocus(listener: DraftListener): () => void {
  focusListeners.add(listener)
  return () => focusListeners.delete(listener)
}

export function requestStandbyFocus(input: {
  panel: 'primary' | 'split'
  profileId: string
  explicit?: boolean
  caret?: 'start' | 'end'
}): number {
  standbyFocusSeq += 1
  pendingStandbyFocus = {
    seq: standbyFocusSeq,
    panel: input.panel,
    profileId: input.profileId,
    explicit: input.explicit !== false,
    ...(input.caret !== undefined ? { caret: input.caret } : {}),
  }
  notifyFocusListeners()
  return standbyFocusSeq
}

export const getStandbyFocusRequest = (): StandbyFocusRequest | null => pendingStandbyFocus

export function clearStandbyFocusRequest(seq?: number): void {
  if (pendingStandbyFocus === null || (seq !== undefined && pendingStandbyFocus.seq !== seq)) return
  pendingStandbyFocus = null
  notifyFocusListeners()
}

export function useStandbyFocusRequest(): StandbyFocusRequest | null {
  return useSyncExternalStore(subscribeStandbyFocus, getStandbyFocusRequest, () => null)
}

function isStandbyDraftDirtyRecord(draft: StandbyDraftState): boolean {
  return (
    draft.text.trim() !== '' ||
    draft.templateSession !== undefined ||
    draft.references.length > 0 ||
    draft.localFiles.length > 0 ||
    draft.uploaded.length > 0 ||
    draft.sending ||
    draft.conversationId !== undefined
  )
}

export function isStandbyDraftDirty(key: string): boolean {
  const draft = drafts.get(key)
  return draft !== undefined && isStandbyDraftDirtyRecord(draft)
}

function notifyListeners(): void {
  const keys: string[] = []
  for (const [key, draft] of drafts.entries()) {
    if (isStandbyDraftDirtyRecord(draft)) keys.push(key)
  }
  keys.sort()
  if (keys.length !== dirtyKeysCache.length || !keys.every((k, i) => k === dirtyKeysCache[i])) {
    dirtyKeysCache = keys.length === 0 ? EMPTY_STANDBY_DIRTY_KEYS : keys
  }
  for (const listener of listeners) listener()
}

export function subscribeStandbyDrafts(listener: DraftListener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export const standbyDirtyDraftKeys = (): ReadonlyArray<string> => dirtyKeysCache

export interface StandbyCoordinate {
  panel: 'primary' | 'split'
  profileId: string
  nodeId?: string
  cwd?: string
}

export function standbyDraftKey(coordinate: StandbyCoordinate): string {
  const normalized: Record<string, string> = { panel: coordinate.panel, profileId: coordinate.profileId }
  if (coordinate.nodeId) normalized.nodeId = coordinate.nodeId
  if (coordinate.cwd) normalized.cwd = coordinate.cwd
  return JSON.stringify(normalized)
}

export const getStandbyDraft = (key: string): StandbyDraftState => drafts.get(key) ?? EMPTY_STANDBY_DRAFT

export function updateStandbyDraft(key: string, patch: Partial<StandbyDraftState>): StandbyDraftState {
  const next: StandbyDraftState = { ...getStandbyDraft(key), ...patch }
  drafts.set(key, next)
  notifyListeners()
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
  const current = drafts.get(key)
  if (current === undefined) return
  drafts.set(key, { ...current, ...patch })
  notifyListeners()
}

export function clearStandbyDraft(key: string): void {
  if (drafts.delete(key)) notifyListeners()
}

/** Whether a standby draft still holds user-authored content worth keeping after releasing a stale conversation anchor. */
function hasPreservableStandbyContent(draft: StandbyDraftState): boolean {
  return (
    draft.text.trim() !== '' ||
    draft.templateSession !== undefined ||
    draft.references.length > 0 ||
    draft.localFiles.length > 0
  )
}

function detachAnchoredRecord(key: string, draft: StandbyDraftState): boolean {
  if (draft.conversationId === undefined || draft.sending) return false
  if (!hasPreservableStandbyContent(draft)) {
    drafts.delete(key)
    return true
  }
  drafts.set(key, {
    ...draft,
    conversationId: undefined,
    uploaded: [],
    error: null,
    thinkingLevelSynced: undefined,
  })
  return true
}

/** Whether an anchored conversation has already progressed beyond an unsent empty standby shell. */
export function isAnchoredConversationProgressed(
  conversation: Pick<ConversationSummary, 'completionSeq' | 'status' | 'pendingAskCount'>,
): boolean {
  return (
    conversation.completionSeq > 0 ||
    conversation.status !== 'idle' ||
    conversation.pendingAskCount > 0
  )
}

/** Release a standby draft's conversation anchor (keeps typed text/local files/references; clears empty shell). */
export function releaseStandbyAnchor(key: string): boolean {
  const draft = drafts.get(key)
  if (draft === undefined) return false
  const changed = detachAnchoredRecord(key, draft)
  if (changed) notifyListeners()
  return changed
}

/** Detach any non-sending standby draft anchored to a deleted or already-progressed conversation. */
export function detachAnchoredStandbyDraft(conversationId: number): boolean {
  let changed = false
  for (const [key, draft] of [...drafts.entries()]) {
    if (draft.conversationId !== conversationId) continue
    if (detachAnchoredRecord(key, draft)) changed = true
  }
  if (changed) notifyListeners()
  return changed
}

/** Reconcile anchored standby drafts against an authoritative conversation snapshot (detach deleted or progressed anchors). */
export function reconcileAnchoredStandbyDrafts(
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'completionSeq' | 'status' | 'pendingAskCount'>>,
): boolean {
  const byId = new Map(conversations.map((conv) => [conv.id, conv] as const))
  let changed = false
  for (const [key, draft] of [...drafts.entries()]) {
    if (draft.conversationId === undefined || draft.sending) continue
    const summary = byId.get(draft.conversationId)
    if (summary === undefined || isAnchoredConversationProgressed(summary)) {
      if (detachAnchoredRecord(key, draft)) changed = true
    }
  }
  if (changed) notifyListeners()
  return changed
}

export function resetStandbyDrafts(): void {
  draftEpoch++
  drafts.clear()
  clearStandbyFocusRequest()
  notifyListeners()
}

export const currentStandbyDraftEpoch = (): number => draftEpoch

export function resetEnvStandbyDraft(from: string, to: string): boolean {
  const record = drafts.get(from)
  if (record === undefined || (from !== to && drafts.has(to))) return false
  drafts.set(to, { ...record, envCustomized: false, envNodeId: undefined, envCwd: undefined })
  if (from !== to) drafts.delete(from)
  notifyListeners()
  return true
}

export type StandbyDraftTransferResult = 'none' | 'moved' | 'target-occupied'

export function transferStandbyDraftOnProfileSwitch(fromKey: string, toKey: string): StandbyDraftTransferResult {
  if (fromKey === toKey) return 'none'
  const from = drafts.get(fromKey)
  if (from === undefined || from.sending || from.conversationId !== undefined) return 'none'
  const hasTransferableMeta = from.inputMeta !== undefined && Object.keys(from.inputMeta).length > 0
  if (
    from.text.trim() === '' &&
    from.templateSession === undefined &&
    from.references.length === 0 &&
    from.localFiles.length === 0 &&
    !hasTransferableMeta
  ) {
    return 'none'
  }
  const target = drafts.get(toKey)
  if (target !== undefined && isStandbyDraftDirtyRecord(target)) return 'target-occupied'
  drafts.set(toKey, {
    ...EMPTY_STANDBY_DRAFT,
    text: from.text,
    ...(from.templateSession !== undefined ? { templateSession: from.templateSession } : {}),
    references: from.references,
    localFiles: from.localFiles,
    inputMeta: hasTransferableMeta ? from.inputMeta : undefined,
  })
  drafts.delete(fromKey)
  notifyListeners()
  return 'moved'
}

export function isCoarseTouchViewport(matchMediaFn?: (query: string) => { matches: boolean }): boolean {
  const mm =
    matchMediaFn ??
    (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? (q: string) => window.matchMedia(q) : undefined)
  if (mm === undefined) return false
  try {
    return mm(COARSE_TOUCH_MEDIA_QUERY).matches === true
  } catch {
    return false
  }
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
  return hostAttr !== null && hostAttr !== undefined && hostAttr.trim().toLowerCase() !== 'false'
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

export function useStandbyDraft(key: string): StandbyDraftState {
  return useSyncExternalStore(subscribeStandbyDrafts, () => getStandbyDraft(key), () => EMPTY_STANDBY_DRAFT)
}

export function inheritedEnvOf(target: { nodeId?: string; cwd?: string }): { nodeId?: string; cwd?: string } {
  return { ...(target.nodeId ? { nodeId: target.nodeId } : {}), ...(target.cwd ? { cwd: target.cwd } : {}) }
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

export function resolveStandbyEffectiveModel(
  draftModel: string | undefined,
  profileModel: string | undefined,
  globalDefaultModel: string | undefined,
): string | undefined {
  return firstNonEmpty(draftModel, profileModel, globalDefaultModel)
}

export type StandbyModelReadiness = 'ready' | 'no-usable-models' | 'no-default-model'

export function resolveStandbyModelReadiness(input: {
  readonly catalogLoaded: boolean
  readonly hasUsableModel: boolean
  readonly effectiveModel: string | undefined
  readonly nextTurnModel: string | undefined
}): StandbyModelReadiness {
  if (!input.catalogLoaded) return 'ready'
  const hasConfiguredModel =
    (input.effectiveModel !== undefined && input.effectiveModel.trim() !== '') ||
    (input.nextTurnModel !== undefined && input.nextTurnModel.trim() !== '')
  if (hasConfiguredModel) return 'ready'
  return input.hasUsableModel ? 'no-default-model' : 'no-usable-models'
}

export function resolveStandbyThinkingLevel(
  levels: ReadonlyArray<string>,
  draftLevel: string | undefined,
  perModelDefaultLevel: string | undefined,
  profileLevel: string | undefined,
  globalDefaultLevel: string | undefined,
): string {
  return resolveEffectiveThinkingLevel(levels, firstNonEmpty(draftLevel, perModelDefaultLevel, profileLevel, globalDefaultLevel) ?? '')
}

export function standbyEnvError(
  draft: Pick<StandbyDraftState, 'envCustomized' | 'envNodeId' | 'envCwd'>,
  t: WebMessageTranslator,
): string | null {
  return draft.envCustomized ? envDraftError({ nodeId: draft.envNodeId || 'local', cwd: draft.envCwd ?? '' } satisfies EnvDraft, t) : null
}

export function admitStandbyFiles(
  draft: Pick<StandbyDraftState, 'localFiles'>,
  files: ReadonlyArray<File>,
  t: WebMessageTranslator,
): { draft: Pick<StandbyDraftState, 'localFiles'>; accepted: File[]; rejected: Array<{ file: File; reason: string }> } {
  const next = [...draft.localFiles]
  const accepted: File[] = []
  const rejected: Array<{ file: File; reason: string }> = []
  for (const file of files) {
    if (!isReadableFileLike(file)) {
      rejected.push({ file, reason: t('composer.attach.unsupportedSource') })
    } else if (file.size > STANDBY_FILE_MAX_BYTES) {
      rejected.push({ file, reason: t('composer.attach.tooLarge') })
    } else {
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
  return {
    ...(nodeId !== undefined ? { nodeId } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  }
}

export function buildStandbyCreateInit(
  profileId: string,
  draft: Pick<StandbyDraftState, 'envCustomized' | 'envNodeId' | 'envCwd' | 'model'>,
  modelDefaultEnv?: StandbyModelDefaultEnv,
): ConversationInit {
  const envInit = draft.envCustomized
    ? { nodeId: draft.envNodeId || 'local', cwd: (draft.envCwd ?? '').trim() }
    : modelDefaultEnv !== undefined
      ? {
          ...(modelDefaultEnv.nodeId !== undefined ? { nodeId: modelDefaultEnv.nodeId } : {}),
          ...(modelDefaultEnv.cwd !== undefined ? { cwd: modelDefaultEnv.cwd } : {}),
        }
      : {}
  return {
    profileId,
    ...envInit,
    ...(draft.model ? { model: draft.model } : {}),
  }
}

export interface StandbySendDeps {
  create: (init: ConversationInit) => Promise<ConversationSummary>
  patchThinkingLevel: (conversationId: number, thinkingLevel: string) => Promise<unknown>
  upload: (conversationId: number, file: File) => Promise<ArtifactMetadata>
  submit: (
    conversationId: number,
    payload: {
      text: string
      origin: 'human'
      model?: string
      thinkingLevel?: string
      meta?: Record<string, unknown>
      attachments?: string[]
      references?: ContextReference[]
    },
  ) => Promise<unknown>
  notifyError: (title: string, err: unknown, conversationId?: number) => void
  notifySentInBackground: (conversationId: number) => void
  navigateToConversation: (conversationId: number) => void
  isStillViewing: () => boolean
  /** Invoked only after `submit` succeeds and the standby send is still fresh (not stale). */
  onSubmitted?: (submitted: {
    readonly conversationId: number
    readonly text: string
    readonly references: ContextReference[]
  }) => void
}

export type StandbySendResult = 'sent' | 'invalid' | 'busy' | 'failed' | 'stale'

export interface StandbySendModelPreflight {
  readonly known: boolean
  readonly baselineModel?: string
}

export async function executeStandbySend(
  key: string,
  profileId: string,
  deps: StandbySendDeps,
  t: WebMessageTranslator,
  modelDefaultEnv?: StandbyModelDefaultEnv,
  modelPreflight?: StandbySendModelPreflight,
): Promise<StandbySendResult> {
  const record = getStandbyDraft(key)
  const payload = record.text.trim()
  const initialRefs = mergeContextReferences([], record.references).references
  if (payload === '' && record.localFiles.length === 0 && record.uploaded.length === 0 && initialRefs.length === 0) return 'invalid'
  if (record.sending) return 'busy'
  const envError = standbyEnvError(record, t)
  if (envError !== null) {
    deps.notifyError(t('composer.standby.fixEnvFirst'), envError)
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
  try {
    if (conversationId === undefined) {
      const created = await deps.create(buildStandbyCreateInit(profileId, record, modelDefaultEnv))
      if (stale()) return 'stale'
      conversationId = created.id
      updateStandbyDraft(key, { conversationId })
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
        localFiles: current.localFiles.filter((item) => item.key !== local.key),
        uploaded: [...current.uploaded, { artifactId: meta.id, name: meta.name, size: meta.size, mimeType: meta.mimeType }],
      })
    }
    const latest = getStandbyDraft(key)
    const attachments = latest.uploaded.map((item) => item.artifactId)
    const references = mergeContextReferences([], latest.references).references
    const nextTurnModel = latest.nextTurnModel?.trim()
    const nextTurnThinkingLevel = latest.nextTurnThinkingLevel?.trim()
    await deps.submit(conversationId, {
      text: payload,
      origin: 'human',
      ...(nextTurnModel ? { model: nextTurnModel } : {}),
      ...(nextTurnThinkingLevel ? { thinkingLevel: nextTurnThinkingLevel } : {}),
      ...(latest.inputMeta && Object.keys(latest.inputMeta).length > 0 ? { meta: { ...latest.inputMeta } } : {}),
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
    deps.notifyError(
      t(conversationId !== undefined ? 'composer.standby.sendFailedRetryTitle' : 'composer.standby.createFailedTitle'),
      err,
      conversationId,
    )
    return 'failed'
  } finally {
    if (!stale()) patchStandbyDraftIfPresent(key, { sending: false })
  }
}

export const STANDBY_PROFILE_SEARCH_THRESHOLD = 5

export interface StandbyProfileOption {
  profileId: string
  label: string
  remoteNodeId: string | null
  cwd?: string
  boundModel?: string
  boundModelShort?: string
  tags: ReadonlyArray<string>
}

export function formatStandbyBoundModelShort(model: string | undefined): string | undefined {
  return formatModelShortName(model) || undefined
}

export function buildStandbyProfileOptions(
  candidates: ReadonlyArray<{ profileId: string; label: string; primaryConversation: { nodeId?: string } | null }>,
  profiles: ReadonlyArray<Profile>,
): StandbyProfileOption[] {
  const profileById = new Map(profiles.map((p) => [p.id, p] as const))
  return candidates.map((candidate) => {
    const profile = profileById.get(candidate.profileId)
    const rawNodeId = profile?.nodeId && profile.nodeId !== 'local' ? profile.nodeId : candidate.primaryConversation?.nodeId
    const remoteNodeId = rawNodeId && rawNodeId !== 'local' ? rawNodeId : null
    const cwd = profile?.cwd?.trim() || undefined
    const boundModel = profile?.model?.trim() || undefined
    const boundModelShort = formatStandbyBoundModelShort(boundModel)
    return {
      profileId: candidate.profileId,
      label: candidate.label,
      remoteNodeId,
      ...(cwd ? { cwd } : {}),
      ...(boundModel ? { boundModel } : {}),
      ...(boundModelShort ? { boundModelShort } : {}),
      tags: profile?.tags ?? [],
    }
  })
}

export function filterStandbyProfileOptions(options: ReadonlyArray<StandbyProfileOption>, query: string): StandbyProfileOption[] {
  const q = query.trim().toLowerCase()
  if (q === '') return [...options]
  return options.filter(
    (opt) =>
      [opt.label, opt.profileId, opt.remoteNodeId, opt.cwd, opt.boundModel, opt.boundModelShort, ...opt.tags].some(
        (v) => v != null && v.toLowerCase().includes(q),
      ),
  )
}

export function formatStandbyProfileMeta(
  option: Pick<StandbyProfileOption, 'profileId' | 'label' | 'cwd' | 'boundModelShort'>,
): string {
  const parts: string[] = []
  if (option.label.trim().toLowerCase() !== option.profileId.trim().toLowerCase()) parts.push(option.profileId)
  if (option.cwd) parts.push(option.cwd)
  if (option.boundModelShort) parts.push(option.boundModelShort)
  return parts.join(' · ')
}

export function stepStandbyProfileIndex(current: number, length: number, delta: 1 | -1): number {
  if (length <= 0) return -1
  if (current < 0 || current >= length) return delta > 0 ? 0 : length - 1
  return (current + delta + length) % length
}

export function initialStandbyProfileActiveIndex(
  options: ReadonlyArray<Pick<StandbyProfileOption, 'profileId'>>,
  currentProfileId: string,
  query: string,
): number {
  if (options.length === 0) return -1
  if (query.trim() !== '') return 0
  const idx = options.findIndex((opt) => opt.profileId === currentProfileId)
  return idx >= 0 ? idx : 0
}
