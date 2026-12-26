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
  isPersistableWorkspaceTabKey,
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
  MAX_REMEMBERED_TAB_RIGHT_STAGES,
  MAX_RIGHT_STAGE_TABS,
  normalizeRightStageState,
  provisionalRightStageFrame,
  pruneRightStageFrames,
  restoreRememberedRightStage,
  rightStageFrameKey,
  rightStageFrameAsResolvedTarget,
  setRememberedTabRightStage,
  withoutRightStageEntryAnchors,
  type RememberedTabRightStage,
  type RightStageFrame,
} from './right-stage-model.js'
import { parsePersistedSplitGroup, serializeSplitGroup, type PersistedWorkspaceGroup, type WorkspaceGroup, type WorkspaceGroups } from './split-group-model.js'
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
  version: 1
  activeKey: string
  tabs: PersistedTabScene[]
  mru: string[]
  recentlyClosed: PersistedClosedTabScene[]
  lockedRight?: PersistedTabRightStage
  splitGroups?: Record<string, PersistedWorkspaceGroup>
  memberRight?: Record<string, PersistedTabRightStage>
}

export interface SerializeWorkspaceSceneInput {
  readonly workspaceTabs: WorkspaceTabsControllerState
  readonly tabRightMemory: ReadonlyMap<string, RememberedTabRightStage>
  readonly activePrimaryTarget?: ResolvedTarget
  readonly activeRightStage?: RememberedTabRightStage
  readonly rightLocked?: boolean
  readonly suspendedLockedRight?: RememberedTabRightStage
  readonly splitGroups?: WorkspaceGroups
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
    if (frames.length >= MAX_RIGHT_STAGE_TABS) break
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

const groupIdFromKey = (key: string): string | undefined => key.startsWith('group:') ? key.slice(6) : undefined

function parsePersistedTabEntry(raw: unknown, allowKey: (k: string) => boolean, includePreview: boolean): PersistedTabScene | null {
  if (!isPlainObject(raw)) return null
  const { key, label, targetToken } = raw
  if (typeof key !== 'string' || typeof label !== 'string' || typeof targetToken !== 'string' || !allowKey(key)) return null
  const parsedTarget = parseResolvedTargetToken(targetToken)
  if (!parsedTarget || !doesTabKeyMatchTargetStructurally(key, parsedTarget)) return null
  const right = parsedTarget.kind !== 'group' && raw['right'] !== undefined ? parsePersistedTabRightStage(raw['right']) : undefined
  return formatEntry(key, label, parsedTarget, right, includePreview && raw['preview'] === true)
}

export function parseWorkspaceSceneSnapshot(raw: unknown): WorkspaceSceneSnapshot | undefined {
  if (!isPlainObject(raw) || raw['version'] !== 1 || !Array.isArray(raw['tabs'])) return undefined
  const splitGroups: Record<string, PersistedWorkspaceGroup> = {}
  const rawGroups = isPlainObject(raw['splitGroups']) ? raw['splitGroups'] : {}
  const memberRight: Record<string, PersistedTabRightStage> = {}
  const rawRight = raw['memberRight']
  const memberKeys = isPlainObject(rawRight) ? Object.keys(rawRight).slice(0, MAX_REMEMBERED_TAB_RIGHT_STAGES) : []
  const restoreGroup = (key: string): boolean => {
    const id = groupIdFromKey(key)
    if (id === undefined) return true
    if (!Object.hasOwn(rawGroups, id)) return false
    const group = parsePersistedSplitGroup(rawGroups[id])
    if (!group || group.id !== id) return false
    splitGroups[id] = serializeSplitGroup(group)
    if (isPlainObject(rawRight)) {
      for (const { target } of group.panes) {
        const page = rightStageFrameAsResolvedTarget(target)
        if (!page) continue
        for (const memberKey of memberKeys) {
          if (Object.hasOwn(memberRight, memberKey) || isPrototypeParamKey(memberKey) || !doesTabKeyMatchTargetStructurally(memberKey, page)) continue
          const right = parsePersistedTabRightStage(rawRight[memberKey])
          if (right) memberRight[memberKey] = right
        }
      }
    }
    return true
  }
  const seen = new Set<string>()
  const readTabs = (entries: unknown, limit: number, open: boolean): PersistedTabScene[] => {
    const result: PersistedTabScene[] = []
    if (!Array.isArray(entries)) return result
    const valid = (key: string) => !seen.has(key) && (open
      ? !isPrototypeParamKey(key) && parseWorkspaceTabKeyToTarget(key) !== null
      : isPersistableWorkspaceTabKey(key))
    for (const item of entries) {
      if (result.length >= limit) break
      const entry = parsePersistedTabEntry(item, valid, open)
      if (!entry || !restoreGroup(entry.key)) continue
      seen.add(entry.key)
      result.push(entry)
    }
    return result
  }
  const tabs = readTabs(raw['tabs'], MAX_PERSISTED_WORKSPACE_TABS, true)
  const mru = normalizeTabMru(Array.isArray(raw['mru']) ? raw['mru'] : [], seen, seen)
  const activeKey = resolveActiveKey(typeof raw['activeKey'] === 'string' ? raw['activeKey'] : '', seen, mru, tabs[0]?.key)
  const recentlyClosed = readTabs(raw['recentlyClosed'], MAX_RECENTLY_CLOSED_WORKSPACE_TABS, false)
  const lockedRight = parsePersistedTabRightStage(raw['lockedRight'])
  return {
    version: 1, activeKey, tabs, mru, recentlyClosed,
    ...(lockedRight !== undefined ? { lockedRight } : {}),
    ...(Object.keys(memberRight).length ? { memberRight } : {}),
    ...(Object.keys(splitGroups).length > 0 ? { splitGroups } : {}),
  }
}

export const isWorkspaceSceneEmpty = (s: WorkspaceSceneSnapshot): boolean =>
  s.tabs.length === 0 && s.recentlyClosed.length === 0 && s.lockedRight === undefined

function fitSnapshotToMaxBytes(snapshot: WorkspaceSceneSnapshot, maxBytes = WORKSPACE_SCENE_MAX_BYTES): WorkspaceSceneSnapshot {
  const budget = Math.max(0, maxBytes - UI_STATE_ENVELOPE_HEADROOM_BYTES)
  if (jsonUtf8Bytes(snapshot) <= budget) return snapshot
  const copy: WorkspaceSceneSnapshot = {
    ...snapshot, tabs: snapshot.tabs.map((t) => ({ ...t })), mru: [...snapshot.mru], recentlyClosed: snapshot.recentlyClosed.map((c) => ({ ...c })),
  }
  delete copy.memberRight
  if (copy.splitGroups) copy.splitGroups = { ...copy.splitGroups }
  const dropGroup = (key: string): void => {
    const id = groupIdFromKey(key)
    if (id !== undefined && copy.splitGroups) delete copy.splitGroups[id]
  }
  while (copy.recentlyClosed.length > 0 && jsonUtf8Bytes(copy) > budget) dropGroup(copy.recentlyClosed.pop()!.key)
  const mruRank = new Map(copy.mru.map((k, i) => [k, i]))
  const oldest = copy.tabs.filter((t) => t.key !== copy.activeKey && t.right !== undefined).sort((a, b) => (mruRank.get(b.key) ?? 999) - (mruRank.get(a.key) ?? 999))
  for (const tab of oldest) { if (jsonUtf8Bytes(copy) <= budget) break; delete tab.right }
  if (copy.splitGroups && jsonUtf8Bytes(copy) > budget) {
    const groups = copy.tabs.filter((tab) => groupIdFromKey(tab.key) !== undefined)
      .sort((a, b) => Number(a.key === copy.activeKey) - Number(b.key === copy.activeKey) || (mruRank.get(b.key) ?? 999) - (mruRank.get(a.key) ?? 999))
    for (const tab of groups) {
      if (jsonUtf8Bytes(copy) <= budget) break
      dropGroup(tab.key)
      copy.tabs = copy.tabs.filter((entry) => entry.key !== tab.key)
    }
    const keys = new Set(copy.tabs.map((tab) => tab.key))
    copy.mru = normalizeTabMru(copy.mru, keys, keys)
    copy.activeKey = resolveActiveKey(copy.activeKey, keys, copy.mru, copy.tabs[0]?.key)
  }
  if (copy.splitGroups && Object.keys(copy.splitGroups).length === 0) delete copy.splitGroups
  return copy
}

const formatEntry = (key: string, label: string, target: ResolvedTarget, right?: PersistedTabRightStage, preview = false): PersistedTabScene => ({
  key, label: label.trim().slice(0, MAX_LABEL_LENGTH), targetToken: formatResolvedTargetToken(target),
  ...(preview && target.kind !== 'group' ? { preview: true } : {}),
  ...(right !== undefined ? { right } : {}),
})

// Prepare each document and its companion once. Each storage tier selects owners
// independently before applying the tab and byte budgets.
function sceneWriter(input: SerializeWorkspaceSceneInput) {
  const { workspaceTabs, tabRightMemory, activePrimaryTarget, activeRightStage, rightLocked, suspendedLockedRight, splitGroups, screens } = input
  const primary = activePrimaryTarget && targetToWorkspaceTabKey(activePrimaryTarget, screens)
  const lockedRight = serializeTabRightStage(suspendedLockedRight ?? (rightLocked ? activeRightStage : undefined))
  const groups = new Map<string, PersistedWorkspaceGroup>()
  const tabs = new Map<string, PersistedTabScene>()
  const closed: PersistedClosedTabScene[] = []
  const local = new Set<string>()
  function includeGroup(key: string) {
    const id = groupIdFromKey(key)
    if (id === undefined) return true
    const group = splitGroups?.[id]
    if (!group) return false
    if (!groups.has(id)) groups.set(id, serializeSplitGroup(group))
    return true
  }
  for (const { key, fixed, preview, label } of workspaceTabs.strip.tabs) {
    if (tabs.size >= MAX_PERSISTED_WORKSPACE_TABS && local.size >= MAX_PERSISTED_WORKSPACE_TABS) break
    const durable = !fixed && !preview && !key.startsWith('agent:')
    if (tabs.size >= MAX_PERSISTED_WORKSPACE_TABS && !durable) continue
    if (tabs.has(key) || !parseWorkspaceTabKeyToTarget(key) || !includeGroup(key)) continue
    const target = key === primary ? activePrimaryTarget : resolveWorkspaceTabTarget(workspaceTabs, key)
    if (!target) continue
    const right = !lockedRight && key === primary && activeRightStage ? activeRightStage : tabRightMemory.get(key)
    tabs.set(key, formatEntry(key, label, target, target.kind === 'group' ? undefined : serializeTabRightStage(right), preview))
    if (durable) local.add(key)
  }
  const seen = new Set<string>()
  for (const { key, label, target, right } of workspaceTabs.recentlyClosed) {
    if (seen.has(key) || !isPersistableWorkspaceTabKey(key) || !includeGroup(key)) continue
    seen.add(key)
    closed.push(formatEntry(key, label, target, target.kind === 'group' ? undefined : serializeTabRightStage(right)))
  }
  return (tier: 'session' | 'local') => {
    const keys = [...(tier === 'local' ? local : tabs.keys())].slice(0, MAX_PERSISTED_WORKSPACE_TABS)
    const included = new Set(keys)
    const mru = normalizeTabMru(workspaceTabs.strip.mru, included, keys)
    const activeKey = resolveActiveKey(primary && included.has(primary) ? primary : workspaceTabs.strip.activeKey, included, mru)
    const recentlyClosed = closed.filter(entry => !included.has(entry.key)).slice(0, MAX_RECENTLY_CLOSED_WORKSPACE_TABS)
    const persistedGroups: Record<string, PersistedWorkspaceGroup> = {}
    const memberRight: Record<string, PersistedTabRightStage> = {}
    for (const [id, group] of groups) {
      if (!included.has(`group:${id}`) && !recentlyClosed.some(entry => entry.key === `group:${id}`)) continue
      persistedGroups[id] = group
      for (const { target } of splitGroups![id]!.panes) {
        const page = rightStageFrameAsResolvedTarget(target)
        if (!page) continue
        const key = targetToWorkspaceTabKey(page, screens)
        const right = !included.has(key) && serializeTabRightStage(tabRightMemory.get(key))
        if (right) memberRight[key] = right
      }
    }
    return fitSnapshotToMaxBytes({
      version: 1, activeKey, tabs: keys.map(key => tabs.get(key)!), mru, recentlyClosed,
      ...(lockedRight && { lockedRight }),
      ...(Object.keys(memberRight).length && { memberRight }),
      ...(Object.keys(persistedGroups).length && { splitGroups: persistedGroups }),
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

export function hydrateSplitGroupsFromScene(snapshot: WorkspaceSceneSnapshot | undefined): WorkspaceGroups {
  const groups: Record<string, WorkspaceGroup> = {}
  for (const [key, entry] of Object.entries(snapshot?.splitGroups ?? {})) {
    const group = parsePersistedSplitGroup(entry)
    if (group && group.id === key) groups[key] = group
  }
  return groups
}

export function hydrateTabRightMemoryFromScene(snapshot: WorkspaceSceneSnapshot | undefined): Map<string, RememberedTabRightStage> {
  const memory = new Map<string, RememberedTabRightStage>()
  if (!snapshot) return memory
  const remember = (key: string, right?: PersistedTabRightStage) => {
    const entry = hydrateTabRightStage(right)
    if (entry) setRememberedTabRightStage(memory, key, entry.stage, entry.collapsed, entry.maximized)
  }
  for (const [key, right] of Object.entries(snapshot.memberRight ?? {})) remember(key, right)
  const byKey = new Map(snapshot.tabs.map((tab) => [tab.key, tab.right]))
  for (const key of normalizeTabMru(snapshot.mru, new Set(byKey.keys()), byKey.keys()).reverse()) remember(key, byKey.get(key))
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
      ? buildWorkspaceTabItem(entry.key, catalog, entry.key === snapshot.activeKey, entry.label, undefined, snapshot.activeKey)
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
  const tabRightMemory = hydrateTabRightMemoryFromScene(snapshot)
  const hydratedLocked = hydrateTabRightStage(snapshot?.lockedRight)
  const boot = { primaryTarget, tabRightMemory }
  if (primaryTarget.kind === 'group') return { ...boot, ...rightLayout(null, false, hydratedLocked) }
  const saved = hydratedLocked ?? tabRightMemory.get(activeTabKey)
  if (!hydratedLocked) tabRightMemory.delete(activeTabKey)
  const stage = hydratedLocked?.stage ?? excludePrimaryTargetFrame(saved?.stage ?? EMPTY_RIGHT_STAGE, primaryTarget)
  const selected = selectLocationFrame(stage, primaryTarget, bootLocation.rightFrame, options.inlineDesktop && !!saved?.maximized)
  return { ...boot, ...rightLayout(selected, !!hydratedLocked) }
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
  const locked = restore(snapshot.lockedRight)
  if (!locked) return { ...home, ...rightLayout(restoreRememberedRightStage(restore(activeTab.right), target, options.inlineDesktop)) }
  if (target.kind === 'group') return { ...home, ...rightLayout(null, false, locked) }
  const result = resolveLockedRightStageForTarget(locked.stage, target, catalog.groupedUi.screens)
  const collapsed = result.kind === 'all-duplicate' || !options.inlineDesktop || locked.collapsed
  const stage = result.kind === 'switch' ? result.stage : locked.stage
  return { ...home, ...rightLayout({ stage, collapsed, maximized: !collapsed && locked.maximized }, true) }
}
