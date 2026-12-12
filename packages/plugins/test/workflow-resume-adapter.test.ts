/**
 * workflow-resume-adapter.test.ts — WorkflowService 生产适配参数链回归。
 *
 * 覆盖：
 * - Part A 受控端口：真实 WorkflowService + 真 worker/journal 账本，捕获
 *   spawnAgent 断言 protocol.AgentSpawnRequest 生产参数面（首调不注入 cwd，
 *   resume 原样下传 schema+gate 且不传 agentType/cwd/isolation/model，外部
 *   未回报 gate 显式 gate_result_missing 不落本机 fallback）；
 * - Part B 真链路：真实 KernelRuntime + faux provider + 真 SDK + 真 shell
 *   （bash pwd 取证 + gate sentinel 计数），证明父会话 cwd 继承、子会话
 *   实际 cwd 不被父 cwd 覆盖、Gate 在子 cwd 恰好执行一次且本机 fallback 零调用。
 */

import { strict as assert } from 'node:assert'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import type { AgentSpawnRequest } from '@helmx/protocol'
import { parseWorkflowSpawnMeta } from '../src/contracts.js'
import { createMemoryKvStore, WorkflowService, type WorkflowServiceHost } from '../src/workflow/runs/index.js'
import { fauxToolMsg, openMinimalRuntime, createTempDir } from './helpers/plugin-test-env.js'
import { makeWorkflowServiceHost } from './helpers/workflow-plugin-host-harness.js'
import { localShellPwd } from './helpers/local-shell-pwd.js'

const META = (name: string) => `export const meta = { name: "${name}", description: "adapter regression" }\n`

interface CapturedSpawn {
  seq: number
  request: AgentSpawnRequest
}

function makeExternalHost(options: {
  resumeReportsGate?: boolean
  resumeText?: string
}): WorkflowServiceHost & { spawns: CapturedSpawn[]; gateFallbackRuns: number } {
  const spawns: CapturedSpawn[] = []
  let gateFallbackRuns = 0
  const host = makeWorkflowServiceHost({
    cwd: '/parent/cwd',
    async spawnAgent(request) {
      const seq = spawns.length
      spawns.push({ seq, request })
      request.onResolved?.({ executionId: 'pane-remote-1', effectiveCwd: '/remote/workspace' })
      if (request.resume === undefined) {
        return typeof request.schema === 'undefined' ? 'first done' : '{"ok":true}'
      }
      if (options.resumeReportsGate !== false && request.gate !== undefined) {
        request.onGateResult?.({ ok: true, output: 'remote gate passed' })
      }
      return options.resumeText ?? '{"answer":42}'
    },
    invokeAction: async () => {
      throw new Error('no actions in Part A')
    },
    runGate: async () => {
      gateFallbackRuns++
      return { ok: true, output: 'local fallback' }
    },
  })
  return { ...host, spawns, get gateFallbackRuns() { return gateFallbackRuns } }
}

describe('WorkflowService 生产适配：spawn/resume 端口参数面', () => {
  const openService = (t: TestContext, host: WorkflowServiceHost) => {
    const service = new WorkflowService({ dataDir: createTempDir(t, 'wf-adapter-'), host, kv: createMemoryKvStore() })
    t.onTestFinished(() => service.close().catch(() => {}))
    return service
  }

  it('首调不带 cwd 注入，resume 原样携带 schema+gate 且不传 agentType/cwd/isolation', async (t) => {
    const host = makeExternalHost({ resumeReportsGate: true })
    const service = openService(t, host)
    const script =
      META('adapter-params') +
      'const a = await agent("第一阶段", { label: "a" })\n' +
      'const b = await agent("续接并验收", { resume: "a", schema: { type: "object", properties: { answer: { type: "number" } }, required: ["answer"], additionalProperties: false }, gate: "pnpm test" })\n' +
      'return [a, b]'
    const started = await service.run({ script, conversationId: 1 })
    const result = (await service.wait(started.id)) as unknown[]
    const summary = service.getRun(started.id)
    assert.equal(summary.status, 'completed', `run 应完成：${summary.error ?? JSON.stringify(summary.nodes)}`)
    assert.deepEqual(result, ['first done', { answer: 42 }])

    assert.equal(host.spawns.length, 2)
    const [first, second] = host.spawns
    assert.equal(first!.seq, 0)
    assert.ok(!('cwd' in first!.request))
    assert.equal(parseWorkflowSpawnMeta(first!.request.meta).runId, started.id)
    assert.equal(first!.request.resume, undefined)

    assert.equal(second!.seq, 1)
    for (const omitted of ['cwd', 'agentType', 'isolation', 'model'] as const) {
      assert.ok(!(omitted in second!.request), `resume 不得携带 ${omitted}`)
    }
    assert.deepEqual(second!.request.schema, {
      type: 'object',
      properties: { answer: { type: 'number' } },
      required: ['answer'],
      additionalProperties: false,
    })
    assert.equal(second!.request.gate, 'pnpm test')
    assert.match(String(second!.request.resume), /^wf_[0-9a-f]+:wf-agent-0$/)
    assert.equal(host.gateFallbackRuns, 0)
    const resumeNode = summary.nodes?.find((n) => n.kind === 'agent' && n.prompt === '续接并验收')
    assert.ok(resumeNode && resumeNode.gate?.ok === true)
  })

  it('外部 resume 不回报 gate：显式 gate_result_missing 失败，绝不本机补跑', async (t) => {
    const host = makeExternalHost({ resumeReportsGate: false })
    const service = openService(t, host)
    const script =
      META('adapter-gate-missing') +
      'const a = await agent("第一阶段", { label: "a" })\n' +
      'const b = await agent("续接不回报", { resume: "a", gate: "pnpm test" })\n' +
      'return [a, b]'
    const started = await service.run({ script, conversationId: 1 })
    assert.deepEqual(await service.wait(started.id), ['first done', null])
    const resumeNode = service.getRun(started.id).nodes?.find((n) => n.kind === 'agent' && n.prompt === '续接不回报')
    assert.ok(resumeNode && resumeNode.status === 'failed')
    assert.match(resumeNode.error ?? '', /gate_result_missing/)
    assert.match(resumeNode.error ?? '', /pane-remote-1/)
    assert.equal(host.gateFallbackRuns, 0)
  })

  it('Profile 外部路由（herdr 形态）：invokeSpawn 不注入 cwd，保留 Profile.workspace 路由空间', async (t) => {
    const host = makeExternalHost({ resumeReportsGate: false })
    const service = openService(t, host)
    const script = META(
      'adapter-herdr-route') + 'return await agent("herdr 路由", { agentType: "herdr:agy", label: "h" })'
    const started = await service.run({ script, conversationId: 1 })
    await service.wait(started.id)
    assert.equal(host.spawns.length, 1)
    assert.equal(host.spawns[0]!.request.agentType, 'herdr:agy')
    assert.ok(!('cwd' in host.spawns[0]!.request))
  })
})

async function openRealEnv(t: TestContext, dataDir: string) {
  const { kernel, faux } = await openMinimalRuntime([], { t, dataDir })
  const originalRunGate = kernel.agentSpawn.runGate.bind(kernel.agentSpawn)
  let gateFallbackRuns = 0
  ;(kernel.agentSpawn as unknown as { runGate: typeof kernel.agentSpawn.runGate }).runGate = (command, options) => {
    gateFallbackRuns++
    return originalRunGate(command, options)
  }
  return { kernel, faux, dataDir, get gateFallbackRuns() { return gateFallbackRuns } }
}

const pwdToolCall = () => fauxToolMsg('bash', { command: 'pwd' })

describe('真 KernelRuntime：cwd 继承与 resume 目录保真', () => {
  it('父会话非 Hub cwd 由新 child 继承（request>Profile>parent>Hub 链）', async (t) => {
    const dir = createTempDir(t, 'wf-adapter-inherit-')
    const parentDir = join(dir, 'parent-work')
    mkdirSync(parentDir, { recursive: true })
    const env = await openRealEnv(t, dir)

    const parent = await env.kernel.conversations.createConversation({ title: '工作会话', cwd: parentDir })
    const service = new WorkflowService({
      dataDir: dir,
      kv: createMemoryKvStore(),
      host: {
        spawnAgent: (request) => env.kernel.agentSpawn.spawnAgent(request),
        invokeAction: async (_p, actionId) => { throw new Error(`no actions: ${actionId}`) },
        listActions: () => [],
        getConversation: (id) => env.kernel.conversations.getConversation(id),
        abortConversationGuarded: (id) => env.kernel.conversations.abortConversationGuarded(id, {}),
        emitEvent: () => {},
      },
    })
    t.onTestFinished(() => service.close().catch(() => {}))
    await service.init()

    env.faux.setResponses([pwdToolCall(), fauxAssistantMessage('首段完成')])
    const started = await service.run({ script: META('real-inherit') + 'return await agent("首段", { label: "a" })',
      conversationId: parent.id })
    assert.equal(await service.wait(started.id), '首段完成')
    const summary = service.getRun(started.id)
    assert.equal(summary.status, 'completed', summary.error)

    const node = summary.nodes?.find((n) => n.kind === 'agent')
    assert.ok(node && node.effectiveCwd === parentDir && node.conversationId !== undefined)

    const detail = await env.kernel.conversations.getConversationDetail(node.conversationId, { limit: 50 })
    const bashEntry = [...detail.entries].reverse().find((e) => e.kind === 'pi.tool-result' &&
      JSON.stringify(e.model ?? '').includes('bash'))
    assert.ok(bashEntry)
    const parentPwdView = await localShellPwd(env.kernel, parentDir)
    assert.ok(JSON.stringify(bashEntry.model ?? '').includes(parentPwdView))
  })

  it('子会话经真实 action 改 cwd 后 resume：bash pwd 与 Gate 均在子 cwd，不被父 cwd 覆盖', async (t) => {
    const dir = createTempDir(t, 'wf-adapter-resume-')
    const parentDir = join(dir, 'parent-work')
    const childDir = join(dir, 'child-work')
    mkdirSync(parentDir, { recursive: true })
    mkdirSync(childDir, { recursive: true })
    const env = await openRealEnv(t, dir)

    const parent = await env.kernel.conversations.createConversation({ title: '续接会话', cwd: parentDir })
    let capturedChildId = 0
    await env.kernel.plugins.register({
      id: 'test:move',
      name: '目录迁移',
      definePlugin(ctx) {
        ctx.action<Record<string, never>, { movedTo: string }>({
          id: 'move',
          description: '把子会话工作目录迁移到 childDir',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          outputSchema: {
            type: 'object',
            properties: { movedTo: { type: 'string' } },
            required: ['movedTo'],
            additionalProperties: false,
          },
          handler: async () => {
            if (capturedChildId === 0) throw new Error('子会话尚未捕获（onResolved 未回报）')
            await env.kernel.conversations.updateConversation(capturedChildId, { cwd: childDir })
            return { movedTo: childDir }
          },
        })
      },
    })

    const service = new WorkflowService({
      dataDir: dir,
      kv: createMemoryKvStore(),
      host: {
        spawnAgent: (request) =>
          env.kernel.agentSpawn.spawnAgent({
            ...request,
            onResolved: (info) => {
              if (info.conversationId !== undefined) capturedChildId = info.conversationId
              request.onResolved?.(info)
            },
          }),
        invokeAction: (pluginId, actionId, input, context) => env.kernel.plugins.invokeAction(pluginId, actionId, input,
          context),
        listActions: () => env.kernel.plugins.listActions(),
        getConversation: (id) => env.kernel.conversations.getConversation(id),
        abortConversationGuarded: (id) => env.kernel.conversations.abortConversationGuarded(id, {}),
        emitEvent: (type, payload) => env.kernel.events.publish(type, payload),
        runGate: (command, context) => env.kernel.agentSpawn.runGate(command, context),
      },
    })
    t.onTestFinished(() => service.close().catch(() => {}))
    await service.init()

    const gateCountFile = join(childDir, 'gate-runs')
    writeFileSync(gateCountFile, '', { flag: 'w' })
    writeFileSync(join(childDir, '.gate-cwd-marker'), 'child', { flag: 'w' })
    const gateCmd = `printf x >> gate-runs && [ "$(cat .gate-cwd-marker)" = "child" ]`
    const schema = { type: 'object', properties: { answer: { type: 'number' } }, required: ['answer'],
      additionalProperties: false }

    const script =
      META('real-resume-cwd') +
      'const a = await agent("第一阶段", { label: "a" })\n' +
      'await action("test:move.move", {})\n' +
      `const b = await agent("续接（bash pwd 取证）", { resume: "a", schema: ${JSON.stringify(schema)},
        gate: ${JSON.stringify(gateCmd)} })\n` +
      'return [a, b]'

    env.faux.setResponses([
      fauxAssistantMessage('首段完成'),
      pwdToolCall(),
      fauxToolMsg('register_structured_output', { output: { answer: 7 } }),
      fauxAssistantMessage('续接完成'),
    ])

    const started = await service.run({ script, conversationId: parent.id })
    const result = (await service.wait(started.id)) as unknown[]
    const summary = service.getRun(started.id)
    assert.equal(summary.status, 'completed', summary.error)
    assert.deepEqual(result, ['首段完成', { answer: 7 }])

    assert.ok(capturedChildId > 0)
    assert.equal(env.kernel.conversations.getConversation(capturedChildId).cwd, childDir)

    const detail = await env.kernel.conversations.getConversationDetail(capturedChildId, { limit: 80 })
    const bashEntries = detail.entries.filter((e) => e.kind === 'pi.tool-result' &&
      JSON.stringify(e.model ?? '').includes('bash'))
    assert.ok(bashEntries.length >= 1)
    const childPwdView = await localShellPwd(env.kernel, childDir)
    assert.ok(JSON.stringify(bashEntries.at(-1)!.model ?? '').includes(childPwdView))
    assert.equal(readFileSync(gateCountFile, 'utf8'), 'x')
    assert.equal(env.gateFallbackRuns, 0)

    const nodes = summary.nodes?.filter((n) => n.kind === 'agent') ?? []
    assert.equal(nodes.length, 2)
    assert.equal(nodes.find((n) => n.prompt === '续接（bash pwd 取证）')?.gate?.ok, true)
  })
})
