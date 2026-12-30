/**
 * builtin:triggers cron 模块契约测试。
 */
import { test, type TestContext } from 'vitest'
import assert from 'node:assert/strict'
import { HelmxError, type ConversationSummary, type PluginDefinition } from '@helmx/protocol'
import { PluginHost } from '@helmx/kernel'
import { hostBackendStub } from '@helmx/kernel/testing'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  advanceAfterFire,
  assertValidSchedule,
  buildCronEnvelope,
  createCronScheduler,
  decideTick,
  nextFireTime,
  normalizeCronInput,
  parseCronDoc,
  type CronDoc,
  type CronJob,
} from '../src/triggers/cron.js'
import { AUTOMATION_CAPABILITY_ID, WorkflowLaunchError, type WorkflowAutomation } from '../src/workflow-automation.js'
import type { TriggerDeliveryTarget, TriggerDispatchResult, TriggerPayload } from '../src/triggers/delivery.js'
import { FakeClock, MemoryDocStore, assertRejectsCode, createTempDir, deferred, waitFor as baseWaitFor } from './helpers/plugin-test-env.js'

const MIN = 60_000
const T0 = Date.parse('2026-01-01T00:00:00Z')
const T0_5 = T0 + 5 * MIN
const T10 = T0 + 10 * MIN
const T15 = T0 + 15 * MIN

const seedJob = (over: Partial<CronJob> = {}): CronJob => ({
  delegation: { subjects: ['user:owner', 'plugin:builtin:triggers'], query: false },
  id: 'j1', rev: 'rev-a', schedule: '*/5 * * * *', timezone: 'UTC', text: 'hello', enabled: true, catchUp: false,
  ...(over.targetConversationId === undefined ? { mode: over.mode ?? 'isolated' } : {}),
  ...over,
})

const waitFor = (cond: () => boolean, timeoutMs = 5_000) => baseWaitFor(cond, { timeoutMs, intervalMs: 5, message: 'waitFor 超时' })

function makeHarness(
  t: TestContext,
  startMs: number,
  docSeed?: CronDoc,
  options?: { profileIds?: Iterable<string>; redact?: (text: string) => string; workflow?: WorkflowAutomation },
) {
  const docs = new MemoryDocStore()
  if (docSeed !== undefined) docs.set('builtin:triggers:crons', docSeed)
  const clock = new FakeClock(startMs)
  const dispatched: Array<{ envelope: TriggerPayload; target: TriggerDeliveryTarget }> = []
  const events: Array<{ type: string; payload: unknown }> = []
  const dataDir = createTempDir(t, 'helmx-cron-test-')
  const profileSet = options?.profileIds ? new Set(options.profileIds) : undefined

  const h = {
    host: undefined as unknown as PluginHost,
    docs, clock, dispatched, events, dataDir,
    flushCalls: 0,
    flushImpl: async () => {},
    dispatchImpl: async (envelope: TriggerPayload, target: TriggerDeliveryTarget): Promise<TriggerDispatchResult> => {
      dispatched.push({ envelope, target })
      return { conversationId: target.kind === 'conversation' ? target.conversationId : 42 }
    },
    findActiveRunImpl: (_jobId: string): ConversationSummary | undefined => undefined,
    runtime: undefined as unknown as ReturnType<typeof createCronScheduler>,
    registration: undefined as unknown as Promise<void>,
  }
  docs.flush = () => { h.flushCalls += 1; return h.flushImpl() }
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    docs,
    host: {
      ...hostBackendStub(),
      createConversation: async (init) => ({ id: 42, title: init.title ?? 'x' }) as never,
      getConversation: () => ({ id: 1 }) as never,
      updateConversation: async (id) => ({ id }) as never,
      createAsk: async () => ({}) as never,
      isClosing: () => false,
      execEnv: async () => { throw new HelmxError('unsupported', 'no execEnv', 501) },
      emitEvent: (type: string, payload: unknown) => { events.push({ type, payload }) },
      ...(options?.redact ? { redact: options.redact } : {}),
    },
  })
  h.host = host
  const provider = options?.workflow
  const ready = provider === undefined ? Promise.resolve() : host.register({
    id: 'builtin:workflow', definePlugin: ctx => { ctx.provide(AUTOMATION_CAPABILITY_ID, provider) },
  })
  h.registration = ready.then(() => host.register({
    id: 'builtin:triggers',
    definePlugin: (ctx) => {
      h.runtime = createCronScheduler(
        ctx,
        {
          dispatchTrigger: (env, target) => h.dispatchImpl(env, target),
          findActiveRun: (id) => h.findActiveRunImpl(id),
          ...(profileSet ? { profiles: { get: async (id: string) => (profileSet.has(id) ? { id } : undefined) } } : {}),
        },
        clock.api,
      )
    },
  } as PluginDefinition))
  t.onTestFinished(() => host.dispose().catch(() => {}))
  return h
}

type Harness = ReturnType<typeof makeHarness>
const deliveries = (h: Harness) => h.dispatched.map(d => d.envelope.id)
async function advance(h: Harness, ms: number) {
  await h.clock.advance(ms)
  await h.runtime.settle()
}
const cron = <T = unknown>(h: Harness, action: string, input: Record<string, unknown> = {}) =>
  h.host.invokeAction('builtin:triggers', action, input) as Promise<T>
const createJob = (h: Harness, id: string, extra: Record<string, unknown> = {}) =>
  cron<{ job: CronJob }>(h, 'cron_create', { id, schedule: '*/5 * * * *', text: 'go', ...extra })
const listJobs = async (h: Harness) => (await cron<{ jobs: Array<Record<string, unknown>> }>(h, 'cron_list')).jobs
const soleJob = async (h: Harness) => { const [job] = await listJobs(h); assert.ok(job); return job }
const expectErr = (p: Promise<unknown> | (() => Promise<unknown>), code: string, status?: number) =>
  assertRejectsCode(typeof p === 'function' ? p : () => p, code, status)

test('纯函数：schedule/timezone/DST/advanceAfterFire/envelope/normalizeCronInput/parseCronDoc/decideTick', () => {
  assertValidSchedule('*/5 * * * *', 'UTC')
  assertValidSchedule('0 3 * * 1-5', 'Asia/Shanghai')
  for (const [expr, tz, pat] of [['* * * * * *', 'UTC', /five fields/], ['61 * * * *', 'UTC', /invalid cron schedule/], ['* * * * *', 'Not/AZone', /invalid cron schedule|timezone/], ['', 'UTC', /must not be empty/]] as const) {
    assert.throws(() => assertValidSchedule(expr, tz), pat)
  }
  assert.deepEqual([nextFireTime('*/5 * * * *', 'UTC', T0), nextFireTime('*/5 * * * *', 'UTC', T0_5), nextFireTime('*/5 * * * *', 'UTC', T0_5 + 1)], [T0_5, T10, T10])
  const base = Date.parse('2026-06-01T00:00:00Z')
  assert.equal(nextFireTime('0 8 * * *', 'UTC', base), Date.parse('2026-06-01T08:00:00Z'))
  assert.equal(nextFireTime('0 8 * * *', 'Asia/Shanghai', base), Date.parse('2026-06-02T00:00:00Z'))
  assert.equal(nextFireTime('30 2 * * *', 'Europe/Berlin', Date.parse('2026-03-29T03:30:00Z'))! - nextFireTime('30 2 * * *', 'Europe/Berlin', Date.parse('2026-03-28T00:00:00Z'))!, 47 * 60 * MIN)
  assert.throws(() => nextFireTime('0 0 30 2 *', 'UTC', T0), HelmxError)
  assert.deepEqual([advanceAfterFire('*/5 * * * *', 'UTC', T0_5, T0_5), advanceAfterFire('*/5 * * * *', 'UTC', T0_5, T0 + 12 * MIN)], [T10, T15])

  const env = buildCronEnvelope(seedJob({ id: 'x', targetConversationId: 7 }), T0_5)
  assert.deepEqual({ source: env.source, id: env.id, createdAt: env.createdAt }, { source: 'cron:x', id: `cron:x:${T0_5}`, createdAt: T0_5 })
  assert.equal('targetConversationId' in env, false)

  const norm = normalizeCronInput({ id: 'a_1', schedule: '*/5 * * * *', text: 'hi' })
  assert.deepEqual({ tz: norm.timezone, enabled: norm.enabled, catchUp: norm.catchUp, mode: norm.mode, keepLast: norm.keepLast }, { tz: 'UTC', enabled: true, catchUp: false, mode: 'isolated', keepLast: 10 })
  assert.ok(norm.rev.length > 0)
  for (const [inp, pat] of [
    [{ id: 'a', schedule: '* * * * *', text: 'x', targetConversationId: 1, profileId: 'p' }, /mutually exclusive/],
    [{ id: 'a', schedule: '* * * * *', text: 'x', targetConversationId: Number.MAX_SAFE_INTEGER + 1 }, /targetConversationId/],
    [{ id: 'a', schedule: '* * * * *', text: 'x', mode: 'dedicated', keepLast: 5 }, /keepLast/],
    [{ id: 'bad.id', schedule: '* * * * *', text: 'x' }, /invalid cron id/],
    [{ id: 'a', schedule: '* * * * *', text: '' }, /text/],
    [{ id: 'a', schedule: 'nope', text: 'x' }, /five fields|invalid cron/],
  ] as const) {
    assert.throws(() => normalizeCronInput(inp as never), pat)
  }

  assert.equal(parseCronDoc({ version: 1, jobs: [seedJob()] }).jobs.length, 1)
  for (const [bad, pat] of [
    [{ version: 2, jobs: [] }, /version/], [{ version: 1, jobs: {} }, /jobs/],
    [{ version: 1, jobs: [{ ...seedJob(), rev: undefined }] }, /rev/],
    [{ version: 1, jobs: [seedJob({ nextRunAt: 'soon' as unknown as number })] }, /nextRunAt/],
    [{ version: 1, jobs: [seedJob(), seedJob()] }, /duplicate/],
  ] as const) {
    assert.throws(() => parseCronDoc(bad), pat)
  }

  for (const [over, now, exp] of [
    [{ enabled: false, nextRunAt: T0 }, T0_5, { action: 'noop' }],
    [{ nextRunAt: T10 }, T0_5, { action: 'noop' }],
    [{ nextRunAt: T0_5 }, T0_5, { action: 'fire', at: T0_5 }],
    [{ catchUp: true, nextRunAt: T0_5 }, T0_5, { action: 'fire', at: T0_5 }],
    [{ nextRunAt: T0_5 }, T0 + 7 * MIN, { action: 'fire', at: T0_5 }],
    [{ nextRunAt: T0_5 }, T0 + 12 * MIN, { action: 'skip-to-future', from: T0_5, to: T15 }],
    [{ catchUp: true, nextRunAt: T0_5 }, T0 + 12 * MIN, { action: 'fire', at: T10 }],
    [{ catchUp: true, nextRunAt: T0_5 }, T10, { action: 'fire', at: T10 }],
    [{ catchUp: true, nextRunAt: T0_5 }, T0 + 23 * MIN, { action: 'fire', at: T0 + 20 * MIN }],
  ] as const) {
    assert.deepEqual(decideTick(seedJob(over), now), exp)
  }
})

test('CRUD/trigger、到点投递、catchUp 重启语义与 dispatch 失败恢复', async (t) => {
  const h = makeHarness(t, T0)
  await h.registration
  const created = await createJob(h, 'daily', { text: 'standup', timezone: 'UTC' })
  assert.ok(created.job.id === 'daily' && created.job.nextRunAt === T0_5 && typeof created.job.rev === 'string' && h.flushCalls >= 1)
  await expectErr(cron(h, 'cron_create', { id: 'daily', schedule: '* * * * *', text: 'x' }), 'cron_duplicate_id')
  for (const bad of [{ id: 'x' }, { id: 'x', schedule: 'bad', text: 't' }, { id: 'x', schedule: '* * * * *', text: 't', targetConversationId: 1, profileId: 'p' }, { id: 'x', schedule: '0 0 30 2 *', text: 't' }]) {
    await assert.rejects(cron(h, 'cron_create', bad), HelmxError)
  }
  assert.equal((await cron<{ deleted: boolean }>(h, 'cron_delete', { id: 'daily' })).deleted, true)
  await expectErr(cron(h, 'cron_delete', { id: 'daily' }), 'not_found')
  assert.equal(h.clock.activeTimers(), 0)

  await createJob(h, 'rep', { schedule: '0 * * * *', text: 'report', mode: 'isolated', profileId: 'analyst', keepLast: 5 })
  assert.deepEqual(await cron(h, 'cron_trigger', { id: 'rep' }), { triggered: true, conversationId: 42 })
  const t0 = h.dispatched[0]!.target
  assert.deepEqual({ src: h.dispatched[0]!.envelope.source, busy: h.dispatched[0]!.envelope.whenBusy, kind: t0.kind, profileId: t0.kind === 'isolated' ? t0.profileId : undefined, keepLast: t0.kind === 'isolated' ? t0.keepLast : undefined }, {
    src: 'cron:rep', busy: undefined, kind: 'isolated', profileId: 'analyst', keepLast: 5,
  })
  await expectErr(cron(h, 'cron_trigger', { id: 'nope' }), 'not_found')
  const origDisp = h.dispatchImpl
  h.dispatchImpl = async () => { throw new HelmxError('runtime_closed', 'closing', 503) }
  await expectErr(cron(h, 'cron_trigger', { id: 'rep' }), 'runtime_closed')
  h.dispatchImpl = origDisp
  await cron(h, 'cron_delete', { id: 'rep' })

  // 到点投递一次 & dispatch 失败不重试下时点恢复
  h.dispatched.length = 0
  let failOnce = false
  let attempts = 0
  h.dispatchImpl = async (envelope, target) => {
    attempts += 1
    if (failOnce) throw new Error('downstream broken')
    h.dispatched.push({ envelope, target })
    return { conversationId: 42 }
  }
  await createJob(h, 'f1')
  const flush0 = h.flushCalls
  await h.clock.advance(4 * MIN)
  assert.deepEqual([h.dispatched.length, h.flushCalls], [0, flush0])
  await advance(h, MIN)
  assert.deepEqual({ len: h.dispatched.length, id: h.dispatched[0]!.envelope.id, last: (await soleJob(h)).lastRunAt, next: (await soleJob(h)).nextRunAt }, { len: 1, id: `cron:f1:${T0_5}`, last: T0_5, next: T10 })

  failOnce = true
  await advance(h, 5 * MIN)
  assert.equal(attempts, 2)
  assert.equal(h.dispatched.length, 1)
  assert.ok(String((await soleJob(h)).lastError).includes('downstream broken') && h.events.some((e) => e.type === 'notification'))

  failOnce = false
  await advance(h, 5 * MIN)
  assert.equal(h.dispatched.length, 2)
  assert.equal((await soleJob(h)).lastError, undefined)

  // catchUp=true / catchUp=false（多时段 & 单时段错过）
  const hC1 = makeHarness(t, T0 + 12 * MIN, { version: 1, jobs: [seedJob({ id: 'c1', catchUp: true, nextRunAt: T0_5 })] })
  await hC1.registration
  await advance(hC1, 0)
  assert.deepEqual(deliveries(hC1), [`cron:c1:${T10}`])
  await advance(hC1, 3 * MIN)
  assert.deepEqual(deliveries(hC1), [`cron:c1:${T10}`, `cron:c1:${T15}`])

  const hC2 = makeHarness(t, T0 + 12 * MIN, { version: 1, jobs: [seedJob({ id: 's1', catchUp: false, nextRunAt: T0_5 })] })
  await hC2.registration
  await hC2.runtime.tickNow(); await hC2.runtime.settle()
  assert.deepEqual({ len: hC2.dispatched.length, next: (await soleJob(hC2)).nextRunAt, last: (await soleJob(hC2)).lastRunAt }, { len: 0, next: T15, last: undefined })
  await advance(hC2, 3 * MIN)
  assert.deepEqual(deliveries(hC2), [`cron:s1:${T15}`])

  const hC3 = makeHarness(t, T0 + 6 * MIN, { version: 1, jobs: [seedJob({ catchUp: false, nextRunAt: T0_5 })] })
  await hC3.registration
  await advance(hC3, 0)
  assert.deepEqual({ len: hC3.dispatched.length, next: (await soleJob(hC3)).nextRunAt }, { len: 0, next: T10 })
})

test('落盘失败、doc/表达式中途损坏、慢任务防重入与退避恢复', async (t) => {
  // 1. claim flush 失败 & skip-to-future flush 失败 & lastError flush 失败
  const h1 = makeHarness(t, T0)
  await h1.registration
  await createJob(h1, 'p1', { text: 'x' })
  h1.flushImpl = async () => { throw new HelmxError('store_flush_failed', 'drain failed', 500) }
  await advance(h1, 5 * MIN)
  assert.ok(h1.dispatched.length === 0 && h1.events.some((e) => e.type === 'notification'))

  const h2 = makeHarness(t, T0)
  await h2.registration
  await createJob(h2, 's2')
  let skipFail = 0
  h2.flushImpl = async () => { if (skipFail++ === 0) throw new HelmxError('store_flush_failed', 'drain failed', 500) }
  const seeded = h2.docs.store.get('builtin:triggers:crons') as CronDoc
  seeded.jobs[0] = { ...seeded.jobs[0]!, nextRunAt: T0 - 5 * MIN }
  h2.docs.store.set('builtin:triggers:crons', seeded)
  await advance(h2, 5 * MIN)
  assert.deepEqual({ len: h2.dispatched.length, timers: h2.clock.activeTimers(), next: (await soleJob(h2)).nextRunAt }, { len: 0, timers: 1, next: T0 - 5 * MIN })
  await advance(h2, 5 * MIN)
  assert.deepEqual(deliveries(h2), [`cron:s2:${T10}`])

  const h3 = makeHarness(t, T0)
  await h3.registration
  let attempts = 0
  h3.dispatchImpl = async () => { attempts += 1; throw new Error('downstream broken') }
  await createJob(h3, 'e2')
  let flushes = 0
  h3.flushImpl = async () => { if (++flushes === 2) throw new HelmxError('store_flush_failed', 'drain failed', 500) }
  const stderr: string[] = []
  const origErr = console.error
  console.error = (...args: unknown[]) => { stderr.push(args.map(String).join(' ')) }
  try { await advance(h3, 5 * MIN) } finally { console.error = origErr }
  assert.deepEqual({ attempts, lastErr: (await soleJob(h3)).lastError, next: (await soleJob(h3)).nextRunAt }, { attempts: 1, lastErr: undefined, next: T10 })
  assert.ok(stderr.some((l) => l.includes('lastError flush also failed')))
  await advance(h3, 5 * MIN)
  assert.equal(attempts, 2)

  // 2. doc 中途损坏 & 表达式写坏 60s 退避
  for (const [id, patch, timers] of [
    ['c2', { enabled: 'corrupt' }, 0],
    ['c3', { schedule: '61 * * * *', nextRunAt: T0_5 }, 1],
  ] as const) {
    const h = makeHarness(t, T0)
    await h.registration
    await createJob(h, id)
    const key = 'builtin:triggers:crons'
    const original = structuredClone(h.docs.store.get(key))
    h.docs.store.set(key, { version: 1, jobs: [{ ...seedJob({ id }), ...patch }] })
    await advance(h, 5 * MIN)
    assert.deepEqual([h.dispatched.length, h.clock.activeTimers()], [0, timers], id)
    h.docs.store.set(key, original)
    if (timers) await advance(h, 60_000)
    else {
      await h.runtime.tickNow()
      await h.runtime.settle()
    }
    assert.deepEqual(deliveries(h), [`cron:${id}:${T0_5}`])
  }

  // 3. 慢任务防重入 + claim/overlap flush 60s 退避 + findActiveRun 抛错退避
  const hSlow = makeHarness(t, T0)
  await hSlow.registration
  await createJob(hSlow, 'slow', { text: 'inspect' })
  let activeRun: ConversationSummary | undefined = { id: 88, status: 'working' } as ConversationSummary
  hSlow.findActiveRunImpl = () => activeRun
  await advance(hSlow, 5 * MIN)
  const sk = await soleJob(hSlow)
  assert.ok(hSlow.dispatched.length === 0 && !hSlow.events.some((e) => e.type === 'notification') && sk.nextRunAt === T10 && sk.lastSkippedAt === T0_5 && /#88.*working/.test(String(sk.lastSkipReason)))
  activeRun = undefined
  await advance(hSlow, 5 * MIN)
  assert.deepEqual(deliveries(hSlow), [`cron:slow:${T10}`])
  assert.deepEqual([(await soleJob(hSlow)).lastSkippedAt, (await soleJob(hSlow)).lastSkipReason], [undefined, undefined])

  const hBack = makeHarness(t, T0)
  await hBack.registration
  await createJob(hBack, 'job-a', { text: 'a', catchUp: true })
  await createJob(hBack, 'job-b', { text: 'b', catchUp: true })
  let tickF = 0
  hBack.flushImpl = async () => { if (++tickF === 1) throw new HelmxError('store_flush_failed', 'job-a fail', 500) }
  await advance(hBack, 5 * MIN)
  assert.deepEqual(deliveries(hBack), [`cron:job-b:${T0_5}`])
  await advance(hBack, 30_000)
  assert.equal(hBack.dispatched.length, 1)
  await advance(hBack, 30_000)
  assert.deepEqual(deliveries(hBack), [`cron:job-b:${T0_5}`, `cron:job-a:${T0_5}`])
  hBack.findActiveRunImpl = (id) => (id === 'job-a' ? ({ id: 99, status: 'working' } as ConversationSummary) : undefined)
  let ovF = 0
  hBack.flushImpl = async () => { if (++ovF === 1) throw new HelmxError('store_flush_failed', 'ov fail', 500) }
  await advance(hBack, 4 * MIN)
  assert.equal(ovF, 2)

  const hErr = makeHarness(t, T0)
  await hErr.registration
  await createJob(hErr, 'active-err', { text: 'ping', catchUp: true })
  let calls = 0, throwActive = true
  hErr.findActiveRunImpl = () => { calls += 1; if (throwActive) throw new Error('sqlite busy'); return undefined }
  await advance(hErr, 5 * MIN)
  assert.equal(calls, 1)
  await advance(hErr, 30_000)
  assert.equal(calls, 1)
  throwActive = false
  await advance(hErr, 30_000)
  assert.deepEqual(deliveries(hErr), [`cron:active-err:${T0_5}`])
})

test('并发/生命周期：single-flight、delete 防复活、rev 代次隔离、liveTasks 409、启停、坏文档启动回滚与大间隔', async (t) => {
  // single-flight + liveTasks 409
  const h1 = makeHarness(t, T0)
  await h1.registration
  const g1 = deferred<TriggerDispatchResult>()
  h1.dispatchImpl = (env, target) => { h1.dispatched.push({ envelope: env, target }); return g1.promise }
  await createJob(h1, 'sf', { text: 'x' })
  await h1.clock.advance(5 * MIN)
  await waitFor(() => h1.dispatched.length === 1)
  await expectErr(h1.host.disable('builtin:triggers'), 'plugin_has_live_tasks')
  const manual = h1.runtime.tickNow()
  g1.resolve({ conversationId: 42 })
  await manual; await h1.runtime.settle()
  assert.equal(h1.dispatched.length, 1)
  await h1.host.disable('builtin:triggers', { force: true })
  assert.equal(h1.clock.activeTimers(), 0)
  await h1.clock.advance(30 * MIN)
  assert.equal(h1.dispatched.length, 1)
  await assert.rejects(cron(h1, 'cron_list'), HelmxError)
  await h1.host.enable('builtin:triggers')
  assert.equal((await soleJob(h1)).nextRunAt, T0 + 40 * MIN)

  // delete 防复活 + delete+create rev 代次隔离
  const h2 = makeHarness(t, T0)
  await h2.registration
  let failOld = true
  let rel2: (() => void) | undefined
  h2.dispatchImpl = (env, target) => new Promise((res, rej) => {
    h2.dispatched.push({ envelope: env, target })
    if (failOld) rel2 = () => rej(new Error('old fail'))
    else res({ conversationId: 42 })
  })
  await createJob(h2, 'same', { text: 'old' })
  await h2.clock.advance(5 * MIN)
  await waitFor(() => h2.dispatched.length === 1)
  await cron(h2, 'cron_delete', { id: 'same' })
  failOld = false
  await createJob(h2, 'same', { schedule: '0 * * * *', text: 'new' })
  rel2?.()
  await h2.runtime.settle()
  const same = await soleJob(h2)
  assert.deepEqual({ text: same.text, err: same.lastError, last: same.lastRunAt }, { text: 'new', err: undefined, last: undefined })

  // 坏文档启动回滚 & 大间隔 (>2^31-1 ms)
  const hBad = makeHarness(t, T0, { version: 9, jobs: [] } as unknown as CronDoc)
  await assert.rejects(hBad.registration, { code: 'cron_doc_corrupt' })
  assert.ok(hBad.events.some((e) => e.type === 'notification') && !hBad.host.list().some((p) => p.enabled) && hBad.clock.activeTimers() === 0)

  const hLong = makeHarness(t, T0)
  await hLong.registration
  await createJob(hLong, 'monthly', { schedule: '0 0 1 * *', text: 'monthly' })
  const next = (await soleJob(hLong)).nextRunAt as number
  assert.ok(next - T0 > 2_147_483_647)
  await advance(hLong, next - T0)
  assert.ok(hLong.dispatched.length === 1 && hLong.dispatched[0]!.envelope.createdAt === next)
})

test('cron_update / cron_delete：字段更新、启停重排、写锁串行、回滚、模式切换、校验边界与 A6 脱敏', async (t) => {
  // 1. 字段更新 & description 清空
  const h = makeHarness(t, T0, {
    version: 1,
    jobs: [seedJob({ id: 'upd', rev: 'rev-init', description: '旧说明', text: 'old', nextRunAt: T0_5, lastRunAt: T0 - 5 * MIN, lastError: 'prior', lastSkippedAt: T0 - MIN, lastSkipReason: 'working' })],
  })
  await h.registration
  const { job } = await cron<{ job: CronJob }>(h, 'cron_update', { id: 'upd', description: '新说明', schedule: '0 8 * * *', timezone: 'Asia/Shanghai', text: 'new', catchUp: true })
  assert.ok(job.rev !== 'rev-init' && job.nextRunAt === Date.parse('2026-01-02T00:00:00Z') && job.lastError === 'prior' && job.lastSkipReason === 'working')
  assert.equal('description' in (await cron<{ job: CronJob }>(h, 'cron_update', { id: 'upd', description: '' })).job, false)

  // 2. 启停重排 & flush 失败回滚 & delete 失败回滚
  const h2 = makeHarness(t, T0)
  await h2.registration
  const created = await createJob(h2, 'sched', { text: 'ping' })
  h2.flushImpl = async () => { throw new HelmxError('store_flush_failed', 'fail', 500) }
  await expectErr(cron(h2, 'cron_update', { id: 'sched', enabled: false }), 'store_flush_failed')
  await expectErr(cron(h2, 'cron_delete', { id: 'sched' }), 'store_flush_failed')
  h2.flushImpl = async () => {}
  assert.deepEqual({ enabled: (await soleJob(h2)).enabled, rev: (await soleJob(h2)).rev, timers: h2.clock.activeTimers() }, { enabled: true, rev: created.job.rev, timers: 1 })

  assert.equal((await cron<{ job: CronJob }>(h2, 'cron_update', { id: 'sched', enabled: false })).job.enabled, false)
  assert.equal(h2.clock.activeTimers(), 0)
  await advance(h2, 12 * MIN)
  assert.equal(h2.dispatched.length, 0)
  const re = await cron<{ job: CronJob }>(h2, 'cron_update', { id: 'sched', enabled: true })
  assert.equal(re.job.nextRunAt, T15)
  await advance(h2, 3 * MIN)
  assert.deepEqual(deliveries(h2), [`cron:sched:${T15}`])
  await h2.clock.advance(MIN)
  await cron(h2, 'cron_update', { id: 'sched', schedule: '0 * * * *', text: 'hourly' })
  await advance(h2, 44 * MIN)
  assert.equal(h2.dispatched.at(-1)!.envelope.text, 'hourly')

  // 3. 并发 rev 隔离 & claim flush 写锁排队
  const hRace = makeHarness(t, T0)
  await hRace.registration
  let rejectOld!: (e: Error) => void
  hRace.dispatchImpl = (env, target) => new Promise((_, rej) => { hRace.dispatched.push({ envelope: env, target }); rejectOld = rej })
  await createJob(hRace, 'race-err', { text: 'old' })
  await hRace.clock.advance(5 * MIN)
  await waitFor(() => hRace.dispatched.length === 1)
  const uRace = await cron<{ job: CronJob }>(hRace, 'cron_update', { id: 'race-err', schedule: '0 * * * *', text: 'new' })
  rejectOld(new Error('old boom'))
  await hRace.runtime.settle()
  assert.deepEqual({ rev: (await soleJob(hRace)).rev, err: (await soleJob(hRace)).lastError }, { rev: uRace.job.rev, err: undefined })

  for (const op of ['update', 'delete'] as const) {
    const hLock = makeHarness(t, T0)
    await hLock.registration
    await createJob(hLock, `r-${op}`, { text: 'before' })
    const started = deferred()
    const gate = deferred()
    hLock.flushImpl = () => { started.resolve(); return gate.promise }
    await hLock.clock.advance(5 * MIN)
    await started.promise
    let done = false
    hLock.flushImpl = async () => {}
    const pending = (op === 'update' ? cron<{ job: CronJob }>(hLock, 'cron_update', { id: `r-${op}`, text: 'after' }) : cron<{ deleted: boolean }>(hLock, 'cron_delete', { id: `r-${op}` })).then((r) => { done = true; return r })
    await new Promise((r) => setImmediate(r))
    assert.equal(done, false)
    gate.resolve()
    const res = await pending
    await hLock.runtime.settle()
    assert.equal(hLock.dispatched.length, 0)
    if (op === 'update') assert.equal((res as { job: CronJob }).job.text, 'after')
    else assert.deepEqual(await listJobs(hLock), [])
  }

  // 4. 模式切换 & 校验边界
  const hMode = makeHarness(t, T0, undefined, { profileIds: ['assistant', 'p1', 'p2'] })
  await hMode.registration
  await createJob(hMode, 'm', { text: 'run', mode: 'isolated', profileId: 'p1', keepLast: 5 })
  await createJob(hMode, 'v2', { text: 'ok', targetConversationId: 3 })
  const updM = (p: Record<string, unknown>) => cron<{ job: CronJob }>(hMode, 'cron_update', { id: 'm', ...p }).then((r) => r.job)
  assert.equal((await updM({ keepLast: 20 })).keepLast, 20)
  assert.deepEqual({ mode: (await updM({ mode: 'dedicated' })).mode, keepLast: (await soleJob(hMode)).keepLast }, { mode: 'dedicated', keepLast: undefined })
  const raw = hMode.docs.store.get('builtin:triggers:crons') as CronDoc
  raw.jobs[0] = { ...raw.jobs[0]!, dedicatedConversationId: 77 }
  assert.equal((await updM({ description: 'keep' })).dedicatedConversationId, 77)
  assert.equal((await updM({ profileId: 'p1' })).dedicatedConversationId, 77)
  assert.equal((await updM({ profileId: 'p2' })).dedicatedConversationId, undefined)
  assert.equal((await updM({ mode: 'isolated' })).keepLast, 10)
  assert.equal((await updM({ targetConversationId: 9, replyToConversationId: 11 })).replyToConversationId, 11)
  assert.equal((await updM({ text: 'run check' })).replyToConversationId, 11)
  await assert.rejects(updM({ replyToConversationId: 11 }), /target conversation/)
  await assert.rejects(updM({ targetConversationId: 9, replyToConversationId: 9 }), /distinct reply/)
  assert.equal((await updM({ targetConversationId: 9 })).replyToConversationId, undefined)
  assert.equal((await updM({ profileId: 'p1' })).mode, 'isolated')
  await updM({ targetConversationId: 9 })
  assert.equal((await updM({ mode: 'dedicated', profileId: 'p2' })).mode, 'dedicated')
  await cron(hMode, 'cron_trigger', { id: 'm' })
  assert.equal(hMode.dispatched[0]!.target.kind, 'dedicated')

  for (const [patch, code, st] of [
    [{ id: 'm' }, 'validation_error', 400], [{ id: 'ghost', text: 'x' }, 'not_found', 404],
    [{ id: 'm', text: 'x', extra: 1 }, 'validation_error', 400], [{ id: 'm', targetConversationId: 1, mode: 'isolated' }, 'validation_error', 400],
    [{ id: 'm', targetConversationId: 1, profileId: 'p1' }, 'validation_error', 400], [{ id: 'm', targetConversationId: 1, keepLast: 3 }, 'validation_error', 400],
    [{ id: 'm', keepLast: 5 }, 'validation_error', 400], [{ id: 'v2', mode: 'dedicated', keepLast: 5 }, 'validation_error', 400],
    [{ id: 'm', schedule: 'bad' }, 'validation_error', 400], [{ id: 'm', schedule: '0 0 30 2 *' }, 'validation_error', 400],
    [{ id: 'm', timezone: 'Not/AZone' }, 'validation_error', 400], [{ id: 'm', text: '   ' }, 'validation_error', 400],
    [{ id: 'm', profileId: 'nonexistent' }, 'validation_error', 400],
  ] as const) {
    await expectErr(cron(hMode, 'cron_update', patch), code, st)
  }

  // 5. A6 脱敏
  const hRed = makeHarness(t, T0, undefined, {
    redact: (txt) => txt.replace(/sk-cron-secret|sk-secret-value/g, '[REDACTED]').replace(/expand-token/g, 'E'.repeat(200)).replace(/only-wipe/g, ''),
  })
  await hRed.registration
  hRed.dispatchImpl = async () => { throw new Error('gateway rejected Bearer sk-cron-secret') }
  await createJob(hRed, 'sec-err')
  await advance(hRed, 5 * MIN)
  const ej = await soleJob(hRed)
  assert.ok(String(ej.lastError).includes('[REDACTED]') && !String(ej.lastError).includes('sk-cron-secret'))
  const notifBody = (hRed.events.find((e) => e.type === 'notification')?.payload as { body?: string })?.body ?? ''
  assert.ok(notifBody.includes('Trigger Manager') && !/sec-err|sk-cron-secret|gateway/.test(notifBody))

  const cj = await createJob(hRed, 'rj', { text: 'run with sk-secret-value now', description: 'desc sk-secret-value' })
  assert.deepEqual({ text: cj.job.text, desc: cj.job.description }, { text: 'run with [REDACTED] now', desc: 'desc [REDACTED]' })
  const uj = await cron<{ job: { text: string; description?: string } }>(hRed, 'cron_update', { id: 'rj', text: 'upd sk-secret-value', description: 'upd desc sk-secret-value' })
  assert.deepEqual({ text: uj.job.text, desc: uj.job.description }, { text: 'upd [REDACTED]', desc: 'upd desc [REDACTED]' })
  for (const [actId, inp] of [
    ['cron_create', { id: 'w1', schedule: '*/5 * * * *', text: 'only-wipe' }],
    ['cron_create', { id: 'w2', schedule: '*/5 * * * *', text: 'ok', description: 'expand-token expand-token expand-token' }],
    ['cron_update', { id: 'rj', text: 'only-wipe' }],
    ['cron_update', { id: 'rj', description: 'expand-token expand-token expand-token' }],
  ] as const) {
    await expectErr(() => cron(hRed, actId, inp), 'validation_error', 400)
  }
})


test('绑定预设的 Cron 定时独立运行，跳过未结束的工作流，重新授权后继续', async (t) => {
  let definition = 'initial-version'
  let active: string | undefined
  const launched: Array<Parameters<WorkflowAutomation['run']>[0]> = []
  const h = makeHarness(t, T0, undefined, { workflow: {
    bind: () => definition,
    run: async input => {
      if (input.fingerprint !== definition) throw new WorkflowLaunchError(new HelmxError('workflow_binding_changed', 'Rebind the workflow', 409), input.notify ?? 'never')
      launched.push(input)
      active = `run-${launched.length}`
      return { id: active }
    },
    activeCron: () => active,
    findDelivery: () => undefined,
  } })
  await h.registration
  const created = await cron<{ job: CronJob }>(h, 'cron_create', {
    id: 'preset-cron', schedule: '*/5 * * * *', workflowPresetId: 'nightly',
  })
  assert.equal(created.job.notify, 'inherit')
  assert.equal(created.job.text, undefined)
  assert.equal(created.job.mode, undefined)
  await expectErr(cron(h, 'cron_update', { id: 'preset-cron', text: 'invalid' }), 'validation_error')
  await advance(h, 5 * MIN)
  assert.equal(launched[0]?.trigger.deliveryId, `cron:preset-cron:${T0_5}`)
  await expectErr(cron(h, 'cron_trigger', { id: 'preset-cron' }), 'cron_workflow_active', 409)
  await advance(h, 5 * MIN)
  assert.equal(h.runtime.getJob('preset-cron')?.lastSkippedAt, T10)
  assert.match(h.runtime.getJob('preset-cron')?.lastSkipReason ?? '', /run-1/)
  active = undefined
  definition = 'updated-version'
  await advance(h, 5 * MIN)
  assert.match(h.runtime.getJob('preset-cron')?.lastError ?? '', /Rebind/)
  assert.equal(h.events.some(e => e.type === 'notification'), false)
  assert.equal(launched.length, 1)
  await cron(h, 'cron_update', { id: 'preset-cron', notify: 'auto' })
  await advance(h, 5 * MIN)
  assert.equal(h.events.filter(e => e.type === 'notification').length, 1)
  await cron(h, 'cron_update', { id: 'preset-cron', workflowPresetId: 'nightly' })
  await advance(h, 5 * MIN)
  assert.equal(launched[1]?.fingerprint, definition)
  assert.equal(h.dispatched.length, 0)
})
