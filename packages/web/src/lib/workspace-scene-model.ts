/**
 * Pure domain model & dual-tier persistence codec for unified workspace scenes (`WorkspaceScene`):
 * - Unifies primary workspace tabs (full `ResolvedTarget` tokens incl. `sp.*`, env, center sub-tabs),
 *   per-tab companion right stages (`tabs`, `activeKey`, `mru`, `previewKey`, `collapsed`, `maximized`),
 *   sidebar `spaceMemory`, and `recentlyClosed` tabs (with their companion right stages).
 * - Persists over `@helmx/ui`'s `UiStateStore` (`owner: 'host'`, `key: 'workspace-scene'`):
 *   - `tier: 'session'` (`sessionStorage`): exact active browser-tab scene (including `preview: true`
 *     tabs and `agent:*` standby tabs) so F5 refresh restores losslessly without cross-tab clobbering;
 *   - `tier: 'local'` (`localStorage`): durable baseline (pinned persistable tabs, persistable `activeKey`,
 *     companion right stages, `spaceMemory`, `recentlyClosed`) for brand-new tabs;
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
  parseScreenTabKey,
  parseWorkspaceTabKeyToTarget,
  resolveWorkspaceTabTarget,
  screenBaseKey,
  targetToWorkspaceTabKey,
  type ClosedWorkspaceTabEntry,
  type ConversationActivityBaseline,
  type WorkspaceTabsCatalog,
  type WorkspaceTabsControllerState,
} from '../shell/workspace-tabs-model.js'
import {
  EMPTY_RIGHT_STAGE,
  excludePrimaryConversationFrame,
  MAX_REMEMBERED_TAB_RIGHT_STAGES,
  MAX_RIGHT_STAGE_TABS,
  normalizeRightStageState,
  openRightStageTab,
  pruneRightStageFrames,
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
  type SidebarSpace,
  type SpaceMemoryKey,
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
export const WORKSPACE_SCENE_ADDRESS = Object.freeze({
  owner: 'host',
  key: WORKSPACE_SCENE_STATE_KEY,
})

const MAX_LABEL_LENGTH = 256
const MAX_QUICK_ENTRY_SPACE_MEMORY = 16
const VALID_SIDEBAR_SPACES: readonly SidebarSpace[] = ['conversations', 'views', 'settings']
const VALID_SIDEBAR_SPACE_SET = new Set<string>(VALID_SIDEBAR_SPACES)

function isQuickEntrySpaceMemoryKey(key: string): key is `screen:${string}` {
  if (!key.startsWith('screen:') || isPrototypeParamKey(key)) return false
  const parsed = parseScreenTabKey(key)
  return parsed !== null && parsed.params === undefined
}

/**
 * Structural pre-catalog validation for a persisted tab key vs its parsed `targetToken`:
 * before `groupedUi.screens` loads, multi-doc `screen:<pluginId>/<screenId>?k=v` keys cannot
 * be recomputed via `targetToWorkspaceTabKey(target)` alone, so verify matching plugin/screen
 * coordinates and that every key param matches `parsedTarget.params`.
 */
function doesTabKeyMatchTargetStructurally(key: string, parsedTarget: ResolvedTarget): boolean {
  if (key.startsWith('screen:')) {
    const keyTarget = parseScreenTabKey(key)
    if (keyTarget === null || parsedTarget.kind !== 'screen') return false
    if (keyTarget.pluginId !== parsedTarget.pluginId || keyTarget.screenId !== parsedTarget.screenId) {
      return false
    }
    if (keyTarget.params !== undefined) {
      const actualParams = parsedTarget.params
      if (actualParams === undefined) return false
      for (const [paramKey, paramValue] of Object.entries(keyTarget.params)) {
        if (actualParams[paramKey] !== paramValue) return false
      }
    }
    return true
  }
  return targetToWorkspaceTabKey(parsedTarget) === key
}

export interface PersistedTabRightStage {
  tabs: string[]
  activeKey: string
  mru: string[]
  previewKey?: string
  collapsed: boolean
  maximized: boolean
}

export interface PersistedTabScene {
  key: string
  label: string
  targetToken: string
  preview?: boolean
  right?: PersistedTabRightStage
}

export interface PersistedClosedTabScene {
  key: string
  label: string
  targetToken: string
  right?: PersistedTabRightStage
}

export interface WorkspaceSceneSnapshot {
  version: 1
  activeKey: string
  tabs: PersistedTabScene[]
  mru: string[]
  spaceMemory: Partial<Record<SpaceMemoryKey, string>>
  recentlyClosed: PersistedClosedTabScene[]
}

export interface SerializeWorkspaceSceneInput {
  readonly workspaceTabs: WorkspaceTabsControllerState
  readonly tabRightMemory: ReadonlyMap<string, RememberedTabRightStage>
  readonly activePrimaryTarget?: ResolvedTarget
  readonly activeRightStage?: RememberedTabRightStage
  readonly spaceMemory: Readonly<Partial<Record<SpaceMemoryKey, ResolvedTarget>>>
  readonly screens?: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>
}

export interface BootSceneResolution {
  readonly primaryTarget: ResolvedTarget
  readonly rightStage: RightStageState
  readonly rightCollapsed: boolean
  readonly rightMaximized: boolean
  readonly tabRightMemory: Map<string, RememberedTabRightStage>
  readonly spaceMemory: Partial<Record<SpaceMemoryKey, ResolvedTarget>>
}

export interface HomeLandingSceneCandidate {
  readonly tabKey: string
  readonly target: ResolvedTarget
  readonly rightStage: RightStageState
  readonly rightCollapsed: boolean
  readonly rightMaximized: boolean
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
  const tabs = normalized.tabs.map((frame) =>
    formatRightFrameToken(frame, { includeScreenParams: true }),
  )
  const collapsed = entry.collapsed === true
  const maximized = collapsed ? false : entry.maximized === true
  return {
    tabs,
    activeKey: normalized.activeKey,
    mru: [...normalized.mru],
    ...(normalized.previewKey !== undefined ? { previewKey: normalized.previewKey } : {}),
    collapsed,
    maximized,
  }
}

export function parsePersistedTabRightStage(raw: unknown): PersistedTabRightStage | undefined {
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

  const rawMru = Array.isArray(raw['mru']) ? raw['mru'] : []
  const mru: string[] = []
  const seenMru = new Set<string>()
  for (const key of rawMru) {
    if (typeof key === 'string' && seenKeys.has(key) && !seenMru.has(key)) {
      seenMru.add(key)
      mru.push(key)
    }
  }
  const rawActiveKey = typeof raw['activeKey'] === 'string' ? raw['activeKey'] : ''
  const activeKey = seenKeys.has(rawActiveKey)
    ? rawActiveKey
    : (mru[0] ?? rightStageFrameKey(frames[0]!))
  const rawPreviewKey = typeof raw['previewKey'] === 'string' ? raw['previewKey'] : undefined
  const previewKey = rawPreviewKey !== undefined && seenKeys.has(rawPreviewKey) ? rawPreviewKey : undefined

  const normalized = normalizeRightStageState({
    tabs: frames,
    activeKey,
    mru,
    ...(previewKey !== undefined ? { previewKey } : {}),
  })
  const collapsed = raw['collapsed'] === true
  const maximized = collapsed ? false : raw['maximized'] === true
  return serializeTabRightStage({ stage: normalized, collapsed, maximized })
}

export function hydrateTabRightStage(
  persisted: PersistedTabRightStage | undefined,
): RememberedTabRightStage | undefined {
  if (persisted === undefined) return undefined
  const frames: RightStageFrame[] = []
  for (const token of persisted.tabs) {
    const parsed = parseRightFrameToken(token)
    if (parsed !== null) frames.push(parsed)
  }
  if (frames.length === 0) return undefined
  const stage = normalizeRightStageState({
    tabs: frames,
    activeKey: persisted.activeKey,
    mru: persisted.mru,
    ...(persisted.previewKey !== undefined ? { previewKey: persisted.previewKey } : {}),
  })
  if (stage.tabs.length === 0) return undefined
  const collapsed = persisted.collapsed === true
  const maximized = collapsed ? false : persisted.maximized === true
  return { stage, collapsed, maximized }
}

// ---------------------------------------------------------------------------
// WorkspaceSceneSnapshot Strict Parse & Serialize
// ---------------------------------------------------------------------------

export function parseWorkspaceSceneSnapshot(raw: unknown): WorkspaceSceneSnapshot | undefined {
  if (!isPlainRecord(raw)) return undefined
  if (raw['version'] !== 1 || !Array.isArray(raw['tabs'])) return undefined

  const tabs: PersistedTabScene[] = []
  const seenTabKeys = new Set<string>()
  for (const item of raw['tabs']) {
    if (tabs.length >= MAX_PERSISTED_WORKSPACE_TABS) break
    if (!isPlainRecord(item)) continue
    const key = item['key']
    const label = item['label']
    const targetToken = item['targetToken']
    if (typeof key !== 'string' || typeof label !== 'string' || typeof targetToken !== 'string') continue
    if (isPrototypeParamKey(key) || seenTabKeys.has(key)) continue
    if (parseWorkspaceTabKeyToTarget(key) === null) continue
    const parsedTarget = parseResolvedTargetToken(targetToken)
    if (parsedTarget === null || !doesTabKeyMatchTargetStructurally(key, parsedTarget)) continue
    const canonicalToken = formatResolvedTargetToken(parsedTarget)
    const right = item['right'] !== undefined ? parsePersistedTabRightStage(item['right']) : undefined
    seenTabKeys.add(key)
    tabs.push({
      key,
      label: sanitizeLabel(label),
      targetToken: canonicalToken,
      ...(item['preview'] === true ? { preview: true } : {}),
      ...(right !== undefined ? { right } : {}),
    })
  }

  const mru: string[] = []
  const seenMru = new Set<string>()
  if (Array.isArray(raw['mru'])) {
    for (const rawKey of raw['mru']) {
      if (typeof rawKey === 'string' && seenTabKeys.has(rawKey) && !seenMru.has(rawKey)) {
        seenMru.add(rawKey)
        mru.push(rawKey)
      }
    }
  }
  for (const tab of tabs) {
    if (!seenMru.has(tab.key)) {
      seenMru.add(tab.key)
      mru.push(tab.key)
    }
  }

  const rawActiveKey = typeof raw['activeKey'] === 'string' ? raw['activeKey'] : ''
  const activeKey = seenTabKeys.has(rawActiveKey) ? rawActiveKey : (mru[0] ?? tabs[0]?.key ?? '')

  const spaceMemory: Partial<Record<SpaceMemoryKey, string>> = {}
  const rawSpace = raw['spaceMemory']
  if (isPlainRecord(rawSpace)) {
    for (const space of VALID_SIDEBAR_SPACES) {
      if (!Object.hasOwn(rawSpace, space)) continue
      const token = rawSpace[space]
      if (typeof token !== 'string' || token === '') continue
      const parsed = parseResolvedTargetToken(token)
      if (parsed === null) continue
      spaceMemory[space] = formatResolvedTargetToken(parsed)
    }
    let quickCount = 0
    for (const [key, token] of Object.entries(rawSpace)) {
      if (VALID_SIDEBAR_SPACE_SET.has(key)) continue
      if (quickCount >= MAX_QUICK_ENTRY_SPACE_MEMORY) break
      if (!isQuickEntrySpaceMemoryKey(key)) continue
      if (typeof token !== 'string' || token === '') continue
      const parsed = parseResolvedTargetToken(token)
      if (parsed === null || parsed.kind !== 'screen') continue
      if (screenBaseKey(parsed.pluginId, parsed.screenId) !== key) continue
      spaceMemory[key] = formatResolvedTargetToken(parsed)
      quickCount += 1
    }
  }

  const recentlyClosed: PersistedClosedTabScene[] = []
  const seenClosed = new Set<string>()
  if (Array.isArray(raw['recentlyClosed'])) {
    for (const item of raw['recentlyClosed']) {
      if (recentlyClosed.length >= MAX_RECENTLY_CLOSED_WORKSPACE_TABS) break
      if (!isPlainRecord(item)) continue
      const key = item['key']
      const label = item['label']
      const targetToken = item['targetToken']
      if (typeof key !== 'string' || typeof label !== 'string' || typeof targetToken !== 'string') continue
      if (!isPersistableWorkspaceTabKey(key) || seenTabKeys.has(key) || seenClosed.has(key)) continue
      const parsedTarget = parseResolvedTargetToken(targetToken)
      if (parsedTarget === null || !doesTabKeyMatchTargetStructurally(key, parsedTarget)) continue
      const right = item['right'] !== undefined ? parsePersistedTabRightStage(item['right']) : undefined
      seenClosed.add(key)
      recentlyClosed.push({
        key,
        label: sanitizeLabel(label),
        targetToken: formatResolvedTargetToken(parsedTarget),
        ...(right !== undefined ? { right } : {}),
      })
    }
  }

  return {
    version: 1,
    activeKey,
    tabs,
    mru,
    spaceMemory,
    recentlyClosed,
  }
}

export function isWorkspaceSceneEmpty(snapshot: WorkspaceSceneSnapshot): boolean {
  return (
    snapshot.tabs.length === 0 &&
    Object.keys(snapshot.spaceMemory).length === 0 &&
    snapshot.recentlyClosed.length === 0
  )
}

const UI_STATE_ENVELOPE_HEADROOM_BYTES = 64

function fitSnapshotToMaxBytes(
  snapshot: WorkspaceSceneSnapshot,
  maxBytes = WORKSPACE_SCENE_MAX_BYTES,
): WorkspaceSceneSnapshot {
  // Reserve headroom for UiStateStore's {"v":...,"t":...} envelope so trimmed payloads stay under maxBytes.
  const budget = Math.max(0, maxBytes - UI_STATE_ENVELOPE_HEADROOM_BYTES)
  if (jsonUtf8Bytes(snapshot) <= budget) return snapshot
  const copy: WorkspaceSceneSnapshot = {
    version: 1,
    activeKey: snapshot.activeKey,
    tabs: snapshot.tabs.map((tab) => ({ ...tab })),
    mru: [...snapshot.mru],
    spaceMemory: { ...snapshot.spaceMemory },
    recentlyClosed: snapshot.recentlyClosed.map((item) => ({ ...item })),
  }
  while (copy.recentlyClosed.length > 0 && jsonUtf8Bytes(copy) > budget) {
    copy.recentlyClosed.pop()
  }
  // Drop inactive tabs' companion right stages oldest-first (by reverse MRU) before touching active tab.
  const mruRank = new Map<string, number>(copy.mru.map((k, idx) => [k, idx]))
  const tabsByOldest = [...copy.tabs]
    .filter((tab) => tab.key !== copy.activeKey && tab.right !== undefined)
    .sort((a, b) => (mruRank.get(b.key) ?? 999) - (mruRank.get(a.key) ?? 999))
  for (const tab of tabsByOldest) {
    if (jsonUtf8Bytes(copy) <= budget) break
    delete tab.right
  }
  return copy
}

export function serializeWorkspaceSceneSnapshot(
  input: SerializeWorkspaceSceneInput,
  mode: 'session' | 'local' = 'session',
): WorkspaceSceneSnapshot {
  const { workspaceTabs, tabRightMemory, activePrimaryTarget, activeRightStage, spaceMemory, screens } =
    input
  const activePrimaryKey =
    activePrimaryTarget !== undefined
      ? targetToWorkspaceTabKey(activePrimaryTarget, screens)
      : undefined

  const lookupRight = (key: string): PersistedTabRightStage | undefined => {
    if (key === activePrimaryKey && activeRightStage !== undefined) {
      return serializeTabRightStage(activeRightStage)
    }
    return serializeTabRightStage(tabRightMemory.get(key))
  }

  const tabs: PersistedTabScene[] = []
  const includedKeys = new Set<string>()
  for (const tab of workspaceTabs.strip.tabs) {
    if (tabs.length >= MAX_PERSISTED_WORKSPACE_TABS) break
    if (includedKeys.has(tab.key)) continue
    if (mode === 'local') {
      if (tab.fixed === true || tab.preview === true) continue
      if (!isPersistableWorkspaceTabKey(tab.key)) continue
    } else {
      if (parseWorkspaceTabKeyToTarget(tab.key) === null) continue
    }
    const target =
      (tab.key === activePrimaryKey && activePrimaryTarget !== undefined
        ? activePrimaryTarget
        : resolveWorkspaceTabTarget(workspaceTabs, tab.key)) ?? parseWorkspaceTabKeyToTarget(tab.key)
    if (target === null) continue
    const right = lookupRight(tab.key)
    includedKeys.add(tab.key)
    tabs.push({
      key: tab.key,
      label: sanitizeLabel(tab.label),
      targetToken: formatResolvedTargetToken(target),
      ...(mode === 'session' && tab.preview === true ? { preview: true } : {}),
      ...(right !== undefined ? { right } : {}),
    })
  }

  const mru = workspaceTabs.strip.mru.filter((key) => includedKeys.has(key))
  for (const tab of tabs) {
    if (!mru.includes(tab.key)) mru.push(tab.key)
  }

  const preferredActive =
    activePrimaryKey !== undefined && includedKeys.has(activePrimaryKey)
      ? activePrimaryKey
      : workspaceTabs.strip.activeKey
  const activeKey = includedKeys.has(preferredActive) ? preferredActive : (mru[0] ?? tabs[0]?.key ?? '')

  const serializedSpaceMemory: Partial<Record<SpaceMemoryKey, string>> = {}
  for (const space of VALID_SIDEBAR_SPACES) {
    const remembered = spaceMemory[space]
    if (remembered !== undefined) {
      serializedSpaceMemory[space] = formatResolvedTargetToken(remembered)
    }
  }
  let quickSerializedCount = 0
  for (const [key, remembered] of Object.entries(spaceMemory)) {
    if (VALID_SIDEBAR_SPACE_SET.has(key) || remembered === undefined) continue
    if (quickSerializedCount >= MAX_QUICK_ENTRY_SPACE_MEMORY) break
    if (!isQuickEntrySpaceMemoryKey(key)) continue
    if (remembered.kind !== 'screen' || screenBaseKey(remembered.pluginId, remembered.screenId) !== key) continue
    serializedSpaceMemory[key] = formatResolvedTargetToken(remembered)
    quickSerializedCount += 1
  }

  const recentlyClosed: PersistedClosedTabScene[] = []
  const seenClosed = new Set<string>()
  for (const entry of workspaceTabs.recentlyClosed) {
    if (recentlyClosed.length >= MAX_RECENTLY_CLOSED_WORKSPACE_TABS) break
    if (!isPersistableWorkspaceTabKey(entry.key) || includedKeys.has(entry.key) || seenClosed.has(entry.key)) {
      continue
    }
    seenClosed.add(entry.key)
    const right = serializeTabRightStage(entry.right)
    recentlyClosed.push({
      key: entry.key,
      label: sanitizeLabel(entry.label),
      targetToken: formatResolvedTargetToken(entry.target),
      ...(right !== undefined ? { right } : {}),
    })
  }

  return fitSnapshotToMaxBytes({
    version: 1,
    activeKey,
    tabs,
    mru,
    spaceMemory: serializedSpaceMemory,
    recentlyClosed,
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
 * 1. Writes durable baseline (pinned persistable tabs + right stages + spaceMemory + recentlyClosed)
 *    to `tier: 'local'` (`localStorage`) synchronously;
 * 2. Writes exact active-window scene (including preview tabs & standby) to `tier: 'session'` (`sessionStorage`)
 *    synchronously so the in-memory `UiStateStore` cache reflects the active window.
 */
export function saveWorkspaceScene(
  uiState: UiStateStore,
  input: SerializeWorkspaceSceneInput,
): void {
  const localSnapshot = serializeWorkspaceSceneSnapshot(input, 'local')
  const sessionSnapshot = serializeWorkspaceSceneSnapshot(input, 'session')

  if (isWorkspaceSceneEmpty(localSnapshot)) {
    uiState.clear(WORKSPACE_SCENE_ADDRESS, { tier: 'local' })
  } else {
    uiState.set(WORKSPACE_SCENE_ADDRESS, localSnapshot, {
      tier: 'local',
      debounceMs: 0,
      maxBytes: WORKSPACE_SCENE_MAX_BYTES,
    })
  }

  if (isWorkspaceSceneEmpty(sessionSnapshot)) {
    uiState.clear(WORKSPACE_SCENE_ADDRESS, { tier: 'session' })
  } else {
    uiState.set(WORKSPACE_SCENE_ADDRESS, sessionSnapshot, {
      tier: 'session',
      debounceMs: 0,
      maxBytes: WORKSPACE_SCENE_MAX_BYTES,
    })
  }
}

export function clearWorkspaceScene(uiState: UiStateStore): void {
  uiState.clear(WORKSPACE_SCENE_ADDRESS)
}

// ---------------------------------------------------------------------------
// Hydration & URL-vs-Scene Merge Helpers
// ---------------------------------------------------------------------------

export function hydrateSpaceMemoryFromScene(
  snapshot: WorkspaceSceneSnapshot | undefined,
): Partial<Record<SpaceMemoryKey, ResolvedTarget>> {
  const memory: Partial<Record<SpaceMemoryKey, ResolvedTarget>> = {}
  if (snapshot === undefined) return memory
  for (const space of VALID_SIDEBAR_SPACES) {
    const token = snapshot.spaceMemory[space]
    if (token === undefined) continue
    const parsed = parseResolvedTargetToken(token)
    if (parsed !== null) {
      memory[space] = parsed
    }
  }
  let quickCount = 0
  for (const [key, token] of Object.entries(snapshot.spaceMemory)) {
    if (VALID_SIDEBAR_SPACE_SET.has(key) || token === undefined) continue
    if (quickCount >= MAX_QUICK_ENTRY_SPACE_MEMORY) break
    if (!isQuickEntrySpaceMemoryKey(key)) continue
    const parsed = parseResolvedTargetToken(token)
    if (parsed !== null && parsed.kind === 'screen' && screenBaseKey(parsed.pluginId, parsed.screenId) === key) {
      memory[key] = parsed
      quickCount += 1
    }
  }
  return memory
}

export function hydrateTabRightMemoryFromScene(
  snapshot: WorkspaceSceneSnapshot | undefined,
): Map<string, RememberedTabRightStage> {
  const memory = new Map<string, RememberedTabRightStage>()
  if (snapshot === undefined) return memory
  // Seed oldest-first (reverse MRU) so the most recent tabs stay hottest in LRU.
  const byKey = new Map(snapshot.tabs.map((tab) => [tab.key, tab] as const))
  const orderedKeys = [...snapshot.mru].reverse()
  for (const tab of snapshot.tabs) {
    if (!orderedKeys.includes(tab.key)) orderedKeys.unshift(tab.key)
  }
  for (const key of orderedKeys) {
    const tab = byKey.get(key)
    if (tab?.right === undefined) continue
    const hydrated = hydrateTabRightStage(tab.right)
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
    if (target === null) continue
    if (catalog !== undefined && isWorkspaceTabKeyPruned(entry.key, catalog)) continue
    targetByKey[entry.key] = target
    if (entry.label !== '') {
      persistedLabels[entry.key] = entry.label
    }
    if (target.kind === 'conversation' && catalog !== undefined) {
      const conv = catalog.conversations.find((c) => c.id === target.conversationId)
      if (conv !== undefined) {
        conversationBaselines[conv.id] = {
          completionSeq: conv.completionSeq,
          updatedAt: conv.updatedAt,
        }
      }
    }
    const isPreview = entry.preview === true
    const item: TabStripItem =
      catalog !== undefined
        ? {
            ...buildWorkspaceTabItem(entry.key, catalog, entry.key === snapshot.activeKey, entry.label),
            fixed: false,
            preview: isPreview,
          }
        : {
            key: entry.key,
            label: entry.label || entry.key,
            title: entry.label || entry.key,
            fixed: false,
            preview: isPreview,
          }
    stripTabs.push(item)
  }

  const openKeySet = new Set(stripTabs.map((t) => t.key))
  const mru = snapshot.mru.filter((k) => openKeySet.has(k))
  for (const tab of stripTabs) {
    if (!mru.includes(tab.key)) mru.push(tab.key)
  }

  const activeKey = openKeySet.has(snapshot.activeKey)
    ? snapshot.activeKey
    : (mru[0] ?? stripTabs[0]?.key ?? '')

  const recentlyClosed: ClosedWorkspaceTabEntry[] = []
  for (const closed of snapshot.recentlyClosed) {
    if (openKeySet.has(closed.key)) continue
    if (catalog !== undefined && isWorkspaceTabKeyPruned(closed.key, catalog)) continue
    const target = parseResolvedTargetToken(closed.targetToken) ?? parseWorkspaceTabKeyToTarget(closed.key)
    if (target === null) continue
    let right = hydrateTabRightStage(closed.right)
    if (right !== undefined && catalog !== undefined) {
      const prunedStage = pruneRightStageFrames(right.stage, (frame) =>
        isRightStageFramePruned(frame, catalog),
      )
      right =
        prunedStage.tabs.length > 0
          ? {
              stage: prunedStage,
              collapsed: right.collapsed,
              maximized: right.collapsed ? false : right.maximized,
            }
          : undefined
    }
    recentlyClosed.push({
      key: closed.key,
      target,
      label: closed.label,
      ...(right !== undefined ? { right } : {}),
    })
  }

  if (stripTabs.length === 0 && recentlyClosed.length === 0) {
    return createEmptyWorkspaceTabsState()
  }

  return {
    strip: {
      tabs: stripTabs,
      activeKey,
      mru,
    },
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
 * - Restores all background tabs' right stages and `spaceMemory` from `snapshot`.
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
    const exactMatch = snapshot.tabs.find((tab) => {
      const parsed = parseResolvedTargetToken(tab.targetToken)
      return parsed !== null && isSameResolvedTarget(parsed, primaryTarget)
    })
    if (exactMatch !== undefined) {
      activeTabKey = exactMatch.key
    } else {
      const docMatch = snapshot.tabs.find((tab) => {
        if (!tab.key.includes('?')) return false
        return doesTabKeyMatchTargetStructurally(tab.key, primaryTarget)
      })
      if (docMatch !== undefined) {
        activeTabKey = docMatch.key
      }
    }
  }
  const tabRightMemory = hydrateTabRightMemoryFromScene(snapshot)
  const spaceMemory = hydrateSpaceMemoryFromScene(snapshot)

  const savedRight = tabRightMemory.get(activeTabKey)
  const sanitizedSavedStage =
    savedRight !== undefined
      ? primaryTarget.kind === 'conversation'
        ? excludePrimaryConversationFrame(savedRight.stage, primaryTarget.conversationId)
        : savedRight.stage
      : EMPTY_RIGHT_STAGE

  let rightStage: RightStageState
  let rightCollapsed: boolean
  let rightMaximized: boolean

  if (bootLocation.rightFrame !== null) {
    const key = rightStageFrameKey(bootLocation.rightFrame)
    const mode: RightStageTabMode = sanitizedSavedStage.previewKey === key ? 'preview' : 'pinned'
    rightStage = openRightStageTab(sanitizedSavedStage, bootLocation.rightFrame, { mode })
    rightCollapsed = false
    rightMaximized =
      options.inlineDesktop && savedRight !== undefined && !savedRight.collapsed && savedRight.maximized
  } else if (sanitizedSavedStage.tabs.length > 0) {
    rightStage = sanitizedSavedStage
    rightCollapsed = true
    rightMaximized = false
  } else {
    rightStage = EMPTY_RIGHT_STAGE
    rightCollapsed = false
    rightMaximized = false
  }

  setRememberedTabRightStage(tabRightMemory, activeTabKey, rightStage, rightCollapsed, rightMaximized)

  return {
    primaryTarget,
    rightStage,
    rightCollapsed,
    rightMaximized,
    tabRightMemory,
    spaceMemory,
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
  if (target === null) return null
  if (isWorkspaceTargetPruned(target, catalog)) return null

  if (target.kind === 'conversation') {
    const conv = catalog.conversations.find((c) => c.id === target.conversationId)
    if (conv === undefined || isConversationArchived(conv)) return null
  } else if (target.kind === 'agent') {
    if (!isSpaceTargetAvailable(target, spaceInput)) return null
  } else if (target.kind === 'screen') {
    if (catalog.pluginsLoaded && !isSpaceTargetAvailable(target, spaceInput)) return null
  }

  let rightStage = EMPTY_RIGHT_STAGE
  let rightCollapsed = false
  let rightMaximized = false

  const hydratedRight = hydrateTabRightStage(activeTab.right)
  if (hydratedRight !== undefined) {
    let stage = pruneRightStageFrames(hydratedRight.stage, (frame) =>
      isRightStageFramePruned(frame, catalog),
    )
    if (target.kind === 'conversation') {
      stage = excludePrimaryConversationFrame(stage, target.conversationId)
    }
    if (stage.tabs.length > 0) {
      rightStage = stage
      rightCollapsed = options.inlineDesktop ? hydratedRight.collapsed : true
      rightMaximized = options.inlineDesktop && !rightCollapsed ? hydratedRight.maximized : false
    }
  }

  return {
    tabKey: activeTab.key,
    target,
    rightStage,
    rightCollapsed,
    rightMaximized,
  }
}
