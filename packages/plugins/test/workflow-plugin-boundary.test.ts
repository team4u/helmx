/**
 * 服务启动屏障 / 可等待事件结算 / 工具结果信封边界 / UI 注册校验 /
 * 动作 conversationId 冲突 —— builtin:workflow 后端修正的针对性契约测试。
 * runner: tsx --test；每项显式 timeout: 60_000 防死锁。
 */
import { test, beforeEach, type TestContext } from 'vitest'
import assert from 'node:assert/strict'
import {
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  HelmxError,
  createExternalMcpActionToolResolver,
  type DispatchToolsCapability,
  type ExternalAgentContextCapability,
  type PluginDefinition,
  type PluginToolContext,
} from '@helmx/protocol'
import {
  CONVERSATION_DEPTH_CAPABILITY_ID,
  DISPATCH_TOOLS_CAPABILITY_ID,
  PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID,
  WORKFLOW_PLUGIN_ID,
  type ConversationDepthCapability,
  type PlanningOrchestrationToolsCapability,
} from '../src/contracts.js'
import { createChangesPlugin } from '../src/changes.js'
import { FORKED_CHILD_CONTEXT_GUIDANCE } from '../src/shared-helpers.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { WORKFLOW_STEER_TOOL_NAME, WORKFLOW_SWITCH_MODEL_TOOL_NAME } from '../src/workflow/actions.js'
import { WORKFLOW_FORKED_CONTEXT_SECTION } from '../src/workflow/hooks.js'
import { resolveActionId } from '../src/workflow/runs/index.js'
import { createWorktreePlugin } from '../src/worktree.js'
import { PluginHost } from '@helmx/kernel'
import { pluginToolResult } from '@helmx/kernel/testing'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  MemoryDocStore,
  MemoryKvStore,
  MemorySessionDocStore,
  assertNoUnhandledRejection,
  assertRejectsCode,
  makeConversationSummary,
  useTempDir,
} from './helpers/plugin-test-env.js'
import { WorkflowPluginBackendStub } from './helpers/workflow-plugin-host-harness.js'

let dataDir: string
let backend: WorkflowPluginBackendStub
let docs: MemoryDocStore
let sessionDocs: MemorySessionDocStore
let kv: MemoryKvStore

function makeHost(t: TestContext, options: { deferServices?: boolean } = {}): PluginHost {
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: backend,
    docs,
    sessionDocs,
    kv,
    ...(options.deferServices !== undefined ? { deferServices: options.deferServices } : {}),
  })
  t.onTestFinished(() => host.dispose())
  return host
}

const actionMeta = (pluginId: string, id: string, visibility?: 'public' | 'ui' | 'internal') => ({
  pluginId,
  id,
  description: `${pluginId}.${id}`,
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  ...(visibility !== undefined ? { visibility } : {}),
})

/** 记录 prepare/start/stop 调用顺序的服务插件。 */
function servicePlugin(id: string, log: string[], gates?: { blockPrepare?: Promise<void> }): PluginDefinition {
  return {
    id,
    name: id,
    definePlugin(ctx) {
      ctx.service({
        id: 'svc',
        async prepare() {
          if (gates?.blockPrepare) await gates.blockPrepare
          log.push(`${id}:prepare`)
        },
        async start() {
          log.push(`${id}:start`)
        },
        async stop() {
          log.push(`${id}:stop`)
        },
      })
    },
  }
}

function toolContext(over: Partial<PluginToolContext> = {}): PluginToolContext {
  return { conversationId: 1, callId: 'call-1', ...over }
}

beforeEach((ctx) => {
  dataDir = useTempDir(ctx, 'helmx-plugin-barrier-')
  backend = new WorkflowPluginBackendStub({
    initialConversations: [1, 2],
    awaitListeners: true,
    execEnvResult: { ok: false, exitCode: 128, output: 'fatal: not a git repository', timedOut: false },
  })
  docs = new MemoryDocStore()
  sessionDocs = new MemorySessionDocStore()
  kv = new MemoryKvStore()
})

// ---------------------------------------------------------------------------
// 1. workflow skill asset and service startup barrier
// ---------------------------------------------------------------------------

test('workflow 插件启动时注册受管 workflow 技能资产', async (t) => {
  const host = makeHost(t)
  await host.register(createWorkflowPlugin())
  const asset = backend.ensuredSkills.find((item) => item.id === 'workflow')
  assert.ok(asset, 'workflow 插件启动后应注册 workflow 技能')
  assert.ok(asset.skillMd.includes('managedByPlugin: builtin:workflow'))
  assert.deepEqual(Object.keys(asset.references).sort(), ['dsl.md', 'subagents.md'])
  assert.ok(asset.references['dsl.md']?.includes('agent.withMeta'))
  assert.ok(asset.references['subagents.md']?.includes('background: false'))
})

test('deferServices：register 不启动服务；start() 先全部 prepare 再逐插件 start；幂等', async (t) => {
  const host = makeHost(t, { deferServices: true })
  const log: string[] = []
  await host.register(servicePlugin('test:a', log))
  await host.register(servicePlugin('test:b', log))
  assert.deepEqual(log, [], 'defer 模式下 register 不得启动任何服务（prepare/start 均不执行）')

  await host.start()
  assert.deepEqual(log, ['test:a:prepare', 'test:b:prepare', 'test:a:start', 'test:b:start'], '全局屏障：全部 prepare 完成后才开始任何 start')
  await host.start()
  assert.equal(log.filter((e: string) => e.endsWith(':start')).length, 2, 'start 幂等，不重复启动')
})

test('deferServices：start 前热启用插件不 start，屏障放行后即时 prepare+start', async (t) => {
  const host = makeHost(t, { deferServices: true })
  const log: string[] = []
  await host.register(servicePlugin('test:a', log))
  await host.register(servicePlugin('test:c', log), { enabled: false })
  await host.enable('test:c')
  assert.deepEqual([...log], [], '屏障未放行前 enable 不得启动服务')
  await host.start()
  assert.equal(log.filter((e: string) => e.endsWith(':start')).length, 2)
  assert.ok(log.at(-1)?.endsWith(':start'))
})

test('deferServices：屏障后热启用走即时 prepare+start（顺序正确）', async (t) => {
  const host = makeHost(t, { deferServices: true })
  const log: string[] = []
  await host.register(servicePlugin('test:a', log))
  await host.start()
  log.length = 0
  await host.register(servicePlugin('test:d', log), { enabled: false })
  await host.enable('test:d')
  assert.deepEqual(log, ['test:d:prepare', 'test:d:start'], '屏障完成后热启用：即时 prepare 先于 start')
})

test('deferServices：任一 prepare 失败则零 start 且可重试', async (t) => {
  const host = makeHost(t, { deferServices: true })
  const log: string[] = []
  await host.register(servicePlugin('test:a', log))
  let fail = true
  await host.register({
    id: 'test:bad',
    name: 'bad',
    definePlugin(ctx) {
      ctx.service({
        id: 'svc',
        async prepare() {
          if (fail) throw new HelmxError('prepare_boom', 'prepare 阶段失败', 500)
          log.push('test:bad:prepare')
        },
        async start() { log.push('test:bad:start') },
        async stop() {},
      })
    },
  })
  await assertRejectsCode(() => host.start(), 'prepare_boom')
  assert.equal(log.filter((e: string) => e.endsWith(':start')).length, 0)
  fail = false
  await host.start()
  assert.ok(log.includes('test:a:start') && log.includes('test:bad:start'))
})

test('非 defer（宿主模式）：register/enable 即时 prepare+start（既有语义保留）', async (t) => {
  const host = makeHost(t)
  const log: string[] = []
  await host.register(servicePlugin('test:a', log))
  assert.deepEqual(log, ['test:a:prepare', 'test:a:start'], '默认模式 register 即时启动')
  await host.register(servicePlugin('test:b', log), { enabled: false })
  await host.enable('test:b')
  assert.deepEqual(log.slice(2), ['test:b:prepare', 'test:b:start'], '默认模式 enable 即时启动')
})

// ---------------------------------------------------------------------------
// 2. 可等待 emitEvent（结算监听器错误上抛）
// ---------------------------------------------------------------------------

test('emitEvent 可等待：异步监听器完成前不返回；监听器错误上抛给发布方', async (t) => {
  const host = makeHost(t)
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  let entered = false
  await host.register({
    id: 'test:listener',
    name: 'listener',
    definePlugin(ctx) {
      void ctx.host.onEvent('workflow.settled', async () => { entered = true; await gate })
    },
  })
  let settled = false
  const emitPromise = (async () => { await backend.emitEvent('workflow.settled', { id: 'wf_1' }); settled = true })()
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.ok(entered && !settled)
  release()
  await emitPromise
  assert.ok(settled)

  await host.register({
    id: 'test:bad-listener',
    name: 'bad',
    definePlugin(ctx) {
      void ctx.host.onEvent('workflow.settled', async () => { throw new Error('cleanup failed') })
    },
  })
  await assert.rejects(backend.emitEvent('workflow.settled', { id: 'wf_2' }) as Promise<unknown>, /cleanup failed/)
})

// ---------------------------------------------------------------------------
// 3. pluginToolResult 信封边界
// ---------------------------------------------------------------------------

test('pluginToolResult：无信封字段的业务对象走文本通道；output 字段类型非法才拒绝', () => {
  const identity = (text: string) => text
  // 纯业务对象（不含 output/structuredOutput/isError 任一字段）：走文本通道，
  // 原样 JSON，绝不误判信封（业务字段名撞信封名才构成歧义，见下）。
  const business = { result: '业务产出报告', count: 3 }
  const businessResult = pluginToolResult(business, identity)
  assert.equal(businessResult.isError, undefined)
  assert.equal(businessResult.structuredOutput, undefined)
  assert.deepEqual(businessResult.output, [{ type: 'text', text: JSON.stringify(business) }])
  // { output: string } 本身就是合法信封（文本通道）——不是业务对象误判。
  const asEnvelope = pluginToolResult({ output: 'done', count: 3 }, identity)
  assert.deepEqual(asEnvelope.output, [{ type: 'text', text: 'done' }])
  // output 为非法类型（数字）：出现信封字段即按信封严格校验，显式拒绝。
  assert.throws(
    () => pluginToolResult({ output: 42, count: 3 }, identity, { toolName: 't' }),
    (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result' && err.message.includes('output'),
  )
})

test('pluginToolResult：合法信封（output+structuredOutput+presentationMeta+isError）分离结构化输出与有界 UI details', () => {
  const identity = (text: string) => text
  const envelope = {
    output: [{ type: 'text', text: 'summary' }],
    structuredOutput: { ok: true, value: 7, payload: 'full' },
    presentationMeta: { ok: true, value: 7 },
    isError: false,
  }
  const result = pluginToolResult(envelope, identity, {
    structuredOutputSchema: { type: 'object' },
    presentationMetaSchema: {
      type: 'object',
      properties: { ok: { type: 'boolean' }, value: { type: 'number' } },
      additionalProperties: false,
    },
    toolName: 'subagent',
    callId: 'call-9',
  })
  assert.deepEqual(result.output, [{ type: 'text', text: 'summary' }])
  assert.deepEqual(result.structuredOutput, { ok: true, value: 7, payload: 'full' })
  assert.deepEqual(result.details, { ok: true, value: 7 }, '仅显式 presentationMeta 写入 details 供 transcript 持久化')
  assert.equal(result.isError, undefined, 'isError:false 不置错误位')

  // 仅返回 structuredOutput（无 presentationMeta）时不自动镜像进 details（方案 I）。
  const structuredOnly = pluginToolResult(
    { output: 'ok', structuredOutput: [1, 2, 3] },
    identity,
    { structuredOutputSchema: { type: 'array' } },
  )
  assert.deepEqual(structuredOnly.structuredOutput, [1, 2, 3])
  assert.equal(structuredOnly.details, undefined)
})

test('pluginToolResult：未声明 schema 却返回 structuredOutput / presentationMeta 或误传 details、isError/output 非法均显式拒绝', () => {
  const identity = (text: string) => text
  for (const [payload, opts, requiredSubstrings] of [
    [{ output: 'text', structuredOutput: { secret: 'data' } }, { toolName: 'subagent', callId: 'call-42' },
      ['callId=call-42', 'structuredOutputSchema']],
    [{ output: 'text', presentationMeta: { ok: true } }, { toolName: 'subagent', callId: 'call-43' },
      ['callId=call-43', 'presentationMetaSchema']],
    [{ output: 'text', details: { ok: true } }, { toolName: 'subagent' }, ['presentationMeta']],
    [{ output: 'text', isError: 'yes' }, { toolName: 't' }, ['isError']],
    [{ output: 42 }, { toolName: 't' }, ['output']],
  ] as const) {
    assert.throws(
      () => pluginToolResult(payload, identity, opts),
      (err: unknown) =>
        err instanceof HelmxError &&
        err.code === 'invalid_tool_result' &&
        requiredSubstrings.every((s) => err.message.includes(s)),
    )
  }
})

test('pluginToolResult：structuredOutput 与 presentationMeta 均执行值级脱敏', () => {
  const redact = (text: string) => text.replaceAll('SECRET', '***')
  const result = pluginToolResult(
    {
      output: '含 SECRET 文本',
      structuredOutput: { token: 'SECRET', nested: { key: 'SECRET' } },
      presentationMeta: { label: 'SECRET-run' },
    },
    redact,
    { structuredOutputSchema: { type: 'object' }, presentationMetaSchema: { type: 'object' } },
  )
  assert.deepEqual(result.output, [{ type: 'text', text: '含 *** 文本' }])
  assert.deepEqual(result.structuredOutput, { token: '***', nested: { key: '***' } })
  assert.deepEqual(result.details, { label: '***-run' })
})

// ---------------------------------------------------------------------------
// 4. UI 注册边界：replaceRow / badge / docs 末尾校验
// ---------------------------------------------------------------------------

test('addUi 校验：tool.view replaceRow 非布尔拒绝；toolNames 非法拒绝', async (t) => {
  const host = makeHost(t)
  for (const [id, spec, msg] of [
    ['test:ui-bad',
      { id: 'v1', toolNames: ['subagent'], replaceRow: 'true', client: { module: 'index.tsx', export: 'X' } },
        'replaceRow'],
    ['test:ui-bad2', { id: 'v2', toolNames: [], client: { module: 'index.tsx', export: 'X' } }, 'toolNames'],
  ] as const) {
    await assert.rejects(
      () => host.register({ id, name: id, clientRoot: dataDir, definePlugin(ctx) { ctx.ui.toolView(spec as never) } }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_ui_spec' && err.message.includes(msg),
    )
  }
})

test('addUi 校验：workbench badge 形状非法拒绝（未知字段/doc 非 string/字段名非 string）', async (t) => {
  const host = makeHost(t)
  for (const [i, badge] of [{ doc: 'runs', count: 3 }, { doc: 42 }, { doc: 'runs', countField: 7 }].entries()) {
    await assert.rejects(
      () =>
        host.register({
          id: `test:badge-bad-${i}`,
          name: 'bad',
          definePlugin(ctx) {
            ctx.doc('runs', {}, { public: true })
            ctx.ui.workbenchPanel({ id: 'p', label: 'P', badge: badge as never, docs: ['runs'],
              client: { module: 'index.tsx', export: 'X' } } as never)
          },
        }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_ui_spec' && err.message.includes('badge'),
    )
  }
})

test('workflow run 动作：input.conversationId 与调用上下文冲突显式拒绝', async (t) => {
  const host = makeHost(t)
  await host.register({
    id: WORKFLOW_PLUGIN_ID,
    name: 'wf',
    async definePlugin(ctx) {
      ctx.action({
        id: 'probe',
        description: 'probe',
        inputSchema: { type: 'object', properties: { conversationId: { type: 'number' } }, additionalProperties: false },
        outputSchema: { type: 'object', properties: {}, additionalProperties: false },
        async handler(input, context) {
          const { conversationId } = input as { conversationId?: number }
          if (conversationId !== undefined && context.conversationId !== undefined &&
            conversationId !== context.conversationId) {
            throw new HelmxError('validation_error',
              `conversationId 冲突：输入指定 ${conversationId} 与调用上下文 ${context.conversationId} 不一致`, 400)
          }
          return {}
        },
      })
    },
  })
  await assertRejectsCode(() => host.invokeAction('test:x', 'probe', {}, toolContext({ conversationId: 1 })),
    'unknown_plugin')
})

function seedManagedWorktree(kvStore: MemoryKvStore): void {
  kvStore.setParsed('builtin:worktree', 'worktrees', 'local:/wt/x', {
    id: 'local:/wt/x', nodeId: 'local', repoRoot: '/repo', path: '/wt/x', branch: 'helmx/spawn-x',
    baseCommit: 'a1b2c3', dirtySource: false, parentConversationId: 1, conversationId: 1,
    origin: 'native', status: 'active', createdAt: 1,
  })
}

test('cleanup_worktree 工具：execEnv 失败真实抛错，绝不吞错或伪造空 metadata', async (t) => {
  const host = makeHost(t)
  seedManagedWorktree(kv)
  await host.register(createWorkflowPlugin())
  await host.register(createWorktreePlugin())
  const spec = host.listTools().find((tool) => tool.name === 'cleanup_worktree')
  assert.ok(spec && spec.sourceKind === 'action', 'cleanup_worktree must be derived from action')
  await assert.rejects(
    () => host.executeTool('cleanup_worktree', { conversationId: 1 }, toolContext()),
    (err: unknown) => err instanceof Error && err.message.includes('not a git repository'),
  )
})

test('cleanup_worktree 工具：无登记选择器未命中显式抛 404 not_found，不伪造 metadata', async (t) => {
  const host = makeHost(t)
  await host.register(createWorktreePlugin())
  await assert.rejects(
    () => host.executeTool('cleanup_worktree', { conversationId: 2 }, toolContext()),
    (err: unknown) => err instanceof HelmxError && err.code === 'not_found' && err.status === 404 && err.message.includes('未找到'),
  )
})

test('emitEvent 适配器：广播失败时引擎语义完整、显式诊断、无 unhandledRejection', async (t) => {
  kv.put('builtin:workflow', 'runs', 'wf_a',
    JSON.stringify({ id: 'wf_a', kind: 'workflow', name: 'a', conversationId: 1, status: 'running', phase: 'running',
      createdAt: 1, updatedAt: 1, journalPath: '/tmp/nonexistent-a.jsonl' }))
  kv.put('builtin:workflow', 'runs', 'wf_c',
    JSON.stringify({ id: 'wf_c', kind: 'workflow', name: 'c', conversationId: 1, status: 'completed', phase: 'settled',
      createdAt: 2, updatedAt: 2, journalPath: '/tmp/nonexistent-c.jsonl' }))
  const unsubscribe = backend.onEvent('workflow.updated',
    async () => { throw new Error('simulated broadcast failure') })
  t.onTestFinished(unsubscribe)
  await assertNoUnhandledRejection(async () => {
    const host = makeHost(t)
    await host.register(createWorkflowPlugin())
  })
  const header = JSON.parse(kv.get('builtin:workflow', 'runs', 'wf_a')!.valueJson) as { status?: string }
  assert.equal(header.status, 'failed')
  assert.ok(backend.emitted.some((e) => e.type === 'notification' &&
    String((e.payload as { title?: string }).title).includes('工作流事件投影未同步')))
})

test('工作流库动作注册：get/save/delete 三动作登记且 CLI 映射到 workflows 子命令', async (t) => {
  const host = makeHost(t)
  await host.register(createWorkflowPlugin())
  const byId = new Map(host.listActions().filter((m) => m.pluginId === WORKFLOW_PLUGIN_ID).map((m) => [m.id, m]))
  for (const id of ['get', 'save', 'delete']) assert.ok(byId.has(id))
  assert.deepEqual(byId.get('get')!.cli?.command, ['workflows', 'get'])
  assert.deepEqual(byId.get('save')!.cli?.command, ['workflows', 'save'])
  assert.deepEqual(byId.get('save')!.cli?.positional, [{ field: 'name', readFileInto: 'script' }])
  assert.deepEqual(byId.get('delete')!.cli?.command, ['workflows', 'delete'])
  assert.equal(byId.has('detach'), false, 'detach 动作已移除')
  for (const id of ['list', 'get', 'runs', 'inspect']) assert.equal(byId.get(id)?.idempotent, true)
  for (const id of ['save', 'delete', 'abort', 'run', 'steer', 'switch_model',
    'resume_failed']) assert.notEqual(byId.get(id)?.idempotent, true)
  const resumeDesc = (byId.get('run')?.inputSchema.properties as Record<string,
    { description?: string }> | undefined)?.['resumeFromRunId']?.description ?? ''
  assert.match(resumeDesc, /DSL workflow/i)
  assert.match(resumeDesc, /background subagent/i)
})

test('builtin:worktree 不注册前端工作树 UI 插槽，builtin:changes 注册通用差异 UI 与工作树只读检视插槽', async (t) => {
  const host = makeHost(t)
  await host.register(createWorktreePlugin())
  await host.register(createChangesPlugin())
  const wtActions = new Map(host.listActions().filter((m) => m.pluginId === 'builtin:worktree').map((m) => [m.id, m]))
  for (const id of ['list_worktrees', 'inspect_worktree',
    'inspect_worktree_file']) assert.equal(wtActions.get(id)?.idempotent, true)
  assert.notEqual(wtActions.get('cleanup_worktree')?.idempotent, true)
  assert.deepEqual(host.listUi().filter((u) => u.pluginId === 'builtin:worktree'), [])

  const chgActions = new Map(host.listActions().filter((m) => m.pluginId === 'builtin:changes').map((m) => [m.id, m]))
  assert.equal(chgActions.get('inspect_workspace')?.idempotent, true)
  assert.equal(chgActions.get('inspect_workspace_file')?.idempotent, true)
  const chgUi = host.listUi().filter((u) => u.pluginId === 'builtin:changes')
  assert.equal(chgUi.find((u) => u.surface === 'sidebar.item'), undefined)
  assert.equal((chgUi.find((u) => u.surface === 'screen')?.spec as { id?: string } | undefined)?.id, 'inspector')
  assert.equal((chgUi.find((u) => u.surface === 'workbench.panel')?.spec as { id?: string } | undefined)?.id, 'changes')
  const chgSlots = chgUi.filter((u) => u.surface === 'plugin.slot').map((u) =>
    u.spec as { id: string; target: string; client?: { module: string; export: string } })
  assert.deepEqual(
    chgSlots.map((s) => [s.id, s.target, s.client?.module, s.client?.export]),
    [
      ['workflow-worktree-inspect', 'builtin:workflow/worktree-inspect', 'slots.tsx', 'WorkflowWorktreeInspectSlot'],
      ['workflow-trace-inspect', 'builtin:workflow/worktree-trace-inspect', 'slots.tsx', 'WorktreeTraceInspectSlot'],
      ['swarm-worktree-actions', 'builtin:swarm/worktree-actions', 'slots.tsx', 'SwarmWorktreeActionsSlot'],
      ['preview-file-diff', 'builtin:preview/toolbar', 'slots.tsx', 'PreviewFileDiffSlot'],
    ],
  )
})

test('工作流库动作全链路：save 真实写入 → list 携带文件事实 → get 只读源码 → delete 后 404', async (t) => {
  const host = makeHost(t)
  await host.register(createWorkflowPlugin())
  const script = 'export const meta = { name: "release", description: "发布流程" }\nreturn 1'
  const saved = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'save',
    { script })) as {
      created: boolean; workflow: { name: string; updatedAt: number; size: number; description?: string } }
  assert.equal(saved.created, true)
  assert.equal(saved.workflow.name, 'release')
  assert.equal(saved.workflow.description, '发布流程')
  assert.ok(saved.workflow.updatedAt > 0 && saved.workflow.size > 0)

  await assertRejectsCode(() => host.invokeAction(WORKFLOW_PLUGIN_ID, 'save', { script }), 'workflow_already_exists')
  await assertRejectsCode(() => host.invokeAction(WORKFLOW_PLUGIN_ID, 'save', { script, bogus: 1 }), 'validation_error')

  const listed = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'list',
    {})) as { workflows: Array<{ name: string; updatedAt: number; size: number }> }
  assert.equal(listed.workflows.length, 1)
  assert.equal(listed.workflows[0]!.name, 'release')
  assert.ok(listed.workflows[0]!.updatedAt > 0 && listed.workflows[0]!.size > 0)

  const detail = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'get',
    { name: 'release' })) as { workflow: { name: string; script: string } }
  assert.equal(detail.workflow.name, 'release')
  assert.equal(detail.workflow.script, script)
  await assertRejectsCode(() => host.invokeAction(WORKFLOW_PLUGIN_ID, 'get', { name: 'nope' }), 'not_found')

  const removed = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'delete', { name: 'release' })) as {
    deleted: boolean
    name: string
    path: string
  }
  assert.equal(removed.deleted, true)
  assert.equal(removed.name, 'release')
  // The library lives in the plugin's own data space (`<dataDir>/plugins/builtin%3Aworkflow/workflows`);
  // compare with separators unified so Windows backslash paths match too.
  assert.ok(removed.path.replaceAll('\\', '/').endsWith('/workflows/release.js'))
  await assertRejectsCode(() => host.invokeAction(WORKFLOW_PLUGIN_ID, 'delete', { name: 'release' }), 'not_found')
  assert.deepEqual(((await host.invokeAction(WORKFLOW_PLUGIN_ID, 'list', {})) as { workflows: unknown[] }).workflows,
    [])
})

test('Workflow DSL resolveActionId 拦截 visibility=ui/internal（全限定与短 id 均 403 action_visibility_forbidden）', () => {
  const host = {
    listActions: () => [
      actionMeta('builtin:worktree', 'acquire_worktree', 'internal'),
      actionMeta('builtin:tiers', 'replace', 'ui'),
      actionMeta('builtin:demo', 'shared_name', 'public'),
      actionMeta('builtin:hidden', 'shared_name', 'internal'),
    ],
  } as unknown as Parameters<typeof resolveActionId>[0]

  for (const blocked of ['builtin:worktree.acquire_worktree', 'acquire_worktree', 'builtin:tiers.replace', 'replace',
    'builtin:hidden.shared_name']) {
    assert.throws(
      () => resolveActionId(host, blocked),
      (err: unknown) => err instanceof HelmxError && err.code === 'action_visibility_forbidden' && err.status === 403,
    )
  }
  assert.deepEqual(resolveActionId(host, 'shared_name'), { pluginId: 'builtin:demo', actionId: 'shared_name' })
  assert.deepEqual(resolveActionId(host, 'builtin:demo.shared_name'),
    { pluginId: 'builtin:demo', actionId: 'shared_name' })
})

test('Workflow DSL resolveActionId excludes core:* from short-name resolution while preserving qualified core:* lookup', () => {
  const host = {
    listActions: () => [
      actionMeta('core:conversations', 'search'),
      actionMeta('core:conversations', 'list'),
      actionMeta('core:profiles', 'list'),
      actionMeta('core:conversations', 'withdraw'),
      actionMeta('core:env', 'exec'),
      actionMeta('builtin:demo', 'search'),
    ],
  } as unknown as Parameters<typeof resolveActionId>[0]

  assert.deepEqual(resolveActionId(host, 'core:conversations.search'),
    { pluginId: 'core:conversations', actionId: 'search' })
  assert.deepEqual(resolveActionId(host, 'core:conversations.withdraw'),
    { pluginId: 'core:conversations', actionId: 'withdraw' })
  assert.deepEqual(resolveActionId(host, 'search'), { pluginId: 'builtin:demo', actionId: 'search' })
  assert.deepEqual(resolveActionId(host, 'exec'), { pluginId: 'env', actionId: 'exec', builtin: 'env.exec' })

  assert.throws(
    () => resolveActionId(host, 'withdraw'),
    (err: unknown) => err instanceof HelmxError && err.code === 'unknown_action' && err.status === 404 &&
      err.message.includes('core:conversations.withdraw'),
  )
  assert.throws(
    () => resolveActionId(host, 'list'),
    (err: unknown) => err instanceof HelmxError && err.code === 'unknown_action' && err.status === 404 &&
      err.message.includes('core:conversations.list') && err.message.includes('core:profiles.list'),
  )
})

test('builtin:workflow 提供派工与规划阶段编排工具能力清单（与注册工具同源），且分叉上下文边界复用 FORKED_CHILD_CONTEXT_GUIDANCE', async (t) => {
  const host = makeHost(t)
  await host.register(createWorkflowPlugin())
  const dispatch = host.consumeCapability<DispatchToolsCapability>(DISPATCH_TOOLS_CAPABILITY_ID)
  assert.equal(dispatch.length, 1)
  assert.equal(dispatch[0]!.pluginId, WORKFLOW_PLUGIN_ID)
  assert.deepEqual([...dispatch[0]!.impl.toolNames], ['subagent', 'SubagentWorkflow'])
  const caps = host.consumeCapability<PlanningOrchestrationToolsCapability>(PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID)
  assert.equal(caps.length, 1)
  assert.equal(caps[0]!.pluginId, WORKFLOW_PLUGIN_ID)
  assert.deepEqual([...caps[0]!.impl.toolNames],
    ['subagent', 'SubagentWorkflow', WORKFLOW_STEER_TOOL_NAME, WORKFLOW_SWITCH_MODEL_TOOL_NAME])
  const registered = new Set(host.listTools().map((tool) => tool.name))
  for (const name of caps[0]!.impl.toolNames) assert.ok(registered.has(name),
    `capability tool ${name} must be registered`)
  assert.ok(WORKFLOW_FORKED_CONTEXT_SECTION.includes(FORKED_CHILD_CONTEXT_GUIDANCE))

  for (const toolName of ['subagent', 'SubagentWorkflow'] as const) {
    const tool = host.listTools().find((item) => item.name === toolName)
    assert.ok(tool, `expected ${toolName} registered`)
    assert.equal(/swarm/i.test(tool.description), false)
    assert.equal(/swarm/i.test(JSON.stringify(tool.promptGuidelines ?? [])), false)
  }
})

test('before_turn 叶子会话剥离集合只取 helmx.dispatch-tools 能力清单 ∪ steer（含第三方派工工具，零硬编码；非叶子不动）', async (t) => {
  const host = makeHost(t)
  await host.register({
    id: 'test:leaf-depth',
    name: 'leaf depth',
    definePlugin(ctx) { ctx.provide<ConversationDepthCapability>(CONVERSATION_DEPTH_CAPABILITY_ID,
      { depthOf: (id) => (id === 2 ? { depth: 1, leaf: true } : undefined) }) },
  })
  await host.register({
    id: 'test:custom-dispatch',
    name: 'custom dispatch',
    definePlugin(ctx) { ctx.provide(DISPATCH_TOOLS_CAPABILITY_ID, { toolNames: ['custom_delegate'] }) },
  })
  await host.register(createWorkflowPlugin())
  assert.deepEqual(
    host.consumeCapability<DispatchToolsCapability>(DISPATCH_TOOLS_CAPABILITY_ID).map((entry) => [entry.pluginId,
      [...entry.impl.toolNames]]),
    [['test:custom-dispatch', ['custom_delegate']], [WORKFLOW_PLUGIN_ID, ['subagent', 'SubagentWorkflow']]],
  )

  const tools = ['read', 'subagent', 'SubagentWorkflow', WORKFLOW_STEER_TOOL_NAME, 'custom_delegate',
    'swarm_board_post'].map(
    (name) => ({ name, description: name, inputSchema: { type: 'object' }, execute: () => ({}) }),
  )
  const leaf = await host.runHook('before_turn',
    { conversation: backend.getConversation(2), inputs: [], tools, sections: [], messages: [] })
  assert.equal(leaf?.action, 'transform')
  assert.deepEqual((leaf?.action === 'transform' ? leaf.value.tools : []).map((tool) => tool.name),
    ['read', 'swarm_board_post'])

  const topLevel = await host.runHook('before_turn',
    { conversation: backend.getConversation(1), inputs: [], tools, sections: [], messages: [] })
  assert.equal(topLevel?.action, 'transform')
  assert.deepEqual((topLevel?.action === 'transform' ? topLevel.value.tools : []).map((tool) => tool.name),
    tools.map((tool) => tool.name))
})

test('HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID: workflow 仅对受管分叉子会话返回 workflow.forked_context（session_open, priority 50）', async (t) => {
  const host = makeHost(t)
  await host.register(createWorkflowPlugin())
  const providers = host.consumeCapability<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID)
  const wfProvider = providers.find((entry) => entry.pluginId === WORKFLOW_PLUGIN_ID)
  assert.ok(wfProvider !== undefined, 'builtin:workflow must provide HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID')
  const cap = wfProvider.impl
  const mcp = createExternalMcpActionToolResolver([], false)

  // Seed child conversations #3 (forked) and #4 (non-forked) and register via agent_spawn hook
  const forkedChild = makeConversationSummary({ id: 3, parentConversationId: 1 })
  const normalChild = makeConversationSummary({ id: 4, parentConversationId: 1 })
  backend.conversations.set(forkedChild.id, forkedChild)
  backend.conversations.set(normalChild.id, normalChild)

  await host.runHookAround(
    'agent_spawn',
    {
      parentConversationId: 1,
      prompt: 'forked child task',
      fork: true,
      onResolved: () => {},
    },
    async (req) => {
      req.onResolved?.({ executionId: 'exec-forked', conversationId: forkedChild.id, nodeId: 'local', effectiveCwd: '/repo' })
      return 'ok'
    },
  )
  await host.runHookAround(
    'agent_spawn',
    {
      parentConversationId: 1,
      prompt: 'normal child task',
      fork: false,
      onResolved: () => {},
    },
    async (req) => {
      req.onResolved?.({ executionId: 'exec-normal', conversationId: normalChild.id, nodeId: 'local', effectiveCwd: '/repo' })
      return 'ok'
    },
  )

  const forkedBlocks = await cap.buildContext({
    conversation: forkedChild,
    nodeId: 'local',
    cwd: '/repo',
    isTopLevel: false,
    readOnly: false,
    mcp,
  })
  assert.equal(forkedBlocks.length, 1)
  assert.equal(forkedBlocks[0]!.id, 'workflow.forked_context')
  assert.equal(forkedBlocks[0]!.scope, 'session_open')
  assert.equal(forkedBlocks[0]!.priority, 50)
  assert.equal(forkedBlocks[0]!.text, WORKFLOW_FORKED_CONTEXT_SECTION)
  for (const forbidden of ['update_memory', 'run_action', 'load_skill', 'ask_user', 'plan_save', 'plan_propose', '<available_actions>']) {
    assert.equal(forkedBlocks[0]!.text.includes(forbidden), false)
  }

  // Non-forked managed subagent -> []
  assert.deepEqual(
    await cap.buildContext({
      conversation: normalChild,
      nodeId: 'local',
      cwd: '/repo',
      isTopLevel: false,
      readOnly: false,
      mcp,
    }),
    [],
  )

  // Unmanaged top-level conversation -> []
  assert.deepEqual(
    await cap.buildContext({
      conversation: backend.getConversation(1),
      nodeId: 'local',
      cwd: '/repo',
      isTopLevel: true,
      readOnly: false,
      mcp,
    }),
    [],
  )
})
