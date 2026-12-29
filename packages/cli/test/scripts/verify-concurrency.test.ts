import assert from 'node:assert/strict'
import { readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { deferred } from '@helmx/test-kit'
import { useTempDir } from '@helmx/test-kit/node'
import { test } from 'vitest'
import { reapFlights, tryAcquireFlight, withFlight } from '../../../../scripts/lib/singleflight.mjs'
import { planTestCasRun } from '../../../../scripts/lib/test-cas.mjs'
import { runTestFlights } from '../../../../scripts/lib/test-flight.mjs'
import { runParallelTypecheck } from '../../../../scripts/typecheck.mjs'
import { runChildAsync, scriptsDir, writeTree } from './helpers.js'

test('a crashed owner is reclaimed once and waiters only use a published result', async t => {
  const casRoot = useTempDir(t, 'verify-owner-')
  const source = `
    import { withFlight, tryAcquireFlight } from ${JSON.stringify(pathToFileURL(path.join(scriptsDir, 'lib/singleflight.mjs')).href)}
    import { existsSync, writeFileSync } from 'node:fs'
    import { setImmediate } from 'node:timers/promises'
    const options = { casRoot: process.cwd(), key: 'test' }
    if (process.argv[1] === 'crash') {
      if (!tryAcquireFlight(options)) throw new Error('already claimed')
      process.exit(17)
    }
    await withFlight(options, async () => {
      if (existsSync('pass')) return
      await setImmediate()
      writeFileSync('pass', 'ok', { flag: 'wx' })
      console.log('executed')
    })
  `
  const child = (mode: string) => runChildAsync(process.execPath, ['--input-type=module', '-e', source, mode], { cwd: casRoot })
  assert.equal((await child('crash')).status, 17)
  const peers = await Promise.all([child('run'), child('run'), child('run')])
  for (const result of peers) assert.equal(result.status, 0, result.stderr)
  assert.equal(peers.filter(r => r.stdout.includes('executed')).length, 1)
  assert.equal((await child('crash')).status, 17)
  reapFlights(casRoot)
  assert.deepEqual(readdirSync(path.join(casRoot, 'flights')), [])
})

test('cancellation leaves the owner intact, independent work proceeds and failed owners release', async t => {
  const options = { casRoot: useTempDir(t, 'verify-abort-'), key: 'shared' }
  await assert.rejects(withFlight(options, async () => {
    const controller = new AbortController()
    const waiting = withFlight({ ...options, signal: controller.signal }, () => assert.fail('waiter ran'))
    controller.abort()
    await assert.rejects(waiting, { name: 'AbortError' })
    reapFlights(options.casRoot)
    assert.equal(tryAcquireFlight(options), null)
    await assert.rejects(withFlight({ ...options, waitMs: 0 }, () => assert.fail('stole lease')), /Timed out.*shared/)
    assert.equal(await withFlight({ ...options, key: 'other' }, () => 7), 7)
    throw new Error('owner failed')
  }), /owner failed/)
  assert.equal(await withFlight(options, () => 9), 9)
})

function testPlan(root: string) {
  writeTree(root, {
    'packages/fixture/package.json': JSON.stringify({ name: '@helmx/fixture' }),
    'packages/fixture/test/a.test.ts': 'export const a = 1',
    'packages/fixture/test/b.test.ts': 'export const b = 1',
    'packages/fixture/test/c.test.ts': 'export const c = 1',
  })
  return planTestCasRun({ repoRoot: root, casRoot: path.join(root, 'cache'), env: {}, extraDeps: {} })
}

test.for([0, 19])('overlap runs independent files before waiting, then checks the owner exit %i', async (code, t) => {
  const plan = testPlan(useTempDir(t, 'verify-overlap-'))
  const [a, b, c] = plan.filesToRun as [string, string, string]
  const entered = deferred<void>()
  const release = deferred<void>()
  const owner = runTestFlights(plan, [a, b], async files => {
    entered.resolve()
    await release.promise
    assert.deepEqual(files, [a, b])
    return code
  })
  await entered.promise
  const batches: string[][] = []
  const peer = runTestFlights(plan, [b, c], async files => {
    batches.push(files)
    release.resolve()
    return 0
  })
  assert.deepEqual(await Promise.all([owner, peer]), [code, 0])
  assert.deepEqual(batches, code ? [[c], [b]] : [[c]])
  const remaining: string[] = []
  await runTestFlights(plan, [a, b, c], async files => { remaining.push(...files); return 0 })
  assert.deepEqual(remaining, code ? [a] : [])
})

test('concurrent cold typechecks share one compiler result and revalidate non-root imports', async t => {
  const casRoot = useTempDir(t, 'verify-ts-store-')
  const peers = Array.from({ length: 3 }, () => useTempDir(t, 'verify-ts-peer-'))
  const project = 'tsconfig.json'
  for (const dir of peers) writeTree(dir, {
    [project]: JSON.stringify({ files: ['entry.ts'], compilerOptions: { incremental: true, tsBuildInfoFile: '.cache/project.tsbuildinfo', module: 'NodeNext' } }),
    'entry.ts': "import { x } from './dep.js'; export const answer: number = x",
    'dep.ts': 'export const x = 1',
  })
  const check = async (root: string) => {
    const results: boolean[] = []
    const code = await runParallelTypecheck({ repoRoot: root, casRoot, env: {}, handleSignals: false, targets: [{ project, label: project }],
      onTargetResult: event => results.push(event.skipped) })
    assert.equal(code, 0)
    assert.equal(results.length, 1)
    return results[0]
  }
  assert.equal((await Promise.all(peers.map(check))).filter(hit => !hit).length, 1)
  writeFileSync(path.join(peers[1]!, 'dep.ts'), 'export const x = 2')
  assert.deepEqual(await Promise.all(peers.map(check)), [true, false, true])
})
