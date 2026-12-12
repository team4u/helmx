/**
 * Contract tests for managed frontend npm dependencies (`clientDependencies`) in external plugins:
 * - Manifest parsing: merges and deduplicates `plugin.json` clientDependencies and `package.json`
 *   helmx.clientDependencies; rejects invalid specifiers (relative/absolute paths, `..` segments,
 *   non-strings) with plugin_manifest_invalid;
 * - normalizeDefinition: maps manifest specifiers to npmDependencies (resolved from plugin root dir)
 *   and strips any npmDependencies declared directly in code (blocking arbitrary resolution);
 * - assertExternalDefinition display-copy name: LocalizedText rule at the import
 *   boundary (pure-function drive, no fixture files — see test comment);
 * - Inter-plugin dependencies manifest (`plugin.json` dependencies / `package.json` helmx.dependencies)
 *   merges into definition; top-level npm `package.json` dependencies are never misread as plugin deps;
 * - Real compilation pipeline: declared specifiers resolve into bundle from plugin node_modules;
 *   undeclared bare imports reject explicitly; declared-but-uninstalled modules emit clear diagnostics;
 * - doctor runs the same compiler resolution path end-to-end (client check carries managed npmRoots);
 * - Managed install: installRuntimeDeps installs manifest frontend deps (`--no-save` without
 *   modifying package.json), taking declared version ranges from package.json first.
 *
 * Runner: tsx --test; every test specifies timeout: 60_000 against deadlocks.
 */
import { test, beforeEach, afterEach } from 'vitest'
import assert from 'node:assert/strict'
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { HelmxError, clientNpmRootsOf, type PluginManagementHost } from '@helmx/protocol'
import { makePluginSummary } from '@helmx/test-kit'
import { cleanupDir, makeTempDir, useTempDir } from '@helmx/test-kit/node'
import {
  buildPluginClientBundleDir,
  clearClientCompilerMemoryCache,
  compilePluginClientModule,
  createPluginBuildProvider,
  PluginPackageManager,
  PluginPackageManagerStore,
  type PackageRunner,
} from '../src/index.js'
import {
  assertExternalDefinition,
  importPluginDefinition,
  normalizeDefinition,
  resolvePluginEntry,
  verifyDeclaredPrebuiltDir,
} from '../src/external-loader.js'
import { externalPluginsDir } from '../src/installed-plugins-dir.js'
import {
  inspectPluginDirManifest,
  readManifestClientDependencies,
  readManifestMeta,
  resolvePluginClientBuildPlan,
  resolvePluginEntryFromManifest,
} from '../src/plugin-manifest.js'
import { doctorPluginDir } from '../src/plugin-doctor.js'
import { createJsonConfigPort, makeStubDoctorHost } from './helpers/management-host-stub.js'

let workDir: string

beforeEach(async () => {
  workDir = await makeTempDir('helmx-client-deps-')
})

afterEach(async () => {
  await cleanupDir(workDir)
})

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/** Scaffolds a realistic external plugin directory with frontend dependencies (unique dir name keeps parallel fixtures isolated). */
function makePluginDir(options: { name?: string; clientDeps?: string[]; installLib?: boolean } = {}): string {
  const dir = join(workDir, options.name ?? 'chart-plugin')
  mkdirSync(join(dir, 'client'), { recursive: true })
  writeJson(join(dir, 'plugin.json'), {
    id: 'chart-plugin',
    version: '1.0.0',
    main: 'index.ts',
    clientRoot: './client',
    ...(options.clientDeps !== undefined ? { clientDependencies: options.clientDeps } : {}),
  })
  writeFileSync(
    join(dir, 'index.ts'),
    `export default {
  id: 'chart-plugin',
  version: '1.0.0',
  definePlugin(ctx) {
    ctx.ui.workbenchPanel({
      id: 'chart-panel',
      label: 'Chart Panel',
      client: { module: 'index.tsx', export: 'ChartPanel' },
    })
  },
}
`,
    'utf8',
  )
  writeFileSync(
    join(dir, 'client', 'index.tsx'),
    `import { makeLabel } from 'fake-chart-lib'
export function ChartPanel() {
  return makeLabel('panel')
}
`,
    'utf8',
  )
  if (options.installLib !== false) installFakeLib(dir)
  return dir
}

/** Installs fake npm package `fake-chart-lib` (ESM entry) inside the plugin's node_modules. */
function installFakeLib(dir: string): void {
  const libDir = join(dir, 'node_modules', 'fake-chart-lib')
  mkdirSync(libDir, { recursive: true })
  writeJson(join(libDir, 'package.json'), {
    name: 'fake-chart-lib',
    version: '9.9.9',
    main: 'index.js',
    type: 'module',
  })
  writeFileSync(
    join(libDir, 'index.js'),
    `export function makeLabel(x) { return 'fake-chart:' + x }
`,
    'utf8',
  )
}

async function importNormalized(dir: string) {
  const entry = await resolvePluginEntry(dir)
  assert.ok(entry, 'plugin entry should resolve')
  return normalizeDefinition(await importPluginDefinition(dir, entry), dir)
}

function throwsCode(fn: () => unknown, code: string): HelmxError {
  let caught: unknown
  try {
    fn()
  } catch (err) {
    caught = err
  }
  assert.ok(caught instanceof HelmxError, `expected HelmxError, got ${String(caught)}`)
  assert.equal(caught.code, code)
  return caught
}

// ---------------------------------------------------------------------------
// Manifest parsing and normalization
// ---------------------------------------------------------------------------

test('plugin.json and package.json helmx.clientDependencies merge and deduplicate; invalid specifiers reject explicitly', async () => {
  const dir = makePluginDir({ clientDeps: ['fake-chart-lib'] })
  writeJson(join(dir, 'package.json'), {
    name: 'chart-plugin-pkg',
    helmx: { clientDependencies: ['fake-chart-lib', 'other-lib'] },
  })
  assert.deepEqual(readManifestClientDependencies(inspectPluginDirManifest(dir)), ['fake-chart-lib', 'other-lib'])

  const bad = makePluginDir({ clientDeps: ['../escape'] })
  throwsCode(() => readManifestClientDependencies(inspectPluginDirManifest(bad)), 'plugin_manifest_invalid')
  const badAbs = makePluginDir({ clientDeps: ['/abs/path'] })
  throwsCode(() => readManifestClientDependencies(inspectPluginDirManifest(badAbs)), 'plugin_manifest_invalid')
  const badSpace = makePluginDir({ clientDeps: [' fake-chart-lib '] })
  throwsCode(() => readManifestClientDependencies(inspectPluginDirManifest(badSpace)), 'plugin_manifest_invalid')

  const badPkg = makePluginDir()
  writeJson(join(badPkg, 'package.json'), { name: 'x', helmx: { clientDependencies: [42] } })
  throwsCode(() => readManifestClientDependencies(inspectPluginDirManifest(badPkg)), 'plugin_manifest_invalid')

  const badName = makePluginDir({ clientDeps: ['foo:bar'] })
  throwsCode(() => readManifestClientDependencies(inspectPluginDirManifest(badName)), 'plugin_manifest_invalid')
})

test('inspectPluginDirManifest & resolvePluginEntryFromManifest: symlink containment, stage-scoped diagnostics, helmx.main js->ts preference, and CLI build-plan policy', async () => {
  // 1. Escaping symlink for plugin.json or package.json is rejected consistently across loader, CLI, and readManifestMeta.
  const outsideDir = join(workDir, 'outside-manifest')
  mkdirSync(outsideDir, { recursive: true })
  writeJson(join(outsideDir, 'plugin.json'), { id: 'escaped', main: 'index.ts' })
  writeJson(join(outsideDir, 'package.json'), { name: 'escaped-pkg', helmx: { main: 'index.ts' } })
  const symManifestDir = join(workDir, 'sym-manifest-pl')
  mkdirSync(symManifestDir, { recursive: true })
  symlinkSync(join(outsideDir, 'plugin.json'), join(symManifestDir, 'plugin.json'))
  throwsCode(() => inspectPluginDirManifest(symManifestDir), 'plugin_manifest_invalid')
  throwsCode(() => resolvePluginClientBuildPlan(symManifestDir), 'invalid_plugin_manifest')
  assert.deepEqual(readManifestMeta(symManifestDir), {})

  const symPkgDir = join(workDir, 'sym-pkg-pl')
  mkdirSync(symPkgDir, { recursive: true })
  symlinkSync(join(outsideDir, 'package.json'), join(symPkgDir, 'package.json'))
  throwsCode(() => inspectPluginDirManifest(symPkgDir), 'plugin_manifest_invalid')
  throwsCode(() => resolvePluginClientBuildPlan(symPkgDir), 'invalid_plugin_manifest')
  assert.deepEqual(readManifestMeta(symPkgDir, 'package.json'), {})

  const dirManifestPl = join(workDir, 'dir-manifest-pl')
  mkdirSync(join(dirManifestPl, 'plugin.json'), { recursive: true })
  throwsCode(() => inspectPluginDirManifest(dirManifestPl), 'plugin_manifest_invalid')
  throwsCode(() => resolvePluginClientBuildPlan(dirManifestPl), 'invalid_plugin_manifest')

  // 2. package.json#helmx.main prefers matching .ts/.mts/.cts source over compiled .js/.mjs/.cjs and falls back when absent.
  const tsPrefDir = join(workDir, 'helmx-ts-pref')
  mkdirSync(tsPrefDir, { recursive: true })
  writeJson(join(tsPrefDir, 'package.json'), { name: 'helmx-ts-pref', helmx: { main: 'entry.mjs', clientRoot: './ui' } })
  writeFileSync(join(tsPrefDir, 'entry.mts'), 'export default { id: "helmx-ts-pref", definePlugin() {} }\n')
  writeFileSync(join(tsPrefDir, 'entry.mjs'), 'export default { id: "helmx-ts-pref", definePlugin() {} }\n')
  assert.equal(await resolvePluginEntry(tsPrefDir), realpathSync(join(tsPrefDir, 'entry.mts')))

  const jsFallbackDir = join(workDir, 'helmx-js-fallback')
  mkdirSync(jsFallbackDir, { recursive: true })
  writeJson(join(jsFallbackDir, 'package.json'), { name: 'helmx-js-fallback', helmx: { main: 'entry.js' } })
  writeFileSync(join(jsFallbackDir, 'entry.js'), 'export default { id: "helmx-js-fallback", definePlugin() {} }\n')
  assert.equal(await resolvePluginEntry(jsFallbackDir), realpathSync(join(jsFallbackDir, 'entry.js')))

  // 3. Stage-scoped entry diagnostics match loader and standalone contracts:
  // 3a. plugin.json missing main with numeric clientRoot reports 400 pointing to main (not 500 clientRoot),
  //     and does not fall back to package.json#helmx.main.
  const noMainDir = join(workDir, 'plugin-json-no-main')
  mkdirSync(noMainDir, { recursive: true })
  writeJson(join(noMainDir, 'plugin.json'), { id: 'plugin-json-no-main', clientRoot: 123 })
  writeJson(join(noMainDir, 'package.json'), { name: 'plugin-json-no-main', helmx: { main: 'entry.js' } })
  writeFileSync(join(noMainDir, 'entry.js'), 'export default {}\n')
  await assert.rejects(
    resolvePluginEntry(noMainDir),
    (err: unknown) =>
      err instanceof HelmxError &&
      err.code === 'plugin_manifest_invalid' &&
      err.status === 400 &&
      /plugin\.json main must be a non-empty string/.test(err.message),
  )

  // 3b. plugin.json valid main does not fail entry resolution on a corrupt sibling package.json.
  const validMainBadPkg = join(workDir, 'valid-main-bad-pkg')
  mkdirSync(validMainBadPkg, { recursive: true })
  writeJson(join(validMainBadPkg, 'plugin.json'), { id: 'valid-main-bad-pkg', main: 'index.mjs' })
  writeFileSync(join(validMainBadPkg, 'index.mjs'), 'export default { id: "valid-main-bad-pkg", definePlugin() {} }\n')
  writeFileSync(join(validMainBadPkg, 'package.json'), '{corrupt')
  assert.equal(await resolvePluginEntry(validMainBadPkg), realpathSync(join(validMainBadPkg, 'index.mjs')))

  // 3c. package.json#helmx.main: "" yields 500 for loader and 400 for standalone, both pointing to package.json helmx.main.
  const emptyHelmxMainDir = join(workDir, 'empty-helmx-main')
  mkdirSync(emptyHelmxMainDir, { recursive: true })
  writeJson(join(emptyHelmxMainDir, 'package.json'), { name: 'empty-helmx-main', helmx: { main: '' } })
  await assert.rejects(
    resolvePluginEntry(emptyHelmxMainDir),
    (err: unknown) =>
      err instanceof HelmxError &&
      err.code === 'plugin_manifest_invalid' &&
      err.status === 500 &&
      /package\.json helmx\.main must be a non-empty string/.test(err.message),
  )
  assert.throws(
    () =>
      resolvePluginEntryFromManifest(
        inspectPluginDirManifest(emptyHelmxMainDir, { manifestErrorStatus: 400, dirDetailKey: 'pluginDir' }),
        { pluginJsonMainMode: 'standalone' },
      ),
    (err: unknown) =>
      err instanceof HelmxError &&
      err.code === 'plugin_manifest_invalid' &&
      err.status === 400 &&
      /package\.json helmx\.main must be a non-empty string/.test(err.message),
  )

  // 3d. Loader validates full package.json#helmx object (main -> clientRoot -> clientDist -> clientDependencies -> dependencies)
  //     during resolvePluginEntry, normalizeDefinition (even when code overrides clientRoot), and verifyDeclaredPrebuiltDir.
  const badHelmxRootDir = join(workDir, 'bad-helmx-client-root')
  mkdirSync(join(badHelmxRootDir, 'dist'), { recursive: true })
  writeFileSync(join(badHelmxRootDir, 'dist', 'index.js'), 'export default { id: "readonly-review", definePlugin() {} }\n')
  writeJson(join(badHelmxRootDir, 'package.json'), {
    name: 'readonly-review',
    helmx: { main: 'dist/index.js', clientRoot: 2 },
  })
  const isHelmxClientRoot500 = (err: unknown): boolean =>
    err instanceof HelmxError &&
    err.code === 'plugin_manifest_invalid' &&
    err.status === 500 &&
    /package\.json helmx\.clientRoot must be a non-empty string/.test(err.message)
  await assert.rejects(resolvePluginEntry(badHelmxRootDir), isHelmxClientRoot500)
  assert.throws(
    () => normalizeDefinition({ id: 'readonly-review', clientRoot: '.', definePlugin() {} }, badHelmxRootDir),
    isHelmxClientRoot500,
  )
  assert.throws(() => verifyDeclaredPrebuiltDir(badHelmxRootDir), isHelmxClientRoot500)

  // 3e. plugin.json empty main yields 400 at entry resolution while inspectPluginDirManifest succeeds.
  const emptyMainDir = join(workDir, 'plugin-json-empty-main')
  mkdirSync(emptyMainDir, { recursive: true })
  writeJson(join(emptyMainDir, 'plugin.json'), { id: 'plugin-json-empty-main', main: '' })
  const inspectedEmptyMain = inspectPluginDirManifest(emptyMainDir)
  assert.throws(
    () => resolvePluginEntryFromManifest(inspectedEmptyMain),
    (err: unknown) =>
      err instanceof HelmxError &&
      err.code === 'plugin_manifest_invalid' &&
      err.status === 400 &&
      /plugin\.json main must be a non-empty string/.test(err.message),
  )
  assert.throws(
    () => resolvePluginEntryFromManifest(inspectedEmptyMain, { pluginJsonMainMode: 'standalone' }),
    (err: unknown) =>
      err instanceof HelmxError &&
      err.code === 'plugin_manifest_invalid' &&
      err.status === 400 &&
      /plugin\.json\.main must be a non-empty string/.test(err.message),
  )

  // 4. resolvePluginClientBuildPlan honors CLI caller policy:
  //    lenient empty clientRoot -> default client/, explicit outDir skips clientDist, trims clientDependencies,
  //    rejects blank/non-string clientDependencies with invalid_plugin_manifest, and normalizes relative pluginDir.
  const badCliDir = join(workDir, 'bad-cli-manifest')
  mkdirSync(badCliDir, { recursive: true })
  writeJson(join(badCliDir, 'plugin.json'), { id: 'bad-cli-manifest', clientDependencies: ['   '] })
  throwsCode(() => resolvePluginClientBuildPlan(badCliDir), 'invalid_plugin_manifest')

  const relPlanDir = join(workDir, 'rel-plan-pl')
  mkdirSync(join(relPlanDir, 'client'), { recursive: true })
  writeJson(join(relPlanDir, 'plugin.json'), {
    id: 'rel-plan-pl',
    clientRoot: '',
    clientDist: 2,
    clientDependencies: [' fake-chart-lib ', 'fake-chart-lib'],
  })
  writeJson(join(relPlanDir, 'package.json'), {
    name: 'rel-plan-pl',
    helmx: { clientDependencies: ['  other-lib  '] },
  })
  const explicitOut = join(workDir, 'override-out')
  const relPlan = resolvePluginClientBuildPlan(relative(process.cwd(), relPlanDir), { outDir: explicitOut })
  assert.equal(relPlan.pluginId, 'rel-plan-pl')
  assert.equal(relPlan.clientRoot, join(relPlanDir, 'client'))
  assert.equal(relPlan.outDir, explicitOut)
  assert.deepEqual(relPlan.npmRoots, [{ specifiers: ['fake-chart-lib', 'other-lib'], packageRoot: relPlanDir }])
})

test('normalizeDefinition maps manifest specifiers to npmDependencies (plugin dir) and strips code-level declarations', async () => {
  const dir = makePluginDir({ clientDeps: ['fake-chart-lib'] })
  const entry = await resolvePluginEntry(dir)
  assert.ok(entry)
  const raw = await importPluginDefinition(dir, entry)
  // Code-injected/self-declared npmDependencies pointing elsewhere must be stripped.
  const withCodeDeps = { ...raw, npmDependencies: { react: '/usr/share/evil' } }
  const normalized = normalizeDefinition(withCodeDeps, dir)
  assert.deepEqual(normalized.npmDependencies, { 'fake-chart-lib': dir })
  assert.equal(normalized.clientRoot, join(dir, 'client'))

  assert.throws(
    () => normalizeDefinition({ ...raw, dependencies: 'not-an-array' as unknown as string[] }, dir),
    (err: unknown) => err instanceof HelmxError && err.code === 'invalid_plugin_definition',
  )
})

test('inter-plugin dependencies: manifest declarations merge into definition; top-level package.json dependencies are ignored', async () => {
  const dir = makePluginDir()
  writeJson(join(dir, 'package.json'), {
    name: 'chart-plugin-pkg',
    dependencies: { 'some-runtime-lib': '^1.0.0' },
    helmx: { dependencies: ['builtin:mentions', 'another-plugin'] },
  })
  const normalized = await importNormalized(dir)
  // npm top-level dependencies must never enter plugin dependencies; helmx.dependencies does.
  assert.deepEqual(normalized.dependencies, ['builtin:mentions', 'another-plugin'])

  // plugin.json dependencies parses identically and deduplicates when merged with code declarations.
  writeJson(join(dir, 'plugin.json'), {
    id: 'chart-plugin',
    main: 'index.ts',
    clientRoot: './client',
    dependencies: ['dep-a', 'dep-b'],
  })
  const entry2 = await resolvePluginEntry(dir)
  assert.ok(entry2)
  const raw2 = await importPluginDefinition(dir, entry2)
  const merged = normalizeDefinition({ ...raw2, dependencies: ['dep-a', 'code-dep'] }, dir)
  assert.deepEqual(merged.dependencies, ['dep-a', 'code-dep', 'dep-b', 'builtin:mentions', 'another-plugin'])

  // Invalid plugin ID (e.g. npm version specifiers) rejects cleanly on manifest read instead of ignoring silently.
  writeJson(join(dir, 'plugin.json'), {
    id: 'chart-plugin',
    main: 'index.ts',
    dependencies: ['dep@^1.0.0'],
  })
  await assert.rejects(
    importNormalized(dir),
    (err: unknown) => err instanceof HelmxError && err.code === 'plugin_manifest_invalid',
  )
})

test('assertExternalDefinition: display-copy name follows the LocalizedText rule at the import boundary', () => {
  // Pure-function drive on purpose: real module imports in this file share the
  // process-wide ESM cache (per-test workDirs differ, but same-name fixtures would
  // collide), so shape validation is asserted directly without fixture files.
  const base = { id: 'chart-plugin', definePlugin: () => {} };

  // Optional: omitting name keeps the minimal definition valid (same right as builtin plugins)
  const unnamed = assertExternalDefinition(base, '/ws/chart-plugin')
  assert.equal('name' in unnamed, false)

  // Valid display copy passes through raw: plain string and supported-locale map
  assert.deepEqual(
    assertExternalDefinition({ ...base, name: 'Chart' }, '/ws/chart-plugin').name,
    'Chart',
  )
  assert.deepEqual(
    assertExternalDefinition({ ...base, name: { en: 'Chart', 'zh-CN': '图表' } }, '/ws/chart-plugin').name,
    { en: 'Chart', 'zh-CN': '图表' },
  )

  // Invalid display copy rejected at the import boundary with the shared rule
  for (const value of ['', '   ', 42, true, null, [], {}, { fr: 'x' }, { 'zh-cn': 'x' }, { en: 1 }, { en: '' }, { en: 'Hi', 'zh-CN': ' ' }]) {
    assert.throws(
      () => assertExternalDefinition({ ...base, name: value }, '/ws/chart-plugin'),
      (err: unknown) =>
        err instanceof HelmxError &&
        err.code === 'invalid_plugin_definition' &&
        err.message.includes('name must be display copy'),
      `expected rejection for name=${JSON.stringify(value)}`,
    )
  }
})

// ---------------------------------------------------------------------------
// Real compile pipeline
// ---------------------------------------------------------------------------

test('compile pipeline: bundles declared specifiers from plugin node_modules; rejects undeclared imports; diagnoses uninstalled', async () => {
  const dir = makePluginDir({ clientDeps: ['fake-chart-lib'] })
  const normalized = await importNormalized(dir)
  const npmRoots = clientNpmRootsOf(normalized.npmDependencies)
  assert.deepEqual(npmRoots, [{ packageRoot: dir, specifiers: ['fake-chart-lib'] }])

  const cacheDir = join(workDir, 'cache')
  const compiled = await compilePluginClientModule(
    'chart-plugin',
    normalized.clientRoot!,
    'index.tsx',
    cacheDir,
    { npmRoots },
  )
  assert.ok(compiled.code.includes('fake-chart:'))
  assert.ok(compiled.exports.includes('ChartPanel'))

  // Undeclared bare dependency (roots omitted) rejects explicitly.
  await assert.rejects(
    compilePluginClientModule('chart-plugin', normalized.clientRoot!, 'index.tsx', join(workDir, 'cache2')),
    (err: unknown) =>
      err instanceof HelmxError && err.code === 'client_compile_failed' && err.message.includes('reject bare dependency'),
  )

  // Declared yet uninstalled: diagnostic points clearly to resolution/install failure rather than misreporting as undeclared.
  const noLibDir = makePluginDir({ name: 'chart-plugin-missing-lib', clientDeps: ['fake-chart-lib'], installLib: false })
  const noLibNormalized = await importNormalized(noLibDir)
  await assert.rejects(
    compilePluginClientModule(
      'chart-plugin',
      noLibNormalized.clientRoot!,
      'index.tsx',
      join(workDir, 'cache3'),
      { npmRoots: clientNpmRootsOf(noLibNormalized.npmDependencies) },
    ),
    (err: unknown) =>
      err instanceof HelmxError &&
      err.code === 'client_compile_failed' &&
      err.message.includes('cannot parse') &&
      err.message.includes('not installed'),
  )
})

test('disk cache reuses across memory isolation boundary and invalidates stale bundles when client deps change', async () => {
  const dir = makePluginDir({ clientDeps: ['fake-chart-lib'] })
  const normalized = await importNormalized(dir)
  const roots = clientNpmRootsOf(normalized.npmDependencies)
  const cacheDir = join(workDir, 'cache-disk')
  const first = await compilePluginClientModule(
    'chart-plugin',
    normalized.clientRoot!,
    'index.tsx',
    cacheDir,
    { npmRoots: roots },
  )
  assert.ok(first.code.includes('fake-chart:'))

  clearClientCompilerMemoryCache()
  const second = await compilePluginClientModule(
    'chart-plugin',
    normalized.clientRoot!,
    'index.tsx',
    cacheDir,
    { npmRoots: roots },
  )
  assert.equal(second.contentHash, first.contentHash)

  clearClientCompilerMemoryCache()
  await assert.rejects(
    compilePluginClientModule(
      'chart-plugin',
      normalized.clientRoot!,
      'index.tsx',
      cacheDir,
    ),
    (err: unknown) =>
      err instanceof HelmxError &&
      err.code === 'client_compile_failed' &&
      err.message.includes('reject bare dependency'),
    'removing clientDependencies declaration must not fall back to stale disk cache bundle',
  )
})

test('doctor uses production compiler path end-to-end: passes when ready, fails structurally on client check when missing', async () => {
  const okDir = makePluginDir({ name: 'chart-plugin-ok', clientDeps: ['fake-chart-lib'] })
  await importNormalized(okDir) // warm module cache (doctor uses isolated loader, mutually independent)
  const report = await doctorPluginDir(okDir, { buildProvider: createPluginBuildProvider(), createDoctorHost: makeStubDoctorHost })
  assert.equal(report.ok, true, JSON.stringify(report.checks, null, 2))
  assert.equal(report.pluginId, 'chart-plugin')

  const missingDir = makePluginDir({ name: 'chart-plugin-no-lib', clientDeps: ['fake-chart-lib'], installLib: false })
  const missingReport = await doctorPluginDir(missingDir, { buildProvider: createPluginBuildProvider(), createDoctorHost: makeStubDoctorHost })
  assert.equal(missingReport.ok, false)
  const clientCheck = missingReport.checks.find((c) => c.id === 'client')
  assert.ok(clientCheck?.error)
  assert.ok(clientCheck.error.message.includes('cannot parse'), clientCheck.error.message)
})

// ---------------------------------------------------------------------------
// Managed install: installing declared frontend deps
// ---------------------------------------------------------------------------

interface NpmCall {
  cmd: string
  args: string[]
  cwd: string
}

function makeTestPackageManager(dataDir: string, runner: PackageRunner): PluginPackageManager {
  const registered = new Map<string, ReturnType<typeof makePluginSummary>>()
  const host: PluginManagementHost = {
    async register(definition) {
      registered.set(definition.id, makePluginSummary({ id: definition.id, name: 'x', enabled: false }))
    },
    registerFailed() {
      throw new Error('package manager must never record failed placeholders')
    },
    async unregister(pluginId) {
      registered.delete(pluginId)
    },
    async enable() {
      throw new HelmxError('unused', 'this test does not enable', 500)
    },
    notifyPluginChanged() {},
    assertPluginUpdateIdle() {},
    async purgePluginPersistentData() {},
    list: () => [...registered.values()],
    createDoctorHost: makeStubDoctorHost,
  }
  return new PluginPackageManager({
    dataDir,
    cwd: workDir,
    store: new PluginPackageManagerStore(createJsonConfigPort(dataDir)),
    host,
    reloadInstalledPlugin: async () => makePluginSummary({ id: 'unused', name: 'x', enabled: false }),
    // Production always wires the build port (Hub composition root): backend TS transpilation for `.ts` entries.
    buildProvider: createPluginBuildProvider(),
    runner,
  })
}

test('managed install installs declared frontend deps with --no-save using package.json ranges; preserves default cmd otherwise', async (t) => {
  const calls: NpmCall[] = []
  const runner: PackageRunner = async (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts.cwd })
    return { code: 0, stdout: '', stderr: '' }
  }
  const dataDir = useTempDir(t, 'helmx-pkg-client-deps-')
  const srcDir = join(workDir, 'src-plugin')
  mkdirSync(srcDir)
  writeJson(join(srcDir, 'plugin.json'), { id: 'managed-client-dep', main: 'index.ts' })
  writeFileSync(
    join(srcDir, 'index.ts'),
    `export default { id: 'managed-client-dep', definePlugin() {} }
`,
    'utf8',
  )
  writeJson(join(srcDir, 'package.json'), {
    name: 'managed-client-dep',
    version: '1.0.0',
    dependencies: { 'runtime-lib': '^1.0.0' },
    devDependencies: { 'client-chart': '^4.2.0' },
    helmx: { clientDependencies: ['client-chart', 'client-extra/subpath'] },
  })

  const manager = makeTestPackageManager(dataDir, runner)
  const result = await manager.install(srcDir)
  assert.equal(result.record.pluginId, 'managed-client-dep')
  const installCall = calls.find((c) => c.args[0] === 'install')
  assert.ok(installCall, 'should invoke npm install')
  assert.ok(installCall.args.includes('--no-save'), 'frontend dependency install must not mutate package.json')
  assert.ok(installCall.args.includes('client-chart@^4.2.0'), 'version range prefers declaration from package.json')
  assert.ok(installCall.args.includes('client-extra'), 'subpath specifier installs by package name rather than subpath string')
})

test('without frontend dependency declaration, install keeps original command (--omit=dev, no --no-save/specifiers)', async (t) => {
  const calls: NpmCall[] = []
  const runner: PackageRunner = async (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts.cwd })
    return { code: 0, stdout: '', stderr: '' }
  }
  const dataDir = useTempDir(t, 'helmx-pkg-plain-')
  const srcDir = join(workDir, 'plain-plugin')
  mkdirSync(srcDir)
  writeJson(join(srcDir, 'plugin.json'), { id: 'plain-plugin', main: 'index.ts' })
  writeFileSync(join(srcDir, 'index.ts'), `export default { id: 'plain-plugin', definePlugin() {} }\n`, 'utf8')
  writeJson(join(srcDir, 'package.json'), { name: 'plain-plugin', dependencies: { leftmost: '^1.0.0' } })

  const manager = makeTestPackageManager(dataDir, runner)
  await manager.install(srcDir)
  const installCall = calls.find((c) => c.args[0] === 'install')
  assert.ok(installCall)
  assert.ok(installCall.args.includes('--omit=dev'))
  assert.equal(installCall.args.includes('--no-save'), false)
  assert.equal(installCall.args.some((a) => a.startsWith('leftmost')), false)

  // Non-object top-level package.json ([], null, 42) fails install with 422 plugin_package_install_failed
  // without starting npm, while invalid JSON and non-object helmx retain 500 plugin_manifest_invalid.
  for (const [label, content] of [
    ['array', '[]'],
    ['null', 'null'],
    ['number', '42'],
  ] as const) {
    const nonObjCalls: NpmCall[] = []
    const nonObjMgr = makeTestPackageManager(useTempDir(t, `helmx-pkg-nonobj-${label}-`), async (cmd, args, opts) => {
      nonObjCalls.push({ cmd, args, cwd: opts.cwd })
      return { code: 0, stdout: '', stderr: '' }
    })
    const badSrc = join(workDir, `nonobj-${label}`)
    mkdirSync(badSrc, { recursive: true })
    writeJson(join(badSrc, 'plugin.json'), { id: `nonobj-${label}`, main: 'index.ts' })
    writeFileSync(join(badSrc, 'index.ts'), `export default { id: 'nonobj-${label}', definePlugin() {} }\n`, 'utf8')
    writeFileSync(join(badSrc, 'package.json'), content, 'utf8')
    await assert.rejects(
      nonObjMgr.install(badSrc),
      (err: unknown) =>
        err instanceof HelmxError &&
        err.code === 'plugin_package_install_failed' &&
        err.status === 422 &&
        /expected JSON object/.test(err.message),
    )
    assert.equal(nonObjCalls.length, 0, `npm must not run for non-object package.json (${label})`)
    throwsCode(() => resolvePluginClientBuildPlan(badSrc), 'invalid_plugin_manifest')
  }

  const badHelmxSrc = join(workDir, 'bad-helmx-install')
  mkdirSync(badHelmxSrc, { recursive: true })
  writeJson(join(badHelmxSrc, 'plugin.json'), { id: 'bad-helmx-install', main: 'index.ts' })
  writeFileSync(join(badHelmxSrc, 'index.ts'), `export default { id: 'bad-helmx-install', definePlugin() {} }\n`, 'utf8')
  writeJson(join(badHelmxSrc, 'package.json'), { name: 'bad-helmx-install', helmx: 'not-an-object' })
  await assert.rejects(
    makeTestPackageManager(useTempDir(t, 'helmx-pkg-bad-helmx-'), runner).install(badHelmxSrc),
    (err: unknown) => err instanceof HelmxError && err.code === 'plugin_manifest_invalid' && err.status === 500,
  )
})

test('managed install with valid prebuilt dist-client skips clientDependencies (both without and with backend dependencies)', async (t) => {
  const buildPluginWithPrebuilt = async (name: string, backendDeps?: Record<string, string>): Promise<string> => {
    const srcDir = join(workDir, name)
    mkdirSync(join(srcDir, 'client'), { recursive: true })
    writeJson(join(srcDir, 'plugin.json'), {
      id: name,
      main: 'index.ts',
      clientDependencies: ['heavy-chart', 'extra-widget/subpath'],
    })
    writeJson(join(srcDir, 'package.json'), {
      name,
      version: '1.0.0',
      ...(backendDeps ? { dependencies: backendDeps } : {}),
      devDependencies: { 'heavy-chart': '^12.0.0' },
      helmx: { clientDependencies: ['heavy-chart', 'extra-widget/subpath'] },
    })
    writeFileSync(
      join(srcDir, 'index.ts'),
      `export default {
  id: '${name}',
  definePlugin(ctx) {
    ctx.ui.screen({ id: 'home', title: 'Home', client: { module: 'index.tsx', export: 'HomeScreen' } })
  },
}
`,
      'utf8',
    )
    writeFileSync(join(srcDir, 'client', 'index.tsx'), `export function HomeScreen() { return null }\n`, 'utf8')
    await buildPluginClientBundleDir({
      pluginId: name,
      clientRoot: join(srcDir, 'client'),
      outDir: join(srcDir, 'dist-client'),
    })
    return srcDir
  }

  // 1. Prebuilt + devDependencies/clientDependencies only (no backend runtime dependencies): skips npm install completely.
  {
    const calls: NpmCall[] = []
    const runner: PackageRunner = async (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts.cwd })
      return { code: 0, stdout: '', stderr: '' }
    }
    const dataDir = useTempDir(t, 'helmx-pkg-prebuilt-only-')
    const srcDir = await buildPluginWithPrebuilt('prebuilt-frontend-only')
    const manager = makeTestPackageManager(dataDir, runner)
    const result = await manager.install(srcDir)
    assert.equal(result.record.pluginId, 'prebuilt-frontend-only')
    assert.equal(calls.length, 0, 'prebuilt plugin with no backend runtime deps must not invoke npm install')
  }

  // 2. Prebuilt + backend dependencies: runs npm --omit=dev only, skipping clientDependencies (--no-save / specifiers).
  {
    const calls: NpmCall[] = []
    const runner: PackageRunner = async (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts.cwd })
      return { code: 0, stdout: '', stderr: '' }
    }
    const dataDir = useTempDir(t, 'helmx-pkg-prebuilt-backend-')
    const srcDir = await buildPluginWithPrebuilt('prebuilt-with-backend-deps', { 'backend-sdk': '^2.0.0' })
    const manager = makeTestPackageManager(dataDir, runner)
    const result = await manager.install(srcDir)
    assert.equal(result.record.pluginId, 'prebuilt-with-backend-deps')
    assert.equal(calls.length, 1, 'should invoke npm install once for backend runtime dependencies')
    assert.ok(calls[0]!.args.includes('--omit=dev'))
    assert.equal(calls[0]!.args.includes('--no-save'), false)
    assert.equal(calls[0]!.args.some((a) => a.includes('heavy-chart') || a.includes('extra-widget')), false)
  }
})

test('managed install rejects corrupt prebuilt dist-client explicitly without silently falling back to clientDependencies', async (t) => {
  const calls: NpmCall[] = []
  const runner: PackageRunner = async (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts.cwd })
    return { code: 0, stdout: '', stderr: '' }
  }
  const dataDir = useTempDir(t, 'helmx-pkg-prebuilt-corrupt-')
  const srcDir = join(workDir, 'corrupt-prebuilt-plugin')
  mkdirSync(join(srcDir, 'dist-client'), { recursive: true })
  writeJson(join(srcDir, 'plugin.json'), {
    id: 'corrupt-prebuilt-plugin',
    main: 'index.ts',
    clientDependencies: ['heavy-chart'],
  })
  writeFileSync(join(srcDir, 'index.ts'), `export default { id: 'corrupt-prebuilt-plugin', definePlugin() {} }\n`, 'utf8')
  // Intentionally leave dist-client/ without manifest.json

  const manager = makeTestPackageManager(dataDir, runner)
  await assert.rejects(
    manager.install(srcDir),
    (err: unknown) => err instanceof HelmxError && err.code === 'prebuilt_client_invalid',
  )
  assert.equal(calls.length, 0, 'corrupt prebuilt bundle must reject before invoking npm install')
})

test('external-loader allows alias/symlinked plugin parent paths (e.g. Windows 8.3 short paths) while rejecting nested symlink escapes', async (t) => {
  const realRoot = join(workDir, 'real-root')
  const aliasRoot = join(workDir, 'alias-root')
  mkdirSync(realRoot, { recursive: true })
  symlinkSync(realRoot, aliasRoot, 'junction')

  // 1. plugin.json main + clientRoot + dist-client accessed via aliasRoot
  const aliasPluginDir = join(aliasRoot, 'alias-prebuilt-plugin')
  mkdirSync(join(aliasPluginDir, 'client'), { recursive: true })
  writeJson(join(aliasPluginDir, 'plugin.json'), {
    id: 'alias-prebuilt-plugin',
    main: 'index.ts',
    clientRoot: './client',
    clientDependencies: ['heavy-chart'],
  })
  writeFileSync(
    join(aliasPluginDir, 'index.ts'),
    `export default {
  id: 'alias-prebuilt-plugin',
  definePlugin(ctx) {
    ctx.ui.screen({ id: 'home', title: 'Home', client: { module: 'index.tsx', export: 'Home' } })
  },
}
`,
    'utf8',
  )
  writeFileSync(join(aliasPluginDir, 'client', 'index.tsx'), 'export function Home() { return null }\n', 'utf8')
  await buildPluginClientBundleDir({
    pluginId: 'alias-prebuilt-plugin',
    clientRoot: join(aliasPluginDir, 'client'),
    outDir: join(aliasPluginDir, 'dist-client'),
  })

  const entry = await resolvePluginEntry(aliasPluginDir)
  assert.ok(entry)
  assert.equal(verifyDeclaredPrebuiltDir(aliasPluginDir), realpathSync(join(aliasPluginDir, 'dist-client')))
  const normalized = normalizeDefinition(await importPluginDefinition(aliasPluginDir, entry), aliasPluginDir)
  assert.equal(normalized.clientRoot, join(aliasPluginDir, 'client'))
  assert.equal(normalized.prebuiltClientDir, realpathSync(join(aliasPluginDir, 'dist-client')))

  // 2. Managed install when dataDir itself traverses a symlinked/alias parent path
  const aliasDataDir = join(aliasRoot, 'alias-data-dir')
  mkdirSync(aliasDataDir, { recursive: true })
  const calls: NpmCall[] = []
  const runner: PackageRunner = async (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts.cwd })
    return { code: 0, stdout: '', stderr: '' }
  }
  const manager = makeTestPackageManager(aliasDataDir, runner)
  const installed = await manager.install(aliasPluginDir)
  assert.equal(installed.record.pluginId, 'alias-prebuilt-plugin')
  assert.equal(calls.length, 0)

  // 3. Nested symlink escape under a non-existent clientRoot segment still rejects
  const outsideDir = useTempDir(t, 'helmx-ext-outside-')
  symlinkSync(outsideDir, join(aliasPluginDir, 'sym-out'), 'junction')
  writeJson(join(aliasPluginDir, 'plugin.json'), {
    id: 'alias-prebuilt-plugin',
    main: 'index.ts',
    clientRoot: './sym-out/missing-subdir',
  })
  assert.throws(
    () => normalizeDefinition({ id: 'alias-prebuilt-plugin', definePlugin() {} }, aliasPluginDir),
    (err: unknown) => err instanceof HelmxError && err.code === 'invalid_plugin_definition',
  )
})
