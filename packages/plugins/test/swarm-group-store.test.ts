import assert from 'node:assert/strict'
import { test } from 'vitest'
import { assertRejectsCode, deferred } from '@helmx/test-kit'
import { useTempDir } from '@helmx/test-kit/node'
import { makeGroup, makeMember, makeMockCollabRuntime, makeMockConvSummary, writeGroupFixture } from './helpers/swarm-unit-harness.js'
import { readStoredGroup, withSwarmDb } from './helpers/swarm-storage.js'

test('concurrent brief and post replays preserve standby history and deliver only the pending range', async (t) => {
  const dir = useTempDir(t, 'swarm-replay-')
  const group = makeGroup({ members: [], peerHopsSinceCoordinator: 2 })
  writeGroupFixture(dir, group)
  const requests: string[] = []
  const { runtime } = makeMockCollabRuntime(t, dir, { host: {
    submitInputGuarded: async (_id: number, _text: string, opts: { requestId: string }) => { requests.push(opts.requestId) },
  } })
  await runtime.loadAllFromDisk()
  const brief = (wake: boolean) => runtime.addMemberWithBrief(group.id, makeMember({ dispatchKey: 'dispatch' }), 'brief', { wake })
  const [first, replay] = await Promise.all([brief(false), brief(true)])
  assert.deepEqual(replay, first)
  assert.deepEqual([first.group.peerHopsSinceCoordinator, first.member.briefPostSeq, first.member.readCursorSeq,
    first.member.pendingWakeupSeq, first.member.lastWakeTaskSeq], [undefined, 1, 0, 0, undefined])
  const send = (deferDelivery: boolean) => runtime.appendPost(group.id, {
    from: 'coordinator', kind: 'review', to: ['author'], resolvedTargets: ['author'], wake: true, refs: [1],
    body: deferDelivery ? 'review' : 'ignored', idempotencyKey: 'review', deferDelivery,
  })
  const original = await send(true)
  assert.deepEqual(requests, [])
  const replays = await Promise.all([send(false), send(false)])
  for (const replayed of replays) assert.deepEqual(replayed, original)
  await runtime.awaitInflightWakeup(group.id, 'author')
  await send(false)
  assert.deepEqual(requests, [`swarm-wakeup:${group.id}:author:1-2`])
  const saved = readStoredGroup(dir, group.id)
  assert.deepEqual([saved.headSeq, saved.members[0]?.lastWakeTaskSeq, saved.members[0]?.readCursorSeq], [2, 2, 2])
})

test('blockers publish one contiguous batch before scheduling the coordinator, with no effects for cancelled updates', async (t) => {
  const dir = useTempDir(t, 'swarm-batch-')
  const { runtime, coordinator } = makeMockCollabRuntime(t, dir)
  const { id } = await runtime.createGroup({ coordinatorConversationId: 1, title: 'Batch' })
  const scheduled: unknown[] = []
  coordinator.track = async (label, task) => {
    scheduled.push([label, readStoredGroup(dir, id).coordinatorPendingSeq, runtime.getGroup(id)?.headSeq,
      coordinator.readIndex().groups[0]?.headSeq, coordinator.getDocs().boardState.get(1)?.group.headSeq])
    return task()
  }
  assert.equal(await runtime.updateGroupMeta(id, (_, block) => { block('cancel'); return false }), false)
  await runtime.updateGroupMeta(id, (_, block) => block('deferred', undefined, { deferDelivery: true }))
  assert.deepEqual(scheduled, [])
  await runtime.updateGroupMeta(id, (_, block) => {
    block('immediate', 1)
    block('also deferred', 1, { deferDelivery: true })
  })
  assert.deepEqual(scheduled, [[`board-report:${id}`, 3, 3, 3, 3]])
  assert.deepEqual([...runtime.scanPosts(id)].map(p => [p.seq, p.body]), [[1, 'deferred'], [2, 'immediate'], [3, 'also deferred']])
})

test('a failed start releases all acquired worker holds and permits a clean retry', async (t) => {
  const dir = useTempDir(t, 'swarm-start-')
  const held: number[] = []
  let fail = true
  writeGroupFixture(dir, makeGroup())
  const { runtime } = makeMockCollabRuntime(t, dir, { host: {
    manageConversation: (id: number) => {
      if (fail && id === 12) throw new Error('hold failed')
      held.push(id)
      return () => held.splice(held.indexOf(id), 1)
    },
  } })
  await runtime.hydrateFromDisk()
  assert.deepEqual(held, [])
  await assert.rejects(runtime.loadAllFromDisk(), /hold failed/)
  assert.deepEqual(held, [])
  assert.deepEqual([...runtime.activeGroups()], [])
  fail = false
  await runtime.loadAllFromDisk()
  assert.deepEqual(held, [11, 12])
})

test('overlapping stops wait for the same active writer and reject queued writes before reopening', async (t) => {
  const dir = useTempDir(t, 'swarm-drain-')
  const { runtime } = makeMockCollabRuntime(t, dir)
  const { id } = await runtime.createGroup({ coordinatorConversationId: 1, title: 'Original' })
  const entered = deferred<void>(), resume = deferred<void>()
  const active = runtime.updateGroupMeta(id, async (draft) => {
    entered.resolve()
    await resume.promise
    draft.title = 'Committed'
  })
  await entered.promise
  const queued = assertRejectsCode(() => runtime.updateGroup(id, { title: 'Late' }), 'swarm_stopping', 409)
  const stops = Promise.all([runtime.stopAndClear(), runtime.stopAndClear()])
  await new Promise<void>(resolve => setImmediate(resolve))
  resume.resolve()
  await Promise.all([active, queued, stops])
  await runtime.loadAllFromDisk()
  assert.equal(runtime.getGroup(id)?.title, 'Committed')
})

test('a stop during reload prevents the previous drain from reopening the repository', async (t) => {
  const dir = useTempDir(t, 'swarm-stop-reload-')
  const group = makeGroup()
  writeGroupFixture(dir, group)
  const held = new Set<number>()
  const { runtime } = makeMockCollabRuntime(t, dir, { host: {
    manageConversation: (id: number) => { held.add(id); return () => held.delete(id) },
  } })
  await runtime.loadAllFromDisk()
  await runtime.stopAndClear()
  await Promise.all([runtime.loadAllFromDisk(), runtime.stopAndClear()])
  assert.equal(held.size, 0)
  assert.deepEqual([...runtime.activeGroups()], [])
  await assertRejectsCode(() => runtime.updateGroup(group.id, { title: 'Late' }), 'swarm_stopping', 409)
  await runtime.loadAllFromDisk()
  assert.equal(held.size, 2)
})

test('deletion releases protection only after archival commits and retains history while any archived conversation survives', async (t) => {
  const dir = useTempDir(t, 'swarm-delete-')
  const group = makeGroup({ members: [makeMember(), makeMember({ name: 'old', conversationId: 12, lifecycle: 'archived' })] })
  writeGroupFixture(dir, group)
  const live = new Set([1, 11, 12]), releases: string[] = []
  const { runtime } = makeMockCollabRuntime(t, dir, {
    readConv: id => live.has(id) ? makeMockConvSummary(id, dir) : undefined,
    host: {
      manageConversation: () => () => releases.push(`conversation:${readStoredGroup(dir, group.id).headSeq}`),
      invokeAction: async (_plugin: string, action: string) => { releases.push(`${action}:${readStoredGroup(dir, group.id).headSeq}`) },
    },
  })
  await runtime.loadAllFromDisk()
  live.delete(1)
  await runtime.onConversationDeleted(1)
  live.delete(11)
  withSwarmDb(dir, db => db.exec(`CREATE TRIGGER fail_archive BEFORE INSERT ON posts BEGIN SELECT RAISE(ABORT, 'archive failed'); END`))
  await assert.rejects(runtime.onConversationDeleted(11), /archive failed/)
  withSwarmDb(dir, db => db.exec('DROP TRIGGER fail_archive'))
  assert.deepEqual(releases, [])
  await runtime.onConversationDeleted(11)
  assert.deepEqual(releases, ['conversation:1', 'release_worktree_hold:1'])
  assert.equal(runtime.getGroup(group.id)?.archivedMemberCount, 2)
  live.delete(12)
  await Promise.all([runtime.onConversationDeleted(12), runtime.onConversationDeleted(12)])
  assert.equal(runtime.getGroup(group.id), undefined)
  assert.deepEqual([...runtime.scanPosts(group.id)], [])
})

test('orphan cleanup rechecks archived conversations inside the group lock on deletion and startup', async (t) => {
  const dir = useTempDir(t, 'swarm-orphan-')
  const group = makeGroup({ status: 'closed', members: [makeMember({ lifecycle: 'archived' })] })
  writeGroupFixture(dir, group)
  let restored = false
  const entered = deferred<void>(), resume = deferred<void>()
  const { runtime } = makeMockCollabRuntime(t, dir, {
    readConv: id => restored && id === 11 ? makeMockConvSummary(id, dir) : undefined,
    host: { withFileLock: async <T>(_key: string, fn: () => Promise<T>) => {
      entered.resolve()
      await resume.promise
      return fn()
    } },
  })
  await runtime.loadAllFromDisk()
  const deleting = runtime.onConversationDeleted(1)
  await entered.promise
  restored = true
  resume.resolve()
  await deleting
  assert.equal(runtime.getGroup(group.id)?.archivedMemberCount, 1)
  restored = false
  await runtime.reconcileRecoveredGroups()
  assert.equal(runtime.getGroup(group.id), undefined)
  assert.equal(withSwarmDb(dir, db => db.prepare('SELECT count(*) AS n FROM members').get()?.n), 0)
})

test('startup reconciliation stops scanning before touching a closed catalog', async (t) => {
  const dir = useTempDir(t, 'swarm-stop-recovery-')
  const entered = deferred<void>(), resume = deferred<void>()
  writeGroupFixture(dir, makeGroup({ members: [makeMember()] }))
  const calls: string[] = []
  const { runtime } = makeMockCollabRuntime(t, dir, { host: {
    invokeAction: async (_plugin: string, action: string) => {
      calls.push(action)
      entered.resolve()
      await resume.promise
      return { worktrees: [{ id: 'local:/repo/wt-author', status: 'active', hold: { pluginId: 'builtin:swarm', holdId: 'grp_test_1:author' } }] }
    },
  } })
  await runtime.loadAllFromDisk()
  const recovery = runtime.reconcileRecoveredGroups()
  await entered.promise
  await runtime.stopAndClear()
  resume.resolve()
  await recovery
  assert.deepEqual(calls, ['list_worktrees'])
  assert.throws(() => runtime.getGroup('grp_test_1'), { code: 'swarm_stopping' })
})
