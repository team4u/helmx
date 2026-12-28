/**
 * builtin:context-receipt compiled client TSX interactive DOM & contract tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ComposerStatusSlotProps, ConversationSummary, PluginClientContext as PluginClientContextType } from '@helmx/protocol'
import { CONTEXT_RECEIPT_DETAIL_SLOT } from '../../plugins/src/context-receipt/detail-slot.js'
import type { RecordItem } from '../../plugins/src/privacy/client/types.js'
import {
  CONTEXT_RECEIPT_DOC, CONTEXT_RECEIPT_PLUGIN_ID,
  type ContextReceiptHistoryResult, type ContextReceiptRecord, type ContextReceiptSessionDoc,
} from '../../plugins/src/context-receipt/contracts.js'
import { parseReceiptHistoryResult, parseReceiptRecord } from '../../plugins/src/context-receipt/client/models.js'
import { createSessionDocHost } from './helpers/plugin-session-doc.js'
import { importBuiltinClientModule } from './helpers/builtin-clients.js'
import { actClick, ensureHappyDom, mustQuery, resetHappyDom } from './helpers/dom-harness.js'
import { makeConversation, makePlugin, makeSpyHost } from './helpers/fixtures.js'
import { getByRole, queryByRole } from './helpers/dom-interactions.js'
import { seedPluginClientModule } from '../src/lib/plugin-client.js'

ensureHappyDom()

const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

const rawModule = await importBuiltinClientModule(CONTEXT_RECEIPT_PLUGIN_ID)
const ContextReceiptPill = rawModule.ContextReceiptPill as (props: ComposerStatusSlotProps) => React.ReactElement | null

const hex = (ch: string) => ch.repeat(64)
const makeConv = (id: number, contextUsage?: ConversationSummary['contextUsage'], extra: Partial<ConversationSummary> = {}) =>
  makeConversation(id, { title: `Conv #${id}`, cwd: '/repo', model: 'openai/gpt-5', completionSeq: 0, createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000, ...(contextUsage !== undefined ? { contextUsage } : {}), ...extra })

const makeReceipt = (overrides: Partial<ContextReceiptRecord> = {}): ContextReceiptRecord => ({
  seq: 1, conversationId: 10, taskId: 100, attempt: 1, model: 'openai/gpt-5', boundaryEpoch: 0, at: 1_700_000_000_000, outcome: 'ok',
  baseSystemChars: 400, baseSystemEstimatedTokens: 100, baseSystemSha256: hex('a'),
  sections: [
    { id: 'profile.system', chars: 1200, estimatedTokens: 300, sha256: hex('b'), diff: 'unchanged' },
    { id: 'profile.assets-missing', chars: 80, estimatedTokens: 20, sha256: hex('c'), diff: 'unchanged', tone: 'warn' },
  ],
  sectionsChars: 1280, sectionsEstimatedTokens: 320, sectionsSha256: hex('d'),
  toolCount: 2, toolNames: ['read', 'bash'], toolsChars: 800, toolsEstimatedTokens: 200, toolsSha256: hex('e'),
  prefixSha256: hex('1'), historyMessageCount: 3, historyChars: 1600, historyEstimatedTokens: 400, totalEstimatedTokens: 1020,
  baselineStatus: 'stable', prefixChanged: false, changedReasons: [], removedSectionIds: [], addedToolNames: [], removedToolNames: [], warnCount: 1,
  ...overrides,
})

function createSessionDocHarness(initialValue?: ContextReceiptSessionDoc | null) {
  const harness = createSessionDocHost(CONTEXT_RECEIPT_PLUGIN_ID, CONTEXT_RECEIPT_DOC)
  if (initialValue !== undefined) harness.setDocValue(10, initialValue)
  return harness
}

const makeCtx = (opts: { locale?: 'en' | 'zh-CN'; onHistory?: (input: unknown) => Promise<unknown> } = {}) =>
  makeSpyHost({
    pluginId: CONTEXT_RECEIPT_PLUGIN_ID, conversationId: 10, theme: 'dark', locale: opts.locale ?? 'en',
    callAction: async (_id, input) => opts.onHistory ? opts.onHistory(input) : ({ conversationId: 10, receipts: [], totalStored: 0 } satisfies ContextReceiptHistoryResult),
  })

/** The pill always shows its textual reading; `tone` is the capacity tone class, `ariaPattern` the accessible name (also used as the tooltip). */
const assertReadingPill = (trigger: HTMLButtonElement, text: string, tone: '' | 'warn' | 'err', ariaPattern?: RegExp): void => {
  assert.equal(trigger.textContent, text)
  for (const cls of ['warn', 'err']) assert.equal(trigger.classList.contains(`helmx-toolbar-pill--${cls}`), cls === tone)
  assert.equal(trigger.getAttribute('title'), trigger.getAttribute('aria-label'))
  if (ariaPattern) assert.match(trigger.getAttribute('aria-label') ?? '', ariaPattern)
}

async function withReceiptPill(
  opts: { harness: ReturnType<typeof createSessionDocHarness>; ctx: PluginClientContextType; conversation?: ConversationSummary },
  fn: (api: { container: HTMLElement; rerenderConv: (c?: ConversationSummary) => Promise<void>; pill: () => HTMLButtonElement | null }) => Promise<void> | void,
) {
  const wrap = (conversation?: ConversationSummary) => e(ContextReceiptPill, { conversation })
  await opts.harness.withRoot(opts.ctx, wrap(opts.conversation), ({ container, rerender }) =>
    fn({ container, rerenderConv: (c) => rerender(wrap(c)), pill: () => container.querySelector<HTMLButtonElement>('button.context-receipt-trigger') }),
  )
}

test('receipt decoding keeps optional metadata tolerance and rejects incomplete history', () => {
  const raw = {
    ...makeReceipt(), seq: 1.5, changedReasons: ['future_reason'], resetReason: 'future_reset',
    sections: [{ id: 'section', chars: 0.5, estimatedTokens: 0, sha256: 'test', diff: 'added', tone: 'future_tone' }],
  }
  const parsed = parseReceiptRecord(raw)!
  assert.deepEqual([parsed.seq, parsed.changedReasons, parsed.resetReason], [1.5, ['future_reason'], undefined])
  assert.deepEqual(parsed.sections, [{ id: 'section', chars: 0.5, estimatedTokens: 0, sha256: 'test', diff: 'added' }])
  assert.equal(parseReceiptRecord({ ...raw, sections: [{ ...raw.sections[0], diff: 'future_diff' }] }), null)
  assert.equal(parseReceiptHistoryResult({ conversationId: 10, totalStored: 2, receipts: [raw, { ...raw, outcome: 'future_outcome' }] }), null)
})

describe('context-receipt-client-interactions', () => {
  afterEach(resetHappyDom)

  test('Fast Refresh export invariant, standby/empty null render, and cold-open neutral pill + EmptyState Popover', async () => {
    assert.deepEqual(Object.keys(rawModule).filter((k) => k !== '__helmxClientCss'), ['ContextReceiptPill'])
    const ctx = makeCtx({ locale: 'en' })
    const harness = createSessionDocHarness(null)

    await withReceiptPill({ harness, ctx, conversation: undefined }, async ({ container, rerenderConv, pill }) => {
      assert.equal(container.innerHTML, '')
      await rerenderConv(makeConv(10))
      assert.equal(container.innerHTML, '')
      await rerenderConv(makeConv(10, { tokens: 0, contextWindow: 200_000 }))
      assert.equal(container.innerHTML, '')

      await rerenderConv(makeConv(10, { tokens: 75_000, contextWindow: 200_000 }))
      const trigger = pill()!
      // Ordinary occupancy shows the textual reading (also on the accessible name / tooltip) with no tone and no issue dot.
      assertReadingPill(trigger, '37.5%/200k', '', /^Context 37\.5%\/200k$/)
      assert.ok(!trigger.querySelector('svg') && trigger.querySelector('[data-context-receipt-dot="true"]') === null)

      await actClick(trigger)
      const popover = mustQuery(document.body, '.context-receipt-popover')
      const popText = popover.textContent ?? ''
      assert.ok(/75k \/ 200k \(37\.5%\)/.test(popText) && /No request receipt yet/.test(popText) && popover.querySelector('.empty-state-compact') && !EMOJI_RE.test(popText))
    })
  })

  test('separates capacity tones (>70% warn, >90% err) from drift/warn dot, suppresses dot while compacting, and auto-surfaces anomalies', async () => {
    const drifted = makeReceipt({
      seq: 2, baselineStatus: 'drifted', prefixChanged: true, changedReasons: ['sections_changed', 'tools_changed'],
      removedSectionIds: ['old.rule'], addedToolNames: ['notes_save'], removedToolNames: ['update_steps'],
      sections: [
        { id: 'z.unchanged', chars: 2000, estimatedTokens: 500, sha256: hex('b'), diff: 'unchanged' },
        { id: 'a.drifted', chars: 120, estimatedTokens: 30, sha256: hex('c'), diff: 'changed' },
        { id: 'b.warn', chars: 40, estimatedTokens: 10, sha256: hex('d'), diff: 'unchanged', tone: 'warn' },
      ],
      baseSystemEstimatedTokens: 100, sectionsEstimatedTokens: 540, toolsEstimatedTokens: 200, historyEstimatedTokens: 400, warnCount: 1, totalEstimatedTokens: 1240,
      measuredUsage: { inputTokens: 1_400, cacheReadTokens: 16_800, cacheWriteTokens: 0, promptTokens: 18_200, outputTokens: 612, cacheHitRate: 0.923 },
    })
    const harness = createSessionDocHarness({ latest: drifted, historyCount: 1 })
    const ctx = makeCtx({ locale: 'en' })

    await withReceiptPill({ harness, ctx, conversation: makeConv(10, { tokens: 18_200, contextWindow: 200_000 }) }, async ({ pill, rerenderConv }) => {
      // A drift / warn / failed receipt keeps the textual reading plus the dot even at low occupancy.
      const lowPill = pill()!
      assertReadingPill(lowPill, '9.1%/200k', '')
      assert.ok(lowPill.querySelector('[data-context-receipt-dot="true"]') && !EMOJI_RE.test(lowPill.getAttribute('aria-label') ?? ''))

      await actClick(lowPill)
      const popover = mustQuery(document.body, '.context-receipt-popover')
      const popText = popover.textContent ?? ''
      for (const pat of [/Current window/, /18k \/ 200k \(9\.1%\)/, /Cache prefix drifted/, /Section text changed/, /Tools changed/, /old\.rule/, /notes_save/, /update_steps/, /Cache hit\s*92\.3%/]) {
        assert.match(popText, pat)
      }
      const legend = popover.querySelector('.context-receipt-composition-legend')?.textContent ?? ''
      assert.ok(/System \d+%/.test(legend) && /History \d+%/.test(legend) && ctx.actionCalls.length === 0)
      assert.deepEqual([...popover.querySelectorAll('.context-receipt-section-id')].map((n) => n.textContent), ['b.warn', 'a.drifted'])
      assert.equal(popover.querySelectorAll('.context-receipt-tool-chip').length, 0)

      const toggleBtn = mustQuery<HTMLButtonElement>(popover, '.context-receipt-details button')
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
      await actClick(toggleBtn)
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')
      assert.deepEqual([...popover.querySelectorAll('.context-receipt-section-id')].map((n) => n.textContent), ['b.warn', 'a.drifted', 'z.unchanged'])
      assert.deepEqual([...popover.querySelectorAll('.context-receipt-tool-chip')].map((n) => n.textContent), ['read', 'bash'])

      await actClick(mustQuery(popover, '.context-receipt-popover-header button'))
      assert.ok(document.body.querySelector('.context-receipt-popover') === null)

      await rerenderConv(makeConv(10, { tokens: 75_100, contextWindow: 100_000 }))
      assertReadingPill(pill()!, '75.1%/100k', 'warn')

      await rerenderConv(makeConv(10, { tokens: 92_000, contextWindow: 100_000 }))
      assertReadingPill(pill()!, '92.0%/100k', 'err')

      await rerenderConv(makeConv(10, { tokens: null, contextWindow: 100_000, compacting: true }))
      const cp = pill()!
      assertReadingPill(cp, 'Compacting…', '')
      assert.ok(!cp.querySelector('svg') && !cp.querySelector('[data-context-receipt-dot="true"]'))

      // Unknown usage after compaction with a clean receipt is honest but not an alarm: `?/100k` with no tone.
      await act(async () => harness.setDocValue(10, { latest: makeReceipt({ seq: 3, warnCount: 0 }), historyCount: 1 }))
      await rerenderConv(makeConv(10, { tokens: null, contextWindow: 100_000 }))
      assertReadingPill(pill()!, '?/100k', '', /^Context \?\/100k, request #3$/)

      // Back to ordinary occupancy: the popover still carries the full reading.
      await rerenderConv(makeConv(10, { tokens: 12_000, contextWindow: 100_000 }))
      assertReadingPill(pill()!, '12.0%/100k', '', /^Context 12\.0%\/100k, request #3$/)
      await actClick(pill()!)
      assert.match(mustQuery(document.body, '.context-receipt-popover').textContent ?? '', /12k \/ 100k \(12\.0%\)/)
    })
  })

  test('loads history on open when historyCount > 1, switches requests, supports zh-CN, and surfaces errors honestly', async () => {
    const r1 = makeReceipt({ seq: 1, model: 'faux/faux-1', baselineStatus: 'reset', resetReason: 'initial', warnCount: 0, sections: [{ id: 'profile.system', chars: 400, estimatedTokens: 100, sha256: hex('1'), diff: 'unchanged' }], sectionsChars: 400, sectionsEstimatedTokens: 100, totalEstimatedTokens: 500 })
    const r2 = makeReceipt({ seq: 2, model: 'faux/faux-2', baselineStatus: 'reset', resetReason: 'model_changed', warnCount: 0, sections: [{ id: 'profile.system', chars: 600, estimatedTokens: 150, sha256: hex('2'), diff: 'unchanged' }], sectionsChars: 600, sectionsEstimatedTokens: 150, totalEstimatedTokens: 750 })
    const harness = createSessionDocHarness({ latest: r2, historyCount: 2 })
    let shouldFail = false
    const ctx = makeCtx({
      locale: 'zh-CN',
      onHistory: async () => {
        if (shouldFail) throw new Error('history backend offline')
        return { conversationId: 10, receipts: [r2, r1], totalStored: 2 } satisfies ContextReceiptHistoryResult
      },
    })

    await withReceiptPill({ harness, ctx, conversation: makeConv(10, { tokens: 12_000, contextWindow: 100_000 }) }, async ({ pill, rerenderConv }) => {
      const trigger = pill()!
      assertReadingPill(trigger, '12.0%/100k', '', /^上下文 12\.0%\/100k，第 2 次请求$/)
      await actClick(trigger)
      assert.equal(ctx.actionCalls[0]?.actionId, 'history')

      const popover = mustQuery(document.body, '.context-receipt-popover')
      assert.ok(/当前窗口/.test(popover.textContent ?? '') && /因切换模型重置对比基线/.test(popover.textContent ?? '') && !EMOJI_RE.test(popover.textContent ?? ''))

      const histBtns = [...popover.querySelectorAll<HTMLButtonElement>('.context-receipt-history button')]
      assert.deepEqual([histBtns.length, histBtns[0]!.getAttribute('aria-pressed')], [2, 'true'])
      await actClick(histBtns[1]!)
      assert.equal(histBtns[1]!.getAttribute('aria-pressed'), 'true')
      assert.ok(/当前会话首次记录的模型请求/.test(popover.textContent ?? '') && /~500/.test(popover.textContent ?? ''))

      await actClick(mustQuery(popover, '.context-receipt-popover-header button'))
      shouldFail = true
      await actClick(trigger)
      assert.match(mustQuery(document.body, '.context-receipt-error[role="alert"]').textContent ?? '', /history backend offline/)

      // A new conversation must never fetch history just because the previous popover was open.
      await rerenderConv(makeConv(11, { tokens: 5_000, contextWindow: 100_000 }))
      assert.ok(document.body.querySelector('.context-receipt-popover') === null)
      assert.deepEqual(ctx.actionCalls, Array(2).fill({ actionId: 'history', input: { conversationId: 10, limit: 10 } }))
    })
  })

  test('renders privacy matches through the generic detail slot for the selected task attempt', async () => {
    const pluginId = 'builtin:privacy'
    const moduleRef = 'index.tsx'
    seedPluginClientModule(pluginId, moduleRef, await importBuiltinClientModule(pluginId, moduleRef))
    const r1 = makeReceipt({ seq: 1, taskId: 100, attempt: 1 })
    const r2 = makeReceipt({ seq: 2, taskId: 100, attempt: 2, outcome: 'pending' })
    const r3 = makeReceipt({ seq: 3, taskId: 101, attempt: 1 })
    const harness = createSessionDocHost(CONTEXT_RECEIPT_PLUGIN_ID, CONTEXT_RECEIPT_DOC, {}, {
      plugins: [makePlugin({ id: pluginId, clientHashes: { [moduleRef]: 'seeded' } })],
      uiContributions: [{
        pluginId, surface: 'plugin.slot', spec: {
          id: 'privacy-receipt', target: CONTEXT_RECEIPT_DETAIL_SLOT, client: { module: moduleRef, export: 'PrivacyReceipt' },
        },
      }],
    })
    harness.setDocValue(10, { latest: r2, historyCount: 3 })
    const calls: unknown[] = []
    let records: RecordItem[] = [
      { taskId: 100, attempt: 1, at: r1.at, provider: 'first-provider', hits: [{ kind: 'TOKEN', action: 'warn', count: 1 }] },
      { taskId: 101, attempt: 1, at: r3.at, provider: 'other-provider', hits: [] },
    ]
    let fail = false
    harness.hostPort.invokePluginAction = async (id, action, input, conversationId) => {
      calls.push({ id, action, input, conversationId })
      if (fail) throw new Error('private diagnostic')
      return { records }
    }
    const ctx = makeCtx({ onHistory: async () => ({ conversationId: 10, receipts: [r2, r1], totalStored: 2 }) })
    await withReceiptPill({ harness, ctx, conversation: makeConv(10, { tokens: 5000, contextWindow: 200_000 }) }, async ({ pill }) => {
      assert.deepEqual(calls, [])
      await actClick(pill()!)
      const popover = mustQuery(document.body, '.context-receipt-popover')
      const findPrivacy = () => queryByRole(popover, 'group', { name: 'Privacy receipt', exact: true })
      assert.deepEqual(calls, [{ id: pluginId, action: 'history', input: { conversationId: 10 }, conversationId: 10 }])
      assert.equal(findPrivacy(), null)

      records = [...records, { taskId: 100, attempt: 2, at: r2.at, provider: 'retry-provider', hits: [{ kind: 'API_KEY', action: 'mask', count: 2 }] }]
      await act(async () => harness.setDocValue(10, { latest: { ...r2, outcome: 'ok' }, historyCount: 3 }))
      assert.match(findPrivacy()?.textContent ?? '', /retry-provider.*API key · Mask\s*×2/)
      assert.doesNotMatch(findPrivacy()?.textContent ?? '', /first-provider/)

      fail = true
      await actClick(getByRole(popover, 'button', { name: '#1', exact: true }))
      assert.equal(findPrivacy(), null)
      assert.match(getByRole(popover, 'alert').textContent ?? '', /Could not load the privacy receipt/)
      assert.doesNotMatch(popover.textContent ?? '', /private diagnostic/)
      fail = false
      await actClick(getByRole(popover, 'button', { name: 'Retry', exact: true }))
      assert.match(findPrivacy()?.textContent ?? '', /first-provider.*Token · Warn\s*×1/)
      await act(async () => harness.store.updateLive(live => ({ ...live, uiContributions: [] })))
      assert.equal(findPrivacy(), null)
    })
  })

  test('first-turn pending ~ fallback, unreported/failed honesty, and live SSE settlement refresh', async () => {
    const r1 = makeReceipt({ seq: 1, outcome: 'ok', durationMs: 1_800, warnCount: 0, measuredUsage: { inputTokens: 1_000, cacheReadTokens: 9_000, cacheWriteTokens: 0, promptTokens: 10_000, outputTokens: 320, cacheHitRate: 0.9 } })
    const r2Pending = makeReceipt({ seq: 2, outcome: 'pending', warnCount: 0, baselineStatus: 'drifted', prefixChanged: true, changedReasons: ['tools_changed'], totalEstimatedTokens: 12_500, estimatedTokensDelta: 2_500 })
    const r2Settled = makeReceipt({ ...r2Pending, outcome: 'ok', durationMs: 2_400, promptTokensDelta: 2_400, measuredUsage: { inputTokens: 10_900, cacheReadTokens: 500, cacheWriteTokens: 1_000, promptTokens: 12_400, outputTokens: 450, cacheHitRate: 0.0403 } })

    let settled = false
    const harness = createSessionDocHarness({ latest: r2Pending, historyCount: 2 })
    const ctx = makeCtx({ locale: 'zh-CN', onHistory: async () => ({ conversationId: 10, receipts: [settled ? r2Settled : r2Pending, r1], totalStored: 2 }) })

    await withReceiptPill({ harness, ctx, conversation: makeConv(10, { tokens: 0, contextWindow: 200_000 }) }, async ({ pill }) => {
      const p = pill()!
      assert.equal(p.textContent, '~6.3%/200k')
      assert.ok(!p.classList.contains('helmx-toolbar-pill--warn') && p.querySelector('[data-context-receipt-dot="true"]'))

      await actClick(p)
      const openPop = mustQuery(document.body, '.context-receipt-popover')
      assert.ok(/请求中/.test(openPop.textContent ?? '') && /\+2\.5k/.test(openPop.textContent ?? ''))

      settled = true
      await act(async () => harness.setDocValue(10, { latest: r2Settled, historyCount: 2 }))
      assert.ok(ctx.actionCalls.length >= 2)
      assert.equal(p.textContent, '6.2%/200k')
      for (const pat of [/2\.4s/, /4\.0%/, /读 500 \/ 写 1k \/ 新输入 10\.9k/, /\+2\.4k/]) assert.match(openPop.textContent ?? '', pat)

      await act(async () => harness.setDocValue(10, { latest: makeReceipt({ seq: 2, outcome: 'ok', warnCount: 0, measuredUsage: { inputTokens: 150, cacheReadTokens: 39_850, cacheWriteTokens: 0, promptTokens: 40_000, outputTokens: 80, cacheHitRate: 0.9963 } }), historyCount: 1 }))
      assert.ok(/99\.6%/.test(openPop.textContent ?? '') && !(openPop.textContent ?? '').includes('100%'))

      await act(async () => harness.setDocValue(10, { latest: makeReceipt({ seq: 3, outcome: 'ok', warnCount: 0 }), historyCount: 1 }))
      assert.ok(/供应商未上报实测用量/.test(openPop.textContent ?? '') && !/缓存命中/.test(openPop.textContent ?? ''))

      await act(async () => harness.setDocValue(10, { latest: makeReceipt({ seq: 4, outcome: 'error', durationMs: 5_200, warnCount: 0, errorMessage: 'upstream rate limit exceeded' }), historyCount: 1 }))
      assert.ok(!p.classList.contains('helmx-toolbar-pill--warn') && p.querySelector('[data-context-receipt-dot="true"]') && /失败/.test(openPop.textContent ?? '') && /upstream rate limit exceeded/.test(openPop.textContent ?? '') && !EMOJI_RE.test(openPop.textContent ?? ''))
    })
  })

  test('hides cache hit row when never cached, surfaces 0% miss after prior cache, and hides pill on agent_turn models', async () => {
    const noCacheR1 = makeReceipt({ seq: 1, warnCount: 0, measuredUsage: { inputTokens: 800, cacheReadTokens: 0, cacheWriteTokens: 0, promptTokens: 800, outputTokens: 40, cacheHitRate: 0 } })
    const noCacheR2 = makeReceipt({ seq: 2, warnCount: 0, measuredUsage: { inputTokens: 1_200, cacheReadTokens: 0, cacheWriteTokens: 0, promptTokens: 1_200, outputTokens: 60, cacheHitRate: 0 } })
    const cachedR1 = makeReceipt({ seq: 1, warnCount: 0, measuredUsage: { inputTokens: 1_000, cacheReadTokens: 9_000, cacheWriteTokens: 0, promptTokens: 10_000, outputTokens: 100, cacheHitRate: 0.9 } })

    let receiptsForHistory: ContextReceiptRecord[] = [noCacheR2, noCacheR1]
    const harness = createSessionDocHarness({ latest: noCacheR2, historyCount: 2 })
    const ctx = makeCtx({ locale: 'en', onHistory: async () => ({ conversationId: 10, receipts: receiptsForHistory, totalStored: receiptsForHistory.length }) })

    await withReceiptPill({ harness, ctx, conversation: makeConv(10, { tokens: 1_260, contextWindow: 100_000 }) }, async ({ pill }) => {
      assertReadingPill(pill()!, '1.3%/100k', '', /^Context 1\.3%\/100k, request #2$/)
      await actClick(pill()!)
      const popover = mustQuery(document.body, '.context-receipt-popover')
      assert.equal(/Cache hit/.test(popover.textContent ?? ''), false)
      assert.deepEqual([...popover.querySelectorAll('.context-receipt-history button')].map((b) => b.textContent), ['#2', '#1'])

      receiptsForHistory = [noCacheR2, cachedR1]
      await act(async () => harness.setDocValue(10, { latest: { ...noCacheR2, outcome: 'ok' }, historyCount: 2 }))
      await actClick(mustQuery(popover, '.context-receipt-popover-header button'))
      await actClick(pill()!)
      const reopened = mustQuery(document.body, '.context-receipt-popover')
      assert.match(reopened.textContent ?? '', /Cache hit\s*0%/)
      assert.deepEqual([...reopened.querySelectorAll('.context-receipt-history button')].map((b) => b.textContent), ['#2 0%', '#1 90.0%'])
    })

    const modelsSlice = {
      models: [
        { id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', available: true, thinkingLevels: ['off'] },
        { id: 'acp/codex/o3', provider: 'acp', modelId: 'codex/o3', available: true, executionMode: 'agent_turn' as const, thinkingLevels: ['off', 'high'] },
      ],
      modelTiers: [{ id: 'coding', model: 'acp/codex/o3', available: true, executionMode: 'agent_turn' as const }],
    }
    harness.hostPort.getModels = () => modelsSlice
    const usage = { tokens: 50_000, contextWindow: 200_000 }
    await withReceiptPill({ harness, ctx, conversation: makeConv(10, usage, { model: 'acp/codex/o3' }) }, async ({ pill, rerenderConv }) => {
      assert.ok(pill() === null)
      await rerenderConv(makeConv(10, usage, { model: 'tier/coding' }))
      assert.ok(pill() === null)
      await rerenderConv(makeConv(10, usage))
      assert.ok(pill() !== null)
    })
  })
})
