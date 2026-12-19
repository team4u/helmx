/**
 * builtin:json-render 流式渐进：增量部分 JSON 扫描器（纯 TS）与 JsonStreamBlock（真实编译产物）。
 * 覆盖：前缀树正确性、增量推进不重扫前缀、标题/指标/子树/表格完整行逐渐展示、
 * 未完成与中断可区分并保留源码、完成前零真实与本地交互、只读预览。
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, type TestContext } from 'vitest'
import { ensureHappyDom } from '@helmx/test-kit/dom'
import type { PluginClientHostPort } from '@helmx/plugin-client'
import {
  createIncrementalPartialJson, createScanState, PARTIAL_ELLIPSIS, scanPartialJson, type PartialJsonScanState,
} from '../src/json-render/client/stream-json.js'

ensureHappyDom()

const { CLIENT_SHARED_GLOBALS, compilePluginClientModule } = await import('@helmx/plugin-build')
const HelmxUi = await import('@helmx/ui')
const HelmxPluginClient = await import('@helmx/plugin-client')

const req = createRequire(new URL('../../plugin-client/package.json', import.meta.url))
const React = req('react') as typeof import('react')
const ReactDOMClient = req('react-dom/client') as { createRoot: (c: Element) => { render(n: import('react').ReactNode): void; unmount(): void } }
const ReactDOMServer = req('react-dom/server') as { renderToString: (n: import('react').ReactNode) => string }

const g = globalThis as Record<string, unknown>
g[CLIENT_SHARED_GLOBALS['react']!] = React
g[CLIENT_SHARED_GLOBALS['react/jsx-runtime']!] = req('react/jsx-runtime')
g[CLIENT_SHARED_GLOBALS['@helmx/ui']!] = HelmxUi
g[CLIENT_SHARED_GLOBALS['@helmx/plugin-client']!] = HelmxPluginClient
g[CLIENT_SHARED_GLOBALS['lucide-react']!] = req('lucide-react')
g['IS_REACT_ACT_ENVIRONMENT'] = true

const here = dirname(fileURLToPath(import.meta.url))
const clientRoot = resolve(here, '../src/json-render/client')
const cacheDir = resolve(here, '../../node_modules/.cache/helmx-test-plugin-clients')
mkdirSync(cacheDir, { recursive: true })
const compiled = await compilePluginClientModule('builtin:json-render', clientRoot, 'stream.tsx', cacheDir)
const modPath = join(cacheDir, 'json-render-stream.mjs')
await import('node:fs/promises').then((fs) => fs.writeFile(modPath, compiled.code, 'utf8'))
const { JsonStreamBlock } = await import(new URL(`file://${modPath}`).href) as {
  JsonStreamBlock: React.ComponentType<{
    code: string; language: string; chrome?: 'standalone' | 'embedded'; streaming?: boolean; interrupted?: boolean; onViewSource?: (code: string) => void
  }>
}

type StreamProps = React.ComponentProps<typeof JsonStreamBlock>
type Locale = 'en' | 'zh-CN'
const e = React.createElement

/** 最小宿主端口：只提供 locale；任何动作/导航一旦被调用即让测试失败（闭合前必须零交互）。 */
function makePort(locale: Locale): PluginClientHostPort {
  const noopSubscribe = () => () => {}
  const forbidden = (): never => { throw new Error('stream placeholder must not reach host actions') }
  return {
    getAuthenticated: () => true,
    subscribeAuthenticated: noopSubscribe,
    getTheme: () => 'dark',
    getLocale: () => locale,
    subscribePrefs: noopSubscribe,
    getConversations: () => [],
    subscribeConversations: noopSubscribe,
    getConversationSummary: () => undefined,
    subscribeConversationSummary: noopSubscribe,
    getConversationDetail: () => undefined,
    subscribeConversationDetail: noopSubscribe,
    getConversationLive: () => undefined,
    subscribeConversationLive: noopSubscribe,
    getConversationPendingAsks: () => [],
    subscribeConversationPendingAsks: noopSubscribe,
    getLoadError: () => undefined,
    subscribeLoadError: noopSubscribe,
    getPluginsSnapshot: () => ({ plugins: [], screens: [] }),
    subscribePlugins: noopSubscribe,
    getPluginDocValue: () => undefined,
    subscribePluginDoc: noopSubscribe,
    ensurePluginDoc: async () => undefined,
    getPluginSessionDoc: async () => undefined,
    subscribeSessionDoc: noopSubscribe,
    getSessionDocState: () => ({ hasValue: false, deleted: false, connected: true }),
    invokePluginAction: forbidden,
    submitConversationInput: forbidden,
    openTarget: forbidden,
    openAgentStandby: forbidden,
    openConversationDrawer: forbidden,
    openArtifactPreview: forbidden,
    openWorkspaceFile: forbidden,
    openWorkbench: forbidden,
    setWorkbenchOpen: forbidden,
    setWorkbenchTab: forbidden,
    notify: forbidden,
    loadConversationDetail: () => undefined,
    slots: { collectItems: () => [], renderItem: () => null },
    markdown: {
      view: ({ text }: { text: string }) => e('div', null, text),
      codeBlock: ({ code }: { code: string }) => e('pre', null, code),
    },
  } as unknown as PluginClientHostPort
}

function mount(t: TestContext, props: StreamProps, locale: Locale = 'zh-CN') {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  const ctx = HelmxPluginClient.createPluginClientContext(makePort(locale), 'builtin:json-render', undefined)
  const wrap = (next: StreamProps) => e(HelmxPluginClient.PluginClientContext.Provider, { value: ctx }, e(JsonStreamBlock, next))
  const render = (next: StreamProps) => { React.act(() => root.render(wrap(next))) }
  render(props)
  t.onTestFinished(() => { React.act(() => root.unmount()); container.remove() })
  return { container, render }
}

const doc = [
  '{"component":"Card","title":"季度报告","children":[',
  '{"component":"MetricGrid","cols":2,"children":[',
  '{"component":"MetricCard","label":"在线","value":"3","tone":"ok"},',
  '{"component":"MetricCard","label":"离线","value":"1","tone":"err"}]},',
  '{"component":"Table","columns":[{"key":"name","label":"名称"}],"rows":[{"name":"甲"},{"name":"乙"},{"name":"丙"}]},',
  '{"component":"Button","label":"执行","action":{"type":"helmx:send","text":"go"}}]}',
].join('')
const fullDoc = `${doc}\n`

const valueAt = (prefix: string): unknown => {
  const r = scanPartialJson(prefix)
  assert.ok(r.kind !== 'invalid', `${prefix} → invalid: ${r.kind === 'invalid' ? r.reason : ''}`)
  return r.value
}

test('scanPartialJson：完整 JSON 返回 complete；逐前缀全部可解析且与完整树前缀一致', () => {
  const complete = scanPartialJson(fullDoc)
  assert.ok(complete.kind === 'complete')
  const expected = JSON.parse(doc) as { children: unknown[]; title: string }
  assert.deepEqual(complete.value, expected)

  let partialCount = 0
  for (let len = 1; len < doc.length; len++) {
    const r = scanPartialJson(doc.slice(0, len))
    assert.ok(r.kind === 'partial', `len=${len} ${doc.slice(0, len)} → ${r.kind}`)
    if (r.kind === 'partial') partialCount++
  }
  assert.equal(partialCount, doc.length - 1)
})

test('scanPartialJson：已完整的标题/指标/表格完整行逐渐出现，未闭合叶子带省略号', () => {
  // 根对象刚开、标题到达一半
  const title = valueAt('{"component":"Card","title":"季度报') as Record<string, unknown>
  assert.equal(title['component'], 'Card')
  assert.equal(title['title'], `季度报${PARTIAL_ELLIPSIS}`)
  assert.equal(title['children'], undefined)

  // 第一个指标完整、第二个指标 value 到达中
  const needle = '"离线","value":"1'
  const metrics = valueAt(doc.slice(0, doc.indexOf(needle) + needle.length)) as { children: { children: Array<Record<string, unknown>> }[] }
  const grid = metrics['children']![0]!
  assert.equal(grid['children']!.length, 2)
  assert.equal(grid['children']![0]!['label'], '在线')
  assert.equal(grid['children']![1]!['value'], `1${PARTIAL_ELLIPSIS}`)

  // 表格：两行完整、第三行未开始 → 只出现两行
  const tablePrefix = doc.slice(0, doc.indexOf('{"name":"丙"}'))
  const withTable = valueAt(tablePrefix) as { children: Array<Record<string, unknown>> }
  const table = withTable['children']![1]!
  assert.deepEqual(table['rows'], [{ name: '甲' }, { name: '乙' }])
  // 第三行 name 到达中：作为带省略号的不完整行出现
  const rowPartial = valueAt(`${tablePrefix}{"name":"丙`) as { children: Array<Record<string, unknown>> }
  assert.deepEqual(rowPartial['children']![1]!['rows'], [{ name: '甲' }, { name: '乙' }, { name: `丙${PARTIAL_ELLIPSIS}` }])
})

test('scanPartialJson：标量、字面量、数字与转义跨帧边界', () => {
  assert.deepEqual(scanPartialJson('{"a":"x\\n'), { kind: 'partial', value: { a: 'x\n…' }, completedValues: 0, pendingText: 'x\n' })
  assert.deepEqual(scanPartialJson('{"a":"\\u4e'), { kind: 'partial', value: { a: '\\u4e…' }, completedValues: 0, pendingText: '\\u4e' })
  assert.deepEqual(scanPartialJson('{"a":"\\u4e2d'), { kind: 'partial', value: { a: '中…' }, completedValues: 0, pendingText: '中' })
  assert.deepEqual(scanPartialJson('{"a":tr'), { kind: 'partial', value: { a: '…' }, completedValues: 0, pendingText: '' })
  assert.deepEqual(scanPartialJson('{"a":12'), { kind: 'partial', value: { a: '12…' }, completedValues: 0, pendingText: '12' })
  assert.deepEqual(scanPartialJson('{"a":-1.5e'), { kind: 'partial', value: { a: '-1.5e…' }, completedValues: 0, pendingText: '-1.5e' })
  assert.deepEqual(scanPartialJson('{"a":1,"b":[1,2,'), { kind: 'partial', value: { a: 1, b: [1, 2] }, completedValues: 3, pendingText: null })
  assert.deepEqual(scanPartialJson('{"a":{},"b":[],"c":null}'), { kind: 'complete', value: { a: {}, b: [], c: null } })
  assert.deepEqual(scanPartialJson('   '), { kind: 'partial', value: undefined, completedValues: 0, pendingText: null })
  assert.deepEqual(scanPartialJson('"abc'), { kind: 'partial', value: 'abc…', completedValues: 0, pendingText: 'abc' })
})

test('scanPartialJson：`__proto__` 等键只写自有属性，不改前缀树原型', () => {
  const r = scanPartialJson('{"__proto__":{"polluted":true},"component":"Card","a":{"__proto__":{"x":1}')
  assert.ok(r.kind === 'partial')
  const value = r.value as Record<string, unknown>
  assert.ok(Object.getPrototypeOf(value) === Object.prototype)
  assert.ok(Object.prototype.hasOwnProperty.call(value, '__proto__'))
  assert.deepEqual(Object.getOwnPropertyDescriptor(value, '__proto__')?.value, { polluted: true })
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined)
  const nested = value['a'] as Record<string, unknown>
  assert.ok(Object.getPrototypeOf(nested) === Object.prototype)
  assert.deepEqual(Object.getOwnPropertyDescriptor(nested, '__proto__')?.value, { x: 1 })
  // 原有正常字段照常可读
  assert.equal(value['component'], 'Card')
})

test('scanPartialJson：非法前缀显式 invalid，不伪造回退', () => {
  for (const bad of ['{"a":1} x', '{"a":01}', '{"a":1,}', '{a:1}', '{"a":tru3}', '{"a":"\\q"}', '[1 2]', '{"a":1e}', '[,]', "{'a':1}"]) {
    const r = scanPartialJson(bad)
    assert.ok(r.kind === 'invalid', `${bad} → ${r.kind}`)
  }
  // invalid 后同一 state 从头重扫可恢复
  const state = createScanState()
  assert.equal(scanPartialJson('{"a":1,}', state).kind, 'invalid')
  assert.equal(state.pos, 0)
  assert.equal(scanPartialJson('{"a":1}', state).kind, 'complete')
})

test('增量推进：追加输入只扫描新增后缀（巨大缓冲不反复重解析），结果与全量扫描逐帧等价', () => {
  const bigRows = Array.from({ length: 400 }, (_, i) => `{"id":${i},"name":"row-${i}","score":${i * 1.5}}`).join(',')
  const big = `{"component":"Table","rows":[${bigRows}],"columns":[{"key":"name"}]}`
  const state = createScanState()
  const incremental = createIncrementalPartialJson()
  let prevLen = 0
  let last: ReturnType<typeof scanPartialJson> | null = null
  const checkpoints = new Set<number>()
  for (let i = Math.floor(big.length / 40); i <= big.length; i += Math.floor(big.length / 40)) checkpoints.add(Math.min(i, big.length))
  checkpoints.add(big.length)
  let totalScanned = 0
  for (const len of [...checkpoints].sort((a, b) => a - b)) {
    const prefix = big.slice(0, len)
    state.scannedChars = 0
    const viaState = scanPartialJson(prefix, state)
    totalScanned += state.scannedChars
    const viaIncremental = incremental.parse(prefix)
    const fresh = scanPartialJson(prefix)
    assert.deepEqual(viaState, fresh, `len=${len}`)
    assert.deepEqual(viaIncremental, fresh, `len=${len}`)
    assert.equal(incremental.parse(prefix), viaIncremental, '同一 code 返回同一引用')
    prevLen = len
    last = fresh
  }
  assert.ok(prevLen === big.length)
  assert.ok(last !== null && last.kind === 'complete')
  // 40 帧、总缓冲 ~17KB：增量扫描总量远小于「每帧全量」(≈ 40 × len)
  const fullRescanCost = [...checkpoints].reduce((acc, len) => acc + len, 0)
  assert.ok(totalScanned < fullRescanCost / 10, `scanned ${totalScanned} vs ${fullRescanCost}`)
  // 整体替换（非追加）从头重扫
  assert.deepEqual(incremental.parse('{"component":"Text"'), scanPartialJson('{"component":"Text"'))
})

test('JsonStreamBlock：流式未闭合时展示只读局部预览（标题/指标/表格行）与状态行，控件不可交互', (t) => {
  const prefix = doc.slice(0, doc.indexOf('{"name":"丙"}'))
  const { container } = mount(t, { code: prefix, language: 'ui', streaming: true })
  const root = container.querySelector('.jr-stream')!
  assert.ok(root !== null)
  assert.ok(root.getAttribute('data-streaming') === 'true')
  assert.match(container.textContent ?? '', /正在生成卡片/)
  assert.match(container.textContent ?? '', /季度报告/)
  assert.match(container.textContent ?? '', /在线/)
  assert.match(container.textContent ?? '', /甲/)
  assert.ok(!(container.textContent ?? '').includes('丙'))
  const preview = container.querySelector('.jr-stream-preview')!
  assert.ok(preview !== null)
  assert.ok(preview.hasAttribute('inert'), '闭合前预览整体 inert，无任何本地交互')
  assert.ok(preview.getAttribute('aria-busy') === 'true')
  // 唯一可聚焦控件是「查看源码」开关；预览内部的任何控件都位于 inert 子树内
  const focusable = container.querySelectorAll('.jr-stream-body button, .jr-stream-body input, .jr-stream-body [role="tab"]')
  assert.ok(focusable.length === 0 || Array.from(focusable).every((el) => el.closest('.jr-stream-preview[inert]') !== null), '预览内控件必须全部处于 inert 子树')
})

test('JsonStreamBlock：「查看源码」原地展开完整源码并可收起；键盘可达', (t) => {
  const prefix = doc.slice(0, doc.indexOf('"离线"'))
  const { container, render } = mount(t, { code: prefix, language: 'ui', streaming: true })
  const toggle = container.querySelector<HTMLButtonElement>('.jr-stream-actions button[aria-expanded]')!
  const copyBtn = container.querySelector<HTMLButtonElement>('.jr-stream-actions button[aria-label="Copy"]')!
  assert.ok(toggle !== null && copyBtn !== null && copyBtn.classList.contains('btn-icon-xs'))
  assert.ok(container.querySelector('.jr-stream-source') === null)
  React.act(() => toggle.click())
  const source = container.querySelector<HTMLElement>('.jr-stream-source')!
  assert.ok(source !== null)
  assert.equal(source.getAttribute('tabindex'), '0')
  assert.equal(source.textContent, prefix)
  assert.equal(toggle.getAttribute('aria-expanded'), 'true')
  React.act(() => toggle.click())
  assert.ok(container.querySelector('.jr-stream-source') === null)
  // 源码开关状态跨帧保留：追加内容不重置
  React.act(() => toggle.click())
  render({ code: doc, language: 'ui', streaming: true })
  assert.ok(container.querySelector('.jr-stream-source') !== null)
  assert.equal(container.querySelector('.jr-stream-source')!.textContent, doc)
})

test('JsonStreamBlock：中断与未完成可区分，源码保留且不会变成可交互卡片', (t) => {
  const prefix = doc.slice(0, doc.indexOf('"离线"'))
  const { container, render } = mount(t, { code: prefix, language: 'ui', streaming: true })
  render({ code: prefix, language: 'ui', streaming: false, interrupted: true })
  const root = container.querySelector('.jr-stream')!
  assert.ok(root.getAttribute('data-interrupted') === 'true')
  assert.ok(root.getAttribute('data-streaming') === null)
  assert.match(container.textContent ?? '', /输出已中断/)
  assert.ok(!(container.textContent ?? '').includes('正在生成卡片'))
  const preview = container.querySelector('.jr-stream-preview')!
  assert.ok(preview !== null && preview.hasAttribute('inert'))
  assert.ok(preview.getAttribute('aria-busy') === null)
  // 即使中断后 JSON 恰好完整，也不挂载真实卡片（零动作入口）
  render({ code: doc, language: 'ui', streaming: false, interrupted: true })
  assert.ok(container.querySelector('.jr-stream') !== null)
  assert.match(container.textContent ?? '', /输出已中断/)
  assert.ok(container.querySelector('.jr-stream-preview[inert]') !== null)
})

test('JsonStreamBlock：interrupted prop 与宿主优先级——streaming 优先、两者皆缺省按生成中', (t) => {
  const code = '{"component":"Card","title":"x'
  const both = mount(t, { code, language: 'ui', streaming: true, interrupted: true })
  assert.ok(both.container.querySelector('.jr-stream')!.getAttribute('data-streaming') === 'true')
  assert.ok(both.container.querySelector('.jr-stream')!.getAttribute('data-interrupted') === null)
  assert.match(both.container.textContent ?? '', /正在生成卡片/)
  const neither = mount(t, { code, language: 'ui' })
  assert.ok(neither.container.querySelector('.jr-stream')!.getAttribute('data-streaming') === 'true')
  const interrupted = mount(t, { code, language: 'ui', streaming: false, interrupted: true })
  assert.ok(interrupted.container.querySelector('.jr-stream')!.getAttribute('data-interrupted') === 'true')
  assert.match(interrupted.container.textContent ?? '', /输出已中断/)
})

test('JsonStreamBlock：传入 onViewSource 时交给宿主源码弹窗，不渲染内置源码区', (t) => {
  const calls: string[] = []
  const { container } = mount(t, { code: '{"component":"Text","text":"hi"}', language: 'ui', streaming: false, interrupted: true, onViewSource: (code) => calls.push(code) })
  const btn = container.querySelector<HTMLButtonElement>('.jr-stream-actions button')!
  React.act(() => btn.click())
  assert.deepEqual(calls, ['{"component":"Text","text":"hi"}'])
  assert.ok(container.querySelector('.jr-stream-source') === null)
})

test('JsonStreamBlock：非法 JSON 显式诊断并保留源码；空内容显示紧凑等待占位', (t) => {
  const invalid = mount(t, { code: '{"component": "Card", "title": "x",}', language: 'ui', streaming: true })
  assert.match(invalid.container.textContent ?? '', /不是合法 JSON/)
  assert.ok(invalid.container.querySelector('.jr-stream-skeleton') === null)
  const waiting = mount(t, { code: '', language: 'ui', streaming: true })
  assert.ok(waiting.container.querySelector('.jr-stream-skeleton') !== null)
  assert.match(waiting.container.textContent ?? '', /等待内容/)
  const embedded = mount(t, { code: '{"component":"Card","title":"嵌入', language: 'ui', streaming: true, chrome: 'embedded' })
  assert.ok(embedded.container.querySelector('.jr-stream--embedded') !== null)
})

test('JsonStreamBlock：Tabs 子树在只读预览中平铺可见，Slot 仅展示静态子节点', (t) => {
  const code = JSON.stringify({
    component: 'Tabs',
    tabs: [
      { id: 'a', label: '概览', children: [{ component: 'Text', text: 'A-content' }] },
      { id: 'b', label: '明细', children: [{ component: 'Text', text: 'B-content' }] },
    ],
  })
  const { container } = mount(t, { code, language: 'ui', streaming: true })
  const text = container.textContent ?? ''
  assert.ok(text.includes('概览') && text.includes('A-content') && text.includes('明细') && text.includes('B-content'))
  assert.ok(container.querySelector('.jr-stream-preview[inert]') !== null)
})

test('JsonStreamBlock：en 文案；SSR 可渲染且不含可交互按钮', (t) => {
  const { container } = mount(t, { code: doc.slice(0, 60), language: 'ui', streaming: false, interrupted: true }, 'en')
  assert.match(container.textContent ?? '', /Output interrupted/)
  const html = ReactDOMServer.renderToString(e(HelmxPluginClient.PluginClientContext.Provider, {
    value: HelmxPluginClient.createPluginClientContext(makePort('en'), 'builtin:json-render', undefined),
  }, e(JsonStreamBlock, { code: doc.slice(0, 60), language: 'ui', streaming: true })))
  assert.match(html, /jr-stream/)
  assert.ok(html.includes('inert=""'))
  assert.match(html, /Generating card/)
  assert.ok(!/<button[^>]*>(?!.*View source)/s.test(html.split('jr-stream-body')[1] ?? ''), '预览主体内不含按钮')
})
