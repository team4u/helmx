/**
 * Conversation failure diagnostic summary (ConversationSummary.lastError) regression tests.
 *
 * Bug background (fixed and locked by this file):
 * - After a model/API request failed, sidebar status showed error, but the message stream had no response -- SDK failure
 *   details were stored in pi.live.runFailure (reason/detail), yet helmx only forwarded errors to plugin
 *   turn_settled hooks without passing them to ConversationSummary, leaving the frontend unable to render a reason.
 *
 * Current contract:
 * 1. Failed terminal state: getConversation / conversation.upsert events carry concrete lastError
 *   ('model_error: <detail>' format);
 * 2. Durable: lastError stays visible across process restarts (runFailure is authoritative state in pi.live);
 * 3. Clear: cleared together with error state once the next turn succeeds;
 * 4. Redaction: when error detail echoes a registered stash secret, lastError shows only the placeholder
 *   (sharing the SecretStash redaction pipeline), never leaking plaintext via ConversationSummary;
 * 5. Semantic dedup: lastError participates in summary semantic equality (error content changes must emit updates);
 * 6. Acknowledgement (`ConversationPatch.clearError`): the residual failure stops reporting as error in the PATCH
 *   result, the read API, status-filtered lists and conversation.upsert frames; persists across restart; a new
 *   failure reports again; `clearError: false` restores reporting; without a residual failure it is a no-op;
 * 7. Display-flag-only patches (clearError / unread) never touch execution configuration (runtime model override
 *   and the active SDK model stay untouched);
 * 8. CAS binding: a `clearError` carrying a stale `expectedStateSeq` is rejected (`409 state_seq_conflict`) on both the
 *   core action and HTTP PATCH entries without recording any acknowledgement, so a late "Ignore" click can never
 *   silence a newer failure the user has not seen.
 *
 * Driven through real KernelRuntime (faux provider + real SQLite + real observer pipeline).
 */
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import type { ConversationSummary, HelmxEventFrame } from '@helmx/protocol'
import { KernelRuntime } from '../src/runtime/index.js'
import { getSdkConversation } from '../src/runtime/sdk-ids.js'
import { createPlatform } from '@helmx/platform'
import { cleanupDir, makeFauxModels, makeTempDir, waitFor } from './helpers.js'
import { apiCall } from './helpers/http-api.js'
import { createEnvFabric } from '@helmx/envfabric'

type FauxHandle = ReturnType<typeof makeFauxModels>['faux']

/** Drive one turn into a terminal provider failure and wait until the summary reports it. */
async function failTurn(
  kernel: KernelRuntime,
  faux: FauxHandle,
  conversationId: number,
  text: string,
  detail: string,
): Promise<void> {
  faux.setResponses([fauxAssistantMessage('x', { errorMessage: detail, stopReason: 'error' })])
  await kernel.conversations.submitInput(conversationId, text).catch(() => {})
  await kernel.conversations.waitForIdle(conversationId).catch(() => {})
  await waitFor(() => kernel.conversations.getConversation(conversationId).status === 'error')
}

/** Active SDK agent model ('provider/modelId'): the execution state a display-flag PATCH must never rewrite. */
async function sdkActiveModelOf(kernel: KernelRuntime, conversationId: number): Promise<string> {
  const harness = (kernel as unknown as { harness: Parameters<typeof getSdkConversation>[0] }).harness
  const conversation = await getSdkConversation(harness, conversationId, BACKGROUND_CONTEXT)
  assert.ok(conversation, `SDK conversation ${conversationId} should exist`)
  const agent = await conversation.agent(BACKGROUND_CONTEXT)
  return `${agent.model?.provider}/${agent.model?.modelId}`
}

interface Env {
  dataDir: string
  faux: FauxHandle
  kernel: KernelRuntime
  upserts: ConversationSummary[]
  stopRecording: () => void
  close(): Promise<void>
}

async function makeEnv(prefix: string): Promise<Env> {
  const dataDir = await makeTempDir(prefix)
  const { models, faux } = makeFauxModels()
  const kernel = await KernelRuntime.open({
    execution: createEnvFabric,
    platform: createPlatform,
    dataDir,
    cwd: dataDir,
    model: 'faux/faux-1',
    models,
  })
  const upserts: ConversationSummary[] = []
  const stopRecording = kernel.events.subscribe((frame: HelmxEventFrame) => {
    if (frame.event.type !== 'conversation.upsert') return
    const conversation = (frame.event as { conversation?: ConversationSummary }).conversation
    if (conversation?.id === 1) upserts.push(conversation)
  })
  return {
    dataDir,
    faux,
    kernel,
    upserts,
    stopRecording,
    async close() {
      stopRecording()
      try {
        await kernel.close()
      } finally {
        await cleanupDir(dataDir)
      }
    },
  }
}

test('failed terminal state: lastError passes through to getConversation and conversation.upsert; clears on next succeeded turn', { timeout: 60_000 }, async () => {
  const env = await makeEnv('helmx-last-error-basic-')
  try {
    // First turn fails: faux returns stopReason=error + errorMessage.
    env.faux.setResponses([
      fauxAssistantMessage('x', { errorMessage: 'provider 503 quota exceeded', stopReason: 'error' }),
    ])
    await env.kernel.conversations.submitInput(1, 'failing question').catch(() => {})
    await env.kernel.conversations.waitForIdle(1).catch(() => {})
    await waitFor(() => env.kernel.conversations.getConversation(1).status === 'error')

    // getConversation (API query path) carries the concrete error.
    const summary = env.kernel.conversations.getConversation(1)
    assert.equal(summary.status, 'error')
    assert.ok(summary.lastError, 'failed terminal state summary should carry lastError')
    assert.ok(
      summary.lastError!.startsWith('model_error'),
      `lastError should include reason prefix, actual: ${summary.lastError}`,
    )
    assert.ok(
      summary.lastError!.includes('provider 503 quota exceeded'),
      `lastError should include concrete detail, actual: ${summary.lastError}`,
    )

    // conversation.upsert events (SSE path) also carry it (first error frame already includes the reason).
    const errorFrames = env.upserts.filter((c) => c.status === 'error')
    assert.ok(errorFrames.length >= 1, `should emit error upsert frame, actual: ${JSON.stringify(env.upserts.map((c) => c.status))}`)
    assert.ok(
      errorFrames[0]!.lastError?.includes('provider 503 quota exceeded'),
      `first error upsert frame should already carry reason, actual: ${errorFrames[0]!.lastError}`,
    )

    // Second turn succeeds: error status and lastError clear together (run restart clears runFailure).
    env.faux.setResponses([fauxAssistantMessage('recovered answer')])
    await env.kernel.conversations.submitInput(1, 'ask again')
    await env.kernel.conversations.waitForIdle(1)
    await waitFor(() => env.kernel.conversations.getConversation(1).status === 'done')
    const after = env.kernel.conversations.getConversation(1)
    assert.equal(after.status, 'done')
    assert.equal(after.lastError, undefined, 'lastError should clear after succeeded turn')
    const lastErrorFrames = env.upserts.filter((c) => c.lastError !== undefined)
    assert.ok(
      lastErrorFrames.every((c) => c.status === 'error'),
      'lastError should only appear on error-state summaries',
    )
  } finally {
    await env.close()
  }
})

test('failure durability: lastError stays visible across process restart (authoritative state in pi.live)', { timeout: 60_000 }, async () => {
  const dataDir = await makeTempDir('helmx-last-error-restart-')
  const { models, faux } = makeFauxModels()
  const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir, cwd: dataDir, model: 'faux/faux-1', models })
  try {
    // Use a non-retryable terminal provider error so a single faux response settles directly into runFailure
    // without triggering pi-ai's transient retry loop (which exhausts the 1-item faux queue on retry).
    faux.setResponses([
      fauxAssistantMessage('x', { errorMessage: 'upstream authentication failed', stopReason: 'error' }),
    ])
    await kernel.conversations.submitInput(1, 'failure before restart').catch(() => {})
    await kernel.conversations.waitForIdle(1).catch(() => {})
    await waitFor(() => kernel.conversations.getConversation(1).status === 'error')
    assert.ok(kernel.conversations.getConversation(1).lastError?.includes('upstream authentication failed'))
  } finally {
    await kernel.close()
  }

  // Restart: rely on pi.live.runFailure to restore error status and diagnostic summary.
  const { models: models2 } = makeFauxModels()
  const kernel2 = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir, cwd: dataDir, model: 'faux/faux-1', models: models2 })
  try {
    const summary = kernel2.conversations.getConversation(1)
    assert.equal(summary.status, 'error', 'error status should remain after restart')
    assert.ok(
      summary.lastError?.includes('upstream authentication failed'),
      `lastError should remain visible after restart, actual: ${summary.lastError}`,
    )
  } finally {
    await kernel2.close().catch(() => {})
    await cleanupDir(dataDir)
  }
})

test('redaction: when error detail echoes a registered stash secret, lastError shows only placeholder', { timeout: 60_000 }, async () => {
  const env = await makeEnv('helmx-last-error-redact-')
  try {
    const secretValue = 'sk-helmx-test-9f3ab2c7deadbeef'
    const conversation = await env.kernel.conversations.createConversation()
    env.kernel.stash.addRedaction(secretValue)
    const placeholder = '[REDACTED]'

    // Provider error detail echoes secret plaintext (simulating upstream response echoing request headers/params).
    env.faux.setResponses([
      fauxAssistantMessage('x', { errorMessage: `upstream 401 key=${secretValue}`, stopReason: 'error' }),
    ])
    await env.kernel.conversations.submitInput(conversation.id, 'failure carrying secret').catch(() => {})
    await env.kernel.conversations.waitForIdle(conversation.id).catch(() => {})
    await waitFor(() => env.kernel.conversations.getConversation(conversation.id).status === 'error')

    const summary = env.kernel.conversations.getConversation(conversation.id)
    assert.ok(summary.lastError, 'failed summary should carry lastError')
    assert.ok(
      !summary.lastError!.includes(secretValue),
      `lastError must not leak secret plaintext, actual: ${summary.lastError}`,
    )
    assert.ok(
      summary.lastError!.includes(placeholder),
      `secret should appear as placeholder, actual: ${summary.lastError}`,
    )
  } finally {
    await env.close()
  }
})

test('semantic equality granularity: same error status with changed error content emits summary update', { timeout: 60_000 }, async () => {
  const env = await makeEnv('helmx-last-error-dedup-')
  try {
    // First failure.
    env.faux.setResponses([
      fauxAssistantMessage('x', { errorMessage: 'first failure', stopReason: 'error' }),
    ])
    await env.kernel.conversations.submitInput(1, 'first run').catch(() => {})
    await env.kernel.conversations.waitForIdle(1).catch(() => {})
    await waitFor(() => env.kernel.conversations.getConversation(1).status === 'error')
    assert.ok(env.kernel.conversations.getConversation(1).lastError?.includes('first failure'))

    // Second failure (different error text): status stays error, but changed lastError must push an update.
    env.faux.setResponses([
      fauxAssistantMessage('x', { errorMessage: 'second different failure', stopReason: 'error' }),
    ])
    await env.kernel.conversations.submitInput(1, 'second run').catch(() => {})
    await env.kernel.conversations.waitForIdle(1).catch(() => {})
    await waitFor(() => env.kernel.conversations.getConversation(1).lastError?.includes('second different failure') === true)
    const latest = env.kernel.conversations.getConversation(1).lastError
    assert.ok(latest !== undefined)
    assert.ok(
      !latest.includes('first failure'),
      'lastError should reflect the latest failure',
    )
    const errorFrames = env.upserts.filter((c) => c.status === 'error')
    assert.ok(errorFrames.some((c) => c.lastError?.includes('first failure')))
    assert.ok(errorFrames.some((c) => c.lastError?.includes('second different failure')))
  } finally {
    await env.close()
  }
})

test('clearError: acknowledging a failure clears it everywhere, survives restart, and a new failure reports again', { timeout: 60_000 }, async () => {
  const dataDir = await makeTempDir('helmx-last-error-ack-')
  const { models, faux } = makeFauxModels()
  const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir, cwd: dataDir, model: 'faux/faux-1', models })
  const upserts: ConversationSummary[] = []
  const stopRecording = kernel.events.subscribe((frame: HelmxEventFrame) => {
    if (frame.event.type !== 'conversation.upsert') return
    const conversation = (frame.event as { conversation?: ConversationSummary }).conversation
    if (conversation?.id === 1) upserts.push(conversation)
  })
  try {
    await failTurn(kernel, faux, 1, 'failure to acknowledge', 'first failure')
    assert.deepEqual(
      kernel.conversations.listConversations({ status: 'error' }).map((c) => c.id),
      [1],
      'precondition: the failed conversation is listed under status=error',
    )

    // 1. PATCH { clearError: true }: the returned summary, the read API, status-filtered lists and SSE frames agree.
    upserts.length = 0
    const cleared = await kernel.conversations.updateConversation(1, { clearError: true })
    assert.notEqual(cleared.status, 'error')
    assert.equal(cleared.lastError, undefined)
    assert.equal(kernel.conversations.getConversation(1).status, cleared.status)
    assert.deepEqual(kernel.conversations.listConversations({ status: 'error' }), [])
    assert.ok(upserts.length >= 1, 'clearError must publish conversation.upsert')
    assert.ok(
      upserts.every((c) => c.status !== 'error' && c.lastError === undefined),
      `published frames must carry the cleared state, actual: ${JSON.stringify(upserts.map((c) => [c.status, c.lastError]))}`,
    )

    // 4. The same failure is still recorded: clearError: false restores the error report.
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

  // 2. Restart: pi.live.runFailure and the acknowledged taskId both persist, so the error stays cleared.
  const { models: models2, faux: faux2 } = makeFauxModels()
  const kernel2 = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir, cwd: dataDir, model: 'faux/faux-1', models: models2 })
  try {
    const afterRestart = kernel2.conversations.getConversation(1)
    assert.notEqual(afterRestart.status, 'error', 'acknowledged failure must stay cleared after restart')
    assert.equal(afterRestart.lastError, undefined)
    assert.deepEqual(kernel2.conversations.listConversations({ status: 'error' }), [])

    // 3. A new failure carries a different taskId and reports again without any reset logic.
    await failTurn(kernel2, faux2, 1, 'fail again after restart', 'second failure')
    const again = kernel2.conversations.getConversation(1)
    assert.equal(again.status, 'error', 'a new failure must report again')
    assert.ok(again.lastError?.includes('second failure'), `actual: ${again.lastError}`)
    assert.deepEqual(kernel2.conversations.listConversations({ status: 'error' }).map((c) => c.id), [1])
  } finally {
    await kernel2.close().catch(() => {})
    await cleanupDir(dataDir)
  }
})

test('clearError without a residual failure succeeds as a no-op and never masks the next failure', { timeout: 60_000 }, async () => {
  const env = await makeEnv('helmx-last-error-ack-nofailure-')
  try {
    const before = env.kernel.conversations.getConversation(1)
    assert.notEqual(before.status, 'error')
    env.upserts.length = 0

    // 5. Nothing to acknowledge: status is unchanged and the patch still advances stateChangeSeq per CAS rules.
    const patched = await env.kernel.conversations.updateConversation(1, { clearError: true })
    assert.equal(patched.status, before.status)
    assert.equal(patched.lastError, undefined)
    assert.equal(patched.stateChangeSeq, before.stateChangeSeq + 1)
    assert.equal(env.kernel.conversations.getConversation(1).status, before.status)
    assert.ok(env.upserts.length >= 1, 'clearError must publish conversation.upsert even as a no-op')

    // The no-op acknowledgement recorded nothing, so the first real failure still reports.
    await failTurn(env.kernel, env.faux, 1, 'first real failure', 'nothing was acknowledged')
    assert.ok(env.kernel.conversations.getConversation(1).lastError?.includes('nothing was acknowledged'))
  } finally {
    await env.close()
  }
})

test('display-flag-only patches never touch execution configuration: a runtime model override survives clearError and unread PATCHes', { timeout: 60_000 }, async () => {
  const dataDir = await makeTempDir('helmx-last-error-flags-')
  const { models, faux } = makeFauxModels({ models: [{ id: 'faux-1' }, { id: 'faux-2' }] })
  const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir, cwd: dataDir, model: 'faux/faux-1', models })
  try {
    await failTurn(kernel, faux, 1, 'fail before switching model', 'boom before override')

    // The idle failed conversation runs on a transient runtime model; its baseline (global default faux/faux-1) stays untouched.
    await kernel.conversations.setConversationRuntimeModel(1, { model: 'faux/faux-2' })
    const overridden = kernel.conversations.getConversation(1)
    assert.equal(overridden.runtimeModelOverride, true)
    assert.equal(overridden.model, 'faux/faux-2')
    assert.equal(await sdkActiveModelOf(kernel, 1), 'faux/faux-2')

    // 6. clearError must neither depend on model resolution nor write the baseline model back into the SDK.
    const cleared = await kernel.conversations.updateConversation(1, { clearError: true })
    assert.notEqual(cleared.status, 'error')
    assert.equal(cleared.runtimeModelOverride, true)
    assert.equal(cleared.model, 'faux/faux-2')
    assert.equal(await sdkActiveModelOf(kernel, 1), 'faux/faux-2', 'clearError must keep the active runtime model')

    // Same minimal path for a pure unread toggle.
    const unread = await kernel.conversations.updateConversation(1, { unread: true })
    assert.equal(unread.unread, true)
    assert.equal(unread.runtimeModelOverride, true)
    assert.equal(await sdkActiveModelOf(kernel, 1), 'faux/faux-2', 'unread-only patch must keep the active runtime model')
  } finally {
    await kernel.close()
    await cleanupDir(dataDir)
  }
})

test('clearError is bound to the state the caller saw: a stale expectedStateSeq is rejected (409) without acknowledging the failure', { timeout: 60_000 }, async () => {
  const env = await makeEnv('helmx-last-error-ack-cas-')
  try {
    await failTurn(env.kernel, env.faux, 1, 'failure behind a stale watermark', 'stale cas failure')
    const seqNow = env.kernel.conversations.getConversation(1).stateChangeSeq

    // Both real entries reject an older watermark: the core action (run_action / CLI) and HTTP PATCH (Web "Ignore").
    const viaAction = await apiCall(env.kernel, 'POST', `/api/actions/${encodeURIComponent('core:conversations')}/update`, {
      input: { conversationId: 1, clearError: true, expectedStateSeq: seqNow - 1 },
    })
    assert.equal(viaAction.status, 409)
    assert.equal(viaAction.code, 'state_seq_conflict')
    const viaHttp = await apiCall(env.kernel, 'PATCH', '/api/conversations/1', {
      clearError: true,
      expectedStateSeq: seqNow - 1,
    })
    assert.equal(viaHttp.status, 409)
    assert.equal(viaHttp.code, 'state_seq_conflict')

    // Nothing was written: the failure keeps reporting and no acknowledgement was recorded.
    const untouched = env.kernel.conversations.getConversation(1)
    assert.equal(untouched.status, 'error')
    assert.ok(untouched.lastError?.includes('stale cas failure'), `actual: ${untouched.lastError}`)
    assert.equal(untouched.stateChangeSeq, seqNow)
    const store = (env.kernel as unknown as { store: { getConv(id: number): { failureAckTaskId?: number } | undefined } }).store
    assert.equal(store.getConv(1)?.failureAckTaskId, undefined)

    // The watermark the caller actually saw is accepted and clears the failure.
    const fresh = await apiCall(env.kernel, 'PATCH', '/api/conversations/1', {
      clearError: true,
      expectedStateSeq: seqNow,
    })
    assert.equal(fresh.status, 200)
    assert.notEqual(fresh.body.status, 'error')
    assert.equal(env.kernel.conversations.getConversation(1).status, fresh.body.status)
  } finally {
    await env.close()
  }
})
