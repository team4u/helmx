/**
 * Conversation failure diagnostic summary (`ConversationSummary.lastError`) regression tests:
 * terminal error propagation, restart durability, SecretStash redaction, semantic dedup,
 * `clearError` acknowledgement + persistence + no-op, display-flag isolation, and CAS binding.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { TURN_FAILURE_ENTRY_KIND } from '@helmx/protocol'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { useTempDir, waitFor, type CleanupRegistrar } from './helpers.js'
import { recordUpserts, sdkAgent } from './helpers/conv-fixture.js'
import { apiCall } from './helpers/http-api.js'
import { openRuntime, openTestRuntime, type TestRuntime } from './helpers/runtime-fixture.js'

async function failTurn(k: TestRuntime, cid: number, text: string, detail: string): Promise<void> {
  k.__faux.setResponses([fauxAssistantMessage('x', { errorMessage: detail, stopReason: 'error' })])
  await k.conversations.submitInput(cid, text).catch(() => {})
  await k.conversations.waitForIdle(cid).catch(() => {})
  await waitFor(() => k.conversations.getConversation(cid).status === 'error')
}

const sdkModel = async (k: TestRuntime, cid: number) => {
  const a = await sdkAgent(k, cid)
  return `${a.model?.provider}/${a.model?.modelId}`
}

async function openTracked(t: CleanupRegistrar, prefix: string) {
  const k = await openTestRuntime(t, { prefix })
  const rec = recordUpserts(k, 1)
  t.onTestFinished(rec.stop)
  return { k, upserts: rec.frames }
}

test('lastError passes through to summary & upsert, updates on changed error, clears on success, and redacts secrets', async (t) => {
  const { k, upserts } = await openTracked(t, 'helmx-last-error-basic-')
  await failTurn(k, 1, 'first run', 'provider 503 quota exceeded')
  const s1 = k.conversations.getConversation(1)
  assert.ok(s1.status === 'error' && s1.lastError?.startsWith('model_error') && s1.lastError.includes('provider 503 quota exceeded'))
  assert.ok(upserts.some((c) => c.status === 'error' && c.lastError?.includes('provider 503 quota exceeded')))

  // Same error status with changed detail must still emit a new upsert.
  await failTurn(k, 1, 'second run', 'second different failure')
  await waitFor(() => k.conversations.getConversation(1).lastError?.includes('second different failure') === true)
  assert.ok(!k.conversations.getConversation(1).lastError!.includes('provider 503'))
  assert.ok(upserts.some((c) => c.status === 'error' && c.lastError?.includes('second different failure')))

  // Recovery clears lastError; no non-error upsert ever carries lastError.
  k.__faux.setResponses([fauxAssistantMessage('recovered answer')])
  await k.conversations.submitInput(1, 'ask again')
  await k.conversations.waitForIdle(1)
  await waitFor(() => k.conversations.getConversation(1).status === 'done')
  assert.equal(k.conversations.getConversation(1).lastError, undefined)
  assert.ok(upserts.filter((c) => c.lastError !== undefined).every((c) => c.status === 'error'))

  // SecretStash redaction protects lastError.
  const secret = 'sk-helmx-test-9f3ab2c7deadbeef'
  const c2 = await k.conversations.createConversation()
  k.stash.addRedaction(secret)
  await failTurn(k, c2.id, 'secret fail', `upstream 401 key=${secret}`)
  const err2 = k.conversations.getConversation(c2.id).lastError ?? ''
  assert.ok(err2.includes('[REDACTED]') && !err2.includes(secret))
  const history = (await k.conversations.getConversationDetail(c2.id)).entries
  const failedMessage = history.findLast((entry) => entry.kind === 'pi.assistant')
  assert.match(JSON.stringify(failedMessage), /upstream 401 key=\[REDACTED\]/)
  assert.ok(!JSON.stringify(failedMessage).includes(secret))
})

test('failure durability & clearError: persists across restart, toggles false/true, and new failure reports', async (t) => {
  const dir = useTempDir(t, 'helmx-last-error-restart-')
  const k1 = await openRuntime(dir)
  try {
    await failTurn(k1, 1, 'before restart', 'upstream authentication failed')
    assert.ok(k1.conversations.getConversation(1).lastError?.includes('upstream authentication failed'))
  } finally {
    await k1.close()
  }

  // Survives restart before acknowledgement.
  const k2 = await openRuntime(dir)
  const rec = recordUpserts(k2, 1)
  try {
    const s = k2.conversations.getConversation(1)
    assert.ok(s.status === 'error' && s.lastError?.includes('upstream authentication failed'))
    assert.deepEqual(k2.conversations.listConversations({ status: 'error' }).map((c) => c.id), [1])

    assert.ok(s.failureTaskId !== undefined)
    const history = (await k2.conversations.getConversationDetail(1)).entries
    assert.ok(history.some((entry) => entry.kind === 'pi.assistant' && entry.taskId === s.failureTaskId))
    assert.ok(history.every((entry) => entry.kind !== TURN_FAILURE_ENTRY_KIND))
    rec.frames.length = 0
    const cleared = await k2.conversations.updateConversation(1, { tags: ['reviewed'], clearError: true })
    assert.deepEqual(cleared.tags, ['reviewed'])
    assert.equal(cleared.failureTaskId, undefined)
    assert.ok(cleared.status !== 'error' && cleared.lastError === undefined && k2.conversations.getConversation(1).status === cleared.status)
    assert.deepEqual(k2.conversations.listConversations({ status: 'error' }), [])
    assert.ok(rec.frames.filter((c) => c.stateChangeSeq >= cleared.stateChangeSeq).length >= 1)
    assert.ok(rec.frames.every((c) => c.stateChangeSeq < cleared.stateChangeSeq || (c.status !== 'error' && c.lastError === undefined)))

    const restored = await k2.conversations.updateConversation(1, { clearError: false })
    assert.equal(restored.failureTaskId, s.failureTaskId)
    assert.ok(restored.status === 'error' && restored.lastError?.includes('upstream authentication failed'))
    assert.deepEqual(k2.conversations.listConversations({ status: 'error' }).map((c) => c.id), [1])

    await k2.conversations.updateConversation(1, { clearError: true })
    assert.notEqual(k2.conversations.getConversation(1).status, 'error')
  } finally {
    rec.stop()
    await k2.close()
  }

  // Acknowledged failure stays cleared after restart; subsequent failure still reports.
  const k3 = await openTestRuntime(t, { dir })
  const after = k3.conversations.getConversation(1)
  assert.ok(after.status !== 'error' && after.lastError === undefined)
  assert.deepEqual(k3.conversations.listConversations({ status: 'error' }), [])

  await failTurn(k3, 1, 'fail again', 'second failure')
  assert.ok(k3.conversations.getConversation(1).status === 'error' && k3.conversations.getConversation(1).lastError?.includes('second failure'))
  assert.deepEqual(k3.conversations.listConversations({ status: 'error' }).map((c) => c.id), [1])
})

test('clearError no-op bumps seq without masking next failure; display flags preserve runtimeModelOverride; CAS enforces expectedStateSeq', async (t) => {
  const k = await openTestRuntime(t, { fauxOptions: { models: [{ id: 'faux-1' }, { id: 'faux-2' }] }, prefix: 'helmx-last-error-cas-' })
  const rec = recordUpserts(k, 1)
  t.onTestFinished(rec.stop)

  // No-op clearError on clean conversation.
  const before = k.conversations.getConversation(1)
  assert.notEqual(before.status, 'error')
  rec.frames.length = 0
  const noop = await k.conversations.updateConversation(1, { clearError: true })
  assert.ok(noop.status === before.status && noop.lastError === undefined && noop.stateChangeSeq === before.stateChangeSeq + 1 && rec.frames.length >= 1)

  // Next failure still reports; runtimeModelOverride survives clearError & unread.
  await failTurn(k, 1, 'real failure', 'stale cas failure')
  assert.ok(k.conversations.getConversation(1).lastError?.includes('stale cas failure'))
  await k.conversations.setConversationRuntimeModel(1, { model: 'faux/faux-2' })
  assert.ok(k.conversations.getConversation(1).runtimeModelOverride && (await sdkModel(k, 1)) === 'faux/faux-2')

  // Stale expectedStateSeq rejects 409 via both action & HTTP without setting failureAckTaskId.
  const seqNow = k.conversations.getConversation(1).stateChangeSeq
  for (const call of [
    () => apiCall(k, 'POST', `/api/actions/${encodeURIComponent('core:conversations')}/update`, { input: { conversationId: 1, clearError: true, expectedStateSeq: seqNow - 1 } }),
    () => apiCall(k, 'PATCH', '/api/conversations/1', { clearError: true, expectedStateSeq: seqNow - 1 }),
  ]) {
    const res = await call()
    assert.ok(res.status === 409 && res.code === 'state_seq_conflict')
  }
  const untouched = k.conversations.getConversation(1)
  assert.ok(untouched.status === 'error' && untouched.lastError?.includes('stale cas failure') && untouched.stateChangeSeq === seqNow)
  const store = (k as unknown as { store: { getConv(id: number): { failureAckTaskId?: number } | undefined } }).store
  assert.equal(store.getConv(1)?.failureAckTaskId, undefined)

  // Fresh expectedStateSeq succeeds and keeps runtimeModelOverride + SDK model intact through clearError & unread.
  const fresh = await apiCall(k, 'PATCH', '/api/conversations/1', { clearError: true, expectedStateSeq: seqNow })
  assert.ok(fresh.status === 200 && fresh.body.status !== 'error' && k.conversations.getConversation(1).status === fresh.body.status)
  assert.ok(k.conversations.getConversation(1).runtimeModelOverride && k.conversations.getConversation(1).model === 'faux/faux-2')
  assert.equal(await sdkModel(k, 1), 'faux/faux-2')

  const unread = await k.conversations.updateConversation(1, { unread: true })
  assert.ok(unread.unread && unread.runtimeModelOverride && (await sdkModel(k, 1)) === 'faux/faux-2')
})
