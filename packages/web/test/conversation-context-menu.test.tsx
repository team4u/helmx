/**
 * 宿主会话右键菜单端到端单测（侧栏根会话行 + 子代理行 + `#/overview` 总览卡 + 零动作门控）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { TooltipProvider, useContextMenuTrigger } from '@helmx/ui'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { hasConversationRowActions } from '../src/overview/conversation-item-model.js'
import { actClick, actKey, ensureHappyDom, flushMacrotask, flushMicrotasks, makeRect, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { deferred } from './helpers/fixtures.js'
import { batchScenarioStore, cardById, conv, disposeOverviewTestEnv, installConversationMutationStub, mountOverview, overviewSettle, overviewStore } from './helpers/overview-harness.js'

ensureHappyDom()
const e = React.createElement
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { HostStoreProviders, withStoreRoot } = await import('./helpers/host-store.js')
const { useHelmxStore } = await import('../src/lib/store-context.js')
const { SidebarConversationList } = await import('../src/shell/SidebarConversationList.js')
const { ConversationRowActionsMenu } = await import('../src/ui/ConversationRowActionsMenu.js')

const EMPTY_VIEWED = new Set<number>()
const ConnectedSidebarList = () => e(SidebarConversationList, { store: useHelmxStore(), background: new Map(), viewedConversationIds: EMPTY_VIEWED })

const menuItems = () => [...document.body.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')]
const menuLabels = () => menuItems().map((el) => (el.querySelector('.helmx-dropdown-item-label')?.textContent ?? el.textContent ?? '').trim())
const menuCount = () => document.body.querySelectorAll('[role="menu"]').length
const rightClick = async (target: Element, init: MouseEventInit = {}) => {
  const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 88, clientY: 64, ...init })
  await act(async () => target.dispatchEvent(ev)); await flushMicrotasks(); return ev
}
const openMoreMenu = async (row: Element) => {
  const btn = row.querySelector<HTMLButtonElement>('.nav-item-row-actions button[aria-haspopup="menu"]')!
  await act(async () => btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })))
  await flushMicrotasks()
}
const dismissMenu = async () => {
  const menu = document.body.querySelector<HTMLElement>('[role="menu"]')
  if (!menu) return
  await actKey(menu, 'Escape')
  await waitForCondition(() => document.body.querySelector('[role="menu"]') === null)
  await flushMacrotask(0)
}
async function withSidebarList(conversations: ConversationSummary[], fn: (ctx: { store: ReturnType<typeof overviewStore>; container: HTMLElement }) => Promise<void>) {
  const store = overviewStore({ conversations, primaryTarget: { kind: 'conversation', conversationId: conversations[0]?.id ?? 1 } })
  await withMountedRoot(e(HostStoreProviders, { value: store }, e(TooltipProvider, null, e(ConnectedSidebarList))), ({ container }) => fn({ store, container }))
}

afterEach(() => disposeOverviewTestEnv())

test('SidebarConversationList: root/descendant menus, shared ··· state, delete dialog, loading state, and input/selection/Shift+F10/batch guards', async () => {
  const stub = installConversationMutationStub()
  try {
    await withSidebarList(
      [conv({ id: 1, title: '根会话 A', createdAt: 9000, updatedAt: 9000 }), conv({ id: 11, parentConversationId: 1, title: '子代理 Alpha', status: 'blocked', createdAt: 9100, updatedAt: 9200 })],
      async ({ store, container }) => {
        const rootBtn = container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="根会话 A"]')!
        const rootRow = rootBtn.closest<HTMLElement>('.nav-item.sidebar-overview-item')!
        const descRow = container.querySelector<HTMLButtonElement>('.sidebar-overview-descendant button.nav-open[title="子代理 Alpha"]')!.closest<HTMLElement>('.nav-item.sidebar-overview-descendant')!

        assert.equal((await rightClick(rootRow)).defaultPrevented, true)
        assert.ok(rootRow.getAttribute('data-context-menu-open') === 'true' && descRow.getAttribute('data-context-menu-open') === null)
        for (const l of ['Open in right panel', 'Archive conversation', 'Delete conversation']) assert.ok(menuLabels().includes(l))
        await dismissMenu()
        assert.ok(rootRow.getAttribute('data-context-menu-open') === null && document.activeElement === rootBtn)

        assert.equal((await rightClick(descRow, { clientX: 96, clientY: 112 })).defaultPrevented, true)
        assert.ok(descRow.getAttribute('data-context-menu-open') === 'true' && menuLabels().includes('Open in right panel') && !menuLabels().includes('Archive conversation'))
        await actClick(menuItems().find((el) => el.textContent?.includes('Open in right panel'))!); await flushMacrotask(0)
        assert.deepEqual(store.getNavSlice().rightTarget, { kind: 'conversation', conversationId: 11 })

        await openMoreMenu(rootRow); assert.equal(menuCount(), 1)
        await rightClick(rootRow, { clientX: 120, clientY: 80 })
        assert.ok(menuCount() === 1 && rootRow.getAttribute('data-context-menu-open') === 'true')

        await actClick(menuItems().find((el) => el.textContent?.includes('Delete conversation'))!); await flushMacrotask(0)
        const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!
        assert.ok(dialog && document.activeElement !== rootBtn)
        assert.ok(!(await rightClick(dialog, { clientX: 200, clientY: 200 })).defaultPrevented && menuCount() === 0)
        await actClick([...dialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Delete conversation')!)
        await overviewSettle(); assert.deepEqual(stub.deletes, [1])
      },
    )
  } finally { stub.restore() }

  // Shared archiving loading state across right-click and ··· menu
  const patchGate = deferred<Response>()
  const patches: Array<{ url: string; tags?: string[] }> = []
  await withFetchStub(async (input, init) => {
    const url = String(input)
    if (/^\/api\/conversations\/\d+$/.test(url) && init?.method === 'PATCH') {
      patches.push({ url, tags: init.body ? (JSON.parse(String(init.body)) as { tags?: string[] }).tags : undefined })
      return patchGate.promise
    }
    return jsonOk({})
  }, async () => {
    await withSidebarList([conv({ id: 5, title: '待归档会话', createdAt: 9000, updatedAt: 9000 })], async ({ container }) => {
      const rootRow = container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="待归档会话"]')!.closest<HTMLElement>('.nav-item.sidebar-overview-item')!
      await rightClick(rootRow, { clientX: 60, clientY: 50 })
      await actClick(menuItems().find((el) => el.textContent?.includes('Archive conversation'))!); await flushMacrotask(0)
      assert.ok(patches.length === 1 && patches[0]?.tags?.includes(ARCHIVED_TAG))
      await openMoreMenu(rootRow)
      assert.equal(menuItems().find((el) => el.textContent?.includes('Archive conversation'))!.getAttribute('aria-disabled'), 'true')
      await act(async () => patchGate.resolve(jsonOk({ id: 5, tags: [ARCHIVED_TAG] })))
      await overviewSettle(); await flushMacrotask(0); assert.equal(menuCount(), 0)
    })
  })

  // Guards: Shift+Right-click, editable target, text selection, Shift+F10, batch mode
  await withSidebarList([conv({ id: 2, title: '护栏验证会话', createdAt: 9000, updatedAt: 9000 })], async ({ container }) => {
    const rootBtn = container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="护栏验证会话"]')!
    const rootRow = rootBtn.closest<HTMLElement>('.nav-item.sidebar-overview-item')!
    assert.ok(!(await rightClick(rootRow, { shiftKey: true })).defaultPrevented && menuCount() === 0)

    const input = document.createElement('input'); rootRow.appendChild(input)
    assert.equal((await rightClick(input)).defaultPrevented, false); input.remove()

    const range = document.createRange()
    range.setStart(rootBtn.querySelector('.nav-item-label')!.firstChild!, 0)
    range.setEnd(rootBtn.querySelector('.nav-item-label')!.firstChild!, 2)
    window.getSelection()?.removeAllRanges(); window.getSelection()?.addRange(range)
    assert.equal((await rightClick(rootRow)).defaultPrevented, false)
    window.getSelection()?.removeAllRanges()

    rootBtn.getBoundingClientRect = () => makeRect({ left: 24, top: 50, width: 200, height: 32 })
    assert.equal((await rightClick(rootBtn, { button: 0, shiftKey: true, clientX: 0, clientY: 0 })).defaultPrevented, true)
    const anchor = document.body.querySelector<HTMLElement>('.helmx-context-menu-anchor')!
    assert.deepEqual([anchor.style.getPropertyValue('--helmx-context-x'), anchor.style.getPropertyValue('--helmx-context-y')], ['24px', '82px'])
    await dismissMenu(); assert.ok(document.activeElement === rootBtn)

    await actClick(container.querySelector<HTMLButtonElement>('button.sidebar-batch-toggle')!)
    assert.ok(rootRow.classList.contains('is-batch-mode') && !(await rightClick(rootRow)).defaultPrevented && menuCount() === 0)
  })
})

test('ConversationOverview card right-click & ConversationRowActionsMenu zero-action gate', async () => {
  const stub = installConversationMutationStub()
  const mounted = await mountOverview(batchScenarioStore())
  try {
    const humanCard = cardById(mounted.container, 1)!, helmxCard = cardById(mounted.container, 4)!
    const humanOpen = humanCard.querySelector<HTMLButtonElement>('.overview-card-open')!

    assert.equal((await rightClick(humanCard, { clientX: 150, clientY: 120 })).defaultPrevented, true)
    assert.equal(humanCard.getAttribute('data-context-menu-open'), 'true')
    for (const l of ['Open in right panel', 'Archive conversation', 'Delete conversation']) assert.ok(menuLabels().includes(l))
    await dismissMenu()
    assert.ok(humanCard.getAttribute('data-context-menu-open') === null && document.activeElement === humanOpen)

    await rightClick(humanCard, { clientX: 150, clientY: 120 })
    await actClick(menuItems().find((el) => el.textContent?.includes('Archive conversation'))!)
    await overviewSettle()
    assert.ok(stub.patches.length === 1 && stub.patches[0]?.id === 1 && stub.patches[0]?.tags?.includes(ARCHIVED_TAG))

    await rightClick(helmxCard, { clientX: 300, clientY: 120 })
    assert.ok(menuLabels().includes('Open in right panel') && !menuLabels().includes('Archive conversation') && menuLabels().includes('Delete conversation'))
    await actClick(menuItems().find((el) => el.textContent?.includes('Delete conversation'))!); await flushMacrotask(0)
    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!
    assert.ok(dialog && document.activeElement !== helmxCard.querySelector('.overview-card-open'))
    await actClick([...dialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Cancel')!); await flushMacrotask(0)

    assert.ok(!(await rightClick(humanCard, { shiftKey: true })).defaultPrevented && menuCount() === 0)
    await actClick(mounted.container.querySelector<HTMLButtonElement>('.overview-batch-toggle')!)
    assert.ok(!(await rightClick(humanCard)).defaultPrevented && menuCount() === 0)
  } finally { await mounted.unmount(); stub.restore() }

  // Zero-action gate
  const helmxConv = conv({ id: 77, ownedBy: 'helmx', status: 'working' })
  assert.equal(hasConversationRowActions({ conversation: helmxConv, enableDelete: false, prependItemsCount: 0 }), false)
  function ZeroRow() {
    const has = hasConversationRowActions({ conversation: helmxConv, enableDelete: false, prependItemsCount: 0 })
    const ctx = useContextMenuTrigger({ returnFocusSelector: '.nav-open', disabled: !has })
    return e('div', { className: 'zero-action-row', ...ctx.triggerProps }, e('button', { type: 'button', className: 'nav-open' }, helmxConv.title), e(ConversationRowActionsMenu, { conversation: helmxConv, contextMenu: ctx.menuProps }))
  }
  await withStoreRoot(overviewStore({ conversations: [helmxConv] }), e(ZeroRow), async ({ container }) => {
    const row = container.querySelector<HTMLElement>('.zero-action-row')!
    assert.ok(!row.querySelector('button[aria-haspopup="menu"]') && !(await rightClick(row)).defaultPrevented && menuCount() === 0)
  })
})
