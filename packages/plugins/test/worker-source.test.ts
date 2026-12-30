/**
 * Thin RPC worker protocol, workflow nesting limits, host option validation, schema parsing & failure redaction.
 */
import { strict as assert } from 'node:assert'
import { describe, it } from 'vitest'
import { Worker } from 'node:worker_threads'
import {
  MAX_WORKFLOW_NESTING_DEPTH, runWorkflow, WORKER_SOURCE,
  type AgentWithMetaResult, type WorkerAgentCallPayload, type WorkflowHost, type WorkflowSpawnRequest,
} from '../src/workflow/dsl/index.js'

import { validateAgentCallOptions } from '../src/workflow/dsl/boundary.js'
import { prepareTestAction } from './helpers/workflow-dsl-harness.js'
import type { WorkerMessage } from '../src/workflow/dsl/types.js'

const META = 'export const meta = { name: "worker-test", description: "test" }\n'

type WorkflowRef = { name?: string; script?: string; scriptPath?: string; skill?: { skillId: string; path: string } }
interface WorkerOutcome { status: 'complete' | 'error'; value?: unknown; error?: string; agentCalls: WorkerAgentCallPayload[]; workflowRefs: WorkflowRef[] }

function runWorkerRaw(
  body: string,
  opts: {
    args?: unknown
    nestedCap?: number
    workflows?: Record<string, string>
    onWorkflow?: (ref: WorkflowRef) => { name: string; body: string } | undefined
  } = {},
): Promise<WorkerOutcome> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { body, depth: 0, argsJson: opts.args === undefined ? undefined : JSON.stringify(opts.args), itemCap: 4096, nestedCap: opts.nestedCap ?? 256 },
    })
    const outcome: WorkerOutcome = { status: 'error', agentCalls: [], workflowRefs: [] }
    let settled = false
    const finish = (final: Partial<WorkerOutcome>) => {
      if (settled) return
      settled = true
      Object.assign(outcome, final)
      void worker.terminate().then(() => resolve(outcome), () => resolve(outcome))
    }
    worker.on('message', (frame: string) => {
      const msg = JSON.parse(frame) as WorkerMessage
      if (msg.type === 'progress') return
      if (msg.type === 'complete') return finish({ status: 'complete', value: msg.value })
      if (msg.type === 'error') return finish({ status: 'error', error: String(msg.message) })
      if (msg.type !== 'call') return
      if (msg.method === 'agent') {
        outcome.agentCalls.push(msg.payload)
        return worker.postMessage({ type: 'response', callId: msg.callId, ok: true, value: `ok:${String(msg.payload.prompt)}` })
      }
      if (msg.method === 'workflow') {
        const ref = msg.payload.ref
        outcome.workflowRefs.push(ref)
        const loaded = opts.onWorkflow ? opts.onWorkflow(ref) : (ref?.name !== undefined && opts.workflows?.[ref.name] !== undefined ? { name: ref.name, body: opts.workflows[ref.name]! } : undefined)
        return worker.postMessage(loaded ? { type: 'response', callId: msg.callId, ok: true, value: loaded } : { type: 'response', callId: msg.callId, ok: false, error: 'missing workflow ref' })
      }
      worker.postMessage({ type: 'response', callId: msg.callId, ok: false, error: `unsupported '${msg.method}'` })
    })
    worker.on('error', (e) => { if (!settled) { settled = true; reject(e) } })
    worker.on('exit', (code) => { if (!settled) { settled = true; reject(new Error(`worker exited (${code})`)) } })
  })
}

function makeHost(onSpawn?: (req: WorkflowSpawnRequest) => Promise<{ ok: boolean; text?: string; error?: string }> | { ok: boolean; text?: string; error?: string }) {
  const spawns: WorkflowSpawnRequest[] = []
  const host: WorkflowHost = {
    async spawnAgent(req) { spawns.push(req); return onSpawn ? onSpawn(req) : { ok: true, text: `ok:${req.prompt}` } },
    async resumeAgent(_id, prompt) { return { ok: true, text: `resumed:${prompt}` } },
    abortAgent() {},
    async runGate() { return { ok: true, output: '' } },
    prepareAction: prepareTestAction('test'),
    async invokeAction(_id, _input, context) { await context.onCommitted(null) },
  }
  return { host, spawns }
}

describe('thin worker RPC protocol & nesting', () => {
  it('forwards coordinates, supports 2 nesting levels + undefined + single prelude, and enforces depth/nestedCap', async () => {
    assert.equal(MAX_WORKFLOW_NESTING_DEPTH, 2)

    const basic = await runWorkerRaw('const a = await agent("first"); const b = await agent("second"); return [a, b]')
    assert.deepEqual([basic.status, basic.value, basic.agentCalls.length], ['complete', ['ok:first', 'ok:second'], 2])
    assert.deepEqual([basic.agentCalls[0]?.workflowRootPath, basic.agentCalls[0]?.scopePath, basic.agentCalls[0]?.scopeCallIndex, basic.agentCalls[1]?.scopeCallIndex, basic.agentCalls[0]?.withMeta], ['root', 'root', 0, 1, undefined])

    const nested = await runWorkerRaw('const u = await workflow("noop"); const d = await workflow("a"); return [u === undefined, d]', {
      workflows: { noop: 'const x = 1', a: 'return await workflow("b")', b: 'return await agent("deep")' },
    })
    assert.deepEqual([nested.status, nested.value, nested.agentCalls[0]?.workflowRootPath, nested.agentCalls[0]?.scopePath, nested.agentCalls[0]?.scopeCallIndex], ['complete', [true, 'ok:deep'], 'root/1/0', 'root/1/0', 0])

    const prelude = await runWorkerRaw('return await workflow("a")', { workflows: { a: 'return typeof Math.random === "function" && typeof Date.now === "function"' } })
    assert.deepEqual([prelude.status, prelude.value], ['complete', true])

    const tooDeep = await runWorkerRaw('return await workflow("a")', { workflows: { a: 'return await workflow("b")', b: 'return await workflow("c")', c: 'return 1' } })
    assert.equal(tooDeep.status, 'error')
    assert.match(tooDeep.error ?? '', /cannot be nested more than 2 levels deep/)

    const capped = await runWorkerRaw('await workflow("a"); await workflow("b"); return await workflow("c")', { nestedCap: 2, workflows: { a: 'return 1', b: 'return 2', c: 'return 3' } })
    assert.equal(capped.status, 'error')
    assert.match(capped.error ?? '', /exceeded its cap of 2 nested workflow\(\) calls/)
  })

  it('forwards { script } & { skill } workflow refs and rejects invalid/conflicting refs', async () => {
    const seen: WorkflowRef[] = []
    const ok = await runWorkerRaw(
      'const a = await workflow({ script: "export const meta = { name: \\"inline\\" }\\nreturn args.n + 1" }, { n: 2 }); const b = await workflow({ skill: { skillId: "code-review", path: "workflows/check.js" } }, { ok: true }); return { a, b }',
      {
        onWorkflow: (ref) => {
          seen.push(ref)
          if (ref.script !== undefined) return { name: 'inline', body: 'return args.n + 1' }
          if (ref.skill !== undefined) return { name: `${ref.skill.skillId}/${ref.skill.path}`, body: 'return args.ok ? "checked" : "nope"' }
          return undefined
        },
      },
    )
    assert.deepEqual([ok.status, ok.value, seen.length], ['complete', { a: 3, b: 'checked' }, 2])
    assert.ok(seen[0]?.script?.includes('inline'))
    assert.deepEqual(seen[1], { skill: { skillId: 'code-review', path: 'workflows/check.js' } })

    const invalidRefs: Array<[string, RegExp]> = [
      ['await workflow({})', /expects exactly one of `name`, `script`, `scriptPath`, or `skill`/],
      ['await workflow({ name: "a", skill: { skillId: "s", path: "w.js" } })', /accepts only one of/],
      ['await workflow({ script: "return 1", scriptPath: "./a.js" })', /accepts only one of/],
      ['await workflow({ name: "a", extra: 1 })', /contains unknown key 'extra'/],
      ['await workflow({ script: "   " })', /workflow\(\{ script \}\) expects a non-empty string/],
      ['await workflow({ skill: "not-an-object" })', /workflow\(\{ skill \}\) expects a \{ skillId, path \} object/],
      ['await workflow({ skill: { skillId: "s", path: "w.js", extra: 1 } })', /contains unknown key 'extra'/],
      ['await workflow({ skill: { skillId: "", path: "w.js" } })', /expects non-empty string `skillId` and `path`/],
      ['await workflow({ skill: { skillId: "s", path: "  " } })', /expects non-empty string `skillId` and `path`/],
    ]
    // Invalid calls never reach the host. Exercise the whole matrix in a single real VM.
    const checks = invalidRefs.map(([body]) => `try { ${body}; errors.push(null) } catch (error) { errors.push(error.message) }`)
    const bad = await runWorkerRaw(`const errors = []; ${checks.join('\n')}; return errors`)
    assert.equal(bad.status, 'complete', bad.error)
    assert.deepEqual(bad.workflowRefs, [])
    const errors = bad.value as string[]
    invalidRefs.forEach(([body, pattern], i) => assert.match(errors[i]!, pattern, body))
  })
})

describe('single-source host option validation, schema parsing & redaction', () => {
  it('forwards valid options and rejects invalid options/ranges/mutual exclusions', async () => {
    const { host, spawns } = makeHost()
    const ok = await runWorkflow({
      script: `${META}await agent("work", { cwd: "/repo/a", nodeId: "gpu-1.us_west", effort: "off", isolation: "worktree", timeoutMs: 300000, gate: "pnpm test", gateTimeoutMs: 1800000, maxAttempts: 3 })`,
      host,
    })
    assert.equal(ok.status, 'completed', ok.error)
    assert.deepEqual([spawns[0]?.cwd, spawns[0]?.nodeId, spawns[0]?.effort, spawns[0]?.isolation, spawns[0]?.timeoutMs, spawns[0]?.gateTimeoutMs], ['/repo/a', 'gpu-1.us_west', 'off', 'worktree', 300000, 1800000])

    const cases: Array<[unknown, RegExp, boolean?]> = [
      [{ nope: 1 }, /opts\.nope is not a recognised option/],
      [{ resume: 'impl', cwd: '/repo' }, /opts\.resume and opts\.cwd are mutually exclusive/],
      [{ resume: 'impl', nodeId: 'gpu-1' }, /opts\.resume and opts\.nodeId are mutually exclusive/],
      [{ cwd: '  ' }, /opts\.cwd requires a non-empty string/],
      [{ nodeId: '_bad' }, /opts\.nodeId/],
      [{ timeoutMs: 999 }, /opts\.timeoutMs must be an integer between 1000 and 3600000/],
      [{ gateTimeoutMs: 60000 }, /opts\.gateTimeoutMs requires opts\.gate/],
      [{ gate: 'true', gateTimeoutMs: 999 }, /opts\.gateTimeoutMs must be an integer between 1000 and 1800000/],
      [{ gate: 'true', gateTimeoutMs: 1800001 }, /opts\.gateTimeoutMs must be an integer between 1000 and 1800000/],
      [{ maxAttempts: 11 }, /opts\.maxAttempts must be an integer between 1 and 10/],
      ['ship it', /goal\(spec\) expects an options object/, true],
      [{ label: 'x' }, /goal\(\) spec\.objective requires a non-empty string/, true],
      [{ objective: 'o', wish: 1 }, /goal\(\) spec\.wish is not a recognised option/, true],
    ]
    for (const [opts, pattern, goal] of cases) {
      assert.throws(() => validateAgentCallOptions('x', opts, goal), pattern)
    }
    for (const body of ['await agent("hi", { nope: 1 })', 'await goal("ship it")']) {
      const res = await runWorkflow({ script: META + body, host })
      assert.equal(res.status, 'failed', body)
      assert.match(res.error ?? '', body.includes('agent') ? cases[0]![1] : cases[10]![1], body)
    }
    assert.equal(spawns.length, 1)
  })

  it('parses withMeta/goal JSON schemas, blocks VM boundary functions, and redacts terminal failures', async () => {
    const { host: jsonHost } = makeHost(async () => ({ ok: true, text: '{"done":true,"count":3}' }))
    const parsed = await runWorkflow({
      script: `${META}const a = await agent.withMeta("q", { schema: { type: "object", required: ["done"] } })\nconst b = await goal({ objective: "q", schema: { type: "object", required: ["count"] }, maxAttempts: 1 })\nreturn { a, b }`,
      host: jsonHost,
    })
    assert.equal(parsed.status, 'completed', parsed.error)
    const val = parsed.value as { a: AgentWithMetaResult; b: AgentWithMetaResult }
    assert.deepEqual([val.a.ok, val.a.output, val.b.ok, val.b.output], [true, { done: true, count: 3 }, true, { done: true, count: 3 }])

    const fnErr = await runWorkerRaw('await agent("x", { fn: () => {} }); return 1')
    assert.equal(fnErr.status, 'error')
    assert.match(fnErr.error ?? '', /Cannot pass a function across the workflow VM boundary \(at agent\(\) opts\.fn\)/)

    const { host } = makeHost(async () => ({ ok: false, error: 'agent boom TOP_SECRET_KEY' }))
    const prepare = prepareTestAction('p', true)
    host.prepareAction = (id, input, context) => {
      if (id === 'prep-fail') throw new Error('prepare failed TOP_SECRET_KEY')
      return prepare(id, input, context)
    }
    host.invokeAction = async () => { throw new Error('invoke failed TOP_SECRET_KEY') }
    const journalEntries: unknown[] = []
    const res = await runWorkflow({
      script: `${META}return { a: await agent.withMeta("work"), b: await action.withMeta("prep-fail", {}), c: await action.withMeta("run-fail", {}) }`,
      host, redact: (t) => t.replaceAll('TOP_SECRET_KEY', '[REDACTED]'),
      journal: { entries: [], append: async (e) => { journalEntries.push(e) } },
    })
    assert.equal(res.status, 'completed', res.error)
    const out = res.value as { a: AgentWithMetaResult; b: { ok: boolean; error?: string }; c: { ok: boolean; error?: string } }
    assert.deepEqual([out.a.ok, out.a.error, out.b.ok, out.b.error, out.c.ok, out.c.error], [false, 'agent boom [REDACTED]', false, 'prepare failed [REDACTED]', false, 'invoke failed [REDACTED]'])
    assert.deepEqual(res.nodes.map((n) => n.error), ['agent boom [REDACTED]', 'prepare failed [REDACTED]', 'invoke failed [REDACTED]'])
    assert.equal(JSON.stringify(res).includes('TOP_SECRET_KEY') || JSON.stringify(journalEntries).includes('TOP_SECRET_KEY'), false)
  })
})

it('worker 的进度、阶段、消息与结果超限会终止运行，即使脚本捕获异常', async () => {
  let calls = 0
  const host: WorkflowHost = {
    spawnAgent: async () => ({ ok: true, text: 'unused' }),
    abortAgent: () => {},
    prepareAction: prepareTestAction('test'),
    invokeAction: async (_id, _input, context) => { calls++; await context.onCommitted(null) },
  }
  const prefix = 'export const meta = { name: "worker-budget", description: "t" }\n'
  for (const body of [
    `try { while (true) log('message'); } catch {} return 1`,
    `try { for (let i = 0; i <= 512; i++) phase('step-' + i); } catch {} return 1`,
    `try { await action('test.budget', { huge: '中'.repeat(1024 * 1024) }); } catch {} return 1`,
    `return '中'.repeat(1024 * 1024)`,
    `const retained = []; while (true) retained.push(new Array(16384).fill(123))`,
  ]) {
    const result = await runWorkflow({ script: prefix + body, host })
    assert.equal(result.status, 'failed')
    assert.match(result.error ?? '', /workflow_budget_exceeded/)
  }
  assert.equal(calls, 0)
})
