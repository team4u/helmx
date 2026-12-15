/**
 * client.tsx 轨道 Web 侧编译产物动态 import、共享实例断言与 renderToString 真实渲染测试。
 */
import assert from 'node:assert/strict'
import { afterAll, beforeAll, describe, test } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as React from 'react'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import * as LucideReact from 'lucide-react'
import { renderToString } from 'react-dom/server'
import { compilePluginClientModule } from '@helmx/plugin-build'
import * as HelmxUi from '@helmx/ui'
import * as HelmxPluginClient from '@helmx/plugin-client'
import { requireClientExport } from '../src/lib/plugin-client.js'

const e = React.createElement
const g = globalThis as unknown as Record<string, unknown>

describe('plugin-client-render', () => {
  let dataDir: string
  let clientRoot: string

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'helmx-web-client-'))
    clientRoot = join(dataDir, 'src')
    await mkdir(clientRoot, { recursive: true })
    await writeFile(join(clientRoot, 'client.tsx'), `
import { useState } from 'react'
import { Save } from 'lucide-react'
import { Button } from '@helmx/ui'
import { usePluginContext, usePluginDoc } from '@helmx/plugin-client'
export function ScreenPanel(props: { pluginId: string; screenId: string }) {
  const [n, setN] = useState(3)
  return <div className="panel">screen:{props.screenId}:{n}<Save size={12} aria-label="save" /><Button onClick={() => setN(n + 1)}>bump</Button></div>
}
export function ToolCard(props: { toolName: string; status: 'running' | 'done' | 'error'; callId: string }) {
  return <div className="tool">tool:{props.toolName}:{props.status}:{props.callId}</div>
}
export function WorkbenchInfo(props: { conversation: { id: number; title: string } }) {
  return <div className="wb">conv:{props.conversation.id}:{props.conversation.title}</div>
}
export const sharedReact = { useState }
export const sharedUi = { Button }
export const sharedHooks = { usePluginContext, usePluginDoc }
`)
  })

  afterAll(async () => { await rm(dataDir, { recursive: true, force: true }) })

  test('编译产物共享依赖、协议 Props renderToString 真实渲染与 requireClientExport 报错', async () => {
    Object.assign(g, {
      __helmx_shared_react: React,
      __helmx_shared_react_jsx_runtime: ReactJsxRuntime,
      __helmx_shared_lucide_react: LucideReact,
      __helmx_shared_ui: HelmxUi,
      __helmx_shared_plugin_client: HelmxPluginClient,
    })
    const { code } = await compilePluginClientModule('test:web-client', clientRoot, 'client.tsx', dataDir)
    const mod = (await import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`)) as Record<string, unknown>

    assert.equal(typeof mod.ScreenPanel, 'function')
    assert.equal(typeof mod.ToolCard, 'function')
    const screenHtml = renderToString(e(mod.ScreenPanel as React.FC<{ pluginId: string; screenId: string }>, { pluginId: 'test:web-client', screenId: 'panel' }))
    assert.match(screenHtml, /screen:.*panel.*3/)
    assert.match(screenHtml, /lucide-save|save/)
    assert.match(renderToString(e(mod.ToolCard as React.FC<{ toolName: string; status: string; callId: string }>, { toolName: 'bash', status: 'done', callId: 'c-1' })), /tool:.*bash.*done.*c-1/)
    assert.match(renderToString(e(mod.WorkbenchInfo as React.FC<{ conversation: { id: number; title: string } }>, { conversation: { id: 7, title: '巡检' } })), /conv:.*7.*巡检/)

    assert.equal((mod.sharedReact as { useState: unknown }).useState, React.useState)
    assert.equal(g.__helmx_shared_react, React)
    assert.equal(g.__helmx_shared_react_jsx_runtime, ReactJsxRuntime)
    assert.equal((mod.sharedUi as { Button: unknown }).Button, HelmxUi.Button)
    assert.equal((mod.sharedHooks as { usePluginContext: unknown; usePluginDoc: unknown }).usePluginContext, HelmxPluginClient.usePluginContext)
    assert.equal((mod.sharedHooks as { usePluginContext: unknown; usePluginDoc: unknown }).usePluginDoc, HelmxPluginClient.usePluginDoc)

    assert.throws(
      () => requireClientExport('test:web-client', 'client.tsx', 'NotExists', mod),
      (err: unknown) => err instanceof Error && err.message.includes('NotExists') && err.message.includes('ScreenPanel'),
    )
  })
})
