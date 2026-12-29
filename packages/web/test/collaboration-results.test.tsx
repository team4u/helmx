import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { collaboration as pluginId, loadCollaborationClient } from './collaboration-fixture.js'
import { act, type ComponentType } from 'react'
import { PluginClientContext } from '@helmx/plugin-client'
import { beforeAll, beforeEach, test } from 'vitest'
import { createBuiltinHostHarness, importBuiltinClientModule } from './helpers/builtin-clients.js'
import { actClick, buttonByText, ensureHappyDom, mustQuery, resetHappyDom } from './helpers/dom-harness.js'
import { deferred, makeConversation, makePlugin } from './helpers/fixtures.js'

ensureHappyDom()
const scope = { pluginId: 'builtin:projects', id: 'alpha' }
const dialog = () => mustQuery(document.body, '[role="dialog"]')
const openResults = (container: ParentNode) => actClick(buttonByText(container, /^最近回报 \d+$/))
const worktreeId = 'node:/repo/review #5'
let Changes: ComponentType<Record<string, unknown>>
let Results: ComponentType<{ scope: typeof scope; directoryDoc: string; jump: (target: string) => void }>
beforeAll(async () => {
  const client = await loadCollaborationClient('results.tsx')
  Results = client.RecentResults as typeof Results
  Changes = (await importBuiltinClientModule('builtin:changes', 'slots.tsx')).ReportChangesSlot as typeof Changes
})
beforeEach(() => resetHappyDom())

type Participants = {
  sourceConversationId: number; targetConversationId: number; ownerConversationId?: number
  scope?: typeof scope; sourceScope?: typeof scope; targetScope?: typeof scope; ownerScope?: typeof scope
}
const beta = { ...scope, id: 'beta' }
const unrelated = { sourceConversationId: 6, targetConversationId: 3, scope: beta, ownerConversationId: 6, ownerScope: beta }
const local: Participants = { sourceConversationId: 1, targetConversationId: 2, ownerConversationId: 1, scope, ownerScope: scope }
function fixture(routes?: Participants[], pointMembership = false) {
  const jumps: string[] = []
  const props = { scope, directoryDoc: 'directory', jump: (target: string) => jumps.push(target) }
  const state = {
    revision: { revision: 1 }, directory: { revision: 1, byConversation: { 1: scope.id, 2: scope.id, 3: 'beta', 4: 'gamma', 6: 'beta' } },
    delay: undefined as Promise<void> | undefined, count: routes?.length ?? 11, delivery: 'pending', active: true,
  }
  const h = createBuiltinHostHarness({ pluginId, locale: 'zh-CN', conversations: [makeConversation(2, { cwd: '/repo/review #5' }), makeConversation(3), makeConversation(5)],
    plugins: [makePlugin({ id: 'builtin:changes', enabled: true }), makePlugin({ id: 'builtin:worktree', enabled: true, actions: ['list_worktrees', 'inspect_worktree'] })],
    onAction: async (plugin, action, input) => {
      if (plugin === 'builtin:worktree' && action === 'list_worktrees') return {
        worktrees: [{ id: worktreeId, nodeId: 'node', branch: 'review', path: '/repo/review #5', status: state.active ? 'active' : 'removed', createdAt: 1, parentConversationId: 2 }],
      }
      assert.equal(plugin, pluginId)
      if (action === 'work_detail') assert.equal(input.resultOnly, true)
      else { assert.equal(action, 'work'); assert.equal(input.orderBy, 'resultAt') }
      const cursor = input.afterResult as { createdAt: number } | undefined
      const tasks = Array.from({ length: state.count }, (_, i) => ({
        workId: i.toString(16).padStart(32, '0'), ...(routes?.[i] ?? local),
        reportId: `report-${i}`, revision: 1, phase: 'review', reportAt: 1700000000000 - i, summary: `结果 ${i}。`,
        delivery: i === 0 ? state.delivery : 'stored', recipientConversationId: state.delivery === 'delivered' && !i ? 3 : undefined, text: `任务 ${i}`, worktreeId: i === 1 ? worktreeId : undefined,
        reports: [{ ...(routes?.[i] ?? local), reportId: `report-${i}`, kind: 'result', revision: 1, workId: i.toString(16).padStart(32, '0'), summary: action === 'work' ? `结果 ${i}。` : `结果 ${i}。${'细节'.repeat(110)}\n全文结束`, createdAt: 1700000000000 - i,
          delivery: i === 0 ? state.delivery : 'stored', recipientConversationId: state.delivery === 'delivered' && !i ? 3 : undefined,
          error: !i && state.delivery === 'pending' ? 'Recipient busy' : undefined, entryId: !i ? 21 : undefined }],
      })).filter(task => (!input.workId || task.workId === input.workId) && (routes || state.directory.byConversation[2] === scope.id)
        && (!cursor || task.reports[0]!.createdAt < cursor.createdAt) && (input.scope as typeof scope).id === scope.id)
      const offset = Number(input.offset ?? 0)
      await state.delay
      if (action === 'work_detail') return tasks[0]
      return { total: tasks.length, items: tasks.slice(offset, offset + Number(input.limit)).map(({ reports, text, worktreeId, ...work }) => work), unavailable: [] }
    },
  })
  const changes = { ...h.ctx, pluginId: 'builtin:changes' }
  h.port.slots = {
    collectItems: target => target === `${pluginId}/result-changes` && h.port.getPluginsSnapshot().plugins.some(p => p.id === changes.pluginId)
      ? [{ pluginId: changes.pluginId, contributionId: 'report-changes', spec: { id: 'report-changes', target, client: { module: 'slots.tsx', export: 'ReportChangesSlot' } } }] : [],
    renderItem: (_, { slotProps }) => <PluginClientContext.Provider value={changes}><Changes {...slotProps} /></PluginClientContext.Provider>,
  }
  const compactDirectory = () => ({ revision: state.directory.revision, groups: [], membership: 'session' as const })
  let published = pointMembership ? compactDirectory() : state.directory
  h.port.getPluginDocValue = key => key === `${scope.pluginId}/directory` ? published : key === `${pluginId}/revision` ? state.revision : undefined
  h.port.readGroupMemberships = async ({ conversationIds }) => ({ items: conversationIds.map(conversationId => ({
    conversationId, status: 'known', groupId: (state.directory.byConversation as Record<number, string>)[conversationId] ?? null,
  })) })
  const listeners = new Set<() => void>()
  h.port.subscribePluginDoc = (_, listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }
  const refresh = (members?: Record<number, string>) => act(async () => {
    if (members) state.directory = { revision: state.directory.revision + 1, byConversation: { ...state.directory.byConversation, ...members } }
    else state.revision = { revision: state.revision.revision + 1 }
    if (members) published = pointMembership ? compactDirectory() : state.directory
    for (const listener of listeners) listener()
  })
  return { ...h, jumps, props, state, refresh }
}

test('打开回报后按页读取，详情读取完整结果并随投递状态刷新', async () => {
  const h = fixture()
  await h.withMount(<Results {...h.props} />, async ({ container }) => {
    assert.deepEqual(h.logs.actions.map(a => a.input), [{ scope, orderBy: 'resultAt', limit: 0 }])
    await openResults(container)
    assert.equal(dialog().querySelectorAll('[role="listitem"]').length, 10)
    assert.match(dialog().textContent!, /回报待投递.*回报已保存/)
    assert.doesNotMatch(dialog().textContent!, /全文结束/)
    await actClick(buttonByText(dialog(), /结果 0。/))
    assert.match(dialog().textContent!, /回报待投递.*Recipient busy.*结果 0。.*\n全文结束/)
    assert.doesNotMatch(dialog().textContent!, /已送达|查看改动/)
    h.state.delivery = 'delivered'
    await h.refresh()
    assert.match(dialog().textContent!, /已送达 #3/)
    assert.doesNotMatch(dialog().textContent!, /Recipient busy/)
    await actClick(buttonByText(dialog(), '查看原文'))
    assert.ok(!document.querySelector('[role="dialog"]'))
    await openResults(container)
    await actClick(buttonByText(dialog(), /结果 2。/))
    assert.doesNotMatch(dialog().textContent!, /查看原文|已送达|查看改动/)
    await actClick(buttonByText(dialog(), '打开目标会话'))
    assert.deepEqual(h.jumps, ['conversation:2?entry=21', 'conversation:2'])
    assert.deepEqual(h.logs.screens, [])
    assert.ok(h.logs.actions.every(a => a.actionId === 'work' || a.actionId === 'work_detail'))
    await openResults(container)
    assert.equal(dialog().querySelectorAll('[role="listitem"]').length, 10)
  })
})

test('混合回报逐条核对发出、接收和交接方，翻页时排除无关或已迁出的结果', async () => {
  const outgoing = { sourceConversationId: 1, sourceScope: scope, targetConversationId: 3, targetScope: beta, ownerConversationId: 1, ownerScope: scope }
  const incoming = { sourceConversationId: 3, sourceScope: beta, targetConversationId: 2, targetScope: scope, ownerConversationId: 3, ownerScope: beta }
  const takeover = { ...unrelated, ownerConversationId: 1, ownerScope: scope }
  const h = fixture([
    outgoing, unrelated, incoming, takeover,
    { ...outgoing, targetConversationId: 4 }, { ...takeover, ownerConversationId: 4 },
    { ...takeover, ownerConversationId: undefined }, { ...outgoing, targetScope: undefined, targetConversationId: 5 },
    { ...incoming, targetScope: { ...scope, pluginId: 'unrelated' } }, unrelated, local,
  ])
  await h.withMount(<Results {...h.props} />, async ({ container }) => {
    await openResults(container)
    assert.match(dialog().textContent!, /结果 0。.*结果 2。/)
    assert.doesNotMatch(dialog().textContent!, /结果 1。/)
    await actClick(buttonByText(dialog(), /结果 0。/))
    assert.match(dialog().textContent!, /结果 0。.*\n全文结束/)
    await actClick(buttonByText(dialog(), '返回回报列表'))
    assert.deepEqual(Array.from(dialog().querySelectorAll('[role="listitem"]'), row => row.textContent?.match(/结果 (\d+)。/)?.[1]), ['0', '2', '3', '7'])
    await actClick(buttonByText(dialog(), /结果 3。/))
    assert.match(dialog().textContent!, /负责人 #1.*结果 3。/)
    await actClick(buttonByText(dialog(), '返回回报列表'))
    await actClick(mustQuery(dialog(), '[aria-label="下一页"]'))
    assert.match(dialog().textContent!, /结果 10。/)
    assert.deepEqual(h.logs.actions.at(-1)?.input.afterResult, { createdAt: 1699999999991, workId: '9'.padStart(32, '0') })
  })
})

test('发出项目按原发起人归属显示，交接项目只认当前负责人，详情也要复核', async () => {
  const sent = { sourceConversationId: 1, sourceScope: scope, targetConversationId: 3, targetScope: beta, ownerConversationId: 5 }
  const received = { scope: beta, sourceConversationId: 6, targetConversationId: 3, ownerConversationId: 2, ownerScope: scope }
  const routes: Participants[] = [sent, received, local]
  const h = fixture(routes)
  await h.withMount(<Results {...h.props} />, async ({ container }) => {
    await openResults(container)
    assert.match(dialog().textContent!, /结果 0。.*结果 1。/)
    await h.refresh({ 1: 'gamma', 6: 'gamma' })
    assert.doesNotMatch(dialog().textContent!, /结果 0。/)
    await actClick(buttonByText(dialog(), /结果 1。/))
    assert.match(dialog().textContent!, /任务 1/)
    await h.refresh({ 2: 'gamma' })
    assert.ok(!document.querySelector('[role="dialog"]'))
    assert.doesNotMatch(document.body.textContent!, /结果 1。|任务 1/)
    await h.refresh({ 2: scope.id })
    await openResults(container)
    routes[1] = { ...received, ownerConversationId: 5, ownerScope: undefined }
    await actClick(buttonByText(dialog(), /结果 1。/))
    assert.ok(!document.querySelector('[role="dialog"]'))
    assert.doesNotMatch(document.body.textContent!, /任务 1|全文结束/)
  })
})

test('整页被过滤时仍可按原始游标翻到有效回报', async () => {
  const h = fixture([...Array<Participants>(10).fill(unrelated), local])
  await h.withMount(<Results {...h.props} />, async ({ container }) => {
    assert.doesNotMatch(container.textContent!, /结果 \d+。/)
    await openResults(container)
    assert.doesNotMatch(dialog().textContent!, /结果 \d+。/)
    await actClick(mustQuery(dialog(), '[aria-label="下一页"]'))
    assert.match(dialog().textContent!, /结果 10。/)
  })
})

test('紧凑入口只有计数按钮，列表按页读取，返回保留页码，总数减少后回首页，零时隐藏', async () => {
  const h = fixture()
  await h.withMount(<Results {...h.props} />, async ({ container }) => {
    assert.equal(container.textContent, '最近回报 11')
    assert.equal(container.querySelectorAll('button').length, 1)
    await actClick(buttonByText(container, '最近回报 11'))
    await actClick(mustQuery(dialog(), '[aria-label="下一页"]'))
    assert.deepEqual(h.logs.actions.at(-1)?.input, { scope, orderBy: 'resultAt', afterResult: { createdAt: 1699999999991, workId: '9'.padStart(32, '0') }, limit: 10 })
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

test.each([false, true])('目录移出即时撤下详情，切换项目丢弃迟到结果，再次进入不复活弹窗（按需归属=%s）', async pointMembership => {
  const h = fixture(undefined, pointMembership)
  await h.withMount(<Results {...h.props} />, async ({ container, rerender }) => {
    await openResults(container)
    await actClick(buttonByText(dialog(), /结果 0。/))
    const delayed = deferred<void>()
    h.state.delay = delayed.promise
    await h.refresh({ 2: 'other' })
    assert.doesNotMatch(document.body.textContent!, /结果 0。/)
    assert.ok(!document.querySelector('[role="dialog"]'))
    await h.refresh({ 2: scope.id })
    h.state.delay = undefined
    await rerender(<Results {...h.props} scope={{ ...scope, id: 'beta' }} />)
    await act(async () => delayed.resolve())
    assert.equal(container.textContent, '')
    await rerender(<Results {...h.props} />)
    assert.match(container.textContent!, /最近回报 11/)
    assert.ok(!document.querySelector('[role="dialog"]'))
  })
})

test('只在有证据的详情检查登记状态，改动入口只打开仍有效的关联改动，能力消失即撤下', async () => {
  const h = fixture()
  await h.withMount(<Results {...h.props} />, async ({ container, rerender }) => {
    assert.equal(h.logs.actions.length, 1)
    await openResults(container)
    await actClick(buttonByText(dialog(), /结果 1。/))
    await actClick(buttonByText(dialog(), '查看改动'))
    assert.deepEqual(h.jumps, [`screen:builtin:changes/inspector?${new URLSearchParams({ wt: worktreeId })}`])
    await openResults(container)
    await actClick(buttonByText(dialog(), /结果 1。/))
    h.state.active = false
    await actClick(buttonByText(dialog(), '查看改动'))
    assert.equal(h.jumps.length, 1)
    assert.equal(h.logs.notices.at(-1)?.message, '关联工作树已不可用')
    assert.doesNotMatch(dialog().textContent!, /查看改动/)
    await actClick(buttonByText(dialog(), '打开目标会话'))
    h.state.active = true
    await openResults(container)
    await actClick(buttonByText(dialog(), /结果 1。/))
    assert.match(dialog().textContent!, /查看改动/)
    const snapshot = { ...h.port.getPluginsSnapshot(), plugins: [] }
    h.port.getPluginsSnapshot = () => snapshot
    await rerender(<Results {...h.props} />)
    assert.doesNotMatch(dialog().textContent!, /查看改动/)
    assert.ok(h.logs.actions.every(a => a.actionId === 'work' || a.actionId === 'work_detail' || a.actionId === 'list_worktrees'))
    await rerender(<></>)
    assert.ok(!document.querySelector('[role="dialog"]'))
  })
})
