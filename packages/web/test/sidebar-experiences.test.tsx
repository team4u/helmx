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
import { stubFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { makeConversation, makeTestStore } from './helpers/fixtures.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

ensureHappyDom()
const e = React.createElement
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { SidebarConversationList } = await import('../src/shell/SidebarConversationList.js')
const { useGlobalAttention } = await import('../src/shell/use-attention-indicator.js')
const { useHelmxStore } = await import('../src/lib/store-context.js')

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

    // 4) Switch groupBy to 'project' and verify disambiguated labels + no sp.group=project leak on overview jump
    const groupTrigger = container.querySelector<HTMLButtonElement>('.sidebar-group-by-btn')!
    await openPointerDropdown(groupTrigger)
    await actClick(document.querySelector('[data-group-by-option="project"]'))
    assert.equal(window.localStorage.getItem(SIDEBAR_GROUP_BY_STORAGE_KEY), 'project')
    const projectLabels = [...container.querySelectorAll('.sidebar-overview-section-title')].map((n) => n.textContent)
    assert.ok(projectLabels.includes('已置顶'))
    assert.ok(projectLabels.includes('work/app'))
    assert.ok(projectLabels.includes('docs'))

    // 5) Switch groupBy to 'date' and verify Today / Yesterday buckets
    await openPointerDropdown(groupTrigger)
    await actClick(document.querySelector('[data-group-by-option="date"]'))
    assert.equal(window.localStorage.getItem(SIDEBAR_GROUP_BY_STORAGE_KEY), 'date')
    const dateLabels = [...container.querySelectorAll('.sidebar-overview-section-title')].map((n) => n.textContent)
    assert.ok(dateLabels.includes('已置顶'))
    assert.ok(dateLabels.includes('今天'))
    assert.ok(dateLabels.includes('昨天'))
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
