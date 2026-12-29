import { createKeyedMutex } from '@helmx/env-io'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { redactJsonValue, type HelmxPluginContext } from '@helmx/protocol'
import { resolveWorkBinding, workIdentity } from '../contracts.js'
import { createSwarmAdmission } from './admission.js'
import {
  assertCollabGroupRecord, groupClosedError, groupNotFoundError, isLifecycleTeardownError, swarmError,
  type BoardPost, type CollabGroupRecord, type CollabGroupRuntime, type SwarmCoordinator,
} from './contracts.js'
import { openSwarmStore } from './group-disk.js'

type Store = ReturnType<typeof openSwarmStore>
type SaveGroup = (record: CollabGroupRecord, posts?: readonly BoardPost[]) => CollabGroupRecord

/** Owns the SQLite handle, active records and their conversation holds. Only publish committed records. */
export function createGroupRepository(
  ctx: HelmxPluginContext, getCoordinator: () => SwarmCoordinator, isStopping: () => boolean,
  forgetReport: (id: string) => void,
) {
  const active = new Map<string, CollabGroupRecord>()
  const releases = new Map<number, () => void>()
  let storage: Store | undefined
  const store = () => {
    if (isStopping() && !storage) throw swarmError('swarm_stopping', 'Swarm 已停止', 409)
    return storage ??= openSwarmStore(ctx.dataDir)
  }
  const catalog = (): Omit<Store['catalog'], 'put'> => store().catalog
  const board = (): Omit<Store['board'], 'insert'> => store().board
  const getGroup = (id: string) => active.get(id) ?? catalog().getClosed(id)
  const findActiveGroupByCoordinator = (id: number) => {
    for (const group of active.values()) if (group.coordinatorConversationId === id) return group
    return undefined
  }

  const releaseWorker = (id: number): void => {
    const release = releases.get(id)
    if (!release) return
    releases.delete(id)
    try { release() } catch (err) {
      if (!isLifecycleTeardownError(err)) getCoordinator().reportError(`释放受管 Worker 会话 #${id} 保护失败`, err)
    }
  }
  const acquireWorkers = (group: CollabGroupRecord, acquired?: number[]): void => {
    const coord = getCoordinator()
    if (isStopping() || !coord.isActive() || group.status !== 'active') return
    for (const { lifecycle, conversationId: id } of group.members) {
      if (lifecycle !== 'active' || releases.has(id) || !coord.readConversationOrUndefined(id)) continue
      releases.set(id, ctx.host.manageConversation(id))
      acquired?.push(id)
    }
  }
  const retire = (group: CollabGroupRecord): void => {
    active.delete(group.id)
    forgetReport(group.id)
    for (const member of group.members) releaseWorker(member.conversationId)
  }
  const save: SaveGroup = (record, posts) => {
    const clean = assertCollabGroupRecord(redactJsonValue(record, text => ctx.host.redact(text)))
    const acquired: number[] = []
    let saved: CollabGroupRecord
    try {
      acquireWorkers(clean, acquired)
      saved = store().commit(clean, posts)
    } catch (error) {
      for (const id of acquired) releaseWorker(id)
      throw error
    }
    // SQLite moves archived members out of the returned record. Release from the full change set.
    if (saved.status === 'active') {
      active.set(saved.id, saved)
      for (const member of clean.members) if (member.lifecycle === 'archived') releaseWorker(member.conversationId)
    } else retire(clean)
    return saved
  }

  const admitControlWrite = createSwarmAdmission({ count: 256, bytes: 1024 * 1024, groupCount: 48, groupBytes: 128 * 1024 })
  const admitGroupWrite = createSwarmAdmission({ count: 256, bytes: 8 * 1024 * 1024, groupCount: 48, groupBytes: 1024 * 1024 })
  const groupQueue = createKeyedMutex<string>()
  const admitCreate = createSwarmAdmission({ count: 128, bytes: 2 * 1024 * 1024, groupCount: 24, groupBytes: 256 * 1024 })
  const coordCreateQueue = createKeyedMutex<number>()
  const lockKey = (id: string, task: string) => join(ctx.dataDir, 'locks', id, task)
  const assertRunning = () => {
    if (isStopping()) throw swarmError('swarm_stopping', 'Swarm 正在停止', 409)
  }
  const runLocked = <T>(id: string, fn: () => Promise<T>, bytes?: number): Promise<T> =>
    (bytes === undefined ? admitControlWrite : admitGroupWrite)(id, bytes ?? 1024, () => groupQueue.run(id, async () => {
      assertRunning()
      return ctx.host.withFileLock(lockKey(id, 'write'), fn)
    }))

  const withGroup = <T>(id: string, fn: (group: CollabGroupRecord, save: SaveGroup) => Promise<T>, bytes?: number): Promise<T> =>
    runLocked(id, async () => {
      const current = getGroup(id)
      if (!current) throw groupNotFoundError(id)
      return fn(current, save)
    }, bytes)

  const createGroup = (input: Parameters<CollabGroupRuntime['createGroup']>[0], onCreated: (group: CollabGroupRecord) => void) => {
    const { coordinatorConversationId: coordinatorId, title, objective, createKey } = input
    const bytes = 1024 + 2 * (title.length + (objective?.length ?? 0) + (createKey?.length ?? 0))
    return admitCreate(String(coordinatorId), bytes, () => coordCreateQueue.run(coordinatorId, async () => {
      assertRunning()
      const key = createKey === undefined ? undefined : ctx.host.redact(createKey)
      const existing = findActiveGroupByCoordinator(coordinatorId)
      if (existing) {
        if (key !== undefined && existing.createKey === key) return existing
        throw swarmError('swarm_group_already_active', `会话 #${coordinatorId} 已存在活跃协作组 '${existing.id}'（同会话限 1 个活跃组）`, 409, { conversationId: coordinatorId, groupId: existing.id })
      }
      if (key !== undefined) {
        const closedId = catalog().closedCreationId(coordinatorId, key)
        if (closedId) throw groupClosedError(closedId, '原建组请求已结单，不能重放')
      }
      const now = Date.now(), id = `grp_${now.toString(36)}_${randomUUID().replaceAll('-', '').slice(0, 8)}`
      const record: CollabGroupRecord = {
        id, title: title.trim(), coordinatorConversationId: coordinatorId,
        status: 'active', members: [], headSeq: 0, coordinatorNotifiedSeq: 0, coordinatorPendingSeq: 0, createdAt: now, updatedAt: now,
        ...(objective?.trim() ? { objective: objective.trim() } : {}), ...(createKey !== undefined ? { createKey } : {}),
      }
      const saved = await runLocked(id, async () => {
        const binding = resolveWorkBinding(ctx, coordinatorId, input.workId, input.inputIds)
        return save({ ...record, ...(input.source && { source: input.source }), ...workIdentity(binding) })
      }, 1024 + 2 * (record.title.length + (record.objective?.length ?? 0)))
      onCreated(saved)
      return saved
    }))
  }

  return {
    active: active as ReadonlyMap<string, CollabGroupRecord>, catalog, board, lockKey,
    getGroup, findActiveGroupByCoordinator, withGroup, createGroup,
    async ifPresent(id: string, fn: (group: CollabGroupRecord, save: SaveGroup) => Promise<void>) {
      await runLocked(id, async () => {
        const group = getGroup(id)
        if (group) await fn(group, save)
      })
    },
    async removeIf(id: string, eligible: (group: CollabGroupRecord) => boolean, cleanup: (group: CollabGroupRecord) => Promise<void>) {
      return runLocked(id, async () => {
        const current = getGroup(id)
        if (isStopping() || !current || !eligible(current)) return
        store().remove(id)
        retire(current)
        await cleanup(current)
        return current
      })
    },
    isOpen: () => storage !== undefined,
    hydrate() {
      // Finish the SQLite scan before updating detached coordinators during exclusive prepare.
      for (const group of catalog().activeGroups()) active.set(group.id, group)
      for (const group of active.values()) {
        if (!group.coordinatorDetached && !getCoordinator().readConversationOrUndefined(group.coordinatorConversationId)) {
          save({ ...group, coordinatorDetached: true, updatedAt: Date.now() })
        }
      }
    },
    acquireWorkerHolds() { for (const group of active.values()) acquireWorkers(group) },
    async drain() { await coordCreateQueue.drain(); await groupQueue.drain() },
    close() {
      for (const id of releases.keys()) releaseWorker(id)
      active.clear()
      storage?.close()
      storage = undefined
    },
  }
}
