/**
 * WorktreeIsolation 运行租约、ManagedWorktreeHold 内部动作、并发窗口保护、KV 持久化与受管技能测试。
 */
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, type AgentExecutionInfo, type AgentSpawnRequest } from '@helmx/protocol'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { describe, it } from 'vitest'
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
  MemoryDocStore,
  MemoryKvStore,
  createMemoryWorktreeKv,
  makeConversationSummary,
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
  makeLocalIsolationHost,
  nativeWorktreeSuite,
  openWorkflowPluginHost,
  rawRecords,
  spawnOneWorktreeRecord,
} from './helpers/native-worktree-harness.js'

const { dirFor, makeGitRepo, withHarness } = nativeWorktreeSuite('iso')

async function allowCleanupOrEnvLimit(fn: () => Promise<{ removed: boolean; branchDeleted?: boolean }>, expectBranchDeleted = false) {
  try {
    const done = await fn()
    assert.equal(done.removed, true)
    if (expectBranchDeleted) assert.equal(done.branchDeleted, true)
  } catch (err) {
    assert.ok(err instanceof HelmxError && (err.code === 'worktree_process_check_failed' || err.code === 'worktree_usage_unverifiable'))
  }
}

function seedFakeRecord(kv: MemoryKvStore, id: string, over: Partial<ManagedWorktreeRecord> = {}) {
  kv.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, id, {
    id, nodeId: 'local', path: over.path ?? id.slice(id.indexOf(':') + 1), branch: 'helmx/spawn-fake',
    repoRoot: '/repo', baseCommit: 'abc', parentConversationId: 1, conversationId: 42, createdAt: 1, status: 'active', origin: 'native', ...over,
  })
}

describe('运行租约释放与对账', { concurrent: true }, () => {
  it('失败路径释放/保留租约、resume 清旧租约、reconcileStoppedNativeLeases 回收孤儿与保护活跃', async () => {
    // 1. next 抛错且原生子会话确认停止 -> 释放租约保留记录与绑定
    await withHarness('t21', async ({ repo, th }) => {
      th.mirrors.set(5, { profileId: 'assistant', cwd: repo, model: 'faux/faux-1', title: '子代理 5', tags: [], createdAt: Date.now() })
      await assertHelmxReject(
        () => th.isolation.aroundSpawn({ parentConversationId: 1, prompt: '任务', isolation: 'worktree', agentId: 'agent-rel-1' } as never, async (final) => {
          final.onResolved?.({ conversationId: 5, nodeId: 'local', effectiveCwd: final.cwd } as never)
          throw new HelmxError('gate_failed', '模拟门禁失败', 500)
        }),
        'gate_failed',
      )
      assert.equal(leaseCount(th.kvStore), 0)
      assert.equal(th.allocator.getForConversation(5)?.conversationId, 5)
      assert.deepEqual(th.kvStore.getParsed<WorktreeAgentBinding>('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE, 'agent-rel-1'), { childId: 5, parentConversationId: 1 })
      await allowCleanupOrEnvLimit(() => th.isolation.cleanup({ conversationId: 5, deleteBranch: true }))

      // onResolved 未触发或会话仍在运行 -> fail-closed
      await assertHelmxReject(() => th.isolation.aroundSpawn({ parentConversationId: 1, prompt: 'p', isolation: 'worktree' } as never, async () => { throw new HelmxError('gate_failed', 'x', 500) }), 'gate_failed')
      const leases1 = leasesOf(th.kvStore)
      assert.equal(Object.keys(leases1).length, 1)
      await assertHelmxReject(() => th.isolation.cleanup({ worktreeId: Object.values(leases1)[0]!.worktreeId }), 'worktree_execution_unknown')

      th.mirrors.set(7, { profileId: 'assistant', cwd: repo, model: 'faux/faux-1', title: '子代理 7', tags: [], createdAt: Date.now() })
      th.markWorking(7)
      await assertHelmxReject(
        () => th.isolation.aroundSpawn({ parentConversationId: 1, prompt: 'p', isolation: 'worktree', agentId: 'a7' } as never, async (final) => {
          final.onResolved?.({ conversationId: 7, nodeId: 'local' } as never)
          throw new HelmxError('gate_failed', 'x', 500)
        }),
        'gate_failed',
      )
      assert.equal(leaseCount(th.kvStore), 2)
    })

    // 2. resume 成功清旧租约
    await withHarness('t21c', async ({ th }) => {
      th.faux.setResponses([fauxAssistantMessage('第一轮'), fauxAssistantMessage('续接完成')])
      const { childId, record } = await spawnOneWorktreeRecord(th, { prompt: '第一轮' })
      th.kvStore.setParsed('builtin:worktree', LEASES_KV_NAMESPACE, 'stale-token', { phase: 'running', info: { nodeId: 'local' }, worktreeId: record.id, createdAt: 1 })
      await assertHelmxReject(() => th.isolation.cleanup({ conversationId: childId }), 'worktree_execution_unknown')
      await th.spawnIsolated({ parentConversationId: 1, prompt: '续接', resume: String(childId) })
      assert.equal(leaseCount(th.kvStore), 0)
    })

    // 3. reconcileStoppedNativeLeases
    await withHarness('t21d', async ({ th }) => {
      th.faux.setResponses(['idle', 'nf', 'work', 'ext', 'ext-o'].map((t) => fauxAssistantMessage(t)))
      const { childId: idleId, record: idleRec } = await spawnOneWorktreeRecord(th, { prompt: 'idle', agentId: 'agent-idle', markIdle: true })
      const { childId: nfId, record: nfRec } = await spawnOneWorktreeRecord(th, { prompt: 'nf' })
      const { childId: workId, record: workRec } = await spawnOneWorktreeRecord(th, { prompt: 'work' })
      const { childId: extId, record: extRec } = await spawnOneWorktreeRecord(th, { prompt: 'ext' })
      const { childId: extOId, record: extORec } = await spawnOneWorktreeRecord(th, { prompt: 'ext-o', markIdle: true })
      th.mirrors.delete(nfId)
      th.markWorking(workId)
      th.kvStore.clearNamespace('builtin:worktree', LEASES_KV_NAMESPACE)

      const seeded: Record<string, WorktreeLeaseRecord> = {
        'tok-pending-native': { phase: 'pending', info: { nodeId: 'local' }, worktreeId: idleRec.id, createdAt: 1 },
        'tok-idle-native': { phase: 'running', info: { nodeId: 'local', conversationId: idleId }, worktreeId: idleRec.id, createdAt: 2 },
        'tok-notfound-native': { phase: 'running', info: { nodeId: 'local', conversationId: nfId }, worktreeId: nfRec.id, createdAt: 3 },
        'tok-working-native': { phase: 'running', info: { nodeId: 'local', conversationId: workId }, worktreeId: workRec.id, createdAt: 4 },
        'tok-ext-pending': { phase: 'pending', info: { nodeId: 'local', executionId: 'ext-9' }, worktreeId: extORec.id, createdAt: 5 },
        'tok-ext-orphan-running': { phase: 'running', info: { nodeId: 'local', executionId: 'ext-11' }, worktreeId: extORec.id, createdAt: 6 },
        'tok-ext-running-working-conv': { phase: 'running', info: { nodeId: 'local', conversationId: extId, executionId: 'ext-10' }, worktreeId: extRec.id, createdAt: 7 },
      }
      for (const [tok, lease] of Object.entries(seeded)) th.kvStore.setParsed('builtin:worktree', LEASES_KV_NAMESPACE, tok, lease)
      await th.isolation.reconcileStoppedNativeLeases()
      assert.deepEqual(Object.keys(leasesOf(th.kvStore)).sort(), ['tok-ext-running-working-conv', 'tok-working-native'])
      await assertHelmxReject(() => th.isolation.cleanup({ conversationId: extId }), 'worktree_execution_unknown')
      await allowCleanupOrEnvLimit(() => th.isolation.cleanup({ conversationId: idleId, deleteBranch: true }))
      await allowCleanupOrEnvLimit(() => th.isolation.cleanup({ conversationId: extOId, deleteBranch: true }))
    })
  })
})

describe('ManagedWorktreeHold 与内部动作、机密防护与 before_turn 注入', { concurrent: true }, () => {
  it('当前会话的精确有效登记无需执行 Git，其他会话须核实磁盘事实', async () => {
    const { kvStore, isolation, execCalls } = makeFakeIsolation({ gatedExistsPath: '/checkout' })
    seedFakeRecord(kvStore, 'local:/checkout')
    assert.equal((await isolation.resolveWorktree(42)).kind, 'managed')
    assert.equal(execCalls.length, 0)
    assert.equal((await isolation.resolveWorktree(43)).kind, 'unknown')
    assert.equal(execCalls.length, 1)
  })

  it('元数据/权限/参数校验 + 完整 hold 生命周期 + 独立注册与 isPathInUse', async () => {
    const dir = dirFor('t22-life')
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
      const actions = host.listActions().filter((a) => a.pluginId === 'builtin:worktree')
      for (const id of ['acquire_worktree', 'cleanup_held_worktree', 'release_worktree_hold']) {
        const m = actions.find((a) => a.id === id)!
        assert.ok(m.visibility === 'internal' && !m.exposeAsTool)
      }
      for (const id of ['cleanup_worktree', 'list_worktrees', 'inspect_worktree', 'inspect_worktree_file']) assert.equal(actions.find((a) => a.id === id)?.visibility, 'public')
      for (const id of ['list_worktrees', 'inspect_worktree', 'inspect_worktree_file']) assert.equal(actions.find((a) => a.id === id)?.exposeToPrompt, false)
      const toolNames = host.listTools().map((t) => t.name)
      assert.ok(toolNames.includes('cleanup_worktree') && !toolNames.includes('acquire_worktree') && !toolNames.includes('release_worktree_hold'))

      for (const surface of ['http', 'run_action'] as const) {
        await assertHelmxReject(() => host.invokeAction('builtin:worktree', 'acquire_worktree', { conversationId: 2, parentConversationId: 1, hold: { holdId: 'h', label: 'l' } }, { callerPluginId: 'builtin:swarm' } as never, { surface }), 'action_visibility_forbidden', (e) => assert.equal(e.status, 403))
        await assertHelmxReject(() => host.invokeAction('builtin:worktree', 'release_worktree_hold', { worktreeId: 'local:/wt', holdId: 'h' }, { callerPluginId: 'builtin:swarm' } as never, { surface }), 'action_visibility_forbidden', (e) => assert.equal(e.status, 403))
      }

      const caller = { surface: 'plugin' as const, callerPluginId: 'builtin:superagent' }
      for (const bad of [
        {}, { conversationId: 0, parentConversationId: 1, hold: { holdId: 'h', label: 'l' } },
        { conversationId: 2, parentConversationId: 1, hold: { holdId: '   ', label: 'l' } },
        { conversationId: 2, parentConversationId: 1, hold: { pluginId: 'spoof', holdId: 'h', label: 'l' } },
        { conversationId: 2, parentConversationId: 1, hold: { holdId: 'h', label: 'l', extra: 1 } },
        { conversationId: 2, parentConversationId: 1, bogus: true, hold: { holdId: 'h', label: 'l' } },
        { conversationId: 2, parentConversationId: 1, requestNodeId: '', hold: { holdId: 'h', label: 'l' } },
        { conversationId: 2, parentConversationId: 1, requestNodeId: 'bad node', hold: { holdId: 'h', label: 'l' } },
        { conversationId: 2, parentConversationId: 1, requestNodeId: '../escape', hold: { holdId: 'h', label: 'l' } },
        { conversationId: 2, parentConversationId: 1, requestNodeId: 'a'.repeat(129), hold: { holdId: 'h', label: 'l' } },
      ]) {
        await assertHelmxReject(() => host.invokeAction('builtin:worktree', 'acquire_worktree', bad, {}, caller), 'validation_error', (e) => assert.equal(e.status, 400))
      }
      for (const bad of [{}, { worktreeId: 'local:/wt' }, { worktreeId: '   ', holdId: 'h' }, { worktreeId: 'local:/wt', pluginId: 'spoof', holdId: 'h' }, { worktreeId: 'local:/wt', holdId: 'h', extra: true }]) {
        await assertHelmxReject(() => host.invokeAction('builtin:worktree', 'release_worktree_hold', bad, {}, caller), 'validation_error', (e) => assert.equal(e.status, 400))
      }

      // 完整生命周期
      const headCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
      const acq = (await host.invokeAction('builtin:worktree', 'acquire_worktree', { conversationId: 12, parentConversationId: 1, profileId: 'coder', fork: true, hold: { holdId: 'grp-alpha:author', label: 'collab group "Alpha" worker @author' } }, {}, caller)) as { worktreeId: string; path: string; branch: string; baseCommit: string; nodeId: string }
      assert.deepEqual(resolvedTargets, [{ parentConversationId: 1, profileId: 'coder', fork: true }])
      assert.deepEqual([acq.nodeId, acq.baseCommit, acq.worktreeId], ['local', headCommit, `local:${acq.path}`])
      assert.ok(acq.branch.startsWith('helmx/spawn-') && existsSync(acq.path) && flushes >= 2 && leaseCount(docs) === 0)
      const hold: ManagedWorktreeHold | undefined = rawRecords(docs).find((r) => r.id === acq.worktreeId)!.hold
      assert.ok(hold && hold.pluginId === 'builtin:superagent' && hold.holdId === 'grp-alpha:author' && hold.acquiredAt > 0)

      writeFileSync(join(acq.path, 'draft.ts'), 'export const x = 1\n')
      for (const sel of [{ worktreeId: acq.worktreeId, force: true, deleteBranch: true }, { conversationId: 12, force: true, deleteBranch: true }, { path: acq.path, force: true }]) {
        await assertHelmxReject(() => host.invokeAction('builtin:worktree', 'cleanup_worktree', sel), 'worktree_in_use', (e) => {
          assert.ok(e.status === 409 && e.message.includes('collab group "Alpha" worker @author') && (e.details as { hold?: ManagedWorktreeHold })?.hold?.label === 'collab group "Alpha" worker @author')
        })
      }
      await assertHelmxReject(() => executeCleanupTool(docs, { worktreeId: acq.worktreeId, force: true }), 'worktree_in_use')
      await assertHelmxReject(() => host.invokeAction('builtin:worktree', 'cleanup_worktree', { worktreeId: acq.worktreeId, force: true }, {}, caller), 'worktree_in_use')
      await host.disable('builtin:workflow').then(() => host.enable('builtin:workflow'))
      await assertHelmxReject(() => host.disable('builtin:worktree'), 'plugin_in_use', (e) => {
        assert.ok(e.status === 409 && ((e.details as { usages?: Array<{ kind: string; id: string }> })?.usages ?? []).some((u) => u.kind === 'worktree_hold' && u.id === acq.worktreeId))
      })

      assert.deepEqual(await host.invokeAction('builtin:worktree', 'release_worktree_hold', { worktreeId: 'local:/nonexistent', holdId: 'grp-alpha:author' }, {}, caller), { released: false })
      for (const [holdId, c] of [['grp-alpha:author', { surface: 'plugin' as const, callerPluginId: 'other:plugin' }], ['grp-alpha:verifier', caller]] as const) {
        await assertHelmxReject(() => host.invokeAction('builtin:worktree', 'cleanup_held_worktree', { worktreeId: acq.worktreeId, holdId, force: true }, {}, c), 'worktree_in_use')
        await assertHelmxReject(() => host.invokeAction('builtin:worktree', 'release_worktree_hold', { worktreeId: acq.worktreeId, holdId }, {}, c), 'worktree_hold_mismatch', (e) => assert.equal(e.status, 409))
      }
      assert.deepEqual(await host.invokeAction('builtin:worktree', 'release_worktree_hold', { worktreeId: acq.worktreeId, holdId: 'grp-alpha:author' }, {}, caller), { released: true })
      assert.deepEqual(await host.invokeAction('builtin:worktree', 'release_worktree_hold', { worktreeId: acq.worktreeId, holdId: 'grp-alpha:author' }, {}, caller), { released: false })

      await assertHelmxReject(() => host.invokeAction('builtin:worktree', 'cleanup_worktree', { worktreeId: acq.worktreeId }), 'worktree_dirty', (e) => assert.equal(e.status, 409))
      const forceIn = await cleanupFailClosedThenProceed((inp) => host.invokeAction('builtin:worktree', 'cleanup_worktree', inp), { worktreeId: acq.worktreeId, force: true, deleteBranch: true })
      const cleaned = (await host.invokeAction('builtin:worktree', 'cleanup_worktree', forceIn)) as { removed: boolean; branchDeleted: boolean }
      assert.deepEqual([cleaned.removed, cleaned.branchDeleted, existsSync(acq.path)], [true, true, false])
      await host.disable('builtin:worktree')
      assert.equal(host.list().find((p) => p.id === 'builtin:worktree')?.enabled, false)
    } finally { await close(); rmSync(dir, { recursive: true, force: true }) }

    // 独立注册（worktree-only）+ isPathInUse
    const dir2 = dirFor('t22-solo')
    const repo2 = makeGitRepo(join(dir2, 'repo'))
    const solo = await openWorkflowPluginHost({ repoDir: repo2, dataDir: join(dir2, 'data'), docs: new MemoryKvStore(), plugins: 'worktree-only' })
    try {
      assert.deepEqual(solo.host.listActions().filter((a) => a.pluginId === 'builtin:worktree').map((a) => a.id).sort(), ['acquire_worktree', 'cleanup_held_worktree', 'cleanup_worktree', 'inspect_worktree', 'inspect_worktree_file', 'list_worktrees', 'release_worktree_hold', 'resolve_worktree', 'worktree_attach_current', 'worktree_detach_current'])
      for (const tn of ['cleanup_worktree', 'worktree_attach_current', 'worktree_detach_current']) assert.ok(solo.host.listTools().some((t) => t.name === tn))
    } finally { await solo.close(); rmSync(dir2, { recursive: true, force: true }) }

    await withHarness('t22-inuse', async ({ th }) => {
      const acq = await th.isolation.acquireWorktree({ conversationId: 20, parentConversationId: 1, hold: { pluginId: 'builtin:superagent', holdId: 'g:w', label: 'hold' } })
      assert.deepEqual([th.isolation.isPathInUse('local', acq.path), th.isolation.isPathInUse('local', join(acq.path, 'sub')), th.isolation.isPathInUse('other-node', acq.path)], [true, true, false])
      assert.equal((await th.isolation.releaseWorktreeHold({ worktreeId: acq.worktreeId, pluginId: 'builtin:superagent', holdId: 'g:w' })).released, true)
      assert.equal(th.isolation.isPathInUse('local', acq.path), false)
      const stored = th.kvStore.getParsed<ManagedWorktreeRecord>('builtin:worktree', WORKTREES_KV_NAMESPACE, acq.worktreeId)!
      th.kvStore.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, acq.worktreeId, { ...stored, status: 'removed', hold: { pluginId: 'builtin:superagent', holdId: 'g:w', label: 'stale', acquiredAt: 1 } })
      th.isolation.invalidateCache()
      assert.equal(th.isolation.isPathInUse('local', acq.path), false)
    })
  })

  it('机密/损坏防护 + before_turn 单轨注入与撤除', async () => {
    // 1. 机密与损坏防护
    const dir = dirFor('t22-sec')
    const repo = makeGitRepo(join(dir, 'repo'))
    const docs = new MemoryKvStore()
    const stash = new SecretStash()
    const secretVal = 'sk-super-secret-hold-token-999'
    stash.addRedaction(secretVal)
    const { host, close } = await openWorkflowPluginHost({ repoDir: repo, dataDir: join(dir, 'data'), docs, stash })
    try {
      for (const [callerPluginId, holdId] of [[`plugin-${secretVal}`, 'h1'], ['builtin:superagent', `grp:${secretVal}`]] as const) {
        await assertHelmxReject(() => host.invokeAction('builtin:worktree', 'acquire_worktree', { conversationId: 30, parentConversationId: 1, hold: { holdId, label: 'clean' } }, {}, { surface: 'plugin', callerPluginId }), 'worktree_metadata_secret', (e) => assert.ok(e.status === 400 && !e.message.includes(secretVal)))
      }
      assert.ok(rawRecords(docs).length === 0 && !existsSync(join(dir, '.helmx-worktrees')))

      const acq = (await host.invokeAction('builtin:worktree', 'acquire_worktree', { conversationId: 31, parentConversationId: 1, hold: { holdId: 'grp:a', label: `group ${secretVal} author` } }, {}, { surface: 'plugin', callerPluginId: 'builtin:superagent' })) as { worktreeId: string }
      assert.ok(!JSON.stringify(docs.rawJsonEntries('builtin:worktree', WORKTREES_KV_NAMESPACE)).includes(secretVal))
      const rec = rawRecords(docs).find((r) => r.id === acq.worktreeId)!
      assert.equal(rec.hold?.label, 'group [REDACTED] author')

      docs.setParsed('builtin:worktree', WORKTREES_KV_NAMESPACE, acq.worktreeId, { ...(structuredClone(rec) as unknown as Record<string, unknown>), hold: { pluginId: '', holdId: 'x', label: 'y', acquiredAt: -1 } })
      await close()
      const re = await openWorkflowPluginHost({ repoDir: repo, dataDir: join(dir, 'data'), docs, stash })
      try {
        await assertHelmxReject(() => re.host.invokeAction('builtin:worktree', 'list_worktrees', {}), 'worktree_doc_corrupted', (e) => assert.equal(e.status, 500))
        await assertHelmxReject(() => re.host.disable('builtin:worktree'), 'plugin_in_use_check_failed', (e) => assert.equal(e.status, 500))
      } finally { await re.close() }
    } finally { await close(); rmSync(dir, { recursive: true, force: true }) }

    // 2. before_turn 上下文注入
    const dir2 = dirFor('t22-ctx')
    const repo2 = makeGitRepo(join(dir2, 'repo'))
    writeFileSync(join(repo2, 'uncommitted.txt'), 'dirty\n')
    const docs2 = new MemoryKvStore()
    const h2 = await openWorkflowPluginHost({ repoDir: repo2, dataDir: join(dir2, 'data'), docs: docs2 })
    const caller = { surface: 'plugin' as const, callerPluginId: 'builtin:swarm' }
    const baseTurn = {
      conversation: makeConversationSummary({ id: 31, cwd: repo2, model: '', createdAt: 1, updatedAt: 1 }),
      inputs: [], tools: [{ name: 'cleanup_worktree', description: 'cleanup', inputSchema: {}, execute: async () => undefined }],
      sections: [] as Array<{ id: string; text: string }>, messages: [],
    }
    const runTurn = async (over: Partial<typeof baseTurn> = {}) => {
      const r = await h2.host.runHook('before_turn', { ...baseTurn, ...over })
      assert.equal(r.action, 'transform')
      return r.value
    }
    try {
      assert.equal((await runTurn({ conversation: { ...baseTurn.conversation, id: 32 } })).sections.some((s) => s.id === WORKTREE_CONTEXT_SECTION_ID), false)
      const acq = (await h2.host.invokeAction('builtin:worktree', 'acquire_worktree', { conversationId: 31, parentConversationId: 1, requestCwd: repo2, hold: { holdId: 'g:a', label: 'a' } }, {}, caller)) as { worktreeId: string; path: string; branch: string; baseCommit: string }
      const onTree = { ...baseTurn.conversation, cwd: acq.path }
      const inj = await runTurn({ conversation: onTree })
      const sec = inj.sections.find((s) => s.id === WORKTREE_CONTEXT_SECTION_ID)!
      assert.ok(sec && sec.text.includes(acq.worktreeId) && sec.text.includes(`- branch: ${acq.branch}`) && sec.text.includes(`- baseCommit: ${acq.baseCommit.slice(0, 12)}`) && sec.text.includes('不包含源工作区未提交的改动'))
      const rec = rawRecords(docs2).find((r) => r.id === acq.worktreeId)!
      assert.equal(sec.text, worktreeContextSectionText(rec))
      assert.deepEqual([resolveWorktreeContextSection(undefined), resolveWorktreeContextSection({ ...rec, status: 'removed' })], [undefined, undefined])

      assert.ok((await runTurn({ conversation: makeConversationSummary({ id: 33, nodeId: 'local', cwd: join(acq.path, 'nested') }) })).sections.find((s) => s.id === WORKTREE_CONTEXT_SECTION_ID)?.text.includes(acq.worktreeId))
      assert.equal((await runTurn({ conversation: makeConversationSummary({ id: 34, nodeId: 'remote-x', cwd: acq.path }) })).sections.some((s) => s.id === WORKTREE_CONTEXT_SECTION_ID), false)

      await h2.host.invokeAction('builtin:worktree', 'release_worktree_hold', { worktreeId: acq.worktreeId, holdId: 'g:a' }, {}, caller)
      assert.ok((await runTurn({ conversation: onTree, sections: inj.sections })).sections.some((s) => s.id === WORKTREE_CONTEXT_SECTION_ID))
      const backInRepo = await runTurn({ sections: inj.sections })
      assert.ok(!backInRepo.sections.some(s => s.id === WORKTREE_CONTEXT_SECTION_ID))
      const cIn = await cleanupFailClosedThenProceed((i) => h2.host.invokeAction('builtin:worktree', 'cleanup_worktree', i, {}, caller), { worktreeId: acq.worktreeId, deleteBranch: true })
      await h2.host.invokeAction('builtin:worktree', 'cleanup_worktree', cIn, {}, caller)
      const afterClean = await runTurn({ conversation: onTree, sections: inj.sections })
      assert.ok(!afterClean.sections.some((s) => s.id === WORKTREE_CONTEXT_SECTION_ID) && afterClean.tools.some((t) => t.name === 'cleanup_worktree'))
    } finally { await h2.close(); rmSync(dir2, { recursive: true, force: true }) }

    await withHarness('t22-ctx-spawn', async ({ th }) => {
      th.faux.setResponses([fauxAssistantMessage('完成')])
      const { childId } = await spawnOneWorktreeRecord(th, { prompt: 'spawn 任务' })
      assert.ok(!(await childPromptText(th.harness, childId)).includes('<worktree_context>'))
    })
  })
})

describe('并发窗口保护、动态 nodeId、KV 持久化与受管技能', { concurrent: true }, () => {
  it('resume/cleanup 并发互锁、liveLeaseTokens 保护与动态 nodeId', async () => {
    // 1. resume 租约前置阻塞 cleanup & 目录缺失零残留
    const wtPath = '/wt/resume-race'
    const wtId = `local:${wtPath}`
    const h = makeFakeIsolation({ gatedExistsPath: wtPath })
    seedFakeRecord(h.kvStore, wtId, { branch: 'helmx/spawn-resume1' })
    const nextCwds: Array<string | undefined> = []
    const p = h.isolation.aroundSpawn({ parentConversationId: 1, prompt: '续接', resume: '42', onResolved: () => {} } as never, async (f) => { nextCwds.push((f as AgentSpawnRequest).cwd); return 'resumed' })
    await h.probeEntered
    await assert.rejects(() => h.isolation.cleanup({ worktreeId: wtId }), (e: unknown) => e instanceof HelmxError && (e.code === 'worktree_execution_unknown' || e.code === 'worktree_in_use'))
    h.releaseProbe()
    assert.equal(await p, 'resumed')
    assert.deepEqual([nextCwds, leaseCount(h.kvStore)], [[wtPath], 0])

    const hMiss = makeFakeIsolation({ existsValue: false })
    seedFakeRecord(hMiss.kvStore, wtId, { branch: 'helmx/spawn-resume1' })
    await assertHelmxReject(() => hMiss.isolation.aroundSpawn({ parentConversationId: 1, prompt: '续接', resume: '42', onResolved: () => {} } as never, async () => 'x'), 'worktree_missing')
    assert.equal(leaseCount(hMiss.kvStore), 0)

    // 2. A4-3 liveLeaseTokens 保护
    const kv = new MemoryKvStore()
    kv.setParsed('builtin:worktree', LEASES_KV_NAMESPACE, 'stale-p', { phase: 'pending', nodeId: 'local', path: '/wt/sp', info: { nodeId: 'local' }, worktreeId: 'local:/wt/sp', createdAt: 1 })
    kv.setParsed('builtin:worktree', LEASES_KV_NAMESPACE, 'stale-r', { phase: 'running', nodeId: 'local', path: '/wt/sr', info: { nodeId: 'local', conversationId: 888 }, worktreeId: 'local:/wt/sr', createdAt: 2 })
    const st = new WorktreeStore({ kv: createMemoryWorktreeKv(kv), redact: (t) => t, host: { getConversation: () => ({ status: 'idle' }), listActiveSpawnExecutions: () => [] } })
    const liveP = await st.openPendingLease({ nodeId: 'local', path: '/wt/lp', worktreeId: 'local:/wt/lp' })
    const { token: liveR } = await st.acquireReattachLease({ worktreeId: 'local:/wt/lr', nodeId: 'local', path: '/wt/lr' }, { nodeId: 'local', conversationId: 999 })
    assert.equal(await st.reconcileStoppedNativeLeases(), 2)
    assert.ok(!leasesOf(kv)['stale-p'] && !leasesOf(kv)['stale-r'] && leasesOf(kv)[liveP] && leasesOf(kv)[liveR])
    await st.settleLease(liveP, true, false); await st.settleLease(liveR, true, false)
    assert.equal(leaseCount(kv), 0)

    // 3. A4-4 cleanup 先持锁阻塞 resume/reattach；resume 先持锁阻塞 cleanup
    const dir = mkdtempSync(dirFor('a4-4-'))
    const repoDir = realpathSync((mkdirSync(join(dir, 'repo', '.git'), { recursive: true }), join(dir, 'repo')))
    const wtDir = realpathSync((mkdirSync(join(dir, 'wt-a'), { recursive: true }), join(dir, 'wt-a')))
    const raceId = `local:${wtDir}`
    const kvA = new MemoryKvStore()
    seedFakeRecord(kvA, raceId, { path: wtDir, repoRoot: repoDir, branch: 'helmx/spawn-race-a' })
    const remEnt = deferred(), remRel = deferred()
    const isoA = new WorktreeIsolation({
      kv: createMemoryWorktreeKv(kvA),
      host: makeLocalIsolationHost(repoDir, {
        execEnv: async (req) => {
          const cmd = Array.isArray(req.command) ? req.command.join(' ') : req.command
          if (cmd.includes('--git-common-dir')) return { ok: true, exitCode: 0, output: `${repoDir}/.git\n`, timedOut: false }
          if (cmd.includes('worktree remove')) { remEnt.resolve(); await remRel.promise }
          if (cmd.includes('worktree list --porcelain')) return { ok: true, exitCode: 0, output: `worktree ${repoDir}\0HEAD ${'a'.repeat(40)}\0branch refs/heads/main\0\0worktree ${wtDir}\0HEAD ${'a'.repeat(40)}\0branch refs/heads/helmx/spawn-race-a\0\0`, timedOut: false }
          return { ok: true, exitCode: 0, output: '', timedOut: false }
        },
        getConversation: () => ({ cwd: wtDir, nodeId: 'local', status: 'idle' }),
      }),
    })
    try {
      const cTask = isoA.cleanup({ worktreeId: raceId, allowUnverifiedUsage: true, force: true })
      await remEnt.promise
      let rDone = false, reDone = false, calls = 0
      const rTask = isoA.aroundSpawn({ parentConversationId: 1, prompt: '续接', resume: '42', onResolved: () => {} } as never, async () => { calls++; return 'x' }).finally(() => { rDone = true })
      const reTask = isoA.aroundSpawn({ parentConversationId: 1, prompt: '重挂', reattach: { conversationId: 42 }, onResolved: () => {} } as never, async () => { calls++; return 'x' }).finally(() => { reDone = true })
      await Promise.resolve(); await Promise.resolve()
      assert.deepEqual([rDone, reDone, calls], [false, false, 0])
      remRel.resolve()
      assert.equal((await cTask).removed, true)
      await assertHelmxReject(() => rTask, 'worktree_missing')
      await assertHelmxReject(() => reTask, 'worktree_missing')
      assert.deepEqual([calls, leaseCount(kvA)], [0, 0])
    } finally { rmSync(dir, { recursive: true, force: true }) }

    const hB = makeFakeIsolation({ gatedExistsPath: '/wt/race-b' })
    seedFakeRecord(hB.kvStore, 'local:/wt/race-b', { branch: 'helmx/spawn-race-b', conversationId: 52 })
    const nEnt = deferred(), nRel = deferred()
    const resB = hB.isolation.aroundSpawn({ parentConversationId: 1, prompt: '续接B', resume: '52', onResolved: () => {} } as never, async () => { nEnt.resolve(); await nRel.promise; return 'ok-b' })
    await hB.probeEntered
    let cleanDone = false
    const cleanB = hB.isolation.allocator.cleanup({ worktreeId: 'local:/wt/race-b', allowUnverifiedUsage: true }).finally(() => { cleanDone = true })
    await Promise.resolve(); await Promise.resolve()
    assert.equal(cleanDone, false)
    hB.releaseProbe()
    await nEnt.promise
    await assertHelmxReject(() => cleanB, 'worktree_in_use')
    nRel.resolve()
    assert.equal(await resB, 'ok-b')
    assert.equal(leaseCount(hB.kvStore), 0)

    // 4. 动态 nodeId 透传与互斥校验
    const dDir = dirFor('t24-dyn')
    const dRepo = makeGitRepo(join(dDir, 'repo'))
    const dRes: Array<Record<string, unknown>> = []
    const dKv = new MemoryKvStore()
    const dIso = new WorktreeIsolation({
      host: makeLocalIsolationHost(dRepo, {
        resolveSpawnTarget: async (input) => { dRes.push({ ...input }); return { nodeId: input.requestNodeId ?? 'local', sourceCwd: input.requestCwd ?? dRepo, parentCwd: dRepo } },
        inspectNodePathUsage: (inp) => bareFabricOf().execution.inspectPathUsage(inp.nodeId, inp.path, inp.signal),
      }),
      kv: createMemoryWorktreeKv(dKv),
    })
    try {
      for (const bad of ['', 'bad node', '../escape']) {
        await assertHelmxReject(() => dIso.acquireWorktree({ conversationId: 90, parentConversationId: 1, requestNodeId: bad, hold: { pluginId: 'builtin:swarm', holdId: 'h', label: 'l' } }), 'validation_error', (e) => assert.equal(e.status, 400))
      }
      await assertHelmxReject(() => dIso.aroundSpawn({ parentConversationId: 1, prompt: 'p', isolation: 'worktree', nodeId: 'bad node' } as never, async () => 'x'), 'validation_error', (e) => assert.equal(e.status, 400))
      assert.equal(dRes.length, 0)

      let seenFinal: AgentSpawnRequest | undefined, seenInfo: AgentExecutionInfo | undefined
      await dIso.aroundSpawn(
        { parentConversationId: 1, prompt: '远端', isolation: 'worktree', nodeId: 'build-node', cwd: dRepo, onResolved: (i: AgentExecutionInfo) => { seenInfo = i } } as never,
        async (f) => { seenFinal = f as AgentSpawnRequest; seenFinal.onResolved?.({ conversationId: 55, nodeId: 'build-node' }); return 'ok' },
      )
      assert.deepEqual([seenFinal?.nodeId, seenInfo?.nodeId], ['build-node', 'build-node'])
      assert.ok(extractWorktreeExecutionMeta(seenInfo!).worktree?.id?.startsWith('build-node:'))

      dRes.length = 0
      await dIso.aroundSpawn({ parentConversationId: 1, prompt: '省', isolation: 'worktree', cwd: dRepo } as never, async (f) => { (f as AgentSpawnRequest).onResolved?.({ conversationId: 56, nodeId: 'local' }); return 'ok' })
      assert.equal('requestNodeId' in dRes[0]!, false)
      for (const nodeId of ['local', 'build-node']) {
        await assertHelmxReject(() => dIso.aroundSpawn({ parentConversationId: 1, prompt: 'r', resume: '55', nodeId, onResolved: () => {} } as never, async () => 'x'), 'validation_error')
      }
      assert.equal(leaseCount(dKv), 0)
    } finally { rmSync(dDir, { recursive: true, force: true }) }
  })

  it('KV 单条隔离/stop flush/>1000 分页/超长特殊键/O(1) 缓存与受管技能生命周期', async () => {
    // 1. 单条 KV + stop flush
    const dir = dirFor('t25-kv')
    const repo = makeGitRepo(join(dir, 'repo'))
    const kvStore = new MemoryKvStore()
    let flushes = 0
    const { host, globalDocs, close } = await openWorkflowPluginHost({ repoDir: repo, dataDir: join(dir, 'data'), docs: kvStore, plugins: 'worktree-only', onFlush: () => { flushes += 1 } })
    try {
      const caller = { surface: 'plugin' as const, callerPluginId: 'builtin:swarm' }
      const acq = (await host.invokeAction('builtin:worktree', 'acquire_worktree', { conversationId: 77, parentConversationId: 1, requestCwd: repo, hold: { holdId: 'kv:stop', label: 'flush' } }, {}, caller)) as { worktreeId: string }
      assert.ok(!globalDocs.has('builtin:worktree:worktree-state') && kvStore.getParsed<ManagedWorktreeRecord>('builtin:worktree', WORKTREES_KV_NAMESPACE, acq.worktreeId)?.id === acq.worktreeId)
      await host.invokeAction('builtin:worktree', 'release_worktree_hold', { worktreeId: acq.worktreeId, holdId: 'kv:stop' }, {}, caller)
      const f0 = flushes
      await host.disable('builtin:worktree')
      assert.ok(flushes > f0)
    } finally { await close(); rmSync(dir, { recursive: true, force: true }) }

    // 2. >1000 分页 + O(1) 缓存 + reattach 预校验失败
    const paged = new WorktreeStore({ kv: createMemoryWorktreeKv(new MemoryKvStore()), redact: (t) => t })
    for (let i = 0; i < 1005; i += 1) {
      const pad = String(i).padStart(4, '0')
      paged.append({ id: `local:/wt/item-${pad}`, nodeId: 'local', repoRoot: '/repo', path: `/wt/item-${pad}`, branch: `helmx/spawn-${pad}`, baseCommit: 'a'.repeat(40), dirtySource: false, parentConversationId: i === 1004 ? 999 : 1, conversationId: 2000 + i, origin: 'native', status: i === 1004 ? 'removed' : 'active', createdAt: i + 1, ...(i === 1004 ? { removedAt: i + 2 } : {}) })
      paged.recordAgentBinding(`ag-${pad}`, 2000 + i, i === 1004 ? 999 : 1)
    }
    assert.deepEqual([paged.records().length, paged.list()[0]!.id, paged.resolveResumeChildId({ parentConversationId: 1, prompt: 'p', resume: 'ag-1004' } as never)], [1005, 'local:/wt/item-1004', 3004])
    paged.pruneConversation(999)
    assert.deepEqual([paged.records().length, paged.findById('local:/wt/item-1004'), paged.resolveResumeChildId({ parentConversationId: 1, prompt: 'p', resume: 'ag-1004' } as never)], [1004, undefined, undefined])

    // 超长/特殊键单射编码
    const keyHost = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir: dirFor('t25-keys'), host: { ...createWorktreeHostBackendFixture(), emitEvent: () => {} }, docs: new MemoryDocStore(), kv: new MemoryKvStore() })
    try {
      let store!: WorktreeStore
      await keyHost.register({ id: 'test:wt-kv-keys', definePlugin(ctx) { store = new WorktreeStore({ kv: { worktrees: ctx.kv(WORKTREES_KV_NAMESPACE), leases: ctx.kv(LEASES_KV_NAMESPACE), agentBindings: ctx.kv(AGENT_BINDINGS_KV_NAMESPACE) }, redact: (t) => t }) } })
      const longId = `local:/repo/${'nested-dir-segment/'.repeat(18)}wt`
      const prefixId = 'sha256:/repo/wt'
      assert.ok(longId.length > 256 && worktreeKvKey(longId).length <= 256 && worktreeKvKey(longId).startsWith('sha256:') && worktreeKvKey(prefixId) !== prefixId)
      for (const id of [longId, prefixId]) {
        store.append({ id, nodeId: id.split(':')[0]!, repoRoot: '/repo', path: id.slice(id.indexOf(':') + 1), branch: 'helmx/spawn-long', baseCommit: 'b'.repeat(40), dirtySource: false, parentConversationId: 1, conversationId: 801, origin: 'native', status: 'active', createdAt: 100 })
        store.updateRecord(id, (r) => ({ ...r, status: 'removed', removedAt: 200 }))
        assert.equal(store.findById(id)?.status, 'removed')
      }
      const tricky = `agent\twith\nctrl-${'x'.repeat(260)}`
      store.recordAgentBinding(tricky, 801, 1)
      assert.equal(store.resolveResumeChildId({ parentConversationId: 1, prompt: 'p', resume: tricky } as never), 801)
      store.pruneConversation(801)
      assert.deepEqual([store.findById(longId), store.findById(prefixId), store.resolveResumeChildId({ parentConversationId: 1, prompt: 'p', resume: tricky } as never)], [undefined, undefined, undefined])
    } finally { await keyHost.dispose() }

    const reH = makeFakeIsolation({ existsValue: false })
    seedFakeRecord(reH.kvStore, 'local:/wt/reattach-missing', { conversationId: 77 })
    await assertHelmxReject(() => reH.isolation.aroundSpawn({ parentConversationId: 1, prompt: 'r', reattach: { conversationId: 77 }, onResolved: () => {} } as never, async () => 'x'), 'worktree_missing')
    assert.equal(leaseCount(reH.kvStore), 0)

    const base = createMemoryWorktreeKv(new MemoryKvStore())
    let listCalls = 0, getCalls = 0
    const tracked = new WorktreeStore({ kv: { ...base, worktrees: { ...base.worktrees, list: (o) => { listCalls++; return base.worktrees.list(o) }, get: (k) => { getCalls++; return base.worktrees.get(k) } } }, redact: (t) => t })
    assert.equal(tracked.hasActiveRecords(), false)
    tracked.append({ id: 'local:/wt/c1', nodeId: 'local', repoRoot: '/repo', path: '/wt/c1', branch: 'helmx/spawn-c1', baseCommit: 'a'.repeat(40), dirtySource: false, parentConversationId: 1, conversationId: 10, origin: 'native', status: 'active', createdAt: 10 })
    for (let i = 0; i < 10; i++) assert.ok(tracked.hasActiveRecords() && tracked.findById('local:/wt/c1')?.status === 'active' && tracked.list().length === 1)
    assert.deepEqual([listCalls, getCalls], [1, 0])

    // 3. 受管技能 worktree 生命周期
    const { createWorkflowPlugin } = await import('../src/workflow.js')
    const { createWorktreePlugin } = await import('../src/worktree.js')
    const { openMinimalRuntime } = await import('./helpers/plugin-test-env.js')
    const skillDir = mkdtempSync(join(tmpdir(), 'helmx-worktree-skill-'))
    const rt = await openMinimalRuntime([createWorkflowPlugin(), createWorktreePlugin()], { dataDir: skillDir })
    try {
      const { kernel } = rt
      assert.equal((await kernel.skills.list()).find((s) => s.id === WORKTREE_SKILL_ID)?.managedByPlugin, 'builtin:worktree')
      const wtMd = await kernel.skills.readFile(WORKTREE_SKILL_ID)
      for (const s of ['managedByPlugin: builtin:worktree', 'builtin:worktree.list_worktrees', 'builtin:worktree.inspect_worktree', 'builtin:worktree.inspect_worktree_file', 'cleanup_worktree', 'rm -rf']) assert.ok(wtMd.includes(s))
      const wfMd = await kernel.skills.readFile('workflow')
      for (const f of ['builtin:worktree.list_worktrees', 'builtin:worktree.inspect_worktree', 'builtin:worktree.cleanup_worktree']) assert.equal(wfMd.includes(f), false)
      const avail = async () => (await kernel.scopedSkills.listAvailableForConversation('assistant', kernel.conversations.getConversation(1))).available.map((s) => s.id)
      assert.ok((await avail()).includes(WORKTREE_SKILL_ID) && (await kernel.scopedSkills.loadSkillForConversation(1, { skillId: WORKTREE_SKILL_ID })).text.includes('# Managed Git Worktrees'))
      await kernel.plugins.disable('builtin:worktree')
      assert.ok(!(await avail()).includes(WORKTREE_SKILL_ID) && (await avail()).includes('workflow'))
      await assertHelmxReject(() => kernel.scopedSkills.loadSkillForConversation(1, { skillId: WORKTREE_SKILL_ID }), 'skill_not_available', (e) => assert.equal(e.status, 403))
      await kernel.plugins.enable('builtin:worktree')
      assert.ok((await avail()).includes(WORKTREE_SKILL_ID))
    } finally { await rt.close(); rmSync(skillDir, { recursive: true, force: true }) }
  })
})
