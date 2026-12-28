import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { ASSISTANT_TURN_FOOTER_SLOT, type AssistantTurnFooterSlotProps } from '@helmx/protocol/browser'
import { ensureHappyDom, flushMacrotask, resetHappyDom } from './helpers/dom-harness.js'
import { makeAsk, makeAssistantEntry, makeConversation, makePlugin, makeTestStore, makeUserEntry, deferred } from './helpers/fixtures.js'

ensureHappyDom()
const { act } = await import('react')
const { FollowUpSuggestions } = await import('../../plugins/src/follow-up/FollowUpSuggestions.js')
const { withEntryWindow } = await import('../src/conversation/entry-window-model.js')
const { ConversationPane } = await import('../src/conversation/ConversationPane.js')
const { seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { withStoreRoot } = await import('./helpers/host-store.js')
const { withFetchJson } = await import('./helpers/fetch-stub.js')
const { setComposerText, waitForComposerEditor } = await import('./helpers/composer-editor-harness.js')

afterEach(resetHappyDom)

const pluginId = 'builtin:follow-up'
const module = 'client.tsx'
const suggestions = ['展开说说为什么这个取舍更简单？', '怎么验证移动端没有阅读跳动？']
const entries = [makeUserEntry('第一个问题', { id: 1 }), makeAssistantEntry('历史回答', { id: 2 }),
  makeUserEntry('怎么优化？', { id: 3 }), makeAssistantEntry('改为按需加载。', { id: 4 })]
const selector = '.follow-up-choice'

function fixture(enabled: boolean, status: 'done' | 'blocked' = 'done', client = FollowUpSuggestions) {
  seedPluginClientModule(pluginId, module, { FollowUpSuggestions: client })
  const conversation = makeConversation(71, { completionSeq: 2, lastEntryId: 4, status })
  return makeTestStore({
    conversations: [conversation], conversationDetails: { [conversation.id]: { ...conversation, entries } },
    primaryTarget: { kind: 'conversation', conversationId: conversation.id },
    plugins: [makePlugin({ id: pluginId, clientHashes: { [module]: 'seeded' }, publicConfig: { enabled, model: 'faux/fast' } })],
    uiContributions: [{ pluginId, surface: 'plugin.slot', spec: {
      id: 'follow-up', target: ASSISTANT_TURN_FOOTER_SLOT, client: { module, export: 'FollowUpSuggestions' },
    } }],
  })
}

const pane = (staged = true) => <ConversationPane conversationId={71} staged={staged} />
const route = `POST /api/actions/${encodeURIComponent(pluginId)}/generate`

// Exercise the real slot, action RPC, and composer together. Accepting is only a local draft edit.
test('shows suggestions only below the latest answer and fills the focused draft without sending', async () => {
  const store = fixture(true)
  await withFetchJson({ [route]: { suggestions } }, async ({ calls }) => {
    await withStoreRoot(store, pane(), async ({ host }) => {
      const input = await waitForComposerEditor(host)
      const choices = Array.from(host.querySelectorAll<HTMLButtonElement>(selector))
      assert.deepEqual(choices.map(choice => choice.textContent), suggestions)
      assert.equal(choices[0]?.closest('[data-turn-tail-id]')?.getAttribute('data-turn-tail-id'), '4')
      assert.equal(input.value, '')
      await act(() => choices[0]!.click())
      assert.equal(input.value, suggestions[0])
      assert.ok(document.activeElement === input)
      assert.ok(host.querySelector(selector) === null)
      await act(() => setComposerText(input, ''))
      assert.ok(host.querySelector(selector) === null)
      const post = calls.filter(call => call.method === 'POST')
      assert.equal(post.length, 1)
      assert.equal(post[0]?.search, '?intent=query')
      assert.deepEqual(post[0]?.json, { conversationId: 71, input: { conversationId: 71, entryId: 4, completionSeq: 2 } })
    })
  })
})

test('IME or hide cancels in-flight suggestions, and leaving an empty draft does not revive stale results', async () => {
  for (const change of ['ime', 'hide', 'inert'] as const) {
    const store = fixture(true)
    const deferredResult = deferred<{ suggestions: string[] }>()
    await withFetchJson({ [route]: () => deferredResult.promise }, async ({ calls }) => {
      await withStoreRoot(store, pane(), async ({ host, rerender }) => {
        const input = await waitForComposerEditor(host)
        const pending = calls.find(call => call.method === 'POST')
        assert.ok(pending?.signal && !pending.signal.aborted)
        if (change === 'hide') await rerender(pane(false))
        else if (change === 'inert') {
          await act(async () => { host.setAttribute('inert', ''); await flushMacrotask() })
        } else await act(() => input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })))
        assert.ok(pending.signal.aborted)
        await act(() => deferredResult.resolve({ suggestions }))
        if (change === 'hide') await rerender(pane())
        else if (change === 'inert') await act(async () => { host.removeAttribute('inert'); await flushMacrotask() })
        else await act(() => input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })))
        assert.equal(input.value, '')
        assert.ok(host.querySelector(selector) === null)
        assert.equal(calls.filter(call => call.method === 'POST').length, 1)
      })
    })
  }
})

test('the public configuration opens and closes suggestions without remounting the pane', async () => {
  const store = fixture(false)
  const configured = makePlugin({ id: pluginId, clientHashes: { [module]: 'seeded' }, publicConfig: { enabled: true, model: 'faux/fast' } })
  await withFetchJson({ [route]: { suggestions } }, async ({ calls }) => {
    await withStoreRoot(store, pane(), async ({ host }) => {
      await waitForComposerEditor(host)
      assert.ok(host.querySelector(selector) === null)
      await act(() => store.actions.syncPlugins([configured]))
      assert.equal(host.querySelectorAll(selector).length, 2)
      await act(() => store.actions.syncPlugins([{ ...configured, publicConfig: { enabled: false, model: 'faux/fast' } }]))
      assert.ok(host.querySelector(selector) === null)
      assert.equal(calls.filter(call => call.method === 'POST').length, 1)
      await act(() => store.actions.syncPlugins([{ ...configured, publicConfig: { enabled: true, model: 'faux/next' } }]))
      assert.equal(host.querySelectorAll(selector).length, 2)
      assert.equal(calls.filter(call => call.method === 'POST').length, 2)
    })
  })
})

test('changing the same model’s thinking level clears cached suggestions and cancels the pending request', async () => {
  const store = fixture(true)
  const configured = makePlugin({ id: pluginId, clientHashes: { [module]: 'seeded' } })
  const delayed = deferred<{ suggestions: string[] }>()
  const replacements = ['可以用一个更小的示例解释吗？']
  const responses = [{ suggestions }, delayed.promise, { suggestions: replacements }]
  let requests = 0
  await withFetchJson({ [route]: () => responses[requests++] }, async ({ calls }) => {
    await withStoreRoot(store, pane(), async ({ host }) => {
      await waitForComposerEditor(host)
      assert.equal(host.querySelectorAll(selector).length, 2)
      const configure = (thinkingLevel: 'low' | 'off') => act(() => store.actions.syncPlugins([{
        ...configured, publicConfig: { enabled: true, model: 'faux/fast', thinkingLevel },
      }]))
      await configure('low')
      assert.ok(host.querySelector(selector) === null)
      const pending = calls.filter(call => call.method === 'POST')[1]
      assert.ok(pending?.signal && !pending.signal.aborted)
      await configure('off')
      assert.ok(pending.signal.aborted)
      assert.equal(host.querySelector(selector)?.textContent, replacements[0])
      await act(() => delayed.resolve({ suggestions }))
      assert.equal(host.querySelector(selector)?.textContent, replacements[0])
      assert.equal(requests, 3)
    })
  })
})

test('a capacity rejection allows suggestions to load when the pane becomes visible again', async () => {
  const store = fixture(true)
  let requests = 0
  await withFetchJson({ [route]: () => ++requests === 1
    ? Response.json({ error: { code: 'follow_up_busy', message: 'At capacity' } }, { status: 429 })
    : { suggestions },
  }, async () => {
    await withStoreRoot(store, pane(), async ({ host, rerender }) => {
      await waitForComposerEditor(host)
      assert.ok(host.querySelector(selector) === null)
      assert.equal(requests, 1)
      await rerender(pane(false))
      await rerender(pane())
      assert.equal(host.querySelectorAll(selector).length, 2)
      assert.equal(requests, 2)
    })
  })
})

test('typing dismisses the suggestions even when paging remounts the latest answer', async () => {
  const store = fixture(true)
  await withFetchJson({ [route]: { suggestions } }, async ({ calls }) => {
    await withStoreRoot(store, pane(), async ({ host }) => {
      const input = await waitForComposerEditor(host)
      assert.equal(host.querySelectorAll(selector).length, 2)
      await act(() => setComposerText(input, '自己的问题'))
      await act(() => setComposerText(input, ''))
      const detail = store.getConversationDetail(71)!
      const history = withEntryWindow({ ...detail, entries: entries.slice(0, 2) }, { newerTrimmed: true, anchors: [], bytes: 0, overflow: false })
      await act(() => store.updateLive(state => ({ ...state, conversationDetails: { 71: history } })))
      assert.ok(host.querySelector(`[data-helmx-slot="${ASSISTANT_TURN_FOOTER_SLOT}"]`) === null)
      await act(() => store.updateLive(state => ({ ...state, conversationDetails: { 71: detail } })))
      assert.ok(host.querySelector(selector) === null)
      assert.equal(calls.filter(call => call.method === 'POST').length, 1)
    })
  })
})

test('a retained insert callback respects a newly pending child approval', async () => {
  let original: AssistantTurnFooterSlotProps['insertDraft'] | undefined
  let active = false
  function Capture(props: AssistantTurnFooterSlotProps) {
    active = props.active
    if (active) original = props.insertDraft
    return null
  }
  const store = fixture(true, 'done', Capture)
  await withStoreRoot(store, pane(), async ({ host }) => {
    const input = await waitForComposerEditor(host)
    assert.ok(active)
    const insert = original
    assert.ok(insert)
    await act(() => store.updateLive(state => ({
      ...state,
      conversations: [...state.conversations, makeConversation(72, { parentConversationId: 71 })],
      pendingAsks: [makeAsk({ conversationId: 72 })],
    })))
    assert.equal(active, false)
    assert.equal(insert('A stale suggestion?'), false)
    assert.equal(input.value, '')
  })
})

test('disabled settings and blocked turns leave no suggestion rows or model request', async () => {
  for (const store of [fixture(false), fixture(true, 'blocked')]) {
    await withFetchJson({ [route]: { suggestions } }, async ({ calls }) => {
      await withStoreRoot(store, pane(), async ({ host }) => {
        await waitForComposerEditor(host)
        assert.ok(host.querySelector(selector) === null)
        assert.ok(calls.every(call => call.method !== 'POST'))
      })
    })
  }
})
