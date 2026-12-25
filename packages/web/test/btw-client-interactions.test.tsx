/**
 * builtin:btw compiled client TSX interactive DOM & contract tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type {
  ComposerController, ComposerScopeProps, ConversationDetail, ConversationLive,
  ConversationSummary, PluginClientContext as PluginClientContextType, TimelineRendererProps,
} from '@helmx/protocol'
import type { PluginClientHostPort, PluginSessionDocKey, PluginSessionDocState } from '@helmx/plugin-client'
import { BTW_COPY } from '../../plugins/src/btw/client/copy.ts'
import { BTW_COMMAND_ID, BTW_JOIN_REPORT_RENDERER, BTW_PLUGIN_ID, BTW_SESSION_DOC, BTW_TAG, type BtwSessionState } from '../../plugins/src/btw/client/types.ts'
import { createBuiltinHostHarness, loadTestActivityLine, importBuiltinClientModule } from './helpers/builtin-clients.js'
import { actClick, actType, buttonByText, ensureHappyDom, mustQuery, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation, makeSpyHost } from './helpers/fixtures.js'

ensureHappyDom()
const HelmxPluginClient = await import('@helmx/plugin-client')
const { ComposerCommandContext, PluginClientContext, PluginClientHostContext, createComposerCommandRegistry } = HelmxPluginClient
const { mountPluginNamespaceGlobals } = await import('./helpers/plugin-namespace.js')

const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

let rawModule: Record<string, unknown>
let BtwDockTray: (p: Partial<ComposerScopeProps>) => React.ReactElement | null
let BtwJoinReportCard: (p: TimelineRendererProps) => React.ReactElement | null

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation({ id, title: `Conv #${id}`, profileId: 'assistant', cwd: '/repo', model: 'openai/gpt-5', stateChangeSeq: 1, completionSeq: 1, createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000, ...overrides })

const makeBtwState = (overrides: Partial<BtwSessionState> = {}): BtwSessionState =>
  ({ id: 'run-1', parentConversationId: 10, btwConversationId: 88, question: 'Check lock order', readOnly: false, startedAt: 1000, ...overrides })

function makeComposer(initialDraft = ''): ComposerController {
  let draft = initialDraft
  return { get draft() { return draft }, attachments: [], sending: false, setDraft: (t) => { draft = t }, insertText: (t) => { draft += t }, submit: async () => {} }
}

const makeSpyCtx = (overrides: Partial<PluginClientContextType> = {}, nextBtwId = 88) =>
  makeSpyHost({
    pluginId: BTW_PLUGIN_ID,
    conversationId: 10,
    theme: 'dark',
    callAction: async (actionId, input) => {
      if (actionId === 'dismiss') return { dismissed: true, btwConversationId: nextBtwId }
      if (actionId === 'stop') return { stopped: true, btwConversationId: nextBtwId, keptOpen: true }
      if (actionId === 'keep') return { kept: true, conversationId: nextBtwId, title: 'Saved title' }
      if (actionId === 'turns') return { btwConversationId: 88, turns: [
        { id: 12, question: 'Check lock order', answer: '- Invert lock order A->B\n- Add unit test' },
        { id: 18, question: 'Why?', answer: 'Long explanation. '.repeat(18) + 'End of answer.' },
      ] }
      if (actionId === 'join') {
        return { joined: true, parentConversationId: 10, btwConversationId: nextBtwId, fromProfileId: 'reviewer', dismissed: Boolean((input as { dismiss?: boolean } | undefined)?.dismiss), requestId: 'btw-join:req-1' }
      }
      return { id: 'run-1', parentConversationId: 10, btwConversationId: nextBtwId, question: 'q', status: 'working', keepOpen: true, readOnly: false, answer: '', toolCalls: [], prefixInherited: true, startedAt: 1000 }
    },
    ...overrides,
  })

const conversationActivityLine = await loadTestActivityLine()

function createHarness() {
  const base = createBuiltinHostHarness({ pluginId: BTW_PLUGIN_ID })
  const docStates = new Map<string, PluginSessionDocState>()
  const docL = new Map<string, Set<() => void>>()
  const summaryMap = new Map<number, ConversationSummary>()
  const summaryL = new Map<number, Set<() => void>>()
  const detailMap = new Map<number, ConversationDetail | undefined>()
  const detailL = new Map<number, Set<() => void>>()
  const liveStates = new Map<number, ConversationLive | undefined>()
  const liveL = new Map<number, Set<() => void>>()
  const convListL = new Set<() => void>()
  let convList: ConversationSummary[] = []
  const loadDetailCalls: number[] = []
  const EMPTY: PluginSessionDocState = { hasValue: false, deleted: false, connected: false }
  const keyStr = (k: PluginSessionDocKey) => `${k.pluginId}/${k.docName}/${k.conversationId}`
  const addL = <K,>(map: Map<K, Set<() => void>>, key: K, fn: () => void) => {
    const set = map.get(key) ?? new Set<() => void>()
    map.set(key, set)
    set.add(fn)
    return () => { set.delete(fn) }
  }
  const emit = <K,>(map: Map<K, Set<() => void>>, key: K) => { for (const fn of [...(map.get(key) ?? [])]) fn() }

  const hostPort = {
    ...base.port,
    conversationActivityLine,
    getConversations: () => convList,
    subscribeConversations: (fn: () => void) => { convListL.add(fn); return () => { convListL.delete(fn) } },
    getConversationSummary: (id: number) => summaryMap.get(id),
    subscribeConversationSummary: (id: number, fn: () => void) => addL(summaryL, id, fn),
    getConversationDetail: (id: number) => detailMap.get(id),
    subscribeConversationDetail: (id: number, fn: () => void) => addL(detailL, id, fn),
    getConversationLive: (id: number) => liveStates.get(id),
    subscribeConversationLive: (id: number, fn: () => void) => addL(liveL, id, fn),
    subscribeSessionDoc: (key: PluginSessionDocKey, fn: () => void) => addL(docL, keyStr(key), fn),
    getSessionDocState: (key: PluginSessionDocKey) => docStates.get(keyStr(key)) ?? EMPTY,
    retrySessionDoc: () => {},
    loadConversationDetail: async (id: number) => { loadDetailCalls.push(id) },
    markdown: { view: ({ text }: { text: string }) => e('div', { className: 'stub-markdown' }, text) },
  } as unknown as PluginClientHostPort

  return {
    hostPort, loadDetailCalls,
    setDocValue: (conversationId: number, value: unknown) => {
      const k = `${BTW_PLUGIN_ID}/${BTW_SESSION_DOC}/${conversationId}`
      docStates.set(k, { value, hasValue: true, deleted: false, connected: true })
      emit(docL, k)
    },
    setConversationSummary: (summary: ConversationSummary | undefined, id = summary?.id) => {
      if (id === undefined) return
      if (summary === undefined) summaryMap.delete(id)
      else summaryMap.set(id, summary)
      convList = [...summaryMap.values()]
      emit(summaryL, id)
      for (const l of [...convListL]) l()
    },
    setConversationDetail: (id: number, detail: ConversationDetail | undefined) => { detailMap.set(id, detail); emit(detailL, id) },
    setLiveValue: (id: number, value: ConversationLive | undefined) => { liveStates.set(id, value); emit(liveL, id) },
  }
}

async function withTray<T>(
  ctx: PluginClientContextType,
  props: Partial<ComposerScopeProps>,
  fn: (m: { host: HTMLElement; harness: ReturnType<typeof createHarness>; commandRegistry: ReturnType<typeof createComposerCommandRegistry> }) => T | Promise<T>,
  harness = createHarness(),
): Promise<T> {
  const commandRegistry = createComposerCommandRegistry()
  return withMountedRoot(
    e(PluginClientHostContext.Provider, { value: harness.hostPort },
      e(ComposerCommandContext.Provider, { value: commandRegistry },
        e(PluginClientContext.Provider, { value: ctx }, e(BtwDockTray, props)))),
    ({ host }) => fn({ host, harness, commandRegistry }),
  )
}

describe('btw-client-interactions', () => {
  beforeAll(async () => {
    mountPluginNamespaceGlobals({ ...HelmxPluginClient })
    rawModule = await importBuiltinClientModule(BTW_PLUGIN_ID)
    BtwDockTray = rawModule['BtwDockTray'] as typeof BtwDockTray
    BtwJoinReportCard = rawModule['BtwJoinReportCard'] as typeof BtwJoinReportCard
  })

  test('Fast Refresh exports and zero Emoji', () => {
    assert.deepEqual(Object.keys(rawModule).filter((k) => k !== '__esModule' && k !== '__helmxClientCss').sort(), ['BtwDockTray', 'BtwJoinReportCard'])
    assert.equal(EMOJI_RE.test(JSON.stringify(BTW_COPY)), false)
  })

  test('Parent /btw command: /btw <q> opens right-stage drawer; bare /btw re-opens existing or yields to host prefill', async () => {
    await withTray(makeSpyCtx({ conversationId: undefined }), {}, ({ host }) => assert.equal(host.innerHTML, ''))

    const ctx = makeSpyCtx({ conversationId: 10 }, 88)
    await withTray(ctx, { conversation: makeConv(10), composer: makeComposer('') }, async ({ host, harness, commandRegistry }) => {
      assert.equal(host.innerHTML, '')
      let res: { handled: boolean } | undefined
      await act(async () => { res = commandRegistry.invoke(BTW_PLUGIN_ID, BTW_COMMAND_ID, { source: 'shortcut' }) })
      assert.equal(res?.handled, false)
      assert.deepEqual([ctx.actionCalls.length, ctx.openConversationInSplitCalls.length, ctx.notifyCalls.length], [0, 0, 0])

      await act(async () => { res = commandRegistry.invoke(BTW_PLUGIN_ID, BTW_COMMAND_ID, { args: 'Check lock order', source: 'slash' }) })
      assert.equal(res?.handled, true)
      assert.deepEqual(ctx.actionCalls, [{ actionId: 'ask', input: { question: 'Check lock order', conversationId: 10, keepOpen: true, wait: false }, options: { conversationId: 10 } }])
      assert.deepEqual(ctx.openConversationInSplitCalls, [88])

      await act(async () => {
        harness.setDocValue(10, makeBtwState())
        harness.setConversationSummary(makeConv(88, { ownedBy: 'helmx', tags: [BTW_TAG], status: 'idle', unread: false }))
      })
      await act(async () => { res = commandRegistry.invoke(BTW_PLUGIN_ID, BTW_COMMAND_ID, { source: 'shortcut' }) })
      assert.equal(res?.handled, true)
      assert.deepEqual(ctx.openConversationInSplitCalls, [88, 88])
    })
  })

  test('Parent DockTray attention gating: 0px when idle+read, visible on working/unread/error with open/stop/dismiss', async () => {
    const ctx = makeSpyCtx({ conversationId: 10 }, 88)
    await withTray(ctx, { conversation: makeConv(10), composer: makeComposer() }, async ({ host, harness }) => {
      await act(async () => {
        harness.setDocValue(10, makeBtwState({ id: 'run-live', question: 'Where is cache checked?' }))
        harness.setConversationSummary(makeConv(88, { ownedBy: 'helmx', tags: [BTW_TAG], status: 'idle', unread: false }))
      })
      assert.ok(host.innerHTML === '' && harness.loadDetailCalls.length === 0)

      await act(async () => {
        harness.setConversationSummary(makeConv(88, { ownedBy: 'helmx', tags: [BTW_TAG], status: 'working', unread: false }))
        harness.setLiveValue(88, { conversationId: 88, text: 'Inspecting HookBridge now.', tools: [], updatedAt: 2000 })
      })
      assert.ok(host.querySelector('.dock-tray') && host.textContent?.includes('BTW') && host.textContent?.includes('Inspecting HookBridge now.'))
      assert.ok(harness.loadDetailCalls.length === 0 && !EMOJI_RE.test(host.textContent ?? ''))

      await actClick(mustQuery<HTMLButtonElement>(host, 'button.dock-tray-row-clickable'))
      assert.deepEqual(ctx.openConversationInSplitCalls, [88])

      await actClick(mustQuery<HTMLButtonElement>(host, 'button[aria-label="Stop side thread"]'))
      assert.deepEqual(ctx.actionCalls[0], { actionId: 'stop', input: { conversationId: 10 }, options: { conversationId: 10 } })

      await act(async () => harness.setConversationSummary(makeConv(88, { ownedBy: 'helmx', tags: [BTW_TAG], status: 'idle', unread: true })))
      assert.ok(host.textContent?.includes('Where is cache checked?'))
      await actClick(mustQuery<HTMLButtonElement>(host, 'button[aria-label="Discard side thread"]'))
      assert.deepEqual(ctx.actionCalls[1], { actionId: 'dismiss', input: { conversationId: 10 }, options: { conversationId: 10 } })

      await act(async () => harness.setConversationSummary(makeConv(88, { ownedBy: 'helmx', tags: [BTW_TAG], status: 'error', lastError: 'Model timeout', unread: false })))
      assert.ok(host.querySelector('.btw-dock-error') && host.textContent?.includes('Model timeout'))
      await act(async () => {
        harness.setDocValue(10, makeBtwState({ interruption: 'timeout' }))
        harness.setConversationSummary(makeConv(88, { status: 'idle', unread: false }))
      })
      assert.ok(host.textContent?.includes('Timed out') && !host.textContent?.includes('Ready'))
      await act(async () => harness.setConversationSummary(makeConv(88, { status: 'working' })))
      assert.ok(!host.textContent?.includes('Timed out'))
    })
  })

  test('#btw self-branch: renders 28px strip with Save as chat & Discard, read-only copy and /btw replace', async () => {
    const ctx = makeSpyCtx({ conversationId: 88, locale: 'zh-CN' }, 99)
    await withTray(ctx, { conversation: makeConv(88, { ownedBy: 'helmx', tags: [BTW_TAG], status: 'idle' }), composer: makeComposer('') }, async ({ host, harness, commandRegistry }) => {
      assert.ok(host.querySelector('.btw-session-strip') && host.textContent?.includes('临时旁问 · 不记入主对话') && !EMOJI_RE.test(host.textContent ?? ''))

      await act(async () => harness.setDocValue(88, makeBtwState({ id: 'run-ro', question: 'read only q', readOnly: true })))
      assert.ok(host.textContent?.includes('只读旁问 · 继承计划模式'))

      await act(async () => harness.setDocValue(88, makeBtwState({ interruption: 'aborted' })))
      assert.ok(host.textContent?.includes('已停止 · 发消息继续') && !host.textContent.includes('回灌主对话'))
      await actClick(buttonByText(host, '保存为对话'))
      await actClick(buttonByText(host, '销毁'))
      await act(async () => { commandRegistry.invoke(BTW_PLUGIN_ID, BTW_COMMAND_ID, { args: 'fresh side question', source: 'slash' }) })
      assert.deepEqual(ctx.actionCalls, [
        { actionId: 'keep', input: { conversationId: 88 }, options: { conversationId: 88 } },
        { actionId: 'dismiss', input: { conversationId: 88 }, options: { conversationId: 88 } },
        { actionId: 'ask', input: { question: 'fresh side question', conversationId: 88, keepOpen: true, wait: false }, options: { conversationId: 88 } },
      ])
      assert.deepEqual(ctx.openConversationInSplitCalls, [99])
    })
  })

  test('Cross-profile /btw @reviewer ask, parent tray badge, #btw Send to main turn selection, and BtwJoinReportCard', async () => {
    const crossState = makeBtwState({ id: 'run-cross', profileId: 'reviewer', parentProfileId: 'assistant' })
    const parentCtx = makeSpyCtx({ conversationId: 10, locale: 'en' }, 88)
    await withTray(parentCtx, { conversation: makeConv(10, { profileId: 'assistant' }), composer: makeComposer('') }, async ({ host, harness, commandRegistry }) => {
      await act(async () => { commandRegistry.invoke(BTW_PLUGIN_ID, BTW_COMMAND_ID, { args: '@reviewer Check lock order', source: 'slash' }) })
      assert.deepEqual(parentCtx.actionCalls, [{
        actionId: 'ask', input: { question: 'Check lock order', profileId: 'reviewer', conversationId: 10, keepOpen: true, wait: false }, options: { conversationId: 10 },
      }])
      await act(async () => {
        harness.setDocValue(10, crossState)
        harness.setConversationSummary(makeConv(88, { ownedBy: 'helmx', profileId: 'reviewer', tags: [BTW_TAG], status: 'working', unread: false }))
      })
      assert.ok(host.textContent?.includes('@reviewer'))
    })

    const btwCtx = makeSpyCtx({ conversationId: 88, locale: 'zh-CN' }, 88)
    const btwConvWorking = makeConv(88, { ownedBy: 'helmx', profileId: 'reviewer', tags: [BTW_TAG], status: 'working' })
    await withTray(btwCtx, { conversation: btwConvWorking, composer: makeComposer('') }, async ({ host, harness }) => {
      await act(async () => {
        harness.setDocValue(88, crossState)
      })
      assert.ok(host.textContent?.includes('@reviewer') && host.textContent?.includes('跨角色旁问 · 不记入主对话'))
      assert.equal([...host.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('回灌主对话')), false)

      await act(async () => harness.setConversationSummary(makeConv(88, { ownedBy: 'helmx', profileId: 'reviewer', tags: [BTW_TAG], status: 'idle' })))
      await actClick(buttonByText(host, '回灌主对话'))

      const dialog = mustQuery<HTMLElement>(document.body, '[role="dialog"]')
      assert.ok(dialog.textContent?.includes('第 2 轮') && dialog.textContent.includes('Why?') && dialog.textContent.includes('Add unit test'))
      assert.ok(!dialog.textContent?.includes('End of answer.'))
      await actClick(buttonByText(dialog, '展开完整答复'))
      assert.ok(dialog.textContent?.includes('End of answer.'))
      const checkboxes = [...dialog.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')]
      assert.deepEqual(checkboxes.map(c => c.getAttribute('aria-checked')), ['true', 'false', 'false'])
      await actClick(checkboxes[0]!)
      assert.ok(buttonByText(dialog, '发送 0 轮').disabled)
      await actClick(checkboxes[0]!)
      await actClick(checkboxes[1]!)
      await actType(mustQuery<HTMLInputElement>(dialog, 'input[aria-label="回灌主对话的可选附注"]'), '先看这两轮')
      await actClick(buttonByText(dialog, '发送 2 轮'))
      assert.deepEqual(btwCtx.actionCalls, [
        { actionId: 'turns', input: { conversationId: 88 }, options: { conversationId: 88 } },
        { actionId: 'join', input: { conversationId: 88, note: '先看这两轮', turnIds: [18, 12] }, options: { conversationId: 88 } },
      ])
      assert.ok(btwCtx.notifyCalls.length === 1 && !EMOJI_RE.test(host.textContent ?? ''))
    })

    const cardCtx = makeSpyCtx({ conversationId: 10, locale: 'en' })
    const cardHarness = createHarness()
    cardHarness.setConversationSummary(makeConv(88, { ownedBy: 'helmx', profileId: 'reviewer', tags: [BTW_TAG] }))
    const joinEntry = {
      id: 1, kind: 'helmx.input',
      data: {
        text: '<peer_assist from="@reviewer">Body</peer_assist>',
        meta: {
          renderer: BTW_JOIN_REPORT_RENDERER, fromProfileId: 'reviewer', btwConversationId: 88, question: 'Check lock order',
          note: 'Focus on item 1', summary: 'Focus on item 1', turns: [
            { id: 12, question: 'Check lock order', answer: 'Invert lock order A->B' },
            { id: 18, question: 'Any test?', answer: 'Add unit test' },
          ],
        },
      },
    }
    const renderCard = (entry: typeof joinEntry) =>
      e(PluginClientHostContext.Provider, { value: cardHarness.hostPort },
        e(PluginClientContext.Provider, { value: cardCtx }, e(BtwJoinReportCard, { entry, conversationId: 10 })))

    await withMountedRoot(renderCard(joinEntry), async ({ host, rerender }) => {
      for (const s of ['Peer assist', '@reviewer', '2 turns', 'Focus on item 1']) assert.ok(host.textContent?.includes(s), s)
      assert.equal(EMOJI_RE.test(host.textContent ?? ''), false)

      const trigger = mustQuery<HTMLButtonElement>(host, 'button.helmx-timeline-row-body[aria-haspopup="dialog"]')
      await actClick(trigger)
      const dialog = mustQuery<HTMLElement>(document.body, '.helmx-timeline-detail[role="dialog"]')
      assert.ok(!trigger.querySelector('.helmx-timeline-row-chevron') && dialog.textContent?.includes('Invert lock order A->B') && dialog.textContent?.includes('#88') && dialog.textContent.includes('Any test?') && dialog.textContent.includes('Add unit test'))
      await actClick(mustQuery<HTMLButtonElement>(dialog, 'button[aria-label="Close"]'))
      await actClick(mustQuery<HTMLButtonElement>(host, 'button.helmx-timeline-row-navigation[title="Open side thread"]'))
      assert.deepEqual(cardCtx.openConversationInSplitCalls, [88])

      await act(async () => cardHarness.setConversationSummary(undefined, 88))
      await rerender(renderCard(joinEntry))
      assert.ok(host.querySelector('button.helmx-timeline-row-navigation[title="Open side thread"]') === null)
    })
  })
})
