/**
 * 插件 client 模块样式生命周期测试：装载/更新/回收、epoch 隔离、宿主演示作用域与编译期端到端校验。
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
  evictPluginClientCache, getCachedClientComponent, getPluginClientCacheRevision, loadPluginClientModule,
  PluginClientError, requireClientExport, resetPluginClientCache, seedPluginClientModule, subscribePluginClientCacheInvalidation,
} from '../src/lib/plugin-client.js'
import { ensureHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { makePlugin } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'
import { mountSharedPluginNamespaces } from './helpers/builtin-clients.js'

ensureHappyDom()
const { Dialog, DialogContent, DialogPortal, DialogTitle } = await import('@helmx/ui')
const { PluginUiView } = await import('../src/ui/PluginUiView.js')
const { CodeBlockRenderer } = await import('../src/conversation/CodeBlockRenderer.js')
const { withStoreRoot } = await import('./helpers/host-store.js')

const e = React.createElement
const orig = { fetch: globalThis.fetch, create: URL.createObjectURL, revoke: URL.revokeObjectURL }

describe('plugin-client-css', () => {
  afterEach(() => {
    globalThis.fetch = orig.fetch; URL.createObjectURL = orig.create; URL.revokeObjectURL = orig.revoke
    resetPluginClientCache()
  })

  let moduleSeq = 0; let nextDataUrl: string | undefined; let nextCode = ''; let nextHash = ''; let objectUrlCalls = 0
  function installServing(): void {
    globalThis.fetch = async () => new Response(nextCode, { headers: { 'x-helmx-client-hash': nextHash } })
    URL.createObjectURL = (() => {
      objectUrlCalls += 1
      if (nextDataUrl === undefined) throw new Error('意外的重复 import')
      const url = nextDataUrl; nextDataUrl = undefined; return url
    }) as typeof URL.createObjectURL
    URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL
  }
  function serve(code: string, hash: string): void {
    nextHash = hash; nextCode = code
    nextDataUrl = `data:text/javascript;charset=utf-8,${encodeURIComponent(`/*helmx-css-${++moduleSeq}*/\n${code}`)}`
  }
  const cssExport = (css: string) => `export const __helmxClientCss = ${JSON.stringify(css)}\n`
  const PANEL = 'export function Panel() { return "panel" }\n'
  const GATED = 'await new Promise((resolve) => { globalThis.__helmxCssGate = resolve })\n'
  const gateSlot = globalThis as unknown as { __helmxCssGate?: () => void }
  const waitGate = async (): Promise<() => void> => { await waitForCondition(() => gateSlot.__helmxCssGate !== undefined); const r = gateSlot.__helmxCssGate!; delete gateSlot.__helmxCssGate; return r }
  const pluginStyle = (p: string, m: string) => document.querySelector<HTMLStyleElement>(`style[data-helmx-plugin-css="${p}::${m}"]`)
  const allStyles = () => document.querySelectorAll<HTMLStyleElement>('style[data-helmx-plugin-css-plugin]')
  const assertInvalidated = (pr: Promise<unknown>) => assert.rejects(pr, (err: unknown) => err instanceof PluginClientError && err.code === 'client_module_invalidated')

  test('样式装载、并发去重、原位更新/移除、停用回收与缓存失效通知', async () => {
    installServing()
    const scopedCss = scopePluginCss('.a { color: red }', 'p')
    serve(`${cssExport(scopedCss)}${PANEL}`, 'h1'); objectUrlCalls = 0
    const [first, second] = await Promise.all([loadPluginClientModule('p', 'index.tsx'), loadPluginClientModule('p', 'index.tsx')])
    assert.ok(first.module === second.module && objectUrlCalls === 1 && first.contentHash === 'h1' && first.module.__helmxClientCss === scopedCss)
    assert.equal(getCachedClientComponent('p', 'index.tsx', 'Panel'), first.module.Panel)

    const style = pluginStyle('p', 'index.tsx')!
    assert.ok(style instanceof HTMLStyleElement && style.isConnected && document.head.contains(style))
    assert.deepEqual([style.getAttribute('data-helmx-plugin-css-plugin'), style.getAttribute('data-helmx-plugin-css-hash'), style.textContent], ['p', 'h1', scopedCss])
    assert.equal((await loadPluginClientModule('p', 'index.tsx')).module, first.module)
    assert.ok(objectUrlCalls === 1 && pluginStyle('p', 'index.tsx') === style)

    serve(`${cssExport('.v2 { color: blue }')}${PANEL}`, 'h2'); await loadPluginClientModule('p', 'index.tsx')
    assert.ok(pluginStyle('p', 'index.tsx') === style && allStyles().length === 1 && style.textContent === '.v2 { color: blue }' && style.getAttribute('data-helmx-plugin-css-hash') === 'h2')
    serve(PANEL, 'h3'); await loadPluginClientModule('p', 'index.tsx'); assert.equal(pluginStyle('p', 'index.tsx'), null)
    serve(`${cssExport('.v4 { color: green }')}${PANEL}`, 'h4'); await loadPluginClientModule('p', 'index.tsx'); assert.equal(pluginStyle('p', 'index.tsx')?.textContent, '.v4 { color: green }')
    serve(`${cssExport('')}${PANEL}`, 'h5'); await loadPluginClientModule('p', 'index.tsx'); assert.equal(allStyles().length, 0)

    const notified: string[] = []; const unsub = subscribePluginClientCacheInvalidation(() => notified.push('tick'))
    const revP0 = getPluginClientCacheRevision('p')
    serve(`${cssExport('.a { color: red }')}${PANEL}`, 'h1'); await loadPluginClientModule('p', 'index.tsx')
    serve(`${cssExport('.b { color: blue }')}${PANEL}`, 'h1'); await loadPluginClientModule('p2', 'index.tsx')
    assert.deepEqual([allStyles().length, notified.length, getPluginClientCacheRevision('p')], [2, 0, revP0])

    evictPluginClientCache('p')
    assert.ok(pluginStyle('p', 'index.tsx') === null && pluginStyle('p2', 'index.tsx') !== null && getCachedClientComponent('p', 'index.tsx', 'Panel') === undefined && notified.length === 1 && getPluginClientCacheRevision('p') !== revP0)
    const revP2 = getPluginClientCacheRevision('p2')
    serve(`${cssExport('.a { color: red }')}${PANEL}`, 'h1'); await loadPluginClientModule('p', 'index.tsx')
    assert.equal(pluginStyle('p', 'index.tsx')?.textContent, '.a { color: red }')

    resetPluginClientCache()
    assert.equal(allStyles().length, 0)
    assert.equal(notified.length, 2)
    assert.notEqual(getPluginClientCacheRevision('p2'), revP2)
    unsub(); evictPluginClientCache('p'); assert.equal(notified.length, 2)
  })

  test('确定性 gate/epoch 隔离、导入报错重试、非法 CSS 契约、requireClientExport 与 seed', async () => {
    for (const invalidate of [() => evictPluginClientCache('p'), () => resetPluginClientCache()]) {
      installServing(); serve(`${GATED}${cssExport('.late { color: red }')}${PANEL}`, 'h1')
      const pending = loadPluginClientModule('p', 'index.tsx')
      const resume = await waitGate(); invalidate(); resume()
      await assertInvalidated(pending)
      await new Promise((r) => setTimeout(r, 30))
      assert.ok(allStyles().length === 0 && getCachedClientComponent('p', 'index.tsx', 'Panel') === undefined)
    }

    installServing(); serve(`${GATED}${cssExport('.old { color: red }')}${PANEL}`, 'h1')
    const stale = loadPluginClientModule('p', 'index.tsx'); const resumeStale = await waitGate()
    evictPluginClientCache('p'); serve(`${cssExport('.new { color: blue }')}${PANEL}`, 'h2'); await loadPluginClientModule('p', 'index.tsx')
    const fresh = pluginStyle('p', 'index.tsx')!
    resumeStale(); await assertInvalidated(stale)
    assert.ok(pluginStyle('p', 'index.tsx') === fresh && fresh.textContent === '.new { color: blue }' && fresh.getAttribute('data-helmx-plugin-css-hash') === 'h2' && allStyles().length === 1)

    serve(`${GATED}${cssExport('.gone { color: red }')}${PANEL}`, 'h1')
    const stale2 = loadPluginClientModule('p', 'index.tsx'); const resumeStale2 = await waitGate()
    evictPluginClientCache('p'); assert.equal(allStyles().length, 0)
    resumeStale2(); await assertInvalidated(stale2); await new Promise((r) => setTimeout(r, 30)); assert.equal(allStyles().length, 0)

    // 导入抛错可重试 + 非法 CSS 契约
    serve(`throw new Error('模块求值失败')\n${cssExport('.never { color: red }')}`, 'same')
    await assert.rejects(loadPluginClientModule('p', 'index.tsx'), (err: unknown) => err instanceof PluginClientError && err.code === 'client_module_import_failed' && err.message.includes('模块求值失败'))
    assert.equal(allStyles().length, 0)
    serve(`${cssExport('.fixed { color: green }')}${PANEL}`, 'same')
    assert.equal((await loadPluginClientModule('p', 'index.tsx')).module.__helmxClientCss, '.fixed { color: green }')

    resetPluginClientCache(); serve(`export const __helmxClientCss = 42\n${PANEL}`, 'h1')
    await assert.rejects(loadPluginClientModule('p', 'index.tsx'), (err: unknown) => err instanceof PluginClientError && err.code === 'client_module_css_invalid' && err.message.includes('number'))
    assert.ok(allStyles().length === 0 && getCachedClientComponent('p', 'index.tsx', 'Panel') === undefined)
    serve(`${cssExport('.ok { color: red }')}${PANEL}`, 'h1'); await loadPluginClientModule('p', 'index.tsx')
    assert.equal(pluginStyle('p', 'index.tsx')?.textContent, '.ok { color: red }')

    const mod = { Panel() {}, __helmxClientCss: '.a { color: red }' }
    assert.equal(requireClientExport('p', 'index.tsx', 'Panel', mod), mod.Panel)
    assert.throws(() => requireClientExport('p', 'index.tsx', 'Missing', mod), (err: unknown) => err instanceof PluginClientError && err.message.includes('Panel') && !err.message.includes('__helmxClientCss'))

    resetPluginClientCache(); const panel = () => null
    seedPluginClientModule('p', 'index.tsx', { Panel: panel, __helmxClientCss: '.seed1 { color: red }' })
    const node = pluginStyle('p', 'index.tsx')!
    assert.deepEqual([node.textContent, node.getAttribute('data-helmx-plugin-css-hash')], ['.seed1 { color: red }', 'seeded'])
    seedPluginClientModule('p', 'index.tsx', { Panel: panel, __helmxClientCss: '.reseeded { color: green }' })
    assert.ok(pluginStyle('p', 'index.tsx') === node && node.textContent === '.reseeded { color: green }')
    seedPluginClientModule('p', 'index.tsx', { Panel: panel }, 'seed2'); assert.equal(pluginStyle('p', 'index.tsx'), null)
    seedPluginClientModule('p', 'index.tsx', { Panel: panel, __helmxClientCss: '.seed3 { color: blue }' }, 'seed3'); assert.equal(pluginStyle('p', 'index.tsx')?.textContent, '.seed3 { color: blue }')
    assert.throws(() => seedPluginClientModule('p', 'other.tsx', { Panel: panel, __helmxClientCss: [] }), (err: unknown) => err instanceof PluginClientError && err.code === 'client_module_css_invalid' && err.message.includes('object'))
    assert.equal(getCachedClientComponent('p', 'other.tsx', 'Panel'), undefined)
  })

  test('生产宿主样式隔离（PluginUiView + CodeBlockRenderer + Portal）与 compilePluginClientModule 端到端作用域化', async (t) => {
    const AlphaPanel = () => e(React.Fragment, null, e('div', { className: 'shared-card', 'data-testid': 'alpha-card' }, 'Alpha'), e(Dialog, { open: true }, e(DialogPortal, null, e(DialogContent, { className: 'shared-modal', 'aria-describedby': undefined }, e(DialogTitle, null, 'Alpha Modal'), e('span', { className: 'shared-card', 'data-testid': 'alpha-portal-card' }, 'Modal')))))
    const BetaPanel = () => e('div', { className: 'shared-card', 'data-testid': 'beta-card' }, 'Beta')
    const CodePanel = ({ code }: { code: string }) => e('div', { className: 'shared-card', 'data-testid': 'code-card' }, code)

    seedPluginClientModule('p:alpha', 'index.tsx', { AlphaPanel, __helmxClientCss: scopePluginCss('.shared-card { color: rgb(255, 0, 0); } .shared-modal { color: rgb(10, 20, 30); }', 'p:alpha') }, 'h-alpha')
    seedPluginClientModule('p:beta', 'index.tsx', { BetaPanel, __helmxClientCss: scopePluginCss('.shared-card { color: rgb(0, 0, 255); }', 'p:beta') }, 'h-beta')
    seedPluginClientModule('p:code', 'code.tsx', { CodePanel, __helmxClientCss: scopePluginCss('.shared-card { color: rgb(0, 128, 0); }', 'p:code') }, 'h-code')

    const store = makeTestStore({
      plugins: [makePlugin({ id: 'p:alpha', status: 'active', clientHashes: { 'index.tsx': 'h-alpha' } }), makePlugin({ id: 'p:beta', status: 'active', clientHashes: { 'index.tsx': 'h-beta' } }), makePlugin({ id: 'p:code', status: 'active', clientHashes: { 'code.tsx': 'h-code' } })],
      uiContributions: [{ pluginId: 'p:code', surface: 'markdown.codeBlock', spec: { id: 'p-code-block', languages: ['xlang'], client: { module: 'code.tsx', export: 'CodePanel' } } }],
    })
    await withStoreRoot(store, e(React.Fragment, null, e('div', { className: 'shared-card', 'data-testid': 'host-card' }, 'Host'), e(PluginUiView, { pluginId: 'p:alpha', spec: { client: { module: 'index.tsx', export: 'AlphaPanel' } } }), e(PluginUiView, { pluginId: 'p:beta', spec: { client: { module: 'index.tsx', export: 'BetaPanel' } } }), e(CodeBlockRenderer, { language: 'xlang', code: 'hello' })), ({ host }) => {
      const byTid = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`)!
      const hostCard = byTid('host-card'); const alphaCard = byTid('alpha-card'); const betaCard = byTid('beta-card'); const codeCard = byTid('code-card')
      const alphaModal = document.body.querySelector<HTMLElement>('.shared-modal')!
      const alphaPortal = document.body.querySelector<HTMLElement>('[data-testid="alpha-portal-card"]')!
      assert.deepEqual([alphaCard.parentElement?.getAttribute('data-plugin-id'), (alphaCard.parentElement as HTMLElement).style.display, betaCard.parentElement?.getAttribute('data-plugin-id'), codeCard.parentElement?.getAttribute('data-plugin-id'), hostCard.closest('[data-plugin-id]'), alphaModal.getAttribute('data-plugin-id')], ['p:alpha', 'contents', 'p:beta', 'p:code', null, 'p:alpha'])
      for (const s of allStyles()) { assert.match(s.textContent ?? '', /^@layer plugin-ui \{[\s\S]*\}$/); s.textContent = (s.textContent ?? '').replace(/^@layer plugin-ui \{\n?([\s\S]*)\n?\}$/, '$1') }
      assert.deepEqual([alphaCard, alphaModal, alphaPortal, betaCard, codeCard].map((el) => getComputedStyle(el).color), ['rgb(255, 0, 0)', 'rgb(10, 20, 30)', 'rgb(255, 0, 0)', 'rgb(0, 0, 255)', 'rgb(0, 128, 0)'])
      for (const c of ['rgb(255, 0, 0)', 'rgb(0, 0, 255)', 'rgb(0, 128, 0)']) assert.notEqual(getComputedStyle(hostCard).color, c)
    })

    mountSharedPluginNamespaces({ realHooks: true })
    const workDir = useTempDir(t, 'helmx-web-css-e2e-'); const clientRoot = join(workDir, 'client'); mkdirSync(clientRoot, { recursive: true })
    writeFileSync(join(clientRoot, 'styles.css'), '.e2e-chip { color: rgb(12, 34, 56); }\n')
    writeFileSync(join(clientRoot, 'index.tsx'), "import './styles.css'\nexport function ChipPanel() { return <div className=\"e2e-chip\" data-testid=\"e2e-plugin-chip\">Plugin</div> }\n")

    const compiled = await compilePluginClientModule('e2e:css', clientRoot, 'index.tsx', join(workDir, 'cache'))
    installServing(); serve(compiled.code, compiled.contentHash); await loadPluginClientModule('e2e:css', 'index.tsx', compiled.contentHash)
    const styleEl = pluginStyle('e2e:css', 'index.tsx')!
    assert.ok(/^@layer plugin-ui \{[\s\S]*\}$/.test(styleEl.textContent ?? '') && (styleEl.textContent ?? '').includes(':where([data-plugin-id="e2e:css"]) .e2e-chip'))
    styleEl.textContent = (styleEl.textContent ?? '').replace(/^@layer plugin-ui \{\n?([\s\S]*)\n?\}$/, '$1')

    await withStoreRoot(makeTestStore({ plugins: [makePlugin({ id: 'e2e:css', status: 'active', clientHashes: { 'index.tsx': compiled.contentHash } })] }), e(React.Fragment, null, e('div', { className: 'e2e-chip', 'data-testid': 'e2e-host-chip' }, 'Host'), e(PluginUiView, { pluginId: 'e2e:css', spec: { client: { module: 'index.tsx', export: 'ChipPanel' } } })), ({ host }) => {
      assert.equal(getComputedStyle(host.querySelector<HTMLElement>('[data-testid="e2e-plugin-chip"]')!).color, 'rgb(12, 34, 56)')
      assert.notEqual(getComputedStyle(host.querySelector<HTMLElement>('[data-testid="e2e-host-chip"]')!).color, 'rgb(12, 34, 56)')
    })
  })
})
