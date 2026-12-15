import type { BrowserNotificationPermission } from '../shell/quiet-notify-model.js'

const SERVICE_WORKER_SCRIPT_URL = '/sw.js'
const SERVICE_WORKER_SCOPE = '/'
const NOTIFICATION_ICON_URL = '/icon-192.png'
const NOTIFICATION_BADGE_URL = '/notification-badge-96.png'
const MAX_CLICK_HANDLERS = 100

export type BrowserNotificationNavigator = (url: string) => void

export interface BrowserNotificationRequest {
  title: string
  body?: string
  tag?: string
  url?: string
  onClick?: () => void
}

function warnFailure(context: string, error: unknown): void {
  if (typeof console !== 'undefined' && typeof console.warn === 'function') {
    console.warn(`[helmx:notification] ${context}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function getSwContainer(): ServiceWorkerContainer | null {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null
  try {
    const c = navigator.serviceWorker
    return c != null && typeof c === 'object' ? c : null
  } catch (err) {
    warnFailure('navigator.serviceWorker access failed', err)
    return null
  }
}

export class BrowserNotificationClient {
  private cachedReg: ServiceWorkerRegistration | null = null
  private regPromise: Promise<ServiceWorkerRegistration | null> | null = null
  private msgContainer: ServiceWorkerContainer | null = null
  private clickIdSeq = 0
  private swGen = 0
  private readonly clickHandlers = new Map<string, () => void>()
  private navigator: BrowserNotificationNavigator | null = null

  private readonly onSwMessage = (event: Event): void => {
    const data = (event as MessageEvent<unknown>).data
    if (!data || typeof data !== 'object') return
    const payload = data as { type?: unknown; url?: unknown; clickId?: unknown }
    if (payload.type !== 'helmx:notification-click') return
    const clickId = typeof payload.clickId === 'string' && payload.clickId ? payload.clickId : undefined
    const handler = clickId ? this.clickHandlers.get(clickId) : undefined
    if (clickId) this.clickHandlers.delete(clickId)
    if (handler) { handler(); return }
    this.navigateRelative(payload.url)
  }

  private navigateRelative(url: unknown): void {
    if (typeof url === 'string' && url.startsWith('/#')) this.navigator?.(url)
  }

  private ensureMessageListener(c: ServiceWorkerContainer): void {
    if (this.msgContainer === c) return
    this.detachMessageListener()
    if (typeof c.addEventListener !== 'function') return
    try { c.addEventListener('message', this.onSwMessage); this.msgContainer = c }
    catch (err) { warnFailure('serviceWorker message listener registration failed', err) }
  }

  private detachMessageListener(): void {
    if (this.msgContainer && typeof this.msgContainer.removeEventListener === 'function') {
      try { this.msgContainer.removeEventListener('message', this.onSwMessage) }
      catch (err) { warnFailure('serviceWorker message listener cleanup failed', err) }
    }
    this.msgContainer = null
  }

  private registerClickHandler(onClick: () => void): string {
    const id = `helmx-click-${++this.clickIdSeq}`
    this.clickHandlers.set(id, onClick)
    while (this.clickHandlers.size > MAX_CLICK_HANDLERS) {
      const oldest = this.clickHandlers.keys().next().value
      if (oldest === undefined) break
      this.clickHandlers.delete(oldest)
    }
    return id
  }

  private showViaSw(reg: ServiceWorkerRegistration, req: BrowserNotificationRequest): boolean {
    if (reg.active == null || typeof reg.showNotification !== 'function') return false
    const c = getSwContainer()
    if (c) this.ensureMessageListener(c)
    const clickId = req.onClick ? this.registerClickHandler(req.onClick) : undefined
    try {
      const pending = reg.showNotification(req.title, {
        body: req.body, tag: req.tag, icon: NOTIFICATION_ICON_URL, badge: NOTIFICATION_BADGE_URL,
        data: { url: req.url ?? '/', ...(clickId ? { clickId } : {}) },
      })
      if (pending !== undefined && typeof (pending as Promise<unknown>).catch === 'function') {
        void (pending as Promise<unknown>).catch((err) => { if (clickId) this.clickHandlers.delete(clickId); warnFailure('async reg.showNotification rejected', err) })
      }
      return true
    } catch (err) {
      if (clickId) this.clickHandlers.delete(clickId)
      warnFailure('reg.showNotification threw', err)
      return false
    }
  }

  private async fallbackViaExistingSw(req: BrowserNotificationRequest, gen: number): Promise<void> {
    const c = getSwContainer()
    if (!c || typeof c.getRegistration !== 'function') return
    try {
      let reg = await c.getRegistration(SERVICE_WORKER_SCOPE)
      if (gen !== this.swGen) return
      if ((reg == null || reg.active == null) && c.ready != null) { reg = await c.ready; if (gen !== this.swGen) return }
      if (!reg) return
      this.cachedReg = reg
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') this.showViaSw(reg, req)
    } catch (err) { warnFailure('fallback serviceWorker getRegistration failed', err) }
  }

  registerNavigator(handler: BrowserNotificationNavigator | null): () => void {
    this.navigator = handler
    return () => { if (this.navigator === handler) this.navigator = null }
  }

  async registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
    const c = getSwContainer()
    if (!c || typeof c.register !== 'function') return null
    this.ensureMessageListener(c)
    if (this.cachedReg) return this.cachedReg
    if (this.regPromise) return this.regPromise
    const gen = this.swGen
    let task!: Promise<ServiceWorkerRegistration | null>
    task = (async () => {
      try {
        const reg = await c.register(SERVICE_WORKER_SCRIPT_URL, { scope: SERVICE_WORKER_SCOPE })
        if (gen !== this.swGen) return null
        return (this.cachedReg = reg ?? null)
      } catch (err) {
        warnFailure('serviceWorker register failed', err)
        return null
      } finally {
        if (gen === this.swGen && this.regPromise === task) this.regPromise = null
      }
    })()
    return (this.regPromise = task)
  }

  async requestPermission(): Promise<BrowserNotificationPermission> {
    if (typeof Notification === 'undefined') return 'unsupported'
    let perm: BrowserNotificationPermission
    try { perm = (await Notification.requestPermission()) ?? readBrowserNotificationPermission() }
    catch (err) { warnFailure('Notification.requestPermission threw', err); perm = readBrowserNotificationPermission() }
    if (perm === 'granted' && !this.cachedReg && typeof navigator !== 'undefined' && 'serviceWorker' in navigator) void this.registerServiceWorker()
    return perm
  }

  showNotification(req: BrowserNotificationRequest): boolean {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false
    if (this.cachedReg?.active != null && typeof this.cachedReg.showNotification === 'function') return this.showViaSw(this.cachedReg, req)
    try {
      const n = new Notification(req.title, { body: req.body, tag: req.tag, icon: NOTIFICATION_ICON_URL })
      if (req.onClick) n.onclick = () => { window.focus(); req.onClick!() }
      else if (typeof req.url === 'string' && req.url.startsWith('/#')) { const url = req.url; n.onclick = () => { window.focus(); this.navigateRelative(url) } }
      return true
    } catch (err) {
      warnFailure('new Notification fallback threw', err)
      const c = getSwContainer()
      if (c && typeof c.getRegistration === 'function') void this.fallbackViaExistingSw(req, this.swGen)
      return false
    }
  }

  reset(): void {
    this.swGen += 1
    this.cachedReg = this.regPromise = this.navigator = null
    this.clickHandlers.clear()
    this.clickIdSeq = 0
    this.detachMessageListener()
  }
}

export const createBrowserNotificationClient = (): BrowserNotificationClient => new BrowserNotificationClient()
export const browserNotificationClient = createBrowserNotificationClient()
export const registerBrowserNotificationNavigator = (h: BrowserNotificationNavigator | null): (() => void) => browserNotificationClient.registerNavigator(h)
export const registerBrowserNotificationServiceWorker = (): Promise<ServiceWorkerRegistration | null> => browserNotificationClient.registerServiceWorker()
export const readBrowserNotificationPermission = (): BrowserNotificationPermission => (typeof Notification === 'undefined' ? 'unsupported' : Notification.permission)
export const isPageActive = (doc?: Pick<Document, 'hidden' | 'hasFocus'> | null): boolean => {
  const t = doc === undefined ? (typeof document === 'undefined' ? null : document) : doc
  return t !== null && !t.hidden && (typeof t.hasFocus === 'function' ? t.hasFocus() : false)
}
export const requestBrowserNotificationPermission = (): Promise<BrowserNotificationPermission> => browserNotificationClient.requestPermission()
export const showBrowserNotification = (req: BrowserNotificationRequest): boolean => browserNotificationClient.showNotification(req)
