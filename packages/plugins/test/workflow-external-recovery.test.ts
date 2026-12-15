import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, describe, test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, type AgentExecutionInfo, type AgentSpawnRequest, type HelmxEventFrame, type PluginDefinition } from '@helmx/protocol'
import { worktreeExecutionMeta, type WorkflowRunSummary } from '../src/contracts.js'
import { createWorktreePlugin } from '../src/worktree.js'
import {
  createMemoryKvStore, inspectRunResumability, WorkflowService,
  type RunDetail, type RunHeader, type SubagentRunHeader, type WorkflowKvStore,
} from '../src/workflow/runs/index.js'
import { createGitTemplate, deferred, useTempDir, waitFor } from './helpers/plugin-test-env.js'
import { makeWorkflowServiceHost, openWorkflowRuntime, writeRunDetail } from './helpers/workflow-plugin-host-harness.js'
import { readPersistedHeader } from './helpers/workflow-recovery-harness.js'

const gitTemplate = createGitTemplate('helmx-wf-ext-rec-')
afterAll(() => gitTemplate.cleanup())

type SettledRecord = { summary: WorkflowRunSummary; info: { parentConversationId: number; agentType?: string; execution?: AgentExecutionInfo } }

function makeHost(dataDir: string, spawns: AgentSpawnRequest[], settled: SettledRecord[], onSpawn?: (req: AgentSpawnRequest) => Promise<unknown>) {
  return makeWorkflowServiceHost({
    cwd: dataDir,
    spawnAgent: async (req) => { spawns.push(req); return onSpawn ? onSpawn(req) : 'unexpected-spawn' },
    onBackgroundAgentSettled: async (summary, info) => { settled.push({ summary, info }) },
  })
}

function seedExternalRun(
  dataDir: string,
  kv: WorkflowKvStore<RunHeader>,
  opts: { runId: string; phase: 'running' | 'suspended'; prompt: string; executionId?: string; wtPath?: string; wtMeta?: { path: string; branch: string; id: string } },
) {
  const now = Date.now()
  const execution: AgentExecutionInfo | undefined = opts.executionId !== undefined
    ? { nodeId: 'local', executionId: opts.executionId, ...(opts.wtPath ? { effectiveCwd: opts.wtPath } : {}), ...(opts.wtMeta ? { meta: worktreeExecutionMeta({ worktree: opts.wtMeta }) } : {}) }
    : undefined
  const header: SubagentRunHeader = {
    id: opts.runId, kind: 'subagent', name: `ext-task-${opts.phase}`, conversationId: 1,
    status: 'running', phase: opts.phase, createdAt: now, updatedAt: now, notifyParentOnSettle: true, agentType: 'ext:runner',
    ...(execution ? { execution } : {}),
    nodes: [{
      id: 'subagent-0', kind: 'agent', label: `ext-task-${opts.phase}`, status: 'running', startedAt: now, agentType: 'ext:runner',
      ...(opts.executionId ? { nodeId: 'local', executionId: opts.executionId } : {}),
      ...(opts.wtPath ? { effectiveCwd: opts.wtPath } : {}), ...(opts.wtMeta ? { worktree: opts.wtMeta } : {}),
    }],
  }
  const detail: RunDetail = {
    id: opts.runId,
    subagentSpec: { agentId: `${opts.runId}:subagent-0`, requestId: `helmx:spawn:${opts.runId}`, prompt: opts.prompt, agentType: 'ext:runner', isolation: 'worktree' },
    ...(execution ? { subagentMeta: { agentType: 'ext:runner', execution } } : {}),
    nodes: header.nodes,
  }
  kv.set(opts.runId, header)
  writeRunDetail(dataDir, opts.runId, detail)
  return { header, detail }
}

describe('WorkflowService：外部运行时重启恢复非幂等边界', { concurrent: true }, () => {
  test('startup_in_place 遇到带 executionId 且无 conversationId 的中断外部子代理（running 与 suspended）：禁重跑、诚实失败可续接、经 outbox 通知父会话', async (t) => {
    const dataDir = useTempDir(t, 'helmx-wf-ext-startup-')
    const kv = createMemoryKvStore<RunHeader>()
    const wtPath = join(dataDir, 'wt-ext-1')
    const wtMeta = { path: wtPath, branch: 'helmx/spawn-ext00001', id: `local:${wtPath}` }
    seedExternalRun(dataDir, kv, { runId: 'wf_ext_crash_001', executionId: 'ext_exec_crash_1', phase: 'running', prompt: '修改磁盘文件（非幂等操作）', wtPath, wtMeta })
    seedExternalRun(dataDir, kv, { runId: 'wf_ext_susp_002', executionId: 'ext_exec_susp_2', phase: 'suspended', prompt: '修改磁盘文件（非幂等操作）', wtPath, wtMeta })

    const spawns: AgentSpawnRequest[] = []
    const settledCalls: SettledRecord[] = []
    const service = new WorkflowService({
      dataDir, kv, autoRecoverOnRestart: true,
      host: makeHost(dataDir, spawns, settledCalls, async (req) => {
        req.onResolved?.({ nodeId: 'local', executionId: req.resume ?? 'new-exec', effectiveCwd: wtPath, meta: worktreeExecutionMeta({ worktree: wtMeta }) })
        return 'EXT_RESUMED_OK'
      }),
    })
    t.onTestFinished(() => service.close().catch(() => {}))
    await service.init()

    assert.equal(spawns.length, 0)
    for (const [runId, executionId] of [['wf_ext_crash_001', 'ext_exec_crash_1'], ['wf_ext_susp_002', 'ext_exec_susp_2']] as const) {
      const s = service.getRun(runId)
      assert.deepEqual({ status: s.status, errorCode: s.errorCode, resumable: s.resumable, nonResumableCode: s.nonResumableCode }, {
        status: 'failed', errorCode: 'interrupted', resumable: true, nonResumableCode: undefined,
      })
      assert.ok(s.error?.includes(executionId))
      assert.equal(s.nodes?.[0]?.status, 'failed')
      assert.equal(s.nodes?.[0]?.executionId, executionId)
      assert.deepEqual(s.nodes?.[0]?.worktree, wtMeta)
      const h = kv.get(runId) as SubagentRunHeader
      assert.equal(h.phase, 'settled')
      assert.equal(h.execution?.executionId, executionId)
      assert.ok(h.notifiedAt !== undefined)
    }

    assert.equal(settledCalls.length, 2)
    assert.deepEqual(settledCalls.map((c) => c.info.execution?.executionId).sort(), ['ext_exec_crash_1', 'ext_exec_susp_2'])
    assert.ok(settledCalls.every((c) => c.info.parentConversationId === 1 && c.info.agentType === 'ext:runner'))

    const resumed = await service.run({ resumeFromRunId: 'wf_ext_crash_001', conversationId: 1 })
    await service.wait(resumed.id)
    assert.equal(spawns.length, 1)
    assert.deepEqual({ resume: spawns[0]!.resume, agentType: spawns[0]!.agentType, isolation: spawns[0]!.isolation }, {
      resume: 'ext_exec_crash_1', agentType: 'ext:runner', isolation: 'worktree',
    })
    assert.notEqual(spawns[0]!.prompt, '修改磁盘文件（非幂等操作）')
    assert.equal(service.getRun(resumed.id).status, 'completed')
  })

  test('startup_in_place 遇到尚未落盘 executionId 的外部运行时（agentType 含 ":"）：禁重跑、收口为 missing_execution_handle 且不可续接', async (t) => {
    const dataDir = useTempDir(t, 'helmx-wf-ext-preresolve-')
    const kv = createMemoryKvStore<RunHeader>()
    const runId = 'wf_ext_preresolve_01'
    const { header, detail } = seedExternalRun(dataDir, kv, { runId, phase: 'running', prompt: '尚未拿到 executionId 即崩溃' })

    const verdict = inspectRunResumability(header, detail, {}, { mode: 'startup_in_place' })
    assert.equal(verdict.resumable, false)
    assert.equal(verdict.code, 'missing_execution_handle')

    const spawns: AgentSpawnRequest[] = []
    const settledCalls: SettledRecord[] = []
    const service = new WorkflowService({ dataDir, kv, autoRecoverOnRestart: true, host: makeHost(dataDir, spawns, settledCalls) })
    t.onTestFinished(() => service.close().catch(() => {}))
    await service.init()

    assert.equal(spawns.length, 0)
    const s = service.getRun(runId)
    assert.deepEqual({ status: s.status, errorCode: s.errorCode, resumable: s.resumable, nonResumableCode: s.nonResumableCode }, {
      status: 'failed', errorCode: 'missing_execution_handle', resumable: false, nonResumableCode: 'missing_execution_handle',
    })
    assert.equal(settledCalls.length, 1)
  })

  test('端到端集成（KernelRuntime + builtin:workflow + builtin:worktree）：重启后不重跑外部任务、对账释放孤儿租约、显式 resume 在原 worktree 完成并可清理', async (t) => {
    const root = useTempDir(t, 'helmx-wf-ext-e2e-')
    const repoDir = gitTemplate.cloneTo(join(root, 'repo'))
    const dataDir = join(root, 'data')
    mkdirSync(dataDir, { recursive: true })

    const execId = 'ext_e2e_01'
    const enteredFirstTurn = deferred<void>()
    const makeExtPlugin = (handler: (req: AgentSpawnRequest) => Promise<{ action: 'handled'; result: string }>): PluginDefinition => ({
      id: 'test:ext-e2e-runtime', name: 'External E2E Runtime',
      definePlugin(ctx) { ctx.hook.onAgentSpawn(handler, { priority: 100 }) },
    })

    const r1 = await openWorkflowRuntime({
      t, dataDir, cwd: repoDir, autoResume: false, autoStart: true,
      extraPlugins: [createWorktreePlugin(), makeExtPlugin(async (req) => {
        const effectiveCwd = req.cwd ?? repoDir
        req.onResolved?.({ nodeId: req.nodeId ?? 'local', executionId: execId, effectiveCwd })
        writeFileSync(join(effectiveCwd, 'partial-work.txt'), 'written-before-restart\n', 'utf8')
        enteredFirstTurn.resolve()
        await new Promise<void>((_, reject) => {
          const fail = () => reject(new HelmxError('aborted', 'ext process aborted on shutdown', 409))
          if (req.signal?.aborted) fail(); else req.signal?.addEventListener('abort', fail, { once: true })
        })
        return { action: 'handled', result: 'unreachable' }
      })],
    })

    const started = (await r1.kernel.plugins.executeTool('subagent', { prompt: '创建 partial-work.txt（不可静默重跑）', isolation: 'worktree' }, { conversationId: 1, callId: 'call-ext-e2e-1' })) as {
      structuredOutput: { ok: boolean; runId: string; execution?: { executionId?: string; worktree?: { id?: string; path: string; branch: string } } }
    }
    assert.equal(started.structuredOutput.ok, true)
    const { runId } = started.structuredOutput
    const origWt = started.structuredOutput.execution?.worktree
    assert.equal(started.structuredOutput.execution?.executionId, execId)
    assert.ok(origWt && origWt.path !== repoDir && existsSync(origWt.path))

    await enteredFirstTurn.promise
    await r1.close()
    assert.equal(readFileSync(join(origWt.path, 'partial-work.txt'), 'utf8'), 'written-before-restart\n')

    const seenSpawns: AgentSpawnRequest[] = []
    const r2 = await openWorkflowRuntime({
      t, dataDir, cwd: repoDir, autoResume: false, autoStart: false,
      extraPlugins: [createWorktreePlugin(), makeExtPlugin(async (req) => {
        seenSpawns.push(req)
        const effectiveCwd = req.cwd ?? repoDir
        req.onResolved?.({ nodeId: 'local', executionId: req.resume ?? execId, effectiveCwd })
        writeFileSync(join(effectiveCwd, 'partial-work.txt'), `${readFileSync(join(effectiveCwd, 'partial-work.txt'), 'utf8')}resumed-ok\n`, 'utf8')
        return { action: 'handled', result: 'EXT_E2E_RESUMED_DONE' }
      })],
    })
    r2.faux.setResponses([fauxAssistantMessage('主会话已收到外部任务中断汇报'), fauxAssistantMessage('主会话已收到外部任务续接完成汇报')])
    const parentReports: string[] = []
    r2.kernel.events.subscribe((frame: HelmxEventFrame) => {
      const ev = frame.event as { type?: string; conversationId?: number; entry?: { kind?: string; data?: { meta?: { kind?: string } } } }
      if (ev.type === 'conversation.entry' && ev.conversationId === 1 && ev.entry?.kind === 'helmx.input') parentReports.push(String(ev.entry.data?.meta?.kind ?? ''))
    })
    await r2.kernel.start()

    const inspectRun = async (id: string) => ((await r2.kernel.plugins.invokeAction('builtin:workflow', 'inspect', { runId: id })) as { run: WorkflowRunSummary }).run
    assert.equal(seenSpawns.length, 0)
    const h = readPersistedHeader(r2.kernel, runId)
    assert.deepEqual({ status: h.status, phase: h.phase, errorCode: h.errorCode, resumable: h.resumable }, {
      status: 'failed', phase: 'settled', errorCode: 'interrupted', resumable: true,
    })
    const inspected = await inspectRun(runId)
    assert.equal(inspected.nodes?.[0]?.executionId, execId)
    assert.equal(inspected.nodes?.[0]?.worktree?.path, origWt.path)

    const { worktrees } = (await r2.kernel.plugins.invokeAction('builtin:worktree', 'list_worktrees', {})) as { worktrees: Array<{ id: string; path: string }> }
    assert.equal(worktrees.length, 1)
    assert.equal(worktrees[0]!.path, origWt.path)

    await r2.kernel.documentStore.flush()
    await r2.kernel.kvStore.flush()
    const leaseDb = new DatabaseSync(join(dataDir, 'state.sqlite'), { readOnly: true })
    try {
      assert.deepEqual(leaseDb.prepare("SELECT key FROM helmx_plugin_kv WHERE plugin_id = 'builtin:worktree' AND namespace = 'leases'").all(), [])
    } finally { leaseDb.close() }
    await waitFor(() => parentReports.includes('subagent_report'), { timeoutMs: 10_000 })

    const { run: resumedRun } = (await r2.kernel.plugins.invokeAction('builtin:workflow', 'run', { resumeFromRunId: runId, conversationId: 1 })) as { run: WorkflowRunSummary }
    await waitFor(async () => (await inspectRun(resumedRun.id)).status === 'completed', { timeoutMs: 15_000 })
    assert.equal(seenSpawns.length, 1)
    assert.deepEqual({ resume: seenSpawns[0]!.resume, cwd: seenSpawns[0]!.cwd, isolation: seenSpawns[0]!.isolation }, {
      resume: execId, cwd: origWt.path, isolation: undefined,
    })
    const resumedInspected = await inspectRun(resumedRun.id)
    assert.equal(resumedInspected.result, 'EXT_E2E_RESUMED_DONE')
    assert.equal(resumedInspected.nodes?.[0]?.worktree?.path, origWt.path)
    assert.equal(resumedInspected.nodes?.[0]?.worktree?.branch, origWt.branch)
    assert.equal(readFileSync(join(origWt.path, 'partial-work.txt'), 'utf8'), 'written-before-restart\nresumed-ok\n')

    try {
      const cleaned = (await r2.kernel.plugins.invokeAction('builtin:worktree', 'cleanup_worktree', { worktreeId: origWt.id, force: true, deleteBranch: true })) as { removed: boolean; branchDeleted: boolean }
      assert.deepEqual([cleaned.removed, cleaned.branchDeleted], [true, true])
    } catch (err) {
      assert.ok(err instanceof HelmxError && (err.code === 'worktree_process_check_failed' || err.code === 'worktree_usage_unverifiable'), String(err))
    }
  })
})
