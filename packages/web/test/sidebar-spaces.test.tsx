/**
 * 侧栏空间切换、工作集快速切换、批量管理、分组切换、键盘漫游与双语交互测试（happy-dom）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, PluginUiContribution } from '@helmx/protocol'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import type { LocalePreference } from '../src/lib/types.js'
import { SIDEBAR_GROUP_BY_STORAGE_KEY, SIDEBAR_RECENT_QUIET_LIMIT } from '../src/overview/overview-model.js'
import {
  actClick,
  actKey,
  actType,
  buttonByText,
  flushMicrotasks,
  mountDomRoot,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { stubFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { makeConversation, makeTestStore } from './helpers/fixtures.js'
import type { HelmxExternalStore, HelmxStoreActions } from '../src/lib/helmx-store.js'

const { Sidebar } = await import('../src/shell/Sidebar.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')
const { ScreenHost } = await import('../src/screens/ScreenHost.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const e = React.createElement

const conv = (partial: Partial<ConversationSummary> & { id: number }): ConversationSummary =>
  makeConversation({
    title: `会话 ${partial.id}`,
    model: 'zhipu/glm-4.6',
    completionSeq: 1,
    createdAt: partial.id * 1000,
    updatedAt: partial.id * 1000,
    ...partial,
  })

const HERDR_VIEW = {
  pluginId: 'builtin:herdr',
  surface: 'sidebar.item',
  spec: { id: 'herdr', label: 'Herdr 终端', icon: 'terminal', target: 'screen:builtin:herdr/overview' },
} as const satisfies PluginUiContribution

const DEFAULT_PROFILES = [{ id: 'assistant', name: '个人助理' }, { id: 'coder', name: '编码专员' }]

const makeStore = (): HelmxExternalStore =>
  makeTestStore({
    conversations: [
      conv({ id: 1, title: '个人助理', updatedAt: 10_000 }),
      conv({ id: 10, title: '周末计划', updatedAt: 9000 }),
      conv({ id: 11, title: '代码审查', updatedAt: 8000 }),
      conv({ id: 40, title: '重构方案', profileId: 'coder', updatedAt: 7000 }),
    ],
    profiles: DEFAULT_PROFILES,
    uiContributions: [HERDR_VIEW],
    primaryTarget: { kind: 'conversation', conversationId: 1 },
  })

let mounted: MountedDomRoot | undefined
let activeStore: HelmxExternalStore | null = null

function LiveSidebar({ onClose }: { onClose?: () => void }): React.ReactElement {
  return onClose ? e(Sidebar as React.ComponentType<{ onClose?: () => void }>, { onClose }) : e(Sidebar)
}

function NavBubbleWrap({
  onBubble,
  children,
}: { onBubble: () => void; children?: React.ReactNode }): React.ReactElement {
  return e(
    'div',
    { onClick: (ev: React.MouseEvent<HTMLDivElement>) => {
      if ((ev.target as HTMLElement).closest('.nav-item')) onBubble() } },
    children,
  )
}

function cleanup(): void {
  mounted?.unmount()
  mounted = undefined
  activeStore?.dispose()
  activeStore = null
  document.body.innerHTML = ''
  window.localStorage.removeItem(SIDEBAR_GROUP_BY_STORAGE_KEY)
}

afterEach(cleanup)

async function render(store: HelmxExternalStore, element: React.ReactElement): Promise<void> {
  mounted?.unmount()
  activeStore?.dispose()
  activeStore = store
  mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, element))
}

async function openPointerDropdown(trigger: HTMLElement): Promise<void> {
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    trigger.click()
  })
}

const findRow = (needle: string): HTMLElement =>
  [...document.body.querySelectorAll<HTMLElement>(
    '.sidebar-overview-item')].find((el) => el.textContent?.includes(needle))!

test('Sidebar 空间切换：从会话栏打开总览，切换空间后按工作区标签 MRU 恢复总览', async () => {
  const store = makeStore()
  await render(store, e(LiveSidebar))

  const body = document.body
  assert.ok(body.querySelector('.activity-rail') && body.querySelector('.sidebar-overview-group'))
  const railSearchBtn = body.querySelector<HTMLButtonElement>('.activity-rail button.rail-search-btn')
  assert.ok(railSearchBtn !== null, 'global search button should live in ActivityRail')
  assert.ok(
    body.querySelector('.sidebar-header button[aria-label*="search"], .sidebar-header button[aria-label*="搜索"]') === null,
    'global search button should not render inside contextual sidebar-header',
  )
  await actClick(railSearchBtn)
  assert.deepEqual(store.getActiveModal(), { kind: 'command-palette' })
  store.actions.setActiveModal(null)
  const overview = body.querySelector<HTMLButtonElement>('button[aria-label="Conversation overview"]')!
  assert.ok(!body.textContent!.includes('Herdr 终端'))
  await actClick(overview)
  assert.equal(overview.getAttribute('aria-current'), 'page')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview' })
  const convSpaceBtn = body.querySelector<HTMLButtonElement>('button[aria-label="Conversations space"]')!
  assert.ok(convSpaceBtn.classList.contains('rail-btn-active'))

  await actClick(body.querySelector('button[aria-label="Views space"]'))
  assert.ok(body.textContent!.includes('Herdr 终端') && body.querySelector('.sidebar-overview-group') === null)

  await actClick(convSpaceBtn)
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview' })
})

test('Sidebar 设置空间：点击设置空间按钮切换列表，点击插件中心调用 openTarget', async () => {
  const store = makeStore()
  await render(store, e(Sidebar))

  await actClick(document.body.querySelector('button[aria-label="Settings space"]'))
  assert.ok(document.body.querySelector('.settings-nav') !== null)
  const pluginsItem = [
    ...document.body.querySelectorAll<HTMLButtonElement>('.settings-nav-item .nav-item-main')].find((el) =>
    el.textContent!.includes('Plugin Center'),
  )!
  await actClick(pluginsItem)
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'plugins' })
  assert.equal(store.getRightTarget(), null)
})

test('Sidebar 工作集截断、在场保底、近期排序与全量搜索透传至总览', async () => {
  const quietConvs = Array.from({ length: SIDEBAR_RECENT_QUIET_LIMIT + 3 }, (_, idx) =>
    conv({ id: idx + 100, title: `历史会话 ${idx + 100}`, profileId: idx === 0 ? 'coder' : 'assistant',
      createdAt: (idx + 100) * 1000, updatedAt: (idx + 100) * 1000 }),
  )
  const store = makeTestStore({
    locale: 'zh-CN',
    conversations: [conv({ id: 1, title: '正在跑的任务', status: 'working', doing: '跑测试', createdAt: 500, updatedAt: 500 }),
      ...quietConvs],
    profiles: DEFAULT_PROFILES,
    primaryTarget: { kind: 'conversation', conversationId: 100 },
  })
  let closeCount = 0
  await render(store, e(LiveSidebar, { onClose: () => { closeCount += 1 } }))

  assert.equal(document.body.querySelectorAll('.sidebar-overview-item').length, 10)
  assert.ok(document.body.textContent!.includes('历史会话 100') && !document.body.textContent!.includes('历史会话 101'))
  assert.ok(document.body.querySelector<HTMLButtonElement>(
    '.sidebar-view-all-btn')?.textContent?.includes('查看全部 12 个会话'))

  await actClick(document.body.querySelector('button[aria-label="筛选会话"]'))
  const input = document.body.querySelector<HTMLInputElement>('.sidebar-search-input')!
  assert.ok(document.activeElement === input)
  await actType(input, '历史会话 101')
  assert.equal(findRow('历史会话 101').querySelector('time')?.getAttribute('datetime'), new Date(101000).toISOString())
  assert.ok(document.body.textContent!.includes('历史会话 101'))

  const openMatchesBtn = document.body.querySelector<HTMLButtonElement>('.sidebar-view-all-btn')!
  assert.ok(openMatchesBtn.textContent!.includes('在会话总览中查看匹配'))
  await actKey(input, 'Enter', { isComposing: true })
  assert.equal(closeCount, 0)
  await actKey(input, 'ArrowDown')
  assert.ok(document.activeElement === document.body.querySelector('.sidebar-overview-open'))
  input.focus()
  await actKey(input, 'Enter')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { q: '历史会话 101' } })
  assert.equal(closeCount, 1)

  await actKey(input, 'Escape')
  assert.ok(input.value === '' && document.body.querySelector('.sidebar-search-input') !== null)
  await actKey(input, 'Escape')
  assert.ok(document.body.querySelector('.sidebar-search-input') === null &&
    document.body.querySelector('.sidebar-view-archived-btn') === null)
})

test('Sidebar 底部已归档会话入口与搜索无未归档命中时的总览下钻兜底', async () => {
  const store = makeTestStore({
    locale: 'zh-CN',
    conversations: [
      conv({ id: 1, title: '当前未归档话题', createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 2, title: '旧方案封存一', tags: [ARCHIVED_TAG], createdAt: 5000, updatedAt: 5000 }),
      conv({ id: 3, title: '旧方案封存二', profileId: 'coder', tags: [ARCHIVED_TAG], createdAt: 4000, updatedAt: 4000 }),
      conv({ id: 4, parentConversationId: 2, title: '已归档子任务', tags: [ARCHIVED_TAG], createdAt: 5100 }),
      conv({ id: 5, title: '自动化归档', ownedBy: 'helmx', tags: [ARCHIVED_TAG], createdAt: 3000 }),
    ],
    profiles: DEFAULT_PROFILES,
    primaryTarget: { kind: 'conversation', conversationId: 1 },
  })
  let closeCount = 0
  await render(store, e(LiveSidebar, { onClose: () => { closeCount += 1 } }))

  const archivedBtn = document.body.querySelector<HTMLButtonElement>('.sidebar-view-all-btn.sidebar-view-archived-btn')!
  assert.ok(archivedBtn?.textContent?.includes('已归档会话 (2)'))
  await actClick(archivedBtn)
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { bucket: 'archived' } })
  assert.equal(closeCount, 1)

  await actClick(document.body.querySelector('button[aria-label="筛选会话"]'))
  await actType(document.body.querySelector<HTMLInputElement>('.sidebar-search-input')!, '旧方案封存')
  assert.ok(document.body.querySelectorAll('.sidebar-overview-item').length === 0 &&
    document.body.querySelector('.sidebar-view-archived-btn') === null)
  const matchesBtn = document.body.querySelector<HTMLButtonElement>('.sidebar-view-all-btn')!
  assert.ok(matchesBtn.textContent?.includes('在会话总览中查看匹配'))
  await actClick(matchesBtn)
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { q: '旧方案封存' } })
  assert.equal(closeCount, 2)
})

test('Sidebar 分组栏新话题入口与空态引导：单角色直进待命；多角色下拉不误关移动端抽屉，选角后进待命并关闭', async () => {
  const singleStore = makeTestStore({
    locale: 'zh-CN',
    conversations: [],
    profiles: [{ id: 'assistant', name: '个人助理' }],
    primaryTarget: { kind: 'agent', profileId: 'assistant' },
  })
  let closeCount = 0
  await render(singleStore, e(LiveSidebar, { onClose: () => { closeCount += 1 } }))

  assert.ok(document.body.querySelector('.sidebar-overview-empty') !== null)
  assert.ok(document.body.querySelector('.sidebar-batch-toggle') === null)
  assert.equal(document.body.querySelectorAll('button[aria-label="新话题"]').length, 1)
  const singleBtn = document.body.querySelector<HTMLButtonElement>('.sidebar-new-topic-btn')!
  assert.ok(singleBtn.classList.contains('is-active'))
  await actClick(singleBtn)
  assert.deepEqual(singleStore.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant' })
  assert.equal(closeCount, 1)

  // 多角色：打开下拉不冒泡到 .nav-item 关闭抽屉，选角后导航并关闭
  const multiStore = makeStore()
  let multiClose = 0
  let navBubble = 0
  await render(multiStore,
    e(NavBubbleWrap, { onBubble: () => { navBubble += 1 } }, e(LiveSidebar, { onClose: () => { multiClose += 1 } })))

  await openPointerDropdown(document.body.querySelector<HTMLButtonElement>('.sidebar-new-topic-btn')!)
  assert.ok(navBubble === 0 && multiClose === 0)
  const coderItem = [
    ...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes('编码专员'))!
  await actClick(coderItem)
  assert.deepEqual(multiStore.getPrimaryTarget(), { kind: 'agent', profileId: 'coder' })
  assert.equal(multiClose, 1)
})

test('Sidebar 工作集态势分节、分屏焦点、后代展开、搜索防藏匿与移动端防误关', async () => {
  const store = makeTestStore({
    locale: 'zh-CN',
    conversations: [
      conv({ id: 10, title: '审批主任务', status: 'idle', createdAt: 9000 }),
      conv({ id: 11, parentConversationId: 10, title: '待审批子代理', status: 'blocked', pendingAskCount: 1,
        pendingAskSince: Date.now() - 12_000, createdAt: 9200 }),
      conv({ id: 12, parentConversationId: 10, title: '已完成调研', status: 'idle', createdAt: 9100 }),
      conv({ id: 20, title: '远程重构中', profileId: 'coder', nodeId: 'gpu-1', status: 'working', doing: '执行类型检查',
        runStartedAt: Date.now() - 35_000, createdAt: 8000 }),
      conv({ id: 30, title: '未读汇报', status: 'done', unread: true, runDurationMs: 95_000, createdAt: 7000 }),
      conv({ id: 40, title: '历史安静话题', profileId: 'coder', status: 'idle', runDurationMs: 120_000, createdAt: 6000 }),
      conv({ id: 41, parentConversationId: 40, title: '安静历史子会话', profileId: 'coder', status: 'idle', createdAt: 6100 }),
    ],
    profiles: DEFAULT_PROFILES,
    primaryTarget: { kind: 'conversation', conversationId: 20 },
    rightTarget: { kind: 'conversation', conversationId: 11 },
    focusedPanel: 'primary',
  })

  let closeCount = 0
  let shellBubble = 0
  await render(store,
    e(NavBubbleWrap, { onBubble: () => { shellBubble += 1 } }, e(LiveSidebar, { onClose: () => { closeCount += 1 } })))

  assert.deepEqual([...document.body.querySelectorAll('.sidebar-overview-section-title')].map((el) => el.textContent),
    ['需处理', '未读完成', '进行中', '空闲'])
  assert.ok(!document.body.textContent!.includes('累计'))

  const runningItem = findRow('远程重构中')
  assert.ok(runningItem.className.includes('nav-item-active') && runningItem.className.includes('nav-item-focused'))
  assert.ok(runningItem.querySelector('.nav-pane-tag') === null)
  assert.ok(runningItem.textContent!.includes('编码专员') && runningItem.textContent!.includes('@gpu-1') &&
    runningItem.textContent!.includes('执行类型检查'))

  const waitingRoot = findRow('审批主任务')
  assert.ok(waitingRoot.className.includes('sidebar-overview-item-branch'))
  const descRows = [...document.body.querySelectorAll('.sidebar-overview-descendant')]
  assert.ok(descRows.length === 1 && descRows[0]!.textContent!.includes('待审批子代理') &&
    descRows[0]!.className.includes('nav-item-split'))
  assert.ok(descRows[0]!.querySelector('.nav-pane-tag') === null)

  await act(async () => store.actions.setFocusedPanel('split'))
  assert.ok(document.body.querySelector('.sidebar-overview-descendant')!.className.includes('nav-item-active') &&
    runningItem.className.includes('nav-item-split'))

  await actClick(waitingRoot.querySelector('.sidebar-overview-open'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 10 })
  assert.ok(closeCount === 1 && shellBubble === 1)

  await actClick(findRow('历史安静话题').querySelector('button.sidebar-overview-desc-toggle'))
  assert.ok(closeCount === 1 && shellBubble === 1 && document.body.textContent!.includes('安静历史子会话'))

  const quietSubBtn = [
    ...document.body.querySelectorAll<HTMLButtonElement>('.sidebar-overview-descendant .nav-item-main')].find((el) =>
    el.textContent?.includes('安静历史子会话'),
  )!
  await actClick(quietSubBtn)
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 41 })
  assert.equal(closeCount, 2)

  // 折叠空闲分节 + 搜索防藏匿临时展开 + 清空还原折叠态
  const quietToggle = [
    ...document.body.querySelectorAll<HTMLButtonElement>(
      '.sidebar-overview-section-toggle')].find((el) => el.textContent?.includes('空闲'))!
  await actClick(quietToggle)
  assert.ok(quietToggle.getAttribute('aria-expanded') === 'false' && !document.body.textContent!.includes('历史安静话题'))

  await actClick(document.body.querySelector('button[aria-label="筛选会话"]'))
  const input = document.body.querySelector<HTMLInputElement>('.sidebar-search-input')!
  await actType(input, '历史安静')
  assert.ok(document.body.textContent!.includes('历史安静话题'))
  await actType(input, '')
  assert.ok(!document.body.textContent!.includes('历史安静话题'))
})

test('Sidebar 会话行全行命中与非模态菜单：点击行外缘/meta 一次直达切换，打开行菜单时点击其他会话一次切换', async () => {
  const store = makeTestStore({
    conversations: [
      conv({ id: 1, title: '个人助理', updatedAt: 3000 }),
      conv({ id: 2, title: '周末计划', nodeId: 'remote-a', updatedAt: 2000 }),
      conv({ id: 3, title: '代码评审', updatedAt: 1000 }),
    ],
    profiles: DEFAULT_PROFILES,
    primaryTarget: { kind: 'conversation', conversationId: 1 },
  })
  await render(store, e(LiveSidebar))

  const rows = [...document.body.querySelectorAll<HTMLElement>('.sidebar-overview-item')]
  const weekendRow = findRow('周末计划')
  await actClick(weekendRow.querySelector('.sidebar-overview-meta-node'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 })

  await actClick(findRow('代码评审'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 3 })

  await act(async () => {
    rows[0]!.querySelector<HTMLButtonElement>('.nav-item-row-actions button')!.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }),
    )
  })
  assert.ok(document.querySelectorAll('[role="menuitem"]').length > 0 && document.body.style.pointerEvents !== 'none')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 3 })

  await openPointerDropdown(weekendRow)
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 })
  assert.equal(document.querySelectorAll('[role="menuitem"]').length, 0)
})

test('Sidebar Rail 底部偏好设置按钮：统一面板（主题/密度/字号/语言/通知），切换经真实 setLocalePreference 且展示随 locale', async () => {
  const prefCalls: Array<Parameters<HelmxStoreActions['setLocalePreference']>[0]> = []
  const store = makeTestStore({
    conversations: [conv({ id: 1, title: '个人助理' }), conv({ id: 40, title: '重构方案', profileId: 'coder' })],
    profiles: DEFAULT_PROFILES,
    uiContributions: [HERDR_VIEW],
    primaryTarget: { kind: 'conversation', conversationId: 1 },
    locale: 'en',
    localePreference: 'auto',
  })
  const realSet = store.actions.setLocalePreference
  ;(store.actions as unknown as { setLocalePreference: (p: LocalePreference) => void }).setLocalePreference = (p) => {
    prefCalls.push(p)
    realSet(p)
  }
  await render(store, e(LiveSidebar))

  const railFooter = document.body.querySelector('.activity-rail-footer')!
  const trigger = railFooter.querySelector<HTMLButtonElement>('button.sidebar-appearance-toggle')!
  assert.ok(trigger !== null)
  assert.ok(trigger.getAttribute('aria-label') === 'Preferences' && trigger.getAttribute('title') === null)

  await act(async () => trigger.focus())
  assert.equal(document.body.querySelector('.helmx-tooltip-content')?.textContent, 'Preferences (Standard · Default text)')
  await act(async () => trigger.blur())

  await actClick(trigger)
  await flushMicrotasks()
  const popover = document.body.querySelector<HTMLElement>('.appearance-preferences-popover')!
  assert.ok(popover !== null)
  const zhTab = [...popover.querySelectorAll<HTMLElement>('[role="tab"]')].find(
    (el) => el.textContent?.trim() === '简体中文',
  )!
  assert.ok(zhTab !== undefined)
  await act(async () => {
    zhTab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
    zhTab.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }))
    zhTab.click()
  })
  await flushMicrotasks()
  assert.deepEqual(prefCalls, ['zh-CN'])

  assert.equal(
    document.body.querySelector(
      '.activity-rail-footer button.sidebar-appearance-toggle')?.getAttribute('aria-label'), '偏好设置')
  // Shortcuts cheat-sheet entry lives in the rail footer (global, not only on the standby page) and is localized
  const shortcutsBtn = document.body.querySelector<HTMLButtonElement>(
    '.activity-rail-footer button.sidebar-shortcuts-toggle',
  )!
  assert.ok(shortcutsBtn !== null)
  assert.match(shortcutsBtn.getAttribute('aria-label') ?? '', /^全部快捷键 \(/)
  await actClick(shortcutsBtn)
  await flushMicrotasks()
  assert.equal(store.getActiveModal()?.kind, 'shortcuts')
  await act(async () => store.actions.setActiveModal(null))
  assert.ok(document.body.querySelector('.sidebar-overview-open-btn') === null)
  assert.equal(document.body.querySelector('.sidebar-context-title')?.textContent, '会话')
  assert.equal(document.body.querySelector('.sidebar-group-by-label')?.textContent, '按状态')

  const navDesc = Object.getOwnPropertyDescriptor(Navigator.prototype,
    'languages') ?? Object.getOwnPropertyDescriptor(navigator, 'languages')
  Object.defineProperty(navigator, 'languages', { value: ['zh-CN'], configurable: true })
  try {
    await act(async () => store.setLocalePreference('auto'))
  } finally {
    if (navDesc !== undefined) Object.defineProperty(navigator, 'languages', navDesc)
    else delete (navigator as unknown as Record<string, unknown>).languages
  }
  assert.equal(store.getPrefsSlice().localePreference, 'auto')
})

test('CommandPaletteModal 与 ScreenHost 双语本地化及语言循环命令（Auto -> English -> 简体中文）', async () => {
  const prefCalls: string[] = []
  const store = makeTestStore({ locale: 'zh-CN', localePreference: 'auto', activeModal: { kind: 'command-palette' } })
  const real = store.actions.setLocalePreference
  ;(store.actions as unknown as { setLocalePreference: (p: LocalePreference) => void }).setLocalePreference = (p) => {
    prefCalls.push(p)
    real(p)
  }
  await render(store, e(OmniboxModal, { onClose: () => {} }))

  const dialog = document.querySelector('.helmx-modal[aria-label="命令面板与全局搜索"]')!
  await actClick(
    [...dialog.querySelectorAll<HTMLElement>(
      '[data-idx].nav-item')].find((el) => el.textContent?.includes('切换语言为 English')))
  assert.deepEqual(prefCalls, ['en'])

  await render(
    makeTestStore({ locale: 'zh-CN',
      primaryTarget: { kind: 'screen', pluginId: 'ext:missing', screenId: 'overview' } }),
    e(ScreenHost, { pluginId: 'ext:missing', screenId: 'overview' }),
  )
  assert.ok(document.body.textContent?.includes('未找到视图 ext:missing/overview'))
})

test('Sidebar 工作集分组切换（按状态 / 按角色 / 按节点）：还原智能体空站位与独立近期上限、持久化及移动端防误关', async () => {
  const coderQuiet = Array.from({ length: 7 }, (_, idx) =>
    conv({ id: 200 + idx, title: `编码历史 ${idx + 1}`, profileId: 'coder', nodeId: idx === 0 ? 'gpu-1' : undefined,
      createdAt: 50_000 + idx * 1000, updatedAt: 50_000 + idx * 1000 }),
  )
  const store = makeTestStore({
    locale: 'zh-CN',
    conversations: [conv({ id: 10, title: '助理早期话题', createdAt: 1000, updatedAt: 1000 }), ...coderQuiet],
    profiles: [...DEFAULT_PROFILES, { id: 'researcher', name: '调研专员' }],
    primaryTarget: { kind: 'conversation', conversationId: 206 },
  })
  let closeCount = 0
  let navBubble = 0
  await render(store,
    e(NavBubbleWrap, { onBubble: () => { navBubble += 1 } }, e(LiveSidebar, { onClose: () => { closeCount += 1 } })))

  const groupTrigger = document.body.querySelector<HTMLButtonElement>('.sidebar-group-by-btn')!
  assert.equal(groupTrigger.querySelector('.sidebar-group-by-label')?.textContent, '按状态')
  await openPointerDropdown(groupTrigger)
  assert.equal(navBubble, 0)

  await actClick(document.querySelector('[data-group-by-option="profile"]'))
  assert.equal(window.localStorage.getItem(SIDEBAR_GROUP_BY_STORAGE_KEY), 'profile')
  assert.equal(groupTrigger.querySelector('.sidebar-group-by-label')?.textContent, '按角色')

  const profileSections = [...document.body.querySelectorAll<HTMLElement>('.sidebar-overview-section-profile')]
  assert.equal(profileSections.length, 3)
  assert.ok(document.body.textContent!.includes('助理早期话题') && document.body.textContent!.includes('调研专员'))
  const coderSection = profileSections.find((s) => s.dataset.groupKey === 'profile:coder')!
  assert.equal(coderSection.querySelectorAll('.sidebar-overview-meta-profile').length, 0)
  assert.equal(coderSection.querySelectorAll('.sidebar-overview-item').length, 5)
  assert.ok(coderSection.querySelector('.sidebar-overview-section-count') === null)

  const coderToggle = coderSection.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')!
  await actClick(coderToggle)
  assert.equal(coderSection.querySelector('.sidebar-overview-section-count')?.textContent, '5')
  await actClick(coderToggle)

  await actClick(document.body.querySelector('.sidebar-overview-section-empty-agent'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'researcher' })
  assert.equal(closeCount, 1)

  await actClick(coderSection.querySelector('.sidebar-section-new-topic-btn'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'coder' })
  assert.equal(closeCount, 2)

  await actClick(document.body.querySelector('.sidebar-view-all-btn'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { group: 'profile' } })

  await openPointerDropdown(groupTrigger)
  await actClick(document.querySelector('[data-group-by-option="node"]'))
  assert.equal(window.localStorage.getItem(SIDEBAR_GROUP_BY_STORAGE_KEY), 'node')
  assert.equal(groupTrigger.querySelector('.sidebar-group-by-label')?.textContent, '按节点')
  const nodeKeys = [
    ...document.body.querySelectorAll<HTMLElement>('.sidebar-overview-section-node')].map((s) => s.dataset.groupKey)
  assert.ok(nodeKeys.includes('node:gpu-1') && nodeKeys.includes('node:local'))
  assert.equal(
    document.body.querySelector<HTMLElement>(
      '[data-group-key="node:gpu-1"]')!.querySelectorAll('.sidebar-overview-meta-node').length, 0)
})

test('Sidebar 批量管理：开关切换、单选/全选/清空、折叠收敛、搜索全选与移动端防误关', async () => {
  const quietConvs = Array.from({ length: SIDEBAR_RECENT_QUIET_LIMIT + 2 }, (_, idx) =>
    conv({ id: idx + 100, title: `近期对话 ${idx + 100}`, createdAt: (idx + 100) * 1000, updatedAt: (idx + 100) * 1000 }),
  )
  const store = makeTestStore({
    locale: 'zh-CN',
    conversations: [
      conv({ id: 10, title: '在跑主线', status: 'working', doing: '处理中', createdAt: 500_000, updatedAt: 500_000 }),
      conv({ id: 11, parentConversationId: 10, title: '运行子会话', status: 'blocked', pendingAskCount: 1,
        createdAt: 500_100, updatedAt: 500_100 }),
      ...quietConvs,
    ],
    profiles: [{ id: 'assistant', name: '个人助理' }],
    primaryTarget: { kind: 'conversation', conversationId: 10 },
  })
  let closeCount = 0
  let navBubble = 0
  await render(store,
    e(NavBubbleWrap, { onBubble: () => { navBubble += 1 } }, e(LiveSidebar, { onClose: () => { closeCount += 1 } })))

  assert.ok(document.body.querySelector('.sidebar-batch-bar') === null)
  const toggleBtn = document.body.querySelector<HTMLButtonElement>('.sidebar-batch-toggle')!
  await actClick(toggleBtn)

  const batchBar = document.body.querySelector<HTMLElement>('.sidebar-batch-bar')!
  assert.ok(batchBar !== null && toggleBtn.getAttribute('aria-pressed') === 'true')
  assert.equal(document.body.querySelectorAll('.sidebar-batch-checkbox').length, 9)
  assert.equal(document.body.querySelectorAll('.nav-item-row-actions').length, 0)

  const runningRow = findRow('在跑主线')
  const runningOpenBtn = runningRow.querySelector<HTMLButtonElement>('.sidebar-overview-open')!
  const runningCheckBtn = runningRow.querySelector<HTMLButtonElement>('.sidebar-batch-checkbox [role="checkbox"]')!
  const subRow = document.body.querySelector<HTMLElement>('.sidebar-overview-descendant')!

  await actClick(runningOpenBtn)
  assert.ok(runningRow.classList.contains('is-selected') && runningOpenBtn.getAttribute('aria-pressed') === 'true' &&
    runningCheckBtn.getAttribute('aria-checked') === 'true')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 10 })
  assert.ok(closeCount === 0 && navBubble === 0)

  await actClick(subRow)
  assert.ok(!runningRow.classList.contains('is-selected') && closeCount === 0 && navBubble === 0)
  await actClick(runningRow)
  assert.ok(runningRow.classList.contains('is-selected'))
  await actClick(runningCheckBtn)
  assert.ok(!runningRow.classList.contains('is-selected') && closeCount === 0 && navBubble === 0)

  assert.ok(!findRow('近期对话 109').classList.contains('is-selected'))
  const descToggle = runningRow.querySelector<HTMLButtonElement>('button.sidebar-overview-desc-toggle')!
  await actClick(descToggle)
  assert.ok(descToggle.getAttribute('aria-expanded') === 'true' && closeCount === 0 && navBubble === 0)

  // 全选 -> 折叠收敛 -> 重新展开不复活 -> 全选 -> 清空
  await actClick(buttonByText(batchBar, /^全选$/))
  assert.ok(batchBar.textContent?.includes('已选择 9 项'))
  assert.ok(buttonByText(batchBar, /^清空$/))

  const recentToggle = [
    ...document.body.querySelectorAll<HTMLButtonElement>(
      '.sidebar-overview-section-toggle')].find((el) => el.textContent?.includes('空闲'))!
  await actClick(recentToggle)
  assert.ok(batchBar.textContent?.includes('已选择 1 项'))
  await actClick(recentToggle)
  assert.ok(batchBar.textContent?.includes('已选择 1 项'))
  await actClick(buttonByText(batchBar, /^全选$/))
  assert.ok(batchBar.textContent?.includes('已选择 9 项'))
  await actClick(buttonByText(batchBar, /^清空$/))
  assert.ok(batchBar.textContent?.includes('已选择 0 项'))

  // 搜索突破近期上限全选 10 项
  await actClick(document.body.querySelector('button[aria-label="筛选会话"]'))
  await actType(document.body.querySelector<HTMLInputElement>('.sidebar-search-input')!, '近期对话')
  assert.equal(document.body.querySelectorAll('.sidebar-overview-item').length, 10)
  await actClick(buttonByText(document.body.querySelector('.sidebar-batch-bar')!, /^全选$/))
  assert.ok(document.body.querySelector('.sidebar-batch-bar')?.textContent?.includes('已选择 10 项'))

  // 退出批量模式恢复点击打开会话
  await actClick(buttonByText(document.body.querySelector('.sidebar-batch-bar')!, /^退出$/))
  assert.ok(document.body.querySelector('.sidebar-batch-bar') === null &&
    document.body.querySelectorAll('.sidebar-batch-checkbox').length === 0)
  await actClick(findRow('近期对话 101'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 101 })
  assert.equal(closeCount, 1)
})

test('Sidebar 批量管理：全选归档与确认删除请求、通知及自动退出批量模式', async () => {
  const patches: Array<{ id: number; tags?: string[] }> = []
  const bulkDeletes: number[][] = []
  const fetchStub = stubFetchJson(
    [
      {
        match: /^\/api\/conversations\/(\d+)$/,
        method: 'PATCH',
        respond: ({ url, json }: RecordedFetchCall) => {
          const id = Number(/^\/api\/conversations\/(\d+)$/.exec(url)![1])
          const body = (json ?? {}) as { tags?: string[] }
          patches.push({ id, tags: body.tags })
          return { id, tags: body.tags ?? [] }
        },
      },
      {
        match: '/api/conversations/bulk-delete',
        method: 'POST',
        respond: ({ json }: RecordedFetchCall) => {
          const ids = ((json ?? {}) as { ids?: number[] }).ids ?? []
          bulkDeletes.push(ids)
          return { deleted: ids, failures: [] }
        },
      },
    ],
    { fallback: {} },
  )
  const store = makeTestStore({
    locale: 'zh-CN',
    conversations: [
      conv({ id: 1, title: '会话一', tags: ['keep'], createdAt: 1000, updatedAt: 1000 }),
      conv({ id: 2, title: '会话二', tags: [], createdAt: 2000, updatedAt: 2000 }),
    ],
    profiles: [{ id: 'assistant', name: '个人助理' }],
    primaryTarget: { kind: 'conversation', conversationId: 1 },
  })
  try {
    await render(store, e(LiveSidebar))

    // 1) 全选批量归档
    await actClick(document.body.querySelector('.sidebar-batch-toggle'))
    const bar1 = document.body.querySelector('.sidebar-batch-bar')!
    await actClick(buttonByText(bar1, /^全选$/))
    await actClick(buttonByText(bar1, /^归档 \(2\)$/))
    await flushMicrotasks()
    assert.deepEqual(patches.sort((a, b) => a.id - b.id), [
      { id: 1, tags: ['keep', 'helmx:archived'] },
      { id: 2, tags: ['helmx:archived'] },
    ])
    assert.ok(store.getNotices().some((n) => n.title === '批量归档完成') &&
      document.body.querySelector('.sidebar-batch-bar') === null)

    // 2) 全选批量删除：取消不发请求，确认发单次 bulk-delete 并自动退出
    await actClick(document.body.querySelector('.sidebar-batch-toggle'))
    const bar2 = document.body.querySelector('.sidebar-batch-bar')!
    await actClick(buttonByText(bar2, /^全选$/))
    const deleteBtn = buttonByText(bar2, /^删除 \(2\)$/)
    assert.equal(deleteBtn.disabled, false)

    await actClick(deleteBtn)
    await actClick(buttonByText(document.querySelector('[role="alertdialog"]')!, /^取消$/))
    assert.deepEqual(bulkDeletes, [])

    await actClick(deleteBtn)
    await actClick(buttonByText(document.querySelector('[role="alertdialog"]')!, /^删除会话$/))
    await flushMicrotasks()
    assert.equal(bulkDeletes.length, 1)
    assert.deepEqual([...bulkDeletes[0]!].sort((a, b) => a - b), [1, 2])
    assert.ok(store.getNotices().some((n) => n.title === '批量删除完成') &&
      document.body.querySelector('.sidebar-batch-bar') === null)
  } finally {
    fetchStub.restore()
  }
})

test('Sidebar 键盘全流程：ActivityRail 漫游、Views/Settings Mod+Enter 分屏、单 Tab 焦点站与筛选 Esc 恢复焦点', async () => {
  window.localStorage.setItem(SIDEBAR_GROUP_BY_STORAGE_KEY, 'profile')
  const store = makeTestStore({
    conversations: [
      conv({ id: 1, title: '主对话', updatedAt: 10_000 }),
      conv({ id: 2, title: '子任务', parentConversationId: 1, updatedAt: 9500 }),
      conv({ id: 3, title: '代码评审', profileId: 'coder', updatedAt: 9000 }),
    ],
    profiles: DEFAULT_PROFILES,
    uiContributions: [HERDR_VIEW],
    primaryTarget: { kind: 'conversation', conversationId: 1 },
  })
  await render(store, e(LiveSidebar))

  // 1. ActivityRail vertical roving
  const railBtns = [
    ...document.body.querySelectorAll<HTMLButtonElement>(
      '.activity-rail button.rail-btn, .activity-rail .activity-rail-footer button')]
  assert.ok(railBtns.length >= 4 && railBtns.filter((b) => b.tabIndex === 0).length === 1)
  railBtns[0]!.focus()
  await actKey(railBtns[0]!, 'ArrowDown')
  assert.ok(document.activeElement === railBtns[1])

  // 2. profile +, descendant toggle, and batch checkboxes stay tabIndex=-1
  const newTopicBtns = [...document.body.querySelectorAll<HTMLButtonElement>('.sidebar-section-new-topic-btn')]
  const descToggles = [...document.body.querySelectorAll<HTMLButtonElement>('.sidebar-overview-desc-toggle')]
  assert.ok(newTopicBtns.length >= 1 && newTopicBtns.every((b) => b.tabIndex === -1))
  assert.ok(descToggles.length >= 1 && descToggles.every((b) => b.tabIndex === -1))

  const batchToggle = document.body.querySelector<HTMLButtonElement>('.sidebar-batch-toggle')!
  await actClick(batchToggle)
  const batchChecks = [...document.body.querySelectorAll<HTMLElement>('.sidebar-batch-check button[role="checkbox"]')]
  assert.ok(batchChecks.length >= 1 && batchChecks.every((b) => b.tabIndex === -1))
  await actClick(batchToggle)

  // 3. Filter input Escape IME guard & focus restoration
  await actClick(document.body.querySelector('.sidebar-filter-toggle'))
  const filterInput = document.body.querySelector<HTMLInputElement>('.sidebar-search-input')!
  filterInput.focus()
  await act(async () => {
    const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    Object.defineProperty(imeEsc, 'isComposing', { value: true })
    filterInput.dispatchEvent(imeEsc)
  })
  assert.ok(document.body.querySelector('.sidebar-search-input') !== null)
  await actKey(filterInput, 'Escape')
  assert.ok(document.body.querySelector('.sidebar-search-input') === null)
  assert.ok(document.activeElement === document.body.querySelector('.sidebar-filter-toggle'))

  // 4. Views & Settings nav groups support Mod+Enter split-open
  const splitCalls: Array<{ target: unknown; opts: unknown }> = []
  const origOpen = store.actions.openTarget
  store.actions.openTarget = (target, opts) => { splitCalls.push({ target, opts }); origOpen(target, opts) }
  const spaceBtns = [...document.body.querySelectorAll<HTMLButtonElement>('.activity-rail .rail-space-btn')]
  assert.equal(spaceBtns.length, 3)

  for (const idx of [1, 2] as const) {
    await actClick(spaceBtns[idx]!)
    await actKey(document.body.querySelector<HTMLButtonElement>('.sidebar-context .nav-open')!, 'Enter',
      { ctrlKey: true })
    assert.equal((splitCalls.at(-1)?.opts as { split?: boolean } | undefined)?.split, true)
  }
})
