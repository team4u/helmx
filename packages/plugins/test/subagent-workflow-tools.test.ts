import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { createEnvFabric } from '@helmx/envfabric'
import { SecretStash, type KernelRuntime } from '@helmx/kernel'
import { buildManagedEnv, runShell, type HelmxToolDeps } from '@helmx/kernel/testing'
import { NODE_ID_PATTERN, validateOrThrow, type AgentSpawnRequest, type HelmxPluginContext, type JsonSchema, type PluginToolSpec } from '@helmx/protocol'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { BACKGROUND_DELEGATION_GUIDELINE, BACKGROUND_STARTED_INSTRUCTION } from '../src/dispatch-guidelines.js'
import { createSwarmPlugin } from '../src/swarm.js'
import { registerWorkflowTools } from '../src/workflow/tools.js'
import { createWorktreePlugin } from '../src/worktree.js'
import { createTempDir, deferred, fauxToolMsg, openMinimalRuntime, waitFor, type FauxProviderHandle } from './helpers/plugin-test-env.js'
import { openWorkflowRuntime, toolResultText as msgResultText } from './helpers/workflow-plugin-host-harness.js'

type ToolMsg = { toolName?: string; toolCallId?: string; isError?: boolean; content?: Array<{ type: string; text?: string }>; details?: unknown }
type ConvDetail = { entries: Array<{ kind: string; model?: unknown[] }> }
type RegisteredTool = PluginToolSpec & { presentationMetaSchema?: JsonSchema }

const toolNameOf = (model: unknown[] | undefined) => (model?.[0] as ToolMsg | undefined)?.toolName
const findToolMsg = (detail: ConvDetail, toolName: string): ToolMsg => {
  const entry = [...detail.entries].reverse().find((e) => e.kind === 'pi.tool-result' && toolNameOf(e.model) === toolName)
  assert.ok(entry, `应存在 ${toolName} 的 pi.tool-result entry`)
  return (entry.model?.[0] ?? {}) as ToolMsg
}
const toolResultText = (detail: ConvDetail, toolName: string) => msgResultText(findToolMsg(detail, toolName))
const toolResultFirstBlock = (detail: ConvDetail, toolName: string) => {
  const first = (findToolMsg(detail, toolName).content ?? []).find((b) => b.type === 'text' && typeof b.text === 'string')
  assert.ok(first, `${toolName} 工具结果应至少有一个文本块`)
  return first.text!
}
const toolResultDetails = (detail: ConvDetail, toolName: string): Record<string, unknown> => {
  const d = findToolMsg(detail, toolName).details
  assert.ok(d && typeof d === 'object' && !Array.isArray(d), '应携带结构化 details')
  return d as Record<string, unknown>
}
const extractRunId = (text: string) => /"id":"(wf_[0-9a-zA-Z_-]+)"/.exec(text)?.[1]
const spawnObserver = (spawns: AgentSpawnRequest[]) => ({
  id: 'test:spawn-observer', name: 'spawn 观察者',
  definePlugin(ctx: { hook: { onAgentSpawn(fn: (p: AgentSpawnRequest) => void): void } }) { ctx.hook.onAgentSpawn((p) => { spawns.push(p) }) },
})

async function runTurn(kernel: KernelRuntime, faux: FauxProviderHandle, responses: Parameters<FauxProviderHandle['setResponses']>[0], prompt: string, cid = 1, limit = 50) {
  faux.setResponses(responses)
  await kernel.conversations.submitInput(cid, prompt)
  await kernel.conversations.waitForIdle(cid)
  return await kernel.conversations.getConversationDetail(cid, { limit })
}

function captureTools(opts: {
  workflows?: Record<string, unknown>
  host?: Record<string, unknown>
  resolveBackground?: (convId: number, explicit?: boolean) => { ok: true; background: boolean } | { ok: false; reason: string; message: string }
} = {}) {
  const tools = new Map<string, RegisteredTool>()
  const ctx = {
    host: { listConversations: () => [], redact: (t: string) => t, ...opts.host },
    tool(spec: RegisteredTool) { tools.set(spec.name, spec) },
  } as unknown as HelmxPluginContext
  registerWorkflowTools(ctx, {
    workflows: (opts.workflows ?? {}) as never,
    assertCanSpawn: () => {},
    resolveBackground: opts.resolveBackground ?? ((_c, explicit) => ({ ok: true, background: explicit === true })),
    syncRunsDoc: () => {},
  })
  return tools
}

describe('subagent 工具完整入参与执行元数据', () => {
  it('声明含全部新入参；agentType/cwd/model/effort 原样进入 agent_spawn hook；输出独立回报 conversationId', async (t) => {
    const spawns: AgentSpawnRequest[] = []
    const { dataDir: dir, kernel, faux } = await openWorkflowRuntime({ t, extraPlugins: [spawnObserver(spawns)] })
    let declared: { name: string; inputSchema: Record<string, unknown> } | undefined
    await kernel.plugins.register({
      id: 'test:declare-observer', name: '声明观察者',
      definePlugin(ctx) { ctx.hook.onBeforeTurn((p) => { declared = (p as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }).tools.find((x) => x.name === 'subagent') }) },
    })

    const childCwd = join(dir, 'child-work'); mkdirSync(childCwd, { recursive: true })
    const detail = await runTurn(kernel, faux, [
      fauxToolMsg('subagent', { prompt: '子任务', label: '  调研子任务  ', agentType: 'assistant', cwd: childCwd, model: 'faux/faux-1', effort: 'low', background: false }),
      fauxAssistantMessage('子代理的回答'), fauxAssistantMessage('主回合完成'),
    ], '派生子代理')

    assert.ok(declared)
    const props = declared.inputSchema['properties'] as Record<string, { type?: string; pattern?: string; enum?: unknown[]; description?: string }>
    for (const f of ['label', 'agentType', 'nodeId', 'cwd', 'isolation', 'resume', 'model', 'effort', 'fork']) assert.ok(props[f], `missing ${f}`)
    assert.deepEqual({ type: props['nodeId']!.type, pattern: props['nodeId']!.pattern, iso: props['isolation']!.enum, atPat: props['agentType']!.pattern }, { type: 'string', pattern: NODE_ID_PATTERN, iso: ['worktree'], atPat: undefined })
    assert.ok(props['nodeId']!.description?.includes('omit') && props['nodeId']!.description?.includes('Hub process host') && props['nodeId']!.description?.includes('Docker host'))
    assert.ok(props['background']!.description?.includes('Omit by default') && props['background']!.description?.includes('Never pass background: true'))
    assert.ok(props['model']!.description?.includes('tier/<id>') && props['agentType']!.description?.includes('tier/<id>') && props['agentType']!.description?.includes('Never'))

    assert.equal(spawns.length, 1)
    assert.deepEqual({ prompt: spawns[0]!.prompt, title: spawns[0]!.title, agentType: spawns[0]!.agentType, cwd: spawns[0]!.cwd, model: spawns[0]!.model, effort: spawns[0]!.effort, isolation: spawns[0]!.isolation }, {
      prompt: '子任务', title: '调研子任务', agentType: 'assistant', cwd: childCwd, model: 'faux/faux-1', effort: 'low', isolation: undefined,
    })

    const text = toolResultText(detail, 'subagent'), details = toolResultDetails(detail, 'subagent'), envelope = JSON.parse(text) as Record<string, unknown>
    const child = kernel.conversations.listConversations().find((c) => c.parentConversationId === 1)
    assert.ok(child && child.title === '调研子任务' && !text.includes('[subagent ') && envelope['result'] === '子代理的回答' && !('result' in details))
    for (const exec of [envelope['execution'], details['execution']] as Array<Record<string, unknown>>) {
      assert.deepEqual({ cid: exec['conversationId'], cwd: exec['effectiveCwd'] }, { cid: child.id, cwd: childCwd })
    }
    assert.equal(await kernel.conversations.getLastAssistantText(1), '主回合完成')
  })

  it('resume 续接：以首调返回的 conversationId 续接原会话，不新建；不覆写 title；不镜像 result', async (t) => {
    const spawns: AgentSpawnRequest[] = []
    const { kernel, faux } = await openWorkflowRuntime({ t, extraPlugins: [spawnObserver(spawns)] })

    await runTurn(kernel, faux, [fauxToolMsg('subagent', { prompt: '第一轮', background: false }), fauxAssistantMessage('第一轮回答'), fauxAssistantMessage('首回合完成')], '首调')
    const child = kernel.conversations.listConversations().find((c) => c.parentConversationId === 1)!
    assert.ok(child && spawns.length === 1)

    const detail = await runTurn(kernel, faux, [fauxToolMsg('subagent', { prompt: '第二轮', label: '续接标签', resume: String(child.id), background: false }), fauxAssistantMessage('续接回答'), fauxAssistantMessage('续接回合完成')], '续接')
    assert.deepEqual({ count: spawns.length, resume: spawns[1]!.resume, title: spawns[1]!.title }, { count: 2, resume: String(child.id), title: undefined })
    const children = kernel.conversations.listConversations().filter((c) => c.parentConversationId === 1)
    assert.deepEqual(children.map((c) => c.title), ['第一轮'])

    const text = toolResultText(detail, 'subagent'), details = toolResultDetails(detail, 'subagent'), envelope = JSON.parse(text) as Record<string, unknown>
    assert.ok(!text.includes('[subagent ') && !('result' in details) && envelope['result'] === '续接回答')
    assert.deepEqual([(details['execution'] as Record<string, unknown>)['conversationId'], (envelope['execution'] as Record<string, unknown>)['conversationId']], [child.id, child.id])
  })

  it('不合法 isolation/label/nodeId 与 resume+nodeId 显式拒绝零派生；合法 nodeId 透传', async (t) => {
    const spawns: AgentSpawnRequest[] = []
    const { kernel, faux } = await openWorkflowRuntime({ t, extraPlugins: [spawnObserver(spawns)] })

    for (const c of [
      { args: { prompt: '坏隔离', isolation: 'docker' }, prompt: '坏 isolation', must: ['isolation', 'worktree'], forbid: ['subagent_failed'] },
      { args: { prompt: '坏标签', label: { bad: true } as unknown as string }, prompt: '坏 label', must: ['label'], forbid: [] },
      { args: { prompt: '坏节点', nodeId: '_bad/node!', background: false }, prompt: '非法 nodeId', must: ['nodeId'], forbid: [] },
      { args: { prompt: '互斥调用', resume: '2', nodeId: 'gpu-1', background: false }, prompt: '互斥', must: ['nodeId 与 resume 互斥'], forbid: [] },
    ]) {
      const detail = await runTurn(kernel, faux, [fauxToolMsg('subagent', c.args), fauxAssistantMessage('回合完成')], c.prompt)
      assert.equal(spawns.length, 0)
      assert.equal(kernel.conversations.listConversations().filter((x) => x.parentConversationId === 1).length, 0)
      const text = toolResultText(detail, 'subagent')
      for (const m of c.must) assert.ok(text.includes(m), text.slice(0, 300))
      for (const f of c.forbid) assert.equal(text.includes(f), false)
    }

    await runTurn(kernel, faux, [fauxToolMsg('subagent', { prompt: '显式本机任务', nodeId: 'local', background: false }), fauxAssistantMessage('本机完成'), fauxAssistantMessage('主回合完成')], '指定 nodeId=local')
    assert.deepEqual({ count: spawns.length, nodeId: spawns[0]!.nodeId }, { count: 1, nodeId: 'local' })
  })

  it('agent_spawn handled 外部后端：onResolved 回传 executionId/effectiveCwd/worktree，且脱敏机密路径', async (t) => {
    const { kernel, faux } = await openWorkflowRuntime({ t, extraPlugins: [createWorktreePlugin()] })
    const secret = 'private-metadata-folder'
    kernel.stash.addRedaction(secret)
    let mode: 'plain' | 'secret' = 'plain'
    await kernel.plugins.register({
      id: 'test:external-backend', name: '外部后端',
      definePlugin(ctx) {
        ctx.hook.onAgentSpawn((req: AgentSpawnRequest) => {
          const base = mode === 'plain' ? '/srv/wt/helmx-42' : `/srv/${secret}/task`
          const branch = mode === 'plain' ? 'helmx/wf-run-1' : `helmx/${secret}/task`
          req.onResolved?.({ nodeId: 'local', executionId: 'pane-9', effectiveCwd: base, meta: { 'builtin:worktree': { worktree: { path: base, branch } } } })
          return { action: 'handled', result: { external: 'done', detail: 7 } }
        })
      },
    })

    const d1 = await runTurn(kernel, faux, [fauxToolMsg('subagent', { prompt: '外部任务', agentType: 'herdr:agy', background: false }), fauxAssistantMessage('外部回合完成')], '外部后端')
    const t1 = toolResultText(d1, 'subagent'), det1 = toolResultDetails(d1, 'subagent'), env1 = JSON.parse(t1) as Record<string, unknown>
    const expectedExec = { nodeId: 'local', executionId: 'pane-9', effectiveCwd: '/srv/wt/helmx-42', worktree: { path: '/srv/wt/helmx-42', branch: 'helmx/wf-run-1' } }
    assert.ok(!t1.includes('[subagent ') && !('result' in det1))
    assert.deepEqual({ r: env1['result'], e1: env1['execution'], e2: det1['execution'], children: kernel.conversations.listConversations().filter((c) => c.parentConversationId === 1).length }, { r: { external: 'done', detail: 7 }, e1: expectedExec, e2: expectedExec, children: 0 })

    mode = 'secret'
    const d2 = await runTurn(kernel, faux, [fauxToolMsg('subagent', { prompt: '检查元数据', agentType: 'herdr:pi', background: false }), fauxAssistantMessage('完成')], '执行脱敏任务', 1, 30)
    const raw = JSON.stringify(d2)
    assert.ok(raw.includes('pane-9') && raw.includes('[REDACTED]') && !raw.includes(secret))
  })
})

describe('SubagentWorkflow 工具入参贯通（真实引擎）', () => {
  const wfInspect = (kernel: KernelRuntime, runId: string) =>
    (kernel.plugins.invokeAction('builtin:workflow', 'inspect', { runId }) as Promise<{ run: WorkflowRunSummary }>).then((r) => r.run)

  it('args 对象/scriptPath/resumeFromRunId 贯通；非法组合与空白 label 显式失败', async (t) => {
    const { dataDir: dir, faux, kernel } = await openWorkflowRuntime({ t, autoStart: true, prefix: 'helmx-sa-wf1-' })
    const doubleScript = 'export const meta = { name: "tool-args-obj", description: "t" }\nreturn args.items.map((x) => x * 2)'

    const d1 = await runTurn(kernel, faux, [fauxToolMsg('SubagentWorkflow', { script: doubleScript, label: ' 自定义编排 ', args: { items: [1, 2, 3] }, background: false }), fauxAssistantMessage('编排回合完成')], '跑编排')
    const t1 = toolResultText(d1, 'SubagentWorkflow'), runId = extractRunId(t1)!
    assert.ok(runId)
    assert.deepEqual(toolResultDetails(d1, 'SubagentWorkflow'), { ok: true, runId, status: 'completed', label: '自定义编排' })
    const p1 = JSON.parse(t1) as { status: string; name?: string; result?: unknown }
    const done1 = await wfInspect(kernel, runId)
    assert.deepEqual({ s: p1.status, n: p1.name, r: p1.result, dn: done1.name, dr: done1.result }, { s: 'completed', n: '自定义编排', r: [2, 4, 6], dn: '自定义编排', dr: [2, 4, 6] })

    const scriptFile = join(dir, 'wf-script-file.js')
    writeFileSync(scriptFile, 'export const meta = { name: "tool-script-path", description: "t" }\nreturn args.base + 30')
    const d2 = await runTurn(kernel, faux, [fauxToolMsg('SubagentWorkflow', { scriptPath: scriptFile, args: { base: 12 }, background: false }), fauxAssistantMessage('完成')], '跑 scriptPath')
    assert.equal((await wfInspect(kernel, extractRunId(toolResultText(d2, 'SubagentWorkflow'))!)).result, 42)

    const d3 = await runTurn(kernel, faux, [fauxToolMsg('SubagentWorkflow', { resumeFromRunId: runId, background: false }), fauxAssistantMessage('完成')], '断点恢复')
    const done3 = await wfInspect(kernel, extractRunId(toolResultText(d3, 'SubagentWorkflow'))!)
    assert.deepEqual({ result: done3.result, replayedFrom: done3.replayedFrom }, { result: [2, 4, 6], replayedFrom: runId })

    for (const bad of [
      { args: { script: 'export const meta = { name: "x", description: "t" }\nreturn 1', scriptPath: '/tmp/other.js' }, must: ['workflow_failed', 'exactly one of'] },
      { args: { script: 'export const meta = { name: "x", description: "t" }\nreturn 1', label: ' ' }, must: ['workflow_failed', 'label'] },
    ]) {
      const dbad = await runTurn(kernel, faux, [fauxToolMsg('SubagentWorkflow', bad.args), fauxAssistantMessage('完成')], '非法组合')
      const txt = toolResultText(dbad, 'SubagentWorkflow')
      for (const m of bad.must) assert.ok(txt.includes(m), txt.slice(0, 300))
    }
  })

  it('JSON 字符串或双重序列化 args 自动规范化并落盘真对象；subagent 失败仍保留 structuredOutput.execution', async (t) => {
    const { dataDir: dir, faux, kernel } = await openWorkflowRuntime({ t, autoStart: true, prefix: 'helmx-sa-wf3-' })
    for (const c of [
      { script: 'export const meta = { name: "str-args-probe", description: "p" }\nreturn { type: typeof args, count: args.topics.length, n: args.n, topics: args.topics }', args: '{"topics": ["星辰", "大海"], "n": 42}', expectedResult: { type: 'object', count: 2, n: 42, topics: ['星辰', '大海'] }, expectedPersisted: { topics: ['星辰', '大海'], n: 42 } },
      { script: 'export const meta = { name: "double-str-args", description: "d" }\nreturn args.items.map((x) => x * 2)', args: JSON.stringify('{"items": [10, 20]}'), expectedResult: [20, 40], expectedPersisted: { items: [10, 20] } },
    ]) {
      const detail = await runTurn(kernel, faux, [fauxToolMsg('SubagentWorkflow', { script: c.script, args: c.args, background: false }), fauxAssistantMessage('完成')], '跑字符串 args')
      const txt = toolResultText(detail, 'SubagentWorkflow'), runId = extractRunId(txt)!
      const parsed = JSON.parse(txt) as { status: string; result?: unknown }
      assert.ok(runId && parsed.status === 'completed')
      assert.deepEqual(parsed.result, c.expectedResult)
      assert.ok(((await kernel.plugins.invokeAction('builtin:workflow', 'runs', { conversationId: 1 })) as { runs: Array<{ id: string }> }).runs.some((r) => r.id === runId))
      assert.deepEqual((JSON.parse(readFileSync(join(dir, 'plugins', 'builtin%3Aworkflow', 'runs', `${runId}.detail.json`), 'utf-8')) as { args?: unknown }).args, c.expectedPersisted)
    }

    const errDetail = await runTurn(kernel, faux, [fauxToolMsg('subagent', { prompt: '会失败的任务', background: false }, { id: 'call-err-1' }), fauxAssistantMessage([{ type: 'thinking', thinking: '只有思考没有正文' }]), fauxAssistantMessage('主回合继续')], '派生会失败的子代理')
    const errText = toolResultText(errDetail, 'subagent'), structured = toolResultDetails(errDetail, 'subagent')
    const child = kernel.conversations.listConversations().find((c) => c.parentConversationId === 1)!
    assert.ok(errText.includes('subagent_failed') && !errText.includes('[subagent ') && errText.includes(String(child.id)))
    assert.deepEqual({ cid: (structured['execution'] as Record<string, unknown>)['conversationId'], callId: child.parentToolCallId }, { cid: child.id, callId: 'call-err-1' })
  })
})

describe('buildManagedEnv 与 runGate/runShell options.env 注入', () => {
  it('buildManagedEnv 与 runShell 无 provider 时剥除 HELMX_TOKEN；runGate 三级合并（process.env < options.env < 受管变量）', async (t) => {
    const dir = createTempDir(t, 'helmx-sa-env-')
    const stash = new SecretStash()
    const deps: HelmxToolDeps = { envFabric: createEnvFabric({}).execution, dataDir: dir, defaultCwd: dir, hubUrl: 'http://127.0.0.1:3202', redact: (s) => stash.redact(s), artifacts: null as never }
    assert.equal(buildManagedEnv(deps, '/work', 3)['HELMX_TOKEN'], undefined)
    assert.equal(buildManagedEnv({ ...deps, processToken: () => 'managed-tok' }, '/work', 3)['HELMX_TOKEN'], 'managed-tok')

    const shellRes = await runShell(deps, 'echo "${HELMX_TOKEN:-UNSET} $CUSTOM_KEY"', { cwd: dir, env: { HELMX_TOKEN: 'stale-injected', CUSTOM_KEY: 'visible' } })
    assert.ok(shellRes.ok && shellRes.output.includes('UNSET') && shellRes.output.includes('visible'))

    const { dataDir: gDir, kernel } = await openMinimalRuntime([], { t, autoStart: false, hubUrl: 'http://127.0.0.1:3999' })
    const gate = await kernel.agentSpawn.runGate('printf "%s|%s|%s|%s" "$CI_TOOL_HOME" "$HELMX_CWD" "$HELMX_HUB_URL" "${HELMX_TOKEN:+set}"', {
      cwd: gDir, conversationId: 1, env: { CI_TOOL_HOME: '/opt/ci-tools', HELMX_CWD: '/evil-cwd', HELMX_HUB_URL: 'http://evil.example', HELMX_TOKEN: 'injected-stale-token' },
    })
    assert.equal(gate.ok, true, gate.output)
    assert.deepEqual(gate.output.split('|'), ['/opt/ci-tools', gDir, 'http://127.0.0.1:3999', 'set'])
    assert.equal(gate.output.includes('injected-stale-token'), false)

    process.env['HELMX_GATE_TEST_BASE'] = 'from-host'
    try {
      const g2 = await kernel.agentSpawn.runGate('printf "%s" "$HELMX_GATE_TEST_BASE"', { cwd: gDir, env: { HELMX_GATE_TEST_BASE: 'from-inject' } })
      assert.ok(g2.ok && g2.output.includes('from-inject'))
    } finally { delete process.env['HELMX_GATE_TEST_BASE'] }
  })
})

describe('subagent / SubagentWorkflow presentationMeta 轻量投影、tier 纠偏与派工指引', () => {
  it('subagent：presentationMetaSchema 剥离大 result 与内部 worktree 元字段；后台提示文本与非法 nodeId/互斥拦截', async () => {
    const largeResult = 'x'.repeat(40_000)
    const execution = { nodeId: 'local', conversationId: 21, effectiveCwd: '/wt/sub-21', meta: { 'builtin:worktree': { worktree: { id: 'local:/wt/sub-21', path: '/wt/sub-21', branch: 'helmx/sub-21', repoRoot: '/repo', baseCommit: 'abc1234' } } } }
    const runRecord = { id: 'wf_sub_1', name: 'subagent', conversationId: 1, kind: 'subagent' as const, status: 'running' as const, createdAt: 1, updatedAt: 2, result: largeResult }
    let syncOutcome: { ok: true; value: string } | { ok: false; error: string } = { ok: true, value: largeResult }
    const subTool = captureTools({
      workflows: { findRunByParentToolCall: () => undefined, startBackgroundAgent: async () => ({ run: runRecord, execution }), getRun: () => runRecord, loadRunHeaderAndDetail: () => ({ header: { ...runRecord, phase: 'running', execution }, detail: { id: runRecord.id } }), isHostClosing: () => false, isAutoRecoverOnRestart: () => false },
      host: { spawnAgent: async (req: AgentSpawnRequest) => { req.onResolved?.(execution); if (!syncOutcome.ok) throw new Error(syncOutcome.error); return syncOutcome.value } },
    }).get('subagent')!
    assert.ok(subTool.structuredOutputSchema && subTool.presentationMetaSchema)

    const settled = (await subTool.execute({ prompt: '大载荷子代理', background: false }, { conversationId: 1, callId: 'call_sa_1' })) as { output: Array<{ text?: string }>; structuredOutput: Record<string, unknown>; presentationMeta: Record<string, unknown> }
    assert.ok(settled.output.length === 1 && !settled.output[0]!.text!.includes('Started, not completed') && !settled.output[0]!.text!.includes('end your turn'))
    assert.ok(settled.structuredOutput['result'] === largeResult && !('result' in settled.presentationMeta) && JSON.stringify(settled.presentationMeta).length < 512)
    validateOrThrow(subTool.presentationMetaSchema, settled.presentationMeta, 'subagent.presentationMeta')
    assert.deepEqual(settled.presentationMeta, { ok: true, status: 'completed', execution: { nodeId: 'local', conversationId: 21, effectiveCwd: '/wt/sub-21', worktree: { id: 'local:/wt/sub-21', path: '/wt/sub-21', branch: 'helmx/sub-21' } } })

    const bg = (await subTool.execute({ prompt: '后台子代理', background: true }, { conversationId: 1, callId: 'call_sa_bg' })) as { output: Array<{ text?: string }>; structuredOutput: Record<string, unknown>; presentationMeta: Record<string, unknown> }
    validateOrThrow(subTool.presentationMetaSchema, bg.presentationMeta, 'subagent.bg.presentationMeta')
    assert.ok(bg.presentationMeta['background'] === true && bg.presentationMeta['runId'] === 'wf_sub_1' && !('result' in bg.presentationMeta))
    const bgText = bg.output.map((b) => b.text ?? '').join('\n')
    assert.ok(
      bgText.includes('Started, not completed') &&
        bgText.includes('end your turn') &&
        bgText.includes('deliver the result automatically') &&
        bgText.includes('wake an idle conversation') &&
        bgText.includes('Do not poll or block this turn') &&
        JSON.parse(bg.output[0]!.text!)['background'] === true,
    )
    assert.equal(
      JSON.stringify(bg.structuredOutput).includes('Started, not completed') ||
        JSON.stringify(bg.structuredOutput).includes('end your turn') ||
        JSON.stringify(bg.presentationMeta).includes('Started, not completed') ||
        JSON.stringify(bg.presentationMeta).includes('end your turn'),
      false,
    )

    const doneRun = { ...runRecord, id: 'wf_sub_done_1', status: 'completed' as const }
    const subReplay = (await captureTools({
      workflows: { findRunByParentToolCall: (_c: number, id: string) => (id === 'call_sa_replay' ? doneRun : undefined), getRun: () => doneRun, loadRunHeaderAndDetail: () => ({ header: { ...doneRun, phase: 'settled', execution }, detail: { id: doneRun.id } }), isHostClosing: () => false, isAutoRecoverOnRestart: () => false },
    }).get('subagent')!.execute({ prompt: '终态重放', background: true }, { conversationId: 1, callId: 'call_sa_replay' })) as { output: Array<{ text?: string }>; presentationMeta: Record<string, unknown> }
    assert.deepEqual({ len: subReplay.output.length, status: subReplay.presentationMeta['status'] }, { len: 1, status: 'completed' })
    assert.equal(subReplay.output[0]!.text!.includes('Started, not completed') || subReplay.output[0]!.text!.includes('end your turn'), false)

    syncOutcome = { ok: false, error: largeResult }
    const failed = (await subTool.execute({ prompt: '失败', background: false }, { conversationId: 1, callId: 'call_sa_fail' })) as { isError: boolean; structuredOutput: Record<string, unknown>; presentationMeta: Record<string, unknown> }
    assert.ok(failed.isError && failed.structuredOutput['result'] === largeResult && !('result' in failed.presentationMeta))
    validateOrThrow(subTool.presentationMetaSchema, failed.presentationMeta, 'subagent.failed.presentationMeta')

    for (const [callId, args, errRe] of [
      ['bad_iso', { prompt: '坏参数', isolation: 'docker' }, undefined],
      ...(['_bad', 'bad/node', '', 123] as const).map((n) => [`bad_node_${String(n)}`, { prompt: '坏节点', nodeId: n }, undefined] as const),
      ['conflict', { prompt: '冲突', resume: '21', nodeId: 'gpu-1' }, /nodeId 与 resume 互斥/],
    ] as Array<[string, Record<string, unknown>, RegExp | undefined]>) {
      const r = (await subTool.execute(args, { conversationId: 1, callId })) as { isError: boolean; structuredOutput: Record<string, unknown>; presentationMeta: Record<string, unknown> }
      assert.deepEqual({ err: r.isError, ok: r.structuredOutput['ok'], meta: r.presentationMeta }, { err: true, ok: false, meta: { ok: false } })
      if (errRe) assert.match(String(r.structuredOutput['result']), errRe)
      validateOrThrow(subTool.presentationMetaSchema, r.presentationMeta, `subagent.${callId}`)
    }
  })

  it('SubagentWorkflow：presentationMeta 仅存轻量索引；终态重放不谎称仍在执行；异常失败路径合规', async () => {
    const hugeRun = { id: 'wf_big_1', name: '全量验收编排', conversationId: 1, status: 'completed' as const, createdAt: 1, updatedAt: 2, result: 'y'.repeat(40_000), nodes: [{ id: 'n1', kind: 'agent', status: 'done', output: 'z'.repeat(20_000) }], progress: [{ at: 1, kind: 'log', message: 'log-entry' }] }
    let currentRun = hugeRun
    const wfTool = captureTools({ workflows: { findRunByParentToolCall: () => undefined, run: async () => currentRun, getRun: () => currentRun, waitForeground: async () => 'settled', isHostClosing: () => false, isAutoRecoverOnRestart: () => false } }).get('SubagentWorkflow')!
    assert.ok(wfTool.structuredOutputSchema && wfTool.presentationMetaSchema)
    const bgDesc = (wfTool.inputSchema as { properties?: Record<string, { description?: string }> }).properties!['background']?.description ?? ''
    assert.ok(bgDesc.includes('Omit by default') && bgDesc.includes('Never pass background: true'))

    const settled = (await wfTool.execute({ script: 'return 1', background: false }, { conversationId: 1, callId: 'call_wf_1' })) as { output: Array<{ text?: string }>; structuredOutput: Record<string, unknown>; presentationMeta: Record<string, unknown> }
    assert.ok(settled.output.length === 1 && !settled.output[0]!.text!.includes('Started, not completed') && !settled.output[0]!.text!.includes('end your turn'))
    assert.deepEqual(settled.structuredOutput['summary'], hugeRun)
    assert.deepEqual(settled.presentationMeta, { ok: true, runId: 'wf_big_1', status: 'completed', label: '全量验收编排' })
    validateOrThrow(wfTool.presentationMetaSchema, settled.presentationMeta, 'workflow.presentationMeta')
    assert.ok(JSON.stringify(settled.presentationMeta).length < 256)

    currentRun = { ...hugeRun, status: 'running' as never }
    const bg = (await wfTool.execute({ script: 'return 1', background: true }, { conversationId: 1, callId: 'call_wf_bg' })) as { output: Array<{ text?: string }>; structuredOutput: Record<string, unknown>; presentationMeta: Record<string, unknown> }
    assert.deepEqual({ bg: bg.structuredOutput['background'], sum: bg.structuredOutput['summary'], meta: bg.presentationMeta }, { bg: true, sum: currentRun, meta: { ok: true, background: true, runId: 'wf_big_1', status: 'running', label: '全量验收编排' } })
    validateOrThrow(wfTool.presentationMetaSchema, bg.presentationMeta, 'workflow.bg.presentationMeta')
    const bgText = bg.output.map((b) => b.text ?? '').join('\n')
    assert.ok(
      bgText.includes('Started, not completed') &&
        bgText.includes('end your turn') &&
        bgText.includes('deliver the result automatically') &&
        bgText.includes('wake an idle conversation') &&
        bgText.includes('Do not poll or block this turn') &&
        JSON.parse(bg.output[0]!.text!)['background'] === true,
    )
    assert.equal(
      JSON.stringify(bg.structuredOutput).includes('Started, not completed') ||
        JSON.stringify(bg.structuredOutput).includes('end your turn') ||
        JSON.stringify(bg.presentationMeta).includes('Started, not completed') ||
        JSON.stringify(bg.presentationMeta).includes('end your turn'),
      false,
    )

    const replayRun = { ...hugeRun, id: 'wf_done_1', status: 'completed' as const }
    const replay = (await captureTools({ workflows: { findRunByParentToolCall: (_c: number, id: string) => (id === 'call_wf_replay' ? replayRun : undefined), getRun: () => replayRun, isHostClosing: () => false, isAutoRecoverOnRestart: () => false } }).get('SubagentWorkflow')!.execute({ script: 'return 1', background: true }, { conversationId: 1, callId: 'call_wf_replay' })) as { output: Array<{ text?: string }>; presentationMeta: Record<string, unknown> }
    assert.deepEqual({ len: replay.output.length, status: replay.presentationMeta['status'] }, { len: 1, status: 'completed' })
    assert.equal(replay.output[0]!.text!.includes('Started, not completed') || replay.output[0]!.text!.includes('end your turn'), false)

    const errRes = (await captureTools({ workflows: { findRunByParentToolCall: () => undefined, run: async () => { throw new Error('boom') }, isHostClosing: () => false, isAutoRecoverOnRestart: () => false } }).get('SubagentWorkflow')!.execute({ script: 'throw 1', background: false }, { conversationId: 1, callId: 'call_wf_err' })) as { isError: boolean; structuredOutput: Record<string, unknown>; presentationMeta: Record<string, unknown> }
    assert.deepEqual({ isError: errRes.isError, summary: errRes.structuredOutput['summary'], meta: errRes.presentationMeta }, { isError: true, summary: 'boom', meta: { ok: false, status: 'failed' } })
    validateOrThrow(wfTool.presentationMetaSchema, errRes.presentationMeta, 'workflow.err.presentationMeta')
  })

  it('人类会话默认后台传 agentType: tier/* 同步拦截：返回 isError 纠偏提示、零 WorkflowRun、零 worktree、零 agent_spawn', async (t) => {
    const spawns: AgentSpawnRequest[] = []
    const { kernel, faux } = await openWorkflowRuntime({ t, prefix: 'helmx-subagent-tier-guard-', extraPlugins: [createWorktreePlugin(), spawnObserver(spawns)] })
    for (const c of [
      { args: { prompt: '审查改动', agentType: 'tier/reviewer' }, tier: 'tier/reviewer' },
      { args: { prompt: '隔离开发', agentType: 'tier/coder', isolation: 'worktree' }, tier: 'tier/coder' },
    ]) {
      const detail = await runTurn(kernel, faux, [fauxToolMsg('subagent', c.args), fauxAssistantMessage('收到纠偏提示')], `派发 ${c.tier}`, 1, 30)
      assert.equal(findToolMsg(detail, 'subagent').isError, true)
      const txt = toolResultText(detail, 'subagent')
      assert.ok(txt.includes(c.tier) && txt.includes('model') && !txt.toLowerCase().includes('illegal profile id'), txt)
      assert.deepEqual(((await kernel.plugins.invokeAction('builtin:workflow', 'runs', {})) as { runs: unknown[] }).runs, [])
      assert.deepEqual(((await kernel.plugins.invokeAction('builtin:worktree', 'list_worktrees', {})) as { worktrees: unknown[] }).worktrees, [])
      assert.equal(spawns.length, 0)
      assert.equal(kernel.conversations.listConversations().filter((x) => x.parentConversationId === 1).length, 0)
    }
  })

  it('派工指引静态契约与真实请求投影（人类 vs 自动化会话、swarm 与 workflow 同门槛）', async (t) => {
    const tools = captureTools()
    const subG = tools.get('subagent')!.promptGuidelines ?? [], wfG = tools.get('SubagentWorkflow')!.promptGuidelines ?? []
    const jSub = subG.join(' | '), jWf = wfG.join(' | ')
    assert.ok(subG.some((g) => g.startsWith('Work directly in the current turn') && g.includes('do not delegate just because a task is large, multi-step, or splittable')))
    assert.ok(jSub.includes('user explicitly asks for delegation or multi-agent collaboration') && jSub.includes('isolated worktree or branch') && jSub.includes('workspace requirement, not a delegation reason') && !jSub.includes('must land in an isolated worktree or branch (pass isolation'))
    assert.ok(jSub.includes('only in human conversations') && jSub.includes('ownedBy="human"') && jSub.includes('ownedBy="helmx"') && jSub.includes('run subagent calls synchronously'))
    assert.ok(subG.some((g) => g.includes('one self-contained subtask') && g.includes('SubagentWorkflow') && g.includes('peer collaboration board')))
    assert.ok(wfG.some((g) => g.startsWith('Reserve SubagentWorkflow') && g.includes('fixed sequence of steps alone is not a reason')) && wfG.some((g) => g.toLowerCase().includes('not for a single self-contained subtask')) && wfG.some((g) => g.startsWith('Work directly in the current turn')))
    for (const [g, j] of [[subG, jSub], [wfG, jWf]] as const) {
      assert.equal(j.includes('Never pass background: true') || j.includes('Omit by default'), false)
      assert.ok(g.includes(BACKGROUND_DELEGATION_GUIDELINE))
      assert.ok(j.includes('end your turn') && j.includes('wakes an idle conversation') && j.includes('Never keep a turn open by polling or blocking'))
    }
    for (const name of ['subagent', 'SubagentWorkflow']) {
      const desc = tools.get(name)!.description
      assert.ok(
        desc.includes('started handle (not a completed result)') &&
          desc.includes('automatic settlement delivery') &&
          desc.includes('automated sessions run synchronously'),
        `${name} 描述须说明用途及后台启动句柄与同步执行语义`,
      )
    }

    const { kernel, faux } = await openWorkflowRuntime({ t, prefix: 'helmx-dispatch-projection-', extraPlugins: [createWorktreePlugin(), createSwarmPlugin()], autoStart: true })
    const captures: Array<{ toolNames: string[]; sectionsById: Record<string, string> }> = []
    const capture = (ctx: { messages: unknown[] }) => {
      const msgs = ctx.messages as unknown as Record<string, unknown>[], sectionsById: Record<string, string> = {}
      for (const m of msgs) if (m['role'] === 'system' && m['sections'] && typeof m['sections'] === 'object') for (const [k, v] of Object.entries(m['sections'] as Record<string, unknown>)) if (typeof v === 'string') sectionsById[k] = v
      captures.push({ toolNames: getCurrentTools(msgs as never).map((x) => x.name), sectionsById })
      return fauxAssistantMessage('projection captured')
    }
    faux.setResponses([capture, capture, capture])

    const human = await kernel.conversations.createConversation({ title: 'human projection' })
    await kernel.conversations.submitInput(human.id, '请处理任务'); await kernel.conversations.waitForIdle(human.id)
    const hm = captures.at(-1)!, hg = hm.sectionsById['prompt.tools.guidelines'] ?? ''
    for (const name of ['subagent', 'SubagentWorkflow', 'swarm_create_group']) assert.ok(hm.toolNames.includes(name))
    assert.ok(hg.includes('- subagent: Work directly in the current turn') && hg.includes('- swarm_create_group: Work directly in the current turn') && hg.includes('only in human conversations'))
    assert.ok(hg.includes(`- subagent: ${BACKGROUND_DELEGATION_GUIDELINE}`) && hg.includes(`- SubagentWorkflow: ${BACKGROUND_DELEGATION_GUIDELINE}`))
    const swarmLines = hg.split('\n').filter((l) => l.startsWith('- swarm_create_group:')).join('\n')
    assert.equal(swarmLines.includes('subagent') || swarmLines.includes('SubagentWorkflow'), false)

    const auto = await kernel.conversations.createConversation({ title: 'automation projection' })
    kernel.ownership.markOwnership(auto.id, 'helmx')
    await kernel.conversations.submitInput(auto.id, '自动任务'); await kernel.conversations.waitForIdle(auto.id)
    const am = captures.at(-1)!, ag = am.sectionsById['prompt.tools.guidelines'] ?? ''
    assert.ok(am.toolNames.includes('subagent') && !am.toolNames.includes('swarm_create_group'))
    assert.ok(ag.includes('- subagent: Work directly in the current turn') && ag.includes('ownedBy="helmx"') && ag.includes('run subagent calls synchronously') && !ag.includes('long-running task should not block the conversation'))
  })
})

describe('subagent 并发重复派工护栏', () => {
  it('同步与后台路径重复派工拦截（含嵌套 schema 键序差异）、不同 label / 同 callId 重放放行、完成后解除拦截', async () => {
    const gates: Array<() => void> = []; let spawnCount = 0
    const syncSub = captureTools({
      workflows: { findRunByParentToolCall: () => undefined, listActiveSubagentRuns: () => [], isHostClosing: () => false, isAutoRecoverOnRestart: () => false },
      host: { spawnAgent: async () => { spawnCount++; await new Promise<void>((r) => gates.push(r)); return `done-${spawnCount}` } },
      resolveBackground: (_c, explicit) => ({ ok: true, background: explicit !== false }),
    }).get('subagent')!

    const p1 = syncSub.execute({ prompt: '修复构建', isolation: 'worktree', schema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'string' } } }, background: false }, { conversationId: 1, callId: 'c-sync-1' })
    const dup = (await syncSub.execute({ prompt: '修复构建', isolation: 'worktree', schema: { properties: { b: { type: 'string' }, a: { type: 'number' } }, type: 'object' }, background: false }, { conversationId: 1, callId: 'c-sync-2' })) as { isError?: boolean; structuredOutput?: Record<string, unknown> }
    assert.ok(dup.isError && /duplicate_subagent_call/.test(String(dup.structuredOutput?.['result'])) && /c-sync-1/.test(String(dup.structuredOutput?.['result'])) && spawnCount === 1)

    const p3 = syncSub.execute({ prompt: '修复构建', label: 'attempt-2', isolation: 'worktree', schema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'string' } } }, background: false }, { conversationId: 1, callId: 'c-sync-3' })
    assert.equal(spawnCount, 2)
    for (const r of gates) r()
    assert.equal(((await p1) as { structuredOutput?: Record<string, unknown> }).structuredOutput?.['ok'], true)
    assert.equal(((await p3) as { structuredOutput?: Record<string, unknown> }).structuredOutput?.['ok'], true)
    gates.length = 0
    const p4 = syncSub.execute({ prompt: '修复构建', isolation: 'worktree', schema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'string' } } }, background: false }, { conversationId: 1, callId: 'c-sync-4' })
    for (const r of gates) r()
    assert.ok(((await p4) as { structuredOutput?: Record<string, unknown> }).structuredOutput?.['ok'] === true && spawnCount === 3)

    const activeRuns: Array<{ runId: string; parentToolCallId?: string; status: 'running' | 'completed'; spec: Record<string, unknown>; header: Record<string, unknown> }> = []
    let seq = 0
    const bgSub = captureTools({
      resolveBackground: (_c, explicit) => ({ ok: true, background: explicit !== false }),
      workflows: {
        findRunByParentToolCall: (cid: number, callId: string) => activeRuns.find((r) => r.parentToolCallId === callId && cid === 1)?.header,
        listActiveSubagentRuns: () => activeRuns.filter((r) => r.status === 'running').map((r) => ({ runId: r.runId, parentToolCallId: r.parentToolCallId, spec: r.spec })),
        startBackgroundAgent: async (req: AgentSpawnRequest, opts?: { parentToolCallId?: string; label?: string }) => {
          const runId = `wf_bg_${++seq}`
          const header = { id: runId, name: opts?.label ?? 'subagent', conversationId: 1, kind: 'subagent', status: 'running', phase: 'running', parentToolCallId: opts?.parentToolCallId }
          activeRuns.push({ runId, parentToolCallId: opts?.parentToolCallId, status: 'running', spec: { agentId: `${runId}:subagent-0`, requestId: `helmx:spawn:${runId}`, prompt: req.prompt, ...(opts?.label ? { label: opts.label } : {}), ...(req.isolation === 'worktree' ? { isolation: 'worktree' } : {}) }, header })
          return { run: header, execution: { conversationId: 100 + seq, nodeId: 'local' } }
        },
        getRun: (id: string) => activeRuns.find((r) => r.runId === id)!.header,
        loadRunHeaderAndDetail: (id: string) => ({ header: activeRuns.find((r) => r.runId === id)!.header, detail: { id } }),
        isHostClosing: () => false, isAutoRecoverOnRestart: () => false,
      },
    }).get('subagent')!

    assert.deepEqual(((await bgSub.execute({ prompt: '后台审查', isolation: 'worktree' }, { conversationId: 1, callId: 'c-bg-1' })) as { structuredOutput?: Record<string, unknown> }).structuredOutput?.['runId'], 'wf_bg_1')
    const dupBg = (await bgSub.execute({ prompt: '后台审查', isolation: 'worktree' }, { conversationId: 1, callId: 'c-bg-2' })) as { isError?: boolean; structuredOutput?: Record<string, unknown> }
    assert.ok(dupBg.isError && /duplicate_subagent_call/.test(String(dupBg.structuredOutput?.['result'])) && /wf_bg_1/.test(String(dupBg.structuredOutput?.['result'])))
    const replayBg = (await bgSub.execute({ prompt: '后台审查', isolation: 'worktree' }, { conversationId: 1, callId: 'c-bg-1' })) as { isError?: boolean; structuredOutput?: Record<string, unknown> }
    assert.deepEqual({ isError: replayBg.isError, runId: replayBg.structuredOutput?.['runId'] }, { isError: undefined, runId: 'wf_bg_1' })
    assert.equal(((await bgSub.execute({ prompt: '后台审查', label: 'shard-2', isolation: 'worktree' }, { conversationId: 1, callId: 'c-bg-3' })) as { structuredOutput?: Record<string, unknown> }).structuredOutput?.['runId'], 'wf_bg_2')
    activeRuns[0]!.status = 'completed'; activeRuns[0]!.header['status'] = 'completed'
    assert.equal(((await bgSub.execute({ prompt: '后台审查', isolation: 'worktree' }, { conversationId: 1, callId: 'c-bg-4' })) as { structuredOutput?: Record<string, unknown> }).structuredOutput?.['runId'], 'wf_bg_3')
  })

  it('端到端：同一条 assistant 消息并行调用两个完全一致的 subagent 时只派生一个子任务并显式拒绝重复调用', async (t) => {
    const { faux, kernel } = await openWorkflowRuntime({ t, autoStart: true, prefix: 'helmx-sa-parallel-dup-' })
    const detail = await runTurn(kernel, faux, [
      fauxAssistantMessage([fauxToolCall('subagent', { prompt: '并行重复派工任务' }, { id: 'dup-call-1' }), fauxToolCall('subagent', { prompt: '并行重复派工任务' }, { id: 'dup-call-2' })], { stopReason: 'toolUse' }),
      ...Array.from({ length: 6 }, () => fauxAssistantMessage('完成响应')),
    ], '并行派两个一模一样的任务', 1, 100)
    const results = detail.entries.filter((e) => e.kind === 'pi.tool-result' && toolNameOf(e.model) === 'subagent').map((e) => e.model?.[0] as ToolMsg)
    assert.equal(results.length, 2)
    const dup = results.find((r) => r.toolCallId === 'dup-call-2')!
    assert.ok(dup.isError && /duplicate_subagent_call/.test(msgResultText(dup)))
    assert.equal(((await kernel.plugins.invokeAction('builtin:workflow', 'runs', { conversationId: 1 })) as { runs: unknown[] }).runs.length, 1)
  })
})

describe('subagent.resume 对 runId (wf_*) 的解析与运行中前置拦截', () => {
  function setupResume(opts: {
    ownership?: 'human' | 'helmx'
    headers?: Record<string, Record<string, unknown>>
    activeRuns?: Array<{ runId: string; parentToolCallId?: string; spec: Record<string, unknown>; execution?: Record<string, unknown>; childConversationIds?: number[] }>
    byParentCall?: Record<string, Record<string, unknown>>
    onStartBg?: (req: AgentSpawnRequest) => Promise<unknown>
  }) {
    const bgCalls: AgentSpawnRequest[] = [], owner = opts.ownership ?? 'human'
    const subagent = captureTools({
      host: { getConversationOwnership: () => owner, spawnAgent: async () => 'sync-resumed' },
      resolveBackground: (_c, explicit) => (explicit === true && owner !== 'human' ? { ok: false, reason: 'background_not_allowed', message: 'not allowed' } : { ok: true, background: explicit ?? owner === 'human' }),
      workflows: {
        findRunByParentToolCall: (cid: number, id: string) => opts.byParentCall?.[`${cid}:${id}`],
        findRunHeader: (id: string) => opts.headers?.[id],
        listActiveSubagentRuns: () => opts.activeRuns ?? [],
        getRun: (id: string) => opts.headers?.[id] ?? { id, status: 'running' },
        loadRunHeaderAndDetail: (id: string) => ({ header: opts.headers?.[id] ?? { id, kind: 'subagent' }, detail: { id } }),
        startBackgroundAgent: async (req: AgentSpawnRequest) => { bgCalls.push(req); return opts.onStartBg ? opts.onStartBg(req) : { run: { id: 'wf_new_resume', status: 'running' }, execution: { nodeId: 'local', conversationId: 505 } } },
        isHostClosing: () => false, isAutoRecoverOnRestart: () => false,
      },
    }).get('subagent')!
    return { subagent, bgCalls }
  }

  it('端到端：运行中用 runId 或 conversationId resume 均零派生拦截；结束后用 runId 直接续接原会话', async (t) => {
    const spawns: AgentSpawnRequest[] = []
    const { kernel, faux } = await openWorkflowRuntime({ t, extraPlugins: [spawnObserver(spawns)] })
    const childEntered = deferred<void>(), childHold = deferred<void>()
    let firstRunId = '', childConvId = 0

    const routeFaux = async (ctx: { messages: Array<{ role: string; content: unknown }> }) => {
      const lastUser = [...ctx.messages].reverse().find((m) => m.role === 'user')
      const txt = typeof lastUser?.content === 'string' ? lastUser.content : Array.isArray(lastUser?.content) ? (lastUser.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n') : ''
      const hasTR = ctx.messages.at(-1)?.role === 'toolResult'
      if (!hasTR && txt.includes('先派发后台子代理')) return fauxToolMsg('subagent', { prompt: '后台长任务', label: 'long-bg' }, { id: 'bg-launch-1' })
      if (txt.includes('后台长任务')) { childEntered.resolve(); await childHold.promise; return fauxAssistantMessage('第一阶段完成') }
      if (!hasTR && txt.includes('尝试在运行中 resume')) return fauxAssistantMessage([fauxToolCall('subagent', { prompt: '催一下', resume: firstRunId }, { id: 'poll-by-run' }), fauxToolCall('subagent', { prompt: '再催一下', resume: String(childConvId) }, { id: 'poll-by-conv' })], { stopReason: 'toolUse' })
      if (!hasTR && txt.includes('用 runId 续接已完成的子代理')) return fauxToolMsg('subagent', { prompt: '顺便再查一下权限', resume: firstRunId, background: false }, { id: 'resume-by-runid' })
      if (txt.includes('顺便再查一下权限')) return fauxAssistantMessage('第二阶段续接完成')
      return fauxAssistantMessage('主回合响应')
    }
    faux.setResponses(Array.from({ length: 12 }, () => routeFaux))

    await kernel.conversations.submitInput(1, '先派发后台子代理'); await kernel.conversations.waitForIdle(1); await childEntered.promise
    const launch = JSON.parse(toolResultFirstBlock(await kernel.conversations.getConversationDetail(1, { limit: 50 }), 'subagent')) as { runId: string; execution: { conversationId: number } }
    firstRunId = launch.runId; childConvId = launch.execution.conversationId
    assert.ok(firstRunId.startsWith('wf_') && spawns.length === 1)

    await kernel.conversations.submitInput(1, '尝试在运行中 resume'); await kernel.conversations.waitForIdle(1)
    assert.equal(spawns.length, 1)
    assert.equal(((await kernel.plugins.invokeAction('builtin:workflow', 'runs', { conversationId: 1 })) as { runs: unknown[] }).runs.length, 1)
    for (const e of (await kernel.conversations.getConversationDetail(1, { limit: 50 })).entries.filter((x) => x.kind === 'pi.tool-result' && toolNameOf(x.model) === 'subagent').slice(-2)) {
      const m = e.model?.[0] as ToolMsg, txt = msgResultText(m)
      assert.ok(m.isError && /steered back.*automatically|automatically upon settlement/i.test(txt) && /workflow_steer/.test(txt))
    }

    childHold.resolve()
    await waitFor(async () => ((await kernel.plugins.invokeAction('builtin:workflow', 'inspect', { runId: firstRunId })) as { run: { status: string } }).run.status === 'completed', { timeoutMs: 10_000, intervalMs: 20 })
    await kernel.conversations.waitForIdle(1)
    assert.equal((await kernel.conversations.getConversationDetail(1, { limit: 100 })).entries.filter((e) => e.kind === 'helmx.input' && (e.data as { meta?: { report?: { status?: string } } })?.meta?.report?.status === 'failed').length, 0)

    await kernel.conversations.submitInput(1, '用 runId 续接已完成的子代理'); await kernel.conversations.waitForIdle(1)
    assert.deepEqual({ spawns: spawns.length, resume: spawns[1]!.resume, children: kernel.conversations.listConversations().filter((c) => c.parentConversationId === 1).length }, { spawns: 2, resume: String(childConvId), children: 1 })
    const resEnv = JSON.parse(toolResultText(await kernel.conversations.getConversationDetail(1, { limit: 100 }), 'subagent')) as { ok: boolean; result: unknown; execution: { conversationId: number } }
    assert.deepEqual({ ok: resEnv.ok, result: resEnv.result, cid: resEnv.execution.conversationId }, { ok: true, result: '第二阶段续接完成', cid: childConvId })
  })

  it('外部运行时映射、跨会话/DSL/无句柄/空值拒绝、透传与 replay:safe 幂等分支', async () => {
    const extHeaders: Record<string, Record<string, unknown>> = {
      wf_ext_done: { id: 'wf_ext_done', kind: 'subagent', name: 'ext-task', conversationId: 1, status: 'completed', phase: 'settled', agentType: 'herdr:agy', execution: { nodeId: 'local', executionId: 'herdr:pane-9' } },
      wf_ext_running: { id: 'wf_ext_running', kind: 'subagent', name: 'ext-running', conversationId: 1, status: 'running', phase: 'running', agentType: 'herdr:agy', execution: { nodeId: 'local', executionId: 'herdr:pane-10' } },
      wf_native_running: { id: 'wf_native_running', kind: 'subagent', name: 'native-running', conversationId: 1, status: 'running', phase: 'running', execution: { nodeId: 'local', conversationId: 42 } },
      wf_native_bg_running: { id: 'wf_native_bg_running', kind: 'subagent', name: 'native-bg-running', conversationId: 1, status: 'running', phase: 'running', notifyParentOnSettle: true, execution: { nodeId: 'local', conversationId: 43 } },
      wf_other_conv: { id: 'wf_other_conv', kind: 'subagent', name: 'other', conversationId: 99, status: 'completed', phase: 'settled', execution: { conversationId: 123 } },
      wf_dsl_running: { id: 'wf_dsl_running', kind: 'workflow', name: 'dsl-run', conversationId: 1, status: 'running', phase: 'running' },
      wf_dsl_bg_running: { id: 'wf_dsl_bg_running', kind: 'workflow', name: 'dsl-bg-run', conversationId: 1, status: 'running', phase: 'running', notifyParentOnSettle: true },
      wf_dsl_done: { id: 'wf_dsl_done', kind: 'workflow', name: 'dsl-done', conversationId: 1, status: 'completed', phase: 'settled' },
      wf_no_handle: { id: 'wf_no_handle', kind: 'subagent', name: 'early-fail', conversationId: 1, status: 'failed', phase: 'settled' },
      wf_active_child: { id: 'wf_active_child', kind: 'subagent', name: 'active-child', conversationId: 1, status: 'running', phase: 'running', parentToolCallId: 'c-active-owner', execution: { conversationId: 808 } },
      wf_pre_fail_replay: { id: 'wf_pre_fail_replay', kind: 'subagent', name: 'pre-fail', conversationId: 1, status: 'failed', phase: 'settled', notifyParentOnSettle: false, error: '[not_a_git_repo] 目标目录不是 Git 仓库' },
    }

    const hold = deferred<void>()
    const first = setupResume({ headers: extHeaders, onStartBg: async () => { await hold.promise; return { run: { id: 'wf_bg_ext', status: 'running' }, execution: { executionId: 'herdr:pane-9' } } } })
    const p1 = first.subagent.execute({ prompt: '继续分析', resume: 'wf_ext_done' }, { conversationId: 1, callId: 'c-ext-1' })
    const dupErr = (await first.subagent.execute({ prompt: '继续分析', resume: 'herdr:pane-9', agentType: 'herdr:agy' }, { conversationId: 1, callId: 'c-ext-2' })) as { isError?: boolean; structuredOutput?: Record<string, unknown> }
    assert.ok(dupErr.isError && /duplicate_subagent_call/.test(String(dupErr.structuredOutput?.['result'])))
    hold.resolve(); await p1
    assert.deepEqual({ len: first.bgCalls.length, resume: first.bgCalls[0]!.resume, agentType: first.bgCalls[0]!.agentType }, { len: 1, resume: 'herdr:pane-9', agentType: 'herdr:agy' })

    for (const [inst, args, callId] of [
      [first.subagent, { prompt: '催促', resume: 'wf_ext_running' }, 'c-ext-3'],
      [setupResume({ ownership: 'helmx', headers: extHeaders }).subagent, { prompt: '催促', resume: 'wf_native_running', background: false }, 'c-auto-1'],
    ] as const) {
      const r = (await inst.execute(args, { conversationId: 1, callId })) as { isError?: boolean; structuredOutput?: Record<string, unknown> }
      const txt = String(r.structuredOutput?.['result'])
      assert.ok(r.isError && /still running/.test(txt) && !txt.includes('workflow_steer'))
      assert.ok(txt.includes('no parent settlement notification'))
      assert.equal(/delivered automatically|automatically upon settlement|end your turn/i.test(txt), false)
    }

    for (const [args, callId, mustSteer] of [
      [{ prompt: '催促', resume: 'wf_native_bg_running' }, 'c-bg-notify-sub', true],
      [{ prompt: '催促', resume: 'wf_dsl_bg_running' }, 'c-bg-notify-dsl', false],
    ] as const) {
      const r = (await first.subagent.execute(args, { conversationId: 1, callId })) as { isError?: boolean; structuredOutput?: Record<string, unknown> }
      const txt = String(r.structuredOutput?.['result'])
      assert.ok(r.isError && /delivered automatically upon settlement/.test(txt))
      assert.equal(txt.includes('workflow_steer'), mustSteer)
    }

    const setup = setupResume({
      headers: extHeaders,
      activeRuns: [{ runId: 'wf_active_child', parentToolCallId: 'c-active-owner', spec: { agentId: 'wf_active_child:subagent-0', requestId: 'r1', prompt: 'active-no-notify' }, execution: { conversationId: 808 }, childConversationIds: [808] }],
      byParentCall: { '1:c-pre-fail': extHeaders['wf_pre_fail_replay']!, '1:c-active-owner': extHeaders['wf_active_child']! },
    })
    for (const [resume, callId, re, forbid] of [
      ['wf_other_conv', 'c-cross', /belongs to conversation 99/, 'SubagentWorkflow'],
      ['wf_dsl_running', 'c-dsl-run', /Workflow run 'wf_dsl_running' is still running.*no parent settlement notification/, 'delivered automatically'],
      ['wf_dsl_done', 'c-dsl-done', /SubagentWorkflow\(\{ resumeFromRunId: "wf_dsl_done" \}\)/, undefined],
      ['wf_no_handle', 'c-no-handle', /no resumable execution handle/, undefined],
      ['   ', 'c-empty-resume', /invalid resume: 必须为非空字符串/, undefined],
      ['808', 'c-active-no-notify', /still running.*no parent settlement notification/, 'delivered automatically'],
    ] as const) {
      const r = (await setup.subagent.execute({ prompt: 'x', resume }, { conversationId: 1, callId })) as { isError?: boolean; structuredOutput?: Record<string, unknown> }
      const txt = String(r.structuredOutput?.['result'])
      assert.ok(r.isError && re.test(txt) && (!forbid || !txt.includes(forbid)))
      if (callId === 'c-dsl-run' || callId === 'c-active-no-notify') assert.equal(/end your turn/i.test(txt), false)
    }

    const dupNoNotify = (await setup.subagent.execute({ prompt: 'active-no-notify' }, { conversationId: 1, callId: 'c-dup-no-notify' })) as { isError?: boolean; structuredOutput?: Record<string, unknown> }
    const dupNoNotifyTxt = String(dupNoNotify.structuredOutput?.['result'])
    assert.ok(dupNoNotify.isError && /duplicate_subagent_call/.test(dupNoNotifyTxt) && dupNoNotifyTxt.includes('no parent settlement notification'))
    assert.equal(/delivered automatically|automatically upon settlement|wait for/i.test(dupNoNotifyTxt), false)

    await setup.subagent.execute({ prompt: 'x', resume: 'wf_unknown:subagent-0' }, { conversationId: 1, callId: 'c-passthrough' })
    assert.equal(setup.bgCalls.at(-1)!.resume, 'wf_unknown:subagent-0')
    const replayFail = (await setup.subagent.execute({ prompt: 'retry', resume: '808' }, { conversationId: 1, callId: 'c-pre-fail' })) as { isError?: boolean; structuredOutput?: Record<string, unknown> }
    assert.ok(replayFail.isError && replayFail.structuredOutput?.['ok'] === false && /not_a_git_repo/.test(String(replayFail.structuredOutput?.['result'])))
    const replayRun = (await setup.subagent.execute({ prompt: 'active', resume: '808' }, { conversationId: 1, callId: 'c-active-owner' })) as { isError?: boolean; structuredOutput?: Record<string, unknown> }
    assert.deepEqual({ isError: replayRun.isError, ok: replayRun.structuredOutput?.['ok'], runId: replayRun.structuredOutput?.['runId'] }, { isError: undefined, ok: true, runId: 'wf_active_child' })
  })

  it('端到端：未启用通知的运行被 resume 拒绝不误承诺唤醒；父会话空闲后后台结算自动唤醒续跑且不污染元数据', async (t) => {
    const { kernel, faux } = await openWorkflowRuntime({ t, prefix: 'helmx-idle-wake-and-honesty-' })
    const childEntered = deferred<void>(), childHold = deferred<void>()
    const wfEntered = deferred<void>(), wfHold = deferred<void>()
    let bgSubRunId = ''

    const handler = async (ctx: { messages: Array<{ role: string; content: unknown }> }) => {
      const texts = ctx.messages.map((m) => (typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? (m.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n') : ''))
      const last = texts.at(-1) ?? ''
      const hasTR = ctx.messages.at(-1)?.role === 'toolResult'
      if (!hasTR && last.includes('派发无等待后台任务')) {
        return fauxToolMsg('subagent', { prompt: '独立后台调研', label: 'idle-wake-sub' }, { id: 'idle-bg-call' })
      }
      if (hasTR && last.includes('"background":true') && last.includes('Started, not completed')) {
        bgSubRunId = (JSON.parse(last.split('\n')[0]!) as { runId: string }).runId
        return fauxAssistantMessage('已派发后台任务，结束当前回合')
      }
      if (last.includes('独立后台调研')) {
        childEntered.resolve(); await childHold.promise; return fauxAssistantMessage('调研结论已产出')
      }
      if (last.includes('后台子代理任务已结算') && last.includes('调研结论已产出')) {
        return fauxAssistantMessage('已收到后台汇总并继续处理')
      }
      if (last.includes('工作流无通知节点')) {
        wfEntered.resolve(); await wfHold.promise; return fauxAssistantMessage('工作流节点完成')
      }
      if (!hasTR && last.includes('探测无通知运行')) {
        const match = /探测无通知运行 (wf_[0-9a-zA-Z_-]+)/.exec(last)!
        return fauxToolMsg('subagent', { prompt: '催一下', resume: match[1]! }, { id: 'probe-no-notify' })
      }
      return fauxAssistantMessage('默认回应')
    }
    faux.setResponses(Array.from({ length: 12 }, () => handler))

    try {
      // 1. 父会话派发后台 subagent 并结束回合，进入非工作态（done）
      await kernel.conversations.submitInput(1, '派发无等待后台任务')
      await kernel.conversations.waitForIdle(1)
      await childEntered.promise
      assert.ok(bgSubRunId.startsWith('wf_'))
      assert.equal(kernel.conversations.getConversation(1).status, 'done')
      assert.equal(await kernel.conversations.getLastAssistantText(1), '已派发后台任务，结束当前回合')

      // 工具结果正文含 BACKGROUND_STARTED_INSTRUCTION，但 details（presentationMeta）不被污染
      const preWakeDetail = await kernel.conversations.getConversationDetail(1, { limit: 50 })
      const launchText = toolResultText(preWakeDetail, 'subagent')
      const launchDetails = toolResultDetails(preWakeDetail, 'subagent')
      assert.ok(launchText.includes(BACKGROUND_STARTED_INSTRUCTION))
      assert.equal(JSON.stringify(launchDetails).includes('Started, not completed') || JSON.stringify(launchDetails).includes('end your turn'), false)

      // 2. 启动一条未设置 notifyParentOnSettle 的工作流，验证运行中 resume 拒绝消息不承诺自动唤醒
      const noNotifyRun = (await kernel.plugins.invokeAction('builtin:workflow', 'run', {
        conversationId: 1,
        script: 'export const meta = { name: "no-notify-wf", description: "t" }\nreturn await agent("工作流无通知节点")',
      })) as { run: WorkflowRunSummary }
      await wfEntered.promise
      await kernel.conversations.submitInput(1, `探测无通知运行 ${noNotifyRun.run.id}`)
      await kernel.conversations.waitForIdle(1)
      const probeTxt = toolResultText(await kernel.conversations.getConversationDetail(1, { limit: 50 }), 'subagent')
      assert.ok(probeTxt.includes(`Workflow run '${noNotifyRun.run.id}' is still running`) && probeTxt.includes('no parent settlement notification'))
      assert.equal(/delivered automatically|automatically upon settlement|end your turn/i.test(probeTxt), false)
      wfHold.resolve()
      await waitFor(async () => ((await kernel.plugins.invokeAction('builtin:workflow', 'inspect', { runId: noNotifyRun.run.id })) as { run: { status: string } }).run.status === 'completed', { timeoutMs: 10_000 })

      // 3. 此时父会话已结束回合，放行后台 subagent 结算 -> 宿主自动唤醒父会话完成下一回合
      assert.equal(kernel.conversations.getConversation(1).status, 'done')
      childHold.resolve()
      await waitFor(async () => (await kernel.conversations.getLastAssistantText(1)) === '已收到后台汇总并继续处理', { timeoutMs: 10_000, intervalMs: 20 })
      await kernel.conversations.waitForIdle(1)
    } finally {
      childHold.resolve()
      wfHold.resolve()
    }
  })
})
