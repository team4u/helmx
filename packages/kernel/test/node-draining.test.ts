import { isHelmxError } from './helpers/errors.js'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { NODE_RPC_OFFER, HelmxError, type NodeEnvRpcFunctions } from '@helmx/protocol'
import type { WebSocket as WsSocket } from 'ws'
import { NodeRemoteExec } from '../src/runtime/node-manager/remote-exec.js'
import { createEnvFabric, RemoteExecutionEnv, type NodeRpcResolver } from '@helmx/envfabric'
import type { ExecutionTargetPort } from '@helmx/kernel'
import type { HelmxToolDeps } from '../src/runtime/tool-deps.js'
import { testRegistryOf } from '@helmx/envfabric/testing'

const drainingRpc = {
  envExec: async () => ({ ok: false, error: { code: 'node_draining', message: 'daemon is draining (upgrade in progress), rejecting new commands' } }),
  envAbortExec: async () => undefined,
} as unknown as NodeEnvRpcFunctions

test('node_draining semantics: openTunnel 503, remote-env exec pass-through (no waitForNodeOnline), genuine abort, and NodeRemoteExec 503', async () => {
  // 1. fabric.openTunnel throws 503 node_draining
  const fabric = createEnvFabric({ authenticate: () => true })
  try {
    const socket = Object.assign(new EventEmitter(), {
      OPEN: 1, CLOSED: 3, readyState: 1,
      close(this: { readyState: number } & EventEmitter) { this.readyState = 3; this.emit('close') },
    })
    const reg = await testRegistryOf(fabric).register(
      socket as unknown as WsSocket,
      { ...NODE_RPC_OFFER, nodeId: 'drain-node', token: 'drain-node:secret', hostname: 'h', platform: 'linux' },
      () => ({
        $close() {},
        nodeTunnelOpen: async () => ({ ok: false, error: { code: 'node_draining', message: 'daemon is draining (upgrade in progress)' } }),
        nodeTunnelAbort: async () => undefined,
      }) as never,
    )
    assert.equal(reg.accepted, true)
    await assert.rejects(
      fabric.execution.openTunnel('drain-node', { host: '127.0.0.1', port: 8080 }),
      (e: unknown) => e instanceof HelmxError && e.code === 'node_draining' && e.status === 503 && /draining/.test(e.message),
    )
    socket.close()
  } finally {
    await fabric.dispose()
  }

  // 2. RemoteExecutionEnv.exec passes node_draining through immediately without waiting for reconnect
  let waitCalled = 0
  const resolver: NodeRpcResolver = {
    getNodeEnvRpc: () => drainingRpc,
    waitForNodeOnline: () => { waitCalled += 1; return Promise.resolve(drainingRpc) },
  }
  const t0 = Date.now()
  const drainRes = await new RemoteExecutionEnv(resolver, { nodeId: 'draining-node', cwd: '/w' }).exec('echo hi', undefined, BACKGROUND_CONTEXT)
  assert.equal(drainRes.ok, false)
  assert.equal(!drainRes.ok && drainRes.error.code, 'node_draining')
  assert.match(!drainRes.ok ? drainRes.error.message : '', /draining/)
  assert.ok(Date.now() - t0 < 2_000)
  assert.equal(waitCalled, 0)

  // 3. Genuine cancellation still reports aborted
  const cancelRpc = {
    envExec: async () => ({ ok: false, error: { code: 'aborted', message: 'Command aborted' } }),
    envAbortExec: async () => undefined,
  } as unknown as NodeEnvRpcFunctions
  const ac = new AbortController()
  const cancelRes = await new RemoteExecutionEnv({ getNodeEnvRpc: () => cancelRpc }, { nodeId: 'cancel-node', cwd: '/w' })
    .exec('sleep 5', undefined, withAbortSignal(ac.signal, BACKGROUND_CONTEXT))
  assert.equal(!cancelRes.ok && cancelRes.error.code, 'aborted')

  // 4. NodeRemoteExec.execEnv throws 503 HelmxError node_draining
  const remoteEnv = new RemoteExecutionEnv({ getNodeEnvRpc: () => drainingRpc }, { nodeId: 'drain-exec-node', cwd: '/w' })
  const envFabric = {
    nodePlatformOf: () => 'linux', hubPlatform: () => process.platform, isOnline: () => true, envForTarget: () => remoteEnv,
  } as unknown as ExecutionTargetPort
  const remoteExec = new NodeRemoteExec({
    envFabric,
    toolDeps: { assertNodeAccess() {}, dataDir: '/tmp/unused', defaultCwd: '/w', hubUrl: 'http://127.0.0.1:3202', redact: (t) => t, artifacts: {} as never, envFabric, nodeIdOf: () => 'drain-exec-node' } as HelmxToolDeps,
    convOf: () => ({ nodeId: 'drain-exec-node', cwd: '/w' }),
  })
  await assert.rejects(
    () => remoteExec.execEnv({ command: 'echo hello', conversationId: 1 }),
    isHelmxError('node_draining', 503),
  )
})
