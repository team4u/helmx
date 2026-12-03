/**
 * `@helmx/platform` AccountService contract (the kernel's `AccountPort`, satisfied structurally): single-user
 * scrypt setup/login policy persisted as SHA-256 token digests under `config.json.auth` (never plaintext), shared
 * `config.json` with foreign writers preserved through the same canonical-path lock, process-wide single setup
 * across instances, and the in-process snapshot cache (zero steady-state reads, cross-instance / symlink sync,
 * invalidation after external edits and corrupt-not-cached). Managed process tokens are a kernel mechanism and
 * never reach this service; `verifyToken` classifies persisted account tokens only.
 */
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { randomBytes } from 'node:crypto'
import { atomicWriteJson, readJsonFileOptional, withFileLock } from '@helmx/env-io'
import { HelmxError } from '@helmx/protocol'
import { cleanupDir, makeTempDir, snapshotFiles } from '@helmx/test-kit/node'
import { AccountService, type PlatformWriteOptions } from '../src/index.js'

const isHelmx = (code: string, status: number) => (err: unknown) =>
  err instanceof HelmxError && err.code === code && err.status === status

test('account policy: single setup, weak/duplicate/login rejections carry stable codes and messages, digests persist without plaintext', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-account-policy-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const account = new AccountService(dataDir)
  assert.deepEqual(await account.status(), { configured: false })

  await assert.rejects(() => account.setup('short'), isHelmx('weak_password', 400))
  await assert.rejects(() => account.setup(''), /password must be at least 8 characters/)
  assert.deepEqual(await account.status(), { configured: false })
  await assert.rejects(() => account.login('some password'), isHelmx('auth_not_setup', 409))
  await assert.rejects(() => account.login('some password'), /authentication is not configured yet; run setup first/)

  const { token } = await account.setup('correct horse battery staple')
  assert.match(token, /^[0-9a-f]{64}$/, 'a 32-byte random token is issued once in plaintext')
  assert.deepEqual(await account.status(), { configured: true })
  await assert.rejects(
    () => account.setup('another password 99'),
    (err: unknown) =>
      isHelmx('already_setup', 409)(err) &&
      err instanceof Error &&
      err.message === 'authentication is already configured; duplicate setup is forbidden (clean up config.json manually to reset)',
  )

  const configText = await fsp.readFile(join(dataDir, 'config.json'), 'utf8')
  assert.ok(!configText.includes('correct horse'), 'plaintext password must never hit config')
  assert.ok(!configText.includes(token), 'plaintext token must never hit config')
  const persisted = JSON.parse(configText) as { auth: { passwordSalt: string; passwordHash: string; tokens: Record<string, { digest: string; createdAt: string }> } }
  assert.match(persisted.auth.passwordSalt, /^[0-9a-f]{32}$/)
  assert.match(persisted.auth.passwordHash, /^[0-9a-f]{128}$/)
  assert.deepEqual(Object.keys(persisted.auth.tokens), ['t1'])
  assert.match(persisted.auth.tokens['t1']!.digest, /^[0-9a-f]{64}$/)

  await assert.rejects(() => account.login('wrong password!!'), isHelmx('invalid_credentials', 401))
  await assert.rejects(() => account.login('wrong password!!'), /invalid password/)
  const { token: token2 } = await account.login('correct horse battery staple')
  assert.notEqual(token, token2)
  assert.equal(await account.verifyToken(token), true)
  assert.equal(await account.verifyToken(token2), true)
  assert.equal(await account.verifyToken('f'.repeat(64)), false)
  assert.equal(await account.verifyToken(''), false)
  assert.equal(await account.verifyToken('anonymous'), false)
  assert.equal(await account.verifyToken('0'.repeat(64)), false)
})

test('separate AccountService instances permit exactly one concurrent setup; interleaved foreign config.json writers never drop or overwrite auth', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-account-instances-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const results = await Promise.allSettled(
    Array.from({ length: 6 }, (_, i) => new AccountService(dataDir).setup(`instance-pw-${i}-12345678`)),
  )
  const fulfilled = results.filter((r) => r.status === 'fulfilled')
  assert.equal(fulfilled.length, 1, 'only one concurrent setup should succeed')
  for (const r of results) {
    if (r.status === 'rejected') assert.match(String(r.reason), /already configured|duplicate/)
  }
  const ok = fulfilled[0] as PromiseFulfilledResult<{ token: string }>
  assert.equal(await new AccountService(dataDir).verifyToken(ok.value.token), true)

  // Foreign `config.json` writers (the kernel's plugin config mirror / model defaults) take the same lock and
  // merge shallowly; the account key must survive every interleave and vice versa.
  const dataDir2 = await makeTempDir('helmx-account-interleave-')
  t.after(() => cleanupDir(dataDir2), { timeout: 60_000 })
  const configPath = join(dataDir2, 'config.json')
  const foreignWrite = async (patch: Record<string, unknown>): Promise<void> => {
    await withFileLock(configPath, async () => {
      const current = (await readJsonFileOptional(configPath)) as Record<string, unknown> | undefined
      await atomicWriteJson(configPath, { ...(current ?? {}), ...patch })
    })
  }
  await Promise.all([
    new AccountService(dataDir2).setup('interleave-pw-12345678'),
    foreignWrite({ theme: 'dark' }),
    foreignWrite({ locale: 'zh-CN' }),
  ])
  const config = (await readJsonFileOptional(configPath)) as Record<string, unknown>
  assert.ok(config['auth'], 'interleaved foreign updates must not overwrite auth')
  assert.equal(config['theme'], 'dark')
  assert.equal(config['locale'], 'zh-CN')
  const account = new AccountService(dataDir2)
  const { token: issued } = await account.login('interleave-pw-12345678')
  assert.equal(await account.verifyToken(issued), true)
  assert.deepEqual(
    ((await readJsonFileOptional(configPath)) as Record<string, unknown>)['theme'],
    'dark',
    'the account write must preserve foreign config keys',
  )
})

test('snapshot cache: steady-state zero readFile across instances and symlinked dataDir, own writes and invalidateCache drop it, corrupt auth is never cached', { timeout: 60_000 }, async (t) => {
  const root = await makeTempDir('helmx-account-cache-')
  t.after(() => cleanupDir(root), { timeout: 60_000 })
  const dataDir = join(root, 'data')
  const linkDir = join(root, 'data-link')
  await fsp.mkdir(dataDir, { recursive: true })
  await fsp.symlink(await fsp.realpath(dataDir), linkDir)

  const accountA = new AccountService(dataDir)
  const accountB = new AccountService(dataDir)
  const accountLink = new AccountService(linkDir)
  const { token } = await accountA.setup('cache-password-123')

  const realReadFile = fsp.readFile.bind(fsp)
  let configReadCount = 0
  const readStub = t.mock.method(fsp, 'readFile', async (...args: Parameters<typeof fsp.readFile>) => {
    if (String(args[0]).endsWith('config.json')) configReadCount += 1
    return realReadFile(...args)
  })
  try {
    // Cold read happens once; steady state across any instance (including the symlink alias) never re-reads disk.
    assert.equal(await accountA.verifyToken(token), true)
    assert.equal(configReadCount, 1)
    for (let i = 0; i < 20; i++) {
      assert.equal(await accountA.verifyToken(token), true)
      assert.equal(await accountB.verifyToken(token), true)
      assert.equal(await accountLink.verifyToken(token), true)
      assert.equal(await accountB.verifyToken('invalid-token'), false)
      assert.deepEqual(await accountLink.status(), { configured: true })
    }
    assert.equal(configReadCount, 1, 'steady state across any AccountService instance must not re-read disk')

    // A login on one instance issues a token every sibling sees immediately: the login reads the freshest state
    // once for verification and once for the in-lock merge (never the snapshot), then advances the generation so
    // the next verification re-reads exactly once.
    const { token: token2 } = await accountA.login('cache-password-123')
    assert.equal(configReadCount, 3, 'login bypasses the snapshot: one verification read + one read-modify-write read')
    assert.equal(await accountLink.verifyToken(token2), true)
    assert.equal(configReadCount, 4, 'one re-read after the login write advanced the generation')
    assert.equal(await accountB.verifyToken(token), true)
    assert.equal(configReadCount, 4)

    // External edit that drops the auth key takes effect through invalidateCache, including on a sibling instance.
    await fsp.writeFile(join(dataDir, 'config.json'), '{}\n', 'utf8')
    await accountB.invalidateCache()
    assert.deepEqual(await accountA.status(), { configured: false })
    assert.equal(await accountLink.verifyToken(token2), false)

    // Corrupt auth field explicitly throws without being cached (every read re-parses); recovers once fixed.
    await fsp.writeFile(join(dataDir, 'config.json'), JSON.stringify({ auth: 'corrupt' }), 'utf8')
    await accountA.invalidateCache()
    await assert.rejects(() => accountA.verifyToken(token), /invalid auth field structure/)
    await assert.rejects(() => accountB.status(), /invalid auth field structure/)
    await fsp.writeFile(join(dataDir, 'config.json'), '{}\n', 'utf8')
    await accountA.invalidateCache()
    assert.deepEqual(await accountA.status(), { configured: false })
  } finally {
    readStub.mock.restore()
  }
})

test('cold read racing a concurrent setup never backfills a stale unconfigured snapshot (ABA guard)', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-account-aba-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const account = new AccountService(dataDir)
  const realReadFile = fsp.readFile.bind(fsp)
  let injectedSetup = false
  let setupPromise: Promise<{ token: string }> | undefined
  const readStub = t.mock.method(fsp, 'readFile', async (...args: Parameters<typeof fsp.readFile>) => {
    if (String(args[0]).endsWith('config.json') && !injectedSetup) {
      injectedSetup = true
      // The setup queues behind the in-flight cold read on the config lock; the read must not cache its
      // pre-setup snapshot over the write that lands right after it.
      setupPromise = account.setup('aba-password-123')
    }
    return realReadFile(...args)
  })
  try {
    const [statusBefore] = await Promise.all([account.status()])
    assert.equal(statusBefore.configured, false)
    assert.ok(setupPromise !== undefined)
    const { token } = await setupPromise
    assert.deepEqual(await account.status(), { configured: true })
    assert.equal(await account.verifyToken(token), true)
  } finally {
    readStub.mock.restore()
  }
})

test('a dataDir that does not exist yet reads uncached and reports unconfigured (no fabricated files)', { timeout: 60_000 }, async (t) => {
  const root = await makeTempDir('helmx-account-nodir-')
  t.after(() => cleanupDir(root), { timeout: 60_000 })
  const dataDir = join(root, 'missing')
  const account = new AccountService(dataDir)
  assert.deepEqual(await account.status(), { configured: false })
  assert.equal(await account.verifyToken(randomBytes(32).toString('hex')), false)
  assert.deepEqual(await snapshotFiles(root), {}, 'reads never create the data directory or config.json')
  await assert.rejects(() => account.login('some password'), isHelmx('auth_not_setup', 409))
})

/** Guard that rejects on its `rejectAt`-th consultation; permissive before. */
function guardRejectingOnCall(rejectAt: number): { options: PlatformWriteOptions; calls(): number } {
  let calls = 0
  return {
    options: {
      assertWritable: () => {
        calls += 1
        if (calls === rejectAt) throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
      },
    },
    calls: () => calls,
  }
}

test('final-write guard: setup and login re-check the live guard after their awaits and right before the atomic write', { timeout: 60_000 }, async (t) => {
  const root = await makeTempDir('helmx-account-final-guard-')
  t.after(() => cleanupDir(root), { timeout: 60_000 })
  const dataDir = join(root, 'data')
  await fsp.mkdir(dataDir, { recursive: true })
  // Guard sequence per entry: pre-check (1) -> auth-lock entry (2) -> WriteGuard.run final check (3) after the
  // scrypt awaits; rejecting on #3 pins the final write and leaves the directory byte-identical.
  const setupGuard = guardRejectingOnCall(3)
  const before = await snapshotFiles(root)
  await assert.rejects(() => new AccountService(dataDir, setupGuard.options).setup('final-guard-pw-123'), isHelmx('runtime_closed', 503))
  assert.equal(setupGuard.calls(), 3)
  assert.deepEqual(await snapshotFiles(root), before, 'a setup stopped by the final guard must write nothing')

  const { token } = await new AccountService(dataDir).setup('final-guard-pw-123')
  const loginGuard = guardRejectingOnCall(3)
  const seeded = await snapshotFiles(root)
  await assert.rejects(() => new AccountService(dataDir, loginGuard.options).login('final-guard-pw-123'), isHelmx('runtime_closed', 503))
  assert.equal(loginGuard.calls(), 3)
  assert.deepEqual(await snapshotFiles(root), seeded, 'a login stopped by the final guard must not append a token')
  assert.equal(await new AccountService(dataDir).verifyToken(token), true)
})
