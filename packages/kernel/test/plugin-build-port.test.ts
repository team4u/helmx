/** Contract tests for `PluginBuildProvider`: explicit 501 rejection when omitted, full pipeline once injected. */
import { rejectsCode, throwsCode } from './helpers/errors.js'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { PluginHost } from '../src/plugins/plugin-host.js'
import { UiRegistry } from '../src/plugins/ui-registry.js'
import { MemoryDocStore, doctorPluginDir, useTempDir } from './helpers.js'
import { makeHostApi } from './helpers/plugin-fixture.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

test('UiRegistry: client-referenced declaration rejects 501 without provider and succeeds once injected', async (t) => {
  const clientRoot = join(await useTempDir(t, 'helmx-build-port-'), 'client')
  mkdirSync(clientRoot, { recursive: true })
  const decl = { id: 'cb', languages: ['x'], client: { module: 'index.tsx', export: 'X' } }
  throwsCode(() => new UiRegistry().registerUi('p:no-provider', 'markdown.codeBlock', decl, clientRoot), 'unsupported_client_build', 501)
  new UiRegistry(createPluginBuildProvider()).registerUi('p:with-provider', 'markdown.codeBlock', decl, clientRoot)
})

test('PluginHost.getClientModule: serving without provider fails with unsupported_client_build', async (t) => {
  const dataDir = await useTempDir(t, 'helmx-build-port-')
  const clientRoot = join(dataDir, 'client2')
  mkdirSync(clientRoot, { recursive: true })
  writeFileSync(join(clientRoot, 'index.tsx'), 'export const X = 1\n')
  const host = new PluginHost({ dataDir, host: makeHostApi(), docs: new MemoryDocStore() })
  t.onTestFinished(() => host.dispose())
  await host.register({ id: 'p:serve-no-provider', clientRoot, definePlugin: () => {} })
  await rejectsCode(host.getClientModule('p:serve-no-provider', 'index.tsx'), 'unsupported_client_build')
})

test('backend-ts-loader: TS load without transform rejects with unsupported_backend_ts_build; succeeds after injection', async (t) => {
  const dirPath = join(await useTempDir(t, 'helmx-build-port-'), 'ts-plugin')
  mkdirSync(dirPath, { recursive: true })
  const tsFile = join(dirPath, 'mod.ts')
  writeFileSync(tsFile, 'export const v: number = 7\n')

  // Spawn clean Node child so tsx's loader hook doesn't mask missing transform.
  const childPath = join(dirPath, 'child.mjs')
  writeFileSync(
    childPath,
    `
const { registerPluginTsRoot } = await import(${JSON.stringify(import.meta.resolve('@helmx/env-io'))})
const { createPluginBuildProvider } = await import(${JSON.stringify(import.meta.resolve('@helmx/plugin-build'))})
const root = ${JSON.stringify(dirPath)}, entry = 'file://' + ${JSON.stringify(tsFile)}
const off1 = registerPluginTsRoot(root)
try { await import(entry + '?no-transform'); console.log('FAIL loaded'); process.exit(1) }
catch (e) { if (e.code !== 'unsupported_backend_ts_build') { console.log('FAIL code ' + e.code); process.exit(1) } }
off1()
const off2 = registerPluginTsRoot(root, { transform: createPluginBuildProvider().transformBackendTs })
const mod = await import(entry + '?with-transform')
if (mod.v !== 7) { console.log('FAIL value ' + mod.v); process.exit(1) }
off2(); console.log('CHILD_OK')
`,
  )
  const out = execFileSync(process.execPath, [childPath], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] })
  assert.ok(out.includes('CHILD_OK'), `child process failed: ${out}`)
})

test('doctor: client plugin rejects without provider and passes with it; JS-only passes without provider', async (t) => {
  const dataDir = await useTempDir(t, 'helmx-build-port-')

  const clientDir = join(dataDir, 'installed-plugins', 'port-client')
  mkdirSync(join(clientDir, 'client'), { recursive: true })
  writeFileSync(join(clientDir, 'plugin.json'), JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'port-client', main: 'index.mjs', clientRoot: './client' }))
  writeFileSync(
    join(clientDir, 'index.mjs'),
    `export default { id: 'port-client', name: 'Port Client', definePlugin(ctx) { ctx.ui.screen({ id: 's1', title: 'S', client: { module: 'index.tsx', export: 'X' } }) } }\n`,
  )
  writeFileSync(join(clientDir, 'client', 'index.tsx'), 'export const X = 1\n')

  const noProvider = await doctorPluginDir(clientDir)
  assert.equal(noProvider.ok, false)
  assert.ok(noProvider.checks.some((c) => c.error?.code === 'unsupported_client_build'))
  assert.equal((await doctorPluginDir(clientDir, { buildProvider: createPluginBuildProvider() })).ok, true)

  const jsDir = join(dataDir, 'installed-plugins', 'port-js')
  mkdirSync(jsDir, { recursive: true })
  writeFileSync(join(jsDir, 'plugin.json'), JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'port-js', main: 'index.mjs' }))
  writeFileSync(
    join(jsDir, 'index.mjs'),
    `export default { id: 'port-js', name: 'Port JS', definePlugin(ctx) { ctx.action({ id: 'a', description: 'A', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({}) }) } }\n`,
  )
  assert.equal((await doctorPluginDir(jsDir)).ok, true)
})

test('KernelRuntime: registering client-referenced plugin without buildProvider rejects explicitly', async (t) => {
  const dataDir = await useTempDir(t, 'helmx-build-port-')
  const kernel = await openTestRuntime(t, { dir: dataDir, autoResume: false, fauxOptions: { tokensPerSecond: 1 } })
  const clientRoot = join(dataDir, 'client-src')
  mkdirSync(clientRoot, { recursive: true })
  writeFileSync(join(clientRoot, 'index.tsx'), 'export const X = 1\n')
  await rejectsCode(
    kernel.plugins.register({
      id: 'p:runtime-no-provider',
      clientRoot,
      definePlugin: (ctx) => {
        ctx.ui.screen({ id: 's', label: 'S', client: { module: 'index.tsx', export: 'X' } })
      },
    }),
    'unsupported_client_build',
  )
})
