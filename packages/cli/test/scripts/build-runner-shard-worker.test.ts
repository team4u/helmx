/**
 * Subprocess tests for scripts/lib/shard-worker.mjs, driven through
 * `node scripts/run-tests.mjs --shard-worker`.
 *
 * Covers per-file isolation of bare top-level before/after/afterEach hooks with per-file
 * timing records and stall warnings, restoration of process.env / mock.method / console /
 * globalThis.fetch (plus the DOM preload's Notification and console restoration) between
 * sequential files, and the ipcQueue mode that pulls files dynamically over IPC.
 *
 * Split out of build-runner.test.ts so the suite scheduler can run these subprocess tests in
 * parallel with the in-process scripts/lib unit tests.
 *
 * Runner: node:test; every test sets an explicit timeout: 60_000.
 */
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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

test('shard-worker: the inter-file URL reset of a dom-shared shard does not leak a hashchange into the next file', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'helmx-shard-nav-leak-'))
  try {
    writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}')
    const manifestPath = path.join(dir, 'manifest.json')
    // File 1 leaves a non-empty hash so the inter-file reset has a fragment to clear (happy-dom
    // then queues a `hashchange` on a zero-delay timer), and digests its own event first.
    writeFileSync(
      path.join(dir, 'dom-hash-leaver.test.ts'),
      `import test from 'node:test'
import assert from 'node:assert/strict'
test('leaves a non-empty hash behind for the inter-file reset', { timeout: 60_000 }, async () => {
  window.history.replaceState(null, '', '#/stale')
  assert.equal(window.location.hash, '#/stale')
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
})
`,
    )
    // File 2 records every navigation event: the reset's `hashchange` must have been dispatched
    // before this file started, not inside its first macrotasks.
    writeFileSync(
      path.join(dir, 'dom-nav-verifier.test.ts'),
      `import test from 'node:test'
import assert from 'node:assert/strict'
const navEvents: string[] = []
window.addEventListener('hashchange', () => { navEvents.push('hashchange') })
window.addEventListener('popstate', () => { navEvents.push('popstate') })
test('sees the URL reset but no stale navigation event from the prior file', { timeout: 60_000 }, async () => {
  assert.equal(window.location.hash, '')
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(navEvents, [], 'the inter-file URL reset must not leak a hashchange into the next file')
})
`,
    )
    writeFileSync(
      manifestPath,
      JSON.stringify({
        pool: 'dom-shared',
        repoRoot: dir,
        files: ['dom-hash-leaver.test.ts', 'dom-nav-verifier.test.ts'],
        testTimeoutMs: 20_000,
      }),
    )

    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const res = await runChildAsync(
      process.execPath,
      [path.join(repoRoot, 'scripts', 'run-tests.mjs'), '--skip-cache-hygiene', '--dom-preload', '--shard-worker', manifestPath],
      { cwd: repoRoot, env },
    )
    assert.equal(res.status, 0, `dom-shared inter-file hashchange leak test failed:\n${res.stderr}\n${res.stdout}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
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

test('shard-worker: a stalled file dumps its recorded failures once (the spec summary never prints when the shard is killed)', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'helmx-shard-stall-dump-'))
  try {
    writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}')
    const manifestPath = path.join(dir, 'manifest-stall-dump.json')
    // F1 fails with a real assertion; the nested suite fails through its child; H2 passes its body
    // but throws in its after hook; H1 stays silent past the stall window (three warnings) before
    // its own timeout cancels it, letting the process drain so the parent test can read the
    // complete stderr.
    writeFileSync(
      path.join(dir, 'stall-dump.test.ts'),
      `import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
test('F1 fails', { timeout: 60_000 }, async () => { assert.equal(await Promise.resolve(1), 2) })
describe('nested suite', { timeout: 60_000 }, () => {
  test('inner fails', { timeout: 60_000 }, () => { throw new Error('inner boom') })
})
test('H2 after hook fails', { timeout: 60_000 }, (t) => {
  t.after(() => { throw new Error('after hook boom') }, { timeout: 60_000 })
})
test('H1 silent', { timeout: 800 }, () => new Promise(() => {}))
`,
    )
    writeFileSync(
      manifestPath,
      JSON.stringify({ pool: 'pure', repoRoot: dir, files: ['stall-dump.test.ts'], stallWarnMs: 100 }),
    )

    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const runTestsScript = path.join(repoRoot, 'scripts', 'run-tests.mjs')
    const res = await runChildAsync(process.execPath, [runTestsScript, '--shard-worker', manifestPath], { cwd: repoRoot, env })
    assert.equal(res.status, 1, `stalled shard-worker must exit 1:\n${res.stderr}\n${res.stdout}`)
    const warnings = res.stderr.match(/\[shard-worker\] stall: no test event for \d+ms while running file 1\/1 stall-dump\.test\.ts/g) ?? []
    assert.ok(warnings.length >= 2, `expected repeated stall warnings:\n${res.stderr}`)

    // One dump per failure batch, placed right after the first stall warning, never repeated.
    const dumps = res.stderr.match(/\[shard-worker\] 4 failed test\(s\) recorded in file 1\/1 stall-dump\.test\.ts before the stall/g) ?? []
    assert.equal(dumps.length, 1, `failure dump must be printed exactly once:\n${res.stderr}`)
    const firstWarning = res.stderr.indexOf('[shard-worker] stall:')
    const dumpAt = res.stderr.indexOf('4 failed test(s) recorded')
    const secondWarning = res.stderr.indexOf('[shard-worker] stall:', firstWarning + 1)
    assert.ok(firstWarning < dumpAt && dumpAt < secondWarning, `dump must sit between the first and second stall warning:\n${res.stderr}`)

    // The user error is the cause of node:test's ERR_TEST_FAILURE wrapper: the dump must carry the
    // original AssertionError header, its source frame, and the expected/actual pair.
    const dumpBlock = res.stderr.slice(dumpAt, secondWarning)
    assert.match(dumpBlock, /✖ F1 fails \(.*stall-dump\.test\.ts:\d+:\d+\)/)
    assert.match(dumpBlock, /AssertionError \[ERR_ASSERTION\]: Expected values to be strictly equal:/)
    assert.match(dumpBlock, /at TestContext\.<anonymous> \(.*stall-dump\.test\.ts:3:/)
    assert.match(dumpBlock, /\n {6}actual: 1\n {6}expected: 2/)
    assert.match(dumpBlock, /✖ inner fails \(/)
    assert.match(dumpBlock, /Error: inner boom\n\s+at TestContext\.<anonymous>/)
    // The subtestsFailed parent only aggregates children that are dumped on their own.
    assert.match(dumpBlock, /✖ nested suite \(.*\): 1 subtest failed/)
    // A hook failure keeps its headline (the body itself passed) and shows the hook's own error.
    assert.match(dumpBlock, /✖ H2 after hook fails \(.*\)\n\s+failed running after hook: Error: after hook boom\n\s+at /)
    assert.doesNotMatch(dumpBlock, /ERR_TEST_FAILURE/, 'the wrapper error must not replace the user error')
    // The spec summary still prints normally once the file drains: no duplicated failure list in stdout.
    assert.match(res.stdout, /✖ failing tests:/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('shard-worker: fail-fast aborts (exit 124) with active handle diagnostics when leaked handles stall post-test drain', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'helmx-shard-drain-abort-'))
  try {
    writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}')
    const manifestPath = path.join(dir, 'manifest-drain-abort.json')
    writeFileSync(
      path.join(dir, 'leaked-server.test.ts'),
      `import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
test('fails and leaks a listening server', { timeout: 60_000 }, async () => {
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  assert.fail('simulated failure before server.close()')
})
`,
    )
    writeFileSync(
      manifestPath,
      JSON.stringify({
        pool: 'pure',
        repoRoot: dir,
        files: ['leaked-server.test.ts'],
        stallWarnMs: 120,
        drainAbortMs: 300,
        stallAbortMs: 5_000,
      }),
    )

    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const runTestsScript = path.join(repoRoot, 'scripts', 'run-tests.mjs')
    const res = await runChildAsync(process.execPath, [runTestsScript, '--shard-worker', manifestPath], { cwd: repoRoot, env })
    assert.equal(res.status, 124, `hung drain shard must fail-fast with exit 124:\n${res.stderr}\n${res.stdout}`)
    assert.match(
      res.stderr,
      /\[shard-worker\] abort: hung for \d+ms while running file 1\/1 leaked-server\.test\.ts \(last event: test:fail, phase: post-test-drain, active handles: .*Server×\d+.*\); exiting 124/,
      `abort line must name file, post-test-drain phase, and leaked Server handle:\n${res.stderr}`,
    )
    assert.match(res.stderr, /simulated failure before server\.close\(\)/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
