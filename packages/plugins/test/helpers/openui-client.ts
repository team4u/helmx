import { mkdir, mkdtemp } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createReactDomHarness, ensureHappyDom, mustQuery } from '@helmx/test-kit/dom'
import { cleanupDir } from '@helmx/test-kit/node'
import assert from 'node:assert/strict'
import type { PluginClientHostPort } from '@helmx/plugin-client'
import type { ElementNode } from '@openuidev/lang-core'
import type { SpecRenderContext } from '../../src/openui/client/primitive-context.js'
import { afterAll, type TestContext } from 'vitest'
import {
  compileAndImportPluginClient,
  loadSharedPluginClientDeps,
  syncSharedPluginClientGlobals,
} from './plugin-client-runtime.js'

export const openUiClientRoot = fileURLToPath(new URL('../../src/openui/client/', import.meta.url))
const cacheRoot = fileURLToPath(new URL('../../../../node_modules/.cache/helmx-test-plugin-clients/', import.meta.url))

export async function setupOpenUiClient() {
  ensureHappyDom()
  const deps = await loadSharedPluginClientDeps()
  syncSharedPluginClientGlobals(deps)

  await mkdir(cacheRoot, { recursive: true })
  const cacheDir = await mkdtemp(join(cacheRoot, 'openui-'))
  afterAll(() => cleanupDir(cacheDir))

  const loadBundle = <T>(entry: string): Promise<T> =>
    compileAndImportPluginClient<T>(deps, 'builtin:openui', openUiClientRoot, entry, cacheDir, {
      npmRoots: [{packageRoot: fileURLToPath(new URL('../../',import.meta.url)), specifiers:['@openuidev/lang-core','@openuidev/lang-core/runtime','zod/v4']}],
      fileName: `${basename(entry)}.mjs`,
    })

  const { React, ReactDOMClient, HelmxUi, HelmxPluginClient } = deps
  const dom = createReactDomHarness({ react: React, act: fn => React.act(fn), loadCreateRoot: async () => ReactDOMClient.createRoot })

  function withHost(port: PluginClientHostPort, conversationId: number | undefined, child: React.ReactNode) {
    const ctx = HelmxPluginClient.createPluginClientContext(port, 'builtin:openui', conversationId)
    return React.createElement(HelmxPluginClient.PluginClientHostContext.Provider, { value: port },
      React.createElement(HelmxPluginClient.PluginClientContext.Provider, { value: ctx }, child))
  }

  function persisted(port: PluginClientHostPort, localStorage: Storage) {
    const store = new HelmxUi.UiStateStore({ localStorage, autoBindUnload: false })
    return (id: number | undefined, child: React.ReactNode) =>
      React.createElement(HelmxUi.UiLocaleProvider, { locale: 'en' },
        React.createElement(HelmxUi.UiStateProvider, { store },
          React.createElement(HelmxUi.UiStateScope, { owner: 'plugin:builtin:openui', lockOwner: true }, withHost(port, id, child))))
  }

  async function menu(host: ParentNode) {
    // Radix returns focus on the next task. Close the previous overlay before opening another.
    await dom.flushMacrotask()
    const trigger = mustQuery(host, 'button[aria-label="More card actions"]')
    await dom.actEvent(trigger, new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    await dom.waitForCondition(() => !!document.querySelector('[role="menuitem"]'))
    return Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
  }

  async function choose(host: ParentNode, label: string) {
    const item = (await menu(host)).find(el => el.textContent === label)
    assert.ok(item, `Missing card action ${label}`)
    await dom.actClick(item)
  }

  async function primitives() {
    const { SpecNodeList, __helmxClientCss: css } = await loadBundle<typeof import('../../src/openui/client/spec-primitives.js') & {
      __helmxClientCss?: string
    }>('spec-primitives.tsx')
    function root(t: TestContext) {
      const container = document.body.appendChild(document.createElement('div'))
      const instance = ReactDOMClient.createRoot(container)
      t.onTestFinished(() => { React.act(() => instance.unmount()); container.remove() })
      function render(typeName: string, props: ElementNode['props'], ctx: SpecRenderContext, key = 0) {
        const node: ElementNode = { type: 'element', typeName, props, partial: false }
        React.act(() => instance.render(React.createElement(SpecNodeList, { key, nodes: [node], ctx })))
      }
      return { container, render }
    }
    return { root, css }
  }
  return { React, HelmxUi, dom, loadBundle, primitives, persisted, withHost, menu, choose }
}
