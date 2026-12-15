/**
 * `builtin:swarm` Worktree 隔离、交接快照、持有锁与收尾恢复组合层集成测试（Integration 档）：
 * 1) Author(worktree) + Verifier(readonly) 交接快照、ManagedWorktreeHold 保护、两态 close_group 与孤儿组回收；
 * 2) builtin:workflow 停用 + builtin:worktree 启用时的零静态依赖隔离派工与清理；
 * 3) close_group force 出口（ignored 产物 vs 真实脏成员）与 cleanup 失败时不泄漏 hold；
 * 4) 模拟非 Linux 节点（darwin）fail-closed 结单/归档与 allowUnverifiedUsage 清理路径。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, test } from 'vitest'

import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError } from '@helmx/protocol'
import {
  assertRejectsCode, cleanupWorktreeLikeUser, createGitTemplate, hubProcessScanSupported, useTempDir, waitFor,
} from './helpers/plugin-test-env.js'
import {
  WORKFLOW_ID, WORKTREE_ID, captureRequestMeta, fauxBash, fauxBoardPost, fauxToolMsg,
  openSwarmEnv, readBoardPosts, setSwarmRoleResponses, useSharedSwarmEnv, waitBoardPost,
  waitSwarmIdle, type CloseGroupSettle, type SwarmTestEnv,
} from './helpers/swarm-integration-env.js'
import {
  ARCHIVED_COORDINATOR_TAG, COORDINATOR_TAG, SWARM_PLUGIN_ID, type BoardBadgesDoc, type BoardViewDoc,
} from '../src/swarm.js'

const gitCommitFile = (dir: string, file: string, content: string, message: string): void => {
  writeFileSync(join(dir, file), content)
  execFileSync('git', ['add', file], { cwd: dir })
  execFileSync('git', ['commit', '-qm', message], { cwd: dir })
}

type WorktreeListResp = { worktrees: Array<{ id: string; path: string; status: string; hold?: { pluginId?: string } }> }
const listWorktrees = (env: SwarmTestEnv) => env.worktreeInvoke<WorktreeListResp>('list_worktrees')

const dispatchWt = (env: SwarmTestEnv, coordId: number, groupId: string, name: string, prompt: string) =>
  env.dispatchWorker<{ workerConversationId: number; worktreeId: string }>({ groupId, name, prompt, access: 'readwrite', isolation: 'worktree' }, coordId)

async function spawnSettledWtGroup(env: SwarmTestEnv, coordId: number, title: string, workers: Array<{ name: string; prompt: string; reply: string }>, extraGroup: Record<string, unknown> = {}) {
  const { groupId } = await env.createGroup(coordId, title, extraGroup)
  setSwarmRoleResponses(env.faux, {
    ...Object.fromEntries(workers.map((w) => [w.name, [fauxAssistantMessage(w.reply)]])),
    coordinator: [fauxAssistantMessage('Noted.')],
  })
  const dispatched: Array<{ workerConversationId: number; worktreeId: string }> = []
  for (const w of workers) dispatched.push(await dispatchWt(env, coordId, groupId, w.name, w.prompt))
  await waitSwarmIdle(env.app.kernel, ...dispatched.map((d) => d.workerConversationId), coordId)
  return { groupId, workers: dispatched }
}

describe('builtin:swarm worktree isolation, handoff & close_group recovery', { concurrent: true }, () => {
  const gitTemplate = createGitTemplate()
  afterAll(() => gitTemplate.cleanup())

  describe('shared worktree runtime', { sequential: true }, () => {
    const getEnv = useSharedSwarmEnv(gitTemplate, 'helmx-swarm-wt-shared-')
    afterEach(() => getEnv().faux.setResponses([]))

    test('swarm-int2: Author(worktree) + Verifier(readonly) handoff, hold blocks workflow disable & cleanup_worktree, two-mode close_group retain & merge, and coordinator-tree deletion purges closed groups', async (t) => {
      const env = getEnv()
      const { kernel } = env.app
      const repoDir = gitTemplate.cloneTo(join(useTempDir(t, 'helmx-swarm-int2-repo-'), 'repo'))
      const coord = await env.createCoord('Release Coordinator', { cwd: repoDir })
      const { groupId } = await env.createGroup(coord.id, 'Feature Delivery', { objective: 'Implement and verify feature.txt' })

      setSwarmRoleResponses(env.faux, {
        verifier: [fauxBoardPost(['coordinator'], 'comment', 'verifier standing by'), fauxAssistantMessage('Standing by for author handoff.')],
        coordinator: [fauxAssistantMessage('Coordinator noted verifier boot stall.')],
      })
      const verifier = await env.dispatchWorker({ prompt: 'Wait for author handoff and verify.', name: 'verifier', access: 'readonly', isolation: 'inherit' }, coord.id)
      await waitSwarmIdle(kernel, verifier.workerConversationId, coord.id)

      let verifierSectionSeen = ''
      let verifierToolsSeen: string[] = []
      setSwarmRoleResponses(env.faux, {
        author: [
          fauxBash('printf "verified-payload\\n" > feature.txt && git add feature.txt && git commit -m "feat: add feature.txt"'),
          fauxBoardPost(['verifier'], 'handoff', 'Implemented feature.txt in worktree; ready for verification.', { refs: [2] }),
          fauxAssistantMessage('Handed off to @verifier.'),
        ],
        verifier: [
          (ctx) => {
            const meta = captureRequestMeta(ctx.messages as unknown as Record<string, unknown>[])
            verifierSectionSeen = meta.sectionsById['swarm.active_group'] ?? ''
            verifierToolsSeen = meta.toolNames
            return fauxBash('git log -n 1 --oneline')
          },
          fauxBoardPost(['coordinator'], 'done', 'Verified feature.txt commit cleanly (#3).', { refs: [3] }),
          fauxAssistantMessage('Verification complete.'),
        ],
        coordinator: Array.from({ length: 3 }, () => fauxAssistantMessage('All slices verified; ready to merge.')),
      })

      const author = await dispatchWt(env, coord.id, groupId, 'author', 'Create and commit feature.txt, then hand off to verifier.')
      assert.ok(author.worktreeId.length > 0)
      await waitBoardPost(kernel, groupId, (posts) => posts.some((p) => p.kind === 'done' && p.from === 'verifier'))
      await waitSwarmIdle(kernel, author.workerConversationId, verifier.workerConversationId, coord.id)

      // Readonly worker keeps tools while receiving readonly guidance; handoff post carries auto-inlined worktreeSnapshot
      assert.match(verifierSectionSeen, /access="readonly"/)
      assert.match(verifierSectionSeen, /without modifying files/)
      assert.ok(verifierToolsSeen.includes('write') && verifierToolsSeen.includes('bash'))
      const snap = (await readBoardPosts(kernel, groupId)).find((p) => p.from === 'author' && p.kind === 'handoff')?.worktreeSnapshot
      assert.ok(snap !== undefined && snap.worktreeId === author.worktreeId && snap.commitsAhead === 1 && snap.changedFilesPreview.includes('feature.txt'))

      // O(1) board-badges, lightweight sessionDoc('board-state') (no posts array) & timeline renderers
      const badges = kernel.plugins.getPublicDoc(SWARM_PLUGIN_ID, 'board-badges').value as BoardBadgesDoc
      for (const id of [coord.id, author.workerConversationId, verifier.workerConversationId]) {
        assert.deepEqual(
          { groupId: badges.byConversation[String(id)]?.groupId, coord: badges.byConversation[String(id)]?.coordinatorConversationId, count: badges.byConversation[String(id)]?.count },
          { groupId, coord: coord.id, count: 2 },
        )
      }
      const sessionState = kernel.plugins.getPublicSessionDoc(SWARM_PLUGIN_ID, 'board-state', coord.id).value as Record<string, unknown> & {
        group: { id: string; headSeq: number }
        frontline?: { from: string; kind: string }
        members: Array<{ name: string; latestActivity?: { kind: string }; worktree?: { worktreeId: string } }>
      }
      assert.equal(sessionState.group.id, groupId)
      assert.equal('posts' in sessionState, false, 'live board-state sessionDoc must not embed the append-only posts array')
      assert.ok(sessionState.frontline !== undefined && sessionState.group.headSeq >= 2)
      const authorMember = sessionState.members.find((m) => m.name === 'author')
      assert.equal(authorMember?.worktree?.worktreeId, author.worktreeId)
      assert.equal(authorMember?.latestActivity?.kind, 'handoff')
      assert.match(JSON.stringify((await kernel.conversations.getConversationDetail(coord.id, { limit: 20 })).entries), /swarm:board-report/)
      assert.match(JSON.stringify((await kernel.conversations.getConversationDetail(verifier.workerConversationId, { limit: 20 })).entries), /swarm:board-wakeup/)

      // Hold blocks disable(worktree), cleanup_worktree(force) & unmerged close_group; workflow disable stays free
      await assertRejectsCode(() => kernel.plugins.disable(WORKTREE_ID), 'plugin_in_use', 409)
      await assert.doesNotReject(() => kernel.plugins.disable(WORKFLOW_ID))
      await kernel.plugins.enable(WORKFLOW_ID)
      await assertRejectsCode(() => env.worktreeInvoke('cleanup_worktree', { worktreeId: author.worktreeId, force: true }), 'worktree_in_use', 409, groupId)
      await assertRejectsCode(() => env.closeGroup({ groupId }, coord.id), 'swarm_worktree_unmerged', 409)
      await assertRejectsCode(() => env.worktreeInvoke('cleanup_worktree', { worktreeId: author.worktreeId, force: true }), 'worktree_in_use')

      // keepWorktree: true releases hold, preserves branch, and swaps coordinator tag to history tag
      const closed = await env.closeGroup({ groupId, keepWorktree: true, summary: 'Ready for coordinator merge' }, coord.id)
      assert.equal(closed.closed, true)
      assert.equal(closed.retainedWorktrees.length, 1)
      const retained = closed.retainedWorktrees[0]!
      assert.deepEqual({ memberName: retained.memberName, nodeId: retained.nodeId, commitsAhead: retained.commitsAhead }, { memberName: 'author', nodeId: 'local', commitsAhead: 1 })
      assert.ok(existsSync(join(retained.path, 'feature.txt')))
      const coordTagsAfterClose = kernel.conversations.getConversation(coord.id).tags
      assert.deepEqual({ active: coordTagsAfterClose.includes(COORDINATOR_TAG), archived: coordTagsAfterClose.includes(ARCHIVED_COORDINATOR_TAG) }, { active: false, archived: true })

      // Coordinator merges retained branch & cleans up (with fail-closed retry on non-Linux) + post-close tool probe
      let postCloseToolNames: string[] = []
      let cleanupAttempts = 0
      let sawUsageUnverifiable = false
      const routePostClose = (ctx: { messages: unknown[] }) => {
        const messages = ctx.messages as Array<{ role?: string; toolName?: string; content?: unknown; isError?: boolean }>
        const lastUserIdx = messages.reduce((acc, m, i) => (m.role === 'user' ? i : acc), -1)
        if (typeof messages[lastUserIdx]?.content === 'string' && (messages[lastUserIdx]!.content as string).includes('Post-close tool probe')) {
          postCloseToolNames = captureRequestMeta(messages as never).toolNames
          return fauxAssistantMessage('Post-close probe done.')
        }
        const toolResults = messages.slice(lastUserIdx + 1).filter((m) => m.role === 'toolResult')
        const cleanupResults = toolResults.filter((m) => m.toolName === 'cleanup_worktree')
        const cleanupArgs = (extra: Record<string, unknown> = {}) => fauxToolMsg('cleanup_worktree', { worktreeId: retained.worktreeId, deleteBranch: true, ...extra })
        if (toolResults.length === 0) return fauxBash(`git merge --no-edit ${retained.branch}`)
        if (cleanupResults.length === 0) { cleanupAttempts += 1; return cleanupArgs() }
        const last = cleanupResults.at(-1)
        if (last?.isError === true && JSON.stringify(last.content ?? '').includes('allowUnverifiedUsage')) {
          sawUsageUnverifiable = true; cleanupAttempts += 1; return cleanupArgs({ allowUnverifiedUsage: true })
        }
        assert.equal(last?.isError, false, `unexpected cleanup_worktree failure: ${JSON.stringify(last?.content)}`)
        return fauxAssistantMessage('Merged and cleaned up worktree.')
      }
      env.faux.setResponses(Array.from({ length: 8 }, () => routePostClose))
      await kernel.conversations.submitInput(coord.id, 'Merge retained branch and clean up')
      await env.waitIdle(coord.id)
      await kernel.conversations.submitInput(coord.id, 'Post-close tool probe')
      await env.waitIdle(coord.id)

      assert.equal(readFileSync(join(repoDir, 'feature.txt'), 'utf8').trim(), 'verified-payload')
      assert.equal(existsSync(retained.path), false)
      const scanSupported = hubProcessScanSupported(kernel)
      assert.deepEqual({ sawUsageUnverifiable, cleanupAttempts }, { sawUsageUnverifiable: !scanSupported, cleanupAttempts: scanSupported ? 1 : 2 })
      assert.ok(postCloseToolNames.includes('bash') && postCloseToolNames.includes('swarm_create_group'))
      assert.equal(postCloseToolNames.includes('swarm_dispatch_worker') || postCloseToolNames.includes('swarm_board_post'), false)

      // Re-creating a group swaps history tag back; archive_worker({ keepWorktree: true }) persists through close_group
      const recreated = await env.createGroup(coord.id, 'Second run')
      assert.notEqual(recreated.groupId, groupId)
      const tagsAfterRecreate = kernel.conversations.getConversation(coord.id).tags
      assert.deepEqual({ active: tagsAfterRecreate.includes(COORDINATOR_TAG), archived: tagsAfterRecreate.includes(ARCHIVED_COORDINATOR_TAG) }, { active: true, archived: false })

      setSwarmRoleResponses(env.faux, {
        kept: [fauxBash('printf "kept-branch\\n" > kept.txt && git add kept.txt && git commit -m "feat: kept"'), fauxBoardPost(['coordinator'], 'done', 'Committed kept.txt.'), fauxAssistantMessage('Kept worker finished.')],
        coordinator: [fauxAssistantMessage('Coordinator noted kept worker.')],
      })
      const keptWorker = await dispatchWt(env, coord.id, recreated.groupId, 'kept', 'Commit kept.txt')
      await waitSwarmIdle(kernel, keptWorker.workerConversationId, coord.id)
      await env.archiveWorker({ groupId: recreated.groupId, name: 'kept', keepWorktree: true }, coord.id)
      const statusAfterArchive = await env.boardStatus(recreated.groupId, coord.id)
      assert.deepEqual(statusAfterArchive.group.retainedWorktrees?.map((w) => ({ id: w.worktreeId, nodeId: w.nodeId })), [{ id: keptWorker.worktreeId, nodeId: 'local' }])

      const secondClose = await env.closeGroup({ groupId: recreated.groupId }, coord.id)
      assert.equal(secondClose.closed, true)
      assert.deepEqual(secondClose.retainedWorktrees.map((w) => ({ id: w.worktreeId, nodeId: w.nodeId })), [{ id: keptWorker.worktreeId, nodeId: 'local' }])
      await cleanupWorktreeLikeUser(kernel, { worktreeId: keptWorker.worktreeId, force: true })
      assert.equal(kernel.conversations.getConversation(coord.id).tags.includes(ARCHIVED_COORDINATOR_TAG), true)

      // Deleting coordinator cascades & live reconcile purges both closed orphan groups
      await kernel.conversations.deleteConversation(coord.id)
      await waitFor(async () => {
        for (const id of [groupId, recreated.groupId]) {
          try { await env.boardStatus(id); return false }
          catch (err) { if (!(err instanceof HelmxError && err.code === 'swarm_group_not_found' && err.status === 404)) throw err }
        }
        return true
      })
    })

    test('swarm-int13: builtin:workflow 停用 + builtin:worktree 启用 —— swarm 隔离派工、交接快照与释放清理完全正常（零静态依赖）', async (t) => {
      const env = getEnv()
      const { kernel } = env.app
      const repoDir = gitTemplate.cloneTo(join(useTempDir(t, 'helmx-swarm-no-workflow-repo-'), 'repo'))
      t.onTestFinished(() => kernel.plugins.enable(WORKFLOW_ID).catch(() => {}))
      await kernel.plugins.disable(WORKFLOW_ID)
      assert.equal(kernel.plugins.list().find((p) => p.id === WORKFLOW_ID)?.enabled, false)

      const assertNoWorkflowLeak = (meta: ReturnType<typeof captureRequestMeta>) => {
        for (const wt of ['subagent', 'SubagentWorkflow', 'workflow_steer', 'workflow_switch_model']) assert.equal(meta.toolNames.includes(wt), false)
        const gl = meta.sectionsById['prompt.tools.guidelines'] ?? ''
        assert.equal(gl.includes('subagent') || gl.includes('SubagentWorkflow'), false)
      }

      const probe = await env.createCoord('No-Workflow Probe', { cwd: repoDir })
      let probeMeta: ReturnType<typeof captureRequestMeta> | undefined
      env.faux.setResponses([
        (ctx) => { probeMeta = captureRequestMeta(ctx.messages as unknown as Record<string, unknown>[]); return fauxAssistantMessage('probe done') },
        fauxAssistantMessage('probe follow-up'),
      ])
      await kernel.conversations.submitInput(probe.id, '检查工具与指引')
      await env.waitIdle(probe.id)
      assertNoWorkflowLeak(probeMeta!)
      assert.ok(probeMeta!.toolNames.includes('swarm_create_group'))
      const probeGuidelines = probeMeta!.sectionsById['prompt.tools.guidelines'] ?? ''
      assert.ok(probeGuidelines.includes('- swarm_create_group: Work directly in the current turn') && probeGuidelines.includes('open-ended multi-round peer collaboration'))
      assert.equal(probeMeta!.toolDescriptions['swarm_create_group']?.includes('Use for concurrent role division'), false)
      assert.ok(probeMeta!.toolDescriptions['swarm_create_group']?.includes('open-ended multi-round peer collaboration'))
      const probeActions = probeMeta!.sectionsById['prompt.actions'] ?? ''
      assert.equal(probeActions.includes('builtin:workflow') || probeActions.includes('subagent'), false)

      const coord = await env.createCoord('No-Workflow Coord', { cwd: repoDir })
      const { groupId } = await env.createGroup(coord.id, 'Worktree-Only Squad')
      let coordMeta: ReturnType<typeof captureRequestMeta> | undefined
      setSwarmRoleResponses(env.faux, {
        coordinator: [
          (ctx) => { coordMeta = captureRequestMeta(ctx.messages as unknown as Record<string, unknown>[]); return fauxAssistantMessage('Coordinator ready.') },
          fauxAssistantMessage('Coordinator noted.'),
        ],
        coder: [
          fauxBash('printf "no-workflow-payload\\n" > feature.txt && git add feature.txt && git commit -m "feat: no-workflow"'),
          fauxBoardPost(['coordinator'], 'done', 'Committed feature.txt in isolated worktree.'),
          fauxAssistantMessage('Coder finished.'),
        ],
      })
      await kernel.conversations.submitInput(coord.id, '确认协同准备')
      await env.waitIdle(coord.id)
      assertNoWorkflowLeak(coordMeta!)
      assert.ok(coordMeta!.toolNames.includes('swarm_dispatch_worker'))
      const coordSec = coordMeta!.sectionsById['swarm.active_group'] ?? ''
      assert.ok(coordSec.includes('role="coordinator"') && coordSec.includes('swarm_dispatch_worker') && coordSec.includes('Do not write business code'))

      const coder = await dispatchWt(env, coord.id, groupId, 'coder', 'Commit feature.txt in your isolated worktree, then post done.')
      assert.ok(coder.worktreeId.length > 0)
      await waitBoardPost(kernel, groupId, (posts) => posts.some((p) => p.kind === 'done' && p.from === 'coder'))
      await waitSwarmIdle(kernel, coder.workerConversationId, coord.id)

      assert.ok((await readBoardPosts(kernel, groupId)).some((p) => p.from === 'coder' && p.kind === 'done'))
      const inspected = await env.worktreeInvoke<{ exists: boolean; commitsAhead?: number }>('inspect_worktree', { worktreeId: coder.worktreeId })
      assert.deepEqual({ exists: inspected.exists, commitsAhead: inspected.commitsAhead }, { exists: true, commitsAhead: 1 })

      const closed = await env.closeGroup({ groupId, keepWorktree: true, summary: 'Merged no-workflow squad' }, coord.id)
      assert.equal(closed.closed && closed.retainedWorktrees.length === 1, true)
      const cleaned = await cleanupWorktreeLikeUser(kernel, { worktreeId: coder.worktreeId, force: true, deleteBranch: true })
      assert.deepEqual({ removed: cleaned.removed, branchDeleted: cleaned.branchDeleted }, { removed: true, branchDeleted: true })
      assert.equal((await env.worktreeInvoke<{ exists: boolean }>('inspect_worktree', { worktreeId: coder.worktreeId })).exists, false)
    })

    test('swarm-int14: close_group force 出口 —— ignored 产物成员默认即可收尾；真实脏成员默认拒绝、force: true 放弃内容直接收尾', async (t) => {
      const env = getEnv()
      const { kernel } = env.app
      const repoDir = gitTemplate.cloneTo(join(useTempDir(t, 'helmx-swarm-int14-repo-'), 'repo'))
      gitCommitFile(repoDir, '.gitignore', 'dist/\n', 'chore: ignore dist')
      const coord = await env.createCoord('Close Force Coordinator', { cwd: repoDir })

      const closeManifest = kernel.plugins.listActions().find((a) => a.pluginId === SWARM_PLUGIN_ID && a.id === 'close_group')
      assert.ok(closeManifest && (closeManifest.inputSchema.properties as Record<string, unknown>)['force'] !== undefined)

      const assertSettledLikeUser = async (closed: CloseGroupSettle, worktreeId: string, recordPath: string, cleanup: { force?: boolean }) => {
        if (hubProcessScanSupported(kernel)) {
          assert.equal(closed.uncleanedWorktrees, undefined)
          assert.equal(existsSync(recordPath), false)
        } else {
          assert.equal(closed.uncleanedWorktrees?.length, 1)
          assert.deepEqual({ id: closed.uncleanedWorktrees?.[0]?.worktreeId, reason: closed.uncleanedWorktrees?.[0]?.reason }, { id: worktreeId, reason: 'usage_unverifiable' })
          assert.equal(existsSync(recordPath), true)
          await cleanupWorktreeLikeUser(kernel, { worktreeId, deleteBranch: true, ...cleanup })
        }
        assert.equal(existsSync(recordPath), false)
        assert.equal((await listWorktrees(env)).worktrees.find((w) => w.id === worktreeId)?.status, 'removed')
      }

      // Scenario 1: ignored build artifacts (dist/bundle.js) do not block default close_group
      const s1 = await spawnSettledWtGroup(env, coord.id, 'Ignored Artifacts', [{ name: 'builder', prompt: 'Build.', reply: 'Built.' }], { objective: 'Build-only artifacts' })
      const recA = (await listWorktrees(env)).worktrees.find((w) => w.id === s1.workers[0]!.worktreeId)!
      mkdirSync(join(recA.path, 'dist'), { recursive: true })
      writeFileSync(join(recA.path, 'dist', 'bundle.js'), 'console.log(1)\n')
      const closedA = await env.closeGroup({ groupId: s1.groupId }, coord.id)
      assert.equal(closedA.closed && closedA.retainedWorktrees.length === 0, true)
      await assertSettledLikeUser(closedA, s1.workers[0]!.worktreeId, recA.path, {})

      // Scenario 2: real untracked draft blocks default close_group (keeps hold), force: true drops & cleans
      const s2 = await spawnSettledWtGroup(env, coord.id, 'Dirty Draft', [{ name: 'author', prompt: 'Draft.', reply: 'Draft ready.' }], { objective: 'Uncommitted draft' })
      const wtB = s2.workers[0]!.worktreeId
      const recB = (await listWorktrees(env)).worktrees.find((w) => w.id === wtB)!
      writeFileSync(join(recB.path, 'draft.txt'), 'uncommitted draft\n')
      await assertRejectsCode(() => env.closeGroup({ groupId: s2.groupId }, coord.id), 'swarm_worktree_unmerged', 409)
      await assertRejectsCode(() => env.worktreeInvoke('cleanup_worktree', { worktreeId: wtB, force: true }), 'worktree_in_use')
      const closedB = await env.closeGroup({ groupId: s2.groupId, force: true }, coord.id)
      assert.equal(closedB.closed && closedB.retainedWorktrees.length === 0, true)
      await assertSettledLikeUser(closedB, wtB, recB.path, { force: true })
    })

    test('swarm-int20: archive_worker & close_group never leak ManagedWorktreeHold when cleanup_worktree fails (e.g. worktree_locked)', async (t) => {
      const env = getEnv()
      const repoDir = gitTemplate.cloneTo(join(useTempDir(t, 'helmx-swarm-hold-atomicity-repo-'), 'repo'))
      const coord = await env.createCoord('Hold Atomicity Coord', { cwd: repoDir })
      const { groupId, workers } = await spawnSettledWtGroup(env, coord.id, 'Hold Atomicity Squad', [{ name: 'locked_w', prompt: 'Finish.', reply: 'Done.' }])
      const worktreeId = workers[0]!.worktreeId
      const wtPath = worktreeId.slice('local:'.length)
      execFileSync('git', ['worktree', 'lock', '--reason', 'manual hold test', wtPath], { cwd: repoDir })

      await assertRejectsCode(() => env.archiveWorker({ groupId, name: 'locked_w' }, coord.id), 'worktree_locked')
      await assertRejectsCode(() => env.closeGroup({ groupId }, coord.id), 'worktree_locked')
      assert.equal((await listWorktrees(env)).worktrees.find((w) => w.id === worktreeId)?.hold?.pluginId, SWARM_PLUGIN_ID)
      await assertRejectsCode(() => env.worktreeInvoke('cleanup_worktree', { worktreeId, force: true }), 'worktree_in_use')

      execFileSync('git', ['worktree', 'unlock', wtPath], { cwd: repoDir })
      const closed = await env.closeGroup({ groupId }, coord.id)
      assert.equal(closed.closed, true)
      if (closed.uncleanedWorktrees?.length) {
        await env.worktreeInvoke('cleanup_worktree', { worktreeId, deleteBranch: true, allowUnverifiedUsage: true })
      }
    })
  })

  test('swarm-int19a: simulated non-Linux hubPlatform=darwin close_group settles holds and reports uncleanedWorktrees without false unmerged entries, while allowUnverifiedUsage cleans immediately', async (t) => {
    const env = await openSwarmEnv(useTempDir(t, 'helmx-swarm-nonlinux-a-'), gitTemplate, { hubPlatform: () => 'darwin' })
    t.onTestFinished(() => env.close())
    const coord = await env.createCoord('Win32 Close Coord A')

    // 1) Clean member + default close_group: releases hold, reports uncleanedWorktrees without polluting retainedWorktrees
    const g1 = await spawnSettledWtGroup(env, coord.id, 'Win32 Clean Close', [{ name: 'worker_a', prompt: 'Inspect code.', reply: 'Done without local edits.' }])
    const wt1 = g1.workers[0]!.worktreeId
    const closed1 = await env.closeGroup({ groupId: g1.groupId }, coord.id)
    assert.deepEqual({ closed: closed1.closed, retained: closed1.retainedWorktrees, uncleaned: closed1.uncleanedWorktrees?.map((u) => ({ id: u.worktreeId, reason: u.reason })) }, { closed: true, retained: [], uncleaned: [{ id: wt1, reason: 'usage_unverifiable' }] })
    assert.equal(existsSync(closed1.uncleanedWorktrees![0]!.path), true)
    assert.equal((await listWorktrees(env)).worktrees.find((w) => w.id === wt1)?.hold, undefined)

    await assertRejectsCode(() => env.worktreeInvoke('cleanup_worktree', { worktreeId: wt1, deleteBranch: true }), 'worktree_usage_unverifiable', 501)
    const manualCleaned = await env.worktreeInvoke<{ removed: boolean; branchDeleted: boolean; processUsage?: string }>('cleanup_worktree', { worktreeId: wt1, deleteBranch: true, allowUnverifiedUsage: true })
    assert.deepEqual({ removed: manualCleaned.removed, branchDeleted: manualCleaned.branchDeleted, processUsage: manualCleaned.processUsage }, { removed: true, branchDeleted: true, processUsage: 'unverified' })

    // 2) close_group({ allowUnverifiedUsage: true }) cleans immediately
    const g3 = await spawnSettledWtGroup(env, coord.id, 'Win32 Explicit Clean Close', [{ name: 'explicit_w', prompt: 'Check.', reply: 'Done.' }])
    const closed3 = await env.closeGroup({ groupId: g3.groupId, allowUnverifiedUsage: true }, coord.id)
    assert.deepEqual({ closed: closed3.closed, retained: closed3.retainedWorktrees, uncleaned: closed3.uncleanedWorktrees }, { closed: true, retained: [], uncleaned: undefined })
    assert.equal(existsSync(g3.workers[0]!.worktreeId.slice('local:'.length)), false)
  })

  test('swarm-int19b: simulated non-Linux hubPlatform=darwin mixed close_group & archive_worker retain unmerged and report uncleanedWorktrees cleanly', async (t) => {
    const env = await openSwarmEnv(useTempDir(t, 'helmx-swarm-nonlinux-b-'), gitTemplate, { hubPlatform: () => 'darwin' })
    const cleanupIds: string[] = []
    t.onTestFinished(async () => {
      for (const worktreeId of cleanupIds) {
        await env.worktreeInvoke('cleanup_worktree', { worktreeId, force: true, deleteBranch: true, allowUnverifiedUsage: true }).catch(() => undefined)
      }
      await env.close()
    })
    const coord = await env.createCoord('Win32 Close Coord B')

    // 1) Mixed group (1 unmerged + 1 clean) + close_group({ keepWorktree: true })
    const g2 = await spawnSettledWtGroup(env, coord.id, 'Win32 Mixed Keep', [
      { name: 'dirty_w', prompt: 'Commit work.', reply: 'Made unmerged commit.' },
      { name: 'clean_w', prompt: 'Check only.', reply: 'Read-only check.' },
    ])
    const [dirtyW, cleanW] = g2.workers as unknown as [{ worktreeId: string }, { worktreeId: string }]
    cleanupIds.push(dirtyW.worktreeId, cleanW.worktreeId)
    gitCommitFile(dirtyW.worktreeId.slice('local:'.length), 'feature-win32.txt', 'change\n', 'feat: win32 unmerged')

    const closed2 = await env.closeGroup({ groupId: g2.groupId, keepWorktree: true }, coord.id)
    assert.equal(closed2.closed, true)
    assert.deepEqual(closed2.retainedWorktrees.map((w) => w.memberName), ['dirty_w'])
    assert.deepEqual(closed2.uncleanedWorktrees?.map((w) => w.memberName), ['clean_w'])

    // 2) archive_worker without keepWorktree reports uncleanedWorktree; allowUnverifiedUsage cleans immediately
    const g4 = await spawnSettledWtGroup(env, coord.id, 'Win32 Archive Worker', [
      { name: 'arch_a', prompt: 'Check A.', reply: 'Done A.' },
      { name: 'arch_b', prompt: 'Check B.', reply: 'Done B.' },
    ])
    const [archA, archB] = g4.workers as unknown as [{ worktreeId: string }, { worktreeId: string }]
    cleanupIds.push(archA.worktreeId)

    const resArchA = await env.archiveWorker({ groupId: g4.groupId, name: 'arch_a' }, coord.id)
    assert.deepEqual(
      { archived: resArchA.archived, worktreeId: resArchA.uncleanedWorktree?.worktreeId, reason: resArchA.uncleanedWorktree?.reason },
      { archived: true, worktreeId: archA.worktreeId, reason: 'usage_unverifiable' },
    )
    assert.equal(existsSync(archA.worktreeId.slice('local:'.length)), true)

    const resArchB = await env.archiveWorker({ groupId: g4.groupId, name: 'arch_b', allowUnverifiedUsage: true }, coord.id)
    assert.deepEqual({ archived: resArchB.archived, uncleaned: resArchB.uncleanedWorktree }, { archived: true, uncleaned: undefined })
    assert.equal(existsSync(archB.worktreeId.slice('local:'.length)), false)
  })
})
