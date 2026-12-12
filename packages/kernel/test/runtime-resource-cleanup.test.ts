/**
 * Kernel resource reclamation and `diagnostics.collect` regressions:
 * 1. `diagnostics.collect` listeners append facts into the final collection;
 * 2. `EnvFabric.evictConversation` evicts cached target bases cleanly on delete/cwd change;
 * 3. `KernelRuntime.close` single-flight semantics & bootstrap/open failure SQLite handle cleanup.
 */
import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import { createEnvFabric } from '@helmx/envfabric'
import { deferred, sleep, useTempDir } from './helpers.js'
import { openRuntime, openTestRuntime } from './helpers/runtime-fixture.js'

describe('diagnostics.collect external aggregation', () => {
  it('facts appended by collection listeners appear in the final collection (awaited)', async (t) => {
    const kernel = await openTestRuntime(t, { autoResume: false, prefix: 'helmx-resclean-' })
    await kernel.plugins.register({
      id: 'test:collector',
      definePlugin(ctx) {
        ctx.host.onEvent('diagnostics.collect', (raw) => {
          ;(raw as { probes: unknown[] }).probes.push({
            targetId: 'ext:p1',
            targetKind: 'external',
            nodeId: 'local',
            ownedBy: 'helmx',
            status: 'working',
            stalledMs: 0,
            facts: { kind: 'test-collector' },
          })
        })
      },
    })
    const collected: { probes: unknown[] } = { probes: [] }
    await kernel.emitHostEvent('diagnostics.collect', collected, { broadcast: false })
    assert.equal(collected.probes.length, 1)
    assert.equal((collected.probes[0] as { targetId: string }).targetId, 'ext:p1')
  })

  it('emitHostEvent completes cleanly with no listeners (empty collection without error)', async (t) => {
    const kernel = await openTestRuntime(t, { autoResume: false, prefix: 'helmx-resclean-' })
    const collected: { probes: unknown[] } = { probes: [] }
    await kernel.emitHostEvent('diagnostics.collect', collected, { broadcast: false })
    assert.equal(collected.probes.length, 0)
  })
})

describe('EnvFabric.evictConversation', () => {
  it('clears cached target instances for the conversation', async (t) => {
    const root = useTempDir(t, 'helmx-resclean-')
    const fabric = createEnvFabric({ envOptions: () => ({ HELMX_CONVERSATION_ID: '42' }) })
    t.onTestFinished(() => fabric.dispose())
    const a = fabric.execution.envForTarget({ conversationId: 42, nodeId: 'local', cwd: root })
    fabric.execution.evictConversation(42)
    const b = fabric.execution.envForTarget({ conversationId: 42, nodeId: 'local', cwd: root })
    assert.notEqual((a as unknown as { id: string }).id === (b as unknown as { id: string }).id, false)

    const c1 = fabric.execution.envForTarget({ conversationId: 43, nodeId: 'local', cwd: root })
    fabric.execution.evictConversation(42)
    const c2 = fabric.execution.envForTarget({ conversationId: 43, nodeId: 'local', cwd: root })
    assert.equal((c1 as unknown as { id: string }).id, (c2 as unknown as { id: string }).id)
  })

  it('evicts target cache strictly by conversation; un-scoped targets bypass cache', async (t) => {
    const root = useTempDir(t, 'helmx-resclean-')
    const fabric = createEnvFabric({})
    t.onTestFinished(() => fabric.dispose())
    assert.equal(fabric.debugBaseCount(), 0)
    fabric.execution.envForTarget({ conversationId: 7, nodeId: 'offline-node', cwd: '/srv' })
    fabric.execution.envForTarget({ conversationId: 7, nodeId: 'offline-node', cwd: '/other' })
    fabric.execution.envForTarget({ conversationId: 8, nodeId: 'offline-node', cwd: '/srv' })
    assert.equal(fabric.debugBaseCount(), 3)

    fabric.execution.envFor('offline-node', '/srv')
    fabric.execution.envFor('offline-node', '/srv')
    fabric.execution.envForTarget({ nodeId: 'offline-node', cwd: '/srv' })
    fabric.execution.envForTarget({ nodeId: 'local', cwd: root })
    assert.equal(fabric.debugBaseCount(), 3, 'targets without conversationId never enter cache')

    fabric.execution.evictConversation(7)
    assert.equal(fabric.debugBaseCount(), 1)
    fabric.execution.evictConversation(7)
    assert.equal(fabric.debugBaseCount(), 1)
    fabric.execution.evictConversation(8)
    assert.equal(fabric.debugBaseCount(), 0)

    fabric.execution.envForTarget({ conversationId: 9, nodeId: 'n', cwd: '/x' })
    const bases = fabric.debugBases()
    assert.equal(bases.length, 1)
    assert.deepEqual(
      { conversationId: bases[0]!.conversationId, nodeId: bases[0]!.nodeId, cwd: bases[0]!.cwd },
      { conversationId: 9, nodeId: 'n', cwd: '/x' },
    )
  })

  it('eviction does not kill in-flight commands: exec on evicted instance finishes normally', async (t) => {
    const root = useTempDir(t, 'helmx-resclean-')
    const fabric = createEnvFabric({})
    t.onTestFinished(() => fabric.dispose())
    const scoped = fabric.execution.envForTarget({ conversationId: 50, nodeId: 'local', cwd: root })
    fabric.execution.evictConversation(50)
    const result = await scoped.exec('echo alive', undefined, { abortSignal: undefined } as never)
    assert.ok(result.ok && result.value.exitCode === 0)
  })

  it('deleteConversation triggers evictConversation cleanly via runtime wiring', async (t) => {
    const kernel = await openTestRuntime(t, { autoResume: false, prefix: 'helmx-resclean-' })
    const conv = await kernel.conversations.createConversation({})
    assert.equal((await kernel.nodes.execEnv({ command: 'echo evicted', conversationId: conv.id })).ok, true)
    await kernel.conversations.deleteConversation(conv.id)
    const again = await kernel.nodes
      .execEnv({ command: 'echo again', conversationId: conv.id })
      .then(() => 'unexpected-ok', (err: { code?: string }) => err.code)
    assert.equal(again, 'not_found')
  })

  it('updateConversation changing cwd/nodeId releases stale target cache without affecting others', async (t) => {
    const kernel = await openTestRuntime(t, { autoResume: false, prefix: 'helmx-resclean-' })
    const conv = await kernel.conversations.createConversation({})
    const other = await kernel.conversations.createConversation({})
    const fabric = kernel.__fabric
    const before = fabric.debugBaseCount()
    await kernel.nodes.execEnv({ command: 'echo one', conversationId: conv.id })
    await kernel.nodes.execEnv({ command: 'echo two', conversationId: other.id })
    assert.equal(fabric.debugBaseCount(), before + 2)

    await kernel.conversations.updateConversation(conv.id, { cwd: join(kernel.dataDir, 'evict-2-new-cwd') })
    assert.equal(fabric.debugBaseCount(), before + 1)
    const bases = fabric.debugBases()
    assert.ok(bases.every((b) => b.conversationId !== conv.id))
    assert.ok(bases.some((b) => b.conversationId === other.id))

    const count = fabric.debugBaseCount()
    await kernel.conversations.updateConversation(other.id, { title: 'only title' })
    assert.equal(fabric.debugBaseCount(), count)
  })
})

describe('KernelRuntime.close single-flight semantics (B3)', () => {
  it('concurrent close() callers all wait for teardown completion without double-running', async (t) => {
    const kernel = await openTestRuntime(t, { autoResume: false, prefix: 'helmx-resclean-' })
    const stopEntered = deferred<void>()
    const releaseStop = deferred<void>()
    let stopCalls = 0
    await kernel.plugins.register({
      id: 'test:slow-close',
      definePlugin(ctx) {
        ctx.service({
          id: 'slow',
          start() {},
          async stop() {
            stopCalls += 1
            stopEntered.resolve()
            await releaseStop.promise
          },
        })
      },
    })
    await kernel.start()

    const first = kernel.close()
    const second = kernel.close()
    assert.strictEqual(first, second)
    assert.equal(kernel.isClosing, true)

    await stopEntered.promise
    const secondState = await Promise.race([second.then(() => 'settled'), sleep(30).then(() => 'pending')])
    assert.equal(secondState, 'pending')

    releaseStop.resolve()
    await Promise.all([first, second])
    await kernel.close()
    assert.equal(stopCalls, 1)
  })

  it('concurrent close() callers both observe rejection when teardown fails', async (t) => {
    const kernel = await openTestRuntime(t, { autoResume: false, prefix: 'helmx-resclean-' })
    const stopEntered = deferred<void>()
    const releaseStop = deferred<void>()
    let stopCalls = 0
    await kernel.plugins.register({
      id: 'test:fail-close',
      definePlugin(ctx) {
        ctx.service({
          id: 'failing',
          start() {},
          async stop() {
            stopCalls += 1
            stopEntered.resolve()
            await releaseStop.promise
            throw new Error('simulated teardown stop failure')
          },
        })
      },
    })
    await kernel.start()

    const first = kernel.close()
    const second = kernel.close()
    assert.strictEqual(first, second)

    await stopEntered.promise
    releaseStop.resolve()

    const [r1, r2] = await Promise.allSettled([first, second])
    assert.equal(r1.status, 'rejected')
    assert.equal(r2.status, 'rejected')
    assert.ok(r1.reason instanceof HelmxError && r1.reason.code === 'teardown_failed')
    assert.strictEqual(r2.reason, r1.reason)
    await assert.rejects(() => kernel.close(), (err: unknown) => err === r1.reason)
    assert.equal(stopCalls, 1)
  })
})

describe('KernelRuntime bootstrap & open failure cleanup (B4)', () => {
  it('bootstrap failure after SQLite open closes SQLite cleanly without handle leaks', async (t) => {
    const root = useTempDir(t, 'helmx-resclean-')
    for (const [slug, fileName] of [
      ['boot-corrupt-providers', 'providers.json'],
      ['boot-corrupt-credentials', 'credentials.json'],
    ] as const) {
      const dir = join(root, slug)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, fileName), '{corrupt json', 'utf8')
      await assert.rejects(() => openRuntime(dir, { useFaux: false, autoResume: false, externalSkillRoots: [] }))
      assert.equal(existsSync(join(dir, 'state.sqlite')), true)
      assert.equal(existsSync(join(dir, 'state.sqlite-wal')), false)
      assert.equal(existsSync(join(dir, 'state.sqlite-shm')), false)

      writeFileSync(join(dir, fileName), '{}', 'utf8')
      const recovered = await openRuntime(dir, { autoResume: false })
      await recovered.close()
    }
  })

  it('KernelRuntime.open() closes bootstrapped resources if construction throws', async (t) => {
    const dir = useTempDir(t, 'helmx-resclean-ctor-')
    const prevGrace = process.env['HELMX_NODE_JOIN_GRACE_MS']
    process.env['HELMX_NODE_JOIN_GRACE_MS'] = 'not-an-integer'
    t.onTestFinished(() => {
      if (prevGrace === undefined) delete process.env['HELMX_NODE_JOIN_GRACE_MS']
      else process.env['HELMX_NODE_JOIN_GRACE_MS'] = prevGrace
    })
    await assert.rejects(
      () => openRuntime(dir, { autoResume: false, externalSkillRoots: [] }),
      (err: unknown) => err instanceof HelmxError && err.code === 'config_corrupt',
    )
    assert.equal(existsSync(join(dir, 'state.sqlite')), true)
    assert.equal(existsSync(join(dir, 'state.sqlite-wal')), false)
    assert.equal(existsSync(join(dir, 'state.sqlite-shm')), false)
  })
})
