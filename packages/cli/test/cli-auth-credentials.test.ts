/**
 * CLI authentication, credential isolation, origin binding, cross-process locking & offline help/update tests.
 */
import { test, vi } from 'vitest'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { updateCliCredentials } from '../src/credentials.js'
import { CliError } from '../src/errors.js'
import { DEFAULT_HUB_URL, resolveEndpoint } from '../src/hub-client.js'
import { withTimeout } from '@helmx/test-kit'
import {
  assertMatches,
  deferred,
  makeCliEnv,
  openMockHubCli,
  openOfflineCli,
  parseCliError,
  runCliCaptured,
  useTempDir,
} from './helpers/cli-harness.js'

async function assertPrivateCredentialFile(file: string): Promise<void> {
  if (process.platform === 'win32') { await fsp.access(file); return }
  assert.equal((await fsp.stat(file)).mode & 0o777, 0o600)
}

function resolveTsxCli(): string {
  return createRequire(import.meta.url).resolve('tsx/cli')
}

test('setup/login token persistence (0600 cli-token), credentials.json isolation, status auth, and -- separator', async (t) => {
  const { dir, hub, ok, json, fail, run, lastHit } = await openMockHubCli(t, {
    'POST /api/auth/login': (body) => { assert.deepEqual(body, { password: 'pw' }); return { body: { token: 'tok-1' } } },
    'POST /api/auth/setup': (body, req) => {
      assert.equal(req.headers['authorization'], undefined, 'setup must be unauthenticated')
      assert.deepEqual(body, { password: 'stdin-pw' })
      return { body: { token: 'tok-2' } }
    },
    'GET /api/conversations': () => ({ body: [] }),
    'GET /api/auth/status': (_b, req) => ({ body: { configured: true, authenticated: req.headers['authorization'] !== undefined } }),
    'POST /api/conversations/1/input': () => ({ body: { ok: true } }),
  })

  // login writes 0600 cli-token without touching credentials.json
  const credFile = path.join(dir, 'credentials.json')
  const tokenFile = path.join(dir, 'cli-token')
  const legacyBefore = `${JSON.stringify({ providers: { openai: 'sk-x' }, pluginSecrets: { herdr: 's' }, futureKey: 1 }, null, 2)}\n`
  await fsp.writeFile(credFile, legacyBefore)

  // status without token -> unauthenticated
  assert.deepEqual(await json(['status'], { extraEnv: { HELMX_TOKEN: undefined } }), { configured: true, authenticated: false })
  assert.equal(lastHit()?.authorization, undefined)

  // unauthorized without token
  await fail(['conversations', 'list'], 'unauthorized', { extraEnv: { HELMX_TOKEN: undefined } })

  assert.equal((await json<{ token: string }>(['login', '--password', 'pw'], { extraEnv: { HELMX_TOKEN: undefined } })).token, 'tok-1')
  await assertPrivateCredentialFile(tokenFile)
  assert.deepEqual(JSON.parse(await fsp.readFile(tokenFile, 'utf8')), { hubUrl: hub.url, token: 'tok-1' })
  assert.equal(await fsp.readFile(credFile, 'utf8'), legacyBefore)

  // status with stored token -> authenticated
  assert.deepEqual(await json(['status'], { extraEnv: { HELMX_TOKEN: undefined } }), { configured: true, authenticated: true })
  assert.equal(lastHit()?.authorization, 'Bearer tok-1')

  // HELMX_TOKEN overrides file
  await json(['conversations', 'list'], { extraEnv: { HELMX_TOKEN: 'env-tok' } })
  assert.equal(lastHit()?.authorization, 'Bearer env-tok')

  // setup sends unauthenticated request even with HELMX_TOKEN set & writes cli-token
  assert.equal((await json<{ token: string }>(['setup', '--password', 'stdin-pw'], { extraEnv: { HELMX_TOKEN: 'ignored-env' } })).token, 'tok-2')
  assert.deepEqual(JSON.parse(await fsp.readFile(tokenFile, 'utf8')), { hubUrl: hub.url, token: 'tok-2' })

  // setup creates missing nested dataDir before acquiring lock
  const nestedDir = path.join(dir, 'nested-data')
  const nested = await runCliCaptured(['setup', '--password', 'stdin-pw', '--json'], makeCliEnv(hub.url, nestedDir, { HELMX_TOKEN: undefined }))
  assert.equal(nested.code, 0, nested.err)
  assert.equal((JSON.parse(await fsp.readFile(path.join(nestedDir, 'cli-token'), 'utf8')) as { token: string }).token, 'tok-2')
  await assertPrivateCredentialFile(path.join(nestedDir, 'cli-token'))
  assert.deepEqual((await fsp.readdir(nestedDir)).filter((f) => f.includes('.lock') || f.includes('.tmp')), [])

  // send honors -- separator
  assert.deepEqual(await json(['send', '1', '--json', '--', '--json']), { ok: true })
  assert.equal((lastHit()?.body as { text: string }).text, '--json')
  await json(['send', '1', 'plain text', '--origin', 'agent'])
  assert.deepEqual(lastHit()?.body, { text: 'plain text', origin: 'agent' })

  // unknown/missing commands & unreachable/401
  for (const [argv, code] of [[['bogus', 'cmd'], 'unknown_command'], [[], 'missing_command'], [['conversations'], 'unknown_command']] as const) {
    await fail(argv, code)
  }
  const unreach = await runCliCaptured(['conversations', 'list', '--json'], makeCliEnv('http://127.0.0.1:1', dir, { HELMX_TOKEN: 'x' }))
  assert.equal(unreach.code, 1)
  assert.equal(parseCliError(unreach).code, 'hub_unreachable')

  const unauthHub = await openMockHubCli(t, { 'GET /api/conversations': () => ({ status: 401, body: { error: { code: 'unauthorized', message: 'token invalid' } } }) })
  await unauthHub.fail(['conversations', 'list'], 'unauthorized', { match: /helmx login/ })

  // --help works offline
  const offHelp = await runCliCaptured(['--help'], makeCliEnv('http://127.0.0.1:1', dir, { HELMX_TOKEN: undefined }))
  assert.equal(offHelp.code, 0)
  assert.match(offHelp.out, /Core commands/)

  // corrupt cli-token: errors explicitly without env token, env token bypasses disk, --help prints diagnostic
  await fsp.writeFile(tokenFile, '{ broken json !!')
  const noTok = { extraEnv: { HELMX_TOKEN: '' } }
  await fail(['conversations', 'list'], 'credentials_unreadable', noTok)
  await json(['conversations', 'list'], { extraEnv: { HELMX_TOKEN: 'env-tok' } })
  assert.equal(lastHit()?.authorization, 'Bearer env-tok')
  assert.equal(await fsp.readFile(tokenFile, 'utf8'), '{ broken json !!')

  const badHelp = await ok(['--help'], noTok)
  assert.match(badHelp.out, /Core commands/)
  assert.match(badHelp.err, /CLI credentials file is corrupt/)
  assert.doesNotMatch(badHelp.out, /Hub provided no plugin action commands/)
  const badHuman = await run(['conversations', 'list'], noTok)
  assert.equal(badHuman.code, 1)
  assert.match(badHuman.err, /CLI credentials file is corrupt/)
})

test('origin binding & cross-Hub isolation: stored token bound strictly to hubUrl; HELMX_ENV=1 requires HELMX_HUB_URL', async (t) => {
  const endpointCases: Array<[Record<string, string | undefined>, { hubUrl?: string; token: string }, { baseUrl: string; token: string | undefined }]> = [
    [{ HELMX_HUB_URL: 'https://arbitrary.example:3202' }, { token: 'tok-unbound' }, { baseUrl: 'https://arbitrary.example:3202', token: undefined }],
    [{ HELMX_HUB_URL: DEFAULT_HUB_URL }, { token: 'tok-unbound' }, { baseUrl: DEFAULT_HUB_URL, token: undefined }],
    [{}, { token: 'tok-unbound' }, { baseUrl: DEFAULT_HUB_URL, token: undefined }],
    [{ HELMX_HUB_URL: 'https://arbitrary.example:3202' }, { hubUrl: '   ', token: 'tok-unbound' }, { baseUrl: 'https://arbitrary.example:3202', token: undefined }],
    [{}, { hubUrl: '   ', token: 'tok-unbound' }, { baseUrl: DEFAULT_HUB_URL, token: undefined }],
    [{ HELMX_HUB_URL: 'http://127.0.0.1:4100/' }, { hubUrl: 'http://127.0.0.1:4100', token: 'tok-bound' }, { baseUrl: 'http://127.0.0.1:4100', token: 'tok-bound' }],
    [{ HELMX_HUB_URL: 'https://arbitrary.example:3202', HELMX_TOKEN: 'tok-explicit' }, { token: 'tok-unbound' }, { baseUrl: 'https://arbitrary.example:3202', token: 'tok-explicit' }],
  ]
  for (const [envIn, stored, expected] of endpointCases) assert.deepEqual(resolveEndpoint(envIn, stored), expected)

  const oldCli = await openMockHubCli(t, {
    'POST /api/auth/login': () => ({ body: { token: 'tok-old-hub' } }),
    'GET /api/conversations': () => ({ body: [] }),
    'GET /api/auth/status': (_b, req) => ({ body: { configured: true, authenticated: req.headers['authorization'] !== undefined } }),
  })
  const newCli = await openMockHubCli(t, {
    'GET /api/auth/status': (_b, req) => ({ body: { configured: true, authenticated: req.headers['authorization'] !== undefined } }),
    'GET /api/conversations': () => ({ body: [] }),
  })

  await oldCli.json(['login', '--password', 'pw'], { extraEnv: { HELMX_TOKEN: undefined } })
  assert.deepEqual(JSON.parse(await fsp.readFile(path.join(oldCli.dir, 'cli-token'), 'utf8')), { hubUrl: oldCli.url, token: 'tok-old-hub' })
  await assertPrivateCredentialFile(path.join(oldCli.dir, 'cli-token'))

  // Targeting newHub never leaks oldHub's stored token
  const newNoTok = makeCliEnv(newCli.url, oldCli.dir, { HELMX_TOKEN: undefined })
  assert.deepEqual(JSON.parse((await runCliCaptured(['status', '--json'], newNoTok)).out), { configured: true, authenticated: false })
  assert.equal(newCli.lastHit()?.authorization, undefined)
  const leaked = await runCliCaptured(['conversations', 'list', '--json'], newNoTok)
  assert.equal(leaked.code, 1)
  assert.equal(parseCliError(leaked).code, 'unauthorized')

  // Explicit HELMX_TOKEN works on newHub; omitting HELMX_HUB_URL uses stored hubUrl + token
  assert.equal((await runCliCaptured(['conversations', 'list', '--json'], makeCliEnv(newCli.url, oldCli.dir, { HELMX_TOKEN: 'tok-new-hub' }))).code, 0)
  assert.equal(newCli.lastHit()?.authorization, 'Bearer tok-new-hub')
  assert.equal((await runCliCaptured(['conversations', 'list', '--json'], { HELMX_DATA_DIR: oldCli.dir })).code, 0)
  assert.equal(oldCli.lastHit()?.authorization, 'Bearer tok-old-hub')

  // HELMX_TOKEN without HELMX_HUB_URL fails inside HELMX_ENV=1, otherwise respects stored hubUrl
  const hitsBefore = oldCli.hits.length
  const managedMissing = await runCliCaptured(['conversations', 'list', '--json'], { HELMX_DATA_DIR: oldCli.dir, HELMX_TOKEN: 'proc-tok', HELMX_ENV: '1' })
  assert.equal(managedMissing.code, 1)
  assert.equal(parseCliError(managedMissing).code, 'missing_hub_url')
  assert.equal(oldCli.hits.length, hitsBefore)
  assert.equal((await runCliCaptured(['conversations', 'list', '--json'], { HELMX_DATA_DIR: oldCli.dir, HELMX_TOKEN: 'override-tok' })).code, 0)
  assert.equal(oldCli.lastHit()?.authorization, 'Bearer override-tok')

  // On-disk cli-token missing hubUrl never attaches Authorization
  await fsp.writeFile(path.join(oldCli.dir, 'cli-token'), JSON.stringify({ token: 'tok-unbound' }), { mode: 0o600 })
  assert.equal((await oldCli.json<{ authenticated: boolean }>(['status'], { extraEnv: { HELMX_TOKEN: '' } })).authenticated, false)
  assert.equal(oldCli.lastHit()?.authorization, undefined)
  await oldCli.fail(['conversations', 'list'], 'unauthorized', { extraEnv: { HELMX_TOKEN: '' } })
})

test('cross-process concurrency: concurrent CLI login writes & Hub CredentialService writes stay isolated', async (t) => {
  const contenders = 4
  const arrived = deferred()
  const release = deferred()
  let loginsInFlight = 0
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
  const distCliEntry = path.join(repoRoot, 'packages', 'cli', 'dist', 'index.js')
  const useDist = existsSync(distCliEntry) && existsSync(path.join(repoRoot, 'packages', 'protocol', 'dist', 'index.js'))
  const cliArgsPrefix = useDist ? [distCliEntry] : [resolveTsxCli(), path.join(repoRoot, 'packages', 'cli', 'src', 'index.ts')]

  const { dir: dataDir, hub } = await openMockHubCli(t, {
    'POST /api/auth/login': async (body) => {
      if (++loginsInFlight === contenders) arrived.resolve()
      await release.promise
      return { body: { token: `tok-cli-${(body as { password: string }).password}` } }
    },
  })
  const runCliChild = (password: string): Promise<{ code: number | null; err: string }> =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [...cliArgsPrefix, 'login', '--password', password, '--json'], {
        env: { ...process.env, ...makeCliEnv(hub.url, dataDir, { HELMX_TOKEN: '' }) },
        stdio: ['ignore', 'ignore', 'pipe'],
      })
      let err = ''
      child.stderr.on('data', (c: Buffer) => (err += c.toString('utf8')))
      child.on('error', reject)
      child.on('close', (code) => resolve({ code, err }))
    })
  const { CredentialService } = await import('@helmx/platform')
  const svc = new CredentialService(dataDir)
  await svc.set('base', 'sk-base-0123456789')

  const children = Array.from({ length: contenders }, (_, i) => runCliChild(`pw-${i}`))
  try {
    await withTimeout(Promise.race([
      arrived.promise,
      ...children.map((c) => c.then(({ err }) => assert.fail(`CLI exited before login barrier: ${err}`))),
    ]), 15_000, 'all CLI children must reach the login barrier')
    const serverSets = Array.from({ length: contenders }, (_, i) => svc.set(`provider-${i}`, `sk-value-${i}`))
    release.resolve()
    const [childResults] = await Promise.all([Promise.all(children), Promise.all(serverSets)])
    for (const r of childResults) assert.equal(r.code, 0, r.err)
  } finally {
    release.resolve()
    await Promise.allSettled(children)
  }

  const final = JSON.parse(await fsp.readFile(path.join(dataDir, 'credentials.json'), 'utf8')) as Record<string, unknown> & { providers: Record<string, { value: string }> }
  assert.equal(final['cli'], undefined)
  const finalToken = JSON.parse(await fsp.readFile(path.join(dataDir, 'cli-token'), 'utf8')) as { hubUrl: string; token: string }
  assert.equal(finalToken.hubUrl, hub.url)
  assert.match(finalToken.token, /^tok-cli-pw-[0-3]$/)
  assert.deepEqual(await svc.list(), ['base', 'provider-0', 'provider-1', 'provider-2', 'provider-3'])
  for (let i = 0; i < contenders; i++) assert.equal(final.providers[`provider-${i}`]?.value, `sk-value-${i}`)
  await assertPrivateCredentialFile(path.join(dataDir, 'credentials.json'))
  await assertPrivateCredentialFile(path.join(dataDir, 'cli-token'))
  assert.deepEqual((await fsp.readdir(dataDir)).filter((f) => f.includes('.lock') || f.includes('.tmp')), [])
})

test('credential lock EACCES preserves files; update --check & update/start/stop/service help work offline', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-lock-error-')
  const lockPath = path.join(dir, 'cli-token.lock')
  const tokenPath = path.join(dir, 'cli-token')
  const owner = `${process.pid} existing-owner\n`
  await fsp.writeFile(lockPath, owner)
  await fsp.writeFile(tokenPath, 'original')
  const origReadFile = fsp.readFile.bind(fsp)
  const stub = vi.spyOn(fsp, 'readFile').mockImplementation((async (...args: Parameters<typeof fsp.readFile>) => {
    if (String(args[0]) === lockPath) throw Object.assign(new Error('access denied'), { code: 'EACCES' })
    return origReadFile(...args)
  }) as typeof fsp.readFile)
  try {
    await assert.rejects(updateCliCredentials(dir, { token: 'replacement' }), (e: unknown) => e instanceof CliError && e.code === 'credentials_lock_failed')
    stub.mockRestore()
    assert.equal(await origReadFile(lockPath, 'utf8'), owner)
    assert.equal(await origReadFile(tokenPath, 'utf8'), 'original')
    assert.deepEqual((await fsp.readdir(dir)).sort(), ['cli-token', 'cli-token.lock'])
  } finally {
    stub.mockRestore()
  }

  // update --check ignores corrupt cli-token and queries selected channel
  const off = openOfflineCli(t, { prefix: 'helmx-cli-update-' })
  const installRoot = path.join(off.dir, 'installation')
  await fsp.writeFile(path.join(off.dir, 'cli-token'), 'invalid-json')
  const requests: string[] = []
  const checkOut = await off.json(['update', '--check', '--channel', 'beta', '--registry', 'https://registry.example'], {
    extraEnv: { HELMX_TOKEN: undefined, HELMX_HUB_INSTALL_ROOT: installRoot, HELMX_PAYLOAD_PACKAGE: '@test/helmx-hub' },
    fetch: async (input) => { requests.push(String(input)); return Response.json({ version: '1.2.0-beta.1' }) },
  })
  assert.deepEqual(requests, ['https://registry.example/@test/helmx-hub/beta'])
  assert.deepEqual(checkOut, { currentVersion: null, latestVersion: '1.2.0-beta.1', updateAvailable: true, blocked: null })
  await assert.rejects(fsp.stat(installRoot), { code: 'ENOENT' })

  // update/start/stop/service help & flag validation offline
  let netCalls = 0
  const noNet = { extraEnv: { HELMX_HUB_INSTALL_ROOT: path.join(off.dir, 'install') }, fetch: async () => { netCalls++; throw new Error('unexpected network') } }
  assert.doesNotMatch((await off.ok(['update', '--help'], noNet)).out, /--watch/)
  for (const [argv, code] of [
    [['update', '--channel', 'beta', '--version', '1.2.0'], 'conflicting_flags'],
    [['update', '--check', '--force'], 'invalid_option_for_command'],
    [['update', '--watch'], 'unknown_flag'],
    [['update', '--interval-ms', '900000'], 'unknown_flag'],
    [['update', '--tarball', 'payload.tgz'], 'tarball_requires_version'],
    [['update', '--version', 'v1.2.0'], 'invalid_version'],
    [['service', 'bogus'], 'invalid_argument'],
    [['start', '--detached', '--bogus'], 'unknown_flag'],
  ] as const) await off.fail(argv, code, noNet)
  assert.equal((await off.run(['service', '--json'], noNet)).code, 1)

  const startHelp = (await off.ok(['start', '--help'], noNet)).out
  assertMatches(startHelp, [/-d, --detached\[=true\|false\]/])
  assert.doesNotMatch(startHelp, /\(-d;/)
  await off.ok(['stop', '--help'], noNet)
  assert.match((await off.ok(['service', '--help'], noNet)).out, /install \| uninstall \| status/)
  assert.equal(netCalls, 0)
})
