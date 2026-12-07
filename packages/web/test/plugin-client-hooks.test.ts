/**
 * @helmx/plugin-client 标准共享 hooks 测试（真实 React SSR 渲染 + HelmxExternalStore）：
 * - useConversations：返回宿主 store.conversations 同一引用（SSE 实时同步数据源）；
 * - useConversation：详情缺失且无失败时自动加载（loadConversationDetail 被真实调用）、
 *   已加载 / 加载失败 / undefined 三态不发请求；pendingAsks 按会话过滤；
 *   reload 强制 force 拉取；live / summary / loadError 如实透传。
 * 全部走真实 React hooks 执行路径（renderToString），不 mock hook 本身，
 * 仅以最小 store 注入数据（store 本身是测试替身，行为断言真实）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import type { AskSpec, ConversationSummary, LocalizedText } from '@helmx/protocol'
import { createPluginClientHostPort } from '../src/lib/plugin-client-host.js'
import { makeTestStore, type TestStoreOverrides } from './helpers/store.js'
import {
  createPluginClientContext,
  PluginClientContext,
  useConversation,
  useConversations,
} from '@helmx/plugin-client'
import type { HelmxStoreValue } from '../src/lib/types.js'
import type { HelmxExternalStore, HelmxStoreActions } from '../src/lib/helmx-store.js'
import { getSessionDocState, subscribeSessionDoc } from '../src/lib/session-docs.js'
import {
  getStandbyDraft,
  getStandbyFocusRequest,
  resetStandbyDrafts,
  standbyDraftKey,
  updateStandbyDraft,
} from '../src/conversation/standby-model.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { rightStageFrameKey } from '../src/lib/right-stage-model.js'

const e = React.createElement
;(globalThis as Record<string, unknown>).React = React

// 真实 DOM 宿主（happy-dom GlobalRegistrator）：react-dom/client createRoot 需要
// 真实元素与事件监听表面，Node 无 document；用完整 DOM 实现而非手写桩，
// 保证 effects / 事件 / 卸载路径都是 react-dom 真实执行。
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

function summary(id: number, status: ConversationSummary['status']): ConversationSummary {
  return {
    id,
    title: `会话 ${id}`,
    profileId: 'coder',
    tags: [],
    cwd: '/tmp',
    model: '',
    thinkingLevel: '',
    status,
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 0,
    updatedAt: 0,
  }
}

const ask = (id: string, conversationId: number): AskSpec => ({
  id,
  conversationId,
  title: `审批 ${id}`,
  fields: [],
  status: 'pending',
  createdAt: 1,
})

interface LoadCall {
  id: number
  force: boolean
}

/** 构造真实 external store（状态覆写沿用历史字段名）。 */
function makeStore(overrides: TestStoreOverrides = {}): HelmxExternalStore {
  return makeTestStore(overrides)
}

/** 在 actions 包上替换具名动作（挂载前替换；SDK hooks 的调用契约断言需要捕获入参）。 */
function spyAction<K extends keyof HelmxStoreActions>(store: HelmxExternalStore, key: K, impl: HelmxStoreActions[K]): void {
  ;(store.actions as unknown as Record<K, HelmxStoreActions[K]>)[key] = impl
}

const stubCtx = {
  pluginId: 'test:plugin',
  callAction: async () => undefined,
  fetchRoute: async () => { throw new Error('fetchRoute not implemented in test stub') },
  openScreen: () => {},
  openConversationDrawer: () => {},
  openSplitScreen: () => {},
  openAgentStandby: () => {},
  openArtifact: () => {},
  openWorkbench: () => {},
  closeWorkbench: () => {},
  notify: () => {},
  submitInput: async () => {},
  getPluginSessionDoc: async () => undefined,
  getPluginDoc: async () => undefined,
  theme: 'dark' as const,
  locale: 'en' as const,
  translate: (text: LocalizedText) => (typeof text === 'string' ? text : ''),
}

/** 在 PluginClientContext.Provider 内渲染消费 hooks 的探针组件，回传渲染结果 JSON。 */
function renderProbe<T>(store: HelmxExternalStore, use: () => T): { html: string; result: T | undefined } {
  let captured: T | undefined
  function Probe(): React.ReactNode {
    captured = use()
    return e('div', { 'data-probe': '1' }, String(JSON.stringify(captured)?.slice(0, 120) ?? ''))
  }
  const html = renderToString(
    e(HostStoreProviders, { value: store }, e(PluginClientContext.Provider, { value: stubCtx }, e(Probe))),
  )
  return { html, result: captured }
}

/** 在 Provider 内真实挂载（createRoot + act，effects 真实执行）并捕获 hooks 结果。 */
function mountProbe<T>(store: HelmxExternalStore, use: () => T): { result: () => T | undefined; unmount: () => void } {
  let captured: T | undefined
  function Probe(): React.ReactNode {
    captured = use()
    return e('div', { 'data-probe': '1' }, String(JSON.stringify(captured)?.slice(0, 120) ?? ''))
  }
  const host = document.createElement('div')
  let root: Root | undefined
  act(() => {
    root = createRoot(host)
    root.render(e(HostStoreProviders, { value: store }, e(PluginClientContext.Provider, { value: stubCtx }, e(Probe))))
  })
  return {
    result: () => captured,
    unmount: () => {
      act(() => root?.unmount())
    },
  }
}
test('useConversations：返回宿主 store.conversations（同一引用，实时数据源）', { timeout: 60_000 }, () => {
  const convs = [summary(1, 'idle'), summary(2, 'working')]
  const store = makeStore({ conversations: convs })
  const { result } = renderProbe(store, useConversations)
  assert.equal(result, convs, '必须返回 store.conversations 的同一引用（非拷贝）')
  assert.equal(result!.length, 2)
})

test('useConversation：详情缺失且无失败时自动加载一次（客户端 effects 真实执行）', { timeout: 60_000 }, () => {
  const calls: LoadCall[] = []
  const store = makeStore({ conversations: [summary(11, 'working')] })
  spyAction(store, 'loadConversationDetail', async (id, force) => {
    calls.push({ id, force: force === true })
    return undefined
  })
  const probe = mountProbe(store, () => useConversation(11))
  assert.deepEqual(calls, [{ id: 11, force: false }], '详情缺失时自动调用 loadConversationDetail（非 force）')
  const r = probe.result()
  assert.equal(r!.summary?.id, 11)
  assert.equal(r!.detail, undefined)
  assert.equal(r!.loadError, undefined)
  probe.unmount()
})

test('useConversation：详情已加载或加载失败时不重复发请求', { timeout: 60_000 }, () => {
  const calls: LoadCall[] = []
  const detail = { ...summary(11, 'idle'), entries: [], nextCursor: undefined }
  const loaded = makeStore({ conversationDetails: { 11: detail } })
  spyAction(loaded, 'loadConversationDetail', async (id, force) => {
    calls.push({ id, force: force === true })
    return undefined
  })
  const p1 = mountProbe(loaded, () => useConversation(11))
  const r1 = p1.result()
  assert.equal(calls.length, 0, '详情已存在时不得发请求')
  assert.equal(r1!.detail, detail)
  p1.unmount()

  const failed = makeStore({ loadErrors: { 'conversation:12': '网络中断' } })
  spyAction(failed, 'loadConversationDetail', async (id, force) => {
    calls.push({ id, force: force === true })
    return undefined
  })
  const p2 = mountProbe(failed, () => useConversation(12))
  const r2 = p2.result()
  assert.deepEqual(calls, [], '已有失败记录时不得自动重试（reload 显式触发）')
  assert.equal(r2!.loadError, '网络中断')
  p2.unmount()
})

test('useConversation：pendingAsks 按会话过滤，live/summary 如实透传', { timeout: 60_000 }, () => {
  const conv = { ...summary(21, 'blocked') }
  const live = { conversationId: 21, text: '流式中', tools: [], updatedAt: 9 }
  const store = makeStore({
    conversations: [conv],
    conversationLives: { 21: live },
    pendingAsks: [ask('a1', 21), ask('a2', 31)],
    conversationDetails: { 21: { ...conv, entries: [] } },
  })
  const r = renderProbe(store, () => useConversation(21)).result
  assert.deepEqual(r!.pendingAsks.map((a) => a.id), ['a1'], '仅保留本会话审批')
  assert.equal(r!.live, live)
  assert.equal(r!.summary?.status, 'blocked')
})

test('useConversation：conversationId 为 undefined 时返回空视图且不发请求', { timeout: 60_000 }, () => {
  const calls: LoadCall[] = []
  const store = makeStore({})
  spyAction(store, 'loadConversationDetail', async (id, force) => {
    calls.push({ id, force: force === true })
    return undefined
  })
  const probe = mountProbe(store, () => useConversation(undefined))
  const r = probe.result()
  assert.deepEqual(calls, [], '无会话上下文不得发任何请求')
  assert.equal(r!.summary, undefined)
  assert.equal(r!.detail, undefined)
  assert.deepEqual(r!.pendingAsks, [])
  r!.reload()
  probe.unmount()
})

test('useConversation：reload 调用 loadConversationDetail(id, true) 强制刷新', { timeout: 60_000 }, () => {
  const calls: LoadCall[] = []
  const store = makeStore({ conversationDetails: { 11: { ...summary(11, 'idle'), entries: [] } } })
  spyAction(store, 'loadConversationDetail', async (id, force) => {
    calls.push({ id, force: force === true })
    return undefined
  })
  const probe = mountProbe(store, () => useConversation(11))
  const r = probe.result()
  assert.deepEqual(calls, [], '已加载不自动请求')
  act(() => {
    r!.reload()
  })
  assert.deepEqual(calls, [{ id: 11, force: true }], 'reload 必须以 force=true 重新拉取')
  probe.unmount()
})

// ---------------------------------------------------------------------------
// openConversationDrawer：统一子会话抽屉入口（不改变工作台开关状态）
// ---------------------------------------------------------------------------

test('createPluginClientContext.openConversationDrawer：工作台打开时将子会话加入右舞台标签组并保留同行工作台', { timeout: 60_000 }, () => {
  const store = makeStore({ workbenchOpen: true })
  const ctx = createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', 1)
  ctx.openConversationDrawer(42)
  assert.equal(store.getActiveModal(), null, '子会话与 activeModal 正交，不占据弹窗槽位')
  assert.deepEqual(
    store.getRightStage().tabs,
    [
      { kind: 'workbench', tab: 'artifacts' },
      { kind: 'conversation', conversationId: 42 },
    ],
    '打开子会话应作为同行标签加入右侧舞台，而非销毁工作台',
  )
  assert.equal(store.getWorkbenchSlice().workbenchOpen, false, '激活帧为无表面页签会话时 workbenchOpen 为 false')
  store.actions.closeRightTab('c:42')
  assert.deepEqual(store.getRightStage().tabs, [{ kind: 'workbench', tab: 'artifacts' }], '关闭子会话标签后工作台完整恢复')
  assert.equal(store.getWorkbenchSlice().workbenchOpen, true)
})

test('createPluginClientContext.openConversationDrawer：工作台关闭时同样只开右舞台会话，不强制打开工作台', { timeout: 60_000 }, () => {
  const store = makeStore({ workbenchOpen: false })
  const ctx = createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', undefined)
  ctx.openConversationDrawer(7)
  assert.equal(store.getActiveModal(), null)
  assert.deepEqual(store.getRightStage().tabs, [{ kind: 'conversation', conversationId: 7 }])
  assert.equal(store.getWorkbenchSlice().workbenchOpen, false, '子会话入口不得强制展开工作台')
})

test('createPluginClientHostPort.openTarget：宽视口保留 split，窄视口 (<=860px) 且右舞台空闲时退化为主屏打开以防挤压', { timeout: 60_000 }, () => {
  type RecordedCall = { target: Parameters<HelmxStoreActions['openTarget']>[0]; split?: boolean }
  const installMatchMedia = (matches: boolean): (() => void) => {
    const prev = Object.getOwnPropertyDescriptor(window, 'matchMedia')
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: () => ({ matches }),
    })
    return () => {
      if (prev) Object.defineProperty(window, 'matchMedia', prev)
      else delete (window as unknown as { matchMedia?: unknown }).matchMedia
    }
  }

  // 1. Desktop width -> retains split: true
  const desktopCalls: RecordedCall[] = []
  const storeDesktop = makeStore({ rightTarget: null })
  spyAction(storeDesktop, 'openTarget', (target, opts) => {
    desktopCalls.push({ target, ...(opts?.split !== undefined ? { split: opts.split } : {}) })
  })
  const restoreDesktop = installMatchMedia(false)
  try {
    createPluginClientHostPort(storeDesktop).openTarget('screen:builtin:changes/inspector?conv=1', { split: true })
  } finally {
    restoreDesktop()
  }
  assert.deepEqual(desktopCalls, [{ target: 'screen:builtin:changes/inspector?conv=1', split: true }])

  // 2. Narrow viewport (<= 860px) without active right stage -> omits split so primary navigation applies
  const mobileNoSplitCalls: RecordedCall[] = []
  const mobileActiveSplitCalls: RecordedCall[] = []
  const storeMobileNoSplit = makeStore({ rightTarget: null })
  spyAction(storeMobileNoSplit, 'openTarget', (target, opts) => {
    mobileNoSplitCalls.push({ target, ...(opts?.split !== undefined ? { split: opts.split } : {}) })
  })
  const storeMobileActiveSplit = makeStore({
    rightTarget: { kind: 'screen', pluginId: 'builtin:changes', screenId: 'inspector', params: {} },
  })
  spyAction(storeMobileActiveSplit, 'openTarget', (target, opts) => {
    mobileActiveSplitCalls.push({ target, ...(opts?.split !== undefined ? { split: opts.split } : {}) })
  })
  const restoreMobile = installMatchMedia(true)
  try {
    createPluginClientHostPort(storeMobileNoSplit).openTarget('screen:builtin:changes/inspector?conv=1', { split: true })
    // 3. Narrow viewport with split already active -> preserves split: true
    createPluginClientHostPort(storeMobileActiveSplit).openTarget('screen:builtin:changes/inspector?conv=2', { split: true })
  } finally {
    restoreMobile()
  }
  assert.deepEqual(mobileNoSplitCalls, [{ target: 'screen:builtin:changes/inspector?conv=1' }])
  assert.deepEqual(mobileActiveSplitCalls, [{ target: 'screen:builtin:changes/inspector?conv=2', split: true }])
})

test('createPluginClientHostPort.openAgentStandby：分屏/窄屏退化、幂等追加草稿、清空模板与在途保护', { timeout: 60_000 }, () => {
  type RecordedCall = { target: Parameters<HelmxStoreActions['openTarget']>[0]; split?: boolean }
  const installMatchMedia = (matches: boolean): (() => void) => {
    const prev = Object.getOwnPropertyDescriptor(window, 'matchMedia')
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: () => ({ matches }),
    })
    return () => {
      if (prev) Object.defineProperty(window, 'matchMedia', prev)
      else delete (window as unknown as { matchMedia?: unknown }).matchMedia
    }
  }

  resetStandbyDrafts()
  try {
    // 1. Wide desktop split -> writes split draftKey, clears templateSession, navigates with split:true, sets caret:'end'
    const desktopCalls: RecordedCall[] = []
    const storeDesktop = makeStore({ rightTarget: null })
    spyAction(storeDesktop, 'openTarget', (target, opts) => {
      desktopCalls.push({ target, ...(opts?.split !== undefined ? { split: opts.split } : {}) })
    })
    const splitKey = standbyDraftKey({ panel: 'split', profileId: 'notes' })
    updateStandbyDraft(splitKey, {
      text: 'Initial',
      templateSession: { template: '{{x}}', values: {} },
    })

    const restoreDesktop = installMatchMedia(false)
    try {
      const port = createPluginClientHostPort(storeDesktop)
      port.openAgentStandby('  notes  ', {
        split: true,
        appendText: '[Overview](topics/overview.md)\n',
        dedupeToken: '(topics/overview.md)',
      })
      // Duplicate call with same dedupeToken does not duplicate link
      port.openAgentStandby('notes', {
        split: true,
        appendText: '[Overview](topics/overview.md)\n',
        dedupeToken: '(topics/overview.md)',
      })
      // Second distinct note appends cleanly
      port.openAgentStandby('notes', {
        split: true,
        appendText: '[Linked](topics/linked.md)\n',
        dedupeToken: '(topics/linked.md)',
      })
    } finally {
      restoreDesktop()
    }

    assert.deepEqual(desktopCalls, [
      { target: { kind: 'agent', profileId: 'notes' }, split: true },
      { target: { kind: 'agent', profileId: 'notes' }, split: true },
      { target: { kind: 'agent', profileId: 'notes' }, split: true },
    ])
    const splitDraft = getStandbyDraft(splitKey)
    assert.equal(
      splitDraft.text,
      'Initial\n[Overview](topics/overview.md)\n[Linked](topics/linked.md)\n',
    )
    assert.equal(splitDraft.templateSession, undefined)
    assert.equal(getStandbyFocusRequest()?.panel, 'split')
    assert.equal(getStandbyFocusRequest()?.profileId, 'notes')
    assert.equal(getStandbyFocusRequest()?.caret, 'end')

    // 1b. references stage & deduplicate structured references without mutating text
    resetStandbyDrafts()
    const restoreFileRefsDesktop = installMatchMedia(false)
    try {
      const port = createPluginClientHostPort(makeStore({ rightTarget: null }))
      port.openAgentStandby('notes', {
        split: true,
        references: [{ provider: 'core:workspace', id: 'topics/overview.md', label: 'Vault Overview' }],
      })
      port.openAgentStandby('notes', {
        split: true,
        references: [
          { provider: 'core:workspace', id: 'topics/overview.md', label: 'Duplicate Title Ignored' },
          { provider: 'core:workspace', id: 'topics/linked.md', label: 'Linked Note' },
        ],
      })
    } finally {
      restoreFileRefsDesktop()
    }
    const stagedRefsDraft = getStandbyDraft(standbyDraftKey({ panel: 'split', profileId: 'notes' }))
    assert.equal(stagedRefsDraft.text, '')
    assert.deepEqual(stagedRefsDraft.references, [
      { provider: 'core:workspace', id: 'topics/overview.md', label: 'Vault Overview' },
      { provider: 'core:workspace', id: 'topics/linked.md', label: 'Linked Note' },
    ])

    // 1c. Split standby first-send navigation replaces a:<profileId> with c:<conversationId> in place
    const storeSplitNav = makeStore({
      conversations: [summary(99, 'idle')],
      rightTarget: null,
    })
    storeSplitNav.actions.openTarget({ kind: 'agent', profileId: 'notes' }, { split: true })
    assert.deepEqual(
      storeSplitNav.getRightStage().tabs.map(rightStageFrameKey),
      ['a:notes'],
    )
    storeSplitNav.actions.openTarget(
      { kind: 'conversation', conversationId: 99 },
      { split: true, history: 'replace', tabMode: 'pinned', replaceTarget: { kind: 'agent', profileId: 'notes' } },
    )
    assert.deepEqual(
      storeSplitNav.getRightStage().tabs.map(rightStageFrameKey),
      ['c:99'],
      'split standby commit replaces a:notes with c:99 in place (no duplicate New Topic tab)',
    )
    assert.equal(storeSplitNav.getRightStage().activeKey, 'c:99')

    // 2. Narrow viewport with empty right stage -> degrades to primary draftKey and primary navigation
    resetStandbyDrafts()
    const mobileNoSplitCalls: RecordedCall[] = []
    const mobileActiveSplitCalls: RecordedCall[] = []
    const storeMobileNoSplit = makeStore({ rightTarget: null })
    spyAction(storeMobileNoSplit, 'openTarget', (target, opts) => {
      mobileNoSplitCalls.push({ target, ...(opts?.split !== undefined ? { split: opts.split } : {}) })
    })
    const storeMobileActiveSplit = makeStore({
      rightTarget: { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: {} },
    })
    spyAction(storeMobileActiveSplit, 'openTarget', (target, opts) => {
      mobileActiveSplitCalls.push({ target, ...(opts?.split !== undefined ? { split: opts.split } : {}) })
    })
    const restoreMobile = installMatchMedia(true)
    try {
      createPluginClientHostPort(storeMobileNoSplit).openAgentStandby('notes', {
        split: true,
        appendText: '[A](a.md)\n',
        dedupeToken: '(a.md)',
      })
      assert.equal(getStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'notes' })).text, '[A](a.md)\n')
      assert.equal(getStandbyFocusRequest()?.panel, 'primary')

      // Narrow viewport when right stage already has a tab -> retains split
      createPluginClientHostPort(storeMobileActiveSplit).openAgentStandby('notes', {
        split: true,
        appendText: '[B](b.md)\n',
        dedupeToken: '(b.md)',
      })
      assert.equal(getStandbyDraft(standbyDraftKey({ panel: 'split', profileId: 'notes' })).text, '[B](b.md)\n')
      assert.equal(getStandbyFocusRequest()?.panel, 'split')
    } finally {
      restoreMobile()
    }
    assert.deepEqual(mobileNoSplitCalls, [{ target: { kind: 'agent', profileId: 'notes' } }])
    assert.deepEqual(mobileActiveSplitCalls, [{ target: { kind: 'agent', profileId: 'notes' }, split: true }])

    // 3. In-flight sending or anchored conversationId protects draft text from mutation
    resetStandbyDrafts()
    const sendingKey = standbyDraftKey({ panel: 'split', profileId: 'notes' })
    updateStandbyDraft(sendingKey, { text: 'Sending...', sending: true })
    const anchoredKey = standbyDraftKey({ panel: 'primary', profileId: 'coder' })
    updateStandbyDraft(anchoredKey, { text: 'Anchored...', conversationId: 42 })

    const restoreDesktop2 = installMatchMedia(false)
    try {
      const port = createPluginClientHostPort(makeStore({ rightTarget: null }))
      port.openAgentStandby('notes', { split: true, appendText: '[C](c.md)\n', dedupeToken: '(c.md)' })
      port.openAgentStandby('coder', { appendText: '[D](d.md)\n', dedupeToken: '(d.md)' })
      assert.equal(getStandbyDraft(sendingKey).text, 'Sending...')
      assert.equal(getStandbyDraft(anchoredKey).text, 'Anchored...')
      assert.throws(() => port.openAgentStandby('   '), /non-empty profileId/)
    } finally {
      restoreDesktop2()
    }
  } finally {
    resetStandbyDrafts()
  }
})
