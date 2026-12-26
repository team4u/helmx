/**
 * Mechanism 2 kernel unit & runtime tests: `ctx.channel` validation/uniqueness/context guard,
 * resource-bound single-use tickets (scope lock, mismatch burn, injectable TTL, epoch revocation),
 * `(4009, 'plugin_stopped')` teardown on disable/stop, and `describeNodeBusy` aggregation/redaction.
 */
import { rejectsCode, throwsCode } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { HelmxError, type PluginChannelConnection, type PluginChannelSpec } from '@helmx/protocol'
import {
  PLUGIN_CHANNEL_DEFAULT_MAX_PAYLOAD_BYTES,
  PLUGIN_CHANNEL_STOPPED_CLOSE_CODE,
  PLUGIN_CHANNEL_STOPPED_CLOSE_REASON,
  SecretStash,
  type KernelDiagnosticInput,
} from '../src/index.js'
import type { CleanupRegistrar } from './helpers.js'
import { makeTestPlugin, openTestPluginHost } from './helpers/plugin-fixture.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

interface FakeChannelConnection extends PluginChannelConnection {
  readonly sent: Array<string | Uint8Array>
  readonly closedEvents: Array<{ code: number; reason: string }>
  isClosed(): boolean
}

function createFakeConnection(): FakeChannelConnection {
  const sent: Array<string | Uint8Array> = []
  const closedEvents: Array<{ code: number; reason: string }> = []
  const msgs = new Set<(d: string | Uint8Array) => void>()
  const closes = new Set<(c: number, r: string) => void>()
  let closed = false
  const finish = (code: number, reason: string) => {
    if (closed) return
    closed = true
    closedEvents.push({ code, reason })
    for (const fn of [...closes]) fn(code, reason)
    closes.clear(); msgs.clear()
  }
  return {
    sent, closedEvents, isClosed: () => closed,
    send: (d) => { if (!closed) sent.push(d) },
    onMessage: (fn) => (closed ? () => {} : (msgs.add(fn), () => { msgs.delete(fn) })),
    onClose: (fn) => (closed ? () => {} : (closes.add(fn), () => { closes.delete(fn) })),
    close: (code = 1000, reason = '') => finish(code, reason),
    bufferedAmount: () => 0,
  }
}

async function openChannelHost(
  t: CleanupRegistrar,
  opts: { ticketTtlMs?: number; now?: () => number; stash?: SecretStash; diagnostics?: KernelDiagnosticInput[] } = {},
) {
  const stash = opts.stash ?? new SecretStash()
  const diagnostics = opts.diagnostics ?? []
  const { host } = await openTestPluginHost(t, {
    prefix: 'helmx-channel-host-',
    hostOverrides: { redact: (text) => stash.redact(text) },
    redactText: (text) => stash.redact(text),
    emitDiagnostic: (entry) => { diagnostics.push(entry) },
    channelTicketTtlMs: opts.ticketTtlMs,
    channelNow: opts.now,
  })
  return { host, stash, diagnostics }
}

const noopChannel = (id: string, extra: Partial<PluginChannelSpec<unknown>> = {}): PluginChannelSpec<unknown> => ({
  id, authorizeTicket: () => ({ ok: true }), onConnect: () => {}, ...extra,
})

test('ctx.channel: validates spec, enforces per-plugin uniqueness, and guards context phase', async (t) => {
  const { host } = await openChannelHost(t)
  for (const [id, fn, code, status] of [
    ['ext:bad-id', (ctx) => ctx.channel(noopChannel('bad/id')), 'invalid_identifier', 400],
    ['ext:bad-max', (ctx) => ctx.channel(noopChannel('attach', { maxPayloadBytes: 0 })), 'invalid_channel_spec', 400],
    ['ext:dup-channel', (ctx) => { ctx.channel(noopChannel('attach')); ctx.channel(noopChannel('attach')) }, 'duplicate_channel', 409],
  ] as ReadonlyArray<readonly [string, Parameters<typeof makeTestPlugin>[1], string, number]>) {
    await rejectsCode(host.register(makeTestPlugin(id, fn)), code, status)
  }

  let leakedCtxChannel!: (spec: PluginChannelSpec<unknown>) => void
  await host.register(makeTestPlugin('ext:alpha', (ctx) => { leakedCtxChannel = ctx.channel; ctx.channel(noopChannel('attach', { maxPayloadBytes: 64 * 1024 })) }))
  await host.register(makeTestPlugin('ext:beta', (ctx) => { ctx.channel(noopChannel('attach')) }))

  assert.deepEqual(host.getChannelConfig('ext:alpha', 'attach'), { maxPayloadBytes: 64 * 1024 })
  assert.deepEqual(host.getChannelConfig('ext:beta', 'attach'), { maxPayloadBytes: PLUGIN_CHANNEL_DEFAULT_MAX_PAYLOAD_BYTES })
  assert.equal(host.getChannelConfig('ext:alpha', 'missing'), undefined)
  throwsCode(() => leakedCtxChannel(noopChannel('late')), 'plugin_context_closed', 409)
})

test('channel tickets: resource-bound grantedScope, single-use consume, target mismatch burn, and injectable TTL expiry', async (t) => {
  let nowMs = 1_700_000_000_000
  const { host } = await openChannelHost(t, { ticketTtlMs: 10_000, now: () => nowMs })
  const receivedScopes: Array<{ terminalId: string; role: string }> = []
  const returnedScopeObj = { terminalId: 'term-1', role: 'owner' }

  await host.register(makeTestPlugin('ext:term', (ctx) => {
    ctx.channel<{ terminalId: string; role: string }>({
      id: 'attach',
      authorizeTicket(rawScope, authCtx) {
        assert.equal(authCtx.authKind, 'user')
        const tid = (rawScope as { terminalId?: unknown })?.terminalId
        if (tid === 'forbidden') throw new HelmxError('forbidden', 'terminal access denied', 403)
        if (tid !== 'term-1') throw new HelmxError('not_found', 'terminal not found', 404)
        return returnedScopeObj
      },
      onConnect(conn, grantedScope) { receivedScopes.push(grantedScope); conn.send(`attached:${grantedScope.terminalId}`) },
    })
    ctx.channel(noopChannel('other'))
  }))

  const issue = (terminalId: string) => host.issueChannelTicket('ext:term', 'attach', { terminalId }, { authKind: 'user' })
  await rejectsCode(issue('forbidden'), 'forbidden', 403)
  await rejectsCode(issue('missing'), 'not_found', 404)

  const issued = await issue('term-1')
  assert.ok(issued.ticket.length >= 43)
  assert.equal(issued.expiresAt, nowMs + 10_000)
  returnedScopeObj.terminalId = 'mutated-after-issue'

  const grant = host.consumeChannelTicket('ext:term', 'attach', issued.ticket)
  assert.deepEqual(grant.grantedScope, { terminalId: 'term-1', role: 'owner' })
  assert.equal(grant.authKind, 'user')
  throwsCode(() => host.consumeChannelTicket('ext:term', 'attach', issued.ticket), 'invalid_channel_ticket', 401)

  const conn = createFakeConnection()
  await grant.attach(conn)
  assert.deepEqual(receivedScopes, [{ terminalId: 'term-1', role: 'owner' }])
  assert.deepEqual(conn.sent, ['attached:term-1'])

  returnedScopeObj.terminalId = 'term-1'
  const mismatch = await issue('term-1')
  throwsCode(() => host.consumeChannelTicket('ext:term', 'other', mismatch.ticket), 'invalid_channel_ticket', 403)
  throwsCode(() => host.consumeChannelTicket('ext:term', 'attach', mismatch.ticket), 'invalid_channel_ticket', 401)

  const ttlIssued = await issue('term-1')
  nowMs += 10_000
  throwsCode(() => host.consumeChannelTicket('ext:term', 'attach', ttlIssued.ticket), 'channel_ticket_expired', 401)
})

test('channel lifecycle: disable, stop, and epoch cycle revoke tickets and close active connections with 4009 plugin_stopped', async (t) => {
  const { host } = await openChannelHost(t)
  let blockInUse = false
  await host.register(makeTestPlugin('ext:live', (ctx) => {
    ctx.service({ id: 'svc', start() {}, stop() {}, inUse: () => (blockInUse ? [{ kind: 'session', id: 's1', label: 'active session' }] : []) })
    ctx.channel<{ id: string }>({ id: 'attach', authorizeTicket: (s) => ({ id: String((s as { id?: unknown })?.id ?? 'default') }), onConnect: () => {} })
  }))

  const issue = (id: string) => host.issueChannelTicket('ext:live', 'attach', { id }, { authKind: 'user' })
  const stoppedEvent = [{ code: PLUGIN_CHANNEL_STOPPED_CLOSE_CODE, reason: PLUGIN_CHANNEL_STOPPED_CLOSE_REASON }]

  const [tActive, tPending] = [await issue('s1'), await issue('s2')]
  const conn1 = createFakeConnection()
  await host.consumeChannelTicket('ext:live', 'attach', tActive.ticket).attach(conn1)

  blockInUse = true
  await rejectsCode(host.disable('ext:live'), 'plugin_in_use', 409)
  assert.equal(conn1.isClosed(), false)

  await host.disable('ext:live', { force: true })
  assert.equal(conn1.isClosed(), true)
  assert.deepEqual(conn1.closedEvents, stoppedEvent)
  await rejectsCode(issue('s3'), 'plugin_disabled', 409)

  blockInUse = false
  await host.enable('ext:live')
  throwsCode(() => host.consumeChannelTicket('ext:live', 'attach', tPending.ticket), 'invalid_channel_ticket', 401)

  const [t2, t2Pending] = [await issue('s4'), await issue('s5')]
  const conn2 = createFakeConnection()
  await host.consumeChannelTicket('ext:live', 'attach', t2.ticket).attach(conn2)
  await host.stop()
  assert.equal(conn2.isClosed(), true)
  assert.deepEqual(conn2.closedEvents, stoppedEvent)
  throwsCode(() => host.consumeChannelTicket('ext:live', 'attach', t2Pending.ticket), 'invalid_channel_ticket', 401)
  await rejectsCode(issue('s6'), 'plugin_disabled', 409)
})

test('describeNodeBusy: PluginHost aggregation/fail-closed redaction and KernelRuntime delegation', async (t) => {
  const stash = new SecretStash()
  const secretValue = 'sk-super-secret-node-busy-token-987654'
  stash.addRedaction(secretValue)
  const diagnostics: KernelDiagnosticInput[] = []
  const { host } = await openChannelHost(t, { stash, diagnostics })

  await rejectsCode(
    host.register(makeTestPlugin('ext:bad-busy', (ctx) => { ctx.service({ id: 'svc', start() {}, stop() {}, nodeBusyReason: 'not-a-function' as never }) })),
    'invalid_service_spec',
    400,
  )

  let alphaBusy = false
  let betaThrows = false
  await host.register(makeTestPlugin('ext:alpha', (ctx) => {
    ctx.service({ id: 'watcher', start() {}, stop() {}, nodeBusyReason: (n) => (alphaBusy && n === 'node-a' ? 'active interactive terminal on node-a' : undefined) })
  }))
  await host.register(makeTestPlugin('ext:beta', (ctx) => {
    ctx.service({
      id: 'probe', start() {}, stop() {},
      nodeBusyReason(n) {
        if (betaThrows && n === 'node-a') throw new Error(`boom with ${secretValue}`)
        return n === 'node-b' ? 'pending wait on node-b' : undefined
      },
    })
  }))

  assert.equal(host.describeNodeBusy('node-a'), undefined)
  assert.equal(host.describeNodeBusy('node-b'), 'pending wait on node-b')
  alphaBusy = true
  assert.equal(host.describeNodeBusy('node-a'), 'active interactive terminal on node-a')

  betaThrows = true
  const combined = host.describeNodeBusy('node-a')
  assert.ok(combined && combined.includes('active interactive terminal on node-a') && combined.includes('ext:beta'))
  assert.ok(!combined.includes(secretValue))
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]!.source, 'plugins.node_busy')

  betaThrows = false
  await host.disable('ext:alpha')
  assert.equal(host.describeNodeBusy('node-a'), undefined)
  await host.stop()
  assert.equal(host.describeNodeBusy('node-b'), undefined)

  // KernelRuntime.describeNodeBusy delegates to PluginHost.describeNodeBusy
  const runtime = await openTestRuntime(t, { prefix: 'helmx-runtime-node-busy-' })
  let busyOnNode = true
  await runtime.plugins.register(makeTestPlugin('ext:node-busy-check', (ctx) => {
    ctx.service({ id: 'svc', start() {}, stop() {}, nodeBusyReason: (n) => (busyOnNode && n === 'gpu-1' ? 'active human terminal on gpu-1' : undefined) })
  }))
  assert.equal(runtime.describeNodeBusy('gpu-1'), 'active human terminal on gpu-1')
  assert.equal(runtime.describeNodeBusy('gpu-2'), undefined)
  busyOnNode = false
  assert.equal(runtime.describeNodeBusy('gpu-1'), undefined)
})
