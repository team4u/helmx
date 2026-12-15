/**
 * Standalone plugin bundle E2E: buildPluginStandaloneBundle -> 4-stage doctor (with/without buildProvider)
 * -> PluginPackageManager.install(enable:true) with zero npm calls -> live backend action & prebuilt plaintext client.
 */
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import { createEnvFabric } from '@helmx/envfabric'
import { KernelRuntime, createPluginDoctorHost } from '@helmx/kernel'
import { createPlatform } from '@helmx/platform'
import { buildPluginStandaloneBundle, createPluginBuildProvider, createPluginManagement, doctorPluginDir, type PackageRunner } from '@helmx/plugin-build'
import { HelmxError, PLUGIN_CLIENT_CSS_EXPORT } from '@helmx/protocol'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'vitest'
import { cleanupDir } from './helpers/hub-test-env.js'

function listFilesRecursive(root: string, prefix = ''): string[] {
  const out: string[] = []
  for (const e of readdirSync(root, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name
    if (e.isDirectory()) out.push(...listFilesRecursive(join(root, e.name), rel))
    else if (e.isFile()) out.push(rel)
  }
  return out.sort()
}

test('standalone bundle E2E: build -> 4-stage doctor -> install(enable:true) with zero npm calls and live backend/frontend execution', async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'helmx-standalone-e2e-'))
  const teardown: Array<() => Promise<void>> = []
  t.onTestFinished(async () => { for (const close of teardown.reverse()) await close(); await cleanupDir(rootDir) })

  const [srcDir, bundleDir, hubDataDir] = [join(rootDir, 'src-plugin'), join(rootDir, 'bundle-out'), join(rootDir, 'hub-data')]
  const files: Record<string, string> = {
    'node_modules/tiny-calc-esm/package.json': JSON.stringify({ name: 'tiny-calc-esm', type: 'module', main: 'index.js' }),
    'node_modules/tiny-calc-esm/index.js': 'export function doubleValue(n) { return n * 2 }\n',
    'node_modules/tiny-fmt-cjs/package.json': JSON.stringify({ name: 'tiny-fmt-cjs', main: 'index.js' }),
    'node_modules/tiny-fmt-cjs/index.js': 'const path = require("node:path"); module.exports = { label: (prefix, n) => path.posix.join(prefix, String(n)) };\n',
    'node_modules/tiny-widget-ui/package.json': JSON.stringify({ name: 'tiny-widget-ui', type: 'module', main: 'index.js' }),
    'node_modules/tiny-widget-ui/index.js': 'export const WIDGET_TITLE = "bundled-widget-title"\n',
    'plugin.json': JSON.stringify({ id: 'calc-widget', name: 'Calc Widget', description: 'fixture', version: '1.0.0', main: 'index.ts', clientRoot: './client', clientDependencies: ['tiny-widget-ui'] }),
    'package.json': JSON.stringify({ name: 'calc-widget', version: '1.0.0', dependencies: { 'tiny-calc-esm': '^1.0.0', 'tiny-fmt-cjs': '^1.0.0', 'tiny-widget-ui': '^1.0.0' } }),
    'index.ts': `import { HelmxError, type PluginDefinition } from '@helmx/protocol'\nimport { doubleValue } from 'tiny-calc-esm'\nimport fmt from 'tiny-fmt-cjs'\nexport default { id: 'calc-widget', name: 'Calc Widget', version: '1.0.0', clientRoot: './client', definePlugin(ctx) { ctx.action({ id: 'compute', description: 'Double & format', inputSchema: { type: 'object', properties: { value: { type: 'number' } }, required: ['value'], additionalProperties: false }, outputSchema: { type: 'object', properties: { result: { type: 'number' }, tag: { type: 'string' } }, required: ['result', 'tag'], additionalProperties: false }, idempotent: true, handler(input: { value: number }) { if (!Number.isFinite(input.value)) throw new HelmxError('validation_error', 'invalid', 400); const result = doubleValue(input.value); return { result, tag: fmt.label('calc', result) } } }); ctx.ui.workbenchPanel({ id: 'calc-panel', label: 'Calc Panel', client: { module: 'index.tsx', export: 'CalcPanel' } }) } } satisfies PluginDefinition\n`,
    'client/styles.css': '@media (hover: hover) { .calc-widget-box:hover { opacity: 0.9; } }\n',
    'client/index.tsx': `import { Badge } from '@helmx/ui'\nimport { WIDGET_TITLE } from 'tiny-widget-ui'\nimport './styles.css'\nexport function CalcPanel() { void Badge; return WIDGET_TITLE }\n`,
  }
  for (const [rel, content] of Object.entries(files)) { const full = join(srcDir, rel); mkdirSync(dirname(full), { recursive: true }); writeFileSync(full, content) }

  const bp = createPluginBuildProvider()
  let verifiedStaged = false
  const built = await buildPluginStandaloneBundle({
    pluginDir: srcDir, outDir: bundleDir,
    verifyDir: async (stagedDir) => {
      const report = await doctorPluginDir(stagedDir, { buildProvider: bp, createDoctorHost: (d) => createPluginDoctorHost(d, bp) })
      if (!report.ok) throw new HelmxError('plugin_bundle_doctor_failed', JSON.stringify(report.checks), 422, { report })
      verifiedStaged = true
    },
  })
  assert.deepEqual([verifiedStaged, built.pluginId, built.hasClient], [true, 'calc-widget', true])
  assert.equal(listFilesRecursive(bundleDir).some((f) => f.endsWith('.gz')) || existsSync(join(bundleDir, 'package.json')) || existsSync(join(bundleDir, 'node_modules')), false)

  const docNoBp = await doctorPluginDir(bundleDir, { createDoctorHost: (d) => createPluginDoctorHost(d) })
  assert.deepEqual([docNoBp.ok, docNoBp.checks.map((c) => c.id)], [true, ['manifest', 'backend', 'register', 'client']])

  const runnerCalls: Array<{ cmd: string; args: string[] }> = []
  const spyRunner: PackageRunner = async (cmd, args) => { runnerCalls.push({ cmd, args }); throw new Error(`unexpected: ${cmd}`) }
  const models = createModels()
  models.setProvider(fauxProvider({ tokensPerSecond: 1 }).provider)
  const kernel = await KernelRuntime.open({
    execution: createEnvFabric, platform: createPlatform, dataDir: hubDataDir, cwd: hubDataDir, model: 'faux/faux-1', models, autoResume: false,
    pluginManagementProvider: (ctx) => createPluginManagement({ ...ctx, runner: spyRunner }),
  })
  teardown.push(() => kernel.close())

  const inst = await kernel.pluginManagement!.install(bundleDir, { enable: true })
  assert.deepEqual([runnerCalls.length, inst.record.pluginId, inst.summary.id, inst.summary.enabled, inst.enableError], [0, 'calc-widget', 'calc-widget', true, undefined])
  assert.deepEqual(await kernel.plugins.invokeAction('calc-widget', 'compute', { value: 21 }), { result: 42, tag: 'calc/42' })

  const mod = await kernel.plugins.getClientModule('calc-widget', 'index.tsx')
  assert.ok(mod.gzipped === undefined && mod.exports.includes('CalcPanel') && mod.exports.includes(PLUGIN_CLIENT_CSS_EXPORT) && /bundled-widget-title/.test(mod.code) && mod.code.includes('data-plugin-id=\\"calc-widget\\"'))

  const installedDir = join(hubDataDir, 'installed-plugins', 'calc-widget')
  assert.equal(listFilesRecursive(installedDir).some((f) => f.endsWith('.gz')) || existsSync(join(installedDir, 'package.json')) || existsSync(join(installedDir, 'node_modules')), false)
  assert.equal(readFileSync(join(installedDir, 'plugin.json'), 'utf8').includes('"main": "index.mjs"'), true)
})
