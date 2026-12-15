import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary } from '@helmx/protocol'
import {
  beginDrawerSwipe, endDrawerSwipe, hasActiveTextSelection, hasBlockingOverlay,
  isSwipeExcludedTarget, moveDrawerSwipe, SWIPE_EDGE_GUARD_PX,
} from '../src/shell/mobile-drawer-gesture.js'
import { resetStandbyDrafts } from '../src/conversation/standby-model.js'
import { actClick, actKey, flushMacrotask, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { stubFetchJson, type FetchJsonRouteEntry, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { makeConversation, makeSnapshotFrame } from './helpers/fixtures.js'
import { hangingEventStream } from './helpers/sse-stream.js'

const { useMobileDrawerSwipe } = await import('../src/shell/use-mobile-drawer-swipe.js')
const { App } = await import('../src/App.js')
const { applyDocumentTheme, THEME_COLOR_DARK, THEME_COLOR_LIGHT } = await import('../src/lib/theme-preferences.js')

const e = React.createElement
const encoder = new TextEncoder()
type HappyDomWindow = Window & { happyDOM?: { setViewport?: (v: { width: number; height: number }) => void } }
const VISIBLE_AUTO = () => ({ overflowX: 'visible', touchAction: 'auto' })

function dispatchTouch(
  target: EventTarget,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  points: Array<{ clientX: number; clientY: number }>,
  timeStamp: number,
): void {
  const ev = new Event(type, { bubbles: true, cancelable: true }) as unknown as Record<string, unknown>
  ev.touches = type === 'touchend' || type === 'touchcancel' ? [] : points
  ev.changedTouches = points
  Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true })
  target.dispatchEvent(ev as unknown as Event)
}

function swipe(target: EventTarget, pts: [[number, number], [number, number], [number, number]], t0: number): void {
  dispatchTouch(target, 'touchstart', [{ clientX: pts[0][0], clientY: pts[0][1] }], t0)
  dispatchTouch(target, 'touchmove', [{ clientX: pts[1][0], clientY: pts[1][1] }], t0 + 30)
  dispatchTouch(target, 'touchend', [{ clientX: pts[2][0], clientY: pts[2][1] }], t0 + 110)
}

const actSwipe = (t: EventTarget, pts: [[number, number], [number, number], [number, number]], t0: number) =>
  act(async () => swipe(t, pts, t0))

const sendKey = async (target: HTMLElement, key: string, extra?: KeyboardEventInit): Promise<KeyboardEvent> => {
  const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra })
  await act(async () => target.dispatchEvent(ev))
  return ev
}

const pointerDown = (el: HTMLElement, extra?: PointerEventInit) =>
  act(async () => { el.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true, ...extra })) })

const visibleButtons = (root: HTMLElement, skipNegativeTabIndex = false): HTMLElement[] =>
  Array.from(root.querySelectorAll<HTMLElement>('button:not([disabled])')).filter((el) => {
    if (skipNegativeTabIndex && el.tabIndex < 0) return false
    const s = getComputedStyle(el)
    return s.display !== 'none' && s.visibility !== 'hidden'
  })

const sseEvent = (event: string, payload: unknown): Uint8Array =>
  encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)

const navHash = async (hash: string): Promise<void> => {
  window.history.replaceState(null, '', hash)
  await act(async () => window.dispatchEvent(new HashChangeEvent('hashchange')))
}

async function openMenuAndPick(trigger: HTMLElement, matcher: string | RegExp): Promise<void> {
  const match = (el: HTMLElement) => {
    const t = el.textContent ?? ''
    return typeof matcher === 'string' ? t.includes(matcher) : matcher.test(t)
  }
  await pointerDown(trigger)
  await waitForCondition(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some(match))
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(match)!
  assert.ok(item !== undefined)
  await actClick(item)
}

interface MobileAppOptions {
  width?: number
  height?: number
  hash?: string
  matchMedia?: (query: string) => boolean
  conversations?: ConversationSummary[]
  profiles?: Array<{ id: string; name: string }>
  bootId?: string
  appProps?: Record<string, unknown>
  withModels?: boolean
  extraRoutes?: FetchJsonRouteEntry[]
  onSseSend?: (send: (chunk: Uint8Array) => void) => void
}

async function withMobileApp(opts: MobileAppOptions, fn: (ctx: { container: HTMLElement }) => Promise<void>): Promise<void> {
  const width = opts.width ?? 390
  const height = opts.height ?? 800
  const origMatchMedia = window.matchMedia
  const origWidth = window.innerWidth
  const origHeight = window.innerHeight
  const origHash = window.location.hash
  const hd = window as HappyDomWindow
  const matchFn = opts.matchMedia ?? ((q: string) => q.includes('max-width'))
  const convs = opts.conversations ?? []

  hd.happyDOM?.setViewport?.({ width, height })
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true })
  window.matchMedia = ((media: string) => ({
    matches: matchFn(media), media, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false },
  })) as typeof window.matchMedia
  window.history.replaceState(null, '', opts.hash ?? '#/a/assistant')
  resetStandbyDrafts()

  const routes: FetchJsonRouteEntry[] = [
    { match: '/api/auth/status', respond: { configured: true, authenticated: true } },
    {
      match: '/api/events',
      respond: ({ signal }: RecordedFetchCall) => new Response(
        hangingEventStream((send) => {
          opts.onSseSend?.(send)
          send(encoder.encode(makeSnapshotFrame({ bootId: opts.bootId ?? 'test-boot', seq: 1, conversations: convs })))
        }, { signal }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
    },
    { match: '/api/profiles', respond: opts.profiles ?? [{ id: 'assistant', name: 'Assistant' }] },
    ...(opts.withModels
      ? [
          {
            match: '/api/models',
            respond: {
              models: [{ id: 'faux/model', provider: 'faux', modelId: 'model', available: true, thinkingLevels: ['off', 'high'] }],
              thinkingLevels: ['off', 'high'], defaultModel: 'faux/model',
            },
          },
          { match: '/api/nodes', respond: [{ id: 'local', kind: 'local', online: true }] },
        ]
      : [{ match: '/api/models', respond: { models: [], thinkingLevels: ['off'] } }]),
    ...(opts.extraRoutes ?? []),
  ]
  const fetchStub = stubFetchJson(routes, { fallback: [] })
  try {
    await withMountedRoot(e(App, opts.appProps), async ({ container }) => { await fn({ container }) })
  } finally {
    resetStandbyDrafts()
    fetchStub.restore()
    window.matchMedia = origMatchMedia
    Object.defineProperty(window, 'innerWidth', { value: origWidth, configurable: true })
    hd.happyDOM?.setViewport?.({ width: origWidth, height: origHeight })
    window.history.replaceState(null, '', origHash || '#')
  }
}

test('drawer swipe state machine: opens/closes sidebar and opens tab switcher symmetrically, respects screen edges and stricter left-open angle', () => {
  const start = (x: number, timeMs: number, activeSurface: 'none' | 'sidebar', canOpenTabSwitcher?: boolean) =>
    beginDrawerSwipe({ x, y: 300, timeMs, viewportWidth: 390, activeSurface, canOpenTabSwitcher })

  assert.equal(start(SWIPE_EDGE_GUARD_PX - 1, 0, 'none', true), null)
  assert.equal(start(390 - SWIPE_EDGE_GUARD_PX + 1, 0, 'sidebar'), null)

  let s = start(80, 100, 'none', true)!
  assert.ok(s !== null && s.surface === 'none' && s.phase === 'pending' && s.action === null)
  s = moveDrawerSwipe(s, { x: 96, y: 302, timeMs: 140 })
  assert.equal(s.phase, 'locked')
  assert.equal(s.action, 'open-sidebar')
  s = moveDrawerSwipe(s, { x: 150, y: 306, timeMs: 210 })
  assert.equal(s.phase, 'locked')
  assert.equal(endDrawerSwipe(s, { x: 150, y: 306, timeMs: 220, hasNonCollapsedSelection: false }), 'open-sidebar')

  let c = start(240, 500, 'sidebar')!
  assert.ok(c !== null && c.surface === 'sidebar')
  c = moveDrawerSwipe(c, { x: 220, y: 302, timeMs: 530 })
  assert.equal(c.phase, 'locked')
  assert.equal(c.action, 'close-sidebar')
  assert.equal(endDrawerSwipe(c, { x: 180, y: 304, timeMs: 620, hasNonCollapsedSelection: false }), 'close-sidebar')
  assert.equal(endDrawerSwipe(c, { x: 205, y: 304, timeMs: 620, hasNonCollapsedSelection: false }), null)
  assert.equal(moveDrawerSwipe(start(100, 700, 'sidebar')!, { x: 130, y: 300, timeMs: 730 }).phase, 'canceled')

  let openTabs = start(280, 1000, 'none', true)!
  openTabs = moveDrawerSwipe(openTabs, { x: 260, y: 302, timeMs: 1030 })
  assert.equal(openTabs.phase, 'locked')
  assert.equal(openTabs.action, 'open-tab-switcher')
  assert.equal(endDrawerSwipe(openTabs, { x: 224, y: 304, timeMs: 1120, hasNonCollapsedSelection: false }), null)
  assert.equal(endDrawerSwipe(openTabs, { x: 215, y: 304, timeMs: 1120, hasNonCollapsedSelection: false }), 'open-tab-switcher')

  assert.equal(moveDrawerSwipe(start(280, 1200, 'none', true)!, { x: 260, y: 288, timeMs: 1230 }).phase, 'canceled')
  assert.equal(moveDrawerSwipe(start(280, 1300, 'none', false)!, { x: 255, y: 300, timeMs: 1330 }).phase, 'canceled')
})

test('drawer swipe state machine: 12px initial direction lock, long-press 220ms rejection, duration cap, and text selection guard', () => {
  let v = beginDrawerSwipe({ x: 80, y: 300, timeMs: 0, viewportWidth: 390, activeSurface: 'none', canOpenTabSwitcher: true })!
  v = moveDrawerSwipe(v, { x: 85, y: 314, timeMs: 40 })
  assert.equal(v.phase, 'canceled')
  v = moveDrawerSwipe(v, { x: 200, y: 314, timeMs: 120 })
  assert.equal(v.phase, 'canceled')
  assert.equal(endDrawerSwipe(v, { x: 200, y: 314, timeMs: 140, hasNonCollapsedSelection: false }), null)

  let lp = beginDrawerSwipe({ x: 80, y: 300, timeMs: 0, viewportWidth: 390, activeSurface: 'none' })!
  lp = moveDrawerSwipe(lp, { x: 100, y: 300, timeMs: 260 })
  assert.equal(lp.phase, 'canceled')
  assert.equal(endDrawerSwipe(lp, { x: 180, y: 300, timeMs: 360, hasNonCollapsedSelection: false }), null)

  let sel = beginDrawerSwipe({ x: 80, y: 300, timeMs: 0, viewportWidth: 390, activeSurface: 'none' })!
  sel = moveDrawerSwipe(sel, { x: 100, y: 300, timeMs: 50 })
  assert.equal(sel.phase, 'locked')
  assert.equal(endDrawerSwipe(sel, { x: 170, y: 300, timeMs: 160, hasNonCollapsedSelection: true }), null)
  assert.equal(endDrawerSwipe(sel, { x: 170, y: 300, timeMs: 650, hasNonCollapsedSelection: false }), null)
})

test('DOM guards: Radix overlays block swipe (tooltips do not) and horizontal/interactive containers are unconditionally excluded', () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const setScrollMetrics = (el: HTMLElement, scrollWidth: number, clientWidth: number): void => {
    Object.defineProperty(el, 'scrollWidth', { value: scrollWidth, configurable: true })
    Object.defineProperty(el, 'clientWidth', { value: clientWidth, configurable: true })
  }
  try {
    assert.equal(hasBlockingOverlay(document), false)
    host.innerHTML = '<div data-radix-popper-content-wrapper=""><span role="tooltip">Tip</span></div>'
    assert.equal(hasBlockingOverlay(document), false)

    for (const html of [
      '<div role="dialog">Drawer</div>',
      '<div role="alertdialog">Confirm</div>',
      '<div role="menu">Menu</div>',
      '<div role="listbox">Select</div>',
      '<div data-radix-popper-content-wrapper=""><div>Popover</div></div>',
      '<div class="helmx-workbench-view"><div class="helmx-select-popover"><div role="listbox">Select</div></div></div>',
      '<div class="right-stage-overlay-dialog" role="dialog"><div class="helmx-workbench-view"><div role="listbox">File</div></div></div>',
      '<div role="dialog" class="helmx-modal helmx-tab-switcher mobile-workspace-tab-switcher">Tabs</div>',
    ]) {
      host.innerHTML = html
      assert.equal(hasBlockingOverlay(document), true, html)
    }
    for (const html of [
      '<div class="helmx-workbench-view"><div class="chg-files-list" role="listbox">File</div></div>',
      '<div class="helmx-pane"><div role="listbox">In-flow list</div></div>',
      '<div hidden><div role="dialog">Hidden dialog</div></div>',
      '<div style="display: none"><div role="dialog">Display none dialog</div></div>',
      '<div hidden><div data-radix-popper-content-wrapper=""><div>Hidden popover</div></div></div>',
    ]) {
      host.innerHTML = html
      assert.equal(hasBlockingOverlay(document), false, html)
    }
    host.innerHTML = ''

    const shell = document.createElement('div')
    const para = document.createElement('p')
    para.textContent = 'hello'
    shell.appendChild(para)
    host.appendChild(shell)
    assert.equal(isSwipeExcludedTarget(para.firstChild, shell, VISIBLE_AUTO), false)

    const bareMermaid = document.createElement('div')
    bareMermaid.className = 'mermaid-body selectable'
    shell.appendChild(bareMermaid)
    assert.equal(isSwipeExcludedTarget(bareMermaid, shell, VISIBLE_AUTO), false)
    bareMermaid.remove()

    for (const tag of ['pre', 'table', 'input', 'textarea', 'select', 'canvas']) {
      const el = document.createElement(tag)
      const child = document.createElement('span')
      el.appendChild(child)
      shell.appendChild(el)
      assert.equal(isSwipeExcludedTarget(child, shell, VISIBLE_AUTO), true, tag)
    }

    const customCanvas = document.createElement('div')
    shell.appendChild(customCanvas)
    assert.equal(isSwipeExcludedTarget(customCanvas, shell, () => ({ overflowX: 'visible', touchAction: 'none' })), true)

    const wideScroll = document.createElement('div')
    setScrollMetrics(wideScroll, 600, 320)
    wideScroll.scrollLeft = 0
    shell.appendChild(wideScroll)
    assert.equal(isSwipeExcludedTarget(wideScroll, shell, (el) => el === wideScroll ? { overflowX: 'auto', touchAction: 'auto' } : VISIBLE_AUTO()), true)

    const verticalStage = document.createElement('div')
    verticalStage.className = 'timeline-scroll'
    setScrollMetrics(verticalStage, 600, 320)
    const stagePara = document.createElement('p')
    const innerTableScroll = document.createElement('div')
    innerTableScroll.className = 'msg-md-table-scroll'
    setScrollMetrics(innerTableScroll, 520, 320)
    verticalStage.append(stagePara, innerTableScroll)
    shell.appendChild(verticalStage)
    const stageStyle = (el: Element) => el === verticalStage
      ? { overflowX: 'hidden', touchAction: 'auto' }
      : el === innerTableScroll ? { overflowX: 'auto', touchAction: 'auto' } : VISIBLE_AUTO()
    assert.equal(isSwipeExcludedTarget(stagePara, shell, stageStyle), false)
    assert.equal(isSwipeExcludedTarget(innerTableScroll, shell, stageStyle), true)

    const ignored = document.createElement('div')
    ignored.setAttribute('data-swipe-ignore', '')
    shell.appendChild(ignored)
    assert.equal(isSwipeExcludedTarget(ignored, shell, VISIBLE_AUTO), true)

    const allowRoot = document.createElement('div')
    allowRoot.setAttribute('data-swipe-allow', 'true')
    const innerCanvas = document.createElement('canvas')
    const innerIgnored = document.createElement('div')
    innerIgnored.setAttribute('data-swipe-ignore', '')
    const innerTextarea = document.createElement('textarea')
    allowRoot.append(innerCanvas, innerIgnored, innerTextarea)
    shell.appendChild(allowRoot)
    const touchNone = () => ({ overflowX: 'visible', touchAction: 'none' })
    assert.equal(isSwipeExcludedTarget(innerCanvas, shell, touchNone), false)
    assert.equal(isSwipeExcludedTarget(innerIgnored, shell, touchNone), true)
    assert.equal(isSwipeExcludedTarget(innerTextarea, shell, touchNone), true)
    allowRoot.setAttribute('data-swipe-allow', 'false')
    assert.equal(isSwipeExcludedTarget(innerCanvas, shell, touchNone), true)

    assert.equal(hasActiveTextSelection({ getSelection: () => ({ isCollapsed: false, toString: () => 'selected' }) as Selection }), true)
    assert.equal(hasActiveTextSelection({ getSelection: () => ({ isCollapsed: true, toString: () => '' }) as Selection }), false)
  } finally {
    host.remove()
  }
})

test('useMobileDrawerSwipe hook: handles sidebar & tab switcher open swipes and cancels on multi-touch, code blocks, or open dialogs', async () => {
  const originalWidth = window.innerWidth
  Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true })
  let sidebarOpens = 0, sidebarCloses = 0, tabOpens = 0

  function Harness({ sidebarOpen, canOpenTabSwitcher = true }: { sidebarOpen: boolean; canOpenTabSwitcher?: boolean }) {
    const ref = React.useRef<HTMLDivElement | null>(null)
    useMobileDrawerSwipe({
      containerRef: ref, enabled: true, sidebarOpen, canOpenTabSwitcher,
      onOpenSidebar: () => { sidebarOpens += 1 },
      onCloseSidebar: () => { sidebarCloses += 1 },
      onOpenTabSwitcher: () => { tabOpens += 1 },
    })
    return e('div', { ref, className: 'test-shell' },
      e('p', { className: 'plain-text' }, 'body'),
      e('pre', { className: 'code-block' }, 'const x = 1'))
  }

  try {
    await withMountedRoot(e(Harness, { sidebarOpen: false }), async ({ container, rerender }) => {
      const plain = container.querySelector('.plain-text')!
      const code = container.querySelector('.code-block')!

      swipe(plain, [[80, 300], [100, 301], [160, 302]], 100)
      assert.equal(sidebarOpens, 1)
      swipe(plain, [[280, 300], [260, 301], [205, 302]], 220)
      assert.equal(tabOpens, 1)

      swipe(code, [[80, 300], [100, 300], [160, 300]], 400)
      swipe(code, [[280, 300], [260, 300], [200, 300]], 520)
      assert.ok(sidebarOpens === 1 && tabOpens === 1)

      dispatchTouch(plain, 'touchstart', [{ clientX: 80, clientY: 300 }], 700)
      dispatchTouch(plain, 'touchmove', [{ clientX: 100, clientY: 300 }, { clientX: 150, clientY: 320 }], 730)
      dispatchTouch(plain, 'touchend', [{ clientX: 170, clientY: 300 }], 800)
      assert.equal(sidebarOpens, 1)

      const dialog = document.createElement('div')
      dialog.setAttribute('role', 'dialog')
      document.body.appendChild(dialog)
      try {
        swipe(plain, [[80, 300], [100, 300], [160, 300]], 900)
        swipe(plain, [[280, 300], [260, 300], [200, 300]], 1010)
        assert.ok(sidebarOpens === 1 && tabOpens === 1)
      } finally { dialog.remove() }

      await rerender(e(Harness, { sidebarOpen: false, canOpenTabSwitcher: false }))
      swipe(plain, [[280, 300], [260, 300], [200, 300]], 1200)
      assert.equal(tabOpens, 1)

      await rerender(e(Harness, { sidebarOpen: true, canOpenTabSwitcher: true }))
      swipe(plain, [[220, 300], [200, 301], [150, 302]], 1400)
      assert.ok(sidebarCloses === 1 && tabOpens === 1)

      const tabDialog = document.createElement('div')
      tabDialog.setAttribute('role', 'dialog')
      tabDialog.className = 'helmx-modal helmx-tab-switcher mobile-workspace-tab-switcher'
      container.querySelector('.test-shell')!.appendChild(tabDialog)
      try {
        await rerender(e(Harness, { sidebarOpen: false, canOpenTabSwitcher: true }))
        swipe(tabDialog, [[100, 300], [120, 301], [170, 302]], 1600)
        assert.equal(sidebarOpens, 1)
      } finally { tabDialog.remove() }
    })
  } finally {
    Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true })
  }
})

test('App mobile shell: hamburger button carries the numberless attention status dot (no standalone overview button) and swipe opens/closes the drawer', async () => {
  const conv7 = makeConversation({ id: 7, title: '正在跑的任务', status: 'working', stateChangeSeq: 1, completionSeq: 1, createdAt: 1000, updatedAt: 1000 })
  await withMobileApp({ conversations: [conv7] }, async ({ container }) => {
    await waitForCondition(() => container.querySelector('.mobile-nav-dot') !== null)
    const shell = container.querySelector<HTMLElement>('.helmx-shell')!
    assert.ok(shell !== null && !shell.classList.contains('mq-overview-on'))
    assert.ok(container.querySelector('.mobile-quick-overview-btn') === null && container.querySelector('.overview-count-badge') === null)

    const toggleBtn = container.querySelector<HTMLButtonElement>('.mobile-nav-toggle')!
    const dot = toggleBtn.querySelector<HTMLElement>('.helmx-status-light.helmx-status-light-sm.mobile-nav-dot[data-tone="working"]')
    assert.ok(dot !== null && dot.textContent === '' && dot.getAttribute('aria-hidden') === 'true')
    assert.ok(toggleBtn.getAttribute('aria-label')?.includes('1') === true)

    const stage = container.querySelector<HTMLElement>('.helmx-main-stage')!
    await actSwipe(stage, [[80, 320], [100, 321], [165, 322]], 100)
    assert.ok(shell.classList.contains('sidebar-open'))
    const sidebar = container.querySelector<HTMLElement>('.helmx-sidebar')!
    const closeBtn = sidebar.querySelector<HTMLButtonElement>('.mobile-sidebar-close')!
    assert.ok(sidebar !== null && closeBtn !== null && document.activeElement === sidebar && document.activeElement !== closeBtn)
    assert.ok(document.body.querySelector('.helmx-tooltip-content') === null)

    await actSwipe(shell, [[220, 320], [198, 321], [145, 322]], 400)
    assert.ok(!shell.classList.contains('sidebar-open') && shell.querySelector('.mobile-workspace-tab-switcher') === null && document.activeElement === toggleBtn)

    await actSwipe(stage, [[280, 320], [258, 321], [200, 322]], 700)
    const tabSwitcher = shell.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.ok(tabSwitcher !== null && !shell.classList.contains('sidebar-open') && hasBlockingOverlay(document))
    assert.ok(tabSwitcher.querySelector('h2.helmx-tab-switcher-title.sr-only') !== null && tabSwitcher.querySelector('.helmx-tab-switcher-leading [data-testid="workspace-activity-trigger"]') !== null)

    // 单模式切换器：左右滑不切换内容，抽屉保持停留在标签列表
    await actSwipe(tabSwitcher, [[280, 320], [256, 321], [195, 322]], 900)
    await flushMacrotask(0)
    assert.ok(shell.querySelector('.mobile-workspace-tab-switcher') === tabSwitcher && tabSwitcher.querySelector('.helmx-tab-switcher-list') !== null)

    await actKey(tabSwitcher, 'Escape')
    await flushMacrotask(0)
    assert.ok(shell.querySelector('.mobile-workspace-tab-switcher') === null && !shell.classList.contains('sidebar-open') && document.activeElement === stage)

    assert.ok(container.querySelector('.mobile-workspace-tab-btn') === null)
    const navTabsBtn = container.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-tabs"]')!
    navTabsBtn.focus()
    await actClick(navTabsBtn)
    // 顶栏「活动」入口：抽屉先收起，再由 App 打开命令面板「活动」Scope，焦点落在面板输入框；空搜索 Esc 直关面板
    await actClick(shell.querySelector<HTMLElement>('.mobile-workspace-tab-switcher [data-testid="workspace-activity-trigger"]')!)
    await waitForCondition(() => document.querySelector('.palette-modal') !== null)
    assert.ok(shell.querySelector('.mobile-workspace-tab-switcher') === null && document.querySelector('.palette-modal [data-omnibox-scope="activity"][data-state="active"]') !== null)
    assert.ok(document.activeElement === document.querySelector('.palette-modal input'))
    await actKey(document.querySelector<HTMLElement>('.palette-modal')!, 'Escape')
    await waitForCondition(() => document.querySelector('.palette-modal') === null)

    // 再经底栏「标签页」打开切换器，Esc 关闭并把焦点还给触发按钮
    navTabsBtn.focus()
    await actClick(navTabsBtn)
    await actKey(shell.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!, 'Escape')
    await flushMacrotask(0)
    assert.ok(shell.querySelector('.mobile-workspace-tab-switcher') === null && document.activeElement === navTabsBtn)

    try {
      await act(async () => { document.documentElement.setAttribute('data-helmx-keyboard-open', 'true') })
      await waitForCondition(() => container.querySelector('.mobile-workspace-tab-btn') !== null)
      const tabBtn = container.querySelector<HTMLButtonElement>('.mobile-workspace-tab-btn')!
      tabBtn.focus()
      await actClick(tabBtn)
      await actKey(shell.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!, 'Escape')
      await flushMacrotask(0)
      assert.ok(shell.querySelector('.mobile-workspace-tab-switcher') === null && document.activeElement === tabBtn)
    } finally {
      document.documentElement.removeAttribute('data-helmx-keyboard-open')
    }
  })
})

test('mobile sidebar drawer: closed inert/visibility reachability, modal focus entry, Tab trap, Escape/close-button/overlay dismiss, and focus restoration', async () => {
  await withMobileApp({}, async ({ container }) => {
    await waitForCondition(() => container.querySelector('.helmx-shell') !== null)
    const shell = container.querySelector<HTMLElement>('.helmx-shell')!
    const toggleBtn = container.querySelector<HTMLButtonElement>('.mobile-nav-toggle')!
    const getSidebar = () => container.querySelector<HTMLElement>('.helmx-sidebar')!
    let sidebar = getSidebar()
    const main = container.querySelector<HTMLElement>('main.helmx-main-stage')!

    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(toggleBtn.getAttribute('aria-controls'), sidebar.id)
    assert.ok(sidebar.getAttribute('aria-hidden') === 'true' && sidebar.hasAttribute('inert') && sidebar.getAttribute('role') === null && !main.hasAttribute('inert'))

    toggleBtn.focus()
    await actClick(toggleBtn)
    sidebar = getSidebar()
    assert.ok(shell.contains(sidebar) && shell.classList.contains('sidebar-open'))
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')
    assert.ok(sidebar.getAttribute('role') === 'dialog' && sidebar.getAttribute('aria-modal') === 'true' && sidebar.getAttribute('aria-hidden') === null && !sidebar.hasAttribute('inert'))
    assert.ok(main.hasAttribute('inert') && main.getAttribute('aria-hidden') === 'true' && !hasBlockingOverlay(document))
    const closeBtn = sidebar.querySelector<HTMLButtonElement>('.mobile-sidebar-close')!
    assert.ok(closeBtn !== null && document.activeElement === sidebar && document.activeElement !== closeBtn && document.body.querySelector('.helmx-tooltip-content') === null)
    assert.equal(closeBtn.getAttribute('title'), closeBtn.getAttribute('aria-label'))
    await act(async () => closeBtn.focus())
    assert.ok(document.body.querySelector('.helmx-tooltip-content') === null)
    await act(async () => sidebar.focus())

    const focusables = visibleButtons(sidebar)
    assert.ok(focusables.length >= 2)
    const [first, last] = [focusables[0]!, focusables[focusables.length - 1]!]
    assert.equal((await sendKey(sidebar, 'Tab')).defaultPrevented, true)
    assert.ok(document.activeElement === first)
    await act(async () => sidebar.focus())
    assert.equal((await sendKey(sidebar, 'Tab', { shiftKey: true })).defaultPrevented, true)
    assert.ok(document.activeElement === last)
    await act(async () => last.focus())
    assert.equal((await sendKey(last, 'Tab')).defaultPrevented, true)
    assert.ok(document.activeElement === first)
    await act(async () => first.focus())
    assert.equal((await sendKey(first, 'Tab', { shiftKey: true })).defaultPrevented, true)
    assert.ok(document.activeElement === last)

    assert.equal((await sendKey(last, 'Escape')).defaultPrevented, true)
    sidebar = getSidebar()
    assert.ok(!shell.classList.contains('sidebar-open') && toggleBtn.getAttribute('aria-expanded') === 'false')
    assert.ok(sidebar.hasAttribute('inert') && sidebar.getAttribute('aria-hidden') === 'true' && !main.hasAttribute('inert') && main.getAttribute('aria-hidden') === null && document.activeElement === toggleBtn)

    await actClick(toggleBtn)
    sidebar = getSidebar()
    assert.ok(document.activeElement === sidebar && document.body.querySelector('.helmx-tooltip-content') === null)
    await actClick(sidebar.querySelector<HTMLButtonElement>('.mobile-sidebar-close')!)
    assert.ok(!shell.classList.contains('sidebar-open') && document.activeElement === toggleBtn)

    act(() => toggleBtn.click())
    act(() => { getSidebar().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    assert.ok(!shell.classList.contains('sidebar-open') && document.activeElement === toggleBtn)
    act(() => toggleBtn.click())
    sidebar = getSidebar()
    assert.ok(shell.classList.contains('sidebar-open') && document.activeElement === sidebar)
    let toggleFocusEvents = 0
    const onFocus = () => { toggleFocusEvents += 1 }
    toggleBtn.addEventListener('focus', onFocus)
    await flushMacrotask(0)
    toggleBtn.removeEventListener('focus', onFocus)
    assert.ok(toggleFocusEvents === 0 && document.activeElement === sidebar)

    const backdrop = container.querySelector<HTMLElement>('.sidebar-backdrop')!
    assert.ok(backdrop !== null)
    await flushMacrotask(0)
    await actKey(sidebar, 'Tab')
    assert.ok(document.activeElement === visibleButtons(sidebar)[0])
    await pointerDown(backdrop, { pointerType: 'mouse' })
    assert.ok(shell.classList.contains('sidebar-open'))
    await actClick(backdrop)
    sidebar = getSidebar()
    assert.ok(!shell.classList.contains('sidebar-open') && sidebar.hasAttribute('inert') && !main.hasAttribute('inert') && document.activeElement === toggleBtn)
  })
})

test('mobile coarse viewport (390x800): passive standby skips focus while all New Topic entries focus standby textarea cleanly', async () => {
  const conv1 = makeConversation({ id: 1, title: 'Mobile Conv', updatedAt: 500 })
  const standbyTa = (c: HTMLElement, agent: string) =>
    c.querySelector<HTMLElement>(`.agent-standby-pane[data-agent="${agent}"] [data-composer-draft-managed="true"]`)

  await withMobileApp(
    {
      bootId: 'test-mobile-focus',
      matchMedia: (q) => q.includes('max-width') || q === '(hover: none) and (pointer: coarse)',
      conversations: [conv1],
      profiles: [{ id: 'assistant', name: 'Assistant' }, { id: 'coder', name: 'Coder' }],
      withModels: true,
      extraRoutes: [
        { match: /^\/api\/conversations\/1(?:\?|$)/, respond: { ...conv1, entries: [], nextCursor: null } },
        { match: /^\/api\/conversations\/1\/artifacts(?:\?|$)/, respond: [] },
      ],
    },
    async ({ container }) => {
      await waitForCondition(() => standbyTa(container, 'assistant') !== null)
      await act(async () => { await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))) })
      await flushMacrotask(0)

      const shell = container.querySelector<HTMLElement>('.helmx-shell')!
      const toggleBtn = container.querySelector<HTMLButtonElement>('.mobile-nav-toggle')!
      const main = container.querySelector<HTMLElement>('main.helmx-main-stage')!
      const waitStandbyFocus = (agent: string, checkDrawer = false) =>
        waitForCondition(() => {
          const ta = standbyTa(container, agent)
          return (!checkDrawer || !shell.classList.contains('sidebar-open')) && ta !== null && document.activeElement === ta
        })
      assert.ok(standbyTa(container, 'assistant') !== null && document.activeElement !== standbyTa(container, 'assistant'))

      await actClick(toggleBtn)
      assert.ok(shell.classList.contains('sidebar-open'))
      await openMenuAndPick(container.querySelector<HTMLButtonElement>('button.sidebar-new-topic-btn')!, 'Coder')
      await waitStandbyFocus('coder', true)
      assert.ok(!main.hasAttribute('inert') && document.activeElement === standbyTa(container, 'coder') && document.activeElement !== toggleBtn)

      standbyTa(container, 'coder')!.blur()
      await actClick(toggleBtn)
      await openMenuAndPick(container.querySelector<HTMLButtonElement>('button.sidebar-new-topic-btn')!, 'Coder')
      await waitStandbyFocus('coder', true)

      await navHash('#/overview')
      await waitForCondition(() => container.querySelector('button.overview-newtopic-btn') !== null)
      await openMenuAndPick(container.querySelector<HTMLButtonElement>('button.overview-newtopic-btn')!, 'Assistant')
      await waitStandbyFocus('assistant')

      await navHash('#/c/1')
      await waitForCondition(() => container.querySelector('[data-testid="mobile-nav-new"]') !== null)
      await actClick(container.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-new"]')!)
      await waitStandbyFocus('assistant')

      await actKey(window, 'k', { code: 'KeyK', ctrlKey: true })
      await waitForCondition(() =>
        document.querySelector('.palette-modal') !== null &&
        [...document.querySelectorAll<HTMLButtonElement>('.palette-listbox [data-idx].nav-item')].some((o) => o.textContent?.includes('Open agent: Coder')))
      const modal = document.querySelector<HTMLElement>('.palette-modal')!
      const coderIdx = [...document.querySelectorAll<HTMLButtonElement>('.palette-listbox [role="option"][data-idx]')]
        .findIndex((o) => o.textContent?.includes('Open agent: Coder'))
      assert.ok(coderIdx >= 0)
      for (let i = 0; i < coderIdx; i++) await actKey(modal, 'ArrowDown')
      await actKey(modal, 'Enter')
      await waitStandbyFocus('coder')

      await actClick(toggleBtn)
      await actKey(container.querySelector<HTMLElement>('.helmx-sidebar')!, 'Escape')
      assert.ok(!shell.classList.contains('sidebar-open') && document.activeElement === toggleBtn)
    },
  )
})

test('tablet viewport (760px): keeps drawer swipe active, Composer sets enterKeyHint=send, and applyDocumentTheme syncs theme-color', async () => {
  const originalTheme = document.documentElement.dataset.theme
  const mkMeta = (media: string, content: string): HTMLMetaElement => {
    const m = document.createElement('meta')
    m.setAttribute('name', 'theme-color')
    m.setAttribute('media', media)
    m.setAttribute('content', content)
    document.head.appendChild(m)
    return m
  }
  const themeMetaLight = mkMeta('(prefers-color-scheme: light)', THEME_COLOR_LIGHT)
  const themeMetaDark = mkMeta('(prefers-color-scheme: dark)', THEME_COLOR_DARK)
  try {
    for (const [theme, expected] of [['dark', THEME_COLOR_DARK], ['light', THEME_COLOR_LIGHT]] as const) {
      applyDocumentTheme(theme)
      assert.equal(document.documentElement.dataset.theme, theme)
      assert.equal(themeMetaLight.getAttribute('content'), expected)
      assert.equal(themeMetaDark.getAttribute('content'), expected)
    }
    await withMobileApp(
      { width: 760, height: 900, bootId: 'tablet-test', matchMedia: (q) => q === '(max-width: 860px)', withModels: true, appProps: { connectionBannerDelayMs: 60_000 } },
      async ({ container }) => {
        await waitForCondition(() => container.querySelector('.helmx-shell') !== null && container.querySelector('[data-composer-draft-managed="true"]') !== null)
        const shell = container.querySelector<HTMLElement>('.helmx-shell')!
        assert.equal(container.querySelector<HTMLElement>('[data-composer-draft-managed="true"]')!.getAttribute('enterkeyhint'), 'send')

        const now = performance.now()
        const mkTouch = (clientX: number, clientY: number) => ({ identifier: 1, clientX, clientY, target: shell }) as unknown as Touch
        await act(async () => { shell.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [mkTouch(80, 220)] })) })
        await flushMacrotask(10)
        await act(async () => {
          shell.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [mkTouch(110, 222)] }))
          shell.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [mkTouch(190, 224)] }))
          shell.dispatchEvent(new TouchEvent('touchend', { bubbles: true, changedTouches: [mkTouch(190, 224)] }))
        })
        assert.ok(performance.now() - now < 600 && shell.classList.contains('sidebar-open'))
      },
    )
  } finally {
    themeMetaLight.remove()
    themeMetaDark.remove()
    if (originalTheme === undefined) delete document.documentElement.dataset.theme
    else document.documentElement.dataset.theme = originalTheme
  }
})

test('App mobile hamburger attention dot: prioritizes unread done over running and excludes currently viewed conversation', async () => {
  const conv7 = makeConversation({ id: 7, title: '正在跑的任务', status: 'working', stateChangeSeq: 1, completionSeq: 1, createdAt: 1000, updatedAt: 1000 })
  const conv8 = makeConversation({ id: 8, title: '已完成未读任务', status: 'done', stateChangeSeq: 2, completionSeq: 2, unread: true, createdAt: 2000, updatedAt: 2000 })
  let pushEvent: ((chunk: Uint8Array) => void) | null = null

  await withMobileApp(
    {
      hash: '#/c/7', bootId: 'test-boot-dot', conversations: [conv7, conv8], appProps: { connectionBannerDelayMs: 60_000 },
      onSseSend: (send) => { pushEvent = send },
      extraRoutes: [
        { match: /^\/api\/conversations\/7(?:\?|$)/, respond: { ...conv7, entries: [], nextCursor: null } },
        { match: /^\/api\/conversations\/7\/artifacts(?:\?|$)/, respond: [] },
      ],
    },
    async ({ container }) => {
      await waitForCondition(() => container.querySelector('.mobile-nav-dot[data-tone="done"]') !== null)
      const toggleBtn = container.querySelector<HTMLButtonElement>('.mobile-nav-toggle')!
      assert.ok(toggleBtn.querySelector('.helmx-status-light.mobile-nav-dot[data-tone="done"]') !== null)
      assert.ok(toggleBtn.getAttribute('aria-label')?.includes('unread') === true && !toggleBtn.getAttribute('aria-label')?.includes('running'))

      await act(async () => { pushEvent?.(sseEvent('conversation.deleted', { seq: 2, event: { type: 'conversation.deleted', conversationId: 8 } })) })
      await waitForCondition(() => container.querySelector('.mobile-nav-dot') === null)

      await navHash('#/a/assistant')
      await waitForCondition(() => container.querySelector('.mobile-nav-dot[data-tone="working"]') !== null)
      assert.ok(toggleBtn.querySelector('.helmx-status-light.mobile-nav-dot[data-tone="working"]') !== null)
    },
  )
})

test('mobile sidebar drawer: Undo toast stays inside Radix modal FocusScope without aria-hidden, supports Tab/Enter/Escape priority, swipe guard, and survives drawer close/reopen without remount', async () => {
  let seq = 1
  let currentConv = makeConversation({ id: 7, title: '待归档会话', status: 'done', tags: [], stateChangeSeq: 1, completionSeq: 1, createdAt: 1000, updatedAt: 1000 })
  const patchPayloads: Array<{ tags?: string[]; expectedStateSeq?: number }> = []
  let pushEvent: ((chunk: Uint8Array) => void) | null = null

  const assertNoHiddenAncestor = (el: HTMLElement): void => {
    for (let cur: HTMLElement | null = el; cur !== null && cur !== document.body; cur = cur.parentElement) {
      assert.equal(cur.getAttribute('aria-hidden'), null)
      assert.equal(cur.getAttribute('data-aria-hidden'), null)
      assert.equal(cur.hasAttribute('inert'), false)
    }
  }
  const triggerRowArchive = async (sidebar: HTMLElement): Promise<void> => {
    await waitForCondition(() => sidebar.querySelector<HTMLButtonElement>('.nav-item-row-actions button') !== null)
    await openMenuAndPick(sidebar.querySelector<HTMLButtonElement>('.nav-item-row-actions button')!, /Archive|归档/i)
    await waitForCondition(() => document.querySelector('[data-helmx-toast-overlay] .toast-custom-action-btn') !== null)
  }

  await withMobileApp(
    {
      bootId: 'test-mobile-drawer-toast', conversations: [currentConv], appProps: { connectionBannerDelayMs: 60_000 },
      onSseSend: (send) => { pushEvent = send },
      extraRoutes: [{
        match: /^\/api\/conversations\/7(?:\?|$)/, method: 'PATCH',
        respond: ({ init }: RecordedFetchCall) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as { tags?: string[]; expectedStateSeq?: number }
          patchPayloads.push(body)
          seq += 1
          currentConv = { ...currentConv, tags: Array.isArray(body.tags) ? body.tags : currentConv.tags, stateChangeSeq: seq, updatedAt: 1000 + seq * 100 }
          pushEvent?.(sseEvent('conversation.upsert', { seq, event: { type: 'conversation.upsert', conversation: currentConv } }))
          return currentConv
        },
      }],
    },
    async ({ container }) => {
      await waitForCondition(() => container.querySelector('.helmx-shell') !== null)
      const shell = container.querySelector<HTMLElement>('.helmx-shell')!
      const main = container.querySelector<HTMLElement>('main.helmx-main-stage')!
      const toggleBtn = container.querySelector<HTMLButtonElement>('.mobile-nav-toggle')!
      const getSidebar = () => container.querySelector<HTMLElement>('.helmx-sidebar')!

      await actClick(toggleBtn)
      let sidebar = getSidebar()
      assert.ok(sidebar.getAttribute('role') === 'dialog' && sidebar.getAttribute('aria-modal') === 'true' && main.hasAttribute('inert') && main.getAttribute('aria-hidden') === 'true')

      await triggerRowArchive(sidebar)
      assert.equal(document.querySelectorAll('[data-helmx-toast-overlay]').length, 1)
      const toastOverlay = container.querySelector<HTMLElement>('[data-helmx-toast-overlay]')!
      const toastItem = toastOverlay.querySelector<HTMLElement>('.toast-item')!
      const undoBtn = toastOverlay.querySelector<HTMLButtonElement>('.toast-custom-action-btn')!
      const toastCloseBtn = toastOverlay.querySelector<HTMLButtonElement>('.toast-close-btn')!
      assert.ok(sidebar.contains(toastOverlay) && toastItem.getAttribute('data-swipe-ignore') === 'true')
      assertNoHiddenAncestor(toastOverlay)
      assert.ok(document.body.style.pointerEvents === 'none' && sidebar.style.pointerEvents === 'auto' && main.hasAttribute('inert') && main.getAttribute('aria-hidden') === 'true')

      await actSwipe(toastItem, [[240, 80], [210, 81], [140, 82]], 200)
      assert.ok(shell.classList.contains('sidebar-open'))

      await act(async () => { undoBtn.focus() })
      assert.ok(document.activeElement === undoBtn)
      const focusableButtons = visibleButtons(sidebar, true)
      const [firstBtn, lastBtn] = [focusableButtons[0]!, focusableButtons[focusableButtons.length - 1]!]
      assert.ok(lastBtn === toastCloseBtn)
      await act(async () => { toastCloseBtn.focus() })
      assert.equal((await sendKey(toastCloseBtn, 'Tab')).defaultPrevented, true)
      assert.ok(document.activeElement === firstBtn)
      assert.equal((await sendKey(firstBtn, 'Tab', { shiftKey: true })).defaultPrevented, true)
      assert.ok(document.activeElement === toastCloseBtn)

      await act(async () => { undoBtn.focus() })
      await actClick(undoBtn)
      await waitForCondition(() => patchPayloads.length === 2 && document.querySelector('[data-helmx-toast-overlay] .toast-custom-action-btn') === null)
      assert.ok(shell.classList.contains('sidebar-open') && main.hasAttribute('inert') && main.getAttribute('aria-hidden') === 'true')
      assert.deepEqual(patchPayloads[1]?.tags, [])
      const postUndoCloseBtn = container.querySelector<HTMLButtonElement>('[data-helmx-toast-overlay] .toast-close-btn')
      if (postUndoCloseBtn !== null) {
        await actClick(postUndoCloseBtn)
        await waitForCondition(() => document.querySelector('[data-helmx-toast-overlay]') === null)
      }

      await triggerRowArchive(sidebar)
      const secondUndoBtn = container.querySelector<HTMLButtonElement>('[data-helmx-toast-overlay] .toast-custom-action-btn')!
      await act(async () => { secondUndoBtn.focus() })
      assert.ok(document.activeElement === secondUndoBtn)
      assert.equal((await sendKey(secondUndoBtn, 'Escape')).defaultPrevented, true)
      await waitForCondition(() => document.querySelector('[data-helmx-toast-overlay]') === null)
      assert.ok(shell.classList.contains('sidebar-open') && document.activeElement === sidebar)

      patchPayloads.length = 0
      seq += 1
      currentConv = { ...currentConv, tags: [], stateChangeSeq: seq, updatedAt: 1000 + seq * 100 }
      await act(async () => { pushEvent?.(sseEvent('conversation.upsert', { seq, event: { type: 'conversation.upsert', conversation: currentConv } })) })
      await waitForCondition(() => sidebar.querySelector('.nav-item-row-actions button') !== null)

      await triggerRowArchive(sidebar)
      const persistedOverlay = container.querySelector<HTMLElement>('[data-helmx-toast-overlay]')!
      const persistedItem = persistedOverlay.querySelector<HTMLElement>('.toast-item')!
      const backdrop = container.querySelector<HTMLElement>('.sidebar-backdrop')!
      await pointerDown(backdrop, { pointerType: 'mouse' })
      await actClick(backdrop)
      assert.ok(!shell.classList.contains('sidebar-open') && document.activeElement === toggleBtn)
      assert.equal(document.querySelectorAll('[data-helmx-toast-overlay]').length, 1)
      assert.ok(persistedOverlay.isConnected && container.querySelector('[data-helmx-toast-overlay]') === persistedOverlay)
      assert.ok(persistedItem.isConnected && container.querySelector('.toast-item') === persistedItem && shell.contains(persistedOverlay))
      assertNoHiddenAncestor(persistedOverlay)

      await actClick(toggleBtn)
      sidebar = getSidebar()
      assert.ok(shell.classList.contains('sidebar-open') && document.querySelectorAll('[data-helmx-toast-overlay]').length === 1)
      assert.ok(container.querySelector('[data-helmx-toast-overlay]') === persistedOverlay && container.querySelector('.toast-item') === persistedItem && sidebar.contains(persistedOverlay))
      assertNoHiddenAncestor(persistedOverlay)

      await actClick(persistedItem.querySelector<HTMLButtonElement>('.toast-custom-action-btn')!)
      await waitForCondition(() => patchPayloads.length === 2 && document.querySelector('[data-helmx-toast-overlay] .toast-custom-action-btn') === null)
      assert.deepEqual(patchPayloads[1]?.tags, [])

      await act(async () => { sidebar.focus() })
      assert.equal((await sendKey(sidebar, 'Escape')).defaultPrevented, true)
      assert.ok(!shell.classList.contains('sidebar-open') && document.activeElement === toggleBtn)
    },
  )
})
