/**
 * `@helmx/platform` AccountService contract: scrypt setup/login, SHA-256 token digests,
 * cross-process setup/login races, sparse token slots, auth_state_conflict, corrupt lock failure,
 * snapshot cache & invalidation, ABA guard, missing dataDir, and beforeRename/retry final-write guards.
 */
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test, vi } from 'vitest'
import { JsonConfigFile, readJsonFileOptional } from '@helmx/env-io'
import { deferred, waitFor } from '@helmx/test-kit'
import { sanitizedHostEnv, snapshotFiles, useTempDir as makeTempDir } from '@helmx/test-kit/node'
import { AccountService } from '../src/index.js'
import type { ChildOutcome } from './helpers/account-child.js'
import {
  expectConfigVeto,
  guardUntilHostCloses,
  isHelmx,
} from './helpers/platform-fixtures.js'

const PLATFORM_DIR = fileURLToPath(new URL('../', import.meta.url))
// Use the parent's source/dist selection even when a stale platform build is present.
const CHILD_RUNNER_ARGS = ['--import', new URL('../../../scripts/lib/vitest-native.mjs', import.meta.url).href, 'test/helpers/account-child.ts']

interface PersistedAuth { passwordSalt: string; passwordHash: string; tokens: Record<string, { digest: string; createdAt: string }> }

function collect(child: ChildProcess & { stdout: NonNullable<ChildProcess['stdout']>; stderr: NonNullable<ChildProcess['stderr']> }): Promise<ChildOutcome> {
  return new Promise((resolve, reject) => {
    let stdout = ''; let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (c: string) => { stdout += c })
    child.stderr.setEncoding('utf8').on('data', (c: string) => { stderr += c })
    child.on('error', reject).on('close', (code) => {
      const last = stdout.trim().split('\n').pop()
      if (code !== 0 || !last) reject(new Error(`child exited ${code}: ${stderr}`))
      else try { resolve(JSON.parse(last) as ChildOutcome) } catch (e) { reject(e) }
    })
  })
}

async function runAccountRace(t: Parameters<typeof makeTempDir>[0], dataDir: string, password: string, mode: 'setup' | 'login', count: number): Promise<ChildOutcome[]> {
  const barrierDir = makeTempDir(t, 'helmx-account-barrier-')
  const children = Array.from({ length: count }, () =>
    spawn(process.execPath, [...CHILD_RUNNER_ARGS, mode, dataDir, password, barrierDir], { cwd: PLATFORM_DIR, env: sanitizedHostEnv(), stdio: ['ignore', 'pipe', 'pipe'] }),
  )
  try {
    await waitFor(() => readdirSync(barrierDir).filter((n) => n.endsWith('.ready')).length === count, { timeoutMs: 30_000 })
    await fsp.writeFile(join(barrierDir, 'go'), '', 'utf8')
    return await Promise.all(children.map(collect))
  } finally {
    for (const c of children) if (c.exitCode === null) c.kill()
  }
}

async function readAuth(dataDir: string): Promise<{ config: Record<string, unknown>; auth: PersistedAuth }> {
  const config = (await readJsonFileOptional(join(dataDir, 'config.json'))) as Record<string, unknown>
  return { config, auth: config['auth'] as PersistedAuth }
}

const assertNoLockLeft = async (dataDir: string) => {
  assert.equal(existsSync(`${join(await fsp.realpath(dataDir), 'config.json')}.lock`), false)
}

describe('AccountService', { concurrent: true }, () => {
  test('account policy: single setup, stable error codes, digests without plaintext, and sparse token slots', async (t) => {
    const dataDir = makeTempDir(t, 'helmx-account-policy-')
    const account = new AccountService(dataDir)
    assert.deepEqual(await account.status(), { configured: false })

    await assert.rejects(() => account.setup('short'), isHelmx('weak_password', 400))
    await assert.rejects(() => account.setup(''), /password must be at least 8 characters/)
    await assert.rejects(() => account.login('some password'), isHelmx('auth_not_setup', 409))
    assert.equal(existsSync(join(dataDir, 'config.json')), false)

    const { token } = await account.setup('correct horse battery staple')
    assert.match(token, /^[0-9a-f]{64}$/)
    assert.deepEqual(await account.status(), { configured: true })
    await assert.rejects(() => account.setup('another password 99'), isHelmx('already_setup', 409))

    const raw = await fsp.readFile(join(dataDir, 'config.json'), 'utf8')
    assert.ok(!raw.includes('correct horse') && !raw.includes(token))
    const { auth } = await readAuth(dataDir)
    assert.match(auth.passwordSalt, /^[0-9a-f]{32}$/)
    assert.match(auth.passwordHash, /^[0-9a-f]{128}$/)
    assert.deepEqual(Object.keys(auth.tokens), ['t1'])

    await assert.rejects(() => account.login('wrong password!!'), isHelmx('invalid_credentials', 401))
    const { token: token2 } = await account.login('correct horse battery staple')
    assert.notEqual(token, token2)
    assert.equal(await account.verifyToken(token), true)
    assert.equal(await account.verifyToken(token2), true)
    for (const bad of ['f'.repeat(64), '', 'anonymous', '0'.repeat(64)]) assert.equal(await account.verifyToken(bad), false)

    // Sparse token table: revoke t2, add external t3 -> next logins take t2 then t4
    const extTok = randomBytes(32).toString('hex')
    await new JsonConfigFile(join(dataDir, 'config.json')).update((cur) => {
      const a = cur['auth'] as { tokens: Record<string, unknown> }
      const { t2: _r, ...rest } = a.tokens
      return { ...cur, auth: { ...a, tokens: { ...rest, t3: { digest: createHash('sha256').update(extTok).digest('hex'), createdAt: new Date().toISOString() } } } }
    })
    const { token: t3rd } = await account.login('correct horse battery staple')
    assert.deepEqual(Object.keys((await readAuth(dataDir)).auth.tokens), ['t1', 't3', 't2'])
    assert.equal(await account.verifyToken(token2), false)
    assert.equal(await account.verifyToken(extTok), true)
    const { token: t4th } = await account.login('correct horse battery staple')
    assert.deepEqual(Object.keys((await readAuth(dataDir)).auth.tokens), ['t1', 't3', 't2', 't4'])
    assert.ok(await account.verifyToken(t3rd) && await account.verifyToken(t4th))
    await assertNoLockLeft(dataDir)
  })

  test('in-process & cross-process races: single winner on setup, concurrent logins + foreign keys preserved', async (t) => {
    // 1. In-process concurrent setup + foreign interleave
    const d1 = makeTempDir(t, 'helmx-account-inst-')
    const res = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => new AccountService(d1).setup(`instance-pw-${i}-12345678`)))
    const ok = res.filter((r): r is PromiseFulfilledResult<{ token: string }> => r.status === 'fulfilled')
    assert.equal(ok.length, 1)
    assert.equal(await new AccountService(d1).verifyToken(ok[0]!.value.token), true)

    const d2 = makeTempDir(t, 'helmx-account-interleave-')
    const foreign = new JsonConfigFile(join(d2, 'config.json'))
    await Promise.all([new AccountService(d2).setup('interleave-pw-12345678'), foreign.update({ theme: 'dark' }), foreign.update({ locale: 'zh-CN' })])
    const { config, auth } = await readAuth(d2)
    assert.ok(auth && config['theme'] === 'dark' && config['locale'] === 'zh-CN')

    // 2. Cross-process setup race
    const d3 = makeTempDir(t, 'helmx-account-xsetup-')
    const setupOuts = await runAccountRace(t, d3, 'xproc-setup-pw-12345678', 'setup', 3)
    const winners = setupOuts.filter((o) => o.ok)
    assert.equal(winners.length, 1)
    for (const loser of setupOuts.filter((o) => !o.ok)) assert.equal(loser.code, 'already_setup')
    assert.deepEqual(Object.keys((await readAuth(d3)).auth.tokens), ['t1'])
    assert.equal(await new AccountService(d3).verifyToken(winners[0]!.token!), true)
    await assertNoLockLeft(d3)

    // 3. Cross-process concurrent logins + foreign writer
    const d4 = makeTempDir(t, 'helmx-account-xlogin-')
    const acct4 = new AccountService(d4)
    const { token: setupTok } = await acct4.setup('xproc-login-pw-12345678')
    const f4 = new JsonConfigFile(join(d4, 'config.json'))
    const [loginOuts] = await Promise.all([runAccountRace(t, d4, 'xproc-login-pw-12345678', 'login', 3), f4.update({ theme: 'dark' }), f4.update({ locale: 'zh-CN' })])
    const issued = loginOuts.map((o) => { assert.equal(o.ok, true); return o.token! })
    assert.equal(new Set(issued).size, 3)
    const r4 = await readAuth(d4)
    assert.deepEqual(Object.keys(r4.auth.tokens), ['t1', 't2', 't3', 't4'])
    assert.deepEqual([r4.config['theme'], r4.config['locale']], ['dark', 'zh-CN'])
    for (const tok of [setupTok, ...issued]) assert.equal(await acct4.verifyToken(tok), true)
    await assertNoLockLeft(d4)
  })
})

test('conflict, corrupt lock, snapshot cache/invalidation, ABA guard, and missing dataDir', async (t) => {
  // 1. External credential reset between verify and write -> 409 auth_state_conflict
  const d1 = makeTempDir(t, 'helmx-account-conflict-')
  const a1 = new AccountService(d1)
  await a1.setup('conflict-password-123')
  const realRead = fsp.readFile.bind(fsp)
  let reads1 = 0
  const s1 = vi.spyOn(fsp, 'readFile').mockImplementation((async (...args: Parameters<typeof fsp.readFile>) => {
    if (String(args[0]).endsWith(join(d1, 'config.json')) && ++reads1 === 2) {
      const cur = JSON.parse(String(await realRead(...args))) as Record<string, unknown>
      const rep = JSON.stringify({ ...cur, auth: { ...(cur['auth'] as object), passwordSalt: 'ff'.repeat(16), passwordHash: 'ab'.repeat(64) } })
      await fsp.writeFile(join(d1, 'config.json'), `${rep}\n`, 'utf8')
      return rep
    }
    return realRead(...args)
  }) as typeof fsp.readFile)
  try {
    await assert.rejects(() => a1.login('conflict-password-123'), isHelmx('auth_state_conflict', 409))
    assert.deepEqual(Object.keys((await readAuth(d1)).auth.tokens), ['t1'])
  } finally { s1.mockRestore() }
  await assertNoLockLeft(d1)

  // 2. Aged corrupt lock file rejects setup & login without breaking foreign lock
  const d2 = makeTempDir(t, 'helmx-account-lockfail-')
  const lockFile = `${join(await fsp.realpath(d2), 'config.json')}.lock`
  const aged = new Date(Date.now() - 60_000)
  await fsp.writeFile(lockFile, 'garbage\n', { mode: 0o600 }); await fsp.utimes(lockFile, aged, aged)
  const a2 = new AccountService(d2)
  await assert.rejects(() => a2.setup('lock-fail-pw-12345678'), /corrupt lock file content/)
  assert.equal(existsSync(join(d2, 'config.json')), false)
  await fsp.rm(lockFile)
  await a2.setup('lock-fail-pw-12345678')
  const snap2 = await snapshotFiles(d2)
  await fsp.writeFile(lockFile, 'garbage\n', { mode: 0o600 }); await fsp.utimes(lockFile, aged, aged)
  await assert.rejects(() => a2.login('lock-fail-pw-12345678'), /corrupt lock file content/)
  assert.equal((await snapshotFiles(d2))['config.json'], snap2['config.json'])
  assert.equal(existsSync(lockFile), true)
  await fsp.rm(lockFile)

  // 3. Snapshot cache across instances & symlink, generation invalidation, external invalidateCache, corrupt auth uncached
  const root3 = makeTempDir(t, 'helmx-account-cache-')
  const d3 = join(root3, 'data'); const link3 = join(root3, 'link')
  await fsp.mkdir(d3, { recursive: true })
  await fsp.symlink(await fsp.realpath(d3), link3)
  const aA = new AccountService(d3); const aB = new AccountService(d3); const aL = new AccountService(link3)
  const kw = new JsonConfigFile(join(d3, 'config.json'))
  const { token: tk1 } = await aA.setup('cache-password-123')
  let cfgReads = 0
  const s3 = vi.spyOn(fsp, 'readFile').mockImplementation((async (...args: Parameters<typeof fsp.readFile>) => {
    if (String(args[0]).endsWith('config.json')) cfgReads++
    return realRead(...args)
  }) as typeof fsp.readFile)
  try {
    assert.equal(await aA.verifyToken(tk1), true)
    assert.equal(cfgReads, 1)
    for (let i = 0; i < 10; i++) {
      assert.ok(await aA.verifyToken(tk1) && await aB.verifyToken(tk1) && await aL.verifyToken(tk1))
      assert.equal(await aB.verifyToken('invalid'), false)
      assert.deepEqual(await aL.status(), { configured: true })
    }
    assert.equal(cfgReads, 1)
    const { token: tk2 } = await aA.login('cache-password-123')
    assert.equal(cfgReads, 2)
    assert.equal(await aL.verifyToken(tk2), true)
    assert.equal(cfgReads, 3)
    await kw.update({ pluginEnabled: { magpie: true } })
    assert.equal(await aB.verifyToken(tk2), true)
    assert.equal(cfgReads, 5)
    await fsp.writeFile(join(d3, 'config.json'), '{}\n', 'utf8'); await kw.invalidateCache()
    assert.deepEqual(await aA.status(), { configured: false })
    await fsp.writeFile(join(d3, 'config.json'), JSON.stringify({ auth: 'corrupt' }), 'utf8')
    await assert.rejects(() => AccountService.validateConfig(link3), /invalid auth field structure/)
    await kw.invalidateCache()
    await assert.rejects(() => aA.verifyToken(tk1), /invalid auth field structure/)
    await assert.rejects(() => aB.status(), /invalid auth field structure/)
  } finally { s3.mockRestore() }

  // 4. Cold-read ABA guard & non-existent dataDir
  const d4 = makeTempDir(t, 'helmx-account-aba-')
  const a4 = new AccountService(d4)
  let injected = false; let setupP: Promise<{ token: string }> | undefined
  const s4 = vi.spyOn(fsp, 'readFile').mockImplementation((async (...args: Parameters<typeof fsp.readFile>) => {
    if (String(args[0]).endsWith('config.json') && !injected) { injected = true; setupP = a4.setup('aba-password-123') }
    return realRead(...args)
  }) as typeof fsp.readFile)
  try {
    assert.equal((await a4.status()).configured, false)
    const { token } = await setupP!
    assert.ok((await a4.status()).configured && await a4.verifyToken(token))
  } finally { s4.mockRestore() }

  const d5Root = makeTempDir(t, 'helmx-account-nodir-')
  const a5 = new AccountService(join(d5Root, 'missing'))
  assert.deepEqual(await a5.status(), { configured: false })
  assert.equal(await a5.verifyToken(randomBytes(32).toString('hex')), false)
  assert.deepEqual(await snapshotFiles(d5Root), {})
  const { token: tk5 } = await a5.setup('late-directory-pw-123')
  assert.equal(await a5.verifyToken(tk5), true)
})

test('concurrent account readers share a read only within one config generation', async (t) => {
  const dir = makeTempDir(t, 'helmx-account-inflight-')
  const a = new AccountService(dir)
  const peer = new AccountService(dir)
  t.onTestFinished(() => { a.dispose(); peer.dispose() })
  const config = new JsonConfigFile(join(dir, 'config.json'))
  const { token } = await a.setup('inflight-account-123')
  const captured = deferred<void>(), release = deferred<void>()
  const read = JsonConfigFile.prototype.getWithGeneration
  const spy = vi.spyOn(JsonConfigFile.prototype, 'getWithGeneration').mockImplementationOnce(async function (this: JsonConfigFile) {
    const snapshot = await read.call(this)
    captured.resolve()
    await release.promise
    return snapshot
  })
  try {
    const first = a.verifyToken(token)
    await captured.promise
    const sameGeneration = peer.verifyToken(token)
    await config.update(current => ({ ...current, auth: { ...current['auth'] as object, tokens: {} } }))
    const afterRevocation = peer.verifyToken(token)
    release.resolve()
    assert.deepEqual(await Promise.all([first, sameGeneration, afterRevocation]), [true, true, false])
    assert.equal(await a.verifyToken(token), false)
    assert.equal(spy.mock.calls.length, 2)
  } finally { release.resolve(); spy.mockRestore() }
})

test('the last account service detaches pending reads and releases the shared snapshot', async (t) => {
  const dir = makeTempDir(t, 'helmx-account-release-')
  const first = new AccountService(dir)
  const { token } = await first.setup('account-release-123')
  const config = new JsonConfigFile(join(dir, 'config.json'))
  const snapshot = await config.getWithGeneration()
  const release = deferred<typeof snapshot>()
  const captured = deferred<void>()
  const spy = vi.spyOn(JsonConfigFile.prototype, 'getWithGeneration').mockImplementationOnce(() => {
    captured.resolve()
    return release.promise
  })
  const second = new AccountService(dir), peer = new AccountService(dir)
  try {
    const pending = first.verifyToken(token)
    await captured.promise
    first.dispose()
    await fsp.writeFile(config.path, '{}')
    release.resolve(snapshot)
    assert.equal(await pending, false)
    assert.deepEqual(await second.status(), { configured: false })
    assert.deepEqual(await peer.status(), { configured: false })
    second.dispose(); second.dispose()
    assert.deepEqual(await peer.status(), { configured: false })
    assert.equal(spy.mock.calls.length, 2)
    peer.dispose()
    await fsp.writeFile(config.path, JSON.stringify(snapshot.config))
    const reopened = new AccountService(dir)
    try { assert.equal(await reopened.verifyToken(token), true) } finally { reopened.dispose() }
    assert.equal(spy.mock.calls.length, 3)
  } finally {
    release.resolve(snapshot)
    spy.mockRestore()
    first.dispose(); second.dispose(); peer.dispose()
  }
})

// The setup/login guard call counts are covered by the platform-wide final-write matrix.
test.for([
  ['temp close', 'final-guard-pw-123'],
  ['lock wait', 'lock-wait-pw-12345678'],
  ['EPERM backoff', 'rename-retry-pw-123456'],
] as const)('login veto during %s preserves the original token and config', async ([window, password], t) => {
  const root = makeTempDir(t, 'helmx-account-final-guard-')
  const dir = window === 'temp close' ? join(root, 'data') : root
  await fsp.mkdir(dir, { recursive: true })
  const { token } = await new AccountService(dir).setup(password)
  const guard = guardUntilHostCloses()
  await expectConfigVeto(dir, window, guard, () => new AccountService(dir, guard.options).login(password), root)
  assert.equal(await new AccountService(dir).verifyToken(token), true)
})
