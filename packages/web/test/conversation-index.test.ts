import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { buildSameTreeWorkspacesMap } from '../src/conversation/workspace-file-url.js'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { conversationIndex } from '../src/lib/conversation-index.js'
import { applyEventFrame, applySnapshot, applyTransientLiveFrame, emptyLiveState } from '../src/lib/live-state.js'
import { buildArchivedOverviewCards, buildOverviewCards, filterOverviewCards, groupOverviewCards, overviewProjectOptions } from '../src/overview/overview-model.js'
import { collectAttentionTrees, summarizeAttentionTrees } from '../src/shell/attention-model.js'
import { directoryAttentionIndex } from '../src/shell/directory-attention-index.js'
import { selectAttentionTrees } from '../src/shell/use-attention-indicator.js'
import { makeConversation, makeTestStore } from './helpers/fixtures.js'

const t = createWebTranslator('en')
const summary = (id: number, fields?: Partial<ConversationSummary>) => makeConversation(id, { createdAt: id, updatedAt: id, cwd: `/work/${id}`, ...fields })
const catalog = (size: number) => Array.from({ length: size }, (_, i) => summary(size - i))
const input = (conversations: ConversationSummary[]) => ({ conversations, profiles: [], plugins: [], background: new Map<number, { active: boolean; summary: string }>(), t })

test('10k summaries share the ID index, isolate streaming frames and only replace one tree/card per change', () => {
  const conversations = catalog(10_000)
  let reads = 0
  for (const c of conversations) {
    const time = c.updatedAt
    Object.defineProperty(c, 'updatedAt', { enumerable: true, get() { reads++; return time } })
  }
  const store = makeTestStore({ conversations, authenticated: false })
  try {
    store.updateLive(s => ({ ...s, seq: 0 }))
    const before = store.getState()
    const trees = selectAttentionTrees(before)
    const cards = () => buildOverviewCards({ conversations: store.getConversationWorkingSet(), background: store.getConversationBackgroundSlice().snapshot.byConversation,
      profiles: store.getProfilesSlice().profiles, plugins: store.getPlugins(), t })
    const initial = cards()
    assert.equal(initial.length, 10_000)
    assert.equal(before.summaryById, conversationIndex(conversations))
    reads = 0
    for (let i = 0; i < 100; i++) {
      store.updateLive(s => applyTransientLiveFrame(s, { live: { conversationId: 3, text: `token ${i}`, tools: [], updatedAt: i } }))
      assert.equal(selectAttentionTrees(store.getState()), trees)
    }
    assert.equal(cards(), initial)
    assert.equal(reads, 0)
    store.updateLive(s => applyEventFrame(s, { seq: 1, event: { type: 'conversation.upsert', conversation: summary(2, { updatedAt: 12_345, status: 'working' }) } }))
    const state = store.getState()
    const nextTrees = selectAttentionTrees(state)
    const next = cards()
    assert.ok(reads < 100, `one update read ${reads} timestamps`)
    assert.equal(before.summaryById.get(2)?.updatedAt, 2)
    assert.equal(state.summaryById.get(2), state.live.conversations[0])
    assert.equal(state.treeWorkspacesByConv, before.treeWorkspacesByConv)
    assert.equal(state.conversationBackground, before.conversationBackground)
    assert.equal(nextTrees.filter((tree, i) => tree !== trees[i]).length, 1)
    assert.equal(next[0]?.root.id, 2)
    const reused = new Set(initial)
    assert.equal(next.filter(card => reused.has(card)).length, 9_999)
    const scoped = buildOverviewCards({ ...input(state.live.conversations), includeRoot: c => c.id === 3 })
    assert.deepEqual(scoped.map(c => c.root.id), [3])
    const lightweight = initial.map(({ root, profileLabel, bucket }) => ({ root, profileLabel, bucket, token: root.id }))
    const options = overviewProjectOptions(lightweight)
    assert.equal(options.length, 10_000)
    assert.equal(groupOverviewCards(lightweight, 'project', t)[0]!.cards[0]!.token, 10_000)
  } finally { store.dispose() }
})

test('ordered immutable event updates, no-op snapshots, additions, removals and reparenting preserve unaffected cards', () => {
  const first = [summary(1), summary(2), summary(3, { parentConversationId: 1 }), summary(4, { pinned: true })]
  const snapshot = { seq: 0, bootId: 'boot', conversations: first, pendingAsks: [], plugins: [], ui: [] }
  let state = applySnapshot(emptyLiveState(), snapshot)
  assert.equal(applySnapshot(state, { ...snapshot, conversations: structuredClone(first) }).conversations, state.conversations)
  assert.equal(applyEventFrame(state, { seq: 1, event: { type: 'conversation.upsert', conversation: summary(1) } }).conversations, state.conversations)
  const ctx = input(state.conversations)
  const cards = () => buildOverviewCards({ ...ctx, conversations: state.conversations })
  const initial = cards(), stable = initial.find(c => c.root.id === 4)
  const upsert = (conversation: ConversationSummary) => {
    state = applyEventFrame(state, { seq: state.seq + 1, event: { type: 'conversation.upsert', conversation } })
  }
  upsert(summary(5, { parentConversationId: 3, status: 'blocked', updatedAt: 2 }))
  assert.deepEqual([...conversationIndex(state.conversations).keys()], [4, 3, 5, 2, 1])
  assert.equal(cards().find(c => c.root.id === 2), initial.find(c => c.root.id === 2))
  assert.equal(cards()[0]?.targetConversationId, 5)
  upsert(summary(3, { parentConversationId: 2, pinned: true, updatedAt: 10 }))
  assert.deepEqual(cards()[0]?.tree.members.map(member => member.id), [3, 5, 2])
  assert.equal(cards().find(c => c.root.id === 4), stable)
  state = applyEventFrame(state, { seq: state.seq + 1, event: { type: 'conversation.deleted', conversationId: 2 } })
  assert.equal(conversationIndex(state.conversations).has(2), false)
  assert.deepEqual(cards()[0]?.tree.members.map(member => member.id), [3, 5])
  assert.equal(cards().find(c => c.root.id === 4), stable)
  assert.deepEqual(cards(), buildOverviewCards(input(structuredClone(state.conversations))))
})

test('activity mutations, viewed children, project recency, visibility and archived roots respect complete trees', () => {
  const ctx = input([summary(7, { parentConversationId: 6, status: 'working' }), summary(6, { tags: [ARCHIVED_TAG] }),
    summary(5, { ownedBy: 'helmx', status: 'error' }), summary(4, { parentConversationId: 2 }), summary(3), summary(2), summary(1)])
  const initial = buildOverviewCards(ctx)
  const initialTrees = collectAttentionTrees(ctx)
  ctx.background.set(4, { active: true, summary: 'busy' })
  const trees = collectAttentionTrees(ctx)
  const active = buildOverviewCards(ctx)
  assert.equal(trees.filter((tree, i) => tree !== initialTrees[i]).length, 1)
  assert.equal(active.find(c => c.root.id === 3), initial.find(c => c.root.id === 3))
  const directory = { byConversation: new Map([[2, { id: 'p', label: 'P' }], [5, { id: 'p', label: 'P' }]]) }
  const stats = directoryAttentionIndex(directory, trees, ctx.background, new Set())
  assert.equal(directoryAttentionIndex(directory, trees, ctx.background, new Set()), stats)
  assert.equal(stats.recent.get('p'), 4)
  assert.equal(stats.attention.get('p')?.totalCount, 2)
  const viewed = new Set([4])
  const filtered = directoryAttentionIndex(directory, trees, ctx.background, viewed)
  assert.equal(filtered.recent, stats.recent)
  assert.deepEqual(filtered.attention.get('p'), summarizeAttentionTrees(trees.filter(tree => directory.byConversation.has(tree.root.id)), ctx.background, viewed))
  assert.equal(filtered.attention.get('p')?.runningCount, 0)
  ctx.background.get(4)!.summary = 'changed'
  assert.equal(buildOverviewCards(ctx).find(c => c.root.id === 2)?.backgroundSummary, 'changed')
  ctx.background.delete(4)
  assert.deepEqual(buildOverviewCards(ctx), initial)
  const scoped = buildOverviewCards({ ...ctx, includeRoot: c => c.id === 2 })
  assert.deepEqual(scoped.map(c => c.tree.members.map(member => member.id)), [[4, 2]])
  assert.deepEqual(collectAttentionTrees(ctx).map(tree => tree.root.id), [5, 3, 2, 1])
  const archived = buildArchivedOverviewCards(ctx)
  assert.deepEqual(archived.map(c => c.tree.members.map(member => member.id)), [[7, 6]])
  assert.deepEqual(buildArchivedOverviewCards(ctx, new Set([6])), archived)
  assert.deepEqual(buildArchivedOverviewCards(ctx, new Set([7])), [])
  assert.equal(filterOverviewCards(archived, { bucket: 'archived', profileId: '', nodeId: '', query: '#7' })[0]?.targetConversationId, 7)
  assert.equal(buildArchivedOverviewCards({ ...ctx, includeRoot: () => false }).length, 0)
  const hidden = { ...ctx, profiles: [{ id: 'assistant', managedByPlugin: 'demo' }] }
  assert.equal(buildArchivedOverviewCards(hidden).length, 0)
  assert.equal(buildOverviewCards(hidden).length, 0)
})

test('store upserts re-evaluate scoped badge membership, compacting and doc removal', () => {
  const store = makeTestStore({ conversations: [summary(2), summary(1)], uiContributions: [{ pluginId: 'demo', surface: 'workbench.panel',
    spec: { id: 'work', label: 'Work', badge: { doc: 'tasks', byConversationField: 'tasks' }, scope: { tags: ['match'] } } }],
    pluginDocs: { 'demo/tasks': { tasks: { 1: { count: 1, tone: 'accent', footerText: 'Active' } } } } })
  const background = store.getConversationBackgroundSlice
  const update = (fields: Partial<ConversationSummary>) => store.updateLive(s => applyEventFrame({ ...s, seq: 0 }, { seq: 1, event: { type: 'conversation.upsert', conversation: summary(1, fields) } }))
  try {
    assert.equal(background().badgeDocs.length, 0)
    update({ tags: ['match'] })
    assert.equal(background().snapshot.byConversation.get(1)?.summary, 'Active')
    const trees = selectAttentionTrees(store.getState())
    store.updateLive(s => ({ ...s, pluginDocs: { 'demo/other': 1 } }))
    assert.equal(background().snapshot.unknown, true)
    assert.equal(selectAttentionTrees(store.getState())[0], trees[0])
    update({ contextUsage: { tokens: 1, compacting: true } })
    assert.equal(background().badgeDocs.length, 0)
    assert.equal(background().snapshot.byConversation.get(1)?.summary, 'Compacting context')
    update({})
    assert.equal(background().snapshot.byConversation.size, 0)
  } finally { store.dispose() }
})


test('incremental tree and workspace projections match cold snapshots through topology and visibility edits', () => {
  const store = makeTestStore({ conversations: catalog(40), authenticated: false })
  try {
    store.updateLive(s => ({ ...s, seq: 0 }))
    const stableWorkspaces = store.getState().treeWorkspacesByConv.get(40)
    const stableTree = selectAttentionTrees(store.getState())[0]
    const changes = [
      summary(3, { parentConversationId: 1 }), summary(4, { parentConversationId: 3, nodeId: 'remote' }),
      summary(5, { parentConversationId: 4, cwd: '' }), summary(6, { parentConversationId: 5, status: 'working' }),
      summary(3, { parentConversationId: 2, cwd: '/root/b' }), 2, summary(2, { tags: [ARCHIVED_TAG] }),
      summary(2), summary(3, { parentConversationId: 6 }), summary(4, { parentConversationId: 3, status: 'error' }),
      3, summary(4), summary(1, { createdAt: 30, pinned: true }), summary(5, { contextUsage: { tokens: 1, compacting: true } }), 5,
    ]
    for (const change of changes) {
      store.updateLive(s => applyEventFrame(s, { seq: s.seq + 1, event: typeof change === 'number'
        ? { type: 'conversation.deleted', conversationId: change } : { type: 'conversation.upsert', conversation: change } }))
      const state = store.getState()
      // The scoped consumer can run before the global selector on a commit.
      const scoped = buildOverviewCards({ conversations: state.live.conversations, profiles: state.profilesSlice.profiles,
        plugins: state.live.plugins, background: state.conversationBackground.snapshot.byConversation, t, includeRoot: c => c.id === 40 })
      assert.deepEqual(scoped.map(card => card.root.id), [40])
      const trees = selectAttentionTrees(state)
      const cold = structuredClone(state.live.conversations)
      assert.deepEqual(trees, collectAttentionTrees({ ...input(cold), background: state.conversationBackground.snapshot.byConversation }))
      assert.equal(trees[0], stableTree)
      const workspaces = buildSameTreeWorkspacesMap(cold.map(c => ({ id: c.id, cwd: c.cwd ?? '', nodeId: c.nodeId ?? 'local',
        ...(c.parentConversationId === undefined ? {} : { parentConversationId: c.parentConversationId }) })))
      assert.deepEqual(state.treeWorkspacesByConv, workspaces)
      assert.equal(state.treeWorkspacesByConv.get(40), stableWorkspaces)
    }
  } finally { store.dispose() }
})
