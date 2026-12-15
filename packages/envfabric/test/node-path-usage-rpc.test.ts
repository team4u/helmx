import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, test } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import { useTempDir, type CleanupRegistrar } from '@helmx/test-kit/node'
import {
  connectRawBirpcNode,
  createTestFabric,
  detailsOf,
  isHelmx,
  startFabricHub,
  startRealDaemon,
} from './helpers/envfabric-fixtures.js'

function holdProcess(target: string): { pid: number; stop: () => Promise<void> } {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { cwd: target, stdio: 'ignore' })
  return {
    pid: child.pid!,
    stop: () => new Promise<void>((resolve) => { child.once('exit', () => resolve()); child.kill('SIGKILL') }),
  }
}

async function startHubWithFakeNode(
  t: CleanupRegistrar,
  envPathUsage: ((input: { path: string }) => Promise<unknown>) | undefined,
  options?: { platform?: string },
) {
  const hub = await startFabricHub({
    t,
    authenticate: (nodeId, token) => nodeId === 'node-old' && token === 'node-old:secret',
  })
  const peer = await connectRawBirpcNode(t, hub.wsUrl, {
    nodeId: 'node-old',
    secret: 'secret',
    ...(options && 'platform' in options ? { platform: options.platform } : {}),
    ...(envPathUsage !== undefined ? { handlers: { envPathUsage: envPathUsage as never } } : {}),
  })
  assert.equal(peer.reg.ok, true)
  return { fabric: hub.fabric }
}

const okSnapshot = (path: string, extra: Record<string, unknown> = {}) => ({
  ok: true,
  value: { path, processes: [], matchedTotal: 0, processesTruncated: false, complete: true, diagnostics: [], ...extra },
})

test('real daemon: envPathUsage scans on the node side via WS RPC', async (t) => {
  const rootDir = useTempDir(t, 'helmx-pathusage-rpc-')
  const target = join(rootDir, 'wt')
  mkdirSync(target, { recursive: true })
  const hub = await startFabricHub({
    t,
    authenticate: (nodeId, token) => nodeId === 'node-b' && token === 'node-b:secret-b',
  })
  await startRealDaemon(t, hub.baseUrl, 'node-b', 'secret-b')

  if (process.platform !== 'linux') {
    await assert.rejects(() => hub.fabric.execution.inspectPathUsage('node-b', target), isHelmx('path_usage_not_supported', 501))
    return
  }
  const holder = holdProcess(target)
  try {
    const usage = await hub.fabric.execution.inspectPathUsage('node-b', target)
    assert.equal(usage.path, target)
    const hit = usage.processes.find((p) => p.pid === holder.pid)
    assert.ok(hit)
    assert.equal(hit.source, 'cwd')
    assert.equal(hit.path, target)
    assert.equal('cmdline' in hit, false)
    assert.equal(typeof usage.complete, 'boolean')
    if (usage.complete !== true) assert.ok(usage.diagnostics.length > 0)
    const normalizedEcho = await hub.fabric.execution.inspectPathUsage('node-b', `${target}/`)
    assert.equal(normalizedEcho.path, target.replace(/\/+$/, '') || target)
  } finally {
    await holder.stop()
  }
  const after = await hub.fabric.execution.inspectPathUsage('node-b', target)
  assert.equal(after.processes.some((p) => p.pid === holder.pid), false)
})

describe('legacy daemon / offline node / argument validation (fails explicitly without local fallback)', () => {
  it('legacy daemon lacking envPathUsage returns 501; unregistered node throws 409', async (t) => {
    const hub = await startHubWithFakeNode(t, undefined)
    await assert.rejects(() => hub.fabric.execution.inspectPathUsage('node-old', '/wt'), isHelmx('path_usage_not_supported', 501))
    const fabric = createTestFabric(t)
    await assert.rejects(() => fabric.execution.inspectPathUsage('node-gone', '/wt'), isHelmx('node_offline'))
  })

  it('invalid remote path throws validation_error pre-RPC across platforms; platform=undefined rejects Windows paths as 501 pre-RPC', async (t) => {
    for (const platform of ['linux', 'win32', undefined]) {
      let rpcCalls = 0
      const hub = await startHubWithFakeNode(t, async () => { rpcCalls += 1; return okSnapshot('/wt') }, { platform })
      for (const bad of ['relative/x', '/a\u0000b', '/a/../b']) {
        await assert.rejects(() => hub.fabric.execution.inspectPathUsage('node-old', bad), isHelmx('validation_error', 400))
      }
      if (platform === undefined) {
        await assert.rejects(() => hub.fabric.execution.inspectPathUsage('node-old', 'D:\\Users\\demo\\wt'), isHelmx('path_usage_not_supported', 501))
      }
      assert.equal(rpcCalls, 0)
    }
  })

  it('local Hub on a non-Linux platform still validates input first, then rejects not_supported', async (t) => {
    const fabric = createTestFabric(t, { hubPlatform: () => 'win32' })
    await assert.rejects(() => fabric.execution.inspectPathUsage('local', 'relative/x'), isHelmx('validation_error', 400))
    for (const supported of ['/wt', 'C:\\workspace\\wt']) {
      await assert.rejects(() => fabric.execution.inspectPathUsage('local', supported), isHelmx('path_usage_not_supported', 501))
    }
  })
})

describe('strict validation of node snapshots/envelopes (malformed payloads over real RPC)', () => {
  it.for([
    { label: 'snapshot path mismatch', payloads: [() => okSnapshot('/other/dir')], match: /path/ },
    { label: 'contradictory counts (truncated=true with matchedTotal=0)', payloads: [(i: { path: string }) => okSnapshot(i.path, { processesTruncated: true })], match: /processesTruncated|matchedTotal/ },
    { label: 'invalid unobservable value', payloads: [-1, 1.5, '3'].map((bad) => (i: { path: string }) => okSnapshot(i.path, { unobservable: bad })), match: /unobservable/ },
    { label: 'non-strict-boolean ok', payloads: [{ ok: 1, value: null }, { value: null }, [1, 2]].map((p) => () => p), match: /ok|envelope/ },
    {
      label: 'duplicate PID entries',
      payloads: [(i: { path: string }) => okSnapshot(i.path, {
        processes: [{ pid: 42, source: 'cwd', path: i.path }, { pid: 42, source: 'fd', path: `${i.path}/f` }],
        matchedTotal: 2,
      })],
      match: /duplicate/,
    },
    { label: 'failed branch missing valid code/message error envelope', payloads: [undefined, { code: 'x' }, { message: 'm' }, 'text'].map((badError) => () => ({ ok: false, error: badError })), match: /envelope|code/ },
  ])('rejects malformed payload: $label', async ({ payloads, match }, t) => {
    for (const makePayload of payloads) {
      const hub = await startHubWithFakeNode(t, async (input) => makePayload(input))
      let caught: unknown
      await assert.rejects(
        () => hub.fabric.execution.inspectPathUsage('node-old', '/wt'),
        (err: unknown) => { caught = err; return isHelmx('node_path_usage_failed')(err) },
      )
      assert.match((caught as HelmxError).message, match)
    }
  })

  it('omitted unobservable defaults to 0, valid counts pass through, and ok:false preserves error classification', async (t) => {
    const hub1 = await startHubWithFakeNode(t, async (i) => okSnapshot(i.path))
    const usage1 = await hub1.fabric.execution.inspectPathUsage('node-old', '/wt')
    assert.equal(usage1.unobservable, 0)
    assert.equal(usage1.complete, true)

    const hub2 = await startHubWithFakeNode(t, async (i) => okSnapshot(i.path, {
      unobservable: 7,
      diagnostics: ['pid 1 (uid 0): cross-user read cwd denied (EACCES), unobservable (excluded from completeness check)'],
    }))
    const usage2 = await hub2.fabric.execution.inspectPathUsage('node-old', '/wt')
    assert.equal(usage2.unobservable, 7)
    assert.equal(usage2.complete, true)
    assert.ok(usage2.diagnostics.some((d) => d.includes('unobservable')))

    const hub3 = await startHubWithFakeNode(t, async () => ({ ok: false, error: { code: 'permission_denied', message: 'no access to /proc/1/fd' } }))
    await assert.rejects(
      () => hub3.fabric.execution.inspectPathUsage('node-old', '/wt'),
      (err: unknown) => isHelmx('node_path_usage_failed')(err) && detailsOf(err)['code'] === 'permission_denied',
    )

    const hub4 = await startHubWithFakeNode(t, async () => ({ ok: false, error: { code: 'not_supported', message: 'platform unsupported' } }), { platform: 'linux' })
    await assert.rejects(() => hub4.fabric.execution.inspectPathUsage('node-old', '/wt'), isHelmx('path_usage_not_supported', 501))
  })
})
