/**
 * 全局通知区：apply 走 /api/hub-update/*，hub_busy 展示计数并
 * 提供强制路径；202 后进入切换中并在新版本上线后提示刷新。DOM 行为断言（不锁 CSS）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { actClick, buttonByText, ensureHappyDom, mountDomRoot, mustQuery, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { jsonOk, stubFetch, withFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { makeSnapshotFrame } from './helpers/fixtures.js'
import { hangingEventStream } from './helpers/sse-stream.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()

const { withStoreRoot, mountStoreRoot } = await import('./helpers/host-store.js')
const { GlobalNotices } = await import('../src/shell/GlobalNotices.js')
const { HubChangelogModal } = await import('../src/modals/HubChangelogModal.js')
const { Sidebar } = await import('../src/shell/Sidebar.js')
const { createVersionBannerBus, VersionBannerContext } = await import('../src/shell/version-banner-bus.js')
const { App } = await import('../src/App.js')

const e = React.createElement
const SEEN_KEY = 'helmx:hub-changelog-seen'

afterEach(() => {
  localStorage?.removeItem(SEEN_KEY)
  resetHappyDom()
})

const statusPayload = (currentVersion: string, readyVersion: string | null, extra: Record<string, unknown> = {}) => ({
  active: true, currentVersion, readyVersion, lastError: null, blocked: null, ...extra,
})

test('GlobalNotices stays absent without a staged update and renders the ready line when one exists', async () => {
  let payload = statusPayload('1.0.0', null)
  await withFetchJson({ '/api/hub-update/status': () => payload }, async () => {
    const mounted = await mountStoreRoot(makeTestStore(), e(GlobalNotices, { pollMs: 20 }))
    try {
      assert.ok(mounted.host.firstElementChild === null, 'no ready update -> nothing rendered')
      payload = statusPayload('1.0.0', '1.1.0')
      await waitForCondition(() => mounted.host.querySelector('[data-notice="hub-ready"]') !== null)
      await mounted.rerender(e(GlobalNotices, { pollMs: 20 }))
      const card = mustQuery(mounted.host, '[data-notice="hub-ready"]')
      assert.match(card.textContent ?? '', /1\.0\.0 -> 1\.1\.0/)
      assert.match(mustQuery(card, '.global-notice-actions button').textContent ?? '', /Switch now|立即切换/)
    } finally {
      mounted.unmount()
    }
  })
})

test('apply posts to /api/hub-update/apply and hub_busy surfaces counts with a force path', async () => {
  await withFetchJson(
    {
      '/api/hub-update/status': statusPayload('1.0.0', '1.1.0'),
      'POST /api/hub-update/apply': (call: RecordedFetchCall) =>
        (call.json as { force?: boolean } | undefined)?.force === true
          ? jsonOk({ ok: true, switching: true, targetVersion: '1.1.0', handoffPid: 11 }, 202)
          : jsonOk({ error: { code: 'hub_busy', message: 'busy', details: { counts: { activeConversations: 2 } } } }, 409),
    },
    async (stub) => {
      const bus = createVersionBannerBus()
      const notices = () => e(VersionBannerContext.Provider, { value: bus }, e(GlobalNotices, { pollMs: 20 }))
      const mounted = await mountStoreRoot(makeTestStore(), notices())
      try {
        await actClick(mustQuery<HTMLButtonElement>(mounted.host, '[data-notice="hub-ready"] .global-notice-actions button'))
        await mounted.rerender(notices())
        assert.match(mustQuery(mounted.host, '[data-notice="hub-busy"] .global-notice-detail').textContent ?? '', /activeConversations=2/)
        await act(async () => { bus.publish({ updateAvailable: true, deferReason: 'draft', reloadNow() {} }) })
        assert.ok(mounted.host.querySelector('[data-notice="version"]') !== null)
        await act(async () => { bus.publish({ updateAvailable: false, deferReason: null, reloadNow() {} }) })
        const force = mustQuery<HTMLButtonElement>(mounted.host, '[data-notice="hub-busy"] .global-notice-actions button:first-child')
        assert.match(force.textContent ?? '', /Switch anyway|仍要切换/)

        await actClick(force)
        await mounted.rerender(notices())
        const applied = stub.calls.filter((c) => c.pathname === '/api/hub-update/apply')
        assert.equal(applied.length, 2)
        assert.deepEqual(applied[1]!.json, { force: true })
        assert.ok(mounted.host.querySelector('[data-notice="hub-switching"]') !== null)
      } finally {
        mounted.unmount()
      }
    },
  )
})

test('Hub upgrade notice appears once per version and opens the sliced changelog', async () => {
  let statusBody: Record<string, unknown> = { currentVersion: '0.1.2', upgradedFrom: '0.1.1', changelogAvailable: true }
  await withFetchJson({ '/api/hub-update/status': () => statusBody }, async () => {
    const store = makeTestStore()
    const mounted = await mountStoreRoot(store, e(GlobalNotices, { pollMs: 20 }))
    try {
      const notice = mustQuery<HTMLElement>(mounted.host, '[data-notice="hub-upgraded"]')
      assert.match(notice.textContent ?? '', /v0\.1\.1 更新到 v0\.1\.2|v0\.1\.1 to v0\.1\.2/)
      const view = buttonByText(notice, /查看更新内容|What's changed/)!
      assert.ok(view !== undefined)
      await actClick(view)
      assert.equal(localStorage?.getItem(SEEN_KEY) ?? null, '0.1.2')

      await mounted.rerender(e(GlobalNotices, { pollMs: 20 }))
      assert.ok(mounted.host.querySelector('[data-notice="hub-upgraded"]') === null)

      statusBody = { currentVersion: '0.1.3', upgradedFrom: '0.1.2', changelogAvailable: false }
      await waitForCondition(() => mounted.host.querySelector('[data-notice="hub-upgraded"]') !== null)
      await mounted.rerender(e(GlobalNotices, { pollMs: 20 }))
      assert.equal(mustQuery(mounted.host, '[data-notice="hub-upgraded"]').querySelectorAll('button').length, 1)
    } finally {
      mounted.unmount()
    }
  })
})

test('HubChangelogModal renders sliced sections and honest absent states', async () => {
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
  await withFetchJson({ '/api/hub-update/changelog*': () => changelogBody }, async (stub) => {
    const store = makeTestStore()
    await withStoreRoot(store, e(HubChangelogModal, { from: '0.1.1', onClose: () => {}, inline: true }), async ({ host }) => {
      assert.deepEqual(stub.calls.map((c) => c.url), ['/api/hub-update/changelog?from=0.1.1'])
      await waitForCondition(() => host.querySelector('.hub-changelog-version') !== null)
      assert.ok(host.querySelector('.hub-changelog-modal') !== null)
      assert.deepEqual([...host.querySelectorAll('.hub-changelog-version')].map((el) => el.textContent), ['v0.1.2', 'v0.1.1'])
      assert.match(host.textContent ?? '', /0\.1\.1 以来 · 2 个版本|2 versions/)
      assert.match(host.textContent ?? '', /changelog 界面/)
    })
    changelogBody = { available: false, version: '0.1.2' }
    await withStoreRoot(store, e(HubChangelogModal, { onClose: () => {}, inline: true }), async ({ host }) => {
      await waitForCondition(() => /未随附变更日志|did not ship a changelog/.test(host.textContent ?? ''))
    })
  })
})

test('sidebar rail tools menu carries the changelog entry (no standalone footer button)', async () => {
  const store = makeTestStore()
  await withStoreRoot(store, e(Sidebar), async ({ host }) => {
    const moreButton = mustQuery<HTMLButtonElement>(host, '[data-testid="rail-more-toggle"]')
    assert.ok(host.querySelector('.sidebar-changelog-toggle') === null && host.querySelector('.sidebar-footer') === null && host.querySelector('.rail-tools-menu') === null)
    await act(async () => moreButton.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })))
    await waitForCondition(() => [...document.querySelectorAll<HTMLElement>('.rail-tools-menu [role="menuitem"]')].some((el) => /版本与更新|Version & updates/.test(el.textContent ?? '')))
    const changelogItem = [...document.querySelectorAll<HTMLElement>('.rail-tools-menu [role="menuitem"]')].find((el) => /版本与更新|Version & updates/.test(el.textContent ?? ''))!
    await actClick(changelogItem)
    // 菜单项选中后 Radix 在卸载定时器里触发 onCloseAutoFocus，待开浮层在那之后才提交。
    await waitForCondition(() => store.getActiveModal()?.kind === 'hub-changelog')
    assert.ok(host.querySelector('.rail-tools-menu') === null)
  })
})

test('GlobalNotices polls across transient errors during switch, triggers version probe/reloadNow/yield, and times out honestly', async () => {
  // 1) Transient offline errors recover into switched state
  let stage: 'staged' | 'offline' | 'online' = 'staged'
  let offlineCount = 0
  await withFetchJson(
    {
      'POST /api/hub-update/apply': () => { stage = 'offline'; return jsonOk({ ok: true, switching: true, targetVersion: '1.2.0' }, 202) },
      '/api/hub-update/status': () => {
        if (stage === 'staged') return statusPayload('1.1.0', '1.2.0')
        if (stage === 'offline') { if (++offlineCount >= 2) stage = 'online'; throw new Error('ECONNREFUSED') }
        return statusPayload('1.2.0', null)
      },
    },
    async () => {
      const mounted = await mountStoreRoot(makeTestStore(), e(GlobalNotices, { pollMs: 5_000, switchPollMs: 15, switchTimeoutMs: 5_000 }))
      try {
        await waitForCondition(() => mounted.host.querySelector('.global-notice-actions button') !== null)
        await actClick(mustQuery<HTMLButtonElement>(mounted.host, '.global-notice-actions button'))
        assert.ok(mounted.host.querySelector('[data-notice="hub-switching"]') !== null)
        assert.match(mounted.host.textContent ?? '', /1\.2\.0/)
        await waitForCondition(() => mounted.host.querySelector('[data-notice="hub-switched"]') !== null)
        assert.ok(offlineCount >= 2)
        assert.match(mounted.host.textContent ?? '', /1\.2\.0/)
      } finally {
        mounted.unmount()
      }
    },
  )

  // 2) VersionBannerBus probe on switched, WebView-safe reloadNow, and yield when the frontend refresh notice is active
  let stage2: 'staged' | 'online' = 'staged'
  let nextReady: string | null = null
  let nextStatusReads = 0
  await withFetchJson(
    {
      'POST /api/hub-update/apply': () => { stage2 = 'online'; return jsonOk({ ok: true, switching: true, targetVersion: '1.4.0' }, 202) },
      '/api/hub-update/status': () => {
        if (stage2 === 'staged') return statusPayload('1.3.0', '1.4.0')
        if (nextReady !== null) nextStatusReads += 1
        return statusPayload('1.4.0', nextReady)
      },
    },
    async () => {
      let probeCalls = 0
      let reloadCalls = 0
      const bus = createVersionBannerBus()
      bus.probeNowRef.current = () => { probeCalls += 1 }
      const reloadNow = () => { reloadCalls += 1 }
      bus.publish({ updateAvailable: false, deferReason: null, reloadNow })

      const mounted = await mountStoreRoot(makeTestStore(),
        e(VersionBannerContext.Provider, { value: bus }, e(GlobalNotices, { pollMs: 20, switchPollMs: 10, switchTimeoutMs: 5_000 })),
      )
      try {
        await waitForCondition(() => mounted.host.querySelector('.global-notice-actions button') !== null)
        await actClick(mustQuery<HTMLButtonElement>(mounted.host, '.global-notice-actions button'))
        await waitForCondition(() => mounted.host.querySelector('[data-notice="hub-switched"]') !== null)
        assert.equal(probeCalls, 1)
        nextReady = '1.5.0'
        await waitForCondition(() => nextStatusReads > 0)
        assert.ok(mounted.host.querySelector('[data-notice="hub-switched"]') !== null)
        await actClick(mustQuery<HTMLButtonElement>(mounted.host, '.global-notice-actions button'))
        assert.equal(reloadCalls, 1)
        await act(async () => { bus.publish({ updateAvailable: true, deferReason: 'draft', reloadNow }) })
        assert.ok(mounted.host.querySelector('[data-notice="hub-switched"]') === null)
      } finally {
        mounted.unmount()
      }
    },
  )

  // 3) Continuous transient errors time out honestly
  let stage3: 'staged' | 'offline' = 'staged'
  let offlineAttempts = 0
  await withFetchJson(
    {
      'POST /api/hub-update/apply': () => { stage3 = 'offline'; return jsonOk({ ok: true, switching: true, targetVersion: '1.3.0' }, 202) },
      '/api/hub-update/status': () => {
        if (stage3 === 'staged') return statusPayload('1.2.0', '1.3.0')
        offlineAttempts += 1
        throw new Error('ECONNREFUSED')
      },
    },
    async () => {
      const mounted = await mountStoreRoot(makeTestStore(), e(GlobalNotices, { pollMs: 5_000, switchPollMs: 10, switchTimeoutMs: 45 }))
      try {
        await waitForCondition(() => mounted.host.querySelector('.global-notice-actions button') !== null)
        await actClick(mustQuery<HTMLButtonElement>(mounted.host, '.global-notice-actions button'))
        assert.ok(mounted.host.querySelector('[data-notice="hub-switching"]') !== null)
        await waitForCondition(() => mounted.host.querySelector('[data-notice="hub-error"]') !== null)
        assert.ok(offlineAttempts >= 2)
        assert.match(mustQuery(mounted.host, '[data-notice="hub-error"]').textContent ?? '', /1\.3\.0/)
      } finally {
        mounted.unmount()
      }
    },
  )
})

test('Hub upgrade notice dismiss hides immediately without parent rerender and uses the shared update poll', async () => {
  await withFetchJson(
    { '/api/hub-update/status': statusPayload('0.2.0', null, { upgradedFrom: '0.1.9', changelogAvailable: false }) },
    async (stub) => {
      await withStoreRoot(
        makeTestStore(),
        e(GlobalNotices, { pollMs: 5_000 }),
        async ({ host }) => {
          await waitForCondition(() => host.querySelector('[data-notice="hub-upgraded"]') !== null)
          assert.equal(stub.calls.filter((c) => c.pathname === '/api/hub-update/status').length, 1)
          await actClick(mustQuery<HTMLButtonElement>(host, '.global-notice-actions button[aria-label]'))
          assert.ok(host.querySelector('[data-notice="hub-upgraded"]') === null)
        },
      )
    },
  )
})

test('App keeps one global notice after the workspace tabs and shows the next on dismiss', async (t) => {
  const encoder = new TextEncoder()
  const originalHash = window.location.hash
  window.history.replaceState(null, '', '#/a/assistant')
  const restore = stubFetch(async (input, init) => {
    const path = String(input)
    if (path === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
    if (path === '/api/events') {
      return new Response(
        hangingEventStream((send) => send(encoder.encode(makeSnapshotFrame({ bootId: 'hub-card-shell-boot' }))), { signal: init?.signal }),
        { status: 200 },
      )
    }
    if (path === '/api/profiles') return jsonOk([{ id: 'assistant', name: 'Assistant' }])
    if (path === '/api/hub-update/status') return jsonOk(statusPayload('0.3.1', '0.3.2', { upgradedFrom: '0.3.0', changelogAvailable: true }))
    return jsonOk([])
  })
  t.onTestFinished(() => {
    restore()
    window.history.replaceState(null, '', originalHash || '#')
  })

  const mounted = await mountDomRoot(e(App))
  t.onTestFinished(mounted.unmount)
  const selector = 'main.helmx-main-stage > .workspace-header > .global-notice'
  await waitForCondition(() => mounted.host.querySelector(`${selector}[data-notice="hub-upgraded"]`) !== null)
  const notice = mustQuery(mounted.host, selector)
  assert.ok(mounted.host.querySelector('.agent-standby-pane') !== null)
  assert.ok(mounted.host.querySelector('.conversation-overview') === null)
  assert.ok(notice.previousElementSibling?.classList.contains('workspace-tab-bar'))
  assert.match(notice.textContent ?? '', /0\.3\.0.*0\.3\.1/)
  assert.equal(mounted.host.querySelectorAll(selector).length, 1)
  await actClick(mustQuery<HTMLButtonElement>(notice, '.global-notice-actions button[aria-label]'))
  assert.match(mustQuery(mounted.host, `${selector}[data-notice="hub-ready"]`).textContent ?? '', /0\.3\.1 -> 0\.3\.2/)
})
