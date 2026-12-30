/**
 * @helmx/plugin-client 标准共享 hooks 与宿主导航端口测试：
 * useConversationWorkingSet / useConversation / openConversationInSplit / openTarget / openAgentStandby。
 */
import './helpers/register-happy-dom.js'
import { workspaceFileRef } from '@helmx/protocol/browser'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationSummary } from '@helmx/protocol'
import { createPluginClientHostPort } from '../src/lib/plugin-client-host.js'
import { UiStateStore } from '@helmx/ui'
import { createMemoryUiStateStorage, makeTestStore, stubStoreActions } from './helpers/store.js'
import { createPluginClientContext, PluginClientContext, useConversation, useConversationWorkingSet } from '@helmx/plugin-client'
import type { HelmxExternalStore, HelmxStoreActions } from '../src/lib/helmx-store.js'
import { COMPOSER_DRAFT_KEY, standbyDraftScopeKey } from '../src/conversation/composer-persistence.js'
import {
  getStandbyDraft, resetStandbyDrafts, standbyDraftKey, updateStandbyDraft,
} from '../src/conversation/agent-standby/standby-drafts.js'
import { getStandbyFocusRequest } from '../src/conversation/standby-focus.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { rightStageFrameKey } from '../src/lib/right-stage-model.js'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { createBuiltinHostHarness, withPluginProbe } from './helpers/builtin-clients.js'
import { makeAsk, makeConversation, makePlugin, makeSpyHost } from './helpers/fixtures.js'

function projectCatalog(...ids: string[]): Parameters<typeof makeTestStore>[0] {
  return {
    plugins: [makePlugin({ id: 'team', enabled: true })],
    uiContributions: [
      { pluginId: 'team', surface: 'screen', spec: { id: 'list', label: 'Projects', client: { module: 'index.tsx', export: 'List' } } },
      { pluginId: 'team', surface: 'sidebar.item', spec: { id: 'team-nav', label: 'Teams', target: 'screen:team/list', conversationGroups: { doc: 'groups', label: 'Team', groupParam: 'team' } } },
    ],
    pluginDocs: { 'team/groups': { revision: 1, defaultGroupId: ids[0], groups: ids.map(id => ({ id, label: id })), byConversation: {} } },
  }
}

const e = React.createElement
ensureHappyDom()
afterEach(() => { resetStandbyDrafts(); resetHappyDom() })

const summary = (id: number, status: ConversationSummary['status']) =>
  makeConversation({ id, title: `会话 ${id}`, profileId: 'coder', cwd: '/tmp', model: '', status, stateChangeSeq: 1, completionSeq: 0, createdAt: 0, updatedAt: 0 })

const ask = (id: string, conversationId: number) =>
  makeAsk({ id, conversationId, title: `审批 ${id}`, kind: 'approval', inputSchema: { type: 'object', additionalProperties: false }, initialValues: {}, status: 'pending', createdAt: 1 })

type RecordedOpenCall = { target: Parameters<HelmxStoreActions['openTarget']>[0]; split?: boolean }
function spyOpenTarget(store: HelmxExternalStore): RecordedOpenCall[] {
  const calls: RecordedOpenCall[] = []
  stubStoreActions(store, { openTarget: (target, opts) => { if (typeof target === 'object' && target.kind === 'agent') {
    const { draftId, ...destination } = target
    assert.match(draftId ?? '', /^[a-f0-9]{32}$/)
    target = destination
  }
  calls.push({ target, ...(opts?.split !== undefined ? { split: opts.split } : {}) }) } })
  return calls
}

function withMatchMedia<T>(matches: boolean, fn: () => T): T {
  const prev = Object.getOwnPropertyDescriptor(window, 'matchMedia')
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: () => ({ matches }) })
  try { return fn() } finally {
    if (prev) Object.defineProperty(window, 'matchMedia', prev)
    else delete (window as unknown as { matchMedia?: unknown }).matchMedia
  }
}

const stubCtx = makeSpyHost({ pluginId: 'test:plugin', theme: 'dark' })

function renderProbe<T>(store: HelmxExternalStore, use: () => T): T | undefined {
  let captured: T | undefined
  renderToString(e(HostStoreProviders, { value: store }, e(PluginClientContext.Provider, { value: stubCtx }, e(() => { captured = use(); return null }))))
  return captured
}


const spyLoadDetail = (store: HelmxExternalStore, calls: Array<{ id: number; force: boolean }>) =>
  stubStoreActions(store, { loadConversationDetail: async (id, force) => { calls.push({ id, force: force === true }); return undefined } })

test('a summary subscription observes only its conversation, including when a listener is shared', () => {
  const { port, setConversationSummary } = createBuiltinHostHarness({ pluginId: 'test:plugin' })
  const seen: string[] = []
  const shared = () => seen.push('shared')
  const unsubscribe = port.subscribeConversationSummary(10, shared)
  port.subscribeConversationSummary(10, () => seen.push('parent'))
  port.subscribeConversationSummary(88, shared)
  port.subscribeConversationSummary(88, () => seen.push('child'))
  setConversationSummary(summary(88, 'working'))
  unsubscribe()
  setConversationSummary(undefined, 88)
  setConversationSummary(summary(10, 'idle'))
  assert.deepEqual(seen, ['shared', 'child', 'shared', 'child', 'parent'])
})

test('useConversationWorkingSet / useConversation：引用一致性、按需加载、防重复、过滤透传、空 ID 与 force reload', async () => {
  const convs = [summary(1, 'idle'), summary(2, 'working')]
  assert.equal(renderProbe(makeTestStore({ conversations: convs }), useConversationWorkingSet), convs)

  // 缺失时自动加载一次
  const calls: Array<{ id: number; force: boolean }> = []
  const missingStore = makeTestStore({ conversations: [summary(11, 'working')] })
  spyLoadDetail(missingStore, calls)
  await withPluginProbe(missingStore, stubCtx, () => useConversation(11), (res) => {
    assert.deepEqual(calls, [{ id: 11, force: false }])
    assert.equal(res()!.summary?.id, 11)
    assert.equal(res()!.detail, undefined)
    assert.equal(res()!.loadError, undefined)
  })

  // 已加载 / 已失败不重复请求 + reload(force)
  calls.length = 0
  const detail = { ...summary(11, 'idle'), entries: [], nextCursor: undefined }
  const loadedStore = makeTestStore({ conversationDetails: { 11: detail } })
  spyLoadDetail(loadedStore, calls)
  await withPluginProbe(loadedStore, stubCtx, () => useConversation(11), (res) => {
    assert.deepEqual(calls, [])
    assert.equal(res()!.detail, detail)
    act(() => { res()!.reload() })
    assert.deepEqual(calls, [{ id: 11, force: true }])
  })

  calls.length = 0
  const failedStore = makeTestStore({ loadErrors: { 'conversation:12': '网络中断' } })
  spyLoadDetail(failedStore, calls)
  await withPluginProbe(failedStore, stubCtx, () => useConversation(12), (res) => {
    assert.deepEqual(calls, [])
    assert.equal(res()!.loadError, '网络中断')
  })

  // pendingAsks 过滤 + live/summary 透传
  const conv21 = summary(21, 'blocked')
  const live = { conversationId: 21, text: '流式中', tools: [], updatedAt: 9 }
  const r21 = renderProbe(makeTestStore({
    conversations: [conv21], conversationLives: { 21: live },
    pendingAsks: [ask('a1', 21), ask('a2', 31)], conversationDetails: { 21: { ...conv21, entries: [] } },
  }), () => useConversation(21))!
  assert.deepEqual(r21.pendingAsks.map((a) => a.id), ['a1'])
  assert.equal(r21.live, live)
  assert.equal(r21.summary?.status, 'blocked')

  // undefined conversationId
  calls.length = 0
  const emptyStore = makeTestStore({})
  spyLoadDetail(emptyStore, calls)
  await withPluginProbe(emptyStore, stubCtx, () => useConversation(undefined), (res) => {
    assert.deepEqual(calls, [])
    assert.equal(res()!.summary, undefined)
    assert.equal(res()!.detail, undefined)
    assert.deepEqual(res()!.pendingAsks, [])
    res()!.reload()
    assert.deepEqual(calls, [])
  })
})

test('openConversationInSplit 与 openTarget：右舞台标签组联动、宽/窄视口分屏退化', () => {
  const wbOpenStore = makeTestStore({ workbenchOpen: true })
  createPluginClientContext(createPluginClientHostPort(wbOpenStore), 'test:plugin', 1).openConversationInSplit(42)
  assert.equal(wbOpenStore.getActiveModal(), null)
  assert.deepEqual(wbOpenStore.getRightStage().tabs, [{ kind: 'workbench', tab: 'artifacts' }, { kind: 'conversation', conversationId: 42 }])
  assert.equal(wbOpenStore.getNavSlice().workbenchOpen, false)
  wbOpenStore.actions.closeRightTab('c:42')
  assert.deepEqual(wbOpenStore.getRightStage().tabs, [{ kind: 'workbench', tab: 'artifacts' }])
  assert.equal(wbOpenStore.getNavSlice().workbenchOpen, true)

  const wbClosedStore = makeTestStore({ workbenchOpen: false })
  createPluginClientContext(createPluginClientHostPort(wbClosedStore), 'test:plugin', undefined).openConversationInSplit(7)
  assert.deepEqual(wbClosedStore.getRightStage().tabs, [{ kind: 'conversation', conversationId: 7 }])
  assert.equal(wbClosedStore.getNavSlice().workbenchOpen, false)

  const desktopStore = makeTestStore({ rightTarget: null }); const desktopCalls = spyOpenTarget(desktopStore)
  withMatchMedia(false, () => { createPluginClientHostPort(desktopStore).openTarget('screen:builtin:changes/inspector?conv=1', { split: true }) })
  assert.deepEqual(desktopCalls, [{ target: 'screen:builtin:changes/inspector?conv=1', split: true }])

  const mobIdle = makeTestStore({ rightTarget: null }); const mobIdleCalls = spyOpenTarget(mobIdle)
  const mobActive = makeTestStore({ rightTarget: { kind: 'screen', pluginId: 'builtin:changes', screenId: 'inspector', params: {} } }); const mobActiveCalls = spyOpenTarget(mobActive)
  withMatchMedia(true, () => {
    createPluginClientHostPort(mobIdle).openTarget('screen:builtin:changes/inspector?conv=1', { split: true })
    createPluginClientHostPort(mobActive).openTarget('screen:builtin:changes/inspector?conv=2', { split: true })
  })
  assert.deepEqual(mobIdleCalls, [{ target: 'screen:builtin:changes/inspector?conv=1' }])
  assert.deepEqual(mobActiveCalls, [{ target: 'screen:builtin:changes/inspector?conv=2', split: true }])
})

test('openAgentStandby scopes plugin prefill, resolves duplicate split to primary and honors the narrow-screen panel', () => {
  const target = { kind: 'agent' as const, profileId: 'coder', cwd: '/base', draftScope: { pluginId: 'team', id: 'a' } }
  const b = { ...target, draftScope: { pluginId: 'team', id: 'b' } }
  const store = makeTestStore({ ...projectCatalog('a', 'b'), primaryTarget: target, rightTarget: null })
  const ctx = createPluginClientContext(createPluginClientHostPort(store), 'team', undefined)
  const primaryKey = standbyDraftKey({ panel: 'primary', ...target })
  const reference = { provider: 'docs', kind: 'document', id: 'guide', label: 'Guide' }
  store.uiState.set({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: standbyDraftScopeKey(primaryKey) },
    { text: 'saved', references: [reference], updatedAt: 1 }, { tier: 'session' })
  withMatchMedia(false, () => {
    ctx.openAgentStandby('coder', { ...target, split: true, appendText: 'alpha' })
    ctx.openAgentStandby('coder', { ...b, split: true, appendText: 'beta' })
  })
  assert.deepEqual(store.getRightTarget(), { ...b, draftId: standbyDraftKey({ panel: 'primary', ...b }) })
  assert.equal(getStandbyDraft(primaryKey).text, 'saved\nalpha')
  assert.deepEqual(getStandbyDraft(primaryKey).references, [reference])
  assert.equal(standbyDraftKey({ panel: 'split', ...target }), primaryKey)
  assert.equal(getStandbyDraft(standbyDraftKey({ panel: 'split', ...b })).text, 'beta')
  const narrow = makeTestStore({ ...projectCatalog('a', 'b'), rightTarget: null })
  withMatchMedia(true, () => createPluginClientHostPort(narrow).openAgentStandby('coder', { ...b, split: true, appendText: 'mobile' }))
  assert.deepEqual(narrow.getPrimaryTarget(), { ...b, draftId: standbyDraftKey({ panel: 'primary', ...b }) })
  assert.equal(getStandbyDraft(standbyDraftKey({ panel: 'primary', ...b })).text, 'beta\nmobile')
  assert.equal(getStandbyFocusRequest()?.panel, 'primary')
  assert.deepEqual(getStandbyFocusRequest()?.draftScope, b.draftScope)
  assert.throws(() => ctx.openAgentStandby('coder', { draftScope: { pluginId: '__proto__', id: 'x' } }), /draftScope/)
})

test('a reload restores multiple project drafts without mounting their editors', () => {
  const sessionStorage = createMemoryUiStateStorage()
  const createStore = () => makeTestStore({
    ...projectCatalog('alpha'),
    uiState: new UiStateStore({ sessionStorage, localStorage: null, autoBindUnload: false }),
    profiles: [{ id: 'coder' }], conversations: [summary(1, 'idle')],
  })
  const old = { kind: 'agent' as const, profileId: 'coder', draftScope: { pluginId: 'team', id: 'alpha' }, nodeId: 'remote-1', cwd: '/old' }
  const next = { ...old, cwd: '/next' }
  const other = { ...old, cwd: '/other' }
  const key = (target: typeof old) => standbyDraftKey({ panel: 'primary', ...target })
  const before = createStore()
  const saved = { text: 'work in progress', references: [], updatedAt: 1 }
  const refs = { text: '', references: [{ provider: 'docs', kind: 'document', id: '1', label: 'Guide' }], updatedAt: 2 }
  before.actions.openTarget(old)
  const first = key(old)
  updateStandbyDraft(first, saved)
  before.actions.openTarget(other)
  const second = key(other)
  updateStandbyDraft(second, refs)
  before.actions.openTarget({ kind: 'conversation', conversationId: 1 })
  before.uiState.flushAll()
  assert.deepEqual(before.uiState.scopes({ owner: 'host', key: COMPOSER_DRAFT_KEY }, 'session'), [standbyDraftScopeKey(first), standbyDraftScopeKey(second)])
  before.dispose()
  resetStandbyDrafts()

  const store = createStore()
  assert.equal(key(old), first)
  assert.equal(key(other), second)
  assert.ok(store.getWorkspaceTabs().targetByKey[`agent:draft:${first}`])
  createPluginClientHostPort(store).openAgentStandby('coder', { ...next, onlyIfEmpty: true, appendText: 'suggestion' })
  assert.deepEqual(store.getPrimaryTarget(), { ...next, draftId: standbyDraftKey({ panel: 'primary', ...next }) })
  store.actions.activateWorkspaceTab(`agent:draft:${first}`)
  assert.deepEqual(store.getPrimaryTarget(), { ...old, draftId: first })
  assert.equal(getStandbyDraft(first).text, saved.text)
  store.actions.activateWorkspaceTab(`agent:draft:${second}`)
  assert.deepEqual(store.getPrimaryTarget(), { ...other, draftId: second })
  assert.deepEqual(getStandbyDraft(second).references, refs.references)
  assert.equal(getStandbyDraft(key(next)).text, 'suggestion')
})

test('plugin prefill keeps explicit and project-default drafts separate when their directories coincide', () => {
  const store = makeTestStore({ ...projectCatalog('home'), profiles: [{ id: 'coder' }] })
  const port = createPluginClientHostPort(store)
  const draftScope = { pluginId: 'team', id: 'home' }
  const target = { panel: 'primary' as const, profileId: 'coder', draftScope }
  const first = standbyDraftKey(target)
  updateStandbyDraft(first, { text: 'AAA' })
  const fixed = standbyDraftKey({ ...target, cwd: '/other' })
  updateStandbyDraft(fixed, { text: 'BBB' })
  assert.equal(port.openAgentStandby('coder', { appendText: 'extra' }), true)
  assert.equal(port.openAgentStandby('coder', { cwd: '/other', appendText: 'fixed' }), true)
  store.updateLive(s => ({ ...s, pluginDocs: { 'team/groups': {
    revision: 2, defaultGroupId: 'home', groups: [{ id: 'home', label: 'Home', nodeId: 'local', cwd: '/other' }], byConversation: {},
  } } }))
  assert.equal(port.openAgentStandby('coder', { cwd: '/other', appendText: 'pinned' }), true)
  assert.equal(port.openAgentStandby('coder', { appendText: 'project' }), true)
  assert.equal(port.openAgentStandby('coder', { draftScope: { pluginId: 'team', id: 'missing' }, appendText: 'missing' }), false)
  assert.equal(getStandbyDraft(first).text, 'AAA\nextra\nproject')
  assert.equal(getStandbyDraft(fixed).text, 'BBB\nfixed\npinned')
})

test('插件跨目录预填只写入目标项目目录，左右栏共享同一稿件，恢复同范围的纯附件草稿不重放预填', () => {
  const store = makeTestStore(projectCatalog('one/two'))
  const old = { kind: 'agent' as const, profileId: 'coder', draftScope: { pluginId: 'team', id: 'one/two' }, cwd: '/first' }
  const next = { ...old, cwd: '/next' }
  const oldKey = standbyDraftKey({ ...old, panel: 'split' })
  const uploaded = [{ artifactId: 'file1', name: 'notes.txt', size: 3, mimeType: 'text/plain' }]
  store.actions.openTarget(old, { split: true })
  updateStandbyDraft(oldKey, { uploaded })
  const port = createPluginClientHostPort(store)
  withMatchMedia(false, () => port.openAgentStandby('coder', { ...next, split: true, appendText: 'only next' }))
  assert.deepEqual(store.getRightTarget(), { ...next, draftId: standbyDraftKey({ panel: 'primary', ...next }) })
  assert.equal(getStandbyDraft(standbyDraftKey({ ...next, panel: 'split' })).text, 'only next')
  assert.equal(getStandbyDraft(standbyDraftKey({ ...next, panel: 'primary' })).text, 'only next')
  store.actions.activateRightTab(`a:draft:${oldKey}`)
  assert.deepEqual(store.getRightTarget(), { ...old, draftId: oldKey })
  assert.deepEqual(getStandbyDraft(oldKey).uploaded, uploaded)
  assert.equal(getStandbyDraft(oldKey).text, '')
  assert.equal(getStandbyFocusRequest()?.panel, 'split')
  assert.deepEqual(getStandbyFocusRequest()?.draftScope, old.draftScope)
  assert.equal(store.getRightStage().tabs.length, 2)
  assert.equal(port.openAgentStandby('coder', { ...next, onlyIfEmpty: true, appendText: 'suggestion' }), false)
  assert.equal(getStandbyDraft(standbyDraftKey({ ...next, panel: 'primary' })).text, 'only next')
  assert.deepEqual(store.getRightTarget(), { ...old, draftId: oldKey })
})

test('openAgentStandby：分屏/窄屏退化、幂等草稿与引用、replaceTarget、在途保护与 nodeId/cwd 环境坐标绑定', () => {
  // 1) 幂等追加草稿 + 清空模板 + 聚焦
  const storeDesktop = makeTestStore({ rightTarget: null })
  const desktopCalls = spyOpenTarget(storeDesktop)
  const splitKey = standbyDraftKey({ panel: 'split', profileId: 'notes' })
  updateStandbyDraft(splitKey, { text: 'Initial', templateSession: { template: '{{x}}', values: {} } })
  withMatchMedia(false, () => {
    const port = createPluginClientHostPort(storeDesktop)
    port.openAgentStandby('  notes  ', { split: true, appendText: '[Overview](topics/overview.md)\n', dedupeToken: '(topics/overview.md)' })
    port.openAgentStandby('notes', { split: true, appendText: '[Overview](topics/overview.md)\n', dedupeToken: '(topics/overview.md)' })
    port.openAgentStandby('notes', { split: true, appendText: '[Linked](topics/linked.md)\n', dedupeToken: '(topics/linked.md)' })
  })
  assert.equal(desktopCalls.length, 3)
  assert.deepEqual(desktopCalls[0], { target: { kind: 'agent', profileId: 'notes' }, split: true })
  const splitDraft = getStandbyDraft(splitKey)
  assert.equal(splitDraft.text, 'Initial\n[Overview](topics/overview.md)\n[Linked](topics/linked.md)\n')
  assert.equal(splitDraft.templateSession, undefined)
  assert.deepEqual({ p: getStandbyFocusRequest()?.panel, id: getStandbyFocusRequest()?.profileId, c: getStandbyFocusRequest()?.caret }, { p: 'split', id: 'notes', c: 'end' })

  // 2) 引用去重
  resetStandbyDrafts()
  withMatchMedia(false, () => {
    const port = createPluginClientHostPort(makeTestStore({ rightTarget: null }))
    port.openAgentStandby('notes', { split: true, references: [{ ...workspaceFileRef({ cwd: '/repo' }, 'topics/overview.md'), label: 'Vault Overview' }] })
    port.openAgentStandby('notes', { split: true, references: [{ ...workspaceFileRef({ cwd: '/repo' }, 'topics/overview.md'), label: 'Duplicate Title Ignored' }, { ...workspaceFileRef({ cwd: '/repo' }, 'topics/linked.md'), label: 'Linked Note' }] })
  })
  const stagedRefs = getStandbyDraft(standbyDraftKey({ panel: 'split', profileId: 'notes' }))
  assert.equal(stagedRefs.text, '')
  assert.deepEqual(stagedRefs.references, [{ ...workspaceFileRef({ cwd: '/repo' }, 'topics/overview.md'), label: 'Vault Overview' }, { ...workspaceFileRef({ cwd: '/repo' }, 'topics/linked.md'), label: 'Linked Note' }])

  // 3) replaceTarget 原位替换右舞台待命页
  const splitNav = makeTestStore({ conversations: [summary(99, 'idle')], rightTarget: null })
  splitNav.actions.openTarget({ kind: 'agent', profileId: 'notes' }, { split: true })
  assert.deepEqual(splitNav.getRightStage().tabs.map(rightStageFrameKey), [`a:draft:${standbyDraftKey({ panel: 'split', profileId: 'notes' })}`])
  splitNav.actions.openTarget({ kind: 'conversation', conversationId: 99 }, { split: true, history: 'replace', tabMode: 'pinned', replaceTarget: splitNav.getRightTarget()! })
  assert.deepEqual(splitNav.getRightStage().tabs.map(rightStageFrameKey), ['c:99'])
  assert.equal(splitNav.getRightStage().activeKey, 'c:99')

  // 4) 窄屏退化与在途/已锚定保护
  resetStandbyDrafts()
  const mobIdle = makeTestStore({ rightTarget: null }); const mobIdleCalls = spyOpenTarget(mobIdle)
  const mobActive = makeTestStore({ rightTarget: { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: {} } }); const mobActiveCalls = spyOpenTarget(mobActive)
  withMatchMedia(true, () => {
    createPluginClientHostPort(mobIdle).openAgentStandby('notes', { split: true, appendText: '[A](a.md)\n', dedupeToken: '(a.md)' })
    assert.equal(getStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'notes' })).text, '[A](a.md)\n')
    assert.equal(getStandbyFocusRequest()?.panel, 'primary')
    createPluginClientHostPort(mobActive).openAgentStandby('notes', { split: true, appendText: '[B](b.md)\n', dedupeToken: '(b.md)' })
    assert.equal(getStandbyDraft(standbyDraftKey({ panel: 'split', profileId: 'notes' })).text, '[A](a.md)\n[B](b.md)\n')
    assert.equal(getStandbyFocusRequest()?.panel, 'split')
  })
  assert.deepEqual(mobIdleCalls, [{ target: { kind: 'agent', profileId: 'notes' } }])
  assert.deepEqual(mobActiveCalls, [{ target: { kind: 'agent', profileId: 'notes' }, split: true }])

  resetStandbyDrafts()
  const sendingKey = standbyDraftKey({ panel: 'split', profileId: 'notes' })
  const anchoredKey = standbyDraftKey({ panel: 'primary', profileId: 'coder' })
  updateStandbyDraft(sendingKey, { text: 'Sending...', sending: true })
  updateStandbyDraft(anchoredKey, { text: 'Anchored...', conversationId: 42 })
  withMatchMedia(false, () => {
    const port = createPluginClientHostPort(makeTestStore({ rightTarget: null }))
    port.openAgentStandby('notes', { split: true, appendText: '[C](c.md)\n', dedupeToken: '(c.md)' })
    port.openAgentStandby('coder', { appendText: '[D](d.md)\n', dedupeToken: '(d.md)' })
    assert.equal(getStandbyDraft(sendingKey).text, 'Sending...')
    const pending = updateStandbyDraft(sendingKey, { sending: false, pendingRequest: {
      kind: 'create', requestId: crypto.randomUUID(), submitRequestId: crypto.randomUUID(), init: { profileId: 'notes', nodeId: 'local' },
    } })
    assert.equal(port.openAgentStandby('notes', { appendText: 'late prefill' }), false)
    assert.equal(getStandbyDraft(sendingKey), pending)
    assert.equal(getStandbyDraft(anchoredKey).text, 'Anchored...')
    assert.throws(() => port.openAgentStandby('   '), /No selectable profile is available/)
  })

  // 5) nodeId / cwd 坐标绑定与隔离草稿
  resetStandbyDrafts()
  const envStore = makeTestStore({ rightTarget: null }); const envCalls = spyOpenTarget(envStore)
  withMatchMedia(false, () => {
    const port = createPluginClientHostPort(envStore)
    port.openAgentStandby('coder', { split: true, nodeId: '  win-node-1  ', cwd: ' C:\\work\\repo ' })
    port.openAgentStandby('coder', { nodeId: '   ', cwd: '' })
    port.openAgentStandby('coder', { split: true, nodeId: 'win-node-1', cwd: 'C:\\work\\repo', appendText: 'Install psmux on this node\n', dedupeToken: '(psmux-install)' })
  })
  assert.deepEqual(envCalls, [
    { target: { kind: 'agent', profileId: 'coder', nodeId: 'win-node-1', cwd: 'C:\\work\\repo' }, split: true },
    { target: { kind: 'agent', profileId: 'coder' } },
    { target: { kind: 'agent', profileId: 'coder', nodeId: 'win-node-1', cwd: 'C:\\work\\repo' }, split: true },
  ])
  assert.equal(getStandbyDraft(standbyDraftKey({ panel: 'split', profileId: 'coder', nodeId: 'win-node-1', cwd: 'C:\\work\\repo' })).text, 'Install psmux on this node\n')
  assert.equal(getStandbyDraft(standbyDraftKey({ panel: 'split', profileId: 'coder' })).text, '')
  assert.ok(getStandbyFocusRequest()?.panel === 'split' && getStandbyFocusRequest()?.profileId === 'coder' && getStandbyFocusRequest()?.caret === 'end')

  resetStandbyDrafts()
  const nodeOnlyStore = makeTestStore({ rightTarget: null }); const nodeOnlyCalls = spyOpenTarget(nodeOnlyStore)
  withMatchMedia(false, () => { createPluginClientHostPort(nodeOnlyStore).openAgentStandby('coder', { nodeId: 'lx', appendText: 'Node-only draft\n' }) })
  assert.deepEqual(nodeOnlyCalls, [{ target: { kind: 'agent', profileId: 'coder', nodeId: 'lx' } }])
  assert.equal(getStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'coder', nodeId: 'lx' })).text, 'Node-only draft\n')
})

test('opt-in standby prefill keeps saved, attached, in-flight and anchored drafts untouched', () => {
  const store = makeTestStore(projectCatalog('saved', 'empty', ...Array.from({ length: 6 }, (_, index) => `case-${index}`)))
  const calls = spyOpenTarget(store)
  const ctx = createPluginClientContext(createPluginClientHostPort(store), 'team', 1)
  const options = { onlyIfEmpty: true, appendText: 'Which constraints matter?', references: [{ provider: 'core:conversation', kind: 'conversation', id: '1', label: 'Source' }] }
  const open = (id: string) => ctx.openAgentStandby('coder', { draftScope: { pluginId: 'team', id }, ...options })
  const key = (id: string) => standbyDraftKey({ panel: 'primary', profileId: 'coder', draftScope: { pluginId: 'team', id } })
  const saved = { text: 'saved text', references: [], updatedAt: 1 }
  const address = { owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: standbyDraftScopeKey(key('saved')) }
  store.uiState.set(address, saved, { tier: 'session' })
  assert.equal(open('saved'), false)
  assert.equal(getStandbyDraft(key('saved')).text, '')
  assert.deepEqual(store.uiState.get(address, null, { tier: 'session' }), saved)
  const patches = [
    { text: 'half-written' }, { sending: true }, { conversationId: 7 }, { references: options.references },
    { uploaded: [{ artifactId: 'a', name: 'a.png', mimeType: 'image/png', size: 10 }] }, { inputMeta: { plan: true } },
  ]
  for (const [index, patch] of patches.entries()) {
    const id = `case-${index}`
    const prior = updateStandbyDraft(key(id), patch)
    assert.equal(open(id), false)
    assert.equal(getStandbyDraft(key(id)), prior)
  }
  assert.ok(store.getNotices().some(n => /草稿|draft/i.test(n.title)))
  assert.deepEqual(calls, [])
  assert.ok(!getStandbyFocusRequest())
  assert.equal(open('empty'), true)
  const seeded = getStandbyDraft(key('empty'))
  assert.equal(seeded.text, options.appendText)
  assert.deepEqual(seeded.references, options.references)
  assert.equal(open('empty'), false)
  assert.equal(calls.length, 1)
  assert.equal(getStandbyDraft(key('empty')), seeded)
})
