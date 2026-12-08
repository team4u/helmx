/**
 * builtin:context-receipt unit & minimal-runtime tests:
 * ContextReceiptTracker state machine, boundary parsers (asAssistantEntryFact, asConversationTurnContextEvent),
 * client pure helpers & zero-Emoji copy, and minimal KernelRuntime actions/lifecycle.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, type ConversationTurnContextEvent } from '@helmx/protocol'
import {
  CONTEXT_RECEIPT_DOC,
  CONTEXT_RECEIPT_PLUGIN_ID,
  createContextReceiptPlugin,
  type ContextReceiptGetResult,
  type ContextReceiptHistoryResult,
} from '../src/context-receipt.js'
import { asAssistantEntryFact, asConversationTurnContextEvent } from '../src/context-receipt/contracts.js'
import { ContextReceiptTracker } from '../src/context-receipt/tracker.js'
import {
  computeBucketShares,
  formatCacheHitPercent,
  formatChars,
  formatCompactTokens,
  formatContextTokens,
  formatReceiptDurationMs,
  formatSignedTokenDelta,
  hasObservedCacheActivity,
  parseMeasuredUsage,
  parseReceiptHistoryResult,
  parseReceiptSessionDoc,
  resolveContextUsageDisplay,
  shortHash,
  sortSectionsForDisplay,
} from '../src/context-receipt/client/models.js'
import {
  CHANGE_REASON_COPY,
  CONTEXT_RECEIPT_COPY,
  OUTCOME_COPY,
  RESET_REASON_COPY,
  SECTION_DIFF_COPY,
} from '../src/context-receipt/client/copy.js'
import { openMinimalRuntime } from './helpers/plugin-test-env.js'

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u
const hex = (ch: string) => ch.repeat(64)

function makeEvent(overrides: Partial<ConversationTurnContextEvent> = {}): ConversationTurnContextEvent {
  return {
    type: 'conversation.turn_context',
    conversationId: 1,
    taskId: 10,
    attempt: 1,
    model: 'faux/faux-1',
    at: 1_000,
    baseSystemChars: 100,
    baseSystemSha256: hex('a'),
    sections: [
      { id: 'profile.system', chars: 80, sha256: hex('b') },
      { id: 'profile.agents', chars: 40, sha256: hex('c') },
    ],
    sectionsChars: 120,
    sectionsSha256: hex('d'),
    toolCount: 2,
    toolNames: ['read', 'bash'],
    toolsChars: 200,
    toolsSha256: hex('e'),
    prefixSha256: hex('f'),
    historyMessageCount: 1,
    historyChars: 40,
    historyEstimatedTokens: 10,
    totalEstimatedTokens: 115,
    ...overrides,
  }
}

const makeUsage = (inputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, outputTokens: number) => {
  const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens
  return { inputTokens, cacheReadTokens, cacheWriteTokens, promptTokens, outputTokens, cacheHitRate: promptTokens > 0 ? Number((cacheReadTokens / promptTokens).toFixed(4)) : 0 }
}

describe('ContextReceiptTracker state machine', () => {
  test('tracks initial -> stable -> drift reasons -> relative reordering -> model & boundary resets', () => {
    const tracker = new ContextReceiptTracker({ maxHistory: 3 })

    // 1. Initial baseline
    const r1 = tracker.observe(makeEvent({ at: 1000 })).latest
    assert.equal(r1.seq, 1)
    assert.equal(r1.baselineStatus, 'reset')
    assert.equal(r1.resetReason, 'initial')
    assert.equal(r1.prefixChanged, false)
    assert.deepEqual(r1.changedReasons, [])
    assert.deepEqual([r1.baseSystemEstimatedTokens, r1.sectionsEstimatedTokens, r1.toolsEstimatedTokens], [25, 30, 50])

    // 2. Identical prefix -> stable
    const r2 = tracker.observe(makeEvent({ at: 2000, historyMessageCount: 3, historyChars: 120, historyEstimatedTokens: 30 })).latest
    assert.equal(r2.seq, 2)
    assert.equal(r2.baselineStatus, 'stable')
    assert.equal(r2.prefixChanged, false)
    assert.deepEqual(r2.changedReasons, [])
    assert.ok(r2.sections.every((s) => s.diff === 'unchanged'))

    // 3. Insert middle section -> sections_added only (no false sections_reordered)
    const r3 = tracker.observe(makeEvent({
      at: 3000,
      sections: [
        { id: 'profile.system', chars: 80, sha256: hex('b') },
        { id: 'memory.core', chars: 20, sha256: hex('1'), tone: 'warn' },
        { id: 'profile.agents', chars: 40, sha256: hex('c') },
      ],
      sectionsChars: 140,
      sectionsSha256: hex('2'),
      prefixSha256: hex('3'),
    })).latest
    assert.equal(r3.baselineStatus, 'drifted')
    assert.equal(r3.prefixChanged, true)
    assert.deepEqual(r3.changedReasons, ['sections_added'])
    assert.equal(r3.warnCount, 1)
    assert.deepEqual(r3.sections.map((s) => s.diff), ['unchanged', 'added', 'unchanged'])

    // 4. Reorder + remove + edit base_system + change tools
    const r4 = tracker.observe(makeEvent({
      at: 4000,
      baseSystemChars: 108,
      baseSystemSha256: hex('5'),
      sections: [{ id: 'profile.agents', chars: 44, sha256: hex('4') }, { id: 'profile.system', chars: 80, sha256: hex('b') }],
      sectionsChars: 124,
      sectionsSha256: hex('6'),
      toolCount: 2,
      toolNames: ['read', 'write'],
      toolsChars: 210,
      toolsSha256: hex('7'),
      prefixSha256: hex('8'),
    })).latest
    assert.equal(r4.baselineStatus, 'drifted')
    assert.deepEqual(r4.changedReasons, ['base_system', 'sections_changed', 'sections_removed', 'sections_reordered', 'tools_changed'])
    assert.deepEqual(r4.removedSectionIds, ['memory.core'])
    assert.deepEqual(r4.addedToolNames, ['write'])
    assert.deepEqual(r4.removedToolNames, ['bash'])
    assert.deepEqual(r4.sections.map((s) => s.diff), ['changed', 'reordered'])

    // 5. Model switch resets baseline + ring buffer bounded to maxHistory=3
    const r5 = tracker.observe(makeEvent({ at: 5000, model: 'faux/faux-2', prefixSha256: hex('9') })).latest
    assert.equal(r5.baselineStatus, 'reset')
    assert.equal(r5.resetReason, 'model_changed')
    assert.equal(r5.prefixChanged, false)
    assert.deepEqual(r5.changedReasons, [])
    assert.equal(tracker.getHistory(1).totalStored, 3)
    assert.deepEqual(tracker.getHistory(1).receipts.map((r) => r.seq), [5, 4, 3])
    assert.deepEqual(tracker.getHistory(1, 2).receipts.map((r) => r.seq), [5, 4])

    // 6. Compaction/rewind boundary (clearLatest: false) & reset boundary (clearLatest: true)
    assert.equal(tracker.markContextBoundary(1, { clearLatest: false }), false)
    const r6 = tracker.observe(makeEvent({ at: 6000, model: 'faux/faux-2', sectionsSha256: hex('a'), prefixSha256: hex('0') })).latest
    assert.equal(r6.boundaryEpoch, 1)
    assert.equal(r6.baselineStatus, 'reset')
    assert.equal(r6.resetReason, 'context_boundary')
    assert.equal(r6.prefixChanged, false)

    assert.equal(tracker.markContextBoundary(1, { clearLatest: true }), true)
    assert.equal(tracker.getLatest(1).latest, null)
    const r7 = tracker.observe(makeEvent({ at: 7000, model: 'faux/faux-2' })).latest
    assert.equal(r7.boundaryEpoch, 2)
    assert.equal(r7.baselineStatus, 'reset')
    assert.equal(r7.resetReason, 'context_boundary')
  })

  test('correlates settled pi.assistant entries in FIFO order, tracks prompt deltas across retries, and refuses reset resurrection', () => {
    const tracker = new ContextReceiptTracker({ maxHistory: 6 })

    const d1 = tracker.observe(makeEvent({ taskId: 10, attempt: 1, totalEstimatedTokens: 1000 }))
    assert.equal(d1.latest.outcome, 'pending')
    assert.equal(d1.latest.estimatedTokensDelta, undefined)

    const s1 = tracker.observeAssistantEntry({ conversationId: 1, taskId: 10, outcome: 'ok', durationMs: 1200, measuredUsage: makeUsage(800, 200, 0, 120) })
    assert.equal(s1?.latest.outcome, 'ok')
    assert.equal(s1?.latest.durationMs, 1200)
    assert.equal(s1?.latest.measuredUsage?.cacheHitRate, 0.2)
    assert.equal(s1?.latest.promptTokensDelta, undefined)

    // Retry pair: attempt 1 fails, attempt 2 succeeds (FIFO matching)
    assert.equal(tracker.observe(makeEvent({ taskId: 20, attempt: 1, totalEstimatedTokens: 1450 })).latest.estimatedTokensDelta, 450)
    assert.equal(tracker.observe(makeEvent({ taskId: 20, attempt: 2, totalEstimatedTokens: 1450 })).latest.estimatedTokensDelta, 0)

    const afterAttempt1Fail = tracker.observeAssistantEntry({ conversationId: 1, taskId: 20, outcome: 'error', durationMs: 8500, errorMessage: 'upstream 429' })
    assert.equal(afterAttempt1Fail?.latest.seq, 3)
    assert.equal(afterAttempt1Fail?.latest.outcome, 'pending')
    const seq2 = tracker.getHistory(1).receipts.find((r) => r.seq === 2)!
    assert.equal(seq2.outcome, 'error')
    assert.equal(seq2.durationMs, 8500)
    assert.equal(seq2.errorMessage, 'upstream 429')
    assert.equal(seq2.measuredUsage, undefined)

    const afterAttempt2Ok = tracker.observeAssistantEntry({ conversationId: 1, taskId: 20, outcome: 'ok', durationMs: 2100, measuredUsage: makeUsage(100, 1300, 0, 80) })
    assert.equal(afterAttempt2Ok?.latest.seq, 3)
    assert.equal(afterAttempt2Ok?.latest.outcome, 'ok')
    assert.equal(afterAttempt2Ok?.latest.promptTokensDelta, 400)

    // Model switch & context boundary block cross-epoch deltas
    tracker.observe(makeEvent({ taskId: 30, attempt: 1, model: 'faux/faux-2', totalEstimatedTokens: 1500 }))
    const afterModelSwitch = tracker.observeAssistantEntry({ conversationId: 1, taskId: 30, outcome: 'ok', measuredUsage: makeUsage(1500, 0, 0, 50) })
    assert.equal(afterModelSwitch?.latest.estimatedTokensDelta, undefined)
    assert.equal(afterModelSwitch?.latest.promptTokensDelta, undefined)

    tracker.markContextBoundary(1, { clearLatest: false })
    tracker.observe(makeEvent({ taskId: 40, attempt: 1, model: 'faux/faux-2', totalEstimatedTokens: 900 }))
    assert.equal(tracker.observeAssistantEntry({ conversationId: 1, taskId: 40, outcome: 'ok', measuredUsage: makeUsage(900, 0, 0, 30) })?.latest.promptTokensDelta, undefined)

    // Pending request followed by pi.reset -> late settlement returns null and never resurrects doc
    tracker.observe(makeEvent({ taskId: 50, attempt: 1, model: 'faux/faux-2', totalEstimatedTokens: 950 }))
    assert.equal(tracker.markContextBoundary(1, { clearLatest: true }), true)
    assert.equal(tracker.observeAssistantEntry({ conversationId: 1, taskId: 50, outcome: 'aborted', durationMs: 400 }), null)
    assert.equal(tracker.getLatest(1).latest, null)
  })
})

describe('boundary parsers (asAssistantEntryFact & asConversationTurnContextEvent)', () => {
  const redactSecret = (text: string) => text.replace(/sk-secret-[a-z0-9]+/g, '[REDACTED]')
  const wrapAssistant = (model: unknown[], entryOver: Record<string, unknown> = {}) => ({
    type: 'conversation.entry', conversationId: 5, entry: { id: '12', kind: 'pi.assistant', taskId: 88, model, ...entryOver },
  })

  test('asAssistantEntryFact normalizes usage, preserves strict bounds, redacts errors, and rejects invalid shapes', () => {
    assert.deepEqual(
      asAssistantEntryFact(wrapAssistant([{ role: 'assistant', stopReason: 'stop', durationMs: 1540, usage: { input: 200, cacheRead: 1600, cacheWrite: 200, output: 95 } }]), redactSecret),
      { conversationId: 5, taskId: 88, outcome: 'ok', durationMs: 1540, measuredUsage: { inputTokens: 200, cacheReadTokens: 1600, cacheWriteTokens: 200, promptTokens: 2000, outputTokens: 95, cacheHitRate: 0.8 } },
    )

    for (const [usage, expectedPrompt, expectedRate] of [
      [{ input: 500, output: 10 }, 500, 0],
      [{ input: 1, cacheRead: 40_000, output: 10 }, 40_001, 0.9999],
      [{ input: 99_999, cacheRead: 1, output: 10 }, 100_000, 0.0001],
      [{ input: 0, cacheRead: 40_000, output: 10 }, 40_000, 1],
    ] as const) {
      const fact = asAssistantEntryFact(wrapAssistant([{ role: 'assistant', stopReason: 'stop', usage }]))
      assert.equal(fact?.measuredUsage?.promptTokens, expectedPrompt)
      assert.equal(fact?.measuredUsage?.cacheHitRate, expectedRate)
    }

    const zeroPrompt = asAssistantEntryFact(wrapAssistant([{ role: 'assistant', stopReason: 'stop', usage: { input: 0, output: 12 } }]))
    assert.equal(zeroPrompt?.outcome, 'ok')
    assert.equal(zeroPrompt?.measuredUsage, undefined)

    const failed = asAssistantEntryFact(
      wrapAssistant([{ role: 'assistant', stopReason: 'error', durationMs: 4200, usage: { input: 0, cacheRead: 0, output: 0 }, errorMessage: `HTTP 401\nusing token sk-secret-abc123 ${'x'.repeat(260)}` }]),
      redactSecret,
    )
    assert.equal(failed?.outcome, 'error')
    assert.equal(failed?.measuredUsage, undefined)
    assert.equal(failed?.durationMs, 4200)
    assert.ok(failed?.errorMessage?.includes('[REDACTED]') && !failed.errorMessage.includes('sk-secret-abc123') && failed.errorMessage.length <= 240)

    assert.equal(asAssistantEntryFact(wrapAssistant([{ role: 'assistant', stopReason: 'stop' }], { taskId: undefined })), undefined)
    assert.equal(asAssistantEntryFact(wrapAssistant([{ role: 'assistant' }], { kind: 'pi.tool-result' })), undefined)
  })

  test('asConversationTurnContextEvent accepts valid payloads and rejects invalid shapes', () => {
    const valid = makeEvent()
    assert.deepEqual(asConversationTurnContextEvent(valid), valid)
    for (const invalid of [
      null,
      { ...valid, type: 'other' },
      { ...valid, prefixSha256: 'bad' },
      { ...valid, toolCount: 99 },
      { ...valid, sectionsChars: 999 },
      { ...valid, sections: [{ id: 'x', chars: 120, sha256: hex('1'), tone: 'err' }] },
      { ...valid, at: Number.NaN },
    ]) {
      assert.equal(asConversationTurnContextEvent(invalid), undefined)
    }
  })
})

describe('client pure helpers and zero Emoji copy', () => {
  test('parses docs/history safely, sorts warn & drifted sections first, formats values, and enforces zero Emoji', () => {
    const tracker = new ContextReceiptTracker()
    const doc = tracker.observe(makeEvent({
      sections: [{ id: 'small.plain', chars: 10, sha256: hex('1') }, { id: 'large.plain', chars: 500, sha256: hex('2') }, { id: 'warn.tiny', chars: 5, sha256: hex('3'), tone: 'warn' }],
    }))
    const doc2 = tracker.observe(makeEvent({
      sections: [{ id: 'small.plain', chars: 10, sha256: hex('9') }, { id: 'large.plain', chars: 500, sha256: hex('2') }, { id: 'warn.tiny', chars: 5, sha256: hex('3'), tone: 'warn' }],
      sectionsSha256: hex('7'),
      prefixSha256: hex('8'),
    }))

    assert.equal(parseReceiptSessionDoc(doc2)?.latest.seq, 2)
    assert.equal(parseReceiptSessionDoc({ nope: true }), null)
    assert.equal(parseReceiptHistoryResult(tracker.getHistory(1))?.receipts.length, 2)
    assert.equal(parseReceiptHistoryResult({ nope: true }), null)
    assert.deepEqual(sortSectionsForDisplay(doc2.latest.sections).map((s) => s.id), ['warn.tiny', 'small.plain', 'large.plain'])

    for (const [n, expected] of [[850, '850'], [14_200, '14.2k'], [125_400, '125k']] as const) assert.equal(formatCompactTokens(n), expected)
    assert.equal(formatChars(2_000), '2k')
    for (const [r, expected] of [[0, '0%'], [0.0001, '0.1%'], [0.924, '92.4%'], [0.996, '99.6%'], [0.9999, '99.9%'], [1, '100%']] as const) {
      assert.equal(formatCacheHitPercent(r), expected)
    }

    assert.equal(hasObservedCacheActivity([doc.latest]), false)
    assert.equal(hasObservedCacheActivity([{ ...doc.latest, measuredUsage: makeUsage(500, 0, 0, 10) }]), false)
    assert.equal(hasObservedCacheActivity([{ ...doc.latest, measuredUsage: makeUsage(200, 0, 300, 10) }]), true)

    assert.equal(formatSignedTokenDelta(0), '0')
    assert.equal(formatSignedTokenDelta(3_100), '+3.1k')
    assert.equal(formatSignedTokenDelta(-1_200), '\u22121.2k')
    assert.equal(formatReceiptDurationMs(450), '450ms')
    assert.equal(formatReceiptDurationMs(2_420), '2.4s')
    assert.equal(formatReceiptDurationMs(125_000), '2m 5s')
    assert.equal(parseMeasuredUsage(makeUsage(100, 900, 0, 50))?.cacheHitRate, 0.9)
    assert.equal(parseMeasuredUsage({ promptTokens: 0 }), null)
    assert.equal(shortHash(doc.latest.prefixSha256).length, 8)

    for (const dict of [CONTEXT_RECEIPT_COPY, OUTCOME_COPY, RESET_REASON_COPY, CHANGE_REASON_COPY, SECTION_DIFF_COPY]) {
      for (const entry of Object.values(dict)) {
        if (typeof entry === 'string') {
          assert.equal(EMOJI_RE.test(entry), false)
        } else {
          const en = entry['en'] ?? ''
          const zh = entry['zh-CN'] ?? ''
          assert.ok(en.length > 0 && zh.length > 0)
          assert.equal(EMOJI_RE.test(en) || EMOJI_RE.test(zh), false)
        }
      }
    }
  })

  test('formats pi-tier context tokens, resolves usage/compacting/first-turn fallbacks, and computes 100%-summed bucket shares', () => {
    for (const [n, expected] of [[0, '0'], [999, '999'], [1_000, '1.0k'], [9_999, '10.0k'], [10_000, '10k'], [999_999, '1000k'], [1_000_000, '1.0M'], [10_000_000, '10M']] as const) {
      assert.equal(formatContextTokens(n), expected)
    }

    assert.equal(resolveContextUsageDisplay(undefined, null, 'Compacting…'), null)
    assert.equal(resolveContextUsageDisplay({ tokens: 0, contextWindow: 128_000 }, null, 'Compacting…'), null)
    assert.equal(resolveContextUsageDisplay({ tokens: 70_000, contextWindow: 100_000 }, null, 'Compacting…')?.tone, 'default')
    const warn = resolveContextUsageDisplay({ tokens: 70_001, contextWindow: 100_000 }, null, 'Compacting…')
    assert.equal(warn?.text, '70.0%/100k')
    assert.equal(warn?.tone, 'warn')
    assert.equal(resolveContextUsageDisplay({ tokens: 90_000, contextWindow: 100_000 }, null, 'Compacting…')?.tone, 'warn')
    const high = resolveContextUsageDisplay({ tokens: 90_001, contextWindow: 100_000 }, null, 'Compacting…')
    assert.equal(high?.tone, 'high')
    assert.equal(high?.windowLabel, '100k')

    assert.equal(resolveContextUsageDisplay({ tokens: null, contextWindow: 200_000 }, null, 'Compacting…')?.text, '?/200k')
    assert.equal(resolveContextUsageDisplay({ tokens: null }, null, 'Compacting…')?.text, '?')
    assert.equal(resolveContextUsageDisplay({ tokens: 12_345 }, null, 'Compacting…')?.text, '12k')

    const compacting = resolveContextUsageDisplay({ tokens: 95_000, contextWindow: 100_000, compacting: true }, null, '精简中…')
    assert.deepEqual([compacting?.text, compacting?.isCompacting, compacting?.tone], ['精简中…', true, 'default'])

    const pendingDoc = new ContextReceiptTracker().observe(makeEvent({
      baseSystemChars: 400, sectionsChars: 1200, toolsChars: 800, historyChars: 1600, historyEstimatedTokens: 400, totalEstimatedTokens: 8_400,
    })).latest
    const firstTurnKnownWin = resolveContextUsageDisplay({ tokens: 0, contextWindow: 200_000 }, pendingDoc, 'Compacting…')
    assert.deepEqual([firstTurnKnownWin?.text, firstTurnKnownWin?.isEstimatedFallback, firstTurnKnownWin?.tone], ['~4.2%/200k', true, 'default'])
    const firstTurnNoWin = resolveContextUsageDisplay(undefined, pendingDoc, 'Compacting…')
    assert.deepEqual([firstTurnNoWin?.text, firstTurnNoWin?.isEstimatedFallback], ['~8.4k', true])

    const shares = computeBucketShares({ ...pendingDoc, baseSystemEstimatedTokens: 1, sectionsEstimatedTokens: 33, toolsEstimatedTokens: 33, historyEstimatedTokens: 33 })
    assert.equal(shares.baseSystem + shares.sections + shares.tools + shares.history, 100)
    assert.deepEqual(
      computeBucketShares({ ...pendingDoc, baseSystemEstimatedTokens: 0, sectionsEstimatedTokens: 0, toolsEstimatedTokens: 0, historyEstimatedTokens: 0 }),
      { baseSystem: 0, sections: 0, tools: 0, history: 0 },
    )
  })
})

describe('builtin:context-receipt minimal runtime actions and lifecycle', () => {
  test('supports get/history actions, input validation, rewind/reset transitions, and deletion cleanup', async () => {
    const rt = await openMinimalRuntime([createContextReceiptPlugin({ maxHistory: 3 })])
    try {
      const conv = await rt.kernel.conversations.createConversation({ title: 'receipt unit' })
      const get = () => rt.kernel.plugins.invokeAction(CONTEXT_RECEIPT_PLUGIN_ID, 'get', { conversationId: conv.id }) as Promise<ContextReceiptGetResult>

      const initial = await get()
      assert.deepEqual([initial.conversationId, initial.latest, initial.historyCount], [conv.id, null, 0])

      await assert.rejects(() => rt.kernel.plugins.invokeAction(CONTEXT_RECEIPT_PLUGIN_ID, 'get', { conversationId: 999_999 }), (e: unknown) => e instanceof HelmxError && e.status === 404)
      await assert.rejects(() => rt.kernel.plugins.invokeAction(CONTEXT_RECEIPT_PLUGIN_ID, 'history', { conversationId: conv.id, limit: 4 }), (e: unknown) => e instanceof HelmxError && e.code === 'validation_error')

      rt.faux.setResponses(['turn 1', 'turn 2', 'turn 3', 'turn 4'].map((t) => fauxAssistantMessage(t)))
      for (const msg of ['one', 'two']) {
        await rt.kernel.conversations.submitInput(conv.id, msg)
        await rt.kernel.conversations.waitForIdle(conv.id)
      }

      const afterTwo = await get()
      assert.deepEqual([afterTwo.latest?.seq, afterTwo.latest?.baselineStatus, afterTwo.latest?.prefixChanged, afterTwo.historyCount], [2, 'stable', false, 2])
      const hist = (await rt.kernel.plugins.invokeAction(CONTEXT_RECEIPT_PLUGIN_ID, 'history', { conversationId: conv.id })) as ContextReceiptHistoryResult
      assert.deepEqual(hist.receipts.map((r) => r.seq), [2, 1])

      await rt.kernel.events.dispatchInternalOnly('conversation.entry', { conversationId: conv.id, entry: { id: '901', kind: 'helmx.rewind' } })
      await rt.kernel.conversations.submitInput(conv.id, 'three')
      await rt.kernel.conversations.waitForIdle(conv.id)
      const afterRewind = await get()
      assert.deepEqual([afterRewind.latest?.seq, afterRewind.latest?.baselineStatus, afterRewind.latest?.resetReason, afterRewind.latest?.prefixChanged], [3, 'reset', 'context_boundary', false])

      await rt.kernel.events.dispatchInternalOnly('conversation.entry', { conversationId: conv.id, entry: { id: '902', kind: 'pi.reset' } })
      assert.equal(rt.kernel.plugins.getPublicSessionDoc(CONTEXT_RECEIPT_PLUGIN_ID, CONTEXT_RECEIPT_DOC, conv.id).value, null)

      await rt.kernel.conversations.submitInput(conv.id, 'four')
      await rt.kernel.conversations.waitForIdle(conv.id)
      const afterResetTurn = await get()
      assert.deepEqual([afterResetTurn.latest?.seq, afterResetTurn.latest?.resetReason, afterResetTurn.historyCount], [4, 'context_boundary', 3])
    } finally {
      await rt.close()
    }
  })
})
