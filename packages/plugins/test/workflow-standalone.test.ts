/**
 * builtin:workflow 独立（Standalone）工作流端到端契约测试：
 * 0-agent 执行、懒创建载体会话、runs-signal 语义色与 activityItems/mark_read、
 * 互斥/校验、重放恢复、多维筛选与 meta.inputSchema + default 规则。
 */
import { test, beforeEach } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  HelmxError,
  type AgentSpawnRequest, type ConversationInit, type ConversationSummary,
  type EnvExecRequest, type EnvExecResponse, type Profile,
} from '@helmx/protocol'
import type { PluginHost } from '@helmx/kernel'
import { workflowPluginFixture } from './helpers/workflow-plugin-fixture.js'
import {
  WORKFLOW_RUNS_SIGNAL_DOC,
  type WorkflowRunSummary, type WorkflowRunsSignalDocState,
} from '../src/contracts.js'
import { extractMeta, runWorkflow, type WorkflowHost } from '../src/workflow/dsl/index.js'
import {
  assertRejectsCode, deferred, makeConversationSummary, waitFor,
} from './helpers/plugin-test-env.js'
import { WorkflowPluginBackendStub } from './helpers/workflow-plugin-host-harness.js'

const META = (name: string) => `export const meta = { name: ${JSON.stringify(name)}, description: "standalone test" }\n`

class StandaloneFakeBackend extends WorkflowPluginBackendStub {
  createdInputs: ConversationInit[] = []
  spawns: AgentSpawnRequest[] = []
  execRequests: EnvExecRequest[] = []
  registeredProfiles = new Map<string, Profile>()
  private nextConvId = 100
  spawnHandler: (req: AgentSpawnRequest) => Promise<unknown> = async (req) => `ok:${req.prompt}`
  execHandler: (req: EnvExecRequest, opts?: { signal?: AbortSignal }) => Promise<EnvExecResponse> = async (req) => ({
    ok: true, exitCode: 0, output: `ran:${Array.isArray(req.command) ? req.command.join(' ') : req.command}`, timedOut: false,
  })

  constructor() {
    super({ initialConversations: [] })
    this.conversations.set(1, makeConversationSummary({ id: 1, ownedBy: 'human', cwd: '/conv/1', nodeId: 'local' }))
    this.registeredProfiles.set('ops', { id: 'ops', name: 'Ops' })
    this.profiles = {
      list: async () => [...this.registeredProfiles.values()],
      get: async (id) => this.registeredProfiles.get(id),
      getSystem: async () => '',
      save: async (p) => { const s: Profile = { id: p.id, name: p.name }; this.registeredProfiles.set(s.id, s); return s },
      directory: async () => '/tmp/unused',
    }
    this.skills = { ...this.skills, ensureSkill: async () => {} }
  }

  override createConversation(init: ConversationInit): Promise<ConversationSummary> {
    this.createdInputs.push(init)
    const id = this.nextConvId++
    const summary = makeConversationSummary({
      id, title: init.title, ownedBy: init.ownedBy ?? 'helmx', profileId: init.profileId ?? 'default',
      ...(init.parentConversationId !== undefined ? { parentConversationId: init.parentConversationId } : {}),
      ...(init.nodeId !== undefined ? { nodeId: init.nodeId } : {}),
      ...(init.cwd !== undefined ? { cwd: init.cwd } : {}),
      ...(init.tags !== undefined ? { tags: [...init.tags] } : {}),
    })
    this.conversations.set(id, summary)
    return Promise.resolve(summary)
  }
  override abortConversation(id: number): Promise<void> {
    const conv = this.conversations.get(id)
    if (conv) this.conversations.set(id, { ...conv, status: 'idle' })
    return Promise.resolve()
  }
  override abortConversationGuarded(id: number): Promise<void> { return this.abortConversation(id) }
  override getConversationOwnership(id: number): 'helmx' | 'human' { return this.conversations.get(id)?.ownedBy ?? 'human' }
  override async spawnAgent(req: AgentSpawnRequest): Promise<unknown> {
    this.spawns.push(req)
    req.onResolved?.({ conversationId: 500 + this.spawns.length, nodeId: req.nodeId ?? 'local', effectiveCwd: req.cwd })
    return this.spawnHandler(req)
  }
  override async execEnv(req: EnvExecRequest, opts?: { signal?: AbortSignal }): Promise<EnvExecResponse> {
    this.execRequests.push(req)
    return this.execHandler(req, opts)
  }
  override markConversationOwnership(id: number, ownedBy: 'helmx' | 'human'): void {
    const c = this.conversations.get(id)
    if (c) this.conversations.set(id, { ...c, ownedBy })
  }
  dispatchHostEvent(type: string, payload: unknown): void { this.emit(type, payload) }
}

let fixture: ReturnType<typeof workflowPluginFixture>
let backend: StandaloneFakeBackend
beforeEach((t) => {
  backend = new StandaloneFakeBackend()
  fixture = workflowPluginFixture(t, 'helmx-wf-standalone-', backend)
})

async function withStartedHost<T>(fn: (host: PluginHost) => Promise<T>): Promise<T> {
  return fixture.withHost(async (host) => {
    await host.start()
    return fn(host)
  })
}

const wf = <T = unknown>(host: PluginHost, action: string, input: Record<string, unknown>) =>
  host.invokeAction('builtin:workflow', action, input) as Promise<T>
const readSignal = (host: PluginHost) =>
  host.getPublicDoc('builtin:workflow', WORKFLOW_RUNS_SIGNAL_DOC).value as WorkflowRunsSignalDocState

const abortableExec = (gate: Promise<EnvExecResponse>): StandaloneFakeBackend['execHandler'] => (_req, opts) =>
  new Promise<EnvExecResponse>((resolve, reject) => {
    if (opts?.signal?.aborted) { reject(new HelmxError('aborted', 'aborted', 409)); return }
    opts?.signal?.addEventListener('abort', () => reject(new HelmxError('aborted', 'aborted', 409)), { once: true })
    void gate.then(resolve)
  })

async function waitNodeConv(host: PluginHost, runId: string): Promise<WorkflowRunSummary> {
  let inspected: WorkflowRunSummary | undefined
  await waitFor(async () => {
    inspected = (await wf<{ run: WorkflowRunSummary }>(host, 'inspect', { runId })).run
    return inspected.nodes?.some((n) => n.conversationId !== undefined) === true
  }, { message: 'agent 节点未绑定会话' })
  return inspected!
}

test('会话内显式启动、历史范围、重跑和跨会话任务查询', () => withStartedHost(async host => {
  backend.conversations.set(2, makeConversationSummary({ id: 2, ownedBy: 'human', cwd: '/conv/2' }))
  const ctx = { conversationId: 1 }
  const invoke = <T = unknown>(id: string, input: Record<string, unknown>) =>
    host.invokeAction('builtin:workflow', id, input, ctx, { surface: 'run_action' }) as Promise<T>
  const run = async (input: Record<string, unknown>) => (await invoke<{ run: WorkflowRunSummary }>('run', { wait: true, ...input })).run
  const ids = async (input: Record<string, unknown>) => (await invoke<{ runs: WorkflowRunSummary[] }>('runs', input)).runs.map(r => r.id).sort()
  const script = `${META('targets')}return 1`
  const local = await run({ script })
  const other = await run({ script, conversationId: 2 })
  const standalone = await run({ script, standalone: true })
  const custom = await run({ script, nodeId: 'gpu-1', cwd: '/srv/work', profileId: 'ops' })
  assert.deepEqual([local.conversationId, other.conversationId, standalone.conversationId], [1, 2, undefined])
  assert.deepEqual([custom.conversationId, custom.nodeId, custom.cwd, custom.profileId], [undefined, 'gpu-1', '/srv/work', 'ops'])
  assert.deepEqual(await ids({}), [local.id])
  assert.deepEqual(await ids({ conversationId: 2 }), [other.id])
  assert.deepEqual(await ids({ standalone: true }), [standalone.id, custom.id].sort())
  assert.deepEqual(await ids({ all: true }), [local.id, other.id, standalone.id, custom.id].sort())
  assert.equal((await invoke<{ total: number }>('task_page', { conversationId: 2 })).total, 1)
  const graph = await invoke<{ summary: WorkflowRunSummary }>('run_graph', { script, conversationId: 2, background: false })
  assert.equal(graph.summary.conversationId, 2)
  await invoke('subagent', { prompt: 'Review', conversationId: 2, background: false })
  assert.equal(backend.spawns.at(-1)?.parentConversationId, 2)
  assert.equal((await run({ rerunFromRunId: other.id })).conversationId, 2)
  assert.equal((await run({ rerunFromRunId: custom.id })).cwd, '/srv/work')
  await assertRejectsCode(() => run({ rerunFromRunId: other.id, standalone: true }), 'validation_error', 400)
  await assertRejectsCode(() => run({ script, standalone: true, conversationId: 2 }), 'validation_error', 400)
  await assertRejectsCode(() => ids({ all: true, conversationId: 2 }), 'validation_error', 400)
  await assertRejectsCode(() => host.invokeAction('builtin:workflow', 'run', { standalone: true, script }, ctx,
    { surface: 'http', authKind: 'process', callerPrincipal: 'scoped' }), 'conversation_scope_violation', 403)
  backend.registeredProfiles.set(backend.getConversation(1).profileId, { id: backend.getConversation(1).profileId, name: 'Restricted', restrictToCwd: true })
  await assertRejectsCode(() => run({ script, standalone: true }), 'path_outside_workspace', 403)
  await assertRejectsCode(() => invoke('save', { scriptPath: 'file.js', nodeId: 'gpu-1' }), 'path_outside_workspace', 403)
  const completion = host.listActions().find(a => a.pluginId === 'builtin:workflow' && a.id === 'complete_workflows')
  assert.deepEqual([completion?.visibility, completion?.readOnly], ['public', true])
}))

test('独立与跨会话运行在插件动作中保留调用者，env.exec 仅使用运行目标', () => withStartedHost(async host => {
  await host.register({ id: 'test:caller', name: 'caller', definePlugin(ctx) {
    ctx.action({ id: 'read', description: 'Read caller', inputSchema: { type: 'object' }, outputSchema: { type: 'object' },
      handler: (_input, context) => ({ id: context.conversationId }) })
  } })
  backend.conversations.set(2, makeConversationSummary({ id: 2, ownedBy: 'human', cwd: '/conv/2' }))
  const script = `${META('caller')}await action('env.exec', { command: 'pwd' })\nreturn await action('test:caller.read', {})`
  for (const target of [{ conversationId: 2 }, { nodeId: 'gpu-1', cwd: '/srv/work' }]) {
    const { run } = await host.invokeAction('builtin:workflow', 'run', { ...target, script, wait: true }, { conversationId: 1 }, { surface: 'run_action' }) as { run: WorkflowRunSummary }
    assert.deepEqual(run.result, { id: 1 })
  }
  assert.deepEqual(backend.execRequests.map(req => req.conversationId), [2, undefined])
  assert.deepEqual([backend.execRequests[1]!.nodeId, backend.execRequests[1]!.cwd], ['gpu-1', '/srv/work'])
}))

test('纯 env.exec 独立运行创建 0 个会话，继承 nodeId/cwd，并按 runs/<runId> 平铺落盘', () => withStartedHost(async (host) => {
  const { run } = await wf<{ run: WorkflowRunSummary }>(host, 'run', {
    script: `${META('pure-exec')}const r = await action('env.exec', { command: ['git', 'status', '--short'] })\nreturn r.output`,
    nodeId: 'gpu-1', cwd: '/srv/project', wait: true,
  })
  assert.equal(run.status, 'completed')
  assert.equal(run.conversationId, undefined)
  assert.equal(run.carrierConversationId, undefined)
  assert.equal(run.nodeId, 'gpu-1')
  assert.equal(run.cwd, '/srv/project')
  assert.equal(run.result, 'ran:git status --short')
  assert.equal(backend.createdInputs.length, 0)
  assert.equal(backend.execRequests.length, 1)
  assert.deepEqual([backend.execRequests[0]!.nodeId, backend.execRequests[0]!.cwd, backend.execRequests[0]!.conversationId], ['gpu-1', '/srv/project', undefined])

  const runsDir = join(fixture.dataDir, 'plugins', 'builtin%3Aworkflow', 'runs')
  assert.equal(existsSync(join(runsDir, `${run.id}.detail.json`)), true)
  assert.equal(existsSync(join(runsDir, `${run.id}.jsonl`)), true)
  assert.equal((JSON.parse(readFileSync(join(runsDir, `${run.id}.detail.json`), 'utf8')) as { id: string }).id, run.id)
  assert.equal(fixture.sessionDocs.get('builtin:workflow', 'runs', 1), undefined)

  const signal = readSignal(host)
  assert.ok(signal.rev >= 1 && signal.runningCount === 0 && signal.standaloneRunningCount === 0 && signal.tone === 'neutral')
  assert.equal(fixture.docs.writes.includes(`builtin:workflow:${WORKFLOW_RUNS_SIGNAL_DOC}`), false)
}))

test('并行 agent() 懒创建唯一 ownedBy:helmx 载体会话，并驱动 runs-signal 语义色 accent ↔ warn → neutral', () => withStartedHost(async (host) => {
  assert.equal(readSignal(host).tone, 'neutral')
  await wf(host, 'save', {
    script: `${META('fanout-std')}const [a, b] = await Promise.all([agent('task-a'), agent('task-b')])\nreturn [a, b]`,
  })
  const gate = deferred<void>()
  backend.spawnHandler = async (req) => { await gate.promise; return `done:${req.prompt}` }
  try {
    const { run: started } = await wf<{ run: WorkflowRunSummary }>(host, 'run', {
      name: 'fanout-std', nodeId: 'gpu-1', cwd: '/srv/work', profileId: 'ops',
    })
    await waitFor(() => backend.spawns.length === 2)
    assert.equal(backend.createdInputs.length, 1, '并行 agent() 仅 single-flight 创建 1 个载体会话')
    const init = backend.createdInputs[0]!
    assert.deepEqual([init.ownedBy, init.profileId, init.nodeId, init.cwd], ['helmx', 'ops', 'gpu-1', '/srv/work'])
    assert.deepEqual(init.tags, ['workflow', 'workflow:standalone', 'workflow:fanout-std'])

    const carrierId = backend.spawns[0]!.parentConversationId!
    assert.equal(backend.spawns[1]!.parentConversationId, carrierId)
    const mid = readSignal(host)
    assert.deepEqual([mid.runningCount, mid.standaloneRunningCount, mid.tone], [1, 1, 'accent'])

    // 等待审批：tone 切 warn 且 rev 推进；无关会话 ask 幂等不推 rev；审批结束回 accent
    const inspectedMid = await waitNodeConv(host, started.id)
    const nodeConvId = inspectedMid.nodes!.find((n) => n.conversationId !== undefined)!.conversationId!
    const setAsk = (pending: boolean) => backend.conversations.set(nodeConvId, makeConversationSummary({
      id: nodeConvId, ownedBy: 'helmx', parentConversationId: carrierId,
      status: pending ? 'blocked' : 'working', pendingAskCount: pending ? 1 : 0,
    }))
    setAsk(true)
    backend.dispatchHostEvent('ask.upsert', { type: 'ask.upsert', ask: { id: 'ask-1', conversationId: nodeConvId } })
    await waitFor(() => readSignal(host).tone === 'warn')
    const awaiting = readSignal(host)
    assert.ok(awaiting.standaloneRunningCount === 1 && awaiting.rev > mid.rev)

    backend.dispatchHostEvent('ask.upsert', { type: 'ask.upsert', ask: { id: 'ask-2', conversationId: 1 } })
    assert.equal(readSignal(host).rev, awaiting.rev)

    setAsk(false)
    backend.dispatchHostEvent('ask.resolved', { type: 'ask.resolved', askId: 'ask-1', status: 'answered' })
    await waitFor(() => readSignal(host).tone === 'accent')
    assert.ok(readSignal(host).rev > awaiting.rev)

    gate.resolve()
    await waitFor(() => readSignal(host).standaloneRunningCount === 0)
    assert.equal(readSignal(host).tone, 'neutral')
    const done = (await wf<{ run: WorkflowRunSummary }>(host, 'inspect', { runId: started.id })).run
    assert.equal(done.status, 'completed')
    assert.equal(done.conversationId, undefined)
    assert.equal(done.carrierConversationId, carrierId)
    assert.deepEqual(done.result, ['done:task-a', 'done:task-b'])
    assert.equal(fixture.sessionDocs.get('builtin:workflow', 'runs', 1), undefined)
  } finally {
    gate.resolve()
  }
}))

test('互斥与边界校验：conversationId 与 nodeId/cwd/profileId 互斥、非法靶点与跨模式 400', () => withStartedHost(async (host) => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['run', { script: `${META('bad-mix')}return 1`, conversationId: 1, nodeId: 'gpu-1' }],
    ['run', { script: `${META('bad-cwd')}return 1`, cwd: 'relative/path' }],
    ['run', { script: `${META('bad-node')}return 1`, nodeId: '../evil' }],
    ['run', { script: `${META('bad-profile')}return 1`, profileId: 'missing-profile' }],
    ['runs', { standalone: true, conversationId: 1 }],
    ['resume_failed', { standalone: true, all: true }],
  ]
  for (const [action, input] of cases) {
    await assertRejectsCode(() => wf(host, action, input), 'validation_error', 400)
  }
}))

test('standalone 重放、重启恢复（0-agent）、runs 多维筛选/分页与 resume_failed({ standalone: true })', async () => {
  let failedStdId = ''
  await withStartedHost(async (host1) => {
    await wf(host1, 'save', {
      script: `${META('nightly-check')}return await action('env.exec', { command: 'echo ok' }, { idempotent: true }).then(r => r.output)`,
    })
    const okRun = await wf<{ run: WorkflowRunSummary }>(host1, 'run', {
      name: 'nightly-check', nodeId: 'gpu-1', cwd: '/srv/nightly', wait: true,
    })
    assert.equal(okRun.run.savedName, 'nightly-check')

    backend.execHandler = abortableExec(deferred<EnvExecResponse>().promise)
    const inFlight = await wf<{ run: WorkflowRunSummary }>(host1, 'run', {
      script: `${META('crash-0-agent')}await action('env.exec', { command: 'sleep 1' })\nreturn 1`, cwd: '/srv/recovery',
    })
    failedStdId = inFlight.run.id
    await waitFor(() => backend.execRequests.length >= 2)
  })

  backend.execHandler = async () => ({ ok: true, exitCode: 0, output: 'after', timedOut: false })
  await withStartedHost(async (host2) => {
    const inspected = await wf<{ run: WorkflowRunSummary }>(host2, 'inspect', { runId: failedStdId })
    assert.equal(inspected.run.status, 'aborted')
    assert.equal(inspected.run.conversationId, undefined)

    const convRun = await wf<{ run: WorkflowRunSummary }>(host2, 'run', { conversationId: 1, script: `${META('conv-job')}return 'c1'`, wait: true })
    assert.equal(convRun.run.conversationId, 1)
    const workbench = await wf<{ tasks: { runId: string }[]; total: number }>(host2, 'task_page', { conversationId: 1 })
    assert.deepEqual([workbench.tasks.map(task => task.runId), workbench.total], [[convRun.run.id], 1])


    let shouldFail = true
    await host2.register({ id: 'test:nightly', name: 'Nightly', definePlugin(ctx) {
      ctx.action({
        id: 'status', description: 'Read status', inputSchema: {}, outputSchema: {}, idempotent: true,
        handler() {
          if (shouldFail) throw new Error('flaky')
          return 'recovered'
        },
      })
    } })
    await wf(host2, 'save', { script: `${META('nightly-check')}return action('test:nightly.status')`, overwrite: true })
    await assert.rejects(() => wf(host2, 'run', { name: 'nightly-check', cwd: '/srv/nightly', wait: true }))

    const stdOnly = await wf<{ runs: WorkflowRunSummary[] }>(host2, 'runs', { standalone: true, savedName: 'nightly-check' })
    assert.equal(stdOnly.runs.length, 2)
    assert.ok(stdOnly.runs.every((r) => r.conversationId === undefined && r.savedName === 'nightly-check'))

    const failedOnly = await wf<{ runs: WorkflowRunSummary[] }>(host2, 'runs', { standalone: true, status: 'failed', limit: 1 })
    assert.equal(failedOnly.runs.length, 1)
    const failRunId = failedOnly.runs[0]!.id

    const convOnly = await wf<{ runs: WorkflowRunSummary[] }>(host2, 'runs', { standalone: false })
    assert.deepEqual(convOnly.runs.map((r) => r.id), [convRun.run.id])

    shouldFail = false
    const batch = await host2.invokeAction('builtin:workflow', 'resume_failed', { standalone: true }, { conversationId: 1 }) as { resumed: WorkflowRunSummary[] }
    assert.equal(batch.resumed.length, 1)
    assert.deepEqual([batch.resumed[0]!.replayedFrom, batch.resumed[0]!.conversationId, batch.resumed[0]!.cwd], [failRunId, undefined, '/srv/nightly'])
  })

  // q 关键词筛选 + offset/limit/hasMore 分页
  fixture.kv.clearNamespace('builtin:workflow', 'runs')
  await withStartedHost(async (host3) => {
    for (const [name, label] of [['alpha-deploy', 'deploy canary'], ['beta-audit', 'security audit'], ['gamma-deploy', 'deploy prod']] as const) {
      await wf(host3, 'run', { script: `${META(name)}return 'ok'`, label, wait: true })
    }
    const filtered = await wf<{ runs: WorkflowRunSummary[]; hasMore: boolean }>(host3, 'runs', { standalone: true, q: 'deploy' })
    assert.deepEqual([filtered.runs.length, filtered.hasMore], [2, false])
    const exact = await wf<{ runs: WorkflowRunSummary[]; hasMore: boolean }>(host3, 'runs', { standalone: true, q: 'deploy prod' })
    assert.deepEqual([exact.runs.length, exact.runs[0]?.name], [1, 'deploy prod'])
    const p1 = await wf<{ runs: WorkflowRunSummary[]; hasMore: boolean }>(host3, 'runs', { standalone: true, limit: 2, offset: 0 })
    const p2 = await wf<{ runs: WorkflowRunSummary[]; hasMore: boolean }>(host3, 'runs', { standalone: true, limit: 2, offset: 2 })
    assert.deepEqual([p1.runs.length, p1.hasMore, p2.runs.length, p2.hasMore], [2, true, 1, false])
    assert.notEqual(p2.runs[0]?.id, p1.runs[0]?.id)
    type RunPage = { runs: WorkflowRunSummary[]; nextCursor?: string; total: number }
    const cursorHead = await wf<RunPage>(host3, 'runs', { standalone: true, limit: 1 })
    assert.equal(cursorHead.total, 3)
    assert.ok(cursorHead.nextCursor)
    await wf(host3, 'run', { script: `${META('delta-audit')}return 'ok'`, label: 'audit rescan', wait: true })
    const cursorTail = await wf<RunPage>(host3, 'runs', { standalone: true, limit: 2, before: cursorHead.nextCursor })
    assert.deepEqual([cursorTail.total, cursorTail.runs.map(r => r.name), cursorTail.nextCursor], [4, ['security audit', 'deploy canary'], undefined])
    const byOlderMatch = await wf<RunPage>(host3, 'runs', { standalone: true, limit: 1, q: 'canary' })
    assert.deepEqual([byOlderMatch.total, byOlderMatch.runs[0]?.name], [1, 'deploy canary'])
    await assert.rejects(() => wf(host3, 'runs', { standalone: true, limit: 1, before: 'invalid' }), /游标/)
    await assert.rejects(() => wf(host3, 'runs', { standalone: true, limit: 1, before: cursorHead.nextCursor, q: 'canary' }), /游标/)

  })
})

test('meta.inputSchema 与 default：入口与嵌套校验、默认 {} 与递归补齐、深拷贝隔离、编译期拦截与 inPlaceResume 不覆写', () => withStartedHost(async (host) => {
  await wf(host, 'save', {
    script: `export const meta = { name: "schema-wf", description: "t", inputSchema: { type: "object", required: ["target"], properties: { target: { type: "string", minLength: 1 }, count: { type: "integer", minimum: 1 } }, additionalProperties: false } }\nreturn \`\${args.target}:\${args.count ?? 0}\``,
  })
  await assertRejectsCode(() => wf(host, 'run', { name: 'schema-wf', args: { extra: 1 } }), 'validation_error', 400)
  assert.equal((await wf<{ runs: WorkflowRunSummary[] }>(host, 'runs', {})).runs.length, 0)
  assert.equal((await wf<{ run: WorkflowRunSummary }>(host, 'run', { name: 'schema-wf', args: { target: 'api', count: 3 }, wait: true })).run.result, 'api:3')

  await wf(host, 'save', {
    script: `export const meta = { name: "optional-schema-wf", description: "t", inputSchema: { type: "object", properties: { mode: { type: "string" } }, additionalProperties: false } }\nreturn typeof args === "object" && args !== null && !Array.isArray(args) ? Object.keys(args).length : -1`,
  })
  assert.equal((await wf<{ run: WorkflowRunSummary }>(host, 'run', { name: 'optional-schema-wf', wait: true })).run.result, 0)

  const nested = await wf<{ run: WorkflowRunSummary }>(host, 'run', {
    script: `${META('nested-caller')}const childEmpty = await workflow("optional-schema-wf")\nlet nestedRejected = false\ntry { await workflow("schema-wf", { target: "" }) } catch (e) { nestedRejected = /inputSchema|validation|minLength/i.test(String(e)) }\nreturn { childEmpty, nestedRejected, childOk: await workflow("schema-wf", { target: "web" }) }`,
    wait: true,
  })
  assert.deepEqual(nested.run.result, { childEmpty: 0, nestedRejected: true, childOk: 'web:0' })

  // 编译期拦非法 default（顶层与嵌套），合法 $defs/$ref + default 通过
  for (const badSchema of [
    '{ type: "object", properties: { count: { type: "integer", minimum: 1, default: 0 } } }',
    '{ type: "object", properties: { cfg: { type: "object", default: {}, properties: { retries: { type: "integer", default: "oops" } } } } }',
  ]) {
    await assert.rejects(
      () => wf(host, 'save', { script: `export const meta = { name: "bad-def", description: "t", inputSchema: ${badSchema} }\nreturn 1` }),
      (e: unknown) => e instanceof HelmxError && e.status === 400,
    )
  }
  assert.equal(
    extractMeta(`export const meta = { name: "defs-default-wf", description: "t", inputSchema: { type: "object", $defs: { Mode: { type: "string", enum: ["fast", "deep"] } }, properties: { mode: { $ref: "#/$defs/Mode", default: "fast" } } } }\nreturn args.mode`).meta.name,
    'defs-default-wf',
  )

  await wf(host, 'save', {
    script: `export const meta = { name: "defaults-wf", description: "t", inputSchema: { type: "object", required: ["mode"], properties: { mode: { type: "string", enum: ["fast", "deep"], default: "fast" }, tags: { type: "array", items: { type: "string" }, default: ["alpha"] }, webhook: { type: "object", required: ["url"], properties: { url: { type: "string" }, timeoutMs: { type: "integer", default: 5000 } } }, preset: { type: "object", default: {}, properties: { retries: { type: "integer", default: 3 } } } }, additionalProperties: false } }\nargs.tags.push("mutated")\nreturn { mode: args.mode, tags: args.tags, hasWebhook: args.webhook !== undefined, webhook: args.webhook ?? null, preset: args.preset }`,
  })
  const expectedNoHook = { mode: 'fast', tags: ['alpha', 'mutated'], hasWebhook: false, webhook: null, preset: { retries: 3 } }
  assert.deepEqual((await wf<{ run: WorkflowRunSummary }>(host, 'run', { name: 'defaults-wf', wait: true })).run.result, expectedNoHook)

  const second = await wf<{ run: WorkflowRunSummary }>(host, 'run', { name: 'defaults-wf', args: { webhook: { url: 'https://example.com/hook' } }, wait: true })
  assert.deepEqual(second.run.result, { mode: 'fast', tags: ['alpha', 'mutated'], hasWebhook: true, webhook: { url: 'https://example.com/hook', timeoutMs: 5000 }, preset: { retries: 3 } })
  const detail = JSON.parse(readFileSync(join(fixture.dataDir, 'plugins', 'builtin%3Aworkflow', 'runs', `${second.run.id}.detail.json`), 'utf8')) as { args?: unknown }
  assert.deepEqual(detail.args, { mode: 'fast', tags: ['alpha'], webhook: { url: 'https://example.com/hook', timeoutMs: 5000 }, preset: { retries: 3 } })
  assert.deepEqual((await wf<{ run: WorkflowRunSummary }>(host, 'run', { script: `${META('defaults-caller')}return await workflow("defaults-wf")`, wait: true })).run.result, expectedNoHook)

  // inPlaceResume 不覆写已入账 args
  const resumeScript = `export const meta = { name: "resume-keep-args", description: "r", inputSchema: { type: "object", properties: { mode: { type: "string", default: "v2" } } } }\nreturn args.mode ?? "missing"`
  const noopHost: WorkflowHost = {
    async spawnAgent() { throw new Error('unused') }, abortAgent() {},
    async runGate() { return { ok: true, output: '' } }, async invokeAction() { throw new Error('unused') },
  }
  assert.equal((await runWorkflow({ script: resumeScript, host: noopHost, args: {} })).value, 'v2')
  assert.equal((await runWorkflow({ script: resumeScript, host: noopHost, args: {}, journal: { entries: [], inPlaceResume: true } })).value, 'missing')
}))

test('runs-signal activityItems 与 mark_read：仅投影独立运行、未读终态追踪与清除、续跑淘汰与重启无刷屏', async () => {
  const gate = deferred<void>()
  await withStartedHost(async (host1) => {
    try {
      const screen = host1.listUi().find((u) => u.pluginId === 'builtin:workflow' && u.surface === 'screen' && (u.spec as { id?: string }).id === 'library')
      assert.deepEqual((screen?.spec as { activity?: unknown })?.activity, {
        doc: WORKFLOW_RUNS_SIGNAL_DOC, itemsField: 'activityItems', itemParam: 'run', defaultParams: { tab: 'runs' },
        quietNotify: false, markRead: { actionId: 'mark_read', itemIdParam: 'runId', tones: ['done', 'failed'] },
      })

      await wf(host1, 'run', { conversationId: 1, script: `${META('conv-only')}return 'ignored'`, wait: true })
      assert.deepEqual(readSignal(host1).activityItems, [])

      backend.spawnHandler = async () => { await gate.promise; return 'line one result\nline two ignored' }
      const { run: started } = await wf<{ run: WorkflowRunSummary }>(host1, 'run', {
        script: `${META('std-activity')}return await agent('do-work')`, nodeId: 'gpu-1', cwd: '/srv/work', profileId: 'ops',
      })
      const inspected = await waitNodeConv(host1, started.id)
      const nodeConvId = inspected.nodes!.find((n) => n.conversationId !== undefined)!.conversationId!
      assert.deepEqual(readSignal(host1).activityItems, [{
        id: started.id, title: 'std-activity', subtitle: 'gpu-1', statusTone: 'working', statusLabel: { en: 'Running', 'zh-CN': '运行中' },
      }])

      // blocked -> done
      backend.conversations.set(nodeConvId, makeConversationSummary({ id: nodeConvId, ownedBy: 'helmx', parentConversationId: inspected.carrierConversationId, status: 'blocked', pendingAskCount: 1 }))
      backend.dispatchHostEvent('ask.upsert', { type: 'ask.upsert', ask: { id: 'ask-act-1', conversationId: nodeConvId } })
      await waitFor(() => readSignal(host1).activityItems[0]?.statusTone === 'blocked')
      assert.deepEqual(readSignal(host1).activityItems[0]?.statusLabel, { en: 'Awaiting approval', 'zh-CN': '等待审批' })

      backend.conversations.set(nodeConvId, makeConversationSummary({ id: nodeConvId, ownedBy: 'helmx', parentConversationId: inspected.carrierConversationId, status: 'idle', pendingAskCount: 0 }))
      gate.resolve()
      await waitFor(() => readSignal(host1).standaloneRunningCount === 0)
      assert.equal(readSignal(host1).tone, 'neutral')
      assert.deepEqual(readSignal(host1).activityItems, [{
        id: started.id, title: 'std-activity', subtitle: 'line one result', statusTone: 'done', statusLabel: { en: 'Completed', 'zh-CN': '已完成' },
      }])

      // failed 进入未读 failed 态
      backend.execHandler = async () => ({ ok: false, exitCode: 1, output: 'boom first line\nstack line 2', timedOut: false })
      await assert.rejects(() => wf(host1, 'run', {
        script: `${META('std-fail')}const r = await action('env.exec', { command: 'false', allowFailure: true })\nif (!r.ok) throw new Error(r.output)\nreturn r.output`,
        wait: true,
      }))
      const failedRun = (await wf<{ runs: WorkflowRunSummary[] }>(host1, 'runs', { standalone: true, status: 'failed' })).runs[0]!
      const withFailed = readSignal(host1).activityItems
      assert.deepEqual([withFailed.length, withFailed[0]?.id, withFailed[0]?.statusTone], [2, failedRun.id, 'failed'])
      assert.equal(withFailed[0]?.subtitle, undefined)
      const { run: failedDetail } = await wf<{ run: WorkflowRunSummary }>(host1, 'inspect', { runId: failedRun.id })
      assert.match(failedDetail.error ?? '', /boom first line/)

      // aborted 不进入 activityItems
      backend.execHandler = abortableExec(deferred<EnvExecResponse>().promise)
      const { run: toAbort } = await wf<{ run: WorkflowRunSummary }>(host1, 'run', { script: `${META('std-abort')}await action('env.exec', { command: 'sleep 10' })\nreturn 1` })
      await waitFor(() => readSignal(host1).activityItems.some((i) => i.id === toAbort.id))
      await wf(host1, 'abort', { runId: toAbort.id })
      await waitFor(() => !readSignal(host1).activityItems.some((i) => i.id === toAbort.id))

      // mark_read 校验 + 单条清除 + 幂等
      for (const bad of [{}, { runId: started.id, all: true }, { runId: '   ' }]) {
        await assertRejectsCode(() => wf(host1, 'mark_read', bad), 'validation_error', 400)
      }
      assert.equal((await wf<{ cleared: number }>(host1, 'mark_read', { runId: started.id })).cleared, 1)
      assert.equal(readSignal(host1).activityItems.some((i) => i.id === started.id), false)
      assert.equal((await wf<{ cleared: number }>(host1, 'mark_read', { runId: started.id })).cleared, 0)

      // 续跑接管自动淘汰旧失败未读项 + all 清除
      backend.execHandler = async () => ({ ok: true, exitCode: 0, output: 'recovered', timedOut: false })
      const { run: resumed } = await wf<{ run: WorkflowRunSummary }>(host1, 'run', {
        resumeFromRunId: failedRun.id, wait: true,
        script: `${META('std-fail')}await action('env.exec', { command: 'false', allowFailure: true })\nreturn 'recovered'`,
      })
      assert.equal(resumed.nodes?.[0]?.cached, true)
      assert.equal(readSignal(host1).activityItems.some((i) => i.id === failedRun.id), false)
      assert.equal(readSignal(host1).activityItems.some((i) => i.id === resumed.id && i.statusTone === 'done'), true)
      assert.equal((await wf<{ cleared: number }>(host1, 'mark_read', { all: true })).cleared, 1)
      assert.deepEqual(readSignal(host1).activityItems, [])
    } finally {
      gate.resolve()
    }
  })

  await withStartedHost(async (host2) => { assert.deepEqual(readSignal(host2).activityItems, []) })
})
