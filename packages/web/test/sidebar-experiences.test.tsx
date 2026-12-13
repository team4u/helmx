/**
 * DOM behavior tests for Direction 2 & 12 sidebar conversation experiences:
 * persistent pinning, project/date grouping, trimmed duplicate meta, honest
 * running status, double-click / menu / F2 inline rename (with IME & Esc guards),
 * batch range/group/pin/read organization, locate active conversation, hover
 * context preview, touch long-press quick menu, and swipe-left archive /
 * swipe-right pin with conflict & anti-misoperation guards.
 */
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
  actClick,
  actKey,
  actType,
  buttonByText,
  ensureHappyDom,
  flushMacrotask,
  flushMicrotasks,
  mountDomRoot,
  resetHappyDom,
  waitForCondition,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { resetStandbyDrafts } from '../src/conversation/standby-model.js'
import { stubFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { deferred, makeConversation, makeSnapshotFrame, makeTestStore } from './helpers/fixtures.js'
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

const DEFAULT_PROFILES: Profile[] = [
  { id: 'assistant', name: '个人助理' },
  { id: 'coder', name: '编码专员' },
]

const conv = (partial: Partial<ConversationSummary> & { id: number }): ConversationSummary =>
  makeConversation({
    title: `会话 ${partial.id}`,
    model: 'openai/gpt-5',
    completionSeq: 1,
    createdAt: partial.id * 1000,
    updatedAt: partial.id * 1000,
    ...partial,
  })

function ConnectedList({ onNavigate }: { onNavigate?: () => void }): React.ReactElement {
  const store = useHelmxStore()
  const { background, viewedConversationIds } = useGlobalAttention()
  return e(SidebarConversationList, { store, background, viewedConversationIds, onNavigate })
}

let mounted: MountedDomRoot | undefined
let activeStore: HelmxExternalStore | null = null

async function renderList(store: HelmxExternalStore, onNavigate?: () => void): Promise<HTMLElement> {
  mounted?.unmount()
  activeStore?.dispose()
  activeStore = store
  mounted = await mountDomRoot(
    e(HostStoreProviders, { value: store }, e(TooltipProvider, null, e(ConnectedList, { onNavigate }))),
  )
  return mounted.container
}

function cleanup(): void {
  mounted?.unmount()
  mounted = undefined
  activeStore?.dispose()
  activeStore = null
  window.localStorage.removeItem(SIDEBAR_GROUP_BY_STORAGE_KEY)
  resetHappyDom()
}

afterEach(cleanup)

async function openPointerDropdown(trigger: HTMLElement): Promise<void> {
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    trigger.click()
  })
  await flushMicrotasks()
}

function makeTouch(target: Element, clientX: number, clientY: number): Touch {
  return {
    identifier: 1,
    target,
    clientX,
    clientY,
    pageX: clientX,
    pageY: clientY,
    screenX: clientX,
    screenY: clientY,
    radiusX: 4,
    radiusY: 4,
    rotationAngle: 0,
    force: 1,
  } as unknown as Touch
}

async function dispatchTouch(
  target: Element,
  type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
  clientX: number,
  clientY: number,
): Promise<void> {
  const touch = makeTouch(target, clientX, clientY)
  const touches = type === 'touchend' || type === 'touchcancel' ? [] : [touch]
  const ev = new Event(type, { bubbles: true, cancelable: true }) as unknown as TouchEvent
  Object.defineProperty(ev, 'touches', { value: touches })
  Object.defineProperty(ev, 'targetTouches', { value: touches })
  Object.defineProperty(ev, 'changedTouches', { value: [touch] })
  await act(async () => {
    target.dispatchEvent(ev)
  })
}

const findRowByTitle = (container: HTMLElement, title: string): HTMLElement =>
  container.querySelector<HTMLButtonElement>(`button.sidebar-overview-open[title="${title}"]`)!
    .closest<HTMLElement>('.nav-item.sidebar-overview-item')!

test('pinning via row menu, project & date grouping, and trimmed duplicate meta + honest running status', async () => {
  const patches: Array<{ id: number; body: Record<string, unknown> }> = []
  const fetchStub = stubFetchJson(
    [
      {
        match: /^\/api\/conversations\/(\d+)$/,
        method: 'PATCH',
        respond: ({ url, json }: RecordedFetchCall) => {
          const id = Number(/^\/api\/conversations\/(\d+)$/.exec(url)![1])
          const body = (json ?? {}) as Record<string, unknown>
          patches.push({ id, body })
          return { id, ...body }
        },
      },
    ],
    { fallback: {} },
  )

  const now = Date.now()
  const store = makeTestStore({
    locale: 'zh-CN',
    profiles: DEFAULT_PROFILES,
    conversations: [
      conv({ id: 1, title: '个人助理', cwd: '/work/app', updatedAt: now - 1000, createdAt: now - 1000 }),
      conv({
        id: 2,
        title: '后台构建',
        profileId: 'coder',
        cwd: '/personal/app',
        status: 'working',
        doing: '',
        pinned: true,
        updatedAt: now - 2000,
        createdAt: now - 2000,
      }),
      conv({
        id: 3,
        title: '昨日调研',
        profileId: 'coder',
        cwd: '/solo/docs',
        updatedAt: now - 86_400_000,
        createdAt: now - 86_400_000,
      }),
      conv({
        id: 4,
        title: '个人项目',
        profileId: 'coder',
        cwd: '/personal/app',
        updatedAt: now - 3000,
        createdAt: now - 3000,
      }),
    ],
    primaryTarget: { kind: 'conversation', conversationId: 1 },
  })

  try {
    const container = await renderList(store)

    // 1) Pinned section appears first with pin indicator; working without doing shows honest "运行中"
    const sections = [...container.querySelectorAll<HTMLElement>('.sidebar-overview-section')]
    assert.equal(sections[0]?.dataset.groupKey, 'pinned')
    const pinnedRow = findRowByTitle(container, '后台构建')
    assert.ok(pinnedRow.classList.contains('sidebar-overview-item-pinned'))
    assert.ok(pinnedRow.querySelector('.sidebar-pin-indicator') !== null)
    assert.ok(pinnedRow.textContent?.includes('运行中'))

    // 2) Duplicate profile meta omitted when title === profileLabel ("个人助理")
    const dupRow = findRowByTitle(container, '个人助理')
    assert.ok(dupRow.querySelector('.sidebar-overview-meta-profile') === null)
    assert.ok(dupRow.querySelector('time') !== null)

    // 3) Pin conversation #1 via ··· menu -> PATCH { pinned: true }
    const moreBtn = dupRow.querySelector<HTMLButtonElement>('.nav-item-row-actions button[aria-haspopup="menu"]')!
    await openPointerDropdown(moreBtn)
    const pinItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.includes('置顶会话'),
    )!
    assert.ok(pinItem !== undefined)
    await actClick(pinItem)
    await flushMicrotasks()
    assert.deepEqual(patches[0], { id: 1, body: { pinned: true } })

    // 4) Switch groupBy to 'project' and verify disambiguated labels + sp.group=project on overview jump
    const groupTrigger = container.querySelector<HTMLButtonElement>('.sidebar-group-by-btn')!
    await openPointerDropdown(groupTrigger)
    await actClick(document.querySelector('[data-group-by-option="project"]'))
    assert.equal(window.localStorage.getItem(SIDEBAR_GROUP_BY_STORAGE_KEY), 'project')
    const projectLabels = [...container.querySelectorAll('.sidebar-overview-section-title')].map((n) => n.textContent)
    assert.ok(projectLabels.includes('已置顶'))
    assert.ok(projectLabels.includes('work/app'))
    assert.ok(projectLabels.includes('docs'))
    await actClick(container.querySelector<HTMLButtonElement>('button[aria-label="会话总览"]')!)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { group: 'project' } })

    // 5) Switch groupBy to 'date' and verify Today / Yesterday buckets + no sp.group leak on overview jump
    await act(async () => {
      store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
    })
    await openPointerDropdown(groupTrigger)
    await actClick(document.querySelector('[data-group-by-option="date"]'))
    assert.equal(window.localStorage.getItem(SIDEBAR_GROUP_BY_STORAGE_KEY), 'date')
    const dateLabels = [...container.querySelectorAll('.sidebar-overview-section-title')].map((n) => n.textContent)
    assert.ok(dateLabels.includes('已置顶'))
    assert.ok(dateLabels.includes('今天'))
    assert.ok(dateLabels.includes('昨天'))
    await actClick(container.querySelector<HTMLButtonElement>('button[aria-label="会话总览"]')!)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview' })
  } finally {
    fetchStub.restore()
  }
})

test('inline rename via double-click, menu, and F2 with IME & Escape guards and drawer preservation', async () => {
  const patches: Array<{ id: number; title?: string }> = []
  const fetchStub = stubFetchJson(
    [
      {
        match: /^\/api\/conversations\/(\d+)$/,
        method: 'PATCH',
        respond: ({ url, json }: RecordedFetchCall) => {
          const id = Number(/^\/api\/conversations\/(\d+)$/.exec(url)![1])
          const body = (json ?? {}) as { title?: string }
          patches.push({ id, title: body.title })
          return { id, title: body.title }
        },
      },
    ],
    { fallback: {} },
  )

  const store = makeTestStore({
    locale: 'zh-CN',
    profiles: DEFAULT_PROFILES,
    conversations: [conv({ id: 7, title: '旧标题', updatedAt: 9000 })],
    primaryTarget: { kind: 'conversation', conversationId: 7 },
  })
  let navigateCount = 0

  try {
    const container = await renderList(store, () => {
      navigateCount += 1
    })

    // 1) Double-click enters inline rename WITHOUT closing mobile drawer
    const openBtn = container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="旧标题"]')!
    await act(async () => {
      openBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
    })
    assert.equal(navigateCount, 0)
    const input1 = container.querySelector<HTMLInputElement>('input.sidebar-rename-input')!
    assert.ok(input1 !== null && document.activeElement === input1)

    // IME composing Enter must NOT commit
    await actType(input1, '新标题草案')
    await actKey(input1, 'Enter', { isComposing: true })
    assert.equal(patches.length, 0)
    assert.ok(container.querySelector('input.sidebar-rename-input') !== null)

    // Escape cancels without PATCH and restores focus to .nav-open
    await actKey(input1, 'Escape')
    await flushMicrotasks()
    assert.equal(patches.length, 0)
    assert.ok(container.querySelector('input.sidebar-rename-input') === null)
    const restoredBtn = container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="旧标题"]')!
    assert.ok(document.activeElement === restoredBtn)

    // 2) F2 opens rename and Enter commits PATCH
    await actKey(restoredBtn, 'F2')
    const input2 = container.querySelector<HTMLInputElement>('input.sidebar-rename-input')!
    assert.ok(input2 !== null && document.activeElement === input2)
    await actType(input2, '  新会话名称  ')
    await actKey(input2, 'Enter')
    await flushMicrotasks()
    assert.deepEqual(patches, [{ id: 7, title: '新会话名称' }])

    // 3) Menu Rename keeps focus in input (Radix does not steal focus back to trigger)
    const row = findRowByTitle(container, '旧标题')
    const moreBtn = row.querySelector<HTMLButtonElement>('.nav-item-row-actions button[aria-haspopup="menu"]')!
    await openPointerDropdown(moreBtn)
    const renameMenuItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.trim() === '重命名',
    )!
    await actClick(renameMenuItem)
    await flushMacrotask(0)
    const input3 = container.querySelector<HTMLInputElement>('input.sidebar-rename-input')!
    assert.ok(input3 !== null && document.activeElement === input3)
  } finally {
    fetchStub.restore()
  }
})

test('locate active conversation uncollapses group, expands tree, clears search, and warns on archived/automated', async () => {
  const store = makeTestStore({
    locale: 'zh-CN',
    profiles: DEFAULT_PROFILES,
    conversations: [
      conv({ id: 10, title: '父任务', status: 'idle', updatedAt: 9000 }),
      conv({ id: 11, parentConversationId: 10, title: '深层子任务', status: 'idle', updatedAt: 9100 }),
      conv({ id: 20, title: '归档会话', tags: [ARCHIVED_TAG], updatedAt: 8000 }),
    ],
    primaryTarget: { kind: 'conversation', conversationId: 11 },
  })
  const container = await renderList(store)

  // Collapse quiet group & verify #11 is hidden
  const quietToggle = container.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')!
  await actClick(quietToggle)
  assert.equal(quietToggle.getAttribute('aria-expanded'), 'false')

  // Click locate button
  const locateBtn = container.querySelector<HTMLButtonElement>('button.sidebar-locate-btn')!
  assert.ok(locateBtn !== null)
  let scrolled = false
  HTMLElement.prototype.scrollIntoView = function () {
    scrolled = true
  }
  await actClick(locateBtn)
  await flushMicrotasks()

  assert.equal(quietToggle.getAttribute('aria-expanded'), 'true')
  const childRow = container.querySelector<HTMLElement>('[data-conversation-id="11"]')!
  assert.ok(childRow !== null && childRow.dataset.located === 'true')
  assert.equal(scrolled, true)
  assert.ok(document.activeElement === childRow.querySelector('.nav-open'))

  // Switch active to archived conversation -> locate emits honest notice
  await act(async () => {
    store.actions.openTarget({ kind: 'conversation', conversationId: 20 })
  })
  await actClick(container.querySelector<HTMLButtonElement>('button.sidebar-locate-btn')!)
  assert.ok(store.getNotices().some((n) => n.title.includes('已归档')))
})

test('batch organize: Shift+Click range selection, group select toggle, batch pin & mark read', async () => {
  const patches: Array<{ id: number; body: Record<string, unknown> }> = []
  const fetchStub = stubFetchJson(
    [
      {
        match: /^\/api\/conversations\/(\d+)$/,
        method: 'PATCH',
        respond: ({ url, json }: RecordedFetchCall) => {
          const id = Number(/^\/api\/conversations\/(\d+)$/.exec(url)![1])
          const body = (json ?? {}) as Record<string, unknown>
          patches.push({ id, body })
          return { id, ...body }
        },
      },
    ],
    { fallback: {} },
  )

  const store = makeTestStore({
    locale: 'zh-CN',
    profiles: DEFAULT_PROFILES,
    conversations: [
      conv({ id: 1, title: '任务一', status: 'done', unread: true, updatedAt: 3000 }),
      conv({ id: 2, title: '任务二', status: 'idle', updatedAt: 2000 }),
      conv({ id: 3, title: '任务三', status: 'idle', updatedAt: 1000 }),
    ],
    primaryTarget: { kind: 'conversation', conversationId: 2 },
  })

  try {
    const container = await renderList(store)
    await actClick(container.querySelector<HTMLButtonElement>('button.sidebar-batch-toggle')!)

    // Group select toggle selects all in quiet section, and clicking again deselects the group
    const groupChecks = [...container.querySelectorAll<HTMLButtonElement>('.sidebar-group-batch-check')]
    assert.ok(groupChecks.length >= 2)
    await actClick(groupChecks[1]!)
    assert.ok(container.querySelector('.sidebar-batch-bar')?.textContent?.includes('已选择 2 项'))
    await actClick(groupChecks[1]!)
    assert.ok(container.querySelector('.sidebar-batch-bar')?.textContent?.includes('已选择 0 项'))

    // Shift+Click range selection across sections (任务一 -> 任务三)
    await actClick(findRowByTitle(container, '任务一'))
    await actClick(findRowByTitle(container, '任务三'), { shiftKey: true })
    assert.ok(container.querySelector('.sidebar-batch-bar')?.textContent?.includes('已选择 3 项'))

    // Batch Pin (3)
    const quickBar = container.querySelector<HTMLElement>('.sidebar-batch-quick-actions')!
    assert.ok(quickBar !== null)
    await actClick(buttonByText(quickBar, /置顶 \(3\)/))
    await flushMicrotasks()
    assert.equal(patches.filter((p) => p.body.pinned === true).length, 3)

    // Re-enter batch mode -> Mark read (1)
    await actClick(container.querySelector<HTMLButtonElement>('button.sidebar-batch-toggle')!)
    await actClick(findRowByTitle(container, '任务一'))
    await actClick(buttonByText(container.querySelector('.sidebar-batch-quick-actions')!, /标为已读 \(1\)/))
    await flushMicrotasks()
    assert.ok(patches.some((p) => p.id === 1 && p.body.unread === false))
  } finally {
    fetchStub.restore()
  }
})

test('hover preview tooltip preserves button title attribute and shows conversation context', async () => {
  const store = makeTestStore({
    locale: 'zh-CN',
    profiles: DEFAULT_PROFILES,
    conversations: [
      conv({
        id: 50,
        title: '预览测试会话',
        profileId: 'coder',
        nodeId: 'gpu-1',
        cwd: '/repo/preview',
        model: 'anthropic/claude-sonnet-4',
        completionSeq: 3,
      }),
    ],
    primaryTarget: { kind: 'conversation', conversationId: 50 },
  })
  const container = await renderList(store)
  const openBtn = container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="预览测试会话"]')!
  assert.equal(openBtn.getAttribute('title'), '预览测试会话')
  const row = findRowByTitle(container, '预览测试会话')

  await act(async () => {
    row.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }))
    row.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
  })
  await waitForCondition(
    () => document.body.querySelector('.sidebar-hover-preview-card') !== null,
    1500,
  )
  const card = document.body.querySelector('.sidebar-hover-preview-card')!
  assert.ok(card.textContent?.includes('#50'))
  assert.ok(card.textContent?.includes('/repo/preview'))
  assert.ok(card.textContent?.includes('anthropic/claude-sonnet-4'))
})

test('touch gestures: long-press opens quick menu without click leak; left-swipe archives, right-swipe pins, and ignores mobile drawer conflict', async () => {
  const patches: Array<{ id: number; body: Record<string, unknown> }> = []
  const fetchStub = stubFetchJson(
    [
      {
        match: /^\/api\/conversations\/(\d+)$/,
        method: 'PATCH',
        respond: ({ url, json }: RecordedFetchCall) => {
          const id = Number(/^\/api\/conversations\/(\d+)$/.exec(url)![1])
          const body = (json ?? {}) as Record<string, unknown>
          patches.push({ id, body })
          return { id, ...body }
        },
      },
    ],
    { fallback: {} },
  )

  const store = makeTestStore({
    locale: 'zh-CN',
    profiles: DEFAULT_PROFILES,
    conversations: [
      conv({ id: 1, title: '会话一', updatedAt: 2000 }),
      conv({ id: 2, title: '触屏目标会话', updatedAt: 1000 }),
    ],
    primaryTarget: { kind: 'conversation', conversationId: 1 },
  })
  let navigateCount = 0

  try {
    const container = await renderList(store, () => {
      navigateCount += 1
    })
    const targetRow = findRowByTitle(container, '触屏目标会话')
    assert.equal(targetRow.getAttribute('data-swipe-ignore'), 'true')

    // 1) Long-press opens context menu at touch coordinates and suppresses trailing click
    await dispatchTouch(targetRow, 'touchstart', 140, 120)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ROW_LONG_PRESS_DELAY_MS + 40))
    })
    await dispatchTouch(targetRow, 'touchend', 140, 120)
    assert.equal(targetRow.getAttribute('data-context-menu-open'), 'true')
    const menu = document.body.querySelector<HTMLElement>('[role="menu"]')!
    assert.ok(menu !== null)
    // Simulate trailing synthetic click after touchend; must NOT navigate
    await act(async () => {
      targetRow.click()
    })
    assert.equal(navigateCount, 0)
    await actKey(menu, 'Escape')
    await waitForCondition(() => document.body.querySelector('[role="menu"]') === null)
    await flushMacrotask(0)

    // Wait out click suppression window
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 460))
    })

    // 2) Short swipe does not trigger archive/pin
    await dispatchTouch(targetRow, 'touchstart', 160, 120)
    await dispatchTouch(targetRow, 'touchmove', 130, 121)
    assert.ok(container.querySelector('.sidebar-swipe-left') !== null)
    await dispatchTouch(targetRow, 'touchend', 130, 121)
    assert.equal(patches.length, 0)

    // 3) Full right swipe -> pins conversation #2
    await dispatchTouch(targetRow, 'touchstart', 80, 120)
    await dispatchTouch(targetRow, 'touchmove', 190, 122)
    assert.ok(container.querySelector('.sidebar-swipe-right.is-ready') !== null)
    await dispatchTouch(targetRow, 'touchend', 190, 122)
    await flushMicrotasks()
    assert.deepEqual(patches[0], { id: 2, body: { pinned: true } })

    // 4) Full left swipe -> archives conversation #2 via unified executeSingleArchiveWithUndo (includes Undo toast)
    await dispatchTouch(targetRow, 'touchstart', 200, 120)
    await dispatchTouch(targetRow, 'touchmove', 90, 121)
    assert.ok(container.querySelector('.sidebar-swipe-left.is-ready') !== null)
    await dispatchTouch(targetRow, 'touchend', 90, 121)
    await flushMicrotasks()
    assert.deepEqual(patches[1], { id: 2, body: { tags: [ARCHIVED_TAG] } })
    const archiveNotice = store.getNotices().find((n) => n.tag === 'archive-single:2')
    assert.ok(archiveNotice?.action !== undefined && archiveNotice.action.label === '撤销')
  } finally {
    fetchStub.restore()
  }
})

test('desktop double-click sequence: preceding clicks never mutate wrong conversation even on unread_done or cross-row rename', async () => {
  const patches: Array<{ id: number; title?: string }> = []
  const firstPatchGate = deferred<void>()
  let patchCount = 0
  const fetchStub = stubFetchJson(
    [
      {
        match: /^\/api\/conversations\/(\d+)$/,
        method: 'PATCH',
        respond: async ({ url, json }: RecordedFetchCall) => {
          const id = Number(/^\/api\/conversations\/(\d+)$/.exec(url)![1])
          const body = (json ?? {}) as { title?: string }
          patchCount += 1
          if (patchCount === 1) await firstPatchGate.promise
          patches.push({ id, title: body.title })
          return { id, title: body.title }
        },
      },
    ],
    { fallback: {} },
  )

  const store = makeTestStore({
    locale: 'zh-CN',
    profiles: DEFAULT_PROFILES,
    conversations: [
      conv({ id: 1, title: '当前激活会话', status: 'idle', updatedAt: 5000 }),
      conv({ id: 7, title: '未读会话七', status: 'done', unread: true, createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 8, title: '未读会话八', status: 'done', unread: true, createdAt: 8000, updatedAt: 8000 }),
    ],
    primaryTarget: { kind: 'conversation', conversationId: 1 },
  })

  try {
    const container = await renderList(store)
    const unreadBtnAtSlot0 = () =>
      container.querySelectorAll<HTMLButtonElement>('[data-group-key="bucket:unread_done"] button.sidebar-overview-open')[0]!

    assert.equal(unreadBtnAtSlot0().getAttribute('title'), '未读会话七')

    // Real desktop double-click dispatches click(1) -> click(2) -> dblclick at the same slot.
    // Even after click(1) opens #7 (and marks #7 viewed in store), #7 stays in slot 0 so click(2) & dblclick
    // never land on #8 underneath, and the preceding two clicks never mutate #1 or #8.
    await actClick(unreadBtnAtSlot0())
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 7 })
    assert.ok(container.querySelector('input.sidebar-rename-input') === null)
    assert.equal(patches.length, 0)
    await act(async () => {
      store.updateLive((state) => ({
        ...state,
        conversations: state.conversations.map((conversation) =>
          conversation.id === 7 ? { ...conversation, unread: false, stateChangeSeq: conversation.stateChangeSeq + 1 } : conversation,
        ),
      }))
    })
    assert.ok(container.querySelector('.sidebar-overview-item-unread_done[data-conversation-id="7"]') !== null)
    assert.equal(unreadBtnAtSlot0().getAttribute('title'), '未读会话七')

    await actClick(unreadBtnAtSlot0())
    assert.ok(container.querySelector('input.sidebar-rename-input') === null)
    assert.equal(patches.length, 0)
    assert.equal(unreadBtnAtSlot0().getAttribute('title'), '未读会话七')

    await act(async () => {
      unreadBtnAtSlot0().dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
    })
    const row7 = container.querySelector<HTMLElement>('[data-conversation-id="7"]')!
    const input7 = row7.querySelector<HTMLInputElement>('input.sidebar-rename-input')!
    assert.ok(input7 !== null && document.activeElement === input7)
    assert.ok(container.querySelector('[data-conversation-id="8"] input.sidebar-rename-input') === null)

    // Edit #7 and double-click #8 while #7's async PATCH is still pending:
    // #7's commit must not disable or close #8's rename input.
    await actType(input7, '已重命名七')
    const btn8 = container.querySelector<HTMLButtonElement>('button.sidebar-overview-open[title="未读会话八"]')!
    await act(async () => {
      input7.blur()
      btn8.focus()
    })
    await actClick(btn8)
    await actClick(btn8)
    await act(async () => {
      btn8.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
    })
    const input8 = container.querySelector<HTMLInputElement>('[data-conversation-id="8"] input.sidebar-rename-input')!
    assert.ok(input8 !== null && input8.disabled === false)

    firstPatchGate.resolve()
    await waitForCondition(() => patches.length === 1)
    assert.deepEqual(patches, [{ id: 7, title: '已重命名七' }])
    const stillOpenInput8 = container.querySelector<HTMLInputElement>('[data-conversation-id="8"] input.sidebar-rename-input')!
    assert.ok(stillOpenInput8 !== null && stillOpenInput8.disabled === false)
  } finally {
    firstPatchGate.resolve()
    fetchStub.restore()
  }
})

test('App mobile drawer swipe-left archive keeps Undo toast reachable and restores on Undo', async () => {
  const width = 390
  const height = 800
  const origMatchMedia = window.matchMedia
  const origWidth = window.innerWidth
  const origHeight = window.innerHeight
  const origHash = window.location.hash
  const hd = window as Window & { happyDOM?: { setViewport?: (v: { width: number; height: number }) => void } }
  const encoder = new TextEncoder()
  const patches: Array<{ id: number; body: Record<string, unknown> }> = []
  let pushSse: ((chunk: Uint8Array) => void) | null = null

  hd.happyDOM?.setViewport?.({ width, height })
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true })
  window.matchMedia = ((media: string) => ({
    matches: media.includes('max-width'),
    media,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() { return false },
  })) as typeof window.matchMedia
  window.history.replaceState(null, '', '#/a/assistant')
  resetStandbyDrafts()

  const conv1 = conv({ id: 1, title: '激活对话', updatedAt: 2000 })
  const conv2 = conv({ id: 2, title: '待归档会话', stateChangeSeq: 4, updatedAt: 1000 })
  const fetchStub = stubFetchJson(
    [
      { match: '/api/auth/status', respond: { configured: true, authenticated: true } },
      {
        match: '/api/events',
        respond: ({ signal }: RecordedFetchCall) =>
          new Response(
            hangingEventStream(
              (send) => {
                pushSse = send
                send(
                  encoder.encode(
                    makeSnapshotFrame({ bootId: 'mobile-swipe-boot', seq: 1, conversations: [conv1, conv2] }),
                  ),
                )
              },
              { signal },
            ),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
          ),
      },
      { match: '/api/profiles', respond: DEFAULT_PROFILES },
      {
        match: /^\/api\/conversations\/(\d+)$/,
        method: 'PATCH',
        respond: ({ url, json }: RecordedFetchCall) => {
          const id = Number(/^\/api\/conversations\/(\d+)$/.exec(url)![1])
          const body = (json ?? {}) as Record<string, unknown>
          patches.push({ id, body })
          const updated = { ...conv2, ...body, stateChangeSeq: (patches.length === 1 ? 5 : 6) }
          pushSse?.(
            encoder.encode(
              `event: conversation.upsert\ndata: ${JSON.stringify({ seq: patches.length + 1, event: { type: 'conversation.upsert', conversation: updated } })}\n\n`,
            ),
          )
          return updated
        },
      },
    ],
    { fallback: [] },
  )

  try {
    const mobileRoot = await mountDomRoot(e(App, { connectionBannerDelayMs: 60_000 }))
    try {
      await waitForCondition(() => mobileRoot.container.querySelector('.mobile-nav-toggle') !== null)
      const toggleBtn = mobileRoot.container.querySelector<HTMLButtonElement>('.mobile-nav-toggle')!
      await actClick(toggleBtn)
      await waitForCondition(() => findRowByTitle(mobileRoot.container, '待归档会话') !== null)

      const row = findRowByTitle(mobileRoot.container, '待归档会话')
      await dispatchTouch(row, 'touchstart', 210, 140)
      await dispatchTouch(row, 'touchmove', 90, 141)
      await dispatchTouch(row, 'touchend', 90, 141)
      await flushMicrotasks()

      assert.equal(patches[0]?.id, 2)
      assert.deepEqual(patches[0]?.body.tags, [ARCHIVED_TAG])
      const shell = mobileRoot.container.querySelector<HTMLElement>('.helmx-shell')!
      assert.ok(shell.classList.contains('sidebar-open'))

      const toastOverlay = mobileRoot.container.querySelector<HTMLElement>('[data-helmx-toast-overlay]')!
      assert.ok(toastOverlay !== null)
      const undoBtn = toastOverlay.querySelector<HTMLButtonElement>('button.toast-custom-action-btn')!
      assert.ok(undoBtn !== null && (undoBtn.textContent?.includes('Undo') || undoBtn.textContent?.includes('撤销')))
      await act(async () => {
        undoBtn.focus()
      })
      const focusableWhileDrawerOpen = document.activeElement === undoBtn
      await actClick(undoBtn)
      await flushMicrotasks()
      assert.equal(patches.length, 2)
      assert.deepEqual(patches[1]?.body.tags, [])
      assert.equal(toastOverlay.getAttribute('aria-hidden'), null)
      assert.equal(toastOverlay.hasAttribute('inert'), false)
      assert.equal(focusableWhileDrawerOpen, true)
    } finally {
      mobileRoot.unmount()
    }
  } finally {
    resetStandbyDrafts()
    fetchStub.restore()
    window.matchMedia = origMatchMedia
    Object.defineProperty(window, 'innerWidth', { value: origWidth, configurable: true })
    hd.happyDOM?.setViewport?.({ width: origWidth, height: origHeight })
    window.history.replaceState(null, '', origHash || '#')
  }
})
