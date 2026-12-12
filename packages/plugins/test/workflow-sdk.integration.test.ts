/**
 * 工作流引擎真 SDK 组合层集成测试（faux provider + KernelRuntime / createHelmx）：
 * - 默认 agentType 走 assistant profile 端到端派生；
 * - 真实 env.exec 子进程在脚本提前返回与抛错时立即中止，绝不泄漏延时副作用；
 * - 真实 KernelRuntime 内 env.exec 零 token 消耗直接执行命令。
 */
import { strict as assert } from 'node:assert'
import { describe, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError } from '@helmx/protocol'
import { waitFor } from '@helmx/test-kit'
import { createMemoryKvStore, WorkflowService } from '../src/workflow/runs/index.js'
import { assertRejectsCode, openMinimalRuntime } from './helpers/plugin-test-env.js'
import { openHelmxApp } from './helpers/hub-app-harness.js'

const META = (name: string) => `export const meta = { name: "${name}", description: "test" }\n`

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

describe('workflow real-SDK integration (faux provider)', () => {
  it('agent() without explicit agentType spawns via default assistant profile end to end', async (t) => {
    const { dataDir, faux, kernel: runtime } = await openMinimalRuntime([], { t, prefix: 'wf-sdk-' })
    const service = new WorkflowService({
      dataDir,
      kv: createMemoryKvStore(),
      host: {
        spawnAgent: (request) => runtime.agentSpawn.spawnAgent(request),
        invokeAction: async (pluginId, actionId) => {
          throw new HelmxError('unknown_action', `测试宿主无动作：${pluginId}.${actionId}`, 404)
        },
        listActions: () => [],
        getConversation: (id) => runtime.conversations.getConversation(id),
        abortConversationGuarded: (id) => runtime.conversations.abortConversationGuarded(id, {}),
        emitEvent: () => {},
      },
    })
    t.onTestFinished(() => service.close().catch(() => {}))
    await service.init()

    faux.setResponses([fauxAssistantMessage('child says hi')])
    const summary = await service.run({
      conversationId: runtime.conversations.listConversations()[0]!.id,
      script: META('sdk-default') + 'const a = await agent("ping")\nreturn a',
    })
    const result = await service.wait(summary.id)
    assert.equal(service.getRun(summary.id).status, 'completed', service.getRun(summary.id).error)
    assert.equal(result, 'child says hi')
  })

  it('real env.exec child processes are cancelled on early return and script failure', async (t) => {
    const { dataDir, kernel } = await openHelmxApp({ t, prefix: 'wf-exec-cleanup-' })
    const convId = kernel.conversations.listConversations()[0]!.id
    const runWorkflow = (request: Record<string, unknown>) =>
      kernel.plugins.invokeAction('builtin:workflow', 'run', request, { conversationId: convId })

    const sentinels: Array<{ sentinel: string; pid: number }> = []
    for (const [index, ending] of ['return "early"', 'throw new Error("early failure")'].entries()) {
      const ready = join(dataDir, `ready-${index}`)
      const sentinel = join(dataDir, `sentinel-${index}`)
      const slowCommand = [
        process.execPath,
        '-e',
        `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid)); ` +
          `setTimeout(() => fs.writeFileSync(${JSON.stringify(sentinel)}, "leaked"), 1500);`,
      ]
      const readyCommand = [
        process.execPath,
        '-e',
        `const fs = require("node:fs"); const deadline = setTimeout(() => process.exit(2), 5000); ` +
          `const poll = setInterval(() => { if (fs.existsSync(${JSON.stringify(ready)})) {
            clearTimeout(deadline); clearInterval(poll); } }, 5);`,
      ]
      await assertRejectsCode(
        () =>
          runWorkflow({
            script:
              META(`real-exec-cleanup-${index}`) +
              `action("env.exec", { command: ${JSON.stringify(slowCommand)}, timeoutMs: 10000 });\n` +
              `const ready = await action("env.exec", { command: ${JSON.stringify(readyCommand)}, timeoutMs: 10000 });\n` +
              `if (!ready?.ok) throw new Error("child readiness check failed");\n${ending}`,
            wait: true,
          }),
        'workflow_failed',
      )
      const listed = (await kernel.plugins.invokeAction('builtin:workflow', 'runs', {})) as unknown as {
        runs: Array<import('../src/contracts.js').WorkflowRunSummary>
      }
      const failedRun = listed.runs.find((r) => r.name === `real-exec-cleanup-${index}`)
      assert.ok(failedRun && failedRun.status === 'failed')
      assert.match(failedRun.error ?? '', index === 0 ? /unawaited launch/ : /early failure/)
      assert.ok(existsSync(ready))
      const childPid = Number(readFileSync(ready, 'utf8').trim())
      assert.ok(Number.isSafeInteger(childPid) && childPid > 0)
      sentinels.push({ sentinel, pid: childPid })
    }
    for (const { sentinel, pid } of sentinels) {
      await waitFor(() => !isProcessAlive(pid), {
        timeoutMs: 5_000,
        intervalMs: 10,
        message: `cancelled env.exec child pid ${pid} must exit`,
      })
      assert.equal(existsSync(sentinel), false, 'a cancelled child process must never write the delayed sentinel')
    }
  })

  it('env.exec in real KernelRuntime executes command without consuming tokens', async (t) => {
    const { dataDir, kernel: runtime } = await openMinimalRuntime([], { t, prefix: 'wf-env-exec-real-' })
    const service = new WorkflowService({
      dataDir,
      kv: createMemoryKvStore(),
      host: {
        spawnAgent: (request) => runtime.agentSpawn.spawnAgent(request),
        invokeAction: (pluginId, actionId, input, context) => runtime.plugins.invokeAction(pluginId, actionId, input,
          context),
        prepareAction: (pluginId, actionId, input, context) => runtime.plugins.prepareAction(pluginId, actionId, input,
          context),
        execEnv: async (req, signal) => {
          const res = await runtime.nodes.execEnv(req, undefined, signal)
          return { ...res, output: runtime.stash.redact(res.output) }
        },
        listActions: () => runtime.plugins.listActions(),
        getConversation: (id) => runtime.conversations.getConversation(id),
        abortConversationGuarded: (id) => runtime.conversations.abortConversationGuarded(id, {}),
        emitEvent: () => {},
      },
    })
    t.onTestFinished(() => service.close().catch(() => {}))
    await service.init()

    const summary = await service.run({
      conversationId: runtime.conversations.listConversations()[0]!.id,
      script:
        META('real-exec') +
        `const res = await action("env.exec", { command: ["node", "-e", "process.stdout.write('hello-from-node')"] }, { idempotent: true, label: "run-node" })\nreturn res`,
    })
    const result = (await service.wait(summary.id)) as {
      ok: boolean; exitCode: number; output: string; timedOut: boolean }
    assert.equal(service.getRun(summary.id).status, 'completed', service.getRun(summary.id).error)
    assert.deepEqual({ ok: result.ok, exitCode: result.exitCode, output: result.output, timedOut: result.timedOut }, {
      ok: true,
      exitCode: 0,
      output: 'hello-from-node',
      timedOut: false,
    })
    assert.equal(service.getRun(summary.id).nodes?.find((n) => n.id === 'action-0')?.label, 'run-node')
  })
})
