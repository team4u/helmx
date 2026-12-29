/**
 * Pure domain model & dual-tier persistence codec (`UiStateStore` session + local)
 * for unified workspace scenes (`WorkspaceScene`).
 */
import { isPlainObject, type ScreenSpec } from '@helmx/protocol/browser'
import type { TabStripItem, UiStateStore } from '@helmx/ui'
import { isConversationArchived } from '../conversation/archive-model.js'
import {
  buildWorkspaceTabItem,
  createEmptyWorkspaceTabsState,
  isPersistableWorkspaceTabKey, isTopicTabKey,
  isRightStageFramePruned,
  isWorkspaceTabKeyPruned,
  isWorkspaceTargetPruned,
  MAX_PERSISTED_WORKSPACE_TABS,
  MAX_RECENTLY_CLOSED_WORKSPACE_TABS,
  parseScreenTabKey,
  parseWorkspaceTabKeyToTarget,
  pruneClosedEntryRight,
  resolveLockedRightStageForTarget,
  resolveWorkspaceTabTarget,
  targetToWorkspaceTabKey,
  type ClosedWorkspaceTabEntry,
  type ConversationActivityBaseline,
  type WorkspaceTabsCatalog,
  type WorkspaceTabsControllerState,
} from '../shell/workspace-tabs-model.js'
import {
  EMPTY_RIGHT_STAGE,
  excludePrimaryTargetFrame,
  normalizeRightStageState,
  provisionalRightStageFrame,
  pruneRightStageFrames,
  restoreRememberedRightStage,
  rightStageFrameKey,
  setRememberedTabRightStage,
  trimRememberedStages,
  withoutRightStageEntryAnchors,
  type RememberedTabRightStage,
  type RightStageFrame,
} from './right-stage-model.js'
import { rightLayout, selectLocationFrame, type RightLayout } from './workspace-transition.js'
import { normalizeTabMru } from './tab-mru.js'
import { isSpaceTargetAvailable, type SpaceTargetInput } from './space-navigation.js'
import { isPrototypeParamKey, isSameResolvedTarget, type QualifiedUiSpec, type ResolvedTarget } from './types.js'
import {
  formatResolvedTargetToken,
  formatRightFrameToken,
  parseResolvedTargetToken,
  parseRightFrameToken,
  type WorkspaceLocationState,
} from './url-hash-model.js'

export const WORKSPACE_SCENE_STATE_KEY = 'workspace-scene'
export const WORKSPACE_SCENE_MAX_BYTES = 128 * 1024
export const WORKSPACE_SCENE_ADDRESS = Object.freeze({ owner: 'host', key: WORKSPACE_SCENE_STATE_KEY })

const MAX_LABEL_LENGTH = 256
const UI_STATE_ENVELOPE_HEADROOM_BYTES = 64

export interface PersistedTabRightStage {
  tabs: string[]
  activeKey: string
  mru: string[]
  previewKey?: string
  collapsed: boolean
  maximized: boolean
}

export interface PersistedClosedTabScene {
  key: string
  label: string
  targetToken: string
  right?: PersistedTabRightStage
}

export interface PersistedTabScene extends PersistedClosedTabScene {
  preview?: boolean
}

export interface WorkspaceSceneSnapshot {
  version: 2
  activeKey: string
  tabs: PersistedTabScene[]
  mru: string[]
  recentlyClosed: PersistedClosedTabScene[]
  rightLockKey?: string
}

export interface SerializeWorkspaceSceneInput {
  readonly workspaceTabs: WorkspaceTabsControllerState
  readonly tabRightMemory: ReadonlyMap<string, RememberedTabRightStage>
  readonly activePrimaryTarget?: ResolvedTarget
  readonly activeRightStage?: RememberedTabRightStage
  readonly rightLockKey?: string | null
  readonly screens?: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>
}

export interface BootSceneResolution extends RightLayout {
  readonly primaryTarget: ResolvedTarget
  readonly tabRightMemory: Map<string, RememberedTabRightStage>
}

export interface HomeLandingSceneCandidate extends RightLayout {
  readonly tabKey: string
  readonly target: ResolvedTarget
}

function doesTabKeyMatchTargetStructurally(key: string, parsedTarget: ResolvedTarget): boolean {
  if (!key.startsWith('screen:')) return targetToWorkspaceTabKey(parsedTarget) === key
  const keyTarget = parseScreenTabKey(key)
  if (!keyTarget || parsedTarget.kind !== 'screen' || keyTarget.pluginId !== parsedTarget.pluginId || keyTarget.screenId !== parsedTarget.screenId) {
    return false
  }
  return !keyTarget.params || (parsedTarget.params !== undefined && Object.entries(keyTarget.params).every(([k, v]) => parsedTarget.params![k] === v))
}

const resolveActiveKey = (preferred: string, valid: ReadonlySet<string>, mru: ReadonlyArray<string>, first?: string): string =>
  valid.has(preferred) ? preferred : (mru[0] ?? first ?? '')

let cachedEncoder: TextEncoder | undefined
function jsonUtf8Bytes(value: unknown): number {
  const json = JSON.stringify(value)
  if (typeof TextEncoder !== 'undefined') return (cachedEncoder ??= new TextEncoder()).encode(json).byteLength
  return json.length * 2
}

export function serializeTabRightStage(entry: RememberedTabRightStage | undefined): PersistedTabRightStage | undefined {
  if (!entry) return undefined
  const stage = normalizeRightStageState(withoutRightStageEntryAnchors(entry.stage))
  return stage.tabs.length ? encodeStage({ ...entry, stage }) : undefined
}

function encodeStage({ stage: n, collapsed, maximized }: RememberedTabRightStage): PersistedTabRightStage {
  return {
    tabs: n.tabs.map((f) => formatRightFrameToken(f, { includeScreenParams: true })),
    activeKey: n.activeKey,
    mru: [...n.mru],
    ...(n.previewKey !== undefined ? { previewKey: n.previewKey } : {}),
    collapsed,
    maximized: !collapsed && maximized,
  }
}

export function hydrateTabRightStage(raw: unknown): RememberedTabRightStage | undefined {
  if (!isPlainObject(raw) || !Array.isArray(raw['tabs'])) return undefined
  const frames: RightStageFrame[] = []
  const seen = new Set<string>()
  for (const item of raw['tabs']) {
    if (frames.length >= MAX_PERSISTED_WORKSPACE_TABS) break
    if (typeof item !== 'string' || item === '') continue
    const parsedFrame = parseRightFrameToken(item)
    if (!parsedFrame) continue
    // Before plugin screen specs are loaded, keep distinct screen documents apart by
    // a provisional key; reconcile rekeys them to canonical workspaceTabs keys.
    const frame = provisionalRightStageFrame(parsedFrame)
    const k = rightStageFrameKey(frame)
    if (!seen.has(k)) { seen.add(k); frames.push(frame) }
  }
  if (frames.length === 0) return undefined
  const resolveFrameKey = (key: unknown): string => {
    if (typeof key !== 'string') return ''
    if (seen.has(key) || !key.startsWith('views:')) return key
    // The persisted key may omit screen route params used by a provisional frame before the catalog arrives.
    const screenKey = `screen:${key.slice('views:'.length)}`
    const frame = frames.find((item) => item.kind === 'screen' && doesTabKeyMatchTargetStructurally(screenKey, item))
    return frame ? rightStageFrameKey(frame) : key
  }
  const previewKey = resolveFrameKey(raw['previewKey'])
  const stage = normalizeRightStageState({
    tabs: frames,
    activeKey: resolveFrameKey(raw['activeKey']),
    mru: Array.isArray(raw['mru']) ? raw['mru'].map(resolveFrameKey) : [],
    ...(previewKey !== '' ? { previewKey } : {}),
  })
  if (stage.tabs.length === 0) return undefined
  const collapsed = raw['collapsed'] === true
  return { stage, collapsed, maximized: collapsed ? false : raw['maximized'] === true }
}

function parsePersistedTabRightStage(raw: unknown): PersistedTabRightStage | undefined {
  const entry = hydrateTabRightStage(raw)
  return entry && encodeStage({ ...entry, stage: withoutRightStageEntryAnchors(entry.stage) })
}

function parsePersistedTabEntry(raw: unknown, allowKey: (k: string) => boolean, includePreview: boolean): PersistedTabScene | null {
  if (!isPlainObject(raw)) return null
  const { key, label, targetToken } = raw
  if (typeof key !== 'string' || typeof label !== 'string' || typeof targetToken !== 'string' || !allowKey(key)) return null
  const parsedTarget = parseResolvedTargetToken(targetToken)
  if (!parsedTarget || !doesTabKeyMatchTargetStructurally(key, parsedTarget)) return null
  const right = raw['right'] !== undefined ? parsePersistedTabRightStage(raw['right']) : undefined
  return formatEntry(key, label, parsedTarget, right, includePreview && raw['preview'] === true)
}

export function parseWorkspaceSceneSnapshot(raw: unknown): WorkspaceSceneSnapshot | undefined {
  if (!isPlainObject(raw) || raw['version'] !== 2 || !Array.isArray(raw['tabs'])) return undefined
  const seen = new Set<string>()
  const readTabs = (entries: unknown, limit: number, open: boolean): PersistedTabScene[] => {
    const result: PersistedTabScene[] = []
    if (!Array.isArray(entries)) return result
    const valid = (key: string) => !seen.has(key) && (open
      ? !isPrototypeParamKey(key) && (isTopicTabKey(key) || parseWorkspaceTabKeyToTarget(key) !== null)
      : isPersistableWorkspaceTabKey(key))
    for (const item of entries) {
      if (result.length >= limit) break
      const entry = parsePersistedTabEntry(item, valid, open)
      if (!entry) continue
      seen.add(entry.key)
      result.push(entry)
    }
    return result
  }
  const tabs = readTabs(raw['tabs'], MAX_PERSISTED_WORKSPACE_TABS, true)
  const mru = normalizeTabMru(Array.isArray(raw['mru']) ? raw['mru'] : [], seen, seen)
  const activeKey = resolveActiveKey(typeof raw['activeKey'] === 'string' ? raw['activeKey'] : '', seen, mru, tabs[0]?.key)
  const recentlyClosed = readTabs(raw['recentlyClosed'], MAX_RECENTLY_CLOSED_WORKSPACE_TABS, false)
  const lock = raw['rightLockKey']
  const rightLockKey = typeof lock === 'string' && tabs.some(t => t.key === lock && t.right) ? lock : undefined
  return { version: 2, activeKey, tabs, mru, recentlyClosed, ...(rightLockKey && { rightLockKey }) }
}

export const isWorkspaceSceneEmpty = (s: WorkspaceSceneSnapshot): boolean =>
  s.tabs.length === 0 && s.recentlyClosed.length === 0

function fitSnapshotToMaxBytes(snapshot: WorkspaceSceneSnapshot, maxBytes = WORKSPACE_SCENE_MAX_BYTES): WorkspaceSceneSnapshot {
  const budget = Math.max(0, maxBytes - UI_STATE_ENVELOPE_HEADROOM_BYTES)
  if (jsonUtf8Bytes(snapshot) <= budget) return snapshot
  const copy: WorkspaceSceneSnapshot = {
    ...snapshot, tabs: snapshot.tabs.map((t) => ({ ...t })), mru: [...snapshot.mru], recentlyClosed: snapshot.recentlyClosed.map((c) => ({ ...c })),
  }
  while (copy.recentlyClosed.length > 0 && jsonUtf8Bytes(copy) > budget) copy.recentlyClosed.pop()
  const mruRank = new Map(copy.mru.map((k, i) => [k, i]))
  const oldest = copy.tabs.filter((t) => t.key !== copy.activeKey && t.key !== copy.rightLockKey && t.right !== undefined).sort((a, b) => (mruRank.get(b.key) ?? 999) - (mruRank.get(a.key) ?? 999))
  for (const tab of oldest) { if (jsonUtf8Bytes(copy) <= budget) break; delete tab.right }
  if (jsonUtf8Bytes(copy) > budget) {
    for (const key of [...copy.mru].reverse()) {
      if (key === copy.activeKey || key === copy.rightLockKey) continue
      copy.tabs = copy.tabs.filter(tab => tab.key !== key)
      copy.mru = copy.mru.filter(k => k !== key)
      if (jsonUtf8Bytes(copy) <= budget) break
    }
  }
  return copy
}

const formatEntry = (key: string, label: string, target: ResolvedTarget, right?: PersistedTabRightStage, preview = false): PersistedTabScene => ({
  key, label: target.kind === 'agent' ? '' : label.trim().slice(0, MAX_LABEL_LENGTH), targetToken: formatResolvedTargetToken(target),
  ...(preview ? { preview: true } : {}),
  ...(right !== undefined ? { right } : {}),
})

// Prepare each document and its companion once. Each storage tier selects owners
// independently before applying the tab and byte budgets.
function sceneWriter(input: SerializeWorkspaceSceneInput) {
  const { workspaceTabs, tabRightMemory, activePrimaryTarget, activeRightStage, rightLockKey, screens } = input
  const primary = activePrimaryTarget && targetToWorkspaceTabKey(activePrimaryTarget, screens)
  const tabs = new Map<string, PersistedTabScene>()
  const closed: PersistedClosedTabScene[] = []
  const local = new Set<string>()
  for (const { key, fixed, preview, label } of workspaceTabs.strip.tabs) {
    if (tabs.size >= MAX_PERSISTED_WORKSPACE_TABS && local.size >= MAX_PERSISTED_WORKSPACE_TABS) break
    const durable = !fixed && !preview && !key.startsWith('agent:')
    if (tabs.size >= MAX_PERSISTED_WORKSPACE_TABS && !durable) continue
    if (tabs.has(key) || (!isTopicTabKey(key) && !parseWorkspaceTabKeyToTarget(key))) continue
    const target = key === primary ? activePrimaryTarget : resolveWorkspaceTabTarget(workspaceTabs, key)
    if (!target) continue
    const right = key === (rightLockKey ?? primary) && activeRightStage ? activeRightStage : tabRightMemory.get(key)
    tabs.set(key, formatEntry(key, label, target, serializeTabRightStage(right), preview))
    if (durable) local.add(key)
  }
  const seen = new Set<string>()
  for (const { key, label, target, right } of workspaceTabs.recentlyClosed) {
    if (seen.has(key) || !isPersistableWorkspaceTabKey(key)) continue
    seen.add(key)
    closed.push(formatEntry(key, label, target, serializeTabRightStage(right)))
  }
  return (tier: 'session' | 'local') => {
    const keys = [...(tier === 'local' ? local : tabs.keys())].slice(0, MAX_PERSISTED_WORKSPACE_TABS)
    const included = new Set(keys)
    const mru = normalizeTabMru(workspaceTabs.strip.mru, included, keys)
    const activeKey = resolveActiveKey(primary && included.has(primary) ? primary : workspaceTabs.strip.activeKey, included, mru)
    const forTier = (entry: PersistedTabScene) => {
      if (tier === 'session' || !entry.right?.tabs.some(token => token.startsWith('a/'))) return entry
      const right = parsePersistedTabRightStage({ ...entry.right, tabs: entry.right.tabs.filter(token => !token.startsWith('a/')) })
      return { ...entry, right }
    }
    const recentlyClosed = closed.filter(entry => !included.has(entry.key) && (tier === 'session' || !isTopicTabKey(entry.key)))
      .slice(0, MAX_RECENTLY_CLOSED_WORKSPACE_TABS).map(forTier)
    const stored = keys.map(key => forTier(tabs.get(key)!))
    return fitSnapshotToMaxBytes({
      version: 2, activeKey, tabs: stored, mru, recentlyClosed,
      ...(rightLockKey && stored.some(tab => tab.key === rightLockKey && tab.right) && { rightLockKey }),
    })
  }
}

export const serializeWorkspaceSceneSnapshot = (input: SerializeWorkspaceSceneInput, mode: 'session' | 'local' = 'session') => sceneWriter(input)(mode)

export const loadWorkspaceScene = (uiState: UiStateStore): WorkspaceSceneSnapshot | undefined =>
  uiState.get<WorkspaceSceneSnapshot | undefined>(WORKSPACE_SCENE_ADDRESS, undefined, { tier: 'hybrid', parse: parseWorkspaceSceneSnapshot })

export function saveWorkspaceScene(uiState: UiStateStore, input: SerializeWorkspaceSceneInput): void {
  const snapshotFor = sceneWriter(input)
  for (const tier of ['local', 'session'] as const) {
    const snapshot = snapshotFor(tier)
    if (isWorkspaceSceneEmpty(snapshot)) uiState.clear(WORKSPACE_SCENE_ADDRESS, { tier })
    else uiState.set(WORKSPACE_SCENE_ADDRESS, snapshot, { tier, debounceMs: 0, maxBytes: WORKSPACE_SCENE_MAX_BYTES })
  }
}

export function hydrateTabRightMemoryFromScene(snapshot: WorkspaceSceneSnapshot | undefined, liveKey?: string): Map<string, RememberedTabRightStage> {
  const memory = new Map<string, RememberedTabRightStage>()
  if (!snapshot) return memory
  const byKey = new Map(snapshot.tabs.filter(tab => tab.key !== liveKey).map(tab => [tab.key, tab.right]))
  const order = normalizeTabMru(snapshot.mru, new Set(byKey.keys()), byKey.keys())
  for (const key of order.reverse()) {
    const entry = hydrateTabRightStage(byKey.get(key))
    if (entry) setRememberedTabRightStage(memory, key, entry.stage, entry.collapsed, entry.maximized)
  }
  // Bare home still has to validate its owner against the catalog before trimming.
  if (liveKey !== undefined) trimRememberedStages(memory, [])
  return memory
}

export function hydrateWorkspaceTabsFromScene(snapshot: WorkspaceSceneSnapshot | undefined, catalog?: WorkspaceTabsCatalog): WorkspaceTabsControllerState {
  if (!snapshot) return createEmptyWorkspaceTabsState()
  const targetByKey: Record<string, ResolvedTarget> = {}
  const persistedLabels: Record<string, string> = {}
  const conversationBaselines: Record<number, ConversationActivityBaseline> = {}
  const stripTabs: TabStripItem[] = []
  for (const entry of snapshot.tabs) {
    const target = parseResolvedTargetToken(entry.targetToken) ?? parseWorkspaceTabKeyToTarget(entry.key)
    if (!target || (catalog && isWorkspaceTabKeyPruned(entry.key, catalog))) continue
    targetByKey[entry.key] = target
    if (entry.label !== '') persistedLabels[entry.key] = entry.label
    if (target.kind === 'conversation' && catalog) {
      const conv = catalog.conversations.find((c) => c.id === target.conversationId)
      if (conv) conversationBaselines[conv.id] = { completionSeq: conv.completionSeq, updatedAt: conv.updatedAt }
    }
    const baseItem: TabStripItem = catalog
      ? buildWorkspaceTabItem(entry.key, catalog, entry.key === snapshot.activeKey, entry.label, undefined, snapshot.activeKey, target)
      : { key: entry.key, label: entry.label || entry.key, title: entry.label || entry.key }
    stripTabs.push({ ...baseItem, fixed: false, preview: entry.preview === true })
  }
  const openKeys = new Set(stripTabs.map((t) => t.key))
  const mru = normalizeTabMru(snapshot.mru, openKeys, stripTabs.map((t) => t.key))
  const activeKey = resolveActiveKey(snapshot.activeKey, openKeys, mru, stripTabs[0]?.key)
  const recentlyClosed: ClosedWorkspaceTabEntry[] = []
  for (const closed of snapshot.recentlyClosed) {
    if (openKeys.has(closed.key) || (catalog && isWorkspaceTabKeyPruned(closed.key, catalog))) continue
    const target = parseResolvedTargetToken(closed.targetToken) ?? parseWorkspaceTabKeyToTarget(closed.key)
    if (!target) continue
    const right = hydrateTabRightStage(closed.right)
    const entry: ClosedWorkspaceTabEntry = { key: closed.key, target, label: closed.label, ...(right ? { right } : {}) }
    recentlyClosed.push(catalog ? pruneClosedEntryRight(entry, (f) => isRightStageFramePruned(f, catalog)) : entry)
  }
  if (stripTabs.length === 0 && recentlyClosed.length === 0) return createEmptyWorkspaceTabsState()
  return { strip: { tabs: stripTabs, activeKey, mru }, targetByKey, persistedLabels, conversationBaselines, suppressedAutoPinKeys: [], recentlyClosed }
}

export function resolveBootSceneFromUrl(
  bootLocation: WorkspaceLocationState,
  snapshot: WorkspaceSceneSnapshot | undefined,
  options: { inlineDesktop: boolean },
): BootSceneResolution {
  const primaryTarget = bootLocation.primaryTarget
  let activeTabKey = targetToWorkspaceTabKey(primaryTarget)
  if (primaryTarget.kind === 'screen' && snapshot) {
    const matched =
      snapshot.tabs.find((t) => { const p = parseResolvedTargetToken(t.targetToken); return p !== null && isSameResolvedTarget(p, primaryTarget) }) ??
      snapshot.tabs.find((t) => t.key.includes('?') && doesTabKeyMatchTargetStructurally(t.key, primaryTarget))
    if (matched) activeTabKey = matched.key
  }
  // The live workbench does not consume any of the parked entries' LRU budget.
  const locked = snapshot?.tabs.find(tab => tab.key === snapshot.rightLockKey && tab.right)
  const rightLockKey = locked?.key ?? null
  const saved = hydrateTabRightStage((locked ?? snapshot?.tabs.find(tab => tab.key === activeTabKey))?.right)
  const tabRightMemory = hydrateTabRightMemoryFromScene(snapshot, rightLockKey ?? activeTabKey)
  const base = saved?.stage ?? EMPTY_RIGHT_STAGE
  const stage = rightLockKey ? base : excludePrimaryTargetFrame(base, primaryTarget)
  const selected = selectLocationFrame(stage, primaryTarget, bootLocation.rightFrame, options.inlineDesktop && !!saved?.maximized)
  return { primaryTarget, tabRightMemory, ...rightLayout(selected, rightLockKey) }
}

export function resolveHomeLandingFromScene(
  snapshot: WorkspaceSceneSnapshot | undefined,
  catalog: WorkspaceTabsCatalog,
  spaceInput: SpaceTargetInput,
  options: { inlineDesktop: boolean },
): HomeLandingSceneCandidate | null {
  if (!snapshot || snapshot.activeKey === '') return null
  const activeTab = snapshot.tabs.find((t) => t.key === snapshot.activeKey)
  if (!activeTab) return null
  const target = parseResolvedTargetToken(activeTab.targetToken)
  if (!target || isWorkspaceTargetPruned(target, catalog)) return null
  if (target.kind === 'conversation') {
    const conv = catalog.conversations.find((c) => c.id === target.conversationId)
    if (!conv || isConversationArchived(conv)) return null
  } else if ((target.kind === 'agent' || (target.kind === 'screen' && catalog.pluginsLoaded)) && !isSpaceTargetAvailable(target, spaceInput)) {
    return null
  }
  const home = { tabKey: activeTab.key, target }
  function restore(right?: PersistedTabRightStage) {
    const saved = hydrateTabRightStage(right)
    if (!saved) return
    const stage = pruneRightStageFrames(saved.stage, frame => isRightStageFramePruned(frame, catalog))
    if (stage.tabs.length) return { ...saved, stage }
  }
  const source = snapshot.tabs.find(tab => tab.key === snapshot.rightLockKey && !isWorkspaceTabKeyPruned(tab.key, catalog))
  const locked = restore(source?.right)
  if (!source || !locked) return { ...home, ...rightLayout(restoreRememberedRightStage(restore(activeTab.right), target, options.inlineDesktop)) }
  const result = resolveLockedRightStageForTarget(locked.stage, target, catalog.groupedUi.screens)
  const collapsed = result.kind === 'all-duplicate' || !options.inlineDesktop || locked.collapsed
  const stage = result.kind === 'switch' ? result.stage : locked.stage
  return { ...home, ...rightLayout({ stage, collapsed, maximized: !collapsed && locked.maximized }, source.key) }
}
