/**
 * WorktreeIsolation 运行租约、ManagedWorktreeHold 内部动作、并发窗口保护、KV 持久化与受管技能测试。
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { HelmxError, type AgentExecutionInfo, type AgentSpawnRequest } from '@helmx/protocol'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterAll, beforeAll, describe, it } from 'vitest'
import assert from 'node:assert/strict'
import { deferred } from '@helmx/test-kit'
import { PluginHost, SecretStash } from '@helmx/kernel'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { type ManagedWorktreeRecord } from '../src/worktree/worktree.js'
import {
  AGENT_BINDINGS_KV_NAMESPACE,
  LEASES_KV_NAMESPACE,
  WORKTREES_KV_NAMESPACE,
  WorktreeStore,
  worktreeKvKey,
  type ManagedWorktreeHold,
  type WorktreeAgentBinding,
  type WorktreeLeaseRecord,
} from '../src/worktree/worktree-store.js'
import { extractWorktreeExecutionMeta } from '../src/contracts.js'
import { WorktreeIsolation } from '../src/worktree/isolation.js'
import { WORKTREE_SKILL_ID } from '../src/worktree.js'
import { resolveWorktreeContextSection, WORKTREE_CONTEXT_SECTION_ID, worktreeContextSectionText } from '../src/worktree/worktree-context.js'
import {
  createGitTemplate,
  createMemoryWorktreeKv,
  makeConversationSummary,
  MemoryDocStore,
  MemoryKvStore,
  type GitTemplate,
} from './helpers/plugin-test-env.js'
import {
  assertHelmxReject,
  bareFabricOf,
  childPromptText,
  cleanupFailClosedThenProceed,
  createWorktreeHostBackendFixture,
  executeCleanupTool,
  leaseCount,
  leasesOf,
  makeFakeIsolation,
  openSpawnHarness,
  openWorkflowPluginHost,
  rawRecords,
  spawnOneWorktreeRecord,
} from './helpers/native-worktree-harness.js'

let rootDir: string
let gitTemplate: GitTemplate

beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'helmx-native-worktree-iso-'))
  gitTemplate = createGitTemplate('helmx-native-wt-iso-tpl-')
})

afterAll(() => {
  gitTemplate.cleanup()
  rmSync(rootDir, { recursive: true, force: true })
})

const makeGitRepo = (dir: string) => gitTemplate.cloneTo(dir)

async function withHarness(name: string, fn: (ctx: { dir: string; repo: string; th: Awaited<ReturnType<typeof openSpawnHarness>> }) => Promise<void>): Promise<void> {
  const dir = join(rootDir, name)
  const repo = makeGitRepo(join(dir, 'repo'))
  const th = await openSpawnHarness(repo, join(dir, 'data'))
  try { await fn({ dir, repo, th }) } finally { await th.close() }
}

async function allowCleanupOrEnvLimit(fn: () => Promise<{ removed: boolean; branchDeleted?: boolean }>, expectBranchDeleted = false): Promise<void> {
  try {
    const done = await fn()
    assert.equal(done.removed, true)
    if (expectBranchDeleted) assert.equal(done.branchDeleted, true)
  } catch (error) {
    assert.ok(
      error instanceof HelmxError && (error.code === 'worktree_process_check_failed' || error.code === 'worktree_usage_unverifiable'),
      `租约释放后 cleanup 只允许进程扫描环境限制，实得：${error instanceof HelmxError ? error.code : String(error)}`,
    )
  }
}

function seedFakeRecord(kv: MemoryKvStore, id: string, over: Partial<ManagedWorktreeRecord> = {}): void {
  const path = over.path ?? id.slice(id.indexOf(':') + 1)
  kv.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, id, {
    id, nodeId: 'local', path, branch: 'helmx/spawn-fake', repoRoot: '/repo', baseCommit: 'abc',
    parentConversationId: 1, conversationId: 42, createdAt: 1, status: 'active', origin: 'native', ...over,
  })
}

describe('运行租约释放（原生子会话失败路径）', { concurrent: true }, () => {
  it('next 抛错且原生子会话确认停止：释放运行租约，保留 Worktree 记录与 agentId 绑定，cleanup 不再被 unknown 阻塞', async () => {
    await withHarness('t21', async ({ repo, th }) => {
      th.mirrors.set(5, { profileId: 'assistant', cwd: repo, model: 'faux/faux-1', title: '子代理 5', tags: [], createdAt: Date.now() })
      await assertHelmxReject(
        () => th.isolation.aroundSpawn(
          { parentConversationId: 1, prompt: '任务', isolation: 'worktree', agentId: 'agent-rel-1' } as never,
          async (final) => {
            final.onResolved?.({ conversationId: 5, nodeId: 'local', effectiveCwd: final.cwd } as never)
            throw new HelmxError('gate_failed', '模拟门禁失败', 500)
          },
        ),
        'gate_failed',
      )
      assert.equal(Object.keys(leasesOf(th.kvStore)).length, 0)
      assert.equal(th.allocator.getForConversation(5)?.conversationId, 5)
      assert.deepEqual(th.kvStore.getParsed<WorktreeAgentBinding>('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE, 'agent-rel-1'), { childId: 5, parentConversationId: 1 })
      await allowCleanupOrEnvLimit(() => th.isolation.cleanup({ conversationId: 5, deleteBranch: true }))
    })
  })

  it('onResolved 未触发或会话仍在运行：保留租约 fail-closed，cleanup 报 worktree_execution_unknown', async () => {
    await withHarness('t21b', async ({ repo, th }) => {
      await assertHelmxReject(
        () => th.isolation.aroundSpawn({ parentConversationId: 1, prompt: 'p', isolation: 'worktree' } as never, async () => { throw new HelmxError('gate_failed', 'x', 500) }),
        'gate_failed',
      )
      let leases = leasesOf(th.kvStore)
      assert.equal(Object.keys(leases).length, 1)
      await assertHelmxReject(() => th.isolation.cleanup({ worktreeId: Object.values(leases)[0]!.worktreeId }), 'worktree_execution_unknown')

      th.mirrors.set(7, { profileId: 'assistant', cwd: repo, model: 'faux/faux-1', title: '子代理 7', tags: [], createdAt: Date.now() })
      th.markWorking(7)
      await assertHelmxReject(
        () => th.isolation.aroundSpawn(
          { parentConversationId: 1, prompt: 'p', isolation: 'worktree', agentId: 'a7' } as never,
          async (final) => { final.onResolved?.({ conversationId: 7, nodeId: 'local' } as never); throw new HelmxError('gate_failed', 'x', 500) },
        ),
        'gate_failed',
      )
      leases = leasesOf(th.kvStore)
      assert.equal(Object.keys(leases).length, 2)
    })
  })

  it('resume 成功：清除该 worktree 下残留旧租约（不再阻塞后续 cleanup）', async () => {
    await withHarness('t21c', async ({ th }) => {
      th.faux.setResponses([fauxAssistantMessage('第一轮')])
      const { childId, record } = await spawnOneWorktreeRecord(th, { prompt: '第一轮' })
      th.kvStore.setParsed('builtin:worktree', LEASES_KV_NAMESPACE, 'stale-token', { phase: 'running', info: { nodeId: 'local' }, worktreeId: record.id, createdAt: 1 })
      await assertHelmxReject(() => th.isolation.cleanup({ conversationId: childId }), 'worktree_execution_unknown')

      th.faux.setResponses([fauxAssistantMessage('续接完成')])
      await th.spawnIsolated({ parentConversationId: 1, prompt: '续接', resume: String(childId) } as never)
      assert.equal(Object.keys(leasesOf(th.kvStore)).length, 0)
    })
  })

  it('reconcileStoppedNativeLeases：回收非活跃 pending、已停止/不存在原生会话与重启孤儿外部 executionId 租约；working 会话与活跃执行仍 fail-closed', async () => {
    await withHarness('t21d', async ({ th }) => {
      th.faux.setResponses(['idle-conv', 'notfound-conv', 'working-conv', 'ext-conv', 'ext-orphan'].map((t) => fauxAssistantMessage(t)))
      const { childId: idleId, record: idleRec } = await spawnOneWorktreeRecord(th, { prompt: 'idle', agentId: 'agent-idle', markIdle: true })
      const { childId: notFoundId, record: notFoundRec } = await spawnOneWorktreeRecord(th, { prompt: 'notfound' })
      const { childId: workingId, record: workingRec } = await spawnOneWorktreeRecord(th, { prompt: 'working' })
      const { childId: extId, record: extRec } = await spawnOneWorktreeRecord(th, { prompt: 'ext' })
      const { childId: extOrphanId, record: extOrphanRec } = await spawnOneWorktreeRecord(th, { prompt: 'ext-orphan', markIdle: true })

      th.mirrors.delete(notFoundId)
      th.markWorking(workingId)
      th.kvStore.clearNamespace('builtin:worktree', LEASES_KV_NAMESPACE)

      const seededLeases: Record<string, WorktreeLeaseRecord> = {
        'tok-pending-native': { phase: 'pending', info: { nodeId: 'local' }, worktreeId: idleRec.id, createdAt: 1 },
        'tok-idle-native': { phase: 'running', info: { nodeId: 'local', conversationId: idleId }, worktreeId: idleRec.id, createdAt: 2 },
        'tok-notfound-native': { phase: 'running', info: { nodeId: 'local', conversationId: notFoundId }, worktreeId: notFoundRec.id, createdAt: 3 },
        'tok-working-native': { phase: 'running', info: { nodeId: 'local', conversationId: workingId }, worktreeId: workingRec.id, createdAt: 4 },
        'tok-ext-pending': { phase: 'pending', info: { nodeId: 'local', executionId: 'ext-pane-9' }, worktreeId: extOrphanRec.id, createdAt: 5 },
        'tok-ext-orphan-running': { phase: 'running', info: { nodeId: 'local', executionId: 'ext-pane-11' }, worktreeId: extOrphanRec.id, createdAt: 6 },
        'tok-ext-running-working-conv': { phase: 'running', info: { nodeId: 'local', conversationId: extId, executionId: 'ext-pane-10' }, worktreeId: extRec.id, createdAt: 7 },
      }
      for (const [token, lease] of Object.entries(seededLeases)) th.kvStore.setParsed('builtin:worktree', LEASES_KV_NAMESPACE, token, lease)

      await th.isolation.reconcileStoppedNativeLeases()
      assert.deepEqual(Object.keys(leasesOf(th.kvStore)).sort(), ['tok-ext-running-working-conv', 'tok-working-native'])
      assert.ok(th.allocator.getForConversation(idleId) && th.allocator.getForConversation(notFoundId))
      await assertHelmxReject(() => th.isolation.cleanup({ conversationId: extId }), 'worktree_execution_unknown')
      await allowCleanupOrEnvLimit(() => th.isolation.cleanup({ conversationId: idleId, deleteBranch: true }))
      await allowCleanupOrEnvLimit(() => th.isolation.cleanup({ conversationId: extOrphanId, deleteBranch: true }))
    })
  })
})

describe('ManagedWorktreeHold 与隐藏内部动作 acquire_worktree / release_worktree_hold', { concurrent: true }, () => {
  it('动作元数据与边界校验：visibility=internal、exposeAsTool=false、HTTP/run_action 403，非法入参显式 400 validation_error', async () => {
    const dir = join(rootDir, 't22-meta')
    const { host, close } = await openWorkflowPluginHost({ repoDir: makeGitRepo(join(dir, 'repo')), dataDir: join(dir, 'data'), docs: new MemoryKvStore() })
    try {
      const actions = host.listActions().filter((a) => a.pluginId === 'builtin:worktree')
      for (const id of ['acquire_worktree', 'release_worktree_hold']) {
        const m = actions.find((a) => a.id === id)
        assert.ok(m && m.visibility === 'internal' && !m.exposeAsTool)
      }
      for (const id of ['cleanup_worktree', 'list_worktrees', 'inspect_worktree', 'inspect_worktree_file']) {
        assert.equal(actions.find((a) => a.id === id)?.visibility, 'public')
      }
      for (const id of ['list_worktrees', 'inspect_worktree', 'inspect_worktree_file']) {
        assert.equal(actions.find((a) => a.id === id)?.exposeToPrompt, false)
      }
      const cleanupManifest = actions.find((a) => a.id === 'cleanup_worktree')
      assert.deepEqual([cleanupManifest?.exposeAsTool, cleanupManifest?.toolName], [true, 'cleanup_worktree'])

      const toolNames = host.listTools().map((t) => t.name)
      assert.ok(toolNames.includes('cleanup_worktree') && !toolNames.includes('acquire_worktree') && !toolNames.includes('release_worktree_hold'))

      for (const surface of ['http', 'run_action'] as const) {
        await assertHelmxReject(
          () => host.invokeAction('builtin:worktree', 'acquire_worktree', { conversationId: 2, parentConversationId: 1, hold: { holdId: 'h', label: 'l' } }, { callerPluginId: 'builtin:swarm' } as never, { surface }),
          'action_visibility_forbidden', (e) => assert.equal(e.status, 403),
        )
        await assertHelmxReject(
          () => host.invokeAction('builtin:worktree', 'release_worktree_hold', { worktreeId: 'local:/wt', holdId: 'h' }, { callerPluginId: 'builtin:swarm' } as never, { surface }),
          'action_visibility_forbidden', (e) => assert.equal(e.status, 403),
        )
      }

      const pluginCaller = { surface: 'plugin' as const, callerPluginId: 'builtin:superagent' }
      for (const bad of [
        {},
        { conversationId: 0, parentConversationId: 1, hold: { holdId: 'h', label: 'l' } },
        { conversationId: 2, parentConversationId: 1, hold: { holdId: '   ', label: 'l' } },
        { conversationId: 2, parentConversationId: 1, hold: { pluginId: 'spoof', holdId: 'h', label: 'l' } },
        { conversationId: 2, parentConversationId: 1, hold: { holdId: 'h', label: 'l', extra: 1 } },
        { conversationId: 2, parentConversationId: 1, bogus: true, hold: { holdId: 'h', label: 'l' } },
        { conversationId: 2, parentConversationId: 1, requestNodeId: '', hold: { holdId: 'h', label: 'l' } },
        { conversationId: 2, parentConversationId: 1, requestNodeId: 'bad node', hold: { holdId: 'h', label: 'l' } },
        { conversationId: 2, parentConversationId: 1, requestNodeId: '../escape', hold: { holdId: 'h', label: 'l' } },
        { conversationId: 2, parentConversationId: 1, requestNodeId: 'a'.repeat(129), hold: { holdId: 'h', label: 'l' } },
      ]) {
        await assertHelmxReject(() => host.invokeAction('builtin:worktree', 'acquire_worktree', bad, {}, pluginCaller), 'validation_error', (e) => assert.equal(e.status, 400))
      }
      for (const bad of [{}, { worktreeId: 'local:/wt' }, { worktreeId: '   ', holdId: 'h' }, { worktreeId: 'local:/wt', pluginId: 'spoof', holdId: 'h' }, { worktreeId: 'local:/wt', holdId: 'h', extra: true }]) {
        await assertHelmxReject(() => host.invokeAction('builtin:worktree', 'release_worktree_hold', bad, {}, pluginCaller), 'validation_error', (e) => assert.equal(e.status, 400))
      }
    } finally {
      await close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('全闭环：acquire_worktree -> cleanup/disable 硬拦截 -> release_worktree_hold 校验与幂等 -> 释放后清理与停用', async () => {
    const dir = join(rootDir, 't22-lifecycle')
    const repo = makeGitRepo(join(dir, 'repo'))
    const docs = new MemoryKvStore()
    const resolvedTargets: Array<Record<string, unknown>> = []
    let flushes = 0
    const { host, close } = await openWorkflowPluginHost({
      repoDir: repo, dataDir: join(dir, 'data'), docs,
      onResolveSpawnTarget: (input) => resolvedTargets.push({ ...input }),
      onFlush: () => { flushes += 1 },
    })
    try {
      const headCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
      const superagentCaller = { surface: 'plugin' as const, callerPluginId: 'builtin:superagent' }
      const acquired = (await host.invokeAction(
        'builtin:worktree', 'acquire_worktree',
        { conversationId: 12, parentConversationId: 1, profileId: 'coder', fork: true, hold: { holdId: 'grp-alpha:author', label: 'collab group "Alpha" worker @author' } },
        {}, superagentCaller,
      )) as { worktreeId: string; path: string; branch: string; baseCommit: string; nodeId: string }

      assert.deepEqual(resolvedTargets, [{ parentConversationId: 1, profileId: 'coder', fork: true }])
      assert.deepEqual([acquired.nodeId, acquired.baseCommit, acquired.worktreeId], ['local', headCommit, `local:${acquired.path}`])
      assert.ok(acquired.branch.startsWith('helmx/spawn-') && existsSync(acquired.path) && flushes >= 2)
      assert.equal(Object.keys(leasesOf(docs)).length, 0)

      const persisted = rawRecords(docs).find((r) => r.id === acquired.worktreeId)!
      assert.equal(persisted.conversationId, 12)
      const hold: ManagedWorktreeHold | undefined = persisted.hold
      assert.ok(hold && hold.pluginId === 'builtin:superagent' && hold.holdId === 'grp-alpha:author' && hold.label === 'collab group "Alpha" worker @author' && hold.acquiredAt > 0)

      writeFileSync(join(acquired.path, 'draft.ts'), 'export const x = 1\n')
      for (const selector of [{ worktreeId: acquired.worktreeId, force: true, deleteBranch: true }, { conversationId: 12, force: true, deleteBranch: true }, { path: acquired.path, force: true }]) {
        await assertHelmxReject(() => host.invokeAction('builtin:worktree', 'cleanup_worktree', selector), 'worktree_in_use', (err) => {
          assert.equal(err.status, 409)
          assert.ok(err.message.includes('collab group "Alpha" worker @author'))
          assert.equal((err.details as { hold?: ManagedWorktreeHold })?.hold?.label, 'collab group "Alpha" worker @author')
        })
      }
      await assertHelmxReject(() => executeCleanupTool(docs, { worktreeId: acquired.worktreeId, force: true }), 'worktree_in_use', (err) => {
        assert.ok(err.message.includes('collab group "Alpha" worker @author'))
      })
      assert.ok(existsSync(acquired.path))

      // 持锁不阻塞 workflow 停用，但阻塞 worktree 非 force 停用
      await assert.doesNotReject(() => host.disable('builtin:workflow').then(() => host.enable('builtin:workflow')))
      await assertHelmxReject(() => host.disable('builtin:worktree'), 'plugin_in_use', (err) => {
        assert.equal(err.status, 409)
        const hit = ((err.details as { usages?: Array<{ kind: string; id: string; label: string }> })?.usages ?? []).find((u) => u.kind === 'worktree_hold' && u.id === acquired.worktreeId)
        assert.ok(hit && hit.label.includes('collab group "Alpha" worker @author'))
      })

      assert.deepEqual(await host.invokeAction('builtin:worktree', 'release_worktree_hold', { worktreeId: 'local:/nonexistent-wt', holdId: 'grp-alpha:author' }, {}, superagentCaller), { released: false })
      for (const [holdId, caller] of [['grp-alpha:author', { surface: 'plugin' as const, callerPluginId: 'other:plugin' }], ['grp-alpha:verifier', superagentCaller]] as const) {
        await assertHelmxReject(() => host.invokeAction('builtin:worktree', 'release_worktree_hold', { worktreeId: acquired.worktreeId, holdId }, {}, caller), 'worktree_hold_mismatch', (e) => assert.equal(e.status, 409))
      }
      assert.ok(rawRecords(docs).find((r) => r.id === acquired.worktreeId)?.hold)

      const flushesBeforeRelease = flushes
      assert.deepEqual(await host.invokeAction('builtin:worktree', 'release_worktree_hold', { worktreeId: acquired.worktreeId, holdId: 'grp-alpha:author' }, {}, superagentCaller), { released: true })
      assert.ok(flushes > flushesBeforeRelease)
      assert.equal(rawRecords(docs).find((r) => r.id === acquired.worktreeId)?.hold, undefined)
      assert.deepEqual(await host.invokeAction('builtin:worktree', 'release_worktree_hold', { worktreeId: acquired.worktreeId, holdId: 'grp-alpha:author' }, {}, superagentCaller), { released: false })

      await assertHelmxReject(() => host.invokeAction('builtin:worktree', 'cleanup_worktree', { worktreeId: acquired.worktreeId }), 'worktree_dirty', (e) => assert.equal(e.status, 409))
      const forceInput = await cleanupFailClosedThenProceed((input) => host.invokeAction('builtin:worktree', 'cleanup_worktree', input), { worktreeId: acquired.worktreeId, force: true, deleteBranch: true })
      const cleaned = (await host.invokeAction('builtin:worktree', 'cleanup_worktree', forceInput)) as { removed: boolean; branchDeleted: boolean }
      assert.deepEqual([cleaned.removed, cleaned.branchDeleted, existsSync(acquired.path)], [true, true, false])
      await host.disable('builtin:worktree')
      assert.equal(host.list().find((p) => p.id === 'builtin:worktree')?.enabled, false)
    } finally {
      await close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('独立注册（无 workflow）与 isPathInUse 持锁占用判定', async () => {
    const dir = join(rootDir, 't22-standalone')
    const repo = makeGitRepo(join(dir, 'repo'))
    const { host, close } = await openWorkflowPluginHost({ repoDir: repo, dataDir: join(dir, 'data'), docs: new MemoryKvStore(), plugins: 'worktree-only' })
    try {
      assert.deepEqual(
        host.listActions().filter((a) => a.pluginId === 'builtin:worktree').map((a) => a.id).sort(),
        ['acquire_worktree', 'cleanup_worktree', 'inspect_worktree', 'inspect_worktree_file', 'list_worktrees', 'release_worktree_hold', 'worktree_attach_current', 'worktree_detach_current'],
      )
      for (const toolName of ['cleanup_worktree', 'worktree_attach_current', 'worktree_detach_current']) {
        assert.ok(host.listTools().some((t) => t.name === toolName), `${toolName} 直投工具必须注册`)
      }

      const soloCaller = { surface: 'plugin' as const, callerPluginId: 'builtin:superagent' }
      const acquired = (await host.invokeAction('builtin:worktree', 'acquire_worktree', { conversationId: 30, parentConversationId: 1, requestCwd: repo, hold: { holdId: 'solo:worker', label: 'standalone hold' } }, {}, soloCaller)) as { worktreeId: string; path: string }
      await assertHelmxReject(() => host.disable('builtin:worktree'), 'plugin_in_use', (e) => assert.equal(e.status, 409))
      assert.deepEqual(await host.invokeAction('builtin:worktree', 'release_worktree_hold', { worktreeId: acquired.worktreeId, holdId: 'solo:worker' }, {}, soloCaller), { released: true })
      await allowCleanupOrEnvLimit(() => host.invokeAction('builtin:worktree', 'cleanup_worktree', { worktreeId: acquired.worktreeId, force: true, deleteBranch: true }) as Promise<{ removed: boolean; branchDeleted: boolean }>, true)
      await host.disable('builtin:worktree')
      assert.equal(host.list().find((p) => p.id === 'builtin:worktree')?.enabled, false)
    } finally {
      await close()
      rmSync(dir, { recursive: true, force: true })
    }

    await withHarness('t22-inuse', async ({ th }) => {
      const acquired = await th.isolation.acquireWorktree({ conversationId: 20, parentConversationId: 1, hold: { pluginId: 'builtin:superagent', holdId: 'grp-2:worker-1', label: 'worker-1 hold' } })
      assert.equal(th.isolation.isPathInUse('local', acquired.path), true)
      assert.equal(th.isolation.isPathInUse('local', join(acquired.path, 'sub')), true)
      assert.equal(th.isolation.isPathInUse('other-node', acquired.path), false)
      assert.equal((await th.isolation.releaseWorktreeHold({ worktreeId: acquired.worktreeId, pluginId: 'builtin:superagent', holdId: 'grp-2:worker-1' })).released, true)
      assert.equal(th.isolation.isPathInUse('local', acquired.path), false)

      const stored = th.kvStore.getParsed<ManagedWorktreeRecord>('builtin:worktree', WORKTREES_KV_NAMESPACE, acquired.worktreeId)!
      th.kvStore.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, acquired.worktreeId, { ...stored, status: 'removed', hold: { pluginId: 'builtin:superagent', holdId: 'grp-2:worker-1', label: 'stale', acquiredAt: 1 } })
      th.isolation.invalidateCache()
      assert.equal(th.isolation.isPathInUse('local', acquired.path), false)
    })
  })

  it('机密与损坏防护：hold.label 脱敏落库；pluginId/holdId 含机密前置拒绝不建孤儿树；损坏 hold 文档报 worktree_doc_corrupted', async () => {
    const dir = join(rootDir, 't22-secrets')
    const repo = makeGitRepo(join(dir, 'repo'))
    const docs = new MemoryKvStore()
    const stash = new SecretStash()
    const secretVal = 'sk-super-secret-hold-token-999'
    stash.addRedaction(secretVal)
    const { host, close } = await openWorkflowPluginHost({ repoDir: repo, dataDir: join(dir, 'data'), docs, stash })
    try {
      for (const [callerPluginId, holdId] of [[`plugin-${secretVal}`, 'h1'], ['builtin:superagent', `grp:${secretVal}`]] as const) {
        await assertHelmxReject(
          () => host.invokeAction('builtin:worktree', 'acquire_worktree', { conversationId: 30, parentConversationId: 1, hold: { holdId, label: 'clean' } }, {}, { surface: 'plugin', callerPluginId }),
          'worktree_metadata_secret',
          (err) => { assert.equal(err.status, 400); assert.ok(!err.message.includes(secretVal)) },
        )
      }
      assert.equal(rawRecords(docs).length, 0)
      assert.equal(existsSync(join(dir, '.helmx-worktrees')), false)

      const acquired = (await host.invokeAction(
        'builtin:worktree', 'acquire_worktree',
        { conversationId: 31, parentConversationId: 1, hold: { holdId: 'grp-sec:author', label: `group ${secretVal} author` } },
        {}, { surface: 'plugin', callerPluginId: 'builtin:superagent' },
      )) as { worktreeId: string; path: string }
      assert.ok(!JSON.stringify(docs.rawJsonEntries('builtin:worktree', WORKTREES_KV_NAMESPACE)).includes(secretVal))
      const storedRecord = rawRecords(docs).find((r) => r.id === acquired.worktreeId)!
      assert.equal(storedRecord.hold?.label, 'group [REDACTED] author')

      const corruptedRecord = { ...(structuredClone(storedRecord) as unknown as Record<string, unknown>), hold: { pluginId: '', holdId: 'x', label: 'y', acquiredAt: -1 } }
      docs.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, acquired.worktreeId, corruptedRecord)

      await close()
      const reopened = await openWorkflowPluginHost({ repoDir: repo, dataDir: join(dir, 'data'), docs, stash })
      try {
        await assertHelmxReject(() => reopened.host.invokeAction('builtin:worktree', 'list_worktrees', {}), 'worktree_doc_corrupted', (e) => assert.equal(e.status, 500))
        await assertHelmxReject(() => reopened.host.disable('builtin:worktree'), 'plugin_in_use_check_failed', (e) => assert.equal(e.status, 500))
      } finally {
        await reopened.close()
      }
    } finally {
      await close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('before_turn 上下文单轨注入：按 conversationId 与 (nodeId, cwd) 注入、cleanup 撤销、spawn prompt 不重复拼接', async () => {
    const dir = join(rootDir, 't22-context-hook')
    const repo = makeGitRepo(join(dir, 'repo'))
    writeFileSync(join(repo, 'uncommitted.txt'), 'dirty\n')
    const docs = new MemoryKvStore()
    const { host, close } = await openWorkflowPluginHost({ repoDir: repo, dataDir: join(dir, 'data'), docs })
    const caller = { surface: 'plugin' as const, callerPluginId: 'builtin:swarm' }
    const baseTurn = {
      conversation: makeConversationSummary({ id: 31, cwd: repo, model: '', createdAt: 1, updatedAt: 1 }),
      inputs: [],
      tools: [{ name: 'cleanup_worktree', description: 'cleanup', inputSchema: {}, execute: async () => undefined }],
      sections: [] as Array<{ id: string; text: string }>,
      messages: [],
    }
    const runTurn = async (over: Partial<typeof baseTurn> = {}) => {
      const res = await host.runHook('before_turn', { ...baseTurn, ...over })
      assert.equal(res.action, 'transform')
      return res.value
    }
    try {
      const ordinary = await runTurn({ conversation: { ...baseTurn.conversation, id: 32 } })
      assert.ok(!ordinary.sections.some((s) => s.id === WORKTREE_CONTEXT_SECTION_ID) && ordinary.tools.some((t) => t.name === 'cleanup_worktree'))

      const acquired = (await host.invokeAction('builtin:worktree', 'acquire_worktree', { conversationId: 31, parentConversationId: 1, requestCwd: repo, hold: { holdId: 'group:author', label: 'swarm author' } }, {}, caller)) as { worktreeId: string; path: string; branch: string; baseCommit: string }

      const injected = await runTurn()
      const ctxSec = injected.sections.find((s) => s.id === WORKTREE_CONTEXT_SECTION_ID)
      assert.ok(ctxSec && ctxSec.text.includes(acquired.worktreeId) && ctxSec.text.startsWith('<worktree_context>\n') && ctxSec.text.endsWith('\n</worktree_context>'))
      assert.ok(ctxSec.text.includes(`- branch: ${acquired.branch}`) && ctxSec.text.includes(`- path: ${acquired.path}`) && ctxSec.text.includes(`- baseCommit: ${acquired.baseCommit.slice(0, 12)}`) && ctxSec.text.includes('不包含源工作区未提交的改动') && ctxSec.text.includes('git add') && ctxSec.text.includes('git commit'))

      const storedRec = rawRecords(docs).find((r) => r.id === acquired.worktreeId)!
      assert.equal(ctxSec.text, worktreeContextSectionText(storedRec))
      assert.equal(resolveWorktreeContextSection(undefined), undefined)
      assert.equal(resolveWorktreeContextSection({ ...storedRec, status: 'removed' }), undefined)

      // 同节点子路径命中，跨节点同路径不命中
      const byLocation = await runTurn({ conversation: makeConversationSummary({ id: 33, nodeId: 'local', cwd: join(acquired.path, 'nested'), model: '', createdAt: 1, updatedAt: 1 }) })
      assert.ok(byLocation.sections.find((s) => s.id === WORKTREE_CONTEXT_SECTION_ID)?.text.includes(acquired.worktreeId))
      const wrongNode = await runTurn({ conversation: makeConversationSummary({ id: 34, nodeId: 'remote-x', cwd: acquired.path, model: '', createdAt: 1, updatedAt: 1 }) })
      assert.ok(!wrongNode.sections.some((s) => s.id === WORKTREE_CONTEXT_SECTION_ID) && wrongNode.tools.some((t) => t.name === 'cleanup_worktree'))

      // 释放 hold 仍 active -> 保留上下文；cleanup 后撤销段落但静态保留工具
      await host.invokeAction('builtin:worktree', 'release_worktree_hold', { worktreeId: acquired.worktreeId, holdId: 'group:author' }, {}, caller)
      const afterRelease = await runTurn({ sections: injected.sections })
      assert.ok(afterRelease.sections.some((s) => s.id === WORKTREE_CONTEXT_SECTION_ID))

      const cleanupInput = await cleanupFailClosedThenProceed((input) => host.invokeAction('builtin:worktree', 'cleanup_worktree', input, {}, caller), { worktreeId: acquired.worktreeId, deleteBranch: true })
      await host.invokeAction('builtin:worktree', 'cleanup_worktree', cleanupInput, {}, caller)
      const afterCleanup = await runTurn({ sections: injected.sections })
      assert.ok(!afterCleanup.sections.some((s) => s.id === WORKTREE_CONTEXT_SECTION_ID) && afterCleanup.tools.some((t) => t.name === 'cleanup_worktree'))
    } finally {
      await close()
      rmSync(dir, { recursive: true, force: true })
    }

    // spawn 路径 prompt 不重复拼接 <worktree_context>
    await withHarness('t22-context-spawn-no-section', async ({ th }) => {
      th.faux.setResponses([fauxAssistantMessage('完成')])
      const { childId } = await spawnOneWorktreeRecord(th, { prompt: 'spawn 任务' })
      const rec = th.isolation.getForConversation(childId)!
      assert.equal(rec.hold, undefined)
      assert.ok(resolveWorktreeContextSection(rec)?.text.includes(rec.branch))
      const prompt = await childPromptText(th.harness, childId)
      assert.ok(prompt.includes('spawn 任务') && !prompt.includes('<worktree_context>'))
    })
  })
})

describe('WorktreeIsolation：租约与并发窗口保护', { concurrent: true }, () => {
  it('resumeWithWorktree 租约前置：验证窗口阻塞并发 cleanup，成功释放、目录缺失也释放不留占位', async () => {
    const wtPath = '/wt/resume-race'
    const worktreeId = `local:${wtPath}`
    const handle = makeFakeIsolation({ gatedExistsPath: wtPath })
    seedFakeRecord(handle.kvStore, worktreeId, { branch: 'helmx/spawn-resume1' })

    const nextCwds: Array<string | undefined> = []
    const resumePromise = handle.isolation.aroundSpawn(
      { parentConversationId: 1, prompt: '续接', resume: '42', onResolved: () => {} } as never,
      async (final) => { nextCwds.push((final as AgentSpawnRequest).cwd); return 'resumed' },
    )
    await handle.probeEntered
    await assert.rejects(
      () => handle.isolation.cleanup({ worktreeId }),
      (err: unknown) => err instanceof HelmxError && (err.code === 'worktree_execution_unknown' || err.code === 'worktree_in_use'),
    )
    handle.releaseProbe()
    assert.equal(await resumePromise, 'resumed')
    assert.deepEqual(nextCwds, [wtPath])
    assert.equal(leaseCount(handle.kvStore), 0)
    assert.equal(handle.isolation.allocator.findActive({ worktreeId })?.path, wtPath)

    // 目录消失 -> worktree_missing 且零租约残留
    const missingHandle = makeFakeIsolation({ existsValue: false })
    seedFakeRecord(missingHandle.kvStore, worktreeId, { branch: 'helmx/spawn-resume1' })
    await assertHelmxReject(
      () => missingHandle.isolation.aroundSpawn({ parentConversationId: 1, prompt: '续接', resume: '42', onResolved: () => {} } as never, async () => 'unreachable'),
      'worktree_missing',
    )
    assert.equal(leaseCount(missingHandle.kvStore), 0)
  })

  it('A4-3：liveLeaseTokens 保护进程内活跃 pending/reattach 租约不被 reconcileStoppedNativeLeases 误删，同时回收崩溃残留旧 KV 租约', async () => {
    const kvStore = new MemoryKvStore()
    kvStore.setParsed('builtin:worktree', LEASES_KV_NAMESPACE, 'stale-crashed-pending', { phase: 'pending', nodeId: 'local', path: '/wt/stale-pending', info: { nodeId: 'local' }, worktreeId: 'local:/wt/stale-pending', createdAt: 1 })
    kvStore.setParsed('builtin:worktree', LEASES_KV_NAMESPACE, 'stale-crashed-reattach', { phase: 'running', nodeId: 'local', path: '/wt/stale-running', info: { nodeId: 'local', conversationId: 888 }, worktreeId: 'local:/wt/stale-running', createdAt: 2 })

    const store = new WorktreeStore({
      kv: createMemoryWorktreeKv(kvStore), redact: (t) => t,
      host: { getConversation: () => ({ status: 'idle' }), listActiveSpawnExecutions: () => [] },
    })
    const livePending = await store.openPendingLease({ nodeId: 'local', path: '/wt/live-pending', worktreeId: 'local:/wt/live-pending' })
    const liveReattach = await store.acquireReattachLease({ worktreeId: 'local:/wt/live-reattach', nodeId: 'local', path: '/wt/live-reattach' }, { conversationId: 999 }, { nodeId: 'local', conversationId: 999 })

    assert.equal(await store.reconcileStoppedNativeLeases(), 2)
    assert.equal(leasesOf(kvStore)['stale-crashed-pending'], undefined)
    assert.equal(leasesOf(kvStore)['stale-crashed-reattach'], undefined)
    assert.ok(leasesOf(kvStore)[livePending] && leasesOf(kvStore)[liveReattach])

    await store.settleLease(livePending, true, false)
    await store.settleLease(liveReattach, true, false)
    assert.equal(leaseCount(kvStore), 0)
  })

  it('A4-4：cleanup 先持锁移除期间 resume/reattach 阻塞等待；resume 持锁验证期间 cleanup 阻塞且释放锁后拒绝', async () => {
    const dir = mkdtempSync(join(rootDir, 'a4-4-race-a-'))
    const rawRepoDir = join(dir, 'repo')
    const rawWtDir = join(dir, 'wt-a')
    mkdirSync(join(rawRepoDir, '.git'), { recursive: true })
    mkdirSync(rawWtDir, { recursive: true })
    const repoDir = realpathSync(rawRepoDir)
    const wtPath = realpathSync(rawWtDir)
    const worktreeId = `local:${wtPath}`
    const kvA = new MemoryKvStore()
    seedFakeRecord(kvA, worktreeId, { path: wtPath, repoRoot: repoDir, branch: 'helmx/spawn-race-a' })

    const removeEntered = deferred<void>()
    const releaseRemove = deferred<void>()
    const isoA = new WorktreeIsolation({
      kv: createMemoryWorktreeKv(kvA),
      host: {
        resolveSpawnTarget: async () => ({ nodeId: 'local', sourceCwd: repoDir, parentCwd: repoDir }),
        execEnv: async (req) => {
          const cmd = Array.isArray(req.command) ? req.command.join(' ') : req.command
          if (cmd.includes('--git-common-dir')) return { ok: true, exitCode: 0, output: `${repoDir}/.git\n`, timedOut: false }
          if (cmd.includes('worktree remove')) { removeEntered.resolve(); await releaseRemove.promise }
          if (cmd.includes('worktree list --porcelain')) return { ok: true, exitCode: 0, output: `worktree ${repoDir}\0HEAD ${'a'.repeat(40)}\0branch refs/heads/main\0\0worktree ${wtPath}\0HEAD ${'a'.repeat(40)}\0branch refs/heads/helmx/spawn-race-a\0\0`, timedOut: false }
          return { ok: true, exitCode: 0, output: '', timedOut: false }
        },
        executionEnv: (_nodeId, cwd) => new NodeExecutionEnv({ cwd }),
        inspectNodePathUsage: async ({ path }) => ({ path, processes: [], matchedTotal: 0, processesTruncated: false, complete: true, unobservable: 0, diagnostics: [] }),
        listActiveSpawnExecutions: () => [],
        redact: (t) => t,
        getConversation: () => ({ cwd: wtPath, nodeId: 'local', status: 'idle' }),
        isNodeOnline: () => true,
        getProfile: async () => undefined,
        updateConversation: async () => {
          throw new HelmxError('unsupported', '本用例不涉及会话目录切换', 501)
        },
      },
    })

    try {
      const cleanupTask = isoA.cleanup({ worktreeId, allowUnverifiedUsage: true, force: true })
      await removeEntered.promise
      let resumeSettled = false
      let reattachSettled = false
      let nextCalls = 0
      const resumeTask = isoA.aroundSpawn({ parentConversationId: 1, prompt: '续接', resume: '42', onResolved: () => {} } as never, async () => { nextCalls += 1; return 'unexpected' }).finally(() => { resumeSettled = true })
      const reattachTask = isoA.aroundSpawn({ parentConversationId: 1, prompt: '重挂', reattach: { conversationId: 42 }, onResolved: () => {} } as never, async () => { nextCalls += 1; return 'unexpected' }).finally(() => { reattachSettled = true })

      await Promise.resolve()
      await Promise.resolve()
      assert.deepEqual([resumeSettled, reattachSettled, nextCalls], [false, false, 0])

      releaseRemove.resolve()
      assert.equal((await cleanupTask).removed, true)
      await assertHelmxReject(() => resumeTask, 'worktree_missing')
      await assertHelmxReject(() => reattachTask, 'worktree_missing')
      assert.deepEqual([nextCalls, leaseCount(kvA)], [0, 0])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }

    // 2) resume 先持锁：verifyForResume 期间 cleanup 阻塞，进入 next 后因活跃租约拒绝 worktree_in_use
    const wtRaceB = '/wt/race-b'
    const raceBId = `local:${wtRaceB}`
    const handleB = makeFakeIsolation({ gatedExistsPath: wtRaceB })
    seedFakeRecord(handleB.kvStore, raceBId, { branch: 'helmx/spawn-race-b', conversationId: 52 })

    const nextEntered = deferred<void>()
    const releaseNext = deferred<void>()
    const resumeB = handleB.isolation.aroundSpawn({ parentConversationId: 1, prompt: '续接B', resume: '52', onResolved: () => {} } as never, async () => {
      nextEntered.resolve(); await releaseNext.promise; return 'resumed-b'
    })
    await handleB.probeEntered
    let cleanupBSettled = false
    const cleanupB = handleB.isolation.allocator.cleanup({ worktreeId: raceBId, allowUnverifiedUsage: true }).finally(() => { cleanupBSettled = true })
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(cleanupBSettled, false)

    handleB.releaseProbe()
    await nextEntered.promise
    await assertHelmxReject(() => cleanupB, 'worktree_in_use')
    assert.equal(handleB.isolation.allocator.findActive({ worktreeId: raceBId })?.status, 'active')
    releaseNext.resolve()
    assert.equal(await resumeB, 'resumed-b')
    assert.equal(leaseCount(handleB.kvStore), 0)
  })

  it('动态 nodeId：spawnWithWorktree / acquire_worktree 透传 requestNodeId、非法 nodeId 与 resume+nodeId 显式 400 validation_error', async () => {
    const dir = join(rootDir, 't24-dyn-node')
    const repo = makeGitRepo(join(dir, 'repo'))
    const resolvedTargets: Array<Record<string, unknown>> = []
    const { host, close } = await openWorkflowPluginHost({ repoDir: repo, dataDir: join(dir, 'data'), docs: new MemoryKvStore(), onResolveSpawnTarget: (input) => resolvedTargets.push({ ...input }) })
    try {
      const acquired = (await host.invokeAction(
        'builtin:worktree', 'acquire_worktree',
        { conversationId: 88, parentConversationId: 1, profileId: 'coder', requestNodeId: 'gpu-box', requestCwd: repo, hold: { holdId: 'grp-dyn:worker', label: 'dynamic node worker' } },
        {}, { surface: 'plugin', callerPluginId: 'builtin:swarm' },
      )) as { worktreeId: string; path: string; nodeId: string }
      assert.deepEqual([acquired.nodeId, acquired.worktreeId], ['gpu-box', `gpu-box:${acquired.path}`])
      assert.deepEqual(resolvedTargets, [{ parentConversationId: 1, profileId: 'coder', requestNodeId: 'gpu-box', requestCwd: repo }])

      const directResolved: Array<Record<string, unknown>> = []
      const directKvStore = new MemoryKvStore()
      const directIsolation = new WorktreeIsolation({
        host: {
          resolveSpawnTarget: async (input) => { directResolved.push({ ...input }); return { nodeId: input.requestNodeId ?? 'local', sourceCwd: input.requestCwd ?? repo, parentCwd: repo } },
          execEnv: async (req) => {
            let output = ''
            const r = await new NodeExecutionEnv({ cwd: req.cwd ?? repo }).exec(req.command as string | readonly string[], { ...(req.cwd ? { cwd: req.cwd } : {}), onOutput: (t: string) => { output += t } }, BACKGROUND_CONTEXT)
            return !r.ok ? { ok: false, exitCode: null, output, timedOut: r.error.code === 'timeout' } : { ok: r.value.exitCode === 0, exitCode: r.value.exitCode, output, timedOut: false }
          },
          executionEnv: (_nodeId, cwd) => new NodeExecutionEnv({ cwd }),
          inspectNodePathUsage: (input) => bareFabricOf().execution.inspectPathUsage(input.nodeId, input.path, input.signal),
          listActiveSpawnExecutions: () => [],
          redact: (t) => t,
          getConversation: () => ({ cwd: repo, nodeId: 'local', status: 'idle', profileId: 'assistant' }),
          isNodeOnline: () => true,
          getProfile: async () => undefined,
          updateConversation: async () => {
            throw new HelmxError('unsupported', '本用例不涉及会话目录切换', 501)
          },
        },
        kv: createMemoryWorktreeKv(directKvStore),
      })

      for (const badNodeId of ['', 'bad node', '../escape']) {
        await assertHelmxReject(() => directIsolation.acquireWorktree({ conversationId: 90, parentConversationId: 1, requestNodeId: badNodeId, hold: { pluginId: 'builtin:swarm', holdId: 'h', label: 'l' } }), 'validation_error', (e) => assert.equal(e.status, 400))
      }
      await assertHelmxReject(() => directIsolation.aroundSpawn({ parentConversationId: 1, prompt: '非法节点', isolation: 'worktree', nodeId: 'bad node' } as never, async () => 'unreachable'), 'validation_error', (e) => assert.equal(e.status, 400))
      assert.equal(directResolved.length, 0)

      let seenFinalRequest: AgentSpawnRequest | undefined
      let resolvedInfo: AgentExecutionInfo | undefined
      assert.equal(
        await directIsolation.aroundSpawn(
          { parentConversationId: 1, prompt: '远端动态节点任务', isolation: 'worktree', nodeId: 'build-node', cwd: repo, onResolved: (info: AgentExecutionInfo) => { resolvedInfo = info } } as never,
          async (final) => { seenFinalRequest = final as AgentSpawnRequest; seenFinalRequest.onResolved?.({ conversationId: 55, nodeId: 'build-node' }); return 'spawn-ok' },
        ),
        'spawn-ok',
      )
      assert.deepEqual(directResolved, [{ parentConversationId: 1, profileId: 'assistant', requestNodeId: 'build-node', requestCwd: repo }])
      assert.deepEqual([seenFinalRequest?.nodeId, resolvedInfo?.nodeId], ['build-node', 'build-node'])
      assert.ok(extractWorktreeExecutionMeta(resolvedInfo!).worktree?.id?.startsWith('build-node:'))

      directResolved.length = 0
      await directIsolation.aroundSpawn({ parentConversationId: 1, prompt: '省略 nodeId 任务', isolation: 'worktree', cwd: repo } as never, async (final) => { (final as AgentSpawnRequest).onResolved?.({ conversationId: 56, nodeId: 'local' }); return 'omitted-ok' })
      assert.deepEqual(directResolved, [{ parentConversationId: 1, profileId: 'assistant', requestCwd: repo }])
      assert.equal('requestNodeId' in directResolved[0]!, false)

      let nextCalled = false
      for (const nodeId of ['local', 'build-node', 'other-node']) {
        await assertHelmxReject(
          () => directIsolation.aroundSpawn({ parentConversationId: 1, prompt: '续接并切换节点', resume: '55', nodeId, onResolved: () => {} } as never, async () => { nextCalled = true; return 'unreachable' }),
          'validation_error',
          (err) => { assert.equal(err.status, 400); assert.ok(err.message.includes('nodeId and resume are mutually exclusive')) },
        )
      }
      assert.deepEqual([nextCalled, leaseCount(directKvStore)], [false, 0])
    } finally {
      await close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('WorktreeStore KV 持久化契约（单条隔离 / >1000 分页遍历 / 超长与特殊键 / 缓存 / 受管技能）', { concurrent: true }, () => {
  it('按单条 KV 独立落库（零 worktree-state 文档写入）并在 service.stop 时 flush KV', async () => {
    const dir = join(rootDir, 't25-kv-stop')
    const repo = makeGitRepo(join(dir, 'repo'))
    const kvStore = new MemoryKvStore()
    let flushes = 0
    const { host, globalDocs, close } = await openWorkflowPluginHost({ repoDir: repo, dataDir: join(dir, 'data'), docs: kvStore, plugins: 'worktree-only', onFlush: () => { flushes += 1 } })
    try {
      const caller = { surface: 'plugin' as const, callerPluginId: 'builtin:swarm' }
      const acquired = (await host.invokeAction('builtin:worktree', 'acquire_worktree', { conversationId: 77, parentConversationId: 1, requestCwd: repo, hold: { holdId: 'kv:stop-test', label: 'kv stop flush test' } }, {}, caller)) as { worktreeId: string }
      assert.equal(globalDocs.has('builtin:worktree:worktree-state'), false)
      assert.equal(kvStore.getParsed<ManagedWorktreeRecord>('builtin:worktree', WORKTREES_KV_NAMESPACE, acquired.worktreeId)?.id, acquired.worktreeId)

      await host.invokeAction('builtin:worktree', 'release_worktree_hold', { worktreeId: acquired.worktreeId, holdId: 'kv:stop-test' }, {}, caller)
      const flushesBeforeStop = flushes
      await host.disable('builtin:worktree')
      assert.ok(flushes > flushesBeforeStop)
    } finally {
      await close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('WorktreeStore >1000 分页遍历、超长/特殊键单射编码、reattach 预校验与 O(1) 缓存', async () => {
    // 1) >1000 分页
    const pagedStore = new WorktreeStore({ kv: createMemoryWorktreeKv(new MemoryKvStore()), redact: (t) => t })
    for (let i = 0; i < 1005; i += 1) {
      const pad = String(i).padStart(4, '0')
      pagedStore.append({
        id: `local:/wt/item-${pad}`, nodeId: 'local', repoRoot: '/repo', path: `/wt/item-${pad}`, branch: `helmx/spawn-${pad}`,
        baseCommit: 'a'.repeat(40), dirtySource: false, parentConversationId: i === 1004 ? 999 : 1, conversationId: 2000 + i,
        origin: 'native', status: i === 1004 ? 'removed' : 'active', createdAt: i + 1, ...(i === 1004 ? { removedAt: i + 2 } : {}),
      })
      pagedStore.recordAgentBinding(`ag-${pad}`, 2000 + i, i === 1004 ? 999 : 1)
    }
    assert.equal(pagedStore.records().length, 1005)
    assert.equal(pagedStore.list()[0]!.id, 'local:/wt/item-1004')
    assert.equal(pagedStore.resolveResumeChildId({ parentConversationId: 1, prompt: 'p', resume: 'ag-1004' } as never), 3004)
    pagedStore.pruneConversation(999)
    assert.equal(pagedStore.records().length, 1004)
    assert.equal(pagedStore.findById('local:/wt/item-1004'), undefined)
    assert.equal(pagedStore.resolveResumeChildId({ parentConversationId: 1, prompt: 'p', resume: 'ag-1004' } as never), undefined)

    // 2) 超长键 (>256) / sha256: 前缀 / 含控制字符 agentId
    const keyHost = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir: join(rootDir, 't25-long-key'), host: { ...createWorktreeHostBackendFixture(), emitEvent: () => {} }, docs: new MemoryDocStore(), kv: new MemoryKvStore() })
    try {
      let store!: WorktreeStore
      await keyHost.register({
        id: 'test:wt-kv-keys',
        definePlugin(ctx) {
          store = new WorktreeStore({ kv: { worktrees: ctx.kv(WORKTREES_KV_NAMESPACE), leases: ctx.kv(LEASES_KV_NAMESPACE), agentBindings: ctx.kv(AGENT_BINDINGS_KV_NAMESPACE) }, redact: (t) => t })
        },
      })
      const longId = `local:/repo/${'nested-dir-segment/'.repeat(18)}wt`
      const prefixId = 'sha256:/repo/wt'
      assert.ok(longId.length > 256 && worktreeKvKey(longId).length <= 256 && worktreeKvKey(longId).startsWith('sha256:'))
      assert.notEqual(worktreeKvKey(prefixId), prefixId)

      for (const id of [longId, prefixId]) {
        store.append({ id, nodeId: id.split(':')[0]!, repoRoot: '/repo', path: id.slice(id.indexOf(':') + 1), branch: 'helmx/spawn-long', baseCommit: 'b'.repeat(40), dirtySource: false, parentConversationId: 1, conversationId: 801, origin: 'native', status: 'active', createdAt: 100 })
        assert.equal(store.findById(id)?.id, id)
        store.updateRecord(id, (r) => ({ ...r, status: 'removed', removedAt: 200 }))
        assert.equal(store.findById(id)?.status, 'removed')
      }
      const trickyAgentId = `agent\twith\nctrl-${'x'.repeat(260)}`
      store.recordAgentBinding(trickyAgentId, 801, 1)
      assert.equal(store.resolveResumeChildId({ parentConversationId: 1, prompt: 'p', resume: trickyAgentId } as never), 801)
      store.pruneConversation(801)
      assert.deepEqual([store.findById(longId), store.findById(prefixId), store.resolveResumeChildId({ parentConversationId: 1, prompt: 'p', resume: trickyAgentId } as never)], [undefined, undefined, undefined])
    } finally {
      await keyHost.dispose()
    }

    // 3) reattach 预校验失败零泄漏租约
    const reattachHandle = makeFakeIsolation({ existsValue: false })
    seedFakeRecord(reattachHandle.kvStore, 'local:/wt/reattach-missing', { branch: 'helmx/spawn-reattach1', conversationId: 77 })
    await assertHelmxReject(() => reattachHandle.isolation.aroundSpawn({ parentConversationId: 1, prompt: 'reattach', reattach: { conversationId: 77 }, onResolved: () => {} } as never, async () => 'unreachable'), 'worktree_missing')
    assert.equal(leaseCount(reattachHandle.kvStore), 0)

    // 4) WorktreeStore O(1) 缓存零重复 KV 扫描
    const baseHandles = createMemoryWorktreeKv(new MemoryKvStore())
    let listCalls = 0
    let getCalls = 0
    const trackedStore = new WorktreeStore({
      kv: { ...baseHandles, worktrees: { ...baseHandles.worktrees, list: (o) => { listCalls += 1; return baseHandles.worktrees.list(o) }, get: (k) => { getCalls += 1; return baseHandles.worktrees.get(k) } } },
      redact: (t) => t,
    })
    assert.equal(trackedStore.hasActiveRecords(), false)
    assert.equal(listCalls, 1)
    trackedStore.append({ id: 'local:/wt/cached-1', nodeId: 'local', repoRoot: '/repo', path: '/wt/cached-1', branch: 'helmx/spawn-c1', baseCommit: 'a'.repeat(40), dirtySource: false, parentConversationId: 1, conversationId: 10, origin: 'native', status: 'active', createdAt: 10 })
    for (let i = 0; i < 20; i += 1) {
      assert.equal(trackedStore.hasActiveRecords(), true)
      assert.equal(trackedStore.findById('local:/wt/cached-1')?.status, 'active')
      assert.equal(trackedStore.list().length, 1)
    }
    assert.deepEqual([listCalls, getCalls], [1, 0])
    trackedStore.updateRecord('local:/wt/cached-1', (r) => ({ ...r, status: 'removed', removedAt: 20 }))
    assert.deepEqual([trackedStore.hasActiveRecords(), trackedStore.findById('local:/wt/cached-1')?.status], [false, 'removed'])
  })

  it('受管技能 worktree：启动自举、停用即时消失无幻影提示，且 workflow 技能不硬编码 builtin:worktree 动作', async () => {
    const { createWorkflowPlugin } = await import('../src/workflow.js')
    const { createWorktreePlugin } = await import('../src/worktree.js')
    const { openMinimalRuntime } = await import('./helpers/plugin-test-env.js')
    const dataDir = mkdtempSync(join(tmpdir(), 'helmx-worktree-skill-'))
    const runtime = await openMinimalRuntime([createWorkflowPlugin(), createWorktreePlugin()], { dataDir })
    try {
      const { kernel } = runtime
      const wtSkill = (await kernel.skills.list()).find((s) => s.id === WORKTREE_SKILL_ID)
      assert.ok(wtSkill && wtSkill.managedByPlugin === 'builtin:worktree')

      const wtSkillMd = await kernel.skills.readFile(WORKTREE_SKILL_ID)
      for (const expected of ['managedByPlugin: builtin:worktree', 'builtin:worktree.list_worktrees', 'builtin:worktree.inspect_worktree', 'builtin:worktree.inspect_worktree_file', 'cleanup_worktree', 'rm -rf']) {
        assert.ok(wtSkillMd.includes(expected), expected)
      }
      const wfSkillMd = await kernel.skills.readFile('workflow')
      for (const forbidden of ['builtin:worktree.list_worktrees', 'builtin:worktree.inspect_worktree', 'builtin:worktree.cleanup_worktree']) {
        assert.equal(wfSkillMd.includes(forbidden), false, forbidden)
      }
      assert.ok(wfSkillMd.includes('load_skill'))

      const listAvailableIds = async () => (await kernel.scopedSkills.listAvailableForConversation('assistant', kernel.conversations.getConversation(1))).available.map((s) => s.id)
      assert.ok((await listAvailableIds()).includes(WORKTREE_SKILL_ID))
      assert.ok((await kernel.scopedSkills.loadSkillForConversation(1, { skillId: WORKTREE_SKILL_ID })).text.includes('# Managed Git Worktrees'))

      await kernel.plugins.disable('builtin:worktree')
      const idsAfterDisable = await listAvailableIds()
      assert.ok(!idsAfterDisable.includes(WORKTREE_SKILL_ID) && idsAfterDisable.includes('workflow'))
      await assertHelmxReject(() => kernel.scopedSkills.loadSkillForConversation(1, { skillId: WORKTREE_SKILL_ID }), 'skill_not_available', (e) => assert.equal(e.status, 403))

      await kernel.plugins.enable('builtin:worktree')
      assert.ok((await listAvailableIds()).includes(WORKTREE_SKILL_ID))
    } finally {
      await runtime.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
