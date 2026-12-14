import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, PluginUiContribution, Profile } from '@helmx/protocol'
import { actClick, flushMacrotask, flushMicrotasks, waitForCondition } from './helpers/dom-harness.js'
import { readComposerText, typeComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import {
  createShortcutsAppHarness,
  dispatchWindowKey,
  makeShortcutConversation,
  modInit,
  type FetchHarnessOptions,
} from './helpers/shortcuts-harness.js'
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
import type { HelmxStoreValue } from '../src/lib/types.js'

const { HelmxStoreProvider } = await import('../src/lib/HelmxStoreProvider.js')
const { useHelmxStore } = await import('../src/lib/store-context.js')
const { App } = await import('../src/App.js')

const harness = createShortcutsAppHarness(undefined, App)
let capturedStore: HelmxStoreValue | undefined

const PLAN_CMD_UI: PluginUiContribution[] = [
  {
    pluginId: 'ext:plan-like',
    surface: 'commandPalette',
    spec: {
      id: 'toggle-mode',
      title: { en: 'Toggle Plan mode', 'zh-CN': '切换计划模式' },
      shortcut: 'Ctrl+.',
      actionId: 'toggle',
      scope: {},
    },
  },
]

function ShortcutHarness(): React.ReactNode {
  const store = useHelmxStore()
  capturedStore = store
  return (
    <div data-testid="shortcut-harness">
      <div
        data-helmx-panel="primary"
        tabIndex={-1}
        onPointerDownCapture={() => store.setFocusedPanel?.('primary')}
        onFocusCapture={() => store.setFocusedPanel?.('primary')}
      >
        <input data-testid="primary-input" type="text" />
      </div>
      {store.rightOpen && (
        <div
          data-helmx-panel="split"
          tabIndex={-1}
          onPointerDownCapture={() => store.setFocusedPanel?.('split')}
          onFocusCapture={() => store.setFocusedPanel?.('split')}
        >
          <input data-testid="split-input" type="text" />
        </div>
      )}
      <div
        data-testid="esc-consumer"
        onKeyDown={(e) => {
          if (e.key === 'Escape') e.stopPropagation()
        }}
      >
        <input data-testid="esc-consumer-input" type="text" />
      </div>
    </div>
  )
}

async function mountProvider(
  hash: string,
  options: FetchHarnessOptions & { escAbortWindowMs?: number } = {},
): Promise<HelmxStoreValue> {
  capturedStore = undefined
  await harness.mountElement(
    hash,
    <HelmxStoreProvider
      {...(options.escAbortWindowMs !== undefined ? { escAbortWindowMs: options.escAbortWindowMs } : {})}
    >
      <ShortcutHarness />
    </HelmxStoreProvider>,
    () =>
      capturedStore !== undefined &&
      capturedStore.authReady &&
      (options.authenticated === false || (capturedStore.sseConnected && capturedStore.profilesLoaded)),
    options,
  )
  assert.ok(capturedStore)
  return capturedStore
}

async function withShortcutListener(fn: (fired: HelmxShortcutDetail[]) => Promise<void> | void): Promise<void> {
  const fired: HelmxShortcutDetail[] = []
  const listener = (ev: Event) => fired.push((ev as CustomEvent<HelmxShortcutDetail>).detail)
  window.addEventListener('helmx:shortcut', listener)
  try {
    await fn(fired)
  } finally {
    window.removeEventListener('helmx:shortcut', listener)
  }
}

function appendDom(html: string): HTMLElement {
  const wrap = document.createElement('div')
  wrap.innerHTML = html
  const el = wrap.firstElementChild as HTMLElement
  document.body.appendChild(el)
  return el
}

async function navigateHash(hash: string): Promise<void> {
  window.history.replaceState(null, '', hash)
  await act(async () => window.dispatchEvent(new HashChangeEvent('hashchange')))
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

  test('shortcuts-model DOM and localStorage helpers: persistence, editable targets, overlay and inline-input guards', () => {
    persistSidebarCollapsed(true)
    assert.equal(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY), '1')
    assert.equal(getStoredSidebarCollapsed(), true)
    persistSidebarCollapsed(false)
    assert.equal(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY), '0')
    assert.equal(getStoredSidebarCollapsed(), false)
    window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, 'true')
    assert.equal(getStoredSidebarCollapsed(), true)

    assert.equal(hasNonPlusMenuOverlayOpen(), false)
    const plusWrapper = appendDom(
      '<div data-radix-popper-content-wrapper=""><div role="menu" class="composer-plus-menu"></div></div>')
    assert.equal(hasNonPlusMenuOverlayOpen(), false)

    const otherMenu = appendDom('<div role="menu" class="other-menu"></div>')
    assert.equal(hasNonPlusMenuOverlayOpen(), true)
    otherMenu.remove()

    const otherListbox = appendDom('<div role="listbox"></div>')
    assert.equal(hasNonPlusMenuOverlayOpen(), true)
    assert.equal(hasAnyOpenOverlay(null, false), true)
    otherListbox.remove()
    plusWrapper.remove()

    // In-flow [role="listbox"] inside workbench/pane is NOT a blocking overlay; popup inside IS
    for (const [hostCls, popCls] of [
      ['helmx-workbench-view', 'helmx-select-popover'],
      ['helmx-pane', 'composer-popover'],
    ] as const) {
      const box = appendDom(`<div class="${hostCls}"><div class="chg-files-list" role="listbox"></div></div>`)
      assert.equal(hasNonPlusMenuOverlayOpen(), false)
      assert.equal(hasAnyOpenOverlay(null, false), false)
      const pop = document.createElement('div')
      pop.className = popCls
      pop.innerHTML = '<div role="listbox"></div>'
      box.appendChild(pop)
      assert.equal(hasNonPlusMenuOverlayOpen(), true)
      assert.equal(hasAnyOpenOverlay(null, false), true)
      box.remove()
    }

    // Narrow-viewport right-stage overlay dialog
    const narrowStage = appendDom(
      '<div role="dialog" class="right-stage-overlay-dialog">' +
        '<div class="helmx-workbench-view"><div role="listbox"></div></div></div>',
    )
    assert.equal(hasNonPlusMenuOverlayOpen(), false)
    assert.equal(hasNonWorkbenchDialogOpen(), false)
    assert.equal(hasAnyOpenOverlay(null, false), true)
    narrowStage.remove()

    // Hidden / display:none / inert overlays must not block shortcuts
    const hiddenFrame = appendDom(
      '<div class="right-stage-frame" hidden>' +
        '<div role="dialog">Hidden</div><div role="alertdialog">Hidden</div><div role="menu">Hidden</div>' +
        '<div class="helmx-popover-content"><div role="listbox">Hidden</div></div>' +
        '<details class="composer-extras" open><summary>More</summary></details></div>',
    )
    assert.equal(hasAnyOpenOverlay(null, false), false)
    assert.equal(hasDialogOpen(), false)
    assert.equal(hasBlockingAlertDialog(), false)
    assert.equal(hasNonPlusMenuOverlayOpen(), false)
    assert.equal(hasNonModelPickerDialogOpen(), false)
    assert.equal(hasNonProfilePickerDialogOpen(), false)
    hiddenFrame.remove()

    const inertDialog = appendDom('<div inert role="dialog"></div>')
    assert.equal(hasAnyOpenOverlay(null, false), false)
    assert.equal(hasDialogOpen(), false)
    inertDialog.remove()

    const displayNonePop = appendDom('<div class="helmx-popover-content" style="display:none"></div>')
    assert.equal(hasAnyOpenOverlay(null, false), false)
    displayNonePop.remove()

    // Editable target guards
    const scope = appendDom(
      '<div><input><textarea></textarea><select></select>' +
        '<div contenteditable="true"><span></span></div><div contenteditable="false"></div><button></button>' +
        '<div style="display:none"><textarea class="hid"></textarea></div>' +
        '<div inert><input class="inr"></div></div>',
    )
    assert.equal(isEditableShortcutTarget(scope.querySelector('input')), true)
    assert.equal(isEditableShortcutTarget(scope.querySelector('textarea')), true)
    assert.equal(isEditableShortcutTarget(scope.querySelector('select')), true)
    assert.equal(isEditableShortcutTarget(scope.querySelector('[contenteditable="true"]')), true)
    assert.equal(isEditableShortcutTarget(scope.querySelector('[contenteditable="true"] span')), true)
    assert.equal(isEditableShortcutTarget(scope.querySelector('[contenteditable="false"]')), false)
    assert.equal(isEditableShortcutTarget(scope.querySelector('button')), false)
    assert.equal(isEditableShortcutTarget(scope.querySelector('.hid')), false)
    assert.equal(isEditableShortcutTarget(scope.querySelector('.inr')), false)
    assert.equal(isEditableShortcutTarget(document.createElement('input')), false)
    scope.remove()

    // Dialog / model-picker / profile-picker / alertdialog guards
    assert.equal(hasBlockingAlertDialog(), false)
    assert.equal(hasDialogOpen(), false)

    const dialog = appendDom('<div role="dialog"></div>')
    assert.equal(hasDialogOpen(), true)
    assert.equal(hasNonModelPickerDialogOpen(), true)
    dialog.remove()

    const modelPop = appendDom('<div role="dialog" class="helmx-popover-content composer-model-popover"></div>')
    assert.equal(hasDialogOpen(), true)
    assert.equal(hasNonModelPickerDialogOpen(), false)
    assert.equal(hasNonProfilePickerDialogOpen(), true)
    modelPop.remove()

    const profPop = appendDom(
      '<div role="dialog" class="helmx-popover-content composer-popover agent-standby-profile-popover"></div>',
    )
    assert.equal(hasDialogOpen(), true)
    assert.equal(hasNonProfilePickerDialogOpen(), false)
    assert.equal(hasNonModelPickerDialogOpen(), true)
    profPop.remove()

    const alertDlg = appendDom('<div role="alertdialog"></div>')
    assert.equal(hasBlockingAlertDialog(), true)
    assert.equal(hasDialogOpen(), true)
    alertDlg.remove()

    const topbar = appendDom('<div class="pane-topbar"><input></div>')
    assert.equal(isInlineInputEscapeTarget(topbar.querySelector('input')), true)
    topbar.remove()
    assert.equal(isInlineInputEscapeTarget(document.createElement('input')), false)
  })

  test('HelmxStoreProvider ignores global shortcuts while unauthenticated', async () => {
    await mountProvider('#/c/1', { authenticated: false })
    await withShortcutListener(async (fired) => {
      for (const init of [
        modInit('k'), modInit('/'), { ...modInit('o'), shiftKey: true }, modInit('b'), modInit('j'),
        { key: 'l', ctrlKey: true }, { key: 'o', ctrlKey: true }, { key: '.', ctrlKey: true },
        { key: ';', ctrlKey: true }, { key: 'Escape' }, { key: 'Escape' },
      ]) {
        dispatchWindowKey(init)
      }
      await flushMicrotasks()
      assert.equal(fired.length, 0)
      act(() => {
        window.dispatchEvent(new CustomEvent('helmx:shortcut',
          { detail: { action: 'open-shortcuts', panel: 'primary' } }))
      })
      assert.equal(capturedStore?.activeModal, null)
      assert.equal(capturedStore?.sidebarCollapsed, false)
      assert.equal(capturedStore?.workbenchOpen, false)
      assert.equal(harness.getAbortCalls().length, 0)
    })
  })

  test('HelmxStoreProvider split-focus routing and global single-key shortcut dispatch (Ctrl+L/O, Mod+K/B/J)', async () => {
    const store = await mountProvider('#/c/1', { ui: PLAN_CMD_UI })
    assert.equal(store.focusedPanel, 'primary')

    await act(async () => capturedStore?.openTarget({ kind: 'conversation', conversationId: 2 }, { split: true }))
    await flushMicrotasks()
    assert.deepEqual(capturedStore?.rightTarget, { kind: 'conversation', conversationId: 2 })

    const splitInput = document.querySelector<HTMLElement>('[data-testid="split-input"]')!
    const primaryInput = document.querySelector<HTMLElement>('[data-testid="primary-input"]')!
    await act(async () => splitInput.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })))
    assert.equal(capturedStore?.focusedPanel, 'split')

    await withShortcutListener(async (fired) => {
      for (const key of ['l', 'o', '.', ';']) {
        assert.equal(dispatchWindowKey({ key, ctrlKey: true }).defaultPrevented, true)
      }
      assert.deepEqual(fired, [
        { action: 'toggle-model-picker', panel: 'split' },
        { action: 'toggle-process-groups', panel: 'split' },
        { action: 'run-plugin-command', panel: 'split', pluginId: 'ext:plan-like', commandId: 'toggle-mode' },
        { action: 'toggle-plus-menu', panel: 'split' },
      ])

      // Open .composer-plus-menu -> Ctrl+; still toggles; other [role="listbox"] blocks
      const selfPlus = appendDom('<div role="menu" class="composer-plus-menu"></div>')
      let n = fired.length
      assert.equal(dispatchWindowKey({ key: ';', ctrlKey: true }).defaultPrevented, true)
      assert.deepEqual(fired.slice(n), [{ action: 'toggle-plus-menu', panel: 'split' }])
      selfPlus.remove()

      const otherList = appendDom('<div role="listbox"></div>')
      n = fired.length
      assert.equal(dispatchWindowKey({ key: ';', ctrlKey: true }).defaultPrevented, false)
      assert.equal(fired.length, n)
      otherList.remove()

      // Switch primary -> split -> closeRightStage auto-resets to primary
      await act(async () => primaryInput.dispatchEvent(new FocusEvent('focusin', { bubbles: true })))
      assert.equal(capturedStore?.focusedPanel, 'primary')
      await act(async () => splitInput.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })))
      assert.equal(capturedStore?.focusedPanel, 'split')
      await act(async () => capturedStore?.closeRightStage())
      assert.equal(capturedStore?.rightTarget, null)
      assert.equal(capturedStore?.focusedPanel, 'primary')

      assert.equal(dispatchWindowKey({ key: 'l', ctrlKey: true }).defaultPrevented, true)
      assert.deepEqual(fired.at(-1), { action: 'toggle-model-picker', panel: 'primary' })

      // ModelPicker popover: second Ctrl+L closes it; Ctrl+O / Ctrl+. stay blocked
      const modelPop = appendDom('<div role="dialog" class="helmx-popover-content composer-model-popover"></div>')
      n = fired.length
      assert.equal(dispatchWindowKey({ key: 'l', ctrlKey: true }).defaultPrevented, true)
      assert.equal(dispatchWindowKey({ key: 'o', ctrlKey: true }).defaultPrevented, false)
      assert.equal(dispatchWindowKey({ key: '.', ctrlKey: true }).defaultPrevented, false)
      assert.deepEqual(fired.slice(n), [{ action: 'toggle-model-picker', panel: 'primary' }])
      modelPop.remove()

      // Plain dialog blocks Ctrl+L and Ctrl+;
      const normalDlg = appendDom('<div role="dialog"></div>')
      n = fired.length
      assert.equal(dispatchWindowKey({ key: 'l', ctrlKey: true }).defaultPrevented, false)
      assert.equal(dispatchWindowKey({ key: ';', ctrlKey: true }).defaultPrevented, false)
      assert.equal(fired.length, n)
      normalDlg.remove()
    })

    // Mod+K toggles CommandPaletteModal
    dispatchWindowKey(modInit('k'))
    assert.equal(capturedStore?.activeModal?.kind, 'command-palette')
    dispatchWindowKey(modInit('k'))
    assert.equal(capturedStore?.activeModal, null)

    // Mod+J opens workbench and losslessly collapses/expands without wiping tabs
    assert.equal(capturedStore?.rightOpen, false)
    assert.equal(capturedStore?.workbenchOpen, false)
    dispatchWindowKey(modInit('j'))
    assert.equal(capturedStore?.rightOpen, true)
    assert.equal(capturedStore?.rightCollapsed, false)
    assert.equal(capturedStore?.workbenchOpen, true)
    assert.equal(capturedStore?.rightStage.tabs.length, 1)
    dispatchWindowKey(modInit('j'))
    assert.equal(capturedStore?.rightOpen, false)
    assert.equal(capturedStore?.rightCollapsed, true)
    assert.equal(capturedStore?.workbenchOpen, false)
    assert.equal(capturedStore?.rightStage.tabs.length, 1)
    dispatchWindowKey(modInit('j'))
    assert.equal(capturedStore?.rightOpen, true)
    assert.equal(capturedStore?.workbenchOpen, true)
    await act(async () => capturedStore?.closeRightStage())
    await flushMicrotasks()

    // Mod+J with right conversation open: losslessly collapses/expands without mutating tabs
    await act(async () => capturedStore?.openRightConversation(2))
    await flushMicrotasks()
    assert.deepEqual(capturedStore?.rightStage.tabs, [{ kind: 'conversation', conversationId: 2 }])
    dispatchWindowKey(modInit('j'))
    assert.equal(capturedStore?.rightOpen, false)
    assert.equal(capturedStore?.rightCollapsed, true)
    assert.deepEqual(capturedStore?.rightStage.tabs, [{ kind: 'conversation', conversationId: 2 }])
    dispatchWindowKey(modInit('j'))
    assert.equal(capturedStore?.rightOpen, true)
    assert.equal(capturedStore?.rightCollapsed, false)
    await act(async () => capturedStore?.closeRightStage())
    await flushMicrotasks()

    // Mod+J stays blocked behind command palette modal
    await act(async () => capturedStore?.setActiveModal({ kind: 'command-palette' }))
    await flushMicrotasks()
    dispatchWindowKey(modInit('j'))
    assert.equal(capturedStore?.workbenchOpen, false)
    await act(async () => capturedStore?.setActiveModal(null))
    await flushMicrotasks()

    // Mod+B toggles desktop sidebar collapse and persists across remount
    assert.equal(capturedStore?.sidebarCollapsed, false)
    dispatchWindowKey(modInit('b'))
    assert.equal(capturedStore?.sidebarCollapsed, true)
    assert.equal(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY), '1')
    harness.unmountOnly()
    const remounted = await mountProvider('#/c/1')
    assert.equal(remounted.sidebarCollapsed, true)
    dispatchWindowKey(modInit('b'))
    assert.equal(capturedStore?.sidebarCollapsed, false)
    assert.equal(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY), '0')
  })

  test('HelmxStoreProvider double-Esc misfire-protection state machine (overlay interception / non-running skip / 1.5s timeout reset / double-tap abort)', async () => {
    await mountProvider('#/c/1', { escAbortWindowMs: 30 })

    // 1) Idle conversation #1 never arms or aborts
    dispatchWindowKey({ key: 'Escape' })
    dispatchWindowKey({ key: 'Escape' })
    assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)
    assert.equal(harness.getAbortCalls().length, 0)

    // Open split (#2 working) and focus split
    await act(async () => capturedStore?.openTarget({ kind: 'conversation', conversationId: 2 }, { split: true }))
    await flushMicrotasks()
    await act(async () => capturedStore?.setFocusedPanel?.('split'))

    // 2) Shift+Esc or inner stopPropagation never arms
    dispatchWindowKey({ key: 'Escape', shiftKey: true })
    assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)
    dispatchWindowKey({ key: 'Escape' }, document.querySelector<HTMLElement>('[data-testid="esc-consumer-input"]')!)
    assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)

    // 3) Global modal / workbench / preview tab / dialog block Esc abort
    await act(async () => capturedStore?.setActiveModal({ kind: 'command-palette' }))
    dispatchWindowKey({ key: 'Escape' })
    assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)

    await act(async () => {
      capturedStore?.setActiveModal(null)
      capturedStore?.setWorkbenchOpen(true)
    })
    dispatchWindowKey({ key: 'Escape' })
    assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)
    await act(async () => capturedStore?.setWorkbenchOpen(false))

    await act(async () => capturedStore?.openFilePreview({ conversationId: 1, path: 'README.md' }))
    assert.equal(capturedStore?.rightStage.previewKey, 'file:1:README.md')
    dispatchWindowKey({ key: 'Escape' })
    assert.equal(capturedStore?.rightStage.previewKey, undefined)
    assert.equal(capturedStore?.rightStage.tabs.length, 1)
    assert.equal(capturedStore?.rightStage.activeKey, 'c:2')

    const popover = appendDom('<div role="dialog"></div>')
    dispatchWindowKey({ key: 'Escape' })
    assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)
    popover.remove()

    // 4-5) First Esc arms without aborting, then auto-resets past window
    dispatchWindowKey({ key: 'Escape' })
    assert.equal(capturedStore?.pendingEscAbortConversationId, 2)
    assert.equal(harness.getAbortCalls().length, 0)
    await waitForCondition(() => (capturedStore?.pendingEscAbortConversationId ?? null) === null, 1_000, 2)
    assert.equal(harness.getAbortCalls().length, 0)

    // 6-7) Double Esc aborts #2; unmount while armed cleans up cleanly
    dispatchWindowKey({ key: 'Escape' })
    assert.equal(capturedStore?.pendingEscAbortConversationId, 2)
    dispatchWindowKey({ key: 'Escape' })
    await waitForCondition(() => harness.getAbortCalls().length === 1)
    assert.deepEqual(harness.getAbortCalls(), [2])
    assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)

    dispatchWindowKey({ key: 'Escape' })
    assert.equal(capturedStore?.pendingEscAbortConversationId, 2)
  })

  test('App right-stage containers with data-helmx-panel capture focus and coordinate workbench and sidebar-collapsed', async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, '1')
    await harness.mountApp('#/c/1?right=wb/artifacts', waitWbReady)
    const host = harness.getHost()!
    const shell = host.querySelector<HTMLElement>('.helmx-shell')!
    assert.equal(shell.classList.contains('sidebar-collapsed'), true)

    dispatchWindowKey(modInit('b'))
    assert.equal(shell.classList.contains('sidebar-collapsed'), false)

    const primaryPane = host.querySelector<HTMLElement>('[data-helmx-panel="primary"]')!
    assert.ok(primaryPane && host.querySelector('[data-helmx-panel="split"]'))
    assert.ok(
      primaryPane.querySelector<HTMLButtonElement>('.conversation-topbar button[aria-label="New topic"]')?.title
        .includes(formatModShiftShortcut('O')),
    )
    assert.ok(
      primaryPane.querySelector<HTMLButtonElement>('button[aria-label^="Workbench"]')?.title
        .includes(formatModShortcut('J')),
    )
    assert.match(document.querySelector<HTMLElement>('.helmx-workbench-view')?.textContent ?? '',
      /primary-artifact\.md/)

    await navigateHash('#/c/1?right=wb%402%2Fartifacts')
    await waitForCondition(
      () =>
        harness.getArtifactRequests().includes(2) &&
        (document.querySelector('.right-stage-frame[data-right-frame-visible="true"] .helmx-workbench-view')
          ?.textContent ?? '').includes('split-artifact.md'),
    )
    assert.match(
      document.querySelector(
        '.right-stage-frame[data-right-frame-visible="true"] .helmx-workbench-view')?.textContent ?? '',
      /split-artifact\.md/,
    )
  })

  test('Mod+/ toggles ShortcutsModal (including IME Slash fallback and open-shortcuts event), and Mod+Shift+O resolves new topic or focuses standby composer', async () => {
    const profiles: Profile[] = [{ id: 'assistant', name: 'Assistant' }, { id: 'coder', name: 'Coder' }]
    const conversations: ConversationSummary[] = [
      makeShortcutConversation(1, { profileId: 'coder', nodeId: 'remote-1', cwd: '/remote/repo', updatedAt: 500 }),
      makeShortcutConversation(2, { profileId: 'assistant', nodeId: 'local', cwd: '', updatedAt: 100 }),
    ]
    await mountProvider('#/overview', { conversations, profiles, ui: PLAN_CMD_UI })

    // 1) Mod+/ toggles ShortcutsModal open and closed (including IME Slash)
    const primaryInput = document.querySelector<HTMLInputElement>('[data-testid="primary-input"]')!
    primaryInput.focus()
    assert.equal(dispatchWindowKey(modInit('/'), primaryInput).defaultPrevented, true)
    assert.deepEqual(capturedStore?.activeModal, { kind: 'shortcuts' })
    assert.equal(dispatchWindowKey({ ...modInit('、'), code: 'Slash' }, primaryInput).defaultPrevented, true)
    assert.equal(capturedStore?.activeModal, null)

    // 2) Switching from command-palette -> Mod+/ lands on shortcuts
    await act(async () => capturedStore?.setActiveModal({ kind: 'command-palette' }))
    dispatchWindowKey(modInit('/'))
    assert.deepEqual(capturedStore?.activeModal, { kind: 'shortcuts' })
    await act(async () => capturedStore?.setActiveModal(null))

    // 3) AlertDialog blocks Mod+/ and open-shortcuts event
    const alertDlg = appendDom('<div role="alertdialog"></div>')
    assert.equal(dispatchWindowKey(modInit('/')).defaultPrevented, false)
    assert.equal(capturedStore?.activeModal, null)
    act(() => {
      window.dispatchEvent(new CustomEvent('helmx:shortcut',
        { detail: { action: 'open-shortcuts', panel: 'primary' } }))
    })
    assert.equal(capturedStore?.activeModal, null)
    alertDlg.remove()

    // 4) helmx:shortcut open-shortcuts opens ShortcutsModal cleanly
    act(() => {
      window.dispatchEvent(new CustomEvent('helmx:shortcut',
        { detail: { action: 'open-shortcuts', panel: 'primary' } }))
    })
    assert.deepEqual(capturedStore?.activeModal, { kind: 'shortcuts' })
    await act(async () => capturedStore?.setActiveModal(null))

    // 5) Mod+Shift+O from Overview navigates to first candidate standby (coder)
    assert.equal(dispatchWindowKey({ ...modInit('O'), shiftKey: true }).defaultPrevented, true)
    assert.deepEqual(capturedStore?.primaryTarget, { kind: 'agent', profileId: 'coder' })

    // 6-9) Standby profile picker toggle, conversation inheritance, IME Ctrl+., unbound chord
    await withShortcutListener(async (fired) => {
      assert.equal(dispatchWindowKey({ ...modInit('O'), shiftKey: true }).defaultPrevented, true)
      assert.deepEqual(fired, [{ action: 'toggle-profile-picker', panel: 'primary' }])

      const profPop = appendDom(
        '<div role="dialog" class="helmx-popover-content composer-popover agent-standby-profile-popover"></div>',
      )
      let n = fired.length
      assert.equal(dispatchWindowKey({ ...modInit('O'), shiftKey: true }).defaultPrevented, true)
      assert.equal(dispatchWindowKey({ key: 'l', ctrlKey: true }).defaultPrevented, false)
      assert.equal(dispatchWindowKey({ key: 'o', ctrlKey: true }).defaultPrevented, false)
      assert.equal(dispatchWindowKey({ key: '.', ctrlKey: true }).defaultPrevented, false)
      assert.deepEqual(fired.slice(n), [{ action: 'toggle-profile-picker', panel: 'primary' }])
      profPop.remove()

      const modelPop = appendDom('<div role="dialog" class="helmx-popover-content composer-model-popover"></div>')
      n = fired.length
      assert.equal(dispatchWindowKey({ ...modInit('O'), shiftKey: true }).defaultPrevented, false)
      assert.equal(fired.length, n)
      modelPop.remove()

      await act(async () => capturedStore?.openTarget({ kind: 'conversation', conversationId: 1 }))
      assert.equal(dispatchWindowKey({ ...modInit('O'), shiftKey: true }).defaultPrevented, true)
      assert.deepEqual(capturedStore?.primaryTarget, {
        kind: 'agent',
        profileId: 'coder',
        nodeId: 'remote-1',
        cwd: '/remote/repo',
      })

      n = fired.length
      assert.equal(dispatchWindowKey({ key: '。', code: 'Period', ctrlKey: true }).defaultPrevented, true)
      assert.deepEqual(fired.slice(n), [
        { action: 'run-plugin-command', panel: 'primary', pluginId: 'ext:plan-like', commandId: 'toggle-mode' },
      ])

      n = fired.length
      assert.equal(dispatchWindowKey({ key: 'm', ctrlKey: true, shiftKey: true }).defaultPrevented, false)
      assert.equal(fired.length, n)
    })
  })

  test('App renders ShortcutsModal on Mod+/ with plugin-declared shortcuts and keeps URL hash clean', async () => {
    await harness.mountApp('#/overview', () => harness.getHost()?.querySelector('.overview-card') !== null, {
      ui: PLAN_CMD_UI,
    })
    dispatchWindowKey(modInit('/'))
    await waitForCondition(() => {
      const m = document.querySelector<HTMLElement>('.shortcuts-modal')
      return m !== null && document.activeElement === m && (m.textContent ?? '').includes('Toggle Plan mode')
    })
    const modal = document.querySelector<HTMLElement>('.shortcuts-modal')!
    const closeBtn = modal.querySelector<HTMLButtonElement>('button')
    assert.ok(document.activeElement === modal && closeBtn !== null && document.activeElement !== closeBtn)
    const text = modal.textContent ?? ''
    for (const label of [
      'Keyboard shortcuts', 'Navigation', 'Conversation', 'Composer',
      'Ctrl+;', 'Toggle attachments & actions menu', 'Focus message input', 'Toggle Plan mode', 'Ctrl+.',
    ]) {
      assert.ok(text.includes(label), `missing label ${label}`)
    }
    assert.equal(window.location.hash.includes('modal='), false)
  })

  test('App end-to-end: AgentStandbyPane All shortcuts opens ShortcutsModal (with/without builtin:plan Ctrl+.) and Mod+Shift+O refocuses without wiping draft', async () => {
    const planUi: PluginUiContribution[] = [
      {
        pluginId: 'builtin:plan',
        surface: 'commandPalette',
        spec: {
          id: 'toggle-plan-mode',
          title: { en: 'Toggle Plan mode', 'zh-CN': '切换计划模式' },
          shortcut: 'Ctrl+.',
          actionId: 'toggle',
          scope: {},
        },
      },
    ]
    const readyStandby = () =>
      harness.getHost()?.querySelector('button.agent-standby-shortcuts-all') !== null &&
      harness.getSendEvent() !== undefined

    await harness.mountApp('#/a/assistant', readyStandby, { ui: planUi })
    const host = harness.getHost()!
    await actClick(host.querySelector<HTMLButtonElement>('button.agent-standby-shortcuts-all')!)
    await waitForCondition(
      () => (document.querySelector('.shortcuts-modal')?.textContent ?? '').includes('Toggle Plan mode'))
    const textWithPlan = document.querySelector<HTMLElement>('.shortcuts-modal')!.textContent ?? ''
    assert.ok(textWithPlan.includes('Toggle Plan mode') && textWithPlan.includes('Ctrl+.'))

    dispatchWindowKey(modInit('/'))
    await waitForCondition(() => document.querySelector('.shortcuts-modal') === null)

    const editor = await waitForComposerEditor(host)
    await typeComposerText(editor, 'keep unsent standby draft')
    assert.equal(readComposerText(editor), 'keep unsent standby draft')
    editor.blur()
    assert.ok(document.activeElement !== editor)
    assert.equal(dispatchWindowKey({ ...modInit('O'), shiftKey: true }).defaultPrevented, true)
    assert.ok(document.activeElement === editor)
    assert.equal(readComposerText(editor), 'keep unsent standby draft')

    // Remount without builtin:plan -> ShortcutsModal omits Ctrl+.
    harness.unmountOnly()
    await harness.mountApp('#/a/assistant', readyStandby, { ui: [] })
    await actClick(harness.getHost()!.querySelector<HTMLButtonElement>('button.agent-standby-shortcuts-all')!)
    await waitForCondition(() => document.querySelector('.shortcuts-modal') !== null)
    const textNoPlan = document.querySelector<HTMLElement>('.shortcuts-modal')!.textContent ?? ''
    assert.ok(textNoPlan.includes('Keyboard shortcuts'))
    assert.equal(textNoPlan.includes('Ctrl+.'), false)
    assert.equal(textNoPlan.includes('Toggle Plan mode'), false)
  })

  test('in-flow workbench [role="listbox"] and hidden <Activity> frames do not block Escape un-maximize or Ctrl+;', async () => {
    await harness.mountApp('#/c/1?right=wb/artifacts', waitWbReady)
    const host = harness.getHost()!
    const panesEl = host.querySelector<HTMLElement>('.helmx-panes')!
    const primaryPane = host.querySelector<HTMLElement>('[data-helmx-panel="primary"]')!
    const rightPane = host.querySelector<HTMLElement>('[data-helmx-panel="split"]')!
    const wbView = rightPane.querySelector<HTMLElement>('.helmx-workbench-view')!

    const inFlowListbox = document.createElement('div')
    inFlowListbox.className = 'chg-files-list'
    inFlowListbox.setAttribute('role', 'listbox')
    wbView.appendChild(inFlowListbox)

    await actClick(rightPane.querySelector<HTMLButtonElement>('.right-stage-maximize-btn')!)
    await waitForCondition(() => panesEl.classList.contains('is-right-maximized'))
    assert.equal(dispatchWindowKey({ key: 'Escape' }).defaultPrevented, true)
    await waitForCondition(() => !panesEl.classList.contains('is-right-maximized'))

    const primaryTa = primaryPane.querySelector<HTMLElement>('[data-composer-draft-managed="true"]')!
    await act(async () => primaryTa.dispatchEvent(new FocusEvent('focusin', { bubbles: true })))

    await withShortcutListener(async (fired) => {
      assert.equal(dispatchWindowKey({ key: ';', ctrlKey: true }).defaultPrevented, true)
      assert.deepEqual(fired, [{ action: 'toggle-plus-menu', panel: 'primary' }])
      await waitForCondition(() => document.querySelector('.composer-plus-menu') !== null)
      assert.equal(dispatchWindowKey({ key: ';', ctrlKey: true }).defaultPrevented, true)
      await waitForCondition(() => document.querySelector('.composer-plus-menu') === null)

      // Switch right tab so primary workbench moves into <Activity mode="hidden"> ([hidden])
      await navigateHash('#/c/1?right=wb%402%2Fartifacts')
      await waitForCondition(
        () =>
          rightPane.querySelector('.right-stage-frame[hidden] .chg-files-list[role="listbox"]') !== null &&
          rightPane.querySelector('.right-stage-frame[data-right-frame-visible="true"] .helmx-workbench-view') !== null,
      )
      await actClick(rightPane.querySelector<HTMLButtonElement>('.right-stage-maximize-btn')!)
      await waitForCondition(() => panesEl.classList.contains('is-right-maximized'))
      assert.equal(dispatchWindowKey({ key: 'Escape' }).defaultPrevented, true)
      await waitForCondition(() => !panesEl.classList.contains('is-right-maximized'))

      await act(async () => primaryTa.dispatchEvent(new FocusEvent('focusin', { bubbles: true })))
      const n = fired.length
      assert.equal(dispatchWindowKey({ key: ';', ctrlKey: true }).defaultPrevented, true)
      assert.deepEqual(fired.slice(n), [{ action: 'toggle-plus-menu', panel: 'primary' }])
    })
  })

  test('Ctrl+; and Mod+I route to primary composer when right pane workbench is focused', async () => {
    await harness.mountApp('#/c/1?right=wb/artifacts', waitWbReady)
    const host = harness.getHost()!
    const panesEl = host.querySelector<HTMLElement>('.helmx-panes')!
    const primaryTa = host.querySelector<HTMLElement>(
      '[data-helmx-panel="primary"] [data-composer-draft-managed="true"]')!
    const rightPane = host.querySelector<HTMLElement>('[data-helmx-panel="split"]')!
    const wbView = rightPane.querySelector<HTMLElement>('.helmx-workbench-view')!

    const focusWorkbench = async () => {
      primaryTa.blur()
      await act(async () => wbView.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })))
    }
    await focusWorkbench()
    assert.ok(document.activeElement !== primaryTa)
    assert.equal(dispatchWindowKey(modInit('i')).defaultPrevented, true)
    assert.ok(document.activeElement === primaryTa)

    await focusWorkbench()
    await withShortcutListener(async (fired) => {
      assert.equal(dispatchWindowKey({ key: ';', ctrlKey: true }).defaultPrevented, true)
      assert.deepEqual(fired, [{ action: 'toggle-plus-menu', panel: 'primary' }])
      await waitForCondition(() => document.querySelector('.composer-plus-menu') !== null)
      assert.equal(dispatchWindowKey({ key: ';', ctrlKey: true }).defaultPrevented, true)
      await waitForCondition(() => document.querySelector('.composer-plus-menu') === null)
      await flushMacrotask(0)

      await actClick(rightPane.querySelector<HTMLButtonElement>('.right-stage-maximize-btn')!)
      await waitForCondition(() => panesEl.classList.contains('is-right-maximized'))
      const n = fired.length
      assert.equal(dispatchWindowKey({ key: ';', ctrlKey: true }).defaultPrevented, false)
      assert.equal(fired.length, n)

      // Claimable Mod+I on focused/maximized workbench: if a panel listener claims
      // `focus-composer` via preventDefault(), Mod+I succeeds without touching primary composer.
      let claimedPanels: string[] = []
      const onClaim = (event: Event) => {
        const detail = (event as CustomEvent<{ action?: string; panel?: string }>).detail
        if (detail?.action === 'focus-composer' && detail.panel === 'split') {
          claimedPanels.push(detail.panel)
          event.preventDefault()
        }
      }
      window.addEventListener('helmx:shortcut', onClaim)
      try {
        primaryTa.blur()
        assert.equal(dispatchWindowKey(modInit('i')).defaultPrevented, true)
        assert.deepEqual(claimedPanels, ['split'])
        assert.ok(document.activeElement !== primaryTa)
      } finally {
        window.removeEventListener('helmx:shortcut', onClaim)
      }
      // Without a claiming listener on maximized workbench, Mod+I stays unclaimed and never focuses hidden primary.
      primaryTa.blur()
      assert.equal(dispatchWindowKey(modInit('i')).defaultPrevented, false)
      assert.ok(document.activeElement !== primaryTa)
    })
  })

  test('F6/Shift+F6 cycles visible focus regions with atomic focusedPanel sync; Mod+J moves DOM focus into right stage and returns to primary on collapse', async () => {
    await harness.mountApp(
      '#/c/1?right=wb/artifacts',
      () =>
        harness.getHost()?.querySelector('aside.helmx-sidebar') !== null &&
        harness.getHost(
          )?.querySelector('[data-helmx-panel="primary"] [data-composer-draft-managed="true"]') !== null &&
        harness.getHost()?.querySelector('[data-helmx-panel="split"]') !== null &&
        document.querySelector('.helmx-workbench-view') !== null,
    )
    const host = harness.getHost()!
    const sidebar = host.querySelector<HTMLElement>('aside.helmx-sidebar')!
    const primaryPane = host.querySelector<HTMLElement>('[data-helmx-panel="primary"]')!
    const rightPane = host.querySelector<HTMLElement>('[data-helmx-panel="split"]')!
    const docked = appendDom(
      '<div role="complementary" data-window-mode="docked" ' +
        'class="helmx-modal helmx-modal-docked"><button>Docked</button></div>',
    )
    const minBar = appendDom(
      '<div class="helmx-modal-minimized-bar"><button class="helmx-modal-minimized-restore">Restore</button></div>',
    )

    try {
      await act(async () => sidebar.querySelector<HTMLButtonElement>('.activity-rail button')!.focus())
      assert.ok(sidebar.contains(document.activeElement))

      // Forward cycle: Sidebar -> Primary -> Split -> Docked -> MinimizedBar -> Sidebar
      for (const [region, attr] of [
        [primaryPane, 'true'], [rightPane, 'true'], [docked, null], [minBar, null], [sidebar, null],
      ] as const) {
        dispatchWindowKey({ key: 'F6', code: 'F6' })
        assert.ok(region.contains(document.activeElement))
        if (attr) assert.equal(region.getAttribute('data-helmx-panel-focused'), attr)
      }
      // Backward cycle: Sidebar -> MinimizedBar -> Docked -> Right Stage
      for (const region of [minBar, docked, rightPane]) {
        dispatchWindowKey({ key: 'F6', code: 'F6', shiftKey: true })
        assert.ok(region.contains(document.activeElement))
      }
      assert.equal(rightPane.getAttribute('data-helmx-panel-focused'), 'true')
    } finally {
      docked.remove()
      minBar.remove()
    }

    dispatchWindowKey(modInit('j'))
    await waitForCondition(() => host.querySelector('[data-helmx-panel="split"]:not([hidden])') === null)
    assert.ok(primaryPane.contains(document.activeElement))

    dispatchWindowKey(modInit('j'))
    await waitForCondition(() => host.querySelector('[data-helmx-panel="split"]:not([hidden])') !== null)
    const rightAfter = host.querySelector<HTMLElement>('[data-helmx-panel="split"]')!
    assert.ok(rightAfter.contains(document.activeElement) && document.activeElement === rightAfter)
    assert.equal(rightAfter.getAttribute('data-helmx-panel-focused'), 'true')
  })

  test('Alt+[/], Alt+Shift+T, bare /, Mod+G, Escape stack (right editable & docked window), and scoped/actionId plugin command dispatch', async () => {
    const pluginActionCalls: string[] = []
    await mountProvider('#/c/1', {
      conversations: [
        makeShortcutConversation(1, { status: 'working', title: '运行中主屏' }),
        makeShortcutConversation(2, { status: 'idle', title: '二号会话' }),
      ],
      ui: [
        {
          pluginId: 'ext:notes',
          surface: 'commandPalette',
          spec: { id: 'new-note', title: 'New Note', shortcut: 'N', screenIds: ['library'],
            target: 'command:new-note' },
        },
        {
          pluginId: 'ext:global-tools',
          surface: 'commandPalette',
          spec: { id: 'quick-sync', title: 'Quick Sync', shortcut: 'Ctrl+Alt+S', actionId: 'sync' },
        },
      ],
      onActionPost: (url) => pluginActionCalls.push(url),
    })

    await withShortcutListener(async (fired) => {
      // 1) Strict Mod: non-Apple Meta+K must NOT trigger Mod+K
      assert.equal(dispatchWindowKey({ key: 'k', metaKey: true }).defaultPrevented, false)
      assert.equal(capturedStore?.activeModal, null)

      // 2) Mod+G dispatches toggle-outline
      assert.equal(dispatchWindowKey(modInit('g')).defaultPrevented, true)
      assert.deepEqual(fired.at(-1), { action: 'toggle-outline', panel: 'primary' })

      // 2a) Mod+G on a plugin screen dispatches cancelable toggle-outline (claims when handled, passes through when unclaimed,
      //     and remains active while a generic [data-helmx-outline-popover="true"] dialog is open)
      await act(async () =>
        capturedStore?.openTarget({ kind: 'screen', pluginId: 'ext:notes', screenId: 'library' }),
      )
      assert.equal(dispatchWindowKey(modInit('g')).defaultPrevented, false)
      assert.deepEqual(fired.at(-1), { action: 'toggle-outline', panel: 'primary' })

      const fakeOutlineDialog = document.createElement('div')
      fakeOutlineDialog.setAttribute('role', 'dialog')
      fakeOutlineDialog.setAttribute('data-helmx-outline-popover', 'true')
      document.body.appendChild(fakeOutlineDialog)
      const claimOutline = (event: Event): void => {
        const detail = (event as CustomEvent<{ action?: string; panel?: string }>).detail
        if (detail?.action === 'toggle-outline' && detail.panel === 'primary') event.preventDefault()
      }
      window.addEventListener('helmx:shortcut', claimOutline)
      try {
        assert.equal(dispatchWindowKey(modInit('g')).defaultPrevented, true)
        assert.deepEqual(fired.at(-1), { action: 'toggle-outline', panel: 'primary' })
      } finally {
        window.removeEventListener('helmx:shortcut', claimOutline)
        fakeOutlineDialog.remove()
      }
      await act(async () => capturedStore?.openTarget({ kind: 'conversation', conversationId: 1 }))

      // 2b) Alt+Shift+A dispatches toggle-activity (and macOS Option+Shift+A key='Å' with code='KeyA'):
      //     when claimed (mobile switcher), leaves activeModal untouched; when unclaimed (desktop),
      //     opens Omnibox directly on `activity` scope. Stays quiet while Omnibox modal is already open.
      const claimActivity = (event: Event): void => {
        const detail = (event as CustomEvent<{ action?: string }>).detail
        if (detail?.action === 'toggle-activity') event.preventDefault()
      }
      window.addEventListener('helmx:shortcut', claimActivity)
      try {
        assert.equal(dispatchWindowKey({ key: 'A', code: 'KeyA', altKey: true, shiftKey: true }).defaultPrevented, true)
        assert.deepEqual(fired.at(-1), { action: 'toggle-activity', panel: 'primary' })
        assert.equal(capturedStore?.activeModal, null)
        assert.equal(dispatchWindowKey({ key: 'Å', code: 'KeyA', altKey: true, shiftKey: true }).defaultPrevented, true)
        assert.deepEqual(fired.at(-1), { action: 'toggle-activity', panel: 'primary' })
        await act(async () => capturedStore?.setActiveModal({ kind: 'command-palette' }))
        const countBeforeOmnibox = fired.length
        assert.equal(dispatchWindowKey({ key: 'A', code: 'KeyA', altKey: true, shiftKey: true }).defaultPrevented, false)
        assert.equal(fired.length, countBeforeOmnibox)
        await act(async () => capturedStore?.setActiveModal(null))
      } finally {
        window.removeEventListener('helmx:shortcut', claimActivity)
      }
      // Desktop unclaimed Alt+Shift+A opens Omnibox directly on `activity` scope
      assert.equal(dispatchWindowKey({ key: 'A', code: 'KeyA', altKey: true, shiftKey: true }).defaultPrevented, true)
      assert.deepEqual(capturedStore?.activeModal, { kind: 'command-palette', initialScope: 'activity' })
      await act(async () => capturedStore?.setActiveModal(null))

      // 3) Alt+[/] switches tabs, Alt+W closes, Alt+Shift+T reopens
      await act(async () => capturedStore?.openTarget({ kind: 'conversation', conversationId: 2 },
        { tabMode: 'pinned' }))
      assert.deepEqual(capturedStore?.primaryTarget, { kind: 'conversation', conversationId: 2 })
      assert.equal(dispatchWindowKey({ key: '[', code: 'BracketLeft', altKey: true }).defaultPrevented, true)
      assert.deepEqual(capturedStore?.primaryTarget, { kind: 'conversation', conversationId: 1 })
      assert.equal(dispatchWindowKey({ key: ']', code: 'BracketRight', altKey: true }).defaultPrevented, true)
      assert.deepEqual(capturedStore?.primaryTarget, { kind: 'conversation', conversationId: 2 })
      dispatchWindowKey({ key: 'w', code: 'KeyW', altKey: true })
      assert.deepEqual(capturedStore?.primaryTarget, { kind: 'conversation', conversationId: 1 })
      assert.equal(dispatchWindowKey({ key: 'T', code: 'KeyT', altKey: true, shiftKey: true }).defaultPrevented, true)
      assert.deepEqual(capturedStore?.primaryTarget, { kind: 'conversation', conversationId: 2 })

      // 4) Escape inside editable in right stage must NOT exit rightMaximized or close right workbench
      await act(async () => {
        capturedStore?.openTarget({ kind: 'conversation', conversationId: 1 })
        capturedStore?.openRightWorkbench({ tab: 'artifacts' })
        capturedStore?.setRightMaximized(true)
      })
      const splitInput = document.querySelector<HTMLInputElement>('[data-testid="split-input"]')!
      splitInput.focus()
      assert.equal(dispatchWindowKey({ key: 'Escape' }, splitInput).defaultPrevented, false)
      assert.equal(capturedStore?.rightMaximized, true)
      await act(async () => capturedStore?.setRightMaximized(false))
      assert.equal(dispatchWindowKey({ key: 'Escape' }, splitInput).defaultPrevented, false)
      assert.equal(capturedStore?.rightOpen, true)
      splitInput.blur()

      // 5) Escape inside docked preview window must NOT arm Esc×2 or close preview tab
      await act(async () => {
        capturedStore?.closeRightStage()
        capturedStore?.openFilePreview({ conversationId: 1, path: 'README.md' })
      })
      const docked = appendDom(
        '<div role="complementary" data-window-mode="docked" ' +
          'class="helmx-modal helmx-modal-docked"><div tabindex="0"></div></div>',
      )
      try {
        const body = docked.firstElementChild as HTMLElement
        body.focus()
        assert.equal(dispatchWindowKey({ key: 'Escape' }, body).defaultPrevented, false)
        assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)
        assert.equal(capturedStore?.rightStage.previewKey, 'file:1:README.md')
      } finally {
        docked.remove()
      }
      await act(async () => capturedStore?.closeRightStage())

      // 6) Bare `/` focuses active panel's SearchBox outside editable controls
      const primaryPane = document.querySelector<HTMLElement>('[data-helmx-panel="primary"]')!
      const searchWrap = document.createElement('div')
      searchWrap.className = 'search-box search-box-toolbar'
      searchWrap.innerHTML = '<input type="text">'
      primaryPane.appendChild(searchWrap)
      try {
        document.body.focus()
        assert.equal(dispatchWindowKey({ key: '/', code: 'Slash' }, document.body).defaultPrevented, true)
        assert.ok(document.activeElement === searchWrap.querySelector('input'))
      } finally {
        searchWrap.remove()
      }

      // 7) Screen-scoped bare key 'N' + global actionId command outside Composer
      let n = fired.length
      assert.equal(dispatchWindowKey({ key: 'n', code: 'KeyN' }, document.body).defaultPrevented, false)
      assert.equal(fired.length, n)

      await act(async () => capturedStore?.openTarget({ kind: 'screen', pluginId: 'ext:notes', screenId: 'library' }))
      assert.equal(dispatchWindowKey({ key: 'n', code: 'KeyN' }, document.body).defaultPrevented, true)
      assert.deepEqual(fired.at(-1), {
        action: 'run-plugin-command',
        panel: 'primary',
        pluginId: 'ext:notes',
        commandId: 'new-note',
      })
      assert.deepEqual(capturedStore?.primaryTarget, { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' })

      const primaryInput = document.querySelector<HTMLInputElement>('[data-testid="primary-input"]')!
      primaryInput.focus()
      n = fired.length
      assert.equal(dispatchWindowKey({ key: 'n', code: 'KeyN' }, primaryInput).defaultPrevented, false)
      assert.equal(fired.length, n)
      primaryInput.blur()

      assert.equal(
        dispatchWindowKey({ key: 's', code: 'KeyS', ctrlKey: true, altKey: true }, document.body).defaultPrevented,
        true,
      )
      await waitForCondition(() => pluginActionCalls.length === 1)
      assert.deepEqual(pluginActionCalls, ['/api/actions/ext%3Aglobal-tools/sync'])
    })
  })
})
