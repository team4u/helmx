import { createElement } from 'react'
import type { PluginUiContribution } from '@helmx/protocol'
import { MarkdownView, type MarkdownViewProps } from '../../src/conversation/MarkdownView.js'
import { resetPluginClientCache, seedPluginClientModule } from '../../src/lib/plugin-client.js'
import { getBaselineFetch } from './dom-harness.js'
import { stubFetch } from './fetch-stub.js'
import { withStoreRoot } from './host-store.js'
import { makeTestStore } from './store.js'

export function seedCodeBlock(pluginId: string, exports: Record<string, unknown>) {
  const realFetch = getBaselineFetch()
  seedPluginClientModule(pluginId, 'index.tsx', exports)
  const restore = stubFetch(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return url.includes('/client.mjs')
      ? new Response('', { headers: { 'x-helmx-client-hash': 'seeded' } })
      : realFetch(input, init)
  })
  return () => {
    restore()
    resetPluginClientCache()
  }
}

export function markdownView(uiContributions: PluginUiContribution[], reset?: () => void) {
  return function withView<T>(
    initial: MarkdownViewProps & { locale?: 'en' | 'zh-CN' },
    run: (view: { host: HTMLElement; render: (frame: MarkdownViewProps) => Promise<void> }) => T | Promise<T>,
  ) {
    reset?.()
    const store = makeTestStore({ uiContributions, ...(initial.locale && { locale: initial.locale }) })
    return withStoreRoot(store, createElement(MarkdownView, initial), ({ host, rerender }) =>
      run({ host, render: frame => rerender(createElement(MarkdownView, frame)) }))
  }
}
