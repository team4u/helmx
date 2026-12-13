/**
 * 通用外部运行时（`executionId`）与 `builtin:worktree` 隔离对齐测试：
 * - `makeOnResolved` 持久化 `(executionId -> worktreeId)` 绑定；
 * - `aroundSpawn` 在 `resume` 时按 `executionId` 命中既有受管工作树并走 `resumeWithWorktree`
 *   （强制 `nodeId`/`cwd` 不可变、续跑期挂载活跃租约阻断并发 `cleanup_worktree`、清除 `isolation`、
 *   向 `onResolved` 回填 `meta['builtin:worktree']`）；
 * - `reconcileStoppedNativeLeases` 在重启后安全回收非活跃孤儿外部租约，同时保护活跃执行与进程内 `liveLeaseTokens`；
 * - `acquire_worktree` 支持省略 `conversationId`（可选传 `executionId`）以兼容无原生子会话的外部协作成员；
 * - 父会话删除与启动对账同步裁剪 `(executionId -> worktreeId)` 绑定。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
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
import {
  createGitTemplate,
  createMemoryWorktreeKv,
  makeConversationSummary,
  MemoryKvStore,
  type GitTemplate,
} from './helpers/plugin-test-env.js'
import {
  assertHelmxReject,
  cleanupFailClosedThenProceed,
  fastInspectPathUsage,
  leaseCount,
  leasesOf,
  openWorkflowPluginHost,
  rawRecords,
} from './helpers/native-worktree-harness.js'

let rootDir: string
let gitTemplate: GitTemplate

beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'helmx-worktree-ext-exec-'))
  gitTemplate = createGitTemplate('helmx-wt-ext-tpl-')
})

afterAll(() => {
  gitTemplate.cleanup()
  rmSync(rootDir, { recursive: true, force: true })
})

function makeExternalIsolation(opts: {
  repoDir: string
  kvStore?: MemoryKvStore
  activeExecutions?: () => AgentExecutionInfo[]
  isClosing?: () => boolean
  workingConversations?: ReadonlySet<number>
}) {
  const kvStore = opts.kvStore ?? new MemoryKvStore()
  const inspectPathUsage = fastInspectPathUsage()
  const isolation = new WorktreeIsolation({
    host: {
      resolveSpawnTarget: async (input) => ({
        nodeId: input.requestNodeId ?? 'local',
        sourceCwd: input.requestCwd ?? opts.repoDir,
        parentCwd: opts.repoDir,
      }),
      execEnv: async (req) => {
        const env = new NodeExecutionEnv({ cwd: req.cwd ?? opts.repoDir })
        let output = ''
        const res = await env.exec(
          req.command as string | readonly string[],
          {
            ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
            ...(req.timeoutMs !== undefined ? { timeout: req.timeoutMs / 1000 } : {}),
            onOutput: (chunk: string) => {
              output += chunk
            },
          },
          BACKGROUND_CONTEXT,
        )
        if (!res.ok) {
          return { ok: false, exitCode: null, output, timedOut: res.error.code === 'timeout' }
        }
        return { ok: res.value.exitCode === 0, exitCode: res.value.exitCode, output, timedOut: false }
      },
      executionEnv: (_nodeId, cwd) => new NodeExecutionEnv({ cwd }),
      inspectNodePathUsage: (input) => inspectPathUsage(input.nodeId, input.path, input.signal),
      listActiveSpawnExecutions: () => opts.activeExecutions?.() ?? [],
      redact: (text) => text,
      getConversation: (id) => ({
        cwd: opts.repoDir,
        nodeId: 'local',
        status: opts.workingConversations?.has(id) ? 'working' : 'idle',
      }),
      isNodeOnline: () => true,
      getProfile: async () => undefined,
      updateConversation: async () => {
        throw new HelmxError('unsupported', 'test harness does not switch conversation cwd', 501)
      },
      get isClosing() {
        return opts.isClosing?.() ?? false
      },
    },
    kv: createMemoryWorktreeKv(kvStore),
  })
  return { isolation, kvStore }
}

/**
 * 成功路径清理按平台事实断言：非 Linux 节点不支持进程占用扫描，必须先显式 fail-closed
 * （501 worktree_usage_unverifiable），再以 `allowUnverifiedUsage: true` 放行并校验真实移除结果。
 */
async function cleanupRemoved(isolation: WorktreeIsolation, worktreeId: string): Promise<void> {
  type CleanupArgs = Parameters<WorktreeIsolation['cleanup']>[0]
  const input = await cleanupFailClosedThenProceed(
    (inp) => isolation.cleanup(inp as CleanupArgs),
    { worktreeId, deleteBranch: true },
  )
  const cleaned = await isolation.cleanup(input as CleanupArgs)
  assert.equal(cleaned.removed, true)
}

describe('WorktreeIsolation：外部运行时 executionId 绑定、续接与租约对账', { concurrent: true }, () => {
  it('spawnWithWorktree 持久化 (executionId -> worktreeId)，resume 按 executionId 续接复用原树、加租约并回填 meta["builtin:worktree"]', async () => {
    const dir = join(rootDir, 'ext-spawn-resume')
    const repoDir = gitTemplate.cloneTo(join(dir, 'repo'))
    const { isolation, kvStore } = makeExternalIsolation({ repoDir })

    // 1) 首次外部派生（无 conversationId，仅有 executionId）
    let firstResolved: AgentExecutionInfo | undefined
    let firstFinalReq: AgentSpawnRequest | undefined
    const firstResult = await isolation.aroundSpawn(
      {
        parentConversationId: 1,
        prompt: '在隔离工作树修改文件',
        agentType: 'ext:runner',
        isolation: 'worktree',
        onResolved: (info) => {
          firstResolved = info
        },
      },
      async (final) => {
        firstFinalReq = final
        assert.equal(final.isolation, undefined, 'worktree 兑现后应清除 isolation')
        assert.ok(final.cwd && final.cwd !== repoDir)
        final.onResolved?.({
          executionId: 'ext_exec_001',
          nodeId: 'local',
          effectiveCwd: final.cwd,
        })
        writeFileSync(join(final.cwd!, 'from-ext.txt'), 'turn-1\n', 'utf8')
        return 'ext-turn-1-ok'
      },
    )

    assert.equal(firstResult, 'ext-turn-1-ok')
    assert.ok(firstResolved)
    const firstWt = extractWorktreeExecutionMeta(firstResolved).worktree
    assert.ok(firstWt && firstWt.path === firstFinalReq?.cwd && firstWt.branch.startsWith('helmx/spawn-'))
    assert.equal(leaseCount(kvStore), 0, '首轮完成后租约必须释放')

    // 验证持久化绑定：缓存失效后仍能通过 executionId 查回原 worktree 记录
    isolation.invalidateCache()
    const boundRecord = isolation.getForExecution('ext_exec_001')
    assert.ok(boundRecord)
    assert.equal(boundRecord.id, firstWt.id)
    assert.equal(boundRecord.path, firstWt.path)
    assert.equal(boundRecord.conversationId, undefined)

    const storedBinding = kvStore.getParsed<WorktreeAgentBinding>(
      'builtin:worktree',
      AGENT_BINDINGS_KV_NAMESPACE,
      executionBindingKvKey('ext_exec_001'),
    )
    assert.deepEqual(storedBinding, {
      executionId: 'ext_exec_001',
      worktreeId: boundRecord.id,
      parentConversationId: 1,
    })

    // 2) 续接（按 executionId 命中）：续跑期间挂载活跃租约阻断并发 cleanup，清除 isolation，回填 meta['builtin:worktree']
    const enteredResumeNext = deferred<void>()
    const releaseResumeNext = deferred<void>()
    let resumeFinalReq: AgentSpawnRequest | undefined
    let resumeResolved: AgentExecutionInfo | undefined

    const resumePromise = isolation.aroundSpawn(
      {
        parentConversationId: 1,
        prompt: '继续完成任务',
        agentType: 'ext:runner',
        resume: 'ext_exec_001',
        isolation: 'worktree',
        onResolved: (info) => {
          resumeResolved = info
        },
      },
      async (final) => {
        resumeFinalReq = final
        final.onResolved?.({
          executionId: 'ext_exec_001',
          effectiveCwd: final.cwd,
        })
        enteredResumeNext.resolve()
        await releaseResumeNext.promise
        return 'ext-turn-2-ok'
      },
    )

    await enteredResumeNext.promise
    assert.equal(leaseCount(kvStore), 1, '外部 executionId 续跑期必须持有活跃租约')
    await assert.rejects(
      () => isolation.cleanup({ worktreeId: boundRecord.id, force: true }),
      (err: unknown) => err instanceof HelmxError && (err.code === 'worktree_in_use' || err.code === 'worktree_execution_unknown'),
    )

    releaseResumeNext.resolve()
    assert.equal(await resumePromise, 'ext-turn-2-ok')
    assert.equal(resumeFinalReq?.cwd, boundRecord.path, '续接必须传入原 worktree 路径')
    assert.equal(resumeFinalReq?.isolation, undefined, '续接必须清除 isolation')
    assert.equal(resumeResolved?.nodeId, 'local')
    assert.equal(resumeResolved?.executionId, 'ext_exec_001')
    const resumedWt = extractWorktreeExecutionMeta(resumeResolved!).worktree
    assert.deepEqual(resumedWt, firstWt, '续接 onResolved 必须保留完整 meta["builtin:worktree"] 元数据')
    assert.equal(leaseCount(kvStore), 0, '续接完成后租约必须释放')
    assert.equal(isolation.allocator.list().length, 1, '绝不重复分配第二个 worktree')
  })

  it('外部 executionId 续接强校验：改写 cwd 报 409 resume_cwd_conflict，传 nodeId 报 400 validation_error，目录缺失或已清理报 409 worktree_missing', async () => {
    const dir = join(rootDir, 'ext-resume-guards')
    const repoDir = gitTemplate.cloneTo(join(dir, 'repo'))
    const { isolation, kvStore } = makeExternalIsolation({ repoDir })

    let wtPath = ''
    await isolation.aroundSpawn(
      { parentConversationId: 1, prompt: '首轮', agentType: 'ext:runner', isolation: 'worktree' },
      async (final) => {
        wtPath = final.cwd!
        final.onResolved?.({ executionId: 'ext_guard_01', nodeId: 'local', effectiveCwd: wtPath })
        return 'ok'
      },
    )
    const record = isolation.getForExecution('ext_guard_01')!

    let nextCalls = 0
    // 1) 冲突 cwd -> 409 resume_cwd_conflict
    await assertHelmxReject(
      () =>
        isolation.aroundSpawn(
          { parentConversationId: 1, prompt: '改 cwd', resume: 'ext_guard_01', cwd: repoDir },
          async () => {
            nextCalls += 1
            return 'unreachable'
          },
        ),
      'resume_cwd_conflict',
      (err) => assert.equal(err.status, 409),
    )

    // 2) 传入 nodeId -> 400 validation_error
    await assertHelmxReject(
      () =>
        isolation.aroundSpawn(
          { parentConversationId: 1, prompt: '切节点', resume: 'ext_guard_01', nodeId: 'gpu-1' },
          async () => {
            nextCalls += 1
            return 'unreachable'
          },
        ),
      'validation_error',
      (err) => {
        assert.equal(err.status, 400)
        assert.ok(err.message.includes('nodeId and resume are mutually exclusive'))
      },
    )
    assert.deepEqual([nextCalls, leaseCount(kvStore)], [0, 0])

    // 3) cleanup 后（记录置 removed）再次 resume -> 409 worktree_missing
    await cleanupRemoved(isolation, record.id)
    await assertHelmxReject(
      () =>
        isolation.aroundSpawn(
          { parentConversationId: 1, prompt: '已清理后继续', resume: 'ext_guard_01' },
          async () => {
            nextCalls += 1
            return 'unreachable'
          },
        ),
      'worktree_missing',
      (err) => assert.equal(err.status, 409),
    )
    assert.deepEqual([nextCalls, leaseCount(kvStore)], [0, 0])
  })

  it('正常失败释放租约避免死锁；重启遗留孤儿外部租约由 reconcileStoppedNativeLeases 回收，活跃执行与 liveLeaseTokens 受保护', async () => {
    const dir = join(rootDir, 'ext-reconcile')
    const repoDir = gitTemplate.cloneTo(join(dir, 'repo'))
    let closing = false
    let activeExecs: AgentExecutionInfo[] = []
    const workingConversations = new Set<number>([77])
    const { isolation, kvStore } = makeExternalIsolation({
      repoDir,
      activeExecutions: () => activeExecs,
      isClosing: () => closing,
      workingConversations,
    })

    // 1) 非关停期间 next 抛错（例如 gate_failed）：正常释放租约，保留记录与 executionId 绑定
    await assertHelmxReject(
      () =>
        isolation.aroundSpawn(
          { parentConversationId: 1, prompt: '门禁失败', agentType: 'ext:runner', isolation: 'worktree' },
          async (final) => {
            final.onResolved?.({ executionId: 'ext_gate_fail', nodeId: 'local', effectiveCwd: final.cwd })
            throw new HelmxError('gate_failed', 'tests failed', 502)
          },
        ),
      'gate_failed',
    )
    assert.equal(leaseCount(kvStore), 0, '非关停期 onResolved 后失败应释放租约，避免 cleanup 死锁')
    const gateFailRec = isolation.getForExecution('ext_gate_fail')
    assert.ok(gateFailRec)
    await cleanupRemoved(isolation, gateFailRec.id)

    // 2) 关停中断（isClosing=true）：租约持久保留在 KV 中；重启前 cleanup 报 409 worktree_execution_unknown
    closing = true
    await assertHelmxReject(
      () =>
        isolation.aroundSpawn(
          { parentConversationId: 1, prompt: '关停中断', agentType: 'ext:runner', isolation: 'worktree' },
          async (final) => {
            final.onResolved?.({ executionId: 'ext_shutdown_1', nodeId: 'local', effectiveCwd: final.cwd })
            throw new HelmxError('aborted', 'hub closing', 409)
          },
        ),
      'aborted',
    )
    closing = false
    const shutdownRec = isolation.getForExecution('ext_shutdown_1')!
    assert.equal(leaseCount(kvStore), 1)

    // 模拟 Hub 重启：构造全新 WorktreeIsolation 共享同一持久化 KV（liveLeaseTokens 为空）
    const restarted = makeExternalIsolation({
      repoDir,
      kvStore,
      activeExecutions: () => activeExecs,
      workingConversations,
    })

    // 追加 3 类对照租约：活跃外部执行、进程内 liveLeaseToken、仍在 working 的混合会话
    const activeExecPath = join(dir, 'wt-active-ext')
    const liveExecPath = join(dir, 'wt-live-ext')
    const workingHybridPath = join(dir, 'wt-working-hybrid')
    mkdirSync(activeExecPath, { recursive: true })
    mkdirSync(liveExecPath, { recursive: true })
    mkdirSync(workingHybridPath, { recursive: true })

    activeExecs = [{ nodeId: 'local', executionId: 'ext_still_active', effectiveCwd: activeExecPath }]
    kvStore.setParsed<WorktreeLeaseRecord>('builtin:worktree', LEASES_KV_NAMESPACE, 'tok-active-ext', {
      phase: 'running',
      nodeId: 'local',
      path: activeExecPath,
      worktreeId: `local:${activeExecPath}`,
      info: { nodeId: 'local', executionId: 'ext_still_active', effectiveCwd: activeExecPath },
      createdAt: 10,
    })
    kvStore.setParsed<WorktreeLeaseRecord>('builtin:worktree', LEASES_KV_NAMESPACE, 'tok-working-hybrid', {
      phase: 'running',
      nodeId: 'local',
      path: workingHybridPath,
      worktreeId: `local:${workingHybridPath}`,
      info: { nodeId: 'local', conversationId: 77, executionId: 'ext_hybrid_77', effectiveCwd: workingHybridPath },
      createdAt: 11,
    })
    kvStore.setParsed<WorktreeLeaseRecord>('builtin:worktree', LEASES_KV_NAMESPACE, 'tok-orphan-ext-pending', {
      phase: 'pending',
      nodeId: 'local',
      path: shutdownRec.path,
      worktreeId: shutdownRec.id,
      info: { nodeId: 'local', executionId: 'ext_orphan_pending' },
      createdAt: 12,
    })

    // 未对账前 cleanup 仍报 worktree_execution_unknown
    await assertHelmxReject(
      () => restarted.isolation.cleanup({ worktreeId: shutdownRec.id }),
      'worktree_execution_unknown',
      (err) => assert.equal(err.status, 409),
    )

    // 构造进程内 liveLeaseToken（通过单独 WorktreeStore 验证保护，再由 restarted.isolation 验证重启回收）
    const removedCount = await restarted.isolation.reconcileStoppedNativeLeases()
    assert.equal(removedCount, 2, '应精准回收重启遗留的 2 条孤儿外部租约（running + pending）')
    assert.deepEqual(Object.keys(leasesOf(kvStore)).sort(), ['tok-active-ext', 'tok-working-hybrid'])

    // 孤儿外部租约释放后 cleanup 不再被 worktree_execution_unknown 死锁
    await cleanupRemoved(restarted.isolation, shutdownRec.id)

    // 验证 liveLeaseTokens 保护进程内新建外部租约不被 reconcileStoppedNativeLeases 误删
    const liveStore = new WorktreeStore({
      kv: createMemoryWorktreeKv(kvStore),
      redact: (t) => t,
      host: { getConversation: () => ({ status: 'idle' }), listActiveSpawnExecutions: () => [] },
    })
    const liveToken = await liveStore.openPendingLease({
      nodeId: 'local',
      path: liveExecPath,
      worktreeId: `local:${liveExecPath}`,
    })
    liveStore.updateLease(liveToken, { nodeId: 'local', executionId: 'ext_in_process_live', effectiveCwd: liveExecPath })
    assert.equal(await liveStore.reconcileStoppedNativeLeases(), 2, '应清理旧非活跃租约但绝不删除 liveLeaseTokens 中的外部租约')
    assert.ok(leasesOf(kvStore)[liveToken], '进程内活跃外部租约必须受 liveLeaseTokens 保护')
    await liveStore.settleLease(liveToken, true, false)
  })

  it('acquire_worktree 支持无 conversationId（仅 hold 或附 executionId）且父会话删除同步裁剪 executionId 绑定', async () => {
    const dir = join(rootDir, 'ext-acquire-gc')
    const repoDir = gitTemplate.cloneTo(join(dir, 'repo'))
    const kvStore = new MemoryKvStore()
    const { host, close } = await openWorkflowPluginHost({
      repoDir,
      dataDir: join(dir, 'data'),
      docs: kvStore,
      plugins: 'worktree-only',
    })
    try {
      const caller = { surface: 'plugin' as const, callerPluginId: 'builtin:swarm' }
      // 1) 无 conversationId + 有 executionId
      const acquiredWithExec = (await host.invokeAction(
        'builtin:worktree',
        'acquire_worktree',
        {
          parentConversationId: 1,
          executionId: 'ext_swarm_worker_1',
          hold: { holdId: 'grp-ext:worker-1', label: 'external swarm worker-1' },
        },
        {},
        caller,
      )) as { worktreeId: string; path: string; branch: string; nodeId: string }

      const rec1 = rawRecords(kvStore).find((r) => r.id === acquiredWithExec.worktreeId)!
      assert.equal(rec1.conversationId, undefined, '外部成员 acquire_worktree 不应写入伪造 conversationId')
      assert.equal(rec1.hold?.holdId, 'grp-ext:worker-1')
      assert.ok(existsSync(acquiredWithExec.path))

      // hold 期间拒绝 force cleanup
      await assertHelmxReject(
        () => host.invokeAction('builtin:worktree', 'cleanup_worktree', { worktreeId: acquiredWithExec.worktreeId, force: true }),
        'worktree_in_use',
      )

      // 2) 无 conversationId 也无 executionId（纯 hold）
      const acquiredHoldOnly = (await host.invokeAction(
        'builtin:worktree',
        'acquire_worktree',
        {
          parentConversationId: 1,
          hold: { holdId: 'grp-ext:worker-2', label: 'external swarm worker-2' },
        },
        {},
        caller,
      )) as { worktreeId: string; path: string }
      const rec2 = rawRecords(kvStore).find((r) => r.id === acquiredHoldOnly.worktreeId)!
      assert.equal(rec2.conversationId, undefined)

      // 释放 hold 后正常清理
      for (const [worktreeId, holdId] of [
        [acquiredWithExec.worktreeId, 'grp-ext:worker-1'],
        [acquiredHoldOnly.worktreeId, 'grp-ext:worker-2'],
      ] as const) {
        assert.deepEqual(
          await host.invokeAction('builtin:worktree', 'release_worktree_hold', { worktreeId, holdId }, {}, caller),
          { released: true },
        )
        const cleanupInput = await cleanupFailClosedThenProceed(
          (inp) => host.invokeAction('builtin:worktree', 'cleanup_worktree', inp),
          { worktreeId, deleteBranch: true },
        )
        const res = (await host.invokeAction('builtin:worktree', 'cleanup_worktree', cleanupInput)) as { removed: boolean }
        assert.equal(res.removed, true)
      }

      // 3) 验证 pruneConversation 与 reconcileDeletedConversations 裁剪 executionId 绑定
      const store = new WorktreeStore({ kv: createMemoryWorktreeKv(kvStore), redact: (t) => t })
      store.recordExecutionBinding('ext_parent_10', 'local:/wt-10', 10)
      store.recordExecutionBinding('ext_parent_20', 'local:/wt-20', 20)
      store.pruneConversation(10)
      assert.equal(
        kvStore.getParsed('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE, executionBindingKvKey('ext_parent_10')),
        undefined,
      )
      assert.ok(kvStore.getParsed('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE, executionBindingKvKey('ext_parent_20')))

      const pruned = await store.reconcileDeletedConversations((id) => id === 1)
      assert.ok(pruned >= 1)
      assert.equal(
        kvStore.getParsed('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE, executionBindingKvKey('ext_parent_20')),
        undefined,
      )
      assert.ok(
        kvStore.getParsed('builtin:worktree', AGENT_BINDINGS_KV_NAMESPACE, executionBindingKvKey('ext_swarm_worker_1')),
        '保留存活父会话 1 的 executionId 绑定',
      )
    } finally {
      await close()
    }
  })

  it('HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID 按 conversationId 与 (nodeId, cwd) 返回 worktree.context，清理后返回空', async () => {
    const dir = join(rootDir, 'ext-ctx-worktree')
    const repoDir = gitTemplate.cloneTo(join(dir, 'repo'))
    const kvStore = new MemoryKvStore()
    const { host, close } = await openWorkflowPluginHost({
      repoDir,
      dataDir: join(dir, 'data'),
      docs: kvStore,
      plugins: 'worktree-only',
    })
    const caller = { surface: 'plugin' as const, callerPluginId: 'builtin:swarm' }
    const mcp = createExternalMcpActionToolResolver([], false)
    try {
      const providers = host.consumeCapability<ExternalAgentContextCapability>(
        HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
      )
      const wtProvider = providers.find((p) => p.pluginId === WORKTREE_PLUGIN_ID)
      assert.ok(wtProvider !== undefined, 'builtin:worktree must provide HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID')
      const cap = wtProvider.impl

      // No active worktree -> []
      assert.deepEqual(
        await cap.buildContext({
          conversation: makeConversationSummary({ id: 1, cwd: repoDir, nodeId: 'local' }),
          nodeId: 'local',
          cwd: repoDir,
          isTopLevel: true,
          readOnly: false,
          mcp,
        }),
        [],
      )

      // 1) Active worktree matched via (nodeId, cwd) when conversationId is absent on the record
      const acquiredByLoc = (await host.invokeAction(
        'builtin:worktree',
        'acquire_worktree',
        {
          parentConversationId: 1,
          hold: { holdId: 'ext-ctx:loc', label: 'external agent by location' },
        },
        {},
        caller,
      )) as { worktreeId: string; path: string; branch: string; nodeId: string }

      const byLocBlocks = await cap.buildContext({
        conversation: makeConversationSummary({ id: 77, cwd: acquiredByLoc.path, nodeId: acquiredByLoc.nodeId }),
        nodeId: acquiredByLoc.nodeId,
        cwd: acquiredByLoc.path,
        isTopLevel: false,
        readOnly: false,
        mcp,
      })
      assert.equal(byLocBlocks.length, 1)
      assert.equal(byLocBlocks[0]!.id, 'worktree.context')
      assert.equal(byLocBlocks[0]!.scope, 'session_open')
      assert.equal(byLocBlocks[0]!.priority, 60)
      assert.ok(byLocBlocks[0]!.text.includes('<worktree_context>'))
      assert.ok(byLocBlocks[0]!.text.includes(`- worktreeId: ${acquiredByLoc.worktreeId}`))
      assert.ok(byLocBlocks[0]!.text.includes(`- branch: ${acquiredByLoc.branch}`))
      for (const forbidden of ['update_memory', 'run_action', 'load_skill', 'ask_user', 'plan_save', 'plan_propose', '<available_actions>']) {
        assert.equal(byLocBlocks[0]!.text.includes(forbidden), false)
      }

      // 2) Active worktree matched via conversationId even when cwd differs
      const acquiredByConv = (await host.invokeAction(
        'builtin:worktree',
        'acquire_worktree',
        {
          parentConversationId: 1,
          conversationId: 88,
          hold: { holdId: 'ext-ctx:conv', label: 'external agent by conversationId' },
        },
        {},
        caller,
      )) as { worktreeId: string; path: string; branch: string; nodeId: string }

      const byConvBlocks = await cap.buildContext({
        conversation: makeConversationSummary({ id: 88, cwd: repoDir, nodeId: 'local' }),
        nodeId: 'local',
        cwd: repoDir,
        isTopLevel: false,
        readOnly: false,
        mcp,
      })
      assert.equal(byConvBlocks.length, 1)
      assert.equal(byConvBlocks[0]!.id, 'worktree.context')
      assert.ok(byConvBlocks[0]!.text.includes(`- worktreeId: ${acquiredByConv.worktreeId}`))

      // 3) After releasing holds and cleaning up -> []
      for (const [worktreeId, holdId] of [
        [acquiredByLoc.worktreeId, 'ext-ctx:loc'],
        [acquiredByConv.worktreeId, 'ext-ctx:conv'],
      ] as const) {
        await host.invokeAction('builtin:worktree', 'release_worktree_hold', { worktreeId, holdId }, {}, caller)
        const cleanupInput = await cleanupFailClosedThenProceed(
          (inp) => host.invokeAction('builtin:worktree', 'cleanup_worktree', inp),
          { worktreeId, deleteBranch: true },
        )
        await host.invokeAction('builtin:worktree', 'cleanup_worktree', cleanupInput)
      }
      assert.deepEqual(
        await cap.buildContext({
          conversation: makeConversationSummary({ id: 88, cwd: acquiredByConv.path, nodeId: 'local' }),
          nodeId: 'local',
          cwd: acquiredByConv.path,
          isTopLevel: false,
          readOnly: false,
          mcp,
        }),
        [],
      )
    } finally {
      await close()
    }
  })
})
