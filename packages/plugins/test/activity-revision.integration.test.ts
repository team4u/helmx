import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { s, type PluginDefinition } from '@helmx/protocol'
import { COLLABORATION_PLUGIN_ID as work, createCollaborationPlugin, type CollaborationRevision } from '../src/collaboration.js'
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
  const messageRevision = () => plugins.getPublicDoc(work, 'revision').value as CollaborationRevision
  const activity = (input: object) => plugins.invokeAction(projects, 'activity', { projectId, ...input }) as Promise<ProjectActivity>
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
  return { plugins, upserts, conversationId, projectRevision, messageRevision, activity, checkProject }
}

test('后台工作流开始和结束只更新所属项目，不改变消息历史', async t => {
  const entered = deferred<void>(), finish = deferred<void>()
  const h = await fixture(t, createWorkflowPlugin(), {
    id: 'test:gate', definePlugin(ctx) {
      ctx.action({ id: 'hold', description: 'Hold a run', inputSchema: s.object({}), outputSchema: s.object({}),
        async handler() { entered.resolve(); await finish.promise; return {} } })
    },
  })
  const { conversationId, plugins, projectRevision, messageRevision } = h
  const before = projectRevision(), history = messageRevision()
  h.upserts.length = 0
  try {
    const run = plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
      conversationId, wait: true,
      script: 'export const meta = { name: "release", description: "test" }\nreturn await action("test:gate.hold", {})',
    })
    await Promise.race([entered.promise, run])
    await h.checkProject(before, true)
    const running = projectRevision()
    finish.resolve()
    await run
    await h.checkProject(running, false)
    assert.deepEqual(messageRevision(), history)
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
  const { conversationId, plugins, projectRevision, messageRevision } = h
  const invoke = (action: string, input: object) => plugins.invokeAction(SWARM_PLUGIN_ID, action, input, { conversationId })
  const initial = projectRevision()
  await invoke('create_group', { title: 'Review' })
  await invoke('dispatch_worker', { name: 'reader', prompt: 'Prepare', wake: false })
  await h.checkProject(initial, false)
  const idle = projectRevision(), history = messageRevision()
  h.upserts.length = 0
  try {
    await invoke('board_post', { to: ['reader'], kind: 'brief', body: 'Start' })
    await entered.promise
    await h.checkProject(idle, true)
    const running = projectRevision()
    release.resolve()
    await h.checkProject(running, false)
    assert.deepEqual(messageRevision(), history)
    assert.deepEqual(h.upserts, [])
  } finally { release.resolve() }
})

test('停用与恢复 swarm 时项目重新采样空闲组', async t => {
  const h = await fixture(t, createSwarmPlugin())
  const { conversationId, plugins, projectRevision } = h
  const before = projectRevision()
  const { groupId } = await plugins.invokeAction(SWARM_PLUGIN_ID, 'create_group', { conversationId, title: 'Review' }) as { groupId: string }
  await h.checkProject(before, false)
  const ids = async () => (await h.activity({ rootId: conversationId })).items.flatMap(i => i.executions.map(e => e.id))
  assert.deepEqual(await ids(), [groupId])
  for (const enabled of [false, true]) {
    const current = projectRevision()
    if (enabled) await plugins.enable(SWARM_PLUGIN_ID)
    else await plugins.disable(SWARM_PLUGIN_ID, { force: true })
    await waitFor(() => projectRevision().base > current.revision)
    assert.equal((await h.activity({})).unavailable.includes(SWARM_PLUGIN_ID), !enabled)
    assert.deepEqual(await ids(), enabled ? [groupId] : [])
  }
})
