/**
 * Pure, zero-React / zero-DOM workspace tabs state machine for `@helmx/web`.
 *
 * Bridges URL-hash `primaryTarget` navigation, live conversation/plugin catalogs,
 * and `@helmx/ui`'s `<TabStrip>` primitive:
 * - maps `ResolvedTarget` to canonical stable tab keys (`screen:<pluginId>/<screenId>`
 *   ignores `sp.*` query params so in-screen navigation stays inside one tab while
 *   remembering the latest `sp.*` params per tab in memory);
 * - enforces unified object-aware preview vs pinned rules across all viewports (working
 *   targets — conversations, multi-doc documents, overview, single-page views — open as
 *   pinned by default; auto-replaceable navigation shells — clean standby pages, settings
 *   centers, and multi-doc base directories — open in family-scoped preview; explicit
 *   `mode: 'preview'` callers such as `Alt+↑/↓` reuse a single clean working preview slot
 *   without disturbing navigation shells; active `working`/`blocked` status,
 *   `completionSeq`/`updatedAt` advancement while open, or standby-to-conversation
 *   first-message commit auto-pin);
 * - delegates dual-tier persistence (`sessionStorage` + `localStorage`) to
 *   `workspace-scene-model.ts` over `@helmx/ui`'s `UiStateStore`;
 * - prunes deleted conversations (after catalog load) and disabled plugin screens/panels.
 */
import {
  activateTab,
  closeTab,
  openTab,
  pinTab,
  pruneTabs,
  reorderTab,
  STATUS_LIGHT_PRIORITY,
  updateTabMeta,
  type HelmxIconName,
  type ScreenTabMetaUpdate,
  type StatusLightTone,
  type TabStripItem,
  type TabStripState,
} from '@helmx/ui'
import {
  resolveLocalizedText,
  type ConversationSummary,
  type HelmxLocale,
  type LocalizedText,
  type Profile,
  type ScreenSpec,
  type ScreenWorkspaceTabsSpec,
  type SidebarItemBadgeSpec,
  type SidebarItemSpec,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { isPluginSummaryActive, type PluginActivityLike } from '../lib/live-state.js'
import {
  isSameRememberedTabRightStage,
  parsePluginWorkbenchTab,
  pruneRightStageFrames,
  type RememberedTabRightStage,
  type RightStageFrame,
} from '../lib/right-stage-model.js'
import {
  CENTER_TARGETS,
  isPrototypeParamKey,
  isSameResolvedTarget,
  parseScreenTargetQuery,
  type GroupedUiSpecs,
  type QualifiedUiSpec,
  type ResolvedTarget,
} from '../lib/types.js'
import {
  resolveConversationStatusLight,
  resolveConversationSubtreeBackground,
} from './background-activity-model.js'
import {
  collectEnabledPluginIds,
  isHumanSelectableProfile,
  isProfileVisible,
  type ConversationBackgroundIndex,
} from './conversation-status-model.js'
import {
  resolveScreenAggregateDocStatus,
  resolveScreenBadgeDocStatus,
  resolveScreenItemDocStatus,
} from './screen-status-model.js'

export const MAX_PERSISTED_WORKSPACE_TABS = 64
export const MAX_RECENTLY_CLOSED_WORKSPACE_TABS = 10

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

export interface WorkspaceTabsCatalog {
  conversations: ReadonlyArray<ConversationSummary>
  /** True once an authoritative conversation catalog has been loaded this session. */
  conversationsLoaded: boolean
  /** Optional background in-flight index (workflow/plan/swarm accent badges + compaction). */
  background?: ConversationBackgroundIndex
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>
  /** True once an authoritative plugin catalog has been loaded this session. */
  pluginsLoaded: boolean
  groupedUi: Pick<GroupedUiSpecs, 'screens' | 'sidebarItems'> &
    Partial<Pick<GroupedUiSpecs, 'workbenchPanels'>>
  /** Optional live plugin public docs map (`${pluginId}/${docName}` -> value) for declarative `workspaceTabs.itemStatus` and `sidebarItem.badge`. */
  pluginDocs?: Readonly<Record<string, unknown>>
  /** Optional currently visible screen targets (primary / open split / active right stage) for directory-tab exclusion. */
  viewedScreenTargets?: ReadonlyArray<Extract<ResolvedTarget, { kind: 'screen' }>>
  profiles: ReadonlyArray<Profile>
  locale: HelmxLocale
  t: WebMessageTranslator
}

export interface ClosedWorkspaceTabEntry {
  key: string
  target: ResolvedTarget
  label: string
  /** Optional companion right stage remembered when the tab was closed. */
  right?: RememberedTabRightStage
}

export interface WorkspaceTabsControllerState {
  strip: TabStripState
  /** Latest full `ResolvedTarget` per open tab key (remembers `sp.*` params, draft env, center drawers). */
  targetByKey: Readonly<Record<string, ResolvedTarget>>
  /** Cached non-empty labels restored from persisted workspace scene before live catalogs finish loading. */
  persistedLabels: Readonly<Record<string, string>>
  /** Per-conversation `{ completionSeq, updatedAt }` baseline captured while open to detect user sends / turn progress. */
  conversationBaselines: Readonly<Record<number, ConversationActivityBaseline>>
  /** Keys explicitly demoted to preview by closing the last remaining tab (cleared on manual pin or new turn progress). */
  suppressedAutoPinKeys: ReadonlyArray<string>
  /** Bounded stack of recently closed persistable tabs (newest first; persisted via WorkspaceScene). */
  recentlyClosed: ReadonlyArray<ClosedWorkspaceTabEntry>
}

export interface ConversationTabStatus {
  statusTone?: StatusLightTone
  statusLabel?: string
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

export interface ParsedScreenTabKey {
  pluginId: string
  screenId: string
  params?: Record<string, string>
}

/** Canonical base coordinate key for a plugin screen (without document query params). */
export function screenBaseKey(pluginId: string, screenId: string): `screen:${string}` {
  return `screen:${pluginId}/${screenId}`
}

/** Parse a `screen:<pluginId>/<screenId>[?<k>=<encV>&...]` workspace tab key losslessly. */
export function parseScreenTabKey(key: string): ParsedScreenTabKey | null {
  if (!key.startsWith('screen:')) return null
  const rest = key.slice('screen:'.length)
  const queryIdx = rest.indexOf('?')
  const pathPart = queryIdx === -1 ? rest : rest.slice(0, queryIdx)
  const slashIdx = pathPart.lastIndexOf('/')
  if (slashIdx <= 0 || slashIdx >= pathPart.length - 1) return null
  const pluginId = pathPart.slice(0, slashIdx)
  const screenId = pathPart.slice(slashIdx + 1)
  if (!isCleanIdentifierSegment(pluginId) || !isCleanIdentifierSegment(screenId)) return null
  if (screenId.includes('/')) return null
  if (queryIdx === -1) {
    return { pluginId, screenId }
  }
  const rawQuery = rest.slice(queryIdx + 1)
  if (rawQuery === '') return null
  const params = parseScreenTargetQuery(rawQuery)
  if (params === null || params === undefined) return null
  return { pluginId, screenId, params }
}

/** Extract the trailing path segment (basename) from a `titleParam` value. */
export function extractScreenTitleParamBasename(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (trimmed === '') return ''
  const slashIdx = trimmed.lastIndexOf('/')
  return slashIdx === -1 ? trimmed : trimmed.slice(slashIdx + 1)
}

/** Extract the parent directory segment from a `titleParam` value (or undefined when at root). */
export function extractScreenTitleParamParentDir(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/\/+$/, '')
  const slashIdx = trimmed.lastIndexOf('/')
  if (slashIdx <= 0) return undefined
  const parent = trimmed.slice(0, slashIdx).trim()
  return parent !== '' ? parent : undefined
}

/** Whether a screen target satisfies a screen spec's `workspaceTabs` document-tab identity rules. */
export function isDocScreenTarget(
  target: Extract<ResolvedTarget, { kind: 'screen' }>,
  workspaceTabs?: ScreenWorkspaceTabsSpec,
): boolean {
  if (workspaceTabs === undefined || target.params === undefined) return false
  const required =
    workspaceTabs.requiredKeyParams !== undefined && workspaceTabs.requiredKeyParams.length > 0
      ? workspaceTabs.requiredKeyParams
      : workspaceTabs.keyParams
  if (required.length === 0) return false
  for (const paramKey of required) {
    const value = target.params[paramKey]
    if (typeof value !== 'string' || value === '') return false
  }
  return workspaceTabs.keyParams.some((paramKey) => {
    const value = target.params?.[paramKey]
    return typeof value === 'string' && value !== ''
  })
}

/** Whether a canonical workspace tab key represents one of the five settings centers. */
export function isSettingsTabKey(key: string): boolean {
  if (!key.startsWith('settings:')) return false
  return VALID_SETTINGS_CENTERS.has(key.slice('settings:'.length))
}

/** Whether a canonical workspace tab key is the base directory page of a multi-doc (`workspaceTabs`) screen. */
export function isMultiDocBaseTabKey(
  key: string,
  screens?: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
): boolean {
  if (screens === undefined || !key.startsWith('screen:')) return false
  const parsed = parseScreenTabKey(key)
  if (parsed === null || (parsed.params !== undefined && Object.keys(parsed.params).length > 0)) {
    return false
  }
  const matched = screens.find(
    (entry) => entry.pluginId === parsed.pluginId && entry.spec.id === parsed.screenId,
  )
  return matched?.spec.workspaceTabs !== undefined
}

/** Whether `childKey` is a document tab belonging to the multi-doc base directory `baseKey`. */
export function isChildDocOfBaseTabKey(
  childKey: string,
  baseKey: string,
  screens?: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
): boolean {
  if (!isMultiDocBaseTabKey(baseKey, screens) || !childKey.startsWith('screen:')) return false
  const base = parseScreenTabKey(baseKey)
  const child = parseScreenTabKey(childKey)
  if (base === null || child === null) return false
  if (child.pluginId !== base.pluginId || child.screenId !== base.screenId) return false
  return child.params !== undefined && Object.keys(child.params).length > 0
}

/**
 * Whether `target` is an auto-replaceable navigation target (agent standby pages,
 * settings centers, and multi-doc screen base directory pages) that opens in
 * family-scoped preview by default instead of accumulating pinned tabs, while
 * conversations, multi-doc documents, overview, and single-page views open pinned.
 */
export function isAutoReplaceableNavTarget(
  target: ResolvedTarget,
  screens?: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
): boolean {
  if (
    target.kind === 'agent' ||
    target.kind === 'profiles' ||
    target.kind === 'models' ||
    target.kind === 'skills' ||
    target.kind === 'nodes' ||
    target.kind === 'plugins'
  ) {
    return true
  }
  if (target.kind === 'screen' && screens !== undefined) {
    const wsSpec = screens.find(
      (entry) => entry.pluginId === target.pluginId && entry.spec.id === target.screenId,
    )?.spec.workspaceTabs
    if (wsSpec !== undefined && !isDocScreenTarget(target, wsSpec)) {
      return true
    }
  }
  return false
}

/** Map any primary `ResolvedTarget` to its canonical stable workspace tab key. */
export function targetToWorkspaceTabKey(
  target: ResolvedTarget,
  screens?: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
): string {
  switch (target.kind) {
    case 'conversation':
      return `c/${target.conversationId}`
    case 'agent':
      return `agent:${target.profileId}`
    case 'overview':
      return 'overview'
    case 'screen': {
      const base = screenBaseKey(target.pluginId, target.screenId)
      if (screens === undefined || target.params === undefined) {
        return base
      }
      const wsSpec = screens.find(
        (entry) => entry.pluginId === target.pluginId && entry.spec.id === target.screenId,
      )?.spec.workspaceTabs
      if (!isDocScreenTarget(target, wsSpec) || wsSpec === undefined) {
        return base
      }
      const presentKeys = wsSpec.keyParams
        .filter((paramKey) => {
          const value = target.params?.[paramKey]
          return typeof value === 'string' && value !== ''
        })
        .sort()
      if (presentKeys.length === 0) return base
      const query = presentKeys
        .map((paramKey) => `${encodeURIComponent(paramKey)}=${encodeURIComponent(target.params![paramKey]!)}`)
        .join('&')
      return `${base}?${query}`
    }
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
    return parsed !== null
      ? {
          kind: 'screen',
          pluginId: parsed.pluginId,
          screenId: parsed.screenId,
          ...(parsed.params !== undefined ? { params: parsed.params } : {}),
        }
      : null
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

/** Derive live status light props for a conversation tab (`failed > blocked > working > background > done(unread)`). */
export function resolveConversationTabStatus(
  conv:
    | Pick<
        ConversationSummary,
        'id' | 'status' | 'pendingAskCount' | 'unread' | 'doing' | 'lastError' | 'contextUsage'
      >
    | undefined,
  isActive: boolean,
  background?: ConversationBackgroundIndex,
  conversations?: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId'>>,
  t?: WebMessageTranslator,
): ConversationTabStatus {
  if (conv === undefined) return {}
  const subtreeBackground = resolveConversationSubtreeBackground(conv.id, background, conversations)
  const resolved = resolveConversationStatusLight({
    conv,
    background: subtreeBackground,
    showDone: conv.unread === true && !isActive,
    t,
  })
  if (resolved.tone === null) return {}
  return {
    statusTone: resolved.tone,
    ...(resolved.tooltip !== '' ? { statusLabel: resolved.tooltip } : {}),
  }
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

function findSidebarBadgeForScreen(
  pluginId: string,
  screenId: string,
  sidebarItems: ReadonlyArray<QualifiedUiSpec<SidebarItemSpec>>,
): { pluginId: string; badge: SidebarItemBadgeSpec } | undefined {
  const baseCoord = screenBaseKey(pluginId, screenId)
  for (const item of sidebarItems) {
    if (item.spec.badge === undefined || item.spec.target === undefined) continue
    if (item.spec.target === baseCoord) {
      return { pluginId: item.pluginId, badge: item.spec.badge }
    }
    const parsed = parseScreenTabKey(item.spec.target)
    if (
      parsed !== null &&
      parsed.pluginId === pluginId &&
      parsed.screenId === screenId &&
      (parsed.params === undefined || Object.keys(parsed.params).length === 0)
    ) {
      return { pluginId: item.pluginId, badge: item.spec.badge }
    }
  }
  return undefined
}

/** Collect all `${pluginId}/${doc}` keys declared via `screen.workspaceTabs.itemStatus` or screen-targeting `sidebarItem.badge`. */
export function collectScreenItemStatusDocKeys(
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
  sidebarItems: ReadonlyArray<QualifiedUiSpec<SidebarItemSpec>> = [],
): Set<string> {
  const keys = new Set<string>()
  for (const entry of screens) {
    const doc = entry.spec.workspaceTabs?.itemStatus?.doc
    if (doc !== undefined && doc !== '') {
      keys.add(`${entry.pluginId}/${doc}`)
    }
  }
  for (const item of sidebarItems) {
    if (item.spec.badge === undefined || item.spec.target === undefined) continue
    if (!item.spec.target.startsWith('screen:')) continue
    const doc = item.spec.badge.doc
    if (doc !== '') {
      keys.add(`${item.pluginId}/${doc}`)
    }
  }
  return keys
}

/**
 * Collect unloaded `{ pluginId, doc }` pairs referenced by currently open screen tabs
 * (document tabs & directory base tabs with `workspaceTabs.itemStatus`, plus single-page
 * plugin screen tabs backed by a matching `sidebarItem.badge`).
 */
export function collectMissingWorkspaceTabStatusDocs(
  tabs: ReadonlyArray<TabStripItem>,
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
  pluginDocs: Readonly<Record<string, unknown>> | undefined,
  sidebarItems: ReadonlyArray<QualifiedUiSpec<SidebarItemSpec>> = [],
): Array<{ pluginId: string; doc: string }> {
  if (tabs.length === 0) return []
  const screenByCoord = new Map<string, QualifiedUiSpec<ScreenSpec>>()
  for (const entry of screens) {
    if (entry.spec.workspaceTabs?.itemStatus !== undefined) {
      screenByCoord.set(`${entry.pluginId}/${entry.spec.id}`, entry)
    }
  }
  const seen = new Set<string>()
  const missing: Array<{ pluginId: string; doc: string }> = []
  const considerDoc = (pluginId: string, doc: string): void => {
    const docKey = `${pluginId}/${doc}`
    if (seen.has(docKey)) return
    seen.add(docKey)
    if (pluginDocs === undefined || !Object.hasOwn(pluginDocs, docKey)) {
      missing.push({ pluginId, doc })
    }
  }
  for (const tab of tabs) {
    if (!tab.key.startsWith('screen:')) continue
    const parsed = parseScreenTabKey(tab.key)
    if (parsed === null) continue
    const isDocTab = parsed.params !== undefined && Object.keys(parsed.params).length > 0
    const matched = screenByCoord.get(`${parsed.pluginId}/${parsed.screenId}`)
    const itemStatusDoc = matched?.spec.workspaceTabs?.itemStatus?.doc
    if (matched !== undefined && itemStatusDoc !== undefined) {
      considerDoc(matched.pluginId, itemStatusDoc)
      continue
    }
    if (!isDocTab && sidebarItems.length > 0) {
      const badgeRef = findSidebarBadgeForScreen(parsed.pluginId, parsed.screenId, sidebarItems)
      if (badgeRef !== undefined) {
        considerDoc(badgeRef.pluginId, badgeRef.badge.doc)
      }
    }
  }
  return missing
}

/**
 * Whether `next` changed any persisted workspace-scene field compared to `prev`
 * (ignoring ephemeral UI-only fields like `statusTone`, `statusLabel`, `dirty`, `icon`, `title`).
 */
export function hasPersistedWorkspaceTabsChanged(
  prev: WorkspaceTabsControllerState,
  next: WorkspaceTabsControllerState,
): boolean {
  if (prev === next) return false
  if (
    prev.strip.activeKey !== next.strip.activeKey ||
    prev.strip.tabs.length !== next.strip.tabs.length ||
    prev.strip.mru.length !== next.strip.mru.length ||
    prev.recentlyClosed !== next.recentlyClosed ||
    prev.persistedLabels !== next.persistedLabels ||
    prev.targetByKey !== next.targetByKey
  ) {
    return true
  }
  for (let i = 0; i < prev.strip.mru.length; i += 1) {
    if (prev.strip.mru[i] !== next.strip.mru[i]) return true
  }
  for (let i = 0; i < prev.strip.tabs.length; i += 1) {
    const a = prev.strip.tabs[i]!
    const b = next.strip.tabs[i]!
    if (
      a.key !== b.key ||
      a.label !== b.label ||
      a.preview !== b.preview ||
      a.fixed !== b.fixed
    ) {
      return true
    }
  }
  return false
}

function collectDirectoryExcludedItemIds(
  pluginId: string,
  screenId: string,
  wsSpec: ScreenWorkspaceTabsSpec,
  activeKey: string | undefined,
  viewedScreenTargets: ReadonlyArray<Extract<ResolvedTarget, { kind: 'screen' }>> | undefined,
): Set<string> {
  const matchKey = wsSpec.itemStatus?.keyParam ?? wsSpec.keyParams[0]
  const excluded = new Set<string>()
  if (matchKey === undefined) return excluded
  if (activeKey !== undefined && activeKey.startsWith('screen:')) {
    const parsedActive = parseScreenTabKey(activeKey)
    if (
      parsedActive !== null &&
      parsedActive.pluginId === pluginId &&
      parsedActive.screenId === screenId
    ) {
      const activeId = parsedActive.params?.[matchKey]
      if (typeof activeId === 'string' && activeId !== '') {
        excluded.add(activeId)
      }
    }
  }
  if (viewedScreenTargets !== undefined) {
    for (const target of viewedScreenTargets) {
      if (target.pluginId !== pluginId || target.screenId !== screenId) continue
      const viewedId = target.params?.[matchKey]
      if (typeof viewedId === 'string' && viewedId !== '') {
        excluded.add(viewedId)
      }
    }
  }
  return excluded
}

/** Build display metadata (`label`, `icon`, `statusTone`, `statusLabel`, `title`, `dirty`) for a canonical tab key. */
export function buildWorkspaceTabItem(
  key: string,
  catalog: WorkspaceTabsCatalog,
  isActive: boolean,
  persistedLabel?: string,
  dynamicMeta?: ScreenTabMetaUpdate,
  activeKey?: string,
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
    const status = resolveConversationTabStatus(
      conv,
      isActive,
      catalog.background,
      catalog.conversations,
      catalog.t,
    )
    return {
      key,
      label,
      icon: 'message-square',
      title: label,
      ...(status.statusTone !== undefined ? { statusTone: status.statusTone } : {}),
      ...(status.statusLabel !== undefined ? { statusLabel: status.statusLabel } : {}),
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
    const isDocTab = parsed?.params !== undefined && Object.keys(parsed.params).length > 0
    const matched = catalog.groupedUi.screens.find(
      (entry) => entry.pluginId === pluginId && entry.spec.id === screenId,
    )
    const wsSpec = matched?.spec.workspaceTabs
    const fallbackCoord = `${pluginId}/${screenId}`
    const dynamicTitle = dynamicMeta?.title?.trim() || ''
    const trimmedPersisted = persistedLabel?.trim() || ''
    const rawTitleParam =
      isDocTab && wsSpec?.titleParam !== undefined ? parsed?.params?.[wsSpec.titleParam] : undefined
    const titleParamBasename =
      rawTitleParam !== undefined ? extractScreenTitleParamBasename(rawTitleParam) : ''
    const screenLabel =
      matched !== undefined ? resolveLocalizedText(matched.spec.label, catalog.locale).trim() : ''
    const label =
      dynamicTitle !== ''
        ? dynamicTitle
        : isDocTab
          ? trimmedPersisted || titleParamBasename || screenLabel || fallbackCoord
          : screenLabel || trimmedPersisted || fallbackCoord
    const fallbackItemIcon = isDocTab ? wsSpec?.itemIcon?.trim() : undefined
    const icon = (
      dynamicMeta?.icon ??
      (fallbackItemIcon && fallbackItemIcon !== '' ? fallbackItemIcon : undefined) ??
      (matched?.spec.icon?.trim() || 'layout-grid')
    ) as HelmxIconName
    const tooltip = dynamicMeta?.tooltip?.trim() || label
    const docStatus = isDocTab
      ? resolveScreenItemDocStatus(
          pluginId,
          wsSpec,
          parsed?.params,
          catalog.pluginDocs,
          catalog.locale,
          isActive,
        )
      : wsSpec?.itemStatus !== undefined
        ? resolveScreenAggregateDocStatus(
            pluginId,
            wsSpec,
            catalog.pluginDocs,
            catalog.locale,
            {
              excludedItemIds: collectDirectoryExcludedItemIds(
                pluginId,
                screenId,
                wsSpec,
                activeKey,
                catalog.viewedScreenTargets,
              ),
              suppressDone: isActive,
            },
          )
        : (() => {
            const badgeRef = findSidebarBadgeForScreen(
              pluginId,
              screenId,
              catalog.groupedUi.sidebarItems,
            )
            if (badgeRef === undefined) return { hasDoc: false }
            return resolveScreenBadgeDocStatus(
              badgeRef.pluginId,
              badgeRef.badge,
              catalog.pluginDocs,
              catalog.locale,
              { suppressDone: isActive },
            )
          })()
    const statusTone = docStatus.hasDoc
      ? docStatus.statusTone
      : dynamicMeta?.statusTone !== undefined && dynamicMeta.statusTone !== null
        ? dynamicMeta.statusTone
        : undefined
    const rawStatusLabel = docStatus.hasDoc
      ? (docStatus.statusLabel ?? '')
      : (dynamicMeta?.statusLabel?.trim() || '')
    const statusLabel =
      statusTone !== undefined && rawStatusLabel !== '' ? rawStatusLabel : undefined
    return {
      key,
      label,
      icon,
      title: tooltip,
      ...(dynamicMeta?.dirty === true ? { dirty: true } : {}),
      ...(statusTone !== undefined ? { statusTone } : {}),
      ...(statusLabel !== undefined ? { statusLabel } : {}),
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
  return isWorkspaceTabKeyPruned(targetToWorkspaceTabKey(target, catalog.groupedUi.screens), catalog)
}

/** Whether a right-stage frame belongs to a disabled or missing plugin. */
export function isPluginRightStageFramePruned(
  frame: RightStageFrame,
  catalog: WorkspaceTabsCatalog,
): boolean {
  if (frame.kind === 'workbench') {
    const pluginTab = parsePluginWorkbenchTab(frame.tab)
    if (pluginTab === null) return false
    const panels = catalog.groupedUi.workbenchPanels ?? []
    const plugin = catalog.plugins.find((p) => p.id === pluginTab.pluginId)
    if (plugin !== undefined) {
      if (!isPluginSummaryActive(plugin)) return true
      const pluginPanels = panels.filter((p) => p.pluginId === pluginTab.pluginId)
      if (pluginPanels.length > 0 && !pluginPanels.some((p) => p.spec.id === pluginTab.panelId)) {
        return true
      }
      return false
    }
    if (panels.some((p) => p.pluginId === pluginTab.pluginId && p.spec.id === pluginTab.panelId)) {
      return false
    }
    return catalog.pluginsLoaded
  }
  if (frame.kind === 'screen') {
    return isWorkspaceTabKeyPruned(`screen:${frame.pluginId}/${frame.screenId}`, catalog)
  }
  if (frame.kind === 'agent') {
    return isWorkspaceTabKeyPruned(`agent:${frame.profileId}`, catalog)
  }
  return false
}

/** Whether a right-stage frame belongs to a deleted conversation or a disabled/missing plugin. */
export function isRightStageFramePruned(frame: RightStageFrame, catalog: WorkspaceTabsCatalog): boolean {
  if (frame.kind === 'conversation' || frame.kind === 'file') {
    if (!catalog.conversationsLoaded) return false
    return !catalog.conversations.some((c) => c.id === frame.conversationId)
  }
  if (frame.kind === 'artifact') {
    if (frame.conversationId === undefined || !catalog.conversationsLoaded) return false
    return !catalog.conversations.some((c) => c.id === frame.conversationId)
  }
  if (frame.kind === 'workbench') {
    if (
      frame.conversationId !== undefined &&
      catalog.conversationsLoaded &&
      !catalog.conversations.some((c) => c.id === frame.conversationId)
    ) {
      return true
    }
    return isPluginRightStageFramePruned(frame, catalog)
  }
  return isPluginRightStageFramePruned(frame, catalog)
}

export function createEmptyWorkspaceTabsState(): WorkspaceTabsControllerState {
  return {
    strip: { tabs: [], activeKey: '', mru: [] },
    targetByKey: {},
    persistedLabels: {},
    conversationBaselines: {},
    suppressedAutoPinKeys: [],
    recentlyClosed: [],
  }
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

function sameClosedTabs(
  a: ReadonlyArray<ClosedWorkspaceTabEntry>,
  b: ReadonlyArray<ClosedWorkspaceTabEntry>,
): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!
    const right = b[i]!
    if (
      left.key !== right.key ||
      left.label !== right.label ||
      !isSameResolvedTarget(left.target, right.target) ||
      !isSameRememberedTabRightStage(left.right, right.right)
    ) {
      return false
    }
  }
  return true
}

function pruneClosedTabEntries(
  entries: ReadonlyArray<ClosedWorkspaceTabEntry>,
  catalog: WorkspaceTabsCatalog,
  openKeys?: ReadonlySet<string>,
): ClosedWorkspaceTabEntry[] {
  const next: ClosedWorkspaceTabEntry[] = []
  for (const entry of entries) {
    if (openKeys?.has(entry.key)) continue
    if (isWorkspaceTabKeyPruned(entry.key, catalog)) continue
    if (entry.right !== undefined) {
      const prunedStage = pruneRightStageFrames(entry.right.stage, (frame) =>
        isRightStageFramePruned(frame, catalog),
      )
      if (prunedStage.tabs.length === 0) {
        next.push({ key: entry.key, target: entry.target, label: entry.label })
      } else if (prunedStage !== entry.right.stage) {
        next.push({
          ...entry,
          right: {
            stage: prunedStage,
            collapsed: entry.right.collapsed,
            maximized: entry.right.collapsed ? false : entry.right.maximized,
          },
        })
      } else {
        next.push(entry)
      }
    } else {
      next.push(entry)
    }
  }
  return next
}

function catalogHasFallbackProfile(catalog: WorkspaceTabsCatalog): boolean {
  if (!Array.isArray(catalog.profiles)) return false
  const enabledPluginIds = collectEnabledPluginIds(Array.isArray(catalog.plugins) ? catalog.plugins : [])
  return catalog.profiles.some((profile) => isHumanSelectableProfile(profile, enabledPluginIds))
}

function collectClosedTabs(
  state: WorkspaceTabsControllerState,
  nextStrip: TabStripState,
  rightByKey?: ReadonlyMap<string, RememberedTabRightStage>,
): ClosedWorkspaceTabEntry[] {
  const remaining = new Set(nextStrip.tabs.map((t) => t.key))
  const removed: ClosedWorkspaceTabEntry[] = []
  for (const tab of state.strip.tabs) {
    if (remaining.has(tab.key)) continue
    if (!isPersistableWorkspaceTabKey(tab.key)) continue
    const target = resolveWorkspaceTabTarget(state, tab.key) ?? parseWorkspaceTabKeyToTarget(tab.key)
    if (target === null) continue
    const right = rightByKey?.get(tab.key)
    removed.push({
      key: tab.key,
      target,
      label: tab.label,
      ...(right !== undefined && right.stage.tabs.length > 0 ? { right } : {}),
    })
  }
  if (removed.length === 0) return [...state.recentlyClosed]
  const orderedRemoved = removed.slice().reverse()
  const activeIdx = orderedRemoved.findIndex((entry) => entry.key === state.strip.activeKey)
  if (activeIdx > 0) {
    const [activeEntry] = orderedRemoved.splice(activeIdx, 1)
    orderedRemoved.unshift(activeEntry!)
  }
  const merged: ClosedWorkspaceTabEntry[] = []
  const seen = new Set<string>()
  for (const entry of [...orderedRemoved, ...state.recentlyClosed]) {
    if (seen.has(entry.key) || remaining.has(entry.key)) continue
    seen.add(entry.key)
    merged.push(entry)
    if (merged.length >= MAX_RECENTLY_CLOSED_WORKSPACE_TABS) break
  }
  return merged
}

function normalizeSoleTabFixed(strip: TabStripState, hasFallbackProfile: boolean): TabStripState {
  if (strip.tabs.length === 0) return strip
  const isSingle = strip.tabs.length === 1
  const soleTab = strip.tabs[0]!
  const soleIsStandby = isSingle && soleTab.key.startsWith('agent:')
  const soleIsFixedFallback = isSingle && !soleIsStandby && soleTab.fixed === true && !hasFallbackProfile
  const lockSole = soleIsStandby || soleIsFixedFallback
  let changed = false
  const nextTabs = strip.tabs.map((tab) => {
    const nextFixed = isSingle ? lockSole : false
    const nextPreview = lockSole ? false : tab.preview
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
    mru: lockSole ? [] : strip.mru,
  }
}

function finalizeControllerState(
  prev: WorkspaceTabsControllerState,
  nextStrip: TabStripState,
  rawTargets: Readonly<Record<string, ResolvedTarget>>,
  rawPersistedLabels: Readonly<Record<string, string>>,
  rawBaselines: Readonly<Record<number, ConversationActivityBaseline>>,
  rawSuppressed: ReadonlyArray<string>,
  rawRecentlyClosed: ReadonlyArray<ClosedWorkspaceTabEntry>,
  hasFallbackProfile: boolean,
): WorkspaceTabsControllerState {
  const normalizedStrip = normalizeSoleTabFixed(nextStrip, hasFallbackProfile)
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

  const nextRecentlyClosed = rawRecentlyClosed
    .filter((entry) => !openKeys.has(entry.key) && isPersistableWorkspaceTabKey(entry.key))
    .slice(0, MAX_RECENTLY_CLOSED_WORKSPACE_TABS)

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
  const resolvedClosed = sameClosedTabs(prev.recentlyClosed, nextRecentlyClosed)
    ? prev.recentlyClosed
    : nextRecentlyClosed

  if (
    prev.strip === normalizedStrip &&
    resolvedTargets === prev.targetByKey &&
    resolvedLabels === prev.persistedLabels &&
    resolvedBaselines === prev.conversationBaselines &&
    resolvedSuppressed === prev.suppressedAutoPinKeys &&
    resolvedClosed === prev.recentlyClosed
  ) {
    return prev
  }

  return {
    strip: normalizedStrip,
    targetByKey: resolvedTargets,
    persistedLabels: resolvedLabels,
    conversationBaselines: resolvedBaselines,
    suppressedAutoPinKeys: resolvedSuppressed,
    recentlyClosed: resolvedClosed,
  }
}

// ---------------------------------------------------------------------------
// Controller Transitions
// ---------------------------------------------------------------------------

function resolveTargetOpenMode(
  state: WorkspaceTabsControllerState,
  key: string,
  target: ResolvedTarget,
  catalog: WorkspaceTabsCatalog,
  options?: {
    mode?: 'preview' | 'pinned'
    dirtyStandbyTabKeys?: ReadonlySet<string>
  },
): {
  mode: 'preview' | 'pinned'
  nextBaselines: Record<number, ConversationActivityBaseline>
  nextSuppressed: ReadonlyArray<string>
} {
  let mode: 'preview' | 'pinned' =
    options?.mode !== undefined
      ? options.mode
      : isAutoReplaceableNavTarget(target, catalog.groupedUi.screens) &&
          !(options?.dirtyStandbyTabKeys?.has(key) ?? false)
        ? 'preview'
        : 'pinned'
  const nextBaselines: Record<number, ConversationActivityBaseline> = {
    ...state.conversationBaselines,
  }
  let nextSuppressed =
    mode === 'pinned' ? state.suppressedAutoPinKeys.filter((k) => k !== key) : state.suppressedAutoPinKeys

  if (target.kind === 'conversation') {
    const conv = catalog.conversations.find((c) => c.id === target.conversationId)
    if (conv !== undefined) {
      const existingBaseline = nextBaselines[conv.id]
      const suppressed = nextSuppressed.includes(key)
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
  } else if (target.kind === 'agent' && options?.dirtyStandbyTabKeys?.has(key) === true) {
    mode = 'pinned'
  }

  return { mode, nextBaselines, nextSuppressed }
}

/**
 * Atomically replace an existing workspace tab (`fromKey`) with `target`:
 * - `fromKey === toKey`: updates `targetByKey` and activates/promotes in place without deleting the slot;
 * - `fromKey` open and `toKey` absent: replaces `fromKey` in-place, preserving pinned state when `mode === 'pinned'`,
 *   target is dirty/auto-pinned, or `fromKey` was pinned in a multi-tab strip;
 * - both `fromKey` and `toKey` open: closes `fromKey` and activates `toKey` (merging pinned state from `fromKey`);
 * - `fromKey` absent: falls back to `openTab`.
 * Never records `fromKey` in `recentlyClosed`.
 */
export function replaceWorkspaceTab(
  state: WorkspaceTabsControllerState,
  fromKey: string,
  target: ResolvedTarget,
  catalog: WorkspaceTabsCatalog,
  options?: {
    mode?: 'preview' | 'pinned'
    dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>
    dirtyStandbyTabKeys?: ReadonlySet<string>
  },
): WorkspaceTabsControllerState {
  if (isWorkspaceTargetPruned(target, catalog)) {
    return state
  }

  const key = targetToWorkspaceTabKey(target, catalog.groupedUi.screens)
  const item = buildWorkspaceTabItem(
    key,
    catalog,
    true,
    state.persistedLabels[key],
    options?.dynamicMetaByKey?.get(key),
  )

  const { mode, nextBaselines, nextSuppressed: baseSuppressed } = resolveTargetOpenMode(
    state,
    key,
    target,
    catalog,
    options,
  )

  const nextTargets: Record<string, ResolvedTarget> = {
    ...state.targetByKey,
    [key]: target,
  }
  let nextSuppressed = baseSuppressed

  const fromIdx = state.strip.tabs.findIndex((t) => t.key === fromKey)
  const existingToIdx = state.strip.tabs.findIndex((t) => t.key === key)

  let nextStrip: TabStripState
  if (fromKey === key) {
    nextStrip = openTab(state.strip, item, { mode })
  } else if (fromIdx !== -1 && existingToIdx === -1) {
    const fromTab = state.strip.tabs[fromIdx]!
    const fromWasPinned =
      state.strip.tabs.length > 1 && fromTab.fixed !== true && fromTab.preview !== true
    const shouldPin = mode === 'pinned' || item.dirty === true || fromWasPinned
    const replacementItem: TabStripItem = {
      ...item,
      preview: !shouldPin,
    }
    nextStrip = replaceTabAtIndexInPlace(state.strip, fromIdx, replacementItem)
    delete nextTargets[fromKey]
    nextSuppressed = nextSuppressed.filter((k) => k !== fromKey)
  } else if (fromIdx !== -1 && existingToIdx !== -1) {
    const fromTab = state.strip.tabs[fromIdx]!
    const fromWasPinned =
      state.strip.tabs.length > 1 && fromTab.fixed !== true && fromTab.preview !== true
    const effectiveMode: 'preview' | 'pinned' =
      mode === 'pinned' || fromWasPinned ? 'pinned' : 'preview'
    const withoutFrom = closeTab(state.strip, fromKey)
    nextStrip = openTab(withoutFrom, item, { mode: effectiveMode })
    delete nextTargets[fromKey]
    nextSuppressed = nextSuppressed.filter((k) => k !== fromKey)
  } else {
    nextStrip = openTab(state.strip, item, { mode })
  }

  if (mode === 'pinned') {
    nextSuppressed = nextSuppressed.filter((k) => k !== key)
  }

  const refreshedStrip = refreshAllTabMetadata(
    nextStrip,
    catalog,
    state.persistedLabels,
    options?.dynamicMetaByKey,
  )
  return finalizeControllerState(
    state,
    refreshedStrip,
    nextTargets,
    state.persistedLabels,
    nextBaselines,
    nextSuppressed,
    state.recentlyClosed.filter((entry) => entry.key !== key),
    catalogHasFallbackProfile(catalog),
  )
}

function refreshAllTabMetadata(
  strip: TabStripState,
  catalog: WorkspaceTabsCatalog,
  persistedLabels: Readonly<Record<string, string>>,
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>,
): TabStripState {
  let nextStrip = strip
  for (const tab of nextStrip.tabs) {
    const dynamicMeta = dynamicMetaByKey?.get(tab.key)
    const fresh = buildWorkspaceTabItem(
      tab.key,
      catalog,
      tab.key === nextStrip.activeKey,
      persistedLabels[tab.key],
      dynamicMeta,
      nextStrip.activeKey,
    )
    nextStrip = updateTabMeta(nextStrip, tab.key, {
      label: fresh.label,
      icon: fresh.icon,
      title: fresh.title,
      statusTone: fresh.statusTone,
      statusLabel: fresh.statusLabel,
      ...(tab.key.startsWith('screen:') ? { dirty: fresh.dirty === true ? true : undefined } : {}),
    })
  }
  return nextStrip
}

/**
 * Re-key any pre-catalog `screen:` tabs whose remembered `targetByKey` now resolves to a
 * different canonical `targetToWorkspaceTabKey(target, screens)` once `groupedUi.screens`
 * loads (e.g. cold deep-link `#/views/builtin:notes/library?sp.path=a.md`).
 */
export function rekeyPreCatalogScreenTabs(
  state: WorkspaceTabsControllerState,
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
): { state: WorkspaceTabsControllerState; rekeyed: Map<string, string> } {
  const rekeyed = new Map<string, string>()
  if (screens.length === 0 || state.strip.tabs.length === 0) {
    return { state, rekeyed }
  }
  for (const tab of state.strip.tabs) {
    if (!tab.key.startsWith('screen:')) continue
    const target = state.targetByKey[tab.key]
    if (target === undefined || target.kind !== 'screen') continue
    const canonical = targetToWorkspaceTabKey(target, screens)
    if (canonical !== tab.key) {
      rekeyed.set(tab.key, canonical)
    }
  }
  if (rekeyed.size === 0) {
    return { state, rekeyed }
  }

  const nextTabs: TabStripItem[] = []
  const indexByKey = new Map<string, number>()
  for (const tab of state.strip.tabs) {
    const mappedKey = rekeyed.get(tab.key) ?? tab.key
    const existingIdx = indexByKey.get(mappedKey)
    if (existingIdx !== undefined) {
      const existing = nextTabs[existingIdx]!
      if (existing.preview === true && tab.preview !== true) {
        nextTabs[existingIdx] = { ...existing, preview: false }
      }
      continue
    }
    indexByKey.set(mappedKey, nextTabs.length)
    nextTabs.push(mappedKey === tab.key ? tab : { ...tab, key: mappedKey })
  }

  const nextActiveKey = rekeyed.get(state.strip.activeKey) ?? state.strip.activeKey
  const nextMru: string[] = []
  const seenMru = new Set<string>()
  for (const rawKey of state.strip.mru) {
    const mapped = rekeyed.get(rawKey) ?? rawKey
    if (indexByKey.has(mapped) && !seenMru.has(mapped)) {
      seenMru.add(mapped)
      nextMru.push(mapped)
    }
  }

  const nextTargets: Record<string, ResolvedTarget> = {}
  for (const [rawKey, target] of Object.entries(state.targetByKey)) {
    const mapped = rekeyed.get(rawKey) ?? rawKey
    if (!Object.hasOwn(nextTargets, mapped) || mapped === rawKey) {
      nextTargets[mapped] = target
    }
  }

  const nextPersistedLabels: Record<string, string> = {}
  for (const [rawKey, label] of Object.entries(state.persistedLabels)) {
    const mapped = rekeyed.get(rawKey) ?? rawKey
    if (!Object.hasOwn(nextPersistedLabels, mapped) || mapped === rawKey) {
      nextPersistedLabels[mapped] = label
    }
  }

  const nextSuppressed = Array.from(
    new Set(state.suppressedAutoPinKeys.map((rawKey) => rekeyed.get(rawKey) ?? rawKey)),
  )

  return {
    state: {
      ...state,
      strip: {
        tabs: nextTabs,
        activeKey: nextActiveKey,
        mru: nextMru,
      },
      targetByKey: nextTargets,
      persistedLabels: nextPersistedLabels,
      suppressedAutoPinKeys: nextSuppressed,
    },
    rekeyed,
  }
}

function replaceTabAtIndexInPlace(
  strip: TabStripState,
  replaceIdx: number,
  replacement: TabStripItem,
): TabStripState {
  const replacedKey = strip.tabs[replaceIdx]!.key
  const nextTabs = strip.tabs.slice()
  nextTabs[replaceIdx] = replacement
  const nextMru =
    replacement.fixed === true
      ? strip.mru.filter((k) => k !== replacedKey && k !== replacement.key)
      : [replacement.key, ...strip.mru.filter((k) => k !== replacedKey && k !== replacement.key)]
  return {
    tabs: nextTabs,
    activeKey: replacement.key,
    mru: nextMru,
  }
}

function insertTabAfterActiveWithoutReplacingPreview(
  strip: TabStripState,
  item: TabStripItem,
): TabStripState {
  let lastFixed = -1
  for (let i = 0; i < strip.tabs.length; i++) {
    if (strip.tabs[i]!.fixed === true) lastFixed = i
  }
  const minIndex = lastFixed + 1
  const activeIdx = strip.tabs.findIndex((t) => t.key === strip.activeKey)
  const insertIdx = activeIdx === -1 ? strip.tabs.length : Math.max(activeIdx + 1, minIndex)
  const nextTabs = [...strip.tabs.slice(0, insertIdx), item, ...strip.tabs.slice(insertIdx)]
  const nextMru =
    item.fixed === true
      ? strip.mru.filter((k) => k !== item.key)
      : [item.key, ...strip.mru.filter((k) => k !== item.key)]
  return {
    tabs: nextTabs,
    activeKey: item.key,
    mru: nextMru,
  }
}

/**
 * Demote clean unpinned pre-catalog multi-doc base directory tabs to `preview: true`
 * once `groupedUi.screens` arrives, so cold-booting `#/views/<plugin>/<screen>` still
 * lets drilling into a child document replace the directory tab in-place.
 */
export function demotePreCatalogMultiDocBaseTabs(
  state: WorkspaceTabsControllerState,
  candidateKeys: ReadonlySet<string>,
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
): WorkspaceTabsControllerState {
  if (candidateKeys.size === 0 || screens.length === 0 || state.strip.tabs.length === 0) {
    return state
  }
  let changed = false
  const nextTabs = state.strip.tabs.map((tab) => {
    if (
      tab.fixed === true ||
      tab.dirty === true ||
      tab.preview === true ||
      !candidateKeys.has(tab.key) ||
      !isMultiDocBaseTabKey(tab.key, screens)
    ) {
      return tab
    }
    changed = true
    return { ...tab, preview: true }
  })
  if (!changed) return state
  return {
    ...state,
    strip: {
      ...state.strip,
      tabs: nextTabs,
    },
  }
}

function previewFamilyOfTabKey(
  key: string,
  screens?: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
): string {
  if (key.startsWith('agent:')) return 'agent'
  if (isSettingsTabKey(key)) return 'settings'
  if (isMultiDocBaseTabKey(key, screens)) return `base:${key}`
  return 'work'
}

/**
 * Sync the URL-hash `primaryTarget` into the workspace tab strip:
 * - opens working targets (conversations, multi-doc documents, overview, single-page views)
 *   as `'pinned'` by default, and auto-replaceable navigation targets (clean standby pages,
 *   settings centers, multi-doc base directories) as family-scoped `'preview'`;
 * - respects explicit `options.mode` (`'preview'` or `'pinned'`), scoping `'preview'`
 *   replacement to the same family (`agent`, `settings`, per-screen base directory, or
 *   working target) so preview traversal never overwrites unrelated families or other plugins;
 * - replaces an unpinned multi-doc base directory tab (`screen:P/S`) in-place when navigating
 *   into a child document (`screen:P/S?...`) of the same screen, regardless of preview/pinned mode;
 * - replaces a clean sole or clean unpinned preview standby tab (`agent:*`) in-place when opening
 *   a new target, preventing orphan "New Topic" tabs while protecting standby tabs with unsent drafts;
 * - auto-pins conversations that are actively `working` or `blocked` (`pendingAskCount > 0`) and
 *   standby tabs carrying unsent drafts;
 * - atomically replaces `options.replaceTabKey` via `replaceWorkspaceTab` on explicit slot replacement;
 * - updates remembered `sp.*` params / draft env / center drawer coordinates in `targetByKey`.
 */
export function syncWorkspacePrimaryTarget(
  state: WorkspaceTabsControllerState,
  target: ResolvedTarget,
  catalog: WorkspaceTabsCatalog,
  options?: {
    replaceTabKey?: string
    mode?: 'preview' | 'pinned'
    dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>
    dirtyStandbyTabKeys?: ReadonlySet<string>
  },
): WorkspaceTabsControllerState {
  if (isWorkspaceTargetPruned(target, catalog)) {
    return state
  }

  if (options?.replaceTabKey !== undefined) {
    return replaceWorkspaceTab(state, options.replaceTabKey, target, catalog, {
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
      ...(options.dynamicMetaByKey !== undefined ? { dynamicMetaByKey: options.dynamicMetaByKey } : {}),
      ...(options.dirtyStandbyTabKeys !== undefined
        ? { dirtyStandbyTabKeys: options.dirtyStandbyTabKeys }
        : {}),
    })
  }

  const key = targetToWorkspaceTabKey(target, catalog.groupedUi.screens)
  const item = buildWorkspaceTabItem(
    key,
    catalog,
    true,
    state.persistedLabels[key],
    options?.dynamicMetaByKey?.get(key),
  )

  const { mode, nextBaselines, nextSuppressed: baseSuppressed } = resolveTargetOpenMode(
    state,
    key,
    target,
    catalog,
    options,
  )
  let nextSuppressed = baseSuppressed

  let nextStrip: TabStripState
  let replacedKey: string | null = null

  const activeIdx = state.strip.tabs.findIndex((t) => t.key === state.strip.activeKey)
  const activeTab = activeIdx !== -1 ? state.strip.tabs[activeIdx] : undefined
  const existingTargetIdx = state.strip.tabs.findIndex((t) => t.key === key)
  const replacingBaseDirectory =
    activeTab !== undefined &&
    activeTab.fixed !== true &&
    activeTab.preview === true &&
    activeTab.dirty !== true &&
    isChildDocOfBaseTabKey(key, activeTab.key, catalog.groupedUi.screens)
  const replacingCleanStandby =
    existingTargetIdx === -1 &&
    activeTab !== undefined &&
    activeTab.key.startsWith('agent:') &&
    activeTab.key !== key &&
    activeTab.dirty !== true &&
    !(options?.dirtyStandbyTabKeys?.has(activeTab.key) ?? false) &&
    (state.strip.tabs.length === 1 || (activeTab.fixed !== true && activeTab.preview === true))

  if (replacingBaseDirectory || replacingCleanStandby) {
    replacedKey = activeTab!.key
    if (existingTargetIdx === -1) {
      const nextItem: TabStripItem = {
        ...item,
        preview: mode === 'preview' && item.dirty !== true,
      }
      nextStrip = replaceTabAtIndexInPlace(state.strip, activeIdx, nextItem)
    } else {
      const withoutPlaceholder = closeTab(state.strip, activeTab!.key)
      nextStrip = openTab(withoutPlaceholder, item, { mode })
    }
  } else if (mode === 'preview') {
    if (existingTargetIdx !== -1) {
      nextStrip = openTab(state.strip, item, { mode: 'preview' })
    } else {
      const newPreviewItem: TabStripItem = { ...item, preview: item.dirty !== true }
      const targetFamily = previewFamilyOfTabKey(key, catalog.groupedUi.screens)
      const familyReplaceIdx = state.strip.tabs.findIndex(
        (t) =>
          t.fixed !== true &&
          t.preview === true &&
          t.dirty !== true &&
          !(targetFamily === 'agent' && (options?.dirtyStandbyTabKeys?.has(t.key) ?? false)) &&
          previewFamilyOfTabKey(t.key, catalog.groupedUi.screens) === targetFamily,
      )
      if (familyReplaceIdx !== -1) {
        replacedKey = state.strip.tabs[familyReplaceIdx]!.key
        nextStrip = replaceTabAtIndexInPlace(state.strip, familyReplaceIdx, newPreviewItem)
      } else {
        nextStrip = insertTabAfterActiveWithoutReplacingPreview(state.strip, newPreviewItem)
      }
    }
  } else {
    nextStrip = openTab(state.strip, item, { mode })
  }

  nextStrip = refreshAllTabMetadata(nextStrip, catalog, state.persistedLabels, options?.dynamicMetaByKey)

  const nextTargets: Record<string, ResolvedTarget> = {
    ...state.targetByKey,
    [key]: target,
  }
  if (replacedKey !== null && replacedKey !== key) {
    delete nextTargets[replacedKey]
    nextSuppressed = nextSuppressed.filter((k) => k !== replacedKey)
  }

  return finalizeControllerState(
    state,
    nextStrip,
    nextTargets,
    state.persistedLabels,
    nextBaselines,
    nextSuppressed,
    state.recentlyClosed.filter((entry) => entry.key !== key),
    catalogHasFallbackProfile(catalog),
  )
}

/**
 * Reconcile open tabs against live `conversations`, `plugins`, `groupedUi`, `profiles`, and `locale`:
 * - re-keys pre-catalog `screen:` tabs once `groupedUi.screens` arrives;
 * - prunes deleted conversations (once `conversationsLoaded` is true) and disabled plugin screens;
 * - promotes preview conversation tabs to pinned when `working`, `blocked`, or `completionSeq`/`updatedAt` advances;
 * - updates labels, icons, dynamic screen metadata, and live conversation status lights.
 */
export function reconcileWorkspaceTabsCatalog(
  state: WorkspaceTabsControllerState,
  catalog: WorkspaceTabsCatalog,
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>,
): WorkspaceTabsControllerState {
  const hasFallbackProfile = catalogHasFallbackProfile(catalog)
  if (state.strip.tabs.length === 0) {
    if (state.recentlyClosed.length === 0) return state
    const prunedClosed = pruneClosedTabEntries(state.recentlyClosed, catalog)
    return sameClosedTabs(state.recentlyClosed, prunedClosed)
      ? state
      : { ...state, recentlyClosed: prunedClosed }
  }

  const { state: workingState } = rekeyPreCatalogScreenTabs(state, catalog.groupedUi.screens)

  const validKeys = new Set<string>()
  for (const tab of workingState.strip.tabs) {
    if (!isWorkspaceTabKeyPruned(tab.key, catalog)) {
      validKeys.add(tab.key)
    }
  }

  const prunedClosed = pruneClosedTabEntries(workingState.recentlyClosed, catalog, validKeys)

  if (
    workingState.strip.tabs.length === 1 &&
    workingState.strip.tabs[0]!.fixed === true &&
    !validKeys.has(workingState.strip.tabs[0]!.key)
  ) {
    return finalizeControllerState(
      state,
      { tabs: [], activeKey: '', mru: [] },
      {},
      {},
      {},
      [],
      prunedClosed,
      hasFallbackProfile,
    )
  }

  let nextStrip = pruneTabs(workingState.strip, validKeys, { keepDirty: false })
  if (nextStrip.tabs.length === 0) {
    return finalizeControllerState(
      state,
      { tabs: [], activeKey: '', mru: [] },
      {},
      {},
      {},
      [],
      prunedClosed,
      hasFallbackProfile,
    )
  }

  const nextBaselines: Record<number, ConversationActivityBaseline> = {
    ...workingState.conversationBaselines,
  }
  const nextPersistedLabels: Record<string, string> = { ...workingState.persistedLabels }
  let nextSuppressed = workingState.suppressedAutoPinKeys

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
      const isDocTab = parsed?.params !== undefined && Object.keys(parsed.params).length > 0
      // Only clear persistedLabels for base screen tabs (so locale flips re-resolve spec.label);
      // doc tabs retain persistedLabels until live dynamicMeta.title reports the real doc title.
      if (
        parsed !== null &&
        !isDocTab &&
        Object.hasOwn(nextPersistedLabels, tab.key) &&
        catalog.groupedUi.screens.some(
          (s) => s.pluginId === parsed.pluginId && s.spec.id === parsed.screenId,
        )
      ) {
        delete nextPersistedLabels[tab.key]
      }
    }
  }

  nextStrip = refreshAllTabMetadata(nextStrip, catalog, nextPersistedLabels, dynamicMetaByKey)

  return finalizeControllerState(
    state,
    nextStrip,
    workingState.targetByKey,
    nextPersistedLabels,
    nextBaselines,
    nextSuppressed,
    prunedClosed,
    hasFallbackProfile,
  )
}

/**
 * Apply dynamic screen tab metadata (`title`, `icon`, `tooltip`, `dirty`):
 * - caches non-empty `meta.title` into `persistedLabels[key]` so F5 reload restores real doc titles;
 * - promotes preview tabs to pinned automatically when `dirty === true`.
 */
export function applyWorkspaceTabDynamicMeta(
  state: WorkspaceTabsControllerState,
  key: string,
  meta: ScreenTabMetaUpdate | null,
  catalog: WorkspaceTabsCatalog,
): WorkspaceTabsControllerState {
  if (!state.strip.tabs.some((tab) => tab.key === key)) {
    return state
  }
  const nextPersistedLabels: Record<string, string> = { ...state.persistedLabels }
  const dynamicTitle = meta?.title?.trim()
  if (dynamicTitle !== undefined && dynamicTitle !== '') {
    nextPersistedLabels[key] = dynamicTitle
  }
  const fresh = buildWorkspaceTabItem(
    key,
    catalog,
    key === state.strip.activeKey,
    nextPersistedLabels[key],
    meta ?? undefined,
    state.strip.activeKey,
  )
  const nextStrip = updateTabMeta(state.strip, key, {
    label: fresh.label,
    icon: fresh.icon,
    title: fresh.title,
    dirty: meta?.dirty === true ? true : undefined,
    statusTone: fresh.statusTone,
    statusLabel: fresh.statusLabel,
  })
  const nextSuppressed =
    meta?.dirty === true
      ? state.suppressedAutoPinKeys.filter((k) => k !== key)
      : state.suppressedAutoPinKeys
  return finalizeControllerState(
    state,
    nextStrip,
    state.targetByKey,
    nextPersistedLabels,
    state.conversationBaselines,
    nextSuppressed,
    state.recentlyClosed,
    catalogHasFallbackProfile(catalog),
  )
}

/** Pin a preview tab (`preview: false`) on double-click or context-menu Pin action. */
export function pinWorkspaceTab(
  state: WorkspaceTabsControllerState,
  key: string,
): WorkspaceTabsControllerState {
  const nextStrip = pinTab(state.strip, key)
  const nextSuppressed = state.suppressedAutoPinKeys.filter((k) => k !== key)
  const preserveSoleFixed = state.strip.tabs.length === 1 && state.strip.tabs[0]!.fixed === true
  return finalizeControllerState(
    state,
    nextStrip,
    state.targetByKey,
    state.persistedLabels,
    state.conversationBaselines,
    nextSuppressed,
    state.recentlyClosed,
    !preserveSoleFixed,
  )
}

/** Reorder a non-fixed workspace tab to `toIndex` without changing `activeKey`, `mru`, or `preview`. */
export function reorderWorkspaceTab(
  state: WorkspaceTabsControllerState,
  fromKey: string,
  toIndex: number,
): WorkspaceTabsControllerState {
  const nextStrip = reorderTab(state.strip, fromKey, toIndex)
  if (nextStrip === state.strip) return state
  return {
    ...state,
    strip: nextStrip,
  }
}

/** Activate an existing tab and refresh active/unread status dots. */
export function activateWorkspaceTab(
  state: WorkspaceTabsControllerState,
  key: string,
  catalog: WorkspaceTabsCatalog,
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>,
): WorkspaceTabsControllerState {
  let nextStrip = activateTab(state.strip, key)
  if (nextStrip === state.strip) return state
  nextStrip = refreshAllTabMetadata(nextStrip, catalog, state.persistedLabels, dynamicMetaByKey)
  return finalizeControllerState(
    state,
    nextStrip,
    state.targetByKey,
    state.persistedLabels,
    state.conversationBaselines,
    state.suppressedAutoPinKeys,
    state.recentlyClosed,
    catalogHasFallbackProfile(catalog),
  )
}

/**
 * Atomically close an explicit set of non-fixed tab keys (used after async close-guard
 * evaluation so non-vetoed tabs close cleanly while vetoed tabs remain open).
 */
export function closeWorkspaceTabSet(
  state: WorkspaceTabsControllerState,
  keysToClose: ReadonlySet<string>,
  catalog: WorkspaceTabsCatalog,
  rightByKey?: ReadonlyMap<string, RememberedTabRightStage>,
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>,
  fallbackActiveKey?: string,
): WorkspaceTabsControllerState {
  if (keysToClose.size === 0 || state.strip.tabs.length === 0) return state
  const keepKeys = new Set<string>()
  for (const tab of state.strip.tabs) {
    if (tab.fixed === true || !keysToClose.has(tab.key)) {
      keepKeys.add(tab.key)
    }
  }
  if (keepKeys.size === state.strip.tabs.length) return state
  let nextStrip = pruneTabs(state.strip, keepKeys, { keepDirty: false })
  if (nextStrip === state.strip) return state
  if (
    fallbackActiveKey !== undefined &&
    !keepKeys.has(state.strip.activeKey) &&
    nextStrip.tabs.some((tab) => tab.key === fallbackActiveKey) &&
    nextStrip.activeKey !== fallbackActiveKey
  ) {
    nextStrip = activateTab(nextStrip, fallbackActiveKey)
  }
  const nextClosed = collectClosedTabs(state, nextStrip, rightByKey)
  const hasFallbackProfile = catalogHasFallbackProfile(catalog)
  if (nextStrip.tabs.length === 0) {
    return finalizeControllerState(
      state,
      { tabs: [], activeKey: '', mru: [] },
      {},
      {},
      {},
      [],
      nextClosed,
      hasFallbackProfile,
    )
  }
  nextStrip = refreshAllTabMetadata(nextStrip, catalog, state.persistedLabels, dynamicMetaByKey)
  return finalizeControllerState(
    state,
    nextStrip,
    state.targetByKey,
    state.persistedLabels,
    state.conversationBaselines,
    state.suppressedAutoPinKeys,
    nextClosed,
    hasFallbackProfile,
  )
}

/**
 * Reopen a closed persistable workspace tab as pinned (either a specific `key`,
 * or the most recently closed eligible tab when `key` is omitted).
 * Preserves all other still-valid `recentlyClosed` entries when reopening by key.
 */
export function reopenClosedWorkspaceTab(
  state: WorkspaceTabsControllerState,
  catalog: WorkspaceTabsCatalog,
  key?: string,
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>,
): { state: WorkspaceTabsControllerState; reopened: ClosedWorkspaceTabEntry | null } {
  const openKeys = new Set(state.strip.tabs.map((t) => t.key))
  let reopened: ClosedWorkspaceTabEntry | null = null
  let foundIdx = -1
  for (let i = 0; i < state.recentlyClosed.length; i++) {
    const entry = state.recentlyClosed[i]!
    if (key !== undefined && entry.key !== key) continue
    if (openKeys.has(entry.key)) continue
    if (isWorkspaceTabKeyPruned(entry.key, catalog)) continue
    reopened = entry
    foundIdx = i
    break
  }
  if (reopened === null) {
    return { state, reopened: null }
  }
  const sourceRemaining =
    key !== undefined
      ? state.recentlyClosed.filter((_, idx) => idx !== foundIdx)
      : state.recentlyClosed.slice(foundIdx + 1)
  const remainingClosed = sourceRemaining.filter(
    (entry) =>
      !openKeys.has(entry.key) &&
      entry.key !== reopened!.key &&
      !isWorkspaceTabKeyPruned(entry.key, catalog),
  )
  const baseState: WorkspaceTabsControllerState = {
    ...state,
    persistedLabels:
      reopened.label.trim() !== ''
        ? { ...state.persistedLabels, [reopened.key]: reopened.label.trim() }
        : state.persistedLabels,
    recentlyClosed: remainingClosed,
  }
  const nextState = syncWorkspacePrimaryTarget(baseState, reopened.target, catalog, {
    mode: 'pinned',
    dynamicMetaByKey,
  })
  return { state: nextState, reopened }
}

/** Reopen the most recently closed persistable workspace tab as pinned. */
export function reopenLastClosedWorkspaceTab(
  state: WorkspaceTabsControllerState,
  catalog: WorkspaceTabsCatalog,
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>,
): { state: WorkspaceTabsControllerState; reopened: ClosedWorkspaceTabEntry | null } {
  return reopenClosedWorkspaceTab(state, catalog, undefined, dynamicMetaByKey)
}

/**
 * Re-seed a single target as an unpinned preview tab (or fixed fallback when non-escapable)
 * when the user closes the last tab on screen and no distinct standby fallback target exists.
 */
export function seedSinglePreviewWorkspaceTab(
  target: ResolvedTarget,
  catalog: WorkspaceTabsCatalog,
  options?: {
    fixed?: boolean
    recentlyClosed?: ReadonlyArray<ClosedWorkspaceTabEntry>
    dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>
  },
): WorkspaceTabsControllerState {
  const key = targetToWorkspaceTabKey(target, catalog.groupedUi.screens)
  const isFixed = key.startsWith('agent:') || options?.fixed === true
  const item: TabStripItem = {
    ...buildWorkspaceTabItem(key, catalog, true, undefined, options?.dynamicMetaByKey?.get(key)),
    preview: !isFixed,
    fixed: isFixed,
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
  const nextClosed = (options?.recentlyClosed ?? [])
    .filter((entry) => entry.key !== key && isPersistableWorkspaceTabKey(entry.key))
    .slice(0, MAX_RECENTLY_CLOSED_WORKSPACE_TABS)
  return {
    strip: {
      tabs: [item],
      activeKey: key,
      mru: isFixed ? [] : [key],
    },
    targetByKey: { [key]: target },
    persistedLabels: {},
    conversationBaselines,
    suppressedAutoPinKeys: isFixed ? [] : [key],
    recentlyClosed: nextClosed,
  }
}

/**
 * Whether `<WorkspaceTabBar>` should render visibly in `main.helmx-main-stage`:
 * - desktop only (`!options.isMobileViewport`); hidden on mobile (`<= 860px`), during
 *   initial home-landing resolution, when desktop inline right stage is maximized, or when empty.
 */
export function shouldShowWorkspaceTabBar(
  state: WorkspaceTabsControllerState,
  options: { isMobileViewport: boolean; homeLandingPending: boolean; rightMaximized?: boolean },
): boolean {
  if (options.isMobileViewport || options.homeLandingPending || options.rightMaximized === true) {
    return false
  }
  return state.strip.tabs.length > 0
}

/**
 * Derive the highest-priority live status light across background workspace tabs
 * (shared `STATUS_LIGHT_PRIORITY`: `failed > blocked > done > working > background` — an
 * unread fresh result outranks an in-flight run), excluding `activeKey`.
 */
export function resolveBackgroundTabsStatusLight(
  tabs: ReadonlyArray<TabStripItem>,
  activeKey: string,
): ConversationTabStatus | null {
  let bestRank = 0
  let best: ConversationTabStatus | null = null
  for (const tab of tabs) {
    if (tab.key === activeKey || tab.statusTone === undefined) continue
    const rank = STATUS_LIGHT_PRIORITY[tab.statusTone] ?? 0
    if (rank > bestRank) {
      bestRank = rank
      best = {
        statusTone: tab.statusTone,
        ...(tab.statusLabel !== undefined ? { statusLabel: tab.statusLabel } : {}),
      }
    }
  }
  return best
}

/** Build MRU-first key order for `<TabSwitcherDialog>` with `activeKey` pinned at index 0. */
export function buildMobileTabSwitcherMruKeys(strip: TabStripState): string[] {
  const openKeys = new Set(strip.tabs.map((tab) => tab.key))
  const ordered: string[] = []
  const seen = new Set<string>()
  if (strip.activeKey !== '' && openKeys.has(strip.activeKey)) {
    ordered.push(strip.activeKey)
    seen.add(strip.activeKey)
  }
  for (const key of strip.mru) {
    if (openKeys.has(key) && !seen.has(key)) {
      ordered.push(key)
      seen.add(key)
    }
  }
  return ordered
}

/** Resolve a quiet secondary subtitle for `<TabSwitcherDialog>` rows (profile label or doc parent path). */
export function resolveWorkspaceTabSubtitle(
  key: string,
  catalog: WorkspaceTabsCatalog,
): string | undefined {
  if (key.startsWith('c/')) {
    const id = parsePositiveConversationId(key.slice(2))
    if (id === null) return undefined
    const conv = catalog.conversations.find((c) => c.id === id)
    if (conv === undefined) return undefined
    const profileLabel = resolveAgentProfileLabel(conv.profileId, catalog).trim()
    return profileLabel !== '' ? profileLabel : undefined
  }
  if (key.startsWith('screen:')) {
    const parsed = parseScreenTabKey(key)
    if (parsed === null || parsed.params === undefined || Object.keys(parsed.params).length === 0) {
      return undefined
    }
    const matched = catalog.groupedUi.screens.find(
      (entry) => entry.pluginId === parsed.pluginId && entry.spec.id === parsed.screenId,
    )
    const screenLabel =
      matched !== undefined ? resolveLocalizedText(matched.spec.label, catalog.locale).trim() : ''
    const titleParam = matched?.spec.workspaceTabs?.titleParam
    const rawPath = titleParam !== undefined ? parsed.params[titleParam] : undefined
    const parentDir = rawPath !== undefined ? extractScreenTitleParamParentDir(rawPath) : undefined
    if (parentDir !== undefined && screenLabel !== '') {
      return `${screenLabel} · ${parentDir}`
    }
    if (parentDir !== undefined) return parentDir
    if (screenLabel !== '') return screenLabel
  }
  return undefined
}

/** Deduplicated subtitle for grouped `<TabSwitcherDialog>` rows (omits redundant app name prefix). */
export function resolveWorkspaceTabGroupedSubtitle(
  key: string,
  catalog: WorkspaceTabsCatalog,
): string | undefined {
  if (key.startsWith('screen:')) {
    const parsed = parseScreenTabKey(key)
    if (parsed === null || parsed.params === undefined || Object.keys(parsed.params).length === 0) {
      return undefined
    }
    const matched = catalog.groupedUi.screens.find(
      (entry) => entry.pluginId === parsed.pluginId && entry.spec.id === parsed.screenId,
    )
    if (matched?.spec.workspaceTabs !== undefined) {
      const titleParam = matched.spec.workspaceTabs.titleParam
      const rawPath = titleParam !== undefined ? parsed.params[titleParam] : undefined
      return rawPath !== undefined ? extractScreenTitleParamParentDir(rawPath) : undefined
    }
  }
  return resolveWorkspaceTabSubtitle(key, catalog)
}

export interface WorkspaceTabGroupDescriptor {
  id: string
  label: string
  icon: HelmxIconName
  /** Base directory target for multi-doc (`workspaceTabs`) plugin screens. */
  directoryTarget?: ResolvedTarget
}

export interface WorkspaceTabGroupBucket extends WorkspaceTabGroupDescriptor {
  itemKeys: string[]
}

/**
 * Derive the declarative semantic group for any workspace tab key (zero plugin-ID hardcoding):
 * - `conversations`: `c/<id>` & `agent:<profileId>`
 * - `screen:<pluginId>/<screenId>`: any plugin screen declaring `ScreenSpec.workspaceTabs`
 * - `views`: `overview` & single-page plugin screens without `workspaceTabs`
 * - `settings`: the five host system centers (`settings:*`)
 */
export function resolveWorkspaceTabGroup(
  key: string,
  catalog: Pick<WorkspaceTabsCatalog, 'groupedUi' | 'locale' | 't'>,
): WorkspaceTabGroupDescriptor {
  if (key.startsWith('c/') || key.startsWith('agent:')) {
    return {
      id: 'conversations',
      label: catalog.t('shell.tabs.groupConversations'),
      icon: 'message-square',
    }
  }
  if (key.startsWith('settings:')) {
    return {
      id: 'settings',
      label: catalog.t('shell.tabs.groupSettings'),
      icon: 'settings',
    }
  }
  if (key.startsWith('screen:')) {
    const parsed = parseScreenTabKey(key)
    if (parsed !== null) {
      const matched = catalog.groupedUi.screens.find(
        (entry) => entry.pluginId === parsed.pluginId && entry.spec.id === parsed.screenId,
      )
      if (matched?.spec.workspaceTabs !== undefined) {
        const screenLabel = resolveLocalizedText(matched.spec.label, catalog.locale).trim()
        return {
          id: screenBaseKey(parsed.pluginId, parsed.screenId),
          label: screenLabel || `${parsed.pluginId}/${parsed.screenId}`,
          icon: (matched.spec.icon?.trim() || 'layout-grid') as HelmxIconName,
          directoryTarget: {
            kind: 'screen',
            pluginId: parsed.pluginId,
            screenId: parsed.screenId,
          },
        }
      }
    }
  }
  return {
    id: 'views',
    label: catalog.t('shell.tabs.groupViews'),
    icon: 'layout-grid',
  }
}

/**
 * Partition open workspace tabs into MRU-ordered semantic groups (most recently active group first,
 * and MRU-ordered keys within each group) for `<TabSwitcherDialog>` and `<TabStrip>` overflow lists.
 */
export function buildWorkspaceTabGroups(
  tabs: ReadonlyArray<TabStripItem>,
  mruKeys: ReadonlyArray<string>,
  catalog: Pick<WorkspaceTabsCatalog, 'groupedUi' | 'locale' | 't'>,
): WorkspaceTabGroupBucket[] {
  if (tabs.length === 0) return []
  const rankByKey = new Map<string, number>()
  for (let i = 0; i < mruKeys.length; i++) {
    const k = mruKeys[i]!
    if (!rankByKey.has(k)) rankByKey.set(k, i)
  }
  const baseOffset = rankByKey.size
  for (let i = 0; i < tabs.length; i++) {
    const k = tabs[i]!.key
    if (!rankByKey.has(k)) rankByKey.set(k, baseOffset + i)
  }

  const buckets = new Map<
    string,
    { bucket: WorkspaceTabGroupBucket; minRank: number; firstSeen: number }
  >()
  tabs.forEach((tab, index) => {
    const descriptor = resolveWorkspaceTabGroup(tab.key, catalog)
    const rank = rankByKey.get(tab.key) ?? baseOffset + index
    const existing = buckets.get(descriptor.id)
    if (existing !== undefined) {
      existing.bucket.itemKeys.push(tab.key)
      if (rank < existing.minRank) existing.minRank = rank
    } else {
      buckets.set(descriptor.id, {
        bucket: {
          ...descriptor,
          itemKeys: [tab.key],
        },
        minRank: rank,
        firstSeen: index,
      })
    }
  })

  const entries = Array.from(buckets.values())
  for (const entry of entries) {
    entry.bucket.itemKeys.sort(
      (a, b) => (rankByKey.get(a) ?? Number.MAX_SAFE_INTEGER) - (rankByKey.get(b) ?? Number.MAX_SAFE_INTEGER),
    )
  }
  entries.sort((a, b) => {
    if (a.minRank !== b.minRank) return a.minRank - b.minRank
    return a.firstSeen - b.firstSeen
  })
  return entries.map((entry) => entry.bucket)
}
