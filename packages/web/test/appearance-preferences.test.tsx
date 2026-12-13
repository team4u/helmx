/**
 * Appearance preferences contract & interaction tests:
 * - Pure validation, normalization, defaults, and DOM attribute synchronization;
 * - Immediate DOM updates (`data-density` / `data-font-size`) when toggled via
 *   `AppearanceMenuButton` / `AppearancePreferencesPanel`;
 * - Durable persistence across fresh `UiStateStore` / `AppearancePreferencesSync` remounts;
 * - Theme integration when hosted in `HostStoreProviders` and graceful standalone fallback;
 * - Bilingual `en` / `zh-CN` switching, reset flow, and `Esc` focus restoration.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { UiStateProvider, UiStateStore, type UiStateStorageLike } from '@helmx/ui'
import {
  actClick,
  createMemoryStorage,
  ensureHappyDom,
  flushMicrotasks,
  mountDomRoot,
  resetHappyDom,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { makeTestStore, type TestStoreOverrides } from './helpers/store.js'
import {
  APPEARANCE_STATE_KEY,
  APPEARANCE_STATE_OWNER,
  DEFAULT_APPEARANCE_PREFERENCES,
  applyDocumentAppearance,
  areAppearancePreferencesEqual,
  isDefaultAppearancePreferences,
  normalizeLocalePreference,
  normalizeReadingFontSize,
  normalizeThemePreference,
  normalizeUiDensity,
  parseAppearancePreferences,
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

function makeUiStore(
  local: UiStateStorageLike = createMemoryStorage(),
  session: UiStateStorageLike = createMemoryStorage(),
): UiStateStore {
  const store = new UiStateStore({ localStorage: local, sessionStorage: session, autoBindUnload: false })
  createdUiStores.push(store)
  return store
}

function makeTrackedAppStore(overrides: TestStoreOverrides = {}) {
  const store = makeTestStore({ locale: 'en', ...overrides })
  createdAppStores.push(store)
  return store
}

async function mountTracked(element: React.ReactElement): Promise<MountedDomRoot> {
  const root = await mountDomRoot(element)
  createdMounts.push(root)
  return root
}

async function clickSegment(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }))
    el.click()
  })
  await flushMicrotasks()
}

const origNotification = (globalThis as Record<string, unknown>).Notification

function cleanup(): void {
  while (createdMounts.length > 0) createdMounts.pop()!.unmount()
  while (createdAppStores.length > 0) createdAppStores.pop()!.dispose()
  while (createdUiStores.length > 0) createdUiStores.pop()!.dispose()
  delete document.documentElement.dataset.density
  delete document.documentElement.dataset.fontSize
  delete document.documentElement.dataset.theme
  if (origNotification === undefined) {
    delete (globalThis as Record<string, unknown>).Notification
  } else {
    ;(globalThis as Record<string, unknown>).Notification = origNotification
  }
  localStorage.removeItem('helmx:locale')
  localStorage.removeItem('helmx:theme')
  localStorage.removeItem('helmx:quiet-notify')
  resetHappyDom()
}

function installFakeNotification(permission: NotificationPermission): void {
  class FakeNotification {
    static permission: NotificationPermission = permission
    static requestPermission = async (): Promise<NotificationPermission> => permission
  }
  ;(globalThis as Record<string, unknown>).Notification = FakeNotification
}

afterEach(cleanup)

describe('appearance-preferences pure helpers', () => {
  test('normalizes valid values and rejects invalid inputs to defaults', () => {
    assert.equal(normalizeUiDensity('comfortable'), 'comfortable')
    assert.equal(normalizeUiDensity('standard'), 'standard')
    assert.equal(normalizeUiDensity('compact'), 'compact')
    assert.equal(normalizeUiDensity('huge'), 'standard')
    assert.equal(normalizeUiDensity(undefined), 'standard')

    assert.equal(normalizeReadingFontSize('sm'), 'sm')
    assert.equal(normalizeReadingFontSize('md'), 'md')
    assert.equal(normalizeReadingFontSize('lg'), 'lg')
    assert.equal(normalizeReadingFontSize('xl'), 'md')
    assert.equal(normalizeReadingFontSize(123), 'md')

    assert.equal(normalizeThemePreference('dark'), 'dark')
    assert.equal(normalizeThemePreference('light'), 'light')
    assert.equal(normalizeThemePreference('invalid'), 'system')

    assert.equal(normalizeLocalePreference('zh-CN'), 'zh-CN')
    assert.equal(normalizeLocalePreference('en'), 'en')
    assert.equal(normalizeLocalePreference('fr'), 'auto')

    assert.deepEqual(parseAppearancePreferences(null), DEFAULT_APPEARANCE_PREFERENCES)
    assert.deepEqual(parseAppearancePreferences(['compact']), DEFAULT_APPEARANCE_PREFERENCES)
    assert.deepEqual(
      parseAppearancePreferences({ density: 'compact', fontSize: 'lg' }),
      { density: 'compact', fontSize: 'lg' },
    )
    assert.deepEqual(
      parseAppearancePreferences({ density: 'bad', fontSize: 'sm' }),
      { density: 'standard', fontSize: 'sm' },
    )

    assert.equal(isDefaultAppearancePreferences(DEFAULT_APPEARANCE_PREFERENCES), true)
    assert.equal(
      areAppearancePreferencesEqual({ density: 'compact', fontSize: 'md' }, DEFAULT_APPEARANCE_PREFERENCES),
      false,
    )
  })

  test('applyDocumentAppearance stamps data-density and data-font-size on root', () => {
    applyDocumentAppearance({ density: 'comfortable', fontSize: 'lg' }, document)
    assert.equal(document.documentElement.dataset.density, 'comfortable')
    assert.equal(document.documentElement.dataset.fontSize, 'lg')

    applyDocumentAppearance(DEFAULT_APPEARANCE_PREFERENCES, document)
    assert.equal(document.documentElement.dataset.density, 'standard')
    assert.equal(document.documentElement.dataset.fontSize, 'md')
  })
})

describe('AppearancePreferencesSync & AppearanceMenuButton', () => {
  test('syncs defaults on mount, integrates theme/density/font/language/notifications, and persists across remounts', async () => {
    installFakeNotification('granted')
    const sharedLocal = createMemoryStorage()
    const uiStore1 = makeUiStore(sharedLocal)
    const appStore1 = makeTrackedAppStore({ locale: 'en', localePreference: 'en', quietNotifyEnabled: false })
    Object.defineProperty(appStore1, 'uiState', { value: uiStore1, configurable: true })

    const mount1 = await mountTracked(
      e(
        HostStoreProviders,
        { value: appStore1 },
        e(AppearancePreferencesSync),
        e(AppearanceMenuButton, { portalled: false }),
      ),
    )

    // Initial boot syncs default attributes before user opens menu
    assert.equal(document.documentElement.dataset.density, 'standard')
    assert.equal(document.documentElement.dataset.fontSize, 'md')

    const trigger = mount1.host.querySelector<HTMLButtonElement>('button[aria-label="Preferences"]')!
    assert.ok(trigger !== null)
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')

    await actClick(trigger)
    await flushMicrotasks()
    assert.equal(trigger.getAttribute('aria-expanded'), 'true')

    const popover = mount1.host.querySelector('.helmx-popover-content.appearance-preferences-popover')!
    assert.ok(popover !== null)
    assert.equal(popover.getAttribute('data-swipe-ignore'), 'true')

    // Reset button is hidden while already at default appearance
    assert.ok(popover.querySelector('[data-appearance-reset="true"]') === null)

    const findTab = (name: string): HTMLButtonElement => {
      const btn = [...popover.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
        (item) => item.textContent?.trim() === name,
      )
      assert.ok(btn !== undefined, `Expected tab "${name}"`)
      return btn
    }

    await clickSegment(findTab('Compact'))
    assert.equal(document.documentElement.dataset.density, 'compact')

    await clickSegment(findTab('Large'))
    assert.equal(document.documentElement.dataset.fontSize, 'lg')

    // Theme segmented control switches host theme immediately
    await clickSegment(findTab('Dark'))
    assert.equal(appStore1.getSnapshot().themePreference, 'dark')
    assert.equal(document.documentElement.dataset.theme, 'dark')

    // Language segmented control switches host locale immediately
    await clickSegment(findTab('简体中文'))
    assert.equal(appStore1.getSnapshot().localePreference, 'zh-CN')
    assert.equal(appStore1.getSnapshot().locale, 'zh-CN')
    assert.ok(popover.textContent?.includes('界面语言'))
    assert.ok(popover.textContent?.includes('后台通知'))

    // Background notifications switch toggles quietNotifyEnabled via store
    const notifySwitch = popover.querySelector<HTMLButtonElement>('[role="switch"]')!
    assert.ok(notifySwitch !== null)
    assert.equal(notifySwitch.getAttribute('aria-checked'), 'false')
    await actClick(notifySwitch)
    await flushMicrotasks()
    assert.equal(appStore1.getSnapshot().quietNotifyEnabled, true)
    assert.equal(notifySwitch.getAttribute('aria-checked'), 'true')

    // Reset appearance button appears once non-default
    const resetBtn = popover.querySelector<HTMLButtonElement>('[data-appearance-reset="true"]')!
    assert.ok(resetBtn !== null)
    assert.equal(resetBtn.textContent?.trim(), '重置外观')

    // Flush to storage and verify persistence across a completely fresh UiStateStore + Sync mount
    uiStore1.flushAll()
    const persistedRaw = sharedLocal.getItem(`helmx:state:v1:${APPEARANCE_STATE_OWNER}:${APPEARANCE_STATE_KEY}`)
    assert.ok(persistedRaw !== null && persistedRaw.includes('"compact"') && persistedRaw.includes('"lg"'))

    mount1.unmount()
    delete document.documentElement.dataset.density
    delete document.documentElement.dataset.fontSize

    const uiStore2 = makeUiStore(sharedLocal)
    await mountTracked(
      e(UiStateProvider, { store: uiStore2 }, e(AppearancePreferencesSync)),
    )
    assert.equal(document.documentElement.dataset.density, 'compact')
    assert.equal(document.documentElement.dataset.fontSize, 'lg')
  })

  test('reset restores theme(system) + density + fontSize while preserving locale and notification settings, and Escape restores focus', async () => {
    installFakeNotification('granted')
    const appStore = makeTrackedAppStore({
      locale: 'zh-CN',
      localePreference: 'zh-CN',
      themePreference: 'dark',
      quietNotifyEnabled: true,
    })
    const mount = await mountTracked(
      e(
        HostStoreProviders,
        { value: appStore },
        e(AppearancePreferencesSync),
        e(AppearanceMenuButton, { portalled: false }),
      ),
    )

    const trigger = mount.host.querySelector<HTMLButtonElement>('button[aria-label="偏好设置"]')!
    assert.ok(trigger !== null)
    await act(async () => {
      trigger.focus()
    })
    await actClick(trigger)
    await flushMicrotasks()

    const popover = mount.host.querySelector<HTMLElement>('.helmx-popover-content')!
    assert.ok(popover !== null)
    assert.ok(popover.textContent?.includes('偏好设置'))
    assert.ok(popover.textContent?.includes('界面密度'))
    assert.ok(popover.textContent?.includes('正文字号'))
    assert.ok(popover.textContent?.includes('界面语言'))
    assert.ok(popover.textContent?.includes('后台通知'))

    const comfortableBtn = [...popover.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (item) => item.textContent?.trim() === '舒适',
    )!
    await clickSegment(comfortableBtn)
    assert.equal(document.documentElement.dataset.density, 'comfortable')

    const resetBtn = popover.querySelector<HTMLButtonElement>('[data-appearance-reset="true"]')!
    assert.ok(resetBtn !== null)
    await actClick(resetBtn)
    await flushMicrotasks()

    // Appearance settings reset to defaults
    assert.equal(appStore.getSnapshot().themePreference, 'system')
    assert.equal(document.documentElement.dataset.density, 'standard')
    assert.equal(document.documentElement.dataset.fontSize, 'md')
    // Language and background notifications are preserved, and reset button hides again
    assert.equal(appStore.getSnapshot().localePreference, 'zh-CN')
    assert.equal(appStore.getSnapshot().quietNotifyEnabled, true)
    assert.ok(popover.querySelector('[data-appearance-reset="true"]') === null)

    // Escape closes popover and restores focus to trigger
    await act(async () => {
      popover.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    await flushMicrotasks()
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    assert.ok(document.activeElement === trigger)
  })

  test('shows reset when only theme is non-system and resets theme back to system without touching locale', async () => {
    const appStore = makeTrackedAppStore({
      locale: 'en',
      localePreference: 'en',
      themePreference: 'light',
    })
    const mount = await mountTracked(
      e(
        HostStoreProviders,
        { value: appStore },
        e(AppearancePreferencesSync),
        e(AppearanceMenuButton, { portalled: false }),
      ),
    )

    await actClick(mount.host.querySelector<HTMLButtonElement>('button[aria-label="Preferences"]')!)
    await flushMicrotasks()

    const popover = mount.host.querySelector<HTMLElement>('.helmx-popover-content')!
    const resetBtn = popover.querySelector<HTMLButtonElement>('[data-appearance-reset="true"]')!
    assert.ok(resetBtn !== null)
    await actClick(resetBtn)
    await flushMicrotasks()

    assert.equal(appStore.getSnapshot().themePreference, 'system')
    assert.equal(appStore.getSnapshot().localePreference, 'en')
    assert.ok(popover.querySelector('[data-appearance-reset="true"]') === null)
  })

  test('supports controlled anchored mobile popover inside portalContainer and returns focus to returnFocusRef on Escape', async () => {
    const appStore = makeTrackedAppStore({ locale: 'en', localePreference: 'auto' })

    function MobileAnchoredHarness(): React.JSX.Element {
      const [open, setOpen] = React.useState(false)
      const [portalContainer, setPortalContainer] = React.useState<HTMLDivElement | null>(null)
      const anchorRef = React.useRef<HTMLButtonElement | null>(null)

      return e(
        'div',
        { ref: setPortalContainer, className: 'helmx-shell has-mobile-bottom-nav' },
        e(
          'button',
          {
            ref: anchorRef,
            type: 'button',
            'data-testid': 'mobile-anchor-settings',
            onClick: () => setOpen(true),
          },
          'Settings',
        ),
        e(AppearanceMenuButton, {
          open,
          onOpenChange: setOpen,
          anchorRef,
          returnFocusRef: anchorRef,
          hideTrigger: true,
          menuSide: 'top',
          menuAlign: 'end',
          sideOffset: 8,
          portalContainer,
        }),
      )
    }

    const mount = await mountTracked(
      e(HostStoreProviders, { value: appStore }, e(MobileAnchoredHarness)),
    )

    const shell = mount.host.querySelector<HTMLElement>('.helmx-shell')!
    const anchorBtn = mount.host.querySelector<HTMLButtonElement>('[data-testid="mobile-anchor-settings"]')!
    anchorBtn.focus()
    await actClick(anchorBtn)
    await flushMicrotasks()

    const popover = shell.querySelector<HTMLElement>('.helmx-popover-content.appearance-preferences-popover')!
    assert.ok(popover !== null, 'anchored popover should portal into shell container')
    assert.equal(popover.getAttribute('data-swipe-ignore'), 'true')

    await act(async () => {
      popover.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    await flushMicrotasks()

    assert.ok(shell.querySelector('.appearance-preferences-popover') === null)
    assert.ok(document.activeElement === anchorBtn)
  })

  test('shows honest warning hint and keeps switch off when notification permission is denied', async () => {
    installFakeNotification('denied')
    const appStore = makeTrackedAppStore({ locale: 'en', quietNotifyEnabled: false })
    const mount = await mountTracked(
      e(
        HostStoreProviders,
        { value: appStore },
        e(AppearancePreferencesSync),
        e(AppearanceMenuButton, { portalled: false }),
      ),
    )

    await actClick(mount.host.querySelector<HTMLButtonElement>('button[aria-label="Preferences"]')!)
    await flushMicrotasks()

    const popover = mount.host.querySelector<HTMLElement>('.helmx-popover-content')!
    const notifySwitch = popover.querySelector<HTMLButtonElement>('[role="switch"]')!
    assert.ok(popover.textContent?.includes('Browser permission not granted'))

    await actClick(notifySwitch)
    await flushMicrotasks()
    assert.equal(appStore.getSnapshot().quietNotifyEnabled, false)
    assert.equal(notifySwitch.getAttribute('aria-checked'), 'false')
    assert.ok(appStore.getNotices().some((n) => n.level === 'warning'))
  })

  test('AppearancePreferencesPanel works standalone without HelmxStoreProvider', async () => {
    const uiStore = makeUiStore()
    const mount = await mountTracked(
      e(
        UiStateProvider,
        { store: uiStore },
        e(AppearancePreferencesPanel),
      ),
    )

    // Host-only sections (theme, language, notifications) are omitted when host store is absent
    const tabs = [...mount.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    assert.equal(tabs.length, 6)
    assert.ok(mount.host.querySelector('[role="switch"]') === null)
    const smallTab = tabs.find((b) => b.textContent?.trim() === 'Small')!
    await clickSegment(smallTab)
    assert.equal(document.documentElement.dataset.fontSize, 'sm')
  })
})
