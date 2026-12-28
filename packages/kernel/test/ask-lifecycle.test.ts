/**
 * AskService lifecycle contract tests: synchronous/async settlement, persistence error boundaries,
 * pre-allocated IDs, CAS `expectedStateSeq` atomicity, field/question validation, and secret redaction.
 */
import { isHelmxError, rejectsCode } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { HelmxError, type AskAnswers } from '@helmx/protocol'
import { withTimeout } from '@helmx/test-kit'
import { AskService } from '../src/runtime/asks.js'
import { SecretStash } from '../src/services/index.js'
import { assertRejectsCode, deferred, waitFor, type CleanupRegistrar } from './helpers.js'
import { makeConvMeta } from './helpers/conv-fixture.js'
import { failSqlRuns, openTestStore } from './helpers/store-fixture.js'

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
    contentProtection?: ConstructorParameters<typeof AskService>[0]['contentProtection']
    onError?: (error: unknown) => void
  } = {},
) {
  const { store, database } = await openTestStore(t, 'helmx-ask-lifecycle-', { onError: options.onError })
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
    contentProtection: options.contentProtection,
  })
  // Wait for the post-flush event before injecting a settlement failure or changing the watermark.
  async function pending(spec: Parameters<AskService['createAsk']>[0] = BASE_SPEC) {
    const start = events.length
    const result = service.createAsk(spec)
    const published = () => events.slice(start).find((event) => event.type === 'ask.upsert')
    await Promise.race([waitFor(() => !!published()), result])
    const { id } = published()!.payload as { id: string }
    assert.ok(service.listAsks('pending').some((ask) => ask.id === id))
    return { id, result }
  }
  return { service, store, database, events, pendingChanged, pending }
}

const settlesWithin = <T>(p: Promise<T>, label: string, ms = 2_000): Promise<T> =>
  withTimeout(p, ms, `${label}: promise did not settle within ${ms}ms (hang regression)`)

describe('Ask lifecycle: synchronous & async settlement', () => {
  it.for([
    { status: 'superseded', answers: {} },
    { status: 'answered', answers: { x: 'sync answer' } },
  ] as const)('synchronous $status inside ask.upsert settles without hanging', async ({ status, answers }, t) => {
    const { service, store } = await openService(t, {
      onEvent(type, payload) {
        if (type !== 'ask.upsert') return
        const { id } = payload as { id: string }
        if (status === 'answered') void service.answerAsk(id, { answers })
        else void service.cancelAsk(id, status)
      },
    })
    const result = await settlesWithin(service.createAsk(BASE_SPEC), status)
    assert.deepEqual(result, { id: result.id, status, answers })
    assert.equal(store.getAsk(result.id)?.status, status)
  })

  it.for(['answered', 'cancelled', 'superseded'] as const)('resolves %s with its terminal answers', async (status, t) => {
    const { service, pending } = await openService(t, { validateConversation: (id) => id === 1 })
    const { id, result } = await pending({ ...BASE_SPEC, title: status })
    if (status === 'answered') await service.answerAsk(id, { answers: { x: 'ok' } })
    else await service.cancelAsk(id, status)
    assert.equal(typeof id, 'string')
    assert.deepEqual(await settlesWithin(result, status), { id, status, answers: status === 'answered' ? { x: 'ok' } : {} })
  })

  it('validation and sync putAsk failures reject without leaking waiters', async (t) => {
    const { service, pending, store } = await openService(t, { validateConversation: (id) => id === 1 })
    // Validation failures
    await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, inputSchema: { type: 'array' } }), 'validation_error')
    await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, conversationId: 424242 }), 'not_found')
    await assertRejectsCode(
      () => service.createAsk({ ...BASE_SPEC, decisions: [{ value: 'dup', label: '1', validateAnswers: true }, { value: 'dup', label: '2', validateAnswers: false }] }),
      'validation_error',
    )

    // Invalid answer leaves ask pending
    const { id: pendingId, result: pa } = await pending()
    await assertRejectsCode(() => service.answerAsk(pendingId, { answers: { x: 'v', rogue: 'y' } as never }), 'validation_error')
    assert.equal(store.getAsk(pendingId)!.status, 'pending')
    await service.cancelAsk(pendingId)
    const cancelled = await pa
    assert.deepEqual([cancelled.status, cancelled.answers], ['cancelled', {}])

    // Synchronous putAsk failure reclaims waiter cleanly
    const origPut = store.putAsk
    store.putAsk = () => { throw new HelmxError('store_flush_failed', 'simulated persist failure', 500) }
    await assertRejectsCode(() => service.createAsk(BASE_SPEC), 'store_flush_failed')
    store.putAsk = origPut
    assert.equal(service.listAsks('pending').length, 0)
    const { result: okP } = await pending()
    await service.answerAsk(service.listAsks('pending')[0]!.id, { answers: { x: 'v' } })
    assert.equal((await settlesWithin(okP, 'rebuild after reclaim')).status, 'answered')
  })
})

it('serializes new requests behind model input admission and drops cancelled creation', async (t) => {
  const { service } = await openService(t)
  const entered = deferred<void>()
  const release = deferred<void>()
  t.onTestFinished(() => release.resolve())
  const admission = service.withInputAdmission(1, async () => {
    entered.resolve()
    await release.promise
  })
  await entered.promise
  const cancelled = new AbortController()
  const aborted = assert.rejects(service.createAsk({ ...BASE_SPEC, id: 'aborted' }, cancelled.signal), { name: 'AbortError' })
  const queued = service.createAsk({ ...BASE_SPEC, id: 'queued' })
  try {
    await service.withInputAdmission(2, async () => {})
    assert.equal(service.pendingCount(1), 0)
    cancelled.abort()
  } finally { release.resolve() }
  await admission
  await aborted
  await waitFor(() => service.getAsk('queued')?.status === 'pending')
  assert.equal(service.getAsk('aborted'), undefined)
  await service.cancelAsk('queued')
  assert.equal((await queued).status, 'cancelled')
})

describe('Ask persistence & event publish failures: never return false success', () => {
  it('creation INSERT failure rejects createAsk, suppresses ask.upsert, and enters broken store state', async (t) => {
    const reported: unknown[] = []
    const { service, database, events } = await openService(t, { onError: (e) => reported.push(e) })
    failSqlRuns(database.db, (sql) => sql.includes('INSERT INTO helmx_asks'))
    await assertRejectsCode(() => service.createAsk(BASE_SPEC), 'store_flush_failed')
    assert.equal(events.find((e) => e.type === 'ask.upsert'), undefined)
    await assert.rejects(
      () => service.createAsk(BASE_SPEC),
      (err: unknown) => err instanceof HelmxError && (err.code === 'store_flush_failed' || err.code === 'store_closed'),
    )
    assert.ok(reported.length >= 1)
  })

  it('keeps queued conversation snapshots and sibling AskDoc watermarks consistent after a transaction rollback', async (t) => {
    const failures: unknown[] = []
    const { service, store, database, events } = await openService(t, { onError: (error) => failures.push(error) })
    const conv = makeConvMeta(1, { title: 'original', stateChangeSeq: 7 })
    store.upsertConv(conv)
    void service.createAsk({ ...BASE_SPEC, id: 'sibling', expectedStateSeq: 7 })
    await waitFor(() => events.some((event) => event.type === 'ask.upsert'))
    await database.db.exec(`CREATE TRIGGER fail_ask_watermark BEFORE UPDATE OF expected_state_seq ON helmx_asks
      BEGIN SELECT RAISE(ABORT, 'injected watermark failure'); END`)

    store.upsertConv({ ...conv, title: 'queued before' })
    store.advancePendingAskState(conv.id)
    store.upsertConv({ ...store.getConv(conv.id)!, title: 'queued after' })
    await assertRejectsCode(() => store.flushPublic(), 'store_flush_failed', 500)
    assert.equal(failures.length, 1)
    assert.deepEqual({ ...await database.db.get('SELECT title, state_change_seq FROM helmx_conversations WHERE id = 1') }, {
      title: 'queued before', state_change_seq: 7,
    })
    assert.deepEqual({ ...await database.db.get("SELECT expected_state_seq FROM helmx_asks WHERE id = 'sibling'") }, { expected_state_seq: 7 })
  })

  it('clears a committed pending row if upsert publication fails and surfaces a cleanup storage failure', async (t) => {
    const { service, store, database, pendingChanged } = await openService(t, {
      onEvent: (type) => { if (type === 'ask.upsert') throw new HelmxError('invalid_event', 'injected invalid event', 500) },
      onError: () => {},
    })
    await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, id: 'unpublished' }), 'invalid_event', 500)
    assert.deepEqual(pendingChanged, [1, 1])
    assert.equal(service.pendingCount(1), 0)
    assert.equal(await database.db.get("SELECT id FROM helmx_asks WHERE id = 'unpublished'"), undefined)
    await assertRejectsCode(() => service.answerAsk('unpublished', { answers: {} }), 'not_found', 404)

    failSqlRuns(database.db, (sql) => sql.startsWith('DELETE FROM helmx_asks'))
    await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, id: 'failed-cleanup' }), 'store_flush_failed', 500)
    assert.match(String(store.error), /injected SQL failure/)
  })

  it('settlement UPDATE failure rejects answerAsk & createAsk waiter without ask.resolved; cancelByConversation rejects batch', async (t) => {
    const reported: unknown[] = []
    const { service, pending, database, events } = await openService(t, { onError: (e) => reported.push(e) })
    failSqlRuns(database.db, (sql, params) => sql.includes('helmx_asks') && typeof params[8] === 'number')

    const { id: askId, result: askP } = await pending()
    await assertRejectsCode(() => service.answerAsk(askId, { answers: { x: 'real answer' } }), 'store_flush_failed')
    await assertRejectsCode(() => settlesWithin(askP, 'settlement failure'), 'store_flush_failed')
    assert.equal(events.find((e) => e.type === 'ask.resolved'), undefined)
    assert.ok(reported.length >= 1)

    const { service: s2, database: db2, pending: pending2 } = await openService(t)
    const { result: p1 } = await pending2()
    const { result: p2 } = await pending2({ ...BASE_SPEC, title: 'second' })
    const restore = failSqlRuns(db2.db, (sql, params) => sql.includes('helmx_asks') && typeof params[8] === 'number')
    await assertRejectsCode(() => s2.cancelByConversation(1), 'store_flush_failed')
    const outcomes = await Promise.allSettled([p1, p2])
    assert.ok(outcomes.some((o) => o.status === 'rejected'))
    restore()
  })

  it.for(['answer', 'cancel', 'publish'] as const)('%s fault rejects the caller and waiter without hanging', async (fault, t) => {
    const { service, pending, store } = await openService(t, {
      onEvent(type) { if (fault === 'publish' && type === 'ask.resolved') throw new Error('event publish fault') },
    })
    const { id, result } = await pending(fault === 'cancel' ? { ...BASE_SPEC, id: 'cancel-put-fail', title: 'cancel' } : BASE_SPEC)
    if (fault !== 'publish') store.putAsk = () => { throw new HelmxError('store_closed', 'sync write failure', 409) }
    const failure = fault === 'publish' ? /event publish fault/ : isHelmxError('store_closed', 409, 'sync write failure')
    const caller = fault === 'cancel' ? service.cancelAsk(id) : service.answerAsk(id, { answers: { x: 'v' } })
    await Promise.all([assert.rejects(caller, failure), assert.rejects(settlesWithin(result, fault), failure)])
  })
})

describe('Ask pre-allocated ID, CAS expectedStateSeq & corruption handling', () => {
  it('preserves spec.id, rejects duplicate (answered/pending/cancelled) with 409 ask_id_conflict, rejects invalid formats', async (t) => {
    const { service, pending, store } = await openService(t)
    for (const bad of ['', '   ', 123 as never]) {
      await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, id: bad }), 'validation_error')
    }
    assert.equal(service.listAsks().length, 0)

    const { result: p1 } = await pending({ ...BASE_SPEC, id: 'dup-1' })
    assert.equal(service.listAsks('pending')[0]!.id, 'dup-1')
    await service.answerAsk('dup-1', { answers: { x: 'original answer' } })
    const r1 = await p1
    assert.deepEqual([r1.id, r1.status], ['dup-1', 'answered'])

    await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, id: 'dup-1' }), 'ask_id_conflict', 409)
    assert.equal(store.getAsk('dup-1')!.status, 'answered')
    assert.equal(JSON.parse(store.getAsk('dup-1')!.resultJson!).answers.x, 'original answer')

    const { result: p2 } = await pending({ ...BASE_SPEC, id: 'dup-2' })
    await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, id: 'dup-2' }), 'ask_id_conflict', 409)
    await service.cancelAsk('dup-2')
    await p2
    await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, id: 'dup-2' }), 'ask_id_conflict', 409)
  })

  it.for([
    { title: 'CAS', declared: 10, stale: 9, client: 10, x: 'v' },
    { title: 'CAS omitted', declared: 5, x: 'v' },
    { title: 'cas-match', declared: 5, live: 5, client: 5, x: 'ok' },
    { title: 'cas-client-only', live: 6, stale: 5, client: 6, x: 'fresh' },
  ] satisfies { title: string; declared?: number; live?: number; stale?: number; client?: number; x: string }[])(
    '$title checks the client watermark before accepting one answer', async ({ title, declared, live, stale, client, x }, t) => {
      const { service, pending, store } = await openService(t)
      if (live !== undefined) {
        store.upsertConv(makeConvMeta(1, { stateChangeSeq: live, model: '' }))
        await store.flushPublic()
      }
      const { id, result } = await pending({ ...BASE_SPEC, title, id: live ? title : undefined, expectedStateSeq: declared })
      if (stale !== undefined) {
        const error = await rejectsCode(service.answerAsk(id, { answers: { x: live ? 'old' : x }, expectedStateSeq: stale }), 'ask_state_conflict', 409)
        assert.deepEqual(error.details, { askId: id, clientSeq: stale, ...(declared ? { storedSeq: declared } : { currentSeq: live }) })
        assert.equal(store.getAsk(id)?.status, 'pending')
      }
      const response = { answers: { x }, ...(client === undefined ? {} : { expectedStateSeq: client }) }
      assert.equal((await service.answerAsk(id, response)).status, 'answered')
      assert.deepEqual(await settlesWithin(result, title), { id, status: 'answered', answers: { x } })
    },
  )

  it('live seq advance supersedes before conflict and concurrent answers settle once', async (t) => {
    const { service, pending, store, events } = await openService(t)
    store.upsertConv(makeConvMeta(1, { stateChangeSeq: 5, model: '' }))
    await store.flushPublic()
    const { result } = await pending({ ...BASE_SPEC, id: 'cas-stale', expectedStateSeq: 5 })
    store.upsertConv(makeConvMeta(1, { stateChangeSeq: 6, model: '' }))
    await store.flushPublic()
    const conflict = await rejectsCode(service.answerAsk('cas-stale', { answers: { x: 'late' }, expectedStateSeq: 5 }), 'ask_state_conflict', 409)
    assert.deepEqual(conflict.details, { askId: 'cas-stale', storedSeq: 5, currentSeq: 6, status: 'superseded' })
    assert.deepEqual(events.at(-1), { type: 'ask.resolved', payload: { askId: 'cas-stale', status: 'superseded', answers: {} } })
    assert.deepEqual(await settlesWithin(result, 'cas-stale'), { id: 'cas-stale', status: 'superseded', answers: {} })
    assert.deepEqual([store.getAsk('cas-stale')!.status, store.getAsk('cas-stale')!.resultJson], ['superseded', undefined])

    const { result: p4 } = await pending({ ...BASE_SPEC, id: 'cas-race', expectedStateSeq: 6 })
    const [first, second] = await Promise.allSettled([
      service.answerAsk('cas-race', { answers: { x: 'winner' }, expectedStateSeq: 6 }),
      service.answerAsk('cas-race', { answers: { x: 'loser' }, expectedStateSeq: 6 }),
    ])
    assert.equal(first.status, 'fulfilled')
    assert.equal(second.status, 'rejected')
    assert.ok(second.reason instanceof HelmxError && second.reason.code === 'ask_already_settled')
    assert.deepEqual((await settlesWithin(p4, 'cas-race')).answers, { x: 'winner' })
    assert.equal(events.filter(e => e.type === 'ask.resolved').length, 2)
  })

  it('corrupted AskRow specJson or status/conversationId skew throws store_data_corrupted', async (t) => {
    const { service, store } = await openService(t)
    const asksMap = (store as unknown as { askRepo: { rows: Map<string, { id: string; conversationId: number; specJson: string; status: string; createdAt: number }> } }).askRepo.rows

    asksMap.set('corrupt-1', { id: 'corrupt-1', conversationId: 1, specJson: '{"not":"an-ask-spec"}', status: 'pending', createdAt: 1 })
    assert.throws(() => service.getAsk('corrupt-1'), isHelmxError('store_data_corrupted'))
    await assertRejectsCode(() => service.answerAsk('corrupt-1', { answers: { x: 'v' } }), 'store_data_corrupted')

    const valid = { id: 'skew-1', conversationId: 1, title: 'skewed', kind: 'approval', status: 'answered', createdAt: 1, inputSchema: { type: 'object' }, initialValues: {} }
    for (const specJson of [JSON.stringify(valid), JSON.stringify({ ...valid, status: 'pending', conversationId: 2 })]) {
      asksMap.set('skew-1', { id: 'skew-1', conversationId: 1, specJson, status: 'pending', createdAt: 1 })
      assert.throws(() => service.getAsk('skew-1'), isHelmxError('store_data_corrupted'))
    }
    asksMap.delete('skew-1')
  })
})

describe('AskDoc schema and decision boundaries', () => {
  it('keeps incompatible protected answers pending and persists only schema-valid masks', async (t) => {
    const sensitive = 'private-answer'
    const reference = '{{HX_TOKEN_test-reference}}'
    const lateMatch = 'classified-by-field'
    const lateRef = '{{HX_TOKEN_late-reference}}'
    let matched = false
    const protection = {
      capture(_id: number | undefined, text: string, field?: string) {
        if (field === 'token' && text === lateMatch) matched = true
        const masked = text.replaceAll(sensitive, reference)
        return matched ? masked.replaceAll(lateMatch, lateRef) : masked
      },
      request: () => { throw new Error('Unexpected model request') },
      authorize: async () => { throw new Error('Unexpected content authorization') },
    }
    const { service, store, database, events, pending } = await openService(t, { contentProtection: () => protection })
    const form = await pending({
      ...BASE_SPEC,
      inputSchema: { ...BASE_SPEC.inputSchema, properties: { x: { type: 'string', maxLength: sensitive.length } } },
    })
    await assert.rejects(service.answerAsk(form.id, { answers: { x: sensitive } }),
      isHelmxError('ask_answer_protected', 400, /replace sensitive content/i))
    assert.equal(service.getAsk(form.id)?.status, 'pending')
    assert.equal(store.getAsk(form.id)?.resultJson, undefined)
    assert.ok(!events.some(event => event.type === 'ask.resolved'))
    await service.answerAsk(form.id, { answers: { x: 'safe retry' } })
    assert.deepEqual((await form.result).answers, { x: 'safe retry' })

    const freeform = await pending({ ...BASE_SPEC, inputSchema: { type: 'object' } })
    await assert.rejects(service.answerAsk(freeform.id, { answers: { [sensitive]: undefined } } as never),
      isHelmxError('validation_error', 400, /^AskDoc answer is invalid\./))
    await assert.rejects(service.answerAsk(freeform.id, { answers: { [sensitive]: 'value' } }),
      isHelmxError('ask_answer_protected', 400))
    assert.equal(service.getAsk(freeform.id)?.status, 'pending')
    await service.answerAsk(freeform.id, { answers: { x: [sensitive, lateMatch], token: lateMatch } })
    const answers = { x: [reference, lateRef], token: lateRef }
    assert.deepEqual((await freeform.result).answers, answers)
    const saved = await database.db.get<{ result: string }>('SELECT result FROM helmx_asks WHERE id = ?', freeform.id)
    assert.deepEqual(JSON.parse(saved!.result), { answers })
    assert.deepEqual(events.filter(event => event.type === 'ask.resolved').at(-1)?.payload, { askId: freeform.id, status: 'answered', answers })
    assert.ok(!JSON.stringify(events).includes(sensitive))
    assert.ok(!JSON.stringify(events).includes(lateMatch))
    assert.throws(() => store.putAsk({ ...store.getAsk(form.id)!, resultJson: JSON.stringify({ answers: { x: reference } }) }),
      isHelmxError('store_data_corrupted', 500))
  })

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
    await waitFor(() => service.getAsk('typed')?.status === 'pending')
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

  it('fills defaults through local references in missing fields, object seeds and array items without losing supplied values', async (t) => {
    const { service } = await openService(t)
    const schema = {
      type: 'object',
      $defs: {
        name: { $ref: '#/properties/base' },
        item: { type: 'object', properties: { name: { $ref: '#/$defs/name' }, count: { type: 'integer', default: 2 } } },
      },
      properties: {
        base: { type: 'string', default: 'untitled' },
        inherited: { $ref: '#/$defs/name' },
        overridden: { $ref: '#/$defs/name', default: 'override' },
        item: { $ref: '#/$defs/item' },
        missing: { $ref: '#/$defs/item' },
        explicit: { $ref: '#/$defs/item', default: {} },
        items: { type: 'array', items: { $ref: '#/$defs/item' } },
      },
    }
    const seed: AskAnswers = { item: { count: 3, extra: true }, items: [{ name: 'kept' }, {}] }
    const done = service.createAsk({ ...BASE_SPEC, id: 'defaults-with-refs', inputSchema: schema, initialValues: seed })
    const expected = {
      base: 'untitled', inherited: 'untitled', overridden: 'override',
      item: { name: 'untitled', count: 3, extra: true }, explicit: { name: 'untitled', count: 2 },
      items: [{ name: 'kept', count: 2 }, { name: 'untitled', count: 2 }],
    }
    await waitFor(() => service.getAsk('defaults-with-refs')?.status === 'pending')
    assert.deepEqual(service.getAsk('defaults-with-refs')?.initialValues, expected)
    await service.answerAsk('defaults-with-refs', { answers: seed })
    assert.deepEqual((await done).answers, expected)
    assert.deepEqual(seed, { item: { count: 3, extra: true }, items: [{ name: 'kept' }, {}] })

    await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, inputSchema: {
      ...schema, properties: { ...schema.properties, overridden: { $ref: '#/$defs/name', default: 42 } },
    } }), 'validation_error', 400)
  })

  it('handles finite recursive values and rejects circular references or unbounded default expansion', async (t) => {
    const { service } = await openService(t)
    const node = { type: 'object', properties: { child: { $ref: '#/$defs/node' }, value: { type: 'integer', default: 1 } } }
    const inputSchema = { type: 'object', properties: { tree: { $ref: '#/$defs/node' } }, $defs: { node } }
    const seed = { tree: { child: { value: 7 } } }
    const done = service.createAsk({ ...BASE_SPEC, id: 'finite', inputSchema, initialValues: seed })
    await waitFor(() => service.getAsk('finite')?.status === 'pending')
    assert.deepEqual(service.getAsk('finite')?.initialValues, { tree: { value: 1, child: { value: 7 } } })
    await service.answerAsk('finite', { answers: seed })
    assert.deepEqual((await done).answers, { tree: { value: 1, child: { value: 7 } } })
    for (const invalid of [{ $ref: '#/$defs/node' }, { ...node, default: {} }]) {
      await assertRejectsCode(() => service.createAsk({
        ...BASE_SPEC, inputSchema: { ...inputSchema, $defs: { node: invalid } },
      }), 'validation_error', 400)
    }
    await assert.rejects(() => service.createAsk({ ...BASE_SPEC, inputSchema: {
      type: 'object',
      $defs: { batch: { type: 'array', default: new Array(1_000).fill(null) } },
      properties: Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`field${index}`, { $ref: '#/$defs/batch' }])),
    } }), /defaults exceed the size limit/)
    assert.deepEqual(service.listAsks('pending'), [])
  })

  it('allows explicit refusal and cancellation with unmet required parameters and supersedes orphaned requests', async (t) => {
    const { service } = await openService(t)
    const approval = {
      ...BASE_SPEC, ownerPluginId: 'ext:example',
      inputSchema: { ...BASE_SPEC.inputSchema, required: ['x'] },
      decisions: [{ value: 'reject', label: 'Reject', validateAnswers: false }, { value: 'accept', label: 'Accept', validateAnswers: true }],
    }
    const rejected = service.createAsk({ ...approval, id: 'reject' })
    await waitFor(() => service.getAsk('reject')?.status === 'pending')
    await assertRejectsCode(() => service.answerAsk('reject', { answers: {} }), 'validation_error')
    await assertRejectsCode(() => service.answerAsk('reject', { answers: {}, decision: 'accept' }), 'validation_error')
    await service.answerAsk('reject', { decision: 'reject', answers: {} })
    assert.deepEqual(await rejected, { id: 'reject', status: 'answered', decision: 'reject', answers: {} })
    const cancelled = service.createAsk({ ...approval, id: 'cancel' })
    await waitFor(() => service.getAsk('cancel')?.status === 'pending')
    await service.cancelAsk('cancel')
    assert.deepEqual(await cancelled, { id: 'cancel', status: 'cancelled', answers: {} })
    const orphan = service.createAsk({ ...approval, cancelOnRestart: true, id: 'orphan' })
    const other = service.createAsk({ ...approval, ownerPluginId: 'ext:other', id: 'other' })
    await waitFor(() => service.getAsk('other')?.status === 'pending')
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
      { type: 'string', default: 'SECRET_VALUE' }, { type: 'string', default: '******' },
      { const: { title: '[REDACTED]' } }, { enum: [{ description: 'SECRET_VALUE' }] },
      { type: 'object', properties: { '[REDACTED]': { type: 'string' } } }, deep, cyclic,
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

describe('Ask schema, restart and localized copy', () => {
  it('answer and createAsk boundary validation, missing conversation 404, orphan report, and LocalizedText', async (t) => {
    const { service, events } = await openService(t, { validateConversation: (id) => id === 1 })

    // 1. Answer validation matrix.
    void service.createAsk({
      conversationId: 1,
      title: 'form',
      kind: 'question', inputSchema: { type: 'object', additionalProperties: false, required: ['agree'], properties: {
        color: { type: 'string', enum: ['red', 'blue'] }, agree: { type: 'boolean' }, note: { type: 'string' },
      } },
    }).catch(() => {})
    await waitFor(() => service.listAsks('pending').length > 0)
    const form = service.listAsks('pending')[0]!
    for (const bad of [
      { agree: true, rogue: 'x' },
      { agree: 1 },
      { agree: true, color: 'green' },
      { agree: 'yes' },
      { color: 'red' },
    ]) {
      await rejectsCode(service.answerAsk(form.id, { answers: bad as never }), 'validation_error')
    }
    assert.equal((await service.answerAsk(form.id, { answers: { agree: true, color: 'red', note: '' } })).status, 'answered')

    // 2. createAsk boundary matrix.
    const question = { conversationId: 1, kind: 'question' as const, inputSchema: { type: 'object' } }
    const badCreates = [
      { ...question, title: '', inputSchema: { type: 'object' } },
      { ...question, title: {} }, { ...question, title: { fr: 'Oui' } }, { ...question, title: { en: '   ' } },
      { ...question, title: 'invalid root', inputSchema: { type: 'array' } },
      { ...question, title: 'invalid decision', decisions: [{ label: '', value: 'v', validateAnswers: true }] },
    ]
    for (const spec of badCreates) {
      await rejectsCode(service.createAsk(spec as never), 'validation_error')
    }
    await rejectsCode(service.createAsk({ ...question, conversationId: 424242, title: 'missing conv' }), 'not_found')

    // 3. Orphan notification after restart.
    void service.createAsk({ ...question, title: 'orphaned' }).catch(() => {})
    await waitFor(() => service.listAsks('pending').length > 0)
    await service.reconcileAfterRestart()
    const notice = events.find((e) => e.type === 'notification' && String((e.payload as { title?: string }).title).includes('Pending AskDoc remaining after restart'))
    assert.ok(notice)
    assert.ok(String((notice.payload as { body?: string }).body).includes('pending'))
    await service.cancelAsk(service.listAsks('pending')[0]!.id)

    // 4. LocalizedText bilingual round-trip.
    void service.createAsk({
      id: 'ask-i18n-1',
      conversationId: 1,
      title: { en: 'Plan Approval v1', 'zh-CN': '计划审批 v1' },
      description: { en: 'Review plan', 'zh-CN': '审阅方案' },
      kind: 'approval', inputSchema: { type: 'object', properties: { feedback: { type: 'string', 'x-helmx': { title: { en: 'Feedback', 'zh-CN': '意见' } } } } },
      decisions: [{ value: 'approve', label: { en: 'Approve', 'zh-CN': '批准' }, validateAnswers: true }, { value: 'revise', label: { en: 'Revise', 'zh-CN': '修订' }, validateAnswers: false }],
    }).catch(() => {})
    await waitFor(() => service.listAsks('pending').length > 0)
    const persisted = service.listAsks('pending')[0]!
    assert.deepEqual(persisted.title, { en: 'Plan Approval v1', 'zh-CN': '计划审批 v1' })
    assert.deepEqual(persisted.description, { en: 'Review plan', 'zh-CN': '审阅方案' })
    assert.deepEqual(persisted.decisions?.[0]?.label, { en: 'Approve', 'zh-CN': '批准' })
    const settled = await service.answerAsk('ask-i18n-1', { decision: 'approve', answers: { feedback: 'ok' } })
    assert.equal(settled.status, 'answered')
    assert.deepEqual(settled.title, { en: 'Plan Approval v1', 'zh-CN': '计划审批 v1' })
  })
})
