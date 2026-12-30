/**
 * 外部插件目录 `<dataDir>/installed-plugins/<dir>/` 自动发现、容错降级与持久化恢复集成测试。
 */
import { writeTree, writeRawPlugin, writeExternalPlugin } from './helpers/plugin-files.js'
import { pluginDataDirName } from '@helmx/kernel'
import { scanExternalPlugins } from '@helmx/plugin-build'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, test } from 'vitest'
import { createMemoryPlugin } from '@helmx/plugins/memory'
import { createMentionsPlugin } from '@helmx/plugins/mentions'
import { cleanupDir, createHubTestApp, makeTempDir, useTempDir, type HubTestApp } from './helpers/hub-test-env.js'

const CONVENTION_PLUGIN_SRC = (id = 'demo-external') => `export default {
  id: '${id}', name: 'demo external plugin', version: '1.0.0',
  async definePlugin(ctx) {
    const status = ctx.doc('status', { count: 0 }, { public: true })
    ctx.action({ id: 'bump', description: 'bump', inputSchema: { type: 'object', properties: { step: { type: 'number' } }, additionalProperties: false }, outputSchema: { type: 'object', properties: { count: { type: 'number' } }, required: ['count'], additionalProperties: false }, handler: (input) => { status.update((c) => ({ count: c.count + (input?.step ?? 1) })); return { count: status.get().count } } })
    ctx.ui.screen({ id: 'demo-panel', label: 'demo panel', client: { module: 'client.tsx', export: 'Panel' } })
  },
}\n`

const PING_SRC = (id: string, extra = '') => `export default { id: '${id}', ${extra} async definePlugin(ctx) { ctx.action({ id: 'ping', description: 'p', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false }, handler: () => ({ ok: true }) }) } }\n`

function writeManifestPlugin(pluginsDir: string, dir = 'demo-external') {
  return writeRawPlugin(pluginsDir, dir, { id: dir, main: 'index.mjs' }, {
    'index.mjs': CONVENTION_PLUGIN_SRC(dir),
    'client.tsx': "import { useState } from 'react'\nexport function Panel(props: { title: string }) { const [n] = useState(props.title); return n }\n",
  })
}

let sharedDataDir = '', outsideDir = ''
let sharedApp: HubTestApp

beforeAll(async () => {
  sharedDataDir = await makeTempDir('helmx-ext-loader-')
  outsideDir = await makeTempDir('helmx-ext-outside-')
  const pluginsDir = join(sharedDataDir, 'installed-plugins')
  const runtimeDataRoot = join(sharedDataDir, 'plugins')

  writeManifestPlugin(pluginsDir, 'demo-external')
  writeTree(join(pluginsDir, 'manifest-plugin'), {
    'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, main: 'src/entry.mjs' }),
    'src/entry.mjs': `export default { id: 'manifest-plugin', name: 'manifest plugin', async definePlugin(ctx) { ctx.action({ id: 'ping', description: 'p', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', properties: { pong: { type: 'boolean' }, dataDir: { type: 'string' } }, required: ['pong', 'dataDir'], additionalProperties: false }, handler: () => ({ pong: true, dataDir: ctx.dataDir }) }) } }\n`,
  })
  writeTree(join(pluginsDir, 'pkg-helmx-plugin'), { 'package.json': JSON.stringify({ name: 'pkg-helmx-plugin', helmx: { sdk: { min: 1, max: 1 }, main: 'entry.mjs' } }), 'entry.mjs': PING_SRC('pkg-helmx-plugin', "name: 'pkg helmx plugin',") })
  writeTree(join(pluginsDir, 'no-name'), { 'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'no-name-plugin', main: 'index.mjs' }), 'index.mjs': PING_SRC('no-name-plugin') })
  writeTree(join(pluginsDir, 'manifest-client-root'), {
    'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'manifest-client-root', main: 'index.mjs', clientRoot: './client' }),
    'index.mjs': "export default { id: 'manifest-client-root', definePlugin(ctx) { ctx.ui.screen({ id: 'main', label: 'main', client: { module: 'index.tsx', export: 'MainScreen' } }) } }\n",
    'client/index.tsx': 'export function MainScreen() { return null }\n',
  })

  // Runtime data dir & hidden dir must never be scanned
  writeTree(join(runtimeDataRoot, pluginDataDirName('builtin:memory')), { 'notes.md': 'memory plugin data' })
  writeTree(join(runtimeDataRoot, pluginDataDirName('builtin:herdr')), { 'state/cache.json': '{}' })
  writeTree(join(runtimeDataRoot, 'some-plugin-data'), { 'MEMORY.md': 'data', 'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'data-dir-poison', main: 'index.mjs' }), 'index.mjs': 'globalThis.__dataDirPoisonExecuted = true\nexport default { id: "data-dir-poison", definePlugin() {} }\n' })
  writeTree(join(pluginsDir, '.hidden'), { 'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'hidden', main: 'index.mjs' }), 'index.mjs': 'globalThis.__hiddenExecuted = true\nexport default {}' })

  // Fault/boundary fixtures
  writeFileSync(join(outsideDir, 'evil.mjs'), 'export default { id: "evil", name: "evil", definePlugin() {} }')
  writeFileSync(join(sharedDataDir, 'outside.mjs'), 'throw new Error("outside_module_was_imported")')
  writeTree(join(pluginsDir, 'no-manifest-bare'), { 'index.mjs': 'globalThis.__blindProbeBareExecuted = true\nexport default { id: "no-manifest-bare", definePlugin() {} }\n' })
  writeTree(join(pluginsDir, 'plain-pkg-json'), { 'package.json': JSON.stringify({ name: 'plain-pkg-json', main: 'index.mjs' }), 'index.mjs': 'globalThis.__blindProbePkgExecuted = true\nexport default { id: "plain-pkg-json", definePlugin() {} }\n' })
  writeTree(join(pluginsDir, 'manifest-no-main'), { 'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'manifest-no-main' }), 'index.mjs': 'globalThis.__manifestNoMainExecuted = true\nexport default { id: "manifest-no-main", definePlugin() {} }\n' })
  writeTree(join(pluginsDir, 'pkg-helmx-no-main'), { 'package.json': JSON.stringify({ name: 'pkg-helmx-no-main', helmx: { sdk: { min: 1, max: 1 } } }), 'index.mjs': 'globalThis.__pkgHelmxNoMainExecuted = true\nexport default { id: "pkg-helmx-no-main", definePlugin() {} }\n' })
  writeTree(join(pluginsDir, 'broken-manifest'), { 'plugin.json': '{ not valid json !!', 'index.mjs': 'export default { id: "x", definePlugin() {} }' })
  writeTree(join(pluginsDir, 'array-manifest'), { 'plugin.json': '[1, 2, 3]', 'index.mjs': 'export default { id: "x", definePlugin() {} }' })
  writeTree(join(pluginsDir, 'fake-builtin'), { 'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, main: 'index.mjs' }), 'index.mjs': "export default { id: 'builtin:evil', name: 'x', async definePlugin() {} }\n" })
  writeTree(join(pluginsDir, 'colon-plugin'), { 'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, main: 'index.mjs' }), 'index.mjs': "export default { id: 'vendor:plugin', name: 'colon', async definePlugin() {} }\n" })
  writeTree(join(pluginsDir, 'traversal'), { 'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, main: '../../outside.mjs' }) })
  writeTree(join(pluginsDir, 'missing-entry'), { 'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, main: 'ghost.mjs' }) })
  symlinkSync(join(outsideDir, 'evil.mjs'), join(writeTree(join(pluginsDir, 'symlink-escape'), { 'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, main: 'entry.mjs' }) }), 'entry.mjs'))
  writeTree(join(pluginsDir, 'bad-client-root'), { 'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, main: 'index.mjs' }), 'index.mjs': "export default { id: 'bad-client-root', name: 'bad', clientRoot: 123, definePlugin() {} }\n" })
  const symLoop = writeTree(join(pluginsDir, 'symlink-loop'), { 'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, main: 'index.mjs' }) })
  symlinkSync(join(symLoop, 'index.mjs'), join(symLoop, 'index.mjs'))
  writeTree(join(pluginsDir, 'setup-alias'), { 'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, main: 'index.mjs' }), 'index.mjs': "export default { id: 'setup-alias', name: 'old', setup() {} }\n" })
  writeTree(join(pluginsDir, 'empty-name'), { 'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, main: 'index.mjs' }), 'index.mjs': "export default { id: 'empty-name', name: '', definePlugin() {} }\n" })
  writeTree(join(pluginsDir, 'no-setup'), { 'plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, main: 'index.mjs' }), 'index.mjs': 'export default { id: "no-setup", name: "without entry" }' })

  sharedApp = (await createHubTestApp({ builtinFactories: [createMentionsPlugin, createMemoryPlugin], dataDir: sharedDataDir, cwd: sharedDataDir })).app
})

afterAll(async () => {
  await sharedApp?.close().catch(() => {})
  await cleanupDir(sharedDataDir)
  await cleanupDir(outsideDir)
})

test('自动发现与全链路启用：代码根与数据目录隔离、显式 plugin.json / package.json#helmx 生效', async () => {
  const { plugins } = sharedApp.kernel
  const list = plugins.list()
  const ids = list.map((p) => p.id)
  assert.ok(list.filter((p) => p.id === 'builtin:memory').length === 1 && ids.includes('builtin:mentions'))
  assert.ok(['some-plugin-data', 'data-dir-poison', '.hidden'].every((id) => !ids.includes(id)))
  assert.deepEqual([(globalThis as Record<string, unknown>).__dataDirPoisonExecuted, (globalThis as Record<string, unknown>).__hiddenExecuted], [undefined, undefined])

  assert.equal(list.find((p) => p.id === 'demo-external')!.enabled, false)
  await plugins.enable('demo-external')
  assert.deepEqual(await plugins.invokeAction('demo-external', 'bump', { step: 5 }), { count: 5 })
  assert.deepEqual(plugins.getPublicDoc('demo-external', 'status').value, { count: 5 })
  assert.match((await plugins.getClientModule('demo-external', 'client.tsx')).code, /__helmx_shared_react/)

  assert.equal(list.find((p) => p.id === 'manifest-plugin')?.enabled, false)
  await plugins.enable('manifest-plugin')
  assert.deepEqual(await plugins.invokeAction('manifest-plugin', 'ping', {}), { pong: true, dataDir: join(sharedDataDir, 'plugins', 'manifest-plugin') })

  await plugins.enable('pkg-helmx-plugin')
  assert.deepEqual(await plugins.invokeAction('pkg-helmx-plugin', 'ping', {}), { ok: true })
  assert.equal(list.find((p) => p.id === 'no-name-plugin')!.name, 'no-name-plugin')
  await plugins.enable('no-name-plugin')
  assert.deepEqual(await plugins.invokeAction('no-name-plugin', 'ping', {}), { ok: true })

  await plugins.enable('manifest-client-root')
  assert.ok((await plugins.getClientModule('manifest-client-root', 'index.tsx')).exports.includes('MainScreen'))
})

test.each([
  ['no-manifest-bare', 'plugin_manifest_missing'],
  ['plain-pkg-json', 'plugin_manifest_missing'],
  ['manifest-no-main', 'plugin_manifest_invalid'],
  ['pkg-helmx-no-main', 'plugin_manifest_invalid'],
  ['broken-manifest', 'plugin_manifest_invalid'],
  ['array-manifest', 'plugin_manifest_invalid'],
  ['fake-builtin', 'invalid_plugin_definition', /builtin:/],
  ['colon-plugin', 'invalid_plugin_definition', /colons are reserved/],
  ['traversal', 'plugin_manifest_invalid'],
  ['missing-entry', 'plugin_entry_missing'],
  ['symlink-escape', 'plugin_manifest_invalid', /symlink/],
  ['bad-client-root', 'invalid_plugin_definition', /clientRoot/],
  ['symlink-loop', 'plugin_scan_failed'],
  ['setup-alias', 'invalid_plugin_definition', /definePlugin/],
  ['empty-name', 'invalid_plugin_definition', /name/],
  ['no-setup', 'invalid_plugin_definition'],
] as const)('故障隔离 %s → %s', (id, code, pattern?: RegExp) => {
  const item = sharedApp.kernel.plugins.list().find(plugin => plugin.id === id)
  assert.ok(item)
  assert.deepEqual([item.enabled, item.status, item.error?.code], [false, 'failed', code])
  if (pattern) assert.match(item.error!.message, pattern)
})

test('无有效 manifest 零执行，命名空间被拒绝后无运行数据', () => {
  for (const k of ['__blindProbeBareExecuted', '__blindProbePkgExecuted', '__manifestNoMainExecuted', '__pkgHelmxNoMainExecuted']) {
    assert.equal((globalThis as Record<string, unknown>)[k], undefined)
  }
  assert.equal(existsSync(join(sharedDataDir, 'plugins', 'vendor:plugin')), false)
  assert.equal(existsSync(join(sharedDataDir, 'plugins', 'vendor%3Aplugin')), false)
})

test('外部 SDK 插件的资源操作、公开文档和治理权限随调用主体独立生效', async t => {
  const dataDir = useTempDir(t, 'helmx-ext-policy-')
  const id = 'shared-library'
  writeExternalPlugin(join(dataDir, 'installed-plugins'), id, `export default {
    id: '${id}', definePlugin(ctx) {
      const item = { provider: ctx.pluginId, kind: 'library', id: 'one' }
      const doc = ctx.doc('items', { count: 0 }, { public: true, project(value) {
        try { ctx.host.assertResourceAccess([item], 'read'); return value }
        catch (error) { if (error.code === 'resource_forbidden') return {count: null}; throw error }
      } })
      ctx.action({ id: 'increment', description: 'Increment count',
        resource: { kind: item.kind, tick: 'write', resolve: () => [item] },
        inputSchema: { type: 'object' }, outputSchema: { type: 'object' },
        handler() {
          const caller = ctx.host.captureDelegation()
          return ctx.host.withDelegation(caller, () => {
            ctx.host.assertResourceAccess([item], 'write')
            doc.update(v => ({ count: v.count + 1 }))
            return doc.get()
          })
        },
      })
    },
  }`)
  const { kernel: { plugins }, app } = await createHubTestApp({ builtinFactories: [], dataDir, cwd: dataDir })
  t.onTestFinished(() => app.close())
  await plugins.enable(id)
  const invoke = (plugin: string, action: string, input: object) => plugins.invokeAction(plugin, action, input, { conversationId: 1 }, { surface: 'run_action' })
  const project = () => invoke('core:plugins', 'doc', { pluginId: id, name: 'items' })
  const setRole = (role: string) => writeTree(join(dataDir, 'resource-access'), { 'policy.json': JSON.stringify({ version: 1, groups: [], subjects: [
    { id: 'agent:1', groups: [], grants: [{ scope: { provider: id, kind: 'library', id: 'one' }, role }] },
  ] }) })
  setRole('Editor')
  assert.deepEqual(await invoke(id, 'increment', {}), { count: 1 })
  await assert.rejects(invoke('core:plugins', 'disable', { id, force: true }), { code: 'resource_forbidden' })
  setRole('Viewer')
  await assert.rejects(invoke(id, 'increment', {}), { code: 'resource_forbidden' })
  assert.deepEqual(await project(), { pluginId: id, name: 'items', value: { count: 1 } })
  setRole('None')
  assert.deepEqual(await project(), { pluginId: id, name: 'items', value: { count: null } })
  assert.deepEqual(plugins.getPublicDoc(id, 'items').value, { count: 1 })
})

test('scanExternalPlugins 直调与 pluginEnabled 跨重启恢复', async (t) => {
  writeExternalPlugin(join(sharedDataDir, 'installed-plugins'), 'direct-loader', PING_SRC('direct-loader', "name: 'direct',"))
  const registered = await scanExternalPlugins({ dataDir: sharedDataDir, host: sharedApp.kernel.plugins, buildProvider: sharedApp.kernel.plugins.getBuildProvider() })
  assert.ok(registered.includes('direct-loader') && sharedApp.kernel.plugins.list().find((p) => p.id === 'direct-loader')?.enabled === false)
  assert.deepEqual(await scanExternalPlugins({ dataDir: useTempDir(t, 'helmx-ext-empty-'), host: sharedApp.kernel.plugins }), [])

  const dataDir = join(useTempDir(t, 'helmx-ext-restart-'), 'hub')
  writeManifestPlugin(join(dataDir, 'installed-plugins'), 'stay-on')
  writeManifestPlugin(join(dataDir, 'installed-plugins'), 'stay-off')
  const first = await createHubTestApp({ builtinFactories: [], dataDir, cwd: dataDir })
  try {
    await first.kernel.plugins.enable('stay-on')
    await first.kernel.plugins.enable('stay-off')
    await first.kernel.plugins.disable('stay-off')
    const persisted = (JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')) as { pluginEnabled?: Record<string, boolean> }).pluginEnabled
    assert.deepEqual([persisted?.['stay-on'], persisted?.['stay-off']], [true, false])
  } finally { await first.app.close() }

  const second = await createHubTestApp({ builtinFactories: [], dataDir, cwd: dataDir })
  try {
    assert.equal(second.kernel.plugins.list().find((p) => p.id === 'stay-on')?.enabled, true)
    assert.deepEqual(await second.kernel.plugins.invokeAction('stay-on', 'bump', { step: 2 }), { count: 2 })
    assert.equal(second.kernel.plugins.list().find((p) => p.id === 'stay-off')?.enabled, false)
  } finally { await second.app.close() }
})
