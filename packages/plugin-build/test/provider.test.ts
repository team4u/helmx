import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { assertModuleRefShape, clientNpmRootsOf } from '@helmx/protocol'
import { useTempDir } from '@helmx/test-kit/node'
import {
  clearClientCompilerMemoryCache,
  compilePluginClientModule,
  createPluginBuildProvider,
  safeDirName,
  safeFileName,
  transformBackendTs,
} from '../src/index.js'
import { assertRejectsHelmx, assertThrowsHelmx, readJson, writeFiles, writeJson } from './helpers/plugin-fixtures.js'

test('transformBackendTs, compileClientModule port, and protocol contract helpers', async (t) => {
  const workDir = useTempDir(t, 'helmx-plugin-build-')

  const tsOut = transformBackendTs({ source: 'export const x: number = 1;\nimport { join } from "node:path";\nexport { join };', file: join(workDir, 'a.ts'), kind: 'ts' })
  assert.match(tsOut, /\bx\s*=\s*1/)
  assert.match(tsOut, /node:path/)

  const tsxOut = transformBackendTs({ source: 'export const El = () => <div>hi</div>;', file: join(workDir, 'b.tsx'), kind: 'tsx' })
  assert.match(tsxOut, /react\/jsx-runtime/)
  assert.match(tsxOut, /jsx/)

  assert.throws(
    () => transformBackendTs({ source: 'export const = ;', file: join(workDir, 'bad.ts'), kind: 'ts' }),
    (err: unknown) => {
      const errors = (err as { errors?: Array<{ location?: { line: number; column: number } }> }).errors
      return Array.isArray(errors) && errors.length > 0 && Boolean(errors[0]!.location)
    },
  )

  const clientRoot = join(workDir, 'client')
  writeFiles(clientRoot, { 'index.tsx': 'export const v = 41;\n' })
  const provider = createPluginBuildProvider()
  const first = await provider.compileClientModule({ pluginId: 'test:port', clientRoot, moduleRef: 'index.tsx', cacheDir: workDir, npmRoots: [] })
  assert.ok(first.code.length > 0 && first.contentHash.length > 0 && first.exports.includes('v') && (first.gzipped?.byteLength ?? 0) > 0)

  const second = await createPluginBuildProvider().compileClientModule({ pluginId: 'test:port', clientRoot, moduleRef: 'index.tsx', cacheDir: workDir, npmRoots: [] })
  assert.equal(second.contentHash, first.contentHash)
  assert.equal(second.code, first.code)

  await assertRejectsHelmx(() => provider.compileClientModule({ pluginId: 'test:port-shape', clientRoot, moduleRef: '../escape.tsx', cacheDir: workDir, npmRoots: [] }), 'invalid_client_module')
  assertThrowsHelmx(() => assertModuleRefShape('p', 'a/../b.tsx'), 'invalid_client_module')
  assert.doesNotThrow(() => assertModuleRefShape('p', 'a/b.tsx'))
  assert.deepEqual(
    clientNpmRootsOf({ 'chart.js': '/pkgs/a', 'date-fns': '/pkgs/a', react: '/pkgs/b' }).map((r) => [r.packageRoot, [...r.specifiers].sort()]),
    [['/pkgs/a', ['chart.js', 'date-fns']], ['/pkgs/b', ['react']]],
  )
})

test('concurrent compilePluginClientModule safely shares cache directory without temp residue', async (t) => {
  const workDir = useTempDir(t, 'helmx-plugin-build-conc-')
  clearClientCompilerMemoryCache()
  const clientRoot = join(workDir, 'concurrent-client')
  const sharedCacheDir = join(workDir, 'shared-cache')
  writeFiles(clientRoot, { 'dep.ts': 'export const label = "concurrent-ok";\n', 'index.tsx': 'import { label } from "./dep.js";\nexport const value = label;\n' })

  const firstWave = await Promise.all([
    compilePluginClientModule('test:concurrent-a', clientRoot, 'index.tsx', sharedCacheDir),
    compilePluginClientModule('test:concurrent-a', clientRoot, 'index.tsx', sharedCacheDir),
    compilePluginClientModule('test:concurrent-a', clientRoot, 'index.tsx', sharedCacheDir),
    compilePluginClientModule('test:concurrent-b', clientRoot, 'index.tsx', sharedCacheDir),
  ])
  for (const res of firstWave) {
    assert.ok(res.code.includes('concurrent-ok') && res.exports.includes('value'))
    assert.equal(res.contentHash, firstWave[0]!.contentHash)
  }
  assert.equal(firstWave[1]!.code, firstWave[0]!.code)
  assert.equal(firstWave[2]!.code, firstWave[0]!.code)

  const baseName = safeFileName('index.tsx')
  for (const pluginId of ['test:concurrent-a', 'test:concurrent-b']) {
    const stagingDir = join(sharedCacheDir, 'plugin-staging', safeDirName(pluginId))
    assert.equal(readdirSync(stagingDir).some((f) => f.includes('.tmp-')), false)
    const list = readJson<{ contentHash: string }>(join(stagingDir, `${baseName}.deps.json`))
    assert.equal(list.contentHash, firstWave[0]!.contentHash)
    const artifactDir = join(stagingDir, baseName)
    const manifest = readJson<{ modules: Record<string, { contentHash: string }> }>(join(artifactDir, 'manifest.json'))
    assert.equal(manifest.modules['index.tsx']!.contentHash, list.contentHash)
    assert.ok(existsSync(join(artifactDir, `${baseName}.${list.contentHash}.mjs`)))
  }

  clearClientCompilerMemoryCache()
  const secondWave = await Promise.all([
    compilePluginClientModule('test:concurrent-a', clientRoot, 'index.tsx', sharedCacheDir),
    compilePluginClientModule('test:concurrent-a', clientRoot, 'index.tsx', sharedCacheDir),
    compilePluginClientModule('test:concurrent-b', clientRoot, 'index.tsx', sharedCacheDir),
  ])
  for (const res of secondWave) {
    assert.equal(res.contentHash, firstWave[0]!.contentHash)
    assert.equal(res.code, firstWave[0]!.code)
  }
  clearClientCompilerMemoryCache()
})

test('client-cache: missing stat skip, traversal containment, atomic republish under lock-free reads, pruning, and LRU eviction', async (t) => {
  const { DEPS_LIST_VERSION, lookupMemoryCache, readCachedResult, recordMemoryCache } = await import('../src/client-cache.js')
  const workDir = useTempDir(t, 'helmx-plugin-build-cache-')
  clearClientCompilerMemoryCache()
  const clientRoot = join(workDir, 'cache-hardening')
  const cacheDir = join(workDir, 'cache-store')
  writeFiles(clientRoot, { 'lazy.ts': 'export const ans = 1;\n', 'index.tsx': 'export const load = async () => (await import("./lazy.js")).ans;\n' })
  // The deps list records the compiler's real clientRoot (`realpathSync.native`); on Windows that expands `os.tmpdir()`'s 8.3 short name.
  const clientRootReal = realpathSync.native(clientRoot)

  const first = await compilePluginClientModule('test:mem-skip', clientRoot, 'index.tsx', cacheDir)
  recordMemoryCache('missing-mem-key', clientRoot, { version: DEPS_LIST_VERSION, module: 'index.tsx', root: clientRoot, contentHash: first.contentHash, dependencies: [{ path: 'missing-dep.ts', sha256: 'abc' }] }, first)
  assert.equal(lookupMemoryCache('missing-mem-key'), undefined)

  const stagingDir = join(cacheDir, 'plugin-staging', safeDirName('test:mem-skip'))
  const baseName = safeFileName('index.tsx')
  const depsPath = join(stagingDir, `${baseName}.deps.json`)
  const validDeps = readJson(depsPath)
  const artifactDir = join(stagingDir, baseName)
  const artifactManifestPath = join(artifactDir, 'manifest.json')
  const validArtifactManifest = readFileSync(artifactManifestPath, 'utf8')

  writeJson(depsPath, { ...validDeps, contentHash: '../evil' })
  assert.equal(readCachedResult(stagingDir, depsPath, clientRootReal, 'index.tsx', []), undefined)
  writeJson(depsPath, { ...validDeps, dependencies: [{ path: '../outside.ts', sha256: '00' }] })
  assert.equal(readCachedResult(stagingDir, depsPath, clientRootReal, 'index.tsx', []), undefined)
  writeJson(depsPath, validDeps)
  const parsedManifest = JSON.parse(validArtifactManifest) as { modules: Record<string, Record<string, unknown>> }
  writeJson(artifactManifestPath, { ...parsedManifest, modules: { 'index.tsx': { ...parsedManifest.modules['index.tsx'], chunks: ['../evil.js'] } } })
  assert.equal(readCachedResult(stagingDir, depsPath, clientRootReal, 'index.tsx', []), undefined)

  writeFileSync(artifactManifestPath, validArtifactManifest)
  clearClientCompilerMemoryCache()
  const hit = readCachedResult(stagingDir, depsPath, clientRootReal, 'index.tsx', [])!
  const chunkName = Object.keys(hit.result.chunks ?? {})[0]!
  const chunkPath = join(artifactDir, `${baseName}.${first.contentHash}.chunk.${chunkName}`)
  rmSync(chunkPath)
  assertThrowsHelmx(() => hit.result.chunks![chunkName], 'client_chunk_not_found')
  clearClientCompilerMemoryCache()
  assert.equal(readCachedResult(stagingDir, depsPath, clientRootReal, 'index.tsx', []), undefined)

  const entryPath = join(artifactDir, `${baseName}.${first.contentHash}.mjs`)
  const inodeBefore = statSync(entryPath).ino
  const rebuilt = await compilePluginClientModule('test:mem-skip', clientRoot, 'index.tsx', cacheDir)
  assert.equal(rebuilt.contentHash, first.contentHash)
  assert.equal(rebuilt.code, first.code)
  if (process.platform !== 'win32') assert.notEqual(statSync(entryPath).ino, inodeBefore)
  clearClientCompilerMemoryCache()
  assert.equal(readCachedResult(stagingDir, depsPath, clientRootReal, 'index.tsx', [])?.result.chunks![chunkName]!.code, first.chunks![chunkName]!.code)

  // Concurrent lock-free observer during 5 republications
  const expected = new Map(readdirSync(artifactDir).filter((n) => n !== 'manifest.json').map((n) => [n, readFileSync(join(artifactDir, n))] as const))
  let observing = true
  let observedReads = 0
  const observer = (async () => {
    while (observing) {
      for (const [name, bytes] of expected) {
        try {
          const cur = readFileSync(join(artifactDir, name))
          observedReads += 1
          assert.ok(cur.equals(bytes), `partial artifact "${name}" (${cur.length}/${bytes.length})`)
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
        }
      }
      await new Promise<void>((r) => setImmediate(r))
    }
  })()
  try {
    for (let round = 0; round < 5; round += 1) {
      rmSync(chunkPath)
      clearClientCompilerMemoryCache()
      assert.equal((await compilePluginClientModule('test:mem-skip', clientRoot, 'index.tsx', cacheDir)).contentHash, first.contentHash)
    }
  } finally {
    observing = false
    await observer
  }
  assert.ok(observedReads > 0)

  // Source change prunes superseded artifacts
  writeFileSync(join(clientRoot, 'index.tsx'), 'export const load = async () => (await import("./lazy.js")).ans + 1;\n')
  const second = await compilePluginClientModule('test:mem-skip', clientRoot, 'index.tsx', cacheDir)
  assert.notEqual(second.contentHash, first.contentHash)
  assert.deepEqual(readdirSync(artifactDir).filter((f) => f.endsWith('.mjs')), [`${baseName}.${second.contentHash}.mjs`])
  assert.deepEqual(readdirSync(stagingDir).filter((f) => f !== `${baseName}.deps.json` && !f.endsWith('.compile.lock')).sort(), [baseName])

  // Memory cache LRU eviction (> 128)
  clearClientCompilerMemoryCache()
  writeFileSync(join(clientRoot, 'lru.ts'), 'export const k = 1;\n')
  const lruList = { version: DEPS_LIST_VERSION as typeof DEPS_LIST_VERSION, module: 'lru.ts', root: clientRoot, contentHash: first.contentHash, dependencies: [{ path: 'lru.ts', sha256: 'abc' }] }
  for (let i = 0; i < 140; i += 1) recordMemoryCache(`lru-key-${i}`, clientRoot, lruList, first)
  assert.equal(lookupMemoryCache('lru-key-0'), undefined)
  assert.ok(lookupMemoryCache('lru-key-139') !== undefined)
  clearClientCompilerMemoryCache()
})
