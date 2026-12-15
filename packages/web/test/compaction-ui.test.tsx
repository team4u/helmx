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
import { findVisibleComposerEditor, readComposerText, setComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { HelmxStoreProvider } from '../src/lib/HelmxStoreProvider.js'
import { ConversationTimeline } from '../src/conversation/ConversationTimeline.js'
import { Composer } from '../src/conversation/Composer.js'
import { ConversationPane } from '../src/conversation/ConversationPane.js'

const enT = createWebTranslator('en')
const e = React.createElement
class NoopResizeObserver { observe() {} unobserve() {} disconnect() {} }

describe('compaction-ui', () => {
  let savedRO: unknown
  beforeEach(() => { savedRO = globalThis.ResizeObserver; (globalThis as { ResizeObserver?: unknown }).ResizeObserver = NoopResizeObserver })
  afterEach(() => { document.body.innerHTML = ''; window.history.replaceState(null, '', '/'); (globalThis as { ResizeObserver?: unknown }).ResizeObserver = savedRO })

  const makeConv = (overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
    makeBaseConv(overrides.id ?? 1, { title: '会话 1', cwd: '/tmp', model: 'faux/faux-1', thinkingLevel: '', completionSeq: 0, createdAt: 1, updatedAt: 1, ...overrides })
  const makeStore = (conv: ConversationSummary, extra: Partial<HelmxStoreValue> = {}): HelmxExternalStore =>
    makeTestStore({ conversations: [conv], conversationDetails: { [conv.id]: { ...conv, entries: [] } }, ...extra })

  type Captured = { method: string; path: string; body: Record<string, unknown> | undefined }
  function installApiStub(captured: Captured[]) {
    return stubFetch(async (input, init) => {
      const path = String(input), method = String(init?.method ?? 'GET')
      if (path.startsWith('/api/skills/scoped/catalog')) return jsonOk({ nodeId: 'local', skills: [], shadowedNodeSkillIds: [] })
      if (path.startsWith('/api/actions/')) return jsonOk({ skills: [] })
      const body = init?.body !== undefined ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
      captured.push({ method, path, body })
      return path.endsWith('/compact') ? jsonOk({ ok: true, compacted: true }) : jsonOk({ submissionId: 'sub-1' }, 202)
    })
  }
  async function typeAndSend(ta: HTMLElement, text: string, init: KeyboardEventInit = {}) {
    await act(async () => { setComposerText(ta, text) })
    await actKey(ta, 'Enter', init)
    await act(async () => {})
  }

  test('parseCompactSlashCommand & ConversationTimeline pending divider ordering + scroll anchor', async () => {
    for (const [raw, exp] of [
      ['/compact', {}], ['/compact   ', {}], ['  /compact  ', {}],
      ['/compact 保留 API 契约', { instructions: '保留 API 契约' }], ['/compact   focus on errors  ', { instructions: 'focus on errors' }],
      ['/compactfoo', null], ['/compaction', null], ['please /compact', null], ['/new', null],
    ] as const) assert.deepEqual(parseCompactSlashCommand(raw), exp, raw)

    const conv = makeConv({ status: 'idle', contextUsage: { tokens: 50_000, contextWindow: 100_000, compacting: true } })
    const entries: ConversationEntry[] = [
      { id: '1', kind: 'helmx.input', data: { text: '先查一下日志', origin: 'human' } },
      { id: '2', kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: '已查看' }] }] },
    ]
    const live: ConversationLive = {
      conversationId: 1, text: '', tools: [], updatedAt: 10,
      queuedInputs: [{ submissionId: '12', id: 'q-1', text: '精简完继续修改', mode: 'followUp', origin: 'human', createdAt: 11 }],
    }
    const store = makeStore(conv, { conversationDetails: { 1: { ...conv, entries } }, conversationLives: { 1: live } })
    await withMountedRoot(e(HostStoreProviders, { value: store }, e(ConversationTimeline, { conversation: conv, detailEntries: entries, live, onRequestEdit: () => {} })), ({ host }) => {
      const label = host.querySelector('.context-divider-label')
      assert.ok(label !== null && /Compacting context…/.test(label.textContent ?? '') && label.querySelector('svg.spin-slow') !== null)
      const html = host.querySelector('.timeline-inner')?.innerHTML ?? ''
      assert.ok(html.indexOf('Compacting context…') >= 0 && html.indexOf('精简完继续修改') > html.indexOf('Compacting context…'))
    })

    // Bottom scroll anchor on compacting toggle
    const baseConv = makeConv({ status: 'idle', contextUsage: { tokens: 50_000, contextWindow: 100_000, compacting: false } })
    const s2 = makeStore(baseConv, { conversationDetails: { 1: { ...baseConv, entries: [entries[0]!] } } })
    const renderTl = (c: ConversationSummary) => e(HostStoreProviders, { value: s2 }, e(ConversationTimeline, { conversation: c, detailEntries: [entries[0]!], onRequestEdit: () => {} }))
    const mounted = await mountDomRoot(renderTl(baseConv))
    try {
      const scroller = mounted.host.querySelector<HTMLElement>('.timeline-scroll')!
      let scrollHeight = 200
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 200 })
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => scrollHeight })
      scrollHeight = 260
      await mounted.rerender(renderTl(conv))
      assert.equal(scroller.scrollTop, 260)
    } finally { mounted.unmount() }
  })

  test('Composer: compacting=true busy/steer/followUp + /compact instructions & repeat block', async (t) => {
    const captured: Captured[] = []
    t.onTestFinished(installApiStub(captured))

    const compactingConv = makeConv({ status: 'idle', contextUsage: { tokens: null, contextWindow: 100_000, compacting: true } })
    await withMountedRoot(e(HostStoreProviders, { value: makeStore(compactingConv) }, e(Composer, { conversation: compactingConv, prefill: null })), async ({ host }) => {
      const ta = await waitForComposerEditor(host)
      assert.ok(ta.placeholder === getComposerPlaceholder(true, false, enT) && host.querySelector('button.composer-abort-button[aria-label="Stop the current execution"]') !== null)
      await act(async () => { setComposerText(ta, '精简后跟进') })
      assert.ok(host.querySelector('button.composer-steer-action') !== null)
      await actKey(ta, 'Enter')
      assert.equal(captured.length, 1)
      assert.ok(captured[0]!.path === '/api/conversations/1/input' && captured[0]!.body?.whenBusy === 'steer')
      await typeAndSend(ta, '排队指令', { metaKey: true })
      assert.equal(captured.length, 2)
      assert.equal(captured[1]!.body?.whenBusy, 'followUp')
    })

    captured.length = 0
    const idleConv = makeConv({ status: 'idle', contextUsage: { tokens: 30_000, contextWindow: 100_000, compacting: false } })
    const store = makeStore(idleConv)
    const renderComp = (c: ConversationSummary) => e(HostStoreProviders, { value: store }, e(Composer, { conversation: c, prefill: null }))
    const mounted = await mountDomRoot(renderComp(idleConv))
    try {
      const ta = await waitForComposerEditor(mounted.host)
      await typeAndSend(ta, '/compact 保留测试与错误日志')
      assert.equal(captured.length, 1)
      assert.ok(captured[0]!.path === '/api/conversations/1/compact' && readComposerText(ta) === '')
      assert.deepEqual(captured[0]!.body, { instructions: '保留测试与错误日志' })
      assert.ok(store.getNotices().some((n: ToastNotice) => n.title === 'Compaction submitted'))

      await typeAndSend(ta, '/compact   ')
      assert.equal(captured.length, 2)
      assert.ok(captured[1]!.path === '/api/conversations/1/compact' && captured[1]!.body === undefined)

      await mounted.rerender(renderComp(compactingConv))
      const activeTa = findVisibleComposerEditor(mounted.host)!
      await typeAndSend(activeTa, '/compact 再精简一次')
      assert.ok(captured.length === 2 && readComposerText(activeTa) === '')
      assert.ok(store.getNotices().some((n) => n.level === 'info' && n.title === 'Context compaction in progress' && n.target?.kind === 'conversation' && n.target.conversationId === 1))
    } finally { mounted.unmount() }
  })

  test('ConversationPane: compacting=true disables menu item with spinner and renders pending divider', async () => {
    const compactCalls: string[] = []
    const convs = [makeConv({ id: 1, status: 'idle', contextUsage: { tokens: null, contextWindow: 100_000, compacting: true } })]
    const enc = new TextEncoder()
    await withFetchStub(async (input, init) => {
      const url = String(input), method = init?.method ?? 'GET'
      if (url === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
      if (url === '/api/events') {
        return new Response(hangingEventStream((send) => send(enc.encode(`event: snapshot\ndata: ${JSON.stringify(makeSnapshot({ bootId: 'test-boot', conversations: convs }))}\n\n`)), { signal: init?.signal }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      if (url === '/api/conversations/1/compact' && method === 'POST') { compactCalls.push(url); return jsonOk({ ok: true }) }
      if (url === '/api/conversations/1/artifacts' && method === 'GET') return jsonOk([])
      if (/^\/api\/conversations\/1(\?|$)/.test(url) && method === 'GET') return jsonOk({ ...convs[0], entries: [] })
      return jsonOk(method === 'GET' ? [] : {})
    }, async () => {
      window.history.replaceState(null, '', '#/c/1')
      await withMountedRoot(e(HelmxStoreProvider, null, e(ConversationPane, { conversationId: 1 })), async ({ host }) => {
        await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
        assert.match(host.querySelector('.context-divider-label')?.textContent ?? '', /Compacting context…/)
        const menuBtn = document.querySelector<HTMLButtonElement>('.pane-more-menu button[aria-label="More conversation actions"]')!
        await act(async () => { menuBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
        const compactItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes('Compacting context…'))!
        assert.ok(compactItem !== undefined && compactItem.getAttribute('aria-disabled') === 'true' && compactItem.querySelector('svg.spin-slow') !== null)
        await actClick(compactItem)
        assert.equal(compactCalls.length, 0)
      })
    })
  })
})
