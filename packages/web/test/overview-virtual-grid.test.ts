import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act } from 'react'
import { afterEach, test, vi } from 'vitest'
import { actClick, actEvent, actKey, actType, buttonByText, makeRect, stubResizeObserver, waitForCondition } from './helpers/dom-harness.js'
import { deferred, makeAsk } from './helpers/fixtures.js'
import { jsonOk, withFetchJson } from './helpers/fetch-stub.js'
import { getComposerDirtySummary } from '../src/conversation/conversation-stores.js'
import { clickMenuItem, getByRole } from './helpers/dom-interactions.js'
import { conv, disposeOverviewTestEnv, groupDirectoryFixture, installConversationMutationStub, overviewStore, setOverviewBatchMode, withOverview } from './helpers/overview-harness.js'

afterEach(disposeOverviewTestEnv)

async function withGrid(
  group: 'node' | 'status' | ReturnType<typeof overviewStore>,
  check: (container: HTMLElement, resize: (width: number) => Promise<void>, measure: (node: HTMLElement) => Promise<void>) => Promise<void>,
) {
  const store = typeof group === 'string' ? overviewStore({
    conversations: Array.from({ length: 300 }, (_, i) => conv({ id: i + 1, nodeId: group === 'node' ? `node-${i + 1}` : 'local' })),
    primaryTarget: { kind: 'overview', params: { group } },
  }) : group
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

async function moveFocus(key: string, expected: string) {
  await actKey(document.activeElement, key)
  assert.equal(focusedId(), expected, key)
}

test('总览共享窗口覆盖大量单卡分组，折叠裁切批量全选，跨窗口导航跳过已收起组', async () => {
  await withGrid('node', async container => {
    assert.equal(container.querySelectorAll('.helmx-virtual-rows').length, 1)
    const groups = container.querySelectorAll('.overview-section')
    assert.ok(groups.length > 1 && groups.length < 40)
    await setOverviewBatchMode(container, true)
    const bar = container.querySelector('.overview-batch-bar')!
    await actClick(buttons(container)[0])
    await act(async () => buttons(container)[0]!.focus())
    await actKey(document.activeElement, 'End')
    await actClick(document.activeElement, { shiftKey: true })
    assert.ok(bar.textContent?.includes('300 selected'))
    await actKey(document.activeElement, 'Home')
    await actClick(buttonByText(bar, 'Clear'))
    await actClick(buttonByText(bar, 'Select all'))
    assert.ok(bar.textContent?.includes('300 selected'))
    const second = container.querySelectorAll('.overview-section')[1]!
    await actClick(second.querySelector('.screen-section-toggle'))
    assert.ok(bar.textContent?.includes('299 selected'))
    assert.equal(buttons(second).length, 0)
    await act(async () => buttons(container)[0]!.focus())
    await moveFocus('ArrowDown', '#298')
    await moveFocus('End', '#1')
    assert.equal(document.activeElement?.getAttribute('aria-pressed'), 'true')
    await moveFocus('Home', '#300')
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
    await moveFocus('ArrowRight', '#299')
    assert.equal((await actKey(document.activeElement, 'ArrowDown', { altKey: true })).defaultPrevented, false)
    await moveFocus('ArrowDown', '#296')
    for (const width of [800, 1200]) {
      await resize(width)
      assert.equal(focusedId(), '#296')
    }
    await moveFocus('End', '#1')
    assert.ok(container.querySelector<HTMLElement>('.screen-host-body')!.scrollTop > 0)
    await moveFocus('ArrowUp', '#4')
    assert.equal(buttons(container).filter(b => b.tabIndex === 0).length, 1)
    await moveFocus('Home', '#300')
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

const wizard = makeAsk({ id: 'wizard', conversationId: 2, kind: 'question', inputSchema: {
  type: 'object', additionalProperties: false, properties: { first: { type: 'string' }, second: { type: 'string' } },
} })
const waiting = (id: number) => conv({ id, status: 'blocked', pendingAskCount: 1 })

test('总览切换范围重置选择，但回到同一审批保留未提交的回答', async () => {
  const store = overviewStore({ ...groupDirectoryFixture(), conversations: [1, 2, 3].map(waiting), pendingAsks: [wizard], primaryTarget: { kind: 'overview' } })
  await withOverview(store, async ({ container }) => {
    const step = () => container.querySelector<HTMLInputElement>('.ask-dock--question .ask-dock-step-panel:not([hidden]) input')
    const switchScope = (scope: string) => act(async () => { store.actions.openTarget({ kind: 'overview', params: { scope, fixed: '1' } }) })
    await actType(step()!, 'draft')
    await switchScope('independent')
    assert.ok(!step())
    await switchScope('groups:demo:teams/roster/b')
    assert.equal(step()?.value, 'draft')
  })
  assert.equal(getComposerDirtySummary().anyDirty, false)
})

test('总览审批跨行和排序保留分步答案、未完成的 JSON 和 SchemaForm，关闭后重开恢复待处理草稿，结算释放草稿', async () => {
  const json = makeAsk({ id: 'json', conversationId: 3, inputSchema: { type: 'object' } })
  const schema = makeAsk({ id: 'schema', conversationId: 1, inputSchema: {
    type: 'object', additionalProperties: false, properties: { count: { type: 'integer', title: 'Count' } },
  } })
  const note = makeAsk({ id: 'note', conversationId: 3, createdAt: 2 })
  const pendingAsks = [json, note, wizard, schema]
  const store = overviewStore({ conversations: [1, 2, 3, 4].map(waiting), pendingAsks, primaryTarget: { kind: 'overview' } })
  await withGrid(store, async (container, resize) => {
    const raw = () => container.querySelector<HTMLTextAreaElement>('.ask-dock textarea')!
    const count = () => container.querySelector<HTMLInputElement>('.ask-dock input[aria-label="Count"]')!
    const step = () => container.querySelector<HTMLInputElement>('.ask-dock--question .ask-dock-step-panel:not([hidden]) input')!
    const feedback = () => container.querySelector<HTMLInputElement>('.ask-dock--approval .ask-dock-step-panel input')!
    const toggle = () => actClick(container.querySelector('.overview-card-asks-toggle'))
    await toggle()
    await actType(feedback(), 'review')
    await actType(raw(), '{"draft":')
    await actType(count(), '42')
    await actType(step(), 'alpha')
    await actClick(container.querySelector('.ask-dock-step-nav-btn[aria-label="Next"]'))
    await actType(step(), 'beta')
    const check = () => {
      assert.equal(raw().value, '{"draft":')
      assert.equal(feedback().value, 'review')
      assert.equal(count().value, '42')
      assert.equal(step().value, 'beta')
      assert.equal(container.querySelector<HTMLInputElement>('.ask-dock-step-panel[hidden] input')!.value, 'alpha')
    }
    check()
    await resize(800)
    check()
    await resize(1200)
    check()
    const row = count().closest('[data-grid-row]')
    await act(async () => store.updateLive(prev => ({ ...prev, conversations: prev.conversations.map(c => c.id === 1 ? { ...c, pinned: true } : c) })))
    assert.ok(count().closest('[data-grid-row]') !== row)
    check()
    await toggle()
    assert.ok(!feedback())
    await toggle()
    check()
    await act(async () => store.updateLive(prev => ({ ...prev, pendingAsks: [wizard, schema] })))
    assert.deepEqual(getComposerDirtySummary().conversationIds, [1, 2])
    await act(async () => store.updateLive(prev => ({ ...prev, pendingAsks })))
    assert.equal(raw().value, '{}')
    assert.ok(!feedback())
    assert.equal(step().value, 'beta')
  })
  assert.equal(getComposerDirtySummary().anyDirty, false)
  await withOverview(store, ({ container }) => {
    assert.equal(container.querySelector('.ask-dock-step-counter')!.textContent, '1 / 2')
    assert.equal(container.querySelector<HTMLInputElement>('.ask-dock input[aria-label="Count"]')!.value, '42')
    assert.equal(container.querySelector<HTMLInputElement>('.ask-dock--question .ask-dock-step-panel:not([hidden]) input')!.value, 'alpha')
  })
})

test('总览审批只切换步骤后滚出虚拟窗口，重新挂载时保留进度', async () => {
  const store = overviewStore({
    conversations: [waiting(3), waiting(2), ...Array.from({ length: 200 }, (_, i) => conv({ id: i + 4 }))],
    pendingAsks: [wizard], primaryTarget: { kind: 'overview' },
  })
  await withGrid(store, async container => {
    const scroller = container.querySelector<HTMLElement>('.screen-host-body')!
    await actClick(container.querySelector('.ask-dock-step-nav-btn[aria-label="Next"]'))
    await act(async () => buttons(container)[0]!.focus())
    scroller.scrollTop = 9000
    await actEvent(scroller, new Event('scroll'))
    assert.ok(!container.querySelector('.ask-dock'))
    scroller.scrollTop = 0
    await actEvent(scroller, new Event('scroll'))
    assert.equal(container.querySelector('.ask-dock-step-counter')!.textContent, '2 / 2')
  })
})

test('总览重新分行时保留在途审批和返回的冲突锁', async () => {
  const reply = deferred<void>()
  const store = overviewStore({
    conversations: [waiting(1), waiting(2)], primaryTarget: { kind: 'overview' },
    pendingAsks: [makeAsk({ id: 'review', expectedStateSeq: 7 })],
  })
  await withFetchJson({ 'POST /api/asks/review/answer': async () => {
    await reply.promise
    return jsonOk({ error: { code: 'ask_state_conflict', message: 'Stale approval' } }, 409)
  } }, async stub => {
    await withGrid(store, async (container, resize) => {
      const submit = () => container.querySelector<HTMLButtonElement>('.ask-dock-submit-btn')!
      await actType(container.querySelector<HTMLInputElement>('.ask-dock input'), 'yes')
      await resize(800)
      await actClick(submit())
      assert.deepEqual(stub.calls[0]?.json, { answers: { confirm: 'yes' }, expectedStateSeq: 7 })
      await resize(360)
      assert.ok(submit().disabled)
      await act(async () => reply.resolve())
      await waitForCondition(() => !!container.querySelector('.ask-dock .callout-error'))
      await resize(800)
      assert.ok(submit().disabled && container.querySelector('.ask-dock')?.textContent?.includes('Stale approval'))
    })
  })
})

test('同一根下的搜索命中各自占用独立网格位置，首尾和相邻按键按实际会话移动', async () => {
  const store = overviewStore({ primaryTarget: { kind: 'overview', params: { q: 'report' } }, conversations: [
    conv({ id: 1, title: 'Plan' }), conv({ id: 2, parentConversationId: 1, title: 'Review' }),
    ...Array.from({ length: 300 }, (_, i) => conv({ id: i + 3, parentConversationId: 2, title: `Report ${i}` })),
  ] })
  await withGrid(store, async (container, resize) => {
    await resize(800)
    assert.ok(buttons(container).length < 90)
    await act(async () => buttons(container)[0]!.focus())
    assert.equal(focusedId(), '#302')
    await actKey(document.activeElement, 'ArrowRight')
    assert.ok(document.activeElement?.closest('.overview-card-actions'))
    await moveFocus('ArrowRight', '#301')
    await moveFocus('End', '#3')
    await moveFocus('ArrowUp', '#5')
    await moveFocus('Home', '#302')
    assert.equal(buttons(container).filter(b => b.tabIndex === 0).length, 1)
  })
})
