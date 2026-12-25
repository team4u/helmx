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
import { createHubHandler } from '@helmx/hub-http'
import { openHelmxDatabase } from '@helmx/kernel/testing'
import { COMPOSER_STATUS_SLOT, HelmxError } from '@helmx/protocol'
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
  const summary = kernel.plugins.list().find((item) => item.id === CONTEXT_RECEIPT_PLUGIN_ID)
  assert.ok(summary, '组合根必须注册 builtin:context-receipt')
  assert.equal(summary.enabled, true)

  const slot = kernel.plugins
    .listUi()
    .find(
      (item) =>
        item.pluginId === CONTEXT_RECEIPT_PLUGIN_ID &&
        (item.spec as { target?: string }).target === COMPOSER_STATUS_SLOT,
    )
  assert.ok(slot, '默认启用即向 COMPOSER_STATUS_SLOT 注册药丸')
  assert.equal((slot.spec as { order?: number }).order, 5, '上下文胶囊须排在 token-speed (10) 与 magpie (20) 之前')

  const client = await kernel.plugins.getClientModule(CONTEXT_RECEIPT_PLUGIN_ID, 'index.tsx')
  assert.ok(client.code.length > 0)
  assert.match(client.code, /ContextReceiptPill/)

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
  const handler = createHubHandler(kernel)
  const procToken = kernel.processTokens.createProcessToken()
  try {
    const docRes = await handler(
      new Request(
        `http://127.0.0.1:3202/api/plugins/${encodeURIComponent(CONTEXT_RECEIPT_PLUGIN_ID)}/docs/${CONTEXT_RECEIPT_DOC}?conversationId=${conv.id}`,
        { headers: { authorization: `Bearer ${procToken.token}` } },
      ),
    )
    assert.equal(docRes.status, 200)
    const docJson = (await docRes.json()) as { value: ContextReceiptSessionDoc | null }
    assert.equal(docJson.value?.latest.seq, 1)

    const actRes = await handler(
      new Request(
        `http://127.0.0.1:3202/api/actions/${encodeURIComponent(CONTEXT_RECEIPT_PLUGIN_ID)}/get`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${procToken.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ input: { conversationId: conv.id } }),
        },
      ),
    )
    assert.equal(actRes.status, 200)
    const actJson = (await actRes.json()) as ContextReceiptGetResult
    assert.equal(actJson.latest?.seq, 1)
  } finally {
    procToken.dispose()
  }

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
  await kernel.plugins.disable(CONTEXT_RECEIPT_PLUGIN_ID)
  assert.equal(
    kernel.plugins.listUi().some((item) => item.pluginId === CONTEXT_RECEIPT_PLUGIN_ID),
    false,
  )
  assert.throws(receipt, (err: unknown) => err instanceof HelmxError && err.status === 404)
  await kernel.plugins.enable(CONTEXT_RECEIPT_PLUGIN_ID)
  assert.equal(receipt(), null)

  // 7. Zero SQLite persistence in helmx_plugin_session_docs
  await app.close()
  const db = await openHelmxDatabase(dataDir)
  try {
    const rows = await db.db.all<{ conversation_id: number }>(
      'SELECT conversation_id FROM helmx_plugin_session_docs WHERE plugin_id = ? AND name = ?',
      CONTEXT_RECEIPT_PLUGIN_ID,
      CONTEXT_RECEIPT_DOC,
    )
    assert.equal(rows.length, 0, 'durable: false must never write to SQLite helmx_plugin_session_docs')
  } finally {
    await db.close()
  }
})
