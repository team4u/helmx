/**
 * `<TabSwitcherDialog>` mode-switching & `customBody` extension tests:
 * segmented header modes, sr-only DialogTitle a11y, StatusLight + TabCount on mode tabs,
 * customBody search/list suppression & keyboard isolation, and backwards-compatible default mode.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React from 'react'
import { renderToString } from 'react-dom/server'
import {
  actClick,
  actKey,
  actRender,
  withMountedRoot,
} from './helpers/dom-harness.js'

const { TabSwitcherDialog } = await import('../src/index.js')
import type { TabStripItem, TabSwitcherModeTab } from '../src/index.js'

const e = React.createElement

function makeTabs(count: number): TabStripItem[] {
  return Array.from({ length: count }, (_, idx) => ({
    key: `tab-${idx + 1}`,
    label: `Topic ${idx + 1}`,
    subtitle: `sub-${idx + 1}`,
  }))
}

function mockDesktopViewport(): () => void {
  const origMatchMedia = window.matchMedia
  const origInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia

  return () => {
    window.matchMedia = origMatchMedia
    if (origInnerWidth) Object.defineProperty(window, 'innerWidth', origInnerWidth)
  }
}

test('TabSwitcherDialog SSR: modes >= 2 renders sr-only DialogTitle, SegmentedControl, StatusLight, and TabCount', () => {
  const modes: ReadonlyArray<TabSwitcherModeTab> = [
    {
      id: 'tabs',
      label: 'Tabs',
      count: 4,
    },
    {
      id: 'activity',
      label: 'Activity',
      count: 2,
      statusTone: 'blocked',
      statusLabel: 'Needs attention',
      ariaLabel: 'Activity (2 · Needs attention)',
    },
  ]

  const html = renderToString(
    e(TabSwitcherDialog, {
      open: true,
      inline: true,
      onOpenChange: () => {},
      title: 'Workspace Switcher',
      modes,
      activeMode: 'activity',
      onModeChange: () => {},
      labels: { modesAriaLabel: 'Switch tabs or activity' },
      items: makeTabs(4),
      activeKey: 'tab-1',
      onActivate: () => {},
      customBody: e('div', { className: 'test-activity-panel' }, 'Activity items'),
    }),
  )

  const host = document.createElement('div')
  host.innerHTML = html

  const heading = host.querySelector('.helmx-tab-switcher-heading')!
  assert.ok(heading !== null)
  const srTitle = heading.querySelector('h2.sr-only')
  assert.ok(srTitle !== null, 'sr-only DialogTitle must be rendered for Radix aria-labelledby')
  assert.equal(srTitle.textContent, 'Workspace Switcher')
  assert.ok(heading.querySelector('.helmx-tab-switcher-title') === null)
  assert.ok(heading.querySelector('.helmx-tab-switcher-count') === null)

  const tablist = heading.querySelector<HTMLElement>('[role="tablist"].helmx-tab-switcher-modes')!
  assert.ok(tablist !== null)
  assert.equal(tablist.getAttribute('aria-label'), 'Switch tabs or activity')
  assert.ok(tablist.closest('.helmx-tabs-sm.helmx-tabs-segmented') !== null)

  const triggers = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
  assert.equal(triggers.length, 2)

  const tabsTrigger = triggers[0]!
  assert.equal(tabsTrigger.querySelector('.helmx-tab-switcher-mode-label')?.textContent, 'Tabs')
  assert.equal(tabsTrigger.querySelector('.helmx-tab-count')?.textContent, '4')
  assert.ok(tabsTrigger.querySelector('.helmx-status-light') === null)
  assert.equal(tabsTrigger.getAttribute('data-state'), 'inactive')

  const activityTrigger = triggers[1]!
  assert.equal(activityTrigger.getAttribute('aria-label'), 'Activity (2 · Needs attention)')
  assert.equal(activityTrigger.querySelector('.helmx-tab-switcher-mode-label')?.textContent, 'Activity')
  assert.equal(activityTrigger.querySelector('.helmx-tab-count')?.textContent, '2')
  assert.equal(activityTrigger.getAttribute('data-state'), 'active')

  const statusLight = activityTrigger.querySelector<HTMLElement>('.helmx-status-light')!
  assert.ok(statusLight !== null)
  assert.equal(statusLight.getAttribute('data-tone'), 'blocked')
  assert.equal(statusLight.getAttribute('aria-hidden'), 'true')
  assert.equal(statusLight.getAttribute('title'), 'Needs attention')
  assert.ok(statusLight.classList.contains('helmx-status-light-sm'))
  assert.ok(activityTrigger.querySelector('.helmx-sr-only') === null, 'decorative StatusLight emits no sr-only text')

  // Built-in search and list are skipped when customBody is defined.
  assert.ok(host.querySelector('.helmx-tab-switcher-search') === null)
  assert.ok(host.querySelector('.helmx-tab-switcher-list') === null)
  assert.equal(host.querySelector('.helmx-tab-switcher-body .test-activity-panel')?.textContent, 'Activity items')
})

test('TabSwitcherDialog DOM: controlled & uncontrolled mode switching, count: 0, and aria-labelledby', async () => {
  const modes: ReadonlyArray<TabSwitcherModeTab> = [
    { id: 'tabs', label: 'Tabs', count: 3 },
    { id: 'activity', label: 'Activity', count: 0, statusTone: 'working', statusLabel: 'Running' },
  ]
  const modeChanges: string[] = []
  const items = makeTabs(3)

  function ControlledHarness() {
    const [mode, setMode] = React.useState('tabs')
    return e(TabSwitcherDialog, {
      open: true,
      inline: true,
      onOpenChange: () => {},
      title: 'Tabs & Activity',
      modes,
      activeMode: mode,
      onModeChange: (next) => {
        modeChanges.push(next)
        setMode(next)
      },
      items,
      activeKey: 'tab-2',
      onActivate: () => {},
      customBody:
        mode === 'activity'
          ? e('div', { className: 'test-custom-activity' }, 'Custom Activity Body')
          : undefined,
    })
  }

  await withMountedRoot(e(ControlledHarness), async ({ host, rerender }) => {
    const dialog = host.querySelector<HTMLElement>('.helmx-tab-switcher[role="dialog"]')!
    assert.ok(dialog !== null)
    const labelledBy = dialog.getAttribute('aria-labelledby')
    assert.ok(labelledBy !== null && labelledBy.length > 0)
    const titleEl = document.getElementById(labelledBy)
    assert.ok(titleEl !== null)
    assert.ok(titleEl.classList.contains('sr-only'))
    assert.equal(titleEl.textContent, 'Tabs & Activity')

    const tablist = dialog.querySelector<HTMLElement>('[role="tablist"].helmx-tab-switcher-modes')!
    assert.equal(tablist.getAttribute('aria-label'), 'Tabs & Activity', 'falls back to resolvedTitle when modesAriaLabel is omitted')

    const triggers = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    assert.equal(triggers[0]?.getAttribute('data-state'), 'active')
    assert.equal(triggers[1]?.getAttribute('data-state'), 'inactive')
    assert.equal(triggers[1]?.querySelector('.helmx-tab-count')?.textContent, '0')
    assert.equal(dialog.querySelectorAll('.helmx-tab-switcher-row').length, 3)
    assert.ok(dialog.querySelector('.test-custom-activity') === null)

    await actClick(triggers[1])
    assert.deepEqual(modeChanges, ['activity'])
    assert.equal(triggers[1]?.getAttribute('data-state'), 'active')
    assert.equal(dialog.querySelectorAll('.helmx-tab-switcher-row').length, 0)
    assert.equal(dialog.querySelector('.test-custom-activity')?.textContent, 'Custom Activity Body')

    await actClick(triggers[0])
    assert.deepEqual(modeChanges, ['activity', 'tabs'])
    assert.equal(triggers[0]?.getAttribute('data-state'), 'active')
    assert.equal(dialog.querySelectorAll('.helmx-tab-switcher-row').length, 3)

    // Uncontrolled mode (activeMode omitted) defaults to first mode and switches on click.
    const uncontrolledChanges: string[] = []
    await rerender(
      e(TabSwitcherDialog, {
        open: true,
        inline: true,
        onOpenChange: () => {},
        title: 'Uncontrolled Switcher',
        modes,
        onModeChange: (next) => uncontrolledChanges.push(next),
        items,
        activeKey: 'tab-1',
        onActivate: () => {},
      }),
    )
    const uTriggers = Array.from(host.querySelectorAll<HTMLButtonElement>('.helmx-tab-switcher-modes [role="tab"]'))
    assert.equal(uTriggers[0]?.getAttribute('data-state'), 'active')
    await actClick(uTriggers[1])
    assert.deepEqual(uncontrolledChanges, ['activity'])
    assert.equal(uTriggers[1]?.getAttribute('data-state'), 'active')
  })
})

test('TabSwitcherDialog DOM: customBody hides built-in search/list and isolates keyboard navigation', async () => {
  const restoreViewport = mockDesktopViewport()
  const items = makeTabs(7) // >= default searchThreshold (6)
  const switcherEvents: string[] = []
  const customKeys: Array<{ key: string; defaultPrevented: boolean }> = []
  const modes: ReadonlyArray<TabSwitcherModeTab> = [
    { id: 'tabs', label: 'Tabs', count: 7 },
    { id: 'activity', label: 'Activity', count: 2, statusTone: 'working' },
  ]

  const renderDialog = (activeMode: 'tabs' | 'activity') =>
    e(TabSwitcherDialog, {
      open: true,
      onOpenChange: (next) => switcherEvents.push(`open:${String(next)}`),
      title: 'Workspace',
      modes,
      activeMode,
      onModeChange: () => {},
      items,
      activeKey: 'tab-2',
      onActivate: (key) => switcherEvents.push(`activate:${key}`),
      onClose: (key) => switcherEvents.push(`close:${key}`),
      customBody:
        activeMode === 'activity'
          ? e(
              'div',
              {
                className: 'custom-activity-list',
                onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => {
                  customKeys.push({ key: event.key, defaultPrevented: event.defaultPrevented })
                },
              },
              e('button', { type: 'button', className: 'custom-activity-item' }, 'Build task'),
            )
          : undefined,
    })

  try {
    await withMountedRoot(renderDialog('activity'), async ({ rerender }) => {
      const dialog = document.body.querySelector<HTMLElement>('.helmx-tab-switcher[role="dialog"]')!
      assert.ok(dialog !== null)
      assert.ok(dialog.querySelector('.helmx-tab-switcher-search') === null, 'built-in search hidden with customBody')
      assert.ok(dialog.querySelector('.helmx-tab-switcher-list') === null, 'built-in list hidden with customBody')
      assert.ok(document.activeElement === dialog, 'dialog container receives focus when built-in search is skipped')

      const customBtn = dialog.querySelector<HTMLButtonElement>('.custom-activity-item')!
      assert.ok(customBtn !== null)
      await actRender(() => customBtn.focus())

      for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', 'Delete', 'Backspace']) {
        await actKey(customBtn, key)
      }
      await actKey(dialog, 'ArrowDown')
      await actKey(dialog, 'Enter')
      await actKey(dialog, 'Delete')

      assert.deepEqual(switcherEvents, [], 'built-in tab nav/close must not fire while customBody is active')
      assert.deepEqual(
        customKeys,
        [
          { key: 'ArrowDown', defaultPrevented: false },
          { key: 'ArrowUp', defaultPrevented: false },
          { key: 'Home', defaultPrevented: false },
          { key: 'End', defaultPrevented: false },
          { key: 'Enter', defaultPrevented: false },
          { key: 'Delete', defaultPrevented: false },
          { key: 'Backspace', defaultPrevented: false },
        ],
        'customBody receives keyboard events un-intercepted',
      )

      // Switching back to built-in tabs mode re-enables search and built-in keyboard navigation.
      await rerender(renderDialog('tabs'))
      assert.ok(dialog.querySelector('.helmx-tab-switcher-search input') !== null)
      assert.equal(dialog.querySelectorAll('.helmx-tab-switcher-row').length, 7)

      await actKey(dialog, 'ArrowDown')
      await actKey(dialog, 'Enter')
      assert.deepEqual(switcherEvents, ['activate:tab-3', 'open:false'])
    })
  } finally {
    restoreViewport()
  }
})

test('TabSwitcherDialog backwards compatibility: omitted or single-entry modes keep standard title + count header', async () => {
  const items = makeTabs(6)
  const events: string[] = []

  const mk = (modes?: ReadonlyArray<TabSwitcherModeTab>) =>
    e(TabSwitcherDialog, {
      open: true,
      inline: true,
      onOpenChange: (next) => events.push(`open:${String(next)}`),
      title: 'Open Tabs',
      modes,
      items,
      activeKey: 'tab-1',
      onActivate: (key) => events.push(`activate:${key}`),
      onClose: (key) => events.push(`close:${key}`),
    })

  await withMountedRoot(mk(undefined), async ({ host, rerender }) => {
    const dialog = host.querySelector<HTMLElement>('.helmx-tab-switcher')!
    assert.equal(dialog.querySelector('.helmx-tab-switcher-title')?.textContent, 'Open Tabs')
    assert.equal(dialog.querySelector('.helmx-tab-switcher-count')?.textContent, '6')
    assert.ok(dialog.querySelector('.helmx-tab-switcher-modes') === null)
    assert.ok(dialog.querySelector('.helmx-tab-switcher-search input') !== null)

    await actKey(dialog, 'ArrowDown')
    await actKey(dialog, 'Delete')
    assert.deepEqual(events, ['close:tab-2'])

    // Single-entry modes (< 2) also keeps the standard heading without SegmentedControl.
    await rerender(mk([{ id: 'tabs', label: 'Tabs', count: 6 }]))
    assert.equal(dialog.querySelector('.helmx-tab-switcher-title')?.textContent, 'Open Tabs')
    assert.equal(dialog.querySelector('.helmx-tab-switcher-count')?.textContent, '6')
    assert.ok(dialog.querySelector('.helmx-tab-switcher-modes') === null)
  })
})
