/**
 * HubUpdateCard：仅在有就绪更新时渲染；apply 走 /api/hub-update/*；hub_busy 展示计数并
 * 提供强制路径；202 后进入切换中并在新版本上线后提示刷新。DOM 行为断言（不锁 CSS）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { actClick, buttonByText, ensureHappyDom, mountDomRoot, waitForCondition } from './helpers/dom-harness.js'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { makeSnapshot } from './helpers/fixtures.js'
import { hangingEventStream } from './helpers/sse-stream.js'
import { HelmxExternalStoreContext, makeTestStore } from './helpers/store.js'

ensureHappyDom()

const { HubUpdateCard } = await import('../src/shell/HubUpdateCard.js')
const { HubUpgradedNotice } = await import('../src/shell/HubUpgradedNotice.js')
const { HubChangelogModal } = await import('../src/modals/HubChangelogModal.js')
const { Sidebar } = await import('../src/shell/Sidebar.js')
const { createVersionBannerBus, VersionBannerContext } = await import('../src/shell/version-banner-bus.js')
const { App } = await import('../src/App.js')

const e = React.createElement

interface FetchLog {
  method: string
  path: string
  body?: Record<string, unknown>
}

const statusPayload = (
  currentVersion: string,
  readyVersion: string | null,
  extra: Record<string, unknown> = {},
) => ({
  active: true,
  currentVersion,
  readyVersion,
  lastError: null,
  blocked: null,
  ...extra,
})

function stubHubFetch(
  responses: Array<{ match: (log: FetchLog) => boolean; status: number; body: unknown }>,
) {
  const calls: FetchLog[] = []
  const restore = stubFetch(async (input, init) => {
    const path = String(input)
    const body = init?.body !== undefined ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
    const log: FetchLog = { method: init?.method ?? 'GET', path, body }
    calls.push(log)
    const hit = responses.find((r) => r.match(log))
    return jsonOk(hit?.body ?? {}, hit?.status ?? 200)
  })
  return {
    calls,
    restore,
    replace(matcher: { match: (log: FetchLog) => boolean; status: number; body: unknown }): void {
      responses[0] = matcher
    },
  }
}

async function renderCard(props: React.ComponentProps<typeof HubUpdateCard> = { pollMs: 20 }) {
  const mounted = await mountDomRoot(e(HubUpdateCard, props))
  return {
    container: mounted.host,
    rerender: () => mounted.rerender(e(HubUpdateCard, props)),
    unmount: mounted.unmount,
  }
}

test('HubUpdateCard stays absent without a staged update and renders the ready line when one exists', async (t) => {
  const env = stubHubFetch([
    { match: (l) => l.path === '/api/hub-update/status', status: 200, body: statusPayload('1.0.0', null) },
  ])
  t.onTestFinished(env.restore)

  const { container, rerender, unmount } = await renderCard()
  t.onTestFinished(unmount)
  assert.ok(container.firstElementChild === null, 'no ready update -> nothing rendered')

  env.replace({
    match: (l) => l.path === '/api/hub-update/status',
    status: 200,
    body: statusPayload('1.0.0', '1.1.0'),
  })
  await waitForCondition(() => container.querySelector('.hub-update-card') !== null)
  await rerender()
  const card = container.querySelector('.hub-update-card')!
  assert.match(card.textContent ?? '', /1\.0\.0 -> 1\.1\.0/)
  const action = card.querySelector<HTMLButtonElement>('.hub-update-card-action')!
  assert.match(action.textContent ?? '', /Switch now|立即切换/)
})

test('apply posts to /api/hub-update/apply and hub_busy surfaces counts with a force path', async (t) => {
  const env = stubHubFetch([
    { match: (l) => l.path === '/api/hub-update/status', status: 200, body: statusPayload('1.0.0', '1.1.0') },
    {
      match: (l) => l.path === '/api/hub-update/apply' && l.body?.force !== true,
      status: 409,
      body: { error: { code: 'hub_busy', message: 'busy', details: { counts: { activeConversations: 2 } } } },
    },
    {
      match: (l) => l.path === '/api/hub-update/apply' && l.body?.force === true,
      status: 202,
      body: { ok: true, switching: true, targetVersion: '1.1.0', handoffPid: 11 },
    },
  ])
  t.onTestFinished(env.restore)

  const { container, rerender, unmount } = await renderCard()
  t.onTestFinished(unmount)
  const apply = container.querySelector<HTMLButtonElement>('.hub-update-card .hub-update-card-action')!
  await actClick(apply)
  await rerender()

  const busy = container.querySelector('.hub-update-card-busy')!
  assert.ok(busy !== null)
  assert.match(busy.textContent ?? '', /activeConversations=2/)
  const force = container.querySelector<HTMLButtonElement>('.hub-update-card-action')!
  assert.match(force.textContent ?? '', /Switch anyway|仍要切换/)

  await actClick(force)
  await rerender()
  const applied = env.calls.filter((c) => c.path === '/api/hub-update/apply')
  assert.equal(applied.length, 2)
  assert.deepEqual(applied[1]!.body, { force: true })
  assert.ok(container.querySelector('.hub-update-card-switching') !== null)
})

test('HubUpgradedNotice appears once per version and opens the sliced changelog', async (t) => {
  let statusBody: Record<string, unknown> = {
    currentVersion: '0.1.2',
    upgradedFrom: '0.1.1',
    changelogAvailable: true,
  }
  const restore = stubFetch(async (input) =>
    jsonOk(String(input) === '/api/hub-update/status' ? statusBody : {}),
  )
  const storage = globalThis.localStorage
  t.onTestFinished(() => {
    restore()
    storage?.removeItem('helmx:hub-changelog-seen')
  })

  const store = makeTestStore()
  const element = () => e(HelmxExternalStoreContext.Provider, { value: store }, e(HubUpgradedNotice, { pollMs: 20 }))
  const mounted = await mountDomRoot(element())
  t.onTestFinished(mounted.unmount)

  const notice = mounted.host.querySelector<HTMLElement>('.hub-upgraded-notice')!
  assert.ok(notice !== null)
  assert.match(notice.textContent ?? '', /v0\.1\.1 更新到 v0\.1\.2|v0\.1\.1 to v0\.1\.2/)
  const view = buttonByText(notice, /查看更新内容|What's changed/)!
  assert.ok(view !== undefined)
  await actClick(view)
  assert.equal(storage?.getItem('helmx:hub-changelog-seen') ?? null, '0.1.2')

  await mounted.rerender(element())
  assert.ok(mounted.host.querySelector('.hub-upgraded-notice') === null)

  statusBody = { currentVersion: '0.1.3', upgradedFrom: '0.1.2', changelogAvailable: false }
  await waitForCondition(() => mounted.host.querySelector('.hub-upgraded-notice') !== null)
  await mounted.rerender(element())
  const next = mounted.host.querySelector<HTMLElement>('.hub-upgraded-notice')!
  assert.equal(next.querySelectorAll('button').length, 1)
})

test('HubChangelogModal renders sliced sections and honest absent states', async (t) => {
  const calls: string[] = []
  let changelogBody: unknown = {
    available: true,
    version: '0.1.2',
    from: '0.1.1',
    fromMatched: true,
    sections: [
      { version: '0.1.2', date: '2026-11-22', markdown: '- feat(web): changelog 界面' },
      { version: '0.1.1', date: '2026-11-19', markdown: '- ci(release): Trusted Publishing' },
    ],
  }
  t.onTestFinished(
    stubFetch(async (input) => {
      const path = String(input)
      calls.push(path)
      return jsonOk(path.startsWith('/api/hub-update/changelog') ? changelogBody : {})
    }),
  )

  const store = makeTestStore()
  const mounted = await mountDomRoot(
    e(HelmxExternalStoreContext.Provider, { value: store },
      e(HubChangelogModal, { from: '0.1.1', onClose: () => {}, inline: true })),
  )
  t.onTestFinished(mounted.unmount)

  assert.deepEqual(calls, ['/api/hub-update/changelog?from=0.1.1'])
  await waitForCondition(() => mounted.host.querySelector('.hub-changelog-version') !== null)
  assert.ok(mounted.host.querySelector('.hub-changelog-modal') !== null)
  assert.deepEqual(
    [...mounted.host.querySelectorAll('.hub-changelog-version')].map((el) => el.textContent),
    ['v0.1.2', 'v0.1.1'],
  )
  assert.match(mounted.host.textContent ?? '', /0\.1\.1 以来 · 2 个版本|2 versions/)
  assert.match(mounted.host.textContent ?? '', /changelog 界面/)

  changelogBody = { available: false, version: '0.1.2' }
  const absentMounted = await mountDomRoot(
    e(HelmxExternalStoreContext.Provider, { value: store }, e(HubChangelogModal, { onClose: () => {}, inline: true })),
  )
  t.onTestFinished(absentMounted.unmount)
  await waitForCondition(() => /未随附变更日志|did not ship a changelog/.test(absentMounted.host.textContent ?? ''))
})

test('sidebar footer carries the changelog entry', async (t) => {
  const store = makeTestStore()
  const mounted = await mountDomRoot(e(HelmxExternalStoreContext.Provider, { value: store }, e(Sidebar)))
  t.onTestFinished(mounted.unmount)
  const railButton = mounted.host.querySelector<HTMLElement>('.sidebar-changelog-toggle')!
  assert.ok(railButton !== null)
  assert.match(railButton.getAttribute('aria-label') ?? '', /版本与更新|Version & updates/)
  assert.equal(railButton.getAttribute('title'), null)
  assert.ok(mounted.host.querySelector('.sidebar-footer') === null)
})

test('HubUpdateCard keeps polling across transient network errors during switch and renders switched state when readyVersion clears', async (t) => {
  let stage: 'staged' | 'offline' | 'online' = 'staged'
  let offlineCount = 0
  t.onTestFinished(
    stubFetch(async (input) => {
      const path = String(input)
      if (path === '/api/hub-update/apply') {
        stage = 'offline'
        return jsonOk({ ok: true, switching: true, targetVersion: '1.2.0' }, 202)
      }
      if (path === '/api/hub-update/status') {
        if (stage === 'staged') return jsonOk(statusPayload('1.1.0', '1.2.0'))
        if (stage === 'offline') {
          if (++offlineCount >= 2) stage = 'online'
          throw new Error('ECONNREFUSED')
        }
        return jsonOk(statusPayload('1.2.0', null))
      }
      return jsonOk({})
    }),
  )

  const mounted = await mountDomRoot(e(HubUpdateCard, { pollMs: 5_000, switchPollMs: 15, switchTimeoutMs: 5_000 }))
  t.onTestFinished(mounted.unmount)
  await waitForCondition(() => mounted.host.querySelector('.hub-update-card-action') !== null)

  await actClick(mounted.host.querySelector<HTMLButtonElement>('.hub-update-card-action')!)
  assert.ok(mounted.host.querySelector('.hub-update-card-switching') !== null)
  assert.match(mounted.host.textContent ?? '', /1\.2\.0/)

  await waitForCondition(() => mounted.host.querySelector('.hub-update-card-switched') !== null)
  assert.ok(offlineCount >= 2)
  assert.match(mounted.host.textContent ?? '', /1\.2\.0/)
})

test('HubUpdateCard triggers version probe on switched, uses WebView-safe reloadNow, and yields when VersionBannerSlot is active', async (t) => {
  let stage: 'staged' | 'online' = 'staged'
  t.onTestFinished(
    stubFetch(async (input) => {
      const path = String(input)
      if (path === '/api/hub-update/apply') {
        stage = 'online'
        return jsonOk({ ok: true, switching: true, targetVersion: '1.4.0' }, 202)
      }
      if (path === '/api/hub-update/status') {
        return jsonOk(stage === 'staged' ? statusPayload('1.3.0', '1.4.0') : statusPayload('1.4.0', null))
      }
      return jsonOk({})
    }),
  )

  let probeCalls = 0
  let reloadCalls = 0
  const bus = createVersionBannerBus()
  bus.probeNowRef.current = () => {
    probeCalls += 1
  }
  const reloadNow = () => {
    reloadCalls += 1
  }
  bus.publish({ updateAvailable: false, deferReason: null, reloadNow })

  const mounted = await mountDomRoot(
    e(
      VersionBannerContext.Provider,
      { value: bus },
      e(HubUpdateCard, { pollMs: 5_000, switchPollMs: 10, switchTimeoutMs: 5_000 }),
    ),
  )
  t.onTestFinished(mounted.unmount)
  await waitForCondition(() => mounted.host.querySelector('.hub-update-card-action') !== null)

  await actClick(mounted.host.querySelector<HTMLButtonElement>('.hub-update-card-action')!)
  await waitForCondition(() => mounted.host.querySelector('.hub-update-card-switched') !== null)
  assert.equal(probeCalls, 1)

  await actClick(mounted.host.querySelector<HTMLButtonElement>('.hub-update-card-action')!)
  assert.equal(reloadCalls, 1)

  await act(async () => {
    bus.publish({ updateAvailable: true, deferReason: 'draft', reloadNow })
  })
  assert.ok(mounted.host.querySelector('.hub-update-card-switched') === null)
})

test('HubUpgradedNotice dismiss hides immediately without waiting for parent rerender and shares status polling with HubUpdateCard', async (t) => {
  let statusFetches = 0
  const restore = stubFetch(async (input) => {
    if (String(input) === '/api/hub-update/status') {
      statusFetches += 1
      return jsonOk(statusPayload('0.2.0', null, { upgradedFrom: '0.1.9', changelogAvailable: false }))
    }
    return jsonOk({})
  })
  const storage = globalThis.localStorage
  t.onTestFinished(() => {
    restore()
    storage?.removeItem('helmx:hub-changelog-seen')
  })

  const store = makeTestStore()
  const mounted = await mountDomRoot(
    e(
      HelmxExternalStoreContext.Provider,
      { value: store },
      e(React.Fragment, null, e(HubUpgradedNotice, { pollMs: 5_000 }), e(HubUpdateCard, { pollMs: 5_000 })),
    ),
  )
  t.onTestFinished(mounted.unmount)

  await waitForCondition(() => mounted.host.querySelector('.hub-upgraded-notice') !== null)
  assert.equal(statusFetches, 1)

  await actClick(mounted.host.querySelector<HTMLButtonElement>('.hub-update-card-dismiss')!)
  assert.ok(mounted.host.querySelector('.hub-upgraded-notice') === null)
})

test('HubUpdateCard times out honestly across continuous transient network failures during switch', async (t) => {
  let stage: 'staged' | 'offline' = 'staged'
  let offlineAttempts = 0
  t.onTestFinished(
    stubFetch(async (input) => {
      const path = String(input)
      if (path === '/api/hub-update/apply') {
        stage = 'offline'
        return jsonOk({ ok: true, switching: true, targetVersion: '1.3.0' }, 202)
      }
      if (path === '/api/hub-update/status') {
        if (stage === 'staged') return jsonOk(statusPayload('1.2.0', '1.3.0'))
        offlineAttempts += 1
        throw new Error('ECONNREFUSED')
      }
      return jsonOk({})
    }),
  )

  const mounted = await mountDomRoot(e(HubUpdateCard, { pollMs: 5_000, switchPollMs: 10, switchTimeoutMs: 45 }))
  t.onTestFinished(mounted.unmount)
  await waitForCondition(() => mounted.host.querySelector('.hub-update-card-action') !== null)

  await actClick(mounted.host.querySelector<HTMLButtonElement>('.hub-update-card-action')!)
  assert.ok(mounted.host.querySelector('.hub-update-card-switching') !== null)

  await waitForCondition(() => mounted.host.querySelector('.hub-update-card-error') !== null)
  assert.ok(offlineAttempts >= 2)
  assert.match(mounted.host.querySelector('.hub-update-card-error')?.textContent ?? '', /1\.3\.0/)
})

test('App main stage mounts HubUpgradedNotice and HubUpdateCard globally across non-overview routes', async (t) => {
  const encoder = new TextEncoder()
  const originalHash = window.location.hash
  const storage = globalThis.localStorage
  storage?.removeItem('helmx:hub-changelog-seen')
  window.history.replaceState(null, '', '#/a/assistant')

  const restore = stubFetch(async (input, init) => {
    const path = String(input)
    if (path === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
    if (path === '/api/events') {
      return new Response(
        hangingEventStream(
          (send) =>
            send(
              encoder.encode(
                `event: snapshot\ndata: ${JSON.stringify(makeSnapshot({ bootId: 'hub-card-shell-boot' }))}\n\n`,
              ),
            ),
          { signal: init?.signal },
        ),
        { status: 200 },
      )
    }
    if (path === '/api/profiles') return jsonOk([{ id: 'assistant', name: 'Assistant' }])
    if (path === '/api/hub-update/status') {
      return jsonOk(statusPayload('0.3.1', '0.3.2', { upgradedFrom: '0.3.0', changelogAvailable: true }))
    }
    return jsonOk([])
  })
  t.onTestFinished(() => {
    restore()
    storage?.removeItem('helmx:hub-changelog-seen')
    window.history.replaceState(null, '', originalHash || '#')
  })

  const mounted = await mountDomRoot(e(App))
  t.onTestFinished(mounted.unmount)

  await waitForCondition(
    () =>
      mounted.host.querySelector('main.helmx-main-stage > .hub-upgraded-notice') !== null &&
      mounted.host.querySelector('main.helmx-main-stage > .hub-update-card:not(.hub-upgraded-notice)') !== null,
  )
  assert.ok(mounted.host.querySelector('.agent-standby-pane') !== null)
  assert.ok(mounted.host.querySelector('.conversation-overview') === null)
  assert.match(
    mounted.host.querySelector('main.helmx-main-stage > .hub-upgraded-notice')?.textContent ?? '',
    /0\.3\.0.*0\.3\.1/,
  )
  assert.match(
    mounted.host.querySelector('main.helmx-main-stage > .hub-update-card:not(.hub-upgraded-notice)')?.textContent ?? '',
    /0\.3\.1 -> 0\.3\.2/,
  )
})
