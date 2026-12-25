import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { mkdirSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as HelmxUi from '@helmx/ui'
import type { HelmxLocale } from '@helmx/ui'
import * as HelmxPluginClient from '@helmx/plugin-client'
type EvalScope = Record<string,unknown>
type Element = {type:'element';typeName:string;props:Record<string,unknown>;partial:false}
import { compilePluginClientModule } from '@helmx/plugin-build'

interface SpecRenderContext {
  scope: EvalScope; locale: HelmxLocale; conversationId?: number; pluginId?: string
  renderChildren(children: Element[]): React.ReactNode
  runAction(rawAction: unknown, scope: EvalScope, pendingKey: string): void
  isPending(pendingKey: string): boolean; isSucceeded?(pendingKey: string): boolean
}

Object.assign(globalThis, {
  React, __helmx_shared_react: React, __helmx_shared_react_jsx_runtime: await import('react/jsx-runtime'),
  __helmx_shared_ui: HelmxUi, __helmx_shared_plugin_client: HelmxPluginClient,
})
const here = dirname(fileURLToPath(import.meta.url))
const CACHE = fileURLToPath(new URL('../../../node_modules/.cache/helmx-test-plugin-clients', import.meta.url))
mkdirSync(CACHE, { recursive: true })
const openUiDeps = { npmRoots:[{packageRoot: resolve(here,'../../plugins'),specifiers:['@openuidev/lang-core','@openuidev/lang-core/runtime','zod/v4']}] }
const { code } = await compilePluginClientModule('builtin:openui', resolve(here, '../../plugins/src/openui/client'), 'spec-primitives.tsx', CACHE, openUiDeps)
if (code.includes('__helmx_shared_lucide_react')) (globalThis as Record<string, unknown>).__helmx_shared_lucide_react = await import('lucide-react')
const { SpecNodeList } = await import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`) as {
  SpecNodeList: React.ComponentType<{ nodes: Element[]; ctx: SpecRenderContext }>
}

function render(spec: Record<string, unknown>, pending: boolean, succeeded: boolean, locale: HelmxLocale = 'en'): string {
  const node: Element = {type:'element',typeName: String(spec['component']),props:spec, partial:false}
  const ctx: SpecRenderContext = {
    scope: {}, locale, runAction: () => {}, isPending: () => pending, isSucceeded: () => succeeded,
    renderChildren: (nodes) => React.createElement(SpecNodeList, { nodes, ctx }),
  }
  return renderToString(React.createElement(SpecNodeList, { nodes: [node], ctx }))
}

const action = { steps:[{type:'custom_action',name:'Send',params:{text:'执行检查'}}] }
const fixtures: Array<{ name: string; spec: Record<string, unknown> }> = [
  { name: 'Button', spec: { component: 'Button', label: '检查', action } },
  { name: 'Table rowAction', spec: { component: 'Table', rows: [{ name: '节点' }], rowActions: [{ label: '检查', action }] } },
  { name: 'TextInput', spec: { component: 'TextInput', label: '参数', value: '检查', action } },
  { name: 'SchemaForm', spec: { component: 'SchemaForm', schema: { type: 'object', properties: { target: { type: 'string', default: 'api' } } }, action } },
]

test('openui action feedback: pending/succeeded states across all primitives + zh-CN locale', () => {
  for (const { name, spec } of fixtures) {
    const pendingHtml = render(spec, true, true)
    assert.ok(/disabled=""/.test(pendingHtml) && /aria-busy="true"/.test(pendingHtml) && /spin-slow/.test(pendingHtml) && !/lucide-check|Submitted/.test(pendingHtml), `${name} pending`)
    const doneHtml = render(spec, false, true)
    assert.ok(/lucide-check/.test(doneHtml) && !/disabled=""|spin-slow/.test(doneHtml), `${name} done`)
    if (name === 'TextInput' || name === 'SchemaForm') {
      assert.match(doneHtml, /Submitted/)
      assert.ok(/提交中/.test(render(spec, true, true, 'zh-CN')) && !/已提交/.test(render(spec, true, true, 'zh-CN')) && /已提交/.test(render(spec, false, true, 'zh-CN')))
    }
  }
})
