/**
 * Unit and subprocess tests for scripts/test-suites.mjs and scripts/run-tests.mjs.
 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { test } from 'vitest'
import { COLD_SLOW_TEST_PRIORITY, DEFAULT_TEST_WEIGHT, parseShardSpec, selectShardFiles } from '../../../../scripts/lib/slow-test-weights.mjs'
import { ISOLATED_SUITE_TIMEOUT_MS } from '../../../../scripts/lib/test-runtime.mjs'
import { assertSuitePartitionInvariant, resolveSuiteSelection } from '../../../../scripts/test-suites.mjs'
import { repoRoot, runChildAsync, runScriptSync, scriptsDir, writeRel } from './helpers.js'

const testSuitesScript = path.join(scriptsDir, 'test-suites.mjs')
const runTestsScript = path.join(scriptsDir, 'run-tests.mjs')

test('test-suites: assertSuitePartitionInvariant and resolveSuiteSelection enforce disjoint complete coverage and option validation', () => {
  const { unitFiles, integrationFiles, allFiles } = assertSuitePartitionInvariant(repoRoot)
  assert.ok(unitFiles.length > 0 && integrationFiles.length > 0)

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

  assertBalancedShards(shards)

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
  const pkg = resolveSuiteSelection(['--package', 'test-kit'], repoRoot)
  assert.deepEqual(pkg.files, testKitFiles)
  assert.deepEqual(pkg.vitestArgs, testKitFiles)
  const filesSel = resolveSuiteSelection(
    ['--files', 'packages/test-kit/test/test-kit.test.ts', 'packages/test-kit/test/test-kit.test.ts', '--force-process-isolation'],
    repoRoot,
  )
  assert.deepEqual(filesSel.files, ['packages/test-kit/test/test-kit.test.ts'])
  assert.equal(filesSel.forceIsolate, true)

  for (const [argv, re] of [
    [['integration', '--shard'], /usage: --shard/],
    [['integration', '--shard=4/3'], /invalid --shard bounds/],
    [['integration', '--shard=0/3'], /invalid --shard bounds/],
    [['integration', '--shard=bad'], /invalid --shard value/],
    [['--package', 'does-not-exist'], /unknown workspace package/],
    [['--package', '../scripts'], /invalid --package/],
    [['--files'], /usage:/],
    [['--files', '../outside.test.ts'], /missing or outside repo/],
    [['--files', 'packages/test-kit/test/no-such-file.test.ts'], /missing or outside repo/],
    [['bogus-mode'], /usage:/],
  ] as const) assert.throws(() => resolveSuiteSelection([...argv], repoRoot), re)
})

function assertBalancedShards(shards: readonly { files: string[] }[]) {
  const loads = shards.map(({ files }) => files.reduce((sum, f) => sum + (COLD_SLOW_TEST_PRIORITY.get(f) ?? DEFAULT_TEST_WEIGHT), 0))
  assert.ok(Math.max(...loads) - Math.min(...loads) <= DEFAULT_TEST_WEIGHT, `unbalanced shard weights: ${loads.join('/')}`)
  for (const { files } of shards) assert.ok(files.filter(f => COLD_SLOW_TEST_PRIORITY.has(f)).length >= 3)
}

test('CI: each OS runs all files exactly once, with static gates and a full build for the payload tests', () => {
  const ci = readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8')
    .split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#')).join('\n')
  const { allFiles } = assertSuitePartitionInvariant(repoRoot)
  for (const snippet of [
    'workflow_dispatch:', "VITEST_USE_DIST: '1'", 'runs-on: ${{ matrix.os }}',
    'run: pnpm test:all:run --use-dist --shard=${{ matrix.shard }}',
    "matrix.full_build && 'pnpm build' || 'node scripts/build.mjs --skip-payload'",
    ...['typecheck:only', 'lint', 'check:hygiene'].map(cmd => `if: matrix.run_static_checks\nrun: pnpm ${cmd}`),
  ]) assert.ok(ci.includes(snippet), `ci.yml missing: ${snippet}`)

  const rows = ci.split('\nsteps:')[0]!.split('\n- os: ').slice(1)
  assert.equal(rows.length, 6)
  for (const [os, count] of [['ubuntu-latest', 2], ['windows-latest', 4]] as const) {
    const lanes = rows.filter(row => row.startsWith(`${os}\n`))
    assert.equal(lanes.length, count)
    assert.equal(lanes.filter(row => row.includes('run_static_checks: true')).length, 1)
    assert.equal(lanes.filter(row => row.includes('full_build: true')).length, 1)
    const shards = lanes.map(row => {
      const spec = /shard: '(\d+\/\d+)'/.exec(row)?.[1]
      assert.ok(spec, row)
      const selection = resolveSuiteSelection(['all', '--use-dist', `--shard=${spec}`], repoRoot)
      assert.equal(selection.shard?.count, count)
      assert.deepEqual(selection.vitestArgs, selection.files)
      assert.equal(row.includes('full_build: true'), selection.files.includes('packages/payload/test/payload.test.ts'), `${os} ${spec}`)
      return selection
    })
    assert.deepEqual(shards.flatMap(s => s.files).sort(), allFiles, os)
    assertBalancedShards(shards)
  }
  // The isolation comparison channel lives in its own workflow so per-push CI runs never list a skipped job.
  assert.ok(!ci.includes('test:isolated') && !ci.includes('schedule:'), 'ci.yml must not carry the isolation job or a schedule trigger')
})

test('test-suites: package routing, CI wiring, exit-2 argument rejection, and invalid Vitest flag propagation', () => {
  const packagesDir = path.join(repoRoot, 'packages')
  const dirsWithTests = readdirSync(packagesDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(path.join(packagesDir, e.name, 'test')))
    .map((e) => e.name)
    .sort()

  for (const dir of dirsWithTests) {
    const pkg = JSON.parse(readFileSync(path.join(packagesDir, dir, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }
    assert.equal(pkg.scripts?.test, `node ../../scripts/test-suites.mjs --package ${dir}`)
  }
  const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }
  assert.equal(rootPkg.scripts?.['test:isolated'], 'node scripts/test-suites.mjs all --force-process-isolation')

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

  // Argument variants are covered by resolveSuiteSelection above. Exercise the CLI exit mapping once.
  const rejected = runScriptSync(testSuitesScript, ['--files', '../outside.test.ts'])
  assert.equal(rejected.status, 2, rejected.stderr)
  assert.match(rejected.stderr, /missing or outside repo/)

  const fileCount = resolveSuiteSelection(['--package', 'test-kit'], repoRoot).files.length
  const invalid = runScriptSync(testSuitesScript, ['--package', 'test-kit', '--force-process-isolation', '--bogus-unknown-runner-flag'])
  assert.equal(invalid.status, 1, invalid.stderr)
  assert.ok(invalid.stderr.includes(`[test-suites] suite package(test-kit): ${fileCount} file(s) [force-process-isolation]`), invalid.stderr)
  assert.match(invalid.stderr, /unknown option/i)
})

test('run-tests.mjs & test-suites.mjs: real Vitest pass and isolated failure propagate exit codes', async (t) => {
  const env: NodeJS.ProcessEnv = { ...process.env, TEST_CONCURRENCY: '1' }
  delete env.VITEST_FORCE_ISOLATE
  const dir = path.join(repoRoot, '.helmx', 'test-scratch', `runner-e2e-${process.pid}-${Date.now()}`)
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const fixture = writeRel(dir, 'probe.test.ts', `import { test } from 'vitest'
test('runner probe', () => {
  if (process.env.VITEST_FORCE_ISOLATE === '1') throw new Error('intentional isolated failure')
})
`)
  const file = path.relative(repoRoot, fixture)
  const probes = ['a', 'b'].map(id => writeRel(dir, `${id}.test.ts`, `import { test } from 'vitest'
import { writeFileSync } from 'node:fs'
test('isolated pid', () => writeFileSync(new URL('./${id}.pid', import.meta.url), String(process.pid)))
`))
  // Exercise the same warm worker across files. An isolated-only smoke test misses
  // a stale environment RPC channel on the second file of the same pool.
  const warm = ['first', 'second'].map(id => writeRel(dir, `warm-${id}.test.ts`, `import { test } from 'vitest'
import { writeFileSync } from 'node:fs'
test('shared pid', () => writeFileSync(new URL('./warm-${id}.pid', import.meta.url), String(process.pid)))
`))
  const [isolated, pass, fail] = await Promise.all([
    runChildAsync(process.execPath, [runTestsScript, ...probes, '--force-process-isolation'], { cwd: repoRoot, env }),
    runChildAsync(process.execPath, [runTestsScript, file, ...warm], { cwd: repoRoot, env }),
    runChildAsync(process.execPath, [testSuitesScript, '--files', file, '--force-process-isolation'], { cwd: repoRoot, env }),
  ])
  assert.equal(isolated.status, 0, `${isolated.stderr}\n${isolated.stdout}`)
  const pids = ['a', 'b'].map(id => Number(readFileSync(path.join(dir, `${id}.pid`), 'utf8')))
  assert.ok(pids.every(pid => pid > 0) && new Set(pids).size === 2)
  assert.equal(pass.status, 0, `${pass.stderr}\n${pass.stdout}`)
  const warmPids = ['first', 'second'].map(id => Number(readFileSync(path.join(dir, `warm-${id}.pid`), 'utf8')))
  assert.ok(warmPids[0] && warmPids[0] === warmPids[1])
  assert.equal(fail.status, 1, `${fail.stderr}\n${fail.stdout}`)
  assert.match(fail.stderr + fail.stdout, /intentional isolated failure/)
})
