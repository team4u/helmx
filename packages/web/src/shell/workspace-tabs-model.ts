/**
 * Pure, zero-React / zero-DOM workspace tabs state machine for `@helmx/web`.
 *
 * Bridges URL-hash `primaryTarget` navigation, live conversation/plugin catalogs,
 * and `@helmx/ui`'s `<TabStrip>` primitive:
 * - maps `ResolvedTarget` to canonical stable tab keys (`screen:<pluginId>/<screenId>`
 *   ignores `sp.*` query params so in-screen navigation stays inside one tab while
 *   remembering the latest `sp.*` params per tab in memory);
 * - enforces VS Code-style preview vs pinned rules (single italic preview slot by
 *   default; auto-pins on double-click/menu pin, active `working`/`blocked` status,
 *   `completionSeq`/`updatedAt` advancement while open, or standby-to-conversation
 *   first-message commit);
 * - persists ONLY pinned existing tabs (`c/<id>`, `overview`, `screen:...`,
 *   `settings:...` — never transient `agent` standby) to `localStorage` under
 *   `helmx:workspace-tabs:v1` with strict schema validation;
 * - prunes deleted conversations (after catalog load) and disabled plugin screens.
 */
import {
  activateTab,
  closeAllClosableTabs,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  openTab,
  pinTab,
  pruneTabs,
  updateTabMeta,
  type HelmxIconName,
  type TabStripItem,
  type TabStripState,
  type TabStripTone,
} from '@helmx/ui'
import {
  resolveLocalizedText,
  type ConversationSummary,
  type HelmxLocale,
  type LocalizedText,
  type Profile,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { isPluginSummaryActive, type PluginActivityLike } from '../lib/live-state.js'
import {
  readStorageItem,
  removeStorageItem,
  writeStorageItem,
  type StorageReader,
  type StorageRemover,
  type StorageWriter,
} from '../lib/storage.js'
import {
  CENTER_TARGETS,
  isPrototypeParamKey,
  isSameResolvedTarget,
  type GroupedUiSpecs,
  type ResolvedTarget,
} from '../lib/types.js'
import { collectEnabledPluginIds, isHumanSelectableProfile, isProfileVisible } from './conversation-status-model.js'

export const WORKSPACE_TABS_STORAGE_KEY = 'helmx:workspace-tabs:v1'
export const MAX_PERSISTED_WORKSPACE_TABS = 64

type CenterTargetKind = (typeof CENTER_TARGETS)[number]

const VALID_SETTINGS_CENTERS: ReadonlySet<string> = new Set<string>(CENTER_TARGETS)

const CENTER_TAB_ICONS: Record<CenterTargetKind, HelmxIconName> = {
  profiles: 'bot',
  models: 'key',
  skills: 'sparkles',
  nodes: 'network',
  plugins: 'puzzle',
}

const CENTER_TAB_LABEL_KEYS: Record<
  CenterTargetKind,
  | 'shell.center.profiles'
  | 'shell.center.models'
  | 'shell.center.skills'
  | 'shell.center.nodes'
  | 'shell.center.plugins'
> = {
  profiles: 'shell.center.profiles',
  models: 'shell.center.models',
  skills: 'shell.center.skills',
  nodes: 'shell.center.nodes',
  plugins: 'shell.center.plugins',
}

const DEFAULT_ASSISTANT_PROFILE_ID = 'assistant'
const DEFAULT_ASSISTANT_LABEL: LocalizedText = { en: 'Personal Assistant', 'zh-CN': '个人助理' }

export interface ConversationActivityBaseline {
  completionSeq: number
  updatedAt: number
}

export interface PersistedWorkspaceTabEntry {
  key: string
  label: string
}

export interface PersistedWorkspaceTabsPayload {
  version: 1
  tabs: PersistedWorkspaceTabEntry[]
  mru?: string[]
}

export interface WorkspaceTabsCatalog {
  conversations: ReadonlyArray<ConversationSummary>
  /** True once an authoritative conversation catalog has been loaded this session. */
  conversationsLoaded: boolean
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>
  /** True once an authoritative plugin catalog has been loaded this session. */
  pluginsLoaded: boolean
  groupedUi: Pick<GroupedUiSpecs, 'screens' | 'sidebarItems'>
  profiles: ReadonlyArray<Profile>
  locale: HelmxLocale
  t: WebMessageTranslator
}

export interface WorkspaceTabsControllerState {
  strip: TabStripState
  /** Latest full `ResolvedTarget` per open tab key (remembers `sp.*` params, draft env, center drawers). */
  targetByKey: Readonly<Record<string, ResolvedTarget>>
  /** Cached non-empty labels restored from `localStorage` before live catalogs finish loading. */
  persistedLabels: Readonly<Record<string, string>>
  /** Per-conversation `{ completionSeq, updatedAt }` baseline captured while open to detect user sends / turn progress. */
  conversationBaselines: Readonly<Record<number, ConversationActivityBaseline>>
  /** Keys explicitly demoted to preview by closing the last remaining tab (cleared on manual pin or new turn progress). */
  suppressedAutoPinKeys: ReadonlyArray<string>
}

export interface ConversationTabStatus {
  statusTone?: TabStripTone
  statusPulse?: boolean
}

export interface ResolvePrimaryNewTopicProfileInput {
  primaryTarget: ResolvedTarget
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'profileId'>>
  profiles: ReadonlyArray<Profile>
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>
}

/**
 * Resolve the default human-selectable profile for the workspace tab bar `[+]` button
 * and last-tab-closed standby fallback:
 * - prefer the active `primaryTarget` conversation/agent profile when human-selectable;
 * - otherwise pick the first human-selectable profile;
 * - return `null` only when no human-selectable profile exists.
 */
export function resolvePrimaryNewTopicProfileId(
  input: ResolvePrimaryNewTopicProfileInput,
): string | null {
  const enabledPluginIds = collectEnabledPluginIds(input.plugins)
  const humanSelectable = input.profiles.filter((profile) =>
    isHumanSelectableProfile(profile, enabledPluginIds),
  )
  if (humanSelectable.length === 0) return null

  let preferredProfileId: string | undefined
  if (input.primaryTarget.kind === 'agent') {
    preferredProfileId = input.primaryTarget.profileId
  } else if (input.primaryTarget.kind === 'conversation') {
    const activeConversationId = input.primaryTarget.conversationId
    preferredProfileId = input.conversations.find(
      (conv) => conv.id === activeConversationId,
    )?.profileId
  }

  if (
    preferredProfileId !== undefined &&
    humanSelectable.some((profile) => profile.id === preferredProfileId)
  ) {
    return preferredProfileId
  }
  return humanSelectable[0]!.id
}

// ---------------------------------------------------------------------------
// Transient standby -> conversation commit handoff (for AgentStandbyPane)
// ---------------------------------------------------------------------------

let pendingStandbyCommit: { profileId: string; conversationId: number } | null = null

/** Record that a primary standby pane (`#/a/<profileId>`) just committed its first message into `#/c/<conversationId>`. */
export function recordStandbyTabCommit(profileId: string, conversationId: number): void {
  if (profileId.trim() === '' || !Number.isSafeInteger(conversationId) || conversationId <= 0) return
  pendingStandbyCommit = { profileId, conversationId }
}

/** Consume a matching standby-to-conversation commit token if present. */
export function consumeStandbyTabCommit(profileId: string, conversationId: number): boolean {
  if (
    pendingStandbyCommit !== null &&
    pendingStandbyCommit.profileId === profileId &&
    pendingStandbyCommit.conversationId === conversationId
  ) {
    pendingStandbyCommit = null
    return true
  }
  return false
}

/** Clear any unconsumed standby commit token (for tests / logout cleanup). */
export function resetStandbyTabCommit(): void {
  pendingStandbyCommit = null
}

// ---------------------------------------------------------------------------
// Canonical Tab Keys & Target Parsing
// ---------------------------------------------------------------------------

function parsePositiveConversationId(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null
  const id = Number(raw)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

function isCleanIdentifierSegment(value: string): boolean {
  if (value === '' || value.trim() !== value) return false
  if (isPrototypeParamKey(value)) return false
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return false
  }
  return true
}

function parseScreenTabKey(key: string): { pluginId: string; screenId: string } | null {
  if (!key.startsWith('screen:')) return null
  const rest = key.slice('screen:'.length)
  const slashIdx = rest.lastIndexOf('/')
  if (slashIdx <= 0 || slashIdx >= rest.length - 1) return null
  const pluginId = rest.slice(0, slashIdx)
  const screenId = rest.slice(slashIdx + 1)
  if (!isCleanIdentifierSegment(pluginId) || !isCleanIdentifierSegment(screenId)) return null
  if (screenId.includes('/')) return null
  return { pluginId, screenId }
}

/** Map any primary `ResolvedTarget` to its canonical stable workspace tab key. */
export function targetToWorkspaceTabKey(target: ResolvedTarget): string {
  switch (target.kind) {
    case 'conversation':
      return `c/${target.conversationId}`
    case 'agent':
      return `agent:${target.profileId}`
    case 'overview':
      return 'overview'
    case 'screen':
      return `screen:${target.pluginId}/${target.screenId}`
    case 'profiles':
    case 'models':
    case 'skills':
    case 'nodes':
    case 'plugins':
      return `settings:${target.kind}`
  }
}

/** Whether `key` is eligible for `localStorage` persistence (excludes `agent:...` and malformed keys). */
export function isPersistableWorkspaceTabKey(key: string): boolean {
  if (isPrototypeParamKey(key)) return false
  if (key === 'overview') return true
  if (key.startsWith('c/')) {
    return parsePositiveConversationId(key.slice(2)) !== null
  }
  if (key.startsWith('screen:')) {
    return parseScreenTabKey(key) !== null
  }
  if (key.startsWith('settings:')) {
    const center = key.slice('settings:'.length)
    return VALID_SETTINGS_CENTERS.has(center)
  }
  return false
}

/** Reconstruct the base `ResolvedTarget` from a canonical workspace tab key. */
export function parseWorkspaceTabKeyToTarget(key: string): ResolvedTarget | null {
  if (isPrototypeParamKey(key)) return null
  if (key === 'overview') return { kind: 'overview' }
  if (key.startsWith('c/')) {
    const conversationId = parsePositiveConversationId(key.slice(2))
    return conversationId !== null ? { kind: 'conversation', conversationId } : null
  }
  if (key.startsWith('agent:')) {
    const profileId = key.slice('agent:'.length)
    if (!isCleanIdentifierSegment(profileId) || profileId.includes('/')) return null
    return { kind: 'agent', profileId }
  }
  if (key.startsWith('screen:')) {
    const parsed = parseScreenTabKey(key)
    return parsed !== null ? { kind: 'screen', pluginId: parsed.pluginId, screenId: parsed.screenId } : null
  }
  if (key.startsWith('settings:')) {
    const center = key.slice('settings:'.length)
    if (!VALID_SETTINGS_CENTERS.has(center)) return null
    return { kind: center as CenterTargetKind }
  }
  return null
}

/** Resolve the full `ResolvedTarget` for an open tab (restoring remembered `sp.*` params / draft env / sub-targets). */
export function resolveWorkspaceTabTarget(
  state: WorkspaceTabsControllerState,
  key: string,
): ResolvedTarget | null {
  if (Object.hasOwn(state.targetByKey, key)) {
    return state.targetByKey[key]!
  }
  return parseWorkspaceTabKeyToTarget(key)
}

// ---------------------------------------------------------------------------
// Live Status Dots, Labels & Auto-Pin Predicates
// ---------------------------------------------------------------------------

/** Derive live status indicator dot props for a conversation tab (`error > blocked > working > unread`). */
export function resolveConversationTabStatus(
  conv: Pick<ConversationSummary, 'status' | 'pendingAskCount' | 'unread'> | undefined,
  isActive: boolean,
): ConversationTabStatus {
  if (conv === undefined) return {}
  if (conv.status === 'error') {
    return { statusTone: 'err' }
  }
  if (conv.status === 'blocked' || conv.pendingAskCount > 0) {
    return { statusTone: 'warn' }
  }
  if (conv.status === 'working') {
    return { statusTone: 'accent', statusPulse: true }
  }
  if (conv.unread === true && !isActive) {
    return { statusTone: 'ok' }
  }
  return {}
}

/** Whether a conversation is actively running or awaiting confirmation/input. */
export function isConversationActivelyEngaged(
  conv: Pick<ConversationSummary, 'status' | 'pendingAskCount'> | undefined,
): boolean {
  if (conv === undefined) return false
  return conv.status === 'working' || conv.status === 'blocked' || conv.pendingAskCount > 0
}

/** Whether an open preview conversation tab should automatically promote to pinned (`preview: false`). */
export function shouldAutoPinConversation(
  conv: Pick<ConversationSummary, 'status' | 'pendingAskCount' | 'completionSeq' | 'updatedAt'> | undefined,
  baseline?: ConversationActivityBaseline,
): boolean {
  if (conv === undefined) return false
  if (isConversationActivelyEngaged(conv)) return true
  if (baseline !== undefined) {
    return conv.completionSeq > baseline.completionSeq || conv.updatedAt > baseline.updatedAt
  }
  return false
}

function resolveAgentProfileLabel(profileId: string, catalog: WorkspaceTabsCatalog): string {
  for (const item of catalog.groupedUi.sidebarItems) {
    const target = item.spec.target
    if (target === `conversation:profile:${profileId}`) {
      const text = resolveLocalizedText(item.spec.label, catalog.locale).trim()
      if (text !== '') return text
    }
  }
  const profile = catalog.profiles.find((p) => p.id === profileId)
  if (
    profileId === DEFAULT_ASSISTANT_PROFILE_ID &&
    (profile?.name === undefined || profile.name === 'Personal Assistant')
  ) {
    return resolveLocalizedText(DEFAULT_ASSISTANT_LABEL, catalog.locale)
  }
  return profile?.name?.trim() || profileId
}

/** Build display metadata (`label`, `icon`, `statusTone`, `statusPulse`, `title`) for a canonical tab key. */
export function buildWorkspaceTabItem(
  key: string,
  catalog: WorkspaceTabsCatalog,
  isActive: boolean,
  persistedLabel?: string,
): TabStripItem {
  if (key.startsWith('c/')) {
    const id = parsePositiveConversationId(key.slice(2)) ?? 0
    const conv = catalog.conversations.find((c) => c.id === id)
    const fallback = catalog.t('shell.conversationFallback', { id })
    const label =
      conv !== undefined
        ? conv.title.trim() !== ''
          ? conv.title.trim()
          : fallback
        : persistedLabel !== undefined && persistedLabel.trim() !== ''
          ? persistedLabel.trim()
          : fallback
    const status = resolveConversationTabStatus(conv, isActive)
    return {
      key,
      label,
      icon: 'message-square',
      title: label,
      ...(status.statusTone !== undefined ? { statusTone: status.statusTone } : {}),
      ...(status.statusPulse !== undefined ? { statusPulse: status.statusPulse } : {}),
    }
  }

  if (key.startsWith('agent:')) {
    const profileId = key.slice('agent:'.length)
    const profileLabel = resolveAgentProfileLabel(profileId, catalog)
    const label = catalog.t('shell.tabs.newTopicWithProfile', { profile: profileLabel })
    return {
      key,
      label,
      icon: 'plus',
      title: label,
    }
  }

  if (key === 'overview') {
    const label = catalog.t('shell.overview.title')
    return {
      key,
      label,
      icon: 'activity',
      title: label,
    }
  }

  if (key.startsWith('screen:')) {
    const parsed = parseScreenTabKey(key)
    const pluginId = parsed?.pluginId ?? ''
    const screenId = parsed?.screenId ?? ''
    const matched = catalog.groupedUi.screens.find(
      (entry) => entry.pluginId === pluginId && entry.spec.id === screenId,
    )
    const fallbackCoord = `${pluginId}/${screenId}`
    const label =
      matched !== undefined
        ? resolveLocalizedText(matched.spec.label, catalog.locale).trim() || fallbackCoord
        : persistedLabel !== undefined && persistedLabel.trim() !== ''
          ? persistedLabel.trim()
          : fallbackCoord
    const icon = (matched?.spec.icon?.trim() || 'layout-grid') as HelmxIconName
    return {
      key,
      label,
      icon,
      title: label,
    }
  }

  if (key.startsWith('settings:')) {
    const center = key.slice('settings:'.length) as CenterTargetKind
    const labelKey = CENTER_TAB_LABEL_KEYS[center] ?? 'shell.center.profiles'
    const icon = CENTER_TAB_ICONS[center] ?? 'settings'
    const label = catalog.t(labelKey)
    return {
      key,
      label,
      icon,
      title: label,
    }
  }

  return { key, label: persistedLabel || key, title: persistedLabel || key }
}

// ---------------------------------------------------------------------------
// Catalog Pruning Verdicts
// ---------------------------------------------------------------------------

/** Whether a canonical workspace tab key should be pruned given the current live catalogs. */
export function isWorkspaceTabKeyPruned(key: string, catalog: WorkspaceTabsCatalog): boolean {
  if (key.startsWith('c/')) {
    const id = parsePositiveConversationId(key.slice(2))
    if (id === null) return true
    if (!catalog.conversationsLoaded) return false
    return !catalog.conversations.some((c) => c.id === id)
  }

  if (key.startsWith('screen:')) {
    const parsed = parseScreenTabKey(key)
    if (parsed === null) return true
    const plugin = catalog.plugins.find((p) => p.id === parsed.pluginId)
    if (plugin !== undefined) {
      if (!isPluginSummaryActive(plugin)) return true
      const pluginScreens = catalog.groupedUi.screens.filter((s) => s.pluginId === parsed.pluginId)
      if (pluginScreens.length > 0 && !pluginScreens.some((s) => s.spec.id === parsed.screenId)) {
        return true
      }
      return false
    }
    if (catalog.groupedUi.screens.some((s) => s.pluginId === parsed.pluginId && s.spec.id === parsed.screenId)) {
      return false
    }
    return catalog.pluginsLoaded
  }

  if (key.startsWith('agent:')) {
    const profileId = key.slice('agent:'.length)
    if (profileId === '') return true
    if (catalog.pluginsLoaded && catalog.profiles.length > 0) {
      const profile = catalog.profiles.find((p) => p.id === profileId)
      if (profile !== undefined && !isProfileVisible(profile, collectEnabledPluginIds(catalog.plugins))) {
        return true
      }
    }
    return false
  }

  return parseWorkspaceTabKeyToTarget(key) === null
}

/** Whether a `ResolvedTarget` belongs to a deleted conversation or disabled plugin screen. */
export function isWorkspaceTargetPruned(target: ResolvedTarget, catalog: WorkspaceTabsCatalog): boolean {
  return isWorkspaceTabKeyPruned(targetToWorkspaceTabKey(target), catalog)
}

// ---------------------------------------------------------------------------
// Persistence (`localStorage` under `helmx:workspace-tabs:v1`)
// ---------------------------------------------------------------------------

export function createEmptyWorkspaceTabsState(): WorkspaceTabsControllerState {
  return {
    strip: { tabs: [], activeKey: '', mru: [] },
    targetByKey: {},
    persistedLabels: {},
    conversationBaselines: {},
    suppressedAutoPinKeys: [],
  }
}

/** Strictly parse and validate a raw JSON string from `helmx:workspace-tabs:v1`. */
export function parsePersistedWorkspaceTabs(raw: string | null): PersistedWorkspaceTabsPayload | null {
  if (raw === null || raw.trim() === '') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  if (record['version'] !== 1 || !Array.isArray(record['tabs'])) return null

  const seen = new Set<string>()
  const tabs: PersistedWorkspaceTabEntry[] = []
  for (const entry of record['tabs']) {
    if (tabs.length >= MAX_PERSISTED_WORKSPACE_TABS) break
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const item = entry as Record<string, unknown>
    const key = item['key']
    const label = item['label']
    if (typeof key !== 'string' || typeof label !== 'string') continue
    if (!isPersistableWorkspaceTabKey(key) || seen.has(key)) continue
    seen.add(key)
    tabs.push({ key, label: label.trim() })
  }

  const mru: string[] = []
  if (Array.isArray(record['mru'])) {
    const seenMru = new Set<string>()
    for (const rawKey of record['mru']) {
      if (typeof rawKey === 'string' && seen.has(rawKey) && !seenMru.has(rawKey)) {
        seenMru.add(rawKey)
        mru.push(rawKey)
      }
    }
  }
  for (const tab of tabs) {
    if (!mru.includes(tab.key)) {
      mru.push(tab.key)
    }
  }

  return { version: 1, tabs, mru }
}

/** Load persisted pinned workspace tabs safely (never throws on corrupt JSON or storage errors). */
export function loadWorkspaceTabs(
  catalog?: WorkspaceTabsCatalog,
  storage?: StorageReader | null,
): WorkspaceTabsControllerState {
  const raw = readStorageItem(WORKSPACE_TABS_STORAGE_KEY, storage)
  const payload = parsePersistedWorkspaceTabs(raw)
  if (payload === null || payload.tabs.length === 0) {
    return createEmptyWorkspaceTabsState()
  }

  const targetByKey: Record<string, ResolvedTarget> = {}
  const persistedLabels: Record<string, string> = {}
  const conversationBaselines: Record<number, ConversationActivityBaseline> = {}
  const stripTabs: TabStripItem[] = []

  for (const entry of payload.tabs) {
    const target = parseWorkspaceTabKeyToTarget(entry.key)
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
    const item: TabStripItem =
      catalog !== undefined
        ? { ...buildWorkspaceTabItem(entry.key, catalog, false, entry.label), fixed: false, preview: false }
        : {
            key: entry.key,
            label: entry.label || entry.key,
            title: entry.label || entry.key,
            fixed: false,
            preview: false,
          }
    stripTabs.push(item)
  }

  if (stripTabs.length === 0) {
    return createEmptyWorkspaceTabsState()
  }

  const openKeySet = new Set(stripTabs.map((t) => t.key))
  const mru = (payload.mru ?? []).filter((k) => openKeySet.has(k))
  for (const tab of stripTabs) {
    if (!mru.includes(tab.key)) mru.push(tab.key)
  }

  return {
    strip: {
      tabs: stripTabs,
      activeKey: stripTabs[0]!.key,
      mru,
    },
    targetByKey,
    persistedLabels,
    conversationBaselines,
    suppressedAutoPinKeys: [],
  }
}

/** Serialize only pinned, persistable tabs (`c/<id>`, `overview`, `screen:...`, `settings:...`). */
export function serializeWorkspaceTabs(state: WorkspaceTabsControllerState): PersistedWorkspaceTabsPayload {
  const pinnedTabs: PersistedWorkspaceTabEntry[] = []
  const pinnedSet = new Set<string>()
  for (const tab of state.strip.tabs) {
    if (pinnedTabs.length >= MAX_PERSISTED_WORKSPACE_TABS) break
    if (tab.fixed === true || tab.preview === true) continue
    if (!isPersistableWorkspaceTabKey(tab.key) || pinnedSet.has(tab.key)) continue
    pinnedSet.add(tab.key)
    pinnedTabs.push({ key: tab.key, label: tab.label })
  }
  const mru = state.strip.mru.filter((key) => pinnedSet.has(key))
  for (const entry of pinnedTabs) {
    if (!mru.includes(entry.key)) mru.push(entry.key)
  }
  return { version: 1, tabs: pinnedTabs, mru }
}

/** Persist pinned workspace tabs to `localStorage` safely (never throws). */
export function saveWorkspaceTabs(
  state: WorkspaceTabsControllerState,
  storage?: (StorageWriter & StorageRemover) | null,
): void {
  const payload = serializeWorkspaceTabs(state)
  if (payload.tabs.length === 0) {
    removeStorageItem(WORKSPACE_TABS_STORAGE_KEY, storage)
    return
  }
  writeStorageItem(WORKSPACE_TABS_STORAGE_KEY, JSON.stringify(payload), storage)
}

// ---------------------------------------------------------------------------
// Internal Map Cleanup & Reference-Preserving Helpers
// ---------------------------------------------------------------------------

function sameStringArray(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sameTargetMap(
  a: Readonly<Record<string, ResolvedTarget>>,
  b: Readonly<Record<string, ResolvedTarget>>,
): boolean {
  if (a === b) return true
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.hasOwn(b, key) || !isSameResolvedTarget(a[key]!, b[key]!)) return false
  }
  return true
}

function sameStringMap(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean {
  if (a === b) return true
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.hasOwn(b, key) || a[key] !== b[key]) return false
  }
  return true
}

function sameBaselinesMap(
  a: Readonly<Record<number, ConversationActivityBaseline>>,
  b: Readonly<Record<number, ConversationActivityBaseline>>,
): boolean {
  if (a === b) return true
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const rawKey of keysA) {
    const id = Number(rawKey)
    const left = a[id]
    const right = b[id]
    if (left === undefined || right === undefined) return false
    if (left.completionSeq !== right.completionSeq || left.updatedAt !== right.updatedAt) {
      return false
    }
  }
  return true
}

function normalizeSoleStandbyFixed(strip: TabStripState): TabStripState {
  if (strip.tabs.length === 0) return strip
  const isSoleStandby = strip.tabs.length === 1 && strip.tabs[0]!.key.startsWith('agent:')
  let changed = false
  const nextTabs = strip.tabs.map((tab) => {
    const nextFixed = isSoleStandby
    const nextPreview = isSoleStandby ? false : tab.preview
    if (tab.fixed === nextFixed && tab.preview === nextPreview) {
      return tab
    }
    changed = true
    return {
      ...tab,
      fixed: nextFixed,
      ...(nextPreview !== undefined ? { preview: nextPreview } : {}),
    }
  })
  if (!changed) return strip
  return {
    tabs: nextTabs,
    activeKey: strip.activeKey,
    mru: isSoleStandby ? [] : strip.mru,
  }
}

function finalizeControllerState(
  prev: WorkspaceTabsControllerState,
  nextStrip: TabStripState,
  rawTargets: Readonly<Record<string, ResolvedTarget>>,
  rawPersistedLabels: Readonly<Record<string, string>>,
  rawBaselines: Readonly<Record<number, ConversationActivityBaseline>>,
  rawSuppressed: ReadonlyArray<string>,
): WorkspaceTabsControllerState {
  const normalizedStrip = normalizeSoleStandbyFixed(nextStrip)
  const openKeys = new Set(normalizedStrip.tabs.map((t) => t.key))
  const openConvIds = new Set<number>()
  for (const key of openKeys) {
    if (key.startsWith('c/')) {
      const id = parsePositiveConversationId(key.slice(2))
      if (id !== null) openConvIds.add(id)
    }
  }

  const nextTargets: Record<string, ResolvedTarget> = {}
  for (const [key, target] of Object.entries(rawTargets)) {
    if (openKeys.has(key)) nextTargets[key] = target
  }
  for (const tab of normalizedStrip.tabs) {
    if (!Object.hasOwn(nextTargets, tab.key)) {
      const parsed = parseWorkspaceTabKeyToTarget(tab.key)
      if (parsed !== null) nextTargets[tab.key] = parsed
    }
  }

  const nextPersistedLabels: Record<string, string> = {}
  for (const [key, label] of Object.entries(rawPersistedLabels)) {
    if (openKeys.has(key)) nextPersistedLabels[key] = label
  }

  const nextBaselines: Record<number, ConversationActivityBaseline> = {}
  for (const [rawId, baseline] of Object.entries(rawBaselines)) {
    const id = Number(rawId)
    if (openConvIds.has(id)) nextBaselines[id] = baseline
  }

  const nextSuppressed = rawSuppressed.filter((key) => {
    const tab = normalizedStrip.tabs.find((t) => t.key === key)
    return tab !== undefined && tab.preview === true
  })

  const resolvedTargets = sameTargetMap(prev.targetByKey, nextTargets) ? prev.targetByKey : nextTargets
  const resolvedLabels = sameStringMap(prev.persistedLabels, nextPersistedLabels)
    ? prev.persistedLabels
    : nextPersistedLabels
  const resolvedBaselines = sameBaselinesMap(prev.conversationBaselines, nextBaselines)
    ? prev.conversationBaselines
    : nextBaselines
  const resolvedSuppressed = sameStringArray(prev.suppressedAutoPinKeys, nextSuppressed)
    ? prev.suppressedAutoPinKeys
    : nextSuppressed

  if (
    prev.strip === normalizedStrip &&
    resolvedTargets === prev.targetByKey &&
    resolvedLabels === prev.persistedLabels &&
    resolvedBaselines === prev.conversationBaselines &&
    resolvedSuppressed === prev.suppressedAutoPinKeys
  ) {
    return prev
  }

  return {
    strip: normalizedStrip,
    targetByKey: resolvedTargets,
    persistedLabels: resolvedLabels,
    conversationBaselines: resolvedBaselines,
    suppressedAutoPinKeys: resolvedSuppressed,
  }
}

// ---------------------------------------------------------------------------
// Controller Transitions
// ---------------------------------------------------------------------------

/**
 * Atomically replace an open `agent:<profileId>` standby tab with `c/<conversationId>`
 * and pin it (`preview: false`) when a standby draft commits its first message.
 */
export function commitWorkspaceStandbyTab(
  state: WorkspaceTabsControllerState,
  profileId: string,
  conversationId: number,
  catalog: WorkspaceTabsCatalog,
): WorkspaceTabsControllerState {
  const standbyKey = `agent:${profileId}`
  const convKey = `c/${conversationId}`
  const target: ResolvedTarget = { kind: 'conversation', conversationId }
  const convItem: TabStripItem = {
    ...buildWorkspaceTabItem(convKey, catalog, true, state.persistedLabels[convKey]),
    preview: false,
  }

  const conv = catalog.conversations.find((c) => c.id === conversationId)
  const nextBaselines: Record<number, ConversationActivityBaseline> = {
    ...state.conversationBaselines,
    ...(conv !== undefined
      ? { [conversationId]: { completionSeq: conv.completionSeq, updatedAt: conv.updatedAt } }
      : {}),
  }
  const nextTargets: Record<string, ResolvedTarget> = {
    ...state.targetByKey,
    [convKey]: target,
  }
  delete nextTargets[standbyKey]

  const standbyIdx = state.strip.tabs.findIndex((t) => t.key === standbyKey)
  const existingConvIdx = state.strip.tabs.findIndex((t) => t.key === convKey)

  let nextStrip: TabStripState
  if (standbyIdx !== -1 && existingConvIdx === -1) {
    const nextTabs = state.strip.tabs.slice()
    nextTabs[standbyIdx] = convItem
    const nextMru = [
      convKey,
      ...state.strip.mru.filter((k) => k !== standbyKey && k !== convKey),
    ]
    nextStrip = {
      tabs: nextTabs,
      activeKey: convKey,
      mru: nextMru,
    }
  } else if (standbyIdx !== -1 && existingConvIdx !== -1) {
    const withoutStandby = closeTab(state.strip, standbyKey)
    nextStrip = openTab(withoutStandby, convItem, { mode: 'pinned' })
  } else {
    nextStrip = openTab(state.strip, convItem, { mode: 'pinned' })
  }

  const refreshedStrip = refreshAllTabMetadata(nextStrip, catalog, state.persistedLabels)
  return finalizeControllerState(
    state,
    refreshedStrip,
    nextTargets,
    state.persistedLabels,
    nextBaselines,
    state.suppressedAutoPinKeys.filter((k) => k !== convKey),
  )
}

function refreshAllTabMetadata(
  strip: TabStripState,
  catalog: WorkspaceTabsCatalog,
  persistedLabels: Readonly<Record<string, string>>,
): TabStripState {
  let nextStrip = strip
  for (const tab of nextStrip.tabs) {
    const fresh = buildWorkspaceTabItem(
      tab.key,
      catalog,
      tab.key === nextStrip.activeKey,
      persistedLabels[tab.key],
    )
    nextStrip = updateTabMeta(nextStrip, tab.key, {
      label: fresh.label,
      icon: fresh.icon,
      title: fresh.title,
      statusTone: fresh.statusTone,
      statusPulse: fresh.statusPulse,
    })
  }
  return nextStrip
}

/**
 * Sync the URL-hash `primaryTarget` into the workspace tab strip:
 * - opens new targets in `'preview'` mode by default (reusing any clean italic preview slot);
 * - auto-pins conversations that are actively `working` or `blocked` (`pendingAskCount > 0`);
 * - atomically replaces `agent:<profileId>` with `c/<id>` (pinned) on standby first-message commit;
 * - updates remembered `sp.*` params / draft env / center drawer coordinates in `targetByKey`.
 */
export function syncWorkspacePrimaryTarget(
  state: WorkspaceTabsControllerState,
  target: ResolvedTarget,
  catalog: WorkspaceTabsCatalog,
  options?: { committedFromStandbyProfileId?: string },
): WorkspaceTabsControllerState {
  if (isWorkspaceTargetPruned(target, catalog)) {
    return state
  }

  if (target.kind === 'conversation' && options?.committedFromStandbyProfileId !== undefined) {
    return commitWorkspaceStandbyTab(
      state,
      options.committedFromStandbyProfileId,
      target.conversationId,
      catalog,
    )
  }

  const key = targetToWorkspaceTabKey(target)
  const item = buildWorkspaceTabItem(key, catalog, true, state.persistedLabels[key])

  let mode: 'preview' | 'pinned' = 'preview'
  const nextBaselines: Record<number, ConversationActivityBaseline> = {
    ...state.conversationBaselines,
  }
  let nextSuppressed = state.suppressedAutoPinKeys

  if (target.kind === 'conversation') {
    const conv = catalog.conversations.find((c) => c.id === target.conversationId)
    if (conv !== undefined) {
      const existingBaseline = nextBaselines[conv.id]
      const suppressed = state.suppressedAutoPinKeys.includes(key)
      if (!suppressed && shouldAutoPinConversation(conv, existingBaseline)) {
        mode = 'pinned'
      }
      if (existingBaseline === undefined) {
        nextBaselines[conv.id] = {
          completionSeq: conv.completionSeq,
          updatedAt: conv.updatedAt,
        }
      }
    }
    // Navigating explicitly to a different tab then back clears any one-shot close suppression.
    if (state.strip.activeKey !== '' && state.strip.activeKey !== key && nextSuppressed.includes(key)) {
      nextSuppressed = nextSuppressed.filter((k) => k !== key)
    }
  }

  let nextStrip = openTab(state.strip, item, { mode })
  nextStrip = refreshAllTabMetadata(nextStrip, catalog, state.persistedLabels)

  const nextTargets: Record<string, ResolvedTarget> = {
    ...state.targetByKey,
    [key]: target,
  }

  return finalizeControllerState(
    state,
    nextStrip,
    nextTargets,
    state.persistedLabels,
    nextBaselines,
    nextSuppressed,
  )
}

/**
 * Reconcile open tabs against live `conversations`, `plugins`, `groupedUi`, `profiles`, and `locale`:
 * - prunes deleted conversations (once `conversationsLoaded` is true) and disabled plugin screens;
 * - promotes preview conversation tabs to pinned when `working`, `blocked`, or `completionSeq`/`updatedAt` advances;
 * - updates labels, icons, and live conversation status dots (`err`, `warn`, pulsing `accent` working, inactive `ok` unread).
 */
export function reconcileWorkspaceTabsCatalog(
  state: WorkspaceTabsControllerState,
  catalog: WorkspaceTabsCatalog,
): WorkspaceTabsControllerState {
  if (state.strip.tabs.length === 0) return state

  const validKeys = new Set<string>()
  for (const tab of state.strip.tabs) {
    if (!isWorkspaceTabKeyPruned(tab.key, catalog)) {
      validKeys.add(tab.key)
    }
  }

  if (
    state.strip.tabs.length === 1 &&
    state.strip.tabs[0]!.fixed === true &&
    !validKeys.has(state.strip.tabs[0]!.key)
  ) {
    return createEmptyWorkspaceTabsState()
  }

  let nextStrip = pruneTabs(state.strip, validKeys, { keepDirty: false })
  if (nextStrip.tabs.length === 0) {
    return createEmptyWorkspaceTabsState()
  }

  const nextBaselines: Record<number, ConversationActivityBaseline> = {
    ...state.conversationBaselines,
  }
  const nextPersistedLabels: Record<string, string> = { ...state.persistedLabels }
  let nextSuppressed = state.suppressedAutoPinKeys

  for (const tab of nextStrip.tabs) {
    if (tab.key.startsWith('c/')) {
      const id = parsePositiveConversationId(tab.key.slice(2))
      const conv = id !== null ? catalog.conversations.find((c) => c.id === id) : undefined
      if (conv !== undefined && id !== null) {
        if (Object.hasOwn(nextPersistedLabels, tab.key)) {
          delete nextPersistedLabels[tab.key]
        }
        const prevBaseline = nextBaselines[id]
        const turnAdvanced =
          prevBaseline !== undefined &&
          (conv.completionSeq > prevBaseline.completionSeq || conv.updatedAt > prevBaseline.updatedAt)
        if (turnAdvanced && nextSuppressed.includes(tab.key)) {
          nextSuppressed = nextSuppressed.filter((k) => k !== tab.key)
        }
        const suppressed = nextSuppressed.includes(tab.key)
        if (tab.preview === true && !suppressed && shouldAutoPinConversation(conv, prevBaseline)) {
          nextStrip = pinTab(nextStrip, tab.key)
        }
        if (
          prevBaseline === undefined ||
          prevBaseline.completionSeq !== conv.completionSeq ||
          prevBaseline.updatedAt !== conv.updatedAt
        ) {
          nextBaselines[id] = {
            completionSeq: conv.completionSeq,
            updatedAt: conv.updatedAt,
          }
        }
      }
    } else if (tab.key.startsWith('screen:')) {
      const parsed = parseScreenTabKey(tab.key)
      if (
        parsed !== null &&
        Object.hasOwn(nextPersistedLabels, tab.key) &&
        catalog.groupedUi.screens.some(
          (s) => s.pluginId === parsed.pluginId && s.spec.id === parsed.screenId,
        )
      ) {
        delete nextPersistedLabels[tab.key]
      }
    }
  }

  nextStrip = refreshAllTabMetadata(nextStrip, catalog, nextPersistedLabels)

  return finalizeControllerState(
    state,
    nextStrip,
    state.targetByKey,
    nextPersistedLabels,
    nextBaselines,
    nextSuppressed,
  )
}

/** Pin a preview tab (`preview: false`) on double-click or context-menu Pin action. */
export function pinWorkspaceTab(
  state: WorkspaceTabsControllerState,
  key: string,
): WorkspaceTabsControllerState {
  const nextStrip = pinTab(state.strip, key)
  const nextSuppressed = state.suppressedAutoPinKeys.filter((k) => k !== key)
  return finalizeControllerState(
    state,
    nextStrip,
    state.targetByKey,
    state.persistedLabels,
    state.conversationBaselines,
    nextSuppressed,
  )
}

/** Activate an existing tab and refresh active/unread status dots. */
export function activateWorkspaceTab(
  state: WorkspaceTabsControllerState,
  key: string,
  catalog: WorkspaceTabsCatalog,
): WorkspaceTabsControllerState {
  let nextStrip = activateTab(state.strip, key)
  if (nextStrip === state.strip) return state
  nextStrip = refreshAllTabMetadata(nextStrip, catalog, state.persistedLabels)
  return finalizeControllerState(
    state,
    nextStrip,
    state.targetByKey,
    state.persistedLabels,
    state.conversationBaselines,
    state.suppressedAutoPinKeys,
  )
}

/** Close a single tab (never deletes the underlying conversation). */
export function closeWorkspaceTab(
  state: WorkspaceTabsControllerState,
  key: string,
  catalog: WorkspaceTabsCatalog,
): WorkspaceTabsControllerState {
  let nextStrip = closeTab(state.strip, key)
  if (nextStrip === state.strip) return state
  if (nextStrip.tabs.length === 0) return createEmptyWorkspaceTabsState()
  nextStrip = refreshAllTabMetadata(nextStrip, catalog, state.persistedLabels)
  return finalizeControllerState(
    state,
    nextStrip,
    state.targetByKey,
    state.persistedLabels,
    state.conversationBaselines,
    state.suppressedAutoPinKeys,
  )
}

/** Close all non-fixed tabs except `keepKey`. */
export function closeOtherWorkspaceTabs(
  state: WorkspaceTabsControllerState,
  keepKey: string,
  catalog: WorkspaceTabsCatalog,
): WorkspaceTabsControllerState {
  let nextStrip = closeOtherTabs(state.strip, keepKey, { skipDirty: false })
  if (nextStrip === state.strip) return state
  nextStrip = refreshAllTabMetadata(nextStrip, catalog, state.persistedLabels)
  return finalizeControllerState(
    state,
    nextStrip,
    state.targetByKey,
    state.persistedLabels,
    state.conversationBaselines,
    state.suppressedAutoPinKeys,
  )
}

/** Close all non-fixed tabs strictly to the right of `pivotKey`. */
export function closeWorkspaceTabsToRight(
  state: WorkspaceTabsControllerState,
  pivotKey: string,
  catalog: WorkspaceTabsCatalog,
): WorkspaceTabsControllerState {
  let nextStrip = closeTabsToRight(state.strip, pivotKey, { skipDirty: false })
  if (nextStrip === state.strip) return state
  nextStrip = refreshAllTabMetadata(nextStrip, catalog, state.persistedLabels)
  return finalizeControllerState(
    state,
    nextStrip,
    state.targetByKey,
    state.persistedLabels,
    state.conversationBaselines,
    state.suppressedAutoPinKeys,
  )
}

/** Close all non-fixed tabs in the workspace strip. */
export function closeAllWorkspaceTabs(
  state: WorkspaceTabsControllerState,
  catalog: WorkspaceTabsCatalog,
): WorkspaceTabsControllerState {
  let nextStrip = closeAllClosableTabs(state.strip, { skipDirty: false })
  if (nextStrip === state.strip) return state
  if (nextStrip.tabs.length === 0) return createEmptyWorkspaceTabsState()
  nextStrip = refreshAllTabMetadata(nextStrip, catalog, state.persistedLabels)
  return finalizeControllerState(
    state,
    nextStrip,
    state.targetByKey,
    state.persistedLabels,
    state.conversationBaselines,
    state.suppressedAutoPinKeys,
  )
}

/**
 * Re-seed a single target as an unpinned preview tab when the user closes the last
 * tab on screen and no distinct standby fallback target exists.
 */
export function seedSinglePreviewWorkspaceTab(
  target: ResolvedTarget,
  catalog: WorkspaceTabsCatalog,
): WorkspaceTabsControllerState {
  const key = targetToWorkspaceTabKey(target)
  const isSoleStandby = key.startsWith('agent:')
  const item: TabStripItem = {
    ...buildWorkspaceTabItem(key, catalog, true),
    preview: !isSoleStandby,
    fixed: isSoleStandby,
  }
  const conversationBaselines: Record<number, ConversationActivityBaseline> = {}
  if (target.kind === 'conversation') {
    const conv = catalog.conversations.find((c) => c.id === target.conversationId)
    if (conv !== undefined) {
      conversationBaselines[conv.id] = {
        completionSeq: conv.completionSeq,
        updatedAt: conv.updatedAt,
      }
    }
  }
  return {
    strip: {
      tabs: [item],
      activeKey: key,
      mru: isSoleStandby ? [] : [key],
    },
    targetByKey: { [key]: target },
    persistedLabels: {},
    conversationBaselines,
    suppressedAutoPinKeys: isSoleStandby ? [] : [key],
  }
}

/**
 * Whether `<WorkspaceTabBar>` should render visibly in `.helmx-primary-pane`:
 * - hidden during initial home-landing resolution or when empty;
 * - on desktop (`!options.isMobileViewport`), always visible (zero layout shift, 100% discoverability);
 * - on mobile (`options.isMobileViewport`), shown once 2+ tabs are open.
 */
export function shouldShowWorkspaceTabBar(
  state: WorkspaceTabsControllerState,
  options: { isMobileViewport: boolean; homeLandingPending: boolean },
): boolean {
  if (options.homeLandingPending || state.strip.tabs.length === 0) return false
  if (!options.isMobileViewport) return true
  return state.strip.tabs.length >= 2
}
