/**
 * Tests for `buildPluginClientBundleDir` and prebuilt chunk lookup via `installNodeChunkBridge`:
 * - Explicit `modules` vs auto-scanning `clientRoot` (ignoring `.d.ts` / `node_modules` / dotfiles);
 * - CSS bundling (`__helmxClientCss`), shared host shims (`__helmx_shared_*`), `.gz` pre-compression;
 * - Code splitting (`import()`) + controlled `npmRoots` + Node runtime execution via `installNodeChunkBridge`;
 * - Failing compilation leaves no half-written `outDir` behind.
 */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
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
import { buildPluginClientBundleDir, installNodeChunkBridge } from '../src/index.js'

let workDir: string

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'helmx-prebuilt-client-'))
})

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true })
})

test('buildPluginClientBundleDir: auto-scans non-declaration modules, writes manifest.json + .mjs + .gz, and bundles CSS', { timeout: 60_000 }, async () => {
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

test('buildPluginClientBundleDir: supports explicit modules, controlled npmRoots, async chunks + gzip, and Node bridge execution', { timeout: 60_000 }, async () => {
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

test('buildPluginClientBundleDir: rejects empty modules, missing clientRoot, and syntax errors without writing partial outDir', { timeout: 60_000 }, async () => {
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

test('node-chunk-bridge does not permanently cache rejections; bundler avoids {} fallback & literal string corruption; module discovery uses code-unit order', { timeout: 60_000 }, async () => {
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

test('buildPluginClientBundleDir: rejects overlapping outDir/clientRoot (including symlinks), dangling symlinks, and filesystem roots without touching sources', { timeout: 60_000 }, async () => {
  const pluginDir = join(workDir, 'overlap-plugin')
  const clientRoot = join(pluginDir, 'client')
  mkdirSync(clientRoot, { recursive: true })
  const sourceFile = join(clientRoot, 'index.tsx')
  writeFileSync(sourceFile, 'export const KeepMe = () => "intact"\n')

  for (const badOut of [
    clientRoot,
    join(clientRoot, 'nested'),
    pluginDir,
    parse(pluginDir).root,
  ]) {
    await assert.rejects(
      buildPluginClientBundleDir({ pluginId: 'test:overlap', clientRoot, outDir: badOut }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_plugin_definition',
      `expected invalid_plugin_definition for outDir=${badOut}`,
    )
    assert.equal(readFileSync(sourceFile, 'utf8'), 'export const KeepMe = () => "intact"\n')
  }

  const aliasToClient = join(workDir, 'alias-to-client')
  symlinkSync(clientRoot, aliasToClient, 'junction')
  await assert.rejects(
    buildPluginClientBundleDir({ pluginId: 'test:sym-overlap', clientRoot, outDir: join(aliasToClient, 'sub') }),
    (err: unknown) => err instanceof HelmxError && err.code === 'invalid_plugin_definition',
  )
  assert.equal(readFileSync(sourceFile, 'utf8'), 'export const KeepMe = () => "intact"\n')

  const dangling = join(workDir, 'dangling-out')
  symlinkSync(join(workDir, 'nonexistent-target'), dangling, 'junction')
  await assert.rejects(
    buildPluginClientBundleDir({ pluginId: 'test:dangling', clientRoot, outDir: join(dangling, 'dist') }),
    (err: unknown) => err instanceof HelmxError && err.code === 'invalid_plugin_definition',
  )
})
