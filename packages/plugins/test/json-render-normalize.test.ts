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
  assert.match(String(res.root!.children[0]!.props['reason']), /"secret": true/)
  assert.equal(res.root!.children[1]!.component, '__degraded__')
  assert.equal(res.root!.children[2]!.component, 'Badge', '软性枚举违规保留节点交组件默认值')
  assert.equal(res.root!.children[2]!.props['tone'], 'purple')
  assert.equal(res.root!.children[3]!.component, 'TextInput', 'secret + number 合法保留')
  assert.equal(res.root!.children[4]!.props['text'], 'sibling')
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
