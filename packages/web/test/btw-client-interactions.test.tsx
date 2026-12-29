/**
 * builtin:btw compiled client TSX interactive DOM & contract tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test, vi } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type {
  ComposerController, ComposerScopeProps, ConversationLive,
  ConversationSummary, PluginClientContext as PluginClientContextType, TimelineRendererProps,
} from '@helmx/protocol'
import { createSessionDocHost } from './helpers/plugin-session-doc.js'
import { BTW_COPY } from '../../plugins/src/btw/client/copy.ts'
import { BTW_COMMAND_ID, BTW_JOIN_REPORT_RENDERER, BTW_PLUGIN_ID, BTW_SESSION_DOC, BTW_TAG, type BtwSessionState } from '../../plugins/src/btw/client/types.ts'
import { importBuiltinClientModule } from './helpers/builtin-clients.js'
import { actClick, actType, buttonByText, ensureHappyDom, mustQuery } from './helpers/dom-harness.js'
import { withFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { makeConversation, makeSpyHost } from './helpers/fixtures.js'

ensureHappyDom()
const { createComposerCommandRegistry } = await import('@helmx/plugin-client')

const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

const rawModule = await importBuiltinClientModule(BTW_PLUGIN_ID)
const BtwDockTray = rawModule.BtwDockTray as (p: Partial<ComposerScopeProps>) => React.ReactElement | null
const BtwJoinReportCard = rawModule.BtwJoinReportCard as (p: TimelineRendererProps) => React.ReactElement | null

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
      return { id: 'run-1', parentConversationId: 10, btwConversationId: nextBtwId, question: 'q', status: 'working', keepOpen: true, readOnly: false, answer: '', toolCalls: [], startedAt: 1000 }
    },
    ...overrides,
  })

function createHarness() {
  const session = createSessionDocHost(BTW_PLUGIN_ID, BTW_SESSION_DOC)
  const loadDetailCalls: number[] = []
  session.hostPort.loadConversationDetail = async (id) => { loadDetailCalls.push(id); return undefined }
  session.hostPort.markdown.view = ({ text }) => e('div', { className: 'stub-markdown' }, text)
  const setLiveValue = (id: number, value: ConversationLive) => session.store.updateLive(live => ({
    ...live, conversationLives: { ...live.conversationLives, [id]: value },
  }))
  return { ...session, loadDetailCalls, setLiveValue }
}

async function withTray<T>(
  ctx: PluginClientContextType,
  props: Partial<ComposerScopeProps>,
  fn: (m: { host: HTMLElement; harness: ReturnType<typeof createHarness>; commandRegistry: ReturnType<typeof createComposerCommandRegistry> }) => T | Promise<T>,
  harness = createHarness(),
): Promise<T> {
  const commandRegistry = createComposerCommandRegistry()
  return harness.withRoot(ctx, e(BtwDockTray, props), ({ host }) => fn({ host, harness, commandRegistry }), commandRegistry)
}

describe('btw-client-interactions', () => {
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

  test('Parent DockTray reads the cold conversation from a matching parent pointer', async () => {
    const parent = makeConv(10)
    const side = makeConv(88, { ownedBy: 'helmx', tags: [BTW_TAG], status: 'idle', unread: true })
    const harness = createHarness()
    await withFetchJson([{ match: call => call.pathname === '/api/conversations', respond: (call: RecordedFetchCall) => {
      assert.equal(new URLSearchParams(call.search).get('conversationIds'), '[88]')
      return { conversations: [side], watermark: { bootId: 'boot', seq: 0 } }
    } }], async ({ calls }) => {
      await withTray(makeSpyCtx(), { conversation: parent, composer: makeComposer() }, async ({ host }) => {
        await act(async () => harness.setDocValue(10, makeBtwState({ parentConversationId: 11 })))
        assert.ok(host.querySelector('.btw-dock-tray') === null)
        assert.equal(calls.length, 0)

        await act(async () => harness.setDocValue(10, makeBtwState()))
        assert.equal(host.querySelector('.btw-dock-tray')?.getAttribute('data-status'), 'idle')
        assert.equal(calls.length, 1)
        assert.deepEqual(harness.loadDetailCalls, [])
        assert.equal(harness.store.getConversationSummary(88), undefined)
      }, harness)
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
      assert.ok(host.querySelector('.dock-tray') && host.textContent?.includes('Quick question') && host.textContent?.includes('Inspecting HookBridge now.'))
      assert.ok(harness.loadDetailCalls.length === 0 && !EMOJI_RE.test(host.textContent ?? ''))

      await actClick(mustQuery<HTMLButtonElement>(host, 'button.dock-tray-row-clickable'))
      assert.deepEqual(harness.previews, [[88]])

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
      assert.ok(host.querySelector('.btw-session-strip') && host.textContent?.includes('临时问 · 不记入主对话') && !EMOJI_RE.test(host.textContent ?? ''))

      await act(async () => harness.setDocValue(88, makeBtwState({ id: 'run-ro', question: 'read only q', readOnly: true })))
      assert.ok(host.textContent?.includes('临时问 · 只读 · 继承计划模式'))

      await act(async () => harness.setDocValue(88, makeBtwState({ interruption: 'aborted' })))
      assert.ok(host.textContent?.includes('已停止 · 发消息继续') && !host.textContent.includes('带回'))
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

  test('Cross-profile /btw @reviewer ask, parent tray badge, #btw Bring back turn selection, and BtwJoinReportCard', async () => {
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
      assert.ok(host.textContent?.includes('@reviewer') && host.textContent?.includes('临时问 · 跨角色 · 不记入主对话'))
      assert.equal([...host.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('带回')), false)

      await act(async () => harness.setConversationSummary(makeConv(88, { ownedBy: 'helmx', profileId: 'reviewer', tags: [BTW_TAG], status: 'idle' })))
      await actClick(buttonByText(host, '带回'))

      const dialog = mustQuery<HTMLElement>(document.body, '[role="dialog"]')
      assert.ok(dialog.textContent?.includes('第 2 轮') && dialog.textContent.includes('Why?') && dialog.textContent.includes('Add unit test'))
      assert.ok(!dialog.textContent?.includes('End of answer.'))
      await actClick(buttonByText(dialog, '展开完整答复'))
      assert.ok(dialog.textContent?.includes('End of answer.'))
      const checkboxes = [...dialog.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')]
      assert.deepEqual(checkboxes.map(c => c.getAttribute('aria-checked')), ['true', 'false', 'false'])
      await actClick(checkboxes[0]!)
      assert.ok(buttonByText(dialog, '带回 0 轮').disabled)
      await actClick(checkboxes[0]!)
      await actClick(checkboxes[1]!)
      await actType(mustQuery<HTMLInputElement>(dialog, 'input[aria-label="带回主对话的可选附注"]'), '先看这两轮')
      await actClick(buttonByText(dialog, '带回 2 轮'))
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
    const renderCard = () => e(BtwJoinReportCard, { entry: joinEntry, conversationId: 10 })
    let subscriptions = 0
    const port = cardHarness.hostPort
    port.subscribeConversationWorkingSet = port.subscribeConversationDetail = port.subscribeConversationLive = port.subscribeConversationPendingAsks = () => assert.fail('Unexpected content subscription')
    const subscribe = port.subscribeConversationSummary
    port.subscribeConversationSummary = (id, notify) => {
      assert.equal(id, 88)
      subscriptions++
      const release = subscribe(id, notify)
      return () => { subscriptions--; release() }
    }
    await cardHarness.withRoot(cardCtx, renderCard(), async ({ host }) => {
      assert.match(host.textContent!, /Peer assist.*@reviewer.*Check lock order.*2 turns/)
      assert.doesNotMatch(host.textContent!, /Focus on item 1|Invert lock order|Add unit test/)
      assert.equal(EMOJI_RE.test(host.textContent ?? ''), false)
      assert.equal(subscriptions, 0)
      assert.equal(host.querySelectorAll('button').length, 1)
      assert.ok(!host.querySelector('[data-stacked]'))
      const trigger = mustQuery<HTMLButtonElement>(host, 'button.helmx-timeline-row-body[aria-haspopup="dialog"]')
      await actClick(trigger)
      const dialog = mustQuery<HTMLElement>(document.body, '.helmx-timeline-detail[role="dialog"]')
      assert.match(dialog.textContent!, /@reviewer.*#88.*Focus on item 1.*Check lock order.*Invert lock order A->B.*Any test\?.*Add unit test/)
      assert.equal(subscriptions, 1)
      const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
      try {
        await actClick(mustQuery(dialog, 'section button[aria-label]'))
        assert.deepEqual(copy.mock.calls, [['Focus on item 1\n\nCheck lock order\n\nInvert lock order A->B\n\nAny test?\n\nAdd unit test']])
      } finally { copy.mockRestore() }
      await actClick(buttonByText(dialog, 'Preview side thread'))
      assert.ok(!document.querySelector('[role="dialog"]'))
      assert.deepEqual(cardHarness.previews, [[88, 12]])
      assert.deepEqual(cardCtx.openConversationInSplitCalls, [])
      assert.equal(subscriptions, 0)
      await actClick(trigger)
      await act(async () => cardHarness.setConversationSummary(undefined, 88))
      const stale = mustQuery(document.body, '.helmx-timeline-detail[role="dialog"]')
      assert.doesNotMatch(stale.textContent!, /Preview side thread/)
      assert.match(stale.textContent!, /#88.*Add unit test/)
      await actClick(mustQuery(stale, 'button[aria-label="Close"]'))
      assert.equal(subscriptions, 0)
      assert.deepEqual(cardHarness.loadDetailCalls, [])
    })
  })
})
