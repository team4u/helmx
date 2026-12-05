/**
 * `acquireNodeFileEnv` (`runtime/tools/tool-target.ts`): the single `ExecutionEnv` selection point shared by
 * `read`/`write`/`edit`/`register_artifact`. It hands out an env it does not own (the SDK api or the execution
 * port owns it; readers / locks / queues opened against it clean up at their own call sites), so every branch
 * is locked here by identity:
 * - Remote offline: explicit `node_offline` error and `envFor` is never consulted (never falls back to Hub disk);
 * - Remote online: the fabric env for `(nodeId, base)`; the SDK-injected `api.env` wins when present;
 * - Local: `api.env` when injected, else the port's `envFor('local', base)`.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import type { ExecutionTargetPort } from '../src/runtime/execution-ports.js'
import { acquireNodeFileEnv } from '../src/runtime/tools/tool-target.js'
import type { HelmxToolDeps } from '../src/runtime/tool-deps.js'

const remoteEnv = { id: 'remote-env' } as unknown as ExecutionEnv
const localEnv = { id: 'local-env' } as unknown as ExecutionEnv
const sdkEnv = { id: 'sdk-env' } as unknown as ExecutionEnv

/** Port stub recording `envFor` lookups; `online` controls the remote pre-guard (`local` is always online). */
function makeDeps(online: boolean): { deps: HelmxToolDeps; envForCalls: Array<[string, string]> } {
  const envForCalls: Array<[string, string]> = []
  const envFabric = {
    isOnline: (nodeId: string) => nodeId === 'local' || online,
    envFor: (nodeId: string, cwd: string) => {
      envForCalls.push([nodeId, cwd])
      return nodeId === 'local' ? localEnv : remoteEnv
    },
  } as unknown as ExecutionTargetPort
  const deps: HelmxToolDeps = {
    dataDir: '/data',
    defaultCwd: '/cwd',
    hubUrl: 'http://127.0.0.1:3202',
    redact: (text) => text,
    artifacts: {} as HelmxToolDeps['artifacts'],
    envFabric,
  }
  return { deps, envForCalls }
}

describe('acquireNodeFileEnv: env selection without ownership', () => {
  it('remote offline node: explicit node_offline error and envFor is never consulted (no local fallback)', { timeout: 60_000 }, () => {
    const { deps, envForCalls } = makeDeps(false)
    const acquired = acquireNodeFileEnv(deps, { env: sdkEnv }, 'remote-x', '/cwd', 'read')
    assert.ok('error' in acquired)
    assert.match(acquired.error, /^node_offline: node 'remote-x' is offline; cannot read remote file/)
    assert.deepEqual(envForCalls, [], 'the offline guard must reject before any env lookup, even with api.env injected')
  })

  it('remote online node: the fabric env for (nodeId, base); the SDK-injected api.env wins when present', { timeout: 60_000 }, () => {
    const { deps, envForCalls } = makeDeps(true)
    const fromFabric = acquireNodeFileEnv(deps, {}, 'remote-x', '/cwd', 'write')
    assert.ok(!('error' in fromFabric))
    assert.ok(fromFabric.env === remoteEnv)
    assert.deepEqual(envForCalls, [['remote-x', '/cwd']])

    const fromApi = acquireNodeFileEnv(deps, { env: sdkEnv }, 'remote-x', '/cwd', 'write')
    assert.ok(!('error' in fromApi))
    assert.ok(fromApi.env === sdkEnv, 'api.env is the tool execution substrate whenever the SDK injects one')
  })

  it('local: prefers the SDK api.env, else envFor(local, base)', { timeout: 60_000 }, () => {
    const { deps, envForCalls } = makeDeps(true)
    const fromApi = acquireNodeFileEnv(deps, { env: sdkEnv }, 'local', '/cwd', 'edit')
    assert.ok(!('error' in fromApi))
    assert.ok(fromApi.env === sdkEnv)
    assert.deepEqual(envForCalls, [], 'api.env short-circuits the port lookup')

    const fromFabric = acquireNodeFileEnv(deps, {}, 'local', '/cwd', 'edit')
    assert.ok(!('error' in fromFabric))
    assert.ok(fromFabric.env === localEnv)
    assert.deepEqual(envForCalls, [['local', '/cwd']])
  })
})
