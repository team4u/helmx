/** Contract tests for `pluginManagementProvider`: unwired 501 HTTP rejection, standalone lifecycle, and wired KernelRuntime. */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPluginBuildProvider, createPluginManagement } from '@helmx/plugin-build'
import { createHubHandler } from '@helmx/hub-http'
import { JsonConfigFile } from '@helmx/env-io'
import { useTempDir } from './helpers.js'
import { createTestPluginHost, rejectsCode } from './helpers/plugin-fixture.js'
import { openRuntime, openTestRuntime } from './helpers/runtime-fixture.js'

function writeLocalPlugin(parent: string, id: string, version = '1.0.0'): string {
  const dir = join(parent, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ id, version, main: 'index.mjs' }, null, 2))
  writeFileSync(
    join(dir, 'index.mjs'),
    `export default { id: '${id}', version: '${version}', definePlugin(ctx) { ctx.action({ id: 'ping', description: 'probe', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', properties: { pong: { type: 'boolean' } }, required: ['pong'], additionalProperties: false }, handler: () => ({ pong: true }) }) } }\n`,
  )
  return dir
}

test('PluginHost + createPluginManagement: install, update, restart with managed metadata, rescan, and remove', async (t) => {
  const workDir = await useTempDir(t, 'helmx-pkg-port-')
  const dataDir = join(workDir, 'host-wired')
  const srcRoot = join(workDir, 'src')
  mkdirSync(dataDir, { recursive: true })
  const srcDir = writeLocalPlugin(srcRoot, 'port-demo', '1.0.0')
  const buildProvider = createPluginBuildProvider()

  const makeWired = async () => {
    const { host } = createTestPluginHost({ dataDir, buildProvider })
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

  const first = await makeWired()
  try {
    const installed = await first.management.install(srcDir, { enable: true })
    assert.equal(installed.record.pluginId, 'port-demo')
    assert.equal(installed.summary.enabled, true)
    assert.equal(installed.summary.managed?.installedVersion, '1.0.0')
    assert.equal(first.host.get('port-demo')?.managed?.installId, installed.record.id)
    assert.equal(await first.management.findSourceDir?.('port-demo'), join(dataDir, 'installed-plugins', 'port-demo'))

    writeLocalPlugin(srcRoot, 'port-demo', '1.1.0')
    const updated = await first.management.update('port-demo')
    assert.equal(updated.changed, true)
    assert.equal(updated.record.version, '1.1.0')
  } finally {
    await first.host.dispose()
  }

  const second = await makeWired()
  try {
    assert.deepEqual(await second.management.scan(), ['port-demo'])
    assert.equal(second.host.get('port-demo')?.managed?.installedVersion, '1.1.0')
    assert.equal((await second.management.remove('port-demo')).pluginId, 'port-demo')
    assert.equal(second.host.get('port-demo'), undefined)
  } finally {
    await second.host.dispose()
  }
})

test('KernelRuntime: unwired pluginManagementProvider rejects all management HTTP endpoints with 501', async (t) => {
  const dataDir = join(await useTempDir(t, 'helmx-pkg-port-'), 'kernel-unwired')
  const kernel = await openTestRuntime(t, { dir: dataDir, autoResume: false, fauxOptions: { tokensPerSecond: 1 } })
  await kernel.start()
  assert.equal(kernel.pluginManagement, undefined)

  const handler = createHubHandler(kernel as never)
  const { token } = await kernel.auth.setup('plugin-mgr-pass-12345')
  for (const [path, body] of [
    ['/api/plugins/doctor', { id: 'builtin:mentions' }],
    ['/api/plugins/rescan', undefined],
    ['/api/plugins/install', { source: '/tmp/x' }],
    ['/api/plugins/x/reload', undefined],
    ['/api/plugins/x/update', undefined],
    ['/api/plugins/x/remove', undefined],
  ] as const) {
    const res = await handler(
      new Request(`http://127.0.0.1:3202${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    )
    const json = (await res.json()) as { error?: { code?: string } }
    assert.equal(res.status, 501, `${path} must reject explicitly`)
    assert.equal(json.error?.code, 'unsupported_plugin_management')
  }
})

test('KernelRuntime: wired pluginManagementProvider warms records (rejecting corrupt config) and exposes management', async (t) => {
  const workDir = await useTempDir(t, 'helmx-pkg-port-')
  const srcDir = writeLocalPlugin(join(workDir, 'src-kernel'), 'kernel-pkg', '1.0.0')
  const kernel = await openTestRuntime(t, {
    dir: join(workDir, 'kernel-wired'),
    cwd: workDir,
    buildProvider: createPluginBuildProvider(),
    pluginManagementProvider: createPluginManagement,
    autoResume: false,
    fauxOptions: { tokensPerSecond: 1 },
  })
  const management = kernel.pluginManagement
  assert.ok(management)
  const installed = await management.install(srcDir, { enable: true })
  assert.equal(installed.summary.managed?.installedVersion, '1.0.0')
  assert.equal(kernel.plugins.get('kernel-pkg')?.managed?.installId, installed.record.id)
  assert.equal((await management.remove('kernel-pkg')).pluginId, 'kernel-pkg')
  assert.equal(kernel.plugins.get('kernel-pkg'), undefined)

  const corruptDir = join(workDir, 'kernel-corrupt')
  mkdirSync(corruptDir, { recursive: true })
  writeFileSync(join(corruptDir, 'config.json'), JSON.stringify({ pluginPackages: 'corrupt' }))
  await rejectsCode(
    openRuntime(corruptDir, { pluginManagementProvider: createPluginManagement, autoResume: false, fauxOptions: { tokensPerSecond: 1 } }),
    'config_corrupt',
  )
})
