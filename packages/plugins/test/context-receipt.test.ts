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
import { asConversationTurnContextEvent } from '../src/context-receipt/contracts.js'
import { ContextReceiptTracker } from '../src/context-receipt/tracker.js'
import {
  formatChars,
  formatCompactTokens,
  parseReceiptHistoryResult,
  parseReceiptSessionDoc,
  shortHash,
  sortSectionsForDisplay,
} from '../src/context-receipt/client/models.js'
import {
  CHANGE_REASON_COPY,
  CONTEXT_RECEIPT_COPY,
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
    assert.equal(shortHash(doc.latest.prefixSha256).length, 8)

    for (const dict of [CONTEXT_RECEIPT_COPY, RESET_REASON_COPY, CHANGE_REASON_COPY, SECTION_DIFF_COPY]) {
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
