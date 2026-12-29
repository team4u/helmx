/**
 * Unit & Happy-DOM tests for `builtin:terminal` Quiet Surface input suite:
 * mobile keybar, 3-modifier engine, ShortcutDialogs, virtual keyboard, viewport pan, & Composer SendBox.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { UiStateStore, type UiStateStorageLike } from '@helmx/ui'
import { deferred, waitFor } from '@helmx/test-kit'
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import {
  EMOJI_RE, assertTaLocked, byTestId, clickTestId, hasTestId, mustButtonByText, patchDescriptors,
  actClick, actFlush, actKey, actType, createTerminalHostPort as createHarness,
  makeKeybindingItem, mustQuery, setNativeControlValue, withMountedTerminal,
} from './helpers/terminal-test-harness.js'
import { drainTerminalClock, startTerminalClock } from './helpers/terminal-dom-clock.js'
import type { TerminalPreferencesDoc } from '../src/terminal/contracts.js'

const { TERMINAL_PLUGIN_ID } = await import('../src/terminal/client/types.ts')
const kb = await import('../src/terminal/client/keybindings.ts')
const { validateKeybindingsList } = await import('../src/terminal/presets.ts')
const mh = await import('../src/terminal/client/mobile-helpers.ts')
const { MobileVirtualKeyboard } = await import('../src/terminal/client/MobileVirtualKeyboard.tsx')
const { MobileControls, MobileShortcutDeck } = await import('../src/terminal/client/MobileControls.tsx')
const { SendBox } = await import('../src/terminal/client/SendBox.tsx')
const { DesktopMacroStrip, DesktopShortcutPopover, TerminalShortcutsDialog } = await import('../src/terminal/client/ShortcutDialogs.tsx')

const PREFS_DOC_KEY = `${TERMINAL_PLUGIN_ID}/${kb.TERMINAL_PREFERENCES_DOC}`

async function openPointerTrigger(btn: HTMLElement, withClick = false): Promise<void> {
  await act(async () => {
    btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    if (withClick) btn.click()
  })
}

function assertPanelState(
  root: HTMLElement,
  container: HTMLElement,
  panel: string,
  opts?: { expanded?: string; ta?: HTMLTextAreaElement; locked?: boolean; checkAttr?: boolean; present?: string[]; absent?: string[] },
): void {
  assert.equal(root.getAttribute('data-active-panel'), panel)
  if (opts?.expanded !== undefined) assert.equal(root.getAttribute('data-expanded'), opts.expanded)
  if (opts?.ta && opts.locked !== undefined) assertTaLocked(opts.ta, opts.locked, opts.checkAttr)
  for (const id of opts?.present ?? []) assert.equal(hasTestId(container, id), true, `expected ${id}`)
  for (const id of opts?.absent ?? []) assert.equal(hasTestId(container, id), false, `unexpected ${id}`)
}

function assertIconKeycap(btn: Element | undefined, label: string, svgClass: string): asserts btn is HTMLButtonElement {
  assert.ok(btn !== undefined && btn.classList.contains('term-keycap--icon'))
  assert.deepEqual([btn.getAttribute('aria-label'), btn.getAttribute('title')], [label, label])
  const svg = mustQuery(btn, 'svg', `${label} should render an SVG icon`)
  assert.ok(svg.classList.contains(svgClass) && svg.getAttribute('width') === '14' && svg.getAttribute('height') === '14')
}

function assertCompactChip(el: Element, label: string, title: string, running = false): void {
  assert.ok(el.querySelector('kbd') === null && el.textContent?.trim() === label && el.getAttribute('title') === title)
  assert.ok(running ? el.classList.contains('term-shortcut-deck-item--running') && el.querySelector('svg.term-shortcut-running-spin') !== null : el.querySelector('svg') === null)
}

function makeWorkspaceFilesHarness(files: Array<{ path: string; name: string; dir: string; icon: string }>) {
  return createHarness({
    locale: 'zh-CN',
    onAction: async (actionId, input) =>
      actionId === 'list_workspace_files'
        ? { items: files.filter((item) => item.path.includes((input as { query?: string }).query ?? '')) }
        : { ok: true },
  })
}

const mountSendBox = (
  props: React.ComponentProps<typeof SendBox>,
  harness = createHarness({ locale: 'zh-CN' }),
  fn: (ctx: { container: HTMLDivElement; textarea: HTMLTextAreaElement }) => Promise<void> | void,
) => withMountedTerminal(React.createElement(SendBox, props), harness, async ({ container }) => fn({ container, textarea: byTestId<HTMLTextAreaElement>(container, 'terminal-sendbox-input') }))

const mountDrawer = (
  props: Omit<React.ComponentProps<typeof TerminalShortcutsDialog>, 'open' | 'inline' | 'onClose'> & { onClose?: () => void },
  harness = createHarness({ locale: 'zh-CN', docs: { [PREFS_DOC_KEY]: kb.parsePreferencesDoc(undefined) } }),
  fn: (ctx: { container: HTMLDivElement }) => Promise<void> | void,
) => withMountedTerminal(React.createElement(TerminalShortcutsDialog, { open: true, inline: true, onClose: () => {}, ...props }), harness, fn)

const mountMobile = (
  props: React.ComponentProps<typeof MobileControls>,
  harness = createHarness({ locale: 'zh-CN' }),
  fn: (ctx: { container: HTMLDivElement; root: HTMLElement }) => Promise<void> | void,
) => withMountedTerminal(React.createElement(MobileControls, props), harness, async ({ container }) => fn({ container, root: byTestId(container, 'terminal-mobile-controls') }))

describe('builtin:terminal tern-style flow mobile keybar, 3-modifier engine, ShortcutDialogs, virtual keyboard & Composer SendBox', () => {
  afterEach(async () => {
    await drainTerminalClock()
    resetHappyDom()
  })

  test('only visible dialogs prevent a newly active desktop terminal from taking focus', () => {
    const container = document.createElement('div')
    const overlay = document.createElement('div')
    overlay.appendChild(document.createElement('div')).setAttribute('role', 'dialog')
    document.body.append(container, overlay)
    const ready = () => mh.shouldAutoFocusTerminalCanvas({ active: true, isMobile: false, autoFocusOnActivate: true, blocked: false, container })
    assert.ok(!ready())
    overlay.style.display = 'none'
    assert.ok(ready())
    container.remove(); overlay.remove()
  })

  test('syncXtermTextareaMobileLock hard-locks and unlocks xterm helper textarea cleanly', () => {
    ensureHappyDom({ react: React })
    const ta = Object.assign(document.createElement('textarea'), { className: 'xterm-helper-textarea' })
    document.body.appendChild(ta); ta.focus()
    let termBlurCalls = 0, taBlurCalls = 0
    const origBlur = ta.blur.bind(ta)
    ta.blur = () => { taBlurCalls += 1; origBlur() }
    const fakeTerm = { textarea: ta, blur: () => { termBlurCalls += 1 } }
    try {
      kb.syncXtermTextareaMobileLock(fakeTerm, true)
      assertTaLocked(ta, true, true)
      assert.deepEqual([ta.getAttribute('aria-disabled'), taBlurCalls, termBlurCalls], ['true', 1, 1])
      kb.syncXtermTextareaMobileLock(fakeTerm, false)
      assertTaLocked(ta, false)
      assert.equal(ta.getAttribute('aria-disabled'), null)
    } finally { ta.remove() }
  })

  test('3-modifier state machine & runTerminalShortcut encode Ctrl/Alt/Shift combinations and abort cleanly', async () => {
    for (const [mode, dbl, exp] of [['off', false, 'once'], ['once', true, 'locked'], ['once', false, 'off'], ['locked', false, 'off']] as const) {
      assert.equal(kb.advanceMobileModifierMode(mode, dbl), exp)
    }
    type Mod = 'off' | 'once' | 'locked'
    const m = (ctrl: Mod = 'off', alt: Mod = 'off', shift: Mod = 'off') => ({ ctrl, alt, shift })
    for (const [input, mods, exp] of [
      ['a', m('once'), '\x01'], ['c', m('locked'), '\x03'], ['z', m('once'), '\x1a'], ['x', m('off', 'once'), '\x1bx'],
      ['k', m('off', 'off', 'once'), 'K'], ['\t', m('off', 'off', 'once'), '\x1b[Z'], ['\x1b[A', m('off', 'off', 'once'), '\x1b[1;2A'],
      ['\x1b[C', m('once'), '\x1b[1;5C'], ['\x7f', m('once'), '\x08'], ['\x7f', m('off', 'once'), '\x1b\x7f'],
      ['\r', m('off', 'once'), '\x1b\r'], ['\r', m('off', 'off', 'once'), '\x1b[13;2u'], ['\r', m('once'), '\n'],
    ] as const) assert.equal(kb.applyMobileModifiersToInput(input, mods), exp)

    const consumed = kb.consumeOneShotModifiers(m('once', 'locked', 'off'))
    assert.deepEqual(consumed, m('off', 'locked', 'off'))
    assert.ok(kb.consumeOneShotModifiers(consumed) === consumed)
    for (const [prev, next, exp] of [['abc', 'abcd', 'd'], ['abc', 'ab', '\x7f'], ['abc', 'abc\n', '\r'], ['abc', 'abcde', null]] as const) {
      assert.equal(kb.extractSendBoxModifiedInput(prev, next), exp)
    }

    const defaults = kb.parsePreferencesDoc(undefined)
    assert.equal(defaults.keybindings.length, kb.DEFAULT_TERMINAL_KEYBINDINGS.length)
    assert.deepEqual(kb.DEFAULT_MOBILE_TOOLBAR_IDS, ['shortcuts', 'sendbox', 'esc', 'tab', 'ctrl', 'alt', 'shift', 'arrow-left', 'arrow-down', 'arrow-up', 'arrow-right', 'enter', 'shift-tab', 'ctrl-c'])
    assert.deepEqual(defaults.mobileToolbarIds, [...kb.DEFAULT_MOBILE_TOOLBAR_IDS])
    assert.deepEqual([kb.parseDesktopShortcutPinned(true), kb.parseDesktopShortcutPinned('invalid'), kb.formatKeybindingStepsSummary(kb.DEFAULT_TERMINAL_KEYBINDINGS[1]!.steps)], [true, undefined, 'y → 40ms → ↵'])

    const sent: string[] = [], delays: number[] = []
    assert.equal(await kb.createKeybindingRunner((s) => sent.push(s), { sleep: async (ms) => { delays.push(ms) } }).run([{ kind: 'text', value: 'y' }, { kind: 'key', value: 'Enter' }]), true)
    assert.deepEqual([sent, delays], [['y', '\r'], [40]])

    const ac = new AbortController(), abortedSent: string[] = []
    assert.equal(await kb.createKeybindingRunner((s) => abortedSent.push(s), { sleep: async () => ac.abort() }).run([{ kind: 'text', value: 'first' }, { kind: 'key', value: 'Enter' }], { signal: ac.signal }), false)
    assert.deepEqual(abortedSent, ['first'])
  })

  test('MobileControls renders tern flex-wrap rail + [Chevron + Gear], 3-modifier locks, MobileShortcutDeck, and 4-panel mutual exclusion with xterm lock', async () => {
    ensureHappyDom({ react: React })
    const ta = Object.assign(document.createElement('textarea'), { className: 'xterm-helper-textarea' })
    document.body.appendChild(ta)
    let termBlurred = 0, selectOpened = 0, toolbarMgrOpened = 0, kbMgrOpened = 0, kbCreateOpened = 0
    const fakeTerm = { textarea: ta, blur: () => { termBlurred += 1 }, modes: { bracketedPasteMode: true } }
    const sent: string[] = [], lockTransitions: boolean[] = [], panelTransitions: string[] = []

    try {
      await mountMobile(
        {
          terminalId: 'term-1', onSendSequence: (s) => sent.push(s), getXterm: () => fakeTerm,
          onOpenSelectMode: () => { selectOpened += 1 }, onOpenToolbarManager: () => { toolbarMgrOpened += 1 },
          onOpenKeybindingManager: () => { kbMgrOpened += 1 }, onOpenKeybindingCreate: () => { kbCreateOpened += 1 },
          onPanelOpenChange: (l) => lockTransitions.push(l), onActivePanelChange: (p) => panelTransitions.push(p),
        },
        undefined,
        async ({ container, root }) => {
          assert.equal(EMOJI_RE.test(root.textContent ?? ''), false)
          assertPanelState(root, container, 'sendbox', { expanded: 'true', ta, locked: true })
          assert.ok(document.activeElement !== byTestId<HTMLTextAreaElement>(container, 'terminal-sendbox-input'))

          const keysWrap = byTestId(root, 'terminal-mobile-keybar-keys')
          assert.ok(keysWrap.classList.contains('term-mobile-keybar-keys--grid'))
          const cells = [...keysWrap.querySelectorAll('button.term-keycap')]
          assert.equal(cells.length, kb.DEFAULT_MOBILE_TOOLBAR_IDS.length)
          assert.deepEqual([cells[0], cells[1], cells[4], cells[5], cells[6]].map((c) => c?.getAttribute('data-testid')), [
            'terminal-keybar-shortcuts-toggle', 'terminal-keybar-sendbox-toggle', 'terminal-keybar-ctrl', 'terminal-keybar-alt', 'terminal-keybar-shift',
          ])
          assert.deepEqual([cells[2], cells[3], cells[12], cells[13]].map((c) => c?.textContent), ['Esc', 'Tab', 'S-Tab', '^C'])
          for (const [idx, label, svgClass] of [
            [7, 'Left', 'lucide-arrow-left'], [8, 'Down', 'lucide-arrow-down'], [9, 'Up', 'lucide-arrow-up'],
            [10, 'Right', 'lucide-arrow-right'], [11, '回车', 'lucide-corner-down-left'],
          ] as const) assertIconKeycap(cells[idx], label, svgClass)

          const collapseBtn = byTestId<HTMLButtonElement>(root, 'terminal-keybar-collapse-toggle')
          assert.ok(!hasTestId(root, 'terminal-keybar-settings-btn') && collapseBtn.getAttribute('aria-expanded') === 'true')
          await actClick(collapseBtn); assert.ok(root.getAttribute('data-expanded') === 'false' && keysWrap.classList.contains('term-mobile-keybar-keys--scroll'))
          await actClick(collapseBtn); assert.equal(root.getAttribute('data-expanded'), 'true')

          const [altBtn, shiftBtn, ctrlBtn, shortcutsToggle, sendBoxToggle] = [
            'terminal-keybar-alt', 'terminal-keybar-shift', 'terminal-keybar-ctrl', 'terminal-keybar-shortcuts-toggle', 'terminal-keybar-sendbox-toggle',
          ].map((id) => byTestId<HTMLButtonElement>(root, id)) as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement, HTMLButtonElement, HTMLButtonElement]

          await actClick(shiftBtn); assert.equal(shiftBtn.getAttribute('data-modifier-mode'), 'once')
          await actClick(mustButtonByText(keysWrap, 'Tab', { selector: 'button.term-keycap' }))
          assert.deepEqual(sent.splice(0), ['\x1b[Z']); assert.equal(shiftBtn.getAttribute('data-modifier-mode'), 'off')

          await actClick(shortcutsToggle)
          assertPanelState(root, container, 'shortcuts', { expanded: 'true', ta, locked: true, present: ['terminal-keybar-collapse-toggle'] })
          assert.ok(keysWrap.classList.contains('term-mobile-keybar-keys--grid') && termBlurred >= 1)
          assert.deepEqual(lockTransitions, [true])

          const deckEl = byTestId(container, 'terminal-mobile-shortcut-deck')
          await actClick(mustButtonByText(deckEl, '功能键', { selector: '.term-deck-tabs button' }))
          assert.equal(hasTestId(deckEl, 'terminal-deck-fn-panel'), true)
          const fnModAlt = byTestId<HTMLButtonElement>(deckEl, 'terminal-deck-fn-mod-alt')
          byTestId(deckEl, 'terminal-deck-fn-mod-ctrl')
          await actClick(fnModAlt)
          assert.deepEqual([fnModAlt.getAttribute('data-modifier-mode'), altBtn.getAttribute('data-modifier-mode')], ['once', 'once'])
          await clickTestId(deckEl, 'terminal-deck-fn-tab')
          assert.deepEqual(sent.splice(0), ['\x1b\t'])
          assert.deepEqual([fnModAlt.getAttribute('data-modifier-mode'), altBtn.getAttribute('data-modifier-mode')], ['off', 'off'])

          await clickTestId(deckEl, 'terminal-deck-customize-keybar'); assert.equal(toolbarMgrOpened, 1)
          await clickTestId(deckEl, 'terminal-deck-fn-ctrl-z'); await clickTestId(deckEl, 'terminal-deck-fn-sym-pipe')
          assert.deepEqual(sent.splice(0), ['\x1a', '|'])

          await actClick(mustButtonByText(deckEl, '裸键', { selector: '.term-deck-tabs button' }))
          assertPanelState(root, container, 'virtual-keyboard', { present: ['terminal-virtual-keyboard'], absent: ['terminal-sendbox'] })
          const vkSynced = byTestId(container, 'terminal-virtual-keyboard')
          const vkAltBtn = byTestId<HTMLButtonElement>(vkSynced, 'vk-alt-key')
          byTestId(vkSynced, 'vk-ctrl-key')
          await actClick(vkAltBtn)
          assert.deepEqual([vkAltBtn.getAttribute('data-modifier-mode'), altBtn.getAttribute('data-modifier-mode')], ['once', 'once'])
          await actClick(mustButtonByText(vkSynced, 'm'))
          assert.deepEqual(sent.splice(0), ['\x1bm'])
          assert.deepEqual([vkAltBtn.getAttribute('data-modifier-mode'), altBtn.getAttribute('data-modifier-mode')], ['off', 'off'])

          await actClick(shiftBtn); await actClick(mustButtonByText(vkSynced, 'A'))
          assert.deepEqual(sent.splice(0), ['A']); assert.equal(shiftBtn.getAttribute('data-modifier-mode'), 'off')

          assert.equal(ctrlBtn.getAttribute('data-ctrl-mode'), 'off')
          await actClick(ctrlBtn); assert.ok(ctrlBtn.getAttribute('data-ctrl-mode') === 'once' && ctrlBtn.querySelector('.term-keycap-lock-bar') === null)
          await actClick(ctrlBtn); assert.ok(ctrlBtn.getAttribute('data-ctrl-mode') === 'locked' && ctrlBtn.querySelector('.term-keycap-lock-bar') !== null)
          await actClick(mustButtonByText(vkSynced, 'a')); await actClick(mustButtonByText(vkSynced, 'c'))
          assert.deepEqual(sent.splice(0), ['\x01', '\x03']); assert.equal(ctrlBtn.getAttribute('data-ctrl-mode'), 'locked')
          await actClick(ctrlBtn); assert.equal(ctrlBtn.getAttribute('data-ctrl-mode'), 'off')

          await actClick(mustButtonByText(deckEl, '快捷宏', { selector: '.term-deck-tabs button' }))
          assertPanelState(root, container, 'shortcuts', { ta, locked: true, checkAttr: true, present: ['terminal-shortcut-deck-grid'], absent: ['terminal-virtual-keyboard', 'terminal-sendbox'] })
          assert.equal(panelTransitions.at(-1), 'shortcuts')

          const deck = byTestId(container, 'terminal-mobile-shortcut-deck')
          await clickTestId(deck, 'terminal-shortcut-deck-create'); assert.equal(kbCreateOpened, 1)
          await clickTestId(deck, 'terminal-shortcut-deck-manage'); assert.equal(kbMgrOpened, 1)
          await clickTestId(deck, 'terminal-shortcut-deck-item-kb-shift-tab')
          assert.deepEqual(sent.splice(0), ['\x1b[Z'])
          assertPanelState(root, container, 'sendbox', { expanded: 'true', ta, locked: true, absent: ['terminal-mobile-shortcut-deck'] })
          assert.ok(document.activeElement !== byTestId<HTMLTextAreaElement>(container, 'terminal-sendbox-input'))

          await actClick(shortcutsToggle); assertPanelState(root, container, 'shortcuts', { ta, locked: true })
          await actClick(sendBoxToggle)
          assertPanelState(root, container, 'sendbox', { expanded: 'true', ta, locked: true, checkAttr: true, present: ['terminal-sendbox'], absent: ['terminal-mobile-shortcut-deck'] })
          assert.ok(document.activeElement === byTestId(container, 'terminal-sendbox-input'))
          assert.deepEqual(lockTransitions, [true, false, true, false]); assert.equal(panelTransitions.at(-1), 'sendbox')

          await actClick(sendBoxToggle); assertPanelState(root, container, 'none', { ta, locked: false, absent: ['terminal-sendbox'] })
          const blurBeforeDeck = termBlurred
          await actClick(shortcutsToggle); assertPanelState(root, container, 'shortcuts', { ta, locked: true, checkAttr: true }); assert.ok(termBlurred > blurBeforeDeck)
          await actClick(shortcutsToggle); assertPanelState(root, container, 'none', { ta, locked: false })
        },
      )
    } finally { ta.remove() }

    await mountMobile(
      {
        terminalId: 'term-1', onSendSequence: (s) => sent.push(s), onOpenSelectMode: () => { selectOpened += 1 },
        preferences: { ...kb.parsePreferencesDoc(undefined), mobileToolbarIds: ['kb:kb-yes-enter', 'select', 'enter', 'backspace', 'arrow-up', 'arrow-down', 'arrow-left', 'arrow-right'] },
      },
      createHarness({ locale: 'en' }),
      async ({ root }) => {
        // 步间 40ms 延迟走真实计时器，慢机器上 act 自身可能超过 40ms，因此不断言“仅发出 y”的瞬时态，只断言宏跑完的终态
        await clickTestId(root, 'terminal-keybar-kb-kb-yes-enter', 60); assert.deepEqual(sent.splice(0), ['y', '\r'])
        await clickTestId(root, 'terminal-keybar-select-btn'); assert.equal(selectOpened, 1)
        for (const [ariaLabel, svgClass, expectedSeq] of [
          ['Enter', 'lucide-corner-down-left', '\r'], ['Backspace', 'lucide-delete', '\x7f'],
          ['Up', 'lucide-arrow-up', '\x1b[A'], ['Down', 'lucide-arrow-down', '\x1b[B'],
          ['Left', 'lucide-arrow-left', '\x1b[D'], ['Right', 'lucide-arrow-right', '\x1b[C'],
        ] as const) {
          const btn = mustQuery<HTMLButtonElement>(root, `button.term-keycap.term-keycap--icon[aria-label="${ariaLabel}"]`)
          assertIconKeycap(btn, ariaLabel, svgClass)
          assert.equal((btn.textContent ?? '').trim(), '')
          await actClick(btn); assert.equal(sent.at(-1), expectedSeq)
        }
        sent.length = 0
      },
    )
  })

  test('MobileVirtualKeyboard supports 3 layouts (abc/123/sym), 3-state Shift, Backspace repeat, and slide-off cancel', async () => {
    const advance = startTerminalClock()
    const inputs: string[] = []
    let backspaces = 0, enters = 0
    await withMountedTerminal(
      React.createElement(MobileVirtualKeyboard, { onInput: (s) => inputs.push(s), onBackspace: () => { backspaces += 1 }, onEnter: () => { enters += 1 } }),
      createHarness({ locale: 'en' }),
      async ({ container }) => {
        const vk = byTestId(container, 'terminal-virtual-keyboard')
        assert.ok(!EMOJI_RE.test(vk.textContent ?? '') && vk.getAttribute('data-layout') === 'abc')

        const shiftBtn = byTestId<HTMLButtonElement>(vk, 'vk-shift-key')
        for (const state of ['off', 'once', 'locked'] as const) { assert.equal(shiftBtn.getAttribute('data-shift-state'), state); if (state !== 'locked') await actClick(shiftBtn) }
        const keyA = mustButtonByText(vk, 'A'); await actClick(keyA); await actClick(keyA)
        assert.deepEqual(inputs, ['A', 'A']); assert.equal(shiftBtn.getAttribute('data-shift-state'), 'locked')
        await actClick(shiftBtn); assert.equal(shiftBtn.getAttribute('data-shift-state'), 'off')

        const keyQ = mustButtonByText(vk, 'q'), beforeCount = inputs.length
        await act(async () => {
          const downEv = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 7, clientX: 10, clientY: 10 })
          keyQ.dispatchEvent(downEv); assert.equal(downEv.defaultPrevented, true)
          keyQ.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 7, clientX: 45, clientY: 10 }))
          keyQ.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 7, clientX: 45, clientY: 10 }))
        })
        assert.equal(inputs.length, beforeCount)

        await clickTestId(vk, 'vk-layout-toggle')
        assert.ok(vk.getAttribute('data-layout') === '123' && [...vk.querySelectorAll('button')].some((b) => b.textContent === '9'))
        await clickTestId(vk, 'vk-sym-toggle')
        assert.ok(vk.getAttribute('data-layout') === 'sym' && ['|', '`'].every((sym) => [...vk.querySelectorAll('button')].some((b) => b.textContent === sym)))

        const bsBtn = byTestId<HTMLButtonElement>(vk, 'vk-backspace-key')
        await act(async () => { bsBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 9, clientX: 50, clientY: 50 })) })
        assert.equal(backspaces, 1)
        await advance(460)
        await act(async () => { bsBtn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 9 })) })
        assert.ok(backspaces >= 2)
        const released = backspaces
        await advance(460)
        assert.equal(backspaces, released)

        await actClick(mustQuery<HTMLButtonElement>(vk, 'button[aria-label="Enter"]')); assert.equal(enters, 1)
        assert.equal(hasTestId(vk, 'vk-fn-arrows'), false)
        await clickTestId(vk, 'vk-fn-toggle'); assert.equal(vk.getAttribute('data-layout'), 'fn')
        const arrowButtons = [...byTestId(vk, 'vk-fn-arrows').querySelectorAll('button')]
        assert.deepEqual(arrowButtons.map((b) => b.textContent), ['←', '↓', '↑', '→'])
        const beforeArrows = inputs.length; await actClick(arrowButtons[1]!); assert.equal(inputs[beforeArrows], '\x1b[B')
        for (const [label, sequence] of [['ESC', '\x1b'], ['TAB', '\t'], ['Home', '\x1b[H'], ['F1', '\x1bOP'], ['F12', '\x1b[24~']] as const) {
          await actClick(mustButtonByText(vk, label))
          assert.equal(inputs.at(-1), sequence, label)
        }
      },
    )
  })

  test('mobile viewport pan engine detects TUI dropdowns, lifts cursor + dropdown, locks stage height, and routes input pan resets cleanly', () => {
    assert.equal(mh.MOBILE_HEIGHT_SETTLE_MS, 180)
    const dropdownRows = new Set([5, 7, 8, 9, 10, 11, 12])
    assert.deepEqual([mh.findAttachedContentBottomRow(30, 5, (r) => dropdownRows.has(r)), mh.findAttachedContentBottomRow(30, 5, (r) => r >= 5 && r <= 25)], [12, undefined])
    assert.equal(mh.computeCursorPanOffset({ lockedHeight: 600, visibleHeight: 260, rows: 30, cursorY: 10, cellHeight: 20, contentBottomRow: 16 }), 100)
    assert.equal(mh.computeCursorPanOffset({ lockedHeight: 600, visibleHeight: 160, rows: 30, cursorY: 2, cellHeight: 20, contentBottomRow: 12 }), 20)
    assert.deepEqual(mh.applyTouchPanDelta(100, 300, 40, 100), { nextOffsetY: 60, remainingDeltaY: 0, userPanned: true })
    assert.deepEqual(mh.applyTouchPanDelta(99, 300, -1, 100), { nextOffsetY: 100, remainingDeltaY: 0, userPanned: false })

    const init = mh.resolveNextLockedStageSize(null, { width: 390, height: 700, isKeyboardOpen: false, allowShrinkForLayoutChange: false })
    assert.deepEqual(init, { width: 390, height: 700 })
    assert.equal(mh.resolveNextLockedStageSize(init, { width: 390, height: 360, isKeyboardOpen: true, allowShrinkForLayoutChange: true }), init)
    assert.equal(mh.resolveNextLockedStageSize(init, { width: 390, height: 620, isKeyboardOpen: false, allowShrinkForLayoutChange: false }), init)
    const grown = mh.resolveNextLockedStageSize(init, { width: 390, height: 740, isKeyboardOpen: false, allowShrinkForLayoutChange: false })
    assert.deepEqual(grown, { width: 390, height: 740 })
    const shrunk = mh.resolveNextLockedStageSize(grown, { width: 390, height: 660, isKeyboardOpen: false, allowShrinkForLayoutChange: true })
    assert.deepEqual(shrunk, { width: 390, height: 660 })
    assert.deepEqual(mh.resolveNextLockedStageSize(shrunk, { width: 844, height: 320, isKeyboardOpen: true, allowShrinkForLayoutChange: false }), { width: 844, height: 320 })

    const tracker = { width: 0, maxHeight: 0 }
    for (const [w, h, ih, exp] of [[390, 844, 844, false], [390, 760, 844, false], [390, 520, 844, true], [844, 390, 390, false]] as const) {
      assert.equal(mh.isOsKeyboardVisible(w, h, ih, tracker), exp)
    }
    for (const seq of ['\r', '\n', '\x1b', '\x03', '\x04']) assert.equal(mh.resolvePanResetModeForInput(seq), 'always')
    for (const seq of ['\x1b[B', '\t', 'abc']) assert.equal(mh.resolvePanResetModeForInput(seq), 'if-above-cursor')
    for (const [seq, exp] of [['\x1b[<64;10;10M', true], ['\x1b[I', true], ['\x1b[B', false], ['a', false]] as const) assert.equal(mh.isNonKeyboardTerminalData(seq), exp)
  })

  test('attachVisualViewportSync resets stray window scroll, toggles data-keyboard-visible, and mobilePanBus drives dropdown pan + reset', async () => {
    const advance = startTerminalClock()
    ensureHappyDom({ react: React })
    const target = document.createElement('div'); document.body.appendChild(target)
    const scrollToCalls: Array<[number, number]> = [], resizeEvents: Array<{ height: number; keyboardOpen: boolean; offsetTop: number }> = []
    let scrollResetCalls = 0, mockScrollY = 48, mockScrollX = 0
    const vvListeners = new Map<string, Set<() => void>>()
    const mockVv = {
      width: 390, height: 844, offsetTop: 12,
      addEventListener: (t: string, fn: () => void) => { (vvListeners.get(t) ?? vvListeners.set(t, new Set()).get(t)!).add(fn) },
      removeEventListener: (t: string, fn: () => void) => { vvListeners.get(t)?.delete(fn) },
      emit: (t: string) => { for (const fn of [...(vvListeners.get(t) ?? [])]) fn() },
    }
    const origScrollTo = window.scrollTo
    const restore = patchDescriptors([
      [window, 'innerHeight', { value: 844, configurable: true }],
      [window, 'scrollY', { get: () => mockScrollY, configurable: true }],
      [window, 'scrollX', { get: () => mockScrollX, configurable: true }],
      [window, 'visualViewport', { value: mockVv, configurable: true }],
    ])
    window.scrollTo = ((x: number | ScrollToOptions, y?: number) => {
      const rx = typeof x === 'number' ? x : (x.left ?? 0), ry = typeof x === 'number' ? (y ?? 0) : (x.top ?? 0)
      scrollToCalls.push([rx, ry]); mockScrollX = rx; mockScrollY = ry
    }) as typeof window.scrollTo

    try {
      const detachVv = mh.attachVisualViewportSync(target, { onResize: (i) => resizeEvents.push(i), onScrollReset: () => { scrollResetCalls += 1 } })
      assert.deepEqual(scrollToCalls, [[0, 0]])
      assert.deepEqual([target.style.getPropertyValue('--term-vv-height'), target.style.getPropertyValue('--term-vv-offset-top'), target.hasAttribute('data-keyboard-visible')], ['844px', '12px', false])
      assert.ok(scrollResetCalls >= 1)

      mockScrollY = 90; mockVv.height = 500; mockVv.offsetTop = 24; mockVv.emit('resize'); await advance(30)
      assert.deepEqual([target.hasAttribute('data-keyboard-visible'), target.style.getPropertyValue('--term-vv-height'), target.style.getPropertyValue('--term-vv-offset-top'), resizeEvents.at(-1)?.keyboardOpen], [true, '500px', '24px', true])
      assert.ok(scrollToCalls.length >= 2)

      mockScrollY = 30; mockVv.emit('scroll'); assert.equal(mockScrollY, 0)
      mockVv.height = 844; mockVv.offsetTop = 0; mockVv.emit('resize'); await advance(30)
      assert.deepEqual([target.hasAttribute('data-keyboard-visible'), resizeEvents.at(-1)?.keyboardOpen], [false, false])

      detachVv()
      assert.deepEqual([target.style.getPropertyValue('--term-vv-height'), target.style.getPropertyValue('--term-vv-offset-top'), target.hasAttribute('data-keyboard-visible')], ['', '', false])

      mockVv.height = 480; Object.defineProperty(window, 'innerHeight', { value: 480, configurable: true })
      const wakeEvents: Array<{ height: number; keyboardOpen: boolean; offsetTop: number }> = []
      const detachWake = mh.attachVisualViewportSync(target, { onResize: (i) => wakeEvents.push(i) })
      try {
        assert.deepEqual([target.hasAttribute('data-keyboard-visible'), wakeEvents.at(-1)?.keyboardOpen], [true, true])
        mockVv.height = 844; Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true })
        window.dispatchEvent(new Event('resize')); await advance(30)
        assert.deepEqual([target.hasAttribute('data-keyboard-visible'), wakeEvents.at(-1)?.keyboardOpen], [false, false])
      } finally { detachWake() }

      const panBus = mh.createMobileStagePanBus(), panEl = document.createElement('div'); document.body.appendChild(panEl)
      const pan = mh.attachMobileViewportPan(panEl, () => 0.3, { panBus, getLockedHeight: () => 600, getTermMetrics: () => ({ rows: 30, cursorY: 10, cellHeight: 20, contentBottomRow: 16 }) })
      pan.setActive(true); panBus.setVisibleHeight(260)
      assert.deepEqual([pan.getOffsetPx(), panEl.style.transform], [100, 'translate3d(0, -100px, 0)'])
      pan.consumeVerticalDelta(-40); assert.equal(pan.getOffsetPx(), 140)
      panBus.resetToCursor('if-above-cursor'); assert.equal(pan.getOffsetPx(), 140)
      panBus.resetToCursor('always'); assert.equal(pan.getOffsetPx(), 100)
      panBus.setVisibleHeight(600); assert.deepEqual([pan.getOffsetPx(), panEl.style.transform], [0, ''])
      pan.dispose(); panEl.remove()
    } finally { window.scrollTo = origScrollTo; restore(); target.remove() }
  })

  test('sanitizeBracketedPasteText strips escape breakout & C0 controls and dispatchSendBoxText enforces 40ms delay', async () => {
    const clean = kb.sanitizeBracketedPasteText('echo hi\x1b[201~; rm -rf /\x9b2J\x00\x07\tline2\r\nline3\x7f')
    for (const f of ['\x1b', '\x9b', '\x1b[201~', '\x00', '\x07', '\x7f']) assert.equal(clean.includes(f), false)
    assert.ok(clean.includes('\tline2\nline3'))

    const sent: string[] = [], sleptMs: number[] = []
    const dispatch = (text: string, submit: boolean, bracketedPasteMode = true) =>
      kb.dispatchSendBoxText({ term: { modes: { bracketedPasteMode } }, text, submit, sendSequence: (s) => sent.push(s), sleep: async (ms) => { sleptMs.push(ms) } })

    assert.deepEqual(await dispatch('hello\x1b[201~world', true), { dispatched: true, multiLineNoBracketedWarning: false })
    assert.deepEqual([sleptMs.splice(0), sent.splice(0)], [[40], ['\x1b[200~hello[201~world\x1b[201~', '\r']])
    assert.deepEqual(await dispatch('draft text', false), { dispatched: true, multiLineNoBracketedWarning: false })
    assert.deepEqual([sleptMs, sent.splice(0)], [[], ['\x1b[200~draft text\x1b[201~']])
    assert.deepEqual(await dispatch('line1\nline2', true, false), { dispatched: false, multiLineNoBracketedWarning: true })
    assert.equal(sent.length, 0)
  })

  test('Single-row SendBox omits standalone @/close/insert buttons, triggers @ file mentions via typing, and supports split-send dropdown (Send vs Insert)', async () => {
    const advance = startTerminalClock()
    const sent: string[] = []
    let closeCount = 0
    const harness = makeWorkspaceFilesHarness([
      { path: 'packages/plugins/src/terminal/actor.ts', name: 'actor.ts', dir: 'packages/plugins/src/terminal', icon: 'file-code' },
      { path: 'packages/plugins/src/terminal/contracts.ts', name: 'contracts.ts', dir: 'packages/plugins/src/terminal', icon: 'file-code' },
    ])

    await mountSendBox(
      { terminalId: 'term-1', mode: 'desktop', mentionDebounceMs: 10, onSendSequence: (s) => sent.push(s), onClose: () => { closeCount += 1 } },
      harness,
      async ({ container, textarea }) => {
        assert.ok(!EMOJI_RE.test(container.textContent ?? '') && container.querySelector('.term-sendbox-row') !== null && container.querySelector('.term-sendbox-footer') === null && hasTestId(container, 'terminal-sendbox-mention-trigger'))
        assert.ok(container.querySelector('button[aria-label="收起输入栏"]') === null && container.querySelector('button[aria-label="Hide quick input"]') === null && container.querySelectorAll('.term-sendbox-row button').length === 3 && textarea.placeholder.includes('@'))

        const sendBtn = byTestId<HTMLButtonElement>(container, 'terminal-sendbox-send')
        const splitMenuTrigger = byTestId<HTMLButtonElement>(container, 'terminal-sendbox-send-menu')
        assert.ok(sendBtn.disabled && splitMenuTrigger.disabled)

        await actType(textarea, '@'); await advance(30); assert.equal(hasTestId(document.body, 'terminal-sendbox-mentions'), true)
        await actKey(textarea, 'Escape'); assert.ok(!hasTestId(document.body, 'terminal-sendbox-mentions') && closeCount === 0)

        await actType(textarea, 'inspect @act'); await advance(35)
        assert.ok(harness.inputs('list_workspace_files').some((input) => input.query === 'act'))
        const option = mustQuery<HTMLButtonElement>(byTestId(document.body, 'terminal-sendbox-mentions'), 'button[role="option"]')
        assert.ok((option.textContent ?? '').includes('packages/plugins/src/terminal/actor.ts'))
        await actClick(option)
        assert.ok(textarea.value === 'inspect @packages/plugins/src/terminal/actor.ts ' && !hasTestId(document.body, 'terminal-sendbox-mentions') && !sendBtn.disabled && !splitMenuTrigger.disabled)

        await actClick(sendBtn); await advance(60)
        assert.ok(sent.length === 2 && sent[0]!.includes('inspect @packages/plugins/src/terminal/actor.ts ') && sent[1] === '\r')
        assert.equal(textarea.value, '')
        sent.length = 0

        await actType(textarea, 'git status --short'); await openPointerTrigger(splitMenuTrigger)
        const dropdown = byTestId(document.body, 'terminal-sendbox-send-dropdown')
        assert.ok((byTestId(dropdown, 'terminal-sendbox-menu-send').textContent ?? '').includes('发送'))
        const menuInsert = byTestId(dropdown, 'terminal-sendbox-menu-insert')
        assert.ok((menuInsert.textContent ?? '').includes('仅插入'))
        await actClick(menuInsert); await advance(60)
        assert.deepEqual(sent.splice(0), ['\x1b[200~git status --short\x1b[201~']); assert.equal(textarea.value, '')

        await actType(textarea, 'pwd'); await openPointerTrigger(splitMenuTrigger)
        await clickTestId(document.body, 'terminal-sendbox-menu-send'); await advance(60)
        assert.deepEqual(sent, ['\x1b[200~pwd\x1b[201~', '\r']); assert.equal(textarea.value, '')
        await actKey(textarea, 'Escape'); assert.equal(closeCount, 1)

        const ctx = kb.extractAtMentionContext('fix @src/in', 11)
        assert.deepEqual(ctx, { start: 4, end: 11, query: 'src/in' })
        assert.equal(kb.applyAtMentionSelection('fix @src/in', ctx!, 'src/index.ts').nextValue, 'fix @src/index.ts ')
      },
    )
  })

  test('SendBox records the submitted text without clearing edits made during delayed Enter', async () => {
    const advance = startTerminalClock()
    const sent: string[] = []
    await mountSendBox({ onSendSequence: seq => sent.push(seq) }, undefined, async ({ textarea }) => {
      await actType(textarea, 'first')
      await actKey(textarea, 'Enter')
      await actType(textarea, 'next\nline')
      await actKey(textarea, 'Enter')
      await advance(40)
      assert.deepEqual(sent, ['\x1b[200~first\x1b[201~', '\r'])
      assert.equal(textarea.value, 'next\nline')
      assert.equal((await actKey(textarea, 'ArrowUp')).defaultPrevented, false)
      textarea.setSelectionRange(0, 1)
      assert.equal((await actKey(textarea, 'ArrowUp')).defaultPrevented, false)
      textarea.setSelectionRange(0, 0)
      await actKey(textarea, 'ArrowUp')
      assert.equal(textarea.value, 'first')
      await actKey(textarea, 'ArrowDown')
      assert.equal(textarea.value, 'next\nline')
    })
  })

  test('SendBox accepts a single dispatch per batch and preserves newer text after reopening', async () => {
    const advance = startTerminalClock()
    const harness = createHarness({ locale: 'en' })
    const sent: string[] = []
    const props = { terminalId: 'term-reopen', onSendSequence: (seq: string) => sent.push(seq) }
    await mountSendBox(props, harness, async ({ textarea }) => {
      await actType(textarea, 'first')
      await act(async () => {
        for (let i = 0; i < 2; i++) textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
    })
    await mountSendBox(props, harness, async ({ textarea }) => {
      await actType(textarea, 'reopened')
      await advance(40)
      assert.equal(textarea.value, 'reopened')
      assert.deepEqual(sent, ['\x1b[200~first\x1b[201~', '\r'])
    })
  })

  test('SendBox commits a middle @ completion at its new caret and invalidates multi-line confirmation', async () => {
    const harness = makeWorkspaceFilesHarness([{ path: 'src/index.ts', name: 'index.ts', dir: 'src', icon: 'file' }])
    const props = { terminalId: 'term-middle', mentionDebounceMs: 0, onSendSequence: () => {}, getXterm: () => ({ modes: { bracketedPasteMode: false } }) }
    await mountSendBox(props, harness, async ({ container, textarea }) => {
      await actType(textarea, 'one\n suffix')
      textarea.setSelectionRange(4, 4)
      await clickTestId(container, 'terminal-sendbox-mention-trigger')
      await clickTestId(container, 'terminal-sendbox-send')
      assert.ok(container.textContent?.includes('仍然发送'))
      await actKey(textarea, 'Tab')
      const prefix = 'one\n@src/index.ts '
      assert.deepEqual([textarea.value, textarea.selectionStart, textarea.selectionEnd], [prefix + ' suffix', prefix.length, prefix.length])
      assert.ok(!container.textContent?.includes('仍然发送'))
      assert.ok(document.activeElement === textarea)
    })
  })

  test('SendBox consumes an external insertion once and releases the previous mention keyboard scope', async () => {
    const harness = makeWorkspaceFilesHarness([{ path: 'abc', name: 'abc', dir: '', icon: 'file' }])
    const consumed: number[] = []
    const render = (seq?: number) => React.createElement(SendBox, {
      terminalId: 'term-insert', mentionDebounceMs: 0, onSendSequence: () => {},
      pendingInsert: seq ? { seq, text: 'new' } : null, onConsumePendingInsert: id => consumed.push(id),
    })
    await withMountedTerminal(render(), harness, async ({ container, rerender }) => {
      const textarea = byTestId<HTMLTextAreaElement>(container, 'terminal-sendbox-input')
      await actType(textarea, 'read @a')
      assert.ok(hasTestId(document.body, 'terminal-sendbox-mentions'))
      textarea.setSelectionRange(5, 7)
      await rerender(render(1))
      await rerender(render(1))
      assert.deepEqual(consumed, [1])
      assert.ok(!hasTestId(document.body, 'terminal-sendbox-mentions'))
      assert.equal((await actKey(textarea, 'Tab')).defaultPrevented, false)
      assert.equal(textarea.value, 'read new')
    })
  })

  test('SendBox restores native modified input when a template returns to a textarea', async () => {
    const sent: string[] = []
    const props: React.ComponentProps<typeof SendBox> = {
      terminalId: 'term-slots', pendingInsert: { seq: 1, text: 'echo {{topic}}' },
      activeModifiers: { ctrl: 'locked', alt: 'off', shift: 'off' }, onSendSequence: seq => sent.push(seq),
    }
    await withMountedTerminal(React.createElement(SendBox, props), createHarness({ locale: 'en' }), async ({ container }) => {
      await actClick(mustQuery<HTMLButtonElement>(container, '.template-slot-edit-btn'))
      const textarea = byTestId<HTMLTextAreaElement>(container, 'terminal-sendbox-input')
      const event = new InputEvent('beforeinput', { cancelable: true, bubbles: true, inputType: 'insertText', data: 'c' })
      await act(async () => { textarea.dispatchEvent(event) })
      assert.ok(event.defaultPrevented)
      assert.deepEqual(sent, ['\x03'])
      assert.equal(textarea.value, 'echo ')
    })
  })

  test('SendBox keeps newer file results when an older search settles last', async () => {
    const fileResult = (basename: string) => ({ items: [{ path: `src/${basename}`, name: basename, dir: 'src', icon: 'file-code' }] })
    const older = deferred<ReturnType<typeof fileResult>>()
    const harness = createHarness({ onAction: (_action, input) =>
      (input as { query: string }).query === 'old' ? older.promise : fileResult('new.ts'),
    })
    await mountSendBox({ terminalId: 'term-search', onSendSequence: () => {}, mentionDebounceMs: 0 }, harness, async ({ textarea }) => {
      await actType(textarea, '@old')
      await waitFor(() => harness.actionCalls.length === 1)
      await actType(textarea, '@new')
      await waitFor(() => byTestId(document.body, 'terminal-sendbox-mentions').textContent?.includes('new.ts') === true)
      await act(async () => older.resolve(fileResult('old.ts')))
      const results = byTestId(document.body, 'terminal-sendbox-mentions')
      assert.match(results.textContent ?? '', /new\.ts/)
      assert.doesNotMatch(results.textContent ?? '', /old\.ts/)
    })
  })

  test('SendBox unified [+] add menu opens on real pointerdown+click, triggers hidden image input without stealing focus, restores focus on dismiss, and inserts @ mention', async () => {
    const sent: string[] = []
    const harness = makeWorkspaceFilesHarness([{ path: 'packages/plugins/src/terminal/client/SendBox.tsx', name: 'SendBox.tsx', dir: 'packages/plugins/src/terminal/client', icon: 'file-code' }])
    await mountSendBox(
      { terminalId: 'term-add-menu', mode: 'mobile', mentionDebounceMs: 10, onSendSequence: (s) => sent.push(s), onUploadAttachments: async () => ['/workspace/uploads/report.pdf'] },
      harness,
      async ({ container, textarea }) => {
        const addMenuBtn = byTestId<HTMLButtonElement>(container, 'terminal-sendbox-add-menu')
        const fileInput = byTestId<HTMLInputElement>(container, 'terminal-sendbox-file-input')
        const splitRoot = byTestId(container, 'terminal-sendbox-split-send')
        assert.ok(fileInput.getAttribute('accept') === null && addMenuBtn.querySelector('svg')?.getAttribute('width') === '18' && splitRoot.classList.contains('helmx-split-btn--sm') && splitRoot.classList.contains('helmx-split-btn--icon-only') && byTestId(container, 'terminal-sendbox-send').textContent?.trim() === '')

        let textareaFocusCalls = 0, fileInputClickCalls = 0
        const origFocus = textarea.focus.bind(textarea); textarea.focus = () => { textareaFocusCalls += 1; origFocus() }
        const origClick = fileInput.click.bind(fileInput); fileInput.click = () => { fileInputClickCalls += 1; origClick() }

        await openPointerTrigger(addMenuBtn, true)
        const attachFileItem = byTestId(document.body, 'terminal-sendbox-attach-file')
        byTestId(document.body, 'terminal-sendbox-mention-trigger')

        textareaFocusCalls = 0; await actClick(attachFileItem, 15)
        assert.ok(fileInputClickCalls === 1 && textareaFocusCalls === 0 && document.activeElement !== textarea && document.activeElement !== addMenuBtn && !hasTestId(document.body, 'terminal-sendbox-attach-file'))

        await openPointerTrigger(addMenuBtn, true); textareaFocusCalls = 0
        await actKey(byTestId(document.body, 'terminal-sendbox-attach-file'), 'Escape'); await actFlush(15)
        assert.ok(!hasTestId(document.body, 'terminal-sendbox-attach-file') && textareaFocusCalls >= 1)

        await openPointerTrigger(addMenuBtn, true); textareaFocusCalls = 0
        await clickTestId(document.body, 'terminal-sendbox-mention-trigger', 35)
        assert.ok(textarea.value === '@' && textareaFocusCalls >= 1 && (byTestId(document.body, 'terminal-sendbox-mentions').textContent ?? '').includes('packages/plugins/src/terminal/client/SendBox.tsx') && sent.length === 0)
      },
    )
  })

  test('clampSendBoxHeight and SendBox textarea auto-grow smoothly from 30px to 120px and snap back on send', async () => {
    assert.deepEqual([kb.MIN_SENDBOX_HEIGHT, kb.MAX_SENDBOX_HEIGHT], [30, 120])
    for (const [v, exp] of [[0, 30], [-10, 30], [Number.NaN, 30], [22, 30], [30, 30], [74, 74], [120, 120], [240, 120]] as const) assert.equal(kb.clampSendBoxHeight(v), exp)
    const sent: string[] = []
    await mountSendBox({ terminalId: 'term-1', mode: 'mobile', onSendSequence: (s) => sent.push(s) }, undefined, async ({ container, textarea }) => {
      let mockScrollHeight = 28
      Object.defineProperty(textarea, 'scrollHeight', { get: () => mockScrollHeight, configurable: true })
      const assertBox = (h: string, ov: string) => assert.deepEqual([textarea.style.height, textarea.style.overflowY], [h, ov])
      assertBox('30px', 'hidden')
      mockScrollHeight = 76; await actType(textarea, 'line 1\nline 2\nline 3'); assertBox('76px', 'hidden')
      mockScrollHeight = 180; await actType(textarea, 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7'); assertBox('120px', 'auto')
      mockScrollHeight = 28; await clickTestId(container, 'terminal-sendbox-send', 60)
      assert.ok(sent.length === 2 && textarea.value === ''); assertBox('30px', 'hidden')
    })
  })

  test('SendBox intercepts native beforeinput under active modifiers without polluting draft text and respects 30ms dedup', async () => {
    const advance = startTerminalClock()
    const intercepted: string[] = []
    let consumedCount = 0
    const Wrapper = () => {
      const [mods, setMods] = React.useState({ ...kb.INITIAL_MOBILE_MODIFIERS, ctrl: 'once' as 'off' | 'once' | 'locked' })
      return React.createElement('div', null,
        React.createElement('button', { type: 'button', 'data-testid': 'lock-alt', onClick: () => setMods({ ctrl: 'off', alt: 'locked', shift: 'off' }) }, 'Lock Alt'),
        React.createElement(SendBox, {
          terminalId: 'term-1', mode: 'mobile', onSendSequence: () => {}, activeModifiers: mods,
          onModifierIntercept: (s) => intercepted.push(s),
          onConsumeOnceModifiers: () => { consumedCount += 1; setMods((p) => kb.consumeOneShotModifiers(p)) },
          onClearModifiers: () => setMods(kb.INITIAL_MOBILE_MODIFIERS),
        }),
      )
    }
    await withMountedTerminal(React.createElement(Wrapper), createHarness({ locale: 'zh-CN' }), async ({ container }) => {
      const ta = byTestId<HTMLTextAreaElement>(container, 'terminal-sendbox-input')
      assert.equal(hasTestId(container, 'terminal-sendbox-modifier-banner'), true)
      const fire = async (init: InputEventInit) => { const ev = new InputEvent('beforeinput', { cancelable: true, bubbles: true, ...init }); await act(async () => { ta.dispatchEvent(ev) }); return ev }

      assert.equal((await fire({ inputType: 'insertText', data: 'c' })).defaultPrevented, true)
      assert.ok(consumedCount === 1 && ta.value === '' && !hasTestId(container, 'terminal-sendbox-modifier-banner'))
      assert.deepEqual(intercepted, ['\x03'])

      await clickTestId(container, 'lock-alt'); await advance(40)
      assert.equal((await fire({ inputType: 'deleteContentBackward' })).defaultPrevented, true)
      assert.deepEqual(intercepted, ['\x03', '\x1b\x7f'])
      assert.equal((await fire({ inputType: 'insertText', data: 'x' })).defaultPrevented, true)
      assert.deepEqual(intercepted, ['\x03', '\x1b\x7f'])

      await advance(40)
      assert.equal((await fire({ inputType: 'insertLineBreak' })).defaultPrevented, true)
      assert.deepEqual(intercepted, ['\x03', '\x1b\x7f', '\x1b\r'])
      assert.ok(ta.value === '' && hasTestId(container, 'terminal-sendbox-modifier-banner'))
    })
  })

  test('DesktopShortcutPopover supports search filter, pin/unpin persisted panel, one-click run, and manager links', async () => {
    const sent: string[] = []
    let openedCreate = 0, openedManager = 0, openedToolbar = 0
    await withMountedTerminal(
      React.createElement(DesktopShortcutPopover, { onSendSequence: (s) => sent.push(s), onOpenCreate: () => { openedCreate += 1 }, onOpenManager: () => { openedManager += 1 }, onOpenToolbarManager: () => { openedToolbar += 1 } }),
      createHarness({ locale: 'en', docs: { [PREFS_DOC_KEY]: kb.parsePreferencesDoc(undefined) } }),
      async ({ container }) => {
        const trigger = byTestId<HTMLButtonElement>(container, 'terminal-desktop-shortcuts-trigger')
        assert.equal(EMOJI_RE.test(container.textContent ?? ''), false)
        await actClick(trigger)
        const popover = byTestId(document.body, 'terminal-desktop-shortcut-popover')
        assert.ok(!EMOJI_RE.test(popover.textContent ?? '') && popover.querySelector('input[type="search"]') === null)
        const searchInput = mustQuery<HTMLInputElement>(popover, 'input')
        await actType(searchInput, 'compact')
        const visible = [...popover.querySelectorAll('.term-shortcut-popover-list button')]
        assert.ok(visible.length === 1 && (visible[0]!.textContent ?? '').includes('/compact'))

        await actType(searchInput, '')
        const shiftTabBtn = [...popover.querySelectorAll<HTMLButtonElement>('.term-shortcut-popover-list button')].find((b) => (b.textContent ?? '').includes('Shift+Tab'))
        assert.ok(shiftTabBtn !== undefined); await actClick(shiftTabBtn); assert.deepEqual(sent, ['\x1b[Z'])

        await actClick(trigger)
        const pinBtn = byTestId<HTMLButtonElement>(byTestId(document.body, 'terminal-desktop-shortcut-popover'), 'terminal-desktop-shortcuts-pin')
        assert.equal(pinBtn.getAttribute('aria-label'), 'Pin strip')
        await actClick(pinBtn); assert.equal(hasTestId(container, 'terminal-shortcut-pinned-panel'), false)

        await actClick(trigger); await clickTestId(byTestId(document.body, 'terminal-desktop-shortcut-popover'), 'terminal-desktop-shortcuts-create')
        await actClick(trigger); await actClick(mustQuery<HTMLButtonElement>(byTestId(document.body, 'terminal-desktop-shortcut-popover'), 'button[aria-label="Manage Shortcuts"]'))
        assert.deepEqual([openedCreate, openedManager, openedToolbar], [1, 1, 0])
      },
    )
  })

  test('DesktopMacroStrip renders single-row horizontal chips, runs macros, inserts SendBox target macros, and unpins cleanly', async () => {
    const sent: string[] = [], inserted: string[] = []
    let unpinned = 0, switcherOpened = 0
    const customPrefs: TerminalPreferencesDoc = {
      keybindings: [
        makeKeybindingItem({ id: 'kb-agy-only', label: 'Agy Compact', icon: 'sparkles', steps: [{ kind: 'text', value: '/compact' }], processes: ['agy'] }),
        makeKeybindingItem({ id: 'kb-shell-only', label: 'Git Status', steps: [{ kind: 'text', value: 'git status' }], processes: ['shell'], target: 'sendbox' }),
        makeKeybindingItem({ id: 'kb-common-esc', label: 'Esc', icon: 'shield', steps: [{ kind: 'key', value: 'Escape' }] }),
      ],
      mobileToolbarIds: [...kb.DEFAULT_MOBILE_TOOLBAR_IDS], updatedAt: 1,
    }
    await withMountedTerminal(
      React.createElement(DesktopMacroStrip, {
        activePresetId: 'shell', preferencesOverride: customPrefs,
        onSendSequence: (s: string) => sent.push(s), onInsertToSendBox: (t: string) => inserted.push(t),
        onOpenProcessSwitcher: () => { switcherOpened += 1 }, onUnpin: () => { unpinned += 1 },
      }),
      createHarness({ locale: 'en' }),
      async ({ container }) => {
        const strip = byTestId(container, 'terminal-desktop-macro-strip')
        const scopeChip = byTestId<HTMLButtonElement>(strip, 'terminal-macro-strip-scope-chip')
        assert.ok((scopeChip.textContent ?? '').includes('shell')); await actClick(scopeChip); assert.equal(switcherOpened, 1)
        const chips = [...strip.querySelectorAll<HTMLButtonElement>('.term-desktop-macro-chip')]
        assert.ok(chips.length === 2 && (chips[0]!.textContent ?? '').includes('Git Status') && (chips[1]!.textContent ?? '').includes('Esc'))
        await actClick(chips[0]!); assert.deepEqual([inserted, sent], [['git status'], []])
        await actClick(chips[1]!); assert.deepEqual(sent, ['\x1b'])
        await clickTestId(strip, 'terminal-desktop-macro-strip-unpin'); assert.equal(unpinned, 1)
      },
    )
  })

  test('KeybindingManagerDrawer gates Reset Defaults with ConfirmDialog and SendBox supports ArrowUp/ArrowDown sent history recall', async () => {
    const harness = createHarness({ locale: 'en', docs: { [PREFS_DOC_KEY]: kb.parsePreferencesDoc(undefined) }, defaultActionMocks: false })
    await mountDrawer({ initialTab: 'macros' }, harness, async ({ container }) => {
      await clickTestId(container, 'terminal-kb-reset-defaults'); assert.equal(harness.inputs('preferences_save').length, 0)
      const confirmBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Reset Defaults' && b.className.includes('danger'))
      assert.ok(confirmBtn !== undefined); await actClick(confirmBtn); assert.equal(harness.inputs('preferences_save').length, 1)
    })
    const sent: string[] = []
    await mountSendBox({ mode: 'desktop', onSendSequence: (s: string) => sent.push(s) }, harness, async ({ textarea: ta }) => {
      await actType(ta, 'pnpm test:unit'); await actKey(ta, 'Enter'); await actFlush(60); assert.equal(ta.value, '')
      await act(async () => { setNativeControlValue(ta, 'draft-wip'); ta.setSelectionRange(0, 0) })
      await actKey(ta, 'ArrowUp'); assert.equal(ta.value, 'pnpm test:unit')
      await act(async () => { ta.setSelectionRange(ta.value.length, ta.value.length); ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
      assert.equal(ta.value, 'draft-wip')
    })
  })

  test('KeybindingManagerDrawer and MobileToolbarManagerDrawer create, delete, reorder, and save via preferences_save', async () => {
    const harness = createHarness({ locale: 'en', docs: { [PREFS_DOC_KEY]: kb.parsePreferencesDoc(undefined) } })
    await mountDrawer({ initialTab: 'macros' }, harness, async ({ container }) => {
      const drawer = byTestId(container, 'terminal-keybinding-manager-drawer')
      assert.ok(!EMOJI_RE.test(drawer.textContent ?? '') && container.querySelector('select') === null && container.querySelector('input[type="search"]') === null)
      const newBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => (b.textContent ?? '').includes('New Macro'))
      assert.ok(newBtn !== undefined); await actClick(newBtn)
      await actClick(mustButtonByText(container, 'Ctrl+C'))
      await actType(byTestId<HTMLInputElement>(container, 'terminal-kb-label-input'), 'Interrupt Now')
      await actClick(mustQuery<HTMLButtonElement>(container, 'button[role="switch"][aria-label="Pin to mobile keybar"]'))
      await actClick(mustButtonByText(container, 'Save'))
      const saveCalls = harness.inputs('preferences_save')
      assert.equal(saveCalls.length, 1)
      const payload = saveCalls[0]!
      const created = payload.keybindings?.find((item) => item.label === 'Interrupt Now')
      assert.ok(created !== undefined && payload.mobileToolbarIds?.includes(`kb:${created.id}`))
    })
    let closedToolbar = 0
    await mountDrawer({ initialTab: 'keybar', onClose: () => { closedToolbar += 1 } }, harness, async ({ container }) => {
      const tbDrawer = byTestId(container, 'terminal-toolbar-manager-drawer')
      assert.equal(EMOJI_RE.test(tbDrawer.textContent ?? ''), false)
      assert.ok(mustButtonByText(container, 'Save').disabled)
      assert.ok(!mustButtonByText(container, 'Cancel').disabled)
      await actClick(mustButtonByText(tbDrawer, '^L', { selector: 'button.helmx-toggle-chip' }))
      await actClick(mustButtonByText(container, 'Cancel'))
      assert.equal(closedToolbar, 0)
      await actClick(mustButtonByText(mustQuery<HTMLElement>(container, '[role="alertdialog"]'), 'Cancel'))
      await actClick(mustButtonByText(container, 'Save'))
      assert.equal(closedToolbar, 1)
      assert.ok(harness.inputs('preferences_save').at(-1)?.mobileToolbarIds?.includes('ctrl-l'))
    })
  })

  test('external keybar changes preserve local edits and block a stale keyboard submit', async () => {
    const prefs = { ...kb.parsePreferencesDoc(undefined), mobileToolbarIds: ['ctrl-c'] }
    const harness = createHarness({ locale: 'en', docs: { [PREFS_DOC_KEY]: prefs } })
    await mountDrawer({ initialTab: 'keybar' }, harness, async ({ container }) => {
      const key = mustButtonByText(container, '^L', { selector: 'button.helmx-toggle-chip' })
      const save = mustButtonByText(container, 'Save')
      await actClick(key)
      assert.ok(!save.disabled)
      act(() => harness.setDoc(PREFS_DOC_KEY, { ...prefs, mobileToolbarIds: ['ctrl-c', 'alt'] }))
      assert.ok(save.disabled)
      assert.equal(key.getAttribute('aria-pressed'), 'true')
      await actKey(key, 'Enter', { ctrlKey: true })
      assert.equal(harness.inputs('preferences_save').length, 0)
    })
  })

  test('formatKeybindingStepsSummary coalesces adjacent text, detects redundant summaries, and all shortcut surfaces avoid horizontal overflow', async () => {
    for (const [steps, exp] of [
      [[{ kind: 'text', value: '/' }, { kind: 'text', value: 'm' }, { kind: 'text', value: 'o' }, { kind: 'text', value: 'd' }, { kind: 'text', value: 'e' }, { kind: 'text', value: 'l' }, { kind: 'key', value: 'Enter' }], '/model → ↵'],
      [[{ kind: 'text', value: '/model' }, { kind: 'text', value: ' ' }, { kind: 'text', value: 'c' }, { kind: 'key', value: 'Down' }, { kind: 'key', value: 'Enter' }, { kind: 'text', value: '你来review上面的方案' }, { kind: 'key', value: 'Enter' }], '/model c → ↓ → ↵ → 你来review上面的方案 → ↵'],
      [[{ kind: 'text', value: ' ' }], 'Space'], [[], ''],
    ] as const) assert.equal(kb.formatKeybindingStepsSummary([...steps]), exp)
    for (const [l, s, exp] of [['/RESUME', '/resume', true], ['/new', '/new', true], ['Any', '   ', true], ['RE', '/model c → ↓ → ↵', false]] as const) assert.equal(kb.isShortcutSummaryRedundant(l, s), exp)
    for (const [steps, s, exp] of [
      [[{ kind: 'key' as const, value: 'C-l' }], 'Ctrl+L', true], [[{ kind: 'key' as const, value: 'Enter' }], '↵', true],
      [[{ kind: 'text' as const, value: 'yes' }], 'yes', true], [[{ kind: 'text' as const, value: '/compact' }], '/compact', false],
      [[{ kind: 'text' as const, value: 'y' }, { kind: 'key' as const, value: 'Enter' }], 'y → ↵', false],
    ] as const) assert.equal(kb.isCompactShortcutKbd([...steps], s), exp)

    const longSummary = '/model c → ↓ → ↵ → 你来review上面的方案并给出详细修改建议 → ↵'
    const longMacro = makeKeybindingItem({
      id: 'kb-long-review', label: 'RE', icon: 'sparkles',
      steps: [{ kind: 'text', value: '/model' }, { kind: 'text', value: ' ' }, { kind: 'text', value: 'c' }, { kind: 'key', value: 'Down' }, { kind: 'key', value: 'Enter' }, { kind: 'text', value: '你来review上面的方案并给出详细修改建议' }, { kind: 'key', value: 'Enter' }],
    })
    const customPrefs: TerminalPreferencesDoc = {
      keybindings: [longMacro, makeKeybindingItem({ id: 'kb-resume', label: '/RESUME', icon: 'play', steps: [{ kind: 'text', value: '/resume' }] }), makeKeybindingItem({ id: 'kb-ctrl-l', label: 'CTRL + L', icon: 'zap', steps: [{ kind: 'key', value: 'C-l' }] })],
      mobileToolbarIds: ['kb:kb-long-review', 'kb:kb-resume', 'kb:kb-ctrl-l'], updatedAt: 1,
    }
    const harness = createHarness({ locale: 'zh-CN', docs: { [PREFS_DOC_KEY]: customPrefs } })

    await withMountedTerminal(React.createElement(MobileShortcutDeck, { keybindings: customPrefs.keybindings, runningId: 'kb-ctrl-l', onRunKeybinding: () => {}, onClose: () => {} }), harness, ({ container }) => {
      assertCompactChip(byTestId(container, 'terminal-shortcut-deck-item-kb-long-review'), 'RE', `RE — ${longSummary}`)
      assertCompactChip(byTestId(container, 'terminal-shortcut-deck-item-kb-resume'), '/RESUME', '/RESUME')
      assertCompactChip(byTestId(container, 'terminal-shortcut-deck-item-kb-ctrl-l'), 'CTRL + L', 'CTRL + L — Ctrl+L', true)
    })
    await withMountedTerminal(React.createElement(DesktopShortcutPopover, { open: true, onSendSequence: () => {}, preferencesOverride: customPrefs }), harness, () => {
      const items = [...byTestId(document.body, 'terminal-desktop-shortcut-popover').querySelectorAll('.term-shortcut-popover-grid button.term-shortcut-popover-chip')]
      assert.equal(items.length, 3)
      assertCompactChip(items[0]!, 'RE', `RE — ${longSummary}`); assertCompactChip(items[1]!, '/RESUME', '/RESUME'); assertCompactChip(items[2]!, 'CTRL + L', 'CTRL + L — Ctrl+L')
    })
    await mountDrawer({ initialTab: 'macros', preferencesOverride: customPrefs }, harness, async ({ container }) => {
      const drawer = byTestId(container, 'terminal-keybinding-manager-drawer')
      const rows = [...drawer.querySelectorAll('.helmx-list-row')]
      assert.ok(rows.length === 3 && rows[0]!.querySelector('kbd') === null && mustQuery(rows[0]!, '.term-kb-summary').textContent === longSummary && rows[1]!.querySelector('kbd') === null && rows[1]!.querySelector('.term-kb-summary') === null && mustQuery(rows[2]!, 'kbd').textContent === 'Ctrl+L')
      await actClick(mustQuery<HTMLButtonElement>(rows[0]!, 'button.helmx-list-row-trigger'))
      const chips = [...byTestId(drawer, 'terminal-kb-timeline').querySelectorAll<HTMLButtonElement>('button.term-kb-step-chip')]
      assert.ok(chips.length === longMacro.steps.length && chips[5]!.getAttribute('title') === '你来review上面的方案并给出详细修改建议')
      mustQuery(chips[5]!, '.term-kb-step-chip-label'); await actClick(chips[5]!)
      const barLabel = mustQuery(drawer, '.term-kb-step-bar .term-kb-step-bar-label')
      assert.ok((barLabel.textContent ?? '').startsWith('#6 · ') && barLabel.getAttribute('title') === '#6 · 你来review上面的方案并给出详细修改建议')
      assert.equal(mustQuery<HTMLInputElement>(drawer, 'input[aria-label="修改步骤内容"]').value, '你来review上面的方案并给出详细修改建议')
    })
    await mountDrawer({ initialTab: 'keybar', preferencesOverride: customPrefs }, harness, async ({ container }) => {
      const tbDrawer = byTestId(container, 'terminal-toolbar-manager-drawer')
      const previewCaps = [...tbDrawer.querySelectorAll<HTMLButtonElement>('[data-testid^="terminal-keybar-preview-item-"]')]
      assert.deepEqual(previewCaps.map((c) => c.getAttribute('title')), ['RE', '/RESUME', 'CTRL + L'])
      await actClick(previewCaps[1]!)
      assert.ok((byTestId(tbDrawer, 'terminal-keybar-selected-bar').textContent ?? '').includes('/RESUME') && !(tbDrawer.textContent ?? '').includes('arrow-up') && !(tbDrawer.textContent ?? '').includes('sendbox'))
      assert.ok([...tbDrawer.querySelectorAll('button.helmx-toggle-chip')].some((b) => b.getAttribute('title') === '/RESUME'))
    })
  })

  test('MobileShortcutDeck auto-closes by default, keeps multi-step macros running, and respects persisted Pin toggle', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    const sent: string[] = []
    const prefs = { ...kb.parsePreferencesDoc(undefined), mobileToolbarIds: ['shortcuts', 'kb:kb-shift-tab', 'ctrl-c'] }
    const advance = startTerminalClock()

    await mountMobile({ terminalId: 'term-pin-test', onSendSequence: (s) => sent.push(s), preferences: prefs }, harness, async ({ container, root }) => {
      const shortcutsToggle = byTestId<HTMLButtonElement>(root, 'terminal-keybar-shortcuts-toggle')
      await actClick(shortcutsToggle); assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')
      const pinBtn = byTestId<HTMLButtonElement>(root, 'terminal-shortcut-deck-pin')
      assert.ok(pinBtn.getAttribute('aria-pressed') === 'false' && !EMOJI_RE.test(pinBtn.getAttribute('aria-label') ?? ''))

      await clickTestId(root, 'terminal-shortcut-deck-item-kb-yes-enter')
      assertPanelState(root, container, 'sendbox', { absent: ['terminal-mobile-shortcut-deck'] })
      assert.equal(shortcutsToggle.getAttribute('data-running'), 'true')
      assert.deepEqual(sent, ['y'])
      await advance(40)
      assert.ok(!shortcutsToggle.hasAttribute('data-running'))
      assert.deepEqual(sent.splice(0), ['y', '\r'])
      // 由宏触发的收起不自动聚焦输入框（避免唤起软键盘）
      assert.ok(document.activeElement !== container.querySelector('[data-testid="terminal-sendbox-input"]'))

      await actClick(shortcutsToggle)
      const pinBtn2 = byTestId<HTMLButtonElement>(root, 'terminal-shortcut-deck-pin')
      await actClick(pinBtn2); assert.equal(pinBtn2.getAttribute('aria-pressed'), 'true')
      await clickTestId(root, 'terminal-shortcut-deck-item-kb-shift-tab'); await clickTestId(root, 'terminal-shortcut-deck-item-kb-esc')
      assert.deepEqual(sent.splice(0), ['\x1b[Z', '\x1b']); assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')

      await actClick(pinBtn2); assert.equal(pinBtn2.getAttribute('aria-pressed'), 'false')
      await clickTestId(root, 'terminal-keybar-kb-kb-shift-tab')
      assert.deepEqual(sent.splice(0), ['\x1b[Z']); assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')
      await actClick(pinBtn2); assert.equal(pinBtn2.getAttribute('aria-pressed'), 'true')
    })

    await mountMobile({ terminalId: 'term-pin-test', onSendSequence: (s) => sent.push(s), preferences: prefs }, harness, async ({ root }) => {
      assert.equal(root.getAttribute('data-active-panel'), 'sendbox')
      await clickTestId(root, 'terminal-keybar-shortcuts-toggle')
      assert.equal(byTestId(root, 'terminal-shortcut-deck-pin').getAttribute('aria-pressed'), 'true')
      await clickTestId(root, 'terminal-shortcut-deck-item-kb-shift-tab')
      assert.deepEqual(sent, ['\x1b[Z']); assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')
    })
  })

  test('Intent-first macro helpers pass backend validation, MobileControls auto-collapses on OS keyboard, and TerminalShortcutsDialog supports lossless mode promotion & back navigation', async () => {
    const cmdExec = kb.buildMacroStepsFromCommand({ text: '/review', dispatch: 'execute' })
    assert.ok(cmdExec.target === 'terminal' && cmdExec.steps.length === 3 && cmdExec.steps[0]?.kind === 'text' && cmdExec.steps[2]?.value === 'Enter')
    assert.deepEqual(kb.buildMacroStepsFromCommand({ text: 'explain ', dispatch: 'sendbox' }), { target: 'sendbox', steps: [{ kind: 'text', value: 'explain ' }] })
    assert.deepEqual(kb.buildMacroStepsFromChord({ ctrl: false, alt: false, shift: true, key: 'Tab' }), [{ kind: 'key', value: 'BTab' }])
    const chordCtrlB = kb.buildMacroStepsFromChord({ ctrl: true, alt: false, shift: false, key: 'b' })
    assert.deepEqual(chordCtrlB, [{ kind: 'key', value: 'C-b' }])
    const chordCtrlAltA = kb.buildMacroStepsFromChord({ ctrl: true, alt: true, shift: false, key: 'a' })
    const chordShiftEnter = kb.buildMacroStepsFromChord({ ctrl: false, alt: false, shift: true, key: 'Enter' })
    assert.ok(chordCtrlAltA[0]?.kind === 'raw' && chordShiftEnter[0]?.kind === 'raw')
    assert.equal(validateKeybindingsList([{ id: 'kb-test-1', label: 'Review', steps: cmdExec.steps }, { id: 'kb-test-2', label: 'Ctrl+Alt+A', steps: chordCtrlAltA }, { id: 'kb-test-3', label: 'Shift+Enter', steps: chordShiftEnter }]).length, 3)

    const inferredCmd = kb.inferMacroEditorDraft({ steps: cmdExec.steps, target: 'terminal' })
    assert.deepEqual({ mode: inferredCmd.mode, text: inferredCmd.command.text, dispatch: inferredCmd.command.dispatch }, { mode: 'command', text: '/review', dispatch: 'execute' })
    const inferredChord = kb.inferMacroEditorDraft({ steps: chordCtrlB })
    assert.deepEqual([inferredChord.mode, inferredChord.chord], ['chord', { ctrl: true, alt: false, shift: false, key: 'b' }])
    assert.equal(kb.suggestMacroLabel('command', { text: '/review\nline2', dispatch: 'execute' }, { ctrl: false, alt: false, shift: false, key: '' }, []), '/review')

    await mountMobile({ terminalId: 'term-oskb', osKeyboardOpen: true, onSendSequence: () => {} }, undefined, ({ root }) => {
      assert.ok(root.getAttribute('data-expanded') === 'true' && byTestId(root, 'terminal-mobile-keybar-keys').classList.contains('term-mobile-keybar-keys--grid'))
      for (const id of ['terminal-keybar-collapse-toggle', 'terminal-keybar-alt', 'terminal-keybar-ctrl']) byTestId(root, id)
    })

    let drawerClosed = 0
    await mountDrawer({ initialTab: 'macros', onClose: () => { drawerClosed += 1 } }, undefined, async ({ container }) => {
      await clickTestId(container, 'terminal-kb-new-btn')
      await actType(byTestId<HTMLTextAreaElement>(container, 'terminal-kb-command-input'), '/review')
      assert.equal(byTestId<HTMLInputElement>(container, 'terminal-kb-label-input').value, '/review')
      await actClick(mustButtonByText(container, '多步序列'))
      assert.equal(byTestId(container, 'terminal-kb-timeline').querySelectorAll('button.term-kb-step-chip').length, 3)
      await clickTestId(container, 'terminal-kb-back-btn')
      await actClick(mustButtonByText(container, '放弃修改'))
      assert.equal(drawerClosed, 0); byTestId(container, 'terminal-kb-new-btn')

      await clickTestId(container, 'terminal-shortcuts-tab-keybar')
      const activeChips = container.querySelectorAll('button.helmx-toggle-chip--selected')
      assert.ok(activeChips.length > 0 && [...activeChips].every((c) => c.querySelector('svg.lucide-check') === null && c.querySelector('svg.lucide-plus') === null))
      const quickInput = mustButtonByText(container, '快捷输入', { selector: 'button.helmx-toggle-chip' })
      assert.ok(quickInput.classList.contains('helmx-toggle-chip--selected') && quickInput.querySelector('svg.lucide-message-square') !== null)
      const altChip = mustButtonByText(container, 'Alt', { selector: 'button.helmx-toggle-chip' })
      assert.ok(altChip.classList.contains('helmx-toggle-chip--selected') && altChip.querySelector('svg') === null)
    })
  })

  test('SendBox preserves draft per terminal across close/reopen, mode switch, reload flush, and consumes pendingInsert once', async () => {
    for (const [v, exp] of [['hello\nworld', 'hello\nworld'], ['', ''], [null, undefined], [42, undefined], [['a'], undefined]] as const) assert.equal(kb.parsePersistedSendBoxDraft(v), exp)
    const rawStorage = new Map<string, string>()
    const mockLocalStorage: UiStateStorageLike = { get length() { return rawStorage.size }, key: (i) => [...rawStorage.keys()][i] ?? null, getItem: (k) => rawStorage.get(k) ?? null, setItem: (k, v) => { rawStorage.set(k, v) }, removeItem: (k) => { rawStorage.delete(k) } }
    const makeDraftHarness = () => {
      const h = createHarness({ locale: 'zh-CN', docs: { [PREFS_DOC_KEY]: kb.parsePreferencesDoc({ keybindings: [{ id: 'kb-fill-draft', label: 'Fill Draft', target: 'sendbox', steps: [{ kind: 'text', value: ' --watch' }] }], mobileToolbarIds: ['sendbox', 'kb:kb-fill-draft'] }) } })
      h.uiStore = new UiStateStore({ localStorage: mockLocalStorage, sessionStorage: null, autoBindUnload: false })
      return h
    }

    const harness = makeDraftHarness(), sent: string[] = []
    try {
      await mountSendBox({ terminalId: 'term-draft-a', mode: 'desktop', autoFocus: true, onSendSequence: (s) => sent.push(s) }, harness, async ({ textarea: ta }) => {
        await actType(ta, 'pnpm test:unit\n# line 2'); assert.equal(ta.value, 'pnpm test:unit\n# line 2')
      })
      await mountSendBox({ terminalId: 'term-draft-a', mode: 'desktop', autoFocus: true, onSendSequence: (s) => sent.push(s) }, harness, ({ textarea: ta }) => {
        assert.deepEqual([ta.value, ta.selectionStart, ta.selectionEnd], ['pnpm test:unit\n# line 2', 23, 23])
      })
      await mountSendBox({ terminalId: 'term-draft-b', mode: 'desktop', onSendSequence: (s) => sent.push(s) }, harness, ({ textarea: ta }) => { assert.equal(ta.value, '') })

      harness.uiStore.flushAll(); assert.ok(rawStorage.size > 0)
      const reloaded = makeDraftHarness()
      try {
        await mountMobile({ terminalId: 'term-draft-a', visibility: 'show', onSendSequence: (s) => sent.push(s) }, reloaded, async ({ container }) => {
          const toggleBtn = mustQuery<HTMLButtonElement>(container, 'button[aria-label="快捷输入"]')
          const ta1 = byTestId<HTMLTextAreaElement>(container, 'terminal-sendbox-input')
          assert.ok(ta1.value === 'pnpm test:unit\n# line 2' && document.activeElement !== ta1)
          await actType(ta1, 'pnpm vitest')
          await actClick(toggleBtn); assert.equal(hasTestId(container, 'terminal-sendbox-input'), false)
          await actClick(toggleBtn); const ta2 = byTestId<HTMLTextAreaElement>(container, 'terminal-sendbox-input'); assert.equal(ta2.value, 'pnpm vitest')
          await actClick(mustButtonByText(container, 'Fill Draft')); assert.equal(ta2.value, 'pnpm vitest --watch')
          await actClick(toggleBtn); assert.equal(hasTestId(container, 'terminal-sendbox-input'), false)
          await actClick(toggleBtn); const ta3 = byTestId<HTMLTextAreaElement>(container, 'terminal-sendbox-input'); assert.equal(ta3.value, 'pnpm vitest --watch')
          await actKey(ta3, 'Enter'); await actFlush(60)
          assert.equal(ta3.value, '')
          assert.ok(![...rawStorage.keys()].some((k) => k.includes('sendbox-draft')))
        })
      } finally { reloaded.uiStore.dispose() }
    } finally { harness.uiStore.dispose() }
  })

  test('extractSlashShortcutContext and filterSlashKeybindings enforce leading-only trigger, label-only ranking, preset grouping, and mode visibility', () => {
    for (const [inp, exp] of [
      ['/', { query: '' }], ['/com', { query: 'com' }], ['/compact', { query: 'compact' }], ['/代码审查', { query: '代码审查' }],
      ['', null], ['/usr/local', null], ['/compact focus', null], ['cd /tmp', null], [' /', null], ['/a\nb', null], ['@src/index.ts', null],
    ] as const) assert.deepEqual(kb.extractSlashShortcutContext(inp), exp)

    const sampleBindings = [
      makeKeybindingItem({ id: 'custom-1733812345', label: '代码审查', icon: 'sparkles', target: 'sendbox', steps: [{ kind: 'text', value: '请检查 model 层和 status 状态机与 git diff' }] }),
      makeKeybindingItem({ id: 'kb-shift-tab', label: 'Shift+Tab', icon: 'zap', steps: [{ kind: 'key', value: 'BTab' }] }),
      makeKeybindingItem({ id: 'kb-compact', label: '/compact', icon: 'sparkles', processes: ['claude'], steps: [{ kind: 'text', value: '/compact' }, { kind: 'delay', value: '40', delayMs: 40 }, { kind: 'key', value: 'Enter' }] }),
      makeKeybindingItem({ id: 'kb-codex-check', label: 'check-comp', icon: 'code', processes: ['codex'], steps: [{ kind: 'text', value: 'check' }] }),
      makeKeybindingItem({ id: 'kb-comp-exact', label: 'comp', icon: 'check', steps: [{ kind: 'text', value: 'comp' }] }),
      makeKeybindingItem({ id: 'kb-enter', label: 'Enter', icon: 'corner-down-left', showInDesktop: false, steps: [{ kind: 'key', value: 'Enter' }] }),
    ]
    const dAll = kb.filterSlashKeybindings(sampleBindings, '', { mode: 'desktop', activePresetId: 'claude' })
    assert.ok(!dAll.flat.some((x) => x.id === 'kb-enter') && dAll.hasScoped && !dAll.flat.some((x) => x.id === 'kb-codex-check'))
    assert.deepEqual(dAll.others, [])
    assert.equal(kb.filterSlashKeybindings(sampleBindings, '', { mode: 'mobile', activePresetId: 'claude' }).flat.some((x) => x.id === 'kb-enter'), true)
    for (const q of ['custom', '1733', '40ms', 'model', 'status', 'diff']) assert.equal(kb.filterSlashKeybindings(sampleBindings, q, { mode: 'desktop' }).flat.length, 0)
    const comp = kb.filterSlashKeybindings(sampleBindings, 'comp', { mode: 'desktop', activePresetId: 'claude' })
    assert.deepEqual([comp.recommended.map((x) => x.id), comp.others.map((x) => x.id)], [['kb-comp-exact', 'kb-compact'], ['kb-codex-check']])
  })

  test('SendBox expands slotted sendbox snippets into shared TemplateSlotComposer via + menu and / completion, validates, dispatches, and supports edit-as-text', async () => {
    const advance = startTerminalClock()
    const sent: string[] = []
    let savedDraftText: string | null = null, openedManagerCount = 0
    const prefs: TerminalPreferencesDoc = {
      keybindings: [
        ...kb.DEFAULT_TERMINAL_KEYBINDINGS,
        makeKeybindingItem({ id: 'kb-slot-diff', label: 'Diff Review', icon: 'sparkles', target: 'sendbox', processes: ['claude'], steps: [{ kind: 'text', value: 'Review {{branch:main|dev}} file {{target@file}} focus {{topic}}' }] }),
        makeKeybindingItem({ id: 'kb-plain-snippet', label: 'Git Status', target: 'sendbox', steps: [{ kind: 'text', value: 'git status -sb' }] }),
      ],
      mobileToolbarIds: [...kb.DEFAULT_MOBILE_TOOLBAR_IDS], updatedAt: 1,
    }
    const harness = createHarness({ locale: 'zh-CN', docs: { [PREFS_DOC_KEY]: prefs } })
    try {
      await mountSendBox(
        {
          mode: 'desktop', terminalId: 'term-slot-1', nodeId: 'local', activePresetId: 'claude', preferencesOverride: prefs,
          onSendSequence: (s) => sent.push(s), onOpenShortcutsManager: () => { openedManagerCount += 1 }, onSaveDraftAsMacro: (d) => { savedDraftText = d },
        },
        harness,
        async ({ container, textarea }) => {
          await actType(textarea, '/Diff')
          await actClick(mustQuery<HTMLButtonElement>(document.body, '[data-testid="terminal-sendbox-slash"] [role="option"]'))
          const slotComposer = mustQuery(container, '[data-testid="terminal-sendbox-template-slots"] [data-template-slot-composer="true"]')
          assert.ok(slotComposer.getAttribute('data-compact') === 'true' && container.querySelectorAll('select').length === 0)
          mustQuery(slotComposer, '[data-slot-name="branch"][data-slot-kind="enum"]'); mustQuery(slotComposer, '[data-slot-name="target"][data-slot-format="file"]')

          const sendBtn = byTestId<HTMLButtonElement>(container, 'terminal-sendbox-send')
          assert.equal(sendBtn.disabled, false); await actClick(sendBtn); await advance(50)
          assert.ok(sent.length === 0 && (slotComposer.querySelector('.template-slot-error')?.textContent ?? '').includes('target'))

          await actType(mustQuery<HTMLInputElement>(slotComposer, '[data-slot-name="target"] input'), 'src/index.ts')
          await actType(mustQuery<HTMLInputElement>(slotComposer, 'input[data-slot-name="topic"]'), 'error handling')
          await actClick(sendBtn); await advance(60)
          assert.ok(sent.some((c) => c.includes('Review main file src/index.ts focus error handling')) && sent.includes('\r') && !hasTestId(container, 'terminal-sendbox-template-slots'))

          const addBtn = byTestId<HTMLButtonElement>(container, 'terminal-sendbox-add-menu')
          await openPointerTrigger(addBtn, true); await clickTestId(document.body, 'terminal-sendbox-snippet-kb-slot-diff')
          byTestId(container, 'terminal-sendbox-template-slots')
          await actClick(mustQuery<HTMLButtonElement>(container, '.template-slot-edit-btn')); await advance(15)
          assert.equal(byTestId<HTMLTextAreaElement>(container, 'terminal-sendbox-input').value, 'Review main file  focus ')

          await openPointerTrigger(addBtn); await clickTestId(document.body, 'terminal-sendbox-save-snippet')
          assert.ok(savedDraftText === 'Review main file  focus ' && addBtn.getAttribute('data-state') === 'closed')
          await openPointerTrigger(addBtn); await clickTestId(document.body, 'terminal-sendbox-manage-snippets'); assert.equal(openedManagerCount, 1)
        },
      )
    } finally { harness.uiStore.dispose() }
  })

  test('TerminalShortcutsDialog seeds sendbox macro creation from SendBox draft and exposes filtered TemplateSlotBuilderPopover', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    try {
      await mountDrawer({ initialTab: 'macros', initialCreateSeed: { text: 'git diff {{base:main|dev}}', process: 'claude' } }, harness, ({ container }) => {
        assert.equal(byTestId<HTMLTextAreaElement>(container, 'terminal-kb-command-input').value, 'git diff {{base:main|dev}}')
        mustQuery<HTMLButtonElement>(container, '.helmx-md-slot-trigger')
      })
    } finally { harness.uiStore.dispose() }
  })

  test('xonsh foreground recommends Shell macros and accepts its explicit process scope', () => {
    const bindings = [
      makeKeybindingItem({ id: 'shell-macro', processes: ['shell'] }),
      makeKeybindingItem({ id: 'xonsh-macro', processes: ['xonsh'] }),
      makeKeybindingItem({ id: 'common-macro' }),
    ]
    const foregroundCommand = '/usr/bin/xonsh'
    for (const [processOverride, expectedScope, mode] of [[undefined, 'shell', 'auto'], ['xonsh', 'xonsh', 'manual']] as const) {
      const { context, recommended } = kb.partitionKeybindingsByProcess(bindings, { foregroundCommand, processOverride })
      assert.deepEqual(context, { mode, detectedProcess: 'shell', effectiveProcess: expectedScope, activeScopes: [expectedScope] })
      assert.deepEqual(recommended.map((binding) => binding.id), [`${expectedScope}-macro`, 'common-macro'])
    }
  })

  test('Process-scoped shortcuts auto-follow activeProcess, support manual process override in DesktopShortcutPopover, and allow custom process names in TerminalShortcutsDialog', async () => {
    const prefs: TerminalPreferencesDoc = {
      keybindings: [
        makeKeybindingItem({ id: 'kb-common-esc', label: 'Esc', icon: 'shield', steps: [{ kind: 'key', value: 'Escape' }] }),
        makeKeybindingItem({ id: 'kb-pi-tree', label: '/tree', icon: 'sparkles', processes: ['pi'], steps: [{ kind: 'text', value: '/tree' }, { kind: 'key', value: 'Enter' }] }),
        makeKeybindingItem({ id: 'kb-agy-plan', label: '/plan', icon: 'code', processes: ['agy'], steps: [{ kind: 'text', value: '/plan' }, { kind: 'key', value: 'Enter' }] }),
      ],
      mobileToolbarIds: [...kb.DEFAULT_MOBILE_TOOLBAR_IDS], updatedAt: 1,
    }
    const harness = createHarness({ locale: 'zh-CN', docs: { [PREFS_DOC_KEY]: prefs }, defaultActionMocks: false })
    function PopoverHarness(): React.JSX.Element {
      const [override, setOverride] = React.useState<string | null>(null)
      return React.createElement(DesktopShortcutPopover, { open: true, activePresetId: 'shell', activeProcess: 'pi', processOverride: override, onProcessOverrideChange: setOverride, preferencesOverride: prefs, onSendSequence: () => {} })
    }
    const checkTexts = (present: string[], absent: string[]) => {
      const texts = [...document.body.querySelectorAll('.term-shortcut-popover-list button')].map((b) => b.textContent ?? '')
      for (const p of present) assert.ok(texts.some((t) => t.includes(p)))
      for (const a of absent) assert.equal(texts.some((t) => t.includes(a)), false)
    }

    try {
      await withMountedTerminal(React.createElement(PopoverHarness), harness, async () => {
        byTestId(document.body, 'terminal-desktop-process-switcher')
        checkTexts(['/tree', 'Esc'], ['/plan'])
        await clickTestId(document.body, 'terminal-process-chip-agy'); checkTexts(['/plan', 'Esc'], ['/tree'])
        await clickTestId(document.body, 'terminal-process-chip-all'); checkTexts(['/tree', '/plan'], [])
      })
      await mountDrawer({ initialTab: 'macros', preferencesOverride: prefs }, harness, async ({ container }) => {
        await clickTestId(container, 'terminal-kb-filter-pi'); await clickTestId(container, 'terminal-kb-new-btn')
        assert.equal(byTestId(container, 'terminal-kb-process-chip-pi').getAttribute('aria-pressed'), 'true')
        await actType(byTestId<HTMLTextAreaElement>(container, 'terminal-kb-command-input'), '/model')
        await actType(byTestId<HTMLInputElement>(container, 'terminal-kb-process-custom-input'), '/usr/bin/VIM')
        await clickTestId(container, 'terminal-kb-process-custom-add')
        await actClick(mustButtonByText(container, '保存'))
        const savedPayloads = harness.inputs('preferences_save')
        assert.equal(savedPayloads.length, 1)
        assert.deepEqual(savedPayloads[0]?.keybindings?.at(-1)?.processes, ['pi', 'vim'])
      })
    } finally { harness.uiStore.dispose() }
  })

  test('real @xterm/xterm on touch devices leaves touchstart/touchmove/touchend un-prevented so closing SendBox restores tap-to-focus keyboard and avoids phantom arrow keys', async () => {
    ensureHappyDom()
    const canvasProto = HTMLCanvasElement.prototype as unknown as Record<string, unknown>
    const offscreenProto = ((globalThis as Record<string, unknown>)['OffscreenCanvas'] as { prototype?: Record<string, unknown> } | undefined)?.prototype
    const fakeCanvasCtx = () => ({ font: '', measureText: (t: string) => ({ width: t.length * 8 }), clearRect: () => {}, fillRect: () => {}, fillText: () => {}, save: () => {}, restore: () => {}, scale: () => {} })
    const restore = patchDescriptors([
      [window, 'ontouchstart', { value: null, configurable: true, writable: true }],
      [navigator, 'maxTouchPoints', { value: 5, configurable: true }],
      [canvasProto, 'getContext', { configurable: true, writable: true, value: fakeCanvasCtx }],
      ...(offscreenProto ? [[offscreenProto, 'getContext', { configurable: true, writable: true, value: fakeCanvasCtx }] as [object, string, PropertyDescriptor]] : []),
    ])
    const makeTouchList = (items: ReadonlyArray<Record<string, unknown>>) => Object.assign([...items], { item: (i: number) => (items[i] as unknown as Touch | undefined) ?? null }) as unknown as TouchList
    const makeDocTouch = (type: 'touchstart' | 'touchmove' | 'touchend', target: EventTarget, x: number, y: number): Event => {
      const ev = new Event(type, { bubbles: true, cancelable: true })
      const touch = { identifier: 1, target, clientX: x, clientY: y, pageX: x, pageY: y, screenX: x, screenY: y, radiusX: 1, radiusY: 1, rotationAngle: 0, force: 1 }
      const active = type === 'touchend' ? makeTouchList([]) : makeTouchList([touch]), changed = makeTouchList([touch])
      Object.defineProperty(ev, 'touches', { value: active, configurable: true })
      Object.defineProperty(ev, 'targetTouches', { value: active, configurable: true })
      Object.defineProperty(ev, 'changedTouches', { value: changed, configurable: true })
      return ev
    }

    const req = createRequire(import.meta.url)
    const xtermPkgDir = path.dirname(req.resolve('@xterm/xterm/package.json'))
    const xtermJsPath = path.join(xtermPkgDir, 'lib/xterm.js')
    const xtermMjsMod = (await import(`${pathToFileURL(path.join(xtermPkgDir, 'lib/xterm.mjs')).href}?touch-guard=${Date.now()}`)) as { Terminal: typeof import('@xterm/xterm').Terminal }
    delete req.cache[xtermJsPath]
    const xtermCjsMod = req(xtermJsPath) as { Terminal: typeof import('@xterm/xterm').Terminal }

    const verifyEntry = async (TerminalCtor: typeof import('@xterm/xterm').Terminal, label: string) => {
      const host = document.createElement('div'); document.body.appendChild(host)
      const term = new TerminalCtor({ cols: 80, rows: 24, scrollback: 0 })
      const emitted: string[] = [], dataSub = term.onData((d) => emitted.push(d))
      const harness = createHarness({ locale: 'zh-CN' })
      try {
        term.open(host)
        const screenEl = mustQuery<HTMLElement>(host, '.xterm-screen', `${label}: .xterm-screen exists`)
        const textarea = term.textarea!; assert.ok(textarea !== undefined && textarea !== null)

        const tapStart = makeDocTouch('touchstart', screenEl, 40, 40), tapEnd = makeDocTouch('touchend', screenEl, 40, 40)
        screenEl.dispatchEvent(tapStart); screenEl.dispatchEvent(tapEnd)
        assert.ok(!tapStart.defaultPrevented && !tapEnd.defaultPrevented)

        const swipeMove = makeDocTouch('touchmove', screenEl, 120, 140)
        screenEl.dispatchEvent(makeDocTouch('touchstart', screenEl, 20, 100)); screenEl.dispatchEvent(swipeMove); screenEl.dispatchEvent(makeDocTouch('touchend', screenEl, 120, 140))
        assert.ok(!swipeMove.defaultPrevented); assert.deepEqual(emitted, [])

        await mountMobile({ visibility: 'show', isVisible: true, defaultSendBoxOpen: true, terminalId: `term-touch-${label}`, getXterm: () => term, onSendSequence: () => {} }, harness, async ({ container }) => {
          assertTaLocked(textarea, true)
          await clickTestId(container, 'terminal-keybar-sendbox-toggle')
          assertTaLocked(textarea, false); textarea.blur(); assert.ok(document.activeElement !== textarea)
          const ts = makeDocTouch('touchstart', screenEl, 60, 60), te = makeDocTouch('touchend', screenEl, 60, 60)
          screenEl.dispatchEvent(ts); screenEl.dispatchEvent(te)
          if (!ts.defaultPrevented && !te.defaultPrevented) {
            for (const t of ['mousedown', 'mouseup', 'click'] as const) screenEl.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, button: 0 }))
          }
          assert.ok(document.activeElement === textarea, `${label}: tap focuses xterm textarea`)
        })
      } finally { harness.uiStore.dispose(); dataSub.dispose(); term.dispose(); host.remove() }
    }

    try { await verifyEntry(xtermMjsMod.Terminal, 'xterm.mjs'); await verifyEntry(xtermCjsMod.Terminal, 'xterm.js') }
    finally { delete req.cache[xtermJsPath]; restore() }
  })
})
