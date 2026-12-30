/**
 * Integration tests for global, dedicated & multiplexed document SSE lifecycle (`KernelRuntime` + HTTP hub):
 * disable/conversation.deleted/kernel.close termination, transient durable:false zero-SQLite path,
 * failed-while-enabled dependency cascading + recovery, and non-active plugin.changed summaries.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { deferred, withTimeout } from '@helmx/test-kit'
import { handleApi } from '@helmx/hub-http'
import { createModels } from '@earendil-works/pi-ai/models'
import { openAuthenticatedHub } from './helpers/http-api.js'
import type { PluginSessionDocHandle } from '@helmx/protocol'
import { openHelmxDatabase } from '../src/runtime/sqlite.js'
import type { CleanupRegistrar } from './helpers.js'
import { openTestRuntime, openTestRuntimeCtx, type TestRuntime } from './helpers/runtime-fixture.js'
import { makeTestPlugin } from './helpers/plugin-fixture.js'

// Use the pull-driven HTTP body directly so the socket cannot drain queued frames before teardown.
async function globalStream(t: CleanupRegistrar, kernel: TestRuntime, afterSeq?: number) {
  const query = afterSeq === undefined ? '' : `?afterSeq=${afterSeq}&bootId=${kernel.events.bootId}`
  const response = await handleApi(new Request(`http://hub/api/events${query}`), kernel, undefined, { authKind: 'user' })
  assert.equal(response.status, 200)
  const reader = response.body!.getReader()
  t.onTestFinished(() => reader.cancel().catch(() => {}))
  return async () => {
    const chunk = await withTimeout(reader.read(), 3000, 'expected SSE frame')
    assert.ok(!chunk.done)
    return new TextDecoder().decode(chunk.value)
  }
}

test('global SSE refuses old snapshots, queued updates and staged replay after same-ID registration', async t => {
  const kernel = await openTestRuntime(t)
  const id = 'p:replace'
  let write!: (value: string) => void
  await kernel.plugins.register(makeTestPlugin(id, ctx => {
    const doc = ctx.doc('data', 'old snapshot', { public: true, durable: false, project: () => 'masked' })
    write = doc.set
  }))
  const snapshot = await globalStream(t, kernel)
  const queued = await globalStream(t, kernel)
  assert.match(await queued(), /masked/)
  const cursor = kernel.events.seq
  write('old update')
  const replay = await globalStream(t, kernel, cursor)
  assert.match(await replay(), /event: resumed/)
  await kernel.plugins.unregister(id)
  const seen: string[] = []
  await kernel.plugins.register(makeTestPlugin(id, ctx => {
    const doc = ctx.doc('data', 'new snapshot', { public: true, durable: false, project: value => { seen.push(value); return value } })
    write = doc.set
  }))
  for (const pull of [snapshot, queued, replay]) await assert.rejects(pull, { code: 'plugin_doc_stale' })
  assert.deepEqual(seen, [])
  const fresh = await globalStream(t, kernel, cursor)
  write('new update')
  write('last update')
  assert.match(await fresh(), /event: snapshot[\s\S]*new snapshot/)
  assert.match(await fresh(), /event: plugin\.doc\.updated[\s\S]*new update/)
  assert.match(await fresh(), /event: plugin\.doc\.updated[\s\S]*last update/)
  assert.deepEqual(seen, ['new snapshot', 'new update', 'last update'])
})

test('resume past a disabled document samples a fresh snapshot and continues live', async t => {
  const kernel = await openTestRuntime(t)
  let write!: (value: string) => void
  await kernel.plugins.register(makeTestPlugin('p:gone', ctx => {
    write = ctx.doc('data', '', { public: true }).set
  }))
  const cursor = kernel.events.seq
  write('old update')
  await kernel.plugins.disable('p:gone')
  const fresh = await globalStream(t, kernel, cursor)
  const first = await fresh()
  assert.match(first, /event: snapshot/)
  assert.doesNotMatch(first, /old update/)
  kernel.events.publish('test:after-disable', {})
  assert.match(await fresh(), /event: test:after-disable/)
})

test('a pending global read survives hot enable and receives the projected startup value after activation', async t => {
  const kernel = await openTestRuntime(t)
  const started = deferred<void>(), finish = deferred<void>()
  const id = 'p:hot'
  await kernel.plugins.register(makeTestPlugin(id, ctx => {
    const doc = ctx.doc('data', '', { public: true, durable: false, project: value => `public-${value}` })
    ctx.service({ id: 'init', async start() {
      doc.set('loading')
      started.resolve()
      await finish.promise
      doc.set('ready')
    }, stop() {} })
  }), { enabled: false })
  const pull = await globalStream(t, kernel)
  assert.match(await pull(), /event: snapshot/)
  const pending = pull()
  const enabling = kernel.plugins.enable(id)
  try {
    await Promise.race([started.promise, enabling])
    kernel.events.publish('test:during-start', {})
    assert.match(await pending, /event: test:during-start/)
  } finally { finish.resolve(); await enabling }
  assert.match(await pull(), /event: plugin\.changed/)
  assert.match(await pull(), /event: plugin\.doc\.updated[\s\S]*public-ready/)

  await assert.rejects(kernel.plugins.register(makeTestPlugin('p:failed', ctx => {
    ctx.doc('data', '', { public: true }).set('uncommitted')
    throw new Error('registration failed')
  })), /registration failed/)
  kernel.events.publish('test:after-rollback', {})
  assert.match(await pull(), /event: test:after-rollback/)
})

async function openApp(t: CleanupRegistrar) {
  const { runtime: kernel } = await openTestRuntimeCtx(t, {
    prefix: 'helmx-sd-lifecycle-', useFaux: false, model: 'faux/faux-1', models: createModels() as never, autoResume: false,
  })
  let metrics!: PluginSessionDocHandle<{ n: number }>
  await kernel.plugins.register(makeTestPlugin('p:lifecycle', (ctx) => { metrics = ctx.sessionDoc('metrics', { n: 0 }, { public: true }) }))
  await kernel.start()
  const { hub, token } = await openAuthenticatedHub(t, kernel, 'sd-lifecycle-pass')
  return { kernel, url: hub.url, token, metrics }
}

const sseUrl = (url: string, cid: number, pluginId = 'p:lifecycle', docName = 'metrics') =>
  `${url}/api/plugins/${encodeURIComponent(pluginId)}/docs/${encodeURIComponent(docName)}/events?conversationId=${cid}`

const muxUrl = (url: string, subs: ReadonlyArray<{ pluginId: string; name: string; conversationId: number }>) =>
  `${url}/api/session-docs/events?${subs.map((s) => `sub=${encodeURIComponent(s.pluginId)}/${encodeURIComponent(s.name)}/${s.conversationId}`).join('&')}`

async function openSse(t: CleanupRegistrar, url: string, token: string) {
  const ac = new AbortController()
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' }, signal: ac.signal })
  assert.equal(res.status, 200)
  assert.ok(res.body)
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  const close = async () => { ac.abort(); await reader.cancel().catch(() => {}) }
  t.onTestFinished(close)

  const readUntil = async (pattern: RegExp | null, timeoutMs: number): Promise<string> => {
    const deadline = Date.now() + timeoutMs
    while (pattern === null || !pattern.test(buf)) {
      const rem = deadline - Date.now()
      if (rem <= 0) throw new Error(`Timed out waiting for ${pattern ?? 'SSE EOF'} (buffer=${JSON.stringify(buf)})`)
      const next = await withTimeout(reader.read(), rem, `Timed out waiting for ${pattern ?? 'SSE EOF'}`)
      if (next.done) {
        if (pattern === null) return buf
        throw new Error(`SSE stream closed before ${pattern} (buffer=${JSON.stringify(buf)})`)
      }
      buf += decoder.decode(next.value, { stream: true })
    }
    return buf
  }
  return { waitFor: (p: RegExp, ms = 10_000) => readUntil(p, ms), drain: (ms = 10_000) => readUntil(null, ms), close }
}

async function expectSseStatus(url: string, token: string, expected: number): Promise<void> {
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' } })
  assert.equal(res.status, expected)
  await res.arrayBuffer()
}

test.for(['disable', 'conversation.deleted', 'kernel.close'] as const)('dedicated SSE closes on %s', async (action, t) => {
  const { kernel, metrics, token, url } = await openApp(t)
  const id = action === 'conversation.deleted' ? (await kernel.conversations.createConversation({})).id : 1
  metrics.set(id, { n: 1 })
  const stream = sseUrl(url, id)
  const done = (await openSse(t, stream, token)).drain()
  if (action === 'disable') await kernel.plugins.disable('p:lifecycle')
  else if (action === 'conversation.deleted') await kernel.conversations.deleteConversation(id)
  else await kernel.close()
  assert.match(await done, /event: snapshot/)
  assert.equal(kernel.sessionDocEvents.subscriberCount, 0)
  if (action === 'disable') await expectSseStatus(stream, token, 404)
})

test('transient sessionDoc (durable: false): HTTP GET + dedicated SSE + conversation.deleted cleanup with zero SQLite rows', async (t) => {
  const app = await openApp(t)
  let transient!: PluginSessionDocHandle<{ step: number } | null>
  await app.kernel.plugins.register(makeTestPlugin('p:transient-http', (ctx) => { transient = ctx.sessionDoc('live', null, { public: true, durable: false }) }))
  const conv = await app.kernel.conversations.createConversation({})
  transient.set(conv.id, { step: 1 })

  const getRes = await fetch(`${app.url}/api/plugins/p%3Atransient-http/docs/live?conversationId=${conv.id}`, {
    headers: { authorization: `Bearer ${app.token}` },
  })
  assert.equal(getRes.status, 200)
  assert.deepEqual(((await getRes.json()) as { value: { step: number } }).value, { step: 1 })

  const readAll = (await openSse(t, sseUrl(app.url, conv.id, 'p:transient-http', 'live'), app.token)).drain()
  transient.set(conv.id, { step: 2 })
  await app.kernel.conversations.deleteConversation(conv.id)
  const text = await readAll
  assert.match(text, /event: snapshot/)
  assert.match(text, /"step":2/)

  await transient.flush()
  const db = await openHelmxDatabase(app.kernel.dataDir)
  t.onTestFinished(() => db.close().catch(() => {}))
  const rows = await db.db.all<{ conversation_id: number }>('SELECT conversation_id FROM helmx_plugin_session_docs WHERE plugin_id = ?', 'p:transient-http')
  assert.equal(rows.length, 0)
})

test('dedicated & multiplexed SSE: failed-while-enabled dependent closes matching streams, preserves active/config updates, and recovers', async (t) => {
  const app = await openApp(t)
  let depMetrics!: PluginSessionDocHandle<{ n: number }>
  let otherMetrics!: PluginSessionDocHandle<{ n: number }>
  await app.kernel.plugins.register({ id: 'p:base', definePlugin: () => {} })
  await app.kernel.plugins.register({
    id: 'p:dep', dependencies: ['p:base'],
    definePlugin: (ctx) => {
      ctx.configSchema({ type: 'object', additionalProperties: false, properties: { refreshMs: { type: 'number', default: 1_000 } } })
      depMetrics = ctx.sessionDoc('metrics', { n: 0 }, { public: true })
    },
  })
  await app.kernel.plugins.register(makeTestPlugin('p:other', (ctx) => { otherMetrics = ctx.sessionDoc('metrics', { n: 0 }, { public: true }) }))
  depMetrics.set(1, { n: 1 })
  otherMetrics.set(1, { n: 10 })

  const dep = await openSse(t, sseUrl(app.url, 1, 'p:dep'), app.token)
  const mux = await openSse(t, muxUrl(app.url, [
    { pluginId: 'p:dep', name: 'metrics', conversationId: 1 },
    { pluginId: 'p:other', name: 'metrics', conversationId: 1 },
  ]), app.token)
  const other = await openSse(t, sseUrl(app.url, 1, 'p:other'), app.token)

  await dep.waitFor(/event: snapshot[\s\S]*"n":1/)
  await mux.waitFor(/"pluginId":"p:dep"[\s\S]*"n":1/)
  await other.waitFor(/event: snapshot[\s\S]*"n":10/)

  await app.kernel.plugins.setConfig('p:dep', { refreshMs: 2_500 })
  depMetrics.set(1, { n: 2 })
  await dep.waitFor(/event: plugin\.session_doc\.updated[\s\S]*"n":2/)
  await mux.waitFor(/"action":"updated"[\s\S]*"pluginId":"p:dep"[\s\S]*"n":2/)

  const closed = Promise.all([dep.drain(), mux.drain()])
  await app.kernel.plugins.disable('p:base', { force: true })
  const failedSummary = app.kernel.plugins.get('p:dep')!
  assert.deepEqual([failedSummary.enabled, failedSummary.status, failedSummary.error?.code], [true, 'failed', 'plugin_dependency_not_enabled'])
  await closed

  assert.equal(app.kernel.sessionDocEvents.subscriberCount, 1)
  otherMetrics.set(1, { n: 11 })
  await other.waitFor(/event: plugin\.session_doc\.updated[\s\S]*"n":11/)
  await other.close()

  await app.kernel.plugins.disable('p:dep')
  await expectSseStatus(sseUrl(app.url, 1, 'p:dep'), app.token, 404)
  await app.kernel.plugins.enable('p:base')
  await app.kernel.plugins.enable('p:dep')
  assert.equal(app.kernel.plugins.get('p:dep')?.status, 'active')

  const recDep = await openSse(t, sseUrl(app.url, 1, 'p:dep'), app.token)
  const recMux = await openSse(t, muxUrl(app.url, [{ pluginId: 'p:dep', name: 'metrics', conversationId: 1 }]), app.token)
  await recDep.waitFor(/event: snapshot[\s\S]*"n":2/)
  await recMux.waitFor(/"action":"snapshot"[\s\S]*"pluginId":"p:dep"[\s\S]*"n":2/)
  depMetrics.set(1, { n: 3 })
  await recDep.waitFor(/event: plugin\.session_doc\.updated[\s\S]*"n":3/)
  await recMux.waitFor(/"action":"updated"[\s\S]*"pluginId":"p:dep"[\s\S]*"n":3/)
})

test('dedicated SSE: non-active plugin.changed summaries close streams while active summaries stay open', async (t) => {
  const app = await openApp(t)
  app.metrics.set(1, { n: 1 })
  const baseSummary = app.kernel.plugins.get('p:lifecycle')!
  const { status: _omitted, ...withoutStatus } = baseSummary

  for (const plugin of [
    { ...baseSummary, enabled: true, status: 'disabled' as const },
    { ...withoutStatus, enabled: true, error: { code: 'dependency_failed', message: 'dependency broken', stage: 'enable' } },
  ]) {
    const s = await openSse(t, sseUrl(app.url, 1), app.token)
    await s.waitFor(/event: snapshot[\s\S]*"n":1/)
    const closed = s.drain()
    app.kernel.events.publish('plugin.changed', { type: 'plugin.changed', plugin, ui: [] })
    await closed
    assert.equal(app.kernel.sessionDocEvents.subscriberCount, 0)
  }

  const active = await openSse(t, sseUrl(app.url, 1), app.token)
  await active.waitFor(/event: snapshot[\s\S]*"n":1/)
  app.kernel.events.publish('plugin.changed', { type: 'plugin.changed', plugin: { ...baseSummary, enabled: true, status: 'active' }, ui: [] })
  app.metrics.set(1, { n: 2 })
  await active.waitFor(/event: plugin\.session_doc\.updated[\s\S]*"n":2/)
})
