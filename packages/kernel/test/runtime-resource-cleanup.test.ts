/**
 * Kernel resource reclamation and `diagnostics.collect` regressions:
 * diagnostics aggregation, execution targets, `close()` single-flight, and bootstrap failure cleanup.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import { ProcessTokenAuthority } from '../src/shared/process-token-authority.js'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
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

describe('execution target ownership', () => {
  it('keeps relative file operations local to the selected directory even for identical targets', async t => {
    const cwd = useTempDir(t, 'helmx-resclean-')
    const fabric = createEnvFabric({})
    t.onTestFinished(() => fabric.dispose())
    const target = { conversationId: 42, nodeId: 'local', cwd }
    const a = fabric.execution.envForTarget(target)
    const b = fabric.execution.envForTarget(target)
    const moved = join(cwd, 'moved')
    mkdirSync(moved)
    a.cwd = moved
    assert.ok((await a.writeFile('a', 'first', BACKGROUND_CONTEXT)).ok)
    await a.cleanup(BACKGROUND_CONTEXT)
    assert.ok((await b.writeFile('b', 'second', BACKGROUND_CONTEXT)).ok)
    assert.ok(existsSync(join(moved, 'a')) && existsSync(join(cwd, 'b')))
    assert.equal(target.cwd, cwd)
    await b.cleanup(BACKGROUND_CONTEXT)
  })

  it('resolves commands against current conversation metadata and rejects deleted targets', async t => {
    const kernel = await openTestRuntime(t, { autoResume: false, prefix: 'helmx-resclean-' })
    const cwd = kernel.dataDir
    const moved = join(cwd, 'moved')
    mkdirSync(moved)
    const conv = await kernel.conversations.createConversation({ cwd })
    const other = await kernel.conversations.createConversation({ cwd })
    const run = async (conversationId: number) => {
      const result = await kernel.nodes.execEnv({ command: 'node -p "process.cwd()"', conversationId })
      assert.ok(result.ok, result.output)
      return result.output.trim()
    }
    assert.equal(await run(conv.id), cwd)
    await kernel.conversations.updateConversation(conv.id, { cwd: moved })
    assert.equal(await run(conv.id), moved)
    await kernel.conversations.deleteConversation(conv.id)
    await assertRejectsCode(() => run(conv.id), 'not_found')
    assert.equal(await run(other.id), cwd)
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
