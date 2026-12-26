/**
 * PluginHost docs & config tests: doc namespace isolation, JSON-safe boundaries, doc epoch guards,
 * transient ctx.doc/ctx.sessionDoc (durable: false), 2 MiB single-pass writes, ctx.getConfig(), and publicConfig redaction.
 */
import { rejectsCode, throwsCode } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import type { PluginDocHandle, PluginSessionDocHandle, PluginSummary } from '@helmx/protocol'
import type { PluginDocStore, PluginSessionDocStore } from '../src/plugins/index.js'
import { MemoryConfigStore, MemoryDocStore } from './helpers.js'
import { makeTestPlugin, openTestPluginHost } from './helpers/plugin-fixture.js'

test('doc namespace isolation, clone safety, and setConfig 501 / persistence', async (t) => {
  const { host, docs } = await openTestPluginHost(t)
  await host.register(makeTestPlugin('p:docs', (ctx) => {
    const doc = ctx.doc('counter', { n: 0, items: [] as string[] })
    doc.update((s) => ({ ...s, n: s.n + 1 }))
    doc.set({ n: 99, items: ['a'] })
    doc.get().items.push('MUTANT')
  }))
  await host.register({ id: 'p:docs2', definePlugin: (ctx) => { ctx.doc('counter', { n: 0, items: [] as string[] }).update((s) => ({ ...s, n: s.n + 5 })) } })
  assert.deepEqual(docs.get('p:docs:counter', { n: -1, items: [] as string[] }), { n: 99, items: ['a'] })
  assert.equal(docs.get('p:docs2:counter', { n: -1, items: [] as string[] }).n, 5)
  await rejectsCode(() => host.setConfig('p:docs', { k: 1 }), 'config_store_unavailable', 501)

  const store = new MemoryConfigStore()
  const { host: cfgHost } = await openTestPluginHost(t, { config: store })
  await cfgHost.register({ id: 'p:cfg2', definePlugin: (ctx) => { ctx.configSchema({ type: 'object', additionalProperties: false, properties: { token: { type: 'string', 'x-helmx': { secret: true } } } }) } })
  await cfgHost.setConfig('p:cfg2', { token: 'abc' })
  assert.deepEqual(store.get('p:cfg2'), { token: 'abc' })
  assert.equal((cfgHost.getConfigSchema('p:cfg2')['properties'] as Record<string, { type: string }>).token?.type, 'string')
})

test('JSON-safe boundaries reject non-JSON values across ui specs, docs, and action outputs', async (t) => {
  const { host, docs } = await openTestPluginHost(t)
  const cycle: Record<string, unknown> = { id: 'x' }
  cycle.self = cycle

  for (const [label, spec] of [
    ['Map', { id: 'x', json: { m: new Map([[1, 2]]) } }],
    ['Set', { id: 'x', json: { s: new Set([1]) } }],
    ['Date', { id: 'x', json: { d: new Date(0) } }],
    ['BigInt', { id: 'x', json: { b: 10n } }],
    ['undefined', { id: 'x', json: { u: undefined } }],
    ['NaN', { id: 'x', json: { n: NaN } }],
    ['fn', { id: 'x', cb: () => 1 }],
    ['cycle', cycle],
  ] as Array<[string, unknown]>) {
    await rejectsCode(() => host.register({ id: `p:ui-${label}`, definePlugin: (ctx) => void ctx.ui.screen(spec as never) }), 'invalid_ui_spec')
  }
  await host.register({ id: 'p:ui-ok', definePlugin: (ctx) => { ctx.ui.screen({ id: 'fine', label: 'Fine', nums: [1, 2.5], nil: null, s: 'x' } as never) } })
  assert.equal(host.listUi().length, 1)
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(host.listUi())))

  await rejectsCode(() => host.register({ id: 'p:doc-bad-init', definePlugin: (ctx) => { ctx.doc('m', { m: new Map() } as never) } }), 'invalid_json_value')
  assert.equal(host.list().some((p) => p.id === 'p:doc-bad-init'), false)

  let doc!: PluginDocHandle<{ n: number; items: string[] }>
  await host.register({ id: 'p:doc', definePlugin: (ctx) => { doc = ctx.doc('k', { n: 0, items: [] }) } })
  doc.set({ n: 1, items: ['a'] })
  for (const bad of [{ n: NaN, items: [] }, { n: 1, items: ['a'], d: new Date() }, { n: 1, items: [], extra: undefined }]) {
    throwsCode(() => doc.set(bad as never), 'invalid_json_value')
  }
  throwsCode(() => doc.update(() => ({ n: 1, items: [10n as unknown as string] })), 'invalid_json_value')
  assert.deepEqual(docs.get('p:doc:k', { n: -1, items: [] }), { n: 1, items: ['a'] })
  doc.get().items.push('MUT')
  assert.deepEqual(docs.get('p:doc:k', { n: -1, items: [] }).items, ['a'])

  await host.register(makeTestPlugin('p:out', (ctx) => {
    for (const [id, result] of [['map-out', { m: new Map([[1, 2]]) }], ['undef-out', { a: 1, b: undefined }]] as const) {
      ctx.action({ id, description: 'x', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => result as never })
    }
  }))
  await rejectsCode(() => host.invokeAction('p:out', 'map-out', {}), 'invalid_json_value')
  await rejectsCode(() => host.invokeAction('p:out', 'undef-out', {}), 'invalid_json_value')
})

test('doc lifecycle regression: unregister + re-register expires old handle with zero side effects', async (t) => {
  const { host, docs, eventPayloads } = await openTestPluginHost(t)
  let oldH!: PluginDocHandle<{ count: number }>
  let newH!: PluginDocHandle<{ count: number }>

  await host.register({ id: 'p:doc-lc', definePlugin: (ctx) => { oldH = ctx.doc('state', { count: 10 }, { public: true }) } })
  oldH.set({ count: 20 })
  await host.unregister('p:doc-lc')
  eventPayloads.length = 0
  const storeBefore = docs.get('p:doc-lc:state', null)

  await host.register({ id: 'p:doc-lc', definePlugin: (ctx) => { newH = ctx.doc('state', { count: 100 }, { public: true }) } })
  assert.deepEqual(newH.get(), { count: 20 })
  for (const fn of [() => oldH.get(), () => oldH.set({ count: 999 }), () => oldH.update((s) => ({ count: s.count + 1 }))]) {
    throwsCode(fn, 'plugin_context_expired')
  }
  await rejectsCode(() => oldH.flush(), 'plugin_context_expired')
  assert.deepEqual(docs.get('p:doc-lc:state', null), storeBefore)
  assert.equal(eventPayloads.filter((e) => e.type === 'plugin.doc.updated').length, 0)

  newH.set({ count: 42 })
  await newH.flush()
  assert.deepEqual(docs.get('p:doc-lc:state', null), { count: 42 })
})

test('transient durable: false on ctx.doc & ctx.sessionDoc performs zero store I/O and cleans up on delete/disable', async (t) => {
  // 1. Global transient ctx.doc
  const spyDocs = new MemoryDocStore()
  const reads = vi.spyOn(spyDocs, 'get')
  const deletes = vi.spyOn(spyDocs, 'deletePlugin')
  const assertNoIO = () => {
    assert.deepEqual([reads.mock.calls, deletes.mock.calls, spyDocs.writes, spyDocs.flushCount], [[], [], [], 0])
  }
  const { host: docHost, eventPayloads: docEvs } = await openTestPluginHost(t, { docs: spyDocs })
  let privDoc!: PluginDocHandle<{ count: number }>
  let pubDoc!: PluginDocHandle<{ phase: string; items: string[] }>
  await docHost.register(makeTestPlugin('p:tg', (ctx) => {
    privDoc = ctx.doc('priv', { count: 0 }, { durable: false })
    pubDoc = ctx.doc('pub', { phase: 'idle', items: [] as string[] }, { public: true, durable: false })
  }))
  await rejectsCode(() => docHost.register({ id: 'p:bad-d', definePlugin: (ctx) => { ctx.doc('bad', {}, { durable: 'yes' as never }) } }), 'invalid_doc_spec')
  const initial = { phase: 'idle', items: [] }
  assert.deepEqual(docHost.listPublicDocs(), [{ pluginId: 'p:tg', name: 'pub', value: initial }])
  privDoc.set({ count: 7 })
  pubDoc.set({ phase: 'starting', items: ['x'] })
  pubDoc.update((p) => ({ ...p, phase: 'active' }))
  pubDoc.get().items.push('MUTATED')
  assert.deepEqual([privDoc.get(), pubDoc.get(), docHost.getPublicDoc('p:tg', 'pub').value], [{ count: 7 }, { phase: 'active', items: ['x'] }, { phase: 'active', items: ['x'] }])
  const updates = docEvs.filter((e) => e.type === 'plugin.doc.updated')
  assert.deepEqual(updates.map((e) => (e.payload as { doc: { name: string } }).doc.name), ['pub', 'pub'])
  assert.deepEqual(docHost.listPublicDocs(), [{ pluginId: 'p:tg', name: 'pub', value: pubDoc.get() }])
  throwsCode(() => pubDoc.set({ phase: 'bad', items: [undefined as never] }), 'invalid_json_value')
  throwsCode(() => pubDoc.set({ phase: 'huge', items: ['a'.repeat(2 * 1024 * 1024 + 100)] }), 'plugin_doc_too_large')
  await pubDoc.flush()
  assertNoIO()
  await docHost.disable('p:tg')
  throwsCode(() => pubDoc.get(), 'plugin_context_expired')
  throwsCode(() => docHost.getPublicDoc('p:tg', 'pub'), 'plugin_doc_not_found')
  await docHost.enable('p:tg')
  assert.deepEqual(docHost.getPublicDoc('p:tg', 'pub').value, initial)
  assert.deepEqual(pubDoc.get(), initial)
  assertNoIO()

  // 2. Session transient ctx.sessionDoc (with and without sessionDocs store)
  const sessionOps: string[] = []
  const backing = new Map<string, string>([['p:ts:speed:1', JSON.stringify({ tps: 999 })]])
  const spySessionDocs: PluginSessionDocStore = {
    get: (p, n, c) => { sessionOps.push(`get:${p}:${n}:${c}`); return backing.get(`${p}:${n}:${c}`) },
    put: (p, n, c, v) => { sessionOps.push(`put:${p}:${n}:${c}`); backing.set(`${p}:${n}:${c}`, v) },
    delete: (p, n, c) => { sessionOps.push(`delete:${p}:${n}:${c}`); backing.delete(`${p}:${n}:${c}`) },
    deletePlugin: (p) => { sessionOps.push(`deletePlugin:${p}`) },
    listConversationIds: (p, n) => { sessionOps.push(`list:${p}:${n}`); return [] },
    flush: async () => { sessionOps.push('flush') },
  }
  const deletedListeners = new Set<(payload: unknown) => void>()
  const hostOverrides = {
    onEvent(type: string, listener: (payload: unknown) => void | Promise<void>) {
      if (type !== 'conversation.deleted') return () => {}
      deletedListeners.add(listener as (payload: unknown) => void)
      return () => { deletedListeners.delete(listener as (payload: unknown) => void) }
    },
  }
  const { host: noStoreHost } = await openTestPluginHost(t, { hostOverrides })
  await noStoreHost.register({ id: 'p:ts-none', definePlugin: (ctx) => { ctx.sessionDoc('s', { n: 0 }, { public: true, durable: false }).set(1, { n: 5 }) } })
  assert.deepEqual(noStoreHost.getPublicSessionDoc('p:ts-none', 's', 1).value, { n: 5 })

  const { host: sHost } = await openTestPluginHost(t, { hostOverrides, sessionDocs: spySessionDocs })
  let sh!: PluginSessionDocHandle<{ tps: number } | null>
  await sHost.register({ id: 'p:ts', definePlugin: (ctx) => { sh = ctx.sessionDoc('speed', null, { public: true, durable: false }) } })
  sh.set(1, { tps: 42 }); sh.set(2, { tps: 84 })
  assert.deepEqual([sHost.getPublicSessionDoc('p:ts', 'speed', 1).value, sessionOps], [{ tps: 42 }, []])
  for (const l of deletedListeners) l({ type: 'conversation.deleted', conversationId: 1 })
  assert.deepEqual([sHost.getPublicSessionDoc('p:ts', 'speed', 1).value, sHost.getPublicSessionDoc('p:ts', 'speed', 2).value], [null, { tps: 84 }])
  await sHost.disable('p:ts')
  throwsCode(() => sHost.getPublicSessionDoc('p:ts', 'speed', 2), 'plugin_doc_not_found')
  await sHost.enable('p:ts')
  assert.deepEqual([sHost.getPublicSessionDoc('p:ts', 'speed', 2).value, sessionOps.filter((op) => op !== 'flush')], [null, []])
})

test('PluginSummary.publicConfig redaction, ctx.doc.set single-pass setJson, and ctx.getConfig lifecycle', async (t) => {
  // 1. publicConfig filtering, redaction & plugin.changed updates
  const cfgStore = new MemoryConfigStore()
  cfgStore.set('p:cfg-mixed', { apiKey: 'sk-live-secret', note: 'token is sk-live-secret', windowMs: 2_000, undeclaredKey: 'ignored' })
  const { host, eventPayloads } = await openTestPluginHost(t, {
    config: cfgStore,
    redactText: (text) => text.replaceAll('sk-live-secret', '[REDACTED]'),
  })
  await host.register({ id: 'p:cfg-no-schema', definePlugin: () => {} })
  await host.register({ id: 'p:cfg-secret-only', definePlugin: (ctx) => { ctx.configSchema({ type: 'object', additionalProperties: false, properties: { token: { type: 'string', 'x-helmx': { secret: true } } } }) } })
  await host.register(makeTestPlugin('p:cfg-mixed', (ctx) => {
    ctx.configSchema({ type: 'object', additionalProperties: false, properties: {
      windowMs: { type: 'number', default: 1_000 },
      label: { type: 'string', default: 'fast' },
      note: { type: 'string' },
      apiKey: { type: 'string', 'x-helmx': { secret: true } },
    } })
  }))
  assert.deepEqual([host.get('p:cfg-no-schema')?.publicConfig, host.get('p:cfg-secret-only')?.publicConfig], [undefined, undefined])
  assert.deepEqual(host.get('p:cfg-mixed')?.publicConfig, { windowMs: 2_000, label: 'fast', note: 'token is [REDACTED]' })
  assert.equal('apiKey' in (host.get('p:cfg-mixed')?.publicConfig ?? {}) || 'undeclaredKey' in (host.get('p:cfg-mixed')?.publicConfig ?? {}), false)

  const changedStart = eventPayloads.filter((e) => e.type === 'plugin.changed').length
  await host.setConfig('p:cfg-mixed', { windowMs: 3_500, apiKey: 'sk-live-secret', note: null })
  assert.deepEqual(host.get('p:cfg-mixed')!.publicConfig, { windowMs: 3_500, label: 'fast' })
  const afterSet = eventPayloads.filter((e) => e.type === 'plugin.changed').slice(changedStart)
  assert.equal(afterSet.length, 1)
  assert.deepEqual((afterSet[0]!.payload as { plugin: PluginSummary }).plugin.publicConfig, { windowMs: 3_500, label: 'fast' })
  await host.setConfig('p:cfg-mixed', { windowMs: 4_000, label: 'turbo', apiKey: 'another-secret' })
  const lastPub = (eventPayloads.filter((e) => e.type === 'plugin.changed').at(-1)!.payload as { plugin: PluginSummary }).plugin.publicConfig
  assert.deepEqual(lastPub, { windowMs: 4_000, label: 'turbo' })
  assert.equal('apiKey' in (lastPub ?? {}), false)

  // 2. Single-pass setJson bypasses store.set and enforces 2 MiB limit before writing
  const setJsonCalls: Array<{ key: string; json: string }> = []
  let fallbackSetCalls = 0
  const raw = new Map<string, string>()
  const fastStore: PluginDocStore = {
    get: <T>(k: string, init: T): T => (raw.has(k) ? (JSON.parse(raw.get(k)!) as T) : init),
    set: () => { fallbackSetCalls += 1 },
    setJson: (key, json) => { setJsonCalls.push({ key, json }); raw.set(key, json) },
    deletePlugin: () => {},
    flush: async () => {},
  }
  const { host: fastHost, eventPayloads: fastEvs } = await openTestPluginHost(t, { docs: fastStore as never })
  let fastH!: PluginDocHandle<{ items: number[]; pad?: string }>
  await fastHost.register({ id: 'p:fast-doc', definePlugin: (ctx) => { fastH = ctx.doc('board', { items: [] }, { public: true }) } })
  const input = { items: [1, 2, 3] }
  fastH.set(input); input.items.push(999)
  assert.equal(fallbackSetCalls, 0)
  assert.deepEqual(setJsonCalls, [{ key: 'p:fast-doc:board', json: JSON.stringify({ items: [1, 2, 3] }) }])
  assert.deepEqual(fastH.get(), { items: [1, 2, 3] })
  assert.deepEqual((fastEvs.find((e) => e.type === 'plugin.doc.updated')!.payload as { doc: { value: unknown } }).doc.value, { items: [1, 2, 3] })
  throwsCode(() => fastH.set({ items: [], pad: 'x'.repeat(2 * 1024 * 1024 + 64) }), 'plugin_doc_too_large')
  assert.equal(setJsonCalls.length, 1)

  // 3. ctx.getConfig(): defaults, cloning, stopWindow, and 409 plugin_context_closed
  const store2 = new MemoryConfigStore()
  store2.set('p:cfg-ctx', { custom: 'persisted', retries: 5, unsetKey: undefined })
  const { host: h2 } = await openTestPluginHost(t, { config: store2 })
  let defineCfg: Record<string, unknown> | undefined
  let stopCfg: Record<string, unknown> | undefined
  let capturedGet!: () => Record<string, unknown>
  await h2.register(makeTestPlugin('p:cfg-ctx', (ctx) => {
    capturedGet = () => ctx.getConfig()
    ctx.configSchema({ type: 'object', additionalProperties: false, properties: {
      mode: { type: 'string', default: 'fast' },
      retries: { type: 'number', default: 2 },
      tags: { type: 'array', items: { type: 'string' }, default: ['alpha'] },
      unsetKey: { type: 'string', default: 'fallback' },
      apiKey: { type: 'string', 'x-helmx': { secret: true } },
      custom: { type: 'string' },
    } })
    defineCfg = ctx.getConfig()
    ctx.action({ id: 'read_cfg', description: 'R', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ctx.getConfig() })
    ctx.service({ id: 'svc', start() {}, stop() { stopCfg = ctx.getConfig() } })
  }))
  assert.deepEqual(defineCfg, { mode: 'fast', retries: 5, tags: ['alpha'], unsetKey: 'fallback', custom: 'persisted' })
  const runtimeCfg = capturedGet()
  assert.deepEqual(runtimeCfg, h2.getConfig('p:cfg-ctx'))
  ;(runtimeCfg['tags'] as string[]).push('mutated')
  assert.deepEqual([capturedGet()['tags'], h2.getConfig('p:cfg-ctx')['tags']], [['alpha'], ['alpha']])
  await h2.setConfig('p:cfg-ctx', { mode: 'deep', tags: ['beta'] })
  const afterRead = (await h2.invokeAction('p:cfg-ctx', 'read_cfg', {})) as Record<string, unknown>
  assert.deepEqual([afterRead['mode'], afterRead['tags']], ['deep', ['beta']])

  const staleGet = capturedGet
  await h2.disable('p:cfg-ctx')
  assert.equal(stopCfg?.['mode'], 'deep')
  throwsCode(() => staleGet(), 'plugin_context_closed', 409)
  await h2.enable('p:cfg-ctx')
  throwsCode(() => staleGet(), 'plugin_context_closed', 409)
  assert.equal(capturedGet()['mode'], 'deep')

  let disabledDefCfg: Record<string, unknown> | undefined
  let disabledStale!: () => Record<string, unknown>
  await h2.register(makeTestPlugin('p:cfg-disabled', (ctx) => { ctx.configSchema({ type: 'object', additionalProperties: false, properties: { level: { type: 'string', default: 'info' } } }); disabledDefCfg = ctx.getConfig(); disabledStale = () => ctx.getConfig() }), { enabled: false })
  assert.deepEqual(disabledDefCfg, { level: 'info' })
  throwsCode(() => disabledStale(), 'plugin_context_closed', 409)
})
