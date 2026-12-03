/**
 * builtin:context-receipt compiled client TSX interactive DOM & contract tests:
 * - Fast Refresh compliance (exports only PascalCase ContextReceiptPill + CSS);
 * - Standby (`conversation === undefined`) and missing/`null` sessionDoc render null;
 * - Neutral `.helmx-toolbar-pill` on stable/reset receipts; `.helmx-toolbar-pill--warn` on drifted or warn sections;
 * - Popover opens via click, renders 4 token buckets, sorted sections (`warn` -> drifted -> chars desc),
 *   drift reasons/removed sections/tool diffs, reset explanation, and collapsible tool names list;
 * - When `historyCount > 1`, opening loads `history` action and switches between requests (`#2` <-> `#1`),
 *   surfacing explicit error alert on action rejection;
 * - Zero Emoji in rendered output across `en` and `zh-CN`.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, before, describe, test } from 'node:test'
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
const TIMEOUT = { timeout: 60_000 } as const
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

let rawModule: Record<string, unknown>
let ContextReceiptPill: (props: ComposerStatusSlotProps) => React.ReactElement | null

function hex(ch: string): string {
  return ch.repeat(64)
}

function makeConv(id: number): ConversationSummary {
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

describe('context-receipt-client-interactions', TIMEOUT, () => {
  before(async () => {
    mountSharedPluginNamespaces({ realHooks: true })
    const mod = await importBuiltinClientModule(CONTEXT_RECEIPT_PLUGIN_ID, 'index.tsx')
    rawModule = mod
    ContextReceiptPill = mod['ContextReceiptPill'] as typeof ContextReceiptPill
  }, TIMEOUT)

  afterEach(() => {
    resetHappyDom()
  }, TIMEOUT)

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

  test('enforces Fast Refresh module export invariant', TIMEOUT, () => {
    const exportNames = Object.keys(rawModule).filter((k) => k !== '__helmxClientCss')
    assert.deepEqual(exportNames, ['ContextReceiptPill'])
  })

  test('renders null on standby and when receipt sessionDoc is null', TIMEOUT, async () => {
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
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })

  test('renders neutral pill when healthy, warn pill when drifted/warn, opens Popover with breakdown and sorted sections', TIMEOUT, async () => {
    const cleanReceipt = makeReceipt({
      seq: 1,
      sections: [{ id: 'profile.system', chars: 800, estimatedTokens: 200, sha256: hex('b'), diff: 'unchanged' }],
      sectionsChars: 800,
      sectionsEstimatedTokens: 200,
      warnCount: 0,
      baselineStatus: 'stable',
      prefixChanged: false,
      totalEstimatedTokens: 900,
    })
    const harness = createSessionDocHarness({ latest: cleanReceipt, historyCount: 1 })
    const { ctx, calls } = makeCtx({ locale: 'en' })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await act(async () => {
        root.render(
          e(
            PluginClientHostContext.Provider,
            { value: harness.hostPort },
            e(PluginClientContext.Provider, { value: ctx }, e(ContextReceiptPill, { conversation: makeConv(10) })),
          ),
        )
      })
      const pill = container.querySelector('button.context-receipt-trigger')
      assert.ok(pill !== null)
      assert.equal(pill.classList.contains('helmx-toolbar-pill--warn'), false)
      assert.match(pill.textContent ?? '', /#1/)
      assert.match(pill.textContent ?? '', /~900/)
      assert.equal(EMOJI_RE.test(pill.textContent ?? ''), false)

      // Update to drifted receipt with warn section
      const drifted = makeReceipt({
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
        sectionsChars: 2160,
        sectionsEstimatedTokens: 540,
        warnCount: 1,
        totalEstimatedTokens: 1240,
      })
      await act(async () => {
        harness.setDoc(10, { latest: drifted, historyCount: 1 })
      })
      const warnPill = container.querySelector('button.context-receipt-trigger')
      assert.ok(warnPill !== null)
      assert.equal(warnPill.classList.contains('helmx-toolbar-pill--warn'), true)
      assert.match(warnPill.textContent ?? '', /drifted/)

      // Click pill to open Popover
      await act(async () => {
        warnPill.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      const popover = document.body.querySelector('.context-receipt-popover')
      assert.ok(popover !== null)
      const popText = popover.textContent ?? ''
      assert.match(popText, /Context Receipt/)
      assert.match(popText, /Cache prefix drifted/)
      assert.match(popText, /Section text changed/)
      assert.match(popText, /Tools changed/)
      assert.match(popText, /old\.rule/)
      assert.match(popText, /notes_save/)
      assert.match(popText, /update_steps/)
      assert.match(popText, /~1\.2k tok/)
      assert.equal(EMOJI_RE.test(popText), false)
      assert.equal(calls.length, 0, 'history action skipped when historyCount <= 1')

      // Check sorted section ordering: warn first, then drifted, then unchanged
      const sectionIds = [...popover.querySelectorAll('.context-receipt-section-id')].map((n) => n.textContent)
      assert.deepEqual(sectionIds, ['b.warn', 'a.drifted', 'z.unchanged'])

      // Toggle delivered tools visibility
      const toggleBtn = popover.querySelector('.context-receipt-tools-box button')
      assert.ok(toggleBtn !== null)
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
      await act(async () => {
        toggleBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')
      const toolChips = [...popover.querySelectorAll('.context-receipt-tool-chip')].map((n) => n.textContent)
      assert.deepEqual(toolChips, ['read', 'bash'])

      // Close via IconButton
      const closeBtn = popover.querySelector('.context-receipt-popover-header button')
      assert.ok(closeBtn !== null)
      await act(async () => {
        closeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      assert.equal(document.body.querySelector('.context-receipt-popover') === null, true)
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })

  test('loads history on open when historyCount > 1, switches requests, supports zh-CN, and surfaces errors honestly', TIMEOUT, async () => {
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
            e(PluginClientContext.Provider, { value: ctx }, e(ContextReceiptPill, { conversation: makeConv(10) })),
          ),
        )
      })
      const pill = container.querySelector('button.context-receipt-trigger')!
      await act(async () => {
        pill.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      assert.equal(calls.length, 1)
      assert.equal(calls[0]!.actionId, 'history')

      const popover = document.body.querySelector('.context-receipt-popover')!
      assert.match(popover.textContent ?? '', /上下文回执/)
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
      assert.match(popover.textContent ?? '', /~500 tok/)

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

  test('renders measured cache hit rate & prompt delta in pill/popover, stays honest on pending/unreported/failed, and refreshes live open Popover on settlement', TIMEOUT, async () => {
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
      await act(async () => {
        root.render(
          e(
            PluginClientHostContext.Provider,
            { value: harness.hostPort },
            e(PluginClientContext.Provider, { value: ctx }, e(ContextReceiptPill, { conversation: makeConv(10) })),
          ),
        )
      })

      // Pending drifted pill shows ~estimate + drifted tag, NEVER 0%
      const pendingPill = container.querySelector('button.context-receipt-trigger')!
      assert.match(pendingPill.textContent ?? '', /#2/)
      assert.match(pendingPill.textContent ?? '', /~12\.5k/)
      assert.equal((pendingPill.textContent ?? '').includes('%'), false)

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
      assert.match(pendingPill.textContent ?? '', /12\.4k/)
      assert.match(pendingPill.textContent ?? '', /4%/)
      assert.match(openPop.textContent ?? '', /2\.4s/)
      assert.match(openPop.textContent ?? '', /4%/)
      assert.match(openPop.textContent ?? '', /读 500 \/ 写 1k \/ 新输入 10\.9k/)
      assert.match(openPop.textContent ?? '', /\+2\.4k/)

      // Unreported ok receipt (no measuredUsage) never shows 0%
      const unreported = makeReceipt({ seq: 3, outcome: 'ok', warnCount: 0 })
      await act(async () => {
        harness.setDoc(10, { latest: unreported, historyCount: 1 })
      })
      assert.equal((pendingPill.textContent ?? '').includes('%'), false)
      assert.match(openPop.textContent ?? '', /供应商未上报实测用量/)

      // Failed error receipt turns pill warn, shows failed tag + redacted error, and never fabricates 0%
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
      assert.equal(pendingPill.classList.contains('helmx-toolbar-pill--warn'), true)
      assert.match(pendingPill.textContent ?? '', /失败/)
      assert.equal((pendingPill.textContent ?? '').includes('%'), false)
      assert.match(openPop.textContent ?? '', /upstream rate limit exceeded/)
      assert.equal(EMOJI_RE.test(openPop.textContent ?? ''), false)
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })
})
