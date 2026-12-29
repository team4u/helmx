import {
  activateTab,
  openTab,
  pruneTabs,
  pinTab,
  reorderTab,
  type TabStripState,
} from '@helmx/ui'
import { remapWorkspaceItems } from './workspace-strip.js'
import { screenDocumentQuery } from './screen-document-key.js'
import { targetToWorkspaceTabKey, workspaceContentKey, type ScreenCatalog } from './target-path-model.js'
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

export type RightStageScreenCatalog = ScreenCatalog

export type RightStageScreenFrame = Extract<ResolvedTarget, { kind: 'screen' }> & {
  /** Derived from `ScreenSpec.workspaceTabs.keyParams`; docs become independent right-stage tabs. */
  readonly rightStageKey?: string
}

export type RightStageFrame =
  | { kind: 'workbench'; conversationId?: number; tab: string; params?: Record<string, string> }
  | { kind: 'file'; conversationId: number; path: string; startLine?: number; endLine?: number }
  | { kind: 'artifact'; artifactId: string; conversationId?: number }
  | RightStageScreenFrame
  | Exclude<ResolvedTarget, { kind: 'screen' }>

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

export function provisionalRightStageFrame(frame: RightStageFrame): RightStageFrame {
  if (frame.kind !== 'screen' || !frame.params || frame.rightStageKey !== undefined) return frame
  const query = screenDocumentQuery(frame, { keyParams: Object.keys(frame.params) })
  return query ? { ...frame, rightStageKey: `${rightStageFrameKey(frame)}?${query}` } : frame
}

export function annotateRightStageFrame<T extends RightStageFrame>(frame: T, screens?: ScreenCatalog): T {
  if (frame.kind !== 'screen' || !screens) return frame
  const key = targetToWorkspaceTabKey(frame, screens, 'split')
  const rightStageKey = key.includes('?') ? key : undefined
  if (frame.rightStageKey === rightStageKey) return frame
  const { rightStageKey: _derived, ...target } = frame
  return (rightStageKey ? { ...target, rightStageKey } : target) as T
}

export function rightStageFrameKey(frame: RightStageFrame): string {
  switch (frame.kind) {
    case 'workbench': return `wb:${frame.conversationId ?? 'primary'}:${normalizeWorkbenchTab(frame.tab)}`
    case 'file': return `file:${frame.conversationId}:${frame.path.trim()}`
    case 'artifact': return `artifact:${frame.artifactId.trim()}`
    default: return (frame.kind === 'screen' && frame.rightStageKey) || targetToWorkspaceTabKey(frame, undefined, 'split')
  }
}

export function rekeyRightStageDocFrames(
  stage: RightStageState,
  screens: RightStageScreenCatalog | undefined,
): { stage: RightStageState; rekeyed: Map<string, string> } {
  if (!screens?.length || !stage.tabs.length) return { stage, rekeyed: new Map() }
  return remapFrames(stage, frame => annotateRightStageFrame(frame, screens), true)
}

export function remapFrames(stage: RightStageState, transform: (frame: RightStageFrame) => RightStageFrame, completeMru = false) {
  const { strip, pinned, rekeyed, remap } = remapWorkspaceItems(stage, rightStageFrameKey, transform,
    frame => stage.previewKey === rightStageFrameKey(frame), completeMru)
  if (!strip) return { stage, rekeyed }
  const preview = stage.previewKey && remap(stage.previewKey)
  return { stage: preview && !pinned.has(preview) ? { ...strip, previewKey: preview } : strip, rekeyed }
}

export const isSameRightStageFrameIdentity = (a: RightStageFrame, b: RightStageFrame): boolean =>
  rightStageFrameKey(a) === rightStageFrameKey(b)

export function isSameRightStageFrame(a: RightStageFrame, b: RightStageFrame): boolean {
  if (a === b) return true
  if (!isSameRightStageFrameIdentity(a, b)) return false
  const na = normalizeRightStageFrame(a)
  const nb = normalizeRightStageFrame(b)
  // Same frame identity but a different entry anchor is a different location (the hash carries `?entry=`).
  if (na.kind === 'conversation' && nb.kind === 'conversation') return na.entryId === nb.entryId
  if (na.kind === 'workbench' && nb.kind === 'workbench') return rightFrameParamsEqual(na.params, nb.params)
  if (na.kind === 'file' && nb.kind === 'file') return na.startLine === nb.startLine && na.endLine === nb.endLine
  if (na.kind === 'artifact' && nb.kind === 'artifact') return na.conversationId === nb.conversationId
  return canPromoteRightFrame(na) && canPromoteRightFrame(nb) && isSameResolvedTarget(na, nb)
}

export function isSameRightStageState(a: RightStageState, b: RightStageState): boolean {
  if (a === b) return true
  return (
    a.activeKey === b.activeKey &&
    a.previewKey === b.previewKey &&
    (a.tabs === b.tabs || (a.tabs.length === b.tabs.length && a.tabs.every((t, i) => isSameRightStageFrame(t, b.tabs[i]!)))) &&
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

// Keep frame objects outside the strip. Unchanged frames retain their instance identity
// across selection, ordering, eviction and asynchronous close confirmation.
function changeStrip(stage: RightStageState, change: (strip: TabStripState) => TabStripState, opened?: RightStageFrame): RightStageState {
  const frames = new Map(stage.tabs.map(frame => [rightStageFrameKey(frame), frame]))
  const tabs = Array.from(frames.keys(), key => ({ key, label: key, preview: stage.previewKey === key }))
  const strip = { tabs, mru: stage.mru, activeKey: stage.activeKey }
  const updated = change(strip)
  if (updated === strip) return stage
  if (opened) {
    const key = rightStageFrameKey(opened)
    const previous = frames.get(key)
    if (!previous || !isSameRightStageFrame(previous, opened)) frames.set(key, opened)
  }
  const ordered = updated.tabs === tabs ? stage.tabs : updated.tabs.map(tab => frames.get(tab.key)!)
  const preview = updated.tabs.find(tab => tab.preview)?.key
  const mru = updated.mru.length === ordered.length ? updated.mru : touchMru(updated.mru, ordered)
  const next = makeState(ordered, updated.activeKey, mru, preview)
  return isSameRightStageState(stage, next) ? stage : next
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
  // Drafts can legitimately exceed the soft runtime limit. Restore their exact addresses.
  const protectedKeys = tabs.filter(frame => frame.kind === 'agent' && frame.draftId).map(rightStageFrameKey)
  return capRightStage(makeState(tabs, activeKey, touchMru(stage.mru, tabs, activeKey), previewKey), protectedKeys)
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
  opts?: { mode?: RightStageTabMode; protectedKeys?: readonly string[]; replaceKey?: string },
): RightStageState {
  const normalized = normalizeRightStageFrame(frame)
  const key = rightStageFrameKey(normalized)
  const protectedKeys = opts?.protectedKeys ?? []
  const next = changeStrip(stage, strip => {
    const base = stage.previewKey && protectedKeys.includes(stage.previewKey) ? pinTab(strip, stage.previewKey) : strip
    const replaceKey = opts?.replaceKey && strip.tabs.some(tab => tab.key === opts.replaceKey) ? opts.replaceKey : undefined
    const mode = replaceKey && replaceKey !== stage.previewKey ? 'pinned' : opts?.mode ?? (replaceKey ? 'preview' : 'pinned')
    return openTab(base, { key, label: key }, { mode: protectedKeys.includes(key) ? 'pinned' : mode, replaceKey })
  }, normalized)
  return capRightStage(next, protectedKeys)
}

export const activateRightStageTab = (stage: RightStageState, key: string): RightStageState =>
  changeStrip(stage, strip => activateTab(strip, key))

export const pinRightStageTab = (stage: RightStageState, key: string): RightStageState =>
  stage.previewKey === key ? changeStrip(stage, strip => pinTab(strip, key)) : stage

export const reorderRightStageTab = (stage: RightStageState, fromKey: string, toIndex: number): RightStageState =>
  changeStrip(stage, strip => reorderTab(strip, fromKey, toIndex))

export function pruneRightStageFrames(
  stage: RightStageState,
  shouldPrune: (frame: RightStageFrame) => boolean,
  fallbackActiveKey?: string,
): RightStageState {
  const tabs = stage.tabs.filter(frame => !shouldPrune(frame))
  if (tabs.length === stage.tabs.length) return stage
  if (!tabs.length) return EMPTY_RIGHT_STAGE
  const keep = new Set(tabs.map(rightStageFrameKey))
  const fallback = fallbackActiveKey && keep.has(fallbackActiveKey) ? fallbackActiveKey : stage.mru.find(key => keep.has(key))
  return changeStrip(stage, strip => pruneTabs(strip, keep, { keepDirty: false, fallbackActiveKey: fallback }))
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
  return openRightStageTab(stage, frame, { ...opts, replaceKey: fromKey })
}

export function replaceActiveRightWorkbenchTab(stage: RightStageState, tab: string): RightStageState {
  const active = activeRightStageFrame(stage)
  if (!active || active.kind !== 'workbench') return stage
  const normalizedTab = normalizeWorkbenchTab(tab)
  if (normalizeWorkbenchTab(active.tab) === normalizedTab) return stage
  const nextFrame: RightStageFrame = { kind: 'workbench', conversationId: active.conversationId, tab: normalizedTab }
  const nextKey = rightStageFrameKey(nextFrame)
  if (findRightTab(stage, nextKey)) return activateRightStageTab(stage, nextKey)
  return replaceRightStageTab(stage, stage.activeKey, nextFrame)
}

export function replaceRightFrameParams(
  stage: RightStageState,
  frame: RightStageFrame,
  screens?: RightStageScreenCatalog,
): RightStageState {
  const annotated = annotateRightStageFrame(normalizeRightStageFrame(frame), screens)
  const existing = findRightTab(stage, rightStageFrameKey(annotated)) ?? activeRightStageFrame(stage)
  if (!existing) return stage
  const normalized: RightStageFrame =
    existing.kind === 'screen' && annotated.kind === 'screen' && screens === undefined && existing.rightStageKey !== undefined
      ? { ...annotated, rightStageKey: existing.rightStageKey }
      : annotated
  if (isSameRightStageFrame(existing, normalized)) return stage
  return remapFrames(stage, frame => frame === existing ? normalized : frame).stage
}

export function parsePluginWorkbenchTab(tab: string): { pluginId: string; panelId: string } | null {
  if (!tab.startsWith('plugin:')) return null
  const rest = tab.slice('plugin:'.length)
  const slash = rest.lastIndexOf('/')
  return slash > 0 && slash < rest.length - 1 ? { pluginId: rest.slice(0, slash), panelId: rest.slice(slash + 1) } : null
}

const isConvBound = (f: RightStageFrame, id: number): boolean => 'conversationId' in f && f.conversationId === id

export function isDuplicateOfPrimaryTarget(frame: RightStageFrame, primary: ResolvedTarget, screens?: RightStageScreenCatalog): boolean {
  return frame.kind === primary.kind && workspaceContentKey(frame, screens) === workspaceContentKey(primary, screens)
}

type PrimaryFrameExclusionOptions = { screens?: RightStageScreenCatalog; protectedKeys?: readonly string[] }

export const excludePrimaryTargetFrame = (stage: RightStageState, primary: ResolvedTarget, options?: PrimaryFrameExclusionOptions): RightStageState =>
  pruneRightStageFrames(stage, (frame) => isDuplicateOfPrimaryTarget(frame, primary, options?.screens)
    && !options?.protectedKeys?.includes(rightStageFrameKey(frame)))

export const removeConversationFromRightStage = (stage: RightStageState, conversationId: number): RightStageState =>
  pruneRightStageFrames(stage, (f) => isConvBound(f, conversationId))

export const findRightTab = (stage: RightStageState, key: string): RightStageFrame | undefined =>
  stage.tabs.find(frame => rightStageFrameKey(frame) === key)

export const activeRightStageFrame = (stage: RightStageState): RightStageFrame | undefined =>
  findRightTab(stage, stage.activeKey) ?? stage.tabs[0]

export const activeRightConversationId = (stage: RightStageState): number | undefined => {
  const a = activeRightStageFrame(stage)
  return a?.kind === 'conversation' ? a.conversationId : undefined
}

export const rightStageFrameAsResolvedTarget = (frame: RightStageFrame): ResolvedTarget | null => {
  if (!canPromoteRightFrame(frame)) return null
  if (frame.kind === 'screen') {
    const { rightStageKey: _derived, ...target } = frame
    return target
  }
  return frame
}

export const canPromoteRightFrame = (frame: RightStageFrame): frame is ResolvedTarget =>
  frame.kind !== 'workbench' && frame.kind !== 'file' && frame.kind !== 'artifact'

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

export function resolveRightWorkbenchConversationId(frame: RightStageFrame | undefined, primaryId?: number): number | undefined {
  return frame && 'conversationId' in frame ? (frame.conversationId ?? primaryId) : primaryId
}

/** The primary-relative short link has a concrete owner before its stage can follow other tabs. */
export function bindRightWorkbenchFrames(stage: RightStageState, conversationId: number | undefined): RightStageState {
  if (conversationId === undefined) return stage
  return remapFrames(stage, frame => frame.kind === 'workbench' && frame.conversationId === undefined
    ? { ...frame, conversationId } : frame).stage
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

export type RightStagePreviewFrame = Extract<RightStageFrame, { kind: 'file' | 'artifact' }>
export const isRightStagePreview = (frame: RightStageFrame): frame is RightStagePreviewFrame =>
  frame.kind === 'file' || frame.kind === 'artifact'

export interface RightStageWindow {
  readonly id: number
  readonly ownerKey: string
  readonly frameKey: string
  readonly frame: RightStageFrame
}

export function computeRightStageWindows({ stage, ownerKey, open, previous, dirtyKeys, getParkedStage, nextId }: {
  stage: RightStageState
  ownerKey: string
  open: boolean
  previous: readonly RightStageWindow[]
  dirtyKeys: ReadonlySet<string>
  getParkedStage: (key: string) => RightStageState | undefined
  nextId: () => number
}): readonly RightStageWindow[] {
  const live = new Map(stage.tabs.filter(frame => frame.kind !== 'conversation').map(frame => [rightStageFrameKey(frame), frame]))
  // Dirty live frames have reserved slots and stay mounted even if they exhaust the budget.
  const reserved = [...live.keys()].filter(key => dirtyKeys.has(key)).length
  const windows: RightStageWindow[] = []
  const selectedLiveKeys = new Set<string>()
  const selectLive = (frameKey: string, frame: RightStageFrame, entry?: RightStageWindow) => {
    if (selectedLiveKeys.has(frameKey) || dirtyKeys.has(frameKey)) return
    selectedLiveKeys.add(frameKey)
    windows.push(entry?.frame === frame ? entry : { id: entry?.id ?? nextId(), ownerKey, frameKey, frame })
  }
  const active = live.get(stage.activeKey)
  if (active && (open || !isRightStagePreview(active))) {
    selectLive(stage.activeKey, active, previous.find(entry => entry.ownerKey === ownerKey && entry.frameKey === stage.activeKey))
  }
  for (const entry of previous) {
    if (reserved + windows.length >= MAX_RIGHT_STAGE_KEEPALIVE_FRAMES) break
    if (entry.ownerKey === ownerKey) {
      const frame = live.get(entry.frameKey)
      if (frame) selectLive(entry.frameKey, frame, entry)
    } else if (isRightStagePreview(entry.frame)) {
      const frame = getParkedStage(entry.ownerKey)?.tabs.find(frame => rightStageFrameKey(frame) === entry.frameKey)
      if (frame) windows.push(frame === entry.frame ? entry : { ...entry, frame })
    }
  }
  for (const key of normalizeTabMru(stage.mru, new Set(live.keys()), live.keys())) {
    if (reserved + windows.length >= MAX_RIGHT_STAGE_KEEPALIVE_FRAMES) break
    const frame = live.get(key)!
    // Restoring a layout can bring back many tabs that have yet to be viewed.
    if (!isRightStagePreview(frame)) selectLive(key, frame)
  }
  return windows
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
): void {
  memory.delete(tabKey)
  if (stage.tabs.length === 0) return
  memory.set(tabKey, { stage: withoutRightStageEntryAnchors(stage), collapsed, maximized: !collapsed && maximized })
}

export function trimRememberedStages(
  memory: Map<string, RememberedTabRightStage>, protectedKeys: readonly string[], maxEntries = MAX_REMEMBERED_TAB_RIGHT_STAGES,
): void {
  for (const [key, entry] of memory) {
    if (memory.size <= maxEntries) break
    if (!entry.stage.tabs.some((frame) => protectedKeys.includes(rightStageFrameKey(frame)))) memory.delete(key)
  }
}

export function mapRememberedStages(
  memory: Map<string, RememberedTabRightStage>,
  transform: (stage: RightStageState) => RightStageState,
  drop?: (owner: string) => boolean,
): boolean {
  let changed = false
  for (const [key, entry] of memory) {
    const stage = drop?.(key) ? EMPTY_RIGHT_STAGE : transform(entry.stage)
    if (stage === entry.stage && stage.tabs.length) continue
    if (stage.tabs.length) memory.set(key, { ...entry, stage })
    else memory.delete(key)
    changed = true
  }
  return changed
}
