import { rejectsCode } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { HelmxError } from '@helmx/protocol'
import { UiRegistry } from '../src/plugins/ui-registry.js'
import { deferred, useTempDir } from './helpers.js'
import { makeTestPlugin, openTestPluginHost } from './helpers/plugin-fixture.js'

// Suspend both persistence calls so the preflight -> await -> commit window overlaps deterministically.
test('concurrent enable with duplicate slash publishes only one plugin, rolls back loser toggle, and leaves zero UI contribution', async (t) => {
  const enabled = new Map<string, boolean>()
  let arrived = 0
  const gate = deferred()
  const ready = deferred()
  t.onTestFinished(() => gate.resolve())

  const { host } = await openTestPluginHost(t, {
    prefix: 'helmx-ui-activation-',
    config: {
      get: () => ({}), set: () => {}, getEnabled: (id) => enabled.get(id),
      setEnabled: async (id, value) => { enabled.set(id, value); if (!value) return; if (++arrived === 2) ready.resolve(); await gate.promise },
    },
  })
  const makeSlash = (id: string) => makeTestPlugin(id, (ctx) => { ctx.ui.command({ id: 'run', title: 'Run', slash: 'same-word', actionId: 'run' }) })
  await host.register(makeSlash('test:first'), { enabled: false })
  await host.register(makeSlash('test:second'), { enabled: false })

  const pending = [host.enable('test:first'), host.enable('test:second')]
  await ready.promise
  gate.resolve()
  const results = await Promise.allSettled(pending)
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')!
  assert.ok(failed.reason instanceof HelmxError && failed.reason.code === 'duplicate_command_slash')

  const winner = host.list().find((p) => p.enabled)!
  const loser = host.list().find((p) => !p.enabled)!
  assert.equal(enabled.get(winner.id), true)
  assert.equal(enabled.get(loser.id), false)
  assert.deepEqual(host.listUi().map((u) => u.pluginId), [winner.id])
})

test('UiRegistry: precompileClientModules caches hashes, updates on tracked recompile, and clears on clear/removePlugin', async (t) => {
  const dataDir = useTempDir(t, 'helmx-ui-hashes-')
  const clientRoot = join(dataDir, 'client')
  mkdirSync(clientRoot, { recursive: true })
  writeFileSync(join(clientRoot, 'index.tsx'), 'export function Main() { return "v1" }\n')
  writeFileSync(join(clientRoot, 'adhoc.tsx'), 'export function Adhoc() { return "adhoc" }\n')

  const ui = new UiRegistry(createPluginBuildProvider())
  const client = { module: 'index.tsx', export: 'Main' }
  ui.registerUi('p1', 'screen', { id: 's1', label: 'S1', client }, clientRoot)
  ui.registerUi('p1', 'workbench.panel', { id: 'p1', label: 'P1', client }, clientRoot)
  assert.deepEqual(ui.getDeclaredClientModules('p1'), ['index.tsx'])

  const lifecycle = { identity: {}, enabled: true, phase: 'idle', epoch: 1, clientRoot }
  const opts = { getPluginLifecycle: (id: string) => (id === 'p1' ? lifecycle : undefined), dataDir, isDisposed: () => false }

  await ui.precompileClientModules('p1', opts)
  const initialHashes = ui.getClientHashes('p1')
  assert.ok(initialHashes?.['index.tsx'])

  await ui.getClientModule('p1', 'adhoc.tsx', opts)
  assert.deepEqual(ui.getClientHashes('p1'), initialHashes)
  writeFileSync(join(clientRoot, 'index.tsx'), 'export function Main() { return "v2" }\n')
  const updated = await ui.getClientModule('p1', 'index.tsx', opts)
  assert.notEqual(updated.contentHash, initialHashes['index.tsx'])
  assert.deepEqual(ui.getClientHashes('p1'), { 'index.tsx': updated.contentHash })

  await rejectsCode(ui.getClientModule('p1', 'index.tsx', { ...opts, hash: initialHashes['index.tsx'] }), 'client_module_stale', 409)

  ui.clear('p1')
  assert.equal(ui.getClientHashes('p1'), undefined)
  ui.registerUi('p1', 'screen', { id: 's1', label: 'S1', client }, clientRoot)
  await ui.precompileClientModules('p1', opts)
  assert.ok(ui.getClientHashes('p1')?.['index.tsx'])
  ui.removePlugin('p1')
  assert.equal(ui.getClientHashes('p1'), undefined)
})
