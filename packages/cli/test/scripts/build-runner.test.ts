/**
 * Unit tests for scripts/lib/prune-dist.mjs, scripts/lib/test-sharding.mjs,
 * scripts/lib/test-timings.mjs, scripts/lib/test-concurrency.mjs, and scripts/lib/tsx-cache-hygiene.mjs.
 *
 * Covers incremental pruneDist (preserving valid artifacts, trimming stale files and
 * empty directories, mirroring/trimming plugin client assets), full cleanup on --force /
 * HELMX_CLEAN_DIST=1 with tsbuildinfo removal, 4-pool AST classification (pure / dom-shared /
 * node-shared / isolated, pragma opt-out, `@test-pool` directive, scoped unhandledRejection,
 * process.kill(pid, 0) probe, regex .exec exemption), mtime/size + helper-fingerprint AST disk
 * cache, auto-recorded timing
 * EMA store and unified-ms LPT weighting, concurrent 4-pool scheduling with zero serial pure
 * barrier, and tsx / V8 compile-cache pruning.
 *
 * Subprocess-facing coverage lives in sibling files so the suite can schedule them in parallel:
 * build-runner-shard-worker.test.ts (shard-worker subprocesses), build-runner-test-suites.test.ts
 * (test-suites.mjs subprocesses), build-runner-build-verify.test.ts (build / typecheck / verify
 * entry scripts) and build-runner-runtime.test.ts (worker runtime, process supervisor, tiers).
 *
 * Runner: node:test; every test sets an explicit timeout: 60_000.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript'
import { pruneDist, resolveTsBuildInfoFile, runCleanDistCli } from '../../../../scripts/lib/prune-dist.mjs'
import {
  analyzeTestSourcePurity,
  balanceShardsLpt,
  classifyTestFilePool,
  loadPurityCache,
  planFourPoolSchedule,
  pruneStalePurityCache,
  requiresNativeProcessIsolation,
  savePurityCache,
  shouldDisableSharding,
} from '../../../../scripts/lib/test-sharding.mjs'
import {
  createTestWeightFn,
  emptyTestTimingsStore,
  estimateFallbackDurationMs,
  loadTestTimings,
  mergeTestTimings,
  pruneStaleTestTimings,
  saveTestTimings,
} from '../../../../scripts/lib/test-timings.mjs'
import {
  explicitTestConcurrency,
  resolveTestConcurrency,
  withDefaultTestConcurrency,
} from '../../../../scripts/lib/test-concurrency.mjs'
import {
  DEFAULT_MAX_TSX_PIPE_AGE_MS,
  pruneTsxCacheIfBloated,
  pruneV8CompileCacheIfBloated,
} from '../../../../scripts/lib/tsx-cache-hygiene.mjs'
import {
  readCasJson,
  resolveGitCommonDir,
  resolveSharedCasRoot,
  restoreDirectoryFromCas,
  restoreFileFromCas,
  saveDirectoryToCas,
  saveFileToCas,
  writeCasJson,
} from '../../../../scripts/lib/shared-cas.mjs'
import {
  acquireWorktreeRunnerBudget,
  scaleBudgetForActivePeers,
} from '../../../../scripts/lib/worktree-concurrency.mjs'

function touch(root: string, rel: string, content = ''): string {
  const abs = path.join(root, rel)
  mkdirSync(path.dirname(abs), { recursive: true })
  writeFileSync(abs, content)
  return abs
}

test('pruneDist: preserves valid artifacts and prunes orphaned artifacts, stale files, and empty directories', { timeout: 60_000 }, () => {
  const pkgRoot = mkdtempSync(path.join(tmpdir(), 'helmx-prune-dist-'))
  try {
    touch(pkgRoot, 'tsconfig.json', JSON.stringify({
      compilerOptions: { outDir: 'dist', tsBuildInfoFile: './cache/pkg.tsbuildinfo' },
    }))
    const buildInfo = resolveTsBuildInfoFile(pkgRoot)
    assert.ok(buildInfo?.endsWith(path.join('cache', 'pkg.tsbuildinfo')))
    touch(pkgRoot, 'cache/pkg.tsbuildinfo', '{}')

    // Valid sources and full artifact sets (including .tsx / .mts / .cts)
    touch(pkgRoot, 'src/index.ts', 'export const a = 1')
    touch(pkgRoot, 'src/ui.tsx', 'export const UI = () => null')
    touch(pkgRoot, 'src/mod.mts', 'export const m = 1')
    touch(pkgRoot, 'src/cjs.cts', 'export const c = 1')

    for (const rel of [
      'dist/index.js',
      'dist/index.js.map',
      'dist/index.d.ts',
      'dist/index.d.ts.map',
      'dist/ui.js',
      'dist/ui.d.ts',
      'dist/mod.mjs',
      'dist/mod.d.mts',
      'dist/mod.mjs.map',
      'dist/mod.d.mts.map',
      'dist/cjs.cjs',
      'dist/cjs.d.cts',
    ]) {
      touch(pkgRoot, rel, 'valid')
    }

    // Leftover artifacts from deleted sources + old split-package layout (e.g., kernel/dist/main.js, app.js, builtin-plugins/*) + unknown artifacts
    for (const stale of [
      'dist/stale-dummy.js',
      'dist/main.js',
      'dist/main.d.ts',
      'dist/main.js.map',
      'dist/main.d.ts.map',
      'dist/app.js',
      'dist/builtin-plugins/old.js',
      'dist/builtin-plugins/nested/ghost.d.ts',
      'dist/random-notes.txt',
    ]) {
      touch(pkgRoot, stale, 'stale')
    }

    const res = pruneDist({ pkgRoot, env: {} })
    assert.equal(res.mode, 'pruned')
    assert.equal(res.removedFiles.length, 9)

    for (const kept of [
      'dist/index.js',
      'dist/index.d.ts',
      'dist/index.js.map',
      'dist/index.d.ts.map',
      'dist/ui.js',
      'dist/mod.mjs',
      'dist/mod.d.mts',
      'dist/cjs.cjs',
      'dist/cjs.d.cts',
    ]) {
      assert.ok(existsSync(path.join(pkgRoot, kept)), `valid artifact must not be deleted: ${kept}`)
    }
    for (const gone of [
      'dist/stale-dummy.js',
      'dist/main.js',
      'dist/app.js',
      'dist/builtin-plugins',
      'dist/random-notes.txt',
    ]) {
      assert.ok(!existsSync(path.join(pkgRoot, gone)), `stale artifact or empty directory must be deleted: ${gone}`)
    }
    assert.ok(existsSync(buildInfo!), 'must retain tsbuildinfo to preserve incremental builds when not forced and valid artifacts remain')
  } finally {
    rmSync(pkgRoot, { recursive: true, force: true })
  }
})

test('pruneDist(preserveClients): mirrors src/<name>/client/** assets and deletes removed or mistakenly compiled client files', { timeout: 60_000 }, () => {
  const pkgRoot = mkdtempSync(path.join(tmpdir(), 'helmx-prune-clients-'))
  try {
    touch(pkgRoot, 'src/index.ts', 'export {}')
    touch(pkgRoot, 'src/apps/client/index.tsx', 'export default function App() {}')
    touch(pkgRoot, 'src/apps/client/styles.css', '.a {}')

    touch(pkgRoot, 'dist/index.js', '')
    touch(pkgRoot, 'dist/apps/client/index.tsx', 'valid')
    touch(pkgRoot, 'dist/apps/client/styles.css', 'valid')
    touch(pkgRoot, 'dist/apps/client/removed.tsx', 'stale client file')
    touch(pkgRoot, 'dist/apps/client/index.js', 'stray compiled file inside client')
    touch(pkgRoot, 'dist/ghost-plugin/client/index.tsx', 'removed plugin client')

    const res = pruneDist({ pkgRoot, preserveClients: true, env: {} })
    assert.equal(res.mode, 'pruned')
    assert.deepEqual(res.removedFiles.sort(), [
      'apps/client/index.js',
      'apps/client/removed.tsx',
      'ghost-plugin/client/index.tsx',
    ])
    assert.ok(existsSync(path.join(pkgRoot, 'dist/apps/client/index.tsx')))
    assert.ok(existsSync(path.join(pkgRoot, 'dist/apps/client/styles.css')))
    assert.ok(!existsSync(path.join(pkgRoot, 'dist/ghost-plugin')))
  } finally {
    rmSync(pkgRoot, { recursive: true, force: true })
  }
})

test('pruneDist: --force / HELMX_CLEAN_DIST=1 and empty dist always clear tsbuildinfo to prevent tsc incremental skips', { timeout: 60_000 }, () => {
  const pkgRoot = mkdtempSync(path.join(tmpdir(), 'helmx-prune-force-'))
  try {
    touch(pkgRoot, 'tsconfig.json', JSON.stringify({
      compilerOptions: { outDir: 'dist', tsBuildInfoFile: './cache/pkg.tsbuildinfo' },
    }))
    const buildInfo = resolveTsBuildInfoFile(pkgRoot)!

    // 1. Full wipe via HELMX_CLEAN_DIST=1
    touch(pkgRoot, 'src/a.ts', 'export const a = 1')
    touch(pkgRoot, 'dist/a.js', 'compiled')
    touch(pkgRoot, 'cache/pkg.tsbuildinfo', '{}')
    const rEnv = pruneDist({ pkgRoot, env: { HELMX_CLEAN_DIST: '1' } })
    assert.equal(rEnv.mode, 'wiped')
    assert.ok(!existsSync(path.join(pkgRoot, 'dist')))
    assert.ok(!existsSync(buildInfo), 'forced wipe must remove tsbuildinfo')

    // 2. Full wipe via --force CLI flag
    touch(pkgRoot, 'dist/a.js', 'compiled')
    touch(pkgRoot, 'cache/pkg.tsbuildinfo', '{}')
    const rCli = runCleanDistCli(pkgRoot, ['--force'])
    assert.equal(rCli.mode, 'wiped')
    assert.ok(!existsSync(path.join(pkgRoot, 'dist')))
    assert.ok(!existsSync(buildInfo))

    // 3. Automatically clears tsbuildinfo when dist ends up empty (only stale files remained)
    touch(pkgRoot, 'dist/stale.js', 'only stale')
    touch(pkgRoot, 'cache/pkg.tsbuildinfo', '{}')
    const rEmpty = pruneDist({ pkgRoot, env: {} })
    assert.equal(rEmpty.mode, 'pruned')
    assert.ok(!existsSync(buildInfo), 'must clear tsbuildinfo when no valid JS artifacts remain after pruning')
  } finally {
    rmSync(pkgRoot, { recursive: true, force: true })
  }
})

test('test-sharding: AST purity check allows in-memory unit tests and isolates DOM/env/child-process/file-write/timer/mutation patterns', { timeout: 60_000 }, () => {
  const pure = analyzeTestSourcePurity(
    ts,
    'pure.test.ts',
    `import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { Window } from 'happy-dom'
import type { KernelRuntime } from '@helmx/kernel'
const PATH_VAL = process.env['PATH']
test('ok', { timeout: 60_000 }, () => {
  const obj = { window: 1, document: 'text' }
  assert.equal(obj.window, 1)
  void readFileSync
  void PATH_VAL
})`,
  )
  assert.equal(pure.pure, true, `expected pure test to pass, actual reasons: ${pure.reasons.join(', ')}`)

  const cases: Array<[string, string]> = [
    ['happy-dom import', `import { GlobalRegistrator } from '@happy-dom/global-registrator'\nGlobalRegistrator.register()`],
    ['react-dom/client', `import { createRoot } from 'react-dom/client'\nvoid createRoot`],
    ['parenthesized globalThis assertion', `import * as React from 'react'\n;(globalThis as Record<string, unknown>).React = React`],
    ['document/window access', `const el = document.createElement('div')\nwindow.history.back()\nvoid el`],
    ['process.env[] write and delete', `process.env['FOO'] = '1'\ndelete process.env['FOO']`],
    ['process.env assignment', `process.env = {} as NodeJS.ProcessEnv`],
    ['process.stdin/chdir', `process.chdir('/tmp')\nprocess.stdin.resume()`],
    ['spawn / child_process', `import { spawn } from 'node:child_process'\nspawn('echo', ['hi'])`],
    ['aliased fs write import', `import { writeFileSync as wf } from 'node:fs'\nwf('a', 'b')`],
    ['http createServer / listen', `import http from 'node:http'\nhttp.createServer().listen(0)`],
    ['node:sqlite import + DatabaseSync', `import { DatabaseSync } from 'node:sqlite'\nnew DatabaseSync(':memory:')`],
    ['timer overrides and t.mock.timers', `test('x', { timeout: 60_000 }, (t) => { t.mock.timers.enable({ apis: ['setTimeout'] }) })`],
    ['Object.assign mutating an imported object', `import { cfg } from '../src/cfg.js'\nObject.assign(cfg, { a: 1 })`],
  ]

  for (const [label, code] of cases) {
    const r = analyzeTestSourcePurity(ts, 'bad.test.ts', code)
    assert.equal(r.pure, false, `${label} must be classified as impure`)
    assert.ok(r.reasons.length > 0, `${label} must report a non-empty reason`)
  }
})

test('test concurrency: defaults to eight workers, honors explicit overrides, and rejects invalid values', { timeout: 60_000 }, () => {
  assert.equal(resolveTestConcurrency(undefined, 16), 8)
  assert.equal(resolveTestConcurrency(undefined, 2), 2)
  assert.equal(resolveTestConcurrency('7', 16), 7)
  assert.equal(explicitTestConcurrency([]), undefined)
  assert.equal(explicitTestConcurrency(['--test-concurrency=9']), 9)
  assert.equal(explicitTestConcurrency(['--test-concurrency', '6']), 6)
  assert.deepEqual(withDefaultTestConcurrency(['foo.test.ts'], 4), ['--test-concurrency=4', 'foo.test.ts'])
  assert.deepEqual(withDefaultTestConcurrency(['--test-concurrency=6', 'foo.test.ts'], 4), ['--test-concurrency=6', 'foo.test.ts'])
  assert.throws(() => resolveTestConcurrency('0', 16), /positive integer/)
  assert.throws(() => explicitTestConcurrency(['--test-concurrency=bad']), /positive integer/)
})

test('shared-cas: resolves git common dir across linked worktrees, isolates restored copies, detects corruption, and enforces LRU cap', { timeout: 60_000 }, () => {
  const root = mkdtempSync(path.join(tmpdir(), 'helmx-shared-cas-'))
  try {
    // Non-git dir returns null
    const plainDir = path.join(root, 'plain')
    mkdirSync(plainDir, { recursive: true })
    assert.equal(resolveGitCommonDir(plainDir), null)
    assert.equal(resolveSharedCasRoot(plainDir, {}), null)

    // Main repo + linked worktree share the same git common dir
    const mainRepo = path.join(root, 'main')
    const commonGit = path.join(mainRepo, '.git')
    const wtGitDir = path.join(commonGit, 'worktrees', 'wt1')
    mkdirSync(wtGitDir, { recursive: true })
    writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n')
    const linkedWt = path.join(root, 'wt1')
    mkdirSync(linkedWt, { recursive: true })
    writeFileSync(path.join(linkedWt, '.git'), `gitdir: ${wtGitDir}\n`)

    assert.equal(resolveGitCommonDir(mainRepo), commonGit)
    assert.equal(resolveGitCommonDir(linkedWt), commonGit)
    assert.equal(resolveSharedCasRoot(mainRepo, {}), resolveSharedCasRoot(linkedWt, {}))
    assert.equal(resolveSharedCasRoot(mainRepo, { HELMX_SHARED_CAS: '0' }), null)

    const casRoot = resolveSharedCasRoot(mainRepo, {})
    assert.ok(casRoot !== null)

    // Directory save + restore + inode isolation on overwrite
    const srcDir = path.join(root, 'src-art')
    touch(srcDir, 'nested/a.js', 'export const v = 1;\n')
    assert.equal(saveDirectoryToCas({ casRoot, namespace: 'dir-ns', key: 'k1', srcDir, maxEntries: 2 }), true)
    const dstDir = path.join(root, 'dst-art')
    const restoredDir = restoreDirectoryFromCas({ casRoot, namespace: 'dir-ns', key: 'k1', destDir: dstDir })
    assert.ok(restoredDir !== null)
    assert.equal(restoredDir.files.length, 1)
    // Mutating restored file in worktree must NOT mutate CAS payload
    writeFileSync(path.join(dstDir, 'nested/a.js'), 'MUTATED\n')
    const dstDir2 = path.join(root, 'dst-art-2')
    assert.ok(restoreDirectoryFromCas({ casRoot, namespace: 'dir-ns', key: 'k1', destDir: dstDir2 }) !== null)
    assert.equal(
      readFileSync(path.join(dstDir2, 'nested/a.js'), 'utf8'),
      'export const v = 1;\n',
    )

    // File save + SHA-256 tamper detection
    const srcFile = touch(root, 'single.js', 'console.log("ok")\n')
    assert.equal(saveFileToCas({ casRoot, namespace: 'file-ns', key: 'f1', srcFile, extra: { n: 7 } }), true)
    const dstFile = path.join(root, 'out-single.js')
    const restoredFile = restoreFileFromCas({ casRoot, namespace: 'file-ns', key: 'f1', destFile: dstFile })
    assert.equal(restoredFile?.extra.n, 7)
    // Corrupt cached payload -> restore returns null
    writeFileSync(path.join(casRoot, 'file-ns', 'f1', 'payload.bin'), 'CORRUPTED')
    assert.equal(restoreFileFromCas({ casRoot, namespace: 'file-ns', key: 'f1', destFile: dstFile }), null)

    // JSON round-trip & bounded LRU pruning (maxEntries = 2)
    assert.equal(writeCasJson({ casRoot, namespace: 'json-ns', key: 'j1', value: { a: 1 }, maxEntries: 2 }), true)
    utimesSync(path.join(casRoot, 'json-ns', 'j1.json'), new Date(1000), new Date(1000))
    assert.equal(writeCasJson({ casRoot, namespace: 'json-ns', key: 'j2', value: { a: 2 }, maxEntries: 2 }), true)
    utimesSync(path.join(casRoot, 'json-ns', 'j2.json'), new Date(2000), new Date(2000))
    assert.equal(writeCasJson({ casRoot, namespace: 'json-ns', key: 'j3', value: { a: 3 }, maxEntries: 2 }), true)
    assert.equal(readCasJson({ casRoot, namespace: 'json-ns', key: 'j1' }), null)
    assert.deepEqual(readCasJson({ casRoot, namespace: 'json-ns', key: 'j3' }), { a: 3 })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('worktree-concurrency: scales budget across live sibling runners, prunes dead PIDs, and avoids nested deadlock', { timeout: 60_000 }, () => {
  assert.equal(scaleBudgetForActivePeers(8, 1), 8)
  assert.equal(scaleBudgetForActivePeers(8, 2), 4)
  assert.equal(scaleBudgetForActivePeers(8, 4), 2)
  assert.equal(scaleBudgetForActivePeers(8, 10, 2), 2)

  const root = mkdtempSync(path.join(tmpdir(), 'helmx-wt-conc-'))
  try {
    const cacheRoot = path.join(root, 'cache')
    const alive = new Set([1001, 2002, 3003, 4004])
    const isAlive = (p: number) => alive.has(p)

    // Stale dead-PID lease is pruned automatically
    touch(cacheRoot, 'active-runners/test-suites-9999.json', JSON.stringify({ pid: 9999, ppid: 1, kind: 'test-suites' }))

    const lease1 = acquireWorktreeRunnerBudget({
      repoRoot: root,
      kind: 'test-suites',
      baseBudget: 8,
      cacheRoot,
      pid: 1001,
      ppid: 1,
      isAlive,
    })
    assert.equal(lease1.activePeers, 1)
    assert.equal(lease1.budget, 8)
    assert.equal(lease1.nested, false)

    // Second sibling worktree smoothly divides budget 8 -> 4
    const lease2 = acquireWorktreeRunnerBudget({
      repoRoot: root,
      kind: 'test-suites',
      baseBudget: 8,
      cacheRoot,
      pid: 2002,
      ppid: 1,
      isAlive,
    })
    assert.equal(lease2.activePeers, 2)
    assert.equal(lease2.budget, 4)
    assert.equal(lease2.nested, false)

    // Nested meta-test runner (ppid === 1001) does NOT double-count as a third peer and never blocks
    const nested = acquireWorktreeRunnerBudget({
      repoRoot: root,
      kind: 'test-suites',
      baseBudget: 8,
      minBudget: 2,
      cacheRoot,
      pid: 3003,
      ppid: 1001,
      isAlive,
    })
    assert.equal(nested.nested, true)
    assert.equal(nested.activePeers, 2)
    assert.equal(nested.budget, 2)

    // Explicit override keeps caller's requested budget
    const explicit = acquireWorktreeRunnerBudget({
      repoRoot: root,
      kind: 'test-suites',
      baseBudget: 6,
      explicitOverride: true,
      cacheRoot,
      pid: 4004,
      ppid: 1,
      isAlive,
    })
    assert.equal(explicit.budget, 6)

    nested.release()
    explicit.release()
    lease2.release()
    lease1.release()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('test-sharding: recursive helper tracing (with cycle guard), flag fallback conditions, and balanced LPT sharding', { timeout: 60_000 }, () => {
  const root = mkdtempSync(path.join(tmpdir(), 'helmx-shard-disk-'))
  try {
    const pureTest = touch(root, 'packages/a/test/pure.test.ts', `import test from 'node:test'\nimport { helper } from './helpers/pure-helper.js'\ntest('p', { timeout: 60_000 }, () => { void helper })`)
    touch(root, 'packages/a/test/helpers/pure-helper.ts', `import { other } from './cycle.js'\nexport const helper = () => other`)
    touch(root, 'packages/a/test/helpers/cycle.ts', `import { helper } from './pure-helper.js'\nexport const other = () => helper`)

    const impureViaHelper = touch(root, 'packages/a/test/via-helper.test.ts', `import test from 'node:test'\nimport { mount } from './helpers/dom-helper.js'\ntest('d', { timeout: 60_000 }, () => { mount() })`)
    touch(root, 'packages/a/test/helpers/dom-helper.ts', `export const mount = () => { (globalThis as Record<string, unknown>).x = 1 }`)

    assert.equal(classifyTestFilePool(ts, pureTest).pure, true)
    const impureRes = classifyTestFilePool(ts, impureViaHelper)
    assert.equal(impureRes.pure, false)
    assert.ok(impureRes.reasons.some((r) => r.includes('globalThis')))

    // shouldDisableSharding
    assert.equal(shouldDisableSharding([]), false)
    assert.equal(shouldDisableSharding(['--test-only']), true)
    assert.equal(shouldDisableSharding(['--test-isolation=none']), true)
    assert.equal(shouldDisableSharding(['--test-reporter=tap']), true)
    assert.equal(shouldDisableSharding(['--test-name-pattern=foo']), true)
    assert.equal(shouldDisableSharding(['--test-skip-pattern=foo']), true)
    assert.equal(shouldDisableSharding(['--test-timeout=5000']), true)
    assert.equal(shouldDisableSharding(['--experimental-test-coverage']), true)
    assert.equal(shouldDisableSharding(['-t', 'foo']), true)

    // balanceShardsLpt packs the pure files into even buckets without duplicates or omissions:
    // weights 100..1800 sum to 17100, so each of the 3 buckets must carry exactly 5700.
    const files = Array.from({ length: 18 }, (_, i) => {
      const rel = `packages/a/test/p${i}.test.ts`
      touch(root, rel, `import test from 'node:test'\ntest('${i}', { timeout: 60_000 }, () => {})`)
      return rel
    })
    const impureRel = path.relative(root, impureViaHelper)
    const classified = [...files, impureRel].map((rel) => classifyTestFilePool(ts, path.join(root, rel)))
    assert.equal(classified.filter((r) => r.pure).length, 18)
    assert.equal(classified.filter((r) => !r.pure).length, 1, 'the helper-touching file stays out of the pure shards')
    const weights = new Map(files.map((f, i) => [f, (i + 1) * 100]))
    const buckets = balanceShardsLpt(files, 3, (rel) => weights.get(rel) ?? 0)
    assert.deepEqual(buckets.map((b) => b.weight), [5700, 5700, 5700])
    const flattened = buckets.flatMap((b) => b.files)
    assert.equal(flattened.length, 18)
    assert.equal(new Set(flattened).size, 18)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('test-sharding: 4-pool classifier separates pure, dom-shared, node-shared, and isolated accurately', { timeout: 60_000 }, () => {
  // pure: read-only fs, env reads, RegExp variable .exec(), domain .fork()/.open(), bare local open(), read-only globalThis.fetch
  const pureRes = analyzeTestSourcePurity(
    ts,
    'pure.test.ts',
    `import test from 'node:test'
import { readFileSync } from 'node:fs'
import * as fsx from 'node:fs'
const tagRe = /foo/g
const api = { fork: () => 1, open: () => 2 }
const f = globalThis.fetch
function open() {}
test('ok', { timeout: 60_000 }, () => {
  void tagRe.exec('foo')
  void api.fork()
  void api.open()
  open()
  void fsx.readFileSync
  void readFileSync
  void f
})`,
  )
  assert.equal(pureRes.pool, 'pure', `expected pure, got ${pureRes.pool} (${pureRes.reasons.join(', ')})`)
  assert.equal(pureRes.pure, true)

  // dom-shared: happy-dom, React DOM, Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT }), client compile, scoped unhandledRejection, restored console overrides
  const domCases: Array<[string, string]> = [
    ['happy-dom register + document', `import { GlobalRegistrator } from '@happy-dom/global-registrator'\nGlobalRegistrator.register()\ndocument.createElement('div')`],
    ['React SSR globalThis.React', `import * as React from 'react'\nObject.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })`],
    ['dom + plugin-build client compile + scoped unhandledRejection', `import { GlobalRegistrator } from '@happy-dom/global-registrator'\nimport { compilePluginClientModule } from '@helmx/plugin-build'\nimport { mkdirSync } from 'node:fs'\nGlobalRegistrator.register()\nmkdirSync('/tmp/x')\nconst fn = () => {}\nprocess.on('unhandledRejection', fn)\nprocess.off('unhandledRejection', fn)\nvoid compilePluginClientModule`],
    ['dom + console.error override', `import { GlobalRegistrator } from '@happy-dom/global-registrator'\nGlobalRegistrator.register()\nconsole.error = () => {}`],
  ]
  for (const [label, code] of domCases) {
    const r = analyzeTestSourcePurity(ts, 'dom.test.tsx', code)
    assert.equal(r.pool, 'dom-shared', `${label}: expected dom-shared, got ${r.pool} (${r.reasons.join(', ')})`)
    assert.equal(r.pure, false)
  }

  // node-shared: temp dirs, SQLite, HTTP/net (import and createServer/listen call names),
  // fs-namespace open/openSync, subprocess, env.exec(), process.kill(pid, 0) /
  // child-PID process.kill(child.pid, sig), per-key process.env, mock.method (t.mock / named import),
  // console.error/warn/log override, globalThis.fetch override, scoped unhandledRejection
  const nodeCases: Array<[string, string]> = [
    ['fs temp dir writes', `import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'\nconst d = mkdtempSync('x')\nwriteFileSync(d, '1')\nrmSync(d)`],
    ['SQLite + HTTP server', `import { DatabaseSync } from 'node:sqlite'\nimport http from 'node:http'\nnew DatabaseSync(':memory:')\nhttp.createServer().listen(0)`],
    ['server API call names without backend import', `const make = () => ({ listen: () => {} })\nmake().listen(0)\ncreateServer()`],
    ['fs namespace open/openSync only', `import * as fs from 'node:fs'\nimport * as fsp from 'node:fs/promises'\nfs.openSync('a', 'r')\nvoid fsp.open`],
    ['env.exec + read-only liveness probe', `async function run(env: { exec: (c: string) => void }, pid: number) { env.exec('echo hi'); process.kill(pid, 0) }`],
    ['scoped unhandledRejection cleanup + fs', `import { mkdirSync } from 'node:fs'\nmkdirSync('x')\nconst onU = () => {}\nprocess.on('unhandledRejection', onU)\ntry {} finally { process.off('unhandledRejection', onU) }`],
    ['per-key process.env assign and delete', `process.env.FOO = 'bar'\ndelete process.env.FOO`],
    ['mock.method (named import)', `import { mock } from 'node:test'\nmock.method(console, 'log', () => {})`],
    ['t.mock.method (TestContext)', `test('x', { timeout: 60_000 }, (t) => { t.mock.method(console, 'log', () => {}) })`],
    ['console.error override', `console.error = () => {}`],
    ['globalThis.fetch override', `globalThis.fetch = (async () => new Response('ok')) as typeof fetch`],
    ['positive child-PID process.kill', `function stop(child: { pid?: number }) { process.kill(child.pid!, 'SIGTERM') }`],
  ]
  for (const [label, code] of nodeCases) {
    const r = analyzeTestSourcePurity(ts, 'node.test.ts', code)
    assert.equal(r.pool, 'node-shared', `${label}: expected node-shared, got ${r.pool} (${r.reasons.join(', ')})`)
    assert.equal(r.pure, false)
  }

  // isolated: pragma override, whole process.env replacement, chdir/stdin/stderr, self/PGID process.kill,
  // unpaired process.on, unregister, mock.timers (TestContext and named import), worker_threads,
  // DOM+backend mix, non-DOM globalThis write
  const isoCases: Array<[string, string]> = [
    ['pragma opt-out', `// @test-isolation: process\nimport test from 'node:test'\ntest('x', { timeout: 60_000 }, () => {})`],
    ['block-comment pragma opt-out', `/*\n * @test-isolation: process\n */\nimport test from 'node:test'\ntest('x', { timeout: 60_000 }, () => {})`],
    ['whole process.env replacement', `process.env = {} as NodeJS.ProcessEnv`],
    ['self process.kill(process.pid)', `process.kill(process.pid, 'SIGTERM')`],
    ['negative PGID process.kill(-child.pid)', `function killGroup(child: { pid: number }) { process.kill(-child.pid, 'SIGKILL') }`],
    ['aliased negative PGID process.kill', `function killGroup(child: { pid: number }) { const pgid = -child.pid; process.kill(pgid, 'SIGKILL') }`],
    ['zero PGID process.kill(0)', `process.kill(0, 'SIGTERM')`],
    ['unpaired process.on', `process.on('SIGTERM', () => {})`],
    ['unpaired process.on unhandledRejection', `process.on('unhandledRejection', () => {})`],
    ['GlobalRegistrator.unregister', `import { GlobalRegistrator } from '@happy-dom/global-registrator'\nGlobalRegistrator.register()\nGlobalRegistrator.unregister()`],
    ['mock.timers (TestContext)', `test('x', { timeout: 60_000 }, (t) => { t.mock.timers.enable() })`],
    ['mock.timers (named import)', `import { mock } from 'node:test'\nmock.timers.enable()`],
    ['worker_threads', `import { Worker } from 'node:worker_threads'\nnew Worker('')`],
    ['DOM mixed with server API', `import { GlobalRegistrator } from '@happy-dom/global-registrator'\nGlobalRegistrator.register()\nhttp.createServer().listen(0)`],
    ['delete globalThis.window', `delete (globalThis as Record<string, unknown>).window`],
    ['non-DOM globalThis write', `(globalThis as Record<string, unknown>).myGlobal = 42`],
    ['imported binding mutation', `import { timings } from '../src/t.js'\nObject.assign(timings, { ms: 1 })`],
  ]
  for (const [label, code] of isoCases) {
    const r = analyzeTestSourcePurity(ts, 'iso.test.ts', code)
    assert.equal(r.pool, 'isolated', `${label}: expected isolated, got ${r.pool} (${r.reasons.join(', ')})`)
    assert.equal(r.pure, false)
  }

  // requiresNativeProcessIsolation keeps --test-isolation=process for pragma/self-signal files only
  assert.equal(requiresNativeProcessIsolation(['pragma:test-isolation:process']), true)
  assert.equal(requiresNativeProcessIsolation(['process.kill:self']), true)
  assert.equal(requiresNativeProcessIsolation(['process.on']), true)
  assert.equal(requiresNativeProcessIsolation(['process.kill']), false)
  assert.equal(requiresNativeProcessIsolation(['mock.timers']), false)
  assert.ok(
    analyzeTestSourcePurity(ts, 'self-kill.test.ts', `process.kill(process.pid, 'SIGTERM')`).reasons.includes('process.kill:self'),
    'self-signaling process.kill(process.pid) must tag process.kill:self',
  )

  // Pragma text embedded inside string literals after imports must NOT force isolation (rescuing build-runner.test.ts itself)
  const selfClassification = classifyTestFilePool(ts, fileURLToPath(import.meta.url))
  assert.equal(
    selfClassification.pool,
    'node-shared',
    `build-runner.test.ts must classify as node-shared rather than isolated (${selfClassification.reasons.join(', ')})`,
  )
})

test('test-sharding: @test-pool directive declares a signal static analysis cannot see, never relaxes, and rejects malformed values', { timeout: 60_000 }, () => {
  const pureBody = `import test from 'node:test'\ntest('x', { timeout: 60_000 }, () => {})`
  const cases: Array<[string, string, string]> = [
    ['line comment node-shared', `// @test-pool: node-shared\n${pureBody}`, 'node-shared'],
    ['block comment node-shared', `/* @test-pool: node-shared */\n${pureBody}`, 'node-shared'],
    ['doc block node-shared', `/**\n * @test-pool: node-shared\n */\n${pureBody}`, 'node-shared'],
    ['node-shared never relaxes an isolated signal', `// @test-pool: node-shared\n${pureBody}\nprocess.exit(0)`, 'isolated'],
    ['isolated', `// @test-pool: isolated\n${pureBody}`, 'isolated'],
    ['dom-shared', `// @test-pool: dom-shared\n${pureBody}`, 'dom-shared'],
    ['DOM plus node-shared annotation mixes to isolated', `// @test-pool: node-shared\nimport { GlobalRegistrator } from '@happy-dom/global-registrator'\nGlobalRegistrator.register()`, 'isolated'],
    ['product API imported via ../src (not followed by the classifier)', `// @test-pool: node-shared\nimport { createHelmx } from '../../hub/src/app.js'\ncreateHelmx({})`, 'node-shared'],
    ['only the leading header counts', `import test from 'node:test'\nconst fixture = '// @test-pool: isolated'\ntest('x', { timeout: 60_000 }, () => { void fixture })`, 'pure'],
  ]
  for (const [label, code, expected] of cases) {
    const r = analyzeTestSourcePurity(ts, 'directive.test.ts', code)
    assert.equal(r.pool, expected, `${label}: expected ${expected}, got ${r.pool} (${r.reasons.join(', ')})`)
  }
  const annotated = analyzeTestSourcePurity(ts, 'directive.test.ts', `// @test-pool: node-shared\n${pureBody}`)
  assert.deepEqual(annotated.nodeBackendReasons, ['annotation:test-pool:node-shared'])
  assert.deepEqual(annotated.reasons, ['annotation:test-pool:node-shared'])
  assert.equal(annotated.pure, false)
  const isolatedByDirective = analyzeTestSourcePurity(ts, 'directive.test.ts', `// @test-pool: isolated\n${pureBody}`)
  assert.deepEqual(isolatedByDirective.strictIsolatedReasons, ['annotation:test-pool:isolated'])
  // A directive alone still runs as a dedicated single-file process under --test-isolation=none.
  assert.equal(requiresNativeProcessIsolation(isolatedByDirective.reasons), false)

  // Malformed values fail loudly: `pure` would relax static analysis and a typo must not isolate silently.
  for (const [label, code, got] of [
    ['pure is not declarable', `// @test-pool: pure\n${pureBody}`, 'pure'],
    ['typo', `// @test-pool: node-shard\n${pureBody}`, 'node-shard'],
    ['missing value', `// @test-pool:\n${pureBody}`, ''],
  ] as const) {
    assert.throws(
      () => analyzeTestSourcePurity(ts, 'bad-pool.test.ts', code),
      (err: unknown) =>
        err instanceof Error &&
        err.message === `[test-sharding] bad-pool.test.ts: @test-pool only adds a signal; expected dom-shared | node-shared | isolated, got "${got}"`,
      `${label} must be rejected with the file path and the allowed pools`,
    )
  }

  // A directive in a resolved relative helper propagates to every test file importing it.
  const root = mkdtempSync(path.join(tmpdir(), 'helmx-pool-directive-'))
  try {
    touch(root, 'packages/a/test/helpers/backend-host.ts', `// @test-pool: node-shared\nexport const host = () => 1\n`)
    const viaHelper = touch(
      root,
      'packages/a/test/via-directive.test.ts',
      `import test from 'node:test'\nimport { host } from './helpers/backend-host.js'\ntest('x', { timeout: 60_000 }, () => { void host })`,
    )
    const r = classifyTestFilePool(ts, viaHelper)
    assert.equal(r.pool, 'node-shared', viaHelper)
    assert.deepEqual(r.reasons, ['annotation:test-pool:node-shared'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('test-sharding: AST cache skips TypeScript on warm hit and invalidates when test file or helper changes', { timeout: 60_000 }, () => {
  const root = mkdtempSync(path.join(tmpdir(), 'helmx-ast-cache-'))
  try {
    const helperPath = touch(root, 'packages/a/test/helpers/h.ts', `export const noop = () => 1\n`)
    const testPath = touch(
      root,
      'packages/a/test/sample.test.ts',
      `import test from 'node:test'\nimport { noop } from './helpers/h.js'\ntest('ok', { timeout: 60_000 }, () => { void noop })\n`,
    )
    const cachePath = path.join(root, 'node_modules', '.cache', 'purity.json')

    // 1. Cold miss populates cache
    const cache1 = loadPurityCache(cachePath)
    let tsLoads = 0
    const getTs = () => {
      tsLoads += 1
      return ts
    }
    const r1 = classifyTestFilePool(null, testPath, { repoRoot: root, cache: cache1, getTs })
    assert.equal(r1.pool, 'pure')
    assert.equal(r1.cacheHit, false)
    assert.equal(tsLoads, 1)
    assert.equal(savePurityCache(cachePath, cache1), true)

    // 2. Warm hit never invokes getTs
    const cache2 = loadPurityCache(cachePath)
    const r2 = classifyTestFilePool(null, testPath, {
      repoRoot: root,
      cache: cache2,
      getTs: () => {
        throw new Error('getTs must not be invoked on warm AST cache hit')
      },
    })
    assert.equal(r2.pool, 'pure')
    assert.equal(r2.cacheHit, true)

    // 3. Modifying the relative helper invalidates cache even when test file mtime/size is unchanged
    writeFileSync(helperPath, `import { mkdtempSync } from 'node:fs'\nexport const noop = () => mkdtempSync('x')\n`)
    const bump = new Date(Date.now() + 5000)
    utimesSync(helperPath, bump, bump)
    const r3 = classifyTestFilePool(null, testPath, { repoRoot: root, cache: cache2, getTs })
    assert.equal(r3.cacheHit, false, 'helper edit must invalidate cached classification')
    assert.equal(r3.pool, 'node-shared')

    // 4. Adding pragma to test file invalidates cache and moves it to isolated
    writeFileSync(
      testPath,
      `// @test-isolation: process\nimport test from 'node:test'\nimport { noop } from './helpers/h.js'\ntest('ok', { timeout: 60_000 }, () => { void noop })\n`,
    )
    const bump2 = new Date(Date.now() + 10_000)
    utimesSync(testPath, bump2, bump2)
    const r4 = classifyTestFilePool(null, testPath, { repoRoot: root, cache: cache2, getTs })
    assert.equal(r4.cacheHit, false)
    assert.equal(r4.pool, 'isolated')

    // 5. Pruning drops deleted files while keeping existing entries from other suites intact
    const siblingPath = path.join(root, 'packages', 'b', 'test', 'other-suite.test.ts')
    mkdirSync(path.dirname(siblingPath), { recursive: true })
    writeFileSync(siblingPath, `import test from 'node:test'\ntest('b', { timeout: 60_000 }, () => {})\n`)
    classifyTestFilePool(null, siblingPath, { repoRoot: root, cache: cache2, getTs })
    cache2.entries['packages/a/test/deleted.test.ts'] = cache2.entries['packages/a/test/sample.test.ts']!
    const { cache: prunedCache, pruned } = pruneStalePurityCache(cache2, root)
    assert.equal(pruned, 1)
    assert.equal('packages/a/test/deleted.test.ts' in prunedCache.entries, false)
    assert.equal('packages/a/test/sample.test.ts' in prunedCache.entries, true)
    assert.equal('packages/b/test/other-suite.test.ts' in prunedCache.entries, true)

    // 6. Corrupt or wrong-schema cache falls back safely
    writeFileSync(cachePath, '{not-json')
    assert.deepEqual(loadPurityCache(cachePath).entries, {})
    writeFileSync(cachePath, JSON.stringify({ schemaVersion: 999, entries: { a: {} } }))
    assert.deepEqual(loadPurityCache(cachePath).entries, {})
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('test-timings: loads, merges EMA durations, persists atomically, and shares unified ms scale with fallback', { timeout: 60_000 }, () => {
  const root = mkdtempSync(path.join(tmpdir(), 'helmx-timings-'))
  try {
    const cachePath = path.join(root, 'node_modules', '.cache', 'timings.json')
    assert.deepEqual(loadTestTimings(cachePath), emptyTestTimingsStore())

    const s1 = mergeTestTimings(
      emptyTestTimingsStore(),
      {
        'packages/a/test/fast.test.ts': 40,
        'packages/a/test/slow.test.ts': 10_000,
        'packages/a/test/bad.test.ts': -5,
        'packages/a/test/nan.test.ts': Number.NaN,
      },
      { now: 1000 },
    )
    assert.equal(s1.files['packages/a/test/fast.test.ts']?.durationMs, 40)
    assert.equal(s1.files['packages/a/test/slow.test.ts']?.durationMs, 10_000)
    assert.equal(s1.files['packages/a/test/bad.test.ts'], undefined)
    assert.equal(s1.files['packages/a/test/nan.test.ts'], undefined)

    // Second observation blends via EMA (alpha = 0.65 -> round(10000*0.35 + 20000*0.65) = 16500)
    const s2 = mergeTestTimings(s1, { 'packages/a/test/slow.test.ts': 20_000 }, { alpha: 0.65, now: 2000 })
    assert.equal(s2.files['packages/a/test/slow.test.ts']?.durationMs, 16_500)
    assert.equal(s2.files['packages/a/test/slow.test.ts']?.runs, 2)

    assert.equal(saveTestTimings(cachePath, s2), true)
    const loaded = loadTestTimings(cachePath)
    assert.equal(loaded.files['packages/a/test/slow.test.ts']?.durationMs, 16_500)

    const swarmFile = touch(root, 'packages/plugins/test/swarm.integration.test.ts', 'x'.repeat(4000))
    const smallFile = touch(root, 'packages/protocol/test/tiny.test.ts', 'x'.repeat(400))
    const { weightFn, recordedCount } = createTestWeightFn({ repoRoot: root, timings: loaded })
    assert.equal(weightFn('packages/a/test/slow.test.ts'), 16_500)
    assert.ok(
      estimateFallbackDurationMs(root, path.relative(root, swarmFile)) >
        estimateFallbackDurationMs(root, path.relative(root, smallFile)),
      'fallback ms heuristic must rank swarm above tiny files on the same ms scale',
    )
    assert.equal(recordedCount(['packages/a/test/slow.test.ts', path.relative(root, smallFile)]), 1)

    // pruneStaleTestTimings drops deleted files while preserving existing files across suites
    touch(root, 'packages/a/test/slow.test.ts', 'export {}')
    const pruned = pruneStaleTestTimings(loaded, root)
    assert.equal(pruned.files['packages/a/test/slow.test.ts']?.durationMs, 16_500)
    assert.equal(pruned.files['packages/a/test/fast.test.ts'], undefined, 'non-existent test file timing must be pruned')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('planFourPoolSchedule: creates concurrent permits=1 shards across all 4 pools with zero serial pure barrier', { timeout: 60_000 }, () => {
  const root = mkdtempSync(path.join(tmpdir(), 'helmx-4pool-plan-'))
  try {
    const files: string[] = []
    const weights = new Map<string, number>()

    for (let i = 0; i < 10; i += 1) {
      const rel = `packages/protocol/test/p${i}.test.ts`
      touch(root, rel, `import test from 'node:test'\ntest('p${i}', { timeout: 60_000 }, () => {})`)
      files.push(rel)
      weights.set(rel, 100)
    }
    for (let i = 0; i < 6; i += 1) {
      const rel = `packages/web/test/d${i}.test.tsx`
      touch(root, rel, `import { GlobalRegistrator } from '@happy-dom/global-registrator'\nGlobalRegistrator.register()\ndocument.createElement('div')`)
      files.push(rel)
      weights.set(rel, i === 0 ? 11_000 : 800)
    }
    for (let i = 0; i < 6; i += 1) {
      const rel = `packages/kernel/test/n${i}.test.ts`
      touch(root, rel, `import { mkdtempSync } from 'node:fs'\nmkdtempSync('k')`)
      files.push(rel)
      weights.set(rel, i === 0 ? 18_000 : 1_200)
    }
    for (let i = 0; i < 3; i += 1) {
      const rel = `packages/kernel/test/i${i}.test.ts`
      touch(root, rel, `// @test-isolation: process\nimport test from 'node:test'\ntest('i${i}', { timeout: 60_000 }, () => {})`)
      files.push(rel)
      weights.set(rel, i === 0 ? 25_000 : 2_000)
    }

    const cachePath = path.join(root, 'node_modules', '.cache', 'purity.json')
    const schedule = planFourPoolSchedule({
      ts,
      repoRoot: root,
      files,
      workerBudget: 8,
      weightFn: (rel) => weights.get(rel) ?? 100,
      cachePath,
      useCache: true,
    })

    assert.equal(schedule.pools.pure.length, 10)
    assert.equal(schedule.pools['dom-shared'].length, 6)
    assert.equal(schedule.pools['node-shared'].length, 6)
    assert.equal(schedule.pools.isolated.length, 3)
    assert.equal(schedule.processIsolatedFiles.length, 3)

    // Every file appears exactly once across all plans
    const allPlanned = schedule.plans.flatMap((p) => p.files)
    assert.equal(allPlanned.length, files.length)
    assert.equal(new Set(allPlanned).size, files.length)

    // Zero serial pure barrier: every plan has permits=1 and heaviest shard runs first at index 0
    assert.ok(schedule.plans.every((p) => p.permits === 1), 'every shard must cost 1 permit for concurrent multi-pool execution')
    assert.equal(schedule.plans[0]?.files[0], 'packages/kernel/test/i0.test.ts')
    assert.ok(schedule.plans.some((p) => p.pool === 'pure' && p.mode === 'shard-worker'))
    assert.ok(schedule.plans.some((p) => p.pool === 'dom-shared' && p.mode === 'shard-worker'))
    assert.ok(schedule.plans.some((p) => p.pool === 'node-shared' && p.mode === 'shard-worker'))
    assert.ok(schedule.plans.some((p) => p.pool === 'isolated' && p.mode === 'isolated'))

    // Second call hits AST cache 100% without touching TypeScript
    const warm = planFourPoolSchedule({
      getTs: () => {
        throw new Error('must not load TypeScript on warm AST cache hit')
      },
      repoRoot: root,
      files,
      workerBudget: 8,
      weightFn: (rel) => weights.get(rel) ?? 100,
      cachePath,
      useCache: true,
    })
    assert.equal(warm.cacheStats.hits, files.length)
    assert.equal(warm.cacheStats.misses, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('tsx-cache-hygiene: prunes bloated hash cache entries and stale dead .pipe sockets while preserving live sockets', { timeout: 60_000 }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'helmx-tsx-hygiene-'))
  const v8Dir = mkdtempSync(path.join(tmpdir(), 'helmx-v8-hygiene-'))
  try {
    const nowMs = Date.now()
    const hashNames = ['100-aaaa1111', '200-bbbb2222', '300-cccc3333', '400-dddd4444', '500-eeee5555']
    for (const name of hashNames) {
      writeFileSync(path.join(dir, name), name)
    }
    const freshPipe = path.join(dir, '99999.pipe')
    const staleDeadPipe = path.join(dir, '88888.pipe')
    const staleAlivePipe = path.join(dir, '77777.pipe')
    writeFileSync(freshPipe, 'sock-fresh')
    writeFileSync(staleDeadPipe, 'sock-dead')
    writeFileSync(staleAlivePipe, 'sock-alive')
    const staleDate = new Date(nowMs - DEFAULT_MAX_TSX_PIPE_AGE_MS - 60_000)
    utimesSync(staleDeadPipe, staleDate, staleDate)
    utimesSync(staleAlivePipe, staleDate, staleDate)
    writeFileSync(path.join(dir, 'keep-note.txt'), 'keep')

    // Missing directory: returns zeroes without throwing
    const missing = pruneTsxCacheIfBloated({ cacheDir: path.join(dir, 'nonexistent'), maxEntries: 5 })
    assert.equal(missing.total, 0)
    assert.equal(missing.pruned, 0)
    assert.equal(missing.pipesPruned, 0)

    // Windows skips .pipe pruning; below maxEntries preserves hash entries
    const winNoop = pruneTsxCacheIfBloated({
      cacheDir: dir,
      maxEntries: 5,
      nowMs,
      platform: 'win32',
      isPidAlive: (pid) => pid === 77777,
    })
    assert.equal(winNoop.pipesPruned, 0)
    assert.equal(existsSync(staleDeadPipe), true)

    // POSIX at or below hash threshold: prunes stale dead pipe only, preserves fresh & live pipes and hash entries
    const pipePruned = pruneTsxCacheIfBloated({
      cacheDir: dir,
      maxEntries: 5,
      nowMs,
      platform: 'linux',
      isPidAlive: (pid) => pid === 77777,
    })
    assert.equal(pipePruned.total, 5)
    assert.equal(pipePruned.pruned, 0)
    assert.equal(pipePruned.pipesPruned, 1)
    assert.equal(existsSync(staleDeadPipe), false)
    assert.equal(existsSync(staleAlivePipe), true)
    assert.equal(existsSync(freshPipe), true)
    for (const name of hashNames) {
      assert.equal(existsSync(path.join(dir, name)), true)
    }

    // Above hash threshold: unlinks matching hash entries, preserves live/fresh .pipe sockets and non-hash files
    const pruned = pruneTsxCacheIfBloated({
      cacheDir: dir,
      maxEntries: 3,
      nowMs,
      platform: 'linux',
      isPidAlive: (pid) => pid === 77777,
    })
    assert.equal(pruned.total, 5)
    assert.equal(pruned.pruned, 5)
    assert.equal(pruned.pipesPruned, 0)
    for (const name of hashNames) {
      assert.equal(existsSync(path.join(dir, name)), false)
    }
    assert.equal(existsSync(freshPipe), true)
    assert.equal(existsSync(staleAlivePipe), true)
    assert.equal(existsSync(path.join(dir, 'keep-note.txt')), true)

    // v8-compile-cache pruning: cleans hex files across arch subdirs when above maxEntries, keeps staged temp files
    const archDir = path.join(v8Dir, 'v24.12.0-x64-abcd')
    mkdirSync(archDir, { recursive: true })
    for (const hex of ['a1b2c3d4', 'e5f60718', '11223344', '55667788']) {
      writeFileSync(path.join(archDir, hex), hex)
    }
    writeFileSync(path.join(archDir, 'a1b2c3d4.sLR7am'), 'staging')

    const v8Noop = pruneV8CompileCacheIfBloated({ cacheDir: v8Dir, maxEntries: 4 })
    assert.equal(v8Noop.total, 4)
    assert.equal(v8Noop.pruned, 0)

    const v8Pruned = pruneV8CompileCacheIfBloated({ cacheDir: v8Dir, maxEntries: 2 })
    assert.equal(v8Pruned.total, 4)
    assert.equal(v8Pruned.pruned, 4)
    assert.equal(existsSync(path.join(archDir, 'a1b2c3d4.sLR7am')), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(v8Dir, { recursive: true, force: true })
  }
})
