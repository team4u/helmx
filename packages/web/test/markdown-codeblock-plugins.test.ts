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
import { deferred, makePlugin, makeTestStore } from './helpers/fixtures.js'
import { HostStoreProviders, withStoreRoot } from './helpers/host-store.js'
import { importCompiledPluginClient, mountPluginNamespaceGlobals, PLUGIN_CLIENT_CACHE_DIR } from './helpers/plugin-namespace.js'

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

const cbContrib = (pluginId: string, id: string, languages: string[], extra: Record<string, unknown> = {}): PluginUiContribution =>
  ({ pluginId, surface: 'markdown.codeBlock', spec: { id, languages, ...extra } })
const jsonContribs = [cbContrib('builtin:json-render', 'json-cards', ['ui', 'json-render'], { client: { module: 'index.tsx', export: 'JsonRenderCodeBlock' } })]

const compiledCache = new Map<string, Promise<Record<string, unknown>>>()
async function importCompiled(root: string, pluginId: string, npmRoots?: Array<{ specifiers: string[]; packageRoot: string }>) {
  if (npmRoots === undefined && pluginId === 'builtin:json-render') {
    let p = compiledCache.get(pluginId)
    if (!p) { p = importCompiledPluginClient(pluginId, JSON_RENDER_ROOT, 'index.tsx', CACHE); compiledCache.set(pluginId, p) }
    return p
  }
  const { compilePluginClientModule } = await import('@helmx/plugin-build')
  const { code } = await compilePluginClientModule(pluginId, root, 'index.tsx', CACHE, npmRoots ? { npmRoots } : undefined)
  return (await import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`)) as Record<string, unknown>
}

test('matchMarkdownCodeBlock 与未命中回退普通代码块', async () => {
  const contribs = [cbContrib('builtin:json-render', 'json-cards', ['ui', 'json-render'])]
  assert.ok(matchMarkdownCodeBlock(contribs, 'ui') !== null && matchMarkdownCodeBlock(contribs, 'json-render') !== null)
  assert.equal(matchMarkdownCodeBlock(contribs, 'mermaid'), null)
  assert.equal(matchMarkdownCodeBlock(contribs, 'uix'), null)
  assert.equal(matchMarkdownCodeBlock([], 'ui'), null)

  assert.equal(
    matchMarkdownCodeBlock([cbContrib('p1', 'a', ['ui']), cbContrib('p2', 'b', ['ui'], { priority: 10 }), cbContrib('p3', 'c', ['ui'], { priority: 10 }), cbContrib('p4', 'd', ['ui'], { priority: -1 })], 'ui')!.spec.id,
    'b',
  )

  await withStoreRoot(makeTestStore(), e(CodeBlockRenderer, { language: 'python', code: 'print("hi")' }), ({ host }) => {
    assert.match(host.textContent ?? '', /python[\s\S]*print\("hi"\)/)
  })
})

test('json-render & mermaid 真实编译、合法/非法 JSON 渲染与 deps.json 清单', { timeout: 120_000 }, async () => {
  const jrMod = await importCompiled(JSON_RENDER_ROOT, 'builtin:json-render')
  assert.equal(typeof jrMod['JsonRenderCodeBlock'], 'function')
  assert.ok(typeof jrMod['__helmxClientCss'] === 'string' && jrMod['__helmxClientCss'].includes('.jr-card') && jrMod['__helmxClientCss'].includes('.jr-metric-grid'))

  ;(globalThis as Record<string, unknown>).__helmx_shared_mermaid = undefined
  const mmdMod = await importCompiled(MERMAID_ROOT, 'builtin:mermaid', [{ specifiers: ['mermaid/dist/mermaid.esm.min.mjs'], packageRoot: PLUGINS_ROOT }])
  assert.equal(typeof mmdMod['MermaidCodeBlock'], 'function')

  seedPluginClientModule('builtin:json-render', 'index.tsx', jrMod)
  const spec = JSON.stringify({
    component: 'Card', title: '指标',
    children: [
      { component: 'MetricGrid', cols: 2, children: [{ component: 'MetricCard', label: '在线', value: '3', tone: 'ok' }, { component: 'MetricCard', label: '离线', value: '1', tone: 'err' }] },
      { component: 'Text', text: 'hello-spec' },
    ],
  })
  await withStoreRoot(makeTestStore({ uiContributions: jsonContribs }), e(CodeBlockRenderer, { language: 'ui', code: spec, conversationId: 1 }), ({ host }) => {
    const t = host.textContent ?? ''
    assert.ok(/指标/.test(t) && /hello-spec/.test(t) && /在线/.test(t))
  })
  await withStoreRoot(makeTestStore({ uiContributions: jsonContribs }), e(CodeBlockRenderer, { language: 'ui', code: '{"component": "Card", "title": "流式截断', conversationId: 1 }), ({ host }) => {
    const t = host.textContent ?? ''
    assert.ok(/流式截断/.test(t) && !t.includes('界面声明无效'))
  })

  const baseName = safeFileName('index.tsx')
  for (const pluginId of ['builtin:json-render', 'builtin:mermaid']) {
    const depsPath = join(CACHE, 'plugin-staging', safeDirName(pluginId), `${baseName}.deps.json`)
    assert.ok(existsSync(depsPath))
    const manifest = JSON.parse(readFileSync(depsPath, 'utf8')) as { module?: string; contentHash?: string }
    assert.ok(manifest.module === 'index.tsx' && typeof manifest.contentHash === 'string' && manifest.contentHash.length > 0)
  }
})

test('CodeBlockRenderer：加载失败显式诊断、clientHashes O(1) 缓存命中/变更重拉、embedded+readOnlyPreview', async () => {
  // 1. 404 加载失败显式诊断 + 保留源码
  resetPluginClientCache()
  const errStore = makeTestStore({ uiContributions: jsonContribs })
  const code = '{"component": "Text", "text": "x"}'
  await withFetchStub(async () => new Response('{"error":{"message":"not found"}}', { status: 404 }), async () => {
    await withStoreRoot(errStore, e(CodeBlockRenderer, { language: 'ui', code }), async ({ host, rerender }) => {
      await waitForCondition(() => /render failed|Failed to load/.test(host.textContent ?? ''))
      await rerender(e(CodeBlockRenderer, { language: 'ui', code }))
      const t = host.textContent ?? ''
      assert.ok(/render failed|Failed to load/.test(t) && /not found|404/.test(t) && t.includes('"component"'))
    })
  })

  // 2. clientHashes O(1) 缓存与变更拉新 hash
  resetPluginClientCache()
  const requestedUrls: string[] = []
  try {
    await withFetchStub(async (input) => { requestedUrls.push(String(input)); return jsonOk({ error: { message: 'miss' } }, 404) }, async () => {
      seedPluginClientModule('cb-hash-plugin', 'index.tsx', { CustomBlock: (p: { code: string }) => e('div', { className: 'custom-hash-cb' }, p.code) }, 'cb-hash-1')
      const storeHit = makeTestStore({
        uiContributions: [cbContrib('cb-hash-plugin', 'custom', ['customlang'], { client: { module: 'index.tsx', export: 'CustomBlock' } })],
        plugins: [makePlugin({ id: 'cb-hash-plugin', name: 'CB', status: 'active', clientHashes: { 'index.tsx': 'cb-hash-1' } })],
      })
      await withStoreRoot(storeHit, e(CodeBlockRenderer, { language: 'customlang', code: 'ok' }), async ({ host, rerender }) => {
        assert.ok(host.querySelector('.custom-hash-cb')?.textContent === 'ok' && requestedUrls.length === 0)
        storeHit.updateLive((prev) => ({ ...prev, plugins: prev.plugins.map((p) => (p.id === 'cb-hash-plugin' ? { ...p, clientHashes: { 'index.tsx': 'cb-hash-2' } } : p)) }))
        await rerender(e(CodeBlockRenderer, { language: 'customlang', code: 'ok' }))
        await waitForCondition(() => requestedUrls.some((u) => u.includes('module=index.tsx&hash=cb-hash-2')))
      })
    })
  } finally { resetPluginClientCache() }

  // 3. chrome="embedded" & readOnlyPreview 透传（unmatched / loading / error / ready）
  const fetchGate = deferred<Response>()
  try {
    await withFetchStub(() => fetchGate.promise, async () => {
      await withMountedRoot(
        e(HostStoreProviders, { value: makeTestStore() }, e(CodeBlockRenderer, { language: 'python', code: 'print(1)', chrome: 'embedded', readOnlyPreview: true })),
        async ({ host, rerender }) => {
          assert.ok(!host.querySelector('.code-block-wrap') && !host.querySelector('.code-block-header') && /print\(1\)/.test(host.textContent ?? ''))

          const loadStore = makeTestStore({ uiContributions: [cbContrib('emb:loader', 'emb-block', ['emb-lang'], { client: { module: 'index.tsx', export: 'EmbeddedBlock' } })] })
          await rerender(e(HostStoreProviders, { value: loadStore }, e(CodeBlockRenderer, { language: 'emb-lang', code: '{"k":1}', chrome: 'embedded', readOnlyPreview: true })))
          assert.ok(!host.querySelector('.code-block-wrap') && !host.querySelector('.code-block-header') && /Loading emb-lang renderer/.test(host.textContent ?? ''))

          await act(async () => { fetchGate.resolve(jsonOk({ error: { message: 'missing bundle' } }, 404)); await Promise.resolve() })
          await waitForCondition(() => host.querySelector('.callout-error') !== null)
          assert.ok(!host.querySelector('.code-block-wrap') && /missing bundle/.test(host.textContent ?? '') && (host.textContent ?? '').includes('{"k":1}'))

          const received: Array<Record<string, unknown>> = []
          seedPluginClientModule('emb:ready', 'index.tsx', { ReadyProbe: (p: Record<string, unknown>) => { received.push(p); return e('div', { className: 'emb-ready-probe' }, `${String(p['chrome'])}:${String(p['readOnlyPreview'])}`) } }, 'emb-h1')
          const readyStore = makeTestStore({
            uiContributions: [cbContrib('emb:ready', 'ready-block', ['ready-lang'], { client: { module: 'index.tsx', export: 'ReadyProbe' } })],
            plugins: [makePlugin({ id: 'emb:ready', name: 'Ready', status: 'active', clientHashes: { 'index.tsx': 'emb-h1' } })],
          })
          await rerender(e(HostStoreProviders, { value: readyStore }, e(CodeBlockRenderer, { language: 'ready-lang', code: 'body', conversationId: 9, chrome: 'embedded', readOnlyPreview: true })))
          assert.equal(host.querySelector('.emb-ready-probe')?.textContent, 'embedded:true')
          // 宿主仅在围栏未闭合时给出流式/中断标志；闭合块两者皆缺省（键存在、值为 undefined）
          assert.deepEqual(received[0], { language: 'ready-lang', code: 'body', conversationId: 9, chrome: 'embedded', readOnlyPreview: true, streaming: undefined, interrupted: undefined })
        },
      )
    })
  } finally { resetPluginClientCache() }
})

test('MarkdownEditorHostBridge 按可见范围挂载预览，隔离流式帧并响应贡献停用', async () => {
  resetPluginClientCache()
  const savedObserver = globalThis.IntersectionObserver
  const intersections = new Map<Element, (visible: boolean) => void>()
  globalThis.IntersectionObserver = class {
    constructor(private readonly callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      intersections.set(target, (isIntersecting) => this.callback([
        { target, isIntersecting } as IntersectionObserverEntry,
      ], this as unknown as IntersectionObserver))
    }
    unobserve(target: Element) { intersections.delete(target) }
    disconnect() {}
  } as unknown as typeof IntersectionObserver
  const previewCalls: Array<Record<string, unknown>> = []
  seedPluginClientModule('builtin:bridge-diagram', 'index.tsx', {
    DiagramProbe: (p: Record<string, unknown>) => { previewCalls.push(p); return e('div', { className: 'bridge-diagram-preview' }, `PREVIEW:${String(p['code'])}`) },
  }, 'bd-h1')
  const store = makeTestStore({
    uiContributions: [cbContrib('builtin:bridge-diagram', 'diagram', ['mermaid'], { client: { module: 'index.tsx', export: 'DiagramProbe' } })],
    plugins: [makePlugin({ id: 'builtin:bridge-diagram', name: 'Bridge Diagram', status: 'active', clientHashes: { 'index.tsx': 'bd-h1' } })],
  })
  let renders = 0
  const EditorHolder = React.memo(function EditorHolder() {
    renders += 1
    return e(MarkdownEditor, { variant: 'document', value: 'Intro\n\n```mermaid\ngraph TD\n  A --> B\n```\n\n```mermaid\ngraph TD\n  C --> D\n```', onChange: () => {} })
  })
  try {
    await withStoreRoot(store, e(EditorHolder), async ({ host }) => {
      await waitForCondition(() => intersections.size === 2)
      assert.equal(previewCalls.length, 0)
      const [first, second] = [...host.querySelectorAll('.helmx-md-code-preview .lazy-mount')].map((target) => intersections.get(target)!)
      await act(async () => { first!(true); second!(false) })
      const firstPreview = host.querySelector('.bridge-diagram-preview')
      assert.equal(firstPreview?.textContent, 'PREVIEW:graph TD\n  A --> B')
      assert.deepEqual(previewCalls.map(({ code }) => code), ['graph TD\n  A --> B'])
      await act(async () => second!(true))
      const previews = host.querySelectorAll('.bridge-diagram-preview')
      assert.ok(previews[0] === firstPreview)
      assert.equal(previews[1]?.textContent, 'PREVIEW:graph TD\n  C --> D')
      assert.deepEqual([previewCalls[0]?.['chrome'], previewCalls[0]?.['readOnlyPreview']], ['embedded', true])
      assert.ok(host.querySelector('.helmx-md-codeblock-header') && !host.querySelector('.code-block-header'))

      const before = renders
      for (let i = 1; i <= 5; i += 1) {
        await act(async () => store.updateLive((prev) => applyTransientLiveFrame(prev, { live: { conversationId: 1, text: `stream-${i}`, tools: [], updatedAt: 100 + i } as ConversationLive })))
      }
      assert.equal(renders, before)

      await act(async () => store.updateLive((prev) => ({ ...prev, uiContributions: [] })))
      await waitForCondition(() => host.querySelector('.bridge-diagram-preview') === null)
      assert.ok(host.querySelector('.helmx-md-code-preview--hidden') && !host.querySelector('.helmx-md-codeblock-pre--collapsed'))
    })
  } finally {
    globalThis.IntersectionObserver = savedObserver
    resetPluginClientCache()
  }
})
