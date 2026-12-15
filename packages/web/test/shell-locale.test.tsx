import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { HelmxStoreProvider } from '../src/lib/HelmxStoreProvider.js'
import { useHelmxStore } from '../src/lib/store-context.js'
import type { HelmxStoreValue } from '../src/lib/types.js'
import { flushMacrotask, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { jsonOk, stubFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { makeSnapshotFrame } from './helpers/fixtures.js'
import { hangingEventStream } from './helpers/sse-stream.js'

const e = React.createElement
const encoder = new TextEncoder()

interface FetchPlan { authFailMessage?: string; skillsFailMessage?: string; nodesFailMessage?: string }

async function withLocaleProvider(
  locale: 'en' | 'zh-CN' | null, plan: FetchPlan,
  fn: (ctx: { store: () => HelmxStoreValue; getCount: (path: string) => number }) => Promise<void>,
): Promise<void> {
  if (locale === null) localStorage.removeItem('helmx:locale')
  else localStorage.setItem('helmx:locale', locale)

  const fetchStub = stubFetchJson([
    { match: '/api/auth/status', respond: () => plan.authFailMessage ? jsonOk({ error: { code: 'unavailable', message: plan.authFailMessage } }, 500) : { configured: true, authenticated: true } },
    { match: '/api/events', respond: ({ signal }: RecordedFetchCall) => new Response(hangingEventStream((send) => { send(encoder.encode(makeSnapshotFrame({ bootId: 'locale-test-boot', seq: 1 }))) }, { signal }), { status: 200, headers: { 'content-type': 'text/event-stream' } }) },
    { match: '/api/skills', respond: () => plan.skillsFailMessage ? jsonOk({ error: { code: 'skills_down', message: plan.skillsFailMessage } }, 503) : [] },
    { match: '/api/nodes', respond: () => plan.nodesFailMessage ? jsonOk({ error: { code: 'nodes_down', message: plan.nodesFailMessage } }, 503) : [] },
  ], { fallback: [] })

  let current: HelmxStoreValue | undefined
  const Probe = (): React.ReactNode => { current = useHelmxStore(); return e('div', { 'data-probe': 'locale' }) }
  const getCount = (path: string) => fetchStub.calls.filter((c) => c.method === 'GET' && c.url === path).length
  try {
    await withMountedRoot(e(HelmxStoreProvider, null, e(Probe)), async () => { await fn({ store: () => current!, getCount }) })
  } finally { fetchStub.restore(); localStorage.removeItem('helmx:locale') }
}

function withBrowserLanguages(initial: string[], fn: (setLangs: (next: string[]) => void) => Promise<void>): Promise<void> {
  const [origPLangs, origPLang, origILangs, origILang] = [
    Object.getOwnPropertyDescriptor(Navigator.prototype, 'languages'), Object.getOwnPropertyDescriptor(Navigator.prototype, 'language'),
    Object.getOwnPropertyDescriptor(navigator, 'languages'), Object.getOwnPropertyDescriptor(navigator, 'language'),
  ]
  let current = initial
  Object.defineProperty(navigator, 'languages', { configurable: true, get: () => current })
  Object.defineProperty(navigator, 'language', { configurable: true, get: () => current[0] ?? 'en' })
  return fn((next) => { current = next }).finally(() => {
    if (origILangs) Object.defineProperty(navigator, 'languages', origILangs)
    else delete (navigator as unknown as Record<string, unknown>).languages
    if (origILang) Object.defineProperty(navigator, 'language', origILang)
    else delete (navigator as unknown as Record<string, unknown>).language
    if (origPLangs) Object.defineProperty(Navigator.prototype, 'languages', origPLangs)
    if (origPLang) Object.defineProperty(Navigator.prototype, 'language', origPLang)
  })
}

test.each([
  ['zh-CN', 'zh-CN', '技能加载失败'],
  [null, 'en', 'Skills failed to load'],
] as const)('资产失败 toast 随 locale (%s -> %s)，错误正文原样不译', async (stored, expectedLocale, expectedTitle) => {
  await withLocaleProvider(stored, { skillsFailMessage: 'skills backend down' }, async ({ store }) => {
    await waitForCondition(() => store().assetsLoaded && store().notices.length > 0)
    assert.equal(store().locale, expectedLocale)
    if (stored === 'zh-CN') assert.equal(document.documentElement.lang, 'zh-CN')
    const notice = store().notices.find((n) => n.title === expectedTitle)
    assert.ok(notice !== undefined && notice.body === 'skills backend down')
  })
})

test('切换语言不重拉资产也不重连 SSE；后台通知拒权与内核连接失败 toast/authError 随 locale', async () => {
  await withLocaleProvider(null, { nodesFailMessage: 'nodes backend down' }, async ({ store, getCount }) => {
    await waitForCondition(() => store().assetsLoaded)
    const [p0, s0, e0] = [getCount('/api/profiles'), getCount('/api/skills'), getCount('/api/events')]
    assert.ok(p0 >= 1 && s0 >= 1 && e0 >= 1)

    await act(async () => store().setLocale('zh-CN'))
    await flushMacrotask(25)
    assert.ok(store().locale === 'zh-CN' && localStorage.getItem('helmx:locale') === 'zh-CN' && document.documentElement.lang === 'zh-CN')
    assert.ok(getCount('/api/profiles') === p0 && getCount('/api/skills') === s0 && getCount('/api/events') === e0)

    await act(async () => { await store().refreshNodes() })
    assert.ok(store().notices.find((n) => n.title === '计算节点加载失败')?.body === 'nodes backend down')
  })

  const origNotif = (globalThis as Record<string, unknown>).Notification
  ;(globalThis as Record<string, unknown>).Notification = class {
    static permission: NotificationPermission = 'default'
    static requestPermission = async (): Promise<NotificationPermission> => 'denied'
  }
  try {
    await withLocaleProvider('zh-CN', {}, async ({ store }) => {
      await waitForCondition(() => store().assetsLoaded)
      await act(async () => { await store().setQuietNotify(true) })
      const notice = store().notices.find((n) => n.title === '浏览器通知权限未授予')
      assert.ok(notice?.body === '请在浏览器站点设置中允许通知后重新开启。' && store().quietNotifyEnabled === false)
    })
  } finally { (globalThis as Record<string, unknown>).Notification = origNotif }

  await withLocaleProvider('zh-CN', { authFailMessage: 'hub unreachable' }, async ({ store }) => {
    await waitForCondition(() => store().authReady)
    assert.ok(store().authError?.startsWith('无法连接 Helmx 内核：') && store().authError?.endsWith('hub unreachable'))
  })
})

test('auto 语言模式跟随 navigator.languages 与 languagechange，手动覆盖后不受浏览器语言影响', async () => {
  await withBrowserLanguages(['en-US'], async (setLangs) => {
    await withLocaleProvider(null, {}, async ({ store }) => {
      await waitForCondition(() => store().assetsLoaded)
      assert.deepEqual([store().localePreference, store().locale, document.documentElement.lang, localStorage.getItem('helmx:locale')], ['auto', 'en', 'en', null])

      setLangs(['zh-CN', 'en-US'])
      await act(async () => window.dispatchEvent(new Event('languagechange')))
      await flushMacrotask(25)
      assert.deepEqual([store().localePreference, store().locale, document.documentElement.lang, localStorage.getItem('helmx:locale')], ['auto', 'zh-CN', 'zh-CN', null])

      await act(async () => store().setLocalePreference?.('en'))
      await flushMacrotask(25)
      assert.deepEqual([store().localePreference, store().locale, localStorage.getItem('helmx:locale')], ['en', 'en', 'en'])

      setLangs(['zh-TW'])
      await act(async () => window.dispatchEvent(new Event('languagechange')))
      await flushMacrotask(25)
      assert.deepEqual([store().localePreference, store().locale, document.documentElement.lang], ['en', 'en', 'en'])

      await act(async () => store().setLocalePreference?.('auto'))
      await flushMacrotask(25)
      assert.deepEqual([store().localePreference, localStorage.getItem('helmx:locale'), store().locale, document.documentElement.lang], ['auto', null, 'zh-CN', 'zh-CN'])
    })
  })
})
