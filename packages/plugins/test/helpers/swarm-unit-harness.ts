import { visitTestConversations } from './plugin-test-env.js'
import type { ConversationVisit } from '@helmx/protocol'
import type { ScanPosts } from '../../src/swarm/board-storage.js'
/** `builtin:swarm` 纯内存单测与 DOM 客户端单测共享基座。 */
import assert from 'node:assert/strict'
import { writeGroupFixture } from './swarm-storage.js'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  compileAndImportPluginClient,
  loadSharedPluginClientDeps,
  syncSharedPluginClientGlobals,
} from './plugin-client-runtime.js'
import { vi, type TestContext } from 'vitest'
import { HelmxError, type ConversationSummary, type HelmxPluginContext, type ModelCatalog, type Profile, type PluginClientContext as PluginClientContextType } from '@helmx/protocol'
import { createMemoryDoc, createProxyMock, makeConversationSummary } from '@helmx/test-kit'
import { createSwarmDispatchGuard } from '../../src/swarm/actions-group.js'
import { createCollabGroupRuntime } from '../../src/swarm/group-store.js'
import type { CollabGroupRuntime, RecordBlocker, SwarmCoordinator } from '../../src/swarm/contracts.js'
import { createMemberHealing } from '../../src/swarm/member-healing.js'
import {
  SWARM_PLUGIN_ID, SWARM_SKILL_ID, createSwarmPlugin, resolveSwarmConfig,
  type BoardPost, type CollabGroupRecord, type GroupMemberState,
} from '../../src/swarm.js'

/**
 * 协作组运行时持有 `swarm.sqlite` 句柄，Windows 不删打开中的文件：
 * 忘记 `stopAndClear()` 的运行时会让 `useTempDir` 清理在重试 ≈11s 后以 EPERM 失败（POSIX 无感）。
 * 因此测试用运行时一律绑定到当前用例，在临时目录移除之前关闭（`onTestFinished` 逆序执行，晚于 `useTempDir` 注册）。
 */
export function createTestCollabRuntime(t: TestContext, ctx: HelmxPluginContext, getCoordinator: () => SwarmCoordinator, guard: ReturnType<typeof createSwarmDispatchGuard>): CollabGroupRuntime {
  const runtime = createCollabGroupRuntime(ctx, getCoordinator, guard.isDispatching)
  t.onTestFinished(() => runtime.stopAndClear())
  return runtime
}

export const assertThrowsCode = (fn: () => unknown, code: string, status?: number): void =>
  assert.throws(fn, (err: unknown) => err instanceof HelmxError && err.code === code && (status === undefined || err.status === status))

export const makeMember = (over: Partial<GroupMemberState> = {}): GroupMemberState => ({
  name: 'author', conversationId: 11, profileId: 'assistant', access: 'readwrite', isolation: 'worktree',
  nodeId: 'local', cwd: '/repo/wt-author', worktreeId: 'local:/repo/wt-author',
  lifecycle: 'active', readCursorSeq: 0, pendingWakeupSeq: 0, createdAt: 1_000, ...over,
})

export const makeGroup = (over: Partial<CollabGroupRecord> = {}): CollabGroupRecord => ({
  id: 'grp_test_1', title: 'Auth Refactor Squad', objective: 'Ship clean auth refactor with full test coverage',
  coordinatorConversationId: 1, status: 'active',
  members: [
    makeMember({ name: 'author', conversationId: 11 }),
    makeMember({ name: 'verifier', conversationId: 12, access: 'readonly', isolation: 'inherit', cwd: '/repo', worktreeId: undefined }),
    makeMember({ name: 'retired', conversationId: 13, lifecycle: 'archived', archivedAt: 2_000 }),
  ],
  headSeq: 0, coordinatorNotifiedSeq: 0, coordinatorPendingSeq: 0, createdAt: 1_000, updatedAt: 1_000, ...over,
})

export const makePost = (seq: number, over: Partial<BoardPost> = {}): BoardPost => ({
  seq, groupId: 'grp_test_1', from: 'coordinator', to: ['author'], resolvedTargets: over.to?.slice() ?? ['author'],
  wake: true, kind: 'brief', refs: [], body: `Task #${seq}`, createdAt: 1_000 + seq, ...over,
})

export const makeMockConvSummary = (id: number, cwd = '/repo', over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...makeConversationSummary({ id, cwd, model: 'faux/faux-1', thinkingLevel: 'off', nodeId: 'local' }),
  ...over,
})

export { writeGroupFixture }

export interface FakeSwarmCtxOptions {
  dataDir?: string
  convs?: Map<number, Record<string, unknown>>
  nextConvIdStart?: number
  defaultModel?: string
  modelCatalog?: ModelCatalog
  profiles?: readonly Profile[]
  onlineNodes?: ReadonlySet<string>
  locks?: Map<string, Promise<unknown>>
  onBoardViewSet?: (cid: number, val: unknown) => void
  consume?: (capId: string) => unknown[]
  hook?: Record<string, unknown>
  host?: Record<string, unknown>
}

export function makeFakeSwarmCtx(opts: FakeSwarmCtxOptions = {}) {
  const convs = opts.convs ?? new Map<number, Record<string, unknown>>()
  let nextConvId = opts.nextConvIdStart ?? 300
  const locks = opts.locks
  const profiles = new Map<string, Profile>([['assistant', { id: 'assistant', name: 'Assistant' }]])
  for (const profile of opts.profiles ?? []) profiles.set(profile.id, profile)
  const save = (id: number, patch: Record<string, unknown>) => {
    const model = patch['model']
    const tier = typeof model === 'string' && model.startsWith('tier/') ? opts.modelCatalog?.modelTiers?.find((m) => m.id === model.slice(5)) : undefined
    const next = { ...convs.get(id), id, ...patch }
    if (tier) Object.assign(next, { model: tier.model, thinkingLevel: patch['thinkingLevel'] ?? tier.thinkingLevel })
    convs.set(id, next)
    return next
  }
  const docs = new Map<string, ReturnType<typeof createMemoryDoc<unknown>>>()
  const sessionState = new Map<number, unknown>()
  const boardViewDoc = {
    get: (cid: number) => sessionState.get(cid) ?? null,
    set: (cid: number, val: unknown) => { opts.onBoardViewSet?.(cid, val); sessionState.set(cid, val) },
    update: () => {},
    delete: (cid: number) => { sessionState.delete(cid) },
    listConversationIds: () => [...sessionState.keys()],
    flush: async () => {},
  }
  const fakeCtx = {
    pluginId: SWARM_PLUGIN_ID,
    dataDir: opts.dataDir ?? '/tmp/swarm-fake',
    consume: opts.consume ?? (() => []),
    doc: <T>(name: string, initial: T) => {
      if (!docs.has(name)) docs.set(name, createMemoryDoc<unknown>(initial))
      const d = docs.get(name)!
      return { get: () => d.get() as T, set: (val: T) => d.set(val), update: (fn: (cur: T) => T) => d.set(fn(d.get() as T)), flush: () => d.flush() }
    },
    sessionDoc: () => boardViewDoc,
    hook: { onInput: () => {}, onBeforeTurn: () => {}, onAgentSpawn: () => {}, onTurnSettled: () => {}, ...opts.hook },
    host: {
      isClosing: false,
      guardConversationAccess: () => () => {}, assertResourceAccess: () => {},
      captureDelegation: () => ({ subjects: [`plugin:${SWARM_PLUGIN_ID}`], query: false }),
      withDelegation: <T>(_limit: unknown, operation: () => T) => operation(),
      redact: (txt: string) => txt,
      manageConversation: () => () => {},
      visitConversations: (o: ConversationVisit) => visitTestConversations(convs.values() as Iterable<ConversationSummary>, o),
      getConversationOwnership: () => 'human',
      listPlugins: () => [{ id: SWARM_PLUGIN_ID, enabled: true, status: 'active' }],
      profiles: { get: async (id: string) => profiles.get(id) },
      listModels: async () => opts.modelCatalog ?? { models: [], thinkingLevels: {} },
      skills: { list: async () => [{ id: SWARM_SKILL_ID, name: 'swarm', references: [], managedByPlugin: SWARM_PLUGIN_ID }] },
      nodeIpc: { isOnline: (id: string) => id === 'local' || !opts.onlineNodes || opts.onlineNodes.has(id) },
      executionEnv: () => ({ fileInfo: async () => ({ ok: true, value: { kind: 'directory' } }) }),
      resolveSpawnTarget: async (req: { parentConversationId: number; profileId: string; requestNodeId?: string; requestCwd?: string }) => {
        const parent = convs.get(req.parentConversationId) as { nodeId?: string; cwd?: string } | undefined
        const profile = profiles.get(req.profileId)
        const nodeId = req.requestNodeId ?? parent?.nodeId ?? 'local'
        const sourceCwd = req.requestCwd ?? ((parent?.nodeId ?? 'local') === nodeId ? parent?.cwd : undefined)
        if (!sourceCwd) throw new HelmxError('validation_error', `spawn targets remote node '${nodeId}' without a cwd`, 400, { nodeId })
        if (profile?.restrictToCwd && parent?.cwd && !sourceCwd.startsWith(parent.cwd)) throw new HelmxError('path_outside_workspace', `cwd '${sourceCwd}' outside '${parent.cwd}'`, 403)
        return { nodeId, sourceCwd, parentCwd: parent?.cwd }
      },
      createConversation: async (init: Record<string, unknown>) => save(nextConvId++, {
        status: 'idle', completionSeq: 0, stateChangeSeq: 1, tags: [], model: opts.defaultModel, ...init,
      }),
      forkConversation: async (id: number, forkOpts?: Record<string, unknown>) => {
        const source = convs.get(id)
        if (!source) throw new HelmxError('not_found', `source #${id} missing`, 404)
        const newId = nextConvId++
        return save(newId, { ...source, ...forkOpts, id: newId, stateChangeSeq: 1, completionSeq: 0, tags: [] })
      },
      updateConversation: async (id: number, patch: Record<string, unknown>) => save(id, patch),
      updateConversationGuarded: async (id: number, patch: Record<string, unknown>, guard?: { rejectIfPendingAsk?: boolean }) => {
        const cur = convs.get(id) ?? { id }
        if (guard?.rejectIfPendingAsk === true && cur['status'] === 'blocked') {
          throw new HelmxError('ask_pending', `Cannot mutate conversation ${id} while an ask is pending`, 409, { conversationId: id })
        }
        return save(id, { ...patch, stateChangeSeq: Number(cur['stateChangeSeq'] ?? 0) + 1 })
      },
      abortConversationGuarded: async (id: number) => {
        const cur = convs.get(id)
        if (cur) convs.set(id, { ...cur, status: 'idle' })
      },
      markConversationOwnership: () => {},
      withFileLock: async <T>(lockPath: string, fn: () => Promise<T>): Promise<T> => {
        if (locks === undefined) return fn()
        const run = (locks.get(lockPath) ?? Promise.resolve()).then(fn, fn)
        locks.set(lockPath, run.then(() => undefined, () => undefined))
        return run
      },
      submitInput: async () => ({ submissionId: 'sub-faux' }),
      submitInputGuarded: async () => ({ submissionId: 'sub-faux' }),
      getConversationSubmission: async () => undefined,
      getConversationDetail: async (id: number) => ({ ...convs.get(id), entries: [] }),
      listArtifacts: async () => [],
      deliverAgentReport: async () => {},
      invokeAction: async () => ({}),
      ...opts.host,
    },
  }
  return { fakeCtx: fakeCtx as unknown as HelmxPluginContext, rawCtx: fakeCtx, boardViewDoc }
}

export function watchDispatch({ host }: ReturnType<typeof makeFakeSwarmCtx>['rawCtx']) {
  return {
    resolveCalls: vi.spyOn(host, 'resolveSpawnTarget').mock.calls,
    createCalls: vi.spyOn(host, 'createConversation').mock.calls,
    forkCalls: vi.spyOn(host, 'forkConversation').mock.calls,
    updateCalls: vi.spyOn(host, 'updateConversation').mock.calls,
    markOwnershipCalls: vi.spyOn(host, 'markConversationOwnership').mock.calls,
    abortCalls: vi.spyOn(host, 'abortConversationGuarded').mock.calls,
  }
}

const scanFixturePosts = (posts: BoardPost[]): ScanPosts => (groupId, options = {}) => {
  const result = posts.filter((p) => p.groupId === groupId && p.seq > (options.sinceSeq ?? 0) && p.seq < (options.beforeSeq ?? Infinity) &&
    (options.from === undefined || p.from === options.from) && (options.kind === undefined || p.kind === options.kind) &&
    (options.seqs === undefined || options.seqs.includes(p.seq)) && (options.target === undefined || p.resolvedTargets.includes(options.target)))
  return options.descending ? result.reverse() : result
}

export function makeFakeGroupCoordinator(
  group: CollabGroupRecord,
  convs: Map<number, Record<string, unknown>>,
  opts: {
    posts?: BoardPost[]
    config?: Record<string, unknown>
    settlingWorkers?: Iterable<string>
    reportError?: (title: string, detail?: unknown) => void
    waitForWorkerSettled?: SwarmCoordinator['waitForWorkerSettled']
    addMemberWithBrief?: (groupId: string, member: GroupMemberState, prompt: string) => Promise<{ post: { seq: number } }>
    appendPost?: (groupId: string, draft: Record<string, unknown>) => Promise<{ seq: number }>
    groups?: Record<string, unknown>
  } = {},
) {
  const posts = opts.posts ?? []
  const block: RecordBlocker = (body, refSeq) => {
    posts.push(makePost(++group.headSeq, { groupId: group.id, from: 'system', to: ['coordinator'],
      kind: 'blocker', body, refs: refSeq === undefined ? [] : [refSeq] }))
  }
  return {
    isActive: () => true, isShutdown: () => false,
    getConfig: () => resolveSwarmConfig(opts.config ?? {}),
    readConversationOrUndefined: (id: number) => convs.get(id),
    settlingWorkers: new Map(Array.from(opts.settlingWorkers ?? [], (key) => [key, 1])),
    reportError: opts.reportError ?? (() => {}),
    enqueueDispatch: async <T>(_k: string, fn: () => Promise<T>) => fn(),
    track: async <T>(_l: string, fn: () => Promise<T>) => fn(),
    ...(opts.waitForWorkerSettled ? { waitForWorkerSettled: opts.waitForWorkerSettled } : {}),
    groups: {
      getGroup: (id: string) => (id === group.id ? group : undefined),
      listGroups: () => [group],
      findActiveGroupByCoordinator: (cid: number) => (cid === group.coordinatorConversationId ? group : undefined),
      findLatestGroupForConversation: (cid: number) => (cid === group.coordinatorConversationId ? group : undefined),
      countPausedWakeups: (g: CollabGroupRecord, m: GroupMemberState) => m.lifecycle !== 'active' || m.pendingWakeupSeq > m.readCursorSeq ? 0 :
        posts.filter(p => p.wake && p.seq > m.readCursorSeq && p.seq <= g.headSeq && p.from !== m.name && p.resolvedTargets.includes(m.name)).length,
      scanPosts: scanFixturePosts(posts), findPostByKey: (_id: string, key: string) => posts.find((p) => p.idempotencyKey === key),
      findMember: (g: CollabGroupRecord, target: string | number) => g.members.find((m) => m.name === target || m.conversationId === target),
      findWorkerMember: (id: number) => { const member = group.members.find((m) => m.conversationId === id); return member ? { group, member } : undefined },
      admitPost: async <T>(_id: string, _bytes: number, fn: () => Promise<T>): Promise<T> => fn(),
      hasInflightWakeup: () => false, awaitInflightWakeup: async () => {},
      addMemberWithBrief: opts.addMemberWithBrief ?? (async (_gid: string, member: GroupMemberState) => { group.members.push(member); return { post: { seq: 1 } } }),
      updateGroupMeta: async (_id: string, fn: Parameters<CollabGroupRuntime['updateGroupMeta']>[1]) => await fn(group, block) !== false,
      updateMember: fakeMemberUpdate(group, block),
      ...(opts.appendPost ? { appendPost: opts.appendPost } : {}),
      afterMemberArchived: async () => {}, syncProjections: () => {}, syncCoordinatorProjection: () => {},
      ...opts.groups,
    },
  } as unknown as SwarmCoordinator
}

const fakeMemberUpdate = (group: CollabGroupRecord, block: RecordBlocker): CollabGroupRuntime['updateMember'] => async (_id, member, fn) => {
  const target = group.members.find((m) => m.name === member.name && m.conversationId === member.conversationId && m.lifecycle === 'active')
  return group.status === 'active' && target !== undefined ? fn(target, block) !== false : false
}

export function makeHealingHarness(
  group: CollabGroupRecord,
  convs: Map<number, Record<string, unknown>>,
  posts: BoardPost[],
  opts: Pick<NonNullable<Parameters<typeof makeFakeGroupCoordinator>[2]>, 'reportError' | 'waitForWorkerSettled'> & {
    host?: FakeSwarmCtxOptions['host']
    resolveMemberLive?: (member: GroupMemberState) => { liveState: 'idle' | 'working' | 'blocked' | 'done' | 'error' | 'missing' }
    beforeMemberUpdate?: () => Promise<void>
    updateHeadSeqOnAppend?: boolean
  } = {},
) {
  const { fakeCtx } = makeFakeSwarmCtx({ convs, host: opts.host })
  const fakeCoordinator = makeFakeGroupCoordinator(group, convs, { posts, ...opts })
  const healing = createMemberHealing({
    ctx: fakeCtx, getCoordinator: () => fakeCoordinator, isAlive: () => true,
    getGroup: fakeCoordinator.groups.getGroup, scanPosts: fakeCoordinator.groups.scanPosts,
    delegation: () => fakeCtx.host.captureDelegation(),
    countPausedWakeups: fakeCoordinator.groups.countPausedWakeups,
    updateGroupMeta: fakeCoordinator.groups.updateGroupMeta,
    updateMember: async (...args) => {
      if (opts.beforeMemberUpdate) await opts.beforeMemberUpdate()
      return fakeCoordinator.groups.updateMember(...args)
    },
    appendPost: async (_id, draft) => {
      const p = makePost(posts.length + 1, { ...draft, groupId: group.id })
      posts.push(p)
      if (opts.updateHeadSeqOnAppend) group.headSeq = p.seq
      return p
    },
    logDiagnostic: () => {},
    reportLockPath: (id) => `lock-report-${id}`, wakeupLockPath: (id, name) => `lock-wake-${id}-${name}`,
    resolveMemberLive: opts.resolveMemberLive ?? (() => ({ liveState: 'idle' })),
    getBusyActiveMemberNames: () => new Set<string>(),
  })
  return { fakeCtx, fakeCoordinator, dispatcher: healing.dispatcher, healing }
}

export function makeMockCollabRuntime(
  t: TestContext, dataDir: string,
  opts: FakeSwarmCtxOptions & {
    settlingWorkers?: Map<string, number>
    isActive?: () => boolean
    reportError?: (title: string, detail: unknown) => void
    readConv?: (id: number) => unknown
  } = {},
) {
  const { rawCtx, fakeCtx, boardViewDoc } = makeFakeSwarmCtx({ ...opts, dataDir, locks: opts.locks ?? new Map() })
  const reader = opts.readConv ?? ((id: number) => opts.convs ? opts.convs.get(id) : makeMockConvSummary(id, dataDir))
  const index = rawCtx.doc<ReturnType<SwarmCoordinator['readIndex']>>('index', { workers: [], groups: [] })
  const boardBadges = rawCtx.doc('board-badges', { byConversation: {} })
  const fakeCoordinator = {
    isActive: opts.isActive ?? (() => true), isShutdown: () => false, getConfig: () => resolveSwarmConfig({}),
    writeIndex: (value: ReturnType<typeof index.get>) => { index.set(value); return value }, readIndex: () => index.get(),
    getDocs: () => ({ index, boardBadges, boardState: boardViewDoc }),
    settlingWorkers: opts.settlingWorkers ?? new Map<string, number>(), reportError: opts.reportError ?? (() => {}),
    enqueueDispatch: async <T>(_k: string, fn: () => Promise<T>) => fn(), track: async <T>(_l: string, fn: () => Promise<T>) => fn(),
    readConversationOrUndefined: reader,
  } as unknown as SwarmCoordinator
  const guard = createSwarmDispatchGuard()
  const runtime = createTestCollabRuntime(t, fakeCtx, () => fakeCoordinator, guard)
  fakeCoordinator.groups = runtime
  return { runtime, guard, fakeCtx, rawCtx, coordinator: fakeCoordinator }
}

export function mountSwarmPluginDefinition(
  dataDir: string,
  opts: { convs: Map<number, ConversationSummary>; group: CollabGroupRecord; posts?: BoardPost[]; config?: Record<string, unknown>; actions?: unknown[] },
) {
  writeGroupFixture(dataDir, opts.group, opts.posts ?? [])
  const provided = new Map<string, unknown>()
  let serviceSpec: { start(): Promise<void>; stop(): Promise<void> } | undefined
  const { rawCtx } = makeFakeSwarmCtx({
    dataDir,
    host: {
      onEvent: () => () => {},
      visitConversations: (o: ConversationVisit) => visitTestConversations(opts.convs.values(), o),
      getConversation: (id: number) => { const c = opts.convs.get(id); if (!c) throw new HelmxError('not_found', `conv #${id} missing`, 404); return c },
      updateConversation: async () => {}, skills: { ensureSkill: async () => {}, list: async () => [] },
      listActions: () => opts.actions ?? [],
    },
  })
  const fakePluginCtx = {
    ...rawCtx, getConfig: () => opts.config ?? {}, configSchema: () => {}, action: () => {},
    provide: (capId: string, impl: unknown) => { provided.set(capId, impl) },
    consume: (capId: string) => (provided.has(capId) ? [{ pluginId: SWARM_PLUGIN_ID, impl: provided.get(capId) }] : []),
    hook: createProxyMock({}), ui: createProxyMock({}),
    service: (spec: { start(): Promise<void>; stop(): Promise<void> }) => { serviceSpec = spec },
  } as unknown as HelmxPluginContext
  createSwarmPlugin().definePlugin(fakePluginCtx)
  return { fakePluginCtx, provided, service: serviceSpec! }
}

/** Lazy DOM/React compiler & provider harness for swarm client TSX tests (zero top-level DOM side effects). */
export async function setupSwarmClientRuntime(cacheDir: string, entries: readonly string[]) {
  const deps = await loadSharedPluginClientDeps()
  syncSharedPluginClientGlobals(deps)
  const clientDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/swarm/client')
  const loaded = await Promise.all(
    entries.map((entry) => compileAndImportPluginClient(deps, SWARM_PLUGIN_ID, clientDir, entry, cacheDir)),
  )
  const modules: Record<string, Record<string, unknown>> = {}
  for (let i = 0; i < entries.length; i += 1) modules[entries[i]!] = loaded[i]!
  return {
    React: deps.React,
    ReactDOMClient: deps.ReactDOMClient,
    HelmxUi: deps.HelmxUi,
    HelmxPluginClient: deps.HelmxPluginClient,
    modules,
  }
}

const EMPTY_SESSION_STATE = { hasValue: false as const, deleted: false as const, connected: false as const }
const EMPTY_ASKS: never[] = []

export function makeSwarmClientHostPort(opts: { convs: ConversationSummary[]; snapshot?: ConversationSummary[]; indexDoc: unknown; sessionDocs: ReadonlyMap<string, unknown>; authenticated?: boolean; renderWorktree?: (id: string, onNavigate: () => void) => React.ReactNode }) {
  const noopSub = () => () => {}
  const noopGet = () => undefined
  const cachedSessionDocs = new Map([...opts.sessionDocs.entries()].map(([k, value]) => [k, { value, hasValue: true as const, deleted: false as const, connected: true as const }]))
  const snapshot = opts.snapshot ?? opts.convs
  const summaryStates = new Map(opts.convs.map(summary => [summary.id, { summary }]))
  return createProxyMock(
    {
      getAuthenticated: () => opts.authenticated ?? true, getTheme: () => 'dark',
      getConversationWorkingSet: () => snapshot, getConversationSummary: (id: number) => snapshot.find((c) => c.id === id),
      getConversationSummaryState: (id: number) => summaryStates.get(id),
      getConversationPendingAsks: () => EMPTY_ASKS,
      getPluginDocValue: (k: string) => (k === `${SWARM_PLUGIN_ID}/index` ? opts.indexDoc : undefined),
      ensurePluginDoc: async () => undefined, loadConversationDetail: async () => undefined,
      getSessionDocState: (key: { pluginId: string; docName: string; conversationId: number }) =>
        cachedSessionDocs.get(`${key.pluginId}/${key.docName}/${key.conversationId}`) ?? EMPTY_SESSION_STATE,
      conversationActivityLine: () => null,
      slots: {
        collectItems: (target: string) => target === `${SWARM_PLUGIN_ID}/worktree-actions` && opts.renderWorktree
          ? [{ pluginId: 'builtin:changes', contributionId: 'swarm-worktree-actions' }] : [],
        renderItem: (_item: unknown, { slotProps }: { slotProps: { worktreeId: string; onNavigate: () => void } }) => opts.renderWorktree?.(slotProps.worktreeId, slotProps.onNavigate),
      },
      markdown: { view: () => null, codeBlock: () => null },
    },
    (prop) => (prop.startsWith('subscribe') ? noopSub : prop.startsWith('get') ? noopGet : undefined),
  ) as never
}

export function makeSwarmClientCtx(overrides: Partial<PluginClientContextType> = {}): PluginClientContextType {
  return createProxyMock<PluginClientContextType>({
    pluginId: SWARM_PLUGIN_ID, callAction: async () => ({}),
    fetchRoute: async () => new Response(null, { status: 404 }), submitInput: async () => {},
    getPluginDoc: async () => undefined, getPluginSessionDoc: async () => undefined, theme: 'dark', locale: 'en',
    translate: (text: string | Record<string, string>) => typeof text === 'string' ? text : (text['en'] ?? Object.values(text).find((v) => typeof v === 'string') ?? ''),
    ...overrides,
  })
}
