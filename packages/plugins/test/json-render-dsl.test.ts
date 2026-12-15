/**
 * builtin:json-render 插件 DSL 纯函数与原语渲染测试（evaluator / spec-normalize / spec-action / spec-primitives）。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { ensureHappyDom } from '@helmx/test-kit/dom'
import { evaluateSpecValue, type EvalScope } from '../src/json-render/client/evaluator.js'
import { evaluateComputedValue } from '../src/json-render/client/data-expr.js'
import {
  MAX_SPEC_DEPTH,
  MAX_SPEC_NODES,
  formatSpecText,
  isFlatSpec,
  normalizeSpec,
  resolveKeyValueItems,
} from '../src/json-render/client/spec-normalize.js'
import { parseSendTarget, resolveSpecAction } from '../src/json-render/client/spec-action.js'
import { jsonRenderTabFallbackTitle } from '../src/json-render/client/copy.js'
import { useTempDir } from './helpers/plugin-test-env.js'

const kvScope: EvalScope = {
  $docs: {
    index: { routerConversationId: 2, watchdogConversationId: 3 },
    crons: { jobs: [{ id: 'j1' }, { id: 'j2' }] },
    webhooks: { webhooks: [{ id: 'w1' }] },
  },
}

test('spec-normalize: 树状/扁平归一化、非法降级、循环引用、深度/节点上限与原型链拦截', () => {
  // 形态 A（树状简写）
  const treeRes = normalizeSpec({
    component: 'Stack',
    children: [
      { component: 'Text', variant: 'title', text: 'SuperAgent 中枢' },
      { component: 'KeyValueList', items: [{ key: '/$docs/index/routerConversationId', label: '中枢会话' }] },
      { component: 'Text', variant: 'muted', text: '说明文字' },
    ],
  })
  assert.equal(treeRes.degraded, false)
  assert.equal(treeRes.root!.component, 'Stack')
  assert.equal(treeRes.root!.children.length, 3)
  assert.deepEqual(treeRes.root!.children[0]!.props, { variant: 'title', text: 'SuperAgent 中枢' })
  assert.equal('children' in treeRes.root!.props, false)
  assert.equal('component' in treeRes.root!.props, false)

  // 形态 B（扁平）
  const flat = {
    root: 'r',
    elements: { r: { type: 'Card', props: { title: '卡片' }, children: ['t1'] }, t1: { type: 'Text', props: { text: '内容' } } },
  }
  assert.equal(isFlatSpec(flat), true)
  const flatRes = normalizeSpec(flat)
  assert.equal(flatRes.degraded, false)
  assert.equal(flatRes.root!.component, 'Card')
  assert.deepEqual(flatRes.root!.props, { title: '卡片' })
  assert.equal(flatRes.root!.children[0]!.props['text'], '内容')

  // 非法输入与缺失根显式降级
  for (const bad of [null, 'text', {}, { foo: 1 }]) assert.equal(normalizeSpec(bad).degraded, true)
  const missingRoot = normalizeSpec({ root: 'missing', elements: {} })
  assert.ok(missingRoot.degraded && missingRoot.reason!.includes('missing'))
  for (const key of ['__proto__', 'constructor', 'toString']) {
    assert.equal(normalizeSpec({ root: key, elements: {} }).degraded, true, `扁平 root=${key} 不得命中原型链`)
  }

  // 循环引用局部降级（双语）
  const cyclic = { root: 'a', elements: { a: { type: 'Stack', children: ['b'] }, b: { type: 'Card', children: ['a'] } } }
  assert.ok(String(normalizeSpec(cyclic).root!.children[0]!.children[0]!.props['reason']).includes('circular'))
  assert.ok(String(normalizeSpec(cyclic, 'zh-CN').root!.children[0]!.children[0]!.props['reason']).includes('循环引用'))

  // MAX_SPEC_DEPTH=32 & MAX_SPEC_NODES=1000
  assert.equal(MAX_SPEC_DEPTH, 32)
  assert.equal(MAX_SPEC_NODES, 1000)
  let okTree: Record<string, unknown> = { component: 'Text', text: 'leaf' }
  for (let d = 0; d < MAX_SPEC_DEPTH - 1; d += 1) okTree = { component: 'Stack', children: [okTree] }
  assert.equal(normalizeSpec(okTree).degraded, false)
  const deepRes = normalizeSpec({ component: 'Stack', children: [{ component: 'Stack', children: [{ component: 'Stack', children: [okTree] }] }] })
  assert.ok(deepRes.degraded && /depth/i.test(deepRes.reason ?? ''))
  const wideRes = normalizeSpec({ component: 'Stack', children: Array.from({ length: MAX_SPEC_NODES }, (_, i) => ({ component: 'Text', text: `n-${i}` })) })
  assert.ok(wideRes.degraded && /node/i.test(wideRes.reason ?? ''))
})

test('KeyValueList / formatSpecText / copy: 指针、.length、计算对象、预求值直通与混用写法', () => {
  const evalKv = (expr: unknown) => evaluateComputedValue(expr, kvScope)
  assert.deepEqual(
    resolveKeyValueItems([
      { key: '/$docs/index/routerConversationId', label: '中枢会话' },
      { key: '/$docs/index/watchdogConversationId', label: '看门狗会话' },
      { key: '/$docs/crons/jobs/length', label: 'Cron 任务数' },
      { key: '/$docs/webhooks/webhooks/length', label: 'Webhook 端点数' },
    ], evalKv),
    [
      { label: '中枢会话', value: '2' },
      { label: '看门狗会话', value: '3' },
      { label: 'Cron 任务数', value: '2' },
      { label: 'Webhook 端点数', value: '1' },
    ],
  )

  const evaluated = evaluateSpecValue<Array<Record<string, unknown>>>([{ label: '名称', value: '{$docs.index.routerConversationId}' }], kvScope)
  assert.deepEqual(resolveKeyValueItems(evaluated, () => undefined), [{ label: '名称', value: '2' }])

  const preEvaluated = evaluateSpecValue<Array<Record<string, unknown>>>([{ key: '/$docs/index/routerConversationId', label: '中枢会话' }], kvScope)
  assert.equal(typeof preEvaluated[0]!['key'], 'number')
  assert.deepEqual(resolveKeyValueItems(preEvaluated, evalKv), [{ label: '中枢会话', value: '2' }])

  assert.deepEqual(
    resolveKeyValueItems([
      { key: 'plainKey' },
      { label: '名称', value: '直接值' },
      { key: '{$docs.index.routerConversationId}', label: '花括号写法' },
      { key: '/$docs/missing/path', label: '缺失路径' },
      { label: '计算和', value: { op: 'add', args: [{ $ref: '$docs.index.routerConversationId' }, { $ref: '$docs.index.watchdogConversationId' }] } },
      { label: '字符串插值', value: '会话 #{$docs.index.routerConversationId}' },
    ], evalKv),
    [
      { label: 'plainKey', value: 'plainKey' },
      { label: '名称', value: '直接值' },
      { label: '花括号写法', value: '2' },
      { label: '缺失路径', value: '—' },
      { label: '计算和', value: '5' },
      { label: '字符串插值', value: '会话 #2' },
    ],
  )

  for (const [v, expected] of [
    [undefined, '—'], [null, 'null'], [true, 'true'], [12, '12'], ['文本', '文本'], [[1, 2], '[1,2]'], [{ a: 1 }, '{"a":1}'],
  ] as const) {
    assert.equal(formatSpecText(v), expected)
  }
  assert.equal(jsonRenderTabFallbackTitle(1, 'en'), 'Tab 1')
  assert.equal(jsonRenderTabFallbackTitle(2, 'zh-CN'), '标签页 2')
})

test('evaluator 与 spec-action: $row/$value/$data 求值、类型保留、JSON 字面量不误吃与原型链阻断', () => {
  const scope: EvalScope = { $docs: { index: { workers: [{ conversationId: 12, profileId: 'coder' }, { conversationId: 15, profileId: 'researcher' }] } } }
  const rows = evaluateSpecValue<Array<Record<string, unknown>>>('{$docs.index.workers}', scope)
  assert.ok(Array.isArray(rows))

  // 行级 $row 注入后保持数字类型与字符串插值
  const rowScope0: EvalScope = { ...scope, $row: rows[0]! }
  const archive0 = resolveSpecAction({ type: 'helmx:action', actionId: 'archive_worker', input: { workerConversationId: '{$row.conversationId}' } }, rowScope0)
  assert.deepEqual(archive0, { kind: 'action', actionId: 'archive_worker', input: { workerConversationId: 12 } })
  assert.equal(resolveSpecAction({ type: 'helmx:open', target: 'conversation:{$row.conversationId}' }, rowScope0).kind, 'open')

  const rowScope1: EvalScope = { ...scope, $row: rows[1]! }
  assert.deepEqual(resolveSpecAction({ type: 'helmx:open', target: 'conversation:{$row.conversationId}' }, rowScope1), { kind: 'open', target: 'conversation:15', split: false })
  assert.deepEqual(resolveSpecAction({ type: 'helmx:action', actionId: 'archive_worker', input: { workerConversationId: '{$row.conversationId}' } }, rowScope1), { kind: 'action', actionId: 'archive_worker', input: { workerConversationId: 15 } })

  // split 打开 & Switch $value 布尔保持
  assert.deepEqual(
    resolveSpecAction({ type: 'helmx:open', target: 'conversation:{$data.entry.data.meta.workerId}', split: true }, { $data: { entry: { data: { meta: { workerId: 12 } } } } }),
    { kind: 'open', target: 'conversation:12', split: true },
  )
  const swAction = resolveSpecAction({ type: 'helmx:action', actionId: 'set_router_mode', input: { enabled: '{$value}' } }, { $docs: { routing: { routerMode: true } }, $value: false })
  assert.deepEqual(swAction, { kind: 'action', actionId: 'set_router_mode', input: { enabled: false } })

  // send 目标解析与非法载荷拒绝（含外层预求值坏值回归）
  assert.equal(parseSendTarget('conversation:42'), 42)
  assert.equal(parseSendTarget('42'), 42)
  assert.equal(parseSendTarget('conversation:abc'), null)
  assert.deepEqual(resolveSpecAction({ type: 'helmx:send', target: 'conversation:7', text: '开始巡检' }, {}), { kind: 'send', conversationId: 7, text: '开始巡检' })
  const premature = evaluateSpecValue<string>('conversation:{$row.conversationId}', { $docs: {} })
  assert.equal(premature, 'conversation:')
  for (const bad of [null, { type: 'unknown' }, { type: 'helmx:open', target: '' }, { type: 'helmx:send', target: premature, text: 'x' }]) {
    assert.equal(resolveSpecAction(bad, {}).kind, 'invalid')
  }

  // 非 $ 花括号 JSON 示例保留 + 合法绑定 + number/bool 类型保持 + 原型链逃逸阻断
  assert.equal(evaluateSpecValue('{"enabled":true}', { $docs: {} }), '{"enabled":true}')
  assert.equal(evaluateSpecValue('配置示例 {"enabled":true} 与 {"mode":"auto"}，请参考', { $docs: {} }), '配置示例 {"enabled":true} 与 {"mode":"auto"}，请参考')
  assert.equal(evaluateSpecValue('conversation:{$row.id}', { $row: { id: 7 } }), 'conversation:7')
  assert.equal(evaluateSpecValue('{$docs.index.routerConversationId}', kvScope), 2)
  assert.equal(evaluateSpecValue('/$docs/index/routerConversationId', kvScope), 2)
  assert.deepEqual(evaluateSpecValue('{$docs["recall-graph"]}', { $docs: { 'recall-graph': { n: 1 } } }), { n: 1 })

  const typedScope: EvalScope = { $value: false, $row: { n: 12, b: true } }
  assert.strictEqual(evaluateSpecValue('{$value}', typedScope), false)
  assert.strictEqual(evaluateSpecValue('{$row.n}', typedScope), 12)
  assert.strictEqual(evaluateSpecValue('{$row.b}', typedScope), true)

  for (const expr of ['{$docs.__proto__}', '{$docs.constructor}', '{$docs.constructor.name}', '{$docs.__proto__.polluted}', '{$docs.toString}']) {
    assert.equal(evaluateSpecValue(expr, { $docs: {} }), undefined)
  }
  assert.equal(evaluateSpecValue('{$docs.constructor}', { $docs: { constructor: 'safe' } }), 'safe')
})

test('spec-primitives: 原型链查表拦截、组件切换 Hook 数量稳定、Tabs/ActionBar 延迟求值与 useRemoteSyncedState', async (t) => {
  ensureHappyDom()
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { dirname, join, resolve } = await import('node:path')
  const { fileURLToPath, pathToFileURL } = await import('node:url')
  const { createRequire } = await import('node:module')
  const { CLIENT_SHARED_GLOBALS, compilePluginClientModule } = await import('@helmx/plugin-build')
  const HelmxUi = await import('@helmx/ui')
  const HelmxPluginClient = await import('@helmx/plugin-client')

  const req = createRequire(new URL('../../plugin-client/package.json', import.meta.url))
  const React = req('react') as typeof import('react')
  const ReactDOMClient = req('react-dom/client') as { createRoot: (c: Element) => { render(n: import('react').ReactNode): void; unmount(): void } }
  const g = globalThis as Record<string, unknown>
  g[CLIENT_SHARED_GLOBALS['react']!] = React
  g[CLIENT_SHARED_GLOBALS['react/jsx-runtime']!] = req('react/jsx-runtime')
  g[CLIENT_SHARED_GLOBALS['@helmx/ui']!] = HelmxUi
  g[CLIENT_SHARED_GLOBALS['@helmx/plugin-client']!] = HelmxPluginClient
  g[CLIENT_SHARED_GLOBALS['lucide-react']!] = req('lucide-react')
  g['IS_REACT_ACT_ENVIRONMENT'] = true

  const cacheDir = useTempDir(t, 'helmx-jr-primitives-')
  const compiled = await compilePluginClientModule('builtin:json-render', resolve(dirname(fileURLToPath(import.meta.url)), '../src/json-render/client'), 'spec-primitives.tsx', cacheDir)
  const modPath = join(cacheDir, 'spec-primitives.mjs')
  writeFileSync(modPath, compiled.code, 'utf8')
  const { SpecNodeList } = (await import(pathToFileURL(modPath).href)) as { SpecNodeList: React.ComponentType<{ nodes: unknown[]; ctx: Record<string, unknown> }> }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  t.onTestFinished(() => { React.act(() => root.unmount()); container.remove() })

  const makeCtx = (scope: EvalScope, onAction: (rawAction: unknown, actionScope: EvalScope, pendingKey: string) => void = () => {}) => {
    const ctx: Record<string, unknown> = {
      scope, locale: 'en', runAction: onAction, isPending: () => false, isSucceeded: () => false,
      renderChildren: (children: unknown[]) => React.createElement(SpecNodeList, { nodes: children, ctx }),
    }
    return ctx
  }

  // 1) 原型链查表拦截 & SDK List 原语复用
  const protoSpec = normalizeSpec({
    component: 'Stack',
    children: [
      { component: 'constructor' }, { component: 'toString' }, { component: 'hasOwnProperty' },
      { component: 'Callout', tone: 'toString', text: 'safe callout' },
      { component: 'Steps', items: [{ title: 'Step A', status: 'toString' }] },
      { component: 'Button', label: 'Proto Btn', variant: 'toString', action: { type: 'helmx:send', text: 'x' } },
      { component: 'Table', columns: [{ key: 'toString', label: 'Col' }], rows: [{ name: 'r1' }] },
    ],
  })
  React.act(() => { root.render(React.createElement(SpecNodeList, { nodes: [protoSpec.root!], ctx: makeCtx({}) })) })
  const html = container.innerHTML
  for (const name of ['constructor', 'toString', 'hasOwnProperty']) assert.match(html, new RegExp(`Unregistered component: ${name}`))
  assert.equal(html.includes('native code'), false)
  assert.match(html, /safe callout/)
  assert.ok(container.querySelector('.helmx-list .helmx-list-row') !== null && container.querySelector('.list') === null && container.querySelector('.row') === null)

  // 2) 组件切换 Hook 数量稳定
  for (const spec of [
    { component: 'Text', text: 'step-0' },
    { component: 'Button', label: 'step-1', action: { type: 'helmx:send', text: 'go' } },
    { component: 'TextInput', label: 'step-2', value: 'v', action: { type: 'helmx:action', actionId: 'save', input: { v: '{$value}' } } },
    { component: 'Text', text: 'step-3' },
  ]) {
    React.act(() => { root.render(React.createElement(SpecNodeList, { nodes: [normalizeSpec(spec).root!], ctx: makeCtx({}) })) })
  }
  assert.match(container.textContent ?? '', /step-3/)

  // 3) Tabs 延迟求值与 Hook 切换稳定
  const dispatched: Array<{ rawAction: unknown; scope: EvalScope }> = []
  const tabsSpec = normalizeSpec({
    component: 'Tabs',
    tabs: [
      { id: 'overview', label: 'Overview', children: [{ component: 'Text', text: 'plain overview' }] },
      {
        id: 'actions',
        label: 'Actions',
        children: [
          { component: 'KeyValueList', items: [{ key: '/$docs/status/total', label: 'Total' }] },
          { component: 'Accordion', title: 'Details', children: [{ component: 'Text', text: 'accordion body' }] },
          { component: 'Table', columns: [{ key: 'name', label: 'Worker' }], rows: [{ name: 'w1', conversationId: 42 }], rowActions: [{ label: 'Inspect Row', action: { type: 'helmx:send', target: 'conversation:{$row.conversationId}', text: 'ping {$row.name}' } }] },
          { component: 'TextInput', label: 'Note', value: 'hello', action: { type: 'helmx:action', actionId: 'save_note', input: { note: '{$value}' } } },
        ],
      },
    ],
  })
  const tabCtx = makeCtx({ $docs: { status: { total: 7 } }, $data: {} }, (rawAction, scope) => dispatched.push({ rawAction, scope }))
  React.act(() => { root.render(React.createElement(SpecNodeList, { nodes: [tabsSpec.root!], ctx: tabCtx })) })
  assert.match(container.textContent ?? '', /plain overview/)

  const triggers = [...container.querySelectorAll('[role="tab"]')] as HTMLButtonElement[]
  const clickTab = (idx: number) => React.act(() => {
    triggers[idx]!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
    triggers[idx]!.click()
  })
  clickTab(1)
  assert.match(container.textContent ?? '', /Total/)
  assert.match(container.textContent ?? '', /7/)
  assert.ok(container.querySelector('.kv-grid') !== null && container.querySelector('.kv-list') === null)
  assert.ok(container.querySelector('section.helmx-card.jr-accordion') !== null)
  assert.match(container.textContent ?? '', /accordion body/)

  const findBtn = (label: string) => [...container.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(label))!
  React.act(() => findBtn('Inspect Row').click())
  assert.deepEqual(resolveSpecAction(dispatched[0]!.rawAction, dispatched[0]!.scope, 999), { kind: 'send', conversationId: 42, text: 'ping w1' })
  React.act(() => findBtn('Submit').click())
  assert.deepEqual(resolveSpecAction(dispatched[1]!.rawAction, dispatched[1]!.scope, 999), { kind: 'action', actionId: 'save_note', input: { note: 'hello' } })

  clickTab(0)
  assert.match(container.textContent ?? '', /plain overview/)

  // 4) ActionBar 延迟求值：缺失 target 显式拒绝而非回退默认会话
  dispatched.length = 0
  const barSpec = normalizeSpec({ component: 'ActionBar', actions: [{ label: 'Send Missing Target', action: { type: 'helmx:send', target: '{$data.missingId}', text: 'do not misroute' } }] })
  React.act(() => { root.render(React.createElement(SpecNodeList, { nodes: [barSpec.root!], ctx: tabCtx })) })
  React.act(() => findBtn('Send Missing Target').click())
  assert.equal(resolveSpecAction(dispatched[0]!.rawAction, dispatched[0]!.scope, 999).kind, 'invalid')

  // 5) useRemoteSyncedState 本地草稿保护 vs 远端 SSE 变更重同步
  const syncedSpec = normalizeSpec({
    component: 'Stack',
    children: [
      { component: 'TextInput', label: 'Note', value: '{$data.note}' },
      { component: 'Select', label: 'Mode', value: '{$data.mode}', options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }, { label: 'C', value: 'c' }] },
      { component: 'CheckboxGroup', label: 'Tags', value: '{$data.tags}', options: [{ label: 'X', value: 'x' }, { label: 'Y', value: 'y' }, { label: 'Z', value: 'z' }] },
    ],
  })
  const renderWithData = (data: Record<string, unknown>) => React.act(() => {
    root.render(React.createElement(SpecNodeList, { nodes: [syncedSpec.root!], ctx: makeCtx({ $data: data }) }))
  })
  renderWithData({ note: 'v1', mode: 'a', tags: ['x'] })
  const inputEl = container.querySelector('input[type="text"]') as HTMLInputElement
  const box = (i: number) => container.querySelectorAll('[role="checkbox"]')[i] as HTMLButtonElement
  assert.equal(inputEl.value, 'v1')
  assert.equal(box(0).getAttribute('aria-checked'), 'true')
  assert.equal(box(1).getAttribute('aria-checked'), 'false')

  const setNative = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  React.act(() => { setNative.call(inputEl, 'local-draft'); inputEl.dispatchEvent(new Event('input', { bubbles: true })) })
  React.act(() => box(1).click())
  assert.equal(inputEl.value, 'local-draft')
  assert.equal(box(1).getAttribute('aria-checked'), 'true')

  renderWithData({ note: 'v1', mode: 'a', tags: ['x'], unrelatedTick: 2 })
  assert.equal(inputEl.value, 'local-draft')
  assert.equal(box(1).getAttribute('aria-checked'), 'true')

  renderWithData({ note: 'v2-from-sse', mode: 'b', tags: ['z'] })
  assert.equal(inputEl.value, 'v2-from-sse')
  assert.equal(box(0).getAttribute('aria-checked'), 'false')
  assert.equal(box(2).getAttribute('aria-checked'), 'true')
})
