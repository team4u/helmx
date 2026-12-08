/**
 * Unit tests for scripts/lib/prune-dist.mjs, scripts/lib/test-concurrency.mjs,
 * scripts/lib/shared-cas.mjs, and scripts/lib/worktree-concurrency.mjs.
 *
 * Covers incremental pruneDist (preserving valid artifacts, trimming stale files and
 * empty directories, mirroring/trimming plugin client assets), full cleanup on --force /
 * HELMX_CLEAN_DIST=1 with tsbuildinfo removal, worker concurrency resolution, cross-worktree
 * shared CAS, and concurrent worktree runner budget scaling.
 *
 * Subprocess-facing coverage lives in sibling files:
 * build-runner-test-suites.test.ts (test-suites.mjs / run-tests.mjs),
 * build-runner-build-verify.test.ts (build / typecheck / verify entry scripts),
 * and build-runner-runtime.test.ts (worker runtime, process supervisor, tiers).
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'vitest'
import { pruneDist, resolveTsBuildInfoFile, runCleanDistCli } from '../../../../scripts/lib/prune-dist.mjs'
import {
  explicitTestConcurrency,
  resolveTestConcurrency,
  withDefaultTestConcurrency,
} from '../../../../scripts/lib/test-concurrency.mjs'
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

test('pruneDist: preserves valid artifacts and prunes orphaned artifacts, stale files, and empty directories', () => {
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

    // Leftover artifacts from deleted sources + old split-package layout + unknown artifacts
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

test('pruneDist(preserveClients): mirrors src/<name>/client/** assets and deletes removed or mistakenly compiled client files', () => {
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

test('pruneDist: --force / HELMX_CLEAN_DIST=1 and empty dist always clear tsbuildinfo to prevent tsc incremental skips', () => {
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

test('test concurrency: defaults to eight workers, honors explicit overrides, and rejects invalid values', () => {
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

test('shared-cas: resolves git common dir across linked worktrees, isolates restored copies, detects corruption, and enforces LRU cap', () => {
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

test('worktree-concurrency: scales budget across live sibling runners, prunes dead PIDs, and avoids nested deadlock', () => {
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
