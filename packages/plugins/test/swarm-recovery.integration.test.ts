/**
 * `builtin:swarm` 崩溃重放与启动单真源对账组合层集成测试（Integration 档）：
 * 1) replay:'safe' 工具在 tool_result 强杀窗口下的端到端去重重放（dispatch_worker 与 board_post）；
 * 2) 启动单真源收敛：WAL 尾行截断回滚、孤儿/错配标签收敛、孤儿 Swarm Worktree 清理（不越权）；
 * 3) runtime.started 对账：inflightWakeup 未提交死锁恢复、漏收 turn_settled 哑巴续催与异常自动 blocker。
 */
import { afterAll, describe, test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'

import { createEnvFabric } from '@helmx/envfabric'
import { startHub } from '@helmx/hub-http'
import { KernelRuntime } from '@helmx/kernel'
import { createPlatform } from '@helmx/platform'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { PROCESS_SCAN_SUPPORTED } from '@helmx/test-kit/node'
import { createNodeDaemon, type NodeDaemon } from '../../node/src/index.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { createWorktreePlugin } from '../src/worktree.js'
import { createGitTemplate, deferred, makeFauxProvider, useTempDir, waitFor, type FauxProviderHandle } from './helpers/plugin-test-env.js'
import {
  PI_AI_FAUX_URL, WORKFLOW_ID, WORKTREE_ID, buildSwarmSeederOpenSnippet, captureRequestMeta, createSwarmSquad,
  fauxBash, fauxBoardPost, openSwarmEnv, openSwarmRuntime, parseSeedLine, readBoardPosts, setSwarmRoleResponses,
  spawnSigkillSeeder, swarmInvoke, waitConvSettled, waitSwarmIdle, worktreeInvoke,
} from './helpers/swarm-integration-env.js'
import {
  ARCHIVED_WORKER_TAG, COORDINATOR_TAG, SWARM_PLUGIN_ID, WORKER_TAG, createSwarmPlugin,
  type BoardPost, type BoardViewDoc, type CollabGroupRecord,
} from '../src/swarm.js'

const groupPaths = (dataDir: string, groupId: string) => {
  const dir = join(dataDir, 'plugins', 'builtin%3Aswarm', 'groups', groupId)
  return { dir, metaPath: join(dir, 'meta.json'), boardPath: join(dir, 'board.jsonl') }
}

const readGroupMeta = (dataDir: string, groupId: string) =>
  JSON.parse(readFileSync(groupPaths(dataDir, groupId).metaPath, 'utf8')) as CollabGroupRecord

const writeGroupDiskState = (dataDir: string, groupId: string, posts: BoardPost[], mutateMeta: (meta: CollabGroupRecord) => void) => {
  const { metaPath, boardPath } = groupPaths(dataDir, groupId)
  writeFileSync(boardPath, `${posts.map((p) => JSON.stringify(p)).join('\n')}\n`, 'utf8')
  const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as CollabGroupRecord
  mutateMeta(meta)
  writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
}

const makeBoardPost = (
  groupId: string, seq: number, from: string, to: string[], kind: BoardPost['kind'], body: string, extra: Partial<BoardPost> = {},
): BoardPost => ({
  groupId, seq, from, to, resolvedTargets: to, wake: true, kind, refs: [], body, createdAt: Date.now(), ...extra,
})

type CollabMember = CollabGroupRecord['members'][number]
const makeMember = (name: string, conversationId: number, cwd: string, extra: Partial<CollabMember> = {}): CollabMember => ({
  name, conversationId, profileId: 'assistant', access: 'readwrite', isolation: 'inherit',
  nodeId: 'local', cwd, lifecycle: 'active', readCursorSeq: 0, pendingWakeupSeq: 0, createdAt: Date.now(), ...extra,
})

const createWorkerConv = async (kernel: KernelRuntime, cwd: string, title: string, extra: Record<string, unknown> = {}) =>
  (await kernel.conversations.createConversation({ title, profileId: 'assistant', cwd, ownedBy: 'helmx', tags: [WORKER_TAG], ...extra })).id

const acquirePluginWorktree = async (
  kernel: KernelRuntime, conversationId: number, parentConversationId: number, requestCwd: string, callerPluginId: string, holdId: string, label: string,
) =>
  (await kernel.plugins.invokeAction(WORKTREE_ID, 'acquire_worktree', { conversationId, parentConversationId, requestCwd, hold: { holdId, label } }, {}, { surface: 'plugin', callerPluginId } as never)) as { worktreeId: string }

const assertOrphanWorktreeReclaimed = async (kernel: KernelRuntime, worktreeId: string, ctx: string) => {
  const inspect = await worktreeInvoke<{ exists: boolean; record?: { hold?: unknown } }>(kernel, 'inspect_worktree', { worktreeId })
  if (PROCESS_SCAN_SUPPORTED) {
    assert.equal(inspect.exists, false, `${ctx}: orphan swarm hold must be reclaimed (worktree removed)`)
  } else {
    assert.equal(inspect.exists, true, `${ctx}: fail-closed reconcile must keep the worktree directory`)
    assert.equal(inspect.record?.hold, undefined, `${ctx}: orphan hold must still be released on fail-closed platforms`)
  }
}

const getInputEntries = async (kernel: KernelRuntime, convId: number, limit = 50) =>
  (await kernel.conversations.getConversationDetail(convId, { limit })).entries.filter((e) => e.kind === 'helmx.input')

const openMinimalKernel = (dataDir: string, cwd: string, faux: FauxProviderHandle, extra: Record<string, unknown> = {}) =>
  KernelRuntime.open({
    execution: createEnvFabric, platform: createPlatform, buildProvider: createPluginBuildProvider(),
    dataDir, cwd, model: 'faux/faux-1', providers: [faux.provider], autoResume: false, ...extra,
  })

describe('builtin:swarm crash replay & boot reconciliation', { concurrent: true }, () => {
  const gitTemplate = createGitTemplate()
  afterAll(() => gitTemplate.cleanup())

  test('swarm-int8: SIGKILL before toolResult commit replays swarm_dispatch_worker and swarm_board_post idempotently with replay=safe', async (t) => {
    const root = useTempDir(t, 'helmx-swarm-replay-both-')
    const [dataDir, repoDir] = [join(root, 'data'), join(root, 'repo')]
    gitTemplate.cloneTo(repoDir)

    const seedBothScript = `
      import { writeSync } from 'node:fs'
      import { fauxProvider, fauxAssistantMessage, fauxToolCall } from ${JSON.stringify(PI_AI_FAUX_URL)}
      ${buildSwarmSeederOpenSnippet()}
      const faux = fauxProvider({ models: [{ id: 'faux-1' }], tokensPerSecond: 500 })
      const sectionOf = (ctx) => ctx.messages.find((m) => m.role === 'system' && typeof m.sections?.['swarm.active_group'] === 'string')?.sections['swarm.active_group'] ?? ''
      let coordADispatched = false, coderBPosted = false
      const never = () => new Promise(() => {})
      faux.setResponses(Array.from({ length: 16 }, () => (ctx) => {
        const sec = sectionOf(ctx)
        if (sec.includes('role="worker"') && sec.includes('name="coder-a"')) return never()
        if (sec.includes('role="worker"') && sec.includes('name="coder-b"')) {
          if (coderBPosted) return never()
          coderBPosted = true
          return fauxAssistantMessage([fauxToolCall('swarm_board_post', { to: ['coordinator'], kind: 'done', body: 'Single idempotent done post.' })], { stopReason: 'toolUse' })
        }
        if (sec.includes('role="coordinator"') && !coordADispatched) {
          coordADispatched = true
          return fauxAssistantMessage([fauxToolCall('swarm_dispatch_worker', { name: 'coder-a', isolation: 'worktree', prompt: 'Complete task once after dispatch replay.' })], { stopReason: 'toolUse' })
        }
        return never()
      }))
      const app = await openSwarmApp({ dataDir: ${JSON.stringify(dataDir)}, cwd: ${JSON.stringify(repoDir)}, model: 'faux/faux-1', providers: [faux.provider] })
      let trappedDispatchInfo, trappedPost = false
      const killIfReady = () => {
        if (trappedDispatchInfo !== undefined && trappedPost) {
          writeSync(1, 'TRAPPED_DISPATCH=' + JSON.stringify(trappedDispatchInfo) + '\\nTRAPPED_POST=1\\n')
          process.kill(process.pid, 'SIGKILL')
        }
      }
      const origExecTool = app.kernel.plugins.executeTool.bind(app.kernel.plugins)
      app.kernel.plugins.executeTool = async (name, input, ctx) => {
        const result = await origExecTool(name, input, ctx)
        if (name === 'swarm_dispatch_worker') { trappedDispatchInfo = { callId: ctx?.callId }; killIfReady(); await never() }
        if (name === 'swarm_board_post') { trappedPost = true; killIfReady(); await never() }
        return result
      }
      const mkSquad = async (title, gTitle) => {
        const coord = await app.kernel.conversations.createConversation({ title, profileId: 'assistant', cwd: ${JSON.stringify(repoDir)} })
        const { groupId } = await app.kernel.plugins.invokeAction(${JSON.stringify(SWARM_PLUGIN_ID)}, 'create_group', { title: gTitle, conversationId: coord.id })
        return { coordId: coord.id, groupId }
      }
      const a = await mkSquad('Replay Dispatch Coord', 'Replay Dispatch Squad')
      writeSync(1, 'GROUP_INFO=' + JSON.stringify(a) + '\\n')
      const b = await mkSquad('Post Replay Coord', 'Post Replay Squad')
      const workerB = await app.kernel.plugins.invokeAction(${JSON.stringify(SWARM_PLUGIN_ID)}, 'dispatch_worker', { prompt: 'Post done once.', name: 'coder-b' }, { conversationId: b.coordId })
      writeSync(1, 'POST_INFO=' + JSON.stringify({ ...b, workerId: workerB.workerConversationId }) + '\\n')
      void app.kernel.conversations.submitInput(a.coordId, 'Dispatch coderA worker.')
      await never()
    `

    const res = await spawnSigkillSeeder(t, root, 'seed-replay-both-kill.mjs', seedBothScript, /^TRAPPED_POST=1\r?$/m)
    assert.ok(res.stdout.includes('TRAPPED_DISPATCH=') && res.stdout.includes('TRAPPED_POST=1'), `unexpected stdout: ${res.stdout}`)
    const infoA = parseSeedLine<{ coordId: number; groupId: string }>(res.stdout, 'GROUP_INFO=')
    const infoB = parseSeedLine<{ coordId: number; groupId: string; workerId: number }>(res.stdout, 'POST_INFO=')

    const faux = makeFauxProvider({ models: [{ id: 'faux-1' }] })
    const queues = {
      coderA: [fauxBoardPost(['coordinator'], 'done', 'Finished after dispatch replay.'), fauxAssistantMessage('Coder finished cleanly.')],
      coderB: [fauxAssistantMessage('Coder completed after board_post replay.')],
      coordA: [fauxAssistantMessage('Coordinator observed idempotent dispatch replay result.'), fauxAssistantMessage('Coordinator acknowledged coder done report.')],
      coordB: [fauxAssistantMessage('Coordinator acknowledged single done report.')],
    }
    faux.setResponses(Array.from({ length: 32 }, () => (ctx) => {
      const sec = captureRequestMeta(ctx.messages as unknown as Record<string, unknown>[]).sectionsById['swarm.active_group'] ?? ''
      if (sec.includes('role="worker"') && sec.includes('name="coder-a"')) return queues.coderA.shift() ?? fauxAssistantMessage('CoderA idle.')
      if (sec.includes('role="worker"') && sec.includes('name="coder-b"')) return queues.coderB.shift() ?? fauxAssistantMessage('CoderB idle.')
      if (sec.includes(infoA.groupId)) return queues.coordA.shift() ?? fauxAssistantMessage('CoordA idle.')
      if (sec.includes(infoB.groupId)) return queues.coordB.shift() ?? fauxAssistantMessage('CoordB idle.')
      throw new Error(`Unexpected faux request for section: ${sec}`)
    }))

    const app = await openSwarmRuntime({ dataDir, cwd: repoDir, faux })
    t.onTestFinished(() => app.close())
    await waitConvSettled(app.kernel, [{ id: infoA.coordId, minCompletion: 2 }, { id: infoB.workerId, minCompletion: 1 }, { id: infoB.coordId, minCompletion: 1 }])

    const metaA = readGroupMeta(dataDir, infoA.groupId)
    assert.equal(metaA.members.length, 1, 'replaying swarm_dispatch_worker must not duplicate members')
    const coderA = metaA.members[0]!
    await waitSwarmIdle(app.kernel, coderA.conversationId!, infoA.coordId)

    const wtList = await worktreeInvoke<{ worktrees: Array<{ status: string }> }>(app.kernel, 'list_worktrees')
    assert.equal(wtList.worktrees.filter((w) => w.status === 'active').length, 1)

    const coordDetailA = await app.kernel.conversations.getConversationDetail(infoA.coordId, { limit: 50 })
    assert.equal(coordDetailA.entries.filter((e) => e.kind === 'pi.toolResult' && JSON.stringify(e.data ?? '').includes('swarm_dispatch_worker') && (e.data as { isError?: boolean } | undefined)?.isError === true).length, 0)
    assert.equal((await getInputEntries(app.kernel, coderA.conversationId!)).length, 1)

    assert.equal((await readBoardPosts(app.kernel, infoB.groupId)).filter((p) => p.kind === 'done' && p.from === 'coder-b').length, 1)
    assert.equal((await getInputEntries(app.kernel, infoB.coordId)).filter((e) => JSON.stringify(e.data ?? '').includes('swarm_board_report')).length, 1)
  })

  test('swarm-int9+10: boot reconciliation rolls back WAL, converges tags/orphan worktree holds, wakes uncommitted inflightWakeup, nudges silent-exit, and posts blocker for errored member', async (t) => {
    const root = useTempDir(t, 'helmx-swarm-boot-reconcile-')
    const env1 = await openSwarmEnv(root, gitTemplate)
    let groupId = '', group2Id = '', group10Id = '', swarmOrphanWtId = '', workflowWtId = ''
    let coordId = 0, coderId = 0, orphanCoordId = 0, orphanWorkerId = 0, coord10Id = 0, workerAId = 0, workerBId = 0, workerCId = 0

    try {
      const { kernel } = env1.app
      ;({ coordId, groupId } = await createSwarmSquad(kernel, env1.repoDir, 'Clean Coord', 'WAL & Orphan Squad'))
      setSwarmRoleResponses(env1.faux, {
        coder: [fauxBoardPost(['coordinator'], 'done', 'Initial committed work.'), fauxAssistantMessage('Coder finished cleanly.')],
        coordinator: [fauxAssistantMessage('Coordinator noted initial done.')],
      })
      coderId = (await env1.dispatchWorker({ prompt: 'Post initial done.', name: 'coder' }, coordId)).workerConversationId
      await waitSwarmIdle(kernel, coderId, coordId)
      await env1.archiveWorker({ groupId, name: 'coder' })
      await kernel.conversations.updateConversation(coderId, { tags: [WORKER_TAG] })

      orphanCoordId = (await env1.createCoord('Forked Orphan Coord', { tags: [COORDINATOR_TAG] })).id
      orphanWorkerId = (await env1.createCoord('Orphan Worker', { tags: [WORKER_TAG] })).id
      swarmOrphanWtId = (await acquirePluginWorktree(kernel, (await env1.createCoord('Swarm Orphan WT Holder')).id, coordId, env1.repoDir, SWARM_PLUGIN_ID, 'orphan-crash-hold', 'Orphaned swarm hold')).worktreeId
      workflowWtId = (await acquirePluginWorktree(kernel, (await env1.createCoord('Foreign Workflow WT Holder')).id, coordId, env1.repoDir, WORKFLOW_ID, 'foreign-hold', 'Foreign workflow hold')).worktreeId
      group2Id = (await createSwarmSquad(kernel, env1.repoDir, 'Partial Tail Coord', 'Partial Tail Squad')).groupId

      // Seed int10 conversations + real pre-crash turns for workerB (silent) & workerC (error)
      ;({ coordId: coord10Id, groupId: group10Id } = await createSwarmSquad(kernel, env1.repoDir, 'Reconcile Coord', 'Missed Settlement Squad'))
      ;[workerAId, workerBId, workerCId] = await Promise.all(['Worker A', 'Worker B', 'Worker C'].map((n) => createWorkerConv(kernel, env1.repoDir, n))) as [number, number, number]
      env1.faux.setResponses([
        fauxAssistantMessage('Silent exit response without calling swarm_board_post.'),
        fauxAssistantMessage('Partial failure output.', { stopReason: 'error', errorMessage: 'simulated model crash' }),
      ])
      await kernel.conversations.submitInput(workerBId, '[swarm_worker_brief] Finish task B.', { origin: 'agent', requestId: `swarm-wakeup:${group10Id}:workerB:1-2` })
      await env1.waitIdle(workerBId)
      await kernel.conversations.submitInput(workerCId, '[swarm_worker_brief] Finish task C.', { origin: 'agent', requestId: `swarm-wakeup:${group10Id}:workerC:1-3` })
      await waitFor(() => kernel.conversations.getConversation(workerCId).status !== 'working')
    } finally {
      await env1.close()
    }

    // Mutate int9 WAL files (partial JSON tail + uncommitted post > headSeq)
    const { boardPath: boardPath2 } = groupPaths(env1.dataDir, group2Id)
    writeFileSync(boardPath2, `{"seq":1,"groupId":"${group2Id}"`, 'utf8')
    const committedHeadSeq = readGroupMeta(env1.dataDir, groupId).headSeq
    const { boardPath } = groupPaths(env1.dataDir, groupId)
    const dirtyPost = makeBoardPost(groupId, committedHeadSeq + 1, 'coordinator', ['all'], 'comment', 'Uncommitted crash post that must be rolled back', { resolvedTargets: [], wake: false })
    writeFileSync(boardPath, `${readFileSync(boardPath, 'utf8')}${JSON.stringify(dirtyPost)}\n`, 'utf8')

    // Mutate int10 post-crash board.jsonl + meta.json
    const now = Date.now()
    writeGroupDiskState(env1.dataDir, group10Id, [
      makeBoardPost(group10Id, 1, 'coordinator', ['workerA'], 'brief', 'Task A brief pending uncommitted inflightWakeup.', { createdAt: now - 30 }),
      makeBoardPost(group10Id, 2, 'coordinator', ['workerB'], 'brief', 'Task B brief ended silently before onMemberTurnSettled.', { createdAt: now - 20 }),
      makeBoardPost(group10Id, 3, 'coordinator', ['workerC'], 'brief', 'Task C brief crashed with model error before onMemberTurnSettled.', { createdAt: now - 10 }),
    ], (meta) => {
      meta.headSeq = 3
      meta.members = [
        makeMember('workerA', workerAId, env1.repoDir, {
          readCursorSeq: 0, pendingWakeupSeq: 1, lastWakeTaskSeq: 1, createdAt: now - 30,
          inflightWakeup: { requestId: `swarm-wakeup:${group10Id}:workerA:1-1`, fromSeq: 1, toSeq: 1, baseCompletionSeq: 0 },
        }),
        makeMember('workerB', workerBId, env1.repoDir, { readCursorSeq: 2, pendingWakeupSeq: 2, lastWakeTaskSeq: 2, lastWakeCompletionSeq: 0, createdAt: now - 20 }),
        makeMember('workerC', workerCId, env1.repoDir, { readCursorSeq: 3, pendingWakeupSeq: 3, lastWakeTaskSeq: 3, lastWakeCompletionSeq: 0, createdAt: now - 10 }),
      ]
    })

    const faux2 = makeFauxProvider({ models: [{ id: 'faux-1' }] })
    setSwarmRoleResponses(faux2, {
      workerA: [fauxBoardPost(['coordinator'], 'done', 'Worker A completed after inflightWakeup recovery.'), fauxAssistantMessage('Worker A done.')],
      workerB: [fauxBoardPost(['coordinator'], 'done', 'Worker B completed after recovery nudge.'), fauxAssistantMessage('Worker B done.')],
      coordinator: [1, 2, 3].map((n) => fauxAssistantMessage(`Coordinator acknowledged recovery update ${n}.`)),
    })

    const app2 = await openSwarmRuntime({ dataDir: env1.dataDir, cwd: env1.repoDir, faux: faux2 })
    t.onTestFinished(() => app2.close())
    const { kernel } = app2
    await waitConvSettled(kernel, [{ id: workerAId, minCompletion: 1 }, { id: workerBId, minCompletion: 2 }, { id: coord10Id, minCompletion: 1 }])
    await waitSwarmIdle(kernel, workerAId, workerBId, coord10Id)

    // int9 assertions
    const posts1 = await readBoardPosts(kernel, groupId)
    assert.equal(posts1.every((p) => p.seq <= committedHeadSeq), true)
    assert.equal(posts1.some((p) => p.body.includes('Uncommitted crash post')), false)
    assert.equal(readFileSync(boardPath, 'utf8').trim().split('\n').filter(Boolean).length, committedHeadSeq)
    assert.deepEqual([(await readBoardPosts(kernel, group2Id)).length, readFileSync(boardPath2, 'utf8')], [0, ''])

    for (const [id, tag, expected] of [
      [coordId, COORDINATOR_TAG, true], [orphanCoordId, COORDINATOR_TAG, false],
      [coderId, WORKER_TAG, false], [coderId, ARCHIVED_WORKER_TAG, true], [orphanWorkerId, WORKER_TAG, false],
    ] as const) {
      assert.equal(kernel.conversations.getConversation(id).tags.includes(tag), expected)
    }
    await assertOrphanWorktreeReclaimed(kernel, swarmOrphanWtId, 'int9')
    assert.equal((await worktreeInvoke<{ exists: boolean }>(kernel, 'inspect_worktree', { worktreeId: workflowWtId })).exists, true)

    // int10 assertions
    const posts10 = await readBoardPosts(kernel, group10Id)
    assert.equal(posts10.filter((p) => p.kind === 'done' && p.from === 'workerA').length, 1)
    assert.equal(posts10.filter((p) => p.kind === 'done' && p.from === 'workerB').length, 1)
    const blockerC = posts10.find((p) => p.kind === 'blocker' && p.from === 'system' && p.to.includes('coordinator'))
    assert.ok(blockerC !== undefined && /workerC/.test(blockerC.body))

    assert.equal((await getInputEntries(kernel, workerBId)).filter((e) => JSON.stringify(e.data ?? '').includes('swarm_silent_exit_nudge')).length, 1)
    assert.equal((await kernel.conversations.getConversationDetail(workerCId, { limit: 50 })).entries.some((e) => JSON.stringify(e.data ?? '').includes('swarm_silent_exit_nudge')), false)

    const coordReportText = JSON.stringify((await getInputEntries(kernel, coord10Id)).filter((e) => JSON.stringify(e.data ?? '').includes('swarm_board_report')))
    for (const mention of [/@workerA/, /@workerB/, /@workerC/]) assert.match(coordReportText, mention)
  })

  test('confirms only archived worker failures authorized at settlement and finishes a pending confirmation after restart', async (t) => {
    const env = await openSwarmEnv(useTempDir(t, 'helmx-swarm-archive-errors-'), gitTemplate)
    const { kernel } = env.app
    let archived = 0, newerFailure = 0, unrelated = 0, groupId = ''
    const error = fauxAssistantMessage('', { stopReason: 'error', errorMessage: '429: {"code":"insufficient_quota"}' })
    try {
      const squad = await createSwarmSquad(kernel, env.repoDir, 'Coordinator', 'Archive failures')
      groupId = squad.groupId
      const recruit = async (name: string): Promise<number> => (await env.dispatchWorker({ name, prompt: 'Work on the slice', wake: false }, squad.coordId)).workerConversationId
      const fail = async (id: number): Promise<void> => {
        const previous = kernel.conversations.getConversation(id).completionSeq
        env.faux.setResponses([error, fauxAssistantMessage('Coordinator received the blocker.')])
        await kernel.conversations.submitInput(id, 'A model turn that fails')
        await waitFor(() => {
          const state = kernel.conversations.getConversation(id)
          return state.status === 'error' && state.completionSeq > previous
        })
        await waitSwarmIdle(kernel, id, squad.coordId)
      }
      const retired = await recruit('retired')
      await fail(retired)
      await env.archiveWorker({ groupId, name: 'retired', acknowledgeError: true }, squad.coordId)
      assert.equal(kernel.conversations.getConversation(retired).lastError, undefined)

      archived = await recruit('archived')
      await fail(archived)
      await env.archiveWorker({ groupId, name: 'archived' }, squad.coordId)
      assert.ok(kernel.conversations.getConversation(archived).lastError?.includes('insufficient_quota'))

      newerFailure = await recruit('newer-failure')
      await fail(newerFailure)
      const oldTask = kernel.conversations.getConversation(newerFailure).failureTaskId
      await env.archiveWorker({ groupId, name: 'newer-failure' }, squad.coordId)
      await fail(newerFailure)
      assert.notEqual(kernel.conversations.getConversation(newerFailure).failureTaskId, oldTask)

      unrelated = await createWorkerConv(kernel, env.repoDir, 'Unrelated child', { parentConversationId: squad.coordId, tags: [] })
      await fail(unrelated)
      await env.closeGroup({ groupId, acknowledgeWorkerErrors: true }, squad.coordId)
      assert.equal(kernel.conversations.getConversation(archived).lastError, undefined)
      assert.equal(kernel.conversations.getConversation(newerFailure).status, 'error')
      assert.equal(kernel.conversations.getConversation(unrelated).status, 'error')
      assert.ok((await readBoardPosts(kernel, groupId)).some((post) => post.kind === 'blocker'))

      // Recreate the durable state between closing the group and confirming the worker.
      await kernel.conversations.updateConversation(archived, { clearError: false })
      assert.equal(kernel.conversations.getConversation(archived).status, 'error')
    } finally { await env.close() }
    const meta = readGroupMeta(env.dataDir, groupId)
    writeFileSync(groupPaths(env.dataDir, groupId).metaPath, JSON.stringify({ ...meta, pendingWorkerErrorAcks: 'all' }), 'utf8')
    const reopened = await openSwarmRuntime({ dataDir: env.dataDir, cwd: env.repoDir, faux: env.faux })
    try {
      assert.equal(reopened.kernel.conversations.getConversation(archived).lastError, undefined)
      assert.equal(reopened.kernel.conversations.getConversation(newerFailure).status, 'error')
      assert.equal(reopened.kernel.conversations.getConversation(unrelated).status, 'error')
      assert.equal(readGroupMeta(env.dataDir, groupId).pendingWorkerErrorAcks, undefined)
    } finally { await reopened.close() }
  })

  test('swarm-int11: unanswered pi_submissions do not mark seq notified/read, retry with distinct :r1 requestId, and stop with visible blocker/notification on exhaustion without hot-looping', async (t) => {
    const root = useTempDir(t, 'helmx-swarm-unanswered-int-')
    const env1 = await openSwarmEnv(root, gitTemplate)
    let groupId = '', soloRetryGroupId = '', soloExhaustGroupId = ''
    let coordId = 0, workerAId = 0, workerBId = 0, soloRetryCoordId = 0, soloExhaustCoordId = 0
    let coordBefore = 0, workerABefore = 0, workerBBefore = 0, soloRetryBefore = 0, soloExhaustBefore = 0

    const seedUnanswered = async (convId: number, requestId: string, promptText: string) => {
      const started = deferred<void>()
      env1.faux.setResponses([(_ctx: unknown, _opts: unknown, signal?: AbortSignal) => {
        started.resolve()
        return new Promise<never>((_r, reject) => {
          const onAbort = () => reject(new Error('aborted'))
          if (signal?.aborted) { onAbort(); return }
          signal?.addEventListener('abort', onAbort, { once: true })
        })
      }] as never)
      await env1.app.kernel.conversations.submitInput(convId, promptText, { origin: 'agent', requestId })
      await started.promise
      await env1.app.kernel.conversations.abortConversation(convId)
      await env1.waitIdle(convId)
      assert.equal((await env1.app.kernel.conversations.getConversationSubmission(convId, requestId))?.status, 'unanswered')
    }

    try {
      const { kernel } = env1.app
      ;({ coordId, groupId } = await createSwarmSquad(kernel, env1.repoDir, 'Unanswered Coord', 'Unanswered Recovery Squad'))
      ;[workerAId, workerBId] = await Promise.all(['Worker A', 'Worker B'].map((n) => createWorkerConv(kernel, env1.repoDir, n))) as [number, number]
      ;({ coordId: soloRetryCoordId, groupId: soloRetryGroupId } = await createSwarmSquad(kernel, env1.repoDir, 'Solo Retry Coord', 'Solo Report Retry'))
      ;({ coordId: soloExhaustCoordId, groupId: soloExhaustGroupId } = await createSwarmSquad(kernel, env1.repoDir, 'Solo Exhaust Coord', 'Solo Report Exhaust'))

      for (const [id, reqId, text] of [
        [coordId, `swarm-report:${groupId}:1-1`, 'Aborted coordinator report #1'],
        [workerAId, `swarm-wakeup:${groupId}:workerA:2-2`, 'Aborted workerA wakeup #2'],
        [workerBId, `swarm-wakeup:${groupId}:workerB:3-3:r1`, 'Aborted workerB retry wakeup #3'],
        [soloRetryCoordId, `swarm-report:${soloRetryGroupId}:1-1`, 'Aborted solo report #1'],
        [soloExhaustCoordId, `swarm-report:${soloExhaustGroupId}:1-1:r1`, 'Aborted solo retry report #1'],
      ] as const) {
        await seedUnanswered(id, reqId, text)
      }
      ;[coordBefore, workerABefore, workerBBefore, soloRetryBefore, soloExhaustBefore] = [coordId, workerAId, workerBId, soloRetryCoordId, soloExhaustCoordId]
        .map((id) => kernel.conversations.getConversation(id).completionSeq) as [number, number, number, number, number]
    } finally {
      await env1.close()
    }

    const now = Date.now()
    writeGroupDiskState(env1.dataDir, groupId, [
      makeBoardPost(groupId, 1, 'workerA', ['coordinator'], 'review', 'Critical review finding #1 that must survive unanswered report recovery.', { createdAt: now - 30 }),
      makeBoardPost(groupId, 2, 'coordinator', ['workerA'], 'brief', 'Task #2 for workerA after unanswered wakeup.', { createdAt: now - 20 }),
      makeBoardPost(groupId, 3, 'coordinator', ['workerB'], 'brief', 'Task #3 for workerB whose retry already went unanswered.', { createdAt: now - 10 }),
    ], (meta) => {
      meta.headSeq = 3; meta.coordinatorNotifiedSeq = 0; meta.coordinatorPendingSeq = 1
      meta.inflightReport = { requestId: `swarm-report:${groupId}:1-1`, fromSeq: 1, toSeq: 1, baseCompletionSeq: 0, hadActiveWorkers: false }
      meta.members = [
        makeMember('workerA', workerAId, env1.repoDir, {
          readCursorSeq: 1, pendingWakeupSeq: 2, lastWakeTaskSeq: 2, createdAt: now - 20,
          inflightWakeup: { requestId: `swarm-wakeup:${groupId}:workerA:2-2`, fromSeq: 2, toSeq: 2, baseCompletionSeq: 0 },
        }),
        makeMember('workerB', workerBId, env1.repoDir, {
          readCursorSeq: 0, pendingWakeupSeq: 3, lastWakeTaskSeq: 3, createdAt: now - 10,
          inflightWakeup: { requestId: `swarm-wakeup:${groupId}:workerB:3-3:r1`, fromSeq: 3, toSeq: 3, baseCompletionSeq: 0, attempt: 1 },
        }),
      ]
    })

    for (const [gid, reqId, attempt] of [
      [soloRetryGroupId, `swarm-report:${soloRetryGroupId}:1-1`, undefined],
      [soloExhaustGroupId, `swarm-report:${soloExhaustGroupId}:1-1:r1`, 1],
    ] as const) {
      writeGroupDiskState(env1.dataDir, gid, [makeBoardPost(gid, 1, 'solo', ['coordinator'], 'done', `Solo report payload for ${gid}.`, { createdAt: now - 5 })], (m) => {
        m.headSeq = 1; m.coordinatorNotifiedSeq = 0; m.coordinatorPendingSeq = 1
        m.inflightReport = { requestId: reqId, fromSeq: 1, toSeq: 1, baseCompletionSeq: 0, hadActiveWorkers: false, ...(attempt !== undefined ? { attempt } : {}) }
      })
    }

    // Restart 1
    const faux2 = makeFauxProvider({ models: [{ id: 'faux-1' }] })
    setSwarmRoleResponses(faux2, {
      workerA: [fauxBoardPost(['coordinator'], 'done', 'Worker A delivered after :r1 recovery.'), fauxAssistantMessage('Worker A done.')],
      coordinator: [1, 2, 3].map((n) => fauxAssistantMessage(`Coordinator processed recovered report ${n}.`)),
    })
    const app2 = await openSwarmRuntime({ dataDir: env1.dataDir, cwd: env1.repoDir, faux: faux2, autoStart: false })
    const errorNotifications: Array<{ title?: string; body?: string; level?: string }> = []
    let unsubNotif: (() => void) | undefined
    let blockerCountAfterBoot1 = 0
    try {
      const { kernel } = app2
      unsubNotif = kernel.events.subscribe((frame) => {
        if (frame.event.type === 'notification') {
          const p = frame.event as { title?: string; body?: string; level?: string }
          if (p.level === 'error') errorNotifications.push(p)
        }
      })
      await kernel.start()
      await waitConvSettled(kernel, [
        { id: workerAId, minCompletion: workerABefore + 1 },
        { id: coordId, minCompletion: coordBefore + 1 },
        { id: soloRetryCoordId, minCompletion: soloRetryBefore + 1 },
      ], 10_000)
      await waitSwarmIdle(kernel, workerAId, coordId, soloRetryCoordId)

      assert.ok((await getInputEntries(kernel, workerAId, 30)).some((e) => (e.data as { id?: string } | undefined)?.id === `swarm-wakeup:${groupId}:workerA:2-2:r1`))
      assert.ok((await getInputEntries(kernel, soloRetryCoordId, 30)).some((e) => (e.data as { id?: string } | undefined)?.id === `swarm-report:${soloRetryGroupId}:1-1:r1`))

      const soloRetryMeta = readGroupMeta(env1.dataDir, soloRetryGroupId)
      assert.deepEqual([soloRetryMeta.coordinatorNotifiedSeq, soloRetryMeta.reportRecovery], [1, undefined])

      const soloExhaustMeta = readGroupMeta(env1.dataDir, soloExhaustGroupId)
      assert.deepEqual([soloExhaustMeta.coordinatorNotifiedSeq, soloExhaustMeta.reportRecovery?.exhausted, kernel.conversations.getConversation(soloExhaustCoordId).completionSeq], [0, true, soloExhaustBefore])
      assert.ok(errorNotifications.some((n) => (n.title ?? '').includes(soloExhaustGroupId) || (n.body ?? '').includes('unanswered')))

      const coordReports = (await getInputEntries(kernel, coordId, 30)).filter((e) => JSON.stringify(e.data ?? '').includes('swarm_board_report'))
      assert.ok(coordReports.length >= 1)
      assert.match(JSON.stringify(coordReports), /Critical review finding #1 that must survive unanswered report recovery\./)

      const posts = await readBoardPosts(kernel, groupId)
      assert.equal(posts.filter((p) => p.kind === 'done' && p.from === 'workerA').length, 1)
      const blockersB = posts.filter((p) => p.kind === 'blocker' && p.from === 'system' && p.body.includes('@workerB'))
      assert.equal(blockersB.length, 1)
      blockerCountAfterBoot1 = blockersB.length

      const memberB = readGroupMeta(env1.dataDir, groupId).members.find((m) => m.name === 'workerB')!
      assert.deepEqual([memberB.readCursorSeq, memberB.wakeupRecovery?.exhausted, kernel.conversations.getConversation(workerBId).completionSeq], [0, true, workerBBefore])
      assert.equal((await getInputEntries(kernel, workerBId, 30)).length, 1)
    } finally {
      unsubNotif?.()
      await app2.close()
    }

    // Restart 2: verify zero infinite loop
    const faux3 = makeFauxProvider({ models: [{ id: 'faux-1' }] })
    faux3.setResponses([])
    const app3 = await openSwarmRuntime({ dataDir: env1.dataDir, cwd: env1.repoDir, faux: faux3 })
    t.onTestFinished(() => app3.close())
    await waitFor(() => app3.kernel.plugins.activeTaskCount(SWARM_PLUGIN_ID) === 0)
    assert.equal((await readBoardPosts(app3.kernel, groupId)).filter((p) => p.kind === 'blocker' && p.from === 'system' && p.body.includes('@workerB')).length, blockerCountAfterBoot1)
    assert.deepEqual([app3.kernel.conversations.getConversation(workerBId).completionSeq, app3.kernel.conversations.getConversation(soloExhaustCoordId).completionSeq], [workerBBefore, soloExhaustBefore])
  })

  test('swarm-int12: swarm-core reconcileAfter orders reconciliation strictly after workflow and worktree regardless of plugin registration order', async (t) => {
    const root = useTempDir(t, 'helmx-swarm-reconcile-order-')
    const env1 = await openSwarmEnv(root, gitTemplate)
    let orphanWtId = ''
    try {
      const coord = await env1.createCoord('Order Coord')
      const orphanConv = await env1.createCoord('Orphan WT Conv')
      orphanWtId = (await acquirePluginWorktree(env1.app.kernel, orphanConv.id, coord.id, env1.repoDir, SWARM_PLUGIN_ID, 'grp_rev_order:orphan', 'Orphan hold for registration-order test')).worktreeId
    } finally {
      await env1.close()
    }

    const faux2 = makeFauxProvider({ models: [{ id: 'faux-1' }] })
    faux2.setResponses([])
    const kernel = await openMinimalKernel(env1.dataDir, env1.repoDir, faux2)
    t.onTestFinished(() => kernel.close())

    const reconcileOrder: string[] = []
    const wrapReconcile = (pluginDef: ReturnType<typeof createSwarmPlugin>) => ({
      ...pluginDef,
      definePlugin(ctx: Parameters<typeof pluginDef.definePlugin>[0]) {
        const origService = ctx.service.bind(ctx)
        return pluginDef.definePlugin({
          ...ctx,
          service: (spec) => origService({
            ...spec,
            ...(spec.reconcile ? {
              async reconcile() { reconcileOrder.push(`${pluginDef.id}:begin`); await spec.reconcile!(); reconcileOrder.push(`${pluginDef.id}:end`) },
            } : {}),
          }),
        })
      },
    })

    // Deliberately register swarm BEFORE workflow and worktree
    for (const p of [createSwarmPlugin(), createWorkflowPlugin(), createWorktreePlugin()]) await kernel.plugins.register(wrapReconcile(p))
    await kernel.start()
    await waitFor(() => kernel.plugins.activeTaskCount(SWARM_PLUGIN_ID) === 0)

    assert.deepEqual(reconcileOrder, ['builtin:workflow:begin', 'builtin:workflow:end', 'builtin:worktree:begin', 'builtin:worktree:end', 'builtin:swarm:begin', 'builtin:swarm:end'])
    await assertOrphanWorktreeReclaimed(kernel, orphanWtId, 'int12')
  })

  test('swarm-int24: restart after abort_worker keeps paused wakeup disarmed, and crash-window recovery classifies settled error/aborted turn before pendingWakeupSeq', async (t) => {
    const root = useTempDir(t, 'helmx-swarm-abort-recover-')
    const env1 = await openSwarmEnv(root, gitTemplate)
    let groupAId = '', groupBId = '', workerAId = 0, coordBId = 0, workerErrId = 0, workerAbrtId = 0

    try {
      const { kernel } = env1.app
      // Part A: real abort_worker with paused wakeup before shutdown
      const { coordId: coordAId, groupId } = await createSwarmSquad(kernel, env1.repoDir, 'Restart Abort Coord', 'Restart Abort Squad')
      groupAId = groupId
      env1.faux.setResponses([fauxBash('sleep 30')])
      workerAId = (await env1.dispatchWorker({ groupId: groupAId, name: 'worker_a', prompt: 'Sleep until aborted.' }, coordAId)).workerConversationId
      await waitFor(() => (kernel.conversations.getConversation(workerAId).doing ?? '').includes('bash'))
      await env1.invoke('board_post', { groupId: groupAId, to: ['worker_a'], kind: 'brief', body: 'Paused before restart' }, coordAId)
      const abortRes = await env1.invoke<{ aborted: boolean; settled: boolean; pausedWakeupCount?: number }>('abort_worker', { groupId: groupAId, name: 'worker_a' }, coordAId)
      assert.deepEqual([abortRes.aborted, abortRes.settled, abortRes.pausedWakeupCount], [true, true, 1])

      // Part B: seed standalone error and aborted worker conversations for crash-window fixture
      ;({ coordId: coordBId, groupId: groupBId } = await createSwarmSquad(kernel, env1.repoDir, 'Crash Window Coord', 'Crash Window Squad'))
      ;[workerErrId, workerAbrtId] = await Promise.all(['Worker Err', 'Worker Abrt'].map((n) => createWorkerConv(kernel, env1.repoDir, n))) as [number, number]

      env1.faux.setResponses([() => { throw new Error('model 503 down') }])
      await kernel.conversations.submitInput(workerErrId, '[swarm_worker_brief] Task #1 for worker_err.', { origin: 'agent', requestId: `swarm-wakeup:${groupBId}:worker_err:1-1` })
      await waitFor(() => kernel.conversations.getConversation(workerErrId).status === 'error')
      await env1.waitIdle(workerErrId)

      env1.faux.setResponses([fauxBash('sleep 30')])
      await kernel.conversations.submitInput(workerAbrtId, '[swarm_worker_brief] Task #2 for worker_abrt.', { origin: 'agent', requestId: `swarm-wakeup:${groupBId}:worker_abrt:2-2` })
      await waitFor(() => (kernel.conversations.getConversation(workerAbrtId).doing ?? '').includes('bash'))
      await kernel.conversations.abortConversation(workerAbrtId)
      await env1.waitIdle(workerAbrtId)
    } finally {
      await env1.close()
    }

    const now = Date.now()
    writeGroupDiskState(env1.dataDir, groupBId, [
      makeBoardPost(groupBId, 1, 'coordinator', ['worker_err'], 'brief', 'Initial task #1 for worker_err.', { createdAt: now - 40 }),
      makeBoardPost(groupBId, 2, 'coordinator', ['worker_abrt'], 'brief', 'Initial task #2 for worker_abrt.', { createdAt: now - 30 }),
      makeBoardPost(groupBId, 3, 'coordinator', ['worker_err'], 'brief', 'Mid-turn brief #3 for worker_err.', { createdAt: now - 20 }),
      makeBoardPost(groupBId, 4, 'coordinator', ['worker_abrt'], 'brief', 'Mid-turn brief #4 for worker_abrt.', { createdAt: now - 10 }),
    ], (meta) => {
      meta.headSeq = 4
      meta.members = [
        makeMember('worker_err', workerErrId, env1.repoDir, { readCursorSeq: 1, pendingWakeupSeq: 3, lastWakeTaskSeq: 3, lastWakeCompletionSeq: 0, createdAt: now - 40 }),
        makeMember('worker_abrt', workerAbrtId, env1.repoDir, { readCursorSeq: 2, pendingWakeupSeq: 4, lastWakeTaskSeq: 4, lastWakeCompletionSeq: 0, createdAt: now - 30 }),
      ]
    })

    const faux2 = makeFauxProvider({ models: [{ id: 'faux-1' }] })
    setSwarmRoleResponses(faux2, { coordinator: [fauxAssistantMessage('Coordinator noted crash-window blocker.')] })
    const app2 = await openSwarmRuntime({ dataDir: env1.dataDir, cwd: env1.repoDir, faux: faux2 })
    t.onTestFinished(() => app2.close())
    const { kernel } = app2

    await waitConvSettled(kernel, [{ id: coordBId, minCompletion: 1 }])
    await kernel.conversations.waitForIdle(coordBId)

    assert.equal(kernel.conversations.getConversation(workerAId).status, 'idle')
    for (const id of [workerAId, workerErrId, workerAbrtId]) assert.equal((await getInputEntries(kernel, id, 20)).length, 1)

    const postsB = await readBoardPosts(kernel, groupBId)
    const errBlocker = postsB.find((p) => p.from === 'system' && p.kind === 'blocker' && p.body.includes('@worker_err'))!
    assert.ok(errBlocker !== undefined)
    assert.deepEqual(errBlocker.refs, [1])
    assert.match(errBlocker.body, /1 pending wakeup post paused/)
    assert.equal(postsB.some((p) => p.from === 'system' && p.kind === 'blocker' && p.body.includes('@worker_abrt')), false)

    const statusB = await swarmInvoke<BoardViewDoc>(kernel, 'board_status', { groupId: groupBId })
    const errMember = statusB.members.find((m) => m.name === 'worker_err')!
    const abrtMember = statusB.members.find((m) => m.name === 'worker_abrt')!
    assert.deepEqual([errMember.readCursorSeq, errMember.pendingWakeupSeq, abrtMember.readCursorSeq, abrtMember.pendingWakeupSeq], [1, 1, 2, 2])
  })

  test('swarm-int13: Swarm boot recovery holds kernel.start() until remote worker node reconnects, then delivers pending wakeup on the online node', async (t) => {
    const root = useTempDir(t, 'helmx-swarm-remote-grace-')
    const [dataDir, nodeDataDir, workDir] = ['data', 'node-data', 'work'].map((d) => join(root, d)) as [string, string, string]
    for (const d of [dataDir, nodeDataDir, workDir]) mkdirSync(d, { recursive: true })

    // Phase 1: issue node token, create idle coord + remote worker, persist active group
    const k1 = await openMinimalKernel(dataDir, workDir, makeFauxProvider({ models: [{ id: 'faux-1' }] }))
    let nodeToken = '', groupId = '', coordConvId = 0, workerConvId = 0
    try {
      await k1.plugins.register(createSwarmPlugin())
      await k1.start()
      nodeToken = (await k1.nodes.issueNodeToken('swarm-grace-node')).token
      coordConvId = (await k1.conversations.createConversation({ title: 'Swarm Grace Coordinator', nodeId: 'local', cwd: workDir, tags: [COORDINATOR_TAG] })).id
      workerConvId = await createWorkerConv(k1, workDir, 'Swarm Grace Remote Worker', { nodeId: 'swarm-grace-node' })
      groupId = (await swarmInvoke<{ groupId: string }>(k1, 'create_group', { title: 'Remote Grace Group' }, coordConvId)).groupId
      await k1.documentStore.flush()
    } finally {
      await k1.close()
    }

    const now = Date.now()
    writeGroupDiskState(dataDir, groupId, [
      makeBoardPost(groupId, 1, 'coordinator', ['remote_worker'], 'brief', 'Execute remote task once swarm-grace-node reconnects.', { createdAt: now - 50 }),
    ], (meta) => {
      meta.headSeq = 1
      meta.members = [makeMember('remote_worker', workerConvId, workDir, { nodeId: 'swarm-grace-node', readCursorSeq: 0, pendingWakeupSeq: 1, lastWakeTaskSeq: 1, createdAt: now - 50 })]
    })

    // Phase 2: reopen with nodeJoinGraceMs, verify grace holds kernel.start() until remote node reconnects
    const faux2 = makeFauxProvider({ models: [{ id: 'faux-1' }] })
    let workerSawOnline = false
    let k2Ref: KernelRuntime | undefined
    faux2.setResponses([
      () => { workerSawOnline = k2Ref?.envFabric.isOnline('swarm-grace-node') === true; return fauxBoardPost(['coordinator'], 'done', 'Remote wakeup completed after node reconnected.') },
      fauxAssistantMessage('Worker finished remote wakeup.'),
      fauxAssistantMessage('Coordinator received remote worker completion.'),
    ])

    const k2 = await openMinimalKernel(dataDir, workDir, faux2, { nodeJoinGraceMs: 8_000 })
    k2Ref = k2
    await k2.plugins.register(createSwarmPlugin())
    const hub = await startHub({ kernel: k2 as never, port: 0 })
    let daemon: NodeDaemon | undefined
    try {
      assert.deepEqual([k2.conversations.getConversation(coordConvId).status, k2.conversations.getConversation(workerConvId).status], ['idle', 'idle'])

      const startedAt = Date.now()
      const startPromise = k2.start()
      await new Promise((r) => setTimeout(r, 200))
      assert.deepEqual([k2.started, k2.conversations.getConversation(workerConvId).completionSeq], [false, 0])

      daemon = await createNodeDaemon({
        hubUrl: hub.url, identity: { nodeId: 'swarm-grace-node', token: nodeToken },
        dataDir: nodeDataDir, reconnectBaseDelayMs: 100, reconnectMaxDelayMs: 400, log: () => undefined,
      })
      assert.ok(await daemon.waitUntilRegistered(), 'remote node daemon should reconnect promptly')

      await startPromise
      assert.ok(Date.now() - startedAt >= 150)
      assert.deepEqual([k2.started, k2.envFabric.isOnline('swarm-grace-node')], [true, true])

      await waitConvSettled(k2, [{ id: workerConvId, minCompletion: 1 }, { id: coordConvId, minCompletion: 1 }])
      assert.equal(workerSawOnline, true)
      assert.ok((await readBoardPosts(k2, groupId)).some((p) => p.from === 'remote_worker' && p.kind === 'done'))
    } finally {
      await daemon?.close()
      await hub.close()
      await k2.close()
    }
  })
})
