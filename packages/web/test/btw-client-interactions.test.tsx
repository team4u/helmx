/**
 * builtin:btw compiled client TSX interactive DOM & contract tests:
 * - Fast Refresh compliance (`['BtwDockTray']` only), zero Emoji, CSS hover hygiene
 * - Parent branch (`#parent`):
 *   - `/btw <question>` invokes `ask({ question, conversationId, keepOpen: true, wait: false })`
 *     and opens `openConversationDrawer(btwConversationId)`
 *   - bare `/btw` re-opens existing `#btw`, or fills `'/btw '` into empty draft, or preserves non-empty draft
 *   - attention-gated `<DockTrayRow>`: hidden (0px) when idle & read (`unread: false`), shown on
 *     `working | blocked | error | unread: true`; clicking opens drawer; stop/dismiss micro-actions work
 * - Self branch (`#btw`):
 *   - renders quiet 28px strip (normal & read-only copy), `[Save as chat]` -> `keep`, `[Discard]` -> `dismiss`
 *   - `/btw <new question>` inside `#btw` replaces and opens the new `#btw` in the right stage
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type {
  CallActionOptions,
  ComposerController,
  ComposerScopeProps,
  ConversationDetail,
  ConversationLive,
  ConversationSummary,
  PluginClientContext as PluginClientContextType,
  TimelineRendererProps,
} from '@helmx/protocol'
import type {
  PluginClientHostPort,
  PluginSessionDocKey,
  PluginSessionDocState,
} from '@helmx/plugin-client'
import { BTW_COPY } from '../../plugins/src/btw/client/copy.ts'
import {
  BTW_COMMAND_ID,
  BTW_JOIN_REPORT_RENDERER,
  BTW_PLUGIN_ID,
  BTW_SESSION_DOC,
  BTW_TAG,
  type BtwSessionState,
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

type BtwDockTrayComponent = (p: Partial<ComposerScopeProps>) => React.ReactElement | null
type BtwJoinReportCardComponent = (p: TimelineRendererProps) => React.ReactElement | null

let rawModule: Record<string, unknown>
let BtwDockTray: BtwDockTrayComponent
let BtwJoinReportCard: BtwJoinReportCardComponent

describe('btw-client-interactions', () => {
  beforeAll(
    async () => {
      mountPluginNamespaceGlobals({ ...HelmxPluginClient })
      const mod = await importCompiledPluginClient(BTW_PLUGIN_ID, BTW_CLIENT_ROOT, 'index.tsx')
      rawModule = mod
      BtwDockTray = mod['BtwDockTray'] as BtwDockTrayComponent
      BtwJoinReportCard = mod['BtwJoinReportCard'] as BtwJoinReportCardComponent
    },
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
      status: 'idle',
      stateChangeSeq: 1,
      completionSeq: 1,
      unread: false,
      pinned: false,
      pendingAskCount: 0,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      ...overrides,
    }
  }

  function makeComposer(
    initialDraft = '',
  ): ComposerController & { setDraftCalls: string[]; insertTextCalls: string[] } {
    let draft = initialDraft
    const setDraftCalls: string[] = []
    const insertTextCalls: string[] = []
    return {
      get draft() {
        return draft
      },
      attachments: [],
      sending: false,
      setDraftCalls,
      insertTextCalls,
      setDraft(text: string) {
        draft = text
        setDraftCalls.push(text)
      },
      insertText(text: string) {
        draft += text
        insertTextCalls.push(text)
      },
      submit: async () => {},
    }
  }

  function makeSpyCtx(overrides: Partial<PluginClientContextType> = {}, nextBtwId = 88) {
    const actionCalls: ActionCallRecord[] = []
    const openedDrawers: number[] = []
    const notices: Array<{ msg: string; level?: string }> = []
    const locale = overrides.locale ?? 'en'
    const ctx: PluginClientContextType = {
      pluginId: BTW_PLUGIN_ID,
      callAction: async (actionId, input, options) => {
        actionCalls.push({ actionId, input, ...(options !== undefined ? { options } : {}) })
        if (actionId === 'dismiss') return { dismissed: true, btwConversationId: nextBtwId }
        if (actionId === 'stop') return { stopped: true, btwConversationId: nextBtwId, keptOpen: true }
        if (actionId === 'keep') return { kept: true, conversationId: nextBtwId, title: 'Saved title' }
        if (actionId === 'join') {
          return {
            joined: true,
            parentConversationId: 10,
            btwConversationId: nextBtwId,
            fromProfileId: 'reviewer',
            dismissed: Boolean((input as { dismiss?: boolean } | undefined)?.dismiss),
            requestId: 'btw-join:req-1',
          }
        }
        return {
          id: 'run-1',
          parentConversationId: 10,
          btwConversationId: nextBtwId,
          question: 'q',
          status: 'working',
          keepOpen: true,
          readOnly: false,
          answer: '',
          toolCalls: [],
          prefixInherited: true,
          startedAt: 1_000,
        }
      },
      fetchRoute: async () => {
        throw new Error('fetchRoute not used')
      },
      submitInput: async () => {},
      openScreen: () => {},
      openSplitScreen: () => {},
      openAgentStandby: () => {},
      openConversationDrawer: (cid) => {
        openedDrawers.push(cid)
      },
      openArtifact: () => {},
      openWorkbench: () => {},
      closeWorkbench: () => {},
      notify: (msg, level) => {
        notices.push({ msg, ...(level !== undefined ? { level } : {}) })
      },
      getPluginDoc: async () => undefined,
      getPluginSessionDoc: async () => undefined,
      conversationId: 10,
      theme: 'dark',
      locale,
      translate: (text) => resolveLocalizedText(text, locale),
      ...overrides,
    }
    return { ctx, actionCalls, openedDrawers, notices }
  }

  function createHarness() {
    const docStates = new Map<string, PluginSessionDocState>()
    const docListeners = new Map<string, Set<() => void>>()
    const summaryMap = new Map<number, ConversationSummary>()
    const summaryListeners = new Map<number, Set<() => void>>()
    const detailMap = new Map<number, ConversationDetail | undefined>()
    const detailListeners = new Map<number, Set<() => void>>()
    const convListListeners = new Set<() => void>()
    let convListSnapshot: ConversationSummary[] = []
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
    const setConversationSummary = (summary: ConversationSummary | undefined, id = summary?.id): void => {
      if (id === undefined) return
      if (summary === undefined) summaryMap.delete(id)
      else summaryMap.set(id, summary)
      convListSnapshot = [...summaryMap.values()]
      for (const listener of [...(summaryListeners.get(id) ?? [])]) listener()
      for (const listener of [...convListListeners]) listener()
    }
    const setLiveValue = (conversationId: number, value: ConversationLive | undefined): void => {
      liveStates.set(conversationId, value)
      for (const listener of [...(liveListeners.get(conversationId) ?? [])]) listener()
    }
    const setConversationDetail = (conversationId: number, detail: ConversationDetail | undefined): void => {
      detailMap.set(conversationId, detail)
      for (const listener of [...(detailListeners.get(conversationId) ?? [])]) listener()
    }

    const noopUnsub = (): void => {}
    const EMPTY_ASKS: [] = []
    const hostPort = {
      getAuthenticated: () => true,
      subscribeAuthenticated: () => noopUnsub,
      getTheme: () => 'dark',
      subscribePrefs: () => noopUnsub,
      getConversations: () => convListSnapshot,
      subscribeConversations: (listener: () => void) => {
        convListListeners.add(listener)
        return () => {
          convListListeners.delete(listener)
        }
      },
      getConversationSummary: (id: number) => summaryMap.get(id),
      subscribeConversationSummary: (id: number, listener: () => void) => {
        let set = summaryListeners.get(id)
        if (!set) {
          set = new Set()
          summaryListeners.set(id, set)
        }
        set.add(listener)
        return () => {
          set?.delete(listener)
        }
      },
      getConversationDetail: (id: number) => detailMap.get(id),
      subscribeConversationDetail: (id: number, listener: () => void) => {
        let set = detailListeners.get(id)
        if (!set) {
          set = new Set()
          detailListeners.set(id, set)
        }
        set.add(listener)
        return () => {
          set?.delete(listener)
        }
      },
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
        view: ({ text }: { text: string }) => e('div', { className: 'stub-markdown' }, text),
      },
    } as unknown as PluginClientHostPort

    return { hostPort, setDocValue, setConversationSummary, setConversationDetail, setLiveValue, loadDetailCalls }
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
              e(PluginClientContext.Provider, { value: ctx }, e(BtwDockTray, nextProps)),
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

  test('Fast Refresh exports and zero Emoji (CSS hover gating is owned by pnpm check:hygiene)', () => {
    const exports = Object.keys(rawModule).filter((k) => k !== '__esModule' && k !== '__helmxClientCss')
    assert.deepEqual(exports.sort(), ['BtwDockTray', 'BtwJoinReportCard'])
    assert.equal(EMOJI_RE.test(JSON.stringify(BTW_COPY)), false)
  })

  test('Parent /btw command: /btw <q> opens right-stage drawer; bare /btw re-opens existing or yields to host prefill', async () => {
    const { ctx: noConvCtx } = makeSpyCtx({ conversationId: undefined })
    const noConv = await mountTray(noConvCtx, {})
    assert.equal(noConv.host.innerHTML, '')
    await noConv.unmount()

    const { ctx, actionCalls, openedDrawers, notices } = makeSpyCtx({ conversationId: 10 }, 88)
    const composer = makeComposer('')
    const mounted = await mountTray(ctx, { conversation: makeConv(10), composer })
    assert.equal(mounted.host.innerHTML, '')

    // 1. Bare /btw with no active #btw -> explicitly yields { handled: false } so host prefills '/btw '
    let bareResult: { handled: boolean } | undefined
    await act(async () => {
      bareResult = mounted.commandRegistry.invoke(BTW_PLUGIN_ID, BTW_COMMAND_ID, { source: 'shortcut' })
    })
    assert.equal(bareResult?.handled, false)
    assert.equal(actionCalls.length, 0)
    assert.equal(openedDrawers.length, 0)
    assert.equal(notices.length, 0)

    // 2. `/btw <question>` invokes ask({ keepOpen: true, wait: false }) and opens drawer
    let askResult: { handled: boolean } | undefined
    await act(async () => {
      askResult = mounted.commandRegistry.invoke(BTW_PLUGIN_ID, BTW_COMMAND_ID, {
        args: 'Check lock order',
        source: 'slash',
      })
    })
    assert.equal(askResult?.handled, true)
    assert.equal(actionCalls.length, 1)
    assert.equal(actionCalls[0]!.actionId, 'ask')
    assert.deepEqual(actionCalls[0]!.input, {
      question: 'Check lock order',
      conversationId: 10,
      keepOpen: true,
      wait: false,
    })
    assert.deepEqual(openedDrawers, [88])

    // 3. Bare /btw when an active #btw exists -> claims invocation and re-opens existing drawer
    await act(async () => {
      mounted.harness.setDocValue(10, {
        id: 'run-1',
        parentConversationId: 10,
        btwConversationId: 88,
        question: 'Check lock order',
        readOnly: false,
        startedAt: 1_000,
      } satisfies BtwSessionState)
      mounted.harness.setConversationSummary(
        makeConv(88, { ownedBy: 'helmx', tags: [BTW_TAG], status: 'idle', unread: false }),
      )
    })
    let reopenResult: { handled: boolean } | undefined
    await act(async () => {
      reopenResult = mounted.commandRegistry.invoke(BTW_PLUGIN_ID, BTW_COMMAND_ID, { source: 'shortcut' })
    })
    assert.equal(reopenResult?.handled, true)
    assert.deepEqual(openedDrawers, [88, 88])

    await mounted.unmount()
  })

  test('Parent DockTray attention gating: 0px when idle+read, visible on working/unread/error with open/stop/dismiss', async () => {
    const { ctx, actionCalls, openedDrawers } = makeSpyCtx({ conversationId: 10 }, 88)
    const mounted = await mountTray(ctx, { conversation: makeConv(10), composer: makeComposer() })

    const pointer: BtwSessionState = {
      id: 'run-live',
      parentConversationId: 10,
      btwConversationId: 88,
      question: 'Where is cache checked?',
      readOnly: false,
      startedAt: 1_000,
    }

    // Idle & read -> 0px hidden!
    await act(async () => {
      mounted.harness.setDocValue(10, pointer)
      mounted.harness.setConversationSummary(
        makeConv(88, { ownedBy: 'helmx', tags: [BTW_TAG], status: 'idle', unread: false }),
      )
    })
    assert.equal(mounted.host.innerHTML, '', 'idle & read #btw must render 0px (null) in parent dock')
    assert.equal(mounted.harness.loadDetailCalls.length, 0)

    // Working -> shows DockTrayRow with live snippet, click opens drawer, stop icon calls stop
    await act(async () => {
      mounted.harness.setConversationSummary(
        makeConv(88, { ownedBy: 'helmx', tags: [BTW_TAG], status: 'working', unread: false }),
      )
      mounted.harness.setLiveValue(88, {
        conversationId: 88,
        text: 'Inspecting HookBridge now.',
        tools: [],
        updatedAt: 2_000,
      })
    })
    assert.ok(mounted.host.querySelector('.dock-tray') !== null)
    assert.ok(mounted.host.textContent?.includes('BTW'))
    assert.ok(mounted.host.textContent?.includes('Inspecting HookBridge now.'))
    assert.equal(mounted.harness.loadDetailCalls.length, 0)
    assert.equal(EMOJI_RE.test(mounted.host.textContent ?? ''), false)

    const openBtn = mounted.host.querySelector<HTMLButtonElement>('button.dock-tray-row-clickable')
    assert.ok(openBtn !== null)
    await act(async () => {
      openBtn.click()
    })
    assert.deepEqual(openedDrawers, [88])

    const stopBtn = mounted.host.querySelector<HTMLButtonElement>('button[aria-label="Stop side thread"]')
    assert.ok(stopBtn !== null)
    await act(async () => {
      stopBtn.click()
    })
    assert.equal(actionCalls.length, 1)
    assert.equal(actionCalls[0]!.actionId, 'stop')
    assert.deepEqual(actionCalls[0]!.input, { conversationId: 10 })

    // Unread ready -> shows ready row + dismiss (x) button calling dismiss
    await act(async () => {
      mounted.harness.setConversationSummary(
        makeConv(88, { ownedBy: 'helmx', tags: [BTW_TAG], status: 'idle', unread: true }),
      )
    })
    assert.ok(mounted.host.textContent?.includes('Where is cache checked?'))
    const dismissBtn = mounted.host.querySelector<HTMLButtonElement>('button[aria-label="Discard side thread"]')
    assert.ok(dismissBtn !== null)
    await act(async () => {
      dismissBtn.click()
    })
    assert.equal(actionCalls.length, 2)
    assert.equal(actionCalls[1]!.actionId, 'dismiss')
    assert.deepEqual(actionCalls[1]!.input, { conversationId: 10 })

    // Error -> shows error border class and lastError text
    await act(async () => {
      mounted.harness.setConversationSummary(
        makeConv(88, { ownedBy: 'helmx', tags: [BTW_TAG], status: 'error', lastError: 'Model timeout', unread: false }),
      )
    })
    assert.ok(mounted.host.querySelector('.btw-dock-error') !== null)
    assert.ok(mounted.host.textContent?.includes('Model timeout'))

    await mounted.unmount()
  })

  test('#btw self-branch: renders 28px strip with Save as chat & Discard, supports read-only copy and /btw replace', async () => {
    const { ctx, actionCalls, openedDrawers } = makeSpyCtx({ conversationId: 88, locale: 'zh-CN' }, 99)
    const composer = makeComposer('')
    const btwConv = makeConv(88, { ownedBy: 'helmx', tags: [BTW_TAG], status: 'idle' })
    const mounted = await mountTray(ctx, { conversation: btwConv, composer })

    assert.ok(mounted.host.querySelector('.btw-session-strip') !== null)
    assert.ok(mounted.host.textContent?.includes('临时旁问 · 不记入主对话'))
    assert.equal(EMOJI_RE.test(mounted.host.textContent ?? ''), false)

    // Read-only state switches strip copy cleanly
    await act(async () => {
      mounted.harness.setDocValue(88, {
        id: 'run-ro',
        parentConversationId: 10,
        btwConversationId: 88,
        question: 'read only q',
        readOnly: true,
        startedAt: 1_000,
      } satisfies BtwSessionState)
    })
    assert.ok(mounted.host.textContent?.includes('只读旁问 · 继承计划模式'))

    // Click [保存为对话] -> calls keep
    const buttons = [...mounted.host.querySelectorAll<HTMLButtonElement>('button')]
    const keepBtn = buttons.find((b) => b.textContent?.trim() === '保存为对话')
    const discardBtn = buttons.find((b) => b.textContent?.trim() === '销毁')
    assert.ok(keepBtn !== undefined && discardBtn !== undefined)

    await act(async () => {
      keepBtn.click()
    })
    assert.equal(actionCalls[0]!.actionId, 'keep')
    assert.deepEqual(actionCalls[0]!.input, { conversationId: 88 })

    await act(async () => {
      discardBtn.click()
    })
    assert.equal(actionCalls[1]!.actionId, 'dismiss')
    assert.deepEqual(actionCalls[1]!.input, { conversationId: 88 })

    // Running `/btw <new question>` inside `#btw` opens replacement `#btw` (#99) in drawer
    await act(async () => {
      mounted.commandRegistry.invoke(BTW_PLUGIN_ID, BTW_COMMAND_ID, {
        args: 'fresh side question',
        source: 'slash',
      })
    })
    assert.equal(actionCalls[2]!.actionId, 'ask')
    assert.deepEqual(actionCalls[2]!.input, {
      question: 'fresh side question',
      conversationId: 88,
      keepOpen: true,
      wait: false,
    })
    assert.deepEqual(openedDrawers, [99])

    await mounted.unmount()
  })

  test('Cross-profile /btw @reviewer ask, parent tray badge, #btw Send to main checklist Popover, and BtwJoinReportCard', async () => {
    // 1. Parent `/btw @reviewer ...` extracts profileId and renders @reviewer badge in parent tray
    const { ctx: parentCtx, actionCalls: parentCalls } = makeSpyCtx({ conversationId: 10, locale: 'en' }, 88)
    const parentMounted = await mountTray(parentCtx, {
      conversation: makeConv(10, { profileId: 'assistant' }),
      composer: makeComposer(''),
    })

    await act(async () => {
      parentMounted.commandRegistry.invoke(BTW_PLUGIN_ID, BTW_COMMAND_ID, {
        args: '@reviewer Check lock order',
        source: 'slash',
      })
    })
    assert.equal(parentCalls.length, 1)
    assert.deepEqual(parentCalls[0]!.input, {
      question: 'Check lock order',
      profileId: 'reviewer',
      conversationId: 10,
      keepOpen: true,
      wait: false,
    })

    await act(async () => {
      parentMounted.harness.setDocValue(10, {
        id: 'run-cross',
        parentConversationId: 10,
        btwConversationId: 88,
        question: 'Check lock order',
        readOnly: false,
        startedAt: 1_000,
        profileId: 'reviewer',
        parentProfileId: 'assistant',
      } satisfies BtwSessionState)
      parentMounted.harness.setConversationSummary(
        makeConv(88, { ownedBy: 'helmx', profileId: 'reviewer', tags: [BTW_TAG], status: 'working', unread: false }),
      )
    })
    assert.ok(parentMounted.host.textContent?.includes('@reviewer'), 'parent tray must show cross-profile @reviewer badge')
    await parentMounted.unmount()

    // 2. #btw strip displays @reviewer badge and [Send to main] popover when idle with settled reply
    const { ctx: btwCtx, actionCalls: btwCalls, notices } = makeSpyCtx({ conversationId: 88, locale: 'zh-CN' }, 88)
    const btwConvWorking = makeConv(88, { ownedBy: 'helmx', profileId: 'reviewer', tags: [BTW_TAG], status: 'working' })
    const btwMounted = await mountTray(btwCtx, { conversation: btwConvWorking, composer: makeComposer('') })

    await act(async () => {
      btwMounted.harness.setDocValue(88, {
        id: 'run-cross',
        parentConversationId: 10,
        btwConversationId: 88,
        question: 'Check lock order',
        readOnly: false,
        startedAt: 1_000,
        profileId: 'reviewer',
        parentProfileId: 'assistant',
      } satisfies BtwSessionState)
      btwMounted.harness.setConversationDetail(88, {
        ...btwConvWorking,
        entries: [
          { id: 'u1', kind: 'helmx.input', data: { text: 'Check lock order' } },
          {
            id: 'a1',
            kind: 'pi.assistant',
            model: [
              {
                role: 'assistant',
                stopReason: 'stop',
                content: [
                  { type: 'text', text: '- Invert lock order A->B\n- Clear timeout on error\n- Add unit test' },
                ],
              },
            ],
          },
        ],
      })
    })
    assert.ok(btwMounted.host.textContent?.includes('@reviewer'))
    assert.ok(btwMounted.host.textContent?.includes('跨角色旁问 · 不记入主对话'))
    assert.equal(
      [...btwMounted.host.querySelectorAll('button')].some((b) => b.textContent?.includes('回灌主对话')),
      false,
      'Send to main must be hidden while #btw is working',
    )

    // Switch #btw to idle -> [回灌主对话] button appears
    await act(async () => {
      btwMounted.harness.setConversationSummary(
        makeConv(88, { ownedBy: 'helmx', profileId: 'reviewer', tags: [BTW_TAG], status: 'idle' }),
      )
    })
    const joinTrigger = [...btwMounted.host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('回灌主对话'),
    )
    assert.ok(joinTrigger !== undefined, 'Send to main button must render when idle with settled reply')

    await act(async () => {
      joinTrigger.click()
    })

    // Popover shows 3 checked checklist items + dismiss checkbox + note input
    const checkboxes = [...btwMounted.host.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')]
    assert.equal(checkboxes.length, 4, 'expected 3 checklist checkboxes + 1 dismiss checkbox')
    assert.equal(checkboxes[0]!.getAttribute('aria-checked'), 'true')
    assert.equal(checkboxes[1]!.getAttribute('aria-checked'), 'true')
    assert.equal(checkboxes[2]!.getAttribute('aria-checked'), 'true')
    assert.equal(checkboxes[3]!.getAttribute('aria-checked'), 'false')

    // Uncheck the second point, enter a note, and submit
    await act(async () => {
      checkboxes[1]!.click()
    })
    assert.equal(checkboxes[1]!.getAttribute('aria-checked'), 'false')

    const noteInput = btwMounted.host.querySelector<HTMLInputElement>('input[type="text"]')
    assert.ok(noteInput !== null)
    const nativeValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
    await act(async () => {
      nativeValueSetter?.call(noteInput, '先落这两条')
      noteInput.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const sendBtn = [...btwMounted.host.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === '发送',
    )
    assert.ok(sendBtn !== undefined)
    await act(async () => {
      sendBtn.click()
    })

    assert.equal(btwCalls.length, 1)
    assert.equal(btwCalls[0]!.actionId, 'join')
    assert.deepEqual(btwCalls[0]!.input, {
      conversationId: 88,
      note: '先落这两条',
      selected: ['Invert lock order A->B', 'Add unit test'],
    })
    assert.equal(notices.length, 1)
    assert.equal(EMOJI_RE.test(btwMounted.host.textContent ?? ''), false)
    await btwMounted.unmount()

    // 3. BtwJoinReportCard renders TimelineRow header, toggles disclosure, and jumps to live #btw
    const { ctx: cardCtx, openedDrawers: cardDrawers } = makeSpyCtx({ conversationId: 10, locale: 'en' })
    const cardHarness = createHarness()
    cardHarness.setConversationSummary(makeConv(88, { ownedBy: 'helmx', profileId: 'reviewer', tags: [BTW_TAG] }))
    const cardHost = document.createElement('div')
    document.body.appendChild(cardHost)
    const cardRoot = createRoot(cardHost)
    const joinEntry = {
      id: 'entry-join-1',
      kind: 'helmx.input',
      data: {
        text: '<peer_assist from="@reviewer">Body</peer_assist>',
        meta: {
          renderer: BTW_JOIN_REPORT_RENDERER,
          fromProfileId: 'reviewer',
          btwConversationId: 88,
          question: 'Check lock order',
          note: 'Focus on item 1',
          selected: ['Invert lock order A->B', 'Add unit test'],
          excerpt: '- Invert lock order A->B\n- Add unit test',
          summary: 'Focus on item 1',
          dismissed: false,
        },
      },
    }

    await act(async () => {
      cardRoot.render(
        e(
          PluginClientHostContext.Provider,
          { value: cardHarness.hostPort },
          e(
            PluginClientContext.Provider,
            { value: cardCtx },
            e(BtwJoinReportCard, { entry: joinEntry, conversationId: 10 }),
          ),
        ),
      )
    })

    assert.ok(cardHost.textContent?.includes('Peer assist'))
    assert.ok(cardHost.textContent?.includes('@reviewer'))
    assert.ok(cardHost.textContent?.includes('2 points'))
    assert.ok(cardHost.textContent?.includes('Focus on item 1'))
    assert.equal(EMOJI_RE.test(cardHost.textContent ?? ''), false)

    // Initially collapsed; clicking disclosure expands expanded body
    const toggleBtn = cardHost.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')
    assert.ok(toggleBtn !== null)
    await act(async () => {
      toggleBtn.click()
    })
    assert.ok(cardHost.querySelector('button[aria-expanded="true"]') !== null)
    assert.ok(cardHost.textContent?.includes('Invert lock order A->B'))
    assert.ok(cardHost.textContent?.includes('#88'))

    // Navigation jump opens #btw drawer (`button.helmx-timeline-row-body` carries `title={navigation.label}`)
    const navBtn = cardHost.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body[title="Open side thread"]')
    assert.ok(navBtn !== null)
    await act(async () => {
      navBtn.click()
    })
    assert.deepEqual(cardDrawers, [88])

    // Dismissed report omits navigation jump (no dead drawer link)
    await act(async () => {
      cardRoot.render(
        e(
          PluginClientHostContext.Provider,
          { value: cardHarness.hostPort },
          e(
            PluginClientContext.Provider,
            { value: cardCtx },
            e(BtwJoinReportCard, {
              entry: {
                ...joinEntry,
                data: {
                  ...joinEntry.data,
                  meta: { ...joinEntry.data.meta, dismissed: true },
                },
              },
              conversationId: 10,
            }),
          ),
        ),
      )
    })
    assert.ok(cardHost.querySelector('button.helmx-timeline-row-body[title="Open side thread"]') === null)

    await act(async () => {
      cardRoot.unmount()
    })
    cardHost.remove()
  })
})
