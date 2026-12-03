/**
 * Kernel contract tests for the external plugin management port (`pluginManagementProvider`):
 * the kernel host carries no management policy; `@helmx/plugin-build` `createPluginManagement` is
 * injected by the composition root (`KernelRuntimeOptions.pluginManagementProvider`, wired in
 * `@helmx/hub`) and drives the host through `PluginHost.managementHost()`.
 *
 * Coverage:
 * - `KernelRuntime`: an unwired runtime rejects management operations and HTTP `/api/plugins/doctor`,
 *   `/install`, `:id/reload`, `:id/update`, `:id/remove`, `/rescan` explicitly with
 *   `501 unsupported_plugin_management` (no phantom capability);
 * - a standalone `PluginHost` + `createPluginManagement` over `managementHost()`: installs, updates,
 *   restores `managed` metadata through `attachManagedPackages`, rescans, and removes cleanly;
 * - `KernelRuntime` wired with `createPluginManagement`: end-to-end install / remove through
 *   `kernel.pluginManagement`, and corrupt `config.json.pluginPackages` boot rejection (`config_corrupt`).
 */
import test, { beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError } from '@helmx/protocol'
import { createPluginBuildProvider, createPluginManagement } from '@helmx/plugin-build'
import { createHubHandler } from '../src/http/hub.js'
import { PluginHost } from '../src/plugins/plugin-host.js'
import { KernelRuntime } from '../src/runtime/index.js'
import { createPlatform } from '@helmx/platform'
import { JsonConfigFile } from '@helmx/env-io'
import { createPluginHostBackendFixture } from './helpers/plugin-host-backend.js'
import { MemoryDocStore, assertRejectsCode, cleanupDir, makeTempDir } from './helpers.js'
import { createEnvFabric } from '@helmx/envfabric'

let workDir: string

beforeEach(async () => {
  workDir = await makeTempDir('helmx-pkg-port-')
}, { timeout: 60_000 })

afterEach(async () => {
  await cleanupDir(workDir)
}, { timeout: 60_000 })

function writeLocalPlugin(parent: string, id: string, version = '1.0.0'): string {
  const dir = join(parent, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ id, version, main: 'index.mjs' }, null, 2))
  writeFileSync(
    join(dir, 'index.mjs'),
    `export default {
  id: '${id}',
  version: '${version}',
  definePlugin(ctx) {
    ctx.action({
      id: 'ping',
      description: 'probe',
      inputSchema: { type: 'object', additionalProperties: false },
      outputSchema: { type: 'object', properties: { pong: { type: 'boolean' } }, required: ['pong'], additionalProperties: false },
      handler: () => ({ pong: true }),
    })
  },
}
`,
  )
  return dir
}

test('PluginHost + createPluginManagement: install, update, restart with managed metadata, rescan, and remove', { timeout: 60_000 }, async () => {
  const dataDir = join(workDir, 'host-wired')
  const srcRoot = join(workDir, 'src')
  mkdirSync(dataDir, { recursive: true })
  const srcDir = writeLocalPlugin(srcRoot, 'port-demo', '1.0.0')
  const buildProvider = createPluginBuildProvider()

  // Same wiring as `KernelRuntime.initialize()`: management over `managementHost()`, records attached to summaries.
  const makeHost = async () => {
    const host = new PluginHost({
      dataDir,
      host: { ...createPluginHostBackendFixture(), emitEvent: () => {} },
      docs: new MemoryDocStore(),
      buildProvider,
    })
    const management = createPluginManagement({
      dataDir,
      cwd: srcRoot,
      config: new JsonConfigFile(join(dataDir, 'config.json')),
      host: host.managementHost(),
      buildProvider,
    })
    host.attachManagedPackages((pluginId) => management.getRecord(pluginId))
    await management.load()
    return { host, management }
  }

  const first = await makeHost()
  try {
    const installed = await first.management.install(srcDir, { enable: true })
    assert.equal(installed.record.pluginId, 'port-demo')
    assert.equal(installed.summary.enabled, true)
    assert.equal(installed.summary.managed?.installedVersion, '1.0.0')
    assert.equal(first.host.get('port-demo')?.managed?.installId, installed.record.id)
    assert.ok(first.management.findSourceDir)
    assert.equal(await first.management.findSourceDir('port-demo'), join(dataDir, 'installed-plugins', 'port-demo'))

    writeLocalPlugin(srcRoot, 'port-demo', '1.1.0')
    const updated = await first.management.update('port-demo')
    assert.equal(updated.changed, true)
    assert.equal(updated.record.version, '1.1.0')
  } finally {
    await first.host.dispose()
  }

  const second = await makeHost()
  try {
    assert.deepEqual(await second.management.scan(), ['port-demo'])
    const restored = second.host.get('port-demo')
    assert.equal(restored?.managed?.installedVersion, '1.1.0')
    const removed = await second.management.remove('port-demo')
    assert.equal(removed.pluginId, 'port-demo')
    assert.equal(second.host.get('port-demo'), undefined)
  } finally {
    await second.host.dispose()
  }
})

test('KernelRuntime: unwired pluginManagementProvider rejects HTTP doctor/reload/rescan/install/update/remove with 501 unsupported_plugin_management', { timeout: 60_000 }, async () => {
  const dataDir = join(workDir, 'kernel-unwired')
  const models = createModels()
  models.setProvider(fauxProvider({ tokensPerSecond: 1 }).provider)
  const kernel = await KernelRuntime.open({
    execution: createEnvFabric,
    platform: createPlatform,
    dataDir,
    cwd: dataDir,
    model: 'faux/faux-1',
    models,
    autoResume: false,
  })
  try {
    await kernel.start()
    assert.equal(kernel.pluginManagement, undefined)

    const handler = createHubHandler(kernel as never)
    const { token } = await kernel.auth.setup('plugin-mgr-pass-12345')
    const call = async (path: string, body?: unknown) => {
      const res = await handler(
        new Request(`http://127.0.0.1:3202${path}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
      )
      return { status: res.status, body: (await res.json()) as { error?: { code?: string } } }
    }

    for (const [path, body] of [
      ['/api/plugins/doctor', { id: 'builtin:mentions' }],
      ['/api/plugins/rescan', undefined],
      ['/api/plugins/install', { source: '/tmp/x' }],
      ['/api/plugins/x/reload', undefined],
      ['/api/plugins/x/update', undefined],
      ['/api/plugins/x/remove', undefined],
    ] as const) {
      const res = await call(path, body)
      assert.equal(res.status, 501, `${path} must reject explicitly when management is unwired`)
      assert.equal(res.body.error?.code, 'unsupported_plugin_management')
    }
  } finally {
    await kernel.close()
  }
})

test('KernelRuntime: wired pluginManagementProvider warms records on boot (rejecting corrupt config) and exposes kernel.pluginManagement', { timeout: 60_000 }, async () => {
  const dataDir = join(workDir, 'kernel-wired')
  const srcDir = writeLocalPlugin(join(workDir, 'src-kernel'), 'kernel-pkg', '1.0.0')
  const models = createModels()
  models.setProvider(fauxProvider({ tokensPerSecond: 1 }).provider)

  const kernel = await KernelRuntime.open({
    execution: createEnvFabric,
    platform: createPlatform,
    dataDir,
    cwd: workDir,
    model: 'faux/faux-1',
    models,
    buildProvider: createPluginBuildProvider(),
    pluginManagementProvider: createPluginManagement,
    autoResume: false,
  })
  try {
    const management = kernel.pluginManagement
    assert.ok(management, 'wired runtime exposes the management port')
    const installed = await management.install(srcDir, { enable: true })
    assert.equal(installed.summary.managed?.installedVersion, '1.0.0')
    assert.equal(kernel.plugins.get('kernel-pkg')?.managed?.installId, installed.record.id)
    const removed = await management.remove('kernel-pkg')
    assert.equal(removed.pluginId, 'kernel-pkg')
    assert.equal(kernel.plugins.get('kernel-pkg'), undefined)
  } finally {
    await kernel.close()
  }

  const corruptDir = join(workDir, 'kernel-corrupt')
  mkdirSync(corruptDir, { recursive: true })
  writeFileSync(join(corruptDir, 'config.json'), JSON.stringify({ pluginPackages: 'corrupt' }))
  await assert.rejects(
    KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir: corruptDir,
      cwd: corruptDir,
      model: 'faux/faux-1',
      models,
      pluginManagementProvider: createPluginManagement,
      autoResume: false,
    }),
    (err: unknown) => err instanceof HelmxError && err.code === 'config_corrupt',
  )
})
