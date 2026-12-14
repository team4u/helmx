/**
 * @helmx/plugin-client 标准共享 hooks 与宿主导航端口测试（真实 React 渲染 + HelmxExternalStore）：
 * - useConversations / useConversation；
 * - createPluginClientContext.openConversationDrawer；
 * - createPluginClientHostPort.openTarget / openAgentStandby。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationSummary } from '@helmx/protocol'
import { createPluginClientHostPort } from '../src/lib/plugin-client-host.js'
import { makeTestStore } from './helpers/store.js'
import {
  createPluginClientContext,
  PluginClientContext,
  useConversation,
  useConversations,
} from '@helmx/plugin-client'
import type { HelmxExternalStore, HelmxStoreActions } from '../src/lib/helmx-store.js'
import {
  getStandbyDraft,
  getStandbyFocusRequest,
  resetStandbyDrafts,
  standbyDraftKey,
  updateStandbyDraft,
} from '../src/conversation/standby-model.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { rightStageFrameKey } from '../src/lib/right-stage-model.js'
import { ensureHappyDom, mountDomRoot } from './helpers/dom-harness.js'
import { makeAsk, makeConversation, makeSpyHost } from './helpers/fixtures.js'

const e = React.createElement
ensureHappyDom()

const summary = (id: number, status: ConversationSummary['status']) =>
  makeConversation({
    id,
    title: `会话 ${id}`,
    profileId: 'coder',
    cwd: '/tmp',
    model: '',
    status,
    stateChangeSeq: 1,
    completionSeq: 0,
    createdAt: 0,
    updatedAt: 0,
  })

const ask = (id: string, conversationId: number) =>
  makeAsk({ id, conversationId, title: `审批 ${id}`, fields: [], status: 'pending', createdAt: 1 })

interface LoadCall {
  id: number
  force: boolean
}

function spyAction<K extends keyof HelmxStoreActions>(
  store: HelmxExternalStore,
  key: K,
  impl: HelmxStoreActions[K],
): void {
  ;(store.actions as unknown as Record<K, HelmxStoreActions[K]>)[key] = impl
}

type RecordedOpenCall = { target: Parameters<HelmxStoreActions['openTarget']>[0]; split?: boolean }

function spyOpenTarget(store: HelmxExternalStore): RecordedOpenCall[] {
  const calls: RecordedOpenCall[] = []
  spyAction(store, 'openTarget', (target, opts) => {
    calls.push({ target, ...(opts?.split !== undefined ? { split: opts.split } : {}) })
  })
  return calls
}

function withMatchMedia<T>(matches: boolean, fn: () => T): T {
  const prev = Object.getOwnPropertyDescriptor(window, 'matchMedia')
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: () => ({ matches }) })
  try {
    return fn()
  } finally {
    if (prev) Object.defineProperty(window, 'matchMedia', prev)
    else delete (window as unknown as { matchMedia?: unknown }).matchMedia
  }
}

const stubCtx = makeSpyHost({ pluginId: 'test:plugin', theme: 'dark' })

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

async function mountProbe<T>(store: HelmxExternalStore, use: () => T) {
  let captured: T | undefined
  function Probe(): React.ReactNode {
    captured = use()
    return e('div', { 'data-probe': '1' }, String(JSON.stringify(captured)?.slice(0, 120) ?? ''))
  }
  const mounted = await mountDomRoot(
    e(HostStoreProviders, { value: store }, e(PluginClientContext.Provider, { value: stubCtx }, e(Probe))),
  )
  return { result: () => captured, unmount: mounted.unmount }
}

const spyLoadDetail = (store: HelmxExternalStore, calls: LoadCall[]) =>
  spyAction(store, 'loadConversationDetail', async (id, force) => {
    calls.push({ id, force: force === true })
    return undefined
  })

test('useConversations：返回宿主 store.conversations（同一引用，实时数据源）', () => {
  const convs = [summary(1, 'idle'), summary(2, 'working')]
  const { result } = renderProbe(makeTestStore({ conversations: convs }), useConversations)
  assert.equal(result, convs)
  assert.equal(result!.length, 2)
})

test('useConversation：详情缺失且无失败时自动加载一次（客户端 effects 真实执行）', async () => {
  const calls: LoadCall[] = []
  const store = makeTestStore({ conversations: [summary(11, 'working')] })
  spyLoadDetail(store, calls)
  const probe = await mountProbe(store, () => useConversation(11))
  try {
    assert.deepEqual(calls, [{ id: 11, force: false }])
    assert.equal(probe.result()!.summary?.id, 11)
    assert.equal(probe.result()!.detail, undefined)
    assert.equal(probe.result()!.loadError, undefined)
  } finally {
    probe.unmount()
  }
})

test('useConversation：详情已加载或加载失败时不重复发请求', async () => {
  const calls: LoadCall[] = []
  const detail = { ...summary(11, 'idle'), entries: [], nextCursor: undefined }
  const loaded = makeTestStore({ conversationDetails: { 11: detail } })
  spyLoadDetail(loaded, calls)
  const p1 = await mountProbe(loaded, () => useConversation(11))
  try {
    assert.equal(calls.length, 0)
    assert.equal(p1.result()!.detail, detail)
  } finally {
    p1.unmount()
  }

  const failed = makeTestStore({ loadErrors: { 'conversation:12': '网络中断' } })
  spyLoadDetail(failed, calls)
  const p2 = await mountProbe(failed, () => useConversation(12))
  try {
    assert.deepEqual(calls, [])
    assert.equal(p2.result()!.loadError, '网络中断')
  } finally {
    p2.unmount()
  }
})

test('useConversation：pendingAsks 按会话过滤，live/summary 如实透传', () => {
  const conv = summary(21, 'blocked')
  const live = { conversationId: 21, text: '流式中', tools: [], updatedAt: 9 }
  const store = makeTestStore({
    conversations: [conv],
    conversationLives: { 21: live },
    pendingAsks: [ask('a1', 21), ask('a2', 31)],
    conversationDetails: { 21: { ...conv, entries: [] } },
  })
  const r = renderProbe(store, () => useConversation(21)).result!
  assert.deepEqual(r.pendingAsks.map((a) => a.id), ['a1'])
  assert.equal(r.live, live)
  assert.equal(r.summary?.status, 'blocked')
})

test('useConversation：conversationId 为 undefined 时返回空视图且不发请求', async () => {
  const calls: LoadCall[] = []
  const store = makeTestStore({})
  spyLoadDetail(store, calls)
  const probe = await mountProbe(store, () => useConversation(undefined))
  try {
    const r = probe.result()!
    assert.deepEqual(calls, [])
    assert.equal(r.summary, undefined)
    assert.equal(r.detail, undefined)
    assert.deepEqual(r.pendingAsks, [])
    r.reload()
  } finally {
    probe.unmount()
  }
})

test('useConversation：reload 调用 loadConversationDetail(id, true) 强制刷新', async () => {
  const calls: LoadCall[] = []
  const store = makeTestStore({ conversationDetails: { 11: { ...summary(11, 'idle'), entries: [] } } })
  spyLoadDetail(store, calls)
  const probe = await mountProbe(store, () => useConversation(11))
  try {
    assert.deepEqual(calls, [])
    act(() => {
      probe.result()!.reload()
    })
    assert.deepEqual(calls, [{ id: 11, force: true }])
  } finally {
    probe.unmount()
  }
})

test('createPluginClientContext.openConversationDrawer：工作台打开时加入右舞台标签组并保留工作台', () => {
  const store = makeTestStore({ workbenchOpen: true })
  const ctx = createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', 1)
  ctx.openConversationDrawer(42)
  assert.equal(store.getActiveModal(), null)
  assert.deepEqual(store.getRightStage().tabs, [
    { kind: 'workbench', tab: 'artifacts' },
    { kind: 'conversation', conversationId: 42 },
  ])
  assert.equal(store.zustand.getState().workbench.workbenchOpen, false)
  store.actions.closeRightTab('c:42')
  assert.deepEqual(store.getRightStage().tabs, [{ kind: 'workbench', tab: 'artifacts' }])
  assert.equal(store.zustand.getState().workbench.workbenchOpen, true)
})

test('createPluginClientContext.openConversationDrawer：工作台关闭时只开右舞台会话', () => {
  const store = makeTestStore({ workbenchOpen: false })
  createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', undefined).openConversationDrawer(7)
  assert.equal(store.getActiveModal(), null)
  assert.deepEqual(store.getRightStage().tabs, [{ kind: 'conversation', conversationId: 7 }])
  assert.equal(store.zustand.getState().workbench.workbenchOpen, false)
})

test('createPluginClientHostPort.openTarget：宽视口保留 split，窄视口且右舞台空闲时退化为主屏打开', () => {
  const storeDesktop = makeTestStore({ rightTarget: null })
  const desktopCalls = spyOpenTarget(storeDesktop)
  withMatchMedia(false, () => {
    createPluginClientHostPort(storeDesktop).openTarget('screen:builtin:changes/inspector?conv=1', { split: true })
  })
  assert.deepEqual(desktopCalls, [{ target: 'screen:builtin:changes/inspector?conv=1', split: true }])

  const storeMobileNoSplit = makeTestStore({ rightTarget: null })
  const mobileNoSplitCalls = spyOpenTarget(storeMobileNoSplit)
  const storeMobileActive = makeTestStore({
    rightTarget: { kind: 'screen', pluginId: 'builtin:changes', screenId: 'inspector', params: {} },
  })
  const mobileActiveCalls = spyOpenTarget(storeMobileActive)
  withMatchMedia(true, () => {
    createPluginClientHostPort(storeMobileNoSplit).openTarget(
      'screen:builtin:changes/inspector?conv=1',
      { split: true },
    )
    createPluginClientHostPort(storeMobileActive).openTarget('screen:builtin:changes/inspector?conv=2', { split: true })
  })
  assert.deepEqual(mobileNoSplitCalls, [{ target: 'screen:builtin:changes/inspector?conv=1' }])
  assert.deepEqual(mobileActiveCalls, [{ target: 'screen:builtin:changes/inspector?conv=2', split: true }])
})

test('createPluginClientHostPort.openAgentStandby：分屏/窄屏退化、幂等追加草稿、清空模板与在途保护', () => {
  resetStandbyDrafts()
  try {
    const storeDesktop = makeTestStore({ rightTarget: null })
    const desktopCalls = spyOpenTarget(storeDesktop)
    const splitKey = standbyDraftKey({ panel: 'split', profileId: 'notes' })
    updateStandbyDraft(splitKey, { text: 'Initial', templateSession: { template: '{{x}}', values: {} } })

    withMatchMedia(false, () => {
      const port = createPluginClientHostPort(storeDesktop)
      port.openAgentStandby('  notes  ', {
        split: true,
        appendText: '[Overview](topics/overview.md)\n',
        dedupeToken: '(topics/overview.md)',
      })
      port.openAgentStandby('notes', {
        split: true,
        appendText: '[Overview](topics/overview.md)\n',
        dedupeToken: '(topics/overview.md)',
      })
      port.openAgentStandby('notes', {
        split: true,
        appendText: '[Linked](topics/linked.md)\n',
        dedupeToken: '(topics/linked.md)',
      })
    })
    assert.deepEqual(desktopCalls, [
      { target: { kind: 'agent', profileId: 'notes' }, split: true },
      { target: { kind: 'agent', profileId: 'notes' }, split: true },
      { target: { kind: 'agent', profileId: 'notes' }, split: true },
    ])
    const splitDraft = getStandbyDraft(splitKey)
    assert.equal(splitDraft.text, 'Initial\n[Overview](topics/overview.md)\n[Linked](topics/linked.md)\n')
    assert.equal(splitDraft.templateSession, undefined)
    assert.equal(getStandbyFocusRequest()?.panel, 'split')
    assert.equal(getStandbyFocusRequest()?.profileId, 'notes')
    assert.equal(getStandbyFocusRequest()?.caret, 'end')

    resetStandbyDrafts()
    withMatchMedia(false, () => {
      const port = createPluginClientHostPort(makeTestStore({ rightTarget: null }))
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
    })
    const stagedRefs = getStandbyDraft(standbyDraftKey({ panel: 'split', profileId: 'notes' }))
    assert.equal(stagedRefs.text, '')
    assert.deepEqual(stagedRefs.references, [
      { provider: 'core:workspace', id: 'topics/overview.md', label: 'Vault Overview' },
      { provider: 'core:workspace', id: 'topics/linked.md', label: 'Linked Note' },
    ])

    const storeSplitNav = makeTestStore({ conversations: [summary(99, 'idle')], rightTarget: null })
    storeSplitNav.actions.openTarget({ kind: 'agent', profileId: 'notes' }, { split: true })
    assert.deepEqual(storeSplitNav.getRightStage().tabs.map(rightStageFrameKey), ['a:notes'])
    storeSplitNav.actions.openTarget(
      { kind: 'conversation', conversationId: 99 },
      { split: true, history: 'replace', tabMode: 'pinned', replaceTarget: { kind: 'agent', profileId: 'notes' } },
    )
    assert.deepEqual(storeSplitNav.getRightStage().tabs.map(rightStageFrameKey), ['c:99'])
    assert.equal(storeSplitNav.getRightStage().activeKey, 'c:99')

    resetStandbyDrafts()
    const storeMobileNoSplit = makeTestStore({ rightTarget: null })
    const mobileNoSplitCalls = spyOpenTarget(storeMobileNoSplit)
    const storeMobileActive = makeTestStore({
      rightTarget: { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: {} },
    })
    const mobileActiveCalls = spyOpenTarget(storeMobileActive)
    withMatchMedia(true, () => {
      createPluginClientHostPort(storeMobileNoSplit).openAgentStandby('notes', {
        split: true,
        appendText: '[A](a.md)\n',
        dedupeToken: '(a.md)',
      })
      assert.equal(getStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'notes' })).text, '[A](a.md)\n')
      assert.equal(getStandbyFocusRequest()?.panel, 'primary')

      createPluginClientHostPort(storeMobileActive).openAgentStandby('notes', {
        split: true,
        appendText: '[B](b.md)\n',
        dedupeToken: '(b.md)',
      })
      assert.equal(getStandbyDraft(standbyDraftKey({ panel: 'split', profileId: 'notes' })).text, '[B](b.md)\n')
      assert.equal(getStandbyFocusRequest()?.panel, 'split')
    })
    assert.deepEqual(mobileNoSplitCalls, [{ target: { kind: 'agent', profileId: 'notes' } }])
    assert.deepEqual(mobileActiveCalls, [{ target: { kind: 'agent', profileId: 'notes' }, split: true }])

    resetStandbyDrafts()
    const sendingKey = standbyDraftKey({ panel: 'split', profileId: 'notes' })
    updateStandbyDraft(sendingKey, { text: 'Sending...', sending: true })
    const anchoredKey = standbyDraftKey({ panel: 'primary', profileId: 'coder' })
    updateStandbyDraft(anchoredKey, { text: 'Anchored...', conversationId: 42 })
    withMatchMedia(false, () => {
      const port = createPluginClientHostPort(makeTestStore({ rightTarget: null }))
      port.openAgentStandby('notes', { split: true, appendText: '[C](c.md)\n', dedupeToken: '(c.md)' })
      port.openAgentStandby('coder', { appendText: '[D](d.md)\n', dedupeToken: '(d.md)' })
      assert.equal(getStandbyDraft(sendingKey).text, 'Sending...')
      assert.equal(getStandbyDraft(anchoredKey).text, 'Anchored...')
      assert.throws(() => port.openAgentStandby('   '), /non-empty profileId/)
    })
  } finally {
    resetStandbyDrafts()
  }
})

test('createPluginClientHostPort.openAgentStandby：nodeId/cwd 绑定透传 openTarget，并以环境坐标暂存草稿', () => {
  resetStandbyDrafts()
  try {
    const store = makeTestStore({ rightTarget: null })
    const calls = spyOpenTarget(store)
    withMatchMedia(false, () => {
      const port = createPluginClientHostPort(store)
      // Trimmed non-empty nodeId / cwd are forwarded onto the agent target.
      port.openAgentStandby('coder', { split: true, nodeId: '  win-node-1  ', cwd: ' C:\\work\\repo ' })
      // Blank strings are ignored, producing the same env-less target as before.
      port.openAgentStandby('coder', { nodeId: '   ', cwd: '' })
      // Staged text lands on the env-scoped draft (the pane key includes node + cwd), not the env-less one.
      port.openAgentStandby('coder', {
        split: true,
        nodeId: 'win-node-1',
        cwd: 'C:\\work\\repo',
        appendText: 'Install psmux on this node\n',
        dedupeToken: '(psmux-install)',
      })
    })
    assert.deepEqual(calls, [
      { target: { kind: 'agent', profileId: 'coder', nodeId: 'win-node-1', cwd: 'C:\\work\\repo' }, split: true },
      { target: { kind: 'agent', profileId: 'coder' } },
      { target: { kind: 'agent', profileId: 'coder', nodeId: 'win-node-1', cwd: 'C:\\work\\repo' }, split: true },
    ])
    const boundKey = standbyDraftKey({ panel: 'split', profileId: 'coder', nodeId: 'win-node-1', cwd: 'C:\\work\\repo' })
    assert.equal(getStandbyDraft(boundKey).text, 'Install psmux on this node\n')
    assert.equal(getStandbyDraft(standbyDraftKey({ panel: 'split', profileId: 'coder' })).text, '')
    const focus = getStandbyFocusRequest()
    assert.ok(focus !== undefined && focus !== null)
    assert.ok(focus.panel === 'split' && focus.profileId === 'coder' && focus.caret === 'end')

    // Only nodeId (no cwd) keeps the target minimal and the draft keyed by node alone.
    resetStandbyDrafts()
    const nodeOnlyStore = makeTestStore({ rightTarget: null })
    const nodeOnlyCalls = spyOpenTarget(nodeOnlyStore)
    withMatchMedia(false, () => {
      createPluginClientHostPort(nodeOnlyStore).openAgentStandby('coder', {
        nodeId: 'lx',
        appendText: 'Node-only draft\n',
      })
    })
    assert.deepEqual(nodeOnlyCalls, [{ target: { kind: 'agent', profileId: 'coder', nodeId: 'lx' } }])
    assert.equal(getStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'coder', nodeId: 'lx' })).text, 'Node-only draft\n')
  } finally {
    resetStandbyDrafts()
  }
})
