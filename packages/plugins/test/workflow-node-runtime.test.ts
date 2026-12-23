/**
 * workflow `runtime: "node"`、durable `sleep()`、嵌套节点脚本缓存重放与异常中止回归。
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { deferred } from '@helmx/test-kit'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { createMemoryKvStore, resolveTargetExecSpawn, WorkflowService, type WorkflowServiceHost } from '../src/workflow/runs/index.js'
import {
  extractMeta, precheckScriptSyntax, runWorkflow, sleepJournalKey,
  type JournalWriteInput, type WorkflowHost, type WorkflowJournalEntry,
} from '../src/workflow/dsl/index.js'
import { makeConversationSummary, useTempDir } from './helpers/plugin-test-env.js'
import { makeWorkflowServiceHost } from './helpers/workflow-plugin-host-harness.js'

const makeNodeHost = (workDir: string, over: Partial<WorkflowServiceHost> = {}): WorkflowServiceHost =>
  makeWorkflowServiceHost({
    spawnAgent: async () => ({ ok: true, text: 'agent-ok' }),
    invokeAction: async (_p, _a, input) => ({ ok: true, input }),
    getConversation: (id) => makeConversationSummary({ id, nodeId: 'local', cwd: workDir, model: 'x/y' }),
    executionEnv: (_nodeId, cwd) => new NodeExecutionEnv({ cwd: cwd === '.' ? workDir : cwd }),
    isNodeOnline: (nodeId) => nodeId === 'local' || nodeId === 'online-box',
    ...over,
  })

describe('workflow node runtime, durable sleep, and throwing action', () => {
  it('meta validates runtime/idempotent/timeoutMs/default export & resolveTargetExecSpawn handles posix/win32', () => {
    const valid = `import fs from "node:fs/promises"\nexport const meta = { name: "deploy-check", runtime: "node", idempotent: true, timeoutMs: 30000, description: "check" }\nexport default async function ({ args }) { return { ok: true, args } }\n`
    const extracted = precheckScriptSyntax(valid)
    assert.deepEqual([extracted.meta.runtime, extracted.meta.idempotent, extracted.meta.timeoutMs], ['node', true, 30000])
    assert.throws(() => extractMeta(`export const meta = { name: "bad", runtime: "bash", description: "b" }\nreturn 1`), /meta\.runtime/)
    assert.throws(() => extractMeta(`export const meta = { name: "bad", idempotent: true, description: "b" }\nreturn 1`), /meta\.idempotent/)
    assert.throws(() => precheckScriptSyntax(`export const meta = { name: "no-def", runtime: "node", description: "b" }\nconst x = 1`), /export default/)

    assert.deepEqual(resolveTargetExecSpawn('docker', ['compose', 'up', '-d'], 'linux'), { command: 'docker', args: ['compose', 'up', '-d'] })
    assert.deepEqual(resolveTargetExecSpawn('git.exe', ['status', '--porcelain'], 'win32'), { command: 'git.exe', args: ['status', '--porcelain'] })
    const winCmd = resolveTargetExecSpawn('pnpm.cmd', ['run', 'hello world'], 'win32', 'C:\\Windows\\System32\\cmd.exe')
    assert.deepEqual([winCmd.command, winCmd.windowsVerbatimArguments, winCmd.args.slice(0, 3)], ['C:\\Windows\\System32\\cmd.exe', true, ['/d', '/s', '/c']])
    assert.match(winCmd.args[3] ?? '', /pnpm\.cmd.*"hello world"/)
  })

  it('durable sleep executes live, replays in 0ms, resumes elapsed in-place, and aborts immediately', async () => {
    const fakeHost: WorkflowHost = {
      spawnAgent: async () => ({ ok: true, text: 'ok' }), abortAgent: () => {},
      invokeAction: async () => ({ pluginId: 'p', actionId: 'a', result: {} }),
    }
    const appended: JournalWriteInput[] = []
    const live = await runWorkflow({
      script: `export const meta = { name: "sleep-test", description: "t" }\nawait sleep(25, { label: "short-wait" })\nreturn "awake"`,
      host: fakeHost, journal: { append: (e) => { appended.push(e) } },
    })
    assert.deepEqual([live.status, live.value, live.nodes[0]?.kind, live.nodes[0]?.label], ['completed', 'awake', 'sleep', 'short-wait'])
    assert.ok(appended.some((e) => e.type === 'sleep_started') && appended.some((e) => e.type === 'sleep' && e.ok === true))

    const longScript = `export const meta = { name: "sleep-replay", description: "t" }\nawait sleep(60000)\nreturn "instant"`
    const settledEntries: WorkflowJournalEntry[] = [
      { v: 1, seq: 0, type: 'sleep_started', index: 0, key: sleepJournalKey(60000), scopePath: 'root', scopeCallIndex: 0, startedAt: 1000, durationMs: 60000 },
      { v: 1, seq: 1, type: 'sleep', index: 0, key: sleepJournalKey(60000), scopePath: 'root', scopeCallIndex: 0, ok: true, durationMs: 60000 },
    ]
    const t0 = Date.now()
    const replayed = await runWorkflow({ script: longScript, host: fakeHost, journal: { entries: settledEntries, append: () => {} } })
    assert.deepEqual([replayed.status, replayed.value, replayed.nodes[0]?.cached], ['completed', 'instant', true])
    assert.ok(Date.now() - t0 < 5_000)

    const t1 = Date.now()
    const inPlace = await runWorkflow({
      script: longScript, host: fakeHost,
      journal: { entries: [{ v: 1, seq: 0, type: 'sleep_started', index: 0, key: sleepJournalKey(60000), scopePath: 'root', scopeCallIndex: 0, startedAt: Date.now() - 120_000, durationMs: 60000 }], inPlaceResume: true, append: () => {} },
    })
    assert.deepEqual([inPlace.status, inPlace.value], ['completed', 'instant'])
    assert.ok(Date.now() - t1 < 5_000)

    const ac = new AbortController()
    setTimeout(() => ac.abort(), 50)
    const t2 = Date.now()
    const aborted = await runWorkflow({ script: longScript, host: fakeHost, signal: ac.signal })
    assert.equal(aborted.status, 'killed')
    assert.ok(Date.now() - t2 < 5_000)
  })

  it('runtime: "node" executes ESM with streaming redaction/poll/clean cwd, rerun, offline reject, and no resume', async (t) => {
    const dataDir = useTempDir(t, 'helmx-wf-node-rt-data-')
    const workDir = useTempDir(t, 'helmx-wf-node-rt-work-')
    writeFileSync(join(workDir, 'marker.txt'), 'hello-workspace\n', 'utf8')
    const lifecycleEvents: string[] = []
    const service = new WorkflowService({
      dataDir, kv: createMemoryKvStore(),
      redact: (text) => text.replace(/TOP_SECRET_TOKEN/g, '[REDACTED]'),
      host: makeNodeHost(workDir, {
        onRunStarted: (run) => { lifecycleEvents.push(`started:${run.id}:${run.status}`) },
        onRunSettled: (run) => { lifecycleEvents.push(`settled:${run.id}:${run.status}`) },
      }),
    })
    t.onTestFinished(() => service.close())

    const nodeScript = `import fs from "node:fs/promises"\nimport path from "node:path"\nexport const meta = { name: "ops-deploy-test", runtime: "node", description: "e2e", inputSchema: { type: "object", properties: { tag: { type: "string", default: "v1.0.0" } } } }\nexport default async function ({ args, cwd, platform, log, exec, poll }) {\n  const marker = (await fs.readFile(path.join(cwd, "marker.txt"), "utf8")).trim()\n  log("starting deploy for " + args.tag + " secret=TOP_SECRET_TOKEN")\n  const child = await exec(["node", "-e", "console.log('child-stream-line')"])\n  let tries = 0\n  const polled = await poll(async ({ attempt }) => { tries = attempt; return attempt >= 2 ? "ready-" + attempt : false }, { intervalMs: 15, timeoutMs: 3000 })\n  return { tag: args.tag, marker, platform, childOut: child.stdout.trim(), polled, tries }\n}\n`
    assert.equal((await service.save({ script: nodeScript })).workflow.runtime, 'node')
    assert.equal(service.list().find((w) => w.name === 'ops-deploy-test')?.runtime, 'node')

    const started = await service.run({ name: 'ops-deploy-test', cwd: workDir })
    assert.equal(started.runtime, 'node')
    const result = await service.wait(started.id)
    assert.deepEqual(result, { tag: 'v1.0.0', marker: 'hello-workspace', platform: process.platform, childOut: 'child-stream-line', polled: 'ready-2', tries: 2 })

    const inspected = service.getRun(started.id)
    assert.deepEqual([inspected.status, inspected.runtime], ['completed', 'node'])
    assert.match(inspected.liveOutput ?? '', /starting deploy for v1\.0\.0 secret=\[REDACTED\]/)
    assert.match(inspected.liveOutput ?? '', /child-stream-line/)
    assert.equal((inspected.liveOutput ?? '').includes('TOP_SECRET_TOKEN'), false)
    assert.deepEqual(readdirSync(workDir), ['marker.txt'])

    const rerun = await service.run({ rerunFromRunId: started.id })
    assert.deepEqual(await service.wait(rerun.id), result)
    await assert.rejects(() => service.run({ name: 'ops-deploy-test', nodeId: 'offline-node', cwd: workDir }), /离线/)
    await assert.rejects(() => service.run({ resumeFromRunId: started.id }), /不支持/)
    assert.deepEqual(lifecycleEvents, [
      `started:${started.id}:running`, `settled:${started.id}:completed`,
      `started:${rerun.id}:running`, `settled:${rerun.id}:completed`,
    ])
  })

  it('lets a start listener abort a Node workflow and wait for its settlement', async (t) => {
    const dir = useTempDir(t, 'helmx-wf-node-start-abort-')
    const releaseListener = deferred()
    let abortFromListener: Promise<void> | undefined
    const service: WorkflowService = new WorkflowService({
      dataDir: dir, kv: createMemoryKvStore(),
      host: makeNodeHost(dir, {
        onRunStarted: (run) => {
          abortFromListener = service.abort(run.id)
          return Promise.race([abortFromListener, releaseListener.promise])
        },
      }),
    })
    t.onTestFinished(async () => { releaseListener.resolve(); await service.close() })

    const started = await service.run({ cwd: dir, script: `export const meta = { name: "abort-on-start", runtime: "node", description: "t" }
export default async function () { return "unexpected result" }` })
    assert.ok(abortFromListener)
    await abortFromListener
    assert.equal(service.getRun(started.id).status, 'aborted')
  })

  it('orchestrator caches nested runtime: "node" step on replay, and node errors/aborts stay non-resumable', async (t) => {
    const dataDir = useTempDir(t, 'helmx-wf-node-rt-data2-')
    const workDir = useTempDir(t, 'helmx-wf-node-rt-work2-')
    const service = new WorkflowService({ dataDir, kv: createMemoryKvStore(), host: makeNodeHost(workDir) })
    t.onTestFinished(() => service.close())

    await service.save({
      script: `import fs from "node:fs/promises"\nimport path from "node:path"\nexport const meta = { name: "node-step-child", runtime: "node", idempotent: true, description: "c", inputSchema: { type: "object", properties: { label: { type: "string", default: "alpha" } } } }\nexport default async function ({ args, cwd, log }) { log("child executing " + args.label); await fs.appendFile(path.join(cwd, "runs.txt"), args.label + "\\n", "utf8"); return { ran: args.label } }\n`,
    })
    const orch = `export const meta = { name: "orch-parent", description: "o" }\nphase("执行节点脚本")\nreturn { wrapped: await workflow("node-step-child", { label: "beta" }, { cwd: ${JSON.stringify(workDir)}, label: "run-child-step" }) }\n`
    const run1 = await service.run({ script: orch, cwd: workDir })
    assert.deepEqual(await service.wait(run1.id), { wrapped: { ran: 'beta' } })
    const sNode = service.getRun(run1.id).nodes?.find((n) => n.kind === 'script')
    assert.deepEqual([sNode?.label, sNode?.status], ['run-child-step', 'done'])
    assert.match(sNode?.streamOutput ?? '', /child executing beta/)

    const run2 = await service.run({ resumeFromRunId: run1.id })
    assert.deepEqual(await service.wait(run2.id), { wrapped: { ran: 'beta' } })
    assert.equal(service.getRun(run2.id).nodes?.find((n) => n.kind === 'script')?.cached, true)
    assert.equal(readFileSync(join(workDir, 'runs.txt'), 'utf8').trim(), 'beta')

    // throw & abort
    const failRun = await service.run({
      script: `export const meta = { name: "node-fail", runtime: "node", description: "f" }\nexport default async function ({ log }) { log("before-throw-log"); throw new Error("container unhealthy: exit 137") }`,
      cwd: workDir,
    })
    await service.wait(failRun.id)
    const fi = service.getRun(failRun.id)
    assert.deepEqual([fi.status, fi.resumable, fi.nonResumableCode], ['failed', false, 'missing_execution_handle'])
    assert.match(fi.error ?? '', /container unhealthy: exit 137/)
    assert.match(fi.liveOutput ?? '', /before-throw-log/)

    const slowRun = await service.run({
      script: `export const meta = { name: "node-slow", runtime: "node", description: "s" }\nexport default async function ({ exec, log }) { log("slow-started"); await exec(["node", "-e", "setTimeout(() => {}, 30000)"]) }`,
      cwd: workDir,
    })
    await new Promise((r) => setTimeout(r, 80))
    const t0 = Date.now()
    await service.abort(slowRun.id)
    assert.ok(Date.now() - t0 < 5_000)
    const ab = service.getRun(slowRun.id)
    assert.deepEqual([ab.status, ab.resumable, ab.nonResumableCode], ['aborted', false, 'missing_execution_handle'])
  })
})

it('目标节点原生脚本过大的返回值以运行预算错误结算', async (t) => {
  const dir = useTempDir(t, 'helmx-workflow-native-result-budget-')
  const service = new WorkflowService({ dataDir: dir, host: makeNodeHost(dir) })
  t.onTestFinished(() => service.close())
  const run = await service.run({ cwd: dir, script: `export const meta = { name: "native-budget", runtime: "node", description: "t" }
export default function ({ log }) { log("before oversized result"); return '中'.repeat(1024 * 1024) }` })
  await service.wait(run.id)
  const summary = service.getRun(run.id)
  assert.equal(summary.status, 'failed')
  assert.equal(summary.errorCode, 'workflow_budget_exceeded')
  assert.match(summary.liveOutput ?? '', /before oversized result/)
})
