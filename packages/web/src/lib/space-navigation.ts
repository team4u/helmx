import type { ConversationSummary, Profile, ScreenSpec, SidebarItemSpec, SidebarViewsPreference } from '@helmx/protocol/browser'
import { isConversationArchived } from '../conversation/archive-model.js'
import { collectEnabledPluginIds, isProfileVisible } from '../shell/conversation-status-model.js'
import { isEffectiveQuickEntry, screenKeyOf } from '../shell/rail-views-preference.js'
import { isPluginSummaryActive, type PluginActivityLike } from './live-state.js'
import { isPrototypeParamKey, resolveTargetString, SCREEN_PARAM_KEY_PATTERN, spaceForTarget, type QualifiedUiSpec, type ResolvedTarget, type SidebarSpace } from './types.js'

export interface SpaceTargetInput {
  conversations: ReadonlyArray<ConversationSummary>
  profiles: ReadonlyArray<Profile>
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>
  assetsLoaded: boolean
  grouped: { sidebarItems: ReadonlyArray<QualifiedUiSpec<SidebarItemSpec>>; screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>> }
  sidebarViews?: SidebarViewsPreference
}

export type SpaceSwitchResolution = { kind: 'already-in-space' } | { kind: 'navigate'; target: ResolvedTarget } | { kind: 'unavailable' }
export interface ScreenParamsPatchResult { validEntries: Array<[string, string | undefined]>; invalidKeys: string[] }

export function isSpaceTargetAvailable(target: ResolvedTarget, input: SpaceTargetInput): boolean {
  if (target.kind === 'conversation') return input.conversations.some((c) => c.id === target.conversationId)
  if (target.kind === 'agent') {
    if (!input.assetsLoaded) return true
    const p = input.profiles.find((x) => x.id === target.profileId)
    return p !== undefined && isProfileVisible(p, collectEnabledPluginIds(input.plugins))
  }
  if (target.kind === 'screen') {
    const plugin = input.plugins.find((p) => p.id === target.pluginId)
    return (plugin === undefined || isPluginSummaryActive(plugin)) && input.grouped.screens.some((s) => s.pluginId === target.pluginId && s.spec.id === target.screenId)
  }
  return true
}

export function collectQuickEntryScreenKeys(
  grouped: SpaceTargetInput['grouped'],
  conversations: ReadonlyArray<ConversationSummary>,
  plugins?: ReadonlyArray<{ id: string } & PluginActivityLike>,
  sidebarViews?: SidebarViewsPreference,
): Set<string> {
  const activePlugin = (pid: string): boolean => {
    if (!plugins) return true
    const p = plugins.find((x) => x.id === pid)
    return !p || isPluginSummaryActive(p)
  }
  const validScreens = new Set(grouped.screens.filter((s) => activePlugin(s.pluginId)).map((s) => screenKeyOf(s.pluginId, s.spec.id)))
  const keys = new Set<string>()
  for (const item of grouped.sidebarItems) {
    if (!item.spec.target || !activePlugin(item.pluginId)) continue
    const resolved = resolveTargetString(item.spec.target, conversations)
    if (resolved?.kind !== 'screen') continue
    const k = screenKeyOf(resolved.pluginId, resolved.screenId)
    if (validScreens.has(k) && isEffectiveQuickEntry(item, k, sidebarViews)) keys.add(k)
  }
  return keys
}

export const isQuickEntryScreenTarget = (target: ResolvedTarget, quickKeys: ReadonlySet<string>): boolean =>
  target.kind === 'screen' && quickKeys.has(`${target.pluginId}/${target.screenId}`)

export function isConversationGroupScreen(target: ResolvedTarget, items: SpaceTargetInput['grouped']['sidebarItems']): boolean {
  return target.kind === 'screen' && items.some(({ spec }) => {
    if (!spec.conversationGroups || !spec.target) return false
    const screen = resolveTargetString(spec.target, [])
    return screen?.kind === 'screen' && screen.pluginId === target.pluginId && screen.screenId === target.screenId
  })
}

export const activeBaseSpaceForTarget = (target: ResolvedTarget, quickKeys: ReadonlySet<string>): SidebarSpace | null =>
  target.kind === 'group' || isQuickEntryScreenTarget(target, quickKeys) ? null : spaceForTarget(target)

export function matchesScreenEntryTarget(current: ResolvedTarget | null, entryTarget: ResolvedTarget): boolean {
  if (!current || current.kind !== 'screen' || entryTarget.kind !== 'screen') return false
  if (current.pluginId !== entryTarget.pluginId || current.screenId !== entryTarget.screenId) return false
  if (!entryTarget.params) return true
  return current.params !== undefined && Object.entries(entryTarget.params).every(([k, v]) => current.params![k] === v)
}

export function defaultSpaceTarget(space: SidebarSpace, input: SpaceTargetInput): ResolvedTarget | null {
  if (space === 'settings') return { kind: 'profiles' }
  if (space === 'views') {
    const quickKeys = collectQuickEntryScreenKeys(input.grouped, input.conversations, input.plugins, input.sidebarViews)
    for (const item of input.grouped.sidebarItems) {
      if (!item.spec.target || item.spec.conversationGroups) continue
      const resolved = resolveTargetString(item.spec.target, input.conversations)
      if (resolved?.kind !== 'screen') continue
      const sKey = screenKeyOf(resolved.pluginId, resolved.screenId)
      if (quickKeys.has(sKey)) continue
      if (input.grouped.screens.length > 0) {
        if (!input.grouped.screens.some((s) => s.pluginId === resolved.pluginId && s.spec.id === resolved.screenId)) continue
      } else if (isEffectiveQuickEntry(item, sKey, input.sidebarViews)) continue
      const plugin = input.plugins.find((p) => p.id === resolved.pluginId)
      if (plugin && !isPluginSummaryActive(plugin)) continue
      return resolved
    }
    return null
  }
  const enabledPluginIds = collectEnabledPluginIds(input.plugins)
  const agentUsable = (pid: string): boolean => !input.assetsLoaded || (() => { const p = input.profiles.find((x) => x.id === pid); return p !== undefined && isProfileVisible(p, enabledPluginIds) })()
  const latestRoot = input.conversations
    .filter((c) => c.parentConversationId === undefined && (c.ownedBy ?? 'human') === 'human' && !isConversationArchived(c))
    .reduce<ConversationSummary | null>((best, c) => (!best || c.updatedAt > best.updatedAt || (c.updatedAt === best.updatedAt && c.id > best.id) ? c : best), null)
  if (latestRoot && agentUsable(latestRoot.profileId)) return { kind: 'agent', profileId: latestRoot.profileId }
  const preferred = input.profiles.find((p) => isProfileVisible(p, enabledPluginIds))
  return preferred ? { kind: 'agent', profileId: preferred.id } : null
}

export function resolveSpaceSwitch(space: SidebarSpace, currentPrimary: ResolvedTarget, openTargets: ReadonlyArray<ResolvedTarget>, input: SpaceTargetInput): SpaceSwitchResolution {
  const quickKeys = collectQuickEntryScreenKeys(input.grouped, input.conversations, input.plugins, input.sidebarViews)
  const baseSpace = (target: ResolvedTarget) => isConversationGroupScreen(target, input.grouped.sidebarItems) ? 'conversations' : activeBaseSpaceForTarget(target, quickKeys)
  if (baseSpace(currentPrimary) === space) return { kind: 'already-in-space' }
  const hit = openTargets.find((t) => baseSpace(t) === space && isSpaceTargetAvailable(t, input))
  if (hit) return { kind: 'navigate', target: hit }
  const fallback = defaultSpaceTarget(space, input)
  return fallback ? { kind: 'navigate', target: fallback } : { kind: 'unavailable' }
}

export function standbyFallbackTarget(summary: Pick<ConversationSummary, 'profileId' | 'nodeId' | 'cwd'> | undefined): ResolvedTarget {
  if (!summary) return { kind: 'profiles' }
  return {
    kind: 'agent', profileId: summary.profileId,
    ...(summary.nodeId && summary.nodeId !== 'local' ? { nodeId: summary.nodeId } : {}),
    ...(summary.cwd ? { cwd: summary.cwd } : {}),
  }
}

export function partitionScreenParamsPatch(patch: Record<string, string | undefined>): ScreenParamsPatchResult {
  const validEntries: Array<[string, string | undefined]> = []
  const invalidKeys: string[] = []
  for (const [k, v] of Object.entries(patch)) {
    if (SCREEN_PARAM_KEY_PATTERN.test(k) && !isPrototypeParamKey(k) && (v === undefined || typeof v === 'string')) validEntries.push([k, v])
    else invalidKeys.push(k)
  }
  return { validEntries, invalidKeys }
}

export function applyRouteParamsPatch<T extends { params?: Record<string, string> }>(
  current: T,
  validEntries: ReadonlyArray<[string, string | undefined]>,
): T {
  const next = { ...current.params }
  for (const [key, value] of validEntries) {
    if (value === undefined) delete next[key]
    else if (value !== '') next[key] = value
  }
  if (Object.keys(next).length > 0) return { ...current, params: next }
  const { params: _, ...base } = current
  return base as T
}

type ParamTarget = Extract<ResolvedTarget, { kind: 'screen' | 'overview' }>
export function applyScreenParamsPatch(current: ParamTarget, validEntries: ReadonlyArray<[string, string | undefined]>): ParamTarget
export function applyScreenParamsPatch(current: ResolvedTarget, validEntries: ReadonlyArray<[string, string | undefined]>): ResolvedTarget
export function applyScreenParamsPatch(current: ResolvedTarget, validEntries: ReadonlyArray<[string, string | undefined]>): ResolvedTarget {
  return current.kind === 'screen' || current.kind === 'overview' ? applyRouteParamsPatch(current, validEntries) : current
}
