/**
 * builtin:workflow 后端契约测试：服务启动屏障、可等待 emitEvent、pluginToolResult 信封边界、
 * UI/动作注册校验、工作流库 CRUD、resolveActionId 与派工/分叉上下文能力。
 */
import { test, beforeEach } from 'vitest'
import assert from 'node:assert/strict'
import {
  COMPOSER_ENV_SLOT, HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, HelmxError, createExternalMcpActionToolResolver, parsePluginUiContribution,
  type DispatchToolsCapability, type ExternalAgentContextCapability, type PluginDefinition, type PluginToolContext,
} from '@helmx/protocol'
import { workflowPluginFixture } from './helpers/workflow-plugin-fixture.js'
import { pluginToolResult } from '@helmx/kernel/testing'
import {
  CONVERSATION_ACTIVITY_CAPABILITY_ID, WORK_BINDING_CAPABILITY_ID, type WorkBindingCapability, type ConversationActivityCapability,
  CONVERSATION_DEPTH_CAPABILITY_ID, DISPATCH_TOOLS_CAPABILITY_ID, PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID,
  WORKFLOW_PLUGIN_ID, type ConversationDepthCapability, type PlanningOrchestrationToolsCapability,
} from '../src/contracts.js'
import { createChangesPlugin } from '../src/changes.js'
import { FORKED_CHILD_CONTEXT_GUIDANCE } from '../src/shared-helpers.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { WORKFLOW_STEER_TOOL_NAME, WORKFLOW_SWITCH_MODEL_TOOL_NAME } from '../src/workflow/actions.js'
import { WORKFLOW_FORKED_CONTEXT_SECTION } from '../src/workflow/hooks.js'
import { resolveActionId } from '../src/workflow/runs/index.js'
import { createWorktreePlugin } from '../src/worktree.js'
import {
  assertNoUnhandledRejection, assertRejectsCode, deferred, makeConversationSummary, waitFor,
} from './helpers/plugin-test-env.js'
import { WorkflowPluginBackendStub } from './helpers/workflow-plugin-host-harness.js'

let fixture: ReturnType<typeof workflowPluginFixture>

const actionMeta = (pluginId: string, id: string, visibility?: 'public' | 'ui' | 'internal') => ({
  pluginId, id, description: `${pluginId}.${id}`, inputSchema: { type: 'object' }, outputSchema: { type: 'object' },
  ...(visibility !== undefined ? { visibility } : {}),
})

const servicePlugin = (id: string, log: string[]): PluginDefinition => ({
  id, name: id,
  definePlugin(ctx) {
    ctx.service({
      id: 'svc',
      async prepare() { log.push(`${id}:prepare`) },
      async start() { log.push(`${id}:start`) },
      async stop() { log.push(`${id}:stop`) },
    })
  },
})

const toolContext = (over: Partial<PluginToolContext> = {}): PluginToolContext => ({ conversationId: 1, callId: 'call-1', ...over })

beforeEach((ctx) => {
  fixture = workflowPluginFixture(ctx, 'helmx-plugin-barrier-', new WorkflowPluginBackendStub({
    awaitListeners: true,
    execEnvResult: { ok: false, exitCode: 128, output: 'fatal: not a git repository', timedOut: false },
  }))
})

test('workflow 技能资产注册与服务启动屏障（defer/热启用/prepare 失败重试/非 defer）', async () => {
  await fixture.open()
  const asset = fixture.backend.ensuredSkills.find((item) => item.id === 'workflow')
  assert.ok(asset && asset.skillMd.includes('managedByPlugin: builtin:workflow'))
  assert.deepEqual(Object.keys(asset.references).sort(), ['dsl.md', 'subagents.md'])
  assert.ok(asset.references['dsl.md']?.includes('agent.withMeta') && asset.references['subagents.md']?.includes('background: false'))

  // deferServices：register 不启动，start 先全部 prepare 再 start，幂等，屏障前后热启用顺序正确
  const host = fixture.makeHost({ deferServices: true })
  const log: string[] = []
  await host.register(servicePlugin('test:a', log))
  await host.register(servicePlugin('test:b', log))
  await host.register(servicePlugin('test:c', log), { enabled: false })
  await host.enable('test:c')
  assert.deepEqual(log, [])
  await host.start()
  assert.deepEqual(log, ['test:a:prepare', 'test:b:prepare', 'test:c:prepare', 'test:a:start', 'test:b:start', 'test:c:start'])
  await host.start()
  assert.equal((log as string[]).filter((e) => e.endsWith(':start')).length, 3)

  log.length = 0
  await host.register(servicePlugin('test:d', log), { enabled: false })
  await host.enable('test:d')
  assert.deepEqual(log, ['test:d:prepare', 'test:d:start'])

  // 任一 prepare 失败零 start 且可重试
  const hostFail = fixture.makeHost({ deferServices: true })
  const failLog: string[] = []
  let fail = true
  await hostFail.register(servicePlugin('test:a', failLog))
  await hostFail.register({
    id: 'test:bad', name: 'bad',
    definePlugin(ctx) {
      ctx.service({
        id: 'svc',
        async prepare() { if (fail) throw new HelmxError('prepare_boom', 'prepare 失败', 500); failLog.push('test:bad:prepare') },
        async start() { failLog.push('test:bad:start') }, async stop() {},
      })
    },
  })
  await assertRejectsCode(() => hostFail.start(), 'prepare_boom')
  assert.equal(failLog.filter((e) => e.endsWith(':start')).length, 0)
  fail = false
  await hostFail.start()
  assert.ok(failLog.includes('test:a:start') && failLog.includes('test:bad:start'))

  // 非 defer 模式：register/enable 即时 prepare+start
  const hostImm = fixture.makeHost()
  const immLog: string[] = []
  await hostImm.register(servicePlugin('test:a', immLog))
  await hostImm.register(servicePlugin('test:b', immLog), { enabled: false })
  await hostImm.enable('test:b')
  assert.deepEqual(immLog, ['test:a:prepare', 'test:a:start', 'test:b:prepare', 'test:b:start'])
})

test('emitEvent 可等待且错误上抛；广播失败适配器保留引擎语义、显式诊断、无 unhandledRejection', async (t) => {
  const host = fixture.makeHost()
  let release = () => {}
  const gate = new Promise<void>((r) => { release = r })
  let entered = false
  await host.register({ id: 'test:listener', name: 'l', definePlugin(ctx) { void ctx.host.onEvent('workflow.settled', async () => { entered = true; await gate }) } })
  let settled = false
  const emitPromise = (async () => { await fixture.backend.emitEvent('workflow.settled', { id: 'wf_1' }); settled = true })()
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(entered && !settled)
  release(); await emitPromise
  assert.ok(settled)

  await host.register({ id: 'test:bad-listener', name: 'b', definePlugin(ctx) { void ctx.host.onEvent('workflow.settled', async () => { throw new Error('cleanup failed') }) } })
  await assert.rejects(fixture.backend.emitEvent('workflow.settled', { id: 'wf_2' }) as Promise<unknown>, /cleanup failed/)

  // 广播失败适配器
  fixture.kv.put('builtin:workflow', 'runs', 'wf_a', JSON.stringify({ id: 'wf_a', kind: 'workflow', name: 'a', conversationId: 1, status: 'running', phase: 'running', createdAt: 1, updatedAt: 1, journalPath: '/tmp/nonexistent-a.jsonl' }))
  fixture.kv.put('builtin:workflow', 'runs', 'wf_c', JSON.stringify({ id: 'wf_c', kind: 'workflow', name: 'c', conversationId: 1, status: 'completed', phase: 'settled', createdAt: 2, updatedAt: 2, journalPath: '/tmp/nonexistent-c.jsonl' }))
  t.onTestFinished(fixture.backend.onEvent('workflow.updated', async () => { throw new Error('simulated broadcast failure') }))
  await assertNoUnhandledRejection(async () => { await fixture.open() })
  assert.equal((JSON.parse(fixture.kv.get('builtin:workflow', 'runs', 'wf_a')!.valueJson) as { status?: string }).status, 'failed')
  assert.ok(fixture.backend.emitted.some((e) => e.type === 'notification' && String((e.payload as { title?: string }).title).includes('工作流事件投影未同步')))
})

test('pluginToolResult 信封边界：业务对象通道、结构化与 UI details 分离、非法字段拒绝与值级脱敏', () => {
  const id = (s: string) => s
  const business = { result: '业务产出报告', count: 3 }
  const bRes = pluginToolResult(business, id)
  assert.deepEqual([bRes.isError, bRes.structuredOutput, bRes.output], [undefined, undefined, [{ type: 'text', text: JSON.stringify(business) }]])
  assert.deepEqual(pluginToolResult({ output: 'done', count: 3 }, id).output, [{ type: 'text', text: 'done' }])

  const full = pluginToolResult(
    { output: [{ type: 'text', text: 'summary' }], structuredOutput: { ok: true, value: 7, payload: 'full' }, presentationMeta: { ok: true, value: 7 }, isError: false },
    id,
    { structuredOutputSchema: { type: 'object' }, presentationMetaSchema: { type: 'object', properties: { ok: { type: 'boolean' }, value: { type: 'number' } }, additionalProperties: false }, toolName: 'subagent', callId: 'call-9' },
  )
  assert.deepEqual(full.output, [{ type: 'text', text: 'summary' }])
  assert.deepEqual(full.structuredOutput, { ok: true, value: 7, payload: 'full' })
  assert.deepEqual(full.details, { ok: true, value: 7 })
  assert.equal(full.isError, undefined)

  const structOnly = pluginToolResult({ output: 'ok', structuredOutput: [1, 2, 3] }, id, { structuredOutputSchema: { type: 'array' } })
  assert.deepEqual([structOnly.structuredOutput, structOnly.details], [[1, 2, 3], undefined])

  for (const [payload, opts, subs] of [
    [{ output: 'text', structuredOutput: { secret: 'data' } }, { toolName: 'subagent', callId: 'call-42' }, ['callId=call-42', 'structuredOutputSchema']],
    [{ output: 'text', presentationMeta: { ok: true } }, { toolName: 'subagent', callId: 'call-43' }, ['callId=call-43', 'presentationMetaSchema']],
    [{ output: 'text', details: { ok: true } }, { toolName: 'subagent' }, ['presentationMeta']],
    [{ output: 'text', isError: 'yes' }, { toolName: 't' }, ['isError']],
    [{ output: 42, count: 3 }, { toolName: 't' }, ['output']],
  ] as const) {
    assert.throws(() => pluginToolResult(payload, id, opts), (e: unknown) => e instanceof HelmxError && e.code === 'invalid_tool_result' && subs.every((s) => e.message.includes(s)))
  }

  const redacted = pluginToolResult(
    { output: '含 SECRET 文本', structuredOutput: { token: 'SECRET', nested: { key: 'SECRET' } }, presentationMeta: { label: 'SECRET-run' } },
    (s) => s.replaceAll('SECRET', '***'),
    { structuredOutputSchema: { type: 'object' }, presentationMetaSchema: { type: 'object' } },
  )
  assert.deepEqual([redacted.output, redacted.structuredOutput, redacted.details], [[{ type: 'text', text: '含 *** 文本' }], { token: '***', nested: { key: '***' } }, { label: '***-run' }])
})

test('addUi / unknown_plugin / cleanup_worktree 边界校验', async () => {
  const host = fixture.makeHost()
  for (const [id, spec, msg] of [
    ['test:ui-bad', { id: 'v1', toolNames: ['subagent'], replaceRow: 'true', client: { module: 'index.tsx', export: 'X' } }, 'replaceRow'],
    ['test:ui-bad2', { id: 'v2', toolNames: [], client: { module: 'index.tsx', export: 'X' } }, 'toolNames'],
  ] as const) {
    await assert.rejects(
      () => host.register({ id, name: id, clientRoot: fixture.dataDir, definePlugin(ctx) { ctx.ui.toolView(spec as never) } }),
      (e: unknown) => e instanceof HelmxError && e.code === 'invalid_ui_spec' && e.message.includes(msg),
    )
  }
  for (const [i, badge] of [{ doc: 'runs', count: 3 }, { doc: 42 }, { doc: 'runs', countField: 7 }].entries()) {
    await assert.rejects(
      () => host.register({ id: `test:badge-bad-${i}`, name: 'bad', definePlugin(ctx) { ctx.doc('runs', {}, { public: true }); ctx.ui.workbenchPanel({ id: 'p', label: 'P', badge: badge as never, docs: ['runs'], client: { module: 'index.tsx', export: 'X' } } as never) } }),
      (e: unknown) => e instanceof HelmxError && e.code === 'invalid_ui_spec' && e.message.includes('badge'),
    )
  }
  await assertRejectsCode(() => host.invokeAction('test:x', 'probe', {}, toolContext()), 'unknown_plugin')

  // cleanup_worktree: execEnv 失败真实抛错，未命中抛 404
  fixture.kv.setParsed('builtin:worktree', 'worktrees', 'local:/wt/x', {
    id: 'local:/wt/x', nodeId: 'local', repoRoot: '/repo', path: '/wt/x', branch: 'helmx/spawn-x',
    baseCommit: 'a1b2c3', dirtySource: false, parentConversationId: 1, conversationId: 1, origin: 'native', status: 'active', createdAt: 1,
  })
  await host.register(createWorkflowPlugin())
  await host.register(createWorktreePlugin())
  assert.equal(host.listTools().find((tool) => tool.name === 'cleanup_worktree')?.sourceKind, 'action')
  await assert.rejects(() => host.executeTool('cleanup_worktree', { conversationId: 1 }, toolContext()), (e: unknown) => e instanceof Error && e.message.includes('not a git repository'))
  await assert.rejects(() => host.executeTool('cleanup_worktree', { conversationId: 2 }, toolContext()), (e: unknown) => e instanceof HelmxError && e.code === 'not_found' && e.status === 404 && e.message.includes('未找到'))
})

test('动作注册（workflow / worktree / changes）与工作流库 save/list/get/delete 全链路', async () => {
  const host = await fixture.open()
  await host.register(createWorktreePlugin())
  await host.register(createChangesPlugin())

  const byId = (pid: string) => new Map(host.listActions().filter((m) => m.pluginId === pid).map((m) => [m.id, m]))
  const wfActions = byId(WORKFLOW_PLUGIN_ID)
  assert.deepEqual(wfActions.get('get')?.cli?.command, ['workflows', 'get'])
  assert.deepEqual(wfActions.get('save')?.cli?.command, ['workflows', 'save'])
  assert.deepEqual(wfActions.get('save')?.cli?.positional, [{ field: 'name', readFileInto: 'script' }])
  assert.deepEqual(wfActions.get('delete')?.cli?.command, ['workflows', 'delete'])
  assert.equal(wfActions.has('detach'), false)
  for (const id of ['list', 'get', 'runs', 'inspect', 'complete_workflows']) assert.equal(wfActions.get(id)?.idempotent, true)
  for (const id of ['save', 'delete', 'abort', 'run', 'steer', 'switch_model', 'resume_failed']) assert.notEqual(wfActions.get(id)?.idempotent, true)
  const resumeDesc = (wfActions.get('run')?.inputSchema.properties as Record<string, { description?: string }>)['resumeFromRunId']?.description ?? ''
  assert.match(resumeDesc, /DSL workflow/i)
  assert.match(resumeDesc, /background subagent/i)

  // worktree vs changes UI/slot 分工
  const wtActions = byId('builtin:worktree')
  for (const id of ['resolve_worktree', 'list_worktrees', 'inspect_worktree', 'inspect_worktree_file']) assert.equal(wtActions.get(id)?.idempotent, true)
  assert.notEqual(wtActions.get('cleanup_worktree')?.idempotent, true)
  const wtUi = host.listUi().filter((u) => u.pluginId === 'builtin:worktree').map(parsePluginUiContribution)
  assert.deepEqual(wtUi.map(u => u?.surface === 'plugin.slot' && [u.spec.target, u.spec.client.export]), [[COMPOSER_ENV_SLOT, 'WorktreeBadge']])

  const badge = { model: 'model', thinkingLevel: 'effort' }
  const workflowUi = host.listUi().filter((u) => u.pluginId === WORKFLOW_PLUGIN_ID)
  assert.equal(workflowUi.some((u) => u.surface === 'commandPalette' && (u.spec as { id?: string }).id === 'run-workflow'), false)
  assert.deepEqual(workflowUi.flatMap((entry) => {
    const u = parsePluginUiContribution(entry)
    return u?.surface === 'tool.view' ? [u.spec] : []
  }), [
    { id: 'subagent-card', actionId: 'subagent', toolNames: ['subagent'], title: { en: 'Dispatch', 'zh-CN': '派工' }, line: [{ source: 'meta', summary: 'label', ...badge }, { source: 'input', summary: 'label', ...badge }, { source: 'input', summary: 'agentType' }], detailClient: { module: 'index.tsx', export: 'SubagentToolDetail' } },
    { id: 'workflow-card', actionId: 'run_graph', toolNames: ['SubagentWorkflow'], title: { en: 'Workflow', 'zh-CN': '工作流' }, line: [{ source: 'meta', summary: 'label' }, { source: 'input', summary: 'label' }, { source: 'input', summary: 'name' }], detailClient: { module: 'index.tsx', export: 'WorkflowToolDetail' } },
    { id: 'switch-model-card', toolNames: ['workflow_switch_model'], title: { en: 'Switch model', 'zh-CN': '切换模型' }, actionId: 'switch_model', line: [{ source: 'meta', summary: 'summary', ...badge }, { source: 'input', ...badge }], detailClient: { module: 'index.tsx', export: 'WorkflowSwitchModelToolDetail' } },
  ])

  const workflowPicker = workflowUi.find((u) => u.surface === 'composer.completer' && (u.spec as { id?: string }).id === 'workflow-picker')
  assert.deepEqual(workflowPicker?.spec, {
    id: 'workflow-picker', label: { en: 'Workflows', 'zh-CN': '工作流' }, icon: 'workflow', trigger: '@', priority: 90,
    source: { kind: 'action', actionId: 'complete_workflows' },
  })

  const chgActions = byId('builtin:changes')
  assert.ok(chgActions.get('inspect_workspace')?.idempotent === true && chgActions.get('inspect_workspace_file')?.idempotent === true)
  const chgUi = host.listUi().filter((u) => u.pluginId === 'builtin:changes')
  assert.equal(chgUi.find((u) => u.surface === 'sidebar.item'), undefined)
  assert.equal((chgUi.find((u) => u.surface === 'screen')?.spec as { id?: string })?.id, 'inspector')
  assert.equal((chgUi.find((u) => u.surface === 'workbench.panel')?.spec as { id?: string })?.id, 'changes')
  assert.deepEqual(
    chgUi.filter((u) => u.surface === 'plugin.slot').map((u) => {
      const s = u.spec as { id: string; target: string; client?: { module: string; export: string } }
      return [s.id, s.target, s.client?.module, s.client?.export]
    }),
    [
      ['workflow-worktree-actions', 'builtin:workflow/worktree-actions', 'slots.tsx', 'WorktreeActionsSlot'],
      ['swarm-worktree-actions', 'builtin:swarm/worktree-actions', 'slots.tsx', 'WorktreeActionsSlot'],
      ['report-changes', 'builtin:collaboration/result-changes', 'slots.tsx', 'ReportChangesSlot'],
      ['preview-file-diff', 'builtin:preview/toolbar', 'slots.tsx', 'PreviewFileDiffSlot'],
    ],
  )

  // 工作流库 CRUD
  const script = 'export const meta = { name: "release", description: "发布流程" }\nreturn 1'
  const saved = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'save', { script })) as { created: boolean; workflow: { name: string; updatedAt: number; size: number; description?: string } }
  assert.ok(saved.created && saved.workflow.name === 'release' && saved.workflow.description === '发布流程' && saved.workflow.updatedAt > 0 && saved.workflow.size > 0)
  await assertRejectsCode(() => host.invokeAction(WORKFLOW_PLUGIN_ID, 'save', { script }), 'workflow_already_exists')
  await assertRejectsCode(() => host.invokeAction(WORKFLOW_PLUGIN_ID, 'save', { script, bogus: 1 }), 'validation_error')

  const completions = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'complete_workflows', { query: '发布' })) as { items: Array<{ label: string; insertText: string; hint?: string }> }
  assert.deepEqual(completions.items, [{ id: 'release', label: 'release', insertText: '', hint: '发布流程', icon: 'workflow', reference: { provider: WORKFLOW_PLUGIN_ID, id: 'release', label: 'release', hint: '发布流程', icon: 'workflow', target: 'screen:builtin:workflow/library?wf=release' } }])
  const listed = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'list', {})) as { workflows: Array<{ name: string; updatedAt: number; size: number }> }
  assert.ok(listed.workflows.length === 1 && listed.workflows[0]!.name === 'release' && listed.workflows[0]!.updatedAt > 0)
  const detail = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'get', { name: 'release' })) as { workflow: { name: string; script: string } }
  assert.deepEqual([detail.workflow.name, detail.workflow.script], ['release', script])
  await assertRejectsCode(() => host.invokeAction(WORKFLOW_PLUGIN_ID, 'get', { name: 'nope' }), 'not_found')

  const removed = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'delete', { name: 'release' })) as { deleted: boolean; name: string; path: string }
  assert.ok(removed.deleted && removed.name === 'release' && removed.path.replaceAll('\\', '/').endsWith('/workflows/release.js'))
  await assertRejectsCode(() => host.invokeAction(WORKFLOW_PLUGIN_ID, 'delete', { name: 'release' }), 'not_found')
  assert.deepEqual(((await host.invokeAction(WORKFLOW_PLUGIN_ID, 'list', {})) as { workflows: unknown[] }).workflows, [])
})

test('resolveActionId：拦截 visibility=ui/internal 且短名解析排除 core:*（保留全限定 core:*）', () => {
  const host = {
    listActions: () => [
      actionMeta('builtin:worktree', 'acquire_worktree', 'internal'),
      actionMeta('builtin:tiers', 'replace', 'ui'),
      actionMeta('builtin:demo', 'shared_name', 'public'),
      actionMeta('builtin:hidden', 'shared_name', 'internal'),
      actionMeta('core:conversations', 'search'),
      actionMeta('core:conversations', 'list'),
      actionMeta('core:profiles', 'list'),
      actionMeta('core:conversations', 'withdraw'),
      actionMeta('core:env', 'exec'),
      actionMeta('builtin:demo', 'search'),
    ],
  } as unknown as Parameters<typeof resolveActionId>[0]

  for (const blocked of ['builtin:worktree.acquire_worktree', 'acquire_worktree', 'builtin:tiers.replace', 'replace', 'builtin:hidden.shared_name']) {
    assert.throws(() => resolveActionId(host, blocked), (e: unknown) => e instanceof HelmxError && e.code === 'action_visibility_forbidden' && e.status === 403)
  }
  assert.deepEqual(resolveActionId(host, 'shared_name'), { pluginId: 'builtin:demo', actionId: 'shared_name' })
  assert.deepEqual(resolveActionId(host, 'builtin:demo.shared_name'), { pluginId: 'builtin:demo', actionId: 'shared_name' })
  assert.deepEqual(resolveActionId(host, 'core:conversations.search'), { pluginId: 'core:conversations', actionId: 'search' })
  assert.deepEqual(resolveActionId(host, 'core:conversations.withdraw'), { pluginId: 'core:conversations', actionId: 'withdraw' })
  assert.deepEqual(resolveActionId(host, 'search'), { pluginId: 'builtin:demo', actionId: 'search' })
  assert.deepEqual(resolveActionId(host, 'exec'), { pluginId: 'env', actionId: 'exec', builtin: 'env.exec' })

  assert.throws(() => resolveActionId(host, 'withdraw'), (e: unknown) => e instanceof HelmxError && e.code === 'unknown_action' && e.status === 404 && e.message.includes('core:conversations.withdraw'))
  assert.throws(() => resolveActionId(host, 'list'), (e: unknown) => e instanceof HelmxError && e.code === 'unknown_action' && e.status === 404 && e.message.includes('core:conversations.list') && e.message.includes('core:profiles.list'))
})

test('派工/规划能力清单、before_turn 叶子剥离与 EXTERNAL_AGENT_CONTEXT 分叉上下文', async () => {
  const host = fixture.makeHost()
  await host.register({
    id: 'test:leaf-depth', name: 'leaf',
    definePlugin(ctx) { ctx.provide<ConversationDepthCapability>(CONVERSATION_DEPTH_CAPABILITY_ID, { depthOf: (id) => (id === 2 ? { depth: 1, leaf: true } : undefined) }) },
  })
  await host.register({
    id: 'test:custom-dispatch', name: 'custom',
    definePlugin(ctx) { ctx.provide(DISPATCH_TOOLS_CAPABILITY_ID, { toolNames: ['custom_delegate'] }) },
  })
  await host.register(createWorkflowPlugin())

  assert.deepEqual(
    host.consumeCapability<DispatchToolsCapability>(DISPATCH_TOOLS_CAPABILITY_ID).map((e) => [e.pluginId, [...e.impl.toolNames]]),
    [['test:custom-dispatch', ['custom_delegate']], [WORKFLOW_PLUGIN_ID, ['subagent', 'SubagentWorkflow']]],
  )
  const planCaps = host.consumeCapability<PlanningOrchestrationToolsCapability>(PLANNING_ORCHESTRATION_TOOLS_CAPABILITY_ID)
  assert.equal(planCaps.length, 1)
  assert.deepEqual([...planCaps[0]!.impl.toolNames], ['subagent', 'SubagentWorkflow', WORKFLOW_STEER_TOOL_NAME, WORKFLOW_SWITCH_MODEL_TOOL_NAME])
  const registered = new Set(host.listTools().map((x) => x.name))
  for (const name of planCaps[0]!.impl.toolNames) assert.ok(registered.has(name))
  assert.ok(WORKFLOW_FORKED_CONTEXT_SECTION.includes(FORKED_CHILD_CONTEXT_GUIDANCE))
  for (const name of ['subagent', 'SubagentWorkflow'] as const) {
    const tool = host.listTools().find((i) => i.name === name)!
    assert.equal(/swarm/i.test(tool.description) || /swarm/i.test(JSON.stringify(tool.promptGuidelines ?? [])), false)
  }

  // before_turn 叶子剥离
  const tools = ['read', 'subagent', 'SubagentWorkflow', WORKFLOW_STEER_TOOL_NAME, 'custom_delegate', 'swarm_board_post'].map(
    (name) => ({ name, description: name, inputSchema: { type: 'object' }, execute: () => ({}) }),
  )
  const runBeforeTurn = async (convId: number) => {
    const out = await host.runHook('before_turn', { conversation: fixture.backend.getConversation(convId), inputs: [], tools, sections: [], messages: [] })
    assert.equal(out?.action, 'transform')
    return (out!.action === 'transform' ? out!.value.tools : []).map((x) => x.name)
  }
  assert.deepEqual(await runBeforeTurn(2), ['read', 'swarm_board_post'])
  assert.deepEqual(await runBeforeTurn(1), tools.map((x) => x.name))

  // HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID
  const cap = host.consumeCapability<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID).find((e) => e.pluginId === WORKFLOW_PLUGIN_ID)!.impl
  const mcp = createExternalMcpActionToolResolver([], false)
  const forkedChild = makeConversationSummary({ id: 3, parentConversationId: 1 })
  const normalChild = makeConversationSummary({ id: 4, parentConversationId: 1 })
  fixture.backend.conversations.set(3, forkedChild)
  fixture.backend.conversations.set(4, normalChild)
  for (const [child, fork, execId] of [[forkedChild, true, 'exec-forked'], [normalChild, false, 'exec-normal']] as const) {
    await host.runHookAround('agent_spawn', { parentConversationId: 1, prompt: 'task', fork, onResolved: () => {} }, async (req) => {
      req.onResolved?.({ executionId: execId, conversationId: child.id, nodeId: 'local', effectiveCwd: '/repo' }); return 'ok'
    })
  }
  const forkedBlocks = await cap.buildContext({ conversation: forkedChild, nodeId: 'local', cwd: '/repo', isTopLevel: false, readOnly: false, mcp })
  assert.equal(forkedBlocks.length, 1)
  assert.deepEqual([forkedBlocks[0]!.id, forkedBlocks[0]!.scope, forkedBlocks[0]!.priority, forkedBlocks[0]!.text], ['workflow.forked_context', 'session_open', 50, WORKFLOW_FORKED_CONTEXT_SECTION])
  for (const forbidden of ['update_memory', 'run_action', 'load_skill', 'ask_user', 'plan_save', 'plan_propose', '<available_actions>']) {
    assert.equal(forkedBlocks[0]!.text.includes(forbidden), false)
  }
  assert.deepEqual(await cap.buildContext({ conversation: normalChild, nodeId: 'local', cwd: '/repo', isTopLevel: false, readOnly: false, mcp }), [])
  assert.deepEqual(await cap.buildContext({ conversation: fixture.backend.getConversation(1), nodeId: 'local', cwd: '/repo', isTopLevel: true, readOnly: false, mcp }), [])
})

test('工作归属按版本隔离同会话的派工、中止、通知与已结算运行凭证', async () => {
  const workId = 'a'.repeat(32), other = 'b'.repeat(32)
  const children = [21, 22, 23, 24]
  const finish = deferred<string>()
  const reports: Array<{ parent?: number; meta?: Record<string, unknown> }> = []
  const backend = fixture.backend
  backend.spawnAgent = async req => {
    assert.ok(req)
    const id = children.shift()!
    backend.conversations.set(id, makeConversationSummary({ id, parentConversationId: 1 }))
    req.onResolved?.({ conversationId: id })
    if (id === 23) return 'sync'
    return new Promise<string>((resolve, reject) => {
      req.signal!.addEventListener('abort', () => reject(new HelmxError('aborted', 'cancelled', 409)), { once: true })
      void finish.promise.then(resolve)
    })
  }
  backend.abortConversationGuarded = async () => {}
  backend.deliverAgentReport = async (parent?: number, _text?: string, options?: { meta?: Record<string, unknown> }) => {
    reports.push({ parent, meta: options?.meta })
  }
  const activityOf = (host: Awaited<ReturnType<typeof fixture.open>>) =>
    host.consumeCapability<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)[0]!.impl
  const prior = await fixture.withHost(async host => {
    const activity = activityOf(host)
    const spawn = (id: string) => host.invokeAction(WORKFLOW_PLUGIN_ID, 'subagent', { conversationId: 1, prompt: 'shared task', workId: id }) as Promise<{ runId: string }>
    await assertRejectsCode(() => spawn(workId), 'work_binding_unavailable')
    let revision = 2
    await host.register({ id: 'test:binding', name: 'binding', definePlugin(ctx) {
      ctx.provide<WorkBindingCapability>(WORK_BINDING_CAPABILITY_ID, {
      settlement: () => 'direct',
        resolve: (id, requested) => id === 1 ? { workId: requested ?? workId, revision } : undefined,
      })
    } })
    const [first, second] = await Promise.all([spawn(workId), spawn(other)])
    await assertRejectsCode(() => spawn(workId), 'duplicate_subagent_call')
    const active = () => activity.active(new Set([1])).map(row => row.execution)
    const childOf = (runId: string) => active().find(run => run.id === runId)!.childConversationIds![0]!
    const firstChild = childOf(first.runId), secondChild = childOf(second.runId)
    assert.deepEqual(new Set([firstChild, secondChild]), new Set([21, 22]))
    assert.deepEqual(active().map(run => [run.id, run.workId, run.revision]).sort(),
      [[first.runId, workId, 2], [second.runId, other, 2]].sort())
    await activity.abortWork!(workId, 1)
    assert.equal(active().length, 2)
    await activity.abortWork!(workId, 2)
    assert.deepEqual(active().map(run => run.id), [second.runId])
    assert.equal(activity.ownsRun!(other, 2, first.runId), false)
    assert.equal(activity.ownsRun!(workId, 2, first.runId, secondChild), false)
    assert.equal(activity.ownsRun!(workId, 2, first.runId, firstChild), true)
    const sync = () => host.executeTool('subagent', { prompt: 'sync task', background: false }, toolContext({ callId: 'same' })) as
      Promise<{ structuredOutput: { result: string; runId: string; workId: string } }>
    const { structuredOutput } = await sync()
    assert.equal(structuredOutput.result, 'sync')
    assert.equal(structuredOutput.workId, workId)
    assert.deepEqual((await sync()).structuredOutput, structuredOutput)
    assert.equal(activity.ownsRun!(workId, 2, structuredOutput.runId, 23), true)
    const { run: graph } = await host.invokeAction(WORKFLOW_PLUGIN_ID, 'run', {
      conversationId: 1, workId, script: 'export const meta = { name: "bound", description: "fixture" }\nreturn await agent("inspect")',
    }) as { run: { id: string } }
    await waitFor(() => active().some(r => r.id === graph.id && r.childConversationIds?.includes(24)))
    await activity.abortWork!(workId, 2)
    assert.equal(activity.ownsRun!(workId, 2, graph.id, 24), true)
    assert.deepEqual(active().map(run => run.id), [second.runId])
    finish.resolve('done')
    await waitFor(() => reports.length === 3)
    assert.deepEqual(reports.map(({ parent, meta }) => [parent, meta?.workId, meta?.revision, meta?.backgroundRunId, meta?.kind]),
      [[1, workId, 2, first.runId, 'subagent_report'], [1, workId, 2, graph.id, 'workflow_report'], [1, other, 2, second.runId, 'subagent_report']])
    revision++
    for (const resume of [structuredOutput.runId,'23']) {
      await assertRejectsCode(() => host.invokeAction(WORKFLOW_PLUGIN_ID,'subagent',{conversationId:1,resume,prompt:'more',workId}), 'work_revision_conflict')
    }
    await assertRejectsCode(() => host.invokeAction(WORKFLOW_PLUGIN_ID, 'run', { resumeFromRunId: first.runId }), 'work_revision_conflict')
    return structuredOutput.runId
  })
  await fixture.withHost(async host => {
    const activity = activityOf(host)
    assert.equal(activity.ownsRun!(workId, 2, prior, 23), true)
    assert.equal(activity.ownsRun!(workId, 3, prior), false)
    const { runs } = await host.invokeAction(WORKFLOW_PLUGIN_ID, 'runs', { workId }) as { runs: { workId: string; revision: number }[] }
    assert.deepEqual(runs.map(r => [r.workId, r.revision]), [[workId, 2], [workId, 2], [workId, 2]])
  })
})
