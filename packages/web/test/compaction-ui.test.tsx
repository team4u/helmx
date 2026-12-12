/**
 * Regression for in-progress context-compaction feedback, busy queueing controls and
 * `/compact <instructions>` (real DOM mount + pure functions):
 * - parseCompactSlashCommand parsing of `/compact` and its optional instructions;
 * - ConversationTimeline rendering the pending compaction divider (`正在精简上下文…` +
 *   the `.spin-slow` loader) and its ordering against queued messages;
 * - Composer switching to busy state under `status='idle' && contextUsage.compacting=true`
 *   (stop button, steer/queue controls, placeholder and the `精简中…` read-only status);
 * - `/compact <instructions>` forwards the `instructions` param; a repeated `/compact`
 *   while `compacting=true` notices in-progress and sends no request;
 * - the ConversationPane top-bar "more actions" menu disables during compaction showing
 *   `正在精简上下文…` + loader, and passes the pending divider through.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol'
import { actClick, actKey, mountDomRoot, withMountedRoot } from './helpers/dom-harness.js'
import { jsonOk, stubFetch, withFetchStub } from './helpers/fetch-stub.js'
import { makeConversation as makeBaseConv, makeSnapshot } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import type { HelmxStoreValue, ToastNotice } from '../src/lib/types.js'
import { hangingEventStream } from './helpers/sse-stream.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { getComposerPlaceholder, parseCompactSlashCommand } from '../src/conversation/composer-model.js'
import {
  findVisibleComposerEditor,
  readComposerText,
  setComposerText,
  waitForComposerEditor,
} from './helpers/composer-editor-harness.js'

const enT = createWebTranslator('en')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { HelmxStoreProvider } = await import('../src/lib/HelmxStoreProvider.js')
const { ConversationTimeline } = await import('../src/conversation/ConversationTimeline.js')
const { Composer } = await import('../src/conversation/Composer.js')
const { ConversationPane } = await import('../src/conversation/ConversationPane.js')

const e = React.createElement

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

describe('compaction-ui', () => {
  let savedResizeObserver: unknown

  beforeEach(() => {
    savedResizeObserver = globalThis.ResizeObserver
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = NoopResizeObserver
  })

  afterEach(() => {
    document.body.innerHTML = ''
    window.history.replaceState(null, '', '/')
    ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver = savedResizeObserver
  })

  const makeConversation = (overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
    makeBaseConv(overrides.id ?? 1, {
      title: '会话 1',
      cwd: '/tmp',
      model: 'faux/faux-1',
      thinkingLevel: '',
      completionSeq: 0,
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    })

  const makeNoticeStore = (conversation: ConversationSummary,
    extra: Partial<HelmxStoreValue> = {}): HelmxExternalStore =>
    makeTestStore({
      conversations: [conversation],
      conversationDetails: { [conversation.id]: { ...conversation, entries: [] } },
      ...extra,
    })

  interface CapturedRequest {
    method: string
    path: string
    body: Record<string, unknown> | undefined
  }

  function installApiStub(captured: CapturedRequest[]): () => void {
    return stubFetch(async (input, init) => {
      const path = String(input)
      const method = String(init?.method ?? 'GET')
      if (path.startsWith('/api/skills/scoped/catalog')) {
        return jsonOk({ nodeId: 'local', skills: [], shadowedNodeSkillIds: [] })
      }
      if (path.startsWith('/api/actions/')) return jsonOk({ skills: [] })
      const body = init?.body !== undefined ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
      captured.push({ method, path, body })
      if (path.endsWith('/compact')) return jsonOk({ ok: true, compacted: true })
      return jsonOk({ submissionId: 'sub-1' }, 202)
    })
  }

  async function typeAndSend(ta: HTMLElement, text: string, init: KeyboardEventInit = {}): Promise<void> {
    await act(async () => {
      setComposerText(ta, text)
    })
    await actKey(ta, 'Enter', init)
    await act(async () => {})
  }

  test('parseCompactSlashCommand: exact /compact recognition with optional instructions', () => {
    for (const [raw, expected] of [
      ['/compact', {}],
      ['/compact   ', {}],
      ['  /compact  ', {}],
      ['/compact 保留 API 契约', { instructions: '保留 API 契约' }],
      ['/compact   focus on errors  ', { instructions: 'focus on errors' }],
      ['/compactfoo', null],
      ['/compaction', null],
      ['please /compact', null],
      ['/new', null],
    ] as const) {
      assert.deepEqual(parseCompactSlashCommand(raw), expected, raw)
    }
  })

  test('ConversationTimeline: compacting=true renders the in-progress divider with spinner ahead of queued messages', async () => {
    const conversation = makeConversation({
      status: 'idle',
      contextUsage: { tokens: 50_000, contextWindow: 100_000, compacting: true },
    })
    const entries: ConversationEntry[] = [
      { id: '1', kind: 'helmx.input', data: { text: '先查一下日志', origin: 'human' } },
      { id: '2', kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: '已查看' }] }] },
    ]
    const live: ConversationLive = {
      conversationId: conversation.id,
      text: '',
      tools: [],
      updatedAt: 10,
      queuedInputs: [
        { submissionId: '12', id: 'q-1', text: '精简完继续修改', mode: 'followUp', origin: 'human', createdAt: 11 },
      ],
    }
    const store = makeNoticeStore(conversation, {
      conversationDetails: { [conversation.id]: { ...conversation, entries } },
      conversationLives: { [conversation.id]: live },
    })

    await withMountedRoot(
      e(HostStoreProviders, { value: store },
        e(ConversationTimeline, { conversation, detailEntries: entries, live, onRequestEdit: () => {} })),
      ({ host }) => {
        const dividerLabel = host.querySelector('.context-divider-label')
        assert.ok(dividerLabel !== null)
        assert.match(dividerLabel.textContent ?? '', /Compacting context…/)
        assert.ok(dividerLabel.querySelector('svg.spin-slow') !== null)

        const innerHtml = host.querySelector('.timeline-inner')?.innerHTML ?? ''
        const dividerPos = innerHtml.indexOf('Compacting context…')
        const queuedPos = innerHtml.indexOf('精简完继续修改')
        assert.ok(dividerPos >= 0 && queuedPos > dividerPos)
      },
    )
  })

  test('ConversationTimeline: compacting changes keep the bottom anchor attached to the latest content', async () => {
    const baseConv = makeConversation({
      status: 'idle',
      contextUsage: { tokens: 50_000, contextWindow: 100_000, compacting: false },
    })
    const entries: ConversationEntry[] = [{ id: '1', kind: 'helmx.input', data: { text: '你好', origin: 'human' } }]
    const store = makeNoticeStore(baseConv, { conversationDetails: { [baseConv.id]: { ...baseConv, entries } } })
    const renderTimeline = (conv: ConversationSummary) =>
      e(HostStoreProviders, { value: store },
        e(ConversationTimeline, { conversation: conv, detailEntries: entries, onRequestEdit: () => {} }))

    const mounted = await mountDomRoot(renderTimeline(baseConv))
    try {
      const scroller = mounted.host.querySelector<HTMLElement>('.timeline-scroll')!
      let scrollHeight = 200
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 200 })
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => scrollHeight })

      scrollHeight = 260
      await mounted.rerender(
        renderTimeline(makeConversation({ status: 'idle',
          contextUsage: { tokens: 50_000, contextWindow: 100_000, compacting: true } })),
      )
      assert.equal(scroller.scrollTop, 260)
    } finally {
      mounted.unmount()
    }
  })

  test('Composer: status=idle && compacting=true switches to busy/stop/queue controls', async (t) => {
    const captured: CapturedRequest[] = []
    t.onTestFinished(installApiStub(captured))

    const conversation = makeConversation({
      status: 'idle',
      contextUsage: { tokens: null, contextWindow: 100_000, compacting: true },
    })
    const store = makeNoticeStore(conversation)
    await withMountedRoot(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation, prefill: null })),
      async ({ host }) => {
        const ta = await waitForComposerEditor(host)
        assert.equal(ta.placeholder, getComposerPlaceholder(true, false, enT))
        assert.ok(host.querySelector('button.composer-abort-button[aria-label="Stop the current execution"]') !== null)

        await act(async () => {
          setComposerText(ta, '精简后跟进')
        })
        assert.ok(host.querySelector('button.composer-steer-action') !== null)
        await actKey(ta, 'Enter')
        assert.equal(captured.length, 1)
        assert.equal(captured[0]!.path, '/api/conversations/1/input')
        assert.equal(captured[0]!.body?.whenBusy, 'steer')

        await typeAndSend(ta, '排队指令', { metaKey: true })
        assert.equal(captured.length, 2)
        assert.equal(captured[1]!.body?.whenBusy, 'followUp')
      },
    )
  })

  test('Composer: /compact <instructions> forwards instructions; a repeat submit at compacting=true is blocked with a notice', async (t) => {
    const captured: CapturedRequest[] = []
    t.onTestFinished(installApiStub(captured))

    const idleConv = makeConversation({ status: 'idle',
      contextUsage: { tokens: 30_000, contextWindow: 100_000, compacting: false } })
    const store = makeNoticeStore(idleConv)
    const renderComposer = (conv: ConversationSummary) =>
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null }))

    const mounted = await mountDomRoot(renderComposer(idleConv))
    try {
      const ta = await waitForComposerEditor(mounted.host)
      await typeAndSend(ta, '/compact 保留测试与错误日志')
      assert.equal(captured.length, 1)
      assert.equal(captured[0]!.path, '/api/conversations/1/compact')
      assert.deepEqual(captured[0]!.body, { instructions: '保留测试与错误日志' })
      assert.equal(readComposerText(ta), '')
      assert.ok(store.getNotices().some((n: ToastNotice) => n.title === 'Compaction submitted'))

      await typeAndSend(ta, '/compact   ')
      assert.equal(captured.length, 2)
      assert.equal(captured[1]!.path, '/api/conversations/1/compact')
      assert.equal(captured[1]!.body, undefined)

      await mounted.rerender(
        renderComposer(makeConversation({ status: 'idle',
          contextUsage: { tokens: null, contextWindow: 100_000, compacting: true } })),
      )
      const activeTa = findVisibleComposerEditor(mounted.host)!
      await typeAndSend(activeTa, '/compact 再精简一次')
      assert.equal(captured.length, 2)
      assert.equal(readComposerText(activeTa), '')
      assert.ok(
        store.getNotices().some(
          (n) =>
            n.level === 'info' &&
            n.title === 'Context compaction in progress' &&
            n.target?.kind === 'conversation' &&
            n.target.conversationId === 1,
        ),
      )
    } finally {
      mounted.unmount()
    }
  })

  test('ConversationPane: at compacting=true the menu item disables showing the in-progress copy with spinner; the timeline renders the pending divider', async () => {
    const compactCalls: string[] = []
    const activeConversations = [
      makeConversation({ id: 1, status: 'idle',
        contextUsage: { tokens: null, contextWindow: 100_000, compacting: true } }),
    ]
    const encoder = new TextEncoder()

    await withFetchStub(
      async (input, init) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        if (url === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
        if (url === '/api/events') {
          return new Response(
            hangingEventStream(
              (send) =>
                send(
                  encoder.encode(
                    `event: snapshot\ndata: ${JSON.stringify(
                      makeSnapshot({ bootId: 'test-boot', conversations: activeConversations }),
                    )}\n\n`,
                  ),
                ),
              { signal: init?.signal },
            ),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )
        }
        if (url === '/api/conversations/1/compact' && method === 'POST') {
          compactCalls.push(url)
          return jsonOk({ ok: true })
        }
        if (url === '/api/conversations/1/artifacts' && method === 'GET') return jsonOk([])
        if (/^\/api\/conversations\/1(\?|$)/.test(url) && method === 'GET') {
          return jsonOk({ ...activeConversations[0], entries: [] })
        }
        return jsonOk(method === 'GET' ? [] : {})
      },
      async () => {
        window.history.replaceState(null, '', '#/c/1')
        await withMountedRoot(e(HelmxStoreProvider, null, e(ConversationPane, { conversationId: 1 })),
          async ({ host }) => {
          await act(async () => {
            await new Promise((r) => setTimeout(r, 30))
          })
          assert.match(host.querySelector('.context-divider-label')?.textContent ?? '', /Compacting context…/)

          const menuBtn = document.querySelector<HTMLButtonElement>(
            '.pane-more-menu button[aria-label="More conversation actions"]')!
          assert.ok(menuBtn !== null)
          await act(async () => {
            menuBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
          })
          const compactItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
            el.textContent?.includes('Compacting context…'),
          )!
          assert.ok(compactItem !== undefined)
          assert.equal(compactItem.getAttribute('aria-disabled'), 'true')
          assert.ok(compactItem.querySelector('svg.spin-slow') !== null)
          await actClick(compactItem)
          assert.equal(compactCalls.length, 0)
        })
      },
    )
  })
})
