/**
 * T9 & T10 parity tests:
 * - `synthesizeExternalProfileAllowActions`: top-level (`isTopLevel: true`) vs child (`isTopLevel: false` default),
 *   strict `Profile.skills` enforcement (`undefined` / `[]` / `[...]`), permanent security denylist
 *   (`visibility: 'ui' | 'internal'`, `credentials.*`, `core:auth.*`, `core:asks.{answer,cancel}`,
 *   `CORE_OPERATIONS` `action: false` & `processAuth: 'forbid'`), `CONVERSATION_ACTION_GUARD_CAPABILITY_ID`
 *   Plan Mode filtering, and `512` cap.
 * - `builtin:workflow.subagent` & `builtin:workflow.run_graph` MCP/CLI/HTTP parity actions:
 *   registered public with `exposeToPrompt: false` while preserving native `ctx.tool('subagent')` and
 *   `ctx.tool('SubagentWorkflow')`; human top-level conversations default to background async execution
 *   returning `runId` immediately and delivering `deliverAgentReport` on completion; automated sessions run
 *   synchronously and propagate `429 acp_nested_capacity_risk` intact.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  HelmxError,
  type ActionManifest,
  type AgentExecutionInfo,
  type AgentSpawnRequest,
  type HelmxPluginContext,
  type PluginActionSpec,
  type PluginToolSpec,
  type Profile,
} from '@helmx/protocol'
import { makeConversationSummary } from '@helmx/test-kit'
import {
  MAX_EXTERNAL_MCP_ALLOW_ACTIONS,
  isBlacklistedExternalMcpAction,
  synthesizeExternalProfileAllowActions,
} from '../src/external-mcp-allowlist.js'
import {
  EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID,
  SWARM_PLUGIN_ID,
  WORKFLOW_PLUGIN_ID,
  WORKTREE_PLUGIN_ID,
  type ExternalMcpExtraActionsCapability,
} from '../src/contracts.js'
import { createBackgroundPolicy, createBackgroundReporter } from '../src/workflow/background.js'
import { registerWorkflowActions } from '../src/workflow/actions.js'
import { InflightSubagentRegistry } from '../src/workflow/dispatch-core.js'
import { createWorkflowEngineHost, WorkflowService } from '../src/workflow/runs/index.js'
import { registerWorkflowTools, SUBAGENT_TOOL_NAME, SUBAGENT_WORKFLOW_TOOL_NAME } from '../src/workflow/tools.js'

function createAllowlistTestCtx(opts: {
  planModeActive?: () => boolean
  extraActionsByConv?: (conversationId: number) => readonly string[]
} = {}) {
  const actions: ActionManifest[] = [
    // Public core:* actions
    { pluginId: 'core:conversations', id: 'list', description: 'List conversations', visibility: 'public', idempotent: true, inputSchema: {}, outputSchema: {} },
    { pluginId: 'core:conversations', id: 'delete', description: 'Delete conversation', visibility: 'public', idempotent: false, inputSchema: {}, outputSchema: {} },
    { pluginId: 'core:models', id: 'list', description: 'List models', visibility: 'public', idempotent: true, inputSchema: {}, outputSchema: {} },
    { pluginId: 'core:asks', id: 'list', description: 'List asks', visibility: 'public', idempotent: true, inputSchema: {}, outputSchema: {} },
    // Permanently forbidden core:* actions (denylist / action: false)
    { pluginId: 'core:asks', id: 'answer', description: 'Answer ask', visibility: 'public', inputSchema: {}, outputSchema: {} },
    { pluginId: 'core:asks', id: 'cancel', description: 'Cancel ask', visibility: 'public', inputSchema: {}, outputSchema: {} },
    { pluginId: 'core:auth', id: 'login', description: 'Auth login', visibility: 'public', inputSchema: {}, outputSchema: {} },
    { pluginId: 'core:credentials', id: 'set', description: 'Set credential', visibility: 'public', inputSchema: {}, outputSchema: {} },
    { pluginId: 'core:nodes', id: 'issue', description: 'Issue node join token (action: false)', visibility: 'public', inputSchema: {}, outputSchema: {} },
    { pluginId: 'core:providers', id: 'set', description: 'Set provider (action: false)', visibility: 'public', inputSchema: {}, outputSchema: {} },
    { pluginId: 'core:plugins', id: 'install', description: 'Install plugin (action: false)', visibility: 'public', inputSchema: {}, outputSchema: {} },
    // Orchestration & governance plugins
    { pluginId: WORKFLOW_PLUGIN_ID, id: 'subagent', description: 'Spawn subagent', visibility: 'public', idempotent: false, inputSchema: {}, outputSchema: {} },
    { pluginId: WORKFLOW_PLUGIN_ID, id: 'run_graph', description: 'Run workflow graph', visibility: 'public', idempotent: false, inputSchema: {}, outputSchema: {} },
    { pluginId: WORKFLOW_PLUGIN_ID, id: 'runs', description: 'List workflow runs', visibility: 'public', idempotent: true, inputSchema: {}, outputSchema: {} },
    { pluginId: SWARM_PLUGIN_ID, id: 'board_read', description: 'Read swarm board', visibility: 'public', idempotent: true, inputSchema: {}, outputSchema: {} },
    { pluginId: SWARM_PLUGIN_ID, id: 'board_post', description: 'Post to swarm board', visibility: 'public', idempotent: false, inputSchema: {}, outputSchema: {} },
    { pluginId: SWARM_PLUGIN_ID, id: 'board_status', description: 'Read swarm status', visibility: 'public', idempotent: true, inputSchema: {}, outputSchema: {} },
    { pluginId: SWARM_PLUGIN_ID, id: 'inspect_worker', description: 'Inspect swarm worker', visibility: 'public', idempotent: true, inputSchema: {}, outputSchema: {} },
    { pluginId: SWARM_PLUGIN_ID, id: 'dispatch_worker', description: 'Dispatch worker', visibility: 'public', idempotent: false, inputSchema: {}, outputSchema: {} },
    { pluginId: SWARM_PLUGIN_ID, id: 'complete_board_members', description: 'UI completer', visibility: 'ui', inputSchema: {}, outputSchema: {} },
    { pluginId: WORKTREE_PLUGIN_ID, id: 'cleanup_worktree', description: 'Cleanup worktree', visibility: 'public', idempotent: false, inputSchema: {}, outputSchema: {} },
    { pluginId: WORKTREE_PLUGIN_ID, id: 'acquire_worktree', description: 'Internal acquire', visibility: 'internal', inputSchema: {}, outputSchema: {} },
    { pluginId: 'builtin:plan', id: 'get', description: 'Get plan', visibility: 'public', idempotent: true, inputSchema: {}, outputSchema: {} },
    { pluginId: 'builtin:plan', id: 'set_mode', description: 'Set plan mode', visibility: 'public', idempotent: false, inputSchema: {}, outputSchema: {} },
    { pluginId: 'builtin:steps', id: 'get', description: 'Get steps', visibility: 'public', idempotent: true, inputSchema: {}, outputSchema: {} },
    { pluginId: 'builtin:steps', id: 'clear', description: 'Clear steps', visibility: 'public', idempotent: false, inputSchema: {}, outputSchema: {} },
    { pluginId: 'builtin:steps', id: 'dismiss', description: 'UI dismiss', visibility: 'ui', inputSchema: {}, outputSchema: {} },
    { pluginId: 'builtin:tiers', id: 'list', description: 'List tiers', visibility: 'public', idempotent: true, inputSchema: {}, outputSchema: {} },
    { pluginId: 'builtin:tiers', id: 'replace', description: 'UI replace', visibility: 'ui', inputSchema: {}, outputSchema: {} },
    { pluginId: 'builtin:acp', id: 'list', description: 'List ACP agents', visibility: 'public', idempotent: true, inputSchema: {}, outputSchema: {} },
    // Skill-backed business plugin
    { pluginId: 'builtin:notes', id: 'search', description: 'Search notes', visibility: 'public', idempotent: true, inputSchema: {}, outputSchema: {} },
    { pluginId: 'builtin:notes', id: 'save', description: 'Save note', visibility: 'public', idempotent: false, inputSchema: {}, outputSchema: {} },
    // Disabled plugin (must never be exposed)
    { pluginId: 'builtin:disabled-plugin', id: 'ping', description: 'Disabled plugin action', visibility: 'public', idempotent: true, inputSchema: {}, outputSchema: {} },
  ]

  return {
    consume: (capId: string) => {
      if (capId === CONVERSATION_ACTION_GUARD_CAPABILITY_ID) {
        return [
          {
            pluginId: 'builtin:plan',
            impl: {
              assertActionAllowed: (req: { idempotent: boolean; pluginId: string; actionId: string }) => {
                if (opts.planModeActive?.() && !req.idempotent) {
                  throw new HelmxError(
                    'action_read_only_violation',
                    `blocked ${req.pluginId}.${req.actionId} in read-only Plan Mode`,
                    403,
                  )
                }
              },
            },
          },
        ]
      }
      if (capId === EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID && opts.extraActionsByConv !== undefined) {
        const provider: ExternalMcpExtraActionsCapability = {
          resolveExtraActions: ({ conversationId }) => opts.extraActionsByConv!(conversationId),
        }
        return [{ pluginId: SWARM_PLUGIN_ID, impl: provider }]
      }
      return []
    },
    host: {
      skills: {
        list: async () => [
          { id: 'notes', name: 'Notes', description: 'Notes', managedByPlugin: 'builtin:notes' },
          { id: 'workflow', name: 'Workflow', description: 'Workflow', managedByPlugin: WORKFLOW_PLUGIN_ID },
          { id: 'swarm', name: 'Swarm', description: 'Swarm', managedByPlugin: SWARM_PLUGIN_ID },
          { id: 'worktree', name: 'Worktree', description: 'Worktree', managedByPlugin: WORKTREE_PLUGIN_ID },
          { id: 'plan', name: 'Plan', description: 'Plan', managedByPlugin: 'builtin:plan' },
          { id: 'tiers', name: 'Tiers', description: 'Tiers', managedByPlugin: 'builtin:tiers' },
          { id: 'acp', name: 'ACP', description: 'ACP', managedByPlugin: 'builtin:acp' },
          { id: 'disabled-skill', name: 'Disabled', description: 'Disabled', managedByPlugin: 'builtin:disabled-plugin' },
        ],
      },
      listPlugins: () => [
        { id: 'builtin:notes', enabled: true, status: 'active' },
        { id: WORKFLOW_PLUGIN_ID, enabled: true, status: 'active' },
        { id: SWARM_PLUGIN_ID, enabled: true, status: 'active' },
        { id: WORKTREE_PLUGIN_ID, enabled: true, status: 'active' },
        { id: 'builtin:plan', enabled: true, status: 'active' },
        { id: 'builtin:steps', enabled: true, status: 'active' },
        { id: 'builtin:tiers', enabled: true, status: 'active' },
        { id: 'builtin:acp', enabled: true, status: 'active' },
        { id: 'builtin:disabled-plugin', enabled: false, status: 'disabled' },
      ],
      listActions: () => actions,
    },
  } as unknown as Pick<HelmxPluginContext, 'host' | 'consume'>
}

test('T9 external-mcp-allowlist: top-level default vs restricted Profile vs empty skills vs child anti-recursion, denylist, and Plan Mode', async () => {
  assert.equal(MAX_EXTERNAL_MCP_ALLOW_ACTIONS, 512)
  assert.equal(isBlacklistedExternalMcpAction('core:asks', 'answer'), true)
  assert.equal(isBlacklistedExternalMcpAction('core:asks', 'cancel'), true)
  assert.equal(isBlacklistedExternalMcpAction('core:credentials', 'set'), true)
  assert.equal(isBlacklistedExternalMcpAction('core:auth', 'login'), true)
  assert.equal(isBlacklistedExternalMcpAction('core:nodes', 'issue'), true)
  assert.equal(isBlacklistedExternalMcpAction('core:providers', 'set'), true)
  assert.equal(isBlacklistedExternalMcpAction('core:plugins', 'install'), true)
  assert.equal(isBlacklistedExternalMcpAction('core:conversations', 'list'), false)

  let planMode = false
  const ctx = createAllowlistTestCtx({ planModeActive: () => planMode })

  // 1. Top-level default Profile (`skills: undefined`): full parity (core:* + active orchestration/governance/business plugins)
  const topDefault = await synthesizeExternalProfileAllowActions(ctx, {
    profile: { id: 'assistant', name: 'Assistant' } as Profile,
    conversationId: 1,
    isTopLevel: true,
  })
  for (const expected of [
    'core:conversations.list',
    'core:conversations.delete',
    'core:models.list',
    'core:asks.list',
    `${WORKFLOW_PLUGIN_ID}.subagent`,
    `${WORKFLOW_PLUGIN_ID}.run_graph`,
    `${WORKFLOW_PLUGIN_ID}.runs`,
    `${SWARM_PLUGIN_ID}.dispatch_worker`,
    `${WORKTREE_PLUGIN_ID}.cleanup_worktree`,
    'builtin:plan.get',
    'builtin:plan.set_mode',
    'builtin:steps.get',
    'builtin:steps.clear',
    'builtin:tiers.list',
    'builtin:notes.search',
    'builtin:notes.save',
  ]) {
    assert.ok(topDefault.includes(expected), `top-level default Profile should include ${expected}`)
  }
  // Permanent denylist & disabled/non-public exclusions must NEVER leak
  for (const forbidden of [
    'core:asks.answer',
    'core:asks.cancel',
    'core:auth.login',
    'core:credentials.set',
    'core:nodes.issue',
    'core:providers.set',
    'core:plugins.install',
    `${SWARM_PLUGIN_ID}.complete_board_members`,
    `${WORKTREE_PLUGIN_ID}.acquire_worktree`,
    'builtin:steps.dismiss',
    'builtin:tiers.replace',
    'builtin:disabled-plugin.ping',
  ]) {
    assert.equal(topDefault.includes(forbidden), false, `top-level must never expose ${forbidden}`)
  }

  // 2. Top-level restricted Profile (`skills: ['notes']`): allows public core:* + builtin:notes ONLY (no other plugins!)
  const topRestricted = await synthesizeExternalProfileAllowActions(ctx, {
    profile: { id: 'notes-only', name: 'Notes Only', skills: ['notes'] } as Profile,
    conversationId: 1,
    isTopLevel: true,
  })
  assert.ok(topRestricted.includes('core:conversations.list'))
  assert.ok(topRestricted.includes('core:models.list'))
  assert.ok(topRestricted.includes('builtin:notes.search'))
  assert.ok(topRestricted.includes('builtin:notes.save'))
  for (const leaked of [
    `${WORKFLOW_PLUGIN_ID}.subagent`,
    `${WORKFLOW_PLUGIN_ID}.run_graph`,
    `${SWARM_PLUGIN_ID}.dispatch_worker`,
    `${WORKTREE_PLUGIN_ID}.cleanup_worktree`,
    'builtin:plan.get',
    'builtin:steps.get',
    'builtin:tiers.list',
    'builtin:acp.list',
  ]) {
    assert.equal(topRestricted.includes(leaked), false, `restricted Profile must not expose ${leaked}`)
  }

  // 3. Top-level empty skills (`skills: []`): public core:* only, zero extra plugins
  const topEmptySkills = await synthesizeExternalProfileAllowActions(ctx, {
    profile: { id: 'bare', name: 'Bare', skills: [] } as Profile,
    conversationId: 1,
    isTopLevel: true,
  })
  assert.ok(topEmptySkills.includes('core:models.list'))
  assert.equal(topEmptySkills.some((a) => a.startsWith('builtin:')), false)

  // 4. Child default (`isTopLevel` omitted -> false): anti-recursion excludes swarm/workflow/acp/plan/worktree
  const childDefault = await synthesizeExternalProfileAllowActions(ctx, {
    profile: { id: 'assistant', name: 'Assistant' } as Profile,
    conversationId: 2,
  })
  assert.ok(childDefault.includes('builtin:notes.search'))
  assert.ok(childDefault.includes('builtin:tiers.list'))
  for (const excluded of [
    `${WORKFLOW_PLUGIN_ID}.subagent`,
    `${WORKFLOW_PLUGIN_ID}.run_graph`,
    `${SWARM_PLUGIN_ID}.dispatch_worker`,
    `${WORKTREE_PLUGIN_ID}.cleanup_worktree`,
    'builtin:plan.get',
    'builtin:acp.list',
  ]) {
    assert.equal(childDefault.includes(excluded), false, `child must exclude ${excluded}`)
  }

  // 5. Plan Mode active on top-level conversation: strips all non-idempotent mutations, preserves read-only/GET actions
  planMode = true
  const topPlanMode = await synthesizeExternalProfileAllowActions(ctx, {
    profile: { id: 'assistant', name: 'Assistant' } as Profile,
    conversationId: 1,
    isTopLevel: true,
  })
  assert.ok(topPlanMode.includes('core:conversations.list'))
  assert.ok(topPlanMode.includes('core:models.list'))
  assert.ok(topPlanMode.includes('builtin:notes.search'))
  assert.ok(topPlanMode.includes('builtin:plan.get'))
  assert.ok(topPlanMode.includes('builtin:steps.get'))
  assert.ok(topPlanMode.includes(`${WORKFLOW_PLUGIN_ID}.runs`))
  for (const blocked of [
    'core:conversations.delete',
    'builtin:notes.save',
    `${WORKFLOW_PLUGIN_ID}.subagent`,
    `${WORKFLOW_PLUGIN_ID}.run_graph`,
    `${SWARM_PLUGIN_ID}.dispatch_worker`,
    'builtin:plan.set_mode',
    'builtin:steps.clear',
  ]) {
    assert.equal(topPlanMode.includes(blocked), false, `Plan Mode must strip mutation ${blocked}`)
  }

  // 6. applyConversationGuards: false keeps the static allowlist invariant across Plan Mode toggles
  //    (used by warm ACP conversation slots while /api/mcp enforces conversation guards live)
  const topWarmStable = await synthesizeExternalProfileAllowActions(ctx, {
    profile: { id: 'assistant', name: 'Assistant' } as Profile,
    conversationId: 1,
    isTopLevel: true,
    applyConversationGuards: false,
  })
  assert.deepEqual(topWarmStable, topDefault)
})

test('EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID merges granted protocol actions into baseActions while enforcing denylist, public visibility, child anti-recursion, and maxActions', async () => {
  const swarmWorkerBoardActions = [
    `${SWARM_PLUGIN_ID}.board_post`,
    `${SWARM_PLUGIN_ID}.board_read`,
    `${SWARM_PLUGIN_ID}.board_status`,
    `${SWARM_PLUGIN_ID}.inspect_worker`,
  ]
  const ctx = createAllowlistTestCtx({
    extraActionsByConv: (conversationId) => {
      if (conversationId === 42) {
        return [
          ...swarmWorkerBoardActions,
          // Must all be stripped by security/visibility/active/existence gates:
          'core:asks.answer',
          'core:asks.cancel',
          'core:credentials.set',
          'core:auth.login',
          'core:nodes.issue',
          `${SWARM_PLUGIN_ID}.complete_board_members`, // visibility: 'ui'
          `${WORKTREE_PLUGIN_ID}.acquire_worktree`, // visibility: 'internal'
          'builtin:disabled-plugin.ping', // disabled plugin
          'builtin:unknown.nonexistent', // unregistered
          'malformed-no-dot',
        ]
      }
      return []
    },
  })

  // 1. Child session receives granted protocol actions via capability while keeping DEFAULT_EXCLUDED_EXTERNAL_MCP_PLUGINS
  const childWorker = await synthesizeExternalProfileAllowActions(ctx, {
    profile: { id: 'assistant', name: 'Assistant' } as Profile,
    conversationId: 42,
  })
  for (const boardAction of swarmWorkerBoardActions) {
    assert.ok(childWorker.includes(boardAction), `child worker should receive granted ${boardAction}`)
  }
  assert.ok(childWorker.includes('builtin:notes.search'))
  assert.equal(childWorker.includes(`${SWARM_PLUGIN_ID}.dispatch_worker`), false, 'non-granted swarm action stays excluded')
  assert.equal(childWorker.includes(`${WORKFLOW_PLUGIN_ID}.subagent`), false, 'child anti-recursion stays intact')
  for (const blocked of [
    'core:asks.answer',
    'core:asks.cancel',
    'core:credentials.set',
    'core:auth.login',
    'core:nodes.issue',
    `${SWARM_PLUGIN_ID}.complete_board_members`,
    `${WORKTREE_PLUGIN_ID}.acquire_worktree`,
    'builtin:disabled-plugin.ping',
    'builtin:unknown.nonexistent',
    'malformed-no-dot',
  ]) {
    assert.equal(childWorker.includes(blocked), false, `capability must never bypass denylist/visibility for ${blocked}`)
  }

  // 2. Child session with `skills: []` or `profile: undefined` still receives granted protocol actions
  const emptySkillsWorker = await synthesizeExternalProfileAllowActions(ctx, {
    profile: { id: 'bare', name: 'Bare', skills: [] } as Profile,
    conversationId: 42,
  })
  assert.deepEqual(emptySkillsWorker, swarmWorkerBoardActions)

  const noProfileWorker = await synthesizeExternalProfileAllowActions(ctx, {
    conversationId: 42,
  })
  assert.deepEqual(noProfileWorker, swarmWorkerBoardActions)

  // 3. Other conversations get none of conversation #42's granted actions
  const otherChild = await synthesizeExternalProfileAllowActions(ctx, {
    profile: { id: 'bare', name: 'Bare', skills: [] } as Profile,
    conversationId: 99,
  })
  assert.deepEqual(otherChild, [])

  // 4. maxActions ceiling is respected
  const capped = await synthesizeExternalProfileAllowActions(ctx, {
    profile: { id: 'assistant', name: 'Assistant' } as Profile,
    conversationId: 42,
    maxActions: 2,
  })
  assert.equal(capped.length, 2)
  assert.deepEqual(capped, swarmWorkerBoardActions.slice(0, 2))
})

test('T10 workflow MCP parity actions: preserves native ctx.tool, defaults human action calls to background returning runId + deliverAgentReport, and propagates 429 acp_nested_capacity_risk on sync calls', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-wf-mcp-parity-'))
  t.onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }))

  const ownershipByConv = new Map<number, 'human' | 'helmx'>([
    [1, 'human'],
    [2, 'helmx'],
  ])
  const convs = new Map([
    [1, makeConversationSummary({ id: 1, title: 'Main Human', ownedBy: 'human', cwd: dataDir })],
    [2, makeConversationSummary({ id: 2, title: 'Automated Child', ownedBy: 'helmx', parentConversationId: 1, cwd: dataDir })],
  ])
  const reports: Array<{ conversationId: number; text: string }> = []
  let resolveDeferredChild!: (value: unknown) => void
  let childSpawnMode: 'deferred' | 'capacity_429' | 'immediate' = 'deferred'
  const spawnCalls: AgentSpawnRequest[] = []

  const makeKv = () => {
    const kvStore = new Map<string, unknown>()
    return {
      get: (k: string) => kvStore.get(k),
      set: (k: string, v: unknown) => { kvStore.set(k, v) },
      delete: (k: string) => kvStore.delete(k),
      list: () => ({
        items: [...kvStore.entries()].map(([key, value]) => ({ key, value })),
        nextCursor: undefined,
      }),
      flush: async () => {},
    }
  }

  const mockHost = {
    isClosing: false,
    redact: (text: string) => text,
    listConversations: () => [...convs.values()],
    getConversation: (id: number) => {
      const c = convs.get(id)
      if (!c) throw new HelmxError('not_found', `conv ${id} not found`, 404)
      return c
    },
    getConversationOwnership: (id: number) => ownershipByConv.get(id) ?? 'human',
    createConversation: async () => convs.get(2)!,
    abortConversationGuarded: async () => ({ aborted: true }),
    emitEvent: async (_type: string, _payload: unknown) => {},
    deliverAgentReport: async (conversationId: number, text: string) => {
      reports.push({ conversationId, text })
    },
    spawnAgent: async (request: AgentSpawnRequest) => {
      spawnCalls.push(request)
      if (childSpawnMode === 'capacity_429') {
        throw new HelmxError(
          'acp_nested_capacity_risk',
          'Same-agent synchronous nested spawn would exhaust maxConcurrentSessions',
          429,
          { agentId: 'fake' },
        )
      }
      const info: AgentExecutionInfo = {
        nodeId: 'local',
        conversationId: 99,
        effectiveCwd: dataDir,
      }
      request.onResolved?.(info)
      if (childSpawnMode === 'immediate') return 'sync-ok'
      return new Promise((resolve) => {
        resolveDeferredChild = resolve
      })
    },
    invokeAction: async () => ({}),
    prepareAction: async () => {},
    execEnv: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    executionEnv: () => ({}),
    isNodeOnline: () => true,
    readSkillFile: async () => '',
    listActions: () => [],
    hasProfile: async () => true,
    isProfileRestrictedToCwd: async () => false,
    runGate: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }),
  }

  const projection = {
    sync: () => {},
    upsertRun: () => {},
    removeRun: () => {},
    beginStopping: () => {},
    isStopping: () => false,
  }

  const workflows = new WorkflowService({
    dataDir,
    kv: makeKv() as never,
    presetsKv: makeKv() as never,
    concurrency: 4,
    autoRecoverOnRestart: () => false,
    deferReconcile: true,
    redact: (text) => text,
    host: createWorkflowEngineHost({
      host: mockHost as never,
      projection: projection as never,
      deliverBackgroundReport: (run, info) => backgroundReporter.deliver(run, info),
    }),
  })
  const backgroundPolicy = createBackgroundPolicy({
    getConversationOwnership: (id) => mockHost.getConversationOwnership(id),
  })
  const backgroundReporter = createBackgroundReporter({
    getConversation: (id) => mockHost.getConversation(id),
    emitEvent: (type, payload) => mockHost.emitEvent(type, payload),
    deliverAgentReport: (cid, text) => mockHost.deliverAgentReport(cid, text),
    isConversationCancelling: (id) => workflows.isConversationCancelling(id),
    listActiveRuns: () => workflows.listActiveRuns(),
  })
  await workflows.init()
  t.onTestFinished(() => workflows.close())

  const tools = new Map<string, PluginToolSpec>()
  const actions = new Map<string, PluginActionSpec<unknown, unknown>>()
  const fakeCtx = {
    pluginId: WORKFLOW_PLUGIN_ID,
    host: mockHost,
    tool: (spec: PluginToolSpec) => { tools.set(spec.name, spec) },
    action: (spec: PluginActionSpec<unknown, unknown>) => { actions.set(spec.id, spec) },
  } as unknown as HelmxPluginContext

  const inflightSubagents = new InflightSubagentRegistry()
  registerWorkflowTools(fakeCtx, {
    workflows,
    assertCanSpawn: () => {},
    resolveBackground: (cid, explicit) => backgroundPolicy.resolveBackground(cid, explicit),
    inflightSubagents,
  })
  registerWorkflowActions(fakeCtx, {
    workflows,
    assertCanSpawn: () => {},
    resolveBackground: (cid, explicit) => backgroundPolicy.resolveBackground(cid, explicit),
    inflightSubagents,
  })

  // 1. Native tools preserved intact; actions registered with exposeToPrompt: false and no duplicate exposeAsTool
  assert.ok(tools.has(SUBAGENT_TOOL_NAME))
  assert.ok(tools.has(SUBAGENT_WORKFLOW_TOOL_NAME))
  assert.ok(tools.get(SUBAGENT_TOOL_NAME)?.presentationMetaSchema !== undefined)
  assert.ok(tools.get(SUBAGENT_WORKFLOW_TOOL_NAME)?.presentationMetaSchema !== undefined)
  const subagentAction = actions.get('subagent')
  const runGraphAction = actions.get('run_graph')
  assert.ok(subagentAction !== undefined)
  assert.ok(runGraphAction !== undefined)
  assert.equal(subagentAction.exposeToPrompt, false)
  assert.equal(runGraphAction.exposeToPrompt, false)
  assert.equal(subagentAction.visibility ?? 'public', 'public')
  assert.equal(runGraphAction.visibility ?? 'public', 'public')
  assert.equal(subagentAction.exposeAsTool, undefined)
  assert.equal(runGraphAction.exposeAsTool, undefined)

  // 2. Human top-level MCP/action call defaults to background async execution returning runId immediately
  childSpawnMode = 'deferred'
  const bgResult = (await subagentAction.handler(
    { prompt: 'Inspect module A', model: 'acp/fake/m1' },
    { conversationId: 1 },
  )) as { ok: boolean; background?: boolean; runId?: string; status?: string }
  assert.equal(bgResult.ok, true)
  assert.equal(bgResult.background, true)
  assert.ok(typeof bgResult.runId === 'string' && bgResult.runId.startsWith('wf_'))
  assert.equal(bgResult.status, 'running')
  assert.equal(reports.length, 0, 'background call returned before child settled')

  // Complete the child and confirm deliverAgentReport wakes the parent conversation
  resolveDeferredChild('child-finished-result')
  await workflows.wait(bgResult.runId!)
  assert.equal(reports.length, 1)
  assert.equal(reports[0]?.conversationId, 1)
  assert.ok(reports[0]?.text.includes(bgResult.runId!))

  // 3. Automated session (`ownedBy: 'helmx'`) runs synchronously and propagates `429 acp_nested_capacity_risk`
  childSpawnMode = 'capacity_429'
  await assert.rejects(
    async () => subagentAction.handler({ prompt: 'Nested sync ACP task', model: 'acp/fake/m1' }, { conversationId: 2 }),
    (err: unknown) =>
      err instanceof HelmxError && err.status === 429 && err.code === 'acp_nested_capacity_risk',
  )

  // 4. Automated session rejects explicit `background: true`
  await assert.rejects(
    async () =>
      subagentAction.handler(
        { prompt: 'Should reject bg', background: true },
        { conversationId: 2 },
      ),
    (err: unknown) => err instanceof HelmxError && err.status === 400 && err.code === 'background_not_allowed',
  )

  // 5. Automated session synchronous success returns result directly
  childSpawnMode = 'immediate'
  const syncResult = (await subagentAction.handler(
    { prompt: 'Quick sync check' },
    { conversationId: 2 },
  )) as { ok: boolean; result?: unknown; background?: boolean }
  assert.equal(syncResult.ok, true)
  assert.equal(syncResult.background, undefined)
  assert.equal(syncResult.result, 'sync-ok')

  // 6. run_graph rejects mismatched conversationId vs context.conversationId
  await assert.rejects(
    async () =>
      runGraphAction.handler(
        { conversationId: 2, script: 'return { answer: 42 }' },
        { conversationId: 1 },
      ),
    (err: unknown) => err instanceof HelmxError && err.status === 400 && err.code === 'validation_error',
  )

  // 7. run_graph human default runs background and settles; automated session runs synchronously
  const validScript = 'export const meta = { name: "graph-bg", description: "parity test" }\nreturn { answer: 42 }'
  const graphBg = (await runGraphAction.handler(
    { script: validScript, label: 'graph-bg' },
    { conversationId: 1 },
  )) as { ok: boolean; background?: boolean; summary?: { id: string; status: string } }
  assert.equal(graphBg.ok, true)
  assert.equal(graphBg.background, true)
  assert.ok(graphBg.summary?.id)
  await workflows.wait(graphBg.summary!.id)
  const settledGraph = workflows.getRun(graphBg.summary!.id)
  assert.equal(settledGraph.status, 'completed', `graph failed: ${settledGraph.error ?? 'unknown'}`)
  assert.deepEqual(settledGraph.result, { answer: 42 })

  const graphSync = (await runGraphAction.handler(
    { script: validScript },
    { conversationId: 2 },
  )) as { ok: boolean; background?: boolean; summary?: { status: string; result?: unknown } }
  assert.equal(graphSync.ok, true)
  assert.equal(graphSync.background, undefined)
  assert.equal(graphSync.summary?.status, 'completed')
  assert.deepEqual(graphSync.summary?.result, { answer: 42 })
})
