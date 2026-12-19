/**
 * builtin:json-render 客户端 spec-normalize 局部降级行为测试（真实编译产物 + happy-dom）。
 *
 * 契约（spec-contract.ts）与客户端 normalizeSpec 同源：无效子树降级为 `__degraded__` 节点并保留有效兄弟，
 * 根级/预算级错误整卡降级；软性问题（未知组件、枚举不符等）保留给运行时安全回退，不在渲染期降级。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { ensureHappyDom } from '@helmx/test-kit/dom'
import { useTempDir } from './helpers/plugin-test-env.js'

const g = globalThis as Record<string, unknown>

async function loadNormalize() {
  ensureHappyDom()
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const { dirname, join, resolve } = await import('node:path')
  const { fileURLToPath, pathToFileURL } = await import('node:url')
  const { createRequire } = await import('node:module')
  const { CLIENT_SHARED_GLOBALS, compilePluginClientModule } = await import('@helmx/plugin-build')
  const React = createRequire(import.meta.url)('react') as typeof import('react')
  g[CLIENT_SHARED_GLOBALS['react']!] = React
  g[CLIENT_SHARED_GLOBALS['react/jsx-runtime']!] = createRequire(import.meta.url)('react/jsx-runtime')
  g[CLIENT_SHARED_GLOBALS['@helmx/ui']!] = await import('@helmx/ui')
  g[CLIENT_SHARED_GLOBALS['@helmx/plugin-client']!] = await import('@helmx/plugin-client')
  g[CLIENT_SHARED_GLOBALS['lucide-react']!] = await import('lucide-react')
  const here = dirname(fileURLToPath(import.meta.url))
  const cacheDir = resolve(here, '../../../node_modules/.cache/helmx-test-plugin-clients/json-render-normalize')
  mkdirSync(cacheDir, { recursive: true })
  const compiled = await compilePluginClientModule('builtin:json-render', resolve(here, '../src/json-render/client'), 'spec-normalize.ts', cacheDir)
  const modPath = join(cacheDir, 'spec-normalize.test.mjs')
  writeFileSync(modPath, compiled.code, 'utf8')
  return await import(pathToFileURL(modPath).href) as NormalizeModule
}

interface NormalizedNode { component: string; props: Record<string, unknown>; children: NormalizedNode[] }

interface NormalizeModule {
  normalizeSpec(spec: unknown, locale?: 'en' | 'zh-CN'): {
    root: NormalizedNode | null
    degraded: boolean
    reason?: string
    issues: Array<{ path: string; code: string; severity: 'error' | 'warning' }>
  }
  isDegradedNode(node: { component: string }): boolean
}

test('局部降级：无效子树变 __degraded__ 并保留有效兄弟，诊断路径与双语原因正确', async (t) => {
  useTempDir(t, 'helmx-jr-normalize-')
  const { normalizeSpec, isDegradedNode } = await loadNormalize()

  // 缺失必填 / 非法枚举（软性，不降级）/ 非法动作（硬性，降级）
  const res = normalizeSpec({
    component: 'Stack',
    children: [
      { component: 'Text' },                                            // required text missing → degrade
      { component: 'Badge', text: 'ok', tone: 'purple' },               // enum mismatch → soft, kept
      { component: 'Button', label: 'go', action: { type: 'refresh' } },// unknown action type → degrade
      { component: 'Text', text: 'valid sibling' },
    ],
  }, 'en')
  assert.equal(res.degraded, false, 'root valid → card not degraded')
  assert.ok(res.root)
  const comps = res.root.children.map((c) => c.component)
  assert.deepEqual(comps, ['__degraded__', 'Badge', '__degraded__', 'Text'])
  assert.ok(isDegradedNode(res.root.children[0]!))
  assert.match(String(res.root.children[0]!.props['reason']), /requires "text" @ \/children\/0\/text/)
  assert.match(String(res.root.children[2]!.props['reason']), /Unknown action type "refresh"/)
  assert.equal(res.root.children[1]!.props['tone'], 'purple', 'soft enum issue kept for runtime fallback')
  assert.equal(res.root.children[3]!.props['text'], 'valid sibling')

  const zh = normalizeSpec({
    component: 'Stack',
    children: [{ component: 'Button', label: 'x', action: { type: 'helmx:open', target: 'javascript:alert(1)' } }],
  }, 'zh-CN')
  assert.match(String(zh.root!.children[0]!.props['reason']), /危险输入已阻断/)
})

test('根 data/state/result/refresh 永不泄漏进根组件 props（#119-1）；根级未声明作用域引用保持 warning 不局部降级', async (t) => {
  useTempDir(t, 'helmx-jr-normalize-')
  const { normalizeSpec } = await loadNormalize()

  const res = normalizeSpec({
    component: 'Card', title: 'T', data: { rows: [1] }, state: { mode: 'a' },
    result: { jobs: { total: 3 } },
    refresh: { type: 'helmx:action', pluginId: 'p', actionId: 'q', resultKey: 'jobs' },
    children: [{ component: 'Text', text: '{$result.jobs.total}' }, { component: 'Text', text: '{$data.rows.length}' }],
  })
  assert.equal(res.degraded, false)
  assert.deepEqual(res.root!.props, { title: 'T' }, JSON.stringify(res.root!.props))
  assert.equal(res.issues.some((i) => i.code === 'unknown_prop'), false)
  assert.equal(res.issues.some((i) => i.code === 'scope_not_declared'), false)

  // 组件契约显式声明的同名属性（如图表 data）不是根作用域源，必须保留
  const chart = normalizeSpec({ component: 'LineChart', data: [{ x: 1, y: 2 }], x: 'x', series: [{ field: 'y' }] })
  assert.deepEqual(chart.root!.props['data'], [{ x: 1, y: 2 }])

  // #119-2 裁决：根未声明 $data 的 send.text 模板 → warning（运行时点击时硬拒不提交），不局部降级按钮
  const send = normalizeSpec({ component: 'Stack', children: [{ component: 'Button', label: 'go', action: { type: 'helmx:send', text: '{$data.missing}' } }] })
  assert.equal(send.degraded, false)
  assert.equal(send.root!.children[0]!.component, 'Button', '按钮保留，交运行时拒绝提交')
  assert.ok(send.issues.some((i) => i.code === 'scope_not_declared' && i.path === '/children/0/action/text' && i.severity === 'warning'))
})

test('不支持的输入类型渲染期局部降级（绝不回退为明文输入框）；软性枚举违规仍交组件默认值', async (t) => {
  useTempDir(t, 'helmx-jr-normalize-')
  const { normalizeSpec } = await loadNormalize()
  const res = normalizeSpec({
    component: 'Stack',
    children: [
      { component: 'TextInput', inputType: 'password', label: 'Token', value: '' },
      { component: 'TextInput', inputType: 'color', value: '' },
      { component: 'Badge', text: 'x', tone: 'purple' },
      { component: 'TextInput', secret: true, inputType: 'number', min: 1, value: '' },
      { component: 'Text', text: 'sibling' },
    ],
  }, 'zh-CN')
  assert.equal(res.degraded, false)
  assert.equal(res.root!.children[0]!.component, '__degraded__')
  assert.match(String(res.root!.children[0]!.props['reason']), /Unsupported input type "password"/)
  assert.match(String(res.root!.children[0]!.props['reason']), /secret: true/)
  assert.equal(res.root!.children[1]!.component, '__degraded__')
  assert.equal(res.root!.children[2]!.component, 'Badge', '软性枚举违规保留节点交组件默认值')
  assert.equal(res.root!.children[2]!.props['tone'], 'purple')
  assert.equal(res.root!.children[3]!.component, 'TextInput', 'secret + number 合法保留')
  assert.equal(res.root!.children[4]!.props['text'], 'sibling')
})

test('type 只作组件名别名：冲突值（含 number/text/password）整卡或局部降级并指导，不做迁移映射；根自身属性 error 整卡降级', async (t) => {
  useTempDir(t, 'helmx-jr-normalize-')
  const { normalizeSpec } = await loadNormalize()

  // #229 裁决：去掉 type→inputType 迁移映射。冲突值必须降级——否则剥掉 type 后控件按默认明文渲染（#222 静默文本化）。
  for (const [type, re] of [['number', /inputType": "number"/], ['text', /inputType/], ['password', /secret: true/]] as const) {
    const r = normalizeSpec({ component: 'TextInput', type, label: 'B', min: 1, value: '' })
    assert.equal(r.degraded, true, type)
    assert.equal(r.root!.component, '__degraded__')
    assert.match(String(r.root!.props['reason']), re)
    assert.equal('inputType' in r.root!.props, false, '绝不迁移成 inputType')
  }
  // 扁平 props.type 同规则：整卡降级（不静默剥离、不迁移）
  const flat = normalizeSpec({ root: 'r', elements: { r: { type: 'TextInput', props: { type: 'number', value: '' } } } })
  assert.equal(flat.degraded, true)
  assert.equal(flat.root!.component, '__degraded__')
  assert.match(String(flat.root!.props['reason']), /not a supported input prop/)
  const flatChild = normalizeSpec({ root: 'r', elements: {
    r: { type: 'Stack', children: ['field', 'text'] },
    field: { type: 'TextInput', props: { type: 'password' } },
    text: { type: 'Text', props: { text: 'sibling' } },
  } })
  assert.equal(flatChild.degraded, false)
  assert.equal(flatChild.root?.children[0]?.component, '__degraded__')
  assert.match(String(flatChild.root?.children[0]?.props['reason']), /secret: true/)
  assert.equal(flatChild.root?.children[1]?.props['text'], 'sibling')
  // 子节点冲突局部降级，兄弟保留
  const child = normalizeSpec({ component: 'Stack', children: [{ component: 'TextInput', type: 'number', value: '' }, { component: 'TextInput', inputType: 'password', value: '' }, { component: 'Badge', text: 'x', tone: 'purple' }, { component: 'Text', text: 'sib' }] })
  assert.equal(child.degraded, false)
  assert.equal(child.root!.children[0]!.component, '__degraded__')
  assert.equal(child.root!.children[1]!.component, '__degraded__')
  assert.equal(child.root!.children[2]!.component, 'Badge', '软性枚举违规保留节点交组件默认值')
  assert.equal(child.root!.children[3]!.props['text'], 'sib')
  // 合法别名（单独出现 / 与 component 同值）不产生 inputType，也不降级
  for (const spec of [{ type: 'TextInput', label: 'Alias', value: '' }, { component: 'TextInput', type: 'TextInput', label: 'same', value: '' }]) {
    const r = normalizeSpec(spec)
    assert.equal(r.degraded, false, JSON.stringify(spec))
    assert.equal(r.root!.component, 'TextInput')
    assert.equal('type' in r.root!.props, false)
    assert.equal('inputType' in r.root!.props, false)
  }
  // 正式写法照常
  assert.equal(normalizeSpec({ component: 'TextInput', inputType: 'number', label: 'B', min: 1, value: '' }).root!.props['inputType'], 'number')
  assert.equal(normalizeSpec({ component: 'TextInput', secret: true, value: '' }).degraded, false)

  // 根自身其它结构性 / 安全性 error → 整卡降级
  for (const [spec, re] of [
    [{ component: 'TextInput', inputType: 'color', label: 'B', value: '' }, /Unsupported input type "color"/],
    [{ component: 'Button', label: 'x', action: { type: 'nope' } }, /Unknown action type/],
    [{ component: 'Card', title: 'T', refresh: { type: 'helmx:send', text: 'x', resultKey: 'k' }, children: [{ component: 'Text', text: 'c' }] }, /refresh must be type/],
  ] as const) {
    const r = normalizeSpec(spec as Record<string, unknown>)
    assert.equal(r.degraded, true, JSON.stringify(spec))
    assert.equal(r.root!.component, '__degraded__')
    assert.match(String(r.root!.props['reason']), re)
  }
  // 根组件"声明不完整"（缺必填 / 属性类型不符）同样整卡降级（#268）：多数组件没有原位诊断，
  // 此前会静默渲染成 "—" 或空按钮；根节点没有兄弟可保留，整卡与局部降级视觉等价、文案统一诚实。
  for (const [spec, re] of [
    [{ component: 'Text' }, /requires "text"/],
    [{ component: 'Badge' }, /requires "text"/],
    [{ component: 'MetricCard', label: 'L' }, /requires "value"/],
    [{ component: 'Button', label: 'x' }, /requires "action"/],
    [{ component: 'SchemaForm' }, /requires "schema"/],
  ] as const) {
    const r = normalizeSpec(spec as Record<string, unknown>)
    assert.equal(r.degraded, true, JSON.stringify(spec))
    assert.equal(r.root!.component, '__degraded__')
    assert.match(String(r.root!.props['reason']), re)
  }
  // 根级枚举违规与属性类型不符仍软性：组件有默认值或原位显式诊断（charts/table/SchemaForm「非法声明显式降级」），
  // 且有值可渲染（text:42 → "42"），契约层不抢跑以免这些诊断变死代码
  for (const spec of [{ component: 'Badge', text: 'x', tone: 'purple' }, { component: 'Text', text: 42 }, { component: 'MetricGrid', cols: 'three' }]) {
    const r = normalizeSpec(spec as Record<string, unknown>)
    assert.equal(r.degraded, false, JSON.stringify(spec))
    assert.notEqual(r.root!.component, '__degraded__')
  }
  const softChild = normalizeSpec({ component: 'Stack', children: [{ component: 'Text', text: 42 }, { component: 'Text', text: 'sib' }] })
  assert.equal(softChild.degraded, false)
  assert.equal(softChild.root!.children[0]!.component, 'Text')
})

test('根级与预算级错误整卡降级；扁平循环/重复引用在原位局部降级', async (t) => {
  useTempDir(t, 'helmx-jr-normalize-')
  const { normalizeSpec } = await loadNormalize()

  assert.equal(normalizeSpec(null).degraded, true)
  assert.equal(normalizeSpec({ foo: 1 }).degraded, true)
  assert.match(normalizeSpec({ foo: 1 }).reason ?? '', /component\/type/)

  let deep: Record<string, unknown> = { component: 'Text', text: 'leaf' }
  for (let d = 0; d < 40; d += 1) deep = { component: 'Stack', children: [deep] }
  const deepRes = normalizeSpec(deep)
  assert.equal(deepRes.degraded, true)
  assert.match(deepRes.reason ?? '', /nesting depth/)

  const cyclic = normalizeSpec({ root: 'a', elements: { a: { type: 'Stack', children: ['b', 'c'] }, b: { type: 'Card', children: ['a'] }, c: { type: 'Text', props: { text: 'sibling' } } } }, 'zh-CN')
  assert.equal(cyclic.degraded, false)
  // 循环在“引用点”局部降级：b（Card）自身合法保留，b 内再次引用的 a 降级；兄弟 c 保留。
  assert.equal(cyclic.root!.children[0]!.component, 'Card')
  const nested = cyclic.root!.children[0]!.children[0]!
  assert.equal(nested.component, '__degraded__')
  assert.match(String(nested.props['reason']), /循环引用 @ \/children\/0\/children\/0/)
  assert.equal(cyclic.root!.children[1]!.props['text'], 'sibling')

  const dup = normalizeSpec({ root: 'a', elements: { a: { type: 'Stack', children: ['b', 'b'] }, b: { type: 'Text', props: { text: 'x' } } } })
  assert.equal(dup.root!.children[0]!.props['text'], 'x')
  assert.equal(dup.root!.children[1]!.component, '__degraded__')
  assert.match(String(dup.root!.children[1]!.props['reason']), /referenced more than once/)

  // Tabs 子树内非法节点局部降级，其他标签页保留
  const tabs = normalizeSpec({ component: 'Tabs', tabs: [{ id: 'a', label: 'A', children: [{ component: 'Text', text: 'fine' }] }, { id: 'b', label: 'B', children: [{ component: 'Button', label: 'x', action: { type: 'nope' } }] }] })
  assert.equal(tabs.degraded, false)
  assert.ok(tabs.issues.some((i) => i.path === '/tabs/1/children/0/action/type'))
})
