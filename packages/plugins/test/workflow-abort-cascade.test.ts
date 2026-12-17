/**
 * WorkflowService 级联取消契约测试：
 * abort(runId) 多级级联、cancelRunsUnderConversation、取消窗口防新任务、
 * human 红线守卫拒绝、迟到 onResolved 补杀、同步子代理取消、建连前后 resumable 标记与 resume 深度透传。
 */
import { strict as assert } from 'node:assert'
import { afterAll, describe, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HelmxError, type AgentNamespacedMeta, type AgentSpawnRequest, type ConversationSummary } from '@helmx/protocol'
import { parseWorkflowSpawnMeta } from '../src/contracts.js'
import { createMemoryKvStore, WorkflowService, type WorkflowServiceHost } from '../src/workflow/runs/index.js'
import { assertRejectsCode, makeConversationSummary, waitFor } from './helpers/plugin-test-env.js'

const conv = (id: number, parent?: number): ConversationSummary =>
  makeConversationSummary({ id, ...(parent !== undefined ? { parentConversationId: parent } : {}), model: 'x/y', createdAt: 0, updatedAt: 0 })

interface SpawnPlan {
  executionConversationId?: number
  resolveOnlyOnAbort?: boolean
  rejectOnAbort?: boolean
}

interface CascadeHost extends WorkflowServiceHost {
  conversations: Map<number, ConversationSummary>
  guardedAborts: number[]
  guardRejections: Set<number>
  guardHeld: Set<number>
  spawns: Array<Record<string, unknown>>
  plan: SpawnPlan
  releaseGuards(): void
  releaseSpawn(value?: unknown): void
}

function makeHost(convs: Array<[number, number?]>): CascadeHost {
  const conversations = new Map(convs.map(([id, parent]) => [id, conv(id, parent)]))
  const guardedAborts: number[] = []
  const guardRejections = new Set<number>()
  const guardHeld = new Set<number>()
  const guardWaiters: Array<() => void> = []
  const spawns: Array<Record<string, unknown>> = []
  let releaseCurrentSpawn: ((v: unknown) => void) | undefined
  const host: CascadeHost = {
    conversations, guardedAborts, guardRejections, guardHeld, spawns, plan: {},
    releaseGuards() { for (const r of guardWaiters.splice(0)) r() },
    releaseSpawn(v?: unknown) { releaseCurrentSpawn?.(v ?? 'done-result') },
    async spawnAgent(req) {
      spawns.push(req as unknown as Record<string, unknown>)
      const plan = host.plan
      const fire = () => { if (plan.executionConversationId !== undefined) req.onResolved?.({ conversationId: plan.executionConversationId, effectiveCwd: '/tmp' }) }
      if (!plan.resolveOnlyOnAbort) fire()
      return new Promise<unknown>((resolve, reject) => {
        releaseCurrentSpawn = resolve
        if (plan.rejectOnAbort !== false && req.signal) {
          const onAbort = () => { if (plan.resolveOnlyOnAbort) fire(); reject(new HelmxError('aborted', '子代理执行被取消', 409)) }
          if (req.signal.aborted) onAbort()
          else req.signal.addEventListener('abort', onAbort, { once: true })
        }
      })
    },
    async invokeAction() { throw new HelmxError('unknown_action', 'unused', 404) },
    listActions: () => [],
    getConversation(id) {
      const c = conversations.get(id)
      if (!c) throw new HelmxError('not_found', `会话不存在: ${id}`, 404)
      return c
    },
    async abortConversationGuarded(id) {
      guardedAborts.push(id)
      if (guardRejections.has(id)) throw new HelmxError('ownership_conflict', `会话 ${id} 归属 human`, 409)
      if (guardHeld.has(id)) await new Promise<void>((r) => { guardWaiters.push(r) })
    },
    emitEvent() {},
  }
  return host
}

const META = (name: string) => `export const meta = { name: "${name}", description: "t" }\n`
const SYNC_SCRIPT = `${META('cascade-sync')}return await agent("p", { label: "s1" })`
const FAST_SCRIPT = `${META('cascade-fast')}return 1`
const RESUME_SCRIPT = `${META('cascade-resume')}const a = await agent("p1", { label: "first" }); const b = await agent("p2", { resume: "first", maxSubagentDepth: 3 }); return [a, b]`
const until = (pred: () => boolean, message: string) => waitFor(pred, { timeoutMs: 5_000, intervalMs: 10, message })

describe('WorkflowService 级联取消', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'wf-cascade-'))
  afterAll(() => rmSync(dataDir, { recursive: true, force: true }))

  it('abort(runId) 多级级联（兄弟不牵连）与 cancelRunsUnderConversation 子树取消', async () => {
    const host = makeHost([[1], [11, 1], [21, 11], [12, 1], [99]])
    const service = new WorkflowService({ dataDir, host, kv: createMemoryKvStore() })
    try {
      host.plan = { executionConversationId: 11 }
      const r1 = await service.startBackgroundAgent({ parentConversationId: 1, prompt: '一级' })
      host.plan = { executionConversationId: 21 }
      const r2 = await service.startBackgroundAgent({ parentConversationId: 11, prompt: '二级' })
      host.plan = { executionConversationId: 12 }
      const sibling = await service.startBackgroundAgent({ parentConversationId: 1, prompt: '兄弟' })

      await service.abort(r1.run.id)
      assert.deepEqual([service.getRun(r1.run.id).status, service.getRun(r2.run.id).status, service.getRun(sibling.run.id).status], ['aborted', 'aborted', 'running'])
      assert.ok(host.guardedAborts.includes(11) && host.guardedAborts.includes(21))
      assert.equal(service.isConversationCancelling(1), false)
      assert.equal(service.isConversationCancelling(11), false)
      const sibDone = service.wait(sibling.run.id)
      host.releaseSpawn('sibling-done')
      await sibDone
      assert.equal(service.getRun(sibling.run.id).status, 'completed')

      // cancelRunsUnderConversation 取消整棵子树，无关会话 99 不受影响
      host.plan = { executionConversationId: 11 }
      const c1 = await service.startBackgroundAgent({ parentConversationId: 1, prompt: 'a' })
      host.plan = { executionConversationId: 21 }
      const c2 = await service.startBackgroundAgent({ parentConversationId: 11, prompt: 'b' })
      host.plan = { executionConversationId: 98 }
      const other = await service.startBackgroundAgent({ parentConversationId: 99, prompt: 'c' })
      await service.cancelRunsUnderConversation(1)
      assert.deepEqual([service.getRun(c1.run.id).status, service.getRun(c2.run.id).status, service.getRun(other.run.id).status], ['aborted', 'aborted', 'running'])
      const otherDone = service.wait(other.run.id)
      host.releaseSpawn('other-done')
      await otherDone
      assert.equal(service.getRun(other.run.id).status, 'completed')
    } finally {
      await service.close()
    }
  })

  it('取消窗口拒绝新任务并在解除后恢复；human 红线守卫拒绝不阻塞 run 终态', async () => {
    const host = makeHost([[1], [11, 1], [21, 11]])
    const service = new WorkflowService({ dataDir, host, kv: createMemoryKvStore() })
    try {
      host.plan = { executionConversationId: 11 }
      const r1 = await service.startBackgroundAgent({ parentConversationId: 1, prompt: '挂起' })
      host.guardHeld.add(11)
      const aborting = service.abort(r1.run.id)
      await until(() => host.guardedAborts.includes(11), '进入取消窗口')
      assert.equal(service.isConversationCancelling(11), true)

      await assertRejectsCode(() => service.run({ conversationId: 11, script: FAST_SCRIPT }), 'aborted', 409)
      host.plan = { executionConversationId: 21 }
      await assertRejectsCode(() => service.startBackgroundAgent({ parentConversationId: 11, prompt: '不该启动' }), 'aborted')

      host.releaseGuards()
      await aborting
      assert.equal(service.isConversationCancelling(11), false)
      const ok = await service.run({ conversationId: 11, script: FAST_SCRIPT })
      await service.wait(ok.id)
      assert.equal(service.getRun(ok.id).status, 'completed')

      // human 红线：守卫拒绝时确定结算 aborted 且不重试
      host.guardHeld.clear()
      host.guardedAborts.length = 0
      host.plan = { executionConversationId: 11 }
      const h1 = await service.startBackgroundAgent({ parentConversationId: 1, prompt: 'a' })
      host.plan = { executionConversationId: 21 }
      const h2 = await service.startBackgroundAgent({ parentConversationId: 11, prompt: 'b' })
      host.guardRejections.add(21)
      await service.abort(h1.run.id)
      assert.deepEqual([service.getRun(h1.run.id).status, service.getRun(h2.run.id).status], ['aborted', 'aborted'])
      assert.equal(host.guardedAborts.filter((id) => id === 21).length, 1)
    } finally {
      await service.close()
    }
  })

  it('迟到 onResolved 补杀、建连前后 resumable 标记、同步子代理取消与 resume 深度透传', async () => {
    const host = makeHost([[1], [11, 1], [31, 1], [41, 1], [51, 1]])
    const service = new WorkflowService({ dataDir, host, kv: createMemoryKvStore() })
    try {
      // 1) 迟到 onResolved 补杀
      host.plan = { executionConversationId: 11, resolveOnlyOnAbort: true, rejectOnAbort: true }
      const latePromise = service.startBackgroundAgent({ parentConversationId: 1, prompt: '迟到' })
      await until(() => host.spawns.length > 0 && service.listRuns().some((r) => r.kind === 'subagent' && r.status === 'running'), 'durable run 落地')
      const lateId = service.listRuns().find((r) => r.kind === 'subagent' && r.status === 'running')!.id
      await service.abort(lateId)
      const late = await latePromise
      assert.equal(service.getRun(late.run.id).status, 'aborted')
      assert.ok(host.guardedAborts.includes(11))

      // 2) 建连前中止 -> nonResumableCode=missing_execution_handle；建连后中止 -> resumable=true
      host.plan = { rejectOnAbort: true }
      const noHandleP = service.startBackgroundAgent({ parentConversationId: 1, prompt: '未建连' })
      await until(() => service.listRuns().some((r) => r.kind === 'subagent' && r.status === 'running'), '未建连 active')
      const noHandleId = service.listRuns().find((r) => r.kind === 'subagent' && r.status === 'running')!.id
      await service.abort(noHandleId)
      await assert.rejects(() => noHandleP)
      const noHandle = service.getRun(noHandleId)
      assert.deepEqual([noHandle.status, noHandle.resumable, noHandle.nonResumableCode], ['aborted', false, 'missing_execution_handle'])

      host.plan = { executionConversationId: 41, rejectOnAbort: true }
      const withHandle = await service.startBackgroundAgent({ parentConversationId: 1, prompt: '建连后' })
      await service.abort(withHandle.run.id)
      const withHandleRun = service.getRun(withHandle.run.id)
      assert.deepEqual([withHandleRun.status, withHandleRun.resumable, withHandleRun.nonResumableCode], ['aborted', true, undefined])

      // 3) 同步 SubagentWorkflow 取消
      host.plan = { executionConversationId: 31 }
      const syncRun = await service.run({ conversationId: 1, script: SYNC_SCRIPT })
      await until(() => service.getRun(syncRun.id).nodes?.some((n) => n.status === 'running') === true, 'agent running')
      await service.abort(syncRun.id)
      const finalSync = service.getRun(syncRun.id)
      assert.deepEqual([finalSync.status, finalSync.resumable, finalSync.nonResumableCode], ['aborted', true, undefined])
      assert.equal(finalSync.nodes?.some((n) => n.status === 'running' || n.status === 'pending'), false)
      assert.deepEqual([finalSync.nodes?.[0]?.status, typeof finalSync.nodes?.[0]?.settledAt, finalSync.nodes?.[0]?.error], ['aborted', 'number', 'Workflow aborted.'])
      assert.ok(host.guardedAborts.includes(31))

      // 4) resume 显式授权透传
      host.spawns.length = 0
      let call = 0
      host.spawnAgent = async (req: AgentSpawnRequest) => {
        host.spawns.push(req as unknown as Record<string, unknown>)
        call += 1
        req.onResolved?.({ conversationId: 50 + call, effectiveCwd: '/tmp' })
        return `ok-${call}`
      }
      const resumed = await service.run({ conversationId: 1, script: RESUME_SCRIPT })
      assert.deepEqual(await service.wait(resumed.id), ['ok-1', 'ok-2'])
      const resumeSpawn = host.spawns[1] as { resume?: string; meta?: AgentNamespacedMeta }
      assert.equal(parseWorkflowSpawnMeta(resumeSpawn.meta).maxSubagentDepth, 3)
      assert.equal(typeof resumeSpawn.resume, 'string')
    } finally {
      await service.close()
    }
  })
})
