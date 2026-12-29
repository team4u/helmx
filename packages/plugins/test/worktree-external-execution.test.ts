/**
 * 通用外部运行时（`executionId`）与 `builtin:worktree` 隔离对齐测试。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import {
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  HelmxError,
  createExternalMcpActionToolResolver,
  type AgentExecutionInfo,
  type AgentSpawnRequest,
  type ExternalAgentContextCapability,
} from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import { WORKTREE_PLUGIN_ID } from '../src/worktree.js'
import { extractWorktreeExecutionMeta } from '../src/contracts.js'
import { WorktreeIsolation } from '../src/worktree/isolation.js'
import {
  AGENT_BINDINGS_KV_NAMESPACE,
  LEASES_KV_NAMESPACE,
  WorktreeStore,
  executionBindingKvKey,
  type WorktreeAgentBinding,
  type WorktreeLeaseRecord,
} from '../src/worktree/worktree-store.js'
import { MemoryKvStore, createGitTemplate, createMemoryWorktreeKv, makeConversationSummary, type GitTemplate } from './helpers/plugin-test-env.js'
import {
  assertHelmxReject,
  cleanupFailClosedThenProceed,
  leaseCount,
  leasesOf,
  makeLocalIsolationHost,
  openWorkflowPluginHost,
  rawRecords,
} from './helpers/native-worktree-harness.js'

let rootDir: string
let gitTemplate: GitTemplate

beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'helmx-worktree-ext-exec-'))
  gitTemplate = createGitTemplate('helmx-wt-ext-tpl-')
})
afterAll(() => { gitTemplate.cleanup(); rmSync(rootDir, { recursive: true, force: true }) })

function makeExternalIsolation(opts: {
  repoDir: string
  kvStore?: MemoryKvStore
  activeExecutions?: () => AgentExecutionInfo[]
  isClosing?: () => boolean
  workingConversations?: ReadonlySet<number>
}) {
  const kvStore = opts.kvStore ?? new MemoryKvStore()
  const host = makeLocalIsolationHost(opts.repoDir, {
    listActiveSpawnExecutions: () => opts.activeExecutions?.() ?? [],
    getConversation: (id) => ({ cwd: opts.repoDir, nodeId: 'local', status: opts.workingConversations?.has(id) ? 'working' : 'idle' }),
  })
  Object.defineProperty(host, 'isClosing', { get: () => opts.isClosing?.() ?? false })
  return { isolation: new WorktreeIsolation({ host, kv: createMemoryWorktreeKv(kvStore) }), kvStore }
}

async function cleanupRemoved(isolation: WorktreeIsolation, worktreeId: string, force = false) {
  type CleanupArgs = Parameters<WorktreeIsolation['cleanup']>[0]
  const input = await cleanupFailClosedThenProceed((inp) => isolation.cleanup(inp as CleanupArgs), { worktreeId, deleteBranch: true, ...(force ? { force: true } : {}) })
  assert.equal((await isolation.cleanup(input as CleanupArgs)).removed, true)
}

describe('WorktreeIsolation：外部运行时 executionId 绑定、续接、租约对账与外部上下文能力', { concurrent: true }, () => {
  it('spawn/resume 按 executionId 绑定、续接复用、并发阻塞与强校验（cwd/nodeId/removed）', async () => {
    const repoDir = gitTemplate.cloneTo(join(rootDir, 'ext-spawn', 'repo'))
    const { isolation, kvStore } = makeExternalIsolation({ repoDir })

    let firstResolved: AgentExecutionInfo | undefined, firstFinal: AgentSpawnRequest | undefined
    const r1 = await isolation.aroundSpawn(
      { parentConversationId: 1, prompt: '干活', agentType: 'ext:runner', isolation: 'worktree', onResolved: (i) => { firstResolved = i } },
      async (final) => {
        firstFinal = final
        assert.ok(final.isolation === undefined && final.cwd && final.cwd !== repoDir)
        final.onResolved?.({ executionId: 'ext_exec_001', nodeId: 'local', effectiveCwd: final.cwd })
        writeFileSync(join(final.cwd!, 'from-ext.txt'), 'turn-1\n', 'utf8')
        return 'ext-turn-1-ok'
      },
    )
    const firstWt = extractWorktreeExecutionMeta(firstResolved!).worktree!
    assert.ok(r1 === 'ext-turn-1-ok' && firstWt.path === firstFinal?.cwd && firstWt.branch.startsWith('helmx/spawn-') && leaseCount(kvStore) === 0)

    isolation.invalidateCache()
    const bound = isolation.getForExecution('ext_exec_001')!
    assert.deepEqual({ id: bound.id, path: bound.path, conv: bound.conversationId }, { id: firstWt.id, path: firstWt.path, conv: undefined })
    assert.deepEqual(kvStore.getParsed<WorktreeAgentBinding>('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE, executionBindingKvKey('ext_exec_001')), { executionId: 'ext_exec_001', worktreeId: bound.id, parentConversationId: 1 })

    // 续接：挂租约阻断 cleanup + 回填 meta + 绝不二次分配
    const ent = deferred(), rel = deferred()
    let resFinal: AgentSpawnRequest | undefined, resInfo: AgentExecutionInfo | undefined
    const p2 = isolation.aroundSpawn(
      { parentConversationId: 1, prompt: '继续', agentType: 'ext:runner', resume: 'ext_exec_001', isolation: 'worktree', onResolved: (i) => { resInfo = i } },
      async (final) => {
        resFinal = final
        final.onResolved?.({ executionId: 'ext_exec_001', effectiveCwd: final.cwd })
        ent.resolve(); await rel.promise
        return 'ext-turn-2-ok'
      },
    )
    await ent.promise
    assert.equal(leaseCount(kvStore), 1)
    await assert.rejects(() => isolation.cleanup({ worktreeId: bound.id, force: true }), (e: unknown) => e instanceof HelmxError && (e.code === 'worktree_in_use' || e.code === 'worktree_execution_unknown'))
    rel.resolve()
    assert.equal(await p2, 'ext-turn-2-ok')
    assert.deepEqual({ cwd: resFinal?.cwd, iso: resFinal?.isolation, node: resInfo?.nodeId, exec: resInfo?.executionId, wt: extractWorktreeExecutionMeta(resInfo!).worktree, leases: leaseCount(kvStore), total: isolation.allocator.list().length },
      { cwd: bound.path, iso: undefined, node: 'local', exec: 'ext_exec_001', wt: firstWt, leases: 0, total: 1 })

    // 强校验：cwd 冲突 / nodeId 互斥 / cleanup 后 worktree_missing
    let calls = 0
    await assertHelmxReject(() => isolation.aroundSpawn({ parentConversationId: 1, prompt: 'c', resume: 'ext_exec_001', cwd: repoDir }, async () => { calls++; return 'x' }), 'resume_cwd_conflict', (e) => assert.equal(e.status, 409))
    await assertHelmxReject(() => isolation.aroundSpawn({ parentConversationId: 1, prompt: 'n', resume: 'ext_exec_001', nodeId: 'gpu-1' }, async () => { calls++; return 'x' }), 'validation_error', (e) => assert.ok(e.status === 400 && e.message.includes('nodeId and resume are mutually exclusive')))
    await cleanupRemoved(isolation, bound.id, true)
    await assertHelmxReject(() => isolation.aroundSpawn({ parentConversationId: 1, prompt: 'm', resume: 'ext_exec_001' }, async () => { calls++; return 'x' }), 'worktree_missing', (e) => assert.equal(e.status, 409))
    assert.deepEqual([calls, leaseCount(kvStore)], [0, 0])
  })

  it('非关停失败释放、关停保留与重启孤儿外部租约回收（保护活跃执行与 liveLeaseTokens）', async () => {
    const dir = join(rootDir, 'ext-rec')
    const repoDir = gitTemplate.cloneTo(join(dir, 'repo'))
    let closing = false
    let activeExecs: AgentExecutionInfo[] = []
    const working = new Set<number>([77])
    const { isolation, kvStore } = makeExternalIsolation({ repoDir, activeExecutions: () => activeExecs, isClosing: () => closing, workingConversations: working })

    async function failSpawn(prompt: string, executionId: string, error: HelmxError) {
      await assertHelmxReject(() => isolation.aroundSpawn({ parentConversationId: 1, prompt, agentType: 'ext:runner', isolation: 'worktree' }, async f => {
        f.onResolved?.({ executionId, nodeId: 'local', effectiveCwd: f.cwd })
        throw error
      }), error.code)
    }
    await failSpawn('门禁', 'ext_gate_fail', new HelmxError('gate_failed', 'tests failed', 502))
    assert.equal(leaseCount(kvStore), 0)
    await cleanupRemoved(isolation, isolation.getForExecution('ext_gate_fail')!.id)

    closing = true
    await failSpawn('关停', 'ext_shutdown_1', new HelmxError('aborted', 'hub closing', 409))
    closing = false
    const shutdownRec = isolation.getForExecution('ext_shutdown_1')!
    assert.equal(leaseCount(kvStore), 1)

    const restarted = makeExternalIsolation({ repoDir, kvStore, activeExecutions: () => activeExecs, workingConversations: working })
    const [actPath, livePath, hybPath] = ['wt-act', 'wt-live', 'wt-hyb'].map((n) => { const p = join(dir, n); mkdirSync(p, { recursive: true }); return p }) as [string, string, string]
    activeExecs = [{ nodeId: 'local', executionId: 'ext_still_active', effectiveCwd: actPath }]
    kvStore.setParsed<WorktreeLeaseRecord>('builtin:worktree', LEASES_KV_NAMESPACE, 'tok-active-ext', { phase: 'running', nodeId: 'local', path: actPath, worktreeId: `local:${actPath}`, info: { nodeId: 'local', executionId: 'ext_still_active', effectiveCwd: actPath }, createdAt: 10 })
    kvStore.setParsed<WorktreeLeaseRecord>('builtin:worktree', LEASES_KV_NAMESPACE, 'tok-working-hybrid', { phase: 'running', nodeId: 'local', path: hybPath, worktreeId: `local:${hybPath}`, info: { nodeId: 'local', conversationId: 77, executionId: 'ext_h77', effectiveCwd: hybPath }, createdAt: 11 })
    kvStore.setParsed<WorktreeLeaseRecord>('builtin:worktree', LEASES_KV_NAMESPACE, 'tok-orphan-ext-pending', { phase: 'pending', nodeId: 'local', path: shutdownRec.path, worktreeId: shutdownRec.id, info: { nodeId: 'local', executionId: 'ext_orphan_p' }, createdAt: 12 })

    await assertHelmxReject(() => restarted.isolation.cleanup({ worktreeId: shutdownRec.id }), 'worktree_execution_unknown', (e) => assert.equal(e.status, 409))
    assert.equal(await restarted.isolation.reconcileStoppedNativeLeases(), 2)
    assert.deepEqual(Object.keys(leasesOf(kvStore)).sort(), ['tok-active-ext', 'tok-working-hybrid'])
    await cleanupRemoved(restarted.isolation, shutdownRec.id)

    const liveStore = new WorktreeStore({ kv: createMemoryWorktreeKv(kvStore), redact: (t) => t, host: { getConversation: () => ({ status: 'idle' }), listActiveSpawnExecutions: () => [] } })
    const liveTok = await liveStore.openPendingLease({ nodeId: 'local', path: livePath, worktreeId: `local:${livePath}` })
    liveStore.updateLease(liveTok, { nodeId: 'local', executionId: 'ext_in_process_live', effectiveCwd: livePath })
    assert.equal(await liveStore.reconcileStoppedNativeLeases(), 2)
    assert.ok(leasesOf(kvStore)[liveTok])
    await liveStore.settleLease(liveTok, true, false)
  })

  it('复用遗留租约时落盘失败，保留原登记且不泄漏当前进程占用', async () => {
    const kv = createMemoryWorktreeKv()
    const store = new WorktreeStore({ kv, redact: text => text })
    const target = { nodeId: 'local', worktreeId: 'local:/repo', path: '/repo' }
    const info = { conversationId: 17, executionId: 'ext_prior' }
    const original = { ...target, phase: 'pending', createdAt: 5, info } as const
    kv.leases.set('prior', original)
    const flush = kv.leases.flush.bind(kv.leases)
    kv.leases.flush = async () => { throw new Error('disk full') }
    await assert.rejects(store.acquireReattachLease(target, { ...info, effectiveCwd: target.path }), /disk full/)
    assert.deepEqual(kv.leases.get('prior'), original)
    kv.leases.flush = flush
    assert.equal(await store.reconcileStoppedNativeLeases(), 1)
    assert.equal(kv.leases.get('prior'), undefined)
  })

  it('无 conversationId acquire_worktree、父会话裁剪与 HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID', async () => {
    const dir = join(rootDir, 'ext-acq-ctx')
    const repoDir = gitTemplate.cloneTo(join(dir, 'repo'))
    const kvStore = new MemoryKvStore()
    const { host, close } = await openWorkflowPluginHost({ repoDir, dataDir: join(dir, 'data'), docs: kvStore, plugins: 'worktree-only' })
    const caller = { surface: 'plugin' as const, callerPluginId: 'builtin:swarm' }
    const mcp = createExternalMcpActionToolResolver([], false)
    try {
      const cap = host.consumeCapability<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID).find((p) => p.pluginId === WORKTREE_PLUGIN_ID)!.impl
      assert.deepEqual(await cap.buildContext({ conversation: makeConversationSummary({ id: 1, cwd: repoDir, nodeId: 'local' }), nodeId: 'local', cwd: repoDir, isTopLevel: true, readOnly: false, mcp }), [])

      const acquire = (worker: string, binding: { executionId?: string; conversationId?: number } = {}) =>
        host.invokeAction('builtin:worktree', 'acquire_worktree', {
          parentConversationId: 1, ...binding, hold: { holdId: `g:${worker}`, label: `ext ${worker}` },
        }, {}, caller) as Promise<{ worktreeId: string; path: string; branch: string; nodeId: string }>
      const acqExec = await acquire('w1', { executionId: 'ext_swarm_worker_1' })
      const acqHold = await acquire('w2')
      const acqConv = await acquire('w3', { conversationId: 88 })
      assert.ok(rawRecords(kvStore).find((r) => r.id === acqExec.worktreeId)!.conversationId === undefined && existsSync(acqExec.path))
      assert.equal(rawRecords(kvStore).find((r) => r.id === acqHold.worktreeId)!.conversationId, undefined)
      await assertHelmxReject(() => host.invokeAction('builtin:worktree', 'cleanup_worktree', { worktreeId: acqExec.worktreeId, force: true }), 'worktree_in_use')

      for (const [action, extra] of [['cleanup_worktree', {}], ['cleanup_held_worktree', { holdId: 'g:w1' }]] as const) {
        await assertHelmxReject(() => host.invokeAction('builtin:worktree', action,
          { worktreeId: acqHold.worktreeId, force: true, ...extra }, {}, caller), 'worktree_in_use')
        assert.ok(existsSync(acqHold.path))
      }

      // A previous binding must not advertise an isolated checkout after leaving it.
      const byLoc = await cap.buildContext({ conversation: makeConversationSummary({ id: 77, cwd: acqHold.path, nodeId: acqHold.nodeId }), nodeId: acqHold.nodeId, cwd: acqHold.path, isTopLevel: false, readOnly: false, mcp })
      assert.ok(byLoc.length === 1 && byLoc[0]!.id === 'worktree.context' && byLoc[0]!.scope === 'session_open' && byLoc[0]!.priority === 60 && byLoc[0]!.text.includes(acqHold.worktreeId) && byLoc[0]!.text.includes(acqHold.branch))
      for (const f of ['update_memory', 'run_action', 'load_skill', 'ask_user', 'plan_save', 'plan_propose', '<available_actions>']) assert.equal(byLoc[0]!.text.includes(f), false)

      const byConv = await cap.buildContext({ conversation: makeConversationSummary({ id: 88, cwd: repoDir, nodeId: 'local' }), nodeId: 'local', cwd: repoDir, isTopLevel: false, readOnly: false, mcp })
      assert.deepEqual(byConv, [])
      const current = await cap.buildContext({ conversation: makeConversationSummary({ id: 88, cwd: acqConv.path }), nodeId: 'local', cwd: acqConv.path, isTopLevel: false, readOnly: false, mcp })
      assert.ok(current.length === 1 && current[0]!.text.includes(acqConv.worktreeId))

      for (const [worktreeId, holdId] of [[acqExec.worktreeId, 'g:w1'], [acqHold.worktreeId, 'g:w2'], [acqConv.worktreeId, 'g:w3']] as const) {
        assert.deepEqual(await host.invokeAction('builtin:worktree', 'release_worktree_hold', { worktreeId, holdId }, {}, caller), { released: true })
        const cIn = await cleanupFailClosedThenProceed((i) => host.invokeAction('builtin:worktree', 'cleanup_worktree', i), { worktreeId, deleteBranch: true })
        assert.equal(((await host.invokeAction('builtin:worktree', 'cleanup_worktree', cIn)) as { removed: boolean }).removed, true)
      }
      assert.deepEqual(await cap.buildContext({ conversation: makeConversationSummary({ id: 88, cwd: acqConv.path, nodeId: 'local' }), nodeId: 'local', cwd: acqConv.path, isTopLevel: false, readOnly: false, mcp }), [])

      // pruneConversation & reconcileDeletedConversations
      const store = new WorktreeStore({ kv: createMemoryWorktreeKv(kvStore), redact: (t) => t })
      store.recordExecutionBinding('ext_p10', 'local:/wt-10', 10)
      store.recordExecutionBinding('ext_p20', 'local:/wt-20', 20)
      store.pruneConversation(10)
      assert.equal(kvStore.getParsed('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE, executionBindingKvKey('ext_p10')), undefined)
      assert.ok(kvStore.getParsed('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE, executionBindingKvKey('ext_p20')))
      assert.ok((await store.reconcileDeletedConversations((id) => id === 1)) >= 1)
      assert.equal(kvStore.getParsed('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE, executionBindingKvKey('ext_p20')), undefined)
      assert.ok(kvStore.getParsed('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE, executionBindingKvKey('ext_swarm_worker_1')))
    } finally { await close() }
  })
})
