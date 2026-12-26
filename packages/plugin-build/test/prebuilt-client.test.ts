import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join, parse } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { test } from 'vitest'
import {
  PLUGIN_CLIENT_CSS_EXPORT,
  PREBUILT_CLIENT_MANIFEST_FILE,
  PREBUILT_CLIENT_MANIFEST_VERSION,
  assertPrebuiltClientManifest,
  prebuiltChunkFileName,
} from '@helmx/protocol'
import { assertRejectsCode, useTempDir } from '@helmx/test-kit/node'
import {
  assertContainedInPluginDir,
  assertOutDirDoesNotEncloseRoot,
  buildPluginClientBundleDir,
  installNodeChunkBridge,
  resolveOutDirReal,
} from '../src/index.js'
import { DEPS_LIST_VERSION } from '../src/client-cache.js'
import { writePrebuiltModuleArtifacts } from '../src/client-artifacts.js'
import { assertRejectsHelmx, assertThrowsHelmx, evalBundle, readJson, writeFakePkg, writeFiles } from './helpers/plugin-fixtures.js'

async function withChunkBridge(dirs: string[], fn: () => Promise<void>, resetShare = false): Promise<void> {
  const g = globalThis as Record<string, unknown>
  const prev = { bridge: g.__helmx_import_chunk, lookup: g.__helmx_node_chunk_lookup, share: g.__helmx_chunk_share }
  try {
    if (resetShare) g.__helmx_chunk_share = {}
    installNodeChunkBridge(dirs)
    await fn()
  } finally {
    if (resetShare) g.__helmx_chunk_share = prev.share
    g.__helmx_import_chunk = prev.bridge
    g.__helmx_node_chunk_lookup = prev.lookup
  }
}

test('buildPluginClientBundleDir: auto-scan, manifest/gzip/CSS/shims/modes, explicit modules + npmRoots + Node bridge, and error guards', async (t) => {
  const workDir = useTempDir(t, 'helmx-prebuilt-client-')
  const clientRoot = join(workDir, 'src-client')
  const outDir = join(workDir, 'dist-client')
  writeFiles(clientRoot, {
    'css.d.ts': 'declare module "*.css" {}\n',
    'styles.css': '.prebuilt-card { color: red }\n',
    'index.tsx': "import { useState } from 'react'\nimport { Button } from '@helmx/ui'\nimport { usePluginContext } from '@helmx/plugin-client'\nimport './styles.css'\nexport function MainPanel() { void Button; void usePluginContext; return useState('ok')[0] }\n",
    'panels/Extra.tsx': 'export function ExtraPanel() { return "extra" }\n',
  })

  const result = await buildPluginClientBundleDir({ pluginId: 'test:prebuilt-scan', clientRoot, outDir })
  assert.equal(result.manifest.version, PREBUILT_CLIENT_MANIFEST_VERSION)
  assert.deepEqual(Object.keys(result.manifest.modules).sort(), ['index.tsx', 'panels/Extra.tsx'])
  const parsed = assertPrebuiltClientManifest(readJson(join(outDir, PREBUILT_CLIENT_MANIFEST_FILE)), outDir)
  const indexEntry = parsed.modules['index.tsx']!
  assert.ok(indexEntry.exports.includes('MainPanel') && indexEntry.exports.includes(PLUGIN_CLIENT_CSS_EXPORT))
  const jsText = readFileSync(join(outDir, indexEntry.entryFile), 'utf8')
  assert.equal(gunzipSync(readFileSync(join(outDir, `${indexEntry.entryFile}.gz`))).toString('utf8'), jsText)
  for (const pat of [/__helmx_shared_react/, /__helmx_shared_ui/, /__helmx_shared_plugin_client/, /@layer plugin-ui/, /prebuilt-card/]) assert.match(jsText, pat)
  assert.ok(jsText.includes('data-plugin-id=\\"test:prebuilt-scan\\"'))
  if (process.platform !== 'win32') {
    for (const rel of [indexEntry.entryFile, `${indexEntry.entryFile}.gz`, PREBUILT_CLIENT_MANIFEST_FILE]) {
      assert.equal(statSync(join(outDir, rel)).mode & 0o777, 0o644)
    }
  }
  const second = await buildPluginClientBundleDir({ pluginId: 'test:prebuilt-scan', clientRoot, outDir, modules: ['index.tsx'] })
  assert.deepEqual(Object.keys(second.manifest.modules), ['index.tsx'])

  // Failure after one entry was already staged must preserve the last good publication.
  const snapshot = () => readdirSync(outDir).sort().map(name => [name, readFileSync(join(outDir, name))])
  const published = snapshot()
  writeFiles(clientRoot, { 'broken.tsx': 'export const Broken = (((\n' })
  await assertRejectsCode(() => buildPluginClientBundleDir({
    pluginId: 'test:prebuilt-scan', clientRoot, outDir, modules: ['index.tsx', 'broken.tsx'],
  }), 'client_compile_failed')
  assert.deepEqual(snapshot(), published)
  assert.deepEqual(readdirSync(workDir).sort(), ['dist-client', 'src-client'])

  // Explicit modules + controlled npmRoots + async chunks + Node bridge
  const pluginDir = join(workDir, 'chart-plugin')
  const chartOut = join(pluginDir, 'dist-client')
  writeFakePkg(join(pluginDir, 'node_modules'), 'tiny-chart', { 'index.js': 'export function drawChart(l) { return "chart:" + l }\n' }, { main: 'index.js' })
  writeFiles(join(pluginDir, 'client'), {
    'ignored.ts': 'export const ignored = true\n',
    'index.tsx': 'export async function renderAsync() { return (await import("tiny-chart")).drawChart("prebuilt") }\n',
  })
  const chunkRes = await buildPluginClientBundleDir({ pluginId: 'test:prebuilt-chunks', clientRoot: join(pluginDir, 'client'), outDir: chartOut, modules: ['index.tsx'], npmRoots: [{ packageRoot: pluginDir, specifiers: ['tiny-chart'] }] })
  assert.deepEqual(Object.keys(chunkRes.manifest.modules), ['index.tsx'])
  const entry = chunkRes.manifest.modules['index.tsx']!
  assert.ok(Array.isArray(entry.chunks) && entry.chunks.length > 0)
  for (const chunkName of entry.chunks!) {
    const rel = prebuiltChunkFileName(entry.entryFile, chunkName)
    assert.equal(gunzipSync(readFileSync(join(chartOut, `${rel}.gz`))).toString('utf8'), readFileSync(join(chartOut, rel), 'utf8'))
  }
  await withChunkBridge([chartOut], async () => {
    const mod = (await evalBundle(readFileSync(join(chartOut, entry.entryFile), 'utf8'))) as { renderAsync: () => Promise<string> }
    assert.equal(await mod.renderAsync(), 'chart:prebuilt')
  })
})

test.for([
  ['empty', 'invalid_client_module'],
  ['missing', 'client_root_invalid'],
  ['syntax', 'client_compile_failed'],
] as const)('build error %s leaves no partial outDir', async ([mode, code], t) => {
  const workDir = useTempDir(t, 'helmx-prebuilt-client-')
  const clientRoot = join(workDir, mode)
  const outDir = join(workDir, 'bad-out')
  if (mode !== 'missing') writeFiles(clientRoot, { 'index.tsx': 'export const Broken = (((\n' })
  const modules = mode === 'empty' ? [] : undefined
  await assertRejectsCode(() => buildPluginClientBundleDir({ pluginId: `test:${mode}`, clientRoot, outDir, modules }), code)
  assert.equal(existsSync(outDir), false)
})

test('node-chunk-bridge retry & missing-share rejection, literal safety, code-unit sort, and emitGzip=false', async (t) => {
  const workDir = useTempDir(t, 'helmx-prebuilt-client-')
  const sortRoot = join(workDir, 'sort-client')
  writeFiles(sortRoot, { 'a.tsx': 'export const a = 1\n', 'Z.tsx': 'export const z = 2\n' })
  assert.deepEqual(Object.keys((await buildPluginClientBundleDir({ pluginId: 'test:sort', clientRoot: sortRoot, outDir: join(workDir, 'sort-out') })).manifest.modules), ['Z.tsx', 'a.tsx'])

  const bridgeRoot = join(workDir, 'bridge-retry')
  const bridgeOut = join(workDir, 'bridge-out')
  const emptyDir = join(workDir, 'bridge-empty')
  mkdirSync(emptyDir, { recursive: true })
  writeFiles(bridgeRoot, {
    'lazy.ts': 'export const val = "recovered"\n',
    'index.tsx': 'export const literalMarker = "import(\\"__HELMX_DYN_IMPORT__:lazy.js\\")"\nexport const run = async () => (await import("./lazy.ts")).val\n',
  })
  const built = await buildPluginClientBundleDir({ pluginId: 'test:bridge-retry', clientRoot: bridgeRoot, outDir: bridgeOut })
  const entry = built.manifest.modules['index.tsx']!
  await withChunkBridge([emptyDir], async () => {
    const mod = (await evalBundle(readFileSync(join(bridgeOut, entry.entryFile), 'utf8'))) as { literalMarker: string; run: () => Promise<string> }
    assert.equal(mod.literalMarker, 'import("__HELMX_DYN_IMPORT__:lazy.js")')
    await assertRejectsCode(() => mod.run(), 'client_chunk_not_found')
    for (const f of readdirSync(bridgeOut)) writeFileSync(join(emptyDir, f), readFileSync(join(bridgeOut, f)))
    assert.equal(await mod.run(), 'recovered')
  })

  const shareRoot = join(workDir, 'missing-share')
  const shareOut = join(workDir, 'missing-share-out')
  writeFiles(shareRoot, {
    'shared.ts': 'export const token = "shared-secret"\n',
    'lazy.ts': 'import { token } from "./shared"\nexport const readToken = () => token\n',
    'index.tsx': 'import { token } from "./shared"\nexport const main = token\nexport const load = async () => (await import("./lazy")).readToken()\n',
  })
  const shareEntry = (await buildPluginClientBundleDir({ pluginId: 'test:missing-share', clientRoot: shareRoot, outDir: shareOut })).manifest.modules['index.tsx']!
  await withChunkBridge([shareOut], async () => {
    const lazyChunk = shareEntry.chunks!.find((c) => c.includes('lazy'))!
    await assert.rejects(evalBundle(readFileSync(join(shareOut, prebuiltChunkFileName(shareEntry.entryFile, lazyChunk)), 'utf8')), /Missing shared plugin chunk namespace/)
  }, true)

  // emitGzip: false swaps away .gz siblings
  const plainClient = join(workDir, 'plain-client')
  const plainOut = join(workDir, 'plain-dist')
  writeFiles(plainClient, {
    'lazy.ts': 'export const lazyVal = "plaintext-chunk"\n',
    'styles.css': '.plain-card { color: green }\n',
    'index.tsx': "import './styles.css'\nexport const loadLazy = async () => (await import('./lazy.ts')).lazyVal\nexport function PlainPanel() { return 'plain' }\n",
  })
  const withGzip = await buildPluginClientBundleDir({ pluginId: 'test:plain-client', clientRoot: plainClient, outDir: plainOut })
  assert.ok(readdirSync(plainOut).some((f) => f.endsWith('.gz')))
  const withoutGzip = await buildPluginClientBundleDir({ pluginId: 'test:plain-client', clientRoot: plainClient, outDir: plainOut, emitGzip: false })
  const plainFiles = readdirSync(plainOut).sort()
  assert.equal(plainFiles.some((f) => f.endsWith('.gz')), false)
  assert.ok(plainFiles.includes(PREBUILT_CLIENT_MANIFEST_FILE))
  const plainEntry = withoutGzip.manifest.modules['index.tsx']!
  assert.ok(plainFiles.includes(plainEntry.entryFile) && plainEntry.chunks!.length > 0)
  for (const chunk of plainEntry.chunks!) {
    const rel = prebuiltChunkFileName(plainEntry.entryFile, chunk)
    assert.ok(plainFiles.includes(rel) && !existsSync(join(plainOut, `${rel}.gz`)))
  }
  assert.ok(withoutGzip.totalBytes < withGzip.totalBytes)
  assert.equal(withoutGzip.totalBytes, plainFiles.reduce((sum, f) => sum + statSync(join(plainOut, f)).size, 0))
})

test('buildPluginClientBundleDir: path-safety guards (enclosing/symlink/dangling/non-prebuilt) and valid nested outDir layouts', async (t) => {
  const workDir = useTempDir(t, 'helmx-prebuilt-client-')
  const pluginDir = join(workDir, 'overlap-plugin')
  const clientRoot = join(pluginDir, 'client')
  const panelsDir = join(clientRoot, 'panels')
  const libDir = join(pluginDir, 'lib')
  const assetsNestedDir = join(pluginDir, 'assets', 'nested')
  mkdirSync(assetsNestedDir, { recursive: true })
  writeFiles(pluginDir, {
    'client/index.tsx': 'export const KeepMe = () => "intact"\n',
    'client/panels/Card.tsx': 'export const Card = () => "card"\n',
    'lib/helper.mjs': 'export const helper = () => "keep"\n',
  })

  const emptyTarget = join(workDir, 'empty-target')
  mkdirSync(emptyTarget, { recursive: true })
  const aliasToClient = join(workDir, 'alias-to-client')
  const aliasToEmpty = join(workDir, 'alias-to-empty')
  const aliasToWorkDir = join(workDir, 'alias-to-workdir')
  symlinkSync(clientRoot, aliasToClient, 'junction')
  symlinkSync(emptyTarget, aliasToEmpty, 'junction')
  symlinkSync(workDir, aliasToWorkDir, 'junction')

  for (const badOut of [
    clientRoot, pluginDir, parse(pluginDir).root, aliasToClient, aliasToEmpty,
    join(aliasToWorkDir, 'overlap-plugin', 'client'), join(aliasToWorkDir, 'overlap-plugin'),
    panelsDir, libDir, join(pluginDir, 'assets'),
  ]) {
    await assertRejectsHelmx(() => buildPluginClientBundleDir({ pluginId: 'test:overlap', clientRoot, outDir: badOut }), 'invalid_plugin_definition', undefined, undefined, badOut)
    assert.equal(readFileSync(join(clientRoot, 'index.tsx'), 'utf8'), 'export const KeepMe = () => "intact"\n')
    assert.equal(readFileSync(join(panelsDir, 'Card.tsx'), 'utf8'), 'export const Card = () => "card"\n')
    assert.equal(readFileSync(join(libDir, 'helper.mjs'), 'utf8'), 'export const helper = () => "keep"\n')
    assert.equal(existsSync(assetsNestedDir), true)
  }

  await assertRejectsHelmx(() => buildPluginClientBundleDir({ pluginId: 'test:overlap-explicit', clientRoot, outDir: panelsDir, modules: ['index.tsx'] }), 'invalid_plugin_definition')
  assert.equal(readFileSync(join(panelsDir, 'Card.tsx'), 'utf8'), 'export const Card = () => "card"\n')

  const dangling = join(workDir, 'dangling-out')
  symlinkSync(join(workDir, 'nonexistent-target'), dangling, 'junction')
  await assertRejectsHelmx(() => buildPluginClientBundleDir({ pluginId: 'test:dangling', clientRoot, outDir: join(dangling, 'dist') }), 'invalid_plugin_definition')

  // Golden layout: clientRoot === pluginDir, outDir === dist-client/
  const rootPluginDir = join(workDir, 'root-client-plugin')
  writeFiles(rootPluginDir, { 'client.tsx': 'export function Panel() { return "root" }\n' })
  const rootOutDir = join(rootPluginDir, 'dist-client')
  assert.deepEqual((await buildPluginClientBundleDir({ pluginId: 'test:root-client', clientRoot: rootPluginDir, outDir: rootOutDir, modules: ['client.tsx'] })).manifest.modules['client.tsx']?.exports, ['Panel'])
  assert.deepEqual(Object.keys((await buildPluginClientBundleDir({ pluginId: 'test:root-client', clientRoot: rootPluginDir, outDir: rootOutDir })).manifest.modules), ['client.tsx'])
  assert.equal(readFileSync(join(rootPluginDir, 'client.tsx'), 'utf8'), 'export function Panel() { return "root" }\n')

  // Nested outDir strictly inside clientRoot (fresh, rebuild, empty, ancestor symlink)
  const nestedOut = join(clientRoot, 'nested-out')
  assert.deepEqual(Object.keys((await buildPluginClientBundleDir({ pluginId: 'test:nested', clientRoot, outDir: nestedOut })).manifest.modules).sort(), ['index.tsx', 'panels/Card.tsx'])
  assert.deepEqual(Object.keys((await buildPluginClientBundleDir({ pluginId: 'test:nested', clientRoot, outDir: nestedOut })).manifest.modules).sort(), ['index.tsx', 'panels/Card.tsx'])
  const emptyNestedOut = join(clientRoot, 'empty-nested-out')
  mkdirSync(emptyNestedOut, { recursive: true })
  assert.ok((await buildPluginClientBundleDir({ pluginId: 'test:nested-empty', clientRoot, outDir: emptyNestedOut })).manifest.modules['index.tsx'])
  assert.ok((await buildPluginClientBundleDir({ pluginId: 'test:sym-nested', clientRoot, outDir: join(aliasToClient, 'sub') })).manifest.modules['index.tsx'])

  // Direct root exports for CLI path-safety convergence
  const pluginReal = resolveOutDirReal('test:overlap', pluginDir)
  assertThrowsHelmx(() => assertContainedInPluginDir(pluginDir, pluginDir, pluginReal, './lib/helper.mjs/sub', join(libDir, 'helper.mjs', 'sub'), 'clientRoot'), 'invalid_plugin_definition', undefined, /parent is not a directory/)
  assertThrowsHelmx(() => assertOutDirDoesNotEncloseRoot('test:overlap', 'plugin directory', pluginReal, pluginDir, pluginReal), 'invalid_plugin_definition', undefined, /equals or encloses plugin directory/)
})

test('artifact republication is atomic for lock-free readers (held open reader, guarded rename, inode swap, no temp residue)', async (t) => {
  const dir = join(useTempDir(t, 'helmx-prebuilt-atomic-'), 'live-artifacts')
  const OLD_ENTRY = 'export const A = 1; // previous entry, long enough for a truncated read to be observable'
  const NEW_ENTRY = 'export const A = 2;'
  const OLD_CHUNK = 'export const L = 1; // previous chunk'
  const NEW_CHUNK = 'export const L = 2;'
  const publish = (entry: string, chunk: string, beforeRename?: () => void) =>
    writePrebuiltModuleArtifacts(dir, 'test:atomic', {
      list: { version: DEPS_LIST_VERSION, module: 'index.tsx', contentHash: 'h1', root: dir, dependencies: [] },
      mainJs: entry, entryExports: ['A'], chunks: { 'lazy.js': { code: chunk } },
    }, true, { beforeRename })
  const first = await publish(OLD_ENTRY, OLD_CHUNK)
  assert.equal(first.entry.entryFile, 'index.tsx-7a8c6d.h1.mjs')
  const entryPath = join(dir, first.entry.entryFile)
  const chunkPath = join(dir, prebuiltChunkFileName(first.entry.entryFile, 'lazy.js', 'test:atomic'))
  const inodeBefore = statSync(entryPath).ino
  const reader = process.platform !== 'win32' ? await open(entryPath, 'r') : null

  let commits = 0
  await publish(NEW_ENTRY, NEW_CHUNK, () => {
    commits += 1
    const e = readFileSync(entryPath, 'utf8')
    const c = readFileSync(chunkPath, 'utf8')
    assert.ok(e === OLD_ENTRY || e === NEW_ENTRY)
    assert.ok(c === OLD_CHUNK || c === NEW_CHUNK)
  })
  assert.ok(commits >= first.files.length)
  if (reader !== null) {
    assert.equal((await reader.readFile()).toString('utf8'), OLD_ENTRY)
    await reader.close()
  }
  assert.equal(readFileSync(entryPath, 'utf8'), NEW_ENTRY)
  assert.equal(readFileSync(chunkPath, 'utf8'), NEW_CHUNK)
  if (process.platform !== 'win32') {
    assert.notEqual(statSync(entryPath).ino, inodeBefore)
    assert.equal(statSync(entryPath).mode & 0o777, 0o644)
  }
  assert.deepEqual(readdirSync(dir).sort(), [...first.files].sort())
})
