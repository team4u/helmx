import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { act } from 'react'
import type { PluginUiContribution } from '@helmx/protocol'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import {
  MOBILE_KEYBOARD_SHRINK_THRESHOLD_PX,
  activeMobileBottomNavTab,
  isSoftKeyboardEditableElement,
  isVisualViewportKeyboardOpen,
  resolveMobileBottomNavBadges,
  resolveMobileConversationsJumpTarget,
} from '../src/shell/mobile-bottom-nav-model.js'
import { isSwipeExcludedTarget } from '../src/shell/mobile-drawer-gesture.js'
import { actClick, flushMacrotask, waitForCondition } from './helpers/dom-harness.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import {
  createShortcutsAppHarness,
  makeShortcutConversation,
} from './helpers/shortcuts-harness.js'

const { App } = await import('../src/App.js')
const harness = createShortcutsAppHarness(undefined, App)

const origMatchMedia = window.matchMedia
const origInnerWidth = window.innerWidth
const origInnerHeight = window.innerHeight

function setMobileViewport(width = 390, height = 844, coarse = true): void {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true })
  Object.defineProperty(window, 'innerHeight', { value: height, configurable: true, writable: true })
  window.matchMedia = ((query: string) => {
    let matches = false
    const maxMatch = /\(max-width:\s*(\d+)px\)/.exec(query)
    if (maxMatch !== null) matches = width <= Number(maxMatch[1])
    const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query)
    if (minMatch !== null) matches = width >= Number(minMatch[1])
    if (query.includes('pointer: coarse')) matches = coarse
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    } as unknown as MediaQueryList
  }) as typeof window.matchMedia
}

afterEach(() => {
  document.documentElement.removeAttribute('data-helmx-keyboard-open')
  window.matchMedia = origMatchMedia
  Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true, writable: true })
  Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true, writable: true })
  harness.cleanup()
})

describe('mobile-bottom-nav', () => {
  test('pure helpers map every ResolvedTarget, resolve MRU conversation jump, partition badges, and detect soft keyboard', () => {
    assert.equal(activeMobileBottomNavTab({ kind: 'conversation', conversationId: 1 }), 'conversations')
    assert.equal(activeMobileBottomNavTab({ kind: 'overview' }), 'tasks')
    assert.equal(activeMobileBottomNavTab({ kind: 'agent', profileId: 'assistant' }), 'new')
    assert.equal(activeMobileBottomNavTab({ kind: 'screen', pluginId: 'notes', screenId: 'index' }), 'apps')
    assert.equal(activeMobileBottomNavTab({ kind: 'profiles' }), 'settings')
    assert.equal(activeMobileBottomNavTab({ kind: 'plugins' }), 'settings')

    const archivedConv = makeConversation({ id: 5, title: 'Archived', updatedAt: 9999, tags: [ARCHIVED_TAG] })
    const humanConv = makeConversation({ id: 2, title: 'Recent Human', updatedAt: 500 })
    const jump = resolveMobileConversationsJumpTarget({
      workspaceTabs: {
        strip: {
          activeKey: 'overview',
          tabs: [{ key: 'overview', label: 'Tasks', icon: 'activity', kind: 'screen' }],
          mru: ['c:5', 'overview'],
        },
        targetByKey: {
          overview: { kind: 'overview' },
          'c:5': { kind: 'conversation', conversationId: 5 },
        },
        remembered: {},
        recentlyClosed: [],
      },
      conversations: [archivedConv, humanConv],
    })
    assert.deepEqual(jump, { kind: 'conversation', conversationId: 2 })

    const badges = resolveMobileBottomNavBadges({
      activeTab: 'apps',
      attention: {
        totalCount: 2,
        needsAttentionCount: 1,
        runningCount: 0,
        unreadDoneCount: 1,
        tone: 'blocked',
        summary: '1 blocked, 1 done',
        byConversationId: {},
      },
      screenAttention: {
        tone: 'working',
        summary: 'Running',
        items: [],
      },
    })
    assert.equal(badges.tasksTone, 'blocked')
    assert.equal(badges.conversationsTone, 'done')
    assert.equal(badges.appsTone, null)

    assert.equal(isVisualViewportKeyboardOpen(844, 844 - MOBILE_KEYBOARD_SHRINK_THRESHOLD_PX - 1), true)
    assert.equal(isVisualViewportKeyboardOpen(844, 844), false)

    const textInput = document.createElement('input')
    textInput.type = 'text'
    assert.equal(isSoftKeyboardEditableElement(textInput), true)
    const fileInput = document.createElement('input')
    fileInput.type = 'file'
    assert.equal(isSoftKeyboardEditableElement(fileInput), false)
  })

  test('App on mobile viewport (<= 860px) navigates Tasks / Chats / Standby New / Apps / Settings and hides under soft keyboard & focus mode', async () => {
    setMobileViewport(390, 844, true)
    await harness.mountApp(
      '#/c/1',
      () => harness.getHost()?.querySelector('[data-testid="mobile-bottom-nav"]') !== null,
      {
        profiles: [{ id: 'assistant', name: 'Assistant' }],
        conversations: [makeShortcutConversation(1, { title: 'Topic 1' })],
        plugins: [makePlugin({ id: 'notes', name: 'Notes', enabled: true, status: 'active' })],
        ui: [
          {
            pluginId: 'notes',
            surface: 'screen',
            spec: { id: 'index', label: 'Notes App' },
          } as unknown as PluginUiContribution,
          {
            pluginId: 'notes',
            surface: 'sidebar.item',
            spec: { id: 'notes', label: 'Notes App', target: 'screen:notes/index' },
          } as unknown as PluginUiContribution,
        ],
      },
    )

    const host = harness.getHost()!
    const nav = host.querySelector<HTMLElement>('[data-testid="mobile-bottom-nav"]')!
    assert.ok(nav !== null)
    assert.ok(host.querySelector('.helmx-shell.has-mobile-bottom-nav') !== null)

    // Gesture exclusion prevents drawer/tab swipe hijacking taps inside bottom nav
    const chatsBtn = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-chats"]')!
    assert.equal(isSwipeExcludedTarget(chatsBtn, host), true)
    assert.equal(chatsBtn.getAttribute('aria-current'), 'page')

    // Tap Tasks -> navigates to overview
    await actClick(host.querySelector<HTMLElement>('[data-testid="mobile-nav-tasks"]')!)
    await waitForCondition(() => window.location.hash === '#/overview')
    assert.equal(host.querySelector('[data-testid="mobile-nav-tasks"]')!.getAttribute('aria-current'), 'page')

    // Tap Chats -> jumps back to MRU conversation
    await actClick(host.querySelector<HTMLElement>('[data-testid="mobile-nav-chats"]')!)
    await waitForCondition(() => window.location.hash === '#/c/1')

    // Tap New -> opens Agent Standby (no eager conversation creation)
    await actClick(host.querySelector<HTMLElement>('[data-testid="mobile-nav-new"]')!)
    await waitForCondition(() => window.location.hash.startsWith('#/a/assistant'))
    assert.ok(host.querySelector('[data-testid="mobile-nav-new"]')!.getAttribute('aria-current') === 'page')

    // Soft keyboard hides bottom nav seamlessly
    await act(async () => {
      document.documentElement.setAttribute('data-helmx-keyboard-open', 'true')
    })
    await waitForCondition(() => host.querySelector('[data-testid="mobile-bottom-nav"]') === null)
    assert.equal(host.querySelector('.helmx-shell')!.classList.contains('has-mobile-bottom-nav'), false)

    await act(async () => {
      document.documentElement.removeAttribute('data-helmx-keyboard-open')
    })
    await waitForCondition(() => host.querySelector('[data-testid="mobile-bottom-nav"]') !== null)

    // Open Apps menu via pointerdown and select Notes App
    const appsTrigger = host.querySelector<HTMLElement>('[data-testid="mobile-nav-apps"]')!
    await act(async () => {
      appsTrigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some((el) =>
        el.textContent?.includes('Notes App'),
      ),
    )
    await actClick(
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
        el.textContent?.includes('Notes App'),
      )!,
    )
    await waitForCondition(() => window.location.hash.startsWith('#/views/notes/index'))

    // Open Settings menu -> enter Focus mode -> hides bottom nav & shows exit button
    const settingsTrigger = host.querySelector<HTMLElement>('[data-testid="mobile-nav-settings"]')!
    await act(async () => {
      settingsTrigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some(
        (el) => el.textContent?.includes('Focus mode') || el.textContent?.includes('专注模式'),
      ),
    )
    await actClick(
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (el) => el.textContent?.includes('Focus mode') || el.textContent?.includes('专注模式'),
      )!,
    )
    await waitForCondition(() => host.querySelector('.helmx-shell.is-focus-mode') !== null)
    await flushMacrotask()
    assert.ok(host.querySelector('[data-testid="mobile-bottom-nav"]') === null)
    assert.ok(host.querySelector('.mobile-nav-toggle') === null)
    assert.ok(host.querySelector('[data-testid="focus-mode-exit-btn"]') !== null)
  })
})
