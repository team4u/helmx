/**
 * builtin:workflow 独立（Standalone）工作流端到端契约测试：
 * - 纯 action / env.exec 独立运行创建 0 个会话，继承运行级 (nodeId, cwd)，平铺落 runs/<runId>.{detail.json,jsonl}；
 * - 并行 agent() 首次触发时 single-flight 懒创建唯一 ownedBy:'helmx' 载体会话并透传 tags/profileId/nodeId/cwd；
 * - 参数校验与互斥：conversationId 与 nodeId/cwd/profileId 互斥、非法靶点/未知 profileId 400、跨模式 resume 400；
 * - standalone resumeFromRunId 重放（含 0-agent 与载体恢复）及重启恢复（无父会话亦完整恢复）；
 * - runs 多维度筛选（standalone / savedName / status / limit / 互斥）与 resume_failed({ standalone: true })；
 * - runs-signal 轻量瞬态文档（durable:false, public:true）驱动 rev/runningCount/standaloneRunningCount 与入口语义色 tone
 *   （等待审批 warn > 运行中 accent > 静息 neutral；ask.upsert / ask.resolved 触发幂等刷新）且绝不污染会话分片/角标；
 * - meta.inputSchema 在入口 workflows.run 与嵌套 workflow() 强制校验并将省略 args 补为 {}。
 */
import { test, beforeEach, afterEach } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  HelmxError,
  type AgentSpawnRequest,
  type ConversationInit,
  type ConversationSummary,
  type EnvExecRequest,
  type EnvExecResponse,
  type Profile,
} from '@helmx/protocol'
import { PluginHost, type PluginHostBackend } from '@helmx/kernel'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  WORKFLOW_RUNS_SIGNAL_DOC,
  type WorkflowRunSummary,
  type WorkflowRunsSignalDocState,
} from '../src/contracts.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { extractMeta, runWorkflow, type WorkflowHost } from '../src/workflow/dsl/index.js'
import {
  MemoryDocStore,
  MemoryKvStore,
  MemorySessionDocStore,
  deferred,
  makeConversationSummary,
  waitFor,
} from './helpers/plugin-test-env.js'

const META = (name: string) => `export const meta = { name: ${JSON.stringify(name)}, description: "standalone test" }\n`
const unsupported = (what: string): never => {
  throw new HelmxError('unsupported', `test fixture does not implement host capability: ${what}`, 501)
}

class StandaloneFakeBackend implements PluginHostBackend {
  conversations = new Map<number, ConversationSummary>()
  createdInputs: ConversationInit[] = []
  spawns: AgentSpawnRequest[] = []
  execRequests: EnvExecRequest[] = []
  registeredProfiles = new Map<string, Profile>()
  private nextConvId = 100
  private listeners = new Map<string, Array<(payload: unknown) => void>>()
  spawnHandler: (req: AgentSpawnRequest) => Promise<unknown> = async (req) => `ok:${req.prompt}`
  execHandler: (req: EnvExecRequest, opts?: { signal?: AbortSignal }) => Promise<EnvExecResponse> = async (req) => ({
    ok: true,
    exitCode: 0,
    output: `ran:${Array.isArray(req.command) ? req.command.join(' ') : req.command}`,
    timedOut: false,
  })
  profiles: PluginHostBackend['profiles']
  skills: PluginHostBackend['skills'] = {
    list: () => unsupported('skills.list'),
    readFile: () => unsupported('skills.readFile'),
    ensureSkill: async () => {},
  }
  secrets: PluginHostBackend['secrets'] = {
    get: () => unsupported('secrets.get'),
    set: () => unsupported('secrets.set'),
    delete: () => unsupported('secrets.delete'),
    addRedaction: () => unsupported('secrets.addRedaction'),
  }

  constructor() {
    this.conversations.set(1, makeConversationSummary({ id: 1, ownedBy: 'human', cwd: '/conv/1', nodeId: 'local' }))
    this.registeredProfiles.set('ops', { id: 'ops', name: 'Ops', cwd: '/profile/ops', nodeId: 'gpu-1' })
    this.profiles = {
      list: async () => [...this.registeredProfiles.values()],
      get: async (id: string) => this.registeredProfiles.get(id),
      getSystem: async () => '',
      save: async (p) => {
        const saved: Profile = { id: p.id, name: p.name }
        this.registeredProfiles.set(saved.id, saved)
        return saved
      },
      directory: async () => '/tmp/unused',
    }
  }

  isClosing(): boolean { return false }
  redact(text: string): string { return text }
  forkConversation(): Promise<never> { return unsupported('forkConversation') }
  searchConversations(): Promise<never> { return unsupported('searchConversations') }
  getConversationDetail(): Promise<never> { return unsupported('getConversationDetail') }
  getConversationSubmission(): Promise<never> { return unsupported('getConversationSubmission') }
  updateConversationGuarded(): Promise<never> { return unsupported('updateConversationGuarded') }
  setConversationRuntimeModel(): Promise<never> { return unsupported('setConversationRuntimeModel') }
  deleteConversationGuarded(): Promise<never> { return unsupported('deleteConversationGuarded') }
  resetConversationGuarded(): Promise<never> { return unsupported('resetConversationGuarded') }
  compactConversationGuarded(): Promise<never> { return unsupported('compactConversationGuarded') }
  submitInputGuarded(): Promise<never> { return unsupported('submitInputGuarded') }
  listArtifacts(): never { return unsupported('listArtifacts') }
  createArtifact(): Promise<never> { return unsupported('createArtifact') }
  readArtifact(): Promise<never> { return unsupported('readArtifact') }
  completeText(): Promise<never> { return unsupported('completeText') }
  executionEnv(): never { return unsupported('executionEnv') }
  withFileLock<T>(): Promise<T> { return unsupported('withFileLock') }
  atomicWriteFile(): Promise<never> { return unsupported('atomicWriteFile') }
  resolveSpawnTarget(): Promise<never> { return unsupported('resolveSpawnTarget') }
  listActiveSpawnExecutions(): never[] { return [] }
  inspectNodePathUsage(): Promise<never> { return unsupported('inspectNodePathUsage') }
  refreshModels(): Promise<never> { return unsupported('refreshModels') }
  listModels(): Promise<never> { return unsupported('listModels') }
  dispatchTrigger(): Promise<void> { return Promise.resolve() }
  deliverAgentReport(): Promise<void> { return Promise.resolve() }
  createConversation(init: ConversationInit): Promise<ConversationSummary> {
    this.createdInputs.push(init)
    const id = this.nextConvId++
    const summary = makeConversationSummary({
      id,
      title: init.title,
      ownedBy: init.ownedBy ?? 'helmx',
      profileId: init.profileId ?? 'default',
      ...(init.parentConversationId !== undefined ? { parentConversationId: init.parentConversationId } : {}),
      ...(init.nodeId !== undefined ? { nodeId: init.nodeId } : {}),
      ...(init.cwd !== undefined ? { cwd: init.cwd } : {}),
      ...(init.tags !== undefined ? { tags: [...init.tags] } : {}),
    })
    this.conversations.set(id, summary)
    return Promise.resolve(summary)
  }
  listConversations(): ConversationSummary[] { return [...this.conversations.values()] }
  getConversation(id: number): ConversationSummary {
    const found = this.conversations.get(id)
    if (found === undefined) throw new HelmxError('not_found', `会话不存在: ${id}`, 404)
    return found
  }
  updateConversation(id: number): Promise<ConversationSummary> { return Promise.resolve(this.getConversation(id)) }
  abortConversation(id: number): Promise<void> {
    const conv = this.conversations.get(id)
    if (conv !== undefined) this.conversations.set(id, { ...conv, status: 'idle' })
    return Promise.resolve()
  }
  abortConversationGuarded(id: number): Promise<void> {
    return this.abortConversation(id)
  }
  getConversationActivity(): { consecutiveErrors: number } { return { consecutiveErrors: 0 } }
  getConversationOwnership(id: number): 'helmx' | 'human' {
    return this.conversations.get(id)?.ownedBy ?? 'human'
  }
  async spawnAgent(req: AgentSpawnRequest): Promise<unknown> {
    this.spawns.push(req)
    req.onResolved?.({ conversationId: 500 + this.spawns.length, nodeId: req.nodeId ?? 'local', effectiveCwd: req.cwd })
    return this.spawnHandler(req)
  }
  async runGate(): Promise<{ ok: boolean; output: string }> { return { ok: true, output: '' } }
  async execEnv(req: EnvExecRequest, opts?: { signal?: AbortSignal }): Promise<EnvExecResponse> {
    this.execRequests.push(req)
    return this.execHandler(req, opts)
  }
  invokeAction(): Promise<unknown> { return Promise.resolve({}) }
  prepareAction(): { idempotent: boolean } { return { idempotent: false } }
  listActions(): never[] { return [] }
  manageConversation(): () => void { return () => {} }
  markConversationOwnership(id: number, ownedBy: 'helmx' | 'human'): void {
    const c = this.conversations.get(id)
    if (c !== undefined) this.conversations.set(id, { ...c, ownedBy })
  }
  createAsk(): Promise<never> { return Promise.reject(new HelmxError('unsupported', 'unsupported', 501)) }
  cancelAsk(): Promise<void> { return Promise.resolve() }
  registerAskSeqResolver(): () => void { return () => {} }
  onEvent(type: string, listener: (payload: unknown) => void): () => void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
    return () => {
      this.listeners.set(type, (this.listeners.get(type) ?? []).filter((l) => l !== listener))
    }
  }
  emitEvent(): void {}
  /** 测试夹具：按内核时序模拟宿主事件派发（内核先更新会话 pendingAskCount，再派发 ask.* 事件）。 */
  dispatchHostEvent(type: string, payload: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(payload)
  }
}

let dataDir: string
let backend: StandaloneFakeBackend
let docs: MemoryDocStore
let kv: MemoryKvStore
let sessionDocs: MemorySessionDocStore

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'helmx-wf-standalone-'))
  backend = new StandaloneFakeBackend()
  docs = new MemoryDocStore()
  kv = new MemoryKvStore()
  sessionDocs = new MemorySessionDocStore()
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

async function makeStartedHost(): Promise<PluginHost> {
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: backend,
    kv,
    docs,
    sessionDocs,
  })
  await host.register(createWorkflowPlugin())
  await host.start()
  return host
}

test('纯 env.exec 独立运行创建 0 个会话，继承 nodeId/cwd，并按 runs/<runId> 平铺落盘', async () => {
  const host = await makeStartedHost()
  try {
    const { run } = (await host.invokeAction('builtin:workflow', 'run', {
      script: `${META('pure-exec')}const r = await action('env.exec', { command: ['git', 'status', '--short'] })\nreturn r.output`,
      nodeId: 'gpu-1',
      cwd: '/srv/project',
      wait: true,
    })) as { run: WorkflowRunSummary }

    assert.equal(run.status, 'completed')
    assert.equal(run.conversationId, undefined)
    assert.equal(run.carrierConversationId, undefined)
    assert.equal(run.nodeId, 'gpu-1')
    assert.equal(run.cwd, '/srv/project')
    assert.equal(run.result, 'ran:git status --short')
    assert.equal(backend.createdInputs.length, 0, '纯动作独立脚本绝不创建任何会话')
    assert.equal(backend.execRequests.length, 1)
    assert.equal(backend.execRequests[0]!.nodeId, 'gpu-1')
    assert.equal(backend.execRequests[0]!.cwd, '/srv/project')
    assert.equal(backend.execRequests[0]!.conversationId, undefined)

    const pluginDir = join(dataDir, 'plugins', 'builtin%3Aworkflow')
    assert.equal(existsSync(join(pluginDir, 'runs', `${run.id}.detail.json`)), true)
    assert.equal(existsSync(join(pluginDir, 'runs', `${run.id}.jsonl`)), true)
    const detail = JSON.parse(readFileSync(join(pluginDir, 'runs', `${run.id}.detail.json`), 'utf8')) as { id: string }
    assert.equal(detail.id, run.id)

    // 会话分片与角标文档不应包含独立 run
    assert.equal(sessionDocs.get('builtin:workflow', 'runs', 1), undefined)
    const signal = host.getPublicDoc('builtin:workflow', WORKFLOW_RUNS_SIGNAL_DOC).value as WorkflowRunsSignalDocState
    assert.ok(signal.rev >= 1)
    assert.equal(signal.runningCount, 0)
    assert.equal(signal.standaloneRunningCount, 0)
    assert.equal(signal.tone, 'neutral', '无独立运行 = 静息 neutral（入口不亮灯）')
    assert.equal(docs.writes.includes(`builtin:workflow:${WORKFLOW_RUNS_SIGNAL_DOC}`), false, 'runs-signal 瞬态文档不得落盘')
  } finally {
    await host.dispose()
  }
})

test('并行 agent() 触发 single-flight 懒创建唯一 ownedBy:helmx 载体会话并透传 tags/profileId/nodeId/cwd', async () => {
  const host = await makeStartedHost()
  try {
    await host.invokeAction('builtin:workflow', 'save', {
      script: `${META('fanout-std')}const [a, b] = await Promise.all([agent('task-a'), agent('task-b')])\nreturn [a, b]`,
    })

    const gate = deferred<void>()
    backend.spawnHandler = async (req) => {
      await gate.promise
      return `done:${req.prompt}`
    }

    const started = (await host.invokeAction('builtin:workflow', 'run', {
      name: 'fanout-std',
      nodeId: 'gpu-1',
      cwd: '/srv/work',
      profileId: 'ops',
    })) as { run: WorkflowRunSummary }

    // 等两个并发 agent 完成载体会话创建并抵达 spawnAgent
    const deadline = Date.now() + 5000
    while (backend.spawns.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(backend.spawns.length, 2)
    assert.equal(backend.createdInputs.length, 1, '并行 agent() 仅 single-flight 创建 1 个载体会话')

    const init = backend.createdInputs[0]!
    assert.equal(init.ownedBy, 'helmx')
    assert.equal(init.profileId, 'ops')
    assert.equal(init.nodeId, 'gpu-1')
    assert.equal(init.cwd, '/srv/work')
    assert.deepEqual(init.tags, ['workflow', 'workflow:standalone', 'workflow:fanout-std'])

    const carrierId = backend.spawns[0]!.parentConversationId
    assert.equal(backend.spawns[1]!.parentConversationId, carrierId)

    // 运行期 runs-signal 必须实时反映 runningCount=1 与 standaloneRunningCount=1；纯运行中 = accent（宿主映射 working 蓝灯）
    const midSignal = host.getPublicDoc('builtin:workflow', WORKFLOW_RUNS_SIGNAL_DOC).value as WorkflowRunsSignalDocState
    assert.equal(midSignal.runningCount, 1)
    assert.equal(midSignal.standaloneRunningCount, 1)
    assert.equal(midSignal.tone, 'accent')

    gate.resolve()
    const deadlineDone = Date.now() + 5000
    let inspected: WorkflowRunSummary | undefined
    while (Date.now() < deadlineDone) {
      inspected = ((await host.invokeAction('builtin:workflow', 'inspect', { runId: started.run.id })) as { run: WorkflowRunSummary }).run
      if (inspected.status !== 'running') break
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(inspected?.status, 'completed')
    assert.equal(inspected?.conversationId, undefined)
    assert.equal(inspected?.carrierConversationId, carrierId)
    assert.deepEqual(inspected?.result, ['done:task-a', 'done:task-b'])
    assert.equal(sessionDocs.get('builtin:workflow', 'runs', 1), undefined)
  } finally {
    await host.dispose()
  }
})

test('独立运行等待审批：runs-signal 语义色 accent → warn → accent，计数不变仅语义变化仍推进 rev，结束回 neutral', async () => {
  const host = await makeStartedHost()
  const gate = deferred<void>()
  try {
    const readSignal = (): WorkflowRunsSignalDocState =>
      host.getPublicDoc('builtin:workflow', WORKFLOW_RUNS_SIGNAL_DOC).value as WorkflowRunsSignalDocState
    assert.equal(readSignal().tone, 'neutral', '初始静息')

    await host.invokeAction('builtin:workflow', 'save', {
      script: `${META('ask-wait-std')}return await agent('needs-approval')`,
    })
    backend.spawnHandler = async (req) => {
      await gate.promise
      return `done:${req.prompt}`
    }
    const started = (await host.invokeAction('builtin:workflow', 'run', {
      name: 'ask-wait-std',
      nodeId: 'gpu-1',
      cwd: '/srv/work',
      profileId: 'ops',
    })) as { run: WorkflowRunSummary }

    // 等 agent 节点绑定会话（载体会话 + 节点会话已写入运行头并同步进投影）
    let inspected: WorkflowRunSummary | undefined
    await waitFor(
      async () => {
        inspected = ((await host.invokeAction('builtin:workflow', 'inspect', { runId: started.run.id })) as { run: WorkflowRunSummary }).run
        return inspected.nodes?.some((n) => n.conversationId !== undefined) === true
      },
      { message: 'agent 节点未绑定会话' },
    )
    const nodeConversationId = inspected!.nodes!.find((n) => n.conversationId !== undefined)!.conversationId!
    const carrierConversationId = inspected!.carrierConversationId
    assert.ok(carrierConversationId !== undefined, '独立运行应已创建载体会话')

    const running = readSignal()
    assert.equal(running.standaloneRunningCount, 1)
    assert.equal(running.tone, 'accent', '纯运行中 = accent（宿主映射 working 蓝灯）')

    // 节点会话挂起 AskDoc：内核先更新会话 pendingAskCount / blocked，再派发 ask.upsert
    const setNodePendingAsk = (pending: boolean): void => {
      backend.conversations.set(
        nodeConversationId,
        makeConversationSummary({
          id: nodeConversationId,
          ownedBy: 'helmx',
          parentConversationId: carrierConversationId,
          status: pending ? 'blocked' : 'working',
          pendingAskCount: pending ? 1 : 0,
        }),
      )
    }
    setNodePendingAsk(true)
    backend.dispatchHostEvent('ask.upsert', {
      type: 'ask.upsert',
      ask: { id: 'ask-1', conversationId: nodeConversationId },
    })
    await waitFor(() => readSignal().tone === 'warn', { message: '等待审批未点亮 warn' })
    const awaiting = readSignal()
    assert.equal(awaiting.standaloneRunningCount, 1, '运行计数不变')
    assert.ok(awaiting.rev > running.rev, '计数不变、仅语义色变化也必须推进 rev')

    // 无关会话的 AskDoc 事件：语义键未变化，幂等不重写
    backend.dispatchHostEvent('ask.upsert', { type: 'ask.upsert', ask: { id: 'ask-2', conversationId: 1 } })
    assert.equal(readSignal().rev, awaiting.rev, '语义键未变化不推进 rev')

    // 审批结算：回到 accent
    setNodePendingAsk(false)
    backend.dispatchHostEvent('ask.resolved', { type: 'ask.resolved', askId: 'ask-1', status: 'answered' })
    await waitFor(() => readSignal().tone === 'accent', { message: '审批结算后未回到 accent' })
    assert.ok(readSignal().rev > awaiting.rev)

    // 运行结束：回到 neutral
    gate.resolve()
    await waitFor(() => readSignal().standaloneRunningCount === 0, { message: '独立运行未结束' })
    assert.equal(readSignal().tone, 'neutral')
  } finally {
    gate.resolve()
    await host.dispose()
  }
})

test('互斥与边界校验：conversationId 与 nodeId/cwd/profileId 互斥、非法靶点与跨模式 resume 400', async () => {
  const host = await makeStartedHost()
  try {
    await assert.rejects(
      () => host.invokeAction('builtin:workflow', 'run', {
        script: `${META('bad-mix')}return 1`,
        conversationId: 1,
        nodeId: 'gpu-1',
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    await assert.rejects(
      () => host.invokeAction('builtin:workflow', 'run', {
        script: `${META('bad-cwd')}return 1`,
        cwd: 'relative/path',
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    await assert.rejects(
      () => host.invokeAction('builtin:workflow', 'run', {
        script: `${META('bad-node')}return 1`,
        nodeId: '../evil',
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    await assert.rejects(
      () => host.invokeAction('builtin:workflow', 'run', {
        script: `${META('bad-profile')}return 1`,
        profileId: 'missing-profile',
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    await assert.rejects(
      () => host.invokeAction('builtin:workflow', 'runs', {
        standalone: true,
        conversationId: 1,
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    await assert.rejects(
      () => host.invokeAction('builtin:workflow', 'resume_failed', {
        standalone: true,
        all: true,
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
  } finally {
    await host.dispose()
  }
})

test('standalone 重放、重启恢复（含 0-agent）、runs 多维筛选与 resume_failed({ standalone: true })', async () => {
  const host1 = await makeStartedHost()
  let failedStdId = ''
  let okStdId = ''
  try {
    // 1. 保存带 savedName 的工作流并跑通一条 standalone（0-agent env.exec）
    await host1.invokeAction('builtin:workflow', 'save', {
      script: `${META('nightly-check')}return await action('env.exec', { command: 'echo ok' }, { idempotent: true }).then(r => r.output)`,
    })
    const okRun = (await host1.invokeAction('builtin:workflow', 'run', {
      name: 'nightly-check',
      nodeId: 'gpu-1',
      cwd: '/srv/nightly',
      wait: true,
    })) as { run: WorkflowRunSummary }
    okStdId = okRun.run.id
    assert.equal(okRun.run.savedName, 'nightly-check')

    // 2. 跑通一条在途纯动作卡住后优雅重启恢复（无 parent conversation，测试 0-agent standalone recovery）
    const gate = deferred<EnvExecResponse>()
    backend.execHandler = (_req, opts) =>
      new Promise<EnvExecResponse>((resolve, reject) => {
        if (opts?.signal?.aborted) {
          reject(new HelmxError('aborted', 'aborted', 409))
          return
        }
        opts?.signal?.addEventListener('abort', () => reject(new HelmxError('aborted', 'aborted', 409)), { once: true })
        void gate.promise.then(resolve)
      })
    const inFlight = (await host1.invokeAction('builtin:workflow', 'run', {
      script: `${META('crash-0-agent')}await action('env.exec', { command: 'sleep 1' })\nreturn 1`,
      cwd: '/srv/recovery',
    })) as { run: WorkflowRunSummary }
    failedStdId = inFlight.run.id
    const deadline = Date.now() + 3000
    while (backend.execRequests.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    await host1.dispose()

    // 重启 host2 后恢复：中断的 non-idempotent run 标记为 failed（或 suspended 恢复失败）且不因缺父会话报错 unavailable
    backend.execHandler = async () => ({ ok: true, exitCode: 0, output: 'after', timedOut: false })
    const host2 = await makeStartedHost()
    try {
      const inspected = (await host2.invokeAction('builtin:workflow', 'inspect', { runId: failedStdId })) as {
        run: WorkflowRunSummary
      }
      assert.equal(inspected.run.status, 'aborted')
      assert.equal(inspected.run.conversationId, undefined)

      // 跑一条绑定会话 + 一条可恢复失败的 standalone，验证 runs 筛选与 resume_failed({ standalone: true })
      const convRun = (await host2.invokeAction('builtin:workflow', 'run', {
        conversationId: 1,
        script: `${META('conv-job')}return 'c1'`,
        wait: true,
      })) as { run: WorkflowRunSummary }
      assert.equal(convRun.run.conversationId, 1)

      let shouldFail = true
      backend.execHandler = async () => {
        if (shouldFail) return { ok: false, exitCode: 1, output: 'flaky', timedOut: false }
        return { ok: true, exitCode: 0, output: 'recovered-exec', timedOut: false }
      }
      await assert.rejects(() =>
        host2.invokeAction('builtin:workflow', 'run', {
          name: 'nightly-check',
          cwd: '/srv/nightly',
          wait: true,
        }),
      )

      const stdOnly = (await host2.invokeAction('builtin:workflow', 'runs', {
        standalone: true,
        savedName: 'nightly-check',
      })) as { runs: WorkflowRunSummary[] }
      assert.equal(stdOnly.runs.length, 2)
      assert.ok(stdOnly.runs.every((r) => r.conversationId === undefined && r.savedName === 'nightly-check'))

      const failedOnly = (await host2.invokeAction('builtin:workflow', 'runs', {
        standalone: true,
        status: 'failed',
        limit: 1,
      })) as { runs: WorkflowRunSummary[] }
      assert.equal(failedOnly.runs.length, 1)
      const failRunId = failedOnly.runs[0]!.id

      const convOnly = (await host2.invokeAction('builtin:workflow', 'runs', { standalone: false })) as {
        runs: WorkflowRunSummary[]
      }
      assert.equal(convOnly.runs.length, 1)
      assert.equal(convOnly.runs[0]!.id, convRun.run.id)

      // 可恢复失败独立运行通过 resume_failed({ standalone: true }) 仅拉起独立失败，不干扰会话失败
      shouldFail = false
      const batch = (await host2.invokeAction('builtin:workflow', 'resume_failed', { standalone: true })) as {
        resumed: WorkflowRunSummary[]
        skipped: Array<{ runId: string; reason: string }>
      }
      assert.equal(batch.resumed.length, 1)
      assert.equal(batch.resumed[0]!.replayedFrom, failRunId)
      assert.equal(batch.resumed[0]!.conversationId, undefined)
      assert.equal(batch.resumed[0]!.cwd, '/srv/nightly')
      void okStdId
    } finally {
      await host2.dispose()
    }
  } finally {
    gateResolveSafe()
  }
  function gateResolveSafe() {}
})

test('meta.inputSchema：workflows.run 入口校验、省略 args 默认按 {} 通过、嵌套 workflow() 同等强制', async () => {
  const host = await makeStartedHost()
  try {
    const schemaScript =
      'export const meta = {\n' +
      '  name: "schema-wf",\n' +
      '  description: "typed args",\n' +
      '  inputSchema: {\n' +
      '    type: "object",\n' +
      '    required: ["target"],\n' +
      '    properties: {\n' +
      '      target: { type: "string", minLength: 1 },\n' +
      '      count: { type: "integer", minimum: 1 },\n' +
      '    },\n' +
      '    additionalProperties: false,\n' +
      '  },\n' +
      '}\n' +
      'return `${args.target}:${args.count ?? 0}`\n'

    await host.invokeAction('builtin:workflow', 'save', { script: schemaScript })

    // 1. 缺必填字段与未知字段均在入库前拒之门外（不残留幽灵 run）
    await assert.rejects(
      () => host.invokeAction('builtin:workflow', 'run', { name: 'schema-wf', args: { extra: 1 } }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    const beforeRuns = (await host.invokeAction('builtin:workflow', 'runs', {})) as { runs: WorkflowRunSummary[] }
    assert.equal(beforeRuns.runs.length, 0, '入口参数校验失败不得创建 run 记录')

    // 2. 合法参数正常跑通
    const validRun = (await host.invokeAction('builtin:workflow', 'run', {
      name: 'schema-wf',
      args: { target: 'api', count: 3 },
      wait: true,
    })) as { run: WorkflowRunSummary }
    assert.equal(validRun.run.result, 'api:3')

    // 3. 纯可选 inputSchema 且省略 args -> 自动传 {} 给脚本而非 undefined
    const optionalSchemaScript =
      'export const meta = {\n' +
      '  name: "optional-schema-wf",\n' +
      '  description: "optional args",\n' +
      '  inputSchema: { type: "object", properties: { mode: { type: "string" } }, additionalProperties: false },\n' +
      '}\n' +
      'return typeof args === "object" && args !== null && !Array.isArray(args) ? Object.keys(args).length : -1\n'

    await host.invokeAction('builtin:workflow', 'save', { script: optionalSchemaScript })
    const omittedRun = (await host.invokeAction('builtin:workflow', 'run', {
      name: 'optional-schema-wf',
      wait: true,
    })) as { run: WorkflowRunSummary }
    assert.equal(omittedRun.run.result, 0, '省略 args 且空对象满足 schema 时必须传入 {}')

    // 4. 嵌套 workflow() 调用必须强制校验子工作流 meta.inputSchema 且默认 {}
    const parentScript =
      `${META('nested-caller')}` +
      'const childEmpty = await workflow("optional-schema-wf")\n' +
      'let nestedRejected = false\n' +
      'try { await workflow("schema-wf", { target: "" }) } catch (e) { nestedRejected = /inputSchema|validation|minLength/i.test(String(e)) }\n' +
      'const childOk = await workflow("schema-wf", { target: "web" })\n' +
      'return { childEmpty, nestedRejected, childOk }\n'

    const nestedRun = (await host.invokeAction('builtin:workflow', 'run', {
      script: parentScript,
      wait: true,
    })) as { run: WorkflowRunSummary }
    assert.deepEqual(nestedRun.run.result, { childEmpty: 0, nestedRejected: true, childOk: 'web:0' })
  } finally {
    await host.dispose()
  }
})

test('meta.inputSchema default：入口与嵌套统一补齐、可选子对象不凭空实例化、深拷贝隔离、编译期拦非法 default 及 inPlaceResume 不覆写', async () => {
  const host = await makeStartedHost()
  try {
    // 1. 编译/保存期拦截非法 default（含嵌套非法 default），但合法 $defs/$ref + default 通过
    await assert.rejects(
      () =>
        host.invokeAction('builtin:workflow', 'save', {
          script:
            'export const meta = {\n' +
            '  name: "bad-default-wf",\n' +
            '  description: "bad default",\n' +
            '  inputSchema: { type: "object", properties: { count: { type: "integer", minimum: 1, default: 0 } } },\n' +
            '}\nreturn 1\n',
        }),
      (err: unknown) => err instanceof HelmxError && err.status === 400,
    )
    await assert.rejects(
      () =>
        host.invokeAction('builtin:workflow', 'save', {
          script:
            'export const meta = {\n' +
            '  name: "bad-nested-default-wf",\n' +
            '  description: "bad nested default",\n' +
            '  inputSchema: {\n' +
            '    type: "object",\n' +
            '    properties: {\n' +
            '      cfg: { type: "object", default: {}, properties: { retries: { type: "integer", default: "oops" } } },\n' +
            '    },\n' +
            '  },\n' +
            '}\nreturn 1\n',
        }),
      (err: unknown) => err instanceof HelmxError && err.status === 400,
    )

    const validDefsMeta = extractMeta(
      'export const meta = {\n' +
        '  name: "defs-default-wf",\n' +
        '  description: "defs default",\n' +
        '  inputSchema: {\n' +
        '    type: "object",\n' +
        '    $defs: { Mode: { type: "string", enum: ["fast", "deep"] } },\n' +
        '    properties: { mode: { $ref: "#/$defs/Mode", default: "fast" } },\n' +
        '  },\n' +
        '}\nreturn args.mode\n',
    )
    assert.equal(validDefsMeta.meta.name, 'defs-default-wf')

    // 2. 顶层 default（含 required + default 省略补齐）、深拷贝隔离、嵌套对象递归规则
    const defaultsScript =
      'export const meta = {\n' +
      '  name: "defaults-wf",\n' +
      '  description: "defaults test",\n' +
      '  inputSchema: {\n' +
      '    type: "object",\n' +
      '    required: ["mode"],\n' +
      '    properties: {\n' +
      '      mode: { type: "string", enum: ["fast", "deep"], default: "fast" },\n' +
      '      tags: { type: "array", items: { type: "string" }, default: ["alpha"] },\n' +
      '      webhook: {\n' +
      '        type: "object",\n' +
      '        required: ["url"],\n' +
      '        properties: {\n' +
      '          url: { type: "string" },\n' +
      '          timeoutMs: { type: "integer", default: 5000 },\n' +
      '        },\n' +
      '      },\n' +
      '      preset: {\n' +
      '        type: "object",\n' +
      '        default: {},\n' +
      '        properties: {\n' +
      '          retries: { type: "integer", default: 3 },\n' +
      '        },\n' +
      '      },\n' +
      '    },\n' +
      '    additionalProperties: false,\n' +
      '  },\n' +
      '}\n' +
      'args.tags.push("mutated")\n' +
      'return { mode: args.mode, tags: args.tags, hasWebhook: args.webhook !== undefined, webhook: args.webhook ?? null, preset: args.preset }\n'

    await host.invokeAction('builtin:workflow', 'save', { script: defaultsScript })

    // 2a. 省略全部 args：required+default 自动补齐，可选 webhook 不凭空实例化，preset(default:{}) 递归补 retries:3
    const firstRun = (await host.invokeAction('builtin:workflow', 'run', {
      name: 'defaults-wf',
      wait: true,
    })) as { run: WorkflowRunSummary }
    assert.deepEqual(firstRun.run.result, {
      mode: 'fast',
      tags: ['alpha', 'mutated'],
      hasWebhook: false,
      webhook: null,
      preset: { retries: 3 },
    })

    // 2b. 第二次运行验证 default 数组未被上一次 push 污染，且传入 webhook 时补齐其内部 timeoutMs
    const secondRun = (await host.invokeAction('builtin:workflow', 'run', {
      name: 'defaults-wf',
      args: { webhook: { url: 'https://example.com/hook' } },
      wait: true,
    })) as { run: WorkflowRunSummary }
    assert.deepEqual(secondRun.run.result, {
      mode: 'fast',
      tags: ['alpha', 'mutated'],
      hasWebhook: true,
      webhook: { url: 'https://example.com/hook', timeoutMs: 5000 },
      preset: { retries: 3 },
    })

    // 2c. runs/<runId>.detail.json 落盘记录已补齐后的确定性 args（不含未实例化可选 webhook 前的幽灵键）
    const detailPath = join(dataDir, 'plugins', 'builtin%3Aworkflow', 'runs', `${secondRun.run.id}.detail.json`)
    const detail = JSON.parse(readFileSync(detailPath, 'utf8')) as { args?: unknown }
    assert.deepEqual(detail.args, {
      mode: 'fast',
      tags: ['alpha'],
      webhook: { url: 'https://example.com/hook', timeoutMs: 5000 },
      preset: { retries: 3 },
    })

    // 3. 嵌套 workflow() 同样自动补齐默认值
    const callerScript =
      `${META('defaults-caller')}` +
      'return await workflow("defaults-wf")\n'
    const nested = (await host.invokeAction('builtin:workflow', 'run', {
      script: callerScript,
      wait: true,
    })) as { run: WorkflowRunSummary }
    assert.deepEqual(nested.run.result, {
      mode: 'fast',
      tags: ['alpha', 'mutated'],
      hasWebhook: false,
      webhook: null,
      preset: { retries: 3 },
    })

    // 4. inPlaceResume: true 时保留原已入账 args，不二次填充新 default
    const resumeScript =
      'export const meta = {\n' +
      '  name: "resume-keep-args",\n' +
      '  description: "resume",\n' +
      '  inputSchema: { type: "object", properties: { mode: { type: "string", default: "v2" } } },\n' +
      '}\nreturn args.mode ?? "missing"\n'
    const noopHost: WorkflowHost = {
      async spawnAgent() { throw new Error('unused') },
      abortAgent() {},
      async runGate() { return { ok: true, output: '' } },
      async invokeAction() { throw new Error('unused') },
    }
    const freshOut = await runWorkflow({ script: resumeScript, host: noopHost, args: {} })
    assert.equal(freshOut.value, 'v2')
    const resumedOut = await runWorkflow({
      script: resumeScript,
      host: noopHost,
      args: {},
      journal: { entries: [], inPlaceResume: true },
    })
    assert.equal(resumedOut.value, 'missing', 'inPlaceResume 恢复时不得用 default 改写已入账 args')
  } finally {
    await host.dispose()
  }
})

test('builtin:workflow.runs supports q keyword filter and offset/limit/hasMore pagination', async () => {
  const host = await makeStartedHost()
  try {
    await host.invokeAction('builtin:workflow', 'run', {
      script: `${META('alpha-deploy')}return 'ok-1'`,
      label: 'deploy canary',
      wait: true,
    })
    await host.invokeAction('builtin:workflow', 'run', {
      script: `${META('beta-audit')}return 'ok-2'`,
      label: 'security audit',
      wait: true,
    })
    await host.invokeAction('builtin:workflow', 'run', {
      script: `${META('gamma-deploy')}return 'ok-3'`,
      label: 'deploy prod',
      wait: true,
    })

    const filtered = (await host.invokeAction('builtin:workflow', 'runs', {
      standalone: true,
      q: 'deploy',
    })) as { runs: WorkflowRunSummary[]; hasMore: boolean }
    assert.equal(filtered.runs.length, 2)
    assert.equal(filtered.hasMore, false)

    const filteredExact = (await host.invokeAction('builtin:workflow', 'runs', {
      standalone: true,
      q: 'deploy prod',
    })) as { runs: WorkflowRunSummary[]; hasMore: boolean }
    assert.equal(filteredExact.runs.length, 1)
    assert.equal(filteredExact.runs[0]?.name, 'deploy prod')

    const page1 = (await host.invokeAction('builtin:workflow', 'runs', {
      standalone: true,
      limit: 2,
      offset: 0,
    })) as { runs: WorkflowRunSummary[]; hasMore: boolean }
    assert.equal(page1.runs.length, 2)
    assert.equal(page1.hasMore, true)

    const page2 = (await host.invokeAction('builtin:workflow', 'runs', {
      standalone: true,
      limit: 2,
      offset: 2,
    })) as { runs: WorkflowRunSummary[]; hasMore: boolean }
    assert.equal(page2.runs.length, 1)
    assert.equal(page2.hasMore, false)
    assert.notEqual(page2.runs[0]?.id, page1.runs[0]?.id)
  } finally {
    await host.dispose()
  }
})
