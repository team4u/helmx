/**
 * Behavior tests for the short-screen Composer fold (empty idle draft beside pending ask cards),
 * the cross-conversation accuracy of that gate, and the read-only environment telemetry row.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { Fragment, act, createElement as e } from 'react'
import { readFileSync } from 'node:fs'
import { COMPOSER_ENV_SLOT, type ConversationEntry, type ConversationSummary, type NodeInfo } from '@helmx/protocol'
import { applyEventFrame } from '../src/lib/live-state.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { actClick, actKey, actType, buttonByText, flushAct, flushMacrotask, mockMatchMedia, resetHappyDom } from './helpers/dom-harness.js'
import { composerStore, withComposerEditor, type ComposerApp } from './helpers/composer-app.js'
import { waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { deferred, makeAsk, makeConversation, makeEntry, makePlugin, makeTestStore } from './helpers/fixtures.js'

const { importBuiltinClientModule } = await import('./helpers/builtin-clients.js')
const { resetPluginClientCache, seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { conversationsApi } = await import('../src/lib/api.js')
const { ConversationAttentionHost } = await import('../src/overview/ConversationAttentionHost.js')
const { Composer } = await import('../src/conversation/Composer.js')
const { withStoreRoot } = await import('./helpers/host-store.js')
const COMPOSER_CSS = readFileSync(new URL('../src/styles/composer.css', import.meta.url), 'utf8')

const conv = (extra: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(1, { title: 'Topic 1', status: 'blocked', pendingAskCount: 1, pendingAskSince: 1, cwd: '/root/code/helm', model: 'faux/faux-1', thinkingLevel: '', createdAt: 0, updatedAt: 0, ...extra })
const ask = makeAsk({ id: 'ask-1', conversationId: 1 })
const q = <T extends HTMLElement = HTMLElement>(scope: ParentNode, selector: string) => scope.querySelector<T>(selector)
async function withPendingComposer(
  { short = true, css, entries }: { short?: boolean; css?: boolean; entries?: ConversationEntry[] },
  run?: (host: HTMLElement, ta: HTMLTextAreaElement, wrap: HTMLElement, show: ComposerApp['show']) => Promise<void>,
) {
  const conversation = conv()
  const store = composerStore(conversation, {
    pendingAsks: [ask],
    conversationDetails: entries && { 1: { ...conversation, entries } },
  })
  const media = mockMatchMedia(query => short && query.includes('max-height'))
  const style = css ? document.head.appendChild(Object.assign(document.createElement('style'), { textContent: COMPOSER_CSS })) : undefined
  try {
    await withComposerEditor(store, conversation, async ({ host, initialEditor: ta, show }) => {
      const wrap = q(host, '.composer-collapse')!
      assert.equal(wrap.getAttribute('data-collapsed'), short ? 'true' : null)
      await run?.(host, ta, wrap, show)
    })
  } finally {
    style?.remove()
    media.restore()
  }
}

describe('composer short-screen fold & env telemetry', () => {
  afterEach(() => resetHappyDom())

  test('empty idle draft folds to one row beside pending cards: Stop works without stealing focus, tap opens, draft/edit keep it open, other conversations never trigger it', async () => {
    const aborts: number[] = []
    const origAbort = conversationsApi.abort
    conversationsApi.abort = (async (id: number) => { aborts.push(id) }) as unknown as typeof conversationsApi.abort
    try {
      const entries = [makeEntry({ id: 7, kind: 'helmx.input', createdAt: 1, data: { text: 'earlier prompt', origin: 'human' } })]
      await withPendingComposer({ entries }, async (host, ta, wrap, show) => {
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

        async function checkAfterBlur(collapsed: 'true' | null) {
          await act(async () => ta.blur())
          await flushAct()
          assert.equal(wrap.getAttribute('data-collapsed'), collapsed)
        }

        // A draft keeps the composer open after blur; clearing it and leaving folds again.
        await actType(ta, 'draft text')
        await checkAfterBlur(null)
        await actType(ta, '')
        await checkAfterBlur('true')

        // Only an explicit history edit keeps the composer open while an ask is pending.
        await act(async () => ta.focus()); await flushAct()
        await actKey(ta, 'ArrowUp')
        assert.ok(q(host, '.composer-edit-banner') === null)
        await show(conv(), { text: 'earlier prompt', entryId: 7, tick: 1 })
        await waitForComposerEditor(host)
        assert.ok(q(host, '.composer-edit-banner') !== null)
        await checkAfterBlur(null)
        await actKey(ta, 'Escape')
        await checkAfterBlur('true')

        // Cross-conversation accuracy: a pending ask that belongs to another conversation never folds this composer.
        const other = conv({ id: 2, status: 'idle', pendingAskCount: 0 })
        await show(other)
        await waitForComposerEditor(host)
        assert.deepEqual([wrap.getAttribute('data-collapsed'), q(host, '.ask-dock')], [null, null])
      })
    } finally {
      conversationsApi.abort = origAbort
    }
  })

  test('folded CSS keeps textarea + send controls on one row and hides the toolbar/status row; focusing unfolds; tall viewports never fold', async () => {
    await withPendingComposer({ css: true }, async (host, ta, wrap) => {
      assert.deepEqual([
        getComputedStyle(q(host, '.composer-picker-root')!).display, getComputedStyle(q(host, '.composer-plus-trigger')!).display === 'none',
        getComputedStyle(q(host, '.composer-status-row')!).display, getComputedStyle(q(host, '.composer-box')!).flexDirection,
        getComputedStyle(q(host, 'textarea.composer-textarea')!).maxHeight, getComputedStyle(q(host, '.composer-toolbar-right')!).display,
        getComputedStyle(q(host, '.ask-dock-panel')!).display,
      ], ['none', false, 'none', 'row', '36px', 'flex', 'flex'])
      await act(async () => ta.focus()); await flushAct()
      assert.equal(wrap.getAttribute('data-collapsed'), null)
      assert.notEqual(getComputedStyle(q(host, '.composer-picker-root')!).display, 'none')
    })
    await withPendingComposer({ short: false })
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
      await withStoreRoot(store, e(Fragment, null,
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

  test('read-only env telemetry stays silent for local default cwd, flags non-default / offline remote nodes, and never replaces the editable env bar', async () => {
    const profile = { id: 'assistant', name: 'Assistant', model: 'faux/faux-1' }
    const cases: Array<{ conv: Partial<ConversationSummary>; nodes?: NodeInfo[]; expect: 'hidden' | 'nonDefault' | 'offline' | 'remote' }> = [
      { conv: {}, expect: 'hidden' },
      { conv: { cwd: '/root/code/helm/' }, expect: 'hidden' },
      { conv: { cwd: '/root/code/helm/.helmx-worktrees/helm-7e0e6e0c' }, expect: 'nonDefault' },
      { conv: { cwd: '/srv/project' }, expect: 'nonDefault' },
      { conv: { nodeId: 'gpu-box', cwd: '/srv/project' }, nodes: [{ id: 'gpu-box', kind: 'byom', hostname: 'gpu-worker-01', online: true }], expect: 'remote' },
      { conv: { nodeId: 'gpu-box', cwd: '/root/code/helm' }, nodes: [{ id: 'gpu-box', kind: 'byom', hostname: 'gpu-worker-01', online: false }], expect: 'offline' },
    ]
    for (const { conv: extra, nodes, expect } of cases) {
      const c = conv(extra)
      const store = makeTestStore({ conversations: [c], pendingAsks: [ask], profiles: [profile], nodes,
        plugins: [makePlugin({ id: 'team' })],
        uiContributions: [{ pluginId: 'team', surface: 'sidebar.item', spec: { id: 'projects', label: 'Projects', target: 'screen:team/list',
          conversationGroups: { doc: 'groups', label: 'Team', groupParam: 'id' } } }],
        pluginDocs: { 'team/groups': { revision: 1, groups: [{ id: 'a', label: 'A', nodeId: 'local', cwd: '/root/code/helm' }], byConversation: { 1: 'a' } } },
      })
      await withStoreRoot(store, <ConversationAttentionHost conversationId={c.id}><Composer conversation={c} prefill={null} /></ConversationAttentionHost>, async ({ host }) => {
        const row = q<HTMLElement>(host, '.composer-env-telemetry-row')
        if (expect === 'hidden') { assert.ok(row === null, JSON.stringify(extra)); return }
        assert.ok(row !== null, JSON.stringify(extra))
        const text = row.textContent ?? ''
        const title = row.title
        assert.ok(title.includes(profile.name))
        if (expect === 'nonDefault') assert.ok(text === c.cwd && q(host, '.composer-env-telemetry-node') === null && q(host, '.composer-env-telemetry-cwd')!.title.includes('/root/code/helm'))
        if (expect === 'remote') assert.ok(text.includes('gpu-box') && text.includes('/srv/project') && !text.includes('offline') && !text.includes('gpu-worker-01') && title.includes('gpu-box (gpu-worker-01)'))
        if (expect === 'offline') assert.ok(text.includes('gpu-box') && text.includes('offline') && text.includes('/root/code/helm'))
        assert.ok(q(host, '.composer-env-bar') === null)
      })
    }
    // Editable environment (idle conversation before the first message) keeps its fields and validation error.
    const idle = conv({ status: 'idle', pendingAskCount: 0 })
    const store = makeTestStore({ conversations: [idle], profiles: [profile], conversationDetails: { 1: { ...idle, entries: [] } } })
    await withComposerEditor(store, idle, async ({ host }) => {
      const cwdInput = q<HTMLInputElement>(host, '.composer-env-bar input[aria-label="Conversation working directory"]')!
      assert.ok(cwdInput !== null && q(host, '.composer-env-select') !== null && q(host, '.composer-env-telemetry-row') === null)
      await actType(cwdInput, 'relative/path')
      const controls = q<HTMLElement>(host, '.composer-env-actions')!
      assert.ok(buttonByText(controls, /^Save$/).disabled && !buttonByText(controls, /^Cancel$/).disabled)
      await actKey(cwdInput, 'Enter')
      assert.ok(q(host, '.composer-env-error')?.textContent?.includes('absolute path'))
    })
  })

  test.each([false, true])('环境徽标只随会话坐标查询，停用后保留宿主提示（移动端 %s）', async mobile => {
    const pluginId = 'builtin:worktree'
    const c = conv({ cwd: '/checkout' })
    const remote = conv({ id: 2, cwd: '/other', nodeId: 'remote' })
    const late = deferred<unknown>()
    const calls: unknown[] = []
    const store = composerStore(c, {
      locale: mobile ? 'zh-CN' : 'en', conversations: [c, remote],
      plugins: [makePlugin({ id: pluginId, status: 'active', clientHashes: { 'index.tsx': 'seeded' } })],
      uiContributions: [{ pluginId, surface: 'plugin.slot', spec: { id: 'worktree-badge', target: COMPOSER_ENV_SLOT, client: { module: 'index.tsx', export: 'WorktreeBadge' } } }],
      actionOverrides: { invokePluginAction: async (plugin, action, input, conversationId) => {
        calls.push([plugin, action, input, conversationId])
        if (calls.length === 2) return late.promise
        if (conversationId === 2) return { conversationId, nodeId: 'remote', cwd: remote.cwd, kind: 'linked' }
        return { conversationId, nodeId: 'local', cwd: c.cwd, kind: 'managed' }
      } },
    })
    seedPluginClientModule(pluginId, 'index.tsx', await importBuiltinClientModule(pluginId))
    const media = mockMatchMedia(query => mobile && query.includes('max-width'))
    const style = document.head.appendChild(Object.assign(document.createElement('style'), { textContent: COMPOSER_CSS }))
    try {
      await withComposerEditor(store, c, async ({ host, show, type }) => {
        const row = () => q(host, '.composer-env-telemetry-row')!
        const badge = () => q(host, '.composer-env-slot .badge')
        const label = mobile ? '工作树' : 'worktree'
        assert.equal(getComputedStyle(row()).display, 'flex')
        assert.equal(row().textContent, c.cwd + label)
        assert.ok(q(host, '.composer-env-slot button') === null)
        await type('draft')
        await type('draft more')
        assert.deepEqual(calls, [[pluginId, 'resolve_worktree', {}, c.id]])
        const moved = { ...c, cwd: '/repo-worktrees/moved' }
        await show(moved)
        assert.deepEqual([badge()?.textContent, getComputedStyle(row()).display], [undefined, 'none'])
        await show(remote)
        await act(async () => late.resolve({ conversationId: c.id, nodeId: 'local', cwd: moved.cwd, kind: 'none' }))
        assert.equal(row().textContent, 'remote' + remote.cwd + label)
        assert.equal(badge()?.title, mobile ? 'Git 关联工作树' : 'Linked Git worktree')
        // A reply about a different node must not follow a directory with the same name.
        await show({ ...remote, nodeId: 'gpu' })
        assert.equal(row().textContent, 'gpu' + remote.cwd)
        await show(remote)
        assert.equal(badge()?.textContent, label)
        const setRemoteOnline = (online: boolean) => act(async () => store.updateLive(s => ({ ...s, nodes: [{ id: 'remote', kind: 'byom', online }] })))
        await setRemoteOnline(false)
        assert.ok(badge() === null && row().textContent?.includes(mobile ? '离线' : 'offline'))
        await setRemoteOnline(true)
        assert.equal(badge()?.textContent, label)
        await act(async () => store.updateLive(s => applyEventFrame({ ...s, seq: 0 }, {
          seq: 1, event: { type: 'plugin.changed', plugin: makePlugin({ id: pluginId, enabled: false, status: 'disabled' }), ui: [] },
        })))
        assert.equal(row().textContent, 'remote' + remote.cwd)
        await show(c)
        assert.ok(q(host, '.composer-env-telemetry-row') === null)
        assert.equal(calls.length, 7)
      })
    } finally {
      style.remove()
      media.restore()
      resetPluginClientCache()
    }
  })

  test('transient overflow readings during fold or width changes never stick: empty and short drafts keep the quiet toolbar, the keyboard shortcut still opens the editor, a truly overflowing draft surfaces the button', async () => {
    await withPendingComposer({ css: true, entries: [] }, async (host, ta, wrap) => {
      const box = q(host, '.composer-box')!
      // happy-dom has no layout: drive the textarea's reported box explicitly. `transientLeft` models the mid-transition
      // box the browser reports for exactly one synchronous reading (effect time); the next frame sees the settled box.
      let transientLeft = 0
      let overflowing = false
      Object.defineProperty(ta, 'clientHeight', { configurable: true, get: () => (transientLeft > 0 || overflowing ? 20 : 34) })
      Object.defineProperty(ta, 'scrollHeight', {
        configurable: true,
        get: () => { const tall = transientLeft > 0 || overflowing; transientLeft = Math.max(0, transientLeft - 1); return tall ? 40 : 34 },
      })
      const resize = async () => {
        await act(async () => window.dispatchEvent(new Event('resize')))
        await flushAct()
        await flushMacrotask(40)
      }

      // 1. The fold applies while the browser still reports the wide box: the transient effect-time reading is not committed and the settled next-frame reading wins.
      transientLeft = 1
      await actType(ta, 'short')
      assert.equal(q(host, '.composer-expand-btn'), null)
      await flushMacrotask(40)
      assert.equal(q(host, '.composer-expand-btn'), null)

      // 2. A width switch that re-measures mid-transition ends on the settled box once the layout reports again (ResizeObserver / next resize).
      transientLeft = 1
      await resize()
      await resize()
      assert.equal(q(host, '.composer-expand-btn'), null)

      // 3. A short draft whose text really overflows the clipped box surfaces the button until the box can show it all.
      overflowing = true
      await actType(ta, 'two\nlines')
      await flushMacrotask(40)
      assert.ok(q<HTMLButtonElement>(host, '.composer-expand-btn') !== null)
      overflowing = false
      await resize()
      assert.equal(q(host, '.composer-expand-btn'), null)

      // 4. An empty draft is never long by overflow: even a persistent overflowing reading keeps the quiet toolbar,
      //    while the shortcut still opens the editor.
      overflowing = true
      await actType(ta, '')
      await resize()
      assert.deepEqual([q(host, '.composer-expand-btn'), wrap.getAttribute('data-collapsed')], [null, 'true'])
      await act(async () => window.dispatchEvent(new window.CustomEvent('helmx:shortcut', { detail: { action: 'toggle-plus-menu', panel: 'primary' } })))
      await flushMacrotask(20)
      const menu = document.body.querySelector<HTMLElement>('.composer-plus-menu')
      assert.ok(menu !== null && menu.querySelector('.composer-plus-menu-slash-item') !== null)
      await actKey(menu, 'Escape'); await flushMacrotask(20)
      assert.equal(q(host, '.composer-expand-btn'), null)
      await actKey(ta, 'E', { ctrlKey: true, shiftKey: true })
      assert.equal(box.getAttribute('data-expanded'), 'true')
    })
  })
})
