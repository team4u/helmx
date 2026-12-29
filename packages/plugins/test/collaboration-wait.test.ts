import assert from 'node:assert/strict'
import { test, vi, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { checkSchema, type ConversationEntry, type ConversationSubmissionInfo, type PluginDefinition } from '@helmx/protocol'
import { COLLABORATION_PLUGIN_ID as owner } from '../src/collaboration/contracts.js'
import { registerWaits, waitSchema, type Wait } from '../src/collaboration/waits.js'
import { MAX_TIMEOUT_MS } from '../src/durable-scheduler.js'
import { createTriggersPlugin } from '../src/triggers.js'
import {
  assertRejectsCode, deferred, makeConversationSummary, openMinimalRuntime, openPluginHostHarness, useTempDir, waitFor,
  type OpenPluginHostHarnessOptions,
} from './helpers/plugin-test-env.js'

const since = Date.parse('2026-03-08T01:59:59.900-05:00')
const a = 'a'.repeat(32), b = 'b'.repeat(32)
const input = (origin: string, fields: Record<string, unknown> = {}): ConversationEntry => ({
  kind: 'helmx.input', id: 7, data: { origin, text: 'input', createdAt: since + 1, ...fields },
})
type Result = { requestId: string; status: string; outcome?: string; reason?: string; submissionId?: number }
function plugin() {
  const states = new Map<string, 'completed' | 'unavailable'>()
  const replyStatus = vi.fn((id: number, messageId: string) => states.get(`${id}/${messageId}`) ?? 'pending' as const)
  let waits!: ReturnType<typeof registerWaits>
  const definition: PluginDefinition = {
    id: owner, definePlugin(ctx) { waits = registerWaits(ctx, { replyStatus }) },
  }
  return { definition, states, replyStatus, refresh: () => waits.refreshReplies() }
}
function actions(host: Awaited<ReturnType<typeof openPluginHostHarness>>['host'], conversationId = 1) {
  const context = { conversationId }
  return {
    add: (requestId: string, wait: Wait) => host.invokeAction(owner, 'wait', { requestId, wait }, context) as Promise<Result>,
    cancel: (requestId: string) => host.invokeAction(owner, 'wait_cancel', { requestId }, context) as Promise<Result>,
    list: async () => (await host.invokeAction(owner, 'waits', {}, context) as { items: Result[] }).items,
  }
}
async function setup(t: TestContext, options: OpenPluginHostHarnessOptions = {}) {
  const p = plugin()
  const receipts = new Map<string, ConversationSubmissionInfo>()
  const wakes: string[] = []
  const h = await openPluginHostHarness(t, {
    plugins: [p.definition], seedConversations: [makeConversationSummary(), makeConversationSummary({ id: 2 })], ...options,
    backend: {
      async getConversationSubmission(_, key) { return receipts.get(key) },
      async deliverAgentReport(id, text, opts) {
        assert.equal(id, 1)
        assert.equal(opts.expectedStateSeq, makeConversationSummary().stateChangeSeq)
        assert.equal(opts.whenBusy, 'reject')
        assert.equal(opts.whenPendingAsk, 'reject')
        opts.assertBeforeCommit?.()
        wakes.push(text)
        receipts.set(opts.requestId, { requestId: opts.requestId, id: wakes.length, status: 'placed' })
      },
      ...options.backend,
    },
  })
  await h.host.reconcile()
  return { ...h, ...p, ...actions(h.host), wakes, receipts }
}

test('wait validation requires absolute instants, explicit evidence and distinct message IDs', () => {
  assert.ok(checkSchema(waitSchema, { kind: 'replies', messageIds: [a, b] }))
  for (const invalid of [
    {}, { kind: 'at', at: '2026-03-08T02:00' }, { kind: 'at', at: -1 }, { kind: 'at', at: Number.MAX_SAFE_INTEGER },
    { kind: 'check', at: since, condition: ' ' }, { kind: 'check', condition: 'is the build ready?' },
    { kind: 'online', nodeId: '/x' }, { kind: 'ask', askId: '' }, { kind: 'message', conversationId: 0 },
    { kind: 'attachment', timeoutAt: 0.1 }, { kind: 'trigger', triggerKind: 'webhook', triggerId: '*' },
    { kind: 'message', interval: 4 }, ...[[], [a, a], ['pending']].map(messageIds => ({ kind: 'replies', messageIds })),
  ]) assert.ok(!checkSchema(waitSchema, invalid), JSON.stringify(invalid))
})

test('long deadlines are chunked, timeouts take priority, and checks wake once without claiming success', async t => {
  const h = await setup(t)
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: since })
  try {
    await h.add('check', { kind: 'check', condition: '核对构建状态', at: since + 100 })
    await h.add('online', { kind: 'online', nodeId: 'local', timeoutAt: since })
    await h.add('long', { kind: 'at', at: since + MAX_TIMEOUT_MS + 10 })
    await h.add('replies', { kind: 'replies', messageIds: [a], timeoutAt: since + 20 })
    await h.add('same', { kind: 'at', at: since + 40, timeoutAt: since + 40 })
    await vi.advanceTimersByTimeAsync(0)
    assert.equal(h.wakes.length, 1)
    assert.match(h.wakes[0]!, /超时/)
    await vi.advanceTimersByTimeAsync(MAX_TIMEOUT_MS + 9)
    assert.equal(h.wakes.length, 4)
    assert.ok(h.wakes.slice(0, 3).every(text => text.includes('超时')))
    assert.match(h.wakes[3]!, /07:00:00.000Z.*检查一次.*核对构建状态/)
    await vi.advanceTimersByTimeAsync(1)
    assert.match(h.wakes[4]!, /long/)
    await vi.advanceTimersByTimeAsync(MAX_TIMEOUT_MS)
    assert.equal(h.wakes.length, 5)
    assert.ok((await h.list()).every(r => r.status === 'submitted' && r.submissionId))
  } finally { vi.useRealTimers() }
})

test('reply status is scoped to the receiving conversation and only all replies count as success', async t => {
  const h = await setup(t)
  const wait: Wait = { kind: 'replies', messageIds: [a, b] }
  const [first, replay] = await Promise.all([h.add('batch', wait), h.add('batch', wait)])
  assert.deepEqual(first, replay)
  await assertRejectsCode(() => h.add('batch', { kind: 'replies', messageIds: [a] }), 'request_id_conflict')
  h.states.set(`1/${a}`, 'completed')
  h.states.set(`2/${b}`, 'completed')
  h.refresh()
  await waitFor(() => h.replyStatus.mock.calls.length >= 4)
  assert.equal(h.wakes.length, 0)
  h.states.set(`1/${b}`, 'completed')
  h.refresh()
  h.refresh()
  await waitFor(() => h.wakes.length === 1)
  assert.match(h.wakes[0]!, /已全部收到回复/)
  const submitted = await h.add('batch', wait)
  assert.equal(submitted.outcome, 'matched')
  assert.equal(submitted.submissionId, 1)
  assert.deepEqual(await h.cancel('batch'), submitted)
  h.states.set(`1/${b}`, 'unavailable')
  await h.add('missing', wait)
  await waitFor(() => h.wakes.length === 2)
  assert.match(h.wakes[1]!, /无法核实/)
  assert.equal((await h.list()).find(r => r.requestId === 'missing')?.outcome, 'unavailable')
})

test('cancelled waits ignore late callbacks and only verified online nodes can trigger delivery', async t => {
  const onlineNodes = new Set<string>()
  const h = await setup(t, { onlineNodes })
  const online = (id: string) => h.dispatchEvent('node.changed', { node: { id, online: true } })
  const wait: Wait = { kind: 'online', nodeId: 'phone' }
  await h.add('resume', wait)
  await h.add('cancel', wait)
  const cancelled = await h.cancel('cancel')
  assert.equal(cancelled.status, 'cancelled')
  assert.deepEqual(await h.cancel('cancel'), cancelled)
  assert.deepEqual(await h.add('cancel', wait), cancelled)
  await assertRejectsCode(() => h.cancel('unknown'), 'not_found')
  await online('phone')
  onlineNodes.add('phone')
  await online('other')
  assert.equal(h.wakes.length, 0)
  await online('phone')
  await waitFor(() => h.wakes.length === 1)
  assert.match(h.wakes[0]!, /resume.*phone/)
})

test('failed persistence leaves no phantom registration or cancellation', async t => {
  const h = await setup(t)
  const wait: Wait = { kind: 'replies', messageIds: [a] }
  const flush = vi.spyOn(h.sessionDocs, 'flush')
  flush.mockRejectedValueOnce(new Error('registration failed'))
  await assert.rejects(h.add('once', wait), /registration failed/)
  assert.deepEqual(await h.list(), [])
  await h.add('once', wait)
  flush.mockRejectedValueOnce(new Error('cancellation failed'))
  await assert.rejects(h.cancel('once'), /cancellation failed/)
  assert.equal((await h.list())[0]?.status, 'waiting')
  h.states.set(`1/${a}`, 'completed')
  h.refresh()
  await waitFor(() => h.wakes.length === 1)
  assert.equal((await h.cancel('once')).status, 'submitted')
})

test('deletion removes live watches and suppresses late message replies', async t => {
  const h = await setup(t)
  await h.add('deleted', { kind: 'replies', messageIds: [a] })
  await waitFor(() => h.replyStatus.mock.calls.length > 0)
  await h.dispatchEvent('conversation.deleted', { conversationId: 1 })
  h.replyStatus.mockClear()
  h.states.set(`1/${a}`, 'completed')
  h.refresh()
  await Promise.resolve()
  assert.equal(h.replyStatus.mock.calls.length, 0)
  assert.equal(h.wakes.length, 0)
})

test('committed human inputs and exact trigger identity match the selected conversation and exclude old queued inputs', async t => {
  const h = await setup(t)
  vi.useFakeTimers({ toFake: ['Date'], now: since })
  await h.add('message', { kind: 'message' })
  await h.add('file', { kind: 'attachment', conversationId: 2 })
  await h.add('ci', { kind: 'trigger', triggerKind: 'webhook', triggerId: 'ci', conversationId: 2 })
  const send = (conversationId: number, entry: ConversationEntry) => h.dispatchEvent('conversation.entry', { conversationId, entry })
  const attachments = [{ id: 'asset' }]
  const id = 'trigger:webhook:ci:rev:123:event'
  await send(1, input('human', { createdAt: since - 1, attachments }))
  await send(1, input('trigger', { id }))
  await send(2, input('trigger', { id: 'trigger:webhook:ci2:rev:123:event' }))
  await send(2, input('human', { id, text: '<external_event source="webhook:ci">', attachments: [] }))
  await send(2, input('agent', { attachments }))
  assert.equal(h.wakes.length, 0)
  await send(1, input('human'))
  await send(2, input('human', { attachments }))
  await send(2, input('trigger', { id }))
  await send(2, input('trigger', { id }))
  vi.useRealTimers()
  await waitFor(() => h.wakes.length === 3)
  assert.match(h.wakes[2]!, /webhook:ci.*#2.*7/)
})

test('paginated recovery ignores late matches after cancellation and retries temporary read errors', async t => {
  const release = deferred<void>(), reading = deferred<void>()
  const read = vi.fn<NonNullable<NonNullable<OpenPluginHostHarnessOptions['backend']>['getConversationDetail']>>(async (id, options) => {
    if (id === 2) { reading.resolve(); await release.promise }
    const page = makeConversationSummary({ id })
    return id === 1 && !options?.cursor ? { ...page, entries: [input('agent')], nextCursor: 'older' }
      : { ...page, entries: [input('human')] }
  })
  read.mockRejectedValueOnce(new Error('read unavailable'))
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const h = await setup(t, { backend: { getConversationDetail: read } })
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: since })
  try {
    await h.add('recover', { kind: 'message' })
    await vi.advanceTimersByTimeAsync(999)
    assert.equal(read.mock.calls.length, 1)
    assert.equal(h.wakes.length, 0)
    await vi.advanceTimersByTimeAsync(1)
    assert.equal(read.mock.calls.length, 3)
    assert.equal(h.wakes.length, 1)
    assert.equal(error.mock.calls.length, 1)
    await h.add('cancel', { kind: 'message', conversationId: 2 })
    await reading.promise
    await h.cancel('cancel')
    release.resolve()
    await vi.advanceTimersByTimeAsync(60_000)
    assert.equal(h.wakes.length, 1)
  } finally { release.resolve(); vi.useRealTimers(); error.mockRestore() }
})

test('recovery checks the original submission after an ambiguous wake and never sends twice', async t => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  let receipt: ConversationSubmissionInfo | undefined
  const send = vi.fn(async (_id: number, _text: string, { requestId }: { requestId: string }) => {
    receipt = { id: 42, requestId, status: 'done' }
    throw new Error('lost response')
  })
  const h = await setup(t, { backend: {
    deliverAgentReport: send, async getConversationSubmission(_, key) { return receipt?.requestId === key ? receipt : undefined },
  } })
  await h.add('once', { kind: 'at', at: 0 })
  await waitFor(() => error.mock.calls.length === 1)
  await h.host.disable(owner)
  await h.host.enable(owner)
  await waitFor(async () => (await h.list())[0]?.status === 'submitted')
  assert.equal((await h.list())[0]?.submissionId, 42)
  assert.equal(send.mock.calls.length, 1)
  error.mockRestore()
})

test('busy conversations retain matched evidence until idle and allow cancellation before submission', async t => {
  const h = await setup(t, { seedConversations: [makeConversationSummary({ status: 'working' })] })
  await h.add('resume', { kind: 'at', at: 0 })
  await h.add('cancel', { kind: 'at', at: 0 })
  await waitFor(async () => (await h.list()).every(r => r.outcome === 'matched'))
  assert.equal((await h.cancel('cancel')).status, 'cancelled')
  assert.equal(h.wakes.length, 0)
  const conversation = makeConversationSummary()
  h.conversations.set(1, conversation)
  await h.dispatchEvent('conversation.upsert', { conversation })
  await waitFor(() => h.wakes.length === 1)
  assert.match(h.wakes[0]!, /resume/)
})

test('real AskDoc, isolated cron and reply receipts recover after downtime with one wake per match', async t => {
  const dataDir = useTempDir(t, 'helmx-waits-')
  const p = plugin()
  const boot = () => openMinimalRuntime([createTriggersPlugin(), p.definition], { dataDir, t })
  const first = await boot()
  const { asks, plugins } = first.kernel
  const f = actions(plugins)
  await f.add('ask', { kind: 'ask', askId: 'approve' })
  await f.add('missing', { kind: 'ask', askId: 'missing' })
  await f.add('event', { kind: 'trigger', triggerKind: 'cron', triggerId: 'nightly' })
  await f.add('batch', { kind: 'replies', messageIds: [a, b] })
  await f.add('cancel', { kind: 'replies', messageIds: [a] })
  await f.cancel('cancel')
  await plugins.disable(owner)
  const result = asks.createAsk({ id: 'approve', conversationId: 1, kind: 'approval', title: 'Proceed?', inputSchema: { type: 'object', properties: {} } })
  await waitFor(() => asks.listAsks('pending').length === 1)
  await asks.cancelAsk('approve', 'superseded')
  await result
  first.faux.setResponses([fauxAssistantMessage('done')])
  await plugins.invokeAction('builtin:triggers', 'cron_create', { id: 'nightly', schedule: '0 0 * * *', enabled: false, text: 'status' })
  await plugins.invokeAction('builtin:triggers', 'cron_trigger', { id: 'nightly' })
  await first.close()
  p.states.set(`1/${a}`, 'completed')
  p.states.set(`1/${b}`, 'completed')
  const again = await boot()
  again.faux.setResponses([fauxAssistantMessage('one'), fauxAssistantMessage('two'), fauxAssistantMessage('three')])
  await again.kernel.plugins.enable(owner)
  const g = actions(again.kernel.plugins)
  await waitFor(async () => (await g.list()).filter(row => row.status === 'submitted').length === 3)
  const rows = await g.list()
  assert.match(rows.find(r => r.requestId === 'ask')!.reason!, /approve.*superseded/)
  assert.match(rows.find(r => r.requestId === 'event')!.reason!, /cron:nightly/)
  assert.equal(rows.find(r => r.requestId === 'missing')!.status, 'waiting')
  assert.equal(rows.find(r => r.requestId === 'cancel')!.status, 'cancelled')
  assert.equal(again.kernel.asks.listAsks().length, 1)
  assert.equal(again.kernel.conversations.listConversations({ tag: 'cron:nightly' }).length, 1)
  await again.kernel.conversations.waitForIdle(1)
  await again.close()
  const last = await boot()
  assert.deepEqual(await actions(last.kernel.plugins).list(), rows)
  await last.close()
})
