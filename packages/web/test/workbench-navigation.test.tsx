import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act } from 'react'
import { afterEach, test, vi } from 'vitest'
import {
  ConversationPreview, createPluginClientContext, PluginClientContext, PluginClientHostContext, ScreenParamsContext,
  useConversationComparison, useConversationLink, usePluginClientHost, usePluginContext,
  useWorkbenchNavigation, type WorkbenchNavigation,
} from '@helmx/plugin-client'
import type { PluginUiContribution } from '@helmx/protocol/browser'
import { setConversationFormDirty } from '../src/conversation/composer-dirty.js'
import { createPluginClientHostPort } from '../src/lib/plugin-client-host.js'
import { applyTransientLiveFrame } from '../src/lib/live-state.js'
import { formatLocationHash, parseLocationHash } from '../src/lib/url-hash-model.js'
import { openConversationLink } from '../src/lib/workbench-navigation.js'
import { ensureHappyDom, mockMatchMedia, resetHappyDom } from './helpers/dom-harness.js'
import { deferred, makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import { withStoreRoot } from './helpers/host-store.js'

ensureHappyDom()
afterEach(() => resetHappyDom())

const pluginId = 'demo:teams'
const tab = `plugin:${pluginId}/board`
const panel = { kind: 'workbench' as const, conversationId: 1, tab }
const primaryTarget = { kind: 'conversation' as const, conversationId: 1 }
const fixture = {
  primaryTarget, conversations: [makeConversation(1), makeConversation(2)], plugins: [makePlugin({ id: pluginId })],
  uiContributions: [
    { pluginId, surface: 'workbench.panel', spec: { id: 'board', label: 'Board', client: { module: 'client.js', export: 'Board' } } },
    { pluginId, surface: 'screen', spec: { id: 'docs', label: 'Docs', client: { module: 'client.js', export: 'Docs' } } },
  ] satisfies PluginUiContribution[],
}

function bind(store: ReturnType<typeof makeTestStore>, conversationId = 1, isSplit?: boolean) {
  return createPluginClientHostPort(store).workbenchNavigation!({ pluginId, tab, conversationId, isSplit }).getSnapshot
}

test('未指定面板时只恢复本会话仍可用的最近标签，保留参数，关闭后回到产物', () => {
  const store = makeTestStore(fixture)
  const { openRightWorkbench, closeRightTab, collapseRightStage, activateRightTab } = store.actions
  const artifacts = { ...panel, tab: 'artifacts' }
  const original = { ...panel, params: { page: 'docs' } }
  openRightWorkbench(artifacts)
  openRightWorkbench(original)
  collapseRightStage()
  openRightWorkbench()
  assert.deepEqual(store.getLocationState().rightFrame, original)
  openRightWorkbench({ ...panel, conversationId: 2, params: { page: 'other' } })
  openRightWorkbench({ conversationId: 1 })
  assert.deepEqual(store.getLocationState().rightFrame, original)
  activateRightTab(`wb:2:${tab}`)
  closeRightTab('wb:1:artifacts')
  openRightWorkbench({ conversationId: 1 })
  assert.deepEqual(store.getLocationState().rightFrame, original)
  activateRightTab(`wb:2:${tab}`)
  closeRightTab(`wb:1:${tab}`)
  openRightWorkbench({ conversationId: 1 })
  assert.deepEqual(store.getLocationState().rightFrame, artifacts)
  assert.equal(store.getRightStage().tabs.length, 2)
  store.actions.closeRightStage()
  openRightWorkbench(original)
  store.actions.closeRightStage()
  store.actions.expandRightStage()
  assert.deepEqual(store.getRightStage().tabs, [artifacts])
})

test('收起再打开相对主会话的工作台短链接，编辑器和预览参数保持原样', () => {
  const frame = { kind: 'workbench' as const, tab, params: { page: 'docs' } }
  const key = `wb:primary:${tab}`
  const store = makeTestStore({ ...fixture, rightStage: { tabs: [frame], activeKey: key, mru: [key] } })
  store.setWorkspaceTabDynamicMeta(key, { dirty: true }, 'split')
  const before = store.getRightStage()
  store.actions.collapseRightStage()
  store.actions.openRightWorkbench({ conversationId: 1 })
  assert.equal(store.getRightStage(), before)
  store.actions.openRightWorkbench({ conversationId: 1, tab: 'artifacts' })
  assert.deepEqual(store.getRightStage().tabs[0], frame)
  store.actions.openRightWorkbench({ conversationId: 1, tab })
  assert.equal(store.getRightStage().activeKey, key)
  assert.equal(store.getRightStage().tabs.length, 2)
  assert.deepEqual(store.getLocationState().rightFrame, frame)
  assert.equal(store.getState().rightTabMeta.get(key)?.dirty, true)
})

test.each(['插件停用', '会话移出可见范围'])('工作台不恢复不可用的面板（%s）', reason => {
  const store = makeTestStore(fixture)
  store.actions.openRightWorkbench(panel)
  store.actions.collapseRightStage()
  const board = fixture.uiContributions[0]!
  if (reason === '插件停用') store.updateLive(prev => ({ ...prev, plugins: [makePlugin({ id: pluginId, enabled: false })] }))
  else store.updateLive(prev => ({ ...prev, uiContributions: [{
    ...board, spec: { ...board.spec, visibleFor: { doc: 'members', byConversationField: 'byId' } },
  }], pluginDocs: { [`${pluginId}/members`]: { byId: { 2: 'team' } } } }))
  store.actions.openRightWorkbench({ conversationId: 1 })
  assert.deepEqual(store.getLocationState().rightFrame, { ...panel, tab: 'artifacts' })
})

test('首入判断读取实时状态，只有宽屏空白右栏能打开，不抢焦点，不订阅消息流', async t => {
  let wide = false
  const media = mockMatchMedia(query => wide && query.includes('min-width: 1024px'))
  t.onTestFinished(media.restore)
  const store = makeTestStore(fixture)
  const ctx = createPluginClientContext(createPluginClientHostPort(store), pluginId, 1)
  let view!: WorkbenchNavigation
  let renders = 0
  function Probe() { view = useWorkbenchNavigation('board'); renders++; return <input /> }
  await withStoreRoot(store, <PluginClientContext.Provider value={ctx}><Probe /></PluginClientContext.Provider>, async ({ container }) => {
    const { openIfEmpty, toggle } = view
    assert.ok(!view.canCompare && !openIfEmpty())
    wide = true
    await act(async () => media.notify())
    assert.ok(view.canCompare && !view.active)
    const before = renders
    for (let i = 0; i < 10; i++) act(() => store.updateLive(s => applyTransientLiveFrame(s, {
      live: { conversationId: 1, text: `token ${i}`, tools: [], updatedAt: 1000 + i },
    })))
    assert.equal(renders, before)
    act(() => store.actions.setActiveModal({ kind: 'shortcuts' }))
    assert.ok(!openIfEmpty())
    act(() => store.actions.setActiveModal(null))
    const overlay = document.createElement('div')
    overlay.setAttribute('role', 'dialog')
    container.append(overlay)
    assert.ok(!openIfEmpty())
    overlay.remove()
    act(() => setConversationFormDirty('workbench-probe', true, 1))
    try { assert.ok(!openIfEmpty()) } finally { act(() => setConversationFormDirty('workbench-probe', false, 1)) }
    act(() => store.actions.openTarget('conversation:2'))
    assert.ok(!view.canCompare && !openIfEmpty())
    act(toggle)
    assert.equal(store.getRightStage().tabs.length, 0)
    act(() => store.actions.openTarget('conversation:1'))
    const input = container.querySelector('input')!
    input.focus()
    act(() => { assert.ok(openIfEmpty()); assert.ok(!openIfEmpty()) })
    assert.ok(document.activeElement === input)
    assert.ok(view.active && view.canCompare && view.toggle === toggle && view.openIfEmpty === openIfEmpty)
    assert.equal(store.getFocusedPanel(), 'primary')
    assert.deepEqual(store.getRightStage().tabs, [panel])
    act(toggle)
    assert.ok(!view.active && !openIfEmpty())
    assert.equal(formatLocationHash(store.getLocationState()), '#/c/1')
    act(toggle)
    assert.ok(view.active)
    assert.equal(store.getFocusedPanel(), 'split')
  })
})

test('工作台和带条目锚点的会话保留平级标签，主区同一会话只聚焦，锁定时提示且不篡改来源', t => {
  t.onTestFinished(mockMatchMedia(q => q.includes('min-width: 1024px')).restore)
  const store = makeTestStore(fixture)
  const ctx = createPluginClientContext(createPluginClientHostPort(store), pluginId, 1, undefined, 'preview')
  const header = bind(store)
  const board = bind(store, 1, true)
  const other = bind(store, 2)
  const { toggle } = header()
  assert.ok(!board().canCompare && !other().canCompare)
  toggle()
  assert.ok(board().active && board().canCompare && !other().active)
  store.actions.setScreenParams({ page: 'docs' }, { split: true })
  const original = { ...panel, params: { page: 'docs' } }
  ctx.openSplitScreen('conversation:2?entry=37')
  const secondary = { kind: 'conversation' as const, conversationId: 2, entryId: 37 }
  assert.deepEqual(store.getRightStage().tabs, [original, secondary])
  assert.deepEqual(parseLocationHash(formatLocationHash(store.getLocationState())).rightFrame, secondary)
  assert.deepEqual(store.getNavSlice().highlightedEntry, { conversationId: 2, entryId: 37 })
  assert.ok(!other().canCompare && !board().canCompare && header().canCompare)
  store.actions.setRightLocked(true)
  assert.ok(!header().canCompare)
  toggle()
  assert.match(store.getNotices().at(-1)!.title, /Unlock/)
  assert.deepEqual(store.getLocationState().rightFrame, secondary)
  store.actions.setRightLocked(false)
  toggle()
  assert.deepEqual(store.getLocationState().rightFrame, original)
  assert.equal(store.getRightStage().tabs.length, 2)
  ctx.openSplitScreen('conversation:1?entry=41')
  assert.equal(store.getFocusedPanel(), 'primary')
  assert.deepEqual(store.getNavSlice().highlightedEntry, { conversationId: 1, entryId: 41 })
  assert.deepEqual(parseLocationHash(formatLocationHash(store.getLocationState())).primaryTarget, { ...primaryTarget, entryId: 41 })
  assert.deepEqual(store.getRightStage().tabs, [original, secondary])
  store.actions.setRightLocked(true)
  store.actions.openTarget('conversation:2')
  assert.ok(!other().active && board().active && !board().canCompare)
  other().toggle()
  assert.deepEqual(store.getLocationState().rightFrame, original)
  store.actions.setRightLocked(false)
  assert.ok(!board().active && !board().canCompare && other().canCompare)
  store.actions.openTarget('conversation:1')
  assert.deepEqual(store.getLocationState().rightFrame, original)
  assert.ok(board().active && board().canCompare)
  ctx.openArtifact('art', { conversationId: 2, mode: 'pinned' })
  assert.deepEqual(store.getLocationState().rightFrame, { kind: 'artifact', artifactId: 'art', conversationId: 2 })
  ctx.openArtifact('art', { conversationId: 2, mode: 'modal' })
  assert.deepEqual(store.getActiveModal(), { kind: 'artifact', artifactId: 'art', conversationId: 2 })
})

test('刷新和历史恢复无 right 的场景不补开，分屏有草稿或已放大时不能对照', t => {
  t.onTestFinished(mockMatchMedia(q => q.includes('min-width: 1024px')).restore)
  const timing = vi.spyOn(performance, 'getEntriesByType').mockReturnValue([{ type: 'reload' } as PerformanceNavigationTiming])
  try {
    const reloaded = makeTestStore(fixture)
    assert.ok(!bind(reloaded)().openIfEmpty())
    reloaded.actions.openTarget('conversation:2')
    assert.ok(bind(reloaded, 2)().openIfEmpty())
  } finally { timing.mockRestore() }
  const first = makeTestStore(fixture)
  first.uiState.flushAll()
  const store = makeTestStore({ ...fixture, uiState: first.uiState })
  const header = bind(store)
  assert.ok(!header().openIfEmpty())
  store.actions.openTarget('conversation:2')
  store.navActions.applyExternalLocation(parseLocationHash('#/c/1'))
  assert.ok(!header().openIfEmpty())
  store.actions.openRightConversation(2)
  assert.ok(!header().openIfEmpty())
  store.actions.setRightMaximized(true)
  assert.ok(!header().canCompare)
  store.actions.setRightMaximized(false)
  setConversationFormDirty('secondary', true, 2)
  try { assert.ok(!header().canCompare) } finally { setConversationFormDirty('secondary', false, 2) }
  store.setWorkspaceTabDynamicMeta('c:2', { dirty: true }, 'split')
  assert.ok(!header().canCompare)
  store.setWorkspaceTabDynamicMeta('c:2', null, 'split')
  assert.ok(header().canCompare)
  store.actions.openTarget('screen:demo:teams/docs')
  const screen = createPluginClientHostPort(store).workbenchNavigation!({ pluginId, tab, isSplit: false })
  assert.ok(screen.getSnapshot().canCompare && !screen.getSnapshot().openIfEmpty())
})

test('面板缺失或可见范围变化时不消耗首入机会', t => {
  t.onTestFinished(mockMatchMedia(q => q.includes('min-width: 1024px')).restore)
  const store = makeTestStore({ ...fixture, uiContributions: [] })
  const { openIfEmpty } = bind(store)()
  assert.ok(!openIfEmpty())
  const panel = fixture.uiContributions[0]!
  store.updateLive(prev => ({ ...prev, uiContributions: [{
    ...panel, spec: { ...panel.spec, visibleFor: { doc: 'members', byConversationField: 'byId' } },
  }], pluginDocs: { [`${pluginId}/members`]: { byId: { 2: 'team' } } } }))
  assert.ok(!openIfEmpty())
  assert.equal(store.getRightStage().tabs.length, 0)
  store.updateLive(prev => ({ ...prev, pluginDocs: { [`${pluginId}/members`]: { byId: { 1: 'team' } } } }))
  assert.ok(openIfEmpty())
})


test('重复打开对照会话时复用有草稿的右栏，原文定位仍生效', t => {
  t.onTestFinished(mockMatchMedia(q => q.includes('min-width: 1024px')).restore)
  const store = makeTestStore(fixture)
  const ctx = createPluginClientContext(createPluginClientHostPort(store), pluginId, 1)
  store.actions.openTarget('conversation:2')
  store.actions.openTarget('conversation:1')
  ctx.openSplitScreen('conversation:2')
  setConversationFormDirty('right-draft', true, 2)
  try {
    assert.ok(!bind(store)().canCompare)
    ctx.openScreen('conversation:2?entry=32')
    assert.deepEqual(store.getPrimaryTarget(), primaryTarget)
    assert.deepEqual(store.getLocationState().rightFrame, { kind: 'conversation', conversationId: 2, entryId: 32 })
    assert.deepEqual(store.getNavSlice().highlightedEntry, { conversationId: 2, entryId: 32 })
    assert.equal(store.getFocusedPanel(), 'split')
  } finally { setConversationFormDirty('right-draft', false, 2) }
})

test('选择目标前右栏被锁定或视口变窄时，后台右栏草稿不会强制开启对照', t => {
  let wide = true
  t.onTestFinished(mockMatchMedia(q => wide && q.includes('min-width: 1024px')).restore)
  for (const locked of [true, false]) {
    wide = true
    const store = makeTestStore({ ...fixture, conversations: [...fixture.conversations, makeConversation(3)] })
    store.actions.openRightConversation(2)
    const release = store.registerConversationEditor(2, 'split', () => true)
    store.actions.openTarget('conversation:3')
    assert.deepEqual(store.getState().rememberedRightConversationIds, [2])
    assert.ok(bind(store, 3)().canCompare)
    if (locked) {
      store.actions.openRightWorkbench({ conversationId: 1, tab })
      store.actions.setRightLocked(true)
    } else wide = false
    openConversationLink(store, 2, 42)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2, entryId: 42 })
    assert.equal(store.getNavSlice().rightLocked, locked)
    assert.deepEqual(store.getRightStage().tabs, locked ? [panel] : [])
    release()
  }
})

test('锁定的覆盖层和最大化右栏无损收起，主区的原文能立即看到', t => {
  let wide = false
  t.onTestFinished(mockMatchMedia(q => wide && q.includes('min-width: 1024px')).restore)
  for (wide of [false, true]) {
    const store = makeTestStore(fixture)
    store.actions.openRightWorkbench({ conversationId: 1, tab })
    store.actions.setRightLocked(true)
    if (wide) store.actions.setRightMaximized(true)
    const ctx = createPluginClientContext(createPluginClientHostPort(store), pluginId, 1)
    assert.ok(!bind(store, 1, true)().canCompare)
    ctx.openScreen('conversation:2?entry=32')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2, entryId: 32 })
    assert.ok(store.getNavSlice().rightLocked && !store.getNavSlice().rightOpen)
    assert.deepEqual(store.getRightStage().tabs, [panel])
  }
})

test('预览内插件沿当前路径打开会话，明确进入工作区时才退出预览', async () => {
  const store = makeTestStore(fixture)
  const host = createPluginClientHostPort(store)
  const closed: boolean[] = []
  let link!: ReturnType<typeof useConversationLink>
  let ctx!: ReturnType<typeof usePluginContext>
  function Probe() {
    link = useConversationLink()
    ctx = usePluginContext()
    return null
  }
  host.conversationPane = function Page({ conversationId, entryId, askId, staged }) {
    const port = usePluginClientHost()
    return staged && <PluginClientContext.Provider value={createPluginClientContext(port, pluginId, conversationId)}>
      <div data-page={conversationId} data-entry={entryId} data-ask={askId}><Probe /></div>
    </PluginClientContext.Provider>
  }
  const page = () => document.querySelector<HTMLElement>('[data-page]')?.dataset
  const initial = store.getLocationState()
  await withStoreRoot(store, <PluginClientHostContext.Provider value={host}>
    <ConversationPreview conversationId={2} view="chat" title="Source" onClose={leaving => closed.push(!!leaving)} />
  </PluginClientHostContext.Provider>, async () => {
    const fromSource = link
    const original = ctx
    act(() => link('conversation:3?entry=17'))
    assert.equal(page()?.page, '3')
    assert.equal(page()?.entry, '17')
    assert.deepEqual(store.getLocationState(), initial)
    act(() => { fromSource('conversation:4'); original.openWorkbench('board') })
    assert.equal(page()?.page, '3', 'a late result from a hidden page cannot replace the active page')
    act(() => link('conversation:2'))
    assert.equal(page()?.page, '2')
    act(() => { fromSource('conversation:4'); original.openWorkbench('board') })
    assert.equal(page()?.page, '2')
    assert.deepEqual(store.getLocationState(), initial)
    assert.deepEqual(closed, [])
    act(() => link('conversation:3', { tabMode: 'pinned', askId: 'no-longer-pending' }))
    assert.throws(() => link('conversation:3', { draft: { text: '' } }), /draft requires/)
    assert.deepEqual(closed, [])
    act(() => ctx.openWorkbench('board', { item: '7' }))
    assert.deepEqual(store.getLocationState().rightFrame, { ...panel, conversationId: 2, params: { item: '7' } })
    assert.deepEqual(closed, [true])
  })
})

test('预览中的工作区导航保留显式目标，拒绝预填、挂起和已关闭的来源不能带走预览', async () => {
  const store = makeTestStore(fixture)
  const host = createPluginClientHostPort(store)
  const closed: boolean[] = []
  const targets: unknown[] = []
  host.openTarget = (target, options, onNavigate) => { targets.push([target, options]); onNavigate?.() }
  host.openAgentStandby = profile => profile === 'accepted'
  let ctx!: ReturnType<typeof usePluginContext>
  host.conversationPane = function Page({ conversationId }) {
    ctx = createPluginClientContext(usePluginClientHost(), pluginId, conversationId)
    return null
  }
  const render = (key: string, suspended = false) => <PluginClientHostContext.Provider value={host}>
    <ConversationPreview key={key} conversationId={2} title="Source" view="chat" suspended={suspended} onClose={leaving => closed.push(!!leaving)} />
  </PluginClientHostContext.Provider>
  await withStoreRoot(store, render('first'), async ({ rerender }) => {
    const saved = ctx
    assert.equal(ctx.openAgentStandby('refused'), false)
    await rerender(render('first', true))
    act(() => saved.openScreen('models'))
    assert.deepEqual(targets, [])
    assert.deepEqual(closed, [])
    await rerender(render('first'))
    act(() => ctx.openSplitScreen('screen:demo:teams/docs', { tabMode: 'pinned' }))
    assert.deepEqual(targets, [['screen:demo:teams/docs', { split: true, tabMode: 'pinned' }]])
    assert.deepEqual(closed, [true])
    await rerender(render('second'))
    assert.equal(saved.openAgentStandby('accepted'), false)
    assert.equal(ctx.openAgentStandby('accepted'), true)
    assert.deepEqual(closed, [true, true])
  })
})

test('插件替换标签等待关闭守卫，拒绝后预览保持打开', async () => {
  const store = makeTestStore(fixture)
  const host = createPluginClientHostPort(store)
  const source = `screen:${pluginId}/docs`
  store.actions.openTarget(source)
  const key = store.getWorkspaceTabs().strip.activeKey
  let ctx!: ReturnType<typeof usePluginContext>
  host.conversationPane = function Page() {
    ctx = createPluginClientContext(usePluginClientHost(), pluginId, 2)
    return null
  }
  const closed: boolean[] = []
  await withStoreRoot(store, <PluginClientHostContext.Provider value={host}>
    <ConversationPreview conversationId={2} title="Source" view="chat" onClose={leaving => closed.push(!!leaving)} />
  </PluginClientHostContext.Provider>, async () => {
    act(() => ctx.openScreen('conversation:tag:missing'))
    for (const accept of [false, true]) {
      const gate = deferred<boolean>()
      store.registerWorkspaceTabCloseGuard(key, () => gate.promise, 'primary')
      act(() => ctx.openScreen('conversation:3', { replaceTarget: source }))
      assert.deepEqual(closed, [])
      await act(async () => gate.resolve(accept))
      assert.deepEqual(closed, accept ? [true] : [])
    }
  })
})

test('通用会话链接按调用来源和点击时的布局对照，面板无须提供标识', async t => {
  let wide = true
  const media = mockMatchMedia(q => wide && q.includes('min-width: 1024px'))
  t.onTestFinished(media.restore)
  const store = makeTestStore(fixture)
  const host = createPluginClientHostPort(store)
  const ctx = createPluginClientContext(host, pluginId, 1)
  let link!: ReturnType<typeof useConversationLink>
  let compare!: boolean
  function Probe() {
    link = useConversationLink()
    compare = useConversationComparison()
    return null
  }
  const render = (isSplit: boolean) => (
    <PluginClientContext.Provider value={ctx}>
      <ScreenParamsContext.Provider value={{ isSplit, params: {}, setParams() {} }}><Probe /></ScreenParamsContext.Provider>
    </PluginClientContext.Provider>
  )
  await withStoreRoot(store, render(false), async ({ rerender }) => {
    assert.ok(compare)
    act(() => store.actions.openRightWorkbench({ conversationId: 1, tab }))
    await rerender(render(true))
    assert.ok(compare)
    assert.ok(!host.workbenchNavigation!({ pluginId: 'other', conversationId: 1, isSplit: true }).getSnapshot().canCompare)
    act(() => link('conversation:2?entry=45', { tabMode: 'preview' }))
    assert.ok(!compare)
    assert.equal(store.getRightStage().previewKey, 'c:2')
    assert.deepEqual(store.getLocationState().rightFrame, { kind: 'conversation', conversationId: 2, entryId: 45 })
    act(() => store.actions.openRightWorkbench({ conversationId: 1, tab }))
    assert.ok(compare)
    const saved = link
    act(() => setConversationFormDirty('comparison', true, 2))
    try { assert.ok(!compare) } finally { act(() => setConversationFormDirty('comparison', false, 2)) }
    assert.ok(compare)
    act(() => store.actions.setRightLocked(true))
    assert.ok(!compare)
    act(() => saved('conversation:1?entry=22'))
    assert.deepEqual(store.getLocationState().rightFrame, panel)
    assert.equal(store.getFocusedPanel(), 'primary')
    act(() => store.actions.setRightLocked(false))
    assert.ok(compare)
    wide = false
    await act(async () => media.notify())
    assert.ok(!compare)
    act(() => saved('conversation:1?entry=23'))
    assert.ok(!store.getRightOpen())
    assert.equal(store.getRightStage().tabs.length, 2)
    assert.equal(formatLocationHash(store.getLocationState()), '#/c/1?entry=23')
  })
})
