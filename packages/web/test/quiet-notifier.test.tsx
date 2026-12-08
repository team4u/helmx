/**
 * useQuietNotifier 真实 React 装配测试（createRoot + act，happy-dom，真实
 * 计时器以 quietNotifyTimings.settleMs / blockedSettleMs 缩短驱动；stub 全局 Notification）：
 * - 多根树并行隔离：树 A 仍在 working/后台跑，树 B 独立结算（tag: helmx-conv-B）；
 *   树 A 后续结束亦以 helmx-conv-A 通知，互不阻滞也不互相覆盖；
 * - badge doc 自洽发现：未知期间阻止任何树误报「已完成」，ensure 加载后在途
 *   accent 角标阻止完成通知，归零后才结算（blocked 通道不受未知门控阻滞）；
 * - 同树多阶段收尾与子代理归并：防抖窗口内子代理唤醒父会话取消并保留累计，
 *   存在 error 参与者时诚实报「Helmx 会话已结束」并标注「有失败」；
 * - blocked 独立立即通道：树内有其他后台任务或 badgeUnknown 时仍经 blockedSettleMs
 *   立即通知；挂载/开启即 blocked 基线不误报；同水位不重复、推进再弹、前台已处理
 *   切后台不滞后补弹；短于防抖取消不误报；blocked 结算后取消不误报完成，人类回答
 *   重新 working → done 正常通知；
 * - SSE 断流挂起：完成通道与 blocked 通道均在断流到期时挂起，重连后按最新事实结算；
 * - 门控与清理：页面聚焦、偏好关闭/中途关闭、卸载清理均不误发。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import type { ConversationSummary, HelmxLocale, PluginUiContribution, ScreenSpec, WorkbenchPanelSpec } from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { ensureHappyDom, waitForCondition } from './helpers/dom-harness.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import type { ResolvedTarget } from '../src/lib/types.js'
import { makeTestStore, HelmxExternalStoreContext } from './helpers/store.js'
import {
  browserNotificationClient,
  registerBrowserNotificationServiceWorker,
} from '../src/lib/browser-notification.js'
import { useQuietNotifier, quietNotifyTimings } from '../src/shell/use-quiet-notifier.js'
import {
  composeTreeBlockedNotification,
  composeTreeCompletionNotification,
} from '../src/shell/quiet-notify-model.js'

const enT = createWebTranslator('en')
const zhT = createWebTranslator('zh-CN')
const COMPLETED_NOTIFICATION_TITLE = enT('shell.quiet.completedTitle')
const ENDED_NOTIFICATION_TITLE = enT('shell.quiet.endedTitle')
const WAITING_NOTIFICATION_TITLE = enT('shell.quiet.waitingTitle')

ensureHappyDom()
const { createRoot } = await import('react-dom/client')
const e = React.createElement

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** 捕获投递的通知实例（title/options/onclick）。 */
interface CapturedNotification {
  title: string
  options: NotificationOptions
  onclick: ((event: Event) => void) | null
}

function conv(partial: Partial<ConversationSummary> & { id: number }): ConversationSummary {
  return {
    title: `会话 ${partial.id}`,
    profileId: 'assistant',
    tags: [],
    cwd: '/tmp',
    model: 'zhipu/glm-4.6',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 1,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: partial.id * 1000,
    updatedAt: partial.id * 1000,
    ...partial,
  }
}

const WORKFLOW_PANEL_SPEC: WorkbenchPanelSpec = {
  id: 'tasks',
  label: '工作流与子代理',
  badge: { doc: 'run-badges', byConversationField: 'byConversation' },
}

const PANEL_CONTRIBUTION: PluginUiContribution = {
  pluginId: 'builtin:workflow',
  surface: 'workbench.panel',
  spec: WORKFLOW_PANEL_SPEC,
}

const BADGE_DOC_KEY = 'builtin:workflow/run-badges'

/** 无任何 accent 条目的 badge doc（已加载、无在途）。 */
const IDLE_BADGE_DOC = { byConversation: {} as Record<string, unknown> }

/** 带 accent 在途条目的 badge doc。 */
const accentBadgeDoc = (conversationId: number): Record<string, unknown> => ({
  byConversation: { [String(conversationId)]: { count: 1, tone: 'accent', footerText: '1 运行中' } },
})

interface HarnessOptions {
  authenticated?: boolean
  quietNotifyEnabled?: boolean
  sseConnected?: boolean
  locale?: HelmxLocale
  conversations: ConversationSummary[]
  pluginDocs?: Record<string, unknown>
  uiContributions?: PluginUiContribution[]
}

interface Harness {
  rerender: (options: HarnessOptions) => void
  unmount: () => void
  store: () => HelmxExternalStore
}

function Probe(): React.ReactNode {
  useQuietNotifier()
  return e('div', null, 'probe')
}

function mountHarness(options: HarnessOptions): Harness {
  const buildStore = (next: HarnessOptions): HelmxExternalStore =>
    makeTestStore({
      authenticated: next.authenticated ?? true,
      quietNotifyEnabled: next.quietNotifyEnabled ?? true,
      sseConnected: next.sseConnected ?? true,
      locale: next.locale ?? 'en',
      conversations: next.conversations,
      pluginDocs: next.pluginDocs ?? {},
      uiContributions: next.uiContributions ?? [PANEL_CONTRIBUTION],
    })
  let currentStore = buildStore(options)
  const host = document.createElement('div')
  document.body.appendChild(host)
  let root: Root | undefined
  const renderTree = (): React.ReactElement => e(HelmxExternalStoreContext.Provider, { value: currentStore }, e(Probe))
  act(() => {
    root = createRoot(host)
    root.render(renderTree())
  })
  return {
    rerender: (next: HarnessOptions) => {
      const prevStore = currentStore
      currentStore = buildStore(next)
      act(() => {
        root!.render(renderTree())
      })
      prevStore.dispose()
    },
    unmount: () => {
      act(() => {
        root!.unmount()
      })
      currentStore.dispose()
      host.remove()
    },
    store: () => currentStore,
  }
}

/** happy-dom 默认聚焦（document.hasFocus()=true 会抑制投递）：测试可切换聚焦态。 */
function setPageFocus(focused: boolean): { set: (next: boolean) => void; restore: () => void } {
  const original = document.hasFocus
  let current = focused
  document.hasFocus = () => current
  return {
    set: (next: boolean) => {
      current = next
    },
    restore: () => {
      document.hasFocus = original
    },
  }
}

function installGrantedNotification(): { notifications: CapturedNotification[]; restore: () => void } {
  const notifications: CapturedNotification[] = []
  class FakeNotification {
    static permission: NotificationPermission = 'granted'
    onclick: ((event: Event) => void) | null = null
    title: string
    options: NotificationOptions
    constructor(title: string, options: NotificationOptions) {
      this.title = title
      this.options = options
      notifications.push(this)
    }
  }
  ;(globalThis as Record<string, unknown>).Notification = FakeNotification
  return { notifications, restore: () => delete (globalThis as Record<string, unknown>).Notification }
}

/** 点击通知后的主屏导航落点（经真实 openTarget 推进）。 */
const primaryTargetOf = (store: HelmxExternalStore): ResolvedTarget => store.getPrimaryTarget()

/** 缩短完成/blocked 防抖窗口（真实计时器）：返回恢复函数。 */
function shrinkTimings(settleMs: number, blockedSettleMs = settleMs): () => void {
  const originalSettle = quietNotifyTimings.settleMs
  const originalBlocked = quietNotifyTimings.blockedSettleMs
  quietNotifyTimings.settleMs = settleMs
  quietNotifyTimings.blockedSettleMs = blockedSettleMs
  return () => {
    quietNotifyTimings.settleMs = originalSettle
    quietNotifyTimings.blockedSettleMs = originalBlocked
  }
}

test('主回合忙碌 → 完成：防抖满窗投递一次（tag=helmx-conv-5），点击聚焦并跳转根会话', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(5, 3)
  const focusedSpy: boolean[] = []
  const originalFocus = window.focus
  window.focus = () => focusedSpy.push(true)
  try {
    const harness = mountHarness({
      conversations: [conv({ id: 5, title: '修复构建失败', status: 'working' })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    harness.rerender({
      conversations: [conv({ id: 5, title: '修复构建失败', status: 'done', updatedAt: 9_000 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]!.title, COMPLETED_NOTIFICATION_TITLE)
    assert.equal(notifications[0]!.options.body, '#5 修复构建失败')
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-5')
    notifications[0]!.onclick?.({} as Event)
    assert.deepEqual(focusedSpy, [true])
    assert.deepEqual(primaryTargetOf(harness.store()), { kind: 'conversation', conversationId: 5 })
    harness.unmount()
  } finally {
    window.focus = originalFocus
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('多根树并行隔离：树 A 仍在 working / 后台跑，树 B 结束后按时独立通知且 tag 互不覆盖', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(5, 3)
  try {
    const harness = mountHarness({
      conversations: [
        conv({ id: 1, title: '长任务 A', status: 'working' }),
        conv({ id: 2, title: '短任务 B', status: 'working' }),
        conv({ id: 3, title: '后台任务 C', status: 'idle' }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: accentBadgeDoc(3) },
    })
    // 树 B 率先结束，树 A 仍在 working，树 C 仍有后台 accent 角标
    harness.rerender({
      conversations: [
        conv({ id: 1, title: '长任务 A', status: 'working', updatedAt: 2_000 }),
        conv({ id: 2, title: '短任务 B', status: 'done', updatedAt: 3_000 }),
        conv({ id: 3, title: '后台任务 C', status: 'idle' }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: accentBadgeDoc(3) },
    })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications.length, 1, '树 A/C 在途不得阻塞树 B 结算完成通知')
    assert.equal(notifications[0]!.title, COMPLETED_NOTIFICATION_TITLE)
    assert.equal(notifications[0]!.options.body, '#2 短任务 B')
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-2')

    // 树 A 随后完成（失败结束），树 C 仍在后台跑
    harness.rerender({
      conversations: [
        conv({ id: 1, title: '长任务 A', status: 'error', updatedAt: 5_000 }),
        conv({ id: 2, title: '短任务 B', status: 'done', updatedAt: 3_000 }),
        conv({ id: 3, title: '后台任务 C', status: 'idle' }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: accentBadgeDoc(3) },
    })
    await waitForCondition(() => notifications.length === 2)
    assert.equal(notifications.length, 2)
    assert.equal(notifications[1]!.title, ENDED_NOTIFICATION_TITLE)
    assert.equal(notifications[1]!.options.body, '#1 长任务 A · Has failures')
    assert.equal(notifications[1]!.options.tag, 'helmx-conv-1')

    // 树 C 后台归零
    harness.rerender({
      conversations: [
        conv({ id: 1, title: '长任务 A', status: 'error', updatedAt: 5_000 }),
        conv({ id: 2, title: '短任务 B', status: 'done', updatedAt: 3_000 }),
        conv({ id: 3, title: '后台任务 C', status: 'idle', updatedAt: 7_000 }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await waitForCondition(() => notifications.length === 3)
    assert.equal(notifications.length, 3)
    assert.equal(notifications[2]!.options.tag, 'helmx-conv-3')
    harness.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('后台在途结束（父会话全程 idle，accent 角标归零）同样投递', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(5, 3)
  try {
    const harness = mountHarness({
      conversations: [conv({ id: 7, title: '大规模重构' })],
      pluginDocs: { [BADGE_DOC_KEY]: accentBadgeDoc(7) },
    })
    harness.rerender({
      conversations: [conv({ id: 7, title: '大规模重构' })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]!.title, COMPLETED_NOTIFICATION_TITLE)
    assert.equal(notifications[0]!.options.body, '#7 大规模重构')
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-7')
    harness.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('防抖窗口内同树活动恢复即取消；再次安静重新计窗投递', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(15, 8)
  try {
    const harness = mountHarness({
      conversations: [conv({ id: 5, status: 'working' })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    harness.rerender({ conversations: [conv({ id: 5, status: 'idle' })], pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC } })
    harness.rerender({ conversations: [conv({ id: 5, status: 'working', updatedAt: 2_000 })], pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC } })
    await sleep(22)
    assert.equal(notifications.length, 0, '窗口内恢复忙碌不得投递')
    harness.rerender({ conversations: [conv({ id: 5, status: 'done', updatedAt: 3_000 })], pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC } })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-5')
    harness.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('同树多阶段收尾：子代理唤醒父会话取消防抖并保留早期失败参与者，最终报「已结束 · 有失败」', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(15, 8)
  try {
    const harness = mountHarness({
      conversations: [
        conv({ id: 5, title: '主控会话', status: 'idle' }),
        conv({ id: 12, parentConversationId: 5, title: '子代理甲', status: 'working' }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    // 阶段一：子代理甲失败，防抖开始计时
    harness.rerender({
      conversations: [
        conv({ id: 5, title: '主控会话', status: 'idle', updatedAt: 1_000 }),
        conv({ id: 12, parentConversationId: 5, title: '子代理甲', status: 'error', updatedAt: 2_000 }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    // 防抖窗口内父会话被唤醒汇总：取消计时但保留 #12 失败参与者
    harness.rerender({
      conversations: [
        conv({ id: 5, title: '主控会话', status: 'working', updatedAt: 3_000 }),
        conv({ id: 12, parentConversationId: 5, title: '子代理甲', status: 'error', updatedAt: 2_000 }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    // 阶段二：父会话收尾 done，周期包含早期失败子代理 #12
    harness.rerender({
      conversations: [
        conv({ id: 5, title: '主控会话', status: 'done', updatedAt: 4_000 }),
        conv({ id: 12, parentConversationId: 5, title: '子代理甲', status: 'error', updatedAt: 2_000 }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]!.title, ENDED_NOTIFICATION_TITLE)
    assert.equal(notifications[0]!.options.body, '#5 主控会话 · Has failures')
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-5')
    harness.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('派生子会话归并：子会话活动不污染正文、不抢跳转，通知只列根会话', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(5, 3)
  try {
    const harness = mountHarness({
      conversations: [
        conv({ id: 5, title: '大规模重构', updatedAt: 100 }),
        conv({ id: 12, title: '子代理 12', parentConversationId: 5, status: 'working', updatedAt: 900 }),
        conv({ id: 13, title: '子代理 13', parentConversationId: 5, status: 'working', updatedAt: 800 }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    harness.rerender({
      conversations: [
        conv({ id: 5, title: '大规模重构', updatedAt: 100 }),
        conv({ id: 12, title: '子代理 12', parentConversationId: 5, status: 'done', updatedAt: 900 }),
        conv({ id: 13, title: '子代理 13', parentConversationId: 5, status: 'done', updatedAt: 800 }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]!.title, COMPLETED_NOTIFICATION_TITLE)
    assert.equal(notifications[0]!.options.body, '#5 大规模重构', '两个子代理归并为唯一根会话条目')
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-5')
    notifications[0]!.onclick?.({} as Event)
    assert.deepEqual(primaryTargetOf(harness.store()), { kind: 'conversation', conversationId: 5 }, '跳转根会话而非子代理会话')
    harness.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('新进入 blocked：经 blockedSettleMs 投递「等待你的处理」（tag=helmx-conv-3）并跳转该会话', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(40, 5)
  try {
    const harness = mountHarness({
      conversations: [conv({ id: 3, title: '部署检查', status: 'working' })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    harness.rerender({
      conversations: [conv({ id: 3, title: '部署检查', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 2, updatedAt: 5_000 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications.length, 1, 'blocked 短防抖到期即通知，无需等待完成长防抖')
    assert.equal(notifications[0]!.title, WAITING_NOTIFICATION_TITLE)
    assert.equal(notifications[0]!.options.body, 'Pending input/approvals: #3 部署检查')
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-3')
    notifications[0]!.onclick?.({} as Event)
    assert.deepEqual(primaryTargetOf(harness.store()), { kind: 'conversation', conversationId: 3 })
    harness.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('同树仍有并行后台任务且 badge doc 未知时，子会话 blocked 仍经 blockedSettleMs 立即弹出「等待你的处理」', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(50, 5)
  try {
    // 初始 badge doc 未知，根会话 5 本身仍在 working
    const harness = mountHarness({
      conversations: [
        conv({ id: 5, title: '多代理工作流', status: 'working' }),
        conv({ id: 51, parentConversationId: 5, title: '子代理 51', status: 'working' }),
      ],
      pluginDocs: {},
    })
    // 子代理 51 进入 blocked，同时根会话 5 与后台任务仍在跑、badge doc 仍未就绪
    harness.rerender({
      conversations: [
        conv({ id: 5, title: '多代理工作流', status: 'working', updatedAt: 1_000 }),
        conv({ id: 51, parentConversationId: 5, title: '子代理 51', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 2, updatedAt: 5_000 }),
      ],
      pluginDocs: {},
    })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]!.title, WAITING_NOTIFICATION_TITLE)
    assert.equal(notifications[0]!.options.body, 'Pending input/approvals: #5 多代理工作流')
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-5')
    notifications[0]!.onclick?.({} as Event)
    assert.deepEqual(primaryTargetOf(harness.store()), { kind: 'conversation', conversationId: 51 }, '点击跳转具体的 blocked 子会话')
    harness.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('同树完成防抖窗口内新出现 blocked：取消完成计时改发「等待你的处理」；跨树互相独立', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(20, 6)
  try {
    const harness = mountHarness({
      conversations: [
        conv({ id: 1, title: '独立任务一', status: 'working' }),
        conv({ id: 5, title: '树五', status: 'working' }),
        conv({ id: 51, parentConversationId: 5, title: '树五子代理', status: 'idle' }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    // 两棵树均进入完成防抖窗口
    harness.rerender({
      conversations: [
        conv({ id: 1, title: '独立任务一', status: 'done', updatedAt: 9_000 }),
        conv({ id: 5, title: '树五', status: 'done', updatedAt: 8_000 }),
        conv({ id: 51, parentConversationId: 5, title: '树五子代理', status: 'idle' }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    // 窗口内树五子代理进入 blocked：打断树五完成结算，不影响树一
    harness.rerender({
      conversations: [
        conv({ id: 1, title: '独立任务一', status: 'done', updatedAt: 9_000 }),
        conv({ id: 5, title: '树五', status: 'done', updatedAt: 8_000 }),
        conv({ id: 51, parentConversationId: 5, title: '树五子代理', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 2, updatedAt: 10_000 }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await waitForCondition(() => notifications.length === 2)
    assert.equal(notifications.length, 2)
    const conv5Notif = notifications.find((n) => n.options.tag === 'helmx-conv-5')
    const conv1Notif = notifications.find((n) => n.options.tag === 'helmx-conv-1')
    assert.ok(conv5Notif)
    assert.equal(conv5Notif.title, WAITING_NOTIFICATION_TITLE)
    assert.equal(conv5Notif.options.body, 'Pending input/approvals: #5 树五')
    assert.ok(conv1Notif)
    assert.equal(conv1Notif.title, COMPLETED_NOTIFICATION_TITLE)
    assert.equal(conv1Notif.options.body, '#1 独立任务一')
    harness.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('blocked 水位防重与推进：同水位不重复；推进再提醒；前台已处理切后台不滞后补弹', async () => {
  const focus = setPageFocus(true)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(20, 6)
  try {
    const harness = mountHarness({
      conversations: [conv({ id: 4, title: '审批会话', status: 'working', stateChangeSeq: 1 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    // 在前台时进入 blocked（2:1）：到期时不投递但水位已处理
    harness.rerender({
      conversations: [conv({ id: 4, title: '审批会话', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 2 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await sleep(15)
    assert.equal(notifications.length, 0, '前台时不得弹出')

    // 切到后台并触发一次无关重渲染：同一水位不得滞后补弹
    focus.set(false)
    harness.rerender({
      conversations: [conv({ id: 4, title: '审批会话', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 2, updatedAt: 9_000 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await sleep(15)
    assert.equal(notifications.length, 0, '前台已处理的 blocked 水位切后台后不得滞后补弹')

    // 水位推进（新审批 3:2）：在后台时立即提醒一次，同水位再次渲染不重复
    harness.rerender({
      conversations: [conv({ id: 4, title: '审批会话', status: 'blocked', pendingAskCount: 2, stateChangeSeq: 3, updatedAt: 10_000 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]!.title, WAITING_NOTIFICATION_TITLE)

    harness.rerender({
      conversations: [conv({ id: 4, title: '审批会话', status: 'blocked', pendingAskCount: 2, stateChangeSeq: 3, updatedAt: 11_000 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await sleep(15)
    assert.equal(notifications.length, 1, '同一水位不得重复弹')
    harness.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('blocked 基线与短时撤销：打开页面/重新开启时已 blocked 不误报；短于防抖撤销不误报', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(20, 8)
  try {
    // 1. 挂载初始即处于 blocked：登记基线，不误报
    const initialBlocked = mountHarness({
      conversations: [conv({ id: 1, title: '历史待审批', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 3 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await sleep(18)
    assert.equal(notifications.length, 0, '页面打开时本来就处于 blocked 不得误报')
    initialBlocked.unmount()

    // 2. 开关从关闭→开启时已处于 blocked：登记基线，不误报
    const toggled = mountHarness({
      quietNotifyEnabled: false,
      conversations: [conv({ id: 2, title: '关闭前已阻塞', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 4 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    toggled.rerender({
      quietNotifyEnabled: true,
      conversations: [conv({ id: 2, title: '关闭前已阻塞', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 4 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await sleep(18)
    assert.equal(notifications.length, 0, '从关闭开启时已存在 blocked 不得误报')
    toggled.unmount()

    // 3. 短于 blockedSettleMs 即离开 blocked：防抖取消不误报
    const transient = mountHarness({
      conversations: [conv({ id: 3, title: '瞬时阻塞', status: 'idle', stateChangeSeq: 1 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    transient.rerender({
      conversations: [conv({ id: 3, title: '瞬时阻塞', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 2 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    transient.rerender({
      conversations: [conv({ id: 3, title: '瞬时阻塞', status: 'idle', pendingAskCount: 0, stateChangeSeq: 3 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await sleep(18)
    assert.equal(notifications.length, 0, '短于 blockedSettleMs 被外部取消不得误报')
    transient.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('blocked 结算后清空完成累计：直接取消不误报完成；人类回答再 working → done 正常发完成通知', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(10, 5)
  try {
    const harness = mountHarness({
      conversations: [conv({ id: 8, title: '人工审批任务', status: 'working', stateChangeSeq: 1 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    // 转 blocked 并触发等待处理通知
    harness.rerender({
      conversations: [conv({ id: 8, title: '人工审批任务', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 2 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]!.title, WAITING_NOTIFICATION_TITLE)

    // 场景一：人类直接取消审批（blocked -> idle，未再 working）：不得误报「已完成」
    harness.rerender({
      conversations: [conv({ id: 8, title: '人工审批任务', status: 'idle', pendingAskCount: 0, stateChangeSeq: 3 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await sleep(18)
    assert.equal(notifications.length, 1, 'blocked 停下并直接取消不得误报已完成')

    // 场景二：重新发起新一轮 working -> done：正常发完成通知，tag 同为 helmx-conv-8
    harness.rerender({
      conversations: [conv({ id: 8, title: '人工审批任务', status: 'working', stateChangeSeq: 4 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    harness.rerender({
      conversations: [conv({ id: 8, title: '人工审批任务', status: 'done', stateChangeSeq: 5, updatedAt: 9_000 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await waitForCondition(() => notifications.length === 2)
    assert.equal(notifications.length, 2)
    assert.equal(notifications[1]!.title, COMPLETED_NOTIFICATION_TITLE)
    assert.equal(notifications[1]!.options.tag, 'helmx-conv-8')
    harness.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('badge doc 未加载时保持未知：不弹假「已完成」；ensure 加载后在途 accent 阻止完成通知，归零后才结算', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(6, 5)
  try {
    const harness = mountHarness({ conversations: [conv({ id: 5, title: '后台任务', status: 'working' })], pluginDocs: {} })
    harness.rerender({ conversations: [conv({ id: 5, title: '后台任务', status: 'done', updatedAt: 2_000 })], pluginDocs: {} })
    await sleep(15)
    assert.equal(notifications.length, 0, 'badge doc 未知期间不得弹假「会话已完成」')

    harness.rerender({
      conversations: [conv({ id: 5, title: '后台任务', status: 'done', updatedAt: 2_000 })],
      pluginDocs: { [BADGE_DOC_KEY]: accentBadgeDoc(5) },
    })
    await sleep(15)
    assert.equal(notifications.length, 0, '在途 accent 角标阻止完成通知')

    harness.rerender({
      conversations: [conv({ id: 5, title: '后台任务', status: 'done', updatedAt: 3_000 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]!.title, COMPLETED_NOTIFICATION_TITLE)
    assert.equal(notifications[0]!.options.body, '#5 后台任务')
    harness.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('SSE 断流时完成防抖到期不按陈旧状态投递；重连后按最新事实结算一次', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(10, 6)
  try {
    const harness = mountHarness({
      conversations: [conv({ id: 5, status: 'working' })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    harness.rerender({ conversations: [conv({ id: 5, status: 'done', updatedAt: 2_000 })], pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC } })
    harness.rerender({ conversations: [conv({ id: 5, status: 'done', updatedAt: 2_000 })], pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC }, sseConnected: false })
    await sleep(18)
    assert.equal(notifications.length, 0, '断流期间状态陈旧，不投递也不静默丢掉周期')
    harness.rerender({ conversations: [conv({ id: 5, status: 'done', updatedAt: 2_000 })], pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC }, sseConnected: true })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications.length, 1, '重连后按最新事实结算投递一次')
    await sleep(16)
    assert.equal(notifications.length, 1, '不重复投递')
    harness.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('blocked 断流挂起：到期时断流不投递，重连仍 blocked 补发一次，重连已解决则不误报等待', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(15, 8)
  try {
    // 场景一：断流挂起 → 重连仍 blocked → 立即补发一次
    const hold = mountHarness({
      conversations: [conv({ id: 9, title: '断流待审批', status: 'working', stateChangeSeq: 1 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    hold.rerender({
      conversations: [conv({ id: 9, title: '断流待审批', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 2 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    hold.rerender({
      conversations: [conv({ id: 9, title: '断流待审批', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 2 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
      sseConnected: false,
    })
    await sleep(18)
    assert.equal(notifications.length, 0, '断流期间不得按陈旧态投递 blocked 通知')

    hold.rerender({
      conversations: [conv({ id: 9, title: '断流待审批', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 2 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
      sseConnected: true,
    })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications.length, 1, '重连仍 blocked 应立即补发一次')
    assert.equal(notifications[0]!.title, WAITING_NOTIFICATION_TITLE)
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-9')
    await sleep(20)
    assert.equal(notifications.length, 1, '不重复补发')
    hold.unmount()

    // 场景二：断流挂起期间审批已解决 → 重连后已成 done → 不弹等待通知，转为结算完成通知
    const resolvedOffline = mountHarness({
      conversations: [conv({ id: 10, title: '断流期间已解决', status: 'working', stateChangeSeq: 1 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    resolvedOffline.rerender({
      conversations: [conv({ id: 10, title: '断流期间已解决', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 2 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    resolvedOffline.rerender({
      conversations: [conv({ id: 10, title: '断流期间已解决', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 2 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
      sseConnected: false,
    })
    await sleep(18)
    resolvedOffline.rerender({
      conversations: [conv({ id: 10, title: '断流期间已解决', status: 'done', pendingAskCount: 0, stateChangeSeq: 3, updatedAt: 9_000 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
      sseConnected: true,
    })
    await waitForCondition(() => notifications.length === 2)
    assert.equal(notifications.length, 2)
    assert.equal(notifications[1]!.title, COMPLETED_NOTIFICATION_TITLE)
    assert.equal(notifications[1]!.options.tag, 'helmx-conv-10')
    resolvedOffline.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('断流挂起期间同树活动恢复：丢弃待结算、周期继续，下次停机完整结算', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(12, 6)
  try {
    const harness = mountHarness({
      conversations: [conv({ id: 1, title: '主任务', status: 'working' })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    harness.rerender({
      conversations: [conv({ id: 1, title: '主任务', status: 'done', updatedAt: 1_000 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    harness.rerender({
      conversations: [conv({ id: 1, title: '主任务', status: 'done', updatedAt: 1_000 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
      sseConnected: false,
    })
    await sleep(20)
    assert.equal(notifications.length, 0)
    // 重连带回同树子代理继续工作（且失败）：丢弃旧待结算，保留累计
    harness.rerender({
      conversations: [
        conv({ id: 1, title: '主任务', status: 'done', updatedAt: 1_000 }),
        conv({ id: 12, parentConversationId: 1, title: '子代理', status: 'working', updatedAt: 5_000 }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
      sseConnected: true,
    })
    await sleep(20)
    assert.equal(notifications.length, 0, '同树活动恢复后不得按旧周期投递')
    harness.rerender({
      conversations: [
        conv({ id: 1, title: '主任务', status: 'done', updatedAt: 1_000 }),
        conv({ id: 12, parentConversationId: 1, title: '子代理', status: 'error', updatedAt: 6_000 }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
      sseConnected: true,
    })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]!.title, ENDED_NOTIFICATION_TITLE)
    assert.equal(notifications[0]!.options.body, '#1 主任务 · Has failures')
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-1')
    harness.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('页面聚焦（用户正看着页面）不投递', async () => {
  const focus = setPageFocus(true)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(6, 5)
  try {
    const harness = mountHarness({ conversations: [conv({ id: 5, status: 'working' })], pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC } })
    harness.rerender({ conversations: [conv({ id: 5, status: 'idle' })], pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC } })
    await sleep(15)
    assert.equal(notifications.length, 0)
    harness.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('偏好关闭、打开页面即安静、偏好中途关闭放弃周期：均不投递', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(6, 5)
  try {
    const disabled = mountHarness({ quietNotifyEnabled: false, conversations: [conv({ id: 5, status: 'working' })], pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC } })
    disabled.rerender({ quietNotifyEnabled: false, conversations: [conv({ id: 5, status: 'idle' })], pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC } })
    await sleep(15)
    assert.equal(notifications.length, 0, '偏好关闭不得投递')
    disabled.unmount()

    const initialQuiet = mountHarness({ conversations: [conv({ id: 6, status: 'idle' })], pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC } })
    await sleep(15)
    assert.equal(notifications.length, 0, '打开页面即安静不构成转移')
    initialQuiet.unmount()

    const abandoned = mountHarness({ conversations: [conv({ id: 7, title: '被放弃的任务', status: 'working' })], pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC } })
    abandoned.rerender({ quietNotifyEnabled: false, conversations: [conv({ id: 7, title: '被放弃的任务', status: 'working' })], pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC } })
    abandoned.rerender({ quietNotifyEnabled: false, conversations: [conv({ id: 7, title: '被放弃的任务', status: 'done', updatedAt: 2_000 })], pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC } })
    abandoned.rerender({ quietNotifyEnabled: true, conversations: [conv({ id: 7, title: '被放弃的任务', status: 'done', updatedAt: 2_000 })], pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC } })
    await sleep(15)
    assert.equal(notifications.length, 0, '被放弃的周期不得在重新开启后补发')
    abandoned.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('卸载清理：防抖窗口内卸载不投递', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(10, 6)
  try {
    const harness = mountHarness({ conversations: [conv({ id: 5, status: 'working' })], pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC } })
    harness.rerender({ conversations: [conv({ id: 5, status: 'idle' })], pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC } })
    harness.unmount()
    await sleep(18)
    assert.equal(notifications.length, 0)
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('插件热重载清空已加载 badge doc 时重新保持未知，直到新 doc 到达再结算', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(6, 5)
  try {
    const harness = mountHarness({
      conversations: [conv({ id: 7, title: '插件重载期间', status: 'idle' })],
      pluginDocs: { [BADGE_DOC_KEY]: accentBadgeDoc(7) },
    })
    harness.rerender({ conversations: [conv({ id: 7, title: '插件重载期间', status: 'idle' })], pluginDocs: {} })
    await sleep(15)
    assert.equal(notifications.length, 0, '重载期间 doc 缺失不得按安静结算')

    harness.rerender({
      conversations: [conv({ id: 7, title: '插件重载期间', status: 'idle', updatedAt: 2_000 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]!.title, COMPLETED_NOTIFICATION_TITLE)
    assert.equal(notifications[0]!.options.body, '#7 插件重载期间')
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-7')
    harness.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('SW 激活时 completion 与 blocked 通知透传目标会话 url（/#/c/<id>）并可经点击消息跳转', async () => {
  const focus = setPageFocus(false)
  const { restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(5, 3)
  const originalSwDesc = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
  const shown: Array<{ title: string; options: NotificationOptions & { badge?: string; data?: { url?: string; clickId?: string } } }> = []
  const listeners = new Set<(event: MessageEvent) => void>()
  const fakeReg = {
    active: { state: 'activated' } as ServiceWorker,
    showNotification: async (title: string, options: NotificationOptions = {}) => {
      shown.push({
        title,
        options: options as NotificationOptions & { badge?: string; data?: { url?: string; clickId?: string } },
      })
    },
  } as unknown as ServiceWorkerRegistration
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    writable: true,
    value: {
      register: async () => fakeReg,
      addEventListener: (type: string, fn: (event: MessageEvent) => void) => {
        if (type === 'message') listeners.add(fn)
      },
      removeEventListener: (type: string, fn: (event: MessageEvent) => void) => {
        if (type === 'message') listeners.delete(fn)
      },
    },
  })

  try {
    await registerBrowserNotificationServiceWorker()
    const harness = mountHarness({
      conversations: [
        conv({ id: 5, title: '主任务', status: 'working', stateChangeSeq: 1 }),
        conv({ id: 51, parentConversationId: 5, title: '子会话', status: 'working', stateChangeSeq: 1 }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })

    // 1) 子会话 blocked：通知 url 应指向具体 blocked 子会话 #/c/51
    harness.rerender({
      conversations: [
        conv({ id: 5, title: '主任务', status: 'working', stateChangeSeq: 1 }),
        conv({ id: 51, parentConversationId: 5, title: '子会话', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 2, updatedAt: 2_000 }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await waitForCondition(() => shown.length === 1)
    assert.equal(shown[0]!.options.icon, '/icon-192.png')
    assert.equal(shown[0]!.options.badge, '/notification-badge-96.png')
    assert.equal(shown[0]!.options.data?.url, '/#/c/51')
    for (const fn of listeners) {
      fn({ data: { type: 'helmx:notification-click', url: '/#/c/51', clickId: shown[0]!.options.data?.clickId } } as MessageEvent)
    }
    assert.deepEqual(primaryTargetOf(harness.store()), { kind: 'conversation', conversationId: 51 })

    // 2) 全部完成：通知 url 应指向根会话 #/c/5
    harness.rerender({
      conversations: [
        conv({ id: 5, title: '主任务', status: 'done', stateChangeSeq: 3, updatedAt: 4_000 }),
        conv({ id: 51, parentConversationId: 5, title: '子会话', status: 'done', pendingAskCount: 0, stateChangeSeq: 3, updatedAt: 3_000 }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await waitForCondition(() => shown.length === 2)
    assert.equal(shown[1]!.options.data?.url, '/#/c/5')
    for (const fn of listeners) {
      fn({ data: { type: 'helmx:notification-click', url: '/#/c/5', clickId: shown[1]!.options.data?.clickId } } as MessageEvent)
    }
    // 两次点击都经 openTarget 主屏导航：51 后被根会话 5 原位取代（同一导航机制，无分屏副作用）
    assert.deepEqual(primaryTargetOf(harness.store()), { kind: 'conversation', conversationId: 5 })
    harness.unmount()
  } finally {
    browserNotificationClient.reset()
    if (originalSwDesc !== undefined) {
      Object.defineProperty(navigator, 'serviceWorker', originalSwDesc)
    } else {
      delete (navigator as unknown as Record<string, unknown>).serviceWorker
    }
    restoreTimings()
    restore()
    focus.restore()
  }
})

// ---------------------------------------------------------------------------
// 通知展示文案双语（en/zh-CN）：title/body 投递时刻随当前 locale
// ---------------------------------------------------------------------------

test('通知文案纯函数：composeTree* 直接走 shell.quiet.* i18n 词条，零英文二次解析', () => {
  const okConv = conv({ id: 5, title: '修复构建失败', status: 'done' })
  const errConv = conv({ id: 1, title: '父会话', status: 'error' })

  assert.deepEqual(
    composeTreeCompletionNotification({ rootId: 5, accumulatedConversationIds: new Set([5]), conversations: [okConv], t: enT }),
    { title: 'Helmx conversation completed', body: '#5 修复构建失败', primaryConversationId: 5 },
  )
  assert.deepEqual(
    composeTreeCompletionNotification({ rootId: 5, accumulatedConversationIds: new Set([5]), conversations: [okConv], t: zhT }),
    { title: 'Helmx 会话已完成', body: '#5 修复构建失败', primaryConversationId: 5 },
  )
  assert.deepEqual(
    composeTreeCompletionNotification({ rootId: 1, accumulatedConversationIds: new Set([1]), conversations: [errConv], t: zhT }),
    { title: 'Helmx 会话已结束', body: '#1 父会话 · 有失败', primaryConversationId: 1 },
  )
  // 根会话已删时的兜底正文同样直接走 i18n 词条
  assert.deepEqual(
    composeTreeCompletionNotification({ rootId: 99, accumulatedConversationIds: new Set([99]), conversations: [], t: zhT }),
    { title: 'Helmx 会话已完成', body: '会话已结束', primaryConversationId: null },
  )
  // 多树等待处理 + 失败标注
  const blockedConvs = [1, 2, 3, 4].map((id) =>
    conv({ id, title: `任务${id}`, status: 'blocked', pendingAskCount: 1, updatedAt: 10_000 - id }),
  )
  const failedChild = conv({ id: 9, title: '失败子任务', status: 'error' })
  assert.deepEqual(
    composeTreeBlockedNotification({
      rootId: 1,
      blockedConversationIds: new Set([1, 2, 3, 4]),
      accumulatedConversationIds: new Set([1, 9]),
      conversations: [...blockedConvs, failedChild],
      t: zhT,
    }),
    {
      title: 'Helmx 等待你的处理',
      body: '待处理输入/审批：#1 任务1 · #2 任务2 · #3 任务3 · 等 4 个待处理 · 有失败',
      primaryConversationId: 1,
    },
  )
})

test('通知投递双语：zh-CN locale 下完成/失败/等待处理的 title 与 body 均随 locale', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(5, 3)
  try {
    // 完成（无失败）
    const harness = mountHarness({
      locale: 'zh-CN',
      conversations: [conv({ id: 5, title: '修复构建失败', status: 'working' })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    harness.rerender({
      locale: 'zh-CN',
      conversations: [conv({ id: 5, title: '修复构建失败', status: 'done', updatedAt: 9_000 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications[0]!.title, 'Helmx 会话已完成')
    assert.equal(notifications[0]!.options.body, '#5 修复构建失败')

    // 失败收尾：如实报「已结束」并标注「有失败」
    harness.rerender({
      locale: 'zh-CN',
      conversations: [conv({ id: 6, title: '迁移脚本', status: 'working', updatedAt: 11_000 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    harness.rerender({
      locale: 'zh-CN',
      conversations: [conv({ id: 6, title: '迁移脚本', status: 'error', updatedAt: 12_000 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await waitForCondition(() => notifications.length === 2)
    assert.equal(notifications[1]!.title, 'Helmx 会话已结束')
    assert.equal(notifications[1]!.options.body, '#6 迁移脚本 · 有失败')

    // 等待处理（blocked）：独立通道同样随 locale
    harness.rerender({
      locale: 'zh-CN',
      conversations: [
        conv({ id: 6, title: '迁移脚本', status: 'idle', updatedAt: 12_000 }),
        conv({ id: 7, title: '部署审批', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 2, updatedAt: 13_000 }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await waitForCondition(() => notifications.length === 3)
    assert.equal(notifications[2]!.title, 'Helmx 等待你的处理')
    assert.equal(notifications[2]!.options.body, '待处理输入/审批：#7 部署审批')
    harness.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('通知投递无陈旧闭包：活动开始后切换语言，防抖到期的投递用切换后的 locale', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(5, 3)
  try {
    const harness = mountHarness({
      locale: 'en',
      conversations: [conv({ id: 8, title: '长任务', status: 'working' })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    // 活动归零与语言切换同一拍提交：投递时刻读取 localeRef 当前值（zh-CN）
    harness.rerender({
      locale: 'zh-CN',
      conversations: [conv({ id: 8, title: '长任务', status: 'done', updatedAt: 20_000 })],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications[0]!.title, 'Helmx 会话已完成')
    assert.equal(notifications[0]!.options.body, '#8 长任务')
    harness.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

// ---------------------------------------------------------------------------
// 声明式多文档插件屏条目（ScreenSpec.workspaceTabs.itemStatus）统一后台通知
// ---------------------------------------------------------------------------

const TERMINAL_SCREEN_SPEC: ScreenSpec = {
  id: 'workspace',
  label: { en: 'Terminals', 'zh-CN': '终端' },
  workspaceTabs: {
    keyParams: ['id'],
    requiredKeyParams: ['id'],
    itemStatus: {
      doc: 'summary',
      itemsField: 'terminals',
      keyParam: 'id',
    },
  },
}

const TERMINAL_SCREEN_CONTRIBUTION: PluginUiContribution = {
  pluginId: 'builtin:terminal',
  surface: 'screen',
  spec: TERMINAL_SCREEN_SPEC,
}

const TERMINAL_SUMMARY_DOC_KEY = 'builtin:terminal/summary'

test('声明式屏条目后台通知：首载存量基线不误报；后续 blocked/done/failed 按 locale 投递并点击直达目标 Screen', async () => {
  const focus = setPageFocus(false)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(5, 3)
  try {
    const contributions = [PANEL_CONTRIBUTION, TERMINAL_SCREEN_CONTRIBUTION]
    // 初始挂载时已有 blocked 的存量条目 t-old，以及运行中的 t-new
    const harness = mountHarness({
      locale: 'zh-CN',
      conversations: [],
      uiContributions: contributions,
      pluginDocs: {
        [BADGE_DOC_KEY]: IDLE_BADGE_DOC,
        [TERMINAL_SUMMARY_DOC_KEY]: {
          terminals: [
            { id: 't-old', title: '存量终端', statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } },
            { id: 't-new', title: 'claude-dev', statusTone: 'working', statusLabel: { en: 'Working', 'zh-CN': '工作中' } },
          ],
        },
      },
    })
    await sleep(20)
    assert.equal(notifications.length, 0, '存量 blocked 终端在基线登记时绝不误报')

    // 1) t-new 进入 blocked（待确认）-> 弹出后台通知，点击跳转该终端 Screen
    harness.rerender({
      locale: 'zh-CN',
      conversations: [],
      uiContributions: contributions,
      pluginDocs: {
        [BADGE_DOC_KEY]: IDLE_BADGE_DOC,
        [TERMINAL_SUMMARY_DOC_KEY]: {
          terminals: [
            { id: 't-old', title: '存量终端', statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } },
            { id: 't-new', title: 'claude-dev', statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } },
          ],
        },
      },
    })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications[0]!.title, '终端 等待你的处理')
    assert.equal(notifications[0]!.options.body, 'claude-dev · 待确认')
    assert.equal(notifications[0]!.options.tag, 'helmx-screen-builtin:terminal-workspace-t-new')
    notifications[0]!.onclick?.(new Event('click'))
    assert.deepEqual(primaryTargetOf(harness.store()), {
      kind: 'screen',
      pluginId: 'builtin:terminal',
      screenId: 'workspace',
      params: { id: 't-new' },
    })

    // 2) t-new 恢复工作后异常退出（failed）-> 弹出失败通知
    harness.rerender({
      locale: 'zh-CN',
      conversations: [],
      uiContributions: contributions,
      pluginDocs: {
        [BADGE_DOC_KEY]: IDLE_BADGE_DOC,
        [TERMINAL_SUMMARY_DOC_KEY]: {
          terminals: [
            { id: 't-old', title: '存量终端', statusTone: 'blocked' },
            { id: 't-new', title: 'claude-dev', statusTone: 'failed', statusLabel: { en: 'Exited', 'zh-CN': '已退出' } },
          ],
        },
      },
    })
    await waitForCondition(() => notifications.length === 2)
    assert.equal(notifications[1]!.title, '终端 发生异常')
    assert.equal(notifications[1]!.options.body, 'claude-dev · 已退出')

    // 3) 离开 failed 后完成（done）-> 英文 locale 下正常投递
    harness.rerender({
      locale: 'en',
      conversations: [],
      uiContributions: contributions,
      pluginDocs: {
        [BADGE_DOC_KEY]: IDLE_BADGE_DOC,
        [TERMINAL_SUMMARY_DOC_KEY]: {
          terminals: [
            { id: 't-new', title: 'claude-dev', statusTone: 'done', statusLabel: { en: 'Done', 'zh-CN': '已完成' } },
          ],
        },
      },
    })
    await waitForCondition(() => notifications.length === 3)
    assert.equal(notifications[2]!.title, 'Terminals completed')
    assert.equal(notifications[2]!.options.body, 'claude-dev · Done')
    harness.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})

test('声明式屏条目后台通知：前台已处理不滞后补弹，SSE 断流挂起后重连复核，插件停用即时取消', async () => {
  const focus = setPageFocus(true)
  const { notifications, restore } = installGrantedNotification()
  const restoreTimings = shrinkTimings(5, 3)
  try {
    const contributions = [PANEL_CONTRIBUTION, TERMINAL_SCREEN_CONTRIBUTION]
    const harness = mountHarness({
      locale: 'zh-CN',
      conversations: [],
      uiContributions: contributions,
      pluginDocs: {
        [BADGE_DOC_KEY]: IDLE_BADGE_DOC,
        [TERMINAL_SUMMARY_DOC_KEY]: {
          terminals: [{ id: 't1', title: 'build', statusTone: 'working' }],
        },
      },
    })

    // 前台聚焦时 t1 完成 -> 标记已处理但不弹系统通知，随后切后台也不滞后补弹
    harness.rerender({
      locale: 'zh-CN',
      conversations: [],
      uiContributions: contributions,
      pluginDocs: {
        [BADGE_DOC_KEY]: IDLE_BADGE_DOC,
        [TERMINAL_SUMMARY_DOC_KEY]: {
          terminals: [{ id: 't1', title: 'build', statusTone: 'done' }],
        },
      },
    })
    await sleep(20)
    focus.set(false)
    await sleep(20)
    assert.equal(notifications.length, 0, '前台已处理的屏条目切后台绝不滞后补弹')

    // 回到 working 后再次进入 blocked，但在防抖前 SSE 断流 -> 挂起，重连后补发一次
    harness.rerender({
      locale: 'zh-CN',
      conversations: [],
      uiContributions: contributions,
      pluginDocs: {
        [BADGE_DOC_KEY]: IDLE_BADGE_DOC,
        [TERMINAL_SUMMARY_DOC_KEY]: {
          terminals: [{ id: 't1', title: 'build', statusTone: 'working' }],
        },
      },
    })
    harness.rerender({
      locale: 'zh-CN',
      sseConnected: false,
      conversations: [],
      uiContributions: contributions,
      pluginDocs: {
        [BADGE_DOC_KEY]: IDLE_BADGE_DOC,
        [TERMINAL_SUMMARY_DOC_KEY]: {
          terminals: [{ id: 't1', title: 'build', statusTone: 'blocked' }],
        },
      },
    })
    await sleep(20)
    assert.equal(notifications.length, 0, 'SSE 断流期间不发出通知')

    harness.rerender({
      locale: 'zh-CN',
      sseConnected: true,
      conversations: [],
      uiContributions: contributions,
      pluginDocs: {
        [BADGE_DOC_KEY]: IDLE_BADGE_DOC,
        [TERMINAL_SUMMARY_DOC_KEY]: {
          terminals: [{ id: 't1', title: 'build', statusTone: 'blocked' }],
        },
      },
    })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications[0]!.title, '终端 等待你的处理')

    // 新事件防抖窗口内插件被停用 -> 立即取消计时器不误发
    harness.rerender({
      locale: 'zh-CN',
      conversations: [],
      uiContributions: contributions,
      pluginDocs: {
        [BADGE_DOC_KEY]: IDLE_BADGE_DOC,
        [TERMINAL_SUMMARY_DOC_KEY]: {
          terminals: [{ id: 't1', title: 'build', statusTone: 'done' }],
        },
      },
    })
    harness.rerender({
      locale: 'zh-CN',
      conversations: [],
      uiContributions: [PANEL_CONTRIBUTION],
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC },
    })
    await sleep(20)
    assert.equal(notifications.length, 1, '插件停用后在途屏条目通知必须即时取消')
    harness.unmount()
  } finally {
    restoreTimings()
    restore()
    focus.restore()
  }
})
