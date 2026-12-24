/**
 * Pure domain model & dual-tier persistence codec (`UiStateStore` session + local)
 * for unified workspace scenes (`WorkspaceScene`).
 */
import type { ScreenSpec } from '@helmx/protocol/browser'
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
  isDuplicateOfPrimaryTarget,
  MAX_REMEMBERED_TAB_RIGHT_STAGES,
  MAX_RIGHT_STAGE_TABS,
  normalizeRightStageState,
  provisionalRightStageFrame,
  openRightStageTab,
  pruneRightStageFrames,
  restoreRememberedRightStage,
  rightStageFrameKey,
  rightStageFrameAsResolvedTarget,
  setRememberedTabRightStage,
  withoutRightStageEntryAnchors,
  type RememberedTabRightStage,
  type RightStageFrame,
  type RightStageState,
  type RightStageTabMode,
} from './right-stage-model.js'
import { parsePersistedSplitGroup, serializeSplitGroup, type PersistedWorkspaceGroup, type WorkspaceGroup, type WorkspaceGroups } from './split-group-model.js'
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

export interface BootSceneResolution {
  readonly primaryTarget: ResolvedTarget
  readonly rightStage: RightStageState
  readonly rightCollapsed: boolean
  readonly rightMaximized: boolean
  readonly rightLocked: boolean
  readonly suspendedLockedRight?: RememberedTabRightStage
  readonly tabRightMemory: Map<string, RememberedTabRightStage>
}

export interface HomeLandingSceneCandidate {
  readonly tabKey: string
  readonly target: ResolvedTarget
  readonly rightStage: RightStageState
  readonly rightCollapsed: boolean
  readonly rightMaximized: boolean
  readonly rightLocked: boolean
  readonly suspendedLockedRight?: RememberedTabRightStage
}

function doesTabKeyMatchTargetStructurally(key: string, parsedTarget: ResolvedTarget): boolean {
  if (!key.startsWith('screen:')) return targetToWorkspaceTabKey(parsedTarget) === key
  const keyTarget = parseScreenTabKey(key)
  if (!keyTarget || parsedTarget.kind !== 'screen' || keyTarget.pluginId !== parsedTarget.pluginId || keyTarget.screenId !== parsedTarget.screenId) {
    return false
  }
  return !keyTarget.params || (parsedTarget.params !== undefined && Object.entries(keyTarget.params).every(([k, v]) => parsedTarget.params![k] === v))
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

const sanitizeLabel = (raw: string): string => {
  const t = raw.trim()
  return t.length > MAX_LABEL_LENGTH ? t.slice(0, MAX_LABEL_LENGTH) : t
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
  const n = normalizeRightStageState(withoutRightStageEntryAnchors(entry.stage))
  if (n.tabs.length === 0) return undefined
  const collapsed = entry.collapsed === true
  return {
    tabs: n.tabs.map((f) => formatRightFrameToken(f, { includeScreenParams: true })),
    activeKey: n.activeKey,
    mru: [...n.mru],
    ...(n.previewKey !== undefined ? { previewKey: n.previewKey } : {}),
    collapsed,
    maximized: collapsed ? false : entry.maximized === true,
  }
}

function decodeRawTabRightStage(raw: unknown): RememberedTabRightStage | undefined {
  if (!isPlainRecord(raw) || !Array.isArray(raw['tabs'])) return undefined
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

export const parsePersistedTabRightStage = (raw: unknown): PersistedTabRightStage | undefined =>
  serializeTabRightStage(decodeRawTabRightStage(raw))

export const hydrateTabRightStage = (persisted: PersistedTabRightStage | undefined): RememberedTabRightStage | undefined =>
  persisted !== undefined ? decodeRawTabRightStage(persisted) : undefined

const groupIdFromKey = (key: string): string | undefined => key.startsWith('group:') ? key.slice(6) : undefined

function parsePersistedTabEntry(raw: unknown, allowKey: (k: string) => boolean, includePreview: boolean): PersistedTabScene | null {
  if (!isPlainRecord(raw)) return null
  const { key, label, targetToken } = raw
  if (typeof key !== 'string' || typeof label !== 'string' || typeof targetToken !== 'string' || !allowKey(key)) return null
  const parsedTarget = parseResolvedTargetToken(targetToken)
  if (!parsedTarget || !doesTabKeyMatchTargetStructurally(key, parsedTarget)) return null
  const right = parsedTarget.kind !== 'group' && raw['right'] !== undefined ? parsePersistedTabRightStage(raw['right']) : undefined
  return {
    key, label: sanitizeLabel(label), targetToken: formatResolvedTargetToken(parsedTarget),
    ...(parsedTarget.kind !== 'group' && includePreview && raw['preview'] === true ? { preview: true } : {}),
    ...(right !== undefined ? { right } : {}),
  }
}

export function parseWorkspaceSceneSnapshot(raw: unknown): WorkspaceSceneSnapshot | undefined {
  if (!isPlainRecord(raw) || raw['version'] !== 1 || !Array.isArray(raw['tabs'])) return undefined
  const tabs: PersistedTabScene[] = []
  const seen = new Set<string>()
  const splitGroups: Record<string, PersistedWorkspaceGroup> = {}
  const rawGroups = isPlainRecord(raw['splitGroups']) ? raw['splitGroups'] : {}
  const memberRight: Record<string, PersistedTabRightStage> = {}
  const rawRight = raw['memberRight']
  const memberKeys = isPlainRecord(rawRight) ? Object.keys(rawRight).slice(0, MAX_REMEMBERED_TAB_RIGHT_STAGES) : []
  const restoreGroup = (key: string): boolean => {
    const id = groupIdFromKey(key)
    if (id === undefined) return true
    if (!Object.hasOwn(rawGroups, id)) return false
    const group = parsePersistedSplitGroup(rawGroups[id])
    if (!group || group.id !== id) return false
    splitGroups[id] = serializeSplitGroup(group)
    if (isPlainRecord(rawRight)) {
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
  for (const item of raw['tabs']) {
    if (tabs.length >= MAX_PERSISTED_WORKSPACE_TABS) break
    const entry = parsePersistedTabEntry(item, (k) => !isPrototypeParamKey(k) && !seen.has(k) && parseWorkspaceTabKeyToTarget(k) !== null, true)
    if (entry && restoreGroup(entry.key)) { seen.add(entry.key); tabs.push(entry) }
  }
  const mru = normalizeTabMru(Array.isArray(raw['mru']) ? raw['mru'] : [], seen, tabs.map((t) => t.key))
  const activeKey = resolveActiveKey(typeof raw['activeKey'] === 'string' ? raw['activeKey'] : '', seen, mru, tabs[0]?.key)
  const recentlyClosed: PersistedClosedTabScene[] = []
  const seenClosed = new Set<string>()
  if (Array.isArray(raw['recentlyClosed'])) {
    for (const item of raw['recentlyClosed']) {
      if (recentlyClosed.length >= MAX_RECENTLY_CLOSED_WORKSPACE_TABS) break
      const entry = parsePersistedTabEntry(item, (k) => isPersistableWorkspaceTabKey(k) && !seen.has(k) && !seenClosed.has(k), false)
      if (entry && restoreGroup(entry.key)) { seenClosed.add(entry.key); recentlyClosed.push(entry) }
    }
  }
  const lockedRight = raw['lockedRight'] !== undefined ? parsePersistedTabRightStage(raw['lockedRight']) : undefined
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
  key, label: sanitizeLabel(label), targetToken: formatResolvedTargetToken(target),
  ...(preview && target.kind !== 'group' ? { preview: true } : {}),
  ...(right !== undefined ? { right } : {}),
})

export function serializeWorkspaceSceneSnapshot(input: SerializeWorkspaceSceneInput, mode: 'session' | 'local' = 'session'): WorkspaceSceneSnapshot {
  const { workspaceTabs, tabRightMemory, activePrimaryTarget, activeRightStage, rightLocked, suspendedLockedRight, splitGroups, screens } = input
  const activePrimaryKey = activePrimaryTarget ? targetToWorkspaceTabKey(activePrimaryTarget, screens) : undefined
  const lockedRight = serializeTabRightStage(suspendedLockedRight ?? (rightLocked ? activeRightStage : undefined))
  const persistedGroups: Record<string, PersistedWorkspaceGroup> = {}
  const includeGroup = (key: string): boolean => {
    const id = groupIdFromKey(key)
    if (id === undefined) return true
    const group = splitGroups?.[id]
    if (!group) return false
    persistedGroups[id] = serializeSplitGroup(group)
    return true
  }
  const tabs: PersistedTabScene[] = []
  const included = new Set<string>()
  for (const tab of workspaceTabs.strip.tabs) {
    if (tabs.length >= MAX_PERSISTED_WORKSPACE_TABS || included.has(tab.key)) continue
    if (mode === 'local' ? (tab.fixed === true || tab.preview === true || !isPersistableWorkspaceTabKey(tab.key)) : parseWorkspaceTabKeyToTarget(tab.key) === null) continue
    const target = (tab.key === activePrimaryKey && activePrimaryTarget ? activePrimaryTarget : resolveWorkspaceTabTarget(workspaceTabs, tab.key)) ?? parseWorkspaceTabKeyToTarget(tab.key)
    if (!target || !includeGroup(tab.key)) continue
    const right = target.kind === 'group' ? undefined : serializeTabRightStage(lockedRight === undefined && tab.key === activePrimaryKey && activeRightStage ? activeRightStage : tabRightMemory.get(tab.key))
    included.add(tab.key)
    tabs.push(formatEntry(tab.key, tab.label, target, right, mode === 'session' && tab.preview === true))
  }
  const mru = normalizeTabMru(workspaceTabs.strip.mru, included, tabs.map((t) => t.key))
  const activeKey = resolveActiveKey(activePrimaryKey && included.has(activePrimaryKey) ? activePrimaryKey : workspaceTabs.strip.activeKey, included, mru, tabs[0]?.key)
  const recentlyClosed: PersistedClosedTabScene[] = []
  const seenClosed = new Set<string>()
  for (const entry of workspaceTabs.recentlyClosed) {
    if (recentlyClosed.length >= MAX_RECENTLY_CLOSED_WORKSPACE_TABS) break
    if (!isPersistableWorkspaceTabKey(entry.key) || included.has(entry.key) || seenClosed.has(entry.key) || !includeGroup(entry.key)) continue
    seenClosed.add(entry.key)
    recentlyClosed.push(formatEntry(entry.key, entry.label, entry.target, entry.target.kind === 'group' ? undefined : serializeTabRightStage(entry.right)))
  }
  // Members that moved out of the strip still own their collapsed right panels.
  const memberRight: Record<string, PersistedTabRightStage> = {}
  for (const id of Object.keys(persistedGroups)) {
    const group = splitGroups?.[id]
    if (!group) continue
    for (const { target } of group.panes) {
      const page = rightStageFrameAsResolvedTarget(target)
      if (!page) continue
      const key = targetToWorkspaceTabKey(page, screens)
      if (included.has(key)) continue
      const right = serializeTabRightStage(tabRightMemory.get(key))
      if (right) memberRight[key] = right
    }
  }
  return fitSnapshotToMaxBytes({
    version: 1, activeKey, tabs, mru, recentlyClosed,
    ...(lockedRight !== undefined ? { lockedRight } : {}),
    ...(Object.keys(memberRight).length ? { memberRight } : {}),
    ...(Object.keys(persistedGroups).length > 0 ? { splitGroups: persistedGroups } : {}),
  })
}

export const loadWorkspaceScene = (uiState: UiStateStore): WorkspaceSceneSnapshot | undefined =>
  uiState.get<WorkspaceSceneSnapshot | undefined>(WORKSPACE_SCENE_ADDRESS, undefined, { tier: 'hybrid', parse: parseWorkspaceSceneSnapshot })

export function saveWorkspaceScene(uiState: UiStateStore, input: SerializeWorkspaceSceneInput): void {
  for (const tier of ['local', 'session'] as const) {
    const snapshot = serializeWorkspaceSceneSnapshot(input, tier)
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
  for (const [key, right] of Object.entries(snapshot.memberRight ?? {})) {
    const entry = hydrateTabRightStage(right)
    if (entry) setRememberedTabRightStage(memory, key, entry.stage, entry.collapsed, entry.maximized, MAX_REMEMBERED_TAB_RIGHT_STAGES)
  }
  const byKey = new Map(snapshot.tabs.map((t) => [t.key, t] as const))
  for (const key of normalizeTabMru(snapshot.mru, new Set(byKey.keys()), byKey.keys()).reverse()) {
    const hydrated = hydrateTabRightStage(byKey.get(key)?.right)
    if (hydrated) setRememberedTabRightStage(memory, key, hydrated.stage, hydrated.collapsed, hydrated.maximized, MAX_REMEMBERED_TAB_RIGHT_STAGES)
  }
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
  if (primaryTarget.kind === 'group') {
    return {
      primaryTarget, rightStage: EMPTY_RIGHT_STAGE, rightCollapsed: false, rightMaximized: false, rightLocked: false, tabRightMemory,
      ...(hydratedLocked ? { suspendedLockedRight: hydratedLocked } : {}),
    }
  }
  const savedRight = hydratedLocked ?? tabRightMemory.get(activeTabKey)
  const isLocked = hydratedLocked !== undefined
  const sanitized = savedRight ? (isLocked ? savedRight.stage : excludePrimaryTargetFrame(savedRight.stage, primaryTarget)) : EMPTY_RIGHT_STAGE
  let rightStage: RightStageState = EMPTY_RIGHT_STAGE
  let rightCollapsed = false
  let rightMaximized = false
  if (bootLocation.rightFrame !== null && !isDuplicateOfPrimaryTarget(bootLocation.rightFrame, primaryTarget)) {
    const frame = provisionalRightStageFrame(bootLocation.rightFrame)
    const mode: RightStageTabMode = sanitized.previewKey === rightStageFrameKey(frame) ? 'preview' : 'pinned'
    rightStage = openRightStageTab(sanitized, frame, { mode })
    rightMaximized = options.inlineDesktop && savedRight !== undefined && !savedRight.collapsed && savedRight.maximized
  } else if (sanitized.tabs.length > 0) {
    rightStage = sanitized
    rightCollapsed = true
  }
  if (!isLocked) tabRightMemory.delete(activeTabKey)
  return { primaryTarget, rightStage, rightCollapsed, rightMaximized, rightLocked: isLocked && rightStage.tabs.length > 0, tabRightMemory }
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
  const hydratedLocked = hydrateTabRightStage(snapshot.lockedRight)
  if (hydratedLocked) {
    const prunedLocked = pruneRightStageFrames(hydratedLocked.stage, (f) => isRightStageFramePruned(f, catalog))
    if (prunedLocked.tabs.length > 0) {
      if (target.kind === 'group') {
        return {
          tabKey: activeTab.key, target, rightStage: EMPTY_RIGHT_STAGE, rightCollapsed: false, rightMaximized: false, rightLocked: false,
          suspendedLockedRight: { ...hydratedLocked, stage: prunedLocked },
        }
      }
      const res = resolveLockedRightStageForTarget(prunedLocked, target, catalog.groupedUi.screens)
      const collapsed = res.kind === 'all-duplicate' || !options.inlineDesktop ? true : hydratedLocked.collapsed
      return {
        tabKey: activeTab.key, target,
        rightStage: res.kind === 'switch' ? res.stage : prunedLocked,
        rightCollapsed: collapsed, rightMaximized: options.inlineDesktop && !collapsed && hydratedLocked.maximized, rightLocked: true,
      }
    }
  }
  const hydratedRight = hydrateTabRightStage(activeTab.right)
  const restored = hydratedRight
    ? restoreRememberedRightStage({ ...hydratedRight, stage: pruneRightStageFrames(hydratedRight.stage, (f) => isRightStageFramePruned(f, catalog)) }, target, options.inlineDesktop)
    : null
  return {
    tabKey: activeTab.key, target,
    rightStage: restored?.stage ?? EMPTY_RIGHT_STAGE,
    rightCollapsed: restored?.collapsed ?? false,
    rightMaximized: restored?.maximized ?? false,
    rightLocked: false,
  }
}
