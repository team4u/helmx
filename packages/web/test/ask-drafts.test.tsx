import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act } from 'react'
import { afterEach, test } from 'vitest'
import { actClick, actKey, actType, ensureHappyDom, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { deferred, makeAsk, makeConversation, makeTestStore } from './helpers/fixtures.js'
import { jsonOk, withFetchJson } from './helpers/fetch-stub.js'
import { getComposerDirtySummary } from '../src/conversation/conversation-stores.js'

ensureHappyDom()
const { AskDock } = await import('../src/conversation/AskDock.js')
const { withStoreRoot } = await import('./helpers/host-store.js')
afterEach(resetHappyDom)

const conversations = [makeConversation(2), makeConversation(3, { parentConversationId: 2 })]
const review = makeAsk({ id: 'review', conversationId: 3, expectedStateSeq: 7, inputSchema: {
  type: 'object', additionalProperties: false, required: ['note', 'mode'], properties: {
    note: { type: 'string' }, mode: { type: 'string', oneOf: [{ const: 'a' }, { const: 'b' }] },
  },
} })
const both = <><AskDock conversationId={2} /><AskDock conversationId={3} shortcutPanel="split" /></>
const note = (root: ParentNode) => root.querySelector<HTMLInputElement>('input')!
const submit = (root: ParentNode) => root.querySelector<HTMLButtonElement>('.ask-dock-submit-btn')!

test('父子面板共用意见和选择，快捷键提交最新答案，在途与冲突锁跨卸载保留', async () => {
  const store = makeTestStore({ conversations, pendingAsks: [review] })
  const reply = deferred<void>()
  await withFetchJson({ 'POST /api/asks/review/answer': async () => {
    await reply.promise
    return jsonOk({ error: { code: 'ask_state_conflict', message: 'Stale approval' } }, 409)
  } }, async stub => {
    await withStoreRoot(store, <AskDock conversationId={2} />, async ({ host, rerender }) => {
      await actType(note(host), 'draft')
      await rerender(both)
      await act(async () => store.actions.setLocale('zh-CN'))
      const [parent, child] = host.querySelectorAll<HTMLFormElement>('form.ask-dock')
      assert.equal(note(child!).value, 'draft')
      assert.deepEqual(getComposerDirtySummary().conversationIds, [2, 3])
      await actClick(child!.querySelectorAll('[role="radio"]')[1])
      await actType(note(child!), 'updated')
      assert.equal(parent!.querySelectorAll('[role="radio"]')[1]?.getAttribute('aria-checked'), 'true')
      assert.equal(note(parent!).value, 'updated')
      assert.equal(stub.calls.length, 0)
      await actKey(note(parent!), 'Enter')
      assert.deepEqual(stub.calls[0]?.json, { answers: { note: 'updated', mode: 'b' }, expectedStateSeq: 7 })
      assert.ok(submit(child!).disabled && note(child!).disabled)
    })
    await withStoreRoot(store, <AskDock conversationId={3} />, async ({ host }) => {
      assert.ok(submit(host).disabled)
      await act(async () => reply.resolve())
      await waitForCondition(() => !!host.querySelector('.callout-error'))
      assert.ok(submit(host).disabled)
      await actKey(note(host), 'Enter', { ctrlKey: true })
      assert.equal(stub.calls.length, 1)
      await act(async () => store.updateLive(s => ({ ...s, pendingAsks: [{ ...review, expectedStateSeq: 8 }] })))
      assert.equal(note(host).value, '')
      assert.ok(!host.querySelector('.callout-error'))
    })
  })
})

test('结构化表单和未完成 JSON 分请求保留，重挂后从另一面板校验和提交', async () => {
  const form = makeAsk({ id: 'form', conversationId: 3, inputSchema: {
    type: 'object', additionalProperties: false, properties: { count: { type: 'integer', title: 'Count' }, text: { type: 'string', title: 'Text' } },
  } })
  const json = makeAsk({ id: 'json', conversationId: 3, inputSchema: { type: 'object' } })
  const store = makeTestStore({ conversations, pendingAsks: [form, json] })
  await withStoreRoot(store, <AskDock conversationId={2} />, async ({ host }) => {
    await actType(note(host), '42')
    const text = host.querySelector<HTMLInputElement>('input[aria-label="Text"]')!
    await actType(text, 'x')
    await actType(text, '')
    await actClick(host.querySelectorAll('[role="tab"]')[1])
    await actType(host.querySelector('textarea'), '{"a":')
  })
  await withFetchJson({ 'POST /api/asks/form/answer': { ok: true } }, async stub => {
    await withStoreRoot(store, <AskDock conversationId={3} />, async ({ host }) => {
      assert.equal(note(host).value, '42')
      await actClick(submit(host))
      assert.deepEqual(stub.calls[0]?.json, { answers: { count: 42, text: '' } })
      await actClick(host.querySelectorAll('[role="tab"]')[1])
      const raw = host.querySelector('textarea')!
      assert.equal(raw.value, '{"a":')
      await actClick(submit(raw.closest('form')!))
      assert.match(host.textContent ?? '', /Enter a valid JSON object/)
      assert.equal(stub.calls.length, 1)
    })
  })
})

test('宿主隔离，最后一张卡卸载后由待处理集合和登出回收草稿', async () => {
  const store = makeTestStore({ conversations, pendingAsks: [review] })
  const dock = <AskDock conversationId={3} />
  const edit = () => withStoreRoot(store, dock, async ({ host }) => {
    assert.equal(note(host).value, '')
    await actType(note(host), 'private')
  })
  await edit()
  await withStoreRoot(makeTestStore({ conversations, pendingAsks: [review] }), dock, ({ host }) => assert.equal(note(host).value, ''))
  store.updateLive(s => ({ ...s, pendingAsks: [{ ...review }] }))
  await withStoreRoot(store, dock, ({ host }) => assert.equal(note(host).value, 'private'))
  store.updateLive(s => ({ ...s, pendingAsks: [] }))
  store.updateLive(s => ({ ...s, pendingAsks: [review] }))
  await edit()
  store.prepareLogoutHistoryReset()
  store.finishLogoutStateReset()
  store.updateLive(s => ({ ...s, conversations, pendingAsks: [review] }))
  await withStoreRoot(store, dock, ({ host }) => assert.equal(note(host).value, ''))
})

test('远端结算后，尚未卸载的旧卡片不能提交或取消', async () => {
  const store = makeTestStore({ conversations, pendingAsks: [review] })
  await withFetchJson({}, async stub => {
    await withStoreRoot(store, both, async ({ host }) => {
      await actType(note(host), 'review')
      await actClick(host.querySelector('[role="radio"]'))
      const answer = submit(host)
      const cancel = host.querySelector<HTMLButtonElement>('.ask-dock-cancel-btn')!
      assert.ok(!answer.disabled && !cancel.disabled)
      act(() => {
        store.updateLive(s => ({ ...s, pendingAsks: [] }))
        answer.click()
        cancel.click()
      })
      assert.equal(stub.calls.length, 0)
      assert.equal(getComposerDirtySummary().anyDirty, false)
    })
  })
})
