import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { test, type TestContext } from 'vitest'
import { clientNpmRootsOf } from '@helmx/protocol'
import { sameFileSystemPath, useTempDir } from '@helmx/test-kit/node'
import {
  buildPluginClientBundleDir,
  clearClientCompilerMemoryCache,
  compilePluginClientModule,
  createPluginBuildProvider,
  type PackageRunner,
} from '../src/index.js'
import {
  assertExternalDefinition,
  importPluginDefinition,
  normalizeDefinition,
  resolvePluginEntry,
  verifyDeclaredPrebuiltDir,
} from '../src/external-loader.js'
import {
  inspectPluginDirManifest,
  readManifestClientDependencies,
  readManifestMeta,
  resolvePluginClientBuildPlan,
  resolvePluginEntryFromManifest,
} from '../src/plugin-manifest.js'
import { doctorPluginDir } from '../src/plugin-doctor.js'
import { makeManagementEnv, makeRecordingRunner, makeStubDoctorHost } from './helpers/management-host-stub.js'
import {
  assertCompileFails,
  assertRejectsHelmx,
  assertThrowsHelmx,
  writeFakePkg,
  writeFiles,
  writeJson,
  writeMinimalTsPlugin,
} from './helpers/plugin-fixtures.js'

function makeChartPlugin(workDir: string, options: { name?: string; clientDeps?: string[]; installLib?: boolean } = {}): string {
  const dir = join(workDir, options.name ?? 'chart-plugin')
  writeJson(join(dir, 'plugin.json'), {
    id: 'chart-plugin',
    version: '1.0.0',
    sdk: { min: 1, max: 1 }, main: 'index.ts',
    clientRoot: './client',
    ...(options.clientDeps !== undefined ? { clientDependencies: options.clientDeps } : {}),
  })
  writeFiles(dir, {
    'index.ts': `export default { id: 'chart-plugin', version: '1.0.0', definePlugin(ctx) { ctx.ui.workbenchPanel({ id: 'chart-panel', label: 'Chart Panel', client: { module: 'index.tsx', export: 'ChartPanel' } }) } }\n`,
    'client/index.tsx': `import { makeLabel } from 'fake-chart-lib'\nexport function ChartPanel() { return makeLabel('panel') }\n`,
  })
  if (options.installLib !== false) {
    writeFakePkg(join(dir, 'node_modules'), 'fake-chart-lib', { 'index.js': "export function makeLabel(x) { return 'fake-chart:' + x }\n" }, { version: '9.9.9', main: 'index.js' })
  }
  return dir
}

async function importNormalized(dir: string) {
  const entry = await resolvePluginEntry(dir)
  assert.ok(entry)
  return normalizeDefinition(await importPluginDefinition(dir, entry), dir)
}

const makeMgr = (t: TestContext, workDir: string, runner: PackageRunner, dataDir?: string) =>
  makeManagementEnv(t, { runner, cwd: workDir, dataDir, extra: { buildProvider: createPluginBuildProvider() } }).manager

test('manifest clientDependencies merge/dedupe, invalid specifiers reject, and normalizeDefinition strips code npmDependencies', async (t) => {
  const workDir = useTempDir(t, 'helmx-client-deps-')
  const dir = makeChartPlugin(workDir, { clientDeps: ['fake-chart-lib'] })
  writeJson(join(dir, 'package.json'), { name: 'chart-plugin-pkg', helmx: { clientDependencies: ['fake-chart-lib', 'other-lib'] } })
  assert.deepEqual(readManifestClientDependencies(inspectPluginDirManifest(dir)), ['fake-chart-lib', 'other-lib'])

  for (const badSpec of ['../escape', '/abs/path', ' fake-chart-lib ', 'foo:bar']) {
    assertThrowsHelmx(() => readManifestClientDependencies(inspectPluginDirManifest(makeChartPlugin(workDir, { clientDeps: [badSpec] }))), 'plugin_manifest_invalid')
  }
  const badPkg = makeChartPlugin(workDir)
  writeJson(join(badPkg, 'package.json'), { name: 'x', helmx: { clientDependencies: [42] } })
  assertThrowsHelmx(() => readManifestClientDependencies(inspectPluginDirManifest(badPkg)), 'plugin_manifest_invalid')

  const normDir = makeChartPlugin(workDir, { name: 'norm-plugin', clientDeps: ['fake-chart-lib'] })
  const entry = (await resolvePluginEntry(normDir))!
  const raw = await importPluginDefinition(normDir, entry)
  const normalized = normalizeDefinition({ ...raw, npmDependencies: { react: '/usr/share/evil' } }, normDir)
  assert.deepEqual(normalized.npmDependencies, { 'fake-chart-lib': normDir })
  assert.equal(normalized.clientRoot, join(normDir, 'client'))
  assertThrowsHelmx(() => normalizeDefinition({ ...raw, dependencies: 'not-an-array' as unknown as string[] }, normDir), 'invalid_plugin_definition')
})

test('inspectPluginDirManifest & resolvePluginEntryFromManifest: symlinks, js->ts preference, stage diagnostics, and CLI build-plan', async (t) => {
  const workDir = useTempDir(t, 'helmx-client-deps-')

  // 1. Escaping symlinks and directory manifest rejected across loader, CLI, and readManifestMeta.
  const outsideDir = join(workDir, 'outside-manifest')
  writeJson(join(outsideDir, 'plugin.json'), { sdk: { min: 1, max: 1 }, id: 'escaped', main: 'index.ts' })
  writeJson(join(outsideDir, 'package.json'), { name: 'escaped-pkg', helmx: { sdk: { min: 1, max: 1 }, main: 'index.ts' } })
  for (const [sub, file, metaFile] of [['sym-manifest-pl', 'plugin.json', undefined], ['sym-pkg-pl', 'package.json', 'package.json']] as const) {
    const d = join(workDir, sub)
    mkdirSync(d, { recursive: true })
    symlinkSync(join(outsideDir, file), join(d, file))
    assertThrowsHelmx(() => inspectPluginDirManifest(d), 'plugin_manifest_invalid')
    assertThrowsHelmx(() => resolvePluginClientBuildPlan(d), 'invalid_plugin_manifest')
    assert.deepEqual(readManifestMeta(d, metaFile), {})
  }
  const dirManifestPl = join(workDir, 'dir-manifest-pl')
  mkdirSync(join(dirManifestPl, 'plugin.json'), { recursive: true })
  assertThrowsHelmx(() => inspectPluginDirManifest(dirManifestPl), 'plugin_manifest_invalid')
  assertThrowsHelmx(() => resolvePluginClientBuildPlan(dirManifestPl), 'invalid_plugin_manifest')

  // 2. helmx.main prefers matching .ts/.mts over .js/.mjs and falls back when absent.
  const tsPrefDir = join(workDir, 'helmx-ts-pref')
  writeJson(join(tsPrefDir, 'package.json'), { name: 'helmx-ts-pref', helmx: { sdk: { min: 1, max: 1 }, main: 'entry.mjs', clientRoot: './ui' } })
  writeFiles(tsPrefDir, { 'entry.mts': 'export default { id: "helmx-ts-pref", definePlugin() {} }\n', 'entry.mjs': 'export default { id: "helmx-ts-pref", definePlugin() {} }\n' })
  assert.ok(sameFileSystemPath((await resolvePluginEntry(tsPrefDir))!, join(tsPrefDir, 'entry.mts')))

  const jsFallbackDir = join(workDir, 'helmx-js-fallback')
  writeJson(join(jsFallbackDir, 'package.json'), { name: 'helmx-js-fallback', helmx: { sdk: { min: 1, max: 1 }, main: 'entry.js' } })
  writeFiles(jsFallbackDir, { 'entry.js': 'export default { id: "helmx-js-fallback", definePlugin() {} }\n' })
  assert.ok(sameFileSystemPath((await resolvePluginEntry(jsFallbackDir))!, join(jsFallbackDir, 'entry.js')))

  // 3a-3e. Stage-scoped entry diagnostics.
  const noMainDir = join(workDir, 'plugin-json-no-main')
  writeJson(join(noMainDir, 'plugin.json'), { sdk: { min: 1, max: 1 }, id: 'plugin-json-no-main', clientRoot: 123 })
  writeJson(join(noMainDir, 'package.json'), { name: 'plugin-json-no-main', helmx: { main: 'entry.js' } })
  writeFileSync(join(noMainDir, 'entry.js'), 'export default {}\n')
  await assertRejectsHelmx(() => resolvePluginEntry(noMainDir), 'plugin_manifest_invalid', 400, /plugin\.json main must be a non-empty string/)

  const validMainBadPkg = join(workDir, 'valid-main-bad-pkg')
  writeJson(join(validMainBadPkg, 'plugin.json'), { sdk: { min: 1, max: 1 }, id: 'valid-main-bad-pkg', main: 'index.mjs' })
  writeFiles(validMainBadPkg, { 'index.mjs': 'export default { id: "valid-main-bad-pkg", definePlugin() {} }\n', 'package.json': '{corrupt' })
  await assertRejectsHelmx(() => resolvePluginEntry(validMainBadPkg), 'plugin_manifest_invalid', 500, /package\.json is not valid JSON/)

  const emptyHelmxMainDir = join(workDir, 'empty-helmx-main')
  writeJson(join(emptyHelmxMainDir, 'package.json'), { name: 'empty-helmx-main', helmx: { sdk: { min: 1, max: 1 }, main: '' } })
  await assertRejectsHelmx(() => resolvePluginEntry(emptyHelmxMainDir), 'plugin_manifest_invalid', 500, /package\.json helmx\.main must be a non-empty string/)
  assertThrowsHelmx(
    () => resolvePluginEntryFromManifest(inspectPluginDirManifest(emptyHelmxMainDir, { manifestErrorStatus: 400, dirDetailKey: 'pluginDir' }), { pluginJsonMainMode: 'standalone' }),
    'plugin_manifest_invalid', 400, /package\.json helmx\.main must be a non-empty string/,
  )

  const badHelmxRootDir = join(workDir, 'bad-helmx-client-root')
  writeFiles(badHelmxRootDir, { 'dist/index.js': 'export default { id: "readonly-review", definePlugin() {} }\n' })
  writeJson(join(badHelmxRootDir, 'package.json'), { name: 'readonly-review', helmx: { sdk: { min: 1, max: 1 }, main: 'dist/index.js', clientRoot: 2 } })
  const rootPat = /package\.json helmx\.clientRoot must be a non-empty string/
  await assertRejectsHelmx(() => resolvePluginEntry(badHelmxRootDir), 'plugin_manifest_invalid', 500, rootPat)
  assertThrowsHelmx(() => normalizeDefinition({ id: 'readonly-review', clientRoot: '.', definePlugin() {} }, badHelmxRootDir), 'plugin_manifest_invalid', 500, rootPat)
  assertThrowsHelmx(() => verifyDeclaredPrebuiltDir(badHelmxRootDir), 'plugin_manifest_invalid', 500, rootPat)

  const emptyMainDir = join(workDir, 'plugin-json-empty-main')
  writeJson(join(emptyMainDir, 'plugin.json'), { sdk: { min: 1, max: 1 }, id: 'plugin-json-empty-main', main: '' })
  const inspectedEmpty = inspectPluginDirManifest(emptyMainDir)
  assertThrowsHelmx(() => resolvePluginEntryFromManifest(inspectedEmpty), 'plugin_manifest_invalid', 400, /plugin\.json main must be a non-empty string/)
  assertThrowsHelmx(() => resolvePluginEntryFromManifest(inspectedEmpty, { pluginJsonMainMode: 'standalone' }), 'plugin_manifest_invalid', 400, /plugin\.json\.main must be a non-empty string/)

  // 4. CLI build-plan policy.
  const badCliDir = join(workDir, 'bad-cli-manifest')
  writeJson(join(badCliDir, 'plugin.json'), { sdk: { min: 1, max: 1 }, id: 'bad-cli-manifest', clientDependencies: ['   '] })
  assertThrowsHelmx(() => resolvePluginClientBuildPlan(badCliDir), 'invalid_plugin_manifest')

  const relPlanDir = join(workDir, 'rel-plan-pl')
  mkdirSync(join(relPlanDir, 'client'), { recursive: true })
  writeJson(join(relPlanDir, 'plugin.json'), { sdk: { min: 1, max: 1 }, id: 'rel-plan-pl', clientRoot: '', clientDist: 2, clientDependencies: [' fake-chart-lib ', 'fake-chart-lib'] })
  writeJson(join(relPlanDir, 'package.json'), { name: 'rel-plan-pl', helmx: { clientDependencies: ['  other-lib  '] } })
  const explicitOut = join(workDir, 'override-out')
  const relPlan = resolvePluginClientBuildPlan(relative(process.cwd(), relPlanDir), { outDir: explicitOut })
  assert.equal(relPlan.pluginId, 'rel-plan-pl')
  assert.equal(relPlan.clientRoot, join(relPlanDir, 'client'))
  assert.equal(relPlan.outDir, explicitOut)
  assert.deepEqual(relPlan.npmRoots, [{ specifiers: ['fake-chart-lib', 'other-lib'], packageRoot: relPlanDir }])
})

test('inter-plugin dependencies merge & deduplicate; assertExternalDefinition enforces LocalizedText display-copy name', async (t) => {
  const workDir = useTempDir(t, 'helmx-client-deps-')
  const dir = makeChartPlugin(workDir)
  writeJson(join(dir, 'package.json'), { name: 'chart-plugin-pkg', dependencies: { 'some-runtime-lib': '^1.0.0' }, helmx: { dependencies: ['builtin:mentions', 'another-plugin'] } })
  assert.deepEqual((await importNormalized(dir)).dependencies, ['builtin:mentions', 'another-plugin'])

  writeJson(join(dir, 'plugin.json'), { sdk: { min: 1, max: 1 }, id: 'chart-plugin', main: 'index.ts', clientRoot: './client', dependencies: ['dep-a', 'dep-b'] })
  const raw2 = await importPluginDefinition(dir, (await resolvePluginEntry(dir))!)
  assert.deepEqual(normalizeDefinition({ ...raw2, dependencies: ['dep-a', 'code-dep'] }, dir).dependencies, ['dep-a', 'code-dep', 'dep-b', 'builtin:mentions', 'another-plugin'])

  writeJson(join(dir, 'plugin.json'), { sdk: { min: 1, max: 1 }, id: 'chart-plugin', main: 'index.ts', dependencies: ['dep@^1.0.0'] })
  await assertRejectsHelmx(() => importNormalized(dir), 'plugin_manifest_invalid')

  const base = { id: 'chart-plugin', definePlugin: () => {} }
  assert.equal('name' in assertExternalDefinition(base, '/ws/chart-plugin'), false)
  assert.deepEqual(assertExternalDefinition({ ...base, name: 'Chart' }, '/ws/chart-plugin').name, 'Chart')
  assert.deepEqual(assertExternalDefinition({ ...base, name: { en: 'Chart', 'zh-CN': '图表' } }, '/ws/chart-plugin').name, { en: 'Chart', 'zh-CN': '图表' })
  for (const value of ['', '   ', 42, true, null, [], {}, { fr: 'x' }, { 'zh-cn': 'x' }, { en: 1 }, { en: '' }, { en: 'Hi', 'zh-CN': ' ' }]) {
    assertThrowsHelmx(() => assertExternalDefinition({ ...base, name: value }, '/ws/chart-plugin'), 'invalid_plugin_definition', undefined, /name must be display copy/, `name=${JSON.stringify(value)}`)
  }
})

test('compile pipeline, disk cache invalidation, and doctor end-to-end resolution', async (t) => {
  const workDir = useTempDir(t, 'helmx-client-deps-')
  const dir = makeChartPlugin(workDir, { clientDeps: ['fake-chart-lib'] })
  const normalized = await importNormalized(dir)
  const npmRoots = clientNpmRootsOf(normalized.npmDependencies)
  assert.deepEqual(npmRoots, [{ packageRoot: dir, specifiers: ['fake-chart-lib'] }])

  const cacheDir = join(workDir, 'cache')
  const first = await compilePluginClientModule('chart-plugin', normalized.clientRoot!, 'index.tsx', cacheDir, { npmRoots })
  assert.ok(first.code.includes('fake-chart:') && first.exports.includes('ChartPanel'))

  await assertCompileFails('chart-plugin', normalized.clientRoot!, 'index.tsx', join(workDir, 'cache2'), /reject bare dependency/)

  const noLibNormalized = await importNormalized(makeChartPlugin(workDir, { name: 'chart-plugin-missing-lib', clientDeps: ['fake-chart-lib'], installLib: false }))
  await assertCompileFails('chart-plugin', noLibNormalized.clientRoot!, 'index.tsx', join(workDir, 'cache3'), /cannot parse[\s\S]*not installed/, clientNpmRootsOf(noLibNormalized.npmDependencies))

  clearClientCompilerMemoryCache()
  const second = await compilePluginClientModule('chart-plugin', normalized.clientRoot!, 'index.tsx', cacheDir, { npmRoots })
  assert.equal(second.contentHash, first.contentHash)

  clearClientCompilerMemoryCache()
  await assertCompileFails('chart-plugin', normalized.clientRoot!, 'index.tsx', cacheDir, /reject bare dependency/)

  const okDir = makeChartPlugin(workDir, { name: 'chart-plugin-ok', clientDeps: ['fake-chart-lib'] })
  await importNormalized(okDir)
  const okReport = await doctorPluginDir(okDir, { buildProvider: createPluginBuildProvider(), createDoctorHost: makeStubDoctorHost })
  assert.equal(okReport.ok, true, JSON.stringify(okReport.checks))
  assert.equal(okReport.pluginId, 'chart-plugin')

  const missingReport = await doctorPluginDir(makeChartPlugin(workDir, { name: 'chart-plugin-no-lib', clientDeps: ['fake-chart-lib'], installLib: false }), { buildProvider: createPluginBuildProvider(), createDoctorHost: makeStubDoctorHost })
  assert.equal(missingReport.ok, false)
  assert.ok(missingReport.checks.find((c) => c.id === 'client')?.error?.message.includes('cannot parse'))
})

test('managed install: frontend deps --no-save, plain --omit=dev, non-object package.json/helmx, prebuilt skip/corrupt, and alias paths', async (t) => {
  const workDir = useTempDir(t, 'helmx-client-deps-')

  // 1. Declared frontend deps use --no-save with package.json ranges & package name for subpaths.
  const rec1 = makeRecordingRunner()
  const src1 = writeMinimalTsPlugin(workDir, 'managed-client-dep')
  writeJson(join(src1, 'package.json'), { name: 'managed-client-dep', version: '1.0.0', dependencies: { 'runtime-lib': '^1.0.0' }, devDependencies: { 'client-chart': '^4.2.0' }, helmx: { clientDependencies: ['client-chart', 'client-extra/subpath'] } })
  assert.equal((await makeMgr(t, workDir, rec1.runner).install(src1)).record.pluginId, 'managed-client-dep')
  const call1 = rec1.calls.find((c) => c.args[0] === 'install')
  assert.ok(call1 && call1.args.includes('--no-save') && call1.args.includes('client-chart@^4.2.0') && call1.args.includes('client-extra'))

  // 2. Plain plugin keeps --omit=dev without --no-save or specifiers.
  const rec2 = makeRecordingRunner()
  const src2 = writeMinimalTsPlugin(workDir, 'plain-plugin')
  writeJson(join(src2, 'package.json'), { name: 'plain-plugin', dependencies: { leftmost: '^1.0.0' } })
  await makeMgr(t, workDir, rec2.runner).install(src2)
  const call2 = rec2.calls.find((c) => c.args[0] === 'install')
  assert.ok(call2 && call2.args.includes('--omit=dev') && !call2.args.includes('--no-save') && !call2.args.some((a) => a.startsWith('leftmost')))

  // 3. Non-object package.json and bad helmx reject before npm.
  for (const [label, content] of [['array', '[]'], ['null', 'null'], ['number', '42']] as const) {
    const rec = makeRecordingRunner()
    const badSrc = writeMinimalTsPlugin(workDir, `nonobj-${label}`, { 'package.json': content })
    await assertRejectsHelmx(() => makeMgr(t, workDir, rec.runner).install(badSrc), 'plugin_package_install_failed', 422, /expected JSON object/)
    assert.equal(rec.calls.length, 0)
    assertThrowsHelmx(() => resolvePluginClientBuildPlan(badSrc), 'invalid_plugin_manifest')
  }
  const badHelmxSrc = writeMinimalTsPlugin(workDir, 'bad-helmx-install')
  writeJson(join(badHelmxSrc, 'package.json'), { name: 'bad-helmx-install', helmx: 'not-an-object' })
  await assertRejectsHelmx(() => makeMgr(t, workDir, rec2.runner).install(badHelmxSrc), 'plugin_manifest_invalid', 500)

  // 4. Valid prebuilt dist-client skips clientDependencies (both without & with backend deps); corrupt rejects before npm.
  const buildPrebuilt = async (name: string, parent = workDir, backendDeps?: Record<string, string>) => {
    const dir = join(parent, name)
    writeJson(join(dir, 'plugin.json'), { sdk: { min: 1, max: 1 }, id: name, main: 'index.ts', clientRoot: './client', clientDependencies: ['heavy-chart', 'extra-widget/subpath'] })
    writeJson(join(dir, 'package.json'), { name, version: '1.0.0', ...(backendDeps ? { dependencies: backendDeps } : {}), devDependencies: { 'heavy-chart': '^12.0.0' }, helmx: { clientDependencies: ['heavy-chart', 'extra-widget/subpath'] } })
    writeFiles(dir, {
      'index.ts': `export default { id: '${name}', definePlugin(ctx) { ctx.ui.screen({ id: 'home', title: 'Home', client: { module: 'index.tsx', export: 'HomeScreen' } }) } }\n`,
      'client/index.tsx': 'export function HomeScreen() { return null }\n',
    })
    await buildPluginClientBundleDir({ pluginId: name, clientRoot: join(dir, 'client'), outDir: join(dir, 'dist-client') })
    return dir
  }

  const onlyRec = makeRecordingRunner()
  assert.equal((await makeMgr(t, workDir, onlyRec.runner).install(await buildPrebuilt('prebuilt-frontend-only'))).record.pluginId, 'prebuilt-frontend-only')
  assert.equal(onlyRec.calls.length, 0)

  const beRec = makeRecordingRunner()
  assert.equal((await makeMgr(t, workDir, beRec.runner).install(await buildPrebuilt('prebuilt-with-backend-deps', workDir, { 'backend-sdk': '^2.0.0' }))).record.pluginId, 'prebuilt-with-backend-deps')
  assert.equal(beRec.calls.length, 1)
  assert.ok(beRec.calls[0]!.args.includes('--omit=dev') && !beRec.calls[0]!.args.includes('--no-save'))
  assert.equal(beRec.calls[0]!.args.some((a) => a.includes('heavy-chart') || a.includes('extra-widget')), false)

  const corruptRec = makeRecordingRunner()
  const corruptSrc = writeMinimalTsPlugin(workDir, 'corrupt-prebuilt-plugin')
  mkdirSync(join(corruptSrc, 'dist-client'), { recursive: true })
  writeJson(join(corruptSrc, 'plugin.json'), { sdk: { min: 1, max: 1 }, id: 'corrupt-prebuilt-plugin', main: 'index.ts', clientDependencies: ['heavy-chart'] })
  await assertRejectsHelmx(() => makeMgr(t, workDir, corruptRec.runner).install(corruptSrc), 'prebuilt_client_invalid')
  assert.equal(corruptRec.calls.length, 0)

  // 5. Alias/symlinked parent paths allowed; nested symlink escape rejected.
  const realRoot = join(workDir, 'real-root')
  const aliasRoot = join(workDir, 'alias-root')
  mkdirSync(realRoot, { recursive: true })
  symlinkSync(realRoot, aliasRoot, 'junction')
  const aliasPluginDir = await buildPrebuilt('alias-prebuilt-plugin', aliasRoot)
  const aliasEntry = (await resolvePluginEntry(aliasPluginDir))!
  assert.ok(sameFileSystemPath(verifyDeclaredPrebuiltDir(aliasPluginDir)!, join(aliasPluginDir, 'dist-client')))
  const aliasNorm = normalizeDefinition(await importPluginDefinition(aliasPluginDir, aliasEntry), aliasPluginDir)
  assert.equal(aliasNorm.clientRoot, join(aliasPluginDir, 'client'))
  assert.ok(sameFileSystemPath(aliasNorm.prebuiltClientDir!, join(aliasPluginDir, 'dist-client')))

  const aliasDataDir = join(aliasRoot, 'alias-data-dir')
  mkdirSync(aliasDataDir, { recursive: true })
  const aliasRec = makeRecordingRunner()
  assert.equal((await makeMgr(t, workDir, aliasRec.runner, aliasDataDir).install(aliasPluginDir)).record.pluginId, 'alias-prebuilt-plugin')
  assert.equal(aliasRec.calls.length, 0)

  symlinkSync(useTempDir(t, 'helmx-ext-outside-'), join(aliasPluginDir, 'sym-out'), 'junction')
  writeJson(join(aliasPluginDir, 'plugin.json'), { sdk: { min: 1, max: 1 }, id: 'alias-prebuilt-plugin', main: 'index.ts', clientRoot: './sym-out/missing-subdir' })
  assertThrowsHelmx(() => normalizeDefinition({ id: 'alias-prebuilt-plugin', definePlugin() {} }, aliasPluginDir), 'invalid_plugin_definition')
})
