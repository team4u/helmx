import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import type { ConversationSummary, PluginSummary, PluginUiContribution, Profile } from '@helmx/protocol'
import { hangingEventStream, type SseFrameSender } from './helpers/sse-stream.js'
import { flushMicrotasks, waitForCondition } from './helpers/dom-harness.js'
import { readComposerText, typeComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import {
  activeTargetForPanel,
  resolveFocusedPanel,
} from '../src/lib/panel-focus.js'
import {
  ESC_ABORT_WINDOW_MS,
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
import { resetStandbyDrafts } from '../src/conversation/standby-model.js'
import type { ActiveModal, HelmxStoreValue, ResolvedTarget } from '../src/lib/types.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { createRoot } = await import('react-dom/client')
const { HelmxStoreProvider } = await import('../src/lib/HelmxStoreProvider.js')
const { useHelmxStore } = await import('../src/lib/store-context.js')
const { App } = await import('../src/App.js')

const originalFetch = globalThis.fetch

let root: Root | undefined
let host: HTMLElement | undefined
let sendEvent: SseFrameSender | undefined
let capturedStore: HelmxStoreValue | undefined
let abortCalls: number[] = []
let artifactRequests: number[] = []

function makeConversation(
  id: number,
  overrides: Partial<ConversationSummary> = {},
): ConversationSummary {
  return {
    id,
    title: `测试会话 ${id}`,
    profileId: 'assistant',
    tags: [],
    ownedBy: 'human',
    cwd: '/tmp',
    model: 'faux/model',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: id,
    updatedAt: id,
    ...overrides,
  }
}

interface FetchHarnessOptions {
  authenticated?: boolean
  conversations?: ConversationSummary[]
  profiles?: Profile[]
  plugins?: PluginSummary[]
  ui?: PluginUiContribution[]
}

function installFetch(options: FetchHarnessOptions = {}): void {
  const authenticated = options.authenticated ?? true
  const conversations = options.conversations ?? [
    makeConversation(1, { status: 'idle', title: '主屏会话' }),
    makeConversation(2, { status: 'working', title: '分屏会话' }),
  ]
  const profiles = options.profiles ?? [{ id: 'assistant', name: 'Assistant' }]
  const plugins = options.plugins ?? []
  const ui = options.ui ?? []

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (url === '/api/auth/status') {
      return new Response(JSON.stringify({ configured: true, authenticated }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url === '/api/profiles' && method === 'GET') {
      return new Response(JSON.stringify(profiles), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url === '/api/models' && method === 'GET') {
      return new Response(
        JSON.stringify({
          models: [
            {
              id: 'faux/model',
              provider: 'faux',
              modelId: 'model',
              available: true,
              thinkingLevels: ['off', 'high'],
            },
          ],
          thinkingLevels: ['off', 'high'],
          defaultModel: 'faux/model',
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      )
    }
    if (url === '/api/nodes' && method === 'GET') {
      return new Response(
        JSON.stringify([{ id: 'local', kind: 'local', online: true }]),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      )
    }
    if (url === '/api/events') {
      return new Response(
        hangingEventStream(
          (send) => {
            sendEvent = send
            send(
              new TextEncoder().encode(
                `event: snapshot\ndata: ${JSON.stringify({
                  bootId: 'shortcuts-test-boot',
                  seq: 1,
                  conversations,
                  pendingAsks: [],
                  plugins,
                  ui,
                })}\n\n`,
              ),
            )
          },
          {
            signal: init?.signal,
            onTeardown: () => {
              sendEvent = undefined
            },
          },
        ),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    }
    const abortMatch = /^\/api\/conversations\/(\d+)\/abort$/.exec(url)
    if (abortMatch && method === 'POST') {
      const id = Number(abortMatch[1])
      abortCalls.push(id)
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const artifactsMatch = /^\/api\/conversations\/(\d+)\/artifacts$/.exec(url)
    if (artifactsMatch && method === 'GET') {
      const id = Number(artifactsMatch[1])
      artifactRequests.push(id)
      return new Response(
        JSON.stringify([
          {
            id: `art-${id}`,
            conversationId: id,
            name: id === 2 ? 'split-artifact.md' : 'primary-artifact.md',
            mimeType: 'text/markdown',
            size: 128,
            createdAt: id,
          },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    const detailMatch = /^\/api\/conversations\/(\d+)(?:\?|$)/.exec(url)
    if (detailMatch && method === 'GET') {
      const id = Number(detailMatch[1])
      const found = conversations.find((c) => c.id === id) ?? makeConversation(id)
      return new Response(JSON.stringify({ ...found, entries: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (method === 'GET') {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
}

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
          if (e.key === 'Escape') {
            e.stopPropagation()
          }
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
  window.history.replaceState(null, '', hash)
  host = document.createElement('div')
  document.body.appendChild(host)
  installFetch(options)
  await act(async () => {
    root = createRoot(host!)
    root.render(
      <HelmxStoreProvider {...(options.escAbortWindowMs !== undefined ? { escAbortWindowMs: options.escAbortWindowMs } : {})}>
        <ShortcutHarness />
      </HelmxStoreProvider>,
    )
  })
  await waitForCondition(
    () =>
      capturedStore !== undefined &&
      capturedStore.authReady &&
      (options.authenticated === false || (capturedStore.sseConnected && capturedStore.profilesLoaded)),
  )
  assert.ok(capturedStore, 'HelmxStoreProvider must supply the store to child components')
  return capturedStore
}

async function mountApp(
  hash: string,
  readyPred: () => boolean,
  options: FetchHarnessOptions = {},
): Promise<void> {
  window.history.replaceState(null, '', hash)
  installFetch(options)
  host = document.createElement('div')
  document.body.appendChild(host)
  await act(async () => {
    root = createRoot(host!)
    root.render(<App />)
  })
  await waitForCondition(() => host?.querySelector('.helmx-shell') !== null && readyPred())
}

import { modInit, dispatchWindowKey } from './helpers/shortcuts-harness.js'
import { clearWindowUiStateStorage } from './helpers/store.js'
describe("helmx-store-shortcuts", () => {

  afterEach(() => {
    if (root !== undefined) {
      act(() => root?.unmount())
    }
    root = undefined
    host?.remove()
    host = undefined
    document.body.innerHTML = ''
    window.history.replaceState(null, '', '/')
    globalThis.fetch = originalFetch
    sendEvent = undefined
    capturedStore = undefined
    abortCalls = []
    artifactRequests = []
    resetStandbyDrafts()
    window.localStorage.removeItem(SIDEBAR_COLLAPSED_STORAGE_KEY)
    clearWindowUiStateStorage()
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
    const plusWrapper = document.createElement('div')
    plusWrapper.setAttribute('data-radix-popper-content-wrapper', '')
    const plusMenu = document.createElement('div')
    plusMenu.setAttribute('role', 'menu')
    plusMenu.className = 'composer-plus-menu'
    plusWrapper.appendChild(plusMenu)
    document.body.appendChild(plusWrapper)
    assert.equal(hasNonPlusMenuOverlayOpen(), false, 'open .composer-plus-menu must allow re-pressing Ctrl+; to close it')

    const otherMenu = document.createElement('div')
    otherMenu.setAttribute('role', 'menu')
    otherMenu.className = 'other-menu'
    document.body.appendChild(otherMenu)
    assert.equal(hasNonPlusMenuOverlayOpen(), true, 'other open [role="menu"] must block Ctrl+;')
    otherMenu.remove()

    const otherListbox = document.createElement('div')
    otherListbox.setAttribute('role', 'listbox')
    document.body.appendChild(otherListbox)
    assert.equal(hasNonPlusMenuOverlayOpen(), true, 'open [role="listbox"] must block Ctrl+;')
    assert.equal(hasAnyOpenOverlay(null, false), true, 'open top-level [role="listbox"] must count as open overlay')
    otherListbox.remove()
    plusWrapper.remove()

    // In-flow [role="listbox"] inside workbench/pane (e.g. builtin:changes file list) is NOT a blocking overlay
    const wbHost = document.createElement('div')
    wbHost.className = 'helmx-workbench-view'
    const wbInFlowListbox = document.createElement('div')
    wbInFlowListbox.className = 'chg-files-list'
    wbInFlowListbox.setAttribute('role', 'listbox')
    wbHost.appendChild(wbInFlowListbox)
    document.body.appendChild(wbHost)
    assert.equal(hasNonPlusMenuOverlayOpen(), false, 'in-flow .helmx-workbench-view [role="listbox"] must not block Ctrl+;')
    assert.equal(hasAnyOpenOverlay(null, false), false, 'in-flow .helmx-workbench-view [role="listbox"] must not block Escape')

    // Popup listbox inside workbench (e.g. Select/Popover) DOES still count as an open overlay
    const wbPopover = document.createElement('div')
    wbPopover.className = 'helmx-select-popover'
    const wbPopupListbox = document.createElement('div')
    wbPopupListbox.setAttribute('role', 'listbox')
    wbPopover.appendChild(wbPopupListbox)
    wbHost.appendChild(wbPopover)
    assert.equal(hasNonPlusMenuOverlayOpen(), true, 'popup .helmx-select-popover [role="listbox"] inside workbench must block Ctrl+;')
    assert.equal(hasAnyOpenOverlay(null, false), true, 'popup .helmx-select-popover [role="listbox"] inside workbench must block Escape')
    wbHost.remove()

    const paneHost = document.createElement('div')
    paneHost.className = 'helmx-pane'
    const paneInFlowListbox = document.createElement('div')
    paneInFlowListbox.setAttribute('role', 'listbox')
    paneHost.appendChild(paneInFlowListbox)
    document.body.appendChild(paneHost)
    assert.equal(hasNonPlusMenuOverlayOpen(), false, 'in-flow .helmx-pane [role="listbox"] must not block Ctrl+;')
    assert.equal(hasAnyOpenOverlay(null, false), false, 'in-flow .helmx-pane [role="listbox"] must not block Escape')

    const panePopover = document.createElement('div')
    panePopover.className = 'composer-popover'
    const panePopupListbox = document.createElement('div')
    panePopupListbox.setAttribute('role', 'listbox')
    panePopover.appendChild(panePopupListbox)
    paneHost.appendChild(panePopover)
    assert.equal(hasNonPlusMenuOverlayOpen(), true, '.composer-popover [role="listbox"] inside .helmx-pane must block Ctrl+;')
    assert.equal(hasAnyOpenOverlay(null, false), true, '.composer-popover [role="listbox"] inside .helmx-pane must block Escape')
    paneHost.remove()

    // Narrow-viewport right-stage overlay dialog does not misclassify an inner in-flow workbench listbox as a popup
    const narrowStageDialog = document.createElement('div')
    narrowStageDialog.setAttribute('role', 'dialog')
    narrowStageDialog.className = 'right-stage-overlay-dialog'
    const narrowWb = document.createElement('div')
    narrowWb.className = 'helmx-workbench-view'
    const narrowListbox = document.createElement('div')
    narrowListbox.setAttribute('role', 'listbox')
    narrowWb.appendChild(narrowListbox)
    narrowStageDialog.appendChild(narrowWb)
    document.body.appendChild(narrowStageDialog)
    assert.equal(hasNonPlusMenuOverlayOpen(), false, 'in-flow workbench [role="listbox"] inside .right-stage-overlay-dialog must not block Ctrl+;')
    assert.equal(hasNonWorkbenchDialogOpen(), false, '.right-stage-overlay-dialog itself is excluded from non-workbench dialog guard')
    assert.equal(hasAnyOpenOverlay(null, false), true, 'open narrow .right-stage-overlay-dialog counts as an open dialog for Escape')
    narrowStageDialog.remove()

    // Hidden / display:none / inert overlays (including <Activity mode="hidden"> subtrees) must not block shortcuts
    const hiddenFrame = document.createElement('div')
    hiddenFrame.className = 'right-stage-frame'
    hiddenFrame.hidden = true
    hiddenFrame.innerHTML =
      '<div role="dialog">Hidden dialog</div>' +
      '<div role="alertdialog">Hidden alert</div>' +
      '<div role="menu">Hidden menu</div>' +
      '<div class="helmx-popover-content"><div role="listbox">Hidden listbox</div></div>' +
      '<details class="composer-extras" open><summary>More</summary></details>'
    document.body.appendChild(hiddenFrame)
    assert.equal(hasAnyOpenOverlay(null, false), false, 'hidden [hidden] container must ignore inner overlays')
    assert.equal(hasDialogOpen(), false, 'hidden [hidden] container must ignore inner [role="dialog"]')
    assert.equal(hasBlockingAlertDialog(), false, 'hidden [hidden] container must ignore inner [role="alertdialog"]')
    assert.equal(hasNonPlusMenuOverlayOpen(), false, 'hidden [hidden] container must ignore inner menus/listboxes')
    assert.equal(hasNonModelPickerDialogOpen(), false)
    assert.equal(hasNonProfilePickerDialogOpen(), false)
    hiddenFrame.remove()

    const inertDialog = document.createElement('div')
    inertDialog.setAttribute('inert', '')
    inertDialog.setAttribute('role', 'dialog')
    document.body.appendChild(inertDialog)
    assert.equal(hasAnyOpenOverlay(null, false), false, 'inert [role="dialog"] must not block Escape')
    assert.equal(hasDialogOpen(), false, 'inert [role="dialog"] must not block dialog guard')
    inertDialog.remove()

    const displayNonePopover = document.createElement('div')
    displayNonePopover.className = 'helmx-popover-content'
    displayNonePopover.style.display = 'none'
    document.body.appendChild(displayNonePopover)
    assert.equal(hasAnyOpenOverlay(null, false), false, 'display:none popover must not block Escape')
    displayNonePopover.remove()

    const editableScope = document.createElement('div')
    const editableInput = document.createElement('input')
    const editableTextarea = document.createElement('textarea')
    const editableSelect = document.createElement('select')
    const editableDiv = document.createElement('div')
    editableDiv.setAttribute('contenteditable', 'true')
    const editableChild = document.createElement('span')
    editableDiv.appendChild(editableChild)
    const nonEditableDiv = document.createElement('div')
    nonEditableDiv.setAttribute('contenteditable', 'false')
    const upperFalseDiv = document.createElement('div')
    upperFalseDiv.setAttribute('contenteditable', 'FALSE')
    const inheritEditableDiv = document.createElement('div')
    inheritEditableDiv.setAttribute('contenteditable', 'inherit')
    const plainButton = document.createElement('button')
    const hiddenWrap = document.createElement('div')
    hiddenWrap.style.display = 'none'
    const hiddenTextarea = document.createElement('textarea')
    hiddenWrap.appendChild(hiddenTextarea)
    const inertWrap = document.createElement('div')
    inertWrap.setAttribute('inert', '')
    const inertInput = document.createElement('input')
    inertWrap.appendChild(inertInput)
    const detachedInput = document.createElement('input')
    editableScope.append(
      editableInput,
      editableTextarea,
      editableSelect,
      editableDiv,
      nonEditableDiv,
      upperFalseDiv,
      inheritEditableDiv,
      plainButton,
      hiddenWrap,
      inertWrap,
    )
    document.body.appendChild(editableScope)
    assert.equal(isEditableShortcutTarget(editableInput), true)
    assert.equal(isEditableShortcutTarget(editableTextarea), true)
    assert.equal(isEditableShortcutTarget(editableSelect), true)
    assert.equal(isEditableShortcutTarget(editableDiv), true)
    assert.equal(isEditableShortcutTarget(editableChild), true)
    assert.equal(isEditableShortcutTarget(nonEditableDiv), false)
    assert.equal(isEditableShortcutTarget(upperFalseDiv), false)
    assert.equal(isEditableShortcutTarget(inheritEditableDiv), true)
    assert.equal(isEditableShortcutTarget(plainButton), false)
    assert.equal(isEditableShortcutTarget(hiddenTextarea), false)
    assert.equal(isEditableShortcutTarget(inertInput), false)
    assert.equal(isEditableShortcutTarget(detachedInput), false)
    editableScope.remove()

    assert.equal(hasBlockingAlertDialog(), false)
    assert.equal(hasDialogOpen(), false)

    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.appendChild(dialog)
    assert.equal(hasDialogOpen(), true)
    assert.equal(hasNonModelPickerDialogOpen(), true)
    dialog.style.visibility = 'collapse'
    assert.equal(hasDialogOpen(), true, 'visibility: collapse dialog stays active overlay for Web shortcut guards')
    dialog.style.visibility = 'hidden'
    assert.equal(hasDialogOpen(), false, 'visibility: hidden dialog is ignored')
    dialog.remove()

    const modelPopover = document.createElement('div')
    modelPopover.setAttribute('role', 'dialog')
    modelPopover.className = 'helmx-popover-content composer-model-popover'
    document.body.appendChild(modelPopover)
    assert.equal(hasDialogOpen(), true)
    assert.equal(hasNonModelPickerDialogOpen(), false)
    assert.equal(hasNonProfilePickerDialogOpen(), true)
    modelPopover.remove()

    const profilePopover = document.createElement('div')
    profilePopover.setAttribute('role', 'dialog')
    profilePopover.className = 'helmx-popover-content composer-popover agent-standby-profile-popover'
    document.body.appendChild(profilePopover)
    assert.equal(hasDialogOpen(), true)
    assert.equal(hasNonProfilePickerDialogOpen(), false)
    assert.equal(hasNonModelPickerDialogOpen(), true)
    profilePopover.remove()

    const alertDialog = document.createElement('div')
    alertDialog.setAttribute('role', 'alertdialog')
    document.body.appendChild(alertDialog)
    assert.equal(hasBlockingAlertDialog(), true)
    assert.equal(hasDialogOpen(), true)
    alertDialog.remove()

    const topbar = document.createElement('div')
    topbar.className = 'pane-topbar'
    const inlineInput = document.createElement('input')
    topbar.appendChild(inlineInput)
    document.body.appendChild(topbar)
    assert.equal(isInlineInputEscapeTarget(inlineInput), true)
    topbar.remove()

    const bareInput = document.createElement('input')
    assert.equal(isInlineInputEscapeTarget(bareInput), false)
  })

  test('HelmxStoreProvider ignores global shortcuts while unauthenticated', async () => {
    await mountProvider('#/c/1', { authenticated: false })

    const fired: HelmxShortcutDetail[] = []
    const listener = (ev: Event) => {
      fired.push((ev as CustomEvent<HelmxShortcutDetail>).detail)
    }
    window.addEventListener('helmx:shortcut', listener)

    try {
      dispatchWindowKey(modInit('k'))
      dispatchWindowKey(modInit('/'))
      dispatchWindowKey({ ...modInit('o'), shiftKey: true })
      dispatchWindowKey(modInit('b'))
      dispatchWindowKey(modInit('j'))
      dispatchWindowKey({ key: 'l', ctrlKey: true })
      dispatchWindowKey({ key: 'o', ctrlKey: true })
      dispatchWindowKey({ key: '.', ctrlKey: true })
      dispatchWindowKey({ key: ';', ctrlKey: true })
      dispatchWindowKey({ key: 'Escape' })
      dispatchWindowKey({ key: 'Escape' })
      await flushMicrotasks()

      assert.equal(fired.length, 0)
      act(() => {
        window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'open-shortcuts', panel: 'primary' } }))
      })
      assert.equal(capturedStore?.activeModal, null)
      assert.equal(capturedStore?.sidebarCollapsed, false)
      assert.equal(capturedStore?.workbenchOpen, false)
      assert.equal(abortCalls.length, 0)
    } finally {
      window.removeEventListener('helmx:shortcut', listener)
    }
  })

  test('HelmxStoreProvider split-focus routing and global single-key shortcut dispatch (Ctrl+L/O, Mod+K/B/J)', async () => {
    const store = await mountProvider('#/c/1', {
      ui: [
        {
          pluginId: 'ext:plan-like',
          surface: 'commandPalette',
          spec: {
            id: 'toggle-mode',
            title: 'Toggle Plan mode',
            shortcut: 'Ctrl+.',
            actionId: 'toggle',
            scope: {},
          },
        },
      ],
    })
    assert.equal(store.focusedPanel, 'primary')

    // Open the split, test Pointer/Focus entering split, and closing the split auto-resets to primary
    await act(async () => {
      capturedStore?.openTarget({ kind: 'conversation', conversationId: 2 }, { split: true })
    })
    await flushMicrotasks()
    assert.deepEqual(capturedStore?.rightTarget, { kind: 'conversation', conversationId: 2 })

    const splitInput = document.querySelector<HTMLElement>('[data-testid="split-input"]')
    const primaryInput = document.querySelector<HTMLElement>('[data-testid="primary-input"]')
    assert.ok(splitInput && primaryInput)

    await act(async () => {
      splitInput.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    })
    assert.equal(capturedStore?.focusedPanel, 'split')

    const fired: HelmxShortcutDetail[] = []
    const onShortcut = (ev: Event) => {
      fired.push((ev as CustomEvent<HelmxShortcutDetail>).detail)
    }
    window.addEventListener('helmx:shortcut', onShortcut)

    try {
      const evL1 = dispatchWindowKey({ key: 'l', ctrlKey: true })
      assert.equal(evL1.defaultPrevented, true, 'Ctrl+L must call preventDefault')

      const evO1 = dispatchWindowKey({ key: 'o', ctrlKey: true })
      assert.equal(evO1.defaultPrevented, true, 'Ctrl+O must call preventDefault')

      const evDot1 = dispatchWindowKey({ key: '.', ctrlKey: true })
      assert.equal(evDot1.defaultPrevented, true, 'Ctrl+. must call preventDefault')

      const evSemi1 = dispatchWindowKey({ key: ';', ctrlKey: true })
      assert.equal(evSemi1.defaultPrevented, true, 'Ctrl+; must call preventDefault')

      assert.deepEqual(fired, [
        { action: 'toggle-model-picker', panel: 'split' },
        { action: 'toggle-process-groups', panel: 'split' },
        { action: 'run-plugin-command', panel: 'split', pluginId: 'ext:plan-like', commandId: 'toggle-mode' },
        { action: 'toggle-plus-menu', panel: 'split' },
      ])

      // Open .composer-plus-menu -> re-pressing Ctrl+; still dispatches toggle-plus-menu (not blocked by its own menu)
      const selfPlusMenu = document.createElement('div')
      selfPlusMenu.setAttribute('role', 'menu')
      selfPlusMenu.className = 'composer-plus-menu'
      document.body.appendChild(selfPlusMenu)
      const countBeforePlusToggle = fired.length
      const evSemiClose = dispatchWindowKey({ key: ';', ctrlKey: true })
      assert.equal(evSemiClose.defaultPrevented, true, 'Ctrl+; must still dispatch when .composer-plus-menu is open')
      assert.deepEqual(fired.slice(countBeforePlusToggle), [{ action: 'toggle-plus-menu', panel: 'split' }])
      selfPlusMenu.remove()

      // Other open [role="listbox"] blocks Ctrl+;
      const otherList = document.createElement('div')
      otherList.setAttribute('role', 'listbox')
      document.body.appendChild(otherList)
      const countBeforeListBlock = fired.length
      const evSemiBlockedByList = dispatchWindowKey({ key: ';', ctrlKey: true })
      assert.equal(evSemiBlockedByList.defaultPrevented, false)
      assert.equal(fired.length, countBeforeListBlock)
      otherList.remove()

      // Switch back to primary, then to split, and verify closing the split auto-resets to primary
      await act(async () => {
        primaryInput.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      })
      assert.equal(capturedStore?.focusedPanel, 'primary')
      await act(async () => {
        splitInput.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      })
      assert.equal(capturedStore?.focusedPanel, 'split')

      await act(async () => {
        capturedStore?.closeRightStage()
      })
      assert.equal(capturedStore?.rightTarget, null)
      assert.equal(capturedStore?.focusedPanel, 'primary')

      const evL2 = dispatchWindowKey({ key: 'l', ctrlKey: true })
      assert.equal(evL2.defaultPrevented, true)
      assert.deepEqual(fired[fired.length - 1], { action: 'toggle-model-picker', panel: 'primary' })

      // With the ModelPicker popover open (carrying role="dialog" + .composer-model-popover):
      // a second Ctrl+L still dispatches toggle-model-picker to close the popover; Ctrl+O stays blocked
      const modelPopover = document.createElement('div')
      modelPopover.setAttribute('role', 'dialog')
      modelPopover.className = 'helmx-popover-content composer-model-popover'
      document.body.appendChild(modelPopover)
      const countBeforePopover = fired.length
      const evLToggleClose = dispatchWindowKey({ key: 'l', ctrlKey: true })
      assert.equal(evLToggleClose.defaultPrevented, true, 'with ModelPicker open, a second Ctrl+L must still dispatch the close event')
      const evOBlockedByPopover = dispatchWindowKey({ key: 'o', ctrlKey: true })
      assert.equal(evOBlockedByPopover.defaultPrevented, false)
      const evDotBlockedByPopover = dispatchWindowKey({ key: '.', ctrlKey: true })
      assert.equal(evDotBlockedByPopover.defaultPrevented, false)
      assert.deepEqual(fired.slice(countBeforePopover), [{ action: 'toggle-model-picker', panel: 'primary' }])
      modelPopover.remove()

      // With a plain modal/drawer [role="dialog"] open: Ctrl+L must be intercepted and never dispatched
      const normalDialog = document.createElement('div')
      normalDialog.setAttribute('role', 'dialog')
      document.body.appendChild(normalDialog)
      const countBeforeNormalDialog = fired.length
      const evLBlocked = dispatchWindowKey({ key: 'l', ctrlKey: true })
      assert.equal(evLBlocked.defaultPrevented, false)
      const evSemiBlockedByDialog = dispatchWindowKey({ key: ';', ctrlKey: true })
      assert.equal(evSemiBlockedByDialog.defaultPrevented, false)
      assert.equal(fired.length, countBeforeNormalDialog)
      normalDialog.remove()
    } finally {
      window.removeEventListener('helmx:shortcut', onShortcut)
    }

    // Mod+K: toggle the CommandPaletteModal
    dispatchWindowKey(modInit('k'))
    assert.equal(capturedStore?.activeModal?.kind, 'command-palette')
    dispatchWindowKey(modInit('k'))
    assert.equal(capturedStore?.activeModal, null)

    // Mod+J: open workbench, then losslessly collapse/expand without wiping tabs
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
    assert.equal(capturedStore?.rightStage.tabs.length, 1, 'Mod+J 再次按下无损收起，保留后台标签组')
    dispatchWindowKey(modInit('j'))
    assert.equal(capturedStore?.rightOpen, true)
    assert.equal(capturedStore?.rightCollapsed, false)
    assert.equal(capturedStore?.workbenchOpen, true)
    await act(async () => {
      capturedStore?.closeRightStage()
    })
    await flushMicrotasks()

    // Mod+J with a right conversation open: losslessly collapses/expands without mutating tabs
    await act(async () => {
      capturedStore?.openRightConversation(2)
    })
    await flushMicrotasks()
    assert.deepEqual(capturedStore?.rightStage.tabs, [{ kind: 'conversation', conversationId: 2 }])
    assert.equal(capturedStore?.rightOpen, true)
    dispatchWindowKey(modInit('j'))
    assert.equal(capturedStore?.rightOpen, false, '右舞台会话打开时 Mod+J 应无损收起右侧舞台')
    assert.equal(capturedStore?.rightCollapsed, true)
    assert.deepEqual(capturedStore?.rightStage.tabs, [{ kind: 'conversation', conversationId: 2 }])
    dispatchWindowKey(modInit('j'))
    assert.equal(capturedStore?.rightOpen, true, '再次按 Mod+J 应展开并恢复 c:2')
    assert.equal(capturedStore?.rightCollapsed, false)
    assert.deepEqual(capturedStore?.rightStage.tabs, [{ kind: 'conversation', conversationId: 2 }])
    await act(async () => {
      capturedStore?.closeRightStage()
    })
    await flushMicrotasks()

    // Mod+J stays blocked behind a non-drawer modal (command palette)
    await act(async () => {
      capturedStore?.setActiveModal({ kind: 'command-palette' })
    })
    await flushMicrotasks()
    dispatchWindowKey(modInit('j'))
    assert.equal(capturedStore?.workbenchOpen, false, '命令面板打开时 Mod+J 应保持阻断')
    await act(async () => {
      capturedStore?.setActiveModal(null)
    })
    await flushMicrotasks()

    // Mod+B: toggle the desktop sidebar collapse and persist it to localStorage
    assert.equal(capturedStore?.sidebarCollapsed, false)
    dispatchWindowKey(modInit('b'))
    assert.equal(capturedStore?.sidebarCollapsed, true)
    assert.equal(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY), '1')

    // A remount restores the collapsed state from localStorage
    act(() => root?.unmount())
    root = undefined
    host?.remove()
    host = undefined

    const remountedStore = await mountProvider('#/c/1')
    assert.equal(remountedStore.sidebarCollapsed, true)

    dispatchWindowKey(modInit('b'))
    assert.equal(capturedStore?.sidebarCollapsed, false)
    assert.equal(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY), '0')
  })

  test('HelmxStoreProvider double-Esc misfire-protection state machine (overlay interception / non-running skip / 1.5s timeout reset / double-tap abort)', async () => {
    const escWindowMs = 30
    await mountProvider('#/c/1', { escAbortWindowMs: escWindowMs })

    // 1) Pressing Esc on an idle conversation (#1) never arms or aborts
    dispatchWindowKey({ key: 'Escape' })
    dispatchWindowKey({ key: 'Escape' })
    assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)
    assert.equal(abortCalls.length, 0)

    // Open the split (#2 is working) and focus split
    await act(async () => {
      capturedStore?.openTarget({ kind: 'conversation', conversationId: 2 }, { split: true })
    })
    await flushMicrotasks()
    await act(async () => {
      capturedStore?.setFocusedPanel?.('split')
    })

    // 2) If an inner element calls stopPropagation, or the key carries Shift, the armed state is never entered
    dispatchWindowKey({ key: 'Escape', shiftKey: true })
    assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)

    const consumerInput = document.querySelector<HTMLElement>('[data-testid="esc-consumer-input"]')
    assert.ok(consumerInput)
    dispatchWindowKey({ key: 'Escape' }, consumerInput)
    assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)

    // 3) With a global modal or [role="dialog"] / workbench open, the Esc abort never triggers
    await act(async () => {
      capturedStore?.setActiveModal({ kind: 'command-palette' })
    })
    dispatchWindowKey({ key: 'Escape' })
    assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)

    await act(async () => {
      capturedStore?.setActiveModal(null)
      capturedStore?.setWorkbenchOpen(true)
    })
    dispatchWindowKey({ key: 'Escape' })
    assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)

    await act(async () => {
      capturedStore?.setWorkbenchOpen(false)
    })

    // 3b) When an italic preview tab is active and primary is idle, Escape closes the active preview tab
    await act(async () => {
      capturedStore?.openFilePreview({ conversationId: 1, path: 'README.md' })
    })
    assert.equal(capturedStore?.rightStage.previewKey, 'file:1:README.md')
    dispatchWindowKey({ key: 'Escape' })
    assert.equal(capturedStore?.rightStage.previewKey, undefined, 'Escape 应关闭当前激活的右侧预览标签页')
    assert.equal(capturedStore?.rightStage.tabs.length, 1, '关闭预览标签页后应恢复先前的右侧标签页')
    assert.equal(capturedStore?.rightStage.activeKey, 'c:2')

    const popover = document.createElement('div')
    popover.setAttribute('role', 'dialog')
    document.body.appendChild(popover)
    dispatchWindowKey({ key: 'Escape' })
    assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)
    popover.remove()

    // 4) The first Esc enters the 1.5s armed notice without aborting immediately
    dispatchWindowKey({ key: 'Escape' })
    assert.equal(capturedStore?.pendingEscAbortConversationId, 2)
    assert.equal(abortCalls.length, 0)

    // 5) Past the armed window it resets automatically
    await waitForCondition(() => (capturedStore?.pendingEscAbortConversationId ?? null) === null, 1_000, 2)
    assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)
    assert.equal(abortCalls.length, 0)

    // 6) Two Esc presses within 1.5s abort the focusedPanel's conversation #2
    dispatchWindowKey({ key: 'Escape' })
    assert.equal(capturedStore?.pendingEscAbortConversationId, 2)
    dispatchWindowKey({ key: 'Escape' })
    await waitForCondition(() => abortCalls.length === 1)
    assert.deepEqual(abortCalls, [2])
    assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null)

    // 7) Unmounting while armed cleans up the timer properly (no errors/exceptions)
    dispatchWindowKey({ key: 'Escape' })
    assert.equal(capturedStore?.pendingEscAbortConversationId, 2)
  })

  test('App right-stage containers with data-helmx-panel capture focus and coordinate workbench and sidebar-collapsed', async () => {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, '1')
    await mountApp(
      '#/c/1?right=wb/artifacts',
      () =>
        host?.querySelector('[data-helmx-panel="split"]') !== null &&
        host?.querySelector('[data-helmx-panel="primary"] [data-composer-draft-managed="true"]') !== null &&
        document.querySelector('.helmx-workbench-view') !== null &&
        artifactRequests.includes(1),
    )

    const shell = host!.querySelector<HTMLElement>('.helmx-shell')
    assert.ok(shell, 'App must render .helmx-shell')
    assert.equal(shell.classList.contains('sidebar-collapsed'), true, 'with the collapsed state saved in localStorage, App must attach .sidebar-collapsed')

    // Press Mod+B to expand the sidebar
    dispatchWindowKey(modInit('b'))
    assert.equal(shell.classList.contains('sidebar-collapsed'), false, 'Mod+B must remove .sidebar-collapsed')

    const primaryPane = host!.querySelector<HTMLElement>('[data-helmx-panel="primary"]')
    const splitPane = host!.querySelector<HTMLElement>('[data-helmx-panel="split"]')
    assert.ok(primaryPane, 'the primary pane must carry data-helmx-panel="primary"')
    assert.ok(splitPane, 'the split pane must carry data-helmx-panel="split"')

    // ConversationPane New Topic and Workbench buttons carry platform shortcut tooltips
    const convNewTopicBtn = primaryPane.querySelector<HTMLButtonElement>('.conversation-topbar button[aria-label="New topic"]')
    assert.ok(
      convNewTopicBtn?.getAttribute('title')?.includes(formatModShiftShortcut('O')),
      'ConversationPane New Topic tooltip must include Mod+Shift+O',
    )
    const workbenchBtn = primaryPane.querySelector<HTMLButtonElement>('button[aria-label^="Workbench"]')
    assert.ok(
      workbenchBtn?.getAttribute('title')?.includes(formatModShortcut('J')),
      'ConversationPane Workbench tooltip must include Mod+J',
    )

    // Standalone workbench initially displays #1's artifacts
    const workbenchInitial = document.querySelector<HTMLElement>('.helmx-workbench-view')
    assert.ok(workbenchInitial, 'with right=wb/artifacts the .helmx-workbench-view must be open')
    assert.match(workbenchInitial.textContent ?? '', /primary-artifact\.md/)

    // Navigating right stage to conversation #2's Artifacts panel displays #2's artifacts
    window.history.replaceState(null, '', '#/c/1?right=wb%402%2Fartifacts')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(
      () =>
        artifactRequests.includes(2) &&
        (document.querySelector('.right-stage-frame[data-right-frame-visible="true"] .helmx-workbench-view')?.textContent ?? '').includes('split-artifact.md'),
    )
    assert.equal(artifactRequests.includes(2), true, 'right conversation inline surface shows conversation #2 artifacts')
    assert.match(document.querySelector('.right-stage-frame[data-right-frame-visible="true"] .helmx-workbench-view')?.textContent ?? '', /split-artifact\.md/)
  })

  test('Mod+/ toggles ShortcutsModal (including IME Slash fallback and open-shortcuts event), and Mod+Shift+O resolves new topic or focuses standby composer', async () => {
    const profiles: Profile[] = [
      { id: 'assistant', name: 'Assistant' },
      { id: 'coder', name: 'Coder' },
    ]
    const conversations: ConversationSummary[] = [
      makeConversation(1, { profileId: 'coder', nodeId: 'remote-1', cwd: '/remote/repo', updatedAt: 500 }),
      makeConversation(2, { profileId: 'assistant', nodeId: 'local', cwd: '', updatedAt: 100 }),
    ]
    await mountProvider('#/overview', {
      conversations,
      profiles,
      ui: [
        {
          pluginId: 'ext:plan-like',
          surface: 'commandPalette',
          spec: {
            id: 'toggle-mode',
            title: 'Toggle Plan mode',
            shortcut: 'Ctrl+.',
            actionId: 'toggle',
            scope: {},
          },
        },
      ],
    })

    // 1) Mod+/ toggles ShortcutsModal open and closed (including from inside an input and via IME code:'Slash')
    const primaryInput = document.querySelector<HTMLInputElement>('[data-testid="primary-input"]')!
    primaryInput.focus()
    const evOpen = dispatchWindowKey(modInit('/'), primaryInput)
    assert.equal(evOpen.defaultPrevented, true)
    assert.deepEqual(capturedStore?.activeModal, { kind: 'shortcuts' })

    const evCloseIme = dispatchWindowKey({ ...modInit('、'), code: 'Slash' }, primaryInput)
    assert.equal(evCloseIme.defaultPrevented, true)
    assert.equal(capturedStore?.activeModal, null)

    // 2) Switching from command-palette -> Mod+/ lands cleanly on shortcuts
    await act(async () => {
      capturedStore?.setActiveModal({ kind: 'command-palette' })
    })
    dispatchWindowKey(modInit('/'))
    assert.deepEqual(capturedStore?.activeModal, { kind: 'shortcuts' })
    await act(async () => {
      capturedStore?.setActiveModal(null)
    })

    // 3) AlertDialog blocks Mod+/ and open-shortcuts event
    const alertDialog = document.createElement('div')
    alertDialog.setAttribute('role', 'alertdialog')
    document.body.appendChild(alertDialog)
    const evBlocked = dispatchWindowKey(modInit('/'))
    assert.equal(evBlocked.defaultPrevented, false)
    assert.equal(capturedStore?.activeModal, null)
    act(() => {
      window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'open-shortcuts', panel: 'primary' } }))
    })
    assert.equal(capturedStore?.activeModal, null)
    alertDialog.remove()

    // 4) helmx:shortcut { action: 'open-shortcuts' } opens ShortcutsModal cleanly
    act(() => {
      window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'open-shortcuts', panel: 'primary' } }))
    })
    assert.deepEqual(capturedStore?.activeModal, { kind: 'shortcuts' })
    await act(async () => {
      capturedStore?.setActiveModal(null)
    })

    // 5) Mod+Shift+O from Overview navigates to first candidate standby (coder), NOT Profile Center
    const evOverviewNew = dispatchWindowKey({ ...modInit('O'), shiftKey: true })
    assert.equal(evOverviewNew.defaultPrevented, true)
    assert.deepEqual(capturedStore?.primaryTarget, { kind: 'agent', profileId: 'coder' })

    // 6) Mod+Shift+O while already on multi-profile standby dispatches toggle-profile-picker without wiping target
    const fired: HelmxShortcutDetail[] = []
    const onShortcut = (ev: Event) => {
      fired.push((ev as CustomEvent<HelmxShortcutDetail>).detail)
    }
    window.addEventListener('helmx:shortcut', onShortcut)
    try {
      const evAlreadyStandby = dispatchWindowKey({ ...modInit('O'), shiftKey: true })
      assert.equal(evAlreadyStandby.defaultPrevented, true)
      assert.deepEqual(fired, [{ action: 'toggle-profile-picker', panel: 'primary' }])

      // Open .agent-standby-profile-popover: second Mod+Shift+O still dispatches toggle-profile-picker,
      // while Ctrl+L, Ctrl+O, Ctrl+. remain blocked
      const profilePopover = document.createElement('div')
      profilePopover.setAttribute('role', 'dialog')
      profilePopover.className = 'helmx-popover-content composer-popover agent-standby-profile-popover'
      document.body.appendChild(profilePopover)
      const beforePopover = fired.length
      const evToggleClose = dispatchWindowKey({ ...modInit('O'), shiftKey: true })
      assert.equal(evToggleClose.defaultPrevented, true)
      assert.equal(dispatchWindowKey({ key: 'l', ctrlKey: true }).defaultPrevented, false)
      assert.equal(dispatchWindowKey({ key: 'o', ctrlKey: true }).defaultPrevented, false)
      assert.equal(dispatchWindowKey({ key: '.', ctrlKey: true }).defaultPrevented, false)
      assert.deepEqual(fired.slice(beforePopover), [{ action: 'toggle-profile-picker', panel: 'primary' }])
      profilePopover.remove()

      // Non-profile-picker dialog blocks Mod+Shift+O on standby
      const modelPopoverOnStandby = document.createElement('div')
      modelPopoverOnStandby.setAttribute('role', 'dialog')
      modelPopoverOnStandby.className = 'helmx-popover-content composer-model-popover'
      document.body.appendChild(modelPopoverOnStandby)
      const beforeBlocked = fired.length
      const evBlockedByModel = dispatchWindowKey({ ...modInit('O'), shiftKey: true })
      assert.equal(evBlockedByModel.defaultPrevented, false)
      assert.equal(fired.length, beforeBlocked)
      modelPopoverOnStandby.remove()

      // 7) Mod+Shift+O from human conversation inherits (nodeId, cwd)
      await act(async () => {
        capturedStore?.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      const evConvNew = dispatchWindowKey({ ...modInit('O'), shiftKey: true })
      assert.equal(evConvNew.defaultPrevented, true)
      assert.deepEqual(capturedStore?.primaryTarget, {
        kind: 'agent',
        profileId: 'coder',
        nodeId: 'remote-1',
        cwd: '/remote/repo',
      })

      // 8) IME-safe Ctrl+. (Chinese period '。' with code: 'Period') dispatches plugin command when declared
      const beforeDot = fired.length
      const evImeDot = dispatchWindowKey({ key: '。', code: 'Period', ctrlKey: true })
      assert.equal(evImeDot.defaultPrevented, true)
      assert.deepEqual(fired.slice(beforeDot), [
        { action: 'run-plugin-command', panel: 'primary', pluginId: 'ext:plan-like', commandId: 'toggle-mode' },
      ])

      // 9) Unbound plugin chord is not swallowed by the host
      const beforeUnbound = fired.length
      const evUnbound = dispatchWindowKey({ key: 'm', ctrlKey: true, shiftKey: true })
      assert.equal(evUnbound.defaultPrevented, false)
      assert.equal(fired.length, beforeUnbound)
    } finally {
      window.removeEventListener('helmx:shortcut', onShortcut)
    }
  })

  test('App renders ShortcutsModal on Mod+/ with plugin-declared shortcuts and keeps URL hash clean', async () => {
    await mountApp(
      '#/overview',
      () => host?.querySelector('.overview-card') !== null,
      {
        ui: [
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
        ],
      },
    )

    dispatchWindowKey(modInit('/'))
    await waitForCondition(() => {
      const m = document.querySelector<HTMLElement>('.shortcuts-modal')
      return m !== null && document.activeElement === m && (m.textContent ?? '').includes('Toggle Plan mode')
    })

    const modal = document.querySelector<HTMLElement>('.shortcuts-modal')
    assert.ok(modal !== null, 'Mod+/ must render ShortcutsModal')
    const closeBtn = modal.querySelector<HTMLButtonElement>('button')
    assert.ok(document.activeElement === modal, 'opening ShortcutsModal focuses dialog container, not close button')
    assert.ok(closeBtn !== null && document.activeElement !== closeBtn, 'ShortcutsModal close button must not be auto-focused')
    const text = modal.textContent ?? ''
    assert.ok(text.includes('Keyboard shortcuts'))
    assert.ok(text.includes('Navigation'))
    assert.ok(text.includes('Conversation'))
    assert.ok(text.includes('Composer'))
    assert.ok(text.includes('Ctrl+;'))
    assert.ok(text.includes('Toggle attachments & actions menu'))
    assert.equal(text.includes('Focus message input'), true)
    assert.ok(text.includes('Toggle Plan mode'))
    assert.ok(text.includes('Ctrl+.'))
    assert.equal(window.location.hash.includes('modal='), false, 'ShortcutsModal must remain transient and never enter URL hash')
  })

  test('App end-to-end: AgentStandbyPane All shortcuts opens ShortcutsModal (with/without builtin:plan Ctrl+.) and Mod+Shift+O refocuses without wiping draft', async () => {
    const planCommandUi: PluginUiContribution[] = [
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

    await mountApp(
      '#/a/assistant',
      () => host?.querySelector('button.agent-standby-shortcuts-all') !== null && sendEvent !== undefined,
      { ui: planCommandUi },
    )

    const allShortcutsBtn = host!.querySelector<HTMLButtonElement>('button.agent-standby-shortcuts-all')
    assert.ok(allShortcutsBtn !== null, 'AgentStandbyPane must render the All shortcuts button')

    // Click All shortcuts -> opens ShortcutsModal displaying builtin:plan Ctrl+.
    await act(async () => {
      allShortcutsBtn.click()
    })
    await waitForCondition(() => (document.querySelector('.shortcuts-modal')?.textContent ?? '').includes('Toggle Plan mode'))

    const modalWithPlan = document.querySelector<HTMLElement>('.shortcuts-modal')
    assert.ok(modalWithPlan !== null, 'clicking All shortcuts inside AgentStandbyPane must open ShortcutsModal')
    const modalTextWithPlan = modalWithPlan.textContent ?? ''
    assert.ok(modalTextWithPlan.includes('Toggle Plan mode'))
    assert.ok(modalTextWithPlan.includes('Ctrl+.'))

    // Close ShortcutsModal via Mod+/
    dispatchWindowKey(modInit('/'))
    await waitForCondition(() => document.querySelector('.shortcuts-modal') === null)
    assert.ok(document.querySelector('.shortcuts-modal') === null, 'Mod+/ closes ShortcutsModal')

    // Type an unsent draft in WYSIWYG standby composer, blur it, then press Mod+Shift+O -> focuses composer without wiping draft
    const editor = await waitForComposerEditor(host!)
    await typeComposerText(editor, 'keep unsent standby draft')
    assert.equal(readComposerText(editor), 'keep unsent standby draft')

    editor.blur()
    assert.ok(document.activeElement !== editor, 'composer is blurred before Mod+Shift+O')

    const evRefocus = dispatchWindowKey({ ...modInit('O'), shiftKey: true })
    assert.equal(evRefocus.defaultPrevented, true)
    assert.ok(document.activeElement === editor, 'Mod+Shift+O on same standby page must focus composer')
    assert.equal(readComposerText(editor), 'keep unsent standby draft', 'Mod+Shift+O must preserve unsent standby draft')

    // Remount without builtin:plan command -> ShortcutsModal omits Ctrl+.
    act(() => root?.unmount())
    root = undefined
    host!.remove()
    await mountApp(
      '#/a/assistant',
      () => host?.querySelector('button.agent-standby-shortcuts-all') !== null && sendEvent !== undefined,
      { ui: [] },
    )

    const allShortcutsBtnNoPlan = host!.querySelector<HTMLButtonElement>('button.agent-standby-shortcuts-all')
    assert.ok(allShortcutsBtnNoPlan !== null)
    await act(async () => {
      allShortcutsBtnNoPlan.click()
    })
    await waitForCondition(() => document.querySelector('.shortcuts-modal') !== null)

    const modalWithoutPlan = document.querySelector<HTMLElement>('.shortcuts-modal')
    assert.ok(modalWithoutPlan !== null, 'clicking All shortcuts opens ShortcutsModal when builtin:plan is disabled')
    const modalTextNoPlan = modalWithoutPlan.textContent ?? ''
    assert.ok(modalTextNoPlan.includes('Keyboard shortcuts'))
    assert.equal(modalTextNoPlan.includes('Ctrl+.'), false, 'ShortcutsModal must omit Ctrl+. when builtin:plan is disabled')
    assert.equal(modalTextNoPlan.includes('Toggle Plan mode'), false)
  })

  test('in-flow workbench [role="listbox"] and hidden <Activity> frames do not block Escape un-maximize or Ctrl+;', async () => {
    await mountApp(
      '#/c/1?right=wb/artifacts',
      () =>
        host?.querySelector('[data-helmx-panel="split"]') !== null &&
        host?.querySelector('[data-helmx-panel="primary"] [data-composer-draft-managed="true"]') !== null &&
        document.querySelector('.helmx-workbench-view') !== null &&
        artifactRequests.includes(1),
    )

    const panesEl = host!.querySelector<HTMLElement>('.helmx-panes')
    const primaryPane = host!.querySelector<HTMLElement>('[data-helmx-panel="primary"]')
    const rightPane = host!.querySelector<HTMLElement>('[data-helmx-panel="split"]')
    assert.ok(panesEl && primaryPane && rightPane, 'split layout containers must mount')

    const wbView = rightPane.querySelector<HTMLElement>('.helmx-workbench-view')
    assert.ok(wbView, 'workbench view must mount inside right stage')
    const inFlowListbox = document.createElement('div')
    inFlowListbox.className = 'chg-files-list'
    inFlowListbox.setAttribute('role', 'listbox')
    wbView.appendChild(inFlowListbox)

    // Maximize right stage while in-flow workbench [role="listbox"] is visible, then Esc must restore split
    const maxBtn = rightPane.querySelector<HTMLButtonElement>('.right-stage-maximize-btn')
    assert.ok(maxBtn, 'right-stage maximize button must exist')
    await act(async () => {
      maxBtn.click()
    })
    await waitForCondition(() => panesEl.classList.contains('is-right-maximized'))

    const escRestoreEv = dispatchWindowKey({ key: 'Escape' })
    assert.equal(escRestoreEv.defaultPrevented, true, 'Escape must restore maximized right stage despite in-flow workbench [role="listbox"]')
    await waitForCondition(() => !panesEl.classList.contains('is-right-maximized'))

    // Focus primary pane and verify Ctrl+; still dispatches toggle-plus-menu while right workbench has [role="listbox"]
    const primaryTextarea = primaryPane.querySelector<HTMLElement>('[data-composer-draft-managed="true"]')
    assert.ok(primaryTextarea, 'primary composer editable must exist')
    await act(async () => {
      primaryTextarea.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    })

    const fired: HelmxShortcutDetail[] = []
    const onShortcut = (ev: Event) => {
      fired.push((ev as CustomEvent<HelmxShortcutDetail>).detail)
    }
    window.addEventListener('helmx:shortcut', onShortcut)

    try {
      const semiWithVisibleListbox = dispatchWindowKey({ key: ';', ctrlKey: true })
      assert.equal(semiWithVisibleListbox.defaultPrevented, true, 'Ctrl+; must dispatch with visible in-flow workbench [role="listbox"]')
      assert.deepEqual(fired, [{ action: 'toggle-plus-menu', panel: 'primary' }])

      // Wait for ComposerInputShell's plus menu to open, then toggle it closed with Ctrl+;
      await waitForCondition(() => document.querySelector('.composer-plus-menu') !== null)
      const closeSemiWithVisibleListbox = dispatchWindowKey({ key: ';', ctrlKey: true })
      assert.equal(closeSemiWithVisibleListbox.defaultPrevented, true, 're-pressing Ctrl+; toggles plus menu closed')
      await waitForCondition(() => document.querySelector('.composer-plus-menu') === null)

      // Switch right stage tab so the primary-scoped workbench frame moves into React <Activity mode="hidden"> ([hidden])
      window.history.replaceState(null, '', '#/c/1?right=wb%402%2Fartifacts')
      await act(async () => {
        window.dispatchEvent(new HashChangeEvent('hashchange'))
      })
      await waitForCondition(() => {
        const hiddenWorkbench = rightPane.querySelector<HTMLElement>('.right-stage-frame[hidden] .chg-files-list[role="listbox"]')
        const activeSplitConv = rightPane.querySelector<HTMLElement>('.right-stage-frame[data-right-frame-visible="true"] .helmx-workbench-view')
        return hiddenWorkbench !== null && activeSplitConv !== null
      })

      // Maximize again with the hidden [hidden] <Activity> workbench listbox still in DOM, then press Escape & Ctrl+;
      await act(async () => {
        rightPane.querySelector<HTMLButtonElement>('.right-stage-maximize-btn')!.click()
      })
      await waitForCondition(() => panesEl.classList.contains('is-right-maximized'))

      const escAfterSwitchEv = dispatchWindowKey({ key: 'Escape' })
      assert.equal(escAfterSwitchEv.defaultPrevented, true, 'Escape must restore maximized right stage even with hidden <Activity> listbox in DOM')
      await waitForCondition(() => !panesEl.classList.contains('is-right-maximized'))

      await act(async () => {
        primaryTextarea.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      })
      const countBeforeSecondSemi = fired.length
      const semiAfterSwitchEv = dispatchWindowKey({ key: ';', ctrlKey: true })
      assert.equal(semiAfterSwitchEv.defaultPrevented, true, 'Ctrl+; must still dispatch when <Activity mode="hidden"> retains a [role="listbox"]')
      assert.deepEqual(fired.slice(countBeforeSecondSemi), [{ action: 'toggle-plus-menu', panel: 'primary' }])
    } finally {
      window.removeEventListener('helmx:shortcut', onShortcut)
    }
  })

  test('Ctrl+; and Mod+I route to primary composer when right pane workbench is focused', async () => {
    await mountApp(
      '#/c/1?right=wb/artifacts',
      () =>
        host?.querySelector('[data-helmx-panel="split"]') !== null &&
        host?.querySelector('[data-helmx-panel="primary"] [data-composer-draft-managed="true"]') !== null &&
        document.querySelector('.helmx-workbench-view') !== null &&
        artifactRequests.includes(1),
    )

    const panesEl = host!.querySelector<HTMLElement>('.helmx-panes')
    const primaryPane = host!.querySelector<HTMLElement>('[data-helmx-panel="primary"]')
    const rightPane = host!.querySelector<HTMLElement>('[data-helmx-panel="split"]')
    const primaryTextarea = primaryPane?.querySelector<HTMLElement>('[data-composer-draft-managed="true"]')
    const wbView = rightPane?.querySelector<HTMLElement>('.helmx-workbench-view')
    assert.ok(panesEl && primaryPane && rightPane && primaryTextarea && wbView)

    // Focus the right workbench pane so store.focusedPanel === 'split'
    primaryTextarea.blur()
    await act(async () => {
      wbView.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    })
    assert.ok(document.activeElement !== primaryTextarea)

    // Mod+I from split-focused workbench focuses primary composer
    const modIEv = dispatchWindowKey(modInit('i'))
    assert.equal(modIEv.defaultPrevented, true, 'Mod+I must route to primary composer when right workbench is focused')
    assert.ok(document.activeElement === primaryTextarea, 'Mod+I must focus primary composer')

    // Re-focus right workbench pane so focusedPanel === 'split' again, then press Ctrl+;
    primaryTextarea.blur()
    await act(async () => {
      wbView.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    })

    const fired: HelmxShortcutDetail[] = []
    const onShortcut = (ev: Event) => {
      fired.push((ev as CustomEvent<HelmxShortcutDetail>).detail)
    }
    window.addEventListener('helmx:shortcut', onShortcut)

    try {
      const semiEv = dispatchWindowKey({ key: ';', ctrlKey: true })
      assert.equal(semiEv.defaultPrevented, true, 'Ctrl+; must dispatch even when split-focused on right workbench')
      assert.deepEqual(fired, [{ action: 'toggle-plus-menu', panel: 'primary' }])
      await waitForCondition(() => document.querySelector('.composer-plus-menu') !== null)

      const closeSemiEv = dispatchWindowKey({ key: ';', ctrlKey: true })
      assert.equal(closeSemiEv.defaultPrevented, true)
      await waitForCondition(() => document.querySelector('.composer-plus-menu') === null)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })

      // Maximizing right workbench makes primary inert -> Ctrl+; is suppressed instead of misfiring on split
      const maxBtn = rightPane.querySelector<HTMLButtonElement>('.right-stage-maximize-btn')
      assert.ok(maxBtn)
      await act(async () => {
        maxBtn.click()
      })
      await waitForCondition(() => panesEl.classList.contains('is-right-maximized'))

      const countBeforeMax = fired.length
      const semiWhileMaxEv = dispatchWindowKey({ key: ';', ctrlKey: true })
      assert.equal(semiWhileMaxEv.defaultPrevented, false, 'Ctrl+; must suppress when right workbench is maximized and primary is inert')
      assert.equal(fired.length, countBeforeMax)
    } finally {
      window.removeEventListener('helmx:shortcut', onShortcut)
    }
  })

  test('F6/Shift+F6 cycles visible focus regions with atomic focusedPanel sync; Mod+J moves DOM focus into right stage and returns to primary on collapse', async () => {
    await mountApp(
      '#/c/1?right=wb/artifacts',
      () =>
        host?.querySelector('aside.helmx-sidebar') !== null &&
        host?.querySelector('[data-helmx-panel="primary"] [data-composer-draft-managed="true"]') !== null &&
        host?.querySelector('[data-helmx-panel="split"]') !== null &&
        document.querySelector('.helmx-workbench-view') !== null,
    )

    const sidebar = host!.querySelector<HTMLElement>('aside.helmx-sidebar')!
    const primaryPane = host!.querySelector<HTMLElement>('[data-helmx-panel="primary"]')!
    const rightPane = host!.querySelector<HTMLElement>('[data-helmx-panel="split"]')!

    // Add a synthetic minimized bar & docked complementary window to verify full region cycle
    const docked = document.createElement('div')
    docked.setAttribute('role', 'complementary')
    docked.setAttribute('data-window-mode', 'docked')
    docked.className = 'helmx-modal helmx-modal-docked'
    const dockedBtn = document.createElement('button')
    dockedBtn.textContent = 'Docked action'
    docked.appendChild(dockedBtn)
    document.body.appendChild(docked)

    const minBar = document.createElement('div')
    minBar.className = 'helmx-modal-minimized-bar'
    const restoreBtn = document.createElement('button')
    restoreBtn.className = 'helmx-modal-minimized-restore'
    restoreBtn.textContent = 'Restore'
    minBar.appendChild(restoreBtn)
    document.body.appendChild(minBar)

    try {
      // Start from Sidebar -> F6 cycles Sidebar -> Primary -> Split -> Docked -> MinimizedBar -> Sidebar
      const railBtn = sidebar.querySelector<HTMLButtonElement>('.activity-rail button')!
      await act(async () => {
        railBtn.focus()
      })
      assert.ok(sidebar.contains(document.activeElement))

      const f6Ev1 = dispatchWindowKey({ key: 'F6', code: 'F6' })
      assert.ok(
        primaryPane.contains(document.activeElement),
        `F6 from Sidebar moves focus to Primary Stage (prevented=${f6Ev1.defaultPrevented}, active=${document.activeElement?.tagName}.${document.activeElement?.className})`,
      )
      assert.equal(primaryPane.getAttribute('data-helmx-panel-focused'), 'true')

      dispatchWindowKey({ key: 'F6', code: 'F6' })
      assert.ok(rightPane.contains(document.activeElement), 'F6 from Primary moves focus to Right Stage')
      assert.equal(rightPane.getAttribute('data-helmx-panel-focused'), 'true', 'F6 atomically syncs focusedPanel=split')

      dispatchWindowKey({ key: 'F6', code: 'F6' })
      assert.ok(docked.contains(document.activeElement), 'F6 from Right Stage moves focus to Docked Window')

      dispatchWindowKey({ key: 'F6', code: 'F6' })
      assert.ok(minBar.contains(document.activeElement), 'F6 from Docked Window moves focus to ModalMinimizedBar')

      dispatchWindowKey({ key: 'F6', code: 'F6' })
      assert.ok(sidebar.contains(document.activeElement), 'F6 wraps back to Sidebar')

      // Shift+F6 cycles backwards: Sidebar -> MinimizedBar -> Docked -> Right Stage
      dispatchWindowKey({ key: 'F6', code: 'F6', shiftKey: true })
      assert.ok(minBar.contains(document.activeElement), 'Shift+F6 moves backwards to ModalMinimizedBar')
      dispatchWindowKey({ key: 'F6', code: 'F6', shiftKey: true })
      assert.ok(docked.contains(document.activeElement), 'Shift+F6 moves backwards to Docked Window')
      dispatchWindowKey({ key: 'F6', code: 'F6', shiftKey: true })
      assert.ok(rightPane.contains(document.activeElement), 'Shift+F6 moves backwards to Right Stage')
      assert.equal(rightPane.getAttribute('data-helmx-panel-focused'), 'true')
    } finally {
      docked.remove()
      minBar.remove()
    }

    // Mod+J collapses right stage -> returns DOM focus to primary pane; pressing Mod+J again expands right stage -> moves DOM focus into right pane
    dispatchWindowKey(modInit('j'))
    await waitForCondition(() => host!.querySelector('[data-helmx-panel="split"]:not([hidden])') === null)
    assert.ok(primaryPane.contains(document.activeElement), 'collapsing right stage via Mod+J returns real DOM focus to primary pane')

    dispatchWindowKey(modInit('j'))
    await waitForCondition(() => host!.querySelector('[data-helmx-panel="split"]:not([hidden])') !== null)
    const rightPaneAfterExpand = host!.querySelector<HTMLElement>('[data-helmx-panel="split"]')!
    assert.ok(rightPaneAfterExpand.contains(document.activeElement), 'expanding right stage via Mod+J moves real DOM focus into .helmx-right-pane')
    assert.ok(document.activeElement === rightPaneAfterExpand, 'expanding right stage focuses the pane container rather than prematurely highlighting the header tab button')
    assert.equal(rightPaneAfterExpand.getAttribute('data-helmx-panel-focused'), 'true')
  })

  test('Alt+[/], Alt+Shift+T, bare /, Mod+G, Escape stack (right editable & docked window), and scoped/actionId plugin command dispatch', async () => {
    const pluginActionCalls: string[] = []
    const origInstallFetch = installFetch
    void origInstallFetch

    const store = await mountProvider('#/c/1', {
      conversations: [
        makeConversation(1, { status: 'working', title: '运行中主屏' }),
        makeConversation(2, { status: 'idle', title: '二号会话' }),
      ],
      ui: [
        {
          pluginId: 'ext:notes',
          surface: 'commandPalette',
          spec: {
            id: 'new-note',
            title: 'New Note',
            shortcut: 'N',
            screenIds: ['library'],
            target: 'command:new-note',
          },
        },
        {
          pluginId: 'ext:global-tools',
          surface: 'commandPalette',
          spec: {
            id: 'quick-sync',
            title: 'Quick Sync',
            shortcut: 'Ctrl+Alt+S',
            actionId: 'sync',
          },
        },
      ],
    })

    // Wrap fetch to record direct plugin action invocations outside Composer
    const prevFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('/api/actions/') && (init?.method ?? 'GET') === 'POST') {
        pluginActionCalls.push(url)
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return prevFetch(input, init)
    }) as typeof fetch

    const fired: HelmxShortcutDetail[] = []
    const onShortcut = (ev: Event) => {
      fired.push((ev as CustomEvent<HelmxShortcutDetail>).detail)
    }
    window.addEventListener('helmx:shortcut', onShortcut)

    try {
      // 1) Strict Mod: on non-Apple platform (happy-dom), Meta+K must NOT trigger Mod+K
      const evWrongMod = dispatchWindowKey({ key: 'k', metaKey: true })
      assert.equal(evWrongMod.defaultPrevented, false, 'non-Apple platform must not treat Meta+K as Mod+K')
      assert.equal(capturedStore?.activeModal, null)

      // 2) Mod+G dispatches toggle-outline for focused conversation panel
      const evModG = dispatchWindowKey(modInit('g'))
      assert.equal(evModG.defaultPrevented, true)
      assert.deepEqual(fired.at(-1), { action: 'toggle-outline', panel: 'primary' })

      // 3) Alt+[/] switches primary workspace tabs, Alt+W closes and Alt+Shift+T reopens closed tab
      await act(async () => {
        capturedStore?.openTarget({ kind: 'conversation', conversationId: 2 }, { tabMode: 'pinned' })
      })
      assert.deepEqual(capturedStore?.primaryTarget, { kind: 'conversation', conversationId: 2 })
      const evPrevTab = dispatchWindowKey({ key: '[', code: 'BracketLeft', altKey: true })
      assert.equal(evPrevTab.defaultPrevented, true)
      assert.deepEqual(capturedStore?.primaryTarget, { kind: 'conversation', conversationId: 1 })
      const evNextTab = dispatchWindowKey({ key: ']', code: 'BracketRight', altKey: true })
      assert.equal(evNextTab.defaultPrevented, true)
      assert.deepEqual(capturedStore?.primaryTarget, { kind: 'conversation', conversationId: 2 })

      dispatchWindowKey({ key: 'w', code: 'KeyW', altKey: true })
      assert.deepEqual(capturedStore?.primaryTarget, { kind: 'conversation', conversationId: 1 })
      const evReopen = dispatchWindowKey({ key: 'T', code: 'KeyT', altKey: true, shiftKey: true })
      assert.equal(evReopen.defaultPrevented, true)
      assert.deepEqual(capturedStore?.primaryTarget, { kind: 'conversation', conversationId: 2 })

      // Switch back to #1 (working) and test Escape stack guards
      await act(async () => {
        capturedStore?.openTarget({ kind: 'conversation', conversationId: 1 })
      })

      // 4) Escape inside ANY editable control in right stage must NOT exit rightMaximized or close right-stage tab
      await act(async () => {
        capturedStore?.openRightWorkbench({ tab: 'artifacts' })
        capturedStore?.setRightMaximized(true)
      })
      assert.equal(capturedStore?.rightMaximized, true)
      const splitInput = document.querySelector<HTMLInputElement>('[data-testid="split-input"]')!
      splitInput.focus()
      const evEscEditableMax = dispatchWindowKey({ key: 'Escape' }, splitInput)
      assert.equal(evEscEditableMax.defaultPrevented, false)
      assert.equal(capturedStore?.rightMaximized, true, 'Escape inside editable control in right stage must not exit rightMaximized')

      await act(async () => {
        capturedStore?.setRightMaximized(false)
      })
      const evEscEditableWb = dispatchWindowKey({ key: 'Escape' }, splitInput)
      assert.equal(evEscEditableWb.defaultPrevented, false)
      assert.equal(capturedStore?.rightOpen, true, 'Escape inside editable control in right stage must not close right workbench tab')
      splitInput.blur()

      // 5) Escape inside a docked preview window must NOT arm primary Esc×2 abort or close right preview tab
      await act(async () => {
        capturedStore?.closeRightStage()
        capturedStore?.openFilePreview({ conversationId: 1, path: 'README.md' })
      })
      const docked = document.createElement('div')
      docked.setAttribute('role', 'complementary')
      docked.setAttribute('data-window-mode', 'docked')
      docked.className = 'helmx-modal helmx-modal-docked'
      const dockedBody = document.createElement('div')
      dockedBody.tabIndex = 0
      docked.appendChild(dockedBody)
      document.body.appendChild(docked)
      try {
        dockedBody.focus()
        const evDockedEsc = dispatchWindowKey({ key: 'Escape' }, dockedBody)
        assert.equal(evDockedEsc.defaultPrevented, false)
        assert.equal(capturedStore?.pendingEscAbortConversationId ?? null, null, 'Escape from docked window must not arm primary Esc×2 abort')
        assert.equal(capturedStore?.rightStage.previewKey, 'file:1:README.md', 'Escape from docked window must not close right preview tab')
      } finally {
        docked.remove()
      }
      await act(async () => {
        capturedStore?.closeRightStage()
      })

      // 6) Bare `/` focuses active panel's SearchBox outside editable controls
      const primaryPane = document.querySelector<HTMLElement>('[data-helmx-panel="primary"]')!
      const searchBoxWrap = document.createElement('div')
      searchBoxWrap.className = 'search-box search-box-toolbar'
      const searchInput = document.createElement('input')
      searchInput.type = 'text'
      searchBoxWrap.appendChild(searchInput)
      primaryPane.appendChild(searchBoxWrap)
      try {
        document.body.focus()
        const evSlash = dispatchWindowKey({ key: '/', code: 'Slash' }, document.body)
        assert.equal(evSlash.defaultPrevented, true)
        assert.ok(document.activeElement === searchInput, 'bare / must focus active panel toolbar SearchBox')
      } finally {
        searchBoxWrap.remove()
      }

      // 7) Screen-scoped bare key 'N' only fires on its matching screen when !inEditable; actionId executes directly outside Composer
      const countBeforeWrongScreen = fired.length
      const evNWrongScreen = dispatchWindowKey({ key: 'n', code: 'KeyN' }, document.body)
      assert.equal(evNWrongScreen.defaultPrevented, false)
      assert.equal(fired.length, countBeforeWrongScreen)

      await act(async () => {
        capturedStore?.openTarget({ kind: 'screen', pluginId: 'ext:notes', screenId: 'library' })
      })
      const evNOnScreen = dispatchWindowKey({ key: 'n', code: 'KeyN' }, document.body)
      assert.equal(evNOnScreen.defaultPrevented, true)
      assert.deepEqual(fired.at(-1), {
        action: 'run-plugin-command',
        panel: 'primary',
        pluginId: 'ext:notes',
        commandId: 'new-note',
      })
      // Target stayed on notes screen (command:new-note did not navigate away)
      assert.deepEqual(capturedStore?.primaryTarget, { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' })

      // Bare 'N' inside an editable input on the screen must NOT trigger
      const primaryInput = document.querySelector<HTMLInputElement>('[data-testid="primary-input"]')!
      primaryInput.focus()
      const countBeforeEditableN = fired.length
      const evNInInput = dispatchWindowKey({ key: 'n', code: 'KeyN' }, primaryInput)
      assert.equal(evNInInput.defaultPrevented, false)
      assert.equal(fired.length, countBeforeEditableN)
      primaryInput.blur()

      // Global actionId command triggered outside Composer (on plugin screen) invokes host plugin action directly
      const evGlobalAction = dispatchWindowKey({ key: 's', code: 'KeyS', ctrlKey: true, altKey: true }, document.body)
      assert.equal(evGlobalAction.defaultPrevented, true)
      await waitForCondition(() => pluginActionCalls.length === 1)
      assert.deepEqual(pluginActionCalls, ['/api/actions/ext%3Aglobal-tools/sync'])
      void store
    } finally {
      window.removeEventListener('helmx:shortcut', onShortcut)
    }
  })
})
