/**
 * 插件 client 组件统一加载生命周期（PluginClientLoader，PluginUiView 与代码块扩展共用）契约测试：
 * - loading → 加载失败显式报错（含 loader 原始诊断）→ 手动重试 → ready；缓存命中重挂载零请求零闪烁；
 * - 缓存失效只由 hook revision 驱动原地重载（无外层 key remount）：失效提交即呈现 loading、旧组件不残留，
 *   且仅重新加载一次；无关插件失效不重载；
 * - 代码块扩展经同一生命周期但保留自身外壳：失败态保留语言头、复制按钮与源码全文，重试成功渲染插件组件；
 * - 渲染边界按加载生命周期重置：组件崩溃后经缓存失效重载新代码，无需手动“重新渲染”。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { PluginSummary, PluginUiContribution } from '@helmx/protocol'
import {
  evictPluginClientCache,
  loadPluginClientModule,
  PluginClientError,
  resetPluginClientCache,
} from '../src/lib/plugin-client.js'
import { setStoredToken } from '../src/lib/api.js'
import { PluginUiView } from '../src/ui/PluginUiView.js'
import { CodeBlockRenderer } from '../src/conversation/CodeBlockRenderer.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { mountSharedPluginNamespaces } from './helpers/builtin-clients.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
mountSharedPluginNamespaces({ realHooks: true })

const PLUGIN_ID = 'loader:plugin'
const CONTENT_HASH = 'loader-h1'
const SPEC = { client: { module: 'index.tsx', export: 'Panel' } }
const globals = globalThis as Record<string, unknown>

/** 产物组件：经共享 React / SDK 渲染，记录挂载序号并回显 ctx.pluginId 与 language prop。 */
const PANEL_CODE = [
  'export const __helmxClientCss = "";',
  'export function Panel(props) {',
  '  const { useState } = globalThis.__helmx_shared_react;',
  '  const { createElement: h } = globalThis.__helmx_shared_react;',
  '  const { usePluginContext } = globalThis.__helmx_shared_plugin_client;',
  '  if (globalThis.__helmxLoaderCrash === true) throw new Error("panel boom");',
  '  const ctx = usePluginContext();',
  '  const [mount] = useState(() => ++globalThis.__helmxLoaderMounts);',
  '  return h("div", { className: "loader-panel", "data-mount": String(mount), "data-language": props.language ?? "" }, ctx.pluginId);',
  '}',
].join('\n')

interface FetchCall {
  url: string
  answered: boolean
  resolve: (response: Response) => void
}

interface Harness {
  host: HTMLElement
  /** 按序记录的模块请求（未应答的请求一直挂起，便于断言 loading 中间态）。 */
  calls: FetchCall[]
  /** 已交给动态 import 的模块 data URL（与组件内 await 的是同一个原生 ESM 求值）。 */
  moduleUrls: string[]
  render: (node: React.ReactNode, store?: ReturnType<typeof makeTestStore>) => Promise<void>
  /** 应答最早的未应答请求。 */
  respond: (status: 200 | 404) => void
  close: () => Promise<void>
}

const summaryWithHash = (): PluginSummary => ({
  id: PLUGIN_ID,
  name: 'Loader',
  enabled: true,
  status: 'active',
  hooks: [],
  actions: [],
  tools: [],
  clientHashes: { 'index.tsx': CONTENT_HASH },
} as unknown as PluginSummary)

async function mountHarness(): Promise<Harness> {
  const originalFetch = globalThis.fetch
  const originalCreateObjectURL = URL.createObjectURL
  const originalRevokeObjectURL = URL.revokeObjectURL
  globals.__helmxLoaderMounts = 0
  globals.__helmxLoaderCrash = false
  const calls: FetchCall[] = []
  const moduleUrls: string[] = []
  globalThis.fetch = ((input: RequestInfo | URL) =>
    new Promise<Response>((resolve) => {
      calls.push({ url: String(input), answered: false, resolve })
    })) as typeof fetch
  URL.createObjectURL = (() => {
    const url = `data:text/javascript;base64,${Buffer.from(PANEL_CODE).toString('base64')}#loader-${moduleUrls.length + 1}`
    moduleUrls.push(url)
    return url
  }) as typeof URL.createObjectURL
  URL.revokeObjectURL = () => {}

  const store = makeTestStore({ plugins: [summaryWithHash()] })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  return {
    host,
    calls,
    moduleUrls,
    render: async (node, renderStore = store) => {
      await act(async () => { root.render(React.createElement(HostStoreProviders, { value: renderStore }, node)) })
    },
    respond: (status) => {
      const call = calls.find((c) => !c.answered)
      assert.ok(call !== undefined, 'respond 需要一个在途模块请求')
      call.answered = true
      call.resolve(
        status === 200
          ? new Response(PANEL_CODE, { headers: { 'x-helmx-client-hash': CONTENT_HASH } })
          : new Response(JSON.stringify({ error: { code: 'client_module_http_error', message: '404 not found' } }), { status: 404 }),
      )
    },
    close: async () => {
      await act(async () => { root.unmount() })
      globalThis.fetch = originalFetch
      URL.createObjectURL = originalCreateObjectURL
      URL.revokeObjectURL = originalRevokeObjectURL
      resetPluginClientCache()
      host.remove()
      delete globals.__helmxLoaderMounts
      delete globals.__helmxLoaderCrash
    },
  }
}

/** 等待第 n 个模块交给动态 import 后，在同一 act 内等待该原生 ESM 求值完成。 */
async function settleModule(h: Harness, n: number): Promise<void> {
  await waitFor(() => h.moduleUrls.length >= n, `第 ${n} 个模块未交给动态 import`)
  await act(async () => { await import(h.moduleUrls[n - 1]!) })
}

async function waitFor(condition: () => boolean, message = '条件未在时限内满足'): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(message)
    await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 5)) })
  }
}

function findButton(root: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === text) as HTMLButtonElement | undefined
}

const panelMount = (h: Harness): string | null => h.host.querySelector('.loader-panel')?.getAttribute('data-mount') ?? null

test('PluginUiView：loading → 失败显式报错 → 重试成功渲染；缓存命中重挂载零请求零闪烁', { timeout: 60_000 }, async () => {
  const h = await mountHarness()
  try {
    await h.render(React.createElement(PluginUiView, { pluginId: PLUGIN_ID, spec: SPEC }))
    assert.ok(h.host.querySelector('.loading-state') !== null, '首次挂载在模块就绪前显示 loading')
    assert.match(h.host.querySelector('.loading-state')?.textContent ?? '', /Loading plugin component loader:plugin/)
    assert.equal(h.calls.length, 1)
    assert.match(h.calls[0]!.url, /hash=loader-h1/, 'store clientHashes 命中时期望 hash 随请求携带')

    h.respond(404)
    await waitFor(() => h.host.querySelector('.callout-error') !== null)
    assert.match(h.host.textContent ?? '', /Failed to load plugin component/)
    assert.match(h.host.textContent ?? '', /404 not found/, 'loader 原始诊断原文可见')
    assert.ok(h.host.querySelector('.loading-state') === null, '失败后不再显示 loading')

    // 重试：重新进入 loading 并发出第二次请求，成功后以新组件实例渲染
    const retry = findButton(h.host, 'Retry loading')
    assert.ok(retry !== undefined, '失败态提供重试加载入口')
    await act(async () => { retry.click() })
    assert.ok(h.host.querySelector('.loading-state') !== null, '重试立即回到 loading')
    assert.ok(h.host.querySelector('.callout-error') === null, '重试后错误横幅消失')
    assert.equal(h.calls.length, 2, '手动重试恰好发起一次新请求')
    h.respond(200)
    await settleModule(h, 1)
    const panel = h.host.querySelector('.loader-panel')
    assert.ok(panel !== null, '重试成功后渲染插件组件')
    assert.equal(panel.textContent, PLUGIN_ID, '组件读取到正确的 PluginClientContext')
    assert.equal(panelMount(h), '1')

    // 缓存命中：同一视图重新挂载同步渲染已解析组件，零网络请求、零 loading 闪烁
    await h.render(React.createElement('div'))
    await h.render(React.createElement(PluginUiView, { pluginId: PLUGIN_ID, spec: SPEC }))
    assert.equal(panelMount(h), '2')
    assert.ok(h.host.querySelector('.loading-state') === null, '缓存命中不得闪烁 loading')
    assert.equal(h.calls.length, 2, '缓存命中不得发请求')
    await act(async () => {})
    assert.equal(h.calls.length, 2)
  } finally {
    await h.close()
  }
})

test('缓存失效原地重载：失效提交即 loading 且旧组件不残留、仅重载一次；无关插件失效不重载', { timeout: 60_000 }, async () => {
  const h = await mountHarness()
  try {
    await h.render(React.createElement(PluginUiView, { pluginId: PLUGIN_ID, spec: SPEC }))
    h.respond(200)
    await settleModule(h, 1)
    assert.equal(panelMount(h), '1')
    assert.equal(h.calls.length, 1)

    await act(async () => { evictPluginClientCache('other:plugin') })
    assert.equal(h.calls.length, 1, '无关插件失效不得重载')
    assert.equal(panelMount(h), '1', '无关插件失效不得丢失已挂载视图')

    // 目标插件失效：请求应答前 DOM 已切换为 loading（旧组件不残留），整个失效只触发一次重新加载
    await act(async () => { evictPluginClientCache(PLUGIN_ID) })
    assert.equal(h.calls.length, 2, '失效恰好发起一次重新加载')
    assert.ok(h.host.querySelector('.loading-state') !== null, '失效后同一次提交内显示 loading')
    assert.ok(h.host.querySelector('.loader-panel') === null, '失效后旧组件不得残留')
    h.respond(200)
    await settleModule(h, 2)
    assert.equal(panelMount(h), '2', '重载后以新组件实例渲染')
    await act(async () => {})
    assert.equal(h.calls.length, 2, '重载完成后不再追加请求')
  } finally {
    await h.close()
  }
})

test('CodeBlockRenderer：加载失败保留语言头 / 复制 / 源码全文，重试成功后渲染插件组件', { timeout: 60_000 }, async () => {
  const h = await mountHarness()
  try {
    const contribution: PluginUiContribution = {
      pluginId: PLUGIN_ID,
      surface: 'markdown.codeBlock',
      spec: { id: 'loader-block', languages: ['loaderlang'], ...SPEC },
    }
    const code = '{"component": "Text", "text": "源码保留"}'
    await h.render(React.createElement(CodeBlockRenderer, { language: 'loaderlang', code }), makeTestStore({ plugins: [summaryWithHash()], uiContributions: [contribution] }))
    assert.match(h.host.textContent ?? '', /Loading loaderlang renderer/, '代码块 loading 保留语言外壳')
    assert.match(h.host.querySelector('.code-block-header')?.textContent ?? '', /loaderlang/)

    h.respond(404)
    await waitFor(() => h.host.querySelector('.callout-error') !== null)
    assert.match(h.host.textContent ?? '', /Code block extension render failed/)
    assert.match(h.host.textContent ?? '', /404 not found/)
    assert.match(h.host.querySelector('.code-block-header')?.textContent ?? '', /loaderlang/, '失败态保留语言头')
    assert.ok(h.host.querySelector('.code-block-header button') !== null, '失败态保留复制按钮')
    assert.ok(h.host.querySelector('.code-block-pre code')?.textContent === code, '失败态源码全文可复制')

    const retry = findButton(h.host, 'Retry loading')
    assert.ok(retry !== undefined, '代码块失败态提供重试加载入口')
    await act(async () => { retry.click() })
    h.respond(200)
    await settleModule(h, 1)
    const panel = h.host.querySelector('.loader-panel')
    assert.ok(panel !== null, '重试成功后渲染插件组件')
    assert.equal(panel.getAttribute('data-language'), 'loaderlang', '组件收到标准 code block props')
    assert.ok(h.host.querySelector('.code-block-pre') === null, '成功后不再显示源码回退')
    assert.ok(h.host.querySelector('.code-block-header') === null, '成功后由插件组件全权呈现代码块')
  } finally {
    await h.close()
  }
})

test('ViewBoundary 按加载生命周期重置：崩溃后经缓存失效重载新代码无需手动“重新渲染”', { timeout: 60_000 }, async () => {
  const h = await mountHarness()
  try {
    globals.__helmxLoaderCrash = true
    await h.render(React.createElement(PluginUiView, { pluginId: PLUGIN_ID, spec: SPEC }))
    h.respond(200)
    await settleModule(h, 1)
    assert.match(h.host.textContent ?? '', /Plugin component failed to render/)
    assert.match(h.host.textContent ?? '', /panel boom/)
    const renderAgain = findButton(h.host, 'Render again')
    assert.ok(renderAgain !== undefined, '崩溃态提供手动重新渲染入口')

    globals.__helmxLoaderCrash = false
    await act(async () => { evictPluginClientCache(PLUGIN_ID) })
    h.respond(200)
    await settleModule(h, 2)
    assert.ok(h.host.querySelector('.loader-panel') !== null, '新代码就绪后边界自动恢复')
    assert.ok(!(h.host.textContent ?? '').includes('failed to render'), '不残留旧崩溃态')
    assert.ok(findButton(h.host, 'Render again') === undefined, '新边界不残留手动重新渲染入口')
  } finally {
    await h.close()
  }
})

test('P1-3：插件模块拉取期间 token 刷新后旧纪元 401 响应不派发 helmx:unauthorized', { timeout: 60_000 }, async () => {
  const originalFetch = globalThis.fetch
  const unauthorizedEvents: string[] = []
  const onUnauthorized = () => unauthorizedEvents.push('helmx:unauthorized')
  window.addEventListener('helmx:unauthorized', onUnauthorized)
  resetPluginClientCache()
  setStoredToken('mod-old')
  let releaseOld!: (res: Response) => void
  globalThis.fetch = (() =>
    new Promise<Response>((resolve) => {
      releaseOld = resolve
    })) as typeof fetch
  try {
    const req = loadPluginClientModule('p:stale', 'index.tsx', 'hash-stale')
    setStoredToken('mod-new')
    releaseOld(new Response('{}', { status: 401 }))
    await assert.rejects(() => req, (err: unknown) => err instanceof PluginClientError && err.status === 401)
    assert.equal(unauthorizedEvents.length, 0)
  } finally {
    setStoredToken(null)
    window.removeEventListener('helmx:unauthorized', onUnauthorized)
    globalThis.fetch = originalFetch
    resetPluginClientCache()
  }
})
