/**
 * Hub control channel (real process), shutdown coordinator, stale socket hygiene, and web-dist resolution tests.
 */
import { CONTROL_TIMEOUT_MS, HUB_CONTROL_PRODUCT, atomicWriteJson, controlEndpoint, controlRequest } from '@helmx/env-io'
import { hubVersion } from '@helmx/kernel'
import { useTempDir, waitFor } from '@helmx/test-kit/node'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, vi, type TestContext } from 'vitest'
import { HUB_DATA_FILE, HUB_DATA_FORMATS, readHubGeneration } from '@helmx/env-io'
import { CredentialService } from '@helmx/platform'
import { inspectHubData } from '../src/data-check.js'
import { hubControlRecordPath, readHubControlRecord, startHubControlServer, type HubControlRecord } from '../src/control.js'
import { createHubShutdownCoordinator, runSequentialShutdownSteps } from '../src/shutdown.js'
import { resolveHubWebDistDir, resolveWebDistOption } from '../src/web-dist.js'

const makeTempRoot = useTempDir
const stderrText = new WeakMap<ChildProcess, string>()
const stderrOf = (child: ChildProcess) => stderrText.get(child) ?? ''
const repoFile = (rel: string) => path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', rel)

const freePort = () => new Promise<number>((res, rej) => {
  const s = net.createServer()
  s.once('error', rej)
  s.listen(0, '127.0.0.1', () => { const a = s.address(); s.close(() => res(typeof a === 'object' && a ? a.port : 0)) })
})
const waitExit = (c: ChildProcess) => new Promise<number | null>((r) => { if (c.exitCode !== null) r(c.exitCode); else c.once('exit', r) })

async function bootHub(t: TestContext, envOverrides?: Record<string, string>, dataDir = path.join(makeTempRoot(t), 'data')): Promise<{ child: ChildProcess; dataDir: string; record: HubControlRecord }> {
  const child = spawn(process.execPath, [repoFile('hub/dist/main.js')], {
    env: { ...process.env, HELMX_DATA_DIR: dataDir, HELMX_PORT: String(await freePort()), HELMX_HOST: '127.0.0.1', HELMX_WEB_DIST_DIR: 'false', ...envOverrides },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = '', stderr = ''
  child.stdout?.on('data', (c: Buffer) => { stdout += c.toString('utf8') })
  child.stderr?.on('data', (c: Buffer) => { stderr += c.toString('utf8'); stderrText.set(child, stderr) })
  stderrText.set(child, stderr)
  t.onTestFinished(() => { if (child.exitCode === null) child.kill('SIGKILL') })
  await waitFor(() => stdout.includes('Helmx Hub:'), { timeoutMs: 60_000, intervalMs: 50, message: `hub banner missing (${stderr.slice(-400)})` })
  const record = await readHubControlRecord(dataDir)
  assert.ok(record && record.pid === child.pid)
  return { child, dataDir, record }
}

// Windows kill() terminates without a signal event, so the Hub's SIGTERM handler never runs there and the exit code is
// null; the verified control stop is the one graceful shutdown that exits 0 on every platform.
const stopHub = async ({ child, record }: Awaited<ReturnType<typeof bootHub>>) => {
  if (process.platform === 'win32') {
    const stop = await controlRequest(record.endpoint, { type: 'stop', instanceId: record.instanceId }, 30_000, { pid: record.pid, instanceId: record.instanceId })
    assert.deepEqual([stop?.ok, stop?.state], [true, 'stopping'])
  } else child.kill('SIGTERM')
  assert.equal(await waitExit(child), 0, stderrOf(child).slice(-400))
}

async function createDeadUnixSocket(sockPath: string): Promise<number> {
  await mkdir(path.dirname(sockPath), { recursive: true })
  const child = spawn(process.execPath, ['-e', 'const net = require("node:net"); net.createServer().listen(process.argv[1], () => console.log("READY"));', sockPath], { stdio: ['ignore', 'pipe', 'pipe'] })
  await new Promise<void>((resolve, reject) => {
    let out = ''
    child.stdout?.on('data', (c: Buffer) => { out += c.toString('utf8'); if (out.includes('READY')) resolve() })
    child.once('error', reject)
    child.once('exit', (code) => { if (!out.includes('READY')) reject(new Error(`early exit ${code}`)) })
  })
  const pid = child.pid!
  child.kill('SIGKILL')
  await waitExit(child)
  return pid
}

test.for([{ override: '9.8.7-test.1' }, { override: undefined }])('hub main answers verified status/stop (version override $override)', { timeout: 120_000 }, async ({ override }, t) => {
  const { child, dataDir, record } = await bootHub(t, override ? { HELMX_VERSION_OVERRIDE: override } : undefined)
  assert.match(record.version, /^\d+\.\d+\.\d+/)
  assert.equal(record.version, override ?? hubVersion())
  if (process.platform === 'win32') assert.match(record.endpoint, /^\\\\\.\\pipe\\helmx-hub-[0-9a-f]{16}$/)
  else {
    assert.equal(path.dirname(record.endpoint), path.resolve(dataDir))
    assert.match(path.basename(record.endpoint), /^ctl-[0-9a-f]{12}\.sock$/)
    assert.equal((await stat(record.endpoint)).mode & 0o777, 0o600)
  }

  const verify = { pid: record.pid, instanceId: record.instanceId }
  const status = await controlRequest(record.endpoint, { type: 'status', instanceId: record.instanceId }, CONTROL_TIMEOUT_MS, verify)
  assert.deepEqual([status?.ok, status?.state, status?.version], [true, 'serving', record.version])
  const mismatch = await controlRequest(record.endpoint, { type: 'status', instanceId: '0'.repeat(32) })
  assert.deepEqual([mismatch?.ok, mismatch?.error], [false, 'instance_mismatch'])
  const stop = await controlRequest(record.endpoint, { type: 'stop', instanceId: record.instanceId }, 30_000, verify)
  assert.deepEqual([stop?.ok, stop?.state], [true, 'stopping'])
  assert.equal(await waitExit(child), 0, stderrOf(child).slice(-400))
  assert.equal(await readHubControlRecord(dataDir).catch(() => null), null)
  if (process.platform !== 'win32') await assert.rejects(lstat(record.endpoint), { code: 'ENOENT' })
})

test('main accepts the current unmarked schema, and read-only checks reject unknown directories, foreign formats and a mismatched key', async t => {
  const dataDir = path.join(makeTempRoot(t), 'data')
  const inspect = () => inspectHubData(dataDir, HUB_DATA_FORMATS)
  await mkdir(dataDir)
  const unknown = path.join(dataDir, 'unknown.db')
  await writeFile(unknown, 'preserve')
  await assert.rejects(inspect(), /unrecognized Hub data directory/)
  assert.deepEqual(await readdir(dataDir), ['unknown.db'])
  assert.equal(await readFile(unknown, 'utf8'), 'preserve')
  await rm(unknown)
  const policies = path.join(dataDir, 'resource-access')
  await mkdir(policies)
  await writeFile(path.join(policies, 'policy.json'), '{}')
  await assert.rejects(inspect(), { code: 'config_corrupt' })
  await atomicWriteJson(path.join(policies, 'policy.json'), { version: 1, subjects: [], groups: [] })
  assert.equal(await inspect(), null)
  await stopHub(await bootHub(t, {}, dataDir))
  const marker = path.join(dataDir, HUB_DATA_FILE)
  await rm(marker)
  assert.equal(await inspect(), null)
  assert.equal(existsSync(marker), false)
  const db = new DatabaseSync(path.join(dataDir, 'state.sqlite'))
  const row = ['builtin:projects', 'membership', 987654] as const
  try {
    db.prepare('INSERT INTO helmx_plugin_session_docs VALUES (?, ?, ?, ?, ?)').run(...row, '{}', 1)
    await assert.rejects(inspect(), /unsupported project membership format/)
    assert.equal(existsSync(marker), false)
    db.prepare('DELETE FROM helmx_plugin_session_docs WHERE plugin_id = ? AND name = ? AND conversation_id = ?').run(...row)
  } finally { db.close() }
  await stopHub(await bootHub(t, {}, dataDir))
  const generation = await readHubGeneration(dataDir)
  assert.ok(generation)
  await atomicWriteJson(marker, { generation, formats: { ...HUB_DATA_FORMATS, baseline: 2 } })
  await assert.rejects(inspect(), /unsupported Hub data formats/)
  await atomicWriteJson(marker, { generation, formats: HUB_DATA_FORMATS })
  const credentials = new CredentialService(dataDir)
  await credentials.set('provider', 'opaque-test-value')
  assert.equal(await inspect(), generation)
  const key = path.join(dataDir, 'keys/master.key')
  const wrongKey = Buffer.alloc(32, 18)
  await writeFile(key, wrongKey, { mode: 0o600 })
  await assert.rejects(inspect(), /master key identity mismatch/)
  assert.deepEqual(await readFile(key), wrongKey)
})

test.for(['signal', 'control', 'startup-failure'] as const)('shutdown from %s runs once, in order, through failures', async (source) => {
  const order: string[] = []
  const errors: [string, string][] = []
  let failures = 0
  const step = (name: string, fails = false) => () => {
    order.push(name)
    if (fails && source !== 'control') throw new Error(`${name} failed`)
  }
  const shutdown = createHubShutdownCoordinator({
    stopHeartbeat: step('heartbeat', true), closeIngress: step('ingress'), closeApp: step('app', true),
    closeHub: step('hub'), stopUpdater: step('updater'), closeControl: step('control'),
    onError: (error, name) => errors.push([name, (error as Error).message]),
    onFailure: () => { failures++ },
  })
  const first = shutdown(source)
  assert.ok(first === shutdown('control'))
  await first
  await shutdown('signal')
  const expected = ['heartbeat', 'ingress', 'app', 'hub', 'updater']
  if (source === 'signal') expected.push('control')
  assert.deepEqual(order, expected)
  assert.deepEqual(errors, source === 'signal' ? [['heartbeat', 'heartbeat failed'], ['app', 'app failed']] : [])
  assert.equal(failures, source === 'signal' ? 1 : 0)
})

test('shutdown collects every step failure', async () => {
  const errors = await runSequentialShutdownSteps(['a', 'b'].map(name => [name, () => { throw new Error(name) }] as const))
  assert.deepEqual(errors, [new Error('a'), new Error('b')])
})

test('control record publication failure closes the listener and preserves the conflicting directory', async (t) => {
  const dataDir = useTempDir(t, 'hctl-')
  const record = hubControlRecordPath(dataDir)
  await mkdir(record)
  const listen = vi.spyOn(net.Server.prototype, 'listen')
  try {
    await assert.rejects(startHubControlServer({ dataDir, version: '1.0.0', port: 3202, requestStop: async () => {} }))
    const server = listen.mock.instances[0]
    assert.ok(server)
    if (server.listening) t.onTestFinished(() => { server.close() })
    assert.equal(server.listening, false)
    assert.ok((await stat(record)).isDirectory())
  } finally { listen.mockRestore() }
})

test('readHubControlRecord, shutdown coordinator & stale socket hygiene', async (t) => {
  // corrupt / missing record
  const root = useTempDir(t, 'hctl-hub-')
  const dataDir = path.join(root, 'data')
  await mkdir(dataDir, { recursive: true })
  await writeFile(hubControlRecordPath(dataDir), '{not json', 'utf8')
  await assert.rejects(readHubControlRecord(dataDir), /corrupt/)
  assert.equal(await readHubControlRecord(path.join(root, 'nope')), null)

  // stale dead socket cleaned, live socket preserved, corrupt control file overwritten
  if (process.platform !== 'win32') {
    const deadSock = controlEndpoint(dataDir, '1'.repeat(32), HUB_CONTROL_PRODUCT)
    const siblingSock = path.join(dataDir, 'keep-sibling.sock')
    const deadPid = await createDeadUnixSocket(deadSock)
    await createDeadUnixSocket(siblingSock)
    await atomicWriteJson(hubControlRecordPath(dataDir), { instanceId: '1'.repeat(32), endpoint: deadSock, pid: deadPid, version: '0.1.0', port: 3202, startedAt: new Date().toISOString() }, { mode: 0o600 })
    const h1 = await startHubControlServer({ dataDir, version: '0.2.0', port: 3202, requestStop: async () => {} })
    t.onTestFinished(() => h1.close())
    await assert.rejects(lstat(deadSock), { code: 'ENOENT' })
    assert.equal((await lstat(siblingSock)).isSocket(), true)
    assert.equal((await readHubControlRecord(dataDir))?.endpoint, h1.endpoint)
    await h1.close()

    const liveSock = controlEndpoint(dataDir, '2'.repeat(32), HUB_CONTROL_PRODUCT)
    const liveServer = net.createServer()
    await new Promise<void>((res, rej) => { liveServer.once('error', rej); liveServer.listen(liveSock, res) })
    t.onTestFinished(() => new Promise<void>((r) => liveServer.close(() => r())))
    await atomicWriteJson(hubControlRecordPath(dataDir), { instanceId: '2'.repeat(32), endpoint: liveSock, pid: process.pid, version: '0.1.0', port: 3202, startedAt: new Date().toISOString() }, { mode: 0o600 })
    const h2 = await startHubControlServer({ dataDir, version: '0.2.0', port: 3202, requestStop: async () => {} })
    t.onTestFinished(() => h2.close())
    assert.equal((await lstat(liveSock)).isSocket(), true)
    await h2.close()
  }
  await writeFile(hubControlRecordPath(dataDir), '{corrupt', 'utf8')
  const h3 = await startHubControlServer({ dataDir, version: '0.3.0', port: 3202, requestStop: async () => {} })
  t.onTestFinished(() => h3.close())
  const rec3 = await readHubControlRecord(dataDir)
  assert.deepEqual([rec3?.version, rec3?.endpoint], ['0.3.0', h3.endpoint])
  await h3.close()
  await rm(dataDir, { recursive: true, force: true })
})

test('web-dist: layout detection, missing index/dir, ELOOP fail-closed, and HELMX_WEB_DIST_DIR overrides', (t) => {
  const root = useTempDir(t, 'helmx-webdist-')
  mkdirSync(path.join(root, 'hub', 'dist'), { recursive: true })
  mkdirSync(path.join(root, 'hub', 'src'), { recursive: true })
  mkdirSync(path.join(root, 'web', 'dist'), { recursive: true })
  const entry = path.join(root, 'hub', 'dist')
  const webDist = path.join(root, 'web', 'dist')

  assert.equal(resolveHubWebDistDir(entry), undefined)
  writeFileSync(path.join(webDist, 'index.html'), '<!doctype html><div id="root"></div>')
  assert.equal(resolveHubWebDistDir(entry), webDist)
  assert.equal(resolveHubWebDistDir(path.join(root, 'hub', 'src')), webDist)

  assert.deepEqual(resolveWebDistOption('/custom/dist', entry), { webDistDir: '/custom/dist' })
  for (const off of ['false', '0', '']) assert.deepEqual(resolveWebDistOption(off, entry), { webDistDir: false })
  assert.deepEqual(resolveWebDistOption(undefined, entry), { webDistDir: webDist })

  rmSync(path.join(root, 'web'), { recursive: true, force: true })
  assert.equal(resolveHubWebDistDir(entry), undefined)

  if (process.platform !== 'win32') {
    mkdirSync(webDist, { recursive: true })
    symlinkSync('index.html', path.join(webDist, 'index.html'))
    assert.throws(() => resolveHubWebDistDir(entry), (e: unknown) => (e as NodeJS.ErrnoException).code === 'ELOOP')
  }
})
