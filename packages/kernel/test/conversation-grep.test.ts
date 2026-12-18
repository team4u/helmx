import assert from 'node:assert/strict'
import { test } from 'vitest'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { Conversation, EntryRecord } from '@earendil-works/pi-durable'
import type { ConversationGrepOptions } from '@helmx/protocol'
import { grepConversationEntries } from '../src/runtime/conversation-grep.js'
import { assertRejectsCode, deferred } from './helpers.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

const input = (id: number, text: string) => ({ id, kind: 'helmx.input', data: { text } })

function scanFixture(records: Array<{ id: number; kind: string; data?: object }>) {
  const requests: Array<{ maxEntryId?: number; limit: number }> = []
  const load = async (): Promise<Pick<Conversation, 'entries'>> => ({
    async entries(query, limit, cursor) {
      requests.push({ maxEntryId: query.maxEntryId, limit })
      const before = Math.min(Number(cursor?.['before'] ?? Infinity), Number(query.maxEntryId ?? Infinity))
      const eligible = records.filter((record) => record.id <= before && record.id >= Number(query.minEntryId ?? 0))
      const rows = (query.order === 'ascending' ? eligible.reverse() : eligible).slice(0, limit + 1)
      const items = rows.slice(0, limit)
      return { items: items as unknown as EntryRecord[], ...(rows.length > limit ? { next: { before: items[limit - 1]!.id - 1 } } : {}) }
    },
  })
  const run = (options: Partial<ConversationGrepOptions>, signal?: AbortSignal) =>
    grepConversationEntries({ conversationIds: [1], ...options }, load, (text) => text, signal)
  return { requests, run }
}

test('grep separates SDK tool events, redacts evidence and continues within one entry across conversations', async (t) => {
  const runtime = await openTestRuntime(t, { prefix: 'helmx-conversation-grep-' })
  runtime.stash.addRedaction('grep-secret-value-777')
  await runtime.plugins.register({
    id: 'test:grep', name: 'Grep tool',
    definePlugin(ctx) {
      ctx.tool({
        name: 'grep_probe', description: 'Emit a probe result', inputSchema: { type: 'object' },
        async execute() { return { output: [{ type: 'text', text: 'evidence grep-secret-value-777' }] } },
      })
    },
  })
  runtime.refreshPluginTools()
  const second = await runtime.conversations.createConversation({ title: 'Second grep target' })
  runtime.__faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall('grep_probe', { word: 'grep-secret-value-777' }, { id: 'good-call' }),
      fauxToolCall('grep_probe_missing', {}, { id: 'failed-call' }),
    ], { stopReason: 'toolUse' }),
    fauxAssistantMessage('first done'),
    fauxAssistantMessage('second done'),
  ])
  await runtime.conversations.submitInput(1, 'look for evidence')
  await runtime.conversations.waitForIdle(1)
  await runtime.conversations.submitInput(second.id, 'evidence elsewhere')
  await runtime.conversations.waitForIdle(second.id)

  const query = { conversationIds: [1, second.id], toolPhase: 'call' as const }
  const page1 = await runtime.conversations.grepConversation({ ...query, limit: 1 })
  assert.ok(page1.nextCursor)
  assert.equal(page1.hits[0]?.toolCallId, 'good-call')
  assert.equal(page1.hits[0]?.isError, undefined)
  assert.match(page1.hits[0]!.summary, /\[REDACTED\]/)
  const page2 = await runtime.conversations.grepConversation({ ...query, cursor: page1.nextCursor })
  assert.deepEqual(page2.hits.map(({ entryId, toolCallId, phase }) => [entryId, toolCallId, phase]), [[page1.hits[0]?.entryId, 'failed-call', 'call']])
  assert.equal(page2.hasMore, false)

  const failures = await runtime.conversations.grepConversation({ conversationIds: [1], isError: true })
  assert.equal(failures.hits.length, 1)
  const [failed] = failures.hits
  assert.ok(failed?.errorCode)
  assert.ok(typeof failed.durationMs === 'number' && failed.durationMs >= 0)
  assert.deepEqual([failed.conversationId, failed.toolName, failed.toolCallId, failed.phase, failed.isError], [1, 'grep_probe_missing', 'failed-call', 'result', true])
  assert.ok(Number.isSafeInteger(failed.entryId))
  const { hits } = await runtime.conversations.grepConversation({ conversationIds: query.conversationIds, pattern: 'Evidence' })
  assert.deepEqual(hits.map((hit) => hit.conversationId), [1, 1, second.id])
  assert.ok(hits.some((hit) => hit.toolCallId === 'good-call' && hit.phase === 'result' && hit.isError === false))
  assert.ok(!JSON.stringify(hits).includes('grep-secret-value-777'))
  assert.deepEqual((await runtime.conversations.grepConversation({ conversationIds: [1], toolCallId: 'failed-call', isError: false })).hits, [])

  const originalInput = hits.find((hit) => hit.conversationId === 1 && hit.role === 'user')
  assert.ok(originalInput)
  runtime.__faux.setResponses([fauxAssistantMessage('replacement reply')])
  await runtime.conversations.submitInput(1, 'replacement input', { origin: 'human', replaceFromEntryId: originalInput.entryId })
  await runtime.conversations.waitForIdle(1)
  const visible = await runtime.conversations.grepConversation({ conversationIds: [1, second.id], pattern: 'evidence' })
  assert.deepEqual(visible.hits.map((hit) => hit.conversationId), [second.id])
})

test('grep bounds reads and resumes by SDK entry ID with rewind visibility across page boundaries', async () => {
  const records = [
    input(2105, 'new evidence'),
    { id: 2104, kind: 'helmx.rewind', data: { fromEntryId: 2, throughEntryId: 2103 } },
    ...Array.from({ length: 2102 }, (_, i) => input(2103 - i, 'rewound evidence')),
    input(1, 'old evidence'),
  ]
  const { run, requests } = scanFixture(records)
  const first = await run({ pattern: 'evidence' })
  assert.deepEqual(first.hits.map((hit) => hit.entryId), [2105])
  assert.equal(first.scannedEntries, 2000)
  assert.ok(first.nextCursor)
  const secondStart = requests.length
  const second = await run({ pattern: 'evidence', cursor: first.nextCursor })
  assert.deepEqual(second.hits.map((hit) => hit.entryId), [1])
  assert.equal(second.scannedEntries, 105)
  assert.equal(second.hasMore, false)
  assert.equal(requests.slice(secondStart).find(({ limit }) => limit > 1)?.maxEntryId, 105)
  await assertRejectsCode(() => run({ pattern: 'rewound', cursor: first.nextCursor }), 'validation_error', 400)
  const [payload, signature] = first.nextCursor.split('.')
  await assertRejectsCode(() => run({ pattern: 'evidence', cursor: `A${payload}.${signature}` }), 'validation_error', 400)
  records.unshift(input(2106, 'appended evidence'))
  assert.deepEqual((await run({ pattern: 'evidence', cursor: first.nextCursor })).hits.map((hit) => hit.entryId), [1])
  records.unshift({ id: 2107, kind: 'helmx.rewind', data: { fromEntryId: 1, throughEntryId: 2106 } })
  await assertRejectsCode(() => run({ pattern: 'evidence', cursor: first.nextCursor }), 'grep_history_changed', 409)
  assert.deepEqual((await run({ pattern: 'evidence' })).hits, [])
})

test('grep cancels while waiting on an SDK read', async () => {
  const controller = new AbortController()
  const readStarted = deferred()
  const blocked = deferred<never>()
  const request = grepConversationEntries({ conversationIds: [1], roles: ['user'] }, async () => ({
    entries(_query, _limit, _cursor, context) {
      assert.equal(context.abortSignal, controller.signal)
      readStarted.resolve()
      return blocked.promise
    },
  }), (text) => text, controller.signal)
  await readStarted.promise
  controller.abort()
  await assert.rejects(request, { name: 'AbortError' })
})
