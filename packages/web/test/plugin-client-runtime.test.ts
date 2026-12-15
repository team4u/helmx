import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { usePluginContext } from '@helmx/plugin-client'
import { PluginUiView } from '../src/ui/PluginUiView.js'
import {
  evictPluginClientCache, getCachedClientComponent, getPluginClientCacheRevision, loadPluginClientModule,
  PluginClientError, reconcilePluginClientCache, resetPluginClientCache, seedPluginClientModule, subscribePluginClientCacheInvalidation,
} from '../src/lib/plugin-client.js'
import { actClick, ensureHappyDom } from './helpers/dom-harness.js'
import { listenUnauthorized } from './helpers/fetch-stub.js'
import { deferred, jsonResponse, makePlugin } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'
import { withStoreRoot } from './helpers/host-store.js'
import { mountSharedPluginNamespaces } from './helpers/builtin-clients.js'

ensureHappyDom()
const e = React.createElement
const orig = { fetch: globalThis.fetch, create: URL.createObjectURL, revoke: URL.revokeObjectURL }

describe('plugin-client-runtime', () => {
  beforeAll(() => { mountSharedPluginNamespaces({ realHooks: true }) })
  afterEach(() => { globalThis.fetch = orig.fetch; URL.createObjectURL = orig.create; URL.revokeObjectURL = orig.revoke; resetPluginClientCache() })

  test('PluginUiView 同步缓存隔离、缺失导出/503 重试与切页重挂载零 fetch', async () => {
    const renders: string[] = []
    const seed = (p: string, m: string, tag: string, hash: string) => {
      const comp = (s: string) => function C() { renders.push(`${usePluginContext().pluginId}:${tag}:${s}`); return e('div', null, `${tag}:${s}`) }
      seedPluginClientModule(p, m, { First: comp('first'), Second: comp('second') }, hash)
      return hash
    }
    const hashes = new Map([['/api/plugins/alpha/client.mjs?module=index.tsx', seed('alpha', 'index.tsx', 'a', 'hash-a')], ['/api/plugins/alpha/client.mjs?module=other.tsx', seed('alpha', 'other.tsx', 'b', 'hash-b')], ['/api/plugins/beta/client.mjs?module=index.tsx', seed('beta', 'index.tsx', 'c', 'hash-c')]])
    globalThis.fetch = async (url) => new Response('', { headers: { 'x-helmx-client-hash': hashes.get(String(url))! } })
    const view = (pluginId: string, module: string, name: string) => e(PluginUiView, { pluginId, spec: { client: { module, export: name } } })

    await withStoreRoot(makeTestStore(), view('alpha', 'index.tsx', 'First'), async ({ host, rerender }) => {
      for (const [p, m, n, exp] of [['alpha', 'index.tsx', 'First', 'alpha:a:first'], ['alpha', 'index.tsx', 'Second', 'alpha:a:second'], ['alpha', 'other.tsx', 'First', 'alpha:b:first'], ['beta', 'index.tsx', 'First', 'beta:c:first']] as const) {
        renders.length = 0; await rerender(view(p, m, n))
        assert.ok(renders.length > 0 && renders.every((v) => v === exp) && !host.textContent?.includes('正在加载'))
      }
      assert.deepEqual([getCachedClientComponent('missing', 'index.tsx', 'First'), getCachedClientComponent('alpha', 'index.tsx', 'Missing'), getCachedClientComponent('alpha', 'absent.tsx', 'First')], [undefined, undefined, undefined])

      renders.length = 0; await rerender(view('beta', 'index.tsx', 'Missing'))
      assert.ok(/has no export Missing/.test(host.textContent!) && renders.length === 0)

      globalThis.fetch = async () => new Response('服务不可用', { status: 503 })
      await rerender(view('beta', 'index.tsx', 'Second')); assert.match(host.textContent!, /HTTP 503/)

      globalThis.fetch = async () => new Response('', { headers: { 'x-helmx-client-hash': 'hash-c' } })
      await actClick(host.querySelector('button')!)
      assert.ok(/c:second/.test(host.textContent!) && !/加载失败/.test(host.textContent!))
    })

    let fetches = 0
    seedPluginClientModule('ui-hash-p', 'index.tsx', { Panel: () => e('div', null, 'cached-ui-panel') }, 'hash-ui-1')
    globalThis.fetch = async () => { fetches += 1; return new Response('', { status: 500 }) }
    const uiEl = e(PluginUiView, { pluginId: 'ui-hash-p', spec: { client: { module: 'index.tsx', export: 'Panel' } } })
    await withStoreRoot(makeTestStore({ plugins: [makePlugin({ id: 'ui-hash-p', status: 'active', clientHashes: { 'index.tsx': 'hash-ui-1' } })] }), uiEl, async ({ host, rerender }) => {
      assert.equal(host.textContent, 'cached-ui-panel')
      await rerender(e(React.Fragment, null)); await rerender(uiEl)
      assert.deepEqual([host.textContent, fetches], ['cached-ui-panel', 0])
    })
  })

  test('缓存与样式逐出、在途失效、并发合并、求值失败不毒化重试', async () => {
    const mod = { Panel: () => e('div', null, '有效组件') }
    seedPluginClientModule('p', 'index.tsx', mod); seedPluginClientModule('p::nested', 'index.tsx', mod)
    evictPluginClientCache('p')
    assert.deepEqual([getCachedClientComponent('p', 'index.tsx', 'Panel'), getCachedClientComponent('p::nested', 'index.tsx', 'Panel')], [undefined, mod.Panel])
    resetPluginClientCache(); assert.equal(getCachedClientComponent('p::nested', 'index.tsx', 'Panel'), undefined)

    const addSheet = (key: string, pluginId: string) => { const s = document.createElement('style'); s.dataset.helmxPluginCss = key; s.dataset.helmxPluginCssPlugin = pluginId; document.head.appendChild(s); return s }
    const [a1, a2, other] = [addSheet('alpha::index.tsx', 'alpha'), addSheet('alpha::other.tsx', 'alpha'), addSheet('alpha2::index.tsx', 'alpha2')]
    evictPluginClientCache('alpha'); assert.deepEqual([a1.isConnected, a2.isConnected, other.isConnected], [false, false, true])
    resetPluginClientCache(); assert.equal(other.isConnected, false)

    for (const invalidate of [() => evictPluginClientCache('p'), resetPluginClientCache]) {
      const gate = deferred<Response>(); globalThis.fetch = () => gate.promise
      const pending = loadPluginClientModule('p', 'index.tsx'); invalidate()
      gate.resolve(new Response('export function Panel() {}', { headers: { 'x-helmx-client-hash': 'late' } }))
      await assert.rejects(pending, (err) => err instanceof PluginClientError && err.code === 'client_module_invalidated')
      assert.equal(getCachedClientComponent('p', 'index.tsx', 'Panel'), undefined)
    }

    let attempts = 0
    globalThis.fetch = async () => new Response('throw new Error("真实模块求值失败")', { headers: { 'x-helmx-client-hash': 'same' } })
    URL.createObjectURL = () => { attempts += 1; return 'data:text/javascript,throw%20new%20Error(%22真实模块求值失败%22)' }
    URL.revokeObjectURL = () => {}
    for (let n = 0; n < 2; n++) await assert.rejects(loadPluginClientModule('p', 'index.tsx'), (err) => err instanceof PluginClientError && err.code === 'client_module_import_failed' && err.message.includes('真实模块求值失败'))
    assert.equal(attempts, 2)

    let fetchCount = 0
    URL.createObjectURL = () => 'data:text/javascript,export%20function%20Test()%20{}'
    globalThis.fetch = async () => { fetchCount += 1; await new Promise((r) => setTimeout(r, 10)); return new Response('export function Test() {}', { headers: { 'x-helmx-client-hash': 'hash-shared' } }) }
    const res = await Promise.all([loadPluginClientModule('p-c', 'index.tsx'), loadPluginClientModule('p-c', 'index.tsx'), loadPluginClientModule('p-c', 'index.tsx')])
    assert.deepEqual([fetchCount, res.map((r) => r.contentHash)], [1, ['hash-shared', 'hash-shared', 'hash-shared']])
  })

  test('expectedHash 缓存/409/竞态、reconcile 对账、401 派发与 blob/scheme 单次求值', async () => {
    const urls: string[] = []; let seq = 0
    URL.createObjectURL = () => `data:text/javascript,export%20const%20__helmxClientCss%3D%22.h%7Bcolor%3Ared%7D%22%3Bexport%20function%20Panel()%7Breturn%20null%7D#${++seq}`
    URL.revokeObjectURL = () => {}
    globalThis.fetch = async (input) => {
      const url = String(input); urls.push(url)
      if (url.includes('hash=h-ok')) return new Response('export function Panel() {}', { headers: { 'x-helmx-client-hash': 'h-ok' } })
      if (url.includes('hash=h-409')) return jsonResponse({ error: { code: 'client_module_stale', message: 'stale' } }, 409)
      if (url.includes('hash=h-mismatch')) return new Response('export function Panel() {}', { headers: { 'x-helmx-client-hash': 'h-old' } })
      return new Response('not found', { status: 404 })
    }
    const loaded = await loadPluginClientModule('p-hash', 'index.tsx', 'h-ok')
    assert.ok(loaded.contentHash === 'h-ok' && urls.length === 1 && urls[0]!.endsWith('module=index.tsx&hash=h-ok') && (await loadPluginClientModule('p-hash', 'index.tsx', 'h-ok')).module === loaded.module && urls.length === 1)

    await assert.rejects(loadPluginClientModule('p-hash', 'index.tsx', 'h-409'), (err) => err instanceof PluginClientError && err.code === 'client_module_stale' && err.status === 409)
    assert.ok(getCachedClientComponent('p-hash', 'index.tsx', 'Panel') === undefined && document.querySelector('style[data-helmx-plugin-css="p-hash::index.tsx"]') === null)
    seedPluginClientModule('p-hash', 'index.tsx', { Panel: () => null, __helmxClientCss: '.old{}' }, 'h-seed')
    await assert.rejects(loadPluginClientModule('p-hash', 'index.tsx', 'h-mismatch'), (err) => err instanceof PluginClientError && err.code === 'client_module_stale')
    assert.ok(getCachedClientComponent('p-hash', 'index.tsx', 'Panel') === undefined && document.querySelector('style[data-helmx-plugin-css="p-hash::index.tsx"]') === null)

    // 竞争 expectedHash
    const raceUrls: string[] = []; const oldGate = deferred<Response>()
    URL.createObjectURL = ((blob: Blob) => blob.size > 30
      ? `data:text/javascript,export%20const%20v%3D%22v2%22%3Bexport%20const%20__helmxClientCss%3D%22.v2%7Bcolor%3Ablue%7D%22%3Bexport%20function%20Panel()%7Breturn%20%22v2%22%7D#${raceUrls.length}`
      : `data:text/javascript,export%20const%20v%3D%22v1%22%3Bexport%20const%20__helmxClientCss%3D%22.v1%7Bcolor%3Ared%7D%22%3Bexport%20function%20Panel()%7Breturn%20%22v1%22%7D#${raceUrls.length}`) as typeof URL.createObjectURL
    globalThis.fetch = async (input) => { const u = String(input); raceUrls.push(u); return u.includes('hash=h1') ? oldGate.promise : new Response('export const v = "v2"; export function Panel() { return "v2" } // padded-for-v2', { headers: { 'x-helmx-client-hash': 'h2' } }) }
    const p1 = loadPluginClientModule('p-race', 'index.tsx', 'h1'); const p2 = loadPluginClientModule('p-race', 'index.tsx', 'h2')
    assert.deepEqual([raceUrls.length, (await p2).module.v], [2, 'v2'])
    oldGate.resolve(new Response('export const v = "v1"', { headers: { 'x-helmx-client-hash': 'h1' } }))
    await assert.rejects(p1, (err) => err instanceof PluginClientError && err.code === 'client_module_invalidated')
    assert.equal((await loadPluginClientModule('p-race', 'index.tsx', 'h2')).module.v, 'v2')
    assert.equal(document.querySelector('style[data-helmx-plugin-css="p-race::index.tsx"]')?.getAttribute('data-helmx-plugin-css-hash'), 'h2')

    // reconcile 增量对账
    resetPluginClientCache(); const PanelA = () => null
    seedPluginClientModule('keep-p', 'index.tsx', { Panel: PanelA, __helmxClientCss: '.keep{}' }, 'hash-keep')
    for (const [id, h] of [['change-p', 'hash-old'], ['disable-p', 'hash-dis'], ['fail-p', 'hash-fail']] as const) seedPluginClientModule(id, 'index.tsx', { Panel: () => null, __helmxClientCss: `.${id}{}` }, h)
    let notifications = 0; const unsub = subscribePluginClientCacheInvalidation(() => { notifications += 1 })
    const revs0 = ['keep-p', 'change-p', 'disable-p', 'fail-p'].map(getPluginClientCacheRevision)
    try {
      assert.equal(reconcilePluginClientCache([
        makePlugin({ id: 'keep-p', status: 'active', clientHashes: { 'index.tsx': 'hash-keep' }, publicConfig: { refreshSec: 30 } }),
        makePlugin({ id: 'change-p', status: 'active', clientHashes: { 'index.tsx': 'hash-old' } }),
        makePlugin({ id: 'disable-p', status: 'active', clientHashes: { 'index.tsx': 'hash-dis' } }),
        makePlugin({ id: 'fail-p', status: 'active', clientHashes: { 'index.tsx': 'hash-fail' } }),
      ]), 0)
      assert.equal(notifications, 0)
      assert.equal(reconcilePluginClientCache([
        makePlugin({ id: 'keep-p', status: 'active', clientHashes: { 'index.tsx': 'hash-keep' } }),
        makePlugin({ id: 'change-p', status: 'active', clientHashes: { 'index.tsx': 'hash-new' } }),
        makePlugin({ id: 'disable-p', enabled: false, status: 'disabled' }),
        makePlugin({ id: 'fail-p', enabled: true, status: 'failed', clientHashes: { 'index.tsx': 'hash-fail' } }),
      ]), 3)
      assert.equal(notifications, 1)
      assert.ok(getPluginClientCacheRevision('keep-p') === revs0[0] && getCachedClientComponent('keep-p', 'index.tsx', 'Panel', 'hash-keep') === PanelA && document.querySelector('style[data-helmx-plugin-css="keep-p::index.tsx"]') !== null)
      for (const [idx, id] of (['change-p', 'disable-p', 'fail-p'] as const).entries()) {
        assert.ok(getPluginClientCacheRevision(id) !== revs0[idx + 1] && getCachedClientComponent(id, 'index.tsx', 'Panel') === undefined && document.querySelector(`style[data-helmx-plugin-css="${id}::index.tsx"]`) === null)
      }
    } finally { unsub() }

    // 401 统一派发 + blob/scheme 单次求值
    const unauth = listenUnauthorized()
    globalThis.fetch = async () => jsonResponse({ error: { code: 'unauthorized', message: 'token expired' } }, 401)
    try {
      await assert.rejects(() => loadPluginClientModule('auth:p', 'index.tsx', 'h-auth'), (err: unknown) => err instanceof PluginClientError && err.status === 401 && err.code === 'client_module_http_error')
      const importChunk = (globalThis as Record<string, unknown>).__helmx_import_chunk as (p: string, m: string, h: string, c: string) => Promise<Record<string, unknown>>
      await assert.rejects(() => importChunk('auth:p', 'index.tsx', 'h-auth', 'shared-chunk.mjs'), (err: unknown) => err instanceof PluginClientError && err.status === 401 && err.code === 'client_chunk_http_error')
      assert.equal(unauth.events.length, 2)
    } finally { unauth.dispose() }

    const g = globalThis as Record<string, unknown>; const key = '__helmx_b5_eval_counter'
    const cases = [
      { id: 'throw-blob-msg', code: `globalThis.${key} = (globalThis.${key} ?? 0) + 1; throw new Error("plugin failed on protocol 'blob:'")`, match: /protocol 'blob:'/ },
      { id: 'throw-scheme-code', code: `globalThis.${key} = (globalThis.${key} ?? 0) + 1; const err = new Error("plugin scheme failure"); err.code = "ERR_UNSUPPORTED_ESM_URL_SCHEME"; throw err`, match: /plugin scheme failure/ },
    ] as const
    try {
      URL.revokeObjectURL = () => {}
      for (const c of cases) {
        g[key] = 0; let urlCalls = 0
        URL.createObjectURL = () => `data:text/javascript,${encodeURIComponent(`${c.code} // ${c.id}-${++urlCalls}`)}`
        globalThis.fetch = async () => new Response(c.code, { headers: { 'x-helmx-client-hash': `h-${c.id}` } })
        await assert.rejects(() => loadPluginClientModule('p-no-double-eval', `${c.id}.tsx`), (err: unknown) => err instanceof PluginClientError && err.code === 'client_module_import_failed' && c.match.test(err.message))
        assert.deepEqual([g[key], urlCalls], [1, 1])
      }
      const created: string[] = []; const revoked: string[] = []
      URL.createObjectURL = (obj) => { const u = orig.create(obj); created.push(u); return u }
      URL.revokeObjectURL = (u) => { revoked.push(u); orig.revoke(u) }
      globalThis.fetch = async () => new Response('export const ok = "loaded-via-probe"', { headers: { 'x-helmx-client-hash': 'h-probe-ok' } })
      assert.deepEqual([(await loadPluginClientModule('p-blob-probe', 'ok.tsx')).module.ok, created.length], ['loaded-via-probe', 2])
      for (const c of cases) {
        g[key] = 0; const before = created.length
        globalThis.fetch = async () => new Response(`${c.code} // blob-path-${c.id}`, { headers: { 'x-helmx-client-hash': `h-blob-${c.id}` } })
        await assert.rejects(() => loadPluginClientModule('p-blob-probe', `${c.id}.tsx`), (err: unknown) => err instanceof PluginClientError && err.code === 'client_module_import_failed' && c.match.test(err.message))
        assert.deepEqual([g[key], created.length], [1, before + 1])
      }
      assert.equal(revoked.length, created.length)
    } finally { delete g[key] }
  })
})
