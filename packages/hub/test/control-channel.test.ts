/**
 * Hub control channel (real process), shutdown coordinator, stale socket hygiene, and web-dist resolution tests.
 */
import { CONTROL_TIMEOUT_MS, HUB_CONTROL_PRODUCT, atomicWriteJson, controlEndpoint, controlRequest } from '@helmx/env-io'
import { hubVersion } from '@helmx/kernel'
import { useTempDir, waitFor } from '@helmx/test-kit/node'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, type TestContext } from 'vitest'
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

async function bootHub(t: TestContext, envOverrides?: Record<string, string>): Promise<{ child: ChildProcess; dataDir: string; record: HubControlRecord }> {
  const dataDir = path.join(makeTempRoot(t), 'data')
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

test('hub main writes hub-control.json and answers verified status/stop (default & HELMX_VERSION_OVERRIDE)', { timeout: 120_000 }, async (t) => {
  // 1. default version
  const { child, dataDir, record } = await bootHub(t)
  assert.ok(child.pid === record.pid && /^\d+\.\d+\.\d+/.test(record.version) && record.version === hubVersion())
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

  // 2. HELMX_VERSION_OVERRIDE
  const override = '9.8.7-test.1'
  const b2 = await bootHub(t, { HELMX_VERSION_OVERRIDE: override })
  assert.equal(b2.record.version, override)
  const v2 = { pid: b2.record.pid, instanceId: b2.record.instanceId }
  const st2 = await controlRequest(b2.record.endpoint, { type: 'status', instanceId: b2.record.instanceId }, CONTROL_TIMEOUT_MS, v2)
  assert.deepEqual([st2?.ok, st2?.state, st2?.version], [true, 'serving', override])
  assert.equal((await controlRequest(b2.record.endpoint, { type: 'stop', instanceId: b2.record.instanceId }, 30_000, v2))?.ok, true)
  assert.equal(await waitExit(b2.child), 0, stderrOf(b2.child).slice(-400))
  assert.equal(await readHubControlRecord(b2.dataDir).catch(() => null), null)
})

test('readHubControlRecord, shutdown coordinator & stale socket hygiene', async (t) => {
  // corrupt / missing record
  const root = useTempDir(t, 'hctl-hub-')
  const dataDir = path.join(root, 'data')
  await mkdir(dataDir, { recursive: true })
  await writeFile(hubControlRecordPath(dataDir), '{not json', 'utf8')
  await assert.rejects(readHubControlRecord(dataDir), /corrupt/)
  assert.equal(await readHubControlRecord(path.join(root, 'nope')), null)

  // shutdown coordinator
  const ran: string[] = []
  const errs: Array<{ step: string; msg: string }> = []
  let failed = 0
  const coordinator = () => createHubShutdownCoordinator({
    stopHeartbeat: () => { ran.push('heartbeat'); throw new Error('hb failed') },
    closeIngress: () => { ran.push('ingress') },
    closeApp: () => { ran.push('app'); throw new Error('app failed') },
    closeHub: () => { ran.push('hub') },
    stopUpdater: () => { ran.push('updater') },
    closeControl: () => { ran.push('control') },
    onError: (e, step) => { errs.push({ step, msg: e instanceof Error ? e.message : String(e) }) },
    onFailure: () => { failed += 1 },
  })
  const coord = coordinator()
  await coord('signal')
  assert.deepEqual(ran, ['heartbeat', 'ingress', 'app', 'hub', 'updater', 'control'])
  assert.deepEqual(errs, [{ step: 'heartbeat', msg: 'hb failed' }, { step: 'app', msg: 'app failed' }])
  assert.equal(failed, 1)
  await coord('control')
  assert.equal(ran.length, 6)

  ran.length = 0
  await coordinator()('startup-failure')
  assert.deepEqual(ran, ['heartbeat', 'ingress', 'app', 'hub', 'updater'])
  assert.equal(errs.length, 2)
  assert.equal(failed, 1)

  const ctlOrder: string[] = []
  const ctlCoord = createHubShutdownCoordinator({
    stopHeartbeat: () => { ctlOrder.push('heartbeat') }, closeIngress: () => { ctlOrder.push('ingress') },
    closeApp: () => { ctlOrder.push('app') }, closeHub: () => { ctlOrder.push('hub') },
    stopUpdater: () => { ctlOrder.push('updater') }, closeControl: () => { ctlOrder.push('control') },
  })
  await ctlCoord('control')
  assert.deepEqual(ctlOrder, ['heartbeat', 'ingress', 'app', 'hub', 'updater'])
  assert.equal((await runSequentialShutdownSteps([{ name: 'a', run: () => { throw new Error('e1') } }, { name: 'b', run: () => { throw new Error('e2') } }])).length, 2)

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
