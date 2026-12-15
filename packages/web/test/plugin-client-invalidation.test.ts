import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { scopePluginCss } from '@helmx/plugin-build'
import { evictPluginClientCache, resetPluginClientCache } from '../src/lib/plugin-client.js'
import { PluginUiView } from '../src/ui/PluginUiView.js'
import { makeTestStore } from './helpers/store.js'
import { withStoreRoot } from './helpers/host-store.js'
import { mountSharedPluginNamespaces } from './helpers/builtin-clients.js'

test('已挂载插件视图在快照重建后重载模块与样式，无关插件失效不重建视图', async () => {
  Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
  mountSharedPluginNamespaces({ realHooks: true })
  const orig = { fetch: globalThis.fetch, create: URL.createObjectURL, revoke: URL.revokeObjectURL }
  const globals = globalThis as Record<string, unknown>
  globals.__helmxCssViewGeneration = 0

  const scopedCss = scopePluginCss('.revision-card { color: #cc0000; border: 1px solid #007700; }\n.revision-card { color: #008800; }\n', 'snapshot-plugin')
  const code = `export const __helmxClientCss = ${JSON.stringify(scopedCss)};
export function Panel() {
  const { useState, createElement } = globalThis.__helmx_shared_react;
  const [generation] = useState(() => ++globalThis.__helmxCssViewGeneration);
  return createElement("div", { className: "revision-card", "data-generation": generation }, "持续挂载的插件视图");
}`
  let fetches = 0
  let imports = 0
  let onImport: ((url: string) => void) | undefined
  globalThis.fetch = async () => { fetches++; return new Response(code, { headers: { 'x-helmx-client-hash': 'snapshot-inline-h1' } }) }
  URL.createObjectURL = () => {
    const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#snapshot-${++imports}`
    assert.ok(onImport)
    onImport(url); onImport = undefined
    return url
  }
  URL.revokeObjectURL = () => {}

  try {
    const waitImport = async (trigger: () => void | Promise<void>, host: HTMLElement) => {
      const started = new Promise<string>((resolve) => { onImport = resolve })
      await act(async () => { await trigger() })
      const url = await started
      await act(async () => { await import(url) })
      assert.equal(host.querySelector('.revision-card')?.textContent, '持续挂载的插件视图')
      const styleNodes = document.querySelectorAll<HTMLStyleElement>('style[data-helmx-plugin-css]')
      assert.equal(styleNodes.length, 1)
      const styleEl = styleNodes[0]!
      assert.match(styleEl.textContent ?? '', /^@layer plugin-ui \{[\s\S]*\}$/)
      styleEl.textContent = (styleEl.textContent ?? '').replace(/^@layer plugin-ui \{\n?([\s\S]*)\n?\}$/, '$1')
      const card = host.querySelector('.revision-card')!
      assert.equal(getComputedStyle(card).borderTopWidth, '1px')
      const ref = document.createElement('span')
      ref.style.color = '#008800'
      document.body.appendChild(ref)
      try { assert.equal(getComputedStyle(card).color, getComputedStyle(ref).color) } finally { ref.remove() }
    }

    const firstStarted = new Promise<string>((resolve) => { onImport = resolve })
    await withStoreRoot(makeTestStore(), React.createElement(PluginUiView, { pluginId: 'snapshot-plugin', spec: { client: { module: 'index.tsx', export: 'Panel' } } }), async ({ host }) => {
      await act(async () => { await import(await firstStarted) })
      assert.equal(host.querySelector('.revision-card')?.getAttribute('data-generation'), '1')
      const styleEl = document.querySelector<HTMLStyleElement>('style[data-helmx-plugin-css]')!
      assert.match(styleEl.textContent ?? '', /^@layer plugin-ui \{[\s\S]*\}$/)

      await act(async () => { evictPluginClientCache('another-plugin') })
      assert.equal(host.querySelector('.revision-card')?.getAttribute('data-generation'), '1')
      assert.equal(fetches, 1)

      await waitImport(resetPluginClientCache, host)
      assert.equal(host.querySelector('.revision-card')?.getAttribute('data-generation'), '2')
      await waitImport(() => evictPluginClientCache('snapshot-plugin'), host)
      assert.equal(host.querySelector('.revision-card')?.getAttribute('data-generation'), '3')
      assert.equal(fetches, 3)
    })
  } finally {
    globalThis.fetch = orig.fetch
    URL.createObjectURL = orig.create
    URL.revokeObjectURL = orig.revoke
    resetPluginClientCache()
    delete globals.__helmxCssViewGeneration
  }
})
