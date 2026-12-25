import {
  resolveLocalizedText,
  type ConversationSummary,
  type HelmxLocale,
  type LocalizedText,
  type Profile,
  type ScreenSpec,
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
import type { WebMessageKey, WebMessageTranslator } from '../i18n/catalog.js'
import { isPluginSummaryActive, type PluginActivityLike } from '../lib/live-state.js'
import {
  activateRightStageTab,
  activeRightStageFrame,
  isDuplicateOfPrimaryTarget,
  isSameRememberedTabRightStage,
  parsePluginWorkbenchTab,
  pruneRightStageFrames,
  rightStageFrameKey,
  type RememberedTabRightStage,
  type RightStageFrame,
  type RightStageState,
} from '../lib/right-stage-model.js'
import { draftGroup } from '../lib/conversation-directory.js'
import { agentSlot, parseAgentSlot } from '../lib/target-path-model.js'
import { normalizeTabMru } from '../lib/tab-mru.js'
import { screenDocumentQuery } from '../lib/screen-document-key.js'
import {
  CENTER_TARGETS,
  isPrototypeParamKey,
  isSameResolvedTarget,
  parseScreenTargetQuery,
  resolveTargetString,
  withoutConversationEntryAnchor,
  type GroupedUiSpecs,
  type QualifiedUiSpec,
  type ResolvedTarget,
} from '../lib/types.js'
import { resolveConversationStatusLight, resolveConversationSubtreeBackground } from './background-activity-model.js'
import {
  collectEnabledPluginIds,
  isHumanSelectableProfile,
  isProfileVisible,
  type ConversationBackgroundIndex,
} from './conversation-status-model.js'
import { isEffectiveQuickEntry, screenKeyOf } from './rail-views-preference.js'
import {
  resolveScreenActivitySource,
  resolveScreenAggregateDocStatus,
  resolveScreenBadgeDocStatus,
  resolveScreenItemDocStatus,
  type ResolvedScreenActivitySource,
} from './screen-status-model.js'
import { isValidSplitGroupId } from '../lib/target-path-model.js'
import type { WorkspaceGroups } from '../lib/split-group-model.js'

export const MAX_PERSISTED_WORKSPACE_TABS = 64
export const MAX_RECENTLY_CLOSED_WORKSPACE_TABS = 10

type CenterTargetKind = (typeof CENTER_TARGETS)[number]
type ScreenEntries = ReadonlyArray<QualifiedUiSpec<ScreenSpec>>
type SidebarEntries = ReadonlyArray<QualifiedUiSpec<SidebarItemSpec>>

const VALID_SETTINGS_CENTERS: ReadonlySet<string> = new Set<string>(CENTER_TARGETS)
const CENTER_TAB_META: Record<CenterTargetKind, { icon: HelmxIconName; labelKey: WebMessageKey }> = {
  profiles: { icon: 'bot', labelKey: 'shell.center.profiles' },
  models: { icon: 'key', labelKey: 'shell.center.models' },
  skills: { icon: 'sparkles', labelKey: 'shell.center.skills' },
  nodes: { icon: 'network', labelKey: 'shell.center.nodes' },
  plugins: { icon: 'puzzle', labelKey: 'shell.center.plugins' },
}
const DEFAULT_ASSISTANT_LABEL: LocalizedText = { en: 'Personal Assistant', 'zh-CN': '个人助理' }
const EMPTY_STRIP: TabStripState = { tabs: [], activeKey: '', mru: [] }
const STATIC_GROUP_RANK: Record<string, number> = { conversations: 0, views: 2, settings: 3 }

export interface ConversationActivityBaseline {
  completionSeq: number
  updatedAt: number
}

export interface WorkspaceTabsCatalog {
  splitGroups?: WorkspaceGroups
  conversations: ReadonlyArray<ConversationSummary>
  conversationsLoaded: boolean
  background?: ConversationBackgroundIndex
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>
  pluginsLoaded: boolean
  groupedUi: Pick<GroupedUiSpecs, 'screens' | 'sidebarItems'> & Partial<Pick<GroupedUiSpecs, 'workbenchPanels'>>
  sidebarViews?: SidebarViewsPreference
  pluginDocs?: Readonly<Record<string, unknown>>
  viewedScreenTargets?: ReadonlyArray<Extract<ResolvedTarget, { kind: 'screen' }>>
  profiles: ReadonlyArray<Profile>
  profilesReady?: boolean
  locale: HelmxLocale
  t: WebMessageTranslator
}

export interface AuthoritativeScreenItems {
  readonly docKey: string
  readonly matchKey: string
  readonly ids: ReadonlySet<string>
}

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

export interface WorkspaceTabReplacement {
  /** An editor in a pane may have no tab in targetByKey. */
  readonly paneTarget?: Extract<ResolvedTarget, { kind: 'screen' }>
  readonly fromKey: string
  readonly toKey: string
  readonly seq: number
}

export interface WorkspaceTabsControllerState {
  strip: TabStripState
  targetByKey: Readonly<Record<string, ResolvedTarget>>
  persistedLabels: Readonly<Record<string, string>>
  conversationBaselines: Readonly<Record<number, ConversationActivityBaseline>>
  suppressedAutoPinKeys: ReadonlyArray<string>
  recentlyClosed: ReadonlyArray<ClosedWorkspaceTabEntry>
  lastReplacedTab?: WorkspaceTabReplacement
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

const hasParams = (p: Record<string, string> | undefined): boolean => p !== undefined && Object.keys(p).length > 0
const findScreenEntry = (screens: ScreenEntries | undefined, pluginId: string, screenId: string) =>
  screens?.find((e) => e.pluginId === pluginId && e.spec.id === screenId)
const eqSame = <T>(a: T, b: T): boolean => a === b
const sameArray = <T>(a: ReadonlyArray<T>, b: ReadonlyArray<T>, eq: (l: T, r: T) => boolean): boolean =>
  a === b || (a.length === b.length && a.every((x, i) => eq(x, b[i]!)))
const sameRecord = <V>(a: Readonly<Record<string, V>>, b: Readonly<Record<string, V>>, eq: (l: V, r: V) => boolean): boolean => {
  if (a === b) return true
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && eq(a[k]!, b[k]!))
}
const pickRecord = <V>(rec: Readonly<Record<string, V>>, keep: (k: string) => boolean): Record<string, V> => {
  const out: Record<string, V> = {}
  for (const [k, v] of Object.entries(rec)) if (keep(k)) out[k] = v
  return out
}
const remapRecordKeys = <V>(rec: Readonly<Record<string, V>>, rekeyed: ReadonlyMap<string, string>): Record<string, V> => {
  const out: Record<string, V> = {}
  for (const [raw, v] of Object.entries(rec)) {
    const mapped = rekeyed.get(raw) ?? raw
    if (!Object.hasOwn(out, mapped) || mapped === raw) out[mapped] = v
  }
  return out
}

function parsePositiveConversationId(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null
  const id = Number(raw)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

function isCleanIdentifierSegment(value: string): boolean {
  if (value === '' || value.trim() !== value || isPrototypeParamKey(value)) return false
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i)
    if (c <= 0x1f || c === 0x7f) return false
  }
  return true
}

function parseBaseScreenEntry(key: string, screens: ScreenEntries | undefined) {
  if (!screens || !key.startsWith('screen:')) return null
  const parsed = parseScreenTabKey(key)
  if (!parsed || hasParams(parsed.params)) return null
  const entry = findScreenEntry(screens, parsed.pluginId, parsed.screenId)
  return entry ? { parsed, entry } : null
}

export const rightStageFrameConversationId = (frame: RightStageFrame): number | undefined =>
  'conversationId' in frame ? frame.conversationId : undefined

export function pruneClosedEntryRight(
  entry: ClosedWorkspaceTabEntry,
  shouldPruneFrame: (frame: RightStageFrame) => boolean,
): ClosedWorkspaceTabEntry {
  if (!entry.right) return entry
  const stage = pruneRightStageFrames(entry.right.stage, shouldPruneFrame)
  if (stage === entry.right.stage) return entry
  if (stage.tabs.length === 0) return { key: entry.key, target: entry.target, label: entry.label }
  return { ...entry, right: { stage, collapsed: entry.right.collapsed, maximized: entry.right.collapsed ? false : entry.right.maximized } }
}

export function resolveLockedRightStageForTarget(
  stage: RightStageState,
  target: ResolvedTarget,
  screens?: WorkspaceTabsCatalog['groupedUi']['screens'],
): { kind: 'keep' } | { kind: 'switch'; stage: RightStageState } | { kind: 'all-duplicate' } {
  const active = activeRightStageFrame(stage)
  if (!active || !isDuplicateOfPrimaryTarget(active, target, screens)) return { kind: 'keep' }
  const fallback = stage.tabs.find((f) => !isDuplicateOfPrimaryTarget(f, target, screens))
  return fallback ? { kind: 'switch', stage: activateRightStageTab(stage, rightStageFrameKey(fallback)) } : { kind: 'all-duplicate' }
}

export function resolvePrimaryNewTopicProfileId(input: ResolvePrimaryNewTopicProfileInput): string | null {
  const enabled = collectEnabledPluginIds(input.plugins)
  const selectable = input.profiles.filter((p) => isHumanSelectableProfile(p, enabled))
  if (selectable.length === 0) return null
  const { primaryTarget } = input
  const preferredId =
    primaryTarget.kind === 'agent'
      ? primaryTarget.profileId
      : primaryTarget.kind === 'conversation'
        ? input.conversations.find((c) => c.id === primaryTarget.conversationId)?.profileId
        : undefined
  return preferredId && selectable.some((p) => p.id === preferredId) ? preferredId : selectable[0]!.id
}

export const screenBaseKey = (pluginId: string, screenId: string): `screen:${string}` => `screen:${pluginId}/${screenId}`

export function parseScreenTabKey(key: string): ParsedScreenTabKey | null {
  if (!key.startsWith('screen:')) return null
  const rest = key.slice(7)
  const qIdx = rest.indexOf('?')
  const pathPart = qIdx === -1 ? rest : rest.slice(0, qIdx)
  const sIdx = pathPart.lastIndexOf('/')
  if (sIdx <= 0 || sIdx >= pathPart.length - 1) return null
  const pluginId = pathPart.slice(0, sIdx)
  const screenId = pathPart.slice(sIdx + 1)
  if (!isCleanIdentifierSegment(pluginId) || !isCleanIdentifierSegment(screenId) || screenId.includes('/')) return null
  if (qIdx === -1) return { pluginId, screenId }
  const rawQuery = rest.slice(qIdx + 1)
  if (!rawQuery) return null
  const params = parseScreenTargetQuery(rawQuery)
  return params ? { pluginId, screenId, params } : null
}

export function extractScreenTitleParamBasename(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  const idx = trimmed.lastIndexOf('/')
  return idx === -1 ? trimmed : trimmed.slice(idx + 1)
}

export function extractScreenTitleParamParentDir(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/\/+$/, '')
  const idx = trimmed.lastIndexOf('/')
  const parent = idx > 0 ? trimmed.slice(0, idx).trim() : ''
  return parent || undefined
}

export const isSettingsTabKey = (key: string): boolean => key.startsWith('settings:') && VALID_SETTINGS_CENTERS.has(key.slice(9))
export const isMultiDocBaseTabKey = (key: string, screens?: ScreenEntries): boolean => parseBaseScreenEntry(key, screens)?.entry.spec.workspaceTabs !== undefined

export function isChildDocOfBaseTabKey(childKey: string, baseKey: string, screens?: ScreenEntries): boolean {
  const base = parseBaseScreenEntry(baseKey, screens)
  if (!base?.entry.spec.workspaceTabs || !childKey.startsWith('screen:')) return false
  const child = parseScreenTabKey(childKey)
  return child !== null && child.pluginId === base.parsed.pluginId && child.screenId === base.parsed.screenId && hasParams(child.params)
}

function isQuickEntryScreen(pluginId: string, screenId: string, sidebarItems?: SidebarEntries, sidebarViews?: SidebarViewsPreference): boolean {
  const sKey = screenKeyOf(pluginId, screenId)
  if (!sidebarItems?.length) return sidebarViews !== undefined && Object.hasOwn(sidebarViews.pinnedOverrides, sKey) && sidebarViews.pinnedOverrides[sKey] === true
  return sidebarItems.some((item) => {
    const resolved = item.spec.target ? resolveTargetString(item.spec.target, []) : null
    return resolved?.kind === 'screen' && resolved.pluginId === pluginId && resolved.screenId === screenId && isEffectiveQuickEntry(item, sKey, sidebarViews)
  })
}

export function isAutoReplaceableNavTarget(
  target: ResolvedTarget,
  screens?: ScreenEntries,
  sidebarItems?: SidebarEntries,
  sidebarViews?: SidebarViewsPreference,
): boolean {
  if (target.kind === 'agent' || VALID_SETTINGS_CENTERS.has(target.kind)) return true
  if (target.kind !== 'screen') return false
  const matched = findScreenEntry(screens, target.pluginId, target.screenId)
  if (!matched) return false
  const wsSpec = matched.spec.workspaceTabs
  return wsSpec ? screenDocumentQuery(target, wsSpec) === undefined : !isQuickEntryScreen(target.pluginId, target.screenId, sidebarItems, sidebarViews)
}

export function targetToWorkspaceTabKey(target: ResolvedTarget, screens?: ScreenEntries): string {
  switch (target.kind) {
    case 'conversation': return `c/${target.conversationId}`
    case 'agent': return `agent:${agentSlot(target)}`
    case 'overview': return 'overview'
    case 'group': return `group:${target.groupId}`
    case 'screen': {
      const base = screenBaseKey(target.pluginId, target.screenId)
      const query = screenDocumentQuery(target, findScreenEntry(screens, target.pluginId, target.screenId)?.spec.workspaceTabs)
      return query === undefined ? base : `${base}?${query}`
    }
    default: return `settings:${target.kind}`
  }
}

export const isPersistableWorkspaceTabKey = (key: string): boolean => !key.startsWith('agent:') && parseWorkspaceTabKeyToTarget(key) !== null

export function parseWorkspaceTabKeyToTarget(key: string): ResolvedTarget | null {
  if (isPrototypeParamKey(key)) return null
  if (key === 'overview') return { kind: 'overview' }
  if (key.startsWith('group:')) {
    const groupId = key.slice(6)
    return isValidSplitGroupId(groupId) ? { kind: 'group', groupId } : null
  }
  if (key.startsWith('c/')) {
    const id = parsePositiveConversationId(key.slice(2))
    return id !== null ? { kind: 'conversation', conversationId: id } : null
  }
  if (key.startsWith('agent:')) {
    const agent = parseAgentSlot(key.slice(6))
    return agent && isCleanIdentifierSegment(agent.profileId) && targetToWorkspaceTabKey(agent) === key ? agent : null
  }
  if (key.startsWith('screen:')) {
    const parsed = parseScreenTabKey(key)
    return parsed ? { kind: 'screen', pluginId: parsed.pluginId, screenId: parsed.screenId, ...(parsed.params ? { params: parsed.params } : {}) } : null
  }
  return isSettingsTabKey(key) ? { kind: key.slice(9) as CenterTargetKind } : null
}

export const resolveWorkspaceTabTarget = (state: WorkspaceTabsControllerState, key: string): ResolvedTarget | null =>
  Object.hasOwn(state.targetByKey, key) ? state.targetByKey[key]! : parseWorkspaceTabKeyToTarget(key)

export function resolveConversationTabStatus(
  conv: Pick<ConversationSummary, 'id' | 'status' | 'pendingAskCount' | 'unread' | 'doing' | 'lastError' | 'contextUsage'> | undefined,
  isActive: boolean,
  background?: ConversationBackgroundIndex,
  conversations?: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId'>>,
  t?: WebMessageTranslator,
): ConversationTabStatus {
  if (!conv) return {}
  const resolved = resolveConversationStatusLight({
    conv,
    background: resolveConversationSubtreeBackground(conv.id, background, conversations),
    showDone: conv.unread === true && !isActive,
    t,
  })
  return resolved.tone === null ? {} : { statusTone: resolved.tone, ...(resolved.tooltip ? { statusLabel: resolved.tooltip } : {}) }
}

export const isConversationActivelyEngaged = (conv: Pick<ConversationSummary, 'status' | 'pendingAskCount'> | undefined): boolean =>
  conv !== undefined && (conv.status === 'working' || conv.status === 'blocked' || conv.pendingAskCount > 0)

export function shouldAutoPinConversation(
  conv: Pick<ConversationSummary, 'status' | 'pendingAskCount' | 'completionSeq' | 'updatedAt'> | undefined,
  baseline?: ConversationActivityBaseline,
): boolean {
  if (!conv) return false
  return isConversationActivelyEngaged(conv) || (baseline !== undefined && (conv.completionSeq > baseline.completionSeq || conv.updatedAt > baseline.updatedAt))
}

function resolveAgentProfileLabel(profileId: string, catalog: WorkspaceTabsCatalog): string {
  for (const item of catalog.groupedUi.sidebarItems) {
    if (item.spec.target === `conversation:profile:${profileId}`) {
      const text = resolveLocalizedText(item.spec.label, catalog.locale).trim()
      if (text) return text
    }
  }
  const profile = catalog.profiles.find((p) => p.id === profileId)
  if (profileId === 'assistant' && (!profile?.name || profile.name === 'Personal Assistant')) {
    return resolveLocalizedText(DEFAULT_ASSISTANT_LABEL, catalog.locale)
  }
  return profile?.name?.trim() || profileId
}

function findSidebarBadgeForScreen(pluginId: string, screenId: string, sidebarItems: SidebarEntries): { pluginId: string; badge: SidebarItemBadgeSpec } | undefined {
  const baseCoord = screenBaseKey(pluginId, screenId)
  for (const item of sidebarItems) {
    if (!item.spec.badge || !item.spec.target) continue
    if (item.spec.target === baseCoord) return { pluginId: item.pluginId, badge: item.spec.badge }
    const parsed = parseScreenTabKey(item.spec.target)
    if (parsed?.pluginId === pluginId && parsed.screenId === screenId && !hasParams(parsed.params)) {
      return { pluginId: item.pluginId, badge: item.spec.badge }
    }
  }
  return undefined
}

export function collectScreenItemStatusDocKeys(screens: ScreenEntries, sidebarItems: SidebarEntries = []): Set<string> {
  const keys = new Set<string>()
  for (const e of screens) {
    const src = resolveScreenActivitySource(e.spec)
    if (src) keys.add(`${e.pluginId}/${src.doc}`)
  }
  for (const item of sidebarItems) {
    if (item.spec.conversationGroups) keys.add(`${item.pluginId}/${item.spec.conversationGroups.doc}`)
    if (item.spec.badge?.doc && item.spec.target?.startsWith('screen:')) keys.add(`${item.pluginId}/${item.spec.badge.doc}`)
  }
  return keys
}

export function collectAuthoritativeScreenItemIds(
  screens: ScreenEntries,
  pluginDocs: Readonly<Record<string, unknown>> | undefined,
): Map<string, AuthoritativeScreenItems> {
  const result = new Map<string, AuthoritativeScreenItems>()
  if (!pluginDocs) return result
  for (const entry of screens) {
    const wsSpec = entry.spec.workspaceTabs
    const itemStatus = wsSpec?.itemStatus
    if (!wsSpec || itemStatus?.pruneMissing !== true || !itemStatus.doc) continue
    const docKey = `${entry.pluginId}/${itemStatus.doc}`
    const rawDoc = Object.hasOwn(pluginDocs, docKey) ? pluginDocs[docKey] : undefined
    if (!rawDoc || typeof rawDoc !== 'object' || Array.isArray(rawDoc)) continue
    const rawItems = (rawDoc as Record<string, unknown>)[itemStatus.itemsField ?? 'items']
    const matchKey = itemStatus.keyParam ?? wsSpec.keyParams[0]
    if (!Array.isArray(rawItems) || !matchKey) continue
    const ids = new Set<string>()
    for (const item of rawItems) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rawId = (item as Record<string, unknown>)['id']
      if (typeof rawId === 'string' && rawId !== '') ids.add(rawId)
      else if (typeof rawId === 'number') ids.add(String(rawId))
    }
    result.set(`${entry.pluginId}/${entry.spec.id}`, { docKey, matchKey, ids })
  }
  return result
}

export function collectMissingWorkspaceTabStatusDocs(
  tabs: ReadonlyArray<TabStripItem>,
  screens: ScreenEntries,
  pluginDocs: Readonly<Record<string, unknown>> | undefined,
  sidebarItems: SidebarEntries = [],
  extraKeys?: Iterable<string>,
): Array<{ pluginId: string; doc: string }> {
  const sourceByCoord = new Map<string, { pluginId: string; doc: string }>()
  for (const e of screens) {
    const src = resolveScreenActivitySource(e.spec)
    if (src) sourceByCoord.set(`${e.pluginId}/${e.spec.id}`, { pluginId: e.pluginId, doc: src.doc })
  }
  const seen = new Set<string>()
  const missing: Array<{ pluginId: string; doc: string }> = []
  const considerDoc = (pluginId: string, doc: string): void => {
    const docKey = `${pluginId}/${doc}`
    if (seen.has(docKey)) return
    seen.add(docKey)
    if (!pluginDocs || !Object.hasOwn(pluginDocs, docKey)) missing.push({ pluginId, doc })
  }
  const considerKey = (key: string, includeBadge: boolean): void => {
    if (key.startsWith('agent:')) {
      const scope = parseAgentSlot(key.slice(6))?.draftScope
      if (scope) for (const { pluginId, spec } of sidebarItems) {
        if (pluginId === scope.pluginId && spec.conversationGroups) considerDoc(pluginId, spec.conversationGroups.doc)
      }
      return
    }
    const parsed = parseScreenTabKey(key)
    if (!parsed) return
    const matched = sourceByCoord.get(`${parsed.pluginId}/${parsed.screenId}`)
    if (matched) considerDoc(matched.pluginId, matched.doc)
    else if (includeBadge && !hasParams(parsed.params) && sidebarItems.length > 0) {
      const badgeRef = findSidebarBadgeForScreen(parsed.pluginId, parsed.screenId, sidebarItems)
      if (badgeRef) considerDoc(badgeRef.pluginId, badgeRef.badge.doc)
    }
  }
  for (const tab of tabs) considerKey(tab.key, true)
  for (const key of extraKeys ?? []) considerKey(key, false)
  return missing
}

export function hasPersistedWorkspaceTabsChanged(prev: WorkspaceTabsControllerState, next: WorkspaceTabsControllerState): boolean {
  if (prev === next) return false
  return (
    prev.strip.activeKey !== next.strip.activeKey ||
    prev.recentlyClosed !== next.recentlyClosed ||
    prev.persistedLabels !== next.persistedLabels ||
    prev.targetByKey !== next.targetByKey ||
    !sameArray(prev.strip.mru, next.strip.mru, eqSame) ||
    !sameArray(prev.strip.tabs, next.strip.tabs, (a, b) => a.key === b.key && a.label === b.label && a.preview === b.preview && a.fixed === b.fixed)
  )
}

function collectDirectoryExcludedItemIds(
  pluginId: string,
  screenId: string,
  source: ResolvedScreenActivitySource,
  activeKey: string | undefined,
  viewedScreenTargets: ReadonlyArray<Extract<ResolvedTarget, { kind: 'screen' }>> | undefined,
): Set<string> {
  const excluded = new Set<string>()
  const matchKey = source.itemParam
  if (!matchKey) return excluded
  const sources = [...(activeKey !== undefined ? [parseScreenTabKey(activeKey)] : []), ...(viewedScreenTargets ?? [])]
  for (const src of sources) {
    if (src?.pluginId !== pluginId || src.screenId !== screenId) continue
    if (source.kind === 'activity' && source.defaultParams && !Object.entries(source.defaultParams).every(([k, v]) => src.params?.[k] === v)) continue
    const itemId = src.params?.[matchKey]
    if (typeof itemId === 'string' && itemId !== '') excluded.add(itemId)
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
    const fallback = catalog.t('conv.labelWithId', { id })
    const label = conv ? conv.title.trim() || fallback : persistedLabel?.trim() || fallback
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
    const agent = parseAgentSlot(key.slice(6))
    const topic = catalog.t('shell.tabs.newTopicWithProfile', { profile: resolveAgentProfileLabel(agent?.profileId ?? key, catalog) })
    const scope = agent?.draftScope
    const group = scope && draftGroup(scope, catalog.groupedUi.sidebarItems, key => catalog.pluginDocs?.[key])
    const label = group ? `${group.label} · ${topic}` : topic
    return { key, label, icon: 'plus', title: label }
  }
  if (key.startsWith('group:')) {
    const group = catalog.splitGroups?.[key.slice(6)]
    const label = group?.title || persistedLabel || key
    const count = group?.panes.length
    const subtitle = count === undefined ? undefined : resolveLocalizedText({ en: `${count} ${count === 1 ? 'member' : 'members'}`, 'zh-CN': `${count} 个成员` }, catalog.locale)
    return { key, label, icon: 'folder', title: label, ...(subtitle ? { subtitle } : {}) }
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
    const trimmedPersisted = persistedLabel?.trim() || ''
    const rawTitle = isDocTab && wsSpec?.titleParam ? parsed?.params?.[wsSpec.titleParam] : undefined
    const screenLabel = matched ? resolveLocalizedText(matched.spec.label, catalog.locale).trim() : ''
    const activitySource = matched ? resolveScreenActivitySource(matched.spec) : null
    const docStatus = isDocTab
      ? resolveScreenItemDocStatus(pluginId, wsSpec, parsed?.params, catalog.pluginDocs, catalog.locale, isActive)
      : activitySource
        ? resolveScreenAggregateDocStatus(pluginId, activitySource, catalog.pluginDocs, catalog.locale, {
            excludedItemIds: collectDirectoryExcludedItemIds(pluginId, screenId, activitySource, activeKey, catalog.viewedScreenTargets),
            suppressDone: isActive,
          })
        : (() => {
            const badgeRef = findSidebarBadgeForScreen(pluginId, screenId, catalog.groupedUi.sidebarItems)
            return badgeRef
              ? resolveScreenBadgeDocStatus(badgeRef.pluginId, badgeRef.badge, catalog.pluginDocs, catalog.locale, { suppressDone: isActive })
              : { hasDoc: false as const }
          })()
    const fallbackCoord = `${pluginId}/${screenId}`
    const label =
      dynamicMeta?.title?.trim() ||
      (isDocTab
        ? trimmedPersisted || docStatus.itemTitle || (rawTitle ? extractScreenTitleParamBasename(rawTitle) : '') || screenLabel || fallbackCoord
        : screenLabel || trimmedPersisted || fallbackCoord)
    const icon = (dynamicMeta?.icon ?? ((isDocTab ? wsSpec?.itemIcon?.trim() : undefined) || undefined) ?? (matched?.spec.icon?.trim() || 'layout-grid')) as HelmxIconName
    const statusTone = docStatus.hasDoc ? docStatus.statusTone : dynamicMeta?.statusTone ?? undefined
    const rawStatusLabel = docStatus.hasDoc ? (docStatus.statusLabel ?? '') : (dynamicMeta?.statusLabel?.trim() || '')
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
    const meta = CENTER_TAB_META[key.slice(9) as CenterTargetKind]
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
  if (plugin) {
    if (!isPluginSummaryActive(plugin)) return true
    const pluginSpecs = specs.filter((s) => s.pluginId === pluginId)
    return pluginSpecs.length > 0 && !pluginSpecs.some((s) => s.spec.id === specId)
  }
  return !specs.some((s) => s.pluginId === pluginId && s.spec.id === specId) && catalog.pluginsLoaded
}

const isConversationPruned = (id: number, catalog: WorkspaceTabsCatalog): boolean =>
  catalog.conversationsLoaded && !catalog.conversations.some((c) => c.id === id)

export function isWorkspaceTabKeyPruned(key: string, catalog: WorkspaceTabsCatalog): boolean {
  if (key.startsWith('group:')) return !Object.hasOwn(catalog.splitGroups ?? {}, key.slice(6))
  if (key.startsWith('c/')) {
    const id = parsePositiveConversationId(key.slice(2))
    return id === null || isConversationPruned(id, catalog)
  }
  if (key.startsWith('screen:')) {
    const parsed = parseScreenTabKey(key)
    return !parsed || isPluginContributionPruned(parsed.pluginId, parsed.screenId, catalog.groupedUi.screens, catalog)
  }
  if (key.startsWith('agent:')) {
    const profileId = parseAgentSlot(key.slice(6))?.profileId
    if (!profileId) return true
    if (catalog.pluginsLoaded && catalog.profiles.length > 0) {
      const profile = catalog.profiles.find((p) => p.id === profileId)
      if (profile && !isProfileVisible(profile, collectEnabledPluginIds(catalog.plugins))) return true
    }
    return false
  }
  return parseWorkspaceTabKeyToTarget(key) === null
}

export const isWorkspaceTargetPruned = (target: ResolvedTarget, catalog: WorkspaceTabsCatalog): boolean =>
  isWorkspaceTabKeyPruned(targetToWorkspaceTabKey(target, catalog.groupedUi.screens), catalog)

export function isPluginRightStageFramePruned(frame: RightStageFrame, catalog: WorkspaceTabsCatalog): boolean {
  if (frame.kind === 'workbench') {
    const pluginTab = parsePluginWorkbenchTab(frame.tab)
    return pluginTab !== null && isPluginContributionPruned(pluginTab.pluginId, pluginTab.panelId, catalog.groupedUi.workbenchPanels ?? [], catalog)
  }
  if (frame.kind === 'screen') return isWorkspaceTabKeyPruned(`screen:${frame.pluginId}/${frame.screenId}`, catalog)
  if (frame.kind === 'agent') return isWorkspaceTabKeyPruned(targetToWorkspaceTabKey(frame), catalog)
  return false
}

export function isWorkspaceTabKeySoftPruned(
  key: string,
  catalog: WorkspaceTabsCatalog,
  softPrune: WorkspaceTabSoftPruneContext | undefined,
  options?: { isClosedEntry?: boolean; isTabDirty?: boolean },
): boolean {
  if (!softPrune) return false
  const isClosed = options?.isClosedEntry === true
  if (!isClosed && (options?.isTabDirty === true || softPrune.dirtyKeys?.has(key) === true)) return false
  const isProtected = softPrune.protectedHydrationKeys?.has(key) === true
  if (key.startsWith('screen:')) {
    const parsed = parseScreenTabKey(key)
    if (!parsed || !hasParams(parsed.params)) return false
    const coord = `${parsed.pluginId}/${parsed.screenId}`
    const auth = softPrune.authoritativeScreenItems?.get(coord)
    const itemId = auth ? parsed.params?.[auth.matchKey] : undefined
    if (!auth || typeof itemId !== 'string' || !itemId || auth.ids.has(itemId)) return false
    return isClosed || softPrune.removedScreenItemIds?.get(coord)?.has(itemId) === true || (softPrune.hydratedScreenCoords?.has(coord) === true && !isProtected)
  }
  if (key.startsWith('agent:')) {
    const profileId = parseAgentSlot(key.slice(6))?.profileId
    if (!profileId || catalog.profilesReady !== true || catalog.profiles.some((p) => p.id === profileId)) return false
    return isClosed || softPrune.deletedProfileIds?.has(profileId) === true || (softPrune.hydratedProfiles === true && !isProtected)
  }
  return false
}

export function isRightStageFrameSoftPruned(
  frame: RightStageFrame,
  catalog: WorkspaceTabsCatalog,
  softPrune: WorkspaceTabSoftPruneContext | undefined,
  options?: { isClosedEntry?: boolean },
): boolean {
  if (!softPrune) return false
  if (frame.kind === 'screen') return isWorkspaceTabKeySoftPruned(targetToWorkspaceTabKey(frame, catalog.groupedUi.screens), catalog, softPrune, options)
  return frame.kind === 'agent' ? isWorkspaceTabKeySoftPruned(targetToWorkspaceTabKey(frame), catalog, softPrune, options) : false
}

export function isRightStageFramePruned(frame: RightStageFrame, catalog: WorkspaceTabsCatalog): boolean {
  const convId = rightStageFrameConversationId(frame)
  return (convId !== undefined && isConversationPruned(convId, catalog)) || isPluginRightStageFramePruned(frame, catalog)
}

export const createEmptyWorkspaceTabsState = (): WorkspaceTabsControllerState => ({
  strip: { tabs: [], activeKey: '', mru: [] },
  targetByKey: {},
  persistedLabels: {},
  conversationBaselines: {},
  suppressedAutoPinKeys: [],
  recentlyClosed: [],
})

const sameClosedTabs = (a: ReadonlyArray<ClosedWorkspaceTabEntry>, b: ReadonlyArray<ClosedWorkspaceTabEntry>): boolean =>
  sameArray(a, b, (l, r) => l.key === r.key && l.label === r.label && isSameResolvedTarget(l.target, r.target) && isSameRememberedTabRightStage(l.right, r.right))

function pruneClosedTabEntries(
  entries: ReadonlyArray<ClosedWorkspaceTabEntry>,
  catalog: WorkspaceTabsCatalog,
  openKeys?: ReadonlySet<string>,
  softPrune?: WorkspaceTabSoftPruneContext,
): ClosedWorkspaceTabEntry[] {
  const shouldPruneFrame = (f: RightStageFrame) => isRightStageFramePruned(f, catalog) || isRightStageFrameSoftPruned(f, catalog, softPrune, { isClosedEntry: true })
  const next: ClosedWorkspaceTabEntry[] = []
  for (const e of entries) {
    if (openKeys?.has(e.key) || isWorkspaceTabKeyPruned(e.key, catalog) || isWorkspaceTabKeySoftPruned(e.key, catalog, softPrune, { isClosedEntry: true })) continue
    if (e.target.kind === 'group') {
      const title = catalog.splitGroups?.[e.target.groupId]?.title
      next.push(title && title !== e.label ? { ...e, label: title } : e)
    } else {
      next.push(pruneClosedEntryRight(e, shouldPruneFrame))
    }
  }
  return next
}

function catalogHasFallbackProfile(catalog: WorkspaceTabsCatalog): boolean {
  if (!Array.isArray(catalog.profiles)) return false
  const enabled = collectEnabledPluginIds(Array.isArray(catalog.plugins) ? catalog.plugins : [])
  return catalog.profiles.some((p) => isHumanSelectableProfile(p, enabled))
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
    if (!target) continue
    const right = rightByKey?.get(tab.key)
    removed.push({ key: tab.key, target, label: tab.label, ...(right && right.stage.tabs.length > 0 ? { right } : {}) })
  }
  if (removed.length === 0) return [...state.recentlyClosed]
  const ordered = removed.slice().reverse()
  const activeIdx = ordered.findIndex((e) => e.key === state.strip.activeKey)
  if (activeIdx > 0) ordered.unshift(ordered.splice(activeIdx, 1)[0]!)
  const merged: ClosedWorkspaceTabEntry[] = []
  const seen = new Set<string>()
  for (const entry of [...ordered, ...state.recentlyClosed]) {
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
  const sole = strip.tabs[0]!
  const soleIsStandby = isSingle && sole.key.startsWith('agent:')
  const lockSole = soleIsStandby || (isSingle && !soleIsStandby && sole.fixed === true && !hasFallbackProfile)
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
  patch: Partial<Omit<WorkspaceTabsControllerState, 'strip'>>,
  hasFallbackProfile: boolean,
): WorkspaceTabsControllerState {
  const strip = normalizeSoleTabFixed(nextStrip, hasFallbackProfile)
  const openKeys = new Set(strip.tabs.map((t) => t.key))
  const openConvIds = new Set<number>()
  for (const key of openKeys) {
    if (key.startsWith('c/')) {
      const id = parsePositiveConversationId(key.slice(2))
      if (id !== null) openConvIds.add(id)
    }
  }
  const nextTargets = pickRecord(patch.targetByKey ?? prev.targetByKey, (k) => openKeys.has(k))
  for (const tab of strip.tabs) {
    if (!Object.hasOwn(nextTargets, tab.key)) {
      const parsed = parseWorkspaceTabKeyToTarget(tab.key)
      if (parsed) nextTargets[tab.key] = parsed
    }
  }
  const nextLabels = pickRecord(patch.persistedLabels ?? prev.persistedLabels, (k) => openKeys.has(k))
  const nextBaselines = pickRecord(
    (patch.conversationBaselines ?? prev.conversationBaselines) as Readonly<Record<string, ConversationActivityBaseline>>,
    (rawId) => openConvIds.has(Number(rawId)),
  ) as Record<number, ConversationActivityBaseline>
  const nextSuppressed = (patch.suppressedAutoPinKeys ?? prev.suppressedAutoPinKeys).filter((k) =>
    strip.tabs.some((t) => t.key === k && t.preview === true),
  )
  const nextClosed = (patch.recentlyClosed ?? prev.recentlyClosed)
    .filter((e) => !openKeys.has(e.key) && isPersistableWorkspaceTabKey(e.key))
    .slice(0, MAX_RECENTLY_CLOSED_WORKSPACE_TABS)

  const targetByKey = sameRecord(prev.targetByKey, nextTargets, isSameResolvedTarget) ? prev.targetByKey : nextTargets
  const persistedLabels = sameRecord(prev.persistedLabels, nextLabels, eqSame) ? prev.persistedLabels : nextLabels
  const conversationBaselines = sameRecord(
    prev.conversationBaselines as Readonly<Record<string, ConversationActivityBaseline>>,
    nextBaselines as Readonly<Record<string, ConversationActivityBaseline>>,
    (a, b) => a.completionSeq === b.completionSeq && a.updatedAt === b.updatedAt,
  )
    ? prev.conversationBaselines
    : nextBaselines
  const suppressedAutoPinKeys = sameArray(prev.suppressedAutoPinKeys, nextSuppressed, eqSame) ? prev.suppressedAutoPinKeys : nextSuppressed
  const recentlyClosed = sameClosedTabs(prev.recentlyClosed, nextClosed) ? prev.recentlyClosed : nextClosed
  const lastReplacedTab = patch.lastReplacedTab !== undefined ? patch.lastReplacedTab : prev.lastReplacedTab

  return prev.strip === strip &&
    targetByKey === prev.targetByKey &&
    persistedLabels === prev.persistedLabels &&
    conversationBaselines === prev.conversationBaselines &&
    suppressedAutoPinKeys === prev.suppressedAutoPinKeys &&
    recentlyClosed === prev.recentlyClosed &&
    lastReplacedTab === prev.lastReplacedTab
    ? prev
    : {
        strip,
        targetByKey,
        persistedLabels,
        conversationBaselines,
        suppressedAutoPinKeys,
        recentlyClosed,
        ...(lastReplacedTab !== undefined ? { lastReplacedTab } : {}),
      }
}

function resolveTargetOpenMode(
  state: WorkspaceTabsControllerState,
  key: string,
  target: ResolvedTarget,
  catalog: WorkspaceTabsCatalog,
  options?: { mode?: 'preview' | 'pinned'; dirtyStandbyTabKeys?: ReadonlySet<string> },
) {
  let mode: 'preview' | 'pinned' =
    target.kind === 'group' ? 'pinned' : options?.mode ??
    (isAutoReplaceableNavTarget(target, catalog.groupedUi.screens, catalog.groupedUi.sidebarItems, catalog.sidebarViews) &&
    !options?.dirtyStandbyTabKeys?.has(key)
      ? 'preview'
      : 'pinned')
  const nextBaselines: Record<number, ConversationActivityBaseline> = { ...state.conversationBaselines }
  let nextSuppressed = mode === 'pinned' ? state.suppressedAutoPinKeys.filter((k) => k !== key) : state.suppressedAutoPinKeys

  if (target.kind === 'conversation') {
    const conv = catalog.conversations.find((c) => c.id === target.conversationId)
    if (conv) {
      const existing = nextBaselines[conv.id]
      if (!nextSuppressed.includes(key) && shouldAutoPinConversation(conv, existing)) mode = 'pinned'
      if (!existing) nextBaselines[conv.id] = { completionSeq: conv.completionSeq, updatedAt: conv.updatedAt }
    }
    if (state.strip.activeKey !== '' && state.strip.activeKey !== key && nextSuppressed.includes(key)) {
      nextSuppressed = nextSuppressed.filter((k) => k !== key)
    }
  } else if (target.kind === 'agent' && options?.dirtyStandbyTabKeys?.has(key)) {
    mode = 'pinned'
  }
  if (mode === 'pinned' && nextSuppressed.includes(key)) nextSuppressed = nextSuppressed.filter((k) => k !== key)
  return { mode, nextBaselines, nextSuppressed }
}

function refreshAllTabMetadata(
  strip: TabStripState,
  catalog: WorkspaceTabsCatalog,
  persistedLabels: Readonly<Record<string, string>>,
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>,
): TabStripState {
  let next = strip
  for (const tab of next.tabs) {
    const fresh = buildWorkspaceTabItem(tab.key, catalog, tab.key === next.activeKey, persistedLabels[tab.key], dynamicMetaByKey?.get(tab.key), next.activeKey)
    next = updateTabMeta(next, tab.key, {
      label: fresh.label,
      icon: fresh.icon,
      title: fresh.title,
      statusTone: fresh.statusTone,
      statusLabel: fresh.statusLabel,
      ...(tab.key.startsWith('group:') ? { subtitle: fresh.subtitle } : {}),
      ...(tab.key.startsWith('screen:') ? { dirty: fresh.dirty === true ? true : undefined } : {}),
    })
  }
  return next
}

const commitStripSlot = (strip: TabStripState, tabs: TabStripItem[], item: TabStripItem, dropKey?: string): TabStripState => {
  const rest = strip.mru.filter((k) => k !== item.key && k !== dropKey)
  return { tabs, activeKey: item.key, mru: item.fixed === true ? rest : [item.key, ...rest] }
}

function replaceTabAtIndexInPlace(strip: TabStripState, idx: number, item: TabStripItem): TabStripState {
  const nextTabs = strip.tabs.slice()
  nextTabs[idx] = item
  return commitStripSlot(strip, nextTabs, item, strip.tabs[idx]!.key)
}

function insertTabAfterActiveWithoutReplacingPreview(strip: TabStripState, item: TabStripItem): TabStripState {
  let lastFixed = -1
  for (let i = 0; i < strip.tabs.length; i++) if (strip.tabs[i]!.fixed === true) lastFixed = i
  const activeIdx = strip.tabs.findIndex((t) => t.key === strip.activeKey)
  const insertIdx = activeIdx === -1 ? strip.tabs.length : Math.max(activeIdx + 1, lastFixed + 1)
  return commitStripSlot(strip, [...strip.tabs.slice(0, insertIdx), item, ...strip.tabs.slice(insertIdx)], item)
}

function previewFamilyOfTabKey(key: string, catalog: WorkspaceTabsCatalog): string {
  if (key.startsWith('agent:')) return 'agent'
  if (isSettingsTabKey(key)) return 'settings'
  const base = parseBaseScreenEntry(key, catalog.groupedUi.screens)
  if (base) {
    if (base.entry.spec.workspaceTabs) return `base:${key}`
    if (!isQuickEntryScreen(base.parsed.pluginId, base.parsed.screenId, catalog.groupedUi.sidebarItems, catalog.sidebarViews)) return 'views'
  }
  return 'work'
}

export const replaceWorkspaceTab = (
  state: WorkspaceTabsControllerState,
  fromKey: string,
  target: ResolvedTarget,
  catalog: WorkspaceTabsCatalog,
  options?: { mode?: 'preview' | 'pinned'; dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>; dirtyStandbyTabKeys?: ReadonlySet<string> },
): WorkspaceTabsControllerState => syncWorkspacePrimaryTarget(state, target, catalog, { ...options, replaceTabKey: fromKey })

export function rekeyPreCatalogScreenTabs(
  state: WorkspaceTabsControllerState,
  screens: ScreenEntries,
): { state: WorkspaceTabsControllerState; rekeyed: Map<string, string> } {
  const rekeyed = new Map<string, string>()
  if (!screens.length || !state.strip.tabs.length) return { state, rekeyed }
  const nextTabs: TabStripItem[] = []
  const indexByKey = new Map<string, number>()
  for (const tab of state.strip.tabs) {
    const target = tab.key.startsWith('screen:') ? state.targetByKey[tab.key] : undefined
    const mapped = target?.kind === 'screen' ? targetToWorkspaceTabKey(target, screens) : tab.key
    if (mapped !== tab.key) rekeyed.set(tab.key, mapped)
    const existingIdx = indexByKey.get(mapped)
    if (existingIdx !== undefined) {
      if (nextTabs[existingIdx]!.preview === true && tab.preview !== true) nextTabs[existingIdx] = { ...nextTabs[existingIdx]!, preview: false }
      continue
    }
    indexByKey.set(mapped, nextTabs.length)
    nextTabs.push(mapped === tab.key ? tab : { ...tab, key: mapped })
  }
  if (rekeyed.size === 0) return { state, rekeyed }
  const remap = (k: string): string => rekeyed.get(k) ?? k
  const keys = new Set(indexByKey.keys())
  const mru = normalizeTabMru(state.strip.mru.map(remap), keys)
  const remappedActive = remap(state.strip.activeKey)
  const activeKey = keys.has(remappedActive) ? remappedActive : (mru[0] ?? nextTabs[0]?.key ?? '')
  return {
    state: {
      ...state,
      strip: { tabs: nextTabs, activeKey, mru },
      targetByKey: remapRecordKeys(state.targetByKey, rekeyed),
      persistedLabels: remapRecordKeys(state.persistedLabels, rekeyed),
      suppressedAutoPinKeys: Array.from(new Set(state.suppressedAutoPinKeys.map(remap))),
    },
    rekeyed,
  }
}

function mapScreenTabsPreview(
  state: WorkspaceTabsControllerState,
  screens: ScreenEntries,
  transform: (tab: TabStripItem, target: Extract<ResolvedTarget, { kind: 'screen' }>) => TabStripItem,
): WorkspaceTabsControllerState {
  if (!screens.length || !state.strip.tabs.length) return state
  let changed = false
  const nextTabs = state.strip.tabs.map((tab) => {
    if (tab.fixed === true) return tab
    const target = resolveWorkspaceTabTarget(state, tab.key)
    if (target?.kind !== 'screen') return tab
    const nextTab = transform(tab, target)
    if (nextTab !== tab) changed = true
    return nextTab
  })
  return changed ? { ...state, strip: { ...state.strip, tabs: nextTabs } } : state
}

export const demotePreCatalogAutoReplaceableScreenTabs = (
  state: WorkspaceTabsControllerState,
  candidateKeys: ReadonlySet<string>,
  screens: ScreenEntries,
  sidebarItems?: SidebarEntries,
  sidebarViews?: SidebarViewsPreference,
): WorkspaceTabsControllerState =>
  candidateKeys.size === 0
    ? state
    : mapScreenTabsPreview(state, screens, (tab, target) =>
        tab.dirty === true || tab.preview === true || !candidateKeys.has(tab.key) || !isAutoReplaceableNavTarget(target, screens, sidebarItems, sidebarViews)
          ? tab
          : { ...tab, preview: true },
      )

export const promotePinnedQuickEntryPreviewTabs = (
  state: WorkspaceTabsControllerState,
  screens: ScreenEntries,
  sidebarItems?: SidebarEntries,
  sidebarViews?: SidebarViewsPreference,
): WorkspaceTabsControllerState =>
  mapScreenTabsPreview(state, screens, (tab, target) => {
    if (tab.preview !== true || isAutoReplaceableNavTarget(target, screens, sidebarItems, sidebarViews)) return tab
    const { preview: _preview, ...pinnedTab } = tab
    return pinnedTab
  })

export function syncWorkspacePrimaryTarget(
  state: WorkspaceTabsControllerState,
  target: ResolvedTarget,
  catalog: WorkspaceTabsCatalog,
  options?: { replaceTabKey?: string; mode?: 'preview' | 'pinned'; dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>; dirtyStandbyTabKeys?: ReadonlySet<string> },
): WorkspaceTabsControllerState {
  if (isWorkspaceTargetPruned(target, catalog)) return state
  const key = targetToWorkspaceTabKey(target, catalog.groupedUi.screens)
  const item = buildWorkspaceTabItem(key, catalog, true, state.persistedLabels[key], options?.dynamicMetaByKey?.get(key))
  const { mode, nextBaselines, nextSuppressed: baseSuppressed } = resolveTargetOpenMode(state, key, target, catalog, options)
  const existingIdx = state.strip.tabs.findIndex((t) => t.key === key)

  let nextStrip: TabStripState
  let replacedKey: string | null = null
  let explicitReplaceFromKey: string | null = null

  if (options?.replaceTabKey !== undefined) {
    const fromKey = options.replaceTabKey
    const fromIdx = state.strip.tabs.findIndex((t) => t.key === fromKey)
    if (fromKey === key || fromIdx === -1) {
      nextStrip = openTab(state.strip, item, { mode })
    } else {
      const fromTab = state.strip.tabs[fromIdx]!
      const fromWasPinned = state.strip.tabs.length > 1 && fromTab.fixed !== true && fromTab.preview !== true
      nextStrip =
        existingIdx === -1
          ? replaceTabAtIndexInPlace(state.strip, fromIdx, { ...item, preview: !(mode === 'pinned' || item.dirty === true || fromWasPinned) })
          : openTab(closeTab(state.strip, fromKey), item, { mode: mode === 'pinned' || fromWasPinned ? 'pinned' : 'preview' })
      replacedKey = fromKey
      if (existingIdx === -1) explicitReplaceFromKey = fromKey
    }
  } else {
    const activeIdx = state.strip.tabs.findIndex((t) => t.key === state.strip.activeKey)
    const activeTab = activeIdx !== -1 ? state.strip.tabs[activeIdx] : undefined
    const replacingBaseDirectory =
      activeTab !== undefined &&
      activeTab.fixed !== true &&
      activeTab.preview === true &&
      activeTab.dirty !== true &&
      isChildDocOfBaseTabKey(key, activeTab.key, catalog.groupedUi.screens)
    const replacingCleanStandby =
      existingIdx === -1 &&
      activeTab !== undefined &&
      activeTab.key.startsWith('agent:') &&
      activeTab.key !== key &&
      activeTab.dirty !== true &&
      !options?.dirtyStandbyTabKeys?.has(activeTab.key) &&
      (state.strip.tabs.length === 1 || (activeTab.fixed !== true && activeTab.preview === true))

    if (replacingBaseDirectory || replacingCleanStandby) {
      replacedKey = activeTab!.key
      nextStrip =
        existingIdx === -1
          ? replaceTabAtIndexInPlace(state.strip, activeIdx, { ...item, preview: mode === 'preview' && item.dirty !== true })
          : openTab(closeTab(state.strip, activeTab!.key), item, { mode })
    } else if (mode === 'preview' && existingIdx === -1) {
      const previewItem: TabStripItem = { ...item, preview: item.dirty !== true }
      const family = previewFamilyOfTabKey(key, catalog)
      const replaceIdx = state.strip.tabs.findIndex(
        (t) =>
          t.fixed !== true &&
          t.preview === true &&
          t.dirty !== true &&
          !(family === 'agent' && options?.dirtyStandbyTabKeys?.has(t.key)) &&
          previewFamilyOfTabKey(t.key, catalog) === family,
      )
      if (replaceIdx !== -1) {
        replacedKey = state.strip.tabs[replaceIdx]!.key
        nextStrip = replaceTabAtIndexInPlace(state.strip, replaceIdx, previewItem)
      } else {
        nextStrip = insertTabAfterActiveWithoutReplacingPreview(state.strip, previewItem)
      }
    } else {
      nextStrip = openTab(state.strip, item, { mode })
    }
  }

  // Tab identity never stores a conversation entry anchor: re-activating the tab must not replay a consumed highlight.
  const nextTargets: Record<string, ResolvedTarget> = { ...state.targetByKey, [key]: withoutConversationEntryAnchor(target) }
  let nextSuppressed = baseSuppressed
  if (replacedKey && replacedKey !== key) {
    delete nextTargets[replacedKey]
    nextSuppressed = nextSuppressed.filter((k) => k !== replacedKey)
  }
  return finalizeControllerState(
    state,
    refreshAllTabMetadata(nextStrip, catalog, state.persistedLabels, options?.dynamicMetaByKey),
    {
      targetByKey: nextTargets,
      conversationBaselines: nextBaselines,
      suppressedAutoPinKeys: nextSuppressed,
      recentlyClosed: state.recentlyClosed.filter((e) => e.key !== key),
      ...(explicitReplaceFromKey !== null
        ? { lastReplacedTab: { fromKey: explicitReplaceFromKey, toKey: key, seq: (state.lastReplacedTab?.seq ?? 0) + 1 } }
        : {}),
    },
    catalogHasFallbackProfile(catalog),
  )
}

export function reconcileWorkspaceTabsCatalog(
  state: WorkspaceTabsControllerState,
  catalog: WorkspaceTabsCatalog,
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>,
  softPrune?: WorkspaceTabSoftPruneContext,
): WorkspaceTabsControllerState {
  const hasFallback = catalogHasFallbackProfile(catalog)
  if (state.strip.tabs.length === 0) {
    if (state.recentlyClosed.length === 0) return state
    const prunedClosed = pruneClosedTabEntries(state.recentlyClosed, catalog, undefined, softPrune)
    return sameClosedTabs(state.recentlyClosed, prunedClosed) ? state : { ...state, recentlyClosed: prunedClosed }
  }
  const validKeys = new Set(
    state.strip.tabs
      .filter((t) => !isWorkspaceTabKeyPruned(t.key, catalog) && !isWorkspaceTabKeySoftPruned(t.key, catalog, softPrune, { isTabDirty: t.dirty === true }))
      .map((t) => t.key),
  )
  const recentlyClosed = pruneClosedTabEntries(state.recentlyClosed, catalog, validKeys, softPrune)
  const soleFixedPruned = state.strip.tabs.length === 1 && state.strip.tabs[0]!.fixed === true && !validKeys.has(state.strip.tabs[0]!.key)
  let nextStrip = soleFixedPruned ? EMPTY_STRIP : pruneTabs(state.strip, validKeys, { keepDirty: false })
  if (nextStrip.tabs.length === 0) return finalizeControllerState(state, EMPTY_STRIP, { recentlyClosed }, hasFallback)

  const nextBaselines: Record<number, ConversationActivityBaseline> = { ...state.conversationBaselines }
  const nextLabels: Record<string, string> = { ...state.persistedLabels }
  let nextSuppressed = state.suppressedAutoPinKeys

  for (const tab of nextStrip.tabs) {
    if (tab.key.startsWith('c/')) {
      const id = parsePositiveConversationId(tab.key.slice(2))
      const conv = id !== null ? catalog.conversations.find((c) => c.id === id) : undefined
      if (conv && id !== null) {
        delete nextLabels[tab.key]
        const prevBase = nextBaselines[id]
        const advanced = prevBase !== undefined && (conv.completionSeq > prevBase.completionSeq || conv.updatedAt > prevBase.updatedAt)
        if (advanced && nextSuppressed.includes(tab.key)) nextSuppressed = nextSuppressed.filter((k) => k !== tab.key)
        if (tab.preview === true && !nextSuppressed.includes(tab.key) && shouldAutoPinConversation(conv, prevBase)) {
          nextStrip = pinTab(nextStrip, tab.key)
        }
        if (!prevBase || prevBase.completionSeq !== conv.completionSeq || prevBase.updatedAt !== conv.updatedAt) {
          nextBaselines[id] = { completionSeq: conv.completionSeq, updatedAt: conv.updatedAt }
        }
      }
    } else if (Object.hasOwn(nextLabels, tab.key) && parseBaseScreenEntry(tab.key, catalog.groupedUi.screens)) {
      delete nextLabels[tab.key]
    }
  }
  return finalizeControllerState(
    state,
    refreshAllTabMetadata(nextStrip, catalog, nextLabels, dynamicMetaByKey),
    { persistedLabels: nextLabels, conversationBaselines: nextBaselines, suppressedAutoPinKeys: nextSuppressed, recentlyClosed },
    hasFallback,
  )
}

export function applyWorkspaceTabDynamicMeta(
  state: WorkspaceTabsControllerState,
  key: string,
  meta: ScreenTabMetaUpdate | null,
  catalog: WorkspaceTabsCatalog,
): WorkspaceTabsControllerState {
  if (!state.strip.tabs.some((t) => t.key === key)) return state
  const nextLabels: Record<string, string> = { ...state.persistedLabels }
  const dynamicTitle = meta?.title?.trim()
  if (dynamicTitle) nextLabels[key] = dynamicTitle
  const fresh = buildWorkspaceTabItem(key, catalog, key === state.strip.activeKey, nextLabels[key], meta ?? undefined, state.strip.activeKey)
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
    {
      persistedLabels: nextLabels,
      ...(meta?.dirty === true ? { suppressedAutoPinKeys: state.suppressedAutoPinKeys.filter((k) => k !== key) } : {}),
    },
    catalogHasFallbackProfile(catalog),
  )
}

export function pinWorkspaceTab(state: WorkspaceTabsControllerState, key: string): WorkspaceTabsControllerState {
  const preserveSoleFixed = state.strip.tabs.length === 1 && state.strip.tabs[0]!.fixed === true
  return finalizeControllerState(state, pinTab(state.strip, key), { suppressedAutoPinKeys: state.suppressedAutoPinKeys.filter((k) => k !== key) }, !preserveSoleFixed)
}

export function reorderWorkspaceTab(state: WorkspaceTabsControllerState, fromKey: string, toIndex: number): WorkspaceTabsControllerState {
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
  return activated === state.strip
    ? state
    : finalizeControllerState(state, refreshAllTabMetadata(activated, catalog, state.persistedLabels, dynamicMetaByKey), {}, catalogHasFallbackProfile(catalog))
}

function removeWorkspaceTabs(
  state: WorkspaceTabsControllerState,
  keysToRemove: ReadonlySet<string>,
  catalog: WorkspaceTabsCatalog,
  options: { recordClosed: boolean; rightByKey?: ReadonlyMap<string, RememberedTabRightStage>; dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>; fallbackActiveKey?: string },
): WorkspaceTabsControllerState {
  if (keysToRemove.size === 0 || state.strip.tabs.length === 0) return state
  const keepKeys = new Set(state.strip.tabs.filter((t) => t.fixed === true || !keysToRemove.has(t.key)).map((t) => t.key))
  if (keepKeys.size === state.strip.tabs.length) return state
  let nextStrip = pruneTabs(state.strip, keepKeys, { keepDirty: false })
  if (nextStrip === state.strip) return state
  const { fallbackActiveKey } = options
  if (fallbackActiveKey && !keepKeys.has(state.strip.activeKey) && nextStrip.tabs.some((t) => t.key === fallbackActiveKey) && nextStrip.activeKey !== fallbackActiveKey) {
    nextStrip = activateTab(nextStrip, fallbackActiveKey)
  }
  const recentlyClosed = options.recordClosed ? collectClosedTabs(state, nextStrip, options.rightByKey) : state.recentlyClosed
  return finalizeControllerState(
    state,
    nextStrip.tabs.length === 0 ? EMPTY_STRIP : refreshAllTabMetadata(nextStrip, catalog, state.persistedLabels, options.dynamicMetaByKey),
    { recentlyClosed },
    catalogHasFallbackProfile(catalog),
  )
}

export const closeWorkspaceTabSet = (
  state: WorkspaceTabsControllerState,
  keysToClose: ReadonlySet<string>,
  catalog: WorkspaceTabsCatalog,
  rightByKey?: ReadonlyMap<string, RememberedTabRightStage>,
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>,
  fallbackActiveKey?: string,
): WorkspaceTabsControllerState =>
  removeWorkspaceTabs(state, keysToClose, catalog, { recordClosed: true, rightByKey, dynamicMetaByKey, fallbackActiveKey })

export const detachWorkspaceTab = (
  state: WorkspaceTabsControllerState,
  key: string,
  catalog: WorkspaceTabsCatalog,
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>,
): WorkspaceTabsControllerState => removeWorkspaceTabs(state, new Set([key]), catalog, { recordClosed: false, dynamicMetaByKey })

export function reopenClosedWorkspaceTab(
  state: WorkspaceTabsControllerState,
  catalog: WorkspaceTabsCatalog,
  key?: string,
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>,
): { state: WorkspaceTabsControllerState; reopened: ClosedWorkspaceTabEntry | null } {
  const openKeys = new Set(state.strip.tabs.map((t) => t.key))
  const foundIdx = state.recentlyClosed.findIndex((e) => (key === undefined || e.key === key) && !openKeys.has(e.key) && !isWorkspaceTabKeyPruned(e.key, catalog))
  if (foundIdx === -1) return { state, reopened: null }
  const reopened = state.recentlyClosed[foundIdx]!
  const rest = key !== undefined ? state.recentlyClosed.filter((_, i) => i !== foundIdx) : state.recentlyClosed.slice(foundIdx + 1)
  const recentlyClosed = rest.filter((e) => !openKeys.has(e.key) && e.key !== reopened.key && !isWorkspaceTabKeyPruned(e.key, catalog))
  const trimmedLabel = reopened.label.trim()
  const baseState: WorkspaceTabsControllerState = {
    ...state,
    persistedLabels: trimmedLabel ? { ...state.persistedLabels, [reopened.key]: trimmedLabel } : state.persistedLabels,
    recentlyClosed,
  }
  return { state: syncWorkspacePrimaryTarget(baseState, reopened.target, catalog, { mode: 'pinned', dynamicMetaByKey }), reopened }
}

export const reopenLastClosedWorkspaceTab = (
  state: WorkspaceTabsControllerState,
  catalog: WorkspaceTabsCatalog,
  dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate>,
) => reopenClosedWorkspaceTab(state, catalog, undefined, dynamicMetaByKey)

export function seedSinglePreviewWorkspaceTab(
  target: ResolvedTarget,
  catalog: WorkspaceTabsCatalog,
  options?: { fixed?: boolean; recentlyClosed?: ReadonlyArray<ClosedWorkspaceTabEntry>; dynamicMetaByKey?: ReadonlyMap<string, ScreenTabMetaUpdate> },
): WorkspaceTabsControllerState {
  const key = targetToWorkspaceTabKey(target, catalog.groupedUi.screens)
  const isFixed = target.kind !== 'group' && (key.startsWith('agent:') || options?.fixed === true)
  const item: TabStripItem = { ...buildWorkspaceTabItem(key, catalog, true, undefined, options?.dynamicMetaByKey?.get(key)), preview: !isFixed && target.kind !== 'group', fixed: isFixed }
  const conversationBaselines: Record<number, ConversationActivityBaseline> = {}
  if (target.kind === 'conversation') {
    const conv = catalog.conversations.find((c) => c.id === target.conversationId)
    if (conv) conversationBaselines[conv.id] = { completionSeq: conv.completionSeq, updatedAt: conv.updatedAt }
  }
  return {
    strip: { tabs: [item], activeKey: key, mru: isFixed ? [] : [key] },
    targetByKey: { [key]: target },
    persistedLabels: {},
    conversationBaselines,
    suppressedAutoPinKeys: isFixed ? [] : [key],
    recentlyClosed: (options?.recentlyClosed ?? []).filter((e) => e.key !== key && isPersistableWorkspaceTabKey(e.key)).slice(0, MAX_RECENTLY_CLOSED_WORKSPACE_TABS),
  }
}

export const shouldShowWorkspaceTabBar = (
  state: WorkspaceTabsControllerState,
  options: { isMobileViewport: boolean; homeLandingPending: boolean; rightMaximized?: boolean; focusMode?: boolean },
): boolean => !options.isMobileViewport && !options.homeLandingPending && options.rightMaximized !== true && options.focusMode !== true && state.strip.tabs.length > 0

export function resolveBackgroundTabsStatusLight(tabs: ReadonlyArray<TabStripItem>, activeKey: string): ConversationTabStatus | null {
  let bestRank = 0
  let best: ConversationTabStatus | null = null
  for (const tab of tabs) {
    if (tab.key === activeKey || tab.statusTone === undefined) continue
    const rank = STATUS_LIGHT_PRIORITY[tab.statusTone] ?? 0
    if (rank > bestRank) {
      bestRank = rank
      best = { statusTone: tab.statusTone, ...(tab.statusLabel !== undefined ? { statusLabel: tab.statusLabel } : {}) }
    }
  }
  return best
}

export const buildWorkspaceTabMruKeys = (strip: TabStripState): string[] =>
  normalizeTabMru([strip.activeKey || undefined, ...strip.mru], new Set(strip.tabs.map((t) => t.key)))

function resolveScreenTabSubtitleParts(key: string, catalog: WorkspaceTabsCatalog) {
  const parsed = parseScreenTabKey(key)
  if (!parsed || !hasParams(parsed.params)) return null
  const matched = findScreenEntry(catalog.groupedUi.screens, parsed.pluginId, parsed.screenId)
  const screenLabel = matched ? resolveLocalizedText(matched.spec.label, catalog.locale).trim() : ''
  const rawPath = matched?.spec.workspaceTabs?.titleParam ? parsed.params?.[matched.spec.workspaceTabs.titleParam] : undefined
  return { matched, screenLabel, parentDir: rawPath ? extractScreenTitleParamParentDir(rawPath) : undefined }
}

export function resolveWorkspaceTabSubtitle(key: string, catalog: WorkspaceTabsCatalog): string | undefined {
  if (key.startsWith('c/')) {
    const id = parsePositiveConversationId(key.slice(2))
    const conv = id !== null ? catalog.conversations.find((c) => c.id === id) : undefined
    return conv ? resolveAgentProfileLabel(conv.profileId, catalog).trim() || undefined : undefined
  }
  if (key.startsWith('screen:')) {
    const parts = resolveScreenTabSubtitleParts(key, catalog)
    if (!parts) return undefined
    if (parts.parentDir && parts.screenLabel) return `${parts.screenLabel} · ${parts.parentDir}`
    return parts.parentDir ?? (parts.screenLabel || undefined)
  }
  return undefined
}

export function resolveWorkspaceTabGroupedSubtitle(key: string, catalog: WorkspaceTabsCatalog): string | undefined {
  if (key.startsWith('screen:')) {
    const parts = resolveScreenTabSubtitleParts(key, catalog)
    if (parts?.matched?.spec.workspaceTabs) return parts.parentDir
  }
  return resolveWorkspaceTabSubtitle(key, catalog)
}

export function resolveWorkspaceTabGroup(
  key: string,
  catalog: Pick<WorkspaceTabsCatalog, 'groupedUi' | 'locale' | 't'>,
): WorkspaceTabGroupDescriptor {
  if (key.startsWith('group:')) {
    return { id: 'split-groups', label: resolveLocalizedText({ en: 'Tab groups', 'zh-CN': '标签组' }, catalog.locale), icon: 'folder' }
  }
  if (key.startsWith('c/') || key.startsWith('agent:')) {
    return { id: 'conversations', label: catalog.t('shell.tabs.groupConversations'), icon: 'message-square' }
  }
  if (key.startsWith('settings:')) {
    return { id: 'settings', label: catalog.t('common.settings'), icon: 'settings' }
  }
  if (key.startsWith('screen:')) {
    const parsed = parseScreenTabKey(key)
    const matched = parsed ? findScreenEntry(catalog.groupedUi.screens, parsed.pluginId, parsed.screenId) : undefined
    if (parsed && matched?.spec.workspaceTabs) {
      return {
        id: screenBaseKey(parsed.pluginId, parsed.screenId),
        label: resolveLocalizedText(matched.spec.label, catalog.locale).trim() || `${parsed.pluginId}/${parsed.screenId}`,
        icon: (matched.spec.icon?.trim() || 'layout-grid') as HelmxIconName,
        directoryTarget: { kind: 'screen', pluginId: parsed.pluginId, screenId: parsed.screenId },
      }
    }
  }
  return { id: 'views', label: catalog.t('common.views'), icon: 'layout-grid' }
}

export function buildWorkspaceTabGroups(
  tabs: ReadonlyArray<TabStripItem>,
  catalog: Pick<WorkspaceTabsCatalog, 'groupedUi' | 'locale' | 't'>,
): WorkspaceTabGroupBucket[] {
  if (tabs.length === 0) return []
  const screenOrder = new Map<string, number>()
  catalog.groupedUi.screens.forEach((e, i) => {
    const id = screenBaseKey(e.pluginId, e.spec.id)
    if (!screenOrder.has(id)) screenOrder.set(id, i)
  })
  const buckets = new Map<string, { bucket: WorkspaceTabGroupBucket; categoryRank: number; subRank: number }>()
  for (const tab of tabs) {
    const desc = resolveWorkspaceTabGroup(tab.key, catalog)
    const existing = buckets.get(desc.id)
    if (existing) existing.bucket.itemKeys.push(tab.key)
    else {
      const staticRank = STATIC_GROUP_RANK[desc.id]
      buckets.set(desc.id, {
        bucket: { ...desc, itemKeys: [tab.key] },
        categoryRank: staticRank ?? 1,
        subRank: staticRank !== undefined ? 0 : (screenOrder.get(desc.id) ?? Number.MAX_SAFE_INTEGER),
      })
    }
  }
  return Array.from(buckets.values())
    .sort((a, b) => a.categoryRank - b.categoryRank || a.subRank - b.subRank || a.bucket.id.localeCompare(b.bucket.id))
    .map((e) => e.bucket)
}
