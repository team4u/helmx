import { matchingTopic, resetEmptyTopicModel, topicById } from '../conversation/agent-standby/standby-drafts.js'
import { flushSync } from 'react-dom'
import { DEFAULT_PROFILE_ID, isPluginSummaryActive, type ConversationSummary } from '@helmx/protocol/browser'
import { conversationDraftProviders, conversationNewTopicTarget, draftGroupCatalog } from '../conversation/agent-standby/conversation-draft-scope.js'
import { embeddedTopicEditor } from '../conversation/standby-focus.js'
import { createWebTranslator } from '../i18n/catalog.js'
import { isSameCommandFocus, resolveCommandFocus } from '../lib/command-focus.js'
import { coreRpc } from '../lib/api.js'
import { defaultDraftScope, draftGroup } from '../lib/conversation-directory.js'
import { MAX_ANCESTRY_DEPTH } from '../conversation/ancestry-model.js'
import type { HelmxExternalStore } from '../lib/helmx-store.js'
import { agentSlot, agentStandbyTarget, type AgentTarget } from '../lib/target-path-model.js'
import { isSameResolvedTarget, type FocusedPanel, type ResolvedTarget } from '../lib/types.js'
import { readConversationDirectory, resolveConversationScope, groupDraftScope, type ConversationScope } from '../overview/conversation-groups.js'
import { openNewTopic } from './new-topic-navigation.js'
import { resolveNotificationRootId } from './quiet-notify-model.js'
import { resolveNewTopicTarget } from './shortcuts-model.js'

interface TopicOptions {
  /** The surface issuing a local command. Global commands follow the focused pane. */
  source?: ResolvedTarget
  scope?: ConversationScope
  profileId?: string
  panel?: FocusedPanel
  onNavigate?: () => void
  flush?: boolean
}

export function defaultTopicProfile(store: HelmxExternalStore) {
  const fallback = resolveNewTopicTarget({
    profiles: store.getProfilesSlice().profiles, conversations: store.getConversationWorkingSet(), plugins: store.getPlugins(),
    sidebarItems: store.getGroupedUi().sidebarItems, locale: store.getLocale(),
  }, DEFAULT_PROFILE_ID)
  return fallback.kind === 'agent' ? fallback.profileId : undefined
}

export function newTopicPreset(store: HelmxExternalStore, preset: Partial<Omit<AgentTarget, 'kind' | 'draftId'>>, getDoc = store.getPluginDoc) {
  const { draftScope } = preset
  const group = draftScope && draftGroup(draftScope, store.getGroupedUi().sidebarItems, getDoc)
  if (draftScope && (!group || group.archived)) return
  const profileId = preset.profileId ?? group?.profileId ?? defaultTopicProfile(store)
  return profileId ? agentStandbyTarget(profileId, draftScope, preset) : { kind: 'profiles' as const }
}

type TopicMembership = { source: ConversationSummary; rootId: number; memberships: ReadonlyMap<string, string> }

/** Resolve explicit membership from the directory provider. */
export function contextualTopicTarget(store: HelmxExternalStore, options: TopicOptions = {}, lookup?: TopicMembership): ResolvedTarget | undefined {
  const source = options.source ?? resolveCommandFocus(store).target
  const items = store.getGroupedUi().sidebarItems
  const profile = options.profileId
  const defaultTarget = (preferred?: string): ResolvedTarget | undefined => {
    const scope = defaultDraftScope(items, store.getPluginDoc)
    if (!scope && conversationDraftProviders(store).some(p => p.pointMembership)) return
    return newTopicPreset(store, { draftScope: scope, profileId: profile ?? preferred })
  }
  const fromScope = (scope: ConversationScope) => newTopicPreset(store, { draftScope: groupDraftScope(scope), profileId: profile })
  if (options.scope) return fromScope(options.scope)
  if (source.kind === 'conversation') {
    const c = store.getConversationSummary(source.conversationId) ?? store.getConversationDetail(source.conversationId) ?? lookup?.source
    if (!c) return
    const root = lookup?.rootId ?? resolveNotificationRootId(store.zustand.getState().summaryById, c.parentConversationId ?? c.id)
    const providers = conversationDraftProviders(store)
    if (providers.some(p => !draftGroupCatalog(p, store.getPluginDoc(`${p.pluginId}/${p.doc}`)))) return
    return conversationNewTopicTarget({ id: root, profileId: profile ?? c.profileId }, providers, store.getPluginDoc, lookup?.memberships)
  }
  if (source.kind === 'agent') {
    if (source.draftId && (!profile || profile === source.profileId)) {
      const current = topicById(source.draftId) ?? agentStandbyTarget(source.profileId, source.draftScope, source)
      if (!current.draftScope) return current
      const group = draftGroup(current.draftScope, items, store.getPluginDoc)
      return group && !group.archived ? current : undefined
    }
    if (!source.draftScope) return defaultTarget(source.profileId)
    const group = draftGroup(source.draftScope, items, store.getPluginDoc)
    return group && !group.archived ? agentStandbyTarget(profile ?? source.profileId, source.draftScope, source) : undefined
  }
  if (source.kind === 'screen' || (source.kind === 'overview' && source.params?.scope)) {
    for (const item of items) {
      const { pluginId, spec } = item
      const config = spec.conversationGroups
      if (!config || !store.getPlugins().some(p => p.id === pluginId && isPluginSummaryActive(p))) continue
      const directory = readConversationDirectory(item, store.getPluginDoc(`${pluginId}/${config.doc}`), store.getLocale())
      if (source.kind === 'overview') {
        const scope = directory && resolveConversationScope([directory], source.params?.scope)
        if (scope) return fromScope(scope)
      } else if (source.pluginId === pluginId && source.params?.[config.groupParam]) {
        if (!directory) return
        if (directory.target.screenId !== source.screenId) continue
        const group = directory.groups.get(source.params[config.groupParam]!)
        return group && fromScope({ directory, group })
      }
    }
    if (source.kind === 'overview') return
  }
  return defaultTarget()
}

/** The sidebar only opens primary targets. Keep the global action for a focused split. */
export function matchesWorkspaceNewTopic(store: HelmxExternalStore, target: ResolvedTarget | null | undefined): boolean {
  if (target?.kind !== 'agent') return false
  const focus = resolveCommandFocus(store)
  if (focus.panel !== 'primary') return false
  const workspace = contextualTopicTarget(store, { source: focus.target })
  if (workspace?.kind === 'agent' && workspace.draftId) return matchingTopic(target, store)?.draftId === workspace.draftId
  return !!workspace && isSameResolvedTarget(workspace, target)
}

async function pointTopicMembership(store: HelmxExternalStore, sourceId: number): Promise<TopicMembership | undefined> {
  const providers = conversationDraftProviders(store)
  const point = providers.filter(p => p.pointMembership)
  if (!point.length || !store.getAuthSlice().sseConnected) return
  const catalogs = providers.map(p => store.getPluginDoc(`${p.pluginId}/${p.doc}`))
  if (providers.some((p, index) => !draftGroupCatalog(p, catalogs[index]))) return
  const bootId = store.getAuthSlice().kernelBootId
  const path: ConversationSummary[] = []
  const visited = new Set<number>()
  let id = sourceId
  try {
    for (let depth = 0; depth < MAX_ANCESTRY_DEPTH && !visited.has(id); depth++) {
      visited.add(id)
      const row = store.getConversationSummary(id) ?? store.getConversationDetail(id) ??
        (await store.requestActions.conversationSummaries.readConversationSummaries([id])).get(id)
      if (!row) return
      path.push(row)
      if (row.parentConversationId === undefined) break
      id = row.parentConversationId
    }
    if (!path.length || path.at(-1)?.parentConversationId !== undefined) return
    const memberships = new Map<string, string>()
    await Promise.all(point.map(async ({ pluginId, doc }) => {
      const { items } = await coreRpc.call('plugins.group_memberships', { pluginId, name: doc, conversationIds: [id] })
      const row = items[0]
      if (items.length === 1 && row?.conversationId === id && row.status === 'known' && typeof row.groupId === 'string') {
        memberships.set(`${pluginId}/${doc}`, row.groupId)
      }
    }))
    if (!store.getAuthSlice().sseConnected || store.getAuthSlice().kernelBootId !== bootId || memberships.size !== point.length) return
    const latest = conversationDraftProviders(store)
    if (latest.length !== providers.length || providers.some((p, i) => {
      const current = latest[i]
      return current?.pluginId !== p.pluginId || current.doc !== p.doc || current.pointMembership !== p.pointMembership ||
        store.getPluginDoc(`${p.pluginId}/${p.doc}`) !== catalogs[i]
    })) return
    if (path.some(row => {
      const live = store.getConversationSummary(row.id)
      return store.isConversationKnownDeleted(row.id) || (live && live.parentConversationId !== row.parentConversationId)
    })) return
    return { source: path[0]!, rootId: id, memberships }
  } catch { return }
}

export async function startNewTopic(store: HelmxExternalStore | null, options: TopicOptions = {}) {
  if (!store) return
  const t = createWebTranslator(store.getLocale())
  const { openTarget, pushNotice, ensurePluginDoc } = store.actions
  const focus = resolveCommandFocus(store)
  const source = options.source ?? focus.target
  const origin = { ...options, source }
  let target = contextualTopicTarget(store, origin)
  if (!target && options.scope === undefined) {
    const missing = conversationDraftProviders(store).filter(({ pluginId, doc }) => !store.hasPluginDoc(`${pluginId}/${doc}`))
    const nav = store.getNavSlice()
    if (missing.length) await Promise.all(missing.map(({ pluginId, doc }) => ensurePluginDoc(pluginId, doc)))
    if (nav !== store.getNavSlice() || !isSameCommandFocus(focus, resolveCommandFocus(store))) return
    const lookup = source.kind === 'conversation' ? await pointTopicMembership(store, source.conversationId) : undefined
    if (nav !== store.getNavSlice() || !isSameCommandFocus(focus, resolveCommandFocus(store))) return
    target = contextualTopicTarget(store, origin, lookup)
  }
  if (!target) {
    pushNotice({ type: 'notification', level: 'error', title: t('shell.scope.loadFailed') })
    return
  }
  const panel = options.panel ?? focus.panel
  let onNavigate = options.onNavigate
  if (target.kind === 'agent' && target.draftScope) {
    const screen = (side: FocusedPanel) => side === 'split' ? store.getRightTarget() : store.getPrimaryTarget()
    const slot = agentSlot(target)
    const other = panel === 'primary' ? 'split' : 'primary'
    const selected = target.draftId ?? matchingTopic(target, store)?.draftId
    const find = (side: FocusedPanel) => {
      const editor = embeddedTopicEditor(store, side, slot)
      return !selected || editor?.key === selected ? editor : undefined
    }
    const editor = () => find(panel) ?? find(other)
    const mounted = editor()
    if (mounted) {
      const origin = screen(panel)
      const companion = screen(other)
      // Close the drawer or picker before focusing. Until this commit the main pane is inert.
      flushSync(() => onNavigate?.())
      onNavigate = undefined
      if (!isSameResolvedTarget(origin, screen(panel)) || !isSameResolvedTarget(companion, screen(other)) || mounted !== editor()) return
      if (mounted.focus()) {
        resetEmptyTopicModel(mounted.key)
        store.actions.setFocusedPanel(mounted.panel)
        return
      }
    }
  }
  openNewTopic({ target, panel, openTarget, store }, {
    flush: options.flush, onNavigate,
    prefill: ({ draftId }) => {
      if (draftId) resetEmptyTopicModel(draftId)
      return true
    },
  })
}
