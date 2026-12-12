/**
 * `builtin:swarm` 纯内存单测共享基座：
 * 统一提供 `makeMember` / `makeGroup` / `makePost` / `makeMockConvSummary` /
 * `makeFakeSwarmCtx` / `makeFakeGroupCoordinator` / `makeFakeHealingPair` / `makeMockCollabRuntime`，
 * 消除跨文件与同文件内多份内联 `fakeCtx` / `fakeCoordinator` 样板。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { HelmxError } from '@helmx/protocol'
import { createCollabGroupRuntime } from '../../src/swarm/group-store.js'
import { createWakeDispatcher } from '../../src/swarm/wake-dispatcher.js'
import { createMemberHealing } from '../../src/swarm/member-healing.js'
import {
  SWARM_PLUGIN_ID,
  SWARM_SKILL_ID,
  resolveSwarmConfig,
  type BoardPost,
  type CollabGroupRecord,
  type GroupMemberState,
} from '../../src/swarm.js'

export function makeMember(over: Partial<GroupMemberState> = {}): GroupMemberState {
  return {
    name: 'author',
    conversationId: 11,
    profileId: 'assistant',
    access: 'readwrite',
    isolation: 'worktree',
    nodeId: 'local',
    cwd: '/repo/wt-author',
    worktreeId: 'local:/repo/wt-author',
    lifecycle: 'active',
    readCursorSeq: 0,
    pendingWakeupSeq: 0,
    createdAt: 1_000,
    ...over,
  }
}

export function makeGroup(over: Partial<CollabGroupRecord> = {}): CollabGroupRecord {
  return {
    id: 'grp_test_1',
    title: 'Auth Refactor Squad',
    objective: 'Ship clean auth refactor with full test coverage',
    coordinatorConversationId: 1,
    status: 'active',
    members: [
      makeMember({ name: 'author', conversationId: 11 }),
      makeMember({
        name: 'verifier',
        conversationId: 12,
        access: 'readonly',
        isolation: 'inherit',
        cwd: '/repo',
        worktreeId: undefined,
      }),
      makeMember({
        name: 'retired',
        conversationId: 13,
        lifecycle: 'archived',
        archivedAt: 2_000,
      }),
    ],
    headSeq: 0,
    coordinatorNotifiedSeq: 0,
    coordinatorPendingSeq: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...over,
  }
}

export function makePost(seq: number, over: Partial<BoardPost> = {}): BoardPost {
  return {
    seq,
    groupId: 'grp_test_1',
    from: 'coordinator',
    to: ['author'],
    resolvedTargets: ['author'],
    wake: true,
    kind: 'brief',
    refs: [],
    body: `Task #${seq}`,
    createdAt: 1_000 + seq,
    ...over,
  }
}

export function makeMockConvSummary(
  id: number,
  cwd = '/repo',
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    title: `conv-${id}`,
    profileId: 'assistant',
    nodeId: 'local',
    cwd,
    model: 'faux/faux-1',
    thinkingLevel: 'off' as const,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    status: 'idle' as const,
    tags: [],
    createdAt: 1,
    updatedAt: 1,
    stateChangeSeq: 1,
    completionSeq: 0,
    ...over,
  }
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
  const docState = new Map<string, unknown>()
  const sessionState = new Map<number, unknown>()
  const boardViewDoc = {
    get: (cid: number) => sessionState.get(cid) ?? null,
    set: (cid: number, val: unknown) => {
      opts.onBoardViewSet?.(cid, val)
      sessionState.set(cid, val)
    },
    update: () => {},
    delete: (cid: number) => {
      sessionState.delete(cid)
    },
    listConversationIds: () => [...sessionState.keys()],
    flush: async () => {},
  }

  const fakeCtx = {
    pluginId: SWARM_PLUGIN_ID,
    dataDir: opts.dataDir ?? '/tmp/swarm-fake',
    consume: opts.consume ?? (() => []),
    doc: <T>(name: string, initial: T) => ({
      get: () => (docState.get(name) as T) ?? initial,
      set: (val: T) => {
        docState.set(name, val)
      },
      update: (fn: (cur: T) => T) => {
        docState.set(name, fn((docState.get(name) as T) ?? initial))
      },
      flush: async () => {},
    }),
    sessionDoc: () => boardViewDoc,
    hook: {
      onInput: () => {},
      onBeforeTurn: () => {},
      onAgentSpawn: () => {},
      onTurnSettled: () => {},
      ...opts.hook,
    },
    host: {
      isClosing: false,
      redact: (txt: string) => txt,
      manageConversation: () => () => {},
      listConversations: () => [...convs.values()],
      getConversationOwnership: () => 'human',
      listPlugins: () => [{ id: SWARM_PLUGIN_ID, enabled: true, status: 'active' }],
      profiles: { get: async () => ({ id: 'assistant', name: 'Assistant' }) },
      skills: {
        list: async () => [{ id: SWARM_SKILL_ID, name: 'swarm', references: [], managedByPlugin: SWARM_PLUGIN_ID }],
      },
      nodeIpc: { isOnline: () => true },
      executionEnv: () => ({ fileInfo: async () => ({ ok: true, value: { kind: 'directory' } }) }),
      resolveSpawnTarget: async (input: Record<string, unknown>) => {
        const parent = convs.get(input['parentConversationId'] as number) as {
          nodeId?: string; cwd?: string } | undefined
        const nodeId = (input['requestNodeId'] as string | undefined) ?? parent?.nodeId ?? 'local'
        const sourceCwd = (input['requestCwd'] as string | undefined) ?? parent?.cwd ?? '/repo'
        return { nodeId, sourceCwd, parentCwd: parent?.cwd }
      },
      createConversation: async (init: Record<string, unknown>) => {
        const id = nextConvId++
        const created = {
          id,
          ...init,
          ...(opts.defaultModel !== undefined ? { model: init['model'] ?? opts.defaultModel } : {}),
          status: 'idle',
          tags: (init['tags'] as string[] | undefined) ?? [],
        }
        convs.set(id, created)
        return created
      },
      forkConversation: async (id: number, forkOpts?: Record<string, unknown>) => {
        const newId = nextConvId++
        const src = convs.get(id) ?? {}
        const created = { ...src, id: newId, ...(forkOpts ?? {}), tags: [] }
        convs.set(newId, created)
        return created
      },
      updateConversation: async (id: number, patch: Record<string, unknown>) => {
        const next = { ...(convs.get(id) ?? { id }), ...patch }
        convs.set(id, next)
        return next
      },
      updateConversationGuarded: async (
        id: number,
        patch: Record<string, unknown>,
        guard?: { rejectIfPendingAsk?: boolean },
      ) => {
        const cur = convs.get(id) ?? { id }
        if (guard?.rejectIfPendingAsk === true && cur['status'] === 'blocked') {
          throw new HelmxError('ask_pending', `Cannot mutate conversation ${id} while an ask is pending`, 409, {
            conversationId: id,
          })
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
        const prev = locks.get(lockPath) ?? Promise.resolve()
        const run = prev.then(fn, fn)
        locks.set(
          lockPath,
          run.then(
            () => undefined,
            () => undefined,
          ),
        )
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

export function makeFakeGroupCoordinator(
  group: CollabGroupRecord,
  convs: Map<number, Record<string, unknown>>,
  opts: {
    posts?: BoardPost[]
    config?: Record<string, unknown>
    reportError?: (title: string, detail?: unknown) => void
    waitForWorkerSettled?: () => Promise<boolean>
    addMemberWithBrief?: (
      groupId: string,
      member: GroupMemberState,
      prompt: string,
    ) => Promise<{ post: { seq: number } }>
    appendPost?: (groupId: string, draft: Record<string, unknown>) => Promise<{ seq: number }>
  } = {},
) {
  const posts = opts.posts ?? []
  return {
    isActive: () => true,
    isShutdown: () => false,
    getConfig: () => resolveSwarmConfig(opts.config ?? {}),
    readConversationOrUndefined: (id: number) => convs.get(id),
    readMemberRuntime: (member: GroupMemberState) => convs.get(member.conversationId),
    settlingWorkers: new Set<string>(),
    reportError: opts.reportError ?? (() => {}),
    enqueueDispatch: async <T>(_k: string, fn: () => Promise<T>) => fn(),
    track: async <T>(_l: string, fn: () => Promise<T>) => fn(),
    ...(opts.waitForWorkerSettled ? { waitForWorkerSettled: opts.waitForWorkerSettled } : {}),
    groups: {
      getGroup: (id: string) => (id === group.id ? group : undefined),
      listGroups: () => [group],
      findActiveGroupByCoordinator: (cid: number) => (cid === group.coordinatorConversationId ? group : undefined),
      findLatestGroupForConversation: (cid: number) => (cid === group.coordinatorConversationId ? group : undefined),
      getPosts: () => posts,
      hasInflightWakeup: () => false,
      awaitInflightWakeup: async () => {},
      addMemberWithBrief:
        opts.addMemberWithBrief ??
        (async (_gid: string, member: GroupMemberState) => {
          group.members.push(member)
          return { post: { seq: 1 } }
        }),
      mutateGroup: async <T>(
        _id: string,
        fn: (draft: CollabGroupRecord, p: BoardPost[]) => { group: CollabGroupRecord; result: T },
      ) => fn(group, posts).result,
      ...(opts.appendPost ? { appendPost: opts.appendPost } : {}),
      afterMemberArchived: async () => {},
      syncProjections: () => {},
      syncCoordinatorProjection: () => {},
    },
  } as never
}

export function makeFakeHealingPair(
  fakeCtx: unknown,
  fakeCoordinator: unknown,
  group: CollabGroupRecord,
  posts: BoardPost[],
  opts: {
    resolveMemberLive?: (member: GroupMemberState) => {
      liveState: 'idle' | 'working' | 'blocked' | 'done' | 'error' | 'missing'
    }
    onWakeupRecoveryFailed?: (gid: string, name: string) => Promise<void>
    updateHeadSeqOnAppend?: boolean
  } = {},
) {
  const updateGroupMeta = async (_id: string, fn: (draft: CollabGroupRecord) => void) => {
    fn(group)
  }
  const updateMember = async (_id: string, name: string, fn: (m: GroupMemberState) => void) => {
    const t = group.members.find((m) => m.name === name)
    if (t) fn(t)
  }
  const dispatcher = createWakeDispatcher({
    ctx: fakeCtx as never,
    getCoordinator: () => fakeCoordinator as never,
    isAlive: () => true,
    getGroup: (id) => (id === group.id ? group : undefined),
    getPosts: () => posts,
    updateGroupMeta,
    updateMember,
    reportLockPath: (id) => `lock-report-${id}`,
    wakeupLockPath: (id, name) => `lock-wake-${id}-${name}`,
    resolveMemberLive: opts.resolveMemberLive ?? (() => ({ liveState: 'idle' })),
    getBusyActiveMemberNames: () => new Set<string>(),
    ...(opts.onWakeupRecoveryFailed ? { onWakeupRecoveryFailed: opts.onWakeupRecoveryFailed } : {}),
  })
  const healing = createMemberHealing({
    ctx: fakeCtx as never,
    getCoordinator: () => fakeCoordinator as never,
    isAlive: () => true,
    store: {
      getGroup: (id) => (id === group.id ? group : undefined),
      getPosts: () => posts,
      updateGroupMeta,
      updateMember,
      appendPost: async (_id, draft) => {
        const p = makePost(posts.length + 1, { ...draft, groupId: group.id })
        posts.push(p)
        if (opts.updateHeadSeqOnAppend) group.headSeq = p.seq
        return p
      },
      releaseManagedWorker: () => {},
    },
    logDiagnostic: () => {},
    dispatcher,
  })
  return { dispatcher, healing }
}

export function makeMockCollabRuntime(
  dataDir: string,
  opts: {
    isActive?: () => boolean
    locks?: Map<string, Promise<unknown>>
    host?: Record<string, unknown>
    reportError?: (title: string, detail: unknown) => void
    readConv?: (id: number) => unknown
    onBoardViewSet?: (cid: number, val: unknown) => void
  } = {},
) {
  const { rawCtx, boardViewDoc } = makeFakeSwarmCtx({
    dataDir,
    locks: opts.locks ?? new Map<string, Promise<unknown>>(),
    host: opts.host,
    onBoardViewSet: opts.onBoardViewSet,
  })
  const fakeCoordinator = {
    isActive: opts.isActive ?? (() => true),
    isShutdown: () => false,
    getConfig: () => resolveSwarmConfig({}),
    writeIndex: () => {},
    getDocs: () => ({
      boardBadges: { get: () => ({ byConversation: {} }), set: () => {}, update: () => {}, flush: async () => {} },
      boardView: boardViewDoc,
    }),
    settlingWorkers: new Map<string, number>(),
    reportError: opts.reportError ?? (() => {}),
    enqueueDispatch: async <T>(_k: string, fn: () => Promise<T>) => fn(),
    track: async <T>(_l: string, fn: () => Promise<T>) => fn(),
    readConversationOrUndefined: opts.readConv ?? ((id: number) => makeMockConvSummary(id, dataDir)),
    readMemberRuntime: (member: GroupMemberState) => {
      const reader = opts.readConv ?? ((id: number) => makeMockConvSummary(id, dataDir))
      return reader(member.conversationId)
    },
  } as never
  return { runtime: createCollabGroupRuntime(rawCtx as never, () => fakeCoordinator), fakeCtx: rawCtx }
}
