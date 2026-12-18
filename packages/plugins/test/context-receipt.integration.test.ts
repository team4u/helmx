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
import { afterAll, beforeAll, test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { createHubHandler } from '@helmx/hub-http'
import { openHelmxDatabase } from '@helmx/kernel/testing'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { COMPOSER_STATUS_SLOT, HelmxError } from '@helmx/protocol'
import { disableMemoryDreamSchedule } from '@helmx/test-kit'
import { createHelmx } from '../../hub/src/app.js'
import {
  CONTEXT_RECEIPT_DOC,
  CONTEXT_RECEIPT_PLUGIN_ID,
  type ContextReceiptGetResult,
  type ContextReceiptHistoryResult,
  type ContextReceiptSessionDoc,
} from '../src/context-receipt/contracts.js'
import {
  cleanupDir,
  makeFauxProvider,
  makeTempDir,
  type FauxProviderHandle,
} from './helpers/plugin-test-env.js'

interface Env {
  dataDir: string
  faux: FauxProviderHandle
  app: Awaited<ReturnType<typeof createHelmx>>
  close(): Promise<void>
}

let sharedEnv: Env
let sharedClosed = false

beforeAll(async () => {
  const dataDir = await makeTempDir('helmx-context-receipt-it-')
  const faux = makeFauxProvider({ models: [{ id: 'faux-1' }, { id: 'faux-2' }] })
  const app = await createHelmx({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    cwd: dataDir,
    model: 'faux/faux-1',
    providers: [faux.provider],
  })
  await disableMemoryDreamSchedule(app.kernel)
  sharedEnv = {
    dataDir,
    faux,
    app,
    async close() {
      await app.close().catch(() => {})
      await cleanupDir(dataDir)
    },
  }
})

afterAll(async () => {
  if (!sharedClosed) await sharedEnv?.close()
  else await cleanupDir(sharedEnv.dataDir)
})

function receiptDocOf(env: Env, conversationId: number): ContextReceiptSessionDoc | null {
  const doc = env.app.kernel.plugins.getPublicSessionDoc(
    CONTEXT_RECEIPT_PLUGIN_ID,
    CONTEXT_RECEIPT_DOC,
    conversationId,
  )
  return (doc.value as ContextReceiptSessionDoc | null) ?? null
}

test('context-receipt 集成：默认启用/UI就绪 → 稳定与真实漂移对比 → 模型切换不误报 → reset → 零SQLite写 → 停重启用', async () => {
  const env = sharedEnv
  const summary = env.app.kernel.plugins.list().find((item) => item.id === CONTEXT_RECEIPT_PLUGIN_ID)
  assert.ok(summary, '组合根必须注册 builtin:context-receipt')
  assert.equal(summary.enabled, true)

  const slot = env.app.kernel.plugins
    .listUi()
    .find(
      (item) =>
        item.pluginId === CONTEXT_RECEIPT_PLUGIN_ID &&
        (item.spec as { target?: string }).target === COMPOSER_STATUS_SLOT,
    )
  assert.ok(slot, '默认启用即向 COMPOSER_STATUS_SLOT 注册药丸')
  assert.equal((slot.spec as { order?: number }).order, 5, '上下文胶囊须排在 token-speed (10) 与 magpie (20) 之前')

  const client = await env.app.kernel.plugins.getClientModule(CONTEXT_RECEIPT_PLUGIN_ID, 'index.tsx')
  assert.ok(client.code.length > 0)
  assert.match(client.code, /ContextReceiptPill/)

  // Disable builtin:title so title auto-generation never consumes faux responses out of turn
  await env.app.kernel.plugins.disable('builtin:title')

  const conv = await env.app.kernel.conversations.createConversation({ title: 'receipt e2e' })
  env.faux.setResponses([
    fauxAssistantMessage('reply 1'),
    fauxAssistantMessage('reply 2'),
    fauxAssistantMessage('reply 3'),
    fauxAssistantMessage('reply 4'),
    fauxAssistantMessage('reply 5'),
  ])

  // 1. Initial turn
  await env.app.kernel.conversations.submitInput(conv.id, 'first prompt')
  await env.app.kernel.conversations.waitForIdle(conv.id)
  const doc1 = receiptDocOf(env, conv.id)
  assert.ok(doc1 !== null)
  assert.equal(doc1.latest.seq, 1)
  assert.equal(doc1.latest.model, 'faux/faux-1')
  assert.equal(doc1.latest.outcome, 'ok')
  assert.ok(doc1.latest.measuredUsage !== undefined, 'settled ok turn captures faux provider measuredUsage')
  assert.ok(doc1.latest.measuredUsage.promptTokens > 0)
  assert.ok(doc1.latest.measuredUsage.outputTokens > 0)
  assert.ok(doc1.latest.measuredUsage.cacheHitRate >= 0 && doc1.latest.measuredUsage.cacheHitRate <= 1)
  assert.equal(doc1.latest.estimatedTokensDelta, undefined)
  assert.equal(doc1.latest.promptTokensDelta, undefined)
  assert.equal(doc1.latest.baselineStatus, 'reset')
  assert.equal(doc1.latest.resetReason, 'initial')
  assert.equal(doc1.latest.prefixChanged, false)
  assert.ok(doc1.latest.toolCount > 0)
  assert.ok(doc1.latest.sections.length > 0)

  // Verify HTTP doc + action parity
  const handler = createHubHandler(env.app.kernel)
  const procToken = env.app.kernel.processTokens.createProcessToken()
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
  await env.app.kernel.conversations.submitInput(conv.id, 'second prompt')
  await env.app.kernel.conversations.waitForIdle(conv.id)
  const doc2 = receiptDocOf(env, conv.id)!
  assert.equal(doc2.latest.seq, 2)
  assert.equal(doc2.latest.outcome, 'ok')
  assert.ok(doc2.latest.measuredUsage !== undefined)
  assert.equal(typeof doc2.latest.estimatedTokensDelta, 'number')
  assert.equal(typeof doc2.latest.promptTokensDelta, 'number')
  assert.equal(doc2.latest.baselineStatus, 'stable')
  assert.equal(doc2.latest.prefixChanged, false)
  assert.equal(doc2.latest.prefixSha256, doc1.latest.prefixSha256)
  assert.equal(doc2.historyCount, 2)

  // 3. Dynamically disable builtin:steps (removes update_steps tool on same model) -> drifted!
  await env.app.kernel.plugins.disable('builtin:steps')
  await env.app.kernel.conversations.submitInput(conv.id, 'third prompt')
  await env.app.kernel.conversations.waitForIdle(conv.id)
  const doc3 = receiptDocOf(env, conv.id)!
  assert.equal(doc3.latest.seq, 3)
  assert.equal(doc3.latest.baselineStatus, 'drifted')
  assert.equal(doc3.latest.prefixChanged, true)
  assert.ok(doc3.latest.changedReasons.includes('tools_changed'))
  assert.ok(doc3.latest.removedToolNames.includes('update_steps'))

  // 4. Switch conversation model -> baseline reset, NO false drift alarm & no cross-model deltas
  await env.app.kernel.conversations.updateConversation(conv.id, { model: 'faux/faux-2' })
  await env.app.kernel.conversations.submitInput(conv.id, 'fourth prompt')
  await env.app.kernel.conversations.waitForIdle(conv.id)
  const doc4 = receiptDocOf(env, conv.id)!
  assert.equal(doc4.latest.seq, 4)
  assert.equal(doc4.latest.model, 'faux/faux-2')
  assert.equal(doc4.latest.outcome, 'ok')
  assert.equal(doc4.latest.baselineStatus, 'reset')
  assert.equal(doc4.latest.resetReason, 'model_changed')
  assert.equal(doc4.latest.prefixChanged, false)
  assert.equal(doc4.latest.estimatedTokensDelta, undefined)
  assert.equal(doc4.latest.promptTokensDelta, undefined)

  // History action returns all 4 newest first
  const historyRes = (await env.app.kernel.plugins.invokeAction(
    CONTEXT_RECEIPT_PLUGIN_ID,
    'history',
    { conversationId: conv.id, limit: 10 },
  )) as ContextReceiptHistoryResult
  assert.deepEqual(
    historyRes.receipts.map((r) => r.seq),
    [4, 3, 2, 1],
  )

  // 5. resetConversation clears receipt doc to null, next turn -> context_boundary
  await env.app.kernel.conversations.resetConversation(conv.id, { handoff: 'reset handoff' })
  assert.equal(receiptDocOf(env, conv.id), null)
  await env.app.kernel.conversations.submitInput(conv.id, 'fifth prompt')
  await env.app.kernel.conversations.waitForIdle(conv.id)
  const doc5 = receiptDocOf(env, conv.id)!
  assert.equal(doc5.latest.seq, 5)
  assert.equal(doc5.latest.outcome, 'ok')
  assert.equal(doc5.latest.baselineStatus, 'reset')
  assert.equal(doc5.latest.resetReason, 'context_boundary')
  assert.equal(doc5.latest.prefixChanged, false)
  assert.equal(doc5.latest.estimatedTokensDelta, undefined)
  assert.equal(doc5.latest.promptTokensDelta, undefined)

  // 6. Disable & re-enable removes UI & doc, and restarts clean without stale memory
  await env.app.kernel.plugins.disable(CONTEXT_RECEIPT_PLUGIN_ID)
  assert.equal(
    env.app.kernel.plugins.listUi().some((item) => item.pluginId === CONTEXT_RECEIPT_PLUGIN_ID),
    false,
  )
  assert.throws(
    () =>
      env.app.kernel.plugins.getPublicSessionDoc(
        CONTEXT_RECEIPT_PLUGIN_ID,
        CONTEXT_RECEIPT_DOC,
        conv.id,
      ),
    (err: unknown) => err instanceof HelmxError && err.status === 404,
  )
  await env.app.kernel.plugins.enable(CONTEXT_RECEIPT_PLUGIN_ID)
  assert.equal(receiptDocOf(env, conv.id), null)

  // 7. Zero SQLite persistence in helmx_plugin_session_docs
  await env.app.close()
  sharedClosed = true
  const db = await openHelmxDatabase(env.dataDir)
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
