import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, type ConversationTurnContextEvent } from '@helmx/protocol'
import { CONTEXT_RECEIPT_DOC, CONTEXT_RECEIPT_PLUGIN_ID, createContextReceiptPlugin, type ContextReceiptGetResult, type ContextReceiptHistoryResult } from '../src/context-receipt.js'
import { asAssistantEntryFact, asConversationTurnContextEvent } from '../src/context-receipt/contracts.js'
import { ContextReceiptTracker } from '../src/context-receipt/tracker.js'
import {
  computeBucketShares, formatCacheHitPercent, formatChars, formatCompactTokens, formatContextTokens, formatReceiptDurationMs,
  formatSignedTokenDelta, hasObservedCacheActivity, parseMeasuredUsage, parseReceiptHistoryResult, parseReceiptSessionDoc,
  resolveContextUsageDisplay, shortHash, sortSectionsForDisplay,
} from '../src/context-receipt/client/models.js'
import { CHANGE_REASON_COPY, CONTEXT_RECEIPT_COPY, OUTCOME_COPY, RESET_REASON_COPY, SECTION_DIFF_COPY } from '../src/context-receipt/client/copy.js'
import { openMinimalRuntime } from './helpers/plugin-test-env.js'

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u
const hex = (ch: string) => ch.repeat(64)
const makeEvent = (over: Partial<ConversationTurnContextEvent> = {}): ConversationTurnContextEvent => ({
  type: 'conversation.turn_context', conversationId: 1, taskId: 10, attempt: 1, model: 'faux/faux-1', at: 1_000,
  baseSystemChars: 100, baseSystemSha256: hex('a'),
  sections: [{ id: 'profile.system', chars: 80, sha256: hex('b') }, { id: 'profile.agents', chars: 40, sha256: hex('c') }],
  sectionsChars: 120, sectionsSha256: hex('d'), toolCount: 2, toolNames: ['read', 'bash'], toolsChars: 200, toolsSha256: hex('e'),
  prefixSha256: hex('f'), historyMessageCount: 1, historyChars: 40, historyEstimatedTokens: 10, totalEstimatedTokens: 115, ...over,
})
const makeUsage = (inputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, outputTokens: number) => {
  const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens
  return { inputTokens, cacheReadTokens, cacheWriteTokens, promptTokens, outputTokens, cacheHitRate: promptTokens > 0 ? Number((cacheReadTokens / promptTokens).toFixed(4)) : 0 }
}

describe('ContextReceiptTracker & boundary parsers', () => {
  test('tracks baseline/drift/reordering/resets, FIFO retry settlement, and refuses reset resurrection', () => {
    const t = new ContextReceiptTracker({ maxHistory: 3 })
    const r1 = t.observe(makeEvent({ at: 1000 })).latest
    assert.deepEqual([r1.seq, r1.baselineStatus, r1.resetReason, r1.prefixChanged, r1.changedReasons, r1.baseSystemEstimatedTokens, r1.sectionsEstimatedTokens, r1.toolsEstimatedTokens], [1, 'reset', 'initial', false, [], 25, 30, 50])

    const r2 = t.observe(makeEvent({ at: 2000, historyMessageCount: 3, historyChars: 120, historyEstimatedTokens: 30 })).latest
    assert.deepEqual([r2.seq, r2.baselineStatus, r2.prefixChanged, r2.changedReasons, r2.sections.every((s) => s.diff === 'unchanged')], [2, 'stable', false, [], true])

    const r3 = t.observe(makeEvent({ at: 3000, sections: [{ id: 'profile.system', chars: 80, sha256: hex('b') }, { id: 'memory.core', chars: 20, sha256: hex('1'), tone: 'warn' }, { id: 'profile.agents', chars: 40, sha256: hex('c') }], sectionsChars: 140, sectionsSha256: hex('2'), prefixSha256: hex('3') })).latest
    assert.deepEqual([r3.baselineStatus, r3.prefixChanged, r3.changedReasons, r3.warnCount, r3.sections.map((s) => s.diff)], ['drifted', true, ['sections_added'], 1, ['unchanged', 'added', 'unchanged']])

    const r4 = t.observe(makeEvent({ at: 4000, baseSystemChars: 108, baseSystemSha256: hex('5'), sections: [{ id: 'profile.agents', chars: 44, sha256: hex('4') }, { id: 'profile.system', chars: 80, sha256: hex('b') }], sectionsChars: 124, sectionsSha256: hex('6'), toolCount: 2, toolNames: ['read', 'write'], toolsChars: 210, toolsSha256: hex('7'), prefixSha256: hex('8') })).latest
    assert.deepEqual([r4.baselineStatus, r4.changedReasons, r4.removedSectionIds, r4.addedToolNames, r4.removedToolNames, r4.sections.map((s) => s.diff)], ['drifted', ['base_system', 'sections_changed', 'sections_removed', 'sections_reordered', 'tools_changed'], ['memory.core'], ['write'], ['bash'], ['changed', 'reordered']])

    const r5 = t.observe(makeEvent({ at: 5000, model: 'faux/faux-2', prefixSha256: hex('9') })).latest
    assert.deepEqual([r5.baselineStatus, r5.resetReason, r5.prefixChanged, r5.changedReasons, t.getHistory(1).totalStored, t.getHistory(1).receipts.map((r) => r.seq), t.getHistory(1, 2).receipts.map((r) => r.seq)], ['reset', 'model_changed', false, [], 3, [5, 4, 3], [5, 4]])

    assert.equal(t.markContextBoundary(1, { clearLatest: false }), false)
    const r6 = t.observe(makeEvent({ at: 6000, model: 'faux/faux-2', sectionsSha256: hex('a'), prefixSha256: hex('0') })).latest
    assert.deepEqual([r6.boundaryEpoch, r6.baselineStatus, r6.resetReason, r6.prefixChanged], [1, 'reset', 'context_boundary', false])
    assert.equal(t.markContextBoundary(1, { clearLatest: true }), true)
    assert.equal(t.getLatest(1).latest, null)
    const r7 = t.observe(makeEvent({ at: 7000, model: 'faux/faux-2' })).latest
    assert.deepEqual([r7.boundaryEpoch, r7.baselineStatus, r7.resetReason], [2, 'reset', 'context_boundary'])

    // FIFO assistant correlation & retry deltas
    const t2 = new ContextReceiptTracker({ maxHistory: 6 })
    const d1 = t2.observe(makeEvent({ taskId: 10, attempt: 1, totalEstimatedTokens: 1000 }))
    assert.deepEqual([d1.latest.outcome, d1.latest.estimatedTokensDelta], ['pending', undefined])
    const s1 = t2.observeAssistantEntry({ conversationId: 1, taskId: 10, outcome: 'ok', durationMs: 1200, measuredUsage: makeUsage(800, 200, 0, 120) })
    assert.deepEqual([s1?.latest.outcome, s1?.latest.durationMs, s1?.latest.measuredUsage?.cacheHitRate, s1?.latest.promptTokensDelta], ['ok', 1200, 0.2, undefined])
    assert.equal(t2.observe(makeEvent({ taskId: 20, attempt: 1, totalEstimatedTokens: 1450 })).latest.estimatedTokensDelta, 450)
    assert.equal(t2.observe(makeEvent({ taskId: 20, attempt: 2, totalEstimatedTokens: 1450 })).latest.estimatedTokensDelta, 0)
    const f1 = t2.observeAssistantEntry({ conversationId: 1, taskId: 20, outcome: 'error', durationMs: 8500, errorMessage: 'upstream 429' })
    const seq2 = t2.getHistory(1).receipts.find((r) => r.seq === 2)!
    assert.deepEqual([f1?.latest.seq, f1?.latest.outcome, seq2.outcome, seq2.durationMs, seq2.errorMessage, seq2.measuredUsage], [3, 'pending', 'error', 8500, 'upstream 429', undefined])
    const ok2 = t2.observeAssistantEntry({ conversationId: 1, taskId: 20, outcome: 'ok', durationMs: 2100, measuredUsage: makeUsage(100, 1300, 0, 80) })
    assert.deepEqual([ok2?.latest.seq, ok2?.latest.outcome, ok2?.latest.promptTokensDelta], [3, 'ok', 400])

    t2.observe(makeEvent({ taskId: 30, attempt: 1, model: 'faux/faux-2', totalEstimatedTokens: 1500 }))
    const ms = t2.observeAssistantEntry({ conversationId: 1, taskId: 30, outcome: 'ok', measuredUsage: makeUsage(1500, 0, 0, 50) })
    assert.deepEqual([ms?.latest.estimatedTokensDelta, ms?.latest.promptTokensDelta], [undefined, undefined])
    t2.markContextBoundary(1, { clearLatest: false })
    t2.observe(makeEvent({ taskId: 40, attempt: 1, model: 'faux/faux-2', totalEstimatedTokens: 900 }))
    assert.equal(t2.observeAssistantEntry({ conversationId: 1, taskId: 40, outcome: 'ok', measuredUsage: makeUsage(900, 0, 0, 30) })?.latest.promptTokensDelta, undefined)
    t2.observe(makeEvent({ taskId: 50, attempt: 1, model: 'faux/faux-2', totalEstimatedTokens: 950 }))
    assert.equal(t2.markContextBoundary(1, { clearLatest: true }), true)
    assert.deepEqual([t2.observeAssistantEntry({ conversationId: 1, taskId: 50, outcome: 'aborted', durationMs: 400 }), t2.getLatest(1).latest], [null, null])
  })

  test('boundary parsers validate shapes, preserve bounds, and redact errors', () => {
    const redact = (s: string) => s.replace(/sk-secret-[a-z0-9]+/g, '[REDACTED]')
    const wrap = (model: unknown[], over: Record<string, unknown> = {}) => ({ type: 'conversation.entry', conversationId: 5, entry: { id: 12, kind: 'pi.assistant', taskId: 88, model, ...over } })
    assert.deepEqual(asAssistantEntryFact(wrap([{ role: 'assistant', stopReason: 'stop', durationMs: 1540, usage: { input: 200, cacheRead: 1600, cacheWrite: 200, output: 95 } }]), redact), {
      conversationId: 5, taskId: 88, outcome: 'ok', durationMs: 1540, measuredUsage: { inputTokens: 200, cacheReadTokens: 1600, cacheWriteTokens: 200, promptTokens: 2000, outputTokens: 95, cacheHitRate: 0.8 },
    })
    for (const [u, p, r] of [[{ input: 500, output: 10 }, 500, 0], [{ input: 1, cacheRead: 40_000, output: 10 }, 40_001, 0.9999], [{ input: 99_999, cacheRead: 1, output: 10 }, 100_000, 0.0001], [{ input: 0, cacheRead: 40_000, output: 10 }, 40_000, 1]] as const) {
      const f = asAssistantEntryFact(wrap([{ role: 'assistant', stopReason: 'stop', usage: u }]))
      assert.deepEqual([f?.measuredUsage?.promptTokens, f?.measuredUsage?.cacheHitRate], [p, r])
    }
    const zero = asAssistantEntryFact(wrap([{ role: 'assistant', stopReason: 'stop', usage: { input: 0, output: 12 } }]))
    assert.deepEqual([zero?.outcome, zero?.measuredUsage], ['ok', undefined])
    const err = asAssistantEntryFact(wrap([{ role: 'assistant', stopReason: 'error', durationMs: 4200, usage: { input: 0, cacheRead: 0, output: 0 }, errorMessage: `HTTP 401\nusing token sk-secret-abc123 ${'x'.repeat(260)}` }]), redact)
    assert.ok(err?.outcome === 'error' && err.measuredUsage === undefined && err.durationMs === 4200 && err.errorMessage?.includes('[REDACTED]') && !err.errorMessage.includes('sk-secret-abc123') && err.errorMessage.length <= 240)
    assert.deepEqual([asAssistantEntryFact(wrap([{ role: 'assistant', stopReason: 'stop' }], { taskId: undefined })), asAssistantEntryFact(wrap([{ role: 'assistant' }], { kind: 'pi.tool-result' }))], [undefined, undefined])

    const valid = makeEvent()
    assert.deepEqual(asConversationTurnContextEvent(valid), valid)
    for (const bad of [null, { ...valid, type: 'other' }, { ...valid, prefixSha256: 'bad' }, { ...valid, toolCount: 99 }, { ...valid, sectionsChars: 999 }, { ...valid, sections: [{ id: 'x', chars: 120, sha256: hex('1'), tone: 'err' }] }, { ...valid, at: Number.NaN }]) {
      assert.equal(asConversationTurnContextEvent(bad), undefined)
    }
  })
})

describe('client pure helpers, zero-Emoji copy & minimal runtime lifecycle', () => {
  test('parses docs/history, sorts sections, formats tokens/usage/buckets, and enforces zero Emoji', () => {
    const tracker = new ContextReceiptTracker()
    const d1 = tracker.observe(makeEvent({ sections: [{ id: 'small.plain', chars: 10, sha256: hex('1') }, { id: 'large.plain', chars: 500, sha256: hex('2') }, { id: 'warn.tiny', chars: 5, sha256: hex('3'), tone: 'warn' }] }))
    const d2 = tracker.observe(makeEvent({ sections: [{ id: 'small.plain', chars: 10, sha256: hex('9') }, { id: 'large.plain', chars: 500, sha256: hex('2') }, { id: 'warn.tiny', chars: 5, sha256: hex('3'), tone: 'warn' }], sectionsSha256: hex('7'), prefixSha256: hex('8') }))
    assert.deepEqual([parseReceiptSessionDoc(d2)?.latest.seq, parseReceiptSessionDoc({ nope: true }), parseReceiptHistoryResult(tracker.getHistory(1))?.receipts.length, parseReceiptHistoryResult({ nope: true })], [2, null, 2, null])
    assert.deepEqual(sortSectionsForDisplay(d2.latest.sections).map((s) => s.id), ['warn.tiny', 'small.plain', 'large.plain'])
    for (const [n, e] of [[850, '850'], [14_200, '14.2k'], [125_400, '125k']] as const) assert.equal(formatCompactTokens(n), e)
    assert.equal(formatChars(2_000), '2k')
    for (const [r, e] of [[0, '0%'], [0.0001, '0.1%'], [0.924, '92.4%'], [0.996, '99.6%'], [0.9999, '99.9%'], [1, '100%']] as const) assert.equal(formatCacheHitPercent(r), e)
    assert.deepEqual([hasObservedCacheActivity([d1.latest]), hasObservedCacheActivity([{ ...d1.latest, measuredUsage: makeUsage(500, 0, 0, 10) }]), hasObservedCacheActivity([{ ...d1.latest, measuredUsage: makeUsage(200, 0, 300, 10) }])], [false, false, true])
    assert.deepEqual([formatSignedTokenDelta(0), formatSignedTokenDelta(3_100), formatSignedTokenDelta(-1_200), formatReceiptDurationMs(450), formatReceiptDurationMs(2_420), formatReceiptDurationMs(125_000), parseMeasuredUsage(makeUsage(100, 900, 0, 50))?.cacheHitRate, parseMeasuredUsage({ promptTokens: 0 }), shortHash(d1.latest.prefixSha256).length], ['0', '+3.1k', '\u22121.2k', '450ms', '2.4s', '2m 5s', 0.9, null, 8])

    for (const dict of [CONTEXT_RECEIPT_COPY, OUTCOME_COPY, RESET_REASON_COPY, CHANGE_REASON_COPY, SECTION_DIFF_COPY]) {
      for (const entry of Object.values(dict)) {
        if (typeof entry === 'string') assert.equal(EMOJI_RE.test(entry), false)
        else assert.ok((entry['en']?.length ?? 0) > 0 && (entry['zh-CN']?.length ?? 0) > 0 && !EMOJI_RE.test(entry['en']!) && !EMOJI_RE.test(entry['zh-CN']!))
      }
    }

    for (const [n, e] of [[0, '0'], [999, '999'], [1_000, '1.0k'], [9_999, '10.0k'], [10_000, '10k'], [999_999, '1000k'], [1_000_000, '1.0M'], [10_000_000, '10M']] as const) assert.equal(formatContextTokens(n), e)
    assert.deepEqual([resolveContextUsageDisplay(undefined, null, 'C…'), resolveContextUsageDisplay({ tokens: 0, contextWindow: 128_000 }, null, 'C…')], [null, null])
    assert.equal(resolveContextUsageDisplay({ tokens: 70_000, contextWindow: 100_000 }, null, 'C…')?.tone, 'default')
    const warn = resolveContextUsageDisplay({ tokens: 70_001, contextWindow: 100_000 }, null, 'C…')
    assert.deepEqual([warn?.text, warn?.tone], ['70.0%/100k', 'warn'])
    assert.equal(resolveContextUsageDisplay({ tokens: 90_000, contextWindow: 100_000 }, null, 'C…')?.tone, 'warn')
    const high = resolveContextUsageDisplay({ tokens: 90_001, contextWindow: 100_000 }, null, 'C…')
    assert.deepEqual([high?.tone, high?.windowLabel], ['high', '100k'])
    assert.deepEqual([resolveContextUsageDisplay({ tokens: null, contextWindow: 200_000 }, null, 'C…')?.text, resolveContextUsageDisplay({ tokens: null }, null, 'C…')?.text, resolveContextUsageDisplay({ tokens: 12_345 }, null, 'C…')?.text], ['?/200k', '?', '12k'])
    const cmp = resolveContextUsageDisplay({ tokens: 95_000, contextWindow: 100_000, compacting: true }, null, '精简中…')
    assert.deepEqual([cmp?.text, cmp?.isCompacting, cmp?.tone], ['精简中…', true, 'default'])

    const pend = new ContextReceiptTracker().observe(makeEvent({ baseSystemChars: 400, sectionsChars: 1200, toolsChars: 800, historyChars: 1600, historyEstimatedTokens: 400, totalEstimatedTokens: 8_400 })).latest
    const f1 = resolveContextUsageDisplay({ tokens: 0, contextWindow: 200_000 }, pend, 'C…')
    const f2 = resolveContextUsageDisplay(undefined, pend, 'C…')
    assert.deepEqual([f1?.text, f1?.isEstimatedFallback, f1?.tone, f2?.text, f2?.isEstimatedFallback], ['~4.2%/200k', true, 'default', '~8.4k', true])
    const shares = computeBucketShares({ ...pend, baseSystemEstimatedTokens: 1, sectionsEstimatedTokens: 33, toolsEstimatedTokens: 33, historyEstimatedTokens: 33 })
    assert.equal(shares.baseSystem + shares.sections + shares.tools + shares.history, 100)
    assert.deepEqual(computeBucketShares({ ...pend, baseSystemEstimatedTokens: 0, sectionsEstimatedTokens: 0, toolsEstimatedTokens: 0, historyEstimatedTokens: 0 }), { baseSystem: 0, sections: 0, tools: 0, history: 0 })
  })

  test('回执结算离开请求调用栈后仍复核原委托，拒绝后不发布后到的使用量', async t => {
    const { kernel, dataDir } = await openMinimalRuntime([createContextReceiptPlugin()], { t })
    const { id } = await kernel.conversations.createConversation({ title: 'Receipt' })
    const event = makeEvent({ conversationId: id })
    await kernel.plugins.withInvocation({ surface: 'run_action' }, 42, () => kernel.events.dispatchTransientTurnContext(event))
    const read = () => kernel.plugins.getPublicSessionDoc(CONTEXT_RECEIPT_PLUGIN_ID, CONTEXT_RECEIPT_DOC, id).value
    const initial = read()
    assert.equal((initial as ContextReceiptGetResult).latest?.outcome, 'pending')
    const dir = join(dataDir, 'resource-access')
    mkdirSync(dir)
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects: [{ id: 'agent:42', groups: [], grants: [] }] }))
    await kernel.events.dispatchInternalOnly('conversation.entry', {
      conversationId: id, entry: { id: 10, taskId: event.taskId, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', usage: { input: 42, output: 1 } }] },
    })
    assert.deepEqual(read(), initial)
    await kernel.events.dispatchTransientTurnContext(makeEvent({ conversationId: id, taskId: 11 }))
    const history = await kernel.plugins.invokeAction(CONTEXT_RECEIPT_PLUGIN_ID, 'history', { conversationId: id }) as ContextReceiptHistoryResult
    assert.deepEqual(history.receipts.map(record => record.taskId), [11])
  })

  test('supports minimal runtime get/history actions, validation, rewind/reset transitions, and deletion cleanup', async () => {
    const rt = await openMinimalRuntime([createContextReceiptPlugin({ maxHistory: 3 })])
    try {
      const conv = await rt.kernel.conversations.createConversation({ title: 'receipt unit' })
      const get = () => rt.kernel.plugins.invokeAction(CONTEXT_RECEIPT_PLUGIN_ID, 'get', { conversationId: conv.id }) as Promise<ContextReceiptGetResult>
      const init = await get()
      assert.deepEqual([init.conversationId, init.latest, init.historyCount], [conv.id, null, 0])
      await assert.rejects(() => rt.kernel.plugins.invokeAction(CONTEXT_RECEIPT_PLUGIN_ID, 'get', { conversationId: 999_999 }), (e: unknown) => e instanceof HelmxError && e.status === 404)
      await assert.rejects(() => rt.kernel.plugins.invokeAction(CONTEXT_RECEIPT_PLUGIN_ID, 'history', { conversationId: conv.id, limit: 4 }), (e: unknown) => e instanceof HelmxError && e.code === 'validation_error')

      rt.faux.setResponses(['t1', 't2', 't3', 't4'].map((s) => fauxAssistantMessage(s)))
      for (const m of ['one', 'two']) { await rt.kernel.conversations.submitInput(conv.id, m); await rt.kernel.conversations.waitForIdle(conv.id) }
      const a2 = await get()
      assert.deepEqual([a2.latest?.seq, a2.latest?.baselineStatus, a2.latest?.prefixChanged, a2.historyCount], [2, 'stable', false, 2])
      assert.deepEqual(((await rt.kernel.plugins.invokeAction(CONTEXT_RECEIPT_PLUGIN_ID, 'history', { conversationId: conv.id })) as ContextReceiptHistoryResult).receipts.map((r) => r.seq), [2, 1])

      await rt.kernel.events.dispatchInternalOnly('conversation.entry', { conversationId: conv.id, entry: { id: 901, kind: 'helmx.rewind' } })
      await rt.kernel.conversations.submitInput(conv.id, 'three'); await rt.kernel.conversations.waitForIdle(conv.id)
      const a3 = await get()
      assert.deepEqual([a3.latest?.seq, a3.latest?.baselineStatus, a3.latest?.resetReason, a3.latest?.prefixChanged], [3, 'reset', 'context_boundary', false])

      await rt.kernel.events.dispatchInternalOnly('conversation.entry', { conversationId: conv.id, entry: { id: 902, kind: 'pi.reset' } })
      assert.equal(rt.kernel.plugins.getPublicSessionDoc(CONTEXT_RECEIPT_PLUGIN_ID, CONTEXT_RECEIPT_DOC, conv.id).value, null)
      await rt.kernel.conversations.submitInput(conv.id, 'four'); await rt.kernel.conversations.waitForIdle(conv.id)
      const a4 = await get()
      assert.deepEqual([a4.latest?.seq, a4.latest?.resetReason, a4.historyCount], [4, 'context_boundary', 3])
    } finally { await rt.close() }
  })
})
