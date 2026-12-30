import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { RECENT_CONVERSATION_ROOTS, type ConversationSummary, type HelmxEvent } from '@helmx/protocol/browser'
import { recentAssistantId } from '../src/assistant/personal.js'
import { applyEventFrame, applySnapshot, applyTransientLiveDeltaFrame, applyTransientLiveFrame } from '../src/lib/live-state.js'
import { makeAsk, makeConversation, makeEntry, makeProfile, makeSnapshot } from './helpers/fixtures.js'
import { groupDirectoryFixture } from './helpers/overview-harness.js'
import { disposeTestStores, makeTestStore, type TestStoreOverrides } from './helpers/store.js'

afterEach(disposeTestStores)

function setup(options?: TestStoreOverrides) {
  const store = makeTestStore(options)
  store.updateLive(live => ({ ...live, seq: 0 }))
  const send = (event: HelmxEvent) => store.updateLive(live => applyEventFrame(live, { seq: live.seq + 1, event }))
  const version = () => store.getState().conversationQueryVersion
  return { store, send, version }
}

test('查询版本与同批根、子会话和审批原子发布，支持手动推进', () => {
  const { store, send, version } = setup()
  const initial = version()
  const published: number[] = []
  store.zustand.subscribe(state => {
    published.push(state.conversationQueryVersion)
    assert.equal(state.summaryById.get(2)?.parentConversationId, 1)
    assert.equal(state.pendingAsksByConv.has(2), published.length === 1)
  })
  store.runInBatch(() => {
    send({ type: 'conversation.upsert', conversation: makeConversation(1) })
    store.runInBatch(() => send({ type: 'conversation.upsert', conversation: makeConversation(2, { parentConversationId: 1 }) }))
    send({ type: 'ask.upsert', ask: makeAsk({ conversationId: 2 }) })
    assert.deepEqual(published, [])
  })
  send({ type: 'ask.resolved', askId: 'ask-1', status: 'superseded', answers: {} })
  store.commit({ conversationQueryVersion: store.getState().conversationQueryVersion + 1 })
  store.runInBatch(() => {
    store.commit({ conversationQueryVersion: version() + 1 })
    store.patchCatalog({ profiles: [makeProfile({ name: 'Reviewer' })] })
  })
  assert.deepEqual(published, [initial + 1, initial + 2, initial + 3, initial + 4])
})

test('单条增量与整表替换均识别排序、分组、检索和子树活动变化', () => {
  const root = makeConversation(1)
  let child = makeConversation(2, { parentConversationId: 1 })
  const { store, send, version } = setup({ conversations: [child, root] })
  for (const patch of [
    { touchedAt: 15 }, { updatedAt: 20 }, { stateChangeSeq: 2 }, { title: 'Renamed' }, { profileId: 'reviewer' }, { cwd: '/workspace' },
    { nodeId: 'remote' }, { hasGroupMembership: true }, { inDefaultGroup: true }, { status: 'working' }, { doing: 'read: running' },
    { quiet: true }, { contextUsage: { tokens: 10, compacting: true } }, { status: 'blocked' }, { pendingAskCount: 1 },
    { pendingAskSince: 15 }, { pinned: true }, { unread: true }, { status: 'error' }, { lastError: 'new failure' },
    { parentConversationId: undefined }, { ownedBy: 'helmx' }, { tags: ['tag'] },
  ] satisfies Partial<ConversationSummary>[]) {
    const before = version()
    child = { ...child, ...patch }
    send({ type: 'conversation.upsert', conversation: child })
    assert.equal(version(), before + 1, Object.keys(patch).join(','))
  }
  const before = version()
  store.updateLive(live => ({ ...live, conversations: [{ ...root, title: 'Changed' }, child] }))
  store.updateLive(live => ({ ...live, conversations: structuredClone(live.conversations) }))
  assert.equal(version(), before + 1)
  send({ type: 'conversation.deleted', conversationId: child.id })
  assert.equal(version(), before + 2)
})

test('流式文本、工具输出、条目和用量变化不推进查询版本', () => {
  const root = makeConversation(1, { status: 'working', doing: 'read: running' })
  const { store, send, version } = setup({ conversations: [root] })
  const before = version()
  store.updateLive(s => applyTransientLiveFrame(s, { live: {
    conversationId: 1, text: 'a', rev: 1, updatedAt: 20,
    tools: [{ callId: 'r', toolName: 'read', status: 'running', result: 'output' }],
  } }))
  store.updateLive(s => applyTransientLiveDeltaFrame(s, { delta: { conversationId: 1, baseRev: 1, rev: 2, updatedAt: 21, text: [1, 'b'] } }))
  send({ type: 'conversation.entry', conversationId: 1, entry: makeEntry() })
  send({ type: 'conversation.upsert', conversation: { ...root, tags: [], contextUsage: { tokens: 123 }, lastEntryId: 10 } })
  assert.equal(store.getConversationLive(1)?.text, 'ab')
  assert.equal(version(), before)
})

test('稀疏工作集按最近交流保留 64 个普通根，同时保留运行子树和按更新时间解析的助手入口', () => {
  const { store, send } = setup({ primaryTarget: { kind: 'overview' } })
  const roots = Array.from({ length: RECENT_CONVERSATION_ROOTS }, (_, i) =>
    makeConversation(i + 1, { touchedAt: 2000 - i, updatedAt: 3000 + i, inDefaultGroup: true }))
  const shortcut = makeConversation(101, { touchedAt: 10, updatedAt: 9000, inDefaultGroup: true })
  const evicted = makeConversation(102, { touchedAt: 11, updatedAt: 8000 })
  const parent = makeConversation(103)
  const child = makeConversation(104, { status: 'working', parentConversationId: parent.id })
  const snapshot = makeSnapshot({ conversationCoverage: 'sparse', conversations: [shortcut, evicted, parent, child, ...roots] })
  store.observeConversationSnapshot(snapshot, snapshot.conversations)
  store.updateLive(s => applySnapshot(s, snapshot))
  const expected = new Set([...roots, shortcut, parent, child].map(c => c.id))
  assert.deepEqual(new Set(store.getState().summaryById.keys()), expected)
  assert.equal(recentAssistantId(store.getState()), shortcut.id)
  assert.equal(store.isConversationKnownDeleted(evicted.id), false)
  send({ type: 'conversation.upsert', conversation: { ...evicted, touchedAt: 4000 } })
  expected.delete(roots.at(-1)!.id)
  expected.add(evicted.id)
  assert.deepEqual(new Set(store.getState().conversationList.map(c => c.id)), expected)
  assert.equal(recentAssistantId(store.getState()), shortcut.id)
})

test('稀疏快照、工作集外的删除与恢复及无回放重连均可推进版本', () => {
  const { store, send, version } = setup()
  const snap = makeSnapshot({ conversationCoverage: 'sparse', conversations: Array.from({ length: RECENT_CONVERSATION_ROOTS }, (_, i) => makeConversation(i + 1)) })
  const initial = version()
  store.runInBatch(() => {
    store.observeConversationSnapshot(snap, snap.conversations)
    store.updateLive(s => applySnapshot(s, snap))
    store.setKernelBootId(snap.bootId)
  })
  assert.equal(version(), initial + 1)
  const retained = store.getConversationWorkingSet()
  store.observeConversationSnapshot(snap, retained)
  assert.equal(version(), initial + 2)
  const cold = makeConversation(900, { parentConversationId: 1 })
  store.updateLive(live => ({ ...live, conversations: [...retained, cold] }))
  assert.equal(store.getConversationSummary(cold.id), undefined)
  assert.equal(version(), initial + 3)
  store.runInBatch(() => {
    send({ type: 'conversation.deleted', conversationId: cold.id })
    store.observeConversationDeletion(cold.id, 2)
  })
  assert.equal(version(), initial + 4)
  store.observeConversationUpsert(cold.id, 3)
  assert.equal(version(), initial + 5)
  store.setSseConnected(false)
  store.setSseConnectionMeta({ ssePhase: 'reconnecting', sseReconnectAttempt: 1 })
  store.setSseConnected(true)
  store.setSseConnected(true)
  assert.equal(version(), initial + 6)
})

test('按插件贡献追踪冷会话徽标和分组目录，忽略其他文档', () => {
  const fixture = groupDirectoryFixture()
  const pluginId = fixture.plugins[0]!.id
  const { store, send, version } = setup(fixture)
  const initial = version()
  store.updateLive(live => ({ ...live, uiContributions: [...live.uiContributions,
    { pluginId, surface: 'workbench.panel', spec: { id: 'runs', label: 'Runs', scope: { conversationIds: [900] },
      badge: { doc: 'badges', byConversationField: 'byConversation' } } },
  ] }))
  assert.equal(version(), initial + 1)
  const doc = (name: string, value: unknown) => send({ type: 'plugin.doc.updated', doc: { pluginId, name, value } })
  doc('logs', { revision: 1 })
  assert.equal(version(), initial + 1)
  doc('badges', { byConversation: { 900: { tone: 'accent', count: 1 } } })
  assert.equal(store.getConversationBackgroundSlice().badgeDocs.length, 0)
  doc('roster', { revision: 3, groups: [], membership: 'session' })
  assert.equal(version(), initial + 3)
  store.patchCatalog({ profiles: [makeProfile()] })
  store.actions.syncPlugins([])
  assert.equal(version(), initial + 5)
  store.updateLive(live => ({ ...live, pluginDocs: { [`${pluginId}/badges`]: {} } }))
  assert.equal(version(), initial + 5)
})
