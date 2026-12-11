/**
 * Desktop navigation sidebar resizable width tests:
 * - Pure model (`sidebar-width-model.ts`): bounds clamping, viewport safety cap,
 *   keyboard stepping, untrusted storage validation, and active-mode predicate;
 * - Desktop `<Sidebar />` interaction: pointer drag (delta tracking, clamping,
 *   pointerup commit, pointercancel/lostpointercapture, zero-move click guard),
 *   double-click reset to 296px, keyboard navigation (`ArrowLeft`/`ArrowRight`/
 *   `Home`/`End`/`Enter`/`0` + modifier passthrough), and i18n ARIA copy;
 * - Persistence via `@helmx/ui` `usePersistedState` (`tier: 'local'`), reload
 *   restoration, corrupted storage recovery, and viewport shrink convergence
 *   preserving wider persisted preference;
 * - Responsive & collapsed safety boundaries: collapsed desktop, rail-only
 *   quickEntry desktop, and mobile drawer (`drawerMode=true`) hide the resizer
 *   and never leak custom width styles;
 * - `<App />` shell integration: `.helmx-shell.is-resizing-sidebar` toggles
 *   during drag and clears cleanly on finish or collapse.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { UiStateStore } from '@helmx/ui'
import type { PluginUiContribution } from '@helmx/protocol/browser'
import type { SidebarProps } from '../src/shell/Sidebar.js'
import {
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_MAIN_STAGE_WIDTH,
  MIN_SIDEBAR_WIDTH,
  SIDEBAR_WIDTH_STATE_KEY,
  SIDEBAR_WIDTH_STEP,
  clampSidebarWidth,
  computeSidebarMaxWidth,
  parsePersistedSidebarWidth,
  resolveSidebarResizeActive,
  stepSidebarWidth,
} from '../src/shell/sidebar-width-model.js'
import {
  ensureHappyDom,
  mountDomRoot,
  resetHappyDom,
  waitForCondition,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import {
  clearWindowUiStateStorage,
  createMemoryUiStateStorage,
  makeTestStore,
  type TestStoreOverrides,
} from './helpers/store.js'
import { hangingEventStream } from './helpers/sse-stream.js'

ensureHappyDom()

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { Sidebar } = await import('../src/shell/Sidebar.js')
const { App } = await import('../src/App.js')

const SidebarComp: React.ComponentType<SidebarProps> = Sidebar
const e = React.createElement

const createdMounts: MountedDomRoot[] = []
const createdStores: Array<ReturnType<typeof makeTestStore>> = []
const createdUiStores: UiStateStore[] = []
let savedInnerWidthDesc: PropertyDescriptor | undefined

function setViewportWidth(width: number): void {
  if (savedInnerWidthDesc === undefined) {
    savedInnerWidthDesc = Object.getOwnPropertyDescriptor(window, 'innerWidth')
  }
  Object.defineProperty(window, 'innerWidth', {
    value: width,
    configurable: true,
    writable: true,
  })
}

function restoreViewportWidth(): void {
  if (savedInnerWidthDesc !== undefined) {
    Object.defineProperty(window, 'innerWidth', savedInnerWidthDesc)
    savedInnerWidthDesc = undefined
  }
}

function makeTrackedStore(overrides: TestStoreOverrides = {}) {
  const store = makeTestStore({
    locale: 'en',
    ...overrides,
  })
  createdStores.push(store)
  return store
}

function makeUiStore(
  local = createMemoryUiStateStorage(),
  session = createMemoryUiStateStorage(),
): UiStateStore {
  const uiState = new UiStateStore({
    localStorage: local,
    sessionStorage: session,
    autoBindUnload: false,
  })
  createdUiStores.push(uiState)
  return uiState
}

async function mountTracked(element: React.ReactElement): Promise<MountedDomRoot> {
  const root = await mountDomRoot(element)
  createdMounts.push(root)
  return root
}

function cleanup(): void {
  while (createdMounts.length > 0) {
    createdMounts.pop()!.unmount()
  }
  while (createdStores.length > 0) {
    createdStores.pop()!.dispose()
  }
  while (createdUiStores.length > 0) {
    createdUiStores.pop()!.dispose()
  }
  restoreViewportWidth()
  clearWindowUiStateStorage()
  resetHappyDom()
}

function dispatchPointer(
  el: HTMLElement,
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
  init: { clientX: number; button?: number; pointerId?: number },
): void {
  el.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      button: init.button ?? 0,
      pointerId: init.pointerId ?? 1,
      clientX: init.clientX,
    }),
  )
}

function dispatchKey(
  el: HTMLElement,
  key: string,
  mods: { ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean } = {},
): void {
  el.dispatchEvent(
    new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key,
      ...mods,
    }),
  )
}

// ---------------------------------------------------------------------------
// 1. Pure width model
// ---------------------------------------------------------------------------

describe('sidebar-width-model pure helpers', () => {
  test('computeSidebarMaxWidth caps safely by viewport width without inverting below MIN_SIDEBAR_WIDTH', () => {
    assert.equal(computeSidebarMaxWidth(), MAX_SIDEBAR_WIDTH)
    assert.equal(computeSidebarMaxWidth(null), MAX_SIDEBAR_WIDTH)
    assert.equal(computeSidebarMaxWidth(Number.NaN), MAX_SIDEBAR_WIDTH)
    assert.equal(computeSidebarMaxWidth(0), MAX_SIDEBAR_WIDTH)
    assert.equal(computeSidebarMaxWidth(1440), MAX_SIDEBAR_WIDTH)
    assert.equal(computeSidebarMaxWidth(MAX_SIDEBAR_WIDTH + MIN_MAIN_STAGE_WIDTH), MAX_SIDEBAR_WIDTH)
    assert.equal(computeSidebarMaxWidth(880), 880 - MIN_MAIN_STAGE_WIDTH)
    assert.equal(computeSidebarMaxWidth(861), 861 - MIN_MAIN_STAGE_WIDTH)
    assert.equal(computeSidebarMaxWidth(600), MIN_SIDEBAR_WIDTH)
  })

  test('clampSidebarWidth and stepSidebarWidth enforce bounds, rounding, and non-finite fallback', () => {
    assert.equal(clampSidebarWidth(DEFAULT_SIDEBAR_WIDTH), 296)
    assert.equal(clampSidebarWidth(100), MIN_SIDEBAR_WIDTH)
    assert.equal(clampSidebarWidth(900), MAX_SIDEBAR_WIDTH)
    assert.equal(clampSidebarWidth(312.6), 313)
    assert.equal(clampSidebarWidth(Number.NaN), DEFAULT_SIDEBAR_WIDTH)
    assert.equal(clampSidebarWidth(Number.POSITIVE_INFINITY), DEFAULT_SIDEBAR_WIDTH)
    assert.equal(clampSidebarWidth(430, 880), 880 - MIN_MAIN_STAGE_WIDTH)
    assert.equal(clampSidebarWidth(Number.NaN, 700), MIN_SIDEBAR_WIDTH)

    assert.equal(stepSidebarWidth(296, SIDEBAR_WIDTH_STEP), 312)
    assert.equal(stepSidebarWidth(296, -SIDEBAR_WIDTH_STEP), 280)
    assert.equal(stepSidebarWidth(244, -SIDEBAR_WIDTH_STEP), MIN_SIDEBAR_WIDTH)
    assert.equal(stepSidebarWidth(436, SIDEBAR_WIDTH_STEP), MAX_SIDEBAR_WIDTH)
    assert.equal(stepSidebarWidth(430, SIDEBAR_WIDTH_STEP, 880), 880 - MIN_MAIN_STAGE_WIDTH)
  })

  test('parsePersistedSidebarWidth strictly validates finite numbers and clamps out-of-range values', () => {
    assert.equal(parsePersistedSidebarWidth(340), 340)
    assert.equal(parsePersistedSidebarWidth(180), MIN_SIDEBAR_WIDTH)
    assert.equal(parsePersistedSidebarWidth(999), MAX_SIDEBAR_WIDTH)
    assert.equal(parsePersistedSidebarWidth('340'), undefined)
    assert.equal(parsePersistedSidebarWidth(null), undefined)
    assert.equal(parsePersistedSidebarWidth(undefined), undefined)
    assert.equal(parsePersistedSidebarWidth(Number.NaN), undefined)
    assert.equal(parsePersistedSidebarWidth(Number.POSITIVE_INFINITY), undefined)
    assert.equal(parsePersistedSidebarWidth({ width: 320 }), undefined)
  })

  test('resolveSidebarResizeActive is true strictly in desktop expanded non-rail-only mode', () => {
    assert.equal(resolveSidebarResizeActive({ drawerMode: false, sidebarCollapsed: false, railOnly: false }), true)
    assert.equal(resolveSidebarResizeActive({ drawerMode: true, sidebarCollapsed: false, railOnly: false }), false)
    assert.equal(resolveSidebarResizeActive({ drawerMode: false, sidebarCollapsed: true, railOnly: false }), false)
    assert.equal(resolveSidebarResizeActive({ drawerMode: false, sidebarCollapsed: false, railOnly: true }), false)
    assert.equal(resolveSidebarResizeActive({ drawerMode: true, sidebarCollapsed: true, railOnly: true }), false)
  })
})

// ---------------------------------------------------------------------------
// 2. Sidebar resize interactions, keyboard a11y, persistence & boundaries
// ---------------------------------------------------------------------------

describe('Sidebar resizable width interactions and boundaries', () => {
  afterEach(cleanup)

  test('pointer drag resizes smoothly within bounds, double-click resets to 296px, and non-primary button is ignored', async () => {
    setViewportWidth(1280)
    const resizingEvents: boolean[] = []
    const store = makeTrackedStore({ locale: 'en' })
    const mounted = await mountTracked(
      e(
        HostStoreProviders,
        { value: store },
        e(SidebarComp, { onResizingChange: (dragging) => resizingEvents.push(dragging) }),
      ),
    )

    const aside = mounted.host.querySelector<HTMLElement>('aside.helmx-sidebar')!
    const handle = mounted.host.querySelector<HTMLDivElement>('.helmx-sidebar-resizer')!
    assert.ok(aside !== null, 'sidebar renders')
    assert.ok(handle !== null, 'desktop expanded sidebar renders resize handle')
    assert.equal(aside.classList.contains('has-resizer'), true)
    assert.equal(aside.style.getPropertyValue('--helmx-sidebar-width'), '296px')
    assert.equal(handle.getAttribute('role'), 'separator')
    assert.equal(handle.getAttribute('aria-orientation'), 'vertical')
    assert.equal(handle.getAttribute('aria-valuemin'), String(MIN_SIDEBAR_WIDTH))
    assert.equal(handle.getAttribute('aria-valuemax'), String(MAX_SIDEBAR_WIDTH))
    assert.equal(handle.getAttribute('aria-valuenow'), '296')
    assert.equal(handle.getAttribute('aria-valuetext'), '296px')
    assert.equal(handle.getAttribute('aria-label'), 'Resize navigation sidebar')
    assert.equal(handle.getAttribute('title'), 'Drag to resize sidebar (double-click to reset)')

    // Right-click (button=2) does not start drag
    await act(async () => {
      dispatchPointer(handle, 'pointerdown', { clientX: 296, button: 2 })
    })
    assert.equal(handle.getAttribute('data-dragging'), null)

    // Primary drag right +74px -> 370px
    await act(async () => {
      dispatchPointer(handle, 'pointerdown', { clientX: 296, pointerId: 7 })
    })
    assert.equal(handle.getAttribute('data-dragging'), 'true')
    assert.equal(aside.getAttribute('data-resizing'), 'true')
    assert.equal(resizingEvents.at(-1), true)

    await act(async () => {
      dispatchPointer(handle, 'pointermove', { clientX: 370, pointerId: 7 })
    })
    assert.equal(aside.style.getPropertyValue('--helmx-sidebar-width'), '370px')
    assert.equal(handle.getAttribute('aria-valuenow'), '370')

    // Drag beyond max clamps to 440px, then back to 360px before pointerup
    await act(async () => {
      dispatchPointer(handle, 'pointermove', { clientX: 900, pointerId: 7 })
    })
    assert.equal(aside.style.getPropertyValue('--helmx-sidebar-width'), `${MAX_SIDEBAR_WIDTH}px`)
    await act(async () => {
      dispatchPointer(handle, 'pointermove', { clientX: 360, pointerId: 7 })
      dispatchPointer(handle, 'pointerup', { clientX: 360, pointerId: 7 })
    })
    assert.equal(handle.getAttribute('data-dragging'), null)
    assert.equal(aside.getAttribute('data-resizing'), null)
    assert.equal(resizingEvents.at(-1), false)
    assert.equal(aside.style.getPropertyValue('--helmx-sidebar-width'), '360px')

    // Drag far left clamps to MIN_SIDEBAR_WIDTH and pointercancel commits cleanly
    await act(async () => {
      dispatchPointer(handle, 'pointerdown', { clientX: 360, pointerId: 8 })
      dispatchPointer(handle, 'pointermove', { clientX: 100, pointerId: 8 })
      dispatchPointer(handle, 'pointercancel', { clientX: 100, pointerId: 8 })
    })
    assert.equal(aside.style.getPropertyValue('--helmx-sidebar-width'), `${MIN_SIDEBAR_WIDTH}px`)
    assert.equal(handle.getAttribute('data-dragging'), null)

    // Double-click resets width back to 296px
    await act(async () => {
      handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
    })
    assert.equal(aside.style.getPropertyValue('--helmx-sidebar-width'), `${DEFAULT_SIDEBAR_WIDTH}px`)
    assert.equal(handle.getAttribute('aria-valuenow'), String(DEFAULT_SIDEBAR_WIDTH))
  })

  test('keyboard accessibility steps by 16px, jumps to Home/End, resets on Enter/0, ignores modified keys, and switches zh-CN copy', async () => {
    setViewportWidth(1280)
    const store = makeTrackedStore({ locale: 'zh-CN' })
    const mounted = await mountTracked(e(HostStoreProviders, { value: store }, e(Sidebar)))

    const aside = mounted.host.querySelector<HTMLElement>('aside.helmx-sidebar')!
    const handle = mounted.host.querySelector<HTMLDivElement>('.helmx-sidebar-resizer')!
    assert.equal(handle.getAttribute('aria-label'), '调整左侧导航栏宽度')
    assert.equal(handle.getAttribute('title'), '拖拽调整导航栏宽度（双击恢复默认）')

    await act(async () => {
      dispatchKey(handle, 'ArrowRight')
    })
    assert.equal(aside.style.getPropertyValue('--helmx-sidebar-width'), `${DEFAULT_SIDEBAR_WIDTH + SIDEBAR_WIDTH_STEP}px`)
    assert.equal(handle.getAttribute('aria-valuenow'), String(DEFAULT_SIDEBAR_WIDTH + SIDEBAR_WIDTH_STEP))

    await act(async () => {
      dispatchKey(handle, 'ArrowLeft')
      dispatchKey(handle, 'ArrowLeft')
    })
    assert.equal(aside.style.getPropertyValue('--helmx-sidebar-width'), `${DEFAULT_SIDEBAR_WIDTH - SIDEBAR_WIDTH_STEP}px`)

    await act(async () => {
      dispatchKey(handle, 'End')
    })
    assert.equal(aside.style.getPropertyValue('--helmx-sidebar-width'), `${MAX_SIDEBAR_WIDTH}px`)

    await act(async () => {
      dispatchKey(handle, 'Home')
    })
    assert.equal(aside.style.getPropertyValue('--helmx-sidebar-width'), `${MIN_SIDEBAR_WIDTH}px`)

    // Modified shortcuts (Ctrl+ArrowRight / Meta+0) must not be intercepted
    await act(async () => {
      dispatchKey(handle, 'ArrowRight', { ctrlKey: true })
      dispatchKey(handle, '0', { metaKey: true })
    })
    assert.equal(aside.style.getPropertyValue('--helmx-sidebar-width'), `${MIN_SIDEBAR_WIDTH}px`)

    // Enter resets to default 296px
    await act(async () => {
      dispatchKey(handle, 'Enter')
    })
    assert.equal(aside.style.getPropertyValue('--helmx-sidebar-width'), `${DEFAULT_SIDEBAR_WIDTH}px`)

    // Move away and verify '0' also resets to default 296px
    await act(async () => {
      dispatchKey(handle, 'End')
    })
    assert.equal(aside.style.getPropertyValue('--helmx-sidebar-width'), `${MAX_SIDEBAR_WIDTH}px`)
    await act(async () => {
      dispatchKey(handle, '0')
    })
    assert.equal(aside.style.getPropertyValue('--helmx-sidebar-width'), `${DEFAULT_SIDEBAR_WIDTH}px`)
  })

  test('persists custom width via usePersistedState (local tier), recovers from corrupted values, and converges safely on narrow desktop viewports', async () => {
    setViewportWidth(1280)
    const local = createMemoryUiStateStorage()
    const uiState1 = makeUiStore(local)
    const store1 = makeTrackedStore({ uiState: uiState1 })

    const m1 = await mountTracked(e(HostStoreProviders, { value: store1 }, e(Sidebar)))
    const handle1 = m1.host.querySelector<HTMLDivElement>('.helmx-sidebar-resizer')!
    await act(async () => {
      dispatchPointer(handle1, 'pointerdown', { clientX: 296, pointerId: 1 })
      dispatchPointer(handle1, 'pointermove', { clientX: 420, pointerId: 1 })
      dispatchPointer(handle1, 'pointerup', { clientX: 420, pointerId: 1 })
    })
    assert.equal(m1.host.querySelector<HTMLElement>('aside.helmx-sidebar')!.style.getPropertyValue('--helmx-sidebar-width'), '420px')
    m1.unmount()

    // Cold reload with fresh UiStateStore sharing same localStorage restores 420px
    const uiState2 = makeUiStore(local)
    const store2 = makeTrackedStore({ uiState: uiState2 })
    const m2 = await mountTracked(e(HostStoreProviders, { value: store2 }, e(Sidebar)))
    const aside2 = m2.host.querySelector<HTMLElement>('aside.helmx-sidebar')!
    const handle2 = m2.host.querySelector<HTMLDivElement>('.helmx-sidebar-resizer')!
    assert.equal(aside2.style.getPropertyValue('--helmx-sidebar-width'), '420px')
    assert.equal(handle2.getAttribute('aria-valuenow'), '420')

    // Shrinking desktop window to 880px safely caps effective width & aria-valuemax to 400px
    setViewportWidth(880)
    await act(async () => {
      window.dispatchEvent(new Event('resize'))
    })
    assert.equal(aside2.style.getPropertyValue('--helmx-sidebar-width'), '400px')
    assert.equal(handle2.getAttribute('aria-valuemax'), '400')
    assert.equal(handle2.getAttribute('aria-valuenow'), '400')

    // Zero-movement click on resizer while viewport-clamped must NOT overwrite the persisted 420px preference
    await act(async () => {
      dispatchPointer(handle2, 'pointerdown', { clientX: 400, pointerId: 2 })
      dispatchPointer(handle2, 'pointerup', { clientX: 400, pointerId: 2 })
    })

    // Widening window back to 1280px restores persisted 420px preference
    setViewportWidth(1280)
    await act(async () => {
      window.dispatchEvent(new Event('resize'))
    })
    assert.equal(aside2.style.getPropertyValue('--helmx-sidebar-width'), '420px')
    m2.unmount()

    // Corrupted persisted storage falls back safely to 296px
    const badLocal = createMemoryUiStateStorage()
    const badUi = makeUiStore(badLocal)
    badUi.set({ owner: 'host', key: SIDEBAR_WIDTH_STATE_KEY }, 'not-a-width', { tier: 'local' })
    const badReloadUi = makeUiStore(badLocal)
    const badStore = makeTrackedStore({ uiState: badReloadUi })
    const mBad = await mountTracked(e(HostStoreProviders, { value: badStore }, e(Sidebar)))
    assert.equal(
      mBad.host.querySelector<HTMLElement>('aside.helmx-sidebar')!.style.getPropertyValue('--helmx-sidebar-width'),
      `${DEFAULT_SIDEBAR_WIDTH}px`,
    )
  })

  test('hides resizer and removes custom width when collapsed, in rail-only mode, or in mobile drawer mode', async () => {
    setViewportWidth(1280)
    const quickEntryUi: PluginUiContribution[] = [
      {
        pluginId: 'builtin:terminal',
        surface: 'screen',
        spec: { id: 'workspace', label: 'Terminals', icon: 'terminal' },
      },
      {
        pluginId: 'builtin:terminal',
        surface: 'sidebar.item',
        spec: {
          id: 'terminal-workspace',
          label: 'Terminals',
          icon: 'terminal',
          target: 'screen:builtin:terminal/workspace',
          quickEntry: true,
        },
      },
    ]
    const local = createMemoryUiStateStorage()
    const uiState = makeUiStore(local)
    uiState.set({ owner: 'host', key: SIDEBAR_WIDTH_STATE_KEY }, 380, { tier: 'local' })

    const store = makeTrackedStore({
      uiState,
      uiContributions: quickEntryUi,
      primaryTarget: { kind: 'profiles' },
    })
    const mounted = await mountTracked(e(HostStoreProviders, { value: store }, e(Sidebar)))

    // 1) Desktop expanded -> resizer mounted and 380px applied
    const aside = () => mounted.host.querySelector<HTMLElement>('aside.helmx-sidebar')!
    assert.ok(mounted.host.querySelector('.helmx-sidebar-resizer') !== null)
    assert.equal(aside().style.getPropertyValue('--helmx-sidebar-width'), '380px')
    assert.equal(aside().classList.contains('has-resizer'), true)

    // 2) Collapsed desktop -> resizer hidden and inline width removed
    await act(async () => {
      store.actions.setSidebarCollapsed(true)
    })
    assert.ok(mounted.host.querySelector('.helmx-sidebar-resizer') === null)
    assert.equal(aside().style.getPropertyValue('--helmx-sidebar-width'), '')
    assert.equal(aside().classList.contains('has-resizer'), false)

    // Expand again -> custom 380px restored
    await act(async () => {
      store.actions.setSidebarCollapsed(false)
    })
    assert.ok(mounted.host.querySelector('.helmx-sidebar-resizer') !== null)
    assert.equal(aside().style.getPropertyValue('--helmx-sidebar-width'), '380px')

    // 3) Rail-only quickEntry without plugin sidebar claim -> resizer hidden and inline width removed
    await act(async () => {
      store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace' })
    })
    assert.equal(aside().classList.contains('helmx-sidebar-rail-only'), true)
    assert.ok(mounted.host.querySelector('.helmx-sidebar-resizer') === null)
    assert.equal(aside().style.getPropertyValue('--helmx-sidebar-width'), '')
    assert.equal(aside().classList.contains('has-resizer'), false)

    // Return to settings -> resizer & 380px back
    await act(async () => {
      store.actions.openTarget({ kind: 'profiles' })
    })
    assert.ok(mounted.host.querySelector('.helmx-sidebar-resizer') !== null)

    // 4) Mobile drawer mode -> resizer hidden and no inline width applied to drawer
    await mounted.rerender(
      e(HostStoreProviders, { value: store }, e(SidebarComp, { drawerMode: true, drawerOpen: true })),
    )
    assert.ok(document.querySelector('.helmx-sidebar-resizer') === null)
    const drawerAside = document.querySelector<HTMLElement>('aside.helmx-sidebar')!
    assert.ok(drawerAside !== null)
    assert.equal(drawerAside.style.getPropertyValue('--helmx-sidebar-width'), '')
    assert.equal(drawerAside.classList.contains('has-resizer'), false)
  })

  test('App shell wires .is-resizing-sidebar during desktop drag and clears on pointerup', async (t) => {
    setViewportWidth(1280)
    const originalFetch = globalThis.fetch
    const encoder = new TextEncoder()
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      if (path === '/api/auth/status') {
        return new Response(JSON.stringify({ configured: true, authenticated: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (path === '/api/events') {
        return new Response(
          hangingEventStream(
            (send) => {
              send(
                encoder.encode(
                  `event: snapshot\ndata: ${JSON.stringify({ bootId: 'test', seq: 1, conversations: [], pendingAsks: [], plugins: [], ui: [] })}\n\n`,
                ),
              )
            },
            { signal: init?.signal },
          ),
          { status: 200 },
        )
      }
      if (path === '/api/profiles') {
        return new Response(JSON.stringify([{ id: 'assistant', name: 'Assistant' }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch
    t.onTestFinished(() => {
      globalThis.fetch = originalFetch
    })

    window.history.replaceState(null, '', '#/settings/profiles')
    const mounted = await mountTracked(e(App))
    await waitForCondition(() => mounted.host.querySelector('.helmx-sidebar-resizer') !== null)

    const shell = mounted.host.querySelector<HTMLElement>('.helmx-shell')!
    const handle = mounted.host.querySelector<HTMLDivElement>('.helmx-sidebar-resizer')!
    assert.equal(shell.classList.contains('is-resizing-sidebar'), false)

    await act(async () => {
      dispatchPointer(handle, 'pointerdown', { clientX: 296, pointerId: 1 })
    })
    assert.equal(shell.classList.contains('is-resizing-sidebar'), true)

    await act(async () => {
      dispatchPointer(handle, 'pointermove', { clientX: 344, pointerId: 1 })
      dispatchPointer(handle, 'pointerup', { clientX: 344, pointerId: 1 })
    })
    assert.equal(shell.classList.contains('is-resizing-sidebar'), false)
    assert.equal(
      mounted.host.querySelector<HTMLElement>('aside.helmx-sidebar')!.style.getPropertyValue('--helmx-sidebar-width'),
      '344px',
    )
  })
})
