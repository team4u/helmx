/**
 * 浏览器 Notification、Service Worker 注册、sw.js 沙箱与 isPageActive DOM 边界测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { test } from 'vitest'
import { flushMicrotasks } from './helpers/dom-harness.js'

const {
  browserNotificationClient,
  isPageActive,
  readBrowserNotificationPermission,
  registerBrowserNotificationNavigator,
  registerBrowserNotificationServiceWorker,
  requestBrowserNotificationPermission,
  showBrowserNotification,
} = await import('../src/lib/browser-notification.js')

const SW_PATH = fileURLToPath(new URL('../public/sw.js', import.meta.url))

interface FakeNotifInstance {
  title: string
  options: NotificationOptions
  onclick: ((event: Event) => void) | null
}
interface FakeNotifConfig {
  permission: NotificationPermission
  requestOutcome?: NotificationPermission | 'throw'
  constructThrows?: boolean | Error
}
interface SwNotif {
  title: string
  options: NotificationOptions & { badge?: string; data?: { url?: string; clickId?: string } }
}

function installFakeNotification(config: FakeNotifConfig): FakeNotifInstance[] {
  const instances: FakeNotifInstance[] = []
  class FakeNotification {
    static permission: NotificationPermission = config.permission
    static requestPermission(): Promise<NotificationPermission> {
      if (config.requestOutcome === 'throw') return Promise.reject(new Error('request failed'))
      return Promise.resolve(config.requestOutcome ?? config.permission)
    }
    onclick: ((event: Event) => void) | null = null
    constructor(public title: string, public options: NotificationOptions) {
      if (config.constructThrows === true) throw new Error('constructor failed')
      if (config.constructThrows instanceof Error) throw config.constructThrows
      instances.push(this)
    }
  }
  ;(globalThis as Record<string, unknown>).Notification = FakeNotification
  return instances
}

const uninstallNotification = (): void => { delete (globalThis as Record<string, unknown>).Notification }

function installFakeServiceWorker(options: {
  active?: boolean
  registerError?: Error
  getRegistrationResult?: ServiceWorkerRegistration | undefined
  showNotificationBehavior?: 'resolve' | 'reject' | 'throw'
} = {}) {
  const originalDesc = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
  const registerCalls: Array<{ scriptUrl: string; options: RegistrationOptions | undefined }> = []
  const getRegistrationCalls: Array<string | undefined> = []
  const shownNotifications: SwNotif[] = []
  const listeners = new Set<EventListenerOrEventListenerObject>()
  const listenerCounts = { add: 0, remove: 0, activeMessageListeners: 0 }

  const registration = {
    active: options.active === false ? null : ({ state: 'activated' } as ServiceWorker),
    showNotification(title: string, notifOptions: SwNotif['options'] = {}): Promise<void> {
      if (options.showNotificationBehavior === 'throw') throw new Error('showNotification sync failed')
      shownNotifications.push({ title, options: notifOptions })
      return options.showNotificationBehavior === 'reject'
        ? Promise.reject(new Error('showNotification async failed'))
        : Promise.resolve()
    },
  } as unknown as ServiceWorkerRegistration

  const container = {
    register: (scriptUrl: string, regOptions?: RegistrationOptions) => {
      registerCalls.push({ scriptUrl, options: regOptions })
      return options.registerError ? Promise.reject(options.registerError) : Promise.resolve(registration)
    },
    getRegistration: (clientUrl?: string) => {
      getRegistrationCalls.push(clientUrl)
      return Promise.resolve(Object.hasOwn(options, 'getRegistrationResult') ? options.getRegistrationResult : registration)
    },
    addEventListener: (type: string, l: EventListenerOrEventListenerObject) => {
      if (type !== 'message') return
      listenerCounts.add += 1
      listeners.add(l)
      listenerCounts.activeMessageListeners = listeners.size
    },
    removeEventListener: (type: string, l: EventListenerOrEventListenerObject) => {
      if (type !== 'message') return
      listenerCounts.remove += 1
      listeners.delete(l)
      listenerCounts.activeMessageListeners = listeners.size
    },
  }
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, writable: true, value: container })

  return {
    registerCalls,
    getRegistrationCalls,
    shownNotifications,
    listenerCounts,
    registration,
    dispatchMessage: (data: unknown) => {
      const event = { data } as MessageEvent
      for (const l of [...listeners]) typeof l === 'function' ? l(event) : l.handleEvent(event)
    },
    restore: () => {
      browserNotificationClient.reset()
      if (originalDesc !== undefined) Object.defineProperty(navigator, 'serviceWorker', originalDesc)
      else delete (navigator as unknown as Record<string, unknown>).serviceWorker
    },
  }
}

async function withSw<T>(
  swOpts: Parameters<typeof installFakeServiceWorker>[0],
  notifCfg: FakeNotifConfig | null,
  fn: (sw: ReturnType<typeof installFakeServiceWorker>) => Promise<T> | T,
): Promise<T> {
  const sw = installFakeServiceWorker(swOpts)
  if (notifCfg !== null) installFakeNotification(notifCfg)
  try {
    return await fn(sw)
  } finally {
    if (notifCfg !== null) uninstallNotification()
    sw.restore()
  }
}

test('Notification API 权限读取、请求、无 SW 回退与构造异常', async () => {
  uninstallNotification()
  assert.equal(readBrowserNotificationPermission(), 'unsupported')
  assert.equal(await requestBrowserNotificationPermission(), 'unsupported')
  assert.equal(showBrowserNotification({ title: 'x' }), false)

  const defaultInst = installFakeNotification({ permission: 'default', requestOutcome: 'granted' })
  assert.equal(readBrowserNotificationPermission(), 'default')
  assert.equal(await requestBrowserNotificationPermission(), 'granted')
  assert.equal(defaultInst.length, 0)

  installFakeNotification({ permission: 'denied', requestOutcome: 'denied' })
  assert.equal(await requestBrowserNotificationPermission(), 'denied')
  assert.equal(showBrowserNotification({ title: 'Helmx conversation completed' }), false)

  installFakeNotification({ permission: 'granted', requestOutcome: 'throw' })
  assert.equal(await requestBrowserNotificationPermission(), 'granted')

  browserNotificationClient.reset()
  installFakeNotification({ permission: 'granted', constructThrows: true })
  assert.equal(showBrowserNotification({ title: 'x' }), false)

  // Granted without SW falls back to new Notification
  const instances = installFakeNotification({ permission: 'granted' })
  const clicked: string[] = []
  const focused: boolean[] = []
  const origFocus = window.focus
  window.focus = () => { focused.push(true) }
  try {
    const delivered = showBrowserNotification({
      title: 'Helmx conversation completed', body: '#2 重构侧栏', tag: 'helmx-conv-2',
      onClick: () => clicked.push('navigate'),
    })
    assert.ok(delivered && instances.length === 1)
    const n = instances[0]!
    assert.ok(n.title === 'Helmx conversation completed' && n.options.body === '#2 重构侧栏' && n.options.tag === 'helmx-conv-2' && n.options.icon === '/icon-192.png')
    assert.equal(clicked.length, 0)
    n.onclick?.({} as Event)
    assert.deepEqual(clicked, ['navigate'])
    assert.deepEqual(focused, [true])
  } finally {
    window.focus = origFocus
    uninstallNotification()
  }
})

test('Service Worker 幂等注册、失败降级重试、授权后自动非阻塞注册', async () => {
  browserNotificationClient.reset()
  assert.equal(await registerBrowserNotificationServiceWorker(), null)

  await withSw({}, null, async (sw) => {
    const [reg1, reg2] = await Promise.all([registerBrowserNotificationServiceWorker(), registerBrowserNotificationServiceWorker()])
    const reg3 = await registerBrowserNotificationServiceWorker()
    assert.ok(reg1 === sw.registration && reg2 === sw.registration && reg3 === sw.registration)
    assert.deepEqual(sw.registerCalls, [{ scriptUrl: '/sw.js', options: { scope: '/' } }])
    assert.equal(sw.listenerCounts.add, 1)
    assert.equal(sw.listenerCounts.activeMessageListeners, 1)
    browserNotificationClient.reset()
    assert.equal(sw.listenerCounts.remove, 1)
    assert.equal(sw.listenerCounts.activeMessageListeners, 0)
  })

  await withSw({ registerError: new DOMException('Insecure context', 'SecurityError') }, null, async (sw) => {
    assert.equal(await registerBrowserNotificationServiceWorker(), null)
    assert.equal(sw.registerCalls.length, 1)
  })
  await withSw({}, null, async (sw) => {
    assert.equal(await registerBrowserNotificationServiceWorker(), sw.registration)
  })

  await withSw({ active: true }, { permission: 'default', requestOutcome: 'granted' }, async (sw) => {
    assert.equal(await requestBrowserNotificationPermission(), 'granted')
    await flushMicrotasks()
    assert.deepEqual(sw.registerCalls, [{ scriptUrl: '/sw.js', options: { scope: '/' } }])
  })
})

test('SW 激活态 showNotification 投递、点击回传与 navigator 边界、异常清理与 FIFO 淘汰、Android 冷启动补发', async () => {
  // 1) Active SW delivers via showNotification even when new Notification throws; click fires once
  await withSw({ active: true }, { permission: 'granted', constructThrows: new TypeError('Illegal constructor') }, async (sw) => {
    assert.equal(await registerBrowserNotificationServiceWorker(), sw.registration)
    let clickCount = 0
    const delivered = showBrowserNotification({
      title: 'Helmx conversation completed', body: '#42 PWA 通知链路', tag: 'helmx-conv-42', url: '/#/c/42',
      onClick: () => { clickCount += 1 },
    })
    assert.ok(delivered && sw.shownNotifications.length === 1)
    const sent = sw.shownNotifications[0]!
    assert.ok(
      sent.title === 'Helmx conversation completed' && sent.options.body === '#42 PWA 通知链路' &&
        sent.options.tag === 'helmx-conv-42' && sent.options.icon === '/icon-192.png' &&
        sent.options.badge === '/notification-badge-96.png' && sent.options.data?.url === '/#/c/42',
    )
    const clickId = sent.options.data?.clickId
    assert.ok(typeof clickId === 'string' && clickId.length > 0)
    sw.dispatchMessage({ type: 'helmx:notification-click', url: '/#/c/42', tag: 'helmx-conv-42', clickId })
    sw.dispatchMessage({ type: 'helmx:notification-click', url: '/#/c/42', tag: 'helmx-conv-42', clickId })
    assert.equal(clickCount, 1)
  })

  // 2) Fallback navigator only for /# relative paths, never mutates location.hash
  await withSw({ active: true }, null, async (sw) => {
    const origHash = window.location.hash
    const navigated: string[] = []
    const disposeNav = registerBrowserNotificationNavigator((url) => navigated.push(url))
    try {
      window.location.hash = '#/settings/profiles'
      await registerBrowserNotificationServiceWorker()
      sw.dispatchMessage({ type: 'helmx:notification-click', url: '/#/c/99', tag: 'helmx-conv-99' })
      assert.deepEqual(navigated, ['/#/c/99'])
      assert.equal(window.location.hash, '#/settings/profiles')
      for (const msg of [
        { type: 'helmx:notification-click', url: 'https://evil.example/#/c/1' },
        { type: 'helmx:notification-click', url: '/api/health' },
        { type: 'other:event', url: '/#/c/1' },
      ]) sw.dispatchMessage(msg)
      assert.deepEqual(navigated, ['/#/c/99'])
      disposeNav()
      sw.dispatchMessage({ type: 'helmx:notification-click', url: '/#/c/100' })
      assert.deepEqual(navigated, ['/#/c/99'])
    } finally {
      disposeNav()
      window.location.hash = origHash
    }
  })

  // 3) Sync throw & async reject clean up handler; >100 FIFO eviction
  await withSw({ active: true, showNotificationBehavior: 'throw' }, { permission: 'granted', constructThrows: true }, async (sw) => {
    await registerBrowserNotificationServiceWorker()
    let clicked = false
    assert.equal(showBrowserNotification({ title: 'x', onClick: () => { clicked = true } }), false)
    sw.dispatchMessage({ type: 'helmx:notification-click', clickId: 'helmx-click-1', url: '/' })
    assert.equal(clicked, false)
  })
  await withSw({ active: true, showNotificationBehavior: 'reject' }, { permission: 'granted', constructThrows: true }, async (sw) => {
    await registerBrowserNotificationServiceWorker()
    let clicked = false
    assert.equal(showBrowserNotification({ title: 'x', onClick: () => { clicked = true } }), true)
    const clickId = sw.shownNotifications[0]!.options.data?.clickId
    await flushMicrotasks()
    sw.dispatchMessage({ type: 'helmx:notification-click', clickId, url: '/' })
    assert.equal(clicked, false)
  })
  await withSw({ active: true }, { permission: 'granted' }, async (sw) => {
    await registerBrowserNotificationServiceWorker()
    const fired: number[] = []
    for (let i = 1; i <= 105; i += 1) showBrowserNotification({ title: `n-${i}`, url: `/#/c/${i}`, onClick: () => fired.push(i) })
    sw.dispatchMessage({ type: 'helmx:notification-click', clickId: sw.shownNotifications[0]!.options.data?.clickId, url: '/' })
    assert.deepEqual(fired, [])
    sw.dispatchMessage({ type: 'helmx:notification-click', clickId: sw.shownNotifications[104]!.options.data?.clickId, url: '/#/c/105' })
    assert.deepEqual(fired, [105])
  })

  // 4) Android Chrome cold-load fallback: async getRegistration('/') recovery & subsequent sync SW delivery
  browserNotificationClient.reset()
  await withSw({ active: true }, { permission: 'granted', constructThrows: new TypeError('Illegal constructor') }, async (sw) => {
    let clicked = 0
    assert.equal(
      showBrowserNotification({ title: '等待你的处理', body: '待处理输入/审批：#7 测试', tag: 'helmx-conv-7', url: '/#/c/7', onClick: () => { clicked += 1 } }),
      false,
    )
    await flushMicrotasks()
    assert.deepEqual(sw.getRegistrationCalls, ['/'])
    assert.equal(sw.shownNotifications.length, 1)
    assert.ok(sw.shownNotifications[0]!.options.data?.url === '/#/c/7' && sw.shownNotifications[0]!.options.badge === '/notification-badge-96.png')
    sw.dispatchMessage({ type: 'helmx:notification-click', url: '/#/c/7', tag: 'helmx-conv-7', clickId: sw.shownNotifications[0]!.options.data?.clickId })
    assert.equal(clicked, 1)
    assert.equal(showBrowserNotification({ title: 'Helmx conversation completed', body: '#7 测试', tag: 'helmx-conv-7', url: '/#/c/7' }), true)
    assert.equal(sw.shownNotifications.length, 2)
  })
})

test('public/sw.js 沙箱运行时：生命周期接管、优先聚焦同源窗口并 postMessage、无窗口 openWindow 与跨源拦截', async () => {
  const listeners = new Map<string, Array<(event: unknown) => void>>()
  let skipWaitingCalls = 0
  let claimCalls = 0
  let openWindowCalls: string[] = []
  type MockClient = { url: string; focused: boolean; visibilityState: string; focusCalls: number; posted: unknown[]; focus: () => Promise<void>; postMessage: (m: unknown) => void }
  const makeClient = (url: string, focused: boolean): MockClient => {
    const c: MockClient = {
      url, focused, visibilityState: focused ? 'visible' : 'hidden', focusCalls: 0, posted: [],
      focus: async () => { c.focusCalls += 1 },
      postMessage: (m) => { c.posted.push(m) },
    }
    return c
  }
  let mockClients: MockClient[] = []

  const fakeSelf = {
    location: { origin: 'https://helmx.example' },
    skipWaiting: () => { skipWaitingCalls += 1; return Promise.resolve() },
    clients: {
      claim: () => { claimCalls += 1; return Promise.resolve() },
      matchAll: async () => mockClients,
      openWindow: async (href: string) => { openWindowCalls.push(href); return null },
    },
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), fn])
    },
  }
  vm.runInNewContext(readFileSync(SW_PATH, 'utf8'), { self: fakeSelf, URL })
  assert.equal(listeners.has('fetch'), false, 'sw.js 严禁注册 fetch 监听器')

  const fire = async (type: string, event: Record<string, unknown> = {}) => {
    const pending: Promise<unknown>[] = []
    for (const fn of listeners.get(type) ?? []) fn({ ...event, waitUntil: (p: Promise<unknown>) => pending.push(p) })
    await Promise.all(pending)
  }

  await fire('install')
  await fire('activate')
  assert.ok(skipWaitingCalls === 1 && claimCalls === 1)

  const unfocused = makeClient('https://helmx.example/#/settings/profiles', false)
  const focused = makeClient('https://helmx.example/#/c/1', true)
  const foreign = makeClient('https://other.example/', true)
  mockClients = [foreign, unfocused, focused]

  let closed = 0
  await fire('notificationclick', { notification: { tag: 'helmx-conv-12', data: { url: '/#/c/12', clickId: 'c-1' }, close: () => { closed += 1 } } })
  assert.ok(closed === 1 && foreign.posted.length === 0 && unfocused.posted.length === 0 && focused.focusCalls === 1)
  assert.deepEqual(structuredClone(focused.posted), [{ type: 'helmx:notification-click', url: '/#/c/12', tag: 'helmx-conv-12', clickId: 'c-1' }])

  focused.posted.length = 0
  for (const url of ['//evil.example/x', '/\\evil.example/x', 'https://evil.example/#/c/1']) {
    await fire('notificationclick', { notification: { tag: 'helmx-conv-1', data: { url, clickId: 'c-2' }, close: () => {} } })
  }
  assert.deepEqual(focused.posted.map((m) => (m as { url: string }).url), ['/', '/', '/'])

  mockClients = [foreign]
  openWindowCalls = []
  await fire('notificationclick', { notification: { tag: 'helmx-conv-55', data: { url: '/#/c/55', clickId: 'c-3' }, close: () => {} } })
  assert.deepEqual(openWindowCalls, ['https://helmx.example/#/c/55'])
})

test('isPageActive：仅在页面可见且窗口聚焦时返回 true；无 document 或缺 hasFocus 返回 false', () => {
  const origHidden = Object.getOwnPropertyDescriptor(document, 'hidden')
  const origHasFocus = document.hasFocus
  try {
    for (const [hidden, focus, expected] of [
      [false, true, true], [true, true, false], [false, false, false], [true, false, false],
    ] as const) {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
      document.hasFocus = () => focus
      assert.equal(isPageActive(), expected)
    }
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: undefined })
    assert.equal(isPageActive(), false)
  } finally {
    if (origHidden !== undefined) Object.defineProperty(document, 'hidden', origHidden)
    else delete (document as unknown as Record<string, unknown>).hidden
    Object.defineProperty(document, 'hasFocus', { configurable: true, writable: true, value: origHasFocus })
  }
  assert.equal(isPageActive(null), false)
})
