import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID, HelmxError,
  type ActionManifest, type AgentSpawnRequest, type ConversationVisit, type HelmxPluginContext, type PluginActionSpec, type PluginToolSpec, type Profile,
} from '@helmx/protocol'
import { makeConversationSummary } from '@helmx/test-kit'
import { MAX_EXTERNAL_MCP_ALLOW_ACTIONS, isBlacklistedExternalMcpAction, synthesizeExternalProfileAllowActions } from '../src/external-mcp-allowlist.js'
import { EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID, SWARM_PLUGIN_ID, WORKFLOW_PLUGIN_ID, WORKTREE_PLUGIN_ID, type ExternalMcpExtraActionsCapability } from '../src/contracts.js'
import { createBackgroundPolicy, createBackgroundReporter } from '../src/workflow/background.js'
import { registerWorkflowActions } from '../src/workflow/actions.js'
import { InflightSubagentRegistry } from '../src/workflow/dispatch-core.js'
import { createWorkflowEngineHost, WorkflowService } from '../src/workflow/runs/index.js'
import { registerWorkflowTools, SUBAGENT_TOOL_NAME, SUBAGENT_WORKFLOW_TOOL_NAME } from '../src/workflow/tools.js'
import { assertRejectsCode, useTempDir, visitTestConversations } from './helpers/plugin-test-env.js'

const makeKv = () => {
  const m = new Map<string, unknown>()
  return { get: (k: string) => m.get(k), set: (k: string, v: unknown) => { m.set(k, v) }, delete: (k: string) => m.delete(k), list: () => ({ items: [...m.entries()].map(([key, value]) => ({ key, value })), nextCursor: undefined }), flush: async () => {} }
}

const act = (pluginId: string, id: string, opts: { visibility?: 'public' | 'ui' | 'internal'; idempotent?: boolean } = {}): ActionManifest => ({
  pluginId, id, description: `${pluginId}.${id}`, visibility: opts.visibility ?? 'public', ...(opts.idempotent !== undefined ? { idempotent: opts.idempotent } : {}), inputSchema: {}, outputSchema: {},
})

function createAllowlistTestCtx(opts: { planModeActive?: () => boolean; extraActionsByConv?: (cid: number) => readonly string[] } = {}) {
  const actions: ActionManifest[] = [
    act('core:conversations', 'list', { idempotent: true }), act('core:conversations', 'delete', { idempotent: false }),
    act('core:models', 'list', { idempotent: true }), act('core:asks', 'list', { idempotent: true }),
    act('core:asks', 'answer'), act('core:asks', 'cancel'), act('core:auth', 'login'), act('core:credentials', 'set'),
    act('core:auth', 'status', { idempotent: true }), act('core:nodes', 'issue'), act('core:providers', 'list', { idempotent: true }), act('core:providers', 'set'),
    act('core:omnibox', 'search', { idempotent: true }), act('core:omnibox', 'suggest', { idempotent: true }),
    act('core:plugins', 'install'), act('core:plugins', 'update'), act('core:plugins', 'remove'),
    act(WORKFLOW_PLUGIN_ID, 'subagent', { idempotent: false }), act(WORKFLOW_PLUGIN_ID, 'run_graph', { idempotent: false }), act(WORKFLOW_PLUGIN_ID, 'runs', { idempotent: true }),
    act(SWARM_PLUGIN_ID, 'board_read', { idempotent: true }), act(SWARM_PLUGIN_ID, 'board_post', { idempotent: false }),
    act(SWARM_PLUGIN_ID, 'board_status', { idempotent: true }), act(SWARM_PLUGIN_ID, 'inspect_worker', { idempotent: true }),
    act(SWARM_PLUGIN_ID, 'dispatch_worker', { idempotent: false }), act(SWARM_PLUGIN_ID, 'complete_board_members', { visibility: 'ui' }),
    act(WORKTREE_PLUGIN_ID, 'cleanup_worktree', { idempotent: false }), act(WORKTREE_PLUGIN_ID, 'acquire_worktree', { visibility: 'internal' }),
    act('builtin:plan', 'get', { idempotent: true }), act('builtin:plan', 'set_mode', { idempotent: false }),
    act('builtin:steps', 'get', { idempotent: true }), act('builtin:steps', 'clear', { idempotent: false }), act('builtin:steps', 'dismiss', { visibility: 'ui' }),
    act('builtin:tiers', 'list', { idempotent: true }), act('builtin:tiers', 'replace', { visibility: 'ui' }),
    act('builtin:acp', 'list', { idempotent: true }),
    act('builtin:notes', 'search', { idempotent: true }), act('builtin:notes', 'save', { idempotent: false }),
    { ...act('builtin:notes', 'top_only'), scope: { topLevelOnly: true } },
    act('builtin:disabled-plugin', 'ping', { idempotent: true }),
  ]
  const activePlugins = ['builtin:notes', WORKFLOW_PLUGIN_ID, SWARM_PLUGIN_ID, WORKTREE_PLUGIN_ID, 'builtin:plan', 'builtin:steps', 'builtin:tiers', 'builtin:acp']
  return {
    consume: (capId: string) => {
      if (capId === CONVERSATION_ACTION_GUARD_CAPABILITY_ID) {
        return [{ pluginId: 'builtin:plan', impl: { assertActionAllowed: (req: { idempotent: boolean; pluginId: string; actionId: string }) => { if (opts.planModeActive?.() && !req.idempotent) throw new HelmxError('action_read_only_violation', `blocked ${req.pluginId}.${req.actionId}`, 403) } } }]
      }
      if (capId === EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID && opts.extraActionsByConv) {
        return [{ pluginId: SWARM_PLUGIN_ID, impl: { resolveExtraActions: ({ conversationId }) => opts.extraActionsByConv!(conversationId) } satisfies ExternalMcpExtraActionsCapability }]
      }
      return []
    },
    host: {
      skills: {
        list: async () => [
          ['notes', 'builtin:notes'], ['workflow', WORKFLOW_PLUGIN_ID], ['swarm', SWARM_PLUGIN_ID], ['worktree', WORKTREE_PLUGIN_ID],
          ['plan', 'builtin:plan'], ['tiers', 'builtin:tiers'], ['acp', 'builtin:acp'], ['disabled-skill', 'builtin:disabled-plugin'],
        ].map(([id, managedByPlugin]) => ({ id, name: id, description: id, managedByPlugin })),
      },
      listPlugins: () => [...activePlugins.map((id) => ({ id, enabled: true, status: 'active' })), { id: 'builtin:disabled-plugin', enabled: false, status: 'disabled' }],
      listActions: () => actions,
    },
  } as unknown as Pick<HelmxPluginContext, 'host' | 'consume'>
}

test('T9 external-mcp-allowlist: denylist, top-level vs restricted vs empty vs child anti-recursion, Plan Mode & extra-actions capability', async () => {
  assert.equal(MAX_EXTERNAL_MCP_ALLOW_ACTIONS, 512)
  for (const [p, a, exp] of [
    ['core:asks', 'answer', true], ['core:asks', 'cancel', true], ['core:credentials', 'set', true], ['core:auth', 'login', true],
    ['core:auth', 'status', false], ['core:nodes', 'issue', false], ['core:providers', 'set', false], ['core:plugins', 'install', false], ['core:conversations', 'list', false],
  ] as const) assert.equal(isBlacklistedExternalMcpAction(p, a), exp)

  let planMode = false
  const ctx = createAllowlistTestCtx({ planModeActive: () => planMode })
  const topDefault = await synthesizeExternalProfileAllowActions(ctx, { profile: { id: 'assistant', name: 'A' } as Profile, conversationId: 1, isTopLevel: true })
  for (const ok of ['core:conversations.list', 'core:conversations.delete', 'core:models.list', 'core:asks.list', `${WORKFLOW_PLUGIN_ID}.subagent`, `${WORKFLOW_PLUGIN_ID}.run_graph`, `${WORKFLOW_PLUGIN_ID}.runs`, `${SWARM_PLUGIN_ID}.dispatch_worker`, `${WORKTREE_PLUGIN_ID}.cleanup_worktree`, 'builtin:plan.get', 'builtin:plan.set_mode', 'builtin:steps.get', 'builtin:steps.clear', 'builtin:tiers.list', 'builtin:notes.search', 'builtin:notes.save']) {
    assert.ok(topDefault.includes(ok), ok)
  }
  const reads = ['core:auth.status', 'core:providers.list', 'core:omnibox.search', 'core:omnibox.suggest']
  const writes = ['core:nodes.issue', 'core:providers.set', 'core:plugins.install', 'core:plugins.update', 'core:plugins.remove']
  for (const key of [...reads, ...writes]) assert.ok(topDefault.includes(key), key)
  const permanentlyForbidden = ['core:asks.answer', 'core:asks.cancel', 'core:auth.login', 'core:credentials.set', 'core:auth.setup', `${SWARM_PLUGIN_ID}.complete_board_members`, `${WORKTREE_PLUGIN_ID}.acquire_worktree`, 'builtin:steps.dismiss', 'builtin:tiers.replace', 'builtin:disabled-plugin.ping']
  for (const no of permanentlyForbidden) assert.equal(topDefault.includes(no), false, no)

  const topRestricted = await synthesizeExternalProfileAllowActions(ctx, { profile: { id: 'notes-only', name: 'N', skills: ['notes'] } as Profile, conversationId: 1, isTopLevel: true })
  for (const ok of ['core:conversations.list', 'core:models.list', 'builtin:notes.search', 'builtin:notes.save']) assert.ok(topRestricted.includes(ok))
  for (const no of [`${WORKFLOW_PLUGIN_ID}.subagent`, `${WORKFLOW_PLUGIN_ID}.run_graph`, `${SWARM_PLUGIN_ID}.dispatch_worker`, `${WORKTREE_PLUGIN_ID}.cleanup_worktree`, 'builtin:plan.get', 'builtin:steps.get', 'builtin:tiers.list', 'builtin:acp.list']) assert.equal(topRestricted.includes(no), false)

  const topEmpty = await synthesizeExternalProfileAllowActions(ctx, { profile: { id: 'bare', name: 'B', skills: [] } as Profile, conversationId: 1, isTopLevel: true })
  assert.ok(topEmpty.includes('core:models.list') && !topEmpty.some((a) => a.startsWith('builtin:')))

  const childDefault = await synthesizeExternalProfileAllowActions(ctx, { profile: { id: 'assistant', name: 'A' } as Profile, conversationId: 2 })
  assert.ok(topDefault.includes('builtin:notes.top_only') && !childDefault.includes('builtin:notes.top_only'))
  assert.ok(childDefault.includes('builtin:notes.search') && childDefault.includes('builtin:tiers.list'))
  for (const no of [`${WORKFLOW_PLUGIN_ID}.subagent`, `${WORKFLOW_PLUGIN_ID}.run_graph`, `${SWARM_PLUGIN_ID}.dispatch_worker`, `${WORKTREE_PLUGIN_ID}.cleanup_worktree`, 'builtin:plan.get', 'builtin:acp.list']) assert.equal(childDefault.includes(no), false)

  planMode = true
  const topPlan = await synthesizeExternalProfileAllowActions(ctx, { profile: { id: 'assistant', name: 'A' } as Profile, conversationId: 1, isTopLevel: true })
  for (const ok of [...reads, 'core:conversations.list', 'core:models.list', 'builtin:notes.search', 'builtin:plan.get', 'builtin:steps.get', `${WORKFLOW_PLUGIN_ID}.runs`]) assert.ok(topPlan.includes(ok))
  for (const no of [...writes, 'core:conversations.delete', 'builtin:notes.save', `${WORKFLOW_PLUGIN_ID}.subagent`, `${WORKFLOW_PLUGIN_ID}.run_graph`, `${SWARM_PLUGIN_ID}.dispatch_worker`, 'builtin:plan.set_mode', 'builtin:steps.clear']) assert.equal(topPlan.includes(no), false)
  assert.deepEqual(await synthesizeExternalProfileAllowActions(ctx, { profile: { id: 'assistant', name: 'A' } as Profile, conversationId: 1, isTopLevel: true, applyConversationGuards: false }), topDefault)

  const boardActs = [`${SWARM_PLUGIN_ID}.board_post`, `${SWARM_PLUGIN_ID}.board_read`, `${SWARM_PLUGIN_ID}.board_status`, `${SWARM_PLUGIN_ID}.inspect_worker`]
  const extraCtx = createAllowlistTestCtx({
    extraActionsByConv: (cid) => cid === 42
      ? [...boardActs, 'builtin:notes.top_only', 'core:asks.answer', 'core:asks.cancel', 'core:credentials.set', 'core:auth.login', 'core:auth.setup', `${SWARM_PLUGIN_ID}.complete_board_members`, `${WORKTREE_PLUGIN_ID}.acquire_worktree`, 'builtin:disabled-plugin.ping', 'builtin:unknown.nonexistent', 'malformed-no-dot']
      : [],
  })
  const childWorker = await synthesizeExternalProfileAllowActions(extraCtx, { profile: { id: 'assistant', name: 'A' } as Profile, conversationId: 42 })
  for (const ok of [...boardActs, 'builtin:notes.search']) assert.ok(childWorker.includes(ok))
  for (const no of [`${SWARM_PLUGIN_ID}.dispatch_worker`, `${WORKFLOW_PLUGIN_ID}.subagent`, 'core:asks.answer', 'core:asks.cancel', 'core:credentials.set', 'core:auth.login', 'core:auth.setup', `${SWARM_PLUGIN_ID}.complete_board_members`, `${WORKTREE_PLUGIN_ID}.acquire_worktree`, 'builtin:disabled-plugin.ping', 'builtin:unknown.nonexistent', 'malformed-no-dot']) {
    assert.equal(childWorker.includes(no), false, no)
  }
  assert.deepEqual(await synthesizeExternalProfileAllowActions(extraCtx, { profile: { id: 'bare', name: 'B', skills: [] } as Profile, conversationId: 42 }), boardActs)
  assert.deepEqual(await synthesizeExternalProfileAllowActions(extraCtx, { conversationId: 42 }), boardActs)
  assert.deepEqual(await synthesizeExternalProfileAllowActions(extraCtx, { profile: { id: 'bare', name: 'B', skills: [] } as Profile, conversationId: 99 }), [])
  assert.deepEqual(await synthesizeExternalProfileAllowActions(extraCtx, { profile: { id: 'assistant', name: 'A' } as Profile, conversationId: 42, maxActions: 2 }), boardActs.slice(0, 2))
})

test('T10 workflow MCP parity actions: native tools, human background default + report, automated sync & 429 propagation', async (t) => {
  const dataDir = useTempDir(t, 'helmx-wf-mcp-parity-')
  const convs = new Map([
    [1, makeConversationSummary({ id: 1, title: 'Main Human', ownedBy: 'human', cwd: dataDir })],
    [2, makeConversationSummary({ id: 2, title: 'Automated Child', ownedBy: 'helmx', parentConversationId: 1, cwd: dataDir })],
  ])
  const reports: Array<{ conversationId: number; text: string }> = []
  let resolveChild!: (v: unknown) => void
  let mode: 'deferred' | 'capacity_429' | 'immediate' = 'deferred'

  const mockHost = {
    assertResourceAccess() {}, assertReceiptAccess() {}, captureDelegation: () => ({ subjects: ['plugin:builtin:workflow'], query: false }),
    isClosing: false, redact: (s: string) => s, visitConversations: (o: ConversationVisit) => visitTestConversations(convs.values(), o),
    getConversation: (id: number) => { const c = convs.get(id); if (!c) throw new HelmxError('not_found', `conv ${id}`, 404); return c },
    getConversationOwnership: (id: number) => convs.get(id)?.ownedBy ?? 'human',
    createConversation: async () => convs.get(2)!, abortConversationGuarded: async () => ({ aborted: true }),
    emitEvent: async () => {}, deliverAgentReport: async (conversationId: number, text: string) => { reports.push({ conversationId, text }) },
    spawnAgent: async (req: AgentSpawnRequest) => {
      if (mode === 'capacity_429') throw new HelmxError('acp_nested_capacity_risk', 'nested capacity risk', 429, { agentId: 'fake' })
      req.onResolved?.({ nodeId: 'local', conversationId: 99, effectiveCwd: dataDir })
      return mode === 'immediate' ? 'sync-ok' : new Promise((r) => { resolveChild = r })
    },
    invokeAction: async () => ({}), prepareAction: async () => {}, execEnv: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    executionEnv: () => ({}), isNodeOnline: () => true, readSkillFile: async () => '', listActions: () => [],
    hasProfile: async () => true, isProfileRestrictedToCwd: async () => false, runGate: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }),
  }
  const workflows = new WorkflowService({
    dataDir, kv: makeKv() as never, presetsKv: makeKv() as never, concurrency: 4, autoRecoverOnRestart: () => false, deferReconcile: true, redact: (s) => s,
    host: createWorkflowEngineHost({ host: mockHost as never, projection: { sync: () => {}, upsertRun: () => {}, removeRun: () => {}, beginStopping: () => {}, isStopping: () => false } as never, deliverBackgroundReport: (r, i) => bgReporter.deliver(r, i) }),
  })
  const bgPolicy = createBackgroundPolicy({ getConversationOwnership: (id) => mockHost.getConversationOwnership(id) })
  const bgReporter = createBackgroundReporter({ getConversation: (id) => mockHost.getConversation(id), emitEvent: () => mockHost.emitEvent(), deliverAgentReport: (c, txt) => mockHost.deliverAgentReport(c, txt), isConversationCancelling: (id) => workflows.isConversationCancelling(id), listActiveRuns: () => workflows.listActiveRuns() })
  await workflows.init()
  t.onTestFinished(() => workflows.close())

  const tools = new Map<string, PluginToolSpec>(), actions = new Map<string, PluginActionSpec<unknown, unknown>>()
  const fakeCtx = { pluginId: WORKFLOW_PLUGIN_ID, host: mockHost, tool: (s: PluginToolSpec) => { tools.set(s.name, s) }, action: (s: PluginActionSpec<unknown, unknown>) => { actions.set(s.id, s) } } as unknown as HelmxPluginContext
  const regDeps = { workflows, assertRunOwner: () => {}, assertCanSpawn: () => {}, resolveBackground: (cid: number, e?: boolean) => bgPolicy.resolveBackground(cid, e), inflightSubagents: new InflightSubagentRegistry() }
  registerWorkflowTools(fakeCtx, regDeps); registerWorkflowActions(fakeCtx, regDeps)

  assert.ok(tools.get(SUBAGENT_TOOL_NAME)?.presentationMetaSchema && tools.get(SUBAGENT_WORKFLOW_TOOL_NAME)?.presentationMetaSchema)
  const subagentAction = actions.get('subagent')!, runGraphAction = actions.get('run_graph')!
  for (const a of [subagentAction, runGraphAction]) {
    assert.deepEqual([a.exposeToPrompt, a.visibility ?? 'public', a.exposeAsTool], [false, 'public', undefined])
  }

  const bg = (await subagentAction.handler({ prompt: 'Inspect A', model: 'acp/fake/m1' }, { conversationId: 1 })) as { ok: boolean; background?: boolean; runId?: string; status?: string }
  assert.ok(bg.ok && bg.background && bg.runId?.startsWith('wf_') && bg.status === 'running')
  assert.equal(reports.length, 0)
  resolveChild('child-finished-result')
  await workflows.wait(bg.runId!)
  assert.equal(reports.length, 1)
  assert.ok(reports[0]?.conversationId === 1 && reports[0]?.text.includes(bg.runId!))

  mode = 'capacity_429'
  await assertRejectsCode(async () => subagentAction.handler({ prompt: 'Nested', model: 'acp/fake/m1' }, { conversationId: 2 }), 'acp_nested_capacity_risk', 429)
  await assertRejectsCode(async () => subagentAction.handler({ prompt: 'Reject bg', background: true }, { conversationId: 2 }), 'background_not_allowed', 400)

  mode = 'immediate'
  const { runId, ...sync } = await subagentAction.handler({ prompt: 'Sync' }, { conversationId: 2 }) as { runId: string }
  assert.deepEqual(sync, { ok: true, result: 'sync-ok', execution: { conversationId: 99, nodeId: 'local', effectiveCwd: dataDir } })
  assert.equal(workflows.getRun(runId).conversationId, 2)
  assert.equal(reports.length, 1)
  await assertRejectsCode(async () => runGraphAction.handler({ conversationId: 2, script: 'return { answer: 42 }' },
    { conversationId: 1, callerPrincipal: 'test:restricted' }), 'conversation_scope_violation', 403)

  const script = 'export const meta = { name: "graph-bg", description: "parity test" }\nreturn { answer: 42 }'
  const gBg = (await runGraphAction.handler({ script, label: 'graph-bg' }, { conversationId: 1 })) as { ok: boolean; background?: boolean; summary?: { id: string } }
  assert.ok(gBg.ok && gBg.background && gBg.summary?.id)
  await workflows.wait(gBg.summary!.id)
  assert.deepEqual([workflows.getRun(gBg.summary!.id).status, workflows.getRun(gBg.summary!.id).result], ['completed', { answer: 42 }])

  const gSync = (await runGraphAction.handler({ script }, { conversationId: 2 })) as { ok: boolean; background?: boolean; summary?: { status: string; result?: unknown } }
  assert.deepEqual([gSync.ok, gSync.background, gSync.summary?.status, gSync.summary?.result], [true, undefined, 'completed', { answer: 42 }])
})
