/**
 * Conversation failure diagnostic summary (`ConversationSummary.lastError`) regression tests:
 * terminal error propagation, restart durability, SecretStash redaction, semantic dedup,
 * `clearError` acknowledgement + persistence + no-op, display-flag isolation, and CAS binding.
 */
import { strict as assert } from 'node:assert'
import { test } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import type { ConversationSummary, HelmxEventFrame } from '@helmx/protocol'
import type { KernelRuntime } from '../src/runtime/index.js'
import { getSdkConversation } from '../src/runtime/sdk-ids.js'
import { useTempDir, waitFor, type CleanupRegistrar } from './helpers.js'
import { apiCall } from './helpers/http-api.js'
import { openRuntime, openTestRuntime, type TestRuntime } from './helpers/runtime-fixture.js'

/** Drive one turn into a terminal provider failure and wait until the summary reports it. */
async function failTurn(kernel: TestRuntime, conversationId: number, text: string, detail: string): Promise<void> {
  kernel.__faux.setResponses([fauxAssistantMessage('x', { errorMessage: detail, stopReason: 'error' })])
  await kernel.conversations.submitInput(conversationId, text).catch(() => {})
  await kernel.conversations.waitForIdle(conversationId).catch(() => {})
  await waitFor(() => kernel.conversations.getConversation(conversationId).status === 'error')
}

async function sdkActiveModelOf(kernel: KernelRuntime, conversationId: number): Promise<string> {
  const harness = (kernel as unknown as { harness: Parameters<typeof getSdkConversation>[0] }).harness
  const conversation = await getSdkConversation(harness, conversationId, BACKGROUND_CONTEXT)
  assert.ok(conversation, `SDK conversation ${conversationId} should exist`)
  const agent = await conversation.agent(BACKGROUND_CONTEXT)
  return `${agent.model?.provider}/${agent.model?.modelId}`
}

async function openTrackedRuntime(t: CleanupRegistrar, prefix: string) {
  const kernel = await openTestRuntime(t, { prefix })
  const upserts: ConversationSummary[] = []
  const stopRecording = kernel.events.subscribe((frame: HelmxEventFrame) => {
    if (frame.event.type !== 'conversation.upsert') return
    const conversation = (frame.event as { conversation?: ConversationSummary }).conversation
    if (conversation?.id === 1) upserts.push(conversation)
  })
  t.onTestFinished(stopRecording)
  return { kernel, upserts }
}

test('failed terminal state: lastError passes through to summary & upsert; clears on success', async (t) => {
  const { kernel, upserts } = await openTrackedRuntime(t, 'helmx-last-error-basic-')
  await failTurn(kernel, 1, 'failing question', 'provider 503 quota exceeded')

  const summary = kernel.conversations.getConversation(1)
  assert.equal(summary.status, 'error')
  assert.ok(summary.lastError?.startsWith('model_error'), `actual: ${summary.lastError}`)
  assert.ok(summary.lastError?.includes('provider 503 quota exceeded'), `actual: ${summary.lastError}`)

  const errorFrames = upserts.filter((c) => c.status === 'error')
  assert.ok(errorFrames.length >= 1)
  assert.ok(errorFrames[0]!.lastError?.includes('provider 503 quota exceeded'))

  kernel.__faux.setResponses([fauxAssistantMessage('recovered answer')])
  await kernel.conversations.submitInput(1, 'ask again')
  await kernel.conversations.waitForIdle(1)
  await waitFor(() => kernel.conversations.getConversation(1).status === 'done')
  const after = kernel.conversations.getConversation(1)
  assert.equal(after.status, 'done')
  assert.equal(after.lastError, undefined, 'lastError should clear after succeeded turn')
  assert.ok(upserts.filter((c) => c.lastError !== undefined).every((c) => c.status === 'error'))
})

test('failure durability: lastError stays visible across process restart', async (t) => {
  const dataDir = useTempDir(t, 'helmx-last-error-restart-')
  const kernel = await openRuntime(dataDir)
  try {
    await failTurn(kernel, 1, 'failure before restart', 'upstream authentication failed')
    assert.ok(kernel.conversations.getConversation(1).lastError?.includes('upstream authentication failed'))
  } finally {
    await kernel.close()
  }

  const kernel2 = await openTestRuntime(t, { dir: dataDir })
  const summary = kernel2.conversations.getConversation(1)
  assert.equal(summary.status, 'error', 'error status should remain after restart')
  assert.ok(summary.lastError?.includes('upstream authentication failed'), `actual: ${summary.lastError}`)
})

test('redaction: when error detail echoes a registered stash secret, lastError shows placeholder', async (t) => {
  const { kernel } = await openTrackedRuntime(t, 'helmx-last-error-redact-')
  const secretValue = 'sk-helmx-test-9f3ab2c7deadbeef'
  const conversation = await kernel.conversations.createConversation()
  kernel.stash.addRedaction(secretValue)

  await failTurn(kernel, conversation.id, 'failure carrying secret', `upstream 401 key=${secretValue}`)
  const summary = kernel.conversations.getConversation(conversation.id)
  assert.ok(summary.lastError)
  assert.ok(!summary.lastError!.includes(secretValue), `must not leak secret: ${summary.lastError}`)
  assert.ok(summary.lastError!.includes('[REDACTED]'), `actual: ${summary.lastError}`)
})

test('semantic equality granularity: same error status with changed error content emits update', async (t) => {
  const { kernel, upserts } = await openTrackedRuntime(t, 'helmx-last-error-dedup-')
  await failTurn(kernel, 1, 'first run', 'first failure')
  assert.ok(kernel.conversations.getConversation(1).lastError?.includes('first failure'))

  kernel.__faux.setResponses([
    fauxAssistantMessage('x', { errorMessage: 'second different failure', stopReason: 'error' }),
  ])
  await kernel.conversations.submitInput(1, 'second run').catch(() => {})
  await kernel.conversations.waitForIdle(1).catch(() => {})
  await waitFor(() => kernel.conversations.getConversation(1).lastError?.includes('second different failure') === true)
  const latest = kernel.conversations.getConversation(1).lastError
  assert.ok(latest !== undefined && !latest.includes('first failure'))
  const errorFrames = upserts.filter((c) => c.status === 'error')
  assert.ok(errorFrames.some((c) => c.lastError?.includes('first failure')))
  assert.ok(errorFrames.some((c) => c.lastError?.includes('second different failure')))
})

test('clearError: acknowledging a failure clears everywhere, survives restart, new failure reports', async (t) => {
  const dataDir = useTempDir(t, 'helmx-last-error-ack-')
  const kernel = await openRuntime(dataDir)
  const upserts: ConversationSummary[] = []
  const stopRecording = kernel.events.subscribe((frame: HelmxEventFrame) => {
    if (frame.event.type !== 'conversation.upsert') return
    const conversation = (frame.event as { conversation?: ConversationSummary }).conversation
    if (conversation?.id === 1) upserts.push(conversation)
  })
  try {
    await failTurn(kernel, 1, 'failure to acknowledge', 'first failure')
    assert.deepEqual(kernel.conversations.listConversations({ status: 'error' }).map((c) => c.id), [1])

    upserts.length = 0
    const cleared = await kernel.conversations.updateConversation(1, { clearError: true })
    assert.notEqual(cleared.status, 'error')
    assert.equal(cleared.lastError, undefined)
    assert.equal(kernel.conversations.getConversation(1).status, cleared.status)
    assert.deepEqual(kernel.conversations.listConversations({ status: 'error' }), [])
    assert.ok(upserts.length >= 1 && upserts.every((c) => c.status !== 'error' && c.lastError === undefined))

    const restored = await kernel.conversations.updateConversation(1, { clearError: false })
    assert.equal(restored.status, 'error')
    assert.ok(restored.lastError?.includes('first failure'))
    assert.deepEqual(kernel.conversations.listConversations({ status: 'error' }).map((c) => c.id), [1])

    await kernel.conversations.updateConversation(1, { clearError: true })
    assert.notEqual(kernel.conversations.getConversation(1).status, 'error')
  } finally {
    stopRecording()
    await kernel.close()
  }

  const kernel2 = await openTestRuntime(t, { dir: dataDir })
  const afterRestart = kernel2.conversations.getConversation(1)
  assert.notEqual(afterRestart.status, 'error', 'acknowledged failure must stay cleared after restart')
  assert.equal(afterRestart.lastError, undefined)
  assert.deepEqual(kernel2.conversations.listConversations({ status: 'error' }), [])

  await failTurn(kernel2, 1, 'fail again after restart', 'second failure')
  const again = kernel2.conversations.getConversation(1)
  assert.equal(again.status, 'error')
  assert.ok(again.lastError?.includes('second failure'))
  assert.deepEqual(kernel2.conversations.listConversations({ status: 'error' }).map((c) => c.id), [1])
})

test('clearError without a residual failure succeeds as a no-op and never masks the next failure', async (t) => {
  const { kernel, upserts } = await openTrackedRuntime(t, 'helmx-last-error-ack-nofailure-')
  const before = kernel.conversations.getConversation(1)
  assert.notEqual(before.status, 'error')
  upserts.length = 0

  const patched = await kernel.conversations.updateConversation(1, { clearError: true })
  assert.equal(patched.status, before.status)
  assert.equal(patched.lastError, undefined)
  assert.equal(patched.stateChangeSeq, before.stateChangeSeq + 1)
  assert.equal(kernel.conversations.getConversation(1).status, before.status)
  assert.ok(upserts.length >= 1)

  await failTurn(kernel, 1, 'first real failure', 'nothing was acknowledged')
  assert.ok(kernel.conversations.getConversation(1).lastError?.includes('nothing was acknowledged'))
})

test('display-flag-only patches never touch execution config: runtime model survives clearError/unread', async (t) => {
  const kernel = await openTestRuntime(t, {
    fauxOptions: { models: [{ id: 'faux-1' }, { id: 'faux-2' }] },
    prefix: 'helmx-last-error-flags-',
  })
  await failTurn(kernel, 1, 'fail before switching model', 'boom before override')
  await kernel.conversations.setConversationRuntimeModel(1, { model: 'faux/faux-2' })
  const overridden = kernel.conversations.getConversation(1)
  assert.ok(overridden.runtimeModelOverride && overridden.model === 'faux/faux-2')
  assert.equal(await sdkActiveModelOf(kernel, 1), 'faux/faux-2')

  const cleared = await kernel.conversations.updateConversation(1, { clearError: true })
  assert.ok(cleared.status !== 'error' && cleared.runtimeModelOverride && cleared.model === 'faux/faux-2')
  assert.equal(await sdkActiveModelOf(kernel, 1), 'faux/faux-2')

  const unread = await kernel.conversations.updateConversation(1, { unread: true })
  assert.ok(unread.unread && unread.runtimeModelOverride)
  assert.equal(await sdkActiveModelOf(kernel, 1), 'faux/faux-2')
})

test('clearError is bound to expectedStateSeq: stale watermark rejects (409) without acknowledging', async (t) => {
  const { kernel } = await openTrackedRuntime(t, 'helmx-last-error-ack-cas-')
  await failTurn(kernel, 1, 'failure behind a stale watermark', 'stale cas failure')
  const seqNow = kernel.conversations.getConversation(1).stateChangeSeq

  const viaAction = await apiCall(kernel, 'POST', `/api/actions/${encodeURIComponent('core:conversations')}/update`, {
    input: { conversationId: 1, clearError: true, expectedStateSeq: seqNow - 1 },
  })
  assert.ok(viaAction.status === 409 && viaAction.code === 'state_seq_conflict')
  const viaHttp = await apiCall(kernel, 'PATCH', '/api/conversations/1', {
    clearError: true,
    expectedStateSeq: seqNow - 1,
  })
  assert.ok(viaHttp.status === 409 && viaHttp.code === 'state_seq_conflict')

  const untouched = kernel.conversations.getConversation(1)
  assert.equal(untouched.status, 'error')
  assert.ok(untouched.lastError?.includes('stale cas failure'))
  assert.equal(untouched.stateChangeSeq, seqNow)
  const store = (
    kernel as unknown as { store: { getConv(id: number): { failureAckTaskId?: number } | undefined } }
  ).store
  assert.equal(store.getConv(1)?.failureAckTaskId, undefined)

  const fresh = await apiCall(kernel, 'PATCH', '/api/conversations/1', { clearError: true, expectedStateSeq: seqNow })
  assert.equal(fresh.status, 200)
  assert.notEqual(fresh.body.status, 'error')
  assert.equal(kernel.conversations.getConversation(1).status, fresh.body.status)
})
