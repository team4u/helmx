/**
 * builtin:context-receipt compiled client TSX interactive DOM & contract tests:
 * - Fast Refresh compliance (exports only PascalCase ContextReceiptPill + CSS);
 * - Standby (`conversation === undefined`) and empty conversation (`contextUsage` missing/0 & `doc === null`) render null;
 * - Cold-open historical conversation (`doc === null`, positive `contextUsage`) renders neutral `.helmx-toolbar-pill` (`37.5%/200k`, zero `<svg>`),
 *   and opens Popover showing Layer 1 window bar + compact `<EmptyState>` receipt prompt;
 * - Capacity tones strictly control pill class (`>70%` warn / `>90%` err), while cache drift/warn/error displays
 *   `[data-context-receipt-dot="true"]` WITHOUT hijacking a low-occupancy pill (`9.1%/200k`) to yellow;
 * - `compacting: true` renders localized `Compacting…` / `精简中…` with zero `<svg>` and suppresses pre-compaction dot;
 * - First-turn `pending` (`tokens: 0`, `doc !== null`) renders `~` fallback instead of disappearing;
 * - 3-layer Popover: Layer 1 window bar, Layer 2 measured usage & 4-bucket `%` share legend, Layer 3 auto-surfaced anomalies
 *   + single details toggle hiding normal sections & delivered tools until clicked + compact history switching & error surfacing;
 * - Live SSE settlement refreshes open Popover immediately; zero Emoji across `en` and `zh-CN`.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type {
  ComposerStatusSlotProps,
  ConversationSummary,
  PluginClientContext as PluginClientContextType,
} from '@helmx/protocol'
import type {
  PluginClientHostPort,
  PluginSessionDocKey,
  PluginSessionDocState,
} from '@helmx/plugin-client'
import {
  CONTEXT_RECEIPT_DOC,
  CONTEXT_RECEIPT_PLUGIN_ID,
  type ContextReceiptHistoryResult,
  type ContextReceiptRecord,
  type ContextReceiptSessionDoc,
} from '../../plugins/src/context-receipt/contracts.js'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'

ensureHappyDom()
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { createRoot } = await import('react-dom/client')
const HelmxUi = await import('@helmx/ui')
const HelmxPluginClient = await import('@helmx/plugin-client')
const { resolveLocalizedText } = HelmxUi
const { PluginClientContext, PluginClientHostContext } = HelmxPluginClient
const { importBuiltinClientModule, mountSharedPluginNamespaces } = await import('./helpers/builtin-clients.js')

const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

let rawModule: Record<string, unknown>
let ContextReceiptPill: (props: ComposerStatusSlotProps) => React.ReactElement | null

function hex(ch: string): string {
  return ch.repeat(64)
}

function makeConv(
  id: number,
  contextUsage?: ConversationSummary['contextUsage'],
): ConversationSummary {
  return {
    id,
    title: `Conv #${id}`,
    profileId: 'assistant',
    tags: [],
    cwd: '/repo',
    model: 'openai/gpt-5',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...(contextUsage !== undefined ? { contextUsage } : {}),
  }
}

function makeReceipt(overrides: Partial<ContextReceiptRecord> = {}): ContextReceiptRecord {
  return {
    seq: 1,
    conversationId: 10,
    taskId: 100,
    attempt: 1,
    model: 'openai/gpt-5',
    boundaryEpoch: 0,
    at: 1_700_000_000_000,
    outcome: 'ok',
    baseSystemChars: 400,
    baseSystemEstimatedTokens: 100,
    baseSystemSha256: hex('a'),
    sections: [
      {
        id: 'profile.system',
        chars: 1200,
        estimatedTokens: 300,
        sha256: hex('b'),
        diff: 'unchanged',
      },
      {
        id: 'profile.assets-missing',
        chars: 80,
        estimatedTokens: 20,
        sha256: hex('c'),
        diff: 'unchanged',
        tone: 'warn',
      },
    ],
    sectionsChars: 1280,
    sectionsEstimatedTokens: 320,
    sectionsSha256: hex('d'),
    toolCount: 2,
    toolNames: ['read', 'bash'],
    toolsChars: 800,
    toolsEstimatedTokens: 200,
    toolsSha256: hex('e'),
    prefixSha256: hex('1'),
    historyMessageCount: 3,
    historyChars: 1600,
    historyEstimatedTokens: 400,
    totalEstimatedTokens: 1020,
    baselineStatus: 'stable',
    prefixChanged: false,
    changedReasons: [],
    removedSectionIds: [],
    addedToolNames: [],
    removedToolNames: [],
    warnCount: 1,
    ...overrides,
  }
}

describe('context-receipt-client-interactions', () => {
  beforeAll(async () => {
    mountSharedPluginNamespaces({ realHooks: true })
    const mod = await importBuiltinClientModule(CONTEXT_RECEIPT_PLUGIN_ID, 'index.tsx')
    rawModule = mod
    ContextReceiptPill = mod['ContextReceiptPill'] as typeof ContextReceiptPill
  })

  afterEach(() => {
    resetHappyDom()
  })

  function createSessionDocHarness(initialValue?: ContextReceiptSessionDoc | null) {
    const states = new Map<string, PluginSessionDocState>()
    const listeners = new Map<string, Set<() => void>>()
    const EMPTY: PluginSessionDocState = { hasValue: false, deleted: false, connected: false }
    const keyStr = (key: PluginSessionDocKey): string => `${key.pluginId}/${key.docName}/${key.conversationId}`

    if (initialValue !== undefined) {
      states.set(`${CONTEXT_RECEIPT_PLUGIN_ID}/${CONTEXT_RECEIPT_DOC}/10`, {
        value: initialValue,
        hasValue: true,
        deleted: false,
        connected: true,
      })
    }

    const hostPort = {
      getAuthenticated: () => true,
      subscribeAuthenticated: () => () => {},
      getTheme: () => 'dark',
      subscribePrefs: () => () => {},
      getConversations: () => [],
      subscribeConversations: () => () => {},
      getConversationSummary: () => undefined,
      subscribeConversationSummary: () => () => {},
      getConversationDetail: () => undefined,
      subscribeConversationDetail: () => () => {},
      getConversationLive: () => undefined,
      subscribeConversationLive: () => () => {},
      getConversationPendingAsks: () => [],
      subscribeConversationPendingAsks: () => () => {},
      getLoadError: () => undefined,
      subscribeLoadError: () => () => {},
      getPluginDocValue: () => undefined,
      subscribePluginDoc: () => () => {},
      ensurePluginDoc: async () => undefined,
      subscribeSessionDoc: (key: PluginSessionDocKey, listener: () => void) => {
        const k = keyStr(key)
        let set = listeners.get(k)
        if (!set) {
          set = new Set()
          listeners.set(k, set)
        }
        set.add(listener)
        return () => {
          set?.delete(listener)
        }
      },
      getSessionDocState: (key: PluginSessionDocKey) => states.get(keyStr(key)) ?? EMPTY,
      retrySessionDoc: () => {},
      loadConversationDetail: async () => {},
    } as unknown as PluginClientHostPort

    return {
      hostPort,
      setDoc(conversationId: number, value: ContextReceiptSessionDoc | null): void {
        const k = `${CONTEXT_RECEIPT_PLUGIN_ID}/${CONTEXT_RECEIPT_DOC}/${conversationId}`
        states.set(k, { value, hasValue: true, deleted: false, connected: true })
        for (const listener of [...(listeners.get(k) ?? [])]) listener()
      },
    }
  }

  function makeCtx(options: {
    locale?: 'en' | 'zh-CN'
    onHistory?: (input: unknown) => Promise<unknown>
  } = {}): { ctx: PluginClientContextType; calls: Array<{ actionId: string; input: unknown }> } {
    const calls: Array<{ actionId: string; input: unknown }> = []
    const locale = options.locale ?? 'en'
    const ctx: PluginClientContextType = {
      pluginId: CONTEXT_RECEIPT_PLUGIN_ID,
      callAction: async (actionId, input) => {
        calls.push({ actionId, input })
        if (options.onHistory) return options.onHistory(input)
        return { conversationId: 10, receipts: [], totalStored: 0 } satisfies ContextReceiptHistoryResult
      },
      fetchRoute: async () => {
        throw new Error('fetchRoute not used')
      },
      submitInput: async () => {},
      openScreen: () => {},
      openSplitScreen: () => {},
      openAgentStandby: () => {},
      openConversationDrawer: () => {},
      openArtifact: () => {},
      openWorkbench: () => {},
      closeWorkbench: () => {},
      notify: () => {},
      getPluginDoc: async () => undefined,
      getPluginSessionDoc: async () => undefined,
      conversationId: 10,
      theme: 'dark',
      locale,
      translate: (text) => resolveLocalizedText(text, locale),
    }
    return { ctx, calls }
  }

  test('enforces Fast Refresh module export invariant', () => {
    const exportNames = Object.keys(rawModule).filter((k) => k !== '__helmxClientCss')
    assert.deepEqual(exportNames, ['ContextReceiptPill'])
  })

  test('renders null on standby and empty conversations when both contextUsage and receipt doc are absent', async () => {
    const { ctx } = makeCtx()
    const harness = createSessionDocHarness(null)
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          e(
            PluginClientHostContext.Provider,
            { value: harness.hostPort },
            e(PluginClientContext.Provider, { value: ctx }, e(ContextReceiptPill, { conversation: undefined })),
          ),
        )
      })
      assert.equal(container.innerHTML, '')

      await act(async () => {
        root.render(
          e(
            PluginClientHostContext.Provider,
            { value: harness.hostPort },
            e(PluginClientContext.Provider, { value: ctx }, e(ContextReceiptPill, { conversation: makeConv(10) })),
          ),
        )
      })
      assert.equal(container.innerHTML, '')

      await act(async () => {
        root.render(
          e(
            PluginClientHostContext.Provider,
            { value: harness.hostPort },
            e(
              PluginClientContext.Provider,
              { value: ctx },
              e(ContextReceiptPill, { conversation: makeConv(10, { tokens: 0, contextWindow: 200_000 }) }),
            ),
          ),
        )
      })
      assert.equal(container.innerHTML, '')
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })

  test('renders neutral pill with zero svg on cold open and shows current window bar + compact EmptyState in Popover', async () => {
    const { ctx } = makeCtx({ locale: 'en' })
    const harness = createSessionDocHarness(null)
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          e(
            PluginClientHostContext.Provider,
            { value: harness.hostPort },
            e(
              PluginClientContext.Provider,
              { value: ctx },
              e(ContextReceiptPill, { conversation: makeConv(10, { tokens: 75_000, contextWindow: 200_000 }) }),
            ),
          ),
        )
      })
      const pill = container.querySelector('button.context-receipt-trigger')
      assert.ok(pill !== null)
      assert.equal(pill.textContent, '37.5%/200k')
      assert.ok(pill.querySelector('svg') === null, 'trigger pill contains zero svg')
      assert.equal(pill.classList.contains('helmx-toolbar-pill--warn'), false)
      assert.equal(pill.classList.contains('helmx-toolbar-pill--err'), false)
      assert.ok(pill.querySelector('[data-context-receipt-dot="true"]') === null)

      await act(async () => {
        pill.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      const popover = document.body.querySelector('.context-receipt-popover')
      assert.ok(popover !== null)
      const popText = popover.textContent ?? ''
      assert.match(popText, /75k \/ 200k \(37\.5%\)/)
      assert.match(popText, /No request receipt yet/)
      assert.ok(popover.querySelector('.empty-state-compact') !== null)
      assert.equal(EMOJI_RE.test(popText), false)
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })

  test('separates capacity tones (>70% warn, >90% err) from drift/warn dot, suppresses dot while compacting, and auto-surfaces anomalies before collapse', async () => {
    const driftedLowUsage = makeReceipt({
      seq: 2,
      baselineStatus: 'drifted',
      prefixChanged: true,
      changedReasons: ['sections_changed', 'tools_changed'],
      removedSectionIds: ['old.rule'],
      addedToolNames: ['notes_save'],
      removedToolNames: ['update_steps'],
      sections: [
        { id: 'z.unchanged', chars: 2000, estimatedTokens: 500, sha256: hex('b'), diff: 'unchanged' },
        { id: 'a.drifted', chars: 120, estimatedTokens: 30, sha256: hex('c'), diff: 'changed' },
        { id: 'b.warn', chars: 40, estimatedTokens: 10, sha256: hex('d'), diff: 'unchanged', tone: 'warn' },
      ],
      baseSystemEstimatedTokens: 100,
      sectionsEstimatedTokens: 540,
      toolsEstimatedTokens: 200,
      historyEstimatedTokens: 400,
      warnCount: 1,
      totalEstimatedTokens: 1240,
      measuredUsage: {
        inputTokens: 1_400,
        cacheReadTokens: 16_800,
        cacheWriteTokens: 0,
        promptTokens: 18_200,
        outputTokens: 612,
        cacheHitRate: 0.923,
      },
    })
    const harness = createSessionDocHarness({ latest: driftedLowUsage, historyCount: 1 })
    const { ctx, calls } = makeCtx({ locale: 'en' })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const renderWithUsage = async (contextUsage: ConversationSummary['contextUsage']) => {
      await act(async () => {
        root.render(
          e(
            PluginClientHostContext.Provider,
            { value: harness.hostPort },
            e(PluginClientContext.Provider, { value: ctx }, e(ContextReceiptPill, { conversation: makeConv(10, contextUsage) })),
          ),
        )
      })
    }

    try {
      // 9.1% utilization + drifted receipt -> neutral pill + yellow issue dot (never turns 9.1% pill yellow!)
      await renderWithUsage({ tokens: 18_200, contextWindow: 200_000 })
      const lowPill = container.querySelector('button.context-receipt-trigger')
      assert.ok(lowPill !== null)
      assert.equal(lowPill.textContent, '9.1%/200k')
      assert.equal(lowPill.classList.contains('helmx-toolbar-pill--warn'), false)
      assert.equal(lowPill.classList.contains('helmx-toolbar-pill--err'), false)
      assert.ok(lowPill.querySelector('[data-context-receipt-dot="true"]') !== null)
      assert.equal(EMOJI_RE.test(lowPill.getAttribute('aria-label') ?? ''), false)

      // Open Popover -> 3 layers, 4-bucket share legend sums cleanly to %, anomalies shown while normal section + tools start collapsed
      await act(async () => {
        lowPill.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      const popover = document.body.querySelector('.context-receipt-popover')
      assert.ok(popover !== null)
      const popText = popover.textContent ?? ''
      assert.match(popText, /Current window/)
      assert.match(popText, /18k \/ 200k \(9\.1%\)/)
      assert.match(popText, /Cache prefix drifted/)
      assert.match(popText, /Section text changed/)
      assert.match(popText, /Tools changed/)
      assert.match(popText, /old\.rule/)
      assert.match(popText, /notes_save/)
      assert.match(popText, /update_steps/)
      assert.match(popText, /Cache hit92\.3%|Cache hit\s*92\.3%/)
      // 4 buckets show percentage shares rather than conflicting raw tok cards
      assert.match(popover.querySelector('.context-receipt-composition-legend')?.textContent ?? '', /System \d+%/)
      assert.match(popover.querySelector('.context-receipt-composition-legend')?.textContent ?? '', /History \d+%/)
      assert.equal(calls.length, 0, 'history action skipped when historyCount <= 1')

      // Collapsed by default: anomalous sections [b.warn, a.drifted] are surfaced; z.unchanged and tools stay collapsed
      const collapsedSectionIds = [...popover.querySelectorAll('.context-receipt-section-id')].map((n) => n.textContent)
      assert.deepEqual(collapsedSectionIds, ['b.warn', 'a.drifted'])
      assert.equal(popover.querySelectorAll('.context-receipt-tool-chip').length, 0)

      // Expand unified details toggle -> shows all sorted sections (no duplicates!) + delivered tool chips
      const toggleBtn = popover.querySelector('.context-receipt-details button')
      assert.ok(toggleBtn !== null)
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
      await act(async () => {
        toggleBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')
      const expandedSectionIds = [...popover.querySelectorAll('.context-receipt-section-id')].map((n) => n.textContent)
      assert.deepEqual(expandedSectionIds, ['b.warn', 'a.drifted', 'z.unchanged'])
      const toolChips = [...popover.querySelectorAll('.context-receipt-tool-chip')].map((n) => n.textContent)
      assert.deepEqual(toolChips, ['read', 'bash'])

      // Close via IconButton
      const closeBtn = popover.querySelector('.context-receipt-popover-header button')
      assert.ok(closeBtn !== null)
      await act(async () => {
        closeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      assert.ok(document.body.querySelector('.context-receipt-popover') === null)

      // >70% turns pill warn; >90% turns pill err
      await renderWithUsage({ tokens: 75_100, contextWindow: 100_000 })
      const warnPill = container.querySelector('button.context-receipt-trigger')!
      assert.equal(warnPill.textContent, '75.1%/100k')
      assert.equal(warnPill.classList.contains('helmx-toolbar-pill--warn'), true)
      assert.equal(warnPill.classList.contains('helmx-toolbar-pill--err'), false)

      await renderWithUsage({ tokens: 92_000, contextWindow: 100_000 })
      const errPill = container.querySelector('button.context-receipt-trigger')!
      assert.equal(errPill.textContent, '92.0%/100k')
      assert.equal(errPill.classList.contains('helmx-toolbar-pill--err'), true)
      assert.equal(errPill.classList.contains('helmx-toolbar-pill--warn'), false)

      // compacting: true shows Compacting… with zero <svg> and suppresses stale pre-compaction dot
      await renderWithUsage({ tokens: null, contextWindow: 100_000, compacting: true })
      const compactPill = container.querySelector('button.context-receipt-trigger')!
      assert.equal(compactPill.textContent, 'Compacting…')
      assert.ok(compactPill.querySelector('svg') === null)
      assert.equal(compactPill.classList.contains('helmx-toolbar-pill--warn'), false)
      assert.equal(compactPill.classList.contains('helmx-toolbar-pill--err'), false)
      assert.ok(compactPill.querySelector('[data-context-receipt-dot="true"]') === null)
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })

  test('loads history on open when historyCount > 1, switches requests, supports zh-CN, and surfaces errors honestly', async () => {
    const r1 = makeReceipt({
      seq: 1,
      model: 'faux/faux-1',
      baselineStatus: 'reset',
      resetReason: 'initial',
      warnCount: 0,
      sections: [{ id: 'profile.system', chars: 400, estimatedTokens: 100, sha256: hex('1'), diff: 'unchanged' }],
      sectionsChars: 400,
      sectionsEstimatedTokens: 100,
      totalEstimatedTokens: 500,
    })
    const r2 = makeReceipt({
      seq: 2,
      model: 'faux/faux-2',
      baselineStatus: 'reset',
      resetReason: 'model_changed',
      warnCount: 0,
      sections: [{ id: 'profile.system', chars: 600, estimatedTokens: 150, sha256: hex('2'), diff: 'unchanged' }],
      sectionsChars: 600,
      sectionsEstimatedTokens: 150,
      totalEstimatedTokens: 750,
    })
    const harness = createSessionDocHarness({ latest: r2, historyCount: 2 })
    let shouldFail = false
    const { ctx, calls } = makeCtx({
      locale: 'zh-CN',
      onHistory: async () => {
        if (shouldFail) throw new Error('history backend offline')
        return { conversationId: 10, receipts: [r2, r1], totalStored: 2 } satisfies ContextReceiptHistoryResult
      },
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          e(
            PluginClientHostContext.Provider,
            { value: harness.hostPort },
            e(
              PluginClientContext.Provider,
              { value: ctx },
              e(ContextReceiptPill, { conversation: makeConv(10, { tokens: 12_000, contextWindow: 100_000 }) }),
            ),
          ),
        )
      })
      const pill = container.querySelector('button.context-receipt-trigger')!
      assert.equal(pill.textContent, '12.0%/100k')
      await act(async () => {
        pill.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      assert.equal(calls.length, 1)
      assert.equal(calls[0]!.actionId, 'history')

      const popover = document.body.querySelector('.context-receipt-popover')!
      assert.match(popover.textContent ?? '', /当前窗口/)
      assert.match(popover.textContent ?? '', /因切换模型重置对比基线/)
      assert.equal(EMOJI_RE.test(popover.textContent ?? ''), false)

      // Switch to #1
      const histBtns = [...popover.querySelectorAll('.context-receipt-history button')]
      assert.equal(histBtns.length, 2)
      assert.equal(histBtns[0]!.getAttribute('aria-pressed'), 'true')
      await act(async () => {
        histBtns[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      assert.equal(histBtns[1]!.getAttribute('aria-pressed'), 'true')
      assert.match(popover.textContent ?? '', /当前会话首次记录的模型请求/)
      assert.match(popover.textContent ?? '', /~500/)

      // Close, enable failure, reopen -> renders explicit alert rather than swallowing error
      const closeBtn = popover.querySelector('.context-receipt-popover-header button')!
      await act(async () => {
        closeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      shouldFail = true
      await act(async () => {
        pill.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      const alertBox = document.body.querySelector('.context-receipt-error[role="alert"]')
      assert.ok(alertBox !== null)
      assert.match(alertBox.textContent ?? '', /history backend offline/)
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })

  test('keeps first-turn pending pill visible via ~ fallback, stays honest on unreported/failed, and refreshes live open Popover on settlement', async () => {
    const r1 = makeReceipt({
      seq: 1,
      outcome: 'ok',
      durationMs: 1_800,
      warnCount: 0,
      measuredUsage: {
        inputTokens: 1_000,
        cacheReadTokens: 9_000,
        cacheWriteTokens: 0,
        promptTokens: 10_000,
        outputTokens: 320,
        cacheHitRate: 0.9,
      },
    })
    const r2Pending = makeReceipt({
      seq: 2,
      outcome: 'pending',
      warnCount: 0,
      baselineStatus: 'drifted',
      prefixChanged: true,
      changedReasons: ['tools_changed'],
      totalEstimatedTokens: 12_500,
      estimatedTokensDelta: 2_500,
    })
    const r2Settled = makeReceipt({
      seq: 2,
      outcome: 'ok',
      durationMs: 2_400,
      warnCount: 0,
      baselineStatus: 'drifted',
      prefixChanged: true,
      changedReasons: ['tools_changed'],
      totalEstimatedTokens: 12_500,
      estimatedTokensDelta: 2_500,
      promptTokensDelta: 2_400,
      measuredUsage: {
        inputTokens: 10_900,
        cacheReadTokens: 500,
        cacheWriteTokens: 1_000,
        promptTokens: 12_400,
        outputTokens: 450,
        cacheHitRate: 0.0403,
      },
    })

    let settled = false
    const harness = createSessionDocHarness({ latest: r2Pending, historyCount: 2 })
    const { ctx, calls } = makeCtx({
      locale: 'zh-CN',
      onHistory: async () => ({
        conversationId: 10,
        receipts: [settled ? r2Settled : r2Pending, r1],
        totalStored: 2,
      }),
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      // First-turn in-flight: kernel summary tokens still 0, yet doc is present -> renders ~fallback + drift dot
      await act(async () => {
        root.render(
          e(
            PluginClientHostContext.Provider,
            { value: harness.hostPort },
            e(
              PluginClientContext.Provider,
              { value: ctx },
              e(ContextReceiptPill, { conversation: makeConv(10, { tokens: 0, contextWindow: 200_000 }) }),
            ),
          ),
        )
      })

      const pendingPill = container.querySelector('button.context-receipt-trigger')!
      assert.equal(pendingPill.textContent, '~6.3%/200k')
      assert.equal(pendingPill.classList.contains('helmx-toolbar-pill--warn'), false)
      assert.ok(pendingPill.querySelector('[data-context-receipt-dot="true"]') !== null)

      // Open Popover while #2 is still pending -> shows In flight badge & estimated delta
      await act(async () => {
        pendingPill.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      const openPop = document.body.querySelector('.context-receipt-popover')!
      assert.match(openPop.textContent ?? '', /请求中/)
      assert.match(openPop.textContent ?? '', /\+2\.5k/)

      // Live SSE settles #2 while Popover remains open -> history refreshes AND latest overlay updates UI immediately
      settled = true
      await act(async () => {
        harness.setDoc(10, { latest: r2Settled, historyCount: 2 })
      })
      assert.ok(calls.length >= 2, 're-queries history when outcome settles while popover is open')
      assert.equal(pendingPill.textContent, '6.2%/200k')
      assert.match(openPop.textContent ?? '', /2\.4s/)
      assert.match(openPop.textContent ?? '', /4\.0%/)
      assert.match(openPop.textContent ?? '', /读 500 \/ 写 1k \/ 新输入 10\.9k/)
      assert.match(openPop.textContent ?? '', /\+2\.4k/)

      // High partial hit (99.6%) renders one decimal instead of fake 100%
      const highPartial = makeReceipt({
        seq: 2,
        outcome: 'ok',
        warnCount: 0,
        measuredUsage: {
          inputTokens: 150,
          cacheReadTokens: 39_850,
          cacheWriteTokens: 0,
          promptTokens: 40_000,
          outputTokens: 80,
          cacheHitRate: 0.9963,
        },
      })
      await act(async () => {
        harness.setDoc(10, { latest: highPartial, historyCount: 1 })
      })
      assert.match(openPop.textContent ?? '', /99\.6%/)
      assert.equal((openPop.textContent ?? '').includes('100%'), false)

      // Unreported ok receipt (no measuredUsage) never shows fake 0% cache hit
      const unreported = makeReceipt({ seq: 3, outcome: 'ok', warnCount: 0 })
      await act(async () => {
        harness.setDoc(10, { latest: unreported, historyCount: 1 })
      })
      assert.match(openPop.textContent ?? '', /供应商未上报实测用量/)
      assert.equal(/缓存命中/.test(openPop.textContent ?? ''), false)

      // Failed error receipt keeps issue dot on pill, shows Failed badge + redacted error in Popover, never fakes 0% cache hit
      const failed = makeReceipt({
        seq: 4,
        outcome: 'error',
        durationMs: 5_200,
        warnCount: 0,
        errorMessage: 'upstream rate limit exceeded',
      })
      await act(async () => {
        harness.setDoc(10, { latest: failed, historyCount: 1 })
      })
      assert.equal(pendingPill.classList.contains('helmx-toolbar-pill--warn'), false)
      assert.ok(pendingPill.querySelector('[data-context-receipt-dot="true"]') !== null)
      assert.match(openPop.textContent ?? '', /失败/)
      assert.match(openPop.textContent ?? '', /upstream rate limit exceeded/)
      assert.equal(EMOJI_RE.test(openPop.textContent ?? ''), false)
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })

  test('hides cache hit row & history tags when a session has never reported cache, but surfaces 0% miss after prior cache activity', async () => {
    const noCacheR1 = makeReceipt({
      seq: 1,
      outcome: 'ok',
      warnCount: 0,
      measuredUsage: {
        inputTokens: 800,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        promptTokens: 800,
        outputTokens: 40,
        cacheHitRate: 0,
      },
    })
    const noCacheR2 = makeReceipt({
      seq: 2,
      outcome: 'ok',
      warnCount: 0,
      measuredUsage: {
        inputTokens: 1_200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        promptTokens: 1_200,
        outputTokens: 60,
        cacheHitRate: 0,
      },
    })
    const cachedR1 = makeReceipt({
      seq: 1,
      outcome: 'ok',
      warnCount: 0,
      measuredUsage: {
        inputTokens: 1_000,
        cacheReadTokens: 9_000,
        cacheWriteTokens: 0,
        promptTokens: 10_000,
        outputTokens: 100,
        cacheHitRate: 0.9,
      },
    })

    let receiptsForHistory: ContextReceiptRecord[] = [noCacheR2, noCacheR1]
    const harness = createSessionDocHarness({ latest: noCacheR2, historyCount: 2 })
    const { ctx } = makeCtx({
      locale: 'en',
      onHistory: async () => ({
        conversationId: 10,
        receipts: receiptsForHistory,
        totalStored: receiptsForHistory.length,
      }),
    })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          e(
            PluginClientHostContext.Provider,
            { value: harness.hostPort },
            e(
              PluginClientContext.Provider,
              { value: ctx },
              e(ContextReceiptPill, { conversation: makeConv(10, { tokens: 1_260, contextWindow: 100_000 }) }),
            ),
          ),
        )
      })
      const pill = container.querySelector('button.context-receipt-trigger')!
      await act(async () => {
        pill.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      const popover = document.body.querySelector('.context-receipt-popover')!
      assert.equal(/Cache hit/.test(popover.textContent ?? ''), false, 'non-caching sessions omit Cache hit row')
      const histNoCache = [...popover.querySelectorAll('.context-receipt-history button')].map((b) => b.textContent)
      assert.deepEqual(histNoCache, ['#2', '#1'])

      // Switch session history to a prior cached request + current 0% miss -> 0% MUST appear loudly
      receiptsForHistory = [noCacheR2, cachedR1]
      await act(async () => {
        harness.setDoc(10, { latest: { ...noCacheR2, outcome: 'ok' }, historyCount: 2 })
      })
      const closeBtn = popover.querySelector('.context-receipt-popover-header button')!
      await act(async () => {
        closeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      await act(async () => {
        pill.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      const reopened = document.body.querySelector('.context-receipt-popover')!
      assert.match(reopened.textContent ?? '', /Cache hit\s*0%|Cache hit0%/)
      const histWithMiss = [...reopened.querySelectorAll('.context-receipt-history button')].map((b) => b.textContent)
      assert.deepEqual(histWithMiss, ['#2 0%', '#1 90.0%'])
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })

  test('hides ContextReceiptPill completely when conversation effective model has executionMode === agent_turn (direct or via tier)', async () => {
    const receipt = makeReceipt({ seq: 3, outcome: 'ok' })
    const harness = createSessionDocHarness({ latest: receipt, historyCount: 1 })
    const modelsSlice = {
      models: [
        {
          id: 'openai/gpt-5',
          provider: 'openai',
          modelId: 'gpt-5',
          available: true,
          thinkingLevels: ['off'],
        },
        {
          id: 'acp/codex/o3',
          provider: 'acp',
          modelId: 'codex/o3',
          available: true,
          executionMode: 'agent_turn' as const,
          thinkingLevels: ['off', 'high'],
        },
      ],
      modelTiers: [
        {
          id: 'coding',
          model: 'acp/codex/o3',
          available: true,
          executionMode: 'agent_turn' as const,
        },
      ],
    }
    const hostPortWithModels = {
      ...harness.hostPort,
      getModels: () => modelsSlice,
      subscribeModels: () => () => {},
    } as unknown as PluginClientHostPort
    const { ctx } = makeCtx({ locale: 'en' })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      // 1. Direct agent_turn model suppresses LLM context pill even when stale contextUsage exists
      await act(async () => {
        root.render(
          e(
            PluginClientHostContext.Provider,
            { value: hostPortWithModels },
            e(
              PluginClientContext.Provider,
              { value: ctx },
              e(ContextReceiptPill, {
                conversation: {
                  ...makeConv(10, { tokens: 50_000, contextWindow: 200_000 }),
                  model: 'acp/codex/o3',
                },
              }),
            ),
          ),
        )
      })
      assert.ok(container.querySelector('button.context-receipt-trigger') === null)

      // 2. Tier resolving to agent_turn also suppresses LLM context pill
      await act(async () => {
        root.render(
          e(
            PluginClientHostContext.Provider,
            { value: hostPortWithModels },
            e(
              PluginClientContext.Provider,
              { value: ctx },
              e(ContextReceiptPill, {
                conversation: {
                  ...makeConv(10, { tokens: 50_000, contextWindow: 200_000 }),
                  model: 'tier/coding',
                },
              }),
            ),
          ),
        )
      })
      assert.ok(container.querySelector('button.context-receipt-trigger') === null)

      // 3. Ordinary LLM model renders the pill normally
      await act(async () => {
        root.render(
          e(
            PluginClientHostContext.Provider,
            { value: hostPortWithModels },
            e(
              PluginClientContext.Provider,
              { value: ctx },
              e(ContextReceiptPill, {
                conversation: makeConv(10, { tokens: 50_000, contextWindow: 200_000 }),
              }),
            ),
          ),
        )
      })
      assert.ok(container.querySelector('button.context-receipt-trigger') !== null)
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })
})
