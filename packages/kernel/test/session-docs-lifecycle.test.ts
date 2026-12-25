/**
 * Integration tests for dedicated & multiplexed sessionDoc SSE lifecycle (`KernelRuntime` + HTTP hub):
 * disable/conversation.deleted/kernel.close termination, transient durable:false zero-SQLite path,
 * failed-while-enabled dependency cascading + recovery, and non-active plugin.changed summaries.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createModels } from '@earendil-works/pi-ai/models'
import { startHub } from '@helmx/hub-http'
import type { PluginSessionDocHandle } from '@helmx/protocol'
import { openHelmxDatabase } from '../src/runtime/sqlite.js'
import type { CleanupRegistrar } from './helpers.js'
import { openTestRuntimeCtx, type TestRuntime } from './helpers/runtime-fixture.js'
import { makeTestPlugin } from './helpers/plugin-fixture.js'

interface App {
  kernel: TestRuntime
  url: string
  token: string
  metrics: PluginSessionDocHandle<{ n: number }>
}

interface SseStream {
  waitFor(pattern: RegExp, timeoutMs?: number): Promise<string>
  drain(timeoutMs?: number): Promise<string>
  close(): Promise<void>
}

async function openApp(t: CleanupRegistrar): Promise<App> {
  const { runtime: kernel } = await openTestRuntimeCtx(t, {
    prefix: 'helmx-sd-lifecycle-', useFaux: false, model: 'faux/faux-1', models: createModels() as never, autoResume: false,
  })
  let metrics!: PluginSessionDocHandle<{ n: number }>
  await kernel.plugins.register(makeTestPlugin('p:lifecycle', (ctx) => { metrics = ctx.sessionDoc('metrics', { n: 0 }, { public: true }) }))
  await kernel.start()
  const hub = await startHub({ kernel: kernel as never, port: 0 })
  t.onTestFinished(() => hub.close().catch(() => {}))
  const setup = await fetch(`${hub.url}/api/auth/setup`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'sd-lifecycle-pass' }),
  })
  const { token } = (await setup.json()) as { token: string }
  return { kernel, url: hub.url, token, metrics }
}

const sseUrl = (url: string, cid: number, pluginId = 'p:lifecycle', docName = 'metrics') =>
  `${url}/api/plugins/${encodeURIComponent(pluginId)}/docs/${encodeURIComponent(docName)}/events?conversationId=${cid}`

const muxUrl = (url: string, subs: ReadonlyArray<{ pluginId: string; name: string; conversationId: number }>) =>
  `${url}/api/session-docs/events?${subs.map((s) => `sub=${encodeURIComponent(s.pluginId)}/${encodeURIComponent(s.name)}/${s.conversationId}`).join('&')}`

async function openSse(t: CleanupRegistrar, url: string, token: string): Promise<SseStream> {
  const ac = new AbortController()
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' }, signal: ac.signal })
  assert.equal(res.status, 200)
  const reader = (res.body as ReadableStream<Uint8Array>).getReader()
  const decoder = new TextDecoder()
  let buf = ''
  const close = async () => { ac.abort(); await reader.cancel().catch(() => {}) }
  t.onTestFinished(close)

  const readUntil = async (pattern: RegExp | null, timeoutMs: number): Promise<string> => {
    const deadline = Date.now() + timeoutMs
    while (pattern === null || !pattern.test(buf)) {
      const rem = deadline - Date.now()
      if (rem <= 0) throw new Error(`Timed out waiting for ${pattern ?? 'SSE EOF'} (buffer=${JSON.stringify(buf)})`)
      let timer: ReturnType<typeof setTimeout> | undefined
      const next = await Promise.race([
        reader.read(),
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`Timed out waiting for ${pattern ?? 'SSE EOF'}`)), rem) }),
      ]).finally(() => { if (timer !== undefined) clearTimeout(timer) })
      if (next.done) {
        if (pattern === null) return buf
        throw new Error(`SSE stream closed before ${pattern} (buffer=${JSON.stringify(buf)})`)
      }
      buf += decoder.decode(next.value, { stream: true })
    }
    return buf
  }
  return { waitFor: (p, ms = 10_000) => readUntil(p, ms), drain: (ms = 10_000) => readUntil(null, ms), close }
}

async function expectSseStatus(url: string, token: string, expected: number): Promise<void> {
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' } })
  assert.equal(res.status, expected)
  await res.arrayBuffer()
}

test('dedicated SSE: closes on plugin disable (with 404 reconnect), conversation.deleted, and kernel.close()', async (t) => {
  const app1 = await openApp(t)
  app1.metrics.set(1, { n: 1 })
  const done1 = (await openSse(t, sseUrl(app1.url, 1), app1.token)).drain()
  await app1.kernel.plugins.disable('p:lifecycle')
  assert.match(await done1, /event: snapshot/)
  await expectSseStatus(sseUrl(app1.url, 1), app1.token, 404)

  const app2 = await openApp(t)
  const conv = await app2.kernel.conversations.createConversation({})
  app2.metrics.set(conv.id, { n: 1 })
  const done2 = (await openSse(t, sseUrl(app2.url, conv.id), app2.token)).drain()
  await app2.kernel.conversations.deleteConversation(conv.id)
  assert.match(await done2, /event: snapshot/)

  const app3 = await openApp(t)
  app3.metrics.set(1, { n: 1 })
  const done3 = (await openSse(t, sseUrl(app3.url, 1), app3.token)).drain()
  await app3.kernel.close()
  assert.match(await done3, /event: snapshot/)
  assert.equal(app3.kernel.sessionDocEvents.subscriberCount, 0)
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
