/**
 * Unit tests for scripts/lib/prune-dist.mjs, scripts/lib/test-sharding.mjs,
 * scripts/lib/test-timings.mjs, scripts/lib/test-concurrency.mjs, and scripts/lib/shard-worker.mjs.
 *
 * Covers incremental pruneDist (preserving valid artifacts, trimming stale files and
 * empty directories, mirroring/trimming plugin client assets), full cleanup on --force /
 * HELMX_CLEAN_DIST=1 with tsbuildinfo removal, 4-pool AST classification (pure / dom-shared /
 * node-shared / isolated, pragma opt-out, `@test-pool` directive, scoped unhandledRejection,
 * process.kill(pid, 0) probe, regex .exec exemption), mtime/size + helper-fingerprint AST disk
 * cache, auto-recorded timing
 * EMA store and unified-ms LPT weighting, concurrent 4-pool scheduling with zero serial pure
 * barrier, and persistent shard-worker per-file hook isolation.
 *
 * Runner: node:test; every test sets an explicit timeout: 60_000.
 */
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as ts from 'typescript'
import { pruneDist, resolveTsBuildInfoFile, runCleanDistCli } from '../../../scripts/lib/prune-dist.mjs'
import {
  analyzeTestFilePurity,
  analyzeTestSourcePurity,
  classifyTestFilePool,
  loadPurityCache,
  partitionFilesForSharding,
  planFourPoolSchedule,
  requiresNativeProcessIsolation,
  savePurityCache,
  shouldDisableSharding,
} from '../../../scripts/lib/test-sharding.mjs'
import {
  createTestWeightFn,
  emptyTestTimingsStore,
  estimateFallbackDurationMs,
  loadTestTimings,
  mergeTestTimings,
  pruneStaleTestTimings,
  saveTestTimings,
} from '../../../scripts/lib/test-timings.mjs'
import {
  explicitTestConcurrency,
  resolveTestConcurrency,
  withDefaultTestConcurrency,
} from '../../../scripts/lib/test-concurrency.mjs'
import {
  BuildArgError,
  buildUsageText,
  parseBuildArgs,
  planBuildStages,
} from '../../../scripts/build.mjs'
import {
  parseTypecheckArgs,
  runParallelTypecheck,
  TYPECHECK_TARGETS,
  TypecheckArgError,
  type TypecheckTargetResult,
} from '../../../scripts/typecheck.mjs'
import {
  VerifyArgError,
  parseVerifyArgs,
  planVerifyStages,
  verifyUsageText,
} from '../../../scripts/verify.mjs'
import {
  DEFAULT_MAX_TSX_PIPE_AGE_MS,
  pruneTsxCacheIfBloated,
  pruneV8CompileCacheIfBloated,
} from '../../../scripts/lib/tsx-cache-hygiene.mjs'
import { FULL_TIER_TRIGGERS } from '../../../scripts/lib/workspace-meta.mjs'
import {
  buildTestWorkerEnv,
  createDiagLogger,
  DEFAULT_SUITE_TIMEOUT_MS,
  formatDiag,
  parseSuiteTimeoutMs,
  pnpmFallbackNodePath,
  resolveTsxDirectRunnerArgs,
  SIGNAL_EXIT_CODES,
  suiteTimeoutMs,
} from '../../../scripts/lib/test-runtime.mjs'
import {
  anyGroupAlive,
  buildParentDeathWatchdogScript,
  createParentDeathWatchdog,
  groupAlive,
  SIGNAL_EXIT_CODES as SUPERVISOR_SIGNAL_EXIT_CODES,
  signalToExitCode,
  terminateProcessTree,
  watchDrain,
} from '../../../scripts/lib/process-supervisor.mjs'
import {
  ALL_SUITE_ENTRIES,
  PACKAGE_TIERS,
  SUITES,
  TEST_SUFFIXES,
} from '../../../scripts/lib/test-tiers.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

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

test('test concurrency: defaults to twelve workers, honors explicit overrides, and rejects invalid values', { timeout: 60_000 }, () => {
  assert.equal(resolveTestConcurrency(undefined, 16), 12)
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

test('test-sharding: recursive helper tracing (with cycle guard), flag fallback conditions, and balanced LPT sharding', { timeout: 60_000 }, () => {
  const root = mkdtempSync(path.join(tmpdir(), 'helmx-shard-disk-'))
  try {
    const pureTest = touch(root, 'packages/a/test/pure.test.ts', `import test from 'node:test'\nimport { helper } from './helpers/pure-helper.js'\ntest('p', { timeout: 60_000 }, () => { void helper })`)
    touch(root, 'packages/a/test/helpers/pure-helper.ts', `import { other } from './cycle.js'\nexport const helper = () => other`)
    touch(root, 'packages/a/test/helpers/cycle.ts', `import { helper } from './pure-helper.js'\nexport const other = () => helper`)

    const impureViaHelper = touch(root, 'packages/a/test/via-helper.test.ts', `import test from 'node:test'\nimport { mount } from './helpers/dom-helper.js'\ntest('d', { timeout: 60_000 }, () => { mount() })`)
    touch(root, 'packages/a/test/helpers/dom-helper.ts', `export const mount = () => { (globalThis as Record<string, unknown>).x = 1 }`)

    assert.equal(analyzeTestFilePurity(ts, pureTest).pure, true)
    const impureRes = analyzeTestFilePurity(ts, impureViaHelper)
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

    // partitionFilesForSharding distributes files evenly with LPT without duplicates or omissions
    const files = Array.from({ length: 18 }, (_, i) => {
      const rel = `packages/a/test/p${i}.test.ts`
      touch(root, rel, `import test from 'node:test'\ntest('${i}', { timeout: 60_000 }, () => {})`)
      return rel
    })
    files.push(path.relative(root, impureViaHelper))
    const weights = new Map(files.map((f, i) => [f, (i + 1) * 100]))
    const part = partitionFilesForSharding({
      ts,
      repoRoot: root,
      files,
      cpus: 4,
      filesPerShard: 6,
      weightFn: (rel) => weights.get(rel) ?? 0,
    })
    assert.equal(part.pureFiles.length, 18)
    assert.equal(part.isolatedFiles.length, 1)
    assert.equal(part.shards.length, 3)
    const flattened = part.shards.flat()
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
  const selfClassification = analyzeTestFilePurity(ts, fileURLToPath(import.meta.url))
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
    const r = analyzeTestFilePurity(ts, viaHelper)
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

    // 5. Corrupt or wrong-schema cache falls back safely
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

function runChildAsync(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (d) => { stdout += String(d) })
    child.stderr?.on('data', (d) => { stderr += String(d) })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`child timed out: ${command} ${args.join(' ')}\n${stderr}\n${stdout}`))
    }, 55_000)
    child.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.once('close', (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
}

describe('shard-worker subprocesses', { concurrency: 2, timeout: 60_000 }, () => {
test('shard-worker: isolates bare top-level before/after/afterEach per file and records per-file timings', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'helmx-shard-worker-'))
  try {
    writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}')
    const orderFile = path.join(dir, 'order.log')
    const fileA = path.join(dir, 'a.test.ts')
    const fileB = path.join(dir, 'b.test.ts')
    const filePass = path.join(dir, 'pass.test.ts')
    const fileFail = path.join(dir, 'fail.test.ts')
    const fileSlow = path.join(dir, 'slow.test.ts')
    const manifestPath = path.join(dir, 'manifest.json')
    const timingPath = path.join(dir, 'timings.json')
    const failManifest = path.join(dir, 'manifest-fail.json')
    const failTiming = path.join(dir, 'timings-fail.json')
    const slowManifest = path.join(dir, 'manifest-slow.json')

    writeFileSync(
      fileA,
      `import test, { before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
const log = (s: string) => appendFileSync(${JSON.stringify(orderFile)}, s + '\\n')
before(() => log('A:before'))
afterEach(() => log('A:afterEach'))
after(() => log('A:after'))
test('A1', { timeout: 60_000 }, () => { log('A:test1'); assert.ok(true) })
`,
    )
    writeFileSync(
      fileB,
      `import test, { before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
const log = (s: string) => appendFileSync(${JSON.stringify(orderFile)}, s + '\\n')
before(() => log('B:before'))
afterEach(() => log('B:afterEach'))
after(() => log('B:after'))
test('B1', { timeout: 60_000 }, () => { log('B:test1'); assert.ok(true) })
`,
    )
    writeFileSync(
      filePass,
      `import test from 'node:test'
import assert from 'node:assert/strict'
test('P1', { timeout: 60_000 }, () => { assert.ok(true) })
`,
    )
    writeFileSync(
      fileFail,
      `import test from 'node:test'
import assert from 'node:assert/strict'
test('F1', { timeout: 60_000 }, () => { assert.equal(1, 2) })
`,
    )
    writeFileSync(
      fileSlow,
      `import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
test('S1', { timeout: 60_000 }, async () => { await delay(450) })
`,
    )
    writeFileSync(
      manifestPath,
      JSON.stringify({
        pool: 'node-shared',
        repoRoot: dir,
        files: ['a.test.ts', 'b.test.ts'],
        timingOutputPath: timingPath,
        testTimeoutMs: 20_000,
      }),
    )
    writeFileSync(
      failManifest,
      JSON.stringify({
        pool: 'pure',
        repoRoot: dir,
        files: ['fail.test.ts', 'pass.test.ts'],
        timingOutputPath: failTiming,
        testTimeoutMs: 20_000,
      }),
    )
    writeFileSync(
      slowManifest,
      JSON.stringify({ pool: 'pure', repoRoot: dir, files: ['slow.test.ts'], stallWarnMs: 150 }),
    )

    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const runTestsScript = path.join(repoRoot, 'scripts', 'run-tests.mjs')
    const [res, failRes, slowRes] = await Promise.all([
      runChildAsync(process.execPath, [runTestsScript, '--shard-worker', manifestPath], { cwd: repoRoot, env }),
      runChildAsync(process.execPath, [runTestsScript, '--shard-worker', failManifest], { cwd: repoRoot, env }),
      runChildAsync(process.execPath, [runTestsScript, '--shard-worker', slowManifest], { cwd: repoRoot, env }),
    ])

    assert.equal(res.status, 0, `shard-worker failed: stderr=${res.stderr}\nstdout=${res.stdout}`)

    // Progress diagnostics land on stderr: a boot line, then one line per file in execution order,
    // and no stall warnings on a healthy run. In CI the last "[shard-worker] file i/N" line is
    // what names the file a silently hung shard was running when run-tests.mjs killed it.
    assert.match(res.stderr, /\[shard-worker\] boot pool=node-shared files=2 pid=\d+/)
    const firstFileLine = res.stderr.indexOf('[shard-worker] file 1/2 a.test.ts')
    const secondFileLine = res.stderr.indexOf('[shard-worker] file 2/2 b.test.ts')
    assert.ok(firstFileLine > 0 && secondFileLine > firstFileLine, `progress lines missing or out of order:\n${res.stderr}`)
    assert.doesNotMatch(res.stderr, /\[shard-worker\] stall:/, 'a healthy shard must not emit stall warnings')

    const order = readFileSync(orderFile, 'utf8').trim().split('\n')
    assert.deepEqual(order, [
      'A:before',
      'A:test1',
      'A:afterEach',
      'A:after',
      'B:before',
      'B:test1',
      'B:afterEach',
      'B:after',
    ])

    const recorded = JSON.parse(readFileSync(timingPath, 'utf8')) as {
      counts: { tests: number; passed: number; failed: number }
      files: Record<string, number>
      success: boolean
    }
    assert.equal(recorded.success, true)
    assert.equal(recorded.counts.tests, 2)
    assert.equal(recorded.counts.passed, 2)
    assert.equal(recorded.counts.failed, 0)
    assert.ok((recorded.files['a.test.ts'] ?? 0) >= 1)
    assert.ok((recorded.files['b.test.ts'] ?? 0) >= 1)

    // Verify failure propagation: a failing first file exits 1 while still executing the second file
    assert.equal(failRes.status, 1, 'shard-worker must exit 1 when any file fails')
    const failRecorded = JSON.parse(readFileSync(failTiming, 'utf8')) as {
      counts: { tests: number; passed: number; failed: number }
      files: Record<string, number>
      success: boolean
    }
    assert.equal(failRecorded.success, false)
    assert.equal(failRecorded.counts.tests, 2)
    assert.equal(failRecorded.counts.passed, 1)
    assert.equal(failRecorded.counts.failed, 1)
    assert.equal(failRecorded.files['fail.test.ts'], undefined, 'failed file durations must not pollute timing cache')
    assert.ok((failRecorded.files['pass.test.ts'] ?? 0) >= 1, 'subsequent passing files still execute and record timings')

    // Stall watchdog: manifest `stallWarnMs` overrides the 120s default; a test that stays silent
    // past the window is named in a warning (repeated while stuck), and the watchdog never keeps
    // the process alive after the file completes.
    assert.equal(slowRes.status, 0, `slow shard-worker failed: stderr=${slowRes.stderr}\nstdout=${slowRes.stdout}`)
    assert.match(
      slowRes.stderr,
      /\[shard-worker\] stall: no test event for \d+ms while running file 1\/1 slow\.test\.ts \(last event: [a-z:]+\)/,
      `stall warning must name the silent file:\n${slowRes.stderr}`,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('shard-worker: restores process.env, mock.method, console.error/warn/log, and globalThis.fetch between sequential files', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'helmx-shard-restore-'))
  try {
    writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}')
    const manifestPath = path.join(dir, 'manifest.json')
    writeFileSync(
      path.join(dir, 'mutator.test.ts'),
      `import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
test('mutates env, mock, console, fetch without restoring', { timeout: 60_000 }, () => {
  process.env.SHARD_RESTORE_LEAKED_KEY = 'leaked'
  process.env.SHARD_RESTORE_ORIG_KEY = 'mutated'
  delete process.env.SHARD_RESTORE_DELETED_KEY
  mock.method(Date, 'now', () => 12345)
  console.error = () => { throw new Error('leaked console.error') }
  console.warn = () => { throw new Error('leaked console.warn') }
  globalThis.fetch = (async () => new Response('leaked')) as typeof fetch
  assert.equal(Date.now(), 12345)
})
`,
    )
    writeFileSync(
      path.join(dir, 'verifier.test.ts'),
      `import test from 'node:test'
import assert from 'node:assert/strict'
test('observes clean env, Date.now, console, and fetch after prior file', { timeout: 60_000 }, () => {
  assert.equal(process.env.SHARD_RESTORE_LEAKED_KEY, undefined)
  assert.equal(process.env.SHARD_RESTORE_ORIG_KEY, 'original')
  assert.equal(process.env.SHARD_RESTORE_DELETED_KEY, 'keepme')
  assert.ok(Date.now() > 1_000_000_000_000, 'mock.restoreAll must restore Date.now')
  assert.doesNotThrow(() => console.error('ok'))
  assert.doesNotThrow(() => console.warn('ok'))
  assert.equal(globalThis.fetch.name, 'fetch')
})
`,
    )
    writeFileSync(
      manifestPath,
      JSON.stringify({
        pool: 'node-shared',
        repoRoot: dir,
        files: ['mutator.test.ts', 'verifier.test.ts'],
        testTimeoutMs: 20_000,
      }),
    )

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SHARD_RESTORE_ORIG_KEY: 'original',
      SHARD_RESTORE_DELETED_KEY: 'keepme',
    }
    delete env.NODE_TEST_CONTEXT
    const res = await runChildAsync(
      process.execPath,
      [path.join(repoRoot, 'scripts', 'run-tests.mjs'), '--skip-cache-hygiene', '--shard-worker', manifestPath],
      { cwd: repoRoot, env },
    )
    assert.equal(res.status, 0, `shard-worker restore test failed:\n${res.stderr}\n${res.stdout}`)

    // Also verify dom-shard-preload restores console.error/warn and globalThis.Notification (descriptor-preserving)
    const domManifestPath = path.join(dir, 'dom-manifest.json')
    writeFileSync(
      path.join(dir, 'dom-mutator.test.ts'),
      `import test from 'node:test'
import assert from 'node:assert/strict'
test('mutates Notification, console.error/warn, and DOM without restoring', { timeout: 60_000 }, () => {
  Object.defineProperty(globalThis, 'Notification', {
    configurable: true,
    writable: true,
    enumerable: true,
    value: class FakeNotification {},
  })
  console.error = () => { throw new Error('leaked dom console.error') }
  console.warn = () => { throw new Error('leaked dom console.warn') }
  document.body.innerHTML = '<div id="leaked">dirty</div>'
  assert.ok('Notification' in globalThis)
})
`,
    )
    writeFileSync(
      path.join(dir, 'dom-verifier.test.ts'),
      `import test from 'node:test'
import assert from 'node:assert/strict'
test('observes clean Notification descriptor, console, and DOM after prior file', { timeout: 60_000 }, () => {
  assert.equal(Object.getOwnPropertyDescriptor(globalThis, 'Notification'), undefined)
  assert.equal(document.body.innerHTML, '')
  assert.doesNotThrow(() => console.error('ok'))
  assert.doesNotThrow(() => console.warn('ok'))
})
`,
    )
    writeFileSync(
      domManifestPath,
      JSON.stringify({
        pool: 'dom-shared',
        repoRoot: dir,
        files: ['dom-mutator.test.ts', 'dom-verifier.test.ts'],
        testTimeoutMs: 20_000,
      }),
    )
    const domRes = await runChildAsync(
      process.execPath,
      [path.join(repoRoot, 'scripts', 'run-tests.mjs'), '--skip-cache-hygiene', '--dom-preload', '--shard-worker', domManifestPath],
      { cwd: repoRoot, env },
    )
    assert.equal(domRes.status, 0, `dom-shard-preload restore test failed:\n${domRes.stderr}\n${domRes.stdout}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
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

test('shard-worker: ipcQueue mode pulls files dynamically over IPC and records per-file timings', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'helmx-shard-ipc-'))
  try {
    writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}')
    const orderFile = path.join(dir, 'ipc-order.log')
    const manifestPath = path.join(dir, 'manifest-ipc.json')
    const timingPath = path.join(dir, 'timings-ipc.json')
    writeFileSync(
      path.join(dir, 'q1.test.ts'),
      `import test from 'node:test'
import { appendFileSync } from 'node:fs'
test('Q1', { timeout: 60_000 }, () => { appendFileSync(${JSON.stringify(orderFile)}, 'q1\\n') })
`,
    )
    writeFileSync(
      path.join(dir, 'q2.test.ts'),
      `import test from 'node:test'
import { appendFileSync } from 'node:fs'
test('Q2', { timeout: 60_000 }, () => { appendFileSync(${JSON.stringify(orderFile)}, 'q2\\n') })
`,
    )
    writeFileSync(
      manifestPath,
      JSON.stringify({
        pool: 'node-shared',
        repoRoot: dir,
        ipcQueue: true,
        timingOutputPath: timingPath,
        testTimeoutMs: 20_000,
      }),
    )

    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const runTestsScript = path.join(repoRoot, 'scripts', 'run-tests.mjs')
    const queue = ['q1.test.ts', 'q2.test.ts']
    let cursor = 0
    const res = await new Promise<{ status: number | null; stderr: string; stdout: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [runTestsScript, '--skip-cache-hygiene', '--shard-worker', manifestPath], {
        cwd: repoRoot,
        env,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      })
      let stdout = ''
      let stderr = ''
      child.stdout?.on('data', (d) => { stdout += String(d) })
      child.stderr?.on('data', (d) => { stderr += String(d) })
      child.on('message', (msg: unknown) => {
        if (!msg || typeof msg !== 'object' || (msg as { type?: string }).type !== 'next' || !child.connected) return
        if (cursor < queue.length) {
          const file = queue[cursor++]!
          child.send({ type: 'run', file, index: cursor, total: queue.length })
        } else {
          child.send({ type: 'done' })
        }
      })
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error(`ipcQueue shard-worker timed out\n${stderr}\n${stdout}`))
      }, 55_000)
      child.once('error', (err) => { clearTimeout(timer); reject(err) })
      child.once('close', (status) => { clearTimeout(timer); resolve({ status, stderr, stdout }) })
    })

    assert.equal(res.status, 0, `ipcQueue shard-worker failed:\n${res.stderr}\n${res.stdout}`)
    assert.match(res.stderr, /\[shard-worker\] boot pool=node-shared mode=ipc pid=\d+/)
    assert.deepEqual(readFileSync(orderFile, 'utf8').trim().split('\n'), ['q1', 'q2'])
    const recorded = JSON.parse(readFileSync(timingPath, 'utf8')) as {
      counts: { tests: number; passed: number; failed: number }
      files: Record<string, number>
      success: boolean
    }
    assert.equal(recorded.success, true)
    assert.equal(recorded.counts.tests, 2)
    assert.equal(recorded.counts.passed, 2)
    assert.equal(recorded.counts.failed, 0)
    assert.ok((recorded.files['q1.test.ts'] ?? 0) >= 1)
    assert.ok((recorded.files['q2.test.ts'] ?? 0) >= 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('test-suites: any pass-through extraArgs falls back to native tsx --test instead of silently dropping flags in shard-worker', { timeout: 60_000 }, () => {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const res = spawnSync(
    process.execPath,
    [path.join(repoRoot, 'scripts', 'test-suites.mjs'), 'unit', '--bogus-unknown-runner-flag'],
    { cwd: repoRoot, env, encoding: 'utf8', timeout: 60_000 },
  )
  assert.notEqual(res.status, 0, 'invalid pass-through CLI flag must fail instead of being dropped')
  assert.ok(
    !res.stderr.includes('concurrent shards'),
    `expected native single-runner fallback when extraArgs is non-empty; stderr=${res.stderr}`,
  )
})

test('scripts/build.mjs: parseBuildArgs & planBuildStages cover full, --skip-payload, --for-typecheck, --unit-deps, --force, and CLI exit 2', { timeout: 60_000 }, () => {
  assert.deepEqual(parseBuildArgs([], {}), { mode: 'full', force: false, quiet: false })
  assert.deepEqual(parseBuildArgs(['--', '--skip-payload', '-f', '-q'], {}), {
    mode: 'skip-payload',
    force: true,
    quiet: true,
  })
  assert.deepEqual(parseBuildArgs([], { HELMX_CLEAN_DIST: '1' }), { mode: 'full', force: true, quiet: false })
  assert.throws(() => parseBuildArgs(['--skip-payload', '--unit-deps'], {}), BuildArgError)
  assert.throws(() => parseBuildArgs(['--bogus'], {}), BuildArgError)

  const fullPlan = planBuildStages({ repoRoot, execPath: '/node', tscBin: '/tsc.js', mode: 'full', force: true })
  assert.deepEqual(fullPlan.cleanPackages, ['protocol', 'env-io', 'node', 'plugin-build', 'kernel', 'plugins', 'hub', 'cli'])
  assert.deepEqual(fullPlan.tscCommand.args, ['/tsc.js', '-b', 'tsconfig.build.json', '--force'])
  assert.ok(fullPlan.webCommand && fullPlan.webCommand.args.includes('--force'))
  assert.deepEqual(fullPlan.postTscCommands.map((c) => c.label), ['copy-plugin-clients', 'generate-sdk-types'])
  assert.ok(fullPlan.payloadCommand && fullPlan.payloadCommand.args.includes('--force'))

  const skipPayloadPlan = planBuildStages({ repoRoot, execPath: '/node', tscBin: '/tsc.js', mode: 'skip-payload' })
  assert.equal(skipPayloadPlan.payloadCommand, null)
  assert.ok(skipPayloadPlan.webCommand)
  assert.deepEqual(skipPayloadPlan.postTscCommands.map((c) => c.label), ['copy-plugin-clients', 'generate-sdk-types'])

  const typecheckPlan = planBuildStages({ repoRoot, execPath: '/node', tscBin: '/tsc.js', mode: 'for-typecheck' })
  assert.deepEqual(typecheckPlan.cleanPackages, ['protocol', 'env-io', 'node', 'plugin-build', 'kernel', 'plugins', 'hub'])
  assert.equal(typecheckPlan.cleanPackages.includes('cli'), false, 'for-typecheck must not touch cli/dist/sdk-types-snapshot.js')
  assert.deepEqual(typecheckPlan.tscCommand.args, ['/tsc.js', '-b', 'packages/hub', 'packages/node'])
  assert.equal(typecheckPlan.webCommand, null)
  assert.equal(typecheckPlan.postTscCommands.length, 1)
  assert.equal(typecheckPlan.payloadCommand, null)

  const unitPlan = planBuildStages({ repoRoot, execPath: '/node', tscBin: '/tsc.js', mode: 'unit-deps' })
  assert.deepEqual(unitPlan.cleanPackages, ['protocol', 'env-io', 'plugin-build', 'kernel'])
  assert.deepEqual(unitPlan.tscCommand.args, ['/tsc.js', '-b', 'packages/plugin-build', 'packages/kernel'])
  assert.equal(unitPlan.webCommand, null)
  assert.equal(unitPlan.postTscCommands.length, 0)
  assert.equal(unitPlan.payloadCommand, null)

  const cliErr = spawnSync(process.execPath, [path.join(repoRoot, 'scripts', 'build.mjs'), '--unknown-flag'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 60_000,
  })
  assert.equal(cliErr.status, 2)
  assert.ok(cliErr.stderr.includes('Unknown argument'))
  assert.ok(buildUsageText().includes('--for-typecheck'))
})

test('scripts/typecheck.mjs & scripts/verify.mjs: TYPECHECK_TARGETS, parseVerifyArgs, planVerifyStages, and CLI exit 2', { timeout: 60_000 }, () => {
  assert.deepEqual(
    TYPECHECK_TARGETS.map((t) => t.project),
    [
      'tsconfig.check.json',
      'tsconfig.scripts.json',
      'packages/ui/tsconfig.json',
      'packages/ui/tsconfig.test.json',
      'packages/plugin-client/tsconfig.json',
      'packages/plugins/tsconfig.client.json',
      'packages/web/tsconfig.json',
      'packages/web/tsconfig.test.json',
    ],
  )
  assert.ok(FULL_TIER_TRIGGERS.has('tsconfig.scripts.json'), 'tsconfig.scripts.json must trigger full-tier checks')
  const scriptsTsconfig = JSON.parse(readFileSync(path.join(repoRoot, 'tsconfig.scripts.json'), 'utf8')) as {
    compilerOptions?: { allowJs?: boolean; checkJs?: boolean; noEmit?: boolean }
    include?: string[]
  }
  assert.equal(scriptsTsconfig.compilerOptions?.allowJs, true)
  assert.equal(scriptsTsconfig.compilerOptions?.checkJs, true)
  assert.equal(scriptsTsconfig.compilerOptions?.noEmit, true)
  assert.ok(scriptsTsconfig.include?.includes('scripts/*.mjs'))
  assert.ok(scriptsTsconfig.include?.includes('scripts/lib/*.mjs'))

  const syntaxCheck = spawnSync(process.execPath, ['--check', path.join(repoRoot, 'scripts', 'web-acceptance.mjs')], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 60_000,
  })
  assert.equal(syntaxCheck.status, 0, `web-acceptance.mjs syntax check failed: ${syntaxCheck.stderr}`)

  assert.deepEqual(parseVerifyArgs([], {}), { force: false, skipTests: false, quiet: false })
  assert.deepEqual(parseVerifyArgs(['--', '-f', '--skip-tests', '-q'], {}), {
    force: true,
    skipTests: true,
    quiet: true,
  })
  assert.deepEqual(parseVerifyArgs([], { HELMX_CLEAN_DIST: '1' }), { force: true, skipTests: false, quiet: false })
  assert.throws(() => parseVerifyArgs(['--bogus'], {}), VerifyArgError)

  const fullVerify = planVerifyStages({ repoRoot, execPath: '/node', tscBin: '/tsc.js', oxlintBin: '/oxlint', force: true })
  assert.equal(fullVerify.buildPlan.mode, 'full')
  assert.equal(fullVerify.buildPlan.force, true)
  assert.deepEqual(fullVerify.lintCommand.args, ['/oxlint'])
  assert.deepEqual(fullVerify.hygieneCommand.args, [path.join(repoRoot, 'scripts', 'check-test-hygiene.mjs')])
  assert.deepEqual(fullVerify.testsCommand?.args, [path.join(repoRoot, 'scripts', 'test-suites.mjs'), 'all'])

  const skipVerify = planVerifyStages({ repoRoot, execPath: '/node', tscBin: '/tsc.js', oxlintBin: '/oxlint', skipTests: true })
  assert.equal(skipVerify.testsCommand, null)

  const cliErr = spawnSync(process.execPath, [path.join(repoRoot, 'scripts', 'verify.mjs'), '--unknown-flag'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 60_000,
  })
  assert.equal(cliErr.status, 2)
  assert.ok(cliErr.stderr.includes('Unknown argument'))
  assert.ok(verifyUsageText().includes('--skip-tests'))
})

test('scripts/typecheck.mjs: content SHA-256 fingerprint cache skips clean reruns, invalidates on edits/adds/errors, and honors force', { timeout: 60_000 }, async () => {
  assert.deepEqual(parseTypecheckArgs([]), { force: false })
  assert.deepEqual(parseTypecheckArgs(['--', '--force']), { force: true })
  assert.deepEqual(parseTypecheckArgs(['-f']), { force: true })
  assert.throws(() => parseTypecheckArgs(['--bogus']), TypecheckArgError)

  const dir = mkdtempSync(path.join(tmpdir(), 'helmx-tc-fp-'))
  const tscBin = createRequire(import.meta.url).resolve('typescript/bin/tsc')
  const cacheRel = path.join('.cache', 'typecheck-fingerprints.json')
  const target = { label: 'fixture', project: 'tsconfig.json' }
  try {
    mkdirSync(path.join(dir, 'src'), { recursive: true })
    writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}\n')
    writeFileSync(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
          incremental: true,
          tsBuildInfoFile: '.cache/test.tsbuildinfo',
        },
        include: ['src/**/*.ts'],
      }),
    )
    writeFileSync(path.join(dir, 'src', 'helper.ts'), 'export const answer: number = 42;\n')
    writeFileSync(path.join(dir, 'src', 'index.ts'), "import { answer } from './helper.js';\nexport const total: number = answer + 1;\n")

    const events1: TypecheckTargetResult[] = []
    const code1 = await runParallelTypecheck({
      repoRoot: dir,
      execPath: process.execPath,
      tscBin,
      targets: [target],
      cachePath: cacheRel,
      handleSignals: false,
      onTargetResult: (r) => events1.push(r),
    })
    assert.equal(code1, 0)
    assert.equal(events1.length, 1)
    assert.equal(events1[0]?.skipped, false)

    const cacheJson1 = JSON.parse(readFileSync(path.join(dir, cacheRel), 'utf8')) as {
      targets: Record<string, { fingerprint: string; files: string[] }>
    }
    const fp1 = cacheJson1.targets.fixture?.fingerprint
    assert.ok(typeof fp1 === 'string' && fp1.length === 64)
    assert.ok(cacheJson1.targets.fixture?.files.includes('src/helper.ts'))

    // Warm hit: intentionally point execPath to a nonexistent binary to prove tsc is never spawned
    const events2: TypecheckTargetResult[] = []
    const code2 = await runParallelTypecheck({
      repoRoot: dir,
      execPath: path.join(dir, 'never-spawned-node'),
      tscBin,
      targets: [target],
      cachePath: cacheRel,
      handleSignals: false,
      onTargetResult: (r) => events2.push(r),
    })
    assert.equal(code2, 0)
    assert.equal(events2[0]?.skipped, true)

    // Modify imported helper file -> fingerprint misses and reruns tsc cleanly
    writeFileSync(path.join(dir, 'src', 'helper.ts'), 'export const answer: number = 43;\n')
    const events3: TypecheckTargetResult[] = []
    const code3 = await runParallelTypecheck({
      repoRoot: dir,
      execPath: process.execPath,
      tscBin,
      targets: [target],
      cachePath: cacheRel,
      handleSignals: false,
      onTargetResult: (r) => events3.push(r),
    })
    assert.equal(code3, 0)
    assert.equal(events3[0]?.skipped, false)
    const cacheJson3 = JSON.parse(readFileSync(path.join(dir, cacheRel), 'utf8')) as {
      targets: Record<string, { fingerprint: string; files: string[] }>
    }
    assert.notEqual(cacheJson3.targets.fixture?.fingerprint, fp1)

    // Add a new matched file -> parsed.fileNames changes -> misses and reruns
    writeFileSync(path.join(dir, 'src', 'extra.ts'), 'export const extra: number = 7;\n')
    const events4: TypecheckTargetResult[] = []
    const code4 = await runParallelTypecheck({
      repoRoot: dir,
      execPath: process.execPath,
      tscBin,
      targets: [target],
      cachePath: cacheRel,
      handleSignals: false,
      onTargetResult: (r) => events4.push(r),
    })
    assert.equal(code4, 0)
    assert.equal(events4[0]?.skipped, false)

    // Type error -> fails non-zero and clears cached fingerprint for that target
    writeFileSync(path.join(dir, 'src', 'extra.ts'), "export const extra: number = 'oops';\n")
    const code5 = await runParallelTypecheck({
      repoRoot: dir,
      execPath: process.execPath,
      tscBin,
      targets: [target],
      cachePath: cacheRel,
      handleSignals: false,
    })
    assert.notEqual(code5, 0)
    const cacheJson5 = JSON.parse(readFileSync(path.join(dir, cacheRel), 'utf8')) as {
      targets: Record<string, unknown>
    }
    assert.equal(cacheJson5.targets.fixture, undefined, 'failed typecheck must purge stale fingerprint')

    // Fix error + repopulate cache, then force: true bypasses warm cache
    writeFileSync(path.join(dir, 'src', 'extra.ts'), 'export const extra: number = 9;\n')
    assert.equal(
      await runParallelTypecheck({
        repoRoot: dir,
        execPath: process.execPath,
        tscBin,
        targets: [target],
        cachePath: cacheRel,
        handleSignals: false,
      }),
      0,
    )
    const eventsForce: TypecheckTargetResult[] = []
    const codeForce = await runParallelTypecheck({
      repoRoot: dir,
      execPath: process.execPath,
      tscBin,
      targets: [target],
      cachePath: cacheRel,
      force: true,
      handleSignals: false,
      onTargetResult: (r) => eventsForce.push(r),
    })
    assert.equal(codeForce, 0)
    assert.equal(eventsForce[0]?.skipped, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('safe-test-assert: compares raw values before sanitizing (no false passes on deep/Date/Map/Set/long-array diffs) and wraps notDeepEqual/notDeepStrictEqual', { timeout: 60_000 }, async () => {
  const preloadUrl = pathToFileURL(path.join(repoRoot, 'scripts', 'lib', 'safe-test-assert.mjs')).href
  await import(preloadUrl)
  const looseAssert: typeof import('node:assert') = (await import('node:assert')).default
  const strictAssert: typeof import('node:assert/strict') = (await import('node:assert/strict')).default
  const { deepStrictEqual: esmDeepStrictEqual, notDeepStrictEqual: esmNotDeepStrictEqual } = await import('node:assert/strict')

  const makeCyclicEl = (id: string): Record<string, unknown> => {
    const fiber: Record<string, unknown> = { memoizedProps: {}, return: null, stateNode: null }
    fiber.child = fiber
    fiber.return = fiber
    fiber.memoizedProps = { items: Array.from({ length: 5000 }, (_, i) => ({ i, parent: fiber })) }
    const el: Record<string, unknown> = {
      nodeType: 1,
      nodeName: 'DIV',
      id,
      className: 'box active',
      __reactFiber$xyz: fiber,
      ownerDocument: null,
    }
    fiber.stateNode = el
    el.ownerDocument = { nodeType: 9, nodeName: '#document', body: el }
    return el
  }

  const el = makeCyclicEl('card')
  const elStructuralClone = makeCyclicEl('card')
  const elOther = makeCyclicEl('other-card')
  const t0 = performance.now()

  // 1. Identical values sharing a cyclic DOM/Fiber reference must pass cleanly.
  const sameA = {
    el,
    nested: { a: { b: { c: 1 } } },
    at: new Date('2026-01-01T00:00:00.000Z'),
    re: /helmx-\d+/gi,
    map: new Map([['k', 1]]),
    set: new Set(['x', 'y']),
    arr: [el, ...Array.from({ length: 140 }, (_, i) => i)],
  }
  const sameB = {
    el,
    nested: { a: { b: { c: 1 } } },
    at: new Date('2026-01-01T00:00:00.000Z'),
    re: /helmx-\d+/gi,
    map: new Map([['k', 1]]),
    set: new Set(['x', 'y']),
    arr: [el, ...Array.from({ length: 140 }, (_, i) => i)],
  }
  looseAssert.deepEqual(sameA, sameB)
  strictAssert.deepStrictEqual(sameA, sameB)

  // 2. Depth > 2 nested plain object difference must fail (never silently pass via depth truncation).
  const deepA = { el, level1: { level2: { level3: 1 } } }
  const deepB = { el, level1: { level2: { level3: 2 } } }
  for (const [fn, op] of [
    [looseAssert.deepEqual, 'deepEqual'],
    [strictAssert.deepStrictEqual, 'deepStrictEqual'],
  ] as const) {
    assert.throws(
      () => fn(deepA, deepB),
      (err: unknown) => {
        assert.ok(err instanceof assert.AssertionError)
        assert.equal(err.operator, op)
        assert.equal((err.actual as Record<string, unknown>).el, '[DOM <div#card.box.active>]')
        return true
      },
    )
  }

  // 3. Date timestamp difference must fail and preserve Date values in sanitized AssertionError.
  const dateA = { el, at: new Date('2026-01-01T00:00:00.000Z') }
  const dateB = { el, at: new Date('2026-01-02T00:00:00.000Z') }
  for (const fn of [looseAssert.deepEqual, strictAssert.deepStrictEqual]) {
    assert.throws(
      () => fn(dateA, dateB),
      (err: unknown) => {
        assert.ok(err instanceof assert.AssertionError)
        const actualAt = (err.actual as { at?: unknown }).at
        const expectedAt = (err.expected as { at?: unknown }).at
        assert.ok(actualAt instanceof Date && actualAt.toISOString() === '2026-01-01T00:00:00.000Z')
        assert.ok(expectedAt instanceof Date && expectedAt.toISOString() === '2026-01-02T00:00:00.000Z')
        return true
      },
    )
  }

  // 4. RegExp difference must fail and preserve RegExp in sanitized AssertionError.
  assert.throws(
    () => strictAssert.deepStrictEqual({ el, re: /alpha/i }, { el, re: /beta/g }),
    (err: unknown) => {
      assert.ok(err instanceof assert.AssertionError)
      const actualRe = (err.actual as { re?: unknown }).re
      assert.ok(actualRe instanceof RegExp && actualRe.source === 'alpha' && actualRe.flags === 'i')
      return true
    },
  )

  // 5. Map difference must fail and preserve sanitized Map entries (also when DOM lives inside a Map).
  const mapA = { el, m: new Map([['k', 1]]) }
  const mapB = { el, m: new Map([['k', 2]]) }
  for (const fn of [looseAssert.deepEqual, strictAssert.deepStrictEqual]) {
    assert.throws(
      () => fn(mapA, mapB),
      (err: unknown) => {
        assert.ok(err instanceof assert.AssertionError)
        const actualM = (err.actual as { m?: unknown }).m
        const expectedM = (err.expected as { m?: unknown }).m
        assert.ok(actualM instanceof Map && actualM.get('k') === 1)
        assert.ok(expectedM instanceof Map && expectedM.get('k') === 2)
        return true
      },
    )
  }
  assert.throws(
    () => strictAssert.deepStrictEqual(new Map([['node', el]]), new Map()),
    (err: unknown) => {
      assert.ok(err instanceof assert.AssertionError)
      assert.ok(err.actual instanceof Map && err.actual.get('node') === '[DOM <div#card.box.active>]')
      return true
    },
  )

  // 6. Set difference must fail and preserve sanitized Set values (also when DOM lives inside a Set).
  const setA = { el, s: new Set(['a', 'b']) }
  const setB = { el, s: new Set(['a', 'c']) }
  for (const fn of [looseAssert.deepEqual, strictAssert.deepStrictEqual]) {
    assert.throws(
      () => fn(setA, setB),
      (err: unknown) => {
        assert.ok(err instanceof assert.AssertionError)
        const actualS = (err.actual as { s?: unknown }).s
        const expectedS = (err.expected as { s?: unknown }).s
        assert.ok(actualS instanceof Set && actualS.has('b'))
        assert.ok(expectedS instanceof Set && expectedS.has('c'))
        return true
      },
    )
  }
  assert.throws(
    () => strictAssert.deepStrictEqual(new Set([el]), new Set()),
    (err: unknown) => {
      assert.ok(err instanceof assert.AssertionError)
      assert.ok(err.actual instanceof Set && err.actual.has('[DOM <div#card.box.active>]'))
      return true
    },
  )

  // 7. Array > 128 items differing past index 128 must fail on both deepEqual and deepStrictEqual.
  const longA = [el, ...Array.from({ length: 140 }, (_, i) => i), 'tail-a']
  const longB = [el, ...Array.from({ length: 140 }, (_, i) => i), 'tail-b']
  for (const fn of [looseAssert.deepEqual, strictAssert.deepStrictEqual]) {
    assert.throws(
      () => fn(longA, longB),
      (err: unknown) => {
        assert.ok(err instanceof assert.AssertionError)
        assert.equal((err.actual as unknown[])[0], '[DOM <div#card.box.active>]')
        return true
      },
    )
  }

  // 8. notDeepEqual / notDeepStrictEqual must fail fast with sanitized AssertionError (including identical ref).
  assert.throws(
    () => strictAssert.notDeepStrictEqual([el], [el]),
    (err: unknown) => {
      assert.ok(err instanceof assert.AssertionError)
      assert.equal(err.operator, 'notDeepStrictEqual')
      assert.deepEqual(err.actual, ['[DOM <div#card.box.active>]'])
      return true
    },
  )
  assert.throws(
    () => looseAssert.notDeepEqual([el], [el]),
    (err: unknown) => err instanceof assert.AssertionError && err.operator === 'notDeepEqual',
  )
  assert.throws(
    () => strictAssert.notDeepStrictEqual(el, el),
    (err: unknown) => err instanceof assert.AssertionError && err.actual === '[DOM <div#card.box.active>]',
  )
  assert.throws(
    () => looseAssert.notDeepEqual([el], [elStructuralClone]),
    (err: unknown) =>
      err instanceof assert.AssertionError &&
      err.operator === 'notDeepEqual' &&
      Array.isArray(err.expected) &&
      err.expected[0] === '[DOM <div#card.box.active>] #2',
  )
  strictAssert.notDeepStrictEqual([el], [])
  looseAssert.notDeepEqual([el], [elOther])

  assert.throws(
    () => esmDeepStrictEqual(deepA, deepB),
    (err: unknown) => err instanceof assert.AssertionError && err.operator === 'deepStrictEqual',
  )
  assert.throws(
    () => esmNotDeepStrictEqual([el], [el]),
    (err: unknown) => err instanceof assert.AssertionError && err.operator === 'notDeepStrictEqual',
  )

  // 9. Custom Error message is rethrown verbatim.
  const customErr = new TypeError('custom-deep-fail')
  assert.throws(() => strictAssert.deepStrictEqual({ el, v: 1 }, { el, v: 2 }, customErr), (err) => err === customErr)

  const elapsedMs = performance.now() - t0
  assert.ok(elapsedMs < 500, `safe-test-assert deep regression checks took ${elapsedMs.toFixed(1)}ms (>500ms)`)
})

describe('test-suites subprocesses', { concurrency: 3, timeout: 60_000 }, () => {
test('test-suites: fails non-zero when a test calls process.exit(0) early across IPC, static shard-worker, and isolated-direct paths', { timeout: 60_000 }, async () => {
  // Lives at repo root (not node_modules/, which Node's `--test` ignores) and cleaned up in finally.
  const fixtureDir = path.join(repoRoot, `.helmx-runner-fixtures-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  mkdirSync(fixtureDir, { recursive: true })
  const rel = (name: string) => path.relative(repoRoot, path.join(fixtureDir, name))
  try {
    // Use indirect Reflect.get(process, 'exit') so AST sharding classifies the file into the shared
    // IPC / static shard-worker pool (modeling a third-party dep calling process.exit(0) mid-test).
    const indirectExitBody = `const exitFn = Reflect.get(process, 'exit') as (code: number) => never; exitFn(0)`
    writeFileSync(
      path.join(fixtureDir, 'ipc-early-exit.test.ts'),
      `import test from 'node:test'\ntest('early exit', { timeout: 60_000 }, () => { ${indirectExitBody} })\n`,
    )
    writeFileSync(
      path.join(fixtureDir, 'ipc-sibling.test.ts'),
      `import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('sibling ok', { timeout: 60_000 }, () => { assert.ok(true) })\n`,
    )
    writeFileSync(
      path.join(fixtureDir, 'static-early-exit.test.ts'),
      `import test from 'node:test'\ntest('static early exit', { timeout: 60_000 }, () => { ${indirectExitBody} })\n`,
    )
    writeFileSync(
      path.join(fixtureDir, 'iso-ok.test.ts'),
      `// @test-isolation: process\nimport test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('iso ok', { timeout: 60_000 }, () => { assert.ok(true) })\n`,
    )
    writeFileSync(
      path.join(fixtureDir, 'iso-early-exit.test.ts'),
      `import test from 'node:test'\ntest('iso early exit', { timeout: 60_000 }, (t) => { t.mock.timers.enable(); ${indirectExitBody} })\n`,
    )

    const env: NodeJS.ProcessEnv = { ...process.env, TEST_CONCURRENCY: '1' }
    delete env.NODE_TEST_CONTEXT
    const testSuitesScript = path.join(repoRoot, 'scripts', 'test-suites.mjs')

    const [ipcRes, staticRes, isoRes, okRes] = await Promise.all([
      // 1. IPC dynamic worker path (1 active shared pool, budget=1 >= minRequired=1 -> ipcDynamicScale=true)
      runChildAsync(
        process.execPath,
        [testSuitesScript, '--files', rel('ipc-early-exit.test.ts'), rel('ipc-sibling.test.ts')],
        { cwd: repoRoot, env },
      ),
      // 2. Static shard-worker path (shared pool + isolated pool => minRequired=2 > budget=1 -> static shards)
      runChildAsync(
        process.execPath,
        [testSuitesScript, '--files', rel('static-early-exit.test.ts'), rel('iso-ok.test.ts')],
        { cwd: repoRoot, env },
      ),
      // 3. Isolated-direct path (--test-isolation=none via mock.timers)
      runChildAsync(
        process.execPath,
        [testSuitesScript, '--files', rel('iso-early-exit.test.ts')],
        { cwd: repoRoot, env },
      ),
      // 4. Positive control: passing files complete cleanly with exit 0
      runChildAsync(
        process.execPath,
        [testSuitesScript, '--files', rel('ipc-sibling.test.ts'), rel('iso-ok.test.ts')],
        { cwd: repoRoot, env },
      ),
    ])

    assert.notEqual(ipcRes.status, 0, `IPC early process.exit(0) must fail non-zero:\n${ipcRes.stderr}`)
    assert.match(ipcRes.stderr, /node-shared=2\([^)]*w=1\)/, `expected IPC worker schedule:\n${ipcRes.stderr}`)
    assert.match(ipcRes.stderr, /premature worker exit/, `missing premature worker exit diagnostic:\n${ipcRes.stderr}`)
    assert.match(ipcRes.stderr, /incomplete (IPC pool|suite run)/, `missing incomplete IPC diagnostic:\n${ipcRes.stderr}`)

    assert.notEqual(staticRes.status, 0, `static shard-worker early process.exit(0) must fail non-zero:\n${staticRes.stderr}`)
    assert.match(staticRes.stderr, /incomplete static shard/, `missing incomplete static shard diagnostic:\n${staticRes.stderr}`)
    assert.match(staticRes.stderr, /incomplete suite run/, `missing incomplete suite run diagnostic:\n${staticRes.stderr}`)

    assert.notEqual(isoRes.status, 0, `isolated-direct early process.exit(0) must fail non-zero:\n${isoRes.stderr}`)
    assert.match(isoRes.stderr, /incomplete isolated shard/, `missing incomplete isolated shard diagnostic:\n${isoRes.stderr}`)
    assert.match(isoRes.stderr, /incomplete suite run/, `missing incomplete suite run diagnostic:\n${isoRes.stderr}`)

    assert.equal(okRes.status, 0, `positive control must pass:\n${okRes.stderr}\n${okRes.stdout}`)
    assert.doesNotMatch(okRes.stderr, /incomplete|premature/)
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true })
  }
})

test('test-suites --package: every workspace package with test/ uses unified runner script and --package protocol passes', { timeout: 60_000 }, async () => {
  const packagesDir = path.join(repoRoot, 'packages')
  const dirsWithTests = readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(packagesDir, entry.name, 'test')))
    .map((entry) => entry.name)
    .sort()
  assert.ok(dirsWithTests.length >= 13, `expected at least 13 packages with test/, found ${dirsWithTests.length}`)

  for (const dir of dirsWithTests) {
    const pkg = JSON.parse(readFileSync(path.join(packagesDir, dir, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>
    }
    assert.equal(
      pkg.scripts?.test,
      `node ../../scripts/test-suites.mjs --package ${dir}`,
      `packages/${dir}/package.json must route "test" through scripts/test-suites.mjs --package ${dir}`,
    )
  }

  const testSuitesScript = path.join(repoRoot, 'scripts', 'test-suites.mjs')
  const env: NodeJS.ProcessEnv = { ...process.env, TEST_CONCURRENCY: '2' }
  delete env.NODE_TEST_CONTEXT

  const [badPkg, traversalPkg, protocolRes] = await Promise.all([
    runChildAsync(process.execPath, [testSuitesScript, '--package', 'does-not-exist'], { cwd: repoRoot, env }),
    runChildAsync(process.execPath, [testSuitesScript, '--package', '../scripts'], { cwd: repoRoot, env }),
    runChildAsync(process.execPath, [testSuitesScript, '--package', 'protocol'], { cwd: repoRoot, env }),
  ])
  assert.equal(badPkg.status, 2, `unknown --package must exit 2: ${badPkg.stderr}`)
  assert.equal(traversalPkg.status, 2, `path traversal --package must exit 2: ${traversalPkg.stderr}`)
  assert.equal(protocolRes.status, 0, `--package protocol failed:\n${protocolRes.stderr}\n${protocolRes.stdout}`)
  assert.match(protocolRes.stderr, /\[test-suites\] suite package\(protocol\):/)
})

test('test-suites: a malformed @test-pool directive refuses to schedule with exit 2 instead of guessing a pool', { timeout: 60_000 }, async () => {
  const fixtureDir = path.join(repoRoot, `.helmx-pool-directive-fixtures-${process.pid}-${Date.now()}`)
  mkdirSync(fixtureDir, { recursive: true })
  const env: NodeJS.ProcessEnv = { ...process.env, TEST_CONCURRENCY: '1' }
  delete env.NODE_TEST_CONTEXT
  try {
    writeFileSync(
      path.join(fixtureDir, 'bad.test.ts'),
      `// @test-pool: pure\nimport test from 'node:test'\ntest('x', { timeout: 60_000 }, () => {})\n`,
    )
    const res = await runChildAsync(
      process.execPath,
      [path.join(repoRoot, 'scripts', 'test-suites.mjs'), '--files', path.relative(repoRoot, path.join(fixtureDir, 'bad.test.ts'))],
      { cwd: repoRoot, env },
    )
    assert.equal(res.status, 2, `malformed @test-pool must exit 2:\n${res.stderr}\n${res.stdout}`)
    assert.match(
      res.stderr,
      /\[test-suites\] \[test-sharding\] .*bad\.test\.ts: @test-pool only adds a signal; expected dom-shared \| node-shared \| isolated, got "pure"/,
      `missing directive diagnostic:\n${res.stderr}`,
    )
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true })
  }
})

test('test-suites --force-process-isolation: runs every file as --test-isolation=process without DOM preload, isolates globals, propagates failures, and is wired in package.json + CI', { timeout: 60_000 }, async () => {
  // Verify package.json script and scheduled/dispatch CI job wiring
  const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>
  }
  assert.equal(rootPkg.scripts?.['test:isolated'], 'node scripts/test-suites.mjs all --force-process-isolation')

  const ciYml = readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8')
  assert.ok(ciYml.includes('schedule:'), 'ci.yml must include a scheduled trigger for full process isolation')
  assert.ok(ciYml.includes('workflow_dispatch:'), 'ci.yml must allow manual workflow_dispatch runs')
  assert.ok(ciYml.includes('pnpm build && pnpm test:isolated'), 'ci.yml must run pnpm build && pnpm test:isolated')
  assert.ok(ciYml.includes("github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'"))

  const testSuitesScript = path.join(repoRoot, 'scripts', 'test-suites.mjs')
  const env2: NodeJS.ProcessEnv = { ...process.env, TEST_CONCURRENCY: '2' }
  delete env2.NODE_TEST_CONTEXT
  const env1: NodeJS.ProcessEnv = { ...process.env, TEST_CONCURRENCY: '1' }
  delete env1.NODE_TEST_CONTEXT

  // Fixture dir at repo root (not node_modules/) to verify isolation, zero DOM preload, and failure propagation
  const fixtureDir = path.join(repoRoot, `.helmx-iso-mode-fixtures-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  mkdirSync(fixtureDir, { recursive: true })
  const rel = (name: string) => path.relative(repoRoot, path.join(fixtureDir, name))
  try {
    writeFileSync(
      path.join(fixtureDir, 'leaker.test.ts'),
      `import test from 'node:test'
import assert from 'node:assert/strict'
test('leaks global and checks no dom preload', { timeout: 60_000 }, () => {
  assert.equal(typeof (globalThis as Record<string, unknown>).document, 'undefined')
  ;(globalThis as Record<string, unknown>).__HELMX_FORCE_ISO_LEAK__ = 'leaked'
})
`,
    )
    writeFileSync(
      path.join(fixtureDir, 'observer.test.ts'),
      `import test from 'node:test'
import assert from 'node:assert/strict'
test('observes fresh isolated process without prior global leak or dom preload', { timeout: 60_000 }, () => {
  assert.equal(typeof (globalThis as Record<string, unknown>).document, 'undefined')
  assert.equal((globalThis as Record<string, unknown>).__HELMX_FORCE_ISO_LEAK__, undefined)
})
`,
    )
    writeFileSync(
      path.join(fixtureDir, 'failing.test.ts'),
      `import test from 'node:test'
import assert from 'node:assert/strict'
test('fails cleanly', { timeout: 60_000 }, () => { assert.equal(1, 2) })
`,
    )

    const [pkgIsoRes, isoPairRes, failRes] = await Promise.all([
      runChildAsync(
        process.execPath,
        [testSuitesScript, '--package', 'test-kit', '--force-process-isolation'],
        { cwd: repoRoot, env: env1 },
      ),
      runChildAsync(
        process.execPath,
        [testSuitesScript, '--files', rel('leaker.test.ts'), rel('observer.test.ts'), '--force-process-isolation'],
        { cwd: repoRoot, env: env1 },
      ),
      runChildAsync(
        process.execPath,
        [testSuitesScript, '--files', rel('observer.test.ts'), rel('failing.test.ts'), '--force-process-isolation'],
        { cwd: repoRoot, env: env2 },
      ),
    ])

    assert.equal(pkgIsoRes.status, 0, `--package test-kit --force-process-isolation failed:\n${pkgIsoRes.stderr}\n${pkgIsoRes.stdout}`)
    assert.match(pkgIsoRes.stderr, /\[test-suites\] schedule \(force-process-isolation,/, `missing force-process-isolation schedule log:\n${pkgIsoRes.stderr}`)
    assert.match(pkgIsoRes.stderr, /isolated=1\(--test-isolation=process\)/, `missing process-isolation shard count:\n${pkgIsoRes.stderr}`)
    assert.doesNotMatch(pkgIsoRes.stderr, /astCache=|dom-shared=|node-shared=/, `force-process-isolation must bypass AST pooling:\n${pkgIsoRes.stderr}`)

    assert.equal(isoPairRes.status, 0, `isolated pair must pass cleanly:\n${isoPairRes.stderr}\n${isoPairRes.stdout}`)
    assert.match(isoPairRes.stderr, /isolated=2\(--test-isolation=process\)/)

    assert.notEqual(failRes.status, 0, `failing test must exit non-zero under --force-process-isolation:\n${failRes.stderr}`)
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true })
  }
})
})

test('test-runtime: suiteTimeoutMs, pnpmFallbackNodePath, buildTestWorkerEnv, SIGNAL_EXIT_CODES, and formatDiag preserve all runner contracts', { timeout: 60_000 }, () => {
  assert.equal(SIGNAL_EXIT_CODES, SUPERVISOR_SIGNAL_EXIT_CODES)
  assert.deepEqual(SIGNAL_EXIT_CODES, { SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGTERM: 143 })

  // Unified diagnostic formatting
  assert.equal(formatDiag('run-tests', 'ready'), '[run-tests] ready')
  const captured: string[] = []
  const log = createDiagLogger('test-suites', (line) => captured.push(line))
  log('scheduled 3 shards')
  assert.deepEqual(captured, ['[test-suites] scheduled 3 shards'])

  // Suite timeout parsing + invalid handling
  const timeoutEnvKey = ['HELMX', 'TEST', 'SUITE', 'TIMEOUT', 'MS'].join('_')
  assert.equal(parseSuiteTimeoutMs(undefined), DEFAULT_SUITE_TIMEOUT_MS)
  assert.equal(parseSuiteTimeoutMs(''), DEFAULT_SUITE_TIMEOUT_MS)
  assert.equal(parseSuiteTimeoutMs('45000'), 45_000)
  for (const bad of ['0', '-10', '12.5', 'NaN', 'abc']) {
    assert.throws(() => parseSuiteTimeoutMs(bad), /positive integer ms required/)
  }
  assert.equal(suiteTimeoutMs({ env: {}, prefix: 'run-tests' }), DEFAULT_SUITE_TIMEOUT_MS)
  assert.equal(suiteTimeoutMs({ env: { [timeoutEnvKey]: '120000' }, prefix: 'run-tests' }), 120_000)
  let invalidDiag = ''
  assert.throws(
    () =>
      suiteTimeoutMs({
        env: { [timeoutEnvKey]: '0' },
        prefix: 'run-tests',
        onInvalid: (msg) => {
          invalidDiag = msg
          throw new Error('rejected')
        },
      }),
    /rejected/,
  )
  assert.ok(invalidDiag.startsWith('[run-tests] invalid HELMX_TEST_SUITE_TIMEOUT_MS'))

  // Both CLI scripts exit 2 on invalid timeout env var
  for (const script of ['run-tests.mjs', 'test-suites.mjs']) {
    const res = spawnSync(process.execPath, [path.join(repoRoot, 'scripts', script), 'unit'], {
      cwd: repoRoot,
      env: { ...process.env, [timeoutEnvKey]: '0' },
      encoding: 'utf8',
      timeout: 30_000,
    })
    assert.equal(res.status, 2, `${script} must exit 2 on invalid timeout env: ${res.stderr}`)
    assert.ok(res.stderr.includes('invalid HELMX_TEST_SUITE_TIMEOUT_MS'), `${script} missing diagnostic: ${res.stderr}`)
  }

  // pnpm fallback NODE_PATH resolution
  assert.equal(pnpmFallbackNodePath(repoRoot), path.join(repoRoot, 'node_modules', '.pnpm', 'node_modules'))
  const emptyDir = mkdtempSync(path.join(tmpdir(), 'helmx-runtime-empty-'))
  try {
    assert.equal(pnpmFallbackNodePath(emptyDir), '')
  } finally {
    rmSync(emptyDir, { recursive: true, force: true })
  }

  // buildTestWorkerEnv: never injects HELMX_* vars, preserves caller overrides, layers preload flags idempotently
  const baseEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', NODE_PATH: '/custom/node_path' }
  const nodeEnv = buildTestWorkerEnv({ repoRoot, baseEnv, enableDomPreload: false })
  assert.deepEqual(
    Object.keys(nodeEnv).filter((k) => k.startsWith('HELMX_')),
    [],
    'buildTestWorkerEnv must never inject HELMX_* environment variables',
  )
  assert.equal(nodeEnv.TSX_TSCONFIG_PATH, path.join(repoRoot, 'tsconfig.dev.json'))
  assert.equal(nodeEnv.NODE_COMPILE_CACHE, path.join(repoRoot, 'node_modules', '.cache', 'v8-compile-cache'))
  assert.ok(nodeEnv.NODE_PATH?.endsWith(`${path.delimiter}/custom/node_path`))
  assert.ok(nodeEnv.NODE_OPTIONS?.includes('--max-old-space-size=1536'))
  assert.ok(nodeEnv.NODE_OPTIONS?.includes('safe-test-assert.mjs'))
  assert.equal(nodeEnv.NODE_OPTIONS?.includes('dom-shard-preload.mjs'), false)

  const domEnv = buildTestWorkerEnv({
    repoRoot,
    baseEnv: {
      TSX_TSCONFIG_PATH: '/custom/tsconfig.json',
      NODE_COMPILE_CACHE: '/custom/cache',
      NODE_OPTIONS: '--max-old-space-size=2048 --trace-warnings',
    },
    enableDomPreload: true,
  })
  assert.equal(domEnv.TSX_TSCONFIG_PATH, '/custom/tsconfig.json')
  assert.equal(domEnv.NODE_COMPILE_CACHE, '/custom/cache')
  assert.ok(domEnv.NODE_OPTIONS?.includes('--max-old-space-size=2048'))
  assert.equal(domEnv.NODE_OPTIONS?.includes('--max-old-space-size=1536'), false)
  assert.ok(domEnv.NODE_OPTIONS?.includes('safe-test-assert.mjs'))
  assert.ok(domEnv.NODE_OPTIONS?.includes('dom-shard-preload.mjs'))

  // Re-running buildTestWorkerEnv on an already-prepared env does not duplicate --import flags
  const twiceEnv = buildTestWorkerEnv({ repoRoot, baseEnv: domEnv, enableDomPreload: true })
  assert.equal(twiceEnv.NODE_OPTIONS, domEnv.NODE_OPTIONS)

  // Direct tsx loader args
  const tsxArgs = resolveTsxDirectRunnerArgs(repoRoot)
  assert.equal(tsxArgs.length, 4)
  assert.equal(tsxArgs[0], '--require')
  assert.equal(tsxArgs[2], '--import')
  assert.ok(tsxArgs[3]?.startsWith('file://'))
})

test('process-supervisor: signal mapping, group liveness, drain watcher, tree termination, and parent-death watchdog protocol', { timeout: 60_000 }, async () => {
  assert.equal(signalToExitCode('SIGHUP'), 129)
  assert.equal(signalToExitCode('SIGINT'), 130)
  assert.equal(signalToExitCode('SIGQUIT'), 131)
  assert.equal(signalToExitCode('SIGTERM'), 143)
  assert.equal(signalToExitCode('SIGUSR1'), 1)
  assert.equal(signalToExitCode(null), 1)
  assert.equal(signalToExitCode(undefined), 1)

  // Guard invalid PIDs and win32 platform behavior
  assert.equal(groupAlive(null), false)
  assert.equal(groupAlive(0), false)
  assert.equal(groupAlive(-123), false)
  assert.equal(groupAlive(process.pid, 'win32'), false)
  assert.equal(anyGroupAlive([process.pid], 'win32'), false)

  // watchDrain: immediate settlement, delayed polling settlement, and last-resort backstop
  let immediateCount = 0
  watchDrain({
    isDrained: () => true,
    checkImmediately: true,
    onDrained: () => {
      immediateCount += 1
    },
  })
  assert.equal(immediateCount, 1)

  let ticks = 0
  let drainedResult = false
  let lastResortFired = false
  await new Promise<void>((resolve) => {
    watchDrain({
      isDrained: () => {
        ticks += 1
        return ticks >= 2
      },
      pollMs: 15,
      lastResortMs: 2_000,
      onDrained: () => {
        drainedResult = true
        resolve()
      },
      onLastResort: () => {
        lastResortFired = true
        resolve()
      },
    })
  })
  assert.equal(drainedResult, true)
  assert.equal(lastResortFired, false)

  let backstopFired = false
  await new Promise<void>((resolve) => {
    watchDrain({
      isDrained: () => false,
      pollMs: 15,
      lastResortMs: 45,
      onDrained: () => {
        resolve()
      },
      onLastResort: () => {
        backstopFired = true
        resolve()
      },
    })
  })
  assert.equal(backstopFired, true)

  // Watchdog no-op handle on Windows + script multi-PID protocol check
  const winWatchdog = createParentDeathWatchdog({ platform: 'win32' })
  assert.equal(winWatchdog.active, false)
  assert.equal(winWatchdog.pid, null)
  assert.doesNotThrow(() => {
    winWatchdog.track(12345)
    winWatchdog.untrack(12345)
    winWatchdog.disarm()
  })
  const watchdogSrc = buildParentDeathWatchdogScript(750)
  assert.ok(watchdogSrc.includes("line === 'ok'"))
  assert.ok(watchdogSrc.includes("line.startsWith('+')"))
  assert.ok(watchdogSrc.includes("line.startsWith('-')"))
  assert.ok(watchdogSrc.includes('750'))

  // Live POSIX process-group liveness + watchdog track/untrack/disarm + terminateProcessTree drain
  if (process.platform !== 'win32') {
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      detached: true,
      stdio: 'ignore',
    })
    assert.ok(sleeper.pid != null && sleeper.pid > 0)
    const sleeperPid = sleeper.pid
    const watchdog = createParentDeathWatchdog({ escalationMs: 300 })
    try {
      assert.equal(watchdog.active, true)
      assert.equal(groupAlive(sleeperPid), true)
      assert.equal(anyGroupAlive([sleeperPid]), true)
      watchdog.track(sleeperPid)
      watchdog.untrack(sleeperPid)
      watchdog.disarm()
      watchdog.disarm() // idempotent

      const exitPromise = new Promise<void>((resolve) => {
        sleeper.once('exit', () => resolve())
      })
      const term = terminateProcessTree(sleeperPid, { signal: 'SIGTERM', graceMs: 500, label: 'test-supervisor' })
      try {
        await exitPromise
        await new Promise<void>((resolve, reject) => {
          watchDrain({
            isDrained: () => !groupAlive(sleeperPid),
            pollMs: 25,
            lastResortMs: 5_000,
            checkImmediately: true,
            onDrained: () => resolve(),
            onLastResort: () => reject(new Error(`detached sleeper pid ${sleeperPid} did not drain`)),
          })
        })
        assert.equal(groupAlive(sleeperPid), false)
      } finally {
        term.cancel()
      }
    } finally {
      watchdog.disarm()
      if (groupAlive(sleeperPid)) {
        terminateProcessTree(sleeperPid, { signal: 'SIGKILL', graceMs: 0 })
      }
    }
  }
})

test('test-tiers: single tier metadata module exports frozen disjoint suites and derived PACKAGE_TIERS', { timeout: 60_000 }, () => {
  assert.ok(Object.isFrozen(SUITES))
  assert.ok(Object.isFrozen(SUITES.unit))
  assert.ok(Object.isFrozen(SUITES.integration))
  assert.ok(Object.isFrozen(ALL_SUITE_ENTRIES))
  assert.ok(Object.isFrozen(PACKAGE_TIERS))
  assert.deepEqual(TEST_SUFFIXES, ['.test.ts', '.test.tsx'])
  assert.deepEqual(ALL_SUITE_ENTRIES, [...SUITES.unit, ...SUITES.integration])
  assert.equal(PACKAGE_TIERS['protocol'], 'unit')
  assert.equal(PACKAGE_TIERS['kernel'], 'integration')
  assert.equal(PACKAGE_TIERS['cli/test/launcher'], 'integration')
  assert.equal(PACKAGE_TIERS['env-io/test/update'], 'integration')
})
