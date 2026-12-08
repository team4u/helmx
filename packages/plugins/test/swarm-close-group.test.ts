/**
 * closeGroup 收尾序列的行为锁定（纯内存 fake，零 git / 零全局副作用）。
 *
 * - 在途成员：默认 409 swarm_worker_busy，且不产生任何收尾写入；closing 标记在失败出口同样释放；
 * - abortRunning：只对 working / blocked 成员发起受守护中止（expectedOwnership: 'helmx'），随后照常收尾；
 * - 入队后复核到协作组已结单：直接返回已结单结果，不重复收尾；
 * - 正常收尾顺序：落 closed 终态（成员归档、closeSummary 去空白）→ 打归档标签 → 同步主控投影。
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { HelmxError } from '@helmx/protocol'
import {
  ARCHIVED_COORDINATOR_TAG,
  ARCHIVED_WORKER_TAG,
  COORDINATOR_TAG,
  WORKER_TAG,
  nativeRuntimeKey,
  type CollabGroupRecord,
  type GroupMemberState,
} from '../src/swarm/contracts.js'
import { createBoardHandlers } from '../src/swarm/actions-board.js'
import { createGroupHandlers, createSwarmDispatchGuard, type SwarmDispatchGuard } from '../src/swarm/actions-group.js'

const GROUP_ID = 'grp_close_1'

interface HarnessOptions {
  /** conversationId → status；未列出的工作成员会话视为不存在。 */
  statusById?: Record<number, string>
  /** conversationId → stateChangeSeq；缺省 100 + id。 */
  stateSeqById?: Record<number, number>
  inflightWakeupMembers?: string[]
  settlingWorkers?: number[]
  /** 按 getGroup 调用序号（从 1 起）覆盖返回值，默认始终返回 active 协作组。 */
  getGroup?: (active: CollabGroupRecord, call: number) => CollabGroupRecord | undefined
  /** 可选覆盖 abortConversationGuarded，用于模拟 CAS 冲突等故障。 */
  onAbortGuarded?: (id: number, opts: { expectedOwnership: string; expectedStateSeq?: number }) => Promise<void>
  /** 中止后仍保持忙碌的会话 ID（模拟阻塞未退）。 */
  keepBusyAfterAbort?: number[]
  /** 可选注入 waitForWorkerSettled 钩子。 */
  onWaitForWorkerSettled?: (input: { conversationId: number; memberName: string }) => Promise<boolean>
}

interface Harness {
  group: CollabGroupRecord
  dispatchGuard: SwarmDispatchGuard
  handlers: ReturnType<typeof createGroupHandlers>
  /** 宿主 / 协调者副作用轨迹：`abort:<id>:<ownership>`、`tag:<id>:<tags>`、`mutate`、`sync:<id>`。 */
  calls: string[]
  /** abortConversationGuarded 透传的完整守卫参数记录。 */
  abortGuards: Array<{ id: number; expectedOwnership: string; expectedStateSeq?: number }>
}

function makeMember(over: Partial<GroupMemberState>): GroupMemberState {
  return {
    name: 'w1',
    conversationId: 11,
    profileId: 'assistant',
    access: 'readwrite',
    isolation: 'inherit',
    nodeId: 'local',
    cwd: '/repo',
    lifecycle: 'active',
    readCursorSeq: 0,
    pendingWakeupSeq: 0,
    createdAt: 1_000,
    ...over,
  }
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const group: CollabGroupRecord = {
    id: GROUP_ID,
    title: 'Close Group Squad',
    coordinatorConversationId: 1,
    status: 'active',
    members: [makeMember({ name: 'w1' }), makeMember({ name: 'w2', conversationId: 12 }), makeMember({ name: 'w3', conversationId: 13, access: 'readonly' })],
    headSeq: 0,
    coordinatorNotifiedSeq: 0,
    coordinatorPendingSeq: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
  }
  const convs = new Map<number, Record<string, unknown>>([[1, { id: 1, tags: [COORDINATOR_TAG], status: 'idle', stateChangeSeq: 1 }]])
  for (const id of [11, 12, 13]) {
    const status = options.statusById?.[id]
    if (status !== undefined) {
      convs.set(id, {
        id,
        tags: [WORKER_TAG],
        status,
        stateChangeSeq: options.stateSeqById?.[id] ?? 100 + id,
        ...(id === 11 ? { model: 'openai/gpt-5' } : id === 12 ? { model: 'anthropic/claude-sonnet-4-5' } : {}),
      })
    }
  }
  const calls: string[] = []
  const abortGuards: Array<{ id: number; expectedOwnership: string; expectedStateSeq?: number }> = []
  let getGroupCalls = 0
  const inflight = new Set(options.inflightWakeupMembers ?? [])
  const fakeCtx = {
    host: {
      updateConversation: async (id: number, patch: Record<string, unknown>) => {
        const next = { ...(convs.get(id) ?? { id }), ...patch }
        convs.set(id, next)
        calls.push(`tag:${id}:${JSON.stringify(patch['tags'])}`)
        return next
      },
      abortConversationGuarded: async (id: number, opts: { expectedOwnership: string; expectedStateSeq?: number }) => {
        abortGuards.push({ id, ...opts })
        if (options.onAbortGuarded) {
          await options.onAbortGuarded(id, opts)
        }
        calls.push(`abort:${id}:${opts.expectedOwnership}`)
        if (!options.keepBusyAfterAbort?.includes(id)) {
          const cur = convs.get(id)
          if (cur) convs.set(id, { ...cur, status: 'idle' })
        }
      },
      invokeAction: async (_pluginId: string, actionId: string) => {
        calls.push(`action:${actionId}`)
        return {}
      },
    },
  } as never
  const fakeCoordinator = {
    getConfig: () => ({ maxWorkersPerGroup: 8, boardPreviewLimit: 60, maxPeerHopsWithoutCoordinator: 4 }),
    readConversationOrUndefined: (id: number) => convs.get(id),
    readMemberRuntime: (m: GroupMemberState) => (m.conversationId !== undefined ? convs.get(m.conversationId) : undefined),
    drivers: { disposeExternalMember: async () => {} },
    settlingWorkers: new Set((options.settlingWorkers ?? []).map((id) => nativeRuntimeKey(id))),
    reportError: () => {},
    enqueueDispatch: async <T>(_key: string, fn: () => Promise<T>) => fn(),
    track: async <T>(_label: string, fn: () => Promise<T>) => fn(),
    ...(options.onWaitForWorkerSettled
      ? {
          waitForWorkerSettled: async (input: { conversationId?: number; memberName: string }) => {
            calls.push(`wait:${input.conversationId}`)
            return options.onWaitForWorkerSettled!({ conversationId: input.conversationId!, memberName: input.memberName })
          },
        }
      : {}),
    groups: {
      getGroup: (id: string) => {
        if (id !== group.id) return undefined
        getGroupCalls += 1
        return options.getGroup ? options.getGroup(group, getGroupCalls) : group
      },
      listGroups: () => [group],
      findActiveGroupByCoordinator: () => undefined,
      findLatestGroupForConversation: () => undefined,
      hasInflightWakeup: (_groupId: string, name: string) => inflight.has(name),
      awaitInflightWakeup: async () => {},
      mutateGroup: async <T>(_id: string, fn: (draft: CollabGroupRecord, posts: never[]) => { group: CollabGroupRecord; result: T }) => {
        calls.push('mutate')
        return fn(group, []).result
      },
      afterMemberArchived: async () => {},
      syncProjections: () => {},
      syncCoordinatorProjection: (coordinatorConversationId: number) => {
        calls.push(`sync:${coordinatorConversationId}`)
      },
    },
  } as never
  const dispatchGuard = createSwarmDispatchGuard()
  return { group, dispatchGuard, handlers: createGroupHandlers(fakeCtx, fakeCoordinator, dispatchGuard), calls, abortGuards }
}

function isBusyError(err: unknown, memberName: string): boolean {
  if (!(err instanceof HelmxError) || err.code !== 'swarm_worker_busy' || err.status !== 409) return false
  const details = err.details as Record<string, unknown>
  return details['groupId'] === GROUP_ID && details['memberName'] === memberName
}

test('closeGroup：在途成员（working / 在途唤醒 / 结算中）默认 409 swarm_worker_busy，不产生任何收尾写入且释放 closing 标记', async () => {
  const working = makeHarness({ statusById: { 11: 'working', 12: 'idle' } })
  await assert.rejects(working.handlers.closeGroup({ groupId: GROUP_ID }, 1), (err: unknown) => isBusyError(err, 'w1'))
  assert.deepEqual(working.calls, [])
  assert.equal(working.group.status, 'active')
  assert.equal(working.dispatchGuard.isClosing(GROUP_ID), false)

  // 会话不存在的成员不视为在途；在途唤醒与结算中即使会话 idle 也算在途，错误指向第一个在途成员。
  const inflight = makeHarness({ statusById: { 12: 'idle' }, inflightWakeupMembers: ['w2'] })
  await assert.rejects(inflight.handlers.closeGroup({ groupId: GROUP_ID }, 1), (err: unknown) => isBusyError(err, 'w2'))
  const settling = makeHarness({ statusById: { 12: 'idle' }, settlingWorkers: [12] })
  await assert.rejects(settling.handlers.closeGroup({ groupId: GROUP_ID }, 1), (err: unknown) => isBusyError(err, 'w2'))
  assert.deepEqual(settling.calls, [])
  assert.equal(settling.dispatchGuard.isClosing(GROUP_ID), false)
})

test('closeGroup：abortRunning 只中止 working / blocked 成员（expectedOwnership: helmx），随后按序落 closed 终态、打归档标签并同步投影', async () => {
  const h = makeHarness({ statusById: { 11: 'working', 12: 'blocked', 13: 'idle' } })
  const closed = await h.handlers.closeGroup({ groupId: GROUP_ID, abortRunning: true, summary: '  收尾说明  ' }, 1)
  assert.deepEqual(closed, { closed: true, groupId: GROUP_ID, retainedWorktrees: [] })
  assert.deepEqual(
    h.calls.filter((c) => c.startsWith('abort:')),
    ['abort:11:helmx', 'abort:12:helmx'],
  )
  assert.deepEqual(h.abortGuards, [
    { id: 11, expectedOwnership: 'helmx', expectedStateSeq: 111 },
    { id: 12, expectedOwnership: 'helmx', expectedStateSeq: 112 },
  ])
  assert.equal(h.group.status, 'closed')
  assert.equal(h.group.closeSummary, '收尾说明')
  assert.deepEqual(
    h.group.members.map((m) => m.lifecycle),
    ['archived', 'archived', 'archived'],
  )
  assert.equal(h.group.members[0]!.model, 'openai/gpt-5')
  assert.equal(h.group.members[1]!.model, 'anthropic/claude-sonnet-4-5')
  assert.equal(h.group.members[2]!.model, undefined)
  assert.equal(h.dispatchGuard.isClosing(GROUP_ID), false)

  const mutateAt = h.calls.indexOf('mutate')
  const workerTagAt = h.calls.findIndex((c) => c.startsWith('tag:11:'))
  const coordinatorTagAt = h.calls.findIndex((c) => c.startsWith('tag:1:'))
  const syncAt = h.calls.indexOf('sync:1')
  assert.ok(mutateAt >= 0 && mutateAt < workerTagAt && workerTagAt < coordinatorTagAt && coordinatorTagAt < syncAt, h.calls.join(' | '))
  assert.ok(h.calls.includes(`tag:11:${JSON.stringify([ARCHIVED_WORKER_TAG])}`))
  assert.ok(h.calls.includes(`tag:13:${JSON.stringify([ARCHIVED_WORKER_TAG])}`))
  assert.ok(h.calls.includes(`tag:1:${JSON.stringify([ARCHIVED_COORDINATOR_TAG])}`))
})

test('closeGroup：入队后复核到协作组已结单时直接返回已结单结果，不重复收尾', async () => {
  const retained = { memberName: 'w1', nodeId: 'local', worktreeId: 'local:/repo/wt-w1', branch: 'helmx/w1', path: '/repo/wt-w1', commitsAhead: 1 }
  // 第一次 getGroup（入队前解析）仍为 active；第二次（队列内复核）已被并发结单。
  const h = makeHarness({
    getGroup: (active, call) => (call === 1 ? active : { ...active, status: 'closed', closedAt: 2_000, retainedWorktrees: [retained] }),
  })
  const closed = await h.handlers.closeGroup({ groupId: GROUP_ID }, 1)
  assert.deepEqual(closed, { closed: true, groupId: GROUP_ID, retainedWorktrees: [retained] })
  assert.deepEqual(h.calls, [])
  assert.equal(h.dispatchGuard.isClosing(GROUP_ID), false)
})

test('closeGroup：abortConversationGuarded 遇 409 state_seq_conflict 时透传 CAS 冲突、不落 closed 且释放 closing 标记', async () => {
  const h = makeHarness({
    statusById: { 11: 'working' },
    stateSeqById: { 11: 42 },
    onAbortGuarded: async () => {
      throw new HelmxError('state_seq_conflict', 'stale stateChangeSeq', 409, { currentSeq: 43, expectedSeq: 42 })
    },
  })
  await assert.rejects(
    () => h.handlers.closeGroup({ groupId: GROUP_ID, abortRunning: true }, 1),
    (err: unknown) => err instanceof HelmxError && err.code === 'state_seq_conflict' && err.status === 409,
  )
  assert.deepEqual(h.abortGuards, [{ id: 11, expectedOwnership: 'helmx', expectedStateSeq: 42 }])
  assert.equal(h.group.status, 'active')
  assert.equal(h.dispatchGuard.isClosing(GROUP_ID), false)
})

test('closeGroup：abortRunning 先全员中止再并发等结算；结算后仍忙则诚实拒绝 409 swarm_worker_busy', async () => {
  const twoPhase = makeHarness({
    statusById: { 11: 'working', 12: 'blocked', 13: 'idle' },
    onWaitForWorkerSettled: async () => true,
  })
  await twoPhase.handlers.closeGroup({ groupId: GROUP_ID, abortRunning: true }, 1)
  const abort11At = twoPhase.calls.indexOf('abort:11:helmx')
  const abort12At = twoPhase.calls.indexOf('abort:12:helmx')
  const wait11At = twoPhase.calls.indexOf('wait:11')
  const wait12At = twoPhase.calls.indexOf('wait:12')
  assert.ok(abort11At >= 0 && abort12At > abort11At, twoPhase.calls.join(' | '))
  assert.ok(wait11At > abort12At && wait12At > abort12At, 'all busy members must be aborted before Phase 2 wait')

  const stuck = makeHarness({
    statusById: { 11: 'blocked', 12: 'idle', 13: 'idle' },
    keepBusyAfterAbort: [11],
    onWaitForWorkerSettled: async () => false,
  })
  await assert.rejects(
    () => stuck.handlers.closeGroup({ groupId: GROUP_ID, abortRunning: true }, 1),
    (err: unknown) => isBusyError(err, 'w1'),
  )
  assert.equal(stuck.group.status, 'active')
  assert.equal(stuck.dispatchGuard.isClosing(GROUP_ID), false)
})

test('boardPost：worktree 已停用/动作不可用/记录缺失时 done 与 handoff 仍落板且省略快照；node_offline 等真实故障继续抛出', async () => {
  for (const errCode of ['plugin_disabled', 'unknown_action', 'not_found'] as const) {
    const worker = makeMember({ name: 'w1', conversationId: 11, worktreeId: 'local:/repo/wt-w1' })
    const group: CollabGroupRecord = {
      id: GROUP_ID,
      title: 'Worktree Tolerance',
      coordinatorConversationId: 1,
      status: 'active',
      members: [worker],
      headSeq: 0,
      coordinatorNotifiedSeq: 0,
      coordinatorPendingSeq: 0,
      createdAt: 1_000,
      updatedAt: 1_000,
    }
    const posts: Array<Record<string, unknown>> = []
    const ctx = {
      host: {
        invokeAction: async () => {
          throw new HelmxError(errCode, `simulated ${errCode}`, errCode === 'not_found' ? 404 : 409)
        },
      },
    } as never
    const coordinator = {
      groups: {
        findGroupByParticipant: (cid: number) =>
          cid === 11 ? { group, role: 'worker' as const, member: worker } : undefined,
        getGroup: (id: string) => (id === group.id ? group : undefined),
        getPosts: () => posts as never[],
        appendPost: async (_gid: string, post: Record<string, unknown>) => {
          const saved = { seq: posts.length + 1, createdAt: 2_000, ...post }
          posts.push(saved)
          return saved
        },
      },
    } as never
    const { boardPost } = createBoardHandlers(ctx, coordinator)

    const doneRes = await boardPost({ to: ['coordinator'], kind: 'done', body: 'finished' }, 11)
    assert.equal(doneRes.post.kind, 'done')
    assert.equal(doneRes.post.worktreeSnapshot, undefined)

    const handoffRes = await boardPost({ to: ['coordinator'], kind: 'handoff', body: 'ready for review' }, 11)
    assert.equal(handoffRes.post.kind, 'handoff')
    assert.equal(handoffRes.post.worktreeSnapshot, undefined)
    assert.equal(posts.length, 2)
  }

  // 非可忽略故障（如远端节点离线）不得静默吞掉
  const worker = makeMember({ name: 'w1', conversationId: 11, worktreeId: 'remote:/repo/wt-w1' })
  const group: CollabGroupRecord = {
    id: GROUP_ID,
    title: 'Offline Propagation',
    coordinatorConversationId: 1,
    status: 'active',
    members: [worker],
    headSeq: 0,
    coordinatorNotifiedSeq: 0,
    coordinatorPendingSeq: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
  }
  const { boardPost } = createBoardHandlers(
    {
      host: {
        invokeAction: async () => {
          throw new HelmxError('node_offline', 'remote node is offline', 409)
        },
      },
    } as never,
    {
      groups: {
        findGroupByParticipant: () => ({ group, role: 'worker' as const, member: worker }),
        getGroup: () => group,
        getPosts: () => [],
        appendPost: async () => {
          throw new Error('appendPost must not run when inspect_worktree fails with node_offline')
        },
      },
    } as never,
  )
  await assert.rejects(
    () => boardPost({ to: ['coordinator'], kind: 'done', body: 'blocked on inspect' }, 11),
    (err: unknown) => err instanceof HelmxError && err.code === 'node_offline' && err.status === 409,
  )
})
