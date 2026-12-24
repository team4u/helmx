import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test, vi } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { createPortal } from 'react-dom'
import type { ConversationSummary, PluginUiContribution, Profile } from '@helmx/protocol'
import { actClick, actEvent, actKey, flushMacrotask, flushMicrotasks, mountDomRoot, waitForCondition } from './helpers/dom-harness.js'
import { actHashChange, actPointerDown, openMenuAndClick } from './helpers/dom-interactions.js'
import { readComposerText, typeComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { createShortcutsAppHarness, dispatchWindowKey, makeShortcutConversation, modInit, type FetchHarnessOptions } from './helpers/shortcuts-harness.js'
import {
  SIDEBAR_COLLAPSED_STORAGE_KEY,
  formatModShiftShortcut,
  formatModShortcut,
  getStoredSidebarCollapsed,
  hasAnyOpenOverlay,
  hasBlockingAlertDialog,
  hasDialogOpen,
  hasNonModelPickerDialogOpen,
  hasNonPlusMenuOverlayOpen,
  hasNonProfilePickerDialogOpen,
  hasNonWorkbenchDialogOpen,
  isEditableShortcutTarget,
  isInlineInputEscapeTarget,
  persistSidebarCollapsed,
  type HelmxShortcutDetail,
} from '../src/shell/shortcuts-model.js'
import { usePanelShortcut } from '@helmx/plugin-client'
import { bindPaneShortcutScope, focusedPaneShortcutScope, PaneShortcutContext, type PaneShortcutScope } from '../src/lib/pane-shortcuts.js'
import { useGlobalShortcuts } from '../src/lib/use-global-shortcuts.js'
import { useFocusComposerShortcut } from '../src/conversation/conversation-stores.js'
import { makeTestStore } from './helpers/fixtures.js'
import type { HelmxStoreValue } from '../src/lib/types.js'

const { HelmxStoreProvider } = await import('../src/lib/HelmxStoreProvider.js')
const { useHelmxStore } = await import('../src/lib/store-context.js')
const { App } = await import('../src/App.js')

const harness = createShortcutsAppHarness(undefined, App)
let capturedStore: HelmxStoreValue | undefined

const PLAN_CMD_UI: PluginUiContribution[] = [{
  pluginId: 'ext:plan-like', surface: 'commandPalette',
  spec: { id: 'toggle-mode', title: { en: 'Toggle Plan mode', 'zh-CN': '切换计划模式' }, shortcut: 'Ctrl+.', actionId: 'toggle', scope: {} },
}]

function ShortcutHarness(): React.ReactNode {
  const store = useHelmxStore()
  capturedStore = store
  return (
    <div data-testid="shortcut-harness">
      <div data-helmx-panel="primary" tabIndex={-1} onPointerDownCapture={() => store.setFocusedPanel?.('primary')} onFocusCapture={() => store.setFocusedPanel?.('primary')}>
        <input data-testid="primary-input" type="text" />
      </div>
      {store.rightOpen && (
        <div data-helmx-panel="split" tabIndex={-1} onPointerDownCapture={() => store.setFocusedPanel?.('split')} onFocusCapture={() => store.setFocusedPanel?.('split')}>
          <input data-testid="split-input" type="text" />
        </div>
      )}
      <div data-testid="esc-consumer" onKeyDown={(e) => { if (e.key === 'Escape') e.stopPropagation() }}>
        <input data-testid="esc-consumer-input" type="text" />
      </div>
    </div>
  )
}

async function mountProvider(hash: string, options: FetchHarnessOptions & { escAbortWindowMs?: number } = {}): Promise<HelmxStoreValue> {
  capturedStore = undefined
  await harness.mountElement(
    hash,
    <HelmxStoreProvider {...(options.escAbortWindowMs !== undefined ? { escAbortWindowMs: options.escAbortWindowMs } : {})}>
      <ShortcutHarness />
    </HelmxStoreProvider>,
    () => capturedStore !== undefined && capturedStore.authReady && (options.authenticated === false || (capturedStore.sseConnected && capturedStore.profilesLoaded)),
    options,
  )
  assert.ok(capturedStore)
  return capturedStore
}

async function withShortcutListener(fn: (fired: HelmxShortcutDetail[]) => Promise<void> | void): Promise<void> {
  const fired: HelmxShortcutDetail[] = []
  const listener = (ev: Event) => fired.push((ev as CustomEvent<HelmxShortcutDetail>).detail)
  window.addEventListener('helmx:shortcut', listener)
  try { await fn(fired) } finally { window.removeEventListener('helmx:shortcut', listener) }
}

function appendDom(html: string): HTMLElement {
  const wrap = document.createElement('div')
  wrap.innerHTML = html
  const el = wrap.firstElementChild as HTMLElement
  document.body.appendChild(el)
  return el
}

async function withDom<T>(html: string, fn: (el: HTMLElement) => Promise<T> | T): Promise<T> {
  const el = appendDom(html)
  try { return await fn(el) } finally { el.remove() }
}

const waitWbReady = () =>
  harness.getHost()?.querySelector('[data-helmx-panel="split"]') !== null &&
  harness.getHost()?.querySelector('[data-helmx-panel="primary"] [data-composer-draft-managed="true"]') !== null &&
  document.querySelector('.helmx-workbench-view') !== null &&
  harness.getArtifactRequests().includes(1)

describe('helmx-store-shortcuts', () => {
  afterEach(() => {
    harness.cleanup()
    capturedStore = undefined
  })

  test('scoped shortcuts dispatch to one primary pane and cycle nested and portalled regions', async () => {
    const store = makeTestStore({ authenticated: true, primaryTarget: { kind: 'conversation', conversationId: 1 } })
    const calls: string[] = []
    const target = { kind: 'conversation', conversationId: 2 } as const
    const group: PaneShortcutScope = { id: 'group:two', target, close: () => calls.push('close-group') }
    const floating: PaneShortcutScope = {
      id: 'float:two', target, close: () => calls.push('close-float'),
      restore: () => calls.push('restore-float'), workbench: () => calls.push('workbench-float'),
    }
    let unbind = () => {}
    function focusScope(scope?: PaneShortcutScope) {
      unbind()
      unbind = scope ? bindPaneShortcutScope(store, scope) : () => {}
    }
    function PaneInput({ label }: { label: string }) {
      const ref = React.useRef<HTMLTextAreaElement>(null)
      useFocusComposerShortcut({ textareaRef: ref })
      usePanelShortcut(ref, 'toggle-model-picker', () => { calls.push(`model:${label}`) })
      usePanelShortcut(ref, 'toggle-next-turn-picker', () => { calls.push(`next:${label}`); return true })
      usePanelShortcut(ref, 'toggle-process-groups', () => { calls.push(`process:${label}`) })
      usePanelShortcut(ref, 'toggle-outline', () => { calls.push(`outline:${label}`); return true })
      return <textarea ref={ref} aria-label={label} />
    }
    function Panes() {
      useGlobalShortcuts(store)
      return <>
        <div data-helmx-panel="primary">
          <div data-pane-id={group.id} data-helmx-panel="primary" onFocus={() => focusScope(group)}>
            <PaneShortcutContext.Provider value={group.id}><PaneInput label="group" /></PaneShortcutContext.Provider>
          </div>
          <div data-pane-id="group:hidden" data-helmx-panel="primary" hidden><button>Hidden</button></div>
          <div onFocus={() => focusScope()}><PaneInput label="main" /></div>
        </div>
        {createPortal(<div role="dialog" data-pane-id={floating.id} data-helmx-panel="primary" onFocus={() => focusScope(floating)}>
          <PaneShortcutContext.Provider value={floating.id}><PaneInput label="float" /></PaneShortcutContext.Provider>
        </div>, document.body)}
      </>
    }
    const mounted = await mountDomRoot(<Panes />)
    try {
      const main = document.querySelector<HTMLTextAreaElement>('[aria-label="main"]')!
      const tile = document.querySelector<HTMLTextAreaElement>('[aria-label="group"]')!
      const float = document.querySelector<HTMLTextAreaElement>('[aria-label="float"]')!
      act(() => main.focus())
      assert.equal(dispatchWindowKey({ key: 'F6' }, main).defaultPrevented, true)
      assert.ok(document.activeElement === tile)
      assert.equal(focusedPaneShortcutScope(store)?.id, group.id)
      dispatchWindowKey({ key: 'l', ctrlKey: true }, tile)
      dispatchWindowKey({ key: 'l', ctrlKey: true, shiftKey: true }, tile)
      dispatchWindowKey({ key: 'o', ctrlKey: true }, tile)
      assert.equal(dispatchWindowKey(modInit('g'), tile).defaultPrevented, true)
      assert.equal(dispatchWindowKey(modInit('j'), tile).defaultPrevented, false)
      dispatchWindowKey({ key: 'w', altKey: true }, tile)

      dispatchWindowKey({ key: 'F6' }, tile)
      assert.ok(document.activeElement === float)
      assert.equal(focusedPaneShortcutScope(store)?.id, floating.id)
      act(() => float.blur())
      assert.equal(dispatchWindowKey(modInit('i')).defaultPrevented, true)
      assert.ok(document.activeElement === float)
      dispatchWindowKey(modInit('j'), float)
      dispatchWindowKey({ key: 'Escape' }, float)
      dispatchWindowKey({ key: 'w', altKey: true }, float)
      assert.deepEqual(calls, ['model:group', 'next:group', 'process:group', 'outline:group', 'close-group', 'workbench-float', 'restore-float', 'close-float'])
      assert.equal(store.getRightOpen(), false)
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })

      // From a portal outside the registered region, the focused scope anchors reverse traversal.
      await withDom('<button>Portal focus</button>', (portalButton) => {
        act(() => portalButton.focus())
        dispatchWindowKey({ key: 'F6', shiftKey: true }, portalButton)
        assert.ok(document.activeElement === tile)
      })
      dispatchWindowKey({ key: 'F6', shiftKey: true }, tile)
      assert.ok(document.activeElement === main)
      assert.equal(focusedPaneShortcutScope(store), undefined)
      dispatchWindowKey({ key: 'l', ctrlKey: true }, main)
      assert.equal(calls.at(-1), 'model:main')
    } finally {
      unbind()
      mounted.unmount()
    }
  })

  test('plugin shortcut targeting follows the bound screen even over a different primary screen', async () => {
    const store = makeTestStore({
      authenticated: true,
      primaryTarget: { kind: 'screen', pluginId: 'ext:preview', screenId: 'library' },
      uiContributions: [{
        pluginId: 'ext:preview', surface: 'commandPalette',
        spec: { id: 'find', title: 'Find', screenIds: ['reader'], shortcut: 'N', target: 'command:find' },
      }],
    })
    function Shortcuts() { useGlobalShortcuts(store); return null }
    const mounted = await mountDomRoot(<Shortcuts />)
    let unbind = () => {}
    try {
      await withShortcutListener((details) => {
        assert.equal(dispatchWindowKey({ key: 'n' }).defaultPrevented, false)
        const scope = { id: 'float:reader', target: { kind: 'screen' as const, pluginId: 'ext:preview', screenId: 'reader' }, close: () => {} }
        unbind = bindPaneShortcutScope(store, scope)
        assert.equal(dispatchWindowKey({ key: 'n' }).defaultPrevented, true)
        assert.deepEqual(details, [{ action: 'run-plugin-command', panel: 'primary', paneId: 'float:reader', pluginId: 'ext:preview', commandId: 'find' }])
        scope.target = { ...scope.target, screenId: 'library' }
        assert.equal(dispatchWindowKey({ key: 'n' }).defaultPrevented, false)
        unbind()
        assert.equal(dispatchWindowKey({ key: 'n' }).defaultPrevented, false)
      })
    } finally {
      unbind()
      mounted.unmount()
    }
  })

  test('Escape confirmation belongs to the focused binding even for two copies of the same conversation', async () => {
    const conversations = [makeShortcutConversation(1, { status: 'working' }), makeShortcutConversation(2, { status: 'working' })]
    harness.installFetch({ conversations })
    const store = makeTestStore({ authenticated: true, conversations, primaryTarget: { kind: 'conversation', conversationId: 1 } })
    function Shortcuts() { useGlobalShortcuts(store); return null }
    const mounted = await mountDomRoot(<Shortcuts />)
    const target = { kind: 'conversation', conversationId: 2 } as const
    // The integration store reconciles the prompt against the focused pane's target.
    const reconcile = vi.spyOn(store.navActions, 'reconcileEscAbort').mockImplementation(() => {})
    const unbindGroup = bindPaneShortcutScope(store, { id: 'group:two', target, close: () => {} })
    let unbindFloat = () => {}
    try {
      assert.equal(dispatchWindowKey({ key: 'Escape' }).defaultPrevented, true)
      assert.ok(store.getNotices().some((notice) => notice.target?.kind === 'conversation' && notice.target.conversationId === 2))
      unbindFloat = bindPaneShortcutScope(store, { id: 'float:two', target, close: () => {} })
      unbindGroup()
      assert.equal(focusedPaneShortcutScope(store)?.id, 'float:two')
      assert.equal(dispatchWindowKey({ key: 'Escape' }).defaultPrevented, true)
      assert.deepEqual(harness.getAbortCalls(), [])
      assert.equal(dispatchWindowKey({ key: 'Escape' }).defaultPrevented, true)
      await waitForCondition(() => harness.getAbortCalls().length === 1)
      assert.deepEqual(harness.getAbortCalls(), [2])
    } finally {
      unbindFloat()
      unbindGroup()
      reconcile.mockRestore()
      mounted.unmount()
    }
  })

  test('shortcuts-model DOM/localStorage helpers: persistence, editable targets, overlay/dialog/inline-input guards', async () => {
    persistSidebarCollapsed(true)
    assert.deepEqual([window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY), getStoredSidebarCollapsed()], ['1', true])
    persistSidebarCollapsed(false)
    assert.deepEqual([window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY), getStoredSidebarCollapsed()], ['0', false])
    window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, 'true')
    assert.equal(getStoredSidebarCollapsed(), true)

    assert.equal(hasNonPlusMenuOverlayOpen(), false)
    await withDom('<div data-radix-popper-content-wrapper=""><div role="menu" class="composer-plus-menu"></div></div>', async () => {
      assert.equal(hasNonPlusMenuOverlayOpen(), false)
      await withDom('<div role="menu" class="other-menu"></div>', () => { assert.equal(hasNonPlusMenuOverlayOpen(), true) })
      await withDom('<div role="listbox"></div>', () => { assert.deepEqual([hasNonPlusMenuOverlayOpen(), hasAnyOpenOverlay(null, false)], [true, true]) })
    })

    for (const [hostCls, popCls] of [['helmx-workbench-view', 'helmx-select-popover'], ['helmx-pane', 'composer-popover']] as const) {
      await withDom(`<div class="${hostCls}"><div class="chg-files-list" role="listbox"></div></div>`, (box) => {
        assert.deepEqual([hasNonPlusMenuOverlayOpen(), hasAnyOpenOverlay(null, false)], [false, false])
        const pop = Object.assign(document.createElement('div'), { className: popCls, innerHTML: '<div role="listbox"></div>' })
        box.appendChild(pop)
        assert.deepEqual([hasNonPlusMenuOverlayOpen(), hasAnyOpenOverlay(null, false)], [true, true])
      })
    }

    await withDom('<div role="dialog" class="right-stage-overlay-dialog"><div class="helmx-workbench-view"><div role="listbox"></div></div></div>', () => {
      assert.deepEqual([hasNonPlusMenuOverlayOpen(), hasNonWorkbenchDialogOpen(), hasAnyOpenOverlay(null, false)], [false, false, true])
    })

    for (const html of [
      '<div class="right-stage-frame" hidden><div role="dialog">H</div><div role="alertdialog">H</div><div role="menu">H</div><div class="helmx-popover-content"><div role="listbox">H</div></div><details class="composer-extras" open><summary>M</summary></details></div>',
      '<div inert role="dialog"></div>',
      '<div class="helmx-popover-content" style="display:none"></div>',
    ]) {
      await withDom(html, () => {
        assert.deepEqual([hasAnyOpenOverlay(null, false), hasDialogOpen(), hasBlockingAlertDialog(), hasNonPlusMenuOverlayOpen(), hasNonModelPickerDialogOpen(), hasNonProfilePickerDialogOpen()],
          [false, false, false, false, false, false])
      })
    }

    await withDom('<div><input><textarea></textarea><select></select><div contenteditable="true"><span></span></div><div contenteditable="false"></div><button></button><div style="display:none"><textarea class="hid"></textarea></div><div inert><input class="inr"></div></div>', (scope) => {
      for (const [sel, exp] of [['input', true], ['textarea', true], ['select', true], ['[contenteditable="true"]', true], ['[contenteditable="true"] span', true], ['[contenteditable="false"]', false], ['button', false], ['.hid', false], ['.inr', false]] as const) {
        assert.equal(isEditableShortcutTarget(scope.querySelector(sel)), exp, sel)
      }
      assert.equal(isEditableShortcutTarget(document.createElement('input')), false)
    })

    assert.deepEqual([hasBlockingAlertDialog(), hasDialogOpen()], [false, false])
    const popoverClass = 'helmx-popover-content'
    for (const { html, guards, expected } of [
      { html: '<div role="dialog"></div>', guards: [hasDialogOpen, hasNonModelPickerDialogOpen], expected: [true, true] },
      { html: `<div role="dialog" class="${popoverClass} composer-model-popover"></div>`, guards: [hasDialogOpen, hasNonModelPickerDialogOpen, hasNonProfilePickerDialogOpen], expected: [true, false, true] },
      { html: `<div role="dialog" class="${popoverClass} composer-popover agent-standby-profile-popover"></div>`, guards: [hasDialogOpen, hasNonProfilePickerDialogOpen, hasNonModelPickerDialogOpen], expected: [true, false, true] },
      { html: '<div role="alertdialog"></div>', guards: [hasBlockingAlertDialog, hasDialogOpen], expected: [true, true] },
    ]) {
      await withDom(html, () => assert.deepEqual(guards.map((guard) => guard()), expected, html))
    }
    await withDom('<div class="pane-topbar"><input></div>', (tb) => { assert.equal(isInlineInputEscapeTarget(tb.querySelector('input')), true) })
    assert.equal(isInlineInputEscapeTarget(document.createElement('input')), false)
  })

  test('findActivePanelSearchTarget: visible input first, then the narrow-container search toggle, then the sidebar', async () => {
    const { findActivePanelSearchTarget } = await import('../src/shell/shortcuts-model.js')
    const paneHtml = (panel: string) => `<div data-helmx-panel="${panel}"><div class="screen-toolbar"><button type="button" data-search-toggle="true" aria-label="Toggle search"></button><div class="search-box" style="display: none"><input></div></div></div>`
    await withDom(`<div><aside class="helmx-sidebar"><div class="sidebar-context"><input class="sidebar-search-input"></div></aside>${paneHtml('primary')}${paneHtml('split')}</div>`, async () => {
      const paneOf = (panel: string) => document.querySelector<HTMLElement>(`[data-helmx-panel="${panel}"]`)!
      const toggleOf = (panel: string) => paneOf(panel).querySelector<HTMLButtonElement>('[data-search-toggle]')!
      const inputOf = (panel: string) => paneOf(panel).querySelector<HTMLInputElement>('.search-box input')!
      // Narrow container folds the box behind its toggle: `/` targets the toggle of the *focused*
      // panel only (it expands and focuses the input), never the other pane's controls.
      let target = findActivePanelSearchTarget('primary')
      assert.ok(target !== null && target.kind === 'toggle-button' && target.element === toggleOf('primary'))
      target = findActivePanelSearchTarget('split')
      assert.ok(target !== null && target.kind === 'toggle-button' && target.element === toggleOf('split'))
      // A visible input always wins over the toggle, again within the same pane.
      paneOf('split').querySelector<HTMLElement>('.search-box')!.style.display = ''
      target = findActivePanelSearchTarget('split')
      assert.ok(target !== null && target.kind === 'input' && target.element === inputOf('split'))
      assert.ok(findActivePanelSearchTarget('primary')?.element === toggleOf('primary'))
      // Disabled toggles are skipped like disabled inputs; with neither in the primary pane,
      // `/` falls through to the sidebar filter rather than borrowing the split pane's toggle.
      inputOf('primary').disabled = true
      toggleOf('primary').disabled = true
      target = findActivePanelSearchTarget('primary')
      assert.ok(target !== null && target.kind === 'input' && target.element.classList.contains('sidebar-search-input'))
      // A hidden pane (collapsed stage) exposes neither its input nor its toggle.
      paneOf('split').setAttribute('hidden', '')
      const hiddenSplit = findActivePanelSearchTarget('split')
      assert.ok(hiddenSplit !== null && hiddenSplit.kind === 'input' && hiddenSplit.element.classList.contains('sidebar-search-input'))
    })
  })

  test('HelmxStoreProvider: unauthenticated guard, split-focus routing, Mod+K/B/J, and double-Esc misfire protection', async () => {
    // Unauthenticated ignores all global shortcuts
    await mountProvider('#/c/1', { authenticated: false })
    await withShortcutListener(async (fired) => {
      for (const init of [modInit('k'), modInit('/'), { ...modInit('o'), shiftKey: true }, modInit('b'), modInit('j'), { key: 'l', ctrlKey: true }, { key: 'o', ctrlKey: true }, { key: '.', ctrlKey: true }, { key: ';', ctrlKey: true }, { key: 'Escape' }, { key: 'Escape' }]) {
        dispatchWindowKey(init)
      }
      await flushMicrotasks()
      assert.equal(fired.length, 0)
      act(() => { window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'open-shortcuts', panel: 'primary' } })) })
      assert.deepEqual([capturedStore?.activeModal, capturedStore?.sidebarCollapsed, capturedStore?.workbenchOpen, harness.getAbortCalls().length], [null, false, false, 0])
    })
    harness.cleanup()

    // Authenticated split focus + Ctrl+L/O/./; + Mod+K/J/B
    const store = await mountProvider('#/c/1', { ui: PLAN_CMD_UI, escAbortWindowMs: 30 })
    assert.equal(store.focusedPanel, 'primary')
    await act(async () => capturedStore?.openTarget({ kind: 'conversation', conversationId: 2 }, { split: true }))
    await flushMicrotasks()
    assert.deepEqual(capturedStore?.rightTarget, { kind: 'conversation', conversationId: 2 })

    const splitInput = document.querySelector<HTMLElement>('[data-testid="split-input"]')!
    const primaryInput = document.querySelector<HTMLElement>('[data-testid="primary-input"]')!
    await actPointerDown(splitInput)
    assert.equal(capturedStore?.focusedPanel, 'split')

    await withShortcutListener(async (fired) => {
      for (const key of ['l', 'o', '.', ';']) assert.equal(dispatchWindowKey({ key, ctrlKey: true }).defaultPrevented, true)
      assert.deepEqual(fired, [
        { action: 'toggle-model-picker', panel: 'split' },
        { action: 'toggle-process-groups', panel: 'split' },
        { action: 'run-plugin-command', panel: 'split', pluginId: 'ext:plan-like', commandId: 'toggle-mode' },
        { action: 'toggle-plus-menu', panel: 'split' },
      ])

      const claimTempModel = (event: Event) => {
        if ((event as CustomEvent<HelmxShortcutDetail>).detail.action === 'toggle-next-turn-picker') event.preventDefault()
      }
      window.addEventListener('helmx:shortcut', claimTempModel)
      try {
        assert.equal(dispatchWindowKey({ key: 'L', ctrlKey: true, shiftKey: true }).defaultPrevented, true)
        assert.deepEqual(fired.at(-1), { action: 'toggle-next-turn-picker', panel: 'split' })
      } finally { window.removeEventListener('helmx:shortcut', claimTempModel) }

      await withDom('<div role="menu" class="composer-plus-menu"></div>', () => {
        const n = fired.length
        assert.equal(dispatchWindowKey({ key: ';', ctrlKey: true }).defaultPrevented, true)
        assert.deepEqual(fired.slice(n), [{ action: 'toggle-plus-menu', panel: 'split' }])
      })
      await withDom('<div role="listbox"></div>', () => {
        const n = fired.length
        assert.deepEqual([dispatchWindowKey({ key: ';', ctrlKey: true }).defaultPrevented, fired.length], [false, n])
      })

      await actEvent(primaryInput, new FocusEvent('focusin', { bubbles: true }))
      assert.equal(capturedStore?.focusedPanel, 'primary')
      await actPointerDown(splitInput)
      assert.equal(capturedStore?.focusedPanel, 'split')
      await act(async () => capturedStore?.closeRightStage())
      assert.deepEqual([capturedStore?.rightTarget, capturedStore?.focusedPanel], [null, 'primary'])
      assert.equal(dispatchWindowKey({ key: 'l', ctrlKey: true }).defaultPrevented, true)
      assert.deepEqual(fired.at(-1), { action: 'toggle-model-picker', panel: 'primary' })

      await withDom('<div role="dialog" class="helmx-popover-content composer-model-popover"></div>', () => {
        const n = fired.length
        assert.deepEqual([dispatchWindowKey({ key: 'l', ctrlKey: true }).defaultPrevented, dispatchWindowKey({ key: 'o', ctrlKey: true }).defaultPrevented, dispatchWindowKey({ key: '.', ctrlKey: true }).defaultPrevented], [true, false, false])
        assert.deepEqual(fired.slice(n), [{ action: 'toggle-model-picker', panel: 'primary' }])
      })
      await withDom('<div role="dialog"></div>', () => {
        const n = fired.length
        assert.deepEqual([dispatchWindowKey({ key: 'l', ctrlKey: true }).defaultPrevented, dispatchWindowKey({ key: ';', ctrlKey: true }).defaultPrevented, fired.length], [false, false, n])
      })
    })

    // Mod+K, Mod+J (workbench + right conversation + blocked behind modal), Mod+B persistence
    dispatchWindowKey(modInit('k'))
    assert.equal(capturedStore?.activeModal?.kind, 'command-palette')
    dispatchWindowKey(modInit('k'))
    assert.equal(capturedStore?.activeModal, null)

    dispatchWindowKey(modInit('j'))
    assert.deepEqual([capturedStore?.rightOpen, capturedStore?.rightCollapsed, capturedStore?.workbenchOpen, capturedStore?.rightStage.tabs.length], [true, false, true, 1])
    dispatchWindowKey(modInit('j'))
    assert.deepEqual([capturedStore?.rightOpen, capturedStore?.rightCollapsed, capturedStore?.workbenchOpen, capturedStore?.rightStage.tabs.length], [false, true, false, 1])
    dispatchWindowKey(modInit('j'))
    assert.deepEqual([capturedStore?.rightOpen, capturedStore?.workbenchOpen], [true, true])
    await act(async () => capturedStore?.closeRightStage())

    await act(async () => capturedStore?.openRightConversation(2))
    dispatchWindowKey(modInit('j'))
    assert.deepEqual([capturedStore?.rightOpen, capturedStore?.rightCollapsed, capturedStore?.rightStage.tabs], [false, true, [{ kind: 'conversation', conversationId: 2 }]])
    dispatchWindowKey(modInit('j'))
    assert.deepEqual([capturedStore?.rightOpen, capturedStore?.rightCollapsed], [true, false])
    await act(async () => capturedStore?.closeRightStage())

    await act(async () => capturedStore?.setActiveModal({ kind: 'command-palette' }))
    dispatchWindowKey(modInit('j'))
    assert.equal(capturedStore?.workbenchOpen, false)
    await act(async () => capturedStore?.setActiveModal(null))

    dispatchWindowKey(modInit('b'))
    assert.deepEqual([capturedStore?.sidebarCollapsed, window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)], [true, '1'])
    harness.unmountOnly()
    const remounted = await mountProvider('#/c/1', { escAbortWindowMs: 30 })
    assert.equal(remounted.sidebarCollapsed, true)
    dispatchWindowKey(modInit('b'))
    assert.deepEqual([capturedStore?.sidebarCollapsed, window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)], [false, '0'])

    // Double-Esc misfire protection
    dispatchWindowKey({ key: 'Escape' })
    dispatchWindowKey({ key: 'Escape' })
    assert.deepEqual([capturedStore?.pendingEscAbortConversationId ?? null, harness.getAbortCalls().length], [null, 0])

    await act(async () => { capturedStore?.openTarget({ kind: 'conversation', conversationId: 2 }, { split: true }); capturedStore?.setFocusedPanel?.('split') })
    dispatchWindowKey({ key: 'Escape', shiftKey: true })
    dispatchWindowKey({ key: 'Escape' }, document.querySelector<HTMLElement>('[data-testid="esc-consumer-input"]')!)
    assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)

    await act(async () => capturedStore?.setActiveModal({ kind: 'command-palette' }))
    dispatchWindowKey({ key: 'Escape' })
    assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)
    await act(async () => { capturedStore?.setActiveModal(null); capturedStore?.setWorkbenchOpen(true) })
    dispatchWindowKey({ key: 'Escape' })
    assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)
    await act(async () => capturedStore?.setWorkbenchOpen(false))

    await act(async () => capturedStore?.openFilePreview({ mode: 'preview', conversationId: 1, path: 'README.md' }))
    assert.equal(capturedStore?.rightStage.previewKey, 'file:1:README.md')
    dispatchWindowKey({ key: 'Escape' })
    assert.deepEqual([capturedStore?.rightStage.previewKey, capturedStore?.rightStage.tabs.length, capturedStore?.rightStage.activeKey], [undefined, 1, 'c:2'])

    await withDom('<div role="dialog"></div>', () => {
      dispatchWindowKey({ key: 'Escape' })
      assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)
    })

    dispatchWindowKey({ key: 'Escape' })
    assert.deepEqual([capturedStore?.pendingEscAbortConversationId, harness.getAbortCalls().length], [2, 0])
    await waitForCondition(() => (capturedStore?.pendingEscAbortConversationId ?? null) === null, 1_000, 2)
    assert.equal(harness.getAbortCalls().length, 0)

    dispatchWindowKey({ key: 'Escape' })
    dispatchWindowKey({ key: 'Escape' })
    await waitForCondition(() => harness.getAbortCalls().length === 1)
    assert.deepEqual([harness.getAbortCalls(), capturedStore?.pendingEscAbortConversationId ?? null], [[2], null])
    dispatchWindowKey({ key: 'Escape' })
    assert.equal(capturedStore?.pendingEscAbortConversationId, 2)
  })

  test('Mod+/, Mod+Shift+O, Alt+[/]/W/Shift+T, bare /, Mod+G, Alt+Shift+A, Escape stack, and scoped/actionId plugin commands', async () => {
    const profiles: Profile[] = [{ id: 'assistant', name: 'Assistant' }, { id: 'coder', name: 'Coder' }]
    const conversations: ConversationSummary[] = [
      makeShortcutConversation(1, { profileId: 'coder', nodeId: 'remote-1', cwd: '/remote/repo', updatedAt: 500, status: 'working', title: '运行中主屏' }),
      makeShortcutConversation(2, { profileId: 'assistant', nodeId: 'local', cwd: '', updatedAt: 100, status: 'idle', title: '二号会话' }),
    ]
    const pluginActionCalls: string[] = []
    await mountProvider('#/overview', {
      conversations, profiles,
      ui: [
        ...PLAN_CMD_UI,
        { pluginId: 'ext:notes', surface: 'commandPalette', spec: { id: 'new-note', title: 'New Note', shortcut: 'N', screenIds: ['library'], target: 'command:new-note' } },
        { pluginId: 'ext:global-tools', surface: 'commandPalette', spec: { id: 'quick-sync', title: 'Quick Sync', shortcut: 'Ctrl+Alt+S', actionId: 'sync' } },
      ],
      onActionPost: (url) => pluginActionCalls.push(url),
    })

    // Mod+/ (incl. IME Slash, from command-palette, AlertDialog block, open-shortcuts event)
    const primaryInput = document.querySelector<HTMLInputElement>('[data-testid="primary-input"]')!
    primaryInput.focus()
    assert.equal(dispatchWindowKey(modInit('/'), primaryInput).defaultPrevented, true)
    assert.deepEqual(capturedStore?.activeModal, { kind: 'shortcuts' })
    assert.equal(dispatchWindowKey({ ...modInit('、'), code: 'Slash' }, primaryInput).defaultPrevented, true)
    assert.equal(capturedStore?.activeModal, null)

    await act(async () => capturedStore?.setActiveModal({ kind: 'command-palette' }))
    dispatchWindowKey(modInit('/'))
    assert.deepEqual(capturedStore?.activeModal, { kind: 'shortcuts' })
    await act(async () => capturedStore?.setActiveModal(null))

    await withDom('<div role="alertdialog"></div>', () => {
      assert.equal(dispatchWindowKey(modInit('/')).defaultPrevented, false)
      act(() => { window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'open-shortcuts', panel: 'primary' } })) })
      assert.equal(capturedStore?.activeModal, null)
    })
    act(() => { window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'open-shortcuts', panel: 'primary' } })) })
    assert.deepEqual(capturedStore?.activeModal, { kind: 'shortcuts' })
    await act(async () => capturedStore?.setActiveModal(null))

    // Mod+Shift+O from overview opens the first selectable role and then toggles the picker.
    assert.equal(dispatchWindowKey({ ...modInit('O'), shiftKey: true }).defaultPrevented, true)
    assert.deepEqual(capturedStore?.primaryTarget, { kind: 'agent', profileId: 'assistant' })

    await withShortcutListener(async (fired) => {
      assert.equal(dispatchWindowKey({ ...modInit('O'), shiftKey: true }).defaultPrevented, true)
      assert.deepEqual(fired, [{ action: 'toggle-profile-picker', panel: 'primary' }])
      await withDom('<div role="dialog" class="helmx-popover-content composer-popover agent-standby-profile-popover"></div>', () => {
        const n = fired.length
        assert.deepEqual([dispatchWindowKey({ ...modInit('O'), shiftKey: true }).defaultPrevented, dispatchWindowKey({ key: 'l', ctrlKey: true }).defaultPrevented, dispatchWindowKey({ key: 'o', ctrlKey: true }).defaultPrevented, dispatchWindowKey({ key: '.', ctrlKey: true }).defaultPrevented], [true, false, false, false])
        assert.deepEqual(fired.slice(n), [{ action: 'toggle-profile-picker', panel: 'primary' }])
      })
      await withDom('<div role="dialog" class="helmx-popover-content composer-model-popover"></div>', () => {
        const n = fired.length
        assert.deepEqual([dispatchWindowKey({ ...modInit('O'), shiftKey: true }).defaultPrevented, fired.length], [false, n])
      })

      // The recently updated Coder conversation still opens the fallback Assistant standby.
      await act(async () => capturedStore?.openTarget({ kind: 'conversation', conversationId: 1 }))
      assert.equal(dispatchWindowKey({ ...modInit('O'), shiftKey: true }).defaultPrevented, true)
      assert.deepEqual(capturedStore?.primaryTarget, { kind: 'agent', profileId: 'assistant' })
      let n = fired.length
      assert.equal(dispatchWindowKey({ key: '。', code: 'Period', ctrlKey: true }).defaultPrevented, true)
      assert.deepEqual(fired.slice(n), [{ action: 'run-plugin-command', panel: 'primary', pluginId: 'ext:plan-like', commandId: 'toggle-mode' }])
      n = fired.length
      assert.deepEqual([dispatchWindowKey({ key: 'm', ctrlKey: true, shiftKey: true }).defaultPrevented, fired.length], [false, n])

      // Strict Mod, Mod+G (single cancelable dispatch to the focused panel; consumed only when claimed), Alt+Shift+A
      await act(async () => capturedStore?.openTarget({ kind: 'conversation', conversationId: 1 }))
      assert.deepEqual([dispatchWindowKey({ key: 'k', metaKey: true }).defaultPrevented, capturedStore?.activeModal], [false, null])
      // No outline mounted in this harness: one dispatch, key left to the browser.
      n = fired.length
      assert.deepEqual([dispatchWindowKey(modInit('g')).defaultPrevented, fired.slice(n)], [false, [{ action: 'toggle-outline', panel: 'primary' }]])
      const claimOutline = (panel: string) => {
        const claim = (ev: Event) => { const d = (ev as CustomEvent<{ action?: string; panel?: string }>).detail; if (d?.action === 'toggle-outline' && d.panel === panel) ev.preventDefault() }
        window.addEventListener('helmx:shortcut', claim)
        return () => window.removeEventListener('helmx:shortcut', claim)
      }
      // A consumer that claims the event consumes the key.
      const unclaimPrimary = claimOutline('primary')
      try {
        n = fired.length
        assert.deepEqual([dispatchWindowKey(modInit('g')).defaultPrevented, fired.slice(n)], [true, [{ action: 'toggle-outline', panel: 'primary' }]])
      } finally { unclaimPrimary() }
      // Right stage focused → only `split` is addressed, never the primary conversation, claimed or not.
      await act(async () => { capturedStore?.openTarget({ kind: 'screen', pluginId: 'ext:notes', screenId: 'library' }, { split: true }); capturedStore?.setFocusedPanel('split') })
      n = fired.length
      assert.deepEqual([dispatchWindowKey(modInit('g')).defaultPrevented, fired.slice(n)], [false, [{ action: 'toggle-outline', panel: 'split' }]])
      const unclaimSplit = claimOutline('split')
      try {
        n = fired.length
        assert.deepEqual([dispatchWindowKey(modInit('g')).defaultPrevented, fired.slice(n)], [true, [{ action: 'toggle-outline', panel: 'split' }]])
      } finally { unclaimSplit() }
      // An open outline popover is not a blocking dialog: the dispatch still goes out to the focused panel.
      await withDom('<div role="dialog" data-helmx-outline-popover="true"></div>', () => {
        n = fired.length
        assert.deepEqual([dispatchWindowKey(modInit('g')).defaultPrevented, fired.slice(n)], [false, [{ action: 'toggle-outline', panel: 'split' }]])
      })
      // Any other open dialog blocks the dispatch entirely.
      await withDom('<div role="dialog"></div>', () => {
        n = fired.length
        assert.deepEqual([dispatchWindowKey(modInit('g')).defaultPrevented, fired.length], [false, n])
      })
      // Focused panel without an outline (right workbench) never falls back to the primary conversation outline.
      await act(async () => { capturedStore?.closeRightStage(); capturedStore?.openRightWorkbench({ tab: 'artifacts' }); capturedStore?.setFocusedPanel('split') })
      n = fired.length
      assert.deepEqual([dispatchWindowKey(modInit('g')).defaultPrevented, fired.slice(n)], [false, [{ action: 'toggle-outline', panel: 'split' }]])
      await act(async () => { capturedStore?.closeRightStage(); capturedStore?.openTarget({ kind: 'conversation', conversationId: 1 }) })

      // Alt+Shift+A claimed vs unclaimed desktop Omnibox activity scope
      const claimAct = (ev: Event) => { if ((ev as CustomEvent<{ action?: string }>).detail?.action === 'toggle-activity') ev.preventDefault() }
      window.addEventListener('helmx:shortcut', claimAct)
      try {
        for (const key of ['A', 'Å']) {
          assert.equal(dispatchWindowKey({ key, code: 'KeyA', altKey: true, shiftKey: true }).defaultPrevented, true)
          assert.deepEqual(fired.at(-1), { action: 'toggle-activity', panel: 'primary' })
        }
        assert.equal(capturedStore?.activeModal, null)
        await act(async () => capturedStore?.setActiveModal({ kind: 'command-palette' }))
        const before = fired.length
        assert.deepEqual([dispatchWindowKey({ key: 'A', code: 'KeyA', altKey: true, shiftKey: true }).defaultPrevented, fired.length], [false, before])
        await act(async () => capturedStore?.setActiveModal(null))
      } finally { window.removeEventListener('helmx:shortcut', claimAct) }
      assert.equal(dispatchWindowKey({ key: 'A', code: 'KeyA', altKey: true, shiftKey: true }).defaultPrevented, true)
      assert.deepEqual(capturedStore?.activeModal, { kind: 'command-palette', initialScope: 'activity' })
      await act(async () => capturedStore?.setActiveModal(null))

      // Alt+[/]/W/Shift+T tabs (close prior standby/screen tabs so only c/1 + c/2 remain)
      await act(async () => {
        for (const tab of capturedStore?.workspaceTabs.strip.tabs ?? []) {
          if (tab.key !== 'c/1') capturedStore?.closeWorkspaceTab(tab.key)
        }
        capturedStore?.openTarget({ kind: 'conversation', conversationId: 1 })
        capturedStore?.openTarget({ kind: 'conversation', conversationId: 2 }, { tabMode: 'pinned' })
      })
      assert.equal(dispatchWindowKey({ key: '[', code: 'BracketLeft', altKey: true }).defaultPrevented, true)
      assert.deepEqual(capturedStore?.primaryTarget, { kind: 'conversation', conversationId: 1 })
      assert.equal(dispatchWindowKey({ key: ']', code: 'BracketRight', altKey: true }).defaultPrevented, true)
      assert.deepEqual(capturedStore?.primaryTarget, { kind: 'conversation', conversationId: 2 })
      dispatchWindowKey({ key: 'w', code: 'KeyW', altKey: true })
      assert.deepEqual(capturedStore?.primaryTarget, { kind: 'conversation', conversationId: 1 })
      assert.equal(dispatchWindowKey({ key: 'T', code: 'KeyT', altKey: true, shiftKey: true }).defaultPrevented, true)
      assert.deepEqual(capturedStore?.primaryTarget, { kind: 'conversation', conversationId: 2 })

      // Escape inside right editable & docked window
      await act(async () => { capturedStore?.openTarget({ kind: 'conversation', conversationId: 1 }); capturedStore?.openRightWorkbench({ tab: 'artifacts' }); capturedStore?.setRightMaximized(true) })
      const splitInput = document.querySelector<HTMLInputElement>('[data-testid="split-input"]')!
      splitInput.focus()
      assert.deepEqual([dispatchWindowKey({ key: 'Escape' }, splitInput).defaultPrevented, capturedStore?.rightMaximized], [false, true])
      await act(async () => capturedStore?.setRightMaximized(false))
      assert.deepEqual([dispatchWindowKey({ key: 'Escape' }, splitInput).defaultPrevented, capturedStore?.rightOpen], [false, true])
      splitInput.blur()

      await act(async () => { capturedStore?.closeRightStage(); capturedStore?.openFilePreview({ mode: 'preview', conversationId: 1, path: 'README.md' }) })
      await withDom('<div role="complementary" data-window-mode="docked" class="helmx-modal helmx-modal-docked"><div tabindex="0"></div></div>', (docked) => {
        const body = docked.firstElementChild as HTMLElement
        body.focus()
        assert.deepEqual([dispatchWindowKey({ key: 'Escape' }, body).defaultPrevented, capturedStore?.pendingEscAbortConversationId ?? null, capturedStore?.rightStage.previewKey], [false, null, 'file:1:README.md'])
      })
      await act(async () => capturedStore?.closeRightStage())

      // Bare `/` focuses SearchBox; screen-scoped 'N' & global actionId Ctrl+Alt+S
      const primaryPane = document.querySelector<HTMLElement>('[data-helmx-panel="primary"]')!
      const searchWrap = Object.assign(document.createElement('div'), { className: 'search-box search-box-toolbar', innerHTML: '<input type="text">' })
      primaryPane.appendChild(searchWrap)
      try {
        document.body.focus()
        assert.equal(dispatchWindowKey({ key: '/', code: 'Slash' }, document.body).defaultPrevented, true)
        assert.ok(document.activeElement === searchWrap.querySelector('input'))
      } finally { searchWrap.remove() }

      // Narrow container (search folded behind its toolbar toggle): `/` presses the toggle of the
      // focused pane — the host expands and focuses the input from there — and consumes the key.
      const foldedToolbar = Object.assign(document.createElement('div'), { className: 'screen-toolbar', innerHTML: '<button type="button" data-search-toggle="true" class="overview-search-toggle" aria-label="Toggle search"></button>' })
      primaryPane.appendChild(foldedToolbar)
      let toggleClicks = 0
      foldedToolbar.firstElementChild!.addEventListener('click', () => { toggleClicks += 1 })
      try {
        document.body.focus()
        assert.equal(dispatchWindowKey({ key: '/', code: 'Slash' }, document.body).defaultPrevented, true)
        assert.equal(toggleClicks, 1)
      } finally { foldedToolbar.remove() }

      n = fired.length
      assert.deepEqual([dispatchWindowKey({ key: 'n', code: 'KeyN' }, document.body).defaultPrevented, fired.length], [false, n])
      await act(async () => capturedStore?.openTarget({ kind: 'screen', pluginId: 'ext:notes', screenId: 'library' }))
      assert.equal(dispatchWindowKey({ key: 'n', code: 'KeyN' }, document.body).defaultPrevented, true)
      assert.deepEqual(fired.at(-1), { action: 'run-plugin-command', panel: 'primary', pluginId: 'ext:notes', commandId: 'new-note' })
      primaryInput.focus()
      n = fired.length
      assert.deepEqual([dispatchWindowKey({ key: 'n', code: 'KeyN' }, primaryInput).defaultPrevented, fired.length], [false, n])
      primaryInput.blur()

      assert.equal(dispatchWindowKey({ key: 's', code: 'KeyS', ctrlKey: true, altKey: true }, document.body).defaultPrevented, true)
      await waitForCondition(() => pluginActionCalls.length === 1)
      assert.deepEqual(pluginActionCalls, ['/api/actions/ext%3Aglobal-tools/sync'])
    })
  })

  test('App E2E: right-stage focus/workbench/sidebar-collapsed, in-flow listbox/hidden Activity Esc+Ctrl+;, Mod+I claim, and F6/Mod+J focus', async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, '1')
    await harness.mountApp('#/c/1?right=wb/artifacts', () => waitWbReady() && harness.getHost()?.querySelector('aside.helmx-sidebar') !== null)
    const host = harness.getHost()!
    const shell = host.querySelector<HTMLElement>('.helmx-shell')!
    const panesEl = host.querySelector<HTMLElement>('.helmx-panes')!
    const sidebar = host.querySelector<HTMLElement>('aside.helmx-sidebar')!
    const primaryPane = host.querySelector<HTMLElement>('[data-helmx-panel="primary"]')!
    const rightPane = host.querySelector<HTMLElement>('[data-helmx-panel="split"]')!
    const primaryTa = primaryPane.querySelector<HTMLElement>('[data-composer-draft-managed="true"]')!
    const wbView = rightPane.querySelector<HTMLElement>('.helmx-workbench-view')!

    assert.equal(shell.classList.contains('sidebar-collapsed'), true)
    dispatchWindowKey(modInit('b'))
    assert.equal(shell.classList.contains('sidebar-collapsed'), false)
    // New topic is a single entry in the workspace tab bar (same target as Mod+Shift+O); the conversation top bar has no duplicate.
    // Sidebar keeps the role picker; the conversation top bar has no third copy.
    const newTopicButtons = [...host.querySelectorAll<HTMLButtonElement>('button[aria-label="New topic"]')]
    assert.deepEqual(newTopicButtons.map((b) => b.closest('.helmx-sidebar') !== null), [true, false])
    await act(async () => { newTopicButtons[1]!.focus() })
    assert.ok((document.body.querySelector('.helmx-tooltip-content')?.textContent ?? '').includes(formatModShiftShortcut('O')))
    assert.ok(primaryPane.querySelector('.conversation-topbar button[aria-label="New topic"]') === null)
    assert.ok(primaryPane.querySelector<HTMLButtonElement>('button[aria-label^="Workbench"]')?.title.includes(formatModShortcut('J')))
    assert.match(wbView.textContent ?? '', /primary-artifact\.md/)

    // Ctrl+; and Mod+I routing when right workbench is focused, plus claimable Mod+I when maximized
    const focusWb = async () => { primaryTa.blur(); await actPointerDown(wbView) }
    await focusWb()
    assert.ok(document.activeElement !== primaryTa)
    assert.equal(dispatchWindowKey(modInit('i')).defaultPrevented, true)
    assert.ok(document.activeElement === primaryTa)

    await focusWb()
    await withShortcutListener(async (fired) => {
      assert.equal(dispatchWindowKey({ key: ';', ctrlKey: true }).defaultPrevented, true)
      assert.deepEqual(fired, [{ action: 'toggle-plus-menu', panel: 'primary' }])
      await waitForCondition(() => document.querySelector('.composer-plus-menu') !== null)
      assert.equal(dispatchWindowKey({ key: ';', ctrlKey: true }).defaultPrevented, true)
      await waitForCondition(() => document.querySelector('.composer-plus-menu') === null)
      await flushMacrotask(0)

      // In-flow listbox does not block Escape un-maximize or Ctrl+;
      const inFlow = Object.assign(document.createElement('div'), { className: 'chg-files-list' })
      inFlow.setAttribute('role', 'listbox')
      wbView.appendChild(inFlow)

      await actClick(rightPane.querySelector<HTMLButtonElement>('.right-stage-maximize-btn')!)
      await waitForCondition(() => panesEl.classList.contains('is-right-maximized'))
      const n = fired.length
      assert.deepEqual([dispatchWindowKey({ key: ';', ctrlKey: true }).defaultPrevented, fired.length], [false, n])

      const claimedPanels: string[] = []
      const onClaim = (ev: Event) => { const d = (ev as CustomEvent<{ action?: string; panel?: string }>).detail; if (d?.action === 'focus-composer' && d.panel === 'split') { claimedPanels.push(d.panel); ev.preventDefault() } }
      window.addEventListener('helmx:shortcut', onClaim)
      try {
        primaryTa.blur()
        assert.equal(dispatchWindowKey(modInit('i')).defaultPrevented, true)
        assert.deepEqual(claimedPanels, ['split'])
        assert.ok(document.activeElement !== primaryTa)
      } finally { window.removeEventListener('helmx:shortcut', onClaim) }
      primaryTa.blur()
      assert.equal(dispatchWindowKey(modInit('i')).defaultPrevented, false)
      assert.ok(document.activeElement !== primaryTa)

      assert.equal(dispatchWindowKey({ key: 'Escape' }).defaultPrevented, true)
      await waitForCondition(() => !panesEl.classList.contains('is-right-maximized'))

      // Switch right tab -> primary wb hidden in <Activity> + split-artifact loads + Esc un-maximize still works
      await actHashChange('#/c/1?right=wb%402%2Fartifacts')
      await waitForCondition(() =>
        harness.getArtifactRequests().includes(2) &&
        rightPane.querySelector('.right-stage-frame[hidden] .chg-files-list[role="listbox"]') !== null &&
        (rightPane.querySelector('.right-stage-frame[data-right-frame-visible="true"] .helmx-workbench-view')?.textContent ?? '').includes('split-artifact.md'),
      )
      await actClick(rightPane.querySelector<HTMLButtonElement>('.right-stage-maximize-btn')!)
      await waitForCondition(() => panesEl.classList.contains('is-right-maximized'))
      assert.equal(dispatchWindowKey({ key: 'Escape' }).defaultPrevented, true)
      await waitForCondition(() => !panesEl.classList.contains('is-right-maximized'))
      await actEvent(primaryTa, new FocusEvent('focusin', { bubbles: true }))
      const n2 = fired.length
      assert.equal(dispatchWindowKey({ key: ';', ctrlKey: true }).defaultPrevented, true)
      assert.deepEqual(fired.slice(n2), [{ action: 'toggle-plus-menu', panel: 'primary' }])
    })

    // F6 / Shift+F6 focus region cycle & Mod+J focus transfer
    await withDom('<div role="complementary" data-window-mode="docked" class="helmx-modal helmx-modal-docked"><button>Docked</button></div>', async (docked) => {
      await withDom('<div class="helmx-modal-minimized-bar"><button class="helmx-modal-minimized-restore">Restore</button></div>', async (minBar) => {
        await act(async () => sidebar.querySelector<HTMLButtonElement>('.activity-rail button')!.focus())
        assert.ok(sidebar.contains(document.activeElement))
        for (const [region, attr] of [[primaryPane, 'true'], [rightPane, 'true'], [docked, null], [minBar, null], [sidebar, null]] as const) {
          dispatchWindowKey({ key: 'F6', code: 'F6' })
          assert.ok(region.contains(document.activeElement))
          if (attr) assert.equal(region.getAttribute('data-helmx-panel-focused'), attr)
        }
        for (const region of [minBar, docked, rightPane]) {
          dispatchWindowKey({ key: 'F6', code: 'F6', shiftKey: true })
          assert.ok(region.contains(document.activeElement))
        }
        assert.equal(rightPane.getAttribute('data-helmx-panel-focused'), 'true')
      })
    })
    dispatchWindowKey(modInit('j'))
    await waitForCondition(() => host.querySelector('[data-helmx-panel="split"]:not([hidden])') === null)
    assert.ok(primaryPane.contains(document.activeElement))
    dispatchWindowKey(modInit('j'))
    await waitForCondition(() => host.querySelector('[data-helmx-panel="split"]:not([hidden])') !== null)
    const rightAfter = host.querySelector<HTMLElement>('[data-helmx-panel="split"]')!
    assert.ok(rightAfter.contains(document.activeElement) && document.activeElement === rightAfter && rightAfter.getAttribute('data-helmx-panel-focused') === 'true')
  })

  test('App E2E: ShortcutsModal via Mod+/ & sidebar button (with/without plugin Ctrl+.), clean URL, and standby draft refocus', async () => {
    await harness.mountApp('#/overview', () => harness.getHost()?.querySelector('.overview-card') !== null, { ui: PLAN_CMD_UI })
    dispatchWindowKey(modInit('/'))
    await waitForCondition(() => {
      const m = document.querySelector<HTMLElement>('.shortcuts-modal')
      return m !== null && document.activeElement === m && (m.textContent ?? '').includes('Toggle Plan mode')
    })
    const modal = document.querySelector<HTMLElement>('.shortcuts-modal')!
    assert.ok(document.activeElement === modal && modal.querySelector('button') !== null && document.activeElement !== modal.querySelector('button'))
    for (const label of ['Keyboard shortcuts', 'Navigation', 'Conversation', 'Composer', 'Ctrl+;', 'Toggle attachments & actions menu', 'Focus message input', 'Toggle Plan mode', 'Ctrl+.']) {
      assert.ok((modal.textContent ?? '').includes(label), label)
    }
    assert.equal(window.location.hash.includes('modal='), false)

    // Standby sidebar toggle + refocus without wiping draft + without builtin:plan omits Ctrl+.
    const planUi: PluginUiContribution[] = [{ pluginId: 'builtin:plan', surface: 'commandPalette', spec: { id: 'toggle-plan-mode', title: { en: 'Toggle Plan mode', 'zh-CN': '切换计划模式' }, shortcut: 'Ctrl+.', actionId: 'toggle', scope: {} } }]
    const readyStandby = () => harness.getHost()?.querySelector('[data-testid="rail-more-toggle"]') !== null && harness.getSendEvent() !== undefined
    harness.unmountOnly()
    await harness.mountApp('#/a/assistant', readyStandby, { ui: planUi })
    const host = harness.getHost()!
    await openMenuAndClick(host.querySelector('[data-testid="rail-more-toggle"]'), 'All shortcuts')
    await waitForCondition(() => (document.querySelector('.shortcuts-modal')?.textContent ?? '').includes('Toggle Plan mode'))
    assert.ok((document.querySelector('.shortcuts-modal')?.textContent ?? '').includes('Ctrl+.'))
    dispatchWindowKey(modInit('/'))
    await waitForCondition(() => document.querySelector('.shortcuts-modal') === null)

    const editor = await waitForComposerEditor(host)
    await typeComposerText(editor, 'keep unsent standby draft')
    editor.blur()
    assert.ok(document.activeElement !== editor)
    assert.equal(dispatchWindowKey({ ...modInit('O'), shiftKey: true }).defaultPrevented, true)
    assert.ok(document.activeElement === editor && readComposerText(editor) === 'keep unsent standby draft')

    harness.unmountOnly()
    await harness.mountApp('#/a/assistant', readyStandby, { ui: [] })
    await openMenuAndClick(harness.getHost()!.querySelector('[data-testid="rail-more-toggle"]'), 'All shortcuts')
    await waitForCondition(() => document.querySelector('.shortcuts-modal') !== null)
    const textNoPlan = document.querySelector<HTMLElement>('.shortcuts-modal')!.textContent ?? ''
    assert.ok(textNoPlan.includes('Keyboard shortcuts') && !textNoPlan.includes('Ctrl+.') && !textNoPlan.includes('Toggle Plan mode'))
  })
  test('rail tools menu: keyboard Enter selects shortcuts / changelog, and Esc returns focus to the still-mounted trigger', async () => {
    await harness.mountApp('#/c/1', () => harness.getHost()?.querySelector('[data-testid="rail-more-toggle"]') !== null, {
      profiles: [{ id: 'assistant', name: 'Assistant' }],
      conversations: [makeShortcutConversation(1, { title: 'Topic 1' })],
    })
    const host = harness.getHost()!
    const moreBtn = host.querySelector<HTMLButtonElement>('[data-testid="rail-more-toggle"]')!
    const focusedItem = (): string => document.activeElement?.textContent ?? ''
    await act(async () => moreBtn.focus())
    for (const [openKey, choice, modal] of [
      ['Enter', 'All shortcuts', '.shortcuts-modal'],
      ['ArrowDown', 'Version & updates', '.hub-changelog-modal'],
    ] as const) {
      await actKey(moreBtn, openKey)
      // Radix assigns focus after mounting the menu. Observe each focus change before pressing another key.
      await waitForCondition(() => document.querySelector('.rail-tools-menu [role="menuitem"]') !== null && focusedItem().includes('All shortcuts'))
      for (let step = 0; step < 4 && !focusedItem().includes(choice); step += 1) {
        const before = focusedItem()
        await actKey(document.activeElement as HTMLElement, 'ArrowDown')
        await waitForCondition(() => focusedItem() !== before)
      }
      assert.ok(focusedItem().includes(choice), focusedItem())
      await actKey(document.activeElement as HTMLElement, 'Enter')
      await waitForCondition(() => document.querySelector(modal) !== null && document.querySelector('.rail-tools-menu') === null)
      await actKey(document.querySelector<HTMLElement>(modal), 'Escape')
      await waitForCondition(() => document.querySelector(modal) === null)
      assert.ok(document.activeElement === moreBtn)
    }
  })
})
