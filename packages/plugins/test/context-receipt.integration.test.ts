/**
 * builtin:context-receipt full Hub integration tests (`createHelmx` + `faux` multi-model + SQLite + HTTP):
 * - Default enabled on `createHelmx`, `COMPOSER_STATUS_SLOT` registered & compiled `client/index.tsx` ready;
 * - Initial turn -> `sessionDoc('receipt')` + `get` / `history` actions populated, zero SQLite writes;
 * - Repeat turn under same model & prefix -> `baselineStatus: 'stable'`, `prefixChanged: false`;
 * - Disabling another built-in plugin dynamically alters prompt sections/tools on same model ->
 *   `baselineStatus: 'drifted'`, `prefixChanged: true` with exact `changedReasons`;
 * - Switching conversation model (`faux/faux-1` -> `faux/faux-2`) -> `baselineStatus: 'reset'`,
 *   `resetReason: 'model_changed'`, `prefixChanged: false` (no false drift alarm);
 * - `resetConversation` clears `sessionDoc('receipt')` to `null` and next turn reports `context_boundary`;
 * - Disabling & re-enabling `builtin:context-receipt` removes UI/docs cleanly and leaves memory cleared.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { composerStatus, withProcessApi } from './plugin-session.js'
import { openHelmxApp } from './helpers/hub-app-harness.js'
import {
  CONTEXT_RECEIPT_DOC,
  CONTEXT_RECEIPT_PLUGIN_ID,
  type ContextReceiptGetResult,
  type ContextReceiptHistoryResult,
  type ContextReceiptSessionDoc,
} from '../src/context-receipt/contracts.js'

test('context-receipt 集成：默认启用/UI就绪 → 稳定与真实漂移对比 → 模型切换不误报 → reset → 零SQLite写 → 停重启用', async t => {
  const { kernel, faux, dataDir, app } = await openHelmxApp({
    t, prefix: 'helmx-context-receipt-it-', fauxOptions: { models: [{ id: 'faux-1' }, { id: 'faux-2' }] },
  })
  const status = composerStatus(kernel, CONTEXT_RECEIPT_PLUGIN_ID, CONTEXT_RECEIPT_DOC)
  await status.assertRegistered(5, /ContextReceiptPill/)

  // Disable builtin:title so title auto-generation never consumes faux responses out of turn
  await kernel.plugins.disable('builtin:title')

  const conv = await kernel.conversations.createConversation({ title: 'receipt e2e' })
  faux.setResponses(Array.from({ length: 5 }, (_, i) => fauxAssistantMessage(`reply ${i + 1}`)))
  const receipt = () => (kernel.plugins.getPublicSessionDoc(CONTEXT_RECEIPT_PLUGIN_ID, CONTEXT_RECEIPT_DOC, conv.id).value as ContextReceiptSessionDoc | null) ?? null
  const turn = async (text: string, seq: number) => {
    await kernel.conversations.submitInput(conv.id, text)
    await kernel.conversations.waitForIdle(conv.id)
    const doc = receipt()
    assert.ok(doc)
    assert.equal(doc.latest.seq, seq)
    assert.equal(doc.latest.outcome, 'ok')
    return doc
  }
  const assertReset = (doc: ContextReceiptSessionDoc, reason: string) => {
    assert.equal(doc.latest.baselineStatus, 'reset')
    assert.equal(doc.latest.resetReason, reason)
    assert.equal(doc.latest.prefixChanged, false)
    assert.equal(doc.latest.estimatedTokensDelta, undefined)
    assert.equal(doc.latest.promptTokensDelta, undefined)
  }

  // 1. Initial turn
  const doc1 = await turn('first prompt', 1)
  assert.equal(doc1.latest.model, 'faux/faux-1')
  assert.ok(doc1.latest.measuredUsage !== undefined, 'settled ok turn captures faux provider measuredUsage')
  assert.ok(doc1.latest.measuredUsage.promptTokens > 0)
  assert.ok(doc1.latest.measuredUsage.outputTokens > 0)
  assert.ok(doc1.latest.measuredUsage.cacheHitRate >= 0 && doc1.latest.measuredUsage.cacheHitRate <= 1)
  assertReset(doc1, 'initial')
  assert.ok(doc1.latest.toolCount > 0)
  assert.ok(doc1.latest.sections.length > 0)

  // Verify HTTP doc + action parity
  await withProcessApi(kernel, conv.id, async request => {
    const id = encodeURIComponent(CONTEXT_RECEIPT_PLUGIN_ID)
    const doc = await request(`plugins/${id}/docs/${CONTEXT_RECEIPT_DOC}?conversationId=${conv.id}`)
    const action = await request(`actions/${id}/get`, { input: { conversationId: conv.id } })
    assert.deepEqual((await doc.json() as { value: ContextReceiptSessionDoc }).value, doc1)
    assert.deepEqual(await action.json() as ContextReceiptGetResult, { conversationId: conv.id, ...doc1 })
  })

  // 2. Second turn under same model & plugins -> stable + measured deltas
  const doc2 = await turn('second prompt', 2)
  assert.ok(doc2.latest.measuredUsage !== undefined)
  assert.equal(typeof doc2.latest.estimatedTokensDelta, 'number')
  assert.equal(typeof doc2.latest.promptTokensDelta, 'number')
  assert.equal(doc2.latest.baselineStatus, 'stable')
  assert.equal(doc2.latest.prefixChanged, false)
  assert.equal(doc2.latest.prefixSha256, doc1.latest.prefixSha256)
  assert.equal(doc2.historyCount, 2)

  // 3. Dynamically disable builtin:steps (removes update_steps tool on same model) -> drifted!
  await kernel.plugins.disable('builtin:steps')
  const doc3 = await turn('third prompt', 3)
  assert.equal(doc3.latest.baselineStatus, 'drifted')
  assert.equal(doc3.latest.prefixChanged, true)
  assert.ok(doc3.latest.changedReasons.includes('tools_changed'))
  assert.ok(doc3.latest.removedToolNames.includes('update_steps'))

  // 4. Switch conversation model -> baseline reset, NO false drift alarm & no cross-model deltas
  await kernel.conversations.updateConversation(conv.id, { model: 'faux/faux-2' })
  const doc4 = await turn('fourth prompt', 4)
  assert.equal(doc4.latest.model, 'faux/faux-2')
  assertReset(doc4, 'model_changed')

  // History action returns all 4 newest first
  const historyRes = (await kernel.plugins.invokeAction(
    CONTEXT_RECEIPT_PLUGIN_ID,
    'history',
    { conversationId: conv.id, limit: 10 },
  )) as ContextReceiptHistoryResult
  assert.deepEqual(
    historyRes.receipts.map((r) => r.seq),
    [4, 3, 2, 1],
  )

  // 5. resetConversation clears receipt doc to null, next turn -> context_boundary
  await kernel.conversations.resetConversation(conv.id, { handoff: 'reset handoff' })
  assert.equal(receipt(), null)
  const doc5 = await turn('fifth prompt', 5)
  assertReset(doc5, 'context_boundary')

  // 6. Disable & re-enable removes UI & doc, and restarts clean without stale memory
  await status.restart(conv.id)

  // 7. Zero SQLite persistence in helmx_plugin_session_docs
  await app.close()
  await status.assertTransient(dataDir)
})
