/**
 * Incremental build pipeline tests for `copy-plugin-clients.mjs`, `prune-dist.mjs`, and `build-web.mjs`.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'vitest'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { buildPluginClientBundleDir } from '@helmx/plugin-build'
import {
  PREBUILT_CLIENT_DIR_NAME,
  PREBUILT_CLIENT_MANIFEST_FILE,
  prebuiltChunkFileName,
  type BuildPluginClientBundleDirOptions,
  type BuildPluginClientBundleDirResult,
  type PrebuiltClientManifest,
} from '@helmx/protocol'
import { useTempDir, waitFor } from '@helmx/test-kit/node'
import { pruneDist } from '../../../scripts/lib/prune-dist.mjs'

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(pkgRoot, '../..')

type CopyResult = { copied: number; totalPlugins: number; rebuilt: string[]; cached: string[]; totalModules: number; totalBytes: number }
type BuildWebResult = { status: 'cached' | 'built'; fingerprint: string; outputCount: number }

const copyClientsModPromise = import(pathToFileURL(path.join(pkgRoot, 'scripts', 'copy-plugin-clients.mjs')).href) as Promise<{
  copyAndPrebuildPluginClients: (options?: Record<string, unknown>) => Promise<CopyResult>
}>
const buildWebModPromise = import(pathToFileURL(path.join(repoRoot, 'packages', 'web', 'scripts', 'build-web.mjs')).href) as Promise<{
  extractIndexAssetPaths: (indexHtml: string) => string[]
  runWebBuild: (options?: Record<string, unknown>) => Promise<BuildWebResult>
}>

function writeFixtureFile(root: string, rel: string, content: string): string {
  const abs = path.join(root, rel)
  mkdirSync(path.dirname(abs), { recursive: true })
  writeFileSync(abs, content, 'utf8')
  return abs
}

const readManifest = (outDir: string): PrebuiltClientManifest =>
  JSON.parse(readFileSync(path.join(outDir, PREBUILT_CLIENT_MANIFEST_FILE), 'utf8')) as PrebuiltClientManifest

function createPluginsFixture(root: string, options: { withChunkInAlpha?: boolean } = {}) {
  const pluginsRoot = path.join(root, 'packages/plugins')
  const distDir = path.join(pluginsRoot, 'dist')
  const cacheFile = path.join(root, 'node_modules/.cache/helmx-build/plugin-clients-fingerprint.json')
  for (const [base, rel, text] of [
    [root, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n'],
    [root, 'packages/plugin-build/dist/index.js', 'export const version = 1;\n'],
    [root, 'packages/protocol/dist/index.js', 'export const protocolVersion = 1;\n'],
    [root, 'packages/protocol/dist/plugin-build.js', 'export const PLUGIN_CLIENT_CSS_EXPORT = "__helmxClientCss";\n'],
    [root, 'packages/protocol/dist/ui.js', 'export const UI = 1;\n'],
    [root, 'packages/protocol/dist/conversation.js', 'export const CONV = 1;\n'],
    [pluginsRoot, 'package.json', JSON.stringify({ name: '@helmx/plugins', version: '0.1.0', devDependencies: { esbuild: '0.28.2' } })],
    [pluginsRoot, 'dist/asset-paths.js', 'export const resolvePluginClientAssets = () => ({});\n'],
    [pluginsRoot, 'dist/contracts.js', 'export const CONTRACTS = 1;\n'],
    [pluginsRoot, 'dist/index.js', 'export const INDEX = 1;\n'],
    [pluginsRoot, 'dist/alpha.js', 'export const alphaServer = 1;\n'],
    [pluginsRoot, 'dist/beta.js', 'export const betaServer = 1;\n'],
  ] as const) {
    writeFixtureFile(base, rel, text)
  }
  if (options.withChunkInAlpha) {
    writeFixtureFile(pluginsRoot, 'src/alpha/client/lazy.ts', 'export const lazyLabel = "chunk-v1";\n')
    writeFixtureFile(pluginsRoot, 'src/alpha/client/index.tsx', 'export async function loadAlpha() { const m = await import("./lazy.ts"); return m.lazyLabel; }\n')
  } else {
    writeFixtureFile(pluginsRoot, 'src/alpha/client/index.tsx', 'export function AlphaView() { return "alpha-v1"; }\n')
  }
  writeFixtureFile(pluginsRoot, 'src/beta/client/index.tsx', 'export function BetaView() { return "beta-v1"; }\nexport function BetaViewAlt() { return "beta-alt"; }\n')

  const alphaExport = options.withChunkInAlpha ? 'loadAlpha' : 'AlphaView'
  let betaExport = 'BetaView'
  const makeDef = (name: string, getExp: () => string) => () => ({
    id: `builtin:${name}`,
    clientRoot: path.join(distDir, name, 'client'),
    definePlugin(ctx: { ui: { screen: (s: unknown) => void } }) {
      ctx.ui.screen({ id: `${name}-screen`, client: { module: 'index.tsx', export: getExp() } })
    },
  })
  const pluginsModule: Record<string, unknown> & { setBetaExport: (next: string) => void } = {
    setBetaExport(next: string) { betaExport = next },
    createAlphaPlugin: makeDef('alpha', () => alphaExport),
    createBetaPlugin: makeDef('beta', () => betaExport),
  }
  return { root, pluginsRoot, distDir, cacheFile, pluginsModule }
}

async function fakeBuildBundle(opts: BuildPluginClientBundleDirOptions): Promise<BuildPluginClientBundleDirResult> {
  mkdirSync(opts.outDir, { recursive: true })
  const modules: PrebuiltClientManifest['modules'] = {}
  let totalBytes = 0
  for (const modRef of opts.modules ?? ['index.tsx']) {
    const src = readFileSync(path.join(opts.clientRoot, modRef), 'utf8')
    const exports = [...src.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)|export\s+const\s+([A-Za-z0-9_$]+)/g)]
      .map((m) => m[1] ?? m[2]!).filter(Boolean)
    const contentHash = createHash('sha256').update(src).digest('hex').slice(0, 12)
    const entryFile = `${modRef.replace(/\.[^.]+$/, '')}.${contentHash}.mjs`
    const entryBytes = Buffer.from(`// prebuilt ${opts.pluginId} (${contentHash})\n${src}`, 'utf8')
    const gzBytes = gzipSync(entryBytes)
    writeFileSync(path.join(opts.outDir, entryFile), entryBytes)
    writeFileSync(path.join(opts.outDir, `${entryFile}.gz`), gzBytes)
    totalBytes += entryBytes.length + gzBytes.length

    let chunks: string[] | undefined
    if (/import\(["']\.\/[^"']+["']\)/.test(src)) {
      chunks = ['lazy.chunk.js']
      const chunkRel = prebuiltChunkFileName(entryFile, chunks[0]!, opts.pluginId)
      const chunkBytes = Buffer.from(`export const chunkHash = ${JSON.stringify(contentHash)};\n`, 'utf8')
      const chunkGz = gzipSync(chunkBytes)
      writeFileSync(path.join(opts.outDir, chunkRel), chunkBytes)
      writeFileSync(path.join(opts.outDir, `${chunkRel}.gz`), chunkGz)
      totalBytes += chunkBytes.length + chunkGz.length
    }
    modules[modRef] = { entryFile, contentHash, exports: exports.length > 0 ? exports : ['default'], ...(chunks ? { chunks } : {}) }
  }
  const manifest: PrebuiltClientManifest = { version: 1, modules }
  const manifestPath = path.join(opts.outDir, PREBUILT_CLIENT_MANIFEST_FILE)
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  writeFileSync(manifestPath, manifestBytes)
  return { pluginId: opts.pluginId, clientRoot: opts.clientRoot, outDir: opts.outDir, manifestPath, manifest, totalBytes: totalBytes + manifestBytes.length }
}

const copyOpts = (
  fixture: ReturnType<typeof createPluginsFixture>,
  buildBundle: (opts: BuildPluginClientBundleDirOptions) => Promise<BuildPluginClientBundleDirResult>,
  extra: Record<string, unknown> = {},
) => ({
  pkgRoot: fixture.pluginsRoot, repoRoot: fixture.root, cacheFile: fixture.cacheFile,
  pluginsModule: fixture.pluginsModule, buildBundle, env: {}, quiet: true, ...extra,
})

describe('copy-plugin-clients incremental fingerprint caching', () => {
  test('concurrent worktrees share alpha while distinct beta fingerprints build independently', async t => {
    const { copyAndPrebuildPluginClients } = await copyClientsModPromise
    const root = useTempDir(t, 'helmx-plugin-flights-')
    const casRoot = path.join(root, 'cas')
    const a = createPluginsFixture(path.join(root, 'a'), { withChunkInAlpha: true })
    const b = createPluginsFixture(path.join(root, 'b'), { withChunkInAlpha: true })
    b.pluginsModule.setBetaExport('BetaViewAlt')
    const calls: string[] = []
    const build = async (opts: BuildPluginClientBundleDirOptions) => {
      calls.push(opts.pluginId)
      if (opts.pluginId === 'builtin:alpha') {
        await waitFor(() => calls.filter(id => id === 'builtin:beta').length >= 2)
      }
      return fakeBuildBundle(opts)
    }
    const run = (fixture: typeof a, force = false) =>
      copyAndPrebuildPluginClients(copyOpts(fixture, build, { casRoot, force }))
    const results = await Promise.all([run(a), run(b)])
    assert.deepEqual(calls.sort(), ['builtin:alpha', 'builtin:beta', 'builtin:beta'])
    assert.deepEqual(results.flatMap(r => r.cached), ['alpha'])
    assert.deepEqual(results.flatMap(r => r.rebuilt).sort(), ['alpha', 'beta', 'beta'])
    for (const fixture of [a, b]) assert.deepEqual((await run(fixture)).cached, ['alpha', 'beta'])
    assert.deepEqual((await run(b, true)).rebuilt, ['alpha', 'beta'])
  })

  test('flat client entry and adjacent CSS are staged, compiled, cached, and pruned', async t => {
    const { copyAndPrebuildPluginClients } = await copyClientsModPromise
    const fixture = createPluginsFixture(useTempDir(t, 'helmx-copy-clients-flat-'))
    const { pluginsRoot, distDir, pluginsModule } = fixture
    const sourceDir = 'src/flat'
    writeFixtureFile(pluginsRoot, `${sourceDir}/client.tsx`, 'export { FlatView } from "./FlatView.tsx";\n')
    writeFixtureFile(pluginsRoot, `${sourceDir}/FlatView.tsx`, 'import "./styles.css"; export function FlatView() { return "flat"; }\n')
    const style = '.fixture { color: red; }\n'
    const stylePath = writeFixtureFile(pluginsRoot, `${sourceDir}/styles.css`, style)
    writeFixtureFile(pluginsRoot, `${sourceDir}/server.ts`, 'export const backendOnly = true;\n')
    pluginsModule.createFlatPlugin = () => ({
      id: 'builtin:flat', clientRoot: path.join(distDir, 'flat/client'),
      definePlugin(ctx: { ui: { slot: (spec: unknown) => void } }) {
        ctx.ui.slot({ id: 'flat-slot', client: { module: 'client.tsx', export: 'FlatView' } })
      },
    })
    const run = () => copyAndPrebuildPluginClients(copyOpts(fixture, buildPluginClientBundleDir))
    assert.deepEqual((await run()).rebuilt, ['alpha', 'beta', 'flat'])
    const manifest = path.join(distDir, 'flat/dist-client')
    const entry = readManifest(manifest).modules['client.tsx']!
    assert.ok(entry.exports.includes('FlatView'))
    assert.match(readFileSync(path.join(manifest, entry.entryFile), 'utf8'), /\.fixture/)
    assert.equal(readFileSync(path.join(distDir, 'flat/client/styles.css'), 'utf8'), style)
    assert.equal(existsSync(path.join(distDir, 'flat/client/server.ts')), false)
    pruneDist({ pkgRoot: pluginsRoot, preserveClients: true, env: {} })
    assert.deepEqual((await run()).cached, ['alpha', 'beta', 'flat'])
    writeFileSync(stylePath, '.fixture { color: blue; }\n')
    assert.deepEqual((await run()).rebuilt, ['flat'])
    assert.notEqual(readManifest(manifest).modules['client.tsx']?.contentHash, entry.contentHash)
    rmSync(path.join(pluginsRoot, sourceDir, 'client.tsx'))
    pruneDist({ pkgRoot: pluginsRoot, preserveClients: true, env: {} })
    assert.equal(existsSync(manifest), false)
  })

  test('cache hit skips esbuild; per-plugin & shared input invalidation; missing/tampered/stray output recovery', async (t) => {
    const { copyAndPrebuildPluginClients } = await copyClientsModPromise
    const root = useTempDir(t, 'helmx-copy-clients-hit-')
    const fixture = createPluginsFixture(root)
    const builtCalls: string[] = []
    const trackingBuild = async (opts: BuildPluginClientBundleDirOptions) => { builtCalls.push(opts.pluginId); return fakeBuildBundle(opts) }
    const run = async (extra?: Record<string, unknown>) => {
      builtCalls.length = 0
      return copyAndPrebuildPluginClients(copyOpts(fixture, trackingBuild, extra))
    }

    const cold = await run()
    assert.deepEqual({ rebuilt: cold.rebuilt, cached: cold.cached, calls: builtCalls }, { rebuilt: ['alpha', 'beta'], cached: [], calls: ['builtin:alpha', 'builtin:beta'] })
    assert.ok(existsSync(path.join(fixture.distDir, 'alpha', PREBUILT_CLIENT_DIR_NAME, PREBUILT_CLIENT_MANIFEST_FILE)))
    assert.ok(existsSync(path.join(fixture.distDir, 'beta', PREBUILT_CLIENT_DIR_NAME, PREBUILT_CLIENT_MANIFEST_FILE)))

    const warm = await run()
    assert.deepEqual({ rebuilt: warm.rebuilt, cached: warm.cached, calls: builtCalls }, { rebuilt: [], cached: ['alpha', 'beta'], calls: [] })

    writeFixtureFile(fixture.pluginsRoot, 'src/alpha/client/index.tsx', 'export function AlphaView() { return "alpha-v2"; }\n')
    const afterAlpha = await run()
    assert.deepEqual({ rebuilt: afterAlpha.rebuilt, cached: afterAlpha.cached, calls: builtCalls }, { rebuilt: ['alpha'], cached: ['beta'], calls: ['builtin:alpha'] })
    assert.match(readFileSync(path.join(fixture.distDir, 'alpha/client/index.tsx'), 'utf8'), /alpha-v2/)

    // Unrelated dist/beta.js edit without ref change stays cached; ref change rebuilds beta only
    writeFixtureFile(fixture.pluginsRoot, 'dist/beta.js', 'export const betaServer = 2;\n')
    assert.deepEqual((await run()).rebuilt, [])
    fixture.pluginsModule.setBetaExport('BetaViewAlt')
    const afterBetaRef = await run()
    assert.deepEqual({ rebuilt: afterBetaRef.rebuilt, cached: afterBetaRef.cached, calls: builtCalls }, { rebuilt: ['beta'], cached: ['alpha'], calls: ['builtin:beta'] })

    // No-op shared edits stay cached
    writeFixtureFile(fixture.root, 'packages/protocol/dist/conversation.js', 'export const CONV = 2;\n')
    writeFixtureFile(fixture.root, 'packages/protocol/dist/plugin-build.d.ts', 'export const DTS = 2;\n')
    writeFixtureFile(fixture.pluginsRoot, 'package.json', JSON.stringify({ name: '@helmx/plugins', version: '0.2.0', devDependencies: { esbuild: '0.28.2' } }))
    assert.deepEqual((await run()).rebuilt, [])

    // Real shared inputs invalidate all
    for (const mutate of [
      () => writeFixtureFile(fixture.root, 'packages/protocol/dist/plugin-build.js', 'export const PLUGIN_CLIENT_CSS_EXPORT = "__helmxClientCssV2";\n'),
      () => writeFixtureFile(fixture.pluginsRoot, 'package.json', JSON.stringify({ name: '@helmx/plugins', version: '0.2.0', devDependencies: { esbuild: '0.29.0' } })),
      () => writeFixtureFile(fixture.root, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n# updated\n'),
    ]) {
      mutate()
      const res = await run()
      assert.deepEqual({ rebuilt: res.rebuilt, cached: res.cached, calls: builtCalls }, { rebuilt: ['alpha', 'beta'], cached: [], calls: ['builtin:alpha', 'builtin:beta'] })
    }

    // Missing, corrupted, or stray dist-client outputs invalidate ONLY affected plugin
    const chunkFixture = createPluginsFixture(useTempDir(t, 'helmx-copy-clients-missing-'), { withChunkInAlpha: true })
    const runChunk = () => copyAndPrebuildPluginClients(copyOpts(chunkFixture, fakeBuildBundle))
    assert.deepEqual((await runChunk()).rebuilt, ['alpha', 'beta'])
    const alphaOut = path.join(chunkFixture.distDir, 'alpha', PREBUILT_CLIENT_DIR_NAME)
    const alphaEntry = readManifest(alphaOut).modules['index.tsx']!
    const chunkFile = prebuiltChunkFileName(alphaEntry.entryFile, alphaEntry.chunks![0]!, 'builtin:alpha')
    const stray = path.join(alphaOut, 'stray-leftover.txt')

    for (const [corrupt, verify] of [
      [() => rmSync(path.join(alphaOut, alphaEntry.entryFile)), () => existsSync(path.join(alphaOut, alphaEntry.entryFile))],
      [() => rmSync(path.join(alphaOut, `${alphaEntry.entryFile}.gz`)), () => existsSync(path.join(alphaOut, `${alphaEntry.entryFile}.gz`))],
      [() => rmSync(path.join(alphaOut, chunkFile)), () => existsSync(path.join(alphaOut, chunkFile))],
      [() => rmSync(path.join(alphaOut, PREBUILT_CLIENT_MANIFEST_FILE)), () => existsSync(path.join(alphaOut, PREBUILT_CLIENT_MANIFEST_FILE))],
      [() => writeFileSync(path.join(alphaOut, alphaEntry.entryFile), '// truncated'), () => readFileSync(path.join(alphaOut, alphaEntry.entryFile), 'utf8').length > 20],
      [() => writeFileSync(stray, 'stray'), () => !existsSync(stray)],
    ] as const) {
      corrupt()
      const res = await runChunk()
      assert.deepEqual({ rebuilt: res.rebuilt, cached: res.cached }, { rebuilt: ['alpha'], cached: ['beta'] })
      assert.equal(verify(), true)
    }
  })

  test('HELMX_CLEAN_DIST=1 / --force, npmDependencies recovery, real dist/index.js two-layer fast path, and deleted plugin pruning', async (t) => {
    const { copyAndPrebuildPluginClients } = await copyClientsModPromise
    const cleanDistMod = (await import(pathToFileURL(path.join(pkgRoot, 'scripts', 'clean-dist.mjs')).href)) as {
      pruneStalePluginDistDirs: (pkgRoot: string) => string[]
    }

    // 1. npmDependencies source-mode recovery + HELMX_CLEAN_DIST=1 / --force
    const fixture = createPluginsFixture(useTempDir(t, 'helmx-copy-clients-force-'))
    const observedNpmRoots: number[] = []
    const mermaidStyleModule: Record<string, unknown> = {
      createAlphaPlugin: () => {
        const hasPrebuilt = existsSync(path.join(fixture.distDir, 'alpha', PREBUILT_CLIENT_DIR_NAME))
        return {
          id: 'builtin:alpha',
          clientRoot: path.join(fixture.distDir, 'alpha', 'client'),
          ...(hasPrebuilt ? {} : { npmDependencies: { 'fake-pkg': fixture.pluginsRoot } }),
          definePlugin(ctx: { ui: { screen: (s: unknown) => void } }) {
            ctx.ui.screen({ id: 'alpha-screen', client: { module: 'index.tsx', export: 'AlphaView' } })
          },
        }
      },
      createBetaPlugin: fixture.pluginsModule['createBetaPlugin'],
    }
    const trackingBuild = async (opts: BuildPluginClientBundleDirOptions) => {
      if (opts.pluginId === 'builtin:alpha') observedNpmRoots.push((opts.npmRoots ?? []).length)
      return fakeBuildBundle(opts)
    }
    const runForce = (extra?: Record<string, unknown>) =>
      copyAndPrebuildPluginClients(copyOpts(fixture, trackingBuild, { pluginsModule: mermaidStyleModule, ...extra }))

    await runForce()
    writeFixtureFile(fixture.pluginsRoot, 'src/alpha/client/index.tsx', 'export function AlphaView() { return "alpha-v2"; }\n')
    assert.deepEqual((await runForce()).rebuilt, ['alpha'])
    writeFixtureFile(fixture.pluginsRoot, 'dist/alpha.js', 'export const alphaServer = 2;\n')
    assert.deepEqual((await runForce()).rebuilt, ['alpha'])
    assert.deepEqual((await runForce({ env: { HELMX_CLEAN_DIST: '1' } })).rebuilt, ['alpha', 'beta'])
    assert.deepEqual((await runForce({ argv: ['--force'] })).rebuilt, ['alpha', 'beta'])
    assert.deepEqual(observedNpmRoots, [1, 1, 1, 1, 1])

    // 2. Deleted plugin pruning in both copy-plugin-clients and clean-dist
    rmSync(path.join(fixture.pluginsRoot, 'src/beta'), { recursive: true, force: true })
    rmSync(path.join(fixture.pluginsRoot, 'dist/beta.js'), { force: true })
    delete mermaidStyleModule['createBetaPlugin']
    const afterDel = await runForce()
    assert.deepEqual(afterDel.cached, ['alpha'])
    assert.equal(existsSync(path.join(fixture.distDir, 'beta')), false)

    writeFixtureFile(fixture.pluginsRoot, 'dist/ghost/client/old.tsx', 'stale')
    writeFixtureFile(fixture.pluginsRoot, 'dist/ghost/dist-client/manifest.json', '{}')
    assert.ok(cleanDistMod.pruneStalePluginDistDirs(fixture.pluginsRoot).includes('ghost'))
    assert.equal(existsSync(path.join(fixture.distDir, 'ghost')), false)
    assert.equal(existsSync(path.join(fixture.distDir, 'alpha', PREBUILT_CLIENT_DIR_NAME, PREBUILT_CLIENT_MANIFEST_FILE)), true)

    // 3. Real dist/index.js two-layer fast path with real buildPluginClientBundleDir
    const fpRoot = useTempDir(t, 'helmx-copy-clients-fastpath-')
    const fpPkg = path.join(fpRoot, 'packages/plugins')
    const fpDist = path.join(fpPkg, 'dist')
    const fpCache = path.join(fpRoot, 'node_modules/.cache/helmx-build/plugin-clients-fingerprint.json')
    writeFixtureFile(fpRoot, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n')
    writeFixtureFile(fpRoot, 'packages/protocol/dist/plugin-build.js', 'export const CSS = 1;\n')
    writeFixtureFile(fpRoot, 'packages/protocol/dist/ui.js', 'export const UI = 1;\n')
    writeFixtureFile(fpPkg, 'package.json', JSON.stringify({ name: '@helmx/plugins', version: '0.1.0', type: 'module' }))
    writeFixtureFile(fpPkg, 'src/solo/client/index.tsx', 'export function SoloView() { return "solo-v1"; }\nexport function SoloView2() { return "solo-v2"; }\n')
    writeFixtureFile(fpPkg, 'dist/solo.js', 'export const soloServer = 1;\n')
    writeFixtureFile(
      fpPkg,
      'dist/index.js',
      `import path from 'node:path';\nimport { fileURLToPath } from 'node:url';\nconst here = path.dirname(fileURLToPath(import.meta.url));\nexport function createSoloPlugin() { return { id: 'builtin:solo', clientRoot: path.join(here, 'solo', 'client'), definePlugin(ctx) { ctx.ui.screen({ id: 'solo-screen', client: { module: 'index.tsx', export: 'SoloView' } }); } }; }\n`,
    )
    const realCalls: string[] = []
    const runReal = (bust?: number) => {
      realCalls.length = 0
      return copyAndPrebuildPluginClients({
        pkgRoot: fpPkg, repoRoot: fpRoot, cacheFile: fpCache, env: {}, quiet: true,
        ...(bust !== undefined ? { importCacheBust: bust } : {}),
        buildBundle: async (opts: BuildPluginClientBundleDirOptions) => { realCalls.push(opts.pluginId); return buildPluginClientBundleDir(opts) },
      })
    }
    assert.deepEqual((await runReal()).rebuilt, ['solo'])
    assert.deepEqual(realCalls, ['builtin:solo'])
    assert.deepEqual((await runReal()).cached, ['solo'])
    assert.deepEqual(realCalls, [])
    writeFixtureFile(fpPkg, 'dist/index.js', `${readFileSync(path.join(fpDist, 'index.js'), 'utf8')}\n// entry touched\n`)
    assert.deepEqual((await runReal(1)).cached, ['solo'])
    assert.deepEqual(realCalls, [])
    writeFixtureFile(fpPkg, 'dist/index.js', readFileSync(path.join(fpDist, 'index.js'), 'utf8').replace("'SoloView'", "'SoloView2'"))
    assert.deepEqual((await runReal(2)).rebuilt, ['solo'])
    assert.deepEqual(realCalls, ['builtin:solo'])
  })
})

describe('pruneDist & build-web incremental caching', () => {
  test('concurrent web builds restore verified outputs, retry failed builds and bypass waiting on CI or disabled CAS', async t => {
    const { runWebBuild } = await buildWebModPromise
    const root = useTempDir(t, 'helmx-web-flights-')
    const calls: string[] = []
    const run = (name: string, env: NodeJS.ProcessEnv = {}, force = false) => {
      const repoRoot = path.join(root, name)
      const pkgRoot = path.join(repoRoot, 'packages/web')
      writeFixtureFile(pkgRoot, 'src/main.ts', 'export const app = 1')
      return runWebBuild({
        repoRoot, pkgRoot, quiet: true, force, env: { HELMX_SHARED_CAS_DIR: path.join(root, 'shared'), ...env },
        runVite: async () => {
          calls.push(name)
          writeFixtureFile(pkgRoot, 'dist/index.html', '<script src="/main.js"></script>')
          if (name !== 'broken') writeFixtureFile(pkgRoot, 'dist/main.js', name)
        },
      })
    }
    const [a, b] = await Promise.all([run('a'), run('b')])
    assert.deepEqual([a.status, b.status, calls], ['built', 'cached', ['a']])
    assert.equal(readFileSync(path.join(root, 'b/packages/web/dist/main.js'), 'utf8'), 'a')
    assert.equal((await run('b', {}, true)).status, 'built')

    const retryEnv = { VITE_TARGET: 'retry' }
    const [, retried] = await Promise.all([
      assert.rejects(run('broken', retryEnv), /incomplete dist output/), run('retry', retryEnv),
    ])
    assert.equal(retried.status, 'built')
    const drift = { VITE_TARGET: 'drift' }
    const owner = run('leader', drift)
    const waiter = run('waiter', drift)
    writeFixtureFile(path.join(root, 'waiter/packages/web'), 'src/main.ts', 'export const app = 2')
    await Promise.all([owner, assert.rejects(waiter, /inputs changed/)])
    for (const env of [{ CI: 'true', VITE_TARGET: 'ci' }, { HELMX_SHARED_CAS: '0' }]) {
      const builds = await Promise.all([run('c', env), run('d', env)])
      assert.deepEqual(builds.map(r => r.status), ['built', 'built'])
    }
  })

  test('pruneDist preserves live dist-client, prunes ghosts, excludes dist-client from keptJsCount, and wipes on HELMX_CLEAN_DIST=1', (t) => {
    const dir = useTempDir(t, 'helmx-prune-dist-client-')
    const buildInfo = path.join(dir, 'cache/plugins.tsbuildinfo')
    for (const [rel, content] of [
      ['tsconfig.json', JSON.stringify({ compilerOptions: { outDir: 'dist', tsBuildInfoFile: './cache/plugins.tsbuildinfo' } })],
      ['cache/plugins.tsbuildinfo', '{}'],
      ['src/index.ts', 'export const ok = true;\n'],
      ['src/apps/client/index.tsx', 'export const App = () => null;\n'],
      ['dist/index.js', 'export const ok = true;\n'],
      ['dist/apps/client/index.tsx', 'valid'],
      ['dist/apps/dist-client/manifest.json', '{}'],
      ['dist/apps/dist-client/index.abc123.mjs', 'export {};'],
      ['dist/apps/dist-client/index.abc123.mjs.gz', 'gz'],
      ['dist/ghost/dist-client/manifest.json', '{}'],
      ['dist/ghost/dist-client/index.dead.mjs', 'stale'],
    ] as const) {
      writeFixtureFile(dir, rel, content)
    }
    const pruned = pruneDist({ pkgRoot: dir, preserveClients: true, env: {} })
    assert.equal(pruned.mode, 'pruned')
    assert.deepEqual(pruned.removedFiles.sort(), ['ghost/dist-client/index.dead.mjs', 'ghost/dist-client/manifest.json'])
    assert.ok(existsSync(path.join(dir, 'dist/apps/dist-client/manifest.json')) && !existsSync(path.join(dir, 'dist/ghost')) && existsSync(buildInfo))

    rmSync(path.join(dir, 'dist/index.js'))
    pruneDist({ pkgRoot: dir, preserveClients: true, env: {} })
    assert.equal(existsSync(buildInfo), false)

    writeFixtureFile(dir, 'cache/plugins.tsbuildinfo', '{}')
    const wiped = pruneDist({ pkgRoot: dir, preserveClients: true, env: { HELMX_CLEAN_DIST: '1' } })
    assert.ok(wiped.mode === 'wiped' && !existsSync(path.join(dir, 'dist')) && !existsSync(buildInfo))
  })

  test('build-web cache hit skips vite; source/public/workspace/output changes and force flags invalidate', async (t) => {
    const { runWebBuild, extractIndexAssetPaths } = await buildWebModPromise
    const root = useTempDir(t, 'helmx-build-web-')
    const webRoot = path.join(root, 'packages/web')
    const distDir = path.join(webRoot, 'dist')
    const cacheFile = path.join(root, 'node_modules/.cache/helmx-build/web-build-fingerprint.json')

    assert.deepEqual(
      extractIndexAssetPaths('<link rel="icon" href="/favicon.svg?v=1"><script src="/assets/index-123.js"></script><a href="https://example.com/x"></a>'),
      ['assets/index-123.js', 'favicon.svg'],
    )
    for (const [base, rel, txt] of [
      [root, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n'],
      [root, 'packages/protocol/package.json', '{"name":"@helmx/protocol"}'],
      [root, 'packages/protocol/src/browser.ts', 'export const p = 1;\n'],
      [root, 'packages/plugin-client/package.json', '{"name":"@helmx/plugin-client"}'],
      [root, 'packages/plugin-client/src/index.ts', 'export const sdk = 1;\n'],
      [webRoot, 'package.json', '{"name":"@helmx/web"}'],
      [webRoot, 'tsconfig.json', '{}'],
      [webRoot, 'vite.config.ts', 'export default {};\n'],
      [webRoot, 'index.html', '<html><head></head><body><div id="root"></div></body></html>'],
      [webRoot, 'src/main.tsx', 'export const app = "v1";\n'],
      [webRoot, 'public/sw.js', 'self.addEventListener("fetch", () => {});\n'],
      [webRoot, 'public/favicon.svg', '<svg></svg>\n'],
    ] as const) {
      writeFixtureFile(base, rel, txt)
    }

    let viteRuns = 0
    const run = (extra: { env?: NodeJS.ProcessEnv; argv?: string[] } = {}) =>
      runWebBuild({
        pkgRoot: webRoot, repoRoot: root, distDir, cacheFile, env: extra.env ?? {}, argv: extra.argv ?? [], quiet: true,
        runVite: async () => {
          viteRuns += 1
          rmSync(distDir, { recursive: true, force: true })
          writeFixtureFile(distDir, 'index.html', '<!doctype html><html><head><link rel="icon" href="/favicon.svg"><script type="module" src="/assets/index-aaa.js"></script></head><body></body></html>')
          writeFixtureFile(distDir, 'assets/index-aaa.js', `console.log("run-${viteRuns}");\n`)
          writeFixtureFile(distDir, 'assets/lazy-bbb.js', 'export const lazy = 1;\n')
          writeFixtureFile(distDir, 'sw.js', readFileSync(path.join(webRoot, 'public/sw.js'), 'utf8'))
          writeFixtureFile(distDir, 'favicon.svg', readFileSync(path.join(webRoot, 'public/favicon.svg'), 'utf8'))
        },
      })

    assert.deepEqual({ st: (await run()).status, n: viteRuns }, { st: 'built', n: 1 })
    assert.deepEqual({ st: (await run()).status, n: viteRuns }, { st: 'cached', n: 1 })
    const mutations: Array<() => Promise<BuildWebResult>> = [
      () => { writeFixtureFile(webRoot, 'src/main.tsx', 'export const app = "v2";\n'); return run() },
      () => { writeFixtureFile(webRoot, 'public/sw.js', 'self.addEventListener("fetch", () => { /* v2 */ });\n'); return run() },
      () => { writeFixtureFile(root, 'packages/protocol/src/browser.ts', 'export const p = 2;\n'); return run() },
      () => { rmSync(path.join(distDir, 'assets/index-aaa.js')); return run() },
      () => { rmSync(path.join(distDir, 'assets/lazy-bbb.js')); return run() },
      () => run({ env: { HELMX_CLEAN_DIST: '1' } }),
      () => run({ argv: ['--force'] }),
    ]
    let expectedRuns = 1
    for (const step of mutations) {
      expectedRuns += 1
      assert.deepEqual({ st: (await step()).status, n: viteRuns }, { st: 'built', n: expectedRuns })
    }
  })
})
