/**
 * Pure domain adapter for the unified right stage (`rightStage`), delegating
 * tab-strip primitives (`openTab`, `pinTab`, `activateTab`, `reorderTab`,
 * `closeOtherTabs`, `closeTabsToRight`, `computeKeptAliveKeys`) to `@helmx/ui`.
 */
import {
  activateTab,
  closeOtherTabs,
  closeTabsToRight,
  computeKeptAliveKeys,
  openTab,
  pinTab,
  reorderTab,
  type TabStripState,
} from '@helmx/ui'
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

export type RightStageFrame =
  /** `entryId` mirrors the primary conversation anchor (`?right=c/<id>?entry=<id>`): applied once into `highlightedEntry` on open. */
  | { kind: 'conversation'; conversationId: number; entryId?: number }
  | { kind: 'workbench'; conversationId?: number; tab: string; params?: Record<string, string> }
  | { kind: 'file'; conversationId: number; path: string; startLine?: number; endLine?: number }
  | { kind: 'artifact'; artifactId: string; conversationId?: number }
  | RightStageScreenFrame
  | Exclude<ResolvedTarget, { kind: 'conversation' | 'screen' }>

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

function normalizeFrameParams(raw: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!raw) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (SCREEN_PARAM_KEY_PATTERN.test(k) && !isPrototypeParamKey(k) && typeof v === 'string' && v !== '') out[k] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

const paramsEq = (a?: Record<string, string>, b?: Record<string, string>): boolean => {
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
    const params = normalizeFrameParams(frame.params)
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

function findWorkspaceTabsSpec(
  pluginId: string,
  screenId: string,
  screens: RightStageScreenCatalog | undefined,
): RightStageScreenCatalogEntry['spec']['workspaceTabs'] | undefined {
  if (!screens || screens.length === 0) return undefined
  for (const entry of screens) {
    if (entry.pluginId === pluginId && entry.spec.id === screenId) return entry.spec.workspaceTabs
  }
  return undefined
}

export function screenRightStageDocKey(
  frame: Extract<RightStageFrame, { kind: 'screen' }>,
  screens: RightStageScreenCatalog | undefined,
): string | null {
  const params = frame.params
  const spec = findWorkspaceTabsSpec(frame.pluginId, frame.screenId, screens)
  if (!spec || !params) return null
  const required = spec.requiredKeyParams?.length ? spec.requiredKeyParams : spec.keyParams
  if (required.length === 0) return null
  const nonEmpty = (k: string): boolean => typeof params[k] === 'string' && params[k] !== ''
  if (!required.every(nonEmpty) || !spec.keyParams.some(nonEmpty)) return null
  const keys = spec.keyParams.filter(nonEmpty).sort()
  if (keys.length === 0) return null
  const suffix = keys.map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k]!)}`).join('&')
  return `views:${frame.pluginId}/${frame.screenId}?${suffix}`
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
  if (docKey === null) return baseFrame as T
  if (frame.rightStageKey === docKey) return frame
  return { ...baseFrame, rightStageKey: docKey } as T
}

export function rightStageFrameKey(frame: RightStageFrame): string {
  switch (frame.kind) {
    case 'conversation': return `c:${frame.conversationId}`
    case 'workbench': return `wb:${frame.conversationId ?? 'primary'}:${normalizeWorkbenchTab(frame.tab)}`
    case 'file': return `file:${frame.conversationId}:${frame.path.trim()}`
    case 'artifact': return `artifact:${frame.artifactId.trim()}`
    case 'agent': return `a:${frame.profileId}`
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
  const seen = new Set<string>()
  const tabs: RightStageFrame[] = []
  for (const frame of stage.tabs) {
    const oldKey = rightStageFrameKey(frame)
    const next = annotateRightStageFrame(frame, screens)
    const nextKey = rightStageFrameKey(next)
    if (nextKey !== oldKey) rekeyed.set(oldKey, nextKey)
    if (seen.has(nextKey)) continue
    seen.add(nextKey)
    tabs.push(next)
  }
  if (rekeyed.size === 0 && tabs.length === stage.tabs.length) return { stage, rekeyed }
  if (tabs.length === 0) return { stage: EMPTY_RIGHT_STAGE, rekeyed }
  if (rekeyed.size === 0) return { stage, rekeyed }
  const remap = (k: string): string => rekeyed.get(k) ?? k
  const remappedActive = remap(stage.activeKey)
  const mru: string[] = []
  const mruSeen = new Set<string>()
  for (const raw of stage.mru) {
    const k = remap(raw)
    if (seen.has(k) && !mruSeen.has(k)) { mruSeen.add(k); mru.push(k) }
  }
  for (const f of tabs) {
    const k = rightStageFrameKey(f)
    if (!mruSeen.has(k)) { mruSeen.add(k); mru.push(k) }
  }
  const previewKey = stage.previewKey !== undefined ? remap(stage.previewKey) : undefined
  return {
    stage: makeState(
      tabs,
      seen.has(remappedActive) ? remappedActive : (mru[0] ?? rightStageFrameKey(tabs[0]!)),
      mru,
      previewKey !== undefined && seen.has(previewKey) ? previewKey : undefined,
    ),
    rekeyed,
  }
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
    return na.conversationId === nb.conversationId && na.tab === nb.tab && paramsEq(na.params, nb.params)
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
  const seen = new Set<string>()
  const next: string[] = []
  const push = (k?: string): void => {
    if (k !== undefined && valid.has(k) && !seen.has(k)) { seen.add(k); next.push(k) }
  }
  push(promoteKey)
  for (const k of mru) push(k)
  for (const k of valid) push(k)
  return next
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

function toStrip(stage: RightStageState): { strip: TabStripState; byKey: Map<string, RightStageFrame> } {
  const byKey = new Map<string, RightStageFrame>()
  const tabs = stage.tabs.map((f) => {
    const key = rightStageFrameKey(f)
    byKey.set(key, f)
    return { key, label: key, preview: stage.previewKey === key }
  })
  return { strip: { tabs, activeKey: stage.activeKey, mru: stage.mru }, byKey }
}

function fromStrip(strip: TabStripState, byKey: Map<string, RightStageFrame>, promoteKey?: string, protectedKeys?: readonly string[]): RightStageState {
  if (strip.tabs.length === 0) return EMPTY_RIGHT_STAGE
  let tabs = strip.tabs.map((t) => byKey.get(t.key)!).filter(Boolean)
  let previewKey = strip.tabs.find((t) => t.preview === true)?.key
  let mru = touchMru(strip.mru, tabs, promoteKey)
  // Evict only on open or scene restoration. A full set of drafts may exceed the soft limit.
  while (protectedKeys && tabs.length > MAX_RIGHT_STAGE_TABS) {
    const victim = [...mru].reverse().find((k) => k !== strip.activeKey && !protectedKeys.includes(k))
    if (!victim) break
    tabs = tabs.filter((t) => rightStageFrameKey(t) !== victim)
    mru = mru.filter((k) => k !== victim)
    if (previewKey === victim) previewKey = undefined
  }
  return makeState(tabs, strip.activeKey, mru, previewKey)
}

function reconcileActiveKey(
  prevTabs: readonly RightStageFrame[],
  nextTabs: readonly RightStageFrame[],
  prevActiveKey: string,
  prevMru: readonly string[],
): string {
  if (nextTabs.length === 0) return ''
  const surviving = new Set(nextTabs.map(rightStageFrameKey))
  if (surviving.has(prevActiveKey)) return prevActiveKey
  const mruHit = prevMru.find((k) => k !== prevActiveKey && surviving.has(k))
  if (mruHit) return mruHit
  const idx = prevTabs.findIndex((t) => rightStageFrameKey(t) === prevActiveKey)
  if (idx !== -1) {
    for (let i = idx - 1; i >= 0; i -= 1) {
      const k = rightStageFrameKey(prevTabs[i]!)
      if (surviving.has(k)) return k
    }
    for (let i = idx + 1; i < prevTabs.length; i += 1) {
      const k = rightStageFrameKey(prevTabs[i]!)
      if (surviving.has(k)) return k
    }
  }
  return rightStageFrameKey(nextTabs[0]!)
}

export function normalizeRightStageState(stage: RightStageState): RightStageState {
  if (stage.tabs.length === 0) return EMPTY_RIGHT_STAGE
  const byKey = new Map<string, RightStageFrame>()
  for (const f of stage.tabs) {
    const n = normalizeRightStageFrame(f)
    const k = rightStageFrameKey(n)
    if (!byKey.has(k)) byKey.set(k, n)
  }
  const deduped = [...byKey.values()]
  if (deduped.length === 0) return EMPTY_RIGHT_STAGE
  const activeKey = byKey.has(stage.activeKey)
    ? stage.activeKey
    : (stage.mru.find((k) => byKey.has(k)) ?? rightStageFrameKey(deduped[0]!))
  const previewKey = stage.previewKey !== undefined && byKey.has(stage.previewKey) ? stage.previewKey : undefined
  return fromStrip(
    { tabs: deduped.map((f) => { const k = rightStageFrameKey(f); return { key: k, label: k, preview: previewKey === k } }), activeKey, mru: stage.mru },
    byKey,
    activeKey,
    [],
  )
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
  const { strip, byKey } = toStrip(stage)
  byKey.set(key, normalized)
  const next = fromStrip(openTab(strip, { key, label: key }, { mode }), byKey, key, opts?.protectedKeys ?? [])
  return isSameRightStageState(stage, next) ? stage : next
}

export function activateRightStageTab(stage: RightStageState, key: string): RightStageState {
  const { strip, byKey } = toStrip(stage)
  const updated = activateTab(strip, key)
  if (updated === strip) {
    const fullMru = touchMru(stage.mru, stage.tabs, key)
    return strArrEq(stage.mru, fullMru) ? stage : makeState(stage.tabs, key, fullMru, stage.previewKey)
  }
  const next = fromStrip(updated, byKey, key)
  return isSameRightStageState(stage, next) ? stage : next
}

export function pinRightStageTab(stage: RightStageState, key: string): RightStageState {
  if (stage.previewKey !== key) return stage
  const { strip } = toStrip(stage)
  const updated = pinTab(strip, key)
  return updated === strip ? stage : makeState(stage.tabs, stage.activeKey, stage.mru)
}

export function reorderRightStageTab(stage: RightStageState, fromKey: string, toIndex: number): RightStageState {
  const { strip, byKey } = toStrip(stage)
  const updated = reorderTab(strip, fromKey, toIndex)
  return updated === strip ? stage : makeState(updated.tabs.map((t) => byKey.get(t.key)!), stage.activeKey, stage.mru, stage.previewKey)
}

export function pruneRightStageFrames(
  stage: RightStageState,
  shouldPrune: (frame: RightStageFrame) => boolean,
): RightStageState {
  const nextTabs = stage.tabs.filter((f) => !shouldPrune(f))
  if (nextTabs.length === stage.tabs.length) return stage
  if (nextTabs.length === 0) return EMPTY_RIGHT_STAGE
  const nextActiveKey = reconcileActiveKey(stage.tabs, nextTabs, stage.activeKey, stage.mru)
  const surviving = new Set(nextTabs.map(rightStageFrameKey))
  const nextPreviewKey = stage.previewKey !== undefined && surviving.has(stage.previewKey) ? stage.previewKey : undefined
  const promote = nextActiveKey !== stage.activeKey && nextActiveKey !== '' ? nextActiveKey : undefined
  return makeState(nextTabs, nextActiveKey, touchMru(stage.mru, nextTabs, promote), nextPreviewKey)
}

export const closeRightStageTab = (stage: RightStageState, key: string): RightStageState =>
  pruneRightStageFrames(stage, (f) => rightStageFrameKey(f) === key)

const EMPTY_KEY_SET: ReadonlySet<string> = new Set()

/**
 * Closes exactly `keys` (ignored if already gone) while keeping the active tab when it survives,
 * else preferring `fallbackActiveKey`, else reconciling by MRU. Explicit keys keep async closes
 * from sweeping in tabs that were opened while a close guard was pending.
 */
export function closeRightStageTabSet(stage: RightStageState, keys: ReadonlySet<string>, fallbackActiveKey?: string): RightStageState {
  const nextTabs = stage.tabs.filter((f) => !keys.has(rightStageFrameKey(f)))
  if (nextTabs.length === stage.tabs.length) return stage
  if (nextTabs.length === 0) return EMPTY_RIGHT_STAGE
  const surviving = new Set(nextTabs.map(rightStageFrameKey))
  const nextActiveKey = surviving.has(stage.activeKey)
    ? stage.activeKey
    : fallbackActiveKey !== undefined && surviving.has(fallbackActiveKey)
      ? fallbackActiveKey
      : reconcileActiveKey(stage.tabs, nextTabs, stage.activeKey, stage.mru)
  const promote = nextActiveKey !== stage.activeKey && nextActiveKey !== '' ? nextActiveKey : undefined
  const previewKey = stage.previewKey !== undefined && surviving.has(stage.previewKey) ? stage.previewKey : undefined
  return makeState(nextTabs, nextActiveKey, touchMru(stage.mru, nextTabs, promote), previewKey)
}

export function closeOtherRightStageTabs(stage: RightStageState, keepKey: string): RightStageState {
  const { strip, byKey } = toStrip(stage)
  const updated = closeOtherTabs(strip, keepKey, { skipDirty: false })
  if (updated === strip && stage.activeKey === keepKey) return stage
  return updated === strip ? stage : fromStrip(updated, byKey, keepKey)
}

export function closeRightStageTabsToRight(stage: RightStageState, pivotKey: string): RightStageState {
  const { strip, byKey } = toStrip(stage)
  const updated = closeTabsToRight(strip, pivotKey, { skipDirty: false })
  return updated === strip ? stage : fromStrip(updated, byKey, updated.activeKey !== stage.activeKey ? updated.activeKey : undefined)
}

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
    return makeState(nextTabs, nextKey, touchMru(stage.mru.map((k) => (k === fromKey ? nextKey : k)), nextTabs, nextKey), nextPreview)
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
    if (key !== null) return screenRightStageDocKey(frame, screens) === key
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

export const rightStageFrameAsResolvedTarget = (frame: RightStageFrame): ResolvedTarget | null => {
  if (frame.kind === 'workbench' || frame.kind === 'file' || frame.kind === 'artifact') return null
  if (frame.kind === 'conversation') return { kind: 'conversation', conversationId: frame.conversationId, ...(frame.entryId !== undefined ? { entryId: frame.entryId } : {}) }
  if (frame.kind === 'screen') {
    const { rightStageKey: _derived, ...target } = frame
    return target
  }
  return frame
}

export const canPromoteRightFrame = (frame: RightStageFrame): boolean => !isCompanion(frame)

export const rightStageActiveAsResolvedTarget = (stage: RightStageState): ResolvedTarget | null => {
  const a = activeRightStageFrame(stage)
  return a ? rightStageFrameAsResolvedTarget(a) : null
}

export const activeRightWorkbenchTab = (stage: RightStageState): string | undefined => {
  const a = activeRightStageFrame(stage)
  return a?.kind === 'workbench' ? normalizeWorkbenchTab(a.tab) : undefined
}

export const isActiveRightWorkbench = (stage: RightStageState): boolean =>
  activeRightStageFrame(stage)?.kind === 'workbench'

export function resolveRightWorkbenchConversationId(frame: RightStageFrame, primaryId?: number): number | undefined {
  return 'conversationId' in frame && frame.conversationId !== undefined ? frame.conversationId : primaryId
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
  dirtyKeys: ReadonlySet<string> = EMPTY_KEY_SET,
): Set<string> {
  if (stage.tabs.length === 0) return new Set()
  const protectedKeys = new Set(stage.tabs.map(rightStageFrameKey).filter((k) => dirtyKeys.has(k)))
  if (limit <= 0) return protectedKeys
  const { strip } = toStrip(stage)
  const hasValidActive = stage.activeKey !== '' && strip.tabs.some((t) => t.key === stage.activeKey)
  const cleanLimit = Math.max(0, limit - protectedKeys.size - (hasValidActive && !protectedKeys.has(stage.activeKey) ? 1 : 0))
  const kept = new Set(computeKeptAliveKeys(strip, { protectedKeys, cleanMruLimit: cleanLimit }))
  for (const f of stage.tabs) {
    if (kept.size >= limit) break
    kept.add(rightStageFrameKey(f))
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
): void {
  const normalized = normalizeRightStageState(withoutRightStageEntryAnchors(stage))
  if (normalized.tabs.length === 0) { memory.delete(tabKey); return }
  memory.delete(tabKey)
  memory.set(tabKey, { stage: normalized, collapsed, maximized: collapsed ? false : maximized })
  while (memory.size > maxEntries) {
    const oldest = memory.keys().next()
    if (oldest.done) break
    memory.delete(oldest.value)
  }
}

export function getRememberedTabRightStage(
  memory: Map<string, RememberedTabRightStage>,
  tabKey: string,
): RememberedTabRightStage | undefined {
  const existing = memory.get(tabKey)
  if (!existing) return undefined
  memory.delete(tabKey)
  memory.set(tabKey, existing)
  return { stage: normalizeRightStageState(existing.stage), collapsed: existing.collapsed, maximized: existing.maximized }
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
