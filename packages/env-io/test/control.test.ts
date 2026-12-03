import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fsp from 'node:fs/promises'
import { test } from 'node:test'
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path'
import { useTempDir } from '@helmx/test-kit/node'
import {
  checkLinuxLinger,
  controlEndpoint,
  controlRequest,
  createControlServer,
  CONTROL_TIMEOUT_MS,
  getOsServiceStatus,
  installOsService,
  isLinuxUnitCrashed,
  readLinuxServiceLogs,
  readLinuxUnitState,
  removeStaleControlEndpoint,
  renderServiceSpec,
  resolveStableNodePath,
  uninstallOsService,
  type OsServiceProfile,
  type ServiceExec,
} from '../src/index.js'

test('controlEndpoint namespaces products, normalizes dataDir, and fails fast past sun_path limit', { timeout: 60_000 }, () => {
  const hub = controlEndpoint('/data', 'abc', 'helmx-hub')
  const node = controlEndpoint('/data', 'abc', 'helmx-node')
  if (process.platform === 'win32') {
    assert.match(hub, /^\\\\\.\\pipe\\helmx-hub-[0-9a-f]{16}$/)
    assert.match(node, /^\\\\\.\\pipe\\helmx-node-[0-9a-f]{16}$/)
    assert.match(controlEndpoint('C:\\data', 'abc', 'helmx-hub'), /^\\\\\.\\pipe\\helmx-hub-[0-9a-f]{16}$/)
  } else {
    assert.equal(dirname(hub), resolve('/data'))
    assert.equal(dirname(node), resolve('/data'))
    assert.match(basename(hub), /^ctl-[0-9a-f]{12}\.sock$/)
    assert.match(basename(node), /^ctl-[0-9a-f]{12}\.sock$/)
    const relDataDir = relative(process.cwd(), '/data/rel-data')
    assert.equal(isAbsolute(relDataDir), false, 'test input must remain relative')
    const rel = controlEndpoint(relDataDir, 'abc', 'helmx-hub')
    assert.equal(rel, controlEndpoint(resolve(relDataDir), 'abc', 'helmx-hub'), 'relative dataDir resolves deterministically')

    const maxBytes = process.platform === 'darwin' ? 103 : 107
    // Endpoint is `<dir>/ctl-<12hex>.sock` (`22` ASCII bytes appended to `<dir>`).
    const maxDir = `/${'a'.repeat(maxBytes - 23)}`
    const atLimit = controlEndpoint(maxDir, 'abc', 'helmx-node')
    assert.equal(Buffer.byteLength(atLimit, 'utf8'), maxBytes)
    const overAscii = `/${'a'.repeat(maxBytes - 22)}`
    assert.throws(
      () => controlEndpoint(overAscii, 'abc', 'helmx-node'),
      /exceeding the (103|107)-byte Unix domain socket limit/,
    )
    const overCjk = join('/tmp', '中'.repeat(40))
    assert.throws(
      () => controlEndpoint(overCjk, 'abc', 'helmx-node'),
      /exceeding the (103|107)-byte Unix domain socket limit/,
    )
  }
  assert.notEqual(hub, node)
  assert.equal(hub, controlEndpoint('/data/', 'abc', 'helmx-hub'), 'endpoint derivation normalizes trailing slashes')
  assert.notEqual(hub, controlEndpoint('/other', 'abc', 'helmx-hub'))
})

test('control roundtrip: status answers with product-owned state, mismatched instanceId is rejected', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'hctl-')
  const dataDir = join(dir, 'data')
  const instanceId = 'a'.repeat(32)
  const endpoint = controlEndpoint(dataDir, instanceId, 'helmx-test')
  const server = createControlServer({
    endpoint,
    instanceId,
    onStatus: () => ({ pid: process.pid, state: 'serving', version: '1.2.3' }),
    onStop: async () => {},
  })
  await server.listening
  t.after(() => server.close(), { timeout: 60_000 })

  const status = await controlRequest(endpoint, { type: 'status', instanceId }, CONTROL_TIMEOUT_MS, {
    pid: process.pid,
    instanceId,
  })
  assert.ok(status !== null && status.ok === true)
  assert.equal(status.state, 'serving')
  assert.equal(status.version, '1.2.3')
  assert.equal(status.pid, process.pid)

  const wrongInstance = await controlRequest(endpoint, { type: 'status', instanceId: 'b'.repeat(32) })
  assert.ok(wrongInstance !== null && wrongInstance.ok === false)
  assert.equal(wrongInstance.error, 'instance_mismatch')

  const wrongPid = await controlRequest(endpoint, { type: 'status', instanceId }, CONTROL_TIMEOUT_MS, { pid: 999999 })
  assert.equal(wrongPid, null, 'identity mismatch must surface as null (unverifiable), never a guessed success')

  const unknown = await controlRequest(endpoint, { type: 'upgrade' as const, instanceId })
  assert.ok(unknown !== null && unknown.ok === false)
  assert.equal(unknown.error, 'upgrade_not_supported')
})

test('control stop runs the handler, replies, and closes the server', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'hctl-stop-')
  const dataDir = join(dir, 'data')
  const instanceId = 'c'.repeat(32)
  const endpoint = controlEndpoint(dataDir, instanceId, 'helmx-test')
  let stopped = 0
  const server = createControlServer({
    endpoint,
    instanceId,
    onStatus: () => ({ pid: process.pid, state: 'serving' }),
    onStop: async () => {
      stopped += 1
    },
  })
  await server.listening
  t.after(() => server.close(), { timeout: 60_000 })

  const reply = await controlRequest(endpoint, { type: 'stop', instanceId }, 15_000, { pid: process.pid, instanceId })
  assert.ok(reply !== null && reply.ok === true)
  assert.equal(reply.state, 'stopping')
  assert.equal(stopped, 1)
  const after = await controlRequest(endpoint, { type: 'status', instanceId }, 500)
  assert.equal(after, null, 'server is closed after stop')
})

test('control stop aligns response pid with onStatus().pid rather than process.pid', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'hctl-pid-')
  const instanceId = '9'.repeat(32)
  const endpoint = controlEndpoint(join(dir, 'data'), instanceId, 'helmx-test')
  const reportedPid = process.pid + 12_345
  const server = createControlServer({
    endpoint,
    instanceId,
    onStatus: () => ({ pid: reportedPid, state: 'serving' }),
    onStop: async () => {},
  })
  await server.listening
  t.after(() => server.close(), { timeout: 60_000 })

  const reply = await controlRequest(endpoint, { type: 'stop', instanceId }, 15_000, {
    pid: reportedPid,
    instanceId,
  })
  assert.ok(reply !== null && reply.ok === true)
  assert.equal(reply.pid, reportedPid)
})

test('control stop settles even when the client vanishes before the reply is written', { timeout: 60_000 }, async (t) => {
  // Named pipe on Windows / UDS elsewhere (controlEndpoint): the server writes its stop reply to a peer
  // that already destroyed itself. No error may escape the server and `close()` must still settle.
  const net = await import('node:net')
  const dir = useTempDir(t, 'hctl-vanish-')
  const instanceId = 'f'.repeat(32)
  const endpoint = controlEndpoint(join(dir, 'vanish'), instanceId, 'helmx-vanish')
  let signalStopStarted: () => void = () => undefined
  const stopStarted = new Promise<void>((resolve) => { signalStopStarted = resolve })
  let releaseStop: () => void = () => undefined
  const stopGate = new Promise<void>((resolve) => { releaseStop = resolve })
  let stopped = 0
  const server = createControlServer({
    endpoint,
    instanceId,
    onStatus: () => ({ pid: process.pid, state: 'serving' }),
    onStop: async () => {
      stopped += 1
      signalStopStarted()
      // Hold the reply until the test has destroyed the client.
      await stopGate
    },
  })
  await server.listening

  const client = net.connect(endpoint)
  const clientClosed = new Promise<void>((resolve) => client.once('close', () => resolve()))
  client.on('error', () => undefined)
  await new Promise<void>((resolve, reject) => {
    client.once('connect', resolve)
    client.once('error', reject)
  })
  client.write(`${JSON.stringify({ type: 'stop', instanceId })}\n`)
  await stopStarted
  client.destroy()
  await clientClosed
  releaseStop()

  const startMs = Date.now()
  await server.close()
  const elapsedMs = Date.now() - startMs
  assert.equal(stopped, 1)
  assert.ok(elapsedMs < 10_000, `stop reply to a vanished peer must settle promptly, took ${elapsedMs}ms`)
  assert.equal(await controlRequest(endpoint, { type: 'status', instanceId }, 500), null, 'server is closed after stop')
})

test('controlRequest settles immediately on server disconnect and preserves split multi-byte UTF-8 payloads', { timeout: 60_000 }, async (t) => {
  const net = await import('node:net')
  const dir = useTempDir(t, 'hctl-utf8-')
  const disconnectEndpoint = controlEndpoint(join(dir, 'drop'), 'd'.repeat(32), 'helmx-drop')
  if (process.platform !== 'win32') await fsp.mkdir(dirname(disconnectEndpoint), { recursive: true })
  const dropServer = net.createServer((socket) => {
    socket.destroy()
  })
  await new Promise<void>((resolve, reject) => {
    dropServer.once('error', reject)
    dropServer.listen(disconnectEndpoint, () => resolve())
  })
  t.after(async () => {
    await new Promise<void>((resolve) => dropServer.close(() => resolve()))
  }, { timeout: 60_000 })

  const startMs = Date.now()
  const dropped = await controlRequest(disconnectEndpoint, { type: 'status', instanceId: 'd'.repeat(32) }, 30_000)
  const elapsedMs = Date.now() - startMs
  assert.equal(dropped, null, 'abrupt server disconnect must settle as null')
  assert.ok(elapsedMs < 3_000, `expected immediate disconnect settlement, took ${elapsedMs}ms`)

  const utf8Instance = 'e'.repeat(32)
  const utf8Endpoint = controlEndpoint(join(dir, 'utf8'), utf8Instance, 'helmx-utf8')
  const richText = '状态正常-🚀-日本語-한국어'
  let receivedInput: unknown
  const server = createControlServer({
    endpoint: utf8Endpoint,
    instanceId: utf8Instance,
    onStatus: () => ({ pid: process.pid, state: richText }),
    onStop: async () => {},
    onUpgrade: async (input) => {
      receivedInput = input
      return { echoed: richText }
    },
  })
  await server.listening
  t.after(() => server.close(), { timeout: 60_000 })

  // Split multi-byte UTF-8 frame mid-codepoint on client -> server write and verify server StringDecoder
  const rawPayload = Buffer.from(
    `${JSON.stringify({ type: 'upgrade', instanceId: utf8Instance, input: { note: richText } })}\n`,
    'utf8',
  )
  const serverReply = await new Promise<string>((resolve, reject) => {
    const client = net.connect(utf8Endpoint)
    client.setEncoding('utf8')
    let acc = ''
    client.on('connect', () => {
      // Split across every 2 bytes so 3-byte and 4-byte UTF-8 codepoints straddle chunk boundaries
      let pos = 0
      const step = () => {
        if (pos >= rawPayload.length) return
        const end = Math.min(pos + 2, rawPayload.length)
        client.write(rawPayload.subarray(pos, end))
        pos = end
        if (pos < rawPayload.length) setTimeout(step, 2)
      }
      step()
    })
    client.on('data', (chunk: string) => {
      acc += chunk
      if (acc.includes('\n')) {
        client.destroy()
        resolve(acc.trim())
      }
    })
    client.on('error', reject)
  })
  assert.deepEqual(receivedInput, { note: richText })
  const parsedServerReply = JSON.parse(serverReply) as { ok: boolean; state: string; result: { echoed: string } }
  assert.equal(parsedServerReply.ok, true)
  assert.equal(parsedServerReply.state, richText)
  assert.equal(parsedServerReply.result.echoed, richText)

  // Split multi-byte UTF-8 response mid-codepoint on server -> client write and verify controlRequest StringDecoder
  const splitSrvEndpoint = controlEndpoint(join(dir, 'split-srv'), utf8Instance, 'helmx-split')
  if (process.platform !== 'win32') await fsp.mkdir(dirname(splitSrvEndpoint), { recursive: true })
  const splitReplyBytes = Buffer.from(
    `${JSON.stringify({ ok: true, pid: process.pid, instanceId: utf8Instance, state: richText })}\n`,
    'utf8',
  )
  const splitServer = net.createServer((socket) => {
    socket.once('data', () => {
      let pos = 0
      const step = () => {
        const end = Math.min(pos + 2, splitReplyBytes.length)
        socket.write(splitReplyBytes.subarray(pos, end))
        pos = end
        if (pos < splitReplyBytes.length) setTimeout(step, 2)
        else socket.end()
      }
      step()
    })
  })
  await new Promise<void>((resolve, reject) => {
    splitServer.once('error', reject)
    splitServer.listen(splitSrvEndpoint, () => resolve())
  })
  t.after(async () => {
    await new Promise<void>((resolve) => splitServer.close(() => resolve()))
  }, { timeout: 60_000 })

  const clientRes = await controlRequest(splitSrvEndpoint, { type: 'status', instanceId: utf8Instance }, 5_000, {
    pid: process.pid,
    instanceId: utf8Instance,
  })
  assert.ok(clientRes !== null && clientRes.ok === true)
  assert.equal(clientRes.state, richText)
})

test('createControlServer creates parent dirs, sets 0600 on Unix, and never deletes foreign files on EADDRINUSE', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'hctl-perms-')
  const dataDir = join(dir, 'nested', 'data')
  const instanceId = '7'.repeat(32)
  const endpoint = controlEndpoint(dataDir, instanceId, 'helmx-node')

  const server = createControlServer({
    endpoint,
    instanceId,
    onStatus: () => ({ pid: process.pid, state: 'serving' }),
    onStop: async () => {},
  })
  await server.listening
  t.after(() => server.close(), { timeout: 60_000 })

  if (process.platform !== 'win32') {
    const stat = await fsp.stat(endpoint)
    assert.equal(stat.mode & 0o777, 0o600, 'Unix control socket must have 0600 permissions')
  }

  // Attempting to listen on the same endpoint fails with EADDRINUSE and close() must NOT unlink the live socket.
  const duplicate = createControlServer({
    endpoint,
    instanceId,
    onStatus: () => ({ pid: process.pid, state: 'duplicate' }),
    onStop: async () => {},
  })
  await assert.rejects(duplicate.listening, /EADDRINUSE|already in use|listen/)
  await duplicate.close()

  const status = await controlRequest(endpoint, { type: 'status', instanceId }, CONTROL_TIMEOUT_MS, {
    pid: process.pid,
    instanceId,
  })
  assert.ok(status !== null && status.ok === true, 'original server and socket remain intact after duplicate EADDRINUSE close')
  assert.equal(status.state, 'serving')

  if (process.platform !== 'win32') {
    const regFile = join(dir, 'not-a-socket.sock')
    await fsp.writeFile(regFile, 'keep-me', 'utf8')
    const blocked = createControlServer({
      endpoint: regFile,
      instanceId,
      onStatus: () => ({ pid: process.pid, state: 'blocked' }),
      onStop: async () => {},
    })
    await assert.rejects(blocked.listening)
    await blocked.close()
    assert.equal(await fsp.readFile(regFile, 'utf8'), 'keep-me', 'failed listen must not delete pre-existing regular file')
  }
})

test('removeStaleControlEndpoint unlinks only real Unix sockets and ignores non-sockets/symlinks/missing paths', { timeout: 60_000 }, async (t) => {
  if (process.platform === 'win32') {
    await removeStaleControlEndpoint('\\\\.\\pipe\\helmx-nonexistent')
    return
  }
  const dir = useTempDir(t, 'hctl-stale-')
  await removeStaleControlEndpoint(join(dir, 'does-not-exist.sock'))
  await removeStaleControlEndpoint('')

  const regularFile = join(dir, 'node.json')
  await fsp.writeFile(regularFile, '{"ok":true}', 'utf8')
  await removeStaleControlEndpoint(regularFile)
  assert.equal(await fsp.readFile(regularFile, 'utf8'), '{"ok":true}', 'must never delete regular files')

  const subDir = join(dir, 'subdir')
  await fsp.mkdir(subDir)
  await removeStaleControlEndpoint(subDir)
  assert.equal((await fsp.lstat(subDir)).isDirectory(), true, 'must never delete directories')

  // Create a genuine leftover dead Unix socket by SIGKILLing a child bound to it.
  const deadSock = controlEndpoint(dir, '1'.repeat(32), 'helmx-node')
  const child = spawn(
    process.execPath,
    [
      '-e',
      'const net = require("node:net"); const s = net.createServer(); s.listen(process.argv[1], () => { console.log("READY"); });',
      deadSock,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  t.after(() => {
    try { child.kill('SIGKILL') } catch {}
  }, { timeout: 60_000 })
  await new Promise<void>((resolve, reject) => {
    let out = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8')
      if (out.includes('READY')) resolve()
    })
    child.once('error', reject)
    child.once('exit', (code) => {
      if (!out.includes('READY')) reject(new Error(`child exited before ready (code=${code})`))
    })
  })
  child.kill('SIGKILL')
  await new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve()
    else child.once('exit', () => resolve())
  })
  assert.equal((await fsp.lstat(deadSock)).isSocket(), true, 'SIGKILL leaves dead socket on disk')

  const sockSymlink = join(dir, 'link.sock')
  await fsp.symlink(deadSock, sockSymlink)
  await removeStaleControlEndpoint(sockSymlink)
  assert.equal((await fsp.lstat(sockSymlink)).isSymbolicLink(), true, 'must never unlink symlinks')
  assert.equal((await fsp.lstat(deadSock)).isSocket(), true, 'must never follow symlink to target socket')

  await removeStaleControlEndpoint(deadSock)
  await assert.rejects(fsp.lstat(deadSock), { code: 'ENOENT' }, 'dead socket itself is removed')
})

test('os-service renderer is profile-driven (hub and node units differ only through the profile)', { timeout: 60_000 }, () => {
  const hub = renderServiceSpec({
    platform: 'linux',
    nodePath: '/usr/bin/node',
    cliEntryPath: '/opt/cli.js',
    dataDir: '/data',
    profile: {
      darwinLabel: 'ai.helmx.hub',
      linuxUnit: 'helmx-hub.service',
      winTask: 'HelmxHub',
      description: 'Helmx Hub',
      cliArgs: ['start', '--data-dir', '/data'],
      logPath: '/data/hub.log',
    },
    serviceHome: '/tmp/home',
  })
  assert.equal(hub.targetPath, '/tmp/home/.config/systemd/user/helmx-hub.service')
  assert.ok(hub.content.includes('Description=Helmx Hub'))
  assert.ok(hub.content.includes('Restart=always'))
  assert.ok(hub.content.includes('/opt/cli.js start --data-dir /data'))
  assert.deepEqual(hub.installCmd, ['systemctl', '--user', 'enable', 'helmx-hub.service'])

  const darwin = renderServiceSpec({
    platform: 'darwin',
    nodePath: '/usr/local/bin/node',
    cliEntryPath: '/opt/cli.js',
    dataDir: '/data',
    profile: {
      darwinLabel: 'top.helmx.hub',
      linuxUnit: 'helmx-hub.service',
      winTask: 'HelmxHub',
      description: 'Helmx Hub',
      cliArgs: ['start'],
      logPath: '/data/hub.log',
    },
    serviceHome: '/tmp/home',
  })
  assert.equal(darwin.targetPath, '/tmp/home/Library/LaunchAgents/top.helmx.hub.plist')
  assert.ok(darwin.content.includes('<string>top.helmx.hub</string>'))
  assert.ok(darwin.content.includes('<string>/data/hub.log</string>'))
  assert.equal(darwin.envPath, undefined)
  assert.ok(!darwin.content.includes('EnvironmentVariables'))
})

const testProfile: OsServiceProfile = {
  darwinLabel: 'ai.helmx.test',
  linuxUnit: 'helmx-test.service',
  winTask: 'HelmxTest',
  description: 'Helmx Test Service',
  cliArgs: ['start', '--data-dir', '/data'],
  logPath: '/data/test.log',
}

test('renderServiceSpec snapshots envPath on darwin/linux and skips win32 or empty values', { timeout: 60_000 }, () => {
  const darwinPath = '/opt/my tools/bin:/usr/local/bin:/tmp/a&b<c>d\'e"f:%h:$HOME'
  const darwin = renderServiceSpec({
    platform: 'darwin',
    nodePath: '/opt/homebrew/bin/node',
    envPath: darwinPath,
    cliEntryPath: '/opt/cli.js',
    dataDir: '/data',
    profile: testProfile,
    serviceHome: '/tmp/home',
  })
  assert.equal(darwin.nodePath, '/opt/homebrew/bin/node')
  assert.equal(darwin.envPath, darwinPath)
  assert.ok(darwin.content.includes('<key>EnvironmentVariables</key>'))
  assert.ok(darwin.content.includes('<key>PATH</key>'))
  assert.ok(darwin.content.includes('&amp;b&lt;c&gt;d&apos;e&quot;f:%h:$HOME'))

  const linuxPath = '/opt/my tools/bin:/opt/pct %h:/opt/dollar $HOME:/opt/quote "x"\\y\\%z'
  const linux = renderServiceSpec({
    platform: 'linux',
    nodePath: '/usr/bin/node',
    envPath: linuxPath,
    cliEntryPath: '/opt/cli.js',
    dataDir: '/data',
    profile: testProfile,
    serviceHome: '/tmp/home',
  })
  assert.equal(linux.nodePath, '/usr/bin/node')
  assert.equal(linux.envPath, linuxPath)
  const envLine = linux.content.split('\n').find((l) => l.startsWith('Environment='))
  assert.equal(
    envLine,
    'Environment="PATH=/opt/my tools/bin:/opt/pct %%h:/opt/dollar $HOME:/opt/quote \\"x\\"\\\\y\\\\%%z"',
  )

  const win = renderServiceSpec({
    platform: 'win32',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    envPath: 'C:\\Windows\\System32',
    cliEntryPath: 'C:\\helmx\\cli.js',
    dataDir: 'C:\\data',
    profile: testProfile,
    serviceHome: 'C:\\Users\\test',
  })
  assert.equal(win.envPath, undefined)
  assert.ok(!win.content.includes('C:\\Windows\\System32'))

  const emptyEnv = renderServiceSpec({
    platform: 'linux',
    nodePath: '/usr/bin/node',
    envPath: '',
    cliEntryPath: '/opt/cli.js',
    dataDir: '/data',
    profile: testProfile,
    serviceHome: '/tmp/home',
  })
  assert.equal(emptyEnv.envPath, undefined)
  assert.ok(!emptyEnv.content.includes('Environment='))

  assert.throws(
    () => renderServiceSpec({ platform: 'linux', envPath: '/usr/bin\nExecStart=/evil', cliEntryPath: '/opt/cli.js', dataDir: '/data', profile: testProfile }),
    /control character/,
  )
  assert.throws(
    () => renderServiceSpec({ platform: 'darwin', envPath: '/usr/bin\x00/bad', cliEntryPath: '/opt/cli.js', dataDir: '/data', profile: testProfile }),
    /control character/,
  )
})

test('resolveStableNodePath prefers non-ephemeral matching symlink and skips shims/ephemeral dirs', { timeout: 60_000 }, async (t) => {
  if (process.platform === 'win32') return
  const dir = useTempDir(t, 'helmx-stable-node-')
  const cellarV24 = join(dir, 'cellar', '24.0.0', 'bin')
  const cellarV23 = join(dir, 'cellar', '23.0.0', 'bin')
  const ephemeralBin = join(dir, 'ephemeral', 'fnm_multishells', '123_456', 'bin')
  const shimsBin = join(dir, 'shims')
  const otherBin = join(dir, 'other-bin')
  const fileDirBin = join(dir, 'dir-entry')
  const stableBin = join(dir, 'homebrew', 'bin')
  const aliasTarget = join(dir, 'fnm', 'aliases', 'default')

  await Promise.all([
    fsp.mkdir(cellarV24, { recursive: true }),
    fsp.mkdir(cellarV23, { recursive: true }),
    fsp.mkdir(ephemeralBin, { recursive: true }),
    fsp.mkdir(shimsBin, { recursive: true }),
    fsp.mkdir(otherBin, { recursive: true }),
    fsp.mkdir(join(fileDirBin, 'node'), { recursive: true }),
    fsp.mkdir(stableBin, { recursive: true }),
    fsp.mkdir(join(dir, 'fnm', 'aliases'), { recursive: true }),
  ])

  const execPath = join(cellarV24, 'node')
  const oldExecPath = join(cellarV23, 'node')
  await fsp.writeFile(execPath, '#!/bin/sh\nexit 0\n', 'utf8')
  await fsp.writeFile(oldExecPath, '#!/bin/sh\nexit 0\n', 'utf8')
  await fsp.writeFile(join(shimsBin, 'node'), '#!/bin/sh\nexit 0\n', 'utf8')
  await Promise.all([
    fsp.chmod(execPath, 0o755),
    fsp.chmod(oldExecPath, 0o755),
    fsp.chmod(join(shimsBin, 'node'), 0o755),
  ])

  await fsp.symlink(execPath, join(ephemeralBin, 'node'))
  await fsp.symlink(oldExecPath, join(otherBin, 'node'))
  await fsp.symlink(execPath, join(stableBin, 'node'))
  await fsp.symlink(join(dir, 'cellar', '24.0.0'), aliasTarget)

  const envPath = ['', 'relative/bin', ephemeralBin, shimsBin, otherBin, fileDirBin, stableBin].join(':')
  const resolved = resolveStableNodePath(execPath, envPath, {
    platform: 'linux',
    ephemeralRoots: [join(dir, 'ephemeral')],
  })
  assert.equal(resolved, join(stableBin, 'node'))

  // Directory-level stable alias (e.g. fnm aliases/default -> version dir) is also honored.
  const aliasResolved = resolveStableNodePath(execPath, `${ephemeralBin}:${join(aliasTarget, 'bin')}`, {
    platform: 'darwin',
    ephemeralRoots: [join(dir, 'ephemeral')],
  })
  assert.equal(aliasResolved, join(aliasTarget, 'bin', 'node'))

  // Non-matching PATH or win32 falls back cleanly to execPath.
  assert.equal(
    resolveStableNodePath(execPath, `${shimsBin}:${otherBin}`, {
      platform: 'linux',
      ephemeralRoots: [join(dir, 'ephemeral')],
    }),
    execPath,
  )
  assert.equal(resolveStableNodePath(execPath, envPath, { platform: 'win32' }), execPath)
  assert.equal(resolveStableNodePath(execPath, undefined, { platform: 'linux' }), execPath)
})

test('installOsService, getOsServiceStatus, and uninstallOsService round-trip PATH, reload/restart, and ignore dirty env on read/uninstall', { timeout: 60_000 }, async (t) => {
  const root = useTempDir(t, 'helmx-os-service-rt-')
  const dataDir = join(root, 'data')
  const home = join(root, 'home')
  const cliEntry = join(root, 'cli.js')

  // 1. Linux: daemon-reload -> enable -> restart, plus PATH round-trip unescaping
  const linuxCalls: string[][] = []
  const linuxExec: ServiceExec = {
    run: async (cmd, args) => {
      linuxCalls.push([cmd, ...args])
      if (args.includes('is-active')) return { code: 0, stdout: 'active\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
  }
  const complexLinuxPath = '/opt/my tools/bin:/usr/bin:/opt/%h/$HOME:"quoted"\\slash\\%pct'
  const enabledLingerDir = join(root, 'linger-enabled')
  await fsp.mkdir(enabledLingerDir, { recursive: true })
  await fsp.writeFile(join(enabledLingerDir, 'alice'), '', 'utf8')
  const linuxInstall = await installOsService(cliEntry, dataDir, testProfile, {
    platform: 'linux',
    nodePath: '/usr/bin/node',
    env: { PATH: complexLinuxPath },
    execCommand: linuxExec,
    serviceHome: home,
    lingerDir: enabledLingerDir,
    lingerUsername: 'alice',
  })
  assert.equal(linuxInstall.ok, true)
  assert.equal(linuxInstall.nodePath, '/usr/bin/node')
  assert.equal(linuxInstall.envPath, complexLinuxPath)
  assert.deepEqual(linuxCalls, [
    ['systemctl', '--user', 'is-active', 'helmx-test.service'],
    ['systemctl', '--user', 'stop', 'helmx-test.service'],
    ['systemctl', '--user', 'daemon-reload'],
    ['systemctl', '--user', 'enable', 'helmx-test.service'],
    ['systemctl', '--user', 'restart', 'helmx-test.service'],
  ])

  const linuxStatus = await getOsServiceStatus(cliEntry, dataDir, testProfile, {
    platform: 'linux',
    execCommand: linuxExec,
    serviceHome: home,
    env: { PATH: '/dirty\nenv' },
  })
  assert.equal(linuxStatus.installed, true)
  assert.equal(linuxStatus.running, 'running')
  assert.equal(linuxStatus.envPath, complexLinuxPath)

  // Dirty PATH in caller env does not break uninstall
  const linuxUninstall = await uninstallOsService(cliEntry, dataDir, testProfile, {
    platform: 'linux',
    execCommand: linuxExec,
    serviceHome: home,
    env: { PATH: '/dirty\nenv' },
  })
  assert.equal(linuxUninstall.installed, false)

  // Legacy unit without Environment=PATH= yields envPath: undefined. linux/darwin target paths are rendered
  // with the TARGET platform's separators (`path.posix.join` in `renderServiceSpec`), so expectations and
  // fixtures mirror that instead of the host `join` (which would mix `\` and `/` on Windows).
  const legacyUnitDir = posix.join(home, '.config', 'systemd', 'user')
  await fsp.mkdir(legacyUnitDir, { recursive: true })
  await fsp.writeFile(join(legacyUnitDir, testProfile.linuxUnit), '[Service]\nExecStart=/usr/bin/node /opt/cli.js\n', 'utf8')
  const legacyStatus = await getOsServiceStatus(cliEntry, dataDir, testProfile, {
    platform: 'linux',
    execCommand: linuxExec,
    serviceHome: home,
  })
  assert.equal(legacyStatus.installed, true)
  assert.equal(legacyStatus.envPath, undefined)

  // 2. macOS: fresh install (list!=0 -> load only), re-install (list==0 -> unload -> load), unload error throws, single-pass XML unescape
  const darwinFreshCalls: string[][] = []
  const darwinFreshExec: ServiceExec = {
    run: async (cmd, args) => {
      darwinFreshCalls.push([cmd, ...args])
      if (args[0] === 'list') return { code: 113, stdout: '', stderr: 'Could not find service' }
      return { code: 0, stdout: '', stderr: '' }
    },
  }
  const complexDarwinPath = '/opt/homebrew/bin:/tmp/a&lt;b&gt;c&d\'e"f'
  const darwinFresh = await installOsService(cliEntry, dataDir, testProfile, {
    platform: 'darwin',
    nodePath: '/opt/homebrew/bin/node',
    env: { PATH: complexDarwinPath },
    execCommand: darwinFreshExec,
    serviceHome: home,
  })
  assert.equal(darwinFresh.envPath, complexDarwinPath)
  assert.deepEqual(darwinFreshCalls, [
    ['launchctl', 'list', 'ai.helmx.test'],
    ['launchctl', 'load', '-w', posix.join(home, 'Library', 'LaunchAgents', 'ai.helmx.test.plist')],
  ])

  const darwinStatus = await getOsServiceStatus(cliEntry, dataDir, testProfile, {
    platform: 'darwin',
    execCommand: { run: async () => ({ code: 0, stdout: '{\n "PID" = 42;\n}', stderr: '' }) },
    serviceHome: home,
  })
  assert.equal(darwinStatus.installed, true)
  assert.equal(darwinStatus.running, 'running')
  assert.equal(darwinStatus.envPath, complexDarwinPath)

  const darwinReloadCalls: string[][] = []
  const darwinReloadExec: ServiceExec = {
    run: async (cmd, args) => {
      darwinReloadCalls.push([cmd, ...args])
      return { code: 0, stdout: '', stderr: '' }
    },
  }
  await installOsService(cliEntry, dataDir, testProfile, {
    platform: 'darwin',
    nodePath: '/opt/homebrew/bin/node',
    envPath: '/opt/homebrew/bin:/usr/bin',
    execCommand: darwinReloadExec,
    serviceHome: home,
  })
  assert.deepEqual(darwinReloadCalls, [
    ['launchctl', 'list', 'ai.helmx.test'],
    ['launchctl', 'unload', '-w', posix.join(home, 'Library', 'LaunchAgents', 'ai.helmx.test.plist')],
    ['launchctl', 'load', '-w', posix.join(home, 'Library', 'LaunchAgents', 'ai.helmx.test.plist')],
  ])

  const darwinUnloadFailExec: ServiceExec = {
    run: async (_cmd, args) => {
      if (args[0] === 'list') return { code: 0, stdout: '', stderr: '' }
      if (args[0] === 'unload') return { code: 5, stdout: '', stderr: 'Unload failed: 5: Input/output error' }
      return { code: 0, stdout: '', stderr: '' }
    },
  }
  await assert.rejects(
    installOsService(cliEntry, dataDir, testProfile, {
      platform: 'darwin',
      nodePath: '/opt/homebrew/bin/node',
      envPath: '/opt/homebrew/bin:/usr/bin',
      execCommand: darwinUnloadFailExec,
      serviceHome: home,
    }),
    /service reload \(unload\) failed/,
  )

  // Dirty caller PATH must still reject on install
  await assert.rejects(
    installOsService(cliEntry, dataDir, testProfile, {
      platform: 'linux',
      nodePath: '/usr/bin/node',
      env: { PATH: '/bad\nExecStart=/evil' },
      execCommand: linuxExec,
      serviceHome: home,
    }),
    /control character/,
  )
})

test('installOsService orders stop -> beforeStart -> write -> register/start, checks Linux linger, and handles Windows Run + RestartOnFailure', { timeout: 60_000 }, async (t) => {
  const root = useTempDir(t, 'helmx-os-service-ext-')
  const dataDir = join(root, 'data')
  const home = join(root, 'home')
  const cliEntry = join(root, 'cli.js')
  const lingerDir = join(root, 'linger')
  await fsp.mkdir(lingerDir, { recursive: true })

  // 1. Linux fresh inactive install skips `stop`, runs `beforeStart` before unit writes, attempts auto-linger, and preserves warning on failure
  const freshTrace: string[] = []
  const freshExec: ServiceExec = {
    run: async (cmd, args) => {
      freshTrace.push(`exec:${cmd} ${args.join(' ')}`)
      if (args.includes('is-active')) return { code: 3, stdout: 'inactive\n', stderr: '' }
      if (cmd === 'loginctl') return { code: 1, stdout: '', stderr: 'Interactive authentication required.' }
      return { code: 0, stdout: '', stderr: '' }
    },
  }
  const freshInstall = await installOsService(cliEntry, dataDir, testProfile, {
    platform: 'linux',
    nodePath: '/usr/bin/node',
    env: { PATH: '/usr/bin' },
    execCommand: freshExec,
    serviceHome: home,
    lingerDir,
    lingerUsername: 'alice',
    beforeStart: async () => {
      const targetExists = await fsp.stat(posix.join(home, '.config', 'systemd', 'user', testProfile.linuxUnit)).then(() => true, () => false)
      assert.equal(targetExists, false, 'beforeStart must run before writing platform unit file')
      freshTrace.push('beforeStart')
    },
  })
  assert.equal(freshInstall.started, true)
  assert.equal(freshInstall.lingerEnabled, false)
  assert.equal(freshInstall.lingerAutoEnabled, undefined)
  assert.match(freshInstall.lingerWarning ?? '', /auto-enable failed:.*Interactive authentication required/)
  assert.match(freshInstall.lingerWarning ?? '', /sudo loginctl enable-linger alice/)
  assert.deepEqual(freshTrace, [
    'exec:systemctl --user is-active helmx-test.service',
    'beforeStart',
    'exec:loginctl --no-ask-password enable-linger alice',
    'exec:systemctl --user daemon-reload',
    'exec:systemctl --user enable helmx-test.service',
    'exec:systemctl --user restart helmx-test.service',
  ])

  const statusDisabled = await getOsServiceStatus(cliEntry, dataDir, testProfile, {
    platform: 'linux',
    execCommand: { run: async () => ({ code: 0, stdout: 'active\n', stderr: '' }) },
    serviceHome: home,
    lingerDir,
    lingerUsername: 'alice',
  })
  assert.equal(statusDisabled.lingerEnabled, false)
  assert.match(statusDisabled.lingerWarning ?? '', /enable-linger alice/)

  // Creating linger marker flips lingerEnabled=true and clears warning
  await fsp.writeFile(join(lingerDir, 'alice'), '', 'utf8')
  const statusEnabled = await getOsServiceStatus(cliEntry, dataDir, testProfile, {
    platform: 'linux',
    execCommand: { run: async () => ({ code: 0, stdout: 'active\n', stderr: '' }) },
    serviceHome: home,
    lingerDir,
    lingerUsername: 'alice',
  })
  assert.equal(statusEnabled.lingerEnabled, true)
  assert.equal(statusEnabled.lingerWarning, undefined)

  // 2. Throwing in `beforeStart` aborts AFTER stopping active service and BEFORE writing new unit files or starting
  const abortHome = join(root, 'abort-home')
  const abortTrace: string[] = []
  await assert.rejects(
    installOsService(cliEntry, dataDir, testProfile, {
      platform: 'linux',
      nodePath: '/usr/bin/node',
      env: { PATH: '/usr/bin' },
      serviceHome: abortHome,
      execCommand: {
        run: async (_cmd, args) => {
          abortTrace.push(args.join(' '))
          if (args.includes('is-active')) return { code: 0, stdout: 'active\n', stderr: '' }
          return { code: 0, stdout: '', stderr: '' }
        },
      },
      beforeStart: async () => {
        abortTrace.push('beforeStart-throws')
        throw new Error('control channel unreachable')
      },
    }),
    /control channel unreachable/,
  )
  assert.deepEqual(abortTrace, [
    '--user is-active helmx-test.service',
    '--user stop helmx-test.service',
    'beforeStart-throws',
  ])
  assert.equal(
    await fsp.stat(posix.join(abortHome, '.config', 'systemd', 'user', testProfile.linuxUnit)).then(() => true, () => false),
    false,
  )

  // 3. macOS: unload -> beforeStart -> load
  const darwinTrace: string[] = []
  await installOsService(cliEntry, dataDir, testProfile, {
    platform: 'darwin',
    nodePath: '/opt/homebrew/bin/node',
    env: { PATH: '/opt/homebrew/bin:/usr/bin' },
    serviceHome: home,
    execCommand: {
      run: async (_cmd, args) => {
        darwinTrace.push(args.join(' '))
        return { code: 0, stdout: '', stderr: '' }
      },
    },
    beforeStart: async () => {
      darwinTrace.push('beforeStart')
    },
  })
  assert.deepEqual(darwinTrace, [
    'list ai.helmx.test',
    `unload -w ${posix.join(home, 'Library', 'LaunchAgents', 'ai.helmx.test.plist')}`,
    'beforeStart',
    `load -w ${posix.join(home, 'Library', 'LaunchAgents', 'ai.helmx.test.plist')}`,
  ])

  // 4. Windows: RestartOnFailure XML, Query -> /End -> beforeStart -> /Create -> /Run, and non-interactive /Run warning
  const winSpec = renderServiceSpec({
    platform: 'win32',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    cliEntryPath: 'C:\\helmx\\cli.js',
    dataDir: 'C:\\data',
    profile: testProfile,
    serviceHome: 'C:\\Users\\test',
  })
  assert.ok(winSpec.content.includes('<RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>'))

  // On POSIX hosts path.win32.join mixes `/` and `\`; keeping both dir segments nested inside `root`
  // ensures test writes stay isolated inside the temp dir on every OS.
  const winDataDir = join(root, 'win-data')
  const winHome = join(root, 'win-home')
  const winTrace: string[] = []
  const winOk = await installOsService(join(root, 'cli.js'), winDataDir, testProfile, {
    platform: 'win32',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    serviceHome: winHome,
    execCommand: {
      run: async (cmd, args) => {
        winTrace.push(`${cmd} ${args.join(' ')}`)
        if (args.includes('/Query')) return { code: 0, stdout: '"HelmxTest","Running"', stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      },
    },
    beforeStart: async () => {
      winTrace.push('beforeStart')
    },
  })
  assert.equal(winOk.ok, true)
  assert.equal(winOk.started, true)
  assert.equal(winOk.startWarning, undefined)
  const winTarget = renderServiceSpec({
    platform: 'win32',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    cliEntryPath: join(root, 'cli.js'),
    dataDir: winDataDir,
    profile: testProfile,
    serviceHome: winHome,
  }).targetPath
  assert.deepEqual(winTrace, [
    'schtasks /Query /TN HelmxTest /FO CSV /NH',
    'schtasks /End /TN HelmxTest',
    'beforeStart',
    `schtasks /Create /F /TN HelmxTest /XML ${winTarget}`,
    'schtasks /Run /TN HelmxTest',
  ])

  const winRunFail = await installOsService(join(root, 'cli.js'), winDataDir, testProfile, {
    platform: 'win32',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    serviceHome: winHome,
    execCommand: {
      run: async (_cmd, args) => {
        if (args.includes('/Query')) return { code: 1, stdout: '', stderr: 'ERROR: The system cannot find the file specified.' }
        if (args.includes('/Run')) return { code: 1, stdout: '', stderr: 'ERROR: No interactive logon session.' }
        return { code: 0, stdout: '', stderr: '' }
      },
    },
  })
  assert.equal(winRunFail.ok, true)
  assert.equal(winRunFail.installed, true)
  assert.equal(winRunFail.started, false)
  assert.match(winRunFail.startWarning ?? '', /service registered for logon, but immediate start failed/)
  assert.match(winRunFail.startWarning ?? '', /schtasks \/Run \/TN HelmxTest/)

  // 5. checkLinuxLinger returns undefined off Linux
  assert.equal(await checkLinuxLinger({ platform: 'darwin', lingerDir, username: 'alice' }), undefined)

  // 6. root linger warning omits redundant sudo prefix
  const rootCheck = await checkLinuxLinger({ platform: 'linux', lingerDir, username: 'root' })
  assert.equal(rootCheck?.enabled, false)
  assert.match(rootCheck?.warning ?? '', /run: loginctl enable-linger root$/)
  assert.equal((rootCheck?.warning ?? '').includes('sudo loginctl'), false)
})

test('installOsService stops transitional Linux units, auto-enables linger, invokes afterStart only when started, and reads Linux diagnostics', { timeout: 60_000 }, async (t) => {
  const root = useTempDir(t, 'helmx-os-service-hardening-')
  const dataDir = join(root, 'data')
  const home = join(root, 'home')
  const cliEntry = join(root, 'cli.js')
  const lingerDir = join(root, 'linger')
  await fsp.mkdir(lingerDir, { recursive: true })

  // 1. Linux `activating` (exit code 3) and `reloading` both trigger pre-stop; `loginctl` exit 0 marks lingerAutoEnabled=true; `afterStart` runs after restart
  for (const preState of ['activating', 'reloading']) {
    const trace: string[] = []
    const res = await installOsService(cliEntry, dataDir, testProfile, {
      platform: 'linux',
      nodePath: '/usr/bin/node',
      env: { PATH: '/usr/bin' },
      serviceHome: home,
      lingerDir,
      lingerUsername: 'root',
      execCommand: {
        run: async (cmd, args) => {
          trace.push(`${cmd} ${args.join(' ')}`)
          if (args.includes('is-active')) return { code: 3, stdout: `${preState}\n`, stderr: '' }
          return { code: 0, stdout: '', stderr: '' }
        },
      },
      afterStart: async ({ started }) => {
        trace.push(`afterStart:${started}`)
      },
    })
    assert.equal(res.lingerEnabled, true)
    assert.equal(res.lingerAutoEnabled, true)
    assert.equal(res.lingerWarning, undefined)
    assert.deepEqual(trace, [
      'systemctl --user is-active helmx-test.service',
      'systemctl --user stop helmx-test.service',
      'loginctl --no-ask-password enable-linger root',
      'systemctl --user daemon-reload',
      'systemctl --user enable helmx-test.service',
      'systemctl --user restart helmx-test.service',
      'afterStart:true',
    ])
  }

  // 2. Windows immediate /Run failure sets started=false and skips afterStart
  let winAfterStartCalls = 0
  const winSkipped = await installOsService(cliEntry, join(root, 'win-data'), testProfile, {
    platform: 'win32',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    serviceHome: join(root, 'win-home'),
    execCommand: {
      run: async (_cmd, args) => {
        if (args.includes('/Query')) return { code: 1, stdout: '', stderr: 'ERROR: The system cannot find the file specified.' }
        if (args.includes('/Run')) return { code: 1, stdout: '', stderr: 'No interactive logon session.' }
        return { code: 0, stdout: '', stderr: '' }
      },
    },
    afterStart: async () => {
      winAfterStartCalls += 1
    },
  })
  assert.equal(winSkipped.started, false)
  assert.equal(winAfterStartCalls, 0)

  // 3. getOsServiceStatus reports transitional Linux states cleanly without `status query command failed`
  const transitionalStatus = await getOsServiceStatus(cliEntry, dataDir, testProfile, {
    platform: 'linux',
    serviceHome: home,
    lingerDir,
    lingerUsername: 'root',
    execCommand: {
      run: async () => ({ code: 3, stdout: 'activating\n', stderr: '' }),
    },
  })
  assert.equal(transitionalStatus.running, 'unknown')
  assert.match(transitionalStatus.detail ?? '', /transitional state "activating"/)
  assert.equal((transitionalStatus.detail ?? '').includes('status query command failed'), false)

  // 4. readLinuxUnitState, isLinuxUnitCrashed, and readLinuxServiceLogs (journalctl + systemctl status fallback)
  const unitState = await readLinuxUnitState(
    {
      run: async () => ({
        code: 0,
        stdout: 'ActiveState=activating\nSubState=auto-restart\nResult=exit-code\nExecMainStatus=1\n',
        stderr: '',
      }),
    },
    testProfile.linuxUnit,
  )
  assert.deepEqual(unitState, {
    activeState: 'activating',
    subState: 'auto-restart',
    result: 'exit-code',
    execMainStatus: 1,
  })
  assert.equal(isLinuxUnitCrashed(unitState!), true)
  assert.equal(isLinuxUnitCrashed({ activeState: 'active', subState: 'running', result: 'success', execMainStatus: 0 }), false)
  assert.equal(isLinuxUnitCrashed({ activeState: 'failed', subState: 'failed', result: 'exit-code', execMainStatus: 1 }), true)

  const journalLogs = await readLinuxServiceLogs(
    {
      run: async (cmd) => {
        if (cmd === 'journalctl') return { code: 0, stdout: 'line1\nerror [already_running]\n', stderr: '' }
        throw new Error('systemctl status fallback should not run when journalctl has entries')
      },
    },
    testProfile.linuxUnit,
  )
  assert.equal(journalLogs, 'line1\nerror [already_running]')

  const fallbackLogs = await readLinuxServiceLogs(
    {
      run: async (cmd) => {
        if (cmd === 'journalctl') return { code: 0, stdout: '-- No entries --\n', stderr: '' }
        return { code: 3, stdout: '● helmx-test.service\n  Active: activating (auto-restart)\n', stderr: '' }
      },
    },
    testProfile.linuxUnit,
  )
  assert.match(fallbackLogs, /Active: activating \(auto-restart\)/)
})
