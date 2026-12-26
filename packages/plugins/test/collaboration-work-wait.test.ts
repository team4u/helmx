import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { checkSchema, type ConversationEntry, type PluginDefinition } from '@helmx/protocol'
import { createWorkWaits, describeWait, waitDependencies, workWaitSchema, type WorkWait } from '../src/collaboration/work-wait.js'
import { MAX_TIMEOUT_MS } from '../src/durable-scheduler.js'
import { createTriggersPlugin } from '../src/triggers.js'
import { deferred, makeConversationSummary, openMinimalRuntime, openPluginHostHarness, useTempDir, waitFor } from './helpers/plugin-test-env.js'

const since = Date.parse('2026-03-08T01:59:59.900-05:00')
const a = 'a'.repeat(32), b = 'b'.repeat(32)
const input = (origin: string, fields: Record<string, unknown> = {}): ConversationEntry => ({
  kind: 'helmx.input', id: 7, data: { origin, text: 'input', createdAt: since + 1, ...fields },
})
function setup(...conditions: WorkWait[]) {
  const rows = conditions.map((wait, i) => ({ workId: String(i), revision: 2, targetConversationId: 1, wait, since }))
  const completed = new Set<string>()
  const wakes: Array<{ id: string; revision: number; reason: string }> = []
  const wake = vi.fn(async (id: string, revision: number, reason: string) => { wakes.push({ id, revision, reason }) })
  let scheduler!: ReturnType<typeof createWorkWaits>
  const plugin: PluginDefinition = {
    id: 'test:work-wait',
    definePlugin(ctx) {
      scheduler = createWorkWaits(ctx, { list: () => rows, dependency: id => completed.has(id) ? 'completed' : 'pending', wake })
      ctx.service({ id: 'wait', start: scheduler.start, stop: scheduler.stop })
    },
  }
  return { plugin, rows, completed, wake, wakes, get scheduler() { return scheduler } }
}

test('work wait requires explicit evidence, absolute instants and distinct valid dependency IDs', () => {
  const deps: WorkWait = { kind: 'work', workIds: [a, b] }
  assert.ok(checkSchema(workWaitSchema, deps))
  assert.deepEqual(waitDependencies(deps), [a, b])
  assert.deepEqual(waitDependencies({ kind: 'message' }), [])
  assert.match(describeWait({ kind: 'at', at: since + 100, timeoutAt: since + 200 }), /07:00:00.000Z.*07:00:00.100Z/)
  for (const invalid of [
    {}, { kind: 'at', at: '2026-03-08T02:00' }, { kind: 'at', at: -1 }, { kind: 'at', at: Number.MAX_SAFE_INTEGER },
    { kind: 'check', at: since, condition: ' ' }, { kind: 'check', condition: 'is the build ready?' },
    { kind: 'online', nodeId: '/x' }, { kind: 'ask', askId: '' }, { kind: 'message', conversationId: 0 },
    { kind: 'attachment', timeoutAt: 0.1 }, { kind: 'trigger', triggerKind: 'webhook', triggerId: '*' },
    { kind: 'message', interval: 4 }, ...[[], [a, a], ['pending']].map(workIds => ({ kind: 'work', workIds })),
  ]) assert.ok(!checkSchema(workWaitSchema, invalid), JSON.stringify(invalid))
})

test('long deadlines are chunked, expired waits time out and overdue checks wake once without claiming success', async t => {
  const h = setup(
    { kind: 'check', condition: '核对构建状态', at: since - 1 },
    { kind: 'online', nodeId: 'local', timeoutAt: since },
    { kind: 'at', at: since + MAX_TIMEOUT_MS + 10 },
    { kind: 'work', workIds: [a], timeoutAt: since + 20 },
    { kind: 'at', at: since + 40, timeoutAt: since + 30 },
  )
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: since })
  try {
    await openPluginHostHarness(t, { plugins: [h.plugin] })
    h.scheduler.start()
    h.scheduler.refresh()
    await vi.advanceTimersByTimeAsync(0)
    assert.deepEqual(h.wakes.map(w => w.id), ['0', '1'])
    assert.match(h.wakes[0]!.reason, /检查一次.*核对构建状态/)
    assert.match(h.wakes[1]!.reason, /超时/)
    await vi.advanceTimersByTimeAsync(MAX_TIMEOUT_MS + 9)
    assert.deepEqual(h.wakes.map(w => w.id), ['0', '1', '3', '4'])
    assert.ok(h.wakes.slice(2).every(w => w.reason.includes('超时')))
    await vi.advanceTimersByTimeAsync(1)
    assert.equal(h.wakes.at(-1)?.id, '2')
    await vi.advanceTimersByTimeAsync(MAX_TIMEOUT_MS)
    assert.equal(h.wakes.length, 5)
  } finally { vi.useRealTimers() }
})

test('only online matching nodes and all accepted dependencies wake, removed or revised records ignore late callbacks', async t => {
  const h = setup({ kind: 'online', nodeId: 'phone' }, { kind: 'work', workIds: [a, b] }, { kind: 'work', workIds: [a] })
  const onlineNodes = new Set<string>()
  const { dispatchEvent } = await openPluginHostHarness(t, { plugins: [h.plugin], onlineNodes })
  const online = (id: string) => dispatchEvent('node.changed', { node: { id, online: true } })
  await online('phone')
  onlineNodes.add('phone')
  await online('other')
  assert.equal(h.wake.mock.calls.length, 0)
  h.completed.add(a)
  h.scheduler.refresh()
  h.rows.pop()
  h.scheduler.refresh()
  await online('phone')
  assert.deepEqual(h.wakes.map(w => w.id), ['0'])
  h.completed.add(b)
  h.scheduler.refresh()
  h.rows[1]!.revision++
  h.scheduler.refresh()
  await online('phone')
  assert.deepEqual(h.wakes.map(w => [w.id, w.revision]), [['0', 2], ['1', 3]])
})

test('committed human inputs and exact trigger identity match the selected conversation and exclude old queued inputs', async t => {
  const h = setup({ kind: 'message' }, { kind: 'attachment', conversationId: 2 },
    { kind: 'trigger', triggerKind: 'webhook', triggerId: 'ci', conversationId: 2 })
  const { dispatchEvent } = await openPluginHostHarness(t, {
    plugins: [h.plugin], seedConversations: [makeConversationSummary(), makeConversationSummary({ id: 2 })],
  })
  const send = (conversationId: number, entry: ConversationEntry) => dispatchEvent('conversation.entry', { conversationId, entry })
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
  assert.deepEqual(h.wakes.map(w => w.id), ['0', '1', '2'])
  assert.match(h.wakes[2]!.reason, /webhook:ci.*#2.*7/)
})

test('recovery follows history cursors and stop drains started work while suppressing a late match', async t => {
  const h = setup({ kind: 'message' }, { kind: 'message', conversationId: 2 })
  const release = deferred<void>(), reading = deferred<void>(), waking = deferred<void>()
  h.wake.mockImplementationOnce(async () => { waking.resolve(); await release.promise })
  await openPluginHostHarness(t, { plugins: [h.plugin], backend: {
    async getConversationDetail(id, options) {
      if (id === 2) { reading.resolve(); await release.promise }
      const page = makeConversationSummary({ id })
      return id === 1 && !options?.cursor ? { ...page, entries: [input('agent')], nextCursor: 'older' }
        : { ...page, entries: [input('human')] }
    },
  } })
  await Promise.all([reading.promise, waking.promise])
  let stopped = false
  const stop = h.scheduler.stop().then(() => { stopped = true })
  await Promise.resolve()
  assert.ok(!stopped)
  release.resolve()
  await stop
  assert.equal(h.wake.mock.calls.length, 1)
  assert.equal(h.wake.mock.calls[0]![0], '0')
})

test('temporary recovery errors retry after backoff and a removed wait cannot be revived', async t => {
  const h = setup({ kind: 'message' })
  const read = vi.fn(async () => ({ ...makeConversationSummary(), entries: [input('human')] }))
  read.mockRejectedValueOnce(new Error('read unavailable'))
  h.wake.mockRejectedValueOnce(new Error('write unavailable'))
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: since + 10 })
  try {
    await openPluginHostHarness(t, { plugins: [h.plugin], backend: { getConversationDetail: read } })
    await vi.advanceTimersByTimeAsync(999)
    assert.equal(read.mock.calls.length, 1)
    assert.equal(h.wake.mock.calls.length, 0)
    await vi.advanceTimersByTimeAsync(1)
    assert.equal(h.wake.mock.calls.length, 1)
    assert.equal(error.mock.calls.length, 2)
    h.rows.length = 0
    h.scheduler.refresh()
    await vi.advanceTimersByTimeAsync(60_000)
    assert.equal(h.wake.mock.calls.length, 1)
    assert.equal(read.mock.calls.length, 2)
  } finally { vi.useRealTimers(); error.mockRestore() }
})

test('real AskDoc settlement and isolated cron input survive runtime restart without duplicating approvals or trigger runs', async t => {
  const dataDir = useTempDir(t, 'helmx-work-wait-')
  const h = setup({ kind: 'ask', askId: 'approve' }, { kind: 'ask', askId: 'missing' },
    { kind: 'trigger', triggerKind: 'cron', triggerId: 'nightly' })
  for (const row of h.rows) row.since = 0
  const boot = () => openMinimalRuntime([createTriggersPlugin(), h.plugin], { dataDir })
  const first = await boot()
  try {
    const { asks, plugins } = first.kernel
    const result = asks.createAsk({ id: 'approve', conversationId: 1, kind: 'approval', title: 'Proceed?', inputSchema: { type: 'object', properties: {} } })
    await waitFor(() => asks.listAsks('pending').length === 1)
    assert.equal(h.wakes.length, 0)
    await asks.cancelAsk('approve', 'superseded')
    await result
    await waitFor(() => h.wakes.length === 1)
    assert.match(h.wakes[0]!.reason, /approve.*superseded/)
    first.faux.setResponses([fauxAssistantMessage('done')])
    await plugins.invokeAction('builtin:triggers', 'cron_create', { id: 'nightly', schedule: '0 0 * * *', enabled: false, text: 'status' })
    await plugins.invokeAction('builtin:triggers', 'cron_trigger', { id: 'nightly' })
    await waitFor(() => h.wakes.length === 2)
    assert.match(h.wakes[1]!.reason, /cron:nightly/)
  } finally { await first.close() }
  // Simulate a crash before the ledger consumed either callback.
  h.wakes.length = 0
  const again = await boot()
  try {
    await waitFor(() => h.wakes.length === 2)
    assert.deepEqual(h.wakes.map(w => w.id).sort(), ['0', '2'])
    assert.equal(again.kernel.asks.listAsks().length, 1)
    assert.equal(again.kernel.conversations.listConversations({ tag: 'cron:nightly' }).length, 1)
  } finally { await again.close() }
})
