/**
 * useQuietNotifier 真实 React 装配测试（happy-dom，真实计时器以 quietNotifyTimings 缩短驱动；
 * stub 全局 Notification），覆盖多根树并行隔离、badge doc 未知门控、同树多阶段收尾、
 * blocked 独立立即通道、SSE 断流挂起、双语 locale、SW 点击跳转与声明式多文档屏条目通知。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, HelmxLocale, PluginUiContribution, ScreenSpec,
  WorkbenchPanelSpec } from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { ensureHappyDom, mountDomRoot, waitForCondition } from './helpers/dom-harness.js'
import { makeConversation, makeTestStore } from './helpers/fixtures.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import type { ResolvedTarget } from '../src/lib/types.js'
import { HelmxExternalStoreContext } from './helpers/store.js'
import { browserNotificationClient, registerBrowserNotificationServiceWorker } from '../src/lib/browser-notification.js'
import { useQuietNotifier, quietNotifyTimings } from '../src/shell/use-quiet-notifier.js'
import { composeTreeBlockedNotification, composeTreeCompletionNotification } from '../src/shell/quiet-notify-model.js'

const enT = createWebTranslator('en')
const zhT = createWebTranslator('zh-CN')
const COMPLETED_TITLE = enT('shell.quiet.completedTitle')
const ENDED_TITLE = enT('shell.quiet.endedTitle')
const WAITING_TITLE = enT('shell.quiet.waitingTitle')

ensureHappyDom()
const e = React.createElement
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

interface CapturedNotification {
  title: string
  options: NotificationOptions
  onclick: ((event: Event) => void) | null
}

const conv = (partial: Partial<ConversationSummary> & { id: number }): ConversationSummary =>
  makeConversation({
    title: `会话 ${partial.id}`,
    model: 'zhipu/glm-4.6',
    completionSeq: 1,
    createdAt: partial.id * 1000,
    updatedAt: partial.id * 1000,
    ...partial,
  })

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
const IDLE_BADGE_DOC = { byConversation: {} as Record<string, unknown> }
const DEFAULT_DOCS = { [BADGE_DOC_KEY]: IDLE_BADGE_DOC }
const accentBadgeDoc = (conversationId: number): Record<string, unknown> => ({
  byConversation: { [String(conversationId)]: { count: 1, tone: 'accent', footerText: '1 运行中' } },
})

const TERMINAL_SCREEN_SPEC: ScreenSpec = {
  id: 'workspace',
  label: { en: 'Terminals', 'zh-CN': '终端' },
  workspaceTabs: {
    keyParams: ['id'],
    requiredKeyParams: ['id'],
    itemStatus: { doc: 'summary', itemsField: 'terminals', keyParam: 'id' },
  },
}
const TERMINAL_CONTRIB: PluginUiContribution = {
  pluginId: 'builtin:terminal',
  surface: 'screen',
  spec: TERMINAL_SCREEN_SPEC,
}
const TERMINAL_DOC_KEY = 'builtin:terminal/summary'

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
  rerender: (options: HarnessOptions) => Promise<void>
  unmount: () => void
  store: () => HelmxExternalStore
}

function Probe(): React.ReactNode {
  useQuietNotifier()
  return e('div', null, 'probe')
}

async function mountHarness(options: HarnessOptions): Promise<Harness> {
  const buildStore = (next: HarnessOptions): HelmxExternalStore =>
    makeTestStore({
      authenticated: next.authenticated ?? true,
      quietNotifyEnabled: next.quietNotifyEnabled ?? true,
      sseConnected: next.sseConnected ?? true,
      locale: next.locale ?? 'en',
      conversations: next.conversations,
      pluginDocs: next.pluginDocs ?? DEFAULT_DOCS,
      uiContributions: next.uiContributions ?? [PANEL_CONTRIBUTION],
    })
  let currentStore = buildStore(options)
  const renderTree = () => e(HelmxExternalStoreContext.Provider, { value: currentStore }, e(Probe))
  const mounted = await mountDomRoot(renderTree())
  return {
    rerender: async (next: HarnessOptions) => {
      const prev = currentStore
      currentStore = buildStore(next)
      await mounted.rerender(renderTree())
      prev.dispose()
    },
    unmount: () => {
      mounted.unmount()
      currentStore.dispose()
    },
    store: () => currentStore,
  }
}

const primaryTargetOf = (store: HelmxExternalStore): ResolvedTarget => store.getPrimaryTarget()

interface QuietEnv {
  notifications: CapturedNotification[]
  setFocused: (focused: boolean) => void
  mount: (options: HarnessOptions) => Promise<Harness>
}

async function withQuietEnv(
  opts: { focused?: boolean; settleMs?: number; blockedSettleMs?: number },
  fn: (env: QuietEnv) => Promise<void>,
): Promise<void> {
  const origHasFocus = document.hasFocus
  let focused = opts.focused ?? false
  document.hasFocus = () => focused

  const notifications: CapturedNotification[] = []
  class FakeNotification {
    static permission: NotificationPermission = 'granted'
    onclick: ((event: Event) => void) | null = null
    constructor(public title: string, public options: NotificationOptions) {
      notifications.push(this)
    }
  }
  ;(globalThis as Record<string, unknown>).Notification = FakeNotification

  const origSettle = quietNotifyTimings.settleMs
  const origBlocked = quietNotifyTimings.blockedSettleMs
  quietNotifyTimings.settleMs = opts.settleMs ?? 5
  quietNotifyTimings.blockedSettleMs = opts.blockedSettleMs ?? opts.settleMs ?? 3

  const mountedHarnesses: Harness[] = []
  try {
    await fn({
      notifications,
      setFocused: (next) => { focused = next },
      mount: async (hOpts) => {
        const h = await mountHarness(hOpts)
        mountedHarnesses.push(h)
        return h
      },
    })
  } finally {
    for (const h of mountedHarnesses) {
      try { h.unmount() } catch { /* already unmounted */ }
    }
    quietNotifyTimings.settleMs = origSettle
    quietNotifyTimings.blockedSettleMs = origBlocked
    delete (globalThis as Record<string, unknown>).Notification
    document.hasFocus = origHasFocus
  }
}

test('主回合忙碌 → 完成：防抖满窗投递一次（tag=helmx-conv-5），点击聚焦并跳转根会话', async () => {
  const focusedSpy: boolean[] = []
  const origFocus = window.focus
  window.focus = () => focusedSpy.push(true)
  try {
    await withQuietEnv({ settleMs: 5, blockedSettleMs: 3 }, async ({ notifications, mount }) => {
      const h = await mount({ conversations: [conv({ id: 5, title: '修复构建失败', status: 'working' })] })
      await h.rerender({ conversations: [conv({ id: 5, title: '修复构建失败', status: 'done', updatedAt: 9_000 })] })
      await waitForCondition(() => notifications.length === 1)
      assert.equal(notifications[0]!.title, COMPLETED_TITLE)
      assert.equal(notifications[0]!.options.body, '#5 修复构建失败')
      assert.equal(notifications[0]!.options.tag, 'helmx-conv-5')
      notifications[0]!.onclick?.({} as Event)
      assert.deepEqual(focusedSpy, [true])
      assert.deepEqual(primaryTargetOf(h.store()), { kind: 'conversation', conversationId: 5 })
    })
  } finally {
    window.focus = origFocus
  }
})

test('多根树并行隔离：树 A 仍在 working / 后台跑，树 B 结束后按时独立通知且 tag 互不覆盖', async () => {
  await withQuietEnv({ settleMs: 5, blockedSettleMs: 3 }, async ({ notifications, mount }) => {
    const h = await mount({
      conversations: [
        conv({ id: 1, title: '长任务 A', status: 'working' }),
        conv({ id: 2, title: '短任务 B', status: 'working' }),
        conv({ id: 3, title: '后台任务 C', status: 'idle' }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: accentBadgeDoc(3) },
    })
    await h.rerender({
      conversations: [
        conv({ id: 1, title: '长任务 A', status: 'working', updatedAt: 2_000 }),
        conv({ id: 2, title: '短任务 B', status: 'done', updatedAt: 3_000 }),
        conv({ id: 3, title: '后台任务 C', status: 'idle' }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: accentBadgeDoc(3) },
    })
    await waitForCondition(() => notifications.length === 1)
    assert.ok(notifications[0]!.title === COMPLETED_TITLE && notifications[0]!.options.body === '#2 短任务 B')
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-2')

    await h.rerender({
      conversations: [
        conv({ id: 1, title: '长任务 A', status: 'error', updatedAt: 5_000 }),
        conv({ id: 2, title: '短任务 B', status: 'done', updatedAt: 3_000 }),
        conv({ id: 3, title: '后台任务 C', status: 'idle' }),
      ],
      pluginDocs: { [BADGE_DOC_KEY]: accentBadgeDoc(3) },
    })
    await waitForCondition(() => notifications.length === 2)
    assert.ok(notifications[1]!.title === ENDED_TITLE && notifications[1]!.options.body === '#1 长任务 A · Has failures')
    assert.equal(notifications[1]!.options.tag, 'helmx-conv-1')

    await h.rerender({
      conversations: [
        conv({ id: 1, title: '长任务 A', status: 'error', updatedAt: 5_000 }),
        conv({ id: 2, title: '短任务 B', status: 'done', updatedAt: 3_000 }),
        conv({ id: 3, title: '后台任务 C', status: 'idle', updatedAt: 7_000 }),
      ],
    })
    await waitForCondition(() => notifications.length === 3)
    assert.equal(notifications[2]!.options.tag, 'helmx-conv-3')
  })
})

test('后台在途结束（父会话全程 idle，accent 角标归零）同样投递', async () => {
  await withQuietEnv({ settleMs: 5, blockedSettleMs: 3 }, async ({ notifications, mount }) => {
    const h = await mount({
      conversations: [conv({ id: 7, title: '大规模重构' })],
      pluginDocs: { [BADGE_DOC_KEY]: accentBadgeDoc(7) },
    })
    await h.rerender({ conversations: [conv({ id: 7, title: '大规模重构' })] })
    await waitForCondition(() => notifications.length === 1)
    assert.ok(notifications[0]!.title === COMPLETED_TITLE && notifications[0]!.options.body === '#7 大规模重构')
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-7')
  })
})

test('防抖窗口内同树活动恢复即取消；再次安静重新计窗投递', async () => {
  await withQuietEnv({ settleMs: 15, blockedSettleMs: 8 }, async ({ notifications, mount }) => {
    const h = await mount({ conversations: [conv({ id: 5, status: 'working' })] })
    await h.rerender({ conversations: [conv({ id: 5, status: 'idle' })] })
    await h.rerender({ conversations: [conv({ id: 5, status: 'working', updatedAt: 2_000 })] })
    await sleep(22)
    assert.equal(notifications.length, 0)
    await h.rerender({ conversations: [conv({ id: 5, status: 'done', updatedAt: 3_000 })] })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-5')
  })
})

test('同树多阶段收尾：子代理唤醒父会话取消防抖并保留早期失败参与者，最终报「已结束 · 有失败」', async () => {
  await withQuietEnv({ settleMs: 15, blockedSettleMs: 8 }, async ({ notifications, mount }) => {
    const h = await mount({
      conversations: [
        conv({ id: 5, title: '主控会话', status: 'idle' }),
        conv({ id: 12, parentConversationId: 5, title: '子代理甲', status: 'working' }),
      ],
    })
    await h.rerender({
      conversations: [
        conv({ id: 5, title: '主控会话', status: 'idle', updatedAt: 1_000 }),
        conv({ id: 12, parentConversationId: 5, title: '子代理甲', status: 'error', updatedAt: 2_000 }),
      ],
    })
    await h.rerender({
      conversations: [
        conv({ id: 5, title: '主控会话', status: 'working', updatedAt: 3_000 }),
        conv({ id: 12, parentConversationId: 5, title: '子代理甲', status: 'error', updatedAt: 2_000 }),
      ],
    })
    await h.rerender({
      conversations: [
        conv({ id: 5, title: '主控会话', status: 'done', updatedAt: 4_000 }),
        conv({ id: 12, parentConversationId: 5, title: '子代理甲', status: 'error', updatedAt: 2_000 }),
      ],
    })
    await waitForCondition(() => notifications.length === 1)
    assert.ok(notifications[0]!.title === ENDED_TITLE && notifications[0]!.options.body === '#5 主控会话 · Has failures')
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-5')
  })
})

test('派生子会话归并：子会话活动不污染正文、不抢跳转，通知只列根会话', async () => {
  await withQuietEnv({ settleMs: 5, blockedSettleMs: 3 }, async ({ notifications, mount }) => {
    const h = await mount({
      conversations: [
        conv({ id: 5, title: '大规模重构', updatedAt: 100 }),
        conv({ id: 12, title: '子代理 12', parentConversationId: 5, status: 'working', updatedAt: 900 }),
        conv({ id: 13, title: '子代理 13', parentConversationId: 5, status: 'working', updatedAt: 800 }),
      ],
    })
    await h.rerender({
      conversations: [
        conv({ id: 5, title: '大规模重构', updatedAt: 100 }),
        conv({ id: 12, title: '子代理 12', parentConversationId: 5, status: 'done', updatedAt: 900 }),
        conv({ id: 13, title: '子代理 13', parentConversationId: 5, status: 'done', updatedAt: 800 }),
      ],
    })
    await waitForCondition(() => notifications.length === 1)
    assert.ok(notifications[0]!.title === COMPLETED_TITLE && notifications[0]!.options.body === '#5 大规模重构')
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-5')
    notifications[0]!.onclick?.({} as Event)
    assert.deepEqual(primaryTargetOf(h.store()), { kind: 'conversation', conversationId: 5 })
  })
})

test('新进入 blocked：经 blockedSettleMs 投递「等待你的处理」（tag=helmx-conv-3）并跳转该会话', async () => {
  await withQuietEnv({ settleMs: 40, blockedSettleMs: 5 }, async ({ notifications, mount }) => {
    const h = await mount({ conversations: [conv({ id: 3, title: '部署检查', status: 'working' })] })
    await h.rerender({
      conversations: [conv({ id: 3, title: '部署检查', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 2,
        updatedAt: 5_000 })],
    })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications[0]!.title, WAITING_TITLE)
    assert.equal(notifications[0]!.options.body, 'Pending input/approvals: #3 部署检查')
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-3')
    notifications[0]!.onclick?.({} as Event)
    assert.deepEqual(primaryTargetOf(h.store()), { kind: 'conversation', conversationId: 3 })
  })
})

test('同树仍有并行后台任务且 badge doc 未知时，子会话 blocked 仍经 blockedSettleMs 立即弹出「等待你的处理」', async () => {
  await withQuietEnv({ settleMs: 50, blockedSettleMs: 5 }, async ({ notifications, mount }) => {
    const h = await mount({
      conversations: [
        conv({ id: 5, title: '多代理工作流', status: 'working' }),
        conv({ id: 51, parentConversationId: 5, title: '子代理 51', status: 'working' }),
      ],
      pluginDocs: {},
    })
    await h.rerender({
      conversations: [
        conv({ id: 5, title: '多代理工作流', status: 'working', updatedAt: 1_000 }),
        conv({ id: 51, parentConversationId: 5, title: '子代理 51', status: 'blocked', pendingAskCount: 1,
          stateChangeSeq: 2, updatedAt: 5_000 }),
      ],
      pluginDocs: {},
    })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications[0]!.title, WAITING_TITLE)
    assert.equal(notifications[0]!.options.body, 'Pending input/approvals: #5 多代理工作流')
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-5')
    notifications[0]!.onclick?.({} as Event)
    assert.deepEqual(primaryTargetOf(h.store()), { kind: 'conversation', conversationId: 51 })
  })
})

test('同树完成防抖窗口内新出现 blocked：取消完成计时改发「等待你的处理」；跨树互相独立', async () => {
  await withQuietEnv({ settleMs: 20, blockedSettleMs: 6 }, async ({ notifications, mount }) => {
    const h = await mount({
      conversations: [
        conv({ id: 1, title: '独立任务一', status: 'working' }),
        conv({ id: 5, title: '树五', status: 'working' }),
        conv({ id: 51, parentConversationId: 5, title: '树五子代理', status: 'idle' }),
      ],
    })
    await h.rerender({
      conversations: [
        conv({ id: 1, title: '独立任务一', status: 'done', updatedAt: 9_000 }),
        conv({ id: 5, title: '树五', status: 'done', updatedAt: 8_000 }),
        conv({ id: 51, parentConversationId: 5, title: '树五子代理', status: 'idle' }),
      ],
    })
    await h.rerender({
      conversations: [
        conv({ id: 1, title: '独立任务一', status: 'done', updatedAt: 9_000 }),
        conv({ id: 5, title: '树五', status: 'done', updatedAt: 8_000 }),
        conv({ id: 51, parentConversationId: 5, title: '树五子代理', status: 'blocked', pendingAskCount: 1,
          stateChangeSeq: 2, updatedAt: 10_000 }),
      ],
    })
    await waitForCondition(() => notifications.length === 2)
    const conv5 = notifications.find((n) => n.options.tag === 'helmx-conv-5')!
    const conv1 = notifications.find((n) => n.options.tag === 'helmx-conv-1')!
    assert.ok(conv5.title === WAITING_TITLE && conv5.options.body === 'Pending input/approvals: #5 树五')
    assert.ok(conv1.title === COMPLETED_TITLE && conv1.options.body === '#1 独立任务一')
  })
})

test('blocked 水位防重与推进：同水位不重复；推进再提醒；前台已处理切后台不滞后补弹', async () => {
  await withQuietEnv({ focused: true, settleMs: 20, blockedSettleMs: 6 },
    async ({ notifications, setFocused, mount }) => {
    const h = await mount({ conversations: [conv({ id: 4, title: '审批会话', status: 'working', stateChangeSeq: 1 })] })
    await h.rerender({ conversations: [conv({ id: 4, title: '审批会话', status: 'blocked', pendingAskCount: 1,
      stateChangeSeq: 2 })] })
    await sleep(15)
    assert.equal(notifications.length, 0)

    setFocused(false)
    await h.rerender({ conversations: [conv({ id: 4, title: '审批会话', status: 'blocked', pendingAskCount: 1,
      stateChangeSeq: 2, updatedAt: 9_000 })] })
    await sleep(15)
    assert.equal(notifications.length, 0)

    await h.rerender({ conversations: [conv({ id: 4, title: '审批会话', status: 'blocked', pendingAskCount: 2,
      stateChangeSeq: 3, updatedAt: 10_000 })] })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications[0]!.title, WAITING_TITLE)

    await h.rerender({ conversations: [conv({ id: 4, title: '审批会话', status: 'blocked', pendingAskCount: 2,
      stateChangeSeq: 3, updatedAt: 11_000 })] })
    await sleep(15)
    assert.equal(notifications.length, 1)
  })
})

test('blocked 基线与短时撤销：打开页面/重新开启时已 blocked 不误报；短于防抖撤销不误报', async () => {
  await withQuietEnv({ settleMs: 20, blockedSettleMs: 8 }, async ({ notifications, mount }) => {
    const h1 = await mount({ conversations: [conv({ id: 1, title: '历史待审批', status: 'blocked', pendingAskCount: 1,
      stateChangeSeq: 3 })] })
    await sleep(18)
    assert.equal(notifications.length, 0)
    h1.unmount()

    const h2 = await mount({
      quietNotifyEnabled: false,
      conversations: [conv({ id: 2, title: '关闭前已阻塞', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 4 })],
    })
    await h2.rerender({
      quietNotifyEnabled: true,
      conversations: [conv({ id: 2, title: '关闭前已阻塞', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 4 })],
    })
    await sleep(18)
    assert.equal(notifications.length, 0)
    h2.unmount()

    const h3 = await mount({ conversations: [conv({ id: 3, title: '瞬时阻塞', status: 'idle', stateChangeSeq: 1 })] })
    await h3.rerender({ conversations: [conv({ id: 3, title: '瞬时阻塞', status: 'blocked', pendingAskCount: 1,
      stateChangeSeq: 2 })] })
    await h3.rerender({ conversations: [conv({ id: 3, title: '瞬时阻塞', status: 'idle', pendingAskCount: 0,
      stateChangeSeq: 3 })] })
    await sleep(18)
    assert.equal(notifications.length, 0)
  })
})

test('blocked 结算后清空完成累计：直接取消不误报完成；人类回答再 working → done 正常发完成通知', async () => {
  await withQuietEnv({ settleMs: 10, blockedSettleMs: 5 }, async ({ notifications, mount }) => {
    const h = await mount({ conversations: [conv({ id: 8, title: '人工审批任务', status: 'working', stateChangeSeq: 1 })] })
    await h.rerender({ conversations: [conv({ id: 8, title: '人工审批任务', status: 'blocked', pendingAskCount: 1,
      stateChangeSeq: 2 })] })
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications[0]!.title, WAITING_TITLE)

    await h.rerender({ conversations: [conv({ id: 8, title: '人工审批任务', status: 'idle', pendingAskCount: 0,
      stateChangeSeq: 3 })] })
    await sleep(18)
    assert.equal(notifications.length, 1)

    await h.rerender({ conversations: [conv({ id: 8, title: '人工审批任务', status: 'working', stateChangeSeq: 4 })] })
    await h.rerender({ conversations: [conv({ id: 8, title: '人工审批任务', status: 'done', stateChangeSeq: 5,
      updatedAt: 9_000 })] })
    await waitForCondition(() => notifications.length === 2)
    assert.ok(notifications[1]!.title === COMPLETED_TITLE && notifications[1]!.options.tag === 'helmx-conv-8')
  })
})

test('badge doc 未加载时保持未知：不弹假「已完成」；ensure 加载后在途 accent 阻止完成通知，归零后才结算', async () => {
  await withQuietEnv({ settleMs: 6, blockedSettleMs: 5 }, async ({ notifications, mount }) => {
    const h = await mount({ conversations: [conv({ id: 5, title: '后台任务', status: 'working' })], pluginDocs: {} })
    await h.rerender({ conversations: [conv({ id: 5, title: '后台任务', status: 'done', updatedAt: 2_000 })],
      pluginDocs: {} })
    await sleep(15)
    assert.equal(notifications.length, 0)

    await h.rerender({
      conversations: [conv({ id: 5, title: '后台任务', status: 'done', updatedAt: 2_000 })],
      pluginDocs: { [BADGE_DOC_KEY]: accentBadgeDoc(5) },
    })
    await sleep(15)
    assert.equal(notifications.length, 0)

    await h.rerender({ conversations: [conv({ id: 5, title: '后台任务', status: 'done', updatedAt: 3_000 })] })
    await waitForCondition(() => notifications.length === 1)
    assert.ok(notifications[0]!.title === COMPLETED_TITLE && notifications[0]!.options.body === '#5 后台任务')
  })
})

test('SSE 断流时完成防抖到期不按陈旧状态投递；重连后按最新事实结算一次', async () => {
  await withQuietEnv({ settleMs: 10, blockedSettleMs: 6 }, async ({ notifications, mount }) => {
    const h = await mount({ conversations: [conv({ id: 5, status: 'working' })] })
    await h.rerender({ conversations: [conv({ id: 5, status: 'done', updatedAt: 2_000 })] })
    await h.rerender({ conversations: [conv({ id: 5, status: 'done', updatedAt: 2_000 })], sseConnected: false })
    await sleep(18)
    assert.equal(notifications.length, 0)
    await h.rerender({ conversations: [conv({ id: 5, status: 'done', updatedAt: 2_000 })], sseConnected: true })
    await waitForCondition(() => notifications.length === 1)
    await sleep(16)
    assert.equal(notifications.length, 1)
  })
})

test('blocked 断流挂起：到期时断流不投递，重连仍 blocked 补发一次，重连已解决则不误报等待', async () => {
  await withQuietEnv({ settleMs: 15, blockedSettleMs: 8 }, async ({ notifications, mount }) => {
    const hold = await mount({ conversations: [conv({ id: 9, title: '断流待审批', status: 'working', stateChangeSeq: 1 })] })
    await hold.rerender({ conversations: [conv({ id: 9, title: '断流待审批', status: 'blocked', pendingAskCount: 1,
      stateChangeSeq: 2 })] })
    await hold.rerender({ conversations: [conv({ id: 9, title: '断流待审批', status: 'blocked', pendingAskCount: 1,
      stateChangeSeq: 2 })], sseConnected: false })
    await sleep(18)
    assert.equal(notifications.length, 0)

    await hold.rerender({ conversations: [conv({ id: 9, title: '断流待审批', status: 'blocked', pendingAskCount: 1,
      stateChangeSeq: 2 })], sseConnected: true })
    await waitForCondition(() => notifications.length === 1)
    assert.ok(notifications[0]!.title === WAITING_TITLE && notifications[0]!.options.tag === 'helmx-conv-9')
    await sleep(20)
    assert.equal(notifications.length, 1)
    hold.unmount()

    const resolved = await mount({ conversations: [conv({ id: 10, title: '断流期间已解决', status: 'working',
      stateChangeSeq: 1 })] })
    await resolved.rerender({ conversations: [conv({ id: 10, title: '断流期间已解决', status: 'blocked', pendingAskCount: 1,
      stateChangeSeq: 2 })] })
    await resolved.rerender({ conversations: [conv({ id: 10, title: '断流期间已解决', status: 'blocked', pendingAskCount: 1,
      stateChangeSeq: 2 })], sseConnected: false })
    await sleep(18)
    await resolved.rerender({ conversations: [conv({ id: 10, title: '断流期间已解决', status: 'done', pendingAskCount: 0,
      stateChangeSeq: 3, updatedAt: 9_000 })], sseConnected: true })
    await waitForCondition(() => notifications.length === 2)
    assert.ok(notifications[1]!.title === COMPLETED_TITLE && notifications[1]!.options.tag === 'helmx-conv-10')
  })
})

test('断流挂起期间同树活动恢复：丢弃待结算、周期继续，下次停机完整结算', async () => {
  await withQuietEnv({ settleMs: 12, blockedSettleMs: 6 }, async ({ notifications, mount }) => {
    const h = await mount({ conversations: [conv({ id: 1, title: '主任务', status: 'working' })] })
    await h.rerender({ conversations: [conv({ id: 1, title: '主任务', status: 'done', updatedAt: 1_000 })] })
    await h.rerender({ conversations: [conv({ id: 1, title: '主任务', status: 'done', updatedAt: 1_000 })],
      sseConnected: false })
    await sleep(20)
    assert.equal(notifications.length, 0)

    await h.rerender({
      conversations: [
        conv({ id: 1, title: '主任务', status: 'done', updatedAt: 1_000 }),
        conv({ id: 12, parentConversationId: 1, title: '子代理', status: 'working', updatedAt: 5_000 }),
      ],
      sseConnected: true,
    })
    await sleep(20)
    assert.equal(notifications.length, 0)
    await h.rerender({
      conversations: [
        conv({ id: 1, title: '主任务', status: 'done', updatedAt: 1_000 }),
        conv({ id: 12, parentConversationId: 1, title: '子代理', status: 'error', updatedAt: 6_000 }),
      ],
      sseConnected: true,
    })
    await waitForCondition(() => notifications.length === 1)
    assert.ok(notifications[0]!.title === ENDED_TITLE && notifications[0]!.options.body === '#1 主任务 · Has failures')
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-1')
  })
})

test('页面聚焦（用户正看着页面）不投递', async () => {
  await withQuietEnv({ focused: true, settleMs: 6, blockedSettleMs: 5 }, async ({ notifications, mount }) => {
    const h = await mount({ conversations: [conv({ id: 5, status: 'working' })] })
    await h.rerender({ conversations: [conv({ id: 5, status: 'idle' })] })
    await sleep(15)
    assert.equal(notifications.length, 0)
  })
})

test('偏好关闭、打开页面即安静、偏好中途关闭放弃周期：均不投递', async () => {
  await withQuietEnv({ settleMs: 6, blockedSettleMs: 5 }, async ({ notifications, mount }) => {
    const h1 = await mount({ quietNotifyEnabled: false, conversations: [conv({ id: 5, status: 'working' })] })
    await h1.rerender({ quietNotifyEnabled: false, conversations: [conv({ id: 5, status: 'idle' })] })
    await sleep(15)
    assert.equal(notifications.length, 0)
    h1.unmount()

    const h2 = await mount({ conversations: [conv({ id: 6, status: 'idle' })] })
    await sleep(15)
    assert.equal(notifications.length, 0)
    h2.unmount()

    const h3 = await mount({ conversations: [conv({ id: 7, title: '被放弃的任务', status: 'working' })] })
    await h3.rerender({ quietNotifyEnabled: false,
      conversations: [conv({ id: 7, title: '被放弃的任务', status: 'working' })] })
    await h3.rerender({ quietNotifyEnabled: false,
      conversations: [conv({ id: 7, title: '被放弃的任务', status: 'done', updatedAt: 2_000 })] })
    await h3.rerender({ quietNotifyEnabled: true,
      conversations: [conv({ id: 7, title: '被放弃的任务', status: 'done', updatedAt: 2_000 })] })
    await sleep(15)
    assert.equal(notifications.length, 0)
  })
})

test('卸载清理：防抖窗口内卸载不投递', async () => {
  await withQuietEnv({ settleMs: 10, blockedSettleMs: 6 }, async ({ notifications, mount }) => {
    const h = await mount({ conversations: [conv({ id: 5, status: 'working' })] })
    await h.rerender({ conversations: [conv({ id: 5, status: 'idle' })] })
    h.unmount()
    await sleep(18)
    assert.equal(notifications.length, 0)
  })
})

test('插件热重载清空已加载 badge doc 时重新保持未知，直到新 doc 到达再结算', async () => {
  await withQuietEnv({ settleMs: 6, blockedSettleMs: 5 }, async ({ notifications, mount }) => {
    const h = await mount({
      conversations: [conv({ id: 7, title: '插件重载期间', status: 'idle' })],
      pluginDocs: { [BADGE_DOC_KEY]: accentBadgeDoc(7) },
    })
    await h.rerender({ conversations: [conv({ id: 7, title: '插件重载期间', status: 'idle' })], pluginDocs: {} })
    await sleep(15)
    assert.equal(notifications.length, 0)

    await h.rerender({ conversations: [conv({ id: 7, title: '插件重载期间', status: 'idle', updatedAt: 2_000 })] })
    await waitForCondition(() => notifications.length === 1)
    assert.ok(notifications[0]!.title === COMPLETED_TITLE && notifications[0]!.options.body === '#7 插件重载期间')
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-7')
  })
})

test('SW 激活时 completion 与 blocked 通知透传目标会话 url（/#/c/<id>）并可经点击消息跳转', async () => {
  const origSwDesc = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
  const shown: Array<{
    title: string; options: NotificationOptions & { badge?: string; data?: { url?: string; clickId?: string } } }> = []
  const listeners = new Set<(event: MessageEvent) => void>()
  const fakeReg = {
    active: { state: 'activated' } as ServiceWorker,
    showNotification: async (title: string, options: NotificationOptions = {}) => {
      shown.push({ title,
        options: options as NotificationOptions & { badge?: string; data?: { url?: string; clickId?: string } } })
    },
  } as unknown as ServiceWorkerRegistration
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    writable: true,
    value: {
      register: async () => fakeReg,
      addEventListener: (type: string,
        fn: (event: MessageEvent) => void) => { if (type === 'message') listeners.add(fn) },
      removeEventListener: (type: string,
        fn: (event: MessageEvent) => void) => { if (type === 'message') listeners.delete(fn) },
    },
  })

  try {
    await withQuietEnv({ settleMs: 5, blockedSettleMs: 3 }, async ({ mount }) => {
      await registerBrowserNotificationServiceWorker()
      const h = await mount({
        conversations: [
          conv({ id: 5, title: '主任务', status: 'working', stateChangeSeq: 1 }),
          conv({ id: 51, parentConversationId: 5, title: '子会话', status: 'working', stateChangeSeq: 1 }),
        ],
      })
      await h.rerender({
        conversations: [
          conv({ id: 5, title: '主任务', status: 'working', stateChangeSeq: 1 }),
          conv({ id: 51, parentConversationId: 5, title: '子会话', status: 'blocked', pendingAskCount: 1,
            stateChangeSeq: 2, updatedAt: 2_000 }),
        ],
      })
      await waitForCondition(() => shown.length === 1)
      assert.ok(shown[0]!.options.icon === '/icon-192.png' && shown[0]!.options.badge === '/notification-badge-96.png')
      assert.equal(shown[0]!.options.data?.url, '/#/c/51')
      for (const fn of listeners) fn({ data: { type: 'helmx:notification-click', url: '/#/c/51',
        clickId: shown[0]!.options.data?.clickId } } as MessageEvent)
      assert.deepEqual(primaryTargetOf(h.store()), { kind: 'conversation', conversationId: 51 })

      await h.rerender({
        conversations: [
          conv({ id: 5, title: '主任务', status: 'done', stateChangeSeq: 3, updatedAt: 4_000 }),
          conv({ id: 51, parentConversationId: 5, title: '子会话', status: 'done', pendingAskCount: 0, stateChangeSeq: 3,
            updatedAt: 3_000 }),
        ],
      })
      await waitForCondition(() => shown.length === 2)
      assert.equal(shown[1]!.options.data?.url, '/#/c/5')
      for (const fn of listeners) fn({ data: { type: 'helmx:notification-click', url: '/#/c/5',
        clickId: shown[1]!.options.data?.clickId } } as MessageEvent)
      assert.deepEqual(primaryTargetOf(h.store()), { kind: 'conversation', conversationId: 5 })
    })
  } finally {
    browserNotificationClient.reset()
    if (origSwDesc !== undefined) Object.defineProperty(navigator, 'serviceWorker', origSwDesc)
    else delete (navigator as unknown as Record<string, unknown>).serviceWorker
  }
})

test('通知文案纯函数：composeTree* 直接走 shell.quiet.* i18n 词条，零英文二次解析', () => {
  const okConv = conv({ id: 5, title: '修复构建失败', status: 'done' })
  const errConv = conv({ id: 1, title: '父会话', status: 'error' })

  assert.deepEqual(
    composeTreeCompletionNotification({ rootId: 5, accumulatedConversationIds: new Set([5]), conversations: [okConv],
      t: enT }),
    { title: 'Helmx conversation completed', body: '#5 修复构建失败', primaryConversationId: 5 },
  )
  assert.deepEqual(
    composeTreeCompletionNotification({ rootId: 5, accumulatedConversationIds: new Set([5]), conversations: [okConv],
      t: zhT }),
    { title: 'Helmx 会话已完成', body: '#5 修复构建失败', primaryConversationId: 5 },
  )
  assert.deepEqual(
    composeTreeCompletionNotification({ rootId: 1, accumulatedConversationIds: new Set([1]), conversations: [errConv],
      t: zhT }),
    { title: 'Helmx 会话已结束', body: '#1 父会话 · 有失败', primaryConversationId: 1 },
  )
  assert.deepEqual(
    composeTreeCompletionNotification({ rootId: 99, accumulatedConversationIds: new Set([99]), conversations: [],
      t: zhT }),
    { title: 'Helmx 会话已完成', body: '会话已结束', primaryConversationId: null },
  )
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
  await withQuietEnv({ settleMs: 5, blockedSettleMs: 3 }, async ({ notifications, mount }) => {
    const h = await mount({ locale: 'zh-CN', conversations: [conv({ id: 5, title: '修复构建失败', status: 'working' })] })
    await h.rerender({ locale: 'zh-CN',
      conversations: [conv({ id: 5, title: '修复构建失败', status: 'done', updatedAt: 9_000 })] })
    await waitForCondition(() => notifications.length === 1)
    assert.ok(notifications[0]!.title === 'Helmx 会话已完成' && notifications[0]!.options.body === '#5 修复构建失败')

    await h.rerender({ locale: 'zh-CN',
      conversations: [conv({ id: 6, title: '迁移脚本', status: 'working', updatedAt: 11_000 })] })
    await h.rerender({ locale: 'zh-CN',
      conversations: [conv({ id: 6, title: '迁移脚本', status: 'error', updatedAt: 12_000 })] })
    await waitForCondition(() => notifications.length === 2)
    assert.ok(notifications[1]!.title === 'Helmx 会话已结束' && notifications[1]!.options.body === '#6 迁移脚本 · 有失败')

    await h.rerender({
      locale: 'zh-CN',
      conversations: [
        conv({ id: 6, title: '迁移脚本', status: 'idle', updatedAt: 12_000 }),
        conv({ id: 7, title: '部署审批', status: 'blocked', pendingAskCount: 1, stateChangeSeq: 2, updatedAt: 13_000 }),
      ],
    })
    await waitForCondition(() => notifications.length === 3)
    assert.ok(notifications[2]!.title === 'Helmx 等待你的处理' && notifications[2]!.options.body === '待处理输入/审批：#7 部署审批')
  })
})

test('通知投递无陈旧闭包：活动开始后切换语言，防抖到期的投递用切换后的 locale', async () => {
  await withQuietEnv({ settleMs: 5, blockedSettleMs: 3 }, async ({ notifications, mount }) => {
    const h = await mount({ locale: 'en', conversations: [conv({ id: 8, title: '长任务', status: 'working' })] })
    await h.rerender({ locale: 'zh-CN',
      conversations: [conv({ id: 8, title: '长任务', status: 'done', updatedAt: 20_000 })] })
    await waitForCondition(() => notifications.length === 1)
    assert.ok(notifications[0]!.title === 'Helmx 会话已完成' && notifications[0]!.options.body === '#8 长任务')
  })
})

test('声明式屏条目后台通知：首载存量基线不误报；后续 blocked/done/failed 按 locale 投递并点击直达目标 Screen', async () => {
  await withQuietEnv({ settleMs: 5, blockedSettleMs: 3 }, async ({ notifications, mount }) => {
    const uiContributions = [PANEL_CONTRIBUTION, TERMINAL_CONTRIB]
    const renderTerms = (terminals: unknown[], locale: HelmxLocale = 'zh-CN') => ({
      locale,
      conversations: [],
      uiContributions,
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC, [TERMINAL_DOC_KEY]: { terminals } },
    })

    const h = await mount(
      renderTerms([
        { id: 't-old', title: '存量终端', statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } },
        { id: 't-new', title: 'claude-dev', statusTone: 'working', statusLabel: { en: 'Working', 'zh-CN': '工作中' } },
      ]),
    )
    await sleep(20)
    assert.equal(notifications.length, 0)

    await h.rerender(
      renderTerms([
        { id: 't-old', title: '存量终端', statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } },
        { id: 't-new', title: 'claude-dev', statusTone: 'blocked',
          statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } },
      ]),
    )
    await waitForCondition(() => notifications.length === 1)
    assert.ok(notifications[0]!.title === '终端 等待你的处理' && notifications[0]!.options.body === 'claude-dev · 待确认')
    assert.equal(notifications[0]!.options.tag, 'helmx-screen-builtin:terminal-workspace-t-new')
    notifications[0]!.onclick?.(new Event('click'))
    assert.deepEqual(primaryTargetOf(h.store()),
      { kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace', params: { id: 't-new' } })

    await h.rerender(
      renderTerms([
        { id: 't-old', title: '存量终端', statusTone: 'blocked' },
        { id: 't-new', title: 'claude-dev', statusTone: 'failed', statusLabel: { en: 'Exited', 'zh-CN': '已退出' } },
      ]),
    )
    await waitForCondition(() => notifications.length === 2)
    assert.ok(notifications[1]!.title === '终端 发生异常' && notifications[1]!.options.body === 'claude-dev · 已退出')

    await h.rerender(
      renderTerms([{ id: 't-new', title: 'claude-dev', statusTone: 'done',
        statusLabel: { en: 'Done', 'zh-CN': '已完成' } }], 'en'),
    )
    await waitForCondition(() => notifications.length === 3)
    assert.ok(notifications[2]!.title === 'Terminals completed' &&
      notifications[2]!.options.body === 'claude-dev · Done')
  })
})

test('声明式屏条目后台通知：前台已处理不滞后补弹，SSE 断流挂起后重连复核，插件停用即时取消', async () => {
  await withQuietEnv({ focused: true, settleMs: 5, blockedSettleMs: 3 },
    async ({ notifications, setFocused, mount }) => {
    const uiContributions = [PANEL_CONTRIBUTION, TERMINAL_CONTRIB]
    const termState = (statusTone: string, sseConnected = true): HarnessOptions => ({
      locale: 'zh-CN',
      sseConnected,
      conversations: [],
      uiContributions,
      pluginDocs: { [BADGE_DOC_KEY]: IDLE_BADGE_DOC,
        [TERMINAL_DOC_KEY]: { terminals: [{ id: 't1', title: 'build', statusTone }] } },
    })

    const h = await mount(termState('working'))
    await h.rerender(termState('done'))
    await sleep(20)
    setFocused(false)
    await sleep(20)
    assert.equal(notifications.length, 0)

    await h.rerender(termState('working'))
    await h.rerender(termState('blocked', false))
    await sleep(20)
    assert.equal(notifications.length, 0)

    await h.rerender(termState('blocked', true))
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications[0]!.title, '终端 等待你的处理')

    await h.rerender(termState('done'))
    await h.rerender({ locale: 'zh-CN', conversations: [], uiContributions: [PANEL_CONTRIBUTION] })
    await sleep(20)
    assert.equal(notifications.length, 1)
  })
})
