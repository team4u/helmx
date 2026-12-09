/**
 * Unit and subprocess tests for scripts/test-suites.mjs and scripts/run-tests.mjs.
 *
 * Covers the unit/integration/all partition invariant, resolveSuiteSelection CLI parsing
 * (--package, --files, --force-process-isolation, passthrough flags, out-of-repo rejection),
 * workspace package "test" script routing, CI wiring, and real end-to-end Vitest exit codes.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import {
  COLD_SLOW_TEST_PRIORITY,
  parseShardSpec,
  selectShardFiles,
} from '../../../../scripts/lib/slow-test-weights.mjs'
import {
  assertSuitePartitionInvariant,
  resolveSuiteSelection,
} from '../../../../scripts/test-suites.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
const testSuitesScript = path.join(repoRoot, 'scripts', 'test-suites.mjs')
const runTestsScript = path.join(repoRoot, 'scripts', 'run-tests.mjs')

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

test('test-suites: assertSuitePartitionInvariant and resolveSuiteSelection enforce disjoint complete coverage and option validation', () => {
  const { unitFiles, integrationFiles, allFiles } = assertSuitePartitionInvariant(repoRoot)
  assert.ok(unitFiles.length > 0, 'unit suite must not be empty')
  assert.ok(integrationFiles.length > 0, 'integration suite must not be empty')
  assert.equal(unitFiles.length + integrationFiles.length, allFiles.length)
  const unitSet = new Set(unitFiles)
  for (const file of integrationFiles) {
    assert.equal(unitSet.has(file), false, `overlap between unit and integration: ${file}`)
  }

  const unitSel = resolveSuiteSelection(['unit'], repoRoot)
  assert.deepEqual(unitSel.files, unitFiles)
  assert.equal(unitSel.forceIsolate, false)
  assert.equal(unitSel.useDist, false)
  assert.equal(unitSel.shard, null)
  assert.deepEqual(unitSel.passthrough, [])

  const integrationSel = resolveSuiteSelection(['integration', '--force-process-isolation', '--use-dist'], repoRoot)
  assert.deepEqual(integrationSel.files, integrationFiles)
  assert.equal(integrationSel.forceIsolate, true)
  assert.equal(integrationSel.useDist, true)
  assert.equal(integrationSel.shard, null)

  // Deterministic LPT sharding: 3-way integration split must be disjoint, complete, and balanced.
  const shard1 = resolveSuiteSelection(['integration', '--use-dist', '--shard=1/3'], repoRoot)
  const shard2 = resolveSuiteSelection(['integration', '--use-dist', '--shard', '2/3'], repoRoot)
  const shard3 = resolveSuiteSelection(['integration', '--use-dist', '--shard=3/3'], repoRoot)
  assert.deepEqual(shard1.shard, { index: 1, count: 3 })
  assert.equal(shard1.label, 'integration[shard 1/3]')
  assert.deepEqual(shard1.vitestArgs, shard1.files)
  const combinedShards = [...shard1.files, ...shard2.files, ...shard3.files].sort()
  assert.deepEqual(combinedShards, [...integrationFiles].sort(), 'shards must cover integrationFiles completely with zero overlap')
  assert.equal(new Set(combinedShards).size, integrationFiles.length)
  // LPT balancing equalizes total weight (heavy files count more, so file counts may differ slightly).
  const weightOf = (file: string) => {
    const prio = COLD_SLOW_TEST_PRIORITY.get(file)
    return prio === undefined ? 1 : Math.max(2, Math.round(prio / 10))
  }
  const shardWeights = [shard1, shard2, shard3].map((s) => s.files.reduce((sum, f) => sum + weightOf(f), 0))
  assert.ok(
    Math.max(...shardWeights) - Math.min(...shardWeights) <= 2,
    `shard total weights should stay balanced, got ${shardWeights.join('/')} (files ${shard1.files.length}/${shard2.files.length}/${shard3.files.length})`,
  )
  // Heavy files must be distributed across all 3 shards rather than clustered in shard 1.
  const heavySet = new Set(COLD_SLOW_TEST_PRIORITY.keys())
  for (const s of [shard1, shard2, shard3]) {
    const heavyCount = s.files.filter((f) => heavySet.has(f)).length
    assert.ok(heavyCount >= 3, `${s.label} should receive a fair share of heavy tests, got ${heavyCount}`)
  }

  // `--shard=1/1` on `all` keeps the compact `packages` selector to avoid Windows 32 KiB argv limits.
  const allSingleShard = resolveSuiteSelection(['all', '--shard=1/1'], repoRoot)
  assert.deepEqual(allSingleShard.vitestArgs, ['packages'])
  assert.deepEqual(allSingleShard.files, allFiles)

  assert.throws(() => parseShardSpec('0/3'), /invalid --shard bounds/)
  assert.throws(() => parseShardSpec('4/3'), /invalid --shard bounds/)
  assert.throws(() => parseShardSpec('1/0'), /invalid --shard bounds/)
  assert.throws(() => parseShardSpec('abc'), /invalid --shard value/)
  assert.throws(() => selectShardFiles(['a.test.ts'], { index: 1, count: 2 }), /exceeds matched test file count/)
  assert.throws(() => resolveSuiteSelection(['integration', '--shard'], repoRoot), /usage: --shard/)
  assert.throws(() => resolveSuiteSelection(['integration', '--shard=4/3'], repoRoot), /invalid --shard bounds/)

  const allSel = resolveSuiteSelection(['--', 'all', '--', '--bail=1'], repoRoot)
  assert.equal(allSel.mode, 'all')
  assert.deepEqual(allSel.files, allFiles)
  assert.deepEqual(allSel.vitestArgs, ['packages'])
  assert.deepEqual(allSel.passthrough, ['--bail=1'])

  const pkgSel = resolveSuiteSelection(['--package', 'test-kit'], repoRoot)
  assert.deepEqual(pkgSel.files, ['packages/test-kit/test/test-kit.test.ts'])

  const filesSel = resolveSuiteSelection(
    ['--files', 'packages/test-kit/test/test-kit.test.ts', 'packages/test-kit/test/test-kit.test.ts', '--force-process-isolation'],
    repoRoot,
  )
  assert.deepEqual(filesSel.files, ['packages/test-kit/test/test-kit.test.ts'])
  assert.equal(filesSel.forceIsolate, true)

  assert.throws(() => resolveSuiteSelection(['--package', 'does-not-exist'], repoRoot), /unknown workspace package/)
  assert.throws(() => resolveSuiteSelection(['--package', '../scripts'], repoRoot), /invalid --package/)
  assert.throws(() => resolveSuiteSelection(['--files'], repoRoot), /usage:/)
  assert.throws(() => resolveSuiteSelection(['--files', '../outside.test.ts'], repoRoot), /missing or outside repo/)
  assert.throws(() => resolveSuiteSelection(['--files', 'packages/test-kit/test/no-such-file.test.ts'], repoRoot), /missing or outside repo/)
  assert.throws(() => resolveSuiteSelection(['bogus-mode'], repoRoot), /usage:/)
})

test('test-suites: package routing, CI wiring, exit-2 argument rejection, and invalid Vitest flag propagation', () => {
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

  const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>
  }
  assert.equal(rootPkg.scripts?.['test:isolated'], 'node scripts/test-suites.mjs all --force-process-isolation')

  const ciYml = readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8')
  assert.ok(ciYml.includes('schedule:'), 'ci.yml must include a scheduled trigger for full process isolation')
  assert.ok(ciYml.includes('workflow_dispatch:'), 'ci.yml must allow manual workflow_dispatch runs')
  assert.ok(ciYml.includes('pnpm build && pnpm test:isolated'), 'ci.yml must run pnpm build && pnpm test:isolated')
  assert.ok(ciYml.includes("github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'"))
  assert.ok(ciYml.includes('VITEST_USE_DIST: \'1\''), 'ci.yml must reuse built dist/ via VITEST_USE_DIST=1')
  for (const shardSpec of ['--shard=1/3', '--shard=2/3', '--shard=3/3']) {
    assert.ok(
      ciYml.includes(`pnpm test:integration:run --use-dist ${shardSpec}`),
      `ci.yml must invoke Windows integration ${shardSpec} through pnpm so npm_execpath is set`,
    )
  }

  const env: NodeJS.ProcessEnv = { ...process.env, TEST_CONCURRENCY: '1' }
  for (const badArgs of [
    ['--package', 'does-not-exist'],
    ['--package', '../scripts'],
    ['--files', '../outside.test.ts'],
    ['--files'],
    ['integration', '--shard=0/3'],
    ['integration', '--shard=4/3'],
    ['integration', '--shard=bad'],
  ]) {
    const res = spawnSync(process.execPath, [testSuitesScript, ...badArgs], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
      timeout: 30_000,
    })
    assert.equal(res.status, 2, `expected exit 2 for ${badArgs.join(' ')}, got ${res.status}: ${res.stderr}`)
  }

  const bogusFlag = spawnSync(process.execPath, [testSuitesScript, 'unit', '--bogus-unknown-runner-flag'], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.notEqual(bogusFlag.status, 0, 'invalid pass-through Vitest flag must fail non-zero')
})

test('run-tests.mjs & test-suites.mjs: end-to-end Vitest pass, --force-process-isolation, and failure exit codes', async () => {
  const env: NodeJS.ProcessEnv = { ...process.env, TEST_CONCURRENCY: '1' }
  const scratchDir = path.join(repoRoot, '.helmx', 'test-scratch', `runner-e2e-${process.pid}-${Date.now()}`)
  mkdirSync(scratchDir, { recursive: true })
  const failingFixture = path.join(scratchDir, 'failing.test.ts')
  writeFileSync(
    failingFixture,
    `import assert from 'node:assert/strict'\nimport { test } from 'vitest'\ntest('fails cleanly', () => { assert.equal(1, 2) })\n`,
    'utf8',
  )

  try {
    const [directRes, isoPkgRes, failRes] = await Promise.all([
      runChildAsync(
        process.execPath,
        [runTestsScript, 'packages/test-kit/test/test-kit.test.ts'],
        { cwd: repoRoot, env },
      ),
      runChildAsync(
        process.execPath,
        [testSuitesScript, '--package', 'test-kit', '--force-process-isolation'],
        { cwd: repoRoot, env },
      ),
      runChildAsync(
        process.execPath,
        [testSuitesScript, '--files', path.relative(repoRoot, failingFixture), '--force-process-isolation'],
        { cwd: repoRoot, env },
      ),
    ])

    assert.equal(directRes.status, 0, `run-tests.mjs failed:\n${directRes.stderr}\n${directRes.stdout}`)
    assert.equal(isoPkgRes.status, 0, `test-suites.mjs --package test-kit --force-process-isolation failed:\n${isoPkgRes.stderr}\n${isoPkgRes.stdout}`)
    assert.match(isoPkgRes.stderr, /\[test-suites\] suite package\(test-kit\): 1 file\(s\) \[force-process-isolation\]/)
    assert.notEqual(failRes.status, 0, `failing test must exit non-zero:\n${failRes.stderr}\n${failRes.stdout}`)
  } finally {
    rmSync(scratchDir, { recursive: true, force: true })
  }
})
