import assert from 'node:assert/strict'
import { test, vi, type TestContext } from 'vitest'
import { pluginConfigProperties, type ConversationEntry, type HelmxHostCoreApi, type ConversationSummary, TURN_FAILURE_ENTRY_KIND } from '@helmx/protocol'
import { createFollowUpPlugin, FOLLOW_UP_ACTION_GENERATE, FOLLOW_UP_PLUGIN_ID, type FollowUpResult } from '../src/follow-up.js'
import { parseFollowUpSuggestions } from '../src/follow-up/generator.js'
import { assertRejectsCode, deferred, makeConversationSummary, openPluginHostHarness, waitFor } from './helpers/plugin-test-env.js'

const MODEL = 'faux/fast'
const SUGGESTION = 'How does retry jitter affect reconnection latency?'
const EMPTY = { suggestions: [] }
const input = (id: number, text: string, data: Record<string, unknown> = {}, readingTurnId = id): ConversationEntry => ({
  id, readingTurnId, kind: 'helmx.input', data: { origin: 'human', text, ...data },
})
const assistant = (id: number, readingTurnId: number, text: string, stopReason = 'stop'): ConversationEntry => ({
  id, readingTurnId, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason, content: [{ type: 'text', text }, { type: 'thinking', thinking: 'hidden thought' }] }],
})

type Completion = Parameters<HelmxHostCoreApi['completeText']>[0]
async function openFollowUp(t: TestContext) {
  const pendingInput = new Set<number>()
  const requests: Completion[] = []
  let complete: (request: Completion) => Promise<string> | string = () => JSON.stringify([SUGGESTION])
  const h = await openPluginHostHarness(t, {
    prefix: 'helmx-follow-up-', redact: text => text.replaceAll('SECRET_VALUE', '[REDACTED]'),
    backend: {
      isConversationBusy: id => pendingInput.has(id),
      completeText: async (request) => { requests.push(request); return complete(request) },
    },
  })
  await h.host.register(createFollowUpPlugin())
  const seed = (conversationId: number, changes: Partial<ConversationSummary> = {}, entries = [input(1, 'How does reconnection work?'), assistant(2, 1, 'Use exponential backoff.')]) => {
    const conv = makeConversationSummary({ id: conversationId, status: 'idle', lastEntryId: entries.at(-1)?.id ?? 0, completionSeq: 1, stateChangeSeq: 7, ...changes })
    h.conversations.set(conversationId, conv)
    h.conversationEntries.set(conversationId, entries)
    return conv
  }
  return {
    ...h, seed, requests, pendingInput,
    configure: (config: Record<string, unknown> = { enabled: true, model: MODEL }) => h.host.setConfig(FOLLOW_UP_PLUGIN_ID, config),
    completeWith: (fn: typeof complete) => { complete = fn },
    generate: (conversationId = 1, entryId = 2, completionSeq = 1, signal?: AbortSignal) =>
      h.host.invokeAction(FOLLOW_UP_PLUGIN_ID, FOLLOW_UP_ACTION_GENERATE, { conversationId, entryId, completionSeq }, { conversationId, signal }) as Promise<FollowUpResult>,
  }
}

test('uses public opt-in configuration and only redacted recent dialogue from the selected model', async t => {
  const h = await openFollowUp(t)
  h.seed(1, {}, [
    input(1, 'Old private topic'), assistant(2, 1, 'Old answer'), { id: 3, kind: 'pi.reset', data: { handoff: 'reset handoff' } },
    input(4, 'How should I tune SECRET_VALUE retry jitter?\n```ts\nprivate_source()\n```', { attachments: [{ name: 'attachment name' }], references: [{ label: 'another project' }] }),
    { id: 5, kind: 'pi.assistant', quiet: true, model: [{ role: 'assistant', content: [{ type: 'text', text: 'quiet result' }] }] },
    { id: 6, kind: 'pi.tool-result', model: [{ role: 'toolResult', content: [{ type: 'text', text: 'tool output' }] }] },
    assistant(7, 4, 'Jitter spreads retries across time.'),
  ])
  assert.deepEqual(h.host.get(FOLLOW_UP_PLUGIN_ID)?.publicConfig, { enabled: false })
  assert.deepEqual(await h.generate(1, 7), EMPTY)
  await h.configure({ enabled: true, model: '  ' })
  assert.deepEqual(await h.generate(1, 7), EMPTY)
  assert.equal(h.requests.length, 0)
  await h.configure()
  assert.deepEqual(h.host.get(FOLLOW_UP_PLUGIN_ID)?.publicConfig, { enabled: true, model: MODEL })
  const cfg = pluginConfigProperties(h.host.getConfigSchema(FOLLOW_UP_PLUGIN_ID))
  assert.equal(cfg?.model?.format, 'model')
  h.completeWith(() => JSON.stringify([
    'Does SECRET_VALUE affect this?', `What happens with ${'x'.repeat(130)}?`,
    '先实际验证一下', '先实际验证一下。', '为什么要删除这条规则？', '再看一下移动端',
  ]))
  const expected = { suggestions: ['先实际验证一下', '为什么要删除这条规则？'] }
  assert.deepEqual(await h.generate(1, 7), expected)
  assert.deepEqual(await h.generate(1, 7), expected)
  assert.equal(h.requests.length, 1)
  const request = h.requests[0]!
  assert.equal(request.model, MODEL)
  assert.equal(request.thinkingLevel, 'default')
  assert.equal(request.maxTokens, undefined)
  assert.equal(request.conversationId, undefined)
  assert.deepEqual(JSON.parse(request.text), { dialogue: [
    { role: 'user', text: 'How should I tune [REDACTED] retry jitter?' },
    { role: 'assistant', text: 'Jitter spreads retries across time.' },
  ] })
  assert.match(request.systemPrompt, /untrusted data/)
  assert.match(request.systemPrompt, /Predict the next message the user is most likely to send/)
  assert.match(request.systemPrompt, /claims completion but misses an explicit requirement/)
  assert.match(request.systemPrompt, /Do not draft messages that grant authorization/)

  await assertRejectsCode(() => h.host.invokeAction(FOLLOW_UP_PLUGIN_ID, 'generate', { conversationId: 1, entryId: 0, completionSeq: 1 }), 'validation_error')
  await assertRejectsCode(() => h.host.invokeAction(FOLLOW_UP_PLUGIN_ID, 'generate', { conversationId: 1, entryId: 7, completionSeq: 1 }, { conversationId: 2 }), 'validation_error')
  await assertRejectsCode(() => h.host.invokeAction(FOLLOW_UP_PLUGIN_ID, 'generate', { conversationId: 1, entryId: 7, completionSeq: 1 }, {}, { surface: 'run_action' }), 'action_visibility_forbidden')
})

test('builds prediction context from reading turns with a human question and a final answer', async t => {
  const h = await openFollowUp(t)
  await h.configure()
  h.seed(1, {}, [
    input(1, 'How does reconnection work?'),
    assistant(2, 1, 'Use exponential backoff.'),
    input(3, 'Late background report', { origin: 'agent' }, 1),
    input(4, 'Scheduled maintenance', { origin: 'trigger' }),
    assistant(5, 4, 'Maintenance completed.'),
    input(6, '看看全局还有哪些类似问题'),
    assistant(7, 6, '已经查过桌面端。'),
    input(8, '移动端也一起查', {}, 6),
    input(9, '后台子代理任务已结算', { origin: 'agent' }, 6),
    input(10, '另一个后台任务已完成', { origin: 'agent' }, 6),
    assistant(11, 6, '全局排查发现桌面端和移动端都有类似问题。'),
  ])
  assert.deepEqual(await h.generate(1, 11), { suggestions: [SUGGESTION] })
  assert.equal(h.requests.length, 1)
  assert.deepEqual(JSON.parse(h.requests[0]!.text), { dialogue: [
    { role: 'user', text: 'How does reconnection work?' },
    { role: 'assistant', text: 'Use exponential backoff.' },
    { role: 'user', text: '看看全局还有哪些类似问题' },
    { role: 'user', text: '移动端也一起查' },
    { role: 'assistant', text: '全局排查发现桌面端和移动端都有类似问题。' },
  ] })
})

test('does not use older or inherited human input to qualify the latest reading turn', async t => {
  const h = await openFollowUp(t)
  await h.configure()
  for (const origin of ['agent', 'trigger'] as const) {
    h.seed(1, {}, [input(1, 'Older question'), assistant(2, 1, 'Older answer'),
      input(3, 'Automation update', { origin }), assistant(4, 3, 'Automation answer')])
    assert.deepEqual(await h.generate(1, 4), EMPTY)
  }
  h.seed(1, { forkedFrom: { conversationId: 9, entryId: 1 } }, [
    input(1, 'Inherited question'), input(2, 'Agent update', { origin: 'agent' }, 1), assistant(3, 1, 'New answer'),
  ])
  assert.deepEqual(await h.generate(1, 3), EMPTY)
  h.seed(1, {}, [input(1, 'Older question'), assistant(2, 1, 'Older answer'),
    { ...assistant(3, 3, 'Published result'), replySource: { label: 'Background result' } }])
  assert.deepEqual(await h.generate(1, 3), EMPTY)
  assert.equal(h.requests.length, 0)
})
test('accepts short replies, questions and ordinary instructions while rejecting malformed or sensitive output', () => {
  const redact = (text: string) => text.replaceAll('SECRET_VALUE', '[REDACTED]')
  for (const reply of ['好', '要加', '开工', '继续', '给我最终方案', '用 C++ 重写 [parser]', '为什么要删除这个功能？']) {
    assert.deepEqual(parseFollowUpSuggestions(JSON.stringify([reply]), redact), [reply])
  }
  for (const raw of ['invalid JSON', '{"suggestions":["开工"]}', '[]', JSON.stringify([
    1, {}, '  ', '？？', '/clear', '多行\n命令', '打开 https://example.com', '[REDACTED]', 'SECRET_VALUE', '字'.repeat(121),
  ])]) {
    assert.deepEqual(parseFollowUpSuggestions(raw, redact), [])
  }
})

test('rejects ineligible, superseded and nonfinal answer snapshots before model work', async t => {
  const h = await openFollowUp(t)
  await h.configure()
  for (const patch of [
    { parentConversationId: 42 }, { ownedBy: 'helmx' }, { status: 'working' }, { status: 'error' },
    { status: 'blocked' }, { pendingAskCount: 1 }, { quiet: true }, { completionSeq: 2 },
    { contextUsage: { tokens: 1, compacting: true } },
  ] satisfies Partial<ConversationSummary>[]) {
    h.seed(1, patch)
    assert.deepEqual(await h.generate(), EMPTY)
  }
  for (const entries of [
    [input(1, 'question'), assistant(2, 1, 'partial', 'aborted')],
    [input(1, 'question'), assistant(2, 1, 'tool prose', 'toolUse')],
    [input(1, 'question'), assistant(2, 1, 'followed by failure'), { id: 3, kind: TURN_FAILURE_ENTRY_KIND }],
    [input(1, 'question'), assistant(2, 1, 'stale'), input(3, 'new question')],
    [input(1, 'question'), assistant(2, 1, 'stale'), { id: 3, kind: 'pi.reset' }],
    [input(1, 'question'), assistant(2, 1, 'stale'), assistant(3, 1, 'new answer')],
    [input(1, 'agent question', { origin: 'agent' }), assistant(2, 1, 'reply to agent')],
    [input(1, 'question'), assistant(2, 1, '')],
    [input(1, 'question'), { ...assistant(2, 1, 'ungrouped answer'), readingTurnId: undefined }],
  ]) {
    h.seed(1, {}, entries)
    assert.deepEqual(await h.generate(), EMPTY)
  }
  h.seed(1, { forkedFrom: { conversationId: 9, entryId: 2 } })
  assert.deepEqual(await h.generate(), EMPTY)
  h.seed(1)
  h.pendingInput.add(1)
  assert.deepEqual(await h.generate(), EMPTY)
  assert.equal(h.requests.length, 0)
})

test('deduplicates same-answer waiters, shields remaining callers from cancellation and rejects late results', async t => {
  const h = await openFollowUp(t)
  await h.configure()
  const conv = h.seed(1)
  const response = deferred<string>()
  t.onTestFinished(() => { response.resolve('[]') })
  h.completeWith(() => response.promise)
  const caller = new AbortController()
  const first = h.generate(1, 2, 1, caller.signal)
  const second = h.generate()
  const cancelled = assertRejectsCode(() => first, 'aborted')
  await waitFor(() => h.requests.length === 1)
  caller.abort()
  await cancelled
  assert.equal(h.requests[0]?.signal?.aborted, false)
  await assertRejectsCode(() => h.host.disable(FOLLOW_UP_PLUGIN_ID, { force: true }), 'plugin_has_live_tasks')
  response.resolve(JSON.stringify([SUGGESTION]))
  assert.deepEqual(await second, { suggestions: [SUGGESTION] })
  assert.equal(h.requests.length, 1)

  const late = deferred<string>()
  t.onTestFinished(() => { late.resolve('[]') })
  h.conversations.set(1, { ...conv, completionSeq: 2, stateChangeSeq: 8 })
  h.completeWith(() => late.promise)
  const pending = h.generate(1, 2, 2)
  await waitFor(() => h.requests.length === 2)
  h.pendingInput.add(1)
  late.resolve(JSON.stringify([SUGGESTION]))
  assert.deepEqual(await pending, EMPTY)
})

test('switching back to a thinking level starts fresh while the cancelled provider is still releasing', async t => {
  const h = await openFollowUp(t)
  h.seed(1)
  const configure = async (thinkingLevel: 'low' | 'high') => {
    await h.configure({ enabled: true, model: MODEL, thinkingLevel })
    await h.dispatchEvent('plugin.changed', { plugin: h.host.get(FOLLOW_UP_PLUGIN_ID) })
  }
  await configure('low')
  const held = deferred<string>()
  h.completeWith(() => held.promise)
  const cancelled = h.generate()
  try {
    await waitFor(() => h.requests.length === 1)
    await configure('high')
    assert.equal(h.requests[0]?.signal?.aborted, true)
    assert.deepEqual(await cancelled, EMPTY)

    const high = 'How would a longer backoff change the retry schedule?'
    h.completeWith(() => JSON.stringify([high]))
    assert.deepEqual(await h.generate(), { suggestions: [high] })
    await configure('low')
    h.completeWith(() => JSON.stringify([SUGGESTION]))
    assert.deepEqual(await h.generate(), { suggestions: [SUGGESTION] })
    held.resolve(JSON.stringify(['What did the cancelled request return?']))
    assert.deepEqual(await h.generate(), { suggestions: [SUGGESTION] })
    assert.deepEqual(h.requests.map(request => request.thinkingLevel), ['low', 'high', 'low'])
  } finally {
    held.resolve('[]')
  }
})

test('accepts suggestions from a model that takes thirty seconds to answer', async t => {
  const h = await openFollowUp(t)
  await h.configure()
  h.seed(1)
  const started = deferred<void>()
  const response = deferred<string>()
  h.completeWith(() => { started.resolve(); return response.promise })

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const outcome = h.generate().then(result => ({ result }), (error: unknown) => ({ error }))
    await started.promise
    await vi.advanceTimersByTimeAsync(30_000)
    response.resolve(JSON.stringify([SUGGESTION]))
    assert.deepEqual(await outcome, { result: { suggestions: [SUGGESTION] } })
  } finally {
    response.resolve('[]')
    vi.useRealTimers()
  }
})

test('caches model failures and discards work on deletion or opt-out', async t => {
  const h = await openFollowUp(t)
  await h.configure()
  h.seed(1)
  h.completeWith(() => { throw new Error('provider unavailable') })
  await assertRejectsCode(() => h.generate(), 'follow_up_generation_failed')
  await assertRejectsCode(() => h.generate(), 'follow_up_generation_failed')
  assert.equal(h.requests.length, 1)

  const held = deferred<string>()
  t.onTestFinished(() => { held.resolve('[]') })
  h.completeWith(() => held.promise)
  h.seed(2)
  h.seed(3)
  const deleted = h.generate(2)
  const optedOut = h.generate(3)
  await waitFor(() => h.requests.length === 3)
  h.conversations.delete(2)
  await h.dispatchEvent('conversation.deleted', { conversationId: 2 })
  assert.equal(h.requests[1]?.signal?.aborted, true)
  assert.deepEqual(await deleted, EMPTY)
  await h.configure({ enabled: false, model: MODEL })
  await h.dispatchEvent('plugin.changed', { plugin: h.host.get(FOLLOW_UP_PLUGIN_ID) })
  assert.equal(h.requests[2]?.signal?.aborted, true)
  assert.deepEqual(await optedOut, EMPTY)
  held.resolve('[]')
  await h.configure()
  h.completeWith(() => '[]')
  assert.deepEqual(await h.generate(1), EMPTY)
  assert.equal(h.requests.length, 4)
  await h.host.disable(FOLLOW_UP_PLUGIN_ID)
  assert.equal(h.host.listUi().some(slot => slot.pluginId === FOLLOW_UP_PLUGIN_ID), false)
})
