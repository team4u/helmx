/**
 * 插件 client 模块样式 SSR 无 DOM 契约测试（纯 Node 环境，无 happy-dom）。
 */
import assert from 'node:assert/strict'
import { isolatePluginLoader, serveClientModules } from './helpers/plugin-client-serving.js'
import { describe, test } from 'vitest'
import { getCachedClientComponent, loadPluginClientModule, PluginClientError, seedPluginClientModule } from '../src/lib/plugin-client.js'

describe('plugin-client-css-ssr', () => {
  test('SSR 无 document：合法跳过样式注入且不报错，缓存与非法类型契约照常执行', async () => {
    assert.equal(typeof document, 'undefined')
    isolatePluginLoader()
    const { serve } = serveClientModules()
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
