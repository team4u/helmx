/**
 * builtin:triggers cron 模块契约测试：真实 schedule/timezone 解析、持久
 * next/lastRun、catchUp 语义、持久 claim 防重、single-flight、失败显式、
 * stop/delete race、delete+create 同 id 代次隔离。可控时钟驱动真实 timer 流。
 * runner: tsx --test；每项显式 timeout: 60_000 防死锁。
 */
import { test, beforeEach, afterEach } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  HelmxError,
  type ConversationSummary,
  type ExternalTriggerEnvelope,
  type PluginDefinition,
} from '@helmx/protocol'
import { PluginHost } from '@helmx/kernel'
import {
  advanceAfterFire,
  assertValidSchedule,
  buildCronEnvelope,
  createCronScheduler,
  decideTick,
  nextFireTime,
  normalizeCronInput,
  parseCronDoc,
  type CronClock,
  type CronDoc,
  type CronJob,
} from '../src/triggers/cron.js'
import type { TriggerDeliveryTarget, TriggerDispatchResult } from '../src/triggers/delivery.js'
import { hostBackendStub } from '@helmx/kernel/testing'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { MemoryDocStore, waitFor as baseWaitFor } from './helpers/plugin-test-env.js'

// ---------------------------------------------------------------------------
// 测试基建：内存 doc store + 可控时钟 + host fake
// ---------------------------------------------------------------------------

/** 可控时钟：手动推进 now；setTimeout 暂存，advance 时触发到期项（含 unref 语义）。 */
class FakeClock {
  private current: number
  private seq = 0
  private pending: Array<{ at: number; seq: number; fn: () => void; cleared: boolean }> = []

  readonly api: CronClock = {
    now: () => this.current,
    setTimeout: (fn, ms) => {
      const entry = { at: this.current + Math.max(0, ms), seq: this.seq++, fn, cleared: false }
      this.pending.push(entry)
      return {
        clear: () => {
          entry.cleared = true
        },
      }
    },
  }

  constructor(start: number) {
    this.current = start
  }

  /** 推进到 current+ms，依序触发沿途到期 timer（timer 回调内再排程亦可触发）。 */
  /** 推进到 current+ms，依序触发沿途到期 timer。每个 timer 触发后让出一轮
   * 微任务（对齐真实事件循环：tick 首个 await 会让出，后续排程得以生效）。 */
  async advance(ms: number): Promise<void> {
    const target = this.current + ms
    for (;;) {
      const due = this.pending
        .filter((e) => !e.cleared && e.at <= target)
        .sort((a, b) => a.at - b.at || a.seq - b.seq)[0]
      if (!due) break
      this.current = due.at
      due.cleared = true
      due.fn()
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve()
      }
    }
    this.current = target
  }

  activeTimers(): number {
    return this.pending.filter((e) => !e.cleared).length
  }
}

interface Harness {
  host: PluginHost
  docs: MemoryDocStore
  clock: FakeClock
  /** 已投递信封与解析后的目标描述。 */
  dispatched: Array<{ envelope: ExternalTriggerEnvelope; target: TriggerDeliveryTarget }>
  /** dispatch 行为注入：抛错模拟投递失败。 */
  dispatchImpl: (envelope: ExternalTriggerEnvelope, target: TriggerDeliveryTarget) => Promise<TriggerDispatchResult>
  /** 可选在途运行查询注入（验证慢任务重叠跳过）。 */
  findActiveRunImpl: (jobId: string) => ConversationSummary | undefined
  /** doc.flush 调用计数（假持久断言用）。 */
  flushCalls: number
  /** flush 行为注入：抛错模拟持久化失败。 */
  flushImpl: () => Promise<void>
  events: Array<{ type: string; payload: unknown }>
  runtime: ReturnType<typeof createCronScheduler>
  registration: Promise<void>
  dataDir: string
}

function makeHarness(
  startMs: number,
  docSeed?: CronDoc,
  options?: { profileIds?: Iterable<string>; redact?: (text: string) => string },
): Harness {
  const docs = new MemoryDocStore()
  if (docSeed !== undefined) docs.set('builtin:triggers:crons', docSeed)
  const clock = new FakeClock(startMs)
  const dispatched: Array<{ envelope: ExternalTriggerEnvelope; target: TriggerDeliveryTarget }> = []
  const events: Array<{ type: string; payload: unknown }> = []
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-cron-test-'))
  const profileSet = options?.profileIds === undefined ? undefined : new Set(options.profileIds)
  const h: Harness = {
    host: undefined as never,
    docs,
    clock,
    dispatched,
    dispatchImpl: async (envelope, target) => {
      dispatched.push({ envelope, target })
      return { conversationId: target.kind === 'conversation' ? target.conversationId : 42 }
    },
    findActiveRunImpl: () => undefined,
    flushCalls: 0,
    flushImpl: async () => {},
    events,
    runtime: undefined as never,
    registration: undefined as never,
    dataDir,
  }
  // doc.flush 注入：生产走 doc 句柄 flush（真实 SQLite 排队冲刷），此处将
  // 内存 store 的 flush 指向可控实现以模拟持久化失败。
  const innerFlush = (): Promise<void> => {
    h.flushCalls += 1
    return h.flushImpl()
  }
  docs.flush = innerFlush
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
      execEnv: async () => { throw new HelmxError('unsupported', '本 fixture 不执行节点命令', 501) },
      emitEvent(type: string, payload: unknown) { events.push({ type, payload }) },
      ...(options?.redact !== undefined ? { redact: options.redact } : {}),
    },
  })
  h.host = host
  h.registration = host.register({
    id: 'builtin:triggers',
    definePlugin: (ctx) => {
      h.runtime = createCronScheduler(
        ctx,
        {
          dispatchTrigger: async (envelope, target) => h.dispatchImpl(envelope, target),
          findActiveRun: (jobId) => h.findActiveRunImpl(jobId),
          ...(profileSet !== undefined ? { profiles: { get: async (id: string) => (profileSet.has(id) ? { id } : undefined) } } : {}),
        },
        clock.api,
      )
    },
  } as PluginDefinition)
  return h
}

const ready = (h: Harness): Promise<void> => h.registration
const cron = <T = unknown>(h: Harness, action: string, input: Record<string, unknown> = {}) =>
  h.host.invokeAction('builtin:triggers', action, input) as Promise<T>
const createJob = (h: Harness, id: string, extra: Record<string, unknown> = {}) =>
  cron<{ job: CronJob }>(h, 'cron_create', { id, schedule: '*/5 * * * *', text: 'go', ...extra })
const expectErr = (p: Promise<unknown> | (() => Promise<unknown>), code: string, status?: number) =>
  assert.rejects(
    p,
    (err: unknown) => err instanceof HelmxError && err.code === code && (status === undefined || err.status === status),
  )

const MIN = 60_000
const T0 = Date.parse('2026-01-01T00:00:00Z')
const T0_5 = T0 + 5 * MIN
const T10 = T0 + 10 * MIN
const T15 = T0 + 15 * MIN

const seedJob = (over: Partial<CronJob> = {}): CronJob => ({
  id: 'j1',
  rev: 'rev-a',
  schedule: '*/5 * * * *',
  timezone: 'UTC',
  text: 'hello',
  enabled: true,
  catchUp: false,
  ...(over.targetConversationId === undefined ? { mode: over.mode ?? 'isolated' } : {}),
  ...over,
})

let harnesses: Harness[] = []
beforeEach(() => { harnesses = [] })
afterEach(async () => {
  for (const h of harnesses) {
    try { await h.host.dispose() } catch {}
    rmSync(h.dataDir, { recursive: true, force: true })
  }
})

const track = <T extends Harness>(h: T): T => { harnesses.push(h); return h }
const listJobs = async (h: Harness): Promise<Array<Record<string, unknown>>> => (await cron<{ jobs: Array<Record<string, unknown>> }>(h, 'cron_list')).jobs
const soleJob = async (h: Harness): Promise<Record<string, unknown>> => {
  const [job] = await listJobs(h)
  assert.ok(job !== undefined, '应有且仅有一个 job')
  return job
}
const waitFor = (cond: () => boolean, timeoutMs = 5_000): Promise<void> =>
  baseWaitFor(cond, { timeoutMs, intervalMs: 5, message: 'waitFor 超时' })

// ---------------------------------------------------------------------------
// 纯函数：表达式、时区、输入归一、文档校验与调度决策
// ---------------------------------------------------------------------------

test('纯函数：assertValidSchedule / nextFireTime / advanceAfterFire / buildCronEnvelope', () => {
  assertValidSchedule('*/5 * * * *', 'UTC')
  assertValidSchedule('0 3 * * 1-5', 'Asia/Shanghai')
  for (const [expr, tz, pat] of [
    ['* * * * * *', 'UTC', /five fields/],
    ['61 * * * *', 'UTC', /invalid cron schedule/],
    ['* * * * *', 'Not/AZone', /invalid cron schedule|timezone/],
    ['', 'UTC', /must not be empty/],
  ] as const) {
    assert.throws(() => assertValidSchedule(expr, tz), pat)
  }

  assert.equal(nextFireTime('*/5 * * * *', 'UTC', T0), T0_5)
  assert.equal(nextFireTime('*/5 * * * *', 'UTC', T0_5), T10)
  assert.equal(nextFireTime('*/5 * * * *', 'UTC', T0_5 + 1), T10)
  const base = Date.parse('2026-06-01T00:00:00Z')
  assert.equal(nextFireTime('0 8 * * *', 'UTC', base), Date.parse('2026-06-01T08:00:00Z'))
  assert.equal(nextFireTime('0 8 * * *', 'Asia/Shanghai', base), Date.parse('2026-06-02T00:00:00Z'))
  const before = nextFireTime('30 2 * * *', 'Europe/Berlin', Date.parse('2026-03-28T00:00:00Z'))
  const after = nextFireTime('30 2 * * *', 'Europe/Berlin', Date.parse('2026-03-29T03:30:00Z'))
  assert.equal(after! - before!, 47 * 60 * MIN)
  assert.throws(() => nextFireTime('0 0 30 2 *', 'UTC', T0), HelmxError)

  assert.equal(advanceAfterFire('*/5 * * * *', 'UTC', T0_5, T0_5), T10)
  assert.equal(advanceAfterFire('*/5 * * * *', 'UTC', T0_5, T0 + 12 * MIN), T15)

  const env = buildCronEnvelope(seedJob({ id: 'x', targetConversationId: 7 }), T0_5)
  assert.deepEqual({ source: env.source, id: env.id, createdAt: env.createdAt, targetConversationId: env.targetConversationId }, {
    source: 'cron:x', id: `cron:x:${T0_5}`, createdAt: T0_5, targetConversationId: 7,
  })
})

test('纯函数：normalizeCronInput / parseCronDoc / decideTick', () => {
  const job = normalizeCronInput({ id: 'a_1', schedule: '*/5 * * * *', text: 'hi' })
  assert.deepEqual({ tz: job.timezone, enabled: job.enabled, catchUp: job.catchUp, mode: job.mode, keepLast: job.keepLast }, {
    tz: 'UTC', enabled: true, catchUp: false, mode: 'isolated', keepLast: 10,
  })
  assert.ok(job.rev.length > 0)

  for (const [input, pat] of [
    [{ id: 'a', schedule: '* * * * *', text: 'x', targetConversationId: 1, profileId: 'p' }, /mutually exclusive/],
    [{ id: 'a', schedule: '* * * * *', text: 'x', mode: 'dedicated', keepLast: 5 }, /keepLast/],
    [{ id: 'bad.id', schedule: '* * * * *', text: 'x' }, /invalid cron id/],
    [{ id: 'a', schedule: '* * * * *', text: '' }, /text/],
    [{ id: 'a', schedule: 'nope', text: 'x' }, /five fields|invalid cron/],
  ] as const) {
    assert.throws(() => normalizeCronInput(input as never), pat)
  }

  assert.equal(parseCronDoc({ version: 1, jobs: [seedJob()] }).jobs.length, 1)
  for (const [badDoc, pat] of [
    [{ version: 2, jobs: [] }, /version/],
    [{ version: 1, jobs: {} }, /jobs/],
    [{ version: 1, jobs: [{ ...seedJob(), rev: undefined }] }, /rev/],
    [{ version: 1, jobs: [seedJob({ nextRunAt: 'soon' as unknown as number })] }, /nextRunAt/],
    [{ version: 1, jobs: [seedJob(), seedJob()] }, /duplicate/],
  ] as const) {
    assert.throws(() => parseCronDoc(badDoc), pat)
  }

  for (const [jobOver, now, expected] of [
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
    assert.deepEqual(decideTick(seedJob(jobOver), now), expected)
  }
})

// ---------------------------------------------------------------------------
// 动作契约：create/list/delete/trigger
// ---------------------------------------------------------------------------

test('cron_create/list/delete/trigger：完整动作契约、非法输入边界与持久化 flush', async () => {
  const h = track(makeHarness(T0))
  await ready(h)
  const created = await createJob(h, 'daily', { text: 'standup', timezone: 'UTC' })
  assert.equal(created.job.id, 'daily')
  assert.equal(created.job.nextRunAt, T0_5)
  assert.ok(typeof created.job.rev === 'string' && h.flushCalls >= 1)
  assert.equal((await listJobs(h)).length, 1)

  await expectErr(cron(h, 'cron_create', { id: 'daily', schedule: '* * * * *', text: 'x' }), 'cron_duplicate_id')
  for (const bad of [
    { id: 'x' },
    { id: 'x', schedule: 'bad', text: 't' },
    { id: 'x', schedule: '* * * * *', text: 't', targetConversationId: 1, profileId: 'p' },
    { id: 'x', schedule: '0 0 30 2 *', text: 't' },
  ]) {
    await assert.rejects(cron(h, 'cron_create', bad), HelmxError)
  }

  assert.equal((await cron<{ deleted: boolean }>(h, 'cron_delete', { id: 'daily' })).deleted, true)
  await expectErr(cron(h, 'cron_delete', { id: 'daily' }), 'not_found')
  assert.equal((await listJobs(h)).length, 0)
  assert.equal(h.clock.activeTimers(), 0)

  await createJob(h, 'rep', { schedule: '0 * * * *', text: 'report', mode: 'isolated', profileId: 'analyst', keepLast: 5 })
  const out = await cron<{ triggered: boolean; conversationId: number }>(h, 'cron_trigger', { id: 'rep' })
  assert.deepEqual(out, { triggered: true, conversationId: 42 })
  assert.equal(h.dispatched.length, 1)
  assert.equal(h.dispatched[0]!.envelope.source, 'cron:rep')
  assert.equal(h.dispatched[0]!.envelope.whenBusy, 'followUp')
  assert.equal(h.dispatched[0]!.target.kind, 'isolated')
  if (h.dispatched[0]!.target.kind === 'isolated') {
    assert.equal(h.dispatched[0]!.target.profileId, 'analyst')
    assert.equal(h.dispatched[0]!.target.keepLast, 5)
  }

  await expectErr(cron(h, 'cron_trigger', { id: 'nope' }), 'not_found')
  h.dispatchImpl = async () => { throw new HelmxError('runtime_closed', '内核正在关闭', 503) }
  await expectErr(cron(h, 'cron_trigger', { id: 'rep' }), 'runtime_closed')
})

// ---------------------------------------------------------------------------
// 调度核心（FakeClock 驱动真实 timer 流）
// ---------------------------------------------------------------------------

test('到点投递一次：claim 推进 lastRunAt/nextRunAt 并 flush；未到点不投递', async () => {
  const h = track(makeHarness(T0))
  await ready(h)
  await createJob(h, 'f1')
  assert.equal(h.clock.activeTimers(), 1)
  const flushBefore = h.flushCalls

  await h.clock.advance(4 * MIN)
  assert.equal(h.dispatched.length, 0)
  assert.equal(h.flushCalls, flushBefore)

  await h.clock.advance(MIN)
  await h.runtime.settle()
  assert.equal(h.dispatched.length, 1)
  assert.equal(h.dispatched[0]!.envelope.id, `cron:f1:${T0_5}`)
  const job = await soleJob(h)
  assert.deepEqual({ lastRunAt: job.lastRunAt, nextRunAt: job.nextRunAt, lastError: job.lastError }, { lastRunAt: T0_5, nextRunAt: T10, lastError: undefined })
  assert.ok(h.flushCalls >= flushBefore + 1 && h.clock.activeTimers() === 1)

  await h.clock.advance(5 * MIN)
  await h.runtime.settle()
  assert.deepEqual(h.dispatched.map((d) => d.envelope.id), [`cron:f1:${T0_5}`, `cron:f1:${T10}`])
})

test('catchUp=true 与 catchUp=false 重启后语义（单/多时段错过均严格按策略处理）', async () => {
  // catchUp=true：多时段错过补跑最近一个，再跳至未来
  const h1 = track(makeHarness(T0 + 12 * MIN, { version: 1, jobs: [seedJob({ id: 'c1', catchUp: true, nextRunAt: T0_5 })] }))
  await ready(h1)
  await h1.clock.advance(0)
  await h1.runtime.settle()
  assert.deepEqual(h1.dispatched.map((d) => d.envelope.id), [`cron:c1:${T10}`])
  assert.deepEqual({ lastRunAt: (await soleJob(h1)).lastRunAt, nextRunAt: (await soleJob(h1)).nextRunAt }, { lastRunAt: T10, nextRunAt: T15 })
  await h1.clock.advance(3 * MIN)
  await h1.runtime.settle()
  assert.deepEqual(h1.dispatched.map((d) => d.envelope.id), [`cron:c1:${T10}`, `cron:c1:${T15}`])

  // catchUp=false：多时段错过跳至未来并 flush，不伪造 lastRunAt
  const h2 = track(makeHarness(T0 + 12 * MIN, { version: 1, jobs: [seedJob({ id: 's1', catchUp: false, nextRunAt: T0_5 })] }))
  await ready(h2)
  await h2.runtime.tickNow()
  await h2.runtime.settle()
  assert.equal(h2.dispatched.length, 0)
  assert.ok(h2.flushCalls >= 1)
  assert.deepEqual({ nextRunAt: (await soleJob(h2)).nextRunAt, lastRunAt: (await soleJob(h2)).lastRunAt }, { nextRunAt: T15, lastRunAt: undefined })
  await h2.clock.advance(3 * MIN)
  await h2.runtime.settle()
  assert.deepEqual(h2.dispatched.map((d) => d.envelope.id), [`cron:s1:${T15}`])

  // catchUp=false：重启只错过一个计划点时也跳过
  const h3 = track(makeHarness(T0 + 6 * MIN, { version: 1, jobs: [seedJob({ catchUp: false, nextRunAt: T0_5 })] }))
  await ready(h3)
  await h3.clock.advance(0)
  await h3.runtime.settle()
  assert.equal(h3.dispatched.length, 0)
  assert.equal((await soleJob(h3)).nextRunAt, T10)
  assert.ok(h3.flushCalls > 0)
})

test('dispatch 失败：写 lastError + notification，本计划点不重试，下时点恢复', async () => {
  const h = track(makeHarness(T0))
  await ready(h)
  let attempts = 0
  let fail = true
  h.dispatchImpl = async (envelope, target) => {
    attempts += 1
    if (fail) throw new Error('downstream broken')
    h.dispatched.push({ envelope, target })
    return { conversationId: 42 }
  }
  await createJob(h, 'e1')
  await h.clock.advance(5 * MIN)
  await h.runtime.settle()
  assert.equal(attempts, 1)
  assert.equal(h.dispatched.length, 0)
  const job = await soleJob(h)
  assert.ok(typeof job.lastError === 'string' && job.lastError.includes('downstream broken'))
  assert.equal(job.lastRunAt, T0_5)
  assert.ok(h.events.some((e) => e.type === 'notification'))

  fail = false
  await h.clock.advance(5 * MIN)
  await h.runtime.settle()
  assert.equal(h.dispatched.length, 1)
  assert.equal(attempts, 2)
  assert.equal((await soleJob(h)).lastError, undefined)
})

test('claim / skip-to-future / lastError 落盘失败：绝不假成功且自动重排恢复', async () => {
  // 1) claim flush 失败：不投递、发通知
  const h1 = track(makeHarness(T0))
  await ready(h1)
  await createJob(h1, 'p1', { text: 'x' })
  h1.flushImpl = async () => { throw new HelmxError('store_flush_failed', 'SQLite drain 失败', 500) }
  await h1.clock.advance(5 * MIN)
  await h1.runtime.settle()
  assert.equal(h1.dispatched.length, 0)
  assert.ok(h1.events.some((e) => e.type === 'notification'))

  // 2) skip-to-future flush 失败：回滚 previous 并退避重排，随后恢复
  const h2 = track(makeHarness(T0))
  await ready(h2)
  await createJob(h2, 's2')
  let skipFail = 0
  h2.flushImpl = async () => { if (skipFail++ === 0) throw new HelmxError('store_flush_failed', 'SQLite drain 失败', 500) }
  const seeded = h2.docs.store.get('builtin:triggers:crons') as CronDoc
  seeded.jobs[0] = { ...seeded.jobs[0]!, nextRunAt: T0 - 5 * MIN }
  h2.docs.store.set('builtin:triggers:crons', seeded)
  await h2.clock.advance(5 * MIN)
  await h2.runtime.settle()
  assert.ok(h2.events.some((e) => e.type === 'notification'))
  assert.equal(h2.dispatched.length, 0)
  assert.equal(h2.clock.activeTimers(), 1)
  assert.equal((await soleJob(h2)).nextRunAt, T0 - 5 * MIN)
  await h2.clock.advance(5 * MIN)
  await h2.runtime.settle()
  assert.deepEqual(h2.dispatched.map((d) => d.envelope.id), [`cron:s2:${T10}`])

  // 3) dispatch 失败且 lastError flush 也失败：保留原通知与 claim，回滚 lastError，下个时点照常
  const h3 = track(makeHarness(T0))
  await ready(h3)
  let attempts = 0
  h3.dispatchImpl = async () => { attempts += 1; throw new Error('downstream broken') }
  await createJob(h3, 'e2')
  let flushes = 0
  h3.flushImpl = async () => { if (++flushes === 2) throw new HelmxError('store_flush_failed', 'SQLite drain 失败', 500) }
  const stderr: string[] = []
  const origError = console.error
  console.error = (...args: unknown[]) => { stderr.push(args.map(String).join(' ')) }
  try {
    await h3.clock.advance(5 * MIN)
    await h3.runtime.settle()
  } finally {
    console.error = origError
  }
  assert.equal(attempts, 1)
  assert.equal(h3.dispatched.length, 0)
  assert.ok(h3.events.some((e) => e.type === 'notification'))
  assert.equal(h3.clock.activeTimers(), 1)
  const job = await soleJob(h3)
  assert.equal(job.lastError, undefined)
  assert.equal(job.nextRunAt, T10)
  assert.ok(stderr.some((line) => line.includes('lastError flush also failed')))
  await h3.clock.advance(5 * MIN)
  await h3.runtime.settle()
  assert.equal(attempts, 2)
})

test('调度决策失败（doc 中途损坏 / 表达式被写坏）：显式通知不崩溃，修复后恢复投递', async () => {
  // doc 损坏：终态不排 timer，修复后 tickNow 恢复
  const h1 = track(makeHarness(T0))
  await ready(h1)
  await createJob(h1, 'c2')
  const snap1 = structuredClone(h1.docs.store.get('builtin:triggers:crons'))
  h1.docs.store.set('builtin:triggers:crons', { version: 1, jobs: [{ ...seedJob({ id: 'c2' }), enabled: 'corrupt' as unknown as boolean }] })
  await h1.clock.advance(5 * MIN)
  await h1.runtime.settle()
  assert.equal(h1.dispatched.length, 0)
  assert.ok(h1.events.some((e) => e.type === 'notification'))
  assert.equal(h1.clock.activeTimers(), 0)
  h1.docs.store.set('builtin:triggers:crons', snap1)
  await h1.runtime.tickNow()
  await h1.runtime.settle()
  assert.deepEqual(h1.dispatched.map((d) => d.envelope.id), [`cron:c2:${T0_5}`])

  // 表达式写坏：60s 退避重排不热循环，修复后自动补跑
  const h2 = track(makeHarness(T0))
  await ready(h2)
  await createJob(h2, 'c3')
  const snap2 = structuredClone(h2.docs.store.get('builtin:triggers:crons'))
  h2.docs.store.set('builtin:triggers:crons', { version: 1, jobs: [{ ...seedJob({ id: 'c3' }), schedule: '61 * * * *', nextRunAt: T0_5 }] })
  await h2.clock.advance(5 * MIN)
  await h2.runtime.settle()
  assert.ok(h2.events.some((e) => e.type === 'notification'))
  assert.equal(h2.dispatched.length, 0)
  assert.equal(h2.clock.activeTimers(), 1)
  h2.docs.store.set('builtin:triggers:crons', snap2)
  await h2.clock.advance(60_000)
  await h2.runtime.settle()
  assert.deepEqual(h2.dispatched.map((d) => d.envelope.id), [`cron:c3:${T0_5}`])
})

test('并发与生命周期：single-flight、delete 防复活、delete+create rev 代次隔离与 liveTasks 拦截', async () => {
  // 1) single-flight
  const h1 = track(makeHarness(T0))
  await ready(h1)
  let rel1: (() => void) | undefined
  h1.dispatchImpl = (envelope, target) => new Promise((resolve) => { h1.dispatched.push({ envelope, target }); rel1 = () => resolve({ conversationId: 42 }) })
  await createJob(h1, 'sf', { text: 'x' })
  await h1.clock.advance(5 * MIN)
  await waitFor(() => h1.dispatched.length === 1)
  const manual = h1.runtime.tickNow()
  rel1?.()
  await manual
  await h1.runtime.settle()
  assert.equal(h1.dispatched.length, 1)

  // 2) delete 在途不复活
  const h2 = track(makeHarness(T0))
  await ready(h2)
  let rel2: (() => void) | undefined
  h2.dispatchImpl = (envelope, target) => new Promise((resolve) => { h2.dispatched.push({ envelope, target }); rel2 = () => resolve({ conversationId: 42 }) })
  await createJob(h2, 'd1', { text: 'x' })
  await h2.clock.advance(5 * MIN)
  await waitFor(() => h2.dispatched.length === 1)
  await cron(h2, 'cron_delete', { id: 'd1' })
  rel2?.()
  await h2.runtime.settle()
  assert.equal((await listJobs(h2)).length, 0)

  // 3) delete 后 create 同 id：旧 tick 失败不污染新 job
  const h3 = track(makeHarness(T0))
  await ready(h3)
  let fail = true
  let rel3: (() => void) | undefined
  h3.dispatchImpl = (envelope, target) =>
    new Promise((resolve, reject) => {
      h3.dispatched.push({ envelope, target })
      if (fail) rel3 = () => reject(new Error('old job dispatch failed'))
      else resolve({ conversationId: 42 })
    })
  await createJob(h3, 'same', { text: 'old' })
  await h3.clock.advance(5 * MIN)
  await waitFor(() => h3.dispatched.length === 1)
  await cron(h3, 'cron_delete', { id: 'same' })
  fail = false
  await createJob(h3, 'same', { schedule: '0 * * * *', text: 'new' })
  rel3?.()
  await h3.runtime.settle()
  const sameJob = await soleJob(h3)
  assert.deepEqual({ text: sameJob.text, lastError: sameJob.lastError, lastRunAt: sameJob.lastRunAt }, { text: 'new', lastError: undefined, lastRunAt: undefined })

  // 4) 停用时有在途 tick：liveTasks 报 409；完成后 force 停用成功
  const h4 = track(makeHarness(T0))
  await ready(h4)
  let rel4: (() => void) | undefined
  h4.dispatchImpl = (envelope, target) => new Promise((resolve) => { h4.dispatched.push({ envelope, target }); rel4 = () => resolve({ conversationId: 42 }) })
  await createJob(h4, 'lt', { text: 'x' })
  await h4.clock.advance(5 * MIN)
  await waitFor(() => h4.dispatched.length === 1)
  await expectErr(h4.host.disable('builtin:triggers'), 'plugin_has_live_tasks')
  rel4?.()
  await h4.runtime.settle()
  await h4.host.disable('builtin:triggers', { force: true })
  assert.equal(h4.clock.activeTimers(), 0)
})

test('stop（disable）取消 timer 禁止后续投递；重新启用恢复调度；坏文档启动失败回滚；大间隔不溢出', async () => {
  const h = track(makeHarness(T0))
  await ready(h)
  await createJob(h, 'r1', { text: 'x' })
  assert.equal(h.clock.activeTimers(), 1)
  await h.host.disable('builtin:triggers', { force: true })
  assert.equal(h.clock.activeTimers(), 0)
  await h.clock.advance(30 * MIN)
  assert.equal(h.dispatched.length, 0)
  await assert.rejects(cron(h, 'cron_list'), HelmxError)

  await h.host.enable('builtin:triggers')
  assert.equal((await soleJob(h)).nextRunAt, T0 + 35 * MIN)

  const hCorrupt = track(makeHarness(T0, { version: 9, jobs: [] } as unknown as CronDoc))
  await assert.rejects(hCorrupt.registration, { code: 'cron_doc_corrupt' })
  assert.ok(hCorrupt.events.some((e) => e.type === 'notification'))
  assert.equal(hCorrupt.host.list().some((plugin) => plugin.enabled), false)
  assert.equal(hCorrupt.clock.activeTimers(), 0)

  const hLong = track(makeHarness(T0))
  await ready(hLong)
  await createJob(hLong, 'monthly', { schedule: '0 0 1 * *', text: 'monthly' })
  const next = (await soleJob(hLong)).nextRunAt as number
  assert.ok(next - T0 > 2_147_483_647)
  await hLong.clock.advance(next - T0)
  await hLong.runtime.settle()
  assert.equal(hLong.dispatched.length, 1)
  assert.equal(hLong.dispatched[0]!.envelope.createdAt, next)
})

test('慢任务防重入、落盘失败 60s 退避防热循环与 findActiveRun 抛错退避恢复', async () => {
  // 1) 慢任务防重入
  const h1 = track(makeHarness(T0))
  await ready(h1)
  await createJob(h1, 'slow', { text: 'inspect' })
  let activeRun: ConversationSummary | undefined = { id: 88, status: 'working' } as ConversationSummary
  h1.findActiveRunImpl = () => activeRun
  await h1.clock.advance(5 * MIN)
  await h1.runtime.settle()
  assert.equal(h1.dispatched.length, 0)
  assert.equal(h1.events.some((e) => e.type === 'notification'), false)
  const skipped = await soleJob(h1)
  assert.equal(skipped.nextRunAt, T10)
  assert.equal(skipped.lastSkippedAt, T0_5)
  assert.match(String(skipped.lastSkipReason), /#88.*working/)
  activeRun = undefined
  await h1.clock.advance(5 * MIN)
  await h1.runtime.settle()
  assert.deepEqual(h1.dispatched.map((d) => d.envelope.id), [`cron:slow:${T10}`])
  assert.equal((await soleJob(h1)).lastSkippedAt, undefined)
  assert.equal((await soleJob(h1)).lastSkipReason, undefined)

  // 2) claim / overlap-skip 落盘失败 60s 退避 + 并发写串行回滚
  const h2 = track(makeHarness(T0))
  await ready(h2)
  await createJob(h2, 'job-a', { text: 'a', catchUp: true })
  await createJob(h2, 'job-b', { text: 'b', catchUp: true })
  let tickFlushes = 0
  h2.flushImpl = async () => { if (++tickFlushes === 1) throw new HelmxError('store_flush_failed', 'job-a claim failed', 500) }
  await h2.clock.advance(5 * MIN)
  await h2.runtime.settle()
  assert.equal(tickFlushes, 2)
  assert.deepEqual(h2.dispatched.map((d) => d.envelope.id), [`cron:job-b:${T0_5}`])
  const jobsAfter = await listJobs(h2)
  const jobA = jobsAfter.find((j) => j.id === 'job-a')!
  const jobB = jobsAfter.find((j) => j.id === 'job-b')!
  assert.deepEqual({ aLast: jobA.lastRunAt, aNext: jobA.nextRunAt, bLast: jobB.lastRunAt, bNext: jobB.nextRunAt }, {
    aLast: undefined, aNext: T0_5, bLast: T0_5, bNext: T10,
  })
  await h2.clock.advance(30_000)
  await h2.runtime.settle()
  assert.equal(h2.dispatched.length, 1)
  await h2.clock.advance(30_000)
  await h2.runtime.settle()
  assert.deepEqual(h2.dispatched.map((d) => d.envelope.id), [`cron:job-b:${T0_5}`, `cron:job-a:${T0_5}`])

  h2.findActiveRunImpl = (id) => (id === 'job-a' ? ({ id: 99, status: 'working' } as ConversationSummary) : undefined)
  let overlapFlushes = 0
  h2.flushImpl = async () => { if (++overlapFlushes === 1) throw new HelmxError('store_flush_failed', 'overlap skip flush failed', 500) }
  await h2.clock.advance(4 * MIN)
  await h2.runtime.settle()
  assert.equal(overlapFlushes, 2)

  // 3) findActiveRun 抛错 60s 退避并恢复
  const h3 = track(makeHarness(T0))
  await ready(h3)
  await createJob(h3, 'active-check-err', { text: 'ping', catchUp: true })
  let checkCalls = 0
  let shouldThrow = true
  h3.findActiveRunImpl = () => {
    checkCalls += 1
    if (shouldThrow) throw new Error('sqlite busy during listConversations')
    return undefined
  }
  await h3.clock.advance(5 * MIN)
  await h3.runtime.settle()
  assert.equal(checkCalls, 1)
  assert.equal(h3.dispatched.length, 0)
  assert.ok(h3.events.some((e) => e.type === 'notification'))
  await h3.clock.advance(30_000)
  await h3.runtime.settle()
  assert.equal(checkCalls, 1)
  shouldThrow = false
  await h3.clock.advance(30_000)
  await h3.runtime.settle()
  assert.equal(checkCalls, 2)
  assert.deepEqual(h3.dispatched.map((d) => d.envelope.id), [`cron:active-check-err:${T0_5}`])
})

// ---------------------------------------------------------------------------
// cron_update / cron_delete 写锁串行、回滚、模式切换、边界与脱敏
// ---------------------------------------------------------------------------

test('cron_update：基础字段更新、description 清空、启停重排与 flush 失败回滚', async () => {
  const h = track(
    makeHarness(T0, {
      version: 1,
      jobs: [
        seedJob({
          id: 'upd', rev: 'rev-init', description: '旧说明', schedule: '*/5 * * * *', timezone: 'UTC', text: 'old prompt',
          nextRunAt: T0_5, lastRunAt: T0 - 5 * MIN, lastError: 'prior error', lastSkippedAt: T0 - MIN, lastSkipReason: 'previous run #9 is still working',
        }),
      ],
    }),
  )
  await ready(h)
  const flushBefore = h.flushCalls
  const { job } = await cron<{ job: CronJob }>(h, 'cron_update', {
    id: 'upd', description: '新说明', schedule: '0 8 * * *', timezone: 'Asia/Shanghai', text: 'new prompt', catchUp: true,
  })
  assert.notEqual(job.rev, 'rev-init')
  assert.deepEqual(
    { id: job.id, description: job.description, schedule: job.schedule, timezone: job.timezone, text: job.text, catchUp: job.catchUp, enabled: job.enabled, nextRunAt: job.nextRunAt, lastRunAt: job.lastRunAt, lastError: job.lastError, lastSkippedAt: job.lastSkippedAt, lastSkipReason: job.lastSkipReason },
    { id: 'upd', description: '新说明', schedule: '0 8 * * *', timezone: 'Asia/Shanghai', text: 'new prompt', catchUp: true, enabled: true, nextRunAt: Date.parse('2026-01-02T00:00:00Z'), lastRunAt: T0 - 5 * MIN, lastError: 'prior error', lastSkippedAt: T0 - MIN, lastSkipReason: 'previous run #9 is still working' },
  )
  assert.ok(h.flushCalls >= flushBefore + 1)

  const cleared = await cron<{ job: CronJob }>(h, 'cron_update', { id: 'upd', description: '' })
  assert.equal('description' in cleared.job, false)
  assert.notEqual(cleared.job.rev, job.rev)

  // 启停切换、timer 重排与 flush 失败回滚
  const h2 = track(makeHarness(T0))
  await ready(h2)
  const created = await createJob(h2, 'sched', { text: 'ping' })
  h2.flushImpl = async () => { throw new HelmxError('store_flush_failed', 'flush failed', 500) }
  await expectErr(cron(h2, 'cron_update', { id: 'sched', enabled: false }), 'store_flush_failed')
  h2.flushImpl = async () => {}
  assert.deepEqual({ enabled: (await soleJob(h2)).enabled, rev: (await soleJob(h2)).rev, timers: h2.clock.activeTimers() }, { enabled: true, rev: created.job.rev, timers: 1 })

  const disabled = await cron<{ job: CronJob }>(h2, 'cron_update', { id: 'sched', enabled: false })
  assert.deepEqual({ enabled: disabled.job.enabled, nextRunAt: disabled.job.nextRunAt, timers: h2.clock.activeTimers() }, { enabled: false, nextRunAt: T0_5, timers: 0 })
  await h2.clock.advance(12 * MIN)
  await h2.runtime.settle()
  assert.equal(h2.dispatched.length, 0)

  const reenabled = await cron<{ job: CronJob }>(h2, 'cron_update', { id: 'sched', enabled: true })
  assert.deepEqual({ enabled: reenabled.job.enabled, nextRunAt: reenabled.job.nextRunAt, timers: h2.clock.activeTimers() }, { enabled: true, nextRunAt: T15, timers: 1 })
  await h2.clock.advance(3 * MIN)
  await h2.runtime.settle()
  assert.deepEqual(h2.dispatched.map((d) => d.envelope.id), [`cron:sched:${T15}`])

  await h2.clock.advance(MIN)
  const rescheduled = await cron<{ job: CronJob }>(h2, 'cron_update', { id: 'sched', schedule: '0 * * * *', text: 'hourly' })
  assert.equal(rescheduled.job.nextRunAt, T0 + 60 * MIN)
  await h2.clock.advance(4 * MIN)
  await h2.runtime.settle()
  assert.equal(h2.dispatched.length, 1)
  await h2.clock.advance(40 * MIN)
  await h2.runtime.settle()
  assert.equal(h2.dispatched.length, 2)
  assert.equal(h2.dispatched[1]!.envelope.id, `cron:sched:${T0 + 60 * MIN}`)
  assert.equal(h2.dispatched[1]!.envelope.text, 'hourly')
})

test('cron_update / cron_delete：并发 (id, rev) 隔离、持写锁串行等待与 flush 失败回滚', async () => {
  // 1) dispatch 挂起失败期间 cron_update 换代 rev
  const h1 = track(makeHarness(T0))
  await ready(h1)
  let rejectOld!: (err: Error) => void
  h1.dispatchImpl = (envelope, target) => new Promise((_, reject) => { h1.dispatched.push({ envelope, target }); rejectOld = reject })
  await createJob(h1, 'race-err', { text: 'old' })
  await h1.clock.advance(5 * MIN)
  await waitFor(() => h1.dispatched.length === 1)
  const updated = await cron<{ job: CronJob }>(h1, 'cron_update', { id: 'race-err', schedule: '0 * * * *', text: 'new' })
  rejectOld(new Error('old dispatch boom'))
  await h1.runtime.settle()
  const finalJob = await soleJob(h1)
  assert.deepEqual({ rev: finalJob.rev, text: finalJob.text, lastError: finalJob.lastError }, { rev: updated.job.rev, text: 'new', lastError: undefined })

  // 2) claim flush 持锁期间并发 cron_update 与 cron_delete 均排队等待，不复活/不投递旧计划点
  for (const op of ['update', 'delete'] as const) {
    const h = track(makeHarness(T0))
    await ready(h)
    await createJob(h, `race-${op}`, { text: 'before' })
    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>((r) => { entered = r })
    const gate = new Promise<void>((r) => { release = r })
    h.flushImpl = () => { entered(); return gate }
    await h.clock.advance(5 * MIN)
    await started

    let finished = false
    h.flushImpl = async () => {}
    const pending = (op === 'update'
      ? cron<{ job: CronJob }>(h, 'cron_update', { id: `race-${op}`, text: 'after' })
      : cron<{ deleted: boolean }>(h, 'cron_delete', { id: `race-${op}` })
    ).then((res) => { finished = true; return res })
    await new Promise((r) => setImmediate(r))
    assert.equal(finished, false)
    release()
    const res = await pending
    await h.runtime.settle()
    assert.equal(h.dispatched.length, 0)
    if (op === 'update') {
      assert.equal((res as { job: CronJob }).job.text, 'after')
      assert.equal((res as { job: CronJob }).job.lastRunAt, T0_5)
    } else {
      assert.deepEqual(res, { deleted: true })
      assert.equal(h.runtime.getJob(`race-${op}`), undefined)
      assert.deepEqual(await listJobs(h), [])
    }
  }

  // 3) cron_delete flush 失败回滚并重排 timer
  const h3 = track(makeHarness(T0))
  await ready(h3)
  await createJob(h3, 'del-fail', { text: 'still alive' })
  h3.flushImpl = async () => { throw new HelmxError('store_flush_failed', 'flush boom', 500) }
  await expectErr(cron(h3, 'cron_delete', { id: 'del-fail' }), 'store_flush_failed')
  assert.equal(h3.runtime.getJob('del-fail')?.id, 'del-fail')
  assert.equal(h3.clock.activeTimers(), 1)
  h3.flushImpl = async () => {}
  await h3.clock.advance(5 * MIN)
  await h3.runtime.settle()
  assert.equal(h3.dispatched.length, 1)
})

test('cron_update：目标模式切换与合并（isolated <-> dedicated <-> targetConversationId）', async () => {
  const h = track(makeHarness(T0, undefined, { profileIds: ['assistant', 'p1', 'p2'] }))
  await ready(h)
  await createJob(h, 'mode-job', { text: 'run', mode: 'isolated', profileId: 'p1', keepLast: 5 })

  const upd = (patch: Record<string, unknown>) => cron<{ job: CronJob }>(h, 'cron_update', { id: 'mode-job', ...patch }).then((r) => r.job)

  const iso1 = await upd({ keepLast: 20 })
  assert.deepEqual({ mode: iso1.mode, profileId: iso1.profileId, keepLast: iso1.keepLast }, { mode: 'isolated', profileId: 'p1', keepLast: 20 })

  const ded1 = await upd({ mode: 'dedicated' })
  assert.deepEqual({ mode: ded1.mode, profileId: ded1.profileId, keepLast: ded1.keepLast }, { mode: 'dedicated', profileId: 'p1', keepLast: undefined })

  const rawDoc = h.docs.store.get('builtin:triggers:crons') as CronDoc
  rawDoc.jobs[0] = { ...rawDoc.jobs[0]!, dedicatedConversationId: 77 }
  assert.equal((await upd({ description: 'keep dedicated binding' })).dedicatedConversationId, 77)
  assert.equal((await upd({ profileId: 'p1' })).dedicatedConversationId, 77)
  const dedNew = await upd({ profileId: 'p2' })
  assert.deepEqual({ profileId: dedNew.profileId, dedicatedConversationId: dedNew.dedicatedConversationId }, { profileId: 'p2', dedicatedConversationId: undefined })

  const rawDoc2 = h.docs.store.get('builtin:triggers:crons') as CronDoc
  rawDoc2.jobs[0] = { ...rawDoc2.jobs[0]!, dedicatedConversationId: 88 }
  const backToIso = await upd({ mode: 'isolated' })
  assert.deepEqual({ mode: backToIso.mode, profileId: backToIso.profileId, keepLast: backToIso.keepLast, dedicatedConversationId: backToIso.dedicatedConversationId }, {
    mode: 'isolated', profileId: 'p2', keepLast: 10, dedicatedConversationId: undefined,
  })

  const convTarget = await upd({ targetConversationId: 9 })
  assert.deepEqual({ targetConversationId: convTarget.targetConversationId, mode: convTarget.mode, profileId: convTarget.profileId, keepLast: convTarget.keepLast, dedicatedConversationId: convTarget.dedicatedConversationId }, {
    targetConversationId: 9, mode: undefined, profileId: undefined, keepLast: undefined, dedicatedConversationId: undefined,
  })

  const convToIso = await upd({ profileId: 'p1' })
  assert.deepEqual({ targetConversationId: convToIso.targetConversationId, mode: convToIso.mode, profileId: convToIso.profileId, keepLast: convToIso.keepLast }, {
    targetConversationId: undefined, mode: 'isolated', profileId: 'p1', keepLast: 10,
  })

  await upd({ targetConversationId: 9 })
  const convToDed = await upd({ mode: 'dedicated', profileId: 'p2' })
  assert.deepEqual({ targetConversationId: convToDed.targetConversationId, mode: convToDed.mode, profileId: convToDed.profileId, keepLast: convToDed.keepLast }, {
    targetConversationId: undefined, mode: 'dedicated', profileId: 'p2', keepLast: undefined,
  })

  await cron(h, 'cron_trigger', { id: 'mode-job' })
  assert.equal(h.dispatched.length, 1)
  assert.equal(h.dispatched[0]!.target.kind, 'dedicated')
  if (h.dispatched[0]!.target.kind === 'dedicated') {
    assert.equal(h.dispatched[0]!.target.profileId, 'p2')
  }
})

test('cron_update：校验边界（空 patch、404、互斥字段、dedicated+keepLast、非法 schedule/timezone、不存在 profileId）', async () => {
  const h = track(makeHarness(T0, undefined, { profileIds: ['assistant', 'worker'] }))
  await ready(h)
  await createJob(h, 'v1', { text: 'ok', mode: 'dedicated' })
  await createJob(h, 'v2', { text: 'ok', targetConversationId: 3 })

  for (const [patch, code, status] of [
    [{ id: 'v1' }, 'validation_error', 400],
    [{ id: 'ghost', text: 'x' }, 'not_found', 404],
    [{ id: 'v1', text: 'x', extra: 1 }, 'validation_error', 400],
    [{ id: 'v1', targetConversationId: 1, mode: 'isolated' }, 'validation_error', 400],
    [{ id: 'v1', targetConversationId: 1, profileId: 'worker' }, 'validation_error', 400],
    [{ id: 'v1', targetConversationId: 1, keepLast: 3 }, 'validation_error', 400],
    [{ id: 'v1', keepLast: 5 }, 'validation_error', 400],
    [{ id: 'v2', mode: 'dedicated', keepLast: 5 }, 'validation_error', 400],
    [{ id: 'v1', schedule: 'bad' }, 'validation_error', 400],
    [{ id: 'v1', schedule: '0 0 30 2 *' }, 'validation_error', 400],
    [{ id: 'v1', timezone: 'Not/AZone' }, 'validation_error', 400],
    [{ id: 'v1', text: '   ' }, 'validation_error', 400],
    [{ id: 'v1', profileId: 'nonexistent' }, 'validation_error', 400],
  ] as const) {
    await expectErr(cron(h, 'cron_update', patch), code, status)
  }
  assert.equal(h.clock.activeTimers(), 2)
  assert.equal(h.runtime.getJob('v1')?.schedule, '*/5 * * * *')
})

test('A6 脱敏：error/notification 与 cron_create/cron_update 写前脱敏并复核长度与非空', async () => {
  const redact = (text: string): string =>
    text
      .replace(/sk-cron-secret|sk-secret-value/g, '[REDACTED]')
      .replace(/expand-token/g, 'E'.repeat(200))
      .replace(/only-wipe/g, '')
  const h = track(makeHarness(T0, undefined, { redact }))
  await ready(h)

  h.dispatchImpl = async () => { throw new Error('gateway rejected Bearer sk-cron-secret') }
  await createJob(h, 'secret-err')
  await h.clock.advance(5 * MIN)
  await h.runtime.settle()
  const errJob = await soleJob(h)
  assert.ok(typeof errJob.lastError === 'string' && !errJob.lastError.includes('sk-cron-secret') && errJob.lastError.includes('[REDACTED]'))
  const notif = h.events.find((e) => e.type === 'notification')?.payload as { body?: string } | undefined
  assert.ok(notif?.body && !notif.body.includes('sk-cron-secret') && notif.body.includes('[REDACTED]'))

  const created = await createJob(h, 'redact-job', { text: 'run with sk-secret-value now', description: 'desc sk-secret-value' })
  assert.deepEqual({ text: created.job.text, description: created.job.description }, { text: 'run with [REDACTED] now', description: 'desc [REDACTED]' })
  const updated = await cron<{ job: { text: string; description?: string } }>(h, 'cron_update', {
    id: 'redact-job', text: 'updated sk-secret-value payload', description: 'updated desc sk-secret-value',
  })
  assert.deepEqual({ text: updated.job.text, description: updated.job.description }, { text: 'updated [REDACTED] payload', description: 'updated desc [REDACTED]' })

  for (const [action, input] of [
    ['cron_create', { id: 'wipe-text', schedule: '*/5 * * * *', text: 'only-wipe' }],
    ['cron_create', { id: 'overflow-desc', schedule: '*/5 * * * *', text: 'ok', description: 'expand-token expand-token expand-token' }],
    ['cron_update', { id: 'redact-job', text: 'only-wipe' }],
    ['cron_update', { id: 'redact-job', description: 'expand-token expand-token expand-token' }],
  ] as const) {
    await expectErr(() => cron(h, action, input), 'validation_error', 400)
  }
})
