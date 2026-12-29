import { useSyncExternalStore } from 'react'
import { matchingTopic, subscribeStandbyDrafts, getStandbyDraft } from '../conversation/agent-standby/standby-drafts.js'
import { flushSync } from 'react-dom'
import { isPluginSummaryActive, type ConversationSummary } from '@helmx/protocol/browser'
import { conversationDraftProviders, conversationNewTopicTarget, draftGroupCatalog } from '../conversation/agent-standby/conversation-draft-scope.js'
import { getLastCreatedDraftScope } from '../conversation/last-created-draft-scope.js'
import { embeddedTopicEditor } from '../conversation/standby-focus.js'
import { createWebTranslator } from '../i18n/catalog.js'
import { isSameCommandFocus, resolveCommandFocus } from '../lib/command-focus.js'
import { coreRpc } from '../lib/api.js'
import { draftGroup } from '../lib/conversation-directory.js'
import { MAX_ANCESTRY_DEPTH } from '../conversation/ancestry-model.js'
import type { HelmxExternalStore } from '../lib/helmx-store.js'
import { agentSlot, agentStandbyTarget } from '../lib/target-path-model.js'
import { isSameResolvedTarget, type FocusedPanel, type ResolvedTarget } from '../lib/types.js'
import { readConversationDirectory, resolveConversationScope, scopedAgentTarget, type ConversationScope } from '../overview/conversation-groups.js'
import { getLastCreatedProfileId } from '../profiles/last-created-profile.js'
import { openNewTopic } from './new-topic-navigation.js'
import { resolveNotificationRootId } from './quiet-notify-model.js'
import { resolveNewTopicTarget } from './shortcuts-model.js'

interface TopicOptions {
  /** The surface issuing a local command. Global commands follow the focused pane. */
  source?: ResolvedTarget
  /** A group row names its own destination. Explicit null starts outside all groups. */
  scope?: ConversationScope | null
  profileId?: string
  panel?: FocusedPanel
  onNavigate?: () => void
  flush?: boolean
  blank?: boolean
}

export function defaultTopicProfile(store: HelmxExternalStore) {
  const fallback = resolveNewTopicTarget({
    profiles: store.getProfilesSlice().profiles, conversations: store.getConversationWorkingSet(), plugins: store.getPlugins(),
    sidebarItems: store.getGroupedUi().sidebarItems, locale: store.getLocale(),
  }, getLastCreatedProfileId(store.uiState))
  return fallback.kind === 'agent' ? fallback.profileId : undefined
}

type TopicMembership = { source: ConversationSummary; rootId: number; memberships: ReadonlyMap<string, string | null> }

/** Resolve explicit membership from the directory provider. */
export function contextualTopicTarget(store: HelmxExternalStore, options: TopicOptions = {}, lookup?: TopicMembership): ResolvedTarget | undefined {
  const source = options.source ?? resolveCommandFocus(store).target
  const items = store.getGroupedUi().sidebarItems
  const profile = options.profileId
  const standalone = (preferred?: string): ResolvedTarget => {
    const id = profile ?? preferred ?? defaultTopicProfile(store)
    return id ? agentStandbyTarget(id) : { kind: 'profiles' }
  }
  if (options.scope === null) return standalone()
  const fromScope = (scope: ConversationScope) => {
    if (!scope.group) return standalone()
    const group = draftGroup({ pluginId: scope.directory.pluginId, id: scope.group.id }, items, store.getPluginDoc)
    if (!group || group.archived) return
    const id = profile ?? group.profileId ?? defaultTopicProfile(store)
    return id ? scopedAgentTarget(id, { ...scope, group }) : { kind: 'profiles' as const }
  }
  if (options.scope) return fromScope(options.scope)
  if (source.kind === 'overview' && source.params?.scope === 'independent') return standalone()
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
      const draft = getStandbyDraft(source.draftId)
      const env = draft.envCustomized ? { nodeId: draft.envNodeId, cwd: draft.envCwd } : source
      if (!source.draftScope) return agentStandbyTarget(source.profileId, undefined, env)
      const group = draftGroup(source.draftScope, items, store.getPluginDoc)
      return group && !group.archived ? agentStandbyTarget(source.profileId, source.draftScope, env) : undefined
    }
    if (!source.draftScope) return standalone(source.profileId)
    const group = draftGroup(source.draftScope, items, store.getPluginDoc)
    return group && !group.archived ? agentStandbyTarget(profile ?? source.profileId, source.draftScope, group) : undefined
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
  const remembered = getLastCreatedDraftScope(store.uiState)
  if (remembered) {
    const providers = conversationDraftProviders(store).filter(({ pluginId }) => pluginId === remembered.pluginId)
    if (providers.length) {
      const group = draftGroup(remembered, items, store.getPluginDoc)
      if (group && !group.archived) {
        const id = profile ?? defaultTopicProfile(store)
        return id ? agentStandbyTarget(id, remembered, group) : { kind: 'profiles' }
      }
      if (providers.some(p => !draftGroupCatalog(p, store.getPluginDoc(`${p.pluginId}/${p.doc}`)))) return
    }
  }
  return standalone()
}

/** The sidebar only opens primary targets. Keep the global action for a focused split. */
export function matchesWorkspaceNewTopic(store: HelmxExternalStore, target: ResolvedTarget | null | undefined): boolean {
  if (target?.kind !== 'agent') return false
  const focus = resolveCommandFocus(store)
  if (focus.panel !== 'primary') return false
  const workspace = contextualTopicTarget(store, { source: focus.target })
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
    const memberships = new Map<string, string | null>()
    await Promise.all(point.map(async ({ pluginId, doc }) => {
      const { items } = await coreRpc.call('plugins.group_memberships', { pluginId, name: doc, conversationIds: [id] })
      const row = items[0]
      if (items.length === 1 && row?.conversationId === id && row.status === 'known' && (row.groupId === null || typeof row.groupId === 'string')) {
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

export function useCanOpenBlankTopic(store: HelmxExternalStore | null, options: TopicOptions = {}) {
  const target = store && contextualTopicTarget(store, options)
  return useSyncExternalStore(subscribeStandbyDrafts, () => target?.kind === 'agent' &&
    !!matchingTopic(target) && !matchingTopic(target, true), () => false)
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
  if (!options.blank && target.kind === 'agent' && target.draftScope) {
    const screen = (side: FocusedPanel) => side === 'split' ? store.getRightTarget() : store.getPrimaryTarget()
    const slot = agentSlot(target)
    const other = panel === 'primary' ? 'split' : 'primary'
    const selected = matchingTopic(target)?.draftId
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
        store.actions.setFocusedPanel(mounted.panel)
        return
      }
    }
  }
  openNewTopic({ target, panel, openTarget, store }, { flush: options.flush, blank: options.blank, onNavigate })
}
