/**
 * useQuietNotifier 真实 React 装配测试：多根树并行隔离、badge doc 未知门控、同树多阶段收尾、
 * blocked 独立立即通道、SSE 断流挂起、双语 locale、SW 点击跳转与声明式多文档屏条目通知。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import type { ConversationSummary, HelmxLocale, PluginUiContribution, ScreenSpec, WorkbenchPanelSpec } from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { ensureHappyDom, mountDomRoot, waitForCondition } from './helpers/dom-harness.js'
import { deferred, makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import { jsonOk, withFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { applyEventFrame, applySnapshot } from '../src/lib/live-state.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { HelmxExternalStoreContext } from './helpers/store.js'
import { browserNotificationClient, registerBrowserNotificationServiceWorker } from '../src/lib/browser-notification.js'
import { useQuietNotifier, quietNotifyTimings } from '../src/shell/use-quiet-notifier.js'
import { composeTreeBlockedNotification, composeTreeCompletionNotification } from '../src/shell/quiet-notify-model.js'

const enT = createWebTranslator('en')
const zhT = createWebTranslator('zh-CN')
const [COMPLETED, ENDED, WAITING] = [enT('shell.quiet.completedTitle'), enT('shell.quiet.endedTitle'), enT('shell.quiet.waitingTitle')]

ensureHappyDom()
const e = React.createElement
const sleep = (ms: number) => React.act(() => new Promise<void>((r) => setTimeout(r, ms)))

interface CapturedNotification { title: string; options: NotificationOptions; onclick: ((event: Event) => void) | null }

const conv = (id: number, status: ConversationSummary['status'] = 'idle', partial: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation({ id, title: `会话 ${id}`, model: 'zhipu/glm-4.6', status, completionSeq: 1, createdAt: id * 1000, updatedAt: id * 1000, ...partial })

const PANEL_CONTRIB: PluginUiContribution = {
  pluginId: 'builtin:workflow', surface: 'workbench.panel',
  spec: { id: 'tasks', label: '工作流与子代理', badge: { doc: 'run-badges', byConversationField: 'byConversation' } } satisfies WorkbenchPanelSpec,
}
const BADGE_KEY = 'builtin:workflow/run-badges'
const IDLE_BADGE = { byConversation: {} as Record<string, unknown> }
const DEFAULT_DOCS = { [BADGE_KEY]: IDLE_BADGE }
const accentBadge = (id: number) => ({ [BADGE_KEY]: { byConversation: { [String(id)]: { count: 1, tone: 'accent', footerText: '1 运行中' } } } })

const TERMINAL_CONTRIB: PluginUiContribution = {
  pluginId: 'builtin:terminal', surface: 'screen',
  spec: { id: 'workspace', label: { en: 'Terminals', 'zh-CN': '终端' }, workspaceTabs: { keyParams: ['id'], requiredKeyParams: ['id'], itemStatus: { doc: 'summary', itemsField: 'terminals', keyParam: 'id' } } } satisfies ScreenSpec,
}
const TERM_KEY = 'builtin:terminal/summary'

interface HarnessOpts {
  authenticated?: boolean; quietNotifyEnabled?: boolean; sseConnected?: boolean; locale?: HelmxLocale
  conversations: ConversationSummary[]; pluginDocs?: Record<string, unknown>; uiContributions?: PluginUiContribution[]
}

const Probe = () => { useQuietNotifier(); return e('div', null, 'probe') }

async function mountHarness(options: HarnessOpts) {
  const buildStore = (next: HarnessOpts): HelmxExternalStore => makeTestStore({
    authenticated: next.authenticated ?? true, quietNotifyEnabled: next.quietNotifyEnabled ?? true,
    sseConnected: next.sseConnected ?? true, locale: next.locale ?? 'en', conversations: next.conversations,
    pluginDocs: next.pluginDocs ?? DEFAULT_DOCS, uiContributions: next.uiContributions ?? [PANEL_CONTRIB],
  })
  let store = buildStore(options)
  const tree = () => e(HelmxExternalStoreContext.Provider, { value: store }, e(Probe))
  const mounted = await mountDomRoot(tree())
  const rerender = async (next: HarnessOpts) => { const prev = store; store = buildStore(next); await mounted.rerender(tree()); prev.dispose() }
  return {
    rerender,
    set: (conversations: ConversationSummary[], extra: Omit<HarnessOpts, 'conversations'> = {}) => rerender({ conversations, ...extra }),
    unmount: () => { mounted.unmount(); store.dispose() },
    store: () => store,
  }
}

async function withQuietEnv(
  opts: { focused?: boolean; settleMs?: number; blockedSettleMs?: number },
  fn: (env: { notifications: CapturedNotification[]; setFocused: (f: boolean) => void; mount: (o: HarnessOpts) => Promise<Awaited<ReturnType<typeof mountHarness>>> }) => Promise<void>,
): Promise<void> {
  const origHasFocus = document.hasFocus
  let focused = opts.focused ?? false
  document.hasFocus = () => focused
  const notifications: CapturedNotification[] = []
  class FakeNotification {
    static permission: NotificationPermission = 'granted'
    onclick: ((event: Event) => void) | null = null
    constructor(public title: string, public options: NotificationOptions) { notifications.push(this) }
  }
  ;(globalThis as Record<string, unknown>).Notification = FakeNotification
  const orig = { settle: quietNotifyTimings.settleMs, blocked: quietNotifyTimings.blockedSettleMs }
  quietNotifyTimings.settleMs = opts.settleMs ?? 5
  quietNotifyTimings.blockedSettleMs = opts.blockedSettleMs ?? opts.settleMs ?? 3
  const mounted: Array<Awaited<ReturnType<typeof mountHarness>>> = []
  try {
    await fn({ notifications, setFocused: (n) => { focused = n }, mount: async (o) => { const h = await mountHarness(o); mounted.push(h); return h } })
  } finally {
    for (const h of mounted) { try { h.unmount() } catch { /* noop */ } }
    quietNotifyTimings.settleMs = orig.settle; quietNotifyTimings.blockedSettleMs = orig.blocked
    delete (globalThis as Record<string, unknown>).Notification
    document.hasFocus = origHasFocus
  }
}

test('主回合完成点击跳转、多根树并行隔离、纯后台周期与子代理归并', async () => {
  const focusedSpy: boolean[] = []
  const origFocus = window.focus
  window.focus = () => focusedSpy.push(true)
  try {
    await withQuietEnv({ settleMs: 5, blockedSettleMs: 3 }, async ({ notifications, mount }) => {
      const h1 = await mount({ conversations: [conv(5, 'working', { title: '修复构建失败' })] })
      await h1.set([conv(5, 'done', { title: '修复构建失败', updatedAt: 9_000 })])
      await waitForCondition(() => notifications.length === 1)
      assert.ok(notifications[0]!.title === COMPLETED && notifications[0]!.options.body === '#5 修复构建失败' && notifications[0]!.options.tag === 'helmx-conv-5')
      notifications[0]!.onclick?.({} as Event)
      assert.deepEqual(focusedSpy, [true])
      assert.deepEqual(h1.store().getPrimaryTarget(), { kind: 'conversation', conversationId: 5 })
      h1.unmount()

      const cA = (s: ConversationSummary['status'], u = 1000) => conv(1, s, { title: '长任务 A', updatedAt: u })
      const cB = (s: ConversationSummary['status'], u = 2000) => conv(2, s, { title: '短任务 B', updatedAt: u })
      const cC = (u = 3000) => conv(3, 'idle', { title: '后台任务 C', updatedAt: u })
      const h2 = await mount({ conversations: [cA('working'), cB('working'), cC()], pluginDocs: accentBadge(3) })
      await h2.set([cA('working', 2_000), cB('done', 3_000), cC()], { pluginDocs: accentBadge(3) })
      await waitForCondition(() => notifications.length === 2)
      assert.ok(notifications[1]!.title === COMPLETED && notifications[1]!.options.body === '#2 短任务 B' && notifications[1]!.options.tag === 'helmx-conv-2')
      await h2.set([cA('error', 5_000), cB('done', 3_000), cC()], { pluginDocs: accentBadge(3) })
      await waitForCondition(() => notifications.length === 3)
      assert.ok(notifications[2]!.title === ENDED && notifications[2]!.options.body === '#1 长任务 A · Has failures' && notifications[2]!.options.tag === 'helmx-conv-1')
      await h2.set([cA('error', 5_000), cB('done', 3_000), cC(7_000)])
      await waitForCondition(() => notifications.length === 4)
      assert.equal(notifications[3]!.options.tag, 'helmx-conv-3')
      h2.unmount()

      const h3 = await mount({ conversations: [conv(7, 'idle', { title: '大规模重构' })], pluginDocs: accentBadge(7) })
      await h3.set([conv(7, 'idle', { title: '大规模重构' })])
      await waitForCondition(() => notifications.length === 5)
      assert.ok(notifications[4]!.title === COMPLETED && notifications[4]!.options.body === '#7 大规模重构' && notifications[4]!.options.tag === 'helmx-conv-7')
      h3.unmount()

      const h4 = await mount({ conversations: [conv(5, 'idle', { title: '大规模重构', updatedAt: 100 }), conv(12, 'working', { title: '子代理 12', parentConversationId: 5, updatedAt: 900 }), conv(13, 'working', { title: '子代理 13', parentConversationId: 5, updatedAt: 800 })] })
      await h4.set([conv(5, 'idle', { title: '大规模重构', updatedAt: 100 }), conv(12, 'done', { title: '子代理 12', parentConversationId: 5, updatedAt: 900 }), conv(13, 'done', { title: '子代理 13', parentConversationId: 5, updatedAt: 800 })])
      await waitForCondition(() => notifications.length === 6)
      assert.ok(notifications[5]!.title === COMPLETED && notifications[5]!.options.body === '#5 大规模重构' && notifications[5]!.options.tag === 'helmx-conv-5')
      notifications[5]!.onclick?.({} as Event)
      assert.deepEqual(h4.store().getPrimaryTarget(), { kind: 'conversation', conversationId: 5 })
    })
  } finally { window.focus = origFocus }
})

test('同树防抖取消与多阶段收尾保留早期失败参与者', async () => {
  await withQuietEnv({ settleMs: 15, blockedSettleMs: 8 }, async ({ notifications, mount }) => {
    const h1 = await mount({ conversations: [conv(5, 'working')] })
    await h1.set([conv(5, 'idle')])
    await h1.set([conv(5, 'working', { updatedAt: 2_000 })])
    await sleep(22); assert.equal(notifications.length, 0)
    await h1.set([conv(5, 'done', { updatedAt: 3_000 })])
    await waitForCondition(() => notifications.length === 1)
    assert.equal(notifications[0]!.options.tag, 'helmx-conv-5')
    h1.unmount()

    const c5 = (s: ConversationSummary['status'], u: number) => conv(5, s, { title: '主控会话', updatedAt: u })
    const c12 = (s: ConversationSummary['status'], u: number) => conv(12, s, { parentConversationId: 5, title: '子代理甲', updatedAt: u })
    const h2 = await mount({ conversations: [c5('idle', 1000), c12('working', 1000)] })
    await h2.set([c5('idle', 1_000), c12('error', 2_000)])
    await h2.set([c5('working', 3_000), c12('error', 2_000)])
    await h2.set([c5('done', 4_000), c12('error', 2_000)])
    await waitForCondition(() => notifications.length === 2)
    assert.ok(notifications[1]!.title === ENDED && notifications[1]!.options.body === '#5 主控会话 · Has failures' && notifications[1]!.options.tag === 'helmx-conv-5')
  })
})

test('blocked 独立通道：立即通知、未知 badge 下子会话阻塞、完成窗口内转阻塞、水位防重、基线/瞬时过滤与结算清累计', async () => {
  await withQuietEnv({ settleMs: 40, blockedSettleMs: 5 }, async ({ notifications, mount }) => {
    const h1 = await mount({ conversations: [conv(3, 'working', { title: '部署检查' })] })
    await h1.set([conv(3, 'blocked', { title: '部署检查', pendingAskCount: 1, stateChangeSeq: 2, updatedAt: 5_000 })])
    await waitForCondition(() => notifications.length === 1)
    assert.ok(notifications[0]!.title === WAITING && notifications[0]!.options.body === 'Pending input/approvals: #3 部署检查' && notifications[0]!.options.tag === 'helmx-conv-3')
    notifications[0]!.onclick?.({} as Event)
    assert.deepEqual(h1.store().getPrimaryTarget(), { kind: 'conversation', conversationId: 3 })
    h1.unmount()

    const h2 = await mount({ conversations: [conv(5, 'working', { title: '多代理工作流' }), conv(51, 'working', { parentConversationId: 5, title: '子代理 51' })], pluginDocs: {} })
    await h2.set([conv(5, 'working', { title: '多代理工作流', updatedAt: 1_000 }), conv(51, 'blocked', { parentConversationId: 5, title: '子代理 51', pendingAskCount: 1, stateChangeSeq: 2, updatedAt: 5_000 })], { pluginDocs: {} })
    await waitForCondition(() => notifications.length === 2)
    assert.ok(notifications[1]!.title === WAITING && notifications[1]!.options.body === 'Pending input/approvals: #5 多代理工作流' && notifications[1]!.options.tag === 'helmx-conv-5')
    notifications[1]!.onclick?.({} as Event)
    assert.deepEqual(h2.store().getPrimaryTarget(), { kind: 'conversation', conversationId: 51 })
  })

  await withQuietEnv({ settleMs: 20, blockedSettleMs: 6 }, async ({ notifications, mount }) => {
    const h = await mount({ conversations: [conv(1, 'working', { title: '独立任务一' }), conv(5, 'working', { title: '树五' }), conv(51, 'idle', { parentConversationId: 5, title: '树五子代理' })] })
    await h.set([conv(1, 'done', { title: '独立任务一', updatedAt: 9_000 }), conv(5, 'done', { title: '树五', updatedAt: 8_000 }), conv(51, 'idle', { parentConversationId: 5, title: '树五子代理' })])
    await h.set([conv(1, 'done', { title: '独立任务一', updatedAt: 9_000 }), conv(5, 'done', { title: '树五', updatedAt: 8_000 }), conv(51, 'blocked', { parentConversationId: 5, title: '树五子代理', pendingAskCount: 1, stateChangeSeq: 2, updatedAt: 10_000 })])
    await waitForCondition(() => notifications.length === 2)
    const [n5, n1] = [notifications.find((n) => n.options.tag === 'helmx-conv-5')!, notifications.find((n) => n.options.tag === 'helmx-conv-1')!]
    assert.ok(n5.title === WAITING && n5.options.body === 'Pending input/approvals: #5 树五' && n1.title === COMPLETED && n1.options.body === '#1 独立任务一')
  })

  await withQuietEnv({ focused: true, settleMs: 20, blockedSettleMs: 6 }, async ({ notifications, setFocused, mount }) => {
    const h = await mount({ conversations: [conv(4, 'working', { title: '审批会话', stateChangeSeq: 1 })] })
    await h.set([conv(4, 'blocked', { title: '审批会话', pendingAskCount: 1, stateChangeSeq: 2 })])
    await sleep(15); assert.equal(notifications.length, 0)
    setFocused(false)
    await h.set([conv(4, 'blocked', { title: '审批会话', pendingAskCount: 1, stateChangeSeq: 2, updatedAt: 9_000 })])
    await sleep(15); assert.equal(notifications.length, 0)
    await h.set([conv(4, 'blocked', { title: '审批会话', pendingAskCount: 2, stateChangeSeq: 3, updatedAt: 10_000 })])
    await waitForCondition(() => notifications.length === 1); assert.equal(notifications[0]!.title, WAITING)
    await h.set([conv(4, 'blocked', { title: '审批会话', pendingAskCount: 2, stateChangeSeq: 3, updatedAt: 11_000 })])
    await sleep(15); assert.equal(notifications.length, 1)
  })

  await withQuietEnv({ settleMs: 10, blockedSettleMs: 6 }, async ({ notifications, mount }) => {
    const h1 = await mount({ conversations: [conv(1, 'blocked', { title: '历史待审批', pendingAskCount: 1, stateChangeSeq: 3 })] })
    await sleep(16); assert.equal(notifications.length, 0); h1.unmount()

    const h2 = await mount({ quietNotifyEnabled: false, conversations: [conv(2, 'blocked', { title: '关闭前已阻塞', pendingAskCount: 1, stateChangeSeq: 4 })] })
    await h2.set([conv(2, 'blocked', { title: '关闭前已阻塞', pendingAskCount: 1, stateChangeSeq: 4 })], { quietNotifyEnabled: true })
    await sleep(16); assert.equal(notifications.length, 0); h2.unmount()

    const h3 = await mount({ conversations: [conv(3, 'idle', { title: '瞬时阻塞', stateChangeSeq: 1 })] })
    await h3.set([conv(3, 'blocked', { title: '瞬时阻塞', pendingAskCount: 1, stateChangeSeq: 2 })])
    await h3.set([conv(3, 'idle', { title: '瞬时阻塞', pendingAskCount: 0, stateChangeSeq: 3 })])
    await sleep(16); assert.equal(notifications.length, 0); h3.unmount()

    const h4 = await mount({ conversations: [conv(8, 'working', { title: '人工审批任务', stateChangeSeq: 1 })] })
    await h4.set([conv(8, 'blocked', { title: '人工审批任务', pendingAskCount: 1, stateChangeSeq: 2 })])
    await waitForCondition(() => notifications.length === 1); assert.equal(notifications[0]!.title, WAITING)
    await h4.set([conv(8, 'idle', { title: '人工审批任务', pendingAskCount: 0, stateChangeSeq: 3 })])
    await sleep(18); assert.equal(notifications.length, 1)
    await h4.set([conv(8, 'working', { title: '人工审批任务', stateChangeSeq: 4 })])
    await h4.set([conv(8, 'done', { title: '人工审批任务', stateChangeSeq: 5, updatedAt: 9_000 })])
    await waitForCondition(() => notifications.length === 2)
    assert.ok(notifications[1]!.title === COMPLETED && notifications[1]!.options.tag === 'helmx-conv-8')
  })
})

test('badge doc 未知门控与热重载、SSE 断流挂起重连、静默门控与卸载清理', async () => {
  await withQuietEnv({ settleMs: 6, blockedSettleMs: 5 }, async ({ notifications, mount }) => {
    const h1 = await mount({ conversations: [conv(5, 'working', { title: '后台任务' })], pluginDocs: {} })
    await h1.set([conv(5, 'done', { title: '后台任务', updatedAt: 2_000 })], { pluginDocs: {} })
    await sleep(15); assert.equal(notifications.length, 0)
    await h1.set([conv(5, 'done', { title: '后台任务', updatedAt: 2_000 })], { pluginDocs: accentBadge(5) })
    await sleep(15); assert.equal(notifications.length, 0)
    await h1.set([conv(5, 'done', { title: '后台任务', updatedAt: 3_000 })])
    await waitForCondition(() => notifications.length === 1)
    assert.ok(notifications[0]!.title === COMPLETED && notifications[0]!.options.body === '#5 后台任务')
    h1.unmount()

    const h2 = await mount({ conversations: [conv(7, 'idle', { title: '插件重载期间' })], pluginDocs: accentBadge(7) })
    await h2.set([conv(7, 'idle', { title: '插件重载期间' })], { pluginDocs: {} })
    await sleep(15); assert.equal(notifications.length, 1)
    await h2.set([conv(7, 'idle', { title: '插件重载期间', updatedAt: 2_000 })])
    await waitForCondition(() => notifications.length === 2)
    assert.ok(notifications[1]!.title === COMPLETED && notifications[1]!.options.body === '#7 插件重载期间' && notifications[1]!.options.tag === 'helmx-conv-7')
  })

  await withQuietEnv({ settleMs: 10, blockedSettleMs: 6 }, async ({ notifications, mount }) => {
    const h1 = await mount({ conversations: [conv(5, 'working')] })
    await h1.set([conv(5, 'done', { updatedAt: 2_000 })])
    await h1.set([conv(5, 'done', { updatedAt: 2_000 })], { sseConnected: false })
    await sleep(18); assert.equal(notifications.length, 0)
    await h1.set([conv(5, 'done', { updatedAt: 2_000 })], { sseConnected: true })
    await waitForCondition(() => notifications.length === 1)
    await sleep(16); assert.equal(notifications.length, 1); h1.unmount()

    const hold = await mount({ conversations: [conv(9, 'working', { title: '断流待审批', stateChangeSeq: 1 })] })
    const b9 = conv(9, 'blocked', { title: '断流待审批', pendingAskCount: 1, stateChangeSeq: 2 })
    await hold.set([b9]); await hold.set([b9], { sseConnected: false })
    await sleep(16); assert.equal(notifications.length, 1)
    await hold.set([b9], { sseConnected: true })
    await waitForCondition(() => notifications.length === 2)
    assert.ok(notifications[1]!.title === WAITING && notifications[1]!.options.tag === 'helmx-conv-9')
    await sleep(16); assert.equal(notifications.length, 2); hold.unmount()

    const res = await mount({ conversations: [conv(10, 'working', { title: '断流期间已解决', stateChangeSeq: 1 })] })
    const b10 = conv(10, 'blocked', { title: '断流期间已解决', pendingAskCount: 1, stateChangeSeq: 2 })
    await res.set([b10]); await res.set([b10], { sseConnected: false }); await sleep(16)
    await res.set([conv(10, 'done', { title: '断流期间已解决', pendingAskCount: 0, stateChangeSeq: 3, updatedAt: 9_000 })], { sseConnected: true })
    await waitForCondition(() => notifications.length === 3)
    assert.ok(notifications[2]!.title === COMPLETED && notifications[2]!.options.tag === 'helmx-conv-10'); res.unmount()

    const res2 = await mount({ conversations: [conv(1, 'working', { title: '主任务' })] })
    const d1 = conv(1, 'done', { title: '主任务', updatedAt: 1_000 })
    await res2.set([d1]); await res2.set([d1], { sseConnected: false }); await sleep(18); assert.equal(notifications.length, 3)
    await res2.set([d1, conv(12, 'working', { parentConversationId: 1, title: '子代理', updatedAt: 5_000 })], { sseConnected: true })
    await sleep(18); assert.equal(notifications.length, 3)
    await res2.set([d1, conv(12, 'error', { parentConversationId: 1, title: '子代理', updatedAt: 6_000 })], { sseConnected: true })
    await waitForCondition(() => notifications.length === 4)
    assert.ok(notifications[3]!.title === ENDED && notifications[3]!.options.body === '#1 主任务 · Has failures' && notifications[3]!.options.tag === 'helmx-conv-1')
  })

  await withQuietEnv({ focused: true, settleMs: 6, blockedSettleMs: 5 }, async ({ notifications, mount }) => {
    const h = await mount({ conversations: [conv(5, 'working')] })
    await h.set([conv(5, 'idle')]); await sleep(15); assert.equal(notifications.length, 0)
  })
  await withQuietEnv({ settleMs: 8, blockedSettleMs: 5 }, async ({ notifications, mount }) => {
    const h1 = await mount({ quietNotifyEnabled: false, conversations: [conv(5, 'working')] })
    await h1.set([conv(5, 'idle')], { quietNotifyEnabled: false }); h1.unmount()
    const h2 = await mount({ conversations: [conv(6, 'idle')] }); await sleep(14); h2.unmount()
    const h3 = await mount({ conversations: [conv(7, 'working', { title: '被放弃的任务' })] })
    await h3.set([conv(7, 'working', { title: '被放弃的任务' })], { quietNotifyEnabled: false })
    await h3.set([conv(7, 'done', { title: '被放弃的任务', updatedAt: 2_000 })], { quietNotifyEnabled: false })
    await h3.set([conv(7, 'done', { title: '被放弃的任务', updatedAt: 2_000 })], { quietNotifyEnabled: true })
    await sleep(14); h3.unmount()
    const h4 = await mount({ conversations: [conv(5, 'working')] })
    await h4.set([conv(5, 'idle')]); h4.unmount(); await sleep(16)
    assert.equal(notifications.length, 0)
  })
})

test('SW 激活态 URL 透传与点击跳转、双语 i18n 文案与无陈旧闭包', async () => {
  const okConv = conv(5, 'done', { title: '修复构建失败' })
  const errConv = conv(1, 'error', { title: '父会话' })
  assert.deepEqual(composeTreeCompletionNotification({ rootId: 5, accumulatedConversationIds: new Set([5]), conversations: [okConv], t: enT }), { title: 'Helmx conversation completed', body: '#5 修复构建失败', primaryConversationId: 5 })
  assert.deepEqual(composeTreeCompletionNotification({ rootId: 5, accumulatedConversationIds: new Set([5]), conversations: [okConv], t: zhT }), { title: 'Helmx 会话已完成', body: '#5 修复构建失败', primaryConversationId: 5 })
  assert.deepEqual(composeTreeCompletionNotification({ rootId: 1, accumulatedConversationIds: new Set([1]), conversations: [errConv], t: zhT }), { title: 'Helmx 会话已结束', body: '#1 父会话 · 有失败', primaryConversationId: 1 })
  assert.deepEqual(composeTreeCompletionNotification({ rootId: 99, accumulatedConversationIds: new Set([99]), conversations: [], t: zhT }), { title: 'Helmx 会话已完成', body: '会话已结束', primaryConversationId: null })
  assert.deepEqual(
    composeTreeBlockedNotification({
      rootId: 1, blockedConversationIds: new Set([1, 2, 3, 4]), accumulatedConversationIds: new Set([1, 9]),
      conversations: [...[1, 2, 3, 4].map((id) => conv(id, 'blocked', { title: `任务${id}`, pendingAskCount: 1, updatedAt: 10_000 - id })), conv(9, 'error', { title: '失败子任务' })],
      t: zhT,
    }),
    { title: 'Helmx 等待你的处理', body: '待处理输入/审批：#1 任务1 · #2 任务2 · #3 任务3 · 等 4 个待处理 · 有失败', primaryConversationId: 1 },
  )

  const origSwDesc = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
  const shown: Array<{ title: string; options: NotificationOptions & { badge?: string; data?: { url?: string; clickId?: string } } }> = []
  const listeners = new Set<(event: MessageEvent) => void>()
  const fakeReg = { active: { state: 'activated' } as ServiceWorker, showNotification: async (title: string, options: NotificationOptions = {}) => { shown.push({ title, options: options as (typeof shown)[number]['options'] }) } } as unknown as ServiceWorkerRegistration
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true, writable: true,
    value: { register: async () => fakeReg, addEventListener: (t: string, f: (e: MessageEvent) => void) => { if (t === 'message') listeners.add(f) }, removeEventListener: (t: string, f: (e: MessageEvent) => void) => { if (t === 'message') listeners.delete(f) } },
  })
  try {
    await withQuietEnv({ settleMs: 5, blockedSettleMs: 3 }, async ({ mount }) => {
      await registerBrowserNotificationServiceWorker()
      const h = await mount({ conversations: [conv(5, 'working', { title: '主任务', stateChangeSeq: 1 }), conv(51, 'working', { parentConversationId: 5, title: '子会话', stateChangeSeq: 1 })] })
      await h.set([conv(5, 'working', { title: '主任务', stateChangeSeq: 1 }), conv(51, 'blocked', { parentConversationId: 5, title: '子会话', pendingAskCount: 1, stateChangeSeq: 2, updatedAt: 2_000 })])
      await waitForCondition(() => shown.length === 1)
      assert.ok(shown[0]!.options.icon === '/icon-192.png' && shown[0]!.options.badge === '/notification-badge-96.png' && shown[0]!.options.data?.url === '/#/c/51')
      for (const fn of listeners) fn({ data: { type: 'helmx:notification-click', url: '/#/c/51', clickId: shown[0]!.options.data?.clickId } } as MessageEvent)
      assert.deepEqual(h.store().getPrimaryTarget(), { kind: 'conversation', conversationId: 51 })

      await h.set([conv(5, 'done', { title: '主任务', stateChangeSeq: 3, updatedAt: 4_000 }), conv(51, 'done', { parentConversationId: 5, title: '子会话', pendingAskCount: 0, stateChangeSeq: 3, updatedAt: 3_000 })])
      await waitForCondition(() => shown.length === 2)
      assert.equal(shown[1]!.options.data?.url, '/#/c/5')
      for (const fn of listeners) fn({ data: { type: 'helmx:notification-click', url: '/#/c/5', clickId: shown[1]!.options.data?.clickId } } as MessageEvent)
      assert.deepEqual(h.store().getPrimaryTarget(), { kind: 'conversation', conversationId: 5 })
    })
  } finally {
    browserNotificationClient.reset()
    if (origSwDesc !== undefined) Object.defineProperty(navigator, 'serviceWorker', origSwDesc)
    else delete (navigator as unknown as Record<string, unknown>).serviceWorker
  }

  await withQuietEnv({ settleMs: 5, blockedSettleMs: 3 }, async ({ notifications, mount }) => {
    const h = await mount({ locale: 'zh-CN', conversations: [conv(5, 'working', { title: '修复构建失败' })] })
    await h.set([conv(5, 'done', { title: '修复构建失败', updatedAt: 9_000 })], { locale: 'zh-CN' })
    await waitForCondition(() => notifications.length === 1)
    assert.ok(notifications[0]!.title === 'Helmx 会话已完成' && notifications[0]!.options.body === '#5 修复构建失败')

    await h.set([conv(6, 'working', { title: '迁移脚本', updatedAt: 11_000 })], { locale: 'zh-CN' })
    await h.set([conv(6, 'error', { title: '迁移脚本', updatedAt: 12_000 })], { locale: 'zh-CN' })
    await waitForCondition(() => notifications.length === 2)
    assert.ok(notifications[1]!.title === 'Helmx 会话已结束' && notifications[1]!.options.body === '#6 迁移脚本 · 有失败')

    await h.set([conv(6, 'idle', { title: '迁移脚本', updatedAt: 12_000 }), conv(7, 'blocked', { title: '部署审批', pendingAskCount: 1, stateChangeSeq: 2, updatedAt: 13_000 })], { locale: 'zh-CN' })
    await waitForCondition(() => notifications.length === 3)
    assert.ok(notifications[2]!.title === 'Helmx 等待你的处理' && notifications[2]!.options.body === '待处理输入/审批：#7 部署审批')
    h.unmount()

    const hSw = await mount({ locale: 'en', conversations: [conv(8, 'working', { title: '长任务' })] })
    await hSw.set([conv(8, 'done', { title: '长任务', updatedAt: 20_000 })], { locale: 'zh-CN' })
    await waitForCondition(() => notifications.length === 4)
    assert.ok(notifications[3]!.title === 'Helmx 会话已完成' && notifications[3]!.options.body === '#8 长任务')
  })
})

test('声明式屏条目后台通知：首载基线、blocked/failed/done 按 locale 投递点击直达、前台静默、断流挂起与插件停用取消', async () => {
  const uiContributions = [PANEL_CONTRIB, TERMINAL_CONTRIB]
  const terms = (terminals: unknown[], locale: HelmxLocale = 'zh-CN', sseConnected = true): HarnessOpts => ({
    locale, sseConnected, conversations: [], uiContributions, pluginDocs: { [BADGE_KEY]: IDLE_BADGE, [TERM_KEY]: { terminals } },
  })
  const oldT = { id: 't-old', title: '存量终端', statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } }

  await withQuietEnv({ settleMs: 5, blockedSettleMs: 3 }, async ({ notifications, mount }) => {
    const h = await mount(terms([oldT, { id: 't-new', title: 'claude-dev', statusTone: 'working', statusLabel: { en: 'Working', 'zh-CN': '工作中' } }]))
    await sleep(20); assert.equal(notifications.length, 0)

    await h.rerender(terms([oldT, { id: 't-new', title: 'claude-dev', statusTone: 'blocked', statusLabel: { en: 'Needs Attention', 'zh-CN': '待确认' } }]))
    await waitForCondition(() => notifications.length === 1)
    assert.ok(notifications[0]!.title === '终端 等待你的处理' && notifications[0]!.options.body === 'claude-dev · 待确认' && notifications[0]!.options.tag === 'helmx-screen-builtin:terminal-workspace-t-new')
    notifications[0]!.onclick?.(new Event('click'))
    assert.deepEqual(h.store().getPrimaryTarget(), { kind: 'screen', pluginId: 'builtin:terminal', screenId: 'workspace', params: { id: 't-new' } })

    await h.rerender(terms([{ id: 't-old', title: '存量终端', statusTone: 'blocked' }, { id: 't-new', title: 'claude-dev', statusTone: 'failed', statusLabel: { en: 'Exited', 'zh-CN': '已退出' } }]))
    await waitForCondition(() => notifications.length === 2)
    assert.ok(notifications[1]!.title === '终端 发生异常' && notifications[1]!.options.body === 'claude-dev · 已退出')

    await h.rerender(terms([{ id: 't-new', title: 'claude-dev', statusTone: 'done', statusLabel: { en: 'Done', 'zh-CN': '已完成' } }], 'en'))
    await waitForCondition(() => notifications.length === 3)
    assert.ok(notifications[2]!.title === 'Terminals completed' && notifications[2]!.options.body === 'claude-dev · Done')
  })

  await withQuietEnv({ focused: true, settleMs: 5, blockedSettleMs: 3 }, async ({ notifications, setFocused, mount }) => {
    const tState = (statusTone: string, sseConnected = true) => terms([{ id: 't1', title: 'build', statusTone }], 'zh-CN', sseConnected)
    const h = await mount(tState('working'))
    await h.rerender(tState('done')); await sleep(20); setFocused(false); await sleep(20); assert.equal(notifications.length, 0)
    await h.rerender(tState('working')); await h.rerender(tState('blocked', false)); await sleep(20); assert.equal(notifications.length, 0)
    await h.rerender(tState('blocked', true)); await waitForCondition(() => notifications.length === 1); assert.equal(notifications[0]!.title, '终端 等待你的处理')
    await h.rerender(tState('done')); await h.rerender({ locale: 'zh-CN', conversations: [], uiContributions: [PANEL_CONTRIB] })
    await sleep(20); assert.equal(notifications.length, 1)
  })
})

test('a cold tree can start and finish a notification cycle through workbench doc events', async () => {
  await withQuietEnv({}, async ({ notifications, mount }) => {
    const bootId = 'quiet-badge-sparse'
    const pluginId = PANEL_CONTRIB.pluginId
    const cold = conv(7, 'idle', { title: 'Background job' })
    await withFetchJson([{
      match: '/api/conversations', respond: (call: RecordedFetchCall) => {
        assert.equal(new URLSearchParams(call.search).get('conversationIds'), '[7]')
        return { conversations: [cold], watermark: { bootId, seq: 2 } }
      },
    }], async stub => {
      const { store: getStore } = await mount({ conversations: [] })
      const store = getStore()
      await React.act(async () => {
        store.sseCursor = { bootId, seq: 1 }
        store.updateLive(live => applySnapshot(live, { bootId, seq: 1, conversationCoverage: 'sparse',
          conversations: [], pendingAsks: [], plugins: [makePlugin({ id: pluginId })],
          ui: [{ ...PANEL_CONTRIB, spec: { id: 'tasks', label: 'Workflows', scope: { conversationIds: [7] },
            badge: { doc: 'run-badges', byConversationField: 'byConversation' } } satisfies WorkbenchPanelSpec }],
          pluginDocs: [{ pluginId, name: 'run-badges', value: IDLE_BADGE }],
        }))
      })
      const publish = (value: unknown) => React.act(async () => store.updateLive(live => applyEventFrame(live, {
        seq: live.seq + 1, event: { type: 'plugin.doc.updated', doc: { pluginId, name: 'run-badges', value } },
      })))
      await publish(accentBadge(7)[BADGE_KEY])
      await waitForCondition(() => store.requestActions.conversationSummaries.getConversationSummaryState(7)?.summary !== undefined)
      assert.equal(notifications.length, 0)
      await publish(IDLE_BADGE)
      await waitForCondition(() => notifications.length === 1)
      assert.deepEqual(notifications.map(n => [n.title, n.options.body, n.options.tag]), [[COMPLETED, '#7 Background job', 'helmx-conv-7']])
      assert.equal(stub.calls.length, 1)
      assert.equal(store.getConversationWorkingSet().length, 0)
    })
  })
})

test('sparse reconnect settles only after reading the omitted participants and preserves quiet suppression', async () => {
  await withQuietEnv({ settleMs: 8 }, async ({ notifications, mount }) => {
    const bootId = 'quiet-sparse'
    const root = conv(1, 'idle', { title: 'Public tree' })
    const child = conv(2, 'working', { parentConversationId: 1 })
    const quiet = conv(3, 'working', { quiet: true })
    const removed = conv(4, 'working')
    const settled = [root, { ...child, status: 'done' }, { ...quiet, status: 'idle' }]
    const requested = deferred<void>()
    const reply = deferred<Response>()
    await withFetchJson([{
      method: 'GET', match: '/api/conversations', respond: (call: RecordedFetchCall) => {
        const query = new URLSearchParams(call.search)
        assert.equal(query.get('withWatermark'), 'true')
        assert.deepEqual(JSON.parse(query.get('conversationIds')!).sort(), [1, 2, 3, 4])
        requested.resolve()
        return reply.promise
      },
    }], async stub => {
      const harness = await mount({ conversations: [root, child, quiet, removed] })
      const store = harness.store()
      await React.act(async () => {
        store.setSseConnected(false)
        store.setSseConnectionMeta({ ssePhase: 'reconnecting' })
      })
      const live = store.getLiveState()
      await React.act(async () => {
        store.updateLive(previous => applySnapshot(previous, { bootId, seq: 3, conversationCoverage: 'sparse',
          conversations: [], pendingAsks: [], plugins: live.plugins, ui: live.uiContributions,
          pluginDocs: [{ pluginId: 'builtin:workflow', name: 'run-badges', value: IDLE_BADGE }] }))
        store.sseCursor = { bootId, seq: 3 }
        store.setSseConnectionMeta({ ssePhase: 'connected' })
        store.setSseConnected(true)
      })
      await requested.promise
      await sleep(12)
      assert.equal(notifications.length, 0)
      await React.act(async () => reply.resolve(jsonOk({ conversations: settled, watermark: { bootId, seq: 3 } })))
      await waitForCondition(() => notifications.length === 1)
      assert.deepEqual(notifications.map(n => [n.title, n.options.body, n.options.tag]), [[COMPLETED, '#1 Public tree', 'helmx-conv-1']])
      assert.equal(stub.calls.length, 1)
      assert.equal(store.getConversationWorkingSet().length, 0)
    })
  })
})

test('an internal run may publish before settling, only publicly delivered replies notify the browser', async () => {
  await withQuietEnv({}, async ({ notifications, mount }) => {
    const quiet = (id: number, status: ConversationSummary['status']) => ({ ...conv(id, status), quiet: true as const })
    const h = await mount({ conversations: [quiet(1, 'working'), conv(3, 'working', { unread: true }), quiet(2, 'working')] })
    await h.set([quiet(1, 'idle'), conv(3, 'done', { unread: true, quietCompletion: true }), conv(2, 'done')])
    await waitForCondition(() => notifications.some(n => n.options.tag === 'helmx-conv-2'))
    assert.deepEqual(notifications.map(n => [n.title, n.options.tag]), [[COMPLETED, 'helmx-conv-2']])
  })
})
