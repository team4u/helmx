import './helpers/register-happy-dom.js'
/**
 * builtin:swarm single-track standard-conversation unit + UI tests:
 * 1. Provides EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID for active swarm workers (and [] otherwise);
 * 2. Pre-checks MODEL_MCP_READINESS_CAPABILITY_ID before worker creation/fork/worktree & model switch;
 * 3. Applies generic ModelCatalogEntry.{defaultNodeId, defaultCwd} (incl. tier/* deref + same-node guard) before acquire_worktree & createConversation;
 * 4. Preserves tier thinkingLevel, supports cross-model forkFrom / hot-switch, rejects legacy agentType, authenticates scoped MCP tokens by host-verified conversationId;
 * 5. Keeps swarm_board_post primary with MCP helmx_action fallback note and zero ACP hardcoding;
 * 6. Renders SwarmWorkbenchPanel, SwarmActiveTray, and SwarmToolView with standard conversation navigation and zero ACP/external capsules or drawers.
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'vitest'
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import { makeConversationSummary, useTempDir } from './helpers/plugin-test-env.js'
import { makeFakeSwarmCtx } from './helpers/swarm-unit-harness.js'
import { CLIENT_SHARED_GLOBALS, compilePluginClientModule } from '@helmx/plugin-build'
import {
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  HelmxError,
  createExternalMcpActionToolResolver,
  validateOrThrow,
  type ConversationSummary,
  type ExternalAgentContextCapability,
  type HelmxPluginContext,
  type McpProjectableAction,
  type ModelCatalog,
  type PluginClientContext as PluginClientContextType,
  type Profile,
} from '@helmx/protocol'
import type { PluginClientHostPort, PluginSessionDocKey } from '@helmx/plugin-client'
import {
  EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID,
  MODEL_MCP_READINESS_CAPABILITY_ID,
  SWARM_PLUGIN_ID,
  type ExternalMcpExtraActionsCapability,
  type ModelMcpReadinessCapability,
} from '../src/contracts.js'
import { synthesizeExternalProfileAllowActions } from '../src/external-mcp-allowlist.js'
import { createSwarmPlugin } from '../src/swarm.js'
import { dispatchInputSchema } from '../src/swarm/action-schemas.js'
import { createGroupHandlers, createSwarmDispatchGuard } from '../src/swarm/actions-group.js'
import { createWorkerHandlers } from '../src/swarm/actions-worker.js'
import { createBoardHandlers } from '../src/swarm/actions-board.js'
import { activeSwarmGroupWorkerSection, formatWorkerWakeupEnvelope } from '../src/swarm/board-router.js'
import { evaluateSilentExit } from '../src/swarm/board-stall.js'
import {
  BOARD_BADGES_DOC_NAME,
  BOARD_VIEW_DOC_NAME,
  COORDINATOR_TAG,
  INDEX_DOC_NAME,
  WORKER_TAG,
  nativeRuntimeKey,
  resolveSwarmConfig,
  type CollabGroupRecord,
  type GroupMemberState,
  type SwarmCoordinator,
} from '../src/swarm/contracts.js'
import { createCollabGroupRuntime } from '../src/swarm/group-store.js'
import { parseBoardView } from '../src/swarm/client/board-model.ts'
import { buildSwarmPanelModel } from '../src/swarm/client/model-panel.ts'
import { buildSwarmTraySummary } from '../src/swarm/client/model-tray.ts'
import { resolveSwarmToolClickTarget, resolveSwarmToolFacts } from '../src/swarm/client/model-tool-view.ts'

interface SingleTrackHarnessOptions {
  readonly modelCatalog?: ModelCatalog
  readonly profiles?: ReadonlyArray<Profile>
  readonly onlineNodes?: ReadonlySet<string>
  readonly mcpReadinessChecks?: ReadonlyArray<ModelMcpReadinessCapability>
  readonly coordNodeId?: string
  readonly coordCwd?: string
  readonly coordProfileId?: string
}

function createSingleTrackHarness(dataDir: string, options: SingleTrackHarnessOptions = {}) {
  const repoDir = join(dataDir, 'repo')
  mkdirSync(repoDir, { recursive: true })

  let nextConvId = 2
  const convs = new Map<number, ConversationSummary>([
    [
      1,
      makeConversationSummary({
        id: 1,
        title: 'Coordinator',
        profileId: options.coordProfileId ?? 'assistant',
        nodeId: options.coordNodeId ?? 'local',
        cwd: options.coordCwd ?? repoDir,
        model: 'openai/gpt-5',
        tags: [COORDINATOR_TAG],
        status: 'idle',
        stateChangeSeq: 1,
        completionSeq: 0,
      }),
    ],
  ])
  const profiles = new Map<string, Profile>([
    ['assistant', { id: 'assistant', name: 'Assistant', model: undefined, nodeId: undefined, cwd: undefined } as Profile],
  ])
  for (const p of options.profiles ?? []) profiles.set(p.id, p)

  const resolveSpawnCalls: Array<{
    parentConversationId: number
    profileId: string
    requestNodeId?: string
    requestCwd?: string
    fork?: boolean
  }> = []
  const createConvCalls: Array<Record<string, unknown>> = []
  const forkConvCalls: Array<{ sourceId: number; init: Record<string, unknown> }> = []
  const updateConvCalls: Array<{ id: number; patch: Record<string, unknown> }> = []
  const abortCalls: Array<{ id: number; opts?: Record<string, unknown> }> = []
  const acquireWorktreeCalls: Array<Record<string, unknown>> = []
  const submittedInputs: Array<{ id: number; text: string }> = []

  const onlineNodes = options.onlineNodes ?? new Set(['local'])
  let indexDoc: unknown = { workers: [], groups: [] }
  let badgesDoc: unknown = { byConversation: {} }
  const boardViewDocs = new Map<number, unknown>()

  const docs = {
    index: { get: () => indexDoc, set: (v: unknown) => { indexDoc = v } },
    boardBadges: { get: () => badgesDoc, set: (v: unknown) => { badgesDoc = v } },
    boardView: {
      get: (id: number) => boardViewDocs.get(id) ?? null,
      set: (id: number, v: unknown) => { boardViewDocs.set(id, v) },
    },
  }

  const { rawCtx } = makeFakeSwarmCtx({
    dataDir,
    consume: (capId) =>
      capId === MODEL_MCP_READINESS_CAPABILITY_ID
        ? (options.mcpReadinessChecks ?? []).map((impl, idx) => ({ pluginId: `ext:readiness-${idx}`, impl }))
        : [],
    host: {
      getConversationOwnership: (id: number) => (id === 1 ? 'human' : 'helmx'),
      listConversations: () => [...convs.values()],
      listModels: async () => options.modelCatalog ?? { models: [], thinkingLevels: {} },
      profiles: { get: async (id: string) => profiles.get(id) },
      nodeIpc: { isOnline: (nodeId: string) => onlineNodes.has(nodeId) },
      resolveSpawnTarget: async (req: {
        parentConversationId: number
        profileId: string
        requestNodeId?: string
        requestCwd?: string
        fork?: boolean
      }) => {
        resolveSpawnCalls.push(req)
        const parent = convs.get(req.parentConversationId)
        const prof = profiles.get(req.profileId)
        const nodeId = req.requestNodeId ?? prof?.nodeId ?? parent?.nodeId ?? 'local'
        const sourceCwd =
          req.requestCwd ??
          (prof?.nodeId === undefined || prof.nodeId === nodeId ? prof?.cwd : undefined) ??
          ((parent?.nodeId ?? 'local') === nodeId ? parent?.cwd : undefined)
        if (!sourceCwd) {
          throw new HelmxError('validation_error', `spawn targets remote node '${nodeId}' without a cwd`, 400, { nodeId })
        }
        if (prof?.restrictToCwd === true && parent?.cwd && !sourceCwd.startsWith(parent.cwd)) {
          throw new HelmxError('path_outside_workspace', `cwd '${sourceCwd}' outside '${parent.cwd}'`, 403)
        }
        return { nodeId, sourceCwd }
      },
      createConversation: async (init: Record<string, unknown>) => {
        createConvCalls.push(init)
        const id = nextConvId++
        const rawModel = typeof init['model'] === 'string' ? init['model'] : undefined
        const tier = rawModel?.startsWith('tier/')
          ? options.modelCatalog?.modelTiers?.find((t) => t.id === rawModel.slice(5))
          : undefined
        const summary = makeConversationSummary({
          id,
          title: String(init['title'] ?? `Worker #${id}`),
          profileId: String(init['profileId'] ?? 'assistant'),
          nodeId: String(init['nodeId'] ?? 'local'),
          cwd: String(init['cwd'] ?? repoDir),
          model: tier ? tier.model : (rawModel ?? 'openai/gpt-5'),
          ...(tier?.thinkingLevel ? { thinkingLevel: tier.thinkingLevel } : {}),
          tags: Array.isArray(init['tags']) ? [...(init['tags'] as string[])] : [],
          parentConversationId: typeof init['parentConversationId'] === 'number' ? init['parentConversationId'] : undefined,
          status: 'idle',
          stateChangeSeq: 1,
          completionSeq: 0,
        })
        convs.set(id, summary)
        return summary
      },
      forkConversation: async (sourceId: number, init: Record<string, unknown>) => {
        forkConvCalls.push({ sourceId, init })
        const source = convs.get(sourceId)
        if (!source) throw new HelmxError('not_found', `source #${sourceId} missing`, 404)
        const id = nextConvId++
        const summary = makeConversationSummary({
          ...source,
          id,
          title: String(init['title'] ?? source.title),
          parentConversationId: typeof init['parentConversationId'] === 'number' ? init['parentConversationId'] : undefined,
          stateChangeSeq: 1,
          completionSeq: 0,
        })
        convs.set(id, summary)
        return summary
      },
      updateConversation: async (id: number, patch: Record<string, unknown>) => {
        updateConvCalls.push({ id, patch })
        const cur = convs.get(id)
        if (!cur) throw new HelmxError('not_found', `conv #${id} missing`, 404)
        let nextModel = cur.model
        let nextThinking = cur.thinkingLevel
        if (typeof patch['model'] === 'string') {
          const tier = patch['model'].startsWith('tier/')
            ? options.modelCatalog?.modelTiers?.find((t) => t.id === (patch['model'] as string).slice(5))
            : undefined
          nextModel = tier ? tier.model : patch['model']
          if (patch['thinkingLevel'] === undefined && tier?.thinkingLevel) nextThinking = tier.thinkingLevel
        }
        if (typeof patch['thinkingLevel'] === 'string') nextThinking = patch['thinkingLevel']
        const next: ConversationSummary = {
          ...cur,
          ...(typeof patch['profileId'] === 'string' ? { profileId: patch['profileId'] } : {}),
          ...(Array.isArray(patch['tags']) ? { tags: [...(patch['tags'] as string[])] } : {}),
          ...(typeof patch['nodeId'] === 'string' ? { nodeId: patch['nodeId'] } : {}),
          ...(typeof patch['cwd'] === 'string' ? { cwd: patch['cwd'] } : {}),
          model: nextModel,
          thinkingLevel: nextThinking,
          stateChangeSeq: (cur.stateChangeSeq ?? 1) + 1,
        }
        convs.set(id, next)
        return next
      },
      updateConversationGuarded: async (id: number, patch: Record<string, unknown>) =>
        rawCtx.host.updateConversation(id, patch),
      abortConversationGuarded: async (id: number, opts?: Record<string, unknown>) => {
        abortCalls.push({ id, ...(opts ? { opts } : {}) })
        const cur = convs.get(id)
        if (cur) {
          convs.set(id, { ...cur, status: 'idle', completionSeq: cur.completionSeq + 1, stateChangeSeq: (cur.stateChangeSeq ?? 1) + 1 })
        }
      },
      submitInputGuarded: async (id: number, text: string) => { submittedInputs.push({ id, text }) },
      getConversationDetail: async (id: number) => {
        const cur = convs.get(id)
        if (!cur) throw new HelmxError('not_found', `conv #${id} missing`, 404)
        return { ...cur, entries: [] }
      },
      listArtifacts: async () => [],
      invokeAction: async (pluginId: string, actionId: string, input: Record<string, unknown>) => {
        if (pluginId === 'builtin:worktree' && actionId === 'acquire_worktree') {
          acquireWorktreeCalls.push(input)
          const nodeId = typeof input['requestNodeId'] === 'string' ? input['requestNodeId'] : 'local'
          const base = typeof input['requestCwd'] === 'string' ? input['requestCwd'] : repoDir
          const wtPath = `${base}/.wt-${acquireWorktreeCalls.length}`
          return {
            worktreeId: `${nodeId}:${wtPath}`,
            path: wtPath,
            branch: `helmx/spawn-wt-${acquireWorktreeCalls.length}`,
            baseCommit: 'abc1234',
            nodeId,
          }
        }
        return {}
      },
    },
  })
  const fakeCtx = Object.assign(rawCtx, { getConfig: () => ({}) }) as unknown as HelmxPluginContext

  let coordRef!: SwarmCoordinator
  const groups = createCollabGroupRuntime(fakeCtx, () => coordRef)
  const settlingWorkers = new Map<string, number>()
  coordRef = {
    isActive: () => true,
    isShutdown: () => false,
    getConfig: () => resolveSwarmConfig({}),
    getDocs: () => docs as never,
    readIndex: () => indexDoc as never,
    writeIndex: (n) => { indexDoc = n; return n },
    readConversationOrUndefined: (id) => (id === undefined ? undefined : convs.get(id)),
    readMemberRuntime: (m) => convs.get(m.conversationId),
    reportError: () => {},
    enqueueDispatch: async <T>(_k: string, fn: () => Promise<T>) => fn(),
    track: async <T>(_l: string, fn: () => T | Promise<T>) => fn(),
    groups,
    settlingWorkers,
  }

  const guard = createSwarmDispatchGuard()
  const groupHandlers = createGroupHandlers(fakeCtx, coordRef, guard)
  const workerHandlers = createWorkerHandlers(fakeCtx, coordRef, guard)
  const boardHandlers = createBoardHandlers(fakeCtx, coordRef)

  return {
    repoDir,
    convs,
    groups,
    groupHandlers,
    workerHandlers,
    boardHandlers,
    resolveSpawnCalls,
    createConvCalls,
    forkConvCalls,
    updateConvCalls,
    abortCalls,
    acquireWorktreeCalls,
    submittedInputs,
  }
}

test('swarm-single-track: provides EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID only for active worker conversations and integrates with allowlist synthesis', async (t) => {
  const dataDir = useTempDir(t, 'helmx-swarm-st-cap-')

  const provided = new Map<string, unknown>()
  let serviceSpec: { start(): Promise<void>; stop(): Promise<void> } | undefined
  const convs = new Map<number, ConversationSummary>([
    [10, makeConversationSummary({ id: 10, title: 'Coord', tags: [COORDINATOR_TAG] })],
    [11, makeConversationSummary({ id: 11, title: 'Active Worker', tags: [WORKER_TAG] })],
    [12, makeConversationSummary({ id: 12, title: 'Archived Worker', tags: ['swarm-worker-archived'] })],
    [99, makeConversationSummary({ id: 99, title: 'Unrelated' })],
  ])

  const groupId = 'grp_cap_test'
  const groupDir = join(dataDir, 'groups', groupId)
  mkdirSync(groupDir, { recursive: true })
  const record: CollabGroupRecord = {
    id: groupId,
    title: 'Capability Squad',
    coordinatorConversationId: 10,
    status: 'active',
    members: [
      {
        name: 'worker-a',
        conversationId: 11,
        profileId: 'assistant',
        access: 'readwrite',
        isolation: 'inherit',
        nodeId: 'local',
        cwd: dataDir,
        lifecycle: 'active',
        readCursorSeq: 0,
        pendingWakeupSeq: 0,
        createdAt: 1000,
      },
      {
        name: 'worker-old',
        conversationId: 12,
        profileId: 'assistant',
        access: 'readonly',
        isolation: 'inherit',
        nodeId: 'local',
        cwd: dataDir,
        lifecycle: 'archived',
        readCursorSeq: 0,
        pendingWakeupSeq: 0,
        createdAt: 1000,
        archivedAt: 2000,
      },
    ],
    headSeq: 0,
    coordinatorNotifiedSeq: 0,
    coordinatorPendingSeq: 0,
    createdAt: 1000,
    updatedAt: 1000,
  }
  writeFileSync(join(groupDir, 'meta.json'), JSON.stringify(record), 'utf8')
  writeFileSync(join(groupDir, 'board.jsonl'), '', 'utf8')

  const docs = new Map<string, unknown>()
  const sessionDocs = new Map<string, unknown>()
  const swarmActions = ['board_read', 'board_post', 'board_status', 'inspect_worker'].map((id) => ({
    pluginId: SWARM_PLUGIN_ID,
    id,
    visibility: 'public' as const,
    idempotent: id !== 'board_post',
  }))

  const fakePluginCtx = {
    dataDir,
    getConfig: () => ({}),
    configSchema: () => {},
    doc: (name: string, init: unknown) => ({
      get: () => (docs.has(name) ? docs.get(name) : init),
      set: (v: unknown) => { docs.set(name, v) },
    }),
    sessionDoc: (name: string, init: unknown) => ({
      get: (cid: number) => (sessionDocs.has(`${name}:${cid}`) ? sessionDocs.get(`${name}:${cid}`) : init),
      set: (cid: number, v: unknown) => { sessionDocs.set(`${name}:${cid}`, v) },
    }),
    action: () => {},
    provide: (capId: string, impl: unknown) => { provided.set(capId, impl) },
    consume: (capId: string) =>
      provided.has(capId) ? [{ pluginId: SWARM_PLUGIN_ID, impl: provided.get(capId) }] : [],
    hook: { onInput: () => {}, onBeforeTurn: () => {}, onAgentSpawn: () => {}, onTurnSettled: () => {} },
    ui: {
      toolView: () => {}, slot: () => {}, workbenchPanel: () => {},
      timelineRenderer: () => {}, composerCompleter: () => {},
    },
    service: (spec: { start(): Promise<void>; stop(): Promise<void> }) => { serviceSpec = spec },
    host: {
      isClosing: false,
      redact: (s: string) => s,
      withFileLock: async <T>(_p: string, fn: () => Promise<T>) => fn(),
      atomicWriteFile: async (p: string, c: string) => writeFileSync(p, c, 'utf8'),
      manageConversation: () => () => {},
      onEvent: () => () => {},
      listConversations: () => [...convs.values()],
      getConversation: (id: number) => {
        const c = convs.get(id)
        if (!c) throw new HelmxError('not_found', `conv #${id} missing`, 404)
        return c
      },
      updateConversation: async () => {},
      skills: { ensureSkill: async () => {}, list: async () => [] },
      listPlugins: () => [{ id: SWARM_PLUGIN_ID, enabled: true, status: 'active' }],
      listActions: () => swarmActions,
    },
  } as unknown as HelmxPluginContext

  createSwarmPlugin().definePlugin(fakePluginCtx)
  const cap = provided.get(EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID) as ExternalMcpExtraActionsCapability | undefined
  assert.ok(cap !== undefined, 'builtin:swarm must provide EXTERNAL_MCP_EXTRA_ACTIONS_CAPABILITY_ID')

  // Before service start (inactive): must return []
  assert.deepEqual(cap.resolveExtraActions({ conversationId: 11 }), [])

  await serviceSpec!.start()
  try {
    assert.deepEqual(
      cap.resolveExtraActions({ conversationId: 11 }),
      [
        'builtin:swarm.board_read',
        'builtin:swarm.board_post',
        'builtin:swarm.board_status',
        'builtin:swarm.inspect_worker',
      ],
      'active swarm worker must receive the 4 swarm board actions',
    )
    assert.deepEqual(cap.resolveExtraActions({ conversationId: 10 }), [], 'coordinator must receive []')
    assert.deepEqual(cap.resolveExtraActions({ conversationId: 12 }), [], 'archived worker must receive []')
    assert.deepEqual(cap.resolveExtraActions({ conversationId: 99 }), [], 'unrelated conversation must receive []')

    // End-to-end with synthesizeExternalProfileAllowActions: even with Profile.skills=[], active worker gets the 4 Swarm board actions!
    const synthesized = await synthesizeExternalProfileAllowActions(fakePluginCtx, {
      profile: { id: 'minimal', name: 'Minimal', skills: [] } as Profile,
      conversationId: 11,
      baseActions: [],
    })
    assert.deepEqual(
      synthesized,
      [
        'builtin:swarm.board_post',
        'builtin:swarm.board_read',
        'builtin:swarm.board_status',
        'builtin:swarm.inspect_worker',
      ],
    )
  } finally {
    await serviceSpec!.stop()
  }

  // After stop (inactive): must return []
  assert.deepEqual(cap.resolveExtraActions({ conversationId: 11 }), [])
})

test('swarm-single-track: pre-checks MODEL_MCP_READINESS_CAPABILITY_ID upfront on dispatch_worker & switch_worker_model (including tier/* & restart: true)', async (t) => {
  const dataDir = useTempDir(t, 'helmx-swarm-st-ready-')

  const readinessCalls: Array<{ modelRef: string; nodeId: string }> = []
  const readinessProvider: ModelMcpReadinessCapability = {
    assertConversationMcpReady(input) {
      readinessCalls.push(input)
      if (input.modelRef === 'ext/no-mcp/default') {
        throw new HelmxError('runtime_mcp_unsupported', 'Runtime does not support HTTP MCP', 409)
      }
      if (input.modelRef === 'ext/remote-agent/v1' && input.nodeId !== 'local') {
        throw new HelmxError('remote_hub_url_missing', 'Remote MCP requires hubUrl', 409)
      }
    },
  }

  const modelCatalog: ModelCatalog = {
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
  }

  const h = createSingleTrackHarness(dataDir, {
    modelCatalog,
    onlineNodes: new Set(['local', 'remote-1']),
    mcpReadinessChecks: [readinessProvider],
  })
  const { groupId } = await h.groupHandlers.createGroup({ title: 'Readiness Squad' }, 1)

  // 1) dispatch_worker rejects 409 BEFORE creating any conversation or acquiring any worktree (via tier/* deref)
  await assert.rejects(
    () =>
      h.workerHandlers.dispatchWorker(
        { groupId, name: 'bad-tier', prompt: 'Do work', model: 'tier/broken-mcp', isolation: 'worktree' },
        1,
      ),
    (err: unknown) => err instanceof HelmxError && err.status === 409 && err.code === 'runtime_mcp_unsupported',
  )
  assert.equal(h.createConvCalls.length, 0, 'must NOT create conversation when MCP readiness fails')
  assert.equal(h.acquireWorktreeCalls.length, 0, 'must NOT acquire worktree when MCP readiness fails')
  assert.deepEqual(readinessCalls.at(-1), { modelRef: 'ext/no-mcp/default', nodeId: 'local' })

  // 2) Remote model with defaultNodeId='remote-1' fails MCP readiness check with nodeId='remote-1' upfront
  await assert.rejects(
    () =>
      h.workerHandlers.dispatchWorker(
        { groupId, name: 'remote-blocked', prompt: 'Do remote work', model: 'tier/remote-tier' },
        1,
      ),
    (err: unknown) => err instanceof HelmxError && err.status === 409 && err.code === 'remote_hub_url_missing',
  )
  assert.deepEqual(readinessCalls.at(-1), { modelRef: 'ext/remote-agent/v1', nodeId: 'remote-1' })
  assert.equal(h.createConvCalls.length, 0)

  // 3) Ready model dispatches cleanly as a standard Helmx conversation and preserves tier thinkingLevel
  const ready = await h.workerHandlers.dispatchWorker(
    { groupId, name: 'coder', prompt: 'Build feature', model: 'tier/ready-tier' },
    1,
  )
  assert.equal(typeof ready.workerConversationId, 'number')
  assert.equal(h.createConvCalls.length, 1)
  assert.equal(h.createConvCalls[0]?.['model'], 'tier/ready-tier')
  const coderConv = h.convs.get(ready.workerConversationId)!
  assert.equal(coderConv.model, 'ext/ready-agent/v2')
  assert.equal(coderConv.thinkingLevel, 'high', 'omitted effort must preserve tier thinkingLevel')
  assert.deepEqual(readinessCalls.at(-1), { modelRef: 'ext/ready-agent/v2', nodeId: 'local' })

  // 4) switch_worker_model with restart: true rejects 409 BEFORE aborting a running worker!
  h.convs.set(ready.workerConversationId, { ...coderConv, status: 'working' })
  await assert.rejects(
    () =>
      h.workerHandlers.switchWorkerModel(
        { groupId, name: 'coder', model: 'tier/broken-mcp', restart: true },
        1,
      ),
    (err: unknown) => err instanceof HelmxError && err.status === 409 && err.code === 'runtime_mcp_unsupported',
  )
  assert.equal(h.abortCalls.length, 0, 'failed MCP readiness pre-check must NOT abort a healthy running worker')
  assert.equal(h.convs.get(ready.workerConversationId)?.status, 'working')

  // 5) Cross-model hot-switch (working worker, restart: false) succeeds cleanly
  const switched = await h.workerHandlers.switchWorkerModel(
    { groupId, name: 'coder', model: 'openai/gpt-5', effort: 'medium' },
    1,
  )
  assert.equal(switched.workerConversationId, ready.workerConversationId)
  assert.equal(switched.model, 'openai/gpt-5')
  assert.equal(switched.effort, 'medium')
  assert.equal(switched.appliedMode, 'live')

  // 6) Cross-model forkFrom works directly on standard conversations (zero unsupported_runtime barrier)
  const forked = await h.workerHandlers.dispatchWorker(
    { groupId, name: 'reviewer', prompt: 'Review coder work', forkFrom: 'coder', model: 'tier/ready-tier', access: 'readonly' },
    1,
  )
  assert.equal(h.forkConvCalls.length, 1)
  assert.equal(h.forkConvCalls[0]?.sourceId, ready.workerConversationId)
  assert.equal(h.convs.get(forked.workerConversationId)?.model, 'ext/ready-agent/v2')
  assert.equal(h.convs.get(forked.workerConversationId)?.thinkingLevel, 'high')
})

test('swarm-single-track: applies generic ModelCatalogEntry.{defaultNodeId, defaultCwd} before acquire_worktree & createConversation with same-node cwd guard', async (t) => {
  const dataDir = useTempDir(t, 'helmx-swarm-st-target-')

  const modelCatalog: ModelCatalog = {
    models: [
      {
        provider: 'ext',
        modelId: 'remote-coder/default',
        available: true,
        defaultNodeId: 'remote-1',
        defaultCwd: '/srv/remote-repo',
      },
      {
        provider: 'ext',
        modelId: 'local-coder/default',
        available: true,
        defaultCwd: '/outside/forbidden',
      },
    ],
    thinkingLevels: {},
  }

  const h = createSingleTrackHarness(dataDir, {
    modelCatalog,
    onlineNodes: new Set(['local', 'remote-1']),
    profiles: [
      { id: 'restricted', name: 'Restricted', restrictToCwd: true } as Profile,
    ],
  })
  const { groupId } = await h.groupHandlers.createGroup({ title: 'Target Defaults Squad' }, 1)

  // 1) Omitting nodeId & cwd applies ModelCatalogEntry.{defaultNodeId, defaultCwd} to resolveSpawnTarget, createConversation, AND acquire_worktree
  const wtWorker = await h.workerHandlers.dispatchWorker(
    {
      groupId,
      name: 'remote-wt',
      prompt: 'Edit on remote worktree',
      model: 'ext/remote-coder/default',
      isolation: 'worktree',
    },
    1,
  )
  assert.equal(h.resolveSpawnCalls[0]?.requestNodeId, 'remote-1')
  assert.equal(h.resolveSpawnCalls[0]?.requestCwd, '/srv/remote-repo')
  assert.equal(h.acquireWorktreeCalls[0]?.['requestNodeId'], 'remote-1')
  assert.equal(h.acquireWorktreeCalls[0]?.['requestCwd'], '/srv/remote-repo')
  assert.equal(h.convs.get(wtWorker.workerConversationId)?.nodeId, 'remote-1')
  assert.equal(h.convs.get(wtWorker.workerConversationId)?.cwd, '/srv/remote-repo/.wt-1')

  // 2) Same-node guard: explicit nodeId='local' overrides model defaultNodeId='remote-1' and MUST NOT leak '/srv/remote-repo' onto 'local'
  const localOverride = await h.workerHandlers.dispatchWorker(
    {
      groupId,
      name: 'local-override',
      prompt: 'Run locally',
      model: 'ext/remote-coder/default',
      nodeId: 'local',
    },
    1,
  )
  assert.equal(h.resolveSpawnCalls[1]?.requestNodeId, 'local')
  assert.equal(h.resolveSpawnCalls[1]?.requestCwd, undefined, 'remote defaultCwd must not leak across nodes')
  assert.equal(h.convs.get(localOverride.workerConversationId)?.nodeId, 'local')
  assert.equal(h.convs.get(localOverride.workerConversationId)?.cwd, h.repoDir)

  // 3) Explicit cwd overrides model defaultCwd
  const customCwd = await h.workerHandlers.dispatchWorker(
    {
      groupId,
      name: 'custom-cwd',
      prompt: 'Use explicit path',
      model: 'ext/remote-coder/default',
      cwd: '/srv/custom-repo',
    },
    1,
  )
  assert.equal(h.resolveSpawnCalls[2]?.requestNodeId, 'remote-1')
  assert.equal(h.resolveSpawnCalls[2]?.requestCwd, '/srv/custom-repo')
  assert.equal(h.convs.get(customCwd.workerConversationId)?.cwd, '/srv/custom-repo')

  // 4) Profile.restrictToCwd still rejects out-of-workspace defaultCwd
  await assert.rejects(
    () =>
      h.workerHandlers.dispatchWorker(
        {
          groupId,
          name: 'restricted-escape',
          prompt: 'Should fail',
          profileId: 'restricted',
          model: 'ext/local-coder/default',
        },
        1,
      ),
    (err: unknown) => err instanceof HelmxError && err.code === 'path_outside_workspace' && err.status === 403,
  )
})

test('swarm-single-track: rejects legacy agentType, authorizes scoped MCP tokens by conversationId, and includes generic MCP helmx_action fallback note', async (t) => {
  const dataDir = useTempDir(t, 'helmx-swarm-st-auth-')

  // 1) Legacy agentType rejected by dispatchInputSchema (no backward-compat shim)
  assert.throws(
    () =>
      validateOrThrow(
        dispatchInputSchema,
        { name: 'legacy', prompt: 'hi', agentType: 'acp:codex' },
        'dispatchInputSchema',
      ),
    (err: unknown) => err instanceof HelmxError && err.status === 400,
  )

  const h = createSingleTrackHarness(dataDir)
  const { groupId } = await h.groupHandlers.createGroup({ title: 'Auth Squad' }, 1)
  const worker = await h.workerHandlers.dispatchWorker(
    { groupId, name: 'builder', prompt: 'Build module' },
    1,
  )

  // 2) Scoped MCP token WITH host-verified conversationId + callerPrincipal works as worker on board actions
  const mcpPrincipal = `plugin:builtin:runtime:conv:${worker.workerConversationId}`
  const posted = await h.boardHandlers.boardPost(
    { groupId, to: ['coordinator'], kind: 'done', body: 'Completed via MCP' },
    worker.workerConversationId,
    undefined,
    undefined,
    mcpPrincipal,
  )
  assert.equal(posted.post.from, 'builder')

  const readRes = await h.boardHandlers.boardRead({ groupId }, worker.workerConversationId, mcpPrincipal)
  assert.ok(readRes.posts.some((p) => p.seq === posted.post.seq))

  const inspected = await h.workerHandlers.inspectWorker(
    { groupId, name: 'builder' },
    worker.workerConversationId,
    mcpPrincipal,
  )
  assert.equal(inspected.conversationId, worker.workerConversationId)

  // Worker scoped token is still rejected from coordinator-only actions
  await assert.rejects(
    () =>
      h.workerHandlers.archiveWorker(
        { groupId, name: 'builder' },
        worker.workerConversationId,
        undefined,
        mcpPrincipal,
      ),
    (err: unknown) => err instanceof HelmxError && err.code === 'conversation_scope_violation' && err.status === 403,
  )

  // Coordinator running on an external MCP-backed model (conversationId === 1 + callerPrincipal) retains coordinator authority
  const coordPrincipal = 'plugin:builtin:runtime:conv:1'
  const updated = await h.groupHandlers.updateGroup({ groupId, title: 'Updated via MCP' }, 1, coordPrincipal)
  assert.equal(updated.group.title, 'Updated via MCP')

  // Conversation-less scoped token (conversationId === undefined + callerPrincipal) is rejected everywhere
  await assert.rejects(
    () => h.boardHandlers.boardPost({ groupId, to: ['builder'], kind: 'brief', body: 'spoof' }, undefined, undefined, undefined, 'plugin:other:unbound'),
    (err: unknown) => err instanceof HelmxError && err.code === 'conversation_scope_violation' && err.status === 403,
  )
  await assert.rejects(
    () => h.groupHandlers.createGroup({ title: 'Spoof' }, undefined, undefined, 'plugin:other:unbound'),
    (err: unknown) => err instanceof HelmxError && err.code === 'conversation_scope_violation' && err.status === 403,
  )

  // 3) Prompts keep swarm_board_post primary, add concise MCP helmx_action fallback note, and contain ZERO 'acp'
  const workerSec = activeSwarmGroupWorkerSection(groupId, 'builder', 'readwrite', 'inherit')
  assert.ok(workerSec.includes('swarm_board_post'))
  assert.ok(workerSec.includes('helmx_action'))
  assert.ok(workerSec.includes('builtin:swarm.board_post'))
  assert.equal(/acp/i.test(workerSec), false)

  const group = h.groups.getGroup(groupId)!
  const member = group.members[0]!
  const wakeupXml = formatWorkerWakeupEnvelope({
    group,
    member,
    posts: h.groups.getPosts(groupId),
    fromSeq: 1,
    toSeq: 1,
  })
  assert.ok(wakeupXml.includes('swarm_board_post'))
  assert.ok(wakeupXml.includes('helmx_action'))
  assert.ok(wakeupXml.includes('builtin:swarm.board_post'))
  assert.equal(wakeupXml.includes('<active_swarm_group'), false, 'standard conversations receive <active_swarm_group> via before_turn, not duplicated in wakeup envelope')
  assert.equal(/acp/i.test(wakeupXml), false)

  const nudge = evaluateSilentExit(group, { ...member, lastPostSeq: undefined, lastWakeTaskSeq: 1, pendingWakeupSeq: 1, readCursorSeq: 1 }, 'Forgot to post')
  assert.equal(nudge.kind, 'nudge')
  if (nudge.kind === 'nudge') {
    assert.ok(nudge.prompt.includes('swarm_board_post'))
    assert.ok(nudge.prompt.includes('helmx_action'))
    assert.ok(nudge.prompt.includes('builtin:swarm.board_post'))
    assert.equal(/acp/i.test(nudge.prompt), false)
  }
})

test('swarm-single-track: UI models and rendered SwarmWorkbenchPanel / SwarmActiveTray / SwarmToolView always open standard conversations with zero ACP capsules', async (t) => {
  ensureHappyDom()
  const req = createRequire(new URL('../../plugin-client/package.json', import.meta.url))
  const React = req('react') as typeof import('react')
  const ReactJsxRuntime = req('react/jsx-runtime') as unknown
  const ReactDOMClient = req('react-dom/client') as {
    createRoot: (container: Element) => { render(node: import('react').ReactNode): void; unmount(): void }
  }
  const LucideReact = req('lucide-react') as unknown
  const HelmxUi = await import('@helmx/ui')
  const HelmxPluginClient = await import('@helmx/plugin-client')
  const { PluginClientContext, PluginClientHostContext } = HelmxPluginClient

  const g = globalThis as Record<string, unknown>
  g[CLIENT_SHARED_GLOBALS['react']!] = React
  g[CLIENT_SHARED_GLOBALS['react/jsx-runtime']!] = ReactJsxRuntime
  g[CLIENT_SHARED_GLOBALS['@helmx/ui']!] = HelmxUi
  g[CLIENT_SHARED_GLOBALS['@helmx/plugin-client']!] = HelmxPluginClient
  g[CLIENT_SHARED_GLOBALS['lucide-react']!] = LucideReact
  g['IS_REACT_ACT_ENVIRONMENT'] = true

  const cacheDir = useTempDir(t, 'helmx-swarm-st-ui-')
  t.onTestFinished(() => { resetHappyDom() })

  // 1) parseBoardView rejects legacy external members without conversationId
  const invalidExternalBoard = {
    group: { id: 'grp_old', title: 'Old', coordinatorConversationId: 1, status: 'active', activeWorkerCount: 1, headSeq: 0, createdAt: 1000, updatedAt: 1000 },
    headline: { kind: 'normal', tone: 'info', text: 'Working' },
    members: [
      {
        name: 'legacy', driver: 'external', agentType: 'acp:codex', executionId: 'ext_1',
        profileId: 'assistant', access: 'readwrite', isolation: 'inherit', nodeId: 'local', cwd: '/tmp',
        lifecycle: 'active', liveState: 'working', readCursorSeq: 0, pendingWakeupSeq: 0, createdAt: 1000,
      },
    ],
    posts: [],
    activeWorkingMembers: ['legacy'],
  }
  assert.equal(parseBoardView(invalidExternalBoard), undefined, 'parseBoardView must reject members without numeric conversationId')

  // 2) Standard conversation member parses cleanly into panel, tray, and tool-view models
  const validBoard = {
    group: { id: 'grp_st', title: 'Single Track Squad', coordinatorConversationId: 10, status: 'active' as const, activeWorkerCount: 1, headSeq: 1, createdAt: 1000, updatedAt: 1000 },
    headline: { kind: 'normal' as const, tone: 'info' as const, text: 'Active: @coder' },
    members: [
      {
        name: 'coder', conversationId: 42, profileId: 'assistant', access: 'readwrite' as const, isolation: 'inherit' as const,
        nodeId: 'local', cwd: '/repo', model: 'acp/codex/gpt-5', thinkingLevel: 'high',
        lifecycle: 'active' as const, liveState: 'working' as const, doing: 'Editing file',
        readCursorSeq: 1, pendingWakeupSeq: 1, createdAt: 1000,
      },
    ],
    posts: [
      { seq: 1, groupId: 'grp_st', from: 'coordinator', to: ['coder'], resolvedTargets: ['coder'], wake: true, kind: 'brief' as const, refs: [], body: 'Implement feature', createdAt: 1000 },
    ],
    activeWorkingMembers: ['coder'],
  }
  const parsed = parseBoardView(validBoard)
  assert.ok(parsed !== undefined)
  const convs: ConversationSummary[] = [
    makeConversationSummary({ id: 10, title: 'Coord', tags: [COORDINATOR_TAG] }),
    makeConversationSummary({ id: 42, title: 'Coder', tags: [WORKER_TAG], model: 'acp/codex/gpt-5', status: 'working', doing: 'Editing file' }),
  ]
  const panelModel = buildSwarmPanelModel(parsed!, convs)
  assert.equal(panelModel.rows[0]?.conversationId, 42)
  const trayModel = buildSwarmTraySummary(parsed!, convs)
  assert.equal(trayModel.items[0]?.conversationId, 42)

  const toolFacts = resolveSwarmToolFacts(
    'swarm_dispatch_worker',
    { name: 'coder', prompt: 'Implement feature', model: 'acp/codex/gpt-5' },
    { groupId: 'grp_st', memberName: 'coder', workerConversationId: 42, seq: 1 },
  )
  assert.deepEqual(resolveSwarmToolClickTarget(toolFacts), { kind: 'member', conversationId: 42 })

  // 3) Compile & render SwarmWorkbenchPanel, SwarmActiveTray, and SwarmToolView in happy-dom
  const here = dirname(fileURLToPath(import.meta.url))
  const [wbCompiled, convCompiled] = await Promise.all([
    compilePluginClientModule(SWARM_PLUGIN_ID, resolve(here, '../src/swarm/client'), 'workbench.tsx', cacheDir),
    compilePluginClientModule(SWARM_PLUGIN_ID, resolve(here, '../src/swarm/client'), 'conversation.tsx', cacheDir),
  ])
  writeFileSync(join(cacheDir, 'workbench.mjs'), wbCompiled.code, 'utf8')
  writeFileSync(join(cacheDir, 'conversation.mjs'), convCompiled.code, 'utf8')
  const { SwarmWorkbenchPanel } = (await import(pathToFileURL(join(cacheDir, 'workbench.mjs')).href)) as {
    SwarmWorkbenchPanel: React.ComponentType<{ conversation?: ConversationSummary }>
  }
  const { SwarmActiveTray, SwarmToolView } = (await import(pathToFileURL(join(cacheDir, 'conversation.mjs')).href)) as {
    SwarmActiveTray: React.ComponentType<{ conversation?: ConversationSummary }>
    SwarmToolView: React.ComponentType<Record<string, unknown>>
  }

  const indexDoc = {
    workers: [{ conversationId: 42, coordinatorConversationId: 10, profileId: 'assistant', groupId: 'grp_st', name: 'coder', createdAt: 1000 }],
    groups: [validBoard.group],
  }
  const emptySessionState = { hasValue: false as const, deleted: false as const, connected: false as const }
  const cachedBoardState = { value: validBoard, hasValue: true as const, deleted: false as const, connected: true as const }
  const emptyAsks: never[] = []
  const noop = () => () => {}
  const hostPort = {
    getAuthenticated: () => true,
    subscribeAuthenticated: noop,
    getTheme: () => 'dark',
    subscribePrefs: noop,
    getConversations: () => convs,
    subscribeConversations: noop,
    getConversationSummary: (id: number) => convs.find((c) => c.id === id),
    subscribeConversationSummary: noop,
    getConversationDetail: () => undefined,
    subscribeConversationDetail: noop,
    getConversationLive: () => undefined,
    subscribeConversationLive: noop,
    getConversationPendingAsks: () => emptyAsks,
    subscribeConversationPendingAsks: noop,
    getLoadError: () => undefined,
    subscribeLoadError: noop,
    getPluginDocValue: (k: string) => (k === `${SWARM_PLUGIN_ID}/${INDEX_DOC_NAME}` ? indexDoc : undefined),
    subscribePluginDoc: noop,
    ensurePluginDoc: async () => undefined,
    subscribeSessionDoc: noop,
    getSessionDocState: (key: PluginSessionDocKey) =>
      key.pluginId === SWARM_PLUGIN_ID && key.docName === BOARD_VIEW_DOC_NAME && key.conversationId === 10
        ? cachedBoardState
        : emptySessionState,
    loadConversationDetail: async () => undefined,
    markdown: { view: () => null, codeBlock: () => null },
  } as unknown as PluginClientHostPort

  const openedConvDrawers: number[] = []
  const openedWorkbenches: Array<{ panelId: string; params?: Record<string, unknown> }> = []
  const clientCtx: PluginClientContextType = {
    pluginId: SWARM_PLUGIN_ID,
    conversationId: 10,
    callAction: async () => ({}),
    fetchRoute: async () => new Response(null, { status: 404 }),
    submitInput: async () => {},
    openScreen: () => {},
    openSplitScreen: () => {},
    openAgentStandby: () => {},
    openConversationDrawer: (id) => { openedConvDrawers.push(id) },
    openArtifact: () => {},
    openWorkbench: (panelId, params) => {
      if (panelId !== undefined) openedWorkbenches.push({ panelId, ...(params ? { params } : {}) })
    },
    closeWorkbench: () => {},
    notify: () => {},
    getPluginDoc: async () => undefined,
    getPluginSessionDoc: async () => undefined,
    theme: 'light',
    locale: 'en',
    translate: (text) => (typeof text === 'string' ? text : (text.en ?? Object.values(text).find((v): v is string => typeof v === 'string') ?? '')),
  }

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  const { act } = React
  await act(async () => {
    root.render(
      React.createElement(
        PluginClientHostContext.Provider,
        { value: hostPort },
        React.createElement(
          PluginClientContext.Provider,
          { value: clientCtx },
          React.createElement(
            'div',
            null,
            React.createElement(SwarmWorkbenchPanel, { conversation: convs[0]! }),
            React.createElement(SwarmActiveTray, { conversation: convs[0]! }),
            React.createElement(
              'div',
              { 'data-testid': 'tool-view-wrap' },
              React.createElement(SwarmToolView, {
                callId: 'call-1',
                toolName: 'swarm_dispatch_worker',
                status: 'done',
                conversationId: 10,
                input: { name: 'coder', prompt: 'Implement feature', model: 'acp/codex/gpt-5' },
                presentationMeta: { groupId: 'grp_st', memberName: 'coder', workerConversationId: 42, seq: 1 },
              }),
            ),
          ),
        ),
      ),
    )
  })

  // Workbench member card shows #42, has zero accent agentType capsules, and clicking opens conversation drawer #42
  const panelText = host.querySelector('.sw-panel')?.textContent ?? ''
  assert.ok(panelText.includes('#42'), `workbench panel must show standard conversation #42 (got: ${panelText})`)
  assert.ok(host.querySelector('.sw-panel .helmx-badge-accent') === null, 'workbench member row must have zero accent ACP/external badges')

  const panelOpenBtn = host.querySelector<HTMLButtonElement>('.sw-panel-member-item button[aria-label*="Open @coder"]')
  assert.ok(panelOpenBtn !== null, 'workbench member card must expose standard conversation drawer trigger')
  await act(async () => { panelOpenBtn.click() })
  assert.deepEqual(openedConvDrawers, [42])
  assert.equal(openedWorkbenches.length, 0)

  // Tool card has zero accent externalRuntimeBadge and clicking opens conversation drawer #42
  const toolWrap = host.querySelector('[data-testid="tool-view-wrap"]')!
  assert.ok(toolWrap.querySelector('.helmx-badge-accent') === null, 'SwarmToolView must have zero accent ACP/external badges')
  const toolOpenBtn = toolWrap.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')
  assert.ok(toolOpenBtn !== null, 'SwarmToolView must expose standard conversation drawer trigger')
  await act(async () => { toolOpenBtn.click() })
  assert.deepEqual(openedConvDrawers, [42, 42])

  // Active tray expands and clicking row opens conversation drawer #42
  const trayToggle = host.querySelector<HTMLButtonElement>('.sw-tray-bar button[aria-expanded]')
  assert.ok(trayToggle !== null)
  await act(async () => { trayToggle.click() })
  const trayOpenBtn = host.querySelector<HTMLButtonElement>('.sw-tray-row button[aria-label*="Open @coder"], button.sw-tray-row[aria-label*="Open @coder"]')
  assert.ok(trayOpenBtn !== null, 'SwarmActiveTray row must expose standard conversation drawer trigger')
  await act(async () => { trayOpenBtn.click() })
  assert.deepEqual(openedConvDrawers, [42, 42, 42])
  assert.equal(openedWorkbenches.length, 0, 'clicking any member surface must never redirect to an external member drawer')

  await act(async () => { root.unmount() })
  void BOARD_BADGES_DOC_NAME
  void nativeRuntimeKey
})

test('HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID: swarm provides worker session_open and coordinator turn_constraint with MCP projection and zero load_skill/run_action', async (t) => {
  const dataDir = useTempDir(t, 'helmx-swarm-ext-ctx-')
  const provided = new Map<string, unknown>()
  let serviceSpec: { start(): Promise<void>; stop(): Promise<void> } | undefined
  const convs = new Map<number, ConversationSummary>([
    [10, makeConversationSummary({ id: 10, title: 'Coord', tags: [COORDINATOR_TAG] })],
    [11, makeConversationSummary({ id: 11, title: 'Active Worker', tags: [WORKER_TAG] })],
    [12, makeConversationSummary({ id: 12, title: 'Readonly Forked Worker', tags: [WORKER_TAG] })],
    [13, makeConversationSummary({ id: 13, title: 'Archived Worker', tags: ['swarm-worker-archived'] })],
    [99, makeConversationSummary({ id: 99, title: 'Unrelated' })],
  ])

  const groupId = 'grp_ext_ctx'
  const groupDir = join(dataDir, 'groups', groupId)
  mkdirSync(groupDir, { recursive: true })
  const record: CollabGroupRecord = {
    id: groupId,
    title: 'External Context Squad',
    coordinatorConversationId: 10,
    status: 'active',
    members: [
      {
        name: 'author',
        conversationId: 11,
        profileId: 'assistant',
        access: 'readwrite',
        isolation: 'worktree',
        nodeId: 'local',
        cwd: dataDir,
        lifecycle: 'active',
        readCursorSeq: 0,
        pendingWakeupSeq: 0,
        createdAt: 1000,
      },
      {
        name: 'verifier',
        conversationId: 12,
        profileId: 'assistant',
        access: 'readonly',
        isolation: 'inherit',
        forked: true,
        nodeId: 'local',
        cwd: dataDir,
        lifecycle: 'active',
        readCursorSeq: 0,
        pendingWakeupSeq: 0,
        createdAt: 1000,
      },
      {
        name: 'retired',
        conversationId: 13,
        profileId: 'assistant',
        access: 'readonly',
        isolation: 'inherit',
        nodeId: 'local',
        cwd: dataDir,
        lifecycle: 'archived',
        readCursorSeq: 0,
        pendingWakeupSeq: 0,
        createdAt: 1000,
        archivedAt: 2000,
      },
    ],
    headSeq: 0,
    coordinatorNotifiedSeq: 0,
    coordinatorPendingSeq: 0,
    createdAt: 1000,
    updatedAt: 1000,
  }
  writeFileSync(join(groupDir, 'meta.json'), JSON.stringify(record), 'utf8')
  writeFileSync(join(groupDir, 'board.jsonl'), '', 'utf8')

  const docs = new Map<string, unknown>()
  const sessionDocs = new Map<string, unknown>()
  const fakePluginCtx = {
    dataDir,
    getConfig: () => ({ maxWorkersPerGroup: 6 }),
    configSchema: () => {},
    doc: (name: string, init: unknown) => ({
      get: () => (docs.has(name) ? docs.get(name) : init),
      set: (v: unknown) => { docs.set(name, v) },
    }),
    sessionDoc: (name: string, init: unknown) => ({
      get: (cid: number) => (sessionDocs.has(`${name}:${cid}`) ? sessionDocs.get(`${name}:${cid}`) : init),
      set: (cid: number, v: unknown) => { sessionDocs.set(`${name}:${cid}`, v) },
    }),
    action: () => {},
    provide: (capId: string, impl: unknown) => { provided.set(capId, impl) },
    consume: (capId: string) =>
      provided.has(capId) ? [{ pluginId: SWARM_PLUGIN_ID, impl: provided.get(capId) }] : [],
    hook: { onInput: () => {}, onBeforeTurn: () => {}, onAgentSpawn: () => {}, onTurnSettled: () => {} },
    ui: {
      toolView: () => {}, slot: () => {}, workbenchPanel: () => {},
      timelineRenderer: () => {}, composerCompleter: () => {},
    },
    service: (spec: { start(): Promise<void>; stop(): Promise<void> }) => { serviceSpec = spec },
    host: {
      isClosing: false,
      redact: (s: string) => s,
      withFileLock: async <T>(_p: string, fn: () => Promise<T>) => fn(),
      atomicWriteFile: async (p: string, c: string) => writeFileSync(p, c, 'utf8'),
      manageConversation: () => () => {},
      onEvent: () => () => {},
      listConversations: () => [...convs.values()],
      getConversation: (id: number) => {
        const c = convs.get(id)
        if (!c) throw new HelmxError('not_found', `conv #${id} missing`, 404)
        return c
      },
      updateConversation: async () => {},
      skills: { ensureSkill: async () => {}, list: async () => [] },
      listPlugins: () => [{ id: SWARM_PLUGIN_ID, enabled: true, status: 'active' }],
      listActions: () => [],
    },
  } as unknown as HelmxPluginContext

  createSwarmPlugin().definePlugin(fakePluginCtx)
  const cap = provided.get(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID) as ExternalAgentContextCapability | undefined
  assert.ok(cap !== undefined, 'builtin:swarm must provide HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID')

  const forbiddenNativeNames = ['load_skill', 'run_action', 'update_memory', 'ask_user', 'plan_save', 'plan_propose', '<available_actions>']
  const assertNoNativeLeak = (text: string) => {
    for (const token of forbiddenNativeNames) {
      assert.equal(text.includes(token), false, `swarm external context must not leak '${token}':\n${text}`)
    }
  }

  const directSwarmActions: McpProjectableAction[] = [
    { pluginId: SWARM_PLUGIN_ID, id: 'dispatch_worker', exposeAsTool: true, toolName: 'swarm_dispatch_worker' },
    { pluginId: SWARM_PLUGIN_ID, id: 'board_post', exposeAsTool: true, toolName: 'swarm_board_post' },
    { pluginId: SWARM_PLUGIN_ID, id: 'board_read', exposeAsTool: true, toolName: 'swarm_board_read' },
    { pluginId: SWARM_PLUGIN_ID, id: 'board_status', exposeAsTool: true, toolName: 'swarm_board_status' },
    { pluginId: SWARM_PLUGIN_ID, id: 'inspect_worker', exposeAsTool: true, toolName: 'swarm_inspect_worker' },
    { pluginId: SWARM_PLUGIN_ID, id: 'archive_worker', exposeAsTool: true, toolName: 'swarm_archive_worker' },
    { pluginId: SWARM_PLUGIN_ID, id: 'close_group', exposeAsTool: true, toolName: 'swarm_close_group' },
    { pluginId: 'core:skills', id: 'read', exposeAsTool: false },
  ]
  const directMcp = createExternalMcpActionToolResolver(directSwarmActions, true)
  const metaMcp = createExternalMcpActionToolResolver(
    [
      { pluginId: SWARM_PLUGIN_ID, id: 'board_post', exposeAsTool: false },
      { pluginId: SWARM_PLUGIN_ID, id: 'dispatch_worker', exposeAsTool: false },
      { pluginId: SWARM_PLUGIN_ID, id: 'close_group', exposeAsTool: false },
      ...Array.from({ length: 12 }, (_, i) => ({ pluginId: 'builtin:extra', id: `act_${i}`, exposeAsTool: false })),
    ],
    true,
  )
  const disconnectedMcp = createExternalMcpActionToolResolver(directSwarmActions, false)

  // Inactive guard before start()
  assert.deepEqual(
    await cap.buildContext({
      conversation: convs.get(10)!,
      nodeId: 'local',
      cwd: dataDir,
      isTopLevel: true,
      readOnly: false,
      mcp: directMcp,
    }),
    [],
  )
  assert.deepEqual(
    await cap.buildContext({
      conversation: convs.get(11)!,
      nodeId: 'local',
      cwd: dataDir,
      isTopLevel: false,
      readOnly: false,
      mcp: directMcp,
    }),
    [],
  )

  await serviceSpec!.start()
  try {
    // 1) Active worker -> session_open, priority 80, adapts direct / meta / disconnected
    const workerDirect = await cap.buildContext({
      conversation: convs.get(11)!,
      nodeId: 'local',
      cwd: dataDir,
      isTopLevel: false,
      readOnly: false,
      mcp: directMcp,
    })
    assert.equal(workerDirect.length, 1)
    assert.equal(workerDirect[0]!.scope, 'session_open')
    assert.equal(workerDirect[0]!.priority, 80)
    assert.ok(workerDirect[0]!.text.includes(`<active_swarm_group id="${groupId}" role="worker" name="author"`))
    assert.ok(workerDirect[0]!.text.includes('`swarm_board_post`'))
    assertNoNativeLeak(workerDirect[0]!.text)

    const workerMeta = await cap.buildContext({
      conversation: convs.get(12)!,
      nodeId: 'local',
      cwd: dataDir,
      isTopLevel: false,
      readOnly: true,
      mcp: metaMcp,
    })
    assert.equal(workerMeta.length, 1)
    assert.equal(workerMeta[0]!.scope, 'session_open')
    assert.equal(workerMeta[0]!.priority, 80)
    assert.ok(workerMeta[0]!.text.includes('helmx_action({ actionId: "builtin:swarm.board_post", ... })'))
    assert.ok(workerMeta[0]!.text.includes('readonly'))
    assert.ok(workerMeta[0]!.text.includes('Context boundary:'))
    assertNoNativeLeak(workerMeta[0]!.text)

    const workerDisconnected = await cap.buildContext({
      conversation: convs.get(11)!,
      nodeId: 'local',
      cwd: dataDir,
      isTopLevel: false,
      readOnly: false,
      mcp: disconnectedMcp,
    })
    assert.equal(workerDisconnected.length, 1)
    assert.equal(workerDisconnected[0]!.text.includes('helmx_action'), false)
    assert.equal(workerDisconnected[0]!.text.includes('swarm_board_post'), false)
    assertNoNativeLeak(workerDisconnected[0]!.text)

    // 2) Active coordinator -> turn_constraint, priority 80, concise (< 2 KiB), zero load_skill
    const coordDirect = await cap.buildContext({
      conversation: convs.get(10)!,
      nodeId: 'local',
      cwd: dataDir,
      isTopLevel: true,
      readOnly: false,
      mcp: directMcp,
    })
    assert.equal(coordDirect.length, 1)
    assert.equal(coordDirect[0]!.scope, 'turn_constraint')
    assert.equal(coordDirect[0]!.priority, 80)
    assert.ok(coordDirect[0]!.text.includes(`<active_swarm_group id="${groupId}" role="coordinator" maxWorkers="6">`))
    assert.ok(coordDirect[0]!.text.includes('`swarm_dispatch_worker`'))
    assert.ok(coordDirect[0]!.text.includes('`swarm_close_group`'))
    assert.ok(coordDirect[0]!.text.includes('`core_skills_read`'))
    assert.ok(Buffer.byteLength(coordDirect[0]!.text, 'utf8') < 2048, 'coordinator turn_constraint must stay concise within budget')
    assertNoNativeLeak(coordDirect[0]!.text)

    const coordMeta = await cap.buildContext({
      conversation: convs.get(10)!,
      nodeId: 'local',
      cwd: dataDir,
      isTopLevel: true,
      readOnly: false,
      mcp: metaMcp,
    })
    assert.equal(coordMeta.length, 1)
    assert.equal(coordMeta[0]!.scope, 'turn_constraint')
    assert.ok(coordMeta[0]!.text.includes('helmx_action({ actionId: "builtin:swarm.dispatch_worker", ... })'))
    assert.ok(coordMeta[0]!.text.includes('helmx_action({ actionId: "builtin:swarm.close_group", ... })'))
    assertNoNativeLeak(coordMeta[0]!.text)

    // 3) Archived worker and unrelated conversation -> []
    for (const cid of [13, 99] as const) {
      assert.deepEqual(
        await cap.buildContext({
          conversation: convs.get(cid)!,
          nodeId: 'local',
          cwd: dataDir,
          isTopLevel: cid === 99,
          readOnly: false,
          mcp: directMcp,
        }),
        [],
      )
    }
  } finally {
    await serviceSpec!.stop()
  }

  // Inactive after stop() -> []
  assert.deepEqual(
    await cap.buildContext({
      conversation: convs.get(10)!,
      nodeId: 'local',
      cwd: dataDir,
      isTopLevel: true,
      readOnly: false,
      mcp: directMcp,
    }),
    [],
  )
})
