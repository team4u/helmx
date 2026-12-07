// @test-pool: node-shared
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { createMemoryKvStore, resolveTargetExecSpawn, WorkflowService, type WorkflowServiceHost } from '../src/workflow/runs/index.js'
import {
  extractMeta,
  precheckScriptSyntax,
  runWorkflow,
  sleepJournalKey,
  type JournalWriteInput,
  type WorkflowHost,
  type WorkflowJournalEntry,
} from '../src/workflow/dsl/index.js'

const timeout = { timeout: 60_000 }

describe('workflow node runtime, durable sleep, and throwing action', () => {
  let dataDir = ''
  let workDir = ''

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'helmx-wf-node-rt-data-'))
    workDir = mkdtempSync(join(tmpdir(), 'helmx-wf-node-rt-work-'))
  }, { timeout: 60_000 })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(workDir, { recursive: true, force: true })
  }, { timeout: 60_000 })

  function makeServiceHost(overrides: Partial<WorkflowServiceHost> = {}): WorkflowServiceHost {
    return {
      spawnAgent: async () => ({ ok: true, text: 'agent-ok' }),
      abortConversationGuarded: async () => {},
      invokeAction: async (_p, _a, input) => ({ ok: true, input }),
      listActions: () => [],
      getConversation: (id) => ({
        id,
        title: `conv-${id}`,
        profileId: 'assistant',
        tags: [],
        nodeId: 'local',
        cwd: workDir,
        model: 'x/y',
        thinkingLevel: '',
        status: 'idle',
        createdAt: 1,
        updatedAt: 1,
        stateChangeSeq: 1,
        completionSeq: 0,
        unread: false,
        pinned: false,
        pendingAskCount: 0,
      }),
      emitEvent: () => {},
      executionEnv: (_nodeId, cwd) => new NodeExecutionEnv({ cwd: cwd === '.' ? workDir : cwd }),
      isNodeOnline: (nodeId) => nodeId === 'local' || nodeId === 'online-box',
      ...overrides,
    }
  }

  it('meta validates runtime/idempotent/timeoutMs and requires export default for runtime: "node"', timeout, () => {
    const valid = `
import fs from "node:fs/promises"
export const meta = {
  name: "deploy-check",
  runtime: "node",
  idempotent: true,
  timeoutMs: 30000,
  description: "check target",
}
export default async function ({ args }) {
  return { ok: true, args }
}
`
    const extracted = precheckScriptSyntax(valid)
    assert.equal(extracted.meta.runtime, 'node')
    assert.equal(extracted.meta.idempotent, true)
    assert.equal(extracted.meta.timeoutMs, 30000)

    assert.throws(
      () =>
        extractMeta(`export const meta = { name: "bad", runtime: "bash", description: "bad" }\nreturn 1`),
      /meta\.runtime/,
    )
    assert.throws(
      () =>
        extractMeta(`export const meta = { name: "bad", idempotent: true, description: "bad" }\nreturn 1`),
      /meta\.idempotent/,
    )
    assert.throws(
      () =>
        precheckScriptSyntax(`export const meta = { name: "no-def", runtime: "node", description: "missing default" }\nconst x = 1`),
      /export default/,
    )
  })

  it('resolveTargetExecSpawn keeps shell:false for binaries and bridges Windows .cmd/.bat safely', timeout, () => {
    const posix = resolveTargetExecSpawn('docker', ['compose', 'up', '-d'], 'linux')
    assert.deepEqual(posix, { command: 'docker', args: ['compose', 'up', '-d'] })

    const winBin = resolveTargetExecSpawn('git.exe', ['status', '--porcelain'], 'win32')
    assert.deepEqual(winBin, { command: 'git.exe', args: ['status', '--porcelain'] })

    const winCmd = resolveTargetExecSpawn('pnpm.cmd', ['run', 'hello world'], 'win32', 'C:\\Windows\\System32\\cmd.exe')
    assert.equal(winCmd.command, 'C:\\Windows\\System32\\cmd.exe')
    assert.equal(winCmd.windowsVerbatimArguments, true)
    assert.deepEqual(winCmd.args.slice(0, 3), ['/d', '/s', '/c'])
    assert.match(winCmd.args[3] ?? '', /pnpm\.cmd.*"hello world"/)
  })

  it('durable sleep executes live, replays in 0ms on resume, resumes remaining time in-place, and aborts immediately', timeout, async () => {
    const fakeHost: WorkflowHost = {
      spawnAgent: async () => ({ ok: true, text: 'ok' }),
      abortAgent: () => {},
      invokeAction: async () => ({ pluginId: 'p', actionId: 'a', result: {} }),
    }
    const appended: JournalWriteInput[] = []
    const script = `
export const meta = { name: "sleep-test", description: "test sleep" }
await sleep(25, { label: "short-wait" })
return "awake"
`
    const live = await runWorkflow({
      script,
      host: fakeHost,
      journal: { append: (e) => { appended.push(e) } },
    })
    assert.equal(live.status, 'completed')
    assert.equal(live.value, 'awake')
    assert.equal(live.nodes[0]?.kind, 'sleep')
    assert.equal(live.nodes[0]?.label, 'short-wait')
    assert.equal(appended.some((e) => e.type === 'sleep_started'), true)
    assert.equal(appended.some((e) => e.type === 'sleep' && e.ok === true), true)

    // Replay settled 60s sleep finishes in 0ms without actually waiting!
    const settledSleepScript = `
export const meta = { name: "sleep-replay", description: "replay sleep" }
await sleep(60000)
return "instant"
`
    const settledEntries: WorkflowJournalEntry[] = [
      { v: 1, seq: 0, type: 'sleep_started', index: 0, key: sleepJournalKey(60000), scopePath: 'root', scopeCallIndex: 0, startedAt: 1000, durationMs: 60000 },
      { v: 1, seq: 1, type: 'sleep', index: 0, key: sleepJournalKey(60000), scopePath: 'root', scopeCallIndex: 0, ok: true, durationMs: 60000 },
    ]
    const t0 = Date.now()
    const replayed = await runWorkflow({
      script: settledSleepScript,
      host: fakeHost,
      journal: { entries: settledEntries, append: () => {} },
    })
    assert.equal(replayed.status, 'completed')
    assert.equal(replayed.value, 'instant')
    assert.equal(replayed.nodes[0]?.cached, true)
    assert.ok(Date.now() - t0 < 5_000, 'replayed settled sleep must skip immediately')

    // In-place resume of an already-elapsed sleep_started finishes immediately
    const elapsedStartedEntries: WorkflowJournalEntry[] = [
      { v: 1, seq: 0, type: 'sleep_started', index: 0, key: sleepJournalKey(60000), scopePath: 'root', scopeCallIndex: 0, startedAt: Date.now() - 120_000, durationMs: 60000 },
    ]
    const t1 = Date.now()
    const inPlace = await runWorkflow({
      script: settledSleepScript,
      host: fakeHost,
      journal: { entries: elapsedStartedEntries, inPlaceResume: true, append: () => {} },
    })
    assert.equal(inPlace.status, 'completed')
    assert.equal(inPlace.value, 'instant')
    assert.ok(Date.now() - t1 < 5_000, 'elapsed in-place sleep_started must settle immediately')

    // Abort cancels a long sleep immediately
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 50)
    const t2 = Date.now()
    const aborted = await runWorkflow({
      script: settledSleepScript,
      host: fakeHost,
      signal: ac.signal,
    })
    assert.equal(aborted.status, 'killed')
    assert.ok(Date.now() - t2 < 5_000, 'abort must wake sleep immediately')
  })

  it('runtime: "node" executes standard ESM on target node with streaming output, redaction, poll, clean cwd, and rerunFromRunId', timeout, async () => {
    writeFileSync(join(workDir, 'marker.txt'), 'hello-workspace\n', 'utf8')
    const events: Array<{ liveOutput?: string; status?: string }> = []
    const service = new WorkflowService({
      dataDir,
      kv: createMemoryKvStore(),
      redact: (text) => text.replace(/TOP_SECRET_TOKEN/g, '[REDACTED]'),
      host: makeServiceHost({
        emitEvent: (type, payload) => {
          if (type === 'workflow.updated') {
            const run = (payload as { run?: { liveOutput?: string; status?: string } }).run
            if (run) events.push({ liveOutput: run.liveOutput, status: run.status })
          }
        },
      }),
    })

    const nodeScript = `
import fs from "node:fs/promises"
import path from "node:path"

export const meta = {
  name: "ops-deploy-test",
  runtime: "node",
  description: "End-to-end target-native node script",
  inputSchema: {
    type: "object",
    properties: {
      tag: { type: "string", default: "v1.0.0" },
    },
  },
}

export default async function ({ args, cwd, platform, log, exec, poll }) {
  const marker = (await fs.readFile(path.join(cwd, "marker.txt"), "utf8")).trim()
  log("starting deploy for " + args.tag + " secret=TOP_SECRET_TOKEN")
  const child = await exec(["node", "-e", "console.log('child-stream-line')"])
  let tries = 0
  const polled = await poll(async ({ attempt }) => {
    tries = attempt
    return attempt >= 2 ? "ready-" + attempt : false
  }, { intervalMs: 15, timeoutMs: 3000 })
  return {
    tag: args.tag,
    marker,
    platform,
    childOut: child.stdout.trim(),
    polled,
    tries,
  }
}
`
    const saved = await service.save({ script: nodeScript })
    assert.equal(saved.workflow.runtime, 'node')
    assert.equal(service.list().find((w) => w.name === 'ops-deploy-test')?.runtime, 'node')

    const started = await service.run({ name: 'ops-deploy-test', cwd: workDir })
    assert.equal(started.runtime, 'node')
    const result = await service.wait(started.id)
    assert.deepEqual(result, {
      tag: 'v1.0.0',
      marker: 'hello-workspace',
      platform: process.platform,
      childOut: 'child-stream-line',
      polled: 'ready-2',
      tries: 2,
    })

    const inspected = service.getRun(started.id)
    assert.equal(inspected.status, 'completed')
    assert.equal(inspected.runtime, 'node')
    assert.match(inspected.liveOutput ?? '', /starting deploy for v1\.0\.0 secret=\[REDACTED\]/)
    assert.match(inspected.liveOutput ?? '', /child-stream-line/)
    assert.equal((inspected.liveOutput ?? '').includes('TOP_SECRET_TOKEN'), false, 'stream output must be redacted')

    // Target workspace stays 100% clean (temp staging lives in os.tmpdir())
    assert.deepEqual(readdirSync(workDir), ['marker.txt'])

    // Fresh rerunFromRunId works cleanly
    const rerun = await service.run({ rerunFromRunId: started.id })
    const rerunVal = await service.wait(rerun.id)
    assert.deepEqual(rerunVal, result)

    // Offline remote node fails fast with 409 node_offline
    await assert.rejects(
      () => service.run({ name: 'ops-deploy-test', nodeId: 'offline-node', cwd: workDir }),
      (err: unknown) => err instanceof Error && /离线/.test(err.message),
    )

    // Resume (resumeFromRunId) is honestly rejected for runtime: "node"
    await assert.rejects(
      () => service.run({ resumeFromRunId: started.id }),
      /不支持/,
    )

    await service.close()
  })

  it('runtime: "workflow" orchestrator invokes runtime: "node" child as 1 atomic journaled step and replays from cache', timeout, async () => {
    const counterFile = join(workDir, 'runs.txt')
    const service = new WorkflowService({
      dataDir,
      kv: createMemoryKvStore(),
      host: makeServiceHost(),
    })

    const childNodeScript = `
import fs from "node:fs/promises"
import path from "node:path"

export const meta = {
  name: "node-step-child",
  runtime: "node",
  idempotent: true,
  description: "Target-native step called from orchestrator",
  inputSchema: {
    type: "object",
    properties: {
      label: { type: "string", default: "alpha" },
    },
  },
}

export default async function ({ args, cwd, log }) {
  log("child executing " + args.label)
  await fs.appendFile(path.join(cwd, "runs.txt"), args.label + "\\n", "utf8")
  return { ran: args.label }
}
`
    await service.save({ script: childNodeScript })

    const orchestratorScript = `
export const meta = {
  name: "orch-parent",
  description: "Orchestrates node child and verifies result",
}
phase("执行节点脚本")
const out = await workflow("node-step-child", { label: "beta" }, { cwd: ${JSON.stringify(workDir)}, label: "run-child-step" })
return { wrapped: out }
`
    const run1 = await service.run({ script: orchestratorScript, cwd: workDir })
    const val1 = await service.wait(run1.id)
    assert.deepEqual(val1, { wrapped: { ran: 'beta' } })
    const inspected1 = service.getRun(run1.id)
    const scriptNode = inspected1.nodes?.find((n) => n.kind === 'script')
    assert.ok(scriptNode !== undefined, 'orchestrator records nested node script as 1 script node')
    assert.equal(scriptNode?.label, 'run-child-step')
    assert.equal(scriptNode?.status, 'done')
    assert.match(scriptNode?.streamOutput ?? '', /child executing beta/)

    // Replay parent run via resumeFromRunId -> reuses cached journal result without re-running child!
    const run2 = await service.run({ resumeFromRunId: run1.id })
    const val2 = await service.wait(run2.id)
    assert.deepEqual(val2, { wrapped: { ran: 'beta' } })
    const inspected2 = service.getRun(run2.id)
    assert.equal(inspected2.nodes?.find((n) => n.kind === 'script')?.cached, true)

    const { readFileSync } = await import('node:fs')
    assert.equal(readFileSync(counterFile, 'utf8').trim(), 'beta', 'replayed orchestrator must not re-run cached node step')
    await service.close()
  })

  it('runtime: "node" surfaces clean error on throw/non-zero exec and aborts cleanly with non-resumable code', timeout, async () => {
    const service = new WorkflowService({
      dataDir,
      kv: createMemoryKvStore(),
      host: makeServiceHost(),
    })

    const failingScript = `
export const meta = { name: "node-fail", runtime: "node", description: "fails cleanly" }
export default async function ({ log }) {
  log("before-throw-log")
  throw new Error("container unhealthy: exit 137")
}
`
    const failRun = await service.run({ script: failingScript, cwd: workDir })
    await service.wait(failRun.id)
    const failInspected = service.getRun(failRun.id)
    assert.equal(failInspected.status, 'failed')
    assert.match(failInspected.error ?? '', /container unhealthy: exit 137/)
    assert.match(failInspected.liveOutput ?? '', /before-throw-log/)
    assert.equal(failInspected.resumable, false)
    assert.equal(failInspected.nonResumableCode, 'missing_execution_handle')

    const slowScript = `
export const meta = { name: "node-slow", runtime: "node", description: "slow script for abort" }
export default async function ({ exec, log }) {
  log("slow-started")
  await exec(["node", "-e", "setTimeout(() => {}, 30000)"])
}
`
    const slowRun = await service.run({ script: slowScript, cwd: workDir })
    await new Promise((r) => setTimeout(r, 80))
    const t0 = Date.now()
    await service.abort(slowRun.id)
    assert.ok(Date.now() - t0 < 5_000, 'abort must kill running node script quickly')
    const aborted = service.getRun(slowRun.id)
    assert.equal(aborted.status, 'aborted')
    assert.equal(aborted.resumable, false)
    assert.equal(aborted.nonResumableCode, 'missing_execution_handle')
    await service.close()
  })
})
