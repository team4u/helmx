import { flushSync } from 'react-dom'
import { isPluginSummaryActive } from '@helmx/protocol/browser'
import { conversationDraftProviders, conversationNewTopicTarget } from '../conversation/agent-standby/conversation-draft-scope.js'
import { getLastCreatedDraftScope } from '../conversation/last-created-draft-scope.js'
import { embeddedTopicEditor } from '../conversation/standby-focus.js'
import { createWebTranslator } from '../i18n/catalog.js'
import { isSameCommandFocus, resolveCommandFocus } from '../lib/command-focus.js'
import { draftGroup, readGroupDirectory } from '../lib/conversation-directory.js'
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
}

export function defaultTopicProfile(store: HelmxExternalStore) {
  const fallback = resolveNewTopicTarget({
    profiles: store.getProfilesSlice().profiles, conversations: store.getConversations(), plugins: store.getPlugins(),
    sidebarItems: store.getGroupedUi().sidebarItems, locale: store.getLocale(),
  }, getLastCreatedProfileId(store.uiState))
  return fallback.kind === 'agent' ? fallback.profileId : undefined
}

/** Resolve explicit membership from live plugin directories, never from the working directory. */
export function contextualTopicTarget(store: HelmxExternalStore, options: TopicOptions = {}): ResolvedTarget | undefined {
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
    const c = store.getConversationSummary(source.conversationId) ?? store.getConversationDetail(source.conversationId)
    if (!c) return
    const root = resolveNotificationRootId(store.zustand.getState().summaryById, c.parentConversationId ?? c.id)
    const providers = conversationDraftProviders(store)
    if (providers.some(({ pluginId, doc }) => !readGroupDirectory(store.getPluginDoc(`${pluginId}/${doc}`)))) return
    return conversationNewTopicTarget({ id: root, profileId: profile ?? c.profileId }, providers, store.getPluginDoc)
  }
  if (source.kind === 'agent') {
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
      if (providers.some(({ pluginId, doc }) => !readGroupDirectory(store.getPluginDoc(`${pluginId}/${doc}`)))) return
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
    if (missing.length) {
      const nav = store.getNavSlice()
      await Promise.all(missing.map(({ pluginId, doc }) => ensurePluginDoc(pluginId, doc)))
      if (nav !== store.getNavSlice() || !isSameCommandFocus(focus, resolveCommandFocus(store))) return
      target = contextualTopicTarget(store, origin)
    }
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
    const find = (side: FocusedPanel) => embeddedTopicEditor(store, side, slot)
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
  openNewTopic({ target, panel, openTarget, t, pushNotice, store }, { flush: options.flush, onNavigate })
}
