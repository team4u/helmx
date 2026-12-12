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
  deferred,
  makeCliEnv,
  openMockHubCli,
  parseCliError,
  runCliCaptured,
  useTempDir,
} from './helpers/cli-harness.js'

/**
 * Asserts private permissions on a credentials file: POSIX enforces 0600; Windows lacks
 * POSIX modes (NTFS uses ACLs, so stat.mode does not represent 0600) and checks file presence only.
 */
async function assertPrivateCredentialFile(file: string): Promise<void> {
  if (process.platform === 'win32') {
    await fsp.access(file)
    return
  }
  const st = await fsp.stat(file)
  assert.equal(st.mode & 0o777, 0o600)
}

/** Resolves the absolute path to tsx/cli inside the workspace for cross-process TS child invocations. */
function resolveTsxCli(): string {
  const require = createRequire(import.meta.url)
  return require.resolve('tsx/cli')
}

test('setup/login exchanges token and writes 0600 cli-token without modifying providers/pluginSecrets', async (t) => {
  const { dir, hub, run } = await openMockHubCli(t, {
    'POST /api/auth/login': (body) => {
      assert.deepEqual(body, { password: 'pw' })
      return { body: { token: 'tok-1' } }
    },
    'GET /api/conversations': () => ({ body: [] }),
  })
  const credFile = path.join(dir, 'credentials.json')
  const tokenFile = path.join(dir, 'cli-token')
  // Pre-seed server-side structure + extra unknown keys (no legacy cli key): login must not touch this file
  const legacyBefore = `${JSON.stringify({ providers: { openai: 'sk-x' }, pluginSecrets: { herdr: 's' }, futureKey: 1 }, null, 2)}\n`
  await fsp.writeFile(credFile, legacyBefore)
  const r = await run(['login', '--password', 'pw', '--json'], { extraEnv: { HELMX_TOKEN: undefined } })
  assert.equal(r.code, 0, r.err)
  assert.equal(JSON.parse(r.out).token, 'tok-1')
  // Login state lives in standalone cli-token (0600); credentials.json remains untouched
  await assertPrivateCredentialFile(tokenFile)
  assert.deepEqual(JSON.parse(await fsp.readFile(tokenFile, 'utf8')), { hubUrl: hub.url, token: 'tok-1' })
  assert.equal(await fsp.readFile(credFile, 'utf8'), legacyBefore)
  // HELMX_TOKEN env var takes precedence over credentials file
  const r2 = await run(['conversations', 'list', '--json'], { extraEnv: { HELMX_TOKEN: 'env-tok' } })
  assert.equal(r2.code, 0, r2.err)
  assert.equal(hub.recorded.hits.at(-1)?.authorization, 'Bearer env-tok')
})

test('hub unreachable and 401 suggest login', async (t) => {
  const { dir, run } = await openMockHubCli(t, {
    'GET /api/conversations': () => ({ status: 401, body: { error: { code: 'unauthorized', message: 'token invalid' } } }),
  })
  const unreachable = await runCliCaptured(['conversations', 'list', '--json'], makeCliEnv('http://127.0.0.1:1', dir, { HELMX_TOKEN: 'x' }))
  assert.equal(unreachable.code, 1)
  assert.equal(parseCliError(unreachable).code, 'hub_unreachable')

  const unauth = await run(['conversations', 'list', '--json'])
  assert.equal(unauth.code, 1)
  const err = parseCliError(unauth)
  assert.equal(err.code, 'unauthorized')
  assert.match(err.message, /helmx login/)
})

test('fails explicitly without a token (no silent unauthenticated fallback); --json outputs valid error JSON', async (t) => {
  const { run } = await openMockHubCli(t, { 'GET /api/conversations': () => ({ body: [] }) })
  const r = await run(['conversations', 'list', '--json'], { extraEnv: { HELMX_TOKEN: undefined } })
  assert.equal(r.code, 1)
  assert.equal(parseCliError(r).code, 'unauthorized')
})

test('unknown and missing commands return dedicated error codes', async (t) => {
  const { run } = await openMockHubCli(t, {})

  const unknown = await run(['bogus', 'cmd', '--json'])
  assert.equal(unknown.code, 1)
  assert.equal(parseCliError(unknown).code, 'unknown_command')

  const empty = await run(['--json'])
  assert.equal(empty.code, 1)
  assert.equal(parseCliError(empty).code, 'missing_command')

  const partial = await run(['conversations', '--json'])
  assert.equal(partial.code, 1)
  assert.equal(parseCliError(partial).code, 'unknown_command')
})

test('setup --password end-to-end; --help works even when Hub is offline', async (t) => {
  const { dir, hub, run } = await openMockHubCli(t, {
      'POST /api/auth/setup': (body) => {
        assert.deepEqual(body, { password: 'stdin-pw' })
        return { body: { token: 'tok-2' } }
      },
    })
  const viaFlag = await run(['setup', '--password', 'stdin-pw', '--json'])
  assert.equal(viaFlag.code, 0, viaFlag.err)
  assert.equal(JSON.parse(viaFlag.out).token, 'tok-2')
  const saved = JSON.parse(await fsp.readFile(path.join(dir, 'cli-token'), 'utf8')) as Record<string, unknown>
  assert.deepEqual(saved, { hubUrl: hub.url, token: 'tok-2' })

  // --help works offline (prints core help when Hub is unreachable, noting empty dynamic commands)
  const help = await runCliCaptured(['--help'], makeCliEnv('http://127.0.0.1:1', dir, { HELMX_TOKEN: undefined }))
  assert.equal(help.code, 0)
  assert.match(help.out, /Core commands/)
})

test('corrupt cli-token does not fall back to unauthenticated; core commands fail explicitly, --help still renders with diagnostic', async (t) => {
  const { dir, run } = await openMockHubCli(t, { 'GET /api/conversations': () => ({ body: [] }) })
  await fsp.writeFile(path.join(dir, 'cli-token'), '{ broken json !!', 'utf8')
  const noTok = { extraEnv: { HELMX_TOKEN: '' } }

  // Without env token: core command reads corrupt file and fails explicitly (never falls back silently)
  const r = await run(['conversations', 'list', '--json'], noTok)
  assert.equal(r.code, 1)
  assert.equal(parseCliError(r).code, 'credentials_unreadable')

  // Env token short-circuits disk reads: corrupt file is left untouched and command runs normally
  const bypass = await run(['conversations', 'list', '--json'])
  assert.equal(bypass.code, 0, bypass.err)
  assert.equal(await fsp.readFile(path.join(dir, 'cli-token'), 'utf8'), '{ broken json !!')

  // --help: core help still prints, credential error goes to stderr (without env token), and avoids misleading "no dynamic actions" text
  const help = await run(['--help'], noTok)
  assert.equal(help.code, 0)
  assert.match(help.out, /Core commands/)
  assert.match(help.err, /CLI credentials file is corrupt/)
  assert.doesNotMatch(help.out, /Hub provided no plugin action commands/)

  // Human mode surfaces the exact credential error
  const human = await run(['conversations', 'list'], noTok)
  assert.equal(human.code, 1)
  assert.match(human.err, /CLI credentials file is corrupt/)
})

test('status works without a token and attaches token when present to report real authentication state', async (t) => {
  const { dir, hub, run } = await openMockHubCli(t, {
    'GET /api/auth/status': (_body, req) => ({ body: { configured: true, authenticated: req.headers['authorization'] !== undefined } }),
  })
  const noToken = await run(['status', '--json'], { extraEnv: { HELMX_TOKEN: undefined } })
  assert.equal(noToken.code, 0, noToken.err)
  assert.deepEqual(JSON.parse(noToken.out), { configured: true, authenticated: false })
  assert.equal(hub.recorded.hits.at(-1)?.authorization, undefined)

  // With stored token in cli-token: status attaches Authorization and reports authenticated: true
  await fsp.writeFile(path.join(dir, 'cli-token'), JSON.stringify({ hubUrl: hub.url, token: 'tok-status' }), { mode: 0o600 })
  const withToken = await run(['status', '--json'], { extraEnv: { HELMX_TOKEN: undefined } })
  assert.equal(withToken.code, 0, withToken.err)
  assert.deepEqual(JSON.parse(withToken.out), { configured: true, authenticated: true })
  assert.equal(hub.recorded.hits.at(-1)?.authorization, 'Bearer tok-status')

  // setup/login always send unauthenticated requests (strip Authorization header)
  const { run: run2 } = await openMockHubCli(t, {
    'POST /api/auth/setup': (_body, req) => {
      assert.equal(req.headers['authorization'], undefined, 'setup must be unauthenticated')
      return { body: { token: 'tok-new' } }
    },
  })
  const setup = await run2(['setup', '--password', 'pw', '--json'], { extraEnv: { HELMX_TOKEN: 'ignored-env' } })
  assert.equal(setup.code, 0, setup.err)
})

test('send honors -- separator: --json after -- is sent as message text rather than parsed globally', async (t) => {
  const { hub, run } = await openMockHubCli(t, { 'POST /api/conversations/1/input': () => ({ body: { ok: true } }) })

  // --json after -- belongs to the message text; --json before -- enables global JSON output
  const r = await run(['send', '1', '--json', '--', '--json'])
  assert.equal(r.code, 0, r.err)
  const hit = hub.recorded.hits.find((h) => h.path === '/api/conversations/1/input')!
  assert.deepEqual((hit.body as { text: string }).text, '--json')
  // --json before -- takes effect: outputs JSON
  assert.deepEqual(JSON.parse(r.out), { ok: true })

  // Composing flags works normally
  const normal = await run(['send', '1', 'plain text', '--origin', 'agent', '--json'])
  assert.equal(normal.code, 0, normal.err)
  assert.deepEqual((hub.recorded.hits.at(-1)?.body as { text: string; origin: string }), { text: 'plain text', origin: 'agent' })
})

test('cross-Hub isolation: ignores stored token when HELMX_HUB_URL points to a different Hub', async (t) => {
  const { dir, hub: oldHub, run: runOld } = await openMockHubCli(t, {
    'POST /api/auth/login': () => ({ body: { token: 'tok-old-hub' } }),
    'GET /api/conversations': () => ({ body: [] }),
  })
  const { hub: newHub } = await openMockHubCli(t, {
    'GET /api/auth/status': (_body, req) => ({ body: { configured: true, authenticated: req.headers['authorization'] !== undefined } }),
    'GET /api/conversations': () => ({ body: [] }),
  })

  const login = await runOld(['login', '--password', 'pw', '--json'], { extraEnv: { HELMX_TOKEN: undefined } })
  assert.equal(login.code, 0, login.err)
  assert.deepEqual(JSON.parse(await fsp.readFile(path.join(dir, 'cli-token'), 'utf8')), { hubUrl: oldHub.url, token: 'tok-old-hub' })

  // When HELMX_HUB_URL points to newHub: old token is not sent across Hubs
  const newEnvNoToken = makeCliEnv(newHub.url, dir, { HELMX_TOKEN: undefined })
  const probe = await runCliCaptured(['status', '--json'], newEnvNoToken)
  assert.equal(probe.code, 0, probe.err)
  assert.deepEqual(JSON.parse(probe.out), { configured: true, authenticated: false })
  assert.equal(newHub.recorded.hits.find((h) => h.path === '/api/auth/status')!.authorization, undefined)

  const leaked = await runCliCaptured(['conversations', 'list', '--json'], newEnvNoToken)
  assert.equal(leaked.code, 1)
  assert.equal(parseCliError(leaked).code, 'unauthorized')

  // Explicit HELMX_TOKEN still takes precedence
  const explicit = await runCliCaptured(['conversations', 'list', '--json'], makeCliEnv(newHub.url, dir, { HELMX_TOKEN: 'tok-new-hub' }))
  assert.equal(explicit.code, 0, explicit.err)
  assert.equal(newHub.recorded.hits.at(-1)?.authorization, 'Bearer tok-new-hub')

  // Without env URL: uses credentials file hubUrl + token consistently
  const sameHub = await runCliCaptured(['conversations', 'list', '--json'], { HELMX_DATA_DIR: dir })
  assert.equal(sameHub.code, 0, sameHub.err)
  assert.equal(oldHub.recorded.hits.at(-1)?.authorization, 'Bearer tok-old-hub')
})

test('setup persists credentials even when data directory does not exist yet (creates dir before acquiring lock)', async (t) => {
  const { dir: parentDir, hub } = await openMockHubCli(t, { 'POST /api/auth/setup': () => ({ body: { token: 'tok-fresh' } }) })
  const dir = path.join(parentDir, 'nested-data')
  const r = await runCliCaptured(['setup', '--password', 'pw', '--json'], makeCliEnv(hub.url, dir, { HELMX_TOKEN: undefined }))
  assert.equal(r.code, 0, r.err)
  assert.equal((JSON.parse(await fsp.readFile(path.join(dir, 'cli-token'), 'utf8')) as { token: string }).token, 'tok-fresh')
  await assertPrivateCredentialFile(path.join(dir, 'cli-token'))
  assert.deepEqual((await fsp.readdir(dir)).filter((f) => f.includes('.lock') || f.includes('.tmp')), [])
})

test('cross-process concurrency: child CLI cli-token writes and Hub credentials.json writes do not interfere when login responses are released together', async (t) => {
  const contenders = 4
  const arrived = deferred()
  const release = deferred()
  let loginsInFlight = 0
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
  const distCliEntry = path.join(repoRoot, 'packages', 'cli', 'dist', 'index.js')
  const useDist =
    existsSync(distCliEntry) && existsSync(path.join(repoRoot, 'packages', 'protocol', 'dist', 'index.js'))
  const cliArgsPrefix = useDist
    ? [distCliEntry]
    : [resolveTsxCli(), path.join(repoRoot, 'packages', 'cli', 'src', 'index.ts')]

  // Synchronize real CLI processes at the point just before they persist cli-token.
  const { dir: dataDir, hub } = await openMockHubCli(t, {
      'POST /api/auth/login': async (body) => {
        if (++loginsInFlight === contenders) arrived.resolve()
        await release.promise
        return { body: { token: `tok-cli-${(body as { password: string }).password}` } }
      },
    })
  const runCliChild = (dataDir: string, password: string): Promise<{ code: number | null; err: string }> =>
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

  const children = Array.from({ length: contenders }, (_, i) => runCliChild(dataDir, `pw-${i}`))
  try {
    await withTimeout(Promise.race([
      arrived.promise,
      ...children.map((child) => child.then(({ err }) => assert.fail(`CLI exited before the login barrier: ${err}`))),
    ]), 15_000, 'all CLI children must reach the login barrier')
    const serverSets = Array.from({ length: contenders }, (_, i) => svc.set(`provider-${i}`, `sk-value-${i}`))
    release.resolve()
    const [childResults] = await Promise.all([Promise.all(children), Promise.all(serverSets)])
    for (const result of childResults) assert.equal(result.code, 0, result.err)
  } finally {
    release.resolve()
    await Promise.allSettled(children)
  }

  // Provider secrets stay intact (credentials.json no longer carries CLI login state); cli-token holds the last child's token
  const final = JSON.parse(await fsp.readFile(path.join(dataDir, 'credentials.json'), 'utf8')) as Record<string, unknown> & {
    providers: Record<string, { value: string }>
  }
  assert.equal(final['cli'], undefined, 'login state must not be written into credentials.json')
  const finalToken = JSON.parse(await fsp.readFile(path.join(dataDir, 'cli-token'), 'utf8')) as { hubUrl: string; token: string }
  assert.equal(finalToken.hubUrl, hub.url)
  assert.match(finalToken.token, /^tok-cli-pw-[0-3]$/)
  const ids = await svc.list()
  assert.deepEqual(ids, ['base', 'provider-0', 'provider-1', 'provider-2', 'provider-3'])
  for (let i = 0; i < contenders; i++) {
    assert.equal(final.providers[`provider-${i}`]?.value, `sk-value-${i}`)
  }
  // 0600 permissions and no leftover lock/temp files (Windows has no POSIX mode, verifies existence only)
  await assertPrivateCredentialFile(path.join(dataDir, 'credentials.json'))
  await assertPrivateCredentialFile(path.join(dataDir, 'cli-token'))
  const leftovers = (await fsp.readdir(dataDir)).filter((f) => f.includes('.lock') || f.includes('.tmp'))
  assert.deepEqual(leftovers, [])
})

test('origin binding: cli-token only authenticates the matching Hub and omits token when targeting another Hub', async (t) => {
  const { dir, hub, run } = await openMockHubCli(t, {
    'POST /api/auth/login': () => ({ body: { token: 'tok-origin' } }),
    'GET /api/conversations': () => ({ body: [] }),
  })
  const login = await run(['login', '--password', 'pw', '--json'], { extraEnv: { HELMX_TOKEN: '' } })
  assert.equal(login.code, 0, login.err)
  assert.deepEqual(JSON.parse(await fsp.readFile(path.join(dir, 'cli-token'), 'utf8')), { hubUrl: hub.url, token: 'tok-origin' })
  await assertPrivateCredentialFile(path.join(dir, 'cli-token'))
  const same = await runCliCaptured(['conversations', 'list', '--json'], { HELMX_DATA_DIR: dir, HELMX_TOKEN: '' })
  assert.equal(same.code, 0, same.err)
  assert.equal(hub.recorded.hits.at(-1)?.authorization, 'Bearer tok-origin')

  const { hub: otherHub } = await openMockHubCli(t, {
    'GET /api/auth/status': (_body, req) => ({ body: { configured: true, authenticated: req.headers['authorization'] !== undefined } }),
  })
  const probe = await runCliCaptured(['status', '--json'], makeCliEnv(otherHub.url, dir, { HELMX_TOKEN: '' }))
  assert.equal(probe.code, 0, probe.err)
  assert.deepEqual(JSON.parse(probe.out), { configured: true, authenticated: false })
})

test('origin binding: missing or blank hubUrl in stored credentials never forwards token to any Hub', async (t) => {
  type EndpointCase = [
    Record<string, string | undefined>,
    { hubUrl?: string; token: string },
    { baseUrl: string; token: string | undefined },
  ]
  const endpointCases: EndpointCase[] = [
    [
      { HELMX_HUB_URL: 'https://arbitrary.example:3202' },
      { token: 'tok-unbound' },
      { baseUrl: 'https://arbitrary.example:3202', token: undefined },
    ],
    [{ HELMX_HUB_URL: DEFAULT_HUB_URL }, { token: 'tok-unbound' }, { baseUrl: DEFAULT_HUB_URL, token: undefined }],
    [{}, { token: 'tok-unbound' }, { baseUrl: DEFAULT_HUB_URL, token: undefined }],
    [
      { HELMX_HUB_URL: 'https://arbitrary.example:3202' },
      { hubUrl: '   ', token: 'tok-unbound' },
      { baseUrl: 'https://arbitrary.example:3202', token: undefined },
    ],
    [{}, { hubUrl: '   ', token: 'tok-unbound' }, { baseUrl: DEFAULT_HUB_URL, token: undefined }],
    [
      { HELMX_HUB_URL: 'http://127.0.0.1:4100/' },
      { hubUrl: 'http://127.0.0.1:4100', token: 'tok-bound' },
      { baseUrl: 'http://127.0.0.1:4100', token: 'tok-bound' },
    ],
    [
      { HELMX_HUB_URL: 'https://arbitrary.example:3202', HELMX_TOKEN: 'tok-explicit' },
      { token: 'tok-unbound' },
      { baseUrl: 'https://arbitrary.example:3202', token: 'tok-explicit' },
    ],
  ]
  for (const [envIn, stored, expected] of endpointCases) assert.deepEqual(resolveEndpoint(envIn, stored), expected)

  // End-to-end: on-disk cli-token without hubUrl must not leak Authorization to HELMX_HUB_URL
  const { dir, hub, run } = await openMockHubCli(t, {
    'GET /api/auth/status': (_body, req) => ({ body: { configured: true, authenticated: req.headers['authorization'] !== undefined } }),
    'GET /api/conversations': () => ({ body: [] }),
  })
  await fsp.writeFile(path.join(dir, 'cli-token'), JSON.stringify({ token: 'tok-unbound' }), { mode: 0o600 })

  const probe = await run(['status', '--json'], { extraEnv: { HELMX_TOKEN: '' } })
  assert.equal(probe.code, 0, probe.err)
  assert.equal(JSON.parse(probe.out).authenticated, false, 'missing hubUrl must not attach stored token')
  assert.equal(hub.recorded.hits.find((h) => h.path === '/api/auth/status')?.authorization, undefined)

  const list = await run(['conversations', 'list', '--json'], { extraEnv: { HELMX_TOKEN: '' } })
  assert.equal(list.code, 1)
  assert.equal(parseCliError(list).code, 'unauthorized')
})

test('corrupt cli-token errors explicitly; HELMX_TOKEN env var bypasses disk reads', async (t) => {
  const { dir, hub, run } = await openMockHubCli(t, { 'GET /api/conversations': () => ({ body: [] }) })
  await fsp.writeFile(path.join(dir, 'cli-token'), '{ broken !!', { mode: 0o600 })

  // Without env token: corrupt file errors explicitly instead of falling back to unauthenticated
  const broken = await run(['conversations', 'list', '--json'], { extraEnv: { HELMX_TOKEN: '' } })
  assert.equal(broken.code, 1)
  assert.equal(parseCliError(broken).code, 'credentials_unreadable')

  // Env token takes precedence: skips disk reads so corrupt file is untouched and command runs normally
  const bypass = await run(['conversations', 'list', '--json'], { extraEnv: { HELMX_TOKEN: 'env-tok' } })
  assert.equal(bypass.code, 0, bypass.err)
  assert.equal(hub.recorded.hits.at(-1)?.authorization, 'Bearer env-tok')
  assert.equal(await fsp.readFile(path.join(dir, 'cli-token'), 'utf8'), '{ broken !!')
})

test('HELMX_TOKEN without HELMX_HUB_URL fails inside HELMX_ENV=1 and otherwise respects stored remote hubUrl', async (t) => {
  const { dir, hub } = await openMockHubCli(t, { 'GET /api/conversations': () => ({ body: [] }) })
  await updateCliCredentials(dir, { hubUrl: hub.url, token: 'stored-tok' })

  const managedMissingUrl = await runCliCaptured(
    ['conversations', 'list', '--json'],
    { HELMX_DATA_DIR: dir, HELMX_TOKEN: 'proc-tok', HELMX_ENV: '1' },
  )
  assert.equal(managedMissingUrl.code, 1)
  assert.equal(parseCliError(managedMissingUrl).code, 'missing_hub_url')
  assert.equal(hub.recorded.hits.length, 0)

  const interactiveWithEnvToken = await runCliCaptured(
    ['conversations', 'list', '--json'],
    { HELMX_DATA_DIR: dir, HELMX_TOKEN: 'override-tok' },
  )
  assert.equal(interactiveWithEnvToken.code, 0, interactiveWithEnvToken.err)
  assert.equal(hub.recorded.hits.at(-1)?.authorization, 'Bearer override-tok')
})

test('fails explicitly on permission error reading existing credential lock while preserving lock and token files', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-lock-error-')
  const lockPath = path.join(dir, 'cli-token.lock')
  const tokenPath = path.join(dir, 'cli-token')
  const owner = `${process.pid} existing-owner\n`
  await fsp.writeFile(lockPath, owner)
  await fsp.writeFile(tokenPath, 'original')
  const readFile = fsp.readFile.bind(fsp)
  const stub = vi.spyOn(fsp, 'readFile').mockImplementation((async (...args: Parameters<typeof fsp.readFile>) => {
    if (String(args[0]) === lockPath) throw Object.assign(new Error('access denied'), { code: 'EACCES' })
    return readFile(...args)
  }) as typeof fsp.readFile)
  try {
    await assert.rejects(updateCliCredentials(dir, { token: 'replacement' }), (error: unknown) =>
      error instanceof CliError && error.code === 'credentials_lock_failed')
    stub.mockRestore()
    assert.equal(await readFile(lockPath, 'utf8'), owner)
    assert.equal(await readFile(tokenPath, 'utf8'), 'original')
    assert.deepEqual((await fsp.readdir(dir)).sort(), ['cli-token', 'cli-token.lock'])
  } finally {
    stub.mockRestore()
  }
})

test('helmx update --check queries the selected channel without loading Hub credentials', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-update-data-')
  const installRoot = path.join(dataDir, 'installation')
  await fsp.writeFile(path.join(dataDir, 'cli-token'), 'invalid-json')
  const env = makeCliEnv('http://127.0.0.1:1', dataDir, {
    HELMX_TOKEN: undefined,
    HELMX_HUB_INSTALL_ROOT: installRoot,
    HELMX_PAYLOAD_PACKAGE: '@test/helmx-hub',
  })
  const requests: string[] = []
  const result = await runCliCaptured(['update', '--check', '--channel', 'beta', '--registry', 'https://registry.example', '--json'], env, {
    fetch: async (input) => {
      requests.push(String(input))
      return Response.json({ version: '1.2.0-beta.1' })
    },
  })
  assert.equal(result.code, 0, result.err)
  assert.deepEqual(requests, ['https://registry.example/@test/helmx-hub/beta'])
  assert.deepEqual(JSON.parse(result.out), {
    currentVersion: null,
    latestVersion: '1.2.0-beta.1',
    updateAvailable: true,
    blocked: null,
  })
  await assert.rejects(fsp.stat(installRoot), { code: 'ENOENT' })
})

test('helmx update/start help and flag validation work offline', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-update-flags-')
  const env = makeCliEnv('http://127.0.0.1:1', dir, { HELMX_HUB_INSTALL_ROOT: path.join(dir, 'install') })
  let requests = 0
  const options = {
    fetch: async () => {
      requests++
      throw new Error('unexpected network request')
    },
  }
  const help = await runCliCaptured(['update', '--help'], env, options)
  assert.equal(help.code, 0, help.err)
  assert.doesNotMatch(help.out, /--watch/, 'the supervised watch mode is gone; lifecycle verbs replace it')
  for (const [argv, code] of [
    [['--channel', 'beta', '--version', '1.2.0'], 'conflicting_flags'],
    [['--check', '--force'], 'invalid_option_for_command'],
    [['--watch'], 'unknown_flag'],
    [['--interval-ms', '900000'], 'unknown_flag'],
    [['--tarball', 'payload.tgz'], 'tarball_requires_version'],
    [['--version', 'v1.2.0'], 'invalid_version'],
  ] as const) {
    const result = await runCliCaptured(['update', ...argv, '--json'], env, options)
    assert.equal(result.code, 1, argv.join(' '))
    assert.equal(JSON.parse(result.err).error.code, code)
  }
  // start verbs are registered and validated offline too (unknown flags rejected, -d alias parsed).
  const startHelp = await runCliCaptured(['start', '--help'], env, options)
  assert.equal(startHelp.code, 0, startHelp.err)
  assert.match(startHelp.out, /-d, --detached\[=true\|false\]/)
  assert.doesNotMatch(startHelp.out, /\(-d;/)
  const stopHelp = await runCliCaptured(['stop', '--help'], env, options)
  assert.equal(stopHelp.code, 0, stopHelp.err)
  const serviceHelp = await runCliCaptured(['service', '--help'], env, options)
  assert.equal(serviceHelp.code, 0, serviceHelp.err)
  assert.match(serviceHelp.out, /install \| uninstall \| status/)
  const badAction = await runCliCaptured(['service', 'bogus', '--json'], env, options)
  assert.equal(badAction.code, 1)
  assert.equal(JSON.parse(badAction.err).error.code, 'invalid_argument')
  const missingAction = await runCliCaptured(['service', '--json'], env, options)
  assert.equal(missingAction.code, 1)
  const badFlag = await runCliCaptured(['start', '--detached', '--bogus', '--json'], env, options)
  assert.equal(badFlag.code, 1)
  assert.equal(JSON.parse(badFlag.err).error.code, 'unknown_flag')
  assert.equal(requests, 0)
})
