/** 工作流元数据与外部执行对齐测试（确定性 fake host）。 */
import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it, type TestContext } from 'vitest'
import type { AgentExecutionInfo, AgentSpawnRequest } from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import { parseWorkflowSpawnMeta } from '../src/contracts.js'
import { extractMeta, hasMetaDeclaration, runWorkflow, WorkflowMetaError, type WorkflowHost } from '../src/workflow/dsl/index.js'
import { createMemoryKvStore, type RunHeader } from '../src/workflow/runs/index.js'
import { openTestService, runAndWait, makeWorkflowServiceHost } from './helpers/workflow-plugin-host-harness.js'
import { cleanupDir, makeTempDir } from './helpers/plugin-test-env.js'

const META = (n: string) => `export const meta = { name: "${n}", description: "test" }\n`

interface ExternalSpawnHostOpts {
  externalGate?: { ok: boolean; output: string }
  suppressGateReport?: boolean
  executionInfo?: AgentExecutionInfo
  resultText?: string
  resolvedCalls?: number
}

function makeExternalSpawnHost(opts: ExternalSpawnHostOpts = {}) {
  const spawns: AgentSpawnRequest[] = []
  let gateReports = 0, runGateCalls = 0
  return {
    ...makeWorkflowServiceHost({
      async spawnAgent(req) {
        spawns.push(req)
        for (let i = 0; i < (opts.resolvedCalls ?? 1); i++) req.onResolved?.(opts.executionInfo ?? { conversationId: 77, effectiveCwd: '/tmp' })
        if (req.gate !== undefined && !opts.suppressGateReport && req.onGateResult !== undefined) {
          gateReports++
          req.onGateResult(opts.externalGate ?? { ok: true, output: 'gate-ok' })
        }
        return opts.resultText ?? 'external-result'
      },
      invokeAction: async () => { throw new Error('no actions in external host') },
      runGate: async () => { runGateCalls++; return { ok: true, output: 'local-fallback' } },
    }),
    spawns,
    get gateReports() { return gateReports },
    get runGateCalls() { return runGateCalls },
  }
}

describe('engine external spawn metadata', () => {
  const engineHost = (spawnAgent: WorkflowHost['spawnAgent'], runGate?: WorkflowHost['runGate']): WorkflowHost => ({
    spawnAgent, abortAgent() {}, invokeAction: async () => { throw new Error('unused') }, ...(runGate ? { runGate } : {}),
  })

  it('passes gate through spawn request and skips fallback; failed external gate collapses to null with output', async () => {
    let engineGateRuns = 0
    const okRes = await runWorkflow({
      script: `${META('ext-gate')}return await agent("work", { gate: "true" })`,
      host: engineHost(async (req) => {
        assert.ok(req.gate !== undefined && req.onGateResult !== undefined)
        req.onResolved?.({ conversationId: 42, effectiveCwd: '/srv/ext' })
        req.onGateResult?.({ ok: true, output: 'verified' })
        return { ok: true, text: 'done' }
      }, async () => { engineGateRuns++; return { ok: true, output: '' } }),
    })
    assert.deepEqual([okRes.status, okRes.value, engineGateRuns], ['completed', 'done', 0])
    const okAgent = okRes.nodes.filter((e) => e.kind === 'agent').at(-1)!
    assert.deepEqual([okAgent.gate?.ok, okAgent.gate?.output], [true, 'verified'])

    const failRes = await runWorkflow({
      script: `${META('ext-gate-fail')}return await agent("work", { gate: "npm test" })`,
      host: engineHost(async (req) => {
        req.onResolved?.({ conversationId: 42 })
        req.onGateResult?.({ ok: false, output: 'tests failed: 2 broken' })
        return { ok: true, text: 'work done' }
      }, async () => { throw new Error('must not be called') }),
    })
    assert.deepEqual([failRes.status, failRes.value], ['completed', null])
    assert.ok((failRes.nodes.filter((e) => e.kind === 'agent' && e.status === 'failed').at(-1)?.error ?? '').includes('tests failed'))
  })

  it('preserves the external handle across partial updates and exposes only the worktree namespace', async () => {
    const worktree = { id: 'gpu:/srv/tree', path: '/srv/tree', branch: 'wf/topic' }
    const result = await runWorkflow({
      script: `${META('external-snapshot')}return await agent.withMeta("extract")`,
      host: engineHost(async req => {
        req.onResolved?.({ nodeId: 'gpu', executionId: 'ext-1', meta: { 'builtin:worktree': { worktree }, 'test:other': { internal: true } } })
        return { ok: true, text: 'done', executionInfo: { effectiveCwd: '/srv/tree' } }
      }),
    })
    assert.deepEqual(result.value, { ok: true, output: 'done', attempts: 1, execution: { nodeId: 'gpu', executionId: 'ext-1', effectiveCwd: '/srv/tree', worktree } })
  })

  it('metadata (executionId/worktree/prompt/schema) lands in node entries, not return value', async () => {
    const res = await runWorkflow({
      script: `${META('ext-meta')}return await agent("extract", { schema: { type: "object", properties: { answer: { type: "number" } }, required: ["answer"] } })`,
      host: engineHost(async (req) => {
        req.onResolved?.({ executionId: 'herdr-tab-9', effectiveCwd: '/srv/worktree-a', meta: { 'builtin:worktree': { worktree: { path: '/srv/worktree-a', branch: 'wf/topic' } } } })
        return { ok: true, text: JSON.stringify({ answer: 1 }) }
      }),
    })
    assert.equal(res.status, 'completed')
    assert.deepEqual(res.value, { answer: 1 })
    const agent = res.nodes.filter((e) => e.kind === 'agent').at(-1)!
    assert.deepEqual([agent.executionId, agent.effectiveCwd, agent.prompt], ['herdr-tab-9', '/srv/worktree-a', 'extract'])
    assert.deepEqual(agent.worktree, { path: '/srv/worktree-a', branch: 'wf/topic' })
    assert.equal((agent.schema as { type?: string } | undefined)?.type, 'object')
  })
})

describe('WorkflowService external spawn integration', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'wf-meta-'))
  afterAll(async () => { await cleanupDir(dataDir) })

  it('external executionId without gate report fails explicitly (gate_result_missing)', async (t) => {
    const host = makeExternalSpawnHost({ executionInfo: { executionId: 'herdr-tab-3', effectiveCwd: '/srv/remote' }, suppressGateReport: true })
    const svc = openTestService(t, { dataDir, host })
    const sum = await runAndWait(svc, { conversationId: 1, script: `${META('ext-missing-gate')}return await agent("work", { gate: "make check" })` })
    const final = svc.getRun(sum.id)
    const node = final.nodes?.find((n) => n.kind === 'agent')
    assert.deepEqual([final.status, node?.status, host.runGateCalls], ['completed', 'failed', 0])
    assert.ok((node?.error ?? '').includes('gate_result_missing') && (node?.error ?? '').includes('herdr-tab-3'))
  })

  it('invalid onResolved/onGateResult payloads fail spawn explicitly', async (t) => {
    const cases: Array<[string, (req: AgentSpawnRequest) => string, string]> = [
      [`${META('bad-resolved')}return await agent("x")`, (r) => { r.onResolved?.({ conversationId: 5, effectiveCwd: 'relative/path' }); return 'text' }, 'execution_info_invalid'],
      [`${META('bad-gate')}return await agent("x", { gate: "true" })`, (r) => { r.onResolved?.({ conversationId: 5 }); r.onGateResult?.({ ok: true } as { ok: boolean; output: string }); return 'text' }, 'gate_result_invalid'],
    ]
    for (const [script, spawn, code] of cases) {
      const svc = openTestService(t, { dataDir, host: makeWorkflowServiceHost({ spawnAgent: async (r) => spawn(r), runGate: async () => ({ ok: true, output: 'local' }) }) })
      const sum = await runAndWait(svc, { conversationId: 1, script })
      const node = svc.getRun(sum.id).nodes?.find((n) => n.kind === 'agent')
      assert.ok(node?.status === 'failed' && (node.error ?? '').includes(code))
    }
  })

  it('onResolved is idempotent, agentId is runId-namespaced, and runId rides spawn meta', async (t) => {
    const host = makeExternalSpawnHost({ resolvedCalls: 3, executionInfo: { conversationId: 101, effectiveCwd: '/tmp/child' } })
    const svc = openTestService(t, { dataDir, host })
    const sum = await runAndWait(svc, { conversationId: 1, script: `${META('idem')}return await agent("x")` })
    assert.equal(svc.getRun(sum.id).nodes?.find((n) => n.kind === 'agent')?.conversationId, 101)
    assert.ok(String(host.spawns[0]?.agentId).startsWith(`${sum.id}:`))
    assert.equal(parseWorkflowSpawnMeta(host.spawns[0]?.meta).runId, sum.id)
  })
})

describe('WorkflowService listRuns and settlement', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'wf-list-'))
  afterAll(async () => { await cleanupDir(dataDir) })

  it('listRuns returns active (with live nodes) + settled runs and survives restart via state store', async (t) => {
    const kv = createMemoryKvStore<RunHeader>()
    const host = makeExternalSpawnHost()
    const svc = openTestService(t, { dataDir, host, kv })
    const spawnStarted = deferred<void>()
    const release = deferred<void>()
    try {
      await runAndWait(svc, { conversationId: 1, script: `${META('l1')}return 1` })
      const realSpawn = host.spawnAgent.bind(host)
      host.spawnAgent = async (req) => { spawnStarted.resolve(); await release.promise; return realSpawn(req) }
      const second = await svc.run({ conversationId: 1, script: `${META('l2')}return await agent("hang")` })
      await spawnStarted.promise
      const active = svc.listRuns().find((r) => r.id === second.id)
      assert.ok(svc.listRuns().length === 2 && active?.status === 'running' && (active.nodes ?? []).length > 0)
      release.resolve()
      await svc.wait(second.id)

      const revived = openTestService(t, { dataDir, host: makeExternalSpawnHost(), kv })
      const runs = revived.listRuns()
      assert.ok(runs.length === 2 && runs.every((r) => r.status !== 'running'))
    } finally {
      release.resolve()
    }
  })

  it('replayedFrom transparent & resume skips second gate; onRunSettled fires once and surfaces diagnostics', async (t) => {
    const host = makeExternalSpawnHost({ externalGate: { ok: true, output: 'checked' } })
    const settled: string[] = []
    let failNext = false
    host.onRunSettled = async (s) => { if (failNext) throw new Error('cleanup blew up'); settled.push(s.id) }
    const svc = openTestService(t, { dataDir, host })

    const first = await runAndWait(svc, { conversationId: 1, script: `${META('r1')}return await agent("work", { gate: "true" })` })
    assert.equal(svc.getRun(first.id).replayedFrom, undefined)
    assert.deepEqual(settled, [first.id])

    const resumed = await runAndWait(svc, { resumeFromRunId: first.id })
    assert.deepEqual([svc.getRun(resumed.id).replayedFrom, host.spawns.length, host.gateReports, host.runGateCalls], [first.id, 1, 1, 0])

    failNext = true
    const bad = await svc.run({ conversationId: 1, script: `${META('s2')}return 2` })
    await assert.rejects(() => svc.wait(bad.id), /cleanup blew up/)
    const final = svc.getRun(bad.id)
    assert.ok(final.status === 'completed' && (final.error ?? '').includes('onRunSettled failed'))
  })

  it('node metadata (label/gate/duration/worktree/prompt) complete in nodes and secrets redacted', async (t) => {
    const SECRET = '{{SECRET_qq11ww}}'
    const host = makeExternalSpawnHost({
      executionInfo: { conversationId: 9, executionId: 'herdr-tab-1', effectiveCwd: `/tmp/wt-${SECRET}`, meta: { 'builtin:worktree': { worktree: { path: `/tmp/wt-${SECRET}`, branch: 'wf/x' } } } },
      externalGate: { ok: true, output: `checked ${SECRET}` },
    })
    const svc = openTestService(t, { dataDir, host, redact: (s) => s.replaceAll(SECRET, '{{REDACTED}}') })
    const sum = await svc.run({ conversationId: 1, script: `${META('meta')}return await agent("do ${SECRET}", { gate: "make check" })` })
    assert.equal(await svc.wait(sum.id), 'external-result')
    const node = svc.getRun(sum.id).nodes?.find((n) => n.kind === 'agent')!
    assert.deepEqual([node.conversationId, node.executionId, node.gate?.ok], [9, 'herdr-tab-1', true])
    assert.ok((node.durationMs ?? -1) >= 0 && node.startedAt !== undefined && node.settledAt !== undefined && (node.label?.length ?? 0) > 0)
    const json = JSON.stringify(node)
    assert.ok(!json.includes(SECRET) && json.includes('{{REDACTED}}'))
  })
})

describe('extractMeta inputSchema validation & object literal scanner', () => {
  it('accepts valid object inputSchema and rejects non-object / >64KiB / invalid regex', () => {
    const valid = 'export const meta = { name: "typed-wf", description: "typed", inputSchema: { type: "object", required: ["branch"], properties: { branch: { type: "string", minLength: 1 } }, additionalProperties: false } }\nreturn args.branch'
    assert.equal(extractMeta(valid).meta.inputSchema?.['type'], 'object')

    const big = 'a'.repeat(65 * 1024)
    for (const [script, re] of [
      ['export const meta = { name: "x", description: "d", inputSchema: { type: "string" } }\nreturn 1', undefined],
      ['export const meta = { name: "x", description: "d", inputSchema: "bad" }\nreturn 1', undefined],
      [`export const meta = { name: "x", description: "d", inputSchema: { type: "object", description: ${JSON.stringify(big)} } }\nreturn 1`, /65536|exceeds/i],
      ['export const meta = { name: "x", description: "d", inputSchema: { type: "object", properties: { a: { type: "string", pattern: "[" } } } }\nreturn 1', undefined],
    ] as const) {
      assert.throws(() => extractMeta(script), (e: unknown) => e instanceof WorkflowMetaError && (!re || re.test(e.message)))
    }
  })

  it.each([
    ['comments with braces', 'export const meta = {\n  // } {\n  /* } { */\n  name: \'n\',\n  description: "d",\n}\nreturn meta.name', 'n', 'd'],
    ['regex literal with escapes', String.raw`export const meta = { name: "n", description: "d", pattern: /a\/[/}]/g, flags: "x" }`, 'n', 'd'],
    ['division after operand', 'export const meta = { name: "n", description: "d", ratio: 4 / 2, half: 8 / 2 }', 'n', 'd'],
    ['single-quoted escapes', "export const meta = { name: 'it\\'s', description: 'a\\\\}b' }", "it's", 'a\\}b'],
    ['plain template literal', 'export const meta = { name: `plain`, description: "d" }', 'plain', 'd'],
  ])('scanner accepts %s', (_label, script, name, desc) => {
    const { meta } = extractMeta(script)
    assert.deepEqual([meta.name, meta.description], [name, desc])
  })

  it.each([
    ['unterminated single quote', 'export const meta = { name: "n", description: "d", x: \'abc\n}', /could not be evaluated/],
    ['template interpolation with braces', 'export const meta = { name: `x${ { a: 1 } }y`, description: "d" }', /must not use template interpolation/],
    ['unterminated template', 'export const meta = { name: `n, description: "d" }', /never closed/],
    ['unterminated block comment', 'export const meta = { name: "n", description: "d" /* }', /never closed/],
  ])('scanner rejects %s', (_label, script, re) => {
    assert.throws(() => extractMeta(script), (e: unknown) => e instanceof WorkflowMetaError && re.test(e.message))
  })

  it('skips meta inside doc comment and preserves vm body byte offsets', () => {
    const docOnly = '/**\n * export const meta = { name: "doc", description: "x" }\n */\nreturn 1'
    assert.equal(hasMetaDeclaration(docOnly), false)
    assert.throws(() => extractMeta(docOnly), (e: unknown) => e instanceof WorkflowMetaError && /must begin with `export const meta/.test(e.message))
    const real = `${docOnly.slice(0, -'return 1'.length)}export const meta = { name: "real", description: "d" }\nreturn meta.name`
    assert.deepEqual([hasMetaDeclaration(real), extractMeta(real).meta.name], [true, 'real'])

    const led = '// lead\nexport const meta = { name: "n", description: "d" }\nreturn meta.name'
    const { body } = extractMeta(led)
    assert.deepEqual([body.length, body.slice(8, 14), body.slice(14)], [led.length, '      ', led.slice(14)])
  })
})

describe('WorkflowService.list() 填充 meta 摘要', () => {
  const listHost = makeWorkflowServiceHost({ getConversation: () => { throw new Error('no conversations in this suite') } })
  let listRoot = ''
  beforeAll(async () => { listRoot = await makeTempDir('helmx-wf-listmeta-') })
  afterAll(async () => { if (listRoot) await cleanupDir(listRoot) })

  const listFiles = (t: TestContext, sub: string, files: Record<string, string>) => {
    const dataDir = join(listRoot, sub)
    const dir = join(dataDir, 'workflows')
    mkdirSync(dir, { recursive: true })
    for (const [f, content] of Object.entries(files)) writeFileSync(join(dir, f), content, 'utf8')
    return { dir, items: openTestService(t, { dataDir, host: listHost }).list() }
  }

  it('完整与最小 meta 摘要、impure metadataError 不阻断健康脚本、排除普通/非法名文件', (t) => {
    const full = listFiles(t, 'full', {
      'full.js': 'export const meta = { name: "full", description: "完整元数据工作流", whenToUse: "需要多阶段编排时", phases: [{ title: "阶段一", detail: "调研", model: "faux/faux-1" }, { title: "阶段二" }] }\nreturn 1',
      'minimal.js': 'export const meta = { name: "minimal", description: "最小声明" }\nreturn 1',
      'impure.js': 'const v = "x"\nexport const meta = { name: "impure", description: `d-${v}` }\nreturn 1',
      'plain.js': 'console.log("not a workflow")',
      'weird name.js': 'export const meta = { name: "w", description: "d" }\nreturn 1',
    })
    assert.equal(full.items.length, 3)

    const f = full.items.find((i) => i.name === 'full')!
    assert.deepEqual([f.path, f.description, f.whenToUse], [join(full.dir, 'full.js'), '完整元数据工作流', '需要多阶段编排时'])
    assert.deepEqual(f.phases, [{ title: '阶段一', detail: '调研', model: 'faux/faux-1' }, { title: '阶段二' }])
    assert.deepEqual(['detail' in f.phases![1]!, 'model' in f.phases![1]!], [false, false])

    const m = full.items.find((i) => i.name === 'minimal')!
    assert.deepEqual([m.path, m.description, 'whenToUse' in m, 'phases' in m], [join(full.dir, 'minimal.js'), '最小声明', false, false])

    const imp = full.items.find((i) => i.name === 'impure')!
    assert.deepEqual([imp.path, imp.description], [join(full.dir, 'impure.js'), undefined])
    assert.match(imp.metadataError ?? '', /PURE LITERAL|interpolation/)
    assert.equal(f.metadataError, undefined)
  })
})
