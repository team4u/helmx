/**
 * builtin:context-receipt unit & minimal-runtime tests:
 * - ContextReceiptTracker state machine (initial baseline, stable repeat, drifted reasons,
 *   relative section ordering, removed sections, tool diffs, model change reset,
 *   compaction/rewind/reset boundary reset, bounded FIFO ring buffer);
 * - asConversationTurnContextEvent boundary parser;
 * - Self-contained client helpers (models.ts & copy.ts, zero Emoji);
 * - Minimal KernelRuntime plugin actions (`get`, `history`), validation, and cleanup.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, type ConversationTurnContextEvent, type ConversationTurnContextSection } from '@helmx/protocol'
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

const TIMEOUT = { timeout: 60_000 } as const
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

function hex(ch: string): string {
  return ch.repeat(64)
}

function makeEvent(
  overrides: Partial<ConversationTurnContextEvent> = {},
): ConversationTurnContextEvent {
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

describe('ContextReceiptTracker state machine', TIMEOUT, () => {
  test('tracks initial -> stable -> drift reasons -> relative reordering -> model & boundary resets', TIMEOUT, () => {
    const tracker = new ContextReceiptTracker({ maxHistory: 3 })

    // 1. Initial baseline
    const r1 = tracker.observe(makeEvent({ at: 1000 })).latest
    assert.equal(r1.seq, 1)
    assert.equal(r1.baselineStatus, 'reset')
    assert.equal(r1.resetReason, 'initial')
    assert.equal(r1.prefixChanged, false)
    assert.deepEqual(r1.changedReasons, [])
    assert.equal(r1.baseSystemEstimatedTokens, 25)
    assert.equal(r1.sectionsEstimatedTokens, 30)
    assert.equal(r1.toolsEstimatedTokens, 50)

    // 2. Identical prefix -> stable
    const r2 = tracker.observe(
      makeEvent({ at: 2000, historyMessageCount: 3, historyChars: 120, historyEstimatedTokens: 30 }),
    ).latest
    assert.equal(r2.seq, 2)
    assert.equal(r2.baselineStatus, 'stable')
    assert.equal(r2.prefixChanged, false)
    assert.deepEqual(r2.changedReasons, [])
    assert.ok(r2.sections.every((s) => s.diff === 'unchanged'))

    // 3. Insert new middle section [A, X, B] -> sections_added only (no false sections_reordered!)
    const middleSections: ConversationTurnContextSection[] = [
      { id: 'profile.system', chars: 80, sha256: hex('b') },
      { id: 'memory.core', chars: 20, sha256: hex('1'), tone: 'warn' },
      { id: 'profile.agents', chars: 40, sha256: hex('c') },
    ]
    const r3 = tracker.observe(
      makeEvent({
        at: 3000,
        sections: middleSections,
        sectionsChars: 140,
        sectionsSha256: hex('2'),
        prefixSha256: hex('3'),
      }),
    ).latest
    assert.equal(r3.baselineStatus, 'drifted')
    assert.equal(r3.prefixChanged, true)
    assert.deepEqual(r3.changedReasons, ['sections_added'])
    assert.equal(r3.warnCount, 1)
    assert.equal(r3.sections[0]!.diff, 'unchanged')
    assert.equal(r3.sections[1]!.diff, 'added')
    assert.equal(r3.sections[2]!.diff, 'unchanged')

    // 4. Reorder surviving sections + remove memory.core + edit base_system + change tools
    const reorderedSections: ConversationTurnContextSection[] = [
      { id: 'profile.agents', chars: 44, sha256: hex('4') },
      { id: 'profile.system', chars: 80, sha256: hex('b') },
    ]
    const r4 = tracker.observe(
      makeEvent({
        at: 4000,
        baseSystemChars: 108,
        baseSystemSha256: hex('5'),
        sections: reorderedSections,
        sectionsChars: 124,
        sectionsSha256: hex('6'),
        toolCount: 2,
        toolNames: ['read', 'write'],
        toolsChars: 210,
        toolsSha256: hex('7'),
        prefixSha256: hex('8'),
      }),
    ).latest
    assert.equal(r4.baselineStatus, 'drifted')
    assert.deepEqual(r4.changedReasons, [
      'base_system',
      'sections_changed',
      'sections_removed',
      'sections_reordered',
      'tools_changed',
    ])
    assert.deepEqual(r4.removedSectionIds, ['memory.core'])
    assert.deepEqual(r4.addedToolNames, ['write'])
    assert.deepEqual(r4.removedToolNames, ['bash'])
    assert.equal(r4.sections[0]!.diff, 'changed')
    assert.equal(r4.sections[1]!.diff, 'reordered')

    // 5. Model switch -> baseline reset (NO false drift warning even though prefixSha256 changed)
    const r5 = tracker.observe(
      makeEvent({
        at: 5000,
        model: 'faux/faux-2',
        prefixSha256: hex('9'),
      }),
    ).latest
    assert.equal(r5.baselineStatus, 'reset')
    assert.equal(r5.resetReason, 'model_changed')
    assert.equal(r5.prefixChanged, false)
    assert.deepEqual(r5.changedReasons, [])

    // Ring buffer evicted oldest 2 of 5 entries (maxHistory = 3) -> seq [5, 4, 3]
    const histAll = tracker.getHistory(1)
    assert.equal(histAll.totalStored, 3)
    assert.deepEqual(
      histAll.receipts.map((r) => r.seq),
      [5, 4, 3],
    )
    const histTwo = tracker.getHistory(1, 2)
    assert.deepEqual(
      histTwo.receipts.map((r) => r.seq),
      [5, 4],
    )

    // 6. Compaction / rewind boundary increments epoch without clearing last, and suppresses false drift
    assert.equal(tracker.markContextBoundary(1, { clearLatest: false }), false)
    const r6 = tracker.observe(
      makeEvent({
        at: 6000,
        model: 'faux/faux-2',
        sectionsSha256: hex('a'),
        prefixSha256: hex('0'),
      }),
    ).latest
    assert.equal(r6.boundaryEpoch, 1)
    assert.equal(r6.baselineStatus, 'reset')
    assert.equal(r6.resetReason, 'context_boundary')
    assert.equal(r6.prefixChanged, false)

    // 7. Reset boundary (clearLatest: true) clears latest immediately and marks next request context_boundary
    assert.equal(tracker.markContextBoundary(1, { clearLatest: true }), true)
    assert.equal(tracker.getLatest(1).latest, null)
    const r7 = tracker.observe(makeEvent({ at: 7000, model: 'faux/faux-2' })).latest
    assert.equal(r7.boundaryEpoch, 2)
    assert.equal(r7.baselineStatus, 'reset')
    assert.equal(r7.resetReason, 'context_boundary')
    assert.equal(r7.prefixChanged, false)
  })

  test('correlates settled pi.assistant entries in FIFO order, tracks prompt deltas across retries, and refuses reset resurrection', TIMEOUT, () => {
    const tracker = new ContextReceiptTracker({ maxHistory: 6 })

    // Req 1: initial baseline -> pending, no estimatedTokensDelta
    const d1 = tracker.observe(makeEvent({ taskId: 10, attempt: 1, totalEstimatedTokens: 1000 }))
    assert.equal(d1.latest.outcome, 'pending')
    assert.equal(d1.latest.estimatedTokensDelta, undefined)

    const s1 = tracker.observeAssistantEntry({
      conversationId: 1,
      taskId: 10,
      outcome: 'ok',
      durationMs: 1200,
      measuredUsage: {
        inputTokens: 800,
        cacheReadTokens: 200,
        cacheWriteTokens: 0,
        promptTokens: 1000,
        outputTokens: 120,
        cacheHitRate: 0.2,
      },
    })
    assert.equal(s1?.latest.outcome, 'ok')
    assert.equal(s1?.latest.durationMs, 1200)
    assert.equal(s1?.latest.measuredUsage?.cacheHitRate, 0.2)
    assert.equal(s1?.latest.promptTokensDelta, undefined)

    // Req 2 (same taskId retry pair): attempt 1 fails, attempt 2 succeeds (FIFO matching!)
    const d2Attempt1 = tracker.observe(makeEvent({ taskId: 20, attempt: 1, totalEstimatedTokens: 1450 }))
    assert.equal(d2Attempt1.latest.seq, 2)
    assert.equal(d2Attempt1.latest.estimatedTokensDelta, 450)
    const d2Retry = tracker.observe(makeEvent({ taskId: 20, attempt: 2, totalEstimatedTokens: 1450 }))
    assert.equal(d2Retry.latest.seq, 3)
    assert.equal(d2Retry.latest.estimatedTokensDelta, 0)

    // First assistant settlement with taskId=20 fails -> settles seq=2 (earliest pending!), NOT seq=3!
    const afterAttempt1Fail = tracker.observeAssistantEntry({
      conversationId: 1,
      taskId: 20,
      outcome: 'error',
      durationMs: 8500,
      errorMessage: 'upstream 429',
    })
    assert.ok(afterAttempt1Fail !== null)
    // latest is still seq=3 (pending)!
    assert.equal(afterAttempt1Fail.latest.seq, 3)
    assert.equal(afterAttempt1Fail.latest.outcome, 'pending')

    const histMid = tracker.getHistory(1).receipts
    const seq2Record = histMid.find((r) => r.seq === 2)!
    assert.equal(seq2Record.outcome, 'error')
    assert.equal(seq2Record.durationMs, 8500)
    assert.equal(seq2Record.errorMessage, 'upstream 429')
    assert.equal(seq2Record.measuredUsage, undefined)

    // Second assistant settlement with taskId=20 succeeds -> settles seq=3, compares promptTokensDelta against seq=1 (skipping failed seq=2)
    const afterAttempt2Ok = tracker.observeAssistantEntry({
      conversationId: 1,
      taskId: 20,
      outcome: 'ok',
      durationMs: 2100,
      measuredUsage: {
        inputTokens: 100,
        cacheReadTokens: 1300,
        cacheWriteTokens: 0,
        promptTokens: 1400,
        outputTokens: 80,
        cacheHitRate: 0.9286,
      },
    })
    assert.equal(afterAttempt2Ok?.latest.seq, 3)
    assert.equal(afterAttempt2Ok?.latest.outcome, 'ok')
    assert.equal(afterAttempt2Ok?.latest.durationMs, 2100)
    assert.equal(afterAttempt2Ok?.latest.promptTokensDelta, 400, 'compares against last ok receipt seq=1 (1400 - 1000)')

    // Model switch resets baseline: next settled ok receipt must NOT compare promptTokensDelta across models
    tracker.observe(makeEvent({ taskId: 30, attempt: 1, model: 'faux/faux-2', totalEstimatedTokens: 1500 }))
    const afterModelSwitch = tracker.observeAssistantEntry({
      conversationId: 1,
      taskId: 30,
      outcome: 'ok',
      measuredUsage: {
        inputTokens: 1500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        promptTokens: 1500,
        outputTokens: 50,
        cacheHitRate: 0,
      },
    })
    assert.equal(afterModelSwitch?.latest.estimatedTokensDelta, undefined)
    assert.equal(afterModelSwitch?.latest.promptTokensDelta, undefined)

    // Context boundary without clearLatest still blocks cross-epoch promptTokensDelta
    tracker.markContextBoundary(1, { clearLatest: false })
    tracker.observe(makeEvent({ taskId: 40, attempt: 1, model: 'faux/faux-2', totalEstimatedTokens: 900 }))
    const afterBoundary = tracker.observeAssistantEntry({
      conversationId: 1,
      taskId: 40,
      outcome: 'ok',
      measuredUsage: {
        inputTokens: 900,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        promptTokens: 900,
        outputTokens: 30,
        cacheHitRate: 0,
      },
    })
    assert.equal(afterBoundary?.latest.promptTokensDelta, undefined)

    // Pending request followed by pi.reset (clearLatest: true): late assistant settlement settles history only and returns null (never resurrects doc)
    tracker.observe(makeEvent({ taskId: 50, attempt: 1, model: 'faux/faux-2', totalEstimatedTokens: 950 }))
    assert.equal(tracker.markContextBoundary(1, { clearLatest: true }), true)
    const lateDoc = tracker.observeAssistantEntry({
      conversationId: 1,
      taskId: 50,
      outcome: 'aborted',
      durationMs: 400,
    })
    assert.equal(lateDoc, null)
    assert.equal(tracker.getLatest(1).latest, null)
  })
})

describe('asAssistantEntryFact boundary parser', TIMEOUT, () => {
  const redactSecret = (text: string): string => text.replace(/sk-secret-[a-z0-9]+/g, '[REDACTED]')

  test('extracts normalized usage, omits 0-prompt/failed usage, redacts errors, and requires taskId', TIMEOUT, () => {
    const okPayload = {
      type: 'conversation.entry',
      conversationId: 5,
      entry: {
        id: '12',
        kind: 'pi.assistant',
        taskId: 88,
        model: [
          {
            role: 'assistant',
            stopReason: 'stop',
            durationMs: 1540,
            usage: { input: 200, cacheRead: 1600, cacheWrite: 200, output: 95 },
          },
        ],
      },
    }
    const okFact = asAssistantEntryFact(okPayload, redactSecret)
    assert.deepEqual(okFact, {
      conversationId: 5,
      taskId: 88,
      outcome: 'ok',
      durationMs: 1540,
      measuredUsage: {
        inputTokens: 200,
        cacheReadTokens: 1600,
        cacheWriteTokens: 200,
        promptTokens: 2000,
        outputTokens: 95,
        cacheHitRate: 0.8,
      },
    })

    // Missing cacheRead/cacheWrite default to 0 cleanly
    const simpleUsage = asAssistantEntryFact({
      ...okPayload,
      entry: {
        ...okPayload.entry,
        model: [{ role: 'assistant', stopReason: 'stop', usage: { input: 500, output: 10 } }],
      },
    })
    assert.equal(simpleUsage?.measuredUsage?.promptTokens, 500)
    assert.equal(simpleUsage?.measuredUsage?.cacheHitRate, 0)

    // Partial hit near 1 or near 0 preserves strict bounds (never fakes 1 or 0)
    const highPartial = asAssistantEntryFact({
      ...okPayload,
      entry: {
        ...okPayload.entry,
        model: [{ role: 'assistant', stopReason: 'stop', usage: { input: 1, cacheRead: 40_000, output: 10 } }],
      },
    })
    assert.equal(highPartial?.measuredUsage?.cacheHitRate, 0.9999)

    const tinyPartial = asAssistantEntryFact({
      ...okPayload,
      entry: {
        ...okPayload.entry,
        model: [{ role: 'assistant', stopReason: 'stop', usage: { input: 99_999, cacheRead: 1, output: 10 } }],
      },
    })
    assert.equal(tinyPartial?.measuredUsage?.cacheHitRate, 0.0001)

    const fullHit = asAssistantEntryFact({
      ...okPayload,
      entry: {
        ...okPayload.entry,
        model: [{ role: 'assistant', stopReason: 'stop', usage: { input: 0, cacheRead: 40_000, output: 10 } }],
      },
    })
    assert.equal(fullHit?.measuredUsage?.cacheHitRate, 1)

    // promptTokens === 0 must NOT synthesize 0% measuredUsage
    const zeroPrompt = asAssistantEntryFact({
      ...okPayload,
      entry: {
        ...okPayload.entry,
        model: [{ role: 'assistant', stopReason: 'stop', usage: { input: 0, output: 12 } }],
      },
    })
    assert.equal(zeroPrompt?.outcome, 'ok')
    assert.equal(zeroPrompt?.measuredUsage, undefined)

    // Failed attempts drop measuredUsage and redact + collapse + bound errorMessage
    const failedFact = asAssistantEntryFact(
      {
        ...okPayload,
        entry: {
          ...okPayload.entry,
          model: [
            {
              role: 'assistant',
              stopReason: 'error',
              durationMs: 4200,
              usage: { input: 0, cacheRead: 0, output: 0 },
              errorMessage: `HTTP 401\nusing token sk-secret-abc123 ${'x'.repeat(260)}`,
            },
          ],
        },
      },
      redactSecret,
    )
    assert.equal(failedFact?.outcome, 'error')
    assert.equal(failedFact?.measuredUsage, undefined)
    assert.equal(failedFact?.durationMs, 4200)
    assert.ok(failedFact?.errorMessage?.includes('[REDACTED]'))
    assert.equal(failedFact?.errorMessage?.includes('sk-secret-abc123'), false)
    assert.ok((failedFact?.errorMessage?.length ?? 0) <= 240)

    // Missing taskId or invalid kind rejected
    assert.equal(
      asAssistantEntryFact({
        ...okPayload,
        entry: { id: '12', kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop' }] },
      }),
      undefined,
    )
    assert.equal(
      asAssistantEntryFact({
        ...okPayload,
        entry: { id: '12', kind: 'pi.tool-result', taskId: 88, model: [{ role: 'assistant' }] },
      }),
      undefined,
    )
  })
})

describe('asConversationTurnContextEvent boundary parser', TIMEOUT, () => {
  test('accepts valid payloads and rejects invalid shapes', TIMEOUT, () => {
    const valid = makeEvent()
    assert.deepEqual(asConversationTurnContextEvent(valid), valid)
    assert.equal(asConversationTurnContextEvent(null), undefined)
    assert.equal(asConversationTurnContextEvent({ ...valid, type: 'other' }), undefined)
    assert.equal(asConversationTurnContextEvent({ ...valid, prefixSha256: 'bad' }), undefined)
    assert.equal(asConversationTurnContextEvent({ ...valid, toolCount: 99 }), undefined)
    assert.equal(asConversationTurnContextEvent({ ...valid, sectionsChars: 999 }), undefined)
    assert.equal(
      asConversationTurnContextEvent({
        ...valid,
        sections: [{ id: 'x', chars: 120, sha256: hex('1'), tone: 'err' }],
      }),
      undefined,
    )
    assert.equal(asConversationTurnContextEvent({ ...valid, at: Number.NaN }), undefined)
  })
})

describe('client pure helpers and zero Emoji copy', TIMEOUT, () => {
  test('parses docs/history safely, sorts warn & drifted sections first, and enforces zero Emoji', TIMEOUT, () => {
    const tracker = new ContextReceiptTracker()
    const doc = tracker.observe(
      makeEvent({
        sections: [
          { id: 'small.plain', chars: 10, sha256: hex('1') },
          { id: 'large.plain', chars: 500, sha256: hex('2') },
          { id: 'warn.tiny', chars: 5, sha256: hex('3'), tone: 'warn' },
        ],
      }),
    )
    const doc2 = tracker.observe(
      makeEvent({
        sections: [
          { id: 'small.plain', chars: 10, sha256: hex('9') },
          { id: 'large.plain', chars: 500, sha256: hex('2') },
          { id: 'warn.tiny', chars: 5, sha256: hex('3'), tone: 'warn' },
        ],
        sectionsSha256: hex('7'),
        prefixSha256: hex('8'),
      }),
    )

    assert.equal(parseReceiptSessionDoc(doc2)?.latest.seq, 2)
    assert.equal(parseReceiptSessionDoc({ nope: true }), null)
    assert.equal(parseReceiptHistoryResult(tracker.getHistory(1))?.receipts.length, 2)
    assert.equal(parseReceiptHistoryResult({ nope: true }), null)

    const sorted = sortSectionsForDisplay(doc2.latest.sections)
    assert.deepEqual(
      sorted.map((s) => s.id),
      ['warn.tiny', 'small.plain', 'large.plain'],
    )
    assert.equal(formatCompactTokens(850), '850')
    assert.equal(formatCompactTokens(14_200), '14.2k')
    assert.equal(formatCompactTokens(125_400), '125k')
    assert.equal(formatChars(2_000), '2k')
    assert.equal(formatCacheHitPercent(0), '0%')
    assert.equal(formatCacheHitPercent(0.0001), '0.1%')
    assert.equal(formatCacheHitPercent(0.924), '92.4%')
    assert.equal(formatCacheHitPercent(0.996), '99.6%')
    assert.equal(formatCacheHitPercent(0.9999), '99.9%')
    assert.equal(formatCacheHitPercent(1), '100%')

    assert.equal(hasObservedCacheActivity([doc.latest]), false)
    assert.equal(
      hasObservedCacheActivity([
        {
          ...doc.latest,
          measuredUsage: {
            inputTokens: 500,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            promptTokens: 500,
            outputTokens: 10,
            cacheHitRate: 0,
          },
        },
      ]),
      false,
    )
    assert.equal(
      hasObservedCacheActivity([
        {
          ...doc.latest,
          measuredUsage: {
            inputTokens: 200,
            cacheReadTokens: 0,
            cacheWriteTokens: 300,
            promptTokens: 500,
            outputTokens: 10,
            cacheHitRate: 0,
          },
        },
      ]),
      true,
    )
    assert.equal(formatSignedTokenDelta(0), '0')
    assert.equal(formatSignedTokenDelta(3_100), '+3.1k')
    assert.equal(formatSignedTokenDelta(-1_200), '\u22121.2k')
    assert.equal(formatReceiptDurationMs(450), '450ms')
    assert.equal(formatReceiptDurationMs(2_420), '2.4s')
    assert.equal(formatReceiptDurationMs(125_000), '2m 5s')
    assert.equal(
      parseMeasuredUsage({
        inputTokens: 100,
        cacheReadTokens: 900,
        cacheWriteTokens: 0,
        promptTokens: 1000,
        outputTokens: 50,
        cacheHitRate: 0.9,
      })?.cacheHitRate,
      0.9,
    )
    assert.equal(parseMeasuredUsage({ promptTokens: 0 }), null)
    assert.equal(shortHash(doc.latest.prefixSha256).length, 8)

    for (const dict of [
      CONTEXT_RECEIPT_COPY,
      OUTCOME_COPY,
      RESET_REASON_COPY,
      CHANGE_REASON_COPY,
      SECTION_DIFF_COPY,
    ]) {
      for (const entry of Object.values(dict)) {
        if (typeof entry === 'string') {
          assert.equal(EMOJI_RE.test(entry), false)
        } else {
          assert.ok(typeof entry['en'] === 'string' && entry['en'].length > 0)
          assert.ok(typeof entry['zh-CN'] === 'string' && entry['zh-CN'].length > 0)
          assert.equal(EMOJI_RE.test(entry['en']), false)
          assert.equal(EMOJI_RE.test(entry['zh-CN']), false)
        }
      }
    }
  })

  test('formats pi-tier context tokens, resolves usage/compacting/first-turn fallbacks, and computes 100%-summed bucket shares', TIMEOUT, () => {
    assert.equal(formatContextTokens(0), '0')
    assert.equal(formatContextTokens(999), '999')
    assert.equal(formatContextTokens(1_000), '1.0k')
    assert.equal(formatContextTokens(9_999), '10.0k')
    assert.equal(formatContextTokens(10_000), '10k')
    assert.equal(formatContextTokens(999_999), '1000k')
    assert.equal(formatContextTokens(1_000_000), '1.0M')
    assert.equal(formatContextTokens(10_000_000), '10M')

    // Empty usage + no doc -> null
    assert.equal(resolveContextUsageDisplay(undefined, null, 'Compacting…'), null)
    assert.equal(resolveContextUsageDisplay({ tokens: 0, contextWindow: 128_000 }, null, 'Compacting…'), null)

    // Strict >70 / >90 boundaries
    assert.equal(resolveContextUsageDisplay({ tokens: 70_000, contextWindow: 100_000 }, null, 'Compacting…')?.tone, 'default')
    const warn = resolveContextUsageDisplay({ tokens: 70_001, contextWindow: 100_000 }, null, 'Compacting…')
    assert.equal(warn?.text, '70.0%/100k')
    assert.equal(warn?.tone, 'warn')
    assert.equal(resolveContextUsageDisplay({ tokens: 90_000, contextWindow: 100_000 }, null, 'Compacting…')?.tone, 'warn')
    const high = resolveContextUsageDisplay({ tokens: 90_001, contextWindow: 100_000 }, null, 'Compacting…')
    assert.equal(high?.tone, 'high')
    assert.equal(high?.windowLabel, '100k')

    // tokens=null after compaction & unknown window
    assert.equal(resolveContextUsageDisplay({ tokens: null, contextWindow: 200_000 }, null, 'Compacting…')?.text, '?/200k')
    assert.equal(resolveContextUsageDisplay({ tokens: null }, null, 'Compacting…')?.text, '?')
    const noWin = resolveContextUsageDisplay({ tokens: 12_345 }, null, 'Compacting…')
    assert.equal(noWin?.text, '12k')
    assert.equal(noWin?.tone, 'default')

    // Compacting takes precedence over all counts and clears alert tone
    const compacting = resolveContextUsageDisplay({ tokens: 95_000, contextWindow: 100_000, compacting: true }, null, '精简中…')
    assert.equal(compacting?.text, '精简中…')
    assert.equal(compacting?.isCompacting, true)
    assert.equal(compacting?.tone, 'default')

    // First-turn in-flight fallback when usage is undefined or tokens=0 but receipt doc exists
    const tracker = new ContextReceiptTracker()
    const pendingDoc = tracker.observe(
      makeEvent({
        baseSystemChars: 400,
        sectionsChars: 1200,
        toolsChars: 800,
        historyChars: 1600,
        historyEstimatedTokens: 400,
        totalEstimatedTokens: 8_400,
      }),
    ).latest
    const firstTurnKnownWin = resolveContextUsageDisplay({ tokens: 0, contextWindow: 200_000 }, pendingDoc, 'Compacting…')
    assert.equal(firstTurnKnownWin?.text, '~4.2%/200k')
    assert.equal(firstTurnKnownWin?.isEstimatedFallback, true)
    assert.equal(firstTurnKnownWin?.tone, 'default')
    const firstTurnNoWin = resolveContextUsageDisplay(undefined, pendingDoc, 'Compacting…')
    assert.equal(firstTurnNoWin?.text, '~8.4k')
    assert.equal(firstTurnNoWin?.isEstimatedFallback, true)

    // Largest-remainder bucket share percentages sum to exactly 100%
    const shares = computeBucketShares({
      ...pendingDoc,
      baseSystemEstimatedTokens: 1,
      sectionsEstimatedTokens: 33,
      toolsEstimatedTokens: 33,
      historyEstimatedTokens: 33,
    })
    assert.equal(shares.baseSystem + shares.sections + shares.tools + shares.history, 100)
    assert.deepEqual(computeBucketShares({
      ...pendingDoc,
      baseSystemEstimatedTokens: 0,
      sectionsEstimatedTokens: 0,
      toolsEstimatedTokens: 0,
      historyEstimatedTokens: 0,
    }), { baseSystem: 0, sections: 0, tools: 0, history: 0 })
  })
})

describe('builtin:context-receipt minimal runtime actions and lifecycle', TIMEOUT, () => {
  test('supports get/history actions, input validation, rewind/reset transitions, and deletion cleanup', TIMEOUT, async () => {
    const rt = await openMinimalRuntime([createContextReceiptPlugin({ maxHistory: 3 })])
    try {
      const conv = await rt.kernel.conversations.createConversation({ title: 'receipt unit' })

      const initial = (await rt.kernel.plugins.invokeAction(
        CONTEXT_RECEIPT_PLUGIN_ID,
        'get',
        { conversationId: conv.id },
      )) as ContextReceiptGetResult
      assert.equal(initial.conversationId, conv.id)
      assert.equal(initial.latest, null)
      assert.equal(initial.historyCount, 0)

      await assert.rejects(
        () =>
          rt.kernel.plugins.invokeAction(CONTEXT_RECEIPT_PLUGIN_ID, 'get', {
            conversationId: 999_999,
          }),
        (err: unknown) => err instanceof HelmxError && err.status === 404,
      )
      await assert.rejects(
        () =>
          rt.kernel.plugins.invokeAction(CONTEXT_RECEIPT_PLUGIN_ID, 'history', {
            conversationId: conv.id,
            limit: 4,
          }),
        (err: unknown) => err instanceof HelmxError && err.code === 'validation_error',
      )

      rt.faux.setResponses([
        fauxAssistantMessage('turn 1'),
        fauxAssistantMessage('turn 2'),
        fauxAssistantMessage('turn 3'),
        fauxAssistantMessage('turn 4'),
      ])
      await rt.kernel.conversations.submitInput(conv.id, 'one')
      await rt.kernel.conversations.waitForIdle(conv.id)
      await rt.kernel.conversations.submitInput(conv.id, 'two')
      await rt.kernel.conversations.waitForIdle(conv.id)

      const afterTwo = (await rt.kernel.plugins.invokeAction(
        CONTEXT_RECEIPT_PLUGIN_ID,
        'get',
        { conversationId: conv.id },
      )) as ContextReceiptGetResult
      assert.equal(afterTwo.latest?.seq, 2)
      assert.equal(afterTwo.latest?.baselineStatus, 'stable')
      assert.equal(afterTwo.latest?.prefixChanged, false)
      assert.equal(afterTwo.historyCount, 2)

      const hist = (await rt.kernel.plugins.invokeAction(
        CONTEXT_RECEIPT_PLUGIN_ID,
        'history',
        { conversationId: conv.id },
      )) as ContextReceiptHistoryResult
      assert.deepEqual(
        hist.receipts.map((r) => r.seq),
        [2, 1],
      )

      // Context boundary via helmx.rewind event marks turn 3 as context_boundary
      await rt.kernel.events.dispatchInternalOnly('conversation.entry', {
        conversationId: conv.id,
        entry: { id: '901', kind: 'helmx.rewind' },
      })
      await rt.kernel.conversations.submitInput(conv.id, 'three')
      await rt.kernel.conversations.waitForIdle(conv.id)
      const afterRewind = (await rt.kernel.plugins.invokeAction(
        CONTEXT_RECEIPT_PLUGIN_ID,
        'get',
        { conversationId: conv.id },
      )) as ContextReceiptGetResult
      assert.equal(afterRewind.latest?.seq, 3)
      assert.equal(afterRewind.latest?.baselineStatus, 'reset')
      assert.equal(afterRewind.latest?.resetReason, 'context_boundary')
      assert.equal(afterRewind.latest?.prefixChanged, false)

      // Reset marker clears doc to null
      await rt.kernel.events.dispatchInternalOnly('conversation.entry', {
        conversationId: conv.id,
        entry: { id: '902', kind: 'pi.reset' },
      })
      const pubAfterReset = rt.kernel.plugins.getPublicSessionDoc(
        CONTEXT_RECEIPT_PLUGIN_ID,
        CONTEXT_RECEIPT_DOC,
        conv.id,
      )
      assert.equal(pubAfterReset.value, null)

      await rt.kernel.conversations.submitInput(conv.id, 'four')
      await rt.kernel.conversations.waitForIdle(conv.id)
      const afterResetTurn = (await rt.kernel.plugins.invokeAction(
        CONTEXT_RECEIPT_PLUGIN_ID,
        'get',
        { conversationId: conv.id },
      )) as ContextReceiptGetResult
      assert.equal(afterResetTurn.latest?.seq, 4)
      assert.equal(afterResetTurn.latest?.resetReason, 'context_boundary')
      assert.equal(afterResetTurn.historyCount, 3, 'bounded to maxHistory=3')
    } finally {
      await rt.close()
    }
  })
})
