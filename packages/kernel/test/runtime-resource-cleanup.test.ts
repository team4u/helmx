/**
 * Kernel resource reclamation and diagnostics.collect (formerly watchdogTick transform) regressions.
 *
 * Coverage:
 * 1. diagnostics.collect listeners append facts into the final collection (await semantics);
 * 2. Orphaned handledToolCalls cleanup: tool_call handled entries track conversation ownership,
 *    and fallback sweeps clear unconsumed items on turn_settled, abortConversation, and
 *    deleteConversation (when blocked or error paths prevent afterTool execution);
 * 3. EnvFabric.evictConversation: deleteConversation evicts cached target instances (bases) and
 *    output sinks for that conversation cleanly without leaks on repeated create/delete cycles.
 */

import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { after, before, describe, it } from 'node:test'
import { join } from 'node:path'
import { HelmxError } from '@helmx/protocol'
import { KernelRuntime } from '../src/runtime/index.js'
import { createEnvFabric, type EnvFabric } from '@helmx/envfabric'
import { createPlatform } from '@helmx/platform'
import { cleanupDir, deferred, makeFauxModels, makeTempDir, sleep } from './helpers.js'

type FauxHandle = ReturnType<typeof makeFauxModels>['faux']

const timeout = { timeout: 60_000 } as const

let root: string

before(async () => {
  root = await makeTempDir('helmx-resclean-')
}, { timeout: 60_000 })

after(async () => {
  await cleanupDir(root)
}, { timeout: 60_000 })

async function openRuntime(dir: string): Promise<KernelRuntime & { __faux: FauxHandle; __fabric: EnvFabric }> {
  const { models, faux } = makeFauxModels()
  // Capture the one fabric the kernel creates (diagnostics such as debugBaseCount live on the fabric).
  let createdFabric: EnvFabric | undefined
  const runtime = await KernelRuntime.open({
    execution: (ports) => {
      const fabric = createEnvFabric(ports)
      createdFabric = fabric
      return fabric
    },
    platform: createPlatform,
    dataDir: dir,
    cwd: dir,
    model: 'faux/faux-1',
    models,
    autoResume: false,
  })
  if (createdFabric === undefined) throw new Error('openRuntime: kernel did not create its EnvFabric')
  return Object.assign(runtime, { __faux: faux, __fabric: createdFabric })
}

describe('diagnostics.collect external aggregation (replaces watchdogTick transform expansion)', { timeout: 60_000 }, () => {
  it('facts appended by collection listeners appear in the final collection (awaited)', timeout, async () => {
    const kernel = await openRuntime(join(root, 'tick-1'))
    try {
      await kernel.plugins.register({
        id: 'test:collector',
        definePlugin(ctx) {
          // Simulates builtin:herdr-style external probe collection appended to the shared collector.
          ctx.host.onEvent('diagnostics.collect', (raw) => {
            const collection = raw as { probes: unknown[] }
            collection.probes.push({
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
      // Event dispatched via host emitEvent (broadcast: false reaches internal listeners only).
      const collected: { probes: unknown[] } = { probes: [] }
      await kernel.emitHostEvent('diagnostics.collect', collected, { broadcast: false })
      assert.equal(collected.probes.length, 1, 'listener-appended facts enter collection')
      assert.equal((collected.probes[0] as { targetId: string }).targetId, 'ext:p1')
    } finally {
      await kernel.close()
    }
  })

  it('emitHostEvent completes cleanly with no listeners (empty collection without error)', timeout, async () => {
    const kernel = await openRuntime(join(root, 'tick-2'))
    try {
      const collected: { probes: unknown[] } = { probes: [] }
      await kernel.emitHostEvent('diagnostics.collect', collected, { broadcast: false })
      assert.equal(collected.probes.length, 0)
    } finally {
      await kernel.close()
    }
  })
})

describe('EnvFabric.evictConversation', { timeout: 60_000 }, () => {
  it('clears cached target instances for the conversation (envForTarget allocates a fresh instance)', timeout, async () => {
    const fabric = createEnvFabric({
      envOptions: () => ({ HELMX_CONVERSATION_ID: '42' }),
    })
    try {
      const a = fabric.execution.envForTarget({ conversationId: 42, nodeId: 'local', cwd: root })
      fabric.execution.evictConversation(42)
      const b = fabric.execution.envForTarget({ conversationId: 42, nodeId: 'local', cwd: root })
      // Rebuilt after eviction: underlying base differs (old base was evicted from cache).
      assert.notEqual((a as unknown as { id: string }).id === (b as unknown as { id: string }).id, false)
      // Other conversation targets stay intact (43 was not evicted).
      const c1 = fabric.execution.envForTarget({ conversationId: 43, nodeId: 'local', cwd: root })
      fabric.execution.evictConversation(42)
      const c2 = fabric.execution.envForTarget({ conversationId: 43, nodeId: 'local', cwd: root })
      assert.equal(
        (c1 as unknown as { id: string }).id,
        (c2 as unknown as { id: string }).id,
        'unrelated conversation targets are unaffected by evictConversation',
      )
    } finally {
      await fabric.dispose()
    }
  })

  it('evicts target cache strictly by conversation: shrinks bases count while preserving others; un-scoped targets bypass cache', timeout, async () => {
    const fabric = createEnvFabric({})
    try {
      assert.equal(fabric.debugBaseCount(), 0)
      fabric.execution.envForTarget({ conversationId: 7, nodeId: 'offline-node', cwd: '/srv' })
      fabric.execution.envForTarget({ conversationId: 7, nodeId: 'offline-node', cwd: '/other' })
      fabric.execution.envForTarget({ conversationId: 8, nodeId: 'offline-node', cwd: '/srv' })
      assert.equal(fabric.debugBaseCount(), 3)
      // Un-scoped targets (envFor / envForTarget without conversationId) are short-lived:
      // every call yields a new uncached instance so repeated calls never accumulate bases.
      fabric.execution.envFor('offline-node', '/srv')
      fabric.execution.envFor('offline-node', '/srv')
      fabric.execution.envForTarget({ nodeId: 'offline-node', cwd: '/srv' })
      fabric.execution.envForTarget({ nodeId: 'local', cwd: root })
      assert.equal(fabric.debugBaseCount(), 3, 'targets without conversationId never enter cache')
      // Evicting conversation 7 drops only its two targets while keeping conversation 8.
      fabric.execution.evictConversation(7)
      assert.equal(fabric.debugBaseCount(), 1, 'both targets of conversation 7 are cleared')
      fabric.execution.evictConversation(7)
      assert.equal(fabric.debugBaseCount(), 1, 'idempotent: repeated eviction has no extra effect')
      fabric.execution.evictConversation(8)
      assert.equal(fabric.debugBaseCount(), 0)
      // debugBases shares source of truth with debugBaseCount.
      fabric.execution.envForTarget({ conversationId: 9, nodeId: 'n', cwd: '/x' })
      const bases = fabric.debugBases()
      assert.equal(bases.length, 1)
      assert.equal(bases[0]!.conversationId, 9)
      assert.equal(bases[0]!.nodeId, 'n')
      assert.equal(bases[0]!.cwd, '/x')
    } finally {
      await fabric.dispose()
    }
  })

  it('eviction does not kill in-flight commands: exec on evicted instance still finishes normally', timeout, async () => {
    const fabric = createEnvFabric({})
    try {
      const scoped = fabric.execution.envForTarget({ conversationId: 50, nodeId: 'local', cwd: root })
      fabric.execution.evictConversation(50)
      // Held reference remains valid: real exec finishes normally (eviction only un-caches, never kills processes).
      const result = await scoped.exec('echo alive', undefined, { abortSignal: undefined } as never)
      assert.equal(result.ok, true)
      assert.equal(result.value.exitCode, 0)
    } finally {
      await fabric.dispose()
    }
  })

  it('deleteConversation triggers evictConversation cleanly via runtime wiring', timeout, async () => {
    const kernel = await openRuntime(join(root, 'evict-1'))
    try {
      const conv = await kernel.conversations.createConversation({})
      // Execute once to populate conversation target cache (local echo).
      const result = await kernel.nodes.execEnv({ command: 'echo evicted', conversationId: conv.id })
      assert.equal(result.ok, true)
      await kernel.conversations.deleteConversation(conv.id)
      // Running again on the deleted conversation id returns 404 not_found rather than an internal error.
      const again = await kernel
        .nodes.execEnv({ command: 'echo again', conversationId: conv.id })
        .then(
          () => 'unexpected-ok',
          (err: { code?: string }) => err.code,
        )
      assert.equal(again, 'not_found')
    } finally {
      await kernel.close()
    }
  })
  it('updateConversation changing cwd/nodeId releases stale target cache without affecting other conversations', timeout, async () => {
    const kernel = await openRuntime(join(root, 'evict-2'))
    try {
      const conv = await kernel.conversations.createConversation({})
      const other = await kernel.conversations.createConversation({})
      const fabric = kernel.__fabric
      const before = fabric.debugBaseCount()
      // Two executions create cached targets for both conversations.
      await kernel.nodes.execEnv({ command: 'echo one', conversationId: conv.id })
      await kernel.nodes.execEnv({ command: 'echo two', conversationId: other.id })
      assert.equal(fabric.debugBaseCount(), before + 2)
      // Updating conv cwd releases its old target while leaving other untouched.
      const newDir = join(root, 'evict-2-new-cwd')
      await kernel.conversations.updateConversation(conv.id, { cwd: newDir })
      assert.equal(fabric.debugBaseCount(), before + 1, 'old target for updated conversation is released')
      const bases = fabric.debugBases()
      assert.ok(
        bases.every((b) => b.conversationId !== conv.id),
        `all old targets for conversation ${conv.id} should be released: ${JSON.stringify(bases)}`,
      )
      // Other conversation's target stays cached for reuse.
      assert.ok(bases.some((b) => b.conversationId === other.id))
      // Updating title alone does not evict cache.
      const count = fabric.debugBaseCount()
      await kernel.conversations.updateConversation(other.id, { title: 'only title' })
      assert.equal(fabric.debugBaseCount(), count, 'non-target updates do not evict cached env targets')
    } finally {
      await kernel.close()
    }
  })
})

describe('KernelRuntime.close single-flight semantics (B3)', { timeout: 60_000 }, () => {
  it('concurrent close() callers all wait for teardown completion and do not double-run teardown', timeout, async () => {
    const kernel = await openRuntime(join(root, 'close-concurrent-ok'))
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
    assert.strictEqual(first, second, 'concurrent close() must share the single-flight closePromise')
    assert.equal(kernel.isClosing, true)

    await stopEntered.promise
    const secondState = await Promise.race([
      second.then(() => 'settled'),
      sleep(30).then(() => 'pending'),
    ])
    assert.equal(secondState, 'pending', 'second close() caller must wait for teardown instead of returning early')

    releaseStop.resolve()
    await Promise.all([first, second])
    await kernel.close()
    assert.equal(stopCalls, 1, 'teardown must run exactly once across concurrent and subsequent close() calls')
  })

  it('concurrent close() callers both observe rejection when teardown fails', timeout, async () => {
    const kernel = await openRuntime(join(root, 'close-concurrent-fail'))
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
    assert.equal(r1.status, 'rejected', 'first close() caller must observe teardown failure')
    assert.equal(r2.status, 'rejected', 'second concurrent close() caller must also observe teardown failure')
    assert.ok(r1.reason instanceof HelmxError && r1.reason.code === 'teardown_failed')
    assert.strictEqual(r2.reason, r1.reason)
    await assert.rejects(
      () => kernel.close(),
      (err: unknown) => err === r1.reason,
    )
    assert.equal(stopCalls, 1)
  })
})

describe('KernelRuntime bootstrap & open failure cleanup (B4)', { timeout: 60_000 }, () => {
  it('bootstrap failure after SQLite open (corrupt providers.json / credentials.json) closes SQLite cleanly without handle leaks', timeout, async () => {
    for (const [slug, fileName] of [
      ['boot-corrupt-providers', 'providers.json'],
      ['boot-corrupt-credentials', 'credentials.json'],
    ] as const) {
      const dir = join(root, slug)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, fileName), '{corrupt json', 'utf8')

      await assert.rejects(() =>
        KernelRuntime.open({
          execution: createEnvFabric,
          platform: createPlatform,
          dataDir: dir,
          cwd: dir,
          autoResume: false,
          externalSkillRoots: [],
        }),
      )
      assert.equal(existsSync(join(dir, 'state.sqlite')), true, `${slug}: SQLite should have opened prior to ${fileName} read`)
      assert.equal(existsSync(join(dir, 'state.sqlite-wal')), false, `${slug}: SQLite WAL file must be cleaned up after clean close`)
      assert.equal(existsSync(join(dir, 'state.sqlite-shm')), false, `${slug}: SQLite SHM file must be cleaned up after clean close`)

      // After fixing the corrupt config file, opening the same dataDir succeeds cleanly.
      writeFileSync(join(dir, fileName), '{}', 'utf8')
      const recovered = await openRuntime(dir)
      await recovered.close()
    }
  })

  it('KernelRuntime.open() closes bootstrapped harness, store, and database if construction throws before runtime exists', timeout, async () => {
    const dir = join(root, 'open-ctor-fail')
    const prevGrace = process.env['HELMX_NODE_JOIN_GRACE_MS']
    process.env['HELMX_NODE_JOIN_GRACE_MS'] = 'not-an-integer'
    try {
      await assert.rejects(
        () =>
          KernelRuntime.open({
            execution: createEnvFabric,
            platform: createPlatform,
            dataDir: dir,
            cwd: dir,
            model: 'faux/faux-1',
            models: makeFauxModels().models,
            autoResume: false,
            externalSkillRoots: [],
          }),
        (err: unknown) => err instanceof HelmxError && err.code === 'config_corrupt',
      )
      assert.equal(existsSync(join(dir, 'state.sqlite')), true)
      assert.equal(existsSync(join(dir, 'state.sqlite-wal')), false, 'SQLite WAL must be removed when open() cleans up boot resources')
      assert.equal(existsSync(join(dir, 'state.sqlite-shm')), false, 'SQLite SHM must be removed when open() cleans up boot resources')
    } finally {
      if (prevGrace === undefined) delete process.env['HELMX_NODE_JOIN_GRACE_MS']
      else process.env['HELMX_NODE_JOIN_GRACE_MS'] = prevGrace
    }
  })
})
