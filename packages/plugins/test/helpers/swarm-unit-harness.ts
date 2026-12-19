import type { ScanPosts } from '../../src/swarm/board-storage.js'
/** `builtin:swarm` 纯内存单测与 DOM 客户端单测共享基座。 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { getCurrentTest } from 'vitest/suite'
import { HelmxError, type ConversationSummary, type HelmxPluginContext, type PluginClientContext as PluginClientContextType } from '@helmx/protocol'
import { createMemoryDoc, createProxyMock, makeConversationSummary } from '@helmx/test-kit'
import { createCollabGroupRuntime } from '../../src/swarm/group-store.js'
import type { CollabGroupRuntime, SwarmCoordinator } from '../../src/swarm/contracts.js'
import { createWakeDispatcher } from '../../src/swarm/wake-dispatcher.js'
import { createMemberHealing } from '../../src/swarm/member-healing.js'
import {
  SWARM_PLUGIN_ID, SWARM_SKILL_ID, createSwarmPlugin, resolveSwarmConfig,
  type BoardPost, type CollabGroupRecord, type GroupMemberState,
} from '../../src/swarm.js'

/**
 * 协作组运行时持有 `board-index.sqlite` / `group-catalog.sqlite` 句柄，Windows 不删打开中的文件：
 * 忘记 `stopAndClear()` 的运行时会让 `useTempDir` 清理在重试 ≈11s 后以 EPERM 失败（POSIX 无感）。
 * 因此测试用运行时一律绑定到当前用例，在临时目录移除之前关闭（`onTestFinished` 逆序执行，晚于 `useTempDir` 注册）。
 */
export function createTestCollabRuntime(ctx: HelmxPluginContext, getCoordinator: () => SwarmCoordinator): CollabGroupRuntime {
  const runtime = createCollabGroupRuntime(ctx, getCoordinator)
  const current = getCurrentTest()
  if (!current) throw new Error('createTestCollabRuntime 必须在运行中的用例内调用，以便把 SQLite 句柄绑定到用例生命周期')
  current.context.onTestFinished(() => runtime.stopAndClear())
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
  seq, groupId: 'grp_test_1', from: 'coordinator', to: ['author'], resolvedTargets: ['author'],
  wake: true, kind: 'brief', refs: [], body: `Task #${seq}`, createdAt: 1_000 + seq, ...over,
})

export const makeMockConvSummary = (id: number, cwd = '/repo', over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...makeConversationSummary({ id, cwd, model: 'faux/faux-1', thinkingLevel: 'off', nodeId: 'local' }),
  ...over,
})

export function writeGroupFixture(baseDir: string, group: CollabGroupRecord, posts: BoardPost[] = []): void {
  const dir = join(baseDir, 'groups', group.id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'meta.json'), `${JSON.stringify(group, null, 2)}\n`, 'utf8')
  writeFileSync(join(dir, 'board.jsonl'), posts.length > 0 ? `${posts.map((p) => JSON.stringify(p)).join('\n')}\n` : '', 'utf8')
}

export interface FakeSwarmCtxOptions {
  dataDir?: string
  convs?: Map<number, Record<string, unknown>>
  nextConvIdStart?: number
  defaultModel?: string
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
      redact: (txt: string) => txt,
      manageConversation: () => () => {},
      listConversations: () => [...convs.values()],
      getConversationOwnership: () => 'human',
      listPlugins: () => [{ id: SWARM_PLUGIN_ID, enabled: true, status: 'active' }],
      profiles: { get: async () => ({ id: 'assistant', name: 'Assistant' }) },
      skills: { list: async () => [{ id: SWARM_SKILL_ID, name: 'swarm', references: [], managedByPlugin: SWARM_PLUGIN_ID }] },
      nodeIpc: { isOnline: () => true },
      executionEnv: () => ({ fileInfo: async () => ({ ok: true, value: { kind: 'directory' } }) }),
      resolveSpawnTarget: async (input: Record<string, unknown>) => {
        const parent = convs.get(input['parentConversationId'] as number) as { nodeId?: string; cwd?: string } | undefined
        return {
          nodeId: (input['requestNodeId'] as string | undefined) ?? parent?.nodeId ?? 'local',
          sourceCwd: (input['requestCwd'] as string | undefined) ?? parent?.cwd ?? '/repo',
          parentCwd: parent?.cwd,
        }
      },
      createConversation: async (init: Record<string, unknown>) => {
        const id = nextConvId++
        const created = {
          id, ...init, ...(opts.defaultModel !== undefined ? { model: init['model'] ?? opts.defaultModel } : {}),
          status: 'idle', tags: (init['tags'] as string[] | undefined) ?? [],
        }
        convs.set(id, created)
        return created
      },
      forkConversation: async (id: number, forkOpts?: Record<string, unknown>) => {
        const newId = nextConvId++
        const created = { ...(convs.get(id) ?? {}), id: newId, ...(forkOpts ?? {}), tags: [] }
        convs.set(newId, created)
        return created
      },
      updateConversation: async (id: number, patch: Record<string, unknown>) => {
        const next = { ...(convs.get(id) ?? { id }), ...patch }
        convs.set(id, next)
        return next
      },
      updateConversationGuarded: async (id: number, patch: Record<string, unknown>, guard?: { rejectIfPendingAsk?: boolean }) => {
        const cur = convs.get(id) ?? { id }
        if (guard?.rejectIfPendingAsk === true && cur['status'] === 'blocked') {
          throw new HelmxError('ask_pending', `Cannot mutate conversation ${id} while an ask is pending`, 409, { conversationId: id })
        }
        const next = { ...cur, ...patch, stateChangeSeq: Number(cur['stateChangeSeq'] ?? 0) + 1 }
        convs.set(id, next)
        return next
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
      atomicWriteFile: async (filePath: string, content: string) => {
        mkdirSync(dirname(filePath), { recursive: true })
        writeFileSync(filePath, content, 'utf8')
      },
      submitInput: async () => ({ submissionId: 'sub-faux' }),
      submitInputGuarded: async () => ({ submissionId: 'sub-faux' }),
      getConversationSubmission: async () => undefined,
      getConversationDetail: async () => ({ entries: [] }),
      deliverAgentReport: async () => {},
      invokeAction: async () => ({}),
      ...opts.host,
    },
  }
  return { fakeCtx: fakeCtx as never, rawCtx: fakeCtx, boardViewDoc }
}

export const scanFixturePosts = (posts: BoardPost[]): ScanPosts => (groupId, options = {}) => {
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
    waitForWorkerSettled?: (input: { conversationId?: number; memberName: string }) => Promise<boolean>
    addMemberWithBrief?: (groupId: string, member: GroupMemberState, prompt: string) => Promise<{ post: { seq: number } }>
    appendPost?: (groupId: string, draft: Record<string, unknown>) => Promise<{ seq: number }>
    groups?: Record<string, unknown>
  } = {},
) {
  const posts = opts.posts ?? []
  return {
    isActive: () => true, isShutdown: () => false,
    getConfig: () => resolveSwarmConfig(opts.config ?? {}),
    readConversationOrUndefined: (id: number) => convs.get(id),
    readMemberRuntime: (member: GroupMemberState) => convs.get(member.conversationId),
    settlingWorkers: new Set<string>(opts.settlingWorkers ?? []),
    reportError: opts.reportError ?? (() => {}),
    enqueueDispatch: async <T>(_k: string, fn: () => Promise<T>) => fn(),
    track: async <T>(_l: string, fn: () => Promise<T>) => fn(),
    ...(opts.waitForWorkerSettled ? { waitForWorkerSettled: opts.waitForWorkerSettled } : {}),
    groups: {
      getGroup: (id: string) => (id === group.id ? group : undefined),
      listGroups: () => [group],
      findActiveGroupByCoordinator: (cid: number) => (cid === group.coordinatorConversationId ? group : undefined),
      findLatestGroupForConversation: (cid: number) => (cid === group.coordinatorConversationId ? group : undefined),
      prepareBoardRead: async () => {}, scanPosts: scanFixturePosts(posts), findPostByKey: (_id: string, key: string) => posts.find((p) => p.idempotencyKey === key),
      findMember: (g: CollabGroupRecord, target: string | number) => g.members.find((m) => m.name === target || m.conversationId === target),
      findWorkerMember: (id: number) => { const member = group.members.find((m) => m.conversationId === id); return member ? { group, member } : undefined },
      admitPost: async <T>(_id: string, _bytes: number, fn: () => Promise<T>): Promise<T> => fn(),
      hasInflightWakeup: () => false, awaitInflightWakeup: async () => {},
      addMemberWithBrief: opts.addMemberWithBrief ?? (async (_gid: string, member: GroupMemberState) => { group.members.push(member); return { post: { seq: 1 } } }),
      updateGroupMeta: async (_id: string, fn: (draft: CollabGroupRecord) => void) => { fn(group) },
      updateMember: fakeMemberUpdate(group),
      ...(opts.appendPost ? { appendPost: opts.appendPost } : {}),
      afterMemberArchived: async () => {}, syncProjections: () => {}, syncCoordinatorProjection: () => {},
      ...opts.groups,
    },
  } as never
}

const fakeMemberUpdate = (group: CollabGroupRecord) => async (_id: string, member: Pick<GroupMemberState, 'name' | 'conversationId'>, fn: (m: GroupMemberState) => void | false) => {
  const target = group.members.find((m) => m.name === member.name && m.conversationId === member.conversationId && m.lifecycle === 'active')
  return group.status === 'active' && target !== undefined ? fn(target) !== false : false
}

export function makeFakeHealingPair(
  fakeCtx: unknown,
  fakeCoordinator: unknown,
  group: CollabGroupRecord,
  posts: BoardPost[],
  opts: {
    resolveMemberLive?: (member: GroupMemberState) => { liveState: 'idle' | 'working' | 'blocked' | 'done' | 'error' | 'missing' }
    onWakeupRecoveryFailed?: (gid: string, name: string) => Promise<void>
    beforeMemberUpdate?: () => Promise<void>
    updateHeadSeqOnAppend?: boolean
  } = {},
) {
  const updateGroupMeta = async (_id: string, fn: (draft: CollabGroupRecord) => void | false) => fn(group) !== false
  const applyMemberUpdate = fakeMemberUpdate(group)
  const updateMember: CollabGroupRuntime['updateMember'] = async (...args) => {
    if (opts.beforeMemberUpdate) await opts.beforeMemberUpdate()
    return applyMemberUpdate(...args)
  }
  const dispatcher = createWakeDispatcher({
    ctx: fakeCtx as never, getCoordinator: () => fakeCoordinator as never, isAlive: () => true,
    getGroup: (id) => (id === group.id ? group : undefined), scanPosts: scanFixturePosts(posts), updateGroupMeta, updateMember,
    reportLockPath: (id) => `lock-report-${id}`, wakeupLockPath: (id, name) => `lock-wake-${id}-${name}`,
    resolveMemberLive: opts.resolveMemberLive ?? (() => ({ liveState: 'idle' })),
    getBusyActiveMemberNames: () => new Set<string>(),
    ...(opts.onWakeupRecoveryFailed ? { onWakeupRecoveryFailed: opts.onWakeupRecoveryFailed } : {}),
  })
  const healing = createMemberHealing({
    ctx: fakeCtx as never, getCoordinator: () => fakeCoordinator as never, isAlive: () => true,
    store: {
      getGroup: (id) => (id === group.id ? group : undefined), scanPosts: scanFixturePosts(posts), updateGroupMeta, updateMember,
      appendPost: async (_id, draft) => {
        const p = makePost(posts.length + 1, { ...draft, groupId: group.id })
        posts.push(p)
        if (opts.updateHeadSeqOnAppend) group.headSeq = p.seq
        return p
      },
      releaseManagedWorker: () => {},
    },
    logDiagnostic: () => {}, dispatcher,
  })
  return { dispatcher, healing }
}

export function makeMockCollabRuntime(
  dataDir: string,
  opts: {
    isActive?: () => boolean; locks?: Map<string, Promise<unknown>>; host?: Record<string, unknown>
    reportError?: (title: string, detail: unknown) => void; readConv?: (id: number) => unknown; onBoardViewSet?: (cid: number, val: unknown) => void
  } = {},
) {
  const { rawCtx, boardViewDoc } = makeFakeSwarmCtx({
    dataDir, locks: opts.locks ?? new Map<string, Promise<unknown>>(), host: opts.host, onBoardViewSet: opts.onBoardViewSet,
  })
  const reader = opts.readConv ?? ((id: number) => makeMockConvSummary(id, dataDir))
  const fakeCoordinator = {
    isActive: opts.isActive ?? (() => true), isShutdown: () => false, getConfig: () => resolveSwarmConfig({}), writeIndex: () => {},
    getDocs: () => ({ boardBadges: { get: () => ({ byConversation: {} }), set: () => {}, update: () => {}, flush: async () => {} }, boardState: boardViewDoc }),
    settlingWorkers: new Map<string, number>(), reportError: opts.reportError ?? (() => {}),
    enqueueDispatch: async <T>(_k: string, fn: () => Promise<T>) => fn(), track: async <T>(_l: string, fn: () => Promise<T>) => fn(),
    readConversationOrUndefined: reader, readMemberRuntime: (member: GroupMemberState) => reader(member.conversationId),
  } as never
  const fakeCtx = rawCtx as unknown as HelmxPluginContext
  return { runtime: createTestCollabRuntime(fakeCtx, () => fakeCoordinator), fakeCtx }
}

export function mountSwarmPluginDefinition(
  dataDir: string,
  opts: { convs: Map<number, ConversationSummary>; group: CollabGroupRecord; posts?: BoardPost[]; config?: Record<string, unknown>; actions?: unknown[] },
) {
  writeGroupFixture(dataDir, opts.group, opts.posts ?? [])
  const provided = new Map<string, unknown>()
  let serviceSpec: { start(): Promise<void>; stop(): Promise<void> } | undefined
  const docs = new Map<string, unknown>()
  const sessionDocs = new Map<string, unknown>()
  const fakePluginCtx = {
    dataDir, getConfig: () => opts.config ?? {}, configSchema: () => {}, action: () => {},
    doc: (name: string, init: unknown) => ({ get: () => (docs.has(name) ? docs.get(name) : init), set: (v: unknown) => { docs.set(name, v) } }),
    sessionDoc: (name: string, init: unknown) => ({
      get: (cid: number) => (sessionDocs.has(`${name}:${cid}`) ? sessionDocs.get(`${name}:${cid}`) : init),
      set: (cid: number, v: unknown) => { sessionDocs.set(`${name}:${cid}`, v) },
    }),
    provide: (capId: string, impl: unknown) => { provided.set(capId, impl) },
    consume: (capId: string) => (provided.has(capId) ? [{ pluginId: SWARM_PLUGIN_ID, impl: provided.get(capId) }] : []),
    hook: createProxyMock({}), ui: createProxyMock({}),
    service: (spec: { start(): Promise<void>; stop(): Promise<void> }) => { serviceSpec = spec },
    host: {
      isClosing: false, redact: (s: string) => s,
      withFileLock: async <T>(_p: string, fn: () => Promise<T>) => fn(),
      atomicWriteFile: async (p: string, c: string) => writeFileSync(p, c, 'utf8'),
      manageConversation: () => () => {}, onEvent: () => () => {},
      listConversations: () => [...opts.convs.values()],
      getConversation: (id: number) => { const c = opts.convs.get(id); if (!c) throw new HelmxError('not_found', `conv #${id} missing`, 404); return c },
      updateConversation: async () => {}, skills: { ensureSkill: async () => {}, list: async () => [] },
      listPlugins: () => [{ id: SWARM_PLUGIN_ID, enabled: true, status: 'active' }],
      listActions: () => opts.actions ?? [],
    },
  } as unknown as HelmxPluginContext
  createSwarmPlugin().definePlugin(fakePluginCtx)
  return { fakePluginCtx, provided, service: serviceSpec! }
}

/** Lazy DOM/React compiler & provider harness for swarm client TSX tests (zero top-level DOM side effects). */
export async function setupSwarmClientRuntime(cacheDir: string, entries: readonly string[]) {
  const { CLIENT_SHARED_GLOBALS, compilePluginClientModule } = await import('@helmx/plugin-build')
  const req = createRequire(new URL('../../../plugin-client/package.json', import.meta.url))
  const React = req('react') as typeof import('react')
  const ReactDOMClient = req('react-dom/client') as { createRoot: (container: Element) => { render(node: import('react').ReactNode): void; unmount(): void } }
  const HelmxUi = await import('@helmx/ui')
  const HelmxPluginClient = await import('@helmx/plugin-client')
  const g = globalThis as Record<string, unknown>
  Object.assign(g, {
    [CLIENT_SHARED_GLOBALS['react']!]: React, [CLIENT_SHARED_GLOBALS['react/jsx-runtime']!]: req('react/jsx-runtime'),
    [CLIENT_SHARED_GLOBALS['@helmx/ui']!]: HelmxUi, [CLIENT_SHARED_GLOBALS['@helmx/plugin-client']!]: HelmxPluginClient,
    [CLIENT_SHARED_GLOBALS['lucide-react']!]: req('lucide-react'), IS_REACT_ACT_ENVIRONMENT: true,
  })
  const clientDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/swarm/client')
  const compiled = await Promise.all(entries.map((entry) => compilePluginClientModule(SWARM_PLUGIN_ID, clientDir, entry, cacheDir)))
  const modules: Record<string, Record<string, unknown>> = {}
  for (let i = 0; i < entries.length; i += 1) {
    const outPath = join(cacheDir, entries[i]!.replace(/\.tsx?$/, '.mjs'))
    writeFileSync(outPath, compiled[i]!.code, 'utf8')
    modules[entries[i]!] = (await import(pathToFileURL(outPath).href)) as Record<string, unknown>
  }
  return { React, ReactDOMClient, HelmxUi, HelmxPluginClient, modules }
}

const EMPTY_SESSION_STATE = { hasValue: false as const, deleted: false as const, connected: false as const }
const EMPTY_ASKS: never[] = []

export function makeSwarmClientHostPort(opts: { convs: ConversationSummary[]; indexDoc: unknown; sessionDocs: ReadonlyMap<string, unknown>; authenticated?: boolean }) {
  const noopSub = () => () => {}
  const noopGet = () => undefined
  const cachedSessionDocs = new Map([...opts.sessionDocs.entries()].map(([k, value]) => [k, { value, hasValue: true as const, deleted: false as const, connected: true as const }]))
  return createProxyMock(
    {
      getAuthenticated: () => opts.authenticated ?? true, getTheme: () => 'dark',
      getConversations: () => opts.convs, getConversationSummary: (id: number) => opts.convs.find((c) => c.id === id),
      getConversationPendingAsks: () => EMPTY_ASKS,
      getPluginDocValue: (k: string) => (k === `${SWARM_PLUGIN_ID}/index` ? opts.indexDoc : undefined),
      ensurePluginDoc: async () => undefined, loadConversationDetail: async () => undefined,
      getSessionDocState: (key: { pluginId: string; docName: string; conversationId: number }) =>
        cachedSessionDocs.get(`${key.pluginId}/${key.docName}/${key.conversationId}`) ?? EMPTY_SESSION_STATE,
      conversationActivityLine: () => null,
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
