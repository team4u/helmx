import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, Profile } from '@helmx/protocol'
import { TooltipProvider } from '@helmx/ui'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { SIDEBAR_GROUP_BY_STORAGE_KEY } from '../src/overview/overview-model.js'
import { ROW_LONG_PRESS_DELAY_MS } from '../src/shell/sidebar-gesture-model.js'
import {
  actClick, actKey, actType, buttonByText, ensureHappyDom, flushMacrotask, flushMicrotasks,
  mountDomRoot, resetHappyDom, waitForCondition, type MountedDomRoot,
} from './helpers/dom-harness.js'
import { resetStandbyDrafts } from '../src/conversation/conversation-stores.js'
import { stubFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { deferred, makeConversation, makeSnapshotFrame, makeTestStore } from './helpers/fixtures.js'
import { clickSidebarManageMenuItem, setSidebarBatchMode } from './helpers/overview-harness.js'
import { hangingEventStream } from './helpers/sse-stream.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

ensureHappyDom()
const e = React.createElement
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { SidebarConversationList } = await import('../src/shell/SidebarConversationList.js')
const { useGlobalAttention } = await import('../src/shell/use-attention-indicator.js')
const { useHelmxStore } = await import('../src/lib/store-context.js')
const { App } = await import('../src/App.js')

const DEFAULT_PROFILES: Profile[] = [{ id: 'assistant', name: '个人助理' }, { id: 'coder', name: '编码专员' }]
const conv = (partial: Partial<ConversationSummary> & { id: number }): ConversationSummary =>
  makeConversation({ title: `会话 ${partial.id}`, model: 'openai/gpt-5', completionSeq: 1, createdAt: partial.id * 1000, updatedAt: partial.id * 1000, ...partial })

function ConnectedList({ onNavigate }: { onNavigate?: () => void }): React.ReactElement {
  const store = useHelmxStore()
  const { background, viewedConversationIds } = useGlobalAttention()
  return e(SidebarConversationList, { store, background, viewedConversationIds, onNavigate })
}

let mounted: MountedDomRoot | undefined
let activeStore: HelmxExternalStore | null = null

async function renderList(store: HelmxExternalStore, onNavigate?: () => void): Promise<HTMLElement> {
  mounted?.unmount(); activeStore?.dispose(); activeStore = store
  mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(TooltipProvider, null, e(ConnectedList, { onNavigate }))))
  return mounted.container
}

afterEach(() => {
  mounted?.unmount(); mounted = undefined
  activeStore?.dispose(); activeStore = null
  window.localStorage.removeItem(SIDEBAR_GROUP_BY_STORAGE_KEY)
  resetHappyDom()
})

const openPointerDropdown = async (trigger: HTMLElement) => {
  await act(async () => { trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })); trigger.click() })
  await flushMicrotasks()
}

async function dispatchTouch(target: Element, type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel', clientX: number, clientY: number): Promise<void> {
  const touch = { identifier: 1, target, clientX, clientY, pageX: clientX, pageY: clientY, screenX: clientX, screenY: clientY, radiusX: 4, radiusY: 4, rotationAngle: 0, force: 1 } as unknown as Touch
  const touches = type === 'touchend' || type === 'touchcancel' ? [] : [touch]
  const ev = new Event(type, { bubbles: true, cancelable: true }) as unknown as TouchEvent
  Object.defineProperty(ev, 'touches', { value: touches })
  Object.defineProperty(ev, 'targetTouches', { value: touches })
  Object.defineProperty(ev, 'changedTouches', { value: [touch] })
  await act(async () => { target.dispatchEvent(ev) })
}

const findRowByTitle = (c: HTMLElement, title: string): HTMLElement =>
  c.querySelector<HTMLButtonElement>(`button.sidebar-overview-open[title="${title}"]`)!.closest<HTMLElement>('.nav-item.sidebar-overview-item')!

function stubConvPatch(onPatch?: (id: number, body: Record<string, unknown>) => Promise<unknown> | unknown) {
  const patches: Array<{ id: number; body: Record<string, unknown> }> = []
  const stub = stubFetchJson([{
    match: /^\/api\/conversations\/(\d+)$/, method: 'PATCH',
    respond: async ({ url, json }: RecordedFetchCall) => {
      const id = Number(/^\/api\/conversations\/(\d+)$/.exec(url)![1])
      const body = (json ?? {}) as Record<string, unknown>
      if (onPatch) { const res = await onPatch(id, body); patches.push({ id, body }); return res ?? { id, ...body } }
      patches.push({ id, body })
      return { id, ...body }
    },
  }], { fallback: {} })
  return { patches, restore: stub.restore }
}

test('pinning via row menu, project & date grouping, and trimmed duplicate meta + honest running status', async () => {
  const { patches, restore } = stubConvPatch()
  const now = Date.now()
  const store = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 1 },
    conversations: [
      conv({ id: 1, title: '个人助理', cwd: '/work/app', updatedAt: now - 1000, createdAt: now - 1000 }),
      conv({ id: 2, title: '后台构建', profileId: 'coder', cwd: '/personal/app', status: 'working', doing: '', pinned: true, updatedAt: now - 2000, createdAt: now - 2000 }),
      conv({ id: 3, title: '昨日调研', profileId: 'coder', cwd: '/solo/docs', updatedAt: now - 86_400_000, createdAt: now - 86_400_000 }),
      conv({ id: 4, title: '个人项目', profileId: 'coder', cwd: '/personal/app', updatedAt: now - 3000, createdAt: now - 3000 }),
    ],
  })
  try {
    const container = await renderList(store)
    assert.equal(container.querySelector<HTMLElement>('.sidebar-overview-section')?.dataset.groupKey, 'pinned')
    const pinnedRow = findRowByTitle(container, '后台构建')
    assert.ok(pinnedRow.classList.contains('sidebar-overview-item-pinned') && pinnedRow.querySelector('.sidebar-pin-indicator') !== null && pinnedRow.querySelector('.sidebar-overview-meta-time')?.textContent?.match(/^[0-9]+s$/) !== null && pinnedRow.querySelector('.conv-activity-line') === null)

    // 空闲且无补充信息的会话单行：标题行内直接带更新时间，不再有第二行元信息
    const dupRow = findRowByTitle(container, '个人助理')
    assert.ok(dupRow.querySelector('.sidebar-overview-meta-profile') === null && dupRow.querySelector('.helmx-working-set-row-head time') !== null && dupRow.querySelector('.helmx-working-set-row-meta') === null)
    // 多角色且未按角色分组时角色名不可推导：空闲行仍以第二行补充角色 + 更新时间
    const quietRole = findRowByTitle(container, '昨日调研')
    assert.ok(quietRole.querySelector('.helmx-working-set-row-meta .sidebar-overview-meta-profile')?.textContent === '编码专员' && quietRole.querySelector('.helmx-working-set-row-meta time') !== null && quietRole.querySelector('.helmx-working-set-row-head time') === null)
    // 活跃会话保留第二行：角色（多角色时不可推导）+ 进度摘要 + 运行计时
    const runningMeta = pinnedRow.querySelector('.helmx-working-set-row-meta')!
    assert.ok(runningMeta.querySelector('.sidebar-overview-meta-profile')?.textContent === '编码专员' && pinnedRow.querySelector('.helmx-working-set-row-head time') === null)

    await openPointerDropdown(dupRow.querySelector<HTMLButtonElement>('.nav-item-row-actions button[aria-haspopup="menu"]')!)
    await actClick([...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes('置顶会话'))!)
    await flushMicrotasks()
    assert.deepEqual(patches[0], { id: 1, body: { pinned: true } })

    assert.ok(container.querySelector('.sidebar-group-by-btn') === null && container.querySelector('button.sidebar-batch-toggle') === null && container.querySelector('button.sidebar-locate-btn') === null)
    await clickSidebarManageMenuItem('[data-group-by-option="project"]')
    assert.equal(window.localStorage.getItem(SIDEBAR_GROUP_BY_STORAGE_KEY), 'project')
    const projLabels = [...container.querySelectorAll('.sidebar-overview-section-title')].map((n) => n.textContent)
    assert.ok(['已置顶', 'work/app', 'docs'].every((l) => projLabels.includes(l)))
    await actClick(container.querySelector<HTMLButtonElement>('button[aria-label="会话总览"]')!)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { group: 'project' } })

    await act(async () => { store.actions.openTarget({ kind: 'conversation', conversationId: 1 }) })
    await clickSidebarManageMenuItem('[data-group-by-option="date"]')
    assert.equal(window.localStorage.getItem(SIDEBAR_GROUP_BY_STORAGE_KEY), 'date')
    const dateLabels = [...container.querySelectorAll('.sidebar-overview-section-title')].map((n) => n.textContent)
    assert.ok(['已置顶', '今天', '昨天'].every((l) => dateLabels.includes(l)))
    await actClick(container.querySelector<HTMLButtonElement>('button[aria-label="会话总览"]')!)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview' })
  } finally { restore() }
})

test('inline rename via double-click, menu, and F2 with IME & Escape guards and drawer preservation', async () => {
  const { patches, restore } = stubConvPatch()
  const store = makeTestStore({ locale: 'zh-CN', profiles: DEFAULT_PROFILES, conversations: [conv({ id: 7, title: '旧标题', updatedAt: 9000 })], primaryTarget: { kind: 'conversation', conversationId: 7 } })
  let navigateCount = 0
  try {
    const container = await renderList(store, () => { navigateCount += 1 })
    const openBtn = container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="旧标题"]')!
    await act(async () => { openBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })) })
    const input1 = container.querySelector<HTMLInputElement>('input.sidebar-rename-input')!
    assert.ok(navigateCount === 0 && input1 !== null && document.activeElement === input1)

    await actType(input1, '新标题草案')
    await actKey(input1, 'Enter', { isComposing: true })
    assert.ok(patches.length === 0 && container.querySelector('input.sidebar-rename-input') !== null)

    await actKey(input1, 'Escape')
    await flushMicrotasks()
    const restoredBtn = container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="旧标题"]')!
    assert.ok(patches.length === 0 && container.querySelector('input.sidebar-rename-input') === null && document.activeElement === restoredBtn)

    await actKey(restoredBtn, 'F2')
    const input2 = container.querySelector<HTMLInputElement>('input.sidebar-rename-input')!
    assert.ok(input2 !== null && document.activeElement === input2)
    await actType(input2, '  新会话名称  ')
    await actKey(input2, 'Enter')
    await flushMicrotasks()
    assert.deepEqual(patches, [{ id: 7, body: { title: '新会话名称' } }])

    await openPointerDropdown(findRowByTitle(container, '旧标题').querySelector<HTMLButtonElement>('.nav-item-row-actions button[aria-haspopup="menu"]')!)
    await actClick([...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.trim() === '重命名')!)
    await flushMacrotask(0)
    const input3 = container.querySelector<HTMLInputElement>('input.sidebar-rename-input')!
    assert.ok(input3 !== null && document.activeElement === input3)
  } finally { restore() }
})

test('locate active conversation uncollapses group, expands tree, clears search, and warns on archived', async () => {
  const store = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 11 },
    conversations: [
      conv({ id: 10, title: '父任务', status: 'idle', updatedAt: 9000 }),
      conv({ id: 11, parentConversationId: 10, title: '深层子任务', status: 'idle', updatedAt: 9100 }),
      conv({ id: 20, title: '归档会话', tags: [ARCHIVED_TAG], updatedAt: 8000 }),
    ],
  })
  const container = await renderList(store)
  const quietToggle = container.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')!
  await actClick(quietToggle)
  assert.equal(quietToggle.getAttribute('aria-expanded'), 'false')

  let scrolled = false
  HTMLElement.prototype.scrollIntoView = function () { scrolled = true }
  await clickSidebarManageMenuItem('[data-sidebar-action="locate"]')
  await flushMicrotasks()
  const childRow = container.querySelector<HTMLElement>('[data-conversation-id="11"]')!
  assert.ok(quietToggle.getAttribute('aria-expanded') === 'true' && childRow?.dataset.located === 'true' && scrolled && document.activeElement === childRow.querySelector('.nav-open'))

  await act(async () => { store.actions.openTarget({ kind: 'conversation', conversationId: 20 }) })
  await clickSidebarManageMenuItem('[data-sidebar-action="locate"]')
  assert.ok(store.getNotices().some((n) => n.title.includes('已归档')))
  // 管理菜单：无法定位（已归档）时焦点交还菜单触发器
  assert.ok(document.activeElement === container.querySelector('.sidebar-manage-btn'))
})

test('batch organize: Shift+Click range selection, group select toggle, batch pin & mark read', async () => {
  const { patches, restore } = stubConvPatch()
  const store = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 2 },
    conversations: [
      conv({ id: 1, title: '任务一', status: 'done', unread: true, updatedAt: 3000 }),
      conv({ id: 2, title: '任务二', status: 'idle', updatedAt: 2000 }),
      conv({ id: 3, title: '任务三', status: 'idle', updatedAt: 1000 }),
    ],
  })
  try {
    const container = await renderList(store)
    await setSidebarBatchMode(true)
    assert.ok(container.querySelector<HTMLButtonElement>('.sidebar-manage-btn')?.classList.contains('is-active') === true)
    const groupChecks = [...container.querySelectorAll<HTMLButtonElement>('.sidebar-group-batch-check')]
    assert.ok(groupChecks.length >= 2)
    await actClick(groupChecks[1]!)
    assert.ok(container.querySelector('.sidebar-batch-bar')?.textContent?.includes('已选择 2 项'))
    await actClick(groupChecks[1]!)
    assert.ok(container.querySelector('.sidebar-batch-bar')?.textContent?.includes('已选择 0 项'))

    await actClick(findRowByTitle(container, '任务一'))
    await actClick(findRowByTitle(container, '任务三'), { shiftKey: true })
    assert.ok(container.querySelector('.sidebar-batch-bar')?.textContent?.includes('已选择 3 项'))

    await actClick(buttonByText(container.querySelector<HTMLElement>('.sidebar-batch-quick-actions')!, /置顶 \(3\)/))
    await flushMicrotasks()
    assert.equal(patches.filter((p) => p.body.pinned === true).length, 3)

    await setSidebarBatchMode(false)
    assert.ok(container.querySelector('.sidebar-batch-bar') === null)
    await setSidebarBatchMode(true)
    await actClick(findRowByTitle(container, '任务一'))
    await actClick(buttonByText(container.querySelector('.sidebar-batch-quick-actions')!, /标为已读 \(1\)/))
    await flushMicrotasks()
    assert.ok(patches.some((p) => p.id === 1 && p.body.unread === false))
  } finally { restore() }
})

test('hover preview tooltip preserves button title attribute and shows conversation context', async () => {
  const store = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 50 },
    conversations: [conv({ id: 50, title: '预览测试会话', profileId: 'coder', nodeId: 'gpu-1', cwd: '/repo/preview', model: 'anthropic/claude-sonnet-4', completionSeq: 3 })],
  })
  const container = await renderList(store)
  assert.equal(container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="预览测试会话"]')!.getAttribute('title'), '预览测试会话')
  const row = findRowByTitle(container, '预览测试会话')
  await act(async () => {
    row.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }))
    row.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
  })
  await waitForCondition(() => document.body.querySelector('.sidebar-hover-preview-card') !== null, 1500)
  const card = document.body.querySelector('.sidebar-hover-preview-card')!
  assert.ok(card.textContent?.includes('#50') && card.textContent?.includes('/repo/preview') && card.textContent?.includes('anthropic/claude-sonnet-4'))
})

test('touch gestures: long-press opens quick menu without click leak; left-swipe archives, right-swipe pins', async () => {
  const { patches, restore } = stubConvPatch()
  const store = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 1 },
    conversations: [conv({ id: 1, title: '会话一', updatedAt: 2000 }), conv({ id: 2, title: '触屏目标会话', updatedAt: 1000 })],
  })
  let navigateCount = 0
  try {
    const container = await renderList(store, () => { navigateCount += 1 })
    const row = findRowByTitle(container, '触屏目标会话')
    assert.equal(row.getAttribute('data-swipe-ignore'), 'true')

    await dispatchTouch(row, 'touchstart', 140, 120)
    await act(async () => { await new Promise((r) => setTimeout(r, ROW_LONG_PRESS_DELAY_MS + 40)) })
    await dispatchTouch(row, 'touchend', 140, 120)
    const menu = document.body.querySelector<HTMLElement>('[role="menu"]')!
    assert.ok(row.getAttribute('data-context-menu-open') === 'true' && menu !== null)
    await act(async () => { row.click() })
    assert.equal(navigateCount, 0)
    await actKey(menu, 'Escape')
    await waitForCondition(() => document.body.querySelector('[role="menu"]') === null)
    await flushMacrotask(0)
    await act(async () => { await new Promise((r) => setTimeout(r, 460)) })

    await dispatchTouch(row, 'touchstart', 160, 120)
    await dispatchTouch(row, 'touchmove', 130, 121)
    assert.ok(container.querySelector('.sidebar-swipe-left') !== null)
    await dispatchTouch(row, 'touchend', 130, 121)
    assert.equal(patches.length, 0)

    await dispatchTouch(row, 'touchstart', 80, 120)
    await dispatchTouch(row, 'touchmove', 190, 122)
    assert.ok(container.querySelector('.sidebar-swipe-right.is-ready') !== null)
    await dispatchTouch(row, 'touchend', 190, 122)
    await flushMicrotasks()
    assert.deepEqual(patches[0], { id: 2, body: { pinned: true } })

    await dispatchTouch(row, 'touchstart', 200, 120)
    await dispatchTouch(row, 'touchmove', 90, 121)
    assert.ok(container.querySelector('.sidebar-swipe-left.is-ready') !== null)
    await dispatchTouch(row, 'touchend', 90, 121)
    await flushMicrotasks()
    assert.deepEqual(patches[1], { id: 2, body: { tags: [ARCHIVED_TAG] } })
    assert.equal(store.getNotices().find((n) => n.tag === 'archive-single:2')?.action?.label, '撤销')
  } finally { restore() }
})

test('idle rows are single-line; role label only when ambiguous; remote node kept on attention rows; local node hidden in hover preview', async () => {
  const single = makeTestStore({
    locale: 'zh-CN', profiles: [{ id: 'assistant', name: '个人助理' }], primaryTarget: { kind: 'profile' },
    conversations: [
      conv({ id: 1, title: '唯一的安静会话', status: 'idle', updatedAt: 5000 }),
      conv({ id: 2, title: '唯一角色在跑', status: 'working', doing: 'thinking...', updatedAt: 6000 }),
      conv({ id: 3, title: '未读完的会话', status: 'done', unread: true, updatedAt: 7000 }),
    ],
  } as never)
  try {
    const container = await renderList(single)
    assert.ok(container.querySelector('.sidebar-overview-meta-profile') === null)
    for (const title of ['唯一的安静会话', '未读完的会话']) {
      const row = findRowByTitle(container, title)
      assert.ok(row.querySelector('.helmx-working-set-row-meta') === null && row.querySelector('.helmx-working-set-row-head time') !== null, title)
    }
    const unreadRow = findRowByTitle(container, '未读完的会话')
    assert.ok(unreadRow.querySelector('.helmx-working-set-row-head-meta .sidebar-status-slot .status-dot-done') !== null && unreadRow.querySelector('.helmx-working-set-row-head-meta-actions-only') === null)
    const runningRow = findRowByTitle(container, '唯一角色在跑')
    // A running root with no role, node or timer collapses to a single line: no live activity row, no second meta line.
    assert.ok(runningRow.querySelector('.conv-activity-line') === null && runningRow.querySelector('.helmx-working-set-row-meta') === null && runningRow.querySelector('.sidebar-overview-head-meta .status-dot-working') !== null)
  } finally { single.dispose() }

  const multi = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 5 },
    conversations: [
      conv({ id: 4, title: '远端出错会话', profileId: 'coder', nodeId: 'gpu-1', status: 'error', lastError: 'boom', updatedAt: 9000 }),
      conv({ id: 5, title: '本地空闲会话', profileId: 'coder', updatedAt: 8000 }),
      conv({ id: 6, title: '有子会话的空闲根', profileId: 'coder', updatedAt: 7000 }),
      conv({ id: 61, parentConversationId: 6, title: '安静的子会话', updatedAt: 7100 }),
    ],
  })
  const container = await renderList(multi)
  const errRow = findRowByTitle(container, '远端出错会话')
  assert.ok(errRow.querySelector('.helmx-working-set-row-meta .sidebar-overview-meta-node')?.textContent === '@gpu-1' && errRow.querySelector('.sidebar-overview-meta-err') !== null)
  const localRow = findRowByTitle(container, '本地空闲会话')
  assert.ok(localRow.querySelector('.sidebar-overview-meta-node') === null && localRow.querySelector('.helmx-working-set-row-meta') === null && localRow.querySelector('.sidebar-overview-meta-profile') === null)
  // 子会话折叠保留在单行标题行
  const treeRow = findRowByTitle(container, '有子会话的空闲根')
  assert.ok(treeRow.querySelector('.helmx-working-set-row-head-meta .sidebar-overview-desc-toggle') !== null && treeRow.querySelector('.helmx-working-set-row-meta') === null)
  await actClick(treeRow.querySelector<HTMLButtonElement>('.sidebar-overview-desc-toggle')!)
  assert.ok(container.querySelector('[data-conversation-id="61"]') !== null)

  // 悬停预览：本机不再是常驻信息，远程节点仍可见
  await act(async () => {
    localRow.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }))
    localRow.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
  })
  await waitForCondition(() => document.body.querySelector('.sidebar-hover-preview-card') !== null, 1500)
  assert.ok(!document.body.querySelector('.sidebar-hover-preview-card')!.textContent!.includes('本机'))
})

test('desktop double-click sequence: preceding clicks never mutate wrong conversation even on unread_done or cross-row rename', async () => {
  const firstPatchGate = deferred<void>()
  let patchCount = 0
  const { patches, restore } = stubConvPatch(async () => {
    patchCount += 1
    if (patchCount === 1) await firstPatchGate.promise
  })
  const store = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 1 },
    conversations: [
      conv({ id: 1, title: '当前激活会话', status: 'idle', updatedAt: 5000 }),
      conv({ id: 7, title: '未读会话七', status: 'done', unread: true, createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 8, title: '未读会话八', status: 'done', unread: true, createdAt: 8000, updatedAt: 8000 }),
    ],
  })
  try {
    const container = await renderList(store)
    const slot0 = () => container.querySelectorAll<HTMLButtonElement>('[data-group-key="bucket:unread_done"] button.sidebar-overview-open')[0]!
    assert.equal(slot0().getAttribute('title'), '未读会话七')

    await actClick(slot0())
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 7 })
    assert.ok(container.querySelector('input.sidebar-rename-input') === null && patches.length === 0)
    await act(async () => {
      store.updateLive((s) => ({ ...s, conversations: s.conversations.map((c) => c.id === 7 ? { ...c, unread: false, stateChangeSeq: c.stateChangeSeq + 1 } : c) }))
    })
    assert.ok(container.querySelector('.sidebar-overview-item-unread_done[data-conversation-id="7"]') !== null && slot0().getAttribute('title') === '未读会话七')

    await actClick(slot0())
    assert.ok(container.querySelector('input.sidebar-rename-input') === null && patches.length === 0 && slot0().getAttribute('title') === '未读会话七')
    await act(async () => { slot0().dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })) })
    const input7 = container.querySelector<HTMLInputElement>('[data-conversation-id="7"] input.sidebar-rename-input')!
    assert.ok(input7 !== null && document.activeElement === input7 && container.querySelector('[data-conversation-id="8"] input.sidebar-rename-input') === null)

    await actType(input7, '已重命名七')
    const btn8 = container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="未读会话八"]')!
    await act(async () => { input7.blur(); btn8.focus() })
    await actClick(btn8)
    await actClick(btn8)
    await act(async () => { btn8.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })) })
    assert.equal(container.querySelector<HTMLInputElement>('[data-conversation-id="8"] input.sidebar-rename-input')?.disabled, false)

    firstPatchGate.resolve()
    await waitForCondition(() => patches.length === 1)
    assert.deepEqual(patches, [{ id: 7, body: { title: '已重命名七' } }])
    assert.equal(container.querySelector<HTMLInputElement>('[data-conversation-id="8"] input.sidebar-rename-input')?.disabled, false)
  } finally { firstPatchGate.resolve(); restore() }
})

test('App mobile drawer swipe-left archive keeps Undo toast reachable and restores on Undo', async () => {
  const [origMatchMedia, origWidth, origHeight, origHash] = [window.matchMedia, window.innerWidth, window.innerHeight, window.location.hash]
  const hd = window as Window & { happyDOM?: { setViewport?: (v: { width: number; height: number }) => void } }
  const encoder = new TextEncoder()
  const patches: Array<{ id: number; body: Record<string, unknown> }> = []
  let pushSse: ((chunk: Uint8Array) => void) | null = null

  hd.happyDOM?.setViewport?.({ width: 390, height: 800 })
  Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true })
  window.matchMedia = ((media: string) => ({ matches: media.includes('max-width'), media, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false } })) as typeof window.matchMedia
  window.history.replaceState(null, '', '#/a/assistant')
  resetStandbyDrafts()

  const conv1 = conv({ id: 1, title: '激活对话', updatedAt: 2000 })
  const conv2 = conv({ id: 2, title: '待归档会话', stateChangeSeq: 4, updatedAt: 1000 })
  const fetchStub = stubFetchJson([
    { match: '/api/auth/status', respond: { configured: true, authenticated: true } },
    {
      match: '/api/events',
      respond: ({ signal }: RecordedFetchCall) => new Response(
        hangingEventStream((send) => {
          pushSse = send
          send(encoder.encode(makeSnapshotFrame({ bootId: 'mobile-swipe-boot', seq: 1, conversations: [conv1, conv2] })))
        }, { signal }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
    },
    { match: '/api/profiles', respond: DEFAULT_PROFILES },
    {
      match: /^\/api\/conversations\/(\d+)$/, method: 'PATCH',
      respond: ({ url, json }: RecordedFetchCall) => {
        const id = Number(/^\/api\/conversations\/(\d+)$/.exec(url)![1])
        const body = (json ?? {}) as Record<string, unknown>
        patches.push({ id, body })
        const updated = { ...conv2, ...body, stateChangeSeq: patches.length === 1 ? 5 : 6 }
        pushSse?.(encoder.encode(`event: conversation.upsert\ndata: ${JSON.stringify({ seq: patches.length + 1, event: { type: 'conversation.upsert', conversation: updated } })}\n\n`))
        return updated
      },
    },
  ], { fallback: [] })

  try {
    const mobileRoot = await mountDomRoot(e(App, { connectionBannerDelayMs: 60_000 }))
    try {
      await waitForCondition(() => mobileRoot.container.querySelector('.mobile-nav-toggle') !== null)
      await actClick(mobileRoot.container.querySelector<HTMLButtonElement>('.mobile-nav-toggle')!)
      await waitForCondition(() => findRowByTitle(mobileRoot.container, '待归档会话') !== null)

      const row = findRowByTitle(mobileRoot.container, '待归档会话')
      await dispatchTouch(row, 'touchstart', 210, 140)
      await dispatchTouch(row, 'touchmove', 90, 141)
      await dispatchTouch(row, 'touchend', 90, 141)
      await flushMicrotasks()
      assert.equal(patches[0]?.id, 2)
      assert.deepEqual(patches[0]?.body.tags, [ARCHIVED_TAG])
      assert.ok(mobileRoot.container.querySelector('.helmx-shell')!.classList.contains('sidebar-open'))

      const toastOverlay = mobileRoot.container.querySelector<HTMLElement>('[data-helmx-toast-overlay]')!
      const undoBtn = toastOverlay.querySelector<HTMLButtonElement>('button.toast-custom-action-btn')!
      assert.ok(undoBtn !== null && (undoBtn.textContent?.includes('Undo') || undoBtn.textContent?.includes('撤销')))
      await act(async () => { undoBtn.focus() })
      const focusableWhileDrawerOpen = document.activeElement === undoBtn
      await actClick(undoBtn)
      await flushMicrotasks()
      assert.equal(patches.length, 2)
      assert.deepEqual(patches[1]?.body.tags, [])
      assert.ok(toastOverlay.getAttribute('aria-hidden') === null && !toastOverlay.hasAttribute('inert') && focusableWhileDrawerOpen)
    } finally { mobileRoot.unmount() }
  } finally {
    resetStandbyDrafts(); fetchStub.restore()
    window.matchMedia = origMatchMedia
    Object.defineProperty(window, 'innerWidth', { value: origWidth, configurable: true })
    hd.happyDOM?.setViewport?.({ width: origWidth, height: origHeight })
    window.history.replaceState(null, '', origHash || '#')
  }
})
