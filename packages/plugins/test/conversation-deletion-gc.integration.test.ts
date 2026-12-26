/**
 * End-to-end generic conversation deletion lifecycle tests across builtin plugins:
 * 1. Single-session private durable `ctx.sessionDoc` (`plan`, `steps`, `workflow/depth`) cascades atomically
 *    on conversation deletion even while those plugins are disabled.
 * 2. Multi-session `builtin:swarm` collaboration groups purge their SQLite rows and projections once
 *    coordinator and all member conversations are deleted (both live and after disabled-period reconcile).
 * 3. `builtin:workflow` terminal runs and `builtin:worktree` stale bindings/removed records reconcile
 *    orphans deleted while disabled without touching standalone runs or active worktrees.
 */
import assert from 'node:assert/strict'
import { swarmDir, withSwarmDb } from './helpers/swarm-storage.js'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import {
  PLAN_PLUGIN_ID,
  PLAN_RECORD_DOC,
  PLAN_SESSION_DOC,
  STEPS_PLUGIN_ID,
  STEPS_RECORD_DOC,
  STEPS_TOOL_UPDATE,
  SWARM_PLUGIN_ID,
  WORKFLOW_PLUGIN_ID,
  WORKTREE_PLUGIN_ID,
  createPlanPlugin,
  createStepsPlugin,
  createSwarmPlugin,
  createWorkflowPlugin,
  createWorktreePlugin,
} from '../src/index.js'
import {
  AGENT_BINDINGS_KV_NAMESPACE,
  WORKTREES_KV_NAMESPACE,
  type ManagedWorktreeRecord,
  type WorktreeAgentBinding,
} from '../src/worktree/worktree-store.js'
import { waitSwarmIdle } from './helpers/swarm-integration-env.js'
import { fauxToolMsg, openMinimalRuntime, waitFor } from './helpers/plugin-test-env.js'

function openRuntime(t: TestContext, ...plugins: Parameters<typeof openMinimalRuntime>[0]) {
  return openMinimalRuntime([createWorkflowPlugin(), createWorktreePlugin(), ...plugins], {
    t, prefix: 'helmx-del-', fauxOptions: { models: [{ id: 'faux-1' }] },
  })
}

test('single-session durable sessionDoc (plan, steps, workflow/depth) cascades on delete even while plugins are disabled', async t => {
  const { kernel, faux } = await openRuntime(t, createPlanPlugin(), createStepsPlugin())
  const conv = await kernel.conversations.createConversation({ title: 'Single-session state owner' })
  const cid = conv.id

  // Seed builtin:steps via real tool call.
  faux.setResponses([
    () => fauxToolMsg(STEPS_TOOL_UPDATE, {
      steps: [
        { title: 'Step one', status: 'done' },
        { title: 'Step two', status: 'in_progress' },
        { title: 'Step three', status: 'pending' },
      ],
    }),
    () => fauxAssistantMessage('Working on step two.'),
  ])
  await kernel.conversations.submitInput(cid, 'Start tracked task')
  await kernel.conversations.waitForIdle(cid)

  // Seed builtin:plan planning mode.
  await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: cid, mode: 'planning' })

  // Seed builtin:workflow depth record on a child conversation.
  const child = await kernel.conversations.createConversation({
    title: 'Subagent depth target',
    parentConversationId: cid,
    ownedBy: 'helmx',
  })
  kernel.sessionDocStore.put(WORKFLOW_PLUGIN_ID, 'depth', child.id, JSON.stringify({
    depth: 1, parentConversationId: cid, maxSubagentDepth: 2, createdAt: Date.now(),
  }))
  await kernel.sessionDocStore.flush()

  const records = [
    [PLAN_PLUGIN_ID, PLAN_RECORD_DOC, cid],
    [STEPS_PLUGIN_ID, STEPS_RECORD_DOC, cid],
    [WORKFLOW_PLUGIN_ID, 'depth', child.id],
  ] as const
  for (const [plugin, name, id] of records) assert.ok(kernel.sessionDocStore.get(plugin, name, id) !== undefined, plugin)

  // Disable all three plugins BEFORE deleting the conversation.
  await kernel.plugins.disable(PLAN_PLUGIN_ID, { force: true })
  await kernel.plugins.disable(STEPS_PLUGIN_ID)
  await kernel.plugins.disable(WORKFLOW_PLUGIN_ID)

  // Delete parent (cascades child): kernel must atomically purge all durable sessionDocs even with plugins disabled.
  await kernel.conversations.deleteConversation(cid)

  for (const [plugin, name, id] of records) assert.equal(kernel.sessionDocStore.get(plugin, name, id), undefined, plugin)

  // Re-enabling plugins hydrates cleanly with zero zombie badges or stale records.
  await kernel.plugins.enable(WORKFLOW_PLUGIN_ID)
  await kernel.plugins.enable(PLAN_PLUGIN_ID)
  await kernel.plugins.enable(STEPS_PLUGIN_ID)

  const planBadges = kernel.plugins.getPublicDoc(PLAN_PLUGIN_ID, 'plan-badges').value as {
    byConversation: Record<string, unknown>
  }
  assert.equal(planBadges.byConversation[String(cid)], undefined)
  assert.throws(() => kernel.plugins.getPublicSessionDoc(PLAN_PLUGIN_ID, PLAN_SESSION_DOC, cid))
})

test('builtin:swarm purges orphaned group rows once coordinator and all members are deleted (live and disabled-period reconcile)', async t => {
  const { kernel, faux, dataDir } = await openRuntime(t, createSwarmPlugin())
  const stored = (id: string) => withSwarmDb(swarmDir(dataDir), (db) => !!db.prepare('SELECT 1 FROM groups WHERE id = ?').get(id))
  const indexHas = (id: string) => {
    const index = kernel.plugins.getPublicDoc(SWARM_PLUGIN_ID, 'index').value as { groups: Array<{ id: string }> }
    return index.groups.some(g => g.id === id)
  }
  const assertPurged = async (id: string) => {
    await waitFor(() => !stored(id) && !indexHas(id))
    withSwarmDb(swarmDir(dataDir), (db) => {
      for (const table of ['members', 'posts', 'post_targets']) {
        assert.equal(db.prepare(`SELECT 1 FROM ${table} WHERE group_id = ?`).get(id), undefined)
      }
    })
    assert.equal(indexHas(id), false)
  }
  const createGroup = async (name: string) => {
    const coord = await kernel.conversations.createConversation({ title: `Swarm Coord ${name}` })
    const invoke = (action: string, input: object) => kernel.plugins.invokeAction(SWARM_PLUGIN_ID, action, input, { conversationId: coord.id })
    const { groupId } = await invoke('create_group', { title: `Group ${name}` }) as { groupId: string }
    const close = async () => {
      await invoke('close_group', { groupId, summary: `done ${name}` })
      assert.equal(stored(groupId), true)
    }
    return { coord, groupId, invoke, close }
  }

  // Live deletion keeps the group until the last participant disappears.
  const a = await createGroup('A')
  faux.setResponses([fauxAssistantMessage('worker A done')])
  const worker = await a.invoke('dispatch_worker', {
    groupId: a.groupId, name: 'w1', prompt: 'do task A', isolation: 'inherit',
  }) as { workerConversationId: number }
  const { workerConversationId } = worker
  // A conversation can go idle before Swarm finishes settling its worker.
  await waitSwarmIdle(kernel, workerConversationId)
  await a.close()
  await kernel.conversations.deleteConversation(workerConversationId)
  await waitFor(() => {
    try { kernel.conversations.getConversation(workerConversationId); return false } catch { return true }
  })
  assert.equal(stored(a.groupId), true)
  await kernel.conversations.deleteConversation(a.coord.id)
  await assertPurged(a.groupId)

  // Disabled-period deletion is reconciled only on re-enable.
  const b = await createGroup('B')
  await b.close()
  await kernel.plugins.disable(SWARM_PLUGIN_ID)
  await kernel.conversations.deleteConversation(b.coord.id)
  assert.equal(stored(b.groupId), true, 'disabled plugin does not run live hooks')
  await kernel.plugins.enable(SWARM_PLUGIN_ID)
  await assertPurged(b.groupId)
})

test('builtin:workflow and builtin:worktree reconcile orphaned terminal runs and stale worktree records deleted while disabled', async t => {
  const { kernel, dataDir } = await openRuntime(t)
  const convDead = await kernel.conversations.createConversation({ title: 'Will Be Deleted' })
  const convLive = await kernel.conversations.createConversation({ title: 'Stays Alive' })

  // Seed a terminal workflow run bound to convDead, plus a standalone run with no bound conversation.
  const orphanRunId = 'run-orphan-disabled-1'
  const standaloneRunId = 'run-standalone-keep-1'
  const settled = { status: 'completed', phase: 'settled', createdAt: 100, updatedAt: 200, finishedAt: 200 }
  for (const run of [
    { id: orphanRunId, kind: 'subagent', name: 'orphan-subagent', label: 'orphan-subagent', conversationId: convDead.id },
    { id: standaloneRunId, kind: 'workflow', name: 'standalone-wf', journalPath: join(dataDir, 'standalone-wf.jsonl') },
  ]) kernel.kvStore.put(WORKFLOW_PLUGIN_ID, 'runs', run.id, JSON.stringify({ ...settled, ...run }))

  // Seed worktree bindings + removed record for convDead, plus an active record and live binding to preserve.
  const deadBinding: WorktreeAgentBinding = { childId: convDead.id, parentConversationId: convLive.id }
  const liveBinding: WorktreeAgentBinding = { childId: convLive.id, parentConversationId: 1 }
  kernel.kvStore.put(WORKTREE_PLUGIN_ID, AGENT_BINDINGS_KV_NAMESPACE, 'agent-dead', JSON.stringify(deadBinding))
  kernel.kvStore.put(WORKTREE_PLUGIN_ID, AGENT_BINDINGS_KV_NAMESPACE, 'agent-live', JSON.stringify(liveBinding))

  for (const status of ['removed', 'active'] as const) {
    const path = `/wt/${status}-dead`
    const record: ManagedWorktreeRecord = {
      id: `local:${path}`, nodeId: 'local', repoRoot: '/repo', path,
      branch: status === 'removed' ? 'helmx/spawn-dead' : 'helmx/spawn-active',
      baseBranch: 'main', baseCommit: 'abc1234', dirtySource: false,
      parentConversationId: convDead.id, conversationId: convDead.id, origin: 'native', status,
      createdAt: 10, ...(status === 'removed' ? { removedAt: 20 } : {}),
    }
    kernel.kvStore.put(WORKTREE_PLUGIN_ID, WORKTREES_KV_NAMESPACE, record.id, JSON.stringify(record))
  }
  await kernel.kvStore.flush()

  // Disable both plugins, delete convDead, then re-enable to trigger reconcile().
  await kernel.plugins.disable(WORKFLOW_PLUGIN_ID)
  await kernel.plugins.disable(WORKTREE_PLUGIN_ID)
  await kernel.conversations.deleteConversation(convDead.id)

  await kernel.plugins.enable(WORKTREE_PLUGIN_ID)
  await kernel.plugins.enable(WORKFLOW_PLUGIN_ID)

  await waitFor(
    () =>
      kernel.kvStore.get(WORKFLOW_PLUGIN_ID, 'runs', orphanRunId) === undefined &&
      kernel.kvStore.get(WORKTREE_PLUGIN_ID, AGENT_BINDINGS_KV_NAMESPACE, 'agent-dead') === undefined &&
      kernel.kvStore.get(WORKTREE_PLUGIN_ID, WORKTREES_KV_NAMESPACE, 'local:/wt/removed-dead') === undefined,
  )
  assert.ok(
    kernel.kvStore.get(WORKFLOW_PLUGIN_ID, 'runs', standaloneRunId) !== undefined,
    'standalone runs with no bound conversation must be preserved',
  )
  assert.ok(
    kernel.kvStore.get(WORKTREE_PLUGIN_ID, AGENT_BINDINGS_KV_NAMESPACE, 'agent-live') !== undefined,
    'bindings for live conversations must be preserved',
  )
  assert.ok(
    kernel.kvStore.get(WORKTREE_PLUGIN_ID, WORKTREES_KV_NAMESPACE, 'local:/wt/active-dead') !== undefined,
    'active worktree records must never be silently dropped on reconcile',
  )
})
