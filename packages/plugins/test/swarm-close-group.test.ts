/** closeGroup 收尾序列与 boardPost worktree 容错行为锁定（纯内存 fake）。 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { HelmxError } from '@helmx/protocol'
import { assertRejectsCode } from '@helmx/test-kit'
import {
  ARCHIVED_COORDINATOR_TAG, ARCHIVED_WORKER_TAG, COORDINATOR_TAG, WORKER_TAG, nativeRuntimeKey,
  type CollabGroupRecord, type GroupMemberState, type WaitForWorkerSettledInput,
} from '../src/swarm/contracts.js'
import { createBoardHandlers } from '../src/swarm/actions-board.js'
import { createGroupHandlers, createSwarmDispatchGuard } from '../src/swarm/actions-group.js'
import { makeFakeGroupCoordinator, makeFakeSwarmCtx, makeGroup, makeMember as makeBaseMember } from './helpers/swarm-unit-harness.js'

const GROUP_ID = 'grp_close_1'
type GuardOpts = { expectedOwnership: string; expectedStateSeq?: number }
interface HarnessOptions {
  statusById?: Record<number, string>
  stateSeqById?: Record<number, number>
  inflightWakeupMembers?: string[]
  settlingWorkers?: number[]
  getGroup?: (active: CollabGroupRecord, call: number) => CollabGroupRecord | undefined
  onAbortGuarded?: (id: number, opts: GuardOpts) => Promise<void>
  keepBusyAfterAbort?: number[]
  onWaitForWorkerSettled?: (input: WaitForWorkerSettledInput) => Promise<boolean>
}

const makeMember = (over: Partial<GroupMemberState>): GroupMemberState =>
  makeBaseMember({ name: 'w1', isolation: 'inherit', cwd: '/repo', worktreeId: undefined, ...over })

function makeHarness(options: HarnessOptions = {}) {
  const group = makeGroup({
    id: GROUP_ID, title: 'Close Group Squad',
    members: [makeMember({ name: 'w1' }), makeMember({ name: 'w2', conversationId: 12 }), makeMember({ name: 'w3', conversationId: 13, access: 'readonly' })],
  })
  const convs = new Map<number, Record<string, unknown>>([[1, { id: 1, tags: [COORDINATOR_TAG], status: 'idle', stateChangeSeq: 1 }]])
  for (const id of [11, 12, 13]) {
    const status = options.statusById?.[id]
    if (status !== undefined) {
      convs.set(id, {
        id, tags: [WORKER_TAG], status, completionSeq: id, stateChangeSeq: options.stateSeqById?.[id] ?? 100 + id,
        ...(id === 11 ? { model: 'openai/gpt-5' } : id === 12 ? { model: 'anthropic/claude-sonnet-4-5' } : {}),
      })
    }
  }
  const calls: string[] = []
  const abortGuards: Array<{ id: number } & GuardOpts> = []
  let getGroupCalls = 0
  const inflight = new Set(options.inflightWakeupMembers ?? [])
  const { fakeCtx } = makeFakeSwarmCtx({
    convs,
    host: {
      updateConversation: async (id: number, patch: Record<string, unknown>) => {
        const next = { ...(convs.get(id) ?? { id }), ...patch }
        convs.set(id, next)
        calls.push(`tag:${id}:${JSON.stringify(patch['tags'])}`)
        return next
      },
      abortConversationGuarded: async (id: number, opts: GuardOpts) => {
        abortGuards.push({ id, ...opts })
        if (options.onAbortGuarded) await options.onAbortGuarded(id, opts)
        calls.push(`abort:${id}:${opts.expectedOwnership}`)
        const cur = convs.get(id)
        if (cur && !options.keepBusyAfterAbort?.includes(id)) convs.set(id, { ...cur, status: 'idle', completionSeq: Number(cur.completionSeq) + 1 })
      },
      invokeAction: async (_p: string, actionId: string) => { calls.push(`action:${actionId}`); return {} },
    },
  })
  const fakeCoordinator = makeFakeGroupCoordinator(group, convs, {
    config: { maxWorkersPerGroup: 8, maxPeerHopsWithoutCoordinator: 4 },
    settlingWorkers: (options.settlingWorkers ?? []).map((id) => nativeRuntimeKey(id)),
    ...(options.onWaitForWorkerSettled
      ? { waitForWorkerSettled: async (input) => { calls.push(`wait:${input.conversationId}`); return options.onWaitForWorkerSettled!(input) } }
      : {}),
    groups: {
      getGroup: (id: string) => (id !== group.id ? undefined : options.getGroup ? options.getGroup(group, ++getGroupCalls) : (++getGroupCalls, group)),
      findActiveGroupByCoordinator: () => undefined, findLatestGroupForConversation: () => undefined,
      hasInflightWakeup: (_gid: string, name: string) => inflight.has(name),
      updateGroupMeta: async (_id: string, fn: (draft: CollabGroupRecord) => void) => { calls.push('mutate'); fn(group) },
      syncCoordinatorProjection: (cid: number) => { calls.push(`sync:${cid}`) },
    },
  })
  const dispatchGuard = createSwarmDispatchGuard()
  return { group, dispatchGuard, handlers: createGroupHandlers(fakeCtx, fakeCoordinator, dispatchGuard), calls, abortGuards }
}

const isBusyError = (err: unknown, memberName: string): boolean =>
  err instanceof HelmxError && err.code === 'swarm_worker_busy' && err.status === 409 &&
  (err.details as Record<string, unknown>)['groupId'] === GROUP_ID && (err.details as Record<string, unknown>)['memberName'] === memberName

test.each([
  ['working 成员', { statusById: { 11: 'working', 12: 'idle' } }, 'w1'],
  ['在途唤醒（会话 idle）', { statusById: { 12: 'idle' }, inflightWakeupMembers: ['w2'] }, 'w2'],
  ['结算中（会话 idle）', { statusById: { 12: 'idle' }, settlingWorkers: [12] }, 'w2'],
] as const)('closeGroup：在途成员（%s）默认 409 swarm_worker_busy，不产生收尾写入且释放 closing 标记', async (_label, opts, memberName) => {
  const h = makeHarness(opts as HarnessOptions)
  await assert.rejects(() => h.handlers.closeGroup({ groupId: GROUP_ID }, 1), (err: unknown) => isBusyError(err, memberName))
  assert.deepEqual([h.calls, h.group.status, h.dispatchGuard.isClosing(GROUP_ID)], [[], 'active', false])
})

test('closeGroup：abortRunning 只中止 working/blocked 成员（expectedOwnership: helmx），按序落 closed 终态、打归档标签并同步投影', async () => {
  const h = makeHarness({ statusById: { 11: 'working', 12: 'blocked', 13: 'idle' } })
  assert.deepEqual(await h.handlers.closeGroup({ groupId: GROUP_ID, abortRunning: true, summary: '  收尾说明  ' }, 1), { closed: true, groupId: GROUP_ID, retainedWorktrees: [] })
  assert.deepEqual(h.calls.filter((c) => c.startsWith('abort:')), ['abort:11:helmx', 'abort:12:helmx'])
  assert.deepEqual(h.abortGuards, [{ id: 11, expectedOwnership: 'helmx', expectedStateSeq: 111 }, { id: 12, expectedOwnership: 'helmx', expectedStateSeq: 112 }])
  assert.deepEqual([h.group.status, h.group.closeSummary, h.dispatchGuard.isClosing(GROUP_ID)], ['closed', '收尾说明', false])
  assert.deepEqual(h.group.members.map((m) => [m.lifecycle, m.model]), [['archived', 'openai/gpt-5'], ['archived', 'anthropic/claude-sonnet-4-5'], ['archived', undefined]])
  const [mutateAt, workerTagAt, coordTagAt, syncAt] = [h.calls.indexOf('mutate'), h.calls.findIndex((c) => c.startsWith('tag:11:')), h.calls.findIndex((c) => c.startsWith('tag:1:')), h.calls.indexOf('sync:1')]
  assert.ok(mutateAt >= 0 && mutateAt < workerTagAt && workerTagAt < coordTagAt && coordTagAt < syncAt, h.calls.join(' | '))
  for (const expectedTag of [`tag:11:${JSON.stringify([ARCHIVED_WORKER_TAG])}`, `tag:13:${JSON.stringify([ARCHIVED_WORKER_TAG])}`, `tag:1:${JSON.stringify([ARCHIVED_COORDINATOR_TAG])}`]) {
    assert.ok(h.calls.includes(expectedTag))
  }
})

test('closeGroup：入队后复核已结单直接返回；CAS state_seq_conflict 透传且不落 closed；两阶段中止与卡死拒绝', async () => {
  const retained = { memberName: 'w1', nodeId: 'local', worktreeId: 'local:/repo/wt-w1', branch: 'helmx/w1', path: '/repo/wt-w1', commitsAhead: 1 }
  const alreadyClosed = makeHarness({ getGroup: (active, call) => (call === 1 ? active : { ...active, status: 'closed', closedAt: 2_000, retainedWorktrees: [retained] }) })
  assert.deepEqual(await alreadyClosed.handlers.closeGroup({ groupId: GROUP_ID }, 1), { closed: true, groupId: GROUP_ID, retainedWorktrees: [retained] })
  assert.deepEqual([alreadyClosed.calls, alreadyClosed.dispatchGuard.isClosing(GROUP_ID)], [[], false])

  const casConflict = makeHarness({
    statusById: { 11: 'working' }, stateSeqById: { 11: 42 },
    onAbortGuarded: async () => { throw new HelmxError('state_seq_conflict', 'stale stateChangeSeq', 409, { currentSeq: 43, expectedSeq: 42 }) },
  })
  await assertRejectsCode(() => casConflict.handlers.closeGroup({ groupId: GROUP_ID, abortRunning: true }, 1), 'state_seq_conflict', 409)
  assert.deepEqual([casConflict.abortGuards, casConflict.group.status, casConflict.dispatchGuard.isClosing(GROUP_ID)], [[{ id: 11, expectedOwnership: 'helmx', expectedStateSeq: 42 }], 'active', false])

  const twoPhase = makeHarness({
    statusById: { 11: 'working', 12: 'blocked', 13: 'idle' },
    onWaitForWorkerSettled: async ({ memberKey, conversationId, minCompletionSeq }) => {
      assert.deepEqual([memberKey, minCompletionSeq], [nativeRuntimeKey(conversationId), conversationId + 1])
      return true
    },
  })
  await twoPhase.handlers.closeGroup({ groupId: GROUP_ID, abortRunning: true }, 1)
  const [a11, a12, w11, w12] = ['abort:11:helmx', 'abort:12:helmx', 'wait:11', 'wait:12'].map((k) => twoPhase.calls.indexOf(k))
  assert.ok(a11! >= 0 && a12! > a11! && w11! > a12! && w12! > a12!, twoPhase.calls.join(' | '))

  const stuck = makeHarness({ statusById: { 11: 'blocked', 12: 'idle', 13: 'idle' }, keepBusyAfterAbort: [11], onWaitForWorkerSettled: async () => false })
  await assert.rejects(() => stuck.handlers.closeGroup({ groupId: GROUP_ID, abortRunning: true }, 1), (err: unknown) => isBusyError(err, 'w1'))
  assert.deepEqual([stuck.group.status, stuck.dispatchGuard.isClosing(GROUP_ID)], ['active', false])
})

test('boardPost：worktree 已停用/动作不可用/记录缺失时 done 与 handoff 仍落板且省略快照；node_offline 等真实故障继续抛出', async () => {
  const makeBoard = (errCode: string, status: number, worktreeId: string, forbidAppend = false) => {
    const worker = makeMember({ name: 'w1', conversationId: 11, worktreeId })
    const group = makeGroup({ id: GROUP_ID, members: [worker] })
    const posts: Array<Record<string, unknown>> = []
    const { boardPost } = createBoardHandlers(
      makeFakeSwarmCtx({ host: { invokeAction: async () => { throw new HelmxError(errCode, `simulated ${errCode}`, status) } } }).fakeCtx,
      {
        groups: {
          findGroupByParticipant: (cid: number) => (cid === 11 ? { group, role: 'worker' as const, member: worker } : undefined),
          getGroup: (id: string) => (id === group.id ? group : undefined), admitPost: async (_id: string, _bytes: number, fn: () => Promise<unknown>) => fn(),
          appendPost: async (_gid: string, post: Record<string, unknown>) => {
            if (forbidAppend) throw new Error('appendPost must not run on non-ignorable inspect_worktree failure')
            const saved = { seq: posts.length + 1, createdAt: 2_000, ...post }
            posts.push(saved)
            return saved
          },
        },
      } as never,
    )
    return { boardPost, posts }
  }
  for (const errCode of ['plugin_disabled', 'unknown_action', 'not_found'] as const) {
    const { boardPost, posts } = makeBoard(errCode, errCode === 'not_found' ? 404 : 409, 'local:/repo/wt-w1')
    for (const [kind, body] of [['done', 'finished'], ['handoff', 'ready for review']] as const) {
      const res = await boardPost({ to: ['coordinator'], kind, body }, 11)
      assert.deepEqual([res.post.kind, res.post.worktreeSnapshot], [kind, undefined])
    }
    assert.equal(posts.length, 2)
  }
  await assertRejectsCode(() => makeBoard('node_offline', 409, 'remote:/repo/wt-w1', true).boardPost({ to: ['coordinator'], kind: 'done', body: 'blocked' }, 11), 'node_offline', 409)
})
