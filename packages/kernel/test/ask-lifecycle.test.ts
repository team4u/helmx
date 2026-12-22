/**
 * AskService lifecycle contract tests: synchronous/async settlement, persistence error boundaries,
 * pre-allocated IDs, CAS `expectedStateSeq` atomicity, field/question validation, and secret redaction.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import { withTimeout } from '@helmx/test-kit'
import { AskService } from '../src/runtime/asks.js'
import { openHelmxDatabase } from '../src/runtime/sqlite.js'
import { HelmxStore } from '../src/runtime/store.js'
import { SecretStash } from '../src/services/index.js'
import { assertRejectsCode, sleep, type CleanupRegistrar } from './helpers.js'
import { makeConvMeta } from './helpers/conv-fixture.js'
import { createTempDir } from './helpers/runtime-fixture.js'

const BASE_SPEC = {
  conversationId: 1,
  title: 'approval',
  kind: 'approval' as const,
  inputSchema: { type: 'object', additionalProperties: false, properties: { x: { type: 'string', title: 'X' } } },
}

async function openService(
  t: CleanupRegistrar,
  options: {
    validateConversation?: (id: number) => boolean
    onEvent?: (type: string, payload: unknown) => void
    redact?: (text: string) => string
    onError?: (error: unknown) => void
  } = {},
) {
  const dir = await createTempDir(t, 'helmx-ask-lifecycle-')
  const database = await openHelmxDatabase(dir)
  const store = new HelmxStore(database, options.onError !== undefined ? { onError: options.onError } : {})
  await store.load()
  t.onTestFinished(async () => {
    await store.close().catch(() => {})
    await database.close().catch(() => {})
  })
  const events: Array<{ type: string; payload: unknown }> = []
  const pendingChanged: number[] = []
  const service = new AskService({
    store,
    onEvent: (type, payload) => {
      events.push({ type, payload })
      options.onEvent?.(type, payload)
    },
    onConvPendingChanged: (id) => pendingChanged.push(id),
    validateConversation: options.validateConversation,
    redact: options.redact,
  })
  return { service, store, database, events, pendingChanged }
}

const settlesWithin = <T>(p: Promise<T>, label: string, ms = 2_000): Promise<T> =>
  withTimeout(p, ms, `${label}: promise did not settle within ${ms}ms (hang regression)`)

function patchDbRun(store: HelmxStore, shouldFail: (sql: string, params: unknown[]) => boolean): void {
  const internals = store as unknown as { db: { run: (sql: string, ...params: unknown[]) => Promise<void> } }
  const original = internals.db.run.bind(internals.db)
  internals.db.run = (sql: string, ...params: unknown[]) =>
    shouldFail(sql, params) ? Promise.reject(new Error('injected SQL failure')) : original(sql, ...params)
}

describe('Ask lifecycle: synchronous & async settlement', () => {
  it('synchronous cancelAsk(superseded) and answerAsk inside ask.upsert settle without hanging', async (t) => {
    const { store } = await openService(t)
    let hookSup!: AskService
    hookSup = new AskService({
      store,
      onEvent: (type, payload) => { if (type === 'ask.upsert') void hookSup.cancelAsk((payload as { id: string }).id, 'superseded') },
      onConvPendingChanged: () => {},
    })
    const sup = await settlesWithin(hookSup.createAsk(BASE_SPEC), 'sync superseded')
    assert.deepEqual([sup.status, sup.answers, store.getAsk(sup.id)!.status], ['superseded', {}, 'superseded'])

    let hookAns!: AskService
    hookAns = new AskService({
      store,
      onEvent: (type, payload) => { if (type === 'ask.upsert') void hookAns.answerAsk((payload as { id: string }).id, { answers: { x: 'sync answer' } }) },
      onConvPendingChanged: () => {},
    })
    const ans = await settlesWithin(hookAns.createAsk(BASE_SPEC), 'sync answer')
    assert.deepEqual([ans.status, ans.answers], ['answered', { x: 'sync answer' }])
  })

  it('all three terminal outcomes resolve accurately; validation and sync putAsk failures reject without leaking waiters', async (t) => {
    const { service, store } = await openService(t, { validateConversation: (id) => id === 1 })

    const outcomes: Array<['answered' | 'cancelled' | 'superseded', Record<string, string>]> = [
      ['answered', { x: 'ok' }],
      ['cancelled', {}],
      ['superseded', {}],
    ]
    for (const [status, expected] of outcomes) {
      const p = service.createAsk({ ...BASE_SPEC, title: status })
      await sleep(15)
      const id = service.listAsks('pending')[0]!.id
      if (status === 'answered') await service.answerAsk(id, { answers: { x: 'ok' } })
      else await service.cancelAsk(id, status)
      const res = await settlesWithin(p, status)
      assert.equal(res.status, status)
      assert.deepEqual(res.answers, expected)
      assert.equal(typeof res.id, 'string')
    }

    // Validation failures
    await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, inputSchema: { type: 'array' } }), 'validation_error')
    await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, conversationId: 424242 }), 'not_found')
    await assertRejectsCode(
      () => service.createAsk({ ...BASE_SPEC, decisions: [{ value: 'dup', label: '1', validateAnswers: true }, { value: 'dup', label: '2', validateAnswers: false }] }),
      'validation_error',
    )

    // Invalid answer leaves ask pending
    const pa = service.createAsk(BASE_SPEC)
    void pa.catch(() => {})
    await sleep(15)
    const pendingId = service.listAsks('pending')[0]!.id
    await assertRejectsCode(() => service.answerAsk(pendingId, { answers: { x: 'v', rogue: 'y' } as never }), 'validation_error')
    assert.equal(store.getAsk(pendingId)!.status, 'pending')
    await service.cancelAsk(pendingId)
    await pa

    // Synchronous putAsk failure reclaims waiter cleanly
    const raw = store as unknown as { putAsk: (row: unknown) => void }
    const origPut = raw.putAsk.bind(store)
    raw.putAsk = () => { throw new HelmxError('store_flush_failed', 'simulated persist failure', 500) }
    await assertRejectsCode(() => service.createAsk(BASE_SPEC), 'store_flush_failed')
    raw.putAsk = origPut
    assert.equal(service.listAsks('pending').length, 0)
    const okP = service.createAsk(BASE_SPEC)
    await sleep(15)
    await service.answerAsk(service.listAsks('pending')[0]!.id, { answers: { x: 'v' } })
    assert.equal((await settlesWithin(okP, 'rebuild after reclaim')).status, 'answered')
  })
})

describe('Ask persistence & event publish failures: never return false success', () => {
  it('creation INSERT failure rejects createAsk, suppresses ask.upsert, and enters broken store state', async (t) => {
    const reported: unknown[] = []
    const { service, store, events } = await openService(t, { onError: (e) => reported.push(e) })
    patchDbRun(store, (sql) => sql.includes('INSERT INTO helmx_asks'))
    await assertRejectsCode(() => service.createAsk(BASE_SPEC), 'store_flush_failed')
    assert.equal(events.find((e) => e.type === 'ask.upsert'), undefined)
    await assert.rejects(
      () => service.createAsk(BASE_SPEC),
      (err: unknown) => err instanceof HelmxError && (err.code === 'store_flush_failed' || err.code === 'store_closed'),
    )
    assert.ok(reported.length >= 1)
  })

  it('settlement UPDATE failure rejects answerAsk & createAsk waiter without ask.resolved; cancelByConversation rejects batch', async (t) => {
    const reported: unknown[] = []
    const { service, store, events } = await openService(t, { onError: (e) => reported.push(e) })
    patchDbRun(store, (sql, params) => sql.includes('helmx_asks') && typeof params[8] === 'number')

    const askP = service.createAsk(BASE_SPEC)
    await sleep(15)
    const ask = service.listAsks('pending')[0]!
    await assertRejectsCode(() => service.answerAsk(ask.id, { answers: { x: 'real answer' } }), 'store_flush_failed')
    await assertRejectsCode(() => settlesWithin(askP, 'settlement failure'), 'store_flush_failed')
    assert.equal(events.find((e) => e.type === 'ask.resolved'), undefined)
    assert.ok(reported.length >= 1)

    const { service: s2, store: st2 } = await openService(t)
    const p1 = s2.createAsk(BASE_SPEC)
    await sleep(15)
    const p2 = s2.createAsk({ ...BASE_SPEC, title: 'second' })
    await sleep(15)
    patchDbRun(st2, (sql, params) => sql.includes('helmx_asks') && typeof params[8] === 'number')
    await assertRejectsCode(() => s2.cancelByConversation(1), 'store_flush_failed')
    const outcomes = await Promise.allSettled([p1, p2])
    assert.ok(outcomes.some((o) => o.status === 'rejected'))
    patchDbRun(st2, () => false)
  })

  it('terminal sync putAsk throw and ask.resolved publish throw both reject caller and createAsk waiter without hanging', async (t) => {
    const { service, store } = await openService(t)
    const raw = store as unknown as { putAsk: (row: unknown) => void }
    const origPut = raw.putAsk.bind(store)

    const pAns = service.createAsk(BASE_SPEC)
    await sleep(15)
    const askId = service.listAsks('pending')[0]!.id
    raw.putAsk = () => { throw new HelmxError('store_closed', 'sync write failure', 409) }
    await assertRejectsCode(() => service.answerAsk(askId, { answers: { x: 'v' } }), 'store_closed')
    await assertRejectsCode(() => settlesWithin(pAns, 'answer sync put fail'), 'store_closed')
    raw.putAsk = origPut

    const pCan = service.createAsk({ ...BASE_SPEC, id: 'cancel-put-fail', title: 'cancel' })
    await sleep(15)
    raw.putAsk = () => { throw new HelmxError('store_closed', 'sync write failure', 409) }
    await assertRejectsCode(() => service.cancelAsk('cancel-put-fail'), 'store_closed')
    await assertRejectsCode(() => settlesWithin(pCan, 'cancel sync put fail'), 'store_closed')
    raw.putAsk = origPut

    const { service: failing } = await openService(t, {
      onEvent: (type) => { if (type === 'ask.resolved') throw new Error('event publish fault') },
    })
    const pEvt = failing.createAsk(BASE_SPEC)
    await sleep(15)
    const evtAskId = failing.listAsks('pending')[0]!.id
    await assert.rejects(() => failing.answerAsk(evtAskId, { answers: { x: 'v' } }), /event publish fault/)
    await assert.rejects(() => settlesWithin(pEvt, 'event publish failed'), /event publish fault/)
  })
})

describe('Ask pre-allocated ID, CAS expectedStateSeq & corruption handling', () => {
  it('preserves spec.id, rejects duplicate (answered/pending/cancelled) with 409 ask_id_conflict, rejects invalid formats', async (t) => {
    const { service, store } = await openService(t)
    for (const bad of ['', '   ', 123 as never]) {
      await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, id: bad }), 'validation_error')
    }
    assert.equal(service.listAsks().length, 0)

    const p1 = service.createAsk({ ...BASE_SPEC, id: 'dup-1' })
    await sleep(15)
    assert.equal(service.listAsks('pending')[0]!.id, 'dup-1')
    await service.answerAsk('dup-1', { answers: { x: 'original answer' } })
    const r1 = await p1
    assert.deepEqual([r1.id, r1.status], ['dup-1', 'answered'])

    await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, id: 'dup-1' }), 'ask_id_conflict', 409)
    assert.equal(store.getAsk('dup-1')!.status, 'answered')
    assert.equal(JSON.parse(store.getAsk('dup-1')!.resultJson!).answers.x, 'original answer')

    const p2 = service.createAsk({ ...BASE_SPEC, id: 'dup-2' })
    void p2.catch(() => {})
    await sleep(15)
    await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, id: 'dup-2' }), 'ask_id_conflict', 409)
    await service.cancelAsk('dup-2')
    await p2
    await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, id: 'dup-2' }), 'ask_id_conflict', 409)
  })

  it('CAS expectedStateSeq: stale client seq 409, live seq advance supersedes, unwatermarked guard, concurrent race settles once', async (t) => {
    const { service, store } = await openService(t)

    // 1. Static expectedStateSeq without conv row: stale 9 -> 409, matching 10 / omitted -> answered
    const pa = service.createAsk({ ...BASE_SPEC, expectedStateSeq: 10, title: 'CAS' })
    void pa.catch(() => {})
    await sleep(15)
    const askA = service.listAsks('pending')[0]!
    await assertRejectsCode(() => service.answerAsk(askA.id, { answers: { x: 'v' }, expectedStateSeq: 9 }), 'ask_state_conflict', 409)
    assert.equal((await service.answerAsk(askA.id, { answers: { x: 'v' }, expectedStateSeq: 10 })).status, 'answered')
    assert.equal((await settlesWithin(pa, 'matching seq')).status, 'answered')

    const pb = service.createAsk({ ...BASE_SPEC, expectedStateSeq: 5, title: 'CAS omitted' })
    await sleep(15)
    assert.equal((await service.answerAsk(service.listAsks('pending')[0]!.id, { answers: { x: 'v' } })).status, 'answered')
    assert.equal((await settlesWithin(pb, 'omitted seq')).status, 'answered')

    // 2. Live conversation stateChangeSeq atomics
    store.upsertConv(makeConvMeta(1, { stateChangeSeq: 5, model: '' }))
    await store.flushPublic()

    const p1 = service.createAsk({ ...BASE_SPEC, id: 'cas-match', expectedStateSeq: 5 })
    await sleep(15)
    assert.equal((await service.answerAsk('cas-match', { answers: { x: 'ok' }, expectedStateSeq: 5 })).status, 'answered')
    assert.equal((await settlesWithin(p1, 'cas-match')).status, 'answered')

    const p2 = service.createAsk({ ...BASE_SPEC, id: 'cas-stale', expectedStateSeq: 5 })
    await sleep(15)
    store.upsertConv(makeConvMeta(1, { stateChangeSeq: 6, model: '' }))
    await store.flushPublic()
    assert.equal((await service.answerAsk('cas-stale', { answers: { x: 'late' }, expectedStateSeq: 5 })).status, 'superseded')
    const s2 = await settlesWithin(p2, 'cas-stale')
    assert.deepEqual([s2.status, s2.answers], ['superseded', {}])
    assert.deepEqual([store.getAsk('cas-stale')!.status, store.getAsk('cas-stale')!.resultJson], ['superseded', undefined])

    // 3. Unwatermarked ask + client seq vs live seq (6): 5 -> 409 pending, 6 -> answered
    const p3 = service.createAsk({ ...BASE_SPEC, id: 'cas-client-only' })
    await sleep(15)
    await assertRejectsCode(() => service.answerAsk('cas-client-only', { answers: { x: 'old' }, expectedStateSeq: 5 }), 'ask_state_conflict', 409)
    assert.equal(store.getAsk('cas-client-only')!.status, 'pending')
    assert.equal((await service.answerAsk('cas-client-only', { answers: { x: 'fresh' }, expectedStateSeq: 6 })).status, 'answered')
    assert.deepEqual((await settlesWithin(p3, 'cas-client-only')).answers, { x: 'fresh' })

    // 4. Concurrent answerAsk in same tick: exactly one wins, other gets ask_already_settled
    const p4 = service.createAsk({ ...BASE_SPEC, id: 'cas-race', expectedStateSeq: 6 })
    await sleep(15)
    const [first, second] = await Promise.allSettled([
      service.answerAsk('cas-race', { answers: { x: 'winner' }, expectedStateSeq: 6 }),
      service.answerAsk('cas-race', { answers: { x: 'loser' }, expectedStateSeq: 6 }),
    ])
    assert.equal(first.status, 'fulfilled')
    assert.equal(second.status, 'rejected')
    assert.ok(second.reason instanceof HelmxError && second.reason.code === 'ask_already_settled')
    assert.deepEqual((await settlesWithin(p4, 'cas-race')).answers, { x: 'winner' })
  })

  it('corrupted AskRow specJson or status/conversationId skew throws store_data_corrupted', async (t) => {
    const { service, store } = await openService(t)
    const asksMap = (store as unknown as { askRepo: { asks: Map<string, { id: string; conversationId: number; specJson: string; status: string; createdAt: number }> } }).askRepo.asks

    asksMap.set('corrupt-1', { id: 'corrupt-1', conversationId: 1, specJson: '{"not":"an-ask-spec"}', status: 'pending', createdAt: 1 })
    assert.throws(() => service.getAsk('corrupt-1'), (e: unknown) => e instanceof HelmxError && e.code === 'store_data_corrupted')
    await assertRejectsCode(() => service.answerAsk('corrupt-1', { answers: { x: 'v' } }), 'store_data_corrupted')

    const valid = { id: 'skew-1', conversationId: 1, title: 'skewed', kind: 'approval', status: 'answered', createdAt: 1, inputSchema: { type: 'object' }, initialValues: {} }
    for (const specJson of [JSON.stringify(valid), JSON.stringify({ ...valid, status: 'pending', conversationId: 2 })]) {
      asksMap.set('skew-1', { id: 'skew-1', conversationId: 1, specJson, status: 'pending', createdAt: 1 })
      assert.throws(() => service.getAsk('skew-1'), (e: unknown) => e instanceof HelmxError && e.code === 'store_data_corrupted')
    }
    asksMap.delete('skew-1')
  })
})

describe('AskDoc schema and decision boundaries', () => {
  it('completes nested defaults for a partial seed and returns the same typed answers to storage, SSE and the waiter', async (t) => {
    const { service, store, events } = await openService(t)
    const done = service.createAsk({
      ...BASE_SPEC, id: 'typed',
      inputSchema: {
        type: 'object', additionalProperties: false,
        'x-helmx': { title: { en: 'Settings', 'zh-CN': '设置' } },
        required: ['job', 'targets'],
        properties: {
          job: { type: 'object', additionalProperties: false, required: ['count'], properties: { count: { type: 'integer', minimum: 1 }, enabled: { type: 'boolean', default: false } } },
          targets: { type: 'array', items: { type: 'object', properties: { region: { type: 'string', default: 'west' } } } },
          comment: { type: ['string', 'null'], default: null },
        },
      },
      initialValues: { job: {}, targets: [{}] },
      decisions: [{ value: 'run', label: { en: 'Run', 'zh-CN': '运行' }, validateAnswers: true }],
    })
    assert.deepEqual(service.getAsk('typed')?.initialValues, { job: { enabled: false }, targets: [{ region: 'west' }], comment: null })
    await assert.rejects(() => service.answerAsk('typed', { decision: 'run', answers: { job: {}, targets: [] } }),
      (error: unknown) => error instanceof HelmxError && error.code === 'validation_error' && ((error.details as { errors: Array<{ instancePath: string }> }).errors).some((issue) => issue.instancePath === '/job/count'))
    await assertRejectsCode(() => service.answerAsk('typed', { decision: 'unknown', answers: { job: { count: 2 }, targets: [] } }), 'validation_error')
    const answers = { job: { count: 2, enabled: false }, targets: [{ region: 'west' }], comment: null }
    await service.answerAsk('typed', { decision: 'run', answers: { job: { count: 2 }, targets: [{}] } })
    assert.deepEqual(await done, { id: 'typed', status: 'answered', decision: 'run', answers })
    assert.deepEqual(JSON.parse(store.getAsk('typed')!.resultJson!), { decision: 'run', answers })
    assert.deepEqual(events.find((event) => event.type === 'ask.resolved')?.payload, { askId: 'typed', status: 'answered', decision: 'run', answers })
  })

  it('allows explicit refusal and cancellation with unmet required parameters and supersedes orphaned requests', async (t) => {
    const { service } = await openService(t)
    const approval = {
      ...BASE_SPEC, ownerPluginId: 'ext:example',
      inputSchema: { ...BASE_SPEC.inputSchema, required: ['x'] },
      decisions: [{ value: 'reject', label: 'Reject', validateAnswers: false }, { value: 'accept', label: 'Accept', validateAnswers: true }],
    }
    const rejected = service.createAsk({ ...approval, id: 'reject' })
    await assertRejectsCode(() => service.answerAsk('reject', { answers: {} }), 'validation_error')
    await assertRejectsCode(() => service.answerAsk('reject', { answers: {}, decision: 'accept' }), 'validation_error')
    await service.answerAsk('reject', { decision: 'reject', answers: {} })
    assert.deepEqual(await rejected, { id: 'reject', status: 'answered', decision: 'reject', answers: {} })
    const cancelled = service.createAsk({ ...approval, id: 'cancel' })
    await service.cancelAsk('cancel')
    assert.deepEqual(await cancelled, { id: 'cancel', status: 'cancelled', answers: {} })
    const orphan = service.createAsk({ ...approval, cancelOnRestart: true, id: 'orphan' })
    const other = service.createAsk({ ...approval, ownerPluginId: 'ext:other', id: 'other' })
    await service.reconcileAfterRestart()
    assert.deepEqual(await orphan, { id: 'orphan', status: 'superseded', answers: {} })
    assert.equal(service.getAsk('other')?.status, 'pending')
    await service.cancelAsk('other')
    await other
  })

  it('rejects unsafe schema, seed and answers before publishing executable values', async (t) => {
    const stash = new SecretStash()
    stash.addRedaction('SECRET_VALUE')
    const { service, store, events } = await openService(t, { redact: (text) => stash.redact(text) })
    const deep: Record<string, unknown> = {}
    let tail = deep
    for (let index = 0; index < 40; index++) { const next = {}; tail['nested'] = next; tail = next }
    const cyclic: Record<string, unknown> = {}; cyclic['self'] = cyclic
    const invalidFields = [
      { type: 'bogus' }, { type: 'string', pattern: '[' }, { type: 'string', enum: [] },
      { type: 'number', default: '5' }, { type: 'object', properties: { nested: { type: 'string', writeOnly: true } } },
      { type: 'string', 'x-helmx': { secret: true } }, { type: 'string', format: 'password' },
      { type: 'string', 'x-helmx': { widget: 'bogus' } }, { $ref: '#/$defs/missing' },
      { type: 'string', default: 'SECRET_VALUE' }, { type: 'string', default: '******' }, deep, cyclic,
    ]
    for (const field of invalidFields) await assertRejectsCode(() => service.createAsk({
      ...BASE_SPEC, inputSchema: { type: 'object', properties: { x: field } },
    }), 'validation_error')
    for (const seed of [{ x: 'SECRET_VALUE' }, { x: '[REDACTED]' }, { x: '******' }, { x: 'x'.repeat(270_000) }]) {
      await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, initialValues: seed }), 'validation_error')
    }
    await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, id: 'SECRET_VALUE' }), 'validation_error')
    assert.deepEqual(events, [])
    const done = service.createAsk({ ...BASE_SPEC, title: 'Display SECRET_VALUE', id: 'safe' })
    for (const bad of [{ x: { deep } }, { x: new Array(9000).fill(null) }, { x: Infinity }, { x: 'SECRET_VALUE' }, { x: '[REDACTED]' }, { x: '******' }, JSON.parse('{"x":{"__proto__":true}}')]) {
      await assertRejectsCode(() => service.answerAsk('safe', { answers: bad }), 'validation_error')
    }
    assert.equal(service.getAsk('safe')?.status, 'pending')
    assert.equal(service.getAsk('safe')?.title, 'Display [REDACTED]')
    assert.ok(!store.getAsk('safe')?.specJson.includes('SECRET_VALUE'))
    await service.answerAsk('safe', { answers: { x: 'safe' } })
    assert.deepEqual((await done).answers, { x: 'safe' })
  })
})
