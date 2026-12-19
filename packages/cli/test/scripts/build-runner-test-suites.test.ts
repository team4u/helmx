/**
 * Unit and subprocess tests for scripts/test-suites.mjs and scripts/run-tests.mjs.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'vitest'
import { COLD_SLOW_TEST_PRIORITY, parseShardSpec, selectShardFiles } from '../../../../scripts/lib/slow-test-weights.mjs'
import { ISOLATED_SUITE_TIMEOUT_MS } from '../../../../scripts/lib/test-runtime.mjs'
import { assertSuitePartitionInvariant, resolveSuiteSelection } from '../../../../scripts/test-suites.mjs'
import { repoRoot, runChildAsync, runScriptSync, scriptsDir } from './helpers.js'

const testSuitesScript = path.join(scriptsDir, 'test-suites.mjs')
const runTestsScript = path.join(scriptsDir, 'run-tests.mjs')

test('test-suites: assertSuitePartitionInvariant and resolveSuiteSelection enforce disjoint complete coverage and option validation', () => {
  const { unitFiles, integrationFiles, allFiles } = assertSuitePartitionInvariant(repoRoot)
  assert.ok(unitFiles.length > 0 && integrationFiles.length > 0)
  assert.equal(unitFiles.length + integrationFiles.length, allFiles.length)
  const unitSet = new Set(unitFiles)
  for (const file of integrationFiles) assert.equal(unitSet.has(file), false, `overlap: ${file}`)

  const unitSel = resolveSuiteSelection(['unit'], repoRoot)
  assert.deepEqual(unitSel.files, unitFiles)
  assert.deepEqual({ iso: unitSel.forceIsolate, dist: unitSel.useDist, shard: unitSel.shard, pt: unitSel.passthrough }, { iso: false, dist: false, shard: null, pt: [] })

  const intSel = resolveSuiteSelection(['integration', '--force-process-isolation', '--use-dist'], repoRoot)
  assert.deepEqual(intSel.files, integrationFiles)
  assert.deepEqual({ iso: intSel.forceIsolate, dist: intSel.useDist, shard: intSel.shard }, { iso: true, dist: true, shard: null })

  // Deterministic LPT sharding: disjoint, complete, balanced weights & heavy files distributed
  const shards = [
    resolveSuiteSelection(['integration', '--use-dist', '--shard=1/3'], repoRoot),
    resolveSuiteSelection(['integration', '--use-dist', '--shard', '2/3'], repoRoot),
    resolveSuiteSelection(['integration', '--use-dist', '--shard=3/3'], repoRoot),
  ] as const
  assert.deepEqual(shards[0].shard, { index: 1, count: 3 })
  assert.equal(shards[0].label, 'integration[shard 1/3]')
  assert.deepEqual(shards[0].vitestArgs, shards[0].files)
  const combined = shards.flatMap((s) => s.files).sort()
  assert.deepEqual(combined, [...integrationFiles].sort())
  assert.equal(new Set(combined).size, integrationFiles.length)

  const weightOf = (file: string) => {
    const prio = COLD_SLOW_TEST_PRIORITY.get(file)
    return prio === undefined ? 1 : Math.max(2, Math.round(prio / 10))
  }
  const shardWeights = shards.map((s) => s.files.reduce((sum, f) => sum + weightOf(f), 0))
  assert.ok(Math.max(...shardWeights) - Math.min(...shardWeights) <= 2, `unbalanced shard weights: ${shardWeights.join('/')}`)
  const heavySet = new Set(COLD_SLOW_TEST_PRIORITY.keys())
  for (const s of shards) {
    const heavyCount = s.files.filter((f) => heavySet.has(f)).length
    assert.ok(heavyCount >= 3, `${s.label} heavyCount=${heavyCount}`)
  }

  const allSingleShard = resolveSuiteSelection(['all', '--shard=1/1'], repoRoot)
  assert.deepEqual(allSingleShard.vitestArgs, ['packages'])
  assert.deepEqual(allSingleShard.files, allFiles)

  for (const [spec, re] of [
    ['0/3', /invalid --shard bounds/], ['4/3', /invalid --shard bounds/],
    ['1/0', /invalid --shard bounds/], ['abc', /invalid --shard value/],
  ] as const) assert.throws(() => parseShardSpec(spec), re)
  assert.throws(() => selectShardFiles(['a.test.ts'], { index: 1, count: 2 }), /exceeds matched test file count/)

  const allSel = resolveSuiteSelection(['--', 'all', '--', '--bail=1'], repoRoot)
  assert.equal(allSel.mode, 'all')
  assert.deepEqual(allSel.files, allFiles)
  assert.deepEqual(allSel.vitestArgs, ['packages'])
  assert.deepEqual(allSel.passthrough, ['--bail=1'])

  const testKitFiles = allFiles.filter((file) => file.startsWith('packages/test-kit/test/'))
  assert.ok(testKitFiles.length > 0)
  assert.deepEqual(resolveSuiteSelection(['--package', 'test-kit'], repoRoot).files, testKitFiles)
  const filesSel = resolveSuiteSelection(
    ['--files', 'packages/test-kit/test/test-kit.test.ts', 'packages/test-kit/test/test-kit.test.ts', '--force-process-isolation'],
    repoRoot,
  )
  assert.deepEqual(filesSel.files, ['packages/test-kit/test/test-kit.test.ts'])
  assert.equal(filesSel.forceIsolate, true)

  for (const [argv, re] of [
    [['integration', '--shard'], /usage: --shard/],
    [['integration', '--shard=4/3'], /invalid --shard bounds/],
    [['--package', 'does-not-exist'], /unknown workspace package/],
    [['--package', '../scripts'], /invalid --package/],
    [['--files'], /usage:/],
    [['--files', '../outside.test.ts'], /missing or outside repo/],
    [['--files', 'packages/test-kit/test/no-such-file.test.ts'], /missing or outside repo/],
    [['bogus-mode'], /usage:/],
  ] as const) assert.throws(() => resolveSuiteSelection([...argv], repoRoot), re)
})

test('test-suites: package routing, CI wiring, exit-2 argument rejection, and invalid Vitest flag propagation', () => {
  const packagesDir = path.join(repoRoot, 'packages')
  const dirsWithTests = readdirSync(packagesDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(path.join(packagesDir, e.name, 'test')))
    .map((e) => e.name)
    .sort()
  assert.ok(dirsWithTests.length >= 13, `expected >=13 packages with test/, found ${dirsWithTests.length}`)

  for (const dir of dirsWithTests) {
    const pkg = JSON.parse(readFileSync(path.join(packagesDir, dir, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }
    assert.equal(pkg.scripts?.test, `node ../../scripts/test-suites.mjs --package ${dir}`)
  }
  const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }
  assert.equal(rootPkg.scripts?.['test:isolated'], 'node scripts/test-suites.mjs all --force-process-isolation')

  const ciYml = readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8')
  for (const snippet of [
    'workflow_dispatch:', "VITEST_USE_DIST: '1'",
    'pnpm test:integration:run --use-dist --shard=1/3',
    'pnpm test:integration:run --use-dist --shard=2/3',
    'pnpm test:integration:run --use-dist --shard=3/3',
  ]) assert.ok(ciYml.includes(snippet), `ci.yml missing: ${snippet}`)
  // The isolation comparison channel lives in its own workflow so per-push CI runs never list a skipped job.
  assert.ok(!ciYml.includes('test:isolated') && !ciYml.includes('schedule:'), 'ci.yml must not carry the isolation job or a schedule trigger')

  const isolationYml = readFileSync(path.join(repoRoot, '.github', 'workflows', 'isolation.yml'), 'utf8')
  for (const snippet of [
    'cron:', 'workflow_dispatch:', 'pnpm build && pnpm test:isolated',
    'cancel-in-progress: false', 'timeout-minutes: 45', "VITEST_USE_DIST: '1'",
  ]) assert.ok(isolationYml.includes(snippet), `isolation.yml missing: ${snippet}`)
  // Schedule-driven only (~11 min per run): a push trigger would fire it on every merge to main.
  assert.ok(!isolationYml.includes('push:'), 'isolation.yml must not be push-triggered')
  // The runner's isolated budget must fire before GitHub cancels the job, otherwise the
  // `[test-suites] suite total timeout` diagnostic and our own process-tree cleanup never surface.
  const jobTimeoutMs = Number(/timeout-minutes: (\d+)/.exec(isolationYml)?.[1]) * 60_000
  assert.ok(jobTimeoutMs > ISOLATED_SUITE_TIMEOUT_MS, `isolation.yml timeout-minutes (${jobTimeoutMs}ms) must exceed ISOLATED_SUITE_TIMEOUT_MS (${ISOLATED_SUITE_TIMEOUT_MS}ms)`)

  const env: NodeJS.ProcessEnv = { ...process.env, TEST_CONCURRENCY: '1' }
  for (const badArgs of [
    ['--package', 'does-not-exist'], ['--package', '../scripts'], ['--files', '../outside.test.ts'],
    ['--files'], ['integration', '--shard=0/3'], ['integration', '--shard=4/3'], ['integration', '--shard=bad'],
  ]) {
    const res = runScriptSync(testSuitesScript, badArgs, { env, timeout: 30_000 })
    assert.equal(res.status, 2, `expected exit 2 for ${badArgs.join(' ')}, got ${res.status}: ${res.stderr}`)
  }
  assert.notEqual(runScriptSync(testSuitesScript, ['unit', '--bogus-unknown-runner-flag'], { env, timeout: 30_000 }).status, 0)
})

test('run-tests.mjs & test-suites.mjs: end-to-end Vitest pass, --force-process-isolation, and failure exit codes', async () => {
  const env: NodeJS.ProcessEnv = { ...process.env, TEST_CONCURRENCY: '1' }
  const testKitFileCount = resolveSuiteSelection(['--package', 'test-kit'], repoRoot).files.length
  const scratchDir = path.join(repoRoot, '.helmx', 'test-scratch', `runner-e2e-${process.pid}-${Date.now()}`)
  mkdirSync(scratchDir, { recursive: true })
  const failingFixture = path.join(scratchDir, 'failing.test.ts')
  writeFileSync(failingFixture, `import assert from 'node:assert/strict'\nimport { test } from 'vitest'\ntest('fails cleanly', () => { assert.equal(1, 2) })\n`, 'utf8')

  try {
    const [directRes, isoPkgRes, failRes] = await Promise.all([
      runChildAsync(process.execPath, [runTestsScript, 'packages/test-kit/test/test-kit.test.ts'], { cwd: repoRoot, env }),
      runChildAsync(process.execPath, [testSuitesScript, '--package', 'test-kit', '--force-process-isolation'], { cwd: repoRoot, env }),
      runChildAsync(process.execPath, [testSuitesScript, '--files', path.relative(repoRoot, failingFixture), '--force-process-isolation'], { cwd: repoRoot, env }),
    ])
    assert.equal(directRes.status, 0, `run-tests.mjs failed:\n${directRes.stderr}\n${directRes.stdout}`)
    assert.equal(isoPkgRes.status, 0, `test-suites.mjs failed:\n${isoPkgRes.stderr}\n${isoPkgRes.stdout}`)
    assert.ok(isoPkgRes.stderr.includes(`[test-suites] suite package(test-kit): ${testKitFileCount} file(s) [force-process-isolation]`), isoPkgRes.stderr)
    assert.notEqual(failRes.status, 0, `failing test must exit non-zero:\n${failRes.stderr}\n${failRes.stdout}`)
  } finally {
    rmSync(scratchDir, { recursive: true, force: true })
  }
})
