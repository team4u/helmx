/**
 * 空 Hash 首页落地（直进对话空间默认目标）——真实 HelmxStoreProvider + happy-dom + 真实 history。
 *
 * 契约（docs/conventions/web-navigation.md §2.0 首页落地）：
 * - 空 Hash（无显式主屏目标且无弹窗）进入不是导航意图：认证、会话快照与静态资产
 *   就绪后，主屏统一以 replace 落到对话空间缺省目标——存在未归档人类根会话时落到
 *   最新根会话所属角色的待命页 `#/a/<profileId>`，无会话时落到首个可用角色待命页——
 *   replace 不产生历史项，后退不回到角色中心；
 * - 数据就绪前位置被移动（用户点击 / 外部前进后退 / 程序导航）：既有意图优先，取消落地；
 * - 显式主屏目标或弹窗深链入口不触发落地；无任何可用角色时保持解析缺省（角色中心）。
 */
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

const CONV_ROOT = makeConversation(1, {
  title: '根会话',
  cwd: '/root/code/helm',
  model: 'test/model',
  thinkingLevel: '',
  completionSeq: 1,
  createdAt: 1,
  updatedAt: 1,
})

const snapshotOf = (conversations: Array<typeof CONV_ROOT>) =>
  makeSnapshot({ bootId: 'test-boot', seq: 1, conversations })

function stubHomeFetch(options: {
  snapshotPayload: object
  profilesResponse?: () => Promise<unknown>
  modelsResponse?: () => Promise<unknown>
  authResponse?: () => Promise<unknown>
}): () => void {
  const profilesResponse = options.profilesResponse ?? (async () => [{ id: 'assistant', name: 'Assistant' }])
  const modelsResponse = options.modelsResponse ?? (async () => [])
  const authResponse = options.authResponse ?? (async () => ({ configured: true, authenticated: true }))
  return installFetchStub(async (input, init) => {
    const path = String(input)
    if (path === '/api/auth/status') return jsonOk(await authResponse())
    if (path === '/api/events') {
      return new Response(
        hangingEventStream(
          (send) => send(encoder.encode(`event: snapshot\ndata: ${JSON.stringify(options.snapshotPayload)}\n\n`)),
          { signal: init?.signal },
        ),
        { status: 200 },
      )
    }
    if (path === '/api/profiles') return jsonOk(await profilesResponse())
    if (path === '/api/models' || path.startsWith('/api/models?')) return jsonOk(await modelsResponse())
    return jsonOk([])
  })
}

interface Observed {
  target: string
  authenticated: boolean
  profilesLoaded: boolean
  assetsLoaded: boolean
  sseConnected: boolean
  historyLength: number
}

function describeTarget(target: ResolvedTarget): string {
  switch (target.kind) {
    case 'conversation': return `c/${target.conversationId}`
    case 'agent': return `a/${target.profileId}`
    case 'screen': return `views/${target.pluginId}/${target.screenId}`
    case 'overview': return 'overview'
    case 'profiles': return target.profileId !== undefined ? `settings/profiles/${target.profileId}` : 'settings/profiles'
    case 'models': return target.providerId !== undefined ? `settings/models/${target.providerId}` : 'settings/models'
    case 'skills': return target.skillId !== undefined ? `settings/skills/${target.skillId}` : 'settings/skills'
    case 'nodes': return target.nodeId !== undefined ? `settings/nodes/${target.nodeId}` : 'settings/nodes'
    case 'plugins': return target.pluginId !== undefined ? `settings/plugins/${target.pluginId}` : 'settings/plugins'
  }
}

const allReady = (o: Observed): boolean => o.authenticated && o.assetsLoaded && o.sseConnected

async function withProbeApp(
  fn: (ctx: {
    probe: () => Observed
    openTarget: (target: ResolvedTarget) => void
    waitFor: (pred: (o: Observed) => boolean) => Promise<void>
  }) => Promise<void>,
): Promise<void> {
  let observed: Observed = {
    target: '',
    authenticated: false,
    profilesLoaded: false,
    assetsLoaded: false,
    sseConnected: false,
    historyLength: 0,
  }
  let openTargetFn!: (target: ResolvedTarget) => void

  function ProbeApp(): React.ReactNode {
    const store = useHelmxStore()
    observed = {
      target: describeTarget(store.primaryTarget),
      authenticated: store.authenticated,
      profilesLoaded: store.profilesLoaded,
      assetsLoaded: store.assetsLoaded,
      sseConnected: store.sseConnected,
      historyLength: window.history.length,
    }
    openTargetFn = (target) => store.openTarget(target)
    return e('div', { 'data-probe': 'root' })
  }

  const mounted = await mountDomRoot(e(HelmxStoreProvider, null, e(ProbeApp)))
  try {
    await fn({
      probe: () => observed,
      openTarget: (target) => openTargetFn(target),
      waitFor: (pred) => waitForCondition(() => pred(observed), 15_000, 15),
    })
  } finally {
    mounted.unmount()
  }
}

function resetEmptyHash(): void {
  clearWindowUiStateStorage()
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
}

test('空 Hash 首页落地：存在可见根会话时仍统一以 replace 落到对话空间默认角色待命页', async (t) => {
  t.onTestFinished(stubHomeFetch({ snapshotPayload: snapshotOf([CONV_ROOT]) }))
  resetEmptyHash()
  const historyLengthAtBoot = window.history.length
  await withProbeApp(async (app) => {
    await app.waitFor(allReady)
    await app.waitFor((o) => o.target === 'a/assistant')
    const current = app.probe()
    assert.equal(current.target, 'a/assistant')
    assert.equal(window.location.hash, '#/a/assistant')
    assert.equal(current.historyLength, historyLengthAtBoot)
    assert.equal(window.history.length, historyLengthAtBoot)
  })
})

test('空 Hash 首页落地：无会话时落到首个可用角色', async (t) => {
  t.onTestFinished(stubHomeFetch({ snapshotPayload: snapshotOf([]) }))
  resetEmptyHash()
  await withProbeApp(async (app) => {
    await app.waitFor(allReady)
    await app.waitFor((o) => o.target === 'a/assistant')
    assert.equal(app.probe().target, 'a/assistant')
    assert.equal(window.location.hash, '#/a/assistant')
  })
})

test('显式主屏目标不触发落地：保持角色中心与原 URL', async (t) => {
  t.onTestFinished(stubHomeFetch({ snapshotPayload: snapshotOf([CONV_ROOT]) }))
  window.history.replaceState(null, '', '#/settings/profiles')
  await withProbeApp(async (app) => {
    await app.waitFor(allReady)
    await settle(25)
    assert.equal(app.probe().target, 'settings/profiles')
    assert.equal(window.location.hash, '#/settings/profiles')
  })
})

test('地址栏写回只在认证后发生：认证前非规范深链原样保留，认证后 replace 规范化且不新增历史项', async (t) => {
  const authGate = deferred<unknown>()
  t.onTestFinished(stubHomeFetch({ snapshotPayload: snapshotOf([CONV_ROOT]), authResponse: () => authGate.promise }))
  window.history.replaceState(null, '', '#/settings/profiles/')
  const historyLengthAtBoot = window.history.length
  await withProbeApp(async (app) => {
    await settle(25)
    assert.equal(app.probe().authenticated, false)
    assert.equal(window.location.hash, '#/settings/profiles/')
    await act(async () => {
      authGate.resolve({ configured: true, authenticated: true })
    })
    await app.waitFor(allReady)
    await app.waitFor(() => window.location.hash === '#/settings/profiles')
    assert.equal(app.probe().target, 'settings/profiles')
    assert.equal(window.history.length, historyLengthAtBoot)
  })
})

test('登出（helmx:unauthorized）把地址栏复位到角色中心且不新增历史项，之后不再写回', async (t) => {
  t.onTestFinished(stubHomeFetch({ snapshotPayload: snapshotOf([CONV_ROOT]) }))
  window.history.replaceState(null, '', '#/c/1')
  await withProbeApp(async (app) => {
    await app.waitFor(allReady)
    await settle(25)
    assert.equal(window.location.hash, '#/c/1')
    const historyLengthBeforeLogout = window.history.length
    await act(async () => {
      window.dispatchEvent(new Event('helmx:unauthorized'))
    })
    await settle(25)
    assert.equal(app.probe().authenticated, false)
    assert.equal(window.location.hash, '#/settings/profiles')
    assert.equal(window.history.length, historyLengthBeforeLogout)
  })
})

test('取消落地：就绪前已有导航则以既有意图优先，不再落地', async (t) => {
  const gate = deferred<void>()
  const restore = stubHomeFetch({
    snapshotPayload: snapshotOf([CONV_ROOT]),
    profilesResponse: async () => {
      await gate.promise
      return [{ id: 'assistant', name: 'Assistant' }]
    },
  })
  t.onTestFinished(() => {
    gate.resolve()
    restore()
  })
  resetEmptyHash()
  await withProbeApp(async (app) => {
    await act(async () => {
      app.openTarget({ kind: 'models' })
    })
    await app.waitFor((o) => o.target === 'settings/models')
    await app.waitFor((o) => o.authenticated && o.sseConnected)
    await app.waitFor(() => window.location.hash === '#/settings/models')
    await act(async () => {
      gate.resolve()
    })
    await app.waitFor(allReady)
    await settle(25)
    assert.equal(app.probe().target, 'settings/models')
    assert.equal(window.location.hash, '#/settings/models')
  })
})

test('弹窗深链入口不落地：无显式主屏目标但有弹窗时主屏保持角色中心', async (t) => {
  t.onTestFinished(stubHomeFetch({ snapshotPayload: snapshotOf([CONV_ROOT]) }))
  window.history.replaceState(null, '', '#/?modal=artifact&id=abc')
  await withProbeApp(async (app) => {
    await app.waitFor(allReady)
    await settle(25)
    assert.equal(app.probe().target, 'settings/profiles')
    const params = new URLSearchParams(window.location.hash.split('?')[1] ?? '')
    assert.equal(params.get('modal'), 'artifact')
    assert.equal(params.get('id'), 'abc')
    assert.notEqual(window.location.hash, '#/overview')
  })
})

test('App 空 Hash 落地期渲染 .home-landing-skeleton，绝不闪现 ProfileCenter 后再跳走', async (t) => {
  const profilesGate = deferred<void>()
  const restore = stubHomeFetch({
    snapshotPayload: snapshotOf([CONV_ROOT]),
    profilesResponse: async () => {
      await profilesGate.promise
      return [{ id: 'assistant', name: 'Assistant' }]
    },
  })
  t.onTestFinished(() => {
    profilesGate.resolve()
    restore()
  })
  resetEmptyHash()

  let sawProfileCenter = false
  let observer: MutationObserver | undefined
  await withMountedRoot(e(App), async ({ host }) => {
    observer = new MutationObserver(() => {
      if (host.textContent?.includes('Agent Profile Center')) sawProfileCenter = true
    })
    observer.observe(host, { childList: true, subtree: true, characterData: true })
    try {
      await waitForCondition(() => host.querySelector('.home-landing-skeleton') !== null, 10_000, 15)
      assert.equal(sawProfileCenter, false, '落地等待期绝不闪现 ProfileCenter')

      await act(async () => {
        profilesGate.resolve()
      })
      await waitForCondition(() => host.querySelector('.agent-standby-pane') !== null, 10_000, 15)
      assert.equal(sawProfileCenter, false, '全程未瞬时挂载 ProfileCenter')
      assert.ok(host.querySelector('.home-landing-skeleton') === null)
      assert.equal(window.location.hash, '#/a/assistant')
    } finally {
      observer.disconnect()
    }
  })
})

test('App 空 Hash 且无任何角色/会话时：就绪后揭开 ProfileCenter 兜底（不永久卡在骨架屏）', async (t) => {
  t.onTestFinished(stubHomeFetch({ snapshotPayload: snapshotOf([]), profilesResponse: async () => [] }))
  resetEmptyHash()
  await withMountedRoot(e(App), async ({ host }) => {
    await waitForCondition(() => host.textContent?.includes('Agent Profile Center') === true, 10_000, 20)
    assert.ok(host.querySelector('.home-landing-skeleton') === null)
  })
})

test('App 连接横幅防抖：1500ms 内闪断不出现，断线持续 >=1500ms 才浮现，重连即消', async (t) => {
  patchSseClientTimings({ reconnectBaseMs: 15, reconnectCapMs: 40, reconnectJitterMs: 0 })
  let sendEventsCount = 0
  let closeStream: (() => void) | undefined
  const secondConnect = deferred<void>()
  let allowSecondConnect = false

  const restore = installFetchStub(async (input, init) => {
    const path = String(input)
    if (path === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
    if (path.startsWith('/api/events')) {
      sendEventsCount += 1
      if (sendEventsCount === 2 && !allowSecondConnect) await secondConnect.promise
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(`event: snapshot\ndata: ${JSON.stringify(snapshotOf([CONV_ROOT]))}\n\n`))
            closeStream = () => {
              try {
                controller.close()
              } catch {
                // noop
              }
            }
            init?.signal?.addEventListener('abort', () => closeStream?.(), { once: true })
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    }
    if (path === '/api/profiles') return jsonOk([{ id: 'assistant', name: 'Assistant' }])
    return jsonOk([])
  })
  t.onTestFinished(() => {
    allowSecondConnect = true
    secondConnect.resolve()
    resetSseClientTimings()
    restore()
  })

  window.history.replaceState(null, '', '#/a/assistant')
  await withMountedRoot(e(App, { connectionBannerDelayMs: 80 }), async ({ host }) => {
    await waitForCondition(() => host.querySelector('.agent-standby-pane') !== null, 10_000, 10)
    assert.ok(host.querySelector('.connection-banner') === null)

    await act(async () => {
      closeStream?.()
      await new Promise((r) => setTimeout(r, 25))
    })
    assert.ok(host.querySelector('.connection-banner') === null, '短断线不闪现重连横幅')

    await waitForCondition(() => host.querySelector('.connection-banner') !== null, 5_000, 15)

    await act(async () => {
      allowSecondConnect = true
      secondConnect.resolve()
    })
    await waitForCondition(() => host.querySelector('.connection-banner') === null, 5_000, 10)
  })
})

test('App 懒加载中心路由（#/settings/models）：Suspense 后渲染 ModelCenter', async (t) => {
  t.onTestFinished(stubHomeFetch({ snapshotPayload: snapshotOf([CONV_ROOT]) }))
  window.history.replaceState(null, '', '#/settings/models')
  await withMountedRoot(e(App), async ({ host }) => {
    await waitForCondition(() => host.textContent?.includes('Models & Credentials Center') === true, 10_000, 20)
  })
})

test('慢资产接口阻塞 assetsLoaded 时，只要 profilesLoaded 就绪即立即完成首页落地', async (t) => {
  const modelsGate = deferred<void>()
  const restore = stubHomeFetch({
    snapshotPayload: snapshotOf([CONV_ROOT]),
    modelsResponse: async () => {
      await modelsGate.promise
      return []
    },
  })
  t.onTestFinished(() => {
    modelsGate.resolve()
    restore()
  })
  resetEmptyHash()
  const historyLengthAtBoot = window.history.length
  await withProbeApp(async (app) => {
    await app.waitFor((o) => o.authenticated && o.profilesLoaded && o.sseConnected)
    await app.waitFor((o) => o.target === 'a/assistant')
    await settle(25)
    const current = app.probe()
    assert.equal(current.profilesLoaded, true)
    assert.equal(current.assetsLoaded, false)
    assert.equal(current.target, 'a/assistant')
    assert.equal(window.location.hash, '#/a/assistant')
    assert.equal(current.historyLength, historyLengthAtBoot)
  })
})
