/**
 * Unit tests for the test worker runtime: scripts/lib/safe-test-assert.mjs (raw-value
 * comparison before sanitizing deep diffs), scripts/lib/test-runtime.mjs (suite timeouts,
 * worker env, tsx loader args, diagnostics), scripts/lib/process-supervisor.mjs (signal
 * mapping, group liveness, drain watcher, tree termination, parent-death watchdog) and
 * scripts/lib/test-tiers.mjs (suite tier metadata).
 *
 * Split out of build-runner.test.ts so the suite scheduler can run it in parallel.
 *
 * Runner: node:test; every test sets an explicit timeout: 60_000.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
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
} from '../../../../scripts/lib/test-runtime.mjs'
import {
  anyGroupAlive,
  buildParentDeathWatchdogScript,
  createParentDeathWatchdog,
  groupAlive,
  SIGNAL_EXIT_CODES as SUPERVISOR_SIGNAL_EXIT_CODES,
  signalToExitCode,
  terminateProcessTree,
  watchDrain,
} from '../../../../scripts/lib/process-supervisor.mjs'
import {
  ALL_SUITE_ENTRIES,
  PACKAGE_TIERS,
  SUITES,
  TEST_SUFFIXES,
} from '../../../../scripts/lib/test-tiers.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')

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
  assert.equal(PACKAGE_TIERS['cli/test/scripts'], 'integration')
  assert.equal(PACKAGE_TIERS['env-io/test/update'], 'integration')
})
