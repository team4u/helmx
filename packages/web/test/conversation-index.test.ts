import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { buildSameTreeWorkspacesMap } from '../src/conversation/workspace-file-url.js'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { conversationIndex } from '../src/lib/conversation-index.js'
import { applyEventFrame, applySnapshot, applyTransientLiveFrame, emptyLiveState } from '../src/lib/live-state.js'
import { cardFromTree } from '../src/overview/overview-model.js'
import { archiveQueryResponse } from './helpers/overview-harness.js'
import { collectAttentionTrees, summarizeAttentionTrees } from '../src/shell/attention-model.js'
import { directoryAttentionIndex } from '../src/shell/directory-attention-index.js'
import { mergeActivityConversations, selectAttentionTrees } from '../src/shell/use-attention-indicator.js'
import { makeConversation, makeTestStore } from './helpers/fixtures.js'

const t = createWebTranslator('en')
const summary = (id: number, fields?: Partial<ConversationSummary>) => makeConversation(id, { createdAt: id, updatedAt: id, cwd: `/work/${id}`, ...fields })
const catalog = (size: number) => Array.from({ length: size }, (_, i) => summary(size - i))
const input = (conversations: ConversationSummary[]) => ({ conversations, profiles: [], plugins: [], background: new Map<number, { active: boolean; summary: string }>() })

test('sparse activity readers share the same merged catalog until a retained summary changes', () => {
  const live = catalog(1000)
  const retained = summary(1200, { status: 'blocked' })
  const merged = mergeActivityConversations(live, [retained])
  assert.ok(mergeActivityConversations(live, [live[0]!, retained]) === merged)
  const updated = mergeActivityConversations(live, [{ ...retained, status: 'working' }])
  assert.ok(merged !== updated)
  assert.equal(updated[0]?.status, 'working')
  assert.equal(merged[0]?.status, 'blocked')
  const ahead = { ...live[0]!, touchedAt: 10000, status: 'working' as const }
  const covered = mergeActivityConversations(live, [retained, ahead])
  assert.equal(covered.length, live.length + 1)
  assert.ok(conversationIndex(covered).get(ahead.id) === ahead)
  assert.ok(conversationIndex(mergeActivityConversations(live, [retained])).get(ahead.id) === live[0])
})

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
    const background = before.conversationBackground.snapshot.byConversation
    const initial = trees.map(tree => cardFromTree(tree, background, 'Assistant', t))
    assert.equal(trees.length, 10_000)
    assert.equal(before.summaryById, conversationIndex(conversations))
    reads = 0
    for (let i = 0; i < 100; i++) {
      store.updateLive(s => applyTransientLiveFrame(s, { live: { conversationId: 3, text: `token ${i}`, tools: [], updatedAt: i } }))
      assert.equal(selectAttentionTrees(store.getState()), trees)
    }
    assert.equal(cardFromTree(trees[0]!, background, 'Assistant', t), initial[0])
    assert.equal(reads, 0)
    store.updateLive(s => applyEventFrame(s, { seq: 1, event: { type: 'conversation.upsert', conversation: summary(2, { updatedAt: 12_345, status: 'working' }) } }))
    const state = store.getState()
    const nextTrees = selectAttentionTrees(state)
    const next = nextTrees.map(tree => cardFromTree(tree, background, 'Assistant', t))
    assert.ok(reads < 100, `one update read ${reads} timestamps`)
    assert.equal(before.summaryById.get(2)?.updatedAt, 2)
    assert.equal(state.summaryById.get(2), state.live.conversations[0])
    assert.equal(state.treeWorkspacesByConv, before.treeWorkspacesByConv)
    assert.equal(state.conversationBackground, before.conversationBackground)
    assert.equal(nextTrees.filter((tree, i) => tree !== trees[i]).length, 1)
    assert.equal(next.find(card => card.root.id === 2)?.bucket, 'running')
    assert.equal(next.filter((card, i) => card === initial[i]).length, 9_999)
    const { counts, groups, page, nextMetadataOffset } = archiveQueryResponse({ groupBy: 'project' }, { conversations })
    assert.equal(counts.all, 10_000)
    assert.equal(groups[0]?.key, 'project:/work/10000')
    assert.equal(page?.rows[0]?.rowId, 10_000)
    assert.ok(nextMetadataOffset)
  } finally { store.dispose() }
})

test('用量只更新完整摘要，后续树变更保留独立卡片，压缩、版本和删除仍同步', () => {
  const store = makeTestStore({ conversations: catalog(3) })
  try {
    store.updateLive(s => ({ ...s, seq: 0 }))
    const initial = store.getState()
    const trees = selectAttentionTrees(initial)
    const upsert = (conversation: ConversationSummary) => store.updateLive(s => applyEventFrame(s, {
      seq: s.seq + 1, event: { type: 'conversation.upsert', conversation },
    }))
    upsert(summary(2, { contextUsage: { tokens: 10 } }))
    store.updateLive(s => ({ ...s, conversations: s.conversations.map(c => ({ ...c, contextUsage: { tokens: 20, compacting: false } })) }))
    assert.equal(store.getConversationSummary(2)?.contextUsage?.tokens, 20)
    assert.equal(store.getState().conversationList, initial.conversationList)
    assert.equal(selectAttentionTrees(store.getState()), trees)
    upsert(summary(1, { stateChangeSeq: 2, touchedAt: 42 }))
    const changed = selectAttentionTrees(store.getState())
    assert.equal(changed[1], trees[1])
    assert.equal(changed[2]?.root.touchedAt, 42)
    upsert(summary(2, { contextUsage: { tokens: 20, compacting: true } }))
    assert.equal(selectAttentionTrees(store.getState())[1]?.bucket, 'running')
    store.updateLive(s => applyEventFrame(s, { seq: s.seq + 1, event: { type: 'conversation.deleted', conversationId: 3 } }))
    assert.deepEqual(store.getState().conversationList.map(c => c.id), [2, 1])
    assert.equal(store.getState().conversationQueryVersion, initial.conversationQueryVersion + 3)
  } finally { store.dispose() }
})

test('ordered immutable event updates, no-op snapshots, additions, removals and reparenting preserve unaffected cards', () => {
  const first = [summary(1), summary(2), summary(3, { parentConversationId: 1 }), summary(4, { pinned: true })]
  const snapshot = { seq: 0, bootId: 'boot', conversations: first, pendingAsks: [], plugins: [], ui: [] }
  let state = applySnapshot(emptyLiveState(), snapshot)
  assert.equal(applySnapshot(state, { ...snapshot, conversations: structuredClone(first) }).conversations, state.conversations)
  assert.equal(applyEventFrame(state, { seq: 1, event: { type: 'conversation.upsert', conversation: summary(1) } }).conversations, state.conversations)
  const ctx = input(state.conversations)
  const trees = () => collectAttentionTrees({ ...ctx, conversations: state.conversations })
  const card = (id: number) => cardFromTree(trees().find(tree => tree.root.id === id)!, ctx.background, 'Assistant', t)
  const second = card(2), stable = card(4)
  const upsert = (conversation: ConversationSummary) => {
    state = applyEventFrame(state, { seq: state.seq + 1, event: { type: 'conversation.upsert', conversation } })
  }
  upsert(summary(5, { parentConversationId: 3, status: 'blocked', updatedAt: 2 }))
  assert.deepEqual([...conversationIndex(state.conversations).keys()], [4, 3, 5, 2, 1])
  assert.equal(card(2), second)
  assert.equal(card(1).targetConversationId, 5)
  upsert(summary(3, { parentConversationId: 2, pinned: true, updatedAt: 10 }))
  assert.deepEqual(card(2).tree.members.map(member => member.id), [3, 5, 2])
  assert.equal(card(4), stable)
  state = applyEventFrame(state, { seq: state.seq + 1, event: { type: 'conversation.deleted', conversationId: 2 } })
  assert.equal(conversationIndex(state.conversations).has(2), false)
  assert.deepEqual(card(3).tree.members.map(member => member.id), [3, 5])
  assert.equal(card(4), stable)
  assert.deepEqual(trees(), collectAttentionTrees(input(structuredClone(state.conversations))))
})

test('activity mutations, viewed children, project recency, visibility and archived roots respect complete trees', () => {
  const ctx = input([summary(7, { parentConversationId: 6, status: 'working' }), summary(6, { tags: [ARCHIVED_TAG] }),
    summary(5, { ownedBy: 'helmx', status: 'error' }), summary(4, { parentConversationId: 2 }), summary(3), summary(2), summary(1)])
  const initialTrees = collectAttentionTrees(ctx)
  ctx.background.set(4, { active: true, summary: 'busy' })
  const trees = collectAttentionTrees(ctx)
  assert.equal(trees.filter((tree, i) => tree !== initialTrees[i]).length, 1)
  assert.equal(trees.find(c => c.root.id === 3), initialTrees.find(c => c.root.id === 3))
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
  assert.equal(collectAttentionTrees(ctx).find(c => c.root.id === 2)?.backgroundSummary, 'changed')
  ctx.background.delete(4)
  assert.deepEqual(collectAttentionTrees(ctx), initialTrees)
  assert.deepEqual(initialTrees.find(tree => tree.root.id === 2)?.members.map(member => member.id), [4, 2])
  assert.deepEqual(initialTrees.map(tree => tree.root.id), [5, 3, 2, 1])
  const archived = archiveQueryResponse({ bucket: 'archived', q: '#7' }, ctx)
  assert.deepEqual(archived.page?.rows.map(row => [row.root.id, row.descendantCount, row.targetConversationId]), [[6, 1, 7]])
  assert.equal(archiveQueryResponse({ bucket: 'archived', q: '#7', rootsOnly: true }, ctx).counts.archived, 0)
  const hidden = { ...ctx, profiles: [{ id: 'assistant', managedByPlugin: 'demo' }] }
  assert.equal(archiveQueryResponse({ bucket: 'archived' }, hidden).counts.archived, 0)
  assert.equal(collectAttentionTrees(hidden).length, 0)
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
