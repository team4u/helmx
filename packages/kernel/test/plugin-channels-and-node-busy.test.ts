/**
 * Mechanism 2 kernel unit & runtime tests:
 * - `ctx.channel` registration validation, uniqueness, and lifecycle guards;
 * - Resource-bound one-time tickets: `authorizeTicket` scope locking, 256-bit token, single-use
 *   atomic consumption, cross-target burn, injectable-clock TTL expiry, and epoch invalidation;
 * - Active connection tracking & `(4009, 'plugin_stopped')` teardown on disable, stop, and dispose
 *   (while rejected `inUse()` disables leave active connections and pending tickets intact);
 * - Generic `PluginServiceSpec.nodeBusyReason` aggregation in `PluginHost.describeNodeBusy`
 *   (multi-plugin aggregation, honest fail-closed error isolation + SecretStash redaction, zero
 *   plugin-ID hardcoding) and `KernelRuntime.describeNodeBusy` integration.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  HelmxError,
  type PluginChannelConnection,
  type PluginChannelSpec,
  type PluginDefinition,
} from '@helmx/protocol'
import {
  PLUGIN_CHANNEL_DEFAULT_MAX_PAYLOAD_BYTES,
  PLUGIN_CHANNEL_STOPPED_CLOSE_CODE,
  PLUGIN_CHANNEL_STOPPED_CLOSE_REASON,
  PluginHost,
  SecretStash,
  type KernelDiagnosticInput,
} from '../src/index.js'
import {
  cleanupDir,
  createPluginHostBackendFixture,
  makeTempDir,
  MemoryDocStore,
} from './helpers.js'
import { openRuntime } from './helpers/runtime-fixture.js'

interface FakeChannelConnection extends PluginChannelConnection {
  readonly sent: Array<string | Uint8Array>
  readonly closedEvents: Array<{ code: number; reason: string }>
  isClosed(): boolean
  simulateClose(code?: number, reason?: string): void
}

function createFakeConnection(): FakeChannelConnection {
  const sent: Array<string | Uint8Array> = []
  const closedEvents: Array<{ code: number; reason: string }> = []
  const msgListeners = new Set<(data: string | Uint8Array) => void>()
  const closeListeners = new Set<(code: number, reason: string) => void>()
  let closed = false

  const finishClose = (code: number, reason: string) => {
    if (closed) return
    closed = true
    closedEvents.push({ code, reason })
    for (const fn of [...closeListeners]) fn(code, reason)
    closeListeners.clear()
    msgListeners.clear()
  }

  return {
    sent,
    closedEvents,
    isClosed: () => closed,
    simulateClose: (code = 1000, reason = 'client_close') => finishClose(code, reason),
    send(data) {
      if (!closed) sent.push(data)
    },
    onMessage(fn) {
      if (closed) return () => {}
      msgListeners.add(fn)
      return () => {
        msgListeners.delete(fn)
      }
    },
    onClose(fn) {
      if (closed) return () => {}
      closeListeners.add(fn)
      return () => {
        closeListeners.delete(fn)
      }
    },
    close(code = 1000, reason = '') {
      finishClose(code, reason)
    },
    bufferedAmount: () => 0,
  }
}

async function createChannelHost(options: {
  ticketTtlMs?: number
  now?: () => number
  stash?: SecretStash
  diagnostics?: KernelDiagnosticInput[]
} = {}) {
  const dataDir = await makeTempDir('helmx-channel-host-')
  const stash = options.stash ?? new SecretStash()
  const diagnostics = options.diagnostics ?? []
  const host = new PluginHost({
    dataDir,
    host: {
      ...createPluginHostBackendFixture(),
      emitEvent: () => {},
      redact: (text) => stash.redact(text),
    },
    redactText: (text) => stash.redact(text),
    emitDiagnostic: (entry) => {
      diagnostics.push(entry)
    },
    docs: new MemoryDocStore(),
    channelTicketTtlMs: options.ticketTtlMs,
    channelNow: options.now,
  })
  return {
    host,
    stash,
    diagnostics,
    async close() {
      await host.dispose().catch(() => {})
      await cleanupDir(dataDir)
    },
  }
}

test('ctx.channel: validates channel spec, enforces per-plugin uniqueness, and guards context phase', { timeout: 60_000 }, async () => {
  const env = await createChannelHost()
  try {
    // Invalid channel ID
    await assert.rejects(
      env.host.register({
        id: 'ext:bad-id',
        definePlugin(ctx) {
          ctx.channel({
            id: 'bad/id',
            authorizeTicket: () => ({}),
            onConnect: () => {},
          })
        },
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_identifier' && err.status === 400,
    )

    // Invalid maxPayloadBytes
    await assert.rejects(
      env.host.register({
        id: 'ext:bad-max',
        definePlugin(ctx) {
          ctx.channel({
            id: 'attach',
            maxPayloadBytes: 0,
            authorizeTicket: () => ({}),
            onConnect: () => {},
          })
        },
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_channel_spec' && err.status === 400,
    )

    // Duplicate channel ID within same plugin
    await assert.rejects(
      env.host.register({
        id: 'ext:dup-channel',
        definePlugin(ctx) {
          ctx.channel({ id: 'attach', authorizeTicket: () => ({}), onConnect: () => {} })
          ctx.channel({ id: 'attach', authorizeTicket: () => ({}), onConnect: () => {} })
        },
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'duplicate_channel' && err.status === 409,
    )

    // Two distinct plugins may declare the same channel ID, and custom maxPayloadBytes is exposed when active
    let leakedCtxChannel!: (spec: PluginChannelSpec<unknown>) => void
    await env.host.register({
      id: 'ext:alpha',
      definePlugin(ctx) {
        leakedCtxChannel = ctx.channel
        ctx.channel({
          id: 'attach',
          maxPayloadBytes: 64 * 1024,
          authorizeTicket: () => ({ ok: true }),
          onConnect: () => {},
        })
      },
    })
    await env.host.register({
      id: 'ext:beta',
      definePlugin(ctx) {
        ctx.channel({
          id: 'attach',
          authorizeTicket: () => ({ ok: true }),
          onConnect: () => {},
        })
      },
    })

    assert.deepEqual(env.host.getChannelConfig('ext:alpha', 'attach'), { maxPayloadBytes: 64 * 1024 })
    assert.deepEqual(env.host.getChannelConfig('ext:beta', 'attach'), {
      maxPayloadBytes: PLUGIN_CHANNEL_DEFAULT_MAX_PAYLOAD_BYTES,
    })
    assert.equal(env.host.getChannelConfig('ext:alpha', 'missing'), undefined)

    // Calling ctx.channel after definePlugin finishes is rejected
    assert.throws(
      () =>
        leakedCtxChannel({
          id: 'late',
          authorizeTicket: () => ({}),
          onConnect: () => {},
        }),
      (err: unknown) => err instanceof HelmxError && err.code === 'plugin_context_closed' && err.status === 409,
    )
  } finally {
    await env.close()
  }
})

test('channel tickets: resource-bound grantedScope, atomic single-use consume, target mismatch burn, and injectable TTL expiry', { timeout: 60_000 }, async () => {
  let nowMs = 1_700_000_000_000
  const env = await createChannelHost({ ticketTtlMs: 10_000, now: () => nowMs })
  try {
    const receivedScopes: Array<{ terminalId: string; role: string }> = []
    const returnedScopeObj = { terminalId: 'term-1', role: 'owner' }

    await env.host.register({
      id: 'ext:term',
      definePlugin(ctx) {
        ctx.channel<{ terminalId: string; role: string }>({
          id: 'attach',
          authorizeTicket(rawScope, authCtx) {
            assert.equal(authCtx.authKind, 'user')
            const scope = rawScope as { terminalId?: unknown }
            if (scope?.terminalId === 'forbidden') {
              throw new HelmxError('forbidden', 'terminal access denied', 403)
            }
            if (scope?.terminalId !== 'term-1') {
              throw new HelmxError('not_found', 'terminal not found', 404)
            }
            return returnedScopeObj
          },
          onConnect(conn, grantedScope) {
            receivedScopes.push(grantedScope)
            conn.send(`attached:${grantedScope.terminalId}`)
          },
        })
        ctx.channel({
          id: 'other',
          authorizeTicket: () => ({ ok: true }),
          onConnect: () => {},
        })
      },
    })

    // authorizeTicket errors propagate truthfully
    await assert.rejects(
      env.host.issueChannelTicket('ext:term', 'attach', { terminalId: 'forbidden' }, { authKind: 'user' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'forbidden' && err.status === 403,
    )
    await assert.rejects(
      env.host.issueChannelTicket('ext:term', 'attach', { terminalId: 'missing' }, { authKind: 'user' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'not_found' && err.status === 404,
    )

    // Issue ticket & mutate original object to prove grantedScope is cloned/locked at issuance
    const issued = await env.host.issueChannelTicket('ext:term', 'attach', { terminalId: 'term-1' }, { authKind: 'user' })
    assert.ok(issued.ticket.length >= 43, '256-bit base64url ticket must be >= 43 chars')
    assert.equal(issued.expiresAt, nowMs + 10_000)
    returnedScopeObj.terminalId = 'mutated-after-issue'

    const grant = env.host.consumeChannelTicket('ext:term', 'attach', issued.ticket)
    assert.deepEqual(grant.grantedScope, { terminalId: 'term-1', role: 'owner' })
    assert.equal(grant.authKind, 'user')

    // Atomic single-use: second consume MUST fail
    assert.throws(
      () => env.host.consumeChannelTicket('ext:term', 'attach', issued.ticket),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_channel_ticket' && err.status === 401,
    )

    const conn = createFakeConnection()
    await grant.attach(conn)
    assert.deepEqual(receivedScopes, [{ terminalId: 'term-1', role: 'owner' }])
    assert.deepEqual(conn.sent, ['attached:term-1'])

    // Cross-channel mismatch burns the ticket atomically so it cannot be replayed on the real channel
    returnedScopeObj.terminalId = 'term-1'
    const mismatchIssued = await env.host.issueChannelTicket('ext:term', 'attach', { terminalId: 'term-1' }, { authKind: 'user' })
    assert.throws(
      () => env.host.consumeChannelTicket('ext:term', 'other', mismatchIssued.ticket),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_channel_ticket' && err.status === 403,
    )
    assert.throws(
      () => env.host.consumeChannelTicket('ext:term', 'attach', mismatchIssued.ticket),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_channel_ticket' && err.status === 401,
    )

    // TTL expiration via injectable clock (no sleep)
    const ttlIssued = await env.host.issueChannelTicket('ext:term', 'attach', { terminalId: 'term-1' }, { authKind: 'user' })
    nowMs += 10_000
    assert.throws(
      () => env.host.consumeChannelTicket('ext:term', 'attach', ttlIssued.ticket),
      (err: unknown) => err instanceof HelmxError && err.code === 'channel_ticket_expired' && err.status === 401,
    )
  } finally {
    await env.close()
  }
})

test('channel lifecycle: disable, stop, and epoch cycle revoke tickets and close active connections with 4009 plugin_stopped', { timeout: 60_000 }, async () => {
  const env = await createChannelHost()
  try {
    let blockInUse = false
    await env.host.register({
      id: 'ext:live',
      definePlugin(ctx) {
        ctx.service({
          id: 'svc',
          start() {},
          stop() {},
          inUse() {
            return blockInUse ? [{ kind: 'session', id: 's1', label: 'active session' }] : []
          },
        })
        ctx.channel<{ id: string }>({
          id: 'attach',
          authorizeTicket: (scope) => ({ id: String((scope as { id?: unknown })?.id ?? 'default') }),
          onConnect: () => {},
        })
      },
    })

    // Active connection + pending ticket stay intact if disable is rejected by inUse()
    const tActive = await env.host.issueChannelTicket('ext:live', 'attach', { id: 's1' }, { authKind: 'user' })
    const tPending = await env.host.issueChannelTicket('ext:live', 'attach', { id: 's2' }, { authKind: 'user' })
    const conn1 = createFakeConnection()
    await env.host.consumeChannelTicket('ext:live', 'attach', tActive.ticket).attach(conn1)

    blockInUse = true
    await assert.rejects(
      env.host.disable('ext:live'),
      (err: unknown) => err instanceof HelmxError && err.code === 'plugin_in_use' && err.status === 409,
    )
    assert.equal(conn1.isClosed(), false, 'failed disable must not close active channel connections')

    // Force-disable revokes pending ticket and closes active connection with (4009, 'plugin_stopped')
    await env.host.disable('ext:live', { force: true })
    assert.equal(conn1.isClosed(), true)
    assert.deepEqual(conn1.closedEvents, [
      { code: PLUGIN_CHANNEL_STOPPED_CLOSE_CODE, reason: PLUGIN_CHANNEL_STOPPED_CLOSE_REASON },
    ])

    // Issuing while disabled returns 409 plugin_disabled
    await assert.rejects(
      env.host.issueChannelTicket('ext:live', 'attach', { id: 's3' }, { authKind: 'user' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'plugin_disabled' && err.status === 409,
    )

    // Re-enable (new epoch): old pending ticket remains dead
    blockInUse = false
    await env.host.enable('ext:live')
    assert.throws(
      () => env.host.consumeChannelTicket('ext:live', 'attach', tPending.ticket),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_channel_ticket' && err.status === 401,
    )

    // PluginHost.stop() closes active connections with (4009, 'plugin_stopped') and revokes pending tickets
    const t2 = await env.host.issueChannelTicket('ext:live', 'attach', { id: 's4' }, { authKind: 'user' })
    const t2Pending = await env.host.issueChannelTicket('ext:live', 'attach', { id: 's5' }, { authKind: 'user' })
    const conn2 = createFakeConnection()
    await env.host.consumeChannelTicket('ext:live', 'attach', t2.ticket).attach(conn2)

    await env.host.stop()
    assert.equal(conn2.isClosed(), true)
    assert.deepEqual(conn2.closedEvents, [
      { code: PLUGIN_CHANNEL_STOPPED_CLOSE_CODE, reason: PLUGIN_CHANNEL_STOPPED_CLOSE_REASON },
    ])
    assert.throws(
      () => env.host.consumeChannelTicket('ext:live', 'attach', t2Pending.ticket),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_channel_ticket' && err.status === 401,
    )
    await assert.rejects(
      env.host.issueChannelTicket('ext:live', 'attach', { id: 's6' }, { authKind: 'user' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'plugin_disabled' && err.status === 409,
    )
  } finally {
    await env.close()
  }
})

test('PluginHost.describeNodeBusy aggregates active services with fail-closed error isolation and redaction', { timeout: 60_000 }, async () => {
  const stash = new SecretStash()
  const secretValue = 'sk-super-secret-node-busy-token-987654'
  stash.addRedaction(secretValue)
  const diagnostics: KernelDiagnosticInput[] = []
  const env = await createChannelHost({ stash, diagnostics })

  try {
    // Reject non-function nodeBusyReason at service registration time
    await assert.rejects(
      env.host.register({
        id: 'ext:bad-busy',
        definePlugin(ctx) {
          ctx.service({
            id: 'svc',
            start() {},
            stop() {},
            nodeBusyReason: 'not-a-function' as unknown as () => string | undefined,
          })
        },
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_service_spec' && err.status === 400,
    )

    let alphaBusy = false
    let betaThrows = false
    const alphaDef: PluginDefinition = {
      id: 'ext:alpha',
      definePlugin(ctx) {
        ctx.service({
          id: 'watcher',
          start() {},
          stop() {},
          nodeBusyReason(nodeId) {
            return alphaBusy && nodeId === 'node-a' ? 'active interactive terminal on node-a' : undefined
          },
        })
      },
    }
    const betaDef: PluginDefinition = {
      id: 'ext:beta',
      definePlugin(ctx) {
        ctx.service({
          id: 'probe',
          start() {},
          stop() {},
          nodeBusyReason(nodeId) {
            if (betaThrows && nodeId === 'node-a') {
              throw new Error(`boom with ${secretValue}`)
            }
            return nodeId === 'node-b' ? 'pending wait on node-b' : undefined
          },
        })
      },
    }

    await env.host.register(alphaDef)
    await env.host.register(betaDef)

    // Idle when no plugin reports busy for node-a
    assert.equal(env.host.describeNodeBusy('node-a'), undefined)
    assert.equal(env.host.describeNodeBusy('node-b'), 'pending wait on node-b')

    // Single busy reason
    alphaBusy = true
    assert.equal(env.host.describeNodeBusy('node-a'), 'active interactive terminal on node-a')

    // Error isolation: throwing service does NOT crash aggregation, emits redacted diagnostic, and fails closed
    betaThrows = true
    const combined = env.host.describeNodeBusy('node-a')
    assert.ok(combined !== undefined)
    assert.ok(combined.includes('active interactive terminal on node-a'))
    assert.ok(combined.includes('ext:beta'))
    assert.ok(!combined.includes(secretValue), 'secret must be redacted from busy reason')
    assert.equal(diagnostics.length, 1)
    assert.equal(diagnostics[0]!.source, 'plugins.node_busy')

    // Disabled plugin is excluded immediately
    betaThrows = false
    await env.host.disable('ext:alpha')
    assert.equal(env.host.describeNodeBusy('node-a'), undefined)

    // Stopped services are excluded
    await env.host.stop()
    assert.equal(env.host.describeNodeBusy('node-b'), undefined)
  } finally {
    await env.close()
  }
})

test('KernelRuntime.describeNodeBusy delegates to PluginHost.describeNodeBusy after core checks', { timeout: 60_000 }, async () => {
  const dir = await makeTempDir('helmx-runtime-node-busy-')
  const runtime = await openRuntime(dir)
  try {
    let busyOnNode = true
    await runtime.plugins.register({
      id: 'ext:node-busy-check',
      definePlugin(ctx) {
        ctx.service({
          id: 'svc',
          start() {},
          stop() {},
          nodeBusyReason(nodeId) {
            return busyOnNode && nodeId === 'gpu-1' ? 'active human terminal on gpu-1' : undefined
          },
        })
      },
    })

    assert.equal(runtime.describeNodeBusy('gpu-1'), 'active human terminal on gpu-1')
    assert.equal(runtime.describeNodeBusy('gpu-2'), undefined)

    busyOnNode = false
    assert.equal(runtime.describeNodeBusy('gpu-1'), undefined)
  } finally {
    await runtime.close().catch(() => {})
    await cleanupDir(dir)
  }
})
