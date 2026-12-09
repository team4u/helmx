/**
 * End-to-end generic conversation deletion lifecycle tests across builtin plugins:
 * 1. Single-session private durable `ctx.sessionDoc` (`plan`, `steps`, `workflow/depth`) cascades atomically
 *    on conversation deletion even while those plugins are disabled.
 * 2. Multi-session `builtin:swarm` collaboration groups purge their disk directory and projections once
 *    coordinator and all member conversations are deleted (both live and after disabled-period reconcile).
 * 3. `builtin:workflow` terminal runs and `builtin:worktree` stale bindings/removed records reconcile
 *    orphans deleted while disabled without touching standalone runs or active worktrees.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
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
import { cleanupDir, makeTempDir, openMinimalRuntime, waitFor } from './helpers/plugin-test-env.js'

test('single-session durable sessionDoc (plan, steps, workflow/depth) cascades on delete even while plugins are disabled', async () => {
  const dataDir = await makeTempDir('helmx-del-disabled-sdoc-')
  const rt = await openMinimalRuntime(
    [createWorkflowPlugin(), createWorktreePlugin(), createPlanPlugin(), createStepsPlugin()],
    { dataDir, fauxOptions: { models: [{ id: 'faux-1' }] } },
  )
  try {
    const { kernel, faux } = rt
    const conv = await kernel.conversations.createConversation({ title: 'Single-session state owner' })
    const cid = conv.id

    // Seed builtin:steps via real tool call.
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall(STEPS_TOOL_UPDATE, {
              steps: [
                { title: 'Step one', status: 'done' },
                { title: 'Step two', status: 'in_progress' },
                { title: 'Step three', status: 'pending' },
              ],
            }),
          ],
          { stopReason: 'toolUse' },
        ),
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
    kernel.sessionDocStore.put(
      WORKFLOW_PLUGIN_ID,
      'depth',
      child.id,
      JSON.stringify({
        depth: 1,
        parentConversationId: cid,
        maxSubagentDepth: 2,
        createdAt: Date.now(),
      }),
    )
    await kernel.sessionDocStore.flush()

    assert.ok(kernel.sessionDocStore.get(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, cid) !== undefined)
    assert.ok(kernel.sessionDocStore.get(STEPS_PLUGIN_ID, STEPS_RECORD_DOC, cid) !== undefined)
    assert.ok(kernel.sessionDocStore.get(WORKFLOW_PLUGIN_ID, 'depth', child.id) !== undefined)

    // Disable all three plugins BEFORE deleting the conversation.
    await kernel.plugins.disable(PLAN_PLUGIN_ID, { force: true })
    await kernel.plugins.disable(STEPS_PLUGIN_ID)
    await kernel.plugins.disable(WORKFLOW_PLUGIN_ID)

    // Delete parent (cascades child): kernel must atomically purge all durable sessionDocs even with plugins disabled.
    await kernel.conversations.deleteConversation(cid)

    assert.equal(kernel.sessionDocStore.get(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, cid), undefined)
    assert.equal(kernel.sessionDocStore.get(STEPS_PLUGIN_ID, STEPS_RECORD_DOC, cid), undefined)
    assert.equal(kernel.sessionDocStore.get(WORKFLOW_PLUGIN_ID, 'depth', child.id), undefined)

    // Re-enabling plugins hydrates cleanly with zero zombie badges or stale records.
    await kernel.plugins.enable(WORKFLOW_PLUGIN_ID)
    await kernel.plugins.enable(PLAN_PLUGIN_ID)
    await kernel.plugins.enable(STEPS_PLUGIN_ID)

    const planBadges = kernel.plugins.getPublicDoc(PLAN_PLUGIN_ID, 'plan-badges').value as {
      byConversation: Record<string, unknown>
    }
    assert.equal(planBadges.byConversation[String(cid)], undefined)
    assert.throws(() => kernel.plugins.getPublicSessionDoc(PLAN_PLUGIN_ID, PLAN_SESSION_DOC, cid))
  } finally {
    await rt.close()
    await cleanupDir(dataDir)
  }
})

test('builtin:swarm purges orphaned group directory once coordinator and all members are deleted (live and disabled-period reconcile)', async () => {
  const dataDir = await makeTempDir('helmx-del-swarm-gc-')
  const rt = await openMinimalRuntime(
    [createWorkflowPlugin(), createWorktreePlugin(), createSwarmPlugin()],
    { dataDir, fauxOptions: { models: [{ id: 'faux-1' }] } },
  )
  try {
    const { kernel, faux } = rt
    const groupDirOf = (groupId: string) => join(dataDir, 'plugins', 'builtin%3Aswarm', 'groups', groupId)
    // The purge removes the group directory and then re-syncs the public index; both are part of "purged".
    const indexHas = (groupId: string): boolean =>
      (kernel.plugins.getPublicDoc(SWARM_PLUGIN_ID, 'index').value as { groups: Array<{ id: string }> }).groups.some(
        (g) => g.id === groupId,
      )
    const waitForPurged = (groupId: string) => waitFor(() => !existsSync(groupDirOf(groupId)) && !indexHas(groupId))

    // --- Scenario A: live deletion ---
    const coordA = await kernel.conversations.createConversation({ title: 'Swarm Coord A' })
    const createdA = (await kernel.plugins.invokeAction(
      SWARM_PLUGIN_ID,
      'create_group',
      { title: 'Group A' },
      { conversationId: coordA.id },
    )) as { groupId: string }

    faux.setResponses([fauxAssistantMessage('worker A done')])
    const dispatchedA = (await kernel.plugins.invokeAction(
      SWARM_PLUGIN_ID,
      'dispatch_worker',
      { groupId: createdA.groupId, name: 'w1', prompt: 'do task A', isolation: 'inherit' },
      { conversationId: coordA.id },
    )) as { workerConversationId: number }
    await kernel.conversations.waitForIdle(dispatchedA.workerConversationId)

    await kernel.plugins.invokeAction(
      SWARM_PLUGIN_ID,
      'close_group',
      { groupId: createdA.groupId, summary: 'done A' },
      { conversationId: coordA.id },
    )
    assert.equal(existsSync(groupDirOf(createdA.groupId)), true)

    // Delete member conversation first: coordinator is still alive, so group directory & index must remain.
    await kernel.conversations.deleteConversation(dispatchedA.workerConversationId)
    await waitFor(() => {
      try {
        kernel.conversations.getConversation(dispatchedA.workerConversationId)
        return false
      } catch {
        return true
      }
    })
    assert.equal(existsSync(groupDirOf(createdA.groupId)), true)

    // Delete coordinator conversation (last remaining participant): group becomes unreachable and its directory + index must be purged.
    await kernel.conversations.deleteConversation(coordA.id)
    await waitForPurged(createdA.groupId)
    assert.equal(existsSync(groupDirOf(createdA.groupId)), false)
    assert.equal(indexHas(createdA.groupId), false)

    // --- Scenario B: deleted while builtin:swarm is disabled -> cleaned on re-enable reconcile ---
    const coordB = await kernel.conversations.createConversation({ title: 'Swarm Coord B' })
    const createdB = (await kernel.plugins.invokeAction(
      SWARM_PLUGIN_ID,
      'create_group',
      { title: 'Group B' },
      { conversationId: coordB.id },
    )) as { groupId: string }
    await kernel.plugins.invokeAction(
      SWARM_PLUGIN_ID,
      'close_group',
      { groupId: createdB.groupId, summary: 'done B' },
      { conversationId: coordB.id },
    )
    assert.equal(existsSync(groupDirOf(createdB.groupId)), true)

    await kernel.plugins.disable(SWARM_PLUGIN_ID)
    await kernel.conversations.deleteConversation(coordB.id)
    assert.equal(existsSync(groupDirOf(createdB.groupId)), true, 'disabled plugin does not run live hooks')

    await kernel.plugins.enable(SWARM_PLUGIN_ID)
    await waitForPurged(createdB.groupId)
    assert.equal(existsSync(groupDirOf(createdB.groupId)), false)
    assert.equal(indexHas(createdB.groupId), false)
  } finally {
    await rt.close()
    await cleanupDir(dataDir)
  }
})

test('builtin:workflow and builtin:worktree reconcile orphaned terminal runs and stale worktree records deleted while disabled', async () => {
  const dataDir = await makeTempDir('helmx-del-wf-wt-reconcile-')
  const rt = await openMinimalRuntime(
    [createWorkflowPlugin(), createWorktreePlugin()],
    { dataDir, fauxOptions: { models: [{ id: 'faux-1' }] } },
  )
  try {
    const { kernel } = rt
    const convDead = await kernel.conversations.createConversation({ title: 'Will Be Deleted' })
    const convLive = await kernel.conversations.createConversation({ title: 'Stays Alive' })

    // Seed a terminal workflow run bound to convDead, plus a standalone run with no bound conversation.
    const orphanRunId = 'run-orphan-disabled-1'
    const standaloneRunId = 'run-standalone-keep-1'
    kernel.kvStore.put(
      WORKFLOW_PLUGIN_ID,
      'runs',
      orphanRunId,
      JSON.stringify({
        id: orphanRunId,
        name: 'orphan-subagent',
        kind: 'subagent',
        status: 'completed',
        phase: 'settled',
        conversationId: convDead.id,
        label: 'orphan-subagent',
        createdAt: 100,
        updatedAt: 200,
        finishedAt: 200,
      }),
    )
    kernel.kvStore.put(
      WORKFLOW_PLUGIN_ID,
      'runs',
      standaloneRunId,
      JSON.stringify({
        id: standaloneRunId,
        kind: 'workflow',
        status: 'completed',
        phase: 'settled',
        name: 'standalone-wf',
        journalPath: join(dataDir, 'standalone-wf.jsonl'),
        createdAt: 100,
        updatedAt: 200,
        finishedAt: 200,
      }),
    )

    // Seed worktree bindings + removed record for convDead, plus an active record and live binding to preserve.
    const deadBinding: WorktreeAgentBinding = { childId: convDead.id, parentConversationId: convLive.id }
    const liveBinding: WorktreeAgentBinding = { childId: convLive.id, parentConversationId: 1 }
    kernel.kvStore.put(WORKTREE_PLUGIN_ID, AGENT_BINDINGS_KV_NAMESPACE, 'agent-dead', JSON.stringify(deadBinding))
    kernel.kvStore.put(WORKTREE_PLUGIN_ID, AGENT_BINDINGS_KV_NAMESPACE, 'agent-live', JSON.stringify(liveBinding))

    const removedRec: ManagedWorktreeRecord = {
      id: 'local:/wt/removed-dead',
      nodeId: 'local',
      repoRoot: '/repo',
      path: '/wt/removed-dead',
      branch: 'helmx/spawn-dead',
      baseBranch: 'main',
      baseCommit: 'abc1234',
      dirtySource: false,
      parentConversationId: convDead.id,
      conversationId: convDead.id,
      origin: 'native',
      status: 'removed',
      createdAt: 10,
      removedAt: 20,
    }
    const activeRec: ManagedWorktreeRecord = {
      id: 'local:/wt/active-dead',
      nodeId: 'local',
      repoRoot: '/repo',
      path: '/wt/active-dead',
      branch: 'helmx/spawn-active',
      baseBranch: 'main',
      baseCommit: 'abc1234',
      dirtySource: false,
      parentConversationId: convDead.id,
      conversationId: convDead.id,
      origin: 'native',
      status: 'active',
      createdAt: 10,
    }
    kernel.kvStore.put(WORKTREE_PLUGIN_ID, WORKTREES_KV_NAMESPACE, 'local:/wt/removed-dead', JSON.stringify(removedRec))
    kernel.kvStore.put(WORKTREE_PLUGIN_ID, WORKTREES_KV_NAMESPACE, 'local:/wt/active-dead', JSON.stringify(activeRec))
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
  } finally {
    await rt.close()
    await cleanupDir(dataDir)
  }
})
