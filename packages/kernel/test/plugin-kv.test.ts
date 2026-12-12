/**
 * Per-plugin keyed KV storage (`ctx.kv<T>(namespace)` on `state.sqlite` `helmx_plugin_kv`) tests:
 * - CRUD (`get`/`set`/`delete`/`list`/`clear`/`flush`), prefix filtering & cursor pagination;
 * - Cross-plugin & cross-namespace isolation, restart persistence & corruption detection;
 * - Automatic SecretStash redaction (including quotes/newlines), per-entry size cap (413);
 * - Input validation, epoch guards (`stopWindow` flush / expired 409), 501 when unwired & `doctorPluginDir`.
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import type { PluginKvHandle } from '@helmx/protocol'
import { PLUGIN_KV_MAX_VALUE_BYTES } from '../src/plugins/index.js'
import { SecretStash } from '../src/services/index.js'
import { openHelmxDatabase } from '../src/runtime/sqlite.js'
import { HelmxStore } from '../src/runtime/store.js'
import { createGlobalDocumentStore, createPluginKvStore } from '../src/runtime/runtime-host-backend.js'
import { assertRejectsCode, doctorPluginDir, useTempDir, type CleanupRegistrar } from './helpers.js'
import { createTestPluginHost, throwsCode } from './helpers/plugins-fixture.js'
import { createTempDir, openStoreAt } from './helpers/runtime-fixture.js'

async function openKvEnv(
  t: CleanupRegistrar,
  options: { dir?: string; stash?: SecretStash; maxKvValueBytes?: number } = {},
) {
  const dir = options.dir ?? (await createTempDir(t, 'helmx-kv-'))
  const { database, store } = await openStoreAt(dir)
  const stash = options.stash ?? new SecretStash()
  const { host } = createTestPluginHost({
    dataDir: join(dir, 'plugins-data'),
    hostOverrides: { emitEvent: () => {}, redact: (text) => stash.redact(text) },
    redactText: (text) => stash.redact(text),
    docs: createGlobalDocumentStore(store) as never,
    kv: createPluginKvStore(store),
    maxKvValueBytes: options.maxKvValueBytes,
  })
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await host.dispose().catch(() => {})
    await store.close().catch(() => {})
    await database.close().catch(() => {})
  }
  t.onTestFinished(close)
  return { dir, database, store, stash, host, close }
}

test('ctx.kv: CRUD, prefix/cursor pagination, isolation, and restart persistence on state.sqlite', async (t) => {
  const dir = await useTempDir(t, 'helmx-kv-crud-')
  const env1 = await openKvEnv(t, { dir })
  let kvA!: PluginKvHandle<{ label: string; n: number }>
  let kvAOtherNs!: PluginKvHandle<string>
  let kvB!: PluginKvHandle<{ label: string }>

  await env1.host.register({
    id: 'plugin:alpha',
    definePlugin(ctx) {
      kvA = ctx.kv<{ label: string; n: number }>('items')
      kvAOtherNs = ctx.kv<string>('meta')
    },
  })
  await env1.host.register({
    id: 'plugin:beta',
    definePlugin(ctx) { kvB = ctx.kv<{ label: string }>('items') },
  })

  assert.equal(kvA.get('missing'), undefined)
  assert.equal(kvA.delete('missing'), false)
  assert.deepEqual(kvA.list(), { items: [] })

  kvA.set('task/003', { label: 'third', n: 3 })
  kvA.set('task/001', { label: 'first', n: 1 })
  kvA.set('task/002', { label: 'second', n: 2 })
  kvA.set('note/001', { label: 'note', n: 10 })
  kvAOtherNs.set('task/001', 'other-ns-value')
  kvB.set('task/001', { label: 'beta-value' })

  const read1 = kvA.get('task/001')!
  assert.deepEqual(read1, { label: 'first', n: 1 })
  read1.n = 999
  assert.equal(kvA.get('task/001')?.n, 1, 'caller mutation must not corrupt stored entry')

  const page1 = kvA.list({ prefix: 'task/', limit: 2 })
  assert.deepEqual(
    page1.items.map((i) => ({ key: i.key, value: i.value })),
    [
      { key: 'task/001', value: { label: 'first', n: 1 } },
      { key: 'task/002', value: { label: 'second', n: 2 } },
    ],
  )
  assert.equal(page1.nextCursor, 'task/002')
  assert.equal(typeof page1.items[0]!.updatedAt, 'number')

  const page2 = kvA.list({ prefix: 'task/', limit: 2, cursor: page1.nextCursor })
  assert.deepEqual(
    page2.items.map((i) => ({ key: i.key, value: i.value })),
    [{ key: 'task/003', value: { label: 'third', n: 3 } }],
  )
  assert.equal(page2.nextCursor, undefined)

  assert.equal(kvA.delete('task/002'), true)
  assert.equal(kvA.delete('task/002'), false)
  assert.equal(kvA.get('task/002'), undefined)

  kvAOtherNs.clear()
  assert.equal(kvAOtherNs.get('task/001'), undefined)
  assert.deepEqual(kvA.get('task/001'), { label: 'first', n: 1 })
  assert.deepEqual(kvB.get('task/001'), { label: 'beta-value' })

  await kvA.flush()
  await env1.close()

  // Reopen fresh SQLite database + HelmxStore + PluginHost -> verify full restart persistence
  const env2 = await openKvEnv(t, { dir })
  let kvA2!: PluginKvHandle<{ label: string; n: number }>
  let kvB2!: PluginKvHandle<{ label: string }>
  await env2.host.register({ id: 'plugin:alpha', definePlugin(ctx) { kvA2 = ctx.kv('items') } })
  await env2.host.register({ id: 'plugin:beta', definePlugin(ctx) { kvB2 = ctx.kv('items') } })

  assert.deepEqual(kvA2.list().items.map((i) => i.key), ['note/001', 'task/001', 'task/003'])
  assert.equal(kvA2.get('task/002'), undefined)
  assert.deepEqual(kvB2.get('task/001'), { label: 'beta-value' })
  await env2.close()

  // Corrupted JSON row fails explicitly on HelmxStore.load()
  const rawDb = await openHelmxDatabase(dir)
  t.onTestFinished(() => rawDb.close().catch(() => {}))
  await rawDb.db.run(
    "INSERT INTO helmx_plugin_kv (plugin_id, namespace, key, value_json, updated_at)" +
      " VALUES ('p:corrupt', 'ns', 'k', '{broken', 0)",
  )
  const corruptStore = new HelmxStore(rawDb)
  await assertRejectsCode(() => corruptStore.load(), 'store_data_corrupted')
})

test('ctx.kv: auto-redacts registered secrets via SecretStash before SQLite persistence', async (t) => {
  const stash = new SecretStash()
  const simpleSecret = 'sk-kv-secret-value-987654321'
  const trickySecret = 'tok-"quoted"\nline2-secret'
  stash.addRedaction(simpleSecret)
  stash.addRedaction(trickySecret)
  const env = await openKvEnv(t, { stash })

  let kv!: PluginKvHandle<{ token: string; nested: { raw: string } }>
  await env.host.register({ id: 'plugin:sec', definePlugin(ctx) { kv = ctx.kv('auth-cache') } })
  kv.set('entry-1', {
    token: `Bearer ${simpleSecret}`,
    nested: { raw: `before ${trickySecret} after` },
  })
  await kv.flush()

  const readBack = kv.get('entry-1')!
  assert.ok(!readBack.token.includes(simpleSecret))
  assert.ok(!readBack.nested.raw.includes(trickySecret))
  assert.match(readBack.token, /\[REDACTED\]/)
  assert.match(readBack.nested.raw, /\[REDACTED\]/)

  const row = await env.database.db.get<{ value_json: string }>(
    "SELECT value_json FROM helmx_plugin_kv WHERE plugin_id = 'plugin:sec'" +
      " AND namespace = 'auth-cache' AND key = 'entry-1'",
  )
  assert.ok(row !== undefined)
  assert.ok(!row.value_json.includes(simpleSecret))
  assert.ok(!row.value_json.includes('line2-secret'))
})

test('ctx.kv: enforces 256 KiB per-entry limit, validates inputs, and protects prior values', async (t) => {
  assert.equal(PLUGIN_KV_MAX_VALUE_BYTES, 256 * 1024)
  const env = await openKvEnv(t, { maxKvValueBytes: 128 })

  let kv!: PluginKvHandle<unknown>
  await env.host.register({
    id: 'plugin:bounds',
    definePlugin(ctx) {
      kv = ctx.kv('bounded')
      throwsCode(() => ctx.kv('bad/ns'), 'invalid_kv_namespace', 400)
      throwsCode(() => ctx.kv(''), 'invalid_kv_namespace', 400)
    },
  })

  kv.set('k1', { v: 'ok' })
  throwsCode(() => kv.set('k1', { v: 'x'.repeat(200) }), 'plugin_kv_too_large', 413)
  assert.deepEqual(kv.get('k1'), { v: 'ok' }, 'oversized write must leave previous value intact')

  for (const badKey of ['', 'has\0nul', 'has\nnewline', 'k'.repeat(257)]) {
    throwsCode(() => kv.set(badKey, 1), 'invalid_kv_key', 400)
  }
  throwsCode(() => kv.set('bad-json', { n: Number.NaN }), 'invalid_json_value')
  for (const badOpts of [{ limit: 0 }, { limit: 1001 }, { extra: 1 } as never]) {
    throwsCode(() => kv.list(badOpts), 'validation_error', 400)
  }
})

test('ctx.kv: epoch guards, stopWindow flush, 501 unwired, and doctorPluginDir dry-run', async (t) => {
  const env = await openKvEnv(t)
  let staleKv!: PluginKvHandle<string>
  const observedOnDefine: Array<string | undefined> = []
  await env.host.register({
    id: 'plugin:lifecycle',
    definePlugin(ctx) {
      const kv = ctx.kv<string>('state')
      observedOnDefine.push(kv.get('phase'))
      staleKv = kv
      kv.set('phase', 'running')
      ctx.service({
        id: 'svc',
        start() {},
        async stop() {
          kv.set('phase', 'stopped-cleanly')
          await kv.flush()
        },
      })
    },
  })

  await env.host.disable('plugin:lifecycle')
  assert.equal(env.store.getPluginKv('plugin:lifecycle', 'state', 'phase')?.valueJson, '"stopped-cleanly"')
  for (const fn of [
    () => staleKv.get('phase'),
    () => staleKv.set('phase', 'after-disable'),
    () => staleKv.delete('phase'),
    () => staleKv.list(),
    () => staleKv.clear(),
  ]) {
    throwsCode(fn, 'plugin_context_expired', 409)
  }
  await assertRejectsCode(() => staleKv.flush(), 'plugin_context_expired', 409)

  await env.host.enable('plugin:lifecycle')
  assert.deepEqual(observedOnDefine, [undefined, 'stopped-cleanly'])

  // Unwired PluginHost (no kv option) rejects explicitly with 501 kv_store_unavailable
  const { host: bareHost } = createTestPluginHost({
    dataDir: join(env.dir, 'bare'),
    docs: createGlobalDocumentStore(env.store) as never,
  })
  t.onTestFinished(() => bareHost.dispose().catch(() => {}))
  await assertRejectsCode(
    () => bareHost.register({ id: 'plugin:needs-kv', definePlugin(ctx) { ctx.kv('ns') } }),
    'kv_store_unavailable',
    501,
  )

  // doctorPluginDir dry-run passes for an external plugin using ctx.kv + ctx.provide
  const extDir = await useTempDir(t, 'helmx-kv-doctor-')
  writeFileSync(join(extDir, 'plugin.json'), JSON.stringify({ id: 'ext-kv-demo', version: '0.1.0', main: 'index.mjs' }))
  writeFileSync(
    join(extDir, 'index.mjs'),
    `export default {\n  id: 'ext-kv-demo',\n  name: 'KV Demo',\n  definePlugin(ctx) {\n` +
      `    const kv = ctx.kv('items')\n    kv.set('k', { ok: true })\n` +
      `    ctx.provide('demo.ext-cap', { ready: true })\n  },\n}\n`,
  )
  const report = await doctorPluginDir(extDir)
  assert.equal(report.ok, true, JSON.stringify(report.checks))
})
