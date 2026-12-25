import {
  openTab,
  reorderTab,
  type TabStripState,
} from '@helmx/ui'
import { screenDocumentQuery } from './screen-document-key.js'
import { agentSlot } from './target-path-model.js'
import { normalizeTabMru } from './tab-mru.js'
import {
  isPrototypeParamKey,
  isSameResolvedTarget,
  SCREEN_PARAM_KEY_PATTERN,
  type ResolvedTarget,
} from './types.js'

export const DEFAULT_WORKBENCH_TAB = 'artifacts'
export const MAX_RIGHT_STAGE_TABS = 12
export const MAX_RIGHT_STAGE_KEEPALIVE_FRAMES = 6
export const DEFAULT_RIGHT_STAGE_CONVERSATION_WINDOW_LIMIT = 8
export const MAX_REMEMBERED_TAB_RIGHT_STAGES = 40

export type RightStageTabMode = 'pinned' | 'preview'

export interface RightStageScreenCatalogEntry {
  readonly pluginId: string
  readonly spec: {
    readonly id?: string
    readonly workspaceTabs?: {
      readonly keyParams: readonly string[]
      readonly requiredKeyParams?: readonly string[]
      readonly titleParam?: string
      readonly itemIcon?: string
    }
  }
}
export type RightStageScreenCatalog = ReadonlyArray<RightStageScreenCatalogEntry>

export type RightStageScreenFrame = Extract<ResolvedTarget, { kind: 'screen' }> & {
  /** Derived from `ScreenSpec.workspaceTabs.keyParams`; docs become independent right-stage tabs. */
  readonly rightStageKey?: string
}

export type RightStageTarget = Exclude<ResolvedTarget, { kind: 'group' }>

export type RightStageFrame =
  /** `entryId` mirrors the primary conversation anchor (`?right=c/<id>?entry=<id>`): applied once into `highlightedEntry` on open. */
  | { kind: 'conversation'; conversationId: number; entryId?: number }
  | { kind: 'workbench'; conversationId?: number; tab: string; params?: Record<string, string> }
  | { kind: 'file'; conversationId: number; path: string; startLine?: number; endLine?: number }
  | { kind: 'artifact'; artifactId: string; conversationId?: number }
  | RightStageScreenFrame
  | Exclude<RightStageTarget, { kind: 'conversation' | 'screen' }>

export interface RightStageState {
  tabs: readonly RightStageFrame[]
  activeKey: string
  mru: readonly string[]
  previewKey?: string
}

export const EMPTY_RIGHT_STAGE: RightStageState = { tabs: [], activeKey: '', mru: [] }

export interface RememberedTabRightStage {
  readonly stage: RightStageState
  readonly collapsed: boolean
  readonly maximized: boolean
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const posInt = (v: number | undefined): number | undefined =>
  v !== undefined && Number.isSafeInteger(v) && v > 0 ? v : undefined
const strArrEq = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i])

export const isValidRightTabToken = (raw: string): boolean => raw !== '' && !CONTROL_CHAR_RE.test(raw)

export function normalizeWorkbenchTab(tab: string | undefined): string {
  const trimmed = tab?.trim() ?? ''
  return trimmed !== '' && isValidRightTabToken(trimmed) ? trimmed : DEFAULT_WORKBENCH_TAB
}

export function normalizeRightFrameParams(raw: Readonly<Record<string, unknown>> | undefined): Record<string, string> | undefined {
  if (!raw) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (SCREEN_PARAM_KEY_PATTERN.test(k) && !isPrototypeParamKey(k) && typeof v === 'string' && v !== '') out[k] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export const rightFrameParamsEqual = (a?: Record<string, string>, b?: Record<string, string>): boolean => {
  const ka = a ? Object.keys(a) : []
  const kb = b ? Object.keys(b) : []
  return ka.length === kb.length && ka.every((k) => a![k] === b?.[k])
}

export function normalizeRightStageFrame(frame: RightStageFrame): RightStageFrame {
  if (frame.kind === 'conversation') {
    const entryId = posInt(frame.entryId)
    return { kind: 'conversation', conversationId: frame.conversationId, ...(entryId !== undefined ? { entryId } : {}) }
  }
  if (frame.kind === 'workbench') {
    const conversationId = posInt(frame.conversationId)
    const params = normalizeRightFrameParams(frame.params)
    return {
      kind: 'workbench',
      ...(conversationId !== undefined ? { conversationId } : {}),
      tab: normalizeWorkbenchTab(frame.tab),
      ...(params ? { params } : {}),
    }
  }
  if (frame.kind === 'file') {
    const startLine = posInt(frame.startLine)
    const rawEnd = posInt(frame.endLine)
    const endLine = startLine !== undefined && rawEnd !== undefined && rawEnd >= startLine ? rawEnd : undefined
    return {
      kind: 'file',
      conversationId: frame.conversationId,
      path: frame.path.trim(),
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    }
  }
  if (frame.kind === 'artifact') {
    const conversationId = posInt(frame.conversationId)
    return { kind: 'artifact', artifactId: frame.artifactId.trim(), ...(conversationId !== undefined ? { conversationId } : {}) }
  }
  return frame
}

function screenKeyWithQuery(frame: RightStageScreenFrame, query?: string): string | undefined {
  return query === undefined ? undefined : `views:${frame.pluginId}/${frame.screenId}?${query}`
}

function screenRightStageDocKey(frame: RightStageScreenFrame, screens: RightStageScreenCatalog | undefined): string | undefined {
  const spec = screens?.find(({ pluginId, spec }) => pluginId === frame.pluginId && spec.id === frame.screenId)?.spec.workspaceTabs
  return screenKeyWithQuery(frame, screenDocumentQuery(frame, spec))
}

export function provisionalRightStageFrame(frame: RightStageFrame): RightStageFrame {
  if (frame.kind !== 'screen' || !frame.params || frame.rightStageKey !== undefined) return frame
  const rightStageKey = screenKeyWithQuery(frame, screenDocumentQuery(frame, { keyParams: Object.keys(frame.params) }))
  return rightStageKey === undefined ? frame : { ...frame, rightStageKey }
}

/** Attach/refresh the derived doc key on a right-stage screen frame (no-op for non-doc frames). */
export function annotateRightStageFrame<T extends RightStageFrame>(
  frame: T,
  screens: RightStageScreenCatalog | undefined,
): T {
  if (frame.kind !== 'screen' || screens === undefined) return frame
  const baseFrame: Extract<RightStageFrame, { kind: 'screen' }> = {
    kind: 'screen', pluginId: frame.pluginId, screenId: frame.screenId,
    ...(frame.params !== undefined ? { params: frame.params } : {}),
  }
  const docKey = screenRightStageDocKey(baseFrame, screens)
  if (frame.rightStageKey === docKey) return frame
  return (docKey === undefined ? baseFrame : { ...baseFrame, rightStageKey: docKey }) as T
}

export function rightStageFrameKey(frame: RightStageFrame): string {
  switch (frame.kind) {
    case 'conversation': return `c:${frame.conversationId}`
    case 'workbench': return `wb:${frame.conversationId ?? 'primary'}:${normalizeWorkbenchTab(frame.tab)}`
    case 'file': return `file:${frame.conversationId}:${frame.path.trim()}`
    case 'artifact': return `artifact:${frame.artifactId.trim()}`
    case 'agent': return `a:${agentSlot(frame)}`
    case 'screen': return frame.rightStageKey ?? `views:${frame.pluginId}/${frame.screenId}`
    case 'overview': return 'overview'
    default: return `settings:${frame.kind}`
  }
}

export function rekeyRightStageDocFrames(
  stage: RightStageState,
  screens: RightStageScreenCatalog | undefined,
): { stage: RightStageState; rekeyed: Map<string, string> } {
  const rekeyed = new Map<string, string>()
  if (!screens || screens.length === 0 || stage.tabs.length === 0) return { stage, rekeyed }
  const byKey = new Map<string, RightStageFrame>()
  for (const frame of stage.tabs) {
    const oldKey = rightStageFrameKey(frame)
    const next = annotateRightStageFrame(frame, screens)
    const nextKey = rightStageFrameKey(next)
    if (nextKey !== oldKey) rekeyed.set(oldKey, nextKey)
    if (!byKey.has(nextKey) || oldKey === stage.activeKey) byKey.set(nextKey, next)
  }
  if (rekeyed.size === 0) return { stage, rekeyed }
  const remap = (key: string): string => rekeyed.get(key) ?? key
  const keys = new Set(byKey.keys())
  const mru = normalizeTabMru(stage.mru.map(remap), keys, keys)
  const active = remap(stage.activeKey)
  const preview = stage.previewKey === undefined ? undefined : remap(stage.previewKey)
  return { stage: makeState([...byKey.values()], keys.has(active) ? active : mru[0]!, mru, preview), rekeyed }
}

export const isSameRightStageFrameIdentity = (a: RightStageFrame, b: RightStageFrame): boolean =>
  rightStageFrameKey(a) === rightStageFrameKey(b)

export function isSameRightStageFrame(a: RightStageFrame, b: RightStageFrame): boolean {
  if (!isSameRightStageFrameIdentity(a, b)) return false
  const na = normalizeRightStageFrame(a)
  const nb = normalizeRightStageFrame(b)
  // Same frame identity but a different entry anchor is a different location (the hash carries `?entry=`).
  if (na.kind === 'conversation' && nb.kind === 'conversation') return na.entryId === nb.entryId
  if (na.kind === 'workbench' && nb.kind === 'workbench') {
    return na.conversationId === nb.conversationId && na.tab === nb.tab && rightFrameParamsEqual(na.params, nb.params)
  }
  if (na.kind === 'file' && nb.kind === 'file') {
    return na.conversationId === nb.conversationId && na.path === nb.path && na.startLine === nb.startLine && na.endLine === nb.endLine
  }
  if (na.kind === 'artifact' && nb.kind === 'artifact') {
    return na.artifactId === nb.artifactId && na.conversationId === nb.conversationId
  }
  return isSameResolvedTarget(na as ResolvedTarget, nb as ResolvedTarget)
}

export function isSameRightStageState(a: RightStageState, b: RightStageState): boolean {
  if (a === b) return true
  return (
    a.activeKey === b.activeKey &&
    a.previewKey === b.previewKey &&
    a.tabs.length === b.tabs.length &&
    a.tabs.every((t, i) => isSameRightStageFrame(t, b.tabs[i]!)) &&
    strArrEq(a.mru, b.mru)
  )
}

function touchMru(mru: readonly string[], tabs: readonly RightStageFrame[], promoteKey?: string): string[] {
  const valid = new Set(tabs.map(rightStageFrameKey))
  return normalizeTabMru([promoteKey, ...mru], valid, valid)
}

function makeState(
  tabs: readonly RightStageFrame[],
  activeKey: string,
  mru: readonly string[],
  previewKey?: string,
): RightStageState {
  return tabs.length === 0
    ? EMPTY_RIGHT_STAGE
    : { tabs, activeKey, mru, ...(previewKey !== undefined ? { previewKey } : {}) }
}

function toStrip(stage: RightStageState): TabStripState {
  return {
    ...stage,
    tabs: stage.tabs.map((frame) => {
      const key = rightStageFrameKey(frame)
      return { key, label: key, preview: stage.previewKey === key }
    }),
  }
}

function capRightStage(stage: RightStageState, protectedKeys: readonly string[]): RightStageState {
  let excess = stage.tabs.length - MAX_RIGHT_STAGE_TABS
  if (excess <= 0) return stage
  const evicted = new Set<string>()
  for (const key of [...stage.mru].reverse()) {
    if (key === stage.activeKey || protectedKeys.includes(key)) continue
    evicted.add(key)
    if (--excess === 0) break
  }
  return evicted.size === 0 ? stage : closeRightStageTabSet(stage, evicted)
}

export function normalizeRightStageState(stage: RightStageState): RightStageState {
  if (stage.tabs.length === 0) return EMPTY_RIGHT_STAGE
  const byKey = new Map<string, RightStageFrame>()
  for (const f of stage.tabs) {
    const n = normalizeRightStageFrame(f)
    const k = rightStageFrameKey(n)
    if (!byKey.has(k)) byKey.set(k, n)
  }
  const tabs = [...byKey.values()]
  const activeKey = byKey.has(stage.activeKey) ? stage.activeKey : (stage.mru.find((k) => byKey.has(k)) ?? rightStageFrameKey(tabs[0]!))
  const previewKey = stage.previewKey !== undefined && byKey.has(stage.previewKey) ? stage.previewKey : undefined
  return capRightStage(makeState(tabs, activeKey, touchMru(stage.mru, tabs, activeKey), previewKey), [])
}

/**
 * Entry anchors are one-shot highlights bound to the live location (URL), never to a tab's remembered or persisted
 * companion right stage: dropping them here keeps tab switching / scene restore from replaying a consumed highlight.
 * Frame keys, active key and MRU are identity-based and therefore untouched.
 */
export function withoutRightStageEntryAnchors(stage: RightStageState): RightStageState {
  if (!stage.tabs.some((f) => f.kind === 'conversation' && f.entryId !== undefined)) return stage
  return { ...stage, tabs: stage.tabs.map((f) => (f.kind === 'conversation' ? { kind: 'conversation' as const, conversationId: f.conversationId } : f)) }
}

export function openRightStageTab(
  stage: RightStageState,
  frame: RightStageFrame,
  opts?: { mode?: RightStageTabMode; protectedKeys?: readonly string[] },
): RightStageState {
  const normalized = normalizeRightStageFrame(frame)
  const key = rightStageFrameKey(normalized)
  const mode: RightStageTabMode = opts?.mode ?? 'pinned'
  const protectedKeys = opts?.protectedKeys ?? []
  const base = stage.previewKey && protectedKeys.includes(stage.previewKey) ? pinRightStageTab(stage, stage.previewKey) : stage
  const updated = openTab(toStrip(base), { key, label: key }, { mode })
  const framesByKey = new Map(stage.tabs.map((item) => [rightStageFrameKey(item), item]))
  framesByKey.set(key, normalized)
  const tabs = updated.tabs.map((item) => framesByKey.get(item.key)!)
  const previewKey = updated.tabs.find((item) => item.preview)?.key
  const next = capRightStage(makeState(tabs, key, touchMru(updated.mru, tabs, key), previewKey), protectedKeys)
  return isSameRightStageState(stage, next) ? stage : next
}

export function activateRightStageTab(stage: RightStageState, key: string): RightStageState {
  if (!stage.tabs.some((frame) => rightStageFrameKey(frame) === key)) return stage
  const mru = touchMru(stage.mru, stage.tabs, key)
  return key === stage.activeKey && strArrEq(stage.mru, mru) ? stage : { ...stage, activeKey: key, mru }
}

export function pinRightStageTab(stage: RightStageState, key: string): RightStageState {
  return stage.previewKey !== key ? stage : makeState(stage.tabs, stage.activeKey, stage.mru)
}

export function reorderRightStageTab(stage: RightStageState, fromKey: string, toIndex: number): RightStageState {
  const strip = toStrip(stage)
  const updated = reorderTab(strip, fromKey, toIndex)
  if (updated === strip) return stage
  const framesByKey = new Map(stage.tabs.map((frame) => [rightStageFrameKey(frame), frame]))
  return { ...stage, tabs: updated.tabs.map((tab) => framesByKey.get(tab.key)!) }
}

function pickSurvivingActiveKey(
  prevTabs: readonly RightStageFrame[],
  nextTabs: readonly RightStageFrame[],
  prevActiveKey: string,
  prevMru: readonly string[],
  surviving: ReadonlySet<string>,
  fallbackActiveKey?: string,
): string {
  if (surviving.has(prevActiveKey)) return prevActiveKey
  if (fallbackActiveKey !== undefined && surviving.has(fallbackActiveKey)) return fallbackActiveKey
  const mruHit = prevMru.find((k) => k !== prevActiveKey && surviving.has(k))
  if (mruHit !== undefined) return mruHit
  const idx = prevTabs.findIndex((t) => rightStageFrameKey(t) === prevActiveKey)
  if (idx !== -1) {
    for (let i = idx - 1; i >= 0; i -= 1) { const k = rightStageFrameKey(prevTabs[i]!); if (surviving.has(k)) return k }
    for (let i = idx + 1; i < prevTabs.length; i += 1) { const k = rightStageFrameKey(prevTabs[i]!); if (surviving.has(k)) return k }
  }
  return rightStageFrameKey(nextTabs[0]!)
}

export function pruneRightStageFrames(
  stage: RightStageState,
  shouldPrune: (frame: RightStageFrame) => boolean,
  fallbackActiveKey?: string,
): RightStageState {
  const tabs = stage.tabs.filter((frame) => !shouldPrune(frame))
  if (tabs.length === stage.tabs.length) return stage
  if (tabs.length === 0) return EMPTY_RIGHT_STAGE
  const surviving = new Set(tabs.map(rightStageFrameKey))
  const activeKey = pickSurvivingActiveKey(stage.tabs, tabs, stage.activeKey, stage.mru, surviving, fallbackActiveKey)
  const previewKey = stage.previewKey !== undefined && surviving.has(stage.previewKey) ? stage.previewKey : undefined
  return makeState(tabs, activeKey, touchMru(stage.mru, tabs, activeKey !== stage.activeKey ? activeKey : undefined), previewKey)
}

export const closeRightStageTab = (stage: RightStageState, key: string): RightStageState =>
  pruneRightStageFrames(stage, (frame) => rightStageFrameKey(frame) === key)

// Settlement uses the original request's keys when an asynchronous guard confirms.
export const closeRightStageTabSet = (stage: RightStageState, keys: ReadonlySet<string>, fallbackActiveKey?: string): RightStageState =>
  pruneRightStageFrames(stage, (frame) => keys.has(rightStageFrameKey(frame)), fallbackActiveKey)

export function replaceRightStageTab(
  stage: RightStageState,
  fromKey: string,
  frame: RightStageFrame,
  opts?: { mode?: RightStageTabMode },
): RightStageState {
  const normalized = normalizeRightStageFrame(frame)
  const nextKey = rightStageFrameKey(normalized)
  const fromIdx = stage.tabs.findIndex((t) => rightStageFrameKey(t) === fromKey)
  if (fromIdx === -1) return openRightStageTab(stage, normalized, opts)
  if (fromKey === nextKey) {
    const nextPreview = stage.previewKey === fromKey && opts?.mode === 'pinned' ? undefined : stage.previewKey
    const nextTabs = stage.tabs.slice()
    nextTabs[fromIdx] = normalized
    const next = makeState(nextTabs, nextKey, touchMru(stage.mru, nextTabs, nextKey), nextPreview)
    return isSameRightStageState(stage, next) ? stage : next
  }
  const existingNextIdx = stage.tabs.findIndex((t) => rightStageFrameKey(t) === nextKey)
  if (existingNextIdx === -1) {
    const nextTabs = stage.tabs.slice()
    nextTabs[fromIdx] = normalized
    const nextPreview = stage.previewKey === fromKey ? (opts?.mode === 'pinned' ? undefined : nextKey) : stage.previewKey
    return makeState(nextTabs, nextKey, touchMru(stage.mru, nextTabs, nextKey), nextPreview)
  }
  const effectiveMode: RightStageTabMode = opts?.mode === 'pinned' || stage.previewKey !== fromKey ? 'pinned' : 'preview'
  return openRightStageTab(closeRightStageTab(stage, fromKey), normalized, { mode: effectiveMode })
}

export function replaceActiveRightWorkbenchTab(stage: RightStageState, tab: string): RightStageState {
  const active = activeRightStageFrame(stage)
  if (!active || active.kind !== 'workbench') return stage
  const normalizedTab = normalizeWorkbenchTab(tab)
  if (normalizeWorkbenchTab(active.tab) === normalizedTab) return stage
  const nextFrame: RightStageFrame =
    active.conversationId !== undefined
      ? { kind: 'workbench', conversationId: active.conversationId, tab: normalizedTab }
      : { kind: 'workbench', tab: normalizedTab }
  const nextKey = rightStageFrameKey(nextFrame)
  if (stage.tabs.some((t) => rightStageFrameKey(t) === nextKey)) return activateRightStageTab(stage, nextKey)
  return replaceRightStageTab(stage, stage.activeKey, nextFrame, {
    mode: stage.previewKey === stage.activeKey ? 'preview' : 'pinned',
  })
}

export function replaceRightFrameParams(
  stage: RightStageState,
  frame: RightStageFrame,
  screens?: RightStageScreenCatalog,
): RightStageState {
  const annotated = annotateRightStageFrame(normalizeRightStageFrame(frame), screens)
  let idx = stage.tabs.findIndex((t) => rightStageFrameKey(t) === rightStageFrameKey(annotated))
  if (idx === -1 && stage.activeKey !== '') idx = stage.tabs.findIndex((t) => rightStageFrameKey(t) === stage.activeKey)
  if (idx === -1) return stage
  const existing = stage.tabs[idx]!
  const normalized: RightStageFrame =
    existing.kind === 'screen' && annotated.kind === 'screen' && screens === undefined && existing.rightStageKey !== undefined
      ? { ...annotated, rightStageKey: existing.rightStageKey }
      : annotated
  if (isSameRightStageFrame(existing, normalized) && rightStageFrameKey(existing) === rightStageFrameKey(normalized)) return stage
  const nextTabs = stage.tabs.slice()
  nextTabs[idx] = normalized
  const nextKey = rightStageFrameKey(normalized)
  const prevKey = rightStageFrameKey(existing)
  if (nextKey === prevKey) return { ...stage, tabs: nextTabs }
  const remap = (k: string): string => (k === prevKey ? nextKey : k)
  const mru = stage.mru.map(remap)
  return {
    ...stage,
    tabs: nextTabs,
    activeKey: remap(stage.activeKey),
    mru,
    ...(stage.previewKey !== undefined ? { previewKey: remap(stage.previewKey) } : {}),
  }
}

export function parsePluginWorkbenchTab(tab: string): { pluginId: string; panelId: string } | null {
  if (!tab.startsWith('plugin:')) return null
  const rest = tab.slice('plugin:'.length)
  const slash = rest.lastIndexOf('/')
  return slash > 0 && slash < rest.length - 1 ? { pluginId: rest.slice(0, slash), panelId: rest.slice(slash + 1) } : null
}

const isCompanion = (f: RightStageFrame): boolean => f.kind === 'workbench' || f.kind === 'file' || f.kind === 'artifact'
const isConvBound = (f: RightStageFrame, id: number): boolean => 'conversationId' in f && f.conversationId === id

export function isDuplicateOfPrimaryTarget(frame: RightStageFrame, primary: ResolvedTarget, screens?: RightStageScreenCatalog): boolean {
  if (isCompanion(frame)) return false
  if (frame.kind === 'screen' && primary.kind === 'screen') {
    const key = screenRightStageDocKey(primary, screens)
    if (key !== undefined) return screenRightStageDocKey(frame, screens) === key
  }
  return isSameResolvedTarget(frame as ResolvedTarget, primary)
}

type PrimaryFrameExclusionOptions = { screens?: RightStageScreenCatalog; protectedKeys?: readonly string[] }

export const excludePrimaryTargetFrame = (stage: RightStageState, primary: ResolvedTarget, options?: PrimaryFrameExclusionOptions): RightStageState =>
  pruneRightStageFrames(stage, (frame) => isDuplicateOfPrimaryTarget(frame, primary, options?.screens)
    && !options?.protectedKeys?.includes(rightStageFrameKey(frame)))

export const removeConversationFromRightStage = (stage: RightStageState, conversationId: number): RightStageState =>
  pruneRightStageFrames(stage, (f) => isConvBound(f, conversationId))

export const activeRightStageFrame = (stage: RightStageState): RightStageFrame | undefined =>
  stage.tabs.find((t) => rightStageFrameKey(t) === stage.activeKey) ?? stage.tabs[0]

export const activeRightConversationId = (stage: RightStageState): number | undefined => {
  const a = activeRightStageFrame(stage)
  return a?.kind === 'conversation' ? a.conversationId : undefined
}

export const rightStageFrameAsResolvedTarget = (frame: RightStageFrame): RightStageTarget | null => {
  if (frame.kind === 'workbench' || frame.kind === 'file' || frame.kind === 'artifact') return null
  if (frame.kind === 'conversation') return { kind: 'conversation', conversationId: frame.conversationId, ...(frame.entryId !== undefined ? { entryId: frame.entryId } : {}) }
  if (frame.kind === 'screen') {
    const { rightStageKey: _derived, ...target } = frame
    return target
  }
  return frame
}

export const canPromoteRightFrame = (frame: RightStageFrame): boolean => !isCompanion(frame)

export const rightStageActiveAsResolvedTarget = (stage: RightStageState): RightStageTarget | null => {
  const a = activeRightStageFrame(stage)
  return a ? rightStageFrameAsResolvedTarget(a) : null
}

export const activeRightWorkbenchTab = (stage: RightStageState): string | undefined => {
  const a = activeRightStageFrame(stage)
  return a?.kind === 'workbench' ? normalizeWorkbenchTab(a.tab) : undefined
}

export const isActiveRightWorkbench = (stage: RightStageState): boolean =>
  activeRightStageFrame(stage)?.kind === 'workbench'

export function resolveRightWorkbenchConversationId(frame: RightStageFrame | undefined, primaryId?: number): number | undefined {
  return frame && 'conversationId' in frame ? (frame.conversationId ?? primaryId) : primaryId
}

/** The primary-relative short link has a concrete owner before its stage can follow other tabs. */
export function bindRightWorkbenchFrames(stage: RightStageState, conversationId: number | undefined): RightStageState {
  if (conversationId === undefined) return stage
  const keys = new Map<string, string>()
  const frames = new Map<string, RightStageFrame>()
  for (const frame of stage.tabs) {
    const key = rightStageFrameKey(frame)
    const bound = frame.kind === 'workbench' && frame.conversationId === undefined ? { ...frame, conversationId } : frame
    const boundKey = rightStageFrameKey(bound)
    if (boundKey !== key) keys.set(key, boundKey)
    if (!frames.has(boundKey) || key === stage.activeKey) frames.set(boundKey, bound)
  }
  if (keys.size === 0) return stage
  const remap = (key: string): string => keys.get(key) ?? key
  return makeState([...frames.values()], remap(stage.activeKey), normalizeTabMru(stage.mru.map(remap), new Set(frames.keys())), stage.previewKey === undefined ? undefined : remap(stage.previewKey))
}

export function collectOpenWorkbenchTabs(stage: RightStageState, conversationId: number | undefined, primaryId?: number): Set<string> {
  const tabs = new Set<string>()
  if (conversationId === undefined) return tabs
  for (const frame of stage.tabs) {
    if (frame.kind === 'workbench' && (frame.conversationId ?? primaryId) === conversationId) tabs.add(frame.tab)
  }
  return tabs
}

export function findRightWorkbenchFrame(
  stage: RightStageState, conversationId: number, primaryId: number | undefined, availableTabs: ReadonlyArray<string>,
): Extract<RightStageFrame, { kind: 'workbench' }> | undefined {
  const frames = new Map(stage.tabs.flatMap((frame) =>
    frame.kind === 'workbench' && (frame.conversationId ?? primaryId) === conversationId && availableTabs.includes(frame.tab)
      ? [[rightStageFrameKey(frame), frame] as const] : [],
  ))
  const key = stage.mru.find((candidate) => frames.has(candidate))
  return frames.get(stage.activeKey) ?? (key === undefined ? frames.values().next().value : frames.get(key))
}

export function findRightWorkbenchReturnKey(stage: RightStageState, conversationId: number, primaryId?: number): string | undefined {
  const otherKeys = stage.tabs.filter((frame) => frame.kind !== 'workbench' || (frame.conversationId ?? primaryId) !== conversationId).map(rightStageFrameKey)
  return stage.mru.find((key) => otherKeys.includes(key)) ?? otherKeys[0]
}

export function collectRightStageConversationIds(stage: RightStageState): number[] {
  const ids = new Set<number>()
  for (const f of stage.tabs) if ('conversationId' in f && f.conversationId !== undefined) ids.add(f.conversationId)
  return [...ids]
}

export function collectRightStageConversationFrameIds(stage: RightStageState): number[] {
  const ids = new Set<number>()
  for (const f of stage.tabs) if (f.kind === 'conversation') ids.add(f.conversationId)
  return [...ids]
}

/**
 * Frames that stay mounted. Dirty frames (`dirtyKeys`) are never evicted regardless of the LRU
 * limit: their unsaved drafts only exist in the live instance, so evicting one silently loses it.
 */
export function computeRightStageKeptAliveKeys(
  stage: RightStageState,
  limit = MAX_RIGHT_STAGE_KEEPALIVE_FRAMES,
  dirtyKeys: ReadonlySet<string> = new Set(),
): Set<string> {
  const open = new Set(stage.tabs.map(rightStageFrameKey))
  const kept = new Set([...open].filter((key) => dirtyKeys.has(key)))
  if (limit <= 0) return kept
  if (open.has(stage.activeKey)) kept.add(stage.activeKey)
  for (const key of normalizeTabMru(stage.mru, open)) {
    if (!(kept.size < Math.floor(limit))) break
    kept.add(key)
  }
  for (const key of open) {
    if (kept.size >= limit) break
    kept.add(key)
  }
  return kept
}

export function isOpeningCenterDrawer(prev: RightStageFrame | ResolvedTarget, next: RightStageFrame | ResolvedTarget): boolean {
  if (prev.kind !== next.kind) return false
  if (prev.kind === 'plugins' && next.kind === 'plugins') {
    return prev.pluginId === undefined && prev.coreOwner === undefined && (next.pluginId !== undefined || next.coreOwner !== undefined)
  }
  if (prev.kind === 'profiles' && next.kind === 'profiles') {
    return (prev.profileId === undefined && next.profileId !== undefined) || (prev.templateId === undefined && next.templateId !== undefined)
  }
  if (prev.kind === 'skills' && next.kind === 'skills') return prev.skillId === undefined && next.skillId !== undefined
  if (prev.kind === 'nodes' && next.kind === 'nodes') return prev.nodeId === undefined && next.nodeId !== undefined
  if (prev.kind === 'models' && next.kind === 'models') return prev.providerId === undefined && next.providerId !== undefined
  return false
}

export const isSkillsScopeChanged = (prev: RightStageFrame | ResolvedTarget, next: RightStageFrame | ResolvedTarget): boolean =>
  prev.kind === 'skills' && next.kind === 'skills' && (prev.nodeId ?? undefined) !== (next.nodeId ?? undefined)

export function shouldPushRightStageFrameHistory(
  prevFrame: RightStageFrame | null | undefined,
  nextFrame: RightStageFrame | null | undefined,
): boolean {
  const prev = prevFrame != null ? normalizeRightStageFrame(prevFrame) : undefined
  const next = nextFrame != null ? normalizeRightStageFrame(nextFrame) : undefined
  if (!prev && !next) return false
  if (!prev || !next) return next !== undefined
  if (isSameRightStageFrame(prev, next)) return false
  return !isSameRightStageFrameIdentity(prev, next) || isOpeningCenterDrawer(prev, next) || isSkillsScopeChanged(prev, next)
}

export function isSameRememberedTabRightStage(a?: RememberedTabRightStage, b?: RememberedTabRightStage): boolean {
  if (a === b) return true
  return !!a && !!b && a.collapsed === b.collapsed && a.maximized === b.maximized && isSameRightStageState(a.stage, b.stage)
}

export const rightStagePlacementAfterDroppingFrames = (
  live: { rightCollapsed: boolean; rightMaximized: boolean },
  stage: RightStageState,
): RememberedTabRightStage => ({
  stage,
  collapsed: stage.tabs.length > 0 && live.rightCollapsed,
  maximized: stage.tabs.length > 0 && !live.rightCollapsed && live.rightMaximized,
})

export function restoreRememberedRightStage(
  remembered: RememberedTabRightStage | undefined,
  primaryTarget: ResolvedTarget,
  inlineDesktop: boolean,
  exclusion?: PrimaryFrameExclusionOptions,
): RememberedTabRightStage | null {
  if (!remembered || remembered.stage.tabs.length === 0) return null
  const stage = excludePrimaryTargetFrame(remembered.stage, primaryTarget, exclusion)
  if (stage.tabs.length === 0) return null
  const collapsed = inlineDesktop ? remembered.collapsed : true
  return { stage, collapsed, maximized: inlineDesktop && !collapsed && remembered.maximized }
}

export function setRememberedTabRightStage(
  memory: Map<string, RememberedTabRightStage>,
  tabKey: string,
  stage: RightStageState,
  collapsed = false,
  maximized = false,
  maxEntries = MAX_REMEMBERED_TAB_RIGHT_STAGES,
  protectedKeys: readonly string[] = [],
): void {
  memory.delete(tabKey)
  if (stage.tabs.length === 0) return
  memory.set(tabKey, { stage: withoutRightStageEntryAnchors(stage), collapsed, maximized: !collapsed && maximized })
  for (const [key, entry] of memory) {
    if (memory.size <= maxEntries) break
    if (!entry.stage.tabs.some((frame) => protectedKeys.includes(rightStageFrameKey(frame)))) memory.delete(key)
  }
}

export function pruneRightStageMemory(
  memory: Map<string, RememberedTabRightStage>,
  options: { shouldPruneTabKey?: (tabKey: string) => boolean; shouldPruneFrame?: (frame: RightStageFrame) => boolean },
): boolean {
  let changed = false
  for (const [key, entry] of [...memory.entries()]) {
    if (options.shouldPruneTabKey?.(key) === true) { memory.delete(key); changed = true; continue }
    if (options.shouldPruneFrame) {
      const pruned = pruneRightStageFrames(entry.stage, options.shouldPruneFrame)
      if (pruned.tabs.length === 0) { memory.delete(key); changed = true }
      else if (!isSameRightStageState(pruned, entry.stage)) {
        memory.set(key, { stage: pruned, collapsed: entry.collapsed, maximized: entry.collapsed ? false : entry.maximized })
        changed = true
      }
    }
  }
  return changed
}

export const pruneConversationFromRightStageMemory = (
  memory: Map<string, RememberedTabRightStage>,
  deletedConversationId: number,
): boolean => pruneRightStageMemory(memory, {
  shouldPruneTabKey: (tabKey) => tabKey === `c/${deletedConversationId}`,
  shouldPruneFrame: (frame) => isConvBound(frame, deletedConversationId),
})
