import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { usePluginContext } from '@helmx/plugin-client'
import { PluginUiView } from '../src/ui/PluginUiView.js'
import {
  evictPluginClientCache,
  getCachedClientComponent,
  getPluginClientCacheRevision,
  loadPluginClientModule,
  PluginClientError,
  reconcilePluginClientCache,
  resetPluginClientCache,
  seedPluginClientModule,
  subscribePluginClientCacheInvalidation,
} from '../src/lib/plugin-client.js'
import { actClick, ensureHappyDom, mountDomRoot, withMountedRoot } from './helpers/dom-harness.js'
import { listenUnauthorized } from './helpers/fetch-stub.js'
import { deferred, jsonResponse, makePlugin } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { mountSharedPluginNamespaces } from './helpers/builtin-clients.js'

ensureHappyDom()
const e = React.createElement
const originalFetch = globalThis.fetch
const originalCreateObjectURL = URL.createObjectURL
const originalRevokeObjectURL = URL.revokeObjectURL

describe('plugin-client-runtime', () => {
  beforeAll(() => {
    mountSharedPluginNamespaces({ realHooks: true })
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    URL.createObjectURL = originalCreateObjectURL
    URL.revokeObjectURL = originalRevokeObjectURL
    resetPluginClientCache()
  })

  test('同步缓存按 plugin/module/export 隔离，组件复用时不在新上下文渲染旧导出', async () => {
    const renders: string[] = []
    const seed = (pluginId: string, moduleRef: string, marker: string, hash: string) => {
      const makeComp = (tag: string) =>
        function Comp() {
          const ctx = usePluginContext()
          renders.push(`${ctx.pluginId}:${marker}:${tag}`)
          return e('div', null, `${marker}:${tag}`)
        }
      seedPluginClientModule(pluginId, moduleRef, { First: makeComp('first'), Second: makeComp('second') }, hash)
      return hash
    }
    const hashes = new Map([
      ['/api/plugins/alpha/client.mjs?module=index.tsx', seed('alpha', 'index.tsx', 'a', 'hash-a')],
      ['/api/plugins/alpha/client.mjs?module=other.tsx', seed('alpha', 'other.tsx', 'b', 'hash-b')],
      ['/api/plugins/beta/client.mjs?module=index.tsx', seed('beta', 'index.tsx', 'c', 'hash-c')],
    ])
    globalThis.fetch = async (url) => {
      const hash = hashes.get(String(url))
      assert.ok(hash, `意外下载：${String(url)}`)
      return new Response('', { headers: { 'x-helmx-client-hash': hash } })
    }
    const store = makeTestStore()
    const view = (pluginId: string, module: string, name: string) =>
      e(HostStoreProviders, { value: store }, e(PluginUiView, { pluginId, spec: { client: { module, export: name } } }))

    const mounted = await mountDomRoot(view('alpha', 'index.tsx', 'First'))
    try {
      for (const [pluginId, module, name, expected] of [
        ['alpha', 'index.tsx', 'First', 'alpha:a:first'],
        ['alpha', 'index.tsx', 'Second', 'alpha:a:second'],
        ['alpha', 'other.tsx', 'First', 'alpha:b:first'],
        ['beta', 'index.tsx', 'First', 'beta:c:first'],
      ] as const) {
        renders.length = 0
        await mounted.rerender(view(pluginId, module, name))
        assert.ok(renders.length > 0 && renders.every((v) => v === expected))
        assert.ok(!mounted.host.textContent?.includes('正在加载'))
      }
      assert.equal(getCachedClientComponent('missing', 'index.tsx', 'First'), undefined)
      assert.equal(getCachedClientComponent('alpha', 'index.tsx', 'Missing'), undefined)
      assert.equal(getCachedClientComponent('alpha', 'absent.tsx', 'First'), undefined)

      renders.length = 0
      await mounted.rerender(view('beta', 'index.tsx', 'Missing'))
      assert.match(mounted.host.textContent!, /has no export Missing/)
      assert.deepEqual(renders, [])

      globalThis.fetch = async () => new Response('服务不可用', { status: 503 })
      await mounted.rerender(view('beta', 'index.tsx', 'Second'))
      assert.match(mounted.host.textContent!, /HTTP 503/)

      globalThis.fetch = async () =>
        new Response('', { headers: { 'x-helmx-client-hash': hashes.get('/api/plugins/beta/client.mjs?module=index.tsx')! } })
      await actClick(mounted.host.querySelector('button'))
      assert.match(mounted.host.textContent!, /c:second/)
      assert.doesNotMatch(mounted.host.textContent!, /加载失败/)
    } finally {
      mounted.unmount()
    }
  })

  test('停用仅清目标插件缓存，不误清具有相似 ID 的插件；重新挂载不能复用旧组件', () => {
    const mod = { Panel: () => e('div', null, '有效组件') }
    seedPluginClientModule('p', 'index.tsx', mod)
    seedPluginClientModule('p::nested', 'index.tsx', mod)
    evictPluginClientCache('p')
    assert.equal(getCachedClientComponent('p', 'index.tsx', 'Panel'), undefined)
    assert.equal(getCachedClientComponent('p::nested', 'index.tsx', 'Panel'), mod.Panel)
    resetPluginClientCache()
    assert.equal(getCachedClientComponent('p::nested', 'index.tsx', 'Panel'), undefined)
  })

  test('停用或重建快照后，在途下载不得重新填回插件缓存', async () => {
    for (const invalidate of [() => evictPluginClientCache('p'), resetPluginClientCache]) {
      const gate = deferred<Response>()
      globalThis.fetch = () => gate.promise
      const pending = loadPluginClientModule('p', 'index.tsx')
      invalidate()
      gate.resolve(new Response('export function Panel() {}', { headers: { 'x-helmx-client-hash': 'late' } }))
      await assert.rejects(
        pending,
        (err) => err instanceof PluginClientError && err.code === 'client_module_invalidated',
      )
      assert.equal(getCachedClientComponent('p', 'index.tsx', 'Panel'), undefined)
    }
  })

  test('模块导入失败显式报错且不毒化同 hash 的重试', async () => {
    let attempts = 0
    globalThis.fetch = async () =>
      new Response('throw new Error("真实模块求值失败")', { headers: { 'x-helmx-client-hash': 'same' } })
    URL.createObjectURL = () => {
      attempts += 1
      return 'data:text/javascript,throw%20new%20Error(%22真实模块求值失败%22)'
    }
    URL.revokeObjectURL = () => {}
    for (let n = 0; n < 2; n += 1) {
      await assert.rejects(
        loadPluginClientModule('p', 'index.tsx'),
        (err) =>
          err instanceof PluginClientError &&
          err.code === 'client_module_import_failed' &&
          err.message.includes('真实模块求值失败'),
      )
    }
    assert.equal(attempts, 2)
  })

  test('插件样式随停用/登出回收：仅移除目标插件注入的 style，不误删其他插件', () => {
    const addSheet = (key: string, pluginId: string) => {
      const style = document.createElement('style')
      style.dataset.helmxPluginCss = key
      style.dataset.helmxPluginCssPlugin = pluginId
      style.textContent = `.${key} { color: red }`
      document.head.appendChild(style)
      return style
    }
    const alpha = addSheet('alpha::index.tsx', 'alpha')
    const alphaTwin = addSheet('alpha::other.tsx', 'alpha')
    const alphaLike = addSheet('alpha2::index.tsx', 'alpha2')
    evictPluginClientCache('alpha')
    assert.equal(alpha.isConnected, false)
    assert.equal(alphaTwin.isConnected, false)
    assert.equal(alphaLike.isConnected, true)
    resetPluginClientCache()
    assert.equal(alphaLike.isConnected, false)
  })

  test('并发加载同一插件模块合并为单次 fetch（in-flight 复用）', async () => {
    let fetchCount = 0
    URL.createObjectURL = () => 'data:text/javascript,export%20function%20Test()%20{}'
    URL.revokeObjectURL = () => {}
    globalThis.fetch = async () => {
      fetchCount += 1
      await new Promise((r) => setTimeout(r, 10))
      return new Response('export function Test() {}', { headers: { 'x-helmx-client-hash': 'hash-shared' } })
    }
    const [a, b, c] = await Promise.all([
      loadPluginClientModule('p-concurrent', 'index.tsx'),
      loadPluginClientModule('p-concurrent', 'index.tsx'),
      loadPluginClientModule('p-concurrent', 'index.tsx'),
    ])
    assert.equal(fetchCount, 1)
    assert.deepEqual([a.contentHash, b.contentHash, c.contentHash], ['hash-shared', 'hash-shared', 'hash-shared'])
  })

  test('O(1) expectedHash 内存命中零 fetch；缺失时请求携带 &hash=，409 或 hash 不匹配显式逐出', async () => {
    const urls: string[] = []
    let seq = 0
    URL.createObjectURL = () =>
      `data:text/javascript,export%20const%20__helmxClientCss%3D%22.h%7Bcolor%3Ared%7D%22%3Bexport%20function%20Panel()%7Breturn%20null%7D#${++seq}`
    URL.revokeObjectURL = () => {}
    globalThis.fetch = async (input) => {
      const url = String(input)
      urls.push(url)
      if (url.includes('hash=h-ok')) return new Response('export function Panel() {}', { headers: { 'x-helmx-client-hash': 'h-ok' } })
      if (url.includes('hash=h-409')) return jsonResponse(
        { error: { code: 'client_module_stale', message: 'module hash stale' } },
        409,
      )
      if (url.includes('hash=h-mismatch')) return new Response('export function Panel() {}', { headers: { 'x-helmx-client-hash': 'h-old' } })
      return new Response('not found', { status: 404 })
    }

    const loaded = await loadPluginClientModule('p-hash', 'index.tsx', 'h-ok')
    assert.equal(loaded.contentHash, 'h-ok')
    assert.equal(urls.length, 1)
    assert.ok(urls[0]!.endsWith('module=index.tsx&hash=h-ok'))

    const hit = await loadPluginClientModule('p-hash', 'index.tsx', 'h-ok')
    assert.equal(hit.module, loaded.module)
    assert.equal(urls.length, 1)

    await assert.rejects(
      loadPluginClientModule('p-hash', 'index.tsx', 'h-409'),
      (err) => err instanceof PluginClientError && err.code === 'client_module_stale' && err.status === 409,
    )
    assert.equal(getCachedClientComponent('p-hash', 'index.tsx', 'Panel'), undefined)
    assert.ok(document.querySelector('style[data-helmx-plugin-css="p-hash::index.tsx"]') === null)

    seedPluginClientModule('p-hash', 'index.tsx', { Panel: () => null, __helmxClientCss: '.old{}' }, 'h-seed')
    await assert.rejects(
      loadPluginClientModule('p-hash', 'index.tsx', 'h-mismatch'),
      (err) => err instanceof PluginClientError && err.code === 'client_module_stale',
    )
    assert.equal(getCachedClientComponent('p-hash', 'index.tsx', 'Panel'), undefined)
    assert.ok(document.querySelector('style[data-helmx-plugin-css="p-hash::index.tsx"]') === null)
  })

  test('不同 expectedHash 在途请求竞争：新 hash 独立拉取并淘汰旧在途，绝不互相污染', async () => {
    const urls: string[] = []
    const oldGate = deferred<Response>()
    URL.createObjectURL = ((blob: Blob) => {
      const m = urls.length
      return blob.size > 30
        ? `data:text/javascript,export%20const%20v%3D%22v2%22%3Bexport%20const%20__helmxClientCss%3D%22.v2%7Bcolor%3Ablue%7D%22%3Bexport%20function%20Panel()%7Breturn%20%22v2%22%7D#${m}`
        : `data:text/javascript,export%20const%20v%3D%22v1%22%3Bexport%20const%20__helmxClientCss%3D%22.v1%7Bcolor%3Ared%7D%22%3Bexport%20function%20Panel()%7Breturn%20%22v1%22%7D#${m}`
    }) as typeof URL.createObjectURL
    URL.revokeObjectURL = () => {}
    globalThis.fetch = async (input) => {
      const url = String(input)
      urls.push(url)
      if (url.includes('hash=h1')) return oldGate.promise
      return new Response('export const v = "v2"; export function Panel() { return "v2" } // padded-for-v2', {
        headers: { 'x-helmx-client-hash': 'h2' },
      })
    }

    const p1 = loadPluginClientModule('p-race', 'index.tsx', 'h1')
    const p2 = loadPluginClientModule('p-race', 'index.tsx', 'h2')
    assert.equal(urls.length, 2)
    const r2 = await p2
    assert.equal(r2.contentHash, 'h2')
    assert.equal(r2.module.v, 'v2')

    oldGate.resolve(new Response('export const v = "v1"', { headers: { 'x-helmx-client-hash': 'h1' } }))
    await assert.rejects(p1, (err) => err instanceof PluginClientError && err.code === 'client_module_invalidated')
    const hit = await loadPluginClientModule('p-race', 'index.tsx', 'h2')
    assert.equal(hit.module.v, 'v2')
    assert.equal(
      document.querySelector('style[data-helmx-plugin-css="p-race::index.tsx"]')?.getAttribute('data-helmx-plugin-css-hash'),
      'h2',
    )
  })

  test('reconcilePluginClientCache 增量对账：保留未变更启用插件，逐出停用/失败/变更项并精确通知', () => {
    const PanelA = () => null
    seedPluginClientModule('keep-p', 'index.tsx', { Panel: PanelA, __helmxClientCss: '.keep{}' }, 'hash-keep')
    seedPluginClientModule('change-p', 'index.tsx', { Panel: () => null, __helmxClientCss: '.chg{}' }, 'hash-old')
    seedPluginClientModule('disable-p', 'index.tsx', { Panel: () => null, __helmxClientCss: '.dis{}' }, 'hash-dis')
    seedPluginClientModule('fail-p', 'index.tsx', { Panel: () => null, __helmxClientCss: '.fail{}' }, 'hash-fail')

    let notifications = 0
    const unsub = subscribePluginClientCacheInvalidation(() => { notifications += 1 })
    const revs0 = ['keep-p', 'change-p', 'disable-p', 'fail-p'].map(getPluginClientCacheRevision)
    try {
      assert.equal(
        reconcilePluginClientCache([
          makePlugin({
            id: 'keep-p',
            name: 'K',
            status: 'active',
            clientHashes: { 'index.tsx': 'hash-keep' },
            publicConfig: { refreshSec: 30 },
          }),
          makePlugin({ id: 'change-p', name: 'C', status: 'active', clientHashes: { 'index.tsx': 'hash-old' } }),
          makePlugin({ id: 'disable-p', name: 'D', status: 'active', clientHashes: { 'index.tsx': 'hash-dis' } }),
          makePlugin({ id: 'fail-p', name: 'F', status: 'active', clientHashes: { 'index.tsx': 'hash-fail' } }),
        ]),
        0,
      )
      assert.equal(notifications, 0)
      assert.equal(getPluginClientCacheRevision('keep-p'), revs0[0])

      assert.equal(
        reconcilePluginClientCache([
          makePlugin({ id: 'keep-p', name: 'K', status: 'active', clientHashes: { 'index.tsx': 'hash-keep' } }),
          makePlugin({ id: 'change-p', name: 'C', status: 'active', clientHashes: { 'index.tsx': 'hash-new' } }),
          makePlugin({ id: 'disable-p', name: 'D', enabled: false, status: 'disabled' }),
          makePlugin({
            id: 'fail-p',
            name: 'F',
            enabled: true,
            status: 'failed',
            clientHashes: { 'index.tsx': 'hash-fail' },
          }),
        ]),
        3,
      )
      assert.equal(notifications, 1)
      assert.equal(getPluginClientCacheRevision('keep-p'), revs0[0])
      assert.notEqual(getPluginClientCacheRevision('change-p'), revs0[1])
      assert.notEqual(getPluginClientCacheRevision('disable-p'), revs0[2])
      assert.notEqual(getPluginClientCacheRevision('fail-p'), revs0[3])
      assert.equal(getCachedClientComponent('keep-p', 'index.tsx', 'Panel', 'hash-keep'), PanelA)
      assert.ok(document.querySelector('style[data-helmx-plugin-css="keep-p::index.tsx"]') !== null)
      for (const id of ['change-p', 'disable-p', 'fail-p']) {
        assert.equal(getCachedClientComponent(id, 'index.tsx', 'Panel'), undefined)
        assert.ok(document.querySelector(`style[data-helmx-plugin-css="${id}::index.tsx"]`) === null)
      }
    } finally {
      unsub()
    }
  })

  test('PluginUiView 从 store.plugins 读取 clientHashes 传入 loader，切页重挂载零 fetch', async () => {
    let fetches = 0
    const Panel = () => e('div', null, 'cached-ui-panel')
    seedPluginClientModule('ui-hash-p', 'index.tsx', { Panel }, 'hash-ui-1')
    globalThis.fetch = async () => {
      fetches += 1
      return new Response('', { status: 500 })
    }
    const store = makeTestStore({
      plugins: [makePlugin({
        id: 'ui-hash-p',
        name: 'UI Hash P',
        status: 'active',
        clientHashes: { 'index.tsx': 'hash-ui-1' },
      })],
    })
    const uiEl = e(
      HostStoreProviders,
      { value: store },
      e(PluginUiView, { pluginId: 'ui-hash-p', spec: { client: { module: 'index.tsx', export: 'Panel' } } }),
    )
    await withMountedRoot(uiEl, async ({ host, rerender }) => {
      assert.equal(host.textContent, 'cached-ui-panel')
      await rerender(e(HostStoreProviders, { value: store }, null))
      await rerender(uiEl)
      assert.equal(host.textContent, 'cached-ui-panel')
      assert.equal(fetches, 0)
    })
  })

  test('插件入口模块与共享 chunk fetch 收到 401 均统一派发 helmx:unauthorized 并抛 401 错误', async () => {
    const unauth = listenUnauthorized()
    globalThis.fetch = async () => jsonResponse({ error: { code: 'unauthorized', message: 'token expired' } }, 401)
    try {
      await assert.rejects(
        () => loadPluginClientModule('auth:p', 'index.tsx', 'h-auth'),
        (err: unknown) => err instanceof PluginClientError && err.status === 401 && err.code === 'client_module_http_error',
      )
      assert.equal(unauth.events.length, 1)

      const importChunk = (globalThis as Record<string, unknown>).__helmx_import_chunk as (
        pluginId: string,
        moduleRef: string,
        contentHash: string,
        chunkName: string,
      ) => Promise<Record<string, unknown>>
      await assert.rejects(
        () => importChunk('auth:p', 'index.tsx', 'h-auth', 'shared-chunk.mjs'),
        (err: unknown) => err instanceof PluginClientError && err.status === 401 && err.code === 'client_chunk_http_error',
      )
      assert.equal(unauth.events.length, 2)
    } finally {
      unauth.dispose()
    }
  })

  test("模块代码抛出含 protocol 'blob:' 或 ERR_UNSUPPORTED_ESM_URL_SCHEME 的错误时严格只执行一次且绝不重试", async () => {
    const g = globalThis as Record<string, unknown>
    const counterKey = '__helmx_b5_eval_counter'
    const cases = [
      {
        id: 'throw-blob-msg',
        code: `globalThis.${counterKey} = (globalThis.${counterKey} ?? 0) + 1; throw new Error("plugin failed on protocol 'blob:'")`,
        match: /protocol 'blob:'/,
      },
      {
        id: 'throw-scheme-code',
        code: `globalThis.${counterKey} = (globalThis.${counterKey} ?? 0) + 1; const err = new Error("plugin scheme failure"); err.code = "ERR_UNSUPPORTED_ESM_URL_SCHEME"; throw err`,
        match: /plugin scheme failure/,
      },
    ] as const

    try {
      URL.revokeObjectURL = () => {}
      for (const c of cases) {
        g[counterKey] = 0
        let urlCalls = 0
        URL.createObjectURL = () => {
          urlCalls += 1
          return `data:text/javascript,${encodeURIComponent(`${c.code} // ${c.id}-${urlCalls}`)}`
        }
        globalThis.fetch = async () => new Response(c.code, { headers: { 'x-helmx-client-hash': `h-${c.id}` } })
        await assert.rejects(
          () => loadPluginClientModule('p-no-double-eval', `${c.id}.tsx`),
          (err: unknown) => err instanceof PluginClientError && err.code === 'client_module_import_failed' && c.match.test(err.message),
        )
        assert.equal(g[counterKey], 1)
        assert.equal(urlCalls, 1)
      }

      const createdUrls: string[] = []
      const revokedUrls: string[] = []
      URL.createObjectURL = (obj) => {
        const url = originalCreateObjectURL(obj)
        createdUrls.push(url)
        return url
      }
      URL.revokeObjectURL = (url) => {
        revokedUrls.push(url)
        originalRevokeObjectURL(url)
      }

      globalThis.fetch = async () =>
        new Response('export const ok = "loaded-via-probe"', { headers: { 'x-helmx-client-hash': 'h-probe-ok' } })
      assert.equal((await loadPluginClientModule('p-blob-probe', 'ok.tsx')).module.ok, 'loaded-via-probe')
      assert.equal(createdUrls.length, 2)

      for (const c of cases) {
        g[counterKey] = 0
        const beforeCount: number = createdUrls.length
        globalThis.fetch = async () =>
          new Response(`${c.code} // blob-path-${c.id}`, { headers: { 'x-helmx-client-hash': `h-blob-${c.id}` } })
        await assert.rejects(
          () => loadPluginClientModule('p-blob-probe', `${c.id}.tsx`),
          (err: unknown) => err instanceof PluginClientError && err.code === 'client_module_import_failed' && c.match.test(err.message),
        )
        assert.equal(g[counterKey], 1)
        assert.equal(createdUrls.length, beforeCount + 1)
      }
      assert.equal(revokedUrls.length, createdUrls.length)
    } finally {
      delete g[counterKey]
    }
  })
})
