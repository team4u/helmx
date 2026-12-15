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
  fields: [{ name: 'x', label: 'X', type: 'text' as const }],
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
      onEvent: (type, payload) => { if (type === 'ask.upsert') void hookAns.answerAsk((payload as { id: string }).id, { x: 'sync answer' }) },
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
      if (status === 'answered') await service.answerAsk(id, { x: 'ok' })
      else await service.cancelAsk(id, status)
      const res = await settlesWithin(p, status)
      assert.equal(res.status, status)
      assert.deepEqual(res.answers, expected)
      assert.equal(typeof res.id, 'string')
    }

    // Validation failures
    await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, fields: [{ name: '', label: 'empty', type: 'text' }] }), 'validation_error')
    await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, conversationId: 424242 }), 'not_found')
    await assertRejectsCode(
      () => service.createAsk({ conversationId: 1, title: 'dup', fields: [{ name: 'dup', label: '1', type: 'text' }, { name: 'dup', label: '2', type: 'text' }] }),
      'validation_error',
    )

    // Invalid answer leaves ask pending
    const pa = service.createAsk(BASE_SPEC)
    void pa.catch(() => {})
    await sleep(15)
    const pendingId = service.listAsks('pending')[0]!.id
    await assertRejectsCode(() => service.answerAsk(pendingId, { x: 'v', rogue: 'y' } as never), 'validation_error')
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
    await service.answerAsk(service.listAsks('pending')[0]!.id, { x: 'v' })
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
    await assertRejectsCode(() => service.answerAsk(ask.id, { x: 'real answer' }), 'store_flush_failed')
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
    await assertRejectsCode(() => service.answerAsk(askId, { x: 'v' }), 'store_closed')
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
    await assert.rejects(() => failing.answerAsk(evtAskId, { x: 'v' }), /event publish fault/)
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
    await service.answerAsk('dup-1', { x: 'original answer' })
    const r1 = await p1
    assert.deepEqual([r1.id, r1.status], ['dup-1', 'answered'])

    await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, id: 'dup-1' }), 'ask_id_conflict', 409)
    assert.equal(store.getAsk('dup-1')!.status, 'answered')
    assert.equal(JSON.parse(store.getAsk('dup-1')!.resultJson!).x, 'original answer')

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
    await assertRejectsCode(() => service.answerAsk(askA.id, { x: 'v' }, 9), 'ask_state_conflict', 409)
    assert.equal((await service.answerAsk(askA.id, { x: 'v' }, 10)).status, 'answered')
    assert.equal((await settlesWithin(pa, 'matching seq')).status, 'answered')

    const pb = service.createAsk({ ...BASE_SPEC, expectedStateSeq: 5, title: 'CAS omitted' })
    await sleep(15)
    assert.equal((await service.answerAsk(service.listAsks('pending')[0]!.id, { x: 'v' })).status, 'answered')
    assert.equal((await settlesWithin(pb, 'omitted seq')).status, 'answered')

    // 2. Live conversation stateChangeSeq atomics
    store.upsertConv(makeConvMeta(1, { stateChangeSeq: 5, model: '' }))
    await store.flushPublic()

    const p1 = service.createAsk({ ...BASE_SPEC, id: 'cas-match', expectedStateSeq: 5 })
    await sleep(15)
    assert.equal((await service.answerAsk('cas-match', { x: 'ok' }, 5)).status, 'answered')
    assert.equal((await settlesWithin(p1, 'cas-match')).status, 'answered')

    const p2 = service.createAsk({ ...BASE_SPEC, id: 'cas-stale', expectedStateSeq: 5 })
    await sleep(15)
    store.upsertConv(makeConvMeta(1, { stateChangeSeq: 6, model: '' }))
    await store.flushPublic()
    assert.equal((await service.answerAsk('cas-stale', { x: 'late' }, 5)).status, 'superseded')
    const s2 = await settlesWithin(p2, 'cas-stale')
    assert.deepEqual([s2.status, s2.answers], ['superseded', {}])
    assert.deepEqual([store.getAsk('cas-stale')!.status, store.getAsk('cas-stale')!.resultJson], ['superseded', undefined])

    // 3. Unwatermarked ask + client seq vs live seq (6): 5 -> 409 pending, 6 -> answered
    const p3 = service.createAsk({ ...BASE_SPEC, id: 'cas-client-only' })
    await sleep(15)
    await assertRejectsCode(() => service.answerAsk('cas-client-only', { x: 'old' }, 5), 'ask_state_conflict', 409)
    assert.equal(store.getAsk('cas-client-only')!.status, 'pending')
    assert.equal((await service.answerAsk('cas-client-only', { x: 'fresh' }, 6)).status, 'answered')
    assert.deepEqual((await settlesWithin(p3, 'cas-client-only')).answers, { x: 'fresh' })

    // 4. Concurrent answerAsk in same tick: exactly one wins, other gets ask_already_settled
    const p4 = service.createAsk({ ...BASE_SPEC, id: 'cas-race', expectedStateSeq: 6 })
    await sleep(15)
    const [first, second] = await Promise.allSettled([
      service.answerAsk('cas-race', { x: 'winner' }, 6),
      service.answerAsk('cas-race', { x: 'loser' }, 6),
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
    await assertRejectsCode(() => service.answerAsk('corrupt-1', { x: 'v' }), 'store_data_corrupted')

    const valid = { id: 'skew-1', conversationId: 1, title: 'skewed', status: 'answered', createdAt: 1, fields: [] }
    for (const specJson of [JSON.stringify(valid), JSON.stringify({ ...valid, status: 'pending', conversationId: 2 })]) {
      asksMap.set('skew-1', { id: 'skew-1', conversationId: 1, specJson, status: 'pending', createdAt: 1 })
      assert.throws(() => service.getAsk('skew-1'), (e: unknown) => e instanceof HelmxError && e.code === 'store_data_corrupted')
    }
    asksMap.delete('skew-1')
  })
})

describe('Ask field schemas, question kind, and A6 spec/answer redaction', () => {
  it('choice, model, thinkingLevelField, defaultValue, and hint persist and validate strictly', async (t) => {
    const { service } = await openService(t)
    const pChoice = service.createAsk({
      ...BASE_SPEC, id: 'ask-choice-valid',
      title: { en: 'Clarify', 'zh-CN': '澄清' }, hint: { en: 'Hint text', 'zh-CN': '提示文案' },
      fields: [
        {
          name: 'strategy', label: { en: 'Strategy', 'zh-CN': '策略' }, type: 'choice', required: true, defaultValue: 'fast',
          options: [
            { label: { en: 'Fast', 'zh-CN': '快速' }, description: { en: 'Low latency', 'zh-CN': '低延迟' }, value: 'fast' },
            { label: { en: 'Safe', 'zh-CN': '稳妥' }, value: 'safe' },
          ],
        },
        { name: 'executionModel', label: { en: 'Model', 'zh-CN': '模型' }, type: 'model', defaultValue: 'tier/strong', thinkingLevelField: 'executionThinkingLevel' },
      ],
    })
    await sleep(15)
    const stored = service.getAsk('ask-choice-valid')!
    assert.deepEqual(stored.hint, { en: 'Hint text', 'zh-CN': '提示文案' })
    assert.deepEqual([stored.fields[0]?.type, stored.fields[0]?.defaultValue], ['choice', 'fast'])
    assert.deepEqual(stored.fields[0]?.options?.[0]?.description, { en: 'Low latency', 'zh-CN': '低延迟' })
    assert.deepEqual([stored.fields[1]?.type, stored.fields[1]?.defaultValue, stored.fields[1]?.thinkingLevelField], ['model', 'tier/strong', 'executionThinkingLevel'])

    await assertRejectsCode(() => service.answerAsk('ask-choice-valid', { strategy: 'nonexistent', executionModel: 'tier/strong' }), 'validation_error')
    await assertRejectsCode(() => service.answerAsk('ask-choice-valid', { strategy: 'safe', executionModel: 'openai/gpt-5', executionThinkingLevel: 123 as never }), 'validation_error')
    await service.answerAsk('ask-choice-valid', { strategy: 'safe', executionModel: 'openai/gpt-5', executionThinkingLevel: 'high' })
    assert.deepEqual((await settlesWithin(pChoice, 'choice+model')).answers, { strategy: 'safe', executionModel: 'openai/gpt-5', executionThinkingLevel: 'high' })

    const invalidFieldSpecs = [
      [{ name: 'note', label: 'Note', type: 'text' as const, thinkingLevelField: 'noteThinking' }],
      [{ name: 'model', label: 'Model', type: 'model' as const, thinkingLevelField: '   ' }],
      [{ name: 'model', label: 'Model', type: 'model' as const, thinkingLevelField: 'notes' }, { name: 'notes', label: 'Notes', type: 'text' as const }],
      [{ name: 'm1', label: 'M1', type: 'model' as const, thinkingLevelField: 'lvl' }, { name: 'm2', label: 'M2', type: 'model' as const, thinkingLevelField: 'lvl' }],
      [{ name: 'strategy', label: 'Strategy', type: 'choice' as const, defaultValue: 'unknown', options: [{ label: 'Fast', value: 'fast' }] }],
      [{ name: 'ok', label: 'Confirm', type: 'confirm' as const, defaultValue: 'maybe' }],
    ]
    for (let i = 0; i < invalidFieldSpecs.length; i += 1) {
      await assertRejectsCode(() => service.createAsk({ ...BASE_SPEC, id: `bad-field-${i}`, fields: invalidFieldSpecs[i]! }), 'validation_error')
    }
  })

  it('question kind, multi-choice, allowCustom, redaction on ask.resolved, and supersedeOrphanedByOwner', async (t) => {
    const { service, events } = await openService(t, { redact: (text) => text.replaceAll('SECRET_VAL', '[REDACTED]') })

    await assertRejectsCode(() => service.createAsk({ conversationId: 1, kind: 'question', title: 'Bad multi', fields: [{ name: 'q', label: 'Q', type: 'text', multiple: true }] }), 'validation_error')
    await assertRejectsCode(() => service.createAsk({
      conversationId: 1, kind: 'question', title: 'Bad strict placeholder',
      fields: [{ name: 'q', label: 'Q', type: 'choice', allowCustom: false, placeholder: 'No custom', options: [{ value: 'a', label: 'A' }] }],
    }), 'validation_error')

    const pQ = service.createAsk({
      conversationId: 1, kind: 'question', ownerPluginId: 'core:ask_user', title: { en: 'Clarify', 'zh-CN': '澄清' },
      fields: [
        { name: 'targets', label: 'Targets', type: 'choice', multiple: true, allowCustom: true, required: true, defaultValue: ['web'], options: [{ value: 'web', label: 'Web', recommended: true }, { value: 'cli', label: 'CLI' }] },
        { name: 'envChoice', label: 'Env', type: 'choice', allowCustom: true, required: true, options: [{ value: 'prod', label: 'Prod' }, { value: 'stage', label: 'Staging' }] },
        { name: 'notes', label: 'Notes', type: 'text', multiline: true, placeholder: 'Details...' },
        { name: 'proceed', label: 'Proceed?', type: 'confirm', confirmLabel: 'Go ahead', rejectLabel: 'Skip step' },
      ],
    })
    await sleep(15)
    const created = service.listAsks('pending')[0]!
    assert.deepEqual([created.kind, created.fields[0]?.multiple, created.fields[0]?.defaultValue, created.fields[0]?.options?.[0]?.recommended], ['question', true, ['web'], true])

    for (const bad of [{ targets: 'web', envChoice: 'prod' }, { targets: [], envChoice: 'prod' }, { targets: ['web', 'web'], envChoice: 'prod' }]) {
      await assertRejectsCode(() => service.answerAsk(created.id, bad as never), 'validation_error')
    }

    // Strict choice rejects custom strings
    const pStrict = service.createAsk({
      conversationId: 1, kind: 'approval', title: 'Strict Approval',
      fields: [{ name: 'decision', label: 'Decision', type: 'choice', required: true, options: [{ value: 'ok', label: 'OK' }] }],
    })
    await sleep(15)
    const strictId = service.listAsks('pending').find((a) => a.title === 'Strict Approval')!.id
    await assertRejectsCode(() => service.answerAsk(strictId, { decision: 'custom-rogue' }), 'validation_error')
    await service.cancelAsk(strictId)
    await pStrict

    await service.answerAsk(created.id, { targets: ['web', 'custom-SECRET_VAL'], envChoice: 'my-custom-env-SECRET_VAL', notes: 'line1\nSECRET_VAL', proceed: 'true' })
    const expectedAnswers = { targets: ['web', 'custom-[REDACTED]'], envChoice: 'my-custom-env-[REDACTED]', notes: 'line1\n[REDACTED]', proceed: 'true' }
    const result = await settlesWithin(pQ, 'question answer')
    assert.equal(result.status, 'answered')
    assert.deepEqual(result.answers, expectedAnswers)
    const resolvedEvt = events.find((e) => e.type === 'ask.resolved' && (e.payload as { askId?: string }).askId === created.id)
    assert.deepEqual((resolvedEvt?.payload as { answers?: unknown })?.answers, expectedAnswers)

    // supersedeOrphanedByOwner settles only matching owner
    const pOwn = service.createAsk({ conversationId: 1, ownerPluginId: 'core:ask_user', title: 'Orphaned', fields: [{ name: 'x', label: 'X', type: 'text' }] })
    const pOther = service.createAsk({ conversationId: 1, ownerPluginId: 'builtin:plan', title: 'Other', fields: [{ name: 'x', label: 'X', type: 'text' }] })
    await sleep(15)
    assert.equal(await service.supersedeOrphanedByOwner('core:ask_user'), 1)
    assert.equal((await settlesWithin(pOwn, 'orphan superseded')).status, 'superseded')
    assert.equal(service.listAsks('pending').length, 1)
    assert.equal(service.listAsks('pending')[0]?.ownerPluginId, 'builtin:plan')
    await service.cancelAsk(service.listAsks('pending')[0]!.id)
    await pOther
  })

  it('A6: createAsk redacts all spec fields before spec_json/ask.upsert, rejects secret spec.id, and redacts validation errors', async (t) => {
    const stash = new SecretStash()
    const secrets = [
      'SEC_TITLE', 'SEC_DESC', 'SEC_HINT', 'SEC_OWNER', 'SEC_FIELD_1', 'SEC_FIELD_2',
      'SEC_LABEL', 'SEC_OPT_A', 'SEC_OPT_B', 'SEC_PH', 'SEC_CONFIRM', 'SEC_REJECT', 'SEC_THINK', 'SEC_BAD_ID',
    ]
    for (const s of secrets) stash.addRedaction(s)
    const { service, store, events } = await openService(t, { redact: (txt) => stash.redact(txt) })

    const errBadId = (await assertRejectsCode(
      () => service.createAsk({ id: 'ask-SEC_BAD_ID', conversationId: 1, title: 'Bad ID', fields: [{ name: 'ok', label: 'OK', type: 'confirm' }] }),
      'validation_error',
    )) as HelmxError
    assert.equal(errBadId.message.includes('SEC_BAD_ID'), false)

    const errCollide = (await assertRejectsCode(
      () => service.createAsk({ conversationId: 1, title: 'Collide', fields: [{ name: 'f-SEC_FIELD_1', label: 'F1', type: 'text' }, { name: 'f-SEC_FIELD_2', label: 'F2', type: 'text' }] }),
      'validation_error',
    )) as HelmxError
    assert.equal(errCollide.message.includes('SEC_FIELD_1') || errCollide.message.includes('SEC_FIELD_2'), false)

    const askP = service.createAsk({
      id: 'ask-redacted-full-1', conversationId: 1, ownerPluginId: 'plugin:SEC_OWNER',
      title: { en: 'Title SEC_TITLE', 'zh-CN': '标题 SEC_TITLE' }, description: { en: 'Desc SEC_DESC' }, hint: 'Hint SEC_HINT',
      fields: [
        {
          name: 'field_SEC_FIELD_1', label: { en: 'Pick SEC_LABEL' }, type: 'choice', multiple: true, allowCustom: true,
          placeholder: 'Type SEC_PH', defaultValue: ['opt_SEC_OPT_A'],
          options: [{ value: 'opt_SEC_OPT_A', label: { en: 'Opt SEC_LABEL' }, description: 'Opt desc SEC_DESC' }, { value: 'opt_SEC_OPT_B', label: 'Other' }],
        },
        { name: 'confirm_k', label: 'Proceed?', type: 'confirm', confirmLabel: 'Yes SEC_CONFIRM', rejectLabel: 'No SEC_REJECT' },
        { name: 'model_k', label: 'Model', type: 'model', thinkingLevelField: 'think_SEC_THINK' },
      ],
    })
    await sleep(20)

    const persisted = service.getAsk('ask-redacted-full-1')!
    const persistedJson = JSON.stringify(persisted)
    for (const s of secrets.filter((k) => k !== 'SEC_FIELD_2' && k !== 'SEC_BAD_ID')) {
      assert.equal(persistedJson.includes(s), false, `persisted AskSpec must not leak ${s}`)
    }
    const upsertJson = JSON.stringify(events.find((e) => e.type === 'ask.upsert')!.payload)
    assert.equal(upsertJson.includes('SEC_TITLE') || upsertJson.includes('SEC_OPT_A') || upsertJson.includes('SEC_THINK'), false)
    assert.equal(persisted.fields[0]!.name, 'field_[REDACTED]')
    assert.deepEqual(persisted.fields[0]!.defaultValue, ['opt_[REDACTED]'])

    const row = store.getAsk('ask-redacted-full-1')!
    assert.equal(row.specJson.includes('SEC_OPT_A') || row.specJson.includes('SEC_TITLE'), false)

    await assert.rejects(
      () => service.answerAsk('ask-redacted-full-1', { 'bad-SEC_TITLE': 'x' }),
      (e: unknown) => e instanceof HelmxError && !e.message.includes('SEC_TITLE'),
    )
    await service.cancelAsk('ask-redacted-full-1')
    await askP
  })
})
