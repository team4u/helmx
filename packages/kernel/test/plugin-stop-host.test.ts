/** Controlled stop-window (`stopWindow`) tests: cleanup subset passes through, new work blocks 409, window closes after stop, epoch isolation, and I/O error propagation. */
import { isHelmxError, rejectsCode, throwsCode } from './helpers/errors.js'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { HelmxError, type ConversationSummary, type NodeTunnelTarget, type HelmxHostApi, type HelmxPluginContext, type PluginDocHandle } from '@helmx/protocol'
import { PluginHostBackendFixtureBase, type CleanupRegistrar } from './helpers.js'
import { makeConversation, makeTestPlugin, openTestPluginHost, stubHumanChannel } from './helpers/plugin-fixture.js'

const isContextExpired = isHelmxError('plugin_context_expired', 409)

class StopWindowBackend extends PluginHostBackendFixtureBase {
  readonly conversations = new Map<number, ConversationSummary>([[1, makeConversation(1)]])
  readonly cleanCalls: string[] = []
  readonly openedTunnels: PassThrough[] = []
  failNext: unknown

  private record(call: string): void {
    this.cleanCalls.push(call)
    if (this.failNext !== undefined) {
      const err = this.failNext
      this.failNext = undefined
      throw err
    }
  }

  override listConversations(): ConversationSummary[] { this.record('listConversations'); return [...this.conversations.values()] }
  override getConversation(id: number): ConversationSummary {
    this.record('getConversation')
    const found = this.conversations.get(id)
    if (!found) throw new HelmxError('not_found', `conversation missing: ${id}`, 404)
    return found
  }
  override async abortConversationGuarded(id: number): Promise<void> {
    this.record('abortConversationGuarded')
    if (!this.conversations.has(id)) throw new HelmxError('not_found', `conversation missing: ${id}`, 404)
  }
  override async cancelAsk(): Promise<void> { this.record('cancelAsk') }
  override redact(text: string): string { this.cleanCalls.push('redact'); return text }
  override emitEvent(type: string): void { this.cleanCalls.push(`emitEvent:${type}`) }
  override getConversationOwnership(): 'helmx' | 'human' { return 'helmx' }

  readonly humanChannel = stubHumanChannel({
    submitInput: async () => { this.record('channel.submitInput'); return { status: 'accepted' as const, submissionId: 1 } },
    waitForInput: async () => ({} as never),
    abortConversation: async () => { this.record('channel.abortConversation') },
    resetConversation: async (id: number) => { this.record('channel.resetConversation'); return makeConversation(id) },
    compactConversation: async (id: number) => { this.record('channel.compactConversation'); return { taskId: 1, conversation: makeConversation(id) } },
    createConversation: async () => makeConversation(10),
    forkConversation: async (id: number) => makeConversation(id + 10),
    updateConversation: async (id: number) => makeConversation(id),
  })

  readonly nodeIpc = {
    isOnline: (nodeId: string) => { this.record('nodeIpc.isOnline'); return nodeId === 'local' || nodeId === 'remote-1' },
    getNodeHubUrl: () => undefined,
    nodePlatform: () => 'linux',
    listNodes: () => { this.record('nodeIpc.listNodes'); return [{ id: 'local', kind: 'local' as const, online: true }] },
  }

  async openTunnel(_nodeId: string, _target: NodeTunnelTarget): Promise<PassThrough> {
    this.record('openTunnel')
    const stream = new PassThrough()
    this.openedTunnels.push(stream)
    return stream
  }
}

interface ProbeHandles {
  host: HelmxHostApi
  doc: PluginDocHandle<Record<string, unknown>>
}

async function openStopHost(t: CleanupRegistrar) {
  const backend = new StopWindowBackend()
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-stop-host-', host: backend })
  return { host, backend }
}

function stopPlugin(name: string, setup: (ctx: HelmxPluginContext) => () => Promise<void>) {
  return makeTestPlugin(`test:${name}`, (ctx) => {
    ctx.service({ id: 'svc', start() {}, stop: setup(ctx) })
  }, { name })
}

const cleanupCalls = (h: HelmxHostApi, disposing: boolean) => ({
  listConversations: () => assert.ok(h.listConversations().length >= 1),
  getConversation: () => assert.equal(h.getConversation(1).id, 1),
  abortConversationGuarded: () => h.abortConversationGuarded(1, {}),
  cancelAsk: () => h.cancelAsk(disposing ? 'ask-d' : 'ask-1', 'cancelled'),
  redact: () => h.redact('secret'),
  'nodeIpc.isOnline': () => assert.equal(h.nodeIpc.isOnline('remote-1'), true),
  'nodeIpc.listNodes': () => assert.equal(h.nodeIpc.listNodes?.().length, 1),
  openTunnel: async () => {
    const stream = await h.openTunnel('remote-1', { host: '127.0.0.1', port: 9000 })
    if (!disposing) stream.destroy()
  },
})

for (const [operation, name, expected] of [
  ['disable', 'stop-clean', ['listConversations', 'getConversation', 'abortConversationGuarded', 'cancelAsk', 'redact', 'nodeIpc.isOnline', 'nodeIpc.listNodes', 'openTunnel']],
  ['dispose', 'stop-dispose', ['listConversations', 'cancelAsk', 'abortConversationGuarded', 'nodeIpc.isOnline', 'nodeIpc.listNodes', 'openTunnel']],
] as const) {
  test(`${operation} stop window permits cleanup and releases open tunnels`, async t => {
    const { host, backend } = await openStopHost(t)
    const disposing = operation === 'dispose'
    const seen: string[] = []
    await host.register(stopPlugin(name, ctx => {
      if (disposing) ctx.configSchema({ type: 'object', additionalProperties: false, properties: { drainMode: { type: 'string', default: 'graceful' } } })
      const doc = ctx.doc<Record<string, unknown>>(disposing ? 'dispose-final' : 'probe', disposing ? {} : { phase: 'init' })
      const calls = cleanupCalls(ctx.host, disposing)
      return async () => {
        await Promise.resolve()
        if (disposing) assert.equal(ctx.getConfig().drainMode, 'graceful')
        for (const key of expected) {
          await calls[key]()
          seen.push(key)
        }
        if (disposing) {
          doc.set({ phase: 'stopped' })
          ctx.host.emitEvent('notification', { type: 'notification', level: 'info', title: 'stopped', body: 'bye' })
        } else ctx.host.emitEvent('probe.stopped', { by: ctx.pluginId })
      }
    }))
    if (disposing) await host.dispose()
    else await host.disable(`test:${name}`)
    assert.deepEqual(seen, expected)
    for (const call of [...expected, disposing ? 'emitEvent:notification' : 'emitEvent:probe.stopped']) assert.ok(backend.cleanCalls.includes(call), call)
    assert.equal(backend.openedTunnels.length, 1)
    assert.equal(backend.openedTunnels[0]?.destroyed, true)
  })
}

test('stop window blocks all new-work calls with 409 plugin_context_expired and zero backend calls', async (t) => {
  const { host, backend } = await openStopHost(t)
  const rejected: string[] = []
  await host.register(stopPlugin('stop-reject', (ctx) => {
    const channel = ctx.humanChannel({ label: 'Stop Channel' })
    return async () => {
      await Promise.resolve()
      const attempts: Array<[string, () => unknown]> = [
        ['spawnAgent', () => ctx.host.spawnAgent({ prompt: 'x' } as never)],
        ['deliverAgentReport', () => ctx.host.deliverAgentReport(1, 'late', { requestId: 'stop-window-probe', meta: { renderer: 'test:stop' } })],
        ['submitInputGuarded', () => ctx.host.submitInputGuarded(1, 'late')],
        ['updateConversationGuarded', () => ctx.host.updateConversationGuarded(1, { title: 'late' })],
        ['deleteConversationGuarded', () => ctx.host.deleteConversationGuarded(1)],
        ['setConversationRuntimeModel', () => ctx.host.setConversationRuntimeModel(1, { model: 'faux/faux-1' })],
        ['listModels', () => ctx.host.listModels()],
        ['createConversation', () => ctx.host.createConversation({ title: 'late' } as never)],
        ['dispatchTrigger', () => ctx.host.dispatchTrigger({ id: 'evt-1', source: 'webhook:test', targetConversationId: 1, text: 'hi', createdAt: 1 })],
        ['createAsk', () => ctx.host.createAsk({ conversationId: 1, ownerPluginId: 'x', title: 't' } as never)],
        ['execEnv', () => ctx.host.execEnv({ command: ['ls'] })],
        ['resetConversationGuarded', () => ctx.host.resetConversationGuarded(1)],
        ['compactConversationGuarded', () => ctx.host.compactConversationGuarded(1)],
        ['channel.submitInput', () => channel.submitInput(1, 'late')],
        ['channel.abortConversation', () => channel.abortConversation(1)],
        ['channel.resetConversation', () => channel.resetConversation(1)],
        ['channel.compactConversation', () => channel.compactConversation(1)],
        ['createArtifact', () => ctx.host.createArtifact(1, { name: 'late.txt', bytes: new Uint8Array([1]) })],
        ['readArtifact', () => ctx.host.readArtifact(1, 'art-late')],
        ['getConversationSubmission', () => ctx.host.getConversationSubmission(1, 'req-late')],
        ['searchConversations', () => ctx.host.searchConversations('late')],
        ['completeText', () => ctx.host.completeText({ conversationId: 1, systemPrompt: '', text: '' } as never)],
        ['withFileLock', () => ctx.host.withFileLock('/tmp/late', async () => 1)],
      ]
      const before = backend.cleanCalls.length
      for (const [label, run] of attempts) {
        await assert.rejects(async () => run(), isContextExpired, `${label} must reject with plugin_context_expired`)
        rejected.push(label)
      }
      assert.deepEqual(backend.cleanCalls.slice(before), [])
    }
  }))
  await host.disable('test:stop-reject')
  assert.equal(rejected.length, 23)
})

test('stop window closes after stop returns and isolates stale handles across re-enable epochs', async (t) => {
  const { host } = await openStopHost(t)
  let captured!: ProbeHandles
  await host.register(stopPlugin('stop-after', ctx => {
    captured = { host: ctx.host, doc: ctx.doc('probe', { phase: 'init' }) }
    return async () => { await Promise.resolve(); ctx.host.emitEvent('probe.stopped', { by: ctx.pluginId }) }
  }))
  await host.disable('test:stop-after')
  const stale = captured
  for (const call of [
    ...Object.values(cleanupCalls(stale.host, false)),
    () => stale.host.cancelAsk('a', 'cancelled'),
    () => stale.host.emitEvent('x', { type: 'x' }),
    () => stale.host.redact('x'),
    () => stale.doc.set({ phase: 'late' }),
  ]) await assert.rejects(async () => call(), isContextExpired)

  await host.enable('test:stop-after')
  await assert.rejects(async () => stale.host.listConversations(), isContextExpired)
  await assert.rejects(async () => stale.host.cancelAsk('a', 'cancelled'), isContextExpired)
  throwsCode(() => stale.doc.set({ phase: 'stale' }), 'plugin_context_expired')
  assert.ok(captured.host.listConversations().length >= 1)
  await assert.rejects(async () => stale.host.listConversations(), isContextExpired)
})

test('cleanup I/O failures inside stop propagate in diagnostics without swallowing', async (t) => {
  const { host, backend } = await openStopHost(t)
  const ioError = new HelmxError('node_unreachable', 'node remote-9 failed to connect', 502)
  await host.register(stopPlugin('stop-io', (ctx) => async () => {
    await ctx.host.openTunnel('remote-9', { host: '127.0.0.1', port: 9000 })
  }))
  backend.failNext = ioError
  const err = await rejectsCode(host.disable('test:stop-io'), 'plugin_service_stop_failed')
  const first = (err.details as { stopErrors?: Array<{ serviceId: string; error: { code?: string; message?: string } }> })?.stopErrors?.[0]
  assert.equal(first?.serviceId, 'svc')
  assert.equal(first?.error?.code, 'node_unreachable')
  assert.equal(first?.error?.message, ioError.message)
  assert.equal(host.get('test:stop-io')?.enabled, false)
})

test('PluginHost.stop() closes context after stopWindow and supports start()->stop()->start() & stop()->dispose()', async (t) => {
  const { host } = await openStopHost(t)
  let lifecycleCount = 0
  let stopWindowAllowed = false
  let stopWindowBlocked = false
  let runtimeHost!: ProbeHandles['host']
  let runtimeGetConfig!: () => Record<string, unknown>
  let runtimeDoc!: { set(value: { step: number }): void }

  await host.register({
    id: 'test:host-stop-window',
    name: 'host-stop-window',
    definePlugin(ctx) {
      ctx.configSchema({ type: 'object', additionalProperties: false, properties: { mode: { type: 'string', default: 'normal' } } })
      runtimeDoc = ctx.doc('progress', { step: 0 }, { public: true })
      runtimeHost = ctx.host
      runtimeGetConfig = () => ctx.getConfig()
      ctx.service({
        id: 'svc',
        start() { lifecycleCount += 1 },
        async stop() {
          stopWindowAllowed = runtimeHost.listConversations().length >= 1
          try { await runtimeHost.createConversation({ title: 'disallowed-in-stop' }) }
          catch (err) { stopWindowBlocked = isContextExpired(err) }
        },
      })
    },
  })
  assert.equal(lifecycleCount, 1)

  await host.stop()
  assert.equal(stopWindowAllowed, true)
  assert.equal(stopWindowBlocked, true)
  throwsCode(() => runtimeGetConfig(), 'plugin_context_closed', 409)
  throwsCode(() => runtimeDoc.set({ step: 2 }), 'plugin_context_expired')
  throwsCode(() => runtimeHost.listConversations(), 'plugin_context_expired')

  await host.stop()
  await host.start()
  assert.equal(lifecycleCount, 2)
  assert.ok(runtimeHost.listConversations().length >= 1)
  assert.equal(runtimeGetConfig()['mode'], 'normal')
  await host.stop()
})
