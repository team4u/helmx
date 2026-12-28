/**
 * 插件 client 组件统一加载生命周期（PluginClientLoader：PluginUiView 与 CodeBlockRenderer 共用）契约测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { PluginSummary, PluginUiContribution } from '@helmx/protocol'
import { evictPluginClientCache, loadPluginClientModule, PluginClientError, resetPluginClientCache } from '../src/lib/plugin-client.js'
import { setStoredToken } from '../src/lib/api.js'
import { PluginUiView } from '../src/ui/PluginUiView.js'
import { CodeBlockRenderer } from '../src/conversation/CodeBlockRenderer.js'
import { buttonByText, mountDomRoot, queryByText, waitForCondition } from './helpers/dom-harness.js'
import { listenUnauthorized, stubFetch } from './helpers/fetch-stub.js'
import { makePlugin } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { mountSharedPluginNamespaces } from './helpers/builtin-clients.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
mountSharedPluginNamespaces({ realHooks: true })

const e = React.createElement
const PLUGIN_ID = 'loader:plugin'
const CONTENT_HASH = 'loader-h1'
const SPEC = { client: { module: 'index.tsx', export: 'Panel' } }
const globals = globalThis as Record<string, unknown>

const PANEL_CODE = `
export const __helmxClientCss = "";
export function Panel(props) {
  const { useState, createElement: h } = globalThis.__helmx_shared_react;
  const { usePluginContext } = globalThis.__helmx_shared_plugin_client;
  if (globalThis.__helmxLoaderCrash === true) throw new Error("panel boom");
  const ctx = usePluginContext();
  const [mount] = useState(() => ++globalThis.__helmxLoaderMounts);
  return h("div", { className: "loader-panel", "data-mount": String(mount), "data-language": props.language ?? "" }, ctx.pluginId);
}
`

const summaryWithHash = (): PluginSummary =>
  makePlugin({ id: PLUGIN_ID, name: 'Loader', status: 'active', clientHashes: { 'index.tsx': CONTENT_HASH } })

interface Harness {
  host: HTMLElement
  calls: Array<{ url: string; answered: boolean; resolve: (res: Response) => void }>
  moduleUrls: string[]
  render: (node: React.ReactNode, store?: ReturnType<typeof makeTestStore>) => Promise<void>
  respond: (status: 200 | 404) => void
  settleModule: (n: number) => Promise<void>
  panelMount: () => string | null
}

async function withHarness(fn: (h: Harness) => Promise<void>): Promise<void> {
  const origCreate = URL.createObjectURL
  const origRevoke = URL.revokeObjectURL
  globals.__helmxLoaderMounts = 0
  globals.__helmxLoaderCrash = false
  const calls: Harness['calls'] = []
  const moduleUrls: string[] = []
  const restoreFetch = stubFetch((input) => new Promise((resolve) => {
    calls.push({ url: String(input), answered: false, resolve })
  }))
  URL.createObjectURL = (() => {
    const url = `data:text/javascript;base64,${Buffer.from(PANEL_CODE).toString('base64')}#loader-${moduleUrls.length + 1}`
    moduleUrls.push(url)
    return url
  }) as typeof URL.createObjectURL
  URL.revokeObjectURL = () => {}

  const store = makeTestStore({ plugins: [summaryWithHash()] })
  const mounted = await mountDomRoot(e(React.Fragment))
  const { host } = mounted
  const h: Harness = {
    host, calls, moduleUrls,
    render: (node, renderStore = store) => mounted.rerender(e(HostStoreProviders, { value: renderStore }, node)),
    respond: (status) => {
      const call = calls.find((c) => !c.answered)!
      call.answered = true
      call.resolve(status === 200
        ? new Response(PANEL_CODE, { headers: { 'x-helmx-client-hash': CONTENT_HASH } })
        : new Response(JSON.stringify({ error: { code: 'client_module_http_error', message: '404 not found' } }), { status: 404 }))
    },
    settleModule: async (n) => {
      await waitForCondition(() => moduleUrls.length >= n)
      await act(async () => { await import(moduleUrls[n - 1]!) })
    },
    panelMount: () => host.querySelector('.loader-panel')?.getAttribute('data-mount') ?? null,
  }
  try { await fn(h) } finally {
    mounted.unmount()
    restoreFetch()
    URL.createObjectURL = origCreate
    URL.revokeObjectURL = origRevoke
    resetPluginClientCache()
    delete globals.__helmxLoaderMounts
    delete globals.__helmxLoaderCrash
  }
}

test('PluginUiView：loading → 404 诊断 → 重试渲染 → 缓存命中零闪烁 → 失效原地重载 → 崩溃自动恢复', async () => {
  await withHarness(async (h) => {
    await h.render(e(PluginUiView, { pluginId: PLUGIN_ID, spec: SPEC }))
    assert.match(h.host.querySelector('.loading-state')?.textContent ?? '', /Loading plugin component loader:plugin/)
    assert.ok(h.calls.length === 1 && /hash=loader-h1/.test(h.calls[0]!.url))

    h.respond(404)
    await waitForCondition(() => h.host.querySelector('.callout-error') !== null)
    assert.match(h.host.textContent ?? '', /Failed to load plugin component[\s\S]*404 not found/)
    assert.ok(h.host.querySelector('.loading-state') === null)

    await act(async () => { buttonByText(h.host, 'Retry loading')!.click() })
    assert.ok(h.host.querySelector('.loading-state') !== null && h.host.querySelector('.callout-error') === null)
    assert.equal(h.calls.length, 2)
    h.respond(200)
    await h.settleModule(1)
    assert.equal(h.host.querySelector('.loader-panel')?.textContent, PLUGIN_ID)
    assert.equal(h.panelMount(), '1')

    // 缓存命中重挂载零请求零 loading
    await h.render(e('div'))
    await h.render(e(PluginUiView, { pluginId: PLUGIN_ID, spec: SPEC }))
    assert.equal(h.panelMount(), '2')
    assert.ok(h.host.querySelector('.loading-state') === null && h.calls.length === 2)

    // 无关插件失效不重载；目标插件失效立即 loading 且旧组件不残留
    await act(async () => { evictPluginClientCache('other:plugin') })
    assert.equal(h.calls.length, 2)
    assert.equal(h.panelMount(), '2')

    await act(async () => { evictPluginClientCache(PLUGIN_ID) })
    assert.ok(h.calls.length === 3 && h.host.querySelector('.loading-state') !== null && h.host.querySelector('.loader-panel') === null)
    h.respond(200)
    await h.settleModule(2)
    assert.equal(h.panelMount(), '3')
    await act(async () => {})
    assert.equal(h.calls.length, 3)

    // ViewBoundary 崩溃后经失效重载自动恢复
    globals.__helmxLoaderCrash = true
    await act(async () => { evictPluginClientCache(PLUGIN_ID) })
    h.respond(200)
    await h.settleModule(3)
    assert.match(h.host.textContent ?? '', /Plugin component failed to render[\s\S]*panel boom/)
    assert.ok(buttonByText(h.host, 'Render again') !== undefined)

    globals.__helmxLoaderCrash = false
    await act(async () => { evictPluginClientCache(PLUGIN_ID) })
    h.respond(200)
    await h.settleModule(4)
    assert.ok(h.host.querySelector('.loader-panel') !== null && !(h.host.textContent ?? '').includes('failed to render') && queryByText(h.host, 'Render again') === null)
  })
})

test('CodeBlockRenderer 加载/失败保留源码外壳/重试成功 & P1-3 旧 token 401 不派发 helmx:unauthorized', async () => {
  await withHarness(async (h) => {
    const contribution: PluginUiContribution = { pluginId: PLUGIN_ID, surface: 'markdown.codeBlock', spec: { id: 'loader-block', languages: ['loaderlang'], ...SPEC } }
    const code = '{"component": "Text", "text": "源码保留"}'
    await h.render(e(CodeBlockRenderer, { language: 'loaderlang', code }), makeTestStore({ plugins: [summaryWithHash()], uiContributions: [contribution] }))
    assert.match(h.host.textContent ?? '', /Loading loaderlang renderer/)
    assert.match(h.host.querySelector('.code-block-header')?.textContent ?? '', /loaderlang/)

    h.respond(404)
    await waitForCondition(() => h.host.querySelector('.callout-error') !== null)
    assert.match(h.host.textContent ?? '', /Code block extension render failed[\s\S]*404 not found/)
    assert.ok(h.host.querySelector('details:not([open]) > .code-block-pre code'))
    assert.ok(h.host.querySelector('.code-block-header button') !== null && h.host.querySelector('.code-block-pre code')?.textContent === code)

    await act(async () => { buttonByText(h.host, 'Retry loading')!.click() })
    h.respond(200)
    await h.settleModule(1)
    assert.equal(h.host.querySelector('.loader-panel')?.getAttribute('data-language'), 'loaderlang')
    assert.ok(h.host.querySelector('.code-block-pre') === null && h.host.querySelector('.code-block-header') === null)
  })

  // P1-3: token 刷新后旧纪元 401 不派发 helmx:unauthorized
  const unauth = listenUnauthorized()
  resetPluginClientCache()
  setStoredToken('mod-old')
  let releaseOld!: (res: Response) => void
  const restoreFetch = stubFetch(() => new Promise((resolve) => { releaseOld = resolve }))
  try {
    const req = loadPluginClientModule('p:stale', 'index.tsx', 'hash-stale')
    setStoredToken('mod-new')
    releaseOld(new Response('{}', { status: 401 }))
    await assert.rejects(() => req, (err: unknown) => err instanceof PluginClientError && err.status === 401)
    assert.equal(unauth.events.length, 0)
  } finally {
    setStoredToken(null)
    unauth.dispose()
    restoreFetch()
    resetPluginClientCache()
  }
})


test('an optional client load failure emits diagnostics without adding a timeline callout', async () => {
  const original = console.warn
  const diagnostics: unknown[] = []
  console.warn = (...args) => diagnostics.push(args[0])
  try {
    await withHarness(async h => {
      await h.render(e(PluginUiView, { pluginId: PLUGIN_ID, spec: SPEC, quiet: true }))
      assert.equal(h.host.textContent, '')
      h.respond(404)
      await waitForCondition(() => diagnostics.some(line => String(line).includes('404 not found')))
      assert.equal(h.host.textContent, '')
      assert.ok(h.host.querySelector('[role="alert"]') === null)
    })
  } finally {
    console.warn = original
  }
})
