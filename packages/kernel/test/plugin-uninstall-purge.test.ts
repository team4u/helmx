/** End-to-end tests for plugin uninstall cleanup (`purgePluginPersistentData`) against real SQLite `HelmxStore`. */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HelmxError, type ConversationSummary, type PluginDefinition } from '@helmx/protocol'
import { PluginPackageManager, PluginPackageManagerStore } from '@helmx/plugin-build'
import { JsonConfigFile } from '@helmx/env-io'
import { openHelmxDatabase } from '../src/runtime/sqlite.js'
import { HelmxStore } from '../src/runtime/store.js'
import {
  createGlobalDocumentStore,
  createPluginKvStore,
  createPluginSessionDocStore,
} from '../src/runtime/runtime-host-backend.js'
import { makeConversationSummary, useTempDir } from './helpers.js'
import { createTestPluginHost, rejectsCode } from './helpers/plugin-fixture.js'
import type { PluginHost } from '../src/plugins/plugin-host.js'

interface StoreHandle {
  store: HelmxStore
  failNextRun(substr: string): void
  close(): Promise<void>
}

async function openStore(dir: string): Promise<StoreHandle> {
  const database = await openHelmxDatabase(dir)
  const store = new HelmxStore(database)
  await store.load()
  return {
    store,
    failNextRun(substr: string) {
      const db = database.db as unknown as { run: (sql: string, ...params: unknown[]) => Promise<unknown> }
      const orig = db.run.bind(db)
      let armed = true
      db.run = (sql, ...params) => {
        if (armed && sql.includes(substr)) {
          armed = false
          return Promise.reject(new Error('injected SQL failure'))
        }
        return orig(sql, ...params)
      }
    },
    close: () => database.close(),
  }
}

function makeHost(handle: StoreHandle, dataDir: string): PluginHost {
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
  writeFileSync(join(managed, 'plugin.json'), JSON.stringify({ id: pluginId, version: '0.1.0', main: 'index.mjs' }))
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
  const base = await useTempDir(t, 'helmx-purge-e2e-')
  const handle = await openStore(base)
  const host = makeHost(handle, join(base, 'plugins'))

  await host.register(demoDef())
  for (const [id, n] of [['demo:sub', 9], ['other', 2]] as const) {
    await host.register({
      id,
      definePlugin: (ctx) => {
        ctx.doc('records', { n: 0 }).set({ n })
        ctx.kv<{ count: number }>('cache').set('k1', { count: n })
      },
    })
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
  await handle.close()

  const reopened = await openStore(base)
  t.onTestFinished(() => reopened.close())
  assert.equal(reopened.store.getPluginDoc('__global', 'demo:records'), undefined)
  assert.equal(reopened.store.getPluginSessionDoc('demo', 'runs', 1), undefined)
  assert.equal(reopened.store.getPluginKv('demo', 'cache', 'k1'), undefined)
  assert.equal(reopened.store.getPluginDoc('__global', 'demo:sub:records'), '{"n":9}')
  assert.equal(reopened.store.getPluginKv('demo:sub', 'cache', 'k1')?.valueJson, '{"count":9}')
})

test('PluginPackageManager.remove: removes directory and install record only after purge succeeds', async (t) => {
  const base = await useTempDir(t, 'helmx-purge-rm-')
  const handle = await openStore(base)
  const host = makeHost(handle, join(base, 'plugins'))
  const { managed, pkgStore } = await seedManagedInstall(base, 'demo')
  await host.register(demoDef())
  await handle.store.flushPublic()

  assert.equal((await makeManager(base, pkgStore, host).remove('demo')).pluginId, 'demo')
  assert.ok(!existsSync(managed))
  assert.equal(pkgStore.getRecord('demo'), undefined)
  await handle.close()

  const reopened = await openStore(base)
  t.onTestFinished(() => reopened.close())
  assert.equal(reopened.store.getPluginDoc('__global', 'demo:records'), undefined)
  assert.equal(reopened.store.getPluginSessionDoc('demo', 'runs', 1), undefined)
})

test('purge DELETE failure: remove rejects preserving directory/record and retries cleanly after recovery', async (t) => {
  const base = await useTempDir(t, 'helmx-purge-fail-')
  const handle = await openStore(base)
  const host = makeHost(handle, join(base, 'plugins'))
  const { managed, pkgStore } = await seedManagedInstall(base, 'demo')
  await host.register(demoDef())
  await handle.store.flushPublic()

  handle.failNextRun('DELETE FROM helmx_plugin_docs')
  await rejectsCode(makeManager(base, pkgStore, host).remove('demo'), 'store_flush_failed')
  assert.ok(existsSync(managed))
  assert.ok(pkgStore.getRecord('demo'))
  await handle.close()

  const reopened = await openStore(base)
  assert.notEqual(reopened.store.getPluginDoc('__global', 'demo:records'), undefined)
  const retryPkgStore = new PluginPackageManagerStore(new JsonConfigFile(join(base, 'config.json')))
  await retryPkgStore.load()
  assert.ok(retryPkgStore.getRecord('demo'))
  const removed = await makeManager(base, retryPkgStore, makeHost(reopened, join(base, 'plugins'))).remove('demo')
  assert.equal(removed.pluginId, 'demo')
  assert.equal(removed.wasEnabled, false)
  assert.ok(!existsSync(managed))
  assert.equal(retryPkgStore.getRecord('demo'), undefined)
  await reopened.close()

  const verified = await openStore(base)
  t.onTestFinished(() => verified.close())
  assert.equal(verified.store.getPluginDoc('__global', 'demo:records'), undefined)
  assert.equal(verified.store.getPluginSessionDoc('demo', 'runs', 1), undefined)
})

test('disable leaves durable data intact and re-enable reads back original values', async (t) => {
  const base = await useTempDir(t, 'helmx-purge-disable-')
  const handle = await openStore(base)
  t.onTestFinished(() => handle.close())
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
