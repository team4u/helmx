/**
 * usePlugins / usePluginConfig 共享 Hook 与导出锁定清单测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { PLUGIN_CLIENT_SHARED_EXPORTS } from '@helmx/protocol'
import * as HelmxPluginClient from '@helmx/plugin-client'
import { PluginClientContext, createPluginClientContext, usePluginClientHost, usePluginConfig, usePlugins } from '@helmx/plugin-client'
import type { HelmxStoreValue } from '../src/lib/types.js'
import { resetHappyDom } from './helpers/dom-harness.js'
import { makePlugin } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders, withStoreRoot } from './helpers/host-store.js'

afterEach(resetHappyDom)
const e = React.createElement

test('usePlugins：引用一致性、screen 过滤、无上下文可用、响应式更新与导出锁定', async () => {
  const plugins = [makePlugin({ id: 'todo-app', name: '待办应用' })]
  const ui = [
    { pluginId: 'todo-app', surface: 'screen', spec: { id: 'main', label: '待办台', client: { module: 'index.tsx', export: 'Main' } } },
    { pluginId: 'builtin:superagent', surface: 'screen', spec: { id: 'recall-graph', label: '图谱', client: { module: 'index.tsx', export: 'G' } } },
    { pluginId: 'todo-app', surface: 'settings.panel', spec: { id: 'cfg', label: '配置' } },
  ] as HelmxStoreValue['uiContributions']
  const store = makeTestStore({ plugins, uiContributions: ui })

  let ssrCaptured: ReturnType<typeof usePlugins> | undefined
  const html = renderToString(e(HostStoreProviders, { value: store }, e(() => {
    ssrCaptured = usePlugins()
    return e('div', null, String(ssrCaptured.plugins.length))
  })))
  assert.equal(ssrCaptured!.plugins, plugins)
  assert.equal(ssrCaptured!.screens, store.getGroupedUi().screens)
  assert.deepEqual(ssrCaptured!.screens.map((s) => `${s.pluginId}/${s.spec.id}`), ['todo-app/main', 'builtin:superagent/recall-graph'])
  assert.match(html, /1/)

  // 响应式更新（store 替换后返回新快照）
  const captured: Array<ReturnType<typeof usePlugins>> = []
  const Probe = () => { captured.push(usePlugins()); return null }
  const p1 = [makePlugin({ id: 'a', name: 'A' })]
  const p2 = [...p1, makePlugin({ id: 'b', name: 'B' })]
  await withStoreRoot(makeTestStore({ plugins: p1 }), e(Probe), async ({ rerender }) => {
    assert.equal(captured[0]!.plugins.length, 1)
    await rerender(e(HostStoreProviders, { value: makeTestStore({ plugins: p2 }) }, e(Probe)))
    assert.equal(captured.at(-1)!.plugins.length, 2)
  })

  // 共享 SDK 与 protocol 导出锁定清单
  for (const name of ['usePlugins', 'usePluginConfig'] as const) {
    assert.ok((PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes(name))
    assert.equal(typeof HelmxPluginClient[name], 'function')
  }
})

test('usePluginConfig：实时读取 publicConfig 且不泄漏 secret', async () => {
  const base = makePlugin({ id: 'speed-test', name: 'Speed Test', publicConfig: { slidingWindowMs: 1_500, label: 'fast' } })
  const captured: Array<{ slidingWindowMs?: number; label?: string; apiKey?: string }> = []
  const Probe = () => { captured.push(usePluginConfig()); return null }
  const WithPlugin = ({ pluginId, children }: { pluginId: string; children?: React.ReactNode }) => {
    const port = usePluginClientHost()
    const ctx = React.useMemo(() => createPluginClientContext(port, pluginId, undefined), [port, pluginId])
    return e(PluginClientContext.Provider, { value: ctx }, children)
  }

  await withStoreRoot(makeTestStore({ plugins: [base] }), e(WithPlugin, { pluginId: 'speed-test' }, e(Probe)), async ({ rerender }) => {
    assert.deepEqual(captured[0], { slidingWindowMs: 1_500, label: 'fast' })
    assert.equal('apiKey' in (captured[0] ?? {}), false)
    await rerender(e(HostStoreProviders, { value: makeTestStore({ plugins: [{ ...base, publicConfig: { slidingWindowMs: 3_000, label: 'turbo' } }] }) }, e(WithPlugin, { pluginId: 'speed-test' }, e(Probe))))
    assert.deepEqual(captured.at(-1), { slidingWindowMs: 3_000, label: 'turbo' })
  })
})
