/**
 * End-to-end contract tests for conversation contextUsage:
 * pure `estimateTokens` / `estimateContextUsage`, assembly & failure notices, EventHub schema boundary,
 * and real `KernelRuntime` + faux provider + SQLite integration.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import type { ContextView } from '@earendil-works/pi-durable'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { AssistantMessage, Message, SystemMessage, Tool, UserMessage } from '@earendil-works/pi-ai'
import { HelmxError, type HelmxEventFrame, type ProviderConfig } from '@helmx/protocol'
import { deferred, makeConversationSummary, useTempDir, waitFor as waitForCondition } from './helpers.js'
import { openTestRuntime, type TestRuntime } from './helpers/runtime-fixture.js'
import { makeAssistantReply, recordUpserts } from './helpers/conv-fixture.js'
import {
  assembleContextUsage,
  compactionFailureNoticeOf,
  compactingOf,
  contextUsageKeyOf,
  estimateContextUsage,
  estimateTokens,
} from '../src/runtime/context-usage.js'
import { buildModels } from '../src/runtime/models.js'
import { EventHub } from '../src/runtime/events.js'

const userMsg = (text: string): UserMessage => ({ role: 'user', content: text, timestamp: 1 })
const sysMsg = (spec: { content?: string; sections?: Record<string, string | null>; toolsAdded?: Tool[] }): SystemMessage => ({
  role: 'system',
  content: spec.content ?? '',
  ...(spec.sections !== undefined ? { sections: spec.sections } : {}),
  ...(spec.toolsAdded !== undefined ? { toolsAdded: spec.toolsAdded } : {}),
  timestamp: 0,
})
const asstMsg = (input: number, output: number, text = 'answer', stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage =>
  makeAssistantReply('faux', 'faux-1', text, { stopReason, inputTokens: input, outputTokens: output })

interface ViewSpec {
  headId?: number
  headKind?: 'pi.compaction' | 'pi.reset'
  entries: Array<[number, Message[]]>
  editEntryIds?: number[]
}

function viewOf(spec: ViewSpec): ContextView {
  const head = spec.headId !== undefined ? ({ id: spec.headId, kind: spec.headKind ?? 'pi.compaction' } as never) : undefined
  const editIds = new Set(spec.editEntryIds ?? [])
  const entries = spec.entries.map(([id]) => ({ id, kind: 'pi.assistant', ...(editIds.has(id) ? { edits: [{ target: 1, action: 'omit' }] } : {}) }) as never)
  const contributions = spec.entries.map(([id, msgs]) => (editIds.has(id) ? [] : msgs))
  const messages = spec.entries.flatMap(([id, msgs]) => (editIds.has(id) ? [] : msgs))
  return { head, entries, contributions, messages } as unknown as ContextView
}

const waitFor = (cond: () => boolean, ms = 15_000): Promise<void> => waitForCondition(cond, ms)
const usageOf = (kernel: TestRuntime, id = 1) => kernel.conversations.getConversation(id).contextUsage

async function seedCompactable(kernel: TestRuntime, prefix: string): Promise<void> {
  const big = `${prefix}上下文素材。`.repeat(5_000)
  kernel.__faux.setResponses([fauxAssistantMessage('a1'), fauxAssistantMessage('a2'), fauxAssistantMessage('a3')])
  for (const tag of ['one', 'two', 'three']) {
    await kernel.conversations.submitInput(1, `${big}${tag}`)
    await kernel.conversations.waitForIdle(1)
  }
  await waitFor(() => (usageOf(kernel)?.tokens ?? 0) > 30_000, 20_000)
}

function recordCompactionFailureNotices(kernel: TestRuntime, conversationId: number) {
  const notices: Array<{ title: string; body?: string }> = []
  const stop = kernel.events.subscribe((frame: HelmxEventFrame) => {
    if (frame.event.type !== 'notification') return
    const ev = frame.event as { title?: string; body?: string; conversationId?: number }
    if (ev.conversationId === conversationId && ev.title === 'Context compaction failed') notices.push({ title: ev.title, body: ev.body })
  })
  return { notices, stop }
}

describe('estimateTokens: pi-agent compaction chars/4 heuristic', () => {
  const tool: Tool = { name: 'demo', description: 'd'.repeat(100), parameters: {} }
  const args = { path: '/tmp/x' }
  const cases: Array<[string, Message, number]> = [
    ['user 400 chars', userMsg('a'.repeat(400)), 100],
    ['user 401 chars rounds up', userMsg('a'.repeat(401)), 101],
    ['user 3 chars rounds up', userMsg('a'.repeat(3)), 1],
    ['user text + image (4800)', { role: 'user', content: [{ type: 'text', text: 'a'.repeat(100) }, { type: 'image', data: 'x', mimeType: 'image/png' }], timestamp: 1 }, Math.ceil((100 + 4_800) / 4)],
    ['toolResult text', { role: 'toolResult', toolCallId: 'c1', toolName: 't', content: [{ type: 'text', text: 'r'.repeat(400) }], isError: false, timestamp: 1 }, 100],
    ['assistant text+thinking+toolCall', { ...asstMsg(0, 0, ''), content: [{ type: 'text', text: 'a'.repeat(100) }, { type: 'thinking', thinking: 'b'.repeat(200) }, { type: 'toolCall', id: 't1', name: 'n'.repeat(10), arguments: args }] }, Math.ceil((310 + JSON.stringify(args).length) / 4)],
    ['system content+sections+toolsAdded', sysMsg({ content: 'a'.repeat(300), sections: { intro: 'b'.repeat(80), gone: null }, toolsAdded: [tool] }), Math.ceil((380 + JSON.stringify([tool]).length) / 4)],
  ]
  it.each(cases)('%s', (_label, msg, expected) => assert.equal(estimateTokens(msg), expected))
})

describe('estimateContextUsage: parity with pi-agent getContextUsage', () => {
  const tool: Tool = { name: 'demo', description: 'd'.repeat(100), parameters: {} }
  const toolsChars = JSON.stringify([tool]).length
  const kept = asstMsg(40_000, 100, 'k'.repeat(400))
  const summary = userMsg('s'.repeat(400))
  const fresh = asstMsg(3_000, 40, 'p'.repeat(400))

  const cases: Array<[string, ViewSpec, number | null]> = [
    ['measured anchor + trailing user', { headId: 10, entries: [[11, [asstMsg(1_000, 50, 'm'.repeat(400))]], [12, [userMsg('c'.repeat(400))]]] }, 1_150],
    ['no measured anchor -> full est', { entries: [[11, [userMsg('x'.repeat(400))]], [12, [asstMsg(0, 0, 'y'.repeat(400))]]] }, 200],
    ['multiple measured -> latest', { entries: [[11, [asstMsg(2_000, 10, 'a'.repeat(400))]], [12, [asstMsg(3_000, 20, 'b'.repeat(400))]]] }, 3_020],
    ['aborted/error ignored as anchor', { entries: [[11, [asstMsg(8_000, 10, 'a'.repeat(400), 'aborted')]], [12, [asstMsg(8_500, 10, 'b'.repeat(400), 'error')]], [13, [userMsg('c'.repeat(400))]]] }, 300],
    ['rewind invalidates earlier anchor', { editEntryIds: [9], entries: [[8, [asstMsg(5_000, 10, 'm'.repeat(400))]], [9, []], [10, []], [11, [userMsg('n'.repeat(400))]]] }, 200],
    ['new usage after edit restores anchor', { editEntryIds: [9], entries: [[8, [asstMsg(5_000, 10, 'm'.repeat(400))]], [9, []], [10, []], [11, [fresh]]] }, 3_040],
    ['compaction head w/o new usage -> null', { headId: 100, headKind: 'pi.compaction', entries: [[100, [summary]], [99, [kept]]] }, null],
    ['new reply after compaction -> measured', { headId: 100, headKind: 'pi.compaction', entries: [[100, [summary]], [99, [kept]], [101, [fresh]]] }, 3_040],
    ['post-compaction reply invalidated by edit', { headId: 100, headKind: 'pi.compaction', editEntryIds: [102], entries: [[100, [summary]], [99, [kept]], [101, [fresh]], [102, []]] }, 300],
    ['only post-compaction reply omitted -> null', { headId: 100, headKind: 'pi.compaction', editEntryIds: [102], entries: [[100, [summary]], [99, [kept]], [101, []], [102, []]] }, null],
    ['reset head empty -> 0', { headId: 50, headKind: 'pi.reset', entries: [[50, []], [51, []]] }, 0],
    ['reset head with handoff -> exact', { headId: 50, headKind: 'pi.reset', entries: [[50, [userMsg('h'.repeat(400))]], [51, []]] }, 100],
    ['folds active system sections', { entries: [[5, [sysMsg({ sections: { intro: 'x'.repeat(400) } })]], [6, [sysMsg({ sections: { intro: null, guide: 'y'.repeat(400) } })]], [7, [userMsg('z'.repeat(400))]]] }, 200],
  ]

  it.each(cases)('%s', (_label, spec, expected) => assert.equal(estimateContextUsage(viewOf(spec)).tokens, expected))

  it('folds active system tools once without double-counting', () => {
    const view = viewOf({ entries: [[5, [sysMsg({ toolsAdded: [tool] })]], [6, [sysMsg({ content: 'b'.repeat(400) })]], [7, [userMsg('c'.repeat(400))]]] })
    assert.equal(estimateContextUsage(view).tokens, Math.ceil((400 + toolsChars) / 4) + 100)
    assert.notEqual(estimateContextUsage(view).tokens, Math.ceil((400 + 2 * toolsChars) / 4) + 100)
  })
})

describe('contextUsage assembly, compaction notices & EventHub boundary', () => {
  it('compactingOf, compactionFailureNoticeOf, assembleContextUsage & contextUsageKeyOf', () => {
    assert.equal(compactingOf(undefined), undefined)
    assert.equal(compactingOf([]), undefined)
    assert.equal(compactingOf([{ taskId: 1, trigger: 'threshold', blocking: true }]), true)
    assert.equal(compactingOf([{ taskId: 3, trigger: 'unknown-future', blocking: false }]), true)

    assert.equal(compactionFailureNoticeOf({ taskId: 1, trigger: 'manual', error: 'sk-abc gateway 500' }, (t) => t.replace('sk-abc', '***')), 'manual-triggered context compaction failed: *** gateway 500')
    assert.equal(compactionFailureNoticeOf({ taskId: 2, trigger: 'overflow', error: '' }, (t) => t), 'overflow-triggered context compaction failed (no error details)')
    assert.ok(compactionFailureNoticeOf({ taskId: 3, trigger: 'threshold', error: 'x'.repeat(500) }, (t) => t).length < 500)

    assert.deepEqual(assembleContextUsage({ estimate: { tokens: 100 } }), { tokens: 100 })
    assert.deepEqual(assembleContextUsage({ estimate: { tokens: null }, contextWindow: 128_000 }), { tokens: null, contextWindow: 128_000 })
    const full = assembleContextUsage({ estimate: { tokens: 100 }, contextWindow: 1_000, compacting: true })
    assert.deepEqual(full, { tokens: 100, contextWindow: 1_000, compacting: true })
    const variants = [full, { ...full, tokens: 101 }, { ...full, tokens: null }, { ...full, contextWindow: undefined }, { ...full, compacting: undefined }]
    assert.equal(new Set(variants.map((v) => contextUsageKeyOf(v))).size, variants.length)
    assert.equal(contextUsageKeyOf(undefined), '')
  })

  it('EventHub accepts valid contextUsage shapes and rejects removed dead fields without advancing seq', () => {
    const hub = new EventHub({
      initialSeq: 0,
      snapshot: () => ({ seq: 0, conversations: [], pendingAsks: [], plugins: [], ui: [], pluginDocs: [], conversationLives: [], nodes: [] }),
    })
    const base = makeConversationSummary({ id: 1 })
    hub.publish('conversation.upsert', { conversation: { ...base, contextUsage: { tokens: null, contextWindow: 128_000, compacting: true } } })
    hub.publish('conversation.upsert', { conversation: { ...base, contextUsage: { tokens: 1_500, contextWindow: 128_000 } } })
    assert.equal(hub.seq, 2)

    const rejects: unknown[] = [
      { tokens: '12345' },
      { tokens: -1 },
      { tokens: 1, thresholds: { blockingTokens: 1 } },
      { tokens: 1, measuredTokens: 2 },
      { tokens: 1, compactionError: 'boom' },
      { tokens: 1, compacting: { trigger: 'manual', blocking: false } },
      { tokens: 1, contextWindow: 0 },
      { tokens: 1, tps: 52.4 },
      { tokens: 1, response: { responseTps: 52.4 } },
      { tokens: 1, response: { responseTps: 52.4, responseOutputTokens: 524, responseDurationMs: 10_000 } },
    ]
    for (const contextUsage of rejects) {
      assert.throws(() => hub.publish('conversation.upsert', { conversation: { ...base, contextUsage } }), HelmxError)
    }
    assert.equal(hub.seq, 2)
  })
})

describe('integration: summary carries contextUsage and publishes events', () => {
  it('idle historical conversation after restart populates contextUsage in background without blocking detail', async (t) => {
    const dir = useTempDir(t, 'helmx-cu-idle-')
    const kernel = await openTestRuntime(t, { dir })
    kernel.__faux.setResponses([fauxAssistantMessage('history answer')])
    await kernel.conversations.submitInput(1, 'history issue')
    await kernel.conversations.waitForIdle(1)
    await waitFor(() => (usageOf(kernel)?.tokens ?? 0) > 0)
    await kernel.close()

    const reopened = await openTestRuntime(t, { dir })
    assert.ok((await reopened.conversations.getConversationDetail(1, { limit: 5 })).entries.length >= 1)
    await waitFor(() => (usageOf(reopened)?.tokens ?? 0) > 0, 10_000)
    const tokens = usageOf(reopened)!.tokens
    assert.equal(typeof tokens, 'number')
    assert.equal((await reopened.conversations.getConversationDetail(1, { limit: 5 })).contextUsage?.tokens, tokens)
  })

  it('compat gateway default model includes tokens while omitting unknown contextWindow', async (t) => {
    const compat: ProviderConfig = { id: 'gw-static', protocol: 'openai', baseUrl: 'http://127.0.0.1:9', models: ['static-model'], label: 'static', enabled: true }
    const kernel = await openTestRuntime(t, { model: 'gw-static/static-model', models: buildModels({ providers: [compat], apiKeys: () => ({}) }) })
    const recorded = recordUpserts(kernel, 1)
    t.onTestFinished(recorded.stop)
    const first = await kernel.conversations.getConversationDetail(1, { limit: 5 })
    assert.equal(first.model, 'gw-static/static-model')
    await waitFor(() => usageOf(kernel) !== undefined, 10_000)
    const detail = await kernel.conversations.getConversationDetail(1, { limit: 5 })
    assert.ok(detail.contextUsage && detail.contextUsage.contextWindow === undefined)
    if (first.contextUsage === undefined) await waitFor(() => recorded.frames.some((f) => f.contextUsage !== undefined), 5_000)
  })

  it('post-turn tokens matches measured anchor; usage-only upsert keeps stateChangeSeq; reset zeroes tokens', async (t) => {
    const kernel = await openTestRuntime(t)
    kernel.__faux.setResponses([fauxAssistantMessage('answer one')])
    const recorded = recordUpserts(kernel, 1)
    t.onTestFinished(recorded.stop)
    await kernel.conversations.submitInput(1, 'a question')
    await kernel.conversations.waitForIdle(1)
    await waitFor(() => (usageOf(kernel)?.tokens ?? 0) > 0)

    const usage = usageOf(kernel)!
    assert.ok(typeof usage.tokens === 'number' && usage.tokens > 0)
    assert.equal('response' in usage, false)
    assert.equal(usage.contextWindow, 128_000)
    assert.equal(usage.compacting, undefined)
    const withUsage = recorded.frames.filter((f) => f.contextUsage !== undefined)
    const settled = recorded.frames.find((f) => f.status === 'done' || f.status === 'idle')
    assert.ok(withUsage.length >= 1 && settled)
    assert.equal(withUsage.at(-1)!.stateChangeSeq, settled.stateChangeSeq)

    await kernel.conversations.resetConversation(1)
    await waitFor(() => usageOf(kernel)?.tokens === 0)
    assert.equal(usageOf(kernel)?.tokens, 0)
  })

  it('manual compaction streams compacting=true, sets tokens=null afterwards, and restores measured after next reply', async (t) => {
    const kernel = await openTestRuntime(t)
    await seedCompactable(kernel, '大规模')
    const gate = deferred<void>()
    t.onTestFinished(() => gate.resolve())
    kernel.__faux.setResponses([async () => { await gate.promise; return fauxAssistantMessage('history compacted into summary') }])
    const recorded = recordUpserts(kernel, 1)
    t.onTestFinished(recorded.stop)

    await kernel.conversations.compactConversation(1)
    await waitFor(() => usageOf(kernel)?.compacting === true, 20_000)
    await waitFor(() => recorded.frames.some((f) => f.contextUsage?.compacting === true))
    gate.resolve()

    await waitFor(() => usageOf(kernel) !== undefined && usageOf(kernel)?.compacting === undefined && usageOf(kernel)?.tokens === null, 20_000)
    assert.equal(usageOf(kernel)!.tokens, null)
    assert.ok((await kernel.conversations.getConversationDetail(1, { limit: 50 })).entries.some((e) => e.kind === 'pi.compaction'))

    kernel.__faux.setResponses([fauxAssistantMessage('new reply after compaction')])
    await kernel.conversations.submitInput(1, 'new issue after compaction')
    await kernel.conversations.waitForIdle(1)
    await waitFor(() => (usageOf(kernel)?.tokens ?? 0) > 0, 20_000)
    assert.notEqual(usageOf(kernel)!.tokens, null)
  })

  it('compaction failure emits exactly one redacted notification without repeating on subsequent turns', async (t) => {
    const kernel = await openTestRuntime(t)
    await seedCompactable(kernel, '失败场景')
    kernel.__faux.setResponses([fauxAssistantMessage('summary failed', { stopReason: 'error', errorMessage: 'faux summarization rejected' })])
    const recorded = recordCompactionFailureNotices(kernel, 1)
    t.onTestFinished(recorded.stop)

    await kernel.conversations.compactConversation(1)
    await waitFor(() => recorded.notices.length === 1, 20_000)
    assert.match(recorded.notices[0]!.body ?? '', /faux summarization rejected/)
    assert.match(recorded.notices[0]!.body ?? '', /manual/)

    kernel.__faux.setResponses([fauxAssistantMessage('normal answer after failure')])
    await kernel.conversations.submitInput(1, 'follow-up question')
    await kernel.conversations.waitForIdle(1)
    await waitFor(() => (usageOf(kernel)?.tokens ?? 0) > 0, 20_000)
    assert.equal(recorded.notices.length, 1)
  })

  it('first-turn multi-step run publishes measured tokens mid-run before settlement (never frozen at 0)', async (t) => {
    const kernel = await openTestRuntime(t)
    await kernel.conversations.getConversationDetail(1, { limit: 10 })
    await waitFor(() => usageOf(kernel)?.tokens === 0, 10_000)

    const secondStarted = deferred<void>()
    const secondGate = deferred<void>()
    t.onTestFinished(() => secondGate.resolve())
    kernel.__faux.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: 'printf ok' })], { stopReason: 'toolUse' }),
      async () => { secondStarted.resolve(); await secondGate.promise; return fauxAssistantMessage('final answer after tool call') },
    ])
    const recorded = recordUpserts(kernel, 1)
    t.onTestFinished(recorded.stop)

    await kernel.conversations.submitInput(1, 'run a tool and answer')
    await secondStarted.promise
    await waitFor(() => (usageOf(kernel)?.tokens ?? 0) > 0, 15_000)

    const mid = kernel.conversations.getConversation(1)
    assert.equal(mid.status, 'working')
    assert.equal(mid.completionSeq, 0)
    const midTokens = mid.contextUsage!.tokens as number
    assert.ok(midTokens > 0)
    assert.ok(recorded.frames.some((f) => f.status === 'working' && (f.contextUsage?.tokens ?? 0) > 0))

    secondGate.resolve()
    await kernel.conversations.waitForIdle(1)
    await waitFor(() => (usageOf(kernel)?.tokens ?? 0) >= midTokens, 15_000)
    assert.ok((usageOf(kernel)?.tokens ?? 0) >= midTokens)
  })
})
