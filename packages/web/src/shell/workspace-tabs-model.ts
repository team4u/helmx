/**
 * Pure, zero-React / zero-DOM workspace tabs state machine for `@helmx/web`.
 *
 * Bridges URL-hash `primaryTarget` navigation, live conversation/plugin catalogs,
 * and `@helmx/ui`'s `<TabStrip>` primitive while delegating dual-tier persistence
 * (`sessionStorage` + `localStorage`) to `workspace-scene-model.ts`.
 */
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
  type SidebarViewsPreference,
} from '@helmx/protocol/browser'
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
  resolveTargetString,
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
import { isEffectiveQuickEntry, screenKeyOf } from './rail-views-preference.js'
import {
  resolveScreenAggregateDocStatus,
  resolveScreenBadgeDocStatus,
  resolveScreenItemDocStatus,
} from './screen-status-model.js'

export const MAX_PERSISTED_WORKSPACE_TABS = 64
export const MAX_RECENTLY_CLOSED_WORKSPACE_TABS = 10

type CenterTargetKind = (typeof CENTER_TARGETS)[number]

const VALID_SETTINGS_CENTERS: ReadonlySet<string> = new Set<string>(CENTER_TARGETS)

const CENTER_TAB_META: Record<
  CenterTargetKind,
  {
    icon: HelmxIconName
    labelKey:
      | 'shell.center.profiles'
      | 'shell.center.models'
      | 'shell.center.skills'
      | 'shell.center.nodes'
      | 'shell.center.plugins'
  }
> = {
  profiles: { icon: 'bot', labelKey: 'shell.center.profiles' },
  models: { icon: 'key', labelKey: 'shell.center.models' },
  skills: { icon: 'sparkles', labelKey: 'shell.center.skills' },
  nodes: { icon: 'network', labelKey: 'shell.center.nodes' },
  plugins: { icon: 'puzzle', labelKey: 'shell.center.plugins' },
}

const DEFAULT_ASSISTANT_PROFILE_ID = 'assistant'
const DEFAULT_ASSISTANT_LABEL: LocalizedText = { en: 'Personal Assistant', 'zh-CN': '个人助理' }
const EMPTY_STRIP: TabStripState = { tabs: [], activeKey: '', mru: [] }

export interface ConversationActivityBaseline {
  completionSeq: number
  updatedAt: number
}

export interface WorkspaceTabsCatalog {
  conversations: ReadonlyArray<ConversationSummary>
  conversationsLoaded: boolean
  background?: ConversationBackgroundIndex
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>
  pluginsLoaded: boolean
  groupedUi: Pick<GroupedUiSpecs, 'screens' | 'sidebarItems'> &
    Partial<Pick<GroupedUiSpecs, 'workbenchPanels'>>
  sidebarViews?: SidebarViewsPreference
  pluginDocs?: Readonly<Record<string, unknown>>
  viewedScreenTargets?: ReadonlyArray<Extract<ResolvedTarget, { kind: 'screen' }>>
  profiles: ReadonlyArray<Profile>
  /** True once profiles loaded cleanly (without an `assets:profiles` load error). */
  profilesReady?: boolean
  locale: HelmxLocale
  t: WebMessageTranslator
}

/** Authoritative live item ID snapshot extracted from a `pruneMissing: true` `itemStatus` doc. */
export interface AuthoritativeScreenItems {
  readonly docKey: string
  readonly matchKey: string
  readonly ids: ReadonlySet<string>
}

/**
 * Instance-level soft-pruning context (separate from hard structural pruning such as
 * disabled plugins or deleted conversations):
 * - Never auto-prunes dirty tabs (`tab.dirty` or `dirtyKeys` standby drafts);
 * - Uses first-frame hydration reconciliation (`hydratedScreenCoords` / `hydratedProfiles`)
 *   plus live removal transitions (`removedScreenItemIds` / `deletedProfileIds`) so newly
 *   created instances whose HTTP response outraces SSE doc updates are never falsely pruned.
 */
export interface WorkspaceTabSoftPruneContext {
  readonly hydratedScreenCoords?: ReadonlySet<string>
  readonly removedScreenItemIds?: ReadonlyMap<string, ReadonlySet<string>>
  readonly authoritativeScreenItems?: ReadonlyMap<string, AuthoritativeScreenItems>
  readonly hydratedProfiles?: boolean
  readonly deletedProfileIds?: ReadonlySet<string>
  readonly dirtyKeys?: ReadonlySet<string>
  readonly protectedHydrationKeys?: ReadonlySet<string>
}

export interface ClosedWorkspaceTabEntry {
  key: string
  target: ResolvedTarget
  label: string
  right?: RememberedTabRightStage
}

export interface WorkspaceTabsControllerState {
  strip: TabStripState
  targetByKey: Readonly<Record<string, ResolvedTarget>>
  persistedLabels: Readonly<Record<string, string>>
  conversationBaselines: Readonly<Record<number, ConversationActivityBaseline>>
  suppressedAutoPinKeys: ReadonlyArray<string>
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

export interface ParsedScreenTabKey {
  pluginId: string
  screenId: string
  params?: Record<string, string>
}

export interface WorkspaceTabGroupDescriptor {
  id: string
  label: string
  icon: HelmxIconName
  directoryTarget?: ResolvedTarget
}

export interface WorkspaceTabGroupBucket extends WorkspaceTabGroupDescriptor {
  itemKeys: string[]
}

const hasParams = (params: Record<string, string> | undefined): boolean =>
  params !== undefined && Object.keys(params).length > 0

function findScreenEntry(
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>> | undefined,
  pluginId: string,
  screenId: string,
): QualifiedUiSpec<ScreenSpec> | undefined {
  return screens?.find((entry) => entry.pluginId === pluginId && entry.spec.id === screenId)
}

function parsePositiveConversationId(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null
  const id = Number(raw)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

function isCleanIdentifierSegment(value: string): boolean {
  if (value === '' || value.trim() !== value || isPrototypeParamKey(value)) return false
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return false
  }
  return true
}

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
    preferredProfileId = input.conversations.find((conv) => conv.id === activeConversationId)?.profileId
  }

  return preferredProfileId !== undefined &&
    humanSelectable.some((profile) => profile.id === preferredProfileId)
    ? preferredProfileId
    : humanSelectable[0]!.id
}

export function screenBaseKey(pluginId: string, screenId: string): `screen:${string}` {
  return `screen:${pluginId}/${screenId}`
}

export function parseScreenTabKey(key: string): ParsedScreenTabKey | null {
  if (!key.startsWith('screen:')) return null
  const rest = key.slice('screen:'.length)
  const queryIdx = rest.indexOf('?')
  const pathPart = queryIdx === -1 ? rest : rest.slice(0, queryIdx)
  const slashIdx = pathPart.lastIndexOf('/')
  if (slashIdx <= 0 || slashIdx >= pathPart.length - 1) return null
  const pluginId = pathPart.slice(0, slashIdx)
  const screenId = pathPart.slice(slashIdx + 1)
  if (!isCleanIdentifierSegment(pluginId) || !isCleanIdentifierSegment(screenId) || screenId.includes('/')) {
    return null
  }
  if (queryIdx === -1) return { pluginId, screenId }
  const rawQuery = rest.slice(queryIdx + 1)
  if (rawQuery === '') return null
  const params = parseScreenTargetQuery(rawQuery)
  return params === null || params === undefined ? null : { pluginId, screenId, params }
}

export function extractScreenTitleParamBasename(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (trimmed === '') return ''
  const slashIdx = trimmed.lastIndexOf('/')
  return slashIdx === -1 ? trimmed : trimmed.slice(slashIdx + 1)
}

export function extractScreenTitleParamParentDir(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/\/+$/, '')
  const slashIdx = trimmed.lastIndexOf('/')
  if (slashIdx <= 0) return undefined
  const parent = trimmed.slice(0, slashIdx).trim()
  return parent !== '' ? parent : undefined
}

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
  const nonEmpty = (paramKey: string) => {
    const value = target.params?.[paramKey]
    return typeof value === 'string' && value !== ''
  }
  return required.every(nonEmpty) && workspaceTabs.keyParams.some(nonEmpty)
}

export function isSettingsTabKey(key: string): boolean {
  return key.startsWith('settings:') && VALID_SETTINGS_CENTERS.has(key.slice('settings:'.length))
}

export function isMultiDocBaseTabKey(
  key: string,
  screens?: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
): boolean {
  if (screens === undefined || !key.startsWith('screen:')) return false
  const parsed = parseScreenTabKey(key)
  if (parsed === null || hasParams(parsed.params)) return false
  return findScreenEntry(screens, parsed.pluginId, parsed.screenId)?.spec.workspaceTabs !== undefined
}

export function isChildDocOfBaseTabKey(
  childKey: string,
  baseKey: string,
  screens?: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
): boolean {
  if (!isMultiDocBaseTabKey(baseKey, screens) || !childKey.startsWith('screen:')) return false
  const base = parseScreenTabKey(baseKey)
  const child = parseScreenTabKey(childKey)
  return (
    base !== null &&
    child !== null &&
    child.pluginId === base.pluginId &&
    child.screenId === base.screenId &&
    hasParams(child.params)
  )
}

function isQuickEntryScreen(
  pluginId: string,
  screenId: string,
  sidebarItems?: ReadonlyArray<QualifiedUiSpec<SidebarItemSpec>>,
  sidebarViews?: SidebarViewsPreference,
): boolean {
  const sKey = screenKeyOf(pluginId, screenId)
  if (sidebarItems === undefined || sidebarItems.length === 0) {
    return sidebarViews !== undefined && Object.hasOwn(sidebarViews.pinnedOverrides, sKey)
      ? sidebarViews.pinnedOverrides[sKey] === true
      : false
  }
  for (const item of sidebarItems) {
    if (!item.spec.target) continue
    const resolved = resolveTargetString(item.spec.target, [])
    if (resolved?.kind === 'screen' && resolved.pluginId === pluginId && resolved.screenId === screenId) {
      if (isEffectiveQuickEntry(item, sKey, sidebarViews)) return true
    }
  }
  return false
}

function isSinglePageViewTabKey(
  key: string,
  screens?: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
  sidebarItems?: ReadonlyArray<QualifiedUiSpec<SidebarItemSpec>>,
  sidebarViews?: SidebarViewsPreference,
): boolean {
  if (screens === undefined || !key.startsWith('screen:')) return false
  const parsed = parseScreenTabKey(key)
  if (parsed === null || hasParams(parsed.params)) return false
  const matched = findScreenEntry(screens, parsed.pluginId, parsed.screenId)
  if (matched === undefined || matched.spec.workspaceTabs !== undefined) return false
  return !isQuickEntryScreen(parsed.pluginId, parsed.screenId, sidebarItems, sidebarViews)
}

export function isAutoReplaceableNavTarget(
  target: ResolvedTarget,
  screens?: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
  sidebarItems?: ReadonlyArray<QualifiedUiSpec<SidebarItemSpec>>,
  sidebarViews?: SidebarViewsPreference,
): boolean {
  if (target.kind === 'agent' || VALID_SETTINGS_CENTERS.has(target.kind)) return true
  if (target.kind === 'screen') {
    const matched = findScreenEntry(screens, target.pluginId, target.screenId)
    if (matched === undefined) return false
    const wsSpec = matched.spec.workspaceTabs
    if (wsSpec !== undefined) return !isDocScreenTarget(target, wsSpec)
    return !isQuickEntryScreen(target.pluginId, target.screenId, sidebarItems, sidebarViews)
  }
  return false
}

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
      const wsSpec = target.params !== undefined
        ? findScreenEntry(screens, target.pluginId, target.screenId)?.spec.workspaceTabs
        : undefined
      if (wsSpec === undefined || !isDocScreenTarget(target, wsSpec)) return base
      const presentKeys = wsSpec.keyParams
        .filter((paramKey) => {
          const value = target.params?.[paramKey]
          return typeof value === 'string' && value !== ''
        })
        .sort()
      if (presentKeys.length === 0) return base
      const query = presentKeys
        .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(target.params![k]!)}`)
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

export function isPersistableWorkspaceTabKey(key: string): boolean {
  if (isPrototypeParamKey(key)) return false
  if (key === 'overview') return true
  if (key.startsWith('c/')) return parsePositiveConversationId(key.slice(2)) !== null
  if (key.startsWith('screen:')) return parseScreenTabKey(key) !== null
  return isSettingsTabKey(key)
}

export function parseWorkspaceTabKeyToTarget(key: string): ResolvedTarget | null {
  if (isPrototypeParamKey(key)) return null
  if (key === 'overview') return { kind: 'overview' }
  if (key.startsWith('c/')) {
    const conversationId = parsePositiveConversationId(key.slice(2))
    return conversationId !== null ? { kind: 'conversation', conversationId } : null
  }
  if (key.startsWith('agent:')) {
    const profileId = key.slice('agent:'.length)
    return isCleanIdentifierSegment(profileId) && !profileId.includes('/')
      ? { kind: 'agent', profileId }
      : null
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
  if (isSettingsTabKey(key)) {
    return { kind: key.slice('settings:'.length) as CenterTargetKind }
  }
  return null
}

export function resolveWorkspaceTabTarget(
  state: WorkspaceTabsControllerState,
  key: string,
): ResolvedTarget | null {
  return Object.hasOwn(state.targetByKey, key) ? state.targetByKey[key]! : parseWorkspaceTabKeyToTarget(key)
}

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
  const resolved = resolveConversationStatusLight({
    conv,
    background: resolveConversationSubtreeBackground(conv.id, background, conversations),
    showDone: conv.unread === true && !isActive,
    t,
  })
  if (resolved.tone === null) return {}
  return {
    statusTone: resolved.tone,
    ...(resolved.tooltip !== '' ? { statusLabel: resolved.tooltip } : {}),
  }
}

export function isConversationActivelyEngaged(
  conv: Pick<ConversationSummary, 'status' | 'pendingAskCount'> | undefined,
): boolean {
  return conv !== undefined && (conv.status === 'working' || conv.status === 'blocked' || conv.pendingAskCount > 0)
}

export function shouldAutoPinConversation(
  conv: Pick<ConversationSummary, 'status' | 'pendingAskCount' | 'completionSeq' | 'updatedAt'> | undefined,
  baseline?: ConversationActivityBaseline,
): boolean {
  if (conv === undefined) return false
  if (isConversationActivelyEngaged(conv)) return true
  return baseline !== undefined && (conv.completionSeq > baseline.completionSeq || conv.updatedAt > baseline.updatedAt)
}

function resolveAgentProfileLabel(profileId: string, catalog: WorkspaceTabsCatalog): string {
  for (const item of catalog.groupedUi.sidebarItems) {
    if (item.spec.target === `conversation:profile:${profileId}`) {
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
    if (item.spec.target === baseCoord) return { pluginId: item.pluginId, badge: item.spec.badge }
    const parsed = parseScreenTabKey(item.spec.target)
    if (
      parsed !== null &&
      parsed.pluginId === pluginId &&
      parsed.screenId === screenId &&
      !hasParams(parsed.params)
    ) {
      return { pluginId: item.pluginId, badge: item.spec.badge }
    }
  }
  return undefined
}

export function collectScreenItemStatusDocKeys(
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
  sidebarItems: ReadonlyArray<QualifiedUiSpec<SidebarItemSpec>> = [],
): Set<string> {
  const keys = new Set<string>()
  for (const entry of screens) {
    const doc = entry.spec.workspaceTabs?.itemStatus?.doc
    if (doc !== undefined && doc !== '') keys.add(`${entry.pluginId}/${doc}`)
  }
  for (const item of sidebarItems) {
    if (item.spec.badge !== undefined && item.spec.target?.startsWith('screen:') && item.spec.badge.doc !== '') {
      keys.add(`${item.pluginId}/${item.spec.badge.doc}`)
    }
  }
  return keys
}

export function collectAuthoritativeScreenItemIds(
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
  pluginDocs: Readonly<Record<string, unknown>> | undefined,
): Map<string, AuthoritativeScreenItems> {
  const result = new Map<string, AuthoritativeScreenItems>()
  if (pluginDocs === undefined) return result
  for (const entry of screens) {
    const wsSpec = entry.spec.workspaceTabs
    const itemStatus = wsSpec?.itemStatus
    if (wsSpec === undefined || itemStatus === undefined || itemStatus.pruneMissing !== true || itemStatus.doc === '') {
      continue
    }
    const docKey = `${entry.pluginId}/${itemStatus.doc}`
    if (!Object.hasOwn(pluginDocs, docKey)) continue
    const rawDoc = pluginDocs[docKey]
    if (rawDoc === null || typeof rawDoc !== 'object' || Array.isArray(rawDoc)) continue
    const itemsField = itemStatus.itemsField ?? 'items'
    const rawItems = (rawDoc as Record<string, unknown>)[itemsField]
    if (!Array.isArray(rawItems)) continue
    const matchKey = itemStatus.keyParam ?? wsSpec.keyParams[0]
    if (matchKey === undefined || matchKey === '') continue
    const ids = new Set<string>()
    for (const item of rawItems) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
      const rawId = (item as Record<string, unknown>)['id']
      const idStr = typeof rawId === 'string' ? rawId : typeof rawId === 'number' ? String(rawId) : ''
      if (idStr !== '') ids.add(idStr)
    }
    result.set(`${entry.pluginId}/${entry.spec.id}`, { docKey, matchKey, ids })
  }
  return result
}

export function collectMissingWorkspaceTabStatusDocs(
  tabs: ReadonlyArray<TabStripItem>,
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
  pluginDocs: Readonly<Record<string, unknown>> | undefined,
  sidebarItems: ReadonlyArray<QualifiedUiSpec<SidebarItemSpec>> = [],
  extraKeys?: Iterable<string>,
): Array<{ pluginId: string; doc: string }> {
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
    if (pluginDocs === undefined || !Object.hasOwn(pluginDocs, docKey)) missing.push({ pluginId, doc })
  }
  const considerTabKey = (key: string, includeSidebarBadge: boolean): void => {
    const parsed = parseScreenTabKey(key)
    if (parsed === null) return
    const matched = screenByCoord.get(`${parsed.pluginId}/${parsed.screenId}`)
    const itemStatusDoc = matched?.spec.workspaceTabs?.itemStatus?.doc
    if (matched !== undefined && itemStatusDoc !== undefined) {
      considerDoc(matched.pluginId, itemStatusDoc)
    } else if (includeSidebarBadge && !hasParams(parsed.params) && sidebarItems.length > 0) {
      const badgeRef = findSidebarBadgeForScreen(parsed.pluginId, parsed.screenId, sidebarItems)
      if (badgeRef !== undefined) considerDoc(badgeRef.pluginId, badgeRef.badge.doc)
    }
  }
  for (const tab of tabs) {
    considerTabKey(tab.key, true)
  }
  if (extraKeys !== undefined) {
    for (const key of extraKeys) {
      considerTabKey(key, false)
    }
  }
  return missing
}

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
    if (a.key !== b.key || a.label !== b.label || a.preview !== b.preview || a.fixed !== b.fixed) {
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
  const parsedActive = activeKey !== undefined ? parseScreenTabKey(activeKey) : null
  if (parsedActive?.pluginId === pluginId && parsedActive.screenId === screenId) {
    const activeId = parsedActive.params?.[matchKey]
    if (typeof activeId === 'string' && activeId !== '') excluded.add(activeId)
  }
  for (const target of viewedScreenTargets ?? []) {
    if (target.pluginId !== pluginId || target.screenId !== screenId) continue
    const viewedId = target.params?.[matchKey]
    if (typeof viewedId === 'string' && viewedId !== '') excluded.add(viewedId)
  }
  return excluded
}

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
        ? conv.title.trim() || fallback
        : persistedLabel?.trim() || fallback
    const status = resolveConversationTabStatus(conv, isActive, catalog.background, catalog.conversations, catalog.t)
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
    const label = catalog.t('shell.tabs.newTopicWithProfile', {
      profile: resolveAgentProfileLabel(key.slice('agent:'.length), catalog),
    })
    return { key, label, icon: 'plus', title: label }
  }

  if (key === 'overview') {
    const label = catalog.t('shell.overview.title')
    return { key, label, icon: 'activity', title: label }
  }

  if (key.startsWith('screen:')) {
    const parsed = parseScreenTabKey(key)
    const pluginId = parsed?.pluginId ?? ''
    const screenId = parsed?.screenId ?? ''
    const isDocTab = hasParams(parsed?.params)
    const matched = findScreenEntry(catalog.groupedUi.screens, pluginId, screenId)
    const wsSpec = matched?.spec.workspaceTabs
    const fallbackCoord = `${pluginId}/${screenId}`
    const dynamicTitle = dynamicMeta?.title?.trim() || ''
    const trimmedPersisted = persistedLabel?.trim() || ''
    const rawTitleParam = isDocTab && wsSpec?.titleParam !== undefined ? parsed?.params?.[wsSpec.titleParam] : undefined
    const titleParamBasename = rawTitleParam !== undefined ? extractScreenTitleParamBasename(rawTitleParam) : ''
    const screenLabel = matched !== undefined ? resolveLocalizedText(matched.spec.label, catalog.locale).trim() : ''
    const docStatus = isDocTab
      ? resolveScreenItemDocStatus(pluginId, wsSpec, parsed?.params, catalog.pluginDocs, catalog.locale, isActive)
      : wsSpec?.itemStatus !== undefined
        ? resolveScreenAggregateDocStatus(pluginId, wsSpec, catalog.pluginDocs, catalog.locale, {
            excludedItemIds: collectDirectoryExcludedItemIds(
              pluginId,
              screenId,
              wsSpec,
              activeKey,
              catalog.viewedScreenTargets,
            ),
            suppressDone: isActive,
          })
        : (() => {
            const badgeRef = findSidebarBadgeForScreen(pluginId, screenId, catalog.groupedUi.sidebarItems)
            return badgeRef !== undefined
              ? resolveScreenBadgeDocStatus(badgeRef.pluginId, badgeRef.badge, catalog.pluginDocs, catalog.locale, {
                  suppressDone: isActive,
                })
              : { hasDoc: false }
          })()
    const label =
      dynamicTitle ||
      (isDocTab
        ? trimmedPersisted || docStatus.itemTitle || titleParamBasename || screenLabel || fallbackCoord
        : screenLabel || trimmedPersisted || fallbackCoord)
    const fallbackItemIcon = isDocTab ? wsSpec?.itemIcon?.trim() : undefined
    const icon = (
      dynamicMeta?.icon ??
      (fallbackItemIcon || undefined) ??
      (matched?.spec.icon?.trim() || 'layout-grid')
    ) as HelmxIconName
    const statusTone = docStatus.hasDoc
      ? docStatus.statusTone
      : dynamicMeta?.statusTone !== undefined && dynamicMeta.statusTone !== null
        ? dynamicMeta.statusTone
        : undefined
    const rawStatusLabel = docStatus.hasDoc
      ? (docStatus.statusLabel ?? '')
      : (dynamicMeta?.statusLabel?.trim() || '')
    const statusLabel = statusTone !== undefined && rawStatusLabel !== '' ? rawStatusLabel : undefined
    return {
      key,
      label,
      icon,
      title: dynamicMeta?.tooltip?.trim() || label,
      ...(dynamicMeta?.dirty === true ? { dirty: true } : {}),
      ...(statusTone !== undefined ? { statusTone } : {}),
      ...(statusLabel !== undefined ? { statusLabel } : {}),
    }
  }

  if (key.startsWith('settings:')) {
    const meta = CENTER_TAB_META[key.slice('settings:'.length) as CenterTargetKind]
    const label = catalog.t(meta?.labelKey ?? 'shell.center.profiles')
    return { key, label, icon: meta?.icon ?? 'settings', title: label }
  }

  return { key, label: persistedLabel || key, title: persistedLabel || key }
}

function isPluginContributionPruned(
  pluginId: string,
  specId: string,
  specs: ReadonlyArray<{ pluginId: string; spec: { id: string } }>,
  catalog: WorkspaceTabsCatalog,
): boolean {
  const plugin = catalog.plugins.find((p) => p.id === pluginId)
  if (plugin !== undefined) {
    if (!isPluginSummaryActive(plugin)) return true
    const pluginSpecs = specs.filter((s) => s.pluginId === pluginId)
    return pluginSpecs.length > 0 && !pluginSpecs.some((s) => s.spec.id === specId)
  }
  if (specs.some((s) => s.pluginId === pluginId && s.spec.id === specId)) return false
  return catalog.pluginsLoaded
}

function isConversationPruned(conversationId: number, catalog: WorkspaceTabsCatalog): boolean {
  return catalog.conversationsLoaded && !catalog.conversations.some((c) => c.id === conversationId)
}

export function isWorkspaceTabKeyPruned(key: string, catalog: WorkspaceTabsCatalog): boolean {
  if (key.startsWith('c/')) {
    const id = parsePositiveConversationId(key.slice(2))
    return id === null || isConversationPruned(id, catalog)
  }
  if (key.startsWith('screen:')) {
    const parsed = parseScreenTabKey(key)
    return parsed === null || isPluginContributionPruned(parsed.pluginId, parsed.screenId, catalog.groupedUi.screens, catalog)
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

export function isWorkspaceTargetPruned(target: ResolvedTarget, catalog: WorkspaceTabsCatalog): boolean {
  return isWorkspaceTabKeyPruned(targetToWorkspaceTabKey(target, catalog.groupedUi.screens), catalog)
}

export function isPluginRightStageFramePruned(
  frame: RightStageFrame,
  catalog: WorkspaceTabsCatalog,
): boolean {
  if (frame.kind === 'workbench') {
    const pluginTab = parsePluginWorkbenchTab(frame.tab)
    return (
      pluginTab !== null &&
      isPluginContributionPruned(
        pluginTab.pluginId,
        pluginTab.panelId,
        catalog.groupedUi.workbenchPanels ?? [],
        catalog,
      )
    )
  }
  if (frame.kind === 'screen') return isWorkspaceTabKeyPruned(`screen:${frame.pluginId}/${frame.screenId}`, catalog)
  if (frame.kind === 'agent') return isWorkspaceTabKeyPruned(`agent:${frame.profileId}`, catalog)
  return false
}

export function isWorkspaceTabKeySoftPruned(
  key: string,
  catalog: WorkspaceTabsCatalog,
  softPrune: WorkspaceTabSoftPruneContext | undefined,
  options?: { isClosedEntry?: boolean; isTabDirty?: boolean },
): boolean {
  if (softPrune === undefined) return false
  const isClosedEntry = options?.isClosedEntry === true
  if (!isClosedEntry && (options?.isTabDirty === true || softPrune.dirtyKeys?.has(key) === true)) {
    return false
  }

  if (key.startsWith('screen:')) {
    const parsed = parseScreenTabKey(key)
    if (parsed === null || !hasParams(parsed.params)) return false
    const coord = `${parsed.pluginId}/${parsed.screenId}`
    const auth = softPrune.authoritativeScreenItems?.get(coord)
    if (auth === undefined) return false
    const itemId = parsed.params?.[auth.matchKey]
    if (typeof itemId !== 'string' || itemId === '') return false
    if (auth.ids.has(itemId)) return false
    if (isClosedEntry) return true
    if (softPrune.removedScreenItemIds?.get(coord)?.has(itemId) === true) return true
    if (
      softPrune.hydratedScreenCoords?.has(coord) === true &&
      softPrune.protectedHydrationKeys?.has(key) !== true
    ) {
      return true
    }
    return false
  }

  if (key.startsWith('agent:')) {
    const profileId = key.slice('agent:'.length)
    if (profileId === '' || catalog.profilesReady !== true) return false
    if (catalog.profiles.some((p) => p.id === profileId)) return false
    if (isClosedEntry) return true
    if (softPrune.deletedProfileIds?.has(profileId) === true) return true
    if (
      softPrune.hydratedProfiles === true &&
      softPrune.protectedHydrationKeys?.has(key) !== true
    ) {
      return true
    }
    return false
  }

  return false
}

export function isRightStageFrameSoftPruned(
  frame: RightStageFrame,
  catalog: WorkspaceTabsCatalog,
  softPrune: WorkspaceTabSoftPruneContext | undefined,
  options?: { isClosedEntry?: boolean },
): boolean {
  if (softPrune === undefined) return false
  if (frame.kind === 'screen') {
    const key = targetToWorkspaceTabKey(frame, catalog.groupedUi.screens)
    return isWorkspaceTabKeySoftPruned(key, catalog, softPrune, options)
  }
  if (frame.kind === 'agent') {
    return isWorkspaceTabKeySoftPruned(`agent:${frame.profileId}`, catalog, softPrune, options)
  }
  return false
}

export function isRightStageFramePruned(frame: RightStageFrame, catalog: WorkspaceTabsCatalog): boolean {
  if (frame.kind === 'conversation' || frame.kind === 'file') {
    return isConversationPruned(frame.conversationId, catalog)
  }
  if (frame.kind === 'artifact') {
    return frame.conversationId !== undefined && isConversationPruned(frame.conversationId, catalog)
  }
  if (frame.kind === 'workbench' && frame.conversationId !== undefined && isConversationPruned(frame.conversationId, catalog)) {
    return true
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

function sameArray<T>(
  a: ReadonlyArray<T>,
  b: ReadonlyArray<T>,
  eq: (left: T, right: T) => boolean,
): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (!eq(a[i]!, b[i]!)) return false
  }
  return true
}

function sameRecord<V>(
  a: Readonly<Record<string, V>>,
  b: Readonly<Record<string, V>>,
  eq: (left: V, right: V) => boolean,
): boolean {
  if (a === b) return true
  const keysA = Object.keys(a)
  if (keysA.length !== Object.keys(b).length) return false
  for (const key of keysA) {
    if (!Object.hasOwn(b, key) || !eq(a[key]!, b[key]!)) return false
  }
  return true
}

const sameClosedTabs = (
  a: ReadonlyArray<ClosedWorkspaceTabEntry>,
  b: ReadonlyArray<ClosedWorkspaceTabEntry>,
): boolean =>
  sameArray(
    a,
    b,
    (l, r) =>
      l.key === r.key &&
      l.label === r.label &&
      isSameResolvedTarget(l.target, r.target) &&
      isSameRememberedTabRightStage(l.right, r.right),
  )

function pruneClosedTabEntries(
  entries: ReadonlyArray<ClosedWorkspaceTabEntry>,
  catalog: WorkspaceTabsCatalog,
  openKeys?: ReadonlySet<string>,
  softPrune?: WorkspaceTabSoftPruneContext,
): ClosedWorkspaceTabEntry[] {
  const next: ClosedWorkspaceTabEntry[] = []
  for (const entry of entries) {
    if (
      openKeys?.has(entry.key) ||
      isWorkspaceTabKeyPruned(entry.key, catalog) ||
      isWorkspaceTabKeySoftPruned(entry.key, catalog, softPrune, { isClosedEntry: true })
    ) {
      continue
    }
    if (entry.right === undefined) {
      next.push(entry)
      continue
    }
    const prunedStage = pruneRightStageFrames(
      entry.right.stage,
      (frame) =>
        isRightStageFramePruned(frame, catalog) ||
        isRightStageFrameSoftPruned(frame, catalog, softPrune, { isClosedEntry: true }),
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
    if (remaining.has(tab.key) || !isPersistableWorkspaceTabKey(tab.key)) continue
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
  if (activeIdx > 0) orderedRemoved.unshift(orderedRemoved.splice(activeIdx, 1)[0]!)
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
  const lockSole = soleIsStandby || (isSingle && !soleIsStandby && soleTab.fixed === true && !hasFallbackProfile)
  let changed = false
  const nextTabs = strip.tabs.map((tab) => {
    const nextFixed = isSingle ? lockSole : false
    const nextPreview = lockSole ? false : tab.preview
    if (tab.fixed === nextFixed && tab.preview === nextPreview) return tab
    changed = true
    return { ...tab, fixed: nextFixed, ...(nextPreview !== undefined ? { preview: nextPreview } : {}) }
  })
  return changed ? { tabs: nextTabs, activeKey: strip.activeKey, mru: lockSole ? [] : strip.mru } : strip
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

  const resolvedTargets = sameRecord(prev.targetByKey, nextTargets, isSameResolvedTarget)
    ? prev.targetByKey
    : nextTargets
  const resolvedLabels = sameRecord(prev.persistedLabels, nextPersistedLabels, (a, b) => a === b)
    ? prev.persistedLabels
    : nextPersistedLabels
  const resolvedBaselines = sameRecord(
    prev.conversationBaselines as Readonly<Record<string, ConversationActivityBaseline>>,
    nextBaselines as Readonly<Record<string, ConversationActivityBaseline>>,
    (a, b) => a.completionSeq === b.completionSeq && a.updatedAt === b.updatedAt,
  )
    ? prev.conversationBaselines
    : nextBaselines
  const resolvedSuppressed = sameArray(prev.suppressedAutoPinKeys, nextSuppressed, (a, b) => a === b)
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

function resolveTargetOpenMode(
  state: WorkspaceTabsControllerState,
  key: string,
  target: ResolvedTarget,
  catalog: WorkspaceTabsCatalog,
  options?: { mode?: 'preview' | 'pinned'; dirtyStandbyTabKeys?: ReadonlySet<string> },
): {
  mode: 'preview' | 'pinned'
  nextBaselines: Record<number, ConversationActivityBaseline>
  nextSuppressed: ReadonlyArray<string>
} {
  let mode: 'preview' | 'pinned' =
    options?.mode ??
    (isAutoReplaceableNavTarget(
      target,
      catalog.groupedUi.screens,
      catalog.groupedUi.sidebarItems,
      catalog.sidebarViews,
    ) &&
    !(options?.dirtyStandbyTabKeys?.has(key) ?? false)
      ? 'preview'
      : 'pinned')
  const nextBaselines: Record<number, ConversationActivityBaseline> = { ...state.conversationBaselines }
  let nextSuppressed =
    mode === 'pinned' ? state.suppressedAutoPinKeys.filter((k) => k !== key) : state.suppressedAutoPinKeys

  if (target.kind === 'conversation') {
    const conv = catalog.conversations.find((c) => c.id === target.conversationId)
    if (conv !== undefined) {
      const existingBaseline = nextBaselines[conv.id]
      if (!nextSuppressed.includes(key) && shouldAutoPinConversation(conv, existingBaseline)) {
        mode = 'pinned'
      }
      if (existingBaseline === undefined) {
        nextBaselines[conv.id] = { completionSeq: conv.completionSeq, updatedAt: conv.updatedAt }
      }
    }
    if (state.strip.activeKey !== '' && state.strip.activeKey !== key && nextSuppressed.includes(key)) {
      nextSuppressed = nextSuppressed.filter((k) => k !== key)
    }
  } else if (target.kind === 'agent' && options?.dirtyStandbyTabKeys?.has(key) === true) {
    mode = 'pinned'
  }

  return { mode, nextBaselines, nextSuppressed }
}

function refreshAllTabMetadata(
  strip: TabStripState,
  catalog: WorkspaceTabsCatalog,
  persistedLabels: Readonly<Record<string, string>>,
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>,
): TabStripState {
  let nextStrip = strip
  for (const tab of nextStrip.tabs) {
    const fresh = buildWorkspaceTabItem(
      tab.key,
      catalog,
      tab.key === nextStrip.activeKey,
      persistedLabels[tab.key],
      dynamicMetaByKey?.get(tab.key),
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

function replaceTabAtIndexInPlace(
  strip: TabStripState,
  replaceIdx: number,
  replacement: TabStripItem,
): TabStripState {
  const replacedKey = strip.tabs[replaceIdx]!.key
  const nextTabs = strip.tabs.slice()
  nextTabs[replaceIdx] = replacement
  const restMru = strip.mru.filter((k) => k !== replacedKey && k !== replacement.key)
  return {
    tabs: nextTabs,
    activeKey: replacement.key,
    mru: replacement.fixed === true ? restMru : [replacement.key, ...restMru],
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
  const activeIdx = strip.tabs.findIndex((t) => t.key === strip.activeKey)
  const insertIdx = activeIdx === -1 ? strip.tabs.length : Math.max(activeIdx + 1, lastFixed + 1)
  const restMru = strip.mru.filter((k) => k !== item.key)
  return {
    tabs: [...strip.tabs.slice(0, insertIdx), item, ...strip.tabs.slice(insertIdx)],
    activeKey: item.key,
    mru: item.fixed === true ? restMru : [item.key, ...restMru],
  }
}

function previewFamilyOfTabKey(
  key: string,
  screens?: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
  sidebarItems?: ReadonlyArray<QualifiedUiSpec<SidebarItemSpec>>,
  sidebarViews?: SidebarViewsPreference,
): string {
  if (key.startsWith('agent:')) return 'agent'
  if (isSettingsTabKey(key)) return 'settings'
  if (isMultiDocBaseTabKey(key, screens)) return `base:${key}`
  if (isSinglePageViewTabKey(key, screens, sidebarItems, sidebarViews)) return 'views'
  return 'work'
}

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
  if (isWorkspaceTargetPruned(target, catalog)) return state

  const key = targetToWorkspaceTabKey(target, catalog.groupedUi.screens)
  const item = buildWorkspaceTabItem(key, catalog, true, state.persistedLabels[key], options?.dynamicMetaByKey?.get(key))
  const { mode, nextBaselines, nextSuppressed: baseSuppressed } = resolveTargetOpenMode(state, key, target, catalog, options)

  const nextTargets: Record<string, ResolvedTarget> = { ...state.targetByKey, [key]: target }
  let nextSuppressed = baseSuppressed
  const fromIdx = state.strip.tabs.findIndex((t) => t.key === fromKey)
  const existingToIdx = state.strip.tabs.findIndex((t) => t.key === key)

  let nextStrip: TabStripState
  if (fromKey === key || fromIdx === -1) {
    nextStrip = openTab(state.strip, item, { mode })
  } else {
    const fromTab = state.strip.tabs[fromIdx]!
    const fromWasPinned = state.strip.tabs.length > 1 && fromTab.fixed !== true && fromTab.preview !== true
    if (existingToIdx === -1) {
      const shouldPin = mode === 'pinned' || item.dirty === true || fromWasPinned
      nextStrip = replaceTabAtIndexInPlace(state.strip, fromIdx, { ...item, preview: !shouldPin })
    } else {
      const effectiveMode: 'preview' | 'pinned' = mode === 'pinned' || fromWasPinned ? 'pinned' : 'preview'
      nextStrip = openTab(closeTab(state.strip, fromKey), item, { mode: effectiveMode })
    }
    delete nextTargets[fromKey]
    nextSuppressed = nextSuppressed.filter((k) => k !== fromKey)
  }

  if (mode === 'pinned') nextSuppressed = nextSuppressed.filter((k) => k !== key)

  return finalizeControllerState(
    state,
    refreshAllTabMetadata(nextStrip, catalog, state.persistedLabels, options?.dynamicMetaByKey),
    nextTargets,
    state.persistedLabels,
    nextBaselines,
    nextSuppressed,
    state.recentlyClosed.filter((entry) => entry.key !== key),
    catalogHasFallbackProfile(catalog),
  )
}

function remapRecordKeys<V>(
  record: Readonly<Record<string, V>>,
  rekeyed: ReadonlyMap<string, string>,
): Record<string, V> {
  const out: Record<string, V> = {}
  for (const [rawKey, value] of Object.entries(record)) {
    const mapped = rekeyed.get(rawKey) ?? rawKey
    if (!Object.hasOwn(out, mapped) || mapped === rawKey) out[mapped] = value
  }
  return out
}

/**
 * Re-key multi-doc screen tabs against the (now loaded) screens catalog and report the old→new map so
 * the caller can migrate per-tab side tables; run it before `reconcileWorkspaceTabsCatalog`, which
 * no longer re-keys itself.
 */
export function rekeyPreCatalogScreenTabs(
  state: WorkspaceTabsControllerState,
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
): { state: WorkspaceTabsControllerState; rekeyed: Map<string, string> } {
  const rekeyed = new Map<string, string>()
  if (screens.length === 0 || state.strip.tabs.length === 0) return { state, rekeyed }

  for (const tab of state.strip.tabs) {
    if (!tab.key.startsWith('screen:')) continue
    const target = state.targetByKey[tab.key]
    if (target === undefined || target.kind !== 'screen') continue
    const canonical = targetToWorkspaceTabKey(target, screens)
    if (canonical !== tab.key) rekeyed.set(tab.key, canonical)
  }
  if (rekeyed.size === 0) return { state, rekeyed }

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

  const nextMru: string[] = []
  const seenMru = new Set<string>()
  for (const rawKey of state.strip.mru) {
    const mapped = rekeyed.get(rawKey) ?? rawKey
    if (indexByKey.has(mapped) && !seenMru.has(mapped)) {
      seenMru.add(mapped)
      nextMru.push(mapped)
    }
  }

  return {
    state: {
      ...state,
      strip: {
        tabs: nextTabs,
        activeKey: rekeyed.get(state.strip.activeKey) ?? state.strip.activeKey,
        mru: nextMru,
      },
      targetByKey: remapRecordKeys(state.targetByKey, rekeyed),
      persistedLabels: remapRecordKeys(state.persistedLabels, rekeyed),
      suppressedAutoPinKeys: Array.from(
        new Set(state.suppressedAutoPinKeys.map((rawKey) => rekeyed.get(rawKey) ?? rawKey)),
      ),
    },
    rekeyed,
  }
}

export function demotePreCatalogAutoReplaceableScreenTabs(
  state: WorkspaceTabsControllerState,
  candidateKeys: ReadonlySet<string>,
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
  sidebarItems?: ReadonlyArray<QualifiedUiSpec<SidebarItemSpec>>,
  sidebarViews?: SidebarViewsPreference,
): WorkspaceTabsControllerState {
  if (candidateKeys.size === 0 || screens.length === 0 || state.strip.tabs.length === 0) return state
  let changed = false
  const nextTabs = state.strip.tabs.map((tab) => {
    if (
      tab.fixed === true ||
      tab.dirty === true ||
      tab.preview === true ||
      !candidateKeys.has(tab.key)
    ) {
      return tab
    }
    const target = resolveWorkspaceTabTarget(state, tab.key)
    if (
      target === null ||
      target.kind !== 'screen' ||
      !isAutoReplaceableNavTarget(target, screens, sidebarItems, sidebarViews)
    ) {
      return tab
    }
    changed = true
    return { ...tab, preview: true }
  })
  return changed ? { ...state, strip: { ...state.strip, tabs: nextTabs } } : state
}

/**
 * Promote any currently open single-page `preview: true` view tab to `pinned` (`preview: false`)
 * once its screen becomes an effective Activity Rail quickEntry — preventing it from falling into
 * the `'work'` preview slot and getting accidentally replaced by `Alt+ArrowUp/Down` conversation sweeps.
 */
export function promotePinnedQuickEntryPreviewTabs(
  state: WorkspaceTabsControllerState,
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
  sidebarItems?: ReadonlyArray<QualifiedUiSpec<SidebarItemSpec>>,
  sidebarViews?: SidebarViewsPreference,
): WorkspaceTabsControllerState {
  if (screens.length === 0 || state.strip.tabs.length === 0) return state
  let changed = false
  const nextTabs = state.strip.tabs.map((tab) => {
    if (tab.fixed === true || tab.preview !== true) return tab
    const target = resolveWorkspaceTabTarget(state, tab.key)
    if (target === null || target.kind !== 'screen') return tab
    if (isAutoReplaceableNavTarget(target, screens, sidebarItems, sidebarViews)) return tab
    changed = true
    const { preview: _preview, ...pinnedTab } = tab
    return pinnedTab
  })
  return changed ? { ...state, strip: { ...state.strip, tabs: nextTabs } } : state
}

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
  if (isWorkspaceTargetPruned(target, catalog)) return state
  if (options?.replaceTabKey !== undefined) {
    return replaceWorkspaceTab(state, options.replaceTabKey, target, catalog, options)
  }

  const key = targetToWorkspaceTabKey(target, catalog.groupedUi.screens)
  const item = buildWorkspaceTabItem(key, catalog, true, state.persistedLabels[key], options?.dynamicMetaByKey?.get(key))
  const { mode, nextBaselines, nextSuppressed: baseSuppressed } = resolveTargetOpenMode(state, key, target, catalog, options)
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
    nextStrip =
      existingTargetIdx === -1
        ? replaceTabAtIndexInPlace(state.strip, activeIdx, { ...item, preview: mode === 'preview' && item.dirty !== true })
        : openTab(closeTab(state.strip, activeTab!.key), item, { mode })
  } else if (mode === 'preview' && existingTargetIdx === -1) {
    const newPreviewItem: TabStripItem = { ...item, preview: item.dirty !== true }
    const targetFamily = previewFamilyOfTabKey(
      key,
      catalog.groupedUi.screens,
      catalog.groupedUi.sidebarItems,
      catalog.sidebarViews,
    )
    const familyReplaceIdx = state.strip.tabs.findIndex(
      (t) =>
        t.fixed !== true &&
        t.preview === true &&
        t.dirty !== true &&
        !(targetFamily === 'agent' && (options?.dirtyStandbyTabKeys?.has(t.key) ?? false)) &&
        previewFamilyOfTabKey(
          t.key,
          catalog.groupedUi.screens,
          catalog.groupedUi.sidebarItems,
          catalog.sidebarViews,
        ) === targetFamily,
    )
    if (familyReplaceIdx !== -1) {
      replacedKey = state.strip.tabs[familyReplaceIdx]!.key
      nextStrip = replaceTabAtIndexInPlace(state.strip, familyReplaceIdx, newPreviewItem)
    } else {
      nextStrip = insertTabAfterActiveWithoutReplacingPreview(state.strip, newPreviewItem)
    }
  } else {
    nextStrip = openTab(state.strip, item, { mode })
  }

  const nextTargets: Record<string, ResolvedTarget> = { ...state.targetByKey, [key]: target }
  if (replacedKey !== null && replacedKey !== key) {
    delete nextTargets[replacedKey]
    nextSuppressed = nextSuppressed.filter((k) => k !== replacedKey)
  }

  return finalizeControllerState(
    state,
    refreshAllTabMetadata(nextStrip, catalog, state.persistedLabels, options?.dynamicMetaByKey),
    nextTargets,
    state.persistedLabels,
    nextBaselines,
    nextSuppressed,
    state.recentlyClosed.filter((entry) => entry.key !== key),
    catalogHasFallbackProfile(catalog),
  )
}

export function reconcileWorkspaceTabsCatalog(
  state: WorkspaceTabsControllerState,
  catalog: WorkspaceTabsCatalog,
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>,
  softPrune?: WorkspaceTabSoftPruneContext,
): WorkspaceTabsControllerState {
  const hasFallbackProfile = catalogHasFallbackProfile(catalog)
  if (state.strip.tabs.length === 0) {
    if (state.recentlyClosed.length === 0) return state
    const prunedClosed = pruneClosedTabEntries(state.recentlyClosed, catalog, undefined, softPrune)
    return sameClosedTabs(state.recentlyClosed, prunedClosed)
      ? state
      : { ...state, recentlyClosed: prunedClosed }
  }

  // `state` is already keyed against `catalog.groupedUi.screens`: callers run `rekeyPreCatalogScreenTabs`
  // first so the rekeyed map migrates their per-tab side tables in the same transition.
  const validKeys = new Set(
    state.strip.tabs
      .filter(
        (tab) =>
          !isWorkspaceTabKeyPruned(tab.key, catalog) &&
          !isWorkspaceTabKeySoftPruned(tab.key, catalog, softPrune, { isTabDirty: tab.dirty === true }),
      )
      .map((tab) => tab.key),
  )
  const prunedClosed = pruneClosedTabEntries(state.recentlyClosed, catalog, validKeys, softPrune)

  const soleFixedPruned =
    state.strip.tabs.length === 1 &&
    state.strip.tabs[0]!.fixed === true &&
    !validKeys.has(state.strip.tabs[0]!.key)
  let nextStrip = soleFixedPruned ? EMPTY_STRIP : pruneTabs(state.strip, validKeys, { keepDirty: false })
  if (nextStrip.tabs.length === 0) {
    return finalizeControllerState(state, EMPTY_STRIP, {}, {}, {}, [], prunedClosed, hasFallbackProfile)
  }

  const nextBaselines: Record<number, ConversationActivityBaseline> = { ...state.conversationBaselines }
  const nextPersistedLabels: Record<string, string> = { ...state.persistedLabels }
  let nextSuppressed = state.suppressedAutoPinKeys

  for (const tab of nextStrip.tabs) {
    if (tab.key.startsWith('c/')) {
      const id = parsePositiveConversationId(tab.key.slice(2))
      const conv = id !== null ? catalog.conversations.find((c) => c.id === id) : undefined
      if (conv !== undefined && id !== null) {
        delete nextPersistedLabels[tab.key]
        const prevBaseline = nextBaselines[id]
        const turnAdvanced =
          prevBaseline !== undefined &&
          (conv.completionSeq > prevBaseline.completionSeq || conv.updatedAt > prevBaseline.updatedAt)
        if (turnAdvanced && nextSuppressed.includes(tab.key)) {
          nextSuppressed = nextSuppressed.filter((k) => k !== tab.key)
        }
        if (tab.preview === true && !nextSuppressed.includes(tab.key) && shouldAutoPinConversation(conv, prevBaseline)) {
          nextStrip = pinTab(nextStrip, tab.key)
        }
        if (
          prevBaseline === undefined ||
          prevBaseline.completionSeq !== conv.completionSeq ||
          prevBaseline.updatedAt !== conv.updatedAt
        ) {
          nextBaselines[id] = { completionSeq: conv.completionSeq, updatedAt: conv.updatedAt }
        }
      }
    } else if (tab.key.startsWith('screen:')) {
      const parsed = parseScreenTabKey(tab.key)
      if (
        parsed !== null &&
        !hasParams(parsed.params) &&
        Object.hasOwn(nextPersistedLabels, tab.key) &&
        findScreenEntry(catalog.groupedUi.screens, parsed.pluginId, parsed.screenId) !== undefined
      ) {
        delete nextPersistedLabels[tab.key]
      }
    }
  }

  return finalizeControllerState(
    state,
    refreshAllTabMetadata(nextStrip, catalog, nextPersistedLabels, dynamicMetaByKey),
    state.targetByKey,
    nextPersistedLabels,
    nextBaselines,
    nextSuppressed,
    prunedClosed,
    hasFallbackProfile,
  )
}

export function applyWorkspaceTabDynamicMeta(
  state: WorkspaceTabsControllerState,
  key: string,
  meta: ScreenTabMetaUpdate | null,
  catalog: WorkspaceTabsCatalog,
): WorkspaceTabsControllerState {
  if (!state.strip.tabs.some((tab) => tab.key === key)) return state
  const nextPersistedLabels: Record<string, string> = { ...state.persistedLabels }
  const dynamicTitle = meta?.title?.trim()
  if (dynamicTitle !== undefined && dynamicTitle !== '') nextPersistedLabels[key] = dynamicTitle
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
  return finalizeControllerState(
    state,
    nextStrip,
    state.targetByKey,
    nextPersistedLabels,
    state.conversationBaselines,
    meta?.dirty === true ? state.suppressedAutoPinKeys.filter((k) => k !== key) : state.suppressedAutoPinKeys,
    state.recentlyClosed,
    catalogHasFallbackProfile(catalog),
  )
}

export function pinWorkspaceTab(
  state: WorkspaceTabsControllerState,
  key: string,
): WorkspaceTabsControllerState {
  const preserveSoleFixed = state.strip.tabs.length === 1 && state.strip.tabs[0]!.fixed === true
  return finalizeControllerState(
    state,
    pinTab(state.strip, key),
    state.targetByKey,
    state.persistedLabels,
    state.conversationBaselines,
    state.suppressedAutoPinKeys.filter((k) => k !== key),
    state.recentlyClosed,
    !preserveSoleFixed,
  )
}

export function reorderWorkspaceTab(
  state: WorkspaceTabsControllerState,
  fromKey: string,
  toIndex: number,
): WorkspaceTabsControllerState {
  const nextStrip = reorderTab(state.strip, fromKey, toIndex)
  return nextStrip === state.strip ? state : { ...state, strip: nextStrip }
}

export function activateWorkspaceTab(
  state: WorkspaceTabsControllerState,
  key: string,
  catalog: WorkspaceTabsCatalog,
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>,
): WorkspaceTabsControllerState {
  const activated = activateTab(state.strip, key)
  if (activated === state.strip) return state
  return finalizeControllerState(
    state,
    refreshAllTabMetadata(activated, catalog, state.persistedLabels, dynamicMetaByKey),
    state.targetByKey,
    state.persistedLabels,
    state.conversationBaselines,
    state.suppressedAutoPinKeys,
    state.recentlyClosed,
    catalogHasFallbackProfile(catalog),
  )
}

export function closeWorkspaceTabSet(
  state: WorkspaceTabsControllerState,
  keysToClose: ReadonlySet<string>,
  catalog: WorkspaceTabsCatalog,
  rightByKey?: ReadonlyMap<string, RememberedTabRightStage>,
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>,
  fallbackActiveKey?: string,
): WorkspaceTabsControllerState {
  if (keysToClose.size === 0 || state.strip.tabs.length === 0) return state
  const keepKeys = new Set(
    state.strip.tabs
      .filter((tab) => tab.fixed === true || !keysToClose.has(tab.key))
      .map((tab) => tab.key),
  )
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
    return finalizeControllerState(state, EMPTY_STRIP, {}, {}, {}, [], nextClosed, hasFallbackProfile)
  }
  return finalizeControllerState(
    state,
    refreshAllTabMetadata(nextStrip, catalog, state.persistedLabels, dynamicMetaByKey),
    state.targetByKey,
    state.persistedLabels,
    state.conversationBaselines,
    state.suppressedAutoPinKeys,
    nextClosed,
    hasFallbackProfile,
  )
}

/**
 * Detach a single workspace tab from the primary strip WITHOUT recording it in `recentlyClosed`
 * (used when transferring a tab from primary into the right split stage so it stays open, not closed).
 */
export function detachWorkspaceTab(
  state: WorkspaceTabsControllerState,
  key: string,
  catalog: WorkspaceTabsCatalog,
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>,
): WorkspaceTabsControllerState {
  if (state.strip.tabs.length === 0) return state
  const keepKeys = new Set(
    state.strip.tabs
      .filter((tab) => tab.fixed === true || tab.key !== key)
      .map((tab) => tab.key),
  )
  if (keepKeys.size === state.strip.tabs.length) return state
  const nextStrip = pruneTabs(state.strip, keepKeys, { keepDirty: false })
  if (nextStrip === state.strip) return state
  const hasFallbackProfile = catalogHasFallbackProfile(catalog)
  if (nextStrip.tabs.length === 0) {
    return finalizeControllerState(state, EMPTY_STRIP, {}, {}, {}, [], state.recentlyClosed, hasFallbackProfile)
  }
  return finalizeControllerState(
    state,
    refreshAllTabMetadata(nextStrip, catalog, state.persistedLabels, dynamicMetaByKey),
    state.targetByKey,
    state.persistedLabels,
    state.conversationBaselines,
    state.suppressedAutoPinKeys,
    state.recentlyClosed,
    hasFallbackProfile,
  )
}

export function reopenClosedWorkspaceTab(
  state: WorkspaceTabsControllerState,
  catalog: WorkspaceTabsCatalog,
  key?: string,
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>,
): { state: WorkspaceTabsControllerState; reopened: ClosedWorkspaceTabEntry | null } {
  const openKeys = new Set(state.strip.tabs.map((t) => t.key))
  const foundIdx = state.recentlyClosed.findIndex(
    (entry) =>
      (key === undefined || entry.key === key) &&
      !openKeys.has(entry.key) &&
      !isWorkspaceTabKeyPruned(entry.key, catalog),
  )
  if (foundIdx === -1) return { state, reopened: null }
  const reopened = state.recentlyClosed[foundIdx]!
  const sourceRemaining =
    key !== undefined
      ? state.recentlyClosed.filter((_, idx) => idx !== foundIdx)
      : state.recentlyClosed.slice(foundIdx + 1)
  const remainingClosed = sourceRemaining.filter(
    (entry) => !openKeys.has(entry.key) && entry.key !== reopened.key && !isWorkspaceTabKeyPruned(entry.key, catalog),
  )
  const trimmedLabel = reopened.label.trim()
  const baseState: WorkspaceTabsControllerState = {
    ...state,
    persistedLabels:
      trimmedLabel !== '' ? { ...state.persistedLabels, [reopened.key]: trimmedLabel } : state.persistedLabels,
    recentlyClosed: remainingClosed,
  }
  return {
    state: syncWorkspacePrimaryTarget(baseState, reopened.target, catalog, {
      mode: 'pinned',
      dynamicMetaByKey,
    }),
    reopened,
  }
}

export function reopenLastClosedWorkspaceTab(
  state: WorkspaceTabsControllerState,
  catalog: WorkspaceTabsCatalog,
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>,
): { state: WorkspaceTabsControllerState; reopened: ClosedWorkspaceTabEntry | null } {
  return reopenClosedWorkspaceTab(state, catalog, undefined, dynamicMetaByKey)
}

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
      conversationBaselines[conv.id] = { completionSeq: conv.completionSeq, updatedAt: conv.updatedAt }
    }
  }
  return {
    strip: { tabs: [item], activeKey: key, mru: isFixed ? [] : [key] },
    targetByKey: { [key]: target },
    persistedLabels: {},
    conversationBaselines,
    suppressedAutoPinKeys: isFixed ? [] : [key],
    recentlyClosed: (options?.recentlyClosed ?? [])
      .filter((entry) => entry.key !== key && isPersistableWorkspaceTabKey(entry.key))
      .slice(0, MAX_RECENTLY_CLOSED_WORKSPACE_TABS),
  }
}

export function shouldShowWorkspaceTabBar(
  state: WorkspaceTabsControllerState,
  options: { isMobileViewport: boolean; homeLandingPending: boolean; rightMaximized?: boolean },
): boolean {
  return !options.isMobileViewport && !options.homeLandingPending && options.rightMaximized !== true && state.strip.tabs.length > 0
}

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

export function buildWorkspaceTabMruKeys(strip: TabStripState): string[] {
  const openKeys = new Set(strip.tabs.map((tab) => tab.key))
  const ordered: string[] = []
  const seen = new Set<string>()
  for (const key of [strip.activeKey, ...strip.mru]) {
    if (key !== '' && openKeys.has(key) && !seen.has(key)) {
      seen.add(key)
      ordered.push(key)
    }
  }
  return ordered
}

function resolveScreenTabSubtitleParts(
  key: string,
  catalog: WorkspaceTabsCatalog,
): { matched: QualifiedUiSpec<ScreenSpec> | undefined; screenLabel: string; parentDir: string | undefined } | null {
  const parsed = parseScreenTabKey(key)
  if (parsed === null || !hasParams(parsed.params)) return null
  const matched = findScreenEntry(catalog.groupedUi.screens, parsed.pluginId, parsed.screenId)
  const screenLabel = matched !== undefined ? resolveLocalizedText(matched.spec.label, catalog.locale).trim() : ''
  const titleParam = matched?.spec.workspaceTabs?.titleParam
  const rawPath = titleParam !== undefined ? parsed.params?.[titleParam] : undefined
  const parentDir = rawPath !== undefined ? extractScreenTitleParamParentDir(rawPath) : undefined
  return { matched, screenLabel, parentDir }
}

export function resolveWorkspaceTabSubtitle(
  key: string,
  catalog: WorkspaceTabsCatalog,
): string | undefined {
  if (key.startsWith('c/')) {
    const id = parsePositiveConversationId(key.slice(2))
    const conv = id !== null ? catalog.conversations.find((c) => c.id === id) : undefined
    if (conv === undefined) return undefined
    return resolveAgentProfileLabel(conv.profileId, catalog).trim() || undefined
  }
  if (key.startsWith('screen:')) {
    const parts = resolveScreenTabSubtitleParts(key, catalog)
    if (parts === null) return undefined
    if (parts.parentDir !== undefined && parts.screenLabel !== '') return `${parts.screenLabel} · ${parts.parentDir}`
    return parts.parentDir ?? (parts.screenLabel || undefined)
  }
  return undefined
}

export function resolveWorkspaceTabGroupedSubtitle(
  key: string,
  catalog: WorkspaceTabsCatalog,
): string | undefined {
  if (key.startsWith('screen:')) {
    const parts = resolveScreenTabSubtitleParts(key, catalog)
    if (parts?.matched?.spec.workspaceTabs !== undefined) return parts.parentDir
  }
  return resolveWorkspaceTabSubtitle(key, catalog)
}

export function resolveWorkspaceTabGroup(
  key: string,
  catalog: Pick<WorkspaceTabsCatalog, 'groupedUi' | 'locale' | 't'>,
): WorkspaceTabGroupDescriptor {
  if (key.startsWith('c/') || key.startsWith('agent:')) {
    return { id: 'conversations', label: catalog.t('shell.tabs.groupConversations'), icon: 'message-square' }
  }
  if (key.startsWith('settings:')) {
    return { id: 'settings', label: catalog.t('shell.tabs.groupSettings'), icon: 'settings' }
  }
  if (key.startsWith('screen:')) {
    const parsed = parseScreenTabKey(key)
    const matched = parsed !== null ? findScreenEntry(catalog.groupedUi.screens, parsed.pluginId, parsed.screenId) : undefined
    if (parsed !== null && matched?.spec.workspaceTabs !== undefined) {
      return {
        id: screenBaseKey(parsed.pluginId, parsed.screenId),
        label: resolveLocalizedText(matched.spec.label, catalog.locale).trim() || `${parsed.pluginId}/${parsed.screenId}`,
        icon: (matched.spec.icon?.trim() || 'layout-grid') as HelmxIconName,
        directoryTarget: { kind: 'screen', pluginId: parsed.pluginId, screenId: parsed.screenId },
      }
    }
  }
  return { id: 'views', label: catalog.t('shell.tabs.groupViews'), icon: 'layout-grid' }
}

function resolveWorkspaceTabGroupOrder(
  groupId: string,
  screenOrderById: ReadonlyMap<string, number>,
): { categoryRank: number; subRank: number } {
  if (groupId === 'conversations') return { categoryRank: 0, subRank: 0 }
  if (groupId === 'views') return { categoryRank: 2, subRank: 0 }
  if (groupId === 'settings') return { categoryRank: 3, subRank: 0 }
  return {
    categoryRank: 1,
    subRank: screenOrderById.get(groupId) ?? Number.MAX_SAFE_INTEGER,
  }
}

export function buildWorkspaceTabGroups(
  tabs: ReadonlyArray<TabStripItem>,
  catalog: Pick<WorkspaceTabsCatalog, 'groupedUi' | 'locale' | 't'>,
): WorkspaceTabGroupBucket[] {
  if (tabs.length === 0) return []
  const screenOrderById = new Map<string, number>()
  catalog.groupedUi.screens.forEach((entry, index) => {
    const id = screenBaseKey(entry.pluginId, entry.spec.id)
    if (!screenOrderById.has(id)) screenOrderById.set(id, index)
  })

  const buckets = new Map<
    string,
    { bucket: WorkspaceTabGroupBucket; categoryRank: number; subRank: number }
  >()
  for (const tab of tabs) {
    const descriptor = resolveWorkspaceTabGroup(tab.key, catalog)
    const existing = buckets.get(descriptor.id)
    if (existing !== undefined) {
      existing.bucket.itemKeys.push(tab.key)
    } else {
      const { categoryRank, subRank } = resolveWorkspaceTabGroupOrder(descriptor.id, screenOrderById)
      buckets.set(descriptor.id, {
        bucket: { ...descriptor, itemKeys: [tab.key] },
        categoryRank,
        subRank,
      })
    }
  }

  return Array.from(buckets.values())
    .sort(
      (a, b) =>
        a.categoryRank - b.categoryRank ||
        a.subRank - b.subRank ||
        a.bucket.id.localeCompare(b.bucket.id),
    )
    .map((entry) => entry.bucket)
}
