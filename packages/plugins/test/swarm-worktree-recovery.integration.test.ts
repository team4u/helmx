/**
 * `builtin:swarm` Worktree SIGKILL 恢复与动态远端节点集成测试（Integration 档）：
 * 1) 真实子进程 SIGKILL 中断 worktree 成员生成 -> 重启无缝续跑、保留 worktree 并正常关组回收；
 * 2) 真实远端节点 (`createNodeDaemon` + `startHub`) 上动态 allocation/handoff/archive/close_group 与清理。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'vitest'

import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { startHub } from '@helmx/hub-http'
import { PROCESS_SCAN_SUPPORTED } from '@helmx/test-kit/node'
import { createNodeDaemon, type NodeDaemon } from '../../node/src/index.js'
import { assertRejectsCode, makeFauxProvider, useTempDir } from './helpers/plugin-test-env.js'
import {
  WORKTREE_ID, PI_AI_FAUX_URL, buildSwarmSeederOpenSnippet, fauxBash, fauxBoardPost, openSwarmEnv, swarmGitTemplate,
  openSwarmRuntime, parseSeedLine, readBoardPosts, readGroupMeta, setSwarmRoleResponses, spawnSigkillSeeder,
  swarmInvoke, waitConvSettled, waitSwarmIdle, worktreeInvoke,
} from './helpers/swarm-integration-env.js'
import {
  SWARM_PLUGIN_ID, ARCHIVED_COORDINATOR_TAG, ARCHIVED_WORKER_TAG, COORDINATOR_TAG, WORKER_TAG,
} from '../src/swarm.js'

describe('builtin:swarm worktree SIGKILL recovery & remote node worktrees', { concurrent: true }, () => {
  const gitTemplate = swarmGitTemplate()

  async function orphan(env: Awaited<ReturnType<typeof openSwarmEnv>>, parentConversationId: number, name: string) {
    const conversationId = (await env.createCoord(name)).id
    return await env.kernel.plugins.invokeAction(WORKTREE_ID, 'acquire_worktree', {
      conversationId, parentConversationId, requestCwd: env.repoDir, hold: { holdId: `grp_lost:${name}`, label: name },
    }, {}, { surface: 'plugin', callerPluginId: SWARM_PLUGIN_ID } as never) as { worktreeId: string; path: string }
  }

  test('recovery preserves dirty files and unmerged commits when a Swarm hold has no member', async (t) => {
    const env = await openSwarmEnv(useTempDir(t, 'helmx-swarm-protect-orphans-'), gitTemplate)
    const { dataDir, repoDir: cwd, faux } = env
    const [dirty, unmerged] = await (async () => {
      const coord = await env.createCoord()
      await env.createGroup(coord.id, 'Remaining group')
      return [await orphan(env, coord.id, 'dirty'), await orphan(env, coord.id, 'unmerged')] as const
    })().finally(() => env.close())
    for (const tree of [dirty, unmerged]) writeFileSync(join(tree.path, 'keep.txt'), 'valuable')
    execFileSync('git', ['add', 'keep.txt'], { cwd: unmerged.path })
    execFileSync('git', ['commit', '-qm', 'test: preserve work'], { cwd: unmerged.path })
    const app = await openSwarmRuntime({ dataDir, cwd, faux })
    t.onTestFinished(() => app.close())
    for (const { worktreeId, path } of [dirty, unmerged]) {
      assert.equal(readFileSync(join(path, 'keep.txt'), 'utf8'), 'valuable')
      const inspected = await worktreeInvoke<{ record: { hold?: unknown } }>(app.kernel, 'inspect_worktree', { worktreeId })
      assert.equal(inspected.record.hold, undefined)
    }
  })

  test('empty board with external ownership evidence refuses recovery before changing tags or cleaning worktrees', async (t) => {
    for (const evidence of ['tags', 'hold']) {
      const env = await openSwarmEnv(useTempDir(t, 'helmx-swarm-empty-store-'), gitTemplate)
      const coord = await env.createCoord('Lost group', { tags: evidence === 'tags' ? [COORDINATOR_TAG] : [] })
      const tree = evidence === 'hold' ? await orphan(env, coord.id, 'held') : undefined
      await env.close()
      const app = await openSwarmRuntime({ dataDir: env.dataDir, cwd: env.repoDir, faux: env.faux, autoStart: false })
      try {
        await assertRejectsCode(() => app.kernel.start(), 'swarm_state_missing', 500)
        if (tree) assert.ok(existsSync(tree.path))
        else assert.ok(app.kernel.conversations.getConversation(coord.id).tags.includes(COORDINATOR_TAG))
      } finally { await app.close() }
    }
  })

  test('swarm-int7: real SIGKILL mid-turn resumes streaming worktree worker with zero duplicate input, keeps worktree active, and cleans up on close_group', async (t) => {
    const root = useTempDir(t, 'helmx-swarm-sigkill-worker-')
    const dataDir = join(root, 'data')
    const repoDir = gitTemplate.cloneTo(join(root, 'repo'))

    const seederScript = `
      import { writeSync } from 'node:fs'
      import { fauxProvider, fauxAssistantMessage } from ${JSON.stringify(PI_AI_FAUX_URL)}
      ${buildSwarmSeederOpenSnippet()}
      const faux = fauxProvider({ models: [{ id: 'faux-1' }], tokensPerSecond: 2, tokenSize: { min: 1, max: 1 } })
      faux.setResponses([fauxAssistantMessage('这是一段Swarm成员在隔离worktree中慢速流式执行任务确保被真实SIGKILL中断的输出内容')])
      const app = await openSwarmApp({ dataDir: ${JSON.stringify(dataDir)}, cwd: ${JSON.stringify(repoDir)}, model: 'faux/faux-1', providers: [faux.provider] })
      const coord = await app.kernel.conversations.createConversation({ title: 'Kill Worker Coord', profileId: 'assistant', cwd: ${JSON.stringify(repoDir)} })
      const { groupId } = await app.kernel.plugins.invokeAction('builtin:swarm', 'create_group', { title: 'Kill Recovery Squad', conversationId: coord.id })
      const worker = await app.kernel.plugins.invokeAction('builtin:swarm', 'dispatch_worker', { prompt: 'Execute task inside isolated worktree and post done.', name: 'coder', isolation: 'worktree' }, { conversationId: coord.id })
      for (let i = 0; i < 1000; i += 1) {
        await new Promise((r) => setTimeout(r, 2))
        if (faux.state.callCount >= 1 && app.kernel.conversations.getConversation(worker.workerConversationId).status === 'working') break
      }
      if (faux.state.callCount < 1) { process.stderr.write('seeder did not reach worker faux call\\n'); process.exit(3) }
      writeSync(1, 'SEED_RESULT=' + JSON.stringify({ coordId: coord.id, groupId, workerId: worker.workerConversationId }) + '\\n')
      process.kill(process.pid, 'SIGKILL')
    `
    const { stdout } = await spawnSigkillSeeder(t, root, 'seed-worker-kill', seederScript, /^SEED_RESULT=/m)
    const seeded = parseSeedLine<{ coordId: number; groupId: string; workerId: number }>(stdout, 'SEED_RESULT=')

    const preCoder = readGroupMeta(dataDir, seeded.groupId).members.find((m) => m.name === 'coder')
    assert.ok(preCoder?.worktreeId !== undefined, 'pre-restart worker must hold worktreeId')

    const faux = makeFauxProvider({ models: [{ id: 'faux-1' }] })
    setSwarmRoleResponses(faux, {
      coder: [fauxBoardPost(['coordinator'], 'done', 'Recovered from SIGKILL and finished worktree task.'), fauxAssistantMessage('Worker finished after SIGKILL recovery.')],
      coordinator: [fauxAssistantMessage('Coordinator received recovery done report.')],
    })

    const app = await openSwarmRuntime({ dataDir, cwd: repoDir, faux })
    t.onTestFinished(() => app.close())
    const { kernel } = app

    try {
      await waitConvSettled(kernel, [{ id: seeded.workerId, minCompletion: 1 }, { id: seeded.coordId, minCompletion: 1 }])
    } catch (err) {
      const [wDetail, cDetail] = await Promise.all([
        kernel.conversations.getConversationDetail(seeded.workerId, { limit: 20 }),
        kernel.conversations.getConversationDetail(seeded.coordId, { limit: 20 }),
      ])
      throw new Error(`${(err as Error).message}\nworker=${JSON.stringify(kernel.conversations.getConversation(seeded.workerId))}\ncoord=${JSON.stringify(kernel.conversations.getConversation(seeded.coordId))}\nwEntries=${JSON.stringify(wDetail.entries)}\ncEntries=${JSON.stringify(cDetail.entries)}`)
    }
    await kernel.conversations.waitForIdle(seeded.workerId)
    await kernel.conversations.waitForIdle(seeded.coordId)

    assert.equal((await worktreeInvoke<{ exists: boolean }>(kernel, 'inspect_worktree', { worktreeId: preCoder.worktreeId })).exists, true)
    const workerInputs = (await kernel.conversations.getConversationDetail(seeded.workerId, { limit: 50 })).entries.filter((e) => e.kind === 'helmx.input')
    assert.equal(workerInputs.length, 1, `expected 1 deduplicated wakeup input, got ${workerInputs.length}`)

    const posts = await readBoardPosts(kernel, seeded.groupId)
    assert.equal(posts.filter((p) => p.from === 'system').length, 0)
    assert.equal(posts.filter((p) => p.kind === 'done' && p.from === 'coder').length, 1)

    const reports = (await kernel.conversations.getConversationDetail(seeded.coordId, { limit: 50 })).entries.filter(
      (e) => e.kind === 'helmx.input' && JSON.stringify(e.data ?? '').includes('swarm_board_report'),
    )
    assert.equal(reports.length, 1)
    assert.match(JSON.stringify(reports[0]!.data ?? ''), /\[done\] @coder/)

    const closed = await swarmInvoke<{ uncleanedWorktrees?: Array<{ worktreeId: string }> }>(kernel, 'close_group', { groupId: seeded.groupId })
    const inspectedAfter = await worktreeInvoke<{ exists: boolean; record?: { hold?: unknown } }>(kernel, 'inspect_worktree', { worktreeId: preCoder.worktreeId })
    if (PROCESS_SCAN_SUPPORTED) {
      assert.equal(inspectedAfter.exists, false)
      assert.equal(closed.uncleanedWorktrees, undefined)
    } else {
      assert.equal(inspectedAfter.exists, true)
      assert.equal(inspectedAfter.record?.hold, undefined)
      assert.deepEqual(closed.uncleanedWorktrees?.map((w) => w.worktreeId), [preCoder.worktreeId])
    }
    const coordTags = kernel.conversations.getConversation(seeded.coordId).tags
    const workerTags = kernel.conversations.getConversation(seeded.workerId).tags
    assert.deepEqual(
      { cArch: coordTags.includes(ARCHIVED_COORDINATOR_TAG), cAct: coordTags.includes(COORDINATOR_TAG), wArch: workerTags.includes(ARCHIVED_WORKER_TAG), wAct: workerTags.includes(WORKER_TAG) },
      { cArch: true, cAct: false, wArch: true, wAct: false },
    )
  })

  test('swarm-int18: Swarm + Worktree remote dynamic nodeId allocates real worktrees via acquire_worktree, records member.nodeId & worktreeId, and preserves remote nodeId in retainedWorktrees on archive_worker & close_group', async (t) => {
    const root = useTempDir(t, 'helmx-swarm-remote-wt-')
    const env = await openSwarmEnv(root, gitTemplate)
    const remoteRepoDir = gitTemplate.cloneTo(join(root, 'remote-repo'))
    const nodeDataDir = join(root, 'node-data')
    mkdirSync(nodeDataDir, { recursive: true })

    let hub: Awaited<ReturnType<typeof startHub>> | undefined
    let daemon: NodeDaemon | undefined
    t.onTestFinished(async () => { await daemon?.close(); await hub?.close(); await env.close() })

    const { kernel } = env
    hub = await startHub({ kernel: kernel as never, port: 0 })
    const { token } = await kernel.nodes.issueNodeToken('remote-wt-node')
    daemon = await createNodeDaemon({
      hubUrl: hub.url,
      identity: { nodeId: 'remote-wt-node', token },
      dataDir: nodeDataDir,
      envServer: { shellEnv: { HELMX_NODE_TEST_ORIGIN: 'remote-wt-exec' } },
      reconnectBaseDelayMs: 50,
      log: () => undefined,
    })
    assert.equal(await daemon.waitUntilRegistered(5_000), true)
    assert.equal(kernel.envFabric.isOnline('remote-wt-node'), true)

    const coord = await env.createCoord('Local Coord Dispatching Remote Worktrees')
    assert.equal(coord.nodeId, 'local')
    const { groupId } = await env.createGroup(coord.id, 'Remote Worktree Squad', { objective: 'Allocate isolated worktrees on remote-wt-node' })

    const remoteSteps = (tag: string, file: string) => [
      fauxBash(`test "$HELMX_NODE_TEST_ORIGIN" = remote-wt-exec && printf "${tag}:%s\\n" "$HELMX_NODE_TEST_ORIGIN" > ${file} && git add ${file} && git commit -m "feat: remote-${tag}"`),
      fauxBoardPost(['coordinator'], 'done', `Committed ${file} on remote-wt-node.`),
      fauxAssistantMessage(`remote_${tag} settled.`),
    ]
    setSwarmRoleResponses(env.faux, {
      remote_a: remoteSteps('a', 'remote-a.txt'),
      remote_b: remoteSteps('b', 'remote-b.txt'),
      coordinator: [fauxAssistantMessage('Coordinator received remote_a completion.'), fauxAssistantMessage('Coordinator received remote_b completion.')],
    })

    const specs = [
      { name: 'remote_a', file: 'remote-a.txt', expected: 'a:remote-wt-exec' },
      { name: 'remote_b', file: 'remote-b.txt', expected: 'b:remote-wt-exec' },
    ] as const
    const workers: Array<{ name: string; workerConversationId: number; worktreeId: string; wtPath: string }> = []
    for (const s of specs) {
      const w = await env.dispatchWorker<{ workerConversationId: number; worktreeId: string }>(
        { groupId, name: s.name, prompt: `Commit ${s.file} in an isolated remote worktree.`, nodeId: 'remote-wt-node', cwd: remoteRepoDir, isolation: 'worktree' },
        coord.id,
      )
      await waitSwarmIdle(kernel, w.workerConversationId, coord.id)
      assert.ok(w.worktreeId.startsWith('remote-wt-node:'), `worktreeId should target remote-wt-node: ${w.worktreeId}`)
      const wtPath = w.worktreeId.slice('remote-wt-node:'.length)
      const conv = kernel.conversations.getConversation(w.workerConversationId)
      assert.deepEqual({ nodeId: conv.nodeId, cwd: conv.cwd }, { nodeId: 'remote-wt-node', cwd: wtPath })
      assert.equal(readFileSync(join(wtPath, s.file), 'utf8').trim(), s.expected)
      workers.push({ name: s.name, ...w, wtPath })
    }
    const [workerA, workerB] = workers as [typeof workers[number], typeof workers[number]]

    const liveStatus = await env.boardStatus(groupId, coord.id)
    for (const w of workers) {
      const m = liveStatus.members.find((x) => x.name === w.name)
      assert.deepEqual({ nodeId: m?.nodeId, worktreeId: m?.worktreeId }, { nodeId: 'remote-wt-node', worktreeId: w.worktreeId })
    }

    const inspectedA = await env.worktreeInvoke<{ exists: boolean; commitsAhead?: number; record?: { nodeId: string } }>('inspect_worktree', { worktreeId: workerA.worktreeId })
    assert.deepEqual({ exists: inspectedA.exists, commitsAhead: inspectedA.commitsAhead, nodeId: inspectedA.record?.nodeId }, { exists: true, commitsAhead: 1, nodeId: 'remote-wt-node' })

    await env.archiveWorker({ groupId, name: 'remote_a', keepWorktree: true }, coord.id)
    const afterArchive = await env.boardStatus(groupId, coord.id)
    assert.deepEqual(
      afterArchive.group.retainedWorktrees?.map((w) => ({ memberName: w.memberName, nodeId: w.nodeId, worktreeId: w.worktreeId, commitsAhead: w.commitsAhead })),
      [{ memberName: 'remote_a', nodeId: 'remote-wt-node', worktreeId: workerA.worktreeId, commitsAhead: 1 }],
    )

    const closed = await env.closeGroup({ groupId, keepWorktree: true, summary: 'Retain both remote worktrees' }, coord.id)
    assert.equal(closed.closed, true)
    assert.deepEqual(
      closed.retainedWorktrees.map((w) => ({ memberName: w.memberName, nodeId: w.nodeId, worktreeId: w.worktreeId, commitsAhead: w.commitsAhead })).sort((a, b) => a.memberName.localeCompare(b.memberName)),
      [
        { memberName: 'remote_a', nodeId: 'remote-wt-node', worktreeId: workerA.worktreeId, commitsAhead: 1 },
        { memberName: 'remote_b', nodeId: 'remote-wt-node', worktreeId: workerB.worktreeId, commitsAhead: 1 },
      ],
    )

    for (const { worktreeId, wtPath } of workers) {
      const cleanupInput = { worktreeId, force: true, deleteBranch: true }
      if (!PROCESS_SCAN_SUPPORTED) {
        const err = await assertRejectsCode(() => env.worktreeInvoke('cleanup_worktree', cleanupInput), 'worktree_usage_unverifiable', 501)
        const details = err.details as { nodeId?: unknown; platform?: unknown; cause?: unknown }
        assert.deepEqual({ nodeId: details.nodeId, platform: details.platform }, { nodeId: 'remote-wt-node', platform: process.platform })
        assert.match(String(details.cause), /path_usage_not_supported/)
        assert.equal(existsSync(wtPath), true)
      }
      const cleaned = await env.worktreeInvoke<{ removed: boolean; nodeId: string; branchDeleted: boolean; processUsage?: 'verified' | 'unverified' }>(
        'cleanup_worktree',
        { ...cleanupInput, ...(PROCESS_SCAN_SUPPORTED ? {} : { allowUnverifiedUsage: true }) },
      )
      assert.deepEqual(
        { removed: cleaned.removed, nodeId: cleaned.nodeId, branchDeleted: cleaned.branchDeleted, processUsage: cleaned.processUsage },
        { removed: true, nodeId: 'remote-wt-node', branchDeleted: true, processUsage: PROCESS_SCAN_SUPPORTED ? 'verified' : 'unverified' },
      )
      assert.equal(existsSync(wtPath), false)
    }
  })
})
