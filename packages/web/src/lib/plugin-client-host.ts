import { createElement } from 'react'
import { assertValidPluginRoutePath, type PluginClientHostPort, type PluginSlotPortItem } from '@helmx/plugin-client'
import { createLocaleTranslator, parseNavigationTarget, type HelmxLocale, type LocaleTranslator } from '@helmx/protocol/browser'
import { defaultDraftScope, draftGroup } from './conversation-directory.js'
import { GroupActivityHost } from '../overview/GroupActivityHost.js'
import { ConversationDraft, EmbeddedConversation } from '../conversation/EmbeddedConversation.js'
import { GroupComposerHost } from '../conversation/GroupComposerHost.js'
import { ConversationActivityLine } from '../conversation/ConversationActivityLine.js'
import { mergeContextReferences, quoteMergeIssue } from '../conversation/context-references.js'
import { CodeBlockView, MarkdownView } from '../conversation/MarkdownView.js'
import { openWorkspaceFileVerified } from '../conversation/preview-blob-hooks.js'
import { openNewTopic } from '../shell/new-topic-navigation.js'
import { readComposerGroups } from '../conversation/composer-groups.js'
import { setRecoverableDraft } from '../conversation/composer-recovery.js'
import {
  canRestoreStandbyDraft, getStandbyDraft, mergeStandbyDraftAppendText, standbyDraftKey,
  updateStandbyDraft, type StandbyDraftState,
} from '../conversation/agent-standby/standby-drafts.js'
import { readSavedComposerDraft, standbyDraftScopeKey } from '../conversation/composer-persistence.js'
import { defaultTopicProfile } from '../shell/contextual-new-topic.js'
import { createWebTranslator } from '../i18n/catalog.js'
import { collectSlotItems } from '../ui/plugin-slot-model.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { assetsApi, getStoredToken, nodesApi, pluginsApi } from './api.js'
import type { HelmxExternalStore } from './helmx-store.js'
import { useConversationPage } from './store/use-conversation-query.js'
import { selectHostNodes, selectHostProfiles } from './store/zustand-state.js'
import { serverNow } from './server-clock.js'
import { agentStandbyTarget } from './target-path-model.js'
import { isNarrowViewportForSplit, isSameResolvedTarget, matchesUiScope } from './types.js'
import { createWorkbenchNavigation, resolveConversationSplit } from './workbench-navigation.js'
import { openWithAsk } from '../conversation/ask-dock-model.js'

export function createPluginClientHostPort(store: HelmxExternalStore): PluginClientHostPort {
  let cachedLocale: HelmxLocale | undefined
  let cachedTranslator: LocaleTranslator | undefined
  const getTranslate = (): LocaleTranslator => {
    const locale = store.getLocale()
    if (!cachedTranslator || cachedLocale !== locale) { cachedLocale = locale; cachedTranslator = createLocaleTranslator(locale) }
    return cachedTranslator
  }
  const resolveSplit = (prefer: boolean): boolean => prefer && !(store.getRightStage().tabs.length === 0 && isNarrowViewportForSplit())
  const resolveStandbyProfile = (profileId?: string): string => {
    const explicit = profileId?.trim()
    if (explicit) return explicit
    const preferred = defaultTopicProfile(store)
    if (!preferred) throw new Error('No selectable profile is available for a new conversation')
    return preferred
  }
  const sub = <T>(sel: (s: ReturnType<typeof store.zustand.getState>) => T, eq?: (a: T, b: T) => boolean) =>
    (listener: () => void) => store.zustand.subscribe(sel, () => listener(), eq ? { equalityFn: eq } : undefined)

  const { getConversationSummaryState, subscribeConversationSummaryState, reloadConversationSummary } = store.requestActions.conversationSummaries

  const membershipEpoch = ({ auth }: ReturnType<typeof store.getState>) => auth.authenticated && auth.sseConnected ? auth.kernelBootId ?? '' : null
  return {
    getGroupMembershipEpoch: () => membershipEpoch(store.getState()),
    subscribeGroupMemberships: sub(membershipEpoch),
    readGroupMemberships: store.actions.readGroupMemberships,
    useConversationPage,
    getAuthenticated: store.getAuthenticated,
    subscribeAuthenticated: sub((s) => s.auth.authenticated),
    getTheme: store.getTheme,
    getLocale: store.getLocale,
    getTranslate,
    subscribePrefs: sub((s) => s.prefs, (a, b) => a.theme === b.theme && a.locale === b.locale),
    getConversationWorkingSet: store.getConversationWorkingSet,
    subscribeConversationWorkingSet: sub((s) => s.live.conversations),
    getConversationSummaryState,
    subscribeConversationSummaryState,
    reloadConversationSummary,
    getConversationSummary: store.getConversationSummary,
    subscribeConversationSummary: store.subscribeConversationSummary,
    getConversationDetail: store.getConversationDetail,
    subscribeConversationDetail: store.subscribeConversationDetail,
    getConversationLive: store.getConversationLive,
    subscribeConversationLive: store.subscribeConversationLive,
    getConversationPendingAsks: store.getConversationPendingAsks,
    subscribeConversationPendingAsks: store.subscribeConversationPendingAsks,
    getLoadError: store.getLoadError,
    subscribeLoadError: store.subscribeLoadError,
    getPluginsSnapshot: store.getPluginsSnapshot,
    subscribePlugins: sub((s) => s.pluginsSnapshot),
    getModels: store.getHostModelsSlice,
    subscribeModels: sub((s) => s.hostModelsSlice),
    refreshModels: async () => { const res = await assetsApi.refreshModels(); await store.actions.refreshAssets(); return res },
    getNodes: () => selectHostNodes(store.getState()),
    subscribeNodes: sub(selectHostNodes),
    listNodeDirs: (nodeId, opts) => nodesApi.listDirs(nodeId, opts),
    getProfiles: () => selectHostProfiles(store.getState()),
    subscribeProfiles: sub(selectHostProfiles),
    getPluginDocValue: store.getPluginDoc,
    hasPluginDoc: store.hasPluginDoc,
    subscribePluginDoc: store.subscribePluginDoc,
    ensurePluginDoc: store.actions.ensurePluginDoc,
    retryPluginDoc: store.actions.retryPluginDoc,
    getPluginSessionDoc: store.actions.getPluginSessionDoc,
    subscribeSessionDoc: store.actions.subscribeSessionDoc,
    retainSessionDoc: store.actions.retainSessionDoc,
    getSessionDocState: store.actions.getSessionDocState,
    retrySessionDoc: store.actions.retrySessionDoc,
    subscribeActionCatalog: sub(s => s.catalog, (a, b) => a.actions === b.actions && a.assetsLoaded === b.assetsLoaded),
    isActionCatalogReady: () => store.getCatalogSlice().actions.length > 0 || store.getCatalogSlice().assetsLoaded,
    getActionManifest: id => store.getCatalogSlice().actions.find(action => `${action.pluginId}.${action.id}` === id),
    invokePluginAction: store.actions.invokePluginAction,
    fetchPluginRoute: async (pluginId, path, init) => {
      assertValidPluginRoutePath(path)
      const headers = new Headers(init?.headers)
      const token = getStoredToken()
      if (token) headers.set('Authorization', `Bearer ${token}`)
      else headers.delete('Authorization')
      const res = await fetch(`/api/plugins/${encodeURIComponent(pluginId)}/routes${path}`, { ...init, headers })
      if (res.status === 401 && res.headers.get('x-helmx-plugin-route') !== '1' && typeof window !== 'undefined' && store.getAuthenticated() && getStoredToken() === token) {
        window.dispatchEvent(new Event('helmx:unauthorized'))
      }
      return res
    },
    requestPluginChannelTicket: async (pluginId, channelId, scope) => {
      const headers = new Headers({ 'Content-Type': 'application/json' })
      const token = getStoredToken()
      if (token) headers.set('Authorization', `Bearer ${token}`)
      const res = await fetch(`/api/plugins/${encodeURIComponent(pluginId)}/channels/${encodeURIComponent(channelId)}/ticket`, {
        method: 'POST', credentials: 'same-origin', headers, body: JSON.stringify(scope ?? {}),
      })
      if (res.status === 401 && typeof window !== 'undefined' && store.getAuthenticated() && getStoredToken() === token) {
        window.dispatchEvent(new Event('helmx:unauthorized'))
      }
      if (!res.ok) {
        let message = `Channel ticket request failed (HTTP ${res.status})`
        try {
          const errBody = (await res.json()) as { error?: { message?: string } }
          if (typeof errBody?.error?.message === 'string' && errBody.error.message.trim()) message = errBody.error.message
        } catch { /* ignore */ }
        const err = new Error(message) as Error & { status?: number }
        err.status = res.status
        throw err
      }
      const body = (await res.json()) as { ticket?: unknown; expiresAt?: unknown }
      if (typeof body?.ticket !== 'string' || !body.ticket.trim()) throw new Error('Channel ticket response missing ticket')
      return { ticket: body.ticket, expiresAt: typeof body.expiresAt === 'number' ? body.expiresAt : Date.now() + 10_000 }
    },
    submitConversationInput: async (conversationId, input) => {
      await pluginsApi.invokeAction('core:conversations', 'send', { conversationId, ...input }, conversationId)
    },
    openTarget: (target, options, onNavigate) => {
      const link = parseNavigationTarget(target)
      const split = (link?.kind === 'screen' && options?.split === true && options.allowOverlay === true) || resolveSplit(link?.kind === 'conversation'
        ? resolveConversationSplit(store, link.conversationId, options?.split === true)
        : options?.split === true)
      const openOpts = {
        ...(split ? { split: true } : {}),
        ...(options?.tabMode !== undefined ? { tabMode: options.tabMode } : {}),
        ...(options?.history !== undefined ? { history: options.history } : {}),
        ...(options?.replaceTarget !== undefined ? { replaceTarget: options.replaceTarget } : {}),
      }
      const open = () => store.actions.openTarget(target, Object.keys(openOpts).length > 0 ? openOpts : undefined, onNavigate)
      const id = options?.askId
      const draft = options?.draft
      if (draft) {
        if (link?.kind !== 'conversation' || id !== undefined || (!draft.text.trim() && !draft.references?.length) || !getConversationSummaryState(link.conversationId)?.summary) {
          throw new Error('A draft requires an existing conversation target and text or references')
        }
        const merged = mergeContextReferences([], draft.references ?? [])
        const issue = quoteMergeIssue(merged, store.getLocale())
        if (issue) throw new Error(issue)
        const membership = readComposerGroups(store, link.conversationId)
        const groups = draft.expectedScope ? [draft.expectedScope] : membership.ready ? membership.groups : undefined
        setRecoverableDraft({ conversationId: link.conversationId, kind: 'prefill', text: draft.text,
          groups, attachments: [], references: merged.references })
      }
      openWithAsk(store, open, link?.kind === 'conversation' ? link.conversationId : undefined, id)
    },
    closeTarget: (target, options) => store.actions.closeTarget(target, options),
    openAgentStandby: (profileId, options) => {
      const items = store.getGroupedUi().sidebarItems
      const scope = options?.draftScope ?? defaultDraftScope(items, store.getPluginDoc)
      const project = scope && draftGroup(scope, items, store.getPluginDoc)
      const target = agentStandbyTarget(resolveStandbyProfile(profileId ?? project?.profileId), scope, options)
      const split = resolveSplit(options?.split === true)
      const hasRefs = Array.isArray(options?.references) && options.references.length > 0
      const hasAppend = typeof options?.appendText === 'string' && options.appendText.trim() !== ''
      const t = createWebTranslator(store.getLocale())
      if ((hasRefs || hasAppend) && scope && (!project || project.archived)) {
        store.actions.pushNotice({ type: 'notification', level: 'warning', title: t('composer.standby.prefillNotReady') })
        return false
      }
      if (options?.dialogTitle) {
        const merged = mergeContextReferences([], options.references ?? [])
        const issue = quoteMergeIssue(merged, store.getLocale())
        if (issue || store.getActiveModal()) {
          store.actions.pushNotice({ type: 'notification', level: 'error', title: issue || t('composer.standby.prefillNotReady') })
          return false
        }
        store.actions.setActiveModal({ kind: 'draft', title: options.dialogTitle, target,
          references: merged.references, text: options.appendText ?? '' })
        return true
      }
      const active = split ? store.getRightTarget() : store.getPrimaryTarget()
      if (options?.onlyIfEmpty && active?.kind === 'agent' && active.draftId && getStandbyDraft(active.draftId).envCustomized &&
          isSameResolvedTarget({ ...active, draftId: undefined }, target)) {
        store.actions.pushNotice({ type: 'notification', level: 'info', title: t('composer.standby.prefillCustomEnv') })
        return false
      }
      return openNewTopic({
        target, panel: split ? 'split' : 'primary', openTarget: store.actions.openTarget,
        store,
      }, {
        flush: false, caret: 'end',
        prefill: (coordinate) => {
          if (!hasRefs && !hasAppend) return true
          const draftKey = standbyDraftKey(coordinate)
          const cur = getStandbyDraft(draftKey)
          // A plugin can prefill a restored tab before its composer has mounted.
          const restorable = canRestoreStandbyDraft(cur)
          const saved = restorable ? readSavedComposerDraft(store.uiState, standbyDraftScopeKey(draftKey)) : null
          if (options?.onlyIfEmpty && (saved || !restorable || cur.inputMeta || cur.envCustomized)) {
            const title = cur.envCustomized ? 'composer.standby.prefillCustomEnv' : 'composer.standby.prefillPreserved'
            store.actions.pushNotice({ type: 'notification', level: 'info', title: t(title) })
            return false
          }
          if (cur.sending || cur.pendingRequest || cur.conversationId !== undefined) return false
          const patch: Partial<StandbyDraftState> = saved ? { text: saved.text, references: saved.references } : {}
          if (hasRefs && options?.references) {
            const m = mergeContextReferences(patch.references ?? cur.references, options.references)
            const issue = quoteMergeIssue(m, store.getLocale())
            if (issue) { store.actions.pushNotice({ type: 'notification', level: 'error', title: issue }); return false }
            if (m.changed) patch.references = m.references
          }
          if (hasAppend && options?.appendText !== undefined) {
            const m = mergeStandbyDraftAppendText(patch.text ?? cur.text, options.appendText, options.dedupeToken)
            if (m.changed) { patch.text = m.text; patch.templateSession = undefined }
          }
          if (Object.keys(patch).length === 0) return !options?.onlyIfEmpty
          if (options?.onlyIfEmpty) {
            patch.error = null
            patch.uneditedPrefill = true
          }
          updateStandbyDraft(draftKey, patch)
          return true
        },
      })
    },
    openConversationInSplit: (id, entryId, askId, onNavigate) => openWithAsk(store, () => {
      if (entryId === undefined) {
        store.actions.openRightConversation(id)
        onNavigate?.()
      } else store.actions.openTarget({ kind: 'conversation', conversationId: id, entryId }, { split: true }, onNavigate)
    }, id, askId),
    openArtifactPreview: (artifactId, conversationId, mode) => store.actions.openArtifactPreview({ artifactId, ...(mode ? { mode } : {}), ...(conversationId !== undefined ? { conversationId } : {}) }),
    openWorkspaceFile: opts => openWorkspaceFileVerified(store, opts),
    workbenchNavigation: createWorkbenchNavigation(store),
    openWorkbench: (opts, onNavigate) => store.actions.openRightWorkbench(opts, onNavigate),
    setWorkbenchOpen: (open) => store.actions.setWorkbenchOpen(open),
    setWorkbenchTab: (tab) => store.actions.setWorkbenchTab(tab),
    notify: (message, tone, conversationId, opts) =>
      store.actions.pushNotice({
        type: 'notification',
        level: tone,
        title: message,
        source: 'plugin',
        ...(opts?.body !== undefined ? { body: opts.body } : {}),
        ...(opts?.view !== undefined ? { view: opts.view } : {}),
        ...(opts?.tag !== undefined ? { tag: opts.tag } : {}),
        ...(conversationId !== undefined && tone !== 'success' && opts?.view === undefined ? { target: { kind: 'conversation', conversationId } } : {}),
      }),
    loadConversationDetail: store.actions.loadConversationDetail,
    getServerNow: serverNow,
    slots: {
      collectItems: (qualifiedName, conversationId, scopeTarget) => {
        // A query may already reflect a scope change that the live catalog hasn't received yet.
        const target = conversationId === undefined || scopeTarget?.id === conversationId ? scopeTarget
          : store.getConversationSummary(conversationId) ?? store.getConversationDetail(conversationId) ?? scopeTarget
        return collectSlotItems(store.getGroupedUi().pluginSlots, qualifiedName, (scope) => matchesUiScope(target, scope))
          .map((item): PluginSlotPortItem => ({ pluginId: item.pluginId, contributionId: item.spec.id, spec: item.spec }))
      },
      renderItem: (item, opts) => createElement(PluginUiView, { pluginId: item.pluginId, spec: item.spec, slotProps: opts.slotProps, conversationId: opts.conversationId, composer: opts.composer, quiet: opts.quiet, label: opts.label }),
    },
    groupActivity: GroupActivityHost,
    groupComposer: GroupComposerHost,
    conversationDraft: ConversationDraft,
    conversationPane: EmbeddedConversation,
    conversationActivityLine: ConversationActivityLine,
    markdown: { view: MarkdownView, codeBlock: CodeBlockView },
  }
}
