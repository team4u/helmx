/**
 * PluginClientContext 扩展契约测试（P1/P4）：
 * - usePluginDoc / usePluginSessionDoc / usePluginDocState；
 * - createPluginClientContext：callAction、submitInput、getPluginDoc(Session)、composer、locale/translate、
 *   openWorkbench、fetchRoute（鉴权注入、二进制/SSE、路径越界与 401 登出隔离）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ComposerController } from '@helmx/protocol'
import { resetSessionDocSubscriptions, subscribeSessionDoc, type SessionDocKey } from '../src/lib/session-docs.js'
import { createPluginClientHostPort } from '../src/lib/plugin-client-host.js'
import {
  createPluginClientContext,
  PluginClientContext,
  usePluginDoc,
  usePluginDocState,
  usePluginSessionDoc,
  type PluginDocState,
} from '@helmx/plugin-client'
import { setStoredToken } from '../src/lib/api.js'
import { ensureHappyDom, mountDomRoot } from './helpers/dom-harness.js'
import { stubFetch } from './helpers/fetch-stub.js'
import { deferred, jsonResponse, makePlugin } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'
import type { HelmxExternalStore, HelmxStoreActions } from '../src/lib/helmx-store.js'

const e = React.createElement
ensureHappyDom()

function spyAction<K extends keyof HelmxStoreActions>(
  store: HelmxExternalStore,
  key: K,
  impl: HelmxStoreActions[K],
): void {
  ;(store.actions as unknown as Record<K, HelmxStoreActions[K]>)[key] = impl
}

async function mountProbe<T>(
  store: HelmxExternalStore,
  ctxValue: ReturnType<typeof createPluginClientContext>,
  use: () => T,
) {
  let captured: T | undefined
  function Probe(): React.ReactNode {
    captured = use()
    return e('div', null, String(JSON.stringify(captured)?.slice(0, 80) ?? ''))
  }
  const mounted = await mountDomRoot(
    e(HostStoreProviders, { value: store }, e(PluginClientContext.Provider, { value: ctxValue }, e(Probe))),
  )
  return { result: () => captured, unmount: mounted.unmount }
}

test('usePluginDoc：省略 pluginId 用 ctx 插件，显式 pluginId 跨插件订阅', async () => {
  const ensured: Array<[string, string]> = []
  const store = makeTestStore({
    pluginDocs: { 'test:plugin/status': { ok: 1 }, 'other:plugin/status': { ok: 2 } },
  })
  spyAction(store, 'ensurePluginDoc', async (pluginId, docName) => {
    ensured.push([pluginId, docName])
    return undefined
  })
  const ctx = createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', 1)
  const p1 = await mountProbe(store, ctx, () => usePluginDoc('status'))
  const p2 = await mountProbe(store, ctx, () => usePluginDoc('status', 'other:plugin'))
  const p3 = await mountProbe(store, ctx, () => usePluginDoc('missing'))
  try {
    assert.deepEqual(p1.result(), { ok: 1 })
    assert.deepEqual(p2.result(), { ok: 2 })
    assert.equal(p3.result(), undefined)
    assert.deepEqual(ensured, [['test:plugin', 'missing']])
  } finally {
    p1.unmount()
    p2.unmount()
    p3.unmount()
  }
})

test('usePluginSessionDoc：继承 ctx 插件与会话；显式覆写；无会话不开流', async () => {
  resetSessionDocSubscriptions()
  const opened: SessionDocKey[] = []
  const store = makeTestStore({})
  spyAction(store, 'subscribeSessionDoc', (key, listener) => {
    opened.push(key)
    return subscribeSessionDoc(key, listener)
  })
  const ctx = createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', 7)
  const p1 = await mountProbe(store, ctx, () => usePluginSessionDoc('runs', { conversationId: 9 }))
  assert.equal(p1.result(), undefined)
  assert.deepEqual(opened, [{ pluginId: 'test:plugin', docName: 'runs', conversationId: 9 }])
  p1.unmount()

  const ctxNoConv = createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', undefined)
  const p2 = await mountProbe(store, ctxNoConv, () => usePluginSessionDoc('runs'))
  assert.equal(p2.result(), undefined)
  assert.equal(opened.length, 1)
  p2.unmount()
})

test('callAction 第三参：跨插件寻址与显式会话', async () => {
  const calls: Array<{ pluginId: string; actionId: string; input: unknown; conversationId?: number }> = []
  const store = makeTestStore({})
  spyAction(store, 'invokePluginAction', async (pluginId, actionId, input, conversationId) => {
    calls.push({ pluginId, actionId, input, conversationId })
    return { pong: true }
  })
  const ctx = createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', 5)
  assert.deepEqual(await ctx.callAction('ping', { a: 1 }), { pong: true })
  assert.deepEqual(calls[0], { pluginId: 'test:plugin', actionId: 'ping', input: { a: 1 }, conversationId: 5 })
  await ctx.callAction('ping', {}, { pluginId: 'other:plugin', conversationId: 12 })
  assert.deepEqual(calls[1], { pluginId: 'other:plugin', actionId: 'ping', input: {}, conversationId: 12 })
  await assert.rejects(async () => ctx.callAction('ping', {}, { conversationId: -3 }), /must be a positive integer/)
})

test('submitInput：真实 conversationsApi（origin agent）；无会话显式 reject', async (t) => {
  const captured: Array<{ path: string; body: unknown }> = []
  const restore = stubFetch(async (input, init) => {
    captured.push({ path: String(input), body: init?.body !== undefined ? JSON.parse(String(init.body)) : undefined })
    return jsonResponse({ submissionId: 's1' })
  })
  t.onTestFinished(restore)

  const store = makeTestStore()
  const ctx = createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', 42)
  await ctx.submitInput('hello', { whenBusy: 'followUp' })
  assert.equal(captured[0]!.path, '/api/conversations/42/input')
  assert.deepEqual(captured[0]!.body, { text: 'hello', origin: 'agent', whenBusy: 'followUp' })

  await ctx.submitInput('hi', { conversationId: 7 })
  assert.equal(captured[1]!.path, '/api/conversations/7/input')

  const ctxNone = createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', undefined)
  await assert.rejects(() => ctxNone.submitInput('x'), /submitInput has no target conversation/)
})

test('getPluginDoc/getPluginSessionDoc：第二参与会话路径（真实 pluginsApi fetch）', async (t) => {
  const paths: Array<{ path: string; qs: string | undefined }> = []
  const restore = stubFetch(async (input) => {
    const raw = String(input)
    const qAt = raw.indexOf('?')
    paths.push({ path: qAt < 0 ? raw : raw.slice(0, qAt), qs: qAt < 0 ? undefined : raw.slice(qAt + 1) })
    return jsonResponse({ pluginId: 'p', name: 'd', conversationId: 9, value: { v: 1 } })
  })
  t.onTestFinished(restore)

  const realStore = makeTestStore()
  const ctx = createPluginClientContext(createPluginClientHostPort(realStore), 'test:plugin', 9)
  assert.deepEqual(await ctx.getPluginDoc('status', 'other:plugin'), { v: 1 })
  assert.equal(paths[0]!.path, '/api/plugins/other%3Aplugin/docs/status')

  assert.deepEqual(await ctx.getPluginSessionDoc('runs'), { v: 1 })
  assert.equal(paths[1]!.path, '/api/plugins/test%3Aplugin/docs/runs')
  assert.equal(paths[1]!.qs, 'conversationId=9')

  const ctxNone = createPluginClientContext(createPluginClientHostPort(realStore), 'test:plugin', undefined)
  await assert.rejects(() => ctxNone.getPluginSessionDoc('runs'), /getPluginSessionDoc has no target conversation/)
})

test('composer：仅显式提供时存在于 ctx；透传同一实例', () => {
  const store = makeTestStore()
  const controller: ComposerController = {
    draft: '',
    attachments: [],
    sending: false,
    setDraft: () => {},
    insertText: () => {},
    submit: async () => {},
  }
  assert.equal(
    createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', 1, controller).composer,
    controller,
  )
  assert.equal(createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', 1).composer, undefined)
})

test('locale/translate：宿主端口按 store locale 注入并可解析显示文案', () => {
  const ctxEn = createPluginClientContext(createPluginClientHostPort(makeTestStore({ locale: 'en' })), 'test:plugin', 1)
  assert.equal(ctxEn.locale, 'en')
  assert.equal(ctxEn.translate('plain'), 'plain')
  assert.equal(ctxEn.translate({ en: 'Hi', 'zh-CN': '你好' }), 'Hi')
  assert.equal(ctxEn.translate({ 'zh-CN': '你好' }), '你好')

  const ctxZh = createPluginClientContext(
    createPluginClientHostPort(makeTestStore({ locale: 'zh-CN' })),
    'test:plugin',
    1,
  )
  assert.equal(ctxZh.locale, 'zh-CN')
  assert.equal(ctxZh.translate({ en: 'Hi', 'zh-CN': '你好' }), '你好')
})

test('usePluginDocState：真实 store 驱动 loading -> error -> retry() -> ready 全链路', async (t) => {
  let attempt = 0
  const restore = stubFetch(async () => {
    attempt += 1
    if (attempt === 1) return jsonResponse({ error: { message: 'doc load boom' } }, 500)
    return jsonResponse({ pluginId: 'test:plugin', name: 'status', value: { count: 7 } })
  })
  t.onTestFinished(restore)

  const store = makeTestStore({ plugins: [makePlugin({ id: 'test:plugin', name: 'Test' })] })
  const ctx = createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', 1)
  const probe = await mountProbe<PluginDocState<{ count: number }>>(store, ctx, () =>
    usePluginDocState<{ count: number }>('status'),
  )
  try {
    for (let i = 0; i < 20 && probe.result()?.status !== 'error'; i += 1) await act(async () => {})
    assert.equal(probe.result()?.status, 'error')
    assert.match(probe.result()?.error ?? '', /doc load boom/)
    assert.equal(probe.result()?.data, undefined)

    act(() => {
      probe.result()!.retry()
    })
    for (let i = 0; i < 20 && probe.result()?.status !== 'ready'; i += 1) await act(async () => {})
    assert.equal(probe.result()?.status, 'ready')
    assert.deepEqual(probe.result()?.data, { count: 7 })
    assert.equal(probe.result()?.error, undefined)
    assert.equal(attempt, 2)
  } finally {
    probe.unmount()
  }
})

test('ctx.openWorkbench(panelId, params)：自动补全短面板 ID、写入 workbenchParams 并在切页/关闭时清空', () => {
  const store = makeTestStore({})
  const ctx = createPluginClientContext(createPluginClientHostPort(store), 'builtin:workflow', 1)

  ctx.openWorkbench('tasks', { runId: 'wf_99', nodeId: 'step1' })
  assert.equal(store.zustand.getState().workbench.workbenchOpen, true)
  assert.equal(store.zustand.getState().workbench.workbenchTab, 'plugin:builtin:workflow/tasks')
  assert.deepEqual(store.zustand.getState().workbench.workbenchParams, {
    tab: 'plugin:builtin:workflow/tasks',
    conversationId: 1,
    params: { runId: 'wf_99', nodeId: 'step1' },
  })

  const prevParamsRef = store.zustand.getState().workbench.workbenchParams?.params
  ctx.openWorkbench('tasks', { runId: 'wf_99' })
  assert.notEqual(store.zustand.getState().workbench.workbenchParams?.params, prevParamsRef)

  store.actions.setWorkbenchTab('artifacts')
  assert.equal(store.zustand.getState().workbench.workbenchParams, null)

  ctx.openWorkbench('tasks', { runId: 'wf_100' })
  assert.deepEqual(store.zustand.getState().workbench.workbenchParams?.params, { runId: 'wf_100' })
  ctx.closeWorkbench()
  assert.equal(store.zustand.getState().workbench.workbenchOpen, false)
  assert.equal(store.zustand.getState().workbench.workbenchParams, null)
})

test('ctx.fetchRoute：宿主命名空间拼装、权威 Bearer 注入与覆写、二进制/流透传及路径越界拒绝', async (t) => {
  const captured: Array<{ url: string; method?: string; headers: Headers; body: BodyInit | null | undefined }> = []
  const restore = stubFetch(async (input, init) => {
    const url = String(input)
    captured.push({ url, method: init?.method, headers: new Headers(init?.headers), body: init?.body })
    if (url.endsWith('/binary')) {
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream', 'X-Bin': 'yes' },
      })
    }
    if (url.endsWith('/stream')) {
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: chunk-1\n\n'))
          controller.enqueue(encoder.encode('data: chunk-2\n\n'))
          controller.close()
        },
      })
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }
    if (url.endsWith('/missing')) return jsonResponse({ error: { code: 'not_found' } }, 404)
    return jsonResponse({ ok: true })
  })
  t.onTestFinished(() => {
    restore()
    setStoredToken(null)
  })

  const ctx = createPluginClientContext(createPluginClientHostPort(makeTestStore()), '@scope/my:plugin', 1)

  setStoredToken('host-secret-token')
  const callerHeaders = new Headers({ Authorization: 'Bearer spoofed-by-plugin', 'X-Custom': 'keep-me' })
  const okRes = await ctx.fetchRoute('/items/42?page=2&sort=desc', { headers: callerHeaders })
  assert.equal(okRes.status, 200)
  assert.deepEqual(await okRes.json(), { ok: true })
  assert.equal(captured[0]!.url, '/api/plugins/%40scope%2Fmy%3Aplugin/routes/items/42?page=2&sort=desc')
  assert.equal(captured[0]!.headers.get('Authorization'), 'Bearer host-secret-token')
  assert.equal(captured[0]!.headers.get('X-Custom'), 'keep-me')
  assert.equal(callerHeaders.get('Authorization'), 'Bearer spoofed-by-plugin')

  setStoredToken(null)
  await ctx.fetchRoute('/public/ping', { headers: { authorization: 'Bearer spoofed' } })
  assert.equal(captured[1]!.headers.get('Authorization'), null)

  setStoredToken('host-secret-token')
  const form = new FormData()
  form.append('name', 'demo.bin')
  await ctx.fetchRoute('/upload', { method: 'POST', body: form })
  assert.equal(captured[2]!.method, 'POST')
  assert.ok(captured[2]!.body === form)
  assert.equal(captured[2]!.headers.get('Content-Type'), null)
  assert.equal(captured[2]!.headers.get('Authorization'), 'Bearer host-secret-token')

  const binRes = await ctx.fetchRoute('/binary')
  assert.equal(binRes.headers.get('X-Bin'), 'yes')
  assert.deepEqual(new Uint8Array(await binRes.arrayBuffer()), new Uint8Array([1, 2, 3, 4]))

  const sseRes = await ctx.fetchRoute('/stream')
  assert.equal(sseRes.headers.get('Content-Type'), 'text/event-stream')
  assert.ok(sseRes.body !== null)
  const reader = sseRes.body.getReader()
  const decoder = new TextDecoder()
  let collected = ''
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    collected += decoder.decode(chunk.value, { stream: true })
  }
  assert.equal(collected, 'data: chunk-1\n\ndata: chunk-2\n\n')
  assert.equal((await ctx.fetchRoute('/missing')).status, 404)

  const beforeInvalid = captured.length
  for (const bad of [
    '../auth/status',
    '/a/../b',
    '//evil.test/x',
    'relative',
    '/',
    '/items#frag',
    '/items\\a',
    '/a/%2e%2e/b',
  ]) {
    await assert.rejects(() => ctx.fetchRoute(bad), /fetchRoute path/)
  }
  assert.equal(captured.length, beforeInvalid)
})

test('ctx.fetchRoute：401 派发统一 helmx:unauthorized（不重复通知、保留原始响应且隔离过期/未登录态）', async (t) => {
  let unauthorizedCount = 0
  let autoLogoutOnEvent = true
  const store = makeTestStore({ authenticated: true })
  const onUnauthorized = () => {
    unauthorizedCount += 1
    if (autoLogoutOnEvent) {
      store.prepareLogoutHistoryReset()
      store.finishLogoutStateReset()
    }
  }
  window.addEventListener('helmx:unauthorized', onUnauthorized)

  const gates = {
    first: deferred<Response>(),
    second: deferred<Response>(),
    stale: deferred<Response>(),
  }
  const started = { first: false, second: false, stale: false }
  const restoreFetch = stubFetch(async (input) => {
    const url = String(input)
    if (url.endsWith('/concurrent-1')) {
      started.first = true
      return gates.first.promise
    }
    if (url.endsWith('/concurrent-2')) {
      started.second = true
      return gates.second.promise
    }
    if (url.endsWith('/stale-inflight')) {
      started.stale = true
      return gates.stale.promise
    }
    if (url.endsWith('/forbidden')) return jsonResponse({ error: { code: 'forbidden' } }, 403)
    if (url.endsWith('/ok')) return jsonResponse({ ok: true })
    if (url.endsWith('/plugin-upstream-401')) {
      return new Response(JSON.stringify({ error: { code: 'upstream_expired', message: 'plugin 401' } }), {
        status: 401,
        headers: { 'Content-Type': 'application/json', 'X-Helmx-Plugin-Route': '1', 'X-Auth-Probe': 'plugin-401' },
      })
    }
    return new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'expired' } }), {
      status: 401,
      headers: { 'Content-Type': 'application/json', 'X-Auth-Probe': 'raw-401' },
    })
  })
  t.onTestFinished(() => {
    window.removeEventListener('helmx:unauthorized', onUnauthorized)
    restoreFetch()
    setStoredToken(null)
  })

  const ctx = createPluginClientContext(createPluginClientHostPort(store), 'test:plugin', 1)

  setStoredToken('tok-1')
  assert.equal((await ctx.fetchRoute('/ok')).status, 200)
  assert.equal((await ctx.fetchRoute('/forbidden')).status, 403)
  assert.equal(unauthorizedCount, 0)
  assert.equal(store.getAuthenticated(), true)

  const plugin401 = await ctx.fetchRoute('/plugin-upstream-401')
  assert.equal(plugin401.status, 401)
  assert.equal(plugin401.headers.get('X-Auth-Probe'), 'plugin-401')
  assert.deepEqual(await plugin401.json(), { error: { code: 'upstream_expired', message: 'plugin 401' } })
  assert.equal(unauthorizedCount, 0)
  assert.equal(store.getAuthenticated(), true)

  const res401 = await ctx.fetchRoute('/protected')
  assert.equal(unauthorizedCount, 1)
  assert.equal(store.getAuthenticated(), false)
  assert.equal(res401.status, 401)
  assert.equal(res401.headers.get('X-Auth-Probe'), 'raw-401')
  assert.deepEqual(await res401.json(), { error: { code: 'unauthorized', message: 'expired' } })

  assert.equal((await ctx.fetchRoute('/public-check')).status, 401)
  assert.equal(unauthorizedCount, 1)

  await store.onAuthenticated('tok-2')
  assert.equal(store.getAuthenticated(), true)
  const p1 = ctx.fetchRoute('/concurrent-1')
  const p2 = ctx.fetchRoute('/concurrent-2')
  while (!started.first || !started.second) await Promise.resolve()
  gates.first.resolve(new Response('expired-1', { status: 401 }))
  assert.equal((await p1).status, 401)
  gates.second.resolve(new Response('expired-2', { status: 401 }))
  assert.equal((await p2).status, 401)
  assert.equal(unauthorizedCount, 2)
  assert.equal(store.getAuthenticated(), false)

  await store.onAuthenticated('tok-old')
  const stalePromise = ctx.fetchRoute('/stale-inflight')
  while (!started.stale) await Promise.resolve()
  store.prepareLogoutHistoryReset()
  store.finishLogoutStateReset()
  await store.onAuthenticated('tok-new')
  gates.stale.resolve(new Response('stale-expired', { status: 401 }))
  assert.equal((await stalePromise).status, 401)
  assert.equal(unauthorizedCount, 2)
  assert.equal(store.getAuthenticated(), true)

  autoLogoutOnEvent = false
  assert.equal((await ctx.fetchRoute('/protected')).status, 401)
  assert.equal(unauthorizedCount, 3)
})
