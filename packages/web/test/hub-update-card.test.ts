/**
 * HubUpdateCard：仅在有就绪更新时渲染；apply 走 /api/hub-update/*；hub_busy 展示计数并
 * 提供强制路径；202 后进入切换中并在新版本上线后提示刷新。DOM 行为断言（不锁 CSS）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ensureHappyDom, waitForCondition } from '../test/helpers/dom-harness.js'
ensureHappyDom()

import * as React from 'react'
const { act } = await import('react') as typeof import('react')
const { HubUpdateCard } = await import('../src/shell/HubUpdateCard.js')

interface FetchLog { method: string; path: string; body?: Record<string, unknown> }

function makeEnv(responses: Array<{ match: (log: FetchLog) => boolean; status: number; body: unknown }>) {
  const calls: FetchLog[] = []
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = String(input)
    const body = init?.body !== undefined ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
    const log: FetchLog = { method: init?.method ?? 'GET', path, body }
    calls.push(log)
    const hit = responses.find((r) => r.match(log))
    const status = hit?.status ?? 200
    const payload = hit?.body ?? {}
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }
  return {
    calls,
    impl,
    replace(statusMatcher: { match: (log: FetchLog) => boolean; status: number; body: unknown }): void {
      responses[0] = statusMatcher
    },
  }
}

async function renderCard(): Promise<{ container: HTMLElement; rerender: () => Promise<void>; unmount: () => void }> {
  const { mountDomRoot } = await import('./helpers/dom-harness.js')
  const element: React.ReactElement = React.createElement(HubUpdateCard, { pollMs: 20 })
  const mounted = await mountDomRoot(element)
  return {
    container: mounted.host,
    rerender: () => mounted.rerender(React.createElement(HubUpdateCard, { pollMs: 20 })),
    unmount: mounted.unmount,
  }
}

test('HubUpdateCard stays absent without a staged update and renders the ready line when one exists', { timeout: 60_000 }, async (t) => {
  const env = makeEnv([{ match: (l) => l.path === '/api/hub-update/status', status: 200, body: { active: true, currentVersion: '1.0.0', readyVersion: null, lastError: null, blocked: null } }])
  const originalFetch = globalThis.fetch
  globalThis.fetch = env.impl as typeof fetch
  try {
    const { container, rerender, unmount } = await renderCard()
    t.after(unmount, { timeout: 60_000 })
    assert.ok(container.firstElementChild === null, 'no ready update -> nothing rendered')

    // A staged update appears on the next poll cycle.
    env.replace({ match: (l: FetchLog) => l.path === '/api/hub-update/status', status: 200, body: { active: true, currentVersion: '1.0.0', readyVersion: '1.1.0', lastError: null, blocked: null } })
    await waitForCondition(() => container.querySelector('.hub-update-card') !== null)
    await rerender()
    const card = container.querySelector('.hub-update-card')
    assert.ok(card !== null, 'card renders when a staged update exists')
    assert.match(card.textContent ?? '', /1\.0\.0 -> 1\.1\.0/)
    const action = card.querySelector('.hub-update-card-action') as HTMLButtonElement
    assert.ok(action !== null)
    assert.match(action.textContent ?? '', /Switch now|立即切换/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('apply posts to /api/hub-update/apply and hub_busy surfaces counts with a force path', { timeout: 60_000 }, async (t) => {
  const env = makeEnv([
    { match: (l) => l.path === '/api/hub-update/status', status: 200, body: { active: true, currentVersion: '1.0.0', readyVersion: '1.1.0', lastError: null, blocked: null } },
    { match: (l) => l.path === '/api/hub-update/apply' && l.body?.force !== true, status: 409, body: { error: { code: 'hub_busy', message: 'busy', details: { counts: { activeConversations: 2 } } } } },
    { match: (l) => l.path === '/api/hub-update/apply' && l.body?.force === true, status: 202, body: { ok: true, switching: true, targetVersion: '1.1.0', handoffPid: 11 } },
  ])
  const originalFetch = globalThis.fetch
  globalThis.fetch = env.impl as typeof fetch
  try {
    const { container, rerender, unmount } = await renderCard()
    t.after(unmount, { timeout: 60_000 })
    const card = container.querySelector('.hub-update-card') as HTMLElement
    assert.ok(card !== null)
    const apply = card.querySelector('.hub-update-card-action') as HTMLButtonElement
    await act(async () => {
      apply.click()
    })
    await rerender()
    const busy = container.querySelector('.hub-update-card-busy')
    assert.ok(busy !== null, 'busy counts are surfaced, not swallowed')
    assert.match(busy.textContent ?? '', /activeConversations=2/)
    const force = container.querySelector('.hub-update-card-action') as HTMLButtonElement
    assert.match(force.textContent ?? '', /Switch anyway|仍要切换/)
    await act(async () => {
      force.click()
    })
    await rerender()
    const applied = env.calls.filter((c) => c.path === '/api/hub-update/apply')
    assert.equal(applied.length, 2)
    assert.deepEqual(applied[1]!.body, { force: true })
    assert.ok(container.querySelector('.hub-update-card-switching') !== null, 'accepted switch enters switching state')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('HubUpgradedNotice appears once per version and opens the sliced changelog', { timeout: 60_000 }, async (t) => {
  const { HubUpgradedNotice } = await import('../src/shell/HubUpgradedNotice.js'
  ) as typeof import('../src/shell/HubUpgradedNotice.js')
  const { act } = await import('react') as typeof import('react')
  const { mountDomRoot } = await import('./helpers/dom-harness.js')
  const { makeTestStore, HelmxExternalStoreContext } = await import('./helpers/store.js')

  let statusBody: Record<string, unknown> = {
    currentVersion: '0.1.2',
    upgradedFrom: '0.1.1',
    changelogAvailable: true,
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input) === '/api/hub-update/status') return Response.json(statusBody)
    return Response.json({})
  }) as typeof fetch
  const storage = globalThis.localStorage
  t.after(() => {
    globalThis.fetch = originalFetch
    storage?.removeItem('helmx:hub-changelog-seen')
  })
  const store = makeTestStore()
  const element = (): React.ReactElement =>
    React.createElement(
      HelmxExternalStoreContext.Provider,
      { value: store },
      React.createElement(HubUpgradedNotice, { pollMs: 20 }),
    )
  const mounted = await mountDomRoot(element())
  t.after(mounted.unmount, { timeout: 60_000 })

  const notice = mounted.host.querySelector('.hub-upgraded-notice') as HTMLElement | null
  assert.ok(notice !== null, 'notice renders when an upgrade is pending')
  assert.match(notice.textContent ?? '', /v0\.1\.1 更新到 v0\.1\.2|v0\.1\.1 to v0\.1\.2/)
  const actions = [...notice.querySelectorAll('button')] as HTMLButtonElement[]
  const view = actions.find((button) => /查看更新内容|What's changed/.test(button.textContent ?? ''))
  assert.ok(view !== undefined, 'view-changes action present when the changelog is available')

  await act(async () => {
    view!.click()
  })
  assert.equal(storage?.getItem('helmx:hub-changelog-seen') ?? null, '0.1.2', 'opening the changelog marks the version as seen')

  await mounted.rerender(element())
  assert.ok(mounted.host.querySelector('.hub-upgraded-notice') === null, 'notice stays dismissed for the same version')

  statusBody = { currentVersion: '0.1.3', upgradedFrom: '0.1.2', changelogAvailable: false }
  await waitForCondition(() => mounted.host.querySelector('.hub-upgraded-notice') !== null)
  await mounted.rerender(element())
  const next = mounted.host.querySelector('.hub-upgraded-notice') as HTMLElement | null
  assert.ok(next !== null, 'a newer upgrade shows the notice again')
  assert.equal(next.querySelectorAll('button').length, 1, 'without a changelog only the dismiss action remains')
})

test('HubChangelogModal renders sliced sections and honest absent states', { timeout: 60_000 }, async (t) => {
  const { HubChangelogModal } = await import('../src/modals/HubChangelogModal.js')
  const { mountDomRoot } = await import('./helpers/dom-harness.js')
  const { HelmxExternalStoreContext } = await import('./helpers/store.js')
  const calls: string[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input)
    calls.push(path)
    if (path.startsWith('/api/hub-update/changelog')) {
      return Response.json({
        available: true,
        version: '0.1.2',
        from: '0.1.1',
        fromMatched: true,
        sections: [
          { version: '0.1.2', date: '2026-11-22', markdown: '- feat(web): changelog 界面' },
          { version: '0.1.1', date: '2026-11-19', markdown: '- ci(release): Trusted Publishing' },
        ],
      })
    }
    return Response.json({})
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = originalFetch
  })

  const store = (await import('./helpers/store.js')).makeTestStore()
  const mounted = await mountDomRoot(
    React.createElement(
      HelmxExternalStoreContext.Provider,
      { value: store },
      React.createElement(HubChangelogModal, { from: '0.1.1', onClose: () => {}, inline: true }),
    ) satisfies React.ReactElement as React.ReactElement,
  )
  t.after(mounted.unmount, { timeout: 60_000 })
  assert.deepEqual(calls, ['/api/hub-update/changelog?from=0.1.1'])
  const host = mounted.host
  await waitForCondition(() => host.querySelector('.hub-changelog-version') !== null)
  assert.ok(host.querySelector('.hub-changelog-modal') !== null)
  const versions = [...host.querySelectorAll('.hub-changelog-version')].map((el) => el.textContent)
  assert.deepEqual(versions, ['v0.1.2', 'v0.1.1'])
  assert.match(host.textContent ?? '', /0\.1\.1 以来 · 2 个版本|2 versions/)
  assert.match(host.textContent ?? '', /changelog 界面/)

  // Absent changelog: honest callout, no fabricated sections.
  globalThis.fetch = (async () => Response.json({ available: false, version: '0.1.2' })) as typeof fetch
  const absentMounted = await mountDomRoot(
    React.createElement(
      HelmxExternalStoreContext.Provider,
      { value: store },
      React.createElement(HubChangelogModal, { onClose: () => {}, inline: true }),
    ) satisfies React.ReactElement as React.ReactElement,
  )
  t.after(absentMounted.unmount, { timeout: 60_000 })
  await waitForCondition(() => /未随附变更日志|did not ship a changelog/.test(absentMounted.host.textContent ?? ''))
  assert.match(absentMounted.host.textContent ?? '', /未随附变更日志|did not ship a changelog/)
})

test('sidebar footer carries the changelog entry', { timeout: 60_000 }, async (t) => {
  const { Sidebar } = await import('../src/shell/Sidebar.js')
  const { mountDomRoot } = await import('./helpers/dom-harness.js')
  const { makeTestStore, HelmxExternalStoreContext } = await import('./helpers/store.js')
  const store = makeTestStore()
  const mounted = await mountDomRoot(
    React.createElement(
      HelmxExternalStoreContext.Provider,
      { value: store },
      React.createElement(Sidebar),
    ) satisfies React.ReactElement as React.ReactElement,
  )
  t.after(mounted.unmount, { timeout: 60_000 })
  const railButton = mounted.host.querySelector('.sidebar-changelog-toggle') as HTMLElement | null
  assert.ok(railButton !== null, 'rail changelog entry exists below the theme toggle')
  assert.match(railButton.getAttribute('aria-label') ?? '', /版本与更新|Version & updates/)
  assert.equal(railButton.getAttribute('title'), null, 'Radix Tooltip trigger omits duplicate native title')
  assert.ok(mounted.host.querySelector('.sidebar-footer') === null, 'the bottom-row footer is gone')
})

test('HubUpdateCard keeps polling across transient network errors during switch and renders switched state when readyVersion clears', { timeout: 60_000 }, async (t) => {
  const { mountDomRoot } = await import('./helpers/dom-harness.js')
  let stage: 'staged' | 'offline' | 'online' = 'staged'
  let offlineCount = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path === '/api/hub-update/apply') {
      stage = 'offline'
      return Response.json({ ok: true, switching: true, targetVersion: '1.2.0' }, { status: 202 })
    }
    if (path === '/api/hub-update/status') {
      if (stage === 'staged') {
        return Response.json({ active: true, currentVersion: '1.1.0', readyVersion: '1.2.0', lastError: null, blocked: null })
      }
      if (stage === 'offline') {
        offlineCount += 1
        if (offlineCount >= 2) stage = 'online'
        throw new Error('ECONNREFUSED')
      }
      return Response.json({ active: true, currentVersion: '1.2.0', readyVersion: null, lastError: null, blocked: null })
    }
    return Response.json({})
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = originalFetch
  })

  const mounted = await mountDomRoot(
    React.createElement(HubUpdateCard, { pollMs: 5_000, switchPollMs: 15, switchTimeoutMs: 5_000 }),
  )
  t.after(mounted.unmount, { timeout: 60_000 })
  await waitForCondition(() => mounted.host.querySelector('.hub-update-card-action') !== null)

  const applyBtn = mounted.host.querySelector('.hub-update-card-action') as HTMLButtonElement
  await act(async () => {
    applyBtn.click()
  })
  assert.ok(mounted.host.querySelector('.hub-update-card-switching') !== null)
  assert.match(mounted.host.textContent ?? '', /1\.2\.0/)

  await waitForCondition(() => mounted.host.querySelector('.hub-update-card-switched') !== null)
  assert.ok(offlineCount >= 2, 'switch poller survived transient network failures')
  assert.match(mounted.host.textContent ?? '', /1\.2\.0/)
})

test('HubUpdateCard triggers version probe on switched, uses WebView-safe reloadNow, and yields when VersionBannerSlot is active', { timeout: 60_000 }, async (t) => {
  const { mountDomRoot } = await import('./helpers/dom-harness.js')
  const { createVersionBannerBus, VersionBannerContext } = await import('../src/shell/version-banner-bus.js')

  let stage: 'staged' | 'online' = 'staged'
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path === '/api/hub-update/apply') {
      stage = 'online'
      return Response.json({ ok: true, switching: true, targetVersion: '1.4.0' }, { status: 202 })
    }
    if (path === '/api/hub-update/status') {
      if (stage === 'staged') {
        return Response.json({ active: true, currentVersion: '1.3.0', readyVersion: '1.4.0', lastError: null, blocked: null })
      }
      return Response.json({ active: true, currentVersion: '1.4.0', readyVersion: null, lastError: null, blocked: null })
    }
    return Response.json({})
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = originalFetch
  })

  let probeCalls = 0
  let reloadCalls = 0
  const bus = createVersionBannerBus()
  bus.probeNowRef.current = () => {
    probeCalls += 1
  }
  bus.publish({
    updateAvailable: false,
    deferReason: null,
    reloadNow: () => {
      reloadCalls += 1
    },
  })

  const mounted = await mountDomRoot(
    React.createElement(
      VersionBannerContext.Provider,
      { value: bus },
      React.createElement(HubUpdateCard, { pollMs: 5_000, switchPollMs: 10, switchTimeoutMs: 5_000 }),
    ),
  )
  t.after(mounted.unmount, { timeout: 60_000 })
  await waitForCondition(() => mounted.host.querySelector('.hub-update-card-action') !== null)

  const applyBtn = mounted.host.querySelector('.hub-update-card-action') as HTMLButtonElement
  await act(async () => {
    applyBtn.click()
  })

  await waitForCondition(() => mounted.host.querySelector('.hub-update-card-switched') !== null)
  assert.equal(probeCalls, 1, 'entering switched state triggers an immediate version probe')

  // Backend-only upgrade (updateAvailable=false): switched card stays visible and calls bus reloadNow
  const reloadBtn = mounted.host.querySelector('.hub-update-card-action') as HTMLButtonElement
  await act(async () => {
    reloadBtn.click()
  })
  assert.equal(reloadCalls, 1, 'reload button delegates to VersionBannerBus reloadNow')

  // Frontend upgrade deferred by local unsaved work (updateAvailable=true): HubUpdateCard yields to VersionBannerSlot
  await act(async () => {
    bus.publish({
      updateAvailable: true,
      deferReason: 'draft',
      reloadNow: () => {
        reloadCalls += 1
      },
    })
  })
  assert.ok(mounted.host.querySelector('.hub-update-card-switched') === null, 'yields when VersionBannerSlot already renders')
})

test('HubUpgradedNotice dismiss hides immediately without waiting for parent rerender and shares status polling with HubUpdateCard', { timeout: 60_000 }, async (t) => {
  const { HubUpgradedNotice } = await import('../src/shell/HubUpgradedNotice.js')
  const { mountDomRoot } = await import('./helpers/dom-harness.js')
  const { makeTestStore, HelmxExternalStoreContext } = await import('./helpers/store.js')

  let statusFetches = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input) === '/api/hub-update/status') {
      statusFetches += 1
      return Response.json({
        active: true,
        currentVersion: '0.2.0',
        readyVersion: null,
        lastError: null,
        blocked: null,
        upgradedFrom: '0.1.9',
        changelogAvailable: false,
      })
    }
    return Response.json({})
  }) as typeof fetch
  const storage = globalThis.localStorage
  t.after(() => {
    globalThis.fetch = originalFetch
    storage?.removeItem('helmx:hub-changelog-seen')
  })

  const store = makeTestStore()
  const mounted = await mountDomRoot(
    React.createElement(
      HelmxExternalStoreContext.Provider,
      { value: store },
      React.createElement(
        React.Fragment,
        null,
        React.createElement(HubUpgradedNotice, { pollMs: 5_000 }),
        React.createElement(HubUpdateCard, { pollMs: 5_000 }),
      ),
    ) satisfies React.ReactElement as React.ReactElement,
  )
  t.after(mounted.unmount, { timeout: 60_000 })

  await waitForCondition(() => mounted.host.querySelector('.hub-upgraded-notice') !== null)
  assert.equal(statusFetches, 1, 'initial status poll is shared across HubUpgradedNotice and HubUpdateCard')

  const dismissBtn = mounted.host.querySelector('.hub-update-card-dismiss') as HTMLButtonElement | null
  assert.ok(dismissBtn !== null)
  await act(async () => {
    dismissBtn.click()
  })
  assert.ok(mounted.host.querySelector('.hub-upgraded-notice') === null, 'dismiss hides notice immediately')
})

test('HubUpdateCard times out honestly across continuous transient network failures during switch', { timeout: 60_000 }, async (t) => {
  const { mountDomRoot } = await import('./helpers/dom-harness.js')
  let stage: 'staged' | 'offline' = 'staged'
  let offlineAttempts = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path === '/api/hub-update/apply') {
      stage = 'offline'
      return Response.json({ ok: true, switching: true, targetVersion: '1.3.0' }, { status: 202 })
    }
    if (path === '/api/hub-update/status') {
      if (stage === 'staged') {
        return Response.json({ active: true, currentVersion: '1.2.0', readyVersion: '1.3.0', lastError: null, blocked: null })
      }
      offlineAttempts += 1
      throw new Error('ECONNREFUSED')
    }
    return Response.json({})
  }) as typeof fetch
  t.after(() => {
    globalThis.fetch = originalFetch
  })

  const mounted = await mountDomRoot(
    React.createElement(HubUpdateCard, { pollMs: 5_000, switchPollMs: 10, switchTimeoutMs: 45 }),
  )
  t.after(mounted.unmount, { timeout: 60_000 })
  await waitForCondition(() => mounted.host.querySelector('.hub-update-card-action') !== null)

  const applyBtn = mounted.host.querySelector('.hub-update-card-action') as HTMLButtonElement
  await act(async () => {
    applyBtn.click()
  })
  assert.ok(mounted.host.querySelector('.hub-update-card-switching') !== null)

  await waitForCondition(() => mounted.host.querySelector('.hub-update-card-error') !== null)
  assert.ok(offlineAttempts >= 2, 'must keep retrying across transient failures until timeout budget expires')
  assert.match(mounted.host.querySelector('.hub-update-card-error')?.textContent ?? '', /1\.3\.0/)
})

test('App main stage mounts HubUpgradedNotice and HubUpdateCard globally across non-overview routes', { timeout: 60_000 }, async (t) => {
  const { App } = await import('../src/App.js')
  const { mountDomRoot } = await import('./helpers/dom-harness.js')
  const { hangingEventStream } = await import('./helpers/sse-stream.js')
  const encoder = new TextEncoder()
  const originalFetch = globalThis.fetch
  const originalHash = window.location.hash
  const storage = globalThis.localStorage
  storage?.removeItem('helmx:hub-changelog-seen')
  window.history.replaceState(null, '', '#/a/assistant')

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (path === '/api/auth/status') {
      return Response.json({ configured: true, authenticated: true })
    }
    if (path === '/api/events') {
      return new Response(
        hangingEventStream(
          (send) => {
            send(
              encoder.encode(
                `event: snapshot\ndata: ${JSON.stringify({
                  bootId: 'hub-card-shell-boot',
                  seq: 1,
                  conversations: [],
                  pendingAsks: [],
                  plugins: [],
                  ui: [],
                })}\n\n`,
              ),
            )
          },
          { signal: init?.signal },
        ),
        { status: 200 },
      )
    }
    if (path === '/api/profiles') {
      return Response.json([{ id: 'assistant', name: 'Assistant' }])
    }
    if (path === '/api/hub-update/status') {
      return Response.json({
        active: true,
        currentVersion: '0.3.1',
        readyVersion: '0.3.2',
        lastError: null,
        blocked: null,
        upgradedFrom: '0.3.0',
        changelogAvailable: true,
      })
    }
    return Response.json([])
  }) as typeof fetch

  t.after(() => {
    globalThis.fetch = originalFetch
    storage?.removeItem('helmx:hub-changelog-seen')
    window.history.replaceState(null, '', originalHash || '#')
  })

  const mounted = await mountDomRoot(React.createElement(App))
  t.after(mounted.unmount, { timeout: 60_000 })

  await waitForCondition(
    () =>
      mounted.host.querySelector('main.helmx-main-stage > .hub-upgraded-notice') !== null &&
      mounted.host.querySelector('main.helmx-main-stage > .hub-update-card:not(.hub-upgraded-notice)') !== null,
  )
  assert.ok(mounted.host.querySelector('.agent-standby-pane') !== null, 'primary pane stays on standby page')
  assert.ok(mounted.host.querySelector('.conversation-overview') === null, 'overview is not mounted')
  assert.match(mounted.host.querySelector('main.helmx-main-stage > .hub-upgraded-notice')?.textContent ?? '', /0\.3\.0.*0\.3\.1/)
  assert.match(mounted.host.querySelector('main.helmx-main-stage > .hub-update-card:not(.hub-upgraded-notice)')?.textContent ?? '', /0\.3\.1 -> 0\.3\.2/)
})
