import './helpers/register-happy-dom.js'
import { shellConversation as conv, zhShellProfiles } from './helpers/shell-catalog.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationTreeQuery, PluginUiContribution } from '@helmx/protocol'
import { resolveTopicDraft } from '../src/conversation/agent-standby/standby-drafts.js'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { actClick, actKey, actType, buttonByText, flushMicrotasks, waitForCondition } from './helpers/dom-harness.js'
import { actPointerDown, clickMenuItem, findByRole, getByRole, getByText, openMenuAndClick, queryAllByRole } from './helpers/dom-interactions.js'
import { makeTestStore, stubStoreActions } from './helpers/fixtures.js'
import { archiveQueryFixture } from './helpers/overview-harness.js'
import { stubFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { patchOverviewSearchDebounceMs, resetOverviewSearchDebounceMs } from '../src/overview/overview-timing.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

const { createShellRoot } = await import('./helpers/shell-root.js')
const { Sidebar } = await import('../src/shell/Sidebar.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')
const { ScreenHost } = await import('../src/screens/ScreenHost.js')
const e = React.createElement

const HERDR_VIEW = {
  pluginId: 'builtin:herdr', surface: 'sidebar.item',
  spec: { id: 'herdr', label: 'Herdr 终端', icon: 'terminal', target: 'screen:builtin:herdr/overview' },
} as const satisfies PluginUiContribution
const DEFAULT_PROFILES = zhShellProfiles()

const makeStore = (): HelmxExternalStore => makeTestStore({
  conversations: [
    conv({ id: 1, title: '个人助理', updatedAt: 10_000 }),
    conv({ id: 10, title: '周末计划', updatedAt: 9000 }),
    conv({ id: 11, title: '代码审查', updatedAt: 8000 }),
    conv({ id: 40, title: '重构方案', profileId: 'coder', updatedAt: 7000 }),
  ],
  profiles: DEFAULT_PROFILES, uiContributions: [HERDR_VIEW], primaryTarget: { kind: 'conversation', conversationId: 1 },
})

const shellRoot = createShellRoot()
let queryStore: HelmxExternalStore
const render: typeof shellRoot.render = (store, element, tooltip) => {
  queryStore = store
  return shellRoot.render(store, element, tooltip)
}
let stub: ReturnType<typeof stubFetchJson>
beforeEach(() => {
  patchOverviewSearchDebounceMs(0)
  const fetchBefore = globalThis.fetch
  stub = stubFetchJson({
    'POST /api/conversations/query': ({ json }: RecordedFetchCall) => archiveQueryFixture(queryStore, json as ConversationTreeQuery),
  }, { fallback: ({ input, init }: RecordedFetchCall) => fetchBefore(input, init) })
})
const NavBubbleWrap = ({ onBubble, children }: { onBubble: () => void; children?: React.ReactNode }) =>
  e('div', { onClick: (ev: React.MouseEvent<HTMLDivElement>) => { if ((ev.target as HTMLElement).closest('.nav-item')) onBubble() } }, children)

afterEach(() => {
  shellRoot.dispose()
  stub.restore()
  resetOverviewSearchDebounceMs()
  document.body.innerHTML = ''
})

const findRow = (needle: string): HTMLElement => getByText(document.body, needle, '.sidebar-overview-item')

test('Sidebar 空间切换：全局搜索、会话总览 MRU 恢复、视图空间与设置空间跳转', async () => {
  const store = makeStore()
  await render(store, <Sidebar />)
  const body = document.body
  assert.ok(body.querySelector('.activity-rail') && body.querySelector('.sidebar-overview-group'))
  assert.ok(body.querySelector('.sidebar-header button[aria-label*="search"], .sidebar-header button[aria-label*="搜索"]') === null)

  await actClick(body.querySelector<HTMLButtonElement>('.activity-rail button.rail-search-btn')!)
  assert.deepEqual(store.getActiveModal(), { kind: 'command-palette' })
  await act(async () => { store.actions.setActiveModal(null) })

  const overview = getByRole(body, 'button', { name: 'All conversations', exact: true, selector: '.sidebar-view-all-btn' })
  assert.ok(!body.textContent!.includes('Herdr 终端'))
  await actClick(overview)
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

test('视图空间按目录顺序打开项目管理，项目总览归会话空间，切回时恢复最近视图', async () => {
  const project = { kind: 'screen', pluginId: 'demo:groups', screenId: 'catalog' } as const
  const triggers = { kind: 'screen', pluginId: 'demo:triggers', screenId: 'manager' } as const
  const overview = { kind: 'overview', params: { scope: 'groups:demo:groups/directory/alpha', fixed: '1' } } as const
  const store = makeTestStore({
    primaryTarget: { kind: 'conversation', conversationId: 1 }, conversations: [conv({ id: 1 })],
    uiContributions: [
      { pluginId: triggers.pluginId, surface: 'sidebar.item', spec: { id: 'triggers', label: 'Triggers', order: 15, target: `screen:${triggers.pluginId}/${triggers.screenId}` } },
      { pluginId: project.pluginId, surface: 'sidebar.item', spec: { id: 'projects', label: 'Projects', order: 15, target: `screen:${project.pluginId}/${project.screenId}`, conversationGroups: { doc: 'directory', label: 'Project', groupParam: 'projectId' } } },
      { pluginId: triggers.pluginId, surface: 'screen', spec: { id: triggers.screenId, label: 'Triggers' } },
      { pluginId: project.pluginId, surface: 'screen', spec: { id: project.screenId, label: 'Projects' } },
    ],
  })
  await render(store, <Sidebar />)
  const body = document.body
  const views = getByRole(body, 'button', { name: 'Views space' })
  const chats = getByRole(body, 'button', { name: 'Conversations space' })
  await actClick(views)
  assert.deepEqual(store.getPrimaryTarget(), project)
  assert.equal(views.getAttribute('aria-current'), 'page')
  assert.deepEqual([...body.querySelectorAll('.sidebar-views-unpinned .nav-item-label')].map(item => item.textContent), ['Projects', 'Triggers'])
  assert.equal(getByRole(body, 'button', { name: 'Projects' }).getAttribute('aria-current'), 'page')
  await act(async () => store.actions.openTarget(overview))
  assert.equal(chats.getAttribute('aria-current'), 'page')
  await actClick(views)
  assert.deepEqual(store.getPrimaryTarget(), project)
  await actClick(getByRole(body, 'button', { name: 'Triggers' }))
  await actClick(chats)
  assert.deepEqual(store.getPrimaryTarget(), overview)
  await actClick(views)
  assert.deepEqual(store.getPrimaryTarget(), triggers)
})

test('Sidebar 当前会话保留、独立筛选、全局总览入口与单/多角色新话题入口', async () => {
  const idleConvs = Array.from({ length: 11 }, (_, idx) =>
    conv({ id: idx + 100, title: `历史会话 ${idx + 100}`, profileId: idx === 0 ? 'coder' : 'assistant', createdAt: (idx + 100) * 1000, updatedAt: (idx + 100) * 1000 }))
  const store = makeTestStore({
    locale: 'zh-CN', profiles: DEFAULT_PROFILES, primaryTarget: { kind: 'conversation', conversationId: 100 },
    conversations: [conv({ id: 1, title: '正在跑的任务', status: 'working', doing: '跑测试', createdAt: 500, updatedAt: 500 }), ...idleConvs],
  })
  let closeCount = 0
  await render(store, <Sidebar onClose={() => { closeCount += 1 }} />)
  assert.ok(document.body.querySelectorAll('.sidebar-overview-item').length === 10 && document.body.textContent!.includes('历史会话 100') && !document.body.textContent!.includes('历史会话 101'))

  await actClick(document.body.querySelector('button[aria-label="筛选会话"]'))
  const input = document.body.querySelector<HTMLInputElement>('.sidebar-search-input')!
  assert.ok(document.activeElement === input)
  await actType(input, '历史会话 101')
  assert.equal(findRow('历史会话 101').querySelector('time')?.getAttribute('datetime'), new Date(101000).toISOString())
  assert.ok(document.body.querySelector<HTMLButtonElement>('.sidebar-view-all-btn')!.textContent === '全部会话')

  await actKey(input, 'Enter', { isComposing: true })
  assert.equal(closeCount, 0)
  await actKey(input, 'ArrowDown')
  assert.ok(document.activeElement === document.body.querySelector('.sidebar-overview-open'))
  input.focus()
  await actKey(input, 'Enter')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 101 })
  assert.equal(closeCount, 1)

  await actKey(input, 'Escape')
  assert.ok(input.value === '' && document.body.querySelector('.sidebar-search-input') !== null)
  await actKey(input, 'Escape')
  assert.ok(document.body.querySelector('.sidebar-search-input') === null)

  // The footer opens the same global overview with and without a sidebar filter.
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
  await render(archStore, <Sidebar onClose={() => { closeCount += 1 }} />)
  await actClick(buttonByText(document.body, '全部会话'))
  assert.deepEqual(archStore.getPrimaryTarget(), { kind: 'overview' })
  assert.equal(closeCount, 1)
  await actClick(document.body.querySelector('button[aria-label="筛选会话"]'))
  await actType(document.body.querySelector<HTMLInputElement>('.sidebar-search-input')!, '旧方案封存')
  assert.ok(document.body.querySelectorAll('.sidebar-overview-item').length === 0)
  await actClick(document.body.querySelector<HTMLButtonElement>('.sidebar-view-all-btn')!)
  assert.deepEqual(archStore.getPrimaryTarget(), { kind: 'overview' })
  assert.equal(closeCount, 2)

  // Single vs multi-profile New Topic
  const singleStore = makeTestStore({ locale: 'zh-CN', conversations: [], profiles: [{ id: 'assistant', name: '个人助理' }], primaryTarget: { kind: 'agent', profileId: 'assistant' } })
  closeCount = 0
  await render(singleStore, <Sidebar onClose={() => { closeCount += 1 }} />)
  const singleBtn = document.body.querySelector<HTMLButtonElement>('.sidebar-new-topic-btn')!
  assert.ok(document.body.querySelector('.sidebar-overview-empty') !== null && document.body.querySelectorAll('button[aria-label="新话题"]').length === 1 && singleBtn.classList.contains('is-active'))
  assert.ok(buttonByText(document.body, '全部会话'))
  await actClick(singleBtn)
  assert.deepEqual(singleStore.getPrimaryTarget(), resolveTopicDraft({ kind: 'agent', profileId: 'assistant' }))
  assert.equal(closeCount, 1)

  const multiStore = makeStore()
  let multiClose = 0, navBubble = 0
  await render(multiStore, e(NavBubbleWrap, { onBubble: () => { navBubble += 1 } }, <Sidebar onClose={() => { multiClose += 1 }} />))
  await actClick(document.body.querySelector<HTMLButtonElement>('.sidebar-topic-actions .new-topic-profile-trigger')!)
  assert.ok(navBubble === 0 && multiClose === 0)
  const picker = document.querySelector('.profile-picker-popover')!
  const search = picker.querySelector<HTMLInputElement>('input')!
  assert.equal(picker.querySelectorAll('[role="option"]').length, 2)
  await actType(search, '编码')
  assert.deepEqual([...picker.querySelectorAll('[role="option"]')].map((el) => el.getAttribute('data-profile-id')), ['coder'])
  await actKey(search, 'Enter')
  assert.deepEqual(multiStore.getPrimaryTarget(), resolveTopicDraft({ kind: 'agent', profileId: 'coder' }))
  assert.equal(multiClose, 1)
})

test('Sidebar 工作集态势分节、根会话导航、全行命中与非模态菜单', async () => {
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
  await render(store, e(NavBubbleWrap, { onBubble: () => { shellBubble += 1 } }, <Sidebar onClose={() => { closeCount += 1 }} />))
  assert.deepEqual([...document.body.querySelectorAll('.sidebar-overview-section-title')].map((el) => el.textContent), ['需处理', '进行中', '已完成', '最近'])
  assert.ok(!document.body.textContent!.includes('累计'))

  const runningItem = findRow('远程重构中')
  assert.ok(runningItem.className.includes('nav-item-active') && runningItem.className.includes('nav-item-focused') && runningItem.querySelector('.nav-pane-tag') === null)
  assert.ok(runningItem.textContent!.includes('编码专员') && runningItem.textContent!.includes('@gpu-1') && runningItem.textContent!.includes('执行类型检查') === false && runningItem.querySelector('.sidebar-overview-meta-time') !== null)

  const waitingRoot = findRow('审批主任务')
  assert.ok(waitingRoot.querySelector('.sidebar-overview-meta-warn') && waitingRoot.querySelector('.status-dot-blocked'))
  assert.deepEqual([...document.body.querySelectorAll<HTMLElement>('.sidebar-overview-item')].map(row => row.dataset.conversationId), ['10', '20', '30', '40'])

  await act(async () => store.actions.setFocusedPanel('split'))
  assert.ok(runningItem.classList.contains('nav-item-split'))
  assert.ok(!document.body.querySelector('[data-conversation-id="11"]'))

  await actClick(waitingRoot.querySelector('.sidebar-overview-open'))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 10 })
  assert.ok(closeCount === 1 && shellBubble === 1)

  const idleToggle = getByText<HTMLButtonElement>(document.body, '最近', '.sidebar-overview-section-toggle')
  await actClick(idleToggle)
  assert.ok(idleToggle.getAttribute('aria-expanded') === 'false' && !document.body.textContent!.includes('历史安静话题'))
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
  await render(rowStore, <Sidebar />)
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

test('Sidebar Rail 更多工具菜单（偏好 / 快捷键 / 版本）、CommandPaletteModal/ScreenHost 双语切换', async () => {
  const prefCalls: string[] = []
  const store = makeTestStore({
    conversations: [conv({ id: 1, title: '个人助理' }), conv({ id: 40, title: '重构方案', profileId: 'coder' })],
    profiles: DEFAULT_PROFILES, uiContributions: [HERDR_VIEW], primaryTarget: { kind: 'conversation', conversationId: 1 },
    locale: 'en', localePreference: 'auto',
  })
  const realSet = store.actions.setLocalePreference
  stubStoreActions(store, { setLocalePreference: (p) => { prefCalls.push(p); realSet(p) } })
  await render(store, <Sidebar />)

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
  assert.equal(document.body.querySelector('.sidebar-context-title')?.textContent, '会话')
  assert.ok(buttonByText(document.body, '全部会话'))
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
})

test('侧栏键盘焦点、筛选与分屏导航', async () => {
  const kbStore = makeTestStore({
    profiles: DEFAULT_PROFILES, uiContributions: [HERDR_VIEW], primaryTarget: { kind: 'conversation', conversationId: 1 },
    conversations: [conv({ id: 1, title: '主对话', updatedAt: 10_000 }), conv({ id: 2, title: '子任务', parentConversationId: 1, updatedAt: 9500 }), conv({ id: 3, title: '代码评审', profileId: 'coder', updatedAt: 9000 })],
  })
  await render(kbStore, <Sidebar />)
  const railBtns = [...document.body.querySelectorAll<HTMLButtonElement>('.activity-rail button.rail-btn, .activity-rail .activity-rail-footer button')]
  assert.ok(railBtns.length >= 4 && railBtns.filter((b) => b.tabIndex === 0).length === 1)
  await act(async () => railBtns[0]!.focus())
  await actKey(railBtns[0]!, 'ArrowDown')
  assert.ok(document.activeElement === railBtns[1])

  assert.deepEqual([...document.body.querySelectorAll('.sidebar-working-set-header button')].map(b => b.getAttribute('aria-label')), ['Filter conversations'])

  await actClick(document.body.querySelector('.sidebar-filter-toggle'))
  const fInput = document.body.querySelector<HTMLInputElement>('.sidebar-search-input')!
  await act(async () => fInput.focus())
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
