/**
 * builtin:btw compiled client TSX interactive DOM & contract tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type {
  ComposerController,
  ComposerScopeProps,
  ConversationDetail,
  ConversationLive,
  ConversationSummary,
  PluginClientContext as PluginClientContextType,
  TimelineRendererProps,
} from '@helmx/protocol'
import type { PluginClientHostPort, PluginSessionDocKey, PluginSessionDocState } from '@helmx/plugin-client'
import { BTW_COPY } from '../../plugins/src/btw/client/copy.ts'
import {
  BTW_COMMAND_ID,
  BTW_JOIN_REPORT_RENDERER,
  BTW_PLUGIN_ID,
  BTW_SESSION_DOC,
  BTW_TAG,
  type BtwSessionState,
} from '../../plugins/src/btw/client/types.ts'
import { actClick, actType, buttonByText, ensureHappyDom, mountDomRoot } from './helpers/dom-harness.js'
import { makeConversation, makeSpyHost } from './helpers/fixtures.js'

ensureHappyDom()

const HelmxPluginClient = await import('@helmx/plugin-client')
const { ComposerCommandContext, PluginClientContext, PluginClientHostContext, createComposerCommandRegistry } =
  HelmxPluginClient
const { importCompiledPluginClient, mountPluginNamespaceGlobals } = await import('./helpers/plugin-namespace.js')

const e = React.createElement
const BTW_CLIENT_ROOT = fileURLToPath(new URL('../../plugins/src/btw/client', import.meta.url))
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

let rawModule: Record<string, unknown>
let BtwDockTray: (p: Partial<ComposerScopeProps>) => React.ReactElement | null
let BtwJoinReportCard: (p: TimelineRendererProps) => React.ReactElement | null

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation({
    id,
    title: `Conv #${id}`,
    profileId: 'assistant',
    cwd: '/repo',
    model: 'openai/gpt-5',
    thinkingLevel: '',
    stateChangeSeq: 1,
    completionSeq: 1,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  })

function makeComposer(initialDraft = ''): ComposerController {
  let draft = initialDraft
  return {
    get draft() { return draft },
    attachments: [],
    sending: false,
    setDraft(text: string) { draft = text },
    insertText(text: string) { draft += text },
    submit: async () => {},
  }
}

function makeSpyCtx(overrides: Partial<PluginClientContextType> = {}, nextBtwId = 88) {
  return makeSpyHost({
    pluginId: BTW_PLUGIN_ID,
    conversationId: 10,
    theme: 'dark',
    callAction: async (actionId, input) => {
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
        startedAt: 1000,
      }
    },
    ...overrides,
  })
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
  const keyStr = (key: PluginSessionDocKey) => `${key.pluginId}/${key.docName}/${key.conversationId}`

  function addListener<K>(map: Map<K, Set<() => void>>, key: K, fn: () => void) {
    const set = map.get(key) ?? new Set<() => void>()
    map.set(key, set)
    set.add(fn)
    return () => { set.delete(fn) }
  }
  function emit<K>(map: Map<K, Set<() => void>>, key: K) {
    for (const l of [...(map.get(key) ?? [])]) l()
  }

  const noopUnsub = () => {}
  const EMPTY_ASKS: [] = []
  const hostPort = {
    getAuthenticated: () => true,
    subscribeAuthenticated: () => noopUnsub,
    getTheme: () => 'dark',
    subscribePrefs: () => noopUnsub,
    getConversations: () => convListSnapshot,
    subscribeConversations: (fn: () => void) => { convListListeners.add(fn); return () => { convListListeners.delete(fn) } },
    getConversationSummary: (id: number) => summaryMap.get(id),
    subscribeConversationSummary: (id: number, fn: () => void) => addListener(summaryListeners, id, fn),
    getConversationDetail: (id: number) => detailMap.get(id),
    subscribeConversationDetail: (id: number, fn: () => void) => addListener(detailListeners, id, fn),
    getConversationLive: (id: number) => liveStates.get(id),
    subscribeConversationLive: (id: number, fn: () => void) => addListener(liveListeners, id, fn),
    getConversationPendingAsks: () => EMPTY_ASKS,
    subscribeConversationPendingAsks: () => noopUnsub,
    getLoadError: () => undefined,
    subscribeLoadError: () => noopUnsub,
    getPluginDocValue: () => undefined,
    subscribePluginDoc: () => noopUnsub,
    ensurePluginDoc: async () => undefined,
    subscribeSessionDoc: (key: PluginSessionDocKey, fn: () => void) => addListener(docListeners, keyStr(key), fn),
    getSessionDocState: (key: PluginSessionDocKey) => docStates.get(keyStr(key)) ?? EMPTY,
    retrySessionDoc: () => {},
    loadConversationDetail: async (id: number) => { loadDetailCalls.push(id) },
    markdown: { view: ({ text }: { text: string }) => e('div', { className: 'stub-markdown' }, text) },
  } as unknown as PluginClientHostPort

  return {
    hostPort,
    loadDetailCalls,
    setDocValue: (conversationId: number, value: unknown) => {
      const k = `${BTW_PLUGIN_ID}/${BTW_SESSION_DOC}/${conversationId}`
      docStates.set(k, { value, hasValue: true, deleted: false, connected: true })
      emit(docListeners, k)
    },
    setConversationSummary: (summary: ConversationSummary | undefined, id = summary?.id) => {
      if (id === undefined) return
      if (summary === undefined) summaryMap.delete(id)
      else summaryMap.set(id, summary)
      convListSnapshot = [...summaryMap.values()]
      emit(summaryListeners, id)
      for (const l of [...convListListeners]) l()
    },
    setConversationDetail: (id: number, detail: ConversationDetail | undefined) => {
      detailMap.set(id, detail)
      emit(detailListeners, id)
    },
    setLiveValue: (id: number, value: ConversationLive | undefined) => {
      liveStates.set(id, value)
      emit(liveListeners, id)
    },
  }
}

async function mountTray(
  ctx: PluginClientContextType,
  props: Partial<ComposerScopeProps>,
  harness = createHarness(),
) {
  const commandRegistry = createComposerCommandRegistry()
  const wrap = (nextProps: Partial<ComposerScopeProps>) =>
    e(
      PluginClientHostContext.Provider,
      { value: harness.hostPort },
      e(
        ComposerCommandContext.Provider,
        { value: commandRegistry },
        e(PluginClientContext.Provider, { value: ctx }, e(BtwDockTray, nextProps)),
      ),
    )
  const mounted = await mountDomRoot(wrap(props))
  return { ...mounted, harness, commandRegistry }
}

describe('btw-client-interactions', () => {
  beforeAll(async () => {
    mountPluginNamespaceGlobals({ ...HelmxPluginClient })
    rawModule = await importCompiledPluginClient(BTW_PLUGIN_ID, BTW_CLIENT_ROOT, 'index.tsx')
    BtwDockTray = rawModule['BtwDockTray'] as typeof BtwDockTray
    BtwJoinReportCard = rawModule['BtwJoinReportCard'] as typeof BtwJoinReportCard
  })

  test('Fast Refresh exports and zero Emoji (CSS hover gating is owned by pnpm check:hygiene)', () => {
    assert.deepEqual(
      Object.keys(rawModule).filter((k) => k !== '__esModule' && k !== '__helmxClientCss').sort(),
      ['BtwDockTray', 'BtwJoinReportCard'],
    )
    assert.equal(EMOJI_RE.test(JSON.stringify(BTW_COPY)), false)
  })

  test('Parent /btw command: /btw <q> opens right-stage drawer; bare /btw re-opens existing or yields to host prefill', async () => {
    const noConv = await mountTray(makeSpyCtx({ conversationId: undefined }), {})
    assert.equal(noConv.host.innerHTML, '')
    noConv.unmount()

    const ctx = makeSpyCtx({ conversationId: 10 }, 88)
    const mounted = await mountTray(ctx, { conversation: makeConv(10), composer: makeComposer('') })
    try {
      assert.equal(mounted.host.innerHTML, '')

      let bareResult: { handled: boolean } | undefined
      await act(async () => { bareResult = mounted.commandRegistry.invoke(
        BTW_PLUGIN_ID,
        BTW_COMMAND_ID,
        { source: 'shortcut' },
      ) })
      assert.equal(bareResult?.handled, false)
      assert.equal(ctx.actionCalls.length, 0)
      assert.equal(ctx.openConversationDrawerCalls.length, 0)
      assert.equal(ctx.notifyCalls.length, 0)

      let askResult: { handled: boolean } | undefined
      await act(async () => {
        askResult = mounted.commandRegistry.invoke(
          BTW_PLUGIN_ID,
          BTW_COMMAND_ID,
          { args: 'Check lock order', source: 'slash' },
        )
      })
      assert.equal(askResult?.handled, true)
      assert.deepEqual(ctx.actionCalls, [
        {
          actionId: 'ask',
          input: { question: 'Check lock order', conversationId: 10, keepOpen: true, wait: false },
          options: { conversationId: 10 },
        },
      ])
      assert.deepEqual(ctx.openConversationDrawerCalls, [88])

      await act(async () => {
        mounted.harness.setDocValue(10, {
          id: 'run-1',
          parentConversationId: 10,
          btwConversationId: 88,
          question: 'Check lock order',
          readOnly: false,
          startedAt: 1000,
        } satisfies BtwSessionState)
        mounted.harness.setConversationSummary(makeConv(
          88,
          { ownedBy: 'helmx', tags: [BTW_TAG], status: 'idle', unread: false },
        ))
      })
      let reopenResult: { handled: boolean } | undefined
      await act(async () => { reopenResult = mounted.commandRegistry.invoke(
        BTW_PLUGIN_ID,
        BTW_COMMAND_ID,
        { source: 'shortcut' },
      ) })
      assert.equal(reopenResult?.handled, true)
      assert.deepEqual(ctx.openConversationDrawerCalls, [88, 88])
    } finally {
      mounted.unmount()
    }
  })

  test('Parent DockTray attention gating: 0px when idle+read, visible on working/unread/error with open/stop/dismiss', async () => {
    const ctx = makeSpyCtx({ conversationId: 10 }, 88)
    const mounted = await mountTray(ctx, { conversation: makeConv(10), composer: makeComposer() })
    try {
      const pointer: BtwSessionState = {
        id: 'run-live',
        parentConversationId: 10,
        btwConversationId: 88,
        question: 'Where is cache checked?',
        readOnly: false,
        startedAt: 1000,
      }
      await act(async () => {
        mounted.harness.setDocValue(10, pointer)
        mounted.harness.setConversationSummary(makeConv(
          88,
          { ownedBy: 'helmx', tags: [BTW_TAG], status: 'idle', unread: false },
        ))
      })
      assert.equal(mounted.host.innerHTML, '')
      assert.equal(mounted.harness.loadDetailCalls.length, 0)

      await act(async () => {
        mounted.harness.setConversationSummary(makeConv(
          88,
          { ownedBy: 'helmx', tags: [BTW_TAG], status: 'working', unread: false },
        ))
        mounted.harness.setLiveValue(
          88,
          { conversationId: 88, text: 'Inspecting HookBridge now.', tools: [], updatedAt: 2000 },
        )
      })
      assert.ok(mounted.host.querySelector('.dock-tray') !== null)
      assert.ok(mounted.host.textContent?.includes('BTW'))
      assert.ok(mounted.host.textContent?.includes('Inspecting HookBridge now.'))
      assert.equal(mounted.harness.loadDetailCalls.length, 0)
      assert.equal(EMOJI_RE.test(mounted.host.textContent ?? ''), false)

      await actClick(mounted.host.querySelector<HTMLButtonElement>('button.dock-tray-row-clickable')!)
      assert.deepEqual(ctx.openConversationDrawerCalls, [88])

      await actClick(mounted.host.querySelector<HTMLButtonElement>('button[aria-label="Stop side thread"]')!)
      assert.deepEqual(ctx.actionCalls[0], {
        actionId: 'stop',
        input: { conversationId: 10 },
        options: { conversationId: 10 },
      })

      await act(async () => {
        mounted.harness.setConversationSummary(makeConv(
          88,
          { ownedBy: 'helmx', tags: [BTW_TAG], status: 'idle', unread: true },
        ))
      })
      assert.ok(mounted.host.textContent?.includes('Where is cache checked?'))
      await actClick(mounted.host.querySelector<HTMLButtonElement>('button[aria-label="Discard side thread"]')!)
      assert.deepEqual(ctx.actionCalls[1], {
        actionId: 'dismiss',
        input: { conversationId: 10 },
        options: { conversationId: 10 },
      })

      await act(async () => {
        mounted.harness.setConversationSummary(
          makeConv(
            88,
            { ownedBy: 'helmx', tags: [BTW_TAG], status: 'error', lastError: 'Model timeout', unread: false },
          ),
        )
      })
      assert.ok(mounted.host.querySelector('.btw-dock-error') !== null)
      assert.ok(mounted.host.textContent?.includes('Model timeout'))
    } finally {
      mounted.unmount()
    }
  })

  test('#btw self-branch: renders 28px strip with Save as chat & Discard, supports read-only copy and /btw replace', async () => {
    const ctx = makeSpyCtx({ conversationId: 88, locale: 'zh-CN' }, 99)
    const mounted = await mountTray(ctx, {
      conversation: makeConv(88, { ownedBy: 'helmx', tags: [BTW_TAG], status: 'idle' }),
      composer: makeComposer(''),
    })
    try {
      assert.ok(mounted.host.querySelector('.btw-session-strip') !== null)
      assert.ok(mounted.host.textContent?.includes('临时旁问 · 不记入主对话'))
      assert.equal(EMOJI_RE.test(mounted.host.textContent ?? ''), false)

      await act(async () => {
        mounted.harness.setDocValue(88, {
          id: 'run-ro',
          parentConversationId: 10,
          btwConversationId: 88,
          question: 'read only q',
          readOnly: true,
          startedAt: 1000,
        } satisfies BtwSessionState)
      })
      assert.ok(mounted.host.textContent?.includes('只读旁问 · 继承计划模式'))

      await actClick(buttonByText(mounted.host, '保存为对话')!)
      assert.deepEqual(ctx.actionCalls[0], {
        actionId: 'keep',
        input: { conversationId: 88 },
        options: { conversationId: 88 },
      })

      await actClick(buttonByText(mounted.host, '销毁')!)
      assert.deepEqual(ctx.actionCalls[1], {
        actionId: 'dismiss',
        input: { conversationId: 88 },
        options: { conversationId: 88 },
      })

      await act(async () => {
        mounted.commandRegistry.invoke(BTW_PLUGIN_ID, BTW_COMMAND_ID, { args: 'fresh side question', source: 'slash' })
      })
      assert.deepEqual(ctx.actionCalls[2], {
        actionId: 'ask',
        input: { question: 'fresh side question', conversationId: 88, keepOpen: true, wait: false },
        options: { conversationId: 88 },
      })
      assert.deepEqual(ctx.openConversationDrawerCalls, [99])
    } finally {
      mounted.unmount()
    }
  })

  test('Cross-profile /btw @reviewer ask, parent tray badge, #btw Send to main checklist Popover, and BtwJoinReportCard', async () => {
    const parentCtx = makeSpyCtx({ conversationId: 10, locale: 'en' }, 88)
    const parentMounted = await mountTray(parentCtx, {
      conversation: makeConv(10, { profileId: 'assistant' }),
      composer: makeComposer(''),
    })
    try {
      await act(async () => {
        parentMounted.commandRegistry.invoke(
          BTW_PLUGIN_ID,
          BTW_COMMAND_ID,
          { args: '@reviewer Check lock order', source: 'slash' },
        )
      })
      assert.deepEqual(parentCtx.actionCalls, [
        {
          actionId: 'ask',
          input: {
            question: 'Check lock order',
            profileId: 'reviewer',
            conversationId: 10,
            keepOpen: true,
            wait: false,
          },
          options: { conversationId: 10 },
        },
      ])
      await act(async () => {
        parentMounted.harness.setDocValue(10, {
          id: 'run-cross',
          parentConversationId: 10,
          btwConversationId: 88,
          question: 'Check lock order',
          readOnly: false,
          startedAt: 1000,
          profileId: 'reviewer',
          parentProfileId: 'assistant',
        } satisfies BtwSessionState)
        parentMounted.harness.setConversationSummary(
          makeConv(88, { ownedBy: 'helmx', profileId: 'reviewer', tags: [BTW_TAG], status: 'working', unread: false }),
        )
      })
      assert.ok(parentMounted.host.textContent?.includes('@reviewer'))
    } finally {
      parentMounted.unmount()
    }

    const btwCtx = makeSpyCtx({ conversationId: 88, locale: 'zh-CN' }, 88)
    const btwConvWorking = makeConv(88, { ownedBy: 'helmx', profileId: 'reviewer', tags: [BTW_TAG], status: 'working' })
    const btwMounted = await mountTray(btwCtx, { conversation: btwConvWorking, composer: makeComposer('') })
    try {
      await act(async () => {
        btwMounted.harness.setDocValue(88, {
          id: 'run-cross',
          parentConversationId: 10,
          btwConversationId: 88,
          question: 'Check lock order',
          readOnly: false,
          startedAt: 1000,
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
              model: [{
                role: 'assistant',
                stopReason: 'stop',
                content: [{
                  type: 'text',
                  text: '- Invert lock order A->B\n- Clear timeout on error\n- Add unit test',
                }],
              }],
            },
          ],
        })
      })
      assert.ok(btwMounted.host.textContent?.includes('@reviewer'))
      assert.ok(btwMounted.host.textContent?.includes('跨角色旁问 · 不记入主对话'))
      assert.equal(
        [...btwMounted.host.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('回灌主对话')),
        false,
      )

      await act(async () => {
        btwMounted.harness.setConversationSummary(makeConv(
          88,
          { ownedBy: 'helmx', profileId: 'reviewer', tags: [BTW_TAG], status: 'idle' },
        ))
      })
      await actClick(buttonByText(btwMounted.host, '回灌主对话')!)

      const checkboxes = [...btwMounted.host.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')]
      assert.deepEqual(checkboxes.map((c) => c.getAttribute('aria-checked')), ['true', 'true', 'true', 'false'])
      await actClick(checkboxes[1]!)
      assert.equal(checkboxes[1]!.getAttribute('aria-checked'), 'false')
      await actType(btwMounted.host.querySelector<HTMLInputElement>('input[type="text"]')!, '先落这两条')
      await actClick([...btwMounted.host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '发送')!)
      assert.deepEqual(btwCtx.actionCalls, [
        {
          actionId: 'join',
          input: { conversationId: 88, note: '先落这两条', selected: ['Invert lock order A->B', 'Add unit test'] },
          options: { conversationId: 88 },
        },
      ])
      assert.equal(btwCtx.notifyCalls.length, 1)
      assert.equal(EMOJI_RE.test(btwMounted.host.textContent ?? ''), false)
    } finally {
      btwMounted.unmount()
    }

    const cardCtx = makeSpyCtx({ conversationId: 10, locale: 'en' })
    const cardHarness = createHarness()
    cardHarness.setConversationSummary(makeConv(88, { ownedBy: 'helmx', profileId: 'reviewer', tags: [BTW_TAG] }))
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
    const renderCard = (entry: typeof joinEntry) =>
      e(
        PluginClientHostContext.Provider,
        { value: cardHarness.hostPort },
        e(PluginClientContext.Provider, { value: cardCtx }, e(BtwJoinReportCard, { entry, conversationId: 10 })),
      )
    const cardMounted = await mountDomRoot(renderCard(joinEntry))
    try {
      for (const s of ['Peer assist', '@reviewer', '2 points', 'Focus on item 1']) {
        assert.ok(cardMounted.host.textContent?.includes(s), s)
      }
      assert.equal(EMOJI_RE.test(cardMounted.host.textContent ?? ''), false)

      await actClick(cardMounted.host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!)
      assert.ok(cardMounted.host.querySelector('button[aria-expanded="true"]') !== null)
      assert.ok(cardMounted.host.textContent?.includes('Invert lock order A->B'))
      assert.ok(cardMounted.host.textContent?.includes('#88'))

      await actClick(cardMounted.host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body[title="Open side thread"]')!)
      assert.deepEqual(cardCtx.openConversationDrawerCalls, [88])

      await cardMounted.rerender(
        renderCard({ ...joinEntry, data: { ...joinEntry.data, meta: { ...joinEntry.data.meta, dismissed: true } } }),
      )
      assert.ok(cardMounted.host.querySelector('button.helmx-timeline-row-body[title="Open side thread"]') === null)
    } finally {
      cardMounted.unmount()
    }
  })
})
