/** 工作流引擎与 WorkflowService 核心测试（真实 worker_threads + node:vm + 确定性 fake host）。 */
import { strict as assert } from 'node:assert'
import { appendFileSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it, type TestContext } from 'vitest'
import { HelmxError, type EnvExecResponse } from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import { assertRejectsCode, cleanupDir, createTempDir, makeConversationSummary, makeTempDir } from './helpers/plugin-test-env.js'
import { makeFakeWorkflowHost as makeFakeHost, makeWorkflowServiceHost, readRunDetail, runDetailPath } from './helpers/workflow-plugin-host-harness.js'
import {
  JournalReplay, JournalWriter, WorkflowMetaError, actionJournalKey, agentJournalKey, canRunWithoutArgs, extractMeta,
  inactiveWorkflowArgumentPaths, mergeWorkflowArgs, normalizeWorkflowArgs, readJournal, runWorkflow, validateWorkflowInputArgs,
  type JournalWriteInput, type WorkflowHost, type WorkflowJournalEntry,
} from '../src/workflow/dsl/index.js'
import { createMemoryKvStore, WorkflowService, type RunHeader, type WorkflowKvStore, type WorkflowServiceHost } from '../src/workflow/runs/index.js'

const META = (n: string) => `export const meta = { name: "${n}", description: "test" }\n`
const jEntry = (seq: number, rest: JournalWriteInput): WorkflowJournalEntry => ({ v: 1, seq, ...rest }) as WorkflowJournalEntry

function makeCountingActionHost(opts?: ((id: string, input: unknown) => unknown) | { handler?: (id: string, input: unknown) => unknown; prepareAction?: WorkflowHost['prepareAction'] }) {
  let count = 0
  const cfg = typeof opts === 'function' ? { handler: opts } : (opts ?? {})
  const host = makeFakeHost({
    actionHandler: (id, input) => { count++; return cfg.handler ? cfg.handler(id, input) : { n: count } },
    ...(cfg.prepareAction ? { prepareAction: cfg.prepareAction } : {}),
  })
  return { host, getCount: () => count }
}

let journalRoot = '', journalSeq = 0
beforeAll(async () => { journalRoot = await makeTempDir('wf-journal-') })
afterAll(async () => { if (journalRoot) await cleanupDir(journalRoot) })
const tmpJournalPath = (name: string) => join(journalRoot, `${++journalSeq}-${name}`)

it('Workflow conditions remove inherited incompatible values and preserve explicit conflicts for validation', () => {
  const schema = { type: 'object', properties: {
    options: { type: 'object', properties: {
      mode: { type: 'string', enum: ['auto', 'manual'], default: 'auto' }, start: { type: 'string', format: 'date', default: '2026-03-01' },
      end: { type: 'string', format: 'date' },
    // eslint-disable-next-line unicorn/no-thenable -- JSON Schema keyword with an object value.
    }, if: { required: ['mode'], properties: { mode: { const: 'manual' } } }, then: { required: ['start', 'end'] },
    else: { properties: { start: false, end: false } } },
  } }
  const base = { options: { mode: 'manual', start: '2026-02-01', end: '2026-02-05' } }
  const merged = mergeWorkflowArgs(base, { options: { mode: 'auto' } }, schema)
  assert.deepEqual(merged, { ok: true, args: { options: { mode: 'auto' } } })
  assert.deepEqual(validateWorkflowInputArgs(schema, { options: {} }), { ok: true, args: { options: { mode: 'auto' } } })
  assert.deepEqual([...inactiveWorkflowArgumentPaths(schema, { options: {} })], ['/options/start', '/options/end'])
  const explicit = mergeWorkflowArgs(base, { options: { mode: 'auto', start: '2026-02-02' } }, schema)
  assert.ok(explicit.ok)
  const conflict = validateWorkflowInputArgs(schema, explicit.args)
  assert.ok(!conflict.ok)
  assert.deepEqual(conflict.errors?.map((issue) => issue.instancePath), ['/options/start'])
  const missing = validateWorkflowInputArgs(schema, { options: { mode: 'manual' } })
  assert.ok(!missing.ok)
  assert.deepEqual(missing.errors?.map((issue) => issue.instancePath), ['/options/end'])
})

// --- Determinism & Meta ---

describe('workflow determinism & meta', { concurrent: true }, () => {
  it('rejects non-deterministic APIs; allows Date(arg) and globalThis.Date === Date', async () => {
    for (const body of ['return Date.now()', 'return Math.random()', 'return new Date().getTime()', 'return new globalThis.Date().getTime()', 'return eval("1+1")', 'return Function("return 1")()']) {
      const r = await runWorkflow({ script: META('det') + body, host: makeFakeHost() })
      assert.ok(r.status === 'failed' && r.error !== undefined, `probe should fail: ${body}`)
    }
    const okDate = await runWorkflow({ script: `${META('date-ok')}return new Date(0).getTime()`, host: makeFakeHost() })
    assert.deepEqual([okDate.status, okDate.value], ['completed', 0])
    const okId = await runWorkflow({ script: `${META('date-id')}return globalThis.Date === Date`, host: makeFakeHost() })
    assert.deepEqual([okId.status, okId.value], ['completed', true])
  })

  it('extractMeta accepts pure literal & braces in strings/comments; rejects dynamic/unclosed/spinning', () => {
    const { meta, body } = extractMeta('export const meta = { name: "n", description: "d", phases: [{ title: "P" }] }\nreturn meta.name')
    assert.ok(meta.name === 'n' && !body.trimStart().startsWith('export') && body.includes('const meta'))
    assert.equal(extractMeta('export const meta = { name: "a}b", description: "x /* { */ }", phases: [{ title: "p}q" }] }').meta.name, 'a}b')
    for (const bad of [
      'export const meta = { name: `a${1}`, description: "d" }',
      'export const meta = { name: x, description: "d" }',
      'export const meta = { name: f(), description: "d" }',
      'export const meta = { name: "n", description: "d"',
      'export const meta = { name: (() => { while (true) {} })(), description: "d" }',
    ]) assert.throws(() => extractMeta(bad), WorkflowMetaError)
  })
})

// --- meta.inputSchema 默认值补全 / 无参可运行判定 / 预设参数合并（纯边界函数） ---

describe('meta.inputSchema 默认值补全与预设参数合并', () => {
  const OBJECT_ARRAY_SCHEMA = {
    type: 'object',
    required: ['targets'],
    properties: {
      targets: {
        type: 'array',
        items: {
          type: ['object', 'string'], required: ['name'],
          properties: { name: { type: 'string' }, enabled: { type: 'boolean', default: true }, net: { type: 'object', properties: { port: { type: 'integer', default: 8080 } } } },
        },
      },
      cfg: { type: 'object', properties: { retries: { type: 'integer', default: 3 } } },
    },
  }

  it('对象数组已存在元素按 items.properties 补全默认值（嵌套对象递归），非对象元素原样保留且绝不新增元素；applyDefaults=false 不动', () => {
    const checked = validateWorkflowInputArgs(OBJECT_ARRAY_SCHEMA, { targets: [{ name: 'a' }, { name: 'b', enabled: false, net: {} }, 'raw'] })
    assert.ok(checked.ok)
    assert.deepEqual(checked.args, { targets: [{ name: 'a', enabled: true }, { name: 'b', enabled: false, net: { port: 8080 } }, 'raw'] })
    assert.deepEqual(validateWorkflowInputArgs(OBJECT_ARRAY_SCHEMA, { targets: [{ name: 'a' }] }, { applyDefaults: false }), { ok: true, args: { targets: [{ name: 'a' }] } })
  })

  it('items.properties 内非法 default 与缺 required 字段的数组 default 均在编译期拦截', () => {
    const badItemDefault = { type: 'object', properties: { targets: { type: 'array', items: { type: 'object', properties: { port: { type: 'integer', default: 'x' } } } } } }
    const verdict = validateWorkflowInputArgs(badItemDefault, {})
    assert.deepEqual([verdict.ok, verdict.ok ? '' : verdict.message.includes('.properties.targets.items.properties.port.default is invalid')], [false, true])
    const badArrayDefault = { type: 'object', properties: { targets: { type: 'array', default: [{ name: 'a' }], items: { type: 'object', required: ['name', 'host'], properties: { name: { type: 'string' }, host: { type: 'string' } } } } } }
    assert.equal(validateWorkflowInputArgs(badArrayDefault, {}).ok, false)
  })

  it('canRunWithoutArgs 与空参数校验同源：无 schema / required 带 default 为 true，default 触发 dependentRequired 或 required 无 default 为 false', () => {
    assert.equal(canRunWithoutArgs(undefined), true)
    assert.equal(canRunWithoutArgs({ type: 'object', required: ['mode'], properties: { mode: { type: 'string', default: 'fast' } } }), true)
    assert.equal(canRunWithoutArgs({ type: 'object', dependentRequired: { mode: ['tag'] }, properties: { mode: { type: 'string', default: 'fast' } } }), false)
    assert.equal(canRunWithoutArgs(OBJECT_ARRAY_SCHEMA), false)
  })

  it('mergeWorkflowArgs：仅显式 properties 的对象递归，数组/未声明键/null 整体替换，无 schema 退化为顶层浅合并，原型污染键与非 JSON 值带路径拒绝', () => {
    const schema = { type: 'object', properties: { webhook: { type: 'object', properties: { url: { type: 'string' }, retries: { type: 'integer' } } }, extra: { type: 'object' }, targets: { type: 'array' } } }
    const base = { webhook: { url: 'a', retries: 9 }, extra: { keep: 1 }, targets: [1], note: 'n' }
    const merged = mergeWorkflowArgs(base, { webhook: { url: 'b' }, extra: { only: 2 }, targets: [2], note: null }, schema)
    assert.deepEqual(merged, { ok: true, args: { webhook: { url: 'b', retries: 9 }, extra: { only: 2 }, targets: [2], note: null } })
    assert.deepEqual(mergeWorkflowArgs({ a: 1, nested: { x: 1 } }, { nested: { y: 2 } }, undefined), { ok: true, args: { a: 1, nested: { y: 2 } } })
    for (const [override, path] of [
      [JSON.parse('{"__proto__": {"polluted": true}}'), 'args.__proto__'],
      [{ webhook: { constructor: 1 } }, 'args.webhook.constructor'],
      [{ webhook: { url: undefined } }, 'args.webhook.url'],
    ] as const) {
      const verdict = mergeWorkflowArgs(base, override as Record<string, unknown>, schema)
      assert.deepEqual([verdict.ok, verdict.ok ? '' : verdict.message.includes(path)], [false, true])
    }
    assert.equal(({} as { polluted?: boolean }).polluted, undefined)
  })
})

// --- Abort / Infinite Loop / Suspend / Fatal Culprit Isolation ---

describe('workflow abort', () => {
  it('terminates async infinite loop and sync spin loop without hanging or leaking workers', async () => {
    const ac1 = new AbortController(), entered = deferred<void>()
    const h1 = makeFakeHost(), real = h1.spawnAgent.bind(h1)
    h1.spawnAgent = async (req) => { entered.resolve(); return real(req) }
    const p1 = runWorkflow({ script: `${META('spin')}while (true) { await agent("x") }`, host: h1, signal: ac1.signal, agentCap: 10 })
    await entered.promise; ac1.abort()
    const r1 = await p1
    assert.ok(r1.status === 'killed' || r1.status === 'failed')

    const ac2 = new AbortController()
    const p2 = runWorkflow({ script: `${META('spin-sync')}while (true) {}`, host: makeFakeHost(), signal: ac2.signal })
    setTimeout(() => ac2.abort(), 50)
    assert.equal((await p2).status, 'killed')
    assert.ok(Array.isArray((process as unknown as { _getActiveHandles: () => unknown[] })._getActiveHandles()))
  })

  it('abort settles blocking action as aborted; suspend keeps in-flight node running; fatal isolates sibling', async () => {
    // 1) blocking action aborted
    const ac1 = new AbortController(), actEntered = deferred<void>(), actRelease = deferred<void>()
    const hAct = makeFakeHost({ actionHandler: async () => { actEntered.resolve(); await actRelease.promise; return { ok: true } } })
    const pAct = runWorkflow({ script: `${META('abort-action')}return await action("p.deploy", { env: "prod" })`, host: hAct, signal: ac1.signal })
    await actEntered.promise; ac1.abort()
    const rAct = await pAct; actRelease.resolve()
    const nAct = rAct.nodes[0]!
    assert.deepEqual([rAct.status, rAct.nodes.length, nAct.kind, nAct.status, nAct.error], ['killed', 1, 'action', 'aborted', 'Workflow aborted.'])
    assert.ok(typeof nAct.settledAt === 'number' && (nAct.durationMs ?? -1) >= 0)

    // 2) suspended keeps running
    const ac2 = new AbortController(), agEntered = deferred<void>(), agRelease = deferred<void>()
    const hSus = makeFakeHost(), realSus = hSus.spawnAgent.bind(hSus)
    hSus.spawnAgent = async (req) => { agEntered.resolve(); await agRelease.promise; return realSus(req) }
    try {
      const pSus = runWorkflow({ script: `${META('suspend-keep')}return await agent("hang")`, host: hSus, signal: ac2.signal, isSuspended: () => true })
      await agEntered.promise; ac2.abort()
      const rSus = await pSus
      assert.deepEqual([rSus.status, rSus.nodes.length, rSus.nodes[0]!.status, rSus.nodes[0]!.settledAt], ['killed', 1, 'running', undefined])
    } finally { agRelease.resolve() }

    // 3) parallel fatal culprit isolation
    const sibEntered = deferred<void>(), sibRelease = deferred<void>()
    const hPar = makeFakeHost({ actionHandler: async () => ({ ok: true }) }), realPar = hPar.spawnAgent.bind(hPar)
    hPar.spawnAgent = async (req) => { sibEntered.resolve(); await sibRelease.promise; return realPar(req) }
    let rPar
    try {
      rPar = await runWorkflow({
        script: `${META('parallel-fatal')}return await parallel([() => agent("slow sibling"), () => action("p.write", {})])`,
        host: hPar,
        journal: { append: async (e) => { if (e.type === 'action_started') { await sibEntered.promise; throw new Error('disk full') } } },
      })
    } finally { sibRelease.resolve() }
    assert.equal(rPar.status, 'failed')
    const failedAct = rPar.nodes.find((n) => n.kind === 'action')!, abortedSib = rPar.nodes.find((n) => n.kind === 'agent')!
    assert.ok(failedAct.status === 'failed' && typeof failedAct.settledAt === 'number' && (failedAct.error ?? '').includes('workflow_action_uncertain'))
    assert.deepEqual([abortedSib.status, typeof abortedSib.settledAt, abortedSib.error], ['aborted', 'number', undefined])
  })
})

// --- Orchestration: pipeline / parallel / concurrency / caps ---

describe('workflow orchestration', { concurrent: true }, () => {
  it('pipeline has no per-stage barrier; parallel collapses failures to null', async () => {
    const events: string[] = [], fastDone = deferred<void>()
    const host = makeFakeHost({ agentResult: (p) => p }), real = host.spawnAgent.bind(host)
    host.spawnAgent = async (req) => {
      if (req.prompt.includes('slow')) await fastDone.promise
      events.push(`spawn:${req.prompt}`)
      const res = await real(req)
      if (req.prompt === 'fast:s1') fastDone.resolve()
      return res
    }
    const pipe = await runWorkflow({
      script: `${META('pipe')}return await pipeline(["fast", "slow", "fast2"], i => agent(i + ":s1"), async (prev) => prev + ":s2")`,
      host, concurrency: 4,
    })
    assert.deepEqual([pipe.status, pipe.value], ['completed', ['fast:s1:s2', 'slow:s1:s2', 'fast2:s1:s2']])
    assert.ok(events.indexOf('spawn:slow:s1') > events.indexOf('spawn:fast:s1'))

    const par = await runWorkflow({
      script: `${META('par')}return await parallel([() => agent("a"), () => { throw new Error("boom") }, () => agent("c")])`,
      host: makeFakeHost(), concurrency: 4,
    })
    assert.deepEqual([par.status, par.value], ['completed', ['ok:a', null, 'ok:c']])
  })

  it('enforces concurrency limit, fatal agentCap, and rejects non-positive/non-integer service caps', async (t) => {
    let running = 0, peak = 0
    const host = makeFakeHost(), real = host.spawnAgent.bind(host)
    host.spawnAgent = async (req) => { running++; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 20)); running--; return real(req) }
    const conc = await runWorkflow({ script: `${META('conc')}return (await parallel([1,2,3,4,5,6,7,8].map(i => () => agent("p" + i)))).length`, host, concurrency: 2 })
    assert.ok(conc.status === 'completed' && peak <= 2)

    const cap = await runWorkflow({ script: `${META('cap')}return await parallel([1,2,3].map(i => () => agent("c" + i)))`, host: makeFakeHost(), agentCap: 2 })
    assert.ok(cap.status === 'failed' && cap.error!.includes('cap'))

    const dir = createTempDir(t, 'wf-caps-')
    for (const opts of [{ concurrency: 0 }, { agentCap: -1 }, { agentCap: 0 }, { agentCap: 1.5 }]) {
      assert.throws(() => new WorkflowService({ dataDir: dir, host: makeServiceHost(), kv: createMemoryKvStore(), ...opts }), /正整数/)
    }
  })
})

// --- Schema, Gate & Agent Journal Replay ---

describe('workflow agent schema, gate & replay', { concurrent: true }, () => {
  const numSchema = '{ type: "object", properties: { a: { type: "number" } }, required: ["a"] }'

  it('validates schema (invalid -> null, valid -> parsed, non-object root -> failed)', async () => {
    const badJson = await runWorkflow({ script: `${META('s1')}return await agent("extract", { schema: ${numSchema} })`, host: makeFakeHost({ agentResult: () => 'not json' }) })
    assert.deepEqual([badJson.status, badJson.value], ['completed', null])

    const okJson = await runWorkflow({ script: `${META('s2')}return await agent("extract", { schema: ${numSchema} })`, host: makeFakeHost({ agentResult: () => '{"a":42}' }) })
    assert.deepEqual([okJson.status, okJson.value], ['completed', { a: 42 }])

    const badRoot = await runWorkflow({ script: `${META('s3')}await agent("x", { schema: { type: "string" } })`, host: makeFakeHost() })
    assert.ok(badRoot.status === 'failed' && badRoot.error!.includes('type: "object"'))
  })

  it('runs gate once via host.runGate; fails explicitly without runGate', async () => {
    let gateRuns = 0
    const host = makeFakeHost({ runGate: async (cmd) => { gateRuns++; return { ok: cmd === 'true', output: `gate:${cmd}` } } })
    const pass = await runWorkflow({ script: `${META('g1')}return await agent("g", { gate: "true" })`, host })
    assert.deepEqual([pass.status, pass.value, gateRuns], ['completed', 'ok:g', 1])

    const fail = await runWorkflow({ script: `${META('g2')}return await agent("g", { gate: "exit 1" })`, host })
    assert.deepEqual([fail.status, fail.value, gateRuns], ['completed', null, 2])
    assert.ok(fail.nodes.some((n) => n.kind === 'agent' && n.status === 'failed'))

    const noHost = await runWorkflow({ script: `${META('g3')}await agent("g", { gate: "true" })`, host: makeFakeHost() })
    assert.ok(noHost.status === 'failed' && noHost.error!.includes('cannot run gate'))
  })

  it('agent journal replays prefix, breaks on prompt/schema mismatch, and rejects inconsistent resumed mark', async () => {
    const entries: WorkflowJournalEntry[] = []
    await runWorkflow({
      script: `${META('j1')}return [await agent("one"), await agent("two")]`, host: makeFakeHost(),
      journal: { append: (e) => { if (e.type === 'agent') entries.push(jEntry(entries.length, e)) } },
    })
    assert.equal(entries.length, 2)

    const runWithSpawns = async (script: string, jEntries: WorkflowJournalEntry[], agentResult?: () => string) => {
      let spawns = 0
      const h = makeFakeHost(agentResult ? { agentResult } : {}), real = h.spawnAgent.bind(h)
      h.spawnAgent = async (req) => { spawns++; return real(req) }
      const res = await runWorkflow({ script, host: h, journal: { entries: jEntries, append: () => {} } })
      return { res, spawns }
    }

    const hit = await runWithSpawns(`${META('j1')}return [await agent("one"), await agent("two")]`, [...entries])
    assert.deepEqual([hit.res.status, hit.spawns, hit.res.value], ['completed', 0, ['ok:one', 'ok:two']])

    const miss = await runWithSpawns(`${META('j1')}return [await agent("CHANGED"), await agent("two")]`, [...entries])
    assert.deepEqual([miss.res.status, miss.spawns, miss.res.value], ['completed', 2, ['ok:CHANGED', 'ok:two']])

    const badSchema = await runWithSpawns(
      `${META('j2')}return await agent("p", { schema: ${numSchema} })`,
      [jEntry(0, { type: 'agent', index: 0, key: agentJournalKey({ prompt: 'p' }), scopePath: 'root', scopeCallIndex: 0, ok: true, text: 'not-json' })],
      () => '{"a":1}',
    )
    assert.deepEqual([badSchema.res.status, badSchema.spawns, badSchema.res.value], ['completed', 1, { a: 1 }])

    const forged = await runWithSpawns(
      `${META('j3')}return await agent("p")`,
      [jEntry(0, { type: 'agent', index: 0, key: agentJournalKey({ prompt: 'p' }), scopePath: 'root', scopeCallIndex: 0, ok: true, text: 'x', resumed: true })],
    )
    assert.deepEqual([forged.res.status, forged.res.value, forged.spawns, forged.res.replayedCount], ['completed', 'ok:p', 1, 0])
  })
})

// --- Action Primitive & Journal ---

describe('workflow action primitive', { concurrent: true }, () => {
  it('replays completed actions, distinguishes idempotent vs non-idempotent mismatch, and guards suffixes', async () => {
    // 1) side-effect replay
    const { host: h1, getCount: c1 } = makeCountingActionHost()
    const appends: JournalWriteInput[] = []
    const r1 = await runWorkflow({ script: `${META('a1')}return await action("p.echo", { x: 1 })`, host: h1, journal: { append: (e) => { appends.push(e) } } })
    assert.deepEqual([r1.status, c1()], ['completed', 1])
    const r2 = await runWorkflow({ script: `${META('a1')}return await action("p.echo", { x: 1 })`, host: h1, journal: { entries: appends.map((e, i) => jEntry(i, e)), append: () => {} } })
    assert.deepEqual([r2.status, c1(), r2.value], ['completed', 1, { n: 1 }])

    // 2) changed input: idempotent runs live, non-idempotent fails uncertain
    const kEcho = actionJournalKey('p.echo', { x: 1 })
    const idemHost = makeCountingActionHost()
    const idemRes = await runWorkflow({
      script: `${META('a2')}return await action("p.echo", { x: 999 }, { idempotent: true })`, host: idemHost.host,
      journal: { entries: [jEntry(0, { type: 'action_started', index: 0, key: kEcho, scopePath: 'root', scopeCallIndex: 0, idempotent: true }), jEntry(1, { type: 'action', index: 0, key: kEcho, scopePath: 'root', scopeCallIndex: 0, ok: true, result: { n: 1 }, idempotent: true })], append: () => {} },
    })
    assert.deepEqual([idemRes.status, idemHost.getCount(), idemRes.value], ['completed', 1, { n: 1 }])

    const nonIdemHost = makeCountingActionHost()
    const nonIdemRes = await runWorkflow({
      script: `${META('a2-ni')}return await action("p.echo", { x: 999 })`, host: nonIdemHost.host,
      journal: { entries: [jEntry(0, { type: 'action_started', index: 0, key: kEcho, scopePath: 'root', scopeCallIndex: 0 }), jEntry(1, { type: 'action', index: 0, key: kEcho, scopePath: 'root', scopeCallIndex: 0, ok: true, result: { n: 1 } })], append: () => {} },
    })
    assert.ok(nonIdemRes.status === 'failed' && nonIdemHost.getCount() === 0 && /workflow_action_uncertain/.test(nonIdemRes.error ?? ''))

    // 3) failed idempotent + non-idempotent suffix rejected; all-idempotent suffix retries live
    const k0 = actionJournalKey('p.idem', {}), k1 = actionJournalKey('p.non_idem', {})
    const blockHost = makeCountingActionHost()
    const blocked = await runWorkflow({
      script: `${META('s-blk')}return [await action("p.idem", {}, { idempotent: true }), await action("p.non_idem", {})]`, host: blockHost.host,
      journal: { entries: [
        jEntry(0, { type: 'action_started', index: 0, key: k0, scopePath: 'root', scopeCallIndex: 0, idempotent: true }),
        jEntry(1, { type: 'action', index: 0, key: k0, scopePath: 'root', scopeCallIndex: 0, ok: false, error: 'temp', idempotent: true }),
        jEntry(2, { type: 'action_started', index: 1, key: k1, scopePath: 'root', scopeCallIndex: 1 }),
        jEntry(3, { type: 'action', index: 1, key: k1, scopePath: 'root', scopeCallIndex: 1, ok: true, result: { sent: true } }),
      ], append: () => {} },
    })
    assert.ok(blocked.status === 'failed' && blockHost.getCount() === 0 && /workflow_action_uncertain/.test(blocked.error ?? ''))

    // 4) fatal replay conflict cannot be caught or bypassed
    for (const body of ['try { await action("p.read", {}) } catch {} return await action("p.write", {})', 'return await parallel([() => action("p.read", {}), () => action("p.write", {})])']) {
      const ch = makeCountingActionHost()
      const r = await runWorkflow({
        script: META('fatal-guard') + body, host: ch.host,
        journal: { entries: [
          jEntry(0, { type: 'action', index: 0, key: actionJournalKey('p.read', {}), scopePath: 'root', scopeCallIndex: 0, ok: false, idempotent: true }),
          jEntry(1, { type: 'action', index: 1, key: actionJournalKey('p.write', {}), scopePath: 'root', scopeCallIndex: 1, ok: true, result: {} }),
        ], append: () => {} },
      })
      assert.ok(r.status === 'failed' && /workflow_action_uncertain/.test(r.error ?? '') && ch.getCount() === 0)
    }

    // 5) all-idempotent suffix retries live
    const calls: string[] = []
    const allIdem = await runWorkflow({
      script: `${META('all-idem')}return [await action("p.i0", {}, { idempotent: true }), await action("p.i1", {}, { idempotent: true })]`,
      host: makeFakeHost({ actionHandler: (id) => { calls.push(id); return { id } } }),
      journal: { entries: [
        jEntry(0, { type: 'action_started', index: 0, key: actionJournalKey('p.i0', {}), scopePath: 'root', scopeCallIndex: 0, idempotent: true }),
        jEntry(1, { type: 'action', index: 0, key: actionJournalKey('p.i0', {}), scopePath: 'root', scopeCallIndex: 0, ok: false, error: 'retry', idempotent: true }),
        jEntry(2, { type: 'action_started', index: 1, key: actionJournalKey('p.i1', {}), scopePath: 'root', scopeCallIndex: 1, idempotent: true }),
        jEntry(3, { type: 'action', index: 1, key: actionJournalKey('p.i1', {}), scopePath: 'root', scopeCallIndex: 1, ok: true, result: { id: 'p.i1' }, idempotent: true }),
      ], append: () => {} },
    })
    assert.deepEqual([allIdem.status, calls, allIdem.value], ['completed', ['p.i0', 'p.i1'], [{ id: 'p.i0' }, { id: 'p.i1' }]])
  })

  it('action journal write failures (started, terminal, replay bookkeeping) are fatal; agent write failures surface in journalIoErrors', async () => {
    const sFail = await runWorkflow({
      script: `${META('a3')}return await action("p.echo", { x: 1 })`, host: makeCountingActionHost().host,
      journal: { append: async (e) => { if (e.type === 'action_started') throw new Error('disk full') } },
    })
    assert.ok(sFail.status === 'failed' && sFail.error!.includes('workflow_action_uncertain'))

    const termHost = makeCountingActionHost()
    let started = false
    const tFail = await runWorkflow({
      script: `${META('a4')}return await action("p.echo", { x: 1 })`, host: termHost.host,
      journal: { append: async (e) => { if (e.type === 'action_started') { started = true; return } if (e.type === 'action' && started) throw new Error('disk full') } },
    })
    assert.ok(tFail.status === 'failed' && tFail.error!.includes('workflow_action_uncertain') && tFail.error!.includes('side effect may have happened') && termHost.getCount() === 1)

    const repHost = makeCountingActionHost(), k = actionJournalKey('p.echo', { x: 1 })
    const rFail = await runWorkflow({
      script: `${META('a-rep')}return await action("p.echo", { x: 1 })`, host: repHost.host,
      journal: {
        entries: [jEntry(0, { type: 'action_started', index: 0, key: k, scopePath: 'root', scopeCallIndex: 0 }), jEntry(1, { type: 'action', index: 0, key: k, scopePath: 'root', scopeCallIndex: 0, ok: true, result: { n: 1 } })],
        append: async () => { throw new Error('disk full') },
      },
    })
    const repNode = rFail.nodes.find((n) => n.kind === 'action')
    assert.ok(rFail.status === 'failed' && rFail.error!.includes('replay bookkeeping failed') && repHost.getCount() === 0 && repNode?.status === 'failed' && (repNode.error ?? '').includes('replay bookkeeping failed'))

    const agErr = await runWorkflow({
      script: `${META('j-ag-io')}return await agent("one")`, host: makeFakeHost(),
      journal: { append: async (e) => { if (e.type === 'agent') throw new Error('agent journal io boom') } },
    })
    assert.ok(agErr.status === 'completed' && agErr.value === 'ok:one' && (agErr.journalIoErrors ?? []).some((m) => m.includes('agent journal io boom')))
    const agClean = await runWorkflow({ script: `${META('j-ag-ok')}return await agent("one")`, host: makeFakeHost(), journal: { append: () => {} } })
    assert.deepEqual([agClean.status, agClean.journalIoErrors], ['completed', undefined])
  })

  it('action input/error/withMeta/parallel, shared index+semaphore, abort queue, preflight & opts validation', async () => {
    // undefined input -> {}
    const undef = makeCountingActionHost()
    const rUndef = await runWorkflow({ script: `${META('a5')}return typeof (await action("p.echo", undefined))`, host: undef.host })
    assert.deepEqual([rUndef.status, undef.getCount()], ['completed', 1])

    // failure: direct throws, withMeta structured, parallel absorbs
    const failHost = makeFakeHost({ actionHandler: () => { throw new Error('boom') } })
    const dFail = await runWorkflow({ script: `${META('a6')}return await action("p.bad", {})`, host: failHost, journal: { append: () => {} } })
    assert.ok(dFail.status === 'failed' && /boom/.test(dFail.error ?? ''))
    const mFail = await runWorkflow({ script: `${META('a6m')}return await action.withMeta("p.bad", {})`, host: failHost, journal: { append: () => {} } })
    assert.deepEqual([mFail.status, mFail.value], ['completed', { ok: false, output: null, error: 'boom' }])
    const pFail = await runWorkflow({ script: `${META('a6p')}return await parallel([() => action("p.bad", {})])`, host: failHost, journal: { append: () => {} } })
    assert.deepEqual([pFail.status, pFail.value], ['completed', [null]])

    // shared index space & concurrency semaphore
    let inFlight = 0, maxInFlight = 0
    const semHost = makeFakeHost({ spawnDelayMs: 40, actionHandler: async () => { inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); await new Promise((r) => setTimeout(r, 40)); inFlight--; return { ok: true } } })
    const realSpawn = semHost.spawnAgent.bind(semHost)
    semHost.spawnAgent = async (req) => { inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); try { return await realSpawn(req) } finally { inFlight-- } }
    const semRes = await runWorkflow({
      script: `${META('mixed')}const a=agent("1"), b=action("p.e",{}), c=agent("2"), d=action("p.e2",{}); return [await a, await b, await c, await d]`,
      host: semHost, concurrency: 2, journal: { append: () => {} },
    })
    assert.ok(semRes.status === 'completed' && maxInFlight === 2)
    assert.deepEqual(semRes.nodes.map((n) => n.id), ['agent-0', 'action-1', 'agent-2', 'action-3'])

    // aborted workflow skips queued actions/agents
    let qAct = 0, qAg = 0
    const ac = new AbortController()
    const qHost = makeFakeHost({ actionHandler: async (id) => { qAct++; if (id === 'p.slow') { ac.abort(); await new Promise((r) => setTimeout(r, 50)) } return { ok: true } } })
    const rSpawn = qHost.spawnAgent.bind(qHost)
    qHost.spawnAgent = async (req) => { qAg++; return rSpawn(req) }
    const qRes = await runWorkflow({ script: `${META('aq')}const a=action("p.slow",{}),b=action("p.q",{}),c=agent("q"); return [await a,await b,await c]`, host: qHost, concurrency: 1, signal: ac.signal })
    assert.deepEqual([qRes.status, qAct, qAg], ['killed', 1, 0])

    // prepareAction pre-flight rejection
    let prepCalls = 0
    const prepAppends: JournalWriteInput[] = []
    const prepHost = makeCountingActionHost({ prepareAction: (id) => { prepCalls++; throw new Error(`Pre-flight rejection for ${id}`) } })
    const prepRes = await runWorkflow({ script: `${META('prep')}return await action("p.bad", { x: 1 })`, host: prepHost.host, journal: { append: (e) => { prepAppends.push(e) } } })
    assert.ok(prepRes.status === 'failed' && prepHost.getCount() === 0 && prepCalls === 1 && /Pre-flight rejection for p\.bad/.test(prepRes.error ?? ''))
    assert.equal(prepAppends.some((e) => e.type === 'action_started'), false)
    assert.deepEqual([prepAppends.length, prepAppends[0]?.type, (prepAppends[0] as { ok?: boolean }).ok, (prepAppends[0] as { idempotent?: boolean }).idempotent], [1, 'action', false, true])
    const pPath = tmpJournalPath('prep-fail.jsonl'), pw = new JournalWriter(pPath)
    for (const l of prepAppends) await pw.append(l)
    await pw.close()
    assert.deepEqual([readJournal(pPath).actionUncertain, readJournal(pPath).failedActions], [false, 0])

    // opts validation & idempotent replay semantics
    const optHost = makeCountingActionHost({ prepareAction: async (actionId) => ({ pluginId: 'p', actionId, idempotent: true }) })
    const optAppends: JournalWriteInput[] = []
    const optOk = await runWorkflow({
      script: `${META('opts')}phase("init-phase")\nreturn await action("p.echo", { k: "v" }, { label: "custom-label", phase: "override-phase", idempotent: true })`,
      host: optHost.host, journal: { append: (e) => { optAppends.push(e) } },
    })
    assert.deepEqual([optOk.status, optOk.nodes.find((n) => n.kind === 'action')?.label, optOk.nodes.find((n) => n.kind === 'action')?.phaseTitle], ['completed', 'custom-label', 'override-phase'])
    const optReplay = await runWorkflow({
      script: `${META('opts')}phase("init-phase")\nreturn await action("p.echo", { k: "v" }, { label: "custom-label", phase: "override-phase", idempotent: true })`,
      host: optHost.host, journal: { entries: optAppends.map((e, i) => jEntry(i, e)), append: () => {} },
    })
    assert.deepEqual([optReplay.status, optHost.getCount(), optReplay.replayedCount], ['completed', 1, 1])

    const badKey = await runWorkflow({ script: `${META('bk')}await action("p.echo", {}, { unknownKey: true })\nreturn 1`, host: optHost.host })
    assert.ok(badKey.status === 'failed' && /action\(\) unknown option 'unknownKey'/.test(badKey.error ?? ''))
    const badIdem = await runWorkflow({ script: `${META('bi')}await action("p.echo", {}, { idempotent: "true" })\nreturn 1`, host: optHost.host })
    assert.ok(badIdem.status === 'failed' && /action\(\) opts\.idempotent must be a boolean/.test(badIdem.error ?? ''))
  })
})

// --- Journal Writer / Reader / JournalReplay ---

describe('journal writer and reader', () => {
  const writeAndRead = async (name: string, entries: JournalWriteInput[], rawAppend?: string) => {
    const path = tmpJournalPath(name), w = new JournalWriter(path)
    for (const e of entries) await w.append(e)
    await w.close()
    if (rawAppend !== undefined) writeFileSync(path, rawAppend, { flag: 'a' })
    return readJournal(path)
  }

  const ag = (i: number, text = 'a'): JournalWriteInput => ({ type: 'agent', index: i, key: `k${i}`, scopePath: 'root', scopeCallIndex: i, ok: true, text })
  const st = (i: number, idempotent?: true): JournalWriteInput => ({ type: 'action_started', index: i, key: `k${i}`, scopePath: 'root', scopeCallIndex: i, ...(idempotent ? { idempotent } : {}) })
  const ac = (i: number, ok: boolean, idempotent?: true): JournalWriteInput => ({ type: 'action', index: i, key: `k${i}`, scopePath: 'root', scopeCallIndex: i, ok, ...(ok ? { result: { r: 1 } } : { error: 'err' }), ...(idempotent ? { idempotent } : {}) })

  it.each([
    { name: 'reads back written lines in seq order', file: 'ok.jsonl', entries: [ag(0), st(1), ac(1, true)], uncertain: false, ioErrors: 0, entryTypes: ['agent', 'action_started', 'action'] },
    { name: 'dangling action_started at tail is uncertain', file: 'dangling.jsonl', entries: [ag(0), st(1)], uncertain: true },
    { name: 'dangling action_started mid-journal is uncertain', file: 'dangling-mid.jsonl', entries: [st(1), ag(0, 'after')], uncertain: true },
    { name: 'failed action ok:false is uncertain', file: 'failed-act.jsonl', entries: [st(0), ac(0, false)], uncertain: true, failedActions: 1 },
    { name: 'corrupt terminal line after action is uncertain', file: 'corrupt.jsonl', entries: [st(0)], rawAppend: '{"v":1,"seq":1,"type":"acti', uncertain: true },
    { name: 'unknown-type line is uncertain', file: 'unknown.jsonl', entries: [ag(0)], rawAppend: `${JSON.stringify({ v: 1, seq: 1, type: 'gate', index: 1, key: 'kx', ok: true })}\n`, uncertain: true, minIoErrors: 1 },
    { name: 'truncated agent-only tail stays replayable', file: 'agenttail.jsonl', entries: [ag(0)], rawAppend: '{"type":"agent","index":0,"key":"k0","ok":tr', uncertain: false, minIoErrors: 1, entryTypes: ['agent'] },
    { name: 'dangling idempotent action_started is safe', file: 'idem-dang.jsonl', entries: [ag(0), st(1, true)], uncertain: false },
    { name: 'failed idempotent action is safe with failedActions=0', file: 'idem-fail.jsonl', entries: [st(0, true), ac(0, false, true)], uncertain: false, failedActions: 0 },
    { name: 'idempotent:false is corrupt uncertain', file: 'idem-bad.jsonl', entries: [], rawAppend: '{"v":1,"seq":0,"type":"action_started","index":0,"key":"k0","scopePath":"root","scopeCallIndex":0,"idempotent":false}\n', uncertain: true },
  ])('$name', async ({ file, entries, rawAppend, uncertain, ioErrors, minIoErrors, failedActions, entryTypes }) => {
    const r = await writeAndRead(file, entries, rawAppend)
    assert.equal(r.actionUncertain, uncertain)
    if (ioErrors !== undefined) assert.equal(r.ioErrors, ioErrors)
    if (minIoErrors !== undefined) assert.ok(r.ioErrors >= minIoErrors)
    if (failedActions !== undefined) assert.equal(r.failedActions, failedActions)
    if (entryTypes !== undefined) assert.deepEqual(r.entries.map((e) => e.type), entryTypes)
  })

  it('EISDIR/ENOENT, unopenable writer, and JournalReplay idempotent overwrite vs duplicate rejection', async () => {
    const eisdir = tmpJournalPath('eisdir.jsonl')
    mkdirSync(eisdir, { recursive: true })
    assert.deepEqual([readJournal(eisdir).actionUncertain, readJournal(eisdir).readFailed?.code], [true, 'EISDIR'])
    const miss = readJournal(join(tmpJournalPath('miss-dir'), 'nope.jsonl'))
    assert.deepEqual([miss.actionUncertain, miss.missing, miss.entries.length, miss.readFailed], [false, true, 0, undefined])

    const badWriter = new JournalWriter('/proc/definitely/not/writable.jsonl')
    await badWriter.append(ag(0))
    assert.ok(badWriter.agentIoErrors >= 1)
    await assert.rejects(() => badWriter.append(st(1)), /workflow journal/i)

    const over = await writeAndRead('idem-over.jsonl', [
      { type: 'action', index: 0, key: 'k-pre', scopePath: 'root', scopeCallIndex: 0, ok: false, error: 'pre', idempotent: true },
      { type: 'action', index: 0, key: 'k-v1', scopePath: 'root', scopeCallIndex: 0, ok: true, result: 'v1', idempotent: true },
      { type: 'action', index: 0, key: 'k-v2', scopePath: 'root', scopeCallIndex: 0, ok: true, result: 'v2', idempotent: true },
    ])
    assert.equal(over.actionUncertain, false)
    const hit = new JournalReplay(over.entries).match({ scopePath: 'root', scopeCallIndex: 0 }, 'k-v2', 'action')
    assert.ok(hit.hit && hit.entry?.type === 'action' && hit.entry.result === 'v2')
    assert.equal(new JournalReplay(over.entries).match({ scopePath: 'root', scopeCallIndex: 0 }, 'k-v1', 'action').hit, false)

    for (const dup of [
      [jEntry(0, { type: 'action', index: 0, key: 'k0', scopePath: 'root', scopeCallIndex: 0, ok: true, result: 'a' }), jEntry(1, { type: 'action', index: 0, key: 'k0', scopePath: 'root', scopeCallIndex: 0, ok: true, result: 'b' })],
      [jEntry(0, { type: 'agent', index: 0, key: 'ak0', scopePath: 'root', scopeCallIndex: 0, attempt: 1, ok: true, text: 'a' }), jEntry(1, { type: 'agent', index: 0, key: 'ak0', scopePath: 'root', scopeCallIndex: 0, attempt: 1, ok: true, text: 'b' })],
    ]) assert.throws(() => new JournalReplay(dup), /workflow_action_uncertain: duplicate journal coordinate/)
  })
})

// --- WorkflowService ---

function makeFailingFlushStore(failAfter: number): WorkflowKvStore<RunHeader> {
  const inner = createMemoryKvStore<RunHeader>()
  let flushes = 0
  return { ...inner, async flush() { if (++flushes > failAfter) throw new Error('simulated store flush failure'); await inner.flush() } }
}

function makeServiceHost(options: { actionFail?: boolean } = {}) {
  let actionCount = 0
  const spawns: Array<Record<string, unknown>> = [], aborted: number[] = []
  return {
    ...makeWorkflowServiceHost({
      spawnAgent: async (req) => { spawns.push(req as unknown as Record<string, unknown>); return req.schema === undefined ? `text:${req.prompt}` : { structured: true } },
      invokeAction: async (_p, _a, input) => { actionCount++; if (options.actionFail) throw new Error('action boom'); return { ok: true, n: actionCount, input } },
      listActions: () => [
        { pluginId: 'builtin:demo', id: 'update.memory', description: '', inputSchema: {}, outputSchema: {} },
        { pluginId: 'other', id: 'update.memory', description: '', inputSchema: {}, outputSchema: {} },
      ],
      getConversation: (id) => makeConversationSummary({ id, profileId: 'default', model: 'x/y', createdAt: 0, updatedAt: 0 }),
      abortConversationGuarded: async (id) => { aborted.push(id) },
    }),
    spawns, aborted, actionCount: () => actionCount,
  }
}

describe('WorkflowService', { concurrent: true }, () => {
  let dataDir = ''
  beforeAll(async () => { dataDir = await makeTempDir('wf-service-') })
  afterAll(async () => { if (dataDir) await cleanupDir(dataDir) })

  const openSvc = (t: TestContext, opts?: { dir?: string; host?: WorkflowServiceHost; kv?: WorkflowKvStore<RunHeader>; concurrency?: number; autoRecoverOnRestart?: boolean; redact?: (s: string) => string; noAutoClose?: boolean }) => {
    const host = (opts?.host ?? makeServiceHost()) as ReturnType<typeof makeServiceHost>
    const kv = opts?.kv ?? createMemoryKvStore<RunHeader>()
    const service = new WorkflowService({
      dataDir: opts?.dir ?? dataDir, host, kv,
      ...(opts?.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
      ...(opts?.autoRecoverOnRestart !== undefined ? { autoRecoverOnRestart: opts.autoRecoverOnRestart } : {}),
      ...(opts?.redact ? { redact: opts.redact } : {}),
    })
    if (!opts?.noAutoClose) t.onTestFinished(() => service.close())
    return { service, host, kv }
  }

  it('standalone vs conversation target, run/wait, bad meta, ambiguous vs qualified action, and progress persistence', async (t) => {
    const { service, kv } = openSvc(t)
    const standalone = await service.run({ script: `${META('sa')}return 1` })
    assert.deepEqual([standalone.conversationId, await service.wait(standalone.id)], [undefined, 1])
    await assertRejectsCode(() => service.run({ resumeFromRunId: standalone.id, conversationId: 1 }), 'validation_error', 400, /目标不匹配/)

    const conv = await service.run({ script: `${META('rt')}return 2`, conversationId: 2 })
    assert.deepEqual([conv.status, conv.conversationId, await service.wait(conv.id), service.getRun(conv.id).status], ['running', 2, 2, 'completed'])
    const resumed = await service.run({ resumeFromRunId: conv.id })
    assert.equal(resumed.conversationId, 2)
    await service.wait(resumed.id)
    await assertRejectsCode(() => service.run({ resumeFromRunId: conv.id, conversationId: 1 }), 'validation_error', 400, /目标不匹配/)

    const badMeta = await service.run({ conversationId: 1, script: 'export const meta = { name: `bad${1}`, description: "d" }\nreturn 1' })
    await service.wait(badMeta.id)
    assert.ok(service.getRun(badMeta.id).status === 'failed' && kv.get(badMeta.id)!.status === 'failed' && (service.getRun(badMeta.id).error?.length ?? 0) > 0)

    const amb = await service.run({ conversationId: 1, script: `${META('amb')}return await action("update.memory", {})` })
    await service.wait(amb.id)
    const ambNode = service.getRun(amb.id).nodes?.find((n) => n.kind === 'action')
    assert.ok(service.getRun(amb.id).status === 'failed' && ambNode?.status === 'failed' && (ambNode.error ?? '').includes('命中多个插件'))

    const qual = await service.run({ conversationId: 1, script: `${META('qual')}return await action("builtin:demo.update.memory", {})` })
    assert.deepEqual(await service.wait(qual.id), { ok: true, n: 1, input: {} })

    const prog = await service.run({ conversationId: 1, script: `${META('prog')}phase("working")\nlog("step one")\nawait agent("slow")\nreturn 1` })
    await service.wait(prog.id)
    const kinds = (readRunDetail(dataDir, prog.id).progress ?? []).map((p) => p.kind)
    assert.ok(kinds.includes('phase') && kinds.includes('log'))
  })

  it('store flush failures (failAfter=1 and failAfter=0) reject cleanly without dangling state', async (t) => {
    const s1 = openSvc(t, { kv: makeFailingFlushStore(1), noAutoClose: true }).service
    const sum = await s1.run({ conversationId: 1, script: `${META('f1')}return 42` })
    await assert.rejects(() => s1.wait(sum.id), /simulated store flush failure/)
    assert.ok(existsSync(runDetailPath(dataDir, sum.id)))
    await assert.rejects(() => s1.close(), /simulated store flush failure/)

    const s0 = openSvc(t, { kv: makeFailingFlushStore(0), noAutoClose: true }).service
    await assert.rejects(() => s0.run({ conversationId: 1, script: `${META('f0')}return 1` }), /simulated store flush failure/)
    await assert.rejects(() => s0.abort('wf_nonexistent0000'), /does not exist/)
    await assert.rejects(() => s0.close(), /simulated store flush failure/)
  })

  it('abort awaits child conversation abort, marks non-idempotent action uncertain, and settles queued nodes as resumable', async (t) => {
    // 1) child conversation abort
    const spEntered = deferred<void>(), spRelease = deferred<void>()
    let spawned = 0, childId = 0
    const h1 = makeServiceHost(), r1 = h1.spawnAgent.bind(h1)
    h1.spawnAgent = async (req) => { childId = 100 + ++spawned; req.onResolved?.({ conversationId: childId }); spEntered.resolve(); await spRelease.promise; return r1(req) }
    const { service: s1 } = openSvc(t, { host: h1 })
    const run1 = await s1.run({ conversationId: 1, script: `${META('ab1')}return await agent("hang")` })
    await spEntered.promise; await s1.abort(run1.id); spRelease.resolve()
    const f1 = s1.getRun(run1.id)
    assert.deepEqual([spawned, f1.status, f1.resumable, f1.nonResumableCode, f1.nodes?.[0]?.status, f1.nodes?.[0]?.error, h1.aborted], [1, 'aborted', true, undefined, 'aborted', 'Workflow aborted.', [childId]])
    assert.ok(typeof f1.nodes?.[0]?.settledAt === 'number' && (f1.nodes?.[0]?.durationMs ?? -1) >= 0)

    // 2) in-flight non-idempotent action -> workflow_action_uncertain
    const actEntered = deferred<void>(), actRelease = deferred<void>()
    const h2 = makeServiceHost()
    h2.invokeAction = async () => { actEntered.resolve(); await actRelease.promise; return { ok: true } }
    const { service: s2, kv: kv2 } = openSvc(t, { host: h2 })
    const run2 = await s2.run({ conversationId: 1, script: `${META('ab2')}return await action("builtin:demo.update.memory", { step: "docker-up" })` })
    await actEntered.promise; await s2.abort(run2.id); actRelease.resolve()
    const hdr2 = kv2.get(run2.id)!, det2 = readRunDetail(dataDir, run2.id), ins2 = s2.getRun(run2.id)
    for (const nodes of [hdr2.nodes, det2.nodes, ins2.nodes]) {
      assert.ok(nodes?.length === 1 && nodes[0]!.kind === 'action' && nodes[0]!.status === 'aborted' && typeof nodes[0]!.settledAt === 'number' && (nodes[0]!.durationMs ?? -1) >= 0 && nodes[0]!.error === 'Workflow aborted.')
    }
    assert.deepEqual([hdr2.status, hdr2.resumable, hdr2.nonResumableCode, ins2.resumable, ins2.nonResumableCode], ['aborted', false, 'workflow_action_uncertain', false, 'workflow_action_uncertain'])

    // 3) idempotent + queued parallel nodes -> resumable=true & resume succeeds
    const qEntered = deferred<void>(), qRelease = deferred<void>()
    let blockFirst = true, cnt = 0
    const h3 = makeServiceHost()
    h3.spawnAgent = async (req) => { cnt++; if (blockFirst) { qEntered.resolve(); await qRelease.promise } return `ok:${req.prompt}:${cnt}` }
    const { service: s3 } = openSvc(t, { host: h3, concurrency: 1 })
    const run3 = await s3.run({
      conversationId: 1,
      script: `${META('ab3')}const pre = await action("builtin:demo.update.memory", {}, { idempotent: true })\nreturn { pre, pair: await parallel([() => agent("first"), () => agent("second")]) }`,
    })
    await qEntered.promise
    for (let i = 0; i < 100; i++) {
      const ns = s3.getRun(run3.id).nodes ?? []
      if (ns.length === 3 && ns[1]?.status === 'running' && ns[2]?.status === 'pending') break
      await new Promise((r) => setTimeout(r, 10))
    }
    await s3.abort(run3.id); qRelease.resolve()
    const ab3 = s3.getRun(run3.id)
    assert.deepEqual([ab3.status, ab3.resumable, ab3.nonResumableCode, ab3.nodes?.length, ab3.nodes?.[0]?.status], ['aborted', true, undefined, 3, 'done'])
    assert.ok(ab3.nodes![1]!.status === 'aborted' && (ab3.nodes![1]!.durationMs ?? -1) >= 0 && ab3.nodes![1]!.error === 'Workflow aborted.')
    assert.deepEqual([ab3.nodes![2]!.status, ab3.nodes![2]!.durationMs, ab3.nodes![2]!.error], ['aborted', undefined, 'Workflow aborted.'])

    blockFirst = false
    const res3 = await s3.run({ resumeFromRunId: run3.id })
    assert.equal(((await s3.wait(res3.id)) as { pre: { n: number } }).pre.n, 1)
    assert.deepEqual([s3.getRun(res3.id).status, s3.getRun(run3.id).resumable, s3.getRun(run3.id).nonResumableCode], ['completed', false, undefined])
  })

  it('resumeFromRunId: replays agents, rejects uncertain/failed-action/unreadable journals, surfaces corrupt ioErrors, preserves args', async (t) => {
    const { service, host, kv } = openSvc(t)
    const first = await service.run({ conversationId: 1, script: `${META('svc5')}return await agent(args.topic)`, args: { topic: 'hello' } })
    await service.wait(first.id)
    assert.equal(service.getRun(first.id).result, 'text:hello')

    // corrupt-but-safe agent tail surfaces journalIoErrors while replaying
    const h1 = kv.get(first.id) as Extract<RunHeader, { kind: 'workflow' }>
    appendFileSync(h1.journalPath, '{"type":"agent","index":9,"key":"k9","ok":tr')
    const resumed = await service.run({ resumeFromRunId: first.id })
    assert.equal(resumed.status, 'running')
    await service.wait(resumed.id)
    assert.deepEqual([host.spawns.length, service.getRun(resumed.id).result], [1, 'text:hello'])
    assert.ok((service.getRun(resumed.id).journalIoErrors ?? []).some((m) => m.includes('corrupt/unreadable line')))
    assert.ok((kv.get(resumed.id)!.journalIoErrors ?? []).some((m) => m.includes('corrupt/unreadable line')))

    // override args spawns anew
    const changed = await service.run({ resumeFromRunId: resumed.id, args: { topic: 'changed' } })
    await service.wait(changed.id)
    assert.deepEqual([host.spawns.length, service.getRun(changed.id).result], [2, 'text:changed'])

    // uncertain journal (dangling action_started) rejects
    const hCh = kv.get(changed.id) as Extract<RunHeader, { kind: 'workflow' }>
    appendFileSync(hCh.journalPath, `${JSON.stringify({ v: 1, seq: 999, type: 'action_started', index: 5, key: 'zz', scopePath: 'root', scopeCallIndex: 5 })}\n`)
    await assertRejectsCode(() => service.run({ resumeFromRunId: changed.id }), 'workflow_action_uncertain')

    // unreadable journal (EISDIR) rejects with journal_read_failed
    const uRun = await service.run({ conversationId: 1, script: `${META('unr')}return await agent("one")` })
    await service.wait(uRun.id)
    const uHdr = kv.get(uRun.id) as Extract<RunHeader, { kind: 'workflow' }>
    const spawnsBefore = host.spawns.length
    rmSync(uHdr.journalPath); mkdirSync(uHdr.journalPath)
    try {
      await assertRejectsCode(() => service.run({ resumeFromRunId: uRun.id }), 'journal_read_failed')
      assert.equal(host.spawns.length, spawnsBefore)
    } finally { rmSync(uHdr.journalPath, { recursive: true, force: true }) }

    // failed-action journal rejects with workflow_action_uncertain (ok:false)
    const failSvc = openSvc(t, { host: makeServiceHost({ actionFail: true }) })
    const fa = await failSvc.service.run({ conversationId: 1, script: `${META('fa')}return await action("builtin:demo.update.memory", {})` })
    await failSvc.service.wait(fa.id)
    assert.ok(failSvc.host.actionCount() === 1 && existsSync(runDetailPath(dataDir, fa.id)))
    await assertRejectsCode(() => failSvc.service.run({ resumeFromRunId: fa.id }), 'workflow_action_uncertain', /ok:false/)
    assert.equal(failSvc.host.actionCount(), 1)
  })

  it('concurrent runs namespace agentIds and keep parallel resume convIds isolated', async (t) => {
    let nextConv = 500
    const resumeRefs: Array<[string, string]> = []
    const host = makeServiceHost(), real = host.spawnAgent.bind(host)
    host.spawnAgent = async (req) => {
      if (req.resume !== undefined) { resumeRefs.push([String(req.agentId), String(req.resume)]); return `resumed:${req.resume}` }
      req.onResolved?.({ conversationId: ++nextConv })
      return real(req)
    }
    const { service } = openSvc(t, { host, concurrency: 4 })
    const mk = (n: string, tag: string) => `${META(n)}const a = await agent("${tag}")\nreturn [a, await agent("${tag}", { resume: "${tag}" })]`
    const [s1, s2] = await Promise.all([service.run({ conversationId: 1, script: mk('c1', 'left') }), service.run({ conversationId: 1, script: mk('c2', 'right') })])
    await Promise.all([service.wait(s1.id), service.wait(s2.id)])

    const ids = host.spawns.map((r) => String(r['agentId']))
    assert.ok(ids.length === 2 && ids[0] !== ids[1] && ids.every((id) => /^wf_[0-9a-f]+:wf-agent-\d+$/.test(id)))
    assert.equal(resumeRefs.length, 2)
    for (const [, ref] of resumeRefs) assert.match(ref, /^\d+$/)
    const conv1 = Number(resumeRefs.find(([id]) => id.startsWith(`${s1.id}:`))![1])
    const conv2 = Number(resumeRefs.find(([id]) => id.startsWith(`${s2.id}:`))![1])
    assert.notEqual(conv1, conv2)
    assert.ok(((service.getRun(s1.id).result as string[])[1] ?? '').endsWith(String(conv1)))
    assert.ok(((service.getRun(s2.id).result as string[])[1] ?? '').endsWith(String(conv2)))
  })

  it('leftover running record fails on init, init flush failure is retryable, and redact scrubs values', async (t) => {
    const committed = new Map<string, string>(), pending = new Map<string, string>()
    let flushOk = false
    const kv: WorkflowKvStore<RunHeader> = {
      get: (k) => { const r = committed.get(k); return r ? JSON.parse(r) as RunHeader : undefined },
      set: (k, v) => { pending.set(k, JSON.stringify(v)) },
      delete: (k) => { pending.delete(k); return committed.delete(k) },
      list: () => ({ items: [...committed.entries()].map(([key, raw]) => ({ key, value: JSON.parse(raw) as RunHeader, updatedAt: 1 })) }),
      clear: () => { committed.clear(); pending.clear() },
      async flush() { if (!flushOk) throw new Error('simulated store flush failure'); for (const [k, v] of pending) committed.set(k, v); pending.clear() },
    }
    committed.set('wf_deadbeef0001', JSON.stringify({ id: 'wf_deadbeef0001', kind: 'workflow', name: 'old', conversationId: 1, status: 'running', phase: 'running', createdAt: 1, updatedAt: 1, journalPath: join(dataDir, 'runs', 'wf_deadbeef0001.jsonl') }))
    const { service } = openSvc(t, { kv, autoRecoverOnRestart: false })
    await assert.rejects(() => service.init(), /simulated store flush failure/)
    assert.equal(kv.get('wf_deadbeef0001')?.status, 'running')
    flushOk = true
    await service.init()
    const dead = service.getRun('wf_deadbeef0001')
    assert.ok(dead.status === 'failed' && dead.error!.includes('interrupted'))

    const SECRET = 'sk-super-secret-123'
    const { service: redSvc } = openSvc(t, { redact: (s) => s.replaceAll(SECRET, '{{REDACTED}}') })
    const sum = await redSvc.run({ conversationId: 1, script: `${META('red')}return { nested: { token: args.token }, list: [args.token] }`, args: { token: SECRET } })
    assert.deepEqual(await redSvc.wait(sum.id), { nested: { token: '{{REDACTED}}' }, list: ['{{REDACTED}}'] })
    assert.equal(JSON.stringify(readRunDetail(dataDir, sum.id)).includes(SECRET), false)
  })

  it('validates request, rejects symlink escape, filters list(), and sets savedName only for saved runs', async (t) => {
    const dir = createTempDir(t, 'wf-lib-checks-')
    const { service } = openSvc(t, { dir })
    for (const [req, re] of [
      [{ conversationId: 1, name: 'a', script: 'x' }, /exactly one of/],
      [{ conversationId: 1 }, /必须提供/],
      [{ conversationId: 1, name: '../evil' }, /invalid/],
      [{ conversationId: 1, name: 'x'.repeat(200) }, /invalid/],
    ] as const) await assert.rejects(() => service.run(req), re)

    const wfDir = join(dir, 'workflows')
    mkdirSync(wfDir, { recursive: true })
    const outside = join(dir, 'outside.js')
    writeFileSync(outside, `${META('outside')}return 1`)
    symlinkSync(outside, join(wfDir, 'escape.js'))
    await assert.rejects(() => service.run({ conversationId: 1, name: 'escape' }), /symlink|invalid|unreadable/)
    rmSync(join(wfDir, 'escape.js'))

    writeFileSync(join(wfDir, 'good.js'), `${META('good')}return 1`, 'utf8')
    writeFileSync(join(wfDir, 'plain.js'), 'console.log("not a workflow")', 'utf8')
    writeFileSync(join(wfDir, 'weird name.js'), `${META('weird')}return 1`, 'utf8')
    assert.deepEqual(service.list().map((i) => i.name), ['good'])

    const byName = await service.run({ conversationId: 1, name: 'good' })
    await service.wait(byName.id)
    assert.equal(service.getRun(byName.id).savedName, 'good')
    const inline = await service.run({ conversationId: 1, script: `${META('inl')}return 8` })
    await service.wait(inline.id)
    assert.equal(service.getRun(inline.id).savedName, undefined)
  })

  it('env.exec builtin action, allowFailure, unsupported 501, preflight validation & unawaited leak cancellation', async (t) => {
    const host: WorkflowServiceHost = {
      ...makeServiceHost(),
      execEnv: async (req) => Array.isArray(req.command) && req.command.includes('fail-cmd')
        ? { ok: false, exitCode: 1, output: 'command failed output', timedOut: false }
        : { ok: true, exitCode: 0, output: 'hello-env-exec', timedOut: false },
    }
    const { service, kv } = openSvc(t, { host })

    const s1 = await service.run({ conversationId: 1, script: `${META('e1')}return await action("env.exec", { command: ["echo", "hello"] }, { label: "run-echo", idempotent: true })` })
    assert.deepEqual(await service.wait(s1.id), { ok: true, exitCode: 0, output: 'hello-env-exec', timedOut: false })
    assert.equal(service.getRun(s1.id).nodes?.find((n) => n.id === 'action-0')?.label, 'run-echo')

    const s2 = await service.run({ conversationId: 1, script: `${META('e2')}return await action("exec", { command: "uptime" })` })
    assert.deepEqual(await service.wait(s2.id), { ok: true, exitCode: 0, output: 'hello-env-exec', timedOut: false })

    const s4 = await service.run({ conversationId: 1, script: `${META('e4')}return await action("env.exec", { command: ["fail-cmd"], allowFailure: true })` })
    assert.deepEqual(await service.wait(s4.id), { ok: false, exitCode: 1, output: 'command failed output', timedOut: false })

    for (const [name, payload, re, noStarted] of [
      ['e3', '{ command: ["fail-cmd"] }', /命令执行失败.*exitCode=1/, false],
      ['e5', '{ command: "", badField: 123 }', /env\.exec/, true],
      ['e6', '{ command: "ls", cwd: "relative/path" }', /cwd 必须为跨平台绝对路径/, true],
      ['e7', '{ command: "ls", nodeId: "_bad:node!*" }', /nodeId 需匹配/, true],
      ['e8', '{ command: "ls", timeoutMs: 1_800_001 }', /timeoutMs 必须是 1 到 1800000 之间的整数/, true],
    ] as const) {
      const sum = await service.run({ conversationId: 1, script: `${META(name)}return await action("env.exec", ${payload})` })
      await service.wait(sum.id)
      const r = service.getRun(sum.id), node = r.nodes?.find((n) => n.id === 'action-0')
      assert.ok(r.status === 'failed' && node?.status === 'failed' && re.test(node.error ?? ''), `${name}: ${node?.error}`)
      if (noStarted) {
        const j = readJournal((kv.get(sum.id) as Extract<RunHeader, { kind: 'workflow' }>).journalPath)
        assert.deepEqual([j.actionUncertain, j.entries.some((e) => e.type === 'action_started')], [false, false])
      }
    }

    const { service: noExec } = openSvc(t, { host: { ...makeServiceHost(), execEnv: undefined } })
    const sNo = await noExec.run({ conversationId: 1, script: `${META('e-no')}return await action("env.exec", { command: "date" })` })
    await noExec.wait(sNo.id)
    assert.match(noExec.getRun(sNo.id).nodes?.find((n) => n.id === 'action-0')?.error ?? '', /当前工作流宿主未配置 env\.exec 命令执行端口/)

    // unawaited env.exec cancels on early crash
    const sentinel = join(dataDir, `sentinel-${Date.now()}.txt`), abortSeen = deferred<void>()
    let releaseLeak: (() => void) | undefined
    const { service: leakSvc } = openSvc(t, {
      host: {
        ...makeServiceHost(),
        execEnv: (req, signal) => new Promise<EnvExecResponse>((resolve) => {
          const cmd = Array.isArray(req.command) ? req.command.join(' ') : req.command
          if (cmd.includes('leak-write')) releaseLeak = () => { writeFileSync(sentinel, 'executed', 'utf8'); resolve({ ok: true, exitCode: 0, output: 'written', timedOut: false }) }
          else resolve({ ok: true, exitCode: 0, output: 'fast', timedOut: false })
          signal?.addEventListener('abort', () => { if (cmd.includes('leak-write')) { releaseLeak = undefined; abortSeen.resolve() } resolve({ ok: false, exitCode: null, output: 'aborted', timedOut: false }) }, { once: true })
        }),
      },
    })
    const leak = await leakSvc.run({ conversationId: 1, script: `${META('leak')}action("env.exec", { command: "leak-write" })\nawait action("env.exec", { command: "fast-check" })\nthrow new Error("early crash")` })
    await leakSvc.wait(leak.id)
    assert.equal(leakSvc.getRun(leak.id).status, 'failed')
    await abortSeen.promise
    releaseLeak?.()
    assert.equal(existsSync(sentinel), false)
  })

  it('preflight rejection preserves completed prefix and allows resume with fixed action', async (t) => {
    let agentRuns = 0, fixedRuns = 0
    const base = makeServiceHost()
    const { service, kv } = openSvc(t, {
      host: {
        ...base,
        spawnAgent: async () => { agentRuns++; return { ok: true, text: 'agent-1-done' } },
        invokeAction: async (p, a, inp) => (a === 'good_act' ? (fixedRuns++, { success: true }) : base.invokeAction(p, a, inp)),
        listActions: () => [{ pluginId: 'builtin:demo', id: 'good_act', description: '', idempotent: true, inputSchema: { type: 'object', properties: { count: { type: 'number' } }, required: ['count'], additionalProperties: false }, outputSchema: {} }],
        prepareAction: (_p, a, inp) => {
          if (a === 'good_act') { if (typeof (inp as { count?: unknown })?.count !== 'number') throw new HelmxError('validation_error', 'count must be number', 400); return { idempotent: true } }
          throw new HelmxError('unknown_action', `unknown action: ${a}`, 404)
        },
      },
    })
    const sum1 = await service.run({ conversationId: 1, script: `${META('pf')}const s1 = await agent("step1")\nconst s2 = await action("unknown_action_xyz", {})\nif (!s2) throw new Error("step 2 failed")\nreturn [s1, s2]` })
    await service.wait(sum1.id).catch(() => {})
    const j1 = readJournal((kv.get(sum1.id) as Extract<RunHeader, { kind: 'workflow' }>).journalPath)
    assert.deepEqual([agentRuns, service.getRun(sum1.id).status, j1.actionUncertain, j1.entries.some((e) => e.type === 'action_started')], [1, 'failed', false, false])

    const sum2 = await service.run({
      conversationId: 1, resumeFromRunId: sum1.id,
      script: `${META('pf')}const s1 = await agent("step1")\nreturn [s1, await action("builtin:demo.good_act", { count: 42 }, { idempotent: true, label: "my-good-step", phase: "execution" })]`,
    })
    assert.deepEqual(await service.wait(sum2.id), ['{"ok":true,"text":"agent-1-done"}', { success: true }])
    const n2 = service.getRun(sum2.id).nodes?.find((n) => n.id === 'action-1')
    assert.deepEqual([agentRuns, fixedRuns, service.getRun(sum2.id).status, n2?.label, n2?.phaseTitle], [1, 1, 'completed', 'my-good-step', 'execution'])
  })

  it.each([
    [undefined, undefined], [null, null], [42, 42], [true, true], ['hello world', 'hello world'],
    [{ a: 1 }, { a: 1 }], [[1, 2, 3], [1, 2, 3]], ['{"n": 42, "sentinel": "XYZZY"}', { n: 42, sentinel: 'XYZZY' }],
    ['["星辰", "大海"]', ['星辰', '大海']], ['{}', {}], ['[]', []], [' \n {"items": [1, 2]} \n ', { items: [1, 2] }],
    [JSON.stringify('{"items": [10, 20]}'), { items: [10, 20] }], ['{ broken json', '{ broken json'], ['[ broken json', '[ broken json'],
  ])('normalizeWorkflowArgs(%j) -> %j', (input, expected) => {
    assert.deepEqual(normalizeWorkflowArgs(input), expected)
  })

  it('string args normalize & persist; host-adapter forwards nodeId/cwd on fresh and omits on resume/reattach', async (t) => {
    // 1) string args
    const strDir = createTempDir(t, 'wf-str-args-')
    const { service: strSvc } = openSvc(t, { dir: strDir })
    const sStr = await strSvc.run({ conversationId: 1, script: `${META('sa')}return args.topics.map(x => x.toUpperCase())`, args: '{"topics": ["star", "ocean"]}' })
    assert.deepEqual(await strSvc.wait(sStr.id), ['STAR', 'OCEAN'])
    assert.deepEqual(readRunDetail(strDir, sStr.id).args, { topics: ['star', 'ocean'] })

    // 2) fresh forwards nodeId/cwd, resume omits both
    const spawns1: Array<Record<string, unknown>> = []
    const { service: nSvc } = openSvc(t, {
      dir: createTempDir(t, 'wf-dsl-nodeid-'),
      host: {
        ...makeServiceHost(),
        spawnAgent: async (req) => {
          spawns1.push(req as unknown as Record<string, unknown>)
          req.onResolved?.({ nodeId: req.nodeId ?? 'gpu-1', conversationId: 501, effectiveCwd: req.cwd ?? '/srv/repo' })
          return req.resume !== undefined ? 'resumed-ok' : 'first-ok'
        },
      },
    })
    const nRun = await nSvc.run({ conversationId: 1, script: `${META('nid')}const a = await agent("first", { label: "worker", nodeId: "gpu-1", cwd: "/srv/repo" })\nreturn [a, await agent("second", { resume: "worker" })]` })
    assert.deepEqual(await nSvc.wait(nRun.id), ['first-ok', 'resumed-ok'])
    assert.deepEqual([spawns1[0]!['nodeId'], spawns1[0]!['cwd'], spawns1[1]!['resume'], spawns1[1]!['nodeId'], spawns1[1]!['cwd']], ['gpu-1', '/srv/repo', '501', undefined, undefined])

    // 3) in-place reattach omits nodeId/cwd
    const rDir = createTempDir(t, 'wf-dsl-reattach-'), runsDir = join(rDir, 'runs')
    mkdirSync(runsDir, { recursive: true })
    const rSpawns: Array<Record<string, unknown>> = []
    const rKv = createMemoryKvStore<RunHeader>()
    const runId = 'wf_host_reattach1', script = `${META('reattach')}return [await agent("nat-job", { label: "nat", nodeId: "gpu-2", cwd: "/srv/work" })]`
    const jPath = join(runsDir, `${runId}.jsonl`)
    writeFileSync(jPath, `${JSON.stringify({ v: 1, seq: 0, type: 'agent_started', index: 0, key: agentJournalKey({ prompt: 'nat-job', label: 'nat', nodeId: 'gpu-2', cwd: '/srv/work' }), attempt: 1, scopePath: 'root', scopeCallIndex: 0, requestId: `helmx:spawn:${runId}:root:0:1`, execution: { nodeId: 'gpu-2', conversationId: 502, effectiveCwd: '/srv/work' } })}\n`, 'utf8')
    rKv.set(runId, { id: runId, name: 'reattach', conversationId: 1, status: 'running', phase: 'running', kind: 'workflow', journalPath: jPath, createdAt: Date.now(), updatedAt: Date.now() })
    writeFileSync(runDetailPath(rDir, runId), JSON.stringify({ id: runId, script }), 'utf8')
    const { service: rSvc } = openSvc(t, {
      dir: rDir, kv: rKv, autoRecoverOnRestart: true,
      host: {
        ...makeServiceHost(),
        spawnAgent: async (req) => {
          rSpawns.push(req as unknown as Record<string, unknown>)
          req.onResolved?.({ nodeId: req.nodeId ?? 'gpu-2', ...(req.reattach?.conversationId !== undefined ? { conversationId: req.reattach.conversationId } : {}), effectiveCwd: '/srv/work' })
          return `ok:${req.prompt}`
        },
      },
    })
    await rSvc.init()
    assert.deepEqual(await rSvc.wait(runId), ['ok:nat-job'])
    assert.deepEqual(rSpawns[0]!['reattach'], { conversationId: 502, effectiveCwd: '/srv/work' })
    assert.deepEqual([rSpawns[0]!['nodeId'], rSpawns[0]!['cwd']], [undefined, undefined])
  })
})
