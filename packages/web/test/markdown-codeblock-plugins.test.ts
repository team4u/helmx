/**
 * markdown.codeBlock 扩展机制集成测试（真实编译 + 真实运行）：
 * - 纯函数裁决：语言匹配 / priority 降序稳定 / 无命中返回 null（enable-disable 语义）；
 * - CodeBlockRenderer：无插件命中回退宿主普通代码块；命中后经真实
 *   compilePluginClientModule 加载插件组件渲染（json-render 合法 JSON 卡片、
 *   非法 JSON 回退源码）；
 * - builtin:json-render / builtin:mermaid clientRoot 经真实编译器产出可运行模块
 *  （含依赖闭包、共享 shim 与受控 npm bundle 边界）；
 * - 加载失败显式诊断 + 源码可复制（诚实性纪律）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { mkdirSync, existsSync, readFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ConversationLive, PluginUiContribution } from '@helmx/protocol'
import { MarkdownEditor } from '@helmx/ui'
import { safeDirName, safeFileName } from '@helmx/plugin-build'
import { applyTransientLiveFrame } from '../src/lib/live-state.js'
import { resetPluginClientCache } from '../src/lib/plugin-client.js'
import { waitForCondition } from './helpers/dom-harness.js'
import { importCompiledPluginClient, mountPluginNamespaceGlobals, PLUGIN_CLIENT_CACHE_DIR } from './helpers/plugin-namespace.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'

;(globalThis as Record<string, unknown>).React = React
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

const e = React.createElement
const here = dirname(fileURLToPath(import.meta.url))

const HelmxPluginClient = await import('@helmx/plugin-client')
mountPluginNamespaceGlobals(HelmxPluginClient)

const { matchMarkdownCodeBlock } = await import('../src/conversation/codeblock-registry-model.js')
const { CodeBlockRenderer } = await import('../src/conversation/CodeBlockRenderer.js')
const { seedPluginClientModule } = await import('../src/lib/plugin-client.js')

const JSON_RENDER_ROOT = resolve(here, '../../plugins/src/json-render/client')
const MERMAID_ROOT = resolve(here, '../../plugins/src/mermaid/client')
const PLUGINS_ROOT = resolve(here, '../../plugins')
const CACHE = PLUGIN_CLIENT_CACHE_DIR
mkdirSync(CACHE, { recursive: true })

// ---------------------------------------------------------------------------
// 1. 纯函数裁决
// ---------------------------------------------------------------------------

const cbContribution = (pluginId: string, id: string, languages: string[], extra: Record<string, unknown> = {}): PluginUiContribution => ({
  pluginId,
  surface: 'markdown.codeBlock',
  spec: { id, languages, ...extra },
})

test('matchMarkdownCodeBlock：语言精确匹配、大小写归一、未命中返回 null', { timeout: 60_000 }, () => {
  const contributions = [cbContribution('builtin:json-render', 'json-cards', ['ui', 'json-render'])]
  assert.ok(matchMarkdownCodeBlock(contributions, 'ui') !== null)
  assert.ok(matchMarkdownCodeBlock(contributions, 'JSON-RENDER'.toLowerCase()) !== null)
  assert.equal(matchMarkdownCodeBlock(contributions, 'mermaid'), null, '未声明语言不命中')
  assert.equal(matchMarkdownCodeBlock(contributions, 'uix'), null, '不做前缀/子串匹配')
  assert.equal(matchMarkdownCodeBlock([], 'ui'), null, '无贡献（停用后）不命中')
})

test('matchMarkdownCodeBlock：priority 降序稳定裁决（同分保持贡献顺序）', { timeout: 60_000 }, () => {
  const contributions = [
    cbContribution('p1', 'a', ['ui']),
    cbContribution('p2', 'b', ['ui'], { priority: 10 }),
    cbContribution('p3', 'c', ['ui'], { priority: 10 }),
    cbContribution('p4', 'd', ['ui'], { priority: -1 }),
  ]
  assert.equal(matchMarkdownCodeBlock(contributions, 'ui')!.spec.id, 'b', '高优先级在前；同分取贡献顺序在先者')
})

test('enable/disable 语义：贡献移除后同语言回退 null（不按插件 ID 硬编码）', { timeout: 60_000 }, () => {
  const withPlugin = [cbContribution('builtin:json-render', 'json-cards', ['ui'])]
  const afterDisable: PluginUiContribution[] = []
  assert.ok(matchMarkdownCodeBlock(withPlugin, 'ui') !== null)
  assert.equal(matchMarkdownCodeBlock(afterDisable, 'ui'), null)
})

// ---------------------------------------------------------------------------
// 2. 宿主回退：无插件命中渲染普通代码块
// ---------------------------------------------------------------------------

test('CodeBlockRenderer：无命中回退宿主普通代码块（语言标签 + 源码全文）', { timeout: 60_000 }, () => {
  const store = makeTestStore()
  const host = document.createElement('div')
  let root: ReturnType<typeof createRoot> | undefined
  act(() => {
    root = createRoot(host)
    root.render(e(
      HostStoreProviders, { value: store },
      e(CodeBlockRenderer, { language: 'python', code: 'print("hi")' }),
    ))
  })
  assert.match(host.textContent ?? '', /python/)
  assert.match(host.textContent ?? '', /print\("hi"\)/)
  act(() => { root!.unmount() })
})

// ---------------------------------------------------------------------------
// 3. 真实编译：json-render / mermaid clientRoot 产物可运行
// ---------------------------------------------------------------------------

const compiledCache = new Map<string, Promise<Record<string, unknown>>>()

function importJsonRender(): Promise<Record<string, unknown>> {
  const key = 'builtin:json-render'
  let pending = compiledCache.get(key)
  if (pending === undefined) {
    pending = importCompiledPluginClient(key, JSON_RENDER_ROOT, 'index.tsx', CACHE)
    compiledCache.set(key, pending)
  }
  return pending
}

async function importCompiled(root: string, pluginId: string, npmRoots?: Array<{ specifiers: string[]; packageRoot: string }>): Promise<Record<string, unknown>> {
  if (npmRoots === undefined && pluginId === 'builtin:json-render') {
    return await importJsonRender()
  }
  const { compilePluginClientModule } = await import('@helmx/plugin-build')
  const { code } = await compilePluginClientModule(pluginId, root, 'index.tsx', CACHE, npmRoots ? { npmRoots } : undefined)
  return await import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`) as Record<string, unknown>
}

test('json-render client 真实编译：模块可导入且导出 JsonRenderCodeBlock 组件与插件样式', { timeout: 60_000 }, async () => {
  const mod = await importCompiled(JSON_RENDER_ROOT, 'builtin:json-render')
  assert.equal(typeof mod['JsonRenderCodeBlock'], 'function', 'JsonRenderCodeBlock 导出为组件函数')
  assert.equal(typeof mod['__helmxClientCss'], 'string', '__helmxClientCss 导出为 string')
  assert.ok((mod['__helmxClientCss'] as string).includes('.jr-card'), '必须包含 .jr-card 样式')
  assert.ok((mod['__helmxClientCss'] as string).includes('.jr-metric-grid'), '必须包含 .jr-metric-grid 样式')
})

test('mermaid client 真实编译（受控 npm bundle）：模块可导入且不依赖宿主 mermaid 全局', { timeout: 120_000 }, async () => {
  // 不挂载 __helmx_shared_mermaid：mermaid 经插件受控 npm 依赖自带，宿主零绑定
  ;(globalThis as Record<string, unknown>).__helmx_shared_mermaid = undefined
  const mod = await importCompiled(MERMAID_ROOT, 'builtin:mermaid', [
    { specifiers: ['mermaid/dist/mermaid.esm.min.mjs'], packageRoot: PLUGINS_ROOT },
  ])
  assert.equal(typeof mod['MermaidCodeBlock'], 'function', 'MermaidCodeBlock 导出为组件函数')
})

// ---------------------------------------------------------------------------
// 4. json-render 运行：合法 JSON 卡片 / 非法 JSON 回退源码 / 流式截断不伪报成功
// ---------------------------------------------------------------------------

function renderBlock(contributions: PluginUiContribution[], language: string, code: string): Promise<{ host: HTMLElement; unmount: () => void }> {
  const store = makeTestStore({
    uiContributions: contributions,
  })
  const host = document.createElement('div')
  let root: ReturnType<typeof createRoot> | undefined
  act(() => {
    root = createRoot(host)
    root.render(e(
      HostStoreProviders, { value: store },
      e(CodeBlockRenderer, { language, code, conversationId: 1 }),
    ))
  })
  return Promise.resolve({ host, unmount: () => act(() => { root!.unmount() }) })
}

const jsonContribs = [cbContribution('builtin:json-render', 'json-cards', ['ui', 'json-render'], {
  client: { module: 'index.tsx', export: 'JsonRenderCodeBlock' },
})]

test('CodeBlockRenderer + json-render：合法 JSON 渲染卡片（真实编译产物 + ViewBoundary）', { timeout: 120_000 }, async () => {
  const mod = await importCompiled(JSON_RENDER_ROOT, 'builtin:json-render')
  seedPluginClientModule('builtin:json-render', 'index.tsx', mod)
  const spec = JSON.stringify({ component: 'Card', title: '指标', children: [
    { component: 'MetricGrid', cols: 2, children: [
      { component: 'MetricCard', label: '在线', value: '3', tone: 'ok' },
      { component: 'MetricCard', label: '离线', value: '1', tone: 'err' },
    ] },
    { component: 'Text', text: 'hello-spec' },
  ] })
  const { host, unmount } = await renderBlock(jsonContribs, 'ui', spec)
  try {
    const text = host.textContent ?? ''
    assert.match(text, /指标/)
    assert.match(text, /hello-spec/)
    assert.match(text, /在线/)
  } finally {
    unmount()
  }
})

test('CodeBlockRenderer + json-render：非法 JSON 诚实回退源码（不伪报成功）', { timeout: 120_000 }, async () => {
  const mod = await importCompiled(JSON_RENDER_ROOT, 'builtin:json-render')
  seedPluginClientModule('builtin:json-render', 'index.tsx', mod)
  const broken = '{"component": "Card", "title": "流式截断' // JSON.parse 必败
  const { host, unmount } = await renderBlock(jsonContribs, 'ui', broken)
  try {
    const text = host.textContent ?? ''
    assert.match(text, /流式截断/, '源码原文可见（可复制）')
    assert.ok(!text.includes('界面声明无效'), '解析失败不冒充渲染降级')
  } finally {
    unmount()
  }
})

test('CodeBlockRenderer：加载失败显式诊断 + 源码可复制（诚实性纪律）', { timeout: 60_000 }, async () => {
  // 命中贡献但模块 404（fetch 失败）：显示错误横幅与源码全文
  const store = makeTestStore({ uiContributions: jsonContribs })
  const host = document.createElement('div')
  let root: ReturnType<typeof createRoot> | undefined
  const code = '{"component": "Text", "text": "x"}'
  const origFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response('{"error":{"message":"not found"}}', { status: 404 })) as typeof fetch
  const { CodeBlockRenderer: CBR } = await import('../src/conversation/CodeBlockRenderer.js')
  act(() => {
    root = createRoot(host)
    root.render(e(
      HostStoreProviders, { value: store },
      e(CBR, { language: 'ui', code }),
    ))
  })
  // 等待异步加载失败呈现
  await waitForCondition(() => /render failed|Failed to load/.test(host.textContent ?? ''))
  act(() => { root!.render(e(HostStoreProviders, { value: store }, e(CBR, { language: 'ui', code }))) })
  const text = host.textContent ?? ''
  assert.match(text, /render failed|Failed to load/)
  assert.match(text, /not found|404/)
  assert.ok(text.includes('"component"'), '源码原文保留（可复制）')
  globalThis.fetch = origFetch
  act(() => { root!.unmount() })
})

test('CodeBlockRenderer 从 store.plugins 读取 clientHashes：命中 O(1) 缓存零请求，未命中携带 &hash=', { timeout: 60_000 }, async () => {
  const { resetPluginClientCache } = await import('../src/lib/plugin-client.js')
  resetPluginClientCache()
  const origFetch = globalThis.fetch
  const requestedUrls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requestedUrls.push(String(input))
    return new Response(JSON.stringify({ error: { message: 'miss' } }), { status: 404 })
  }) as typeof fetch

  const host = document.createElement('div')
  let root: ReturnType<typeof createRoot> | undefined
  try {
    const CustomBlock = (props: { code: string }) => e('div', { className: 'custom-hash-cb' }, props.code)
    seedPluginClientModule('cb-hash-plugin', 'index.tsx', { CustomBlock }, 'cb-hash-1')
    const cbContribs = [cbContribution('cb-hash-plugin', 'custom', ['customlang'], {
      client: { module: 'index.tsx', export: 'CustomBlock' },
    })]
    const storeHit = makeTestStore({
      uiContributions: cbContribs,
      plugins: [{
        id: 'cb-hash-plugin',
        name: 'CB',
        enabled: true,
        status: 'active',
        hooks: [],
        actions: [],
        tools: [],
        clientHashes: { 'index.tsx': 'cb-hash-1' },
      }],
    })
    await act(async () => {
      root = createRoot(host)
      root.render(e(HostStoreProviders, { value: storeHit }, e(CodeBlockRenderer, { language: 'customlang', code: 'ok' })))
    })
    assert.equal(host.querySelector('.custom-hash-cb')?.textContent, 'ok')
    assert.equal(requestedUrls.length, 0, 'expectedHash 命中时不得发网络请求')

    // 未命中新 hash 时，发起请求必须附带 &hash=cb-hash-2
    storeHit.updateLive((prev) => ({
      ...prev,
      plugins: prev.plugins.map((plug) => (plug.id === 'cb-hash-plugin' ? { ...plug, clientHashes: { 'index.tsx': 'cb-hash-2' } } : plug)),
    }))
    await act(async () => {
      root!.render(e(HostStoreProviders, { value: storeHit }, e(CodeBlockRenderer, { language: 'customlang', code: 'ok' })))
    })
    await waitForCondition(() => requestedUrls.some((u) => u.includes('module=index.tsx&hash=cb-hash-2')))
    assert.ok(requestedUrls.some((u) => u.includes('module=index.tsx&hash=cb-hash-2')), `未命中应携带 &hash=：${JSON.stringify(requestedUrls)}`)
  } finally {
    if (root !== undefined) await act(async () => root!.unmount())
    globalThis.fetch = origFetch
    resetPluginClientCache()
  }
})

// ---------------------------------------------------------------------------
// 5. Embedded chrome + MarkdownEditorHostProvider bridge
// ---------------------------------------------------------------------------

test('CodeBlockRenderer(chrome="embedded", readOnlyPreview)：省略外框与双头并在 loading/error/ready/unmatched 透传属性', { timeout: 60_000 }, async () => {
  resetPluginClientCache()
  const origFetch = globalThis.fetch
  const host = document.createElement('div')
  document.body.appendChild(host)
  let root: ReturnType<typeof createRoot> | undefined
  try {
    // 1. Unmatched language with chrome="embedded" omits .code-block-wrap / .code-block-header
    const emptyStore = makeTestStore()
    await act(async () => {
      root = createRoot(host)
      root.render(
        e(
          HostStoreProviders,
          { value: emptyStore },
          e(CodeBlockRenderer, { language: 'python', code: 'print(1)', chrome: 'embedded', readOnlyPreview: true }),
        ),
      )
    })
    assert.ok(host.querySelector('.code-block-wrap') === null, 'embedded unmatched fallback must omit .code-block-wrap')
    assert.ok(host.querySelector('.code-block-header') === null, 'embedded unmatched fallback must omit .code-block-header')
    assert.match(host.textContent ?? '', /print\(1\)/)

    // 2. Loading & Error states with chrome="embedded" omit outer .code-block-wrap and .code-block-header
    let resolveFetch!: (res: Response) => void
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        resolveFetch = resolve
      })) as typeof fetch

    const loadingContribs = [
      cbContribution('emb:loader', 'emb-block', ['emb-lang'], {
        client: { module: 'index.tsx', export: 'EmbeddedBlock' },
      }),
    ]
    const loadingStore = makeTestStore({ uiContributions: loadingContribs })
    await act(async () => {
      root!.render(
        e(
          HostStoreProviders,
          { value: loadingStore },
          e(CodeBlockRenderer, { language: 'emb-lang', code: '{"k":1}', chrome: 'embedded', readOnlyPreview: true }),
        ),
      )
    })
    assert.ok(host.querySelector('.code-block-wrap') === null, 'embedded loading state must omit .code-block-wrap')
    assert.ok(host.querySelector('.code-block-header') === null, 'embedded loading state must omit .code-block-header')
    assert.match(host.textContent ?? '', /Loading emb-lang renderer/)

    await act(async () => {
      resolveFetch(new Response(JSON.stringify({ error: { message: 'missing bundle' } }), { status: 404 }))
      await Promise.resolve()
    })
    await waitForCondition(() => host.querySelector('.callout-error') !== null)
    assert.ok(host.querySelector('.code-block-wrap') === null, 'embedded error state must omit .code-block-wrap')
    assert.ok(host.querySelector('.code-block-header') === null, 'embedded error state must omit .code-block-header')
    assert.match(host.textContent ?? '', /missing bundle/)
    assert.ok((host.textContent ?? '').includes('{"k":1}'), 'embedded error state retains copyable source')

    // 3. Ready state forwards chrome="embedded" and readOnlyPreview={true} to Component
    const receivedProps: Array<Record<string, unknown>> = []
    const ReadyProbe = (props: Record<string, unknown>) => {
      receivedProps.push(props)
      return e('div', { className: 'emb-ready-probe' }, `${String(props['chrome'])}:${String(props['readOnlyPreview'])}`)
    }
    seedPluginClientModule('emb:ready', 'index.tsx', { ReadyProbe }, 'emb-h1')
    const readyStore = makeTestStore({
      uiContributions: [
        cbContribution('emb:ready', 'ready-block', ['ready-lang'], {
          client: { module: 'index.tsx', export: 'ReadyProbe' },
        }),
      ],
      plugins: [
        {
          id: 'emb:ready',
          name: 'Ready',
          enabled: true,
          status: 'active',
          hooks: [],
          actions: [],
          tools: [],
          clientHashes: { 'index.tsx': 'emb-h1' },
        },
      ],
    })
    await act(async () => {
      root!.render(
        e(
          HostStoreProviders,
          { value: readyStore },
          e(CodeBlockRenderer, { language: 'ready-lang', code: 'body', conversationId: 9, chrome: 'embedded', readOnlyPreview: true }),
        ),
      )
    })
    assert.equal(host.querySelector('.emb-ready-probe')?.textContent, 'embedded:true')
    assert.deepEqual(receivedProps[0], {
      language: 'ready-lang',
      code: 'body',
      conversationId: 9,
      chrome: 'embedded',
      readOnlyPreview: true,
    })
  } finally {
    if (root !== undefined) {
      await act(async () => {
        root!.unmount()
      })
    }
    host.remove()
    globalThis.fetch = origFetch
    resetPluginClientCache()
  }
})

test('HostStoreProviders(MarkdownEditorHostBridge) 为 <MarkdownEditor> 注入嵌入式插件预览，并响应贡献停用与隔离流式帧', { timeout: 60_000 }, async () => {
  resetPluginClientCache()
  const previewCalls: Array<Record<string, unknown>> = []
  const DiagramProbe = (props: Record<string, unknown>) => {
    previewCalls.push(props)
    return e('div', { className: 'bridge-diagram-preview' }, `PREVIEW:${String(props['code'])}`)
  }
  seedPluginClientModule('builtin:bridge-diagram', 'index.tsx', { DiagramProbe }, 'bd-h1')

  const contrib = cbContribution('builtin:bridge-diagram', 'diagram', ['mermaid'], {
    client: { module: 'index.tsx', export: 'DiagramProbe' },
  })
  const store = makeTestStore({
    uiContributions: [contrib],
    plugins: [
      {
        id: 'builtin:bridge-diagram',
        name: 'Bridge Diagram',
        enabled: true,
        status: 'active',
        hooks: [],
        actions: [],
        tools: [],
        clientHashes: { 'index.tsx': 'bd-h1' },
      },
    ],
  })

  let editorWrapperRenders = 0
  const EditorHolder = React.memo(function EditorHolder() {
    editorWrapperRenders += 1
    return e(MarkdownEditor, {
      variant: 'document',
      value: 'Intro\n\n```mermaid\ngraph TD\n  A --> B\n```',
      onChange: () => {},
    })
  })

  const host = document.createElement('div')
  document.body.appendChild(host)
  let root: ReturnType<typeof createRoot> | undefined
  try {
    await act(async () => {
      root = createRoot(host)
      root.render(e(HostStoreProviders, { value: store }, e(EditorHolder)))
    })
    await waitForCondition(() => host.querySelector('.bridge-diagram-preview') !== null)

    const previewEl = host.querySelector('.bridge-diagram-preview')!
    assert.equal(previewEl.textContent, 'PREVIEW:graph TD\n  A --> B')
    assert.equal(previewCalls[0]?.['chrome'], 'embedded')
    assert.equal(previewCalls[0]?.['readOnlyPreview'], true)
    assert.ok(host.querySelector('.helmx-md-codeblock-header') !== null, 'MarkdownEditor keeps its single unified header')
    assert.ok(host.querySelector('.code-block-header') === null, 'embedded preview never renders a duplicate .code-block-header')

    // High-frequency streaming token bursts on conversationLives must not re-render MarkdownEditorHostBridge or EditorHolder
    const rendersBeforeBurst = editorWrapperRenders
    for (let i = 1; i <= 5; i += 1) {
      await act(async () => {
        store.updateLive((prev) =>
          applyTransientLiveFrame(prev, {
            live: { conversationId: 1, text: `stream-${i}`, tools: [], updatedAt: 100 + i } as ConversationLive,
          }),
        )
      })
    }
    assert.equal(editorWrapperRenders, rendersBeforeBurst, 'streaming live bursts must not cascade through MarkdownEditorHostBridge')

    // Disabling plugin removes uiContributions -> MarkdownEditor refreshes and clears embedded preview slot
    await act(async () => {
      store.updateLive((prev) => ({ ...prev, uiContributions: [] }))
    })
    await waitForCondition(() => host.querySelector('.bridge-diagram-preview') === null)
    assert.ok(host.querySelector('.helmx-md-code-preview--hidden') !== null, 'removing contribution hides embedded preview container')
    assert.ok(host.querySelector('.helmx-md-codeblock-pre--collapsed') === null, 'removing contribution expands code source')
  } finally {
    if (root !== undefined) {
      await act(async () => {
        root!.unmount()
      })
    }
    host.remove()
    resetPluginClientCache()
  }
})

// ---------------------------------------------------------------------------
// 6. 缓存清单验证
// ---------------------------------------------------------------------------

test('共享编译缓存写出 deps.json 清单（不删除共享缓存目录）', { timeout: 60_000 }, () => {
  const baseName = safeFileName('index.tsx')
  for (const pluginId of ['builtin:json-render', 'builtin:mermaid']) {
    const depsPath = join(CACHE, 'plugin-staging', safeDirName(pluginId), `${baseName}.deps.json`)
    assert.ok(existsSync(depsPath), `${pluginId} 应写出共享缓存清单：${depsPath}`)
    const manifest = JSON.parse(readFileSync(depsPath, 'utf8')) as { module?: string; contentHash?: string }
    assert.equal(manifest.module, 'index.tsx')
    assert.ok(typeof manifest.contentHash === 'string' && manifest.contentHash.length > 0)
  }
})
