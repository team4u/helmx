import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { collaboration as pluginId, loadCollaborationClient } from './collaboration-fixture.js'
import { act, type ComponentType } from 'react'
import { beforeAll, beforeEach, test, vi } from 'vitest'
import type { AskSpec, TimelineRendererProps, ToolDetailProps } from '@helmx/protocol/browser'
import { createBuiltinHostHarness } from './helpers/builtin-clients.js'
import { actClick, buttonByText, ensureHappyDom, mustQuery, resetHappyDom } from './helpers/dom-harness.js'
import { useConversationAttention } from '@helmx/plugin-client'
import { ConversationAttentionHost } from '../src/overview/ConversationAttentionHost.js'
import { deferred, makeAsk, makePlugin, makeConversation, makeConversationDetail } from './helpers/fixtures.js'

ensureHappyDom()
let Detail: ComponentType<ToolDetailProps>
let Message: ComponentType<TimelineRendererProps>
beforeAll(async () => {
  const timeline = await loadCollaborationClient('timeline.tsx')
  Detail = timeline.CollaborationToolDetail as typeof Detail
  Message = timeline.CollaborationMessage as typeof Message
})
beforeEach(() => resetHappyDom())
const props = { conversationId: 1, callId: 't1', status: 'done' as const, onClose() {} }
const identity = { sourceConversationId: 1, targetConversationId: 2, workId: '1'.repeat(32) }
const request = { ...identity, renderer: 'collaboration:dispatch' }
const blocker = { ...identity, revision: 1, recipientConversationId: 1, kind: 'blocked', reportId: 'b'.repeat(32), delivery: 'delivered', summary: 'Missing test device', entryId: 17 }
const result = { ...blocker, kind: 'result', reportId: 'a'.repeat(32), entryId: 26, summary: 'Passed on tablet' }
const dispatch = { ...identity, revision: 1, ownerConversationId: 1, submissionId: 21, turnEnded: false, independent: true, text: 'Check release', phase: 'active', reports: [] as (typeof blocker & { automaticAsk?: true; scope?: { pluginId: string; id: string } })[] }
const second = { ...dispatch, submissionId: 23, workId: '2'.repeat(32), text: 'Verify billing' }
const input = (meta: typeof request & { scope?: { pluginId: string; id: string } }, id = 1) => ({ id, kind: 'helmx.input', data: { id: `collaboration:dispatch:${meta.workId}`, origin: 'agent', meta } })

function fixture(canCompare = false) {
  let revision = { generation: 'one', revision: 1, recent: [] as string[] }
  const directory = { byConversation: {} as Record<string, string>, groups: [] as { id: string }[] }
  const state = { task: dispatch as typeof dispatch & { sourceEntryId?: number; scope?: { pluginId: string; id: string } }, delay: undefined as Promise<void> | undefined }
  const h = createBuiltinHostHarness({ pluginId, conversationId: 1, locale: 'zh-CN',
    conversations: [makeConversation(1, { title: 'Planning' }), makeConversation(2, { title: 'Release targets' }), makeConversation(3, { title: 'Review' })],
    onAction: async (_, action, input) => {
      assert.equal(action, 'work_detail')
      const task = input.workId === second.workId ? second : state.task
      assert.deepEqual(input, { workId: task.workId, range: 'global' })
      await state.delay
      return { ...task, reportId: task.reports.at(-1)?.reportId, ownerVersion: 0, unavailable: [], operations: [], changes: [], deliveryIssues: [], phase: task.phase }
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
  const revise = (id = identity.workId, gap = 1, generation = revision.generation) => act(async () => {
    revision = { generation, revision: revision.revision + gap, recent: [...revision.recent, id].slice(-64) }
    for (const listener of listeners) listener()
  })
  const remove = (id: number) => act(async () => h.store.runInBatch(() => {
    h.store.requestActions.conversationSummaries.observeFrame(id, 1, true)
    h.setConversationSummary(undefined, id)
  }))
  return { ...h, state, revise, remove, group }
}

test('dispatch details separate verified progress and delivery from the initial request and close before navigation', async () => {
  const h = fixture(true)
  const scope = { pluginId: 'test:groups', id: 'team' }
  await h.group(scope)
  h.state.task = { ...dispatch, scope }
  const closedAt: number[] = []
  const close = () => { closedAt.push(h.logs.splitScreens.length + h.logs.previews.length) }
  await h.withMount(<Detail {...props} toolName="collaboration_dispatch" presentationMeta={{ ...request, scope }} onClose={close} />, async ({ container }) => {
    await h.updateConversation(makeConversation(2, { status: 'working', runSubmissionId: 21, title: 'Tablet', model: 'test/reviewer', doing: 'Running device tests' }))
    assert.match(container.textContent!, /Tablet.*目标会话当前模型 · test\/reviewer.*Check release/)
    assert.match(container.textContent!, /进行中.*Running device tests/)
    h.state.task = { ...dispatch, scope, phase: 'waiting' }
    await h.revise()
    assert.match(container.textContent!, /等待中/)
    assert.doesNotMatch(container.textContent!, /进行中|Running device tests/)
    assert.doesNotMatch(container.textContent!, /查看原文/)
    await actClick(buttonByText(container, '打开会话 #2'))
    h.state.task = { ...dispatch, scope, turnEnded: true }
    await h.revise()
    assert.match(container.textContent!, /本轮结束.*等待回报/)
    assert.doesNotMatch(container.textContent!, /Running device tests/)
    for (const report of [blocker, result]) {
      h.state.task = { ...dispatch, scope, phase: report.kind === 'result' ? 'review' : 'blocked', reports: [{ ...report, scope, delivery: 'pending' }] }
      await h.revise()
      assert.match(container.textContent!, /Check release/)
      assert.match(container.textContent!, /待投递/)
      assert.ok(container.textContent!.includes(report.summary))
      await actClick(buttonByText(container, '查看原文'))
    }
    assert.deepEqual(h.logs.splitScreens, ['conversation:2'])
    assert.deepEqual(h.logs.previews, [[2, 17], [2, 26]])
    assert.deepEqual(closedAt, [0, 1, 2])
    await h.remove(2)
    assert.doesNotMatch(container.textContent!, /查看原文|Tablet|Check release/)
    assert.ok(!container.querySelector('button'))
  })
})

test('verified work details open the exact run and preview its child without another work query', async () => {
  const h = fixture(true)
  const target = 'screen:builtin:workflow/library?tab=runs&run=wf_exact'
  const executions = [{ kind: 'workflow', id: 'wf_exact', title: 'Device checks', status: 'running', target, childConversationIds: [9] }]
  h.state.task = { ...dispatch, revision: 2, ...{ executions: [...executions, { kind: 'swarm', id: 'group', title: 'Earlier board', status: 'idle', revision: 1 }] } }
  let closed = 0
  await h.withMount(<Detail {...props} toolName="collaboration_dispatch" presentationMeta={request} onClose={() => { closed++ }} />, async ({ container }) => {
    assert.match(container.textContent!, /Device checks/)
    assert.match(container.textContent!, /旧版 · 第 1 版/)
    await actClick(mustQuery<HTMLButtonElement>(container, 'button[aria-label="预览会话 #9"]'))
    assert.equal(closed, 1)
    assert.deepEqual(h.logs.previews, [[9]])
    await actClick(buttonByText(container, 'Device checks'))
    assert.deepEqual(h.logs.splitScreens, [target])
    assert.equal(closed, 2)
    assert.equal(h.logs.actions.length, 1)
    h.state.task = { ...dispatch }
    await h.revise()
    assert.doesNotMatch(container.textContent!, /Device checks/)
  })
})

test('only successful calls can look up a dispatch or show navigation', async () => {
  const h = fixture()
  for (const outcome of [{ status: 'running' }, { status: 'unknown' }, { status: 'error' }, { isError: true }] as const) {
    await h.withMount(<Detail {...props} {...outcome} toolName="collaboration_dispatch" presentationMeta={request} />, ({ container }) => {
      assert.ok(!container.querySelector('button'))
    })
  }
  assert.deepEqual(h.logs.actions, [])
})

const dialog = () => mustQuery(document, '.helmx-timeline-detail[role="dialog"]')
async function openMessage(container: HTMLElement) {
  const trigger = mustQuery<HTMLButtonElement>(container, 'button[aria-haspopup="dialog"]')
  const row = mustQuery(container, '.helmx-timeline-row')
  assert.ok(!row.hasAttribute('data-stacked'))
  assert.equal(row.querySelectorAll('button').length, 1)
  await actClick(trigger)
  return dialog()
}

test('incoming rows open details, keep each routed receipt and close before jumps to verified conversations or entries', async () => {
  const h = fixture()
  const entry = (meta: object, id = 'reportId' in meta ? `collaboration:report:${meta.reportId}` : `collaboration:dispatch:${identity.workId}`) =>
    ({ id: 4, kind: 'helmx.input', data: { id, origin: 'agent', meta, text: 'Full message' } })
  h.state.task = { ...dispatch, sourceEntryId: 9 }
  await h.withMount(<Message entry={entry(request)} conversationId={2} />, async ({ container, rerender }) => {
    assert.match(container.textContent!, /工作委托.*Planning.*Check release/)
    assert.doesNotMatch(container.textContent!, /Full message|查看原文/)
    const detail = await openMessage(container)
    assert.match(detail.textContent!, /Planning.*#1 → #2.*Check release.*Full message/)
    assert.deepEqual(h.logs.screens, [])
    await actClick(buttonByText(detail, '打开会话 #1'))
    assert.ok(!document.querySelector('[role="dialog"]'))
    await actClick(buttonByText(await openMessage(container), '查看原文'))
    assert.ok(!document.querySelector('[role="dialog"]'))
    const routed = { ...blocker, recipientConversationId: 3 }
    h.state.task = { ...dispatch, phase: 'review', reports: [routed, result] }
    await h.revise()
    assert.match(container.textContent!, /工作委托.*Planning.*Check release/)
    assert.doesNotMatch(container.textContent!, /工作回报|Passed on tablet|查看原文/)
    await h.remove(1)
    await h.revise()
    assert.doesNotMatch(container.textContent!, /Planning/)
    assert.doesNotMatch((await openMessage(container)).textContent!, /打开会话|查看原文/)
    await rerender(<Message entry={entry(request, 'unrelated')} conversationId={2} />)
    assert.doesNotMatch(container.textContent!, /Planning|Check release/)
    const report = entry({ ...routed, renderer: 'collaboration:report' })
    await rerender(<Message entry={report} conversationId={3} />)
    assert.match(container.textContent!, /阻塞回报.*Release targets.*Check release/)
    assert.doesNotMatch(container.textContent!, /Missing test device|Passed on tablet|查看原文/)
    const receipt = await openMessage(container)
    assert.match(receipt.textContent!, /#2 → #3.*Missing test device.*Full message/)
    assert.doesNotMatch(receipt.textContent!, /Passed on tablet/)
    await actClick(buttonByText(receipt, '委托内容'))
    assert.match(receipt.textContent!, /Check release/)
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
    try {
      await actClick(mustQuery(receipt, 'button[aria-label="复制回报"]'))
      assert.deepEqual(copy.mock.calls, [[routed.summary]])
    } finally { copy.mockRestore() }
    await actClick(buttonByText(receipt, '打开会话 #2'))
    assert.ok(!document.querySelector('[role="dialog"]'))
    await actClick(buttonByText(await openMessage(container), '查看原文'))
    assert.ok(!document.querySelector('[role="dialog"]'))
    assert.deepEqual(h.logs.screens, ['conversation:1', 'conversation:2'])
    assert.deepEqual(h.logs.previews, [[1, 9], [2, 17]])
    await rerender(<Message entry={entry({ ...routed, recipientConversationId: 2, renderer: 'collaboration:report' })} conversationId={2} />)
    assert.doesNotMatch((await openMessage(container)).textContent!, /查看原文|打开会话|Missing test device/)
  })
})

test('direct incoming messages require a matching owner, origin and delivered receipt without subscribing to projects', async () => {
  const h = fixture()
  const subscribe = h.port.subscribePluginDoc
  h.port.subscribePluginDoc = (key, notify) => {
    assert.equal(key, `${pluginId}/revision`)
    return subscribe(key, notify)
  }
  const message = (conversationId: number, origin = 'agent') => <Message conversationId={conversationId} entry={{
    id: 4, kind: 'helmx.input', data: { id: `collaboration:report:${result.reportId}`, origin, meta: { ...result, renderer: 'collaboration:report' } },
  }} />
  h.state.task = { ...dispatch, phase: 'review', reports: [{ ...result, delivery: 'pending' }] }
  await h.withMount(message(3), async ({ container, rerender }) => {
    await rerender(message(1, 'human'))
    assert.deepEqual(h.logs.actions, [])
    await rerender(message(1))
    const receipt = await openMessage(container)
    assert.doesNotMatch(receipt.textContent!, /查看原文|打开会话|Passed on tablet/)
    h.state.task = { ...dispatch, phase: 'review', reports: [result] }
    await h.revise()
    assert.match(dialog().textContent!, /查看原文.*Passed on tablet/)
    await h.remove(2)
    assert.doesNotMatch(dialog().textContent!, /查看原文|打开会话|Passed on tablet/)
  })
})

test('received report verification drops stale links, retries in the open detail and never reads conversation content', async () => {
  const h = fixture(true)
  const scope = { pluginId: 'test:scope', id: 'team' }
  await h.group(scope)
  const report = { ...result, summary: 'First line\n' + 'Long result '.repeat(500) + 'Last line', scope }
  h.state.task = { ...dispatch, scope, phase: 'review', reports: [report] }
  const entry = { id: 4, kind: 'helmx.input', data: { id: `collaboration:report:${report.reportId}`, origin: 'agent', meta: { ...report, renderer: 'collaboration:report' } } }
  h.port.subscribeConversationDetail = h.port.subscribeConversationLive = h.port.subscribeConversationPendingAsks = () => assert.fail('Unexpected content subscription')
  h.port.loadConversationDetail = h.port.getConversationDetail = () => assert.fail('Unexpected conversation history read')
  await h.withMount(<Message entry={entry} conversationId={1} />, async ({ container }) => {
    assert.match(container.textContent!, /工作回报.*Release targets.*Check release/)
    assert.doesNotMatch(container.innerHTML, /First line|Long result/)
    const detail = await openMessage(container)
    assert.ok(detail.textContent!.includes(report.summary))
    const failed = deferred<void>()
    h.state.delay = failed.promise
    await h.revise()
    assert.doesNotMatch(detail.textContent!, /查看原文|打开会话|First line/)
    await act(async () => failed.reject(new Error('Receipt lookup failed')))
    assert.match(dialog().textContent!, /Receipt lookup failed/)
    assert.doesNotMatch(container.textContent!, /重试|Receipt lookup failed/)
    h.state.delay = undefined
    await actClick(buttonByText(dialog(), '重试'))
    assert.ok(dialog() === detail && detail.textContent!.includes(report.summary))
    await h.group(scope, [1, 3])
    assert.doesNotMatch(dialog().textContent!, /查看原文|打开会话|First line/)
    await h.group(scope)
    await actClick(buttonByText(dialog(), '查看原文'))
    assert.deepEqual(h.logs.previews, [[2, 26]])
    assert.ok(!document.querySelector('[role="dialog"]'))
    await h.group(null)
    assert.doesNotMatch((await openMessage(container)).textContent!, /查看原文|打开会话|First line/)
  })
})

test('native, run_action and ACP reports verify the ledger before linking and never dispatch work', async () => {
  for (const toolName of ['collaboration_report', 'mcp__helmx__collaboration_report', 'run_action', 'helmx_action', 'mcp__helmx__helmx_action']) {
    const h = fixture()
    h.state.task = { ...dispatch, phase: 'review', reports: [blocker, result] }
    const input = toolName.endsWith('action') ? { actionId: 'builtin:collaboration.report', input: { workId: identity.workId } } : { workId: identity.workId }
    const closedAt: number[] = []
    const row = { ...props, toolName, conversationId: 2, input, onClose() { closedAt.push(h.logs.screens.length) }, presentationMeta: toolName === 'collaboration_report' ? result : undefined, result: JSON.stringify(result) }
    await h.withMount(<Detail {...row} />, async ({ container, rerender }) => {
      assert.match(container.textContent!, /Planning.*已送达 #1.*Passed on tablet/)
      await actClick(buttonByText(container, '打开会话 #1'))
      await actClick(buttonByText(container, '查看原文'))
      assert.deepEqual(h.logs.screens, ['conversation:1'])
      assert.deepEqual(h.logs.previews, [[2, 26]])
      assert.deepEqual(closedAt, [0, 1])
      await rerender(<Detail {...row} input={{ actionId: 'builtin:collaboration.report', input: { workId: second.workId } }} />)
      assert.doesNotMatch(container.textContent!, /查看原文|Passed on tablet/)
      await rerender(<Detail {...row} conversationId={1} />)
      assert.doesNotMatch(container.textContent!, /查看原文|Passed on tablet/)
      await rerender(<Detail {...row} status="error" result="Failed to deliver" />)
      assert.doesNotMatch(container.textContent!, /已送达|查看原文/)
      assert.deepEqual(h.logs.actions.map(a => a.actionId), ['work_detail'])
      assert.deepEqual(h.logs.submissions, [])
    })
  }
})

test('a pending or stored report does not imply that the original sender received it', async () => {
  for (const delivery of ['pending', 'stored']) {
    const h = fixture()
    const receipt = { ...result, delivery }
    Reflect.deleteProperty(receipt, 'recipientConversationId')
    h.state.task = { ...dispatch, phase: 'review', reports: [receipt] }
    await h.withMount(<Detail {...props} conversationId={2} toolName="collaboration_report" presentationMeta={receipt} />, async ({ container }) => {
      assert.match(container.textContent!, /Passed on tablet/)
      assert.match(container.textContent!, delivery === 'pending' ? /待投递/ : /已保存/)
      assert.doesNotMatch(container.textContent!, /→|Planning|已送达|已收到回报/)
      assert.doesNotMatch(container.textContent!, /打开会话 #1/)
    })
  }
})

test('wrapped dispatch output is a lookup key only and cannot redirect across conversations or scopes', async () => {
  const h = fixture()
  const row = { ...props, toolName: 'run_action', presentationMeta: undefined, input: { actionId: 'builtin:collaboration.dispatch', input: { targetConversationId: 2 } } }
  await h.withMount(<Detail {...row} result={JSON.stringify(identity)} />, async ({ container, rerender }) => {
    await actClick(buttonByText(container, '打开会话 #2'))
    assert.deepEqual(h.logs.screens, ['conversation:2'])
    await h.revise()
    for (const result of ['truncated', JSON.stringify({ ...identity, targetConversationId: 3 }), JSON.stringify({ ...identity, scope: { pluginId: 'scope', id: 'beta' } })]) {
      await rerender(<Detail {...row} result={result} />)
      assert.doesNotMatch(container.textContent!, /已委托|Check release|Release targets/)
      assert.ok(!container.querySelector('button'))
    }
  })
})

test('revision invalidates stale navigation until the scoped request and actual recipient are verified again', async () => {
  const h = fixture()
  const scope = { pluginId: 'builtin:projects', id: 'alpha' }
  const routed = { ...result, scope, recipientConversationId: 3 }
  const scoped = { ...dispatch, scope, phase: 'review', reports: [routed] }
  await h.group(scope)
  h.state.task = scoped
  const row = { ...props, conversationId: 2, toolName: 'collaboration_report', presentationMeta: { ...routed, recipientConversationId: 1 } }
  await h.withMount(<Detail {...row} />, async ({ container, rerender }) => {
    await actClick(buttonByText(container, '打开会话 #3'))
    assert.deepEqual(h.logs.screens, ['conversation:3'])
    await h.remove(3)
    assert.match(container.textContent!, /已送达 #3/)
    assert.doesNotMatch(container.textContent!, /打开会话/)
    const delay = deferred<void>()
    h.state.delay = delay.promise
    await h.revise()
    assert.doesNotMatch(container.textContent!, /查看原文|Passed on tablet/)
    await act(async () => delay.resolve())
    assert.match(container.textContent!, /查看原文/)
    await rerender(<Detail {...row} presentationMeta={{ ...routed, scope: { ...scope, pluginId: 'wrong' } }} />)
    assert.doesNotMatch(container.textContent!, /查看原文|Passed on tablet/)
  })
})

test('a direct request never displays the other conversation’s unrelated work', async () => {
  const h = fixture()
  const live = { conversationId: 2, text: 'Other private details', tools: [], updatedAt: 1 }
  h.port.getConversationLive = () => live
  await h.withMount(<Detail {...props} toolName="collaboration_dispatch" presentationMeta={request} />, async ({ container }) => {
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
    if (historical) h.state.task = { ...dispatch, phase: 'review', reports: [result] }
    const row = historical
      ? <Message conversationId={1} entry={{ id: 3, kind: 'helmx.input', data: { id: `collaboration:report:${result.reportId}`, origin: 'agent', meta: { ...result, renderer: 'collaboration:report' } } }} />
      : <Detail {...props} toolName="collaboration_dispatch" presentationMeta={request} />
    await h.withMount(row, async ({ container }) => {
      const content = container.textContent
      assert.match(content!, historical ? /工作回报.*Release targets.*Check release/ : /Check release/)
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
  const outgoing = <Detail {...props} toolName="collaboration_dispatch" presentationMeta={request} />
  const incoming = <Message conversationId={2} entry={input(request)} />
  await h.withMount(<>{outgoing}{outgoing}{incoming}</>, async ({ container, rerender }) => {
    assert.equal(h.logs.actions.length, 1)
    assert.match(container.textContent!, /Check release.*工作委托/)
    h.state.task = { ...dispatch, phase: 'review', reports: [result] }
    await h.revise()
    assert.equal(h.logs.actions.length, 2)
    assert.equal(subscriptions, 0)
    const report = <Detail {...props} conversationId={2} toolName="collaboration_report" presentationMeta={result} />
    await rerender(<>{outgoing}{report}{incoming}</>)
    assert.equal(h.logs.actions.length, 2)
    assert.match(container.textContent!, /Check release.*已送达 #1.*Passed on tablet.*工作委托/)
    for (const id of ['', second.workId, '', 'a'.repeat(32)]) await h.revise(id)
    assert.equal(h.logs.actions.length, 2)
    assert.equal(subscriptions, 0)
    await h.revise(second.workId, 100)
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

test('only the current verified dispatch offers question navigation and releases it when the detail closes', async () => {
  const h = fixture()
  const meta = { ...request, workId: second.workId }
  await h.group({ pluginId: 'test:scope', id: 'elsewhere' }, [])
  const detail = makeConversationDetail(2, { lastEntryId: 3, nextCursor: 'older', entries: [input(meta, 3)] })
  h.port.getConversationDetail = () => detail
  const question: AskSpec = { conversationId: 2, title: 'Which plan?', kind: 'question', ownerPluginId: 'core:ask_user', id: 'q', createdAt: 10, status: 'pending', inputSchema: {}, initialValues: {} }
  const asks = [question]
  h.port.getConversationPendingAsks = () => asks
  const events: unknown[] = []
  h.port.openTarget = (target, options) => { events.push({ target, options }) }
  const close = () => { events.push('closed') }
  let subscriptions = 0
  h.port.subscribeConversationDetail = h.port.subscribeConversationLive = () => assert.fail('Do not subscribe to conversation content')
  h.port.subscribeConversationPendingAsks = () => {
    subscriptions++
    return () => { subscriptions-- }
  }
  const working = makeConversation(2, { lastEntryId: 3, runSubmissionId: 23, runStartedAt: 5, status: 'working', doing: 'Checking invoices' })
  const blocked = { ...working, status: 'blocked' as const, pendingAskCount: 1, pendingAskSince: 10 }
  await h.withMount(<>
    <section><Detail {...props} toolName="collaboration_dispatch" presentationMeta={request} /></section>
    <section><Detail {...props} toolName="collaboration_dispatch" presentationMeta={meta} onClose={close} /></section>
  </>, async ({ container }) => {
    const [old, current] = container.children
    await h.updateConversation(working)
    assert.match(current!.textContent!, /Verify billing/)
    assert.match(current!.textContent!, /进行中.*Checking invoices/)
    assert.match(old!.textContent!, /Check release/)
    await h.updateConversation(blocked)
    assert.match(current!.textContent!, /Which plan\?/)
    await actClick(buttonByText(current!, /前往回答/))
    assert.deepEqual(events, ['closed', { target: 'conversation:2', options: { askId: 'q' } }])
    assert.doesNotMatch(old!.textContent!, /Checking invoices|Which plan|等待答复|进行中/)
    assert.ok(!old!.querySelector('[data-tone]'))
    const approval = [{ ...question, kind: 'approval' as const, ownerPluginId: 'builtin:workflow', title: 'Separate job' }]
    h.port.getConversationPendingAsks = () => approval
    await h.updateConversation({ ...blocked })
    assert.doesNotMatch(current!.textContent!, /Which plan|Separate job|前往审批|前往回答/)
    h.port.getConversationPendingAsks = () => [{ ...question, createdAt: 4 }]
    await h.updateConversation({ ...blocked })
    assert.doesNotMatch(current!.textContent!, /Which plan|前往回答/)
    h.port.getConversationPendingAsks = () => asks
    // A paged or stale detail that still ends in this input is not proof of the active run.
    for (const runSubmissionId of [undefined, 77]) {
      await h.updateConversation({ ...blocked, runSubmissionId })
      assert.doesNotMatch(container.textContent!, /Which plan|等待答复|进行中|前往回答/)
      assert.ok(!container.querySelector('[data-tone]'))
    }
    await h.updateConversation(blocked)
    assert.match(current!.textContent!, /Which plan/)
    assert.ok(subscriptions > 0)
    await h.group(null)
    assert.equal(subscriptions, 0)
    assert.doesNotMatch(container.textContent!, /Which plan|前往回答/)
    await h.group({ pluginId: 'test:scope', id: 'elsewhere' }, [])
    assert.ok(subscriptions > 0)
    assert.doesNotMatch(container.textContent!, /Checking invoices|进行中/)
    assert.equal(h.logs.actions.length, 2)
    await h.revise(second.workId)
    assert.equal(h.logs.actions.length, 3)
    assert.equal(h.logs.actions.at(-1)?.input.workId, second.workId)
  })
  assert.equal(subscriptions, 0)
})

test('an answered automatic blocker remains a historical report and closing the request ends monitoring', async () => {
  const h = fixture()
  await h.group({ pluginId: 'test:scope', id: 'elsewhere' }, [])
  const auto = { ...blocker, automaticAsk: true as const }
  h.state.task = { ...dispatch, phase: 'blocked', reports: [auto] }
  const entry = { id: 4, kind: 'helmx.input', data: { id: `collaboration:report:${auto.reportId}`, origin: 'agent', meta: { ...auto, renderer: 'collaboration:report' } } }
  await h.withMount(<><section><Detail {...props} toolName="collaboration_dispatch" presentationMeta={request} /></section><Message entry={entry} conversationId={1} /></>, async ({ container }) => {
    const row = container.querySelector('section')!
    const ask: AskSpec = { conversationId: 2, title: 'Confirm release', kind: 'question', ownerPluginId: 'core:ask_user', id: 'q', createdAt: 5, status: 'pending', inputSchema: {}, initialValues: {} }
    h.port.getConversationPendingAsks = () => [ask]
    await h.updateConversation(makeConversation(2, { status: 'blocked', runSubmissionId: 21, lastEntryId: 1, runStartedAt: 3, pendingAskCount: 1, pendingAskSince: 5 }))
    assert.match(row.textContent!, /Confirm release/)
    assert.ok(buttonByText(row, '前往回答'))
    await h.updateConversation(makeConversation(2, { status: 'working', runSubmissionId: 21, lastEntryId: 1, doing: 'Testing again' }))
    assert.match(row.textContent!, /进行中.*Testing again/)
    assert.doesNotMatch(row.textContent!, /前往回答|Confirm release/)
    h.state.task = { ...h.state.task, phase: 'active' }
    await h.revise()
    assert.doesNotMatch(row.textContent!, /阻塞|Missing test device|等待答复/)
    h.state.task = { ...h.state.task, phase: 'cancelled' }
    await h.revise()
    assert.match(row.textContent!, /Check release/)
    assert.doesNotMatch(row.textContent!, /Testing again|查看原文|收到回报/)
    assert.match(container.textContent!, /待答回报.*Check release/)
    assert.doesNotMatch(container.textContent!, /查看原文|前往回答|Confirm release/)
    const receipt = await openMessage(container)
    assert.match(receipt.textContent!, /会话 #2 发起了答复请求。/)
    assert.ok(buttonByText(receipt, '查看原文'))
    assert.doesNotMatch(receipt.textContent!, /前往回答|Confirm release|Testing again/)
    assert.ok(!container.querySelector('[data-tone]'))
  })
})

test('a changed directory, lost identity or outdated response cannot restore a stale destination', async () => {
  const h = fixture()
  const scope = { pluginId: 'test:scope', id: 'beta' }
  await h.group(scope)
  const routed = { ...result, scope, recipientConversationId: 3 }
  h.state.task = { ...dispatch, scope, phase: 'review', reports: [routed] }
  let authenticated = true
  const listeners = new Set<() => void>()
  h.port.getAuthenticated = () => authenticated
  h.port.subscribeAuthenticated = fn => { listeners.add(fn); return () => { listeners.delete(fn) } }
  const auth = (value: boolean) => act(async () => { authenticated = value; listeners.forEach(fn => fn()) })
  await h.withMount(<Detail {...props} toolName="collaboration_dispatch" presentationMeta={{ ...request, scope }} />, async ({ container }) => {
    assert.match(container.textContent!, /查看原文.*Check release/)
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
    h.state.task = { ...dispatch, scope, phase: 'cancelled' }
    await auth(true)
    await act(async () => delayed.resolve())
    assert.match(container.textContent!, /Check release/)
    assert.doesNotMatch(container.textContent!, /查看原文|Passed on tablet/)
    await auth(false)
    assert.doesNotMatch(container.textContent!, /Check release|Release targets/)
    assert.ok(!container.querySelector('button'))
  })
})

test('direct requests across scopes never expose live work when the directory goes away', async () => {
  const h = fixture()
  h.state.task = { ...dispatch, independent: false }
  h.port.subscribeConversationPendingAsks = () => assert.fail('A cross-project dispatch cannot observe questions')
  await h.group({ pluginId: 'test:scope', id: 'target' }, [2])
  await h.withMount(<Detail {...props} toolName="collaboration_dispatch" presentationMeta={request} />, async ({ container }) => {
    await h.updateConversation(makeConversation(2, { status: 'blocked', runSubmissionId: 21, runStartedAt: 5, pendingAskCount: 1, doing: 'Other project' }))
    assert.match(container.textContent!, /Check release/)
    await h.group(null)
    assert.match(container.textContent!, /Check release/)
    assert.doesNotMatch(container.textContent!, /Other project|进行中/)
    assert.ok(!container.querySelector('[data-tone]'))
  })
})

test('a failed shared refresh drops old links and a retry updates all copies without accepting late responses', async () => {
  const h = fixture()
  const row = <Detail {...props} toolName="collaboration_dispatch" presentationMeta={request} />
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
    assert.doesNotMatch(container.textContent!, /打开会话/)
    h.state.delay = undefined
    h.state.task = { ...dispatch, phase: 'cancelled', text: 'Updated request' }
    await actClick(buttonByText(container, '重试'))
    await act(async () => stale.resolve())
    assert.equal(container.textContent!.match(/Updated request/g)?.length, 2)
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
  h.port.subscribeConversationDetail = h.port.subscribeConversationLive = () => assert.fail('No content subscriptions')
  const child = makeConversation(4, { parentConversationId: 2, createdAt: 7, ownedBy: 'helmx' })
  const ask = makeAsk({ id: 'question', conversationId: 4, kind: 'question', createdAt: 9, inputSchema: {}, title: 'Which branch?' })
  const previous = makeConversation(5, { parentConversationId: 2, createdAt: 1, ownedBy: 'helmx' })
  const grandchild = makeConversation(6, { parentConversationId: 5, createdAt: 15, ownedBy: 'helmx' })
  const lateAsk = makeAsk({ id: 'late', conversationId: 6, createdAt: 20, title: 'Old branch approval' })
  const previousAsk = makeAsk({ id: 'previous', conversationId: 5, createdAt: 18, title: 'Old task approval' })
  const approval = makeAsk({ id: 'approval', conversationId: 4, createdAt: 12, title: 'Start the deploy?' })
  const jumps: unknown[] = []
  h.port.openTarget = (address, opts) => jumps.push([address, opts?.split, opts?.askId])
  h.store.updateLive(live => ({ ...live, plugins: [makePlugin({ id: scope.pluginId })],
    pluginDocs: { 'test:groups/directory': directory },
    uiContributions: [{ pluginId: scope.pluginId, surface: 'sidebar.item', spec: { id: 'groups', label: 'Groups', target: 'screen:test:groups/groups',
      conversationGroups: { doc: 'directory', label: 'Group', groupParam: 'id' } } }],
    conversations: [makeConversation(1), worker, makeConversation(3), child, previous, grandchild], pendingAsks: [ask, approval, previousAsk, lateAsk],
  }))
  let renders = 0
  function Probe() {
    const facts = useConversationAttention(2)
    renders++
    return <output>{facts?.targets[0]?.askId}</output>
  }
  await h.withMount(<ConversationAttentionHost conversationId={1}>
    <Probe /><Detail {...props} toolName="collaboration_dispatch" presentationMeta={{ ...request, scope }} />
  </ConversationAttentionHost>, async ({ container }) => {
    assert.match(container.textContent!, /待审批.*Start the deploy/)
    assert.doesNotMatch(container.textContent!, /Old task approval|Old branch approval/)
    assert.doesNotMatch(container.textContent!, /Which branch/)
    await act(async () => h.store.setSseConnected(false))
    assert.doesNotMatch(container.textContent!, /Start the deploy|前往审批/)
    await act(async () => h.store.setSseConnected(true))
    assert.match(container.textContent!, /Start the deploy/)
    await h.updateConversation({ ...child, createdAt: 2 })
    assert.doesNotMatch(container.textContent!, /Start the deploy|前往审批/)
    await h.updateConversation(child)
    const before = renders
    await h.updateConversation({ ...worker, doing: 'More log output' })
    assert.equal(renders, before)
    await actClick(buttonByText(container, '前往审批'))
    await actClick(buttonByText(container, '打开会话 #2'))
    assert.deepEqual(jumps, [['conversation:4', true, 'approval'], ['conversation:2', true, undefined]])
    await act(async () => h.store.updateLive(live => ({ ...live, pendingAsks: [ask, previousAsk, lateAsk] })))
    assert.match(container.textContent!, /执行会话待答.*Which branch/)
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
    assert.match(container.textContent!, /出错.*Tablet offline/)
    h.state.task = { ...dispatch, scope, phase: 'review', reports: [{ ...result, scope, delivery: 'stored' }] }
    await h.revise()
    assert.match(container.textContent!, /已保存.*Passed on tablet/)
    assert.doesNotMatch(container.textContent!, /Tablet offline|查看会话/)
    assert.equal(h.logs.actions.length, 2)
  })
})

test('work commands and wake messages resolve local work by ID, ignoring untrusted result text and other conversations', async () => {
  const work = { workId: identity.workId, revision: 2, sourceConversationId: 1, targetConversationId: 1, ownerConversationId: 1,
    local: true, ownerVersion: 0, operations: ['accept', 'cancel', 'takeover'], title: '本地核对', phase: 'review', next: 'owner', summary: '复核通过', reportId: result.reportId }
  const task = { ...work, text: '对照设备', reports: [{ ...result, targetConversationId: 1,
    revision: 2, evidence: [{ conversationId: 3, entryId: 78 }] }] }
  const h = createBuiltinHostHarness({ pluginId, conversationId: 1, locale: 'zh-CN', conversations: [makeConversation(1), makeConversation(3)],
    docs: { revision: { generation: 'one', revision: 1, recent: [] } },
    onAction: (_, action, args) => {
      assert.equal(args.workId, work.workId)
      assert.equal(action, 'work_detail')
      return { ...task, unavailable: [], changes: [], deliveryIssues: [] }
    } })
  const row = { ...props, toolName: 'run_action', input: { actionId: 'builtin:collaboration.work_create', input: {} },
    result: JSON.stringify({ workId: work.workId, title: 'Wrong work' }) }
  await h.withMount(<Detail {...row} />, async ({ container, rerender }) => {
    assert.match(container.textContent!, /本地核对.*待验收.*第 2 版.*验收通过.*对照设备/)
    assert.doesNotMatch(container.textContent!, /Wrong work/)
    await rerender(<Detail {...row} conversationId={3} />)
    assert.doesNotMatch(container.textContent!, /对照设备|验收通过/)
    const entry = { id: 42, kind: 'helmx.input', data: { id: `work:${'a'.repeat(32)}`, origin: 'agent',
      meta: { renderer: 'collaboration:work', workId: work.workId, revision: 2, reason: 'review' } } }
    await rerender(<Message entry={entry} conversationId={1} />)
    const detail = await openMessage(container)
    assert.match(detail.textContent!, /本地核对.*验收通过/)
    await actClick(buttonByText(detail, /证据 #3/))
    assert.deepEqual(h.logs.previews, [[3, 78]])
    assert.equal(document.querySelectorAll('[role="dialog"]').length, 0)
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('a verified handoff receipt can reach an independent owner while the worker stays in its project', async () => {
  const h = fixture()
  const scope = { pluginId: 'test:scope', id: 'alpha' }
  await h.group(scope, [1, 2])
  const receipt = { ...result, scope, recipientConversationId: 3 }
  h.state.task = { ...dispatch, scope, phase: 'review', ownerConversationId: 3, reports: [receipt] }
  const entry = { id: 4, kind: 'helmx.input', data: { id: `collaboration:report:${receipt.reportId}`, origin: 'agent', meta: { ...receipt, renderer: 'collaboration:report' } } }
  await h.withMount(<Message entry={entry} conversationId={3} />, async ({ container }) => {
    assert.match((await openMessage(container)).textContent!, /Passed on tablet.*负责人 #3/)
    await h.group(scope, [1])
    assert.doesNotMatch(dialog().textContent!, /Passed on tablet|打开会话/)
  })
  await h.group(scope, [1, 2])
  await h.withMount(<Detail {...props} conversationId={2} toolName="collaboration_report" presentationMeta={receipt} />, async ({ container }) => {
    await actClick(buttonByText(container, '打开会话 #3'))
    assert.deepEqual(h.logs.screens, ['conversation:3'])
  })
})
