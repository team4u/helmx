/**
 * PluginClientContext 扩展契约测试（P1/P4）：
 * usePluginDoc / usePluginSessionDoc / usePluginDocState / callAction / submitInput /
 * getPluginDoc(Session) / composer / locale / openWorkbench / fetchRoute（含 401 隔离）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ComposerController } from '@helmx/protocol'
import { resetSessionDocSubscriptions, subscribeSessionDoc, type SessionDocKey } from '../src/lib/session-docs.js'
import { createPluginClientHostPort } from '../src/lib/plugin-client-host.js'
import { createPluginClientContext, PluginClientContext, usePluginDoc, usePluginDocState, usePluginSessionDoc, type PluginDocState } from '@helmx/plugin-client'
import { setStoredToken } from '../src/lib/api.js'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { stubFetch } from './helpers/fetch-stub.js'
import { deferred, jsonResponse, makePlugin } from './helpers/fixtures.js'
import { makeTestStore, stubStoreActions } from './helpers/store.js'
import { withStoreRoot } from './helpers/host-store.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

const e = React.createElement
ensureHappyDom()
afterEach(resetHappyDom)

async function withProbe<T>(store: HelmxExternalStore, ctx: ReturnType<typeof createPluginClientContext>, use: () => T, fn: (res: () => T | undefined) => void | Promise<void>): Promise<void> {
  let captured: T | undefined
  await withStoreRoot(store, e(PluginClientContext.Provider, { value: ctx }, e(() => { captured = use(); return null })), () => fn(() => captured))
}

test('usePluginDoc / usePluginSessionDoc / usePluginDocState：跨插件寻址、无会话守卫与 error -> retry -> ready', async (t) => {
  const ensured: Array<[string, string]> = []
  const docStore = makeTestStore({ pluginDocs: { 'test:plugin/status': { ok: 1 }, 'other:plugin/status': { ok: 2 } } })
  stubStoreActions(docStore, { ensurePluginDoc: async (p, d) => { ensured.push([p, d]); return undefined } })
  const docCtx = createPluginClientContext(createPluginClientHostPort(docStore), 'test:plugin', 1)
  await withProbe(docStore, docCtx, () => [usePluginDoc('status'), usePluginDoc('status', 'other:plugin'), usePluginDoc('missing')], (res) => {
    assert.deepEqual(res(), [{ ok: 1 }, { ok: 2 }, undefined])
    assert.deepEqual(ensured, [['test:plugin', 'missing']])
  })

  resetSessionDocSubscriptions()
  const opened: SessionDocKey[] = []
  const sessStore = makeTestStore({})
  stubStoreActions(sessStore, { subscribeSessionDoc: (k, l) => { opened.push(k); return subscribeSessionDoc(k, l) } })
  await withProbe(sessStore, createPluginClientContext(createPluginClientHostPort(sessStore), 'test:plugin', 7), () => usePluginSessionDoc('runs', { conversationId: 9 }), (res) => {
    assert.equal(res(), undefined)
    assert.deepEqual(opened, [{ pluginId: 'test:plugin', docName: 'runs', conversationId: 9 }])
  })
  await withProbe(sessStore, createPluginClientContext(createPluginClientHostPort(sessStore), 'test:plugin', undefined), () => usePluginSessionDoc('runs'), (res) => {
    assert.ok(res() === undefined && opened.length === 1)
  })

  let attempt = 0
  t.onTestFinished(stubFetch(async () => (++attempt === 1 ? jsonResponse({ error: { message: 'doc load boom' } }, 500) : jsonResponse({ pluginId: 'test:plugin', name: 'status', value: { count: 7 } }))))
  const stateStore = makeTestStore({ plugins: [makePlugin({ id: 'test:plugin', name: 'Test' })] })
  await withProbe<PluginDocState<{ count: number }>>(stateStore, createPluginClientContext(createPluginClientHostPort(stateStore), 'test:plugin', 1), () => usePluginDocState<{ count: number }>('status'), async (res) => {
    for (let i = 0; i < 20 && res()?.status !== 'error'; i++) await act(async () => {})
    assert.ok(res()?.status === 'error' && /doc load boom/.test(res()?.error ?? '') && res()?.data === undefined)
    act(() => { res()!.retry() })
    for (let i = 0; i < 20 && res()?.status !== 'ready'; i++) await act(async () => {})
    assert.deepEqual([res()?.status, res()?.data, res()?.error, attempt], ['ready', { count: 7 }, undefined, 2])
  })
})

test('createPluginClientContext：callAction、submitInput、getPluginDoc(Session)、composer、locale 与 openWorkbench', async (t) => {
  const actionCalls: unknown[] = []
  const store = makeTestStore({})
  stubStoreActions(store, { invokePluginAction: async (pluginId, actionId, input, conversationId) => { actionCalls.push({ pluginId, actionId, input, conversationId }); return { pong: true } } })
  const ctx = createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', 5)
  assert.deepEqual(await ctx.callAction('ping', { a: 1 }), { pong: true })
  await ctx.callAction('ping', {}, { pluginId: 'other:plugin', conversationId: 12 })
  assert.deepEqual(actionCalls, [{ pluginId: 'test:plugin', actionId: 'ping', input: { a: 1 }, conversationId: 5 }, { pluginId: 'other:plugin', actionId: 'ping', input: {}, conversationId: 12 }])
  await assert.rejects(async () => ctx.callAction('ping', {}, { conversationId: -3 }), /must be a positive integer/)

  const captured: Array<{ raw: string; body: unknown }> = []
  t.onTestFinished(stubFetch(async (input, init) => {
    const raw = String(input)
    captured.push({ raw, body: init?.body !== undefined ? JSON.parse(String(init.body)) : undefined })
    return raw.includes('/docs/') ? jsonResponse({ pluginId: 'p', name: 'd', conversationId: 9, value: { v: 1 } }) : jsonResponse({ submissionId: 1 })
  }))
  const ctx42 = createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', 42)
  await ctx42.submitInput('hello', { whenBusy: 'followUp' })
  await ctx42.submitInput('hi', { conversationId: 7 })
  const ctx9 = createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', 9)
  assert.deepEqual([await ctx9.getPluginDoc('status', 'other:plugin'), await ctx9.getPluginSessionDoc('runs')], [{ v: 1 }, { v: 1 }])
  assert.deepEqual(captured, [
    { raw: '/api/actions/core%3Aconversations/send', body: { conversationId: 42, input: { conversationId: 42, text: 'hello', whenBusy: 'followUp' } } },
    { raw: '/api/actions/core%3Aconversations/send', body: { conversationId: 7, input: { conversationId: 7, text: 'hi' } } },
    { raw: '/api/plugins/other%3Aplugin/docs/status', body: undefined },
    { raw: '/api/plugins/test%3Aplugin/docs/runs?conversationId=9', body: undefined },
  ])
  const ctxNone = createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', undefined)
  await assert.rejects(() => ctxNone.submitInput('x'), /submitInput has no target conversation/)
  await assert.rejects(() => ctxNone.getPluginSessionDoc('runs'), /getPluginSessionDoc has no target conversation/)

  const controller: ComposerController = { draft: '', attachments: [], sending: false, setDraft: () => {}, insertText: () => {}, submit: async () => {} }
  assert.equal(createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', 1, controller).composer, controller)
  assert.equal(createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', 1).composer, undefined)

  const ctxEn = createPluginClientContext(createPluginClientHostPort(makeTestStore({ locale: 'en' })), 'test:plugin', 1)
  const ctxZh = createPluginClientContext(createPluginClientHostPort(makeTestStore({ locale: 'zh-CN' })), 'test:plugin', 1)
  assert.deepEqual([ctxEn.locale, ctxEn.translate('plain'), ctxEn.translate({ en: 'Hi', 'zh-CN': '你好' }), ctxEn.translate({ 'zh-CN': '你好' }), ctxZh.locale, ctxZh.translate({ en: 'Hi', 'zh-CN': '你好' })], ['en', 'plain', 'Hi', '你好', 'zh-CN', '你好'])

  const wbStore = makeTestStore({})
  const wbCtx = createPluginClientContext(createPluginClientHostPort(wbStore), 'builtin:workflow', 1)
  wbCtx.openWorkbench('tasks', { runId: 'wf_99', nodeId: 'step1' })
  assert.deepEqual([wbStore.zustand.getState().workbench.workbenchOpen, wbStore.zustand.getState().workbench.workbenchTab, wbStore.zustand.getState().workbench.workbenchParams], [true, 'plugin:builtin:workflow/tasks', { tab: 'plugin:builtin:workflow/tasks', conversationId: 1, params: { runId: 'wf_99', nodeId: 'step1' } }])
  const prevRef = wbStore.zustand.getState().workbench.workbenchParams?.params
  wbCtx.openWorkbench('tasks', { runId: 'wf_99' })
  assert.notEqual(wbStore.zustand.getState().workbench.workbenchParams?.params, prevRef)
  wbStore.actions.setWorkbenchTab('artifacts'); assert.equal(wbStore.zustand.getState().workbench.workbenchParams, null)
  wbCtx.openWorkbench('tasks', { runId: 'wf_100' }); assert.deepEqual(wbStore.zustand.getState().workbench.workbenchParams?.params, { runId: 'wf_100' })
  wbCtx.closeWorkbench()
  assert.deepEqual([wbStore.zustand.getState().workbench.workbenchOpen, wbStore.zustand.getState().workbench.workbenchParams], [false, null])
})

test('插件成功提示仅在明确提供查看目标时展示入口', () => {
  const store = makeTestStore()
  try {
    const ctx = createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', 5)
    ctx.notify('Saved', 'success')
    ctx.notify('Created', 'success', { view: 'conversation:7' })
    ctx.notify('Failed', 'error', { body: 'Conflict' })
    assert.deepEqual(store.getNotices().map(({ level, body, view, target }) => [level, body, view, target]), [
      ['success', undefined, undefined, undefined],
      ['success', undefined, 'conversation:7', undefined],
      ['error', 'Conflict', undefined, { kind: 'conversation', conversationId: 5 }],
    ])
  } finally { store.dispose() }
})

test('ctx.fetchRoute：命名空间拼装、权威 Bearer 注入、二进制/SSE/FormData、路径越界与 401 登出隔离', async (t) => {
  const captured: Array<{ url: string; method?: string; headers: Headers; body: BodyInit | null | undefined }> = []
  let unauthorizedCount = 0; let autoLogout = true
  const store = makeTestStore({ authenticated: true })
  const onUnauth = () => { unauthorizedCount += 1; if (autoLogout) { store.prepareLogoutHistoryReset(); store.finishLogoutStateReset() } }
  window.addEventListener('helmx:unauthorized', onUnauth)

  const gates = { first: deferred<Response>(), second: deferred<Response>(), stale: deferred<Response>() }
  const started = { first: false, second: false, stale: false }
  const restoreFetch = stubFetch(async (input, init) => {
    const url = String(input)
    captured.push({ url, method: init?.method, headers: new Headers(init?.headers), body: init?.body })
    if (url.endsWith('/binary')) return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'Content-Type': 'application/octet-stream', 'X-Bin': 'yes' } })
    if (url.endsWith('/stream')) { const enc = new TextEncoder(); return new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode('data: chunk-1\n\n')); c.enqueue(enc.encode('data: chunk-2\n\n')); c.close() } }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }) }
    if (url.endsWith('/missing')) return jsonResponse({ error: { code: 'not_found' } }, 404)
    if (url.endsWith('/forbidden')) return jsonResponse({ error: { code: 'forbidden' } }, 403)
    if (url.endsWith('/concurrent-1')) { started.first = true; return gates.first.promise }
    if (url.endsWith('/concurrent-2')) { started.second = true; return gates.second.promise }
    if (url.endsWith('/stale-inflight')) { started.stale = true; return gates.stale.promise }
    if (url.endsWith('/plugin-upstream-401')) return new Response(JSON.stringify({ error: { code: 'upstream_expired', message: 'plugin 401' } }), { status: 401, headers: { 'Content-Type': 'application/json', 'X-Helmx-Plugin-Route': '1', 'X-Auth-Probe': 'plugin-401' } })
    if (url.endsWith('/protected') || url.endsWith('/public-check')) return new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'expired' } }), { status: 401, headers: { 'Content-Type': 'application/json', 'X-Auth-Probe': 'raw-401' } })
    return jsonResponse({ ok: true })
  })
  t.onTestFinished(() => { window.removeEventListener('helmx:unauthorized', onUnauth); restoreFetch(); setStoredToken(null) })

  const ctx = createPluginClientContext(createPluginClientHostPort(store), '@scope/my:plugin', 1)
  setStoredToken('host-secret-token')
  const callerHeaders = new Headers({ Authorization: 'Bearer spoofed-by-plugin', 'X-Custom': 'keep-me' })
  const okRes = await ctx.fetchRoute('/items/42?page=2&sort=desc', { headers: callerHeaders })
  assert.deepEqual([okRes.status, await okRes.json(), captured[0]!.url, captured[0]!.headers.get('Authorization'), captured[0]!.headers.get('X-Custom'), callerHeaders.get('Authorization')], [200, { ok: true }, '/api/plugins/%40scope%2Fmy%3Aplugin/routes/items/42?page=2&sort=desc', 'Bearer host-secret-token', 'keep-me', 'Bearer spoofed-by-plugin'])

  setStoredToken(null); await ctx.fetchRoute('/public/ping', { headers: { authorization: 'Bearer spoofed' } })
  assert.equal(captured[1]!.headers.get('Authorization'), null)

  setStoredToken('host-secret-token'); const form = new FormData(); form.append('name', 'demo.bin')
  await ctx.fetchRoute('/upload', { method: 'POST', body: form })
  assert.ok(captured[2]!.method === 'POST' && captured[2]!.body === form && captured[2]!.headers.get('Content-Type') === null && captured[2]!.headers.get('Authorization') === 'Bearer host-secret-token')

  const binRes = await ctx.fetchRoute('/binary')
  assert.equal(binRes.headers.get('X-Bin'), 'yes')
  assert.deepEqual(new Uint8Array(await binRes.arrayBuffer()), new Uint8Array([1, 2, 3, 4]))

  const sseRes = await ctx.fetchRoute('/stream')
  const reader = sseRes.body!.getReader(); const dec = new TextDecoder(); let collected = ''
  for (let c = await reader.read(); !c.done; c = await reader.read()) collected += dec.decode(c.value, { stream: true })
  assert.deepEqual([sseRes.headers.get('Content-Type'), collected, (await ctx.fetchRoute('/missing')).status], ['text/event-stream', 'data: chunk-1\n\ndata: chunk-2\n\n', 404])

  const beforeBad = captured.length
  for (const bad of ['../auth/status', '/a/../b', '//evil.test/x', 'relative', '/', '/items#frag', '/items\\a', '/a/%2e%2e/b']) await assert.rejects(() => ctx.fetchRoute(bad), /fetchRoute path/)
  assert.equal(captured.length, beforeBad)

  setStoredToken('tok-1')
  assert.deepEqual([(await ctx.fetchRoute('/ok')).status, (await ctx.fetchRoute('/forbidden')).status], [200, 403])
  const plugin401 = await ctx.fetchRoute('/plugin-upstream-401')
  assert.deepEqual([plugin401.status, plugin401.headers.get('X-Auth-Probe'), await plugin401.json(), unauthorizedCount, store.getAuthenticated()], [401, 'plugin-401', { error: { code: 'upstream_expired', message: 'plugin 401' } }, 0, true])

  const res401 = await ctx.fetchRoute('/protected')
  assert.deepEqual([unauthorizedCount, store.getAuthenticated(), res401.headers.get('X-Auth-Probe'), await res401.json()], [1, false, 'raw-401', { error: { code: 'unauthorized', message: 'expired' } }])
  assert.deepEqual([(await ctx.fetchRoute('/public-check')).status, unauthorizedCount], [401, 1])

  await store.onAuthenticated('tok-2')
  const [p1, p2] = [ctx.fetchRoute('/concurrent-1'), ctx.fetchRoute('/concurrent-2')]
  while (!started.first || !started.second) await Promise.resolve()
  gates.first.resolve(new Response('expired-1', { status: 401 })); assert.equal((await p1).status, 401)
  gates.second.resolve(new Response('expired-2', { status: 401 })); assert.equal((await p2).status, 401)
  assert.deepEqual([unauthorizedCount, store.getAuthenticated()], [2, false])

  await store.onAuthenticated('tok-old')
  const staleP = ctx.fetchRoute('/stale-inflight'); while (!started.stale) await Promise.resolve()
  store.prepareLogoutHistoryReset(); store.finishLogoutStateReset(); await store.onAuthenticated('tok-new')
  gates.stale.resolve(new Response('stale-expired', { status: 401 }))
  assert.deepEqual([(await staleP).status, unauthorizedCount, store.getAuthenticated()], [401, 2, true])

  autoLogout = false; assert.deepEqual([(await ctx.fetchRoute('/protected')).status, unauthorizedCount], [401, 3])
})
