/**
 * builtin:swarm external member driver (`helmx.swarm-member-driver`) unit + integration + UI tests.
 * Uses a plugin-agnostic mock `SwarmMemberDriverCapability` (zero runtime-specific hardcoding).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'vitest'
import {
  HelmxError,
  type ConversationSummary,
  type ModelCatalog,
  type PluginActionContext,
  type PluginClientContext as PluginClientContextType,
  type Profile,
} from '@helmx/protocol'
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import { makeConversationSummary } from '@helmx/test-kit'
import { CLIENT_SHARED_GLOBALS, compilePluginClientModule } from '@helmx/plugin-build'
import type { PluginClientHostPort, PluginSessionDocKey } from '@helmx/plugin-client'
import {
  SWARM_MEMBER_DRIVER_CAPABILITY_ID,
  SWARM_PLUGIN_ID,
  WORKTREE_PLUGIN_ID,
  type SwarmMemberDriverAbortOptions,
  type SwarmMemberDriverCapability,
  type SwarmMemberDriverDeliverOptions,
  type SwarmMemberDriverInspectResult,
  type SwarmMemberDriverLiveSnapshot,
  type SwarmMemberDriverSettledEvent,
  type SwarmMemberDriverSpawnRequest,
  type SwarmMemberDriverSpawnResult,
  type SwarmMemberDriverSwitchModelSpec,
} from '../src/contracts.js'
import {
  COORDINATOR_TAG,
  externalRuntimeKey,
  formatSwarmMemberPrincipal,
  resolveSwarmConfig,
  type BoardPost,
  type CollabGroupRecord,
  type CollabGroupRuntime,
  type GroupMemberState,
  type SwarmCoordinator,
} from '../src/swarm/contracts.js'
import { createSwarmDriverBridge, SWARM_EXTERNAL_WORKER_BASE_ACTIONS } from '../src/swarm/driver-bridge.js'
import { createCollabGroupRuntime } from '../src/swarm/group-store.js'
import { createGroupHandlers, createSwarmDispatchGuard } from '../src/swarm/actions-group.js'
import { createWorkerHandlers } from '../src/swarm/actions-worker.js'
import { createBoardHandlers } from '../src/swarm/actions-board.js'
import { parseBoardView } from '../src/swarm/client/board-model.ts'
import { buildSwarmPanelModel } from '../src/swarm/client/model-panel.ts'
import { buildSwarmTraySummary } from '../src/swarm/client/model-tray.ts'
import { resolveSwarmToolClickTarget, resolveSwarmToolFacts } from '../src/swarm/client/model-tool-view.ts'

interface MockExternalSession {
  executionId: string
  groupId: string
  memberName: string
  agentType: string
  nodeId: string
  cwd: string
  model: string
  thinkingLevel?: string
  status: SwarmMemberDriverLiveSnapshot['status']
  stateChangeSeq: number
  completionSeq: number
  doing: string | null
  lastError?: string
  toolCalls: SwarmMemberDriverInspectResult['toolCalls']
  thoughtSummary?: string
  outputPreview: string
  disposed: boolean
}

class MockSwarmMemberDriver implements SwarmMemberDriverCapability {
  readonly prefix: string
  readonly defaultNodeId?: string
  readonly defaultCwd?: string
  readonly sessions = new Map<string, MockExternalSession>()
  readonly spawnRequests: SwarmMemberDriverSpawnRequest[] = []
  readonly deliveries: Array<{ executionId: string; envelope: string; opts: SwarmMemberDriverDeliverOptions }> = []
  readonly abortCalls: Array<{ executionId: string; opts?: SwarmMemberDriverAbortOptions }> = []
  readonly switchModelCalls: Array<{ executionId: string; spec: SwarmMemberDriverSwitchModelSpec }> = []
  readonly disposedIds: string[] = []
  private readonly settledListeners = new Set<(event: SwarmMemberDriverSettledEvent) => void>()
  private readonly snapshotListeners = new Set<(snapshot: SwarmMemberDriverLiveSnapshot) => void>()
  private nextSeq = 1
  failNextDeliverCasOnce = false
  failNextAbortCasOnce = false
  failSpawnWith?: Error

  constructor(prefix = 'ext:', defaultNodeId?: string, defaultCwd?: string) {
    this.prefix = prefix
    if (defaultNodeId !== undefined) this.defaultNodeId = defaultNodeId
    if (defaultCwd !== undefined) this.defaultCwd = defaultCwd
  }

  supportsAgentType(agentType: string): boolean {
    return agentType.startsWith(this.prefix)
  }

  resolveDefaultTarget(agentType: string): { nodeId?: string; cwd?: string } | undefined {
    if (!this.supportsAgentType(agentType)) return undefined
    if (this.defaultNodeId === undefined && this.defaultCwd === undefined) return undefined
    return {
      ...(this.defaultNodeId !== undefined ? { nodeId: this.defaultNodeId } : {}),
      ...(this.defaultCwd !== undefined ? { cwd: this.defaultCwd } : {}),
    }
  }

  async spawn(request: SwarmMemberDriverSpawnRequest): Promise<SwarmMemberDriverSpawnResult> {
    this.spawnRequests.push(request)
    if (this.failSpawnWith) throw this.failSpawnWith
    const executionId = `ext_${this.nextSeq++}`
    const session: MockExternalSession = {
      executionId,
      groupId: request.groupId,
      memberName: request.memberName,
      agentType: request.agentType,
      nodeId: request.nodeId,
      cwd: request.cwd,
      model: request.model ?? 'mock-model-v1',
      ...(request.effort ? { thinkingLevel: request.effort } : {}),
      status: 'idle',
      stateChangeSeq: 1,
      completionSeq: 0,
      doing: null,
      toolCalls: [],
      outputPreview: '',
      disposed: false,
    }
    this.sessions.set(executionId, session)
    return {
      executionId,
      nodeId: session.nodeId,
      cwd: session.cwd,
      model: session.model,
      ...(session.thinkingLevel ? { thinkingLevel: session.thinkingLevel } : {}),
    }
  }

  getLiveSnapshot(executionId: string): SwarmMemberDriverLiveSnapshot | undefined {
    const s = this.sessions.get(executionId)
    if (!s || s.disposed) return undefined
    return {
      executionId: s.executionId,
      status: s.status,
      stateChangeSeq: s.stateChangeSeq,
      completionSeq: s.completionSeq,
      model: s.model,
      ...(s.thinkingLevel !== undefined ? { thinkingLevel: s.thinkingLevel } : {}),
      doing: s.doing,
      ...(s.lastError !== undefined ? { lastError: s.lastError } : {}),
    }
  }

  async deliverInput(executionId: string, envelope: string, opts: SwarmMemberDriverDeliverOptions): Promise<void> {
    const s = this.sessions.get(executionId)
    if (!s || s.disposed) throw new HelmxError('not_found', `execution ${executionId} missing`, 404)
    if (this.failNextDeliverCasOnce) {
      this.failNextDeliverCasOnce = false
      s.stateChangeSeq += 1
      throw new HelmxError('state_seq_conflict', 'stale stateChangeSeq on deliverInput', 409)
    }
    if (opts.expectedStateSeq !== undefined && opts.expectedStateSeq !== s.stateChangeSeq) {
      throw new HelmxError('state_seq_conflict', `expected ${opts.expectedStateSeq} got ${s.stateChangeSeq}`, 409)
    }
    this.deliveries.push({ executionId, envelope, opts })
    s.status = 'working'
    s.doing = 'Executing external turn'
    s.stateChangeSeq += 1
    this.emitSnapshot(s)
  }

  async abort(executionId: string, opts?: SwarmMemberDriverAbortOptions): Promise<void> {
    const s = this.sessions.get(executionId)
    if (!s || s.disposed) throw new HelmxError('not_found', `execution ${executionId} missing`, 404)
    this.abortCalls.push({ executionId, ...(opts ? { opts } : {}) })
    if (this.failNextAbortCasOnce) {
      this.failNextAbortCasOnce = false
      s.stateChangeSeq += 1
      throw new HelmxError('state_seq_conflict', 'stale stateChangeSeq on abort', 409)
    }
    if (opts?.expectedStateSeq !== undefined && opts.expectedStateSeq !== s.stateChangeSeq) {
      throw new HelmxError('state_seq_conflict', `expected ${opts.expectedStateSeq} got ${s.stateChangeSeq}`, 409)
    }
    // Simulate async turn settlement after abort
    queueMicrotask(() => {
      this.settleTurn(executionId, 'aborted', '')
    })
  }

  async switchModel(executionId: string, spec: SwarmMemberDriverSwitchModelSpec): Promise<{ model: string; thinkingLevel?: string }> {
    const s = this.sessions.get(executionId)
    if (!s || s.disposed) throw new HelmxError('not_found', `execution ${executionId} missing`, 404)
    this.switchModelCalls.push({ executionId, spec })
    s.model = spec.model
    if (spec.effort !== undefined) s.thinkingLevel = spec.effort
    s.stateChangeSeq += 1
    this.emitSnapshot(s)
    return { model: s.model, ...(s.thinkingLevel !== undefined ? { thinkingLevel: s.thinkingLevel } : {}) }
  }

  async dispose(executionId: string): Promise<void> {
    const s = this.sessions.get(executionId)
    if (s) s.disposed = true
    this.disposedIds.push(executionId)
  }

  async inspect(executionId: string): Promise<SwarmMemberDriverInspectResult> {
    const s = this.sessions.get(executionId)
    if (!s || s.disposed) throw new HelmxError('not_found', `execution ${executionId} not found`, 404)
    return {
      executionId: s.executionId,
      agentType: s.agentType,
      nodeId: s.nodeId,
      cwd: s.cwd,
      model: s.model,
      ...(s.thinkingLevel !== undefined ? { thinkingLevel: s.thinkingLevel } : {}),
      status: s.status,
      doing: s.doing,
      completionSeq: s.completionSeq,
      stateChangeSeq: s.stateChangeSeq,
      toolCalls: [...s.toolCalls],
      ...(s.thoughtSummary !== undefined ? { thoughtSummary: s.thoughtSummary } : {}),
      outputPreview: s.outputPreview,
      usage: { inputTokens: 1200, outputTokens: 340, cacheReadTokens: 800, totalTokens: 2340 },
      ...(s.lastError !== undefined ? { lastError: s.lastError } : {}),
      updatedAt: 5_000,
    }
  }

  onSettled(listener: (event: SwarmMemberDriverSettledEvent) => void): () => void {
    this.settledListeners.add(listener)
    return () => { this.settledListeners.delete(listener) }
  }

  onSnapshotChange(listener: (snapshot: SwarmMemberDriverLiveSnapshot) => void): () => void {
    this.snapshotListeners.add(listener)
    return () => { this.snapshotListeners.delete(listener) }
  }

  settleTurn(
    executionId: string,
    outcome: SwarmMemberDriverSettledEvent['outcome'],
    lastReplySummary: string,
    error?: string,
  ): void {
    const s = this.sessions.get(executionId)
    if (!s || s.disposed) return
    s.status = outcome === 'failed' ? 'error' : 'idle'
    s.doing = null
    if (error !== undefined) s.lastError = error
    s.completionSeq += 1
    s.stateChangeSeq += 1
    if (lastReplySummary) s.outputPreview = lastReplySummary
    this.emitSnapshot(s)
    const event: SwarmMemberDriverSettledEvent = {
      executionId: s.executionId,
      groupId: s.groupId,
      memberName: s.memberName,
      completionSeq: s.completionSeq,
      stateChangeSeq: s.stateChangeSeq,
      outcome,
      ...(error !== undefined ? { error } : {}),
      lastReplySummary,
    }
    for (const listener of this.settledListeners) listener(event)
  }

  private emitSnapshot(s: MockExternalSession): void {
    const snap = this.getLiveSnapshot(s.executionId)
    if (!snap) return
    for (const listener of this.snapshotListeners) listener(snap)
  }
}

interface TestHarnessOptions {
  driver?: MockSwarmMemberDriver
  modelCatalog?: ModelCatalog
  maxPeerHopsWithoutCoordinator?: number
  worktreeDirty?: boolean
  worktreeUnmergedCommits?: number
  strictRemoteCwd?: boolean
  restrictToCwd?: string
}

function createSwarmExternalHarness(dataDir: string, options: TestHarnessOptions = {}) {
  const driver = options.driver ?? new MockSwarmMemberDriver('ext:')
  const resolveSpawnTargetCalls: Array<{ profileId?: string; requestNodeId?: string; requestCwd?: string }> = []
  const convs = new Map<number, ConversationSummary>([
    [1, makeConversationSummary({ id: 1, title: 'Coord', profileId: 'coder-profile', nodeId: 'local', cwd: dataDir, status: 'idle', tags: [COORDINATOR_TAG] })],
  ])
  const profiles = new Map<string, Profile>([
    [
      'coder-profile',
      {
        id: 'coder-profile',
        name: 'Coder',
        model: 'faux/faux-1',
        skills: ['notes', 'swarm', 'secret-ops'],
      } as Profile,
    ],
  ])
  const worktrees = new Map<string, { id: string; path: string; branch: string; nodeId: string; holdId?: string; dirty: boolean; unmerged: number; cleaned: boolean }>()
  const worktreeCalls: Array<{ actionId: string; input: Record<string, unknown> }> = []
  const deliveredReports: Array<{ conversationId: number; text: string }> = []
  const errors: Array<{ title: string; detail: unknown }> = []
  const docState = new Map<string, unknown>()
  const sessionState = new Map<number, unknown>()
  const locks = new Map<string, Promise<void>>()
  const settlingWorkers = new Map<string, number>()
  const settledCompletionSeq = new Map<string, number>()
  const settleWaiters = new Map<string, Set<() => void>>()
  let active = true
  let nextWorktreeSeq = 1
  let nextConvId = 20

  const notifySettleWaiters = (memberKey: string): void => {
    const set = settleWaiters.get(memberKey)
    if (!set) return
    settleWaiters.delete(memberKey)
    for (const wake of set) wake()
  }

  const fakeCtx = {
    pluginId: SWARM_PLUGIN_ID,
    dataDir,
    consume: (capId: string) =>
      capId === SWARM_MEMBER_DRIVER_CAPABILITY_ID
        ? [{ pluginId: 'ext:mock-runtime', impl: driver }]
        : [],
    doc: <T>(name: string, initial: T) => ({
      get: () => (docState.get(name) as T) ?? initial,
      set: (val: T) => { docState.set(name, val) },
      update: (fn: (cur: T) => T) => { docState.set(name, fn((docState.get(name) as T) ?? initial)) },
      flush: async () => {},
    }),
    sessionDoc: <T>(_name: string, initial: T) => ({
      get: (cid: number) => (sessionState.get(cid) as T) ?? initial,
      set: (cid: number, val: T) => { sessionState.set(cid, val) },
      update: () => {},
      delete: (cid: number) => { sessionState.delete(cid) },
      listConversationIds: () => [...sessionState.keys()],
      flush: async () => {},
    }),
    host: {
      isClosing: false,
      redact: (t: string) => t,
      manageConversation: () => () => {},
      listConversations: () => [...convs.values()],
      getConversation: (id: number) => {
        const found = convs.get(id)
        if (!found) throw new HelmxError('not_found', `conv ${id} not found`, 404)
        return found
      },
      getConversationOwnership: () => 'human' as const,
      createConversation: async (init: Record<string, unknown>) => {
        const id = nextConvId++
        const created = makeConversationSummary({
          id,
          title: String(init['title'] ?? `Conv ${id}`),
          profileId: String(init['profileId'] ?? 'coder-profile'),
          nodeId: String(init['nodeId'] ?? 'local'),
          cwd: String(init['cwd'] ?? dataDir),
          tags: (init['tags'] as string[] | undefined) ?? [],
          model: String(init['model'] ?? 'faux/faux-1'),
        })
        convs.set(id, created)
        return created
      },
      updateConversation: async (id: number, patch: Record<string, unknown>) => {
        const cur = convs.get(id)
        if (!cur) throw new HelmxError('not_found', `conv ${id} not found`, 404)
        const next = { ...cur, ...patch } as ConversationSummary
        convs.set(id, next)
        return next
      },
      profiles: {
        get: async (id: string) => profiles.get(id),
      },
      ...(options.modelCatalog !== undefined
        ? { listModels: async () => options.modelCatalog! }
        : {}),
      skills: {
        list: async () => [
          { id: 'notes', name: 'Notes', description: 'Notes skill', managedByPlugin: 'builtin:notes' },
          { id: 'swarm', name: 'Swarm', description: 'Swarm skill', managedByPlugin: SWARM_PLUGIN_ID },
          { id: 'secret-ops', name: 'Secret Ops', description: 'Creds test skill', managedByPlugin: 'builtin:secret-test' },
        ],
      },
      listPlugins: () => [
        { id: 'builtin:notes', enabled: true, status: 'active' },
        { id: SWARM_PLUGIN_ID, enabled: true, status: 'active' },
        { id: 'builtin:secret-test', enabled: true, status: 'active' },
      ],
      listActions: () => [
        { pluginId: 'builtin:notes', id: 'list', description: 'List notes', visibility: 'public', inputSchema: {}, outputSchema: {} },
        { pluginId: 'builtin:notes', id: 'save', description: 'Save note', visibility: 'public', inputSchema: {}, outputSchema: {} },
        { pluginId: 'builtin:notes', id: 'ui_helper', description: 'UI only', visibility: 'ui', inputSchema: {}, outputSchema: {} },
        { pluginId: 'builtin:notes', id: 'internal_sync', description: 'Internal', visibility: 'internal', inputSchema: {}, outputSchema: {} },
        { pluginId: SWARM_PLUGIN_ID, id: 'dispatch_worker', description: 'Should never leak to worker', visibility: 'public', inputSchema: {}, outputSchema: {} },
        { pluginId: SWARM_PLUGIN_ID, id: 'close_group', description: 'Should never leak to worker', visibility: 'public', inputSchema: {}, outputSchema: {} },
        { pluginId: 'builtin:secret-test', id: 'credentials.read', description: 'Blacklisted credentials', visibility: 'public', inputSchema: {}, outputSchema: {} },
        { pluginId: 'builtin:secret-test', id: 'asks.answer', description: 'Blacklisted ask answer', visibility: 'public', inputSchema: {}, outputSchema: {} },
        { pluginId: 'builtin:secret-test', id: 'asks.cancel', description: 'Blacklisted ask cancel', visibility: 'public', inputSchema: {}, outputSchema: {} },
        { pluginId: 'builtin:secret-test', id: 'ping', description: 'Safe public op', visibility: 'public', inputSchema: {}, outputSchema: {} },
      ],
      nodeIpc: { isOnline: () => true },
      executionEnv: () => ({ fileInfo: async () => ({ ok: true, value: { kind: 'directory' } }) }),
      resolveSpawnTarget: async (req: { profileId?: string; requestNodeId?: string; requestCwd?: string }) => {
        resolveSpawnTargetCalls.push(req)
        const nodeId = req.requestNodeId ?? 'local'
        if (
          options.restrictToCwd &&
          req.requestCwd !== undefined &&
          req.requestCwd !== options.restrictToCwd &&
          !req.requestCwd.startsWith(`${options.restrictToCwd}/`)
        ) {
          throw new HelmxError(
            'path_outside_workspace',
            `cwd '${req.requestCwd}' escapes restricted workspace '${options.restrictToCwd}'`,
            403,
          )
        }
        if (options.strictRemoteCwd && nodeId !== 'local' && req.requestCwd === undefined) {
          const isExternalRuntime = typeof req.profileId === 'string' && req.profileId.includes(':')
          throw new HelmxError(
            'validation_error',
            isExternalRuntime
              ? `spawn targets remote node '${nodeId}' without a cwd (request.cwd, runtime default cwd, and same-node parent cwd are all unavailable; specify cwd explicitly)`
              : `spawn targets remote node '${nodeId}' without a cwd (request.cwd, compatible Profile.cwd, and same-node parent cwd are all unavailable; specify cwd explicitly)`,
            400,
            { nodeId },
          )
        }
        return {
          nodeId,
          sourceCwd: req.requestCwd ?? dataDir,
          parentCwd: dataDir,
        }
      },
      withFileLock: async <T>(lockPath: string, fn: () => Promise<T>): Promise<T> => {
        const prev = locks.get(lockPath) ?? Promise.resolve()
        const run = prev.then(fn, fn)
        locks.set(lockPath, run.then(() => undefined, () => undefined))
        return run
      },
      atomicWriteFile: async (filePath: string, content: string) => {
        mkdirSync(dirname(filePath), { recursive: true })
        writeFileSync(filePath, content, 'utf8')
      },
      deliverAgentReport: async (conversationId: number, text: string) => {
        deliveredReports.push({ conversationId, text })
      },
      invokeAction: async (pluginId: string, actionId: string, input: Record<string, unknown>) => {
        if (pluginId === WORKTREE_PLUGIN_ID) {
          worktreeCalls.push({ actionId, input })
          if (actionId === 'acquire_worktree') {
            const id = `local:${dataDir}/wt-${nextWorktreeSeq++}`
            const path = `${dataDir}/wt-${nextWorktreeSeq}`
            const branch = `helmx/wt-${nextWorktreeSeq}`
            const hold = input['hold'] as { holdId?: string } | undefined
            worktrees.set(id, {
              id, path, branch, nodeId: String(input['requestNodeId'] ?? 'local'),
              ...(hold?.holdId ? { holdId: hold.holdId } : {}),
              dirty: options.worktreeDirty === true,
              unmerged: options.worktreeUnmergedCommits ?? 0,
              cleaned: false,
            })
            return { worktreeId: id, path, branch, baseCommit: 'abc123', nodeId: String(input['requestNodeId'] ?? 'local') }
          }
          if (actionId === 'inspect_worktree') {
            const wt = worktrees.get(String(input['worktreeId']))
            if (!wt) throw new HelmxError('not_found', 'worktree not found', 404)
            return {
              record: { id: wt.id, nodeId: wt.nodeId, repoRoot: dataDir, path: wt.path, branch: wt.branch, baseCommit: 'abc123', dirtySource: false, parentConversationId: 1, origin: 'native', status: wt.cleaned ? 'removed' : 'active', createdAt: 1000 },
              exists: !wt.cleaned,
              currentBranch: wt.branch,
              commitsAhead: wt.unmerged,
              unmergedCommits: wt.unmerged,
              diffBase: 'baseCommit',
              scope: 'all',
              commits: [],
              commitsTruncated: false,
              summary: { dirtyFileCount: wt.dirty ? 1 : 0, additions: wt.dirty ? 5 : 0, deletions: 0, fileCount: wt.dirty ? 1 : 0 },
              files: wt.dirty ? [{ path: 'src/index.ts', status: 'modified', additions: 5, deletions: 0 }] : [],
              filesTruncated: false,
            }
          }
          if (actionId === 'release_worktree_hold') {
            const wt = worktrees.get(String(input['worktreeId']))
            if (wt) delete wt.holdId
            return { released: true }
          }
          if (actionId === 'cleanup_worktree') {
            const wt = worktrees.get(String(input['worktreeId']))
            if (wt) {
              delete wt.holdId
              wt.cleaned = true
            }
            return { removed: true }
          }
        }
        return {}
      },
    },
  } as never

  const docs = {
    index: { get: () => docState.get('index') ?? { workers: [], groups: [] }, set: (v: unknown) => docState.set('index', v), update: () => {}, flush: async () => {} },
    boardBadges: { get: () => docState.get('board-badges') ?? { byConversation: {} }, set: (v: unknown) => docState.set('board-badges', v), update: () => {}, flush: async () => {} },
    boardView: { get: (cid: number) => sessionState.get(cid) ?? null, set: (cid: number, v: unknown) => sessionState.set(cid, v), update: () => {}, delete: (cid: number) => sessionState.delete(cid), listConversationIds: () => [...sessionState.keys()], flush: async () => {} },
  }

  let coordinatorRef!: SwarmCoordinator
  let groupsRuntime!: CollabGroupRuntime

  const pendingSettledPromises: Promise<void>[] = []
  const drivers = createSwarmDriverBridge(fakeCtx, {
    onSettled(event) {
      const group = groupsRuntime.getGroup(event.groupId)
      const member = group?.members.find((m) => m.name === event.memberName && m.executionId === event.executionId && m.lifecycle === 'active')
      const memberKey = externalRuntimeKey(event.executionId)
      if (!group || !member) {
        settledCompletionSeq.set(memberKey, event.completionSeq)
        notifySettleWaiters(memberKey)
        return
      }
      settlingWorkers.set(memberKey, (settlingWorkers.get(memberKey) ?? 0) + 1)
      const p = groupsRuntime
        .onMemberTurnSettled({
          groupId: group.id,
          memberName: member.name,
          memberKey,
          executionId: event.executionId,
          completionSeq: event.completionSeq,
          outcome: event.outcome,
          ...(event.error !== undefined ? { error: event.error } : {}),
          lastReplySummary: event.lastReplySummary,
        })
        .finally(() => {
          const rem = (settlingWorkers.get(memberKey) ?? 1) - 1
          if (rem === 0) settlingWorkers.delete(memberKey)
          else settlingWorkers.set(memberKey, rem)
          settledCompletionSeq.set(memberKey, event.completionSeq)
          notifySettleWaiters(memberKey)
          groupsRuntime.syncCoordinatorProjection(group.coordinatorConversationId)
        })
      pendingSettledPromises.push(p)
    },
    onSnapshotChange(snapshot) {
      groupsRuntime.onExternalSnapshotChange(snapshot.executionId)
      notifySettleWaiters(externalRuntimeKey(snapshot.executionId))
    },
  })

  groupsRuntime = createCollabGroupRuntime(fakeCtx, () => coordinatorRef)

  const readMemberRuntime: SwarmCoordinator['readMemberRuntime'] = (member) => {
    if (member.driver === 'external' || member.executionId !== undefined) return drivers.readExternalRuntime(member)
    const s = member.conversationId !== undefined ? convs.get(member.conversationId) : undefined
    if (!s) return undefined
    return {
      status: s.status,
      ...(s.stateChangeSeq !== undefined ? { stateChangeSeq: s.stateChangeSeq } : {}),
      completionSeq: s.completionSeq,
      model: s.model,
    }
  }

  coordinatorRef = {
    isActive: () => active,
    isShutdown: () => !active,
    getConfig: () => resolveSwarmConfig(options.maxPeerHopsWithoutCoordinator !== undefined ? { maxPeerHopsWithoutCoordinator: options.maxPeerHopsWithoutCoordinator } : {}),
    getDocs: () => docs as never,
    readIndex: () => (docState.get('index') as never) ?? { workers: [], groups: [] },
    writeIndex: (next) => { docState.set('index', next); return next },
    readConversationOrUndefined: (id) => (id !== undefined ? convs.get(id) : undefined),
    readMemberRuntime,
    drivers,
    reportError: (title, detail) => { errors.push({ title, detail }) },
    enqueueDispatch: async <T>(_key: string, fn: () => Promise<T>) => fn(),
    track: async <T>(_label: string, fn: () => Promise<T> | T) => fn(),
    noteTurnSettled: (key, seq) => { settledCompletionSeq.set(key, seq); notifySettleWaiters(key) },
    waitForWorkerSettled: async (input) => {
      const deadline = Date.now() + (input.timeoutMs ?? 2_000)
      while (Date.now() < deadline) {
        const m = groupsRuntime.getGroup(input.groupId)?.members.find((i) => i.name === input.memberName)
        const rt = m ? readMemberRuntime(m) : undefined
        const busy =
          (rt !== undefined && (rt.status === 'working' || rt.status === 'blocked')) ||
          settlingWorkers.has(input.memberKey) ||
          groupsRuntime.hasInflightWakeup(input.groupId, input.memberName)
        const seqOk = input.minCompletionSeq === undefined || (settledCompletionSeq.get(input.memberKey) ?? -1) >= input.minCompletionSeq
        if (!busy && seqOk) return true
        if (groupsRuntime.hasInflightWakeup(input.groupId, input.memberName)) {
          await groupsRuntime.awaitInflightWakeup(input.groupId, input.memberName)
          continue
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 20)
          let set = settleWaiters.get(input.memberKey)
          if (!set) settleWaiters.set(input.memberKey, (set = new Set()))
          set.add(() => { clearTimeout(timer); resolve() })
        })
      }
      return false
    },
    groups: groupsRuntime,
    settlingWorkers,
  }

  drivers.syncSubscriptions()
  const guard = createSwarmDispatchGuard()
  const groupHandlers = createGroupHandlers(fakeCtx, coordinatorRef, guard)
  const workerHandlers = createWorkerHandlers(fakeCtx, coordinatorRef, guard)
  const boardHandlers = createBoardHandlers(fakeCtx, coordinatorRef)

  const flushSettled = async (): Promise<void> => {
    while (pendingSettledPromises.length > 0) {
      const batch = pendingSettledPromises.splice(0)
      await Promise.all(batch)
    }
  }

  return {
    driver,
    profiles,
    coordinator: coordinatorRef,
    groups: groupsRuntime,
    groupHandlers,
    workerHandlers,
    boardHandlers,
    worktrees,
    worktreeCalls,
    resolveSpawnTargetCalls,
    deliveredReports,
    errors,
    sessionState,
    flushSettled,
    cleanup() {
      active = false
      drivers.stop()
    },
  }
}

test('swarm-external-driver: dispatch validation, forkFrom rejection, allowActions synthesis, worktree hold, and brief envelope', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-swarm-ext-1-'))
  const h = createSwarmExternalHarness(dataDir)
  t.onTestFinished(() => {
    h.cleanup()
    rmSync(dataDir, { recursive: true, force: true })
  })

  const { groupId } = await h.groupHandlers.createGroup({ title: 'Heterogeneous Squad', objective: 'Ship Phase 2' }, 1)

  // Invalid agentType syntax -> 400 validation_error
  await assert.rejects(
    () => h.workerHandlers.dispatchWorker({ groupId, name: 'bad1', prompt: 'hi', agentType: 'tier/fast' }, 1),
    (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
  )

  // External agentType + forkFrom -> 400 unsupported_runtime
  await assert.rejects(
    () => h.workerHandlers.dispatchWorker({ groupId, name: 'bad2', prompt: 'hi', agentType: 'ext:coder', forkFrom: 'coordinator' }, 1),
    (err: unknown) => err instanceof HelmxError && err.code === 'unsupported_runtime' && err.status === 400,
  )

  // Unclaimed external agentType -> 400 unsupported_runtime
  await assert.rejects(
    () => h.workerHandlers.dispatchWorker({ groupId, name: 'bad3', prompt: 'hi', agentType: 'unknown:agent' }, 1),
    (err: unknown) => err instanceof HelmxError && err.code === 'unsupported_runtime' && err.status === 400,
  )

  // Valid external dispatch with isolation: 'worktree'
  const dispatched = await h.workerHandlers.dispatchWorker(
    {
      groupId,
      name: 'coder',
      prompt: 'Implement external driver',
      agentType: 'ext:coder',
      isolation: 'worktree',
      model: 'mock-pro',
      effort: 'high',
    },
    1,
  )

  assert.equal(dispatched.driver, 'external')
  assert.equal(dispatched.agentType, 'ext:coder')
  assert.equal(dispatched.workerConversationId, undefined)
  assert.ok(dispatched.executionId)
  assert.ok(dispatched.worktreeId)

  // acquire_worktree must NOT pass conversationId (so coordinator isn't locked), and must attach ManagedWorktreeHold
  const acquireCall = h.worktreeCalls.find((c) => c.actionId === 'acquire_worktree')
  assert.ok(acquireCall !== undefined)
  assert.equal('conversationId' in acquireCall!.input, false, 'external member acquire_worktree must omit conversationId')
  assert.equal(acquireCall!.input['parentConversationId'], 1)
  assert.equal((acquireCall!.input['hold'] as { holdId: string }).holdId, `${groupId}:coder`)

  // Verify spawn request principal, allowActions whitelist, and systemSection
  assert.equal(h.driver.spawnRequests.length, 1)
  const spawnReq = h.driver.spawnRequests[0]!
  assert.equal(spawnReq.principal, formatSwarmMemberPrincipal(groupId, 'coder'))
  assert.match(spawnReq.systemSection ?? '', /<active_swarm_group[^>]*role="worker"[^>]*name="coder"/)
  for (const baseAction of SWARM_EXTERNAL_WORKER_BASE_ACTIONS) {
    assert.ok(spawnReq.allowActions.includes(baseAction), `missing base action ${baseAction}`)
  }
  assert.ok(spawnReq.allowActions.includes('builtin:notes.list'))
  assert.ok(spawnReq.allowActions.includes('builtin:notes.save'))
  assert.ok(spawnReq.allowActions.includes('builtin:secret-test.ping'))
  // Permanently excluded: ui, internal, credentials.*, asks.answer, asks.cancel, non-worker swarm actions
  assert.equal(spawnReq.allowActions.includes('builtin:notes.ui_helper'), false)
  assert.equal(spawnReq.allowActions.includes('builtin:notes.internal_sync'), false)
  assert.equal(spawnReq.allowActions.includes('builtin:swarm.dispatch_worker'), false)
  assert.equal(spawnReq.allowActions.includes('builtin:swarm.close_group'), false)
  assert.equal(spawnReq.allowActions.includes('builtin:secret-test.credentials.read'), false)
  assert.equal(spawnReq.allowActions.includes('builtin:secret-test.asks.answer'), false)
  assert.equal(spawnReq.allowActions.includes('builtin:secret-test.asks.cancel'), false)

  // Initial brief delivered via deliverInput embeds BOTH <active_swarm_group> and <swarm_board_wakeup>
  assert.equal(h.driver.deliveries.length, 1)
  const briefDelivery = h.driver.deliveries[0]!
  assert.equal(briefDelivery.executionId, dispatched.executionId)
  assert.match(briefDelivery.envelope, /<active_swarm_group[^>]*name="coder"/)
  assert.match(briefDelivery.envelope, /<swarm_board_wakeup[^>]*worker="coder"/)
  assert.match(briefDelivery.envelope, /Implement external driver/)
  assert.equal(briefDelivery.opts.expectedStateSeq, 1)
  assert.equal(briefDelivery.opts.principal, formatSwarmMemberPrincipal(groupId, 'coder'))

  // Native worker cannot forkFrom an external peer
  await assert.rejects(
    () => h.workerHandlers.dispatchWorker({ groupId, name: 'native-fork', prompt: 'hi', forkFrom: 'coder' }, 1),
    (err: unknown) => err instanceof HelmxError && err.code === 'unsupported_runtime' && err.status === 400,
  )
})

test('swarm-external-driver: callerPrincipal board auth, peer handoff with CAS retry, silent-exit nudge, and circuit breaker', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-swarm-ext-2-'))
  const h = createSwarmExternalHarness(dataDir, { maxPeerHopsWithoutCoordinator: 2 })
  t.onTestFinished(() => {
    h.cleanup()
    rmSync(dataDir, { recursive: true, force: true })
  })

  const { groupId } = await h.groupHandlers.createGroup({ title: 'Peer Handoff Squad' }, 1)
  const coder = await h.workerHandlers.dispatchWorker({ groupId, name: 'coder', prompt: 'Write feature', agentType: 'ext:coder' }, 1)
  const reviewer = await h.workerHandlers.dispatchWorker({ groupId, name: 'reviewer', prompt: 'Stand by for review', agentType: 'ext:reviewer' }, 1)

  const coderPrincipal = formatSwarmMemberPrincipal(groupId, 'coder')
  const reviewerPrincipal = formatSwarmMemberPrincipal(groupId, 'reviewer')

  // Cross-group spoofing & forged principal & coordinator-only actions blocked with 403
  await assert.rejects(
    () => h.boardHandlers.boardPost({ groupId: 'grp_other', to: ['reviewer'], kind: 'handoff', body: 'spoof' }, undefined, undefined, undefined, coderPrincipal),
    (err: unknown) => err instanceof HelmxError && err.code === 'conversation_scope_violation' && err.status === 403,
  )
  await assert.rejects(
    () => h.boardHandlers.boardPost({ groupId, to: ['reviewer'], kind: 'handoff', body: 'spoof' }, undefined, undefined, undefined, 'plugin:other:foo:bar'),
    (err: unknown) => err instanceof HelmxError && err.code === 'conversation_scope_violation' && err.status === 403,
  )
  await assert.rejects(
    () => h.workerHandlers.dispatchWorker({ groupId, name: 'rogue', prompt: 'hi' }, undefined, undefined, undefined, coderPrincipal),
    (err: unknown) => err instanceof HelmxError && err.code === 'conversation_scope_violation' && err.status === 403,
  )

  // Reviewer exits silently without posting to the board -> silent-exit nudge fires!
  h.driver.settleTurn(reviewer.executionId!, 'completed', 'Forgot to call board_post.')
  await h.flushSettled()
  const nudgeDelivery = h.driver.deliveries.find((d) => d.executionId === reviewer.executionId && d.opts.requestId.startsWith('swarm-nudge:'))
  assert.ok(nudgeDelivery !== undefined, 'external member silent exit must trigger Swarm silent-exit nudge')
  assert.match(nudgeDelivery!.envelope, /swarm_board_post/)
  // Reviewer answers nudge by posting done to coordinator and settles
  await h.boardHandlers.boardPost({ to: ['coordinator'], kind: 'done', wake: false, refs: [reviewer.postSeq], body: 'Ready for handoffs' }, undefined, undefined, undefined, reviewerPrincipal)
  h.driver.settleTurn(reviewer.executionId!, 'completed', 'Posted ready.')
  await h.flushSettled()

  // Authenticated external board_read / board_status / inspect_worker via callerPrincipal
  const readRes = await h.boardHandlers.boardRead({}, undefined, coderPrincipal)
  assert.equal(readRes.groupId, groupId)
  assert.ok(readRes.posts.length >= 2)
  const statusRes = await h.boardHandlers.boardStatus({}, undefined, coderPrincipal)
  assert.equal(statusRes.group.id, groupId)

  // Peer handoff: coder -> reviewer with transient CAS state_seq_conflict retry!
  h.driver.failNextDeliverCasOnce = true
  const handoffPost = await h.boardHandlers.boardPost(
    { to: ['reviewer'], kind: 'handoff', refs: [coder.postSeq], body: 'Please review patch' },
    undefined,
    undefined,
    undefined,
    coderPrincipal,
  )
  assert.equal(handoffPost.post.from, 'coder')
  await h.groups.awaitInflightWakeup(groupId, 'reviewer')
  const reviewerWakeups = h.driver.deliveries.filter((d) => d.executionId === reviewer.executionId && d.envelope.includes('Please review patch'))
  assert.equal(reviewerWakeups.length, 1, 'CAS retry must deliver peer handoff wakeup cleanly')
  assert.match(reviewerWakeups[0]!.envelope, /<active_swarm_group[^>]*name="reviewer"/)

  // Settle coder & reviewer, then trip maxPeerHopsWithoutCoordinator (=2) circuit breaker on 3rd consecutive peer hop
  h.driver.settleTurn(coder.executionId!, 'completed', 'Handed off.')
  await h.flushSettled()
  await h.boardHandlers.boardPost({ to: ['coder'], kind: 'review', body: 'Hop 2: fix lint' }, undefined, undefined, undefined, reviewerPrincipal)
  h.driver.settleTurn(reviewer.executionId!, 'completed', 'Reviewed.')
  await h.flushSettled()
  await h.boardHandlers.boardPost({ to: ['reviewer'], kind: 'handoff', body: 'Hop 3: trips breaker' }, undefined, undefined, undefined, coderPrincipal)

  const posts = h.groups.getPosts(groupId)
  const breaker = posts.find((p) => p.from === 'system' && p.kind === 'blocker' && p.body.includes('circuit breaker tripped'))
  assert.ok(breaker !== undefined, 'consecutive external peer handoffs must trip Swarm circuit breaker')
})

test('swarm-external-driver: abort with CAS retry, switchModel (live + restart), inspect, and archive/close worktree guards + dispose', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-swarm-ext-3-'))
  const h = createSwarmExternalHarness(dataDir, { worktreeDirty: true, worktreeUnmergedCommits: 1 })
  t.onTestFinished(() => {
    h.cleanup()
    rmSync(dataDir, { recursive: true, force: true })
  })

  const { groupId } = await h.groupHandlers.createGroup({ title: 'Lifecycle Squad' }, 1)
  const worker = await h.workerHandlers.dispatchWorker(
    { groupId, name: 'builder', prompt: 'Build module', agentType: 'ext:builder', isolation: 'worktree' },
    1,
  )
  const execId = worker.executionId!
  const session = h.driver.sessions.get(execId)!
  session.toolCalls.push({ id: 'tc_1', name: 'bash', status: 'completed', title: 'pnpm test' })
  session.thoughtSummary = 'Checked test suite and updated parser.'
  session.outputPreview = 'All 12 unit tests pass.'

  // Inspect active external member (both coordinator and via inspect_worker)
  const inspected = await h.workerHandlers.inspectWorker({ groupId, name: 'builder' }, 1)
  assert.equal(inspected.driver, 'external')
  assert.equal(inspected.agentType, 'ext:builder')
  assert.equal(inspected.executionId, execId)
  assert.equal(inspected.conversationId, undefined)
  assert.equal(inspected.toolCalls?.length, 1)
  assert.equal(inspected.thoughtSummary, 'Checked test suite and updated parser.')
  assert.equal(inspected.outputPreview, 'All 12 unit tests pass.')
  assert.equal(inspected.usage?.totalTokens, 2340)

  // Archive while working -> 409 swarm_worker_busy (and must NOT dispose)
  await assert.rejects(
    () => h.workerHandlers.archiveWorker({ groupId, name: 'builder' }, 1),
    (err: unknown) => err instanceof HelmxError && err.code === 'swarm_worker_busy' && err.status === 409,
  )
  assert.equal(h.driver.disposedIds.length, 0)

  // switch_worker_model with restart: true -> aborts with CAS retry, waits settle, switches model, posts brief
  h.driver.failNextAbortCasOnce = true
  const switched = await h.workerHandlers.switchWorkerModel(
    { groupId, name: 'builder', model: 'mock-ultra', effort: 'max', restart: true },
    1,
  )
  assert.equal(switched.executionId, execId)
  assert.equal(switched.model, 'mock-ultra')
  assert.equal(switched.effort, 'max')
  assert.equal(switched.appliedMode, 'restarted')
  assert.ok(switched.postSeq !== undefined)
  assert.equal(h.driver.abortCalls.length, 2, 'transient CAS conflict on abort must retry once')
  assert.equal(h.driver.switchModelCalls.length, 1)

  // Abort active restarted turn
  const aborted = await h.workerHandlers.abortWorker({ groupId, name: 'builder' }, 1)
  assert.equal(aborted.aborted, true)
  assert.equal(aborted.settled, true)
  assert.equal(aborted.executionId, execId)

  // Unmerged/dirty worktree blocks archive_worker (409 swarm_worktree_unmerged) WITHOUT disposing session!
  await assert.rejects(
    () => h.workerHandlers.archiveWorker({ groupId, name: 'builder' }, 1),
    (err: unknown) => err instanceof HelmxError && err.code === 'swarm_worktree_unmerged' && err.status === 409,
  )
  assert.equal(h.driver.disposedIds.length, 0, 'failed unmerged worktree guard must not prematurely dispose external member')

  // Archive with keepWorktree: true -> disposes execution AND releases hold while retaining branch
  const archived = await h.workerHandlers.archiveWorker({ groupId, name: 'builder', keepWorktree: true }, 1)
  assert.equal(archived.archived, true)
  assert.equal(archived.executionId, execId)
  assert.deepEqual(h.driver.disposedIds, [execId])
  const wtRecord = h.worktrees.get(worker.worktreeId!)!
  assert.equal(wtRecord.holdId, undefined, 'worktree hold must be released on archive')
  assert.equal(wtRecord.cleaned, false, 'keepWorktree: true preserves modified branch')

  // Dispatch a second external worker with clean worktree, post done & settle, then close_group disposes BEFORE cleaning worktree
  const worker2 = await h.workerHandlers.dispatchWorker(
    { groupId, name: 'cleaner', prompt: 'Verify build', agentType: 'ext:cleaner', isolation: 'worktree' },
    1,
  )
  h.worktrees.get(worker2.worktreeId!)!.dirty = false
  h.worktrees.get(worker2.worktreeId!)!.unmerged = 0
  await h.boardHandlers.boardPost(
    { to: ['coordinator'], kind: 'done', refs: [worker2.postSeq], body: 'Build clean' },
    undefined,
    undefined,
    undefined,
    formatSwarmMemberPrincipal(groupId, 'cleaner'),
  )
  h.driver.settleTurn(worker2.executionId!, 'completed', 'Done.')
  await h.flushSettled()

  const closed = await h.groupHandlers.closeGroup({ groupId, keepWorktree: true }, 1)
  assert.equal(closed.closed, true)
  assert.ok(h.driver.disposedIds.includes(worker2.executionId!), 'close_group must dispose active external members')
  assert.equal(h.worktrees.get(worker2.worktreeId!)!.cleaned, true, 'clean worktree is removed on close')
  assert.equal(closed.retainedWorktrees.length, 1, 'retained unmerged worktree from builder stays listed')
})

test('swarm-external-driver: UI models and SwarmWorkbenchPanel render external agentType badge and read-only trajectory drawer', async (t) => {
  const rawBoard = {
    group: {
      id: 'grp_ui_ext',
      title: 'UI External Squad',
      status: 'active',
      coordinatorConversationId: 50,
      activeWorkerCount: 1,
      headSeq: 1,
      createdAt: 1_000,
      updatedAt: 1_000,
    },
    headline: { kind: 'normal', tone: 'info', text: 'Active: @ext-coder' },
    members: [
      {
        name: 'ext-coder',
        driver: 'external',
        agentType: 'ext:mock-coder',
        executionId: 'ext_99',
        profileId: 'coder-profile',
        nodeId: 'local',
        cwd: '/repo',
        access: 'readwrite',
        isolation: 'worktree',
        worktreeId: 'local:/repo/wt-1',
        model: 'mock-pro',
        lifecycle: 'active',
        liveState: 'working',
        doing: 'Running unit tests',
        readCursorSeq: 1,
        pendingWakeupSeq: 1,
        turnCount: 2,
        createdAt: 1_000,
      },
    ],
    activeWorkingMembers: ['ext-coder'],
    posts: [
      {
        seq: 1,
        groupId: 'grp_ui_ext',
        from: 'coordinator',
        to: ['ext-coder'],
        resolvedTargets: ['ext-coder'],
        wake: true,
        kind: 'brief',
        refs: [],
        body: 'Implement UI badge',
        createdAt: 1_000,
      },
    ],
  }

  // 1) Pure client parsers & models
  const parsed = parseBoardView(rawBoard)
  assert.ok(parsed !== undefined, 'parseBoardView must accept external members without conversationId')
  assert.equal(parsed!.members[0]!.driver, 'external')
  assert.equal(parsed!.members[0]!.agentType, 'ext:mock-coder')
  assert.equal(parsed!.members[0]!.conversationId, undefined)

  const panelModel = buildSwarmPanelModel(parsed!, [])
  assert.equal(panelModel.rows.length, 1)
  assert.equal(panelModel.rows[0]!.agentType, 'ext:mock-coder')
  assert.equal(panelModel.rows[0]!.doing, 'Running unit tests')

  const traySummary = buildSwarmTraySummary(parsed!, [])
  assert.equal(traySummary.items.length, 1)
  assert.equal(traySummary.items[0]!.conversationId, undefined)
  assert.equal(traySummary.items[0]!.doing, 'Running unit tests')

  const toolFacts = resolveSwarmToolFacts(
    'swarm_dispatch_worker',
    { name: 'ext-coder', prompt: 'hi', agentType: 'ext:mock-coder' },
    { groupId: 'grp_ui_ext', memberName: 'ext-coder', agentType: 'ext:mock-coder', executionId: 'ext_99', seq: 1 },
  )
  assert.deepEqual(resolveSwarmToolClickTarget(toolFacts), { kind: 'external-member', memberName: 'ext-coder' })

  // 2) Happy-DOM render of SwarmWorkbenchPanel + clicking external member opens trajectory DetailDrawer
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

  const cacheDir = mkdtempSync(join(tmpdir(), 'helmx-swarm-ext-ui-'))
  t.onTestFinished(() => {
    resetHappyDom()
    rmSync(cacheDir, { recursive: true, force: true })
  })

  const here = dirname(fileURLToPath(import.meta.url))
  const compiled = await compilePluginClientModule(
    SWARM_PLUGIN_ID,
    resolve(here, '../src/swarm/client'),
    'workbench.tsx',
    cacheDir,
  )
  const modPath = join(cacheDir, 'workbench.mjs')
  writeFileSync(modPath, compiled.code, 'utf8')
  const { SwarmWorkbenchPanel } = (await import(pathToFileURL(modPath).href)) as {
    SwarmWorkbenchPanel: React.ComponentType<{ conversation?: ConversationSummary }>
  }

  const indexDoc = {
    workers: [],
    groups: [
      { id: 'grp_ui_ext', title: 'UI External Squad', coordinatorConversationId: 50, status: 'active', activeWorkerCount: 1, headSeq: 1, createdAt: 1_000, updatedAt: 1_000 },
    ],
  }
  const cachedSessionStates = new Map<string, { value: unknown; hasValue: true; deleted: false; connected: true }>([
    [`${SWARM_PLUGIN_ID}/board-view/50`, { value: rawBoard, hasValue: true, deleted: false, connected: true }],
  ])

  const openedDrawers: number[] = []
  const inspectCalls: Array<{ actionId: string; input: unknown }> = []
  const coordConv = makeConversationSummary({ id: 50, title: 'Coord', tags: [COORDINATOR_TAG] })
  const convList = [coordConv]
  const emptyAsks: never[] = []
  const emptyPlugins: never[] = []
  const emptyPluginsSnapshot = { plugins: emptyPlugins, ui: emptyPlugins, loading: false }
  const emptySessionState = { value: null, hasValue: false, deleted: false, connected: true }
  const noop = () => () => {}

  const clientCtx = {
    pluginId: SWARM_PLUGIN_ID,
    conversationId: 50,
    locale: 'en',
    callAction: async (actionId: string, input: unknown) => {
      inspectCalls.push({ actionId, input })
      if (actionId === 'inspect_worker') {
        return {
          driver: 'external',
          agentType: 'ext:mock-coder',
          executionId: 'ext_99',
          groupId: 'grp_ui_ext',
          name: 'ext-coder',
          worktreeId: 'local:/repo/wt-1',
          title: '[UI External Squad] @ext-coder',
          profileId: 'coder-profile',
          nodeId: 'local',
          cwd: '/repo',
          model: 'mock-pro',
          status: 'working',
          doing: 'Running unit tests',
          completionSeq: 2,
          artifacts: [],
          recentEntries: [],
          toolCalls: [{ id: 'tc1', name: 'bash', status: 'completed', title: 'pnpm test' }],
          thoughtSummary: 'Analyzing external trajectory',
          outputPreview: 'Tests are green',
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        }
      }
      return {}
    },
    fetchRoute: async () => new Response(null, { status: 404 }),
    submitInput: async () => {},
    notify: () => {},
    openConversationDrawer: (id: number) => { openedDrawers.push(id) },
    openWorkbench: () => {},
    openScreen: () => {},
    openSplitScreen: () => {},
    openAgentStandby: () => {},
    navigateToConversation: () => {},
  } as unknown as PluginClientContextType

  const hostPort = {
    getAuthenticated: () => true,
    subscribeAuthenticated: noop,
    getTheme: () => 'dark',
    getLocale: () => 'en',
    subscribePrefs: noop,
    getConversations: () => convList,
    subscribeConversations: noop,
    getPluginsSnapshot: () => emptyPluginsSnapshot,
    subscribePlugins: noop,
    getConversationSummary: (id: number) => (id === 50 ? coordConv : undefined),
    subscribeConversationSummary: noop,
    getConversationDetail: () => undefined,
    subscribeConversationDetail: noop,
    getConversationLive: () => undefined,
    subscribeConversationLive: noop,
    getConversationPendingAsks: () => emptyAsks,
    subscribeConversationPendingAsks: noop,
    getLoadError: () => undefined,
    subscribeLoadError: noop,
    getPluginDocValue: (k: string) => (k === `${SWARM_PLUGIN_ID}/index` ? indexDoc : undefined),
    subscribePluginDoc: noop,
    ensurePluginDoc: async () => undefined,
    subscribeSessionDoc: noop,
    getSessionDocState: (key: PluginSessionDocKey) => {
      const k = `${key.pluginId}/${key.docName}/${key.conversationId}`
      return cachedSessionStates.get(k) ?? emptySessionState
    },
    loadConversationDetail: async () => undefined,
    markdown: { view: () => null, codeBlock: () => null },
    slots: { collectItems: () => [] },
  } as unknown as PluginClientHostPort

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  const act = (React as unknown as { act: (fn: () => void | Promise<void>) => Promise<void> }).act

  await act(async () => {
    root.render(
      React.createElement(
        PluginClientHostContext.Provider,
        { value: hostPort },
        React.createElement(
          PluginClientContext.Provider,
          { value: clientCtx },
          React.createElement(SwarmWorkbenchPanel, { conversation: makeConversationSummary({ id: 50, title: 'Coord', tags: [COORDINATOR_TAG] }) }),
        ),
      ),
    )
  })

  // External agentType badge is rendered and "#undefined" never appears
  const panelText = container.textContent ?? ''
  assert.ok(panelText.includes('ext:mock-coder'), `expected agentType badge in panel text, got: ${panelText}`)
  assert.equal(panelText.includes('#undefined'), false, 'must never render #undefined for external members')

  // Click external member navigation button -> calls inspect_worker and opens read-only DetailDrawer (NOT openConversationDrawer)
  const navBtn = container.querySelector<HTMLButtonElement>('button[aria-label*="Inspect @ext-coder"]')
  assert.ok(navBtn !== null, 'external member card must expose trajectory inspection navigation button')

  await act(async () => {
    navBtn!.click()
    await new Promise((r) => setTimeout(r, 30))
  })

  assert.equal(openedDrawers.length, 0, 'clicking external member must NOT call openConversationDrawer')
  assert.equal(inspectCalls.filter((c) => c.actionId === 'inspect_worker').length, 1)
  const bodyText = document.body.textContent ?? ''
  assert.ok(bodyText.includes('ext_99'), `trajectory drawer must display executionId (got bodyText=${JSON.stringify(bodyText)})`)
  assert.ok(bodyText.includes('pnpm test'), 'trajectory drawer must display tool call title')
  assert.ok(bodyText.includes('Analyzing external trajectory'), 'trajectory drawer must display thought summary')
  assert.ok(bodyText.includes('Tests are green'), 'trajectory drawer must display output preview')

  await act(async () => {
    root.unmount()
  })
})

test('swarm-external-driver: remote defaultNodeId + defaultCwd flows into resolveSpawnTarget, worktree, and restrictToCwd without cross-node leak', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-swarm-ext-cwd-'))
  const remoteCwd = '/srv/remote-repo'
  const remoteDriver = new MockSwarmMemberDriver('ext:', 'remote-1', remoteCwd)
  const h = createSwarmExternalHarness(dataDir, {
    driver: remoteDriver,
    strictRemoteCwd: true,
  })
  t.onTestFinished(() => {
    h.cleanup()
    rmSync(dataDir, { recursive: true, force: true })
  })

  const { group } = await h.groupHandlers.createGroup({ title: 'Remote Default Cwd Group' }, 1)

  // 1. Dispatch without nodeId/cwd (isolation: inherit) -> inherits remote-1 + /srv/remote-repo, passes external profileId
  await h.workerHandlers.dispatchWorker(
    {
      groupId: group.id,
      name: 'remote-plain',
      agentType: 'ext:code2',
      prompt: 'Work in default remote cwd',
      isolation: 'inherit',
    },
    1,
  )
  assert.equal(remoteDriver.spawnRequests.length, 1)
  assert.equal(remoteDriver.spawnRequests[0]!.nodeId, 'remote-1')
  assert.equal(remoteDriver.spawnRequests[0]!.cwd, remoteCwd)
  assert.equal(h.resolveSpawnTargetCalls[0]!.profileId, 'ext:code2')
  assert.equal(h.resolveSpawnTargetCalls[0]!.requestNodeId, 'remote-1')
  assert.equal(h.resolveSpawnTargetCalls[0]!.requestCwd, remoteCwd)

  // 2. Dispatch with isolation: worktree -> acquire_worktree also receives external profileId + defaultCwd
  await h.workerHandlers.dispatchWorker(
    {
      groupId: group.id,
      name: 'remote-wt',
      agentType: 'ext:code2',
      prompt: 'Work in remote worktree',
      isolation: 'worktree',
    },
    1,
  )
  const acquireCall = h.worktreeCalls.find((c) => c.actionId === 'acquire_worktree')
  assert.ok(acquireCall !== undefined)
  assert.equal(acquireCall.input['profileId'], 'ext:code2')
  assert.equal(acquireCall.input['requestNodeId'], 'remote-1')
  assert.equal(acquireCall.input['requestCwd'], remoteCwd)

  // 3. Explicit different nodeId ('remote-2') without cwd -> must NOT leak defaultCwd, fails 400 without Profile.cwd
  await assert.rejects(
    h.workerHandlers.dispatchWorker(
      {
        groupId: group.id,
        name: 'remote-other',
        agentType: 'ext:code2',
        nodeId: 'remote-2',
        prompt: 'Wrong node without cwd',
        isolation: 'inherit',
      },
      1,
    ),
    (err: unknown) =>
      err instanceof HelmxError &&
      err.code === 'validation_error' &&
      err.status === 400 &&
      !err.message.includes('Profile.cwd'),
  )

  // 4. Coordinator restrictToCwd blocks external defaultCwd outside allowed workspace
  const restrictedDriver = new MockSwarmMemberDriver('ext:', 'local', '/outside/workspace')
  const restrictedHarness = createSwarmExternalHarness(dataDir, {
    driver: restrictedDriver,
    restrictToCwd: dataDir,
  })
  t.onTestFinished(() => restrictedHarness.cleanup())
  const { group: restrictedGroup } = await restrictedHarness.groupHandlers.createGroup({ title: 'Restricted' }, 1)
  await assert.rejects(
    restrictedHarness.workerHandlers.dispatchWorker(
      {
        groupId: restrictedGroup.id,
        name: 'blocked-ext',
        agentType: 'ext:local',
        prompt: 'Should be blocked by restrictToCwd',
        isolation: 'inherit',
      },
      1,
    ),
    (err: unknown) => err instanceof HelmxError && err.code === 'path_outside_workspace' && err.status === 403,
  )
})

test('swarm-external-driver: Profile.skills undefined defaults to all active skill plugins, skills: [] disables extras, and Plan Mode strips non-idempotent extras', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-swarm-skills-'))
  let planModeActive = false
  const driver = new MockSwarmMemberDriver('ext:')
  const fakeCtx = {
    pluginId: SWARM_PLUGIN_ID,
    consume: (capId: string) =>
      capId === 'helmx.conversation-action-guard'
        ? [
            {
              pluginId: 'builtin:plan',
              impl: {
                assertActionAllowed: (req: { idempotent: boolean; pluginId: string; actionId: string }) => {
                  if (planModeActive && !req.idempotent) {
                    throw new HelmxError('action_read_only_violation', `blocked ${req.pluginId}.${req.actionId}`, 403)
                  }
                },
              },
            },
          ]
        : [],
    host: {
      skills: {
        list: async () => [
          { id: 'notes', name: 'Notes', description: 'Notes', managedByPlugin: 'builtin:notes' },
          { id: 'swarm', name: 'Swarm', description: 'Swarm', managedByPlugin: SWARM_PLUGIN_ID },
          { id: 'workflow', name: 'Workflow', description: 'Workflow', managedByPlugin: 'builtin:workflow' },
          { id: 'worktree', name: 'Worktree', description: 'Worktree', managedByPlugin: WORKTREE_PLUGIN_ID },
          { id: 'plan', name: 'Plan', description: 'Plan', managedByPlugin: 'builtin:plan' },
          { id: 'acp', name: 'ACP', description: 'ACP', managedByPlugin: 'builtin:acp' },
        ],
      },
      listPlugins: () => [
        { id: 'builtin:notes', enabled: true, status: 'active' },
        { id: SWARM_PLUGIN_ID, enabled: true, status: 'active' },
        { id: 'builtin:workflow', enabled: true, status: 'active' },
        { id: WORKTREE_PLUGIN_ID, enabled: true, status: 'active' },
        { id: 'builtin:plan', enabled: true, status: 'active' },
        { id: 'builtin:acp', enabled: true, status: 'active' },
      ],
      listActions: () => [
        { pluginId: 'builtin:notes', id: 'list', description: 'List notes', visibility: 'public', idempotent: true, inputSchema: {}, outputSchema: {} },
        { pluginId: 'builtin:notes', id: 'save', description: 'Save note', visibility: 'public', idempotent: false, inputSchema: {}, outputSchema: {} },
        { pluginId: 'builtin:workflow', id: 'run', description: 'Run workflow', visibility: 'public', inputSchema: {}, outputSchema: {} },
        { pluginId: WORKTREE_PLUGIN_ID, id: 'cleanup_worktree', description: 'Cleanup', visibility: 'public', inputSchema: {}, outputSchema: {} },
        { pluginId: 'builtin:plan', id: 'set_mode', description: 'Set plan mode', visibility: 'public', inputSchema: {}, outputSchema: {} },
        { pluginId: 'builtin:acp', id: 'save', description: 'Save ACP', visibility: 'public', inputSchema: {}, outputSchema: {} },
      ],
    },
  } as never
  t.onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }))
  assert.ok(driver.supportsAgentType('ext:x'))

  const { synthesizeExternalAllowActions } = await import('../src/swarm/driver-bridge.js')

  // 1. Default profile (skills: undefined) -> includes notes actions, excludes orchestration/governance plugins
  const defaultActions = await synthesizeExternalAllowActions(fakeCtx, { id: 'assistant', name: 'Assistant' } as Profile, 1)
  assert.ok(defaultActions.includes('builtin:notes.list'))
  assert.ok(defaultActions.includes('builtin:notes.save'))
  assert.equal(defaultActions.includes('builtin:workflow.run'), false)
  assert.equal(defaultActions.includes(`${WORKTREE_PLUGIN_ID}.cleanup_worktree`), false)
  assert.equal(defaultActions.includes('builtin:plan.set_mode'), false)
  assert.equal(defaultActions.includes('builtin:acp.save'), false)

  // 2. Explicit empty skills: [] -> only the 4 core Swarm base actions
  const disabledActions = await synthesizeExternalAllowActions(fakeCtx, { id: 'minimal', name: 'Minimal', skills: [] } as Profile, 1)
  assert.deepEqual(disabledActions, [...SWARM_EXTERNAL_WORKER_BASE_ACTIONS])

  // 3. Plan Mode active on conversation -> strips non-idempotent notes.save while keeping idempotent notes.list + Swarm base actions
  planModeActive = true
  const planActions = await synthesizeExternalAllowActions(fakeCtx, { id: 'assistant', name: 'Assistant' } as Profile, 1)
  assert.ok(planActions.includes('builtin:notes.list'))
  assert.equal(planActions.includes('builtin:notes.save'), false)
  for (const base of SWARM_EXTERNAL_WORKER_BASE_ACTIONS) {
    assert.ok(planActions.includes(base))
  }
})

test('T11 swarm-external-driver: routes ACP Swarm workers by resolved model & tier/* dereferencing and rejects legacy agentType acp:<id>', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-swarm-acp-model-'))
  t.onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }))

  const acpDriver = new MockSwarmMemberDriver('acp:', 'remote-node', '/srv/remote-repo')
  const modelCatalog: ModelCatalog = {
    models: [
      {
        provider: 'acp',
        modelId: 'remote-codex/m1',
        available: true,
        executionMode: 'agent_turn',
      },
      {
        provider: 'acp',
        modelId: 'remote-codex/m2',
        available: true,
        executionMode: 'agent_turn',
      },
      {
        provider: 'acp',
        modelId: 'remote-codex/default',
        available: true,
        executionMode: 'agent_turn',
      },
      {
        provider: 'openai',
        modelId: 'gpt-5',
        available: true,
      },
    ],
    thinkingLevels: {
      'acp/remote-codex/m1': ['off', 'low', 'high'],
      'acp/remote-codex/m2': ['off', 'medium'],
    },
    defaultModel: 'tier/coding',
    modelTiers: [
      {
        id: 'coding',
        model: 'acp/remote-codex/m1',
        thinkingLevel: 'high',
        available: true,
        thinkingLevels: ['off', 'low', 'high'],
      },
      {
        id: 'fast-acp',
        model: 'acp/remote-codex/m2',
        thinkingLevel: 'medium',
        available: true,
        thinkingLevels: ['off', 'medium'],
      },
    ],
  }

  const h = createSwarmExternalHarness(dataDir, { driver: acpDriver, modelCatalog })
  const group = await h.groupHandlers.createGroup({ title: 'ACP Model Routing' }, 1)

  // 1. Legacy `agentType: 'acp:<id>'` is explicitly rejected (no backward-compat shim)
  await assert.rejects(
    () =>
      h.workerHandlers.dispatchWorker(
        { groupId: group.groupId, name: 'legacy-acp', agentType: 'acp:remote-codex', prompt: 'old style' },
        1,
      ),
    (err: unknown) =>
      err instanceof HelmxError && err.status === 400 && err.code === 'validation_error' && err.message.includes('acp/remote-codex'),
  )

  // 2. Dispatch via `model: 'tier/coding'` -> dereferences to `acp/remote-codex/m1`, inherits tier effort `'high'`, resolves remote default target
  const viaTier = await h.workerHandlers.dispatchWorker(
    { groupId: group.groupId, name: 'tier-coder', model: 'tier/coding', prompt: 'Implement slice via tier' },
    1,
  )
  assert.equal(viaTier.driver, 'external')
  assert.equal(viaTier.agentType, 'acp:remote-codex')
  assert.ok(viaTier.executionId)
  assert.equal(acpDriver.spawnRequests.length, 1)
  assert.equal(acpDriver.spawnRequests[0]?.agentType, 'acp:remote-codex')
  assert.equal(acpDriver.spawnRequests[0]?.model, 'm1')
  assert.equal(acpDriver.spawnRequests[0]?.effort, 'high')
  assert.equal(acpDriver.spawnRequests[0]?.nodeId, 'remote-node')
  assert.equal(acpDriver.spawnRequests[0]?.cwd, '/srv/remote-repo')

  // 3. Dispatch via direct `model: 'acp/remote-codex/default'` -> strips `'default'` to `model: undefined`
  const viaDefault = await h.workerHandlers.dispatchWorker(
    { groupId: group.groupId, name: 'default-coder', model: 'acp/remote-codex/default', prompt: 'Use default model' },
    1,
  )
  assert.equal(viaDefault.driver, 'external')
  assert.equal(acpDriver.spawnRequests[1]?.agentType, 'acp:remote-codex')
  assert.equal(acpDriver.spawnRequests[1]?.model, undefined)

  // 4. Omit `model` when profile has no model -> inherits global `defaultModel: 'tier/coding'` -> `AcpSwarmMemberDriver`
  h.profiles.set('bare-profile', { id: 'bare-profile', name: 'Bare' } as Profile)
  const viaGlobalDefault = await h.workerHandlers.dispatchWorker(
    { groupId: group.groupId, name: 'global-coder', profileId: 'bare-profile', prompt: 'Inherit global default tier' },
    1,
  )
  assert.equal(viaGlobalDefault.driver, 'external')
  assert.equal(viaGlobalDefault.agentType, 'acp:remote-codex')
  assert.equal(acpDriver.spawnRequests[2]?.model, 'm1')
  assert.equal(acpDriver.spawnRequests[2]?.effort, 'high')

  // 5. `switchWorkerModel` with `tier/fast-acp` dereferences tier, strips `acp/remote-codex/` prefix, and inherits effort `'medium'`
  const switched = await h.workerHandlers.switchWorkerModel(
    { groupId: group.groupId, name: 'tier-coder', model: 'tier/fast-acp' },
    1,
  )
  assert.equal(switched.model, 'm2')
  assert.equal(switched.effort, 'medium')
  assert.equal(acpDriver.switchModelCalls.length, 1)
  assert.equal(acpDriver.switchModelCalls[0]?.spec.model, 'm2')
  assert.equal(acpDriver.switchModelCalls[0]?.spec.effort, 'medium')

  // 6. `switchWorkerModel` rejects cross-agent (`acp/other/m1`) and non-ACP (`openai/gpt-5`) switches
  await assert.rejects(
    () => h.workerHandlers.switchWorkerModel({ groupId: group.groupId, name: 'tier-coder', model: 'acp/other/m1' }, 1),
    (err: unknown) => err instanceof HelmxError && err.status === 400 && err.code === 'unsupported_runtime',
  )
  await assert.rejects(
    () => h.workerHandlers.switchWorkerModel({ groupId: group.groupId, name: 'tier-coder', model: 'openai/gpt-5' }, 1),
    (err: unknown) => err instanceof HelmxError && err.status === 400 && err.code === 'unsupported_runtime',
  )
})
