import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test, onTestFinished } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { patchSseClientTimings, resetSseClientTimings } from '../src/lib/live-state.js'
import { settle, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { jsonOk, stubFetch as installFetchStub } from './helpers/fetch-stub.js'
import { deferred, makeConversation, makeSnapshot } from './helpers/fixtures.js'
import { controlledEventStream, eventStreamResponse, hangingEventStream } from './helpers/sse-stream.js'
import { withLiveStore } from './helpers/live-store-harness.js'
import { clearWindowUiStateStorage } from './helpers/store.js'
import { createViewport } from './helpers/shell-viewport.js'
import type { HelmxStoreValue, ResolvedTarget } from '../src/lib/types.js'

const { App } = await import('../src/App.js')
const e = React.createElement
const encoder = new TextEncoder()

const CONV_ROOT = makeConversation(1, { profileId: 'coder', title: '根会话', cwd: '/root/code/helm', model: 'test/model', thinkingLevel: '', completionSeq: 1, createdAt: 1, updatedAt: 1 })
const snapshotOf = (conversations: Array<typeof CONV_ROOT>) => makeSnapshot({ bootId: 'test-boot', seq: 1, conversations })

function stubHomeFetch(opts: {
  snapshotPayload: object
  snapshotReady?: Promise<void>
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
      await opts.snapshotReady
      return new Response(hangingEventStream((send) => send(encoder.encode(`event: snapshot\ndata: ${JSON.stringify(opts.snapshotPayload)}\n\n`)), { signal: init?.signal }), { status: 200 })
    }
    if (path === '/api/profiles') return jsonOk(await profiles())
    if (path === '/api/models' || path.startsWith('/api/models?')) return jsonOk(await models())
    return jsonOk([])
  })
}

type Observed = Pick<HelmxStoreValue, 'authenticated' | 'profilesLoaded' | 'assetsLoaded' | 'sseConnected' | 'primaryTarget'> & { historyLength: number }
const allReady = (o: Observed) => o.authenticated && o.assetsLoaded && o.sseConnected

async function withProbeApp(fn: (ctx: { probe: () => Observed; openTarget: (t: ResolvedTarget) => void; waitFor: (p: (o: Observed) => boolean) => Promise<void> }) => Promise<void>) {
  let historyLength = window.history.length
  return withLiveStore(({ store }) => {
    const probe = () => ({ ...store(), historyLength })
    return fn({
      probe,
      openTarget: target => store().openTarget(target),
      waitFor: pred => waitForCondition(() => pred(probe()), 15_000, 15),
    })
  }, { onRender: () => { historyLength = window.history.length } })
}

function delayAssets(asset: 'profiles' | 'models') {
  const gate = deferred<void>()
  const restore = stubHomeFetch({
    snapshotPayload: snapshotOf([CONV_ROOT]),
    [asset + 'Response']: async () => {
      await gate.promise
      return asset === 'profiles' ? [{ id: 'assistant', name: 'Assistant' }] : []
    },
  })
  onTestFinished(() => { gate.resolve(); restore() })
  resetEmptyHash()
  return gate
}

function resetEmptyHash(): void {
  clearWindowUiStateStorage()
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
}

test.each([
  ['存在可见根会话', [CONV_ROOT]],
  ['无会话时使用助手角色', []],
])('空 Hash 首页落地（%s）：replace 落到对话空间个人助手且不新增历史项', async (_label, convs) => {
  const restore = stubHomeFetch({ snapshotPayload: snapshotOf(convs) })
  try {
    resetEmptyHash()
    const histBoot = window.history.length
    await withProbeApp(async (app) => {
      await app.waitFor(allReady)
      await app.waitFor((o) => o.primaryTarget.kind === 'agent')
      assert.ok(/^#\/a\/assistant\?draft=[a-f0-9]{32}$/.test(window.location.hash) && app.probe().historyLength === histBoot && window.history.length === histBoot)
    })
  } finally { restore() }
})

test.each(['#/', '#/assistant', '#/assistant?right=overview', '#/overview?right=assistant'])('从 %s 打开个人空间最近更新的助手会话及分屏，不增加历史', async (hash) => {
  const snapshot = snapshotOf([makeConversation(1, { inDefaultGroup: true }), makeConversation(2, { inDefaultGroup: true, updatedAt: 99 }), makeConversation(3, { updatedAt: 100 })])
  onTestFinished(stubHomeFetch({ snapshotPayload: snapshot }))
  resetEmptyHash()
  window.history.replaceState(null, '', hash)
  const history = window.history.length
  await withProbeApp(async app => {
    const expected = hash === '#/' ? '#/c/2' : hash.replace('assistant', hash.startsWith('#/overview') ? 'c%2F2' : 'c/2')
    await app.waitFor(allReady)
    await app.waitFor(() => window.location.hash === expected)
    assert.equal(window.history.length, history)
    assert.equal(app.probe().primaryTarget.kind, hash.startsWith('#/overview') ? 'overview' : 'conversation')
  })
})

test.each(['#/assistant?right=overview', '#/overview?right=assistant'])('无有效个人历史时 %s 归一为标准助手待命页', async hash => {
  onTestFinished(stubHomeFetch({ snapshotPayload: snapshotOf([CONV_ROOT]), profilesResponse: async () => [{ id: 'coder' }, { id: 'assistant' }] }))
  resetEmptyHash()
  window.history.replaceState(null, '', hash)
  const history = window.history.length
  await withProbeApp(async app => {
    await app.waitFor(allReady)
    assert.match(window.location.hash, hash.startsWith('#/overview') ? /^#\/overview\?right=a%2Fassistant%3Fdraft%3D[a-f0-9]{32}$/ : /^#\/a\/assistant\?draft=[a-f0-9]{32}&right=overview$/)
    assert.equal(window.history.length, history)
  })
})

test.each([[860, '#/overview'], [861, '#/c/2']])('裸根入口在 %i px 落到 %s 且不新增历史项', async (width, expected) => {
  const viewport = createViewport()
  viewport.set(width)
  onTestFinished(viewport.restore)
  onTestFinished(stubHomeFetch({ snapshotPayload: snapshotOf([makeConversation(2, { inDefaultGroup: true })]) }))
  resetEmptyHash()
  window.history.replaceState(null, '', '#/')
  const history = window.history.length
  await withProbeApp(async app => {
    await app.waitFor(allReady)
    await app.waitFor(() => window.location.hash === expected)
    assert.equal(window.history.length, history)
  })
})

test('移动端等待首个快照时刷新裸根，仍恢复最近的会话现场', async t => {
  const viewport = createViewport()
  viewport.set(390)
  t.onTestFinished(viewport.restore)
  const snapshotPayload = snapshotOf([CONV_ROOT])
  const restore = stubHomeFetch({ snapshotPayload })
  resetEmptyHash()
  window.history.replaceState(null, '', '#/c/1')
  try {
    await withProbeApp(async app => { await app.waitFor(allReady) })
  } finally { restore() }

  const gate = deferred<void>()
  t.onTestFinished(() => gate.resolve())
  t.onTestFinished(stubHomeFetch({ snapshotPayload, snapshotReady: gate.promise }))
  window.history.replaceState(null, '', '#/')
  await withProbeApp(async app => {
    await app.waitFor(o => o.authenticated && o.profilesLoaded)
    assert.equal(window.location.hash, '#/')
  })
  await withProbeApp(async app => {
    await app.waitFor(o => o.authenticated && o.profilesLoaded)
    await act(async () => gate.resolve())
    await app.waitFor(allReady)
    await app.waitFor(() => window.location.hash === '#/c/1')
  })
})

test('移动端无角色时裸根入口仍可打开会话总览', async () => {
  const viewport = createViewport()
  viewport.set(390)
  onTestFinished(viewport.restore)
  onTestFinished(stubHomeFetch({ snapshotPayload: snapshotOf([]), profilesResponse: async () => [] }))
  resetEmptyHash()
  await withProbeApp(async app => {
    await app.waitFor(allReady)
    await app.waitFor(o => o.primaryTarget.kind === 'overview' && window.location.hash === '#/overview')
  })
})

test('移动端显式主屏目标与弹窗深链入口均不触发首页落地', async (t) => {
  const viewport = createViewport()
  viewport.set(390)
  t.onTestFinished(viewport.restore)
  t.onTestFinished(stubHomeFetch({ snapshotPayload: snapshotOf([CONV_ROOT]) }))
  window.history.replaceState(null, '', '#/settings/profiles')
  await withProbeApp(async (app) => {
    await app.waitFor(allReady); await settle(25)
    assert.ok(app.probe().primaryTarget.kind === 'profiles' && window.location.hash === '#/settings/profiles')
  })

  window.history.replaceState(null, '', '#/?modal=artifact&id=abc')
  await withProbeApp(async (app) => {
    await app.waitFor(allReady); await settle(25)
    const params = new URLSearchParams(window.location.hash.split('?')[1] ?? '')
    assert.ok(app.probe().primaryTarget.kind === 'profiles' && params.get('modal') === 'artifact' && params.get('id') === 'abc' && window.location.hash !== '#/overview')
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
    assert.ok(app.probe().primaryTarget.kind === 'profiles' && window.history.length === histBoot)
  })

  t.onTestFinished(stubHomeFetch({ snapshotPayload: snapshotOf([CONV_ROOT]) }))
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

test('取消落地：就绪前已有导航优先；慢资产阻塞 assetsLoaded 时 profilesLoaded 就绪即完成落地', async () => {
  const profGate = delayAssets('profiles')
  await withProbeApp(async (app) => {
    await act(async () => { app.openTarget({ kind: 'models' }) })
    await app.waitFor((o) => o.primaryTarget.kind === 'models' && o.authenticated && o.sseConnected)
    await app.waitFor(() => window.location.hash === '#/settings/models')
    await act(async () => { profGate.resolve() })
    await app.waitFor(allReady); await settle(25)
    assert.ok(app.probe().primaryTarget.kind === 'models' && window.location.hash === '#/settings/models')
  })

  delayAssets('models')
  const histBoot = window.history.length
  await withProbeApp(async (app) => {
    await app.waitFor((o) => o.authenticated && o.profilesLoaded && o.sseConnected && o.primaryTarget.kind === 'agent')
    await settle(25)
    const cur = app.probe()
    assert.ok(cur.profilesLoaded && !cur.assetsLoaded && cur.primaryTarget.kind === 'agent' && /^#\/a\/assistant\?draft=[a-f0-9]{32}$/.test(window.location.hash) && cur.historyLength === histBoot)
  })
})

test('App 空 Hash 落地骨架屏不闪现 ProfileCenter、无角色揭开兜底、懒加载中心路由与连接横幅防抖', async (t) => {
  const profGate = delayAssets('profiles')
  let sawProfileCenter = false
  await withMountedRoot(e(App), async ({ host }) => {
    const obs = new MutationObserver(() => { if (host.textContent?.includes('Agent Profile Center')) sawProfileCenter = true })
    obs.observe(host, { childList: true, subtree: true, characterData: true })
    try {
      await waitForCondition(() => host.querySelector('.home-landing-skeleton') !== null, 10_000, 15)
      assert.equal(sawProfileCenter, false)
      await act(async () => { profGate.resolve() })
      await waitForCondition(() => host.querySelector('.agent-standby-pane') !== null, 10_000, 15)
      assert.ok(!sawProfileCenter && host.querySelector('.home-landing-skeleton') === null && /^#\/a\/assistant\?draft=[a-f0-9]{32}$/.test(window.location.hash))
    } finally { obs.disconnect() }
  })

  const r2 = stubHomeFetch({ snapshotPayload: snapshotOf([]), profilesResponse: async () => [] })
  t.onTestFinished(r2)
  resetEmptyHash()
  await withMountedRoot(e(App), async ({ host }) => {
    await waitForCondition(() => host.textContent?.includes('Agent Profile Center') === true, 10_000, 20)
    assert.ok(host.querySelector('.home-landing-skeleton') === null)
  })

  t.onTestFinished(stubHomeFetch({ snapshotPayload: snapshotOf([CONV_ROOT]) }))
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
      const stream = controlledEventStream(init?.signal)
      stream.send(`event: snapshot\ndata: ${JSON.stringify(snapshotOf([CONV_ROOT]))}\n\n`)
      closeStream = stream.end
      return eventStreamResponse(stream.stream)
    }
    if (path === '/api/profiles') return jsonOk([{ id: 'assistant', name: 'Assistant' }])
    return jsonOk([])
  })
  t.onTestFinished(() => { allowSecond = true; secondConnect.resolve(); resetSseClientTimings(); r4() })
  window.history.replaceState(null, '', '#/assistant')
  await withMountedRoot(e(App, { connectionBannerDelayMs: 80 }), async ({ host }) => {
    await waitForCondition(() => host.querySelector('.agent-standby-pane') !== null, 10_000, 10)
    assert.ok(host.querySelector('[data-notice="reconnecting"]') === null)
    await act(async () => { closeStream?.(); await new Promise((r) => setTimeout(r, 25)) })
    assert.ok(host.querySelector('[data-notice="reconnecting"]') === null)
    await waitForCondition(() => host.querySelector('[data-notice="reconnecting"]') !== null, 5_000, 15)
    await act(async () => { allowSecond = true; secondConnect.resolve() })
    await waitForCondition(() => host.querySelector('[data-notice="reconnecting"]') === null, 5_000, 10)
  })
})
