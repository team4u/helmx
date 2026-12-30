import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { conversationResource, type ResourceRef } from '@helmx/protocol'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { useTempDir } from '@helmx/test-kit/node'
import { SWARM_PLUGIN_ID, type BoardBadgesDoc, type BoardStateDoc, type SwarmIndexDoc } from '../src/swarm.js'
import {
  WORKTREE_ID, fauxBoardPost, getInputEntries, mutateGroupMeta, openSwarmEnv, openSwarmRuntime,
  readGroupMeta, setSwarmRoleResponses, swarmGitTemplate, waitSwarmIdle,
} from './helpers/swarm-integration-env.js'

const git = swarmGitTemplate()
const hub = { provider: 'core:hub', kind: 'hub', id: 'local' }
const local = { provider: 'core:nodes', kind: 'node', id: 'local' }
const group = (id: string) => ({ provider: SWARM_PLUGIN_ID, kind: 'group', id })
const member = (id: string, name: string) => ({ provider: SWARM_PLUGIN_ID, kind: 'member', id: `${id}:${name}` })
const tree = (id: string) => ({ provider: WORKTREE_ID, kind: 'worktree', id })
const denied = { code: 'resource_forbidden', status: 403 }
type Grant = [ResourceRef, 'Admin' | 'Editor' | 'Participant' | 'Viewer' | 'None']

function policy(dataDir: string, id: number) {
  const dir = join(dataDir, 'resource-access')
  return (...grants: Grant[]) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects: [{
      id: `agent:${id}`, groups: [], grants: grants.map(([scope, role]) => ({ scope, role })),
    }] }))
  }
}

test('组、成员、会话和节点分别限制清单、黑板、补全、操作与订阅，精确授权不要求集合权限', async t => {
  const env = await openSwarmEnv(useTempDir(t, 'sw-access-'), git)
  t.onTestFinished(() => env.close())
  const { plugins } = env.kernel
  const { id } = await env.createCoord()
  const grant = policy(env.dataDir, id)
  const coord = conversationResource(id)
  grant([hub, 'Admin'], [coord, 'Viewer'])
  await assert.rejects(env.invoke('create_group', { title: 'forbidden' }, id), denied)
  grant([hub, 'Admin'])
  const { groupId } = await env.createGroup(id, 'visible')
  const other = await env.createCoord('other')
  await env.createGroup(other.id, 'private')
  const worker = { groupId, name: 'writer' }
  const dispatch = () => env.dispatchWorker({ ...worker, prompt: 'Draft the outline', wake: false }, id)
  grant([hub, 'Admin'], [local, 'Viewer'])
  await assert.rejects(dispatch(), denied)
  grant([hub, 'Admin'], [member(groupId, worker.name), 'None'])
  await assert.rejects(dispatch(), denied)
  grant([hub, 'Admin'])
  const { workerConversationId } = await dispatch()
  const child = conversationResource(workerConversationId)
  const writer = member(groupId, worker.name)
  const post = () => env.invoke('board_post', { to: [worker.name], kind: 'comment', body: 'note', wake: false }, id)
  const list = async () => (await env.invoke<{ groups: { groupId: string }[] }>('list_groups', { limit: 1 }, id)).groups.map(g => g.groupId)
  const docs = () => plugins.withInvocation({ surface: 'run_action' }, id, () => ({
    index: plugins.getPublicDoc(SWARM_PLUGIN_ID, 'index').value as SwarmIndexDoc,
    state: plugins.getPublicSessionDoc(SWARM_PLUGIN_ID, 'board-state', id).value as BoardStateDoc | null,
    badges: plugins.getPublicDoc(SWARM_PLUGIN_ID, 'board-badges').value as BoardBadgesDoc,
  }))
  grant([group(groupId), 'Viewer'], [coord, 'Viewer'], [child, 'Viewer'], [local, 'Viewer'])
  assert.deepEqual(await list(), [groupId])
  assert.equal((await env.boardStatus(groupId, id)).members.length, 1)
  assert.equal(docs().index.workers.length, 1)
  await assert.rejects(post(), denied)
  await assert.rejects(env.invoke('update_group', { title: 'changed' }, id), denied)
  await assert.rejects(env.closeGroup({ groupId }, id), denied)
  for (const scope of [writer, child, local]) {
    grant([hub, 'Admin'], [scope, 'None'])
    const result = docs()
    assert.deepEqual([result.index.workers, result.state?.members, Object.keys(result.badges.byConversation)], [[], [], [String(other.id)]])
    assert.deepEqual((await env.boardStatus(groupId, id)).members, [])
    const page = await env.invoke<{ posts: unknown[]; postChunk?: unknown }>('board_read', { groupId, seqs: [1], postOffset: 0 }, id)
    assert.deepEqual([page.posts, page.postChunk], [[], undefined])
    assert.deepEqual(await env.invoke('complete_board_members', { query: 'writer' }, id), { items: [] })
    for (const action of ['inspect_worker', 'abort_worker', 'archive_worker']) {
      await assert.rejects(env.invoke(action, { workerConversationId }, id), denied)
    }
    await assert.rejects(env.invoke('switch_worker_model', { workerConversationId, model: 'faux/faux-2' }, id), denied)
    await assert.rejects(post(), denied)
    await assert.rejects(env.closeGroup({ groupId, force: true }, id), denied)
  }
  grant([hub, 'Admin'], [group(groupId), 'None'])
  assert.deepEqual([docs().state, docs().index.workers], [null, []])
  await assert.rejects(env.invoke('board_read', {}, id), denied)
  await assert.rejects(env.invoke('board_status', { groupId }, id), denied)
  grant([writer, 'Viewer'], [child, 'Viewer'], [local, 'Viewer'])
  await env.invoke('inspect_worker', worker, id)
  grant([hub, 'Admin'])
  assert.equal(docs().state?.members.length, 1)
  assert.equal((await env.boardStatus(groupId, id)).group.headSeq, 1)
  await post()
  assert.equal((await env.boardStatus(groupId, id)).group.headSeq, 2)
  await env.closeGroup({ groupId }, id)
})

test('工作树选择器共用实例授权，持有锁与清理需要 manage，读取不要求父会话授权', async t => {
  const env = await openSwarmEnv(useTempDir(t, 'wt-access-'), git)
  t.onTestFinished(() => env.close())
  const { plugins } = env.kernel
  const { id } = await env.createCoord()
  const { groupId } = await env.createGroup(id, 'isolated')
  const worker = { name: 'worker', groupId }
  const grant = policy(env.dataDir, id)
  const dispatch = () => env.dispatchWorker({ ...worker, prompt: 'Stand by', isolation: 'worktree', wake: false }, id)
  const before = env.kernel.conversations.listConversations().map(c => c.id)
  grant([hub, 'Admin'], [{ provider: WORKTREE_ID, kind: 'worktrees', id: 'all' }, 'Editor'])
  await assert.rejects(dispatch(), denied)
  assert.deepEqual(env.kernel.conversations.listConversations().map(c => c.id), before)
  grant([hub, 'Admin'])
  const { worktreeId, workerConversationId } = await dispatch()
  assert.ok(worktreeId)
  const call = <T = unknown>(action: string, input: object = {}) => plugins.invokeAction(WORKTREE_ID, action, input, { conversationId: id }) as Promise<T>
  const list = async () => (await call<{ worktrees: { id: string; path: string; hold?: { holdId: string } }[] }>('list_worktrees')).worktrees
  const { path, hold } = (await list())[0]!
  assert.ok(hold)
  const resource = tree(worktreeId)
  const child = conversationResource(workerConversationId)
  grant([resource, 'Viewer'], [child, 'Viewer'], [local, 'Participant'])
  assert.deepEqual((await list()).map(w => w.id), [worktreeId])
  await call('inspect_worktree', { path })
  await assert.rejects(call('cleanup_worktree', { worktreeId, force: true }), denied)
  for (const scope of [resource, child, local]) {
    grant([hub, 'Admin'], [scope, 'None'])
    assert.deepEqual(await list(), [])
    for (const selector of [{ worktreeId }, { conversationId: workerConversationId }, { path, nodeId: 'local' }]) {
      await assert.rejects(call('inspect_worktree', selector), denied)
      await assert.rejects(call('inspect_worktree_file', { ...selector, filePath: 'file.txt' }), denied)
      await assert.rejects(call('cleanup_worktree', { ...selector, force: true }), denied)
    }
  }
  grant([hub, 'Admin'], [resource, 'Editor'])
  for (const action of ['release_worktree_hold', 'cleanup_held_worktree']) {
    await assert.rejects(plugins.invokeAction(WORKTREE_ID, action, { worktreeId, holdId: hold.holdId }, { conversationId: id },
      { surface: 'plugin', callerPluginId: SWARM_PLUGIN_ID }), denied)
  }
  await assert.rejects(env.archiveWorker({ ...worker, keepWorktree: true }, id), denied)
  assert.equal((await list())[0]?.hold?.holdId, hold.holdId)
  assert.ok(existsSync(path))
  grant([hub, 'Admin'])
  await env.archiveWorker({ ...worker, keepWorktree: true }, id)
  assert.equal((await list())[0]?.hold, undefined)
  await call('cleanup_worktree', { worktreeId, deleteBranch: true, allowUnverifiedUsage: true })
  assert.ok(!existsSync(path))
  grant([hub, 'Admin'], [resource, 'None'])
  assert.deepEqual(await list(), [])
  await assert.rejects(call('inspect_worktree', { worktreeId }), denied)
})

test('当前工作树的创建、定位、复用和解绑按实际实例复核，清理拒绝时保持原绑定', async t => {
  const env = await openSwarmEnv(useTempDir(t, 'wt-current-'), git)
  t.onTestFinished(() => env.close())
  const { id } = await env.createCoord()
  const grant = policy(env.dataDir, id)
  const call = (action: string, input: object = {}) => env.kernel.plugins.invokeAction(WORKTREE_ID, action, input, { conversationId: id })
  const attach = () => call('worktree_attach_current') as Promise<{ worktreeId: string; path: string; reused: boolean }>
  const cleanup = () => call('worktree_detach_current', { cleanup: true, deleteBranch: true, allowUnverifiedUsage: true })
  const coord = conversationResource(id)
  grant([hub, 'Admin'], [local, 'Participant'])
  await assert.rejects(attach(), denied)
  grant([hub, 'Admin'], [coord, 'Viewer'])
  await assert.rejects(attach(), denied)
  grant([hub, 'Admin'])
  const { worktreeId, path } = await attach()
  for (const ref of [tree(worktreeId), coord, local]) {
    grant([hub, 'Admin'], [ref, 'None'])
    await assert.rejects(call('resolve_worktree'), denied)
    await assert.rejects(attach(), denied)
    await assert.rejects(cleanup(), denied)
  }
  grant([tree(worktreeId), 'Editor'], [local, 'Editor'], [coord, 'Editor'])
  assert.equal((await attach()).reused, true)
  await assert.rejects(cleanup(), denied)
  assert.equal(env.kernel.conversations.getConversation(id).cwd, path)
  await call('worktree_detach_current')
  assert.equal(env.kernel.conversations.getConversation(id).cwd, env.repoDir)
  grant([tree(worktreeId), 'Admin'], [local, 'Editor'], [coord, 'Editor'])
  assert.equal((await attach()).worktreeId, worktreeId)
  await cleanup()
  assert.ok(!existsSync(path))
})

test('合并汇报不能丢弃第二个发帖人的委托，重启后按当前策略重验', async t => {
  const env = await openSwarmEnv(useTempDir(t, 'sw-report-'), git)
  const { dataDir, repoDir: cwd, faux } = env
  const { id } = await env.createCoord()
  const { groupId } = await env.createGroup(id, 'reports')
  const senders = [await env.createCoord('first'), await env.createCoord('second')]
  for (const sender of senders) {
    await env.invoke('board_post', { groupId, to: ['coordinator'], kind: 'comment', body: `from ${sender.id}`, wake: false }, sender.id)
  }
  await env.close()
  mutateGroupMeta(dataDir, groupId, g => { g.coordinatorPendingSeq = g.headSeq })
  const grant = policy(dataDir, senders[1]!.id)
  grant([hub, 'Admin'], [group(groupId), 'Viewer'])
  const blocked = await openSwarmRuntime({ dataDir, cwd, faux })
  try {
    assert.deepEqual(await getInputEntries(blocked.kernel, id), [])
    assert.equal(readGroupMeta(dataDir, groupId).coordinatorNotifiedSeq, 0)
  } finally { await blocked.close() }
  grant([hub, 'Admin'])
  faux.setResponses([fauxAssistantMessage('Received')])
  const restored = await openSwarmRuntime({ dataDir, cwd, faux })
  t.onTestFinished(() => restored.close())
  await waitSwarmIdle(restored.kernel, id)
  assert.equal((await getInputEntries(restored.kernel, id)).length, 1)
  assert.equal(readGroupMeta(dataDir, groupId).coordinatorNotifiedSeq, 2)
})

test('重启恢复按原派工主体的当前策略投递，撤权时保留游标，恢复授权后仅投递一次', async t => {
  const env = await openSwarmEnv(useTempDir(t, 'sw-replay-'), git)
  const { dataDir, repoDir: cwd, faux } = env
  const { id } = await env.createCoord()
  const { groupId } = await env.createGroup(id, 'pending')
  const { workerConversationId } = await env.dispatchWorker({ groupId, name: 'peer', wake: false, prompt: 'Wait for input' }, id)
  const board = await env.invoke('board_read', { groupId }, id)
  assert.ok(!JSON.stringify(board).includes(`agent:${id}`))
  await env.close()
  mutateGroupMeta(dataDir, groupId, g => { g.members[0]!.pendingWakeupSeq = g.headSeq })
  const grant = policy(dataDir, id)
  grant([hub, 'Admin'], [member(groupId, 'peer'), 'Viewer'])
  const blocked = await openSwarmRuntime({ dataDir, cwd, faux })
  try {
    assert.deepEqual(await getInputEntries(blocked.kernel, workerConversationId), [])
    assert.equal(readGroupMeta(dataDir, groupId).members[0]?.readCursorSeq, 0)
  } finally { await blocked.close() }
  grant([hub, 'Admin'])
  setSwarmRoleResponses(faux, { peer: [fauxBoardPost(['coordinator'], 'done', 'Ready'), fauxAssistantMessage('Done')], coordinator: [fauxAssistantMessage('Noted')] })
  const restored = await openSwarmRuntime({ dataDir, cwd, faux })
  t.onTestFinished(() => restored.close())
  await waitSwarmIdle(restored.kernel, workerConversationId, id)
  assert.equal((await getInputEntries(restored.kernel, workerConversationId)).length, 1)
  assert.ok(readGroupMeta(dataDir, groupId).members[0]!.readCursorSeq >= 1)
})
