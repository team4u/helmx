/**
 * Shared App/SSE fetch harness for shortcut DOM integration tests (`helmx-store-shortcuts*.test.tsx`).
 */
import * as React from 'react'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import type { ConversationSummary, PluginSummary, PluginUiContribution, Profile } from '@helmx/protocol'
import { hangingEventStream, type SseFrameSender } from './sse-stream.js'
import { mountDomRoot, waitForCondition, type MountedDomRoot } from './dom-harness.js'
import { stubFetchJson, type FetchJsonStubHandle, type RecordedFetchCall } from './fetch-stub.js'
import { makeConversation, makeSnapshotFrame } from './fixtures.js'
import { isApplePlatform, SIDEBAR_COLLAPSED_STORAGE_KEY } from '../../src/shell/shortcuts-model.js'
import { resetStandbyDrafts } from '../../src/conversation/standby-model.js'
import type { HelmxStoreValue } from '../../src/lib/types.js'
import { clearWindowUiStateStorage } from './store.js'

const encoder = new TextEncoder()

export interface FetchHarnessOptions {
  authenticated?: boolean
  conversations?: ConversationSummary[]
  profiles?: Profile[]
  plugins?: PluginSummary[]
  ui?: PluginUiContribution[]
  onActionPost?: (url: string) => void
}

export function makeShortcutConversation(
  id: number,
  overrides: Partial<ConversationSummary> = {},
): ConversationSummary {
  return makeConversation({ id, title: `测试会话 ${id}`, createdAt: id, updatedAt: id, ...overrides })
}

export function dispatchWindowKey(
  init: KeyboardEventInit & { key: string },
  target: EventTarget = window,
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  act(() => {
    target.dispatchEvent(event)
  })
  return event
}

export function modInit(key: string): KeyboardEventInit & { key: string } {
  return isApplePlatform() ? { key, metaKey: true } : { key, ctrlKey: true }
}

export function createShortcutsAppHarness(
  _createRootFn: ((container: Element) => Root) | undefined,
  AppComponent: React.ComponentType,
) {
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

    fetchStub = stubFetchJson(
      [
        { match: '/api/auth/status', respond: { configured: true, authenticated } },
        { match: '/api/profiles', method: 'GET', respond: profiles },
        {
          match: '/api/models',
          method: 'GET',
          respond: {
            models: [
              { id: 'faux/model', provider: 'faux', modelId: 'model', available: true,
                thinkingLevels: ['off', 'high'] },
            ],
            thinkingLevels: ['off', 'high'],
            defaultModel: 'faux/model',
          },
        },
        { match: '/api/nodes', method: 'GET', respond: [{ id: 'local', kind: 'local', online: true }] },
        {
          match: '/api/events',
          respond: ({ signal }: RecordedFetchCall) =>
            new Response(
              hangingEventStream(
                (send) => {
                  sendEvent = send
                  send(
                    encoder.encode(
                      makeSnapshotFrame({
                        bootId: 'shortcuts-test-boot',
                        seq: 1,
                        conversations,
                        plugins: options.plugins ?? [],
                        ui: options.ui ?? [],
                      }),
                    ),
                  )
                },
                { signal, onTeardown: () => { sendEvent = undefined } },
              ),
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            ),
        },
        {
          match: /^\/api\/conversations\/(\d+)\/abort$/,
          method: 'POST',
          respond: ({ url }: RecordedFetchCall) => {
            abortCalls.push(Number(/^\/api\/conversations\/(\d+)\/abort$/.exec(url)![1]))
            return { ok: true }
          },
        },
        {
          match: /^\/api\/conversations\/(\d+)\/artifacts$/,
          method: 'GET',
          respond: ({ url }: RecordedFetchCall) => {
            const id = Number(/^\/api\/conversations\/(\d+)\/artifacts$/.exec(url)![1])
            artifactRequests.push(id)
            return [
              {
                id: `art-${id}`,
                conversationId: id,
                name: id === 2 ? 'split-artifact.md' : 'primary-artifact.md',
                mimeType: 'text/markdown',
                size: 128,
                createdAt: id,
              },
            ]
          },
        },
        {
          match: /^\/api\/conversations\/(\d+)(?:\?|$)/,
          method: 'GET',
          respond: ({ url }: RecordedFetchCall) => {
            const id = Number(/^\/api\/conversations\/(\d+)/.exec(url)![1])
            const found = conversations.find((c) => c.id === id) ?? makeShortcutConversation(id)
            return { ...found, entries: [] }
          },
        },
        ...(options.onActionPost
          ? [
              {
                match: (call: { url: string }) => call.url.startsWith('/api/actions/'),
                method: 'POST',
                respond: ({ url }: { url: string }) => {
                  options.onActionPost!(url)
                  return { ok: true }
                },
              },
            ]
          : []),
      ],
      { fallback: ({ method }: RecordedFetchCall) => (method === 'GET' ? [] : {}) },
    )
  }

  async function mountElement(
    hash: string,
    element: React.ReactElement,
    readyPred: () => boolean,
    options: FetchHarnessOptions = {},
  ): Promise<void> {
    if (mounted) mounted.unmount()
    window.history.replaceState(null, '', hash)
    installFetch(options)
    mounted = await mountDomRoot(element)
    await waitForCondition(readyPred)
  }

  async function mountApp(
    hash: string,
    readyPred: () => boolean,
    options: FetchHarnessOptions = {},
  ): Promise<void> {
    await mountElement(
      hash,
      React.createElement(AppComponent),
      () => mounted?.host.querySelector('.helmx-shell') !== null && readyPred(),
      options,
    )
  }

  function unmountOnly(): void {
    mounted?.unmount()
    mounted = undefined
  }

  function cleanup(): void {
    unmountOnly()
    document.body.innerHTML = ''
    window.history.replaceState(null, '', '/')
    fetchStub?.restore()
    fetchStub = undefined
    sendEvent = undefined
    abortCalls = []
    artifactRequests = []
    resetStandbyDrafts()
    window.localStorage.removeItem(SIDEBAR_COLLAPSED_STORAGE_KEY)
    clearWindowUiStateStorage()
  }

  return {
    getHost: () => mounted?.host,
    getSendEvent: () => sendEvent,
    getAbortCalls: () => abortCalls,
    getArtifactRequests: () => artifactRequests,
    installFetch,
    mountElement,
    mountApp,
    unmountOnly,
    cleanup,
  }
}

export type ShortcutsCapturedStore = HelmxStoreValue | undefined
