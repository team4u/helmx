/**
 * 移动端侧栏滑动手势（防误触状态机 + DOM 冲突守卫 + Hook 集成）与抽屉焦点归还测试：
 * - 非边缘右滑打开、抽屉左滑关闭；左右 28px 边缘让位系统返回手势；
 * - 首段 12px 方向锁死（先竖滑后斜拉绝不误弹）；
 * - 220ms 起步时限、600ms 总时长上限与松手非空选区检查（拦截长按选字后右拖）；
 * - Radix Dialog / AlertDialog / Menu / Listbox / 非 Tooltip Popover 浮层拦截（不拦截 Tooltip）；
 * - 代码块/表格/输入框/tablist/data-swipe-ignore/touch-action:none/横向溢出容器无条件豁免；
 * - 多指触控与 touchcancel 取消；
 * - 抽屉关闭（Escape / 关闭按钮 / overlay / 滑动）同步把焦点归还 hamburger；导航关闭不抢焦点，
 *   Radix 延迟的 onCloseAutoFocus 不得从已重新打开的抽屉里偷走焦点。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary } from '@helmx/protocol'
import {
  beginDrawerSwipe,
  endDrawerSwipe,
  hasActiveTextSelection,
  hasBlockingOverlay,
  isSwipeExcludedTarget,
  moveDrawerSwipe,
  SWIPE_EDGE_GUARD_PX,
} from '../src/shell/mobile-drawer-gesture.js'
import { resetStandbyDrafts } from '../src/conversation/standby-model.js'
import {
  actClick,
  actKey,
  flushMacrotask,
  waitForCondition,
  withMountedRoot,
} from './helpers/dom-harness.js'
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

function swipe(
  target: EventTarget,
  pts: [[number, number], [number, number], [number, number]],
  t0: number,
): void {
  dispatchTouch(target, 'touchstart', [{ clientX: pts[0][0], clientY: pts[0][1] }], t0)
  dispatchTouch(target, 'touchmove', [{ clientX: pts[1][0], clientY: pts[1][1] }], t0 + 30)
  dispatchTouch(target, 'touchend', [{ clientX: pts[2][0], clientY: pts[2][1] }], t0 + 110)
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

async function withMobileApp(
  opts: MobileAppOptions,
  fn: (ctx: { container: HTMLElement }) => Promise<void>,
): Promise<void> {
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
    matches: matchFn(media),
    media,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() { return false },
  })) as typeof window.matchMedia
  window.history.replaceState(null, '', opts.hash ?? '#/a/assistant')
  resetStandbyDrafts()

  const routes: FetchJsonRouteEntry[] = [
    { match: '/api/auth/status', respond: { configured: true, authenticated: true } },
    {
      match: '/api/events',
      respond: ({ signal }: RecordedFetchCall) =>
        new Response(
          hangingEventStream(
            (send) => {
              opts.onSseSend?.(send)
              send(
                encoder.encode(
                  makeSnapshotFrame({ bootId: opts.bootId ?? 'test-boot', seq: 1, conversations: convs }),
                ),
              )
            },
            { signal },
          ),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        ),
    },
    { match: '/api/profiles', respond: opts.profiles ?? [{ id: 'assistant', name: 'Assistant' }] },
    ...(opts.withModels
      ? [
          {
            match: '/api/models',
            respond: {
              models: [
                { id: 'faux/model', provider: 'faux', modelId: 'model', available: true,
                  thinkingLevels: ['off', 'high'] },
              ],
              thinkingLevels: ['off', 'high'],
              defaultModel: 'faux/model',
            },
          },
          { match: '/api/nodes', respond: [{ id: 'local', kind: 'local', online: true }] },
        ]
      : [
          { match: '/api/models', respond: { models: [], thinkingLevels: ['off'] } },
        ]),
    ...(opts.extraRoutes ?? []),
  ]
  const fetchStub = stubFetchJson(routes, { fallback: [] })

  try {
    await withMountedRoot(e(App, opts.appProps), async ({ container }) => {
      await fn({ container })
    })
  } finally {
    resetStandbyDrafts()
    fetchStub.restore()
    window.matchMedia = origMatchMedia
    Object.defineProperty(window, 'innerWidth', { value: origWidth, configurable: true })
    hd.happyDOM?.setViewport?.({ width: origWidth, height: origHeight })
    window.history.replaceState(null, '', origHash || '#')
  }
}

test('drawer swipe state machine: opens/closes sidebar and tab switcher symmetrically, respects screen edges and stricter left-open angle', () => {
  const start = (x: number, timeMs: number, activeSurface: 'none' | 'sidebar' | 'tab-switcher',
    canOpenTabSwitcher?: boolean) =>
    beginDrawerSwipe({ x, y: 300, timeMs, viewportWidth: 390, activeSurface, canOpenTabSwitcher })

  // 左右 28px 系统边缘一律拒绝
  assert.equal(start(SWIPE_EDGE_GUARD_PX - 1, 0, 'none', true), null)
  assert.equal(start(390 - SWIPE_EDGE_GUARD_PX + 1, 0, 'sidebar'), null)

  // 正文区右滑打开侧栏
  let s = start(80, 100, 'none', true)!
  assert.ok(s !== null && s.surface === 'none' && s.phase === 'pending' && s.action === null)
  s = moveDrawerSwipe(s, { x: 96, y: 302, timeMs: 140 })
  assert.equal(s.phase, 'locked')
  assert.equal(s.action, 'open-sidebar')
  s = moveDrawerSwipe(s, { x: 150, y: 306, timeMs: 210 })
  assert.equal(s.phase, 'locked')
  assert.equal(endDrawerSwipe(s, { x: 150, y: 306, timeMs: 220, hasNonCollapsedSelection: false }), 'open-sidebar')

  // 侧栏展开态左滑仅关闭侧栏，右滑取消
  let c = start(240, 500, 'sidebar')!
  assert.ok(c !== null && c.surface === 'sidebar')
  c = moveDrawerSwipe(c, { x: 220, y: 302, timeMs: 530 })
  assert.equal(c.phase, 'locked')
  assert.equal(c.action, 'close-sidebar')
  assert.equal(endDrawerSwipe(c, { x: 180, y: 304, timeMs: 620, hasNonCollapsedSelection: false }), 'close-sidebar')
  assert.equal(endDrawerSwipe(c, { x: 205, y: 304, timeMs: 620, hasNonCollapsedSelection: false }), null)
  assert.equal(moveDrawerSwipe(start(100, 700, 'sidebar')!, { x: 130, y: 300, timeMs: 730 }).phase, 'canceled')

  // 正文区左滑打开标签列表（需 canOpenTabSwitcher 且满足 1.8 轴比 + 60px 位移）
  let openTabs = start(280, 1000, 'none', true)!
  openTabs = moveDrawerSwipe(openTabs, { x: 260, y: 302, timeMs: 1030 })
  assert.equal(openTabs.phase, 'locked')
  assert.equal(openTabs.action, 'open-tab-switcher')
  assert.equal(endDrawerSwipe(openTabs, { x: 224, y: 304, timeMs: 1120, hasNonCollapsedSelection: false }), null)
  assert.equal(
    endDrawerSwipe(openTabs, { x: 215, y: 304, timeMs: 1120, hasNonCollapsedSelection: false }),
    'open-tab-switcher',
  )

  // 右手单手向上滚屏的斜左上弧线（|dx| / |dy| = 1.67 < 1.8）在首段即被拦截，防止误弹标签列表
  assert.equal(moveDrawerSwipe(start(280, 1200, 'none', true)!, { x: 260, y: 288, timeMs: 1230 }).phase, 'canceled')
  // 无打开标签时（canOpenTabSwitcher: false）正文区左滑直接取消
  assert.equal(moveDrawerSwipe(start(280, 1300, 'none', false)!, { x: 255, y: 300, timeMs: 1330 }).phase, 'canceled')

  // 标签列表展开态右滑仅关闭标签列表，左滑取消
  let closeTabs = start(100, 1500, 'tab-switcher')!
  closeTabs = moveDrawerSwipe(closeTabs, { x: 120, y: 302, timeMs: 1530 })
  assert.equal(closeTabs.phase, 'locked')
  assert.equal(closeTabs.action, 'close-tab-switcher')
  assert.equal(endDrawerSwipe(closeTabs, { x: 140, y: 302, timeMs: 1600, hasNonCollapsedSelection: false }), null)
  assert.equal(
    endDrawerSwipe(closeTabs, { x: 155, y: 302, timeMs: 1600, hasNonCollapsedSelection: false }),
    'close-tab-switcher',
  )
  assert.equal(moveDrawerSwipe(start(260, 1700, 'tab-switcher')!, { x: 230, y: 300, timeMs: 1730 }).phase, 'canceled')
})

test('drawer swipe state machine: 12px initial direction lock, long-press 220ms rejection, duration cap, and text selection guard', () => {
  // 首段先竖滑 14px，随后向右拖 120px 仍保持永久 canceled
  let v = beginDrawerSwipe({ x: 80, y: 300, timeMs: 0, viewportWidth: 390, activeSurface: 'none',
    canOpenTabSwitcher: true })!
  v = moveDrawerSwipe(v, { x: 85, y: 314, timeMs: 40 })
  assert.equal(v.phase, 'canceled')
  v = moveDrawerSwipe(v, { x: 200, y: 314, timeMs: 120 })
  assert.equal(v.phase, 'canceled')
  assert.equal(endDrawerSwipe(v, { x: 200, y: 314, timeMs: 140, hasNonCollapsedSelection: false }), null)

  // 长按选词（按住 260ms 后才开始右拖）：超 220ms 起步时限直接取消
  let lp = beginDrawerSwipe({ x: 80, y: 300, timeMs: 0, viewportWidth: 390, activeSurface: 'none' })!
  lp = moveDrawerSwipe(lp, { x: 100, y: 300, timeMs: 260 })
  assert.equal(lp.phase, 'canceled')
  assert.equal(endDrawerSwipe(lp, { x: 180, y: 300, timeMs: 360, hasNonCollapsedSelection: false }), null)

  // 松手存在非空文本选区或总时长超过 600ms 时绝不触发
  let sel = beginDrawerSwipe({ x: 80, y: 300, timeMs: 0, viewportWidth: 390, activeSurface: 'none' })!
  sel = moveDrawerSwipe(sel, { x: 100, y: 300, timeMs: 50 })
  assert.equal(sel.phase, 'locked')
  assert.equal(endDrawerSwipe(sel, { x: 170, y: 300, timeMs: 160, hasNonCollapsedSelection: true }), null)
  assert.equal(endDrawerSwipe(sel, { x: 170, y: 300, timeMs: 650, hasNonCollapsedSelection: false }), null)
})

test('DOM guards: Radix overlays block swipe (tooltips do not) and horizontal/interactive containers are unconditionally excluded', () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  try {
    assert.equal(hasBlockingOverlay(document), false)

    // Tooltip popper 不阻塞
    host.innerHTML = '<div data-radix-popper-content-wrapper=""><span role="tooltip">Tip</span></div>'
    assert.equal(hasBlockingOverlay(document), false, 'hover tooltip must not block swipe')

    // Non-tooltip Popover / Dialog / Menu / Listbox 均阻塞
    for (const html of [
      '<div role="dialog">Drawer</div>',
      '<div role="alertdialog">Confirm</div>',
      '<div role="menu">Menu</div>',
      '<div role="listbox">Select</div>',
      '<div data-radix-popper-content-wrapper=""><div>Popover</div></div>',
      '<div class="helmx-workbench-view"><div class="helmx-select-popover"><div role="listbox">Select</div></div></div>',
      '<div class="right-stage-overlay-dialog" role="dialog"><div class="helmx-workbench-view"><div role="listbox">File</div></div></div>',
    ]) {
      host.innerHTML = html
      assert.equal(hasBlockingOverlay(document), true, `overlay must block swipe: ${html}`)
    }

    // 流内工作台/面板 listbox 与 hidden/display:none/<Activity mode="hidden"> 子树均不阻塞滑动
    for (const html of [
      '<div class="helmx-workbench-view"><div class="chg-files-list" role="listbox">File</div></div>',
      '<div class="helmx-pane"><div role="listbox">In-flow list</div></div>',
      '<div hidden><div role="dialog">Hidden dialog</div></div>',
      '<div style="display: none"><div role="dialog">Display none dialog</div></div>',
      '<div hidden><div data-radix-popper-content-wrapper=""><div>Hidden popover</div></div></div>',
    ]) {
      host.innerHTML = html
      assert.equal(hasBlockingOverlay(document), false, `in-flow or hidden element must not block swipe: ${html}`)
    }

    // 移动端标签切换器仅在 allowTabSwitcher 显式放行时豁免自身，其内部菜单/确认框仍阻塞
    const tabCls = 'helmx-modal helmx-tab-switcher mobile-workspace-tab-switcher'
    host.innerHTML = `<div role="dialog" class="${tabCls}">Tabs</div>`
    assert.equal(hasBlockingOverlay(document), true, 'tab switcher blocks primary-stage gestures by default')
    assert.equal(hasBlockingOverlay(document, { allowTabSwitcher: true }), false)
    host.innerHTML = `<div role="dialog" class="${tabCls}"><div role="menu">Actions</div></div>`
    assert.equal(hasBlockingOverlay(document, { allowTabSwitcher: true }), true)
    host.innerHTML = `<div role="dialog" class="${tabCls}">Tabs</div><div role="alertdialog">Confirm</div>`
    assert.equal(hasBlockingOverlay(document, { allowTabSwitcher: true }), true)
    host.innerHTML = ''

    const shell = document.createElement('div')
    const para = document.createElement('p')
    para.textContent = 'hello'
    shell.appendChild(para)
    host.appendChild(shell)
    assert.equal(isSwipeExcludedTarget(para.firstChild, shell, VISIBLE_AUTO), false)

    // 裸 class .mermaid-body 不应在宿主硬编码排除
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
      assert.equal(isSwipeExcludedTarget(child, shell, VISIBLE_AUTO), true, `${tag} must exclude swipe`)
    }

    const customCanvas = document.createElement('div')
    shell.appendChild(customCanvas)
    assert.equal(
      isSwipeExcludedTarget(customCanvas, shell, () => ({ overflowX: 'visible', touchAction: 'none' })),
      true,
      'touch-action:none excludes swipe',
    )

    // 横向溢出滚动容器即使 scrollLeft === 0 也无条件豁免
    const setScrollMetrics = (el: HTMLElement, scrollWidth: number, clientWidth: number): void => {
      Object.defineProperty(el, 'scrollWidth', { value: scrollWidth, configurable: true })
      Object.defineProperty(el, 'clientWidth', { value: clientWidth, configurable: true })
    }
    const wideScroll = document.createElement('div')
    setScrollMetrics(wideScroll, 600, 320)
    wideScroll.scrollLeft = 0
    shell.appendChild(wideScroll)
    assert.equal(
      isSwipeExcludedTarget(wideScroll, shell, (el) =>
        el === wideScroll ? { overflowX: 'auto', touchAction: 'auto' } : VISIBLE_AUTO(),
      ),
      true,
    )

    // 纵向主滚动容器显式 overflow-x: hidden 不阻断壳层手势；内部 overflow-x: auto 局部横滑区仍豁免
    const verticalStage = document.createElement('div')
    verticalStage.className = 'timeline-scroll'
    setScrollMetrics(verticalStage, 600, 320)
    const stagePara = document.createElement('p')
    const innerTableScroll = document.createElement('div')
    innerTableScroll.className = 'msg-md-table-scroll'
    setScrollMetrics(innerTableScroll, 520, 320)
    verticalStage.append(stagePara, innerTableScroll)
    shell.appendChild(verticalStage)
    const stageStyle = (el: Element) =>
      el === verticalStage
        ? { overflowX: 'hidden', touchAction: 'auto' }
        : el === innerTableScroll
          ? { overflowX: 'auto', touchAction: 'auto' }
          : VISIBLE_AUTO()
    assert.equal(isSwipeExcludedTarget(stagePara, shell, stageStyle), false)
    assert.equal(isSwipeExcludedTarget(innerTableScroll, shell, stageStyle), true)

    // 显式逃生舱 data-swipe-ignore 与 data-swipe-allow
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

    // 选区辅助校验
    assert.equal(
      hasActiveTextSelection({ getSelection: () => ({ isCollapsed: false, toString: () => 'selected' }) as Selection }),
      true,
    )
    assert.equal(
      hasActiveTextSelection({ getSelection: () => ({ isCollapsed: true, toString: () => '' }) as Selection }),
      false,
    )
  } finally {
    host.remove()
  }
})

test('useMobileDrawerSwipe hook: handles sidebar & tab switcher swipes symmetrically and cancels on multi-touch, code blocks, or open dialogs', async () => {
  const originalWidth = window.innerWidth
  Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true })
  let sidebarOpens = 0
  let sidebarCloses = 0
  let tabOpens = 0
  let tabCloses = 0

  function Harness({
    sidebarOpen,
    tabSwitcherOpen = false,
    canOpenTabSwitcher = true,
  }: {
    sidebarOpen: boolean
    tabSwitcherOpen?: boolean
    canOpenTabSwitcher?: boolean
  }) {
    const ref = React.useRef<HTMLDivElement | null>(null)
    useMobileDrawerSwipe({
      containerRef: ref,
      enabled: true,
      sidebarOpen,
      tabSwitcherOpen,
      canOpenTabSwitcher,
      onOpenSidebar: () => { sidebarOpens += 1 },
      onCloseSidebar: () => { sidebarCloses += 1 },
      onOpenTabSwitcher: () => { tabOpens += 1 },
      onCloseTabSwitcher: () => { tabCloses += 1 },
    })
    return e(
      'div',
      { ref, className: 'test-shell' },
      e('p', { className: 'plain-text' }, 'body'),
      e('pre', { className: 'code-block' }, 'const x = 1'),
    )
  }

  try {
    await withMountedRoot(e(Harness, { sidebarOpen: false }), async ({ container, rerender }) => {
      const plain = container.querySelector('.plain-text')!
      const code = container.querySelector('.code-block')!

      // 正常正文区右滑打开侧栏、左滑打开标签列表
      swipe(plain, [[80, 300], [100, 301], [160, 302]], 100)
      assert.equal(sidebarOpens, 1)
      swipe(plain, [[280, 300], [260, 301], [205, 302]], 220)
      assert.equal(tabOpens, 1)

      // 代码块内左/右滑均放行不触发
      swipe(code, [[80, 300], [100, 300], [160, 300]], 400)
      swipe(code, [[280, 300], [260, 300], [200, 300]], 520)
      assert.equal(sidebarOpens, 1)
      assert.equal(tabOpens, 1)

      // 双指触控中途取消
      dispatchTouch(plain, 'touchstart', [{ clientX: 80, clientY: 300 }], 700)
      dispatchTouch(plain, 'touchmove', [{ clientX: 100, clientY: 300 }, { clientX: 150, clientY: 320 }], 730)
      dispatchTouch(plain, 'touchend', [{ clientX: 170, clientY: 300 }], 800)
      assert.equal(sidebarOpens, 1)

      // 存在 Radix dialog 时拦截
      const dialog = document.createElement('div')
      dialog.setAttribute('role', 'dialog')
      document.body.appendChild(dialog)
      try {
        swipe(plain, [[80, 300], [100, 300], [160, 300]], 900)
        swipe(plain, [[280, 300], [260, 300], [200, 300]], 1010)
        assert.equal(sidebarOpens, 1)
        assert.equal(tabOpens, 1)
      } finally {
        dialog.remove()
      }

      // 无标签时正文区左滑不触发打开标签列表
      await rerender(e(Harness, { sidebarOpen: false, canOpenTabSwitcher: false }))
      swipe(plain, [[280, 300], [260, 300], [200, 300]], 1200)
      assert.equal(tabOpens, 1)

      // 侧栏打开态下左滑仅关闭侧栏（绝不连带打开标签列表）
      await rerender(e(Harness, { sidebarOpen: true, canOpenTabSwitcher: true }))
      swipe(plain, [[220, 300], [200, 301], [150, 302]], 1400)
      assert.equal(sidebarCloses, 1)
      assert.equal(tabOpens, 1)

      // 标签列表打开态下右滑仅关闭标签列表（绝不连带打开侧栏）
      const tabDialog = document.createElement('div')
      tabDialog.setAttribute('role', 'dialog')
      tabDialog.className = 'helmx-modal helmx-tab-switcher mobile-workspace-tab-switcher'
      container.querySelector('.test-shell')!.appendChild(tabDialog)
      try {
        await rerender(e(Harness, { sidebarOpen: false, tabSwitcherOpen: true, canOpenTabSwitcher: true }))
        swipe(tabDialog, [[100, 300], [120, 301], [170, 302]], 1600)
        assert.equal(tabCloses, 1)
        assert.equal(sidebarOpens, 1)
      } finally {
        tabDialog.remove()
      }
    })
  } finally {
    Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true })
  }
})

test('App mobile shell: hamburger button carries the numberless attention status dot (no standalone overview button) and swipe opens/closes the drawer', async () => {
  const conv7 = makeConversation({
    id: 7,
    title: '正在跑的任务',
    status: 'working',
    stateChangeSeq: 1,
    completionSeq: 1,
    createdAt: 1000,
    updatedAt: 1000,
  })
  await withMobileApp({ conversations: [conv7] }, async ({ container }) => {
    await waitForCondition(() => container.querySelector('.mobile-nav-dot') !== null)
    const shell = container.querySelector<HTMLElement>('.helmx-shell')!
    assert.ok(shell !== null && !shell.classList.contains('mq-overview-on'))
    assert.ok(container.querySelector('.mobile-quick-overview-btn') === null)
    assert.ok(container.querySelector('.overview-count-badge') === null)

    const toggleBtn = container.querySelector<HTMLButtonElement>('.mobile-nav-toggle')!
    const dot = toggleBtn.querySelector<HTMLElement>(
      '.helmx-status-light.helmx-status-light-sm.mobile-nav-dot[data-tone="working"]',
    )
    assert.ok(dot !== null && dot.textContent === '' && dot.getAttribute('aria-hidden') === 'true')
    assert.ok(toggleBtn.getAttribute('aria-label')?.includes('1') === true)

    // 非边缘右滑打开侧栏抽屉
    const stage = container.querySelector<HTMLElement>('.helmx-main-stage')!
    await act(async () => swipe(stage, [[80, 320], [100, 321], [165, 322]], 100))
    assert.ok(shell.classList.contains('sidebar-open'))
    const sidebar = container.querySelector<HTMLElement>('.helmx-sidebar')!
    const closeBtn = sidebar.querySelector<HTMLButtonElement>('.mobile-sidebar-close')!
    assert.ok(sidebar !== null && closeBtn !== null)
    assert.ok(document.activeElement === sidebar && document.activeElement !== closeBtn)
    assert.ok(document.body.querySelector('.helmx-tooltip-content') === null)

    // 抽屉打开时左滑仅关闭侧栏，绝不串台弹出标签列表
    await act(async () => swipe(shell, [[220, 320], [198, 321], [145, 322]], 400))
    assert.ok(!shell.classList.contains('sidebar-open'))
    assert.ok(shell.querySelector('.mobile-workspace-tab-switcher') === null)
    assert.ok(document.activeElement === toggleBtn)

    // 正文区左滑打开移动端标签列表，右滑单手关闭且不串台打开侧栏
    await act(async () => swipe(stage, [[280, 320], [258, 321], [200, 322]], 700))
    const tabSwitcher = shell.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.ok(tabSwitcher !== null && !shell.classList.contains('sidebar-open'))
    assert.equal(hasBlockingOverlay(document, { allowTabSwitcher: true }), false)

    await act(async () => swipe(tabSwitcher, [[100, 320], [122, 321], [175, 322]], 900))
    await flushMacrotask(0)
    assert.ok(shell.querySelector('.mobile-workspace-tab-switcher') === null)
    assert.ok(!shell.classList.contains('sidebar-open'))
    assert.ok(document.activeElement === stage)

    // 底栏可见时不重复渲染顶栏 [N]；点击底栏「标签页」打开后通过 Escape 关闭归还焦点至「标签页」按钮
    assert.ok(container.querySelector('.mobile-workspace-tab-btn') === null)
    const navTabsBtn = container.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-tabs"]')!
    assert.ok(navTabsBtn !== null)
    navTabsBtn.focus()
    await actClick(navTabsBtn)
    const openedByClick = shell.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.ok(openedByClick !== null)
    await actKey(openedByClick, 'Escape')
    await flushMacrotask(0)
    assert.ok(shell.querySelector('.mobile-workspace-tab-switcher') === null)
    assert.ok(document.activeElement === navTabsBtn)

    // 软键盘弹出隐藏底栏时保留原顶栏 [N] 入口，点击打开后 Escape 归还焦点至顶栏 [N]
    try {
      await act(async () => {
        document.documentElement.setAttribute('data-helmx-keyboard-open', 'true')
      })
      await waitForCondition(() => container.querySelector('.mobile-workspace-tab-btn') !== null)
      const tabBtn = container.querySelector<HTMLButtonElement>('.mobile-workspace-tab-btn')!
      tabBtn.focus()
      await actClick(tabBtn)
      const openedFromTopbar = shell.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
      assert.ok(openedFromTopbar !== null)
      await actKey(openedFromTopbar, 'Escape')
      await flushMacrotask(0)
      assert.ok(shell.querySelector('.mobile-workspace-tab-switcher') === null)
      assert.ok(document.activeElement === tabBtn)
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
    const getSidebar = (): HTMLElement => container.querySelector<HTMLElement>('.helmx-sidebar')!
    let sidebar = getSidebar()
    const main = container.querySelector<HTMLElement>('main.helmx-main-stage')!

    // 1. Closed mobile drawer: inert + aria-hidden (non-dialog)
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(toggleBtn.getAttribute('aria-controls'), sidebar.id)
    assert.equal(sidebar.getAttribute('aria-hidden'), 'true')
    assert.ok(sidebar.hasAttribute('inert'))
    assert.equal(sidebar.getAttribute('role'), null)
    assert.equal(main.hasAttribute('inert'), false)

    // 2. Open mobile drawer via toggle click -> focus moves inside sidebar, main becomes inert, dialog semantics active
    toggleBtn.focus()
    await actClick(toggleBtn)
    sidebar = getSidebar()
    assert.ok(shell.contains(sidebar) && shell.classList.contains('sidebar-open'))
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')
    assert.equal(sidebar.getAttribute('role'), 'dialog')
    assert.equal(sidebar.getAttribute('aria-modal'), 'true')
    assert.equal(sidebar.getAttribute('aria-hidden'), null)
    assert.equal(sidebar.hasAttribute('inert'), false)
    assert.ok(main.hasAttribute('inert') && main.getAttribute('aria-hidden') === 'true')
    assert.equal(hasBlockingOverlay(document), false)
    const closeBtn = sidebar.querySelector<HTMLButtonElement>('.mobile-sidebar-close')!
    assert.ok(closeBtn !== null && document.activeElement === sidebar && document.activeElement !== closeBtn)
    assert.ok(document.body.querySelector('.helmx-tooltip-content') === null)
    assert.equal(closeBtn.getAttribute('title'), closeBtn.getAttribute('aria-label'))
    await act(async () => closeBtn.focus())
    assert.ok(document.body.querySelector('.helmx-tooltip-content') === null)
    await act(async () => sidebar.focus())

    // 3. Tab trap cycles focus inside the open mobile drawer
    const visibleButtons = (rootEl: HTMLElement): HTMLElement[] =>
      Array.from(rootEl.querySelectorAll<HTMLElement>('button:not([disabled])')).filter((el) => {
        const s = getComputedStyle(el)
        return s.display !== 'none' && s.visibility !== 'hidden'
      })
    const focusables = visibleButtons(sidebar)
    assert.ok(focusables.length >= 2)
    const first = focusables[0]!
    const last = focusables[focusables.length - 1]!

    const sendTab = async (target: HTMLElement, shiftKey = false): Promise<KeyboardEvent> => {
      const ev = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })
      await act(async () => target.dispatchEvent(ev))
      return ev
    }
    assert.equal((await sendTab(sidebar)).defaultPrevented, true)
    assert.ok(document.activeElement === first)

    await act(async () => sidebar.focus())
    assert.equal((await sendTab(sidebar, true)).defaultPrevented, true)
    assert.ok(document.activeElement === last)

    await act(async () => last.focus())
    assert.equal((await sendTab(last)).defaultPrevented, true)
    assert.ok(document.activeElement === first)

    await act(async () => first.focus())
    assert.equal((await sendTab(first, true)).defaultPrevented, true)
    assert.ok(document.activeElement === last)

    // 4. Escape closes the drawer via Radix DismissableLayer (and restores focus to toggleBtn)
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    await act(async () => last.dispatchEvent(esc))
    sidebar = getSidebar()
    assert.equal(esc.defaultPrevented, true)
    assert.ok(!shell.classList.contains('sidebar-open'))
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
    assert.ok(sidebar.hasAttribute('inert') && sidebar.getAttribute('aria-hidden') === 'true')
    assert.equal(main.hasAttribute('inert'), false)
    assert.equal(main.getAttribute('aria-hidden'), null)
    assert.ok(document.activeElement === toggleBtn)

    // 5. Reopen and close via .mobile-sidebar-close button -> also restores focus to toggleBtn
    await actClick(toggleBtn)
    sidebar = getSidebar()
    assert.ok(document.activeElement === sidebar && document.body.querySelector('.helmx-tooltip-content') === null)
    await actClick(sidebar.querySelector<HTMLButtonElement>('.mobile-sidebar-close')!)
    assert.ok(!shell.classList.contains('sidebar-open') && document.activeElement === toggleBtn)

    // 6. Stale deferred FocusScope onCloseAutoFocus must not steal focus after immediate reopen
    act(() => toggleBtn.click())
    act(() => {
      getSidebar().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.ok(!shell.classList.contains('sidebar-open') && document.activeElement === toggleBtn)
    act(() => toggleBtn.click())
    sidebar = getSidebar()
    assert.ok(shell.classList.contains('sidebar-open') && document.activeElement === sidebar)
    let toggleFocusEvents = 0
    const onFocus = (): void => { toggleFocusEvents += 1 }
    toggleBtn.addEventListener('focus', onFocus)
    await flushMacrotask(0)
    toggleBtn.removeEventListener('focus', onFocus)
    assert.equal(toggleFocusEvents, 0)
    assert.ok(document.activeElement === sidebar)

    // 7. Real Radix FocusScope Tab cycling inside sidebar, then overlay dismissal restores focus
    const backdrop = container.querySelector<HTMLElement>('.sidebar-backdrop')!
    assert.ok(backdrop !== null)
    await flushMacrotask(0)
    await actKey(sidebar, 'Tab')
    assert.ok(document.activeElement === visibleButtons(sidebar)[0])
    await act(async () => {
      backdrop.dispatchEvent(new PointerEvent('pointerdown',
        { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }))
    })
    assert.ok(shell.classList.contains('sidebar-open'))
    await actClick(backdrop)
    sidebar = getSidebar()
    assert.ok(!shell.classList.contains('sidebar-open') && sidebar.hasAttribute('inert'))
    assert.equal(main.hasAttribute('inert'), false)
    assert.ok(document.activeElement === toggleBtn)
  })
})

test('mobile coarse viewport (390x800): passive standby skips focus while all New Topic entries focus standby textarea cleanly', async () => {
  const conv1 = makeConversation({ id: 1, title: 'Mobile Conv', updatedAt: 500 })
  const standbyTa = (container: HTMLElement, agent: string): HTMLElement | null =>
    container.querySelector<HTMLElement>(
      `.agent-standby-pane[data-agent="${agent}"] [data-composer-draft-managed="true"]`)
  const openMenuAndPick = async (trigger: HTMLElement, label: string): Promise<void> => {
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some((el) => el.textContent?.includes(label)),
    )
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.includes(label),
    )!
    assert.ok(item !== undefined)
    await actClick(item)
  }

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
      await act(async () => {
        await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
      })
      await flushMacrotask(0)

      const shell = container.querySelector<HTMLElement>('.helmx-shell')!
      const toggleBtn = container.querySelector<HTMLButtonElement>('.mobile-nav-toggle')!
      const main = container.querySelector<HTMLElement>('main.helmx-main-stage')!
      const initialTa = standbyTa(container, 'assistant')!
      assert.ok(initialTa !== null && document.activeElement !== initialTa)

      // 1. Mobile sidebar drawer -> multi-profile New Topic (Coder) closes drawer and focuses standby textarea
      await actClick(toggleBtn)
      assert.ok(shell.classList.contains('sidebar-open'))
      await openMenuAndPick(container.querySelector<HTMLButtonElement>('button.sidebar-new-topic-btn')!, 'Coder')
      await waitForCondition(() => {
        const ta = standbyTa(container, 'coder')
        return !shell.classList.contains('sidebar-open') && ta !== null && document.activeElement === ta
      })
      assert.equal(main.hasAttribute('inert'), false)
      const coderTa = standbyTa(container, 'coder')!
      assert.ok(document.activeElement === coderTa && document.activeElement !== toggleBtn)

      // 2. Re-open mobile drawer while already on #/a/coder -> re-select Coder -> still closes & focuses
      coderTa.blur()
      await actClick(toggleBtn)
      assert.ok(shell.classList.contains('sidebar-open'))
      await openMenuAndPick(container.querySelector<HTMLButtonElement>('button.sidebar-new-topic-btn')!, 'Coder')
      await waitForCondition(() => {
        const ta = standbyTa(container, 'coder')
        return !shell.classList.contains('sidebar-open') && ta !== null && document.activeElement === ta
      })
      assert.ok(document.activeElement === standbyTa(container, 'coder'))

      // 3. Overview New Topic dropdown on mobile -> Assistant standby focuses
      window.history.replaceState(null, '', '#/overview')
      await act(async () => window.dispatchEvent(new HashChangeEvent('hashchange')))
      await waitForCondition(() => container.querySelector('button.overview-newtopic-btn') !== null)
      await openMenuAndPick(container.querySelector<HTMLButtonElement>('button.overview-newtopic-btn')!, 'Assistant')
      await waitForCondition(() => {
        const ta = standbyTa(container, 'assistant')
        return ta !== null && document.activeElement === ta
      })
      assert.ok(document.activeElement === standbyTa(container, 'assistant'))

      // 4. Conversation topbar New Topic button -> standby focuses on mobile
      window.history.replaceState(null, '', '#/c/1')
      await act(async () => window.dispatchEvent(new HashChangeEvent('hashchange')))
      const newTopicSel =
        '.conversation-topbar button[aria-label="New topic"], .conversation-topbar button[aria-label="新话题"]'
      await waitForCondition(() => container.querySelector(newTopicSel) !== null)
      await actClick(container.querySelector<HTMLButtonElement>(newTopicSel)!)
      await waitForCondition(() => {
        const ta = standbyTa(container, 'assistant')
        return ta !== null && document.activeElement === ta
      })
      assert.ok(document.activeElement === standbyTa(container, 'assistant'))

      // 5. Command Palette on mobile -> selecting Open agent: Coder with Enter focuses standby textarea
      await actKey(window, 'k', { code: 'KeyK', ctrlKey: true })
      await waitForCondition(
        () =>
          document.querySelector('.palette-modal') !== null &&
          [...document.querySelectorAll<HTMLButtonElement>('.palette-listbox [data-idx].nav-item')].some((o) =>
            o.textContent?.includes('Open agent: Coder'),
          ),
      )
      const modal = document.querySelector<HTMLElement>('.palette-modal')!
      const allOpts = [...document.querySelectorAll<HTMLButtonElement>('.palette-listbox [role="option"][data-idx]')]
      const coderOptIdx = allOpts.findIndex((o) => o.textContent?.includes('Open agent: Coder'))
      assert.ok(coderOptIdx >= 0)
      for (let i = 0; i < coderOptIdx; i++) await actKey(modal, 'ArrowDown')
      await actKey(modal, 'Enter')
      await waitForCondition(() => {
        const ta = standbyTa(container, 'coder')
        return ta !== null && document.activeElement === ta
      })
      assert.ok(document.activeElement === standbyTa(container, 'coder'))

      // 6. Escape dismissal of mobile drawer still restores focus to hamburger button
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
    applyDocumentTheme('dark')
    assert.equal(document.documentElement.dataset.theme, 'dark')
    assert.equal(themeMetaLight.getAttribute('content'), THEME_COLOR_DARK)
    assert.equal(themeMetaDark.getAttribute('content'), THEME_COLOR_DARK)
    applyDocumentTheme('light')
    assert.equal(document.documentElement.dataset.theme, 'light')
    assert.equal(themeMetaLight.getAttribute('content'), THEME_COLOR_LIGHT)
    assert.equal(themeMetaDark.getAttribute('content'), THEME_COLOR_LIGHT)

    await withMobileApp(
      {
        width: 760,
        height: 900,
        bootId: 'tablet-test',
        matchMedia: (q) => q === '(max-width: 860px)',
        withModels: true,
        appProps: { connectionBannerDelayMs: 60_000 },
      },
      async ({ container }) => {
        await waitForCondition(
          () =>
            container.querySelector('.helmx-shell') !== null &&
            container.querySelector('[data-composer-draft-managed="true"]') !== null,
        )
        const shell = container.querySelector<HTMLElement>('.helmx-shell')!
        const ta = container.querySelector<HTMLElement>('[data-composer-draft-managed="true"]')!
        assert.equal(ta.getAttribute('enterkeyhint'), 'send')

        // 760px still sits inside (max-width: 860px) drawer viewport, so swipe opens the drawer
        const now = performance.now()
        const mkTouch = (clientX: number, clientY: number) =>
          ({ identifier: 1, clientX, clientY, target: shell }) as unknown as Touch
        await act(async () => {
          shell.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [mkTouch(80, 220)] }))
        })
        await flushMacrotask(10)
        await act(async () => {
          shell.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [mkTouch(110, 222)] }))
          shell.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [mkTouch(190, 224)] }))
          shell.dispatchEvent(new TouchEvent('touchend', { bubbles: true, changedTouches: [mkTouch(190, 224)] }))
        })
        assert.ok(performance.now() - now < 600)
        assert.ok(shell.classList.contains('sidebar-open'))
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
  const conv7 = makeConversation({
    id: 7,
    title: '正在跑的任务',
    status: 'working',
    stateChangeSeq: 1,
    completionSeq: 1,
    createdAt: 1000,
    updatedAt: 1000,
  })
  const conv8 = makeConversation({
    id: 8,
    title: '已完成未读任务',
    status: 'done',
    stateChangeSeq: 2,
    completionSeq: 2,
    unread: true,
    createdAt: 2000,
    updatedAt: 2000,
  })
  let pushEvent: ((chunk: Uint8Array) => void) | null = null

  await withMobileApp(
    {
      hash: '#/c/7',
      bootId: 'test-boot-dot',
      conversations: [conv7, conv8],
      appProps: { connectionBannerDelayMs: 60_000 },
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
      assert.ok(toggleBtn.getAttribute('aria-label')?.includes('unread') === true)
      assert.ok(toggleBtn.getAttribute('aria-label')?.includes('running') === false)

      // Remove unread_done #8 via SSE conversation.deleted; only viewed working #7 remains
      await act(async () => {
        pushEvent?.(
          encoder.encode(
            `event: conversation.deleted\ndata: ${JSON.stringify(
              { seq: 2, event: { type: 'conversation.deleted', conversationId: 8 } },
            )}\n\n`,
          ),
        )
      })
      await waitForCondition(() => container.querySelector('.mobile-nav-dot') === null)
      assert.ok(toggleBtn.querySelector('.mobile-nav-dot') === null)

      // Navigating away from #/c/7 to standby #/a/assistant surfaces the running blue dot
      window.history.replaceState(null, '', '#/a/assistant')
      await act(async () => window.dispatchEvent(new HashChangeEvent('hashchange')))
      await waitForCondition(() => container.querySelector('.mobile-nav-dot[data-tone="working"]') !== null)
      assert.ok(toggleBtn.querySelector('.helmx-status-light.mobile-nav-dot[data-tone="working"]') !== null)
    },
  )
})

test('mobile sidebar drawer: Undo toast stays inside Radix modal FocusScope without aria-hidden, supports Tab/Enter/Escape priority, swipe guard, and survives drawer close/reopen without remount', async () => {
  let seq = 1
  let currentConv = makeConversation({
    id: 7,
    title: '待归档会话',
    status: 'done',
    tags: [],
    stateChangeSeq: 1,
    completionSeq: 1,
    createdAt: 1000,
    updatedAt: 1000,
  })
  const patchPayloads: Array<{ tags?: string[]; expectedStateSeq?: number }> = []
  let pushEvent: ((chunk: Uint8Array) => void) | null = null

  const assertNoHiddenAncestor = (el: HTMLElement): void => {
    let cur: HTMLElement | null = el
    while (cur !== null && cur !== document.body) {
      assert.equal(cur.getAttribute('aria-hidden'), null, `ancestor ${cur.className || cur.tagName} must not be aria-hidden`)
      assert.equal(cur.getAttribute('data-aria-hidden'), null, `ancestor ${cur.className || cur.tagName} must not have data-aria-hidden`)
      assert.equal(cur.hasAttribute('inert'), false, `ancestor ${cur.className || cur.tagName} must not be inert`)
      cur = cur.parentElement
    }
  }

  const triggerRowArchive = async (sidebar: HTMLElement): Promise<void> => {
    await waitForCondition(() => sidebar.querySelector<HTMLButtonElement>('.nav-item-row-actions button') !== null)
    const moreBtn = sidebar.querySelector<HTMLButtonElement>('.nav-item-row-actions button')!
    assert.ok(moreBtn !== null, 'row more actions button must exist')
    await act(async () => {
      moreBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some((item) =>
        /Archive|归档/i.test(item.textContent ?? ''),
      ),
    )
    const archiveItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) =>
      /Archive|归档/i.test(item.textContent ?? ''),
    )!
    await actClick(archiveItem)
    await waitForCondition(() => document.querySelector('[data-helmx-toast-overlay] .toast-custom-action-btn') !== null)
  }

  await withMobileApp(
    {
      bootId: 'test-mobile-drawer-toast',
      conversations: [currentConv],
      appProps: { connectionBannerDelayMs: 60_000 },
      onSseSend: (send) => { pushEvent = send },
      extraRoutes: [
        {
          match: /^\/api\/conversations\/7(?:\?|$)/,
          method: 'PATCH',
          respond: ({ init }: RecordedFetchCall) => {
            const body = JSON.parse(String(init?.body ?? '{}')) as { tags?: string[]; expectedStateSeq?: number }
            patchPayloads.push(body)
            seq += 1
            currentConv = {
              ...currentConv,
              tags: Array.isArray(body.tags) ? body.tags : currentConv.tags,
              stateChangeSeq: seq,
              updatedAt: 1000 + seq * 100,
            }
            pushEvent?.(
              encoder.encode(
                `event: conversation.upsert\ndata: ${JSON.stringify(
                  { seq, event: { type: 'conversation.upsert', conversation: currentConv } },
                )}\n\n`,
              ),
            )
            return currentConv
          },
        },
      ],
    },
    async ({ container }) => {
      await waitForCondition(() => container.querySelector('.helmx-shell') !== null)
      const shell = container.querySelector<HTMLElement>('.helmx-shell')!
      const main = container.querySelector<HTMLElement>('main.helmx-main-stage')!
      const toggleBtn = container.querySelector<HTMLButtonElement>('.mobile-nav-toggle')!
      const getSidebar = (): HTMLElement => container.querySelector<HTMLElement>('.helmx-sidebar')!

      // 1. Open mobile drawer -> archive conversation -> Undo toast mounts inside modal FocusScope with zero aria-hidden
      await actClick(toggleBtn)
      let sidebar = getSidebar()
      assert.equal(sidebar.getAttribute('role'), 'dialog')
      assert.equal(sidebar.getAttribute('aria-modal'), 'true')
      assert.ok(main.hasAttribute('inert') && main.getAttribute('aria-hidden') === 'true')

      await triggerRowArchive(sidebar)
      assert.equal(document.querySelectorAll('[data-helmx-toast-overlay]').length, 1)
      const toastOverlay = container.querySelector<HTMLElement>('[data-helmx-toast-overlay]')!
      const toastItem = toastOverlay.querySelector<HTMLElement>('.toast-item')!
      const undoBtn = toastOverlay.querySelector<HTMLButtonElement>('.toast-custom-action-btn')!
      const toastCloseBtn = toastOverlay.querySelector<HTMLButtonElement>('.toast-close-btn')!
      assert.ok(sidebar.contains(toastOverlay))
      assertNoHiddenAncestor(toastOverlay)
      assert.equal(toastItem.getAttribute('data-swipe-ignore'), 'true')
      assert.equal(document.body.style.pointerEvents, 'none')
      assert.equal(sidebar.style.pointerEvents, 'auto')
      assert.ok(main.hasAttribute('inert') && main.getAttribute('aria-hidden') === 'true')

      // 2. Swiping left on the toast card must not dismiss the mobile drawer
      await act(async () => swipe(toastItem, [[240, 80], [210, 81], [140, 82]], 200))
      assert.ok(shell.classList.contains('sidebar-open'))

      // 3. FocusScope keeps focus on Undo button and Tab cycles cleanly between drawer and toast buttons without escaping to main
      await act(async () => { undoBtn.focus() })
      assert.ok(document.activeElement === undoBtn)
      const focusableButtons = Array.from(sidebar.querySelectorAll<HTMLElement>('button:not([disabled])')).filter((el) => {
        if (el.tabIndex < 0) return false
        const s = getComputedStyle(el)
        return s.display !== 'none' && s.visibility !== 'hidden'
      })
      const firstBtn = focusableButtons[0]!
      const lastBtn = focusableButtons[focusableButtons.length - 1]!
      assert.ok(lastBtn === toastCloseBtn)
      await act(async () => { toastCloseBtn.focus() })
      const wrapForward = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
      await act(async () => { toastCloseBtn.dispatchEvent(wrapForward) })
      assert.equal(wrapForward.defaultPrevented, true)
      assert.ok(document.activeElement === firstBtn)
      const wrapBack = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
      await act(async () => { firstBtn.dispatchEvent(wrapBack) })
      assert.equal(wrapBack.defaultPrevented, true)
      assert.ok(document.activeElement === toastCloseBtn)

      // 4. Triggering Undo restores tags, replaces Undo action toast with confirmation notice, and keeps mobile drawer open
      await act(async () => { undoBtn.focus() })
      await actClick(undoBtn)
      await waitForCondition(() =>
        patchPayloads.length === 2 &&
        document.querySelector('[data-helmx-toast-overlay] .toast-custom-action-btn') === null,
      )
      assert.ok(shell.classList.contains('sidebar-open'))
      assert.deepEqual(patchPayloads[1]?.tags, [])
      assert.ok(main.hasAttribute('inert') && main.getAttribute('aria-hidden') === 'true')
      // Dismiss the post-undo confirmation toast cleanly before Step 5
      const postUndoCloseBtn = container.querySelector<HTMLButtonElement>('[data-helmx-toast-overlay] .toast-close-btn')
      if (postUndoCloseBtn !== null) {
        await actClick(postUndoCloseBtn)
        await waitForCondition(() => document.querySelector('[data-helmx-toast-overlay]') === null)
      }

      // 5. Escape priority: focused toast dismisses first without closing the drawer; second Escape closes drawer
      await triggerRowArchive(sidebar)
      const secondUndoBtn = container.querySelector<HTMLButtonElement>('[data-helmx-toast-overlay] .toast-custom-action-btn')!
      await act(async () => { secondUndoBtn.focus() })
      assert.ok(document.activeElement === secondUndoBtn)
      const escToast = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      await act(async () => { secondUndoBtn.dispatchEvent(escToast) })
      assert.equal(escToast.defaultPrevented, true)
      await waitForCondition(() => document.querySelector('[data-helmx-toast-overlay]') === null)
      assert.ok(shell.classList.contains('sidebar-open'))
      assert.ok(document.activeElement === sidebar)

      // Restore #7 so we can archive again for close/reopen persistence verification
      patchPayloads.length = 0
      seq += 1
      currentConv = { ...currentConv, tags: [], stateChangeSeq: seq, updatedAt: 1000 + seq * 100 }
      await act(async () => {
        pushEvent?.(
          encoder.encode(
            `event: conversation.upsert\ndata: ${JSON.stringify(
              { seq, event: { type: 'conversation.upsert', conversation: currentConv } },
            )}\n\n`,
          ),
        )
      })
      await waitForCondition(() => sidebar.querySelector('.nav-item-row-actions button') !== null)

      // 6. Drawer backdrop close + reopen preserves exact same Toast DOM node (no remount, no duplicate) and Undo still works
      await triggerRowArchive(sidebar)
      const persistedOverlay = container.querySelector<HTMLElement>('[data-helmx-toast-overlay]')!
      const persistedItem = persistedOverlay.querySelector<HTMLElement>('.toast-item')!
      const backdrop = container.querySelector<HTMLElement>('.sidebar-backdrop')!
      await act(async () => {
        backdrop.dispatchEvent(new PointerEvent('pointerdown',
          { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }))
      })
      await actClick(backdrop)
      assert.ok(!shell.classList.contains('sidebar-open'))
      assert.ok(document.activeElement === toggleBtn)
      assert.equal(document.querySelectorAll('[data-helmx-toast-overlay]').length, 1)
      assert.ok(persistedOverlay.isConnected && container.querySelector('[data-helmx-toast-overlay]') === persistedOverlay)
      assert.ok(persistedItem.isConnected && container.querySelector('.toast-item') === persistedItem)
      assert.ok(shell.contains(persistedOverlay))
      assertNoHiddenAncestor(persistedOverlay)

      await actClick(toggleBtn)
      sidebar = getSidebar()
      assert.ok(shell.classList.contains('sidebar-open'))
      assert.equal(document.querySelectorAll('[data-helmx-toast-overlay]').length, 1)
      assert.ok(container.querySelector('[data-helmx-toast-overlay]') === persistedOverlay)
      assert.ok(container.querySelector('.toast-item') === persistedItem)
      assert.ok(sidebar.contains(persistedOverlay))
      assertNoHiddenAncestor(persistedOverlay)

      const persistedUndoBtn = persistedItem.querySelector<HTMLButtonElement>('.toast-custom-action-btn')!
      await actClick(persistedUndoBtn)
      await waitForCondition(() =>
        patchPayloads.length === 2 &&
        document.querySelector('[data-helmx-toast-overlay] .toast-custom-action-btn') === null,
      )
      assert.deepEqual(patchPayloads[1]?.tags, [])

      // 7. Escape on drawer (outside toast) closes drawer and restores focus to hamburger toggle
      await act(async () => { sidebar.focus() })
      const escDrawer = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      await act(async () => { sidebar.dispatchEvent(escDrawer) })
      assert.equal(escDrawer.defaultPrevented, true)
      assert.ok(!shell.classList.contains('sidebar-open'))
      assert.ok(document.activeElement === toggleBtn)
    },
  )
})
