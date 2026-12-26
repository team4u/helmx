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

test('reloadExternalPlugin: happy swap preserves enabled state & generation', async (t) => {
  const dataDir = useTempDir(t, 'helmx-ext-reload-')
  const sourceDir = writePluginSource(dataDir)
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
})

test.for([
  { enabled: false, swap: 'slash conflict', rollback: undefined,
    message: /^re-registration failed during reload \(rolled back to pre-reload instance; previous definition remains active\): slash conflict$/ },
  { enabled: true, swap: 'swap boom', rollback: 'rollback boom',
    message: /^re-registration failed during reload \(rollback also failed; plugin is currently unregistered — fix manually and retry\): swap boom$/ },
])('reloadExternalPlugin: $swap, rollback failure = $rollback', async ({ enabled, swap, rollback, message }, t) => {
  const dataDir = useTempDir(t, 'helmx-ext-reload-')
  const sourceDir = writePluginSource(dataDir)
  const { host, calls } = makeReloadHost({ enabled, registerOutcomes: [new Error(swap), rollback ? new Error(rollback) : undefined] })
  const error = await assertRejectsHelmx(reloadExternalPlugin(dataDir, PLUGIN_ID, host), 'plugin_reload_failed', 500, message)
  const details = error.details as { pluginId: string; sourceDir: string; rolledBack: boolean; rollbackError?: Error; cause?: Error }
  assert.deepEqual([details.pluginId, details.sourceDir, details.rolledBack], [PLUGIN_ID, sourceDir, rollback === undefined])
  assert.equal(details.cause?.message, swap)
  if (rollback) assert.equal(details.rollbackError?.message, rollback)
  else assert.equal(details.rollbackError, undefined)
  assert.deepEqual(mutationsOf(calls), ['unregister', 'register', 'register'])
  for (const reg of registersOf(calls)) {
    assert.deepEqual(reg.options, { enabled, tsRoot: sourceDir })
    assert.equal(reg.definition?.id, PLUGIN_ID)
    assert.equal(reg.definition?.clientRoot, sourceDir)
  }
})

test.for([
  ['builtin:mentions', 'plugin_locked', 403],
  [PLUGIN_ID, 'unknown_plugin', 404],
  [PLUGIN_ID, 'plugin_source_missing', 404],
] as const)('reloadExternalPlugin: %s rejects with %s before mutation', async ([id, code, status], t) => {
  const dataDir = useTempDir(t, 'helmx-ext-reload-guards-')
  const { host, calls } = makeReloadHost({ enabled: true, hideAfterLists: code === 'unknown_plugin' ? 0 : undefined })
  const err = await assertRejectsHelmx(reloadExternalPlugin(dataDir, id, host), code, status)
  assert.deepEqual(code === 'plugin_locked' ? calls : mutationsOf(calls), [])
  if (code === 'plugin_source_missing') assert.deepEqual(err.details, { pluginId: id, pluginsDir: join(dataDir, 'installed-plugins') })
})

test('reloadExternalPlugin: rejects id drift (409), post-swap missing (500), and handles unregister failures', async (t) => {
  const dataDir = useTempDir(t, 'helmx-ext-reload-guards-')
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
