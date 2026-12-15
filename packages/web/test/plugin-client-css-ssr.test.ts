/**
 * 插件 client 模块样式 SSR 无 DOM 契约测试（纯 Node 环境，无 happy-dom）。
 */
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { getCachedClientComponent, loadPluginClientModule, PluginClientError, resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'

const orig = { fetch: globalThis.fetch, create: URL.createObjectURL, revoke: URL.revokeObjectURL }

describe('plugin-client-css-ssr', () => {
  afterEach(() => {
    globalThis.fetch = orig.fetch
    URL.createObjectURL = orig.create
    URL.revokeObjectURL = orig.revoke
    resetPluginClientCache()
  })

  test('SSR 无 document：合法跳过样式注入且不报错，缓存与非法类型契约照常执行', async () => {
    assert.equal(typeof document, 'undefined')
    let seq = 0
    let next: { code: string; hash: string; url?: string } = { code: '', hash: '' }
    globalThis.fetch = async () => new Response(next.code, { headers: { 'x-helmx-client-hash': next.hash } })
    URL.createObjectURL = (() => {
      if (next.url === undefined) throw new Error('意外的重复 import')
      const url = next.url; next.url = undefined; return url
    }) as typeof URL.createObjectURL
    URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL

    const serve = (code: string, hash: string) => {
      next = { code, hash, url: `data:text/javascript;charset=utf-8,${encodeURIComponent(`/*ssr-${++seq}*/\n${code}`)}` }
    }
    const PANEL = 'export function Panel() { return "panel" }\n'
    serve(`export const __helmxClientCss = ".ssr { color: red }"\n${PANEL}`, 'h1')
    const loaded = await loadPluginClientModule('p', 'index.tsx')
    assert.equal(loaded.module.__helmxClientCss, '.ssr { color: red }')
    assert.equal(getCachedClientComponent('p', 'index.tsx', 'Panel'), loaded.module.Panel)
    seedPluginClientModule('q', 'index.tsx', { Panel: () => null, __helmxClientCss: '.q { color: red }' })

    serve(`export const __helmxClientCss = 42\n${PANEL}`, 'invalid-ssr')
    const isCssInvalid = (err: unknown) => err instanceof PluginClientError && err.code === 'client_module_css_invalid'
    await assert.rejects(loadPluginClientModule('bad-ssr', 'index.tsx'), isCssInvalid)
    assert.equal(getCachedClientComponent('bad-ssr', 'index.tsx', 'Panel'), undefined)
    assert.throws(() => seedPluginClientModule('bad-seed', 'index.tsx', { Panel: () => null, __helmxClientCss: 42 }), isCssInvalid)
  })
})
