/**
 * T5（resume_failed 批量恢复 + 真 CLI）与安全红线（crashRecoveries > 3 熔断 / HELMX_AUTO_RECOVER=0 / 配置校验）。
 * 两个顶层 test 顺序执行，避免 process.env.HELMX_AUTO_RECOVER 与 CLI 子进程环境串扰。
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, type AgentSpawnRequest } from '@helmx/protocol'
import type { KernelRuntime } from '@helmx/kernel'
import { startHub } from '@helmx/hub-http'
import { CONVERSATION_SPAWN_GUARD_CAPABILITY_ID, type ConversationSpawnGuardCapability, type WorkflowRunSummary } from '../src/contracts.js'
import { createMemoryKvStore, WorkflowService, type RunDetail, type RunHeader } from '../src/workflow/runs/index.js'
import { assertRejectsCode, makeFauxProvider, useTempDir, waitFor } from './helpers/plugin-test-env.js'
import { makeWorkflowServiceHost, openWorkflowRuntime, testDslSnapshot } from './helpers/workflow-plugin-host-harness.js'
import { openWorkflowHubRuntime, runCli } from './helpers/workflow-recovery-harness.js'

const listConvRuns = async (kernel: KernelRuntime, conversationId: number) =>
  ((await kernel.plugins.invokeAction('builtin:workflow', 'runs', { conversationId })) as { runs: WorkflowRunSummary[] }).runs

test('T5: resume_failed 批量恢复（5 失败任务拉起 4 跳过 1、二次调用幂等 0 新拉起）与真 CLI helmx workflows resume-failed 端到端', async (t) => {
  const dataDir = useTempDir(t, 'helmx-t5-batch-')
  const externalResumes: AgentSpawnRequest[] = []
  let blockedConversationId: number | undefined
  const faux = makeFauxProvider()
  faux.setResponses(Array.from({ length: 20 }, (_, i) => fauxAssistantMessage(`RESUMED_OK_${i + 1}`)))

  const registerExtRuntime = (kernel: KernelRuntime) =>
    kernel.plugins.register({
      id: 'test:ext-runtime', name: 'External Runtime Stub',
      definePlugin(ctx) {
        ctx.provide<ConversationSpawnGuardCapability>(CONVERSATION_SPAWN_GUARD_CAPABILITY_ID, {
          assertCanSpawn(conversationId) {
            if (conversationId === blockedConversationId) throw new HelmxError('conversation_spawn_blocked', 'Conversation is blocked for resume', 409)
          },
        })
        ctx.hook.onAgentSpawn(async (req) => {
          if (req.agentType === 'ext:cli' || req.resume === 'pane-ext-4') {
            externalResumes.push(req)
            req.onResolved?.({ nodeId: 'local', executionId: 'pane-ext-4', effectiveCwd: dataDir })
            if (req.resume === undefined) throw new HelmxError('subagent_failed', '首次外部执行模拟失败', 502)
            return { action: 'handled', result: 'EXT_RESUMED_DONE' }
          }
          return { action: 'continue' }
        }, { priority: 100 })
      },
    })

  let app = await openWorkflowHubRuntime(dataDir, faux)
  let hub: Awaited<ReturnType<typeof startHub>> | undefined
  try {
    await registerExtRuntime(app.kernel)
    const conv1 = 1
    const conv2 = (await app.kernel.conversations.createConversation({ title: 'second-conv' })).id
    const wfDir = join(dataDir, 'plugins', 'builtin%3Aworkflow', 'runs')
    mkdirSync(wfDir, { recursive: true })
    const realChild = await app.kernel.conversations.createConversation({ title: 'subagent-child', parentConversationId: conv1 })
    app.kernel.ownership.markOwnership(realChild.id, 'helmx')

    const seedFailed = (header: RunHeader, detail: RunDetail, journalContent?: string) => {
      if (journalContent !== undefined && header.kind === 'workflow' && header.journalPath) writeFileSync(header.journalPath, journalContent, 'utf8')
      writeFileSync(join(wfDir, `${header.id}.detail.json`), JSON.stringify({ ...testDslSnapshot, ...detail }), 'utf8')
      app.kernel.kvStore.put('builtin:workflow', 'runs', header.id, JSON.stringify(header))
    }

    const baseFailed = (id: string, name: string, conversationId: number, createdAt: number) => ({
      id, name, conversationId, status: 'failed' as const, phase: 'settled' as const, resumable: true, error: 'upstream rate limit',
      createdAt, updatedAt: createdAt, kind: 'workflow' as const, notifyParentOnSettle: true, journalPath: join(wfDir, `${id}.jsonl`),
    })

    for (const [id, name, convId, at, prompt] of [
      ['wf_fail_dsl_01', 'dsl-1', conv1, 100, 'step-1'],
      ['wf_fail_dsl_02', 'dsl-2', conv1, 200, 'step-2'],
      ['wf_fail_conv2_06', 'dsl-conv2', conv2, 600, 'conv2-step'],
    ] as const) {
      seedFailed(baseFailed(id, name, convId, at), { id, script: `export const meta = { name: "${name}", description: "d" }\nreturn await agent("${prompt}")` }, '')
    }
    const baseSubFailed = (id: string, name: string, conversationId: number, createdAt: number) => ({
      id, name, conversationId, status: 'failed' as const, phase: 'settled' as const, resumable: true,
      createdAt, updatedAt: createdAt, kind: 'subagent' as const, notifyParentOnSettle: true,
    })
    seedFailed(
      { ...baseSubFailed('wf_fail_sub_native_03', 'subagent:assistant', conv1, 300), error: '[gate_failed] test failed', agentType: 'assistant', execution: { nodeId: 'local', conversationId: realChild.id } },
      { id: 'wf_fail_sub_native_03', subagentMeta: { agentType: 'assistant', execution: { nodeId: 'local', conversationId: realChild.id } }, subagentSpec: { agentId: 'wf_fail_sub_native_03:subagent-0', requestId: 'helmx:spawn:wf_fail_sub_native_03', prompt: '原任务指令', agentType: 'assistant' } },
    )
    seedFailed(
      { ...baseSubFailed('wf_fail_sub_ext_04', 'subagent:ext:cli', conv1, 400), error: '[subagent_failed] 首次外部执行模拟失败', agentType: 'ext:cli', execution: { nodeId: 'local', executionId: 'pane-ext-4', effectiveCwd: dataDir } },
      { id: 'wf_fail_sub_ext_04', subagentMeta: { agentType: 'ext:cli', execution: { nodeId: 'local', executionId: 'pane-ext-4', effectiveCwd: dataDir } }, subagentSpec: { agentId: 'wf_fail_sub_ext_04:subagent-0', requestId: 'helmx:spawn:wf_fail_sub_ext_04', prompt: '外部终端任务', agentType: 'ext:cli' } },
    )
    seedFailed(
      { ...baseFailed('wf_fail_uncertain_05', 'dsl-uncertain', conv1, 500), resumable: false, error: 'workflow_action_uncertain: dangling action' },
      { id: 'wf_fail_uncertain_05', script: 'export const meta = { name: "u", description: "u" }\nreturn 1' },
      `${JSON.stringify({ type: 'action_started', scopePath: 'root', scopeCallIndex: 0, index: 0, key: 'act', v: 1, seq: 0 })}\n`,
    )

    await app.kernel.kvStore.flush()
    await app.close()
    app = await openWorkflowHubRuntime(dataDir, faux)
    await registerExtRuntime(app.kernel)

    hub = await startHub({ kernel: app.kernel as never, port: 0 })
    const { token } = (await (await fetch(`${hub.url}/api/auth/setup`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 't5-cli-password-123' }),
    })).json()) as { token: string }
    const cliEnv = { ...process.env, HELMX_HUB_URL: hub.url, HELMX_DATA_DIR: join(dataDir, 'cli-home'), HELMX_TOKEN: token }

    const [badConflict, badMissing] = await Promise.all([
      runCli(['workflows', 'resume-failed', '--conversation-id', '1', '--all', '--json'], cliEnv),
      runCli(['workflows', 'resume-failed', '--json'], cliEnv),
    ])
    assert.notEqual(badConflict.code, 0)
    assert.notEqual(badMissing.code, 0)

    const firstCli = await runCli(['workflows', 'resume-failed', '--current', '--json'], { ...cliEnv, HELMX_CONVERSATION_ID: String(conv1) })
    assert.equal(firstCli.code, 0, firstCli.err)
    const firstOut = JSON.parse(firstCli.out) as { resumed: WorkflowRunSummary[]; skipped: Array<{ runId: string; reason: string; kind: string }> }
    assert.deepEqual(firstOut.resumed.map((r) => r.replayedFrom), ['wf_fail_dsl_01', 'wf_fail_dsl_02', 'wf_fail_sub_native_03', 'wf_fail_sub_ext_04'])
    assert.equal(firstOut.skipped.length, 1)
    assert.equal(firstOut.skipped[0]!.runId, 'wf_fail_uncertain_05')
    assert.equal(firstOut.skipped[0]!.kind, 'not_resumable')
    assert.match(firstOut.skipped[0]!.reason, /workflow_action_uncertain/)

    const listedConv1 = await listConvRuns(app.kernel, conv1)
    for (const srcId of ['wf_fail_dsl_01', 'wf_fail_dsl_02', 'wf_fail_sub_native_03', 'wf_fail_sub_ext_04']) {
      assert.ok(listedConv1.find((r) => r.id === srcId)?.resumedByRunId)
    }
    assert.equal(externalResumes.some((r) => r.resume === 'pane-ext-4'), true)
    await waitFor(async () => { const cur = await listConvRuns(app.kernel, conv1); return firstOut.resumed.every((r) => cur.find((x) => x.id === r.id)?.status === 'completed') }, { timeoutMs: 20_000 })

    const secondCli = await runCli(['workflows', 'resume-failed', '--conversation-id', String(conv1), '--json'], cliEnv)
    assert.equal(secondCli.code, 0, secondCli.err)
    const secondOut = JSON.parse(secondCli.out) as { resumed: WorkflowRunSummary[]; skipped: unknown[] }
    assert.deepEqual({ resumed: secondOut.resumed.length, skipped: secondOut.skipped.length }, { resumed: 0, skipped: 5 })

    blockedConversationId = conv2
    const resume = (input: Record<string, unknown>) => app.kernel.plugins.invokeAction('builtin:workflow', 'resume_failed', input, { conversationId: conv1 }, { surface: 'run_action' }) as Promise<{ resumed: WorkflowRunSummary[]; skipped: { runId: string }[] }>
    const blocked = await resume({ conversationId: conv2 })
    assert.deepEqual(blocked, {
      resumed: [], skipped: [{ runId: 'wf_fail_conv2_06', reason: 'Conversation is blocked for resume', kind: 'failed' }],
    })
    const all = await resume({ all: true })
    assert.deepEqual(all.skipped.map(r => r.runId), [...firstOut.resumed.map(r => r.replayedFrom), 'wf_fail_uncertain_05', 'wf_fail_conv2_06'])
    assert.equal((await resume({})).skipped.length, 5)
    blockedConversationId = undefined

    const globalCli = await runCli(['workflows', 'resume-failed', '--all', '--json'], cliEnv)
    assert.equal(globalCli.code, 0, globalCli.err)
    const globalOut = JSON.parse(globalCli.out) as { resumed: WorkflowRunSummary[] }
    assert.deepEqual(globalOut.resumed.map((r) => r.replayedFrom), ['wf_fail_conv2_06'])
    await waitFor(async () => { const cur = await listConvRuns(app.kernel, conv2); return globalOut.resumed.every((r) => cur.find((x) => x.id === r.id)?.status === 'completed') }, { timeoutMs: 20_000 })
  } finally {
    await hub?.close().catch(() => {})
    await app.close().catch(() => {})
  }
})

test('安全红线：crashRecoveries > 3 熔断、配置校验与 HELMX_AUTO_RECOVER=0 逃生阀', async (t) => {
  const dataDir = useTempDir(t, 'helmx-safety-redlines-')
  const abortedIds: number[] = []
  const settledReports: WorkflowRunSummary[] = []
  const kv = createMemoryKvStore<RunHeader>()
  const makeMockHost = () => makeWorkflowServiceHost({
    cwd: dataDir,
    async spawnAgent(req) {
      const signal = req.signal
      assert.ok(signal)
      signal.throwIfAborted()
      return new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        req.onResolved?.({ nodeId: 'local', conversationId: 66 })
      })
    },
    abortConversationGuarded: async (id) => { abortedIds.push(id) },
    onBackgroundAgentSettled: async (s) => { settledReports.push(s) },
  })

  const svc0 = new WorkflowService({ dataDir, kv, host: makeMockHost() })
  const { run: breakerRun } = await svc0.startBackgroundAgent({ parentConversationId: 1, prompt: 'crash-loop-task' })
  const rawCrashed = kv.get(breakerRun.id)!
  await svc0.close()
  const restoreRunning = (crashRecoveries?: number) => {
    const header: RunHeader = { ...rawCrashed, status: 'running', phase: 'running', ...(crashRecoveries !== undefined ? { crashRecoveries } : {}) }
    delete header.error; delete header.notifiedAt; delete header.settledAt
    kv.set(breakerRun.id, header)
  }

  for (const expectedCount of [1, 2, 3]) {
    restoreRunning(expectedCount - 1)
    const s = new WorkflowService({ dataDir, kv, host: makeMockHost() })
    await s.init()
    assert.equal(s.getRun(breakerRun.id).status, 'running')
    assert.equal(kv.get(breakerRun.id)!.crashRecoveries, expectedCount)
    await s.close()
  }

  abortedIds.length = 0; settledReports.length = 0
  restoreRunning(3)
  const sTrip = new WorkflowService({ dataDir, kv, host: makeMockHost() })
  await sTrip.init()
  const tripped = sTrip.getRun(breakerRun.id)
  assert.equal(tripped.status, 'failed')
  assert.match(tripped.error ?? '', /\[crash_recovery_limit\]/)
  assert.ok(abortedIds.includes(66))
  assert.equal(settledReports.length, 1)
  assert.equal(tripped.resumable, false)
  await sTrip.close()

  const prevEnv = process.env.HELMX_AUTO_RECOVER
  process.env.HELMX_AUTO_RECOVER = '0'
  try {
    const eSvc = new WorkflowService({ dataDir: useTempDir(t, 'helmx-env-valve-'), kv: createMemoryKvStore<RunHeader>(), host: makeMockHost() })
    assert.equal(eSvc.isAutoRecoverOnRestart(), false)
    await eSvc.close()
  } finally {
    if (prevEnv === undefined) delete process.env.HELMX_AUTO_RECOVER
    else process.env.HELMX_AUTO_RECOVER = prevEnv
  }

  const cfgDir = useTempDir(t, 'helmx-cfg-invalid-')
  const { kernel: kCfg } = await openWorkflowRuntime({ t, dataDir: cfgDir, cwd: cfgDir, autoResume: false, autoStart: false })
  await assertRejectsCode(
    () => kCfg.plugins.setConfig('builtin:workflow', { autoRecoverOnRestart: 'not-a-boolean' as unknown as boolean }),
    'validation_error',
  )
})
