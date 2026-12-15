import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { UiStateStore } from '@helmx/ui'
import type { PluginUiContribution } from '@helmx/protocol/browser'
import type { SidebarProps } from '../src/shell/Sidebar.js'
import {
  DEFAULT_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH, MIN_MAIN_STAGE_WIDTH, MIN_SIDEBAR_WIDTH,
  SIDEBAR_WIDTH_STATE_KEY, SIDEBAR_WIDTH_STEP, clampSidebarWidth, computeSidebarMaxWidth,
  parsePersistedSidebarWidth, resolveSidebarResizeActive, stepSidebarWidth,
} from '../src/shell/sidebar-width-model.js'
import { actKey, ensureHappyDom, mountDomRoot, resetHappyDom, waitForCondition, type MountedDomRoot } from './helpers/dom-harness.js'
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
const makeStore = (overrides: TestStoreOverrides = {}) => { const s = makeTestStore({ locale: 'en', ...overrides }); createdStores.push(s); return s }
const makeUiStore = (local = createMemoryUiStateStorage(), session = createMemoryUiStateStorage()) => { const u = new UiStateStore({ localStorage: local, sessionStorage: session, autoBindUnload: false }); createdUiStores.push(u); return u }
const mountTracked = async (el: React.ReactElement) => { const r = await mountDomRoot(el); createdMounts.push(r); return r }
const dispatchPointer = (el: HTMLElement, type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel', init: { clientX: number; button?: number; pointerId?: number }) =>
  el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: init.button ?? 0, pointerId: init.pointerId ?? 1, clientX: init.clientX }))
const widthOf = (el: HTMLElement) => el.style.getPropertyValue('--helmx-sidebar-width')

function cleanup(): void {
  while (createdMounts.length > 0) createdMounts.pop()!.unmount()
  while (createdStores.length > 0) createdStores.pop()!.dispose()
  while (createdUiStores.length > 0) createdUiStores.pop()!.dispose()
  if (savedInnerWidthDesc !== undefined) { Object.defineProperty(window, 'innerWidth', savedInnerWidthDesc); savedInnerWidthDesc = undefined }
  clearWindowUiStateStorage()
  resetHappyDom()
}

describe('sidebar-width-model pure helpers', () => {
  test('computeSidebarMaxWidth, clampSidebarWidth, stepSidebarWidth, parsePersistedSidebarWidth, and resolveSidebarResizeActive', () => {
    for (const [input, exp] of [
      [undefined, MAX_SIDEBAR_WIDTH], [null, MAX_SIDEBAR_WIDTH], [Number.NaN, MAX_SIDEBAR_WIDTH], [0, MAX_SIDEBAR_WIDTH],
      [1440, MAX_SIDEBAR_WIDTH], [MAX_SIDEBAR_WIDTH + MIN_MAIN_STAGE_WIDTH, MAX_SIDEBAR_WIDTH],
      [880, 880 - MIN_MAIN_STAGE_WIDTH], [861, 861 - MIN_MAIN_STAGE_WIDTH], [600, MIN_SIDEBAR_WIDTH],
    ] as const) assert.equal(computeSidebarMaxWidth(input), exp)

    assert.ok(clampSidebarWidth(DEFAULT_SIDEBAR_WIDTH) === 296 && clampSidebarWidth(100) === MIN_SIDEBAR_WIDTH && clampSidebarWidth(900) === MAX_SIDEBAR_WIDTH && clampSidebarWidth(312.6) === 313)
    assert.ok(clampSidebarWidth(Number.NaN) === DEFAULT_SIDEBAR_WIDTH && clampSidebarWidth(Number.POSITIVE_INFINITY) === DEFAULT_SIDEBAR_WIDTH && clampSidebarWidth(430, 880) === 880 - MIN_MAIN_STAGE_WIDTH && clampSidebarWidth(Number.NaN, 700) === MIN_SIDEBAR_WIDTH)
    assert.ok(stepSidebarWidth(296, SIDEBAR_WIDTH_STEP) === 312 && stepSidebarWidth(296, -SIDEBAR_WIDTH_STEP) === 280 && stepSidebarWidth(244, -SIDEBAR_WIDTH_STEP) === MIN_SIDEBAR_WIDTH && stepSidebarWidth(436, SIDEBAR_WIDTH_STEP) === MAX_SIDEBAR_WIDTH && stepSidebarWidth(430, SIDEBAR_WIDTH_STEP, 880) === 880 - MIN_MAIN_STAGE_WIDTH)

    assert.ok(parsePersistedSidebarWidth(340) === 340 && parsePersistedSidebarWidth(180) === MIN_SIDEBAR_WIDTH && parsePersistedSidebarWidth(999) === MAX_SIDEBAR_WIDTH)
    for (const bad of ['340', null, undefined, Number.NaN, Number.POSITIVE_INFINITY, { width: 320 }]) assert.equal(parsePersistedSidebarWidth(bad), undefined)

    assert.equal(resolveSidebarResizeActive({ drawerMode: false, sidebarCollapsed: false, railOnly: false }), true)
    for (const flags of [
      { drawerMode: true, sidebarCollapsed: false, railOnly: false },
      { drawerMode: false, sidebarCollapsed: true, railOnly: false },
      { drawerMode: false, sidebarCollapsed: false, railOnly: true },
      { drawerMode: true, sidebarCollapsed: true, railOnly: true },
    ]) assert.equal(resolveSidebarResizeActive(flags), false)
  })
})

describe('Sidebar resizable width interactions and boundaries', () => {
  afterEach(cleanup)

  test('pointer drag, non-primary button guard, double-click reset, and keyboard controls with zh-CN copy', async () => {
    setViewportWidth(1280)
    const resizingEvents: boolean[] = []
    const m1 = await mountTracked(e(HostStoreProviders, { value: makeStore({ locale: 'en' }) }, e(SidebarComp, { onResizingChange: (d) => resizingEvents.push(d) })))
    const aside = m1.host.querySelector<HTMLElement>('aside.helmx-sidebar')!
    const handle = m1.host.querySelector<HTMLDivElement>('.helmx-sidebar-resizer')!

    assert.ok(aside.classList.contains('has-resizer') && widthOf(aside) === '296px' && handle.getAttribute('role') === 'separator' && handle.getAttribute('aria-orientation') === 'vertical')
    assert.ok(handle.getAttribute('aria-valuemin') === String(MIN_SIDEBAR_WIDTH) && handle.getAttribute('aria-valuemax') === String(MAX_SIDEBAR_WIDTH) && handle.getAttribute('aria-valuenow') === '296' && handle.getAttribute('aria-valuetext') === '296px')
    assert.ok(handle.getAttribute('aria-label') === 'Resize navigation sidebar' && handle.getAttribute('title') === 'Drag to resize sidebar (double-click to reset)')

    await act(async () => dispatchPointer(handle, 'pointerdown', { clientX: 296, button: 2 }))
    assert.equal(handle.getAttribute('data-dragging'), null)

    await act(async () => dispatchPointer(handle, 'pointerdown', { clientX: 296, pointerId: 7 }))
    assert.ok(handle.getAttribute('data-dragging') === 'true' && aside.getAttribute('data-resizing') === 'true' && resizingEvents.at(-1) === true)
    await act(async () => dispatchPointer(handle, 'pointermove', { clientX: 370, pointerId: 7 }))
    assert.ok(widthOf(aside) === '370px' && handle.getAttribute('aria-valuenow') === '370')
    await act(async () => dispatchPointer(handle, 'pointermove', { clientX: 900, pointerId: 7 }))
    assert.equal(widthOf(aside), `${MAX_SIDEBAR_WIDTH}px`)
    await act(async () => { dispatchPointer(handle, 'pointermove', { clientX: 360, pointerId: 7 }); dispatchPointer(handle, 'pointerup', { clientX: 360, pointerId: 7 }) })
    assert.ok(handle.getAttribute('data-dragging') === null && aside.getAttribute('data-resizing') === null && resizingEvents.at(-1) === false && widthOf(aside) === '360px')

    await act(async () => {
      dispatchPointer(handle, 'pointerdown', { clientX: 360, pointerId: 8 })
      dispatchPointer(handle, 'pointermove', { clientX: 100, pointerId: 8 })
      dispatchPointer(handle, 'pointercancel', { clientX: 100, pointerId: 8 })
    })
    assert.ok(widthOf(aside) === `${MIN_SIDEBAR_WIDTH}px` && handle.getAttribute('data-dragging') === null)
    await act(async () => handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })))
    assert.ok(widthOf(aside) === `${DEFAULT_SIDEBAR_WIDTH}px` && handle.getAttribute('aria-valuenow') === String(DEFAULT_SIDEBAR_WIDTH))
    m1.unmount()

    const mZh = await mountTracked(e(HostStoreProviders, { value: makeStore({ locale: 'zh-CN' }) }, e(Sidebar)))
    const asideZh = mZh.host.querySelector<HTMLElement>('aside.helmx-sidebar')!
    const handleZh = mZh.host.querySelector<HTMLDivElement>('.helmx-sidebar-resizer')!
    assert.ok(handleZh.getAttribute('aria-label') === '调整左侧导航栏宽度' && handleZh.getAttribute('title') === '拖拽调整导航栏宽度（双击恢复默认）')
    await actKey(handleZh, 'ArrowRight')
    assert.equal(widthOf(asideZh), `${DEFAULT_SIDEBAR_WIDTH + SIDEBAR_WIDTH_STEP}px`)
    await actKey(handleZh, 'ArrowLeft'); await actKey(handleZh, 'ArrowLeft')
    assert.equal(widthOf(asideZh), `${DEFAULT_SIDEBAR_WIDTH - SIDEBAR_WIDTH_STEP}px`)
    await actKey(handleZh, 'End'); assert.equal(widthOf(asideZh), `${MAX_SIDEBAR_WIDTH}px`)
    await actKey(handleZh, 'Home'); assert.equal(widthOf(asideZh), `${MIN_SIDEBAR_WIDTH}px`)
    await actKey(handleZh, 'ArrowRight', { ctrlKey: true }); await actKey(handleZh, '0', { metaKey: true })
    assert.equal(widthOf(asideZh), `${MIN_SIDEBAR_WIDTH}px`)
    await actKey(handleZh, 'Enter'); assert.equal(widthOf(asideZh), `${DEFAULT_SIDEBAR_WIDTH}px`)
    await actKey(handleZh, 'End'); await actKey(handleZh, '0')
    assert.equal(widthOf(asideZh), `${DEFAULT_SIDEBAR_WIDTH}px`)
  })

  test('persists custom width, recovers from corrupted values, converges on narrow viewports, hides in collapsed/rail-only/drawer modes, and wires App .is-resizing-sidebar', async (t) => {
    setViewportWidth(1280)
    const local = createMemoryUiStateStorage()
    const m1 = await mountTracked(e(HostStoreProviders, { value: makeStore({ uiState: makeUiStore(local) }) }, e(Sidebar)))
    const h1 = m1.host.querySelector<HTMLDivElement>('.helmx-sidebar-resizer')!
    await act(async () => { dispatchPointer(h1, 'pointerdown', { clientX: 296 }); dispatchPointer(h1, 'pointermove', { clientX: 420 }); dispatchPointer(h1, 'pointerup', { clientX: 420 }) })
    assert.equal(widthOf(m1.host.querySelector<HTMLElement>('aside.helmx-sidebar')!), '420px')
    m1.unmount()

    const m2 = await mountTracked(e(HostStoreProviders, { value: makeStore({ uiState: makeUiStore(local) }) }, e(Sidebar)))
    const aside2 = m2.host.querySelector<HTMLElement>('aside.helmx-sidebar')!
    const handle2 = m2.host.querySelector<HTMLDivElement>('.helmx-sidebar-resizer')!
    assert.ok(widthOf(aside2) === '420px' && handle2.getAttribute('aria-valuenow') === '420')
    setViewportWidth(880); await act(async () => window.dispatchEvent(new Event('resize')))
    assert.ok(widthOf(aside2) === '400px' && handle2.getAttribute('aria-valuemax') === '400' && handle2.getAttribute('aria-valuenow') === '400')
    await act(async () => { dispatchPointer(handle2, 'pointerdown', { clientX: 400, pointerId: 2 }); dispatchPointer(handle2, 'pointerup', { clientX: 400, pointerId: 2 }) })
    setViewportWidth(1280); await act(async () => window.dispatchEvent(new Event('resize')))
    assert.equal(widthOf(aside2), '420px')
    m2.unmount()

    const badLocal = createMemoryUiStateStorage()
    makeUiStore(badLocal).set({ owner: 'host', key: SIDEBAR_WIDTH_STATE_KEY }, 'not-a-width', { tier: 'local' })
    const mBad = await mountTracked(e(HostStoreProviders, { value: makeStore({ uiState: makeUiStore(badLocal) }) }, e(Sidebar)))
    assert.equal(widthOf(mBad.host.querySelector<HTMLElement>('aside.helmx-sidebar')!), `${DEFAULT_SIDEBAR_WIDTH}px`)
    mBad.unmount()

    const quickEntryUi: PluginUiContribution[] = [
      { pluginId: 'builtin:terminal', surface: 'screen', spec: { id: 'workspace', label: 'Terminals', icon: 'terminal' } },
      { pluginId: 'builtin:terminal', surface: 'sidebar.item', spec: { id: 'terminal-workspace', label: 'Terminals', icon: 'terminal', target: 'screen:builtin:terminal/workspace', quickEntry: true } },
    ]
    const ui3 = makeUiStore()
    ui3.set({ owner: 'host', key: SIDEBAR_WIDTH_STATE_KEY }, 380, { tier: 'local' })
    const s3 = makeStore({ uiState: ui3, uiContributions: quickEntryUi, primaryTarget: { kind: 'profiles' } })
    const m3 = await mountTracked(e(HostStoreProviders, { value: s3 }, e(Sidebar)))
    const aside3 = () => m3.host.querySelector<HTMLElement>('aside.helmx-sidebar')!
    assert.ok(m3.host.querySelector('.helmx-sidebar-resizer') !== null && widthOf(aside3()) === '380px' && aside3().classList.contains('has-resizer'))
    await act(async () => s3.actions.setSidebarCollapsed(true))
    assert.ok(m3.host.querySelector('.helmx-sidebar-resizer') === null && widthOf(aside3()) === '' && !aside3().classList.contains('has-resizer'))
    await act(async () => s3.actions.setSidebarCollapsed(false))
    assert.ok(m3.host.querySelector('.helmx-sidebar-resizer') !== null && widthOf(aside3()) === '380px')
    await act(async () => s3.actions.openTarget({ kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace' }))
    assert.ok(aside3().classList.contains('helmx-sidebar-rail-only') && m3.host.querySelector('.helmx-sidebar-resizer') === null && widthOf(aside3()) === '')
    await act(async () => s3.actions.openTarget({ kind: 'profiles' }))
    assert.ok(m3.host.querySelector('.helmx-sidebar-resizer') !== null)
    await m3.rerender(e(HostStoreProviders, { value: s3 }, e(SidebarComp, { drawerMode: true, drawerOpen: true })))
    const drawerAside = document.querySelector<HTMLElement>('aside.helmx-sidebar')!
    assert.ok(document.querySelector('.helmx-sidebar-resizer') === null && widthOf(drawerAside) === '' && !drawerAside.classList.contains('has-resizer'))
    m3.unmount()

    const fetchStub = stubFetchJson([
      { match: '/api/auth/status', respond: { configured: true, authenticated: true } },
      { match: '/api/events', respond: ({ signal }: RecordedFetchCall) => new Response(hangingEventStream((send) => { send(encoder.encode(makeSnapshotFrame({ bootId: 'test', seq: 1 }))) }, { signal }), { status: 200 }) },
      { match: '/api/profiles', respond: [{ id: 'assistant', name: 'Assistant' }] },
    ], { fallback: [] })
    t.onTestFinished(() => fetchStub.restore())
    window.history.replaceState(null, '', '#/settings/profiles')
    const mApp = await mountTracked(e(App))
    await waitForCondition(() => mApp.host.querySelector('.helmx-sidebar-resizer') !== null)
    const shell = mApp.host.querySelector<HTMLElement>('.helmx-shell')!
    const appHandle = mApp.host.querySelector<HTMLDivElement>('.helmx-sidebar-resizer')!
    assert.equal(shell.classList.contains('is-resizing-sidebar'), false)
    await act(async () => dispatchPointer(appHandle, 'pointerdown', { clientX: 296 }))
    assert.equal(shell.classList.contains('is-resizing-sidebar'), true)
    await act(async () => { dispatchPointer(appHandle, 'pointermove', { clientX: 344 }); dispatchPointer(appHandle, 'pointerup', { clientX: 344 }) })
    assert.ok(!shell.classList.contains('is-resizing-sidebar') && widthOf(mApp.host.querySelector<HTMLElement>('aside.helmx-sidebar')!) === '344px')
  })
})
