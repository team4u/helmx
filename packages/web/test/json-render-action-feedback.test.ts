import assert from 'node:assert/strict'
import test from 'node:test'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { mkdirSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as HelmxUi from '@helmx/ui'
import type { HelmxLocale } from '@helmx/ui'
import * as HelmxPluginClient from '@helmx/plugin-client'
import { normalizeSpec, type NormalizedSpecNode } from '../../plugins/src/json-render/client/spec-normalize.js'
import type { EvalScope } from '../../plugins/src/json-render/client/evaluator.js'
import { compilePluginClientModule } from '@helmx/plugin-build'
import type { ReactNode } from 'react'

/** spec-primitives 的渲染上下文形状（client 目录不入 typecheck，此处本地最小声明）。 */
interface SpecRenderContext {
  scope: EvalScope
  locale: HelmxLocale
  conversationId?: number
  pluginId?: string
  renderChildren(children: NormalizedSpecNode[]): ReactNode
  runAction(rawAction: unknown, scope: EvalScope, pendingKey: string): void
  isPending(pendingKey: string): boolean
  isSucceeded?(pendingKey: string): boolean
}

;(globalThis as Record<string, unknown>).React = React
;(globalThis as Record<string, unknown>).__helmx_shared_react = React
;(globalThis as Record<string, unknown>).__helmx_shared_react_jsx_runtime = await import('react/jsx-runtime')
;(globalThis as Record<string, unknown>).__helmx_shared_ui = HelmxUi
;(globalThis as Record<string, unknown>).__helmx_shared_plugin_client = HelmxPluginClient

const here = dirname(fileURLToPath(import.meta.url))
const CACHE = fileURLToPath(new URL('../../../node_modules/.cache/helmx-test-plugin-clients', import.meta.url))
mkdirSync(CACHE, { recursive: true })
const { code } = await compilePluginClientModule(
  'builtin:json-render',
  resolve(here, '../../plugins/src/json-render/client'),
  'spec-primitives.tsx',
  CACHE,
)
if (code.includes('__helmx_shared_lucide_react')) {
  ;(globalThis as Record<string, unknown>).__helmx_shared_lucide_react = await import('lucide-react')
}
const { SpecNodeList } = await import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`) as {
  SpecNodeList: React.ComponentType<{ nodes: NormalizedSpecNode[]; ctx: SpecRenderContext }>
}

function render(spec: Record<string, unknown>, pending: boolean, succeeded: boolean, locale: HelmxLocale = 'en'): string {
  const normalized = normalizeSpec(spec)
  assert.ok(normalized.root)
  const ctx: SpecRenderContext = {
    scope: {}, locale, runAction: () => {}, isPending: () => pending, isSucceeded: () => succeeded,
    renderChildren: (nodes) => React.createElement(SpecNodeList, { nodes, ctx }),
  }
  return renderToString(React.createElement(SpecNodeList, { nodes: [normalized.root], ctx }))
}

const action = { type: 'helmx:send', text: '执行检查' }
const fixtures: Array<{ name: string; spec: Record<string, unknown> }> = [
  { name: 'Button', spec: { component: 'Button', label: '检查', action } },
  { name: 'ActionBar', spec: { component: 'ActionBar', actions: [{ label: '检查', action }] } },
  { name: 'Table rowAction', spec: { component: 'Table', rows: [{ name: '节点' }], rowActions: [{ label: '检查', action }] } },
  { name: 'TextInput', spec: { component: 'TextInput', label: '参数', value: '检查', action } },
  {
    name: 'SchemaForm',
    spec: {
      component: 'SchemaForm',
      schema: { type: 'object', properties: { target: { type: 'string', default: 'api' } } },
      action,
    },
  },
]

for (const { name, spec } of fixtures) {
  test(`${name} 请求在途时禁用并显示旋转加载，优先于前次成功态`, { timeout: 60_000 }, () => {
    const html = render(spec, true, true)
    assert.match(html, /disabled=""/)
    assert.match(html, /aria-busy="true"/)
    assert.match(html, /spin-slow/)
    assert.doesNotMatch(html, /lucide-check/)
    assert.doesNotMatch(html, /Submitted/)
  })

  test(`${name} 请求成功后显示确认图标且可再次操作`, { timeout: 60_000 }, () => {
    const html = render(spec, false, true)
    assert.match(html, /lucide-check/)
    assert.doesNotMatch(html, /disabled=""/)
    assert.doesNotMatch(html, /spin-slow/)
    if (name === 'TextInput' || name === 'SchemaForm') assert.match(html, /Submitted/)
  })
}

test('zh-CN locale：TextInput 与 SchemaForm 在途与成功按钮文案切为中文', { timeout: 60_000 }, () => {
  for (const name of ['TextInput', 'SchemaForm']) {
    const spec = fixtures.find((f) => f.name === name)!.spec
    assert.match(render(spec, true, true, 'zh-CN'), /提交中/)
    assert.doesNotMatch(render(spec, true, true, 'zh-CN'), /已提交/)
    assert.match(render(spec, false, true, 'zh-CN'), /已提交/)
  }
})
