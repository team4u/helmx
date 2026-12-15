import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { UiStateProvider, UiStateStore, type UiStateStorageLike } from '@helmx/ui'
import { actClick, createMemoryStorage, ensureHappyDom, flushMicrotasks, mountDomRoot, resetHappyDom, type MountedDomRoot } from './helpers/dom-harness.js'
import { makeTestStore, type TestStoreOverrides } from './helpers/store.js'
import {
  APPEARANCE_STATE_KEY, APPEARANCE_STATE_OWNER, DEFAULT_APPEARANCE_PREFERENCES,
  applyDocumentAppearance, areAppearancePreferencesEqual, isDefaultAppearancePreferences,
  normalizeLocalePreference, normalizeReadingFontSize, normalizeThemePreference,
  normalizeUiDensity, parseAppearancePreferences,
} from '../src/ui/appearance-preferences.js'

ensureHappyDom()
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { AppearancePreferencesSync } = await import('../src/ui/AppearancePreferencesSync.js')
const { AppearancePreferencesPanel } = await import('../src/ui/AppearancePreferencesPanel.js')
const { AppearanceMenuButton } = await import('../src/ui/AppearanceMenuButton.js')

const e = React.createElement
const createdMounts: MountedDomRoot[] = []
const createdAppStores: Array<ReturnType<typeof makeTestStore>> = []
const createdUiStores: UiStateStore[] = []
const origNotification = (globalThis as Record<string, unknown>).Notification

const makeUiStore = (local: UiStateStorageLike = createMemoryStorage(), session: UiStateStorageLike = createMemoryStorage()) => {
  const s = new UiStateStore({ localStorage: local, sessionStorage: session, autoBindUnload: false })
  createdUiStores.push(s)
  return s
}
const makeAppStore = (overrides: TestStoreOverrides = {}) => {
  const s = makeTestStore({ locale: 'en', ...overrides })
  createdAppStores.push(s)
  return s
}
const mountTracked = async (el: React.ReactElement) => {
  const r = await mountDomRoot(el)
  createdMounts.push(r)
  return r
}
const mountMenu = (appStore: ReturnType<typeof makeTestStore>) =>
  mountTracked(e(HostStoreProviders, { value: appStore }, e(AppearancePreferencesSync), e(AppearanceMenuButton, { portalled: false })))

async function clickSegment(root: ParentNode, label: string): Promise<void> {
  const el = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((i) => i.textContent?.trim() === label)!
  assert.ok(el !== undefined, `Expected tab "${label}"`)
  await act(async () => {
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }))
    el.click()
  })
  await flushMicrotasks()
}

function installFakeNotification(permission: NotificationPermission): void {
  class FakeNotification {
    static permission: NotificationPermission = permission
    static requestPermission = async (): Promise<NotificationPermission> => permission
  }
  ;(globalThis as Record<string, unknown>).Notification = FakeNotification
}

afterEach(() => {
  while (createdMounts.length > 0) createdMounts.pop()!.unmount()
  while (createdAppStores.length > 0) createdAppStores.pop()!.dispose()
  while (createdUiStores.length > 0) createdUiStores.pop()!.dispose()
  delete document.documentElement.dataset.density
  delete document.documentElement.dataset.fontSize
  delete document.documentElement.dataset.theme
  if (origNotification === undefined) delete (globalThis as Record<string, unknown>).Notification
  else (globalThis as Record<string, unknown>).Notification = origNotification
  for (const k of ['helmx:locale', 'helmx:theme', 'helmx:quiet-notify']) localStorage.removeItem(k)
  resetHappyDom()
})

describe('appearance-preferences pure helpers', () => {
  test('normalizes valid values, rejects invalid inputs, and stamps DOM attributes', () => {
    for (const [v, exp] of [['comfortable', 'comfortable'], ['standard', 'standard'], ['compact', 'compact'], ['huge', 'standard'], [undefined, 'standard']] as const) {
      assert.equal(normalizeUiDensity(v), exp)
    }
    for (const [v, exp] of [['sm', 'sm'], ['md', 'md'], ['lg', 'lg'], ['xl', 'md'], [123, 'md']] as const) {
      assert.equal(normalizeReadingFontSize(v), exp)
    }
    for (const [v, exp] of [['dark', 'dark'], ['light', 'light'], ['invalid', 'system']] as const) {
      assert.equal(normalizeThemePreference(v), exp)
    }
    for (const [v, exp] of [['zh-CN', 'zh-CN'], ['en', 'en'], ['fr', 'auto']] as const) {
      assert.equal(normalizeLocalePreference(v), exp)
    }
    assert.deepEqual(parseAppearancePreferences(null), DEFAULT_APPEARANCE_PREFERENCES)
    assert.deepEqual(parseAppearancePreferences(['compact']), DEFAULT_APPEARANCE_PREFERENCES)
    assert.deepEqual(parseAppearancePreferences({ density: 'compact', fontSize: 'lg' }), { density: 'compact', fontSize: 'lg' })
    assert.deepEqual(parseAppearancePreferences({ density: 'bad', fontSize: 'sm' }), { density: 'standard', fontSize: 'sm' })
    assert.ok(isDefaultAppearancePreferences(DEFAULT_APPEARANCE_PREFERENCES) && !areAppearancePreferencesEqual({ density: 'compact', fontSize: 'md' }, DEFAULT_APPEARANCE_PREFERENCES))

    applyDocumentAppearance({ density: 'comfortable', fontSize: 'lg' }, document)
    assert.deepEqual([document.documentElement.dataset.density, document.documentElement.dataset.fontSize], ['comfortable', 'lg'])
    applyDocumentAppearance(DEFAULT_APPEARANCE_PREFERENCES, document)
    assert.deepEqual([document.documentElement.dataset.density, document.documentElement.dataset.fontSize], ['standard', 'md'])
  })
})

describe('AppearancePreferencesSync & AppearanceMenuButton', () => {
  test('syncs defaults, integrates theme/density/font/language/notifications, and persists across remounts', async () => {
    installFakeNotification('granted')
    const sharedLocal = createMemoryStorage()
    const uiStore1 = makeUiStore(sharedLocal)
    const appStore1 = makeAppStore({ locale: 'en', localePreference: 'en', quietNotifyEnabled: false })
    Object.defineProperty(appStore1, 'uiState', { value: uiStore1, configurable: true })

    const mount1 = await mountMenu(appStore1)
    assert.ok(document.documentElement.dataset.density === 'standard' && document.documentElement.dataset.fontSize === 'md')

    const trigger = mount1.host.querySelector<HTMLButtonElement>('button[aria-label="Preferences"]')!
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    await actClick(trigger); await flushMicrotasks()
    assert.equal(trigger.getAttribute('aria-expanded'), 'true')

    const popover = mount1.host.querySelector('.helmx-popover-content.appearance-preferences-popover')!
    assert.ok(popover !== null && popover.getAttribute('data-swipe-ignore') === 'true' && popover.querySelector('[data-appearance-reset="true"]') === null)

    await clickSegment(popover, 'Compact')
    assert.equal(document.documentElement.dataset.density, 'compact')
    await clickSegment(popover, 'Large')
    assert.equal(document.documentElement.dataset.fontSize, 'lg')
    await clickSegment(popover, 'Dark')
    assert.ok(appStore1.getSnapshot().themePreference === 'dark' && document.documentElement.dataset.theme === 'dark')
    await clickSegment(popover, '简体中文')
    assert.ok(appStore1.getSnapshot().localePreference === 'zh-CN' && appStore1.getSnapshot().locale === 'zh-CN' && popover.textContent?.includes('界面语言') && popover.textContent?.includes('后台通知'))

    const notifySwitch = popover.querySelector<HTMLButtonElement>('[role="switch"]')!
    assert.equal(notifySwitch.getAttribute('aria-checked'), 'false')
    await actClick(notifySwitch); await flushMicrotasks()
    assert.ok(appStore1.getSnapshot().quietNotifyEnabled === true && notifySwitch.getAttribute('aria-checked') === 'true')
    assert.equal(popover.querySelector<HTMLButtonElement>('[data-appearance-reset="true"]')?.textContent?.trim(), '重置外观')

    uiStore1.flushAll()
    const raw = sharedLocal.getItem(`helmx:state:v1:${APPEARANCE_STATE_OWNER}:${APPEARANCE_STATE_KEY}`)
    assert.ok(raw !== null && raw.includes('"compact"') && raw.includes('"lg"'))

    mount1.unmount()
    delete document.documentElement.dataset.density
    delete document.documentElement.dataset.fontSize
    await mountTracked(e(UiStateProvider, { store: makeUiStore(sharedLocal) }, e(AppearancePreferencesSync)))
    assert.ok(document.documentElement.dataset.density === 'compact' && document.documentElement.dataset.fontSize === 'lg')
  })

  test('reset restores theme(system)+density+fontSize while preserving locale/notify, supports theme-only reset, and Escape restores focus', async () => {
    installFakeNotification('granted')
    const appStore = makeAppStore({ locale: 'zh-CN', localePreference: 'zh-CN', themePreference: 'dark', quietNotifyEnabled: true })
    const m = await mountMenu(appStore)
    const trigger = m.host.querySelector<HTMLButtonElement>('button[aria-label="偏好设置"]')!
    await act(async () => { trigger.focus() })
    await actClick(trigger); await flushMicrotasks()

    const popover = m.host.querySelector<HTMLElement>('.helmx-popover-content')!
    for (const txt of ['偏好设置', '界面密度', '正文字号', '界面语言', '后台通知']) assert.ok(popover.textContent?.includes(txt))
    await clickSegment(popover, '舒适')
    assert.equal(document.documentElement.dataset.density, 'comfortable')

    await actClick(popover.querySelector<HTMLButtonElement>('[data-appearance-reset="true"]')!)
    await flushMicrotasks()
    assert.deepEqual([appStore.getSnapshot().themePreference, document.documentElement.dataset.density, document.documentElement.dataset.fontSize], ['system', 'standard', 'md'])
    assert.ok(appStore.getSnapshot().localePreference === 'zh-CN' && appStore.getSnapshot().quietNotifyEnabled === true && popover.querySelector('[data-appearance-reset="true"]') === null)

    await act(async () => { popover.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    await flushMicrotasks()
    assert.ok(trigger.getAttribute('aria-expanded') === 'false' && document.activeElement === trigger)

    const lightStore = makeAppStore({ locale: 'en', localePreference: 'en', themePreference: 'light' })
    const m2 = await mountMenu(lightStore)
    await actClick(m2.host.querySelector<HTMLButtonElement>('button[aria-label="Preferences"]')!)
    await flushMicrotasks()
    const p2 = m2.host.querySelector<HTMLElement>('.helmx-popover-content')!
    await actClick(p2.querySelector<HTMLButtonElement>('[data-appearance-reset="true"]')!)
    await flushMicrotasks()
    assert.ok(lightStore.getSnapshot().themePreference === 'system' && lightStore.getSnapshot().localePreference === 'en' && p2.querySelector('[data-appearance-reset="true"]') === null)
  })

  test('supports controlled anchored mobile popover inside portalContainer, denied notification permission hint, and standalone panel', async () => {
    const appStore = makeAppStore({ locale: 'en', localePreference: 'auto' })
    function MobileAnchoredHarness(): React.JSX.Element {
      const [open, setOpen] = React.useState(false)
      const [portalContainer, setPortalContainer] = React.useState<HTMLDivElement | null>(null)
      const anchorRef = React.useRef<HTMLButtonElement | null>(null)
      return e('div', { ref: setPortalContainer, className: 'helmx-shell has-mobile-bottom-nav' },
        e('button', { ref: anchorRef, type: 'button', 'data-testid': 'mobile-anchor-settings', onClick: () => setOpen(true) }, 'Settings'),
        e(AppearanceMenuButton, { open, onOpenChange: setOpen, anchorRef, returnFocusRef: anchorRef, hideTrigger: true, menuSide: 'top', menuAlign: 'end', sideOffset: 8, portalContainer }))
    }
    const m1 = await mountTracked(e(HostStoreProviders, { value: appStore }, e(MobileAnchoredHarness)))
    const shell = m1.host.querySelector<HTMLElement>('.helmx-shell')!
    const anchorBtn = m1.host.querySelector<HTMLButtonElement>('[data-testid="mobile-anchor-settings"]')!
    anchorBtn.focus()
    await actClick(anchorBtn); await flushMicrotasks()
    const pop = shell.querySelector<HTMLElement>('.helmx-popover-content.appearance-preferences-popover')!
    assert.ok(pop !== null && pop.getAttribute('data-swipe-ignore') === 'true')
    await act(async () => { pop.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    await flushMicrotasks()
    assert.ok(shell.querySelector('.appearance-preferences-popover') === null && document.activeElement === anchorBtn)

    installFakeNotification('denied')
    const deniedStore = makeAppStore({ locale: 'en', quietNotifyEnabled: false })
    const m2 = await mountMenu(deniedStore)
    await actClick(m2.host.querySelector<HTMLButtonElement>('button[aria-label="Preferences"]')!)
    await flushMicrotasks()
    const p2 = m2.host.querySelector<HTMLElement>('.helmx-popover-content')!
    const sw = p2.querySelector<HTMLButtonElement>('[role="switch"]')!
    assert.ok(p2.textContent?.includes('Browser permission not granted'))
    await actClick(sw); await flushMicrotasks()
    assert.ok(deniedStore.getSnapshot().quietNotifyEnabled === false && sw.getAttribute('aria-checked') === 'false' && deniedStore.getNotices().some((n) => n.level === 'warning'))

    const m3 = await mountTracked(e(UiStateProvider, { store: makeUiStore() }, e(AppearancePreferencesPanel)))
    assert.ok(m3.host.querySelectorAll('[role="tab"]').length === 6 && m3.host.querySelector('[role="switch"]') === null)
    await clickSegment(m3.host, 'Small')
    assert.equal(document.documentElement.dataset.fontSize, 'sm')
  })
})
