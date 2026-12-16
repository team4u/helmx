/**
 * Behavior tests for the short-screen Composer fold (empty idle draft beside pending ask cards),
 * the cross-conversation accuracy of that gate, and the read-only environment telemetry row.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { readFileSync } from 'node:fs'
import type { ConversationSummary, NodeInfo } from '@helmx/protocol'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { actClick, actKey, actType, ensureHappyDom, flushAct, flushMacrotask, mockMatchMedia, resetHappyDom } from './helpers/dom-harness.js'
import { waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { makeAsk, makeConversation, makeEntry, makeTestStore } from './helpers/fixtures.js'

ensureHappyDom()
const { conversationsApi } = await import('../src/lib/api.js')
const { Composer } = await import('../src/conversation/Composer.js')
const { withStoreRoot } = await import('./helpers/host-store.js')
const e = React.createElement
const COMPOSER_CSS = readFileSync(new URL('../src/styles/composer.css', import.meta.url), 'utf8')

const conv = (extra: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(1, { title: 'Topic 1', status: 'blocked', pendingAskCount: 1, pendingAskSince: 1, cwd: '/root/code/helm', model: 'faux/faux-1', thinkingLevel: '', createdAt: 0, updatedAt: 0, ...extra })
const ask = makeAsk({ id: 'ask-1', conversationId: 1 })
const q = <T extends HTMLElement = HTMLElement>(scope: ParentNode, selector: string) => scope.querySelector<T>(selector)
const withComposerCss = async (fn: () => Promise<void>): Promise<void> => {
  const style = Object.assign(document.createElement('style'), { textContent: COMPOSER_CSS })
  document.head.appendChild(style)
  try { await fn() } finally { style.remove() }
}

describe('composer short-screen fold & env telemetry', () => {
  afterEach(() => resetHappyDom())

  test('empty idle draft folds to one row beside pending cards: Stop works without stealing focus, tap opens, draft/edit keep it open, other conversations never trigger it', async () => {
    const mm = mockMatchMedia((query) => query.includes('max-height'))
    const aborts: number[] = []
    const origAbort = conversationsApi.abort
    conversationsApi.abort = (async (id: number) => { aborts.push(id) }) as unknown as typeof conversationsApi.abort
    try {
      const c = conv()
      const store = makeTestStore({
        conversations: [c], pendingAsks: [ask], primaryTarget: { kind: 'conversation', conversationId: 1 },
        conversationDetails: { 1: { ...c, entries: [makeEntry({ id: '7', kind: 'helmx.input', createdAt: 1, data: { text: 'earlier prompt', origin: 'human' } })] } },
      })
      await withStoreRoot(store, e(Composer, { conversation: c, prefill: null }), async ({ host, rerender }) => {
        const ta = await waitForComposerEditor(host)
        const wrap = q(host, '.composer-collapse')!
        assert.equal(wrap.getAttribute('data-collapsed'), 'true')
        assert.ok(q(host, '.ask-dock') !== null && q(host, '.composer-duration-status') === null)

        // The input body, its busy placeholder, the `+` entry and Stop stay usable inside the folded row; the model picker folds away.
        assert.deepEqual([ta.disabled, ta.readOnly, q(host, '.composer-abort-button') !== null, q(host, '.composer-plus-trigger') !== null, /steers/i.test(ta.placeholder)], [false, false, true, true, true])

        // Tapping the ask card's input (above the box) keeps native focus: the folded row never intercepts pointers outside its own box.
        const askInput = q<HTMLInputElement>(host, '.ask-dock input.input')!
        const askPointer = new PointerEvent('pointerdown', { bubbles: true, cancelable: true })
        await act(async () => askInput.dispatchEvent(askPointer))
        await flushAct()
        assert.deepEqual([askPointer.defaultPrevented, document.activeElement, wrap.getAttribute('data-collapsed')], [false, askInput, 'true'])
        const foldBtnPointer = new PointerEvent('pointerdown', { bubbles: true, cancelable: true })
        await act(async () => q(host, '.ask-dock-collapse-btn')!.dispatchEvent(foldBtnPointer))
        assert.ok(!foldBtnPointer.defaultPrevented && document.activeElement === askInput)

        // Stop works from the folded row and never steals focus from the ask card the user is answering.
        const stop = q(host, '.composer-abort-button')!
        const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
        await act(async () => stop.dispatchEvent(mouseDown))
        assert.ok(mouseDown.defaultPrevented && document.activeElement === askInput)
        await actClick(stop)
        assert.deepEqual([aborts, wrap.getAttribute('data-collapsed'), document.activeElement], [[1], 'true', askInput])

        // Ctrl+; keeps working while folded: the `+` trigger is still in the row, the menu opens and the composer unfolds for it.
        await act(async () => window.dispatchEvent(new window.CustomEvent('helmx:shortcut', { detail: { action: 'toggle-plus-menu', panel: 'primary' } })))
        await flushMacrotask(20)
        const menu = document.body.querySelector<HTMLElement>('.composer-plus-menu')
        assert.deepEqual([menu !== null, wrap.getAttribute('data-collapsed'), menu?.contains(document.activeElement)], [true, null, true])
        await actKey(menu, 'Escape'); await flushMacrotask(20)
        // Escape closes the menu and hands focus back to the `+` trigger: the composer stays open while focus is inside it, folds again on blur.
        const plusTrigger = q<HTMLButtonElement>(host, '.composer-plus-trigger')!
        assert.ok(document.body.querySelector('.composer-plus-menu') === null && wrap.getAttribute('data-collapsed') === null && document.activeElement === plusTrigger)
        await act(async () => plusTrigger.blur()); await flushAct()
        assert.equal(wrap.getAttribute('data-collapsed'), 'true')

        // Tapping the folded input row focuses the textarea and unfolds the full composer (toolbar + status row).
        await act(async () => ta.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true })))
        await flushAct()
        assert.deepEqual([wrap.getAttribute('data-collapsed'), document.activeElement === ta], [null, true])

        // A draft keeps the composer open after blur; clearing it and leaving folds again.
        await actType(ta, 'draft text')
        await act(async () => ta.blur()); await flushAct()
        assert.equal(wrap.getAttribute('data-collapsed'), null)
        await actType(ta, '')
        await act(async () => ta.blur()); await flushAct()
        assert.equal(wrap.getAttribute('data-collapsed'), 'true')

        // Editing a history entry (ArrowUp recall on an empty draft) keeps the full composer; cancelling edit folds again.
        await act(async () => ta.focus()); await flushAct()
        await actKey(ta, 'ArrowUp')
        await waitForComposerEditor(host)
        assert.ok(q(host, '.composer-edit-banner') !== null)
        await act(async () => ta.blur()); await flushAct()
        assert.equal(wrap.getAttribute('data-collapsed'), null)
        await actKey(ta, 'Escape')
        await act(async () => ta.blur()); await flushAct()
        assert.equal(wrap.getAttribute('data-collapsed'), 'true')

        // Cross-conversation accuracy: a pending ask that belongs to another conversation never folds this composer.
        const other = conv({ id: 2, status: 'idle', pendingAskCount: 0 })
        await rerender(e(Composer, { conversation: other, prefill: null }))
        await waitForComposerEditor(host)
        assert.deepEqual([wrap.getAttribute('data-collapsed'), q(host, '.ask-dock')], [null, null])
      })
    } finally {
      conversationsApi.abort = origAbort
      mm.restore()
    }
  })

  test('folded CSS keeps textarea + send controls on one row and hides the toolbar/status row; focusing unfolds; tall viewports never fold', async () => {
    const mm = mockMatchMedia((query) => query.includes('max-height'))
    try {
      const c = conv()
      const store = makeTestStore({ conversations: [c], pendingAsks: [ask] })
      await withComposerCss(() => withStoreRoot(store, e(Composer, { conversation: c, prefill: null }), async ({ host }) => {
        await waitForComposerEditor(host)
        const wrap = q(host, '.composer-collapse')!
        assert.equal(wrap.getAttribute('data-collapsed'), 'true')
        assert.deepEqual([
          getComputedStyle(q(host, '.composer-picker-root')!).display, getComputedStyle(q(host, '.composer-plus-trigger')!).display === 'none',
          getComputedStyle(q(host, '.composer-status-row')!).display, getComputedStyle(q(host, '.composer-box')!).flexDirection,
          getComputedStyle(q(host, 'textarea.composer-textarea')!).maxHeight, getComputedStyle(q(host, '.composer-toolbar-right')!).display,
          getComputedStyle(q(host, '.ask-dock-panel')!).display,
        ], ['none', false, 'none', 'row', '36px', 'flex', 'flex'])
        await act(async () => q(host, 'textarea.composer-textarea')!.focus()); await flushAct()
        assert.equal(wrap.getAttribute('data-collapsed'), null)
        assert.notEqual(getComputedStyle(q(host, '.composer-picker-root')!).display, 'none')
      }))
    } finally {
      mm.restore()
    }
    const tall = mockMatchMedia(() => false)
    try {
      const c = conv()
      const store = makeTestStore({ conversations: [c], pendingAsks: [ask] })
      await withStoreRoot(store, e(Composer, { conversation: c, prefill: null }), async ({ host }) => {
        await waitForComposerEditor(host)
        assert.equal(q(host, '.composer-collapse')!.getAttribute('data-collapsed'), null)
      })
    } finally {
      tall.restore()
    }
  })

  test('Ctrl+; while folded goes through the host dispatcher: opens the `+` menu from the ask input, stays open after Esc, and ignores a background panel', async () => {
    const mm = mockMatchMedia((query) => query.includes('max-height'))
    const { useGlobalShortcuts } = await import('../src/lib/use-global-shortcuts.js')
    function Shortcuts({ store }: { store: HelmxExternalStore }): null { useGlobalShortcuts(store); return null }
    try {
      const [c, splitConv] = [conv(), conv({ id: 2 })]
      const store = makeTestStore({
        conversations: [c, splitConv], pendingAsks: [ask, makeAsk({ id: 'ask-2', conversationId: 2 })],
        primaryTarget: { kind: 'conversation', conversationId: 1 },
      })
      await withStoreRoot(store, e(React.Fragment, null,
        e(Shortcuts, { store }),
        e(Composer, { conversation: c, prefill: null }),
        e('div', { 'data-helmx-panel': 'split' }, e(Composer, { conversation: splitConv, prefill: null, isSplit: true })),
      ), async ({ host }) => {
        const [primary, split] = [q<HTMLElement>(host, '.composer-collapse')!, q<HTMLElement>(host, '[data-helmx-panel="split"] .composer-collapse')!]
        assert.deepEqual([primary.getAttribute('data-collapsed'), split.getAttribute('data-collapsed')], ['true', 'true'])

        // Real Ctrl+; keydown from the focused ask input: the host dispatcher routes to the active panel's visible `+`.
        const askInput = q<HTMLInputElement>(primary, '.ask-dock input.input')!
        await act(async () => askInput.focus())
        const keydown = new KeyboardEvent('keydown', { key: ';', ctrlKey: true, bubbles: true, cancelable: true })
        await act(async () => askInput.dispatchEvent(keydown))
        await flushMacrotask(20)
        const menu = document.body.querySelector<HTMLElement>('.composer-plus-menu')
        assert.ok(keydown.defaultPrevented && menu !== null && menu.contains(document.activeElement))
        assert.deepEqual([document.body.querySelectorAll('.composer-plus-menu').length, primary.getAttribute('data-collapsed'), split.getAttribute('data-collapsed')], [1, null, 'true'])

        // Escape: menu closes, focus returns to the `+` trigger (inside the input box) so the composer stays open; the background panel never opened.
        await actKey(menu, 'Escape'); await flushMacrotask(20)
        assert.deepEqual([document.body.querySelector('.composer-plus-menu'), document.activeElement === q(primary, '.composer-plus-trigger'), primary.getAttribute('data-collapsed'), split.getAttribute('data-collapsed')], [null, true, null, 'true'])
      })
    } finally {
      mm.restore()
    }
  })

  test('read-only env telemetry stays silent for local default cwd, flags worktree / non-default / offline remote nodes, and never replaces the editable env bar', async () => {
    const profile = { id: 'assistant', name: 'Assistant', model: 'faux/faux-1', cwd: '/root/code/helm' }
    const cases: Array<{ conv: Partial<ConversationSummary>; nodes?: NodeInfo[]; expect: 'hidden' | 'worktree' | 'nonDefault' | 'offline' | 'remote' }> = [
      { conv: {}, expect: 'hidden' },
      { conv: { cwd: '/root/code/helm/' }, expect: 'hidden' },
      { conv: { cwd: '/root/code/helm/.helmx-worktrees/helm-7e0e6e0c' }, expect: 'worktree' },
      { conv: { cwd: '/srv/project' }, expect: 'nonDefault' },
      { conv: { nodeId: 'gpu-box', cwd: '/srv/project' }, nodes: [{ id: 'gpu-box', kind: 'byom', hostname: 'gpu-worker-01', online: true }], expect: 'remote' },
      { conv: { nodeId: 'gpu-box', cwd: '/root/code/helm' }, nodes: [{ id: 'gpu-box', kind: 'byom', hostname: 'gpu-worker-01', online: false }], expect: 'offline' },
    ]
    for (const { conv: extra, nodes, expect } of cases) {
      const c = conv(extra)
      const store = makeTestStore({ conversations: [c], pendingAsks: [ask], profiles: [profile], nodes })
      await withStoreRoot(store, e(Composer, { conversation: c, prefill: null }), async ({ host }) => {
        await waitForComposerEditor(host)
        const row = q<HTMLElement>(host, '.composer-env-telemetry-row')
        if (expect === 'hidden') { assert.ok(row === null, JSON.stringify(extra)); return }
        assert.ok(row !== null, JSON.stringify(extra))
        const text = row.textContent ?? ''
        const title = row.title
        if (expect === 'worktree') assert.deepEqual([text.includes('工作树') || text.includes('worktree'), text.includes('/root/code/helm/.helmx-worktrees/helm-7e0e6e0c'), row.getAttribute('data-worktree')], [true, true, 'true'])
        if (expect === 'nonDefault') assert.ok(text.includes('/srv/project') && q(host, '.composer-env-telemetry-node') === null && q(host, '.composer-env-telemetry-cwd')!.title.includes('/root/code/helm'))
        if (expect === 'remote') assert.ok(text.includes('gpu-box') && text.includes('/srv/project') && !text.includes('offline') && !text.includes('gpu-worker-01') && title.includes('gpu-box (gpu-worker-01)'))
        if (expect === 'offline') assert.ok(text.includes('gpu-box') && text.includes('offline') && text.includes('/root/code/helm'))
        assert.ok(q(host, '.composer-env-bar') === null)
      })
    }
    // Editable environment (idle conversation before the first message) keeps its fields and validation error.
    const idle = conv({ status: 'idle', pendingAskCount: 0 })
    const store = makeTestStore({ conversations: [idle], profiles: [profile], conversationDetails: { 1: { ...idle, entries: [] } } })
    await withStoreRoot(store, e(Composer, { conversation: idle, prefill: null }), async ({ host }) => {
      await waitForComposerEditor(host)
      const cwdInput = q<HTMLInputElement>(host, '.composer-env-bar input[aria-label="Conversation working directory"]')!
      assert.ok(cwdInput !== null && q(host, '.composer-env-select') !== null && q(host, '.composer-env-telemetry-row') === null)
      await actType(cwdInput, 'relative/path')
      assert.ok(q<HTMLButtonElement>(host, '.composer-env-actions button')!.disabled)
      await actKey(cwdInput, 'Enter')
      assert.ok(q(host, '.composer-env-error')?.textContent?.includes('absolute path'))
    })
  })

  test('transient overflow readings during fold or width changes never stick: empty and short drafts keep the quiet toolbar, `+` / Shift+E still open the editor, a truly overflowing draft surfaces the button', async () => {
    const mm = mockMatchMedia((query) => query.includes('max-height'))
    try {
      await withComposerCss(async () => {
        const c = conv()
        const store = makeTestStore({ conversations: [c], pendingAsks: [ask], primaryTarget: { kind: 'conversation', conversationId: 1 }, conversationDetails: { 1: { ...c, entries: [] } } })
        await withStoreRoot(store, e(Composer, { conversation: c, prefill: null }), async ({ host }) => {
          const ta = await waitForComposerEditor(host)
          const wrap = q(host, '.composer-collapse')!
          const box = q(host, '.composer-box')!
          assert.equal(wrap.getAttribute('data-collapsed'), 'true')
          // happy-dom has no layout: drive the textarea's reported box explicitly. `transientLeft` models the mid-transition
          // box the browser reports for exactly one synchronous reading (effect time); the next frame sees the settled box.
          let transientLeft = 0
          let overflowing = false
          Object.defineProperty(ta, 'clientHeight', { configurable: true, get: () => (transientLeft > 0 || overflowing ? 20 : 34) })
          Object.defineProperty(ta, 'scrollHeight', {
            configurable: true,
            get: () => { const tall = transientLeft > 0 || overflowing; transientLeft = Math.max(0, transientLeft - 1); return tall ? 40 : 34 },
          })
          const resize = async (): Promise<void> => { await act(async () => window.dispatchEvent(new Event('resize'))); await flushAct() }

          // 1. The fold applies while the browser still reports the wide box: the transient effect-time reading is not committed and the settled next-frame reading wins.
          transientLeft = 1
          await actType(ta, 'short')
          assert.equal(q(host, '.composer-expand-btn'), null)
          await flushMacrotask(40)
          assert.equal(q(host, '.composer-expand-btn'), null)

          // 2. A width switch that re-measures mid-transition ends on the settled box once the layout reports again (ResizeObserver / next resize).
          transientLeft = 1
          await resize(); await flushMacrotask(40)
          await resize(); await flushMacrotask(40)
          assert.equal(q(host, '.composer-expand-btn'), null)

          // 3. A short draft whose text really overflows the clipped box surfaces the button until the box can show it all.
          overflowing = true
          await actType(ta, 'two\nlines')
          await flushMacrotask(40)
          assert.ok(q<HTMLButtonElement>(host, '.composer-expand-btn') !== null)
          overflowing = false
          await resize(); await flushMacrotask(40)
          assert.equal(q(host, '.composer-expand-btn'), null)

          // 4. An empty draft is never long by overflow: even a persistent overflowing reading keeps the quiet toolbar,
          //    while the `+` menu and Shift+E still open the editor.
          overflowing = true
          await actType(ta, '')
          await resize(); await flushMacrotask(40)
          assert.deepEqual([q(host, '.composer-expand-btn'), wrap.getAttribute('data-collapsed')], [null, 'true'])
          await act(async () => window.dispatchEvent(new window.CustomEvent('helmx:shortcut', { detail: { action: 'toggle-plus-menu', panel: 'primary' } })))
          await flushMacrotask(20)
          const menu = document.body.querySelector<HTMLElement>('.composer-plus-menu')
          assert.ok(menu !== null && menu.querySelector('.composer-plus-menu-expand-item') !== null)
          await actKey(menu, 'Escape'); await flushMacrotask(20)
          assert.equal(q(host, '.composer-expand-btn'), null)
          await actKey(ta, 'E', { ctrlKey: true, shiftKey: true })
          assert.equal(box.getAttribute('data-expanded'), 'true')
        })
      })
    } finally { mm.restore() }
  })
})
