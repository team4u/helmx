import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act } from 'react'
import { afterEach, test, vi } from 'vitest'
import { actClick, actEvent, actKey, buttonByText, makeRect, stubResizeObserver, waitForCondition } from './helpers/dom-harness.js'
import { clickMenuItem, getByRole } from './helpers/dom-interactions.js'
import { conv, disposeOverviewTestEnv, installConversationMutationStub, overviewStore, setOverviewBatchMode, withOverview } from './helpers/overview-harness.js'

afterEach(disposeOverviewTestEnv)

async function withGrid(group: 'node' | 'status', check: (container: HTMLElement, resize: (width: number) => Promise<void>, measure: (node: HTMLElement) => Promise<void>) => Promise<void>) {
  const store = overviewStore({
    conversations: Array.from({ length: 300 }, (_, i) => conv({ id: i + 1, nodeId: group === 'node' ? `node-${i + 1}` : 'local' })),
    primaryTarget: { kind: 'overview', params: { group } },
  })
  const style = document.createElement('style')
  style.textContent = '.screen-host-body { overflow-y: auto; }'
  document.head.append(style)
  const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(480)
  const rowHeight = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100)
  const observer = stubResizeObserver()
  const originalObserver = window.ResizeObserver
  window.ResizeObserver = ResizeObserver
  try {
    await withOverview(store, async ({ container }) => {
      const grid = container.querySelector<HTMLElement>('.overview-sections')!
      const scroller = container.querySelector<HTMLElement>('.screen-host-body')!
      Object.defineProperty(scroller, 'scrollHeight', { get: () => Number.parseFloat(grid.querySelector<HTMLElement>('.helmx-virtual-rows')!.style.height) })
      await check(container, async width => {
        grid.getBoundingClientRect = () => makeRect({ width, height: grid.scrollHeight })
        await act(async () => observer.triggerEl(grid))
      }, async node => { await act(async () => observer.triggerEl(node)) })
    })
  } finally {
    window.ResizeObserver = originalObserver
    observer.restore()
    rowHeight.mockRestore()
    height.mockRestore()
    style.remove()
  }
}

const buttons = (scope: ParentNode) => [...scope.querySelectorAll<HTMLButtonElement>('.overview-card-open')]
const focusedId = () => document.activeElement?.closest('.overview-card-open')?.querySelector('.overview-card-id')?.textContent

test('总览共享窗口覆盖大量单卡分组，折叠裁切批量全选，跨窗口导航跳过已收起组', async () => {
  await withGrid('node', async container => {
    assert.equal(container.querySelectorAll('.helmx-virtual-rows').length, 1)
    const groups = container.querySelectorAll('.overview-section')
    assert.ok(groups.length > 1 && groups.length < 40)
    await setOverviewBatchMode(container, true)
    const bar = container.querySelector('.overview-batch-bar')!
    await actClick(buttonByText(bar, 'Select all'))
    assert.ok(bar.textContent?.includes('300 selected'))
    await actClick(groups[1]!.querySelector('.screen-section-toggle'))
    assert.ok(bar.textContent?.includes('299 selected'))
    assert.equal(buttons(groups[1]!).length, 0)
    await act(async () => buttons(container)[0]!.focus())
    await actKey(document.activeElement, 'ArrowDown')
    assert.equal(focusedId(), '#298')
    await actKey(document.activeElement, 'End')
    assert.equal(focusedId(), '#1')
    assert.equal(document.activeElement?.getAttribute('aria-pressed'), 'true')
    await actKey(document.activeElement, 'Home')
    assert.equal(focusedId(), '#300')
    assert.ok(container.querySelectorAll('.overview-section').length < 40)
  })
})

test('总览按实测宽度分排，保留操作区按键、跨窗口单停靠点和修饰键透传', async () => {
  await withGrid('status', async (container, resize) => {
    const firstRow = () => container.querySelector('.overview-grid')!
    await resize(800)
    assert.equal(buttons(firstRow()).length, 2)
    await resize(1200)
    assert.equal(buttons(firstRow()).length, 3)
    assert.ok(buttons(container).length < 90)
    await act(async () => buttons(container)[0]!.focus())
    await actKey(document.activeElement, 'ArrowRight')
    assert.ok(document.activeElement?.closest('.overview-card-actions'))
    await actKey(document.activeElement, 'ArrowRight')
    assert.equal(focusedId(), '#299')
    assert.equal((await actKey(document.activeElement, 'ArrowDown', { altKey: true })).defaultPrevented, false)
    await actKey(document.activeElement, 'ArrowDown')
    assert.equal(focusedId(), '#296')
    await resize(800)
    assert.equal(focusedId(), '#296')
    await resize(1200)
    assert.equal(focusedId(), '#296')
    await actKey(document.activeElement, 'End')
    assert.equal(focusedId(), '#1')
    assert.ok(container.querySelector<HTMLElement>('.screen-host-body')!.scrollTop > 0)
    await actKey(document.activeElement, 'ArrowUp')
    assert.equal(focusedId(), '#4')
    assert.equal(buttons(container).filter(b => b.tabIndex === 0).length, 1)
    await actKey(document.activeElement, 'Home')
    assert.equal(focusedId(), '#300')
    const toggle = container.querySelector<HTMLButtonElement>('.screen-section-toggle')!
    await act(async () => toggle.focus())
    await actClick(toggle)
    assert.equal(buttons(container).length, 0)
    assert.ok(document.activeElement === toggle)
    await actClick(toggle)
    assert.ok(document.activeElement === toggle && buttons(container).length > 0)
  })
})

test('总览滚动不卸载焦点卡、右键菜单及后续删除确认框', async () => {
  const stub = installConversationMutationStub()
  try {
    await withGrid('status', async container => {
      const scroller = container.querySelector<HTMLElement>('.screen-host-body')!
      const scroll = async (top: number) => {
        scroller.scrollTop = top
        await actEvent(scroller, new Event('scroll'))
      }
      const [first, focused, menuTrigger, other] = buttons(container)
      await act(async () => focused!.focus())
      await actEvent(menuTrigger!, new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 80, clientY: 50 }))
      await scroll(9000)
      assert.ok(!first!.isConnected && !other!.isConnected && focused!.isConnected && menuTrigger!.isConnected)
      assert.ok(document.querySelector('[role="menu"]'))
      await clickMenuItem(getByRole(document.body, 'menuitem', { name: 'Delete conversation' }))
      await waitForCondition(() => !!document.querySelector('[role="alertdialog"]'))
      const dialog = document.querySelector('[role="alertdialog"]')!
      await scroll(16000)
      assert.ok(dialog.isConnected && menuTrigger!.isConnected)
      await actClick(buttonByText(dialog, 'Cancel'))
      assert.deepEqual(stub.deletes, [])
    })
  } finally { stub.restore() }
})


test('总览以整排实际高度定位下一排，卡片增高和收起后重新测量', async () => {
  await withGrid('status', async (container, resize, measure) => {
    await resize(800)
    const first = container.querySelector<HTMLElement>('[data-virtual-index="0"]')!
    const second = container.querySelector<HTMLElement>('[data-virtual-index="1"]')!
    assert.equal(buttons(first).length, 2)
    for (const height of [287, 129]) {
      Object.defineProperty(first, 'offsetHeight', { configurable: true, value: height })
      await measure(first)
      assert.equal(second.style.top, `${height}px`)
    }
  })
})
