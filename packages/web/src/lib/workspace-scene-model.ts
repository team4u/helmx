/**
 * Pure domain model & dual-tier persistence codec for unified workspace scenes (`WorkspaceScene`):
 * - Unifies primary workspace tabs (full `ResolvedTarget` tokens incl. `sp.*`, env, center sub-tabs),
 *   per-tab companion right stages (`tabs`, `activeKey`, `mru`, `previewKey`, `collapsed`, `maximized`),
 *   and `recentlyClosed` tabs (with their companion right stages).
 * - Persists over `@helmx/ui`'s `UiStateStore` (`owner: 'host'`, `key: 'workspace-scene'`):
 *   - `tier: 'session'` (`sessionStorage`): exact active browser-tab scene (including `preview: true`
 *     tabs and `agent:*` standby tabs) so F5 refresh restores losslessly without cross-tab clobbering;
 *   - `tier: 'local'` (`localStorage`): durable baseline (pinned persistable tabs, persistable `activeKey`,
 *     companion right stages, `recentlyClosed`) for brand-new tabs;
 *   - `loadWorkspaceScene` reads `tier: 'hybrid'` (`sessionStorage` first, `localStorage` fallback).
 * - Provides pure URL-vs-Scene merge helpers for both explicit URL refreshes and bare `#/` cold boots.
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
  normalizeTabMru,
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
  openRightStageTab,
  pruneRightStageFrames,
  restoreRememberedRightStage,
  rightStageFrameKey,
  setRememberedTabRightStage,
  type RememberedTabRightStage,
  type RightStageFrame,
  type RightStageState,
  type RightStageTabMode,
} from './right-stage-model.js'
import { isSpaceTargetAvailable, type SpaceTargetInput } from './space-navigation.js'
import {
  isPrototypeParamKey,
  isSameResolvedTarget,
  type QualifiedUiSpec,
  type ResolvedTarget,
} from './types.js'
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
}

export interface SerializeWorkspaceSceneInput {
  readonly workspaceTabs: WorkspaceTabsControllerState
  readonly tabRightMemory: ReadonlyMap<string, RememberedTabRightStage>
  readonly activePrimaryTarget?: ResolvedTarget
  readonly activeRightStage?: RememberedTabRightStage
  readonly rightLocked?: boolean
  readonly screens?: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>
}

export interface BootSceneResolution {
  readonly primaryTarget: ResolvedTarget
  readonly rightStage: RightStageState
  readonly rightCollapsed: boolean
  readonly rightMaximized: boolean
  readonly rightLocked: boolean
  readonly tabRightMemory: Map<string, RememberedTabRightStage>
}

export interface HomeLandingSceneCandidate {
  readonly tabKey: string
  readonly target: ResolvedTarget
  readonly rightStage: RightStageState
  readonly rightCollapsed: boolean
  readonly rightMaximized: boolean
  readonly rightLocked: boolean
}

/**
 * Structural pre-catalog validation for a persisted tab key vs its parsed `targetToken`:
 * before `groupedUi.screens` loads, multi-doc `screen:<pluginId>/<screenId>?k=v` keys cannot
 * be recomputed via `targetToWorkspaceTabKey(target)` alone, so verify matching plugin/screen
 * coordinates and that every key param matches `parsedTarget.params`.
 */
function doesTabKeyMatchTargetStructurally(key: string, parsedTarget: ResolvedTarget): boolean {
  if (!key.startsWith('screen:')) return targetToWorkspaceTabKey(parsedTarget) === key
  const keyTarget = parseScreenTabKey(key)
  if (
    keyTarget === null ||
    parsedTarget.kind !== 'screen' ||
    keyTarget.pluginId !== parsedTarget.pluginId ||
    keyTarget.screenId !== parsedTarget.screenId
  ) {
    return false
  }
  if (keyTarget.params === undefined) return true
  const actual = parsedTarget.params
  return actual !== undefined && Object.entries(keyTarget.params).every(([k, v]) => actual[k] === v)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function sanitizeLabel(raw: string): string {
  const trimmed = raw.trim()
  return trimmed.length > MAX_LABEL_LENGTH ? trimmed.slice(0, MAX_LABEL_LENGTH) : trimmed
}

const resolveActiveKey = (
  preferred: string,
  validKeys: ReadonlySet<string>,
  mru: ReadonlyArray<string>,
  firstKey: string | undefined,
): string => (validKeys.has(preferred) ? preferred : (mru[0] ?? firstKey ?? ''))

let cachedEncoder: TextEncoder | undefined

function jsonUtf8Bytes(value: unknown): number {
  const json = JSON.stringify(value)
  if (typeof TextEncoder !== 'undefined') {
    cachedEncoder ??= new TextEncoder()
    return cachedEncoder.encode(json).byteLength
  }
  return json.length * 2
}

// ---------------------------------------------------------------------------
// Per-Tab Right Stage Codec
// ---------------------------------------------------------------------------

export function serializeTabRightStage(
  entry: RememberedTabRightStage | undefined,
): PersistedTabRightStage | undefined {
  if (entry === undefined) return undefined
  const normalized = normalizeRightStageState(entry.stage)
  if (normalized.tabs.length === 0) return undefined
  const collapsed = entry.collapsed === true
  return {
    tabs: normalized.tabs.map((frame) => formatRightFrameToken(frame, { includeScreenParams: true })),
    activeKey: normalized.activeKey,
    mru: [...normalized.mru],
    ...(normalized.previewKey !== undefined ? { previewKey: normalized.previewKey } : {}),
    collapsed,
    maximized: collapsed ? false : entry.maximized === true,
  }
}

function decodeRawTabRightStage(raw: unknown): RememberedTabRightStage | undefined {
  if (!isPlainRecord(raw) || !Array.isArray(raw['tabs'])) return undefined
  const frames: RightStageFrame[] = []
  const seenKeys = new Set<string>()
  for (const item of raw['tabs']) {
    if (frames.length >= MAX_RIGHT_STAGE_TABS) break
    if (typeof item !== 'string' || item === '') continue
    const frame = parseRightFrameToken(item)
    if (frame === null) continue
    const key = rightStageFrameKey(frame)
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    frames.push(frame)
  }
  if (frames.length === 0) return undefined
  const rawPreview = typeof raw['previewKey'] === 'string' ? raw['previewKey'] : undefined
  const stage = normalizeRightStageState({
    tabs: frames,
    activeKey: typeof raw['activeKey'] === 'string' ? raw['activeKey'] : '',
    mru: Array.isArray(raw['mru']) ? raw['mru'].filter((k): k is string => typeof k === 'string') : [],
    ...(rawPreview !== undefined ? { previewKey: rawPreview } : {}),
  })
  if (stage.tabs.length === 0) return undefined
  const collapsed = raw['collapsed'] === true
  return { stage, collapsed, maximized: collapsed ? false : raw['maximized'] === true }
}

export const parsePersistedTabRightStage = (raw: unknown): PersistedTabRightStage | undefined =>
  serializeTabRightStage(decodeRawTabRightStage(raw))

export const hydrateTabRightStage = (
  persisted: PersistedTabRightStage | undefined,
): RememberedTabRightStage | undefined => (persisted !== undefined ? decodeRawTabRightStage(persisted) : undefined)

// ---------------------------------------------------------------------------
// WorkspaceSceneSnapshot Strict Parse & Serialize
// ---------------------------------------------------------------------------

function parsePersistedTabEntry(
  raw: unknown,
  isAllowedKey: (key: string) => boolean,
  includePreview: boolean,
): PersistedTabScene | null {
  if (!isPlainRecord(raw)) return null
  const { key, label, targetToken } = raw
  if (typeof key !== 'string' || typeof label !== 'string' || typeof targetToken !== 'string') return null
  if (!isAllowedKey(key)) return null
  const parsedTarget = parseResolvedTargetToken(targetToken)
  if (parsedTarget === null || !doesTabKeyMatchTargetStructurally(key, parsedTarget)) return null
  const right = raw['right'] !== undefined ? parsePersistedTabRightStage(raw['right']) : undefined
  return {
    key,
    label: sanitizeLabel(label),
    targetToken: formatResolvedTargetToken(parsedTarget),
    ...(includePreview && raw['preview'] === true ? { preview: true } : {}),
    ...(right !== undefined ? { right } : {}),
  }
}

export function parseWorkspaceSceneSnapshot(raw: unknown): WorkspaceSceneSnapshot | undefined {
  if (!isPlainRecord(raw) || raw['version'] !== 1 || !Array.isArray(raw['tabs'])) return undefined

  const tabs: PersistedTabScene[] = []
  const seenTabKeys = new Set<string>()
  for (const item of raw['tabs']) {
    if (tabs.length >= MAX_PERSISTED_WORKSPACE_TABS) break
    const entry = parsePersistedTabEntry(
      item,
      (k) => !isPrototypeParamKey(k) && !seenTabKeys.has(k) && parseWorkspaceTabKeyToTarget(k) !== null,
      true,
    )
    if (entry === null) continue
    seenTabKeys.add(entry.key)
    tabs.push(entry)
  }

  const mru = normalizeTabMru(Array.isArray(raw['mru']) ? raw['mru'] : [], seenTabKeys, tabs.map((t) => t.key))
  const rawActiveKey = typeof raw['activeKey'] === 'string' ? raw['activeKey'] : ''
  const activeKey = resolveActiveKey(rawActiveKey, seenTabKeys, mru, tabs[0]?.key)

  const recentlyClosed: PersistedClosedTabScene[] = []
  const seenClosed = new Set<string>()
  if (Array.isArray(raw['recentlyClosed'])) {
    for (const item of raw['recentlyClosed']) {
      if (recentlyClosed.length >= MAX_RECENTLY_CLOSED_WORKSPACE_TABS) break
      const entry = parsePersistedTabEntry(
        item,
        (k) => isPersistableWorkspaceTabKey(k) && !seenTabKeys.has(k) && !seenClosed.has(k),
        false,
      )
      if (entry === null) continue
      seenClosed.add(entry.key)
      recentlyClosed.push(entry)
    }
  }

  const lockedRight = raw['lockedRight'] !== undefined ? parsePersistedTabRightStage(raw['lockedRight']) : undefined
  return { version: 1, activeKey, tabs, mru, recentlyClosed, ...(lockedRight !== undefined ? { lockedRight } : {}) }
}

export const isWorkspaceSceneEmpty = (snapshot: WorkspaceSceneSnapshot): boolean =>
  snapshot.tabs.length === 0 && snapshot.recentlyClosed.length === 0 && snapshot.lockedRight === undefined

function fitSnapshotToMaxBytes(
  snapshot: WorkspaceSceneSnapshot,
  maxBytes = WORKSPACE_SCENE_MAX_BYTES,
): WorkspaceSceneSnapshot {
  // Reserve headroom for UiStateStore's {"v":...,"t":...} envelope so trimmed payloads stay under maxBytes.
  const budget = Math.max(0, maxBytes - UI_STATE_ENVELOPE_HEADROOM_BYTES)
  if (jsonUtf8Bytes(snapshot) <= budget) return snapshot
  const copy: WorkspaceSceneSnapshot = {
    ...snapshot,
    tabs: snapshot.tabs.map((tab) => ({ ...tab })),
    mru: [...snapshot.mru],
    recentlyClosed: snapshot.recentlyClosed.map((item) => ({ ...item })),
  }
  while (copy.recentlyClosed.length > 0 && jsonUtf8Bytes(copy) > budget) copy.recentlyClosed.pop()
  // Drop inactive tabs' companion right stages oldest-first (by reverse MRU) before touching active tab.
  const mruRank = new Map<string, number>(copy.mru.map((k, idx) => [k, idx]))
  const tabsByOldest = copy.tabs
    .filter((tab) => tab.key !== copy.activeKey && tab.right !== undefined)
    .sort((a, b) => (mruRank.get(b.key) ?? 999) - (mruRank.get(a.key) ?? 999))
  for (const tab of tabsByOldest) {
    if (jsonUtf8Bytes(copy) <= budget) break
    delete tab.right
  }
  return copy
}

function formatPersistedEntry(
  key: string,
  label: string,
  target: ResolvedTarget,
  right: PersistedTabRightStage | undefined,
  preview = false,
): PersistedTabScene {
  return {
    key,
    label: sanitizeLabel(label),
    targetToken: formatResolvedTargetToken(target),
    ...(preview ? { preview: true } : {}),
    ...(right !== undefined ? { right } : {}),
  }
}

export function serializeWorkspaceSceneSnapshot(
  input: SerializeWorkspaceSceneInput,
  mode: 'session' | 'local' = 'session',
): WorkspaceSceneSnapshot {
  const { workspaceTabs, tabRightMemory, activePrimaryTarget, activeRightStage, rightLocked, screens } = input
  const activePrimaryKey =
    activePrimaryTarget !== undefined ? targetToWorkspaceTabKey(activePrimaryTarget, screens) : undefined
  const lockedRight =
    rightLocked === true && activeRightStage !== undefined ? serializeTabRightStage(activeRightStage) : undefined

  const tabs: PersistedTabScene[] = []
  const includedKeys = new Set<string>()
  for (const tab of workspaceTabs.strip.tabs) {
    if (tabs.length >= MAX_PERSISTED_WORKSPACE_TABS) break
    if (includedKeys.has(tab.key)) continue
    if (mode === 'local') {
      if (tab.fixed === true || tab.preview === true || !isPersistableWorkspaceTabKey(tab.key)) continue
    } else if (parseWorkspaceTabKeyToTarget(tab.key) === null) {
      continue
    }
    const target =
      (tab.key === activePrimaryKey && activePrimaryTarget !== undefined
        ? activePrimaryTarget
        : resolveWorkspaceTabTarget(workspaceTabs, tab.key)) ?? parseWorkspaceTabKeyToTarget(tab.key)
    if (target === null) continue
    const right = serializeTabRightStage(
      lockedRight === undefined && tab.key === activePrimaryKey && activeRightStage !== undefined
        ? activeRightStage
        : tabRightMemory.get(tab.key),
    )
    includedKeys.add(tab.key)
    tabs.push(formatPersistedEntry(tab.key, tab.label, target, right, mode === 'session' && tab.preview === true))
  }

  const mru = normalizeTabMru(workspaceTabs.strip.mru, includedKeys, tabs.map((t) => t.key))
  const preferredActive =
    activePrimaryKey !== undefined && includedKeys.has(activePrimaryKey)
      ? activePrimaryKey
      : workspaceTabs.strip.activeKey
  const activeKey = resolveActiveKey(preferredActive, includedKeys, mru, tabs[0]?.key)

  const recentlyClosed: PersistedClosedTabScene[] = []
  const seenClosed = new Set<string>()
  for (const entry of workspaceTabs.recentlyClosed) {
    if (recentlyClosed.length >= MAX_RECENTLY_CLOSED_WORKSPACE_TABS) break
    if (!isPersistableWorkspaceTabKey(entry.key) || includedKeys.has(entry.key) || seenClosed.has(entry.key)) continue
    seenClosed.add(entry.key)
    recentlyClosed.push(formatPersistedEntry(entry.key, entry.label, entry.target, serializeTabRightStage(entry.right)))
  }

  return fitSnapshotToMaxBytes({
    version: 1,
    activeKey,
    tabs,
    mru,
    recentlyClosed,
    ...(lockedRight !== undefined ? { lockedRight } : {}),
  })
}

// ---------------------------------------------------------------------------
// Dual-Tier Persistence over UiStateStore
// ---------------------------------------------------------------------------

/**
 * Load the best available workspace scene snapshot via `tier: 'hybrid'`:
 * reads per-tab `sessionStorage` first (F5 lossless refresh, zero cross-tab clobbering)
 * and falls back to cross-tab `localStorage` baseline for cold brand-new browser tabs.
 */
export function loadWorkspaceScene(uiState: UiStateStore): WorkspaceSceneSnapshot | undefined {
  return uiState.get<WorkspaceSceneSnapshot | undefined>(WORKSPACE_SCENE_ADDRESS, undefined, {
    tier: 'hybrid',
    parse: parseWorkspaceSceneSnapshot,
  })
}

/**
 * Dual-tier write of workspace scene:
 * 1. Writes durable baseline (pinned persistable tabs + right stages + recentlyClosed)
 *    to `tier: 'local'` (`localStorage`) synchronously;
 * 2. Writes exact active-window scene (including preview tabs & standby) to `tier: 'session'` (`sessionStorage`)
 *    synchronously so the in-memory `UiStateStore` cache reflects the active window.
 */
export function saveWorkspaceScene(uiState: UiStateStore, input: SerializeWorkspaceSceneInput): void {
  for (const tier of ['local', 'session'] as const) {
    const snapshot = serializeWorkspaceSceneSnapshot(input, tier)
    if (isWorkspaceSceneEmpty(snapshot)) {
      uiState.clear(WORKSPACE_SCENE_ADDRESS, { tier })
    } else {
      uiState.set(WORKSPACE_SCENE_ADDRESS, snapshot, { tier, debounceMs: 0, maxBytes: WORKSPACE_SCENE_MAX_BYTES })
    }
  }
}

// ---------------------------------------------------------------------------
// Hydration & URL-vs-Scene Merge Helpers
// ---------------------------------------------------------------------------

export function hydrateTabRightMemoryFromScene(
  snapshot: WorkspaceSceneSnapshot | undefined,
): Map<string, RememberedTabRightStage> {
  const memory = new Map<string, RememberedTabRightStage>()
  if (snapshot === undefined) return memory
  // Seed oldest-first (reverse MRU) so the most recent tabs stay hottest in LRU.
  const byKey = new Map(snapshot.tabs.map((tab) => [tab.key, tab] as const))
  const orderedKeys = normalizeTabMru(snapshot.mru, new Set(byKey.keys()), byKey.keys()).reverse()
  for (const key of orderedKeys) {
    const hydrated = hydrateTabRightStage(byKey.get(key)?.right)
    if (hydrated !== undefined) {
      setRememberedTabRightStage(
        memory,
        key,
        hydrated.stage,
        hydrated.collapsed,
        hydrated.maximized,
        MAX_REMEMBERED_TAB_RIGHT_STAGES,
      )
    }
  }
  return memory
}

export function hydrateWorkspaceTabsFromScene(
  snapshot: WorkspaceSceneSnapshot | undefined,
  catalog?: WorkspaceTabsCatalog,
): WorkspaceTabsControllerState {
  if (snapshot === undefined) return createEmptyWorkspaceTabsState()

  const targetByKey: Record<string, ResolvedTarget> = {}
  const persistedLabels: Record<string, string> = {}
  const conversationBaselines: Record<number, ConversationActivityBaseline> = {}
  const stripTabs: TabStripItem[] = []

  for (const entry of snapshot.tabs) {
    const target = parseResolvedTargetToken(entry.targetToken) ?? parseWorkspaceTabKeyToTarget(entry.key)
    if (target === null || (catalog !== undefined && isWorkspaceTabKeyPruned(entry.key, catalog))) continue
    targetByKey[entry.key] = target
    if (entry.label !== '') persistedLabels[entry.key] = entry.label
    if (target.kind === 'conversation' && catalog !== undefined) {
      const conv = catalog.conversations.find((c) => c.id === target.conversationId)
      if (conv !== undefined) {
        conversationBaselines[conv.id] = { completionSeq: conv.completionSeq, updatedAt: conv.updatedAt }
      }
    }
    const baseItem: TabStripItem =
      catalog !== undefined
        ? buildWorkspaceTabItem(
            entry.key,
            catalog,
            entry.key === snapshot.activeKey,
            entry.label,
            undefined,
            snapshot.activeKey,
          )
        : { key: entry.key, label: entry.label || entry.key, title: entry.label || entry.key }
    stripTabs.push({ ...baseItem, fixed: false, preview: entry.preview === true })
  }

  const openKeySet = new Set(stripTabs.map((t) => t.key))
  const mru = normalizeTabMru(snapshot.mru, openKeySet, stripTabs.map((t) => t.key))
  const activeKey = resolveActiveKey(snapshot.activeKey, openKeySet, mru, stripTabs[0]?.key)

  const recentlyClosed: ClosedWorkspaceTabEntry[] = []
  for (const closed of snapshot.recentlyClosed) {
    if (openKeySet.has(closed.key) || (catalog !== undefined && isWorkspaceTabKeyPruned(closed.key, catalog))) {
      continue
    }
    const target = parseResolvedTargetToken(closed.targetToken) ?? parseWorkspaceTabKeyToTarget(closed.key)
    if (target === null) continue
    const hydratedRight = hydrateTabRightStage(closed.right)
    const entry: ClosedWorkspaceTabEntry = {
      key: closed.key,
      target,
      label: closed.label,
      ...(hydratedRight !== undefined ? { right: hydratedRight } : {}),
    }
    recentlyClosed.push(
      catalog !== undefined ? pruneClosedEntryRight(entry, (frame) => isRightStageFramePruned(frame, catalog)) : entry,
    )
  }

  if (stripTabs.length === 0 && recentlyClosed.length === 0) return createEmptyWorkspaceTabsState()
  return {
    strip: { tabs: stripTabs, activeKey, mru },
    targetByKey,
    persistedLabels,
    conversationBaselines,
    suppressedAutoPinKeys: [],
    recentlyClosed,
  }
}

/**
 * Pure URL-vs-Scene merge for explicit URL boot / page refresh (`!needsHomeLanding`):
 * - URL `primaryTarget` always wins as active primary.
 * - Restores all background tabs' right stages from `snapshot`.
 * - For the active primary tab's right stage:
 *   - URL HAS `?right=<frame>`: start from saved right stage for that `tabKey`, merge/activate
 *     URL's `frame` via `openRightStageTab`, set `rightCollapsed = false`.
 *   - URL has NO `?right=`: preserve saved right stage tabs non-destructively and set
 *     `rightCollapsed = true` (honoring both URL deep-link intent and the `< 1024px` guard).
 */
export function resolveBootSceneFromUrl(
  bootLocation: WorkspaceLocationState,
  snapshot: WorkspaceSceneSnapshot | undefined,
  options: { inlineDesktop: boolean },
): BootSceneResolution {
  const primaryTarget = bootLocation.primaryTarget
  let activeTabKey = targetToWorkspaceTabKey(primaryTarget)
  if (primaryTarget.kind === 'screen' && snapshot !== undefined) {
    // Prefer an exact persisted tab match (covers multi-doc screen tabs before screens catalog loads).
    const matched =
      snapshot.tabs.find((tab) => {
        const parsed = parseResolvedTargetToken(tab.targetToken)
        return parsed !== null && isSameResolvedTarget(parsed, primaryTarget)
      }) ??
      snapshot.tabs.find((tab) => tab.key.includes('?') && doesTabKeyMatchTargetStructurally(tab.key, primaryTarget))
    if (matched !== undefined) activeTabKey = matched.key
  }
  const tabRightMemory = hydrateTabRightMemoryFromScene(snapshot)
  const hydratedLocked = hydrateTabRightStage(snapshot?.lockedRight)
  const savedRight = hydratedLocked ?? tabRightMemory.get(activeTabKey)
  const isLocked = hydratedLocked !== undefined
  const sanitized =
    savedRight !== undefined
      ? isLocked
        ? savedRight.stage
        : excludePrimaryTargetFrame(savedRight.stage, primaryTarget)
      : EMPTY_RIGHT_STAGE

  let rightStage: RightStageState = EMPTY_RIGHT_STAGE
  let rightCollapsed = false
  let rightMaximized = false
  if (bootLocation.rightFrame !== null && !isDuplicateOfPrimaryTarget(bootLocation.rightFrame, primaryTarget)) {
    const mode: RightStageTabMode =
      sanitized.previewKey === rightStageFrameKey(bootLocation.rightFrame) ? 'preview' : 'pinned'
    rightStage = openRightStageTab(sanitized, bootLocation.rightFrame, { mode })
    rightMaximized = options.inlineDesktop && savedRight !== undefined && !savedRight.collapsed && savedRight.maximized
  } else if (sanitized.tabs.length > 0) {
    rightStage = sanitized
    rightCollapsed = true
  }

  // The active tab's companion stage lives in nav (`rightStage`) only when unlocked.
  if (!isLocked) tabRightMemory.delete(activeTabKey)

  return {
    primaryTarget,
    rightStage,
    rightCollapsed,
    rightMaximized,
    rightLocked: isLocked && rightStage.tabs.length > 0,
    tabRightMemory,
  }
}

/**
 * Pure bare `#/` cold-boot landing resolver:
 * inspects `snapshot.activeKey` after auth + catalog + SSE are ready.
 * - Restores full `target` and companion `rightStage` if valid, not pruned, and (for conversations)
 *   NOT archived (`!isConversationArchived(conv)`).
 * - Auto-expands right stage on inline desktop when `!saved.collapsed`; keeps collapsed on narrow
 *   viewports (`< 1024px`) so mobile never pops an unexpected overlay modal.
 * - Returns `null` when unavailable so the caller falls back cleanly to `defaultSpaceTarget('conversations')`.
 */
export function resolveHomeLandingFromScene(
  snapshot: WorkspaceSceneSnapshot | undefined,
  catalog: WorkspaceTabsCatalog,
  spaceInput: SpaceTargetInput,
  options: { inlineDesktop: boolean },
): HomeLandingSceneCandidate | null {
  if (snapshot === undefined || snapshot.activeKey === '') return null
  const activeTab = snapshot.tabs.find((tab) => tab.key === snapshot.activeKey)
  if (activeTab === undefined) return null
  const target = parseResolvedTargetToken(activeTab.targetToken)
  if (target === null || isWorkspaceTargetPruned(target, catalog)) return null

  if (target.kind === 'conversation') {
    const conv = catalog.conversations.find((c) => c.id === target.conversationId)
    if (conv === undefined || isConversationArchived(conv)) return null
  } else if (
    (target.kind === 'agent' || (target.kind === 'screen' && catalog.pluginsLoaded)) &&
    !isSpaceTargetAvailable(target, spaceInput)
  ) {
    return null
  }

  const hydratedLocked = hydrateTabRightStage(snapshot.lockedRight)
  if (hydratedLocked !== undefined) {
    const prunedLocked = pruneRightStageFrames(hydratedLocked.stage, (f) => isRightStageFramePruned(f, catalog))
    if (prunedLocked.tabs.length > 0) {
      const resolution = resolveLockedRightStageForTarget(prunedLocked, target)
      // All locked frames duplicate the landing primary target: keep the locked stage collapsed non-destructively.
      const collapsed =
        resolution.kind === 'all-duplicate' || !options.inlineDesktop ? true : hydratedLocked.collapsed
      return {
        tabKey: activeTab.key,
        target,
        rightStage: resolution.kind === 'switch' ? resolution.stage : prunedLocked,
        rightCollapsed: collapsed,
        rightMaximized: options.inlineDesktop && !collapsed && hydratedLocked.maximized,
        rightLocked: true,
      }
    }
  }

  const hydratedRight = hydrateTabRightStage(activeTab.right)
  const restored =
    hydratedRight === undefined
      ? null
      : restoreRememberedRightStage(
          {
            ...hydratedRight,
            stage: pruneRightStageFrames(hydratedRight.stage, (f) => isRightStageFramePruned(f, catalog)),
          },
          target,
          options.inlineDesktop,
        )
  return {
    tabKey: activeTab.key,
    target,
    rightStage: restored?.stage ?? EMPTY_RIGHT_STAGE,
    rightCollapsed: restored?.collapsed ?? false,
    rightMaximized: restored?.maximized ?? false,
    rightLocked: false,
  }
}
