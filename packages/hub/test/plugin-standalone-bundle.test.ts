/**
 * End-to-end integration test for standalone plugin bundles (`buildPluginStandaloneBundle`):
 * - Bundles a TypeScript plugin with `clientRoot: './client'` + pure-JS ESM/CJS backend npm deps
 *   + frontend `clientDependencies`;
 * - Verifies full 4-stage `doctorPluginDir` on the bundle (both with and without `buildProvider`);
 * - Installs the bundle through real `PluginPackageManager.install(<outDir>, { enable: true })`
 *   with a spy subprocess runner asserting ZERO `npm` calls;
 * - Verifies the installed plugin's backend action (using inlined npm deps) and prebuilt plaintext
 *   frontend module (`getClientModule` with no `.gz`) both operate cleanly on a `KernelRuntime`
 *   without any runtime `buildProvider` (zero esbuild / zero npm / zero TS transpilation).
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import { createModels } from '@earendil-works/pi-ai/models'
import { KernelRuntime, createPluginDoctorHost } from '@helmx/kernel'
import { createPlatform } from '@helmx/platform'
import {
  buildPluginStandaloneBundle,
  createPluginBuildProvider,
  createPluginManagement,
  doctorPluginDir,
  type PackageRunner,
} from '@helmx/plugin-build'
import { HelmxError, PLUGIN_CLIENT_CSS_EXPORT } from '@helmx/protocol'
import { cleanupDir } from './helpers/hub-test-env.js'
import { createEnvFabric } from '@helmx/envfabric'

function listFilesRecursive(root: string, prefix = ''): string[] {
  const out: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(join(root, entry.name), rel))
    } else if (entry.isFile()) {
      out.push(rel)
    }
  }
  return out.sort()
}

test('standalone bundle E2E: build -> 4-stage doctor -> PluginPackageManager.install(enable:true) with zero npm calls and live backend/frontend execution', { timeout: 60_000 }, async (t) => {
  // node:test runs `after` hooks in registration order and Windows keeps SQLite / plugin files locked
  // until the runtime is closed: tear the kernel down BEFORE removing the temp dir (a `useTempDir`
  // cleanup registered first would run first and fail with EPERM on Windows).
  const rootDir = mkdtempSync(join(tmpdir(), 'helmx-standalone-e2e-'))
  const teardown: Array<() => Promise<void>> = []
  t.after(async () => {
    for (const close of teardown.reverse()) await close()
    await cleanupDir(rootDir)
  }, { timeout: 60_000 })
  const srcDir = join(rootDir, 'src-plugin')
  const bundleDir = join(rootDir, 'bundle-out')
  const hubDataDir = join(rootDir, 'hub-data')

  mkdirSync(join(srcDir, 'client'), { recursive: true })
  mkdirSync(join(srcDir, 'node_modules', 'tiny-calc-esm'), { recursive: true })
  mkdirSync(join(srcDir, 'node_modules', 'tiny-fmt-cjs'), { recursive: true })
  mkdirSync(join(srcDir, 'node_modules', 'tiny-widget-ui'), { recursive: true })

  writeFileSync(
    join(srcDir, 'node_modules', 'tiny-calc-esm', 'package.json'),
    JSON.stringify({ name: 'tiny-calc-esm', type: 'module', main: 'index.js' }),
  )
  writeFileSync(
    join(srcDir, 'node_modules', 'tiny-calc-esm', 'index.js'),
    'export function doubleValue(n) { return n * 2 }\n',
  )

  writeFileSync(
    join(srcDir, 'node_modules', 'tiny-fmt-cjs', 'package.json'),
    JSON.stringify({ name: 'tiny-fmt-cjs', main: 'index.js' }),
  )
  writeFileSync(
    join(srcDir, 'node_modules', 'tiny-fmt-cjs', 'index.js'),
    'const path = require("node:path"); module.exports = { label: (prefix, n) => path.posix.join(prefix, String(n)) };\n',
  )

  writeFileSync(
    join(srcDir, 'node_modules', 'tiny-widget-ui', 'package.json'),
    JSON.stringify({ name: 'tiny-widget-ui', type: 'module', main: 'index.js' }),
  )
  writeFileSync(
    join(srcDir, 'node_modules', 'tiny-widget-ui', 'index.js'),
    'export const WIDGET_TITLE = "bundled-widget-title"\n',
  )

  writeFileSync(
    join(srcDir, 'plugin.json'),
    JSON.stringify(
      {
        id: 'calc-widget',
        name: 'Calc Widget',
        description: 'Standalone bundle integration fixture',
        version: '1.0.0',
        main: 'index.ts',
        clientRoot: './client',
        clientDependencies: ['tiny-widget-ui'],
      },
      null,
      2,
    ),
  )
  writeFileSync(
    join(srcDir, 'package.json'),
    JSON.stringify({
      name: 'calc-widget',
      version: '1.0.0',
      dependencies: {
        'tiny-calc-esm': '^1.0.0',
        'tiny-fmt-cjs': '^1.0.0',
        'tiny-widget-ui': '^1.0.0',
      },
    }),
  )
  writeFileSync(
    join(srcDir, 'index.ts'),
    [
      "import { HelmxError, type PluginDefinition } from '@helmx/protocol'",
      "import { doubleValue } from 'tiny-calc-esm'",
      "import fmt from 'tiny-fmt-cjs'",
      'export default {',
      "  id: 'calc-widget',",
      "  name: 'Calc Widget',",
      "  version: '1.0.0',",
      "  clientRoot: './client',",
      '  definePlugin(ctx) {',
      '    ctx.action({',
      "      id: 'compute',",
      "      description: 'Double a number and format via bundled pure-JS deps',",
      '      inputSchema: { type: "object", properties: { value: { type: "number" } }, required: ["value"], additionalProperties: false },',
      '      outputSchema: { type: "object", properties: { result: { type: "number" }, tag: { type: "string" } }, required: ["result", "tag"], additionalProperties: false },',
      '      idempotent: true,',
      '      handler(input: { value: number }) {',
      '        if (!Number.isFinite(input.value)) throw new HelmxError("validation_error", "invalid number", 400)',
      '        const result = doubleValue(input.value)',
      '        return { result, tag: fmt.label("calc", result) }',
      '      },',
      '    })',
      '    ctx.ui.workbenchPanel({',
      "      id: 'calc-panel',",
      "      label: 'Calc Panel',",
      "      client: { module: 'index.tsx', export: 'CalcPanel' },",
      '    })',
      '  },',
      '} satisfies PluginDefinition',
    ].join('\n'),
  )
  writeFileSync(
    join(srcDir, 'client', 'styles.css'),
    '@media (hover: hover) { .calc-widget-box:hover { opacity: 0.9; } }\n',
  )
  writeFileSync(
    join(srcDir, 'client', 'index.tsx'),
    [
      "import { Badge } from '@helmx/ui'",
      "import { WIDGET_TITLE } from 'tiny-widget-ui'",
      "import './styles.css'",
      'export function CalcPanel() { void Badge; return WIDGET_TITLE }',
    ].join('\n'),
  )

  const buildProvider = createPluginBuildProvider()
  let verifiedStaged = false
  const built = await buildPluginStandaloneBundle({
    pluginDir: srcDir,
    outDir: bundleDir,
    verifyDir: async (stagedDir) => {
      const report = await doctorPluginDir(stagedDir, { buildProvider, createDoctorHost: (dataDir) => createPluginDoctorHost(dataDir, buildProvider) })
      if (!report.ok) {
        throw new HelmxError('plugin_bundle_doctor_failed', JSON.stringify(report.checks), 422, { report })
      }
      verifiedStaged = true
    },
  })

  assert.equal(verifiedStaged, true)
  assert.equal(built.pluginId, 'calc-widget')
  assert.equal(built.hasClient, true)
  const bundleFiles = listFilesRecursive(bundleDir)
  assert.equal(bundleFiles.some((f) => f.endsWith('.gz')), false, 'bundle must not contain .gz files')
  assert.equal(existsSync(join(bundleDir, 'package.json')), false, 'bundle must not contain package.json')
  assert.equal(existsSync(join(bundleDir, 'node_modules')), false, 'bundle must not contain node_modules')

  // 4-stage doctor passes on the standalone bundle even WITHOUT buildProvider (pure ESM + prebuilt plaintext client).
  const doctorWithoutBuildProvider = await doctorPluginDir(bundleDir, { createDoctorHost: (dataDir) => createPluginDoctorHost(dataDir) })
  assert.equal(
    doctorWithoutBuildProvider.ok,
    true,
    `standalone bundle must pass 4-stage doctor without buildProvider: ${JSON.stringify(doctorWithoutBuildProvider.checks)}`,
  )
  assert.deepEqual(
    doctorWithoutBuildProvider.checks.map((c) => c.id),
    ['manifest', 'backend', 'register', 'client'],
  )

  // Install via real PluginPackageManager into a KernelRuntime WITHOUT buildProvider, spying on all subprocess calls.
  const runnerCalls: Array<{ cmd: string; args: string[] }> = []
  const spyRunner: PackageRunner = async (cmd, args) => {
    runnerCalls.push({ cmd, args })
    throw new Error(`unexpected subprocess call during standalone bundle install: ${cmd} ${args.join(' ')}`)
  }

  const models = createModels()
  models.setProvider(fauxProvider({ tokensPerSecond: 1 }).provider)
  const kernel = await KernelRuntime.open({
    execution: createEnvFabric,
    platform: createPlatform,
    dataDir: hubDataDir,
    cwd: hubDataDir,
    model: 'faux/faux-1',
    models,
    autoResume: false,
    // Deliberately omit buildProvider to prove zero runtime esbuild / TS transpilation is needed.
    pluginManagementProvider: (ctx) => createPluginManagement({ ...ctx, runner: spyRunner }),
  })
  teardown.push(() => kernel.close())

  const management = kernel.pluginManagement
  assert.ok(management, 'wired runtime exposes the management port')
  const installResult = await management.install(bundleDir, { enable: true })
  assert.equal(runnerCalls.length, 0, `expected zero npm/subprocess calls, got: ${JSON.stringify(runnerCalls)}`)
  assert.equal(installResult.record.pluginId, 'calc-widget')
  assert.equal(installResult.summary.id, 'calc-widget')
  assert.equal(installResult.summary.enabled, true)
  assert.equal(installResult.enableError, undefined)

  // Invoke backend action backed by inlined ESM & CJS npm dependencies.
  const actionOut = await kernel.plugins.invokeAction('calc-widget', 'compute', { value: 21 })
  assert.deepEqual(actionOut, { result: 42, tag: 'calc/42' })

  // Serve prebuilt plaintext client module (no .gz, no buildProvider).
  const clientMod = await kernel.plugins.getClientModule('calc-widget', 'index.tsx')
  assert.equal(clientMod.gzipped, undefined, 'plaintext standalone client bundle has no .gz sibling')
  assert.ok(clientMod.exports.includes('CalcPanel'))
  assert.ok(clientMod.exports.includes(PLUGIN_CLIENT_CSS_EXPORT))
  assert.match(clientMod.code, /bundled-widget-title/)
  assert.ok(clientMod.code.includes('data-plugin-id=\\"calc-widget\\"'))

  // Confirm installed directory inside dataDir has zero .gz files and no package.json / node_modules.
  const installedDir = join(hubDataDir, 'installed-plugins', 'calc-widget')
  const installedFiles = listFilesRecursive(installedDir)
  assert.equal(installedFiles.some((f) => f.endsWith('.gz')), false)
  assert.equal(existsSync(join(installedDir, 'package.json')), false)
  assert.equal(existsSync(join(installedDir, 'node_modules')), false)
  assert.equal(readFileSync(join(installedDir, 'plugin.json'), 'utf8').includes('"main": "index.mjs"'), true)
})
