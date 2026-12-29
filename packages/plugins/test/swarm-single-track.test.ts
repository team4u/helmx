import './helpers/register-happy-dom.js'
/** builtin:swarm single-track standard-conversation unit + UI tests. */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { assertRejectsCode, makeConversationSummary } from '@helmx/test-kit'
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import { useTempDir } from '@helmx/test-kit/node'
import {
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, HelmxError, createExternalMcpActionToolResolver, validateOrThrow,
  type ConversationSummary, type ExternalAgentContextCapability, type McpProjectableAction, type ModelCatalog, type Profile,
} from '@helmx/protocol'
import {
  EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID, MODEL_MCP_READINESS_CAPABILITY_ID, SWARM_PLUGIN_ID,
  type ExternalMcpExtraActionsCapability, type ModelMcpReadinessCapability,
} from '../src/contracts.js'
import { synthesizeExternalProfileAllowActions } from '../src/external-mcp-allowlist.js'
import type { ToolDetailProps } from '@helmx/protocol/browser'
import { dispatchInputSchema } from '../src/swarm/action-schemas.js'
import { createGroupHandlers, createSwarmDispatchGuard } from '../src/swarm/actions-group.js'
import { createWorkerHandlers } from '../src/swarm/actions-worker.js'
import { createBoardHandlers } from '../src/swarm/actions-board.js'
import { activeSwarmGroupWorkerSection, formatWorkerWakeupEnvelope } from '../src/swarm/board-router.js'
import { evaluateSilentExit } from '../src/swarm/board-stall.js'
import { BOARD_STATE_DOC_NAME, COORDINATOR_TAG, WORKER_TAG } from '../src/swarm/contracts.js'
import { parseBoardView } from '../src/swarm/client/board-model.ts'
import { buildSwarmPanelModel } from '../src/swarm/client/model-panel.ts'
import { buildSwarmTraySummary } from '../src/swarm/client/model-tray.ts'
import { resolveSwarmToolClickTarget, resolveSwarmToolFacts } from '../src/swarm/client/model-tool-view.ts'
import {
  makeMockCollabRuntime, watchDispatch, makeGroup, makeMember, makeSwarmClientCtx, makeSwarmClientHostPort,
  mountSwarmPluginDefinition, setupSwarmClientRuntime,
} from './helpers/swarm-unit-harness.js'

interface SingleTrackHarnessOptions {
  readonly modelCatalog?: ModelCatalog
  readonly profiles?: ReadonlyArray<Profile>
  readonly onlineNodes?: ReadonlySet<string>
  readonly mcpReadinessChecks?: ReadonlyArray<ModelMcpReadinessCapability>
}

function createSingleTrackHarness(t: TestContext, dataDir: string, options: SingleTrackHarnessOptions = {}) {
  const repoDir = join(dataDir, 'repo')
  mkdirSync(repoDir, { recursive: true })
  const convs = new Map<number, Record<string, unknown>>([
    [1, { ...makeConversationSummary({ id: 1, title: 'Coordinator', profileId: 'assistant', nodeId: 'local', cwd: repoDir, model: 'openai/gpt-5', tags: [COORDINATOR_TAG] }) }],
  ])
  const acquireWorktreeCalls: Array<Record<string, unknown>> = []
  const { rawCtx, fakeCtx, runtime: groups, coordinator } = makeMockCollabRuntime(t, dataDir, {
    ...options, convs, nextConvIdStart: 2, defaultModel: 'openai/gpt-5',
    consume: (capId) => capId === MODEL_MCP_READINESS_CAPABILITY_ID ? (options.mcpReadinessChecks ?? []).map((impl, idx) => ({ pluginId: `ext:readiness-${idx}`, impl })) : [],
    host: {
      getConversationOwnership: (id: number) => (id === 1 ? 'human' : 'helmx'),
      invokeAction: async (pluginId: string, actionId: string, input: Record<string, unknown>) => {
        if (pluginId !== 'builtin:worktree' || actionId !== 'acquire_worktree') return {}
        acquireWorktreeCalls.push(input)
        const nodeId = typeof input['requestNodeId'] === 'string' ? input['requestNodeId'] : 'local'
        const wtPath = `${typeof input['requestCwd'] === 'string' ? input['requestCwd'] : repoDir}/.wt-${acquireWorktreeCalls.length}`
        return { worktreeId: `${nodeId}:${wtPath}`, path: wtPath, branch: `helmx/spawn-wt-${acquireWorktreeCalls.length}`, baseCommit: 'abc1234', nodeId }
      },
    },
  })
  const guard = createSwarmDispatchGuard()
  return {
    repoDir, convs, groups, ...watchDispatch(rawCtx), acquireWorktreeCalls,
    groupHandlers: createGroupHandlers(fakeCtx, coordinator, guard),
    workerHandlers: createWorkerHandlers(fakeCtx, coordinator, guard),
    boardHandlers: createBoardHandlers(fakeCtx, coordinator),
  }
}

test('swarm-single-track: provides EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID only for active worker conversations and integrates with allowlist synthesis', async (t) => {
  const dataDir = useTempDir(t, 'helmx-swarm-st-cap-')
  const convs = new Map<number, ConversationSummary>([
    [10, makeConversationSummary({ id: 10, title: 'Coord', tags: [COORDINATOR_TAG] })],
    [11, makeConversationSummary({ id: 11, title: 'Active Worker', tags: [WORKER_TAG] })],
    [12, makeConversationSummary({ id: 12, title: 'Archived Worker', tags: ['swarm-worker-archived'] })],
    [99, makeConversationSummary({ id: 99, title: 'Unrelated' })],
  ])
  const { fakePluginCtx, provided, service } = mountSwarmPluginDefinition(dataDir, {
    convs,
    group: makeGroup({
      id: 'grp_cap_test', title: 'Capability Squad', coordinatorConversationId: 10,
      members: [
        makeMember({ name: 'worker-a', conversationId: 11, isolation: 'inherit', cwd: dataDir, worktreeId: undefined }),
        makeMember({ name: 'worker-old', conversationId: 12, access: 'readonly', isolation: 'inherit', cwd: dataDir, worktreeId: undefined, lifecycle: 'archived', archivedAt: 2000 }),
      ],
    }),
    actions: ['board_read', 'board_post', 'board_status', 'inspect_worker'].map((id) => ({ pluginId: SWARM_PLUGIN_ID, id, visibility: 'public' as const, idempotent: id !== 'board_post' })),
  })
  const cap = provided.get(EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID) as ExternalMcpExtraActionsCapability
  assert.ok(cap !== undefined)
  assert.deepEqual(cap.resolveExtraActions({ conversationId: 11 }), [])

  await service.start()
  try {
    assert.deepEqual(cap.resolveExtraActions({ conversationId: 11 }), ['builtin:swarm.board_read', 'builtin:swarm.board_post', 'builtin:swarm.board_status', 'builtin:swarm.inspect_worker'])
    for (const cid of [10, 12, 99]) assert.deepEqual(cap.resolveExtraActions({ conversationId: cid }), [])
    assert.deepEqual(
      await synthesizeExternalProfileAllowActions(fakePluginCtx, { profile: { id: 'minimal', name: 'Minimal', skills: [] } as Profile, conversationId: 11, baseActions: [] }),
      ['builtin:swarm.board_post', 'builtin:swarm.board_read', 'builtin:swarm.board_status', 'builtin:swarm.inspect_worker'],
    )
  } finally {
    await service.stop()
  }
  assert.deepEqual(cap.resolveExtraActions({ conversationId: 11 }), [])
})

test('swarm-single-track: pre-checks MODEL_MCP_READINESS_CAPABILITY_ID upfront on dispatch_worker & switch_worker_model (including tier/* & restart: true)', async (t) => {
  const dataDir = useTempDir(t, 'helmx-swarm-st-ready-')
  const readinessCalls: Array<{ modelRef: string; nodeId: string }> = []
  const readinessProvider: ModelMcpReadinessCapability = {
    assertConversationMcpReady(input) {
      readinessCalls.push(input)
      if (input.modelRef === 'ext/no-mcp/default') throw new HelmxError('runtime_mcp_unsupported', 'Runtime does not support HTTP MCP', 409)
      if (input.modelRef === 'ext/remote-agent/v1' && input.nodeId !== 'local') throw new HelmxError('remote_hub_url_missing', 'Remote MCP requires hubUrl', 409)
    },
  }
  const h = createSingleTrackHarness(t, dataDir, {
    modelCatalog: {
      defaultModel: 'openai/gpt-5',
      models: [
        { provider: 'openai', modelId: 'gpt-5', available: true },
        { provider: 'ext', modelId: 'no-mcp/default', available: true },
        { provider: 'ext', modelId: 'remote-agent/v1', available: true, defaultNodeId: 'remote-1', defaultCwd: '/srv/remote-repo' },
        { provider: 'ext', modelId: 'ready-agent/v2', available: true },
      ],
      thinkingLevels: {},
      modelTiers: [
        { id: 'broken-mcp', model: 'ext/no-mcp/default', thinkingLevel: 'high', available: true },
        { id: 'remote-tier', model: 'ext/remote-agent/v1', thinkingLevel: 'medium', available: true, defaultNodeId: 'remote-1', defaultCwd: '/srv/remote-repo' },
        { id: 'ready-tier', model: 'ext/ready-agent/v2', thinkingLevel: 'high', available: true },
      ],
    },
    onlineNodes: new Set(['local', 'remote-1']),
    mcpReadinessChecks: [readinessProvider],
  })
  const { groupId } = await h.groupHandlers.createGroup({ title: 'Readiness Squad' }, 1)

  await assertRejectsCode(() => h.workerHandlers.dispatchWorker({ groupId, name: 'bad-tier', prompt: 'Do work', model: 'tier/broken-mcp', isolation: 'worktree' }, 1), 'runtime_mcp_unsupported', 409)
  assert.deepEqual(readinessCalls.at(-1), { modelRef: 'ext/no-mcp/default', nodeId: 'local' })
  await assertRejectsCode(() => h.workerHandlers.dispatchWorker({ groupId, name: 'remote-blocked', prompt: 'Do remote', model: 'tier/remote-tier' }, 1), 'remote_hub_url_missing', 409)
  assert.deepEqual(readinessCalls.at(-1), { modelRef: 'ext/remote-agent/v1', nodeId: 'remote-1' })
  assert.deepEqual([h.createCalls.length, h.acquireWorktreeCalls.length], [0, 0])

  const ready = await h.workerHandlers.dispatchWorker({ groupId, name: 'coder', prompt: 'Build feature', model: 'tier/ready-tier' }, 1)
  const coderConv = h.convs.get(ready.workerConversationId)!
  assert.deepEqual([h.createCalls[0]?.[0]['model'], coderConv.model, coderConv.thinkingLevel, readinessCalls.at(-1)], ['tier/ready-tier', 'ext/ready-agent/v2', 'high', { modelRef: 'ext/ready-agent/v2', nodeId: 'local' }])

  h.convs.set(ready.workerConversationId, { ...coderConv, status: 'working' })
  await assertRejectsCode(() => h.workerHandlers.switchWorkerModel({ groupId, name: 'coder', model: 'tier/broken-mcp', restart: true }, 1), 'runtime_mcp_unsupported', 409)
  assert.deepEqual([h.abortCalls.length, h.convs.get(ready.workerConversationId)?.status], [0, 'working'])

  assert.deepEqual(await h.workerHandlers.switchWorkerModel({ groupId, name: 'coder', model: 'openai/gpt-5', effort: 'medium' }, 1), {
    workerConversationId: ready.workerConversationId, name: 'coder', model: 'openai/gpt-5', effort: 'medium', appliedMode: 'live',
  })
  const forked = await h.workerHandlers.dispatchWorker({ groupId, name: 'reviewer', prompt: 'Review', forkFrom: 'coder', model: 'tier/ready-tier', access: 'readonly' }, 1)
  assert.deepEqual([h.forkCalls[0]?.[0], h.convs.get(forked.workerConversationId)?.model, h.convs.get(forked.workerConversationId)?.thinkingLevel], [ready.workerConversationId, 'ext/ready-agent/v2', 'high'])
})

test('swarm-single-track: applies generic ModelCatalogEntry.{defaultNodeId, defaultCwd} before acquire_worktree & createConversation with same-node cwd guard', async (t) => {
  const dataDir = useTempDir(t, 'helmx-swarm-st-target-')
  const h = createSingleTrackHarness(t, dataDir, {
    modelCatalog: {
      models: [
        { provider: 'ext', modelId: 'remote-coder/default', available: true, defaultNodeId: 'remote-1', defaultCwd: '/srv/remote-repo' },
        { provider: 'ext', modelId: 'local-coder/default', available: true, defaultCwd: '/outside/forbidden' },
      ],
      thinkingLevels: {},
    },
    onlineNodes: new Set(['local', 'remote-1']),
    profiles: [{ id: 'restricted', name: 'Restricted', restrictToCwd: true } as Profile],
  })
  const { groupId } = await h.groupHandlers.createGroup({ title: 'Target Defaults Squad' }, 1)

  const wtWorker = await h.workerHandlers.dispatchWorker({ groupId, name: 'remote-wt', prompt: 'Edit', model: 'ext/remote-coder/default', isolation: 'worktree' }, 1)
  assert.deepEqual(
    [h.resolveCalls[0]?.[0].requestNodeId, h.resolveCalls[0]?.[0].requestCwd, h.acquireWorktreeCalls[0]?.['requestNodeId'], h.acquireWorktreeCalls[0]?.['requestCwd'], h.convs.get(wtWorker.workerConversationId)?.nodeId, h.convs.get(wtWorker.workerConversationId)?.cwd],
    ['remote-1', '/srv/remote-repo', 'remote-1', '/srv/remote-repo', 'remote-1', '/srv/remote-repo/.wt-1'],
  )
  const localOverride = await h.workerHandlers.dispatchWorker({ groupId, name: 'local-override', prompt: 'Local', model: 'ext/remote-coder/default', nodeId: 'local' }, 1)
  assert.deepEqual([h.resolveCalls[1]?.[0].requestNodeId, h.resolveCalls[1]?.[0].requestCwd, h.convs.get(localOverride.workerConversationId)?.cwd], ['local', undefined, h.repoDir])

  const customCwd = await h.workerHandlers.dispatchWorker({ groupId, name: 'custom-cwd', prompt: 'Custom', model: 'ext/remote-coder/default', cwd: '/srv/custom-repo' }, 1)
  assert.deepEqual([h.resolveCalls[2]?.[0].requestCwd, h.convs.get(customCwd.workerConversationId)?.cwd], ['/srv/custom-repo', '/srv/custom-repo'])
  await assertRejectsCode(() => h.workerHandlers.dispatchWorker({ groupId, name: 'restricted-escape', prompt: 'Fail', profileId: 'restricted', model: 'ext/local-coder/default' }, 1), 'path_outside_workspace', 403)
})

test('swarm-single-track: rejects legacy agentType, authorizes scoped MCP tokens by conversationId, and includes generic MCP helmx_action fallback note', async (t) => {
  const dataDir = useTempDir(t, 'helmx-swarm-st-auth-')
  assert.throws(() => validateOrThrow(dispatchInputSchema, { name: 'legacy', prompt: 'hi', agentType: 'acp:codex' }, 'dispatchInputSchema'), (err: unknown) => err instanceof HelmxError && err.status === 400)

  const h = createSingleTrackHarness(t, dataDir)
  const { groupId } = await h.groupHandlers.createGroup({ title: 'Auth Squad' }, 1)
  const worker = await h.workerHandlers.dispatchWorker({ groupId, name: 'builder', prompt: 'Build module' }, 1)
  const mcpPrincipal = `plugin:builtin:runtime:conv:${worker.workerConversationId}`

  const posted = await h.boardHandlers.boardPost({ groupId, to: ['coordinator'], kind: 'done', body: 'Completed via MCP' }, worker.workerConversationId, undefined, undefined, mcpPrincipal)
  assert.equal(posted.post.from, 'builder')
  assert.ok((await h.boardHandlers.boardRead({ groupId }, worker.workerConversationId, mcpPrincipal)).posts.some((p) => p.seq === posted.post.seq))
  assert.equal((await h.workerHandlers.inspectWorker({ groupId, name: 'builder' }, worker.workerConversationId, mcpPrincipal)).conversationId, worker.workerConversationId)
  await assertRejectsCode(() => h.workerHandlers.archiveWorker({ groupId, name: 'builder' }, worker.workerConversationId, undefined, mcpPrincipal), 'conversation_scope_violation', 403)

  assert.equal((await h.groupHandlers.updateGroup({ groupId, title: 'Updated via MCP' }, 1, 'plugin:builtin:runtime:conv:1')).group.title, 'Updated via MCP')
  await assertRejectsCode(() => h.boardHandlers.boardPost({ groupId, to: ['builder'], kind: 'brief', body: 'spoof' }, undefined, undefined, undefined, 'plugin:other:unbound'), 'conversation_scope_violation', 403)
  await assertRejectsCode(() => h.groupHandlers.createGroup({ title: 'Spoof' }, undefined, undefined, 'plugin:other:unbound'), 'conversation_scope_violation', 403)

  const group = h.groups.getGroup(groupId)!
  const member = group.members[0]!
  const workerSec = activeSwarmGroupWorkerSection(groupId, 'builder', 'readwrite', 'inherit')
  const wakeupXml = formatWorkerWakeupEnvelope({ group, member, posts: Array.from(h.groups.scanPosts(groupId)), fromSeq: 1, toSeq: 1 })
  const nudge = evaluateSilentExit(group, { ...member, lastPostSeq: undefined, lastWakeTaskSeq: 1, pendingWakeupSeq: 1, readCursorSeq: 1 }, 'Forgot to post')
  assert.equal(nudge.kind, 'nudge')
  assert.equal(wakeupXml.includes('<active_swarm_group'), false)
  for (const text of [workerSec, wakeupXml, nudge.kind === 'nudge' ? nudge.prompt : '']) {
    for (const req of ['swarm_board_post', 'helmx_action', 'builtin:swarm.board_post']) assert.ok(text.includes(req))
    assert.equal(/acp/i.test(text), false)
  }
})

test('swarm-single-track: UI models and rendered SwarmWorkbenchPanel / SwarmActiveTray / SwarmToolDetail always open standard conversations with zero ACP capsules', async (t) => {
  ensureHappyDom()
  const cacheDir = useTempDir(t, 'helmx-swarm-st-ui-')
  t.onTestFinished(() => resetHappyDom())

  assert.equal(parseBoardView({
    group: { id: 'grp_old', title: 'Old', coordinatorConversationId: 1, status: 'active', activeWorkerCount: 1, headSeq: 0, createdAt: 1000, updatedAt: 1000 },
    headline: { kind: 'normal', tone: 'info', text: 'Working' },
    members: [{ name: 'legacy', driver: 'external', agentType: 'acp:codex', executionId: 'ext_1', profileId: 'assistant', access: 'readwrite', isolation: 'inherit', nodeId: 'local', cwd: '/tmp', lifecycle: 'active', liveState: 'working', readCursorSeq: 0, pendingWakeupSeq: 0, createdAt: 1000 }],
    activeWorkingMembers: ['legacy'],
  }), undefined)

  const validBoard = {
    group: { id: 'grp_st', title: 'Single Track Squad', coordinatorConversationId: 10, status: 'active' as const, activeWorkerCount: 1, headSeq: 1, createdAt: 1000, updatedAt: 1000 },
    headline: { kind: 'normal' as const, tone: 'info' as const, text: 'Active: @coder' },
    members: [{ name: 'coder', conversationId: 42, profileId: 'assistant', access: 'readwrite' as const, isolation: 'inherit' as const, nodeId: 'local', cwd: '/repo', model: 'acp/codex/gpt-5', thinkingLevel: 'high', lifecycle: 'active' as const, liveState: 'working' as const, doing: 'Editing file', readCursorSeq: 1, pendingWakeupSeq: 1, createdAt: 1000 }],
    activeWorkingMembers: ['coder'],
  }
  const posts = [{ seq: 1, groupId: 'grp_st', from: 'coordinator', to: ['coder'], resolvedTargets: ['coder'], wake: true, kind: 'brief' as const, refs: [], body: 'Implement feature', createdAt: 1000 }]
  const parsed = parseBoardView(validBoard)!
  const convs = [
    makeConversationSummary({ id: 10, title: 'Coord', tags: [COORDINATOR_TAG] }),
    makeConversationSummary({ id: 42, title: 'Coder', tags: [WORKER_TAG], model: 'acp/codex/gpt-5', status: 'working', doing: 'Editing file' }),
  ]
  assert.deepEqual([buildSwarmPanelModel(parsed, convs).rows[0]?.conversationId, buildSwarmTraySummary(parsed, convs).items[0]?.conversationId], [42, 42])
  assert.deepEqual(resolveSwarmToolClickTarget(resolveSwarmToolFacts('swarm_dispatch_worker', { name: 'coder', prompt: 'Implement', model: 'acp/codex/gpt-5' }, { groupId: 'grp_st', memberName: 'coder', workerConversationId: 42, seq: 1 })), { kind: 'member', conversationId: 42 })

  const { React, ReactDOMClient, HelmxPluginClient, modules } = await setupSwarmClientRuntime(cacheDir, ['workbench.tsx', 'conversation.tsx'])
  const { SwarmWorkbenchPanel } = modules['workbench.tsx'] as { SwarmWorkbenchPanel: React.ComponentType<{ conversation?: ConversationSummary }> }
  const { SwarmActiveTray, SwarmToolDetail } = modules['conversation.tsx'] as { SwarmActiveTray: React.ComponentType<{ conversation?: ConversationSummary }>; SwarmToolDetail: React.ComponentType<ToolDetailProps> }

  const hostPort = makeSwarmClientHostPort({
    convs,
    indexDoc: { workers: [{ conversationId: 42, coordinatorConversationId: 10, profileId: 'assistant', groupId: 'grp_st', name: 'coder', createdAt: 1000 }], groups: [validBoard.group] },
    sessionDocs: new Map([[`${SWARM_PLUGIN_ID}/${BOARD_STATE_DOC_NAME}/10`, validBoard]]),
  })
  const previews: number[] = []
  const splits: number[] = []
  const openedWorkbenches: Array<{ panelId: string; params?: Record<string, unknown> }> = []
  const clientCtx = makeSwarmClientCtx({
    conversationId: 10, theme: 'light',
    callAction: async (actionId) => (actionId === 'board_read' ? { groupId: 'grp_st', headSeq: 1, posts } : {}),
    openConversationInSplit: (id) => { splits.push(id) },
    openWorkbench: (panelId, params) => { if (panelId !== undefined) openedWorkbenches.push({ panelId, ...(params ? { params } : {}) }) },
  })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  await React.act(async () => {
    root.render(React.createElement(
      HelmxPluginClient.PluginClientHostContext.Provider, { value: hostPort },
      React.createElement(HelmxPluginClient.PluginClientContext.Provider, { value: clientCtx },
        React.createElement(HelmxPluginClient.ConversationPreviewContext.Provider, { value: { open: id => { previews.push(id) } } },
          React.createElement(SwarmWorkbenchPanel, { conversation: convs[0]! }),
          React.createElement(SwarmActiveTray, { conversation: convs[0]! }),
          React.createElement('div', { 'data-testid': 'tool-detail-wrap' }, React.createElement(SwarmToolDetail, {
            callId: 'call-1', toolName: 'swarm_dispatch_worker', status: 'done', conversationId: 10, onClose: () => {},
            input: { name: 'coder', prompt: 'Implement feature', model: 'acp/codex/gpt-5' },
            presentationMeta: { groupId: 'grp_st', memberName: 'coder', workerConversationId: 42, seq: 1 },
          })),
        )),
    ))
  })

  assert.ok((host.querySelector('.sw-panel')?.textContent ?? '').includes('#42'))
  assert.ok(host.querySelector('.sw-panel .helmx-badge-accent') === null)
  const clickBtn = async (selector: string) => {
    const btn = host.querySelector<HTMLButtonElement>(selector)
    assert.ok(btn !== null, `missing button ${selector}`)
    await React.act(async () => { btn.click() })
  }
  await clickBtn('.sw-panel-member-item button[aria-label*="Preview @coder"]')
  assert.ok(host.querySelector('[data-testid="tool-detail-wrap"] .helmx-badge-accent') === null)
  await clickBtn('[data-testid="tool-detail-wrap"] .helmx-tool-detail-section-actions button')
  await clickBtn('.sw-tray-bar button[aria-expanded]')
  await clickBtn('.sw-tray-row button[aria-label*="Preview @coder"], button.sw-tray-row[aria-label*="Preview @coder"]')
  assert.deepEqual([previews, splits, openedWorkbenches.length], [[42, 42, 42], [], 0])
  await React.act(async () => { root.unmount() })
})

test('Swarm tool details replay business facts and close before navigating to recorded targets', async (t) => {
  ensureHappyDom()
  t.onTestFinished(() => resetHappyDom())
  const cacheDir = useTempDir(t, 'helmx-swarm-tool-detail-')
  const { React, ReactDOMClient, HelmxPluginClient, modules } = await setupSwarmClientRuntime(cacheDir, ['conversation.tsx'])
  const { SwarmToolDetail } = modules['conversation.tsx'] as { SwarmToolDetail: React.ComponentType<ToolDetailProps> }
  const navigation: unknown[] = []
  const clientCtx = makeSwarmClientCtx({
    openConversationInSplit: () => assert.fail('member details should preview the conversation'),
    openWorkbench: (id, params) => { navigation.push([id, params]) },
    callAction: async () => { assert.fail('historical details must not fetch the current board') },
  })
  const hostPort = makeSwarmClientHostPort({
    convs: [], sessionDocs: new Map(),
    renderWorktree: (id, onNavigate) => React.createElement('button', { onClick: () => { onNavigate(); navigation.push(id) } }, 'Inspect changes'),
    indexDoc: {
      workers: [{ conversationId: 99, coordinatorConversationId: 10, groupId: 'grp_new', name: 'coder', profileId: 'assistant', createdAt: 1000 }],
      groups: [{ id: 'grp_new', title: 'Current board', coordinatorConversationId: 10, status: 'active', headSeq: 99 }],
    },
  })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  const render = async (toolName: string, input: unknown, presentationMeta?: Record<string, unknown>, status: ToolDetailProps['status'] = 'done') => {
    await React.act(async () => root.render(React.createElement(HelmxPluginClient.PluginClientHostContext.Provider, { value: hostPort },
      React.createElement(HelmxPluginClient.PluginClientContext.Provider, { value: clientCtx },
        React.createElement(HelmxPluginClient.ConversationPreviewContext.Provider, { value: { open: id => { navigation.push(id) } } },
          React.createElement(SwarmToolDetail, {
            callId: 'call-detail', toolName, input, presentationMeta, conversationId: 10, status,
            result: '{"groupId":"foreign","workerConversationId":99,"body":"raw-only"}', onClose: () => { navigation.push('close') },
          }))),
    )))
    assert.ok(!host.textContent?.includes('raw-only'))
    return host.textContent ?? ''
  }
  const brief = `Run checks\n${'x'.repeat(110)}\nCheck <literal> text`
  const dispatch = await render('swarm_dispatch_worker', { name: 'coder', prompt: brief, model: 'faux/faux-1', isolation: 'worktree' }, {
    groupId: 'grp_old', workerConversationId: 42, memberName: 'coder', seq: 1, wake: false, worktreeId: 'code:/repo/worker',
  })
  for (const fact of [brief, '@coder #42', 'faux/faux-1', 'code:/repo/worker', 'Standby']) assert.ok(dispatch.includes(fact), fact)
  await React.act(async () => host.querySelector('button')!.click())
  assert.deepEqual(navigation, ['close', 42])

  const original = 'Handoff ready\nSee <literal> text'
  const post = await render('swarm_board_post', { to: ['all'], body: original }, {
    groupId: 'grp_old', seq: 2, postKind: 'handoff', postFrom: 'coordinator', postAudience: ['coder', 'reviewer'], wake: false,
  })
  for (const fact of [original, 'all', '@coder, @reviewer', 'Handoff']) assert.ok(post.includes(fact), fact)

  const read = await render('swarm_board_read', {}, {
    groupId: 'grp_old', seq: 7, postCount: 3, boardPosts: [
      { seq: 2, kind: 'handoff', from: 'coordinator', to: ['coder'], audienceCount: 1, body: original, bodyTruncated: false },
      { seq: 4, kind: 'review', from: 'coder', to: ['coordinator'], audienceCount: 1, body: 'Review excerpt…', bodyTruncated: true },
    ],
  })
  for (const fact of ['#2', '#4', original, 'Review excerpt…', 'Showing 2 of 3', 'Message excerpt']) assert.ok(read.includes(fact), fact)
  await React.act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Open message #4 on the board"]')!.click())
  assert.deepEqual(navigation, ['close', 42, 'close', ['groups', { groupId: 'grp_old', postSeq: '4' }]])

  for (const [toolName, input, meta, expected] of [
    ['swarm_create_group', { objective: 'Shared goal' }, { groupId: 'grp_old', groupTitle: 'Old board' }, 'Shared goal'],
    ['swarm_board_status', {}, { groupId: 'grp_old', groupStatus: 'closed', headline: 'Old status snapshot' }, 'Old status snapshot'],
    ['swarm_abort_worker', {}, { memberName: 'coder', aborted: true, settled: false }, 'worker still settling'],
    ['swarm_switch_worker_model', { model: 'tier/coder' }, { memberName: 'coder', model: 'faux/faux-2', appliedMode: 'live' }, 'faux/faux-2'],
    ['swarm_inspect_worker', {}, { memberName: 'coder', doing: 'Was writing tests' }, 'Was writing tests'],
    ['swarm_archive_worker', {}, { memberName: 'coder', archived: true }, 'Archived'],
    ['swarm_close_group', { summary: 'Delivered first draft' }, { groupId: 'grp_old', closed: true, retainedCount: 1 }, 'Delivered first draft'],
  ] as const) assert.ok((await render(toolName, input, { ...meta })).includes(expected), toolName)

  await render('swarm_close_group', {}, { groupId: 'grp_old', retainedCount: 1, retainedWorktrees: [{ worktreeId: 'code:/repo/worker' }] })
  await React.act(async () => host.querySelector<HTMLButtonElement>('[data-helmx-slot="builtin:swarm/worktree-actions"] button')!.click())
  assert.deepEqual(navigation.slice(-2), ['close', 'code:/repo/worker'])

  const fragment = await render('swarm_board_read', {}, { groupId: 'grp_old', chunkSeq: 4, postCount: 0, nextOffset: 32768 })
  assert.ok(fragment.includes('32768') && !fragment.includes('No messages returned'))
  await render('swarm_dispatch_worker', { name: 'coder', prompt: brief })
  assert.ok(!host.textContent?.includes('Preview member conversation'), 'old records without a member ID must not link to the current member')
  const error = await render('swarm_board_read', {}, { groupId: 'grp_old', boardPosts: [] }, 'error')
  assert.equal(error, '')
  await React.act(async () => root.unmount())
})

test('HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID: swarm provides worker session_open and coordinator turn_constraint with MCP projection and zero load_skill/run_action', async (t) => {
  const dataDir = useTempDir(t, 'helmx-swarm-ext-ctx-')
  const convs = new Map<number, ConversationSummary>([
    [10, makeConversationSummary({ id: 10, title: 'Coord', tags: [COORDINATOR_TAG] })],
    [11, makeConversationSummary({ id: 11, title: 'Active Worker', tags: [WORKER_TAG] })],
    [12, makeConversationSummary({ id: 12, title: 'Readonly Forked Worker', tags: [WORKER_TAG] })],
    [13, makeConversationSummary({ id: 13, title: 'Archived Worker', tags: ['swarm-worker-archived'] })],
    [99, makeConversationSummary({ id: 99, title: 'Unrelated' })],
  ])
  const groupId = 'grp_ext_ctx'
  const { provided, service } = mountSwarmPluginDefinition(dataDir, {
    convs, config: { maxWorkersPerGroup: 6 },
    group: makeGroup({
      id: groupId, title: 'External Context Squad', coordinatorConversationId: 10,
      members: [
        makeMember({ name: 'author', conversationId: 11, cwd: dataDir, worktreeId: undefined }),
        makeMember({ name: 'verifier', conversationId: 12, access: 'readonly', isolation: 'inherit', forked: true, cwd: dataDir, worktreeId: undefined }),
        makeMember({ name: 'retired', conversationId: 13, access: 'readonly', isolation: 'inherit', cwd: dataDir, worktreeId: undefined, lifecycle: 'archived', archivedAt: 2000 }),
      ],
    }),
  })
  const cap = provided.get(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID) as ExternalAgentContextCapability
  const forbiddenNative = ['load_skill', 'run_action', 'update_memory', 'ask_user', 'plan_save', 'plan_propose', '<available_actions>']
  const directActions: McpProjectableAction[] = [
    ...['dispatch_worker', 'board_post', 'board_read', 'board_status', 'inspect_worker', 'archive_worker', 'close_group'].map((id) => ({ pluginId: SWARM_PLUGIN_ID, id, exposeAsTool: true, toolName: `swarm_${id}` })),
    { pluginId: 'core:skills', id: 'read', exposeAsTool: false },
  ]
  const directMcp = createExternalMcpActionToolResolver(directActions, true)
  const metaMcp = createExternalMcpActionToolResolver([
    ...['board_post', 'dispatch_worker', 'close_group'].map((id) => ({ pluginId: SWARM_PLUGIN_ID, id, exposeAsTool: false })),
    ...Array.from({ length: 12 }, (_, i) => ({ pluginId: 'builtin:extra', id: `act_${i}`, exposeAsTool: false })),
  ], true)
  const disconnectedMcp = createExternalMcpActionToolResolver(directActions, false)
  const buildFor = (cid: number, mcp = directMcp, readOnly = false) =>
    cap.buildContext({ conversation: convs.get(cid)!, nodeId: 'local', cwd: dataDir, isTopLevel: cid === 10 || cid === 99, readOnly, mcp })

  assert.deepEqual(await buildFor(10), [])
  assert.deepEqual(await buildFor(11), [])
  await service.start()
  try {
    for (const c of [
      { cid: 11, mcp: directMcp, scope: 'session_open', include: [`<active_swarm_group id="${groupId}" role="worker" name="author"`, '`swarm_board_post`'] },
      { cid: 12, mcp: metaMcp, readOnly: true, scope: 'session_open', include: ['helmx_action({ actionId: "builtin:swarm.board_post", ... })', 'readonly', 'Context boundary:'] },
      { cid: 11, mcp: disconnectedMcp, scope: 'session_open', include: [], exclude: ['helmx_action', 'swarm_board_post'] },
      { cid: 10, mcp: directMcp, scope: 'turn_constraint', include: [`<active_swarm_group id="${groupId}" role="coordinator" maxWorkers="6">`, '`swarm_dispatch_worker`', '`swarm_close_group`', '`core_skills_read`'], maxBytes: 2048 },
      { cid: 10, mcp: metaMcp, scope: 'turn_constraint', include: ['helmx_action({ actionId: "builtin:swarm.dispatch_worker", ... })', 'helmx_action({ actionId: "builtin:swarm.close_group", ... })'] },
    ]) {
      const blocks = await buildFor(c.cid, c.mcp, c.readOnly)
      assert.deepEqual([blocks.length, blocks[0]!.scope, blocks[0]!.priority], [1, c.scope, 80])
      if (c.cid === 10) {
        assert.match(blocks[0]!.text, /Independent assignments/)
        assert.match(blocks[0]!.text, /your own managed worktree/)
        assert.match(blocks[0]!.text, /Avoid editing the same files concurrently/)
      }
      for (const s of c.include) assert.ok(blocks[0]!.text.includes(s), `missing ${s}`)
      for (const s of c.exclude ?? []) assert.equal(blocks[0]!.text.includes(s), false, `unexpected ${s}`)
      if (c.maxBytes !== undefined) assert.ok(Buffer.byteLength(blocks[0]!.text, 'utf8') < c.maxBytes)
      for (const tok of forbiddenNative) assert.equal(blocks[0]!.text.includes(tok), false, `must not leak ${tok}`)
    }
    for (const cid of [13, 99]) assert.deepEqual(await buildFor(cid), [])
  } finally {
    await service.stop()
  }
  assert.deepEqual(await buildFor(10), [])
})
