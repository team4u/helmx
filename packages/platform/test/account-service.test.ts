/**
 * `@helmx/platform` AccountService contract (the kernel's `AccountPort`, satisfied structurally): single-user
 * scrypt setup/login policy persisted as SHA-256 token digests under `config.json.auth` (never plaintext), over the
 * shared `@helmx/env-io` `JsonConfigFile` read-modify-write: `setup` uniqueness and token appends are decided inside
 * the cross-process `config.json` lock on the freshest on-disk state (racing Hub processes see exactly one setup,
 * concurrent logins and foreign writers never drop tokens or keys), sparse token keys are never overwritten, the
 * in-process snapshot cache validates itself against the mechanism's write generation (zero steady-state reads, no
 * listener), and lock / guard failures never look like success. Managed process tokens are a kernel mechanism and
 * never reach this service; `verifyToken` classifies persisted account tokens only.
 */
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, test } from 'node:test'
import { JsonConfigFile, readJsonFileOptional, withFileLock } from '@helmx/env-io'
import { HelmxError } from '@helmx/protocol'
import { waitFor } from '@helmx/test-kit'
import { cleanupDir, makeTempDir, sanitizedHostEnv, snapshotFiles } from '@helmx/test-kit/node'
import { AccountService, type PlatformWriteOptions } from '../src/index.js'

const require = createRequire(import.meta.url)
const PLATFORM_DIR = fileURLToPath(new URL('../', import.meta.url))
const USE_DIST_CHILD = existsSync(join(PLATFORM_DIR, 'dist', 'index.js'))
const CHILD_SCRIPT = join(PLATFORM_DIR, 'test', 'helpers', USE_DIST_CHILD ? 'account-child.mjs' : 'account-child.ts')
/** Run the TS child body through this repo's tsx only when `dist/` is absent; built `dist/` runs as plain Node ESM. */
const CHILD_RUNNER_ARGS = USE_DIST_CHILD
  ? [CHILD_SCRIPT]
  : ['--require', require.resolve('tsx/preflight'), '--import', pathToFileURL(require.resolve('tsx')).href, CHILD_SCRIPT]

const isHelmx = (code: string, status: number) => (err: unknown) =>
  err instanceof HelmxError && err.code === code && err.status === status

interface ChildOutcome {
  ok: boolean
  pid: number
  token?: string
  code?: string
  message?: string
}

function collect(child: ChildProcess & { stdout: NonNullable<ChildProcess['stdout']>; stderr: NonNullable<ChildProcess['stderr']> }): Promise<ChildOutcome> {
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (code) => {
      const lastLine = stdout.trim().split('\n').pop()
      if (code !== 0 || lastLine === undefined) {
        reject(new Error(`account child exited with code ${code}; stderr: ${stderr}`))
        return
      }
      try {
        resolve(JSON.parse(lastLine) as ChildOutcome)
      } catch (error) {
        reject(error)
      }
    })
  })
}

/**
 * Race `count` independent OS processes through one `setup` / `login`: every child reports readiness, the barrier
 * releases them together, and one JSON outcome per child is returned. Children are only ever killed by handle.
 */
async function raceAccountChildren(
  t: { after: (fn: () => Promise<void>, options: { timeout: number }) => void },
  dataDir: string,
  password: string,
  mode: 'setup' | 'login',
  count: number,
): Promise<ChildOutcome[]> {
  const barrierDir = await makeTempDir('helmx-account-barrier-')
  // `stdio: ['ignore', 'pipe', 'pipe']` pins stdout/stderr to streams; the spawn options carry the narrowing.
  const children = Array.from({ length: count }, () =>
    spawn(process.execPath, [...CHILD_RUNNER_ARGS, mode, dataDir, password, barrierDir], {
      cwd: PLATFORM_DIR,
      env: sanitizedHostEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  )
  try {
    await waitFor(
      () => readdirSync(barrierDir).filter((name) => name.endsWith('.ready')).length === count,
      { timeoutMs: 30_000, message: `every ${mode} racer must reach the barrier` },
    )
    await fsp.writeFile(join(barrierDir, 'go'), '', 'utf8')
    return await Promise.all(children.map(collect))
  } finally {
    for (const child of children) {
      if (child.exitCode === null) child.kill()
    }
    t.after(() => cleanupDir(barrierDir), { timeout: 60_000 })
  }
}

interface PersistedAuth {
  passwordSalt: string
  passwordHash: string
  tokens: Record<string, { digest: string; createdAt: string }>
}

async function readAuth(dataDir: string): Promise<{ config: Record<string, unknown>; auth: PersistedAuth }> {
  const config = (await readJsonFileOptional(join(dataDir, 'config.json'))) as Record<string, unknown>
  return { config, auth: config['auth'] as PersistedAuth }
}

/** The cross-process lock file sits next to the canonical `config.json` and must be gone once every racer settled. */
async function assertNoLockLeft(dataDir: string): Promise<void> {
  const lockFile = `${join(await fsp.realpath(dataDir), 'config.json')}.lock`
  assert.equal(existsSync(lockFile), false, `the cross-process lock must be released (${lockFile})`)
}

describe('AccountService', { concurrency: 4, timeout: 60_000 }, () => {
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
  assert.equal(existsSync(join(dataDir, 'config.json')), false, 'rejected operations never create config.json')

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
  const { auth } = await readAuth(dataDir)
  assert.match(auth.passwordSalt, /^[0-9a-f]{32}$/)
  assert.match(auth.passwordHash, /^[0-9a-f]{128}$/)
  assert.deepEqual(Object.keys(auth.tokens), ['t1'])
  assert.match(auth.tokens['t1']!.digest, /^[0-9a-f]{64}$/)

  await assert.rejects(() => account.login('wrong password!!'), isHelmx('invalid_credentials', 401))
  await assert.rejects(() => account.login('wrong password!!'), /invalid password/)
  const { token: token2 } = await account.login('correct horse battery staple')
  assert.notEqual(token, token2)
  assert.deepEqual(Object.keys((await readAuth(dataDir)).auth.tokens), ['t1', 't2'])
  assert.equal(await account.verifyToken(token), true)
  assert.equal(await account.verifyToken(token2), true)
  assert.equal(await account.verifyToken('f'.repeat(64)), false)
  assert.equal(await account.verifyToken(''), false)
  assert.equal(await account.verifyToken('anonymous'), false)
  assert.equal(await account.verifyToken('0'.repeat(64)), false)
  await assertNoLockLeft(dataDir)
})

test('separate AccountService instances in one process permit exactly one concurrent setup and preserve interleaved foreign config.json keys', { timeout: 60_000 }, async (t) => {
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
  assert.deepEqual(Object.keys((await readAuth(dataDir)).auth.tokens), ['t1'])

  // Foreign `config.json` writers (the kernel's plugin config mirror / model defaults) share the same mechanism;
  // the account key must survive every interleave and vice versa.
  const dataDir2 = await makeTempDir('helmx-account-interleave-')
  t.after(() => cleanupDir(dataDir2), { timeout: 60_000 })
  const foreign = new JsonConfigFile(join(dataDir2, 'config.json'))
  await Promise.all([
    new AccountService(dataDir2).setup('interleave-pw-12345678'),
    foreign.update({ theme: 'dark' }),
    foreign.update({ locale: 'zh-CN' }),
  ])
  const { config, auth } = await readAuth(dataDir2)
  assert.ok(auth, 'interleaved foreign updates must not overwrite auth')
  assert.equal(config['theme'], 'dark')
  assert.equal(config['locale'], 'zh-CN')
  const account = new AccountService(dataDir2)
  const { token: issued } = await account.login('interleave-pw-12345678')
  assert.equal(await account.verifyToken(issued), true)
  assert.equal((await readAuth(dataDir2)).config['theme'], 'dark', 'the account write must preserve foreign config keys')
})

test('cross-process race: independent OS processes racing setup see exactly one success and the winner keeps its token', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-account-xproc-setup-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const racers = 3
  const outcomes = await raceAccountChildren(t, dataDir, 'xproc-setup-pw-12345678', 'setup', racers)
  assert.equal(outcomes.length, racers)
  const winners = outcomes.filter((o) => o.ok)
  assert.equal(winners.length, 1, `exactly one racing setup must succeed: ${JSON.stringify(outcomes)}`)
  for (const loser of outcomes.filter((o) => !o.ok)) {
    assert.equal(loser.code, 'already_setup', 'every other racer must reject explicitly with already_setup')
    assert.match(loser.message ?? '', /already configured/)
  }
  const { auth } = await readAuth(dataDir)
  assert.deepEqual(Object.keys(auth.tokens), ['t1'], 'the loser never appended a token')
  const account = new AccountService(dataDir)
  assert.equal(await account.verifyToken(winners[0]!.token!), true, 'the returned token is the persisted one')
  const { token: second } = await account.login('xproc-setup-pw-12345678')
  assert.equal(await account.verifyToken(second), true, 'the persisted verifier belongs to the winning password')
  await assertNoLockLeft(dataDir)
})

test('cross-process race: concurrent logins from independent processes and a foreign JsonConfigFile writer keep every token and key', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-account-xproc-login-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const account = new AccountService(dataDir)
  const { token: setupToken } = await account.setup('xproc-login-pw-12345678')
  const foreign = new JsonConfigFile(join(dataDir, 'config.json'))

  const racers = 3
  const [outcomes] = await Promise.all([
    raceAccountChildren(t, dataDir, 'xproc-login-pw-12345678', 'login', racers),
    foreign.update({ theme: 'dark' }),
    foreign.update({ locale: 'zh-CN' }),
  ])
  const issued = outcomes.map((o) => {
    assert.equal(o.ok, true, `every racing login must succeed: ${JSON.stringify(o)}`)
    return o.token!
  })
  assert.equal(new Set(issued).size, racers, 'every racer received a distinct token')
  const { config, auth } = await readAuth(dataDir)
  assert.deepEqual(Object.keys(auth.tokens), ['t1', 't2', 't3', 't4'], 'setup + three racing logins, no slot reused')
  assert.equal(new Set(Object.values(auth.tokens).map((r) => r.digest)).size, racers + 1)
  assert.equal(config['theme'], 'dark', 'foreign keys written during the race survive')
  assert.equal(config['locale'], 'zh-CN')
  for (const token of [setupToken, ...issued]) {
    assert.equal(await account.verifyToken(token), true, `token ${token.slice(0, 8)} must verify after the race`)
  }
  await assertNoLockLeft(dataDir)
})

test('sparse token tables never overwrite an existing key: t1 + t3 continues at t2 then t4, sibling digests untouched', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-account-sparse-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const account = new AccountService(dataDir)
  await account.setup('sparse-password-123')
  const { token: removed } = await account.login('sparse-password-123')
  assert.deepEqual(Object.keys((await readAuth(dataDir)).auth.tokens), ['t1', 't2'])
  // External edit (operator / older writer) leaves a gap: t2 is revoked and a foreign `t3` token exists.
  const externalToken = randomBytes(32).toString('hex')
  const foreign = new JsonConfigFile(join(dataDir, 'config.json'))
  await foreign.update((current) => {
    const auth = current['auth'] as { tokens: Record<string, unknown> }
    const { t2: _revoked, ...rest } = auth.tokens
    return {
      ...current,
      auth: {
        ...auth,
        tokens: { ...rest, t3: { digest: createHash('sha256').update(externalToken, 'utf8').digest('hex'), createdAt: new Date().toISOString() } },
      },
    }
  })
  const before = (await readAuth(dataDir)).auth.tokens
  assert.deepEqual(Object.keys(before), ['t1', 't3'])

  const { token: third } = await account.login('sparse-password-123')
  const afterFirst = (await readAuth(dataDir)).auth.tokens
  assert.deepEqual(Object.keys(afterFirst), ['t1', 't3', 't2'], 'the free t2 slot is used, t3 is not overwritten')
  assert.equal(afterFirst['t1']!.digest, before['t1']!.digest)
  assert.equal(afterFirst['t3']!.digest, before['t3']!.digest, 'an externally issued t3 token keeps verifying')
  assert.equal(await account.verifyToken(removed), false, 'the revoked t2 token stays revoked')
  assert.equal(await account.verifyToken(externalToken), true, 'the externally issued t3 token keeps verifying')

  const { token: fourth } = await account.login('sparse-password-123')
  assert.deepEqual(Object.keys((await readAuth(dataDir)).auth.tokens), ['t1', 't3', 't2', 't4'])
  assert.equal(await account.verifyToken(third), true)
  assert.equal(await account.verifyToken(fourth), true)
})
})

test('login never issues against unverified credentials: an external reset landing between verification and the write rejects as auth_state_conflict', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-account-conflict-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const account = new AccountService(dataDir)
  await account.setup('conflict-password-123')
  const realReadFile = fsp.readFile.bind(fsp)
  let configReads = 0
  const readStub = t.mock.method(fsp, 'readFile', async (...args: Parameters<typeof fsp.readFile>) => {
    if (String(args[0]).endsWith(join(dataDir, 'config.json'))) {
      configReads += 1
      // Read #1 backs the password verification; before read #2 (inside the write lock) an external editor that
      // does not take the lock resets and re-setsups the account with a different salt/hash, keeping the token table.
      if (configReads === 2) {
        const raw = await realReadFile(...args)
        const current = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')) as Record<string, unknown>
        const replaced = JSON.stringify({
          ...current,
          auth: { ...(current['auth'] as object), passwordSalt: 'ff'.repeat(16), passwordHash: 'ab'.repeat(64) },
        })
        await fsp.writeFile(join(dataDir, 'config.json'), `${replaced}\n`, 'utf8')
        return replaced
      }
    }
    return realReadFile(...args)
  })
  try {
    await assert.rejects(() => account.login('conflict-password-123'), isHelmx('auth_state_conflict', 409))
    const { auth } = await readAuth(dataDir)
    assert.deepEqual(Object.keys(auth.tokens), ['t1'], 'no token was appended against the replaced credentials')
    assert.equal(auth.passwordHash, 'ab'.repeat(64), "the external writer's credentials are left intact")
  } finally {
    readStub.mock.restore()
  }
  await assertNoLockLeft(dataDir)
})

test('lock failure is an explicit failure, never success: an aged corrupt config.json.lock rejects setup/login and leaves the file untouched', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-account-lock-fail-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const lockFile = `${join(await fsp.realpath(dataDir), 'config.json')}.lock`
  await fsp.writeFile(lockFile, 'not-a-pid garbage\n', { mode: 0o600 })
  const aged = new Date(Date.now() - 60_000)
  await fsp.utimes(lockFile, aged, aged)
  const account = new AccountService(dataDir)
  await assert.rejects(() => account.setup('lock-fail-pw-12345678'), /corrupt lock file content/)
  assert.equal(existsSync(join(dataDir, 'config.json')), false, 'a setup that could not take the lock writes nothing')
  assert.deepEqual(await account.status(), { configured: false })
  await fsp.rm(lockFile)
  const { token } = await account.setup('lock-fail-pw-12345678')
  assert.equal(await account.verifyToken(token), true, 'the operation succeeds once the lock is available')

  // A login that cannot take the lock rejects the same way and appends nothing; the foreign lock is never broken.
  const seeded = await snapshotFiles(dataDir)
  await fsp.writeFile(lockFile, 'not-a-pid garbage\n', { mode: 0o600 })
  await fsp.utimes(lockFile, aged, aged)
  await assert.rejects(() => account.login('lock-fail-pw-12345678'), /corrupt lock file content/)
  const after = await snapshotFiles(dataDir)
  assert.equal(after['config.json'], seeded['config.json'], 'a login that could not take the lock appends no token')
  assert.equal(existsSync(lockFile), true, 'a corrupt foreign lock is never broken by the account path')
  await fsp.rm(lockFile)
  const { token: second } = await account.login('lock-fail-pw-12345678')
  assert.notEqual(second, token)
})

test('snapshot cache: steady-state zero readFile across instances and symlinked dataDir; kernel-instance writes and external-edit invalidation drop it; corrupt auth is never cached', { timeout: 60_000 }, async (t) => {
  const root = await makeTempDir('helmx-account-cache-')
  t.after(() => cleanupDir(root), { timeout: 60_000 })
  const dataDir = join(root, 'data')
  const linkDir = join(root, 'data-link')
  await fsp.mkdir(dataDir, { recursive: true })
  await fsp.symlink(await fsp.realpath(dataDir), linkDir)

  const accountA = new AccountService(dataDir)
  const accountB = new AccountService(dataDir)
  const accountLink = new AccountService(linkDir)
  // The kernel's own `config.json` writer (plugin config mirror / model defaults / asset reloader) is a separate
  // `JsonConfigFile` instance with no wiring to the account service at all.
  const kernelWriter = new JsonConfigFile(join(dataDir, 'config.json'))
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

    // A login on one instance issues a token every sibling sees immediately: the password check uses the current
    // snapshot, the read-modify-write reads the freshest state once, and the advanced generation forces exactly
    // one re-read on the next verification.
    const { token: token2 } = await accountA.login('cache-password-123')
    assert.equal(configReadCount, 2, 'login costs one read-modify-write read and no verification read')
    assert.equal(await accountLink.verifyToken(token2), true)
    assert.equal(configReadCount, 3, 'one re-read after the login write advanced the generation')
    assert.equal(await accountB.verifyToken(token), true)
    assert.equal(configReadCount, 3)

    // A kernel-instance write drops every snapshot (shared write generation), then steady state resumes.
    await kernelWriter.update({ pluginEnabled: { magpie: true } })
    assert.equal(configReadCount, 4, 'the foreign writer pays its own read-modify-write read')
    assert.equal(await accountB.verifyToken(token2), true)
    assert.equal(configReadCount, 5, 'one re-read after the foreign write')
    assert.equal(await accountLink.verifyToken(token), true)
    assert.equal(configReadCount, 5)

    // External edit that drops the auth key takes effect through the kernel instance's invalidateCache (asset
    // reloader path) on every sibling, including the symlink alias.
    await fsp.writeFile(join(dataDir, 'config.json'), '{}\n', 'utf8')
    await kernelWriter.invalidateCache()
    assert.deepEqual(await accountA.status(), { configured: false })
    assert.equal(await accountLink.verifyToken(token2), false)

    // Corrupt auth field explicitly throws without being cached (every read re-parses); recovers once fixed.
    await fsp.writeFile(join(dataDir, 'config.json'), JSON.stringify({ auth: 'corrupt' }), 'utf8')
    await kernelWriter.invalidateCache()
    await assert.rejects(() => accountA.verifyToken(token), /invalid auth field structure/)
    await assert.rejects(() => accountB.status(), /invalid auth field structure/)
    await fsp.writeFile(join(dataDir, 'config.json'), '{}\n', 'utf8')
    await kernelWriter.invalidateCache()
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
  // The first write creates the directory and resolves the canonical path only from then on.
  const { token } = await account.setup('late-directory-pw-123')
  assert.equal(await account.verifyToken(token), true)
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

test('final-write guard: setup and login re-check the live guard through beforeRename, after every write await and right before the committing rename', { timeout: 60_000 }, async (t) => {
  const root = await makeTempDir('helmx-account-final-guard-')
  t.after(() => cleanupDir(root), { timeout: 60_000 })
  const dataDir = join(root, 'data')
  await fsp.mkdir(dataDir, { recursive: true })
  // Guard sequence per entry: pre-check (1) -> beforeRename final check (2), after the scrypt awaits, inside the
  // cross-process config lock and after the temp file was written and closed; rejecting on #2 pins the commit.
  const setupGuard = guardRejectingOnCall(2)
  const before = await snapshotFiles(root)
  await assert.rejects(() => new AccountService(dataDir, setupGuard.options).setup('final-guard-pw-123'), isHelmx('runtime_closed', 503))
  assert.equal(setupGuard.calls(), 2)
  assert.deepEqual(await snapshotFiles(root), before, 'a setup stopped by the final guard must write nothing (no temp or lock residue either)')

  const { token } = await new AccountService(dataDir).setup('final-guard-pw-123')
  const loginGuard = guardRejectingOnCall(2)
  const seeded = await snapshotFiles(root)
  await assert.rejects(() => new AccountService(dataDir, loginGuard.options).login('final-guard-pw-123'), isHelmx('runtime_closed', 503))
  assert.equal(loginGuard.calls(), 2)
  assert.deepEqual(await snapshotFiles(root), seeded, 'a login stopped by the final guard must not append a token')
  assert.equal(await new AccountService(dataDir).verifyToken(token), true)

  // The window a mutate-tail check would miss: the host is still writable when the temp file is written and turns
  // non-writable as the temp handle closes (the last await before the rename). Only a checkpoint at the rename
  // itself can observe it, and it must veto the commit.
  let hostClosed = false
  const realOpen = fsp.open.bind(fsp)
  const openStub = t.mock.method(fsp, 'open', async (...args: Parameters<typeof fsp.open>) => {
    const handle = await realOpen(...args)
    const realClose = handle.close.bind(handle)
    handle.close = async () => {
      await realClose()
      hostClosed = true
    }
    return handle
  })
  try {
    const lateGuard: PlatformWriteOptions = {
      assertWritable: () => {
        if (hostClosed) throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
      },
    }
    await assert.rejects(() => new AccountService(dataDir, lateGuard).login('final-guard-pw-123'), isHelmx('runtime_closed', 503))
  } finally {
    openStub.mock.restore()
  }
  assert.equal(hostClosed, true, 'the write reached its last pre-rename await')
  assert.deepEqual(await snapshotFiles(root), seeded, 'a login vetoed at the rename commits nothing and leaves no residue')
  assert.deepEqual(Object.keys((await readAuth(dataDir)).auth.tokens), ['t1'])
})

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`simulated system error (${code})`), { code, errno: -4048, syscall: 'rename' })
}

/** Guard that stays permissive until the test flips `closed`; every consultation after that rejects with 503. */
function guardUntilHostCloses(): { options: PlatformWriteOptions; close(): void; closed(): boolean; checks(): number } {
  let closed = false
  let checks = 0
  return {
    options: {
      assertWritable: () => {
        checks += 1
        if (closed) throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
      },
    },
    close: () => {
      closed = true
    },
    closed: () => closed,
    checks: () => checks,
  }
}

test('waiting on the config lock: the host closing while login queues behind another config.json holder is vetoed at the rename, never committed', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-account-lock-wait-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const seeded = await new AccountService(dataDir).setup('lock-wait-pw-12345678')
  const seededSnapshot = await snapshotFiles(dataDir)
  const guard = guardUntilHostCloses()
  const realRename = fsp.rename.bind(fsp)
  let configRenameAttempts = 0
  const renameStub = t.mock.method(fsp, 'rename', async (...args: Parameters<typeof fsp.rename>) => {
    if (String(args[1]).endsWith(join(dataDir, 'config.json'))) configRenameAttempts += 1
    return realRename(...args)
  })
  try {
    // Another config.json writer (kernel plugin config mirror / model defaults) holds the in-process lock first;
    // while the login waits for it, the host turns non-writable.
    let releaseHolder: (() => void) | undefined
    const holderEntered = new Promise<void>((resolve) => {
      void withFileLock(join(dataDir, 'config.json'), async () => {
        resolve()
        await new Promise<void>((release) => {
          releaseHolder = release
        })
      })
    })
    await holderEntered
    const login = new AccountService(dataDir, guard.options).login('lock-wait-pw-12345678')
    guard.close()
    assert.equal(guard.checks(), 1, 'only the entry check ran before the lock wait')
    releaseHolder?.()
    await assert.rejects(() => login, isHelmx('runtime_closed', 503))
    assert.equal(guard.checks(), 2, 'the final check is the beforeRename consultation after the lock wait and temp write')
    assert.equal(configRenameAttempts, 0, 'the veto happened before any rename attempt: the temp file never became the target')
    assert.deepEqual(await snapshotFiles(dataDir), seededSnapshot, 'the committed file is byte-identical and no temp/lock residue remains')
    assert.equal(await new AccountService(dataDir).verifyToken(seeded.token), true)
  } finally {
    renameStub.mock.restore()
  }
})

test('rename retry window: a transient EPERM backoff during which the host closes is vetoed before the retried rename', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-account-rename-retry-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  await new AccountService(dataDir).setup('rename-retry-pw-123456')
  const seededSnapshot = await snapshotFiles(dataDir)
  const guard = guardUntilHostCloses()
  const realRename = fsp.rename.bind(fsp)
  let configRenameAttempts = 0
  const renameStub = t.mock.method(fsp, 'rename', async (...args: Parameters<typeof fsp.rename>) => {
    if (String(args[1]).endsWith(join(dataDir, 'config.json'))) {
      configRenameAttempts += 1
      // First attempt: transient target lock (Windows handle contention) — the host closes during the backoff.
      guard.close()
      throw errnoError('EPERM')
    }
    return realRename(...args)
  })
  try {
    await assert.rejects(() => new AccountService(dataDir, guard.options).login('rename-retry-pw-123456'), isHelmx('runtime_closed', 503))
    assert.equal(configRenameAttempts, 1, 'the retried attempt was vetoed before reaching fsp.rename')
    assert.deepEqual(await snapshotFiles(dataDir), seededSnapshot, 'the original file survives the veto and no temp file is left behind')
  } finally {
    renameStub.mock.restore()
  }
})
