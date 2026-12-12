/**
 * Integration tests for cross-node process usage snapshot RPC (real Hub WS gateway + real @helmx/node daemon).
 *
 * Coverage:
 * - Once real daemon (node-b) registers, fabric.inspectPathUsage performs a real node-side scan via
 *   envPathUsage RPC: a local child process whose cwd is the target directory hits its pid (returned
 *   over real /ws/node birpc); re-scanning after exit is clean; trailing-slash argument normalizes
 *   to match echoed path;
 * - Forged legacy daemon without envPathUsage (raw WS + createBirpc register omitting the method) ->
 *   fabric throws explicit path_usage_not_supported (501, never falls back to local scan, never falsely
 *   reports 0 busy processes);
 * - Unregistered node -> node_offline (409); invalid argument -> validation_error (pre-RPC);
 * - Strict snapshot boundary validation (malformed payloads returned over real RPC): mismatched echoed
 *   path, contradictory truncated flag, non-strict-boolean ok, duplicate PID, invalid error envelope all
 *   reject explicitly with node_path_usage_failed (no fallback TypeError); valid ok:false passes error
 *   code through;
 * - Platform contract: real /proc exists only on Linux; on non-Linux platforms this file neither fails
 *   wholesale nor skips silently -- it explicitly asserts path_usage_not_supported.
 *   In non-root environments where EACCES occurs (cross-uid or non-dumpable e.g. systemd --user):
 *   unobservable count increases (structural blind spot, does not make complete=false); usage hits
 *   (same-uid child process) remain unaffected; complete asserts boolean and fail-closed diagnostics.
 */

import { test, describe, it, beforeAll, afterAll } from 'vitest'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { createBirpc } from 'birpc'
import type { NodeRegisterInput, NodeRegisterResult } from '@helmx/protocol'
import { HelmxError } from '@helmx/protocol'
import { createEnvFabric, type EnvFabric, type HubConnectionLocal } from '../src/index.js'
import { createNodeDaemon, type NodeDaemon, type NodeIdentity } from '@helmx/node'
import type { CleanupRegistrar } from '@helmx/test-kit/node'
import { isHelmx, startFabricHub } from './helpers/envfabric-fixtures.js'

let rootDir: string

beforeAll(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'helmx-pathusage-rpc-'))
})

afterAll(() => {
  rmSync(rootDir, { recursive: true, force: true })
})

/** Asserts explicit not-supported rejection on non-Linux platforms (never fakes success or silently skips). */
function assertNotSupportedOnNonLinux(err: unknown): boolean {
  assert.ok(err instanceof HelmxError, `expected HelmxError (got ${String(err)})`)
  assert.equal(err.code, 'path_usage_not_supported', 'non-Linux platforms must reject explicitly with not_supported')
  assert.equal(err.status, 501)
  return true
}

const startHub = () =>
  startFabricHub({ authenticate: (nodeId, token) => nodeId === 'node-b' && token === 'node-b:secret-b' })

async function startDaemon(url: string, dataDir: string): Promise<NodeDaemon> {
  const identity: NodeIdentity = { nodeId: 'node-b', token: 'node-b:secret-b' }
  return createNodeDaemon({
    hubUrl: url,
    identity,
    dataDir,
    reconnectBaseDelayMs: 100,
    reconnectMaxDelayMs: 800,
    log: () => undefined,
  })
}

/** Spawns a long-lived child with cwd=target (holds directory busy; visible via /proc on same host). */
function holdProcess(target: string): { pid: number; stop: () => Promise<void> } {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { cwd: target, stdio: 'ignore' })
  const pid = child.pid!
  return {
    pid,
    stop: () =>
      new Promise<void>((resolve) => {
        child.once('exit', () => resolve())
        child.kill('SIGKILL')
      }),
  }
}

test('real daemon: envPathUsage scans on the node side via WS RPC', async () => {
  const hub = await startHub()
  const dataDir = join(rootDir, 'node-data')
  mkdirSync(dataDir, { recursive: true })
  const target = join(rootDir, 'wt')
  mkdirSync(target, { recursive: true })
  try {
    const daemon = await startDaemon(hub.baseUrl, dataDir)
    assert.ok(await daemon.waitUntilRegistered(), 'daemon should register successfully')
    try {
      if (process.platform !== 'linux') {
        // Non-Linux: node-side scan reports unsupported explicitly rather than failing the whole suite.
        await assert.rejects(
          () => hub.fabric.execution.inspectPathUsage('node-b', target),
          (err: unknown) => assertNotSupportedOnNonLinux(err),
        )
        return
      }
      const holder = holdProcess(target)
      try {
        const usage = await hub.fabric.execution.inspectPathUsage('node-b', target)
        assert.equal(usage.path, target, 'snapshot should echo the target path')
        const hit = usage.processes.find((p) => p.pid === holder.pid)
        assert.ok(hit, `should detect busy process ${holder.pid} via real RPC: ${JSON.stringify(usage.processes)}`)
        assert.equal(hit!.source, 'cwd')
        assert.equal(hit!.path, target)
        assert.ok(!('cmdline' in hit!), 'snapshot must not include cmdline')
        // Completeness does not assume root: incomplete scans must include fail-closed diagnostics.
        assert.equal(typeof usage.complete, 'boolean')
        if (usage.complete !== true) {
          assert.ok(usage.diagnostics.length > 0, 'complete=false must carry incompleteness diagnostics')
        }
        // Trailing slash: after normalizing argument, snapshot still echoes matching path (same dir).
        const normalizedEcho = await hub.fabric.execution.inspectPathUsage('node-b', `${target}/`)
        assert.equal(normalizedEcho.path, target.replace(/\/+$/, '') || target)
      } finally {
        await holder.stop()
      }
      const after = await hub.fabric.execution.inspectPathUsage('node-b', target)
      assert.equal(after.processes.some((p) => p.pid === holder.pid), false, 'exited process leaves no stale entry')
    } finally {
      await daemon.close()
    }
  } finally {
    await hub.close()
  }
})

/** Fake node (raw WS + createBirpc): injects custom envPathUsage handler (undefined simulates legacy daemon). */
async function startFakeNode(
  fabric: ReturnType<typeof createEnvFabric>,
  server: http.Server,
  envPathUsage: ((input: { path: string }) => Promise<unknown>) | undefined,
  options?: { platform?: string },
) {
  const address = server.address() as { port: number }
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws/node?nodeId=node-old`)
  await new Promise<void>((resolve) => ws.once('open', () => resolve()))
  const local: Record<string, unknown> = {
    onEnvExecOutput: () => undefined,
    onIpcEvent: () => undefined,
    onIpcClosed: () => undefined,
    ...(envPathUsage !== undefined ? { envPathUsage } : {}),
  }
  const rpc = createBirpc<
    {
      register(input: NodeRegisterInput): Promise<NodeRegisterResult>
      heartbeat(nodeId: string): Promise<boolean>
      envPathUsage?(input: { path: string }): Promise<unknown>
    },
    HubConnectionLocal
  >(local as never, {
    post: (data) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data))
    },
    on: (cb) => {
      ws.on('message', (raw) => {
        try {
          cb(JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8')) as never)
        } catch {
          /* ignore non-JSON */
        }
      })
    },
    serialize: (d) => d,
    deserialize: (d) => d as never,
    timeout: 10_000,
  })
  // The fake daemon models a Linux node with /proc (it echoes POSIX snapshots); tests opt into other
  // platform facts explicitly instead of inheriting the Hub host platform.
  const platform = options !== undefined && 'platform' in options ? options.platform : 'linux'
  return {
    rpc,
    register: () =>
      rpc.register({
        nodeId: 'node-old',
        token: 'node-old:secret',
        hostname: 'fake-node',
        platform: platform ?? '',
      }),
    close: () => {
      rpc.$close()
      ws.close()
    },
  }
}

async function startHubWithFakeNode(
  t: CleanupRegistrar,
  envPathUsage: ((input: { path: string }) => Promise<unknown>) | undefined,
  options?: { platform?: string },
) {
  const hub = await startFabricHub({
    authenticate: (nodeId, token) => nodeId === 'node-old' && token === 'node-old:secret',
  })
  const node = await startFakeNode(hub.fabric, hub.server, envPathUsage, options)
  const outcome = await node.register()
  assert.equal(outcome.ok, true, `fake node registration should succeed: ${JSON.stringify(outcome)}`)
  t.onTestFinished(async () => {
    node.close()
    await hub.close()
  })
  return { fabric: hub.fabric }
}

/** Asserts node_path_usage_failed (invalid snapshot/envelope) and returns the error for extra checks. */
async function expectSnapshotRejected(
  fabric: EnvFabric,
  path = '/wt',
): Promise<HelmxError> {
  let caught: unknown
  await assert.rejects(
    () => fabric.execution.inspectPathUsage('node-old', path),
    (err: unknown) => {
      caught = err
      assert.ok(err instanceof HelmxError, `expected explicit HelmxError (got ${String(err)})`)
      assert.equal((err as HelmxError).code, 'node_path_usage_failed', 'invalid snapshot/envelope must fail explicitly without TypeError')
      return true
    },
  )
  return caught as HelmxError
}

describe('legacy daemon / offline node / argument validation (fails explicitly without local fallback)', () => {
  it('legacy daemon lacking envPathUsage returns path_usage_not_supported (501)', async (t) => {
    const hub = await startHubWithFakeNode(t, undefined)
    await assert.rejects(() => hub.fabric.execution.inspectPathUsage('node-old', '/wt'), isHelmx('path_usage_not_supported', 501))
  })

  it('unregistered node throws node_offline (409)', async (t) => {
    const fabric = createEnvFabric({})
    t.onTestFinished(() => fabric.dispose())
    await assert.rejects(() => fabric.execution.inspectPathUsage('node-gone', '/wt'), isHelmx('node_offline'))
  })

  it('invalid remote path throws validation_error pre-RPC (same rules for local and remote)', async (t) => {
    for (const platform of ['linux', 'win32', undefined]) {
      let rpcCalls = 0
      const hub = await startHubWithFakeNode(
        t,
        async () => {
          rpcCalls += 1
          return { ok: true, value: { path: '/wt', processes: [], matchedTotal: 0, processesTruncated: false, complete: true, diagnostics: [] } }
        },
        { platform },
      )
      for (const bad of ['relative/x', '/a\u0000b', '/a/../b']) {
        await assert.rejects(() => hub.fabric.execution.inspectPathUsage('node-old', bad), isHelmx('validation_error', 400))
      }
      assert.equal(rpcCalls, 0, 'validation must reject before any RPC call')
    }
  })

  it('local Hub on a non-Linux platform still validates input first, then rejects not_supported', async (t) => {
    const fabric = createEnvFabric({ hubPlatform: () => 'win32' })
    t.onTestFinished(() => fabric.dispose())
    await assert.rejects(() => fabric.execution.inspectPathUsage('local', 'relative/x'), isHelmx('validation_error', 400))
    for (const supported of ['/wt', 'C:\\workspace\\wt']) {
      await assert.rejects(() => fabric.execution.inspectPathUsage('local', supported), isHelmx('path_usage_not_supported', 501))
    }
  })
})

describe('strict validation of node snapshots/envelopes (malformed payloads over real RPC)', () => {
  it.for([
    {
      label: 'snapshot path mismatch',
      payloads: [() => ({ ok: true, value: { path: '/other/dir', processes: [], matchedTotal: 0, processesTruncated: false, complete: true, diagnostics: [] } })],
      match: /path/,
    },
    {
      label: 'contradictory counts (truncated=true with matchedTotal=0)',
      payloads: [(i: { path: string }) => ({ ok: true, value: { path: i.path, processes: [], matchedTotal: 0, processesTruncated: true, complete: true, diagnostics: [] } })],
      match: /processesTruncated|matchedTotal/,
    },
    {
      label: 'invalid unobservable value (negative / non-integer)',
      payloads: [-1, 1.5, '3'].map((bad) => (i: { path: string }) => ({ ok: true, value: { path: i.path, processes: [], matchedTotal: 0, processesTruncated: false, complete: true, unobservable: bad, diagnostics: [] } })),
      match: /unobservable/,
    },
    {
      label: 'non-strict-boolean ok (ok:1 / missing ok)',
      payloads: [{ ok: 1, value: null }, { value: null }, [1, 2]].map((p) => () => p),
      match: /ok|envelope/,
    },
    {
      label: 'duplicate PID entries',
      payloads: [(i: { path: string }) => ({
        ok: true,
        value: {
          path: i.path,
          processes: [{ pid: 42, source: 'cwd', path: i.path }, { pid: 42, source: 'fd', path: `${i.path}/f` }],
          matchedTotal: 2,
          processesTruncated: false,
          complete: true,
          diagnostics: [],
        },
      })],
      match: /duplicate/,
    },
    {
      label: 'failed branch missing valid code/message error envelope',
      payloads: [undefined, { code: 'x' }, { message: 'm' }, 'text'].map((badError) => () => ({ ok: false, error: badError })),
      match: /envelope|code/,
    },
  ])('rejects malformed payload: $label', async ({ payloads, match }, t) => {
    for (const makePayload of payloads) {
      const hub = await startHubWithFakeNode(t, async (input) => makePayload(input))
      const err = await expectSnapshotRejected(hub.fabric, '/wt')
      assert.match(err.message, match)
    }
  })

  it('omitted unobservable defaults to 0 (legacy nodes rejecting all reads already set complete=false); valid counts pass through', async (t) => {
    const hub = await startHubWithFakeNode(t, async (input) => ({
      ok: true,
      value: { path: input.path, processes: [], matchedTotal: 0, processesTruncated: false, complete: true, diagnostics: [] },
    }))
    const usage1 = await hub.fabric.execution.inspectPathUsage('node-old', '/wt')
    assert.equal(usage1.unobservable, 0, 'missing field defaults to 0')
    assert.equal(usage1.complete, true)

    const hub2 = await startHubWithFakeNode(t, async (input) => ({
      ok: true,
      value: {
        path: input.path,
        processes: [],
        matchedTotal: 0,
        processesTruncated: false,
        complete: true,
        unobservable: 7,
        diagnostics: ['pid 1 (uid 0): cross-user read cwd denied (EACCES), unobservable (excluded from completeness check)'],
      },
    }))
    const usage2 = await hub2.fabric.execution.inspectPathUsage('node-old', '/wt')
    assert.equal(usage2.unobservable, 7, 'valid blind-spot counter passes through')
    assert.equal(usage2.complete, true)
    assert.ok(usage2.diagnostics.some((d) => d.includes('unobservable')))
  })

  it('valid ok:false preserves error classification (node_path_usage_failed retains node code)', async (t) => {
    const hub = await startHubWithFakeNode(t, async () => ({
      ok: false,
      error: { code: 'permission_denied', message: 'no access to /proc/1/fd' },
    }))
    await assert.rejects(
      () => hub.fabric.execution.inspectPathUsage('node-old', '/wt'),
      (err: unknown) =>
        isHelmx('node_path_usage_failed')(err) &&
        ((err as HelmxError).details as { code?: string })?.code === 'permission_denied',
    )
  })

  it('remote ok:false not_supported maps to 501 path_usage_not_supported (not 502 node_path_usage_failed)', async (t) => {
    const hub = await startHubWithFakeNode(
      t,
      async () => ({ ok: false, error: { code: 'not_supported', message: 'platform unsupported' } }),
      { platform: 'linux' },
    )
    await assert.rejects(() => hub.fabric.execution.inspectPathUsage('node-old', '/wt'), isHelmx('path_usage_not_supported', 501))
  })

  it('remote node with platform=undefined rejects Windows paths pre-RPC as 501 path_usage_not_supported while still validating relative paths as 400', async (t) => {
    let rpcCalls = 0
    const hub = await startHubWithFakeNode(
      t,
      async () => {
        rpcCalls += 1
        return { ok: true, value: { path: '/wt', processes: [], matchedTotal: 0, processesTruncated: false, complete: true, diagnostics: [] } }
      },
      { platform: undefined },
    )
    await assert.rejects(() => hub.fabric.execution.inspectPathUsage('node-old', 'D:\\Users\\demo\\wt'), isHelmx('path_usage_not_supported', 501))
    await assert.rejects(() => hub.fabric.execution.inspectPathUsage('node-old', 'relative/x'), isHelmx('validation_error', 400))
    assert.equal(rpcCalls, 0, 'both rejections must occur pre-RPC')
  })
})
