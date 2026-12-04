/**
 * Subprocess tests for scripts/test-suites.mjs (the cross-package suite runner).
 *
 * Covers non-zero exit when a test calls process.exit(0) early across the IPC, static
 * shard-worker and isolated-direct scheduling paths, the pass-through extraArgs fallback to
 * native tsx --test, the --package routing contract of every workspace package, malformed
 * test-pool directive refusal (exit 2), and --force-process-isolation wiring in package.json + CI.
 *
 * Split out of build-runner.test.ts so the suite scheduler can run these subprocess tests in
 * parallel with the in-process scripts/lib unit tests.
 *
 * Runner: node:test; every test sets an explicit timeout: 60_000.
 */
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')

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
