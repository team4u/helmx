/** Unit tests for safe-test-assert, test-runtime, process-supervisor, and test-tiers. */
import { useTempDir } from '@helmx/test-kit/node'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'vitest'
import { buildTestWorkerEnv, createDiagLogger, DEFAULT_SUITE_TIMEOUT_MS, formatDiag, ISOLATED_SUITE_TIMEOUT_MS, parseSuiteTimeoutMs, pnpmFallbackNodePath, resolveVitestCli, SIGNAL_EXIT_CODES, suiteTimeoutMs } from '../../../../scripts/lib/test-runtime.mjs'
import { anyGroupAlive, buildParentDeathWatchdogScript, createParentDeathWatchdog, groupAlive, SIGNAL_EXIT_CODES as SUPERVISOR_SIGNAL_EXIT_CODES, signalToExitCode, superviseChild, terminateProcessTree, watchDrain } from '../../../../scripts/lib/process-supervisor.mjs'
import { ALL_SUITE_ENTRIES, PACKAGE_TIERS, SUITES, TEST_SUFFIXES } from '../../../../scripts/lib/test-tiers.mjs'
import { makeCyclicDomEl, repoRoot, runChildAsync, runScriptSync } from './helpers.js'

test('native test loader resolves linked TypeScript exports to workspace source', async () => {
  const result = await runChildAsync(process.execPath, [
    '--preserve-symlinks', '--experimental-import-meta-resolve',
    '--import', './scripts/lib/vitest-native.mjs', '--input-type=module', '--eval', `
      import assert from 'node:assert/strict';
      const parent = new URL('./packages/plugins/test/git-diff.test.ts', import.meta.url).href;
      for (const [specifier, source] of [
        ['@helmx/plugin-client', 'plugin-client/src/index.ts'],
        ['@helmx/plugin-client/pure', 'plugin-client/src/pure.ts'],
        ['@helmx/ui', 'ui/src/index.ts'],
      ]) {
        const expected = new URL('./packages/' + source, import.meta.url).href;
        assert.equal(import.meta.resolve(specifier, parent), expected);
        const linked = new URL('./packages/plugins/node_modules/@helmx/' + source, import.meta.url).href;
        assert.equal(import.meta.resolve(linked), expected);
      }
    `,
  ], { cwd: repoRoot })
  assert.equal(result.status, 0, result.stderr)
})

const DOM_TAG = '[DOM <div#card.box.active>]'

test('safe-test-assert: compares raw values before sanitizing (no false passes on deep/Date/Map/Set/long-array diffs) and wraps notDeepEqual/notDeepStrictEqual', async () => {
  await import(pathToFileURL(path.join(repoRoot, 'scripts', 'lib', 'safe-test-assert.mjs')).href)
  const looseAssert: typeof import('node:assert') = (await import('node:assert')).default
  const strictAssert: typeof import('node:assert/strict') = (await import('node:assert/strict')).default
  const { deepStrictEqual: esmDeepStrictEqual, notDeepStrictEqual: esmNotDeepStrictEqual } = await import('node:assert/strict')
  const bothDeep = [[looseAssert.deepEqual, 'deepEqual'], [strictAssert.deepStrictEqual, 'deepStrictEqual']] as const

  const el = makeCyclicDomEl('card')
  const elStructuralClone = makeCyclicDomEl('card')
  const elOther = makeCyclicDomEl('other-card')
  const t0 = performance.now()

  const makeSame = () => ({
    el, nested: { a: { b: { c: 1 } } }, at: new Date('2026-01-01T00:00:00.000Z'),
    re: /helmx-\d+/gi, map: new Map([['k', 1]]), set: new Set(['x', 'y']),
    arr: [el, ...Array.from({ length: 140 }, (_, i) => i)],
  })
  looseAssert.deepEqual(makeSame(), makeSame())
  strictAssert.deepStrictEqual(makeSame(), makeSame())

  const assertPairThrows = (a: unknown, b: unknown, check: (err: assert.AssertionError, op: string) => void) => {
    for (const [fn, op] of bothDeep) {
      assert.throws(() => fn(a, b), (err: unknown) => { assert.ok(err instanceof assert.AssertionError); check(err, op); return true })
    }
  }

  const deepA = { el, level1: { level2: { level3: 1 } } }
  const deepB = { el, level1: { level2: { level3: 2 } } }
  assertPairThrows(deepA, deepB, (err, op) => assert.deepEqual([err.operator, (err.actual as Record<string, unknown>).el], [op, DOM_TAG]))
  assertPairThrows({ el, at: new Date('2026-01-01T00:00:00.000Z') }, { el, at: new Date('2026-01-02T00:00:00.000Z') }, (err) => {
    const a = (err.actual as { at?: unknown }).at, e = (err.expected as { at?: unknown }).at
    assert.ok(a instanceof Date && a.toISOString() === '2026-01-01T00:00:00.000Z' && e instanceof Date && e.toISOString() === '2026-01-02T00:00:00.000Z')
  })
  assert.throws(() => strictAssert.deepStrictEqual({ el, re: /alpha/i }, { el, re: /beta/g }), (err: unknown) => {
    const re = err instanceof assert.AssertionError ? (err.actual as { re?: unknown }).re : undefined
    return re instanceof RegExp && re.source === 'alpha' && re.flags === 'i'
  })
  assertPairThrows({ el, m: new Map([['k', 1]]) }, { el, m: new Map([['k', 2]]) }, (err) => {
    const a = (err.actual as { m?: unknown }).m, e = (err.expected as { m?: unknown }).m
    assert.ok(a instanceof Map && a.get('k') === 1 && e instanceof Map && e.get('k') === 2)
  })
  assert.throws(() => strictAssert.deepStrictEqual(new Map([['node', el]]), new Map()), (err: unknown) =>
    err instanceof assert.AssertionError && err.actual instanceof Map && err.actual.get('node') === DOM_TAG,
  )
  assertPairThrows({ el, s: new Set(['a', 'b']) }, { el, s: new Set(['a', 'c']) }, (err) => {
    const a = (err.actual as { s?: unknown }).s, e = (err.expected as { s?: unknown }).s
    assert.ok(a instanceof Set && a.has('b') && e instanceof Set && e.has('c'))
  })
  assert.throws(() => strictAssert.deepStrictEqual(new Set([el]), new Set()), (err: unknown) =>
    err instanceof assert.AssertionError && err.actual instanceof Set && err.actual.has(DOM_TAG),
  )
  const longPrefix = [el, ...Array.from({ length: 140 }, (_, i) => i)]
  assertPairThrows([...longPrefix, 'tail-a'], [...longPrefix, 'tail-b'], (err) => assert.equal((err.actual as unknown[])[0], DOM_TAG))

  assert.throws(() => strictAssert.notDeepStrictEqual([el], [el]), (err: unknown) => {
    assert.ok(err instanceof assert.AssertionError && err.operator === 'notDeepStrictEqual')
    assert.deepEqual(err.actual, [DOM_TAG])
    return true
  })
  assert.throws(() => looseAssert.notDeepEqual([el], [el]), (err: unknown) => err instanceof assert.AssertionError && err.operator === 'notDeepEqual')
  assert.throws(() => strictAssert.notDeepStrictEqual(el, el), (err: unknown) => err instanceof assert.AssertionError && err.actual === DOM_TAG)
  assert.throws(() => looseAssert.notDeepEqual([el], [elStructuralClone]), (err: unknown) =>
    err instanceof assert.AssertionError && err.operator === 'notDeepEqual' && Array.isArray(err.expected) && err.expected[0] === `${DOM_TAG} #2`,
  )
  strictAssert.notDeepStrictEqual([el], [])
  looseAssert.notDeepEqual([el], [elOther])
  assert.throws(() => esmDeepStrictEqual(deepA, deepB), (err: unknown) => err instanceof assert.AssertionError && err.operator === 'deepStrictEqual')
  assert.throws(() => esmNotDeepStrictEqual([el], [el]), (err: unknown) => err instanceof assert.AssertionError && err.operator === 'notDeepStrictEqual')
  const customErr = new TypeError('custom-deep-fail')
  assert.throws(() => strictAssert.deepStrictEqual({ el, v: 1 }, { el, v: 2 }, customErr), (err) => err === customErr)
  assert.ok(performance.now() - t0 < 500)
})

test('test-runtime: suiteTimeoutMs, pnpmFallbackNodePath, resolveVitestCli, buildTestWorkerEnv, SIGNAL_EXIT_CODES, and formatDiag preserve all runner contracts', (t) => {
  assert.equal(SIGNAL_EXIT_CODES, SUPERVISOR_SIGNAL_EXIT_CODES)
  assert.deepEqual(SIGNAL_EXIT_CODES, { SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGTERM: 143 })
  assert.equal(formatDiag('run-tests', 'ready'), '[run-tests] ready')
  const captured: string[] = []
  createDiagLogger('test-suites', (line) => captured.push(line))('scheduled 3 shards')
  assert.deepEqual(captured, ['[test-suites] scheduled 3 shards'])

  const timeoutEnvKey = ['HELMX', 'TEST', 'SUITE', 'TIMEOUT', 'MS'].join('_')
  for (const [raw, expected] of [[undefined, DEFAULT_SUITE_TIMEOUT_MS], ['', DEFAULT_SUITE_TIMEOUT_MS], ['45000', 45_000]] as const) {
    assert.equal(parseSuiteTimeoutMs(raw), expected)
  }
  for (const bad of ['0', '-10', '12.5', 'NaN', 'abc']) assert.throws(() => parseSuiteTimeoutMs(bad), /positive integer ms required/)
  assert.equal(suiteTimeoutMs({ env: {}, prefix: 'run-tests' }), DEFAULT_SUITE_TIMEOUT_MS)
  assert.equal(suiteTimeoutMs({ env: { [timeoutEnvKey]: '120000' }, prefix: 'run-tests' }), 120_000)
  // Process isolation is 2 to 3 times slower than the warm mode, so its own budget must never shrink back toward
  // the warm default; an explicit suite timeout override still wins over it.
  assert.equal(suiteTimeoutMs({ env: {}, defaultMs: ISOLATED_SUITE_TIMEOUT_MS }), ISOLATED_SUITE_TIMEOUT_MS)
  assert.ok(ISOLATED_SUITE_TIMEOUT_MS >= 2 * DEFAULT_SUITE_TIMEOUT_MS, `isolated budget ${ISOLATED_SUITE_TIMEOUT_MS}ms must be >= 2x default ${DEFAULT_SUITE_TIMEOUT_MS}ms`)
  assert.equal(suiteTimeoutMs({ env: { [timeoutEnvKey]: '120000' }, defaultMs: ISOLATED_SUITE_TIMEOUT_MS }), 120_000)
  let invalidDiag = ''
  assert.throws(() => suiteTimeoutMs({ env: { [timeoutEnvKey]: '0' }, prefix: 'run-tests', onInvalid: (msg) => { invalidDiag = msg; throw new Error('rejected') } }), /rejected/)
  assert.ok(invalidDiag.startsWith('[run-tests] invalid HELMX_TEST_SUITE_TIMEOUT_MS'))

  for (const script of ['run-tests.mjs', 'test-suites.mjs']) {
    const res = runScriptSync(script, ['unit'], { env: { ...process.env, [timeoutEnvKey]: '0' }, timeout: 30_000 })
    assert.equal(res.status, 2, res.stderr)
    assert.ok(res.stderr.includes('invalid HELMX_TEST_SUITE_TIMEOUT_MS'))
  }

  assert.equal(pnpmFallbackNodePath(repoRoot), path.join(repoRoot, 'node_modules', '.pnpm', 'node_modules'))
  assert.equal(pnpmFallbackNodePath(useTempDir(t, 'helmx-runtime-empty-')), '')

  const baseEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', NODE_PATH: '/custom/node_path' }
  const nodeEnv = buildTestWorkerEnv({ repoRoot, baseEnv, forceIsolate: false })
  assert.deepEqual(Object.keys(nodeEnv).filter((k) => k.startsWith('HELMX_')), [])
  assert.equal(nodeEnv.NODE_COMPILE_CACHE, path.join(repoRoot, 'node_modules', '.cache', 'v8-compile-cache'))
  assert.ok(nodeEnv.NODE_PATH?.endsWith(`${path.delimiter}/custom/node_path`))
  assert.equal(nodeEnv.NODE_OPTIONS, undefined)
  assert.deepEqual([nodeEnv.VITEST_FORCE_ISOLATE, nodeEnv.VITEST_USE_DIST], [undefined, undefined])

  const distEnv = buildTestWorkerEnv({ repoRoot, baseEnv, useDist: true })
  assert.equal(distEnv.VITEST_USE_DIST, '1')
  assert.deepEqual(Object.keys(distEnv).filter((k) => k.startsWith('HELMX_')), [])
  assert.equal(buildTestWorkerEnv({ repoRoot, baseEnv: { ...baseEnv, VITEST_USE_DIST: '0' }, useDist: true }).VITEST_USE_DIST, '0')

  const isoEnv = buildTestWorkerEnv({ repoRoot, baseEnv: { NODE_COMPILE_CACHE: '/custom/cache', NODE_OPTIONS: '--max-old-space-size=2048 --trace-warnings' }, forceIsolate: true })
  assert.equal(isoEnv.NODE_COMPILE_CACHE, '/custom/cache')
  assert.equal(isoEnv.NODE_OPTIONS, '--max-old-space-size=2048 --trace-warnings')
  assert.equal(isoEnv.VITEST_FORCE_ISOLATE, '1')
  const twiceEnv = buildTestWorkerEnv({ repoRoot, baseEnv: isoEnv, forceIsolate: true })
  assert.deepEqual([twiceEnv.NODE_OPTIONS, twiceEnv.NODE_PATH], [isoEnv.NODE_OPTIONS, isoEnv.NODE_PATH])

  const vitestCli = resolveVitestCli(repoRoot)
  assert.ok(existsSync(vitestCli))
  assert.match(vitestCli, /vitest\.(mjs|js)$/)
})

test('process-supervisor: signal mapping, group liveness, drain watcher, tree termination, and parent-death watchdog protocol', async () => {
  for (const [sig, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGQUIT', 131], ['SIGTERM', 143], ['SIGUSR1', 1], [null, 1], [undefined, 1]] as const) {
    assert.equal(signalToExitCode(sig), code)
  }
  for (const pid of [null, 0, -123] as const) assert.equal(groupAlive(pid), false)
  assert.deepEqual([groupAlive(process.pid, 'win32'), anyGroupAlive([process.pid], 'win32')], [false, false])

  let immediateCount = 0
  watchDrain({ isDrained: () => true, checkImmediately: true, onDrained: () => { immediateCount += 1 } })
  assert.equal(immediateCount, 1)

  let ticks = 0, drainedResult = false, lastResortFired = false, backstopFired = false
  await new Promise<void>((r) => watchDrain({ isDrained: () => ++ticks >= 2, pollMs: 15, lastResortMs: 2_000, onDrained: () => { drainedResult = true; r() }, onLastResort: () => { lastResortFired = true; r() } }))
  assert.deepEqual([drainedResult, lastResortFired], [true, false])
  await new Promise<void>((r) => watchDrain({ isDrained: () => false, pollMs: 15, lastResortMs: 45, onDrained: () => r(), onLastResort: () => { backstopFired = true; r() } }))
  assert.equal(backstopFired, true)

  const winWatchdog = createParentDeathWatchdog({ platform: 'win32' })
  assert.deepEqual([winWatchdog.active, winWatchdog.pid], [false, null])
  assert.doesNotThrow(() => { winWatchdog.track(12345); winWatchdog.untrack(12345); winWatchdog.disarm() })
  const watchdogSrc = buildParentDeathWatchdogScript(750)
  for (const token of ["line === 'ok'", "line.startsWith('+')", "line.startsWith('-')", '750']) assert.ok(watchdogSrc.includes(token))

  if (process.platform !== 'win32') {
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' })
    assert.ok(sleeper.pid != null && sleeper.pid > 0)
    const sleeperPid = sleeper.pid
    const watchdog = createParentDeathWatchdog({ escalationMs: 300 })
    try {
      assert.deepEqual([watchdog.active, groupAlive(sleeperPid), anyGroupAlive([sleeperPid])], [true, true, true])
      watchdog.track(sleeperPid); watchdog.untrack(sleeperPid); watchdog.disarm(); watchdog.disarm()
      const exitPromise = new Promise<void>((r) => sleeper.once('exit', () => r()))
      const term = terminateProcessTree(sleeperPid, { signal: 'SIGTERM', graceMs: 500, label: 'test-supervisor' })
      try {
        await exitPromise
        await new Promise<void>((resolve, reject) => watchDrain({
          isDrained: () => !groupAlive(sleeperPid), pollMs: 25, lastResortMs: 5_000, checkImmediately: true,
          onDrained: () => resolve(), onLastResort: () => reject(new Error(`pid ${sleeperPid} did not drain`)),
        }))
        assert.equal(groupAlive(sleeperPid), false)
      } finally { term.cancel() }
    } finally {
      watchdog.disarm()
      if (groupAlive(sleeperPid)) terminateProcessTree(sleeperPid, { signal: 'SIGKILL', graceMs: 0 })
    }
  }
})

test('supervision preserves timeout status through a competing abort and removes signal listeners after drain', async () => {
  const controller = new AbortController()
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: process.platform !== 'win32', stdio: 'ignore' })
  const stops: string[] = []
  const before = process.listenerCount('SIGQUIT')
  try {
    const exit = await superviseChild(child, {
      signal: controller.signal, signals: ['SIGQUIT'], label: 'deadline',
      timeout: { ms: 10, reason: 'deadline' }, cleanupGraceMs: 200, lastResortMs: 10_000,
      onStop(reason) { stops.push(reason); controller.abort() },
    })
    assert.deepEqual([exit.code, exit.stop, stops, process.listenerCount('SIGQUIT')], [124, 'drained', ['deadline'], before])
    assert.equal(groupAlive(child.pid), false)
    assert.ok(child.exitCode !== null || child.signalCode !== null)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
})

test('test-tiers: single tier metadata module exports frozen disjoint suites and derived PACKAGE_TIERS', () => {
  for (const obj of [SUITES, SUITES.unit, SUITES.integration, ALL_SUITE_ENTRIES, PACKAGE_TIERS]) assert.ok(Object.isFrozen(obj))
  assert.deepEqual(TEST_SUFFIXES, ['.test.ts', '.test.tsx'])
  assert.deepEqual(ALL_SUITE_ENTRIES, [...SUITES.unit, ...SUITES.integration])
  for (const [k, tier] of [['protocol', 'unit'], ['kernel', 'integration'], ['cli/test/launcher', 'integration'], ['cli/test/scripts', 'integration'], ['env-io/test/update', 'integration']] as const) {
    assert.equal(PACKAGE_TIERS[k], tier)
  }
})
