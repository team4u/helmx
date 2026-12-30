import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError } from '@helmx/protocol'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { createMemoryKvStore, WorkflowService } from '../src/workflow/runs/index.js'
import { assertRejectsCode, openMinimalRuntime, waitFor } from './helpers/plugin-test-env.js'
import { readPersistedHeader } from './helpers/workflow-recovery-harness.js'
import { openWorkflowRuntime, testRunContext } from './helpers/workflow-plugin-host-harness.js'

const META = (name: string) => `export const meta = { name: "${name}", description: "test" }\n`
const isProcessAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch (err) { return (err as NodeJS.ErrnoException).code !== 'ESRCH' }
}

async function openSdkService(t: TestContext, prefix: string, wireExec = false) {
  const { dataDir, faux, kernel } = await openMinimalRuntime([], { t, prefix })
  const service = new WorkflowService({
    dataDir,
    kv: createMemoryKvStore(),
    host: {
      ...testRunContext,
      spawnAgent: (req) => kernel.agentSpawn.spawnAgent(req),
      invokeAction: wireExec
        ? (p, a, input, ctx) => kernel.plugins.invokeAction(p, a, input, ctx)
        : async (p, a) => { throw new HelmxError('unknown_action', `测试宿主无动作：${p}.${a}`, 404) },
      ...(wireExec ? {
        prepareAction: (p, a, input, ctx) => kernel.plugins.prepareAction(p, a, input, ctx),
        execEnv: async (req, signal) => {
          const res = await kernel.nodes.execEnv(req, undefined, signal)
          return { ...res, output: kernel.stash.redact(res.output) }
        },
        listActions: () => kernel.plugins.listActions(),
      } : { listActions: () => [] }),
      getConversation: (id) => kernel.conversations.getConversation(id),
      abortConversationGuarded: (id) => kernel.conversations.abortConversationGuarded(id, {}),
      emitEvent: () => {},
    },
  })
  t.onTestFinished(() => service.close().catch(() => {}))
  await service.init()
  return { faux, service, convId: kernel.conversations.listConversations()[0]!.id }
}

describe('workflow real-SDK integration (faux provider)', () => {
  it('agent() without explicit agentType spawns via default assistant profile end to end', async (t) => {
    const { faux, service, convId } = await openSdkService(t, 'wf-sdk-')
    faux.setResponses([fauxAssistantMessage('child says hi')])
    const summary = await service.run({ conversationId: convId, script: META('sdk-default') + 'return await agent("ping")' })
    const result = await service.wait(summary.id)
    assert.equal(service.getRun(summary.id).status, 'completed', service.getRun(summary.id).error)
    assert.equal(result, 'child says hi')
  })

  it('real env.exec child processes are cancelled on early return and script failure', async (t) => {
    const { dataDir, kernel } = await openWorkflowRuntime({ t, autoStart: true, prefix: 'wf-exec-cleanup-' })
    const convId = kernel.conversations.listConversations()[0]!.id
    const sentinels: Array<{ sentinel: string; pid: number }> = []
    for (const [index, ending] of ['return "early"', 'throw new Error("early failure")'].entries()) {
      const ready = join(dataDir, `ready-${index}`)
      const sentinel = join(dataDir, `sentinel-${index}`)
      const slowCmd = [process.execPath, '-e', `const fs=require("node:fs");fs.writeFileSync(${JSON.stringify(ready)},String(process.pid));setTimeout(()=>fs.writeFileSync(${JSON.stringify(sentinel)},"leaked"),1500);`]
      const readyCmd = [process.execPath, '-e', `const fs=require("node:fs");const d=setTimeout(()=>process.exit(2),5000);const p=setInterval(()=>{if(fs.existsSync(${JSON.stringify(ready)})){clearTimeout(d);clearInterval(p);}},5);`]
      const failure = await assertRejectsCode(() => kernel.plugins.invokeAction('builtin:workflow', 'run', {
        script: `${META(`real-exec-cleanup-${index}`)}action("env.exec",{command:${JSON.stringify(slowCmd)},timeoutMs:10000});\nconst r=await action("env.exec",{command:${JSON.stringify(readyCmd)},timeoutMs:10000});\nif(!r?.ok)throw new Error("child readiness check failed");\n${ending}`,
        wait: true,
      }, { conversationId: convId }), 'workflow_failed')
      const { runs } = (await kernel.plugins.invokeAction('builtin:workflow', 'runs', {})) as { runs: WorkflowRunSummary[] }
      const failedRun = runs.find((r) => r.name === `real-exec-cleanup-${index}`)
      assert.ok(failedRun && failedRun.status === 'failed')
      assert.equal(failedRun.error, undefined)
      const { run: detail } = await kernel.plugins.invokeAction('builtin:workflow', 'inspect', { runId: failedRun.id }) as { run: WorkflowRunSummary }
      assert.match(readPersistedHeader(kernel, failedRun.id).error ?? '', index === 0 ? /unawaited launch/ : /early failure/)
      assert.match(failure.message, /workflow_delivery_failed/)
      // The cancelled sibling left an unsettled intent. Historical reads must fail closed.
      assert.equal(detail.errorCode, 'workflow_delivery_failed')
      assert.ok(existsSync(ready))
      const pid = Number(readFileSync(ready, 'utf8').trim())
      assert.ok(Number.isSafeInteger(pid) && pid > 0)
      sentinels.push({ sentinel, pid })
    }
    for (const { sentinel, pid } of sentinels) {
      await waitFor(() => !isProcessAlive(pid), { timeoutMs: 5_000, intervalMs: 10, message: `cancelled env.exec child pid ${pid} must exit` })
      assert.equal(existsSync(sentinel), false, 'a cancelled child process must never write the delayed sentinel')
    }
  })

  it('env.exec in real KernelRuntime executes command without consuming tokens', async (t) => {
    const { service, convId } = await openSdkService(t, 'wf-env-exec-real-', true)
    const summary = await service.run({
      conversationId: convId,
      script: META('real-exec') + 'return await action("env.exec", { command: ["node", "-e", "process.stdout.write(\'hello-from-node\')"] }, { idempotent: true, label: "run-node" })',
    })
    const res = (await service.wait(summary.id)) as { ok: boolean; exitCode: number; output: string; timedOut: boolean }
    assert.equal(service.getRun(summary.id).status, 'completed', service.getRun(summary.id).error)
    assert.deepEqual({ ok: res.ok, exitCode: res.exitCode, output: res.output, timedOut: res.timedOut }, {
      ok: true, exitCode: 0, output: 'hello-from-node', timedOut: false,
    })
    assert.equal(service.getRun(summary.id).nodes?.find((n) => n.id === 'action-0')?.label, 'run-node')
  })
})
