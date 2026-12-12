/**
 * Web shell 展示文案双语（en/zh-CN）行为测试——真实 HelmxStoreProvider：
 * 资产/节点/认证/权限失败 toast 随 locale，切换语言不重拉资产也不重连 SSE，auto 模式跟随浏览器语言。
 */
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

interface FetchPlan {
  authFailMessage?: string
  skillsFailMessage?: string
  nodesFailMessage?: string
}

async function withLocaleProvider(
  locale: 'en' | 'zh-CN' | null,
  plan: FetchPlan,
  fn: (ctx: { store: () => HelmxStoreValue; getCount: (path: string) => number }) => Promise<void>,
): Promise<void> {
  if (locale === null) localStorage.removeItem('helmx:locale')
  else localStorage.setItem('helmx:locale', locale)

  const fetchStub = stubFetchJson(
    [
      {
        match: '/api/auth/status',
        respond: () =>
          plan.authFailMessage !== undefined
            ? jsonOk({ error: { code: 'unavailable', message: plan.authFailMessage } }, 500)
            : { configured: true, authenticated: true },
      },
      {
        match: '/api/events',
        respond: ({ signal }: RecordedFetchCall) =>
          new Response(
            hangingEventStream(
              (send) => { send(encoder.encode(makeSnapshotFrame({ bootId: 'locale-test-boot', seq: 1 }))) },
              { signal },
            ),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
      },
      {
        match: '/api/skills',
        respond: () =>
          plan.skillsFailMessage !== undefined
            ? jsonOk({ error: { code: 'skills_down', message: plan.skillsFailMessage } }, 503)
            : [],
      },
      {
        match: '/api/nodes',
        respond: () =>
          plan.nodesFailMessage !== undefined
            ? jsonOk({ error: { code: 'nodes_down', message: plan.nodesFailMessage } }, 503)
            : [],
      },
    ],
    { fallback: [] },
  )

  let current: HelmxStoreValue | undefined
  const Probe = (): React.ReactNode => {
    current = useHelmxStore()
    return e('div', { 'data-probe': 'locale' })
  }
  const getCount = (path: string) => fetchStub.calls.filter((c) => c.method === 'GET' && c.url === path).length

  try {
    await withMountedRoot(e(HelmxStoreProvider, null, e(Probe)), async () => {
      await fn({ store: () => current!, getCount })
    })
  } finally {
    fetchStub.restore()
    localStorage.removeItem('helmx:locale')
  }
}

test('zh-CN 持久化偏好：资产失败 toast 用中文标题，错误协议正文原样不译', async () => {
  await withLocaleProvider('zh-CN', { skillsFailMessage: 'skills backend down' }, async ({ store }) => {
    await waitForCondition(() => store().assetsLoaded && store().notices.length > 0)
    assert.ok(store().locale === 'zh-CN' && document.documentElement.lang === 'zh-CN')
    const notice = store().notices.find((n) => n.title === '技能加载失败')
    assert.ok(notice !== undefined && notice.body === 'skills backend down')
  })
})

test('缺省 locale 为 en：同一失败用英文标题，错误正文同样原样', async () => {
  await withLocaleProvider(null, { skillsFailMessage: 'skills backend down' }, async ({ store }) => {
    await waitForCondition(() => store().assetsLoaded && store().notices.length > 0)
    assert.equal(store().locale, 'en')
    const notice = store().notices.find((n) => n.title === 'Skills failed to load')
    assert.ok(notice !== undefined && notice.body === 'skills backend down')
  })
})

test('切换语言：不重新请求静态资产、不重连 SSE；切换后新失败 toast 用新语言且偏好落盘', async () => {
  await withLocaleProvider(null, { nodesFailMessage: 'nodes backend down' }, async ({ store, getCount }) => {
    await waitForCondition(() => store().assetsLoaded)
    const profileCalls = getCount('/api/profiles')
    const skillsCalls = getCount('/api/skills')
    const eventsCalls = getCount('/api/events')
    assert.ok(profileCalls >= 1 && skillsCalls >= 1 && eventsCalls >= 1)

    await act(async () => store().setLocale('zh-CN'))
    await flushMacrotask(25)
    assert.ok(store().locale === 'zh-CN' && localStorage.getItem('helmx:locale') === 'zh-CN' &&
      document.documentElement.lang === 'zh-CN')
    assert.ok(getCount('/api/profiles') === profileCalls && getCount('/api/skills') === skillsCalls &&
      getCount('/api/events') === eventsCalls)

    await act(async () => { await store().refreshNodes() })
    const notice = store().notices.find((n) => n.title === '计算节点加载失败')
    assert.ok(notice !== undefined && notice.body === 'nodes backend down')
  })
})

test('后台通知权限被拒：警告 toast 随 locale（zh-CN）', async () => {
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
      assert.ok(notice !== undefined && notice.body === '请在浏览器站点设置中允许通知后重新开启。')
      assert.equal(store().quietNotifyEnabled, false)
    })
  } finally {
    ;(globalThis as Record<string, unknown>).Notification = origNotif
  }
})

test('内核连接失败：authError 前缀随 locale，协议错误详情原样', async () => {
  await withLocaleProvider('zh-CN', { authFailMessage: 'hub unreachable' }, async ({ store }) => {
    await waitForCondition(() => store().authReady)
    assert.ok(store().authError?.startsWith('无法连接 Helmx 内核：') && store().authError?.endsWith('hub unreachable'))
  })
})

function withBrowserLanguages(initial: string[],
  fn: (setLangs: (next: string[]) => void) => Promise<void>): Promise<void> {
  const origProtoLangs = Object.getOwnPropertyDescriptor(Navigator.prototype, 'languages')
  const origProtoLang = Object.getOwnPropertyDescriptor(Navigator.prototype, 'language')
  const origInstLangs = Object.getOwnPropertyDescriptor(navigator, 'languages')
  const origInstLang = Object.getOwnPropertyDescriptor(navigator, 'language')
  let current = initial
  Object.defineProperty(navigator, 'languages', { configurable: true, get: () => current })
  Object.defineProperty(navigator, 'language', { configurable: true, get: () => current[0] ?? 'en' })
  return fn((next) => { current = next }).finally(() => {
    if (origInstLangs) Object.defineProperty(navigator, 'languages', origInstLangs)
    else delete (navigator as unknown as Record<string, unknown>).languages
    if (origInstLang) Object.defineProperty(navigator, 'language', origInstLang)
    else delete (navigator as unknown as Record<string, unknown>).language
    if (origProtoLangs) Object.defineProperty(Navigator.prototype, 'languages', origProtoLangs)
    if (origProtoLang) Object.defineProperty(Navigator.prototype, 'language', origProtoLang)
  })
}

test('auto 语言模式：跟随 navigator.languages 与 languagechange，手动覆盖后不再被浏览器语言覆盖', async () => {
  await withBrowserLanguages(['en-US'], async (setLangs) => {
    await withLocaleProvider(null, {}, async ({ store }) => {
      await waitForCondition(() => store().assetsLoaded)
      assert.equal(store().localePreference, 'auto')
      assert.equal(store().locale, 'en')
      assert.equal(document.documentElement.lang, 'en')
      assert.equal(localStorage.getItem('helmx:locale'), null)

      setLangs(['zh-CN', 'en-US'])
      await act(async () => window.dispatchEvent(new Event('languagechange')))
      await flushMacrotask(25)
      assert.equal(store().localePreference, 'auto')
      assert.equal(store().locale, 'zh-CN')
      assert.equal(document.documentElement.lang, 'zh-CN')
      assert.equal(localStorage.getItem('helmx:locale'), null)

      await act(async () => store().setLocalePreference?.('en'))
      await flushMacrotask(25)
      assert.equal(store().localePreference, 'en')
      assert.equal(store().locale, 'en')
      assert.equal(localStorage.getItem('helmx:locale'), 'en')

      setLangs(['zh-TW'])
      await act(async () => window.dispatchEvent(new Event('languagechange')))
      await flushMacrotask(25)
      assert.equal(store().localePreference, 'en')
      assert.equal(store().locale, 'en')
      assert.equal(document.documentElement.lang, 'en')

      await act(async () => store().setLocalePreference?.('auto'))
      await flushMacrotask(25)
      assert.ok(store().localePreference === 'auto' && localStorage.getItem('helmx:locale') === null &&
        store().locale === 'zh-CN' && document.documentElement.lang === 'zh-CN')
    })
  })
})
