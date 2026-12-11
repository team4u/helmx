/**
 * 宿主会话右键菜单端到端单测（侧栏根会话行 + 子代理行 + `#/overview` 总览卡 + 零动作门控）：
 * 1. 单份菜单 JSX + 单份业务 state：左键 `···` 与右键整行/整卡共享同一套菜单项、归档 loading 态、
 *    删除 `<ConfirmDialog>` 及互斥开合（打开右键自动关闭 `···`）；
 * 2. 严格门控：批量模式禁用、无动作会话不拦截、根/子行各自独立且不冒泡串行、
 *    可编辑输入 / 文本选区 / `Shift+右键` 自动放行浏览器原生菜单、Portal 内右键不冒泡重开行菜单；
 * 3. 键盘 `ContextMenu` / `Shift+F10` 坐标锚定与 `Esc` 焦点归还（归还至 `.nav-open` / `.overview-card-open`，
 *    触发 `<ConfirmDialog>` 时不把焦点抢回原行）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { TooltipProvider, useContextMenuTrigger } from '@helmx/ui'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { hasConversationRowActions } from '../src/overview/conversation-item-model.js'
import {
  ensureHappyDom,
  flushMacrotask,
  flushMicrotasks,
  waitForCondition,
} from './helpers/dom-harness.js'
import {
  batchScenarioStore,
  cardById,
  conv,
  disposeOverviewTestEnv,
  installConversationMutationStub,
  mountOverview,
  overviewSettle,
  overviewStore,
} from './helpers/overview-harness.js'

ensureHappyDom()

const e = React.createElement
;(globalThis as Record<string, unknown>).React = React
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

const { createRoot } = await import('react-dom/client')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { useHelmxStore } = await import('../src/lib/store-context.js')
const { SidebarConversationList } = await import('../src/shell/SidebarConversationList.js')
const { ConversationRowActionsMenu } = await import('../src/ui/ConversationRowActionsMenu.js')

const EMPTY_VIEWED = new Set<number>()

function ConnectedSidebarConversationList(): React.ReactNode {
  const store = useHelmxStore()
  return e(SidebarConversationList, {
    store,
    background: new Map(),
    viewedConversationIds: EMPTY_VIEWED,
  })
}

function menuItemsInDom(): HTMLElement[] {
  return [...document.body.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')]
}

function menuLabelsInDom(): string[] {
  return menuItemsInDom().map((el) =>
    (el.querySelector('.helmx-dropdown-item-label')?.textContent ?? el.textContent ?? '').trim(),
  )
}

async function dismissOpenMenu(): Promise<void> {
  const menu = document.body.querySelector<HTMLElement>('[role="menu"]')
  if (menu === null) return
  await act(async () => {
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
  await waitForCondition(() => document.body.querySelector('[role="menu"]') === null)
  await flushMacrotask(0)
}

async function mountSidebarList(conversations: ConversationSummary[]): Promise<{
  store: ReturnType<typeof overviewStore>
  container: HTMLElement
  unmount: () => Promise<void>
}> {
  const store = overviewStore({
    conversations,
    primaryTarget: { kind: 'conversation', conversationId: conversations[0]?.id ?? 1 },
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  let root: Root | undefined
  await act(async () => {
    root = createRoot(container)
    root.render(
      e(
        HostStoreProviders,
        { value: store },
        e(
          TooltipProvider,
          null,
          e(ConnectedSidebarConversationList),
        ),
      ),
    )
  })
  return {
    store,
    container,
    unmount: async () => {
      await act(async () => {
        root?.unmount()
      })
      container.remove()
    },
  }
}

afterEach(() => {
  disposeOverviewTestEnv()
})

test('SidebarConversationList: root & descendant rows open isolated context menus, share state with ···, and restore focus cleanly', async () => {
  const stub = installConversationMutationStub()
  const mounted = await mountSidebarList([
    conv({ id: 1, title: '根会话 A', createdAt: 9000, updatedAt: 9000 }),
    conv({ id: 11, parentConversationId: 1, title: '子代理 Alpha', status: 'blocked', createdAt: 9100, updatedAt: 9200 }),
  ])
  try {
    const rootBtn = mounted.container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="根会话 A"]')
    assert.ok(rootBtn !== null)
    const rootRow = rootBtn.closest<HTMLElement>('.nav-item.sidebar-overview-item')
    assert.ok(rootRow !== null)

    const descBtn = mounted.container.querySelector<HTMLButtonElement>('.sidebar-overview-descendant button.nav-open[title="子代理 Alpha"]')
    assert.ok(descBtn !== null)
    const descRow = descBtn.closest<HTMLElement>('.nav-item.sidebar-overview-descendant')
    assert.ok(descRow !== null)

    // 1. Right-clicking root row stamps data-context-menu-open, opens same actions as `···`, and Esc restores focus to .nav-open
    const rootCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 88, clientY: 64 })
    await act(async () => {
      rootRow.dispatchEvent(rootCtx)
    })
    await flushMicrotasks()
    assert.equal(rootCtx.defaultPrevented, true)
    assert.equal(rootRow.getAttribute('data-context-menu-open'), 'true')
    assert.equal(descRow.getAttribute('data-context-menu-open'), null)
    const rootLabels = menuLabelsInDom()
    assert.ok(rootLabels.includes('Open in right panel'))
    assert.ok(rootLabels.includes('Archive conversation'))
    assert.ok(rootLabels.includes('Delete conversation'))

    await dismissOpenMenu()
    assert.equal(rootRow.getAttribute('data-context-menu-open'), null)
    assert.ok(document.activeElement === rootBtn, 'Esc restores focus to root .nav-open')

    // 2. Right-clicking descendant row opens ONLY descendant menu (never highlights root), omits Archive, and opens split for descendant id
    const descCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 96, clientY: 112 })
    await act(async () => {
      descRow.dispatchEvent(descCtx)
    })
    await flushMicrotasks()
    assert.equal(descCtx.defaultPrevented, true)
    assert.equal(descRow.getAttribute('data-context-menu-open'), 'true')
    assert.equal(rootRow.getAttribute('data-context-menu-open'), null, 'descendant right-click must not mark parent root row')
    const descLabels = menuLabelsInDom()
    assert.ok(descLabels.includes('Open in right panel'))
    assert.equal(descLabels.includes('Archive conversation'), false, 'descendant conversation omits Archive')
    const descSplitItem = menuItemsInDom().find((el) => el.textContent?.includes('Open in right panel'))
    assert.ok(descSplitItem !== undefined)
    await act(async () => {
      descSplitItem.click()
    })
    await flushMacrotask(0)
    assert.deepEqual(
      mounted.store.getNavSlice().rightTarget,
      { kind: 'conversation', conversationId: 11 },
      'descendant context menu opens descendant conversation in right split',
    )

    // 3. Opening `···` menu then right-clicking the row closes `···` so only one [role="menu"] stays open
    const moreBtn = rootRow.querySelector<HTMLButtonElement>('.nav-item-row-actions button[aria-haspopup="menu"]')
    assert.ok(moreBtn !== null)
    await act(async () => {
      moreBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await flushMicrotasks()
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 1)

    await act(async () => {
      rootRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 120, clientY: 80 }))
    })
    await flushMicrotasks()
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 1, 'opening right-click closes open ··· menu')
    assert.equal(rootRow.getAttribute('data-context-menu-open'), 'true')

    // 4. Triggering Delete from right-click opens shared ConfirmDialog without stealing focus back to rootRow
    const deleteItem = menuItemsInDom().find((el) => el.textContent?.includes('Delete conversation'))
    assert.ok(deleteItem !== undefined)
    await act(async () => {
      deleteItem.click()
    })
    await flushMacrotask(0)
    const alertDialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    assert.ok(alertDialog !== null, 'Delete item opens ConfirmDialog')
    assert.ok(document.activeElement !== rootBtn, 'opening ConfirmDialog must not pull focus back to original row')

    // Right-clicking inside portalled ConfirmDialog must NOT re-open the underlying row context menu
    const dialogCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 200, clientY: 200 })
    await act(async () => {
      alertDialog.dispatchEvent(dialogCtx)
    })
    assert.equal(dialogCtx.defaultPrevented, false, 'portalled ConfirmDialog right-click must not bubble to row menu')
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)

    const confirmBtn = [...alertDialog.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Delete conversation',
    )
    assert.ok(confirmBtn !== undefined)
    await act(async () => {
      confirmBtn.click()
    })
    await overviewSettle()
    assert.deepEqual(stub.deletes, [1])
  } finally {
    await mounted.unmount()
    stub.restore()
  }
})

test('SidebarConversationList: shared archiving loading state across right-click and ··· menu', async () => {
  const originalFetch = globalThis.fetch
  let resolvePatch: ((res: Response) => void) | undefined
  const patches: Array<{ url: string; tags?: string[] }> = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (/^\/api\/conversations\/\d+$/.test(url) && init?.method === 'PATCH') {
      const body = init.body === undefined ? {} : (JSON.parse(String(init.body)) as { tags?: string[] })
      patches.push({ url, tags: body.tags })
      return await new Promise<Response>((resolve) => {
        resolvePatch = resolve
      })
    }
    return new Response('{}', { status: 200 })
  }) as typeof fetch

  const mounted = await mountSidebarList([
    conv({ id: 5, title: '待归档会话', createdAt: 9000, updatedAt: 9000 }),
  ])
  try {
    const rootBtn = mounted.container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="待归档会话"]')!
    const rootRow = rootBtn.closest<HTMLElement>('.nav-item.sidebar-overview-item')!
    await act(async () => {
      rootRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 60, clientY: 50 }))
    })
    await flushMicrotasks()
    const archiveItem = menuItemsInDom().find((el) => el.textContent?.includes('Archive conversation'))
    assert.ok(archiveItem !== undefined)
    await act(async () => {
      archiveItem.click()
    })
    await flushMacrotask(0)
    assert.equal(patches.length, 1)
    assert.ok(patches[0]?.tags?.includes(ARCHIVED_TAG))

    // While PATCH is still in-flight, opening `···` menu reflects the shared archiving loading state
    const moreBtn = rootRow.querySelector<HTMLButtonElement>('.nav-item-row-actions button[aria-haspopup="menu"]')!
    await act(async () => {
      moreBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await flushMicrotasks()
    const loadingArchiveItem = menuItemsInDom().find((el) => el.textContent?.includes('Archive conversation'))
    assert.ok(loadingArchiveItem !== undefined)
    assert.equal(loadingArchiveItem.getAttribute('aria-disabled'), 'true', '··· menu shares in-flight archiving disabled state')

    await act(async () => {
      resolvePatch?.(new Response(JSON.stringify({ id: 5, tags: [ARCHIVED_TAG] }), { status: 200 }))
    })
    await overviewSettle()
    await flushMacrotask(0)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0, 'completing archive closes the menu')
  } finally {
    globalThis.fetch = originalFetch
    await mounted.unmount()
  }
})

test('SidebarConversationList: batch mode, Shift+Right-click, editable target, text selection, and keyboard Shift+F10', async () => {
  const mounted = await mountSidebarList([
    conv({ id: 2, title: '护栏验证会话', createdAt: 9000, updatedAt: 9000 }),
  ])
  try {
    const rootBtn = mounted.container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="护栏验证会话"]')!
    const rootRow = rootBtn.closest<HTMLElement>('.nav-item.sidebar-overview-item')!

    // 1. Shift+Right-click passes through to native menu
    const shiftCtx = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      button: 2,
      shiftKey: true,
      clientX: 40,
      clientY: 40,
    })
    await act(async () => {
      rootRow.dispatchEvent(shiftCtx)
    })
    assert.equal(shiftCtx.defaultPrevented, false)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)

    // 2. Editable <input> inside row passes through
    const inlineInput = document.createElement('input')
    rootRow.appendChild(inlineInput)
    const inputCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 40 })
    await act(async () => {
      inlineInput.dispatchEvent(inputCtx)
    })
    assert.equal(inputCtx.defaultPrevented, false, 'inline input passes through to browser native menu')
    inlineInput.remove()

    // 3. Non-empty text selection inside row passes through
    const labelText = rootBtn.querySelector('.nav-item-label')?.firstChild
    assert.ok(labelText !== null && labelText !== undefined)
    const range = document.createRange()
    range.setStart(labelText, 0)
    range.setEnd(labelText, 2)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    const selCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 40 })
    await act(async () => {
      rootRow.dispatchEvent(selCtx)
    })
    assert.equal(selCtx.defaultPrevented, false, 'non-empty selection passes through to browser native menu')
    selection?.removeAllRanges()

    // 4. Keyboard Shift+F10 / ContextMenu (0, 0) anchors to .nav-open rect bottom-left
    rootBtn.getBoundingClientRect = () =>
      ({
        left: 24,
        top: 50,
        right: 224,
        bottom: 82,
        width: 200,
        height: 32,
        x: 24,
        y: 50,
        toJSON: () => ({}),
      }) as DOMRect
    const kbCtx = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      button: 0,
      shiftKey: true,
      clientX: 0,
      clientY: 0,
    })
    await act(async () => {
      rootBtn.dispatchEvent(kbCtx)
    })
    await flushMicrotasks()
    assert.equal(kbCtx.defaultPrevented, true)
    const anchor = document.body.querySelector<HTMLElement>('.helmx-context-menu-anchor')
    assert.ok(anchor !== null)
    assert.equal(anchor.style.getPropertyValue('--helmx-context-x'), '24px')
    assert.equal(anchor.style.getPropertyValue('--helmx-context-y'), '82px')
    await dismissOpenMenu()
    assert.ok(document.activeElement === rootBtn)

    // 5. Batch mode disables right-click interception completely
    const batchBtn = mounted.container.querySelector<HTMLButtonElement>('button.sidebar-batch-toggle')
    assert.ok(batchBtn !== null)
    await act(async () => {
      batchBtn.click()
    })
    assert.equal(rootRow.classList.contains('is-batch-mode'), true)
    const batchCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 40 })
    await act(async () => {
      rootRow.dispatchEvent(batchCtx)
    })
    assert.equal(batchCtx.defaultPrevented, false, 'batch mode disables context menu interception')
    assert.equal(rootRow.getAttribute('data-context-menu-open'), null)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)
  } finally {
    await mounted.unmount()
  }
})

test('ConversationOverview: right-clicking card opens unified menu, gates batch mode & Shift+Right-click, and restores focus', async () => {
  const stub = installConversationMutationStub()
  const store = batchScenarioStore()
  const mounted = await mountOverview(store)
  try {
    const humanCard = cardById(mounted.container, 1)
    const helmxCard = cardById(mounted.container, 4)
    assert.ok(humanCard !== undefined && helmxCard !== undefined)
    const humanOpenBtn = humanCard.querySelector<HTMLButtonElement>('.overview-card-open')
    assert.ok(humanOpenBtn !== null)

    // 1. Right-clicking human root card opens full menu & stamps data-context-menu-open="true"
    const cardCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 150, clientY: 120 })
    await act(async () => {
      humanCard.dispatchEvent(cardCtx)
    })
    await flushMicrotasks()
    assert.equal(cardCtx.defaultPrevented, true)
    assert.equal(humanCard.getAttribute('data-context-menu-open'), 'true')
    const labels = menuLabelsInDom()
    assert.ok(labels.includes('Open in right panel'))
    assert.ok(labels.includes('Archive conversation'))
    assert.ok(labels.includes('Delete conversation'))

    // Esc closes menu and returns focus to .overview-card-open (never document.body)
    await dismissOpenMenu()
    assert.equal(humanCard.getAttribute('data-context-menu-open'), null)
    assert.ok(document.activeElement === humanOpenBtn, 'Esc restores focus to .overview-card-open')

    // 2. Right-clicking human card -> Archive PATCHes conversation #1
    await act(async () => {
      humanCard.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 150, clientY: 120 }))
    })
    await flushMicrotasks()
    const archiveItem = menuItemsInDom().find((el) => el.textContent?.includes('Archive conversation'))
    assert.ok(archiveItem !== undefined)
    await act(async () => {
      archiveItem.click()
    })
    await overviewSettle()
    assert.deepEqual(stub.patches.map((p) => p.id), [1])
    assert.ok(stub.patches[0]?.tags?.includes(ARCHIVED_TAG))

    // 3. Right-clicking helmx root card omits Archive, allows Delete via ConfirmDialog without stealing focus back
    await act(async () => {
      helmxCard.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 300, clientY: 120 }))
    })
    await flushMicrotasks()
    const helmxLabels = menuLabelsInDom()
    assert.ok(helmxLabels.includes('Open in right panel'))
    assert.equal(helmxLabels.includes('Archive conversation'), false)
    assert.ok(helmxLabels.includes('Delete conversation'))
    const helmxDeleteItem = menuItemsInDom().find((el) => el.textContent?.includes('Delete conversation'))!
    await act(async () => {
      helmxDeleteItem.click()
    })
    await flushMacrotask(0)
    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    assert.ok(dialog !== null)
    assert.ok(document.activeElement !== helmxCard.querySelector('.overview-card-open'))
    const cancelBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Cancel',
    )
    assert.ok(cancelBtn !== undefined)
    await act(async () => {
      cancelBtn.click()
    })
    await flushMacrotask(0)

    // 4. Shift+Right-click passes through
    const shiftCtx = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      button: 2,
      shiftKey: true,
      clientX: 150,
      clientY: 120,
    })
    await act(async () => {
      humanCard.dispatchEvent(shiftCtx)
    })
    assert.equal(shiftCtx.defaultPrevented, false)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)

    // 5. Batch mode disables right-click on overview cards
    const batchToggle = mounted.container.querySelector<HTMLButtonElement>('.overview-batch-toggle')
    assert.ok(batchToggle !== null)
    await act(async () => {
      batchToggle.click()
    })
    const batchCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 150, clientY: 120 })
    await act(async () => {
      humanCard.dispatchEvent(batchCtx)
    })
    assert.equal(batchCtx.defaultPrevented, false, 'batch mode disables card context menu')
    assert.equal(humanCard.getAttribute('data-context-menu-open'), null)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)
  } finally {
    await mounted.unmount()
    stub.restore()
  }
})

test('ConversationRowActionsMenu zero-action gate: does not intercept right-click when no actions render', async () => {
  const helmxConv = conv({ id: 77, ownedBy: 'helmx', status: 'working' })
  assert.equal(
    hasConversationRowActions({ conversation: helmxConv, enableDelete: false, prependItemsCount: 0 }),
    false,
  )
  const store = overviewStore({ conversations: [helmxConv] })

  function ZeroActionRow(): React.ReactNode {
    const hasActions = hasConversationRowActions({
      conversation: helmxConv,
      enableDelete: false,
      prependItemsCount: 0,
    })
    const ctx = useContextMenuTrigger({ returnFocusSelector: '.nav-open', disabled: !hasActions })
    return e(
      'div',
      { className: 'zero-action-row', ...ctx.triggerProps },
      e('button', { type: 'button', className: 'nav-open' }, helmxConv.title),
      e(ConversationRowActionsMenu, { conversation: helmxConv, contextMenu: ctx.menuProps }),
    )
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  let root: Root | undefined
  try {
    await act(async () => {
      root = createRoot(container)
      root.render(e(HostStoreProviders, { value: store }, e(ZeroActionRow)))
    })
    const row = container.querySelector<HTMLElement>('.zero-action-row')!
    assert.ok(row.querySelector('button[aria-haspopup="menu"]') === null, 'ConversationRowActionsMenu returns null')
    const ctxEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 50, clientY: 50 })
    await act(async () => {
      row.dispatchEvent(ctxEv)
    })
    assert.equal(ctxEv.defaultPrevented, false, 'zero-action row must not intercept contextmenu')
    assert.equal(row.getAttribute('data-context-menu-open'), null)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)
  } finally {
    await act(async () => {
      root?.unmount()
    })
    container.remove()
  }
})
