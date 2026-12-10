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
import type { Root } from 'react-dom/client'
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
import { flushMacrotask, waitForCondition } from './helpers/dom-harness.js'
import { hangingEventStream } from './helpers/sse-stream.js'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React
const { createRoot } = await import('react-dom/client')
const { useMobileDrawerSwipe } = await import('../src/shell/use-mobile-drawer-swipe.js')
const { App } = await import('../src/App.js')
const { applyDocumentTheme, THEME_COLOR_DARK, THEME_COLOR_LIGHT } = await import('../src/lib/theme-preferences.js')

const e = React.createElement

test('drawer swipe state machine: opens/closes sidebar and tab switcher symmetrically, respects screen edges and stricter left-open angle', () => {
  // 左右 28px 系统边缘一律拒绝
  assert.equal(beginDrawerSwipe({ x: SWIPE_EDGE_GUARD_PX - 1, y: 300, timeMs: 0, viewportWidth: 390, activeSurface: 'none', canOpenTabSwitcher: true }), null)
  assert.equal(beginDrawerSwipe({ x: 390 - SWIPE_EDGE_GUARD_PX + 1, y: 300, timeMs: 0, viewportWidth: 390, activeSurface: 'sidebar' }), null)

  // 正文区右滑打开侧栏
  let s = beginDrawerSwipe({ x: 80, y: 300, timeMs: 100, viewportWidth: 390, activeSurface: 'none', canOpenTabSwitcher: true })!
  assert.ok(s !== null && s.surface === 'none' && s.phase === 'pending' && s.action === null)
  s = moveDrawerSwipe(s, { x: 96, y: 302, timeMs: 140 })
  assert.equal(s.phase, 'locked')
  assert.equal(s.action, 'open-sidebar')
  s = moveDrawerSwipe(s, { x: 150, y: 306, timeMs: 210 })
  assert.equal(s.phase, 'locked')
  assert.equal(endDrawerSwipe(s, { x: 150, y: 306, timeMs: 220, hasNonCollapsedSelection: false }), 'open-sidebar')

  // 侧栏展开态左滑仅关闭侧栏，右滑取消
  let c = beginDrawerSwipe({ x: 240, y: 260, timeMs: 500, viewportWidth: 390, activeSurface: 'sidebar' })!
  assert.ok(c !== null && c.surface === 'sidebar')
  c = moveDrawerSwipe(c, { x: 220, y: 262, timeMs: 530 })
  assert.equal(c.phase, 'locked')
  assert.equal(c.action, 'close-sidebar')
  assert.equal(endDrawerSwipe(c, { x: 180, y: 264, timeMs: 620, hasNonCollapsedSelection: false }), 'close-sidebar')
  // 位移不足不触发
  assert.equal(endDrawerSwipe(c, { x: 205, y: 264, timeMs: 620, hasNonCollapsedSelection: false }), null)
  let sidebarRight = beginDrawerSwipe({ x: 100, y: 260, timeMs: 700, viewportWidth: 390, activeSurface: 'sidebar' })!
  sidebarRight = moveDrawerSwipe(sidebarRight, { x: 130, y: 260, timeMs: 730 })
  assert.equal(sidebarRight.phase, 'canceled')

  // 正文区左滑打开标签列表（需 canOpenTabSwitcher 且满足 1.8 轴比 + 60px 位移）
  let openTabs = beginDrawerSwipe({ x: 280, y: 320, timeMs: 1000, viewportWidth: 390, activeSurface: 'none', canOpenTabSwitcher: true })!
  openTabs = moveDrawerSwipe(openTabs, { x: 260, y: 322, timeMs: 1030 })
  assert.equal(openTabs.phase, 'locked')
  assert.equal(openTabs.action, 'open-tab-switcher')
  // 位移 56px 不足 60px 门槛
  assert.equal(endDrawerSwipe(openTabs, { x: 224, y: 324, timeMs: 1120, hasNonCollapsedSelection: false }), null)
  // 位移 >= 60px 触发打开标签列表
  assert.equal(endDrawerSwipe(openTabs, { x: 215, y: 324, timeMs: 1120, hasNonCollapsedSelection: false }), 'open-tab-switcher')

  // 右手单手向上滚屏的斜左上弧线（|dx| / |dy| = 1.67 < 1.8）在首段即被拦截，防止误弹标签列表
  let diagonalLeft = beginDrawerSwipe({ x: 280, y: 320, timeMs: 1200, viewportWidth: 390, activeSurface: 'none', canOpenTabSwitcher: true })!
  diagonalLeft = moveDrawerSwipe(diagonalLeft, { x: 260, y: 308, timeMs: 1230 })
  assert.equal(diagonalLeft.phase, 'canceled')

  // 无打开标签时（canOpenTabSwitcher: false）正文区左滑直接取消
  let noTabsLeft = beginDrawerSwipe({ x: 280, y: 320, timeMs: 1300, viewportWidth: 390, activeSurface: 'none', canOpenTabSwitcher: false })!
  noTabsLeft = moveDrawerSwipe(noTabsLeft, { x: 255, y: 320, timeMs: 1330 })
  assert.equal(noTabsLeft.phase, 'canceled')

  // 标签列表展开态右滑仅关闭标签列表，左滑取消
  let closeTabs = beginDrawerSwipe({ x: 100, y: 320, timeMs: 1500, viewportWidth: 390, activeSurface: 'tab-switcher' })!
  closeTabs = moveDrawerSwipe(closeTabs, { x: 120, y: 322, timeMs: 1530 })
  assert.equal(closeTabs.phase, 'locked')
  assert.equal(closeTabs.action, 'close-tab-switcher')
  assert.equal(endDrawerSwipe(closeTabs, { x: 140, y: 322, timeMs: 1600, hasNonCollapsedSelection: false }), null)
  assert.equal(endDrawerSwipe(closeTabs, { x: 155, y: 322, timeMs: 1600, hasNonCollapsedSelection: false }), 'close-tab-switcher')
  let tabsLeft = beginDrawerSwipe({ x: 260, y: 320, timeMs: 1700, viewportWidth: 390, activeSurface: 'tab-switcher' })!
  tabsLeft = moveDrawerSwipe(tabsLeft, { x: 230, y: 320, timeMs: 1730 })
  assert.equal(tabsLeft.phase, 'canceled')
})

test('drawer swipe state machine: 12px initial direction lock, long-press 220ms rejection, duration cap, and text selection guard', () => {
  // 首段先竖滑 14px，随后向右拖 120px 仍保持永久 canceled
  let verticalFirst = beginDrawerSwipe({ x: 80, y: 300, timeMs: 0, viewportWidth: 390, activeSurface: 'none', canOpenTabSwitcher: true })!
  verticalFirst = moveDrawerSwipe(verticalFirst, { x: 85, y: 314, timeMs: 40 })
  assert.equal(verticalFirst.phase, 'canceled')
  verticalFirst = moveDrawerSwipe(verticalFirst, { x: 200, y: 314, timeMs: 120 })
  assert.equal(verticalFirst.phase, 'canceled')
  assert.equal(endDrawerSwipe(verticalFirst, { x: 200, y: 314, timeMs: 140, hasNonCollapsedSelection: false }), null)

  // 长按选词（按住 260ms 后才开始右拖）：超 220ms 起步时限直接取消
  let longPressDrag = beginDrawerSwipe({ x: 80, y: 300, timeMs: 0, viewportWidth: 390, activeSurface: 'none' })!
  longPressDrag = moveDrawerSwipe(longPressDrag, { x: 100, y: 300, timeMs: 260 })
  assert.equal(longPressDrag.phase, 'canceled')
  assert.equal(endDrawerSwipe(longPressDrag, { x: 180, y: 300, timeMs: 360, hasNonCollapsedSelection: false }), null)

  // 松手存在非空文本选区时绝不触发
  let selected = beginDrawerSwipe({ x: 80, y: 300, timeMs: 0, viewportWidth: 390, activeSurface: 'none' })!
  selected = moveDrawerSwipe(selected, { x: 100, y: 300, timeMs: 50 })
  assert.equal(selected.phase, 'locked')
  assert.equal(endDrawerSwipe(selected, { x: 170, y: 300, timeMs: 160, hasNonCollapsedSelection: true }), null)

  // 总时长超过 600ms 取消
  assert.equal(endDrawerSwipe(selected, { x: 170, y: 300, timeMs: 650, hasNonCollapsedSelection: false }), null)
})

test('DOM guards: Radix overlays block swipe (tooltips do not) and horizontal/interactive containers are unconditionally excluded', () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  try {
    assert.equal(hasBlockingOverlay(document), false)

    // Tooltip popper 不阻塞
    const tooltipPopper = document.createElement('div')
    tooltipPopper.setAttribute('data-radix-popper-content-wrapper', '')
    tooltipPopper.innerHTML = '<span role="tooltip">Tip</span>'
    host.appendChild(tooltipPopper)
    assert.equal(hasBlockingOverlay(document), false, 'hover tooltip must not block swipe')
    tooltipPopper.remove()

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
    host.innerHTML = '<div role="dialog" class="helmx-modal helmx-tab-switcher mobile-workspace-tab-switcher">Tabs</div>'
    assert.equal(hasBlockingOverlay(document), true, 'tab switcher blocks primary-stage gestures by default')
    assert.equal(hasBlockingOverlay(document, { allowTabSwitcher: true }), false, 'tab switcher itself does not block swipe-to-close')
    host.innerHTML =
      '<div role="dialog" class="helmx-modal helmx-tab-switcher mobile-workspace-tab-switcher"><div role="menu">Actions</div></div>'
    assert.equal(hasBlockingOverlay(document, { allowTabSwitcher: true }), true, 'open menu inside tab switcher still blocks swipe')
    host.innerHTML =
      '<div role="dialog" class="helmx-modal helmx-tab-switcher mobile-workspace-tab-switcher">Tabs</div><div role="alertdialog">Confirm</div>'
    assert.equal(hasBlockingOverlay(document, { allowTabSwitcher: true }), true, 'confirm alertdialog above tab switcher still blocks swipe')
    host.innerHTML = ''

    // 普通段落允许触发
    const shell = document.createElement('div')
    const para = document.createElement('p')
    para.textContent = 'hello'
    shell.appendChild(para)
    host.appendChild(shell)
    assert.equal(isSwipeExcludedTarget(para.firstChild, shell, () => ({ overflowX: 'visible', touchAction: 'auto' })), false)

    // 代码块 / 表格 / 输入框 / tablist / data-swipe-ignore / composer-pills 均豁免
    const bareMermaid = document.createElement('div')
    bareMermaid.className = 'mermaid-body selectable'
    shell.appendChild(bareMermaid)
    assert.equal(
      isSwipeExcludedTarget(bareMermaid, shell, () => ({ overflowX: 'visible', touchAction: 'auto' })),
      false,
      'bare class .mermaid-body must not be hardcoded in host swipe exclusions (plugin sets data-swipe-ignore)',
    )
    bareMermaid.remove()
    for (const tag of ['pre', 'table', 'input', 'textarea', 'select', 'canvas']) {
      const el = document.createElement(tag)
      const child = document.createElement('span')
      el.appendChild(child)
      shell.appendChild(el)
      assert.equal(
        isSwipeExcludedTarget(child, shell, () => ({ overflowX: 'visible', touchAction: 'auto' })),
        true,
        `${tag} must exclude swipe`,
      )
    }

    const customCanvas = document.createElement('div')
    shell.appendChild(customCanvas)
    assert.equal(
      isSwipeExcludedTarget(customCanvas, shell, () => ({ overflowX: 'visible', touchAction: 'none' })),
      true,
      'touch-action:none excludes swipe',
    )

    // 横向溢出滚动容器即使 scrollLeft === 0 也无条件豁免
    const wideScroll = document.createElement('div')
    Object.defineProperty(wideScroll, 'scrollWidth', { value: 600, configurable: true })
    Object.defineProperty(wideScroll, 'clientWidth', { value: 320, configurable: true })
    wideScroll.scrollLeft = 0
    shell.appendChild(wideScroll)
    assert.equal(
      isSwipeExcludedTarget(wideScroll, shell, (el) =>
        el === wideScroll ? { overflowX: 'auto', touchAction: 'auto' } : { overflowX: 'visible', touchAction: 'auto' },
      ),
      true,
      'horizontally overflowing container excludes swipe even at scrollLeft=0',
    )

    // 纵向主滚动容器显式 overflow-x: hidden（如 .timeline-scroll）不因历史子项宽而阻断壳层手势；
    // 其内部显式 overflow-x: auto 的局部横滑区（如表格/代码块容器）仍正常豁免。
    const verticalStage = document.createElement('div')
    verticalStage.className = 'timeline-scroll'
    Object.defineProperty(verticalStage, 'scrollWidth', { value: 600, configurable: true })
    Object.defineProperty(verticalStage, 'clientWidth', { value: 320, configurable: true })
    const stagePara = document.createElement('p')
    const innerTableScroll = document.createElement('div')
    innerTableScroll.className = 'msg-md-table-scroll'
    Object.defineProperty(innerTableScroll, 'scrollWidth', { value: 520, configurable: true })
    Object.defineProperty(innerTableScroll, 'clientWidth', { value: 320, configurable: true })
    verticalStage.appendChild(stagePara)
    verticalStage.appendChild(innerTableScroll)
    shell.appendChild(verticalStage)
    const verticalStageStyle = (el: Element) =>
      el === verticalStage
        ? { overflowX: 'hidden', touchAction: 'auto' }
        : el === innerTableScroll
          ? { overflowX: 'auto', touchAction: 'auto' }
          : { overflowX: 'visible', touchAction: 'auto' }
    assert.equal(
      isSwipeExcludedTarget(stagePara, shell, verticalStageStyle),
      false,
      'vertical-only scroll container with overflow-x: hidden must not block mobile drawer swipe',
    )
    assert.equal(
      isSwipeExcludedTarget(innerTableScroll, shell, verticalStageStyle),
      true,
      'nested intentional horizontal scroll container inside vertical stage still excludes swipe',
    )

    // 显式逃生舱 data-swipe-ignore
    const ignored = document.createElement('div')
    ignored.setAttribute('data-swipe-ignore', '')
    shell.appendChild(ignored)
    assert.equal(
      isSwipeExcludedTarget(ignored, shell, () => ({ overflowX: 'visible', touchAction: 'auto' })),
      true,
    )

    // 显式放行 data-swipe-allow：允许放行内部 canvas 与 touch-action:none，但内部表单与 data-swipe-ignore 仍豁免
    const allowRoot = document.createElement('div')
    allowRoot.setAttribute('data-swipe-allow', 'true')
    const innerCanvas = document.createElement('canvas')
    const innerIgnored = document.createElement('div')
    innerIgnored.setAttribute('data-swipe-ignore', '')
    const innerTextarea = document.createElement('textarea')
    allowRoot.appendChild(innerCanvas)
    allowRoot.appendChild(innerIgnored)
    allowRoot.appendChild(innerTextarea)
    shell.appendChild(allowRoot)
    assert.equal(
      isSwipeExcludedTarget(innerCanvas, shell, () => ({ overflowX: 'visible', touchAction: 'none' })),
      false,
      'data-swipe-allow="true" allows swipe on nested canvas / touch-action:none surface',
    )
    assert.equal(
      isSwipeExcludedTarget(innerIgnored, shell, () => ({ overflowX: 'visible', touchAction: 'none' })),
      true,
      'data-swipe-ignore inside data-swipe-allow still excludes swipe',
    )
    assert.equal(
      isSwipeExcludedTarget(innerTextarea, shell, () => ({ overflowX: 'visible', touchAction: 'none' })),
      true,
      'textarea inside data-swipe-allow still excludes swipe',
    )
    allowRoot.setAttribute('data-swipe-allow', 'false')
    assert.equal(
      isSwipeExcludedTarget(innerCanvas, shell, () => ({ overflowX: 'visible', touchAction: 'none' })),
      true,
      'data-swipe-allow="false" does not opt in',
    )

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

function dispatchTouch(
  target: EventTarget,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  points: Array<{ clientX: number; clientY: number }>,
  timeStamp: number,
): void {
  const event = new Event(type, { bubbles: true, cancelable: true }) as unknown as Record<string, unknown>
  event.touches = type === 'touchend' || type === 'touchcancel' ? [] : points
  event.changedTouches = points
  Object.defineProperty(event, 'timeStamp', { value: timeStamp, configurable: true })
  target.dispatchEvent(event as unknown as Event)
}

test('useMobileDrawerSwipe hook: handles sidebar & tab switcher swipes symmetrically and cancels on multi-touch, code blocks, or open dialogs', async () => {
  const originalWidth = window.innerWidth
  Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true })
  const container = document.createElement('div')
  document.body.appendChild(container)
  let root: Root | undefined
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
    await act(async () => {
      root = createRoot(container)
      root.render(e(Harness, { sidebarOpen: false }))
    })
    const plain = container.querySelector('.plain-text')!
    const code = container.querySelector('.code-block')!

    // 正常正文区右滑打开侧栏
    dispatchTouch(plain, 'touchstart', [{ clientX: 80, clientY: 300 }], 100)
    dispatchTouch(plain, 'touchmove', [{ clientX: 100, clientY: 301 }], 130)
    dispatchTouch(plain, 'touchend', [{ clientX: 160, clientY: 302 }], 210)
    assert.equal(sidebarOpens, 1)

    // 正常正文区左滑打开标签列表
    dispatchTouch(plain, 'touchstart', [{ clientX: 280, clientY: 300 }], 220)
    dispatchTouch(plain, 'touchmove', [{ clientX: 260, clientY: 301 }], 250)
    dispatchTouch(plain, 'touchend', [{ clientX: 205, clientY: 302 }], 330)
    assert.equal(tabOpens, 1)

    // 代码块内左/右滑均放行不触发
    dispatchTouch(code, 'touchstart', [{ clientX: 80, clientY: 300 }], 400)
    dispatchTouch(code, 'touchmove', [{ clientX: 100, clientY: 300 }], 430)
    dispatchTouch(code, 'touchend', [{ clientX: 160, clientY: 300 }], 510)
    dispatchTouch(code, 'touchstart', [{ clientX: 280, clientY: 300 }], 520)
    dispatchTouch(code, 'touchmove', [{ clientX: 260, clientY: 300 }], 550)
    dispatchTouch(code, 'touchend', [{ clientX: 200, clientY: 300 }], 620)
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
      dispatchTouch(plain, 'touchstart', [{ clientX: 80, clientY: 300 }], 900)
      dispatchTouch(plain, 'touchmove', [{ clientX: 100, clientY: 300 }], 930)
      dispatchTouch(plain, 'touchend', [{ clientX: 160, clientY: 300 }], 1000)
      dispatchTouch(plain, 'touchstart', [{ clientX: 280, clientY: 300 }], 1010)
      dispatchTouch(plain, 'touchmove', [{ clientX: 260, clientY: 300 }], 1040)
      dispatchTouch(plain, 'touchend', [{ clientX: 200, clientY: 300 }], 1110)
      assert.equal(sidebarOpens, 1)
      assert.equal(tabOpens, 1)
    } finally {
      dialog.remove()
    }

    // 无标签时正文区左滑不触发打开标签列表
    await act(async () => {
      root!.render(e(Harness, { sidebarOpen: false, canOpenTabSwitcher: false }))
    })
    dispatchTouch(plain, 'touchstart', [{ clientX: 280, clientY: 300 }], 1200)
    dispatchTouch(plain, 'touchmove', [{ clientX: 260, clientY: 300 }], 1230)
    dispatchTouch(plain, 'touchend', [{ clientX: 200, clientY: 300 }], 1310)
    assert.equal(tabOpens, 1)

    // 侧栏打开态下左滑仅关闭侧栏（绝不连带打开标签列表）
    await act(async () => {
      root!.render(e(Harness, { sidebarOpen: true, canOpenTabSwitcher: true }))
    })
    dispatchTouch(plain, 'touchstart', [{ clientX: 220, clientY: 300 }], 1400)
    dispatchTouch(plain, 'touchmove', [{ clientX: 200, clientY: 301 }], 1430)
    dispatchTouch(plain, 'touchend', [{ clientX: 150, clientY: 302 }], 1510)
    assert.equal(sidebarCloses, 1)
    assert.equal(tabOpens, 1)

    // 标签列表打开态下右滑仅关闭标签列表（绝不连带打开侧栏）
    const tabDialog = document.createElement('div')
    tabDialog.setAttribute('role', 'dialog')
    tabDialog.className = 'helmx-modal helmx-tab-switcher mobile-workspace-tab-switcher'
    container.querySelector('.test-shell')!.appendChild(tabDialog)
    try {
      await act(async () => {
        root!.render(e(Harness, { sidebarOpen: false, tabSwitcherOpen: true, canOpenTabSwitcher: true }))
      })
      dispatchTouch(tabDialog, 'touchstart', [{ clientX: 100, clientY: 300 }], 1600)
      dispatchTouch(tabDialog, 'touchmove', [{ clientX: 120, clientY: 301 }], 1630)
      dispatchTouch(tabDialog, 'touchend', [{ clientX: 170, clientY: 302 }], 1710)
      assert.equal(tabCloses, 1)
      assert.equal(sidebarOpens, 1)
    } finally {
      tabDialog.remove()
    }
  } finally {
    await act(async () => {
      root?.unmount()
    })
    container.remove()
    Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true })
  }
})

test('App mobile shell: hamburger button carries the numberless attention status dot (no standalone overview button) and swipe opens/closes the drawer', async () => {
  const originalFetch = globalThis.fetch
  const originalMatchMedia = window.matchMedia
  const originalWidth = window.innerWidth
  const originalHash = window.location.hash
  const encoder = new TextEncoder()
  const jsonResponse = (body: unknown): Response =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })

  Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true })
  window.matchMedia = ((query: string) => ({
    matches: query.includes('max-width'),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() { return false },
  })) as typeof window.matchMedia
  window.history.replaceState(null, '', '#/a/assistant')

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (path === '/api/auth/status') return jsonResponse({ configured: true, authenticated: true })
    if (path === '/api/events') {
      return new Response(
        hangingEventStream((send) => {
          send(
            encoder.encode(
              `event: snapshot\ndata: ${JSON.stringify({
                bootId: 'test-boot',
                seq: 1,
                conversations: [
                  {
                    id: 7,
                    title: '正在跑的任务',
                    profileId: 'assistant',
                    tags: [],
                    cwd: '/tmp',
                    model: 'test/model',
                    thinkingLevel: '',
                    status: 'working',
                    stateChangeSeq: 1,
                    completionSeq: 1,
                    unread: false,
                    pinned: false,
                    pendingAskCount: 0,
                    createdAt: 1000,
                    updatedAt: 1000,
                  },
                ],
                pendingAsks: [],
                plugins: [],
                ui: [],
              })}\n\n`,
            ),
          )
        }, { signal: init?.signal }),
        { status: 200 },
      )
    }
    if (path === '/api/profiles') return jsonResponse([{ id: 'assistant', name: 'Assistant' }])
    return jsonResponse([])
  }) as typeof fetch

  const container = document.createElement('div')
  document.body.appendChild(container)
  let root: Root | undefined
  try {
    await act(async () => {
      root = createRoot(container)
      root.render(e(App))
    })
    await waitForCondition(() => container.querySelector('.mobile-nav-dot') !== null)

    const shell = container.querySelector<HTMLElement>('.helmx-shell')!
    assert.ok(shell !== null, 'App mounts the shell')
    assert.ok(!shell.classList.contains('mq-overview-on'), 'legacy overview topbar reservation class is removed')
    assert.ok(container.querySelector('.mobile-quick-overview-btn') === null, 'standalone overview quick button is removed')
    assert.ok(container.querySelector('.overview-count-badge') === null, 'numeric count badge is removed')

    const toggleBtn = container.querySelector<HTMLButtonElement>('.mobile-nav-toggle')!
    const dot = toggleBtn.querySelector<HTMLElement>('.helmx-status-light.helmx-status-light-sm.mobile-nav-dot[data-tone="working"]')
    assert.ok(dot !== null && dot.textContent === '' && dot.getAttribute('aria-hidden') === 'true', 'hamburger carries the numberless sm attention StatusLight')
    assert.ok(toggleBtn.getAttribute('aria-label')?.includes('1') === true, 'hamburger aria-label includes attention summary')

    // 非边缘右滑打开侧栏抽屉
    const stage = container.querySelector<HTMLElement>('.helmx-main-stage')!
    await act(async () => {
      dispatchTouch(stage, 'touchstart', [{ clientX: 80, clientY: 320 }], 100)
      dispatchTouch(stage, 'touchmove', [{ clientX: 100, clientY: 321 }], 130)
      dispatchTouch(stage, 'touchend', [{ clientX: 165, clientY: 322 }], 210)
    })
    assert.ok(shell.classList.contains('sidebar-open'), 'right swipe opens the mobile sidebar drawer')
    const sidebar = container.querySelector<HTMLElement>('.helmx-sidebar')!
    const closeBtn = sidebar.querySelector<HTMLButtonElement>('.mobile-sidebar-close')!
    assert.ok(sidebar !== null && closeBtn !== null)
    assert.ok(document.activeElement === sidebar, 'right swipe focuses the sidebar dialog container')
    assert.ok(document.activeElement !== closeBtn, 'right swipe does not focus the close button')
    assert.ok(document.body.querySelector('.helmx-tooltip-content') === null, 'right swipe does not open a tooltip')

    // 抽屉打开时左滑仅关闭侧栏，绝不串台弹出标签列表
    await act(async () => {
      dispatchTouch(shell, 'touchstart', [{ clientX: 220, clientY: 320 }], 400)
      dispatchTouch(shell, 'touchmove', [{ clientX: 198, clientY: 321 }], 430)
      dispatchTouch(shell, 'touchend', [{ clientX: 145, clientY: 322 }], 510)
    })
    assert.ok(!shell.classList.contains('sidebar-open'), 'left swipe closes the mobile sidebar drawer')
    assert.ok(shell.querySelector('.mobile-workspace-tab-switcher') === null, 'closing sidebar with left swipe must not open tab switcher')
    assert.ok(document.activeElement === toggleBtn, 'left swipe close returns focus to the mobile nav toggle button')

    // 正文区左滑打开移动端标签列表（挂载在 shell 内），右滑单手关闭且不串台打开侧栏
    await act(async () => {
      dispatchTouch(stage, 'touchstart', [{ clientX: 280, clientY: 320 }], 700)
      dispatchTouch(stage, 'touchmove', [{ clientX: 258, clientY: 321 }], 730)
      dispatchTouch(stage, 'touchend', [{ clientX: 200, clientY: 322 }], 810)
    })
    const tabSwitcher = shell.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')
    assert.ok(tabSwitcher !== null, 'left swipe on main stage opens mobile tab switcher inside shell')
    assert.ok(!shell.classList.contains('sidebar-open'), 'opening tab switcher keeps sidebar closed')
    assert.equal(hasBlockingOverlay(document, { allowTabSwitcher: true }), false, 'open tab switcher itself does not block swipe-to-close')

    await act(async () => {
      dispatchTouch(tabSwitcher, 'touchstart', [{ clientX: 100, clientY: 320 }], 900)
      dispatchTouch(tabSwitcher, 'touchmove', [{ clientX: 122, clientY: 321 }], 930)
      dispatchTouch(tabSwitcher, 'touchend', [{ clientX: 175, clientY: 322 }], 1010)
    })
    await flushMacrotask(0)
    assert.ok(shell.querySelector('.mobile-workspace-tab-switcher') === null, 'right swipe closes mobile tab switcher')
    assert.ok(!shell.classList.contains('sidebar-open'), 'closing tab switcher with right swipe must not open sidebar')
    assert.ok(document.activeElement === stage, 'closing swipe-opened tab switcher focuses main stage cleanly without jumping to topbar controls')

    // 点击顶栏 [N] 按钮打开后通过 Escape 关闭仍按无障碍规范归还焦点至 [N] 按钮
    const tabBtn = container.querySelector<HTMLButtonElement>('.mobile-workspace-tab-btn')!
    assert.ok(tabBtn !== null)
    tabBtn.focus()
    await act(async () => {
      tabBtn.click()
    })
    const openedByClick = shell.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.ok(openedByClick !== null)
    await act(async () => {
      openedByClick.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    await flushMacrotask(0)
    assert.ok(shell.querySelector('.mobile-workspace-tab-switcher') === null)
    assert.ok(document.activeElement === tabBtn, 'click-opened tab switcher restores focus to the [N] trigger button')
  } finally {
    await act(async () => {
      root?.unmount()
    })
    container.remove()
    globalThis.fetch = originalFetch
    window.matchMedia = originalMatchMedia
    Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true })
    window.history.replaceState(null, '', originalHash || '#')
  }
})

test('mobile sidebar drawer: closed inert/visibility reachability, modal focus entry, Tab trap, Escape/close-button/overlay dismiss, and focus restoration', async () => {
  const { readFileSync } = await import('node:fs')
  const { dirname, join } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const originalFetch = globalThis.fetch
  const originalMatchMedia = window.matchMedia
  const originalWidth = window.innerWidth
  const originalHeight = window.innerHeight
  const originalHash = window.location.hash
  const happyDomWindow = window as unknown as { happyDOM?: { setViewport?: (v: { width: number; height: number }) => void } }
  const encoder = new TextEncoder()
  const jsonResponse = (body: unknown): Response =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })

  happyDomWindow.happyDOM?.setViewport?.({ width: 390, height: 800 })
  Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true })
  window.matchMedia = ((query: string) => ({
    matches: query.includes('max-width'),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() { return false },
  })) as typeof window.matchMedia
  window.history.replaceState(null, '', '#/a/assistant')

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (path === '/api/auth/status') return jsonResponse({ configured: true, authenticated: true })
    if (path === '/api/events') {
      return new Response(
        hangingEventStream((send) => {
          send(
            encoder.encode(
              `event: snapshot\ndata: ${JSON.stringify({
                bootId: 'test-boot',
                seq: 1,
                conversations: [],
                pendingAsks: [],
                plugins: [],
                ui: [],
              })}\n\n`,
            ),
          )
        }, { signal: init?.signal }),
        { status: 200 },
      )
    }
    if (path === '/api/profiles') return jsonResponse([{ id: 'assistant', name: 'Assistant' }])
    return jsonResponse([])
  }) as typeof fetch

  // Verify responsive.css hides closed mobile sidebar from visibility/hit-testing and exposes it when open.
  // Unwrap the top-level `@layer host-components { ... }` wrapper because happy-dom's CSS parser skips `@layer`.
  const responsiveCss = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../src/responsive.css'),
    'utf8',
  ).replace(/@layer\s+host-components\s*\{([\s\S]*)\}\s*$/, '$1')
  const styleEl = document.createElement('style')
  styleEl.textContent = responsiveCss
  document.head.appendChild(styleEl)

  const container = document.createElement('div')
  document.body.appendChild(container)
  let root: Root | undefined
  try {
    await act(async () => {
      root = createRoot(container)
      root.render(e(App))
    })
    await waitForCondition(() => container.querySelector('.helmx-shell') !== null)

    const shell = container.querySelector<HTMLElement>('.helmx-shell')!
    const toggleBtn = container.querySelector<HTMLButtonElement>('.mobile-nav-toggle')!
    const getSidebar = (): HTMLElement => container.querySelector<HTMLElement>('.helmx-sidebar')!
    let sidebar = getSidebar()
    const main = container.querySelector<HTMLElement>('main.helmx-main-stage')!

    // 1. Closed mobile drawer: inert + aria-hidden + CSS visibility:hidden & pointer-events:none
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(toggleBtn.getAttribute('aria-controls'), sidebar.id)
    assert.equal(sidebar.getAttribute('aria-hidden'), 'true', 'closed mobile sidebar must be aria-hidden')
    assert.ok(sidebar.hasAttribute('inert'), 'closed mobile sidebar must be inert')
    assert.equal(sidebar.getAttribute('role'), null)
    assert.equal(main.hasAttribute('inert'), false, 'main stage is interactive while mobile sidebar is closed')
    assert.equal(getComputedStyle(sidebar).visibility, 'hidden', 'closed mobile sidebar must not be visually focusable')
    assert.equal(getComputedStyle(sidebar).pointerEvents, 'none')

    // 2. Open mobile drawer via toggle click -> focus moves inside sidebar, main becomes inert, dialog semantics active
    toggleBtn.focus()
    await act(async () => {
      toggleBtn.click()
    })
    sidebar = getSidebar()
    assert.ok(shell.contains(sidebar), 'DialogPortal mounts open mobile drawer inside shellRef so swipe handlers receive touch events')
    assert.ok(shell.classList.contains('sidebar-open'))
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')
    assert.equal(sidebar.getAttribute('role'), 'dialog')
    assert.equal(sidebar.getAttribute('aria-modal'), 'true')
    assert.equal(sidebar.getAttribute('aria-hidden'), null)
    assert.equal(sidebar.hasAttribute('inert'), false)
    assert.ok(main.hasAttribute('inert'), 'background main stage must be inert while mobile drawer is open')
    assert.equal(main.getAttribute('aria-hidden'), 'true')
    assert.equal(getComputedStyle(sidebar).visibility, 'visible')
    assert.equal(getComputedStyle(sidebar).pointerEvents, 'auto')
    assert.equal(hasBlockingOverlay(document), false, 'open mobile sidebar dialog itself must not block left-swipe-to-close')
    const closeBtn = sidebar.querySelector<HTMLButtonElement>('.mobile-sidebar-close')!
    assert.ok(closeBtn !== null)
    assert.ok(document.activeElement === sidebar, 'opening mobile drawer moves focus to the sidebar dialog container')
    assert.ok(document.activeElement !== closeBtn, 'opening mobile drawer does not pre-focus the close button')
    assert.ok(document.body.querySelector('.helmx-tooltip-content') === null, 'opening mobile drawer does not trigger a tooltip')
    assert.equal(closeBtn.getAttribute('title'), closeBtn.getAttribute('aria-label'))
    await act(async () => {
      closeBtn.focus()
    })
    assert.ok(document.body.querySelector('.helmx-tooltip-content') === null, 'focusing mobile close button does not open a Radix tooltip')
    await act(async () => {
      sidebar.focus()
    })

    // 3. Tab trap cycles focus inside the open mobile drawer: real keydowns dispatched on the
    //    dialog container go through React onKeyDown (container handler), and keydowns on the edge
    //    controls go through Radix FocusScope's loop. Both prevent the browser default move.
    const focusables = Array.from(sidebar.querySelectorAll<HTMLElement>('button:not([disabled])')).filter((el) => {
      const s = getComputedStyle(el)
      return s.display !== 'none' && s.visibility !== 'hidden'
    })
    assert.ok(focusables.length >= 2)
    const firstFocusable = focusables[0]!
    const lastFocusable = focusables[focusables.length - 1]!

    const tabFromSidebarForward = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    await act(async () => {
      sidebar.dispatchEvent(tabFromSidebarForward)
    })
    assert.equal(tabFromSidebarForward.defaultPrevented, true, 'Tab from drawer container moves focus to first control')
    assert.ok(document.activeElement === firstFocusable)

    await act(async () => {
      sidebar.focus()
    })
    const tabFromSidebarBackward = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    await act(async () => {
      sidebar.dispatchEvent(tabFromSidebarBackward)
    })
    assert.equal(tabFromSidebarBackward.defaultPrevented, true, 'Shift+Tab from drawer container wraps to last control')
    assert.ok(document.activeElement === lastFocusable)

    await act(async () => {
      lastFocusable.focus()
    })
    const tabForward = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    await act(async () => {
      lastFocusable.dispatchEvent(tabForward)
    })
    assert.equal(tabForward.defaultPrevented, true, 'Tab at last drawer control wraps to first')
    assert.ok(document.activeElement === firstFocusable)

    await act(async () => {
      firstFocusable.focus()
    })
    const tabBackward = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    await act(async () => {
      firstFocusable.dispatchEvent(tabBackward)
    })
    assert.equal(tabBackward.defaultPrevented, true, 'Shift+Tab at first drawer control wraps to last')
    assert.ok(document.activeElement === lastFocusable)

    // 4. Escape closes the drawer via Radix DismissableLayer (and restores focus to toggleBtn)
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    await act(async () => {
      lastFocusable.dispatchEvent(esc)
    })
    sidebar = getSidebar()
    assert.equal(esc.defaultPrevented, true)
    assert.ok(!shell.classList.contains('sidebar-open'))
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
    assert.ok(sidebar.hasAttribute('inert'))
    assert.equal(sidebar.getAttribute('aria-hidden'), 'true')
    assert.equal(main.hasAttribute('inert'), false)
    assert.equal(main.getAttribute('aria-hidden'), null)
    assert.ok(document.activeElement === toggleBtn, 'Escape dismissal restores focus to mobile nav toggle button')

    // 5. Reopen and close via .mobile-sidebar-close button -> also restores focus to toggleBtn
    await act(async () => {
      toggleBtn.click()
    })
    sidebar = getSidebar()
    const reopenCloseBtn = sidebar.querySelector<HTMLButtonElement>('.mobile-sidebar-close')!
    assert.ok(document.activeElement === sidebar)
    assert.ok(document.body.querySelector('.helmx-tooltip-content') === null)
    await act(async () => {
      reopenCloseBtn.click()
    })
    assert.ok(!shell.classList.contains('sidebar-open'))
    assert.ok(document.activeElement === toggleBtn, 'close button dismissal restores focus to mobile nav toggle button')

    // 6. Radix defers FocusScope onCloseAutoFocus via setTimeout(0). Synchronous acts keep that timer
    //    pending across an immediate reopen, so the stale callback must not steal focus from the
    //    freshly opened drawer once it fires.
    act(() => {
      toggleBtn.click()
    })
    act(() => {
      getSidebar().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.ok(!shell.classList.contains('sidebar-open'))
    assert.ok(document.activeElement === toggleBtn, 'synchronous Escape close restores focus without any macrotask')
    act(() => {
      toggleBtn.click()
    })
    sidebar = getSidebar()
    assert.ok(shell.classList.contains('sidebar-open'))
    assert.ok(document.activeElement === sidebar)
    // The new dialog's own focus trap would pull focus back, so watch the toggle directly.
    let toggleFocusEvents = 0
    const countToggleFocus = (): void => {
      toggleFocusEvents += 1
    }
    toggleBtn.addEventListener('focus', countToggleFocus)
    await flushMacrotask(0)
    toggleBtn.removeEventListener('focus', countToggleFocus)
    assert.equal(toggleFocusEvents, 0, 'stale deferred onCloseAutoFocus must not touch the toggle after an immediate reopen')
    assert.ok(document.activeElement === sidebar, 'stale deferred onCloseAutoFocus must not steal focus from the re-opened drawer')

    // 7. Real Radix FocusScope Tab cycling inside sidebar, then overlay dismissal (pointerdown + click
    //    on .sidebar-backdrop, deferred by Radix until click) closes the drawer and restores focus
    const backdrop = container.querySelector<HTMLElement>('.sidebar-backdrop')
    assert.ok(backdrop !== null, 'DialogOverlay renders .sidebar-backdrop inside shellRef')
    // Radix registers its document pointerdown-outside listener from a setTimeout(0) after mount
    await flushMacrotask(0)
    await act(async () => {
      sidebar.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    })
    const openFocusables = Array.from(sidebar.querySelectorAll<HTMLElement>('button:not([disabled])')).filter((el) => {
      const s = getComputedStyle(el)
      return s.display !== 'none' && s.visibility !== 'hidden'
    })
    assert.ok(document.activeElement === openFocusables[0], 'Tab inside DialogContent moves focus into first control')
    await act(async () => {
      backdrop.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerType: 'mouse' }))
    })
    assert.ok(shell.classList.contains('sidebar-open'), 'Radix defers overlay pointer-down dismissal until the click event')
    await act(async () => {
      backdrop.click()
    })
    sidebar = getSidebar()
    assert.ok(!shell.classList.contains('sidebar-open'), 'overlay click dismisses the mobile sidebar drawer')
    assert.ok(sidebar.hasAttribute('inert'))
    assert.equal(main.hasAttribute('inert'), false)
    assert.ok(document.activeElement === toggleBtn, 'overlay dismissal restores focus to mobile nav toggle button')
  } finally {
    await act(async () => {
      root?.unmount()
    })
    container.remove()
    styleEl.remove()
    globalThis.fetch = originalFetch
    window.matchMedia = originalMatchMedia
    Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true })
    happyDomWindow.happyDOM?.setViewport?.({ width: originalWidth, height: originalHeight })
    window.history.replaceState(null, '', originalHash || '#')
  }
})

test('mobile coarse viewport (390x800): passive standby skips focus while all New Topic entries focus standby textarea cleanly', async () => {
  const originalFetch = globalThis.fetch
  const originalMatchMedia = window.matchMedia
  const originalWidth = window.innerWidth
  const originalHeight = window.innerHeight
  const originalHash = window.location.hash
  const happyDomWindow = window as unknown as { happyDOM?: { setViewport?: (v: { width: number; height: number }) => void } }
  const encoder = new TextEncoder()
  const jsonResponse = (body: unknown): Response =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  const flushAnimationFrames = async (): Promise<void> => {
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    })
    await flushMacrotask(0)
  }

  happyDomWindow.happyDOM?.setViewport?.({ width: 390, height: 800 })
  Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true })
  window.matchMedia = ((query: string) => ({
    matches: query.includes('max-width') || query === '(hover: none) and (pointer: coarse)',
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() { return false },
  })) as typeof window.matchMedia
  window.history.replaceState(null, '', '#/a/assistant')
  resetStandbyDrafts()

  const conv1 = {
    id: 1,
    title: 'Mobile Conv',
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
    createdAt: 1,
    updatedAt: 500,
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (path === '/api/auth/status') return jsonResponse({ configured: true, authenticated: true })
    if (path === '/api/events') {
      return new Response(
        hangingEventStream((send) => {
          send(
            encoder.encode(
              `event: snapshot\ndata: ${JSON.stringify({
                bootId: 'test-mobile-focus',
                seq: 1,
                conversations: [conv1],
                pendingAsks: [],
                plugins: [],
                ui: [],
              })}\n\n`,
            ),
          )
        }, { signal: init?.signal }),
        { status: 200 },
      )
    }
    if (path === '/api/profiles') {
      return jsonResponse([
        { id: 'assistant', name: 'Assistant' },
        { id: 'coder', name: 'Coder' },
      ])
    }
    if (path === '/api/models') {
      return jsonResponse({
        models: [{ id: 'faux/model', provider: 'faux', modelId: 'model', available: true, thinkingLevels: ['off', 'high'] }],
        thinkingLevels: ['off', 'high'],
        defaultModel: 'faux/model',
      })
    }
    if (path === '/api/nodes') return jsonResponse([{ id: 'local', kind: 'local', online: true }])
    if (/^\/api\/conversations\/1(?:\?|$)/.test(path)) return jsonResponse({ ...conv1, entries: [], nextCursor: null })
    if (/^\/api\/conversations\/1\/artifacts(?:\?|$)/.test(path)) return jsonResponse([])
    return jsonResponse([])
  }) as typeof fetch

  const container = document.createElement('div')
  document.body.appendChild(container)
  let root: Root | undefined
  try {
    await act(async () => {
      root = createRoot(container)
      root.render(e(App))
    })
    await waitForCondition(() => container.querySelector('.agent-standby-pane[data-agent="assistant"] [data-composer-draft-managed="true"]') !== null)
    await flushAnimationFrames()

    const shell = container.querySelector<HTMLElement>('.helmx-shell')!
    const toggleBtn = container.querySelector<HTMLButtonElement>('.mobile-nav-toggle')!
    const main = container.querySelector<HTMLElement>('main.helmx-main-stage')!
    const initialTa = container.querySelector<HTMLElement>('.agent-standby-pane[data-agent="assistant"] [data-composer-draft-managed="true"]')!
    assert.ok(initialTa !== null)
    assert.ok(document.activeElement !== initialTa, 'passive cold load on mobile does not auto-focus standby textarea')

    // 1. Mobile sidebar drawer -> multi-profile New Topic (Coder) closes drawer and focuses standby textarea (not toggleBtn)
    await act(async () => {
      toggleBtn.click()
    })
    assert.ok(shell.classList.contains('sidebar-open'))
    const sidebarNewBtn = container.querySelector<HTMLButtonElement>('button.sidebar-new-topic-btn')!
    await act(async () => {
      sidebarNewBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some((el) => el.textContent?.includes('Coder')))
    const sidebarCoderItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((el) => el.textContent?.includes('Coder'))!
    assert.ok(sidebarCoderItem !== undefined)
    await act(async () => {
      sidebarCoderItem.click()
    })
    await waitForCondition(() => {
      const ta = container.querySelector<HTMLElement>('.agent-standby-pane[data-agent="coder"] [data-composer-draft-managed="true"]')
      return !shell.classList.contains('sidebar-open') && ta !== null && document.activeElement === ta
    })
    assert.ok(!shell.classList.contains('sidebar-open'), 'selecting New Topic closes mobile sidebar drawer')
    assert.equal(main.hasAttribute('inert'), false, 'main stage drops inert synchronously when drawer closes')
    const coderTa = container.querySelector<HTMLElement>('.agent-standby-pane[data-agent="coder"] [data-composer-draft-managed="true"]')!
    assert.ok(coderTa !== null)
    assert.ok(document.activeElement === coderTa, 'Sidebar drawer multi-profile New Topic focuses standby textarea on mobile')
    assert.ok(document.activeElement !== toggleBtn, 'drawer close must not steal focus back to hamburger button')

    // 2. Re-open mobile drawer while already on #/a/coder -> re-select Coder -> still closes drawer and re-focuses textarea
    coderTa.blur()
    await act(async () => {
      toggleBtn.click()
    })
    assert.ok(shell.classList.contains('sidebar-open'))
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button.sidebar-new-topic-btn')!.dispatchEvent(
        new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }),
      )
    })
    await waitForCondition(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some((el) => el.textContent?.includes('Coder')))
    const reselectCoderItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((el) => el.textContent?.includes('Coder'))!
    await act(async () => {
      reselectCoderItem.click()
    })
    await waitForCondition(() => {
      const ta = container.querySelector<HTMLElement>('.agent-standby-pane[data-agent="coder"] [data-composer-draft-managed="true"]')
      return !shell.classList.contains('sidebar-open') && ta !== null && document.activeElement === ta
    })
    assert.ok(!shell.classList.contains('sidebar-open'))
    assert.ok(
      document.activeElement === container.querySelector('.agent-standby-pane[data-agent="coder"] [data-composer-draft-managed="true"]'),
      're-selecting same agent from mobile drawer still focuses standby textarea',
    )

    // 3. Overview New Topic dropdown on mobile -> Assistant standby focuses
    window.history.replaceState(null, '', '#/overview')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => container.querySelector('button.overview-newtopic-btn') !== null)
    const overviewNewBtn = container.querySelector<HTMLButtonElement>('button.overview-newtopic-btn')!
    assert.ok(overviewNewBtn !== null)
    await act(async () => {
      overviewNewBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some((el) => el.textContent?.includes('Assistant')))
    const overviewAssistantItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((el) => el.textContent?.includes('Assistant'))!
    await act(async () => {
      overviewAssistantItem.click()
    })
    await waitForCondition(() => {
      const ta = container.querySelector<HTMLElement>('.agent-standby-pane[data-agent="assistant"] [data-composer-draft-managed="true"]')
      return ta !== null && document.activeElement === ta
    })
    assert.ok(
      document.activeElement === container.querySelector('.agent-standby-pane[data-agent="assistant"] [data-composer-draft-managed="true"]'),
      'Overview New Topic dropdown focuses standby textarea on mobile',
    )

    // 4. Conversation topbar New Topic button -> standby focuses on mobile
    window.history.replaceState(null, '', '#/c/1')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() =>
      container.querySelector('.conversation-topbar button[aria-label="New topic"], .conversation-topbar button[aria-label="新话题"]') !== null,
    )
    const convNewBtn = container.querySelector<HTMLButtonElement>('.conversation-topbar button[aria-label="New topic"], .conversation-topbar button[aria-label="新话题"]')!
    assert.ok(convNewBtn !== null)
    await act(async () => {
      convNewBtn.click()
    })
    await waitForCondition(() => {
      const ta = container.querySelector<HTMLElement>('.agent-standby-pane[data-agent="assistant"] [data-composer-draft-managed="true"]')
      return ta !== null && document.activeElement === ta
    })
    assert.ok(
      document.activeElement === container.querySelector('.agent-standby-pane[data-agent="assistant"] [data-composer-draft-managed="true"]'),
      'Conversation topbar New Topic focuses standby textarea on mobile',
    )

    // 5. Command Palette on mobile -> selecting Open agent: Coder with Enter focuses standby textarea
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() =>
      document.querySelector('.palette-modal') !== null &&
      [...document.querySelectorAll<HTMLButtonElement>('.palette-listbox [data-idx].nav-item')]
        .some((o) => o.textContent?.includes('Open agent: Coder')),
    )
    const modal = document.querySelector<HTMLElement>('.palette-modal')!
    assert.ok(modal !== null, 'Command Palette opens on mobile')
    const allOpts = [...document.querySelectorAll<HTMLButtonElement>('.palette-listbox [role="option"][data-idx]')]
    const coderOptIdx = allOpts.findIndex((o) => o.textContent?.includes('Open agent: Coder'))
    assert.ok(coderOptIdx >= 0)
    for (let i = 0; i < coderOptIdx; i++) {
      await act(async () => {
        modal.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
      })
    }
    await act(async () => {
      modal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => {
      const ta = container.querySelector<HTMLElement>('.agent-standby-pane[data-agent="coder"] [data-composer-draft-managed="true"]')
      return ta !== null && document.activeElement === ta
    })
    assert.ok(
      document.activeElement === container.querySelector('.agent-standby-pane[data-agent="coder"] [data-composer-draft-managed="true"]'),
      'Command Palette Open agent focuses standby textarea on mobile',
    )

    // 6. Escape dismissal of mobile drawer still restores focus to hamburger button
    await act(async () => {
      toggleBtn.click()
    })
    await act(async () => {
      container.querySelector<HTMLElement>('.helmx-sidebar')!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      )
    })
    assert.ok(!shell.classList.contains('sidebar-open'))
    assert.ok(document.activeElement === toggleBtn, 'Escape still restores focus to hamburger toggle')
  } finally {
    await act(async () => {
      root?.unmount()
    })
    container.remove()
    resetStandbyDrafts()
    globalThis.fetch = originalFetch
    window.matchMedia = originalMatchMedia
    Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true })
    happyDomWindow.happyDOM?.setViewport?.({ width: originalWidth, height: originalHeight })
    window.history.replaceState(null, '', originalHash || '#')
  }
})

test('tablet viewport (760px): keeps drawer swipe active, Composer sets enterKeyHint=send, and applyDocumentTheme syncs theme-color', async () => {
  const originalFetch = globalThis.fetch
  const originalMatchMedia = window.matchMedia
  const originalWidth = window.innerWidth
  const originalHeight = window.innerHeight
  const originalHash = window.location.hash
  const originalTheme = document.documentElement.dataset.theme
  const happyDomWindow = window as unknown as { happyDOM?: { setViewport?: (v: { width: number; height: number }) => void } }
  const encoder = new TextEncoder()
  const jsonResponse = (body: unknown): Response =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })

  // Verify meta[name="theme-color"] syncing with dark/light overrides
  const themeMetaLight = document.createElement('meta')
  themeMetaLight.setAttribute('name', 'theme-color')
  themeMetaLight.setAttribute('media', '(prefers-color-scheme: light)')
  themeMetaLight.setAttribute('content', THEME_COLOR_LIGHT)
  const themeMetaDark = document.createElement('meta')
  themeMetaDark.setAttribute('name', 'theme-color')
  themeMetaDark.setAttribute('media', '(prefers-color-scheme: dark)')
  themeMetaDark.setAttribute('content', THEME_COLOR_DARK)
  document.head.appendChild(themeMetaLight)
  document.head.appendChild(themeMetaDark)
  applyDocumentTheme('dark')
  assert.equal(document.documentElement.dataset.theme, 'dark')
  assert.equal(themeMetaLight.getAttribute('content'), THEME_COLOR_DARK)
  assert.equal(themeMetaDark.getAttribute('content'), THEME_COLOR_DARK)
  applyDocumentTheme('light')
  assert.equal(document.documentElement.dataset.theme, 'light')
  assert.equal(themeMetaLight.getAttribute('content'), THEME_COLOR_LIGHT)
  assert.equal(themeMetaDark.getAttribute('content'), THEME_COLOR_LIGHT)

  happyDomWindow.happyDOM?.setViewport?.({ width: 760, height: 900 })
  Object.defineProperty(window, 'innerWidth', { value: 760, configurable: true })
  window.matchMedia = ((query: string) => ({
    // 760px matches (max-width: 860px) drawer threshold, but NOT (max-width: 680px) compact mobile phone threshold
    matches: query === '(max-width: 860px)',
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() { return false },
  })) as typeof window.matchMedia
  window.history.replaceState(null, '', '#/a/assistant')
  resetStandbyDrafts()

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (path === '/api/auth/status') return jsonResponse({ configured: true, authenticated: true })
    if (path === '/api/events') {
      return new Response(
        hangingEventStream((send) => {
          send(encoder.encode(`event: snapshot\ndata: ${JSON.stringify({
            bootId: 'tablet-test',
            seq: 1,
            conversations: [],
            pendingAsks: [],
            plugins: [],
            ui: [],
          })}\n\n`))
        }, { signal: init?.signal }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )
    }
    if (path === '/api/profiles') return jsonResponse([{ id: 'assistant', name: 'Assistant' }])
    if (path === '/api/models') {
      return jsonResponse({
        models: [{ id: 'faux/model', provider: 'faux', modelId: 'model', available: true, thinkingLevels: ['off', 'high'] }],
        thinkingLevels: ['off', 'high'],
        defaultModel: 'faux/model',
      })
    }
    if (path === '/api/nodes') return jsonResponse([{ id: 'local', kind: 'local', online: true }])
    return jsonResponse([])
  }) as typeof globalThis.fetch

  const container = document.createElement('div')
  document.body.appendChild(container)
  let root: Root | undefined

  try {
    await act(async () => {
      root = createRoot(container)
      root.render(e(App, { connectionBannerDelayMs: 60_000 }))
    })
    await waitForCondition(() => container.querySelector('.helmx-shell') !== null && container.querySelector('[data-composer-draft-managed="true"]') !== null)

    const shell = container.querySelector<HTMLElement>('.helmx-shell')!

    const ta = container.querySelector<HTMLElement>('[data-composer-draft-managed="true"]')!
    assert.equal(ta.getAttribute('enterkeyhint'), 'send')

    // 760px still sits inside (max-width: 860px) drawer viewport, so swipe opens the drawer
    const now = performance.now()
    await act(async () => {
      shell.dispatchEvent(new TouchEvent('touchstart', {
        bubbles: true,
        touches: [{ identifier: 1, clientX: 80, clientY: 220, target: shell } as unknown as Touch],
      }))
    })
    await flushMacrotask(10)
    await act(async () => {
      shell.dispatchEvent(new TouchEvent('touchmove', {
        bubbles: true,
        touches: [{ identifier: 1, clientX: 110, clientY: 222, target: shell } as unknown as Touch],
      }))
      shell.dispatchEvent(new TouchEvent('touchmove', {
        bubbles: true,
        touches: [{ identifier: 1, clientX: 190, clientY: 224, target: shell } as unknown as Touch],
      }))
      shell.dispatchEvent(new TouchEvent('touchend', {
        bubbles: true,
        changedTouches: [{ identifier: 1, clientX: 190, clientY: 224, target: shell } as unknown as Touch],
      }))
    })
    assert.ok(performance.now() - now < 600)
    assert.ok(shell.classList.contains('sidebar-open'), '760px tablet preserves right-swipe drawer open gesture')
  } finally {
    await act(async () => {
      root?.unmount()
    })
    container.remove()
    themeMetaLight.remove()
    themeMetaDark.remove()
    if (originalTheme === undefined) {
      delete document.documentElement.dataset.theme
    } else {
      document.documentElement.dataset.theme = originalTheme
    }
    resetStandbyDrafts()
    globalThis.fetch = originalFetch
    window.matchMedia = originalMatchMedia
    Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true })
    happyDomWindow.happyDOM?.setViewport?.({ width: originalWidth, height: originalHeight })
    window.history.replaceState(null, '', originalHash || '#')
  }
})

test('App mobile hamburger attention dot: prioritizes unread done over running and excludes currently viewed conversation', async () => {
  const originalFetch = globalThis.fetch
  const originalMatchMedia = window.matchMedia
  const originalWidth = window.innerWidth
  const originalHash = window.location.hash
  const encoder = new TextEncoder()
  const jsonResponse = (body: unknown): Response =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })

  const conv7 = {
    id: 7,
    title: '正在跑的任务',
    profileId: 'assistant',
    tags: [],
    cwd: '/tmp',
    model: 'test/model',
    thinkingLevel: '',
    status: 'working',
    stateChangeSeq: 1,
    completionSeq: 1,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1000,
    updatedAt: 1000,
  }
  const conv8 = {
    id: 8,
    title: '已完成未读任务',
    profileId: 'assistant',
    tags: [],
    cwd: '/tmp',
    model: 'test/model',
    thinkingLevel: '',
    status: 'done',
    stateChangeSeq: 2,
    completionSeq: 2,
    unread: true,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 2000,
    updatedAt: 2000,
  }

  Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true })
  window.matchMedia = ((query: string) => ({
    matches: query.includes('max-width'),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() { return false },
  })) as typeof window.matchMedia
  window.history.replaceState(null, '', '#/c/7')

  let snapshotConversations: Array<typeof conv7 | typeof conv8> = [conv7, conv8]
  let pushEvent: ((chunk: Uint8Array) => void) | null = null

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (path === '/api/auth/status') return jsonResponse({ configured: true, authenticated: true })
    if (path === '/api/events') {
      return new Response(
        hangingEventStream((send) => {
          pushEvent = send
          send(
            encoder.encode(
              `event: snapshot\ndata: ${JSON.stringify({
                bootId: 'test-boot-dot',
                seq: 1,
                conversations: snapshotConversations,
                pendingAsks: [],
                plugins: [],
                ui: [],
              })}\n\n`,
            ),
          )
        }, { signal: init?.signal }),
        { status: 200 },
      )
    }
    if (path === '/api/profiles') return jsonResponse([{ id: 'assistant', name: 'Assistant' }])
    if (/^\/api\/conversations\/7(?:\?|$)/.test(path)) return jsonResponse({ ...conv7, entries: [], nextCursor: null })
    if (/^\/api\/conversations\/7\/artifacts(?:\?|$)/.test(path)) return jsonResponse([])
    return jsonResponse([])
  }) as typeof fetch

  const container = document.createElement('div')
  document.body.appendChild(container)
  let root: Root | undefined
  try {
    await act(async () => {
      root = createRoot(container)
      root.render(e(App, { connectionBannerDelayMs: 60_000 }))
    })
    await waitForCondition(() => container.querySelector('.mobile-nav-dot[data-tone="done"]') !== null)

    const toggleBtn = container.querySelector<HTMLButtonElement>('.mobile-nav-toggle')!
    assert.ok(toggleBtn !== null)
    assert.ok(toggleBtn.querySelector('.helmx-status-light.mobile-nav-dot[data-tone="done"]') !== null, 'hamburger prioritizes unread_done (green dot) while viewing working #7')
    assert.ok(toggleBtn.getAttribute('aria-label')?.includes('unread') === true)
    assert.ok(toggleBtn.getAttribute('aria-label')?.includes('running') === false, 'currently viewed working #7 is excluded from hamburger running count')

    // Remove unread_done #8 via SSE conversation.deleted; only viewed working #7 remains -> dot disappears while viewing #/c/7
    snapshotConversations = [conv7]
    await act(async () => {
      pushEvent?.(
        encoder.encode(
          `event: conversation.deleted\ndata: ${JSON.stringify({ seq: 2, event: { type: 'conversation.deleted', conversationId: 8 } })}\n\n`,
        ),
      )
    })
    await waitForCondition(() => container.querySelector('.mobile-nav-dot') === null)
    assert.ok(toggleBtn.querySelector('.mobile-nav-dot') === null, 'hamburger dot disappears when the only running conversation is currently viewed')

    // Navigating away from #/c/7 to standby #/a/assistant surfaces the running blue dot
    window.history.replaceState(null, '', '#/a/assistant')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => container.querySelector('.mobile-nav-dot[data-tone="working"]') !== null)
    assert.ok(toggleBtn.querySelector('.helmx-status-light.mobile-nav-dot[data-tone="working"]') !== null, 'leaving #/c/7 restores the working dot on the hamburger button')
  } finally {
    await act(async () => {
      root?.unmount()
    })
    container.remove()
    resetStandbyDrafts()
    globalThis.fetch = originalFetch
    window.matchMedia = originalMatchMedia
    Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true })
    window.history.replaceState(null, '', originalHash || '#')
  }
})
