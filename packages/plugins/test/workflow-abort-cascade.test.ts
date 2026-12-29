/**
 * WorkflowService 级联取消契约测试：
 * abort(runId) 多级级联、cancelRunsUnderConversation、取消窗口防新任务、
 * human 红线守卫拒绝、迟到 onResolved 补杀、同步子代理取消、建连前后 resumable 标记与 resume 深度透传。
 */
import { strict as assert } from 'node:assert'
import { describe, it, vi, type TestContext } from 'vitest'
import { HelmxError, type AgentSpawnRequest, type HelmxPluginContext } from '@helmx/protocol'
import { parseWorkflowSpawnMeta } from '../src/contracts.js'
import { assertRejectsCode, createTempDir, deferred, makeConversationSummary, waitFor } from './helpers/plugin-test-env.js'
import { executeSubagentDispatch, InflightSubagentRegistry } from '../src/workflow/dispatch-core.js'
import { RUN_SETUP_TIMEOUT_MS } from '../src/workflow/budgets.js'
import { WorkflowService } from '../src/workflow/runs/index.js'
import { makeWorkflowServiceHost } from './helpers/workflow-plugin-host-harness.js'

const META = (name: string) => `export const meta = { name: "${name}", description: "t" }\n`
const SYNC_SCRIPT = `${META('cascade-sync')}return await agent("p", { label: "s1" })`
const FAST_SCRIPT = `${META('cascade-fast')}return 1`
const RESUME_SCRIPT = `${META('cascade-resume')}const a = await agent("p1", { label: "first" }); const b = await agent("p2", { resume: "first", maxSubagentDepth: 3 }); return [a, b]`
const until = (pred: () => boolean, message: string) => waitFor(pred, { timeoutMs: 5_000, intervalMs: 10, message })

describe('WorkflowService 级联取消', () => {
  function setup(t: TestContext, convs: Array<[number, number?]>) {
    const parents = new Map(convs.map(([id, parent]) => [id, parent]))
    const guard = deferred<void>()
    const owners = new Map<number, string>()
    const guardedAborts: number[] = []
    const spawns: AgentSpawnRequest[] = []
    const plan = { child: undefined as number | undefined, late: false, hold: 0, reject: 0 }
    let releaseSpawn: () => void
    const host = makeWorkflowServiceHost({
      async spawnAgent(req) {
        spawns.push(req)
        const { child, late } = plan
        const fire = () => {
          if (child === undefined) return
          owners.set(child, parseWorkflowSpawnMeta(req.meta).runId!)
          req.onResolved?.({ conversationId: child })
        }
        if (!late) fire()
        const turn = deferred<string>()
        releaseSpawn = () => turn.resolve('done')
        const abort = () => {
          if (late) fire()
          turn.reject(new HelmxError('aborted', '子代理执行被取消', 409))
        }
        if (req.signal?.aborted) abort()
        else req.signal?.addEventListener('abort', abort, { once: true })
        return turn.promise
      },
      getConversation(id) {
        if (!parents.has(id)) throw new HelmxError('not_found', `会话不存在: ${id}`, 404)
        return makeConversationSummary({ id, parentConversationId: parents.get(id), model: 'x/y', createdAt: 0, updatedAt: 0 })
      },
      async abortConversationGuarded(id) {
        guardedAborts.push(id)
        if (plan.reject === id) throw new HelmxError('ownership_conflict', `会话 ${id} 归属 human`, 409)
        if (plan.hold === id) await guard.promise
      },
    })
    const service = new WorkflowService({ dataDir: createTempDir(t, 'wf-cascade-'), host, ownsChild: (id, runId) => owners.get(id) === runId })
    t.onTestFinished(() => {
      guard.resolve()
      return service.close()
    })
    const start = (parentConversationId: number, child: number | undefined, prompt: string, late = false) => {
      plan.child = child
      plan.late = late
      return service.startBackgroundAgent({ parentConversationId, prompt })
    }
    return { host, service, start, plan, guard, owners, guardedAborts, spawns, complete: () => releaseSpawn() }
  }

  it('abort(runId) 多级级联（兄弟不牵连）与 cancelRunsUnderConversation 子树取消', async (t) => {
    const { service, start, guardedAborts, complete } = setup(t, [[1], [11, 1], [21, 11], [12, 1], [99]])
    for (const scope of ['run', 'conversation']) {
      const parent = await start(1, 11, '一级')
      const child = await start(11, 21, '二级')
      const survivor = scope === 'run' ? await start(1, 12, '兄弟') : await start(99, 98, '无关会话')
      guardedAborts.length = 0
      if (scope === 'run') await service.abort(parent.run.id)
      else await service.cancelRunsUnderConversation(1)
      assert.deepEqual([parent, child, survivor].map(({ run }) => service.getRun(run.id).status), ['aborted', 'aborted', 'running'])
      assert.ok(guardedAborts.includes(11) && guardedAborts.includes(21))
      for (const id of [1, 11]) assert.equal(service.isConversationCancelling(id), false)
      const done = service.wait(survivor.run.id)
      complete()
      await done
      assert.equal(service.getRun(survivor.run.id).status, 'completed')
    }
  })

  it('已结算的中间运行仍连接当前归属的孙会话，末级不能中止根', async (t) => {
    const { service, start, complete, guardedAborts, plan, guard } = setup(t, [[1], [11, 1], [21, 11], [31, 21]])
    const root = await start(1, 11, '一级')
    const middle = await start(11, 21, '二级')
    complete()
    await service.wait(middle.run.id)
    const leaf = await start(21, 31, '三级')
    await assertRejectsCode(() => service.abort(root.run.id, 31), 'self_mutation_forbidden', 409)
    await assertRejectsCode(() => service.abort(root.run.id, undefined, leaf.run.id), 'self_mutation_forbidden', 409)
    assert.deepEqual(guardedAborts, [])
    plan.hold = 31
    const stopping = service.abort(root.run.id)
    await service.wait(root.run.id)
    // The root has left the live registry while the leaf is still draining.
    assert.equal(service.isConversationCancelling(31), true)
    await assertRejectsCode(() => service.abort(root.run.id, 31), 'self_mutation_forbidden', 409)
    guard.resolve()
    await stopping
    assert.deepEqual([root, middle, leaf].map(({ run }) => service.getRun(run.id).status), ['aborted', 'completed', 'aborted'])
    assert.deepEqual(guardedAborts.sort(), [11, 31])
  })

  it('同目标动作沿已结算的上游级联，不牵连同会话独立运行', async (t) => {
    const { service, start } = setup(t, [[1], [11, 1]])
    const root = await start(1, 11, '一级')
    const source = (upstreamExecutionId: string) => ({ conversationId: 1, upstreamExecutionId })
    const middle = await service.run({ conversationId: 1, script: FAST_SCRIPT }, { source: source(root.run.id) })
    await service.wait(middle.id)
    const script = `${META('cascade-leaf')}await sleep(60000)`
    const leaf = await service.run({ conversationId: 1, script }, { source: source(middle.id) })
    const sibling = await service.run({ conversationId: 1, script })
    const prior = await service.run({ conversationId: 1, script }, { source: source(root.run.id) })
    await service.abort(prior.id)
    const resumed = await service.run({ resumeFromRunId: prior.id }, { source: { conversationId: 1, requestId: 'new', inputId: 'new' } })
    assert.equal(resumed.source?.upstreamExecutionId, prior.id)
    await service.abort(root.run.id)
    assert.deepEqual([middle, leaf, sibling, resumed].map(run => service.getRun(run.id).status), ['completed', 'aborted', 'running', 'running'])
    await Promise.all([sibling, resumed].map(run => service.abort(run.id)))
  })

  it('独立 subagent 续接不继承旧运行的取消边界', async t => {
    const { service, start, plan, owners, complete, guardedAborts } = setup(t, [[1], [11, 1], [21, 1]])
    const root = await start(1, 11, 'root')
    plan.child = 21
    const middle = await service.startBackgroundAgent({ parentConversationId: 1, prompt: 'middle' }, {
      source: { conversationId: 1, requestId: 'original', inputId: 'original', upstreamExecutionId: root.run.id },
    })
    complete()
    await service.wait(middle.run.id)
    const resumed = await executeSubagentDispatch({ host: { redact: (s: string) => s } } as HelmxPluginContext, {
      workflows: service, assertCanSpawn() {}, inflightSubagents: new InflightSubagentRegistry(),
      resolveBackground: () => ({ ok: true, background: true }),
    }, { prompt: 'new', resume: middle.run.id }, {
      conversationId: 1, callId: 'new-call', source: { conversationId: 1, requestId: 'new', inputId: 'new' },
    })
    assert.equal(owners.get(21), resumed.runId)
    await service.abort(root.run.id, 21, resumed.runId)
    assert.equal(service.getRun(resumed.runId).status, 'running')
    assert.deepEqual(guardedAborts, [11])
    complete()
    await service.wait(resumed.runId)
  })

  it('已结算的中间运行失去归属后，旧上游记录不能跨过接管边界', async (t) => {
    const { service, host, start, complete, owners } = setup(t, [[1], [11, 1], [21, 11]])
    const root = await start(1, 11, '一级')
    const middle = await start(11, 21, '二级')
    const leaf = await service.run({ conversationId: 21, script: `${META('takeover')}await sleep(60000)` }, {
      source: { conversationId: 21, upstreamExecutionId: middle.run.id },
    })
    complete()
    await service.wait(middle.run.id)
    const entered = deferred<void>(), read = deferred<string>()
    host.readSkillFile = async () => { entered.resolve(); return read.promise }
    const pending = service.run({ conversationId: 21, skill: { skillId: 'cascade', path: 'child.js' } }, { source: leaf.source })
    await entered.promise
    owners.set(21, 'another-run')
    await service.abort(root.run.id, 21, leaf.id)
    read.resolve(FAST_SCRIPT)
    assert.equal(await service.wait((await pending).id), 1)
    assert.equal(service.getRun(leaf.id).status, 'running')
    await service.abort(leaf.id)
  })

  for (const childFirst of [true, false]) {
    it(`并发中止逐调用者校验，${childFirst ? '子会话' : '外部'}先请求`, async (t) => {
      const { service, start, guardedAborts } = setup(t, [[1], [11, 1]])
      const { run } = await start(1, 11, '挂起')
      const callers = childFirst ? [11, undefined] : [undefined, 11]
      const results = await Promise.allSettled(callers.map(caller => service.abort(run.id, caller)))
      const [child, external] = childFirst ? results : results.reverse()
      assert.ok(child?.status === 'rejected' && child.reason instanceof HelmxError)
      assert.equal(child.reason.code, 'self_mutation_forbidden')
      assert.equal(external?.status, 'fulfilled')
      assert.equal(service.getRun(run.id).status, 'aborted')
      assert.deepEqual(guardedAborts, [11])
    })
  }

  it('扩展边界遇到已接管的孙会话即停止，不能沿旧血缘绕过归属', async (t) => {
    const { service, start, owners, plan, guard } = setup(t, [[1], [11, 1], [21, 11], [31, 21]])
    const root = await start(1, 11, '一级')
    const middle = await start(11, 21, '二级')
    owners.set(21, 'another-run')
    const survivor = await start(21, 31, '已接管')
    plan.hold = 11
    const stopping = service.abort(root.run.id, 31)
    assert.equal(service.isConversationCancelling(11), true)
    assert.equal(service.isConversationCancelling(21), false)
    guard.resolve()
    await stopping
    assert.deepEqual([root, middle, survivor].map(({ run }) => service.getRun(run.id).status), ['aborted', 'aborted', 'running'])
    await service.abort(survivor.run.id)
  })

  it('取消窗口拒绝新任务并在解除后恢复；human 红线守卫拒绝不阻塞 run 终态', async (t) => {
    const { service, start, guardedAborts, plan, guard } = setup(t, [[1], [11, 1], [21, 11]])
    const r1 = await start(1, 11, '挂起')
    plan.hold = 11
    const aborting = service.abort(r1.run.id)
    await until(() => guardedAborts.includes(11), '进入取消窗口')
    assert.equal(service.isConversationCancelling(11), true)

    await assertRejectsCode(() => service.run({ conversationId: 11, script: FAST_SCRIPT }), 'aborted', 409)
    await assertRejectsCode(() => start(11, 21, '不该启动'), 'aborted')

    guard.resolve()
    await aborting
    assert.equal(service.isConversationCancelling(11), false)
    const ok = await service.run({ conversationId: 11, script: FAST_SCRIPT })
    await service.wait(ok.id)
    assert.equal(service.getRun(ok.id).status, 'completed')

    // human 红线：守卫拒绝时确定结算 aborted 且不重试
    plan.hold = 0
    guardedAborts.length = 0
    const h1 = await start(1, 11, 'a')
    const h2 = await start(11, 21, 'b')
    plan.reject = 21
    await service.abort(h1.run.id)
    assert.deepEqual([service.getRun(h1.run.id).status, service.getRun(h2.run.id).status], ['aborted', 'aborted'])
    assert.equal(guardedAborts.filter((id) => id === 21).length, 1)
  })

  it('脚本读取跨过父运行取消，迟到的派生和已取消的调用不得启动，同目标独立请求照常运行', async (t) => {
    const { service, host, start } = setup(t, [[1], [11, 1]])
    const { run } = await start(1, 11, '一级')
    const upstream = { source: { conversationId: 1, upstreamExecutionId: run.id }, nesting: { depth: 0, scripts: [] } }
    const entered = deferred<void>(), read = deferred<string>()
    const controller = new AbortController()
    let reads = 0
    host.readSkillFile = async () => {
      if (++reads === 4) entered.resolve()
      return read.promise
    }
    const request = { conversationId: 1, skill: { skillId: 'cascade', path: 'child.js' } }
    const results = Promise.allSettled([
      service.run(request, { signal: controller.signal }),
      service.run(request, { upstream }),
      service.run({ ...request, conversationId: 11 }),
      service.run(request),
    ])
    await entered.promise
    controller.abort()
    await service.abort(run.id)
    read.resolve(FAST_SCRIPT)
    const outcomes = await results
    assert.deepEqual(outcomes.map(r => r.status === 'rejected' ? r.reason.code : 'started'), ['aborted', 'aborted', 'aborted', 'started'])
    await assertRejectsCode(() => service.run({ conversationId: 1, script: FAST_SCRIPT }, { upstream }), 'aborted', 409)
    assert.equal(service.listRuns().length, 2)
    const independent = outcomes[3]!
    assert.ok(independent.status === 'fulfilled')
    assert.equal(await service.wait(independent.value.id), 1)
  })

  it('启动与取消同轮发生时，已结算中间层的迟到动作也不得趁窗口注册', async (t) => {
    const { service, start, plan, guard, spawns } = setup(t, [[1], [11, 1]])
    const { run } = await start(1, 11, '一级')
    const middle = await service.run({ conversationId: 1, script: FAST_SCRIPT }, { source: { upstreamExecutionId: run.id } })
    await service.wait(middle.id)
    const upstream = { source: { upstreamExecutionId: middle.id }, nesting: { depth: 1, scripts: [] } }
    const request = { conversationId: 1, script: FAST_SCRIPT }
    const starting = service.run(request, { upstream })
    plan.hold = 11
    const stopping = service.abort(run.id)
    await assertRejectsCode(() => starting, 'aborted', 409)
    await assertRejectsCode(() => service.run(request, { upstream }), 'aborted', 409)
    await assertRejectsCode(() => service.startBackgroundAgent({ parentConversationId: 1, prompt: '迟到' }, { upstream }), 'aborted', 409)
    assert.equal(spawns.length, 1)
    guard.resolve()
    await stopping
    await assertRejectsCode(() => service.run(request, { upstream }), 'aborted', 409)
    assert.equal(service.listRuns().length, 2)
  })

  it('启动超时仅结算一次，迟到的子会话仍守卫中止且不改写失败终态', async (t) => {
    const entered = deferred<AgentSpawnRequest>(), finished = deferred<string>()
    const aborted: number[] = [], settled: string[] = []
    const host = makeWorkflowServiceHost({
      spawnAgent(request) {
        entered.resolve(request)
        return finished.promise
      },
      async abortConversationGuarded(id) { aborted.push(id) },
      onRunSettled(run) { settled.push(run.id) },
    })
    const service = new WorkflowService({ dataDir: createTempDir(t, 'wf-setup-timeout-'), host })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const launch = service.startBackgroundAgent({ parentConversationId: 1, prompt: '超时' })
      const request = await entered.promise
      const rejected = assertRejectsCode(() => launch, 'workflow_setup_timeout', 504)
      vi.advanceTimersByTime(RUN_SETUP_TIMEOUT_MS)
      await rejected
      assert.equal(request.signal?.aborted, true)
      request.onResolved?.({ conversationId: 17 })
      finished.resolve('迟到的结果')
      await service.close()
      const [run] = service.listRuns()
      assert.deepEqual([aborted, settled, run?.status, run?.errorCode], [[17], [run?.id], 'failed', 'workflow_setup_timeout'])
    } finally {
      vi.useRealTimers()
      finished.resolve('cleanup')
      await service.close()
    }
  })

  it('迟到 onResolved 补杀、建连前后 resumable 标记、同步子代理取消与 resume 深度透传', async (t) => {
    const { host, service, start, spawns, guardedAborts, plan } = setup(t, [[1], [11, 1], [31, 1], [41, 1], [51, 1]])
    // 1) 迟到 onResolved 补杀；2) 建连前后对比可续接标记
    for (const [child, prompt, late] of [[11, '迟到', true], [undefined, '未建连', false], [41, '建连后', false]] as const) {
      const launching = start(1, child, prompt, late)
      const running = () => service.listRuns().find((r) => r.kind === 'subagent' && r.status === 'running')
      if (child !== undefined && !late) await launching
      else await until(() => spawns.length > 0 && !!running(), `${prompt} active`)
      const { id } = running()!
      await service.abort(id)
      if (child === undefined) await assert.rejects(launching)
      else assert.equal((await launching).run.id, id)
      const run = service.getRun(id)
      assert.equal(run.status, 'aborted')
      if (late) assert.ok(guardedAborts.includes(11))
      else assert.deepEqual([run.resumable, run.nonResumableCode], child ? [true, undefined] : [false, 'missing_execution_handle'])
    }

    // 3) 同步 SubagentWorkflow 取消
    plan.child = 31
    const syncRun = await service.run({ conversationId: 1, script: SYNC_SCRIPT })
    await until(() => service.getRun(syncRun.id).nodes?.some((n) => n.status === 'running') === true, 'agent running')
    await service.abort(syncRun.id)
    const finalSync = service.getRun(syncRun.id)
    assert.deepEqual([finalSync.status, finalSync.resumable, finalSync.nonResumableCode], ['aborted', true, undefined])
    assert.equal(finalSync.nodes?.some((n) => n.status === 'running' || n.status === 'pending'), false)
    assert.deepEqual([finalSync.nodes?.[0]?.status, typeof finalSync.nodes?.[0]?.settledAt, finalSync.nodes?.[0]?.error], ['aborted', 'number', 'Workflow aborted.'])
    assert.ok(guardedAborts.includes(31))

    // 4) resume 显式授权透传
    spawns.length = 0
    host.spawnAgent = async (req) => {
      const call = spawns.push(req)
      req.onResolved?.({ conversationId: 50 + call, effectiveCwd: '/tmp' })
      return `ok-${call}`
    }
    const resumed = await service.run({ conversationId: 1, script: RESUME_SCRIPT })
    assert.deepEqual(await service.wait(resumed.id), ['ok-1', 'ok-2'])
    const resumeSpawn = spawns[1]!
    assert.equal(parseWorkflowSpawnMeta(resumeSpawn.meta).maxSubagentDepth, 3)
    assert.equal(typeof resumeSpawn.resume, 'string')
  })
})
