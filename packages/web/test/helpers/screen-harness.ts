import { afterEach, beforeAll } from 'vitest'
import { act } from 'react'
import { flushMacrotask } from './dom-harness.js'
import { stubFetch, type FetchHandler } from './fetch-stub.js'
import { createShellRoot } from './shell-root.js'
import { mountSharedPluginNamespaces } from './builtin-clients.js'
import { resetPluginClientCache, seedPluginClientModule } from '../../src/lib/plugin-client.js'
import type { HelmxExternalStore } from '../../src/lib/helmx-store.js'

type ScreenModule = [pluginId: string, exports: Record<string, unknown>, hash: string, module?: string]

export async function updateScreen(action: () => unknown) {
  await act(async () => { await action() })
  await flushMacrotask(0)
}

export function setupScreenSuite() {
  const root = createShellRoot()
  let restoreFetch: (() => void) | undefined
  beforeAll(() => mountSharedPluginNamespaces({ realHooks: true }))
  afterEach(() => {
    root.dispose()
    document.body.innerHTML = ''
    restoreFetch?.()
    restoreFetch = undefined
    resetPluginClientCache()
  })

  function setFetch(handler: FetchHandler) {
    restoreFetch?.()
    restoreFetch = stubFetch(handler)
  }
  function seedScreens(entries: ScreenModule[]) {
    const hashes = new Map<string, string>()
    for (const [id, exports, hash, module = 'index.tsx'] of entries) {
      seedPluginClientModule(id, module, exports, hash)
      hashes.set(`/api/plugins/${encodeURIComponent(id)}/client.mjs`, hash)
    }
    setFetch(async input => {
      for (const [path, hash] of hashes) {
        if (String(input).includes(path)) return new Response('', { headers: { 'x-helmx-client-hash': hash } })
      }
      return new Response('{}')
    })
  }
  async function mountScreen(store: HelmxExternalStore, element: React.ReactElement) {
    const host = await root.render(store, element)
    await flushMacrotask(0)
    return host
  }
  return { ...root, mountScreen, seedScreens, setFetch }
}
