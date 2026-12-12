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
import {
  actClick,
  actKey,
  ensureHappyDom,
  flushMacrotask,
  flushMicrotasks,
  mountDomRoot,
  waitForCondition,
  withMountedRoot,
} from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { deferred } from './helpers/fixtures.js'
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
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { useHelmxStore } = await import('../src/lib/store-context.js')
const { SidebarConversationList } = await import('../src/shell/SidebarConversationList.js')
const { ConversationRowActionsMenu } = await import('../src/ui/ConversationRowActionsMenu.js')

const EMPTY_VIEWED = new Set<number>()
function ConnectedSidebarConversationList(): React.ReactNode {
  return e(
    SidebarConversationList,
    { store: useHelmxStore(), background: new Map(), viewedConversationIds: EMPTY_VIEWED },
  )
}

const menuItemsInDom = (): HTMLElement[] => [
  ...document.body.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]'),
]
const menuLabelsInDom = (): string[] =>
  menuItemsInDom().map((el) => (el.querySelector('.helmx-dropdown-item-label')?.textContent ?? el.textContent ?? '').trim())

const rightClick = async (target: Element, init: MouseEventInit = {}): Promise<MouseEvent> => {
  const ev = new MouseEvent(
    'contextmenu',
    { bubbles: true, cancelable: true, button: 2, clientX: 88, clientY: 64, ...init },
  )
  await act(async () => target.dispatchEvent(ev))
  await flushMicrotasks()
  return ev
}
const openMoreMenu = async (row: Element): Promise<void> => {
  const moreBtn = row.querySelector<HTMLButtonElement>('.nav-item-row-actions button[aria-haspopup="menu"]')!
  assert.ok(moreBtn !== null)
  await act(async () => moreBtn.dispatchEvent(new PointerEvent(
    'pointerdown',
    { button: 0, bubbles: true, cancelable: true },
  )))
  await flushMicrotasks()
}
async function dismissOpenMenu(): Promise<void> {
  const menu = document.body.querySelector<HTMLElement>('[role="menu"]')
  if (menu === null) return
  await actKey(menu, 'Escape')
  await waitForCondition(() => document.body.querySelector('[role="menu"]') === null)
  await flushMacrotask(0)
}

async function withSidebarList(
  conversations: ConversationSummary[],
  fn: (ctx: { store: ReturnType<typeof overviewStore>; container: HTMLElement }) => Promise<void>,
): Promise<void> {
  const store = overviewStore({
    conversations,
    primaryTarget: { kind: 'conversation', conversationId: conversations[0]?.id ?? 1 },
  })
  await withMountedRoot(
    e(HostStoreProviders, { value: store }, e(TooltipProvider, null, e(ConnectedSidebarConversationList))),
    ({ container }) => fn({ store, container }),
  )
}

afterEach(() => {
  disposeOverviewTestEnv()
})

test('SidebarConversationList: root & descendant rows open isolated context menus, share state with ···, and restore focus cleanly', async () => {
  const stub = installConversationMutationStub()
  try {
    await withSidebarList(
      [
        conv({ id: 1, title: '根会话 A', createdAt: 9000, updatedAt: 9000 }),
        conv({
          id: 11,
          parentConversationId: 1,
          title: '子代理 Alpha',
          status: 'blocked',
          createdAt: 9100,
          updatedAt: 9200,
        }),
      ],
      async ({ store, container }) => {
        const rootBtn = container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="根会话 A"]')!
        const rootRow = rootBtn.closest<HTMLElement>('.nav-item.sidebar-overview-item')!
        const descBtn =
          container.querySelector<HTMLButtonElement>('.sidebar-overview-descendant button.nav-open[title="子代理 Alpha"]')!
        const descRow = descBtn.closest<HTMLElement>('.nav-item.sidebar-overview-descendant')!
        assert.ok(rootBtn && rootRow && descBtn && descRow)

        const rootCtx = await rightClick(rootRow)
        assert.equal(rootCtx.defaultPrevented, true)
        assert.equal(rootRow.getAttribute('data-context-menu-open'), 'true')
        assert.equal(descRow.getAttribute('data-context-menu-open'), null)
        for (const label of ['Open in right panel', 'Archive conversation', 'Delete conversation']) {
          assert.ok(menuLabelsInDom().includes(label))
        }
        await dismissOpenMenu()
        assert.equal(rootRow.getAttribute('data-context-menu-open'), null)
        assert.ok(document.activeElement === rootBtn)

        const descCtx = await rightClick(descRow, { clientX: 96, clientY: 112 })
        assert.equal(descCtx.defaultPrevented, true)
        assert.equal(descRow.getAttribute('data-context-menu-open'), 'true')
        assert.equal(rootRow.getAttribute('data-context-menu-open'), null)
        assert.ok(menuLabelsInDom().includes('Open in right panel'))
        assert.equal(menuLabelsInDom().includes('Archive conversation'), false)
        await actClick(menuItemsInDom().find((el) => el.textContent?.includes('Open in right panel'))!)
        await flushMacrotask(0)
        assert.deepEqual(store.getNavSlice().rightTarget, { kind: 'conversation', conversationId: 11 })

        await openMoreMenu(rootRow)
        assert.equal(document.body.querySelectorAll('[role="menu"]').length, 1)
        await rightClick(rootRow, { clientX: 120, clientY: 80 })
        assert.equal(document.body.querySelectorAll('[role="menu"]').length, 1)
        assert.equal(rootRow.getAttribute('data-context-menu-open'), 'true')

        await actClick(menuItemsInDom().find((el) => el.textContent?.includes('Delete conversation'))!)
        await flushMacrotask(0)
        const alertDialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!
        assert.ok(alertDialog !== null && document.activeElement !== rootBtn)

        const dialogCtx = await rightClick(alertDialog, { clientX: 200, clientY: 200 })
        assert.equal(dialogCtx.defaultPrevented, false)
        assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)

        await actClick([...alertDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Delete conversation')!)
        await overviewSettle()
        assert.deepEqual(stub.deletes, [1])
      },
    )
  } finally {
    stub.restore()
  }
})

test('SidebarConversationList: shared archiving loading state across right-click and ··· menu', async () => {
  const patchGate = deferred<Response>()
  const patches: Array<{ url: string; tags?: string[] }> = []
  await withFetchStub(
    async (input, init) => {
      const url = String(input)
      if (/^\/api\/conversations\/\d+$/.test(url) && init?.method === 'PATCH') {
        const body = init.body === undefined ? {} : (JSON.parse(String(init.body)) as { tags?: string[] })
        patches.push({ url, tags: body.tags })
        return patchGate.promise
      }
      return jsonOk({})
    },
    async () => {
      await withSidebarList([conv({
        id: 5,
        title: '待归档会话',
        createdAt: 9000,
        updatedAt: 9000,
      })], async ({ container }) => {
        const rootRow = container
          .querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="待归档会话"]')!
          .closest<HTMLElement>('.nav-item.sidebar-overview-item')!
        await rightClick(rootRow, { clientX: 60, clientY: 50 })
        await actClick(menuItemsInDom().find((el) => el.textContent?.includes('Archive conversation'))!)
        await flushMacrotask(0)
        assert.equal(patches.length, 1)
        assert.ok(patches[0]?.tags?.includes(ARCHIVED_TAG))

        await openMoreMenu(rootRow)
        const loadingItem = menuItemsInDom().find((el) => el.textContent?.includes('Archive conversation'))!
        assert.equal(loadingItem.getAttribute('aria-disabled'), 'true')

        await act(async () => patchGate.resolve(jsonOk({ id: 5, tags: [ARCHIVED_TAG] })))
        await overviewSettle()
        await flushMacrotask(0)
        assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)
      })
    },
  )
})

test('SidebarConversationList: batch mode, Shift+Right-click, editable target, text selection, and keyboard Shift+F10', async () => {
  await withSidebarList([conv({ id: 2, title: '护栏验证会话', createdAt: 9000, updatedAt: 9000 })], async ({ container }) => {
    const rootBtn = container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="护栏验证会话"]')!
    const rootRow = rootBtn.closest<HTMLElement>('.nav-item.sidebar-overview-item')!

    const shiftCtx = await rightClick(rootRow, { shiftKey: true, clientX: 40, clientY: 40 })
    assert.equal(shiftCtx.defaultPrevented, false)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)

    const inlineInput = document.createElement('input')
    rootRow.appendChild(inlineInput)
    assert.equal((await rightClick(inlineInput, { clientX: 40, clientY: 40 })).defaultPrevented, false)
    inlineInput.remove()

    const labelText = rootBtn.querySelector('.nav-item-label')?.firstChild!
    assert.ok(labelText)
    const range = document.createRange()
    range.setStart(labelText, 0)
    range.setEnd(labelText, 2)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    assert.equal((await rightClick(rootRow, { clientX: 40, clientY: 40 })).defaultPrevented, false)
    selection?.removeAllRanges()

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
    const kbCtx = await rightClick(rootBtn, { button: 0, shiftKey: true, clientX: 0, clientY: 0 })
    assert.equal(kbCtx.defaultPrevented, true)
    const anchor = document.body.querySelector<HTMLElement>('.helmx-context-menu-anchor')!
    assert.equal(anchor.style.getPropertyValue('--helmx-context-x'), '24px')
    assert.equal(anchor.style.getPropertyValue('--helmx-context-y'), '82px')
    await dismissOpenMenu()
    assert.ok(document.activeElement === rootBtn)

    await actClick(container.querySelector<HTMLButtonElement>('button.sidebar-batch-toggle')!)
    assert.equal(rootRow.classList.contains('is-batch-mode'), true)
    assert.equal((await rightClick(rootRow, { clientX: 40, clientY: 40 })).defaultPrevented, false)
    assert.equal(rootRow.getAttribute('data-context-menu-open'), null)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)
  })
})

test('ConversationOverview: right-clicking card opens unified menu, gates batch mode & Shift+Right-click, and restores focus', async () => {
  const stub = installConversationMutationStub()
  const mounted = await mountOverview(batchScenarioStore())
  try {
    const humanCard = cardById(mounted.container, 1)!
    const helmxCard = cardById(mounted.container, 4)!
    const humanOpenBtn = humanCard.querySelector<HTMLButtonElement>('.overview-card-open')!
    assert.ok(humanCard && helmxCard && humanOpenBtn)

    const cardCtx = await rightClick(humanCard, { clientX: 150, clientY: 120 })
    assert.equal(cardCtx.defaultPrevented, true)
    assert.equal(humanCard.getAttribute('data-context-menu-open'), 'true')
    for (const label of ['Open in right panel', 'Archive conversation', 'Delete conversation']) {
      assert.ok(menuLabelsInDom().includes(label))
    }
    await dismissOpenMenu()
    assert.equal(humanCard.getAttribute('data-context-menu-open'), null)
    assert.ok(document.activeElement === humanOpenBtn)

    await rightClick(humanCard, { clientX: 150, clientY: 120 })
    await actClick(menuItemsInDom().find((el) => el.textContent?.includes('Archive conversation'))!)
    await overviewSettle()
    assert.deepEqual(stub.patches.map((p) => p.id), [1])
    assert.ok(stub.patches[0]?.tags?.includes(ARCHIVED_TAG))

    await rightClick(helmxCard, { clientX: 300, clientY: 120 })
    assert.ok(menuLabelsInDom().includes('Open in right panel') &&
      !menuLabelsInDom().includes('Archive conversation') && menuLabelsInDom().includes('Delete conversation'))
    await actClick(menuItemsInDom().find((el) => el.textContent?.includes('Delete conversation'))!)
    await flushMacrotask(0)
    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!
    assert.ok(dialog !== null && document.activeElement !== helmxCard.querySelector('.overview-card-open'))
    await actClick([...dialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Cancel')!)
    await flushMacrotask(0)

    assert.equal((await rightClick(humanCard, { shiftKey: true, clientX: 150, clientY: 120 })).defaultPrevented, false)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)

    await actClick(mounted.container.querySelector<HTMLButtonElement>('.overview-batch-toggle')!)
    assert.equal((await rightClick(humanCard, { clientX: 150, clientY: 120 })).defaultPrevented, false)
    assert.equal(humanCard.getAttribute('data-context-menu-open'), null)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)
  } finally {
    await mounted.unmount()
    stub.restore()
  }
})

test('ConversationRowActionsMenu zero-action gate: does not intercept right-click when no actions render', async () => {
  const helmxConv = conv({ id: 77, ownedBy: 'helmx', status: 'working' })
  assert.equal(hasConversationRowActions({ conversation: helmxConv, enableDelete: false, prependItemsCount: 0 }), false)
  const store = overviewStore({ conversations: [helmxConv] })

  function ZeroActionRow(): React.ReactNode {
    const hasActions = hasConversationRowActions({ conversation: helmxConv, enableDelete: false, prependItemsCount: 0 })
    const ctx = useContextMenuTrigger({ returnFocusSelector: '.nav-open', disabled: !hasActions })
    return e(
      'div',
      { className: 'zero-action-row', ...ctx.triggerProps },
      e('button', { type: 'button', className: 'nav-open' }, helmxConv.title),
      e(ConversationRowActionsMenu, { conversation: helmxConv, contextMenu: ctx.menuProps }),
    )
  }

  const m = await mountDomRoot(e(HostStoreProviders, { value: store }, e(ZeroActionRow)))
  try {
    const row = m.container.querySelector<HTMLElement>('.zero-action-row')!
    assert.ok(row.querySelector('button[aria-haspopup="menu"]') === null)
    assert.equal((await rightClick(row, { clientX: 50, clientY: 50 })).defaultPrevented, false)
    assert.equal(row.getAttribute('data-context-menu-open'), null)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)
  } finally {
    m.unmount()
  }
})
