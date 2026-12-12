/**
 * Desktop navigation sidebar resizable width tests:
 * pure width model, pointer/keyboard interactions, persistence, responsive/collapsed
 * boundaries, and `<App />` `.is-resizing-sidebar` shell integration.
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
  actKey,
  ensureHappyDom,
  mountDomRoot,
  resetHappyDom,
  waitForCondition,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { stubFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { makeSnapshotFrame, makeTestStore } from './helpers/fixtures.js'
import { clearWindowUiStateStorage, createMemoryUiStateStorage, type TestStoreOverrides } from './helpers/store.js'
import { hangingEventStream } from './helpers/sse-stream.js'

ensureHappyDom()
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { Sidebar } = await import('../src/shell/Sidebar.js')
const { App } = await import('../src/App.js')

const SidebarComp: React.ComponentType<SidebarProps> = Sidebar
const e = React.createElement
const encoder = new TextEncoder()

const createdMounts: MountedDomRoot[] = []
const createdStores: Array<ReturnType<typeof makeTestStore>> = []
const createdUiStores: UiStateStore[] = []
let savedInnerWidthDesc: PropertyDescriptor | undefined

function setViewportWidth(width: number): void {
  if (savedInnerWidthDesc === undefined) savedInnerWidthDesc = Object.getOwnPropertyDescriptor(window, 'innerWidth')
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true })
}

function makeTrackedStore(overrides: TestStoreOverrides = {}) {
  const store = makeTestStore({ locale: 'en', ...overrides })
  createdStores.push(store)
  return store
}

function makeUiStore(local = createMemoryUiStateStorage(), session = createMemoryUiStateStorage()): UiStateStore {
  const uiState = new UiStateStore({ localStorage: local, sessionStorage: session, autoBindUnload: false })
  createdUiStores.push(uiState)
  return uiState
}

async function mountTracked(element: React.ReactElement): Promise<MountedDomRoot> {
  const root = await mountDomRoot(element)
  createdMounts.push(root)
  return root
}

function cleanup(): void {
  while (createdMounts.length > 0) createdMounts.pop()!.unmount()
  while (createdStores.length > 0) createdStores.pop()!.dispose()
  while (createdUiStores.length > 0) createdUiStores.pop()!.dispose()
  if (savedInnerWidthDesc !== undefined) {
    Object.defineProperty(window, 'innerWidth', savedInnerWidthDesc)
    savedInnerWidthDesc = undefined
  }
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

const widthOf = (el: HTMLElement) => el.style.getPropertyValue('--helmx-sidebar-width')

describe('sidebar-width-model pure helpers', () => {
  test('computeSidebarMaxWidth caps safely by viewport width without inverting below MIN_SIDEBAR_WIDTH', () => {
    for (const [input, expected] of [
      [undefined, MAX_SIDEBAR_WIDTH], [null, MAX_SIDEBAR_WIDTH], [Number.NaN, MAX_SIDEBAR_WIDTH],
      [0, MAX_SIDEBAR_WIDTH], [1440, MAX_SIDEBAR_WIDTH], [MAX_SIDEBAR_WIDTH + MIN_MAIN_STAGE_WIDTH, MAX_SIDEBAR_WIDTH],
      [880, 880 - MIN_MAIN_STAGE_WIDTH], [861, 861 - MIN_MAIN_STAGE_WIDTH], [600, MIN_SIDEBAR_WIDTH],
    ] as const) {
      assert.equal(computeSidebarMaxWidth(input), expected)
    }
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
    for (const bad of ['340', null, undefined, Number.NaN, Number.POSITIVE_INFINITY, { width: 320 }]) {
      assert.equal(parsePersistedSidebarWidth(bad), undefined)
    }
  })

  test('resolveSidebarResizeActive is true strictly in desktop expanded non-rail-only mode', () => {
    assert.equal(resolveSidebarResizeActive({ drawerMode: false, sidebarCollapsed: false, railOnly: false }), true)
    for (const flags of [
      { drawerMode: true, sidebarCollapsed: false, railOnly: false },
      { drawerMode: false, sidebarCollapsed: true, railOnly: false },
      { drawerMode: false, sidebarCollapsed: false, railOnly: true },
      { drawerMode: true, sidebarCollapsed: true, railOnly: true },
    ]) {
      assert.equal(resolveSidebarResizeActive(flags), false)
    }
  })
})

describe('Sidebar resizable width interactions and boundaries', () => {
  afterEach(cleanup)

  test('pointer drag resizes smoothly within bounds, double-click resets to 296px, and non-primary button is ignored', async () => {
    setViewportWidth(1280)
    const resizingEvents: boolean[] = []
    const store = makeTrackedStore({ locale: 'en' })
    const mounted = await mountTracked(
      e(HostStoreProviders, { value: store }, e(SidebarComp, { onResizingChange: (d) => resizingEvents.push(d) })),
    )

    const aside = mounted.host.querySelector<HTMLElement>('aside.helmx-sidebar')!
    const handle = mounted.host.querySelector<HTMLDivElement>('.helmx-sidebar-resizer')!
    assert.ok(aside.classList.contains('has-resizer') && widthOf(aside) === '296px')
    assert.ok(handle.getAttribute('role') === 'separator' && handle.getAttribute('aria-orientation') === 'vertical')
    assert.equal(handle.getAttribute('aria-valuemin'), String(MIN_SIDEBAR_WIDTH))
    assert.equal(handle.getAttribute('aria-valuemax'), String(MAX_SIDEBAR_WIDTH))
    assert.ok(handle.getAttribute('aria-valuenow') === '296' && handle.getAttribute('aria-valuetext') === '296px')
    assert.equal(handle.getAttribute('aria-label'), 'Resize navigation sidebar')
    assert.equal(handle.getAttribute('title'), 'Drag to resize sidebar (double-click to reset)')

    await act(async () => dispatchPointer(handle, 'pointerdown', { clientX: 296, button: 2 }))
    assert.equal(handle.getAttribute('data-dragging'), null)

    await act(async () => dispatchPointer(handle, 'pointerdown', { clientX: 296, pointerId: 7 }))
    assert.ok(handle.getAttribute('data-dragging') === 'true' && aside.getAttribute('data-resizing') === 'true' &&
      resizingEvents.at(-1) === true)

    await act(async () => dispatchPointer(handle, 'pointermove', { clientX: 370, pointerId: 7 }))
    assert.ok(widthOf(aside) === '370px' && handle.getAttribute('aria-valuenow') === '370')

    await act(async () => dispatchPointer(handle, 'pointermove', { clientX: 900, pointerId: 7 }))
    assert.equal(widthOf(aside), `${MAX_SIDEBAR_WIDTH}px`)
    await act(async () => {
      dispatchPointer(handle, 'pointermove', { clientX: 360, pointerId: 7 })
      dispatchPointer(handle, 'pointerup', { clientX: 360, pointerId: 7 })
    })
    assert.ok(handle.getAttribute('data-dragging') === null && aside.getAttribute('data-resizing') === null &&
      resizingEvents.at(-1) === false && widthOf(aside) === '360px')

    await act(async () => {
      dispatchPointer(handle, 'pointerdown', { clientX: 360, pointerId: 8 })
      dispatchPointer(handle, 'pointermove', { clientX: 100, pointerId: 8 })
      dispatchPointer(handle, 'pointercancel', { clientX: 100, pointerId: 8 })
    })
    assert.ok(widthOf(aside) === `${MIN_SIDEBAR_WIDTH}px` && handle.getAttribute('data-dragging') === null)

    await act(async () => handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })))
    assert.ok(widthOf(aside) === `${DEFAULT_SIDEBAR_WIDTH}px` &&
      handle.getAttribute('aria-valuenow') === String(DEFAULT_SIDEBAR_WIDTH))
  })

  test('keyboard accessibility steps by 16px, jumps to Home/End, resets on Enter/0, ignores modified keys, and switches zh-CN copy', async () => {
    setViewportWidth(1280)
    const mounted = await mountTracked(e(HostStoreProviders, { value: makeTrackedStore({ locale: 'zh-CN' }) },
      e(Sidebar)))
    const aside = mounted.host.querySelector<HTMLElement>('aside.helmx-sidebar')!
    const handle = mounted.host.querySelector<HTMLDivElement>('.helmx-sidebar-resizer')!
    assert.equal(handle.getAttribute('aria-label'), '调整左侧导航栏宽度')
    assert.equal(handle.getAttribute('title'), '拖拽调整导航栏宽度（双击恢复默认）')

    await actKey(handle, 'ArrowRight')
    assert.ok(widthOf(aside) === `${DEFAULT_SIDEBAR_WIDTH + SIDEBAR_WIDTH_STEP}px` &&
      handle.getAttribute('aria-valuenow') === String(DEFAULT_SIDEBAR_WIDTH + SIDEBAR_WIDTH_STEP))

    await actKey(handle, 'ArrowLeft')
    await actKey(handle, 'ArrowLeft')
    assert.equal(widthOf(aside), `${DEFAULT_SIDEBAR_WIDTH - SIDEBAR_WIDTH_STEP}px`)

    await actKey(handle, 'End')
    assert.equal(widthOf(aside), `${MAX_SIDEBAR_WIDTH}px`)
    await actKey(handle, 'Home')
    assert.equal(widthOf(aside), `${MIN_SIDEBAR_WIDTH}px`)

    await actKey(handle, 'ArrowRight', { ctrlKey: true })
    await actKey(handle, '0', { metaKey: true })
    assert.equal(widthOf(aside), `${MIN_SIDEBAR_WIDTH}px`)

    await actKey(handle, 'Enter')
    assert.equal(widthOf(aside), `${DEFAULT_SIDEBAR_WIDTH}px`)
    await actKey(handle, 'End')
    assert.equal(widthOf(aside), `${MAX_SIDEBAR_WIDTH}px`)
    await actKey(handle, '0')
    assert.equal(widthOf(aside), `${DEFAULT_SIDEBAR_WIDTH}px`)
  })

  test('persists custom width via usePersistedState (local tier), recovers from corrupted values, and converges safely on narrow desktop viewports', async () => {
    setViewportWidth(1280)
    const local = createMemoryUiStateStorage()
    const m1 = await mountTracked(e(HostStoreProviders, { value: makeTrackedStore({ uiState: makeUiStore(local) }) },
      e(Sidebar)))
    const handle1 = m1.host.querySelector<HTMLDivElement>('.helmx-sidebar-resizer')!
    await act(async () => {
      dispatchPointer(handle1, 'pointerdown', { clientX: 296, pointerId: 1 })
      dispatchPointer(handle1, 'pointermove', { clientX: 420, pointerId: 1 })
      dispatchPointer(handle1, 'pointerup', { clientX: 420, pointerId: 1 })
    })
    assert.equal(widthOf(m1.host.querySelector<HTMLElement>('aside.helmx-sidebar')!), '420px')
    m1.unmount()

    const m2 = await mountTracked(e(HostStoreProviders, { value: makeTrackedStore({ uiState: makeUiStore(local) }) },
      e(Sidebar)))
    const aside2 = m2.host.querySelector<HTMLElement>('aside.helmx-sidebar')!
    const handle2 = m2.host.querySelector<HTMLDivElement>('.helmx-sidebar-resizer')!
    assert.ok(widthOf(aside2) === '420px' && handle2.getAttribute('aria-valuenow') === '420')

    setViewportWidth(880)
    await act(async () => window.dispatchEvent(new Event('resize')))
    assert.ok(widthOf(aside2) === '400px' && handle2.getAttribute('aria-valuemax') === '400' &&
      handle2.getAttribute('aria-valuenow') === '400')

    // Zero-movement click must NOT overwrite persisted 420px preference
    await act(async () => {
      dispatchPointer(handle2, 'pointerdown', { clientX: 400, pointerId: 2 })
      dispatchPointer(handle2, 'pointerup', { clientX: 400, pointerId: 2 })
    })
    setViewportWidth(1280)
    await act(async () => window.dispatchEvent(new Event('resize')))
    assert.equal(widthOf(aside2), '420px')
    m2.unmount()

    // Corrupted persisted storage falls back safely to 296px
    const badLocal = createMemoryUiStateStorage()
    makeUiStore(badLocal).set({ owner: 'host', key: SIDEBAR_WIDTH_STATE_KEY }, 'not-a-width', { tier: 'local' })
    const mBad = await mountTracked(e(HostStoreProviders,
      { value: makeTrackedStore({ uiState: makeUiStore(badLocal) }) }, e(Sidebar)))
    assert.equal(widthOf(mBad.host.querySelector<HTMLElement>('aside.helmx-sidebar')!), `${DEFAULT_SIDEBAR_WIDTH}px`)
  })

  test('hides resizer and removes custom width when collapsed, in rail-only mode, or in mobile drawer mode', async () => {
    setViewportWidth(1280)
    const quickEntryUi: PluginUiContribution[] = [
      { pluginId: 'builtin:terminal', surface: 'screen',
        spec: { id: 'workspace', label: 'Terminals', icon: 'terminal' } },
      { pluginId: 'builtin:terminal', surface: 'sidebar.item',
        spec: { id: 'terminal-workspace', label: 'Terminals', icon: 'terminal',
          target: 'screen:builtin:terminal/workspace', quickEntry: true } },
    ]
    const uiState = makeUiStore()
    uiState.set({ owner: 'host', key: SIDEBAR_WIDTH_STATE_KEY }, 380, { tier: 'local' })
    const store = makeTrackedStore({ uiState, uiContributions: quickEntryUi, primaryTarget: { kind: 'profiles' } })
    const mounted = await mountTracked(e(HostStoreProviders, { value: store }, e(Sidebar)))
    const aside = () => mounted.host.querySelector<HTMLElement>('aside.helmx-sidebar')!

    assert.ok(mounted.host.querySelector('.helmx-sidebar-resizer') !== null && widthOf(aside()) === '380px' &&
      aside().classList.contains('has-resizer'))

    await act(async () => store.actions.setSidebarCollapsed(true))
    assert.ok(mounted.host.querySelector('.helmx-sidebar-resizer') === null && widthOf(aside()) === '' &&
      !aside().classList.contains('has-resizer'))

    await act(async () => store.actions.setSidebarCollapsed(false))
    assert.ok(mounted.host.querySelector('.helmx-sidebar-resizer') !== null && widthOf(aside()) === '380px')

    await act(async () => store.actions.openTarget({ kind: 'screen', pluginId: 'builtin:terminal',
      screenId: 'workspace' }))
    assert.ok(aside().classList.contains('helmx-sidebar-rail-only') &&
      mounted.host.querySelector('.helmx-sidebar-resizer') === null && widthOf(aside()) === '' &&
        !aside().classList.contains('has-resizer'))

    await act(async () => store.actions.openTarget({ kind: 'profiles' }))
    assert.ok(mounted.host.querySelector('.helmx-sidebar-resizer') !== null)

    await mounted.rerender(e(HostStoreProviders, { value: store },
      e(SidebarComp, { drawerMode: true, drawerOpen: true })))
    const drawerAside = document.querySelector<HTMLElement>('aside.helmx-sidebar')!
    assert.ok(document.querySelector('.helmx-sidebar-resizer') === null && widthOf(drawerAside) === '' &&
      !drawerAside.classList.contains('has-resizer'))
  })

  test('App shell wires .is-resizing-sidebar during desktop drag and clears on pointerup', async (t) => {
    setViewportWidth(1280)
    const fetchStub = stubFetchJson(
      [
        { match: '/api/auth/status', respond: { configured: true, authenticated: true } },
        {
          match: '/api/events',
          respond: ({ signal }: RecordedFetchCall) =>
            new Response(
              hangingEventStream((send) => { send(encoder.encode(makeSnapshotFrame({ bootId: 'test', seq: 1 }))) },
                { signal }),
              { status: 200 },
            ),
        },
        { match: '/api/profiles', respond: [{ id: 'assistant', name: 'Assistant' }] },
      ],
      { fallback: [] },
    )
    t.onTestFinished(() => fetchStub.restore())

    window.history.replaceState(null, '', '#/settings/profiles')
    const mounted = await mountTracked(e(App))
    await waitForCondition(() => mounted.host.querySelector('.helmx-sidebar-resizer') !== null)

    const shell = mounted.host.querySelector<HTMLElement>('.helmx-shell')!
    const handle = mounted.host.querySelector<HTMLDivElement>('.helmx-sidebar-resizer')!
    assert.equal(shell.classList.contains('is-resizing-sidebar'), false)

    await act(async () => dispatchPointer(handle, 'pointerdown', { clientX: 296, pointerId: 1 }))
    assert.equal(shell.classList.contains('is-resizing-sidebar'), true)

    await act(async () => {
      dispatchPointer(handle, 'pointermove', { clientX: 344, pointerId: 1 })
      dispatchPointer(handle, 'pointerup', { clientX: 344, pointerId: 1 })
    })
    assert.equal(shell.classList.contains('is-resizing-sidebar'), false)
    assert.equal(widthOf(mounted.host.querySelector<HTMLElement>('aside.helmx-sidebar')!), '344px')
  })
})
