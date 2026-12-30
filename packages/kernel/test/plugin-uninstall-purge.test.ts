/** End-to-end tests for plugin uninstall cleanup (`purgePluginPersistentData`) against real SQLite `HelmxStore`. */
import { rejectsCode } from './helpers/errors.js'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HelmxError, type ConversationSummary, type PluginDefinition } from '@helmx/protocol'
import { createPluginManagement, PluginPackageManager, PluginPackageManagerStore } from '@helmx/plugin-build'
import { JsonConfigFile } from '@helmx/env-io'
import { failSqlRuns, openStoreAt } from './helpers/store-fixture.js'
import {
  createGlobalDocumentStore,
  createPluginKvStore,
  createPluginSessionDocStore,
} from '../src/runtime/runtime-host-backend.js'
import { makeConversationSummary, useTempDir } from './helpers.js'
import { makeTestPlugin, createTestPluginHost } from './helpers/plugin-fixture.js'
import type { PluginHost } from '../src/plugins/plugin-host.js'

function makeHost(handle: Awaited<ReturnType<typeof openStoreAt>>, dataDir: string): PluginHost {
  return createTestPluginHost({
    dataDir,
    docs: createGlobalDocumentStore(handle.store) as never,
    sessionDocs: createPluginSessionDocStore(handle.store),
    kv: createPluginKvStore(handle.store),
    hostOverrides: {
      getConversation: (id: number): ConversationSummary => {
        if (id !== 1) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
        return makeConversationSummary({ id, title: 'conv-1', profileId: 'default' })
      },
    },
  }).host
}

const demoDef = (pub = false): PluginDefinition => ({
  id: 'demo',
  definePlugin: (ctx) => {
    ctx.doc('records', { n: 0 }, pub ? { public: true } : undefined).set({ n: 1 })
    ctx.sessionDoc<{ ids: string[] }>('runs', { ids: [] }).set(1, { ids: ['r1'] })
    ctx.kv<{ count: number }>('cache').set('k1', { count: 7 })
  },
})

async function seedManagedInstall(base: string, pluginId: string): Promise<{ managed: string; pkgStore: PluginPackageManagerStore }> {
  const managed = join(base, 'installed-plugins', pluginId)
  mkdirSync(managed, { recursive: true })
  writeFileSync(join(managed, 'plugin.json'), JSON.stringify({ sdk: { min: 1, max: 1 }, id: pluginId, version: '0.1.0', main: 'index.mjs' }))
  writeFileSync(join(managed, 'index.mjs'), `export default { id: '${pluginId}', version: '0.1.0', definePlugin() {} }\n`)
  const pkgStore = new PluginPackageManagerStore(new JsonConfigFile(join(base, 'config.json')))
  await pkgStore.load()
  await pkgStore.save({
    pluginId,
    source: { kind: 'local', raw: managed, path: managed },
    installPath: managed,
    version: '0.1.0',
    installedAt: Date.now(),
    updatedAt: Date.now(),
  })
  return { managed, pkgStore }
}

const makeManager = (base: string, store: PluginPackageManagerStore, host: PluginHost) =>
  new PluginPackageManager({
    dataDir: base,
    cwd: base,
    store,
    host: host.managementHost(),
    reloadInstalledPlugin: async () => { throw new HelmxError('unused', 'remove never reloads', 500) },
  })

test('purgePluginPersistentData: clears plugin docs/sessionDocs/kv without collateral deletion or restart resurrection', async (t) => {
  const base = useTempDir(t, 'helmx-purge-e2e-')
  const handle = await openStoreAt(base)
  const host = makeHost(handle, join(base, 'plugins'))

  await host.register(demoDef())
  for (const [id, n] of [['demo:sub', 9], ['other', 2]] as const) {
    await host.register(makeTestPlugin(id, (ctx) => {
      ctx.doc('records', { n: 0 }).set({ n })
      ctx.kv<{ count: number }>('cache').set('k1', { count: n })
    }))
  }
  await handle.store.flushPublic()
  handle.store.putPluginDoc('__global', 'conversation-ownership', '{"1":"human"}')

  await host.managementHost().purgePluginPersistentData('demo')

  assert.equal(handle.store.getPluginDoc('__global', 'demo:records'), undefined)
  assert.equal(handle.store.getPluginSessionDoc('demo', 'runs', 1), undefined)
  assert.equal(handle.store.getPluginKv('demo', 'cache', 'k1'), undefined)
  assert.equal(handle.store.getPluginDoc('__global', 'demo:sub:records'), '{"n":9}')
  assert.equal(handle.store.getPluginKv('demo:sub', 'cache', 'k1')?.valueJson, '{"count":9}')
  assert.equal(handle.store.getPluginDoc('__global', 'other:records'), '{"n":2}')
  assert.equal(handle.store.getPluginKv('other', 'cache', 'k1')?.valueJson, '{"count":2}')
  assert.equal(handle.store.getPluginDoc('__global', 'conversation-ownership'), '{"1":"human"}')
  await handle.database.close()

  const reopened = await openStoreAt(base)
  t.onTestFinished(() => reopened.database.close())
  assert.equal(reopened.store.getPluginDoc('__global', 'demo:records'), undefined)
  assert.equal(reopened.store.getPluginSessionDoc('demo', 'runs', 1), undefined)
  assert.equal(reopened.store.getPluginKv('demo', 'cache', 'k1'), undefined)
  assert.equal(reopened.store.getPluginDoc('__global', 'demo:sub:records'), '{"n":9}')
  assert.equal(reopened.store.getPluginKv('demo:sub', 'cache', 'k1')?.valueJson, '{"count":9}')
})

for (const injectFailure of [false, true]) {
  test(`PluginPackageManager.remove purges before removing directory and record (retry=${injectFailure})`, async (t) => {
    const base = useTempDir(t, 'helmx-purge-rm-')
    let handle = await openStoreAt(base)
    let host = makeHost(handle, join(base, 'plugins'))
    const install = await seedManagedInstall(base, 'demo')
    let { pkgStore } = install
    await host.register(demoDef())
    await handle.store.flushPublic()

    if (injectFailure) {
      const restore = failSqlRuns(handle.database.db, (sql) => {
        if (!sql.includes('DELETE FROM helmx_plugin_docs')) return false
        restore()
        return true
      })
      await rejectsCode(makeManager(base, pkgStore, host).remove('demo'), 'store_flush_failed')
      assert.ok(existsSync(install.managed))
      assert.ok(pkgStore.getRecord('demo'))
      await handle.database.close()
      handle = await openStoreAt(base)
      assert.notEqual(handle.store.getPluginDoc('__global', 'demo:records'), undefined)
      pkgStore = new PluginPackageManagerStore(new JsonConfigFile(join(base, 'config.json')))
      await pkgStore.load()
      assert.ok(pkgStore.getRecord('demo'))
      host = makeHost(handle, join(base, 'plugins'))
    }
    const removed = await makeManager(base, pkgStore, host).remove('demo')
    assert.equal(removed.pluginId, 'demo')
    if (injectFailure) assert.equal(removed.wasEnabled, false)
    assert.ok(!existsSync(install.managed))
    assert.equal(pkgStore.getRecord('demo'), undefined)
    await handle.database.close()

    const verified = await openStoreAt(base)
    t.onTestFinished(() => verified.database.close())
    assert.equal(verified.store.getPluginDoc('__global', 'demo:records'), undefined)
    assert.equal(verified.store.getPluginSessionDoc('demo', 'runs', 1), undefined)
  })
}

test('SDK rejection keeps managed records, files and SQLite doc/sessionDoc/KV while blocking scan, doctor, reload and enable', async t => {
  const base = useTempDir(t, 'helmx-sdk-data-')
  const handle = await openStoreAt(base)
  t.onTestFinished(() => handle.database.close())
  const seed = makeHost(handle, base)
  await seed.register(demoDef())
  await handle.store.flushPublic()
  await seed.dispose()
  const { managed, pkgStore } = await seedManagedInstall(base, 'demo')
  const marker = join(base, 'entry-executed')
  const sdk = { min: 2, max: 3 }
  writeFileSync(join(managed, 'plugin.json'), JSON.stringify({ id: 'demo', main: 'index.mjs', sdk }))
  writeFileSync(join(managed, 'index.mjs'), `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, 'ran')\nexport default { id: 'demo', definePlugin() {} }`)
  const host = makeHost(handle, base)
  t.onTestFinished(() => host.dispose())
  const management = createPluginManagement({ dataDir: base, cwd: base, config: new JsonConfigFile(join(base, 'config.json')), host: host.managementHost() })
  await management.load()
  assert.deepEqual(await management.scan(), [])
  assert.partialDeepStrictEqual(host.get('demo'), { enabled: false, status: 'failed', hooks: [], actions: [], tools: [],
    error: { code: 'plugin_sdk_incompatible', stage: 'scan', details: { hostSdkVersion: 1, sdk } } })
  await rejectsCode(host.enable('demo'), 'plugin_load_failed', 409)
  const report = await management.doctor({ id: 'demo' })
  assert.equal(report.ok, false)
  assert.deepEqual(report.checks.map(c => [c.id, c.error?.code]), [['manifest', 'plugin_sdk_incompatible']])
  await rejectsCode(management.reload('demo'), 'plugin_reload_preflight_failed', 422)
  await rejectsCode(management.reload('demo', { doctor: false }), 'plugin_sdk_incompatible', 422)
  assert.equal(existsSync(marker), false)
  assert.equal(existsSync(join(managed, 'index.mjs')), true)
  assert.deepEqual(management.getRecord('demo'), pkgStore.getRecord('demo'))
  assert.equal(handle.store.getPluginDoc('__global', 'demo:records'), '{"n":1}')
  assert.equal(handle.store.getPluginSessionDoc('demo', 'runs', 1), '{"ids":["r1"]}')
  assert.equal(handle.store.getPluginKv('demo', 'cache', 'k1')?.valueJson, '{"count":7}')
})

test('disable leaves durable data intact and re-enable reads back original values', async (t) => {
  const base = useTempDir(t, 'helmx-purge-disable-')
  const handle = await openStoreAt(base)
  t.onTestFinished(() => handle.database.close())
  const host = makeHost(handle, join(base, 'plugins'))

  await host.register(demoDef(true))
  await handle.store.flushPublic()

  await host.disable('demo')
  await handle.store.flushPublic()
  assert.equal(handle.store.getPluginDoc('__global', 'demo:records'), '{"n":1}')
  assert.equal(handle.store.getPluginSessionDoc('demo', 'runs', 1), '{"ids":["r1"]}')

  await host.enable('demo')
  assert.deepEqual(host.getPublicDoc('demo', 'records').value, { n: 1 })
})
