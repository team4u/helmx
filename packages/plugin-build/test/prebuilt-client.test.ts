/**
 * Tests for `buildPluginClientBundleDir` and prebuilt chunk lookup via `installNodeChunkBridge`:
 * - Explicit `modules` vs auto-scanning `clientRoot` (ignoring `.d.ts` / `node_modules` / dotfiles);
 * - CSS bundling (`__helmxClientCss`), shared host shims (`__helmx_shared_*`), `.gz` pre-compression;
 * - Code splitting (`import()`) + controlled `npmRoots` + Node runtime execution via `installNodeChunkBridge`;
 * - Failing compilation leaves no half-written `outDir` behind;
 * - Artifact republication is atomic (rename, never in-place truncation) for lock-free readers of the
 *   source-compile cache.
 */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { gunzipSync } from 'node:zlib'
import {
  HelmxError,
  PLUGIN_CLIENT_CSS_EXPORT,
  PREBUILT_CLIENT_MANIFEST_FILE,
  PREBUILT_CLIENT_MANIFEST_VERSION,
  assertPrebuiltClientManifest,
  prebuiltChunkFileName,
} from '@helmx/protocol'
import {
  assertContainedInPluginDir,
  assertOutDirDoesNotEncloseRoot,
  buildPluginClientBundleDir,
  installNodeChunkBridge,
  resolveOutDirReal,
} from '../src/index.js'
import { writePrebuiltModuleArtifacts } from '../src/client-artifacts.js'

let workDir: string

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'helmx-prebuilt-client-'))
})

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true })
})

test('buildPluginClientBundleDir: auto-scans non-declaration modules, writes manifest.json + .mjs + .gz, and bundles CSS', async () => {
  const clientRoot = join(workDir, 'src-client')
  const outDir = join(workDir, 'dist-client')
  mkdirSync(join(clientRoot, 'panels'), { recursive: true })
  writeFileSync(join(clientRoot, 'css.d.ts'), 'declare module "*.css" {}\n')
  writeFileSync(join(clientRoot, 'styles.css'), '.prebuilt-card { color: red }\n')
  writeFileSync(
    join(clientRoot, 'index.tsx'),
    [
      "import { useState } from 'react'",
      "import { Button } from '@helmx/ui'",
      "import { usePluginContext } from '@helmx/plugin-client'",
      "import './styles.css'",
      'export function MainPanel() { void Button; void usePluginContext; return useState("ok")[0] }',
    ].join('\n'),
  )
  writeFileSync(
    join(clientRoot, 'panels', 'Extra.tsx'),
    'export function ExtraPanel() { return "extra" }\n',
  )

  const result = await buildPluginClientBundleDir({
    pluginId: 'test:prebuilt-scan',
    clientRoot,
    outDir,
  })

  assert.equal(result.manifest.version, PREBUILT_CLIENT_MANIFEST_VERSION)
  assert.deepEqual(Object.keys(result.manifest.modules).sort(), ['index.tsx', 'panels/Extra.tsx'])
  assert.ok(existsSync(join(outDir, PREBUILT_CLIENT_MANIFEST_FILE)))

  const parsed = assertPrebuiltClientManifest(
    JSON.parse(readFileSync(join(outDir, PREBUILT_CLIENT_MANIFEST_FILE), 'utf8')),
    outDir,
  )
  const indexEntry = parsed.modules['index.tsx']!
  assert.ok(indexEntry.exports.includes('MainPanel'))
  assert.ok(indexEntry.exports.includes(PLUGIN_CLIENT_CSS_EXPORT))
  const jsText = readFileSync(join(outDir, indexEntry.entryFile), 'utf8')
  const gzBytes = readFileSync(join(outDir, `${indexEntry.entryFile}.gz`))
  assert.equal(gunzipSync(gzBytes).toString('utf8'), jsText)
  assert.match(jsText, /__helmx_shared_react/)
  assert.match(jsText, /__helmx_shared_ui/)
  assert.match(jsText, /__helmx_shared_plugin_client/)
  assert.match(jsText, /@layer plugin-ui/)
  assert.ok(jsText.includes('data-plugin-id=\\"test:prebuilt-scan\\"'), 'prebuilt CSS must be pre-scoped to pluginId at build time')
  assert.match(jsText, /prebuilt-card/)
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(outDir, indexEntry.entryFile)).mode & 0o777, 0o644)
    assert.equal(statSync(join(outDir, `${indexEntry.entryFile}.gz`)).mode & 0o777, 0o644)
    assert.equal(statSync(join(outDir, PREBUILT_CLIENT_MANIFEST_FILE)).mode & 0o777, 0o644)
  }

  // Re-running over an existing outDir swaps cleanly via sibling staging directory
  const second = await buildPluginClientBundleDir({
    pluginId: 'test:prebuilt-scan',
    clientRoot,
    outDir,
    modules: ['index.tsx'],
  })
  assert.deepEqual(Object.keys(second.manifest.modules), ['index.tsx'])
})

test('buildPluginClientBundleDir: supports explicit modules, controlled npmRoots, async chunks + gzip, and Node bridge execution', async () => {
  const pluginDir = join(workDir, 'chart-plugin')
  const clientRoot = join(pluginDir, 'client')
  const outDir = join(pluginDir, 'dist-client')
  const depDir = join(pluginDir, 'node_modules', 'tiny-chart')
  mkdirSync(clientRoot, { recursive: true })
  mkdirSync(depDir, { recursive: true })
  writeFileSync(join(depDir, 'package.json'), JSON.stringify({ name: 'tiny-chart', main: 'index.js', type: 'module' }))
  writeFileSync(join(depDir, 'index.js'), 'export function drawChart(label) { return "chart:" + label }\n')

  writeFileSync(join(clientRoot, 'ignored.ts'), 'export const ignored = true\n')
  writeFileSync(
    join(clientRoot, 'index.tsx'),
    [
      'export async function renderAsync() {',
      '  const mod = await import("tiny-chart")',
      '  return mod.drawChart("prebuilt")',
      '}',
    ].join('\n'),
  )

  const result = await buildPluginClientBundleDir({
    pluginId: 'test:prebuilt-chunks',
    clientRoot,
    outDir,
    modules: ['index.tsx'],
    npmRoots: [{ packageRoot: pluginDir, specifiers: ['tiny-chart'] }],
  })

  assert.deepEqual(Object.keys(result.manifest.modules), ['index.tsx'])
  const entry = result.manifest.modules['index.tsx']!
  assert.ok(Array.isArray(entry.chunks) && entry.chunks.length > 0, 'split bundle must emit chunk entries')
  for (const chunkName of entry.chunks!) {
    const chunkRel = prebuiltChunkFileName(entry.entryFile, chunkName)
    const chunkJs = readFileSync(join(outDir, chunkRel), 'utf8')
    const chunkGz = readFileSync(join(outDir, `${chunkRel}.gz`))
    assert.equal(gunzipSync(chunkGz).toString('utf8'), chunkJs)
  }

  const g = globalThis as Record<string, unknown>
  const prevBridge = g.__helmx_import_chunk
  const prevLookup = g.__helmx_node_chunk_lookup
  try {
    installNodeChunkBridge([outDir])
    const entryJs = readFileSync(join(outDir, entry.entryFile), 'utf8')
    const mod = (await import(`data:text/javascript;base64,${Buffer.from(entryJs, 'utf8').toString('base64')}`)) as {
      renderAsync: () => Promise<string>
    }
    assert.equal(await mod.renderAsync(), 'chart:prebuilt')
  } finally {
    g.__helmx_import_chunk = prevBridge
    g.__helmx_node_chunk_lookup = prevLookup
  }
})

test('buildPluginClientBundleDir: rejects empty modules, missing clientRoot, and syntax errors without writing partial outDir', async () => {
  const clientRoot = join(workDir, 'bad-client')
  const outDir = join(workDir, 'bad-out')
  mkdirSync(clientRoot, { recursive: true })
  writeFileSync(join(clientRoot, 'index.tsx'), 'export const Broken = (((\n')

  await assert.rejects(
    buildPluginClientBundleDir({ pluginId: 'test:empty', clientRoot, outDir, modules: [] }),
    (err: unknown) => err instanceof HelmxError && err.code === 'invalid_client_module',
  )
  await assert.rejects(
    buildPluginClientBundleDir({ pluginId: 'test:missing', clientRoot: join(workDir, 'nope'), outDir }),
    (err: unknown) => err instanceof HelmxError && err.code === 'client_root_invalid',
  )
  await assert.rejects(
    buildPluginClientBundleDir({ pluginId: 'test:syntax', clientRoot, outDir }),
    (err: unknown) => err instanceof HelmxError && err.code === 'client_compile_failed',
  )
  assert.equal(existsSync(outDir), false, 'failed prebuild must not leave partial outDir on disk')
})

test('node-chunk-bridge does not permanently cache rejections; bundler avoids {} fallback & literal string corruption; module discovery uses code-unit order', async () => {
  // 1. Discovery sorts by UTF-16 code unit ('Z.tsx' before 'a.tsx') and prebuild manifest keeps deterministic key order.
  const sortRoot = join(workDir, 'sort-client')
  const sortOut = join(workDir, 'sort-out')
  mkdirSync(sortRoot, { recursive: true })
  writeFileSync(join(sortRoot, 'a.tsx'), 'export const a = 1\n')
  writeFileSync(join(sortRoot, 'Z.tsx'), 'export const z = 2\n')
  const builtSort = await buildPluginClientBundleDir({ pluginId: 'test:sort', clientRoot: sortRoot, outDir: sortOut })
  assert.deepEqual(Object.keys(builtSort.manifest.modules), ['Z.tsx', 'a.tsx'])

  // 2. node-chunk-bridge retries cleanly after an initial missing-chunk rejection.
  const bridgeRoot = join(workDir, 'bridge-retry')
  const bridgeOut = join(workDir, 'bridge-out')
  const emptyDir = join(workDir, 'bridge-empty')
  mkdirSync(bridgeRoot, { recursive: true })
  mkdirSync(emptyDir, { recursive: true })
  writeFileSync(join(bridgeRoot, 'lazy.ts'), 'export const val = "recovered"\n')
  writeFileSync(
    join(bridgeRoot, 'index.tsx'),
    'export const literalMarker = "import(\\"__HELMX_DYN_IMPORT__:lazy.js\\")"\n' +
    'export const run = async () => (await import("./lazy.ts")).val\n',
  )
  const built = await buildPluginClientBundleDir({ pluginId: 'test:bridge-retry', clientRoot: bridgeRoot, outDir: bridgeOut })
  const entry = built.manifest.modules['index.tsx']!
  const g = globalThis as Record<string, unknown>
  const prevBridge = g.__helmx_import_chunk
  const prevLookup = g.__helmx_node_chunk_lookup
  try {
    installNodeChunkBridge([emptyDir])
    const entryJs = readFileSync(join(bridgeOut, entry.entryFile), 'utf8')
    const mod = (await import(`data:text/javascript;base64,${Buffer.from(entryJs, 'utf8').toString('base64')}`)) as {
      literalMarker: string
      run: () => Promise<string>
    }
    assert.equal(mod.literalMarker, 'import("__HELMX_DYN_IMPORT__:lazy.js")', 'user string literal must not be corrupted by dynamic-import rewriting')
    await assert.rejects(
      () => mod.run(),
      (err: unknown) => err instanceof HelmxError && err.code === 'client_chunk_not_found',
    )
    // Copy chunk files into emptyDir so subsequent attempt succeeds (no permanent rejection caching).
    for (const f of readdirSync(bridgeOut)) {
      writeFileSync(join(emptyDir, f), readFileSync(join(bridgeOut, f)))
    }
    assert.equal(await mod.run(), 'recovered')
  } finally {
    g.__helmx_import_chunk = prevBridge
    g.__helmx_node_chunk_lookup = prevLookup
  }

  // 3. Missing __helmx_chunk_share namespace throws explicitly instead of silently returning {} bindings.
  const shareRoot = join(workDir, 'missing-share')
  const shareOut = join(workDir, 'missing-share-out')
  mkdirSync(shareRoot, { recursive: true })
  writeFileSync(join(shareRoot, 'shared.ts'), 'export const token = "shared-secret"\n')
  writeFileSync(join(shareRoot, 'lazy.ts'), 'import { token } from "./shared"\nexport const readToken = () => token\n')
  writeFileSync(join(shareRoot, 'index.tsx'), 'import { token } from "./shared"\nexport const main = token\nexport const load = async () => (await import("./lazy")).readToken()\n')
  const builtShare = await buildPluginClientBundleDir({ pluginId: 'test:missing-share', clientRoot: shareRoot, outDir: shareOut })
  const shareEntry = builtShare.manifest.modules['index.tsx']!
  const prevShare = g.__helmx_chunk_share
  try {
    g.__helmx_chunk_share = {}
    installNodeChunkBridge([shareOut])
    const lazyChunkName = shareEntry.chunks!.find((c) => c.includes('lazy'))!
    const lazyCode = readFileSync(join(shareOut, prebuiltChunkFileName(shareEntry.entryFile, lazyChunkName)), 'utf8')
    await assert.rejects(
      import(`data:text/javascript;base64,${Buffer.from(lazyCode, 'utf8').toString('base64')}`),
      /Missing shared plugin chunk namespace/,
    )
  } finally {
    g.__helmx_chunk_share = prevShare
    g.__helmx_import_chunk = prevBridge
    g.__helmx_node_chunk_lookup = prevLookup
  }
})

test('buildPluginClientBundleDir: allows nested outDir inside clientRoot while rejecting enclosing, symlink, dangling, and non-prebuilt targets', async () => {
  const pluginDir = join(workDir, 'overlap-plugin')
  const clientRoot = join(pluginDir, 'client')
  const panelsDir = join(clientRoot, 'panels')
  const libDir = join(pluginDir, 'lib')
  const assetsNestedDir = join(pluginDir, 'assets', 'nested')
  mkdirSync(panelsDir, { recursive: true })
  mkdirSync(libDir, { recursive: true })
  mkdirSync(assetsNestedDir, { recursive: true })
  const sourceFile = join(clientRoot, 'index.tsx')
  const cardFile = join(panelsDir, 'Card.tsx')
  const libFile = join(libDir, 'helper.mjs')
  const assetsDir = join(pluginDir, 'assets')
  writeFileSync(sourceFile, 'export const KeepMe = () => "intact"\n')
  writeFileSync(cardFile, 'export const Card = () => "card"\n')
  writeFileSync(libFile, 'export const helper = () => "keep"\n')

  const aliasToClient = join(workDir, 'alias-to-client')
  symlinkSync(clientRoot, aliasToClient, 'junction')
  const emptyTarget = join(workDir, 'empty-target')
  mkdirSync(emptyTarget, { recursive: true })
  const aliasToEmpty = join(workDir, 'alias-to-empty')
  symlinkSync(emptyTarget, aliasToEmpty, 'junction')
  const aliasToWorkDir = join(workDir, 'alias-to-workdir')
  symlinkSync(workDir, aliasToWorkDir, 'junction')

  // 1. Negative: equal/enclosing outDir, filesystem root, symlink itself, ancestor-symlink equal/enclosing, and existing non-prebuilt dirs.
  for (const badOut of [
    clientRoot,
    pluginDir,
    parse(pluginDir).root,
    aliasToClient,
    aliasToEmpty,
    join(aliasToWorkDir, 'overlap-plugin', 'client'),
    join(aliasToWorkDir, 'overlap-plugin'),
    panelsDir,
    libDir,
    assetsDir,
  ]) {
    await assert.rejects(
      buildPluginClientBundleDir({ pluginId: 'test:overlap', clientRoot, outDir: badOut }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_plugin_definition',
      `expected invalid_plugin_definition for outDir=${badOut}`,
    )
    assert.equal(readFileSync(sourceFile, 'utf8'), 'export const KeepMe = () => "intact"\n')
    assert.equal(readFileSync(cardFile, 'utf8'), 'export const Card = () => "card"\n')
    assert.equal(readFileSync(libFile, 'utf8'), 'export const helper = () => "keep"\n')
    assert.equal(existsSync(assetsNestedDir), true)
  }

  // Explicit `modules` must still refuse replacing an existing source subdirectory inside clientRoot.
  await assert.rejects(
    buildPluginClientBundleDir({ pluginId: 'test:overlap-explicit', clientRoot, outDir: panelsDir, modules: ['index.tsx'] }),
    (err: unknown) => err instanceof HelmxError && err.code === 'invalid_plugin_definition',
  )
  assert.equal(readFileSync(cardFile, 'utf8'), 'export const Card = () => "card"\n')

  const dangling = join(workDir, 'dangling-out')
  symlinkSync(join(workDir, 'nonexistent-target'), dangling, 'junction')
  await assert.rejects(
    buildPluginClientBundleDir({ pluginId: 'test:dangling', clientRoot, outDir: join(dangling, 'dist') }),
    (err: unknown) => err instanceof HelmxError && err.code === 'invalid_plugin_definition',
  )

  // 2. Positive: golden layout where clientRoot is the plugin root and outDir is nested `dist-client/` (initial + rebuild).
  const rootPluginDir = join(workDir, 'root-client-plugin')
  mkdirSync(rootPluginDir, { recursive: true })
  const rootClientFile = join(rootPluginDir, 'client.tsx')
  writeFileSync(rootClientFile, 'export function Panel() { return "root" }\n')
  const rootOutDir = join(rootPluginDir, 'dist-client')
  const goldenFirst = await buildPluginClientBundleDir({
    pluginId: 'test:root-client',
    clientRoot: rootPluginDir,
    outDir: rootOutDir,
    modules: ['client.tsx'],
  })
  assert.deepEqual(goldenFirst.manifest.modules['client.tsx']?.exports, ['Panel'])
  const goldenRebuild = await buildPluginClientBundleDir({
    pluginId: 'test:root-client',
    clientRoot: rootPluginDir,
    outDir: rootOutDir,
  })
  assert.deepEqual(Object.keys(goldenRebuild.manifest.modules), ['client.tsx'])
  assert.equal(readFileSync(rootClientFile, 'utf8'), 'export function Panel() { return "root" }\n')

  // 3. Positive: nested outDir strictly inside clientRoot (fresh dir, pre-existing empty dir, rebuild, and via ancestor symlink).
  const nestedOut = join(clientRoot, 'nested-out')
  const nestedFirst = await buildPluginClientBundleDir({ pluginId: 'test:nested', clientRoot, outDir: nestedOut })
  assert.deepEqual(Object.keys(nestedFirst.manifest.modules).sort(), ['index.tsx', 'panels/Card.tsx'])
  const nestedSecond = await buildPluginClientBundleDir({ pluginId: 'test:nested', clientRoot, outDir: nestedOut })
  assert.deepEqual(Object.keys(nestedSecond.manifest.modules).sort(), ['index.tsx', 'panels/Card.tsx'])

  const emptyNestedOut = join(clientRoot, 'empty-nested-out')
  mkdirSync(emptyNestedOut, { recursive: true })
  const nestedEmptyRes = await buildPluginClientBundleDir({ pluginId: 'test:nested-empty', clientRoot, outDir: emptyNestedOut })
  assert.ok(nestedEmptyRes.manifest.modules['index.tsx'])

  const symNestedRes = await buildPluginClientBundleDir({
    pluginId: 'test:sym-nested',
    clientRoot,
    outDir: join(aliasToClient, 'sub'),
  })
  assert.ok(symNestedRes.manifest.modules['index.tsx'])
  assert.equal(readFileSync(sourceFile, 'utf8'), 'export const KeepMe = () => "intact"\n')
  assert.equal(readFileSync(cardFile, 'utf8'), 'export const Card = () => "card"\n')

  // 4. Direct root exports for CLI path-safety convergence: non-directory parent & enclosing outDir guards.
  const pluginReal = resolveOutDirReal('test:overlap', pluginDir)
  assert.throws(
    () => assertContainedInPluginDir(pluginDir, pluginDir, pluginReal, './lib/helper.mjs/sub', join(libFile, 'sub'), 'clientRoot'),
    (err: unknown) => err instanceof HelmxError && err.code === 'invalid_plugin_definition' && /parent is not a directory/.test(err.message),
  )
  assert.throws(
    () => assertOutDirDoesNotEncloseRoot('test:overlap', 'plugin directory', pluginReal, pluginDir, pluginReal),
    (err: unknown) => err instanceof HelmxError && err.code === 'invalid_plugin_definition' && /equals or encloses plugin directory/.test(err.message),
  )
})

test('buildPluginClientBundleDir: emitGzip=false writes plaintext .mjs/.js and manifest.json without .gz siblings', async () => {
  const clientRoot = join(workDir, 'plain-client')
  const outDir = join(workDir, 'plain-dist')
  mkdirSync(clientRoot, { recursive: true })
  writeFileSync(join(clientRoot, 'lazy.ts'), 'export const lazyVal = "plaintext-chunk"\n')
  writeFileSync(join(clientRoot, 'styles.css'), '.plain-card { color: green }\n')
  writeFileSync(
    join(clientRoot, 'index.tsx'),
    [
      "import './styles.css'",
      'export const loadLazy = async () => (await import("./lazy.ts")).lazyVal',
      'export function PlainPanel() { return "plain" }',
    ].join('\n'),
  )

  // First build with default (emitGzip: true) to verify .gz siblings exist by default
  const withGzip = await buildPluginClientBundleDir({
    pluginId: 'test:plain-client',
    clientRoot,
    outDir,
  })
  const withGzipFiles = readdirSync(outDir).sort()
  assert.ok(withGzipFiles.some((f) => f.endsWith('.gz')), 'default build must emit .gz siblings')

  // Rebuild into the same outDir with emitGzip: false — must atomically swap and leave zero .gz files
  const withoutGzip = await buildPluginClientBundleDir({
    pluginId: 'test:plain-client',
    clientRoot,
    outDir,
    emitGzip: false,
  })
  const plainFiles = readdirSync(outDir).sort()
  assert.equal(plainFiles.some((f) => f.endsWith('.gz')), false, `expected no .gz files, got: ${plainFiles.join(', ')}`)
  assert.ok(plainFiles.includes(PREBUILT_CLIENT_MANIFEST_FILE))
  const entry = withoutGzip.manifest.modules['index.tsx']!
  assert.ok(plainFiles.includes(entry.entryFile))
  assert.ok(Array.isArray(entry.chunks) && entry.chunks.length > 0)
  for (const chunkName of entry.chunks!) {
    const chunkRel = prebuiltChunkFileName(entry.entryFile, chunkName)
    assert.ok(plainFiles.includes(chunkRel))
    assert.equal(existsSync(join(outDir, `${chunkRel}.gz`)), false)
  }
  assert.ok(withoutGzip.totalBytes < withGzip.totalBytes, 'plaintext build totalBytes should be smaller than gzipped build')
  const actualBytes = plainFiles.reduce((sum, f) => sum + statSync(join(outDir, f)).size, 0)
  assert.equal(withoutGzip.totalBytes, actualBytes)
})

test('artifact republication is atomic for lock-free readers: a read pinned between temp write and rename sees the complete previous bundle, then the complete new one', async () => {
  const dir = join(workDir, 'live-artifacts')
  const OLD_ENTRY = 'export const A = 1; // previous entry, long enough for a truncated read to be observable'
  const NEW_ENTRY = 'export const A = 2;'
  const OLD_CHUNK = 'export const L = 1; // previous chunk'
  const NEW_CHUNK = 'export const L = 2;'
  const publish = (entry: string, chunk: string, beforeRename?: () => void) =>
    writePrebuiltModuleArtifacts({
      dir,
      pluginId: 'test:atomic',
      entryFile: 'index.tsx-aaaaaa.h1.mjs',
      contentHash: 'h1',
      mainJs: entry,
      exports: ['A'],
      chunks: { 'lazy.js': { code: chunk } },
      emitGzip: true,
      ...(beforeRename !== undefined ? { beforeRename } : {}),
    })
  const first = await publish(OLD_ENTRY, OLD_CHUNK)
  const entryPath = join(dir, first.entry.entryFile)
  const chunkPath = join(dir, prebuiltChunkFileName(first.entry.entryFile, 'lazy.js', 'test:atomic'))
  const inodeBefore = statSync(entryPath).ino
  // A reader that validated the manifest before the republish and still holds the old entry open. POSIX keeps
  // serving it the replaced file after the rename; Windows never renames over ANY open target (`EPERM` even
  // for a same-process handle opened with FILE_SHARE_DELETE), so the held-reader half is POSIX-only.
  const reader = process.platform !== 'win32' ? await open(entryPath, 'r') : null

  // The guard runs before every rename attempt: at least once per artifact file (entry, .gz, chunk, .gz),
  // each time after that temp sibling is fully written and right before its rename. This pins the read
  // interleaving at the commit point. Transient-lock retries (Windows AV / indexer) re-invoke it, so the
  // call count is a lower bound rather than exactly one per file.
  let commits = 0
  await publish(NEW_ENTRY, NEW_CHUNK, () => {
    commits += 1
    const entry = readFileSync(entryPath, 'utf8')
    assert.ok(entry === OLD_ENTRY || entry === NEW_ENTRY, `half-written entry observed: ${JSON.stringify(entry)}`)
    const chunk = readFileSync(chunkPath, 'utf8')
    assert.ok(chunk === OLD_CHUNK || chunk === NEW_CHUNK, `half-written chunk observed: ${JSON.stringify(chunk)}`)
  })
  assert.ok(
    commits >= first.files.length,
    `every artifact file must be published through the guarded rename (got ${commits} guard calls for ${first.files.length} files)`,
  )
  if (reader !== null) {
    const heldBytes = await reader.readFile()
    await reader.close()
    assert.equal(heldBytes.toString('utf8'), OLD_ENTRY, 'an open reader keeps reading the complete previous file')
  }
  assert.equal(readFileSync(entryPath, 'utf8'), NEW_ENTRY)
  assert.equal(readFileSync(chunkPath, 'utf8'), NEW_CHUNK)
  if (process.platform !== 'win32') {
    assert.notEqual(statSync(entryPath).ino, inodeBefore, 'republishing replaces the file by rename instead of truncating it in place')
    assert.equal(statSync(entryPath).mode & 0o777, 0o644)
  }
  assert.deepEqual(readdirSync(dir).sort(), [...first.files].sort(), 'no temp sibling may be left behind')
})
