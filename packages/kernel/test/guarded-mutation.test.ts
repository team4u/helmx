/**
 * Deterministic race & contract tests for kernel guarded mutations, ownership persistence/inheritance,
 * HTTP process token parity & self-mutation/self-approval guards, and cascade delete deadlock immunity.
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'vitest'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { ARCHIVED_TAG, HelmxError } from '@helmx/protocol'
import { createHubHandler, type KernelHttpTarget } from '@helmx/hub-http'
import type { KernelRuntime } from '../src/runtime/index.js'
import { assertRejectsCode, deferred, useTempDir, waitFor, type CleanupRegistrar } from './helpers.js'
import { openRuntime, openTestRuntime } from './helpers/runtime-fixture.js'

type AsyncLookupFn = (id: never, ctx: unknown) => Promise<unknown>

function barrierLookup(t: CleanupRegistrar, kernel: KernelRuntime, slot: 'conversation' | 'submission', once = false) {
  const harness = (kernel as unknown as { harness: Record<'conversation' | 'submission', AsyncLookupFn> }).harness
  const real = harness[slot].bind(harness) as AsyncLookupFn
  const gate = deferred<void>()
  t.onTestFinished(() => { harness[slot] = real; gate.resolve() })
  let fired = false
  harness[slot] = ((id: never, ctx: unknown) => {
    if (once && fired) return real(id, ctx)
    fired = true
    return gate.promise.then(() => real(id, ctx))
  }) as AsyncLookupFn
  return { release: () => { harness[slot] = real; gate.resolve() } }
}

const flushToBarrier = () => new Promise<void>((r) => setImmediate(r))
const isErr = (code: string, status: number) => (e: unknown) => e instanceof HelmxError && e.code === code && e.status === status

test('mid-await ownership flip races reject 409 with zero side effects (abort, submit, reset, compact, update, delete) + control', async (t) => {
  // 1. Guarded abort race + control group plain abort
  {
    const k = await openTestRuntime(t)
    k.ownership.markOwnership(1, 'helmx')
    k.__faux.setResponses([fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 5 && echo done' })], { stopReason: 'toolUse' }), fauxAssistantMessage('unused')])
    void k.conversations.submitInput(1, 'q').catch(() => {})
    await waitFor(() => k.conversations.getConversation(1).status === 'working')

    const b1 = barrierLookup(t, k, 'conversation')
    const guarded = k.conversations.abortConversationGuarded(1, { expectedOwnership: 'helmx' })
    await flushToBarrier(); k.ownership.markOwnership(1, 'human'); b1.release()
    await assert.rejects(guarded, isErr('ownership_conflict', 409))
    assert.equal(k.conversations.getConversation(1).status, 'working')

    // Control: plain abortConversation still aborts across same barrier
    k.ownership.markOwnership(1, 'helmx')
    const b2 = barrierLookup(t, k, 'conversation')
    const plain = k.conversations.abortConversation(1)
    await flushToBarrier(); k.ownership.markOwnership(1, 'human'); b2.release()
    await plain; await k.conversations.waitForIdle(1).catch(() => {})
    assert.equal(k.conversations.getConversation(1).status, 'idle'); assert.equal(k.conversations.getConversation(1).completionSeq, 1)
  }

  // 2. Guarded submit, reset, compact, update, delete mid-await ownership flip -> 409 untouched
  const k = await openTestRuntime(t)
  // submit
  const cSub = await k.conversations.createConversation({}); k.ownership.markOwnership(cSub.id, 'helmx')
  k.__faux.setResponses([fauxAssistantMessage('never')])
  const bSub = barrierLookup(t, k, 'conversation')
  const pSub = k.conversations.submitInputGuarded(cSub.id, 'auto', { origin: 'agent' }, { expectedOwnership: 'helmx' })
  await flushToBarrier(); k.ownership.markOwnership(cSub.id, 'human'); bSub.release()
  await assert.rejects(pSub, isErr('ownership_conflict', 409))
  assert.equal(k.conversations.getConversation(cSub.id).title, '')
  assert.equal((await k.conversations.getConversationDetail(cSub.id)).entries.filter((e) => e.kind === 'helmx.input').length, 0)
  assert.equal(k.__faux.getPendingResponseCount(), 1)

  // reset
  const cRes = await k.conversations.createConversation({ title: 'reset race', ownedBy: 'helmx' })
  k.__faux.setResponses([fauxAssistantMessage('before reset')])
  await k.conversations.submitInput(cRes.id, 'seed', { origin: 'agent' }); await k.conversations.waitForIdle(cRes.id)
  const seqRes = k.conversations.getConversation(cRes.id).stateChangeSeq
  const bRes = barrierLookup(t, k, 'conversation')
  const pRes = k.conversations.resetConversationGuarded(cRes.id, { handoff: 'must not land' }, { expectedOwnership: 'helmx', expectedStateSeq: seqRes })
  await flushToBarrier(); k.ownership.markOwnership(cRes.id, 'human'); bRes.release()
  await assert.rejects(pRes, isErr('ownership_conflict', 409))
  assert.equal(k.conversations.getConversation(cRes.id).stateChangeSeq, seqRes)
  assert.equal(JSON.stringify((await k.conversations.getConversationDetail(cRes.id)).entries).includes('must not land'), false)

  // compact, update, delete
  for (const [kind, invoke, verify] of [
    ['compact', (id: number, seq: number) => k.conversations.compactConversationGuarded(id, { instructions: 'x' }, { expectedOwnership: 'helmx', expectedStateSeq: seq }), (id: number, seq: number) => assert.equal(k.conversations.getConversation(id).stateChangeSeq, seq)],
    ['update', (id: number, seq: number) => k.conversations.updateConversationGuarded(id, { title: 'hijack', tags: ['bad'] }, { expectedOwnership: 'helmx', expectedStateSeq: seq }), (id: number, seq: number) => { const a = k.conversations.getConversation(id); assert.equal(a.title, 'before'); assert.deepEqual(a.tags, []); assert.equal(a.stateChangeSeq, seq) }],
    ['delete', (id: number, seq: number) => k.conversations.deleteConversationGuarded(id, { expectedOwnership: 'helmx', expectedStateSeq: seq }), (id: number) => assert.equal(k.conversations.getConversation(id).ownedBy, 'human')],
  ] as const) {
    const c = await k.conversations.createConversation({ title: 'before', ownedBy: 'helmx' })
    const b = barrierLookup(t, k, 'conversation')
    const p = invoke(c.id, c.stateChangeSeq)
    await flushToBarrier(); k.ownership.markOwnership(c.id, 'human'); b.release()
    await assert.rejects(p, isErr('ownership_conflict', 409), kind)
    verify(c.id, c.stateChangeSeq)
  }
})

test('guarded withdraw & promote mid-await submission barrier races + success paths', async (t) => {
  const k = await openTestRuntime(t)
  const holdTurn = async (title: string, r1: string, r2: string) => {
    const gate = deferred<void>(); t.onTestFinished(() => gate.resolve())
    const conv = await k.conversations.createConversation({ title, ownedBy: 'helmx' })
    k.__faux.setResponses([(async () => { await gate.promise; return fauxAssistantMessage(r1) }) as never, fauxAssistantMessage(r2)])
    await k.conversations.submitInput(conv.id, 'hold')
    await waitFor(() => k.conversations.getConversation(conv.id).status === 'working')
    const queued = await k.conversations.submitInput(conv.id, 'queued', { whenBusy: 'followUp' })
    assert.equal(queued.status, 'accepted')
    return { conv, gate, subId: Number(queued.submissionId) }
  }

  // Withdraw race -> 409, queued executes; then withdraw success -> withdrawn
  const w1 = await holdTurn('w-race', 'first', 'queued done')
  const bw = barrierLookup(t, k, 'submission', true)
  const pw = k.conversations.withdrawQueuedInputGuarded(w1.conv.id, { submissionId: w1.subId }, { expectedOwnership: 'helmx' })
  await flushToBarrier(); k.ownership.markOwnership(w1.conv.id, 'human'); bw.release()
  await assert.rejects(pw, isErr('ownership_conflict', 409))
  w1.gate.resolve(); await k.conversations.waitForIdle(w1.conv.id)
  assert.equal(await k.conversations.getLastAssistantText(w1.conv.id), 'queued done')

  const w2 = await holdTurn('w-ok', 'first2', 'never')
  assert.equal((await k.conversations.withdrawQueuedInputGuarded(w2.conv.id, { submissionId: w2.subId }, { expectedOwnership: 'helmx' })).status, 'withdrawn')
  w2.gate.resolve(); await k.conversations.waitForIdle(w2.conv.id)
  assert.equal(await k.conversations.getLastAssistantText(w2.conv.id), 'first2')

  // Promote race -> 409, flip back to helmx -> promoted
  const pr = await holdTurn('p-race', 'first-p', 'queued-p')
  const bp = barrierLookup(t, k, 'submission', true)
  const pp = k.conversations.promoteQueuedInputGuarded(pr.conv.id, { submissionId: pr.subId }, { expectedOwnership: 'helmx' })
  await flushToBarrier(); k.ownership.markOwnership(pr.conv.id, 'human'); bp.release()
  await assert.rejects(pp, isErr('ownership_conflict', 409))
  k.ownership.markOwnership(pr.conv.id, 'helmx')
  assert.equal((await k.conversations.promoteQueuedInputGuarded(pr.conv.id, { submissionId: pr.subId }, { expectedOwnership: 'helmx' })).status, 'promoted')
  pr.gate.resolve(); await k.conversations.waitForIdle(pr.conv.id)
  assert.equal(await k.conversations.getLastAssistantText(pr.conv.id), 'queued-p')
})

test('guarded rejection matrices, success paths, serial gate, untitled CAS, bulk delete, concurrent reset meta, and ownership persistence/inheritance', async (t) => {
  const k = await openTestRuntime(t)
  const convs = k.conversations

  // 1. Rejection matrices across abort/submit/reset/compact/update + replaceFromEntryId + whenIdle:reject
  const cHuman = await convs.createConversation({ title: 'human' })
  for (const fn of [
    () => convs.abortConversationGuarded(cHuman.id, {}),
    () => convs.submitInputGuarded(cHuman.id, 'x', { origin: 'agent' }, {}),
    () => convs.resetConversationGuarded(cHuman.id, { handoff: 'b' }),
    () => convs.compactConversationGuarded(cHuman.id, { instructions: 'b' }),
    () => convs.updateConversationGuarded(cHuman.id, { title: 'b' }),
  ]) await assertRejectsCode(fn, 'ownership_conflict', 409)

  const cHelmx = await convs.createConversation({ title: 'helmx', ownedBy: 'helmx' })
  const seq0 = cHelmx.stateChangeSeq
  for (const [fn, code, status] of [
    [() => convs.abortConversationGuarded(cHelmx.id, { expectedStateSeq: seq0 + 99 }), 'state_seq_conflict', 409],
    [() => convs.resetConversationGuarded(cHelmx.id, undefined, { expectedStateSeq: seq0 + 99 }), 'state_seq_conflict', 409],
    [() => convs.compactConversationGuarded(cHelmx.id, undefined, { expectedStateSeq: seq0 + 99 }), 'state_seq_conflict', 409],
    [() => convs.updateConversationGuarded(cHelmx.id, { title: 's' }, { expectedOwnership: 'helmx', expectedStateSeq: seq0 + 99 }), 'state_seq_conflict', 409],
    [() => convs.abortConversationGuarded(999_999, {}), 'not_found', 404],
    [() => convs.submitInputGuarded(999_999, 'x', { origin: 'agent' }, {}), 'not_found', 404],
    [() => convs.resetConversationGuarded(999_999, undefined, {}), 'not_found', 404],
    [() => convs.compactConversationGuarded(999_999, undefined, {}), 'not_found', 404],
    [() => convs.abortConversationGuarded(cHelmx.id, { expectedOwnership: 'human' as never }), 'validation_error', 400],
    [() => convs.abortConversationGuarded(cHelmx.id, { expectedStateSeq: -1 }), 'validation_error', 400],
    [() => convs.resetConversationGuarded(cHelmx.id, undefined, { expectedOwnership: 'bot' as never }), 'validation_error', 400],
    [() => convs.compactConversationGuarded(cHelmx.id, undefined, { expectedStateSeq: -1 }), 'validation_error', 400],
    [() => convs.resetConversationGuarded(cHelmx.id, { handoff: 123 as never }, {}), 'validation_error', 400],
    [() => convs.compactConversationGuarded(cHelmx.id, { instructions: 456 as never }, {}), 'validation_error', 400],
    [() => convs.submitInputGuarded(cHelmx.id, 'x', { origin: 'agent', replaceFromEntryId: 1 }, {}), 'validation_error', 400],
  ] as const) await assertRejectsCode(fn, code, status)

  for (const badOwner of [() => k.ownership.markOwnership(cHelmx.id, 'bot' as never), () => k.ownership.markOwnership(cHelmx.id, '' as never), () => k.ownership.markOwnership(0, 'helmx')]) {
    assert.throws(badOwner, isErr('validation_error', 400))
  }
  assert.equal(k.ownership.getOwnership(cHelmx.id), 'helmx')

  // 2. Success paths: update, reset (with redaction), compact, guarded abort, serial gate, untitled CAS, normal human API
  const upd = await convs.updateConversationGuarded(cHelmx.id, { title: 'upd', pinned: true }, { expectedOwnership: 'helmx', expectedStateSeq: seq0 })
  assert.equal(upd.title, 'upd'); assert.equal(upd.pinned, true); assert.equal(upd.stateChangeSeq, seq0 + 1)

  k.stash.addRedaction('sk-reset-secret-999')
  const rSum = await convs.resetConversationGuarded(cHelmx.id, { handoff: 'with sk-reset-secret-999' }, { expectedOwnership: 'helmx', expectedStateSeq: seq0 + 1 })
  assert.equal(rSum.stateChangeSeq, seq0 + 2); assert.equal(JSON.stringify((await convs.getConversationDetail(cHelmx.id)).entries).includes('sk-reset-secret-999'), false)
  const cmp = await convs.compactConversationGuarded(cHelmx.id, { instructions: 'keep' }, { expectedOwnership: 'helmx', expectedStateSeq: seq0 + 2 })
  assert.ok(cmp.taskId > 0); assert.equal(cmp.conversation.stateChangeSeq, seq0 + 3)

  // Guarded abort success + serial gate + untitled CAS
  const cAb = await convs.createConversation({ ownedBy: 'helmx' })
  k.__faux.setResponses([fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 5' })], { stopReason: 'toolUse' })])
  void convs.submitInput(cAb.id, 'sleep').catch(() => {})
  await waitFor(() => convs.getConversation(cAb.id).status === 'working')
  await convs.abortConversationGuarded(cAb.id, { expectedOwnership: 'helmx' })
  await convs.waitForIdle(cAb.id).catch(() => {})
  assert.equal(convs.getConversation(cAb.id).status, 'idle')

  const untitled = await convs.createConversation({ ownedBy: 'helmx' })
  await assertRejectsCode(() => convs.submitInputGuarded(untitled.id, 'steer', { origin: 'agent', whenBusy: 'steer', whenIdle: 'reject' }, { expectedOwnership: 'helmx', expectedStateSeq: untitled.stateChangeSeq }), 'conversation_idle', 409)
  assert.equal(convs.getConversation(untitled.id).title, '')
  k.__faux.setResponses([fauxAssistantMessage('a1'), fauxAssistantMessage('a2')])
  await convs.submitInputGuarded(untitled.id, 'first automated task', { origin: 'agent', whenBusy: 'followUp' }, { expectedOwnership: 'helmx', expectedStateSeq: untitled.stateChangeSeq })
  await convs.submitInputGuarded(untitled.id, 'second', { origin: 'agent', whenBusy: 'followUp' }, { expectedOwnership: 'helmx' })
  await convs.waitForIdle(untitled.id)
  assert.equal(convs.getConversation(untitled.id).title, 'first automated task')
  assert.equal((await convs.getConversationDetail(untitled.id)).entries.filter((e) => e.kind === 'helmx.input').length, 2)

  // Normal human API + concurrent metadata survival during async reset
  k.__faux.setResponses([fauxAssistantMessage('human ans')])
  await convs.submitInput(cHuman.id, 'hq', { origin: 'human' }); await convs.waitForIdle(cHuman.id)
  assert.equal(await convs.getLastAssistantText(cHuman.id), 'human ans')
  const harness = (k as unknown as { harness: { conversation: AsyncLookupFn } }).harness
  const realConvFn = harness.conversation.bind(harness)
  let intercepted = false
  harness.conversation = (async (id: never, ctx: unknown) => {
    const h = (await realConvFn(id, ctx)) as { reset: (...a: unknown[]) => Promise<unknown> } | undefined
    if (!h || intercepted) return h
    intercepted = true
    const realReset = h.reset.bind(h)
    h.reset = async (...a) => { await convs.updateConversation(cHuman.id, { title: 'concurrent', tags: ['updated'] }); return realReset(...a) }
    return h
  }) as AsyncLookupFn
  const rConc = await convs.resetConversation(cHuman.id, { handoff: 'fresh' })
  harness.conversation = realConvFn
  assert.equal(rConc.title, 'concurrent'); assert.deepEqual(rConc.tags, ['updated'])

  // 3. Guarded bulk delete collapses descendants; human/missing fail per item
  const bp = await convs.createConversation({ title: 'bp', ownedBy: 'helmx' })
  const bc = await convs.createConversation({ parentConversationId: bp.id, title: 'bc', ownedBy: 'helmx' })
  const bg = await convs.createConversation({ parentConversationId: bc.id, title: 'bg', ownedBy: 'helmx' })
  const bulk = await convs.deleteConversationsGuarded([bp.id, bc.id, bg.id, cHuman.id, 999999], { expectedOwnership: 'helmx' })
  assert.deepEqual([...bulk.deleted].sort((a, b) => a - b), [bp.id, bc.id, bg.id].sort((a, b) => a - b))
  assert.deepEqual(Object.fromEntries(bulk.failures.map((f) => [f.id, f.code])), { [cHuman.id]: 'ownership_conflict', 999999: 'not_found' })

  // 4. Parent/source ownership inheritance & parentConversationId validation
  const hParent = await convs.createConversation({ title: 'hp', ownedBy: 'helmx' })
  assert.equal((await convs.createConversation({ title: 'ic', parentConversationId: hParent.id })).ownedBy, 'helmx')
  assert.equal((await convs.createConversation({ title: 'ehc', parentConversationId: hParent.id, ownedBy: 'human' })).ownedBy, 'human')
  k.__faux.setResponses([fauxAssistantMessage('hs'), fauxAssistantMessage('ms')])
  await convs.submitInput(hParent.id, 's1'); await convs.waitForIdle(hParent.id)
  const mSrc = await convs.createConversation({ title: 'ms' })
  await convs.submitInput(mSrc.id, 's2'); await convs.waitForIdle(mSrc.id)
  assert.equal((await convs.forkConversation(hParent.id)).ownedBy, 'helmx')
  assert.equal((await convs.forkConversation(mSrc.id)).ownedBy, 'human')
  assert.equal((await convs.forkConversation(hParent.id, { ownedBy: 'human' })).ownedBy, 'human')
  assert.equal((await convs.forkConversation(mSrc.id, { ownedBy: 'helmx' })).ownedBy, 'helmx')
  await assertRejectsCode(() => convs.forkConversation(mSrc.id, { ownedBy: 'bot' as never }), 'validation_error', 400)
  for (const badP of [0, -1, 1.5, '1' as never]) await assertRejectsCode(() => convs.createConversation({ parentConversationId: badP }), 'validation_error', 400)
  await assertRejectsCode(() => convs.createConversation({ parentConversationId: 999999 }), 'not_found', 404)
  const tmpP = await convs.createConversation({ title: 'tmp' }); await convs.deleteConversation(tmpP.id)
  await assertRejectsCode(() => convs.createConversation({ parentConversationId: tmpP.id }), 'not_found', 404)

  // 5. Ownership persists on helmx_conversations.owned_by column across restart
  const pDir = await useTempDir(t, 'helmx-owned-by-col-')
  const rt1 = await openRuntime(pDir)
  let cid = 0
  try {
    cid = (await rt1.conversations.createConversation({ title: 'col' })).id
    assert.equal(rt1.ownership.getOwnership(cid), 'human')
    rt1.ownership.markOwnership(cid, 'helmx')
    assert.equal(rt1.conversations.getConversation(cid).ownedBy, 'helmx')
  } finally { await rt1.close() }
  const db = new DatabaseSync(join(pDir, 'state.sqlite'), { readOnly: true })
  try {
    assert.equal((db.prepare('SELECT owned_by FROM helmx_conversations WHERE id = ?').get(cid) as { owned_by: string })?.owned_by, 'helmx')
    assert.equal(db.prepare("SELECT name FROM helmx_plugin_docs WHERE name = 'conversation-ownership'").get(), undefined)
  } finally { db.close() }
  const rt2 = await openTestRuntime(t, { dir: pDir })
  assert.equal(rt2.ownership.getOwnership(cid), 'helmx')
  rt2.ownership.markOwnership(cid, 'human')
  assert.equal(rt2.conversations.listConversations().find((c) => c.id === cid)?.ownedBy, 'human')
})

test('批量删除在变更锁内核验归档状态，先提交的恢复保留整棵子树，其他目标继续级联', async (t) => {
  const k = await openTestRuntime(t)
  const service = k.conversations
  const restored = await service.createConversation({ tags: [ARCHIVED_TAG] })
  const child = await service.createConversation({ parentConversationId: restored.id })
  const archived = await service.createConversation({ tags: [ARCHIVED_TAG] })
  const cascade = await service.createConversation({ parentConversationId: archived.id })
  const gate = barrierLookup(t, k, 'conversation', true)
  const restore = service.updateConversation(restored.id, { tags: ['keep'] })
  await flushToBarrier()
  const deletion = service.deleteConversations([restored.id, archived.id], undefined, true)
  await flushToBarrier()
  gate.release()
  await restore
  const result = await deletion
  assert.deepEqual(result.deleted, [archived.id])
  assert.deepEqual(result.failures.map(f => [f.id, f.code]), [[restored.id, 'archive_state_conflict']])
  assert.deepEqual(service.getConversation(restored.id).tags, ['keep'])
  assert.equal(service.getConversation(child.id).parentConversationId, restored.id)
  assert.throws(() => service.getConversation(cascade.id), isErr('not_found', 404))
})

test('HTTP process token parity, agent origin, CAS, self-mutation/self-approval guard, and cascade delete races/deadlock immunity', async (t) => {
  // 1. HTTP process token parity & self-mutation/self-approval 409
  const k = await openTestRuntime(t)
  const proc = k.processTokens.createProcessToken(); t.onTestFinished(() => proc.dispose())
  const { token: userTok } = await k.auth.setup('user-password-123456')
  const handler = createHubHandler(k as unknown as KernelHttpTarget)
  const req = async (bearer: string, method: string, path: string, body?: unknown) => {
    const r = await handler(new Request(`http://127.0.0.1:3202${path}`, {
      method, headers: { authorization: `Bearer ${bearer}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }))
    const txt = await r.text()
    return { status: r.status, body: txt ? JSON.parse(txt) : null }
  }

  const cDef = await req(proc.token, 'POST', '/api/conversations', { title: 'proc-human' })
  assert.equal(cDef.status, 201); assert.equal(cDef.body.ownedBy, 'human')
  const hId = Number(cDef.body.id)
  const cHmx = await req(proc.token, 'POST', '/api/conversations', { title: 'proc-helmx', ownedBy: 'helmx' })
  assert.equal(cHmx.status, 201); assert.equal(cHmx.body.ownedBy, 'helmx')
  const mId = Number(cHmx.body.id)

  k.__faux.setResponses([fauxAssistantMessage('r1'), fauxAssistantMessage('r2')])
  assert.equal((await req(proc.token, 'POST', `/api/conversations/${hId}/input`, { text: 'run' })).status, 202)
  await k.conversations.waitForIdle(hId)
  assert.equal(((await k.conversations.getConversationDetail(hId)).entries.find((e) => e.kind === 'helmx.input')?.data as { origin?: string })?.origin, 'agent')

  const fk = await req(proc.token, 'POST', `/api/conversations/${hId}/fork`, { title: 'fk' })
  assert.equal(fk.status, 201); assert.equal(fk.body.ownedBy, 'human'); assert.equal(fk.body.forkedFrom?.conversationId, hId)
  const fId = Number(fk.body.id)

  const curSeq = k.conversations.getConversation(hId).stateChangeSeq
  assert.equal((await req(proc.token, 'PATCH', `/api/conversations/${hId}`, { title: 's', expectedStateSeq: curSeq + 99 })).body.error.code, 'state_seq_conflict')
  assert.equal((await req(proc.token, 'PATCH', `/api/conversations/${hId}`, { title: 'ok', expectedStateSeq: curSeq })).status, 200)
  assert.equal((await req(proc.token, 'POST', `/api/conversations/${hId}/reset`, {})).status, 200)
  assert.equal((await req(proc.token, 'POST', '/api/actions/core:plugins/list', { input: {} })).status, 200)
  assert.equal((await req(proc.token, 'POST', '/api/actions/core:conversations/send', { input: { conversationId: hId, text: 'hi' } })).status, 200)
  await k.conversations.waitForIdle(hId)

  const selfScoped = proc.tokenForScope({ nodeId: 'local', conversationId: hId })
  const otherScoped = proc.tokenForScope({ nodeId: 'local', conversationId: mId })
  for (const [m, p, b] of [['POST', `/api/conversations/${hId}/continue`], ['POST', `/api/conversations/${hId}/abort`], ['POST', `/api/conversations/${hId}/reset`, {}], ['DELETE', `/api/conversations/${hId}`]] as const) {
    const r = await req(selfScoped, m, p, b)
    assert.equal(r.status, 409); assert.equal(r.body.error.code, 'self_mutation_forbidden')
  }
  const path = '/api/conversations/bulk-delete'
  const extra = await k.conversations.createConversation({ tags: [ARCHIVED_TAG] })
  const ids = [extra.id, hId]
  for (const expectedArchived of ['true', null, 1]) {
    assert.equal((await req(userTok, 'POST', path, { ids, expectedArchived })).status, 400)
  }
  const guarded = await req(userTok, 'POST', path, { ids, expectedArchived: true })
  assert.equal(guarded.status, 200)
  assert.deepEqual(guarded.body.deleted, [extra.id])
  assert.equal(guarded.body.failures[0].id, hId)
  assert.equal(guarded.body.failures[0].code, 'archive_state_conflict')
  const sb = await req(selfScoped, 'POST', path, { ids: [fId, hId], expectedArchived: false })
  assert.equal(sb.status, 409); assert.equal(sb.body.error.code, 'self_mutation_forbidden'); assert.ok(k.conversations.getConversation(fId))

  const askP = k.asks.createAsk({ id: 'ask-proc-self', conversationId: hId, title: 'Ok?', kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', title: 'OK' } } } })
  assert.equal((await req(selfScoped, 'POST', '/api/asks/ask-proc-self/answer', { answers: { ok: true } })).body.error.code, 'self_mutation_forbidden')
  assert.equal((await req(otherScoped, 'POST', '/api/asks/ask-proc-self/answer', { answers: { ok: true } })).status, 200)
  assert.equal((await askP).status, 'answered')
  assert.deepEqual((await req(otherScoped, 'POST', '/api/conversations/bulk-delete', { ids: [fId, hId] })).body.deleted, [fId, hId])
  assert.equal((await req(proc.token, 'DELETE', `/api/conversations/${mId}`)).status, 200)
  assert.equal((await req(userTok, 'PATCH', '/api/conversations/1', { title: 'Human Renamed' })).body.title, 'Human Renamed')

  // 2. Cascade delete blocks concurrent child submitInput (single & bulk)
  for (const mode of ['single', 'bulk'] as const) {
    const parent = await k.conversations.createConversation({ title: `p-${mode}` })
    const child = await k.conversations.createConversation({ title: `c-${mode}`, parentConversationId: parent.id })
    k.__faux.setResponses([fauxAssistantMessage('zombie')])
    const b = barrierLookup(t, k, 'conversation')
    const del = mode === 'single' ? k.conversations.deleteConversation(parent.id) : k.conversations.deleteConversations([parent.id])
    await flushToBarrier()
    const cSub = k.conversations.submitInput(child.id, 'late')
    b.release()
    await Promise.all([del, assert.rejects(cSub, isErr('not_found', 404))])
    assert.equal(k.__faux.getPendingResponseCount(), 1)
  }

  // 3. Deleting active parent with live spawned child completes without deadlocking
  await k.plugins.register({
    id: 'test:delegate-child',
    definePlugin(ctx) {
      ctx.tool({
        name: 'delegate_child', description: 'spawn child', inputSchema: { type: 'object', properties: {} },
        execute: (_a, c) => ctx.host.spawnAgent({ parentConversationId: c.conversationId!, prompt: 'long', title: 'Child', signal: c.signal }),
      })
    },
  })
  k.refreshPluginTools()
  const par = await k.conversations.createConversation({ title: 'Parent' })
  k.__faux.setResponses([
    fauxAssistantMessage([fauxToolCall('delegate_child', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 10 && echo never' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('never'),
  ])
  k.conversations.submitInput(par.id, 'delegate').catch(() => {})
  await waitFor(() => k.conversations.listConversations({ parentConversationId: par.id }).some((c) => c.status === 'working'), 10_000)
  const ch = k.conversations.listConversations({ parentConversationId: par.id })[0]!
  assert.equal(ch.ownedBy, 'helmx')
  await k.conversations.deleteConversation(par.id)
  assert.deepEqual(k.conversations.listConversations({ parentConversationId: par.id }), [])
  assert.throws(() => k.conversations.getConversation(par.id), isErr('not_found', 404))
  assert.throws(() => k.conversations.getConversation(ch.id), isErr('not_found', 404))
})
