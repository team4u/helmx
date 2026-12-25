import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { act, type ComponentType } from 'react'
import { beforeAll, beforeEach, test } from 'vitest'
import type { TimelineRendererProps, ToolViewProps } from '@helmx/protocol/browser'
import { createBuiltinHostHarness, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { actClick, buttonByText, ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { deferred, makeConversation, makeConversationDetail } from './helpers/fixtures.js'
import { importCompiledPluginClient } from './helpers/plugin-namespace.js'

ensureHappyDom()
const pluginId = 'builtin:collaboration'
let Work: ComponentType<ToolViewProps>
let Message: ComponentType<TimelineRendererProps>
beforeAll(async () => {
  mountSharedPluginNamespaces({ realHooks: true })
  const root = fileURLToPath(new URL('../../plugins/src/collaboration/client', import.meta.url))
  const timeline = await importCompiledPluginClient(pluginId, root, 'timeline.tsx')
  Work = timeline.DispatchRow as typeof Work
  Message = timeline.CollaborationMessage as typeof Message
})
beforeEach(() => resetHappyDom())
const props = { conversationId: 1, callId: 't1', status: 'done' as const }
const identity = { sourceConversationId: 1, targetConversationId: 2, dispatchId: '1'.repeat(32) }
const request = { ...identity, renderer: 'collaboration:dispatch' }
const blocker = { ...identity, recipientConversationId: 1, kind: 'blocked', reportId: 'b'.repeat(32), delivery: 'delivered', summary: 'Missing test device', entryId: 17 }
const result = { ...blocker, kind: 'result', reportId: 'a'.repeat(32), entryId: 26, summary: 'Passed on tablet' }
const dispatch = { ...identity, text: 'Check release', status: 'pending', reports: [] as (typeof blocker)[] }

function fixture(canCompare = false) {
  let revision = { revision: 1 }
  const state = { task: dispatch as typeof dispatch & { scope?: { pluginId: string; id: string } }, delay: undefined as Promise<void> | undefined }
  const h = createBuiltinHostHarness({ pluginId, conversationId: 1, locale: 'zh-CN',
    conversations: [makeConversation(1, { title: 'Planning' }), makeConversation(2, { title: 'Release targets' }), makeConversation(3, { title: 'Review' })],
    onAction: async (_, action, input) => {
      assert.equal(action, 'dispatches')
      assert.deepEqual(input, { dispatchId: identity.dispatchId, limit: 1 })
      await state.delay
      return { dispatches: [state.task], total: 1 }
    },
  })
  const navigation = { active: false, canCompare, toggle() {}, openIfEmpty: () => false }
  Object.assign(h.port, { workbenchNavigation: () => ({ getSnapshot: () => navigation, subscribe: () => () => {} }) })
  const listeners = new Set<() => void>()
  h.port.getPluginDocValue = key => key === `${pluginId}/revision` ? revision : undefined
  h.port.subscribePluginDoc = (_, listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }
  const revise = () => act(async () => {
    revision = { revision: revision.revision + 1 }
    for (const listener of listeners) listener()
  })
  const remove = async (id: number) => {
    const get = h.port.getConversationSummary
    h.port.getConversationSummary = current => current === id ? undefined : get(current)
    await h.updateConversation(makeConversation(id))
  }
  return { ...h, state, revise, remove }
}

test('work updates from the assigned conversation and the matching dispatch, with separate source and detail actions', async () => {
  const h = fixture(true)
  const scope = { pluginId: 'test:groups', id: 'team' }
  const detailData = makeConversationDetail(2, { entries: [{ id: 1, kind: 'helmx.input', data: { id: `collaboration:dispatch:${identity.dispatchId}` } }] })
  h.port.getConversationDetail = id => id === 2 ? detailData : undefined
  h.state.task = { ...dispatch, scope }
  let opened = false
  const detail = { label: 'Tool details', onOpen() { opened = true } }
  await h.withMount(<Work {...props} toolName="collaboration_dispatch" presentationMeta={{ ...request, scope }} detail={detail} />, async ({ container }) => {
    await h.updateConversation(makeConversation(2, { status: 'working', title: 'Tablet', doing: 'Running device tests' }))
    assert.match(container.textContent!, /工作进展.*#2.*Tablet.*Running device tests.*进行中/)
    assert.doesNotMatch(container.textContent!, /查看原文/)
    await actClick(buttonByText(container, /工作进展/))
    await actClick(container.querySelector('[aria-label="Tool details"]'))
    assert.ok(opened)
    assert.deepEqual(h.logs.splitScreens, ['conversation:2'])
    const live = { conversationId: 2, text: 'Three browsers passed', tools: [], updatedAt: 1 }
    h.port.getConversationLive = id => id === 2 ? live : undefined
    await h.updateConversation(makeConversation(2, { status: 'working', doing: 'thinking...' }))
    assert.match(container.textContent!, /Three browsers passed/)
    await h.updateConversation(makeConversation(2, { status: 'done' }))
    assert.match(container.textContent!, /本轮结束/)
    assert.doesNotMatch(container.textContent!, /工作回报/)
    h.state.task = { ...dispatch, scope, status: 'blocked', reports: [{ ...blocker, delivery: 'pending' }] }
    await h.revise()
    await h.updateConversation(makeConversation(2, { status: 'working', pendingAskCount: 1 }))
    assert.match(container.textContent!, /遇到阻塞.*Missing test device.*等待答复/)
    await actClick(buttonByText(container, '查看原文'))
    h.state.task = { ...dispatch, scope, status: 'result', reports: [blocker, { ...result, delivery: 'pending' }] }
    await h.revise()
    assert.match(container.textContent!, /工作回报.*Passed on tablet/)
    await actClick(buttonByText(container, '查看原文'))
    assert.deepEqual(h.logs.splitScreens, ['conversation:2', 'conversation:2?entry=17', 'conversation:2?entry=26'])
    h.state.task = { ...dispatch, scope, status: 'result', reports: [blocker, result] }
    await h.revise()
    assert.match(container.textContent!, /已委托.*Check release/)
    assert.doesNotMatch(container.textContent!, /Passed on tablet|查看原文/)
    await h.remove(2)
    assert.doesNotMatch(container.textContent!, /Passed on tablet|查看原文|Tablet/)
  })
})

test('incoming requests link to the sender, routed reports link to the reporting conversation and retain their own summary', async () => {
  const h = fixture()
  const entry = (meta: object, id = 'reportId' in meta ? `collaboration:report:${meta.reportId}` : `collaboration:dispatch:${identity.dispatchId}`) =>
    ({ id: 4, kind: 'helmx.input', data: { id, origin: 'agent', meta, text: 'Full message' } })
  await h.withMount(<Message entry={entry(request)} conversationId={2} />, async ({ container, rerender }) => {
    assert.match(container.textContent!, /收到委托.*#1.*Planning.*Check release/)
    await actClick(buttonByText(container, /收到委托/))
    const routed = { ...blocker, recipientConversationId: 3 }
    h.state.task = { ...dispatch, status: 'result', reports: [routed, result] }
    await h.revise()
    assert.match(container.textContent!, /收到委托.*#1 → #2.*Check release/)
    assert.doesNotMatch(container.textContent!, /工作回报|Passed on tablet|查看原文/)
    await h.remove(1)
    await h.revise()
    assert.doesNotMatch(container.textContent!, /Planning/)
    assert.ok(!container.querySelector('[title="打开会话 #1"]'))
    await rerender(<Message entry={entry(request, 'unrelated')} conversationId={2} />)
    assert.doesNotMatch(container.textContent!, /收到委托|Check release/)
    const report = entry({ ...routed, renderer: 'collaboration:report' })
    await rerender(<Message entry={report} conversationId={3} />)
    assert.match(container.textContent!, /遇到阻塞.*#2 → #3.*Missing test device/)
    assert.doesNotMatch(container.textContent!, /Passed on tablet/)
    await actClick(buttonByText(container, /遇到阻塞/))
    await actClick(buttonByText(container, '查看原文'))
    assert.deepEqual(h.logs.screens, ['conversation:1', 'conversation:2', 'conversation:2?entry=17'])
    await rerender(<Message entry={entry({ ...routed, recipientConversationId: 2, renderer: 'collaboration:report' })} conversationId={2} />)
    assert.doesNotMatch(container.textContent!, /查看原文|Missing test device/)
  })
})

test('native, run_action and ACP reports verify the ledger before linking and never dispatch work', async () => {
  for (const toolName of ['collaboration_report', 'mcp__helmx__collaboration_report', 'run_action', 'helmx_action', 'mcp__helmx__helmx_action']) {
    const h = fixture()
    h.state.task = { ...dispatch, status: 'result', reports: [blocker, result] }
    const input = toolName.endsWith('action') ? { actionId: 'builtin:collaboration.report', input: { dispatchId: identity.dispatchId } } : { dispatchId: identity.dispatchId }
    const row = { ...props, toolName, conversationId: 2, input, presentationMeta: toolName === 'collaboration_report' ? result : undefined, result: JSON.stringify(result) }
    await h.withMount(<Work {...row} />, async ({ container, rerender }) => {
      assert.match(container.textContent!, /工作回报.*#2 → #1.*Planning.*Passed on tablet.*已送达/)
      await actClick(buttonByText(container, /工作回报/))
      await actClick(buttonByText(container, '查看原文'))
      assert.deepEqual(h.logs.screens, ['conversation:1', 'conversation:2?entry=26'])
      await rerender(<Work {...row} conversationId={1} />)
      assert.doesNotMatch(container.textContent!, /查看原文|Passed on tablet/)
      await rerender(<Work {...row} status="error" result="Failed to deliver" />)
      assert.match(container.textContent!, /Failed to deliver/)
      assert.doesNotMatch(container.textContent!, /已送达|查看原文/)
      assert.deepEqual(h.logs.actions.map(a => a.actionId), ['dispatches'])
      assert.deepEqual(h.logs.submissions, [])
    })
  }
})

test('a pending or stored report does not imply that the original sender received it', async () => {
  for (const delivery of ['pending', 'stored']) {
    const h = fixture()
    const receipt = { ...result, delivery }
    Reflect.deleteProperty(receipt, 'recipientConversationId')
    h.state.task = { ...dispatch, status: 'result', reports: [receipt] }
    await h.withMount(<Work {...props} conversationId={2} toolName="collaboration_report" presentationMeta={receipt} />, async ({ container }) => {
      assert.match(container.textContent!, /工作回报.*#2.*Passed on tablet/)
      assert.doesNotMatch(container.textContent!, /→|Planning/)
      assert.ok(!container.querySelector('[title="打开会话 #1"]'))
    })
  }
})

test('wrapped dispatch output is a lookup key only and cannot redirect across conversations or scopes', async () => {
  const h = fixture()
  const row = { ...props, toolName: 'run_action', presentationMeta: undefined, input: { actionId: 'builtin:collaboration.dispatch', input: { targetConversationId: 2 } } }
  await h.withMount(<Work {...row} result={JSON.stringify(identity)} />, async ({ container, rerender }) => {
    await actClick(buttonByText(container, /工作进展/))
    assert.deepEqual(h.logs.screens, ['conversation:2'])
    await h.revise()
    for (const result of ['truncated', JSON.stringify({ ...identity, targetConversationId: 3 }), JSON.stringify({ ...identity, scope: { pluginId: 'scope', id: 'beta' } })]) {
      await rerender(<Work {...row} result={result} />)
      assert.doesNotMatch(container.textContent!, /工作进展|Check release|Release targets/)
      assert.ok(!container.querySelector('button'))
    }
  })
})

test('revision invalidates stale navigation until the scoped request and actual recipient are verified again', async () => {
  const h = fixture()
  const scope = { pluginId: 'builtin:projects', id: 'alpha' }
  const routed = { ...result, scope, recipientConversationId: 3 }
  const scoped = { ...dispatch, scope, status: 'result', reports: [routed] }
  h.state.task = scoped
  const row = { ...props, conversationId: 2, toolName: 'collaboration_report', presentationMeta: { ...routed, recipientConversationId: 1 } }
  await h.withMount(<Work {...row} />, async ({ container, rerender }) => {
    await actClick(buttonByText(container, /工作回报.*#2 → #3/))
    assert.deepEqual(h.logs.screens, ['conversation:3'])
    await h.remove(3)
    assert.match(container.textContent!, /工作回报.*#2 → #3/)
    assert.ok(!container.querySelector('[title^="打开会话"]'))
    const delay = deferred<void>()
    h.state.delay = delay.promise
    await h.revise()
    assert.doesNotMatch(container.textContent!, /查看原文|Passed on tablet/)
    await act(async () => delay.resolve())
    assert.match(container.textContent!, /查看原文/)
    await rerender(<Work {...row} presentationMeta={{ ...routed, scope: { ...scope, pluginId: 'wrong' } }} />)
    assert.doesNotMatch(container.textContent!, /查看原文|Passed on tablet/)
  })
})


test('a direct request never displays the other conversation’s unrelated work', async () => {
  const h = fixture()
  const live = { conversationId: 2, text: 'Other private details', tools: [], updatedAt: 1 }
  h.port.getConversationLive = () => live
  await h.withMount(<Work {...props} toolName="collaboration_dispatch" presentationMeta={request} />, async ({ container }) => {
    await h.updateConversation(makeConversation(2, { status: 'working', doing: 'Private task' }))
    assert.match(container.textContent!, /Check release/)
    assert.doesNotMatch(container.textContent!, /private details|Private task/)
    await h.updateConversation(makeConversation(2, { status: 'error', lastError: 'Other private error' }))
    assert.doesNotMatch(container.textContent!, /private error/)
  })
})
