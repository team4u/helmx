import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, afterEach, test } from 'vitest'
import { act } from 'react'
import type { PluginUiContribution } from '@helmx/protocol'
import { actClick, actKey, flushMacrotask, waitForCondition } from './helpers/dom-harness.js'
import {
  findVisibleComposerEditor,
  readComposerText,
  typeComposerText,
  waitForComposerEditor,
} from './helpers/composer-editor-harness.js'
import {
  createShortcutsAppHarness,
  dispatchWindowKey,
  makeShortcutConversation,
  modInit,
} from './helpers/shortcuts-harness.js'
import { isElementVisibleInDocument } from '../src/lib/dom-visibility.js'
import { isApplePlatform, type HelmxShortcutDetail } from '../src/shell/shortcuts-model.js'

const { App } = await import('../src/App.js')
const harness = createShortcutsAppHarness(undefined, App)

async function navigateHash(hash: string): Promise<void> {
  window.history.replaceState(null, '', hash)
  await act(async () => window.dispatchEvent(new HashChangeEvent('hashchange')))
}

async function openPointerMenuAndPick(trigger: HTMLElement, label: string): Promise<void> {
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
  })
  await waitForCondition(() =>
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some((el) => el.textContent?.includes(label)),
  )
  await actClick(
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes(label))!,
  )
}

describe('helmx-store-shortcuts-e2e', () => {
  afterEach(() => {
    harness.cleanup()
  })

  test('App end-to-end: Mod+Shift+O on multi-profile standby toggles profile picker, navigates with arrows/Enter, migrates draft, and replaces history', async () => {
    const selFor = (agent: string) =>
      `.agent-standby-pane[data-agent="${agent}"] textarea.composer-textarea[data-composer-draft-managed="true"]`
    await harness.mountApp(
      '#/a/assistant',
      () =>
        findVisibleComposerEditor(harness.getHost()!, `[data-helmx-panel="primary"] ${selFor('assistant')}`) !== null &&
        harness.getHost()?.querySelector('button.agent-standby-profile-trigger') !== null,
      {
        profiles: [
          { id: 'assistant', name: 'Assistant' },
          { id: 'coder', name: 'Coder', nodeId: 'remote-1', cwd: '/remote/repo' },
        ],
        conversations: [],
      },
    )

    const primaryPane = harness.getHost()!.querySelector<HTMLElement>('[data-helmx-panel="primary"]')!
    const editor = await waitForComposerEditor(primaryPane)
    await typeComposerText(editor, 'keep draft across picker')
    assert.equal(readComposerText(editor), 'keep draft across picker')
    const historyLenBefore = window.history.length

    assert.equal(dispatchWindowKey({ ...modInit('O'), shiftKey: true }, editor).defaultPrevented, true)
    await waitForCondition(() => document.querySelector('.agent-standby-profile-popover') !== null)

    assert.equal(
      dispatchWindowKey({ ...modInit('O'), shiftKey: true }, document.activeElement ?? undefined).defaultPrevented,
      true,
    )
    await waitForCondition(
      () => document.querySelector('.agent-standby-profile-popover') === null && document.activeElement === editor,
    )

    dispatchWindowKey({ ...modInit('O'), shiftKey: true }, editor)
    await waitForCondition(() => document.querySelector('.agent-standby-profile-popover') !== null)
    const popover = document.querySelector<HTMLElement>('.agent-standby-profile-popover')!
    await actKey(document.activeElement ?? popover, 'ArrowDown')
    await actKey(document.activeElement ?? popover, 'Enter')
    await waitForCondition(() => {
      const ta = findVisibleComposerEditor(primaryPane, selFor('coder'))
      return (
        document.querySelector('.agent-standby-profile-popover') === null &&
        window.location.hash === '#/a/coder' &&
        ta !== null &&
        document.activeElement === ta
      )
    })

    assert.equal(window.location.hash, '#/a/coder')
    assert.equal(window.history.length, historyLenBefore)
    const coderEditor = findVisibleComposerEditor(primaryPane, selFor('coder'))!
    assert.equal(readComposerText(coderEditor), 'keep draft across picker')
    assert.ok(document.activeElement === coderEditor)
  })

  test('App end-to-end: Mod+I, New Topic focus, Chinese IME keyCode 229 and Ctrl+; across primary/split/drawer/standby (shared App)', async () => {
    const imeUi: PluginUiContribution[] = [
      {
        pluginId: 'ext:plan-like',
        surface: 'commandPalette',
        spec: {
          id: 'toggle-mode',
          title: { en: 'Toggle Plan mode', 'zh-CN': '切换计划模式' },
          shortcut: 'Ctrl+.',
          actionId: 'toggle',
          scope: {},
        },
      },
    ]
    await harness.mountApp(
      '#/c/1?right=c/2',
      () =>
        harness.getHost(
          )?.querySelector('[data-helmx-panel="primary"] [data-composer-draft-managed="true"]') !== null &&
        harness.getHost()?.querySelector('[data-helmx-panel="split"] [data-composer-draft-managed="true"]') !== null,
      {
        profiles: [{ id: 'assistant', name: 'Assistant' }, { id: 'coder', name: 'Coder' }],
        conversations: [
          makeShortcutConversation(1, { title: 'Primary conv', cwd: '/repo-one', updatedAt: 500 }),
          makeShortcutConversation(2, { title: 'Split conv', cwd: '/repo-two' }),
          makeShortcutConversation(3, { title: 'Drawer conv', cwd: '/repo-three' }),
        ],
        ui: imeUi,
      },
    )

    const host = harness.getHost()!
    const primaryPane = host.querySelector<HTMLElement>('[data-helmx-panel="primary"]')!
    const splitPane = host.querySelector<HTMLElement>('[data-helmx-panel="split"]')!
    const primaryTa = primaryPane.querySelector<HTMLElement>('[data-composer-draft-managed="true"]')!
    const splitTa = splitPane.querySelector<HTMLElement>('[data-composer-draft-managed="true"]')!
    assert.ok(primaryPane.querySelector<HTMLButtonElement>('button.composer-plus-trigger')!.title.includes('Ctrl+;'))

    const firstEnabledItem = (menu: HTMLElement) =>
      menu.querySelector<HTMLElement>('[role="menuitem"]:not([data-disabled]):not([aria-disabled="true"])')
    const waitPlusOpen = () =>
      waitForCondition(() => {
        const menu = document.querySelector<HTMLElement>('.composer-plus-menu')
        const item = menu ? firstEnabledItem(menu) : null
        return item !== null && document.activeElement === item
      })
    const waitPlusClosed = (expected: HTMLElement) =>
      waitForCondition(() => document.querySelectorAll('.composer-plus-menu').length === 0 &&
        document.activeElement === expected)
    const waitStandbyFocus = (agent: string) =>
      waitForCondition(() => {
        const ta = primaryPane.querySelector<HTMLElement>(
          `.agent-standby-pane[data-agent="${agent}"] [data-composer-draft-managed="true"]`)
        return ta !== null && document.activeElement === ta
      })

    // 1. Mod+I across primary & split + IME Ctrl+; on split
    primaryTa.blur()
    assert.equal(dispatchWindowKey(modInit('i')).defaultPrevented, true)
    assert.ok(document.activeElement === primaryTa)

    await act(async () => splitPane.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })))
    splitTa.blur()
    assert.equal(dispatchWindowKey(modInit('i')).defaultPrevented, true)
    assert.ok(document.activeElement === splitTa && document.activeElement !== primaryTa)

    splitTa.focus()
    const splitTrigger = splitPane.querySelector<HTMLButtonElement>('button.composer-plus-trigger')!
    assert.equal(
      dispatchWindowKey({ key: 'Process', code: 'Semicolon', keyCode: 229, ctrlKey: true, isComposing: false },
        splitTa).defaultPrevented,
      true,
    )
    await waitPlusOpen()
    const splitMenus = [...document.querySelectorAll<HTMLElement>('.composer-plus-menu')]
    assert.equal(splitMenus.length, 1)
    assert.ok(document.activeElement === firstEnabledItem(splitMenus[0]!) && document.activeElement !== splitTrigger)
    dispatchWindowKey({ key: ';', ctrlKey: true }, document.activeElement ?? window)
    await waitPlusClosed(splitTa)

    // Switch right stage to conversation #3 -> Mod+I, Ctrl+;, Mod+J collapse/expand
    await act(async () => primaryPane.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })))
    await navigateHash('#/c/1?right=c/3')
    await waitForCondition(() => {
      const p = host.querySelector<HTMLElement>('[data-helmx-panel="split"]')
      return p?.textContent?.includes('Drawer conv') === true &&
        p.querySelector('[data-composer-draft-managed="true"]') !== null
    })
    const rightPane3 = host.querySelector<HTMLElement>('[data-helmx-panel="split"]')!
    const rightFrame3 = rightPane3.querySelector<HTMLElement>('.right-stage-frame[data-right-frame-visible="true"]')!
    const drawerTa = rightFrame3.querySelector<HTMLElement>('[data-composer-draft-managed="true"]')!
    const drawerTrigger = rightFrame3.querySelector<HTMLButtonElement>('button.composer-plus-trigger')!
    await act(async () => rightPane3.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })))
    drawerTa.blur()
    assert.equal(dispatchWindowKey(modInit('i')).defaultPrevented, true)
    assert.ok(document.activeElement === drawerTa)

    const seenDrawer: HelmxShortcutDetail[] = []
    const onDrawer = (ev: Event) => {
      const d = (ev as CustomEvent<HelmxShortcutDetail>).detail
      if (d?.action === 'toggle-plus-menu') seenDrawer.push(d)
    }
    window.addEventListener('helmx:shortcut', onDrawer)
    try {
      drawerTa.focus()
      assert.equal(dispatchWindowKey({ key: ';', ctrlKey: true }, drawerTa).defaultPrevented, true)
      await waitPlusOpen()
      assert.deepEqual(seenDrawer[0], { action: 'toggle-plus-menu', panel: 'split' })
      assert.equal(document.querySelectorAll('.composer-plus-menu').length, 1)
      assert.ok(document.activeElement !== drawerTrigger)
      dispatchWindowKey({ key: ';', ctrlKey: true }, document.activeElement ?? window)
      await waitPlusClosed(drawerTa)

      dispatchWindowKey(modInit('j'))
      await waitForCondition(() => host.querySelector('[data-helmx-panel="split"]:not([hidden])') === null)
      const countBeforeCollapse = seenDrawer.length
      dispatchWindowKey(modInit('j'))
      await waitForCondition(
        () =>
          host.querySelector('[data-helmx-panel="split"]:not([hidden])') !== null &&
          host.querySelector('.right-stage-conv-frame [data-composer-draft-managed="true"]') !== null,
      )
      assert.equal(seenDrawer.length, countBeforeCollapse)
    } finally {
      window.removeEventListener('helmx:shortcut', onDrawer)
    }

    // Close right stage, navigate primary to #/c/2 -> Mod+I skips hidden #/c/1, Cmd+K Focus message input works
    await navigateHash('#/c/2')
    const isVisibleTa = (ta: HTMLElement) => ta.closest('.helmx-pane')?.getAttribute('style')?.includes('none') !== true
    await waitForCondition(
      () =>
        host.querySelector('[data-helmx-panel="split"]:not([hidden])') === null &&
        [...primaryPane.querySelectorAll<HTMLElement>('[data-composer-draft-managed="true"]')].some(
          (ta) => ta !== primaryTa && isVisibleTa(ta),
        ),
    )
    const conv2Ta = [
      ...primaryPane.querySelectorAll<HTMLElement>('[data-composer-draft-managed="true"]')].find(isVisibleTa)!
    conv2Ta.blur()
    dispatchWindowKey(modInit('i'))
    assert.ok(document.activeElement === conv2Ta)

    assert.equal(dispatchWindowKey({ key: ';', ctrlKey: true }, conv2Ta).defaultPrevented, true)
    await waitPlusOpen()
    dispatchWindowKey({ key: ';', ctrlKey: true }, document.activeElement ?? window)
    await waitPlusClosed(conv2Ta)

    dispatchWindowKey(modInit('k'))
    await waitForCondition(() =>
      [...document.querySelectorAll<HTMLButtonElement>('.palette-listbox [data-idx].nav-item')].some((b) =>
        b.textContent?.includes('Focus message input'),
      ),
    )
    await actClick(
      [...document.querySelectorAll<HTMLButtonElement>('.palette-listbox [data-idx].nav-item')].find((b) =>
        b.textContent?.includes('Focus message input'),
      )!,
    )
    await waitForCondition(() => document.activeElement === conv2Ta)

    // 2. New Topic focuses standby + Ctrl+; on standby + Overview IME keyCode 229
    assert.equal(dispatchWindowKey({ ...modInit('O'), shiftKey: true }, conv2Ta).defaultPrevented, true)
    await waitForCondition(() => {
      const ta = primaryPane.querySelector<HTMLElement>('.agent-standby-pane [data-composer-draft-managed="true"]')
      return ta !== null && document.activeElement === ta
    })
    const standbyTa = primaryPane.querySelector<HTMLElement>(
      '.agent-standby-pane [data-composer-draft-managed="true"]')!
    const standbyTrigger = primaryPane.querySelector<HTMLButtonElement>(
      '.agent-standby-pane button.composer-plus-trigger')!
    assert.equal(dispatchWindowKey({ key: ';', ctrlKey: true }, standbyTa).defaultPrevented, true)
    await waitPlusOpen()
    assert.equal(document.querySelectorAll('.composer-plus-menu').length, 1)
    assert.ok(document.activeElement !== standbyTrigger)
    dispatchWindowKey({ key: ';', ctrlKey: true }, document.activeElement ?? window)
    await waitPlusClosed(standbyTa)

    await navigateHash('#/overview')
    await waitForCondition(
      () => primaryPane.querySelector('.overview-search-box input') !== null &&
        host.querySelector('button.sidebar-new-topic-btn') !== null,
    )
    const overviewSearch = primaryPane.querySelector<HTMLInputElement>('.overview-search-box input')!
    overviewSearch.focus()
    assert.equal(
      dispatchWindowKey({ key: 'Process', code: 'Slash', keyCode: 229, isComposing: false },
        overviewSearch).defaultPrevented,
      false,
    )
    const seenShortcuts: HelmxShortcutDetail[] = []
    const onShortcut = (ev: Event) => seenShortcuts.push((ev as CustomEvent<HelmxShortcutDetail>).detail)
    window.addEventListener('helmx:shortcut', onShortcut)
    try {
      assert.equal(
        dispatchWindowKey({ ...modInit('Process'), code: 'Slash', keyCode: 229, isComposing: true },
          overviewSearch).defaultPrevented,
        false,
      )
      assert.equal(
        dispatchWindowKey({ ...modInit('Process'), code: 'Slash', keyCode: 229, isComposing: false },
          overviewSearch).defaultPrevented,
        true,
      )
      await waitForCondition(() => document.querySelector('.shortcuts-modal') !== null)
      dispatchWindowKey({ ...modInit('Process'), code: 'Slash', keyCode: 229, isComposing: false })
      await waitForCondition(() => document.querySelector('.shortcuts-modal') === null)
      await flushMacrotask(0)
      assert.ok(document.activeElement === overviewSearch)

      const n = seenShortcuts.length
      assert.equal(
        dispatchWindowKey({ key: 'Process', code: 'Period', keyCode: 229, ctrlKey: true, isComposing: false },
          overviewSearch).defaultPrevented,
        true,
      )
      assert.deepEqual(seenShortcuts.slice(n), [
        { action: 'run-plugin-command', panel: 'primary', pluginId: 'ext:plan-like', commandId: 'toggle-mode' },
      ])
    } finally {
      window.removeEventListener('helmx:shortcut', onShortcut)
    }

    // Sidebar & Overview multi-profile dropdowns + Cmd+K Open agent
    await openPointerMenuAndPick(host.querySelector<HTMLButtonElement>('button.sidebar-new-topic-btn')!, 'Coder')
    await waitStandbyFocus('coder')

    await navigateHash('#/overview')
    await waitForCondition(() => primaryPane.querySelector('button.overview-newtopic-btn') !== null)
    await openPointerMenuAndPick(primaryPane.querySelector<HTMLButtonElement>('button.overview-newtopic-btn')!,
      'Assistant')
    await waitStandbyFocus('assistant')

    await navigateHash('#/overview')
    await waitForCondition(() => primaryPane.querySelector('.overview-search-box input') !== null)
    const search2 = primaryPane.querySelector<HTMLInputElement>('.overview-search-box input')!
    search2.focus()
    dispatchWindowKey(modInit('k'), search2)
    await waitForCondition(
      () =>
        document.querySelector('.palette-modal') !== null &&
        [...document.querySelectorAll<HTMLButtonElement>('.palette-listbox [data-idx].nav-item')].some((o) =>
          o.textContent?.includes('Open agent: Coder'),
        ),
    )
    const modal = document.querySelector<HTMLElement>('.palette-modal')!
    const coderIdx = [
      ...document.querySelectorAll<HTMLButtonElement>('.palette-listbox [role="option"][data-idx]')].findIndex(
      (o) => o.textContent?.includes('Open agent: Coder'),
    )
    for (let i = 0; i < coderIdx; i++) await actKey(modal, 'ArrowDown')
    await actKey(modal, 'Enter')
    await waitStandbyFocus('coder')
  })

  test('App end-to-end: Alt+ArrowDown / Alt+ArrowUp walk the sidebar working set into the composer, rows rove with arrows and Mod+Enter opens the split', async () => {
    await harness.mountApp(
      '#/c/2',
      () =>
        harness.getHost()?.querySelectorAll('.sidebar-overview-sections .nav-open').length === 3 &&
        harness.getHost()?.querySelector('[data-helmx-panel="primary"] [data-composer-draft-managed="true"]') !== null,
      {
        conversations: [
          makeShortcutConversation(1, { title: 'First topic', updatedAt: 1 }),
          makeShortcutConversation(2, { title: 'Second topic', updatedAt: 2 }),
          makeShortcutConversation(3, { title: 'Third topic', updatedAt: 3 }),
        ],
      },
    )

    const host = harness.getHost()!
    const visibleComposer = (): HTMLElement | null =>
      [...host.querySelectorAll<HTMLElement>('[data-helmx-panel="primary"] [data-composer-draft-managed="true"]')].find(
        (el) => isElementVisibleInDocument(el),
      ) ?? null
    const activeComposer = (): HTMLElement => {
      const el = document.activeElement
      assert.ok(el instanceof HTMLElement && el.getAttribute('data-composer-draft-managed') === 'true')
      return el
    }
    const rows = () => [...host.querySelectorAll<HTMLButtonElement>('.sidebar-overview-sections .nav-open')]
    const hash = () => window.location.hash

    await act(async () => visibleComposer()?.focus())
    assert.ok(document.activeElement === visibleComposer())
    assert.equal(dispatchWindowKey({ key: 'ArrowDown', altKey: true }, activeComposer()).defaultPrevented, true)
    await waitForCondition(() => hash() === '#/c/1' && document.activeElement === visibleComposer())
    assert.equal(dispatchWindowKey({ key: 'ArrowDown', altKey: true }, activeComposer()).defaultPrevented, false)
    assert.equal(hash(), '#/c/1')

    dispatchWindowKey({ key: 'ArrowUp', altKey: true }, activeComposer())
    await waitForCondition(() => hash() === '#/c/2' && document.activeElement === visibleComposer())
    dispatchWindowKey({ key: 'ArrowUp', altKey: true }, activeComposer())
    await waitForCondition(() => hash() === '#/c/3' && document.activeElement === visibleComposer())
    assert.equal(dispatchWindowKey({ key: 'ArrowUp', altKey: true }, activeComposer()).defaultPrevented, false)
    assert.equal(hash(), '#/c/3')

    const browsedTabs = [
      ...host.querySelectorAll<HTMLElement>('.workspace-tab-bar .helmx-tab-strip-item[data-tab-key]')].map(
      (el) => [el.getAttribute('data-tab-key'), el.getAttribute('data-preview') === 'true'],
    )
    assert.deepEqual(browsedTabs, [['c/2', false], ['c/3', true]])

    // Roving: active row (#3) is single Tab stop
    const [third, second, first] = rows() as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement]
    assert.ok(third.textContent?.includes('Third topic') && third.getAttribute('aria-current') === 'page')
    assert.equal(third.tabIndex, 0)
    assert.equal(second.tabIndex, -1)
    assert.equal(first.tabIndex, -1)
    assert.equal(
      [...host.querySelectorAll<HTMLButtonElement>(
        '.sidebar-overview-sections button')].filter((b) => b.tabIndex === 0).length,
      1,
    )

    await act(async () => third.focus())
    await actKey(third, 'ArrowDown')
    assert.ok(document.activeElement === second)
    assert.equal(second.tabIndex, 0)
    assert.equal(third.tabIndex, -1)
    const evEnter = await actKey(second, 'Enter')
    assert.equal(evEnter.defaultPrevented, false)
    await actClick(second)
    await waitForCondition(() => hash() === '#/c/2')

    await act(async () => second.focus())
    await actKey(second, 'ArrowRight')
    const trigger = second.closest('.nav-item')?.querySelector<HTMLButtonElement>('.nav-item-row-actions button')!
    assert.ok(trigger !== null && trigger.tabIndex === -1 && document.activeElement === trigger)
    await actKey(trigger, 'ArrowLeft')
    assert.ok(document.activeElement === second)

    // Mod+Enter opens #1 in right split; Alt+W closes split then primary
    await actKey(first, 'Enter', isApplePlatform() ? { metaKey: true } : { ctrlKey: true })
    await waitForCondition(() => hash().startsWith('#/c/2?right=c%2F1'))

    assert.equal(dispatchWindowKey({ key: 'w', code: 'KeyW', altKey: true }, document.body).defaultPrevented, true)
    await waitForCondition(() => hash() === '#/c/2')

    await act(async () => visibleComposer()?.focus())
    assert.equal(dispatchWindowKey({ key: '∑', code: 'KeyW', altKey: true }, activeComposer()).defaultPrevented, true)
    await waitForCondition(() => hash() === '#/c/3')
  })
})
