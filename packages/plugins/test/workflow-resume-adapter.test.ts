/** WorkflowService 生产适配参数链回归（Part A 受控端口 + Part B 真 KernelRuntime）。 */
import { strict as assert } from 'node:assert'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import type { AgentSpawnRequest } from '@helmx/protocol'
import { parseWorkflowSpawnMeta } from '../src/contracts.js'
import { createMemoryKvStore, WorkflowService, type WorkflowServiceHost } from '../src/workflow/runs/index.js'
import { createTempDir, fauxToolMsg, openMinimalRuntime } from './helpers/plugin-test-env.js'
import { makeWorkflowServiceHost } from './helpers/workflow-plugin-host-harness.js'
import { localShellPwd } from './helpers/local-shell-pwd.js'

const META = (n: string) => `export const meta = { name: "${n}", description: "adapter regression" }\n`
const SCHEMA = { type: 'object', properties: { answer: { type: 'number' } }, required: ['answer'], additionalProperties: false }

function makeExternalHost(resumeReportsGate = true) {
  const spawns: Array<{ seq: number; request: AgentSpawnRequest }> = []
  let gateFallbackRuns = 0
  const host = makeWorkflowServiceHost({
    cwd: '/parent/cwd',
    async spawnAgent(request) {
      spawns.push({ seq: spawns.length, request })
      request.onResolved?.({ executionId: 'pane-remote-1', effectiveCwd: '/remote/workspace' })
      if (request.resume === undefined) return request.schema === undefined ? 'first done' : '{"ok":true}'
      if (resumeReportsGate && request.gate !== undefined) request.onGateResult?.({ ok: true, output: 'remote gate passed' })
      return '{"answer":42}'
    },
    invokeAction: async () => { throw new Error('no actions in Part A') },
    runGate: async () => { gateFallbackRuns++; return { ok: true, output: 'local fallback' } },
  })
  return { ...host, spawns, get gateFallbackRuns() { return gateFallbackRuns } }
}

describe('WorkflowService 生产适配：spawn/resume 端口参数面', () => {
  const open = (t: TestContext, host: WorkflowServiceHost) => {
    const svc = new WorkflowService({ dataDir: createTempDir(t, 'wf-adapter-'), host, kv: createMemoryKvStore() })
    t.onTestFinished(() => svc.close().catch(() => {}))
    return svc
  }

  it('首调无 cwd 注入，resume 携 schema+gate 且省略 agentType/cwd/isolation/model', async (t) => {
    const host = makeExternalHost(true)
    const svc = open(t, host)
    const script = `${META('adapter-params')}const a = await agent("第一阶段", { label: "a" })\nconst b = await agent("续接并验收", { resume: "a", schema: ${JSON.stringify(SCHEMA)}, gate: "pnpm test" })\nreturn [a, b]`
    const started = await svc.run({ script, conversationId: 1 })
    assert.deepEqual(await svc.wait(started.id), ['first done', { answer: 42 }])
    const summary = svc.getRun(started.id)
    assert.equal(summary.status, 'completed', summary.error ?? JSON.stringify(summary.nodes))
    assert.equal(host.spawns.length, 2)
    const [first, second] = host.spawns
    assert.ok(first!.seq === 0 && !('cwd' in first!.request) && first!.request.resume === undefined)
    assert.equal(parseWorkflowSpawnMeta(first!.request.meta).runId, started.id)
    assert.equal(second!.seq, 1)
    for (const k of ['cwd', 'agentType', 'isolation', 'model'] as const) assert.ok(!(k in second!.request), `resume 不得携带 ${k}`)
    assert.deepEqual(second!.request.schema, SCHEMA)
    assert.equal(second!.request.gate, 'pnpm test')
    assert.match(String(second!.request.resume), /^wf_[0-9a-f]+:wf-agent-0$/)
    assert.equal(host.gateFallbackRuns, 0)
    assert.equal(summary.nodes?.find((n) => n.kind === 'agent' && n.prompt === '续接并验收')?.gate?.ok, true)
  })

  it('外部 resume 不回报 gate 显式 gate_result_missing；Profile 外部路由不注入 cwd', async (t) => {
    const host = makeExternalHost(false)
    const svc = open(t, host)
    const r1 = await svc.run({
      script: `${META('adapter-gate-missing')}const a = await agent("第一阶段", { label: "a" })\nconst b = await agent("续接不回报", { resume: "a", gate: "pnpm test" })\nreturn [a, b]`,
      conversationId: 1,
    })
    assert.deepEqual(await svc.wait(r1.id), ['first done', null])
    const node = svc.getRun(r1.id).nodes?.find((n) => n.kind === 'agent' && n.prompt === '续接不回报')
    assert.equal(node?.status, 'failed')
    assert.match(node?.error ?? '', /gate_result_missing/)
    assert.match(node?.error ?? '', /pane-remote-1/)
    assert.equal(host.gateFallbackRuns, 0)

    const host2 = makeExternalHost(false)
    const svc2 = open(t, host2)
    const r2 = await svc2.run({
      script: `${META('adapter-herdr-route')}return await agent("herdr 路由", { agentType: "herdr:agy", label: "h" })`,
      conversationId: 1,
    })
    await svc2.wait(r2.id)
    assert.equal(host2.spawns.length, 1)
    assert.equal(host2.spawns[0]!.request.agentType, 'herdr:agy')
    assert.ok(!('cwd' in host2.spawns[0]!.request))
  })
})

async function openReal(t: TestContext, prefix: string, onChildId?: (id: number) => void) {
  const dir = createTempDir(t, prefix)
  const { kernel, faux } = await openMinimalRuntime([], { t, dataDir: dir })
  const origRunGate = kernel.agentSpawn.runGate.bind(kernel.agentSpawn)
  let gateFallbackRuns = 0
  ;(kernel.agentSpawn as unknown as { runGate: typeof kernel.agentSpawn.runGate }).runGate = (c, o) => { gateFallbackRuns++; return origRunGate(c, o) }
  const svc = new WorkflowService({
    dataDir: dir, kv: createMemoryKvStore(),
    host: {
      spawnAgent: (req) => kernel.agentSpawn.spawnAgent({ ...req, onResolved: (i) => { if (i.conversationId !== undefined) onChildId?.(i.conversationId); req.onResolved?.(i) } }),
      invokeAction: (p, a, inp, ctx) => kernel.plugins.invokeAction(p, a, inp, ctx),
      listActions: () => kernel.plugins.listActions(),
      getConversation: (id) => kernel.conversations.getConversation(id),
      abortConversationGuarded: (id) => kernel.conversations.abortConversationGuarded(id, {}),
      emitEvent: (type, payload) => kernel.events.publish(type, payload),
      runGate: (c, ctx) => kernel.agentSpawn.runGate(c, ctx),
    },
  })
  t.onTestFinished(() => svc.close().catch(() => {}))
  await svc.init()
  return { dir, kernel, faux, svc, get gateFallbackRuns() { return gateFallbackRuns } }
}

const lastBashJson = async (kernel: Awaited<ReturnType<typeof openReal>>['kernel'], convId: number) => {
  const { entries } = await kernel.conversations.getConversationDetail(convId, { limit: 80 })
  const hit = entries.filter((e) => e.kind === 'pi.tool-result' && JSON.stringify(e.model ?? '').includes('bash')).at(-1)
  assert.ok(hit)
  return JSON.stringify(hit.model ?? '')
}

describe('真 KernelRuntime：cwd 继承与 resume 目录保真', () => {
  it('父会话非 Hub cwd 由新 child 继承（request>Profile>parent>Hub 链）', async (t) => {
    const env = await openReal(t, 'wf-adapter-inherit-')
    const parentDir = join(env.dir, 'parent-work')
    mkdirSync(parentDir, { recursive: true })
    const parent = await env.kernel.conversations.createConversation({ title: '工作会话', cwd: parentDir })
    env.faux.setResponses([fauxToolMsg('bash', { command: 'pwd' }), fauxAssistantMessage('首段完成')])
    const started = await env.svc.run({ script: `${META('real-inherit')}return await agent("首段", { label: "a" })`, conversationId: parent.id })
    assert.equal(await env.svc.wait(started.id), '首段完成')
    const summary = env.svc.getRun(started.id)
    assert.equal(summary.status, 'completed', summary.error)
    const node = summary.nodes?.find((n) => n.kind === 'agent')
    assert.ok(node && node.effectiveCwd === parentDir && node.conversationId !== undefined)
    assert.ok((await lastBashJson(env.kernel, node.conversationId)).includes(await localShellPwd(env.kernel, parentDir)))
  })

  it('子会话经真实 action 改 cwd 后 resume：bash pwd 与 Gate 均在子 cwd，不被父 cwd 覆盖', async (t) => {
    let childId = 0
    const env = await openReal(t, 'wf-adapter-resume-', (id) => { childId = id })
    const [parentDir, childDir] = [join(env.dir, 'parent-work'), join(env.dir, 'child-work')]
    mkdirSync(parentDir, { recursive: true }); mkdirSync(childDir, { recursive: true })
    const parent = await env.kernel.conversations.createConversation({ title: '续接会话', cwd: parentDir })
    await env.kernel.plugins.register({
      id: 'test:move', name: '目录迁移',
      definePlugin(ctx) {
        ctx.action<Record<string, never>, { movedTo: string }>({
          id: 'move', description: '迁移子会话工作目录',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          outputSchema: { type: 'object', properties: { movedTo: { type: 'string' } }, required: ['movedTo'], additionalProperties: false },
          handler: async () => {
            if (childId === 0) throw new Error('子会话尚未捕获（onResolved 未回报）')
            await env.kernel.conversations.updateConversation(childId, { cwd: childDir })
            return { movedTo: childDir }
          },
        })
      },
    })
    const gateCountFile = join(childDir, 'gate-runs')
    writeFileSync(gateCountFile, '', { flag: 'w' })
    writeFileSync(join(childDir, '.gate-cwd-marker'), 'child', { flag: 'w' })
    const gateCmd = 'printf x >> gate-runs && [ "$(cat .gate-cwd-marker)" = "child" ]'
    const script = `${META('real-resume-cwd')}const a = await agent("第一阶段", { label: "a" })\nawait action("test:move.move", {})\nconst b = await agent("续接（bash pwd 取证）", { resume: "a", schema: ${JSON.stringify(SCHEMA)}, gate: ${JSON.stringify(gateCmd)} })\nreturn [a, b]`
    env.faux.setResponses([
      fauxAssistantMessage('首段完成'), fauxToolMsg('bash', { command: 'pwd' }),
      fauxToolMsg('register_structured_output', { output: { answer: 7 } }), fauxAssistantMessage('续接完成'),
    ])
    const started = await env.svc.run({ script, conversationId: parent.id })
    assert.deepEqual(await env.svc.wait(started.id), ['首段完成', { answer: 7 }])
    const summary = env.svc.getRun(started.id)
    assert.equal(summary.status, 'completed', summary.error)
    assert.ok(childId > 0 && env.kernel.conversations.getConversation(childId).cwd === childDir)
    assert.ok((await lastBashJson(env.kernel, childId)).includes(await localShellPwd(env.kernel, childDir)))
    assert.equal(readFileSync(gateCountFile, 'utf8'), 'x')
    assert.equal(env.gateFallbackRuns, 0)
    const nodes = summary.nodes?.filter((n) => n.kind === 'agent') ?? []
    assert.equal(nodes.length, 2)
    assert.equal(nodes.find((n) => n.prompt === '续接（bash pwd 取证）')?.gate?.ok, true)
  })
})
