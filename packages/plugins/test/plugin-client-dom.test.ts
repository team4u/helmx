/**
 * Happy-DOM / client-bundle execution tests split from `plugin-client.test.ts`.
 */
import assert from 'node:assert/strict'
import { afterAll, beforeAll, test, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureHappyDom } from '@helmx/test-kit/dom'
import { PluginHost } from '@helmx/kernel'
import { hostBackendStub } from '@helmx/kernel/testing'
import type { MarkdownCodeBlockProps } from '@helmx/protocol/browser'
import { createPluginBuildProvider, installNodeChunkBridge, resolveDefaultBuiltinClientCacheDir } from '@helmx/plugin-build'
import { putBoundedCacheEntry } from '@helmx/plugin-client/pure'
import { createMermaidPlugin } from '../src/mermaid.ts'
import { getMermaidConfig } from '../src/mermaid/client/mermaid-theme.js'
import { MemoryDocStore, deferred, waitFor } from './helpers/plugin-test-env.js'

let dataDir: string
let clientRoot: string
let pluginHost: PluginHost

type VNode = { type: unknown; props: Record<string, unknown> }

function collectNodes(node: unknown, predicate: (v: VNode) => boolean, out: VNode[] = []): VNode[] {
  if (Array.isArray(node)) { for (const item of node) collectNodes(item, predicate, out); return out }
  if (node !== null && typeof node === 'object' && 'props' in node && 'type' in node) {
    const v = node as VNode
    if (predicate(v)) out.push(v)
    if (v.props && 'children' in v.props) collectNodes(v.props.children, predicate, out)
  }
  return out
}

function collectText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectText).join(' ')
  if (node !== null && typeof node === 'object' && 'props' in node) return collectText((node as VNode).props?.children)
  return ''
}

function createComponentHarness<P>(initialProps: P) {
  const states: unknown[] = []
  const refs: Array<{ current: unknown }> = []
  const memoSlots: Array<{ deps?: unknown[]; value: unknown }> = []
  const effectSlots: Array<{ deps?: unknown[]; cleanup?: () => void }> = []
  const pendingEffects: Array<{ slot: number; fn: () => void | (() => void); deps?: unknown[] }> = []
  let currentProps = initialProps
  let stateUpdates = 0
  let stateIdx = 0, refIdx = 0, memoIdx = 0, effectIdx = 0

  const g = globalThis as Record<string, unknown>
  const prev = { r: g.__helmx_shared_react, j: g.__helmx_shared_react_jsx_runtime, u: g.__helmx_shared_ui, c: g.__helmx_shared_plugin_client }
  const depsChanged = (a?: unknown[], b?: unknown[]) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]))

  g.__helmx_shared_react = {
    useState: (init: unknown) => {
      const idx = stateIdx++
      if (idx >= states.length) states.push(typeof init === 'function' ? (init as () => unknown)() : init)
      return [states[idx], (next: unknown) => {
        const resolved = typeof next === 'function' ? (next as (p: unknown) => unknown)(states[idx]) : next
        if (!Object.is(states[idx], resolved)) { states[idx] = resolved; stateUpdates += 1 }
      }]
    },
    useRef: (init: unknown) => { const idx = refIdx++; if (idx >= refs.length) refs.push({ current: init }); return refs[idx] },
    useCallback: (fn: unknown, deps?: unknown[]) => {
      const idx = memoIdx++
      if (!memoSlots[idx] || depsChanged(memoSlots[idx]!.deps, deps)) memoSlots[idx] = { deps, value: fn }
      return memoSlots[idx]!.value
    },
    useMemo: (factory: () => unknown, deps?: unknown[]) => {
      const idx = memoIdx++
      if (!memoSlots[idx] || depsChanged(memoSlots[idx]!.deps, deps)) memoSlots[idx] = { deps, value: factory() }
      return memoSlots[idx]!.value
    },
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const idx = effectIdx++
      if (!effectSlots[idx] || depsChanged(effectSlots[idx]!.deps, deps)) pendingEffects.push({ slot: idx, fn, deps })
    },
  }
  const uiNames = [
    'HelmxIcon', 'CopyButton', 'Callout', 'Button', 'IconButton', 'Badge', 'LoadingState', 'SegmentedControl',
    'ModalDialog', 'PaneToolbar', 'ZoomPanStage', 'Dialog', 'DialogPortal', 'DialogOverlay', 'DialogContent', 'DialogTitle', 'DialogClose',
  ] as const
  const ui = Object.fromEntries(uiNames.map((n) => [n, (props: Record<string, unknown>) => ({ type: n, props })])) as Record<(typeof uiNames)[number], (props: Record<string, unknown>) => VNode>
  const makeEl = (type: unknown, props: Record<string, unknown>) => ({ type, props })
  g.__helmx_shared_react_jsx_runtime = { jsx: makeEl, jsxs: makeEl, Fragment: Symbol.for('react.fragment') }
  g.__helmx_shared_ui = { resolveLocalizedText: (lt: Record<string, string>, locale: string) => lt[locale] ?? lt.en ?? '', ...ui }
  g.__helmx_shared_plugin_client = {
    usePluginContext: () => ({ theme: 'dark' }),
    usePluginLocale: () => 'en',
    usePluginTranslator: () => (lt: Record<string, string>) => lt.en ?? '',
    putBoundedCacheEntry,
  }

  const render = (Component: (props: P) => unknown, nextProps: P = currentProps): unknown => {
    currentProps = nextProps
    stateIdx = refIdx = memoIdx = effectIdx = 0
    const tree = Component(currentProps)
    for (const eff of pendingEffects.splice(0, pendingEffects.length)) {
      effectSlots[eff.slot]?.cleanup?.()
      const cleanup = eff.fn()
      effectSlots[eff.slot] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
    }
    return tree
  }
  const unmount = () => { for (const s of effectSlots) s?.cleanup?.(); effectSlots.length = 0 }
  const restore = () => {
    unmount()
    g.__helmx_shared_react = prev.r
    g.__helmx_shared_react_jsx_runtime = prev.j
    g.__helmx_shared_ui = prev.u
    g.__helmx_shared_plugin_client = prev.c
  }
  return { render, unmount, restore, ui, getStateUpdates: () => stateUpdates }
}

const importFromCode = <T,>(code: string, unique = false): Promise<T> =>
  import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}${unique ? `#${Math.random()}` : ''}`) as Promise<T>

function createFakeMermaidFrameController(opts: { errMsg: string; svg: string }) {
  const g = globalThis as Record<string, unknown>
  const prev = g.__helmx_read_client_asset
  g.__helmx_read_client_asset = async () => { throw new Error('Unexpected request for real Mermaid assets') }
  const connected = new Set<MessagePort>()
  const ctrl = {
    calls: 0,
    mode: 'fail' as 'fail' | 'succeed' | 'hang',
    hangDeferred: deferred<string>(),
    callDeferred: deferred<void>(),
    resetCall() { ctrl.callDeferred = deferred<void>() },
    resetHang() { ctrl.mode = 'hang'; ctrl.hangDeferred = deferred<string>(); ctrl.resetCall() },
    restore() {
      append.mockRestore()
      contentWindow.mockRestore()
      for (const port of connected) port.close()
      g.__helmx_read_client_asset = prev
    },
  }
  const contentWindow = vi.spyOn(HTMLIFrameElement.prototype, 'contentWindow', 'get').mockReturnValue({
    postMessage: (_message: unknown, _origin: string, [port]: MessagePort[]) => {
      assert.ok(port)
      connected.add(port)
      port.onmessage = async ({ data }: MessageEvent<{ options: { id: string } }>) => {
        ctrl.calls += 1
        const mode = ctrl.mode
        ctrl.callDeferred.resolve()
        if (mode === 'fail') port.postMessage({ type: 'result', error: opts.errMsg })
        else port.postMessage({ type: 'result', svg: mode === 'hang' ? (await ctrl.hangDeferred.promise).replaceAll('RENDER_ID', data.options.id) : opts.svg })
      }
    },
  } as unknown as Window)
  const originalAppend = document.body.append.bind(document.body)
  const append = vi.spyOn(document.body, 'append').mockImplementation((...nodes) => {
    originalAppend(...nodes)
    for (const node of nodes) {
      if (node instanceof HTMLIFrameElement) queueMicrotask(() => node.dispatchEvent(new Event('load')))
    }
  })
  return ctrl
}

async function assertUnmountStaleGuard<P>(
  code: string,
  exportName: string,
  props: P,
  ctrl: ReturnType<typeof createFakeMermaidFrameController>,
) {
  const stale = createComponentHarness(props)
  try {
    const mod = await importFromCode<Record<string, (p: P) => unknown>>(code, true)
    ctrl.resetHang()
    stale.render(mod[exportName]!)
    await ctrl.callDeferred.promise
    const before = stale.getStateUpdates()
    stale.unmount()
    ctrl.hangDeferred.resolve('<svg data-stale="1"></svg>')
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(stale.getStateUpdates(), before)
  } finally {
    stale.restore()
  }
}

beforeAll(async () => {
  ensureHappyDom()
  dataDir = await mkdtemp(join(tmpdir(), 'helmx-plugin-client-dom-'))
  clientRoot = join(dataDir, 'fixture-plugin-src')
  await mkdir(clientRoot, { recursive: true })
  await writeFile(join(clientRoot, 'client.tsx'), 'export function Panel() { return "ok" }\n')
  pluginHost = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir, host: hostBackendStub(), docs: new MemoryDocStore() })
  await pluginHost.register({
    id: 'test:client-dom-fixture', name: 'client DOM 夹具插件', clientRoot,
    definePlugin(ctx) { ctx.ui.screen({ id: 'panel', label: '夹具面板', client: { module: 'client.tsx', export: 'Panel' } }) },
  })
  await pluginHost.register(createMermaidPlugin())
  await Promise.all([
    pluginHost.getClientModule('builtin:mermaid', 'mermaid-loader.ts'),
    pluginHost.getClientModule('builtin:mermaid', 'MermaidPreviewModal.tsx'),
  ])
})

afterAll(async () => { await rm(dataDir, { recursive: true, force: true }) })

test('default+named / as 别名 import：共享 shim 生成合法 ESM 绑定', async () => {
  await writeFile(
    join(clientRoot, 'alias.tsx'),
    `import ReactDef, { useState as state, useMemo } from 'react'
import * as Lucide from 'lucide-react'
import { Button as UiButton } from '@helmx/ui'
import { usePluginContext } from '@helmx/plugin-client'
export function AliasPanel() {
  const [n] = state(1)
  const doubled = useMemo(() => n * 2, [n])
  if (typeof usePluginContext !== 'function' || typeof UiButton !== 'function') return null
  return ReactDef.createElement('div', null, \`alias:\${doubled}:\${typeof Lucide.Save}\`)
}
export const reactDefaultIsObject = typeof ReactDef.createElement
export const memoKind = typeof useMemo\n`,
  )
  const g = globalThis as Record<string, unknown>
  const prev = { r: g.__helmx_shared_react, l: g.__helmx_shared_lucide_react, u: g.__helmx_shared_ui, c: g.__helmx_shared_plugin_client }
  try {
    const result = await pluginHost.getClientModule('test:client-dom-fixture', 'alias.tsx')
    assert.doesNotMatch(result.code, /const\s*\{\s*useState\s+as\s+state\s*\}/)
    g.__helmx_shared_react = { createElement: (tag: string, _p: unknown, ...children: unknown[]) => ({ tag, children }), useState: (v: number) => [v, () => {}], useMemo: <T,>(fn: () => T) => fn() }
    g.__helmx_shared_lucide_react = { Save: () => null, Activity: () => null }
    g.__helmx_shared_ui = { Button: () => null }
    g.__helmx_shared_plugin_client = { usePluginContext: () => null, usePluginDoc: () => undefined }
    const mod = await importFromCode<Record<string, unknown>>(result.code)
    assert.deepEqual([typeof mod.AliasPanel, mod.reactDefaultIsObject, mod.memoKind], ['function', 'function', 'function'])
    assert.equal(String((mod.AliasPanel as () => { children: unknown[] })().children), 'alias:2:function')
  } finally {
    g.__helmx_shared_react = prev.r
    g.__helmx_shared_lucide_react = prev.l
    g.__helmx_shared_ui = prev.u
    g.__helmx_shared_plugin_client = prev.c
    await rm(join(clientRoot, 'alias.tsx'), { force: true })
  }
})

test('Mermaid 编译产物按需加载布局，默认 ELK 并支持显式 Dagre', async () => {
  const g = globalThis as Record<string, unknown>
  const prev = g.__helmx_import_chunk
  try {
    const [indexResult, loaderResult] = await Promise.all([
      pluginHost.getClientModule('builtin:mermaid', 'index.tsx'),
      pluginHost.getClientModule('builtin:mermaid', 'mermaid-loader.ts'),
    ])
    const builtinCacheDir = resolveDefaultBuiltinClientCacheDir()
    installNodeChunkBridge(builtinCacheDir !== undefined ? [dataDir, builtinCacheDir] : [dataDir])
    const realImport = g.__helmx_import_chunk as (...args: unknown[]) => Promise<unknown>
    const loaded: string[] = []
    g.__helmx_import_chunk = (...args: unknown[]) => { loaded.push(String(args[3] ?? '')); return realImport(...args) }

    const indexMod = await importFromCode<{ MermaidCodeBlock: unknown; mermaid?: unknown }>(indexResult.code)
    const loaderMod = await importFromCode<Pick<typeof import('../src/mermaid/client/mermaid-loader.js'), 'createMermaidLoader'>>(loaderResult.code)
    assert.ok(typeof indexMod.MermaidCodeBlock === 'function' && indexMod.mermaid === undefined && loaded.length === 0)

    const mermaid = await loaderMod.createMermaidLoader().load()
    // Happy DOM cannot serialize Mermaid's strictly sanitized SVG.
    mermaid.initialize({ ...getMermaidConfig('light'), securityLevel: 'loose' })
    const render = async (id: string, code: string) => (await mermaid.render(id, code)).svg
    const flow = 'graph TD;\nA-->B;'
    assert.ok((await render('test-flow-default', flow)).includes('<svg'))
    assert.ok(loaded.some((n) => n.includes('mermaid.esm.min')))
    assert.ok(loaded.some((n) => n.startsWith('elk-')))
    assert.ok(!loaded.some((n) => n.startsWith('dagre-')))
    assert.ok((await render('test-flow-dagre', `---\nconfig:\n  layout: dagre\n---\n${flow}`)).includes('<svg'))
    assert.ok(loaded.some((n) => n.startsWith('dagre-')))
    assert.ok((await render('test-pie-render', 'pie title Pets\n"Dogs" : 386\n"Cats" : 85')).includes('<svg'))
  } finally {
    g.__helmx_import_chunk = prev
  }
})

test('MermaidCodeBlock 等待围栏闭合，生成中与中断均不请求渲染', async () => {
  const result = await pluginHost.getClientModule('builtin:mermaid', 'index.tsx')
  const ctrl = createFakeMermaidFrameController({ errMsg: 'incomplete diagram', svg: '<svg data-ok="complete"></svg>' })
  const opening: MarkdownCodeBlockProps = { language: 'mermaid', code: 'flowchart TD\n  A[Start', streaming: true }
  const harness = createComponentHarness(opening)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const { MermaidCodeBlock } = await importFromCode<{ MermaidCodeBlock: (props: MarkdownCodeBlockProps) => unknown }>(result.code, true)
    const pending = harness.render(MermaidCodeBlock)
    await vi.advanceTimersByTimeAsync(300)
    assert.ok(document.querySelector('iframe[title="Mermaid"]') === null, '生成停顿时仍不应启动渲染器')
    assert.equal(collectNodes(pending, (node) => node.type === harness.ui.LoadingState)[0]?.props.label, 'Generating diagram…')

    const partial = { ...opening, code: `${opening.code}] --> B[` }
    const growing = harness.render(MermaidCodeBlock, partial)
    await vi.advanceTimersByTimeAsync(300)
    assert.equal(collectText(growing), collectText(pending))
    assert.equal(collectNodes(growing, (node) => node.type === 'pre' || node.type === harness.ui.Button || node.type === harness.ui.CopyButton).length, 0)

    const stopped = harness.render(MermaidCodeBlock, { ...partial, streaming: false, interrupted: true })
    await vi.advanceTimersByTimeAsync(300)
    assert.ok(document.querySelector('iframe[title="Mermaid"]') === null)
    assert.match(collectText(stopped), /Diagram generation interrupted/)
    assert.ok(collectText(stopped).includes(partial.code))
    assert.equal(collectNodes(stopped, (node) => node.type === harness.ui.CopyButton)[0]?.props.text, partial.code)
    assert.equal(collectNodes(stopped, (node) => node.type === harness.ui.Button || node.type === harness.ui.LoadingState).length, 0)

    ctrl.mode = 'succeed'
    const complete = { language: opening.language, code: `${partial.code}Done]` }
    const beforeRender = harness.getStateUpdates()
    harness.render(MermaidCodeBlock, complete)
    await vi.advanceTimersByTimeAsync(0)
    assert.ok(document.querySelector('iframe[title="Mermaid"]') !== null, '闭合后应立即开始渲染')
    await ctrl.callDeferred.promise
    assert.equal(ctrl.calls, 1)
    await vi.waitFor(() => assert.ok(harness.getStateUpdates() > beforeRender))
    const rendered = harness.render(MermaidCodeBlock)
    assert.ok(collectNodes(rendered, (node) => node.props.className === 'mermaid-svg-host').length === 1)
  } finally {
    harness.restore()
    vi.useRealTimers()
    ctrl.restore()
  }
})

test('MermaidCodeBlock 交互态（加载/失败重试/unmount 守卫）与 chrome="embedded"', async () => {
  const result = await pluginHost.getClientModule('builtin:mermaid', 'index.tsx')
  const ctrl = createFakeMermaidFrameController({ errMsg: 'chunk offline', svg: '<svg data-ok="inline"></svg>' })
  const harness = createComponentHarness({ language: 'mermaid', code: 'graph TD;\nRETRY-->TEST;' })
  try {
    const mod = await importFromCode<{ MermaidCodeBlock: (p: { language: string; code: string; chrome?: 'standalone' | 'embedded' }) => unknown }>(result.code, true)
    let tree = harness.render(mod.MermaidCodeBlock)
    assert.match(String(collectNodes(tree, (n) => n.type === harness.ui.LoadingState)[0]?.props.label ?? ''), /Rendering Mermaid diagram/)

    await ctrl.callDeferred.promise
    await waitFor(() => harness.getStateUpdates() >= 1)
    assert.equal(ctrl.calls, 1)

    tree = harness.render(mod.MermaidCodeBlock)
    assert.equal(collectNodes(tree, (n) => n.type === harness.ui.Callout && n.props.tone === 'err').length, 1)
    assert.match(collectText(tree), /chunk offline/)
    const retryBtn = collectNodes(tree, (n) => (n.type === 'button' || n.type === harness.ui.Button) && collectText(n).includes('Retry'))[0]!

    ctrl.mode = 'succeed'
    ctrl.resetCall()
    ;(retryBtn.props.onClick as () => void)()
    tree = harness.render(mod.MermaidCodeBlock)
    assert.match(String(collectNodes(tree, (n) => n.type === harness.ui.LoadingState)[0]?.props.label ?? ''), /Rendering Mermaid diagram/)
    const beforeRetry = harness.getStateUpdates()
    await ctrl.callDeferred.promise
    await waitFor(() => harness.getStateUpdates() > beforeRetry)
    assert.equal(ctrl.calls, 2)

    tree = harness.render(mod.MermaidCodeBlock)
    const svgHost = collectNodes(tree, (n) => n.type === 'div' && n.props.className === 'mermaid-svg-host')[0]!
    assert.equal((svgHost.props.dangerouslySetInnerHTML as { __html?: string })?.__html, '<svg data-ok="inline"></svg>')

    await assertUnmountStaleGuard(result.code, 'MermaidCodeBlock', { language: 'mermaid', code: 'graph TD;\nUNMOUNT-->GUARD;' }, ctrl)

    // chrome="embedded"
    ctrl.mode = 'succeed'
    ctrl.resetCall()
    const embedded = createComponentHarness({ language: 'mermaid', code: 'graph TD;\nE1-->E2;', chrome: 'embedded' as const })
    try {
      const embMod = await importFromCode<{ MermaidCodeBlock: (p: { language: string; code: string; chrome: 'embedded' }) => unknown }>(result.code, true)
      embedded.render(embMod.MermaidCodeBlock)
      await ctrl.callDeferred.promise
      await waitFor(() => embedded.getStateUpdates() >= 1)
      const embTree = embedded.render(embMod.MermaidCodeBlock)
      assert.equal(collectNodes(embTree, (n) => n.type === 'div' && String(n.props.className ?? '').includes('code-block-wrap')).length, 0)
      assert.equal(collectNodes(embTree, (n) => n.type === 'div' && String(n.props.className ?? '').includes('code-block-header')).length, 0)
      assert.equal(collectNodes(embTree, (n) => n.type === 'div' && String(n.props.className ?? '').split(/\s+/).includes('mermaid-embedded')).length, 1)
      assert.equal(collectNodes(embTree, (n) => n.type === 'div' && String(n.props.className ?? '').split(/\s+/).includes('mermaid-body')).length, 1)
      const embSvg = collectNodes(embTree, (n) => n.type === 'div' && String(n.props.className ?? '').split(/\s+/).includes('mermaid-svg-host'))[0]!
      assert.equal((embSvg.props.dangerouslySetInnerHTML as { __html?: string })?.__html, '<svg data-ok="inline"></svg>')
      assert.equal(collectNodes(embTree, (n) => n.type === embedded.ui.IconButton && n.props.icon === 'maximize').length, 1)
    } finally {
      embedded.restore()
    }
  } finally {
    harness.restore()
    ctrl.restore()
  }
})

test('MermaidPreviewModal：独立按需加载、失败重试、SVG 归一化、ZoomPanStage/PaneToolbar 缩放与源码切换及 unmount 守卫', async () => {
  const modalResult = await pluginHost.getClientModule('builtin:mermaid', 'MermaidPreviewModal.tsx')
  assert.doesNotMatch(modalResult.code, /mermaidAPI|getRegisteredDiagramsMetadata/)

  const ctrl = createFakeMermaidFrameController({
    errMsg: 'modal chunk failed',
    svg: '<svg id="m1" width="100%" style="max-width: 524px; background: transparent;" viewBox="0 0 524 340"><foreignObject width="120" height="40"><div style="max-width: 200px;">Node</div></foreignObject></svg>',
  })
  const harness = createComponentHarness({ code: 'graph TD;\nM1-->M2;', svg: null as string | null, onClose: () => {} })
  try {
    const mod = await importFromCode<{ MermaidPreviewModal: (p: { code: string; svg?: string | null; onClose: () => void }) => unknown }>(modalResult.code, true)
    let tree = harness.render(mod.MermaidPreviewModal)
    const modal = collectNodes(tree, (n) => n.type === harness.ui.ModalDialog)[0]!
    assert.deepEqual({ size: modal.props.size, flushBody: modal.props.flushBody }, { size: 'fullscreen', flushBody: true })
    assert.match(String(collectNodes(tree, (n) => n.type === harness.ui.LoadingState)[0]?.props.label ?? ''), /Rendering/)

    await ctrl.callDeferred.promise
    await waitFor(() => harness.getStateUpdates() >= 1)
    assert.equal(ctrl.calls, 1)

    tree = harness.render(mod.MermaidPreviewModal)
    assert.equal(collectNodes(tree, (n) => n.type === harness.ui.Callout && n.props.tone === 'err').length, 1)
    assert.match(collectText(tree), /modal chunk failed/)
    const retryBtn = collectNodes(tree, (n) => (n.type === 'button' || n.type === harness.ui.Button) && collectText(n).includes('Retry'))[0]!

    ctrl.mode = 'succeed'
    ctrl.resetCall()
    ;(retryBtn.props.onClick as () => void)()
    tree = harness.render(mod.MermaidPreviewModal)
    assert.match(String(collectNodes(tree, (n) => n.type === harness.ui.LoadingState)[0]?.props.label ?? ''), /Rendering/)
    const beforeRetry = harness.getStateUpdates()
    await ctrl.callDeferred.promise
    await waitFor(() => harness.getStateUpdates() > beforeRetry)
    assert.equal(ctrl.calls, 2)

    tree = harness.render(mod.MermaidPreviewModal)
    const html = (collectNodes(tree, (n) => n.type === 'div' && n.props.className === 'mermaid-svg-layer')[0]!.props.dangerouslySetInnerHTML as { __html?: string })?.__html ?? ''
    assert.doesNotMatch(html.match(/<svg[^>]*>/)?.[0] ?? '', /max-width\s*:/i)
    assert.match(html, /<div style="max-width: 200px;">Node<\/div>/)

    const zoomStage = collectNodes(tree, (n) => n.type === harness.ui.ZoomPanStage)[0]!
    assert.deepEqual(zoomStage.props.intrinsicSize, { width: 524, height: 340 })
    assert.ok(zoomStage.props.allowUpscale === true && zoomStage.props.align !== 'top' && zoomStage.props.planeClassName !== 'mermaid-transform-plane')

    const settledModal = collectNodes(tree, (n) => n.type === harness.ui.ModalDialog)[0]!
    assert.equal(settledModal.props.headerActions, undefined)
    const toolbar = collectNodes(settledModal.props.toolbar, (n) => n.type === harness.ui.PaneToolbar)[0]!
    assert.deepEqual({ surface: toolbar.props.surface, border: toolbar.props.border }, { surface: 'transparent', border: 'none' })
    const zoomIn = collectNodes(toolbar.props.actions, (n) => n.type === harness.ui.IconButton && n.props.icon === 'zoom-in')[0]!
    ;(zoomIn.props.onClick as () => void)()
    ;(zoomIn.props.onClick as () => void)()
    tree = harness.render(mod.MermaidPreviewModal)
    assert.equal(collectNodes(tree, (n) => n.type === harness.ui.ZoomPanStage)[0]?.props.scale, 1.4)

    const seg = collectNodes(toolbar.props.start, (n) => n.type === harness.ui.SegmentedControl)[0]!
    assert.deepEqual({ size: seg.props.size, value: seg.props.value }, { size: 'sm', value: 'diagram' })
    const copyBtn = collectNodes(toolbar.props.actions, (n) => n.type === harness.ui.CopyButton)[0]!
    assert.deepEqual({ resp: copyBtn.props.responsiveLabel, cls: copyBtn.props.className }, { resp: true, cls: 'btn btn-secondary btn-sm' })

    ;(seg.props.onValueChange as (v: 'diagram' | 'source') => void)('source')
    tree = harness.render(mod.MermaidPreviewModal)
    assert.ok(collectNodes(tree, (n) => n.type === 'pre' && String(n.props.className ?? '').includes('mermaid-source-pre')).length === 1)
    const srcToolbar = collectNodes(collectNodes(tree, (n) => n.type === harness.ui.ModalDialog)[0]?.props.toolbar, (n) => n.type === harness.ui.PaneToolbar)[0]!
    assert.equal(collectNodes(srcToolbar.props.start, (n) => n.type === harness.ui.SegmentedControl)[0]?.props.value, 'source')

    await assertUnmountStaleGuard(modalResult.code, 'MermaidPreviewModal', { code: 'graph TD;\nM1-->M3;', svg: null as string | null, onClose: () => {} }, ctrl)
  } finally {
    harness.restore()
    ctrl.restore()
  }
})

test('同图在途请求和缓存共享，保留各自的 SVG ID，最后一个视图卸载时回收沙箱', async () => {
  const ctrl = createFakeMermaidFrameController({ errMsg: 'Unexpected render failure', svg: '<svg></svg>' })
  const release: Array<() => void> = []
  try {
    const { renderMermaidPreview, retainMermaidFrame } = await import('../src/mermaid/client/mermaid-preview-render.js')
    release.push(retainMermaidFrame(), retainMermaidFrame())
    ctrl.resetHang()
    const options = { theme: 'light' as const, code: 'graph LR; W-->X', isStale: () => false, isVisible: () => true }
    const first = renderMermaidPreview({ ...options, id: 'preview-a' })
    await ctrl.callDeferred.promise
    const second = renderMermaidPreview({ ...options, id: 'preview-b' })
    ctrl.hangDeferred.resolve('<svg id="RENDER_ID"><use href="#RENDER_ID-node"/></svg>')
    assert.equal(await first, '<svg id="preview-a"><use href="#preview-a-node"/></svg>')
    assert.equal(await second, '<svg id="preview-b"><use href="#preview-b-node"/></svg>')
    assert.equal(await renderMermaidPreview({ ...options, id: 'preview-c' }), '<svg id="preview-c"><use href="#preview-c-node"/></svg>')
    assert.equal(ctrl.calls, 1)
    release.pop()!()
    assert.ok(document.querySelector('iframe[title="Mermaid"]'))
    release.pop()!()
    assert.equal(document.querySelectorAll('iframe[title="Mermaid"]').length, 0)
  } finally {
    for (const dispose of release) dispose()
    ctrl.restore()
  }
})
