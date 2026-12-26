import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { collaboration as pluginId, loadCollaborationClient } from './collaboration-fixture.js'
import { act, type ComponentType } from 'react'
import { beforeAll, beforeEach, test } from 'vitest'
import type { AskSpec, TimelineRendererProps, ToolViewProps } from '@helmx/protocol/browser'
import { createBuiltinHostHarness } from './helpers/builtin-clients.js'
import { actClick, buttonByText, ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { useConversationAttention } from '@helmx/plugin-client'
import { ConversationAttentionHost } from '../src/overview/ConversationAttentionHost.js'
import { deferred, makeAsk, makePlugin, makeConversation, makeConversationDetail } from './helpers/fixtures.js'

ensureHappyDom()
let Work: ComponentType<ToolViewProps>
let Message: ComponentType<TimelineRendererProps>
beforeAll(async () => {
  const timeline = await loadCollaborationClient('timeline.tsx')
  Work = timeline.DispatchRow as typeof Work
  Message = timeline.CollaborationMessage as typeof Message
})
beforeEach(() => resetHappyDom())
const props = { conversationId: 1, callId: 't1', status: 'done' as const }
const identity = { sourceConversationId: 1, targetConversationId: 2, dispatchId: '1'.repeat(32) }
const request = { ...identity, renderer: 'collaboration:dispatch' }
const blocker = { ...identity, recipientConversationId: 1, kind: 'blocked', reportId: 'b'.repeat(32), delivery: 'delivered', summary: 'Missing test device', entryId: 17 }
const result = { ...blocker, kind: 'result', reportId: 'a'.repeat(32), entryId: 26, summary: 'Passed on tablet' }
const dispatch = { ...identity, submissionId: 21, turnEnded: false, independent: true, text: 'Check release', status: 'pending', reports: [] as (typeof blocker & { automaticAsk?: true })[] }
const second = { ...dispatch, submissionId: 23, dispatchId: '2'.repeat(32), text: 'Verify billing' }
const input = (meta: typeof request & { scope?: { pluginId: string; id: string } }, id = 1) => ({ id, kind: 'helmx.input', data: { id: `collaboration:dispatch:${meta.dispatchId}`, origin: 'agent', meta } })

function fixture(canCompare = false) {
  let revision = { generation: 'one', revision: 1, recent: [] as string[] }
  const directory = { byConversation: {} as Record<string, string>, groups: [] as { id: string }[] }
  const state = { task: dispatch as typeof dispatch & { scope?: { pluginId: string; id: string } }, delay: undefined as Promise<void> | undefined }
  const h = createBuiltinHostHarness({ pluginId, conversationId: 1, locale: 'zh-CN',
    conversations: [makeConversation(1, { title: 'Planning' }), makeConversation(2, { title: 'Release targets' }), makeConversation(3, { title: 'Review' })],
    onAction: async (_, action, input) => {
      assert.equal(action, 'dispatches')
      const task = input.dispatchId === second.dispatchId ? second : state.task
      assert.deepEqual(input, { dispatchId: task.dispatchId, limit: 1 })
      await state.delay
      return { dispatches: [task], total: 1 }
    },
  })
  const navigation = { active: false, canCompare, toggle() {}, openIfEmpty: () => false }
  Object.assign(h.port, { workbenchNavigation: () => ({ getSnapshot: () => navigation, subscribe: () => () => {} }) })
  const listeners = new Set<() => void>()
  let binding: { pluginId: string; doc: string } | null = null
  let members = directory
  h.port.getPluginDocValue = key => key === `${pluginId}/revision` ? revision : key === `${pluginId}/scope-directory` ? binding
    : key === `${binding?.pluginId}/directory` ? members : undefined
  const group = async (scope: { pluginId: string; id: string } | null, ids = [1, 2, 3]) => act(async () => {
    binding = scope && { pluginId: scope.pluginId, doc: 'directory' }
    members = scope ? { byConversation: Object.fromEntries(ids.map(i => [i, scope.id])), groups: [{ id: scope.id }] } : directory
    for (const listener of listeners) listener()
  })
  h.port.subscribePluginDoc = (_, listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }
  const revise = (id = identity.dispatchId, gap = 1, generation = revision.generation) => act(async () => {
    revision = { generation, revision: revision.revision + gap, recent: [...revision.recent, id].slice(-64) }
    for (const listener of listeners) listener()
  })
  const remove = async (id: number) => {
    const get = h.port.getConversationSummary
    h.port.getConversationSummary = current => current === id ? undefined : get(current)
    await h.updateConversation(makeConversation(id))
  }
  return { ...h, state, revise, remove, group }
}

test('work updates from the assigned conversation and the matching dispatch, with separate source and detail actions', async () => {
  const h = fixture(true)
  const scope = { pluginId: 'test:groups', id: 'team' }
  await h.group(scope)
  h.port.loadConversationDetail = async () => assert.fail('No history query is necessary for dispatch status')
  h.state.task = { ...dispatch, scope }
  let opened = false
  const detail = { label: 'Tool details', onOpen() { opened = true } }
  await h.withMount(<Work {...props} toolName="collaboration_dispatch" presentationMeta={{ ...request, scope }} detail={detail} />, async ({ container }) => {
    await h.updateConversation(makeConversation(2, { status: 'working', runSubmissionId: 21, lastEntryId: 1, title: 'Tablet', doing: 'Running device tests' }))
    assert.match(container.textContent!, /Tablet.*已委托.*Running device tests.*Check release.*进行中/)
    assert.doesNotMatch(container.textContent!, /查看原文/)
    await actClick(buttonByText(container, /已委托/))
    await actClick(container.querySelector('[aria-label="Tool details"]'))
    assert.ok(opened)
    assert.deepEqual(h.logs.splitScreens, ['conversation:2'])
    const live = { conversationId: 2, text: 'Three browsers passed', tools: [], updatedAt: 1 }
    h.port.getConversationLive = id => id === 2 ? live : undefined
    await h.updateConversation(makeConversation(2, { status: 'working', runSubmissionId: 21, lastEntryId: 1, doing: 'Running tests' }))
    assert.match(container.textContent!, /Running tests/)
    assert.doesNotMatch(container.textContent!, /Three browsers passed/)
    h.state.task = { ...dispatch, scope, turnEnded: true }
    await h.revise()
    for (const status of ['done', 'idle'] as const) {
      await h.updateConversation(makeConversation(2, { status, lastEntryId: 1 }))
      assert.match(container.textContent!, /本轮结束 · 等待回报/)
    }
    assert.doesNotMatch(container.textContent!, /工作回报/)
    h.state.task = { ...dispatch, scope, status: 'blocked', reports: [{ ...blocker, delivery: 'pending' }] }
    await h.revise()
    await h.updateConversation(makeConversation(2, { status: 'working', pendingAskCount: 1 }))
    assert.match(container.textContent!, /Missing test device.*Check release.*遇到阻塞.*待投递/)
    await actClick(buttonByText(container, '查看原文'))
    h.state.task = { ...dispatch, scope, status: 'result', reports: [blocker, { ...result, delivery: 'pending' }] }
    await h.revise()
    assert.match(container.textContent!, /Passed on tablet.*Check release.*待投递/)
    await actClick(buttonByText(container, '查看原文'))
    assert.deepEqual(h.logs.splitScreens, ['conversation:2', 'conversation:2?entry=17', 'conversation:2?entry=26'])
    h.state.task = { ...dispatch, scope, status: 'result', reports: [blocker, result] }
    await h.revise()
    assert.match(container.textContent!, /已委托.*Check release.*已收到回报/)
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
    assert.match(container.textContent!, /Planning.*Check release.*收到委托/)
    await actClick(buttonByText(container, /收到委托/))
    const routed = { ...blocker, recipientConversationId: 3 }
    h.state.task = { ...dispatch, status: 'result', reports: [routed, result] }
    await h.revise()
    assert.match(container.textContent!, /Planning.*Check release.*收到委托/)
    assert.doesNotMatch(container.textContent!, /工作回报|Passed on tablet|查看原文/)
    await h.remove(1)
    await h.revise()
    assert.doesNotMatch(container.textContent!, /Planning/)
    assert.ok(!container.querySelector('[title="打开会话 #1"]'))
    await rerender(<Message entry={entry(request, 'unrelated')} conversationId={2} />)
    assert.doesNotMatch(container.textContent!, /收到委托|Check release/)
    const report = entry({ ...routed, renderer: 'collaboration:report' })
    await rerender(<Message entry={report} conversationId={3} />)
    assert.match(container.textContent!, /Release targets.*Missing test device.*阻塞回报/)
    assert.doesNotMatch(container.textContent!, /Passed on tablet/)
    await actClick(buttonByText(container, /阻塞回报/))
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
      assert.match(container.textContent!, /Planning.*工作回报.*Passed on tablet.*已送达 #1/)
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
      assert.match(container.textContent!, /Release targets.*工作回报.*Passed on tablet/)
      assert.match(container.textContent!, delivery === 'pending' ? /待投递/ : /已保存/)
      assert.doesNotMatch(container.textContent!, /→|Planning|已送达|已收到回报/)
      assert.ok(!container.querySelector('[title="打开会话 #1"]'))
    })
  }
})

test('wrapped dispatch output is a lookup key only and cannot redirect across conversations or scopes', async () => {
  const h = fixture()
  const row = { ...props, toolName: 'run_action', presentationMeta: undefined, input: { actionId: 'builtin:collaboration.dispatch', input: { targetConversationId: 2 } } }
  await h.withMount(<Work {...row} result={JSON.stringify(identity)} />, async ({ container, rerender }) => {
    await actClick(buttonByText(container, /已委托/))
    assert.deepEqual(h.logs.screens, ['conversation:2'])
    await h.revise()
    for (const result of ['truncated', JSON.stringify({ ...identity, targetConversationId: 3 }), JSON.stringify({ ...identity, scope: { pluginId: 'scope', id: 'beta' } })]) {
      await rerender(<Work {...row} result={result} />)
      assert.doesNotMatch(container.textContent!, /已委托|Check release|Release targets/)
      assert.ok(!container.querySelector('button'))
    }
  })
})

test('revision invalidates stale navigation until the scoped request and actual recipient are verified again', async () => {
  const h = fixture()
  const scope = { pluginId: 'builtin:projects', id: 'alpha' }
  const routed = { ...result, scope, recipientConversationId: 3 }
  const scoped = { ...dispatch, scope, status: 'result', reports: [routed] }
  await h.group(scope)
  h.state.task = scoped
  const row = { ...props, conversationId: 2, toolName: 'collaboration_report', presentationMeta: { ...routed, recipientConversationId: 1 } }
  await h.withMount(<Work {...row} />, async ({ container, rerender }) => {
    await actClick(buttonByText(container, /工作回报.*已送达 #3/))
    assert.deepEqual(h.logs.screens, ['conversation:3'])
    await h.remove(3)
    assert.match(container.textContent!, /工作回报.*已送达 #3/)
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

for (const historical of [false, true]) {
  test(`${historical ? 'a historical report' : 'an unmatched request'} never adopts another turn’s status or light`, async () => {
    const h = fixture()
    if (historical) h.state.task = { ...dispatch, status: 'result', reports: [result] }
    const row = historical
      ? <Message conversationId={1} entry={{ id: 3, kind: 'helmx.input', data: { id: `collaboration:report:${result.reportId}`, origin: 'agent', meta: { ...result, renderer: 'collaboration:report' } } }} />
      : <Work {...props} toolName="collaboration_dispatch" presentationMeta={request} />
    await h.withMount(row, async ({ container }) => {
      const content = container.textContent
      assert.match(content!, historical ? /Passed on tablet/ : /Check release/)
      for (const status of ['working', 'blocked', 'error', 'done'] as const) {
        await h.updateConversation(makeConversation(2, { title: 'Release targets', status, pendingAskCount: Number(status === 'blocked'), doing: 'Other work', lastError: 'Other error' }))
        assert.equal(container.textContent, content)
        assert.ok(!container.querySelector('[data-tone]'))
      }
    })
  })
}

test('replayed requests, report and receipt share one query, ignore unrelated revisions and release all content subscriptions', async () => {
  const h = fixture()
  let subscriptions = 0
  h.port.subscribeConversationDetail = h.port.subscribeConversationLive = h.port.subscribeConversationPendingAsks = () => {
    subscriptions++
    return () => { subscriptions-- }
  }
  const outgoing = <Work {...props} toolName="collaboration_dispatch" presentationMeta={request} />
  const incoming = <Message conversationId={2} entry={input(request)} />
  await h.withMount(<>{outgoing}{outgoing}{incoming}</>, async ({ container, rerender }) => {
    assert.equal(h.logs.actions.length, 1)
    assert.match(container.textContent!, /已委托.*等待回报/)
    h.state.task = { ...dispatch, status: 'result', reports: [result] }
    await h.revise()
    assert.equal(h.logs.actions.length, 2)
    assert.equal(subscriptions, 0)
    const report = <Work {...props} conversationId={2} toolName="collaboration_report" presentationMeta={result} />
    await rerender(<>{outgoing}{report}{incoming}</>)
    assert.equal(h.logs.actions.length, 2)
    assert.match(container.textContent!, /Check release.*已收到回报.*Passed on tablet.*已送达 #1/)
    for (const id of ['', second.dispatchId, '', 'a'.repeat(32)]) await h.revise(id)
    assert.equal(h.logs.actions.length, 2)
    assert.equal(subscriptions, 0)
    await h.revise(second.dispatchId, 100)
    assert.equal(h.logs.actions.length, 3)
    await h.revise('', 0, 'restart')
    assert.equal(h.logs.actions.length, 4)
    assert.equal(subscriptions, 0)
    await rerender(<></>)
    await rerender(outgoing)
    assert.equal(h.logs.actions.length, 5)
    assert.equal(subscriptions, 0)
  })
})

test('only the verified latest independent request gets progress and its current question, even on the same target', async () => {
  const h = fixture()
  const meta = { ...request, dispatchId: second.dispatchId }
  await h.group({ pluginId: 'test:scope', id: 'elsewhere' }, [])
  const detail = makeConversationDetail(2, { lastEntryId: 3, nextCursor: 'older', entries: [input(meta, 3)] })
  h.port.getConversationDetail = () => detail
  const question: AskSpec = { conversationId: 2, title: 'Which plan?', kind: 'question', ownerPluginId: 'core:ask_user', id: 'q', createdAt: 10, status: 'pending', inputSchema: {}, initialValues: {} }
  const asks = [question]
  h.port.getConversationPendingAsks = () => asks
  const working = makeConversation(2, { lastEntryId: 3, runSubmissionId: 23, runStartedAt: 5, status: 'working', doing: 'Checking invoices' })
  const blocked = { ...working, status: 'blocked' as const, pendingAskCount: 1, pendingAskSince: 10 }
  await h.withMount(<>
    <section><Work {...props} toolName="collaboration_dispatch" presentationMeta={request} /></section>
    <section><Work {...props} toolName="collaboration_dispatch" presentationMeta={meta} /></section>
  </>, async ({ container }) => {
    const [old, current] = container.querySelectorAll('section')
    await h.updateConversation(working)
    assert.match(current!.textContent!, /Checking invoices.*Verify billing.*进行中/)
    assert.match(old!.textContent!, /Check release.*等待回报/)
    await h.updateConversation(blocked)
    assert.match(current!.textContent!, /Which plan\?.*前往回答/)
    await actClick(buttonByText(current!, /前往回答/))
    assert.deepEqual(h.logs.screens, ['conversation:2'])
    assert.doesNotMatch(old!.textContent!, /Checking invoices|Which plan|等待答复|进行中/)
    assert.ok(!old!.querySelector('[data-tone]'))
    const approval = [{ ...question, kind: 'approval' as const, ownerPluginId: 'builtin:workflow', title: 'Separate job' }]
    h.port.getConversationPendingAsks = () => approval
    await h.updateConversation({ ...blocked })
    assert.doesNotMatch(current!.textContent!, /Which plan|Separate job|前往审批|前往回答/)
    h.port.getConversationPendingAsks = () => asks
    // A paged or stale detail that still ends in this input is not proof of the active run.
    for (const runSubmissionId of [undefined, 77]) {
      await h.updateConversation({ ...blocked, runSubmissionId })
      assert.doesNotMatch(container.textContent!, /Which plan|等待答复|进行中|前往回答/)
      assert.ok(!container.querySelector('[data-tone]'))
    }
    await h.updateConversation(working)
    await h.group(null)
    assert.doesNotMatch(container.textContent!, /Checking invoices|进行中/)
    assert.equal(h.logs.actions.length, 2)
    await h.revise(second.dispatchId)
    assert.equal(h.logs.actions.length, 3)
    assert.equal(h.logs.actions.at(-1)?.input.dispatchId, second.dispatchId)
  })
})

test('an answered automatic blocker remains a historical report and closing the request ends monitoring', async () => {
  const h = fixture()
  await h.group({ pluginId: 'test:scope', id: 'elsewhere' }, [])
  const auto = { ...blocker, automaticAsk: true as const }
  h.state.task = { ...dispatch, status: 'blocked', reports: [auto] }
  const entry = { id: 4, kind: 'helmx.input', data: { id: `collaboration:report:${auto.reportId}`, origin: 'agent', meta: { ...auto, renderer: 'collaboration:report' } } }
  await h.withMount(<><section><Work {...props} toolName="collaboration_dispatch" presentationMeta={request} /></section><Message entry={entry} conversationId={1} /></>, async ({ container }) => {
    const row = container.querySelector('section')!
    await h.updateConversation(makeConversation(2, { status: 'blocked', runSubmissionId: 21, lastEntryId: 1, runStartedAt: 3, pendingAskCount: 1, pendingAskSince: 5 }))
    assert.match(row.textContent!, /等待答复/)
    await h.updateConversation(makeConversation(2, { status: 'working', runSubmissionId: 21, lastEntryId: 1, doing: 'Testing again' }))
    assert.match(row.textContent!, /Testing again.*进行中/)
    h.state.task = { ...h.state.task, status: 'pending' }
    await h.revise()
    assert.doesNotMatch(row.textContent!, /阻塞|Missing test device|等待答复/)
    h.state.task = { ...h.state.task, status: 'closed' }
    await h.revise()
    assert.match(row.textContent!, /Check release.*已结束/)
    assert.doesNotMatch(row.textContent!, /Testing again|查看原文|收到回报/)
    assert.match(container.textContent!, /会话 #2 发起了答复请求。.*阻塞回报.*查看原文/)
    assert.ok(!container.querySelector('[data-tone]'))
  })
})

test('a changed directory, lost identity or outdated response cannot restore a stale destination', async () => {
  const h = fixture()
  const scope = { pluginId: 'test:scope', id: 'beta' }
  await h.group(scope)
  const routed = { ...result, scope, recipientConversationId: 3 }
  h.state.task = { ...dispatch, scope, status: 'result', reports: [routed] }
  let authenticated = true
  const listeners = new Set<() => void>()
  h.port.getAuthenticated = () => authenticated
  h.port.subscribeAuthenticated = fn => { listeners.add(fn); return () => { listeners.delete(fn) } }
  const auth = (value: boolean) => act(async () => { authenticated = value; listeners.forEach(fn => fn()) })
  await h.withMount(<Work {...props} toolName="collaboration_dispatch" presentationMeta={{ ...request, scope }} />, async ({ container }) => {
    assert.match(container.textContent!, /Passed on tablet.*Check release.*已送达 #3/)
    assert.doesNotMatch(container.textContent!, /已收到回报/)
    await h.group(scope, [1, 3])
    assert.doesNotMatch(container.textContent!, /查看原文|Passed on tablet|Release targets/)
    await h.group(null)
    assert.doesNotMatch(container.textContent!, /查看原文|Passed on tablet|Release targets/)
    await h.group(scope)
    const delayed = deferred<void>()
    h.state.delay = delayed.promise
    await h.revise()
    await auth(false)
    h.state.delay = undefined
    h.state.task = { ...dispatch, scope, status: 'closed' }
    await auth(true)
    await act(async () => delayed.resolve())
    assert.match(container.textContent!, /已结束/)
    assert.doesNotMatch(container.textContent!, /查看原文|Passed on tablet/)
    await auth(false)
    assert.doesNotMatch(container.textContent!, /Check release|Release targets/)
    assert.ok(!container.querySelector('button'))
  })
})

test('direct requests across scopes never expose live work when the directory goes away', async () => {
  const h = fixture()
  h.state.task = { ...dispatch, independent: false }
  await h.group({ pluginId: 'test:scope', id: 'target' }, [2])
  await h.withMount(<Work {...props} toolName="collaboration_dispatch" presentationMeta={request} />, async ({ container }) => {
    await h.updateConversation(makeConversation(2, { status: 'working', runSubmissionId: 21, lastEntryId: 1, doing: 'Other project' }))
    assert.match(container.textContent!, /等待回报/)
    await h.group(null)
    assert.match(container.textContent!, /Check release.*等待回报/)
    assert.doesNotMatch(container.textContent!, /Other project|进行中/)
    assert.ok(!container.querySelector('[data-tone]'))
  })
})

test('a failed shared refresh drops old links and a retry updates all copies without accepting late responses', async () => {
  const h = fixture()
  const row = <Work {...props} toolName="collaboration_dispatch" presentationMeta={request} />
  await h.withMount(<>{row}{row}</>, async ({ container }) => {
    const stale = deferred<void>()
    h.state.delay = stale.promise
    await h.revise()
    const failed = deferred<void>()
    h.state.delay = failed.promise
    await h.revise()
    await act(async () => failed.reject(new Error('Lookup failed')))
    assert.match(container.textContent!, /Lookup failed/)
    assert.doesNotMatch(container.textContent!, /Check release/)
    assert.ok(!container.querySelector('[title^="打开会话"]'))
    h.state.delay = undefined
    h.state.task = { ...dispatch, status: 'closed' }
    await actClick(buttonByText(container, '重试'))
    await act(async () => stale.resolve())
    assert.equal(container.textContent!.match(/已结束/g)?.length, 2)
    assert.equal(h.logs.actions.length, 4)
  })
})

test('a verified live dispatch follows its execution tree, preserves root navigation and drops stale actions on a scope or run change', async () => {
  const h = fixture(true)
  const scope = { pluginId: 'test:groups', id: 'team' }
  await h.group(scope)
  h.state.task = { ...dispatch, scope }
  const directory = { revision: 1, groups: [{ id: 'team', label: 'Team' }], byConversation: { 1: 'team', 2: 'team' } }
  const worker = makeConversation(2, { status: 'working', runSubmissionId: 21, runStartedAt: 5, doing: 'Running tests' })
  const child = makeConversation(4, { parentConversationId: 2, ownedBy: 'helmx' })
  const ask = makeAsk({ id: 'question', conversationId: 4, kind: 'question', createdAt: 9, inputSchema: {}, title: 'Which branch?' })
  const approval = makeAsk({ id: 'approval', conversationId: 4, createdAt: 12, title: 'Start the deploy?' })
  const jumps: unknown[] = []
  h.port.openTarget = (address, opts) => jumps.push([address, opts?.split, opts?.askId])
  h.store.updateLive(live => ({ ...live, plugins: [makePlugin({ id: scope.pluginId })],
    pluginDocs: { 'test:groups/directory': directory },
    uiContributions: [{ pluginId: scope.pluginId, surface: 'sidebar.item', spec: { id: 'groups', label: 'Groups', target: 'screen:test:groups/groups',
      conversationGroups: { doc: 'directory', label: 'Group', groupParam: 'id' } } }],
    conversations: [makeConversation(1), worker, makeConversation(3), child], pendingAsks: [ask, approval],
  }))
  let renders = 0
  function Probe() {
    const facts = useConversationAttention(2)
    renders++
    return <output>{facts?.target?.askId}</output>
  }
  await h.withMount(<ConversationAttentionHost conversationId={1}>
    <Probe /><Work {...props} toolName="collaboration_dispatch" presentationMeta={{ ...request, scope }} />
  </ConversationAttentionHost>, async ({ container }) => {
    assert.match(container.textContent!, /Start the deploy.*待审批/)
    assert.doesNotMatch(container.textContent!, /Which branch/)
    const before = renders
    await h.updateConversation({ ...worker, doing: 'More log output' })
    assert.equal(renders, before)
    await actClick(buttonByText(container, '前往审批'))
    await actClick(buttonByText(container, /已委托/))
    assert.deepEqual(jumps, [['conversation:4', true, 'approval'], ['conversation:2', true, undefined]])
    await act(async () => h.store.updateLive(live => ({ ...live, pendingAsks: [ask] })))
    assert.match(container.textContent!, /Which branch.*执行会话待答/)
    await actClick(buttonByText(container, '前往回答'))
    assert.deepEqual(jumps.at(-1), ['conversation:4', true, 'question'])
    await h.updateConversation({ ...worker, runSubmissionId: 22 })
    assert.doesNotMatch(container.textContent!, /Which branch|前往回答/)
    await h.updateConversation(worker)
    await act(async () => h.publishDoc('directory', { ...directory, byConversation: { 1: 'team' } }, scope.pluginId))
    assert.doesNotMatch(container.textContent!, /Which branch|前往回答/)
    await act(async () => h.publishDoc('directory', directory, scope.pluginId))
    await h.updateConversation({ ...child, status: 'blocked' })
    await act(async () => h.store.updateLive(live => ({ ...live, pendingAsks: [] })))
    assert.match(container.textContent!, /等待处理/)
    await actClick(buttonByText(container, '查看会话'))
    assert.deepEqual(jumps.at(-1), ['conversation:4', true, undefined])
    await h.updateConversation({ ...child, status: 'error', lastError: 'Tablet offline' })
    assert.match(container.textContent!, /Tablet offline.*出错/)
    h.state.task = { ...dispatch, scope, status: 'result', reports: [{ ...result, delivery: 'stored' }] }
    await h.revise()
    assert.match(container.textContent!, /Passed on tablet.*已保存/)
    assert.doesNotMatch(container.textContent!, /Tablet offline|查看会话/)
    assert.equal(h.logs.actions.length, 2)
  })
})
