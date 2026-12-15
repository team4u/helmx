import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fsp from 'node:fs/promises'
import net from 'node:net'
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path'
import { test, type TestContext } from 'vitest'
import { deferred } from '@helmx/test-kit'
import { useTempDir } from '@helmx/test-kit/node'
import {
  checkLinuxLinger, controlEndpoint, controlRequest, createControlServer, CONTROL_TIMEOUT_MS,
  decodeServiceOutput, encodeServiceFileContent, getOsServiceStatus, installOsService,
  isLinuxUnitCrashed, readLinuxServiceLogs, readLinuxUnitState, removeStaleControlEndpoint,
  renderServiceSpec, resolveStableNodePath, uninstallOsService,
  type OsServiceProfile, type ServiceExec,
} from '../src/index.js'
import { assertPosixMode, isPosix, pathExists } from './helpers/fs-fixtures.js'

const testProfile: OsServiceProfile = {
  darwinLabel: 'ai.helmx.test', linuxUnit: 'helmx-test.service', winTask: 'HelmxTest',
  description: 'Helmx Test Service', cliArgs: ['start', '--data-dir', '/data'], logPath: '/data/test.log',
}
const WIN_NODE = 'C:\\Program Files\\nodejs\\node.exe'
const okExec = (stdout = ''): ServiceExec => ({ run: async () => ({ code: 0, stdout, stderr: '' }) })
const winRunFailExec: ServiceExec = {
  run: async (_c, args) =>
    args.includes('/Query') ? { code: 1, stdout: '', stderr: 'ERROR: The system cannot find the file specified.' }
      : args.includes('/Run') ? { code: 1, stdout: '', stderr: 'ERROR: No interactive logon session.' }
        : { code: 0, stdout: '', stderr: '' },
}

async function openServer(t: TestContext, opts: Parameters<typeof createControlServer>[0], autoClose = true) {
  const server = createControlServer(opts)
  await server.listening
  if (autoClose) t.onTestFinished(() => server.close())
  return server
}

async function listenRawServer(t: TestContext, endpoint: string, onSocket: (s: net.Socket) => void) {
  if (isPosix) await fsp.mkdir(dirname(endpoint), { recursive: true })
  const srv = net.createServer(onSocket)
  await new Promise<void>((res, rej) => { srv.once('error', rej); srv.listen(endpoint, () => res()) })
  t.onTestFinished(() => new Promise<void>((res) => srv.close(() => res())))
  return srv
}

function writeChunked(stream: net.Socket, buf: Buffer, endAfter = false) {
  let pos = 0
  const step = () => {
    const end = Math.min(pos + 2, buf.length)
    stream.write(buf.subarray(pos, end))
    pos = end
    if (pos < buf.length) setTimeout(step, 2)
    else if (endAfter) stream.end()
  }
  step()
}

const renderTestSpec = (overrides: Partial<Parameters<typeof renderServiceSpec>[0]> & { platform: NodeJS.Platform }) =>
  renderServiceSpec({ nodePath: '/usr/bin/node', cliEntryPath: '/opt/cli.js', dataDir: '/data', profile: testProfile, serviceHome: '/tmp/home', ...overrides })

test('controlEndpoint namespaces products, normalizes dataDir, and fails fast past sun_path limit', () => {
  const [hub, node] = [controlEndpoint('/data', 'abc', 'helmx-hub'), controlEndpoint('/data', 'abc', 'helmx-node')]
  if (!isPosix) {
    assert.match(hub, /^\\\\\.\\pipe\\helmx-hub-[0-9a-f]{16}$/)
    assert.match(node, /^\\\\\.\\pipe\\helmx-node-[0-9a-f]{16}$/)
    assert.match(controlEndpoint('C:\\data', 'abc', 'helmx-hub'), /^\\\\\.\\pipe\\helmx-hub-[0-9a-f]{16}$/)
  } else {
    assert.deepEqual([dirname(hub), dirname(node)], [resolve('/data'), resolve('/data')])
    assert.match(basename(hub), /^ctl-[0-9a-f]{12}\.sock$/)
    assert.match(basename(node), /^ctl-[0-9a-f]{12}\.sock$/)
    const relDataDir = relative(process.cwd(), '/data/rel-data')
    assert.equal(isAbsolute(relDataDir), false)
    assert.equal(controlEndpoint(relDataDir, 'abc', 'helmx-hub'), controlEndpoint(resolve(relDataDir), 'abc', 'helmx-hub'))
    const maxBytes = process.platform === 'darwin' ? 103 : 107
    assert.equal(Buffer.byteLength(controlEndpoint(`/${'a'.repeat(maxBytes - 23)}`, 'abc', 'helmx-node'), 'utf8'), maxBytes)
    for (const bad of [`/${'a'.repeat(maxBytes - 22)}`, join('/tmp', '中'.repeat(40))]) {
      assert.throws(() => controlEndpoint(bad, 'abc', 'helmx-node'), /exceeding the (103|107)-byte Unix domain socket limit/)
    }
  }
  assert.notEqual(hub, node)
  assert.equal(hub, controlEndpoint('/data/', 'abc', 'helmx-hub'))
  assert.notEqual(hub, controlEndpoint('/other', 'abc', 'helmx-hub'))
})

test('control roundtrip: status, identity validation, stop lifecycle, reported pid alignment, and vanished-peer settlement', async (t) => {
  const dir = useTempDir(t, 'hctl-')
  const idA = 'a'.repeat(32)
  const epA = controlEndpoint(join(dir, 'a'), idA, 'helmx-test')
  await openServer(t, { endpoint: epA, instanceId: idA, onStatus: () => ({ pid: process.pid, state: 'serving', version: '1.2.3' }), onStop: async () => {} })

  const status = await controlRequest(epA, { type: 'status', instanceId: idA }, CONTROL_TIMEOUT_MS, { pid: process.pid, instanceId: idA })
  assert.ok(status !== null && status.ok === true)
  assert.deepEqual([status.state, status.version, status.pid], ['serving', '1.2.3', process.pid])
  const wrongInst = await controlRequest(epA, { type: 'status', instanceId: 'b'.repeat(32) })
  assert.ok(wrongInst !== null && !wrongInst.ok && wrongInst.error === 'instance_mismatch')
  assert.equal(await controlRequest(epA, { type: 'status', instanceId: idA }, CONTROL_TIMEOUT_MS, { pid: 999999 }), null)
  const unknown = await controlRequest(epA, { type: 'upgrade' as const, instanceId: idA })
  assert.ok(unknown !== null && !unknown.ok && unknown.error === 'upgrade_not_supported')

  // Stop runs handler, replies, and closes server
  const idC = 'c'.repeat(32)
  const epC = controlEndpoint(join(dir, 'c'), idC, 'helmx-test')
  let stopped = 0
  await openServer(t, { endpoint: epC, instanceId: idC, onStatus: () => ({ pid: process.pid, state: 'serving' }), onStop: async () => { stopped += 1 } })
  const reply = await controlRequest(epC, { type: 'stop', instanceId: idC }, 15_000, { pid: process.pid, instanceId: idC })
  assert.ok(reply !== null && reply.ok && reply.state === 'stopping' && stopped === 1)
  assert.equal(await controlRequest(epC, { type: 'status', instanceId: idC }, 500), null)

  // Stop aligns response pid with onStatus().pid
  const id9 = '9'.repeat(32)
  const ep9 = controlEndpoint(join(dir, 'p'), id9, 'helmx-test')
  const reportedPid = process.pid + 12_345
  await openServer(t, { endpoint: ep9, instanceId: id9, onStatus: () => ({ pid: reportedPid, state: 'serving' }), onStop: async () => {} })
  const pidReply = await controlRequest(ep9, { type: 'stop', instanceId: id9 }, 15_000, { pid: reportedPid, instanceId: id9 })
  assert.ok(pidReply !== null && pidReply.ok && pidReply.pid === reportedPid)

  // Stop settles promptly even when client vanishes before reply is written
  const idF = 'f'.repeat(32)
  const epF = controlEndpoint(join(dir, 'vanish'), idF, 'helmx-vanish')
  const [stopStarted, stopGate] = [deferred<void>(), deferred<void>()]
  let vanishStopped = 0
  const vanishServer = await openServer(t, {
    endpoint: epF, instanceId: idF, onStatus: () => ({ pid: process.pid, state: 'serving' }),
    onStop: async () => { vanishStopped += 1; stopStarted.resolve(); await stopGate.promise },
  }, false)
  const client = net.connect(epF)
  const clientClosed = new Promise<void>((res) => client.once('close', () => res()))
  client.on('error', () => undefined)
  await new Promise<void>((res, rej) => { client.once('connect', res); client.once('error', rej) })
  client.write(`${JSON.stringify({ type: 'stop', instanceId: idF })}\n`)
  await stopStarted.promise
  client.destroy()
  await clientClosed
  stopGate.resolve()
  const startMs = Date.now()
  await vanishServer.close()
  assert.equal(vanishStopped, 1)
  assert.ok(Date.now() - startMs < 10_000)
  assert.equal(await controlRequest(epF, { type: 'status', instanceId: idF }, 500), null)
})

test('controlRequest settles immediately on server disconnect and preserves split multi-byte UTF-8 payloads', async (t) => {
  const dir = useTempDir(t, 'hctl-utf8-')
  const dropEp = controlEndpoint(join(dir, 'drop'), 'd'.repeat(32), 'helmx-drop')
  await listenRawServer(t, dropEp, (s) => s.destroy())
  const startMs = Date.now()
  assert.equal(await controlRequest(dropEp, { type: 'status', instanceId: 'd'.repeat(32) }, 30_000), null)
  assert.ok(Date.now() - startMs < 3_000)

  const utf8Id = 'e'.repeat(32)
  const utf8Ep = controlEndpoint(join(dir, 'utf8'), utf8Id, 'helmx-utf8')
  const richText = '状态正常-🚀-日本語-한국어'
  let receivedInput: unknown
  await openServer(t, {
    endpoint: utf8Ep, instanceId: utf8Id, onStatus: () => ({ pid: process.pid, state: richText }), onStop: async () => {},
    onUpgrade: async (input) => { receivedInput = input; return { echoed: richText } },
  })
  const rawPayload = Buffer.from(`${JSON.stringify({ type: 'upgrade', instanceId: utf8Id, input: { note: richText } })}\n`, 'utf8')
  const serverReply = await new Promise<string>((res, rej) => {
    const client = net.connect(utf8Ep).setEncoding('utf8')
    let acc = ''
    client.on('connect', () => writeChunked(client, rawPayload))
    client.on('data', (c: string) => { acc += c; if (acc.includes('\n')) { client.destroy(); res(acc.trim()) } })
    client.on('error', rej)
  })
  assert.deepEqual(receivedInput, { note: richText })
  const parsed = JSON.parse(serverReply) as { ok: boolean; state: string; result: { echoed: string } }
  assert.deepEqual([parsed.ok, parsed.state, parsed.result.echoed], [true, richText, richText])

  const splitEp = controlEndpoint(join(dir, 'split-srv'), utf8Id, 'helmx-split')
  const splitBytes = Buffer.from(`${JSON.stringify({ ok: true, pid: process.pid, instanceId: utf8Id, state: richText })}\n`, 'utf8')
  await listenRawServer(t, splitEp, (s) => s.once('data', () => writeChunked(s, splitBytes, true)))
  const clientRes = await controlRequest(splitEp, { type: 'status', instanceId: utf8Id }, 5_000, { pid: process.pid, instanceId: utf8Id })
  assert.ok(clientRes !== null && clientRes.ok && clientRes.state === richText)
})

test('createControlServer sets 0600, protects foreign files on EADDRINUSE, and removeStaleControlEndpoint unlinks only dead sockets', async (t) => {
  const dir = useTempDir(t, 'hctl-perms-')
  const instanceId = '7'.repeat(32)
  const endpoint = controlEndpoint(join(dir, 'nested', 'data'), instanceId, 'helmx-node')
  await openServer(t, { endpoint, instanceId, onStatus: () => ({ pid: process.pid, state: 'serving' }), onStop: async () => {} })
  await assertPosixMode(endpoint, 0o600)

  const duplicate = createControlServer({ endpoint, instanceId, onStatus: () => ({ pid: process.pid, state: 'duplicate' }), onStop: async () => {} })
  await assert.rejects(duplicate.listening, /EADDRINUSE|already in use|listen/)
  await duplicate.close()
  const status = await controlRequest(endpoint, { type: 'status', instanceId }, CONTROL_TIMEOUT_MS, { pid: process.pid, instanceId })
  assert.ok(status !== null && status.ok && status.state === 'serving')

  if (!isPosix) { await removeStaleControlEndpoint('\\\\.\\pipe\\helmx-nonexistent'); return }

  const regFile = join(dir, 'not-a-socket.sock')
  await fsp.writeFile(regFile, 'keep-me', 'utf8')
  const blocked = createControlServer({ endpoint: regFile, instanceId, onStatus: () => ({ pid: process.pid, state: 'blocked' }), onStop: async () => {} })
  await assert.rejects(blocked.listening)
  await blocked.close()
  assert.equal(await fsp.readFile(regFile, 'utf8'), 'keep-me')

  await removeStaleControlEndpoint(join(dir, 'does-not-exist.sock'))
  await removeStaleControlEndpoint('')
  const jsonFile = join(dir, 'node.json')
  await fsp.writeFile(jsonFile, '{"ok":true}', 'utf8')
  await removeStaleControlEndpoint(jsonFile)
  assert.equal(await fsp.readFile(jsonFile, 'utf8'), '{"ok":true}')
  const subDir = join(dir, 'subdir')
  await fsp.mkdir(subDir)
  await removeStaleControlEndpoint(subDir)
  assert.equal((await fsp.lstat(subDir)).isDirectory(), true)

  const deadSock = controlEndpoint(dir, '1'.repeat(32), 'helmx-node')
  const child = spawn(process.execPath, ['-e', 'require("node:net").createServer().listen(process.argv[1],()=>console.log("READY"))', deadSock], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.onTestFinished(() => { try { child.kill('SIGKILL') } catch {} })
  await new Promise<void>((res, rej) => {
    let out = ''
    child.stdout?.on('data', (c: Buffer) => { out += c.toString('utf8'); if (out.includes('READY')) res() })
    child.once('error', rej)
    child.once('exit', (code) => { if (!out.includes('READY')) rej(new Error(`child exited before ready (code=${code})`)) })
  })
  child.kill('SIGKILL')
  await new Promise<void>((res) => (child.exitCode !== null || child.signalCode !== null ? res() : void child.once('exit', () => res())))
  assert.equal((await fsp.lstat(deadSock)).isSocket(), true)

  const sockSymlink = join(dir, 'link.sock')
  await fsp.symlink(deadSock, sockSymlink)
  await removeStaleControlEndpoint(sockSymlink)
  assert.equal((await fsp.lstat(sockSymlink)).isSymbolicLink(), true)
  assert.equal((await fsp.lstat(deadSock)).isSocket(), true)
  await removeStaleControlEndpoint(deadSock)
  await assert.rejects(fsp.lstat(deadSock), { code: 'ENOENT' })
})

test('renderServiceSpec is profile-driven, snapshots envPath on darwin/linux, and rejects control chars', () => {
  const hubProfile: OsServiceProfile = {
    darwinLabel: 'ai.helmx.hub', linuxUnit: 'helmx-hub.service', winTask: 'HelmxHub',
    description: 'Helmx Hub', cliArgs: ['start', '--data-dir', '/data'], logPath: '/data/hub.log',
  }
  const hub = renderTestSpec({ platform: 'linux', profile: hubProfile })
  assert.equal(hub.targetPath, '/tmp/home/.config/systemd/user/helmx-hub.service')
  assert.ok(hub.content.includes('Description=Helmx Hub') && hub.content.includes('Restart=always') && hub.content.includes('/opt/cli.js start --data-dir /data'))
  assert.deepEqual(hub.installCmd, ['systemctl', '--user', 'enable', 'helmx-hub.service'])

  const darwinHub = renderTestSpec({ platform: 'darwin', nodePath: '/usr/local/bin/node', profile: { ...hubProfile, darwinLabel: 'top.helmx.hub', cliArgs: ['start'] } })
  assert.equal(darwinHub.targetPath, '/tmp/home/Library/LaunchAgents/top.helmx.hub.plist')
  assert.ok(darwinHub.content.includes('<string>top.helmx.hub</string>') && darwinHub.content.includes('<string>/data/hub.log</string>') && !darwinHub.content.includes('EnvironmentVariables'))
  assert.equal(darwinHub.envPath, undefined)

  const darwinPath = '/opt/my tools/bin:/usr/local/bin:/tmp/a&b<c>d\'e"f:%h:$HOME'
  const darwin = renderTestSpec({ platform: 'darwin', nodePath: '/opt/homebrew/bin/node', envPath: darwinPath })
  assert.deepEqual([darwin.nodePath, darwin.envPath], ['/opt/homebrew/bin/node', darwinPath])
  assert.ok(darwin.content.includes('<key>EnvironmentVariables</key>') && darwin.content.includes('<key>PATH</key>') && darwin.content.includes('&amp;b&lt;c&gt;d&apos;e&quot;f:%h:$HOME'))

  const linuxPath = '/opt/my tools/bin:/opt/pct %h:/opt/dollar $HOME:/opt/quote "x"\\y\\%z'
  const linux = renderTestSpec({ platform: 'linux', envPath: linuxPath })
  assert.deepEqual([linux.nodePath, linux.envPath], ['/usr/bin/node', linuxPath])
  assert.equal(linux.content.split('\n').find((l) => l.startsWith('Environment=')), 'Environment="PATH=/opt/my tools/bin:/opt/pct %%h:/opt/dollar $HOME:/opt/quote \\"x\\"\\\\y\\\\%%z"')

  const win = renderTestSpec({ platform: 'win32', nodePath: WIN_NODE, envPath: 'C:\\Windows\\System32', cliEntryPath: 'C:\\helmx\\cli.js', dataDir: 'C:\\data', serviceHome: 'C:\\Users\\test' })
  assert.equal(win.envPath, undefined)
  assert.ok(!win.content.includes('C:\\Windows\\System32') && win.content.startsWith('<?xml version="1.0" encoding="UTF-16"?>\r\n') && win.content.includes('<RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>'))

  const emptyEnv = renderTestSpec({ platform: 'linux', envPath: '' })
  assert.ok(emptyEnv.envPath === undefined && !emptyEnv.content.includes('Environment='))
  for (const [platform, envPath] of [['linux', '/usr/bin\nExecStart=/evil'], ['darwin', '/usr/bin\x00/bad']] as const) {
    assert.throws(() => renderServiceSpec({ platform, envPath, cliEntryPath: '/opt/cli.js', dataDir: '/data', profile: testProfile }), /control character/)
  }
})

test('resolveStableNodePath prefers non-ephemeral matching symlink and skips shims/ephemeral dirs', async (t) => {
  if (!isPosix) return
  const dir = useTempDir(t, 'helmx-stable-node-')
  const [cellarV24, cellarV23, ephemeralBin, shimsBin, otherBin, fileDirBin, stableBin, aliasTarget] = [
    join(dir, 'cellar', '24.0.0', 'bin'), join(dir, 'cellar', '23.0.0', 'bin'),
    join(dir, 'ephemeral', 'fnm_multishells', '123_456', 'bin'), join(dir, 'shims'),
    join(dir, 'other-bin'), join(dir, 'dir-entry'), join(dir, 'homebrew', 'bin'), join(dir, 'fnm', 'aliases', 'default'),
  ]
  await Promise.all([cellarV24, cellarV23, ephemeralBin, shimsBin, otherBin, join(fileDirBin, 'node'), stableBin, join(dir, 'fnm', 'aliases')].map((d) => fsp.mkdir(d, { recursive: true })))
  const [execPath, oldExecPath] = [join(cellarV24, 'node'), join(cellarV23, 'node')]
  for (const f of [execPath, oldExecPath, join(shimsBin, 'node')]) { await fsp.writeFile(f, '#!/bin/sh\nexit 0\n', 'utf8'); await fsp.chmod(f, 0o755) }
  await Promise.all([
    fsp.symlink(execPath, join(ephemeralBin, 'node')), fsp.symlink(oldExecPath, join(otherBin, 'node')),
    fsp.symlink(execPath, join(stableBin, 'node')), fsp.symlink(join(dir, 'cellar', '24.0.0'), aliasTarget),
  ])
  const ephemeralRoots = [join(dir, 'ephemeral')]
  const envPath = ['', 'relative/bin', ephemeralBin, shimsBin, otherBin, fileDirBin, stableBin].join(':')
  assert.equal(resolveStableNodePath(execPath, envPath, { platform: 'linux', ephemeralRoots }), join(stableBin, 'node'))
  assert.equal(resolveStableNodePath(execPath, `${ephemeralBin}:${join(aliasTarget, 'bin')}`, { platform: 'darwin', ephemeralRoots }), join(aliasTarget, 'bin', 'node'))
  assert.equal(resolveStableNodePath(execPath, `${shimsBin}:${otherBin}`, { platform: 'linux', ephemeralRoots }), execPath)
  assert.equal(resolveStableNodePath(execPath, envPath, { platform: 'win32' }), execPath)
  assert.equal(resolveStableNodePath(execPath, undefined, { platform: 'linux' }), execPath)
})

test('installOsService, getOsServiceStatus, and uninstallOsService round-trip PATH, reload/restart, and ignore dirty env on read/uninstall', async (t) => {
  const root = useTempDir(t, 'helmx-os-service-rt-')
  const [dataDir, home, cliEntry, lingerDir] = [join(root, 'data'), join(root, 'home'), join(root, 'cli.js'), join(root, 'linger-enabled')]
  await fsp.mkdir(lingerDir, { recursive: true })
  await fsp.writeFile(join(lingerDir, 'alice'), '', 'utf8')
  const inst = (opts: Parameters<typeof installOsService>[3]) => installOsService(cliEntry, dataDir, testProfile, { serviceHome: home, ...opts })
  const stat = (opts: Parameters<typeof getOsServiceStatus>[3]) => getOsServiceStatus(cliEntry, dataDir, testProfile, { serviceHome: home, ...opts })

  const linuxCalls: string[][] = []
  const linuxExec: ServiceExec = { run: async (cmd, args) => { linuxCalls.push([cmd, ...args]); return { code: 0, stdout: args.includes('is-active') ? 'active\n' : '', stderr: '' } } }
  const complexLinuxPath = '/opt/my tools/bin:/usr/bin:/opt/%h/$HOME:"quoted"\\slash\\%pct'
  const linuxInstall = await inst({ platform: 'linux', nodePath: '/usr/bin/node', env: { PATH: complexLinuxPath }, execCommand: linuxExec, lingerDir, lingerUsername: 'alice' })
  assert.deepEqual([linuxInstall.ok, linuxInstall.nodePath, linuxInstall.envPath], [true, '/usr/bin/node', complexLinuxPath])
  assert.deepEqual(linuxCalls, [
    ['systemctl', '--user', 'is-active', 'helmx-test.service'], ['systemctl', '--user', 'stop', 'helmx-test.service'],
    ['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable', 'helmx-test.service'], ['systemctl', '--user', 'restart', 'helmx-test.service'],
  ])
  const linuxStatus = await stat({ platform: 'linux', execCommand: linuxExec, env: { PATH: '/dirty\nenv' } })
  assert.deepEqual([linuxStatus.installed, linuxStatus.running, linuxStatus.envPath], [true, 'running', complexLinuxPath])
  assert.equal((await uninstallOsService(cliEntry, dataDir, testProfile, { platform: 'linux', execCommand: linuxExec, serviceHome: home, env: { PATH: '/dirty\nenv' } })).installed, false)

  const legacyUnitDir = posix.join(home, '.config', 'systemd', 'user')
  await fsp.mkdir(legacyUnitDir, { recursive: true })
  await fsp.writeFile(join(legacyUnitDir, testProfile.linuxUnit), '[Service]\nExecStart=/usr/bin/node /opt/cli.js\n', 'utf8')
  const legacyStatus = await stat({ platform: 'linux', execCommand: linuxExec })
  assert.deepEqual([legacyStatus.installed, legacyStatus.envPath], [true, undefined])

  const plistPath = posix.join(home, 'Library', 'LaunchAgents', 'ai.helmx.test.plist')
  const [freshCalls, reloadCalls] = [[] as string[][], [] as string[][]]
  const complexDarwinPath = '/opt/homebrew/bin:/tmp/a&lt;b&gt;c&d\'e"f'
  const darwinFresh = await inst({
    platform: 'darwin', nodePath: '/opt/homebrew/bin/node', env: { PATH: complexDarwinPath },
    execCommand: { run: async (cmd, args) => { freshCalls.push([cmd, ...args]); return args[0] === 'list' ? { code: 113, stdout: '', stderr: 'Could not find service' } : { code: 0, stdout: '', stderr: '' } } },
  })
  assert.equal(darwinFresh.envPath, complexDarwinPath)
  assert.deepEqual(freshCalls, [['launchctl', 'list', 'ai.helmx.test'], ['launchctl', 'load', '-w', plistPath]])
  const darwinStatus = await stat({ platform: 'darwin', execCommand: okExec('{\n "PID" = 42;\n}') })
  assert.deepEqual([darwinStatus.installed, darwinStatus.running, darwinStatus.envPath], [true, 'running', complexDarwinPath])

  await inst({ platform: 'darwin', nodePath: '/opt/homebrew/bin/node', envPath: '/opt/homebrew/bin:/usr/bin', execCommand: { run: async (cmd, args) => { reloadCalls.push([cmd, ...args]); return { code: 0, stdout: '', stderr: '' } } } })
  assert.deepEqual(reloadCalls, [['launchctl', 'list', 'ai.helmx.test'], ['launchctl', 'unload', '-w', plistPath], ['launchctl', 'load', '-w', plistPath]])
  await assert.rejects(inst({ platform: 'darwin', nodePath: '/opt/homebrew/bin/node', envPath: '/opt/homebrew/bin:/usr/bin', execCommand: { run: async (_c, a) => (a[0] === 'unload' ? { code: 5, stdout: '', stderr: 'Unload failed: 5: Input/output error' } : { code: 0, stdout: '', stderr: '' }) } }), /service reload \(unload\) failed/)
  await assert.rejects(inst({ platform: 'linux', nodePath: '/usr/bin/node', env: { PATH: '/bad\nExecStart=/evil' }, execCommand: linuxExec }), /control character/)
})

test('installOsService lifecycle ordering, Linux linger/diagnostics, and Windows Run + UTF-16LE XML', async (t) => {
  const root = useTempDir(t, 'helmx-os-service-ext-')
  const [dataDir, home, cliEntry, lingerDir, rootLingerDir] = [join(root, 'data'), join(root, 'home'), join(root, 'cli.js'), join(root, 'linger'), join(root, 'linger-root')]
  await Promise.all([fsp.mkdir(lingerDir, { recursive: true }), fsp.mkdir(rootLingerDir, { recursive: true })])
  const inst = (opts: Parameters<typeof installOsService>[3], cli = cliEntry, dd = dataDir) => installOsService(cli, dd, testProfile, { serviceHome: home, ...opts })
  const stat = (opts: Parameters<typeof getOsServiceStatus>[3]) => getOsServiceStatus(cliEntry, dataDir, testProfile, { serviceHome: home, ...opts })

  const freshTrace: string[] = []
  const freshInstall = await inst({
    platform: 'linux', nodePath: '/usr/bin/node', env: { PATH: '/usr/bin' }, lingerDir, lingerUsername: 'alice',
    execCommand: { run: async (cmd, args) => { freshTrace.push(`exec:${cmd} ${args.join(' ')}`); return args.includes('is-active') ? { code: 3, stdout: 'inactive\n', stderr: '' } : cmd === 'loginctl' ? { code: 1, stdout: '', stderr: 'Interactive authentication required.' } : { code: 0, stdout: '', stderr: '' } } },
    beforeStart: async () => { assert.equal(await pathExists(posix.join(home, '.config', 'systemd', 'user', testProfile.linuxUnit)), false); freshTrace.push('beforeStart') },
  })
  assert.deepEqual([freshInstall.started, freshInstall.lingerEnabled, freshInstall.lingerAutoEnabled], [true, false, undefined])
  assert.ok(/auto-enable failed:.*Interactive authentication required/.test(freshInstall.lingerWarning ?? '') && /sudo loginctl enable-linger alice/.test(freshInstall.lingerWarning ?? ''))
  assert.deepEqual(freshTrace, ['exec:systemctl --user is-active helmx-test.service', 'beforeStart', 'exec:loginctl --no-ask-password enable-linger alice', 'exec:systemctl --user daemon-reload', 'exec:systemctl --user enable helmx-test.service', 'exec:systemctl --user restart helmx-test.service'])

  const statusDisabled = await stat({ platform: 'linux', execCommand: okExec('active\n'), lingerDir, lingerUsername: 'alice' })
  assert.ok(statusDisabled.lingerEnabled === false && /enable-linger alice/.test(statusDisabled.lingerWarning ?? ''))
  await fsp.writeFile(join(lingerDir, 'alice'), '', 'utf8')
  const statusEnabled = await stat({ platform: 'linux', execCommand: okExec('active\n'), lingerDir, lingerUsername: 'alice' })
  assert.deepEqual([statusEnabled.lingerEnabled, statusEnabled.lingerWarning], [true, undefined])

  const [abortHome, abortTrace] = [join(root, 'abort-home'), [] as string[]]
  await assert.rejects(inst({
    platform: 'linux', nodePath: '/usr/bin/node', env: { PATH: '/usr/bin' }, serviceHome: abortHome,
    execCommand: { run: async (_c, args) => { abortTrace.push(args.join(' ')); return { code: 0, stdout: args.includes('is-active') ? 'active\n' : '', stderr: '' } } },
    beforeStart: async () => { abortTrace.push('beforeStart-throws'); throw new Error('control channel unreachable') },
  }), /control channel unreachable/)
  assert.deepEqual(abortTrace, ['--user is-active helmx-test.service', '--user stop helmx-test.service', 'beforeStart-throws'])
  assert.equal(await pathExists(posix.join(abortHome, '.config', 'systemd', 'user', testProfile.linuxUnit)), false)

  for (const preState of ['activating', 'reloading']) {
    const trace: string[] = []
    const res = await inst({
      platform: 'linux', nodePath: '/usr/bin/node', env: { PATH: '/usr/bin' }, lingerDir: rootLingerDir, lingerUsername: 'root',
      execCommand: { run: async (cmd, args) => { trace.push(`${cmd} ${args.join(' ')}`); return args.includes('is-active') ? { code: 3, stdout: `${preState}\n`, stderr: '' } : { code: 0, stdout: '', stderr: '' } } },
      afterStart: async ({ started }) => { trace.push(`afterStart:${started}`) },
    })
    assert.deepEqual([res.lingerEnabled, res.lingerAutoEnabled, res.lingerWarning], [true, true, undefined])
    assert.deepEqual(trace, ['systemctl --user is-active helmx-test.service', 'systemctl --user stop helmx-test.service', 'loginctl --no-ask-password enable-linger root', 'systemctl --user daemon-reload', 'systemctl --user enable helmx-test.service', 'systemctl --user restart helmx-test.service', 'afterStart:true'])
  }

  const transitional = await stat({ platform: 'linux', lingerDir: rootLingerDir, lingerUsername: 'root', execCommand: { run: async () => ({ code: 3, stdout: 'activating\n', stderr: '' }) } })
  assert.ok(transitional.running === 'unknown' && /transitional state "activating"/.test(transitional.detail ?? '') && !(transitional.detail ?? '').includes('status query command failed'))

  const unitState = await readLinuxUnitState(okExec('ActiveState=activating\nSubState=auto-restart\nResult=exit-code\nExecMainStatus=1\n'), testProfile.linuxUnit)
  assert.deepEqual(unitState, { activeState: 'activating', subState: 'auto-restart', result: 'exit-code', execMainStatus: 1 })
  assert.deepEqual([isLinuxUnitCrashed(unitState!), isLinuxUnitCrashed({ activeState: 'active', subState: 'running', result: 'success', execMainStatus: 0 }), isLinuxUnitCrashed({ activeState: 'failed', subState: 'failed', result: 'exit-code', execMainStatus: 1 })], [true, false, true])
  assert.equal(await readLinuxServiceLogs({ run: async (c) => { if (c === 'journalctl') return { code: 0, stdout: 'line1\nerror [already_running]\n', stderr: '' }; throw new Error('fallback must not run') } }, testProfile.linuxUnit), 'line1\nerror [already_running]')
  assert.match(await readLinuxServiceLogs({ run: async (c) => (c === 'journalctl' ? { code: 0, stdout: '-- No entries --\n', stderr: '' } : { code: 3, stdout: '● helmx-test.service\n  Active: activating (auto-restart)\n', stderr: '' }) }, testProfile.linuxUnit), /Active: activating \(auto-restart\)/)

  const darwinTrace: string[] = []
  await inst({ platform: 'darwin', nodePath: '/opt/homebrew/bin/node', env: { PATH: '/opt/homebrew/bin:/usr/bin' }, execCommand: { run: async (_c, args) => { darwinTrace.push(args.join(' ')); return { code: 0, stdout: '', stderr: '' } } }, beforeStart: async () => { darwinTrace.push('beforeStart') } })
  const plistPath = posix.join(home, 'Library', 'LaunchAgents', 'ai.helmx.test.plist')
  assert.deepEqual(darwinTrace, ['list ai.helmx.test', `unload -w ${plistPath}`, 'beforeStart', `load -w ${plistPath}`])
  assert.equal(await checkLinuxLinger({ platform: 'darwin', lingerDir: rootLingerDir, username: 'alice' }), undefined)
  const rootCheck = await checkLinuxLinger({ platform: 'linux', lingerDir: rootLingerDir, username: 'root' })
  assert.ok(rootCheck?.enabled === false && (rootCheck.warning ?? '').endsWith('run: loginctl enable-linger root') && !(rootCheck.warning ?? '').includes('sudo loginctl'))

  const [winDataDir, winHome, winCliEntry, winTrace] = [join(root, 'win-data'), join(root, 'win-home'), join(root, 'cli-中文.js'), [] as string[]]
  const winOk = await inst({
    platform: 'win32', nodePath: WIN_NODE, serviceHome: winHome,
    execCommand: { run: async (cmd, args) => { winTrace.push(`${cmd} ${args.join(' ')}`); return { code: 0, stdout: args.includes('/Query') ? '"HelmxTest","Running"' : '', stderr: '' } } },
    beforeStart: async () => { winTrace.push('beforeStart') },
  }, winCliEntry, winDataDir)
  assert.deepEqual([winOk.ok, winOk.started, winOk.startWarning], [true, true, undefined])
  for (const writtenPath of [winOk.configPath, winOk.targetPath!]) {
    const raw = await fsp.readFile(isPosix ? writtenPath.replaceAll('\\', '/') : writtenPath)
    assert.ok(raw[0] === 0xff && raw[1] === 0xfe && raw.subarray(2).toString('utf16le') === winOk.content && winOk.content.includes('cli-中文.js'))
  }
  const winTarget = renderTestSpec({ platform: 'win32', nodePath: WIN_NODE, cliEntryPath: winCliEntry, dataDir: winDataDir, serviceHome: winHome }).targetPath
  assert.deepEqual(winTrace, ['schtasks /Query /TN HelmxTest /FO CSV /NH', 'schtasks /End /TN HelmxTest', 'beforeStart', `schtasks /Create /F /TN HelmxTest /XML ${winTarget}`, 'schtasks /Run /TN HelmxTest'])

  let winAfterStartCalls = 0
  const winRunFail = await inst({ platform: 'win32', nodePath: WIN_NODE, serviceHome: winHome, execCommand: winRunFailExec, afterStart: async () => { winAfterStartCalls += 1 } }, cliEntry, winDataDir)
  assert.deepEqual([winRunFail.ok, winRunFail.installed, winRunFail.started, winAfterStartCalls], [true, true, false, 0])
  assert.ok(/service registered for logon, but immediate start failed/.test(winRunFail.startWarning ?? '') && /schtasks \/Run \/TN HelmxTest/.test(winRunFail.startWarning ?? ''))
})

test('encodeServiceFileContent emits UTF-16 LE BOM only on win32 and decodeServiceOutput decodes Windows code pages cleanly', () => {
  assert.deepEqual([encodeServiceFileContent('linux', 'hello'), encodeServiceFileContent('darwin', 'hello')], ['hello', 'hello'])
  const xml = '<?xml version="1.0" encoding="UTF-16"?>\r\n<Task>中文</Task>\r\n'
  const winBytes = encodeServiceFileContent('win32', xml)
  assert.ok(winBytes instanceof Uint8Array && winBytes[0] === 0xff && winBytes[1] === 0xfe && Buffer.from(winBytes.subarray(2)).toString('utf16le') === xml)

  const gbkErr = Uint8Array.from([180, 237, 206, 243, 58, 32, 200, 206, 206, 241, 32, 88, 77, 76, 32, 184, 241, 202, 189, 180, 237, 206, 243, 161, 163, 13, 10, 40, 49, 44, 52, 48, 41, 58, 58, 58, 32, 178, 187, 214, 167, 179, 214, 180, 211, 181, 177, 199, 176, 177, 224, 194, 235, 199, 208, 187, 187, 181, 189, 214, 184, 182, 168, 181, 196, 177, 224, 194, 235, 161, 163])
  const gbkRunning = Uint8Array.from([34, 72, 101, 108, 109, 120, 78, 111, 100, 101, 34, 44, 34, 213, 253, 212, 218, 212, 203, 208, 208, 34, 13, 10])
  const gbkReady = Uint8Array.from([34, 72, 101, 108, 109, 120, 78, 111, 100, 101, 34, 44, 34, 190, 205, 208, 247, 34, 13, 10])
  const big5Running = Uint8Array.from([34, 72, 101, 108, 109, 120, 78, 111, 100, 101, 34, 44, 34, 165, 191, 166, 98, 176, 245, 166, 230, 34, 13, 10])
  const sjisReady = Uint8Array.from([34, 72, 101, 108, 109, 120, 78, 111, 100, 101, 34, 44, 34, 143, 128, 148, 245, 138, 174, 151, 185, 34, 13, 10])
  const cp1252Err = Uint8Array.from([70, 69, 72, 76, 69, 82, 58, 32, 65, 117, 102, 103, 97, 98, 101, 32, 101, 120, 105, 115, 116, 105, 101, 114, 116, 32, 110, 105, 99, 104, 116, 32, 40, 102, 252, 114, 32, 66, 101, 110, 117, 116, 122, 101, 114, 41, 46])
  const utf8Bytes = new TextEncoder().encode('"HelmxNode","正在运行"\r\n')
  const truncatedUtf8 = new TextEncoder().encode('中文OK').subarray(1)

  for (const [bytes, opts, expected] of [
    [gbkErr, { platform: 'win32', locale: 'zh-CN' }, '错误: 任务 XML 格式错误。\r\n(1,40)::: 不支持从当前编码切换到指定的编码。'],
    [gbkErr, { platform: 'win32', locale: 'en-US', codePage: 936 }, '错误: 任务 XML 格式错误。\r\n(1,40)::: 不支持从当前编码切换到指定的编码。'],
    [gbkRunning, { platform: 'win32', locale: 'zh-CN' }, '"HelmxNode","正在运行"\r\n'],
    [gbkReady, { platform: 'win32', locale: 'zh-CN' }, '"HelmxNode","就绪"\r\n'],
    [big5Running, { platform: 'win32', locale: 'zh-TW' }, '"HelmxNode","正在執行"\r\n'],
    [sjisReady, { platform: 'win32', locale: 'ja-JP' }, '"HelmxNode","準備完了"\r\n'],
    [cp1252Err, { platform: 'win32', locale: 'de-DE' }, 'FEHLER: Aufgabe existiert nicht (für Benutzer).'],
    [utf8Bytes, { platform: 'win32', locale: 'zh-CN' }, '"HelmxNode","正在运行"\r\n'],
    [truncatedUtf8, { platform: 'win32', locale: 'zh-CN', truncated: true }, '文OK'],
    [utf8Bytes, { platform: 'linux' }, '"HelmxNode","正在运行"\r\n'],
    [new Uint8Array(), { platform: 'win32' }, ''],
  ] as Array<[Uint8Array, Parameters<typeof decodeServiceOutput>[1], string]>) {
    assert.equal(decodeServiceOutput(bytes, opts), expected)
  }
})
