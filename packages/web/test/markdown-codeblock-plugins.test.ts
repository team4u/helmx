/**
 * markdown.codeBlock 扩展机制集成测试（真实编译 + 真实运行）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ConversationLive, PluginUiContribution } from '@helmx/protocol'
import { MarkdownEditor } from '@helmx/ui'
import { safeDirName, safeFileName } from '@helmx/plugin-build'
import { applyTransientLiveFrame } from '../src/lib/live-state.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { matchMarkdownCodeBlock } from '../src/conversation/codeblock-registry-model.js'
import { waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { deferred, makePlugin } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import {
  importCompiledPluginClient,
  mountPluginNamespaceGlobals,
  PLUGIN_CLIENT_CACHE_DIR,
} from './helpers/plugin-namespace.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const e = React.createElement
const here = dirname(fileURLToPath(import.meta.url))
mountPluginNamespaceGlobals(await import('@helmx/plugin-client'))
const { CodeBlockRenderer } = await import('../src/conversation/CodeBlockRenderer.js')

const JSON_RENDER_ROOT = resolve(here, '../../plugins/src/json-render/client')
const MERMAID_ROOT = resolve(here, '../../plugins/src/mermaid/client')
const PLUGINS_ROOT = resolve(here, '../../plugins')
const CACHE = PLUGIN_CLIENT_CACHE_DIR
mkdirSync(CACHE, { recursive: true })

const cbContribution = (
  pluginId: string,
  id: string,
  languages: string[],
  extra: Record<string,
  unknown> = {},
): PluginUiContribution => ({
  pluginId,
  surface: 'markdown.codeBlock',
  spec: { id, languages, ...extra },
})

test('matchMarkdownCodeBlock：语言精确匹配、大小写归一、未命中返回 null', () => {
  const contributions = [cbContribution('builtin:json-render', 'json-cards', ['ui', 'json-render'])]
  assert.ok(matchMarkdownCodeBlock(contributions, 'ui') !== null)
  assert.ok(matchMarkdownCodeBlock(contributions, 'JSON-RENDER'.toLowerCase()) !== null)
  assert.equal(matchMarkdownCodeBlock(contributions, 'mermaid'), null)
  assert.equal(matchMarkdownCodeBlock(contributions, 'uix'), null)
  assert.equal(matchMarkdownCodeBlock([], 'ui'), null)
})

test('matchMarkdownCodeBlock：priority 降序稳定裁决（同分保持贡献顺序）', () => {
  const contributions = [
    cbContribution('p1', 'a', ['ui']),
    cbContribution('p2', 'b', ['ui'], { priority: 10 }),
    cbContribution('p3', 'c', ['ui'], { priority: 10 }),
    cbContribution('p4', 'd', ['ui'], { priority: -1 }),
  ]
  assert.equal(matchMarkdownCodeBlock(contributions, 'ui')!.spec.id, 'b')
})

test('enable/disable 语义：贡献移除后同语言回退 null（不按插件 ID 硬编码）', () => {
  assert.ok(matchMarkdownCodeBlock([cbContribution('builtin:json-render', 'json-cards', ['ui'])], 'ui') !== null)
  assert.equal(matchMarkdownCodeBlock([], 'ui'), null)
})

test('CodeBlockRenderer：无命中回退宿主普通代码块（语言标签 + 源码全文）', async () => {
  const store = makeTestStore()
  await withMountedRoot(
    e(HostStoreProviders, { value: store }, e(CodeBlockRenderer, { language: 'python', code: 'print("hi")' })),
    ({ host }) => {
      assert.match(host.textContent ?? '', /python/)
      assert.match(host.textContent ?? '', /print\("hi"\)/)
    },
  )
})

const compiledCache = new Map<string, Promise<Record<string, unknown>>>()
async function importCompiled(
  root: string,
  pluginId: string,
  npmRoots?: Array<{ specifiers: string[]; packageRoot: string }>,
): Promise<Record<string, unknown>> {
  if (npmRoots === undefined && pluginId === 'builtin:json-render') {
    let pending = compiledCache.get(pluginId)
    if (pending === undefined) {
      pending = importCompiledPluginClient(pluginId, JSON_RENDER_ROOT, 'index.tsx', CACHE)
      compiledCache.set(pluginId, pending)
    }
    return pending
  }
  const { compilePluginClientModule } = await import('@helmx/plugin-build')
  const { code } = await compilePluginClientModule(
    pluginId,
    root,
    'index.tsx',
    CACHE,
    npmRoots ? { npmRoots } : undefined,
  )
  return (await import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`)) as Record<string, unknown>
}

test('json-render client 真实编译：模块可导入且导出 JsonRenderCodeBlock 组件与插件样式', async () => {
  const mod = await importCompiled(JSON_RENDER_ROOT, 'builtin:json-render')
  assert.equal(typeof mod['JsonRenderCodeBlock'], 'function')
  assert.equal(typeof mod['__helmxClientCss'], 'string')
  assert.ok((mod['__helmxClientCss'] as string).includes('.jr-card'))
  assert.ok((mod['__helmxClientCss'] as string).includes('.jr-metric-grid'))
})

test('mermaid client 真实编译（受控 npm bundle）：模块可导入且不依赖宿主 mermaid 全局', { timeout: 120_000 }, async () => {
  ;(globalThis as Record<string, unknown>).__helmx_shared_mermaid = undefined
  const mod = await importCompiled(MERMAID_ROOT, 'builtin:mermaid', [
    { specifiers: ['mermaid/dist/mermaid.esm.min.mjs'], packageRoot: PLUGINS_ROOT },
  ])
  assert.equal(typeof mod['MermaidCodeBlock'], 'function')
})

const jsonContribs = [
  cbContribution('builtin:json-render', 'json-cards', ['ui', 'json-render'], {
    client: { module: 'index.tsx', export: 'JsonRenderCodeBlock' },
  }),
]

test('CodeBlockRenderer + json-render：合法 JSON 渲染卡片（真实编译产物 + ViewBoundary）', { timeout: 120_000 }, async () => {
  seedPluginClientModule(
    'builtin:json-render',
    'index.tsx',
    await importCompiled(JSON_RENDER_ROOT, 'builtin:json-render'),
  )
  const spec = JSON.stringify({
    component: 'Card',
    title: '指标',
    children: [
      {
        component: 'MetricGrid',
        cols: 2,
        children: [
          { component: 'MetricCard', label: '在线', value: '3', tone: 'ok' },
          { component: 'MetricCard', label: '离线', value: '1', tone: 'err' },
        ],
      },
      { component: 'Text', text: 'hello-spec' },
    ],
  })
  await withMountedRoot(
    e(
      HostStoreProviders,
      { value: makeTestStore({ uiContributions: jsonContribs }) },
      e(CodeBlockRenderer, { language: 'ui', code: spec, conversationId: 1 }),
    ),
    ({ host }) => {
      const text = host.textContent ?? ''
      assert.match(text, /指标/)
      assert.match(text, /hello-spec/)
      assert.match(text, /在线/)
    },
  )
})

test('CodeBlockRenderer + json-render：非法 JSON 诚实回退源码（不伪报成功）', { timeout: 120_000 }, async () => {
  seedPluginClientModule(
    'builtin:json-render',
    'index.tsx',
    await importCompiled(JSON_RENDER_ROOT, 'builtin:json-render'),
  )
  await withMountedRoot(
    e(
      HostStoreProviders,
      { value: makeTestStore({ uiContributions: jsonContribs }) },
      e(CodeBlockRenderer, { language: 'ui', code: '{"component": "Card", "title": "流式截断', conversationId: 1 }),
    ),
    ({ host }) => {
      const text = host.textContent ?? ''
      assert.match(text, /流式截断/)
      assert.ok(!text.includes('界面声明无效'))
    },
  )
})

test('CodeBlockRenderer：加载失败显式诊断 + 源码可复制（诚实性纪律）', async () => {
  const store = makeTestStore({ uiContributions: jsonContribs })
  const code = '{"component": "Text", "text": "x"}'
  await withFetchStub(async () => new Response('{"error":{"message":"not found"}}', { status: 404 }), async () => {
    await withMountedRoot(e(
      HostStoreProviders,
      { value: store },
      e(CodeBlockRenderer, { language: 'ui', code }),
    ), async ({ host, rerender }) => {
      await waitForCondition(() => /render failed|Failed to load/.test(host.textContent ?? ''))
      await rerender(e(HostStoreProviders, { value: store }, e(CodeBlockRenderer, { language: 'ui', code })))
      const text = host.textContent ?? ''
      assert.match(text, /render failed|Failed to load/)
      assert.match(text, /not found|404/)
      assert.ok(text.includes('"component"'))
    })
  })
})

test('CodeBlockRenderer 从 store.plugins 读取 clientHashes：命中 O(1) 缓存零请求，未命中携带 &hash=', async () => {
  resetPluginClientCache()
  const requestedUrls: string[] = []
  try {
    await withFetchStub(
      async (input) => {
        requestedUrls.push(String(input))
        return jsonOk({ error: { message: 'miss' } }, 404)
      },
      async () => {
        seedPluginClientModule(
          'cb-hash-plugin',
          'index.tsx',
          { CustomBlock: (props: { code: string }) => e('div', { className: 'custom-hash-cb' }, props.code) },
          'cb-hash-1',
        )
        const storeHit = makeTestStore({
          uiContributions: [cbContribution(
            'cb-hash-plugin',
            'custom',
            ['customlang'],
            { client: { module: 'index.tsx', export: 'CustomBlock' } },
          )],
          plugins: [makePlugin({
            id: 'cb-hash-plugin',
            name: 'CB',
            status: 'active',
            clientHashes: { 'index.tsx': 'cb-hash-1' },
          })],
        })
        await withMountedRoot(
          e(HostStoreProviders, { value: storeHit }, e(CodeBlockRenderer, { language: 'customlang', code: 'ok' })),
          async ({ host, rerender }) => {
            assert.equal(host.querySelector('.custom-hash-cb')?.textContent, 'ok')
            assert.equal(requestedUrls.length, 0)

            storeHit.updateLive((prev) => ({
              ...prev,
              plugins: prev.plugins.map((plug) => (plug.id === 'cb-hash-plugin' ? {
                ...plug,
                clientHashes: { 'index.tsx': 'cb-hash-2' },
              } : plug)),
            }))
            await rerender(e(
              HostStoreProviders,
              { value: storeHit },
              e(CodeBlockRenderer, { language: 'customlang', code: 'ok' }),
            ))
            await waitForCondition(() => requestedUrls.some((u) => u.includes('module=index.tsx&hash=cb-hash-2')))
            assert.ok(requestedUrls.some((u) => u.includes('module=index.tsx&hash=cb-hash-2')))
          },
        )
      },
    )
  } finally {
    resetPluginClientCache()
  }
})

test('CodeBlockRenderer(chrome="embedded", readOnlyPreview)：省略外框与双头并在 loading/error/ready/unmatched 透传属性', async () => {
  resetPluginClientCache()
  const fetchGate = deferred<Response>()
  try {
    await withFetchStub(() => fetchGate.promise, async () => {
      await withMountedRoot(
        e(
          HostStoreProviders,
          { value: makeTestStore() },
          e(CodeBlockRenderer, { language: 'python', code: 'print(1)', chrome: 'embedded', readOnlyPreview: true }),
        ),
        async ({ host, rerender }) => {
          assert.ok(host.querySelector('.code-block-wrap') === null &&
            host.querySelector('.code-block-header') === null)
          assert.match(host.textContent ?? '', /print\(1\)/)

          const loadingStore = makeTestStore({
            uiContributions: [cbContribution(
              'emb:loader',
              'emb-block',
              ['emb-lang'],
              { client: { module: 'index.tsx', export: 'EmbeddedBlock' } },
            )],
          })
          await rerender(
            e(
              HostStoreProviders,
              { value: loadingStore },
              e(
                CodeBlockRenderer,
                { language: 'emb-lang', code: '{"k":1}', chrome: 'embedded', readOnlyPreview: true },
              ),
            ),
          )
          assert.ok(host.querySelector('.code-block-wrap') === null &&
            host.querySelector('.code-block-header') === null)
          assert.match(host.textContent ?? '', /Loading emb-lang renderer/)

          await act(async () => {
            fetchGate.resolve(jsonOk({ error: { message: 'missing bundle' } }, 404))
            await Promise.resolve()
          })
          await waitForCondition(() => host.querySelector('.callout-error') !== null)
          assert.ok(host.querySelector('.code-block-wrap') === null &&
            host.querySelector('.code-block-header') === null)
          assert.match(host.textContent ?? '', /missing bundle/)
          assert.ok((host.textContent ?? '').includes('{"k":1}'))

          const receivedProps: Array<Record<string, unknown>> = []
          seedPluginClientModule(
            'emb:ready',
            'index.tsx',
            {
              ReadyProbe: (props: Record<string, unknown>) => {
                receivedProps.push(props)
                return e('div', { className: 'emb-ready-probe' }, `${String(props['chrome'])}:${String(props['readOnlyPreview'])}`)
              },
            },
            'emb-h1',
          )
          const readyStore = makeTestStore({
            uiContributions: [cbContribution(
              'emb:ready',
              'ready-block',
              ['ready-lang'],
              { client: { module: 'index.tsx', export: 'ReadyProbe' } },
            )],
            plugins: [makePlugin({
              id: 'emb:ready',
              name: 'Ready',
              status: 'active',
              clientHashes: { 'index.tsx': 'emb-h1' },
            })],
          })
          await rerender(
            e(
              HostStoreProviders,
              { value: readyStore },
              e(
                CodeBlockRenderer,
                { language: 'ready-lang', code: 'body', conversationId: 9, chrome: 'embedded', readOnlyPreview: true },
              ),
            ),
          )
          assert.equal(host.querySelector('.emb-ready-probe')?.textContent, 'embedded:true')
          assert.deepEqual(receivedProps[0], {
            language: 'ready-lang',
            code: 'body',
            conversationId: 9,
            chrome: 'embedded',
            readOnlyPreview: true,
            // 宿主仅在围栏未闭合时给出流式/中断标志；闭合块两者皆缺省
            streaming: undefined,
            interrupted: undefined,
          })
        },
      )
    })
  } finally {
    resetPluginClientCache()
  }
})

test('HostStoreProviders(MarkdownEditorHostBridge) 为 <MarkdownEditor> 注入嵌入式插件预览，并响应贡献停用与隔离流式帧', async () => {
  resetPluginClientCache()
  const previewCalls: Array<Record<string, unknown>> = []
  seedPluginClientModule(
    'builtin:bridge-diagram',
    'index.tsx',
    {
      DiagramProbe: (props: Record<string, unknown>) => {
        previewCalls.push(props)
        return e('div', { className: 'bridge-diagram-preview' }, `PREVIEW:${String(props['code'])}`)
      },
    },
    'bd-h1',
  )
  const store = makeTestStore({
    uiContributions: [cbContribution(
      'builtin:bridge-diagram',
      'diagram',
      ['mermaid'],
      { client: { module: 'index.tsx', export: 'DiagramProbe' } },
    )],
    plugins: [makePlugin({
      id: 'builtin:bridge-diagram',
      name: 'Bridge Diagram',
      status: 'active',
      clientHashes: { 'index.tsx': 'bd-h1' },
    })],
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

  try {
    await withMountedRoot(e(HostStoreProviders, { value: store }, e(EditorHolder)), async ({ host }) => {
      await waitForCondition(() => host.querySelector('.bridge-diagram-preview') !== null)
      assert.equal(host.querySelector('.bridge-diagram-preview')!.textContent, 'PREVIEW:graph TD\n  A --> B')
      assert.equal(previewCalls[0]?.['chrome'], 'embedded')
      assert.equal(previewCalls[0]?.['readOnlyPreview'], true)
      assert.ok(host.querySelector('.helmx-md-codeblock-header') !== null &&
        host.querySelector('.code-block-header') === null)

      const rendersBeforeBurst = editorWrapperRenders
      for (let i = 1; i <= 5; i += 1) {
        await act(async () =>
          store.updateLive((prev) =>
            applyTransientLiveFrame(prev, { live: { conversationId: 1, text: `stream-${i}`, tools: [], updatedAt: 100 + i } as ConversationLive }),
          ),
        )
      }
      assert.equal(editorWrapperRenders, rendersBeforeBurst)

      await act(async () => store.updateLive((prev) => ({ ...prev, uiContributions: [] })))
      await waitForCondition(() => host.querySelector('.bridge-diagram-preview') === null)
      assert.ok(host.querySelector('.helmx-md-code-preview--hidden') !== null)
      assert.ok(host.querySelector('.helmx-md-codeblock-pre--collapsed') === null)
    })
  } finally {
    resetPluginClientCache()
  }
})

test('共享编译缓存写出 deps.json 清单（不删除共享缓存目录）', () => {
  const baseName = safeFileName('index.tsx')
  for (const pluginId of ['builtin:json-render', 'builtin:mermaid']) {
    const depsPath = join(CACHE, 'plugin-staging', safeDirName(pluginId), `${baseName}.deps.json`)
    assert.ok(existsSync(depsPath))
    const manifest = JSON.parse(readFileSync(depsPath, 'utf8')) as { module?: string; contentHash?: string }
    assert.equal(manifest.module, 'index.tsx')
    assert.ok(typeof manifest.contentHash === 'string' && manifest.contentHash.length > 0)
  }
})
