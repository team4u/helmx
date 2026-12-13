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
  normalizeReadingFontSize,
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

function cleanup(): void {
  while (createdMounts.length > 0) createdMounts.pop()!.unmount()
  while (createdAppStores.length > 0) createdAppStores.pop()!.dispose()
  while (createdUiStores.length > 0) createdUiStores.pop()!.dispose()
  delete document.documentElement.dataset.density
  delete document.documentElement.dataset.fontSize
  delete document.documentElement.dataset.theme
  resetHappyDom()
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
  test('syncs defaults on mount, updates DOM & persists across remounts, and supports reset', async () => {
    const sharedLocal = createMemoryStorage()
    const uiStore1 = makeUiStore(sharedLocal)
    const appStore1 = makeTrackedAppStore({ locale: 'en' })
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

    const trigger = mount1.host.querySelector<HTMLButtonElement>('button[aria-label="Appearance"]')!
    assert.ok(trigger !== null)
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')

    await actClick(trigger)
    await flushMicrotasks()
    assert.equal(trigger.getAttribute('aria-expanded'), 'true')

    const popover = mount1.host.querySelector('.helmx-popover-content')!
    assert.ok(popover !== null)

    // Reset button is hidden while already at default
    assert.equal(
      [...popover.querySelectorAll('button')].some((b) => b.textContent?.includes('Reset')),
      false,
    )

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

    // Reset button appears once non-default and restores density + fontSize
    const resetBtn = [...popover.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Reset',
    )
    assert.ok(resetBtn !== undefined)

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

  test('switches locale cleanly (zh-CN), resets to defaults, and closes via Escape restoring focus', async () => {
    const appStore = makeTrackedAppStore({ locale: 'zh-CN' })
    const mount = await mountTracked(
      e(
        HostStoreProviders,
        { value: appStore },
        e(AppearancePreferencesSync),
        e(AppearanceMenuButton, { portalled: false }),
      ),
    )

    const trigger = mount.host.querySelector<HTMLButtonElement>('button[aria-label="外观偏好"]')!
    assert.ok(trigger !== null)
    await act(async () => {
      trigger.focus()
    })
    await actClick(trigger)
    await flushMicrotasks()

    const popover = mount.host.querySelector<HTMLElement>('.helmx-popover-content')!
    assert.ok(popover !== null)
    assert.ok(popover.textContent?.includes('外观与阅读偏好'))
    assert.ok(popover.textContent?.includes('界面密度'))
    assert.ok(popover.textContent?.includes('正文字号'))

    const comfortableBtn = [...popover.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (item) => item.textContent?.trim() === '舒适',
    )!
    await clickSegment(comfortableBtn)
    assert.equal(document.documentElement.dataset.density, 'comfortable')

    const resetBtn = [...popover.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === '恢复默认',
    )!
    assert.ok(resetBtn !== undefined)
    await actClick(resetBtn)
    await flushMicrotasks()
    assert.equal(document.documentElement.dataset.density, 'standard')
    assert.equal(document.documentElement.dataset.fontSize, 'md')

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

  test('AppearancePreferencesPanel works standalone without HelmxStoreProvider', async () => {
    const uiStore = makeUiStore()
    const mount = await mountTracked(
      e(
        UiStateProvider,
        { store: uiStore },
        e(AppearancePreferencesPanel),
      ),
    )

    // Theme section is omitted when host store is absent; density & font-size remain interactive
    const tabs = [...mount.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    assert.equal(tabs.length, 6)
    const smallTab = tabs.find((b) => b.textContent?.trim() === 'Small')!
    await clickSegment(smallTab)
    assert.equal(document.documentElement.dataset.fontSize, 'sm')
  })
})
