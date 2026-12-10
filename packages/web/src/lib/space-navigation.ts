/**
 * Pure functions for sidebar space switching (via open workspace tabs MRU), default
 * fallback targets, delete fallbacks and Screen route-param patching (zero React dependencies).
 */
import type {
  ConversationSummary,
  Profile,
  ScreenSpec,
  SidebarItemSpec,
  SidebarViewsPreference,
} from '@helmx/protocol/browser'
import { isConversationArchived } from '../conversation/archive-model.js'
import { collectEnabledPluginIds, isProfileVisible } from '../shell/conversation-status-model.js'
import { isEffectiveQuickEntry, screenKeyOf } from '../shell/rail-views-preference.js'
import { isPluginSummaryActive, type PluginActivityLike } from './live-state.js'
import {
  isPrototypeParamKey,
  resolveTargetString,
  SCREEN_PARAM_KEY_PATTERN,
  spaceForTarget,
  type QualifiedUiSpec,
  type ResolvedTarget,
  type SidebarSpace,
} from './types.js'

/** Live snapshot input for openSpace's space jump-back target verdict. */
export interface SpaceTargetInput {
  conversations: ReadonlyArray<ConversationSummary>
  profiles: ReadonlyArray<Profile>
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>
  /** Whether static assets finished loading this round (before that, profile existence cannot be falsified; treat as available). */
  assetsLoaded: boolean
  grouped: {
    sidebarItems: ReadonlyArray<QualifiedUiSpec<SidebarItemSpec>>
    screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>
  }
  /** Optional user-customizable sidebar view rail preferences (pinning overrides & order). */
  sidebarViews?: SidebarViewsPreference
}

/** Whether a space jump-back target is still available: conversations must be
 * in the list; agent standby requires the profile to still exist and its managing
 * plugin (if any) to be active; screens must still be contributed by an active
 * plugin; the system center is a static host target and always available. */
export function isSpaceTargetAvailable(target: ResolvedTarget, input: SpaceTargetInput): boolean {
  switch (target.kind) {
    case 'conversation':
      return input.conversations.some((conv) => conv.id === target.conversationId)
    case 'agent': {
      if (!input.assetsLoaded) return true
      const profile = input.profiles.find((p) => p.id === target.profileId)
      return profile !== undefined && isProfileVisible(profile, collectEnabledPluginIds(input.plugins))
    }
    case 'screen': {
      const plugin = input.plugins.find((p) => p.id === target.pluginId)
      if (plugin !== undefined && !isPluginSummaryActive(plugin)) return false
      return input.grouped.screens.some(
        (item) => item.pluginId === target.pluginId && item.spec.id === target.screenId,
      )
    }
    default:
      return true
  }
}

/**
 * Collect the `${pluginId}/${screenId}` keys of effectively pinned Activity Rail
 * screen items (user `pinnedOverrides` layered over plugin `quickEntry: true`).
 * These entries surface directly as independent top-level Activity Rail items
 * and are excluded from the Views space highlight, Views space switching, and
 * the `ViewNavGroup` list.
 */
export function collectQuickEntryScreenKeys(
  grouped: {
    sidebarItems: ReadonlyArray<QualifiedUiSpec<SidebarItemSpec>>
    screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>
  },
  conversations: ReadonlyArray<ConversationSummary>,
  plugins?: ReadonlyArray<{ id: string } & PluginActivityLike>,
  sidebarViews?: SidebarViewsPreference,
): Set<string> {
  const isPluginActive = (pluginId: string): boolean => {
    if (plugins === undefined) return true
    const plugin = plugins.find((p) => p.id === pluginId)
    return plugin === undefined || isPluginSummaryActive(plugin)
  }
  const validScreenKeys = new Set<string>()
  for (const screen of grouped.screens) {
    if (!isPluginActive(screen.pluginId)) continue
    validScreenKeys.add(screenKeyOf(screen.pluginId, screen.spec.id))
  }
  const keys = new Set<string>()
  for (const item of grouped.sidebarItems) {
    if (!item.spec.target || !isPluginActive(item.pluginId)) continue
    const resolved = resolveTargetString(item.spec.target, conversations)
    if (resolved?.kind !== 'screen') continue
    const screenKey = screenKeyOf(resolved.pluginId, resolved.screenId)
    if (!validScreenKeys.has(screenKey)) continue
    if (isEffectiveQuickEntry(item, screenKey, sidebarViews)) {
      keys.add(screenKey)
    }
  }
  return keys
}

/** Whether `target` resolves to an active `quickEntry` screen. */
export function isQuickEntryScreenTarget(
  target: ResolvedTarget,
  quickEntryScreenKeys: ReadonlySet<string>,
): boolean {
  return target.kind === 'screen' && quickEntryScreenKeys.has(`${target.pluginId}/${target.screenId}`)
}

/**
 * Effective base Activity Rail space (`conversations` / `views` / `settings`)
 * for `target`, returning `null` when `target` belongs to an active
 * `quickEntry` top-level rail item.
 */
export function activeBaseSpaceForTarget(
  target: ResolvedTarget,
  quickEntryScreenKeys: ReadonlySet<string>,
): SidebarSpace | null {
  if (isQuickEntryScreenTarget(target, quickEntryScreenKeys)) return null
  return spaceForTarget(target)
}

/**
 * Matches a current target against a screen-backed sidebar entry coordinate
 * (`pluginId` + `screenId`), preserving match across `sp.*` screen route
 * params unless the entry itself explicitly constrains specific param keys.
 */
export function matchesScreenEntryTarget(
  current: ResolvedTarget | null,
  entryTarget: ResolvedTarget,
): boolean {
  if (current === null || current.kind !== 'screen' || entryTarget.kind !== 'screen') {
    return false
  }
  if (current.pluginId !== entryTarget.pluginId || current.screenId !== entryTarget.screenId) {
    return false
  }
  const required = entryTarget.params
  if (required === undefined) return true
  const actual = current.params
  if (actual === undefined) return false
  return Object.entries(required).every(([k, v]) => actual[k] === v)
}

/** The default target of a space (when the space has no open workspace tab): settings
 * -> profile center; conversations -> the standby entry of the agent owning the
 * latest root conversation (falling back to the first usable profile when there
 * are none); views -> the first non-quickEntry sidebar item resolvable to an
 * active plugin screen.
 * Returns null when no usable target exists — the caller notifies explicitly and
 * never fabricates a nonexistent target. */
export function defaultSpaceTarget(space: SidebarSpace, input: SpaceTargetInput): ResolvedTarget | null {
  if (space === 'settings') return { kind: 'profiles' }
  if (space === 'views') {
    const quickKeys = collectQuickEntryScreenKeys(
      input.grouped,
      input.conversations,
      input.plugins,
      input.sidebarViews,
    )
    for (const item of input.grouped.sidebarItems) {
      if (!item.spec.target) continue
      const resolved = resolveTargetString(item.spec.target, input.conversations)
      if (resolved?.kind === 'screen') {
        const sKey = screenKeyOf(resolved.pluginId, resolved.screenId)
        if (quickKeys.has(sKey)) continue
        if (input.grouped.screens.length > 0) {
          const hasScreen = input.grouped.screens.some(
            (s) => s.pluginId === resolved.pluginId && s.spec.id === resolved.screenId,
          )
          if (!hasScreen) continue
        } else if (isEffectiveQuickEntry(item, sKey, input.sidebarViews)) {
          continue
        }
        const plugin = input.plugins.find((p) => p.id === resolved.pluginId)
        if (plugin !== undefined && !isPluginSummaryActive(plugin)) continue
        return resolved
      }
    }
    return null
  }
  const enabledPluginIds = collectEnabledPluginIds(input.plugins)
  const agentUsable = (profileId: string): boolean => {
    if (!input.assetsLoaded) return true
    const profile = input.profiles.find((p) => p.id === profileId)
    return profile !== undefined && isProfileVisible(profile, enabledPluginIds)
  }
  const latestRoot = input.conversations
    .filter(
      (conv) =>
        conv.parentConversationId === undefined &&
        (conv.ownedBy ?? 'human') === 'human' &&
        !isConversationArchived(conv),
    )
    .reduce<ConversationSummary | null>(
      (best, conv) =>
        best === null || conv.updatedAt > best.updatedAt || (conv.updatedAt === best.updatedAt && conv.id > best.id)
          ? conv
          : best,
      null,
    )
  if (latestRoot !== null && agentUsable(latestRoot.profileId)) {
    return { kind: 'agent', profileId: latestRoot.profileId }
  }
  const visible = input.profiles.filter((profile) => isProfileVisible(profile, enabledPluginIds))
  const preferred = visible[0]
  return preferred === undefined ? null : { kind: 'agent', profileId: preferred.id }
}

export type SpaceSwitchResolution =
  | { kind: 'already-in-space' }
  | { kind: 'navigate'; target: ResolvedTarget }
  | { kind: 'unavailable' }

/** Resolve the target decision for an Activity Rail space click: same space no-op;
 * otherwise return the first available open workspace tab (in MRU order) belonging to
 * `space`, falling back to `defaultSpaceTarget(space, input)` when none is open.
 * The overview stage belongs to the conversations space. */
export function resolveSpaceSwitch(
  space: SidebarSpace,
  currentPrimary: ResolvedTarget,
  openTargets: ReadonlyArray<ResolvedTarget>,
  input: SpaceTargetInput,
): SpaceSwitchResolution {
  const quickKeys = collectQuickEntryScreenKeys(
    input.grouped,
    input.conversations,
    input.plugins,
    input.sidebarViews,
  )
  if (activeBaseSpaceForTarget(currentPrimary, quickKeys) === space) {
    return { kind: 'already-in-space' }
  }
  for (const candidate of openTargets) {
    if (
      activeBaseSpaceForTarget(candidate, quickKeys) === space &&
      isSpaceTargetAvailable(candidate, input)
    ) {
      return { kind: 'navigate', target: candidate }
    }
  }
  const fallback = defaultSpaceTarget(space, input)
  if (fallback === null) {
    return { kind: 'unavailable' }
  }
  return { kind: 'navigate', target: fallback }
}

/**
 * The standby (new-conversation) fallback target of a conversation leaving the
 * current view (deleted, or archived while open): the owning agent's standby
 * page, inheriting the remote node and working directory (the local node is
 * omitted per the URL contract; without a conversation summary, fall back to
 * the profile center).
 */
export function standbyFallbackTarget(
  summary: Pick<ConversationSummary, 'profileId' | 'nodeId' | 'cwd'> | undefined,
): ResolvedTarget {
  if (summary === undefined) return { kind: 'profiles' }
  return {
    kind: 'agent',
    profileId: summary.profileId,
    ...(summary.nodeId !== undefined && summary.nodeId !== '' && summary.nodeId !== 'local'
      ? { nodeId: summary.nodeId }
      : {}),
    ...(summary.cwd !== undefined && summary.cwd !== '' ? { cwd: summary.cwd } : {}),
  }
}

export interface ScreenParamsPatchResult {
  validEntries: Array<[string, string | undefined]>
  invalidKeys: string[]
}

/** Validate and split a Screen route-param patch, filtering illegal keys and prototype-reserved keys. */
export function partitionScreenParamsPatch(
  patch: Record<string, string | undefined>,
): ScreenParamsPatchResult {
  const validEntries: Array<[string, string | undefined]> = []
  const invalidKeys: string[] = []
  for (const [key, value] of Object.entries(patch)) {
    if (SCREEN_PARAM_KEY_PATTERN.test(key) && !isPrototypeParamKey(key) && (value === undefined || typeof value === 'string')) {
      validEntries.push([key, value])
    } else {
      invalidKeys.push(key)
    }
  }
  return { validEntries, invalidKeys }
}

/** Apply a validated Screen route-param patch to the target (undefined deletes the key; empty strings are ignored). */
export function applyScreenParamsPatch(
  current: ResolvedTarget,
  validEntries: ReadonlyArray<[string, string | undefined]>,
): ResolvedTarget {
  if (current.kind !== 'screen' && current.kind !== 'overview') return current
  const next: Record<string, string> = { ...(current.params ?? {}) }
  for (const [rawKey, rawValue] of validEntries) {
    if (rawValue === undefined) delete next[rawKey]
    else if (rawValue !== '') next[rawKey] = rawValue
  }
  const params = Object.keys(next).length === 0 ? undefined : next
  if (current.kind === 'screen') {
    return params === undefined
      ? { kind: 'screen', pluginId: current.pluginId, screenId: current.screenId }
      : { kind: 'screen', pluginId: current.pluginId, screenId: current.screenId, params }
  }
  return params === undefined ? { kind: 'overview' } : { kind: 'overview', params }
}
