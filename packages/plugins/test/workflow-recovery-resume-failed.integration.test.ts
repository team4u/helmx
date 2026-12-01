/**
 * T5：单子代理续接与 resume_failed 批量恢复（动作 + 真 CLI `helmx workflows resume-failed`）及安全红线。
 *
 * - T5：5 个失败任务拉起 4 跳过 1、二次调用幂等 0 新拉起、`--current` 与 `--all` 边界、参数互斥校验、
 *   外部失败单子代理凭 executionId 发起 resume；
 * - 安全红线：crashRecoveries > 3 熔断（[crash_recovery_limit]）、HELMX_AUTO_RECOVER=0 逃生阀与配置类型校验。
 *
 * 与 `workflow-recovery-native-subagent`（T1）、`workflow-recovery-dsl-sync`（T2 / T3）同源于原
 * `workflow-seamless-recovery.integration.test.ts`；拆分后各文件独立调度并行，共享夹具见
 * `./helpers/workflow-recovery-harness.ts`。
 *
 * 两个用例保持顶层顺序执行（不包 describe、不设 concurrency）：安全红线用例会临时改写
 * `process.env.HELMX_AUTO_RECOVER`，而 T5 把 `process.env` 快照进 CLI 子进程环境，并发会互相串扰。
 */

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { HelmxError, type AgentSpawnRequest } from '@helmx/protocol'
import { KernelRuntime, startHub } from '@helmx/kernel'
import { registerClosableTempDir } from '@helmx/test-kit/node'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import {
  createMemoryKvStore,
  WorkflowService,
  type RunDetail,
  type RunHeader,
  type WorkflowKvStore,
  type WorkflowServiceHost,
} from '../src/workflow/runs/index.js'
import { openWorkflowHubRuntime, runCli } from './helpers/workflow-recovery-harness.js'
import { makeFauxProvider, useTempDir, waitFor } from './helpers/plugin-test-env.js'

test('T5: resume_failed 批量恢复（5 失败任务拉起 4 跳过 1、二次调用幂等 0 新拉起）与真 CLI helmx workflows resume-failed 端到端', { timeout: 60_000 }, async (t) => {
  const dataDir = useTempDir(t, 'helmx-t5-batch-')
  const externalResumes: AgentSpawnRequest[] = []
  const faux = makeFauxProvider()
  faux.setResponses(Array.from({ length: 20 }, (_, idx) => fauxAssistantMessage(`RESUMED_OK_${idx + 1}`)))

  const registerExtRuntime = async (kernel: KernelRuntime) => {
    await kernel.plugins.register({
      id: 'test:ext-runtime',
      name: 'External Runtime Stub',
      definePlugin(ctx) {
        ctx.hook.onAgentSpawn(async (req) => {
          if (req.agentType === 'ext:cli' || req.resume === 'pane-ext-4') {
            externalResumes.push(req)
            req.onResolved?.({ nodeId: 'local', executionId: 'pane-ext-4', effectiveCwd: dataDir })
            if (req.resume === undefined) {
              throw new HelmxError('subagent_failed', '首次外部执行模拟失败', 502)
            }
            return { action: 'handled', result: 'EXT_RESUMED_DONE' }
          }
          return { action: 'continue' }
        }, { priority: 100 })
      },
    })
  }

  let app = await openWorkflowHubRuntime(dataDir, faux)
  let hub: Awaited<ReturnType<typeof startHub>> | undefined
  try {
    await registerExtRuntime(app.kernel)

  const conv1 = 1
  const conv2 = (await app.kernel.conversations.createConversation({ title: 'second-conv' })).id
  const wfDir = join(dataDir, 'plugins', 'builtin%3Aworkflow', 'artifacts', String(conv1))
  mkdirSync(wfDir, { recursive: true })

  // 种子 5 条 conv1 下的 failed 任务（createdAt 严格递增 100..500）：
  // 1) 可恢复失败 DSL workflow #1
  // 2) 可恢复失败 DSL workflow #2
  // 3) 可恢复失败原生后台 subagent #3（先创建真实空闲子会话）
  // 4) 可恢复失败外部后台 subagent #4（executionId='pane-ext-4'）
  // 5) 不可恢复失败 DSL workflow #5（workflow_action_uncertain）
  const realChild = await app.kernel.conversations.createConversation({
    title: 'subagent-child',
    parentConversationId: conv1,
  })
  app.kernel.ownership.markOwnership(realChild.id, 'helmx')

  const seedFailedRecord = (convId: number, header: RunHeader, detail: RunDetail) => {
    const dir = join(dataDir, 'plugins', 'builtin%3Aworkflow', 'artifacts', String(convId))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `wf-${header.id}.detail.json`), JSON.stringify(detail), 'utf8')
    app.kernel.kvStore.put('builtin:workflow', 'runs', header.id, JSON.stringify(header))
  }

  for (const [idx, id, createdAt] of [
    [1, 'wf_fail_dsl_01', 100],
    [2, 'wf_fail_dsl_02', 200],
  ] as const) {
    const jPath = join(wfDir, `workflow-${id}.jsonl`)
    writeFileSync(jPath, '', 'utf8')
    seedFailedRecord(
      conv1,
      {
        id,
        name: `dsl-${idx}`,
        conversationId: conv1,
        status: 'failed',
        phase: 'settled',
        resumable: true,
        error: 'upstream rate limit',
        createdAt,
        updatedAt: createdAt,
        kind: 'workflow',
        notifyParentOnSettle: true,
        journalPath: jPath,
      },
      {
        id,
        script: `export const meta = { name: "dsl-${idx}", description: "d" }\nreturn await agent("step-${idx}")`,
      },
    )
  }

  seedFailedRecord(
    conv1,
    {
      id: 'wf_fail_sub_native_03',
      name: 'subagent:assistant',
      conversationId: conv1,
      status: 'failed',
      phase: 'settled',
      resumable: true,
      error: '[gate_failed] test failed',
      createdAt: 300,
      updatedAt: 300,
      kind: 'subagent',
      notifyParentOnSettle: true,
      agentType: 'assistant',
      execution: { nodeId: 'local', conversationId: realChild.id },
    },
    {
      id: 'wf_fail_sub_native_03',
      subagentMeta: { agentType: 'assistant', execution: { nodeId: 'local', conversationId: realChild.id } },
      subagentSpec: {
        agentId: 'wf_fail_sub_native_03:subagent-0',
        requestId: 'helmx:spawn:wf_fail_sub_native_03',
        prompt: '原任务指令',
        agentType: 'assistant',
      },
    },
  )

  seedFailedRecord(
    conv1,
    {
      id: 'wf_fail_sub_ext_04',
      name: 'subagent:ext:cli',
      conversationId: conv1,
      status: 'failed',
      phase: 'settled',
      resumable: true,
      error: '[subagent_failed] 首次外部执行模拟失败',
      createdAt: 400,
      updatedAt: 400,
      kind: 'subagent',
      notifyParentOnSettle: true,
      agentType: 'ext:cli',
      execution: { nodeId: 'local', executionId: 'pane-ext-4', effectiveCwd: dataDir },
    },
    {
      id: 'wf_fail_sub_ext_04',
      subagentMeta: { agentType: 'ext:cli', execution: { nodeId: 'local', executionId: 'pane-ext-4', effectiveCwd: dataDir } },
      subagentSpec: {
        agentId: 'wf_fail_sub_ext_04:subagent-0',
        requestId: 'helmx:spawn:wf_fail_sub_ext_04',
        prompt: '外部终端任务',
        agentType: 'ext:cli',
      },
    },
  )

  const uncertainJPath = join(wfDir, 'workflow-wf_fail_uncertain_05.jsonl')
  writeFileSync(
    uncertainJPath,
    `${JSON.stringify({ type: 'action_started', scopePath: 'root', scopeCallIndex: 0, index: 0, key: 'act', v: 1, seq: 0 })}\n`,
    'utf8',
  )
  seedFailedRecord(
    conv1,
    {
      id: 'wf_fail_uncertain_05',
      name: 'dsl-uncertain',
      conversationId: conv1,
      status: 'failed',
      phase: 'settled',
      resumable: false,
      error: 'workflow_action_uncertain: dangling action',
      createdAt: 500,
      updatedAt: 500,
      kind: 'workflow',
      notifyParentOnSettle: true,
      journalPath: uncertainJPath,
    },
    {
      id: 'wf_fail_uncertain_05',
      script: 'export const meta = { name: "u", description: "u" }\nreturn 1',
    },
  )

  // 在 conv2 再放 1 条可恢复失败 workflow 验证 --current 与 --all 边界
  const conv2JPath = join(dataDir, 'plugins', 'builtin%3Aworkflow', 'artifacts', String(conv2), 'workflow-wf_fail_conv2_06.jsonl')
  mkdirSync(join(dataDir, 'plugins', 'builtin%3Aworkflow', 'artifacts', String(conv2)), { recursive: true })
  writeFileSync(conv2JPath, '', 'utf8')
  seedFailedRecord(
    conv2,
    {
      id: 'wf_fail_conv2_06',
      name: 'dsl-conv2',
      conversationId: conv2,
      status: 'failed',
      phase: 'settled',
      resumable: true,
      error: 'network reset',
      createdAt: 600,
      updatedAt: 600,
      kind: 'workflow',
      notifyParentOnSettle: true,
      journalPath: conv2JPath,
    },
    {
      id: 'wf_fail_conv2_06',
      script: 'export const meta = { name: "dsl-conv2", description: "d" }\nreturn await agent("conv2-step")',
    },
  )
  await app.kernel.kvStore.flush()
  // 重启 Hub 以便 builtin:workflow 从刚种下的 SQLite KV 行 hydrate
  await app.close()
  app = await openWorkflowHubRuntime(dataDir, faux)
  await registerExtRuntime(app.kernel)

  hub = await startHub({ kernel: app.kernel as never, port: 0 })
  const setupRes = await fetch(`${hub.url}/api/auth/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 't5-cli-password-123' }),
  })
  const { token } = (await setupRes.json()) as { token: string }
  const cliEnv = {
    ...process.env,
    HELMX_HUB_URL: hub.url,
    HELMX_DATA_DIR: join(dataDir, 'cli-home'),
    HELMX_TOKEN: token,
  }

  // 1) 参数互斥与缺失校验
  const [badConflict, badMissing] = await Promise.all([
    runCli(['workflows', 'resume-failed', '--conversation-id', '1', '--all', '--json'], cliEnv),
    runCli(['workflows', 'resume-failed', '--json'], cliEnv),
  ])
  assert.notEqual(badConflict.code, 0, 'conversationId 与 --all 互斥必须报错')
  assert.notEqual(badMissing.code, 0, '未提供范围参数必须报错')

  // 2) 对 conv1 执行 CLI `--current`：5 个失败任务拉起 4 个、跳过 1 个（且不影响 conv2）
  const firstCli = await runCli(['workflows', 'resume-failed', '--current', '--json'], {
    ...cliEnv,
    HELMX_CONVERSATION_ID: String(conv1),
  })
  assert.equal(firstCli.code, 0, `resume-failed --current 失败: ${firstCli.err}`)
  const firstOut = JSON.parse(firstCli.out) as {
    resumed: WorkflowRunSummary[]
    skipped: Array<{ runId: string; reason: string }>
  }
  assert.equal(firstOut.resumed.length, 4, `应拉起 4 个可恢复任务，实得: ${JSON.stringify(firstOut)}`)
  assert.deepEqual(
    firstOut.resumed.map((r) => r.replayedFrom),
    ['wf_fail_dsl_01', 'wf_fail_dsl_02', 'wf_fail_sub_native_03', 'wf_fail_sub_ext_04'],
    '必须按源任务 createdAt 升序逐一恢复',
  )
  assert.equal(firstOut.skipped.length, 1)
  assert.equal(firstOut.skipped[0]!.runId, 'wf_fail_uncertain_05')
  assert.match(firstOut.skipped[0]!.reason, /workflow_action_uncertain/)

  // 验证原记录的 resumedByRunId 透传到 summary，且外部子代理收到了 resume='pane-ext-4'
  const listedConv1 = ((await app.kernel.plugins.invokeAction('builtin:workflow', 'runs', { conversationId: conv1 })) as { runs: WorkflowRunSummary[] }).runs
  for (const srcId of ['wf_fail_dsl_01', 'wf_fail_dsl_02', 'wf_fail_sub_native_03', 'wf_fail_sub_ext_04']) {
    const srcSummary = listedConv1.find((r) => r.id === srcId)
    assert.ok(srcSummary?.resumedByRunId, `源记录 ${srcId} summary 必须透传 resumedByRunId`)
  }
  assert.equal(externalResumes.some((r) => r.resume === 'pane-ext-4'), true, '外部失败单子代理须凭 executionId 发起 resume')

  // 等待 4 个新拉起任务全部完成
  await waitFor(async () => {
    const cur = ((await app.kernel.plugins.invokeAction('builtin:workflow', 'runs', { conversationId: conv1 })) as { runs: WorkflowRunSummary[] }).runs
    return firstOut.resumed.every((r) => cur.find((x) => x.id === r.id)?.status === 'completed')
  }, { timeoutMs: 20_000 })

  // 3) 对 conv1 重复调用：幂等返回 0 个新拉起
  const secondCli = await runCli(['workflows', 'resume-failed', '--conversation-id', String(conv1), '--json'], cliEnv)
  assert.equal(secondCli.code, 0, secondCli.err)
  const secondOut = JSON.parse(secondCli.out) as { resumed: WorkflowRunSummary[]; skipped: Array<{ runId: string; reason: string }> }
  assert.equal(secondOut.resumed.length, 0, '二次重复调用必须幂等返回 0 个新拉起')
  assert.equal(secondOut.skipped.length, 5)

  // 4) 全局 `--all`：自动拉起 conv2 下尚未恢复的 wf_fail_conv2_06
  const globalCli = await runCli(['workflows', 'resume-failed', '--all', '--json'], cliEnv)
  assert.equal(globalCli.code, 0, globalCli.err)
  const globalOut = JSON.parse(globalCli.out) as { resumed: WorkflowRunSummary[] }
  assert.deepEqual(globalOut.resumed.map((r) => r.replayedFrom), ['wf_fail_conv2_06'])
  await waitFor(async () => {
    const cur = ((await app.kernel.plugins.invokeAction('builtin:workflow', 'runs', { conversationId: conv2 })) as { runs: WorkflowRunSummary[] }).runs
    return globalOut.resumed.every((r) => cur.find((x) => x.id === r.id)?.status === 'completed')
  }, { timeoutMs: 20_000 })
  } finally {
    await hub?.close().catch(() => {})
    await app.close().catch(() => {})
  }
})

test('安全红线：crashRecoveries > 3 熔断、配置校验与 HELMX_AUTO_RECOVER=0 逃生阀', { timeout: 60_000 }, async (t) => {
  const dataDir = useTempDir(t, 'helmx-safety-redlines-')
  const abortedIds: number[] = []
  const settledReports: WorkflowRunSummary[] = []
  const kv = createMemoryKvStore<RunHeader>()
  const makeMockHost = (): WorkflowServiceHost => ({
    spawnAgent: async (req) => {
      req.onResolved?.({ nodeId: 'local', conversationId: 66 })
      return await new Promise<never>(() => {})
    },
    invokeAction: async () => ({}),
    listActions: () => [],
    getConversation: (id) => ({ id, title: 't', profileId: 'assistant', tags: [], cwd: dataDir, model: 'f/1', thinkingLevel: '', status: 'idle', stateChangeSeq: 1, completionSeq: 0, unread: false, pinned: false, pendingAskCount: 0, createdAt: 0, updatedAt: 0 }),
    abortConversationGuarded: async (id) => { abortedIds.push(id) },
    onBackgroundAgentSettled: async (summary) => { settledReports.push(summary) },
    emitEvent: () => {},
  })

  // 1) 连续非优雅崩溃 3 次均可恢复（crashRecoveries = 1, 2, 3），第 4 次触发 [crash_recovery_limit] 熔断
  const svc0 = new WorkflowService({ dataDir, kv, host: makeMockHost() })
  const { run: breakerRun } = await svc0.startBackgroundAgent({
    parentConversationId: 1,
    prompt: 'crash-loop-task',
  })
  const rawCrashed = kv.get(breakerRun.id)!
  await svc0.close()
  const restoreRunning = (crashRecoveries?: number) => {
    const header: RunHeader = {
      ...rawCrashed,
      status: 'running',
      phase: 'running',
      ...(crashRecoveries !== undefined ? { crashRecoveries } : {}),
    }
    delete header.error
    delete header.notifiedAt
    delete header.settledAt
    kv.set(breakerRun.id, header)
  }

  for (const expectedCount of [1, 2, 3]) {
    restoreRunning(expectedCount - 1)
    const s = new WorkflowService({ dataDir, kv, host: makeMockHost() })
    await s.init()
    assert.equal(s.getRun(breakerRun.id).status, 'running', `第 ${expectedCount} 次崩溃恢复应继续运行`)
    assert.equal(kv.get(breakerRun.id)!.crashRecoveries, expectedCount)
    await s.close()
  }

  abortedIds.length = 0
  settledReports.length = 0
  restoreRunning(3)
  const sTrip = new WorkflowService({ dataDir, kv, host: makeMockHost() })
  await sTrip.init()
  const tripped = sTrip.getRun(breakerRun.id)
  assert.equal(tripped.status, 'failed', '第 4 次异常崩溃（crashRecoveries=4 > 3）必须触发熔断')
  assert.match(tripped.error ?? '', /\[crash_recovery_limit\]/)
  assert.ok(abortedIds.includes(66), '熔断必须守卫中止关联子会话')
  assert.equal(settledReports.length, 1, '后台任务熔断必须向父会话补发失败通知')
  assert.equal(tripped.resumable, false, '熔断记录不得可续跑')
  await sTrip.close()

  // 2) HELMX_AUTO_RECOVER=0 逃生阀与非法配置校验
  const envDir = useTempDir(t, 'helmx-env-valve-')
  const prevEnv = process.env.HELMX_AUTO_RECOVER
  process.env.HELMX_AUTO_RECOVER = '0'
  try {
    const eSvc = new WorkflowService({ dataDir: envDir, kv: createMemoryKvStore<RunHeader>(), host: makeMockHost() })
    assert.equal(eSvc.isAutoRecoverOnRestart(), false, 'HELMX_AUTO_RECOVER=0 必须立即关闭自动恢复')
    await eSvc.close()
  } finally {
    if (prevEnv === undefined) delete process.env.HELMX_AUTO_RECOVER
    else process.env.HELMX_AUTO_RECOVER = prevEnv
  }

  // Close BEFORE removing the dir (Windows EBUSY on open SQLite handles; a failing after hook makes
  // node:test skip the remaining hooks and leak fs.watch handles).
  let kCfg: KernelRuntime | undefined
  const cfgDir = await registerClosableTempDir(t, 'helmx-cfg-invalid-', async () => {
    await kCfg?.close()
  })
  const fauxCfg = makeFauxProvider()
  kCfg = await KernelRuntime.open({
    buildProvider: createPluginBuildProvider(),
    dataDir: cfgDir,
    cwd: cfgDir,
    model: 'faux/faux-1',
    providers: [fauxCfg.provider],
    autoResume: false,
  })
  await kCfg.plugins.register(createWorkflowPlugin())
  await assert.rejects(
    () => kCfg.plugins.setConfig('builtin:workflow', { autoRecoverOnRestart: 'not-a-boolean' as unknown as boolean }),
    (err: unknown) => err instanceof HelmxError && err.code === 'validation_error',
  )
})
