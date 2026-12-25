import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { act, type ComponentType } from 'react'
import { PluginClientContext } from '@helmx/plugin-client'
import { beforeAll, beforeEach, test } from 'vitest'
import { createBuiltinHostHarness, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { actClick, buttonByText, ensureHappyDom, mustQuery, resetHappyDom } from './helpers/dom-harness.js'
import { deferred, makeConversation, makePlugin } from './helpers/fixtures.js'
import { importCompiledPluginClient } from './helpers/plugin-namespace.js'

ensureHappyDom()
const pluginId = 'builtin:collaboration'
const scope = { pluginId: 'builtin:projects', id: 'alpha' }
const dialog = () => mustQuery(document.body, '[role="dialog"]')
const worktreeId = 'node:/repo/review #5'
let Changes: ComponentType<Record<string, unknown>>
let Results: ComponentType<{ scope: typeof scope; directoryDoc: string; compact: boolean; jump: (target: string) => void }>
beforeAll(async () => {
  mountSharedPluginNamespaces({ realHooks: true })
  const root = fileURLToPath(new URL('../../plugins/src/collaboration/client', import.meta.url))
  const client = await importCompiledPluginClient(pluginId, root, 'results.tsx')
  Results = client.RecentResults as typeof Results
  const changes = fileURLToPath(new URL('../../plugins/src/changes/client', import.meta.url))
  Changes = (await importCompiledPluginClient('builtin:changes', changes, 'slots.tsx')).ReportChangesSlot as typeof Changes
})
beforeEach(() => resetHappyDom())

function fixture() {
  const jumps: string[] = []
  const props = { scope, directoryDoc: 'directory', compact: false, jump: (target: string) => jumps.push(target) }
  const state = {
    revision: { revision: 1 }, directory: { revision: 1, byConversation: { 2: scope.id } },
    delay: undefined as Promise<void> | undefined, count: 11, delivery: 'pending', active: true,
  }
  const h = createBuiltinHostHarness({ pluginId, locale: 'zh-CN', conversations: [makeConversation(2, { cwd: '/repo/review #5' })],
    plugins: [makePlugin({ id: 'builtin:changes', enabled: true }), makePlugin({ id: 'builtin:worktree', enabled: true, actions: ['list_worktrees', 'inspect_worktree'] })],
    onAction: async (plugin, action, input) => {
      if (plugin === 'builtin:worktree' && action === 'list_worktrees') return {
        worktrees: [{ id: worktreeId, nodeId: 'node', branch: 'review', path: '/repo/review #5', status: state.active ? 'active' : 'removed', createdAt: 1, parentConversationId: 2 }],
      }
      assert.equal(plugin, pluginId)
      assert.equal(action, 'dispatches')
      assert.equal(input.orderBy, 'resultAt')
      const cursor = input.afterResult as { createdAt: number } | undefined
      const tasks = Array.from({ length: state.count }, (_, i) => ({
        dispatchId: i.toString(16).padStart(32, '0'), targetConversationId: 2, sourceConversationId: 1, scope,
        status: 'result', text: `任务 ${i}`, worktreeId: i === 1 ? worktreeId : undefined,
        reports: [{ kind: 'result', dispatchId: i.toString(16).padStart(32, '0'), summary: input.preview ? `结果 ${i}。` : `结果 ${i}。${'细节'.repeat(110)}\n全文结束`, createdAt: 1700000000000 - i,
          delivery: i === 0 ? state.delivery : 'stored', recipientConversationId: state.delivery === 'delivered' && !i ? 3 : undefined,
          error: !i && state.delivery === 'pending' ? 'Recipient busy' : undefined, entryId: !i ? 21 : undefined }],
      })).filter(task => (!input.dispatchId || task.dispatchId === input.dispatchId) && state.directory.byConversation[2] === scope.id
        && (!cursor || task.reports[0]!.createdAt < cursor.createdAt) && (input.scope as typeof scope).id === scope.id)
      const offset = Number(input.offset ?? 0)
      await state.delay
      return { total: tasks.length, dispatches: tasks.slice(offset, offset + Number(input.limit)) }
    },
  })
  const changes = { ...h.ctx, pluginId: 'builtin:changes' }
  h.port.slots = {
    collectItems: target => target === `${pluginId}/result-changes` && h.port.getPluginsSnapshot().plugins.some(p => p.id === changes.pluginId)
      ? [{ pluginId: changes.pluginId, contributionId: 'report-changes', spec: { id: 'report-changes', target, client: { module: 'slots.tsx', export: 'ReportChangesSlot' } } }] : [],
    renderItem: (_, { slotProps }) => <PluginClientContext.Provider value={changes}><Changes {...slotProps} /></PluginClientContext.Provider>,
  }
  h.port.getPluginDocValue = key => key === `${scope.pluginId}/directory` ? state.directory : key === `${pluginId}/revision` ? state.revision : undefined
  const listeners = new Set<() => void>()
  h.port.subscribePluginDoc = (_, listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }
  const refresh = (member?: string) => act(async () => {
    if (member) state.directory = { revision: state.directory.revision + 1, byConversation: { 2: member } }
    else state.revision = { revision: state.revision.revision + 1 }
    for (const listener of listeners) listener()
  })
  return { ...h, jumps, props, state, refresh }
}

test('首页最多显示三条，详情读取完整结果并随投递状态刷新，所有定位经由 jump', async () => {
  const h = fixture()
  await h.withMount(<Results {...h.props} />, async ({ container }) => {
    assert.deepEqual(h.logs.actions.map(a => a.input), [{ scope, orderBy: 'resultAt', preview: true, limit: 3 }])
    assert.equal(container.querySelectorAll('[role="listitem"]').length, 3)
    assert.match(container.textContent!, /最近回报11.*查看全部.*回报待投递.*回报已保存/)
    assert.doesNotMatch(container.textContent!, /全文结束/)
    await actClick(buttonByText(container, /结果 0。/))
    assert.match(dialog().textContent!, /回报待投递.*Recipient busy.*结果 0。.*\n全文结束/)
    assert.doesNotMatch(dialog().textContent!, /已送达|查看改动/)
    h.state.delivery = 'delivered'
    await h.refresh()
    assert.match(dialog().textContent!, /已送达 #3/)
    assert.doesNotMatch(dialog().textContent!, /Recipient busy/)
    await actClick(buttonByText(dialog(), '查看原文'))
    assert.ok(!document.querySelector('[role="dialog"]'))
    await actClick(buttonByText(container, /结果 2。/))
    assert.doesNotMatch(dialog().textContent!, /查看原文|已送达|查看改动/)
    await actClick(buttonByText(dialog(), '打开目标会话'))
    assert.deepEqual(h.jumps, ['conversation:2?entry=21', 'conversation:2'])
    assert.deepEqual(h.logs.screens, [])
    assert.ok(h.logs.actions.every(a => a.actionId === 'dispatches'))
    await actClick(buttonByText(container, '查看全部'))
    assert.equal(dialog().querySelectorAll('[role="listitem"]').length, 10)
  })
})

test('紧凑入口只有计数按钮，列表按页读取，返回保留页码，总数减少后回首页，零时隐藏', async () => {
  const h = fixture()
  await h.withMount(<Results {...h.props} compact />, async ({ container }) => {
    assert.equal(container.textContent, '最近回报 11')
    assert.equal(container.querySelectorAll('button').length, 1)
    await actClick(buttonByText(container, '最近回报 11'))
    await actClick(mustQuery(dialog(), '[aria-label="下一页"]'))
    assert.deepEqual(h.logs.actions.at(-1)?.input, { scope, orderBy: 'resultAt', afterResult: { createdAt: 1699999999991, dispatchId: '9'.padStart(32, '0') }, preview: true, limit: 10 })
    await actClick(buttonByText(dialog(), /结果 10。/))
    assert.match(dialog().textContent!, /回报已保存.*结果 10。/)
    await actClick(buttonByText(dialog(), '返回回报列表'))
    assert.match(dialog().textContent!, /结果 10。/)
    h.state.count = 1
    await h.refresh()
    assert.match(dialog().textContent!, /结果 0。/)
    h.state.count = 0
    await h.refresh()
    assert.equal(container.textContent, '')
    assert.ok(!document.querySelector('[role="dialog"]'))
  })
})

test('目录移出即时撤下详情，切换项目丢弃迟到结果，再次进入不复活弹窗', async () => {
  const h = fixture()
  await h.withMount(<Results {...h.props} />, async ({ container, rerender }) => {
    await actClick(buttonByText(container, /结果 0。/))
    const delayed = deferred<void>()
    h.state.delay = delayed.promise
    await h.refresh('other')
    assert.doesNotMatch(document.body.textContent!, /结果 0。/)
    assert.ok(!document.querySelector('[role="dialog"]'))
    await h.refresh(scope.id)
    h.state.delay = undefined
    await rerender(<Results {...h.props} scope={{ ...scope, id: 'beta' }} />)
    await act(async () => delayed.resolve())
    assert.equal(container.textContent, '')
    await rerender(<Results {...h.props} />)
    assert.match(container.textContent!, /结果 0。/)
    assert.ok(!document.querySelector('[role="dialog"]'))
  })
})

test('只在有证据的详情检查登记状态，改动入口只打开仍有效的关联改动，能力消失即撤下', async () => {
  const h = fixture()
  await h.withMount(<Results {...h.props} />, async ({ container, rerender }) => {
    assert.equal(h.logs.actions.length, 1)
    await actClick(buttonByText(container, /结果 1。/))
    await actClick(buttonByText(dialog(), '查看改动'))
    assert.deepEqual(h.jumps, [`screen:builtin:changes/inspector?${new URLSearchParams({ wt: worktreeId })}`])
    await actClick(buttonByText(container, /结果 1。/))
    h.state.active = false
    await actClick(buttonByText(dialog(), '查看改动'))
    assert.equal(h.jumps.length, 1)
    assert.equal(h.logs.notices.at(-1)?.message, '关联工作树已不可用')
    assert.doesNotMatch(dialog().textContent!, /查看改动/)
    await actClick(buttonByText(dialog(), '打开目标会话'))
    h.state.active = true
    await actClick(buttonByText(container, /结果 1。/))
    assert.match(dialog().textContent!, /查看改动/)
    const snapshot = { ...h.port.getPluginsSnapshot(), plugins: [] }
    h.port.getPluginsSnapshot = () => snapshot
    await rerender(<Results {...h.props} />)
    assert.doesNotMatch(dialog().textContent!, /查看改动/)
    assert.ok(h.logs.actions.every(a => a.actionId === 'dispatches' || a.actionId === 'list_worktrees'))
    await rerender(<></>)
    assert.ok(!document.querySelector('[role="dialog"]'))
  })
})
