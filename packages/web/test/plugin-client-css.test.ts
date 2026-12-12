/**
 * 插件 client 模块样式生命周期测试：
 * - 编译产物携带构建期预作用域化 `__helmxClientCss`，loader 负责装载/原位更新/回收与 epoch 隔离；
 * - 生产宿主 `<PluginScope>` + SDK Portal 样式隔离与端到端编译校验。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import React from 'react'
import { compilePluginClientModule, scopePluginCss } from '@helmx/plugin-build'
import { useTempDir } from '@helmx/test-kit/node'
import {
  evictPluginClientCache,
  getCachedClientComponent,
  getPluginClientCacheRevision,
  loadPluginClientModule,
  PluginClientError,
  requireClientExport,
  resetPluginClientCache,
  seedPluginClientModule,
  subscribePluginClientCacheInvalidation,
} from '../src/lib/plugin-client.js'
import { ensureHappyDom, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { makePlugin } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'
import { mountSharedPluginNamespaces } from './helpers/builtin-clients.js'

ensureHappyDom()
const { Dialog, DialogContent, DialogPortal, DialogTitle } = await import('@helmx/ui')
const { PluginUiView } = await import('../src/ui/PluginUiView.js')
const { CodeBlockRenderer } = await import('../src/conversation/CodeBlockRenderer.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')

const e = React.createElement
const originalFetch = globalThis.fetch
const originalCreateObjectURL = URL.createObjectURL
const originalRevokeObjectURL = URL.revokeObjectURL
const CSS_PLUGIN_SELECTOR = 'style[data-helmx-plugin-css-plugin]'

describe('plugin-client-css', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch
    URL.createObjectURL = originalCreateObjectURL
    URL.revokeObjectURL = originalRevokeObjectURL
    resetPluginClientCache()
  })

  let moduleSeq = 0
  let nextDataUrl: string | undefined
  let nextCode = ''
  let nextHash = ''
  let objectUrlCalls = 0

  function installDataUrlModuleServing(): void {
    globalThis.fetch = async () => new Response(nextCode, { headers: { 'x-helmx-client-hash': nextHash } })
    URL.createObjectURL = (() => {
      objectUrlCalls += 1
      const url = nextDataUrl
      if (url === undefined) throw new Error('测试未预置模块 data URL，出现意外的重复 import')
      nextDataUrl = undefined
      return url
    }) as typeof URL.createObjectURL
    URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL
  }

  function serveModule(code: string, hash: string): void {
    nextHash = hash
    nextCode = code
    nextDataUrl = `data:text/javascript;charset=utf-8,${encodeURIComponent(`/*helmx-css-${++moduleSeq}*/\n${code}`)}`
  }

  const cssExport = (css: string) => `export const __helmxClientCss = ${JSON.stringify(css)}\n`
  const PANEL_EXPORT = 'export function Panel() { return "panel" }\n'
  const GATED = 'await new Promise((resolve) => { globalThis.__helmxCssGate = resolve })\n'
  const gateSlot = globalThis as unknown as { __helmxCssGate?: () => void }

  async function waitForGate(): Promise<() => void> {
    await waitForCondition(() => gateSlot.__helmxCssGate !== undefined)
    const resume = gateSlot.__helmxCssGate!
    delete gateSlot.__helmxCssGate
    return resume
  }

  const pluginStyle = (pluginId: string, moduleRef: string): HTMLStyleElement | null =>
    document.querySelector(`style[data-helmx-plugin-css="${pluginId}::${moduleRef}"]`)
  const allPluginStyles = () => document.querySelectorAll<HTMLStyleElement>(CSS_PLUGIN_SELECTOR)
  const assertInvalidated = (promise: Promise<unknown>) =>
    assert.rejects(
      promise,
      (err: unknown) => err instanceof PluginClientError && err.code === 'client_module_invalidated',
    )

  test('样式装载成功：单入口单 style 节点，属性齐全，原样挂载预作用域化样式文本', async () => {
    installDataUrlModuleServing()
    const scopedCss = scopePluginCss('.a { color: red }', 'p')
    serveModule(`${cssExport(scopedCss)}${PANEL_EXPORT}`, 'h1')
    const loaded = await loadPluginClientModule('p', 'index.tsx')
    assert.equal(loaded.contentHash, 'h1')
    assert.equal(loaded.module.__helmxClientCss, scopedCss)
    assert.equal(typeof loaded.module.Panel, 'function')

    const style = pluginStyle('p', 'index.tsx')
    assert.ok(style instanceof HTMLStyleElement)
    assert.equal(style.getAttribute('data-helmx-plugin-css-plugin'), 'p')
    assert.equal(style.getAttribute('data-helmx-plugin-css-hash'), 'h1')
    assert.equal(style.textContent, scopedCss)
    assert.ok(style.isConnected && document.head.contains(style))
    assert.equal(getCachedClientComponent('p', 'index.tsx', 'Panel'), loaded.module.Panel)
  })

  test('同 hash 并发与缓存命中：单次 import 去重、同一节点复用不闪烁不累积', async () => {
    installDataUrlModuleServing()
    serveModule(`${cssExport('.a { color: red }')}${PANEL_EXPORT}`, 'h1')
    objectUrlCalls = 0
    const [first, second] = await Promise.all([
      loadPluginClientModule('p', 'index.tsx'),
      loadPluginClientModule('p', 'index.tsx'),
    ])
    assert.equal(first.module, second.module)
    assert.equal(objectUrlCalls, 1)
    assert.equal(allPluginStyles().length, 1)
    const nodeBefore = pluginStyle('p', 'index.tsx')
    const third = await loadPluginClientModule('p', 'index.tsx')
    assert.equal(objectUrlCalls, 1)
    assert.equal(third.module, first.module)
    assert.ok(pluginStyle('p', 'index.tsx') === nodeBefore)
    assert.equal(allPluginStyles().length, 1)
  })

  test('同入口换 hash 原位更新；无样式导出与空字符串均移除旧样式', async () => {
    installDataUrlModuleServing()
    serveModule(`${cssExport('.v1 { color: red }')}${PANEL_EXPORT}`, 'h1')
    await loadPluginClientModule('p', 'index.tsx')
    const v1 = pluginStyle('p', 'index.tsx')
    assert.ok(v1)

    serveModule(`${cssExport('.v2 { color: blue }')}${PANEL_EXPORT}`, 'h2')
    await loadPluginClientModule('p', 'index.tsx')
    assert.equal(allPluginStyles().length, 1)
    const v2 = pluginStyle('p', 'index.tsx')
    assert.ok(v2 === v1 && v2 !== null)
    assert.equal(v2.textContent, '.v2 { color: blue }')
    assert.equal(v2.getAttribute('data-helmx-plugin-css-hash'), 'h2')

    serveModule(PANEL_EXPORT, 'h3')
    await loadPluginClientModule('p', 'index.tsx')
    assert.equal(pluginStyle('p', 'index.tsx'), null)

    serveModule(`${cssExport('.v4 { color: green }')}${PANEL_EXPORT}`, 'h4')
    await loadPluginClientModule('p', 'index.tsx')
    assert.equal(pluginStyle('p', 'index.tsx')?.textContent, '.v4 { color: green }')

    serveModule(`${cssExport('')}${PANEL_EXPORT}`, 'h5')
    await loadPluginClientModule('p', 'index.tsx')
    assert.equal(pluginStyle('p', 'index.tsx'), null)
    assert.equal(allPluginStyles().length, 0)
  })

  test('停用仅回收目标插件样式；重新启用后同 hash 重新装载', async () => {
    installDataUrlModuleServing()
    serveModule(`${cssExport('.a { color: red }')}${PANEL_EXPORT}`, 'h1')
    await loadPluginClientModule('p', 'index.tsx')
    serveModule(`${cssExport('.b { color: blue }')}${PANEL_EXPORT}`, 'h1')
    await loadPluginClientModule('p2', 'index.tsx')
    assert.equal(allPluginStyles().length, 2)

    evictPluginClientCache('p')
    assert.equal(pluginStyle('p', 'index.tsx'), null)
    assert.ok(pluginStyle('p2', 'index.tsx'))
    assert.equal(getCachedClientComponent('p', 'index.tsx', 'Panel'), undefined)

    serveModule(`${cssExport('.a { color: red }')}${PANEL_EXPORT}`, 'h1')
    await loadPluginClientModule('p', 'index.tsx')
    assert.equal(pluginStyle('p', 'index.tsx')?.textContent, '.a { color: red }')

    resetPluginClientCache()
    assert.equal(allPluginStyles().length, 0)
  })

  test('确定性 gate：import 在途时停用或 reset，放行后显式失效且零样式残留', async () => {
    for (const invalidate of [() => evictPluginClientCache('p'), () => resetPluginClientCache()]) {
      installDataUrlModuleServing()
      serveModule(`${GATED}${cssExport('.late { color: red }')}${PANEL_EXPORT}`, 'h1')
      const pending = loadPluginClientModule('p', 'index.tsx')
      const resume = await waitForGate()
      invalidate()
      resume()
      await assertInvalidated(pending)
      await new Promise((resolve) => setTimeout(resolve, 30))
      assert.equal(allPluginStyles().length, 0)
      assert.equal(getCachedClientComponent('p', 'index.tsx', 'Panel'), undefined)
    }
  })

  test('旧 epoch 在途 import 完成不得改写或重建新 epoch 已装载的样式', async () => {
    installDataUrlModuleServing()
    serveModule(`${GATED}${cssExport('.old { color: red }')}${PANEL_EXPORT}`, 'h1')
    const stale = loadPluginClientModule('p', 'index.tsx')
    const resumeStale = await waitForGate()
    evictPluginClientCache('p')
    serveModule(`${cssExport('.new { color: blue }')}${PANEL_EXPORT}`, 'h2')
    await loadPluginClientModule('p', 'index.tsx')
    const fresh = pluginStyle('p', 'index.tsx')
    assert.equal(fresh?.textContent, '.new { color: blue }')

    resumeStale()
    await assertInvalidated(stale)
    assert.ok(pluginStyle('p', 'index.tsx') === fresh)
    assert.equal(fresh?.textContent, '.new { color: blue }')
    assert.equal(fresh?.getAttribute('data-helmx-plugin-css-hash'), 'h2')
    assert.equal(allPluginStyles().length, 1)

    serveModule(`${GATED}${cssExport('.gone { color: red }')}${PANEL_EXPORT}`, 'h1')
    const stale2 = loadPluginClientModule('p', 'index.tsx')
    const resumeStale2 = await waitForGate()
    evictPluginClientCache('p')
    assert.equal(allPluginStyles().length, 0)
    resumeStale2()
    await assertInvalidated(stale2)
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(allPluginStyles().length, 0)
  })

  test('import 抛错不装样式；同 hash 修复后可重试并装载', async () => {
    installDataUrlModuleServing()
    serveModule(`throw new Error('模块求值失败')\n${cssExport('.never { color: red }')}`, 'same')
    await assert.rejects(
      loadPluginClientModule('p', 'index.tsx'),
      (err: unknown) =>
        err instanceof PluginClientError &&
        err.code === 'client_module_import_failed' &&
        err.message.includes('模块求值失败'),
    )
    assert.equal(allPluginStyles().length, 0)

    serveModule(`${cssExport('.fixed { color: green }')}${PANEL_EXPORT}`, 'same')
    const retried = await loadPluginClientModule('p', 'index.tsx')
    assert.equal(retried.module.__helmxClientCss, '.fixed { color: green }')
    assert.equal(pluginStyle('p', 'index.tsx')?.textContent, '.fixed { color: green }')
  })

  test('保留导出非字符串属非法契约：显式报错、不装样式、缓存可重试', async () => {
    installDataUrlModuleServing()
    serveModule(`export const __helmxClientCss = 42\n${PANEL_EXPORT}`, 'h1')
    await assert.rejects(
      loadPluginClientModule('p', 'index.tsx'),
      (err: unknown) =>
        err instanceof PluginClientError && err.code === 'client_module_css_invalid' && err.message.includes('number'),
    )
    assert.equal(allPluginStyles().length, 0)
    assert.equal(getCachedClientComponent('p', 'index.tsx', 'Panel'), undefined)

    serveModule(`${cssExport('.ok { color: red }')}${PANEL_EXPORT}`, 'h1')
    await loadPluginClientModule('p', 'index.tsx')
    assert.equal(pluginStyle('p', 'index.tsx')?.textContent, '.ok { color: red }')
  })

  test('requireClientExport 的可用导出清单隐藏保留 CSS 字段', () => {
    const mod = { Panel() {}, __helmxClientCss: '.a { color: red }' }
    assert.equal(requireClientExport('p', 'index.tsx', 'Panel', mod), mod.Panel)
    assert.throws(
      () => requireClientExport('p', 'index.tsx', 'Missing', mod),
      (err: unknown) =>
        err instanceof PluginClientError &&
        err.message.includes('Panel') &&
        !err.message.includes('__helmxClientCss'),
    )
  })

  test('seedPluginClientModule 遵循同一样式契约：装载、按新种子更新、非法类型显式报错', () => {
    const panel = () => null
    seedPluginClientModule('p', 'index.tsx', { Panel: panel, __helmxClientCss: '.seed1 { color: red }' })
    assert.equal(pluginStyle('p', 'index.tsx')?.textContent, '.seed1 { color: red }')
    assert.equal(pluginStyle('p', 'index.tsx')?.getAttribute('data-helmx-plugin-css-hash'), 'seeded')
    const node = pluginStyle('p', 'index.tsx')
    seedPluginClientModule('p', 'index.tsx', { Panel: panel, __helmxClientCss: '.reseeded { color: green }' })
    assert.ok(pluginStyle('p', 'index.tsx') === node)
    assert.equal(node?.textContent, '.reseeded { color: green }')

    seedPluginClientModule('p', 'index.tsx', { Panel: panel }, 'seed2')
    assert.equal(pluginStyle('p', 'index.tsx'), null)

    seedPluginClientModule('p', 'index.tsx', { Panel: panel, __helmxClientCss: '.seed3 { color: blue }' }, 'seed3')
    assert.equal(pluginStyle('p', 'index.tsx')?.textContent, '.seed3 { color: blue }')

    assert.throws(
      () => seedPluginClientModule('p', 'other.tsx', { Panel: panel, __helmxClientCss: [] }),
      (err: unknown) =>
        err instanceof PluginClientError && err.code === 'client_module_css_invalid' && err.message.includes('object'),
    )
    assert.equal(getCachedClientComponent('p', 'other.tsx', 'Panel'), undefined)
  })

  test('缓存失效通知：仅 evict/reset 触发，正常 load/seed 不通知；revision 稳定且只随失效变化', async () => {
    installDataUrlModuleServing()
    const notified: string[] = []
    const unsubscribe = subscribePluginClientCacheInvalidation(() => notified.push('tick'))
    const revBefore = getPluginClientCacheRevision('p')
    assert.equal(getPluginClientCacheRevision('p'), revBefore)

    serveModule(`${cssExport('.a { color: red }')}${PANEL_EXPORT}`, 'h1')
    await loadPluginClientModule('p', 'index.tsx')
    seedPluginClientModule('q', 'index.tsx', { Panel: () => null })
    assert.deepEqual(notified, [])
    assert.equal(getPluginClientCacheRevision('p'), revBefore)

    evictPluginClientCache('p')
    assert.equal(notified.length, 1)
    assert.notEqual(getPluginClientCacheRevision('p'), revBefore)
    const qRevBefore = getPluginClientCacheRevision('q')
    assert.equal(getPluginClientCacheRevision('q'), qRevBefore)

    resetPluginClientCache()
    assert.equal(notified.length, 2)
    assert.notEqual(getPluginClientCacheRevision('q'), qRevBefore)

    unsubscribe()
    evictPluginClientCache('p')
    assert.equal(notified.length, 2)
  })

  test('生产宿主样式作用域隔离：PluginUiView 与 CodeBlockRenderer 挂 <PluginScope>，Portal 自动带 data-plugin-id', async () => {
    const AlphaPanel = () =>
      e(
        React.Fragment,
        null,
        e('div', { className: 'shared-card', 'data-testid': 'alpha-card' }, 'Alpha'),
        e(
          Dialog,
          { open: true },
          e(
            DialogPortal,
            null,
            e(
              DialogContent,
              { className: 'shared-modal', 'aria-describedby': undefined },
              e(DialogTitle, null, 'Alpha Modal'),
              e('span', { className: 'shared-card', 'data-testid': 'alpha-portal-card' }, 'Modal'),
            ),
          ),
        ),
      )
    const BetaPanel = () => e('div', { className: 'shared-card', 'data-testid': 'beta-card' }, 'Beta')
    const CodePanel = ({ code }: { code: string }) =>
      e('div', { className: 'shared-card', 'data-testid': 'code-card' }, code)

    seedPluginClientModule(
      'p:alpha',
      'index.tsx',
      {
        AlphaPanel,
        __helmxClientCss: scopePluginCss(
          '.shared-card { color: rgb(255, 0, 0); } .shared-modal { color: rgb(10, 20, 30); }',
          'p:alpha',
        ),
      },
      'h-alpha',
    )
    seedPluginClientModule(
      'p:beta',
      'index.tsx',
      { BetaPanel, __helmxClientCss: scopePluginCss('.shared-card { color: rgb(0, 0, 255); }', 'p:beta') },
      'h-beta',
    )
    seedPluginClientModule(
      'p:code',
      'code.tsx',
      { CodePanel, __helmxClientCss: scopePluginCss('.shared-card { color: rgb(0, 128, 0); }', 'p:code') },
      'h-code',
    )

    const store = makeTestStore({
      plugins: [
        makePlugin({ id: 'p:alpha', name: 'Alpha', status: 'active', clientHashes: { 'index.tsx': 'h-alpha' } }),
        makePlugin({ id: 'p:beta', name: 'Beta', status: 'active', clientHashes: { 'index.tsx': 'h-beta' } }),
        makePlugin({ id: 'p:code', name: 'Code', status: 'active', clientHashes: { 'code.tsx': 'h-code' } }),
      ],
      uiContributions: [
        {
          pluginId: 'p:code',
          surface: 'markdown.codeBlock',
          spec: { id: 'p-code-block', languages: ['xlang'], client: { module: 'code.tsx', export: 'CodePanel' } },
        },
      ],
    })

    await withMountedRoot(
      e(
        HostStoreProviders,
        { value: store },
        e('div', { className: 'shared-card', 'data-testid': 'host-card' }, 'Host'),
        e(PluginUiView, { pluginId: 'p:alpha', spec: { client: { module: 'index.tsx', export: 'AlphaPanel' } } }),
        e(PluginUiView, { pluginId: 'p:beta', spec: { client: { module: 'index.tsx', export: 'BetaPanel' } } }),
        e(CodeBlockRenderer, { language: 'xlang', code: 'hello' }),
      ),
      ({ host }) => {
        const hostCard = host.querySelector<HTMLElement>('[data-testid="host-card"]')!
        const alphaCard = host.querySelector<HTMLElement>('[data-testid="alpha-card"]')!
        const betaCard = host.querySelector<HTMLElement>('[data-testid="beta-card"]')!
        const codeCard = host.querySelector<HTMLElement>('[data-testid="code-card"]')!
        const alphaModal = document.body.querySelector<HTMLElement>('.shared-modal')!
        const alphaPortalCard = document.body.querySelector<HTMLElement>('[data-testid="alpha-portal-card"]')!
        assert.ok(hostCard && alphaCard && betaCard && codeCard && alphaModal && alphaPortalCard)

        assert.equal(alphaCard.parentElement?.getAttribute('data-plugin-id'), 'p:alpha')
        assert.equal((alphaCard.parentElement as HTMLElement).style.display, 'contents')
        assert.equal(betaCard.parentElement?.getAttribute('data-plugin-id'), 'p:beta')
        assert.equal(codeCard.parentElement?.getAttribute('data-plugin-id'), 'p:code')
        assert.ok(hostCard.closest('[data-plugin-id]') === null)
        assert.equal(alphaModal.getAttribute('data-plugin-id'), 'p:alpha')

        for (const styleEl of allPluginStyles()) {
          assert.match(styleEl.textContent ?? '', /^@layer plugin-ui \{[\s\S]*\}$/)
          styleEl.textContent = (styleEl.textContent ?? '').replace(/^@layer plugin-ui \{\n?([\s\S]*)\n?\}$/, '$1')
        }

        assert.equal(getComputedStyle(alphaCard).color, 'rgb(255, 0, 0)')
        assert.equal(getComputedStyle(alphaModal).color, 'rgb(10, 20, 30)')
        assert.equal(getComputedStyle(alphaPortalCard).color, 'rgb(255, 0, 0)')
        assert.equal(getComputedStyle(betaCard).color, 'rgb(0, 0, 255)')
        assert.equal(getComputedStyle(codeCard).color, 'rgb(0, 128, 0)')
        assert.notEqual(getComputedStyle(hostCard).color, 'rgb(255, 0, 0)')
        assert.notEqual(getComputedStyle(hostCard).color, 'rgb(0, 0, 255)')
        assert.notEqual(getComputedStyle(hostCard).color, 'rgb(0, 128, 0)')
      },
    )
  })

  test('端到端构建期作用域化：compilePluginClientModule 产出预作用域化 __helmxClientCss 并隔离宿主与插件 DOM', async (t) => {
    mountSharedPluginNamespaces({ realHooks: true })
    const workDir = useTempDir(t, 'helmx-web-css-e2e-')
    const clientRoot = join(workDir, 'client')
    const cacheDir = join(workDir, 'cache')
    mkdirSync(clientRoot, { recursive: true })
    writeFileSync(join(clientRoot, 'styles.css'), '.e2e-chip { color: rgb(12, 34, 56); }\n')
    writeFileSync(
      join(clientRoot, 'index.tsx'),
      [
        "import './styles.css'",
        'export function ChipPanel() {',
        '  return <div className="e2e-chip" data-testid="e2e-plugin-chip">Plugin</div>',
        '}',
      ].join('\n'),
    )

    const compiled = await compilePluginClientModule('e2e:css', clientRoot, 'index.tsx', cacheDir)
    installDataUrlModuleServing()
    serveModule(compiled.code, compiled.contentHash)
    await loadPluginClientModule('e2e:css', 'index.tsx', compiled.contentHash)

    const styleEl = pluginStyle('e2e:css', 'index.tsx')
    assert.ok(styleEl instanceof HTMLStyleElement)
    assert.match(styleEl.textContent ?? '', /^@layer plugin-ui \{[\s\S]*\}$/)
    assert.ok((styleEl.textContent ?? '').includes(':where([data-plugin-id="e2e:css"]) .e2e-chip'))
    styleEl.textContent = (styleEl.textContent ?? '').replace(/^@layer plugin-ui \{\n?([\s\S]*)\n?\}$/, '$1')

    const store = makeTestStore({
      plugins: [
        makePlugin({
          id: 'e2e:css',
          name: 'E2E CSS',
          status: 'active',
          clientHashes: { 'index.tsx': compiled.contentHash },
        }),
      ],
    })
    await withMountedRoot(
      e(
        HostStoreProviders,
        { value: store },
        e('div', { className: 'e2e-chip', 'data-testid': 'e2e-host-chip' }, 'Host'),
        e(PluginUiView, { pluginId: 'e2e:css', spec: { client: { module: 'index.tsx', export: 'ChipPanel' } } }),
      ),
      ({ host }) => {
        const hostChip = host.querySelector<HTMLElement>('[data-testid="e2e-host-chip"]')!
        const pluginChip = host.querySelector<HTMLElement>('[data-testid="e2e-plugin-chip"]')!
        assert.ok(hostChip && pluginChip)
        assert.equal(getComputedStyle(pluginChip).color, 'rgb(12, 34, 56)')
        assert.notEqual(getComputedStyle(hostChip).color, 'rgb(12, 34, 56)')
      },
    )
  })
})
