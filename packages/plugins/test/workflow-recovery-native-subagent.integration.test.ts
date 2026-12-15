import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, describe, test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import type { HelmxEventFrame, PluginDefinition } from '@helmx/protocol'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { createWorktreePlugin } from '../src/worktree.js'
import { createGitTemplate, deferred, fauxToolMsg, useTempDir, waitFor } from './helpers/plugin-test-env.js'
import { openWorkflowRuntime } from './helpers/workflow-plugin-host-harness.js'
import {
  ENVFABRIC_URL, KERNEL_URL, PI_AI_FAUX_URL, PLATFORM_URL, PLUGIN_BUILD_URL,
  WORKFLOW_URL, WORKTREE_URL, readPersistedDetail, readPersistedHeader, spawnSigkillSeeder,
} from './helpers/workflow-recovery-harness.js'

const gitTemplate = createGitTemplate()
afterAll(() => gitTemplate.cleanup())

const makeHoldPlugin = (onEnter?: () => void): PluginDefinition => ({
  id: 'test:t1-hold', name: 'T1 Hold Tool',
  definePlugin(ctx) {
    ctx.tool({
      name: 'hold_step', description: '阻塞测试工具', replay: 'safe', inputSchema: { type: 'object', properties: {} },
      execute: async (_input, toolCtx) => {
        if (!onEnter) return 'hold-replayed-ok'
        onEnter()
        await new Promise<void>((_, reject) => {
          if (toolCtx.signal?.aborted) { reject(new Error('aborted')); return }
          toolCtx.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
        return 'hold-ok'
      },
    })
  },
})

const inspectRun = async (kernel: Awaited<ReturnType<typeof openWorkflowRuntime>>['kernel'], runId: string) =>
  ((await kernel.plugins.invokeAction('builtin:workflow', 'inspect', { runId })) as { run: WorkflowRunSummary }).run

describe('T1：原生后台单子代理（Worktree + Schema + Gate）close() 与 SIGKILL 无感恢复', { concurrent: true }, () => {
  test('T1-A: 原生后台单子代理（isolation:worktree + schema + gate）经 close() 优雅挂起后重启原位重挂完成且零重复消息/零重复树', async (t) => {
    const root = useTempDir(t, 'helmx-t1-graceful-')
    const repoDir = gitTemplate.cloneTo(join(root, 'repo'))
    const dataDir = join(root, 'data')
    mkdirSync(dataDir, { recursive: true })

    const enteredHold1 = deferred<void>()
    const r1 = await openWorkflowRuntime({ t, dataDir, cwd: repoDir, autoResume: false, autoStart: true, extraPlugins: [createWorktreePlugin(), makeHoldPlugin(() => enteredHold1.resolve())] })
    r1.faux.setResponses([fauxToolMsg('hold_step', {}, { id: 'tc-hold-1' })])

    const toolOut = (await r1.kernel.plugins.executeTool('subagent', {
      prompt: '在独立工作树输出结构化验收结果',
      isolation: 'worktree',
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, tag: { type: 'string' } }, required: ['ok', 'tag'], additionalProperties: false },
      gate: 'git rev-parse --is-inside-work-tree',
    }, { conversationId: 1, callId: 'call-t1-bg' })) as { structuredOutput: { ok: boolean; background: boolean; runId: string; execution?: { conversationId?: number; worktree?: { path: string; branch: string } } } }
    assert.equal(toolOut.structuredOutput.ok, true)
    assert.equal(toolOut.structuredOutput.background, true)
    const { runId, execution } = toolOut.structuredOutput
    const childId = execution?.conversationId
    const worktreePath = execution?.worktree?.path
    assert.ok(childId && childId > 1 && worktreePath)

    await enteredHold1.promise
    await r1.close()

    const suspendedHeader = readPersistedHeader(r1.kernel, runId)
    assert.equal(suspendedHeader.status, 'running')
    assert.equal(suspendedHeader.phase, 'suspended')
    assert.equal(suspendedHeader.crashRecoveries, undefined)
    const specOnDisk = readPersistedDetail(dataDir, 1, runId).subagentSpec as unknown as Record<string, unknown>
    assert.ok(specOnDisk && specOnDisk['requestId'] === `helmx:spawn:${runId}`)
    assert.equal('secretNames' in specOnDisk, false, 'subagentSpec 绝不得落盘 secretNames')

    const r2 = await openWorkflowRuntime({ t, dataDir, cwd: repoDir, autoResume: false, autoStart: false, extraPlugins: [createWorktreePlugin(), makeHoldPlugin()] })
    r2.faux.setResponses([
      fauxToolMsg('register_structured_output', { output: { ok: true, tag: 't1-recovered' } }, { id: 'tc-so-1' }),
      fauxAssistantMessage('已完成结构化输出'),
      fauxAssistantMessage('主会话已收到后台汇报'),
    ])
    const parentReports: string[] = []
    r2.kernel.events.subscribe((frame: HelmxEventFrame) => {
      const ev = frame.event as { type?: string; conversationId?: number; entry?: { kind?: string; data?: { meta?: { kind?: string } } } }
      if (ev.type === 'conversation.entry' && ev.conversationId === 1 && ev.entry?.kind === 'helmx.input') {
        parentReports.push(String(ev.entry.data?.meta?.kind ?? ''))
      }
    })
    await r2.kernel.start()

    await waitFor(() => { const h = readPersistedHeader(r2.kernel, runId); return h.status === 'completed' && h.phase === 'settled' }, { timeoutMs: 20_000 })
    const finalRun = await inspectRun(r2.kernel, runId)
    assert.equal(finalRun.id, runId)
    assert.deepEqual(finalRun.result, { ok: true, tag: 't1-recovered' })
    const finalHeader = readPersistedHeader(r2.kernel, runId)
    assert.deepEqual({ status: finalHeader.status, phase: finalHeader.phase, crashRecoveries: finalHeader.crashRecoveries }, { status: 'completed', phase: 'settled', crashRecoveries: undefined })
    assert.equal((await r2.kernel.conversations.getConversationDetail(childId, { limit: 100 })).entries.filter((e) => e.kind === 'helmx.input').length, 1)

    const { worktrees } = (await r2.kernel.plugins.invokeAction('builtin:worktree', 'list_worktrees', {})) as { worktrees: Array<{ path: string }> }
    assert.equal(worktrees.length, 1)
    assert.equal(worktrees[0]!.path, worktreePath)

    await r2.kernel.documentStore.flush()
    const leaseDb = new DatabaseSync(join(dataDir, 'state.sqlite'), { readOnly: true })
    try {
      assert.deepEqual(leaseDb.prepare("SELECT key FROM helmx_plugin_kv WHERE plugin_id = 'builtin:worktree' AND namespace = 'leases'").all(), [])
    } finally { leaseDb.close() }
    await waitFor(() => parentReports.includes('subagent_report'), { timeoutMs: 10_000 })
  })

  test('T1-B: 原生后台单子代理经真实子进程 SIGKILL 强杀后重启原位恢复完成（crashRecoveries=1）', async (t) => {
    const root = useTempDir(t, 'helmx-t1-sigkill-')
    const repoDir = gitTemplate.cloneTo(join(root, 'repo'))
    const dataDir = join(root, 'data')
    const seedDir = join(root, 'seed')
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(seedDir, { recursive: true })

    const out = await spawnSigkillSeeder(seedDir, `import { setTimeout as delay } from 'node:timers/promises'
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(PI_AI_FAUX_URL)}
import { KernelRuntime } from ${JSON.stringify(KERNEL_URL)}
import { createEnvFabric } from ${JSON.stringify(ENVFABRIC_URL)}
import { createPlatform } from ${JSON.stringify(PLATFORM_URL)}
import { createPluginBuildProvider } from ${JSON.stringify(PLUGIN_BUILD_URL)}
import { createWorkflowPlugin } from ${JSON.stringify(WORKFLOW_URL)}
import { createWorktreePlugin } from ${JSON.stringify(WORKTREE_URL)}
const faux = fauxProvider({ tokensPerSecond: 1, tokenSize: { min: 1, max: 1 } })
faux.setResponses([fauxAssistantMessage('这是一段极慢速流式回复用于在流式中途触发真实SIGKILL强杀现场验证后台子代理原位重挂恢复')])
const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, buildProvider: createPluginBuildProvider(), dataDir: process.env.HELMX_DATA_DIR, cwd: process.env.HELMX_REPO_DIR, model: 'faux/faux-1', providers: [faux.provider], autoResume: false })
await kernel.plugins.register(createWorkflowPlugin()); await kernel.plugins.register(createWorktreePlugin()); await kernel.start()
const res = await kernel.plugins.executeTool('subagent', { prompt: '慢任务', isolation: 'worktree' }, { conversationId: 1, callId: 'call-sigkill-t1' })
const { runId, execution: { conversationId: childId } } = res.structuredOutput
for (let i = 0; i < 1000; i++) { await delay(2); if (faux.state.callCount >= 1 && kernel.conversations.getConversation(childId).status === 'working') break }
await kernel.documentStore.flush(); await kernel.kvStore.flush()
await new Promise((r) => process.stdout.write('RUN=' + runId + ',CHILD=' + childId + '\\n', r))
process.kill(process.pid, 'SIGKILL')`, /^RUN=[^\s,]+,CHILD=\d+\r?$/m, { HELMX_DATA_DIR: dataDir, HELMX_REPO_DIR: repoDir })

    const match = /RUN=([^\s,]+),CHILD=(\d+)/.exec(out)
    assert.ok(match, `seeder 输出异常: ${out}`)
    const runId = match[1]!
    const childId = Number(match[2]!)

    const r2 = await openWorkflowRuntime({ t, dataDir, cwd: repoDir, autoResume: false, autoStart: false, extraPlugins: [createWorktreePlugin()] })
    r2.faux.setResponses([fauxAssistantMessage('SIGKILL恢复后完成的最终子代理输出'), fauxAssistantMessage('主会话收到汇报')])
    await r2.kernel.start()

    await waitFor(async () => (await inspectRun(r2.kernel, runId)).status === 'completed', { timeoutMs: 20_000 })
    assert.equal((await inspectRun(r2.kernel, runId)).result, 'SIGKILL恢复后完成的最终子代理输出')
    assert.equal(readPersistedHeader(r2.kernel, runId).crashRecoveries, 1)
    assert.equal((await r2.kernel.conversations.getConversationDetail(childId, { limit: 100 })).entries.filter((e) => e.kind === 'helmx.input').length, 1)
    await waitFor(() => { const c = r2.kernel.conversations.getConversation(1); return c.completionSeq >= 1 && c.status !== 'working' }, { timeoutMs: 10_000 })
  })
})
