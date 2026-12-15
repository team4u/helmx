/**
 * `agent_spawn` continuation (`runAround`) contract tests:
 * around wrapping, priority nesting, handled short-circuit, duplicate/late/mixed `next()` rejection,
 * unawaited `next()` & post-next throw join semantics, empty pipeline, transform+around, and hook-kind guard.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { HelmxError, type AgentSpawnRequest } from '@helmx/protocol'
import { HookPipeline } from '../src/plugins/hooks.js'
import { deferred } from './helpers.js'
import { rejectsCode } from './helpers/plugin-fixture.js'

const spawnReq = (over: Partial<AgentSpawnRequest> = {}): AgentSpawnRequest => ({
  parentConversationId: 1,
  prompt: 'test spawn',
  ...over,
})

test('runAround basic, nested priority order, empty pipeline, and transform+continuation', async () => {
  // 1. Empty pipeline runs defaultRun directly.
  const empty = new HookPipeline<'agent_spawn'>('agent_spawn')
  assert.equal(await empty.runAround(spawnReq(), async (f) => `native:${f.prompt}`), 'native:test spawn')

  // 2. Basic around wraps before/after and rewrites request once.
  const basic = new HookPipeline<'agent_spawn'>('agent_spawn')
  const order: string[] = []
  let runs = 0
  basic.add('test:around', async (req, next) => {
    order.push('before')
    const res = await next({ ...req, prompt: 'rewritten' })
    order.push('after')
    return res
  })
  assert.equal(
    await basic.runAround(spawnReq(), async (f) => {
      runs += 1
      assert.equal(f.prompt, 'rewritten')
      return `native:${f.prompt}`
    }),
    'native:rewritten',
  )
  assert.equal(runs, 1)
  assert.deepEqual(order, ['before', 'after'])

  // 3. Nested double plugins: higher priority runs outermost, both after hooks execute.
  const nested = new HookPipeline<'agent_spawn'>('agent_spawn')
  const nestOrder: string[] = []
  let nestRuns = 0
  nested.add('test:inner', async (req, next) => {
    nestOrder.push('inner-before')
    const r = await next(req)
    nestOrder.push('inner-after')
    return r
  }, 100)
  nested.add('test:outer', async (req, next) => {
    nestOrder.push('outer-before')
    const r = await next({ ...req, agentType: 'outer-seen' })
    nestOrder.push('outer-after')
    return r
  }, 200)
  assert.equal(
    await nested.runAround(spawnReq(), async (f) => {
      nestRuns += 1
      assert.equal(f.agentType, 'outer-seen')
      return 'done'
    }),
    'done',
  )
  assert.equal(nestRuns, 1)
  assert.deepEqual(nestOrder, ['outer-before', 'inner-before', 'inner-after', 'outer-after'])

  // 4. Transform (priority 300) applies before continuation (priority 200).
  const mixed = new HookPipeline<'agent_spawn'>('agent_spawn')
  let mixRuns = 0
  mixed.add('test:transformer', async (req) => ({ action: 'transform' as const, value: { ...req, cwd: '/transformed' } }), 300)
  mixed.add('test:wrapper', async (req, next) => {
    assert.equal(req.cwd, '/transformed')
    return next(req)
  }, 200)
  assert.equal(
    await mixed.runAround(spawnReq(), async (f) => {
      mixRuns += 1
      assert.equal(f.cwd, '/transformed')
      return 'mixed-ok'
    }),
    'mixed-ok',
  )
  assert.equal(mixRuns, 1)
})

test('runAround handled short-circuit and invalid next()/return/hook-kind rejections', async () => {
  // 1. Handled short-circuit skips defaultRun; late next() after settlement rejects.
  const handled = new HookPipeline<'agent_spawn'>('agent_spawn')
  let defaultRuns = 0
  let capturedNext!: (req: AgentSpawnRequest) => Promise<unknown>
  handled.add('test:taker', async (_req, next) => {
    capturedNext = next
    return { action: 'handled' as const, result: 'taken-over' }
  })
  assert.equal(await handled.runAround(spawnReq(), async () => { defaultRuns += 1; return 'native' }), 'taken-over')
  assert.equal(defaultRuns, 0)
  await rejectsCode(() => capturedNext(spawnReq()), 'invalid_hook_result')

  // 2. Duplicate next() rejects with invalid_hook_result while first chain completes once.
  const dup = new HookPipeline<'agent_spawn'>('agent_spawn')
  let dupRuns = 0
  let secondErr: unknown
  dup.add('test:double', async (req, next) => {
    const first = await next(req)
    try { await next(req) } catch (err) { secondErr = err }
    return first
  })
  assert.equal(await dup.runAround(spawnReq(), async () => { dupRuns += 1; return 'native-once' }), 'native-once')
  assert.equal(dupRuns, 1)
  assert.ok(secondErr instanceof HelmxError && secondErr.code === 'invalid_hook_result' && secondErr.message.includes('duplicate invoke next'))

  // 3. Returning handled after calling next() explicitly rejects.
  const mixed = new HookPipeline<'agent_spawn'>('agent_spawn')
  mixed.add('test:mixed', async (req, next) => {
    void next(req).catch(() => {})
    return { action: 'handled' as const, result: 'wrong' }
  })
  await rejectsCode(() => mixed.runAround(spawnReq(), async () => 'native'), 'invalid_hook_result', undefined, 'must not again return')

  // 4. Non-agent_spawn hook rejects runAround.
  const inputPipe = new HookPipeline<'input'>('input')
  await rejectsCode(() => inputPipe.runAround({ conversationId: 1, input: { text: 't' } } as never, async () => undefined as never), 'invalid_hook_invocation')
})

test('runAround unawaited next() and post-next throw join background chain without double execution', async () => {
  // 1. Unawaited next(): host joins background chain and propagates result once.
  const fire = new HookPipeline<'agent_spawn'>('agent_spawn')
  let fireRuns = 0
  const events: string[] = []
  const gate = deferred<void>()
  fire.add('test:fire-forget', async (req, next) => {
    void next({ ...req, prompt: 'fire-forget-rewritten' })
    events.push('handler-returning')
  })
  setTimeout(() => gate.resolve(), 20)
  const outcome = await fire.runAround(spawnReq(), async (f) => {
    fireRuns += 1
    assert.equal(f.prompt, 'fire-forget-rewritten')
    await gate.promise
    return 'native-fire-forget'
  })
  assert.equal(fireRuns, 1)
  assert.equal(outcome, 'native-fire-forget')
  assert.deepEqual(events, ['handler-returning'])

  // 2. Handler throws after triggering next(): error propagates and background chain settles cleanly.
  const throwing = new HookPipeline<'agent_spawn'>('agent_spawn')
  let throwRuns = 0
  const settled = deferred<void>()
  throwing.add('test:throwing', async (req, next) => {
    void next(req).finally(() => settled.resolve())
    throw new Error('handler exploded')
  })
  await rejectsCode(
    () => throwing.runAround(spawnReq(), async () => { throwRuns += 1; return 'native-after-throw' }),
    'hook_execution_failed',
    undefined,
    'handler exploded',
  )
  assert.equal(throwRuns, 1)
  await settled.promise
})
