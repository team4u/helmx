import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { HelmxError, type PluginDefinition } from '@helmx/protocol'
import { makePluginSummary } from '@helmx/test-kit'
import { useTempDir } from '@helmx/test-kit/node'
import { reloadExternalPlugin, type ReloadablePluginHost } from '../src/external-loader.js'
import { assertRejectsHelmx, writeFiles } from './helpers/plugin-fixtures.js'

const PLUGIN_ID = 'ext-reload-swap'
const PLUGIN_SOURCE = `export default { id: '${PLUGIN_ID}', name: 'Ext Reload Swap', definePlugin() {} }\n`

interface HostCall { op: 'list' | 'unregister' | 'register'; pluginId?: string; definition?: PluginDefinition; options?: { enabled?: boolean; skipInUse?: boolean } }

function makeReloadHost(options: { enabled: boolean; registerOutcomes?: Array<Error | undefined>; hideAfterLists?: number; unregisterErr?: Error; evictOnUnregister?: boolean }) {
  const calls: HostCall[] = []
  const summary = makePluginSummary({ id: PLUGIN_ID, enabled: options.enabled })
  const outcomes = [...(options.registerOutcomes ?? [])]
  let lists = 0
  let present = true
  const host: ReloadablePluginHost = {
    async list() {
      calls.push({ op: 'list' })
      lists += 1
      if (!present || (options.hideAfterLists !== undefined && lists > options.hideAfterLists)) return []
      return [summary]
    },
    async unregister(pluginId, opts) {
      calls.push({ op: 'unregister', pluginId, options: opts })
      if (options.evictOnUnregister) present = false
      if (options.unregisterErr) throw options.unregisterErr
    },
    async register(definition, registerOptions) {
      calls.push({ op: 'register', pluginId: definition.id, definition, options: registerOptions })
      present = true
      const outcome = outcomes.shift()
      if (outcome !== undefined) throw outcome
    },
  }
  return { host, calls }
}

function writePluginSource(dataDir: string): string {
  const dir = join(dataDir, 'installed-plugins', PLUGIN_ID)
  writeFiles(dir, { 'plugin.json': JSON.stringify({ id: PLUGIN_ID, main: 'index.mjs' }), 'index.mjs': PLUGIN_SOURCE })
  return dir
}

const mutationsOf = (calls: HostCall[]) => calls.filter((c) => c.op !== 'list').map((c) => c.op)
const registersOf = (calls: HostCall[]) => calls.filter((c) => c.op === 'register')

test('reloadExternalPlugin: happy swap preserves enabled state & generation; rollback succeeds or reports honestly on failure', async (t) => {
  const dataDir = useTempDir(t, 'helmx-ext-reload-')
  const sourceDir = writePluginSource(dataDir)

  // 1. Happy path
  const ok = makeReloadHost({ enabled: true })
  const result = await reloadExternalPlugin(dataDir, PLUGIN_ID, ok.host)
  assert.equal(result.pluginId, PLUGIN_ID)
  assert.equal(result.wasEnabled, true)
  assert.ok(result.generation >= 1)
  assert.deepEqual(mutationsOf(ok.calls), ['unregister', 'register'])
  const [reg] = registersOf(ok.calls)
  assert.equal(reg?.definition?.id, PLUGIN_ID)
  assert.equal(reg?.definition?.clientRoot, sourceDir)
  assert.deepEqual(reg?.options, { enabled: true, tsRoot: sourceDir })

  // 2. Swap fails, rollback succeeds (rolledBack: true)
  const rbOk = makeReloadHost({ enabled: false, registerOutcomes: [new Error('slash conflict')] })
  const rbErr = await assertRejectsHelmx(
    () => reloadExternalPlugin(dataDir, PLUGIN_ID, rbOk.host),
    'plugin_reload_failed',
    500,
    /^re-registration failed during reload \(rolled back to pre-reload instance; previous definition remains active\): slash conflict$/,
  )
  const rbDetails = rbErr.details as { pluginId: string; sourceDir: string; rolledBack: boolean; rollbackError?: unknown; cause?: { message: string } }
  assert.equal(rbDetails.rolledBack, true)
  assert.equal(rbDetails.rollbackError, undefined)
  assert.equal(rbDetails.pluginId, PLUGIN_ID)
  assert.equal(rbDetails.sourceDir, sourceDir)
  assert.equal(rbDetails.cause?.message, 'slash conflict')
  assert.deepEqual(mutationsOf(rbOk.calls), ['unregister', 'register', 'register'])
  const [swap, rollback] = registersOf(rbOk.calls)
  assert.deepEqual(swap?.options, { enabled: false, tsRoot: sourceDir })
  assert.deepEqual(rollback?.options, { enabled: false, tsRoot: sourceDir })
  assert.equal(rollback?.definition?.id, PLUGIN_ID)
  assert.equal(rollback?.definition?.clientRoot, sourceDir)

  // 3. Both swap and rollback fail (rolledBack: false + rollbackError)
  const rbFail = makeReloadHost({ enabled: true, registerOutcomes: [new Error('swap boom'), new Error('rollback boom')] })
  const failErr = await assertRejectsHelmx(
    () => reloadExternalPlugin(dataDir, PLUGIN_ID, rbFail.host),
    'plugin_reload_failed',
    500,
    /^re-registration failed during reload \(rollback also failed; plugin is currently unregistered — fix manually and retry\): swap boom$/,
  )
  const failDetails = failErr.details as { rolledBack: boolean; rollbackError?: { message: string }; cause?: { message: string } }
  assert.equal(failDetails.rolledBack, false)
  assert.equal(failDetails.rollbackError?.message, 'rollback boom')
  assert.equal(failDetails.cause?.message, 'swap boom')
  assert.deepEqual(mutationsOf(rbFail.calls), ['unregister', 'register', 'register'])
})

test('reloadExternalPlugin: rejects id drift (409), post-swap missing (500), builtin/unregistered/missing-source, and handles unregister failures', async (t) => {
  const dataDir = useTempDir(t, 'helmx-ext-reload-guards-')

  // Builtin, unregistered, and missing-source rejected without touching host
  const builtin = makeReloadHost({ enabled: true })
  await assertRejectsHelmx(() => reloadExternalPlugin(dataDir, 'builtin:mentions', builtin.host), 'plugin_locked', 403)
  assert.deepEqual(builtin.calls, [])

  const unregistered = makeReloadHost({ enabled: true, hideAfterLists: 0 })
  await assertRejectsHelmx(() => reloadExternalPlugin(dataDir, PLUGIN_ID, unregistered.host), 'unknown_plugin', 404)
  assert.deepEqual(mutationsOf(unregistered.calls), [])

  const noSrc = makeReloadHost({ enabled: true })
  const missingErr = await assertRejectsHelmx(() => reloadExternalPlugin(dataDir, PLUGIN_ID, noSrc.host), 'plugin_source_missing', 404)
  assert.deepEqual(missingErr.details, { pluginId: PLUGIN_ID, pluginsDir: join(dataDir, 'installed-plugins') })
  assert.deepEqual(mutationsOf(noSrc.calls), [])

  // Now create source for remaining tests
  const sourceDir = writePluginSource(dataDir)

  // Post-swap missing from host list -> 500
  const vanish = makeReloadHost({ enabled: true, hideAfterLists: 1 })
  await assertRejectsHelmx(() => reloadExternalPlugin(dataDir, PLUGIN_ID, vanish.host), 'plugin_reload_failed', 500)
  assert.deepEqual(mutationsOf(vanish.calls), ['unregister', 'register'])

  // unregister throws while plugin still listed -> skipInUse:true, NO rollback register()
  const stillThere = makeReloadHost({ enabled: true, unregisterErr: new HelmxError('plugin_has_live_tasks', 'busy', 409) })
  await assertRejectsHelmx(() => reloadExternalPlugin(dataDir, PLUGIN_ID, stillThere.host), 'plugin_has_live_tasks', 409)
  assert.deepEqual(stillThere.calls.filter((c) => c.op !== 'list').map((c) => ({ op: c.op, options: c.options })), [{ op: 'unregister', options: { skipInUse: true } }])

  // unregister evicts plugin before throwing -> MUST roll back via register()
  const evicted = makeReloadHost({ enabled: true, evictOnUnregister: true, unregisterErr: new Error('late unregister teardown failure') })
  await assert.rejects(() => reloadExternalPlugin(dataDir, PLUGIN_ID, evicted.host), /late unregister teardown failure/)
  assert.ok(registersOf(evicted.calls).some((c) => c.pluginId === PLUGIN_ID && c.options?.enabled === true))

  // ID changed between preflight and swap -> 409 before unregister
  const drift = makeReloadHost({ enabled: true })
  const driftErr = await assertRejectsHelmx(
    () => reloadExternalPlugin(dataDir, PLUGIN_ID, drift.host, {
      doctor: async (dir) => { writeFileSync(join(dir, 'index.mjs'), "export default { id: 'ext-reload-renamed', name: 'Ext Reload Swap', definePlugin() {} }\n") },
    }),
    'plugin_reload_failed',
    409,
    /^plugin id changed during reload \(preflight ext-reload-swap -> actual ext-reload-renamed\); aborting swap$/,
  )
  assert.deepEqual(driftErr.details, { pluginId: PLUGIN_ID, actualId: 'ext-reload-renamed', sourceDir })
  assert.deepEqual(mutationsOf(drift.calls), [])
})
