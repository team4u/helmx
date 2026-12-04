/**
 * builtin:btw compiled client TSX interactive DOM & contract tests:
 * - Fast Refresh compliance (exports only PascalCase React components) & CSS :hover inside @media (hover: hover)
 * - BtwOverlayTray:
 *   - hidden (null) when idle without inline prompt, or when conversationId is absent
 *   - bare `/btw` / shortcut opens inline <Input /> without disturbing composer; Enter submits `ask` with `wait: false`
 *   - `/btw <question>` submits `ask` directly without opening inline prompt
 *   - live streaming via `useConversation(btwConversationId, { includeDetail: false, includeLive: true })`
 *     updates streamed answer & tool calls without triggering detail fetch
 *   - capture-phase Escape closes/dismisses overlay and blocks parent Escape abort handlers
 *   - open `[role="dialog"]` prevents capture-phase Escape interception
 *   - zero Emoji in rendered DOM or copy dictionaries
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { before, describe, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import type {
  CallActionOptions,
  ComposerScopeProps,
  ConversationLive,
  ConversationSummary,
  PluginClientContext as PluginClientContextType,
} from '@helmx/protocol'
import type {
  PluginClientHostPort,
  PluginSessionDocKey,
  PluginSessionDocState,
} from '@helmx/plugin-client'
import { BTW_COPY } from '../../plugins/src/btw/client/copy.ts'
import {
  BTW_COMMAND_ID,
  BTW_PLUGIN_ID,
  BTW_SESSION_DOC,
  type BtwSessionSnapshot,
} from '../../plugins/src/btw/client/types.ts'
import { ensureHappyDom } from './helpers/dom-harness.js'

ensureHappyDom()

const { createRoot } = await import('react-dom/client')
const HelmxUi = await import('@helmx/ui')
const HelmxPluginClient = await import('@helmx/plugin-client')
const { resolveLocalizedText } = HelmxUi
const {
  ComposerCommandContext,
  PluginClientContext,
  PluginClientHostContext,
  createComposerCommandRegistry,
} = HelmxPluginClient
const { importCompiledPluginClient, mountPluginNamespaceGlobals } = await import('./helpers/plugin-namespace.js')

const e = React.createElement
const BTW_CLIENT_ROOT = fileURLToPath(new URL('../../plugins/src/btw/client', import.meta.url))
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

type BtwTrayComponent = (p: Partial<ComposerScopeProps>) => React.ReactElement | null

let rawModule: Record<string, unknown>
let BtwOverlayTray: BtwTrayComponent

describe('btw-client-interactions', () => {
  before(
    async () => {
      mountPluginNamespaceGlobals({ ...HelmxPluginClient })
      const mod = await importCompiledPluginClient(BTW_PLUGIN_ID, BTW_CLIENT_ROOT, 'index.tsx')
      rawModule = mod
      BtwOverlayTray = mod['BtwOverlayTray'] as BtwTrayComponent
    },
    { timeout: 60_000 },
  )

  interface ActionCallRecord {
    actionId: string
    input: unknown
    options?: CallActionOptions
  }

  function makeConv(id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
    return {
      id,
      title: `Conv #${id}`,
      profileId: 'assistant',
      tags: [],
      cwd: '/repo',
      model: 'openai/gpt-5',
      thinkingLevel: '',
      status: 'working',
      stateChangeSeq: 1,
      completionSeq: 0,
      unread: false,
      pinned: false,
      pendingAskCount: 0,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      ...overrides,
    }
  }

  function makeSpyCtx(overrides: Partial<PluginClientContextType> = {}) {
    const actionCalls: ActionCallRecord[] = []
    const locale = overrides.locale ?? 'en'
    const ctx: PluginClientContextType = {
      pluginId: BTW_PLUGIN_ID,
      callAction: async (actionId, input, options) => {
        actionCalls.push({ actionId, input, ...(options !== undefined ? { options } : {}) })
        if (actionId === 'dismiss') return { dismissed: true }
        if (actionId === 'stop') return { stopped: true, snapshot: null }
        return {
          id: 'run-1',
          parentConversationId: 10,
          question: 'q',
          status: 'working',
          btwConversationId: 88,
          answer: '',
          toolCalls: [],
          prefixInherited: true,
          startedAt: 1_000,
        } satisfies BtwSessionSnapshot
      },
      fetchRoute: async () => {
        throw new Error('fetchRoute not used')
      },
      submitInput: async () => {},
      openScreen: () => {},
      openSplitScreen: () => {},
      openAgentStandby: () => {},
      openConversationDrawer: () => {},
      openArtifact: () => {},
      openWorkbench: () => {},
      closeWorkbench: () => {},
      notify: () => {},
      getPluginDoc: async () => undefined,
      getPluginSessionDoc: async () => undefined,
      conversationId: 10,
      theme: 'dark',
      locale,
      translate: (text) => resolveLocalizedText(text, locale),
      ...overrides,
    }
    return { ctx, actionCalls }
  }

  function createHarness() {
    const docStates = new Map<string, PluginSessionDocState>()
    const docListeners = new Map<string, Set<() => void>>()
    const liveStates = new Map<number, ConversationLive | undefined>()
    const liveListeners = new Map<number, Set<() => void>>()
    const loadDetailCalls: number[] = []
    const EMPTY: PluginSessionDocState = { hasValue: false, deleted: false, connected: false }
    const keyStr = (key: PluginSessionDocKey): string => `${key.pluginId}/${key.docName}/${key.conversationId}`

    const emitDoc = (k: string): void => {
      for (const listener of [...(docListeners.get(k) ?? [])]) listener()
    }
    const setDocValue = (conversationId: number, value: unknown): void => {
      const k = `${BTW_PLUGIN_ID}/${BTW_SESSION_DOC}/${conversationId}`
      docStates.set(k, { value, hasValue: true, deleted: false, connected: true })
      emitDoc(k)
    }
    const setLiveValue = (conversationId: number, value: ConversationLive | undefined): void => {
      liveStates.set(conversationId, value)
      for (const listener of [...(liveListeners.get(conversationId) ?? [])]) listener()
    }

    const noopUnsub = (): void => {}
    const EMPTY_ASKS: [] = []
    const hostPort = {
      getAuthenticated: () => true,
      subscribeAuthenticated: () => noopUnsub,
      getTheme: () => 'dark',
      subscribePrefs: () => noopUnsub,
      getConversations: () => [],
      subscribeConversations: () => noopUnsub,
      getConversationSummary: () => undefined,
      subscribeConversationSummary: () => noopUnsub,
      getConversationDetail: () => undefined,
      subscribeConversationDetail: () => noopUnsub,
      getConversationLive: (id: number) => liveStates.get(id),
      subscribeConversationLive: (id: number, listener: () => void) => {
        let set = liveListeners.get(id)
        if (!set) {
          set = new Set()
          liveListeners.set(id, set)
        }
        set.add(listener)
        return () => {
          set?.delete(listener)
        }
      },
      getConversationPendingAsks: () => EMPTY_ASKS,
      subscribeConversationPendingAsks: () => noopUnsub,
      getLoadError: () => undefined,
      subscribeLoadError: () => noopUnsub,
      getPluginDocValue: () => undefined,
      subscribePluginDoc: () => noopUnsub,
      ensurePluginDoc: async () => undefined,
      subscribeSessionDoc: (key: PluginSessionDocKey, listener: () => void) => {
        const k = keyStr(key)
        let set = docListeners.get(k)
        if (!set) {
          set = new Set()
          docListeners.set(k, set)
        }
        set.add(listener)
        return () => {
          set?.delete(listener)
        }
      },
      getSessionDocState: (key: PluginSessionDocKey) => docStates.get(keyStr(key)) ?? EMPTY,
      retrySessionDoc: () => {},
      loadConversationDetail: async (id: number) => {
        loadDetailCalls.push(id)
      },
      markdown: {
        view: ({ text }: { text: string }) => e('div', { className: 'btw-md-stub' }, text),
        codeBlock: () => null,
      },
    } as unknown as PluginClientHostPort

    return { hostPort, setDocValue, setLiveValue, loadDetailCalls }
  }

  async function mountTray(
    ctx: PluginClientContextType,
    props: Partial<ComposerScopeProps>,
    harness = createHarness(),
  ) {
    const commandRegistry = createComposerCommandRegistry()
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const renderEl = async (nextProps: Partial<ComposerScopeProps>): Promise<void> => {
      await act(async () => {
        root.render(
          e(
            PluginClientHostContext.Provider,
            { value: harness.hostPort },
            e(
              ComposerCommandContext.Provider,
              { value: commandRegistry },
              e(PluginClientContext.Provider, { value: ctx }, e(BtwOverlayTray, nextProps)),
            ),
          ),
        )
      })
    }
    await renderEl(props)
    return {
      host,
      harness,
      commandRegistry,
      rerender: renderEl,
      unmount: async () => {
        await act(async () => {
          root.unmount()
        })
        host.remove()
      },
    }
  }

  test('Fast Refresh exports, zero Emoji, and CSS hover hygiene', { timeout: 60_000 }, () => {
    const exports = Object.keys(rawModule).filter((k) => k !== '__esModule' && k !== '__helmxClientCss')
    assert.deepEqual(exports.sort(), ['BtwOverlayTray'])
    assert.equal(EMOJI_RE.test(JSON.stringify(BTW_COPY)), false)

    const css = readFileSync(fileURLToPath(new URL('../../plugins/src/btw/client/styles.css', import.meta.url)), 'utf8')
    const bareHoverLines = css
      .split('\n')
      .filter((line) => line.includes(':hover') && !css.includes('@media (hover: hover)'))
    assert.equal(bareHoverLines.length, 0)
  })

  test('BtwOverlayTray: hidden without conversation/doc, bare /btw opens focused input, /btw <q> invokes ask directly', { timeout: 60_000 }, async () => {
    const { ctx: noConvCtx } = makeSpyCtx({ conversationId: undefined })
    const noConv = await mountTray(noConvCtx, {})
    assert.equal(noConv.host.innerHTML, '')
    await noConv.unmount()

    const { ctx, actionCalls } = makeSpyCtx({ conversationId: 10 })
    const mounted = await mountTray(ctx, { conversation: makeConv(10) })
    assert.equal(mounted.host.innerHTML, '')

    // Bare /btw opens inline prompt and focuses input
    await act(async () => {
      mounted.commandRegistry.invoke(BTW_PLUGIN_ID, BTW_COMMAND_ID, { source: 'shortcut' })
    })
    const input = mounted.host.querySelector<HTMLInputElement>('input')
    assert.ok(input !== null, 'inline question input must mount on bare /btw')
    assert.ok(document.activeElement === input, 'inline input receives focus')

    // Type question via native setter and submit via Enter
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'Why did tests rerun?')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.equal(actionCalls.length, 1)
    assert.equal(actionCalls[0]!.actionId, 'ask')
    assert.deepEqual(actionCalls[0]!.input, {
      question: 'Why did tests rerun?',
      conversationId: 10,
      wait: false,
    })

    // Direct `/btw <args>` invokes ask immediately without opening inline prompt
    await act(async () => {
      mounted.commandRegistry.invoke(BTW_PLUGIN_ID, BTW_COMMAND_ID, {
        args: 'Check lock order',
        source: 'slash',
      })
    })
    assert.equal(actionCalls.length, 2)
    assert.deepEqual(actionCalls[1]!.input, {
      question: 'Check lock order',
      conversationId: 10,
      wait: false,
    })
    assert.ok(mounted.host.querySelector('input') === null)

    await mounted.unmount()
  })

  test('BtwOverlayTray: live streaming avoids detail fetch, capture-phase Escape protects parent abort, and dialog suppresses capture', { timeout: 60_000 }, async () => {
    const { ctx, actionCalls } = makeSpyCtx({ conversationId: 10 })
    const mounted = await mountTray(ctx, { conversation: makeConv(10) })

    await act(async () => {
      mounted.harness.setDocValue(10, {
        id: 'run-live',
        parentConversationId: 10,
        question: 'Where is cache checked?',
        status: 'working',
        btwConversationId: 88,
        answer: '',
        toolCalls: [],
        prefixInherited: true,
        startedAt: 1_000,
      } satisfies BtwSessionSnapshot)
    })

    await act(async () => {
      mounted.harness.setLiveValue(88, {
        conversationId: 88,
        text: 'Checked inside HookBridge.',
        tools: [{ callId: 'c1', toolName: 'read', status: 'running' }],
        updatedAt: 2_000,
      })
    })

    assert.equal(mounted.harness.loadDetailCalls.length, 0, 'streaming must not fetch #btw conversation detail')
    assert.ok(mounted.host.textContent?.includes('Checked inside HookBridge.'))
    assert.ok(mounted.host.textContent?.includes('read'))
    assert.ok(mounted.host.textContent?.includes('Cache hit'))
    assert.equal(EMOJI_RE.test(mounted.host.textContent ?? ''), false)

    // Move to settled state
    await act(async () => {
      mounted.harness.setDocValue(10, {
        id: 'run-live',
        parentConversationId: 10,
        question: 'Where is cache checked?',
        status: 'completed',
        answer: 'Done: `hook-bridge.ts`.',
        toolCalls: [{ callId: 'c1', name: 'read', status: 'done', summary: 'read hook-bridge.ts' }],
        model: 'openai/gpt-5',
        prefixInherited: true,
        startedAt: 1_000,
        settledAt: 2_500,
        durationMs: 1_500,
        usage: { input: 10, cacheRead: 200, output: 12 },
      } satisfies BtwSessionSnapshot)
    })

    // Open external [role="dialog"] -> capture-phase Escape does NOT dismiss tray
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.appendChild(dialog)
    let parentEscCount = 0
    const onParentEsc = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') parentEscCount += 1
    }
    window.addEventListener('keydown', onParentEsc)

    try {
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      assert.equal(actionCalls.length, 0, 'external dialog must suppress btw Escape dismissal')
      assert.equal(parentEscCount, 1)
      dialog.remove()

      // Capture-phase Escape intercepts before parent bubble listener and calls dismiss
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      assert.equal(parentEscCount, 1, 'capture-phase stopPropagation prevents parent Escape abort')
      assert.equal(actionCalls.length, 1)
      assert.equal(actionCalls[0]!.actionId, 'dismiss')
    } finally {
      dialog.remove()
      window.removeEventListener('keydown', onParentEsc)
      await mounted.unmount()
    }
  })
})
