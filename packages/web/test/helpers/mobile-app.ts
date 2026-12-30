import * as React from 'react'
import type { ConversationSummary, HelmxSnapshot, Profile } from '@helmx/protocol'
import { resetStandbyDrafts } from '../../src/conversation/agent-standby/standby-drafts.js'
import { mockMatchMedia, withMountedRoot } from './dom-harness.js'
import { ACTION_CATALOG_HEADERS } from '@helmx/protocol/browser'
import { jsonOk, stubFetchJson, type FetchJsonRouteEntry } from './fetch-stub.js'
import { snapshotRoute, modelRoutes } from './shell-api.js'
import type { SseFrameSender } from './sse-stream.js'

interface MobileAppOptions {
  width?: number
  height?: number
  hash?: string
  matchMedia?: (query: string) => boolean
  conversations?: ConversationSummary[]
  profiles?: Profile[]
  bootId?: string
  contributions?: Pick<HelmxSnapshot, 'plugins' | 'ui' | 'pluginDocs'>
  appProps?: React.ComponentProps<typeof import('../../src/App.js').App>
  models?: 'empty' | 'available' | 'unconfigured'
  extraRoutes?: FetchJsonRouteEntry[]
  onSseSend?: (send: SseFrameSender) => void
}

export async function withMobileApp(opts: MobileAppOptions, fn: (ctx: { container: HTMLElement }) => Promise<void>) {
  const { App } = await import('../../src/App.js')
  const { width = 390, height = 800, hash = '#/a/assistant', bootId = 'test-boot', conversations = [] } = opts
  const original = { width: window.innerWidth, height: window.innerHeight }
  const origHash = window.location.hash
  const { happyDOM } = window as Window & { happyDOM?: { setViewport?: (v: typeof original) => void } }
  happyDOM?.setViewport?.({ width, height })
  const media = mockMatchMedia(opts.matchMedia ?? (q => q.includes('max-width')), { innerWidth: width })
  window.history.replaceState(null, '', hash)
  resetStandbyDrafts()
  const fetchStub = stubFetchJson([
    { match: '/api/auth/status', respond: { configured: true, authenticated: true } },
    snapshotRoute({ bootId, conversations, ...opts.contributions }, opts.onSseSend),
    { match: '/api/profiles', respond: opts.profiles ?? [{ id: 'assistant', name: 'Assistant' }] },
    ...(opts.models === 'available' ? modelRoutes : opts.models === 'unconfigured' ? [] : [{ match: '/api/models', respond: { models: [], thinkingLevels: ['off'] } }]),
    ...(opts.extraRoutes ?? []),
    { match: '/api/actions', respond: () => jsonOk([], { headers: ACTION_CATALOG_HEADERS }) },
  ], { fallback: [] })
  try {
    await withMountedRoot(React.createElement(App, opts.appProps), fn)
  } finally {
    resetStandbyDrafts()
    fetchStub.restore()
    media.restore()
    happyDOM?.setViewport?.(original)
    window.history.replaceState(null, '', origHash || '#')
  }
}
