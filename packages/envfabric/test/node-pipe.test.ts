/**
 * Unit + integration tests for EnvFabric cross-node bidirectional pipe processes (`openPipeProcess`,
 * `PipeTable`, `/ws/node-pipe` gateway, `local-pipe`, `remote-pipe`, and real `@helmx/node` daemon):
 * - Boundary validation (`400 validation_error`), offline `409 node_offline`, missing capability
 *   `501 node_capability_unsupported`, draining `503 node_draining`;
 * - `/ws/node-pipe` hello validation (invalid JSON, oversize, bad token, timeout `4001`, epoch mismatch);
 * - Local `openPipeProcess('local', ...)` bidirectional stdio, `stdin_eof`, `kill`/`close`, spawn error;
 * - End-to-end real `@helmx/node` daemon: UTF-8/binary stdio roundtrip, `stdin_eof` vs `exit` vs
 *   abnormal disconnect `node_pipe_closed`, bidirectional backpressure over >1 MiB stream,
 *   `detachable: true` vs blocking `hasBlockingPipes`, and remote spawn failure.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { WebSocket } from 'ws'
import {
  HelmxError,
  NODE_PIPE_FRAME,
  NODE_PIPE_FRAME_HEADER_BYTES,
  NODE_PIPE_HELLO_MAX_BYTES,
  NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
  type NodePipeOpenInput,
} from '@helmx/protocol'
import { createNodeDaemon } from '@helmx/node'
import { deferred, waitFor } from '@helmx/test-kit'
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node'
import {
  attachNodePipeGateway,
  createEnvFabric,
  encodePipeFrame,
  encodePipeFramesChunked,
  isValidPipeFrameType,
  NodeRegistry,
  normalizeOpenPipeProcessInput,
  PipeFrameDecoder,
} from '../src/index.js'
import { testRegistryOf } from '../src/testing.js'
import { FakeSocket, registerFakeNode as registerSharedFakeNode } from './helpers/envfabric-fixtures.js'

type PipeOpenFn = (
  input: NodePipeOpenInput,
) => Promise<{ ok: true; value: null } | { ok: false; error: { code: string; message: string } }>

function registerFakeNode(
  registry: NodeRegistry,
  nodeId: string,
  options: {
    pipeProcess?: boolean
    nodePipeOpen?: PipeOpenFn
    nodePipeAbort?: (pipeId: string) => Promise<void>
  } = {},
): Promise<FakeSocket> {
  return registerSharedFakeNode(registry, nodeId, {
    rpc: {
      ...(options.nodePipeOpen !== undefined ? { nodePipeOpen: options.nodePipeOpen } : {}),
      ...(options.nodePipeAbort !== undefined ? { nodePipeAbort: options.nodePipeAbort } : {}),
    },
    capabilities: options.pipeProcess !== undefined ? { upgrades: true, pipeProcess: options.pipeProcess } : { upgrades: true },
  })
}

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

test('openPipeProcess: validation (400), offline (409), unsupported capability (501), draining (503)', async () => {
  const registry = new NodeRegistry({ authenticate: () => true })
  try {
    // Validation precedes reachability/capability checks
    for (const bad of [
      null,
      { command: '', cwd: '/tmp' },
      { command: 'echo\u0000x', cwd: '/tmp' },
      { command: 'echo', cwd: '' },
      { command: 'echo', cwd: '/tmp', args: [123] },
      { command: 'echo', cwd: '/tmp', env: { 'BAD=KEY': '1' } },
      { command: 'echo', cwd: '/tmp', env: { OK: 'bad\u0000val' } },
      { command: 'echo', cwd: '/tmp', unsetEnv: 'TMUX' },
      { command: 'echo', cwd: '/tmp', unsetEnv: ['A=B'] },
      { command: 'echo', cwd: '/tmp', unsetEnv: ['*'] },
      { command: 'echo', cwd: '/tmp', unsetEnv: ['PSMUX_=X'] },
      { command: 'echo', cwd: '/tmp', timeoutMs: 0 },
      { command: 'echo', cwd: '/tmp', extraField: true },
    ]) {
      await assert.rejects(
        registry.openPipeProcess('ghost', bad as never),
        (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
      )
    }

    // Offline node -> 409 node_offline
    await assert.rejects(
      registry.openPipeProcess('ghost', { command: 'echo', cwd: '/tmp' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_offline' && err.status === 409,
    )

    // Online legacy node without capabilities.pipeProcess -> 501 node_capability_unsupported
    const legacySocket = await registerFakeNode(registry, 'legacy-node', {
      nodePipeOpen: async () => ({ ok: true, value: null }),
    })
    await assert.rejects(
      registry.openPipeProcess('legacy-node', { command: 'echo', cwd: '/tmp' }),
      (err: unknown) =>
        err instanceof HelmxError && err.code === 'node_capability_unsupported' && err.status === 501,
    )
    legacySocket.close()

    // Draining node -> 503 node_draining
    const drainSocket = await registerFakeNode(registry, 'drain-node', {
      pipeProcess: true,
      nodePipeOpen: async () => ({
        ok: false,
        error: { code: 'node_draining', message: 'daemon is draining, rejecting new pipe processes' },
      }),
    })
    await assert.rejects(
      registry.openPipeProcess('drain-node', { command: 'echo', cwd: '/tmp' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_draining' && err.status === 503,
    )
    drainSocket.close()

    // unsetEnv is forwarded verbatim (de-duplicated, order preserved) inside NodePipeOpenInput; an empty
    // list is collapsed to `undefined` and never sent.
    const seenInputs: NodePipeOpenInput[] = []
    const wireSocket = await registerFakeNode(registry, 'wire-node', {
      pipeProcess: true,
      nodePipeOpen: async (input) => {
        seenInputs.push(input)
        return {
          ok: false,
          error: { code: 'spawn_error', message: 'stop before stream grant' },
        }
      },
    })
    await assert.rejects(
      registry.openPipeProcess('wire-node', {
        command: 'psmux',
        args: ['-L', 'helmx-x'],
        cwd: 'C:\\',
        env: { PSMUX_DATA_DIR: 'C:\\data' },
        unsetEnv: ['PSMUX_*_DEBUG', 'TMUX', 'PSMUX', 'SHELL', 'TMUX'],
      }),
    )
    await assert.rejects(
      registry.openPipeProcess('wire-node', { command: 'psmux', cwd: 'C:\\', unsetEnv: [] }),
    )
    assert.equal(seenInputs.length, 2)
    assert.deepEqual(seenInputs[0]!.unsetEnv, ['PSMUX_*_DEBUG', 'TMUX', 'PSMUX', 'SHELL'])
    assert.deepEqual(seenInputs[0]!.env, { PSMUX_DATA_DIR: 'C:\\data' })
    assert.equal(Object.hasOwn(seenInputs[1]!, 'unsetEnv'), false)
    wireSocket.close()
  } finally {
    await registry.close()
  }
})

test('acceptPipe + /ws/node-pipe gateway: rejects bad hello, hello timeout, and superseded epoch', async () => {
  const registry = new NodeRegistry({ authenticate: (id, token) => token === `${id}:secret` })
  const server = http.createServer()
  const gateway = attachNodePipeGateway(server, { registry, helloTimeoutMs: 150 })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const wsUrl = `ws://127.0.0.1:${port}/ws/node-pipe`

  try {
    // 1. Hello timeout closes with 4001
    {
      const ws = new WebSocket(wsUrl)
      const closed = deferred<{ code: number; reason: string }>()
      ws.once('close', (code, reason) => closed.resolve({ code, reason: reason.toString('utf8') }))
      const res = await closed.promise
      assert.equal(res.code, 4001)
    }

    // 2. Oversize hello frame -> error control frame + close 4004
    {
      const ws = new WebSocket(wsUrl)
      const firstMsg = deferred<string>()
      const closed = deferred<number>()
      ws.once('message', (data) => firstMsg.resolve(data.toString('utf8')))
      ws.once('close', (code) => closed.resolve(code))
      await new Promise<void>((resolve) => ws.once('open', resolve))
      ws.send('x'.repeat(NODE_PIPE_HELLO_MAX_BYTES + 10))
      const frame = JSON.parse(await firstMsg.promise) as { type: string; code: string }
      assert.equal(frame.type, 'error')
      assert.equal(frame.code, 'invalid')
      assert.equal(await closed.promise, 4004)
    }

    // 3. Epoch mismatch: pending opened on gen1, node replaced by gen2 -> stale hello rejected (4004)
    {
      let capturedPipeId = ''
      const openCalled = deferred<void>()
      await registerFakeNode(registry, 'epoch-node', {
        pipeProcess: true,
        nodePipeOpen: async (input) => {
          capturedPipeId = input.pipeId
          openCalled.resolve()
          return { ok: true, value: null }
        },
      })
      const openPromise = registry.openPipeProcess('epoch-node', { command: 'cat', cwd: '/tmp' })
      await openCalled.promise
      assert.ok(capturedPipeId.length > 0)

      // Replace node connection (bumps epoch and finalizes pending pipe)
      const gen2Socket = await registerFakeNode(registry, 'epoch-node', {
        pipeProcess: true,
        nodePipeOpen: async () => ({ ok: true, value: null }),
      })

      await assert.rejects(
        openPromise,
        (err: unknown) => err instanceof HelmxError && err.code === 'node_offline' && err.status === 409,
      )

      // Late WS hello from gen1 with old pipeId must be rejected cleanly
      const ws = new WebSocket(wsUrl)
      const firstMsg = deferred<string>()
      const closed = deferred<number>()
      ws.once('message', (data) => firstMsg.resolve(data.toString('utf8')))
      ws.once('close', (code) => closed.resolve(code))
      await new Promise<void>((resolve) => ws.once('open', resolve))
      ws.send(JSON.stringify({ pipeId: capturedPipeId, nodeId: 'epoch-node', token: 'epoch-node:secret' }))
      const frame = JSON.parse(await firstMsg.promise) as { type: string; code: string }
      assert.equal(frame.type, 'error')
      assert.equal(frame.code, 'permission_denied')
      assert.equal(await closed.promise, 4004)

      assert.deepEqual(registry.debugPipeCounts(), { pending: 0, active: 0, blocking: 0 })
      gen2Socket.close()
    }
  } finally {
    await gateway.close()
    await registry.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('local openPipeProcess: bidirectional stdio, stdin_eof separation, kill/close, and spawn failure', async () => {
  const dir = await makeTempDir('helmx-local-pipe-')
  const fabric = createEnvFabric({ authenticate: () => false })
  try {
    // 1. Bidirectional stdio + stdin_eof (process continues after stdin EOF, writes stdout+stderr, exits 7)
    const script = [
      'const chunks = [];',
      'process.stdin.on("data", c => chunks.push(c));',
      'process.stdin.on("end", () => {',
      '  process.stdout.write("OUT:" + Buffer.concat(chunks).toString("utf8"));',
      '  process.stderr.write("ERR:done");',
      '  process.exit(7);',
      '});',
    ].join('')
    const handle = await fabric.execution.openPipeProcess('local', {
      command: process.execPath,
      args: ['-e', script],
      cwd: dir,
      env: { HELMX_TEST_MARKER: 'local-ok' },
    })
    const outPromise = readAll(handle.stdout)
    const errPromise = readAll(handle.stderr)
    handle.stdin.write('hello ')
    handle.stdin.end('本地管道')

    const [exit, outBuf, errBuf] = await Promise.all([handle.exited, outPromise, errPromise])
    assert.deepEqual(exit, { exitCode: 7, signal: null })
    assert.equal(outBuf.toString('utf8'), 'OUT:hello 本地管道')
    assert.equal(errBuf.toString('utf8'), 'ERR:done')

    // 2. Spawn failure on missing binary
    await assert.rejects(
      fabric.execution.openPipeProcess('local', {
        command: 'helmx-definitely-nonexistent-binary-xyz',
        cwd: dir,
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_spawn_failed',
    )

    // 3. close() terminates long-running local process via SIGTERM
    const sleeper = await fabric.execution.openPipeProcess('local', {
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: dir,
    })
    sleeper.close()
    const sleepExit = await sleeper.exited
    assert.equal(sleepExit.signal, 'SIGTERM')
  } finally {
    await fabric.dispose()
    await cleanupDir(dir)
  }
})

test('local openPipeProcess: unsetEnv strips inherited host variables (exact + glob) before the explicit env overlay', async () => {
  const dir = await makeTempDir('helmx-local-pipe-unsetenv-')
  const fabric = createEnvFabric({ authenticate: () => false })
  const keys = [
    'HELMX_TEST_UNSET_EXACT',
    'HELMX_TEST_UNSET_GLOB_A',
    'HELMX_TEST_UNSET_GLOB_B',
    'HELMX_TEST_UNSET_RESHAPED',
    'HELMX_TEST_UNSET_KEPT',
  ] as const
  const saved = new Map<string, string | undefined>()
  for (const key of keys) {
    saved.set(key, process.env[key])
    process.env[key] = `host-${key}`
  }
  // The exact-match rule is case-sensitive on POSIX, so the lowercase twin survives there. On win32 the
  // `process.env` proxy is case-insensitive: no lowercase twin can even be set (it would overwrite the
  // uppercase entry), and the child's `process.env[lowerKey]` resolves to the uppercase key, which the
  // exact entry removed from the inherited baseline and the explicit `env` overlay then re-set.
  const lowerKey = 'helmx_test_unset_exact'
  const hadLower = Object.hasOwn(process.env, lowerKey)
  const savedLower = process.env[lowerKey]
  if (process.platform !== 'win32') process.env[lowerKey] = 'host-lower'
  try {
    const script = [
      'const keys = [',
      `  '${keys[0]}', '${keys[1]}', '${keys[2]}', '${keys[3]}', '${keys[4]}', '${lowerKey}',`,
      "  'HELMX_TEST_UNSET_OVERLAY', 'PATH',",
      '];',
      'process.stdin.resume();',
      'process.stdin.on("end", () => {',
      '  process.stdout.write(JSON.stringify(Object.fromEntries(keys.map(k => [k, process.env[k] ?? null]))));',
      '});',
    ].join('')
    const handle = await fabric.execution.openPipeProcess('local', {
      command: process.execPath,
      args: ['-e', script],
      cwd: dir,
      env: { HELMX_TEST_UNSET_OVERLAY: 'explicit-wins', HELMX_TEST_UNSET_EXACT: 'explicit-override' },
      unsetEnv: ['HELMX_TEST_UNSET_EXACT', 'HELMX_TEST_UNSET_GLOB_*', 'HELMX_TEST_UNSET_RESHAPED', 'HELMX_TEST_UNSET_KEPT*NOPE'],
    })
    const outPromise = readAll(handle.stdout)
    handle.stdin.end()
    const [exit, outBuf] = await Promise.all([handle.exited, outPromise])
    assert.deepEqual(exit, { exitCode: 0, signal: null })
    const childEnv = JSON.parse(outBuf.toString('utf8')) as Record<string, string | null>
    // Explicit `env` is applied AFTER unsetEnv, so an overlay of an unset key still reaches the child.
    assert.equal(childEnv['HELMX_TEST_UNSET_EXACT'], 'explicit-override')
    assert.equal(childEnv['HELMX_TEST_UNSET_OVERLAY'], 'explicit-wins')
    // Glob and exact removals drop the inherited host values.
    assert.equal(childEnv['HELMX_TEST_UNSET_GLOB_A'], null)
    assert.equal(childEnv['HELMX_TEST_UNSET_GLOB_B'], null)
    assert.equal(childEnv['HELMX_TEST_UNSET_RESHAPED'], null)
    // An entry naming no host key is a no-op, and unrelated inherited variables (PATH) stay intact.
    assert.equal(childEnv['HELMX_TEST_UNSET_KEPT'], `host-${keys[4]}`)
    assert.equal(typeof childEnv['PATH'], 'string')
    assert.equal(
      childEnv[lowerKey],
      process.platform === 'win32' ? 'explicit-override' : 'host-lower',
      'exact entries are case-insensitive only on win32 (where the lowercase lookup resolves to the re-set uppercase key)',
    )
    // Hub-side normalization de-duplicates (order preserved) and collapses an empty list to `undefined`.
    assert.deepEqual(normalizeOpenPipeProcessInput({ command: 'x', cwd: dir, unsetEnv: ['B', 'A', 'B'] }).unsetEnv, ['B', 'A'])
    assert.equal(normalizeOpenPipeProcessInput({ command: 'x', cwd: dir, unsetEnv: [] }).unsetEnv, undefined)
    assert.equal(normalizeOpenPipeProcessInput({ command: 'x', cwd: dir }).unsetEnv, undefined)
  } finally {
    await fabric.dispose()
    for (const key of keys) {
      const value = saved.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    // Only POSIX hosts ever carried the lowercase twin (see above), so only they restore it; on win32
    // deleting `process.env[lowerKey]` would remove the uppercase entry the loop above just restored.
    if (process.platform !== 'win32') {
      if (hadLower && savedLower !== undefined) process.env[lowerKey] = savedLower
      else delete process.env[lowerKey]
    }
    await cleanupDir(dir)
  }
})

test('remote @helmx/node end-to-end: stdio roundtrip, stdin_eof vs exit, backpressure, detachable busy check, and node_pipe_closed on disconnect', async () => {
  const dir = await makeTempDir('helmx-remote-pipe-')
  const nodeId = 'pipe-node-1'
  const token = `${nodeId}:pipe-secret`

  const fabric = createEnvFabric({
    authenticate: (id, t) => id === nodeId && t === token,
  })
  const server = http.createServer()
  const gateways = fabric.control.attach(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const hubUrl = `http://127.0.0.1:${port}`

  let daemon = await createNodeDaemon({
    hubUrl,
    identity: { nodeId, token },
    dataDir: dir,
    reconnectBaseDelayMs: 50,
    reconnectMaxDelayMs: 200,
    log: () => undefined,
  })

  try {
    assert.equal(await daemon.waitUntilRegistered(10_000), true)
    await waitFor(() => fabric.execution.isOnline(nodeId), { timeoutMs: 5_000 })

    // 1. Bidirectional stdio + stdin_eof separation + custom exit code
    {
      const script = [
        'const chunks = [];',
        'process.stdin.on("data", c => chunks.push(c));',
        'process.stdin.on("end", () => {',
        '  const s = Buffer.concat(chunks).toString("utf8");',
        '  process.stdout.write("ECHO:" + s + ":" + process.env.PIPE_ENV_VAR);',
        '  process.stderr.write("STDERR_OK");',
        '  setTimeout(() => process.exit(42), 20);',
        '});',
      ].join('')
      const handle = await fabric.execution.openPipeProcess(nodeId, {
        command: process.execPath,
        args: ['-e', script],
        cwd: dir,
        env: { PIPE_ENV_VAR: 'from-hub' },
      })
      const outPromise = readAll(handle.stdout)
      const errPromise = readAll(handle.stderr)

      handle.stdin.write('part1-')
      handle.stdin.end('跨节点中文')

      const [exit, outBuf, errBuf] = await Promise.all([handle.exited, outPromise, errPromise])
      assert.deepEqual(exit, { exitCode: 42, signal: null })
      assert.equal(outBuf.toString('utf8'), 'ECHO:part1-跨节点中文:from-hub')
      assert.equal(errBuf.toString('utf8'), 'STDERR_OK')
    }

    // 1b. unsetEnv travels the NodePipeOpenInput wire and is applied on the node before the env overlay
    {
      const hostKey = 'HELMX_TEST_REMOTE_UNSET_HOST'
      const globKey = 'HELMX_TEST_REMOTE_UNSET_GLOB_X'
      const savedHost = process.env[hostKey]
      const savedGlob = process.env[globKey]
      process.env[hostKey] = 'inherited-host'
      process.env[globKey] = 'inherited-glob'
      try {
        const script = [
          'process.stdin.resume();',
          'process.stdin.on("end", () => {',
          '  const pick = k => process.env[k] ?? null;',
          '  process.stdout.write(JSON.stringify({',
          `    host: pick(${JSON.stringify(hostKey)}),`,
          `    glob: pick(${JSON.stringify(globKey)}),`,
          '    overlay: pick("HELMX_TEST_REMOTE_UNSET_OVERLAY"),',
          '    reshaped: pick("HELMX_TEST_REMOTE_UNSET_RESHAPED"),',
          '  }));',
          '});',
        ].join('')
        const handle = await fabric.execution.openPipeProcess(nodeId, {
          command: process.execPath,
          args: ['-e', script],
          cwd: dir,
          env: { HELMX_TEST_REMOTE_UNSET_OVERLAY: 'explicit-wins' },
          unsetEnv: [hostKey, 'HELMX_TEST_REMOTE_UNSET_GLOB_*', 'HELMX_TEST_REMOTE_UNSET_RESHAPED'],
        })
        const outPromise = readAll(handle.stdout)
        handle.stdin.end()
        const [exit, outBuf] = await Promise.all([handle.exited, outPromise])
        assert.deepEqual(exit, { exitCode: 0, signal: null })
        assert.deepEqual(JSON.parse(outBuf.toString('utf8')), {
          host: null,
          glob: null,
          overlay: 'explicit-wins',
          reshaped: null,
        })
      } finally {
        if (savedHost === undefined) delete process.env[hostKey]
        else process.env[hostKey] = savedHost
        if (savedGlob === undefined) delete process.env[globKey]
        else process.env[globKey] = savedGlob
      }
    }

    // 2. Bidirectional backpressure (> 1 MiB stdout with consumer pause/resume + > 512 KiB stdin)
    {
      const payloadSize = 1024 * 1024 + 777 // > 1 MiB (exceeds 256 KiB HWM & frame cap)
      const inputPayload = Buffer.allocUnsafe(600 * 1024)
      for (let i = 0; i < inputPayload.length; i++) inputPayload[i] = (i * 7 + 3) & 0xff

      const script = [
        'const chunks = [];',
        'process.stdin.on("data", c => chunks.push(c));',
        'process.stdin.on("end", () => {',
        '  const received = Buffer.concat(chunks);',
        `  const out = Buffer.alloc(${payloadSize});`,
        '  for (let i = 0; i < out.length; i++) out[i] = (i * 13 + received[i % received.length]) & 0xff;',
        '  let off = 0;',
        '  function pump() {',
        '    while (off < out.length) {',
        '      const next = Math.min(off + 65536, out.length);',
        '      const ok = process.stdout.write(out.subarray(off, next));',
        '      off = next;',
        '      if (!ok) { process.stdout.once("drain", pump); return; }',
        '    }',
        '    process.stdout.end();',
        '  }',
        '  pump();',
        '});',
      ].join('')

      const handle = await fabric.execution.openPipeProcess(nodeId, {
        command: process.execPath,
        args: ['-e', script],
        cwd: dir,
      })

      // Pause stdout initially to exercise backpressure on Hub + Node WS streams
      handle.stdout.pause()
      const receivedChunks: Buffer[] = []
      const stdoutEnded = deferred<void>()
      handle.stdout.on('data', (chunk: Buffer) => receivedChunks.push(chunk))
      handle.stdout.once('end', () => stdoutEnded.resolve())

      // Write 600 KiB to stdin respecting Writable backpressure
      let written = 0
      while (written < inputPayload.length) {
        const end = Math.min(written + 64 * 1024, inputPayload.length)
        const ok = handle.stdin.write(inputPayload.subarray(written, end))
        written = end
        if (!ok) {
          await new Promise<void>((resolve) => handle.stdin.once('drain', resolve))
        }
      }
      handle.stdin.end()

      // Hold stdout paused briefly so Node hits WS highWaterMark, then resume
      await new Promise((r) => setTimeout(r, 80))
      handle.stdout.resume()

      const [exit] = await Promise.all([handle.exited, stdoutEnded.promise])
      assert.deepEqual(exit, { exitCode: 0, signal: null })
      const actual = Buffer.concat(receivedChunks)
      assert.equal(actual.length, payloadSize)
      for (let i = 0; i < payloadSize; i += 997) {
        const expectedByte = (i * 13 + inputPayload[i % inputPayload.length]!) & 0xff
        assert.equal(actual[i], expectedByte, `byte mismatch at offset ${i}`)
      }
    }

    // 3. detachable: true vs blocking hasBlockingPipes
    {
      const detachableHandle = await fabric.execution.openPipeProcess(nodeId, {
        command: process.execPath,
        args: ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000)'],
        cwd: dir,
        detachable: true,
      })
      assert.equal(fabric.control.hasBlockingPipes(nodeId), false, 'detachable pipe must NOT count as blocking')

      const blockingHandle = await fabric.execution.openPipeProcess(nodeId, {
        command: process.execPath,
        args: ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000)'],
        cwd: dir,
        detachable: false,
      })
      assert.equal(fabric.control.hasBlockingPipes(nodeId), true, 'non-detachable pipe MUST count as blocking')

      blockingHandle.close()
      await blockingHandle.exited
      await waitFor(() => !fabric.control.hasBlockingPipes(nodeId), { timeoutMs: 5_000 })
      assert.equal(fabric.control.hasBlockingPipes(nodeId), false)

      detachableHandle.close()
      await detachableHandle.exited
      await waitFor(() => testRegistryOf(fabric).debugPipeCounts().active === 0, { timeoutMs: 5_000 })
    }

    // 4. Remote spawn error surfaces explicitly via `0x06 exit { spawnError }`
    {
      const handle = await fabric.execution.openPipeProcess(nodeId, {
        command: 'helmx-definitely-nonexistent-remote-binary-xyz',
        cwd: dir,
      })
      await assert.rejects(
        handle.exited,
        (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_spawn_failed',
      )
    }

    // 5. Abnormal disconnect while process is running -> rejects with `node_pipe_closed` (never clean EOF)
    {
      const running = await fabric.execution.openPipeProcess(nodeId, {
        command: process.execPath,
        args: ['-e', 'process.stdout.write("alive\\n"); setInterval(() => {}, 1000)'],
        cwd: dir,
      })
      const firstChunk = deferred<string>()
      running.stdout.once('data', (c: Buffer) => firstChunk.resolve(c.toString('utf8')))
      assert.equal(await firstChunk.promise, 'alive\n')

      let sawCleanEnd = false
      running.stdout.once('end', () => {
        sawCleanEnd = true
      })

      // Sever the node connection abruptly
      fabric.control.disconnect(nodeId)

      await assert.rejects(
        running.exited,
        (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_closed',
      )
      assert.equal(sawCleanEnd, false, 'transport disconnect must never masquerade as clean stdout EOF')
      assert.deepEqual(testRegistryOf(fabric).debugPipeCounts(), { pending: 0, active: 0, blocking: 0 })
    }
  } finally {
    await daemon.close()
    await gateways.close()
    await fabric.dispose()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await cleanupDir(dir)
  }
})

test('PipeTable: tracks blocking vs detachable and finalize destroys active streams with node_pipe_closed', async () => {
  const { PipeTable } = await import('../src/pipe-table.js')
  const table = new PipeTable()
  const streamA = new PassThrough()
  const streamB = new PassThrough()

  let errorA: Error | undefined
  let errorB: Error | undefined
  streamA.once('error', (err) => { errorA = err })
  streamB.once('error', (err) => { errorB = err })

  table.activate('p-det', 'node-x', true, streamA)
  assert.equal(table.hasBlockingForNode('node-x'), false)
  assert.deepEqual(table.counts(), { pending: 0, active: 1, blocking: 0 })

  table.activate('p-blk', 'node-x', false, streamB)
  assert.equal(table.hasBlockingForNode('node-x'), true)
  assert.deepEqual(table.counts(), { pending: 0, active: 2, blocking: 1 })

  table.finalize((id) => id === 'node-x', {
    pending: (id, pipeId) => new HelmxError('node_offline', `pending ${id}/${pipeId}`, 409),
    active: (id, pipeId) => new HelmxError('node_pipe_closed', `closed ${id}/${pipeId}`, 409),
  })

  await new Promise((r) => setImmediate(r))
  assert.ok(errorA instanceof HelmxError && errorA.code === 'node_pipe_closed')
  assert.ok(errorB instanceof HelmxError && errorB.code === 'node_pipe_closed')
  assert.deepEqual(table.counts(), { pending: 0, active: 0, blocking: 0 })
})

test('createRemotePipeHandle: detaching stdout error listener inside stdin error callback triggers zero unhandled error and never fakes end', async () => {
  const { createRemotePipeHandle } = await import('../src/remote-pipe.js')
  const duplex = new PassThrough()
  const handle = createRemotePipeHandle({
    pipeId: 'pipe-toctou',
    nodeId: 'remote-node',
    duplex,
  })

  const stdinErrors: Error[] = []
  let sawCleanEnd = false
  let sawUncaught: unknown

  const onUncaught = (err: unknown): void => {
    sawUncaught = err
  }
  process.on('uncaughtException', onUncaught)

  try {
    const onStdoutError = (): void => undefined
    const onStderrError = (): void => undefined
    const onStdinError = (err: Error): void => {
      stdinErrors.push(err)
      // Simulate multi-stream caller (e.g. AcpJsonRpcTransport.failAndClose) detaching sibling
      // error listeners while stdout/stderr `emitErrorNT` callbacks are already queued on nextTick.
      handle.stdout.off('error', onStdoutError)
      handle.stderr.off('error', onStderrError)
    }

    handle.stdin.on('error', onStdinError)
    handle.stdout.on('error', onStdoutError)
    handle.stderr.on('error', onStderrError)
    handle.stdout.once('end', () => {
      sawCleanEnd = true
    })

    // Trigger abnormal transport disconnect before any EXIT frame.
    duplex.destroy(new Error('websocket dropped'))

    await assert.rejects(
      handle.exited,
      (err: unknown) => err instanceof HelmxError && err.code === 'node_pipe_closed',
    )
    // Flush nextTick + immediate queues so any queued emitErrorNT fires inside the test window.
    await new Promise((r) => setImmediate(r))

    assert.equal(sawUncaught, undefined, `unexpected uncaughtException: ${String(sawUncaught)}`)
    assert.equal(stdinErrors.length, 1)
    assert.ok(stdinErrors[0] instanceof HelmxError && stdinErrors[0].code === 'node_pipe_closed')
    assert.equal(sawCleanEnd, false, 'abnormal transport disconnect must never emit clean stdout end')
  } finally {
    process.off('uncaughtException', onUncaught)
  }
})

test('envfabric public pipe framing re-exports: roundtrip 6 frame types, 256 KiB chunking, and protocol violation rejections', () => {
  const isProtocolError = (err: unknown): boolean => err instanceof HelmxError && err.code === 'node_pipe_protocol_error'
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
  const decoded = decoder.push(Buffer.concat(inputs.map((item) => encodePipeFrame(item.type, item.payload))))
  assert.equal(decoder.hasIncompleteFrame(), false)
  assert.equal(decoded.length, inputs.length)
  for (let i = 0; i < inputs.length; i++) {
    assert.equal(decoded[i]!.type, inputs[i]!.type)
    assert.deepEqual(decoded[i]!.payload, inputs[i]!.payload)
  }

  const totalBytes = NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES * 2 + 123
  const data = Buffer.allocUnsafe(totalBytes)
  for (let i = 0; i < totalBytes; i++) data[i] = i & 0xff
  const frames = encodePipeFramesChunked(NODE_PIPE_FRAME.STDOUT, data)
  assert.equal(frames.length, 3)
  assert.equal(frames[0]!.length, NODE_PIPE_FRAME_HEADER_BYTES + NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES)
  assert.equal(frames[2]!.length, NODE_PIPE_FRAME_HEADER_BYTES + 123)
  assert.deepEqual(Buffer.concat(new PipeFrameDecoder().push(Buffer.concat(frames)).map((f) => f.payload)), data)

  assert.throws(() => encodePipeFrame(NODE_PIPE_FRAME.STDIN, Buffer.alloc(NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES + 1)), isProtocolError)
  assert.throws(() => encodePipeFrame(0x09 as never, Buffer.alloc(0)), isProtocolError)
  assert.throws(() => encodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF, Buffer.from('x')), isProtocolError)
  const badHeader = Buffer.from([NODE_PIPE_FRAME.STDOUT, 0, 0, 0, 0])
  badHeader.writeUInt32BE(NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES + 1, 1)
  assert.throws(() => new PipeFrameDecoder().push(badHeader), isProtocolError)
})

test('attachNodePipeGateway emits RFC 6455 ping keepalive strictly after { type: ok } auth while pipe is idle', async () => {
  const server = http.createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as import('node:net').AddressInfo
  const wsUrl = `ws://127.0.0.1:${addr.port}`
  const registry = new NodeRegistry({ authenticate: () => true })
  const gateway = attachNodePipeGateway(server, {
    registry,
    helloTimeoutMs: 5_000,
    keepaliveIntervalMs: 30,
    keepaliveMaxMissedPongs: 3,
  })
  const nodeToken = 'tok'
  try {
    let capturedPipeId = ''
    await registerFakeNode(registry, 'keepalive-node', {
      pipeProcess: true,
      nodePipeOpen: async (input) => {
        capturedPipeId = input.pipeId
        return { ok: true, value: null }
      },
    })

    // 1. Unauthenticated pipe WS must NOT receive keepalive pings before hello auth.
    const unauthedWs = new WebSocket(`${wsUrl}/ws/node-pipe`)
    let preAuthPings = 0
    unauthedWs.on('ping', () => {
      preAuthPings += 1
    })
    await new Promise<void>((resolve, reject) => {
      unauthedWs.once('open', () => resolve())
      unauthedWs.once('error', reject)
    })
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(preAuthPings, 0, 'unauthenticated pipe socket must not receive keepalive pings')
    unauthedWs.close()

    // 2. Authenticated idle pipe WS receives periodic RFC 6455 pings without polluting data frames.
    const openPromise = registry.openPipeProcess('keepalive-node', { command: 'cat', cwd: '/' })
    await waitFor(() => capturedPipeId !== '', { timeoutMs: 3_000 })

    const authedWs = new WebSocket(`${wsUrl}/ws/node-pipe`)
    let postAuthPings = 0
    let authed = false
    authedWs.on('ping', () => {
      if (authed) postAuthPings += 1
    })
    await new Promise<void>((resolve, reject) => {
      authedWs.once('open', () => resolve())
      authedWs.once('error', reject)
    })
    const okMsg = new Promise<string>((resolve) => authedWs.once('message', (raw) => resolve(raw.toString())))
    authedWs.send(JSON.stringify({ pipeId: capturedPipeId, nodeId: 'keepalive-node', token: nodeToken }))
    assert.deepEqual(JSON.parse(await okMsg), { type: 'ok' })
    authed = true

    const handle = await openPromise
    await waitFor(() => postAuthPings >= 2, { timeoutMs: 2_000 })
    assert.ok(postAuthPings >= 2, `expected >= 2 RFC 6455 pings on idle pipe, got ${postAuthPings}`)

    handle.close()
    authedWs.close()
    await assert.rejects(handle.exited).catch(() => undefined)
  } finally {
    await gateway.close()
    await registry.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
