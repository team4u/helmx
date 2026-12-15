import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { openTestRuntimeCtx } from './helpers/runtime-fixture.js'
import type { CleanupRegistrar } from './helpers.js'

function sqliteTablesContaining(dbPath: string, needle: string): string[] {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
    return tables
      .filter(({ name }) => (db.prepare(`SELECT * FROM "${name}"`).all() as unknown[]).map((r) => JSON.stringify(r)).join('\n').includes(needle))
      .map((t) => t.name)
  } finally {
    db.close()
  }
}

async function openEnv(t: CleanupRegistrar, prefix: string) {
  const ctx = await openTestRuntimeCtx(t, { prefix })
  const toolDeps = (ctx.runtime as unknown as { toolDeps: { processToken(scope?: { nodeId: string; conversationId?: number }): string | undefined } }).toolDeps
  const managedToken = toolDeps.processToken()
  const scopedManagedToken = toolDeps.processToken({ nodeId: 'local', conversationId: 1 })
  assert.ok(managedToken)
  assert.match(scopedManagedToken ?? '', /^hxp~local~1~[0-9a-f]{64}~[0-9a-f]{64}$/)
  return { ...ctx, managedToken, scopedManagedToken: scopedManagedToken! }
}

test('direct input with managed token & stash secret is redacted end-to-end across model, title, entry, FTS, and SQLite', async (t) => {
  const { runtime, dir, faux, managedToken, scopedManagedToken } = await openEnv(t, 'helmx-input-redact-direct-')
  const conv = await runtime.conversations.createConversation()
  runtime.stash.addRedaction('sk-secret-plain-value-9f3k')

  const requests: string[] = []
  faux.setResponses([(ctx) => { requests.push(JSON.stringify(ctx.messages)); return fauxAssistantMessage('received') }])
  await runtime.conversations.submitInput(
    conv.id,
    `credential is ${managedToken} and scoped ${scopedManagedToken} and sk-secret-plain-value-9f3k, plus meta`,
    { meta: { token: managedToken, scoped: scopedManagedToken, key: 'sk-secret-plain-value-9f3k' } },
  )
  await runtime.conversations.waitForIdle(conv.id)

  assert.equal(requests.length, 1)
  assert.ok(!requests[0]!.includes(managedToken) && !requests[0]!.includes('sk-secret-plain-value-9f3k') && requests[0]!.includes('[REDACTED]'))

  const dbPath = join(dir, 'state.sqlite')
  assert.deepEqual(sqliteTablesContaining(dbPath, managedToken), [])
  assert.deepEqual(sqliteTablesContaining(dbPath, 'sk-secret-plain-value-9f3k'), [])

  const meta = runtime.conversations.getConversation(conv.id)
  assert.ok(meta.title.includes('[REDACTED]') && !meta.title.includes(managedToken))

  const detail = await runtime.conversations.getConversationDetail(conv.id)
  const input = detail.entries.find((e) => e.kind === 'helmx.input')?.data as { text: string; meta: Record<string, unknown> } | undefined
  assert.ok(input && !input.text.includes(managedToken) && input.text.includes('credential is [REDACTED] and scoped hxp~local~1~[REDACTED]~'))
  assert.equal(input.meta.token, '[REDACTED]')
  assert.ok(typeof input.meta.scoped === 'string' && !input.meta.scoped.includes(managedToken))
  assert.equal(input.meta.key, '[REDACTED]')

  const { hits } = await runtime.conversations.search('[REDACTED]')
  assert.ok(hits.length >= 1)
  for (const hit of hits) assert.ok(!JSON.stringify(hit).includes(managedToken))
})

test('input hook transform secrets are redacted across model, SQLite, and turn_settled while preserving transform semantics', async (t) => {
  const { runtime, dir, faux, managedToken } = await openEnv(t, 'helmx-input-redact-transform-')
  await runtime.plugins.register({
    id: 'test:inject-secret',
    definePlugin: (ctx) => {
      ctx.hook.onInput((payload) => ({
        action: 'transform',
        value: { ...payload, input: { ...payload.input, text: `${payload.input.text} additional secret ${managedToken}`, meta: { injected: managedToken } } },
      }))
    },
  })

  const requests: string[] = []
  faux.setResponses([(ctx) => { requests.push(JSON.stringify(ctx.messages)); return fauxAssistantMessage('received transform input') }])
  await runtime.conversations.submitInput(1, 'original input')
  await runtime.conversations.waitForIdle(1)

  assert.equal(requests.length, 1)
  assert.ok(!requests[0]!.includes(managedToken) && requests[0]!.includes('additional secret') && requests[0]!.includes('[REDACTED]'))
  assert.deepEqual(sqliteTablesContaining(join(dir, 'state.sqlite'), managedToken), [])

  const settledTexts: string[] = []
  await runtime.plugins.register({
    id: 'test:settled-observer',
    definePlugin: (ctx) => { ctx.hook.onTurnSettled((payload) => { settledTexts.push(...payload.inputs.map((i) => i.text)) }) },
  })
  faux.setResponses([fauxAssistantMessage('second turn')])
  await runtime.conversations.submitInput(1, `once again ${managedToken}`)
  await runtime.conversations.waitForIdle(1)
  assert.ok(settledTexts.length >= 1 && settledTexts.every((text) => !text.includes(managedToken)))
})
