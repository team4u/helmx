import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test } from 'vitest'
import {
  HelmxError, NODE_PIPE_FRAME, NODE_PIPE_FRAME_HEADER_BYTES, NODE_PIPE_HELLO_MAX_BYTES,
  NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES, type NodePipeOpenInput,
} from '@helmx/protocol'
import { deferred, waitFor } from '@helmx/test-kit'
import { useTempDir } from '@helmx/test-kit/node'
import {
  attachNodePipeGateway, encodePipeFrame, encodePipeFramesChunked, isValidPipeFrameType,
  NodeRegistry, normalizeOpenPipeProcessInput, PipeFrameDecoder,
} from '../src/index.js'
import { testRegistryOf } from '../src/testing.js'
import {
  createTestFabric, createTestRegistry, isHelmx, listenHttpServer, openWs, readNodeStream,
  registerFakeNode as registerSharedFakeNode, rejectsHelmx, sendWsFrame, startFabricHub, startRealDaemon,
} from './helpers/envfabric-fixtures.js'

type PipeOpenFn = (input: NodePipeOpenInput) => Promise<{ ok: true; value: null } | { ok: false; error: { code: string; message: string } }>

const registerPipeNode = (registry: NodeRegistry, nodeId: string, opts: { pipeProcess?: boolean; nodePipeOpen?: PipeOpenFn; nodePipeAbort?: (pipeId: string) => Promise<void> } = {}) =>
  registerSharedFakeNode(registry, nodeId, {
    rpc: { ...(opts.nodePipeOpen ? { nodePipeOpen: opts.nodePipeOpen } : {}), ...(opts.nodePipeAbort ? { nodePipeAbort: opts.nodePipeAbort } : {}) },
    capabilities: opts.pipeProcess !== undefined ? { upgrades: true, pipeProcess: opts.pipeProcess } : { upgrades: true },
  })

test('openPipeProcess: validation (400), offline (409), unsupported capability (501), draining (503), unsetEnv wire normalization', async (t) => {
  const registry = createTestRegistry(t)
  for (const bad of [
    null, { command: '', cwd: '/tmp' }, { command: 'echo\u0000x', cwd: '/tmp' }, { command: 'echo', cwd: '' },
    { command: 'echo', cwd: '/tmp', args: [123] }, { command: 'echo', cwd: '/tmp', env: { 'BAD=KEY': '1' } },
    { command: 'echo', cwd: '/tmp', env: { OK: 'bad\u0000val' } }, { command: 'echo', cwd: '/tmp', unsetEnv: 'TMUX' },
    { command: 'echo', cwd: '/tmp', unsetEnv: ['A=B'] }, { command: 'echo', cwd: '/tmp', unsetEnv: ['*'] },
    { command: 'echo', cwd: '/tmp', unsetEnv: ['PSMUX_=X'] }, { command: 'echo', cwd: '/tmp', timeoutMs: 0 },
    { command: 'echo', cwd: '/tmp', extraField: true },
  ]) await rejectsHelmx(registry.openPipeProcess('ghost', bad as never), 'validation_error', 400)

  await rejectsHelmx(registry.openPipeProcess('ghost', { command: 'echo', cwd: '/tmp' }), 'node_offline', 409)

  const legacySock = await registerPipeNode(registry, 'legacy-node', { nodePipeOpen: async () => ({ ok: true, value: null }) })
  await rejectsHelmx(registry.openPipeProcess('legacy-node', { command: 'echo', cwd: '/tmp' }), 'node_capability_unsupported', 501)
  legacySock.close()

  const drainSock = await registerPipeNode(registry, 'drain-node', {
    pipeProcess: true,
    nodePipeOpen: async () => ({ ok: false, error: { code: 'node_draining', message: 'daemon is draining' } }),
  })
  await rejectsHelmx(registry.openPipeProcess('drain-node', { command: 'echo', cwd: '/tmp' }), 'node_draining', 503)
  drainSock.close()

  const seenInputs: NodePipeOpenInput[] = []
  const wireSock = await registerPipeNode(registry, 'wire-node', {
    pipeProcess: true,
    nodePipeOpen: async (input) => { seenInputs.push(input); return { ok: false, error: { code: 'spawn_error', message: 'stop' } } },
  })
  await assert.rejects(registry.openPipeProcess('wire-node', { command: 'psmux', args: ['-L', 'helmx-x'], cwd: 'C:\\', env: { PSMUX_DATA_DIR: 'C:\\data' }, unsetEnv: ['PSMUX_*_DEBUG', 'TMUX', 'PSMUX', 'SHELL', 'TMUX'] }))
  await assert.rejects(registry.openPipeProcess('wire-node', { command: 'psmux', cwd: 'C:\\', unsetEnv: [] }))
  assert.equal(seenInputs.length, 2)
  assert.deepEqual(seenInputs[0]!.unsetEnv, ['PSMUX_*_DEBUG', 'TMUX', 'PSMUX', 'SHELL'])
  assert.deepEqual(seenInputs[0]!.env, { PSMUX_DATA_DIR: 'C:\\data' })
  assert.equal(Object.hasOwn(seenInputs[1]!, 'unsetEnv'), false)
  wireSock.close()
})

test('acceptPipe + /ws/node-pipe gateway: hello timeout (4001), oversize hello (4004), epoch mismatch, and post-auth keepalive pings', async (t) => {
  const registry = createTestRegistry(t, { authenticate: (id, token) => token === `${id}:secret` })
  const { server, port } = await listenHttpServer(t)
  const gateway = attachNodePipeGateway(server, { registry, helloTimeoutMs: 150 })
  t.onTestFinished(() => gateway.close())
  const wsUrl = `ws://127.0.0.1:${port}/ws/node-pipe`

  const silent = await openWs(wsUrl)
  assert.equal(await new Promise<number>((r) => silent.once('close', r)), 4001)

  const oversize = await sendWsFrame(wsUrl, 'x'.repeat(NODE_PIPE_HELLO_MAX_BYTES + 10))
  assert.equal(JSON.parse(oversize.frames[0] ?? '{}').code, 'invalid')
  assert.equal(oversize.closeCode, 4004)

  let capturedPipeId = ''
  const openCalled = deferred<void>()
  await registerPipeNode(registry, 'epoch-node', {
    pipeProcess: true,
    nodePipeOpen: async (input) => { capturedPipeId = input.pipeId; openCalled.resolve(); return { ok: true, value: null } },
  })
  const openPromise = registry.openPipeProcess('epoch-node', { command: 'cat', cwd: '/tmp' })
  await openCalled.promise
  const gen2Sock = await registerPipeNode(registry, 'epoch-node', { pipeProcess: true, nodePipeOpen: async () => ({ ok: true, value: null }) })
  await rejectsHelmx(openPromise, 'node_offline', 409)
  const stale = await sendWsFrame(wsUrl, JSON.stringify({ pipeId: capturedPipeId, nodeId: 'epoch-node', token: 'epoch-node:secret' }))
  assert.equal(JSON.parse(stale.frames[0] ?? '{}').code, 'permission_denied')
  assert.equal(stale.closeCode, 4004)
  assert.deepEqual(registry.debugPipeCounts(), { pending: 0, active: 0, blocking: 0 })
  gen2Sock.close()

  const kaReg = createTestRegistry(t)
  const kaSrv = await listenHttpServer(t)
  const kaGw = attachNodePipeGateway(kaSrv.server, { registry: kaReg, helloTimeoutMs: 5_000, keepaliveIntervalMs: 30, keepaliveMaxMissedPongs: 3 })
  t.onTestFinished(() => kaGw.close())
  const kaUrl = `ws://127.0.0.1:${kaSrv.port}/ws/node-pipe`

  let kaPipeId = ''
  await registerPipeNode(kaReg, 'keepalive-node', { pipeProcess: true, nodePipeOpen: async (i) => { kaPipeId = i.pipeId; return { ok: true, value: null } } })
  const unauthed = await openWs(kaUrl)
  let preAuthPings = 0
  unauthed.on('ping', () => { preAuthPings += 1 })
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(preAuthPings, 0); unauthed.close()

  const kaOpen = kaReg.openPipeProcess('keepalive-node', { command: 'cat', cwd: '/' })
  await waitFor(() => kaPipeId !== '', { timeoutMs: 3_000 })
  const authedWs = await openWs(kaUrl)
  let postAuthPings = 0, authed = false
  authedWs.on('ping', () => { if (authed) postAuthPings += 1 })
  const okMsg = new Promise<string>((r) => authedWs.once('message', (raw) => r(raw.toString())))
  authedWs.send(JSON.stringify({ pipeId: kaPipeId, nodeId: 'keepalive-node', token: 'tok' }))
  assert.deepEqual(JSON.parse(await okMsg), { type: 'ok' })
  authed = true
  const handle = await kaOpen
  await waitFor(() => postAuthPings >= 2, { timeoutMs: 2_000 })
  assert.ok(postAuthPings >= 2)
  handle.close(); authedWs.close()
  await assert.rejects(handle.exited).catch(() => undefined)
})

test('local openPipeProcess: stdio/stdin_eof, spawn failure, close() SIGTERM, and unsetEnv exact+glob stripping before env overlay', async (t) => {
  const dir = useTempDir(t, 'helmx-local-pipe-')
  const fabric = createTestFabric(t, { authenticate: () => false })

  const echoScript = 'const c=[];process.stdin.on("data",d=>c.push(d));process.stdin.on("end",()=>{process.stdout.write("OUT:"+Buffer.concat(c).toString("utf8"));process.stderr.write("ERR:done");process.exit(7);});'
  const h = await fabric.execution.openPipeProcess('local', { command: process.execPath, args: ['-e', echoScript], cwd: dir, env: { HELMX_TEST_MARKER: 'local-ok' } })
  const [outP, errP] = [readNodeStream(h.stdout), readNodeStream(h.stderr)]
  h.stdin.write('hello '); h.stdin.end('本地管道')
  const [exit, outBuf, errBuf] = await Promise.all([h.exited, outP, errP])
  assert.deepEqual(exit, { exitCode: 7, signal: null })
  assert.equal(outBuf.toString('utf8'), 'OUT:hello 本地管道'); assert.equal(errBuf.toString('utf8'), 'ERR:done')

  await rejectsHelmx(fabric.execution.openPipeProcess('local', { command: 'helmx-definitely-nonexistent-binary-xyz', cwd: dir }), 'node_pipe_spawn_failed')
  const sleeper = await fabric.execution.openPipeProcess('local', { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: dir })
  sleeper.close()
  assert.equal((await sleeper.exited).signal, 'SIGTERM')

  const keys = ['HELMX_TEST_UNSET_EXACT', 'HELMX_TEST_UNSET_GLOB_A', 'HELMX_TEST_UNSET_GLOB_B', 'HELMX_TEST_UNSET_RESHAPED', 'HELMX_TEST_UNSET_KEPT'] as const
  const lowerKey = 'helmx_test_unset_exact'
  const saved = new Map<string, string | undefined>(keys.map((k) => [k, process.env[k]]))
  const [hadLower, savedLower] = [Object.hasOwn(process.env, lowerKey), process.env[lowerKey]]
  for (const k of keys) process.env[k] = `host-${k}`
  if (process.platform !== 'win32') process.env[lowerKey] = 'host-lower'
  t.onTestFinished(() => {
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    if (process.platform !== 'win32') { if (hadLower && savedLower !== undefined) process.env[lowerKey] = savedLower; else delete process.env[lowerKey] }
  })

  const envScript = `const ks=${JSON.stringify([...keys, lowerKey, 'HELMX_TEST_UNSET_OVERLAY', 'PATH'])};process.stdin.resume();process.stdin.on("end",()=>process.stdout.write(JSON.stringify(Object.fromEntries(ks.map(k=>[k,process.env[k]??null])))));`
  const uh = await fabric.execution.openPipeProcess('local', {
    command: process.execPath, args: ['-e', envScript], cwd: dir,
    env: { HELMX_TEST_UNSET_OVERLAY: 'explicit-wins', HELMX_TEST_UNSET_EXACT: 'explicit-override' },
    unsetEnv: ['HELMX_TEST_UNSET_EXACT', 'HELMX_TEST_UNSET_GLOB_*', 'HELMX_TEST_UNSET_RESHAPED', 'HELMX_TEST_UNSET_KEPT*NOPE'],
  })
  const uOut = readNodeStream(uh.stdout); uh.stdin.end()
  const [uExit, uBuf] = await Promise.all([uh.exited, uOut])
  assert.deepEqual(uExit, { exitCode: 0, signal: null })
  const childEnv = JSON.parse(uBuf.toString('utf8')) as Record<string, string | null>
  assert.deepEqual(
    { exact: childEnv['HELMX_TEST_UNSET_EXACT'], overlay: childEnv['HELMX_TEST_UNSET_OVERLAY'], gA: childEnv['HELMX_TEST_UNSET_GLOB_A'], gB: childEnv['HELMX_TEST_UNSET_GLOB_B'], reshaped: childEnv['HELMX_TEST_UNSET_RESHAPED'], kept: childEnv['HELMX_TEST_UNSET_KEPT'], lower: childEnv[lowerKey] },
    { exact: 'explicit-override', overlay: 'explicit-wins', gA: null, gB: null, reshaped: null, kept: `host-${keys[4]}`, lower: process.platform === 'win32' ? 'explicit-override' : 'host-lower' },
  )
  assert.equal(typeof childEnv['PATH'], 'string')
  assert.deepEqual(normalizeOpenPipeProcessInput({ command: 'x', cwd: dir, unsetEnv: ['B', 'A', 'B'] }).unsetEnv, ['B', 'A'])
  assert.equal(normalizeOpenPipeProcessInput({ command: 'x', cwd: dir, unsetEnv: [] }).unsetEnv, undefined)
  assert.equal(normalizeOpenPipeProcessInput({ command: 'x', cwd: dir }).unsetEnv, undefined)
})

test('remote @helmx/node end-to-end: stdio, unsetEnv, >1 MiB backpressure, detachable busy check, spawn error, and abnormal disconnect', async (t) => {
  const dir = useTempDir(t, 'helmx-remote-pipe-')
  const nodeId = 'pipe-node-1'
  const hub = await startFabricHub({ t, authenticate: (id, tok) => id === nodeId && tok === `${nodeId}:pipe-secret`, attachAll: true })
  await startRealDaemon(t, hub.baseUrl, nodeId, 'pipe-secret')
  await waitFor(() => hub.fabric.execution.isOnline(nodeId), { timeoutMs: 5_000 })

  const s1 = 'const c=[];process.stdin.on("data",d=>c.push(d));process.stdin.on("end",()=>{process.stdout.write("ECHO:"+Buffer.concat(c).toString("utf8")+":"+process.env.PIPE_ENV_VAR);process.stderr.write("STDERR_OK");setTimeout(()=>process.exit(42),20);});'
  const h1 = await hub.fabric.execution.openPipeProcess(nodeId, { command: process.execPath, args: ['-e', s1], cwd: dir, env: { PIPE_ENV_VAR: 'from-hub' } })
  const [out1, err1] = [readNodeStream(h1.stdout), readNodeStream(h1.stderr)]
  h1.stdin.write('part1-'); h1.stdin.end('跨节点中文')
  const [ex1, o1, e1] = await Promise.all([h1.exited, out1, err1])
  assert.deepEqual(ex1, { exitCode: 42, signal: null })
  assert.equal(o1.toString('utf8'), 'ECHO:part1-跨节点中文:from-hub'); assert.equal(e1.toString('utf8'), 'STDERR_OK')

  const [hostKey, globKey] = ['HELMX_TEST_REMOTE_UNSET_HOST', 'HELMX_TEST_REMOTE_UNSET_GLOB_X']
  const [savedHost, savedGlob] = [process.env[hostKey], process.env[globKey]]
  process.env[hostKey] = 'inherited-host'; process.env[globKey] = 'inherited-glob'
  t.onTestFinished(() => {
    if (savedHost === undefined) delete process.env[hostKey]; else process.env[hostKey] = savedHost
    if (savedGlob === undefined) delete process.env[globKey]; else process.env[globKey] = savedGlob
  })
  const sUnset = `process.stdin.resume();process.stdin.on("end",()=>{const p=k=>process.env[k]??null;process.stdout.write(JSON.stringify({host:p(${JSON.stringify(hostKey)}),glob:p(${JSON.stringify(globKey)}),overlay:p("HELMX_TEST_REMOTE_UNSET_OVERLAY"),reshaped:p("HELMX_TEST_REMOTE_UNSET_RESHAPED")}));});`
  const hU = await hub.fabric.execution.openPipeProcess(nodeId, {
    command: process.execPath, args: ['-e', sUnset], cwd: dir,
    env: { HELMX_TEST_REMOTE_UNSET_OVERLAY: 'explicit-wins' },
    unsetEnv: [hostKey, 'HELMX_TEST_REMOTE_UNSET_GLOB_*', 'HELMX_TEST_REMOTE_UNSET_RESHAPED'],
  })
  const outU = readNodeStream(hU.stdout); hU.stdin.end()
  const [exU, oU] = await Promise.all([hU.exited, outU])
  assert.deepEqual(exU, { exitCode: 0, signal: null })
  assert.deepEqual(JSON.parse(oU.toString('utf8')), { host: null, glob: null, overlay: 'explicit-wins', reshaped: null })

  const payloadSize = 1024 * 1024 + 777
  const inputPayload = Buffer.allocUnsafe(600 * 1024)
  for (let i = 0; i < inputPayload.length; i++) inputPayload[i] = (i * 7 + 3) & 0xff
  const sBp = `const c=[];process.stdin.on("data",d=>c.push(d));process.stdin.on("end",()=>{const r=Buffer.concat(c),out=Buffer.alloc(${payloadSize});for(let i=0;i<out.length;i++)out[i]=(i*13+r[i%r.length])&0xff;let off=0;(function pump(){while(off<out.length){const n=Math.min(off+65536,out.length),ok=process.stdout.write(out.subarray(off,n));off=n;if(!ok){process.stdout.once("drain",pump);return;}}process.stdout.end();})();});`
  const h2 = await hub.fabric.execution.openPipeProcess(nodeId, { command: process.execPath, args: ['-e', sBp], cwd: dir })
  h2.stdout.pause()
  const receivedChunks: Buffer[] = []
  const stdoutEnded = deferred<void>()
  h2.stdout.on('data', (c: Buffer) => receivedChunks.push(c))
  h2.stdout.once('end', () => stdoutEnded.resolve())
  for (let w = 0; w < inputPayload.length;) {
    const end = Math.min(w + 64 * 1024, inputPayload.length)
    const ok = h2.stdin.write(inputPayload.subarray(w, end))
    w = end
    if (!ok) await new Promise<void>((r) => h2.stdin.once('drain', r))
  }
  h2.stdin.end()
  await new Promise((r) => setTimeout(r, 80))
  h2.stdout.resume()
  const [ex2] = await Promise.all([h2.exited, stdoutEnded.promise])
  assert.deepEqual(ex2, { exitCode: 0, signal: null })
  const actual = Buffer.concat(receivedChunks)
  assert.equal(actual.length, payloadSize)
  for (let i = 0; i < payloadSize; i += 997) assert.equal(actual[i], (i * 13 + inputPayload[i % inputPayload.length]!) & 0xff)

  const det = await hub.fabric.execution.openPipeProcess(nodeId, { command: process.execPath, args: ['-e', 'process.stdout.write("ready\\n");setInterval(()=>{},1000)'], cwd: dir, detachable: true })
  assert.equal(hub.fabric.control.hasBlockingPipes(nodeId), false)
  const blk = await hub.fabric.execution.openPipeProcess(nodeId, { command: process.execPath, args: ['-e', 'process.stdout.write("ready\\n");setInterval(()=>{},1000)'], cwd: dir, detachable: false })
  assert.equal(hub.fabric.control.hasBlockingPipes(nodeId), true)
  blk.close(); await blk.exited
  await waitFor(() => !hub.fabric.control.hasBlockingPipes(nodeId), { timeoutMs: 5_000 })
  det.close(); await det.exited
  await waitFor(() => testRegistryOf(hub.fabric).debugPipeCounts().active === 0, { timeoutMs: 5_000 })

  const bad = await hub.fabric.execution.openPipeProcess(nodeId, { command: 'helmx-definitely-nonexistent-remote-binary-xyz', cwd: dir })
  await rejectsHelmx(bad.exited, 'node_pipe_spawn_failed')

  const running = await hub.fabric.execution.openPipeProcess(nodeId, { command: process.execPath, args: ['-e', 'process.stdout.write("alive\\n");setInterval(()=>{},1000)'], cwd: dir })
  const firstChunk = deferred<string>()
  running.stdout.once('data', (c: Buffer) => firstChunk.resolve(c.toString('utf8')))
  assert.equal(await firstChunk.promise, 'alive\n')
  let sawCleanEnd = false
  running.stdout.once('end', () => { sawCleanEnd = true })
  hub.fabric.control.disconnect(nodeId)
  await rejectsHelmx(running.exited, 'node_pipe_closed')
  assert.equal(sawCleanEnd, false)
  assert.deepEqual(testRegistryOf(hub.fabric).debugPipeCounts(), { pending: 0, active: 0, blocking: 0 })
})

test('StreamTable, createRemotePipeHandle listener-detach safety, and pipe framing roundtrip/chunking/rejections', async () => {
  const { StreamTable } = await import('../src/stream-table.js')
  const table = new StreamTable()
  const [streamA, streamB] = [new PassThrough(), new PassThrough()]
  let errA: Error | undefined, errB: Error | undefined
  streamA.once('error', (e) => { errA = e }); streamB.once('error', (e) => { errB = e })
  table.activate('p-det', 'node-x', streamA, true)
  const blocking = () => table.countMatching((entry) => entry.nodeId === 'node-x' && !entry.detachable)
  assert.equal(blocking(), 0)
  assert.deepEqual(table.size(), { pending: 0, active: 1 })
  table.activate('p-blk', 'node-x', streamB)
  assert.equal(blocking(), 1)
  assert.deepEqual(table.size(), { pending: 0, active: 2 })
  table.finalize((id) => id === 'node-x', {
    pending: (id, pid) => new HelmxError('node_offline', `pending ${id}/${pid}`, 409),
    active: (id, pid) => new HelmxError('node_pipe_closed', `closed ${id}/${pid}`, 409),
  })
  await new Promise((r) => setImmediate(r))
  assert.ok(isHelmx('node_pipe_closed')(errA) && isHelmx('node_pipe_closed')(errB))
  assert.equal(blocking(), 0)
  assert.deepEqual(table.size(), { pending: 0, active: 0 })

  const { createRemotePipeHandle } = await import('../src/remote-pipe.js')
  const duplex = new PassThrough()
  const handle = createRemotePipeHandle({ pipeId: 'pipe-toctou', nodeId: 'remote-node', duplex })
  const stdinErrors: Error[] = []
  let sawCleanEnd = false, sawUncaught: unknown
  const onUncaught = (err: unknown) => { sawUncaught = err }
  process.on('uncaughtException', onUncaught)
  try {
    const noop = () => undefined
    handle.stdin.on('error', (err) => { stdinErrors.push(err); handle.stdout.off('error', noop); handle.stderr.off('error', noop) })
    handle.stdout.on('error', noop); handle.stderr.on('error', noop)
    handle.stdout.once('end', () => { sawCleanEnd = true })
    duplex.destroy(new Error('websocket dropped'))
    await rejectsHelmx(handle.exited, 'node_pipe_closed')
    await new Promise((r) => setImmediate(r))
    assert.equal(sawUncaught, undefined); assert.equal(stdinErrors.length, 1); assert.ok(isHelmx('node_pipe_closed')(stdinErrors[0])); assert.equal(sawCleanEnd, false)
  } finally { process.off('uncaughtException', onUncaught) }

  const inputs = [
    { type: NODE_PIPE_FRAME.STDIN, payload: Buffer.from('hello 中文\x00world', 'utf8') },
    { type: NODE_PIPE_FRAME.STDIN_EOF, payload: Buffer.alloc(0) },
    { type: NODE_PIPE_FRAME.STDOUT, payload: Buffer.from([0x00, 0x01, 0xfe, 0xff]) },
    { type: NODE_PIPE_FRAME.STDERR, payload: Buffer.from('stderr line\n', 'utf8') },
    { type: NODE_PIPE_FRAME.KILL, payload: Buffer.from(JSON.stringify({ signal: 'SIGTERM' }), 'utf8') },
    { type: NODE_PIPE_FRAME.EXIT, payload: Buffer.from(JSON.stringify({ exitCode: 0, signal: null }), 'utf8') },
  ] as const
  for (const item of inputs) assert.equal(isValidPipeFrameType(item.type), true)
  assert.equal(isValidPipeFrameType(0x7f), false)
  const decoder = new PipeFrameDecoder()
  const decoded = decoder.push(Buffer.concat(inputs.map((i) => encodePipeFrame(i.type, i.payload))))
  assert.equal(decoder.hasIncompleteFrame(), false)
  assert.deepEqual(decoded.map((f) => ({ type: f.type, payload: f.payload })), inputs.map((i) => ({ type: i.type, payload: i.payload })))

  const data = Buffer.allocUnsafe(NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES * 2 + 123)
  for (let i = 0; i < data.length; i++) data[i] = i & 0xff
  const frames = encodePipeFramesChunked(NODE_PIPE_FRAME.STDOUT, data)
  assert.equal(frames.length, 3); assert.equal(frames[0]!.length, NODE_PIPE_FRAME_HEADER_BYTES + NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES); assert.equal(frames[2]!.length, NODE_PIPE_FRAME_HEADER_BYTES + 123)
  assert.deepEqual(Buffer.concat(new PipeFrameDecoder().push(Buffer.concat(frames)).map((f) => f.payload)), data)

  const badHeader = Buffer.from([NODE_PIPE_FRAME.STDOUT, 0, 0, 0, 0])
  badHeader.writeUInt32BE(NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES + 1, 1)
  for (const fn of [
    () => encodePipeFrame(NODE_PIPE_FRAME.STDIN, Buffer.alloc(NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES + 1)),
    () => encodePipeFrame(0x09 as never, Buffer.alloc(0)),
    () => encodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF, Buffer.from('x')),
    () => new PipeFrameDecoder().push(badHeader),
  ]) assert.throws(fn, isHelmx('node_pipe_protocol_error'))
})
