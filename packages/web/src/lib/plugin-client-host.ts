/**
 * 宿主端口适配器：把真实 HelmxExternalStore 适配为 @helmx/plugin-client 的
 * 稳定句柄 PluginClientHostPort（SDK 唯一宿主注入面；SDK 不反向依赖任何 web 实现）。
 * 该句柄是 SDK 侧窄能力端口（Auth / Prefs / Clock / Conversation / Plugins / Models /
 * Nodes / Profiles / Docs / Action / Navigation / Render）的扁平组合：宿主仍只注入
 * 一个对象，下列分区注释与各窄端口一一对应，新增能力必须归入对应分区。
 *
 * - 每个 store 实例构造一次稳定句柄，永不随流式帧或业务状态更新重建；
 * - 所有数据读取均以按域/按 key 的 `get* + subscribe*` 订阅对暴露给 SDK 的
 *   `useSyncExternalStore` hooks，`conversationLives` token 帧仅唤醒订阅该
 *   精确会话 live 流的组件，彻底阻断无关插件与 SDK 控件的级联重渲染；
 * - 模型目录（assetsLoaded 三态）、URL Hash 屏位置（screenLocation）、
 *   宿主标准后台在途快照（conversationBackground）全部绑定真实 store 派生切片；
 * - submitConversationInput 走真实 conversationsApi.submitInput（origin: agent）；
 * - slots：匹配/排序复用 plugin-slot-model（宿主逻辑），单项渲染委托 PluginUiView；
 * - markdown：注入宿主标准 MarkdownView / CodeBlockView（产物链接、代码块扩展、
 *   流式分块），SDK 侧 MarkdownView/CodeBlockView 仅做端口转发。
 */
import { createElement } from 'react'
import { createLocaleTranslator, type HelmxLocale, type LocaleTranslator } from '@helmx/protocol/browser'
import { assertValidPluginRoutePath, type PluginClientHostPort, type PluginSlotPortItem } from '@helmx/plugin-client'
import { assetsApi, conversationsApi, getStoredToken, nodesApi } from './api.js'
import type { HelmxExternalStore } from './helmx-store.js'
import { serverNow } from './server-clock.js'
import { MarkdownView, CodeBlockView } from '../conversation/MarkdownView.js'
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
import {
  getStandbyDraft,
  mergeStandbyDraftAppendText,
  standbyDraftKey,
  updateStandbyDraft,
  type StandbyDraftState,
} from '../conversation/standby-model.js'
import { mergeContextReferences } from '../conversation/context-references.js'
import { PluginUiView } from '../ui/PluginUiView.js'
import { collectSlotItems } from '../ui/plugin-slot-model.js'
import { openWorkspaceFileVerified } from '../conversation/preview-modal/workspace-file-opener.js'
import { createWebTranslator } from '../i18n/catalog.js'
import { isNarrowViewportForSplit, matchesUiScope } from './types.js'

/** 从真实 HelmxExternalStore 构造引用稳定的宿主端口句柄（单 store 生命周期内构造一次即可）。 */
export function createPluginClientHostPort(store: HelmxExternalStore): PluginClientHostPort {
  let cachedLocale: HelmxLocale | undefined
  let cachedTranslator: LocaleTranslator | undefined
  const getTranslate = (): LocaleTranslator => {
    const locale = store.getLocale()
    if (cachedTranslator === undefined || cachedLocale !== locale) {
      cachedLocale = locale
      cachedTranslator = createLocaleTranslator(locale)
    }
    return cachedTranslator
  }

  const resolveEffectiveSplit = (preferSplit: boolean): boolean =>
    preferSplit && !(store.getRightStage().tabs.length === 0 && isNarrowViewportForSplit())

  return {
    // ---- PluginClientAuthPort / PluginClientPrefsPort ----
    getAuthenticated: store.getAuthenticated,
    subscribeAuthenticated: (listener) => store.zustand.subscribe((s) => s.auth.authenticated, () => listener()),
    getTheme: store.getTheme,
    getLocale: store.getLocale,
    getTranslate,
    subscribePrefs: (listener) =>
      store.zustand.subscribe(
        (s) => s.prefs,
        () => listener(),
        { equalityFn: (a, b) => a.theme === b.theme && a.locale === b.locale },
      ),

    // ---- PluginClientConversationPort (incl. keyed load errors) ----
    getConversations: store.getConversations,
    subscribeConversations: (listener) => store.zustand.subscribe((s) => s.live.conversations, () => listener()),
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

    // ---- PluginClientPluginsPort ----
    getPluginsSnapshot: store.getPluginsSnapshot,
    subscribePlugins: (listener) => store.zustand.subscribe((s) => s.pluginsSnapshot, () => listener()),

    // ---- PluginClientModelsPort (three-state assetsLoaded gate) ----
    getModels: store.getHostModelsSlice,
    subscribeModels: (listener) => store.zustand.subscribe((s) => s.hostModelsSlice, () => listener()),
    refreshModels: async (): Promise<{ errors?: Record<string, string> }> => {
      const res = await assetsApi.refreshModels()
      await store.actions.refreshAssets()
      return { errors: res.errors ?? {} }
    },

    // ---- PluginClientNodesPort (three-state nodesLoaded gate) ----
    getNodes: store.getHostNodesSlice,
    subscribeNodes: (listener) => store.zustand.subscribe((s) => s.hostNodesSlice, () => listener()),
    listNodeDirs: (nodeId, opts) => nodesApi.listDirs(nodeId, opts),

    // ---- PluginClientProfilesPort (three-state profilesLoaded gate) ----
    getProfiles: store.getHostProfilesSlice,
    subscribeProfiles: (listener) => store.zustand.subscribe((s) => s.hostProfilesSlice, () => listener()),

    // ---- PluginClientDocsPort ----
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

    // ---- PluginClientActionPort ----
    invokePluginAction: store.actions.invokePluginAction,
    fetchPluginRoute: async (pluginId, path, init) => {
      assertValidPluginRoutePath(path)
      const url = `/api/plugins/${encodeURIComponent(pluginId)}/routes${path}`
      const headers = new Headers(init?.headers)
      const token = getStoredToken()
      if (token) {
        headers.set('Authorization', `Bearer ${token}`)
      } else {
        headers.delete('Authorization')
      }
      const res = await fetch(url, { ...init, headers })
      if (
        res.status === 401 &&
        res.headers.get('x-helmx-plugin-route') !== '1' &&
        typeof window !== 'undefined' &&
        store.getAuthenticated() &&
        getStoredToken() === token
      ) {
        window.dispatchEvent(new Event('helmx:unauthorized'))
      }
      return res
    },
    requestPluginChannelTicket: async (pluginId, channelId, scope) => {
      const url = `/api/plugins/${encodeURIComponent(pluginId)}/channels/${encodeURIComponent(channelId)}/ticket`
      const headers = new Headers({ 'Content-Type': 'application/json' })
      const token = getStoredToken()
      if (token) {
        headers.set('Authorization', `Bearer ${token}`)
      }
      const res = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify(scope ?? {}),
      })
      if (
        res.status === 401 &&
        typeof window !== 'undefined' &&
        store.getAuthenticated() &&
        getStoredToken() === token
      ) {
        window.dispatchEvent(new Event('helmx:unauthorized'))
      }
      if (!res.ok) {
        let message = `Channel ticket request failed (HTTP ${res.status})`
        try {
          const errBody = (await res.json()) as { error?: { message?: string } }
          if (typeof errBody?.error?.message === 'string' && errBody.error.message.trim() !== '') {
            message = errBody.error.message
          }
        } catch {
          // Ignore non-JSON error body.
        }
        const err = new Error(message) as Error & { status?: number }
        err.status = res.status
        throw err
      }
      const body = (await res.json()) as { ticket?: unknown; expiresAt?: unknown }
      if (typeof body?.ticket !== 'string' || body.ticket.trim() === '') {
        throw new Error('Channel ticket response missing ticket')
      }
      return {
        ticket: body.ticket,
        expiresAt: typeof body.expiresAt === 'number' ? body.expiresAt : Date.now() + 10_000,
      }
    },
    submitConversationInput: async (conversationId, input) => {
      await conversationsApi.submitInput(conversationId, {
        text: input.text,
        origin: input.origin,
        ...(input.whenBusy !== undefined ? { whenBusy: input.whenBusy } : {}),
      })
    },
    // ---- PluginClientNavigationPort ----
    openTarget: (target, options) => {
      const effectiveSplit = resolveEffectiveSplit(options?.split === true)
      const openOpts: {
        split?: boolean
        tabMode?: 'preview' | 'pinned'
        history?: 'push' | 'replace'
        replaceTarget?: string
      } = {}
      if (effectiveSplit) openOpts.split = true
      if (options?.tabMode !== undefined) openOpts.tabMode = options.tabMode
      if (options?.history !== undefined) openOpts.history = options.history
      if (options?.replaceTarget !== undefined) openOpts.replaceTarget = options.replaceTarget
      return store.actions.openTarget(
        target,
        Object.keys(openOpts).length > 0 ? openOpts : undefined,
      )
    },
    closeTarget: (target, options) => {
      store.actions.closeTarget(target, options)
    },
    openAgentStandby: (profileId, options) => {
      const trimmedProfileId = typeof profileId === 'string' ? profileId.trim() : ''
      if (trimmedProfileId === '') {
        throw new Error('openAgentStandby requires a non-empty profileId')
      }
      // Optional node / cwd binding: blank strings are ignored so callers can forward raw inputs.
      const nodeId = typeof options?.nodeId === 'string' && options.nodeId.trim() !== '' ? options.nodeId.trim() : undefined
      const cwd = typeof options?.cwd === 'string' && options.cwd.trim() !== '' ? options.cwd.trim() : undefined
      const effectiveSplit = resolveEffectiveSplit(options?.split === true)
      const panel: 'primary' | 'split' = effectiveSplit ? 'split' : 'primary'
      const hasReferences = Array.isArray(options?.references) && options.references.length > 0
      const hasAppendText = typeof options?.appendText === 'string' && options.appendText.trim() !== ''
      if (hasReferences || hasAppendText) {
        // The draft coordinate must match the pane's own key (panel + profileId + env), otherwise the
        // staged text would land on an env-less draft that the bound standby pane never reads.
        const draftKey = standbyDraftKey({ panel, profileId: trimmedProfileId, nodeId, cwd })
        const currentDraft = getStandbyDraft(draftKey)
        if (!currentDraft.sending && currentDraft.conversationId === undefined) {
          const patch: Partial<StandbyDraftState> = {}
          if (hasReferences && options?.references !== undefined) {
            const mergedRefs = mergeContextReferences(currentDraft.references, options.references)
            if (mergedRefs.changed) {
              patch.references = mergedRefs.references
            }
          }
          if (hasAppendText && options?.appendText !== undefined) {
            const merged = mergeStandbyDraftAppendText(
              currentDraft.text,
              options.appendText,
              options.dedupeToken,
            )
            if (merged.changed) {
              patch.text = merged.text
              patch.templateSession = undefined
            }
          }
          if (Object.keys(patch).length > 0) {
            updateStandbyDraft(draftKey, patch)
          }
        }
      }
      openStandbyWithFocus(
        { panel, profileId: trimmedProfileId, caret: 'end' },
        () =>
          store.actions.openTarget(
            {
              kind: 'agent',
              profileId: trimmedProfileId,
              ...(nodeId !== undefined ? { nodeId } : {}),
              ...(cwd !== undefined ? { cwd } : {}),
            },
            effectiveSplit ? { split: true } : undefined,
          ),
        { flush: false },
      )
    },
    openConversationDrawer: (conversationId) => store.actions.openRightConversation(conversationId),
    openArtifactPreview: (artifactId, conversationId) =>
      store.actions.openArtifactPreview({
        artifactId,
        ...(conversationId !== undefined ? { conversationId } : {}),
      }),
    openWorkspaceFile: async (options) => {
      const res = await openWorkspaceFileVerified(
        {
          conversationId: options.conversationId,
          path: options.path,
          ...(options.startLine !== undefined ? { startLine: options.startLine } : {}),
          ...(options.endLine !== undefined ? { endLine: options.endLine } : {}),
        },
        {
          openFilePreview: store.actions.openFilePreview,
          pushNotice: store.actions.pushNotice,
          t: createWebTranslator(store.getLocale()),
        },
      )
      return res.ok
    },
    openWorkbench: (options) => store.actions.openRightWorkbench(options),
    setWorkbenchOpen: (open) => store.actions.setWorkbenchOpen(open),
    setWorkbenchTab: (tab) => store.actions.setWorkbenchTab(tab),
    notify: (message, tone, conversationId, options) =>
      store.actions.pushNotice({
        type: 'notification',
        level: tone === 'warning' ? 'warning' : tone === 'error' ? 'error' : 'info',
        title: message,
        ...(options?.body !== undefined ? { body: options.body } : {}),
        ...(options?.view !== undefined ? { view: options.view } : {}),
        ...(options?.tag !== undefined ? { tag: options.tag } : {}),
        ...(conversationId !== undefined && options?.view === undefined
          ? { target: { kind: 'conversation', conversationId } }
          : {}),
      }),

    // ---- PluginClientConversationPort: detail loading ----
    loadConversationDetail: store.actions.loadConversationDetail,

    // ---- PluginClientClockPort: calibrated server clock ----
    getServerNow: serverNow,

    // ---- PluginClientRenderPort: sub-slots ----
    slots: {
      collectItems: (qualifiedName, conversationId, scopeTarget) => {
        const conversation =
          conversationId !== undefined
            ? (store.getConversationSummary(conversationId) ?? store.getConversationDetail(conversationId))
            : undefined
        const effectiveScopeTarget = conversation ?? scopeTarget
        return collectSlotItems(
          store.getGroupedUi().pluginSlots,
          qualifiedName,
          (scope) => matchesUiScope(effectiveScopeTarget, scope),
        ).map((item): PluginSlotPortItem => ({ pluginId: item.pluginId, contributionId: item.spec.id, spec: item.spec }))
      },
      renderItem: (item, options) =>
        createElement(PluginUiView, {
          pluginId: item.pluginId,
          spec: item.spec,
          slotProps: options.slotProps,
          conversationId: options.conversationId,
          composer: options.composer,
          label: options.label,
        }),
    },

    // ---- PluginClientRenderPort: markdown rendering ----
    markdown: {
      view: MarkdownView,
      codeBlock: CodeBlockView,
    },
  }
}
