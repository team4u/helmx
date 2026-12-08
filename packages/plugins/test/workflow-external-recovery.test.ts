/**
 * 外部运行时（无原生 `conversationId`，仅有 `executionId` 或 `<namespace>:<kind>`）在
 * `builtin:workflow` 重启恢复（`startup_in_place`）下的非幂等边界与显式 `resume` 端到端测试：
 * - Hub 崩溃（`phase: 'running'`）或优雅关停（`phase: 'suspended'`）后重启，严禁静默重新调用
 *   `spawnAgent` 重跑原始 `prompt` 或分配第二个 worktree；
 * - 诚实收口为 `status: 'failed'`, `phase: 'settled'`, `errorCode: 'interrupted'`，保留原
 *   `executionId` 与原 `worktree` 现场，置 `resumable: true`（有 `executionId` 时），并经 outbox 通知父会话；
 * - 无 `executionId` 的外部运行时启动前崩溃收口为 `missing_execution_handle`（`resumable: false`）；
 * - 真实 `KernelRuntime` 集成闭环：重启后不重跑、不建第二棵树、孤儿外部租约被 `builtin:worktree`
 *   在 `reconcileAfter: [WORKFLOW_PLUGIN_ID]` 后自动对账释放、显式 `resumeFromRunId` 在原 worktree 续接成功。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, describe, test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { createEnvFabric } from '@helmx/envfabric'
import { KernelRuntime } from '@helmx/kernel'
import { createPlatform } from '@helmx/platform'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  HelmxError,
  type AgentExecutionInfo,
  type AgentSpawnRequest,
  type HelmxEventFrame,
} from '@helmx/protocol'
import {
  worktreeExecutionMeta,
  type WorkflowRunSummary,
} from '../src/contracts.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { createWorktreePlugin } from '../src/worktree.js'
import {
  createMemoryKvStore,
  inspectRunResumability,
  WorkflowService,
  type RunDetail,
  type RunHeader,
  type SubagentRunHeader,
  type WorkflowServiceHost,
} from '../src/workflow/runs/index.js'
import { readPersistedHeader } from './helpers/workflow-recovery-harness.js'
import {
  createGitTemplate,
  deferred,
  makeConversationSummary,
  makeFauxProvider,
  useTempDir,
  waitFor,
} from './helpers/plugin-test-env.js'

const gitTemplate = createGitTemplate('helmx-wf-ext-rec-')
afterAll(() => gitTemplate.cleanup())

function writeDetailFile(dataDir: string, detail: RunDetail): void {
  const dir = join(dataDir, 'runs')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${detail.id}.detail.json`), JSON.stringify(detail), 'utf8')
}

function makeWorkflowHost(opts: {
  dataDir: string
  spawns: AgentSpawnRequest[]
  settledCalls: Array<{
    summary: WorkflowRunSummary
    info: { parentConversationId: number; agentType?: string; execution?: AgentExecutionInfo }
  }>
  onSpawn?: (req: AgentSpawnRequest) => Promise<unknown>
}): WorkflowServiceHost {
  return {
    spawnAgent: async (req) => {
      opts.spawns.push(req)
      if (opts.onSpawn !== undefined) return opts.onSpawn(req)
      return 'unexpected-spawn'
    },
    abortConversationGuarded: async () => {},
    invokeAction: async () => ({}),
    listActions: () => [],
    getConversation: (id) =>
      makeConversationSummary({ id, cwd: opts.dataDir, model: 'faux/faux-1', createdAt: 1, updatedAt: 1 }),
    emitEvent: () => {},
    onBackgroundAgentSettled: async (summary, info) => {
      opts.settledCalls.push({ summary, info })
    },
  }
}

describe('WorkflowService：外部运行时重启恢复非幂等边界', { concurrent: true }, () => {
  test('startup_in_place 遇到带 executionId 且无 conversationId 的中断外部子代理（running 与 suspended）：禁重跑、诚实失败可续接、经 outbox 通知父会话', async (t) => {
    const dataDir = useTempDir(t, 'helmx-wf-ext-startup-')
    const kv = createMemoryKvStore<RunHeader>()
    const now = Date.now()
    const wtPath = join(dataDir, 'wt-ext-1')
    const wtMeta = { path: wtPath, branch: 'helmx/spawn-ext00001', id: `local:${wtPath}` }

    const seedExternalRun = (runId: string, executionId: string, phase: 'running' | 'suspended') => {
      const execution: AgentExecutionInfo = {
        nodeId: 'local',
        executionId,
        effectiveCwd: wtPath,
        meta: worktreeExecutionMeta({ worktree: wtMeta }),
      }
      const header: SubagentRunHeader = {
        id: runId,
        kind: 'subagent',
        name: `ext-task-${phase}`,
        conversationId: 1,
        status: 'running',
        phase,
        createdAt: now,
        updatedAt: now,
        notifyParentOnSettle: true,
        agentType: 'ext:runner',
        execution,
        nodes: [
          {
            id: 'subagent-0',
            kind: 'agent',
            label: `ext-task-${phase}`,
            status: 'running',
            startedAt: now,
            agentType: 'ext:runner',
            nodeId: 'local',
            executionId,
            effectiveCwd: wtPath,
            worktree: wtMeta,
          },
        ],
      }
      const detail: RunDetail = {
        id: runId,
        subagentSpec: {
          agentId: `${runId}:subagent-0`,
          requestId: `helmx:spawn:${runId}`,
          prompt: '修改磁盘文件（非幂等操作）',
          agentType: 'ext:runner',
          isolation: 'worktree',
        },
        subagentMeta: {
          agentType: 'ext:runner',
          execution,
        },
        nodes: header.nodes,
      }
      kv.set(runId, header)
      writeDetailFile(dataDir, detail)
    }

    seedExternalRun('wf_ext_crash_001', 'ext_exec_crash_1', 'running')
    seedExternalRun('wf_ext_susp_002', 'ext_exec_susp_2', 'suspended')

    const spawns: AgentSpawnRequest[] = []
    const settledCalls: Array<{
      summary: WorkflowRunSummary
      info: { parentConversationId: number; agentType?: string; execution?: AgentExecutionInfo }
    }> = []

    const service = new WorkflowService({
      dataDir,
      kv,
      autoRecoverOnRestart: true,
      host: makeWorkflowHost({
        dataDir,
        spawns,
        settledCalls,
        onSpawn: async (req) => {
          req.onResolved?.({
            nodeId: 'local',
            executionId: req.resume ?? 'new-exec',
            effectiveCwd: wtPath,
            meta: worktreeExecutionMeta({ worktree: wtMeta }),
          })
          return 'EXT_RESUMED_OK'
        },
      }),
    })

    try {
      await service.init()

      // 1) 启动恢复期间严禁静默调用 spawnAgent
      assert.equal(spawns.length, 0, '重启恢复不得对无 conversationId 的外部运行时静默重跑 spawnAgent')

      // 2) 两条运行（running 崩溃与 suspended 关停）均诚实收口为 failed + resumable=true + 保留原 executionId/worktree
      for (const [runId, executionId] of [
        ['wf_ext_crash_001', 'ext_exec_crash_1'],
        ['wf_ext_susp_002', 'ext_exec_susp_2'],
      ] as const) {
        const summary = service.getRun(runId)
        assert.equal(summary.status, 'failed')
        assert.equal(summary.errorCode, 'interrupted')
        assert.equal(summary.resumable, true, '保留 executionId 的外部运行必须支持显式 resumeFromRunId 续接')
        assert.equal(summary.nonResumableCode, undefined)
        assert.ok(summary.error?.includes(executionId), `诊断应携带 executionId (${summary.error})`)
        assert.equal(summary.nodes?.[0]?.status, 'failed')
        assert.equal(summary.nodes?.[0]?.executionId, executionId)
        assert.deepEqual(summary.nodes?.[0]?.worktree, wtMeta)

        const persistedHeader = kv.get(runId) as SubagentRunHeader
        assert.equal(persistedHeader.phase, 'settled')
        assert.equal(persistedHeader.execution?.executionId, executionId)
        assert.ok(persistedHeader.notifiedAt !== undefined, '必须已通过 outbox 通知父会话并盖章 notifiedAt')
      }

      // 3) outbox 通知携带原 agentType 与 execution
      assert.equal(settledCalls.length, 2)
      assert.deepEqual(
        settledCalls.map((c) => c.info.execution?.executionId).sort(),
        ['ext_exec_crash_1', 'ext_exec_susp_2'],
      )
      assert.ok(settledCalls.every((c) => c.info.parentConversationId === 1 && c.info.agentType === 'ext:runner'))

      // 4) 显式 resumeFromRunId 以原 executionId 发起续接（非原始 prompt）
      const resumed = await service.run({ resumeFromRunId: 'wf_ext_crash_001', conversationId: 1 })
      await service.wait(resumed.id)
      assert.equal(spawns.length, 1)
      assert.equal(spawns[0]!.resume, 'ext_exec_crash_1')
      assert.equal(spawns[0]!.agentType, 'ext:runner')
      assert.equal(spawns[0]!.isolation, 'worktree')
      assert.notEqual(spawns[0]!.prompt, '修改磁盘文件（非幂等操作）', '显式续接应发送续接提示而非重跑原始非幂等 prompt')
      assert.equal(service.getRun(resumed.id).status, 'completed')
    } finally {
      await service.close()
    }
  })

  test('startup_in_place 遇到尚未落盘 executionId 的外部运行时（agentType 含 ":"）：禁重跑、收口为 missing_execution_handle 且不可续接', async (t) => {
    const dataDir = useTempDir(t, 'helmx-wf-ext-preresolve-')
    const kv = createMemoryKvStore<RunHeader>()
    const now = Date.now()
    const runId = 'wf_ext_preresolve_01'

    const header: SubagentRunHeader = {
      id: runId,
      kind: 'subagent',
      name: 'ext-preresolve',
      conversationId: 1,
      status: 'running',
      phase: 'running',
      createdAt: now,
      updatedAt: now,
      notifyParentOnSettle: true,
      agentType: 'ext:runner',
      nodes: [{ id: 'subagent-0', kind: 'agent', label: 'ext-preresolve', status: 'running', startedAt: now, agentType: 'ext:runner' }],
    }
    const detail: RunDetail = {
      id: runId,
      subagentSpec: {
        agentId: `${runId}:subagent-0`,
        requestId: `helmx:spawn:${runId}`,
        prompt: '尚未拿到 executionId 即崩溃',
        agentType: 'ext:runner',
        isolation: 'worktree',
      },
      nodes: header.nodes,
    }
    kv.set(runId, header)
    writeDetailFile(dataDir, detail)

    const verdict = inspectRunResumability(header, detail, {}, { mode: 'startup_in_place' })
    assert.equal(verdict.resumable, false)
    assert.equal(verdict.code, 'missing_execution_handle')

    const spawns: AgentSpawnRequest[] = []
    const settledCalls: Array<{
      summary: WorkflowRunSummary
      info: { parentConversationId: number; agentType?: string; execution?: AgentExecutionInfo }
    }> = []
    const service = new WorkflowService({
      dataDir,
      kv,
      autoRecoverOnRestart: true,
      host: makeWorkflowHost({ dataDir, spawns, settledCalls }),
    })
    try {
      await service.init()
      assert.equal(spawns.length, 0)
      const summary = service.getRun(runId)
      assert.equal(summary.status, 'failed')
      assert.equal(summary.errorCode, 'missing_execution_handle')
      assert.equal(summary.resumable, false)
      assert.equal(summary.nonResumableCode, 'missing_execution_handle')
      assert.equal(settledCalls.length, 1)
    } finally {
      await service.close()
    }
  })

  test('端到端集成（KernelRuntime + builtin:workflow + builtin:worktree）：重启后不重跑外部任务、对账释放孤儿租约、显式 resume 在原 worktree 完成并可清理', async (t) => {
    const root = useTempDir(t, 'helmx-wf-ext-e2e-')
    const repoDir = gitTemplate.cloneTo(join(root, 'repo'))
    const dataDir = join(root, 'data')
    mkdirSync(dataDir, { recursive: true })

    const execId = 'ext_e2e_01'
    const enteredFirstTurn = deferred<void>()
    let k1: KernelRuntime | undefined
    let k2: KernelRuntime | undefined

    try {
      // 进程 1：启动外部子代理（isolation: 'worktree'），写文件到 worktree 后在回合中挂起并关闭内核
      const f1 = makeFauxProvider()
      k1 = await KernelRuntime.open({
        execution: createEnvFabric,
        platform: createPlatform,
        buildProvider: createPluginBuildProvider(),
        dataDir,
        cwd: repoDir,
        model: 'faux/faux-1',
        providers: [f1.provider],
        autoResume: false,
      })
      await k1.plugins.register(createWorkflowPlugin())
      await k1.plugins.register(createWorktreePlugin())
      await k1.plugins.register({
        id: 'test:ext-e2e-runtime',
        name: 'External E2E Runtime',
        definePlugin(ctx) {
          ctx.hook.onAgentSpawn(
            async (request) => {
              const effectiveCwd = request.cwd ?? repoDir
              request.onResolved?.({
                nodeId: request.nodeId ?? 'local',
                executionId: execId,
                effectiveCwd,
              })
              writeFileSync(join(effectiveCwd, 'partial-work.txt'), 'written-before-restart\n', 'utf8')
              enteredFirstTurn.resolve()
              await new Promise<void>((_, reject) => {
                if (request.signal?.aborted) {
                  reject(new HelmxError('aborted', 'ext process aborted on shutdown', 409))
                  return
                }
                request.signal?.addEventListener(
                  'abort',
                  () => reject(new HelmxError('aborted', 'ext process aborted on shutdown', 409)),
                  { once: true },
                )
              })
              return { action: 'handled', result: 'unreachable' }
            },
            { priority: 100 },
          )
        },
      })
      await k1.start()

      const started = (await k1.plugins.executeTool(
        'subagent',
        {
          prompt: '创建 partial-work.txt（不可静默重跑）',
          isolation: 'worktree',
        },
        { conversationId: 1, callId: 'call-ext-e2e-1' },
      )) as {
        structuredOutput: {
          ok: boolean
          runId: string
          execution?: { executionId?: string; worktree?: { id?: string; path: string; branch: string } }
        }
      }

      assert.equal(started.structuredOutput.ok, true)
      const runId = started.structuredOutput.runId
      const origWt = started.structuredOutput.execution?.worktree
      assert.equal(started.structuredOutput.execution?.executionId, execId)
      assert.ok(origWt && origWt.path !== repoDir && existsSync(origWt.path))

      await enteredFirstTurn.promise
      await k1.close()
      k1 = undefined

      // 验证重启前磁盘上仍存在关停保留的外部 worktree 租约与未提交改动
      assert.equal(readFileSync(join(origWt.path, 'partial-work.txt'), 'utf8'), 'written-before-restart\n')

      // 进程 2：重启内核，记录外部运行时收到的全部 spawn 请求
      const f2 = makeFauxProvider()
      f2.setResponses([
        fauxAssistantMessage('主会话已收到外部任务中断汇报'),
        fauxAssistantMessage('主会话已收到外部任务续接完成汇报'),
      ])
      const seenSpawnsAfterRestart: AgentSpawnRequest[] = []

      k2 = await KernelRuntime.open({
        execution: createEnvFabric,
        platform: createPlatform,
        buildProvider: createPluginBuildProvider(),
        dataDir,
        cwd: repoDir,
        model: 'faux/faux-1',
        providers: [f2.provider],
        autoResume: false,
      })
      const parentReports: string[] = []
      k2.events.subscribe((frame: HelmxEventFrame) => {
        const ev = frame.event as {
          type?: string
          conversationId?: number
          entry?: { kind?: string; data?: { meta?: { kind?: string } } }
        }
        if (ev.type === 'conversation.entry' && ev.conversationId === 1 && ev.entry?.kind === 'helmx.input') {
          parentReports.push(String(ev.entry.data?.meta?.kind ?? ''))
        }
      })

      await k2.plugins.register(createWorkflowPlugin())
      await k2.plugins.register(createWorktreePlugin())
      await k2.plugins.register({
        id: 'test:ext-e2e-runtime',
        name: 'External E2E Runtime',
        definePlugin(ctx) {
          ctx.hook.onAgentSpawn(
            async (request) => {
              seenSpawnsAfterRestart.push(request)
              const effectiveCwd = request.cwd ?? repoDir
              const info: AgentExecutionInfo = {
                nodeId: 'local',
                executionId: request.resume ?? execId,
                effectiveCwd,
              }
              request.onResolved?.(info)
              // 验证工作树现场完整保留
              const existingContent = readFileSync(join(effectiveCwd, 'partial-work.txt'), 'utf8')
              writeFileSync(join(effectiveCwd, 'partial-work.txt'), `${existingContent}resumed-ok\n`, 'utf8')
              return { action: 'handled', result: 'EXT_E2E_RESUMED_DONE' }
            },
            { priority: 100 },
          )
        },
      })
      await k2.start()

      // 1) 重启后外部运行时不得被静默重跑，原 run 诚实收口为 failed + resumable=true
      assert.equal(seenSpawnsAfterRestart.length, 0, '重启恢复不得静默调用外部运行时 onAgentSpawn')
      const settledHeader = readPersistedHeader(k2, runId)
      assert.equal(settledHeader.status, 'failed')
      assert.equal(settledHeader.phase, 'settled')
      assert.equal(settledHeader.errorCode, 'interrupted')
      assert.equal(settledHeader.resumable, true)

      const inspected = (
        (await k2.plugins.invokeAction('builtin:workflow', 'inspect', { runId })) as { run: WorkflowRunSummary }
      ).run
      assert.equal(inspected.nodes?.[0]?.executionId, execId)
      assert.equal(inspected.nodes?.[0]?.worktree?.path, origWt.path)

      // 2) 仅存在原始 1 棵 worktree，且孤儿外部租约已被 reconcileStoppedNativeLeases 自动清理
      const worktrees = (
        (await k2.plugins.invokeAction('builtin:worktree', 'list_worktrees', {})) as {
          worktrees: Array<{ id: string; path: string }>
        }
      ).worktrees
      assert.equal(worktrees.length, 1)
      assert.equal(worktrees[0]!.path, origWt.path)

      await k2.documentStore.flush()
      await k2.kvStore.flush()
      const leaseDb = new DatabaseSync(join(dataDir, 'state.sqlite'), { readOnly: true })
      try {
        const leaseRows = leaseDb
          .prepare("SELECT key FROM helmx_plugin_kv WHERE plugin_id = 'builtin:worktree' AND namespace = 'leases'")
          .all() as Array<{ key: string }>
        assert.deepEqual(leaseRows, [], '重启对账后孤儿外部租约必须已释放')
      } finally {
        leaseDb.close()
      }

      // 父会话收到重启中断通知
      await waitFor(() => parentReports.includes('subagent_report'), { timeoutMs: 10_000 })

      // 3) 显式 resumeFromRunId 在原 worktree 续接成功并回填 worktree 元数据
      const resumedRun = (
        (await k2.plugins.invokeAction('builtin:workflow', 'run', {
          resumeFromRunId: runId,
          conversationId: 1,
        })) as { run: WorkflowRunSummary }
      ).run

      await waitFor(async () => {
        const cur = (
          (await k2!.plugins.invokeAction('builtin:workflow', 'inspect', { runId: resumedRun.id })) as {
            run: WorkflowRunSummary
          }
        ).run
        return cur.status === 'completed'
      }, { timeoutMs: 15_000 })

      assert.equal(seenSpawnsAfterRestart.length, 1)
      assert.equal(seenSpawnsAfterRestart[0]!.resume, execId)
      assert.equal(seenSpawnsAfterRestart[0]!.cwd, origWt.path)
      assert.equal(seenSpawnsAfterRestart[0]!.isolation, undefined)

      const resumedInspected = (
        (await k2.plugins.invokeAction('builtin:workflow', 'inspect', { runId: resumedRun.id })) as {
          run: WorkflowRunSummary
        }
      ).run
      assert.equal(resumedInspected.result, 'EXT_E2E_RESUMED_DONE')
      assert.equal(resumedInspected.nodes?.[0]?.worktree?.path, origWt.path)
      assert.equal(resumedInspected.nodes?.[0]?.worktree?.branch, origWt.branch)
      assert.equal(
        readFileSync(join(origWt.path, 'partial-work.txt'), 'utf8'),
        'written-before-restart\nresumed-ok\n',
      )

      // 4) 续接完成后 cleanup_worktree 不再被 worktree_execution_unknown 阻塞
      try {
        const cleaned = (await k2.plugins.invokeAction('builtin:worktree', 'cleanup_worktree', {
          worktreeId: origWt.id,
          force: true,
          deleteBranch: true,
        })) as { removed: boolean; branchDeleted: boolean }
        assert.deepEqual([cleaned.removed, cleaned.branchDeleted], [true, true])
      } catch (err) {
        assert.ok(
          err instanceof HelmxError &&
            (err.code === 'worktree_process_check_failed' || err.code === 'worktree_usage_unverifiable'),
          `cleanup 绝不应报 worktree_execution_unknown，实得: ${err instanceof HelmxError ? err.code : String(err)}`,
        )
      }
    } finally {
      await k1?.close().catch(() => {})
      await k2?.close().catch(() => {})
    }
  })
})
