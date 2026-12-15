import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { HelmxStoreProvider } from '../src/lib/HelmxStoreProvider.js'
import { patchSseClientTimings, resetSseClientTimings } from '../src/lib/live-state.js'
import { useHelmxStore } from '../src/lib/store-context.js'
import { mountDomRoot, settle, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { jsonOk, stubFetch as installFetchStub } from './helpers/fetch-stub.js'
import { deferred, makeConversation, makeSnapshot } from './helpers/fixtures.js'
import { hangingEventStream } from './helpers/sse-stream.js'
import { clearWindowUiStateStorage } from './helpers/store.js'
import type { ResolvedTarget } from '../src/lib/types.js'

const { App } = await import('../src/App.js')
const e = React.createElement
const encoder = new TextEncoder()

const CONV_ROOT = makeConversation(1, { title: '根会话', cwd: '/root/code/helm', model: 'test/model', thinkingLevel: '', completionSeq: 1, createdAt: 1, updatedAt: 1 })
const snapshotOf = (conversations: Array<typeof CONV_ROOT>) => makeSnapshot({ bootId: 'test-boot', seq: 1, conversations })

function stubHomeFetch(opts: {
  snapshotPayload: object
  profilesResponse?: () => Promise<unknown>
  modelsResponse?: () => Promise<unknown>
  authResponse?: () => Promise<unknown>
}): () => void {
  const profiles = opts.profilesResponse ?? (async () => [{ id: 'assistant', name: 'Assistant' }])
  const models = opts.modelsResponse ?? (async () => [])
  const auth = opts.authResponse ?? (async () => ({ configured: true, authenticated: true }))
  return installFetchStub(async (input, init) => {
    const path = String(input)
    if (path === '/api/auth/status') return jsonOk(await auth())
    if (path === '/api/events') {
      return new Response(hangingEventStream((send) => send(encoder.encode(`event: snapshot\ndata: ${JSON.stringify(opts.snapshotPayload)}\n\n`)), { signal: init?.signal }), { status: 200 })
    }
    if (path === '/api/profiles') return jsonOk(await profiles())
    if (path === '/api/models' || path.startsWith('/api/models?')) return jsonOk(await models())
    return jsonOk([])
  })
}

interface Observed { target: string; authenticated: boolean; profilesLoaded: boolean; assetsLoaded: boolean; sseConnected: boolean; historyLength: number }

function describeTarget(t: ResolvedTarget): string {
  switch (t.kind) {
    case 'conversation': return `c/${t.conversationId}`
    case 'agent': return `a/${t.profileId}`
    case 'screen': return `views/${t.pluginId}/${t.screenId}`
    case 'overview': return 'overview'
    case 'profiles': return t.profileId ? `settings/profiles/${t.profileId}` : 'settings/profiles'
    case 'models': return t.providerId ? `settings/models/${t.providerId}` : 'settings/models'
    case 'skills': return t.skillId ? `settings/skills/${t.skillId}` : 'settings/skills'
    case 'nodes': return t.nodeId ? `settings/nodes/${t.nodeId}` : 'settings/nodes'
    case 'plugins': return t.pluginId ? `settings/plugins/${t.pluginId}` : 'settings/plugins'
  }
}

const allReady = (o: Observed) => o.authenticated && o.assetsLoaded && o.sseConnected

async function withProbeApp(fn: (ctx: { probe: () => Observed; openTarget: (t: ResolvedTarget) => void; waitFor: (p: (o: Observed) => boolean) => Promise<void> }) => Promise<void>): Promise<void> {
  let observed: Observed = { target: '', authenticated: false, profilesLoaded: false, assetsLoaded: false, sseConnected: false, historyLength: 0 }
  let openTargetFn!: (t: ResolvedTarget) => void
  function ProbeApp(): React.ReactNode {
    const s = useHelmxStore()
    observed = { target: describeTarget(s.primaryTarget), authenticated: s.authenticated, profilesLoaded: s.profilesLoaded, assetsLoaded: s.assetsLoaded, sseConnected: s.sseConnected, historyLength: window.history.length }
    openTargetFn = (t) => s.openTarget(t)
    return e('div', { 'data-probe': 'root' })
  }
  const mounted = await mountDomRoot(e(HelmxStoreProvider, null, e(ProbeApp)))
  try {
    await fn({ probe: () => observed, openTarget: (t) => openTargetFn(t), waitFor: (p) => waitForCondition(() => p(observed), 15_000, 15) })
  } finally { mounted.unmount() }
}

function resetEmptyHash(): void {
  clearWindowUiStateStorage()
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
}

test.each([
  ['存在可见根会话', [CONV_ROOT]],
  ['无会话时落到首个可用角色', []],
])('空 Hash 首页落地（%s）：replace 落到对话空间默认角色待命页且不新增历史项', async (_label, convs) => {
  const restore = stubHomeFetch({ snapshotPayload: snapshotOf(convs) })
  try {
    resetEmptyHash()
    const histBoot = window.history.length
    await withProbeApp(async (app) => {
      await app.waitFor(allReady)
      await app.waitFor((o) => o.target === 'a/assistant')
      assert.ok(app.probe().target === 'a/assistant' && window.location.hash === '#/a/assistant' && app.probe().historyLength === histBoot && window.history.length === histBoot)
    })
  } finally { restore() }
})

test('显式主屏目标与弹窗深链入口均不触发首页落地', async (t) => {
  t.onTestFinished(stubHomeFetch({ snapshotPayload: snapshotOf([CONV_ROOT]) }))
  window.history.replaceState(null, '', '#/settings/profiles')
  await withProbeApp(async (app) => {
    await app.waitFor(allReady); await settle(25)
    assert.ok(app.probe().target === 'settings/profiles' && window.location.hash === '#/settings/profiles')
  })

  window.history.replaceState(null, '', '#/?modal=artifact&id=abc')
  await withProbeApp(async (app) => {
    await app.waitFor(allReady); await settle(25)
    const params = new URLSearchParams(window.location.hash.split('?')[1] ?? '')
    assert.ok(app.probe().target === 'settings/profiles' && params.get('modal') === 'artifact' && params.get('id') === 'abc' && window.location.hash !== '#/overview')
  })
})

test('地址栏写回只在认证后发生；登出复位到角色中心且不新增历史项', async (t) => {
  const authGate = deferred<unknown>()
  t.onTestFinished(stubHomeFetch({ snapshotPayload: snapshotOf([CONV_ROOT]), authResponse: () => authGate.promise }))
  window.history.replaceState(null, '', '#/settings/profiles/')
  const histBoot = window.history.length
  await withProbeApp(async (app) => {
    await settle(25)
    assert.ok(!app.probe().authenticated && window.location.hash === '#/settings/profiles/')
    await act(async () => { authGate.resolve({ configured: true, authenticated: true }) })
    await app.waitFor(allReady)
    await app.waitFor(() => window.location.hash === '#/settings/profiles')
    assert.ok(app.probe().target === 'settings/profiles' && window.history.length === histBoot)
  })

  const restore2 = stubHomeFetch({ snapshotPayload: snapshotOf([CONV_ROOT]) })
  t.onTestFinished(restore2)
  window.history.replaceState(null, '', '#/c/1')
  await withProbeApp(async (app) => {
    await app.waitFor(allReady); await settle(25)
    assert.equal(window.location.hash, '#/c/1')
    const histBefore = window.history.length
    await act(async () => { window.dispatchEvent(new Event('helmx:unauthorized')) })
    await settle(25)
    assert.equal(app.probe().authenticated, false)
    assert.equal(window.location.hash, '#/settings/profiles')
    assert.equal(window.history.length, histBefore)
  })
})

test('取消落地：就绪前已有导航优先；慢资产阻塞 assetsLoaded 时 profilesLoaded 就绪即完成落地', async (t) => {
  const profGate = deferred<void>()
  const r1 = stubHomeFetch({ snapshotPayload: snapshotOf([CONV_ROOT]), profilesResponse: async () => { await profGate.promise; return [{ id: 'assistant', name: 'Assistant' }] } })
  t.onTestFinished(() => { profGate.resolve(); r1() })
  resetEmptyHash()
  await withProbeApp(async (app) => {
    await act(async () => { app.openTarget({ kind: 'models' }) })
    await app.waitFor((o) => o.target === 'settings/models' && o.authenticated && o.sseConnected)
    await app.waitFor(() => window.location.hash === '#/settings/models')
    await act(async () => { profGate.resolve() })
    await app.waitFor(allReady); await settle(25)
    assert.ok(app.probe().target === 'settings/models' && window.location.hash === '#/settings/models')
  })

  const modelsGate = deferred<void>()
  const r2 = stubHomeFetch({ snapshotPayload: snapshotOf([CONV_ROOT]), modelsResponse: async () => { await modelsGate.promise; return [] } })
  t.onTestFinished(() => { modelsGate.resolve(); r2() })
  resetEmptyHash()
  const histBoot = window.history.length
  await withProbeApp(async (app) => {
    await app.waitFor((o) => o.authenticated && o.profilesLoaded && o.sseConnected && o.target === 'a/assistant')
    await settle(25)
    const cur = app.probe()
    assert.ok(cur.profilesLoaded && !cur.assetsLoaded && cur.target === 'a/assistant' && window.location.hash === '#/a/assistant' && cur.historyLength === histBoot)
  })
})

test('App 空 Hash 落地骨架屏不闪现 ProfileCenter、无角色揭开兜底、懒加载中心路由与连接横幅防抖', async (t) => {
  const profGate = deferred<void>()
  const r1 = stubHomeFetch({ snapshotPayload: snapshotOf([CONV_ROOT]), profilesResponse: async () => { await profGate.promise; return [{ id: 'assistant', name: 'Assistant' }] } })
  t.onTestFinished(() => { profGate.resolve(); r1() })
  resetEmptyHash()
  let sawProfileCenter = false
  await withMountedRoot(e(App), async ({ host }) => {
    const obs = new MutationObserver(() => { if (host.textContent?.includes('Agent Profile Center')) sawProfileCenter = true })
    obs.observe(host, { childList: true, subtree: true, characterData: true })
    try {
      await waitForCondition(() => host.querySelector('.home-landing-skeleton') !== null, 10_000, 15)
      assert.equal(sawProfileCenter, false)
      await act(async () => { profGate.resolve() })
      await waitForCondition(() => host.querySelector('.agent-standby-pane') !== null, 10_000, 15)
      assert.ok(!sawProfileCenter && host.querySelector('.home-landing-skeleton') === null && window.location.hash === '#/a/assistant')
    } finally { obs.disconnect() }
  })

  const r2 = stubHomeFetch({ snapshotPayload: snapshotOf([]), profilesResponse: async () => [] })
  t.onTestFinished(r2)
  resetEmptyHash()
  await withMountedRoot(e(App), async ({ host }) => {
    await waitForCondition(() => host.textContent?.includes('Agent Profile Center') === true, 10_000, 20)
    assert.ok(host.querySelector('.home-landing-skeleton') === null)
  })

  const r3 = stubHomeFetch({ snapshotPayload: snapshotOf([CONV_ROOT]) })
  t.onTestFinished(r3)
  window.history.replaceState(null, '', '#/settings/models')
  await withMountedRoot(e(App), async ({ host }) => {
    await waitForCondition(() => host.textContent?.includes('Models & Credentials Center') === true, 10_000, 20)
  })

  patchSseClientTimings({ reconnectBaseMs: 15, reconnectCapMs: 40, reconnectJitterMs: 0 })
  let sendCount = 0, closeStream: (() => void) | undefined, allowSecond = false
  const secondConnect = deferred<void>()
  const r4 = installFetchStub(async (input, init) => {
    const path = String(input)
    if (path === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
    if (path.startsWith('/api/events')) {
      sendCount += 1
      if (sendCount === 2 && !allowSecond) await secondConnect.promise
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`event: snapshot\ndata: ${JSON.stringify(snapshotOf([CONV_ROOT]))}\n\n`))
          closeStream = () => { try { controller.close() } catch { /* noop */ } }
          init?.signal?.addEventListener('abort', () => closeStream?.(), { once: true })
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (path === '/api/profiles') return jsonOk([{ id: 'assistant', name: 'Assistant' }])
    return jsonOk([])
  })
  t.onTestFinished(() => { allowSecond = true; secondConnect.resolve(); resetSseClientTimings(); r4() })
  window.history.replaceState(null, '', '#/a/assistant')
  await withMountedRoot(e(App, { connectionBannerDelayMs: 80 }), async ({ host }) => {
    await waitForCondition(() => host.querySelector('.agent-standby-pane') !== null, 10_000, 10)
    assert.ok(host.querySelector('.connection-banner') === null)
    await act(async () => { closeStream?.(); await new Promise((r) => setTimeout(r, 25)) })
    assert.ok(host.querySelector('.connection-banner') === null)
    await waitForCondition(() => host.querySelector('.connection-banner') !== null, 5_000, 15)
    await act(async () => { allowSecond = true; secondConnect.resolve() })
    await waitForCondition(() => host.querySelector('.connection-banner') === null, 5_000, 10)
  })
})
