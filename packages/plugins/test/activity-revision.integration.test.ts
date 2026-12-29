import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { s, type PluginDefinition } from '@helmx/protocol'
import { COLLABORATION_PLUGIN_ID as work, createCollaborationPlugin, type CollaborationRevision } from '../src/collaboration.js'
import type { WorkDetail, WorkPage, WorkSummary } from '../src/collaboration/work-contracts.js'
import { SWARM_PLUGIN_ID, WORKFLOW_PLUGIN_ID } from '../src/contracts.js'
import { PROJECTS_PLUGIN_ID as projects, createProjectsPlugin } from '../src/projects.js'
import { PROJECT_QUERY_REVISION_DOC, type Project, type ProjectActivity, type ProjectQueryRevision } from '../src/projects/contracts.js'
import type { ProjectListResult } from '../src/projects/actions.js'
import { BOARD_WAKEUP_RENDERER, createSwarmPlugin } from '../src/swarm.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { deferred, openMinimalRuntime, waitFor } from './helpers/plugin-test-env.js'

async function fixture(t: TestContext, ...providers: PluginDefinition[]) {
  const upserts: number[] = []
  const { kernel } = await openMinimalRuntime([...providers, createProjectsPlugin(), createCollaborationPlugin(), {
    id: 'test:observer', definePlugin(ctx) { ctx.host.onEvent('conversation.upsert', ({ conversation }) => { upserts.push(conversation.id) }) },
  }], { t })
  const { plugins, conversations } = kernel
  const { id: conversationId } = await conversations.createConversation({ title: 'Release' })
  const { id: projectId } = await plugins.invokeAction(projects, 'create', { name: 'Release' }) as Project
  await plugins.invokeAction(projects, 'attach', { projectId, conversationId })
  const projectRevision = () => plugins.getPublicDoc(projects, PROJECT_QUERY_REVISION_DOC).value as ProjectQueryRevision
  const workRevision = () => plugins.getPublicDoc(work, 'revision').value as CollaborationRevision
  const activity = (input: object) => plugins.invokeAction(projects, 'activity', { projectId, ...input }) as Promise<ProjectActivity>
  const create = (requestId: string) => plugins.invokeAction(work, 'work_create', { conversationId, requestId, title: requestId, text: requestId }) as Promise<WorkSummary>
  const detail = (workId: string) => plugins.invokeAction(work, 'work_detail', { range: 'global', workId }) as Promise<WorkDetail>
  await waitFor(() => !!projectRevision().byProject[projectId])
  async function checkProject(before: ProjectQueryRevision, running: boolean) {
    await waitFor(() => projectRevision().revision > before.revision)
    const next = projectRevision()
    assert.equal(next.base, before.base)
    assert.deepEqual(next.byProject, { ...before.byProject, [projectId]: next.revision })
    const list = await plugins.invokeAction(projects, 'list', { includeActivity: true }) as ProjectListResult
    assert.equal(list.summaries?.find(p => p.projectId === projectId)?.running, Number(running))
    for (const input of [{ previewLimit: 3 }, { rootId: conversationId }]) {
      const { items } = await activity(input)
      assert.equal(items[0]?.bucket, running ? 'running' : 'idle')
    }
  }
  return { plugins, upserts, conversationId, projectRevision, workRevision, activity, create, detail, checkProject }
}

for (const bound of [false, true]) test(`纯后台工作流开始和结束只更新所属项目和关联工作，绑定工作=${bound}`, async t => {
  const entered = deferred<void>(), finish = deferred<void>()
  const h = await fixture(t, createWorkflowPlugin(), {
    id: 'test:gate', definePlugin(ctx) {
      ctx.action({ id: 'hold', description: 'Hold a run', inputSchema: s.object({}), outputSchema: s.object({}),
        async handler() { entered.resolve(); await finish.promise; return {} } })
    },
  })
  const { conversationId, plugins, projectRevision, workRevision } = h
  const workId = bound ? (await h.create('release')).workId : undefined
  if (bound) await h.create('other')
  const before = projectRevision(), ledger = workRevision()
  h.upserts.length = 0
  const checkWork = async (delta: number) => {
    const next = workRevision()
    if (!workId) return assert.deepEqual(next, ledger)
    assert.equal((next.executions?.revision ?? 0) - (ledger.executions?.revision ?? 0), delta)
    assert.deepEqual(next.executions?.recent.slice(-delta), Array(delta).fill(workId))
    const { items } = await plugins.invokeAction(work, 'work', { conversationId }) as WorkPage
    assert.equal(items.length, 2)
    assert.deepEqual(items.filter(item => item.hasRunningExecution).map(item => item.workId), delta === 1 ? [workId] : [])
    assert.equal((await h.detail(workId)).hasRunningExecution, delta === 1 ? true : undefined)
  }
  try {
    // Waiting for the bound run suppresses delivery of a separate settlement turn to its owner.
    const run = plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
      conversationId, ...(workId && { workId, wait: true }),
      script: 'export const meta = { name: "release", description: "test" }\nreturn await action("test:gate.hold", {})',
    })
    await Promise.race([entered.promise, run])
    await h.checkProject(before, true)
    await checkWork(1)
    const running = projectRevision()
    finish.resolve()
    await run
    await h.checkProject(running, false)
    await checkWork(2)
    assert.deepEqual(h.upserts, [])
  } finally { finish.resolve() }
})

test('现有 swarm 成员唤醒在进入回合前结束也会清除运行状态', async t => {
  const release = deferred<void>(), entered = deferred<void>()
  const h = await fixture(t, createSwarmPlugin(), { id: 'test:admission', definePlugin(ctx) {
    ctx.hook.onInput(async ({ input }) => {
      if (input.meta?.renderer !== BOARD_WAKEUP_RENDERER) return { action: 'continue' }
      entered.resolve()
      await release.promise
      return { action: 'block', reason: 'Wake refused' }
    })
  } })
  const { conversationId, plugins, projectRevision, workRevision } = h
  const { workId } = await h.create('review')
  const invoke = (action: string, input: object) => plugins.invokeAction(SWARM_PLUGIN_ID, action, input, { conversationId })
  const initial = projectRevision()
  await invoke('create_group', { title: 'Review', workId })
  await invoke('dispatch_worker', { name: 'reader', prompt: 'Prepare', wake: false })
  await h.checkProject(initial, false)
  const idle = projectRevision(), ledger = workRevision()
  h.upserts.length = 0
  try {
    await invoke('board_post', { to: ['reader'], kind: 'brief', body: 'Start' })
    await entered.promise
    await h.checkProject(idle, true)
    assert.equal((await h.detail(workId)).hasRunningExecution, true)
    const running = projectRevision()
    release.resolve()
    await h.checkProject(running, false)
    assert.equal((await h.detail(workId)).hasRunningExecution, undefined)
    assert.equal(workRevision().executions?.revision, (ledger.executions?.revision ?? 0) + 2)
    assert.deepEqual(h.upserts, [])
  } finally { release.resolve() }
})

test('空闲组保留工作归属，停用和恢复 swarm 时重新核对项目与工作', async t => {
  const h = await fixture(t, createSwarmPlugin())
  const { conversationId, plugins, projectRevision, workRevision } = h
  const { workId } = await h.create('review')
  const before = projectRevision(), ledger = workRevision()
  const { groupId } = await plugins.invokeAction(SWARM_PLUGIN_ID, 'create_group', { conversationId, title: 'Review', workId }) as { groupId: string }
  await h.checkProject(before, false)
  assert.deepEqual((await h.detail(workId)).runIds, [groupId])
  assert.equal((await h.detail(workId)).hasRunningExecution, undefined)
  for (const enabled of [false, true]) {
    const current = projectRevision()
    if (enabled) await plugins.enable(SWARM_PLUGIN_ID)
    else await plugins.disable(SWARM_PLUGIN_ID, { force: true })
    await waitFor(() => projectRevision().base > current.revision)
    assert.equal((await h.activity({})).unavailable.includes(SWARM_PLUGIN_ID), !enabled)
    assert.deepEqual((await h.detail(workId)).runIds, enabled ? [groupId] : undefined)
  }
  assert.equal(workRevision().executions?.revision, (ledger.executions?.revision ?? 0) + 3)
  assert.deepEqual(workRevision().executions?.recent.slice(-3), Array(3).fill(workId))
})
