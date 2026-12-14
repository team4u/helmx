/**
 * Pure domain model for the unified right stage (`rightStage`):
 * - Right stage renders a peer VS Code-style tab group (`RightStageState`) inside
 *   the side-by-side split pane on desktop (>= 1024px) or a single overlay dialog
 *   on narrow viewports.
 * - Supports conversations (`c:<id>`), flattened per-panel workbenches (`wb:<convId|primary>:<tab>`),
 *   workspace file previews (`file:<convId>:<path>`), artifact previews (`artifact:<id>`),
 *   plus agent standby, overview, plugin screen, and setting centers.
 * - Provides pure non-reordering tab operations with optional preview slot reuse,
 *   bounded tab count (`MAX_RIGHT_STAGE_TABS`), bounded MRU keep-alive, and
 *   per-conversation companion memory.
 */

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

export type RightStageFrame =
  | { kind: 'conversation'; conversationId: number }
  | { kind: 'workbench'; conversationId?: number; tab: string; params?: Record<string, string> }
  | { kind: 'file'; conversationId: number; path: string; startLine?: number; endLine?: number }
  | { kind: 'artifact'; artifactId: string; conversationId?: number }
  | Exclude<ResolvedTarget, { kind: 'conversation' }>

export interface RightStageState {
  tabs: readonly RightStageFrame[]
  activeKey: string
  mru: readonly string[]
  previewKey?: string
}

export const EMPTY_RIGHT_STAGE: RightStageState = {
  tabs: [],
  activeKey: '',
  mru: [],
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

export function isValidRightTabToken(raw: string): boolean {
  return raw !== '' && !CONTROL_CHAR_RE.test(raw)
}

export function normalizeWorkbenchTab(tab: string | undefined): string {
  if (tab === undefined) return DEFAULT_WORKBENCH_TAB
  const trimmed = tab.trim()
  if (trimmed === '' || !isValidRightTabToken(trimmed)) {
    return DEFAULT_WORKBENCH_TAB
  }
  return trimmed
}

function normalizePositiveInt(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function normalizeFrameParams(
  raw: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (raw === undefined) return undefined
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (
      SCREEN_PARAM_KEY_PATTERN.test(key) &&
      !isPrototypeParamKey(key) &&
      typeof value === 'string' &&
      value !== ''
    ) {
      out[key] = value
    }
  }
  return Object.keys(out).length === 0 ? undefined : out
}

function areFrameParamsEqual(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
): boolean {
  const keysA = a ? Object.keys(a) : []
  const keysB = b ? Object.keys(b) : []
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (a![key] !== b?.[key]) return false
  }
  return true
}

export function normalizeRightStageFrame(frame: RightStageFrame): RightStageFrame {
  if (frame.kind === 'conversation') {
    return { kind: 'conversation', conversationId: frame.conversationId }
  }
  if (frame.kind === 'workbench') {
    const tab = normalizeWorkbenchTab(frame.tab)
    const conversationId = normalizePositiveInt(frame.conversationId)
    const params = normalizeFrameParams(frame.params)
    return {
      kind: 'workbench',
      ...(conversationId !== undefined ? { conversationId } : {}),
      tab,
      ...(params !== undefined ? { params } : {}),
    }
  }
  if (frame.kind === 'file') {
    const startLine = normalizePositiveInt(frame.startLine)
    const rawEnd = normalizePositiveInt(frame.endLine)
    const endLine =
      startLine !== undefined && rawEnd !== undefined && rawEnd >= startLine
        ? rawEnd
        : undefined
    return {
      kind: 'file',
      conversationId: frame.conversationId,
      path: frame.path.trim(),
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
    }
  }
  if (frame.kind === 'artifact') {
    const conversationId = normalizePositiveInt(frame.conversationId)
    return {
      kind: 'artifact',
      artifactId: frame.artifactId.trim(),
      ...(conversationId !== undefined ? { conversationId } : {}),
    }
  }
  return frame
}

export function rightStageFrameKey(frame: RightStageFrame): string {
  switch (frame.kind) {
    case 'conversation':
      return `c:${frame.conversationId}`
    case 'workbench':
      return `wb:${frame.conversationId ?? 'primary'}:${normalizeWorkbenchTab(frame.tab)}`
    case 'file':
      return `file:${frame.conversationId}:${frame.path.trim()}`
    case 'artifact':
      return `artifact:${frame.artifactId.trim()}`
    case 'agent':
      return `a:${frame.profileId}`
    case 'screen':
      return `views:${frame.pluginId}/${frame.screenId}`
    case 'overview':
      return 'overview'
    case 'profiles':
    case 'models':
    case 'skills':
    case 'nodes':
    case 'plugins':
      return `settings:${frame.kind}`
  }
}

export function isSameRightStageFrameIdentity(a: RightStageFrame, b: RightStageFrame): boolean {
  return rightStageFrameKey(a) === rightStageFrameKey(b)
}

export function isSameRightStageFrame(a: RightStageFrame, b: RightStageFrame): boolean {
  if (!isSameRightStageFrameIdentity(a, b)) return false
  const na = normalizeRightStageFrame(a)
  const nb = normalizeRightStageFrame(b)
  if (na.kind === 'conversation' && nb.kind === 'conversation') {
    return true
  }
  if (na.kind === 'workbench' && nb.kind === 'workbench') {
    return (
      na.conversationId === nb.conversationId &&
      na.tab === nb.tab &&
      areFrameParamsEqual(na.params, nb.params)
    )
  }
  if (na.kind === 'file' && nb.kind === 'file') {
    return (
      na.conversationId === nb.conversationId &&
      na.path === nb.path &&
      na.startLine === nb.startLine &&
      na.endLine === nb.endLine
    )
  }
  if (na.kind === 'artifact' && nb.kind === 'artifact') {
    return na.artifactId === nb.artifactId && na.conversationId === nb.conversationId
  }
  return isSameResolvedTarget(na as ResolvedTarget, nb as ResolvedTarget)
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function isSameRightStageState(a: RightStageState, b: RightStageState): boolean {
  if (a === b) return true
  if (a.activeKey !== b.activeKey) return false
  if ((a.previewKey ?? undefined) !== (b.previewKey ?? undefined)) return false
  if (a.tabs.length !== b.tabs.length) return false
  for (let i = 0; i < a.tabs.length; i += 1) {
    if (!isSameRightStageFrame(a.tabs[i]!, b.tabs[i]!)) return false
  }
  return stringArraysEqual(a.mru, b.mru)
}

function touchMru(
  mru: readonly string[],
  tabs: readonly RightStageFrame[],
  promoteKey?: string,
): string[] {
  const validKeys = new Set(tabs.map(rightStageFrameKey))
  const next: string[] = []
  const seen = new Set<string>()
  if (promoteKey !== undefined && validKeys.has(promoteKey)) {
    next.push(promoteKey)
    seen.add(promoteKey)
  }
  for (const key of mru) {
    if (validKeys.has(key) && !seen.has(key)) {
      next.push(key)
      seen.add(key)
    }
  }
  for (const key of validKeys) {
    if (!seen.has(key)) {
      next.push(key)
      seen.add(key)
    }
  }
  return next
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
  for (const mruKey of prevMru) {
    if (mruKey !== prevActiveKey && surviving.has(mruKey)) {
      return mruKey
    }
  }
  const prevIdx = prevTabs.findIndex((t) => rightStageFrameKey(t) === prevActiveKey)
  if (prevIdx !== -1) {
    for (let i = prevIdx - 1; i >= 0; i -= 1) {
      const candidate = rightStageFrameKey(prevTabs[i]!)
      if (surviving.has(candidate)) return candidate
    }
    for (let i = prevIdx + 1; i < prevTabs.length; i += 1) {
      const candidate = rightStageFrameKey(prevTabs[i]!)
      if (surviving.has(candidate)) return candidate
    }
  }
  return rightStageFrameKey(nextTabs[0]!)
}

function resolveInsertIndex(tabs: readonly RightStageFrame[], activeKey: string): number {
  const activeIdx = tabs.findIndex((t) => rightStageFrameKey(t) === activeKey)
  return activeIdx === -1 ? tabs.length : activeIdx + 1
}

function evictToCapacity(
  tabs: RightStageFrame[],
  activeKey: string,
  mru: string[],
  previewKey: string | undefined,
): { tabs: RightStageFrame[]; mru: string[]; previewKey: string | undefined } {
  let nextTabs = tabs
  let nextMru = mru
  let nextPreviewKey = previewKey
  while (nextTabs.length > MAX_RIGHT_STAGE_TABS) {
    let victimKey: string | undefined
    for (let i = nextMru.length - 1; i >= 0; i -= 1) {
      const candidate = nextMru[i]!
      if (candidate !== activeKey) {
        victimKey = candidate
        break
      }
    }
    if (victimKey === undefined) {
      const fallback = nextTabs.find((t) => rightStageFrameKey(t) !== activeKey)
      if (fallback === undefined) break
      victimKey = rightStageFrameKey(fallback)
    }
    nextTabs = nextTabs.filter((t) => rightStageFrameKey(t) !== victimKey)
    nextMru = nextMru.filter((k) => k !== victimKey)
    if (nextPreviewKey === victimKey) nextPreviewKey = undefined
  }
  return { tabs: nextTabs, mru: nextMru, previewKey: nextPreviewKey }
}

export function normalizeRightStageState(stage: RightStageState): RightStageState {
  if (stage.tabs.length === 0) return EMPTY_RIGHT_STAGE
  const dedupedTabs: RightStageFrame[] = []
  const seen = new Set<string>()
  for (const frame of stage.tabs) {
    const normalized = normalizeRightStageFrame(frame)
    const key = rightStageFrameKey(normalized)
    if (!seen.has(key)) {
      seen.add(key)
      dedupedTabs.push(normalized)
    }
  }
  if (dedupedTabs.length === 0) return EMPTY_RIGHT_STAGE

  const activeKey = seen.has(stage.activeKey)
    ? stage.activeKey
    : (() => {
        const mruMatch = stage.mru.find((k) => seen.has(k))
        return mruMatch ?? rightStageFrameKey(dedupedTabs[0]!)
      })()
  const previewKey =
    stage.previewKey !== undefined && seen.has(stage.previewKey) ? stage.previewKey : undefined
  const mru = touchMru(stage.mru, dedupedTabs, activeKey)
  const bounded = evictToCapacity(dedupedTabs, activeKey, mru, previewKey)
  return {
    tabs: bounded.tabs,
    activeKey,
    mru: bounded.mru,
    ...(bounded.previewKey !== undefined ? { previewKey: bounded.previewKey } : {}),
  }
}

/**
 * Open or focus a tab in the right stage without reordering existing tabs.
 * - Existing key: updates frame metadata in place, activates it, and promotes preview -> pinned if `mode === 'pinned'`.
 * - New key with `mode === 'preview'` when `previewKey` exists: replaces the preview tab slot in place.
 * - New key otherwise: inserts immediately after the active tab and evicts the LRU tab when exceeding `MAX_RIGHT_STAGE_TABS`.
 */
export function openRightStageTab(
  stage: RightStageState,
  frame: RightStageFrame,
  opts?: { mode?: RightStageTabMode },
): RightStageState {
  const normalized = normalizeRightStageFrame(frame)
  const key = rightStageFrameKey(normalized)
  const mode: RightStageTabMode = opts?.mode ?? 'pinned'

  const existingIdx = stage.tabs.findIndex((t) => rightStageFrameKey(t) === key)
  if (existingIdx !== -1) {
    const existing = stage.tabs[existingIdx]!
    const nextPreviewKey =
      stage.previewKey === key
        ? mode === 'pinned'
          ? undefined
          : key
        : stage.previewKey
    const nextTabs = stage.tabs.slice()
    nextTabs[existingIdx] = normalized
    const nextMru = touchMru(stage.mru, nextTabs, key)
    if (
      isSameRightStageFrame(existing, normalized) &&
      stage.activeKey === key &&
      stage.previewKey === nextPreviewKey &&
      stringArraysEqual(stage.mru, nextMru)
    ) {
      return stage
    }
    return {
      tabs: nextTabs,
      activeKey: key,
      mru: nextMru,
      ...(nextPreviewKey !== undefined ? { previewKey: nextPreviewKey } : {}),
    }
  }

  if (mode === 'preview' && stage.previewKey !== undefined) {
    const previewIdx = stage.tabs.findIndex((t) => rightStageFrameKey(t) === stage.previewKey)
    if (previewIdx !== -1) {
      const nextTabs = stage.tabs.slice()
      nextTabs[previewIdx] = normalized
      const nextMru = touchMru(
        stage.mru.filter((k) => k !== stage.previewKey),
        nextTabs,
        key,
      )
      return {
        tabs: nextTabs,
        activeKey: key,
        mru: nextMru,
        previewKey: key,
      }
    }
  }

  const insertIdx = resolveInsertIndex(stage.tabs, stage.activeKey)
  const insertedTabs = [
    ...stage.tabs.slice(0, insertIdx),
    normalized,
    ...stage.tabs.slice(insertIdx),
  ]
  const insertedPreviewKey = mode === 'preview' ? key : stage.previewKey
  const insertedMru = touchMru(stage.mru, insertedTabs, key)
  const bounded = evictToCapacity(insertedTabs, key, insertedMru, insertedPreviewKey)
  return {
    tabs: bounded.tabs,
    activeKey: key,
    mru: bounded.mru,
    ...(bounded.previewKey !== undefined ? { previewKey: bounded.previewKey } : {}),
  }
}

export function activateRightStageTab(stage: RightStageState, key: string): RightStageState {
  if (!stage.tabs.some((t) => rightStageFrameKey(t) === key)) return stage
  const nextMru = touchMru(stage.mru, stage.tabs, key)
  if (stage.activeKey === key && stringArraysEqual(stage.mru, nextMru)) return stage
  return {
    tabs: stage.tabs,
    activeKey: key,
    mru: nextMru,
    ...(stage.previewKey !== undefined ? { previewKey: stage.previewKey } : {}),
  }
}

export function pinRightStageTab(stage: RightStageState, key: string): RightStageState {
  if (stage.previewKey !== key) return stage
  if (!stage.tabs.some((t) => rightStageFrameKey(t) === key)) return stage
  return {
    tabs: stage.tabs,
    activeKey: stage.activeKey,
    mru: stage.mru,
  }
}

/**
 * Reorder a right-stage tab to `toIndex` without changing `activeKey`, `mru`, or `previewKey`.
 * Non-finite indices or no-op moves return the original `stage` reference.
 */
export function reorderRightStageTab(
  stage: RightStageState,
  fromKey: string,
  toIndex: number,
): RightStageState {
  if (!Number.isFinite(toIndex) || stage.tabs.length < 2) return stage
  const fromIdx = stage.tabs.findIndex((t) => rightStageFrameKey(t) === fromKey)
  if (fromIdx === -1) return stage
  const clampedTo = Math.max(0, Math.min(stage.tabs.length - 1, Math.trunc(toIndex)))
  if (clampedTo === fromIdx) return stage
  const nextTabs = stage.tabs.slice()
  const [moved] = nextTabs.splice(fromIdx, 1)
  nextTabs.splice(clampedTo, 0, moved!)
  return {
    tabs: nextTabs,
    activeKey: stage.activeKey,
    mru: stage.mru,
    ...(stage.previewKey !== undefined ? { previewKey: stage.previewKey } : {}),
  }
}

export function closeRightStageTab(stage: RightStageState, key: string): RightStageState {
  const idx = stage.tabs.findIndex((t) => rightStageFrameKey(t) === key)
  if (idx === -1) return stage
  const nextTabs = [...stage.tabs.slice(0, idx), ...stage.tabs.slice(idx + 1)]
  if (nextTabs.length === 0) return EMPTY_RIGHT_STAGE

  const nextActiveKey = reconcileActiveKey(stage.tabs, nextTabs, stage.activeKey, stage.mru)
  const nextPreviewKey = stage.previewKey === key ? undefined : stage.previewKey
  const promoteKey = nextActiveKey !== stage.activeKey && nextActiveKey !== '' ? nextActiveKey : undefined
  return {
    tabs: nextTabs,
    activeKey: nextActiveKey,
    mru: touchMru(stage.mru, nextTabs, promoteKey),
    ...(nextPreviewKey !== undefined ? { previewKey: nextPreviewKey } : {}),
  }
}

export function closeOtherRightStageTabs(stage: RightStageState, keepKey: string): RightStageState {
  const kept = stage.tabs.find((t) => rightStageFrameKey(t) === keepKey)
  if (kept === undefined) return stage
  if (stage.tabs.length === 1 && stage.activeKey === keepKey) return stage
  const nextPreviewKey = stage.previewKey === keepKey ? keepKey : undefined
  return {
    tabs: [kept],
    activeKey: keepKey,
    mru: [keepKey],
    ...(nextPreviewKey !== undefined ? { previewKey: nextPreviewKey } : {}),
  }
}

export function closeRightStageTabsToRight(stage: RightStageState, pivotKey: string): RightStageState {
  const pivotIdx = stage.tabs.findIndex((t) => rightStageFrameKey(t) === pivotKey)
  if (pivotIdx === -1 || pivotIdx === stage.tabs.length - 1) return stage
  const nextTabs = stage.tabs.slice(0, pivotIdx + 1)
  const surviving = new Set(nextTabs.map(rightStageFrameKey))
  const nextActiveKey = surviving.has(stage.activeKey) ? stage.activeKey : pivotKey
  const nextPreviewKey =
    stage.previewKey !== undefined && surviving.has(stage.previewKey) ? stage.previewKey : undefined
  const promoteKey = nextActiveKey !== stage.activeKey && nextActiveKey !== '' ? nextActiveKey : undefined
  return {
    tabs: nextTabs,
    activeKey: nextActiveKey,
    mru: touchMru(stage.mru, nextTabs, promoteKey),
    ...(nextPreviewKey !== undefined ? { previewKey: nextPreviewKey } : {}),
  }
}

export function replaceActiveRightWorkbenchTab(
  stage: RightStageState,
  tab: string,
): RightStageState {
  const active = activeRightStageFrame(stage)
  if (active === undefined || active.kind !== 'workbench') return stage
  const normalizedTab = normalizeWorkbenchTab(tab)
  if (normalizeWorkbenchTab(active.tab) === normalizedTab) return stage
  const nextFrame: RightStageFrame =
    active.conversationId !== undefined
      ? { kind: 'workbench', conversationId: active.conversationId, tab: normalizedTab }
      : { kind: 'workbench', tab: normalizedTab }
  const nextKey = rightStageFrameKey(nextFrame)
  const existingIdx = stage.tabs.findIndex((t) => rightStageFrameKey(t) === nextKey)
  if (existingIdx !== -1) {
    return activateRightStageTab(stage, nextKey)
  }
  const activeIdx = stage.tabs.findIndex((t) => rightStageFrameKey(t) === stage.activeKey)
  if (activeIdx === -1) return stage
  const prevKey = stage.activeKey
  const nextTabs = stage.tabs.slice()
  nextTabs[activeIdx] = nextFrame
  const nextMru = touchMru(
    stage.mru.map((k) => (k === prevKey ? nextKey : k)),
    nextTabs,
    nextKey,
  )
  const nextPreviewKey = stage.previewKey === prevKey ? nextKey : stage.previewKey
  return {
    tabs: nextTabs,
    activeKey: nextKey,
    mru: nextMru,
    ...(nextPreviewKey !== undefined ? { previewKey: nextPreviewKey } : {}),
  }
}

/**
 * Atomically replace an existing right-stage tab (`fromKey`) with `frame`:
 * - `fromKey === nextKey`: updates frame metadata in place (preserving position, MRU, and `previewKey` unless `mode === 'pinned'`);
 * - `fromKey` open and `nextKey` not open: replaces `fromKey` in-place, migrating `previewKey` to `nextKey` unless `opts?.mode === 'pinned'` (which pins and clears `previewKey`);
 * - both `fromKey` and `nextKey` open: closes `fromKey` and focuses/updates `nextKey` (promoting to pinned if `opts?.mode === 'pinned'` or if `fromKey` was pinned);
 * - `fromKey` absent: falls back to `openRightStageTab(stage, frame, opts)`.
 */
export function replaceRightStageTab(
  stage: RightStageState,
  fromKey: string,
  frame: RightStageFrame,
  opts?: { mode?: RightStageTabMode },
): RightStageState {
  const normalized = normalizeRightStageFrame(frame)
  const nextKey = rightStageFrameKey(normalized)
  const fromIdx = stage.tabs.findIndex((t) => rightStageFrameKey(t) === fromKey)

  if (fromKey === nextKey) {
    if (fromIdx === -1) {
      return openRightStageTab(stage, normalized, opts)
    }
    const existing = stage.tabs[fromIdx]!
    const nextPreviewKey =
      stage.previewKey === fromKey && opts?.mode === 'pinned' ? undefined : stage.previewKey
    const nextTabs = stage.tabs.slice()
    nextTabs[fromIdx] = normalized
    const nextMru = touchMru(stage.mru, nextTabs, nextKey)
    if (
      isSameRightStageFrame(existing, normalized) &&
      stage.activeKey === nextKey &&
      stage.previewKey === nextPreviewKey &&
      stringArraysEqual(stage.mru, nextMru)
    ) {
      return stage
    }
    return {
      tabs: nextTabs,
      activeKey: nextKey,
      mru: nextMru,
      ...(nextPreviewKey !== undefined ? { previewKey: nextPreviewKey } : {}),
    }
  }

  const existingNextIdx = stage.tabs.findIndex((t) => rightStageFrameKey(t) === nextKey)

  if (fromIdx !== -1 && existingNextIdx === -1) {
    const nextTabs = stage.tabs.slice()
    nextTabs[fromIdx] = normalized
    const nextMru = touchMru(
      stage.mru.map((k) => (k === fromKey ? nextKey : k)),
      nextTabs,
      nextKey,
    )
    const nextPreviewKey =
      stage.previewKey === fromKey
        ? opts?.mode === 'pinned'
          ? undefined
          : nextKey
        : stage.previewKey
    return {
      tabs: nextTabs,
      activeKey: nextKey,
      mru: nextMru,
      ...(nextPreviewKey !== undefined ? { previewKey: nextPreviewKey } : {}),
    }
  }

  if (fromIdx !== -1 && existingNextIdx !== -1) {
    const fromWasPinned = stage.previewKey !== fromKey
    const withoutFrom = closeRightStageTab(stage, fromKey)
    const effectiveMode: RightStageTabMode =
      opts?.mode === 'pinned' || fromWasPinned ? 'pinned' : 'preview'
    return openRightStageTab(withoutFrom, normalized, { mode: effectiveMode })
  }

  return openRightStageTab(stage, normalized, opts)
}

export function replaceRightFrameParams(
  stage: RightStageState,
  frame: RightStageFrame,
): RightStageState {
  const normalized = normalizeRightStageFrame(frame)
  const key = rightStageFrameKey(normalized)
  const idx = stage.tabs.findIndex((t) => rightStageFrameKey(t) === key)
  if (idx === -1) return stage
  if (isSameRightStageFrame(stage.tabs[idx]!, normalized)) return stage
  const nextTabs = stage.tabs.slice()
  nextTabs[idx] = normalized
  return {
    ...stage,
    tabs: nextTabs,
  }
}

export function parsePluginWorkbenchTab(tab: string): { pluginId: string; panelId: string } | null {
  if (!tab.startsWith('plugin:')) return null
  const rest = tab.slice('plugin:'.length)
  const slashIdx = rest.lastIndexOf('/')
  if (slashIdx <= 0 || slashIdx >= rest.length - 1) return null
  return {
    pluginId: rest.slice(0, slashIdx),
    panelId: rest.slice(slashIdx + 1),
  }
}

export function pruneRightStageFrames(
  stage: RightStageState,
  shouldPrune: (frame: RightStageFrame) => boolean,
): RightStageState {
  const nextTabs = stage.tabs.filter((frame) => !shouldPrune(frame))
  if (nextTabs.length === stage.tabs.length) return stage
  if (nextTabs.length === 0) return EMPTY_RIGHT_STAGE
  const nextActiveKey = reconcileActiveKey(stage.tabs, nextTabs, stage.activeKey, stage.mru)
  const surviving = new Set(nextTabs.map(rightStageFrameKey))
  const nextPreviewKey =
    stage.previewKey !== undefined && surviving.has(stage.previewKey) ? stage.previewKey : undefined
  const promoteKey = nextActiveKey !== stage.activeKey && nextActiveKey !== '' ? nextActiveKey : undefined
  return {
    tabs: nextTabs,
    activeKey: nextActiveKey,
    mru: touchMru(stage.mru, nextTabs, promoteKey),
    ...(nextPreviewKey !== undefined ? { previewKey: nextPreviewKey } : {}),
  }
}

/**
 * Whether `frame` duplicates `primaryTarget` in the right stage.
 * Companion frames (`workbench` / `file` / `artifact`) never duplicate a primary target;
 * all 5 target kinds (`conversation` / `overview` / `screen` / `settings` / `agent`) match
 * via `isSameResolvedTarget` so exact duplicates are forbidden while distinct documents or
 * details of the same screen/center may stay open side-by-side.
 */
export function isDuplicateOfPrimaryTarget(
  frame: RightStageFrame,
  primaryTarget: ResolvedTarget,
): boolean {
  if (frame.kind === 'workbench' || frame.kind === 'file' || frame.kind === 'artifact') {
    return false
  }
  return isSameResolvedTarget(frame, primaryTarget)
}

/**
 * Exclude any right-stage frame that duplicates `primaryTarget` while preserving
 * companion `workbench` / `file` / `artifact` frames and distinct target frames.
 */
export function excludePrimaryTargetFrame(
  stage: RightStageState,
  primaryTarget: ResolvedTarget,
): RightStageState {
  return pruneRightStageFrames(stage, (frame) => isDuplicateOfPrimaryTarget(frame, primaryTarget))
}

/** Whether the frame is a conversation tab or a companion (`workbench` / `file` / `artifact`) bound to `conversationId`. */
function isConversationCompanionFrame(frame: RightStageFrame, conversationId: number): boolean {
  return 'conversationId' in frame && frame.conversationId === conversationId
}

export function removeConversationFromRightStage(
  stage: RightStageState,
  conversationId: number,
): RightStageState {
  return pruneRightStageFrames(stage, (frame) => isConversationCompanionFrame(frame, conversationId))
}

export function activeRightStageFrame(stage: RightStageState): RightStageFrame | undefined {
  if (stage.tabs.length === 0) return undefined
  if (stage.activeKey !== '') {
    const matched = stage.tabs.find((t) => rightStageFrameKey(t) === stage.activeKey)
    if (matched !== undefined) return matched
  }
  return stage.tabs[0]
}

export function activeRightConversationId(stage: RightStageState): number | undefined {
  const active = activeRightStageFrame(stage)
  return active?.kind === 'conversation' ? active.conversationId : undefined
}

export function rightStageFrameAsResolvedTarget(frame: RightStageFrame): ResolvedTarget | null {
  if (frame.kind === 'workbench' || frame.kind === 'file' || frame.kind === 'artifact') {
    return null
  }
  if (frame.kind === 'conversation') {
    return { kind: 'conversation', conversationId: frame.conversationId }
  }
  return frame
}

export function canPromoteRightFrame(frame: RightStageFrame): boolean {
  return rightStageFrameAsResolvedTarget(frame) !== null
}

export function rightStageActiveAsResolvedTarget(stage: RightStageState): ResolvedTarget | null {
  const active = activeRightStageFrame(stage)
  return active !== undefined ? rightStageFrameAsResolvedTarget(active) : null
}

export function activeRightWorkbenchTab(stage: RightStageState): string | undefined {
  const active = activeRightStageFrame(stage)
  if (active?.kind === 'workbench') return normalizeWorkbenchTab(active.tab)
  return undefined
}

export function isActiveRightWorkbench(stage: RightStageState): boolean {
  return activeRightStageFrame(stage)?.kind === 'workbench'
}

export function resolveRightWorkbenchConversationId(
  frame: RightStageFrame,
  primaryConversationId: number | undefined,
): number | undefined {
  if (frame.kind === 'workbench') {
    return frame.conversationId ?? primaryConversationId
  }
  if (frame.kind === 'conversation' || frame.kind === 'file') {
    return frame.conversationId
  }
  if (frame.kind === 'artifact') {
    return frame.conversationId ?? primaryConversationId
  }
  return primaryConversationId
}

export function collectRightStageConversationIds(stage: RightStageState): number[] {
  const ids: number[] = []
  const seen = new Set<number>()
  for (const frame of stage.tabs) {
    const id = 'conversationId' in frame ? frame.conversationId : undefined
    if (id !== undefined && !seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  return ids
}

/** Collect only dedicated `kind === 'conversation'` frame IDs (excludes file/artifact/workbench bindings). */
export function collectRightStageConversationFrameIds(stage: RightStageState): number[] {
  const ids: number[] = []
  const seen = new Set<number>()
  for (const frame of stage.tabs) {
    if (frame.kind === 'conversation' && !seen.has(frame.conversationId)) {
      seen.add(frame.conversationId)
      ids.push(frame.conversationId)
    }
  }
  return ids
}

export function computeRightStageKeptAliveKeys(
  stage: RightStageState,
  limit = MAX_RIGHT_STAGE_KEEPALIVE_FRAMES,
): Set<string> {
  const kept = new Set<string>()
  if (limit <= 0 || stage.tabs.length === 0) return kept
  const validKeys = new Set(stage.tabs.map(rightStageFrameKey))
  if (stage.activeKey !== '' && validKeys.has(stage.activeKey)) {
    kept.add(stage.activeKey)
  }
  for (const key of stage.mru) {
    if (kept.size >= limit) break
    if (validKeys.has(key)) kept.add(key)
  }
  for (const frame of stage.tabs) {
    if (kept.size >= limit) break
    kept.add(rightStageFrameKey(frame))
  }
  return kept
}

export function isOpeningCenterDrawer(
  prev: RightStageFrame | ResolvedTarget,
  next: RightStageFrame | ResolvedTarget,
): boolean {
  if (prev.kind !== next.kind) return false
  if (prev.kind === 'plugins' && next.kind === 'plugins') {
    const prevPluginEmpty = prev.pluginId === undefined && prev.coreOwner === undefined
    const nextHasItem = next.pluginId !== undefined || next.coreOwner !== undefined
    return prevPluginEmpty && nextHasItem
  }
  if (prev.kind === 'profiles' && next.kind === 'profiles') {
    return (
      (prev.profileId === undefined && next.profileId !== undefined) ||
      (prev.templateId === undefined && next.templateId !== undefined)
    )
  }
  if (prev.kind === 'skills' && next.kind === 'skills') {
    return prev.skillId === undefined && next.skillId !== undefined
  }
  if (prev.kind === 'nodes' && next.kind === 'nodes') {
    return prev.nodeId === undefined && next.nodeId !== undefined
  }
  if (prev.kind === 'models' && next.kind === 'models') {
    return prev.providerId === undefined && next.providerId !== undefined
  }
  return false
}

export function isSkillsScopeChanged(
  prev: RightStageFrame | ResolvedTarget,
  next: RightStageFrame | ResolvedTarget,
): boolean {
  return (
    prev.kind === 'skills' &&
    next.kind === 'skills' &&
    (prev.nodeId ?? undefined) !== (next.nodeId ?? undefined)
  )
}

export function shouldPushRightStageFrameHistory(
  prevFrame: RightStageFrame | null | undefined,
  nextFrame: RightStageFrame | null | undefined,
): boolean {
  const prev = prevFrame != null ? normalizeRightStageFrame(prevFrame) : undefined
  const next = nextFrame != null ? normalizeRightStageFrame(nextFrame) : undefined
  if (prev === undefined && next === undefined) return false
  if (prev === undefined || next === undefined) return next !== undefined
  if (isSameRightStageFrame(prev, next)) return false
  if (!isSameRightStageFrameIdentity(prev, next)) return true
  if (isOpeningCenterDrawer(prev, next)) return true
  if (isSkillsScopeChanged(prev, next)) return true
  return false
}

export interface RememberedTabRightStage {
  readonly stage: RightStageState
  readonly collapsed: boolean
  readonly maximized: boolean
}

export function isSameRememberedTabRightStage(
  a: RememberedTabRightStage | undefined,
  b: RememberedTabRightStage | undefined,
): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return (
    a.collapsed === b.collapsed &&
    a.maximized === b.maximized &&
    isSameRightStageState(a.stage, b.stage)
  )
}

/**
 * Placement of a live stage after frames were dropped from it: collapse and maximize both reset once it is empty.
 */
export function rightStagePlacementAfterDroppingFrames(
  live: { rightCollapsed: boolean; rightMaximized: boolean },
  stage: RightStageState,
): RememberedTabRightStage {
  return {
    stage,
    collapsed: stage.tabs.length > 0 && live.rightCollapsed,
    maximized: stage.tabs.length > 0 && !live.rightCollapsed && live.rightMaximized,
  }
}

/**
 * Companion placement a primary tab returns to: its remembered stage minus the frame duplicating the primary,
 * remembered collapse honored on inline desktop only (narrow overlay stages always start collapsed so mobile
 * never pops an unexpected modal). `null` when nothing is left to show.
 */
export function restoreRememberedRightStage(
  remembered: RememberedTabRightStage | undefined,
  primaryTarget: ResolvedTarget,
  inlineDesktop: boolean,
): RememberedTabRightStage | null {
  if (remembered === undefined || remembered.stage.tabs.length === 0) return null
  const stage = excludePrimaryTargetFrame(remembered.stage, primaryTarget)
  if (stage.tabs.length === 0) return null
  const collapsed = inlineDesktop ? remembered.collapsed : true
  return { stage, collapsed, maximized: inlineDesktop && !collapsed && remembered.maximized }
}

/**
 * Remember any primary workspace tab's companion right-stage tab group, collapsed flag,
 * and maximized state in a bounded LRU map keyed by canonical `tabKey`.
 * Empty stages delete the entry so closed stages stay closed on return.
 */
export function setRememberedTabRightStage(
  memory: Map<string, RememberedTabRightStage>,
  tabKey: string,
  stage: RightStageState,
  collapsed = false,
  maximized = false,
  maxEntries = MAX_REMEMBERED_TAB_RIGHT_STAGES,
): void {
  const normalized = normalizeRightStageState(stage)
  if (normalized.tabs.length === 0) {
    memory.delete(tabKey)
    return
  }
  const effectiveMaximized = collapsed ? false : maximized
  memory.delete(tabKey)
  memory.set(tabKey, { stage: normalized, collapsed, maximized: effectiveMaximized })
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
  if (existing === undefined) return undefined
  memory.delete(tabKey)
  memory.set(tabKey, existing)
  return {
    stage: normalizeRightStageState(existing.stage),
    collapsed: existing.collapsed,
    maximized: existing.maximized,
  }
}

export function pruneConversationFromRightStageMemory(
  memory: Map<string, RememberedTabRightStage>,
  deletedConversationId: number,
): boolean {
  return pruneRightStageMemory(memory, {
    shouldPruneTabKey: (tabKey) => tabKey === `c/${deletedConversationId}`,
    shouldPruneFrame: (frame) => isConversationCompanionFrame(frame, deletedConversationId),
  })
}

export function pruneRightStageMemory(
  memory: Map<string, RememberedTabRightStage>,
  options: {
    shouldPruneTabKey?: (tabKey: string) => boolean
    shouldPruneFrame?: (frame: RightStageFrame) => boolean
  },
): boolean {
  let changed = false
  for (const [key, entry] of Array.from(memory.entries())) {
    if (options.shouldPruneTabKey?.(key) === true) {
      memory.delete(key)
      changed = true
      continue
    }
    if (options.shouldPruneFrame !== undefined) {
      const pruned = pruneRightStageFrames(entry.stage, options.shouldPruneFrame)
      if (pruned.tabs.length === 0) {
        memory.delete(key)
        changed = true
      } else if (!isSameRightStageState(pruned, entry.stage)) {
        memory.set(key, {
          stage: pruned,
          collapsed: entry.collapsed,
          maximized: entry.collapsed ? false : entry.maximized,
        })
        changed = true
      }
    }
  }
  return changed
}
