import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, PluginUiContribution } from '@helmx/protocol'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { SIDEBAR_GROUP_BY_STORAGE_KEY, SIDEBAR_RECENT_QUIET_LIMIT } from '../src/overview/overview-model.js'
import { actClick, actKey, actType, buttonByText, flushMicrotasks, mountDomRoot, waitForCondition, type MountedDomRoot } from './helpers/dom-harness.js'
import { actPointerDown, clickMenuItem, findByRole, getByRole, getByText, openMenuAndClick, queryAllByRole } from './helpers/dom-interactions.js'
import { jsonOk, stubFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { clickSidebarManageMenuItem, setSidebarBatchMode } from './helpers/overview-harness.js'
import { makeConversation, makeTestStore, stubStoreActions } from './helpers/fixtures.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

const { Sidebar } = await import('../src/shell/Sidebar.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')
const { ScreenHost } = await import('../src/screens/ScreenHost.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const e = React.createElement

const conv = (partial: Partial<ConversationSummary> & { id: number }): ConversationSummary =>
  makeConversation({ title: `会话 ${partial.id}`, model: 'zhipu/glm-4.6', completionSeq: 1, createdAt: partial.id * 1000, updatedAt: partial.id * 1000, ...partial })

const HERDR_VIEW = {
  pluginId: 'builtin:herdr', surface: 'sidebar.item',
  spec: { id: 'herdr', label: 'Herdr 终端', icon: 'terminal', target: 'screen:builtin:herdr/overview' },
} as const satisfies PluginUiContribution
const DEFAULT_PROFILES = [{ id: 'assistant', name: '个人助理' }, { id: 'coder', name: '编码专员' }]

const makeStore = (): HelmxExternalStore => makeTestStore({
  conversations: [
    conv({ id: 1, title: '个人助理', updatedAt: 10_000 }),
    conv({ id: 10, title: '周末计划', updatedAt: 9000 }),
    conv({ id: 11, title: '代码审查', updatedAt: 8000 }),
    conv({ id: 40, title: '重构方案', profileId: 'coder', updatedAt: 7000 }),
  ],
  profiles: DEFAULT_PROFILES, uiContributions: [HERDR_VIEW], primaryTarget: { kind: 'conversation', conversationId: 1 },
})

let mounted: MountedDomRoot | undefined
let activeStore: HelmxExternalStore | null = null

const LiveSidebar = ({ onClose }: { onClose?: () => void }) =>
  onClose ? e(Sidebar as React.ComponentType<{ onClose?: () => void }>, { onClose }) : e(Sidebar)
const NavBubbleWrap = ({ onBubble, children }: { onBubble: () => void; children?: React.ReactNode }) =>
  e('div', { onClick: (ev: React.MouseEvent<HTMLDivElement>) => { if ((ev.target as HTMLElement).closest('.nav-item')) onBubble() } }, children)

afterEach(() => {
  mounted?.unmount(); mounted = undefined
  activeStore?.dispose(); activeStore = null
  document.body.innerHTML = ''
  window.localStorage.removeItem(SIDEBAR_GROUP_BY_STORAGE_KEY)
})

async function render(store: HelmxExternalStore, element: React.ReactElement): Promise<void> {
  mounted?.unmount(); activeStore?.dispose(); activeStore = store
  mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, element))
}
const findRow = (needle: string): HTMLElement => getByText(document.body, needle, '.sidebar-overview-item')

test.each([
  { verb: '标为已读', failureOnly: false, title: '部分会话标为已读失败', level: 'warning' },
  { verb: '标为已读', failureOnly: true, title: '标为已读失败', level: 'error' },
  { verb: '置顶', failureOnly: false, title: '部分会话置顶状态更新失败', level: 'warning' },
])('批量$verb 只报告一条实际结果（全部失败：$failureOnly）', async ({ verb, failureOnly, title, level }) => {
  const store = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 1 },
    conversations: [conv({ id: 1, unread: true }), conv({ id: 2, unread: true })],
  })
  const fetchStub = stubFetchJson([
    { match: /^\/api\/conversations\/(1|2)$/, method: 'PATCH', respond: ({ url }: RecordedFetchCall) =>
      failureOnly || url.endsWith('/2') ? jsonOk({ error: { code: 'conflict', message: '会话已更新' } }, 409) : conv({ id: 1 }),
    },
  ], { fallback: {} })
  try {
    await render(store, e(LiveSidebar))
    await setSidebarBatchMode(true)
    const bar = document.querySelector('.sidebar-batch-bar')!
    await actClick(buttonByText(bar, /^全选$/))
    await actClick(buttonByText(document.querySelector('.sidebar-batch-quick-actions')!, new RegExp(`^${verb} \\(2\\)$`)))
    await waitForCondition(() => store.getNotices().length > 0)
    assert.deepEqual(store.getNotices().map((n) => [n.level, n.title]), [[level, title]])
    assert.match(store.getNotices()[0]!.body ?? '', /会话已更新/)
  } finally { fetchStub.restore() }
})

test('Sidebar 空间切换：全局搜索、会话总览 MRU 恢复、视图空间与设置空间跳转', async () => {
  const store = makeStore()
  await render(store, e(LiveSidebar))
  const body = document.body
  assert.ok(body.querySelector('.activity-rail') && body.querySelector('.sidebar-overview-group'))
  assert.ok(body.querySelector('.sidebar-header button[aria-label*="search"], .sidebar-header button[aria-label*="搜索"]') === null)

  await actClick(body.querySelector<HTMLButtonElement>('.activity-rail button.rail-search-btn')!)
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

  await actClick(body.querySelector('button[aria-label="Settings space"]'))
  assert.ok(body.querySelector('.settings-nav') !== null)
  await actClick(getByText(body, 'Plugin Center', '.settings-nav-item .nav-item-main'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'plugins' })
  assert.equal(store.getRightTarget(), null)
})

test('Sidebar 工作集截断、在场保底、搜索透传、归档入口与单/多角色新话题入口', async () => {
  const quietConvs = Array.from({ length: SIDEBAR_RECENT_QUIET_LIMIT + 3 }, (_, idx) =>
    conv({ id: idx + 100, title: `历史会话 ${idx + 100}`, profileId: idx === 0 ? 'coder' : 'assistant', createdAt: (idx + 100) * 1000, updatedAt: (idx + 100) * 1000 }))
  const store = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 100 },
    conversations: [conv({ id: 1, title: '正在跑的任务', status: 'working', doing: '跑测试', createdAt: 500, updatedAt: 500 }), ...quietConvs],
  })
  let closeCount = 0
  await render(store, e(LiveSidebar, { onClose: () => { closeCount += 1 } }))
  assert.ok(document.body.querySelectorAll('.sidebar-overview-item').length === 10 && document.body.textContent!.includes('历史会话 100') && !document.body.textContent!.includes('历史会话 101'))
  assert.ok(document.body.querySelector<HTMLButtonElement>('.sidebar-view-all-btn')?.textContent?.includes('查看全部 12 个会话'))

  await actClick(document.body.querySelector('button[aria-label="筛选会话"]'))
  const input = document.body.querySelector<HTMLInputElement>('.sidebar-search-input')!
  assert.ok(document.activeElement === input)
  await actType(input, '历史会话 101')
  assert.equal(findRow('历史会话 101').querySelector('time')?.getAttribute('datetime'), new Date(101000).toISOString())
  assert.ok(document.body.querySelector<HTMLButtonElement>('.sidebar-view-all-btn')!.textContent!.includes('在会话总览中查看匹配'))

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
  assert.ok(document.body.querySelector('.sidebar-search-input') === null && document.body.querySelector('.sidebar-view-archived-btn') === null)

  // Archived entry & search fallback
  const archStore = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 1 },
    conversations: [
      conv({ id: 1, title: '当前未归档话题', createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 2, title: '旧方案封存一', tags: [ARCHIVED_TAG], createdAt: 5000, updatedAt: 5000 }),
      conv({ id: 3, title: '旧方案封存二', profileId: 'coder', tags: [ARCHIVED_TAG], createdAt: 4000, updatedAt: 4000 }),
      conv({ id: 4, parentConversationId: 2, title: '已归档子任务', tags: [ARCHIVED_TAG], createdAt: 5100 }),
      conv({ id: 5, title: '自动化归档', ownedBy: 'helmx', tags: [ARCHIVED_TAG], createdAt: 3000 }),
    ],
  })
  closeCount = 0
  await render(archStore, e(LiveSidebar, { onClose: () => { closeCount += 1 } }))
  const archivedBtn = document.body.querySelector<HTMLButtonElement>('.sidebar-view-all-btn.sidebar-view-archived-btn')!
  assert.ok(archivedBtn?.textContent?.includes('已归档会话 (2)'))
  await actClick(archivedBtn)
  assert.deepEqual(archStore.getPrimaryTarget(), { kind: 'overview', params: { bucket: 'archived' } })
  assert.equal(closeCount, 1)
  await actClick(document.body.querySelector('button[aria-label="筛选会话"]'))
  await actType(document.body.querySelector<HTMLInputElement>('.sidebar-search-input')!, '旧方案封存')
  assert.ok(document.body.querySelectorAll('.sidebar-overview-item').length === 0 && document.body.querySelector('.sidebar-view-archived-btn') === null)
  await actClick(document.body.querySelector<HTMLButtonElement>('.sidebar-view-all-btn')!)
  assert.deepEqual(archStore.getPrimaryTarget(), { kind: 'overview', params: { q: '旧方案封存' } })
  assert.equal(closeCount, 2)

  // Single vs multi-profile New Topic
  const singleStore = makeTestStore({ locale: 'zh-CN', conversations: [], profiles: [{ id: 'assistant', name: '个人助理' }], primaryTarget: { kind: 'agent', profileId: 'assistant' } })
  closeCount = 0
  await render(singleStore, e(LiveSidebar, { onClose: () => { closeCount += 1 } }))
  const singleBtn = document.body.querySelector<HTMLButtonElement>('.sidebar-new-topic-btn')!
  assert.ok(document.body.querySelector('.sidebar-overview-empty') !== null && document.body.querySelector('.sidebar-batch-toggle') === null && document.body.querySelectorAll('button[aria-label="新话题"]').length === 1 && singleBtn.classList.contains('is-active'))
  await actClick(singleBtn)
  assert.deepEqual(singleStore.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant' })
  assert.equal(closeCount, 1)

  const multiStore = makeStore()
  let multiClose = 0, navBubble = 0
  await render(multiStore, e(NavBubbleWrap, { onBubble: () => { navBubble += 1 } }, e(LiveSidebar, { onClose: () => { multiClose += 1 } })))
  await actClick(document.body.querySelector<HTMLButtonElement>('.sidebar-topic-actions .new-topic-profile-trigger')!)
  assert.ok(navBubble === 0 && multiClose === 0)
  const picker = document.querySelector('.profile-picker-popover')!
  const search = picker.querySelector<HTMLInputElement>('input')!
  assert.equal(picker.querySelectorAll('[role="option"]').length, 2)
  await actType(search, '编码')
  assert.deepEqual([...picker.querySelectorAll('[role="option"]')].map((el) => el.getAttribute('data-profile-id')), ['coder'])
  await actKey(search, 'Enter')
  assert.deepEqual(multiStore.getPrimaryTarget(), { kind: 'agent', profileId: 'coder' })
  assert.equal(multiClose, 1)
})

test('Sidebar 工作集态势分节、分屏焦点、后代展开、全行命中与非模态菜单', async () => {
  const store = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES,
    primaryTarget: { kind: 'conversation', conversationId: 20 }, rightTarget: { kind: 'conversation', conversationId: 11 }, focusedPanel: 'primary',
    conversations: [
      conv({ id: 10, title: '审批主任务', status: 'idle', createdAt: 9000 }),
      conv({ id: 11, parentConversationId: 10, title: '待审批子代理', status: 'blocked', pendingAskCount: 1, pendingAskSince: Date.now() - 12_000, createdAt: 9200 }),
      conv({ id: 12, parentConversationId: 10, title: '已完成调研', status: 'idle', createdAt: 9100 }),
      conv({ id: 20, title: '远程重构中', profileId: 'coder', nodeId: 'gpu-1', status: 'working', doing: 'thinking...', runStartedAt: Date.now() - 35_000, createdAt: 8000 }),
      conv({ id: 30, title: '未读汇报', status: 'done', unread: true, runDurationMs: 95_000, createdAt: 7000 }),
      conv({ id: 40, title: '历史安静话题', profileId: 'coder', status: 'idle', runDurationMs: 120_000, createdAt: 6000 }),
      conv({ id: 41, parentConversationId: 40, title: '安静历史子会话', profileId: 'coder', status: 'idle', createdAt: 6100 }),
    ],
  })
  let closeCount = 0, shellBubble = 0
  await render(store, e(NavBubbleWrap, { onBubble: () => { shellBubble += 1 } }, e(LiveSidebar, { onClose: () => { closeCount += 1 } })))
  assert.deepEqual([...document.body.querySelectorAll('.sidebar-overview-section-title')].map((el) => el.textContent), ['需处理', '未读完成', '进行中', '空闲'])
  assert.ok(!document.body.textContent!.includes('累计'))

  const runningItem = findRow('远程重构中')
  assert.ok(runningItem.className.includes('nav-item-active') && runningItem.className.includes('nav-item-focused') && runningItem.querySelector('.nav-pane-tag') === null)
  assert.ok(runningItem.textContent!.includes('编码专员') && runningItem.textContent!.includes('@gpu-1') && runningItem.textContent!.includes('执行类型检查') === false && runningItem.querySelector('.sidebar-overview-meta-time') !== null)

  const waitingRoot = findRow('审批主任务')
  const descRows = [...document.body.querySelectorAll('.sidebar-overview-descendant')]
  assert.ok(waitingRoot.className.includes('sidebar-overview-item-branch') && descRows.length === 1 && descRows[0]!.textContent!.includes('待审批子代理') && descRows[0]!.className.includes('nav-item-split') && descRows[0]!.querySelector('.nav-pane-tag') === null)

  await act(async () => store.actions.setFocusedPanel('split'))
  assert.ok(document.body.querySelector('.sidebar-overview-descendant')!.className.includes('nav-item-active') && runningItem.className.includes('nav-item-split'))

  await actClick(waitingRoot.querySelector('.sidebar-overview-open'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 10 })
  assert.ok(closeCount === 1 && shellBubble === 1)

  await actClick(findRow('历史安静话题').querySelector('button.sidebar-overview-desc-toggle'))
  assert.ok(closeCount === 1 && shellBubble === 1 && document.body.textContent!.includes('安静历史子会话'))
  await actClick(getByText(document.body, '安静历史子会话', '.sidebar-overview-descendant .nav-item-main'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 41 })
  assert.equal(closeCount, 2)

  const quietToggle = getByText<HTMLButtonElement>(document.body, '空闲', '.sidebar-overview-section-toggle')
  await actClick(quietToggle)
  assert.ok(quietToggle.getAttribute('aria-expanded') === 'false' && !document.body.textContent!.includes('历史安静话题'))
  await actClick(document.body.querySelector('button[aria-label="筛选会话"]'))
  const input = document.body.querySelector<HTMLInputElement>('.sidebar-search-input')!
  await actType(input, '历史安静')
  assert.ok(document.body.textContent!.includes('历史安静话题'))
  await actType(input, '')
  assert.ok(!document.body.textContent!.includes('历史安静话题'))

  // Full-row click + non-modal row menu
  const rowStore = makeTestStore({
    profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 1 },
    conversations: [conv({ id: 1, title: '个人助理', updatedAt: 3000 }), conv({ id: 2, title: '周末计划', nodeId: 'remote-a', updatedAt: 2000 }), conv({ id: 3, title: '代码评审', updatedAt: 1000 })],
  })
  await render(rowStore, e(LiveSidebar))
  const rows = [...document.body.querySelectorAll<HTMLElement>('.sidebar-overview-item')]
  const weekendRow = findRow('周末计划')
  await actClick(weekendRow.querySelector('.sidebar-overview-meta-node'))
  assert.deepEqual(rowStore.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 })
  await actClick(findRow('代码评审'))
  assert.deepEqual(rowStore.getPrimaryTarget(), { kind: 'conversation', conversationId: 3 })
  await actPointerDown(rows[0]!.querySelector('.nav-item-row-actions button'))
  assert.ok(queryAllByRole(document, 'menuitem').length > 0 && document.body.style.pointerEvents !== 'none')
  await actPointerDown(weekendRow); await actClick(weekendRow)
  assert.deepEqual(rowStore.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 })
  assert.equal(queryAllByRole(document, 'menuitem').length, 0)
})

test('Sidebar Rail 更多工具菜单（偏好 / 快捷键 / 版本）、CommandPaletteModal/ScreenHost 双语与分组切换', async () => {
  const prefCalls: string[] = []
  const store = makeTestStore({
    conversations: [conv({ id: 1, title: '个人助理' }), conv({ id: 40, title: '重构方案', profileId: 'coder' })],
    profiles: DEFAULT_PROFILES, uiContributions: [HERDR_VIEW], primaryTarget: { kind: 'conversation', conversationId: 1 },
    locale: 'en', localePreference: 'auto',
  })
  const realSet = store.actions.setLocalePreference
  stubStoreActions(store, { setLocalePreference: (p) => { prefCalls.push(p); realSet(p) } })
  await render(store, e(LiveSidebar))

  // 轨道底部只剩一个「更多工具」触发器：不再并排偏好 / 快捷键 / 版本三个重复按钮，菜单项打开时才渲染。
  const footer = document.body.querySelector<HTMLElement>('.activity-rail-footer')!
  const moreBtn = footer.querySelector<HTMLButtonElement>('[data-testid="rail-more-toggle"]')!
  assert.equal(footer.querySelectorAll('button').length, 1)
  assert.ok(moreBtn.getAttribute('aria-label') === 'More tools' && document.body.querySelector('.rail-tools-menu') === null)
  await act(async () => moreBtn.focus())
  assert.equal(document.body.querySelector('.helmx-tooltip-content')?.textContent, 'More tools')
  await act(async () => moreBtn.blur())
  await actPointerDown(moreBtn); await actClick(moreBtn)
  await findByRole(document.body, 'menuitem', { selector: '.rail-tools-menu [role="menuitem"]' })
  assert.deepEqual(queryAllByRole(document.body, 'menuitem', { selector: '.rail-tools-menu [role="menuitem"]' }).map((el) => el.textContent?.replace(/Ctrl\+\/$|⌘\/$/, '').trim()), ['All shortcuts', 'Preferences', 'Version & updates'])
  assert.match(document.querySelector('.rail-tools-menu kbd')?.textContent ?? '', /^(Ctrl\+|⌘)\/$/)
  assert.ok(document.body.querySelector('.appearance-preferences-popover') === null)
  await clickMenuItem(getByRole(document.body, 'menuitem', { name: 'Preferences', selector: '.rail-tools-menu [role="menuitem"]' })); await flushMicrotasks()
  await waitForCondition(() => document.body.querySelector('.appearance-preferences-popover') !== null && document.body.querySelector('.rail-tools-menu') === null)
  const zhTab = getByRole(document.body, 'tab', { name: '简体中文', exact: true, selector: '.appearance-preferences-popover [role="tab"]' })
  await act(async () => {
    zhTab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    zhTab.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }))
    zhTab.click()
  })
  await flushMicrotasks()
  assert.deepEqual(prefCalls, ['zh-CN'])
  assert.equal(document.body.querySelector('.activity-rail-footer [data-testid="rail-more-toggle"]')?.getAttribute('aria-label'), '更多工具')
  await actKey(document.body.querySelector<HTMLElement>('.appearance-preferences-popover')!, 'Escape')
  await waitForCondition(() => document.body.querySelector('.appearance-preferences-popover') === null && document.activeElement === moreBtn)

  await actPointerDown(moreBtn); await actClick(moreBtn)
  await findByRole(document.body, 'menuitem', { selector: '.rail-tools-menu [role="menuitem"]' })
  assert.deepEqual(queryAllByRole(document.body, 'menuitem', { selector: '.rail-tools-menu [role="menuitem"]' }).map((el) => el.textContent?.replace(/^全部快捷键.*$/, 'All shortcuts').trim()), ['All shortcuts', '偏好设置', '版本与更新'])
  await clickMenuItem(getByRole(document.body, 'menuitem', { name: '全部快捷键', selector: '.rail-tools-menu [role="menuitem"]' })); await flushMicrotasks()
  // 菜单项选中后 Radix 在卸载定时器里触发 onCloseAutoFocus，待开浮层在那之后才提交。
  await waitForCondition(() => store.getActiveModal()?.kind === 'shortcuts')
  await act(async () => store.actions.setActiveModal(null))

  await openMenuAndClick(moreBtn, '版本与更新', { clickTrigger: true }); await flushMicrotasks()
  await waitForCondition(() => store.getActiveModal()?.kind === 'hub-changelog')
  await act(async () => store.actions.setActiveModal(null))
  assert.ok(document.body.querySelector('.sidebar-overview-open-btn') === null && document.body.querySelector('.sidebar-context-title')?.textContent === '会话' && document.body.querySelector<HTMLButtonElement>('.sidebar-manage-btn')?.getAttribute('aria-label') === '管理会话列表')
  const navDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'languages') ?? Object.getOwnPropertyDescriptor(navigator, 'languages')
  Object.defineProperty(navigator, 'languages', { value: ['zh-CN'], configurable: true })
  try { await act(async () => store.setLocalePreference('auto')) } finally {
    if (navDesc !== undefined) Object.defineProperty(navigator, 'languages', navDesc)
    else delete (navigator as unknown as Record<string, unknown>).languages
  }
  assert.equal(store.getPrefsSlice().localePreference, 'auto')

  const palCalls: string[] = []
  const palStore = makeTestStore({ locale: 'zh-CN', localePreference: 'auto', activeModal: { kind: 'command-palette' } })
  const realPal = palStore.actions.setLocalePreference
  stubStoreActions(palStore, { setLocalePreference: (p) => { palCalls.push(p); realPal(p) } })
  await render(palStore, e(OmniboxModal, { onClose: () => {} }))
  await actClick(getByText(document, '切换语言为 English', '.helmx-modal[aria-label="命令面板与全局搜索"] [data-idx].nav-item'))
  assert.deepEqual(palCalls, ['en'])

  await render(makeTestStore({ locale: 'zh-CN', primaryTarget: { kind: 'screen', pluginId: 'ext:missing', screenId: 'overview' } }), e(ScreenHost, { pluginId: 'ext:missing', screenId: 'overview' }))
  assert.ok(document.body.textContent?.includes('未找到视图 ext:missing/overview'))

  // Group-by switching (status -> profile -> node)
  const coderQuiet = Array.from({ length: 7 }, (_, i) => conv({ id: 200 + i, title: `编码历史 ${i + 1}`, profileId: 'coder', nodeId: i === 0 ? 'gpu-1' : undefined, createdAt: 50_000 + i * 1000, updatedAt: 50_000 + i * 1000 }))
  const grpStore = makeTestStore({
    locale: 'zh-CN', primaryTarget: { kind: 'conversation', conversationId: 206 },
    conversations: [conv({ id: 10, title: '助理早期话题', createdAt: 1000, updatedAt: 1000 }), ...coderQuiet],
    profiles: [...DEFAULT_PROFILES, { id: 'researcher', name: '调研专员' }],
  })
  let closeCount = 0, navBubble = 0
  await render(grpStore, e(NavBubbleWrap, { onBubble: () => { navBubble += 1 } }, e(LiveSidebar, { onClose: () => { closeCount += 1 } })))
  // 分组方式收进单个管理菜单（不再常驻分组触发器、定位与批量按钮）
  const manageBtn = document.body.querySelector<HTMLButtonElement>('.sidebar-manage-btn')!
  assert.ok(document.body.querySelector('.sidebar-group-by-btn') === null && document.body.querySelector('button.sidebar-batch-toggle') === null && manageBtn.getAttribute('aria-haspopup') === 'menu')
  await actPointerDown(manageBtn); await actClick(manageBtn)
  assert.equal(navBubble, 0)
  assert.ok(document.querySelector('[data-group-by-option="status"]')?.getAttribute('aria-checked') === 'true')
  await actClick(document.querySelector('[data-group-by-option="profile"]'))
  assert.ok(window.localStorage.getItem(SIDEBAR_GROUP_BY_STORAGE_KEY) === 'profile' && manageBtn.getAttribute('aria-expanded') === 'false')

  const profileSections = [...document.body.querySelectorAll<HTMLElement>('.sidebar-overview-section-profile')]
  const coderSection = profileSections.find((s) => s.dataset.groupKey === 'profile:coder')!
  assert.ok(profileSections.length === 3 && document.body.textContent!.includes('助理早期话题') && document.body.textContent!.includes('调研专员'))
  assert.ok(coderSection.querySelectorAll('.sidebar-overview-meta-profile').length === 0 && coderSection.querySelectorAll('.sidebar-overview-item').length === 5 && coderSection.querySelector('.sidebar-overview-section-count') === null)
  const coderToggle = coderSection.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')!
  await actClick(coderToggle)
  assert.equal(coderSection.querySelector('.sidebar-overview-section-count')?.textContent, '5')
  await actClick(coderToggle)
  await actClick(document.body.querySelector('.sidebar-overview-section-empty-agent'))
  assert.deepEqual(grpStore.getPrimaryTarget(), { kind: 'agent', profileId: 'researcher' })
  await actClick(coderSection.querySelector('.sidebar-section-new-topic-btn'))
  assert.deepEqual(grpStore.getPrimaryTarget(), { kind: 'agent', profileId: 'coder' })
  assert.equal(closeCount, 2)
  await actClick(document.body.querySelector('.sidebar-view-all-btn'))
  assert.deepEqual(grpStore.getPrimaryTarget(), { kind: 'overview', params: { group: 'profile' } })

  await clickSidebarManageMenuItem('[data-group-by-option="node"]')
  assert.ok(window.localStorage.getItem(SIDEBAR_GROUP_BY_STORAGE_KEY) === 'node')
  const nodeKeys = [...document.body.querySelectorAll<HTMLElement>('.sidebar-overview-section-node')].map((s) => s.dataset.groupKey)
  assert.ok(nodeKeys.includes('node:gpu-1') && nodeKeys.includes('node:local') && document.body.querySelector<HTMLElement>('[data-group-key="node:gpu-1"]')!.querySelectorAll('.sidebar-overview-meta-node').length === 0)
})

test('Sidebar 批量管理（单选/全选/折叠收敛/搜索/归档/删除）与键盘全流程', async () => {
  const quietConvs = Array.from({ length: SIDEBAR_RECENT_QUIET_LIMIT + 2 }, (_, i) => conv({ id: i + 100, title: `近期对话 ${i + 100}`, createdAt: (i + 100) * 1000, updatedAt: (i + 100) * 1000 }))
  const store = makeTestStore({
    locale: 'zh-CN', profiles: [{ id: 'assistant', name: '个人助理' }], primaryTarget: { kind: 'conversation', conversationId: 10 },
    conversations: [
      conv({ id: 10, title: '在跑主线', status: 'working', doing: '处理中', createdAt: 500_000, updatedAt: 500_000 }),
      conv({ id: 11, parentConversationId: 10, title: '运行子会话', status: 'blocked', pendingAskCount: 1, createdAt: 500_100, updatedAt: 500_100 }),
      ...quietConvs,
    ],
  })
  let closeCount = 0, navBubble = 0
  await render(store, e(NavBubbleWrap, { onBubble: () => { navBubble += 1 } }, e(LiveSidebar, { onClose: () => { closeCount += 1 } })))
  assert.ok(document.body.querySelector('.sidebar-batch-bar') === null)
  await setSidebarBatchMode(true)
  const batchBar = document.body.querySelector<HTMLElement>('.sidebar-batch-bar')!
  assert.ok(document.body.querySelector<HTMLButtonElement>('.sidebar-manage-btn')?.classList.contains('is-active') === true && document.body.querySelectorAll('.sidebar-batch-checkbox').length === 11 && document.body.querySelectorAll('.nav-item-row-actions').length === 0)

  const runningRow = findRow('在跑主线')
  const runningOpen = runningRow.querySelector<HTMLButtonElement>('.sidebar-overview-open')!
  const runningCheck = runningRow.querySelector<HTMLButtonElement>('.sidebar-batch-checkbox [role="checkbox"]')!
  await actClick(runningOpen)
  assert.ok(runningRow.classList.contains('is-selected') && runningOpen.getAttribute('aria-pressed') === 'true' && runningCheck.getAttribute('aria-checked') === 'true' && closeCount === 0 && navBubble === 0)
  await actClick(document.body.querySelector<HTMLElement>('.sidebar-overview-descendant')!)
  assert.ok(!runningRow.classList.contains('is-selected') && closeCount === 0 && navBubble === 0)
  await actClick(runningRow)
  assert.ok(runningRow.classList.contains('is-selected'))
  await actClick(runningCheck)
  assert.ok(!runningRow.classList.contains('is-selected') && !findRow('近期对话 109').classList.contains('is-selected'))
  const descToggle = runningRow.querySelector<HTMLButtonElement>('button.sidebar-overview-desc-toggle')!
  await actClick(descToggle)
  assert.ok(descToggle.getAttribute('aria-expanded') === 'true' && closeCount === 0 && navBubble === 0)

  await actClick(buttonByText(batchBar, /^全选$/))
  assert.ok(batchBar.textContent?.includes('已选择 11 项'))
  const recentToggle = getByText<HTMLButtonElement>(document.body, '空闲', '.sidebar-overview-section-toggle')
  await actClick(recentToggle)
  assert.ok(batchBar.textContent?.includes('已选择 1 项'))
  await actClick(recentToggle)
  assert.ok(batchBar.textContent?.includes('已选择 1 项'))
  await actClick(buttonByText(batchBar, /^全选$/))
  assert.ok(batchBar.textContent?.includes('已选择 11 项'))
  await actClick(buttonByText(batchBar, /^清空$/))
  assert.ok(batchBar.textContent?.includes('已选择 0 项'))

  await actClick(document.body.querySelector('button[aria-label="筛选会话"]'))
  await actType(document.body.querySelector<HTMLInputElement>('.sidebar-search-input')!, '近期对话')
  assert.equal(document.body.querySelectorAll('.sidebar-overview-item').length, 10)
  await actClick(buttonByText(document.body.querySelector('.sidebar-batch-bar')!, /^全选$/))
  assert.ok(document.body.querySelector('.sidebar-batch-bar')?.textContent?.includes('已选择 10 项'))
  await actClick(buttonByText(document.body.querySelector('.sidebar-batch-bar')!, /^退出$/))
  assert.ok(document.body.querySelector('.sidebar-batch-bar') === null && document.body.querySelectorAll('.sidebar-batch-checkbox').length === 0)
  await actClick(findRow('近期对话 101'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 101 })
  assert.equal(closeCount, 1)

  // Batch archive + bulk delete
  const patches: Array<{ id: number; tags?: string[] }> = [], bulkDeletes: number[][] = []
  const fetchStub = stubFetchJson([
    { match: /^\/api\/conversations\/(\d+)$/, method: 'PATCH', respond: ({ url, json }: RecordedFetchCall) => { const id = Number(/^\/api\/conversations\/(\d+)$/.exec(url)![1]); const tags = (json as { tags?: string[] })?.tags; patches.push({ id, tags }); return { id, tags: tags ?? [] } } },
    { match: '/api/conversations/bulk-delete', method: 'POST', respond: ({ json }: RecordedFetchCall) => { const ids = (json as { ids?: number[] })?.ids ?? []; bulkDeletes.push(ids); return { deleted: ids, failures: [] } } },
  ], { fallback: {} })
  const batchStore = makeTestStore({
    locale: 'zh-CN', profiles: [{ id: 'assistant', name: '个人助理' }], primaryTarget: { kind: 'conversation', conversationId: 1 },
    conversations: [conv({ id: 1, title: '会话一', tags: ['keep'], createdAt: 1000, updatedAt: 1000 }), conv({ id: 2, title: '会话二', tags: [], createdAt: 2000, updatedAt: 2000 })],
  })
  try {
    await render(batchStore, e(LiveSidebar))
    await setSidebarBatchMode(true)
    const bar1 = document.body.querySelector('.sidebar-batch-bar')!
    await actClick(buttonByText(bar1, /^全选$/))
    await actClick(buttonByText(bar1, /^归档 \(2\)$/))
    await flushMicrotasks()
    assert.deepEqual(patches.sort((a, b) => a.id - b.id), [{ id: 1, tags: ['keep', 'helmx:archived'] }, { id: 2, tags: ['helmx:archived'] }])
    assert.ok(batchStore.getNotices().some((n) => n.title === '已归档 2 个会话') && document.body.querySelector('.sidebar-batch-bar') === null)

    await setSidebarBatchMode(true)
    const bar2 = document.body.querySelector('.sidebar-batch-bar')!
    await actClick(buttonByText(bar2, /^全选$/))
    const delBtn = buttonByText(bar2, /^删除 \(2\)$/)
    assert.equal(delBtn.disabled, false)
    await actClick(delBtn)
    await actClick(buttonByText(document.querySelector('[role="alertdialog"]')!, /^取消$/))
    assert.deepEqual(bulkDeletes, [])
    await actClick(delBtn)
    await actClick(buttonByText(document.querySelector('[role="alertdialog"]')!, /^删除会话$/))
    await flushMicrotasks()
    assert.deepEqual(bulkDeletes.map((ids) => [...ids].sort((a, b) => a - b)), [[1, 2]])
    assert.ok(batchStore.getNotices().some((n) => n.level === 'success' && n.title === '已删除 2 个会话') && document.body.querySelector('.sidebar-batch-bar') === null)
  } finally { fetchStub.restore() }

  // Full keyboard flow
  window.localStorage.setItem(SIDEBAR_GROUP_BY_STORAGE_KEY, 'profile')
  const kbStore = makeTestStore({
    profiles: DEFAULT_PROFILES, uiContributions: [HERDR_VIEW], primaryTarget: { kind: 'conversation', conversationId: 1 },
    conversations: [conv({ id: 1, title: '主对话', updatedAt: 10_000 }), conv({ id: 2, title: '子任务', parentConversationId: 1, updatedAt: 9500 }), conv({ id: 3, title: '代码评审', profileId: 'coder', updatedAt: 9000 })],
  })
  await render(kbStore, e(LiveSidebar))
  const railBtns = [...document.body.querySelectorAll<HTMLButtonElement>('.activity-rail button.rail-btn, .activity-rail .activity-rail-footer button')]
  assert.ok(railBtns.length >= 4 && railBtns.filter((b) => b.tabIndex === 0).length === 1)
  railBtns[0]!.focus()
  await actKey(railBtns[0]!, 'ArrowDown')
  assert.ok(document.activeElement === railBtns[1])

  assert.ok([...document.body.querySelectorAll<HTMLButtonElement>('.sidebar-section-new-topic-btn')].every((b) => b.tabIndex === -1))
  assert.ok([...document.body.querySelectorAll<HTMLButtonElement>('.sidebar-overview-desc-toggle')].every((b) => b.tabIndex === -1))
  const kbManage = document.body.querySelector<HTMLButtonElement>('.sidebar-manage-btn')!
  assert.ok(kbManage.tabIndex === 0)
  await setSidebarBatchMode(true)
  assert.ok([...document.body.querySelectorAll<HTMLElement>('.sidebar-batch-check button[role="checkbox"]')].every((b) => b.tabIndex === -1))
  await setSidebarBatchMode(false)

  await actClick(document.body.querySelector('.sidebar-filter-toggle'))
  const fInput = document.body.querySelector<HTMLInputElement>('.sidebar-search-input')!
  fInput.focus()
  await actKey(fInput, 'Escape', { isComposing: true })
  assert.ok(document.body.querySelector('.sidebar-search-input') !== null)
  await actKey(fInput, 'Escape')
  assert.ok(document.body.querySelector('.sidebar-search-input') === null && document.activeElement === document.body.querySelector('.sidebar-filter-toggle'))

  const splitCalls: Array<{ target: unknown; opts: unknown }> = []
  const origOpen = kbStore.actions.openTarget
  stubStoreActions(kbStore, { openTarget: (t, o) => { splitCalls.push({ target: t, opts: o }); origOpen(t, o) } })
  const spaceBtns = [...document.body.querySelectorAll<HTMLButtonElement>('.activity-rail .rail-space-btn')]
  assert.equal(spaceBtns.length, 3)
  for (const idx of [1, 2] as const) {
    await actClick(spaceBtns[idx]!)
    await actKey(document.body.querySelector<HTMLButtonElement>('.sidebar-context .nav-open')!, 'Enter', { ctrlKey: true })
    assert.equal((splitCalls.at(-1)?.opts as { split?: boolean } | undefined)?.split, true)
  }
})
