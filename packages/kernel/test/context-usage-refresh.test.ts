/**
 * Deterministic unit tests for ConversationTracker contextUsage refresh (fake harness, real tracker):
 * watermark scheduling, ensureContextUsage coalescing, epoch/stopObserving/deletion guards,
 * initial populate publishing, honest window provenance, compaction failure redaction/dedupe,
 * `onModelsChanged` backfill/filtering/dirty-rerun, and mid-run window/step updates.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { ContextView, ConversationView, Harness, Observation, Observer } from '@earendil-works/pi-durable'
import { createModels } from '@earendil-works/pi-ai/models'
import type { Models, Provider, UserMessage } from '@earendil-works/pi-ai'
import type { ConversationSummary } from '@helmx/protocol'
import { ConversationTracker, type TrackerEvents } from '../src/runtime/conversations.js'
import type { ConvMeta, HelmxStore } from '../src/runtime/store.js'
import { deferred } from './helpers.js'
import { makeConvMeta, makeTestModel } from './helpers/conv-fixture.js'

type EntrySpec = { id: number; kind: string }
const entriesOf = (pairs: Array<[number, string]>): EntrySpec[] => pairs.map(([id, kind]) => ({ id, kind }))
const viewOf = (spec: { entries?: EntrySpec[]; live?: Record<string, unknown> }): ConversationView =>
  ({ entries: (spec.entries ?? []) as never, docs: spec.live !== undefined ? { 'pi.live': spec.live } : {} }) as never
const userMsg = (chars: number): UserMessage => ({ role: 'user', content: 'a'.repeat(chars), timestamp: 1 })
const usageView = (chars: number): ContextView =>
  ({ head: undefined, entries: [], contributions: [], messages: chars > 0 ? [userMsg(chars)] : [] }) as unknown as ContextView
const tokensOf = (chars: number): number => Math.ceil(chars / 4)

class FakeHarness {
  contextCalls = 0
  private readonly queue: Array<{ view: ContextView } | { deferred: Promise<ContextView> }> = []
  private observer: Observer<ConversationView> | undefined
  private tail: ConversationView['entries'][number] | undefined
  constructor(private readonly initial: ConversationView) { this.tail = initial.entries.at(-1) }
  pushView(view: ContextView): void { this.queue.push({ view }) }
  pushDeferred() {
    const d = deferred<ContextView>()
    this.queue.push({ deferred: d.promise })
    return { resolve: d.resolve }
  }
  advance(view: ConversationView): void {
    const appended = view.entries.filter((entry) => Number(entry.id) > Number(this.tail?.id ?? 0))
    const ops = appended.length === 0 ? [] : [['p', ['entries'], this.tail === undefined ? 0 : 1, 0, appended] as const]
    this.tail = appended.at(-1) ?? this.tail
    this.observer?.advance({ kind: 'value', value: { ...view, entries: this.tail ? [this.tail] : [] }, ops: ops as never, retired: false }, BACKGROUND_CONTEXT)
  }
  readonly observeConversation = async (_id: never, observer: Observer<ConversationView>): Promise<Observation<ConversationView>> => {
    this.observer = observer
    return { value: this.initial, detach: () => {} } as never
  }
  readonly conversation = async (): Promise<unknown> => {
    this.contextCalls += 1
    const queue = this.queue
    return {
      context: async (): Promise<ContextView> => {
        const item = queue.shift()
        return item === undefined ? usageView(40) : 'deferred' in item ? await item.deferred : item.view
      },
    }
  }
}

class FakeStore {
  readonly convs = new Map<number, ConvMeta>()
  getConv(id: number): ConvMeta | undefined { return this.convs.get(id) }
  isDeleted(id: number): boolean { return !this.convs.has(id) }
  upsertConv(meta: ConvMeta): void { this.convs.set(meta.id, meta) }
  getConversationTouch(id: number) { return this.getConv(id) }
  setConversationTouch(id: number, touchedAt: number, touchThrough: number): boolean {
    const meta = this.getConv(id)!
    this.upsertConv({ ...meta, touchedAt, touchThrough })
    return meta.touchedAt !== touchedAt
  }
}

function makeCatalog(list: Array<{ id: string; contextWindow: number; known?: boolean }>): Models {
  const models = createModels()
  const items = list.map(({ id, contextWindow, known }) => ({
    ...makeTestModel('faux', id, { baseUrl: 'http://faux.local', contextWindow }),
    ...(known === false ? { helmxContextWindowKnown: false } : {}),
  }))
  models.setProvider({ id: 'faux', name: 'faux', baseUrl: 'http://faux.local', auth: {}, getModels: () => items, getAllModels: () => items } as unknown as Provider)
  return models
}

const defaultCatalog = () => makeCatalog([{ id: 'm-known', contextWindow: 200_000 }, { id: 'm-unknown', contextWindow: 128_000, known: false }])
const singleWindowCatalog = (window: number, known: boolean, served: boolean) =>
  makeCatalog(served ? [{ id: 'm-1', contextWindow: known ? window : 128_000, known }] : [])

interface EnvOpts {
  model?: string
  initialEntries?: EntrySpec[]
  initialLive?: Record<string, unknown>
  redactError?: (text: string) => string
  models?: () => Models
}

function trackerEnv(options?: EnvOpts) {
  const harness = new FakeHarness(viewOf({ entries: options?.initialEntries, live: options?.initialLive ?? {} }))
  const store = new FakeStore()
  store.convs.set(1, makeConvMeta(1, { title: 'conversation one', model: options?.model ?? 'faux/m-known', createdAt: 0, updatedAt: 0 }))
  const summaries: ConversationSummary[] = []
  const usageOnly: boolean[] = []
  const notifications: Array<{ level: string; title: string; body?: string; conversationId: number }> = []
  const events: TrackerEvents = {
    onSummaryChanged: (s, onlyUsage) => {
      summaries.push(s)
      if (onlyUsage !== undefined) usageOnly.push(onlyUsage)
    },
    onInputCommitted: () => {},
    onTurnSettled: async () => {},
    onAssistantText: () => {},
    onNotification: (p) => { notifications.push(p) },
  }
  const models = options?.models ?? defaultCatalog
  const tracker = new ConversationTracker({
    harness: harness as unknown as Harness,
    store: store as unknown as HelmxStore,
    events,
    models: () => models(),
    ...(options?.redactError !== undefined ? { redactError: options.redactError } : {}),
  })
  return { harness, store, events: { summaries, notifications, usageOnly }, tracker }
}

async function observedEnv(options?: EnvOpts) {
  const env = trackerEnv(options)
  await env.tracker.observe(1)
  await env.tracker.ensureContextUsage(1)
  env.events.summaries.length = 0
  return env
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await new Promise<void>((r) => setImmediate(r))
}

describe('context usage refresh: watermark, coalescing & lifecycle guards', () => {
  it('boundary watermark skips historical/non-anchor entries and triggers once per new assistant or boundary', async () => {
    const env = await observedEnv({ initialEntries: entriesOf([[5, 'pi.user'], [6, 'pi.compaction']]) })
    assert.equal(env.harness.contextCalls, 1)
    const steps: Array<[Array<[number, string]>, number, boolean]> = [
      [[[5, 'pi.user'], [6, 'pi.compaction'], [7, 'pi.user']], 1, false],
      [[[5, 'pi.user'], [6, 'pi.compaction'], [7, 'pi.user'], [8, 'pi.tool-result']], 1, false],
      [[[5, 'pi.user'], [6, 'pi.compaction'], [7, 'pi.user'], [8, 'pi.tool-result'], [9, 'pi.assistant']], 2, true],
      [[[5, 'pi.user'], [6, 'pi.compaction'], [9, 'pi.assistant']], 2, false],
      [[[5, 'pi.user'], [6, 'pi.compaction'], [9, 'pi.assistant'], [10, 'helmx.rewind']], 3, true],
      [[[5, 'pi.user'], [6, 'pi.compaction'], [10, 'helmx.rewind']], 3, false],
    ]
    for (const [pairs, expectedCalls, awaitEnsure] of steps) {
      env.harness.advance(viewOf({ entries: entriesOf(pairs) }))
      if (awaitEnsure) await env.tracker.ensureContextUsage(1)
      assert.equal(env.harness.contextCalls, expectedCalls)
    }
  })

  it('ensureContextUsage coalesces concurrent calls and skips refresh when cached', async () => {
    const env = trackerEnv()
    await env.tracker.observe(1)
    await Promise.all([env.tracker.ensureContextUsage(1), env.tracker.ensureContextUsage(1)])
    assert.equal(env.harness.contextCalls, 1)
    assert.ok(env.tracker.summaryOf(1).contextUsage)
    await env.tracker.ensureContextUsage(1)
    assert.equal(env.harness.contextCalls, 1)
  })

  it('epoch guard drops stale unobserved refresh racing with observe()', async () => {
    const env = trackerEnv()
    const gate = env.harness.pushDeferred()
    env.harness.pushView(usageView(800))
    env.tracker.scheduleContextUsageRefresh(1)
    assert.equal(env.harness.contextCalls, 1)

    const observed = env.tracker.observe(1)
    assert.equal(env.harness.contextCalls, 1)
    await observed

    gate.resolve(usageView(120))
    await env.tracker.ensureContextUsage(1)
    assert.equal(env.harness.contextCalls, 2)
    assert.equal(env.tracker.summaryOf(1).contextUsage?.tokens, tokensOf(800))
  })

  it('stopObserving and metadata deletion discard late refreshes without ghost events or cache resurrection', async () => {
    const env1 = await observedEnv()
    const gate1 = env1.harness.pushDeferred()
    env1.harness.pushView(usageView(200))
    env1.tracker.scheduleContextUsageRefresh(1)
    assert.equal(env1.harness.contextCalls, 2)
    env1.tracker.stopObserving(1)
    gate1.resolve(usageView(60))
    await flush()
    assert.equal(env1.events.summaries.length, 0)
    await env1.tracker.ensureContextUsage(1)
    assert.equal(env1.harness.contextCalls, 3)
    assert.equal(env1.events.summaries.length, 1)

    const env2 = await observedEnv()
    const gate2 = env2.harness.pushDeferred()
    env2.tracker.scheduleContextUsageRefresh(1)
    assert.equal(env2.harness.contextCalls, 2)
    env2.store.convs.delete(1)
    gate2.resolve(usageView(90))
    await flush()
    await env2.tracker.ensureContextUsage(1)
    assert.equal(env2.harness.contextCalls, 2)
    assert.equal(env2.events.summaries.length, 0)
  })
})

describe('context usage refresh: initial populate, provenance & compaction failure notices', () => {
  it('initial populate publishes compacting=true, stays lazy when idle, stays silent for active run, and pushes on-demand ready', async () => {
    const compacting = trackerEnv({ initialLive: { compactions: [{ taskId: 9, trigger: 'manual', blocking: false }] } })
    await compacting.tracker.observe(1)
    await compacting.tracker.ensureContextUsage(1)
    assert.equal(compacting.events.summaries.length, 1)
    assert.equal(compacting.events.summaries[0]!.contextUsage?.compacting, true)
    compacting.harness.pushView(usageView(500))
    compacting.tracker.scheduleContextUsageRefresh(1)
    await compacting.tracker.ensureContextUsage(1)
    compacting.harness.advance(viewOf({ entries: entriesOf([[1, 'pi.compaction']]), live: {} }))
    await compacting.tracker.ensureContextUsage(1)
    assert.deepEqual(compacting.events.usageOnly, [false, true, false])

    const idle = trackerEnv()
    await idle.tracker.observe(1)
    assert.equal(idle.tracker.summaryOf(1).contextUsage, undefined)
    idle.tracker.onModelsChanged([])
    await flush()
    assert.equal(idle.harness.contextCalls, 0)
    assert.equal(idle.events.summaries.length, 0)

    const active = trackerEnv({ initialLive: { run: { taskId: 2, inputs: [] } } })
    await active.tracker.observe(1)
    await flush()
    assert.equal(active.harness.contextCalls, 1)
    assert.equal(active.events.summaries.length, 0)
    assert.ok(active.tracker.summaryOf(1).contextUsage)

    const onDemand = trackerEnv()
    await onDemand.tracker.ensureContextUsage(1)
    assert.equal(onDemand.events.summaries.length, 1)
    assert.ok(onDemand.events.summaries[0]!.contextUsage)
    await onDemand.tracker.ensureContextUsage(1)
    assert.equal(onDemand.events.summaries.length, 1)
    onDemand.tracker.stopObserving(1)
    onDemand.tracker.scheduleContextUsageRefresh(1, { publishWhenReady: true })
    await flush()
    assert.equal(onDemand.events.summaries.length, 2)
  })

  it('honest window provenance carries real windows and omits default placeholder windows', async () => {
    const known = await observedEnv({ model: 'faux/m-known' })
    assert.equal(known.tracker.summaryOf(1).contextUsage?.contextWindow, 200_000)

    const unknown = await observedEnv({ model: 'faux/m-unknown' })
    const u = unknown.tracker.summaryOf(1).contextUsage!
    assert.ok(u.tokens !== null && u.tokens > 0 && u.contextWindow === undefined)
  })

  it('compactionFailure emits redacted error notification once per taskId', async () => {
    const failure = { taskId: 5, trigger: 'manual', error: 'sk-abc gateway 500' }
    const env = trackerEnv({ initialLive: { compactionFailure: failure }, redactError: (t) => t.replace('sk-abc', '***') })
    await env.tracker.observe(1)
    assert.equal(env.events.notifications.length, 1)
    const first = env.events.notifications[0]!
    assert.deepEqual({ level: first.level, title: first.title, conversationId: first.conversationId }, { level: 'error', title: 'Context compaction failed', conversationId: 1 })
    assert.match(first.body ?? '', /\*\*\* gateway 500/)
    assert.ok(!(first.body ?? '').includes('sk-abc'))

    env.harness.advance(viewOf({ live: { compactionFailure: failure } }))
    env.harness.advance(viewOf({ live: { compactionFailure: failure, run: { taskId: 3, inputs: [] } } }))
    assert.equal(env.events.notifications.length, 1)

    const f2 = { taskId: 6, trigger: 'threshold', error: 'again' }
    env.harness.advance(viewOf({ live: { compactionFailure: f2 } }))
    assert.equal(env.events.notifications.length, 2)
    assert.match(env.events.notifications[1]!.body ?? '', /threshold/)

    env.harness.advance(viewOf({ live: {} }))
    env.harness.advance(viewOf({ live: { compactionFailure: f2 } }))
    assert.equal(env.events.notifications.length, 2)
  })
})

describe('context usage refresh: models.changed & mid-run updates', () => {
  it('onModelsChanged handles unknown->known, provider filtering, dedupe, known->removed, and post-stopObserving cache', async () => {
    let models = singleWindowCatalog(0, false, true)
    const env = await observedEnv({ model: 'faux/m-1', models: () => models })
    assert.equal(env.tracker.summaryOf(1).contextUsage?.contextWindow, undefined)
    const seqBefore = env.store.convs.get(1)!.stateChangeSeq

    const calls = env.harness.contextCalls
    env.tracker.onModelsChanged(['other'])
    assert.equal(env.harness.contextCalls, calls)

    models = singleWindowCatalog(400_000, true, true)
    env.tracker.onModelsChanged(['faux'])
    await env.tracker.ensureContextUsage(1)
    assert.equal(env.tracker.summaryOf(1).contextUsage?.contextWindow, 400_000)
    assert.equal(env.events.summaries.length, 1)
    assert.equal(env.store.convs.get(1)!.stateChangeSeq, seqBefore)

    env.tracker.onModelsChanged([])
    env.tracker.onModelsChanged([])
    await env.tracker.ensureContextUsage(1)
    assert.equal(env.events.summaries.length, 1)

    models = singleWindowCatalog(0, false, false)
    env.tracker.onModelsChanged([])
    await env.tracker.ensureContextUsage(1)
    assert.equal(env.tracker.summaryOf(1).contextUsage?.contextWindow, undefined)
    assert.equal(env.events.summaries.length, 2)

    env.tracker.stopObserving(1)
    models = singleWindowCatalog(300_000, true, true)
    env.tracker.onModelsChanged([])
    await env.tracker.ensureContextUsage(1)
    assert.equal(env.tracker.summaryOf(1).contextUsage?.contextWindow, 300_000)
  })

  it('second onModelsChanged during in-flight refresh marks dirty and finishes with latest window', async () => {
    let models = singleWindowCatalog(0, false, true)
    const env = await observedEnv({ model: 'faux/m-1', models: () => models })
    const gate = env.harness.pushDeferred()
    models = singleWindowCatalog(250_000, true, true)
    env.tracker.onModelsChanged([])
    const inFlight = env.harness.contextCalls
    models = singleWindowCatalog(999_000, true, true)
    env.tracker.onModelsChanged([])
    assert.equal(env.harness.contextCalls, inFlight)

    gate.resolve(usageView(100))
    await env.tracker.ensureContextUsage(1)
    assert.equal(env.tracker.summaryOf(1).contextUsage?.contextWindow, 999_000)
  })

  it('mid-run window changes and pi.assistant/compaction steps publish immediately without advancing stateChangeSeq', async () => {
    let models = singleWindowCatalog(0, false, true)
    const winEnv = trackerEnv({ model: 'faux/m-1', initialLive: { run: { taskId: 7, inputs: [] } }, models: () => models })
    await winEnv.tracker.observe(1)
    await flush()
    assert.equal(winEnv.events.summaries.length, 0)
    const winSeq = winEnv.store.convs.get(1)!.stateChangeSeq
    models = singleWindowCatalog(400_000, true, true)
    winEnv.tracker.onModelsChanged([])
    await winEnv.tracker.ensureContextUsage(1)
    assert.equal(winEnv.tracker.summaryOf(1).contextUsage?.contextWindow, 400_000)
    assert.equal(winEnv.events.summaries.length, 1)
    assert.equal(winEnv.store.convs.get(1)!.stateChangeSeq, winSeq)
    winEnv.tracker.onModelsChanged([])
    await winEnv.tracker.ensureContextUsage(1)
    assert.equal(winEnv.events.summaries.length, 1)

    const live = { run: { taskId: 11, inputs: [] } }
    const stepEnv = trackerEnv({ model: 'faux/m-known', initialEntries: entriesOf([[1, 'helmx.input']]), initialLive: live })
    stepEnv.harness.pushView(usageView(0))
    await stepEnv.tracker.observe(1)
    await stepEnv.tracker.ensureContextUsage(1)
    assert.equal(stepEnv.tracker.summaryOf(1).contextUsage?.tokens, 0)
    stepEnv.events.summaries.length = 0
    const stepSeq = stepEnv.store.convs.get(1)!.stateChangeSeq

    const compactView = { head: { id: 11, kind: 'pi.compaction' } as never, entries: [{ id: 11, kind: 'pi.compaction' } as never], contributions: [[]], messages: [] } as unknown as ContextView
    const phases: Array<[ContextView, Array<[number, string]>, number | null]> = [
      [usageView(4_000), [[1, 'helmx.input'], [10, 'pi.assistant']], tokensOf(4_000)],
      [compactView, [[10, 'pi.assistant'], [11, 'pi.compaction']], null],
      [usageView(12_000), [[10, 'pi.assistant'], [11, 'pi.compaction'], [12, 'pi.assistant']], tokensOf(12_000)],
    ]
    for (const [ctxView, pairs, expected] of phases) {
      stepEnv.harness.pushView(ctxView)
      stepEnv.harness.advance(viewOf({ entries: entriesOf(pairs), live }))
      await stepEnv.tracker.ensureContextUsage(1)
      assert.equal(stepEnv.tracker.summaryOf(1).contextUsage?.tokens, expected)
      assert.equal(stepEnv.events.summaries.filter((s) => s.contextUsage?.tokens === expected).length, 1)
      assert.equal(stepEnv.store.convs.get(1)!.stateChangeSeq, stepSeq)
    }
  })
})
