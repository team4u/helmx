/**
 * Kernel resource reclamation and `diagnostics.collect` regressions:
 * diagnostics aggregation, `EnvFabric.evictConversation`, `close()` single-flight, and bootstrap failure cleanup.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import { ProcessTokenAuthority } from '../src/shared/process-token-authority.js'
import { createEnvFabric } from '@helmx/envfabric'
import { assertRejectsCode, createBarrier, sleep, useTempDir } from './helpers.js'
import { openRuntime, openTestRuntime } from './helpers/runtime-fixture.js'
import { makeTestPlugin } from './helpers/plugin-fixture.js'

function assertSqliteClosedCleanly(dir: string): void {
  assert.equal(existsSync(join(dir, 'state.sqlite')), true)
  assert.equal(existsSync(join(dir, 'state.sqlite-wal')), false)
  assert.equal(existsSync(join(dir, 'state.sqlite-shm')), false)
}

describe('diagnostics.collect external aggregation', () => {
  it('collects listener-appended facts and completes cleanly with no listeners', async (t) => {
    const kernel = await openTestRuntime(t, { autoResume: false, prefix: 'helmx-resclean-' })
    const empty: { probes: unknown[] } = { probes: [] }
    await kernel.emitHostEvent('diagnostics.collect', empty, { broadcast: false })
    assert.equal(empty.probes.length, 0)

    await kernel.plugins.register(makeTestPlugin('test:collector', (ctx) => {
      ctx.host.onEvent('diagnostics.collect', (raw) => {
        ;(raw as { probes: unknown[] }).probes.push({
          targetId: 'ext:p1', targetKind: 'external', nodeId: 'local', ownedBy: 'helmx',
          status: 'working', stalledMs: 0, facts: { kind: 'test-collector' },
        })
      })
    }))
    const collected: { probes: unknown[] } = { probes: [] }
    await kernel.emitHostEvent('diagnostics.collect', collected, { broadcast: false })
    assert.equal(collected.probes.length, 1)
    assert.equal((collected.probes[0] as { targetId: string }).targetId, 'ext:p1')
  })
})

describe('EnvFabric.evictConversation', () => {
  it('evicts cached target bases strictly by conversation, bypasses un-scoped targets, and lets in-flight exec finish', async (t) => {
    const root = useTempDir(t, 'helmx-resclean-')
    const fabric = createEnvFabric({ envOptions: () => ({ HELMX_CONVERSATION_ID: '42' }) })
    t.onTestFinished(() => fabric.dispose())

    assert.equal(fabric.debugBaseCount(), 0)
    const a = fabric.execution.envForTarget({ conversationId: 42, nodeId: 'local', cwd: root })
    fabric.execution.evictConversation(42)
    const b = fabric.execution.envForTarget({ conversationId: 42, nodeId: 'local', cwd: root })
    assert.equal((a as unknown as { id: string }).id, (b as unknown as { id: string }).id)

    const c1 = fabric.execution.envForTarget({ conversationId: 43, nodeId: 'local', cwd: root })
    fabric.execution.evictConversation(42)
    assert.equal((c1 as unknown as { id: string }).id, (fabric.execution.envForTarget({ conversationId: 43, nodeId: 'local', cwd: root }) as unknown as { id: string }).id)

    // In-flight exec on evicted instance finishes normally
    const scoped = fabric.execution.envForTarget({ conversationId: 50, nodeId: 'local', cwd: root })
    fabric.execution.evictConversation(50)
    const result = await scoped.exec('echo alive', undefined, { abortSignal: undefined } as never)
    assert.ok(result.ok && result.value.exitCode === 0)

    // Strict per-conversation accounting & un-scoped bypass
    fabric.execution.evictConversation(43)
    assert.equal(fabric.debugBaseCount(), 0)
    fabric.execution.envForTarget({ conversationId: 7, nodeId: 'offline-node', cwd: '/srv' })
    fabric.execution.envForTarget({ conversationId: 7, nodeId: 'offline-node', cwd: '/other' })
    fabric.execution.envForTarget({ conversationId: 8, nodeId: 'offline-node', cwd: '/srv' })
    assert.equal(fabric.debugBaseCount(), 3)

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

  it('deleteConversation and cwd update release stale target cache without affecting others', async (t) => {
    const kernel = await openTestRuntime(t, { autoResume: false, prefix: 'helmx-resclean-' })
    const conv = await kernel.conversations.createConversation({})
    const other = await kernel.conversations.createConversation({})
    const fabric = kernel.__fabric
    const before = fabric.debugBaseCount()

    assert.equal((await kernel.nodes.execEnv({ command: 'echo one', conversationId: conv.id })).ok, true)
    assert.equal((await kernel.nodes.execEnv({ command: 'echo two', conversationId: other.id })).ok, true)
    assert.equal(fabric.debugBaseCount(), before + 2)

    await kernel.conversations.updateConversation(conv.id, { cwd: join(kernel.dataDir, 'evict-2-new-cwd') })
    assert.equal(fabric.debugBaseCount(), before + 1)
    assert.ok(fabric.debugBases().every((b) => b.conversationId !== conv.id))
    assert.ok(fabric.debugBases().some((b) => b.conversationId === other.id))

    const count = fabric.debugBaseCount()
    await kernel.conversations.updateConversation(other.id, { title: 'only title' })
    assert.equal(fabric.debugBaseCount(), count)

    await kernel.conversations.deleteConversation(conv.id)
    await assertRejectsCode(() => kernel.nodes.execEnv({ command: 'echo again', conversationId: conv.id }), 'not_found')
  })
})

describe('KernelRuntime.close single-flight semantics (B3)', () => {
  for (const shouldFail of [false, true]) {
    it(shouldFail ? 'concurrent close() callers share teardown rejection' : 'concurrent close() callers wait without double-running', async (t) => {
      const kernel = await openTestRuntime(t, { autoResume: false, prefix: 'helmx-resclean-' })
      const stop = createBarrier(t)
      let stopCalls = 0
      await kernel.plugins.register(makeTestPlugin(shouldFail ? 'test:fail-close' : 'test:slow-close', (ctx) => {
        ctx.service({
          id: 'svc',
          start() {},
          async stop() {
            stopCalls += 1
            await stop.wait()
            if (shouldFail) throw new Error('simulated teardown stop failure')
          },
        })
      }))
      await kernel.start()

      const peer = new ProcessTokenAuthority(kernel.dataDir)
      const outstanding = kernel.processTokens.createProcessToken()
      t.onTestFinished(() => outstanding.dispose())
      assert.equal(peer.verify(outstanding.token).kind, 'process')
      const first = kernel.close()
      const second = kernel.close()
      assert.strictEqual(first, second)
      assert.equal(kernel.isClosing, true)
      await stop.entered

      if (!shouldFail) {
        const state = await Promise.race([second.then(() => 'settled'), sleep(30).then(() => 'pending')])
        assert.equal(state, 'pending')
        stop.release()
        await Promise.all([first, second])
        await kernel.close()
      } else {
        stop.release()
        const [r1, r2] = await Promise.allSettled([first, second])
        assert.equal(r1.status, 'rejected')
        assert.equal(r2.status, 'rejected')
        assert.ok(r1.reason instanceof HelmxError && r1.reason.code === 'teardown_failed')
        assert.strictEqual(r2.reason, r1.reason)
        await assert.rejects(() => kernel.close(), (err: unknown) => err === r1.reason)
      }
      assert.equal(stopCalls, 1)
      assert.equal(peer.verify(outstanding.token).kind, 'not_process')
    })
  }
})

describe('KernelRuntime bootstrap & open failure cleanup (B4)', () => {
  it('bootstrap failure after SQLite open closes SQLite cleanly and recovers after fixing corrupt files', async (t) => {
    const root = useTempDir(t, 'helmx-resclean-')
    for (const [slug, fileName] of [
      ['boot-corrupt-providers', 'providers.json'],
      ['boot-corrupt-credentials', 'credentials.json'],
    ] as const) {
      const dir = join(root, slug)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, fileName), '{corrupt json', 'utf8')
      await assert.rejects(() => openRuntime(dir, { useFaux: false, autoResume: false, externalSkillRoots: [] }))
      assertSqliteClosedCleanly(dir)

      writeFileSync(join(dir, fileName), '{}', 'utf8')
      const recovered = await openRuntime(dir, { autoResume: false })
      await recovered.close()
    }
  })

  it('KernelRuntime.open() closes bootstrapped resources if construction throws', async (t) => {
    const dir = useTempDir(t, 'helmx-resclean-ctor-')
    const prev = process.env['HELMX_NODE_JOIN_GRACE_MS']
    process.env['HELMX_NODE_JOIN_GRACE_MS'] = 'not-an-integer'
    t.onTestFinished(() => {
      if (prev === undefined) delete process.env['HELMX_NODE_JOIN_GRACE_MS']
      else process.env['HELMX_NODE_JOIN_GRACE_MS'] = prev
    })
    await assertRejectsCode(() => openRuntime(dir, { autoResume: false, externalSkillRoots: [] }), 'config_corrupt')
    assertSqliteClosedCleanly(dir)
  })
})
