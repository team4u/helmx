import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, before, afterEach, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { usePluginContext } from '@helmx/plugin-client'
import { PluginUiView } from '../src/ui/PluginUiView.js'
import {
  getCachedClientComponent,
  getPluginClientCacheRevision,
  seedPluginClientModule,
  evictPluginClientCache,
  reconcilePluginClientCache,
  resetPluginClientCache,
  loadPluginClientModule,
  subscribePluginClientCacheInvalidation,
  PluginClientError,
} from '../src/lib/plugin-client.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { mountSharedPluginNamespaces } from './helpers/builtin-clients.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const e = React.createElement
const originalFetch = globalThis.fetch
describe("plugin-client-runtime", () => {
  before(() => {
    mountSharedPluginNamespaces({ realHooks: true })
  }, { timeout: 60_000 })

  afterEach(() => { globalThis.fetch = originalFetch; resetPluginClientCache() }, { timeout: 60_000 })

  test('同步缓存按 plugin/module/export 隔离，组件复用时不在新上下文渲染旧导出', { timeout: 60_000 }, async () => {
    const renders: string[] = []
    const seedTestModule = (pluginId: string, moduleRef: string, marker: string, contentHash: string) => {
      function First() {
        const ctx = usePluginContext()
        renders.push(`${ctx.pluginId}:${marker}:first`)
        return e('div', null, `${marker}:first`)
      }
      function Second() {
        const ctx = usePluginContext()
        renders.push(`${ctx.pluginId}:${marker}:second`)
        return e('div', null, `${marker}:second`)
      }
      seedPluginClientModule(pluginId, moduleRef, { First, Second }, contentHash)
      return contentHash
    }
    const host = document.createElement('div')
    const root = createRoot(host)
    try {
      const hashes = new Map([
        ['/api/plugins/alpha/client.mjs?module=index.tsx', seedTestModule('alpha', 'index.tsx', 'a', 'hash-a')],
        ['/api/plugins/alpha/client.mjs?module=other.tsx', seedTestModule('alpha', 'other.tsx', 'b', 'hash-b')],
        ['/api/plugins/beta/client.mjs?module=index.tsx', seedTestModule('beta', 'index.tsx', 'c', 'hash-c')],
      ])
      globalThis.fetch = async (url) => {
        const hash = hashes.get(String(url))
        assert.ok(hash, `意外下载：${String(url)}`)
        return new Response('', { headers: { 'x-helmx-client-hash': hash } })
      }
      const store = makeTestStore()
      for (const [pluginId, module, name, expected] of [
        ['alpha', 'index.tsx', 'First', 'alpha:a:first'],
        ['alpha', 'index.tsx', 'Second', 'alpha:a:second'],
        ['alpha', 'other.tsx', 'First', 'alpha:b:first'],
        ['beta', 'index.tsx', 'First', 'beta:c:first'],
      ] as const) {
        renders.length = 0
        await act(async () => root.render(e(HostStoreProviders, { value: store },
          e(PluginUiView, { pluginId, spec: { client: { module, export: name } } }))))
        assert.ok(renders.length > 0)
        assert.ok(renders.every((value) => value === expected), `不能短暂渲染旧身份：${renders.join(', ')}`)
        assert.ok(!host.textContent?.includes('正在加载'), '同步缓存命中不得闪回 loading')
      }
      assert.equal(getCachedClientComponent('missing', 'index.tsx', 'First'), undefined)
      assert.equal(getCachedClientComponent('alpha', 'index.tsx', 'Missing'), undefined)
      assert.equal(getCachedClientComponent('alpha', 'absent.tsx', 'First'), undefined)
      renders.length = 0
      await act(async () => root.render(e(HostStoreProviders, { value: store },
        e(PluginUiView, { pluginId: 'beta', spec: { client: { module: 'index.tsx', export: 'Missing' } } }))))
      assert.match(host.textContent!, /has no export Missing/)
      assert.deepEqual(renders, [], '缺失导出不能误用同模块的上一个缓存组件')
      globalThis.fetch = async () => new Response('服务不可用', { status: 503 })
      await act(async () => root.render(e(HostStoreProviders, { value: store },
        e(PluginUiView, { pluginId: 'beta', spec: { client: { module: 'index.tsx', export: 'Second' } } }))))
      assert.match(host.textContent!, /HTTP 503/)
      globalThis.fetch = async () => new Response('', { headers: { 'x-helmx-client-hash': hashes.get('/api/plugins/beta/client.mjs?module=index.tsx')! } })
      await act(async () => { (host.querySelector('button') as HTMLElement).click() })
      assert.match(host.textContent!, /c:second/)
      assert.doesNotMatch(host.textContent!, /加载失败/)
    } finally {
      await act(async () => root.unmount())
    }
  })

  test('停用仅清目标插件缓存，不误清具有相似 ID 的插件；重新挂载不能复用旧组件', { timeout: 60_000 }, () => {
    const mod = { Panel: () => e('div', null, '有效组件') }
    seedPluginClientModule('p', 'index.tsx', mod)
    seedPluginClientModule('p::nested', 'index.tsx', mod)
    evictPluginClientCache('p')
    assert.equal(getCachedClientComponent('p', 'index.tsx', 'Panel'), undefined)
    assert.equal(getCachedClientComponent('p::nested', 'index.tsx', 'Panel'), mod.Panel)
    resetPluginClientCache()
    assert.equal(getCachedClientComponent('p::nested', 'index.tsx', 'Panel'), undefined)
  })

  test('停用或重建快照后，在途下载不得重新填回插件缓存', { timeout: 60_000 }, async () => {
    for (const invalidate of [() => evictPluginClientCache('p'), resetPluginClientCache]) {
      let respond!: (response: Response) => void
      globalThis.fetch = async () => await new Promise<Response>((resolve) => { respond = resolve })
      const pending = loadPluginClientModule('p', 'index.tsx')
      invalidate()
      respond(new Response('export function Panel() {}', { headers: { 'x-helmx-client-hash': 'late' } }))
      await assert.rejects(pending, (error) => error instanceof PluginClientError && error.code === 'client_module_invalidated')
      assert.equal(getCachedClientComponent('p', 'index.tsx', 'Panel'), undefined)
    }
  })

  test('模块导入失败显式报错且不毒化同 hash 的重试', { timeout: 60_000 }, async () => {
    const createObjectURL = URL.createObjectURL
    const revokeObjectURL = URL.revokeObjectURL
    let attempts = 0
    globalThis.fetch = async () => new Response('throw new Error("真实模块求值失败")', { headers: { 'x-helmx-client-hash': 'same' } })
    URL.createObjectURL = () => { attempts++; return 'data:text/javascript,throw%20new%20Error(%22真实模块求值失败%22)' }
    URL.revokeObjectURL = () => {}
    try {
      for (let n = 0; n < 2; n++) {
        await assert.rejects(loadPluginClientModule('p', 'index.tsx'), (error) =>
          error instanceof PluginClientError && error.code === 'client_module_import_failed' && error.message.includes('真实模块求值失败'))
      }
      assert.equal(attempts, 2, '失败后必须允许重新 import，而非复用 rejected Promise')
    } finally {
      URL.createObjectURL = createObjectURL
      URL.revokeObjectURL = revokeObjectURL
    }
  })

  test('插件样式随停用/登出回收：仅移除目标插件注入的 style，不误删其他插件', { timeout: 60_000 }, async () => {
    const addSheet = (key: string, pluginId: string): HTMLStyleElement => {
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
    assert.equal(alphaLike.isConnected, true, '相似 ID 的插件样式不得误删')
    resetPluginClientCache()
    assert.equal(alphaLike.isConnected, false, '登出/全量重建必须回收全部插件样式')
  })

  test('并发加载同一插件模块合并为单次 fetch（in-flight 复用）', { timeout: 60_000 }, async () => {
    let fetchCount = 0
    const createObjectURL = URL.createObjectURL
    const revokeObjectURL = URL.revokeObjectURL
    URL.createObjectURL = () => 'data:text/javascript,export%20function%20Test()%20{}'
    URL.revokeObjectURL = () => {}
    globalThis.fetch = async () => {
      fetchCount++
      await new Promise((r) => setTimeout(r, 10))
      return new Response('export function Test() {}', { headers: { 'x-helmx-client-hash': 'hash-shared' } })
    }
    try {
      const [a, b, c] = await Promise.all([
        loadPluginClientModule('p-concurrent', 'index.tsx'),
        loadPluginClientModule('p-concurrent', 'index.tsx'),
        loadPluginClientModule('p-concurrent', 'index.tsx'),
      ])
      assert.equal(fetchCount, 1, '同屏多个图表/组件并发挂载时必须合并为 1 次 HTTP 请求')
      assert.equal(a.contentHash, 'hash-shared')
      assert.equal(b.contentHash, 'hash-shared')
      assert.equal(c.contentHash, 'hash-shared')
    } finally {
      URL.createObjectURL = createObjectURL
      URL.revokeObjectURL = revokeObjectURL
    }
  })

  test('O(1) expectedHash 内存命中零 fetch；缺失时请求携带 &hash=，409 或 hash 不匹配显式逐出不写脏缓存', { timeout: 60_000 }, async () => {
    const createObjectURL = URL.createObjectURL
    const revokeObjectURL = URL.revokeObjectURL
    const urls: string[] = []
    let seq = 0
    URL.createObjectURL = () => `data:text/javascript,export%20const%20__helmxClientCss%3D%22.h%7Bcolor%3Ared%7D%22%3Bexport%20function%20Panel()%7Breturn%20null%7D#${++seq}`
    URL.revokeObjectURL = () => {}
    globalThis.fetch = async (input) => {
      const url = String(input)
      urls.push(url)
      if (url.includes('hash=h-ok')) {
        return new Response('export function Panel() {}', { headers: { 'x-helmx-client-hash': 'h-ok' } })
      }
      if (url.includes('hash=h-409')) {
        return new Response(JSON.stringify({ error: { code: 'client_module_stale', message: 'module hash stale' } }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('hash=h-mismatch')) {
        return new Response('export function Panel() {}', { headers: { 'x-helmx-client-hash': 'h-old' } })
      }
      return new Response('not found', { status: 404 })
    }
    try {
      const loaded = await loadPluginClientModule('p-hash', 'index.tsx', 'h-ok')
      assert.equal(loaded.contentHash, 'h-ok')
      assert.equal(urls.length, 1)
      assert.ok(urls[0]!.endsWith('module=index.tsx&hash=h-ok'), `URL 应携带 &hash=：${urls[0]}`)

      // 同 expectedHash 再次加载：直接命中内存缓存，0 fetch
      const hit = await loadPluginClientModule('p-hash', 'index.tsx', 'h-ok')
      assert.equal(hit.module, loaded.module)
      assert.equal(urls.length, 1, '命中 expectedHash 不得发起任何网络请求')

      // 409 client_module_stale：显式逐出旧缓存与样式并抛错
      await assert.rejects(
        loadPluginClientModule('p-hash', 'index.tsx', 'h-409'),
        (err) => err instanceof PluginClientError && err.code === 'client_module_stale' && err.status === 409,
      )
      assert.equal(getCachedClientComponent('p-hash', 'index.tsx', 'Panel'), undefined, '409 后旧缓存必须被逐出')
      assert.ok(document.querySelector('style[data-helmx-plugin-css="p-hash::index.tsx"]') === null, '409 后旧样式必须移除')

      // 重新种子缓存后遇到响应 x-helmx-client-hash 不匹配：逐出缓存、不把陈旧模块按 expectedHash 写入
      seedPluginClientModule('p-hash', 'index.tsx', { Panel: () => null, __helmxClientCss: '.old{}' }, 'h-seed')
      await assert.rejects(
        loadPluginClientModule('p-hash', 'index.tsx', 'h-mismatch'),
        (err) => err instanceof PluginClientError && err.code === 'client_module_stale',
      )
      assert.equal(getCachedClientComponent('p-hash', 'index.tsx', 'Panel'), undefined)
      assert.ok(document.querySelector('style[data-helmx-plugin-css="p-hash::index.tsx"]') === null)
    } finally {
      URL.createObjectURL = createObjectURL
      URL.revokeObjectURL = revokeObjectURL
    }
  })

  test('不同 expectedHash 在途请求竞争：新 hash 独立拉取并淘汰旧在途，绝不互相污染', { timeout: 60_000 }, async () => {
    const createObjectURL = URL.createObjectURL
    const revokeObjectURL = URL.revokeObjectURL
    const urls: string[] = []
    let resolveOldFetch!: (res: Response) => void
    URL.createObjectURL = ((blob: Blob) => {
      const marker = urls.length
      return blob.size > 30
        ? `data:text/javascript,export%20const%20v%3D%22v2%22%3Bexport%20const%20__helmxClientCss%3D%22.v2%7Bcolor%3Ablue%7D%22%3Bexport%20function%20Panel()%7Breturn%20%22v2%22%7D#${marker}`
        : `data:text/javascript,export%20const%20v%3D%22v1%22%3Bexport%20const%20__helmxClientCss%3D%22.v1%7Bcolor%3Ared%7D%22%3Bexport%20function%20Panel()%7Breturn%20%22v1%22%7D#${marker}`
    }) as typeof URL.createObjectURL
    URL.revokeObjectURL = () => {}
    globalThis.fetch = async (input) => {
      const url = String(input)
      urls.push(url)
      if (url.includes('hash=h1')) {
        return await new Promise<Response>((resolve) => { resolveOldFetch = resolve })
      }
      return new Response('export const v = "v2"; export function Panel() { return "v2" } // padded-for-v2', {
        headers: { 'x-helmx-client-hash': 'h2' },
      })
    }
    try {
      const p1 = loadPluginClientModule('p-race', 'index.tsx', 'h1')
      const p2 = loadPluginClientModule('p-race', 'index.tsx', 'h2')
      assert.equal(urls.length, 2, '不同 expectedHash 不得复用旧在途 Promise')
      const r2 = await p2
      assert.equal(r2.contentHash, 'h2')
      assert.equal(r2.module.v, 'v2')

      // 旧请求迟到返回 h1：必须失效，不得覆盖 h2 缓存与样式
      resolveOldFetch(new Response('export const v = "v1"', { headers: { 'x-helmx-client-hash': 'h1' } }))
      await assert.rejects(p1, (err) => err instanceof PluginClientError && err.code === 'client_module_invalidated')
      const hit = await loadPluginClientModule('p-race', 'index.tsx', 'h2')
      assert.equal(hit.module.v, 'v2')
      assert.equal(document.querySelector('style[data-helmx-plugin-css="p-race::index.tsx"]')?.getAttribute('data-helmx-plugin-css-hash'), 'h2')
    } finally {
      URL.createObjectURL = createObjectURL
      URL.revokeObjectURL = revokeObjectURL
    }
  })

  test('reconcilePluginClientCache 增量对账：保留未变更启用插件，逐出停用/失败/变更项并精确通知', { timeout: 60_000 }, async () => {
    const PanelA = () => null
    const PanelB = () => null
    const PanelC = () => null
    const PanelD = () => null
    seedPluginClientModule('keep-p', 'index.tsx', { Panel: PanelA, __helmxClientCss: '.keep{}' }, 'hash-keep')
    seedPluginClientModule('change-p', 'index.tsx', { Panel: PanelB, __helmxClientCss: '.chg{}' }, 'hash-old')
    seedPluginClientModule('disable-p', 'index.tsx', { Panel: PanelC, __helmxClientCss: '.dis{}' }, 'hash-dis')
    seedPluginClientModule('fail-p', 'index.tsx', { Panel: PanelD, __helmxClientCss: '.fail{}' }, 'hash-fail')

    let notifications = 0
    const unsub = subscribePluginClientCacheInvalidation(() => { notifications++ })
    const revKeep0 = getPluginClientCacheRevision('keep-p')
    const revChange0 = getPluginClientCacheRevision('change-p')
    const revDisable0 = getPluginClientCacheRevision('disable-p')
    const revFail0 = getPluginClientCacheRevision('fail-p')

    try {
      // 1. 全部匹配且启用（含纯 publicConfig 变更）：0 逐出，不递增 revision，不通知
      const zero = reconcilePluginClientCache([
        { id: 'keep-p', name: 'K', enabled: true, status: 'active', hooks: [], actions: [], tools: [], clientHashes: { 'index.tsx': 'hash-keep' }, publicConfig: { refreshSec: 30 } },
        { id: 'change-p', name: 'C', enabled: true, status: 'active', hooks: [], actions: [], tools: [], clientHashes: { 'index.tsx': 'hash-old' } },
        { id: 'disable-p', name: 'D', enabled: true, status: 'active', hooks: [], actions: [], tools: [], clientHashes: { 'index.tsx': 'hash-dis' } },
        { id: 'fail-p', name: 'F', enabled: true, status: 'active', hooks: [], actions: [], tools: [], clientHashes: { 'index.tsx': 'hash-fail' } },
      ])
      assert.equal(zero, 0)
      assert.equal(notifications, 0)
      assert.equal(getPluginClientCacheRevision('keep-p'), revKeep0)

      // 2. keep-p 不变，change-p 换 hash，disable-p 停用，fail-p 处于 enabled=true+status='failed'：仅逐出后三者
      const evicted = reconcilePluginClientCache([
        { id: 'keep-p', name: 'K', enabled: true, status: 'active', hooks: [], actions: [], tools: [], clientHashes: { 'index.tsx': 'hash-keep' } },
        { id: 'change-p', name: 'C', enabled: true, status: 'active', hooks: [], actions: [], tools: [], clientHashes: { 'index.tsx': 'hash-new' } },
        { id: 'disable-p', name: 'D', enabled: false, status: 'disabled', hooks: [], actions: [], tools: [] },
        { id: 'fail-p', name: 'F', enabled: true, status: 'failed', hooks: [], actions: [], tools: [], clientHashes: { 'index.tsx': 'hash-fail' } },
      ])
      assert.equal(evicted, 3)
      assert.equal(notifications, 1)
      assert.equal(getPluginClientCacheRevision('keep-p'), revKeep0, '未变更插件 revision 不变')
      assert.notEqual(getPluginClientCacheRevision('change-p'), revChange0)
      assert.notEqual(getPluginClientCacheRevision('disable-p'), revDisable0)
      assert.notEqual(getPluginClientCacheRevision('fail-p'), revFail0)
      assert.equal(getCachedClientComponent('keep-p', 'index.tsx', 'Panel', 'hash-keep'), PanelA)
      assert.ok(document.querySelector('style[data-helmx-plugin-css="keep-p::index.tsx"]') !== null)
      assert.equal(getCachedClientComponent('change-p', 'index.tsx', 'Panel'), undefined)
      assert.equal(getCachedClientComponent('disable-p', 'index.tsx', 'Panel'), undefined)
      assert.equal(getCachedClientComponent('fail-p', 'index.tsx', 'Panel'), undefined)
      assert.ok(document.querySelector('style[data-helmx-plugin-css="change-p::index.tsx"]') === null)
      assert.ok(document.querySelector('style[data-helmx-plugin-css="disable-p::index.tsx"]') === null)
      assert.ok(document.querySelector('style[data-helmx-plugin-css="fail-p::index.tsx"]') === null)
    } finally {
      unsub()
    }
  })

  test('PluginUiView 从 store.plugins 读取 clientHashes 传入 loader，切页重挂载零 fetch', { timeout: 60_000 }, async () => {
    let fetches = 0
    const Panel = () => React.createElement('div', null, 'cached-ui-panel')
    seedPluginClientModule('ui-hash-p', 'index.tsx', { Panel }, 'hash-ui-1')
    globalThis.fetch = async () => {
      fetches++
      return new Response('', { status: 500 })
    }
    const store = makeTestStore({
      plugins: [{
        id: 'ui-hash-p',
        name: 'UI Hash P',
        enabled: true,
        status: 'active',
        hooks: [],
        actions: [],
        tools: [],
        clientHashes: { 'index.tsx': 'hash-ui-1' },
      }],
    })
    const host = document.createElement('div')
    const root = createRoot(host)
    try {
      await act(async () => root.render(e(HostStoreProviders, { value: store },
        e(PluginUiView, { pluginId: 'ui-hash-p', spec: { client: { module: 'index.tsx', export: 'Panel' } } }))))
      assert.equal(host.textContent, 'cached-ui-panel')
      // 卸载再重新挂载（模拟切换页面/会话）：依然零 fetch
      await act(async () => root.render(e(HostStoreProviders, { value: store }, null)))
      await act(async () => root.render(e(HostStoreProviders, { value: store },
        e(PluginUiView, { pluginId: 'ui-hash-p', spec: { client: { module: 'index.tsx', export: 'Panel' } } }))))
      assert.equal(host.textContent, 'cached-ui-panel')
      assert.equal(fetches, 0, 'expectedHash 命中内存缓存时重挂载绝不发网络请求')
    } finally {
      await act(async () => root.unmount())
    }
  })

  test('插件入口模块与共享 chunk fetch 收到 401 均统一派发 helmx:unauthorized 并抛 401 错误', { timeout: 60_000 }, async () => {
    const events: string[] = []
    const onUnauthorized = (ev: Event): void => {
      events.push(ev.type)
    }
    window.addEventListener('helmx:unauthorized', onUnauthorized)
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'token expired' } }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      })
    try {
      await assert.rejects(
        () => loadPluginClientModule('auth:p', 'index.tsx', 'h-auth'),
        (err: unknown) => err instanceof PluginClientError && err.status === 401 && err.code === 'client_module_http_error',
      )
      assert.equal(events.length, 1, '主模块 client.mjs 401 必须派发 helmx:unauthorized')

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
      assert.equal(events.length, 2, '共享 chunk 401 同样必须派发 helmx:unauthorized')
    } finally {
      window.removeEventListener('helmx:unauthorized', onUnauthorized)
    }
  })

  test('模块代码抛出含 protocol \'blob:\' 或 ERR_UNSUPPORTED_ESM_URL_SCHEME 的错误时严格只执行一次且绝不重试', { timeout: 60_000 }, async () => {
    const createObjectURL = URL.createObjectURL
    const revokeObjectURL = URL.revokeObjectURL
    const g = globalThis as Record<string, unknown>
    const counterKey = '__helmx_b5_eval_counter'

    try {
      // 场景 1：模拟浏览器直接执行 URL.createObjectURL 返回的模块（无回退，抛错绝不二次求值）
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
          (err: unknown) =>
            err instanceof PluginClientError &&
            err.code === 'client_module_import_failed' &&
            c.match.test(err.message),
        )
        assert.equal(g[counterKey], 1, `${c.id}: 模块代码必须严格只执行一次，不得按错误文本回退重试`)
        assert.equal(urlCalls, 1)
      }

      // 场景 2：真实 blob: URL 工厂（Node + Happy-DOM）：能力探测按工厂函数只运行一次，抛错模块依然只执行一次
      const createdUrls: string[] = []
      const revokedUrls: string[] = []
      const trackedCreateObjectURL: typeof URL.createObjectURL = (obj) => {
        const url = createObjectURL(obj)
        createdUrls.push(url)
        return url
      }
      URL.createObjectURL = trackedCreateObjectURL
      URL.revokeObjectURL = (url) => {
        revokedUrls.push(url)
        revokeObjectURL(url)
      }

      globalThis.fetch = async () =>
        new Response('export const ok = "loaded-via-probe"', { headers: { 'x-helmx-client-hash': 'h-probe-ok' } })
      const okMod = await loadPluginClientModule('p-blob-probe', 'ok.tsx')
      assert.equal(okMod.module.ok, 'loaded-via-probe')
      assert.equal(createdUrls.length, 2, '首次加载应创建模块 blob + 一次 export {} 能力探测 blob')

      for (const c of cases) {
        g[counterKey] = 0
        const beforeCount: number = createdUrls.length
        globalThis.fetch = async () =>
          new Response(`${c.code} // blob-path-${c.id}`, { headers: { 'x-helmx-client-hash': `h-blob-${c.id}` } })
        await assert.rejects(
          () => loadPluginClientModule('p-blob-probe', `${c.id}.tsx`),
          (err: unknown) =>
            err instanceof PluginClientError &&
            err.code === 'client_module_import_failed' &&
            c.match.test(err.message),
        )
        assert.equal(g[counterKey], 1, `${c.id} (blob probe): 模块代码必须严格只执行一次`)
        assert.equal(createdUrls.length, beforeCount + 1, '能力探测结果应按工厂函数缓存，不再重复探测')
      }
      assert.equal(revokedUrls.length, createdUrls.length, '所有创建的 blob URL（含探测 URL）均应释放')
    } finally {
      delete g[counterKey]
      URL.createObjectURL = createObjectURL
      URL.revokeObjectURL = revokeObjectURL
    }
  })
})
