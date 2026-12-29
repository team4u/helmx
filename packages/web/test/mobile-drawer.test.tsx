import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { clickAndWait, dismissWithEscape, navigateHash } from './helpers/shell-interactions.js'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { moveHorizontalSwipe } from '@helmx/ui'
import { withMobileApp } from './helpers/mobile-app.js'
import {
  beginDrawerSwipe, drawerSwipeAction, hasActiveTextSelection, hasBlockingOverlay,
  isSwipeExcludedTarget, SWIPE_EDGE_GUARD_PX,
} from '../src/shell/mobile-drawer-gesture.js'
import { actClick, actKey, buttonByText, flushMacrotask, mustQuery, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import {
  actPointerDown,
  actSwipe,
  actTouch,
  dispatchTouch,
  getByRole,
  openListboxAndClick,
  openMenuAndClick,
  queryAllByRole,
  queryByRole,
} from './helpers/dom-interactions.js'
import { type RecordedFetchCall } from './helpers/fetch-stub.js'
import { makeConversation } from './helpers/fixtures.js'
import { archiveQueryResponse, groupDirectoryFixture } from './helpers/overview-harness.js'
import type { ConversationTreeQuery } from '@helmx/protocol/browser'
import { sendEvent } from './helpers/shell-api.js'

const { useMobileDrawerSwipe } = await import('../src/shell/use-mobile-drawer-swipe.js')
const { applyDocumentTheme, THEME_COLOR_DARK, THEME_COLOR_LIGHT } = await import('../src/lib/theme-preferences.js')

const e = React.createElement
const VISIBLE_AUTO = () => ({ overflowX: 'visible', touchAction: 'auto' })

const visibleButtons = (root: HTMLElement, skipNegativeTabIndex = false): HTMLElement[] =>
  Array.from(root.querySelectorAll<HTMLElement>('button:not([disabled])')).filter((el) => {
    if (skipNegativeTabIndex && el.tabIndex < 0) return false
    const s = getComputedStyle(el)
    return s.display !== 'none' && s.visibility !== 'hidden'
  })

test('drawer swipe rejects starts inside either screen edge guard', () => {
  for (const [x, activeSurface] of [[SWIPE_EDGE_GUARD_PX - 1, 'none'], [391 - SWIPE_EDGE_GUARD_PX, 'sidebar']] as const) {
    assert.equal(beginDrawerSwipe({ x, y: 300, timeMs: 0, viewportWidth: 390, activeSurface }), null)
  }
})

// Each release probes the same locked or cancelled session, including the short close and time cap.
test.each([
  ['open', 'none', 80, 100, [[96, 302, 140], [150, 306, 210]], 'open-sidebar', [[150, 306, 220, false, 'open-sidebar'], [135, 300, 220, false, null], [136, 300, 220, false, 'open-sidebar']]],
  ['close', 'sidebar', 240, 500, [[220, 302, 530]], 'close-sidebar', [[180, 304, 620, false, 'close-sidebar'], [205, 304, 620, false, null], [192, 300, 620, false, 'close-sidebar'], [193, 300, 620, false, null]]],
  ['wrong direction while open', 'sidebar', 100, 700, [[130, 300, 730]], null, []],
  ['wrong direction while closed', 'none', 280, 1000, [[260, 302, 1030]], null, []],
  ['vertical lock persists past 12px', 'none', 80, 0, [[85, 314, 40], [200, 314, 120]], null, [[200, 314, 140, false, null]]],
  ['long press past 220ms', 'none', 80, 0, [[100, 300, 260]], null, [[180, 300, 360, false, null]]],
  ['selection or timeout', 'none', 80, 0, [[100, 300, 50]], 'open-sidebar', [[170, 300, 160, true, null], [170, 300, 650, false, null]]],
] as const)('drawer swipe %s', (_, activeSurface, x, timeMs, moves, action, releases) => {
  let session = beginDrawerSwipe({ x, y: 300, timeMs, viewportWidth: 390, activeSurface })
  assert.ok(session)
  assert.deepEqual([session.canSwipeLeft ? 'sidebar' : 'none', session.phase, drawerSwipeAction(session)], [activeSurface, 'pending', null])
  for (const [x, y, timeMs] of moves) {
    session = moveHorizontalSwipe(session, { x, y, timeMs })
    assert.deepEqual([session.phase, drawerSwipeAction(session)], [action ? 'locked' : 'canceled', action])
  }
  for (const [x, y, timeMs, hasNonCollapsedSelection, expected] of releases) {
    assert.equal(drawerSwipeAction(session, { x, y, timeMs, hasNonCollapsedSelection }), expected)
  }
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
      '<div role="dialog" class="helmx-modal helmx-mobile-sheet helmx-tab-switcher task-view">Tasks</div>',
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
    host.innerHTML = `
      <div class="shell">
        <p>hello</p><div class="mermaid-body selectable"></div>
        <div class="custom-canvas"></div><div class="wide"></div>
        <div class="timeline-scroll"><p></p><div class="msg-md-table-scroll"></div></div>
        <div data-swipe-ignore></div>
        <div data-swipe-allow="true"><canvas></canvas><div data-swipe-ignore></div><textarea></textarea></div>
      </div>`
    const shell = mustQuery<HTMLElement>(host, '.shell')
    const target = (selector: string) => mustQuery<HTMLElement>(shell, selector)
    const touchNone = () => ({ overflowX: 'visible', touchAction: 'none' })
    assert.equal(isSwipeExcludedTarget(target('p').firstChild, shell, VISIBLE_AUTO), false)
    assert.equal(isSwipeExcludedTarget(target('.mermaid-body'), shell, VISIBLE_AUTO), false)
    assert.equal(isSwipeExcludedTarget(target('.custom-canvas'), shell, touchNone), true)
    assert.equal(isSwipeExcludedTarget(target('[data-swipe-ignore]'), shell, VISIBLE_AUTO), true)
    for (const tag of ['pre', 'table', 'input', 'textarea', 'select', 'canvas']) {
      const child = shell.appendChild(document.createElement(tag)).appendChild(document.createElement('span'))
      assert.equal(isSwipeExcludedTarget(child, shell, VISIBLE_AUTO), true, tag)
    }

    const wide = target('.wide'), stage = target('.timeline-scroll'), table = target('.msg-md-table-scroll')
    setScrollMetrics(wide, 600, 320)
    wide.scrollLeft = 0
    setScrollMetrics(stage, 600, 320)
    setScrollMetrics(table, 520, 320)
    const style = (el: Element) => ({
      overflowX: el === stage ? 'hidden' : el === table || el === wide ? 'auto' : 'visible', touchAction: 'auto',
    })
    assert.equal(isSwipeExcludedTarget(wide, shell, style), true)
    assert.equal(isSwipeExcludedTarget(target('.timeline-scroll p'), shell, style), false)
    assert.equal(isSwipeExcludedTarget(table, shell, style), true)

    const allowRoot = target('[data-swipe-allow]')
    for (const [selector, excluded] of [['canvas', false], ['[data-swipe-ignore]', true], ['textarea', true]] as const) {
      assert.equal(isSwipeExcludedTarget(mustQuery(allowRoot, selector), shell, touchNone), excluded, selector)
    }
    allowRoot.setAttribute('data-swipe-allow', 'false')
    assert.equal(isSwipeExcludedTarget(mustQuery(allowRoot, 'canvas'), shell, touchNone), true)

    assert.equal(hasActiveTextSelection({ getSelection: () => ({ isCollapsed: false, toString: () => 'selected' }) as Selection }), true)
    assert.equal(hasActiveTextSelection({ getSelection: () => ({ isCollapsed: true, toString: () => '' }) as Selection }), false)
  } finally {
    host.remove()
  }
})

test('useMobileDrawerSwipe hook: handles sidebar swipes and cancels on multi-touch, code blocks, or open dialogs', async () => {
  const originalWidth = window.innerWidth
  Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true })
  let sidebarOpens = 0, sidebarCloses = 0

  function Harness({ sidebarOpen }: { sidebarOpen: boolean }) {
    const ref = React.useRef<HTMLDivElement | null>(null)
    useMobileDrawerSwipe({
      containerRef: ref, enabled: true, sidebarOpen,
      onOpenSidebar: () => { sidebarOpens += 1 },
      onCloseSidebar: () => { sidebarCloses += 1 },
    })
    return e('div', { ref, className: 'test-shell' },
      e('p', { className: 'plain-text' }, 'body'),
      e('pre', { className: 'code-block' }, 'const x = 1'))
  }

  try {
    await withMountedRoot(e(Harness, { sidebarOpen: false }), async ({ container, rerender }) => {
      const plain = container.querySelector('.plain-text')!
      const code = container.querySelector('.code-block')!

      await actSwipe(plain, [[80, 300], [100, 301], [160, 302]], 100)
      assert.equal(sidebarOpens, 1)

      await actSwipe(code, [[80, 300], [100, 300], [160, 300]], 400)
      assert.equal(sidebarOpens, 1)

      dispatchTouch(plain, 'touchstart', [{ clientX: 80, clientY: 300 }], 700)
      dispatchTouch(plain, 'touchmove', [{ clientX: 100, clientY: 300 }, { clientX: 150, clientY: 320 }], 730)
      dispatchTouch(plain, 'touchend', [{ clientX: 170, clientY: 300 }], 800)
      assert.equal(sidebarOpens, 1)

      const dialog = document.createElement('div')
      dialog.setAttribute('role', 'dialog')
      document.body.appendChild(dialog)
      try {
        await actSwipe(plain, [[80, 300], [100, 300], [160, 300]], 900)
        assert.equal(sidebarOpens, 1)
      } finally { dialog.remove() }

      await rerender(e(Harness, { sidebarOpen: true }))
      await actSwipe(plain, [[220, 300], [200, 301], [150, 302]], 1400)
      assert.equal(sidebarCloses, 1)

      const tabDialog = document.createElement('div')
      tabDialog.setAttribute('role', 'dialog')
      tabDialog.className = 'helmx-modal helmx-modal-fullscreen task-view'
      container.querySelector('.test-shell')!.appendChild(tabDialog)
      try {
        await rerender(e(Harness, { sidebarOpen: false }))
        await actSwipe(tabDialog, [[100, 300], [120, 301], [170, 302]], 1600)
        assert.equal(sidebarOpens, 1)
      } finally { tabDialog.remove() }
    })
  } finally {
    Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true })
  }
})

test('App mobile shell: sidebar swipes, tab switcher buttons, and numberless hamburger status dot', async () => {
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

    const getTaskView = (): HTMLElement | null => shell.querySelector<HTMLElement>('.task-view')
    await actSwipe(shell, [[220, 320], [198, 321], [145, 322]], 400)
    assert.ok(!shell.classList.contains('sidebar-open') && getTaskView() === null && document.activeElement === toggleBtn)

    await actSwipe(stage, [[280, 320], [258, 321], [200, 322]], 700)
    assert.ok(getTaskView() === null && !shell.classList.contains('sidebar-open'))

    assert.ok(container.querySelector('.mobile-workspace-tab-btn') === null)
    const navTabsBtn = container.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-tabs"]')!
    navTabsBtn.focus()
    await actClick(navTabsBtn)
    const taskView = getTaskView()
    assert.ok(taskView !== null && !shell.classList.contains('sidebar-open') && hasBlockingOverlay(document))
    // 移动端复用同一个底部 MobileSheet：根节点即 role=dialog（portalContainer 仍挂在 shell 内），标题 Task view，Scope 分段默认落在「已打开」
    assert.ok(getByRole(document, 'dialog', { name: 'Task view' }) === taskView)
    assert.ok(taskView.querySelector('[data-task-scope="activity"]') !== null && taskView.querySelector('[data-task-scope="open"]') !== null)
    assert.ok(taskView.matches('[data-mode="open"]') && !taskView.matches('[data-mode="activity"]'))

    // 边界处不循环，向左滑动也不打开抽屉
    await actSwipe(taskView, [[280, 320], [256, 321], [195, 322]], 900)
    await flushMacrotask(0)
    assert.ok(getTaskView() === taskView && !shell.classList.contains('sidebar-open'))
    assert.ok(taskView.matches('[data-mode="open"]') && taskView.querySelector('.helmx-mobile-sheet-body') !== null)

    // 「活动」不再是二次弹窗：点击 Scope 分段在同层切到活动视图（不开命令面板、不收抽屉），再点「已打开」切回紧凑列表
    await clickAndWait(taskView.querySelector<HTMLElement>('[data-task-scope="activity"]'), () => taskView.matches('[data-mode="activity"]'))
    assert.ok(getTaskView() === taskView && !taskView.matches('[data-mode="open"]'))
    assert.ok(document.querySelector('.palette-modal') === null && !shell.classList.contains('sidebar-open') && hasBlockingOverlay(document))
    assert.ok(taskView.contains(document.activeElement))
    await clickAndWait(taskView.querySelector<HTMLElement>('[data-task-scope="open"]'), () => taskView.matches('[data-mode="open"]'))
    assert.ok(getTaskView() === taskView && !taskView.matches('[data-mode="activity"]') && taskView.querySelector('.helmx-mobile-sheet-body') !== null)

    const body = taskView.querySelector<HTMLElement>('.helmx-tab-switcher-item') ?? taskView.querySelector<HTMLElement>('.helmx-mobile-sheet-body')!
    const swipe = (node: HTMLElement, x: number, y: number) => actSwipe(node, [[180, 260], [x, y], [x, y]])
    await swipe(body, 213, 401)
    assert.ok(taskView.matches('[data-mode="open"]'))
    await swipe(body, 300, 262)
    assert.ok(taskView.matches('[data-mode="activity"]'))
    await swipe(taskView.querySelector<HTMLElement>('.helmx-mobile-sheet-body')!, 62, 259)
    assert.ok(taskView.matches('[data-mode="open"]') && getTaskView() === taskView)

    // Esc 关闭任务视图并把焦点还给底栏「标签页」触发按钮
    await dismissWithEscape(taskView, () => getTaskView() === null && document.activeElement === navTabsBtn)

    try {
      await act(async () => { document.documentElement.setAttribute('data-helmx-keyboard-open', 'true') })
      await waitForCondition(() => container.querySelector('.mobile-workspace-tab-btn') !== null)
      const tabBtn = container.querySelector<HTMLButtonElement>('.mobile-workspace-tab-btn')!
      tabBtn.focus()
      await actClick(tabBtn)
      const keyboardView = getTaskView()!
      await dismissWithEscape(keyboardView, () => getTaskView() === null && document.activeElement === tabBtn)
    } finally {
      await act(async () => document.documentElement.removeAttribute('data-helmx-keyboard-open'))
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
    for (const [from, shiftKey, to] of [
      [sidebar, false, first], [sidebar, true, last], [last, false, first], [first, true, last],
    ] as const) {
      await act(async () => from.focus())
      assert.equal((await actKey(from, 'Tab', { shiftKey })).defaultPrevented, true)
      assert.ok(document.activeElement === to)
    }

    assert.equal((await actKey(last, 'Escape')).defaultPrevented, true)
    sidebar = getSidebar()
    assert.ok(!shell.classList.contains('sidebar-open') && toggleBtn.getAttribute('aria-expanded') === 'false')
    assert.ok(sidebar.hasAttribute('inert') && sidebar.getAttribute('aria-hidden') === 'true' && !main.hasAttribute('inert') && main.getAttribute('aria-hidden') === null && document.activeElement === toggleBtn)

    await actClick(toggleBtn)
    sidebar = getSidebar()
    assert.ok(document.activeElement === sidebar && document.body.querySelector('.helmx-tooltip-content') === null)
    await actClick(sidebar.querySelector<HTMLButtonElement>('.mobile-sidebar-close')!)
    assert.ok(!shell.classList.contains('sidebar-open') && document.activeElement === toggleBtn)

    await actClick(toggleBtn)
    await actKey(getSidebar(), 'Escape')
    assert.ok(!shell.classList.contains('sidebar-open') && document.activeElement === toggleBtn)
    await actClick(toggleBtn)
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
    await actPointerDown(backdrop, { pointerType: 'mouse' })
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
      models: 'available',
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
      await openListboxAndClick(container.querySelector('.sidebar-topic-actions .new-topic-profile-trigger'), 'Coder')
      await waitStandbyFocus('coder', true)
      assert.ok(!main.hasAttribute('inert') && document.activeElement === standbyTa(container, 'coder') && document.activeElement !== toggleBtn)

      await act(async () => standbyTa(container, 'coder')!.blur())
      await actClick(toggleBtn)
      await actClick(container.querySelector('button.sidebar-new-topic-btn'))
      await waitStandbyFocus('coder', true)

      await navigateHash('#/overview', () => container.querySelector('button.overview-newtopic-btn') !== null)
      await openListboxAndClick(container.querySelector('button.overview-newtopic-btn')?.parentElement?.querySelector('.new-topic-profile-trigger'), 'Assistant')
      await waitStandbyFocus('assistant')

      await navigateHash('#/c/1', () => container.querySelector('[data-testid="mobile-nav-new"]') !== null)
      await actClick(container.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-new"]')!)
      await waitStandbyFocus('assistant')

      await actKey(window, 'k', { code: 'KeyK', ctrlKey: true })
      await waitForCondition(() =>
        document.querySelector('.palette-modal') !== null &&
        queryByRole(document.querySelector('.palette-listbox')!, 'option', { name: 'Open agent: Coder' }) !== null)
      const modal = document.querySelector<HTMLElement>('.palette-modal')!
      const coderIdx = queryAllByRole(document.querySelector('.palette-listbox')!, 'option', { selector: '[role="option"][data-idx]' })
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

test('手机侧栏与总览在项目待命页实际聚焦输入框', async () => {
  const { plugins, uiContributions, pluginDocs } = groupDirectoryFixture()
  await withMobileApp({
    hash: '#/overview?sp.scope=groups%3Ademo%3Ateams%2Froster%2Fb',
    matchMedia: (q) => q.includes('max-width') || q === '(hover: none) and (pointer: coarse)',
    profiles: [{ id: 'assistant', name: 'Assistant' }, { id: 'coder', name: 'Coder' }],
    models: 'available',
    contributions: {
      plugins, ui: uiContributions,
      pluginDocs: [{ pluginId: 'demo:teams', name: 'roster', value: pluginDocs['demo:teams/roster'] }],
    },
  }, async ({ container }) => {
    const focused = (profile: string) => document.activeElement === container.querySelector(`.agent-standby-pane[data-agent="${profile}"] [data-composer-draft-managed="true"]`)
    await waitForCondition(() => !!container.querySelector('.overview-scoped-newtopic-btn'))
    await openListboxAndClick(container.querySelector('.overview-scoped-newtopic-btn')?.parentElement?.querySelector('.new-topic-profile-trigger'), 'Assistant')
    await waitForCondition(() => focused('assistant'))
    assert.match(window.location.hash, /^#\/a\/assistant\/scope\/demo:teams\/b\?draft=[a-f0-9]{32}$/)
    await actClick(container.querySelector<HTMLButtonElement>('.mobile-nav-toggle')!)
    await actClick(container.querySelector('.sidebar-filter-toggle'))
    await openListboxAndClick(container.querySelector('[aria-label="Filter by project"]'), 'Alpha')
    assert.ok(container.querySelector('.sidebar-open'))
    await clickAndWait(container.querySelector('.sidebar-new-topic-btn'), () => focused('coder') && !container.querySelector('.sidebar-open'))
    assert.match(window.location.hash, /^#\/a\/coder\/scope\/demo:teams\/a\?draft=[a-f0-9]{32}&node=remote&cwd=%2Fwork%2Ftools$/)
  })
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
      { width: 760, height: 900, bootId: 'tablet-test', matchMedia: (q) => q === '(max-width: 860px)', models: 'available', appProps: { connectionBannerDelayMs: 60_000 } },
      async ({ container }) => {
        await waitForCondition(() => container.querySelector('.helmx-shell') !== null && container.querySelector('[data-composer-draft-managed="true"]') !== null)
        const shell = container.querySelector<HTMLElement>('.helmx-shell')!
        assert.equal(container.querySelector<HTMLElement>('[data-composer-draft-managed="true"]')!.getAttribute('enterkeyhint'), 'send')

        const now = performance.now()
        await actTouch(shell, 'touchstart', [{ clientX: 80, clientY: 220 }])
        await flushMacrotask(10)
        await actTouch(shell, 'touchmove', [{ clientX: 110, clientY: 222 }])
        await actTouch(shell, 'touchmove', [{ clientX: 190, clientY: 224 }])
        await actTouch(shell, 'touchend', [{ clientX: 190, clientY: 224 }])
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

test('手机保留总览标签，切走后收到完成事件，返回时与底栏绿灯一致', async () => {
  const bootId = 'mobile-overview'
  const working = makeConversation({ id: 7, title: 'Live task', status: 'working', stateChangeSeq: 1 })
  const other = makeConversation({ id: 8, title: 'Another task', status: 'working' })
  const done = { ...working, status: 'done' as const, unread: true, stateChangeSeq: 2, completionSeq: 1 }
  let conversations = [working, other]
  let send: ((chunk: Uint8Array) => void) | undefined
  let reads = 0
  await withMobileApp({ hash: '#/overview', bootId, conversations, onSseSend: push => { send = push }, extraRoutes: [
    { match: '/api/conversations/query', method: 'POST', respond: ({ json }: RecordedFetchCall) => {
      reads++
      return archiveQueryResponse(json as ConversationTreeQuery, { bootId, conversations, seq: conversations[0]!.stateChangeSeq })
    } },
    { match: /^\/api\/conversations\/8(?:\?|$)/, respond: { ...other, entries: [], nextCursor: null } },
  ] }, async ({ container }) => {
    const overview = () => container.querySelector('.conversation-overview')
    await waitForCondition(() => overview()?.querySelectorAll('.overview-card').length === 2)
    const first = overview()
    await navigateHash('#/c/8', () => !!container.querySelector('.conversation-window-stage:not(.is-idle) .composer-textarea'))
    const hiddenReads = reads
    conversations = [done, other]
    await act(async () => { sendEvent(send, 2, { type: 'conversation.upsert', conversation: done }) })
    await waitForCondition(() => !!container.querySelector('.mobile-bottom-nav-dot[data-tone="done"]'))
    assert.equal(reads, hiddenReads)
    await actClick(container.querySelector('[data-testid="mobile-nav-chats"]'))
    await waitForCondition(() => !!overview()?.querySelector('[data-group-key="bucket:unread_done"] [data-conversation-id="7"] .status-dot-done'))
    assert.ok(overview() === first)
    assert.equal(overview()?.querySelectorAll('[data-group-key="bucket:running"] .overview-card').length, 1)
  })
})

test('App mobile hamburger attention dot: prioritizes unread done over running and excludes currently viewed conversation', async () => {
  const conv7 = makeConversation({ id: 7, title: '正在跑的任务', status: 'working', stateChangeSeq: 1, completionSeq: 1, createdAt: 1000, updatedAt: 1000 })
  const conv8 = makeConversation({ id: 8, title: '已完成未读任务', status: 'done', stateChangeSeq: 2, completionSeq: 2, unread: true, createdAt: 2000, updatedAt: 2000 })
  let pushEvent: ((chunk: Uint8Array) => void) | undefined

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

      await act(async () => { sendEvent(pushEvent, 2, { type: 'conversation.deleted', conversationId: 8 }) })
      await waitForCondition(() => container.querySelector('.mobile-nav-dot') === null)

      await navigateHash('#/a/assistant', () => container.querySelector('.mobile-nav-dot[data-tone="working"]') !== null)
      assert.ok(toggleBtn.querySelector('.helmx-status-light.mobile-nav-dot[data-tone="working"]') !== null)
    },
  )
})

test('mobile sidebar drawer: Undo toast stays inside Radix modal FocusScope without aria-hidden, supports Tab/Enter/Escape priority, swipe guard, and survives drawer close/reopen without remount', async () => {
  let seq = 1
  let currentConv = makeConversation({ id: 7, title: '待归档会话', status: 'done', tags: [], stateChangeSeq: 1, completionSeq: 1, createdAt: 1000, updatedAt: 1000 })
  const patchPayloads: Array<{ tags?: string[]; expectedStateSeq?: number }> = []
  let pushEvent: ((chunk: Uint8Array) => void) | undefined

  const assertNoHiddenAncestor = (el: HTMLElement): void => {
    for (let cur: HTMLElement | null = el; cur !== null && cur !== document.body; cur = cur.parentElement) {
      assert.equal(cur.getAttribute('aria-hidden'), null)
      assert.equal(cur.getAttribute('data-aria-hidden'), null)
      assert.equal(cur.hasAttribute('inert'), false)
    }
  }
  const triggerRowArchive = async (sidebar: HTMLElement): Promise<void> => {
    await waitForCondition(() => sidebar.querySelector<HTMLButtonElement>('.nav-item-row-actions button') !== null)
    await openMenuAndClick(sidebar.querySelector<HTMLButtonElement>('.nav-item-row-actions button')!, /Archive|归档/i)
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
          sendEvent(pushEvent, seq, { type: 'conversation.upsert', conversation: currentConv })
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
      assert.equal((await actKey(toastCloseBtn, 'Tab')).defaultPrevented, true)
      assert.ok(document.activeElement === firstBtn)
      assert.equal((await actKey(firstBtn, 'Tab', { shiftKey: true })).defaultPrevented, true)
      assert.ok(document.activeElement === toastCloseBtn)

      await act(async () => { undoBtn.focus() })
      await actClick(undoBtn)
      await waitForCondition(() => patchPayloads.length === 2 && document.querySelector('[data-helmx-toast-overlay] .toast-custom-action-btn') === null)
      assert.ok(shell.classList.contains('sidebar-open') && main.hasAttribute('inert') && main.getAttribute('aria-hidden') === 'true')
      assert.deepEqual(patchPayloads[1]?.tags, [])
      const postUndoCloseBtn = container.querySelector<HTMLButtonElement>('[data-helmx-toast-overlay] .toast-close-btn')
      if (postUndoCloseBtn !== null) {
        await clickAndWait(postUndoCloseBtn, () => document.querySelector('[data-helmx-toast-overlay]') === null)
      }

      await triggerRowArchive(sidebar)
      const secondUndoBtn = container.querySelector<HTMLButtonElement>('[data-helmx-toast-overlay] .toast-custom-action-btn')!
      await act(async () => { secondUndoBtn.focus() })
      assert.ok(document.activeElement === secondUndoBtn)
      assert.equal((await actKey(secondUndoBtn, 'Escape')).defaultPrevented, true)
      await waitForCondition(() => document.querySelector('[data-helmx-toast-overlay]') === null)
      assert.ok(shell.classList.contains('sidebar-open') && document.activeElement === sidebar)

      patchPayloads.length = 0
      seq += 1
      currentConv = { ...currentConv, tags: [], stateChangeSeq: seq, updatedAt: 1000 + seq * 100 }
      await act(async () => { sendEvent(pushEvent, seq, { type: 'conversation.upsert', conversation: currentConv }) })
      await waitForCondition(() => sidebar.querySelector('.nav-item-row-actions button') !== null)

      await triggerRowArchive(sidebar)
      const persistedOverlay = container.querySelector<HTMLElement>('[data-helmx-toast-overlay]')!
      const persistedItem = persistedOverlay.querySelector<HTMLElement>('.toast-item')!
      const backdrop = container.querySelector<HTMLElement>('.sidebar-backdrop')!
      await actPointerDown(backdrop, { pointerType: 'mouse' })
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
      assert.equal((await actKey(sidebar, 'Escape')).defaultPrevented, true)
      assert.ok(!shell.classList.contains('sidebar-open') && document.activeElement === toggleBtn)
    },
  )
})
