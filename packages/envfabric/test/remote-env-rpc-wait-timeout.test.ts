import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { describe, test } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { NodeEnvRpcFunctions } from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import { RemoteExecutionEnv, type NodeRpcResolver } from '../src/index.js'
import { envWithFileMutationQueue, fileMutationQueueSize } from '../src/file-mutation-queue.js'
import { isHelmx } from './helpers/envfabric-fixtures.js'

function makeControlledNode() {
  const files = new Map<string, string>()
  const state = { online: true }
  const rpc = {
    envAbsolutePath: async ({ path }: { path: string }) => ({ ok: true as const, value: path }),
    envJoinPath: async ({ parts }: { parts: string[] }) => {
      const segs: string[] = []
      for (const seg of parts.join('/').split('/')) {
        if (seg === '' || seg === '.') continue
        if (seg === '..') segs.pop()
        else segs.push(seg)
      }
      return { ok: true as const, value: '/' + segs.join('/') }
    },
    envCanonicalPath: async ({ path }: { path: string }) =>
      files.has(path) ? { ok: true as const, value: path } : { ok: false as const, error: { code: 'not_found', message: `ENOENT: ${path}` } },
    envCreateDir: async () => ({ ok: true as const, value: null }),
    envWriteFile: async ({ path, content }: { path: string; content: string }) => {
      files.set(path, content)
      return { ok: true as const, value: null }
    },
  } as unknown as NodeEnvRpcFunctions
  let waiters: Array<() => void> = []
  const resolver: NodeRpcResolver = {
    getNodeEnvRpc: () => (state.online ? rpc : undefined),
    waitForNodeOnline: () => new Promise((resolve) => (state.online ? resolve(rpc) : waiters.push(() => resolve(rpc)))),
  }
  return {
    files,
    state,
    resolver,
    reconnect: () => { state.online = true; for (const wake of waiters) wake(); waiters = [] },
  }
}

const WAIT_MS = 200

describe('RemoteExecutionEnv bounded RPC wait for file operations', () => {
  test('malformed reader IDs fail at open with node and path diagnostics', async () => {
    const path = '/w/bad-reader'
    for (const value of [null, {}, { readerId: 12 }, { readerId: '' }, { readerId: '  ' }]) {
      const open = async () => ({ ok: true, value })
      const rpc = { envOpenTextLineReader: open, envOpenBinaryReader: open, envOpenDirReader: open } as unknown as NodeEnvRpcFunctions
      const env = new RemoteExecutionEnv({ getNodeEnvRpc: () => rpc }, { nodeId: 'reader-node', cwd: '/w' })
      for (const result of await Promise.all([
        env.openTextLineReader(path, BACKGROUND_CONTEXT),
        env.openBinaryReader(path, undefined, BACKGROUND_CONTEXT),
        env.openDirReader(path, BACKGROUND_CONTEXT),
      ])) {
        assert.ok(!result.ok)
        assert.equal(result.error.path, path)
        assert.match(result.error.message, /reader-node/)
        assert.match(result.error.message, /readerId/)
      }
    }
  })

  test('disconnect inside lock window without reconnect: throws node_offline after timeout, releases lock, unblocks queue', async () => {
    const node = makeControlledNode()
    const env = new RemoteExecutionEnv(node.resolver, { nodeId: 'offline-node', cwd: '/w', rpcWaitTimeoutMs: WAIT_MS })
    const target = '/w/a.txt'
    const lockEntered = deferred<void>()

    const task1 = envWithFileMutationQueue(env, target, async () => {
      lockEntered.resolve()
      node.state.online = false
      return env.writeFile(target, 'v1', BACKGROUND_CONTEXT)
    }, BACKGROUND_CONTEXT)

    await lockEntered.promise
    let task2Ran = false
    const task2 = envWithFileMutationQueue(env, target, async () => {
      task2Ran = true
      const result = await env.writeFile(target, 'v2', BACKGROUND_CONTEXT)
      if (!result.ok) throw new Error(result.error.message)
      return 'task2'
    }, BACKGROUND_CONTEXT)

    const startedAt = Date.now()
    await assert.rejects(task1, isHelmx('node_offline'))
    assert.ok(Date.now() - startedAt < WAIT_MS * 5)

    node.reconnect()
    assert.equal(await task2, 'task2')
    assert.ok(task2Ran)
    assert.equal(node.files.get(target), 'v2')
    await delay(10)
    assert.equal(fileMutationQueueSize(), 0)
  })

  test('online fast path succeeds; offline key resolution fails fast; reader timeouts abort waitForNodeOnline without leaking waiters', async () => {
    const node = makeControlledNode()
    const onlineEnv = new RemoteExecutionEnv(node.resolver, { nodeId: 'online-node', cwd: '/w', rpcWaitTimeoutMs: WAIT_MS })
    assert.equal((await onlineEnv.writeFile('/w/b.txt', 'content', BACKGROUND_CONTEXT)).ok, true)
    assert.equal(node.files.get('/w/b.txt'), 'content')

    node.state.online = false
    const deadEnv = new RemoteExecutionEnv(node.resolver, { nodeId: 'dead-node', cwd: '/w', rpcWaitTimeoutMs: WAIT_MS })
    await assert.rejects(envWithFileMutationQueue(deadEnv, '/w/c.txt', async () => 'never', BACKGROUND_CONTEXT), isHelmx('node_offline'))
    assert.equal(fileMutationQueueSize(), 0)

    let activeWaiters = 0
    const stalledResolver: NodeRpcResolver = {
      getNodeEnvRpc: () => undefined,
      waitForNodeOnline: (_nodeId, ctx) => new Promise((resolve) => {
        activeWaiters += 1
        ctx.abortSignal?.addEventListener('abort', () => { activeWaiters -= 1; resolve(undefined) }, { once: true })
      }),
    }
    const stalledEnv = new RemoteExecutionEnv(stalledResolver, { nodeId: 'stalled-node', cwd: '/w', rpcWaitTimeoutMs: 60 })
    for (const op of [
      () => stalledEnv.openTextLineReader('/w/a.txt', BACKGROUND_CONTEXT),
      () => stalledEnv.openBinaryReader('/w/a.bin', undefined, BACKGROUND_CONTEXT),
      () => stalledEnv.openDirReader('/w', BACKGROUND_CONTEXT),
    ]) {
      await assert.rejects(op, isHelmx('node_offline'))
    }
    assert.equal(activeWaiters, 0)
  })
})
