import * as React from 'react'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { isPluginSummaryActive, type ConversationSummary, type ConversationTreeQuery, type HelmxSnapshot, type PluginSummary, type PluginUiContribution, type Profile } from '@helmx/protocol'
import type { SseFrameSender } from './sse-stream.js'
import { modelRoutes, snapshotRoute } from './shell-api.js'
import { mountDomRoot, waitForCondition, type MountedDomRoot } from './dom-harness.js'
import { stubFetchJson, type FetchJsonStubHandle, type RecordedFetchCall } from './fetch-stub.js'
import { makeConversation } from './fixtures.js'
import { archiveQueryResponse } from './overview-harness.js'
import { isApplePlatform, SIDEBAR_COLLAPSED_STORAGE_KEY, type HelmxShortcutDetail } from '../../src/shell/shortcuts-model.js'
import { resetStandbyDrafts } from '../../src/conversation/agent-standby/standby-drafts.js'
import { clearWindowUiStateStorage } from './store.js'

export interface FetchHarnessOptions {
  authenticated?: boolean
  conversations?: ConversationSummary[]
  profiles?: Profile[]
  plugins?: PluginSummary[]
  ui?: PluginUiContribution[]
  pluginDocs?: HelmxSnapshot['pluginDocs']
  onActionPost?: (url: string) => void
}

export const makeShortcutConversation = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation({ id, title: `测试会话 ${id}`, createdAt: id, updatedAt: id, ...overrides })

export const planCommand = (pluginId = 'ext:plan-like', id = 'toggle-mode'): PluginUiContribution[] => [{
  pluginId, surface: 'commandPalette',
  spec: { id, title: { en: 'Toggle Plan mode', 'zh-CN': '切换计划模式' }, shortcut: 'Ctrl+.', actionId: 'toggle', scope: {} },
}]

type ShortcutFilter = (detail: HelmxShortcutDetail) => boolean
export async function withShortcutListener(
  run: (events: HelmxShortcutDetail[]) => Promise<void> | void,
  options: { claim?: ShortcutFilter; observe?: ShortcutFilter } = {},
) {
  const events: HelmxShortcutDetail[] = []
  function listener(event: Event) {
    const detail = (event as CustomEvent<HelmxShortcutDetail>).detail
    if (options.claim && !options.claim(detail)) return
    if (options.claim) event.preventDefault()
    if (!options.observe || options.observe(detail)) events.push(detail)
  }
  window.addEventListener('helmx:shortcut', listener)
  try {
    const pending = run(events)
    if (pending) await pending
  } finally { window.removeEventListener('helmx:shortcut', listener) }
}

export function dispatchWindowKey(init: KeyboardEventInit & { key: string }, target: EventTarget = window): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  act(() => { target.dispatchEvent(event) })
  return event
}

export const modInit = (key: string): KeyboardEventInit & { key: string } =>
  isApplePlatform() ? { key, metaKey: true } : { key, ctrlKey: true }

export function createShortcutsAppHarness(_createRootFn: ((container: Element) => Root) | undefined, AppComponent: React.ComponentType) {
  let mounted: MountedDomRoot | undefined
  let fetchStub: FetchJsonStubHandle | undefined
  let sendEvent: SseFrameSender | undefined
  let abortCalls: number[] = []
  let artifactRequests: number[] = []

  function installFetch(options: FetchHarnessOptions = {}): void {
    fetchStub?.restore()
    const authenticated = options.authenticated ?? true
    const conversations = options.conversations ?? [
      makeShortcutConversation(1, { status: 'idle', title: '主屏会话' }),
      makeShortcutConversation(2, { status: 'working', title: '分屏会话' }),
    ]
    const profiles = options.profiles ?? [{ id: 'assistant', name: 'Assistant' }]
    const { plugins = [], ui = [], pluginDocs = [] } = options
    const bootId = 'shortcuts-test-boot'

    fetchStub = stubFetchJson([
      { match: '/api/auth/status', respond: { configured: true, authenticated } },
      { match: '/api/profiles', method: 'GET', respond: profiles },
      ...modelRoutes.map(route => ({ ...route, method: 'GET' })),
      { match: '/api/conversations/query', method: 'POST', respond: ({ json }: RecordedFetchCall) => archiveQueryResponse(json as ConversationTreeQuery, {
        bootId, seq: 1, conversations, profiles, uiContributions: ui,
        activePlugins: new Set(plugins.filter(isPluginSummaryActive).map(plugin => plugin.id)),
        pluginDocs: Object.fromEntries(pluginDocs.map(doc => [`${doc.pluginId}/${doc.name}`, doc.value])),
      }) },
      snapshotRoute({ bootId, conversations, plugins, ui, pluginDocs },
        send => { sendEvent = send }, () => { sendEvent = undefined }),
      { match: /^\/api\/conversations\/(\d+)\/abort$/, method: 'POST', respond: ({ url }: RecordedFetchCall) => {
        abortCalls.push(Number(/^\/api\/conversations\/(\d+)\/abort$/.exec(url)![1]))
        return { ok: true }
      } },
      { match: /^\/api\/conversations\/(\d+)\/artifacts$/, method: 'GET', respond: ({ url }: RecordedFetchCall) => {
        const id = Number(/^\/api\/conversations\/(\d+)\/artifacts$/.exec(url)![1])
        artifactRequests.push(id)
        return [{ id: `art-${id}`, conversationId: id, name: id === 2 ? 'split-artifact.md' : 'primary-artifact.md', mimeType: 'text/markdown', size: 128, createdAt: id }]
      } },
      { match: /^\/api\/conversations\/(\d+)(?:\?|$)/, method: 'GET', respond: ({ url }: RecordedFetchCall) => {
        const id = Number(/^\/api\/conversations\/(\d+)/.exec(url)![1])
        return { ...(conversations.find((c) => c.id === id) ?? makeShortcutConversation(id)), entries: [] }
      } },
      ...(options.onActionPost ? [{ match: (call: { url: string }) => call.url.startsWith('/api/actions/'), method: 'POST' as const, respond: ({ url }: { url: string }) => { options.onActionPost!(url); return { ok: true } } }] : []),
    ], { fallback: ({ method }: RecordedFetchCall) => (method === 'GET' ? [] : {}) })
  }

  async function mountElement(hash: string, element: React.ReactElement, readyPred: () => boolean, options: FetchHarnessOptions = {}): Promise<void> {
    if (mounted) mounted.unmount()
    window.history.replaceState(null, '', hash)
    installFetch(options)
    mounted = await mountDomRoot(element)
    await waitForCondition(readyPred)
  }
  const mountApp = (hash: string, readyPred: () => boolean, options: FetchHarnessOptions = {}) =>
    mountElement(hash, React.createElement(AppComponent), () => mounted?.host.querySelector('.helmx-shell') !== null && readyPred(), options)
  const unmountOnly = () => { mounted?.unmount(); mounted = undefined }
  function cleanup(): void {
    unmountOnly(); document.body.innerHTML = ''; window.history.replaceState(null, '', '/')
    fetchStub?.restore(); fetchStub = undefined; sendEvent = undefined; abortCalls = []; artifactRequests = []
    resetStandbyDrafts(); window.localStorage.removeItem(SIDEBAR_COLLAPSED_STORAGE_KEY); clearWindowUiStateStorage()
  }

  return { getHost: () => mounted?.host, getSendEvent: () => sendEvent, getAbortCalls: () => abortCalls, getArtifactRequests: () => artifactRequests, installFetch, mountElement, mountApp, unmountOnly, cleanup }
}
