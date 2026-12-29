/** Unit tests for prune-dist, test-concurrency, shared-cas, and worktree-concurrency. */
import { deferred, withTimeout } from '@helmx/test-kit'
import { useTempDir } from '@helmx/test-kit/node'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import path from 'node:path'
import { test } from 'vitest'
import { pruneDist, resolveTsBuildInfoFile, runCleanDistCli } from '../../../../scripts/lib/prune-dist.mjs'
import { explicitTestConcurrency, resolveTestConcurrency, withDefaultTestConcurrency } from '../../../../scripts/lib/test-concurrency.mjs'
import { readCasJson, resolveGitCommonDir, resolveSharedCasRoot, restoreDirectoryFromCas, restoreFileFromCas, saveDirectoryToCas, saveFileToCas, writeCasJson } from '../../../../scripts/lib/shared-cas.mjs'
import { acquireTestBudget, withWorkBudget } from '../../../../scripts/lib/worktree-concurrency.mjs'
import { runChildAsync, writeRel, writeTree } from './helpers.js'

const TSCONFIG_BUILDINFO = JSON.stringify({ compilerOptions: { outDir: 'dist', tsBuildInfoFile: './cache/pkg.tsbuildinfo' } })

test('pruneDist: preserves valid artifacts and prunes orphaned artifacts, stale files, and empty directories', (t) => {
  const pkgRoot = useTempDir(t, 'helmx-prune-dist-')
  writeTree(pkgRoot, {
    'tsconfig.json': TSCONFIG_BUILDINFO, 'cache/pkg.tsbuildinfo': '{}',
    'src/index.ts': 'export const a = 1', 'src/ui.tsx': 'export const UI = () => null',
    'src/mod.mts': 'export const m = 1', 'src/cjs.cts': 'export const c = 1',
  })
  const buildInfo = resolveTsBuildInfoFile(pkgRoot)
  assert.ok(buildInfo?.endsWith(path.join('cache', 'pkg.tsbuildinfo')))

  const valid = ['dist/index.js', 'dist/index.js.map', 'dist/index.d.ts', 'dist/index.d.ts.map', 'dist/ui.js', 'dist/ui.d.ts', 'dist/mod.mjs', 'dist/mod.d.mts', 'dist/mod.mjs.map', 'dist/mod.d.mts.map', 'dist/cjs.cjs', 'dist/cjs.d.cts']
  const stale = ['dist/stale-dummy.js', 'dist/main.js', 'dist/main.d.ts', 'dist/main.js.map', 'dist/main.d.ts.map', 'dist/app.js', 'dist/builtin-plugins/old.js', 'dist/builtin-plugins/nested/ghost.d.ts', 'dist/random-notes.txt']
  for (const rel of valid) writeRel(pkgRoot, rel, 'valid')
  for (const rel of stale) writeRel(pkgRoot, rel, 'stale')

  const res = pruneDist({ pkgRoot, env: {} })
  assert.deepEqual({ mode: res.mode, removed: res.removedFiles.length }, { mode: 'pruned', removed: 9 })
  for (const kept of ['dist/index.js', 'dist/index.d.ts', 'dist/index.js.map', 'dist/index.d.ts.map', 'dist/ui.js', 'dist/mod.mjs', 'dist/mod.d.mts', 'dist/cjs.cjs', 'dist/cjs.d.cts']) {
    assert.ok(existsSync(path.join(pkgRoot, kept)), `kept: ${kept}`)
  }
  for (const gone of ['dist/stale-dummy.js', 'dist/main.js', 'dist/app.js', 'dist/builtin-plugins', 'dist/random-notes.txt']) {
    assert.ok(!existsSync(path.join(pkgRoot, gone)), `gone: ${gone}`)
  }
  assert.ok(existsSync(buildInfo!))
})

test('pruneDist(preserveClients): mirrors src/<name>/client/** assets and deletes removed or mistakenly compiled client files', (t) => {
  const pkgRoot = useTempDir(t, 'helmx-prune-clients-')
  writeTree(pkgRoot, {
    'src/index.ts': 'export {}', 'src/apps/client/index.tsx': 'export default function App() {}', 'src/apps/client/styles.css': '.a {}',
    'dist/index.js': '', 'dist/apps/client/index.tsx': 'valid', 'dist/apps/client/styles.css': 'valid',
    'dist/apps/client/removed.tsx': 'stale', 'dist/apps/client/index.js': 'stray', 'dist/ghost-plugin/client/index.tsx': 'removed',
  })
  const res = pruneDist({ pkgRoot, preserveClients: true, env: {} })
  assert.equal(res.mode, 'pruned')
  assert.deepEqual(res.removedFiles.sort(), ['apps/client/index.js', 'apps/client/removed.tsx', 'ghost-plugin/client/index.tsx'])
  assert.ok(existsSync(path.join(pkgRoot, 'dist/apps/client/index.tsx')))
  assert.ok(existsSync(path.join(pkgRoot, 'dist/apps/client/styles.css')))
  assert.ok(!existsSync(path.join(pkgRoot, 'dist/ghost-plugin')))
})

test('pruneDist: --force / HELMX_CLEAN_DIST=1 and empty dist always clear tsbuildinfo to prevent tsc incremental skips', (t) => {
  const pkgRoot = useTempDir(t, 'helmx-prune-force-')
  writeTree(pkgRoot, { 'tsconfig.json': TSCONFIG_BUILDINFO, 'src/a.ts': 'export const a = 1' })
  const buildInfo = resolveTsBuildInfoFile(pkgRoot)!
  const seed = (distRel: string) => writeTree(pkgRoot, { [distRel]: 'x', 'cache/pkg.tsbuildinfo': '{}' })

  seed('dist/a.js')
  assert.equal(pruneDist({ pkgRoot, env: { HELMX_CLEAN_DIST: '1' } }).mode, 'wiped')
  assert.ok(!existsSync(path.join(pkgRoot, 'dist')) && !existsSync(buildInfo))

  seed('dist/a.js')
  assert.equal(runCleanDistCli(pkgRoot, ['--force']).mode, 'wiped')
  assert.ok(!existsSync(path.join(pkgRoot, 'dist')) && !existsSync(buildInfo))

  seed('dist/stale.js')
  assert.equal(pruneDist({ pkgRoot, env: {} }).mode, 'pruned')
  assert.ok(!existsSync(buildInfo))
})

test('test concurrency: defaults to eight workers, honors explicit overrides, and rejects invalid values', () => {
  for (const [raw, cpus, expected] of [[undefined, 16, 8], [undefined, 2, 2], ['7', 16, 7]] as const) {
    assert.equal(resolveTestConcurrency(raw, cpus), expected)
  }
  for (const [args, expected] of [[[], undefined], [['--test-concurrency=9'], 9], [['--test-concurrency', '6'], 6]] as const) {
    assert.equal(explicitTestConcurrency([...args]), expected)
  }
  assert.deepEqual(withDefaultTestConcurrency(['foo.test.ts'], 4), ['--test-concurrency=4', 'foo.test.ts'])
  assert.deepEqual(withDefaultTestConcurrency(['--test-concurrency=6', 'foo.test.ts'], 4), ['--test-concurrency=6', 'foo.test.ts'])
  assert.throws(() => resolveTestConcurrency('0', 16), /positive integer/)
  assert.throws(() => explicitTestConcurrency(['--test-concurrency=bad']), /positive integer/)
})

test('shared-cas: resolves git common dir across linked worktrees, isolates restored copies, detects corruption, and enforces LRU cap', (t) => {
  const root = useTempDir(t, 'helmx-shared-cas-')
  const plainDir = path.join(root, 'plain')
  mkdirSync(plainDir, { recursive: true })
  assert.equal(resolveGitCommonDir(plainDir), null)
  assert.equal(resolveSharedCasRoot(plainDir, {}), null)

  const mainRepo = path.join(root, 'main')
  const commonGit = path.join(mainRepo, '.git')
  const wtGitDir = path.join(commonGit, 'worktrees', 'wt1')
  writeRel(wtGitDir, 'commondir', '../..\n')
  const linkedWt = path.join(root, 'wt1')
  writeRel(linkedWt, '.git', `gitdir: ${wtGitDir}\n`)

  assert.equal(resolveGitCommonDir(mainRepo), commonGit)
  assert.equal(resolveGitCommonDir(linkedWt), commonGit)
  assert.equal(resolveSharedCasRoot(mainRepo, {}), resolveSharedCasRoot(linkedWt, {}))
  assert.equal(resolveSharedCasRoot(mainRepo, { HELMX_SHARED_CAS: '0' }), null)
  const casRoot = resolveSharedCasRoot(mainRepo, {})!
  assert.ok(casRoot !== null)

  const srcDir = path.join(root, 'src-art')
  writeRel(srcDir, 'nested/a.js', 'export const v = 1;\n')
  assert.equal(saveDirectoryToCas({ casRoot, namespace: 'dir-ns', key: 'k1', srcDir, maxEntries: 2 }), true)
  const dstDir = path.join(root, 'dst-art')
  assert.equal(restoreDirectoryFromCas({ casRoot, namespace: 'dir-ns', key: 'k1', destDir: dstDir })?.files.length, 1)
  writeFileSync(path.join(dstDir, 'nested/a.js'), 'MUTATED\n')
  const dstDir2 = path.join(root, 'dst-art-2')
  assert.ok(restoreDirectoryFromCas({ casRoot, namespace: 'dir-ns', key: 'k1', destDir: dstDir2 }) !== null)
  assert.equal(readFileSync(path.join(dstDir2, 'nested/a.js'), 'utf8'), 'export const v = 1;\n')

  const srcFile = writeRel(root, 'single.js', 'console.log("ok")\n')
  assert.equal(saveFileToCas({ casRoot, namespace: 'file-ns', key: 'f1', srcFile, extra: { n: 7 } }), true)
  const destFile = path.join(root, 'out-single.js')
  assert.equal(restoreFileFromCas({ casRoot, namespace: 'file-ns', key: 'f1', destFile })?.extra.n, 7)
  writeFileSync(path.join(casRoot, 'file-ns', 'f1', 'payload.bin'), 'CORRUPTED')
  assert.equal(restoreFileFromCas({ casRoot, namespace: 'file-ns', key: 'f1', destFile }), null)

  for (const [key, ts] of [['j1', 1000], ['j2', 2000], ['j3', null]] as const) {
    assert.equal(writeCasJson({ casRoot, namespace: 'json-ns', key, value: { a: Number(key[1]) }, maxEntries: 2 }), true)
    if (ts !== null) utimesSync(path.join(casRoot, 'json-ns', `${key}.json`), new Date(ts), new Date(ts))
  }
  assert.equal(readCasJson({ casRoot, namespace: 'json-ns', key: 'j1' }), null)
  assert.deepEqual(readCasJson({ casRoot, namespace: 'json-ns', key: 'j3' }), { a: 3 })
})

const capacity = resolveTestConcurrency(undefined, availableParallelism())

test('worktree-concurrency: a late checkout only takes capacity returned by a running checkout', async (t) => {
  const main = useTempDir(t, 'helmx-budget-')
  const linked = path.join(main, 'linked')
  const gitDir = path.join(main, '.git', 'worktrees', 'linked')
  writeRel(gitDir, 'commondir', '../..\n')
  writeRel(linked, '.git', `gitdir: ${gitDir}\n`)
  const started = deferred()
  const finish = deferred()
  const first = withWorkBudget({ repoRoot: main, env: {}, weight: capacity }, async () => {
    started.resolve()
    await finish.promise
  })
  await started.promise
  const options = { repoRoot: linked, env: {} }
  const abort = new AbortController()
  const waiting = withWorkBudget({ ...options, signal: abort.signal }, () => assert.fail('over budget'))
  const rejected = assert.rejects(waiting, { name: 'AbortError' })
  const late = withWorkBudget(options, () => 'resumed')
  try {
    await new Promise<void>(resolve => setImmediate(resolve))
    abort.abort()
    await rejected
  } finally {
    finish.resolve()
  }
  await first
  assert.equal(await withTimeout(late, 3000, 'token was not returned'), 'resumed')
})

test('worktree-concurrency: file workers can use a returned build token before the whole batch finishes', async (t) => {
  const repoRoot = useTempDir(t, 'helmx-files-')
  mkdirSync(path.join(repoRoot, '.git'))
  const slots = Array.from({ length: capacity }, () => ({ started: deferred(), finish: deferred() }))
  const builds = slots.map(({ started, finish }) => withWorkBudget({ repoRoot, env: {} }, () => {
    started.resolve()
    return finish.promise
  }))
  try {
    await withTimeout(Promise.all(slots.map(slot => slot.started.promise)), 3000, 'single batch underutilized')
    let admitted = false
    const file = acquireTestBudget(repoRoot, {}).then(release => {
      admitted = true
      return release
    })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(admitted, false)
    slots[0]!.finish.resolve()
    const release = await withTimeout(file, 3000, 'idle worker retained a token')
    release()
  } finally {
    for (const slot of slots) slot.finish.resolve()
    await Promise.all(builds)
  }
})

test('worktree-concurrency: weighted waits hold no tokens, nested work reuses its grant, errors release it', async (t) => {
  const repoRoot = useTempDir(t, 'helmx-weight-')
  mkdirSync(path.join(repoRoot, '.git'))
  const options = { repoRoot, env: {}, signal: AbortSignal.timeout(5000) }
  const full = { ...options, weight: capacity + 1 }
  await assert.rejects(withWorkBudget({ ...options, weight: 0 }, () => 0), /positive integer/)
  await assert.rejects(withWorkBudget(full, () => withWorkBudget(full, () => { throw new Error('nested failure') })), /nested failure/)
  const finish = deferred()
  const started = deferred()
  const first = withWorkBudget({ ...options, weight: Math.max(1, capacity - 1) }, async () => {
    started.resolve()
    await finish.promise
  })
  await started.promise
  const order: string[] = []
  const heavy = withWorkBudget(full, () => order.push('heavy'))
  try {
    if (capacity > 1) await withWorkBudget(options, () => order.push('light'))
  } finally {
    finish.resolve()
  }
  await Promise.all([first, heavy])
  assert.deepEqual(order, capacity > 1 ? ['light', 'heavy'] : ['heavy'])
})

test('worktree-concurrency: nested child processes progress and an exited owner is reclaimable', async (t) => {
  const repoRoot = useTempDir(t, 'helmx-nested-')
  mkdirSync(path.join(repoRoot, '.git'))
  const options = { repoRoot, env: {}, weight: capacity }
  const module = new URL('../../../../scripts/lib/worktree-concurrency.mjs', import.meta.url)
  const run = (code: string) => runChildAsync(process.execPath, ['--input-type=module', '-e', `
    import { withWorkBudget } from ${JSON.stringify(module.href)}
    await withWorkBudget(${JSON.stringify(options)}, () => { ${code} })
  `], { cwd: repoRoot, timeoutMs: 5000 })
  const nested = await withWorkBudget(options, () => run(`console.log('nested')`))
  assert.equal(nested.status, 0, nested.stderr)
  assert.equal(nested.stdout.trim(), 'nested')
  const crash = await run('console.log(process.pid); process.exit(27)')
  assert.equal(crash.status, 27, crash.stderr)
  // Model a surviving fork whose coordinator has already exited.
  const orphan = writeRel(repoRoot, `.git/helmx-cache/work-budget/${process.pid}-1-${Number(crash.stdout)}-0-orphan-test-99`)
  assert.equal(await withWorkBudget({ ...options, signal: AbortSignal.timeout(3000) }, () => 42), 42)
  assert.equal(existsSync(orphan), false)
})
