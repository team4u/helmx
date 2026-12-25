/**
 * Regression tests for transient Windows rename contention on `cli-token`.
 */
import { test, vi } from 'vitest'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { updateCliCredentials } from '../src/credentials.js'
import { CliError } from '../src/errors.js'
import { useTempDir } from '@helmx/test-kit/node'

const errnoError = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`simulated Windows contention (${code})`), { code })

function fakeWin32Platform(): () => void {
  const real = process.platform
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  return () => Object.defineProperty(process, 'platform', { value: real, configurable: true })
}

const assertNoLeftovers = async (dir: string) =>
  assert.deepEqual((await fsp.readdir(dir)).filter((f) => f.includes('.tmp') || f.includes('.lock')), [])

test('Windows rename contention: transient EPERM/EACCES succeeds; persistent EPERM exhausts backoff and preserves old token', async (t) => {
  const dir1 = useTempDir(t, 'helmx-cli-rename-retry-')
  const dir2 = useTempDir(t, 'helmx-cli-rename-busy-')
  const restorePlatform = fakeWin32Platform()
  const origRename = fsp.rename.bind(fsp)
  let occupied = 0
  let persistent = false
  const stub = vi.spyOn(fsp, 'rename').mockImplementation(async (...args: Parameters<typeof fsp.rename>) => {
    if (persistent) throw errnoError('EPERM')
    if (occupied < 2) { occupied += 1; throw errnoError(occupied === 1 ? 'EPERM' : 'EACCES') }
    return origRename(...args)
  })
  try {
    await fsp.writeFile(path.join(dir1, 'cli-token'), JSON.stringify({ hubUrl: 'http://127.0.0.1:1', token: 'tok-old' }), { mode: 0o600 })
    await updateCliCredentials(dir1, { hubUrl: 'http://127.0.0.1:2', token: 'tok-new' })
    assert.deepEqual(JSON.parse(await fsp.readFile(path.join(dir1, 'cli-token'), 'utf8')), { hubUrl: 'http://127.0.0.1:2', token: 'tok-new' })
    assert.equal(stub.mock.calls.length, 3)
    await assertNoLeftovers(dir1)

    persistent = true
    stub.mockClear()
    const original = `${JSON.stringify({ hubUrl: 'http://127.0.0.1:1', token: 'tok-old' }, null, 2)}\n`
    await fsp.writeFile(path.join(dir2, 'cli-token'), original, { mode: 0o600 })
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const startedAt = Date.now()
    const failure = assert.rejects(
      updateCliCredentials(dir2, { hubUrl: 'http://127.0.0.1:2', token: 'tok-new' }),
      (e: unknown) => e instanceof CliError && e.code === 'credentials_write_failed',
    )
    // Let the real filesystem reach rename before advancing only the retry backoff.
    await vi.waitFor(() => assert.ok(stub.mock.calls.length > 0), { interval: 5, timeout: 10_000 })
    await vi.runAllTimersAsync()
    await failure
    assert.equal(await fsp.readFile(path.join(dir2, 'cli-token'), 'utf8'), original)
    await assertNoLeftovers(dir2)
    const waited = Date.now() - startedAt
    assert.ok(waited >= 1_400 && waited < 10_000, `waited ${waited}ms`)
    assert.ok(stub.mock.calls.length >= 20, `calls=${stub.mock.calls.length}`)
  } finally {
    vi.useRealTimers()
    stub.mockRestore()
    restorePlatform()
  }
})
