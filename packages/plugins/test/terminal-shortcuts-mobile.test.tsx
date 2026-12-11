/**
 * Unit & Happy-DOM tests for `builtin:terminal` Quiet Surface input suite:
 * - Precision 7x2 mobile keybar (`data-expanded="true"`), Ctrl single-tap (`once`) &
 *   double-tap (`locked`), `y+↵` 40ms send, standard `Keyboard` icon, collapse toggle;
 * - Strict 3-level mutual exclusion (`none` / `sendbox` / `virtual-keyboard`) with
 *   `.xterm-helper-textarea` hard lock (`readOnly=true`, `inputMode='none'`, `blur()`);
 * - 3-layout virtual keyboard (`abc` / `123` / `sym` + `fn`), 3-state Shift, Backspace repeat,
 *   slide-off cancel;
 * - Single-row Composer-grade floating desktop & mobile `SendBox` (`@` placeholder + restrained
 *   mentions popover, Composer-style split-send pill with `Send` + `Insert` dropdown, `Escape`
 *   dismissal, bracketed-paste sanitization & 40ms delay).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { UiStateStore, type UiStateStorageLike } from '@helmx/ui'
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import {
  createTerminalHostPort as createHarness,
  mountTerminalTestUi as mountInHost,
  registerTerminalCssStub,
  setNativeControlValue,
} from './helpers/terminal-test-harness.js'

registerTerminalCssStub()

const { TERMINAL_PLUGIN_ID } = await import('../src/terminal/client/types.ts')
const {
  DEFAULT_AGENT_KEYBINDINGS,
  DEFAULT_MOBILE_TOOLBAR_IDS,
  INITIAL_MOBILE_MODIFIERS,
  MAX_SENDBOX_HEIGHT,
  MIN_SENDBOX_HEIGHT,
  TERMINAL_PREFERENCES_DOC,
  advanceMobileModifierMode,
  applyAtMentionSelection,
  applyMobileModifiersToInput,
  buildMacroStepsFromChord,
  buildMacroStepsFromCommand,
  clampSendBoxHeight,
  consumeOneShotModifiers,
  createKeybindingRunner,
  dispatchSendBoxText,
  extractAtMentionContext,
  extractSendBoxModifiedInput,
  extractSlashShortcutContext,
  filterSlashKeybindings,
  formatKeybindingStepsSummary,
  inferMacroEditorDraft,
  isCompactShortcutKbd,
  isShortcutSummaryRedundant,
  parseDesktopShortcutPinned,
  parsePersistedSendBoxDraft,
  parsePreferencesDoc,
  sanitizeBracketedPasteText,
  suggestMacroLabel,
  syncXtermTextareaMobileLock,
} = await import('../src/terminal/client/keybindings.ts')
const { validateKeybindingsList } = await import('../src/terminal/presets.ts')
const {
  MOBILE_HEIGHT_SETTLE_MS,
  applyTouchPanDelta,
  attachMobileViewportPan,
  attachVisualViewportSync,
  computeCursorPanOffset,
  createMobileStagePanBus,
  findAttachedContentBottomRow,
  isNonKeyboardTerminalData,
  isOsKeyboardVisible,
  resolveNextLockedStageSize,
  resolvePanResetModeForInput,
} = await import('../src/terminal/client/mobile-helpers.ts')
const { MobileVirtualKeyboard } = await import('../src/terminal/client/MobileVirtualKeyboard.tsx')
const { MobileControls, MobileShortcutDeck } = await import(
  '../src/terminal/client/MobileControls.tsx'
)
const { SendBox } = await import('../src/terminal/client/SendBox.tsx')
const {
  DesktopShortcutPopover,
  TerminalShortcutsDrawer,
} = await import('../src/terminal/client/ShortcutDrawers.tsx')

const EMOJI_RE =
  /(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3|[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{2764}])/u

describe('builtin:terminal tern-style flow mobile keybar, 3-modifier engine, ShortcutDrawers, virtual keyboard & Composer SendBox', () => {
  afterEach(() => {
    resetHappyDom()
  })

  test('syncXtermTextareaMobileLock hard-locks and unlocks xterm helper textarea cleanly', () => {
    ensureHappyDom({ react: React })
    const ta = document.createElement('textarea')
    ta.className = 'xterm-helper-textarea'
    document.body.appendChild(ta)
    ta.focus()

    let termBlurCalls = 0
    let taBlurCalls = 0
    const origBlur = ta.blur.bind(ta)
    ta.blur = () => {
      taBlurCalls += 1
      origBlur()
    }

    const fakeTerm = {
      textarea: ta,
      blur: () => {
        termBlurCalls += 1
      },
    }

    syncXtermTextareaMobileLock(fakeTerm, true)
    assert.equal(ta.readOnly, true)
    assert.equal(ta.getAttribute('inputmode'), 'none')
    assert.equal(ta.inputMode, 'none')
    assert.equal(ta.getAttribute('aria-disabled'), 'true')
    assert.equal(taBlurCalls, 1)
    assert.equal(termBlurCalls, 1)

    syncXtermTextareaMobileLock(fakeTerm, false)
    assert.equal(ta.readOnly, false)
    assert.equal(ta.inputMode, 'text')
    assert.equal(ta.getAttribute('aria-disabled'), null)

    ta.remove()
  })

  test('3-modifier state machine & runTerminalShortcut encode Ctrl/Alt/Shift combinations and abort cleanly', async () => {
    // 3-state transitions: off -> once -> locked (double-tap) / off (single-tap), locked -> off
    assert.equal(advanceMobileModifierMode('off', false), 'once')
    assert.equal(advanceMobileModifierMode('once', true), 'locked')
    assert.equal(advanceMobileModifierMode('once', false), 'off')
    assert.equal(advanceMobileModifierMode('locked', false), 'off')

    // Ctrl+A..Z -> 0x01..0x1a
    assert.equal(
      applyMobileModifiersToInput('a', { ctrl: 'once', alt: 'off', shift: 'off' }),
      '\x01',
    )
    assert.equal(
      applyMobileModifiersToInput('c', { ctrl: 'locked', alt: 'off', shift: 'off' }),
      '\x03',
    )
    assert.equal(
      applyMobileModifiersToInput('z', { ctrl: 'once', alt: 'off', shift: 'off' }),
      '\x1a',
    )

    // Alt+key -> ESC prefix
    assert.equal(
      applyMobileModifiersToInput('x', { ctrl: 'off', alt: 'once', shift: 'off' }),
      '\x1bx',
    )

    // Shift+letter / Shift+Tab / Shift+Arrow
    assert.equal(
      applyMobileModifiersToInput('k', { ctrl: 'off', alt: 'off', shift: 'once' }),
      'K',
    )
    assert.equal(
      applyMobileModifiersToInput('\t', { ctrl: 'off', alt: 'off', shift: 'once' }),
      '\x1b[Z',
    )
    assert.equal(
      applyMobileModifiersToInput('\x1b[A', { ctrl: 'off', alt: 'off', shift: 'once' }),
      '\x1b[1;2A',
    )
    assert.equal(
      applyMobileModifiersToInput('\x1b[C', { ctrl: 'once', alt: 'off', shift: 'off' }),
      '\x1b[1;5C',
    )

    // Backspace & Enter combinations
    assert.equal(
      applyMobileModifiersToInput('\x7f', { ctrl: 'once', alt: 'off', shift: 'off' }),
      '\x08',
    )
    assert.equal(
      applyMobileModifiersToInput('\x7f', { ctrl: 'off', alt: 'once', shift: 'off' }),
      '\x1b\x7f',
    )
    assert.equal(
      applyMobileModifiersToInput('\r', { ctrl: 'off', alt: 'once', shift: 'off' }),
      '\x1b\r',
    )
    assert.equal(
      applyMobileModifiersToInput('\r', { ctrl: 'off', alt: 'off', shift: 'once' }),
      '\x1b[13;2u',
    )
    assert.equal(
      applyMobileModifiersToInput('\r', { ctrl: 'once', alt: 'off', shift: 'off' }),
      '\n',
    )

    // consumeOneShotModifiers clears `once` but preserves `locked`
    const consumed = consumeOneShotModifiers({ ctrl: 'once', alt: 'locked', shift: 'off' })
    assert.deepEqual(consumed, { ctrl: 'off', alt: 'locked', shift: 'off' })
    const unchanged = consumeOneShotModifiers(consumed)
    assert.ok(unchanged === consumed)

    // IME-bypass diff extractor
    assert.equal(extractSendBoxModifiedInput('abc', 'abcd'), 'd')
    assert.equal(extractSendBoxModifiedInput('abc', 'ab'), '\x7f')
    assert.equal(extractSendBoxModifiedInput('abc', 'abc\n'), '\r')
    assert.equal(extractSendBoxModifiedInput('abc', 'abcde'), null)

    // Preferences & pin parsers
    const defaults = parsePreferencesDoc(undefined)
    assert.equal(defaults.keybindings.length, DEFAULT_AGENT_KEYBINDINGS.length)
    assert.deepEqual(DEFAULT_MOBILE_TOOLBAR_IDS, [
      'shortcuts',
      'sendbox',
      'esc',
      'tab',
      'ctrl',
      'alt',
      'shift',
      'arrow-left',
      'arrow-down',
      'arrow-up',
      'arrow-right',
      'enter',
      'shift-tab',
      'ctrl-c',
    ])
    assert.deepEqual(defaults.mobileToolbarIds, [...DEFAULT_MOBILE_TOOLBAR_IDS])
    assert.equal(parseDesktopShortcutPinned(true), true)
    assert.equal(parseDesktopShortcutPinned('invalid'), undefined)
    assert.equal(formatKeybindingStepsSummary(DEFAULT_AGENT_KEYBINDINGS[1]!.steps), 'y → 40ms → ↵')

    // Abortable keybinding runner with 40ms implicit delay
    const sent: string[] = []
    const delays: number[] = []
    const ok = await createKeybindingRunner((seq) => sent.push(seq), {
      sleep: async (ms) => {
        delays.push(ms)
      },
    }).run([
      { kind: 'text', value: 'y' },
      { kind: 'key', value: 'Enter' },
    ])
    assert.equal(ok, true)
    assert.deepEqual(sent, ['y', '\r'])
    assert.deepEqual(delays, [40])

    // Aborted mid-sequence stops before second step
    const ac = new AbortController()
    const abortedSent: string[] = []
    const abortedOk = await createKeybindingRunner((seq) => abortedSent.push(seq), {
      sleep: async () => {
        ac.abort()
      },
    }).run(
      [
        { kind: 'text', value: 'first' },
        { kind: 'key', value: 'Enter' },
      ],
      { signal: ac.signal },
    )
    assert.equal(abortedOk, false)
    assert.deepEqual(abortedSent, ['first'])
  })

  test('MobileControls renders tern flex-wrap rail + [Chevron + Gear], 3-modifier locks, MobileShortcutDeck, and 4-panel mutual exclusion with xterm lock', async () => {
    ensureHappyDom({ react: React })
    const ta = document.createElement('textarea')
    ta.className = 'xterm-helper-textarea'
    document.body.appendChild(ta)

    let termBlurred = 0
    const fakeTerm = {
      textarea: ta,
      blur: () => {
        termBlurred += 1
      },
      modes: { bracketedPasteMode: true },
    }
    const sent: string[] = []
    const lockTransitions: boolean[] = []
    const panelTransitions: string[] = []
    let selectOpened = 0
    let toolbarMgrOpened = 0
    let kbMgrOpened = 0

    const harness = createHarness({ locale: 'zh-CN' })
    const mounted = await mountInHost(
      React.createElement(MobileControls, {
        terminalId: 'term-1',
        onSendSequence: (s) => sent.push(s),
        onOpenSelectMode: () => {
          selectOpened += 1
        },
        onOpenToolbarManager: () => {
          toolbarMgrOpened += 1
        },
        onOpenKeybindingManager: () => {
          kbMgrOpened += 1
        },
        getXterm: () => fakeTerm,
        onPanelOpenChange: (locked) => lockTransitions.push(locked),
        onActivePanelChange: (panel) => panelTransitions.push(panel),
      }),
      harness,
    )

    try {
      const root = mounted.container.querySelector('[data-testid="terminal-mobile-controls"]')
      assert.ok(root !== null)
      assert.equal(EMOJI_RE.test(root.textContent ?? ''), false)
      assert.equal(root.getAttribute('data-active-panel'), 'sendbox')
      assert.equal(root.getAttribute('data-expanded'), 'true')
      assert.equal(ta.readOnly, true)
      assert.equal(ta.inputMode, 'none')
      const initialSendBoxInput = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(initialSendBoxInput !== null)
      assert.ok(
        document.activeElement !== initialSendBoxInput,
        'default SendBox on new terminal must NOT auto-focus (avoids popping soft keyboard)',
      )

      // Balanced 7x2 CSS Grid by default (exact 14-key Quiet Surface order) with zero permanent gear clutter
      const keysWrap = root.querySelector('[data-testid="terminal-mobile-keybar-keys"]')
      assert.ok(keysWrap !== null)
      assert.ok(keysWrap.classList.contains('term-mobile-keybar-keys--grid'))
      const cells = [...keysWrap.querySelectorAll('button.term-keycap')]
      assert.equal(cells.length, DEFAULT_MOBILE_TOOLBAR_IDS.length)
      assert.equal(cells[0]?.getAttribute('data-testid'), 'terminal-keybar-shortcuts-toggle')
      assert.equal(cells[1]?.getAttribute('data-testid'), 'terminal-keybar-sendbox-toggle')
      assert.equal(cells[2]?.textContent, 'Esc')
      assert.equal(cells[3]?.textContent, 'Tab')
      assert.equal(cells[4]?.getAttribute('data-testid'), 'terminal-keybar-ctrl')
      assert.equal(cells[5]?.getAttribute('data-testid'), 'terminal-keybar-alt')
      assert.equal(cells[6]?.getAttribute('data-testid'), 'terminal-keybar-shift')
      const expectedArrows: ReadonlyArray<[number, string, string]> = [
        [7, 'Left', 'lucide-arrow-left'],
        [8, 'Down', 'lucide-arrow-down'],
        [9, 'Up', 'lucide-arrow-up'],
        [10, 'Right', 'lucide-arrow-right'],
        [11, '回车', 'lucide-corner-down-left'],
      ]
      for (const [idx, label, svgClass] of expectedArrows) {
        const arrowBtn = cells[idx]
        assert.ok(arrowBtn !== undefined)
        assert.equal(arrowBtn.getAttribute('aria-label'), label)
        assert.equal(arrowBtn.getAttribute('title'), label)
        assert.ok(arrowBtn.classList.contains('term-keycap--icon'))
        const svg = arrowBtn.querySelector('svg')
        assert.ok(svg !== null, `${label} should render an SVG icon`)
        assert.ok(svg.classList.contains(svgClass), `${label} should render ${svgClass}`)
        assert.equal(svg.getAttribute('width'), '14')
        assert.equal(svg.getAttribute('height'), '14')
      }
      assert.equal(cells[12]?.textContent, 'S-Tab')
      assert.equal(cells[13]?.textContent, '^C')

      // Only a slim Collapse Chevron on the right when idle (no permanent Settings Gear clutter)
      const collapseBtn = root.querySelector(
        '[data-testid="terminal-keybar-collapse-toggle"]',
      ) as HTMLButtonElement | null
      assert.ok(collapseBtn !== null)
      assert.ok(root.querySelector('[data-testid="terminal-keybar-settings-btn"]') === null)
      assert.equal(collapseBtn.getAttribute('aria-expanded'), 'true')

      await act(async () => {
        collapseBtn.click()
      })
      assert.equal(root.getAttribute('data-expanded'), 'false')
      assert.ok(keysWrap.classList.contains('term-mobile-keybar-keys--scroll'))
      await act(async () => {
        collapseBtn.click()
      })
      assert.equal(root.getAttribute('data-expanded'), 'true')

      // Alt + Shift 3-modifier interaction with toolbar keys
      const altBtn = root.querySelector(
        '[data-testid="terminal-keybar-alt"]',
      ) as HTMLButtonElement | null
      const shiftBtn = root.querySelector(
        '[data-testid="terminal-keybar-shift"]',
      ) as HTMLButtonElement | null
      assert.ok(altBtn !== null)
      assert.ok(shiftBtn !== null)
      await act(async () => {
        shiftBtn.click()
      })
      assert.equal(shiftBtn.getAttribute('data-modifier-mode'), 'once')
      const tabBtn = [...keysWrap.querySelectorAll('button.term-keycap')].find(
        (b) => b.textContent === 'Tab',
      ) as HTMLButtonElement | undefined
      assert.ok(tabBtn !== undefined)
      await act(async () => {
        tabBtn.click()
      })
      assert.deepEqual(sent, ['\x1b[Z'])
      assert.equal(shiftBtn.getAttribute('data-modifier-mode'), 'off')
      sent.length = 0

      // 1. Open Unified Bottom Deck -> preserves user's expanded keybar preference & toggle, hard-locks textarea
      const shortcutsToggle = root.querySelector(
        '[data-testid="terminal-keybar-shortcuts-toggle"]',
      ) as HTMLButtonElement | null
      assert.ok(shortcutsToggle !== null)
      await act(async () => {
        shortcutsToggle.click()
      })
      assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')
      assert.equal(root.getAttribute('data-expanded'), 'true')
      assert.ok(keysWrap.classList.contains('term-mobile-keybar-keys--grid'))
      assert.ok(root.querySelector('[data-testid="terminal-keybar-collapse-toggle"]') !== null)
      assert.equal(ta.readOnly, true)
      assert.equal(ta.inputMode, 'none')
      assert.ok(termBlurred >= 1)
      assert.deepEqual(lockTransitions, [true])

      // Switch inside unified deck to `功能键` (Fn & Symbols) tab and verify sticky modifiers + customize keybar + sequences
      const deckEl = mounted.container.querySelector('[data-testid="terminal-mobile-shortcut-deck"]')
      assert.ok(deckEl !== null)
      const fnTabBtn = [...deckEl.querySelectorAll('.term-deck-tabs button')].find(
        (b) => (b.textContent ?? '').trim() === '功能键',
      ) as HTMLButtonElement | undefined
      assert.ok(fnTabBtn !== undefined)
      await act(async () => {
        fnTabBtn.click()
      })
      assert.ok(deckEl.querySelector('[data-testid="terminal-deck-fn-panel"]') !== null)
      const fnModAlt = deckEl.querySelector(
        '[data-testid="terminal-deck-fn-mod-alt"]',
      ) as HTMLButtonElement | null
      const fnModCtrl = deckEl.querySelector(
        '[data-testid="terminal-deck-fn-mod-ctrl"]',
      ) as HTMLButtonElement | null
      assert.ok(fnModAlt !== null && fnModCtrl !== null)
      await act(async () => {
        fnModAlt.click()
      })
      assert.equal(fnModAlt.getAttribute('data-modifier-mode'), 'once')
      assert.equal(altBtn.getAttribute('data-modifier-mode'), 'once')
      // Tapping a non-direct Fn key (e.g. Esc / Tab) with Alt armed sends Alt-modified sequence & consumes once
      const fnTabKey = deckEl.querySelector(
        '[data-testid="terminal-deck-fn-tab"]',
      ) as HTMLButtonElement | null
      assert.ok(fnTabKey !== null)
      await act(async () => {
        fnTabKey.click()
      })
      assert.deepEqual(sent, ['\x1b\t'])
      assert.equal(fnModAlt.getAttribute('data-modifier-mode'), 'off')
      assert.equal(altBtn.getAttribute('data-modifier-mode'), 'off')
      sent.length = 0

      const customizeBtn = deckEl.querySelector(
        '[data-testid="terminal-deck-customize-keybar"]',
      ) as HTMLButtonElement | null
      assert.ok(customizeBtn !== null)
      await act(async () => {
        customizeBtn.click()
      })
      assert.equal(toolbarMgrOpened, 1)

      const fnCtrlZ = deckEl.querySelector(
        '[data-testid="terminal-deck-fn-ctrl-z"]',
      ) as HTMLButtonElement | null
      const fnPipe = deckEl.querySelector(
        '[data-testid="terminal-deck-fn-sym-pipe"]',
      ) as HTMLButtonElement | null
      assert.ok(fnCtrlZ !== null && fnPipe !== null)
      await act(async () => {
        fnCtrlZ.click()
        fnPipe.click()
      })
      assert.deepEqual(sent, ['\x1a', '|'])
      sent.length = 0

      // Switch inside unified deck to `裸键` (Raw ABC) tab -> renders synced MobileVirtualKeyboard with Ctrl/Alt
      const rawTabBtn = [...deckEl.querySelectorAll('.term-deck-tabs button')].find(
        (b) => (b.textContent ?? '').trim() === '裸键',
      ) as HTMLButtonElement | undefined
      assert.ok(rawTabBtn !== undefined)
      await act(async () => {
        rawTabBtn.click()
      })
      assert.equal(root.getAttribute('data-active-panel'), 'virtual-keyboard')
      assert.ok(mounted.container.querySelector('[data-testid="terminal-virtual-keyboard"]') !== null)
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox"]') === null)

      // Embedded virtual keyboard exposes synced Ctrl & Alt for temporary chords (e.g. Alt+m -> \x1bm)
      const vkSynced = mounted.container.querySelector('[data-testid="terminal-virtual-keyboard"]')!
      const vkAltBtn = vkSynced.querySelector('[data-testid="vk-alt-key"]') as HTMLButtonElement | null
      const vkCtrlBtn = vkSynced.querySelector('[data-testid="vk-ctrl-key"]') as HTMLButtonElement | null
      assert.ok(vkAltBtn !== null && vkCtrlBtn !== null)
      await act(async () => {
        vkAltBtn.click()
      })
      assert.equal(vkAltBtn.getAttribute('data-modifier-mode'), 'once')
      assert.equal(altBtn.getAttribute('data-modifier-mode'), 'once')
      const keyM = [...vkSynced.querySelectorAll('button')].find((b) => b.textContent === 'm')
      assert.ok(keyM !== undefined)
      await act(async () => {
        keyM.click()
      })
      assert.deepEqual(sent, ['\x1bm'])
      assert.equal(vkAltBtn.getAttribute('data-modifier-mode'), 'off')
      assert.equal(altBtn.getAttribute('data-modifier-mode'), 'off')
      sent.length = 0

      // Unified Shift sync: tapping keybar Shift immediately turns embedded virtual keyboard uppercase!
      await act(async () => {
        shiftBtn.click()
      })
      const upperA = [...vkSynced.querySelectorAll('button')].find((b) => b.textContent === 'A')
      assert.ok(upperA !== undefined, 'keybar Shift syncs embedded virtual keyboard caps')
      await act(async () => {
        upperA.click()
      })
      assert.deepEqual(sent, ['A'])
      assert.equal(shiftBtn.getAttribute('data-modifier-mode'), 'off')
      sent.length = 0

      // Ctrl single-tap -> 'once'; double-tap within 350ms -> 'locked' with bottom lock bar
      const ctrlBtn = root.querySelector(
        '[data-testid="terminal-keybar-ctrl"]',
      ) as HTMLButtonElement | null
      assert.ok(ctrlBtn !== null)
      assert.equal(ctrlBtn.getAttribute('data-ctrl-mode'), 'off')

      await act(async () => {
        ctrlBtn.click()
      })
      assert.equal(ctrlBtn.getAttribute('data-ctrl-mode'), 'once')
      assert.ok(ctrlBtn.querySelector('.term-keycap-lock-bar') === null)

      await act(async () => {
        ctrlBtn.click()
      })
      assert.equal(ctrlBtn.getAttribute('data-ctrl-mode'), 'locked')
      assert.ok(ctrlBtn.querySelector('.term-keycap-lock-bar') !== null)

      // Locked Ctrl persists across multiple keystrokes in embedded Virtual Keyboard
      const vk = mounted.container.querySelector('[data-testid="terminal-virtual-keyboard"]')!
      const keyA = [...vk.querySelectorAll('button')].find((b) => b.textContent === 'a')!
      const keyC = [...vk.querySelectorAll('button')].find((b) => b.textContent === 'c')!
      await act(async () => {
        keyA.click()
        keyC.click()
      })
      assert.deepEqual(sent, ['\x01', '\x03'])
      assert.equal(ctrlBtn.getAttribute('data-ctrl-mode'), 'locked')
      sent.length = 0

      await act(async () => {
        ctrlBtn.click()
      })
      assert.equal(ctrlBtn.getAttribute('data-ctrl-mode'), 'off')

      // 2. Switch back to `快捷宏` tab inside deck -> keeps xterm hard-locked
      const macrosTabBtn = [...deckEl.querySelectorAll('.term-deck-tabs button')].find(
        (b) => (b.textContent ?? '').trim() === '快捷宏',
      ) as HTMLButtonElement | undefined
      assert.ok(macrosTabBtn !== undefined)
      await act(async () => {
        macrosTabBtn.click()
      })
      assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')
      assert.ok(mounted.container.querySelector('[data-testid="terminal-virtual-keyboard"]') === null)
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox"]') === null)
      const deck = mounted.container.querySelector('[data-testid="terminal-mobile-shortcut-deck"]')
      assert.ok(deck !== null)
      assert.ok(deck.querySelector('[data-testid="terminal-shortcut-deck-grid"]') !== null)
      assert.equal(ta.readOnly, true)
      assert.equal(ta.getAttribute('inputmode'), 'none')
      assert.equal(ta.inputMode, 'none')
      assert.equal(panelTransitions.at(-1), 'shortcuts')

      // Manage opens Unified Manager Drawer; clicking a shortcut dispatches & auto-closes by default
      const manageBtn = deck.querySelector(
        '[data-testid="terminal-shortcut-deck-manage"]',
      ) as HTMLButtonElement | null
      assert.ok(manageBtn !== null)
      await act(async () => {
        manageBtn.click()
      })
      assert.equal(kbMgrOpened, 1)

      const deckShiftTab = deck.querySelector(
        '[data-testid="terminal-shortcut-deck-item-kb-shift-tab"]',
      ) as HTMLButtonElement | null
      assert.ok(deckShiftTab !== null)
      await act(async () => {
        deckShiftTab.click()
      })
      assert.deepEqual(sent, ['\x1b[Z'])
      assert.equal(root.getAttribute('data-active-panel'), 'sendbox')
      // Closing deck restores default SendBox WITHOUT focusing (no soft keyboard pop) & preserves expanded grid!
      assert.equal(root.getAttribute('data-expanded'), 'true')
      assert.ok(mounted.container.querySelector('[data-testid="terminal-mobile-shortcut-deck"]') === null)
      const restoredSendBoxInput = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(restoredSendBoxInput !== null)
      assert.ok(
        document.activeElement !== restoredSendBoxInput,
        'restoring SendBox after deck shortcut must NOT auto-focus textarea',
      )
      assert.equal(ta.readOnly, true)
      assert.equal(ta.inputMode, 'none')
      sent.length = 0

      // Re-open `shortcuts` and switch directly to `sendbox` -> closes deck, focuses SendBox, keeps xterm hard-locked, notifies onPanelOpenChange(false)
      await act(async () => {
        shortcutsToggle.click()
      })
      assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')
      assert.equal(ta.readOnly, true)
      assert.equal(ta.inputMode, 'none')

      // 3. Switch directly from `shortcuts` to `sendbox` -> closes deck, focuses SendBox, keeps xterm hard-locked & preserves expanded keybar
      const sendBoxToggle = root.querySelector(
        '[data-testid="terminal-keybar-sendbox-toggle"]',
      ) as HTMLButtonElement | null
      assert.ok(sendBoxToggle !== null)
      await act(async () => {
        sendBoxToggle.click()
      })
      assert.equal(root.getAttribute('data-active-panel'), 'sendbox')
      assert.equal(root.getAttribute('data-expanded'), 'true')
      assert.ok(mounted.container.querySelector('[data-testid="terminal-mobile-shortcut-deck"]') === null)
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox"]') !== null)
      assert.ok(
        document.activeElement === mounted.container.querySelector('[data-testid="terminal-sendbox-input"]'),
        'explicitly tapping SendBox toggle focuses textarea',
      )
      assert.equal(ta.readOnly, true)
      assert.equal(ta.getAttribute('inputmode'), 'none')
      assert.equal(ta.inputMode, 'none')
      assert.deepEqual(lockTransitions, [true, false, true, false])
      assert.equal(panelTransitions.at(-1), 'sendbox')

      // 4. Close SendBox explicitly -> activePanel returns to 'none' and unlocks xterm textarea
      await act(async () => {
        sendBoxToggle.click()
      })
      assert.equal(root.getAttribute('data-active-panel'), 'none')
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox"]') === null)
      assert.equal(ta.readOnly, false)
      assert.equal(ta.inputMode, 'text')

      // 5. Open `shortcuts` directly from `'none'` -> hard-locks & blurs xterm textarea
      const blurBeforeDeck = termBlurred
      await act(async () => {
        shortcutsToggle.click()
      })
      assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')
      assert.equal(ta.readOnly, true)
      assert.equal(ta.getAttribute('inputmode'), 'none')
      assert.equal(ta.inputMode, 'none')
      assert.ok(termBlurred > blurBeforeDeck)

      // 6. Close `shortcuts` when user explicitly disabled SendBox -> stays in `'none'` and unlocks xterm textarea
      await act(async () => {
        shortcutsToggle.click()
      })
      assert.equal(root.getAttribute('data-active-panel'), 'none')
      assert.equal(ta.readOnly, false)
      assert.equal(ta.inputMode, 'text')
    } finally {
      await mounted.unmount()
      ta.remove()
    }

    // 7. User-configured toolbar items (`kb:kb-yes-enter` macro, `select`, `enter`, `backspace`, and arrows)
    const iconKeyHarness = createHarness({ locale: 'en' })
    const customMounted = await mountInHost(
      React.createElement(MobileControls, {
        terminalId: 'term-1',
        onSendSequence: (s) => sent.push(s),
        onOpenSelectMode: () => {
          selectOpened += 1
        },
        preferences: {
          ...parsePreferencesDoc(undefined),
          mobileToolbarIds: [
            'kb:kb-yes-enter',
            'select',
            'enter',
            'backspace',
            'arrow-up',
            'arrow-down',
            'arrow-left',
            'arrow-right',
          ],
        },
      }),
      iconKeyHarness,
    )
    try {
      const customRoot = customMounted.container.querySelector(
        '[data-testid="terminal-mobile-controls"]',
      )
      assert.ok(customRoot !== null)

      const yesEnterBtn = customRoot.querySelector(
        '[data-testid="terminal-keybar-kb-kb-yes-enter"]',
      ) as HTMLButtonElement | null
      assert.ok(yesEnterBtn !== null)
      await act(async () => {
        yesEnterBtn.click()
      })
      assert.deepEqual(sent, ['y'])
      await act(async () => {
        await new Promise((r) => setTimeout(r, 60))
      })
      assert.deepEqual(sent, ['y', '\r'])
      sent.length = 0

      const selectBtn = customRoot.querySelector(
        '[data-testid="terminal-keybar-select-btn"]',
      ) as HTMLButtonElement | null
      assert.ok(selectBtn !== null)
      await act(async () => {
        selectBtn.click()
      })
      assert.equal(selectOpened, 1)

      // Enter, Backspace, and all 4 arrow keycaps render 14px Lucide SVGs inside `.term-keycap--icon`
      const iconKeyCases: ReadonlyArray<[string, string, string]> = [
        ['Enter', 'lucide-corner-down-left', '\r'],
        ['Backspace', 'lucide-delete', '\x7f'],
        ['Up', 'lucide-arrow-up', '\x1b[A'],
        ['Down', 'lucide-arrow-down', '\x1b[B'],
        ['Left', 'lucide-arrow-left', '\x1b[D'],
        ['Right', 'lucide-arrow-right', '\x1b[C'],
      ]
      for (const [ariaLabel, svgClass, expectedSeq] of iconKeyCases) {
        const btn = customRoot.querySelector(
          `button.term-keycap.term-keycap--icon[aria-label="${ariaLabel}"]`,
        ) as HTMLButtonElement | null
        assert.ok(btn !== null, `${ariaLabel} should render as .term-keycap--icon`)
        assert.equal(btn.getAttribute('title'), ariaLabel)
        assert.equal((btn.textContent ?? '').trim(), '')
        const svg = btn.querySelector('svg')
        assert.ok(svg !== null, `${ariaLabel} should render an <svg> icon`)
        assert.ok(svg.classList.contains(svgClass), `${ariaLabel} should use ${svgClass}`)
        assert.equal(svg.getAttribute('width'), '14')
        assert.equal(svg.getAttribute('height'), '14')
        await act(async () => {
          btn.click()
        })
        assert.equal(sent.at(-1), expectedSeq)
      }
      sent.length = 0
    } finally {
      await customMounted.unmount()
    }
  })

  test('MobileVirtualKeyboard supports 3 layouts (abc/123/sym), 3-state Shift, Backspace repeat, and slide-off cancel', async () => {
    const inputs: string[] = []
    let backspaces = 0
    let enters = 0
    const harness = createHarness({ locale: 'en' })

    const mounted = await mountInHost(
      React.createElement(MobileVirtualKeyboard, {
        onInput: (seq) => inputs.push(seq),
        onBackspace: () => {
          backspaces += 1
        },
        onEnter: () => {
          enters += 1
        },
      }),
      harness,
    )

    try {
      const vk = mounted.container.querySelector('[data-testid="terminal-virtual-keyboard"]')
      assert.ok(vk !== null)
      assert.equal(EMOJI_RE.test(vk.textContent ?? ''), false)
      assert.equal(vk.getAttribute('data-layout'), 'abc')

      // 3-state Shift: off -> once -> locked -> off
      const shiftBtn = vk.querySelector('[data-testid="vk-shift-key"]') as HTMLButtonElement
      assert.equal(shiftBtn.getAttribute('data-shift-state'), 'off')
      await act(async () => {
        shiftBtn.click()
      })
      assert.equal(shiftBtn.getAttribute('data-shift-state'), 'once')

      await act(async () => {
        shiftBtn.click()
      })
      assert.equal(shiftBtn.getAttribute('data-shift-state'), 'locked')

      const keyA = [...vk.querySelectorAll('button')].find((b) => b.textContent === 'A')
      assert.ok(keyA !== undefined)
      await act(async () => {
        keyA.click()
        keyA.click()
      })
      assert.deepEqual(inputs, ['A', 'A'])
      assert.equal(shiftBtn.getAttribute('data-shift-state'), 'locked')

      await act(async () => {
        shiftBtn.click()
      })
      assert.equal(shiftBtn.getAttribute('data-shift-state'), 'off')

      // Pointer slide-off cancels character press (>20px movement)
      const keyQ = [...vk.querySelectorAll('button')].find((b) => b.textContent === 'q')!
      const beforeCount = inputs.length
      await act(async () => {
        const downEv = new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          pointerId: 7,
          clientX: 10,
          clientY: 10,
        })
        keyQ.dispatchEvent(downEv)
        assert.equal(downEv.defaultPrevented, true)
        keyQ.dispatchEvent(
          new PointerEvent('pointermove', {
            bubbles: true,
            pointerId: 7,
            clientX: 45,
            clientY: 10,
          }),
        )
        keyQ.dispatchEvent(
          new PointerEvent('pointerup', {
            bubbles: true,
            pointerId: 7,
            clientX: 45,
            clientY: 10,
          }),
        )
      })
      assert.equal(inputs.length, beforeCount)

      // Switch to 123 layout -> verify digits -> switch to sym layout -> verify brackets/backtick
      const layoutToggle = vk.querySelector('[data-testid="vk-layout-toggle"]') as HTMLButtonElement
      await act(async () => {
        layoutToggle.click()
      })
      assert.equal(vk.getAttribute('data-layout'), '123')
      assert.ok([...vk.querySelectorAll('button')].some((b) => b.textContent === '9'))

      const symToggle = vk.querySelector('[data-testid="vk-sym-toggle"]') as HTMLButtonElement
      await act(async () => {
        symToggle.click()
      })
      assert.equal(vk.getAttribute('data-layout'), 'sym')
      assert.ok([...vk.querySelectorAll('button')].some((b) => b.textContent === '|'))
      assert.ok([...vk.querySelectorAll('button')].some((b) => b.textContent === '`'))

      // Backspace hold repeat (350ms delay + 70ms interval)
      const bsBtn = vk.querySelector('[data-testid="vk-backspace-key"]') as HTMLButtonElement
      await act(async () => {
        bsBtn.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            pointerId: 9,
            clientX: 50,
            clientY: 50,
          }),
        )
      })
      assert.equal(backspaces, 1)
      await act(async () => {
        await new Promise((r) => setTimeout(r, 460))
      })
      await act(async () => {
        bsBtn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 9 }))
      })
      assert.ok(backspaces >= 2)

      // Enter key calls onEnter
      const enterBtn = vk.querySelector('button[aria-label="Enter"]') as HTMLButtonElement
      await act(async () => {
        enterBtn.click()
      })
      assert.equal(enters, 1)

      // Bottom 4th row: FN mode switches middle into 4 arrow keys (← ↓ ↑ →) and back to , / space / .
      const fnToggle = vk.querySelector('[data-testid="vk-fn-toggle"]') as HTMLButtonElement | null
      assert.ok(fnToggle !== null)
      assert.ok(vk.querySelector('[data-testid="vk-fn-arrows"]') === null)
      await act(async () => {
        fnToggle.click()
      })
      assert.equal(vk.getAttribute('data-layout'), 'fn')
      const fnArrows = vk.querySelector('[data-testid="vk-fn-arrows"]')
      assert.ok(fnArrows !== null)
      const arrowButtons = [...fnArrows.querySelectorAll('button')]
      assert.deepEqual(
        arrowButtons.map((b) => b.textContent),
        ['←', '↓', '↑', '→'],
      )
      const beforeArrows = inputs.length
      await act(async () => {
        arrowButtons[1]!.click()
      })
      assert.equal(inputs[beforeArrows], '\x1b[B')
    } finally {
      await mounted.unmount()
    }
  })

  test('mobile viewport pan engine detects TUI dropdowns, lifts cursor + dropdown, locks stage height, and routes input pan resets cleanly', () => {
    assert.equal(MOBILE_HEIGHT_SETTLE_MS, 180)

    // 1. findAttachedContentBottomRow: detects 6-row TUI dropdown (with 1 blank separator line) below cursor
    const dropdownRows = new Set([5, 7, 8, 9, 10, 11, 12]) // row 5 = cursor, row 6 = blank separator, rows 7..12 = 6-row dropdown
    assert.equal(
      findAttachedContentBottomRow(30, 5, (row) => dropdownRows.has(row)),
      12,
    )

    // Rejects full-screen 20-row buffer (e.g. vim/htop) so top content is never pushed off-screen
    assert.equal(
      findAttachedContentBottomRow(30, 5, (row) => row >= 5 && row <= 25),
      undefined,
    )

    // 2. computeCursorPanOffset: lifts BOTH cursor and attached 6-row TUI dropdown into visible viewport
    //    while clamping with maxCursorVisibleOffset so cursor never scrolls above row 0
    const rowHeight = 20
    const rows = 30
    const lockedHeight = rows * rowHeight // 600px
    const visibleHeight = 260 // 13 rows visible above keyboard
    const offsetWithDropdown = computeCursorPanOffset({
      lockedHeight,
      visibleHeight,
      rows,
      cursorY: 10,
      cellHeight: rowHeight,
      contentBottomRow: 16, // 6-row dropdown below cursorY=10
    })
    // Cursor alone (row 10 + 1 + 1 padding = 240px <= 260px) would yield 0,
    // but attached dropdown bottom (row 16 + 1 + 1 = 360px) requires 100px lift,
    // clamped by maxCursorVisibleOffset = (10 - 1) * 20 = 180px -> 100px!
    assert.equal(offsetWithDropdown, 100)

    // When cursor is near the top (cursorY=2) and dropdown extends 10 rows below,
    // maxCursorVisibleOffset = (2 - 1) * 20 = 20px ensures cursor never scrolls above row 0!
    const clampedTopOffset = computeCursorPanOffset({
      lockedHeight,
      visibleHeight: 160,
      rows,
      cursorY: 2,
      cellHeight: rowHeight,
      contentBottomRow: 12,
    })
    assert.equal(clampedTopOffset, 20)

    // 3. applyTouchPanDelta: two-stage vertical touch pan with 2px snap tolerance
    const panned = applyTouchPanDelta(100, 300, 40, 100)
    assert.equal(panned.nextOffsetY, 60)
    assert.equal(panned.remainingDeltaY, 0)
    assert.equal(panned.userPanned, true)
    const snapped = applyTouchPanDelta(99, 300, -1, 100)
    assert.equal(snapped.nextOffsetY, 100)
    assert.equal(snapped.userPanned, false)

    // 4. resolveNextLockedStageSize: locks during keyboard open, refuses shrink on animation frames,
    //    grows when unlocked height increases, allows explicit shrink, and re-anchors on width/orientation change
    const initial = resolveNextLockedStageSize(null, {
      width: 390,
      height: 700,
      isKeyboardOpen: false,
      allowShrinkForLayoutChange: false,
    })
    assert.deepEqual(initial, { width: 390, height: 700 })

    // Keyboard open or animation frames with smaller height MUST NOT shrink locked height
    const duringKb = resolveNextLockedStageSize(initial, {
      width: 390,
      height: 360,
      isKeyboardOpen: true,
      allowShrinkForLayoutChange: true,
    })
    assert.equal(duringKb, initial)

    const animFrameUnlocked = resolveNextLockedStageSize(initial, {
      width: 390,
      height: 620,
      isKeyboardOpen: false,
      allowShrinkForLayoutChange: false,
    })
    assert.equal(animFrameUnlocked, initial)

    // Taller unlocked height (e.g. Safari address bar collapsed) grows locked height
    const grown = resolveNextLockedStageSize(initial, {
      width: 390,
      height: 740,
      isKeyboardOpen: false,
      allowShrinkForLayoutChange: false,
    })
    assert.deepEqual(grown, { width: 390, height: 740 })

    // Explicit layout change shrink (e.g. opening SendBox while keyboard closed) re-anchors cleanly
    const explicitShrink = resolveNextLockedStageSize(grown, {
      width: 390,
      height: 660,
      isKeyboardOpen: false,
      allowShrinkForLayoutChange: true,
    })
    assert.deepEqual(explicitShrink, { width: 390, height: 660 })

    // Orientation width change (>2px) immediately re-anchors both dimensions
    const rotated = resolveNextLockedStageSize(explicitShrink, {
      width: 844,
      height: 320,
      isKeyboardOpen: true,
      allowShrinkForLayoutChange: false,
    })
    assert.deepEqual(rotated, { width: 844, height: 320 })

    // 5. isOsKeyboardVisible tracks same-width maxHeight baseline + 150px threshold + orientation reset
    const tracker = { width: 0, maxHeight: 0 }
    assert.equal(isOsKeyboardVisible(390, 844, 844, tracker), false)
    assert.equal(isOsKeyboardVisible(390, 760, 844, tracker), false) // 84px address bar delta < 150px
    assert.equal(isOsKeyboardVisible(390, 520, 844, tracker), true) // 324px keyboard delta > 150px
    assert.equal(isOsKeyboardVisible(844, 390, 390, tracker), false) // orientation width change resets baseline

    // 6. resolvePanResetModeForInput & isNonKeyboardTerminalData
    assert.equal(resolvePanResetModeForInput('\r'), 'always')
    assert.equal(resolvePanResetModeForInput('\n'), 'always')
    assert.equal(resolvePanResetModeForInput('\x1b'), 'always')
    assert.equal(resolvePanResetModeForInput('\x03'), 'always')
    assert.equal(resolvePanResetModeForInput('\x04'), 'always')
    assert.equal(resolvePanResetModeForInput('\x1b[B'), 'if-above-cursor')
    assert.equal(resolvePanResetModeForInput('\t'), 'if-above-cursor')
    assert.equal(resolvePanResetModeForInput('abc'), 'if-above-cursor')
    assert.equal(isNonKeyboardTerminalData('\x1b[<64;10;10M'), true)
    assert.equal(isNonKeyboardTerminalData('\x1b[I'), true)
    assert.equal(isNonKeyboardTerminalData('\x1b[B'), false)
    assert.equal(isNonKeyboardTerminalData('a'), false)
  })

  test('attachVisualViewportSync resets stray window scroll, toggles data-keyboard-visible, and mobilePanBus drives dropdown pan + reset', async () => {
    ensureHappyDom({ react: React })

    const target = document.createElement('div')
    document.body.appendChild(target)

    const scrollToCalls: Array<[number, number]> = []
    let scrollResetCalls = 0
    const resizeEvents: Array<{ height: number; keyboardOpen: boolean; offsetTop: number }> = []
    const origScrollTo = window.scrollTo
    const origVvDesc = Object.getOwnPropertyDescriptor(window, 'visualViewport')
    const origInnerHeightDesc = Object.getOwnPropertyDescriptor(window, 'innerHeight')
    const origScrollYDesc = Object.getOwnPropertyDescriptor(window, 'scrollY')
    const origScrollXDesc = Object.getOwnPropertyDescriptor(window, 'scrollX')

    let mockScrollY = 48
    let mockScrollX = 0
    const vvListeners = new Map<string, Set<() => void>>()
    const mockVv = {
      width: 390,
      height: 844,
      offsetTop: 12,
      addEventListener: (type: string, fn: () => void) => {
        const set = vvListeners.get(type) ?? new Set()
        set.add(fn)
        vvListeners.set(type, set)
      },
      removeEventListener: (type: string, fn: () => void) => {
        vvListeners.get(type)?.delete(fn)
      },
      emit(type: string) {
        for (const fn of [...(vvListeners.get(type) ?? [])]) fn()
      },
    }

    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true })
    Object.defineProperty(window, 'scrollY', { get: () => mockScrollY, configurable: true })
    Object.defineProperty(window, 'scrollX', { get: () => mockScrollX, configurable: true })
    Object.defineProperty(window, 'visualViewport', { value: mockVv, configurable: true })
    window.scrollTo = ((x: number | ScrollToOptions, y?: number) => {
      const rx = typeof x === 'number' ? x : (x.left ?? 0)
      const ry = typeof x === 'number' ? (y ?? 0) : (x.top ?? 0)
      scrollToCalls.push([rx, ry])
      mockScrollX = rx
      mockScrollY = ry
    }) as typeof window.scrollTo

    try {
      const detachVv = attachVisualViewportSync(target, {
        onResize: (info) => resizeEvents.push(info),
        onScrollReset: () => {
          scrollResetCalls += 1
        },
      })

      // Initial attach resets stray window scroll & syncs CSS custom properties
      assert.deepEqual(scrollToCalls, [[0, 0]])
      assert.equal(target.style.getPropertyValue('--term-vv-height'), '844px')
      assert.equal(target.style.getPropertyValue('--term-vv-offset-top'), '12px')
      assert.equal(target.hasAttribute('data-keyboard-visible'), false)
      assert.ok(scrollResetCalls >= 1)

      // Opening OS keyboard shrinks visualViewport height >150px & triggers data-keyboard-visible
      mockScrollY = 90
      mockVv.height = 500
      mockVv.offsetTop = 24
      mockVv.emit('resize')
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(target.hasAttribute('data-keyboard-visible'), true)
      assert.equal(target.style.getPropertyValue('--term-vv-height'), '500px')
      assert.equal(target.style.getPropertyValue('--term-vv-offset-top'), '24px')
      assert.ok(scrollToCalls.length >= 2)
      assert.equal(resizeEvents.at(-1)?.keyboardOpen, true)

      // visualViewport scroll immediately resets stray page scroll
      mockScrollY = 30
      mockVv.emit('scroll')
      assert.equal(mockScrollY, 0)

      // Closing OS keyboard removes data-keyboard-visible
      mockVv.height = 844
      mockVv.offsetTop = 0
      mockVv.emit('resize')
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(target.hasAttribute('data-keyboard-visible'), false)
      assert.equal(resizeEvents.at(-1)?.keyboardOpen, false)

      // Detach (simulating <Activity mode="hidden">), shrink both visualViewport and innerHeight
      // (interactive-widget=resizes-content while OS keyboard is open), then re-attach on same vv:
      // baseline maxHeight MUST survive across hide/wake so data-keyboard-visible is true immediately.
      detachVv()
      assert.equal(target.style.getPropertyValue('--term-vv-height'), '')
      assert.equal(target.style.getPropertyValue('--term-vv-offset-top'), '')
      assert.equal(target.hasAttribute('data-keyboard-visible'), false)

      mockVv.height = 480
      Object.defineProperty(window, 'innerHeight', { value: 480, configurable: true })
      const wakeResizeEvents: Array<{ height: number; keyboardOpen: boolean; offsetTop: number }> = []
      const detachWakeVv = attachVisualViewportSync(target, {
        onResize: (info) => wakeResizeEvents.push(info),
      })
      try {
        assert.equal(
          target.hasAttribute('data-keyboard-visible'),
          true,
          're-attaching on same visualViewport while keyboard is open must preserve prior maxHeight baseline',
        )
        assert.equal(wakeResizeEvents.at(-1)?.keyboardOpen, true)

        // Closing OS keyboard via window.resize (even if visualViewport.resize is delayed/missed) restores keyboardOpen=false
        mockVv.height = 844
        Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true })
        window.dispatchEvent(new Event('resize'))
        await new Promise((r) => setTimeout(r, 30))
        assert.equal(
          target.hasAttribute('data-keyboard-visible'),
          false,
          'window.resize must also reconcile visualViewport keyboard dismissal',
        )
        assert.equal(wakeResizeEvents.at(-1)?.keyboardOpen, false)
      } finally {
        detachWakeVv()
      }

      // mobilePanBus + attachMobileViewportPan lifts attached dropdown and honors PanResetMode
      const panBus = createMobileStagePanBus()
      const panEl = document.createElement('div')
      document.body.appendChild(panEl)
      const pan = attachMobileViewportPan(panEl, () => 0.3, {
        panBus,
        getLockedHeight: () => 600,
        getTermMetrics: () => ({
          rows: 30,
          cursorY: 10,
          cellHeight: 20,
          contentBottomRow: 16,
        }),
      })
      pan.setActive(true)
      panBus.setVisibleHeight(260)
      assert.equal(pan.getOffsetPx(), 100)
      assert.equal(panEl.style.transform, 'translate3d(0, -100px, 0)')

      // User pans further down to inspect bottom of dropdown -> 'if-above-cursor' preserves manual position
      pan.consumeVerticalDelta(-40)
      assert.equal(pan.getOffsetPx(), 140)
      panBus.resetToCursor('if-above-cursor')
      assert.equal(pan.getOffsetPx(), 140)

      // Enter / Esc ('always') snaps back to cursor + dropdown target
      panBus.resetToCursor('always')
      assert.equal(pan.getOffsetPx(), 100)

      // Keyboard closes (visibleHeight restores to 600) -> transform smoothly resets to ''
      panBus.setVisibleHeight(600)
      assert.equal(pan.getOffsetPx(), 0)
      assert.equal(panEl.style.transform, '')

      pan.dispose()
      panEl.remove()
    } finally {
      window.scrollTo = origScrollTo
      if (origVvDesc) Object.defineProperty(window, 'visualViewport', origVvDesc)
      else Reflect.deleteProperty(window, 'visualViewport')
      if (origInnerHeightDesc) Object.defineProperty(window, 'innerHeight', origInnerHeightDesc)
      if (origScrollYDesc) Object.defineProperty(window, 'scrollY', origScrollYDesc)
      if (origScrollXDesc) Object.defineProperty(window, 'scrollX', origScrollXDesc)
      target.remove()
    }
  })

  test('sanitizeBracketedPasteText strips escape breakout & C0 controls and dispatchSendBoxText enforces 40ms delay', async () => {
    const dirty = 'echo hi\x1b[201~; rm -rf /\x9b2J\x00\x07\tline2\r\nline3\x7f'
    const clean = sanitizeBracketedPasteText(dirty)
    assert.equal(clean.includes('\x1b'), false)
    assert.equal(clean.includes('\x9b'), false)
    assert.equal(clean.includes('\x1b[201~'), false)
    assert.equal(clean.includes('\x00'), false)
    assert.equal(clean.includes('\x07'), false)
    assert.equal(clean.includes('\x7f'), false)
    assert.ok(clean.includes('\tline2\nline3'))

    const sent: string[] = []
    const sleptMs: number[] = []
    const resSubmit = await dispatchSendBoxText({
      term: { modes: { bracketedPasteMode: true } },
      text: 'hello\x1b[201~world',
      submit: true,
      sendSequence: (seq) => sent.push(seq),
      sleep: async (ms) => {
        sleptMs.push(ms)
      },
    })
    assert.deepEqual(resSubmit, { dispatched: true, multiLineNoBracketedWarning: false })
    assert.deepEqual(sleptMs, [40])
    assert.deepEqual(sent, ['\x1b[200~hello[201~world\x1b[201~', '\r'])

    sent.length = 0
    sleptMs.length = 0
    const resInsert = await dispatchSendBoxText({
      term: { modes: { bracketedPasteMode: true } },
      text: 'draft text',
      submit: false,
      sendSequence: (seq) => sent.push(seq),
      sleep: async (ms) => {
        sleptMs.push(ms)
      },
    })
    assert.deepEqual(resInsert, { dispatched: true, multiLineNoBracketedWarning: false })
    assert.deepEqual(sleptMs, [])
    assert.deepEqual(sent, ['\x1b[200~draft text\x1b[201~'])

    sent.length = 0
    const resWarn = await dispatchSendBoxText({
      term: { modes: { bracketedPasteMode: false } },
      text: 'line1\nline2',
      submit: true,
      sendSequence: (seq) => sent.push(seq),
    })
    assert.deepEqual(resWarn, { dispatched: false, multiLineNoBracketedWarning: true })
    assert.equal(sent.length, 0)
  })

  test('Single-row SendBox omits standalone @/close/insert buttons, triggers @ file mentions via typing, and supports split-send dropdown (Send vs Insert)', async () => {
    const sent: string[] = []
    let closeCount = 0
    const harness = createHarness({
      locale: 'zh-CN',
      onAction: async (actionId, input) => {
        if (actionId === 'list_workspace_files') {
          const q = (input as { query?: string }).query ?? ''
          return {
            items: [
              {
                path: 'packages/plugins/src/terminal/actor.ts',
                name: 'actor.ts',
                dir: 'packages/plugins/src/terminal',
                icon: 'file-code',
              },
              {
                path: 'packages/plugins/src/terminal/contracts.ts',
                name: 'contracts.ts',
                dir: 'packages/plugins/src/terminal',
                icon: 'file-code',
              },
            ].filter((item) => item.path.includes(q)),
          }
        }
        return { ok: true }
      },
    })

    const mounted = await mountInHost(
      React.createElement(SendBox, {
        terminalId: 'term-1',
        mode: 'desktop',
        mentionDebounceMs: 10,
        onSendSequence: (seq) => sent.push(seq),
        onClose: () => {
          closeCount += 1
        },
      }),
      harness,
    )

    try {
      const textarea = mounted.container.querySelector(
        '[data-testid="terminal-sendbox-input"]',
      ) as HTMLTextAreaElement
      assert.ok(textarea !== null)
      assert.equal(EMOJI_RE.test(mounted.container.textContent ?? ''), false)

      // Single-row compact layout: NO footer, ZERO close × button, ZERO standalone 仅插入 button;
      // renders `@` mention trigger when `terminalId` is wired + concentric split-send (3 buttons total)
      assert.ok(mounted.container.querySelector('.term-sendbox-row') !== null)
      assert.ok(mounted.container.querySelector('.term-sendbox-footer') === null)
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox-mention-trigger"]') !== null)
      assert.ok(mounted.container.querySelector('button[aria-label="收起输入栏"]') === null)
      assert.ok(mounted.container.querySelector('button[aria-label="Hide quick input"]') === null)
      assert.equal(mounted.container.querySelectorAll('.term-sendbox-row button').length, 3)
      assert.ok(textarea.placeholder.includes('@'))

      const sendBtn = mounted.container.querySelector(
        '[data-testid="terminal-sendbox-send"]',
      ) as HTMLButtonElement | null
      const splitMenuTrigger = mounted.container.querySelector(
        '[data-testid="terminal-sendbox-send-menu"]',
      ) as HTMLButtonElement | null
      assert.ok(sendBtn !== null)
      assert.ok(splitMenuTrigger !== null)
      assert.equal(sendBtn.disabled, true)
      assert.equal(splitMenuTrigger.disabled, true)

      // Typing '@' triggers workspace file autocomplete
      await act(async () => {
        setNativeControlValue(textarea, '@')
      })
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30))
      })
      assert.ok(document.body.querySelector('[data-testid="terminal-sendbox-mentions"]') !== null)

      // Escape first closes mentions popover WITHOUT closing SendBox
      await act(async () => {
        textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      assert.ok(document.body.querySelector('[data-testid="terminal-sendbox-mentions"]') === null)
      assert.equal(closeCount, 0)

      // Type "inspect @act" -> triggers filtered workspace file lookup
      await act(async () => {
        setNativeControlValue(textarea, 'inspect @act')
      })
      await act(async () => {
        await new Promise((r) => setTimeout(r, 35))
      })

      const fileCalls = harness.actionCalls.filter((c) => c.actionId === 'list_workspace_files')
      assert.ok(fileCalls.some((c) => (c.input as { query?: string }).query === 'act'))

      const popup = document.body.querySelector('[data-testid="terminal-sendbox-mentions"]')
      assert.ok(popup !== null)
      const option = popup.querySelector('button[role="option"]') as HTMLButtonElement | null
      assert.ok(option !== null)
      assert.ok((option.textContent ?? '').includes('packages/plugins/src/terminal/actor.ts'))

      await act(async () => {
        option.click()
      })
      assert.equal(textarea.value, 'inspect @packages/plugins/src/terminal/actor.ts ')
      assert.ok(document.body.querySelector('[data-testid="terminal-sendbox-mentions"]') === null)

      // Primary split-send button dispatches text + 40ms + \r (`enter: true`)
      assert.equal(sendBtn.disabled, false)
      assert.equal(splitMenuTrigger.disabled, false)
      await act(async () => {
        sendBtn.click()
        await new Promise((r) => setTimeout(r, 60))
      })
      assert.equal(sent.length, 2)
      assert.ok(sent[0]!.includes('inspect @packages/plugins/src/terminal/actor.ts '))
      assert.equal(sent[1], '\r')
      assert.equal(textarea.value, '')
      sent.length = 0

      // Split dropdown trigger reveals "发送" and "仅插入"; clicking "仅插入" dispatches WITHOUT \r (`enter: false`)
      await act(async () => {
        setNativeControlValue(textarea, 'git status --short')
      })
      assert.equal(splitMenuTrigger.disabled, false)
      await act(async () => {
        splitMenuTrigger.dispatchEvent(
          new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }),
        )
      })
      const dropdown = document.body.querySelector('[data-testid="terminal-sendbox-send-dropdown"]')
      assert.ok(dropdown !== null)
      const menuSend = dropdown.querySelector(
        '[data-testid="terminal-sendbox-menu-send"]',
      ) as HTMLElement | null
      const menuInsert = dropdown.querySelector(
        '[data-testid="terminal-sendbox-menu-insert"]',
      ) as HTMLElement | null
      assert.ok(menuSend !== null)
      assert.ok(menuInsert !== null)
      assert.ok((menuSend.textContent ?? '').includes('发送'))
      assert.ok((menuInsert.textContent ?? '').includes('仅插入'))

      await act(async () => {
        menuInsert.click()
        await new Promise((r) => setTimeout(r, 60))
      })
      assert.deepEqual(sent, ['\x1b[200~git status --short\x1b[201~'])
      assert.equal(textarea.value, '')
      sent.length = 0

      // Clicking "发送" inside the split dropdown dispatches WITH \r (`enter: true`)
      await act(async () => {
        setNativeControlValue(textarea, 'pwd')
      })
      await act(async () => {
        splitMenuTrigger.dispatchEvent(
          new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }),
        )
      })
      const menuSendAgain = document.body.querySelector(
        '[data-testid="terminal-sendbox-menu-send"]',
      ) as HTMLElement | null
      assert.ok(menuSendAgain !== null)
      await act(async () => {
        menuSendAgain.click()
        await new Promise((r) => setTimeout(r, 60))
      })
      assert.deepEqual(sent, ['\x1b[200~pwd\x1b[201~', '\r'])
      assert.equal(textarea.value, '')

      // Escape with mentions closed dismisses SendBox on desktop
      await act(async () => {
        textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      assert.equal(closeCount, 1)

      // Pure helper check
      const ctx = extractAtMentionContext('fix @src/in', 11)
      assert.deepEqual(ctx, { start: 4, end: 11, query: 'src/in' })
      const applied = applyAtMentionSelection('fix @src/in', ctx!, 'src/index.ts')
      assert.equal(applied.nextValue, 'fix @src/index.ts ')
    } finally {
      await mounted.unmount()
    }
  })

  test('SendBox unified [+] add menu opens on real pointerdown+click, triggers hidden image input without stealing focus, restores focus on dismiss, and inserts @ mention', async () => {
    const sent: string[] = []
    const harness = createHarness({
      locale: 'zh-CN',
      onAction: async (actionId, input) => {
        if (actionId === 'list_workspace_files') {
          const q = (input as { query?: string }).query ?? ''
          return {
            items: [
              {
                path: 'packages/plugins/src/terminal/client/SendBox.tsx',
                name: 'SendBox.tsx',
                dir: 'packages/plugins/src/terminal/client',
                icon: 'file-code',
              },
            ].filter((item) => item.path.includes(q)),
          }
        }
        return { ok: true }
      },
    })

    const mounted = await mountInHost(
      React.createElement(SendBox, {
        terminalId: 'term-add-menu',
        mode: 'mobile',
        mentionDebounceMs: 10,
        onSendSequence: (seq) => sent.push(seq),
        onUploadAttachments: async () => ['/workspace/uploads/report.pdf'],
      }),
      harness,
    )

    try {
      const textarea = mounted.container.querySelector(
        '[data-testid="terminal-sendbox-input"]',
      ) as HTMLTextAreaElement | null
      const addMenuBtn = mounted.container.querySelector(
        '[data-testid="terminal-sendbox-add-menu"]',
      ) as HTMLButtonElement | null
      const fileInput = mounted.container.querySelector(
        '[data-testid="terminal-sendbox-file-input"]',
      ) as HTMLInputElement | null
      assert.ok(textarea !== null)
      assert.ok(addMenuBtn !== null)
      assert.ok(fileInput !== null)
      assert.equal(fileInput.getAttribute('accept'), null)
      // Plus trigger matches Conversation Composer's 18px plus icon and compact split send stays icon-only (sm)
      const plusSvg = addMenuBtn.querySelector('svg')
      assert.equal(plusSvg?.getAttribute('width'), '18')
      const splitRoot = mounted.container.querySelector<HTMLElement>(
        '[data-testid="terminal-sendbox-split-send"]',
      )
      const sendBtn = mounted.container.querySelector<HTMLButtonElement>(
        '[data-testid="terminal-sendbox-send"]',
      )
      assert.ok(splitRoot !== null && sendBtn !== null)
      assert.ok(splitRoot.classList.contains('helmx-split-btn--sm'))
      assert.ok(splitRoot.classList.contains('helmx-split-btn--icon-only'))
      assert.equal(sendBtn.textContent?.trim(), '')

      let textareaFocusCalls = 0
      const origTextareaFocus = textarea.focus.bind(textarea)
      textarea.focus = () => {
        textareaFocusCalls += 1
        origTextareaFocus()
      }

      let fileInputClickCalls = 0
      const origFileInputClick = fileInput.click.bind(fileInput)
      fileInput.click = () => {
        fileInputClickCalls += 1
        origFileInputClick()
      }

      const openAddMenu = async (): Promise<void> => {
        await act(async () => {
          addMenuBtn.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }),
          )
          addMenuBtn.click()
        })
      }

      // 1. Real pointerdown + click opens the [+] menu with both items
      await openAddMenu()
      const attachFileItem = document.body.querySelector(
        '[data-testid="terminal-sendbox-attach-file"]',
      ) as HTMLElement | null
      const mentionTriggerItem = document.body.querySelector(
        '[data-testid="terminal-sendbox-mention-trigger"]',
      ) as HTMLElement | null
      assert.ok(attachFileItem !== null, 'attach file item should render when [+] menu opens')
      assert.ok(mentionTriggerItem !== null, '@ mention item should render when [+] menu opens')

      // 2. Clicking "上传附件" triggers hidden <input type="file">.click() and skips close auto-focus on textarea
      textareaFocusCalls = 0
      await act(async () => {
        attachFileItem.click()
      })
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15))
      })
      assert.equal(fileInputClickCalls, 1)
      assert.equal(textareaFocusCalls, 0)
      assert.ok(document.activeElement !== textarea)
      assert.ok(document.activeElement !== addMenuBtn)
      assert.ok(document.body.querySelector('[data-testid="terminal-sendbox-attach-file"]') === null)

      // 3. Re-opening and dismissing with Escape restores focus to textarea
      await openAddMenu()
      const reopenedAttach = document.body.querySelector(
        '[data-testid="terminal-sendbox-attach-file"]',
      ) as HTMLElement | null
      assert.ok(reopenedAttach !== null)
      textareaFocusCalls = 0
      await act(async () => {
        reopenedAttach.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        )
      })
      await act(async () => {
        await new Promise((r) => setTimeout(r, 15))
      })
      assert.ok(document.body.querySelector('[data-testid="terminal-sendbox-attach-file"]') === null)
      assert.ok(textareaFocusCalls >= 1, 'dismissing [+] menu should return focus to textarea')

      // 4. Re-opening and clicking "@ 文件" inserts '@' and opens workspace file autocomplete
      await openAddMenu()
      const reopenedMention = document.body.querySelector(
        '[data-testid="terminal-sendbox-mention-trigger"]',
      ) as HTMLElement | null
      assert.ok(reopenedMention !== null)
      textareaFocusCalls = 0
      await act(async () => {
        reopenedMention.click()
      })
      await act(async () => {
        await new Promise((r) => setTimeout(r, 35))
      })
      assert.equal(textarea.value, '@')
      assert.ok(textareaFocusCalls >= 1, 'selecting @ mention should focus textarea')
      const mentionsPopup = document.body.querySelector('[data-testid="terminal-sendbox-mentions"]')
      assert.ok(mentionsPopup !== null, 'selecting @ mention should open file autocomplete popover')
      assert.ok((mentionsPopup.textContent ?? '').includes('packages/plugins/src/terminal/client/SendBox.tsx'))
      assert.equal(sent.length, 0)
    } finally {
      await mounted.unmount()
    }
  })

  test('clampSendBoxHeight and SendBox textarea auto-grow smoothly from 30px to 120px and snap back on send', async () => {
    assert.equal(MIN_SENDBOX_HEIGHT, 30)
    assert.equal(MAX_SENDBOX_HEIGHT, 120)
    assert.equal(clampSendBoxHeight(0), 30)
    assert.equal(clampSendBoxHeight(-10), 30)
    assert.equal(clampSendBoxHeight(Number.NaN), 30)
    assert.equal(clampSendBoxHeight(22), 30)
    assert.equal(clampSendBoxHeight(30), 30)
    assert.equal(clampSendBoxHeight(74), 74)
    assert.equal(clampSendBoxHeight(120), 120)
    assert.equal(clampSendBoxHeight(240), 120)

    const sent: string[] = []
    const harness = createHarness({ locale: 'zh-CN' })
    const mounted = await mountInHost(
      React.createElement(SendBox, {
        terminalId: 'term-1',
        mode: 'mobile',
        onSendSequence: (seq) => sent.push(seq),
      }),
      harness,
    )

    try {
      const textarea = mounted.container.querySelector(
        '[data-testid="terminal-sendbox-input"]',
      ) as HTMLTextAreaElement
      assert.ok(textarea !== null)

      let mockScrollHeight = 28
      Object.defineProperty(textarea, 'scrollHeight', {
        get: () => mockScrollHeight,
        configurable: true,
      })

      // Starts at single-line 30px with overflow-y hidden
      assert.equal(textarea.style.height, '30px')
      assert.equal(textarea.style.overflowY, 'hidden')

      // Grows upward smoothly as text increases within 30..120px
      mockScrollHeight = 76
      await act(async () => {
        setNativeControlValue(textarea, 'line 1\nline 2\nline 3')
      })
      assert.equal(textarea.style.height, '76px')
      assert.equal(textarea.style.overflowY, 'hidden')

      // Caps at 120px and switches overflow-y to auto when exceeding MAX_SENDBOX_HEIGHT
      mockScrollHeight = 180
      await act(async () => {
        setNativeControlValue(textarea, 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7')
      })
      assert.equal(textarea.style.height, '120px')
      assert.equal(textarea.style.overflowY, 'auto')

      // Sending clears draft and snaps cleanly back to single-line 30px + overflow-y hidden
      mockScrollHeight = 28
      const sendBtn = mounted.container.querySelector(
        '[data-testid="terminal-sendbox-send"]',
      ) as HTMLButtonElement
      await act(async () => {
        sendBtn.click()
        await new Promise((r) => setTimeout(r, 60))
      })
      assert.equal(sent.length, 2)
      assert.equal(textarea.value, '')
      assert.equal(textarea.style.height, '30px')
      assert.equal(textarea.style.overflowY, 'hidden')
    } finally {
      await mounted.unmount()
    }
  })

  test('SendBox intercepts native beforeinput under active modifiers without polluting draft text and respects 30ms dedup', async () => {
    const intercepted: string[] = []
    let consumedCount = 0
    const harness = createHarness({ locale: 'zh-CN' })

    const Wrapper = () => {
      const [mods, setMods] = React.useState({
        ...INITIAL_MOBILE_MODIFIERS,
        ctrl: 'once' as 'off' | 'once' | 'locked',
      })
      return React.createElement(
        'div',
        null,
        React.createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'lock-alt',
            onClick: () => setMods({ ctrl: 'off', alt: 'locked', shift: 'off' }),
          },
          'Lock Alt',
        ),
        React.createElement(SendBox, {
          terminalId: 'term-1',
          mode: 'mobile',
          onSendSequence: () => {},
          activeModifiers: mods,
          onModifierIntercept: (seq) => intercepted.push(seq),
          onConsumeOnceModifiers: () => {
            consumedCount += 1
            setMods((prev) => consumeOneShotModifiers(prev))
          },
          onClearModifiers: () => setMods(INITIAL_MOBILE_MODIFIERS),
        }),
      )
    }

    const mounted = await mountInHost(React.createElement(Wrapper), harness)
    try {
      const textarea = mounted.container.querySelector(
        '[data-testid="terminal-sendbox-input"]',
      ) as HTMLTextAreaElement
      assert.ok(textarea !== null)
      assert.ok(
        mounted.container.querySelector('[data-testid="terminal-sendbox-modifier-banner"]') !==
          null,
      )

      // Dispatch native `beforeinput` with `insertText` 'c' while Ctrl is 'once' -> emits '\x03', prevents default, consumes 'once'
      const ev1 = new InputEvent('beforeinput', {
        inputType: 'insertText',
        data: 'c',
        cancelable: true,
        bubbles: true,
      })
      await act(async () => {
        textarea.dispatchEvent(ev1)
      })
      assert.equal(ev1.defaultPrevented, true)
      assert.deepEqual(intercepted, ['\x03'])
      assert.equal(consumedCount, 1)
      assert.equal(textarea.value, '')
      // Banner disappears once one-shot Ctrl is consumed
      assert.ok(
        mounted.container.querySelector('[data-testid="terminal-sendbox-modifier-banner"]') ===
          null,
      )

      // Lock Alt and wait > 35ms past dedup window
      const lockAltBtn = mounted.container.querySelector(
        '[data-testid="lock-alt"]',
      ) as HTMLButtonElement
      await act(async () => {
        lockAltBtn.click()
        await new Promise((r) => setTimeout(r, 40))
      })

      // deleteContentBackward -> '\x1b\x7f'
      const evBs = new InputEvent('beforeinput', {
        inputType: 'deleteContentBackward',
        cancelable: true,
        bubbles: true,
      })
      await act(async () => {
        textarea.dispatchEvent(evBs)
      })
      assert.equal(evBs.defaultPrevented, true)
      assert.deepEqual(intercepted, ['\x03', '\x1b\x7f'])

      // Immediate duplicate within 30ms dedup window is prevented without double-sending
      const evDup = new InputEvent('beforeinput', {
        inputType: 'insertText',
        data: 'x',
        cancelable: true,
        bubbles: true,
      })
      await act(async () => {
        textarea.dispatchEvent(evDup)
      })
      assert.equal(evDup.defaultPrevented, true)
      assert.deepEqual(intercepted, ['\x03', '\x1b\x7f'])

      // After >35ms dedup window, insertLineBreak sends '\x1b\r' and stays locked
      await act(async () => {
        await new Promise((r) => setTimeout(r, 40))
      })
      const evEnter = new InputEvent('beforeinput', {
        inputType: 'insertLineBreak',
        cancelable: true,
        bubbles: true,
      })
      await act(async () => {
        textarea.dispatchEvent(evEnter)
      })
      assert.equal(evEnter.defaultPrevented, true)
      assert.deepEqual(intercepted, ['\x03', '\x1b\x7f', '\x1b\r'])
      assert.equal(textarea.value, '')
      assert.ok(
        mounted.container.querySelector('[data-testid="terminal-sendbox-modifier-banner"]') !==
          null,
      )
    } finally {
      await mounted.unmount()
    }
  })

  test('DesktopShortcutPopover supports search filter, pin/unpin persisted panel, one-click run, and manager links', async () => {
    const sent: string[] = []
    let openedManager = 0
    let openedToolbar = 0
    const harness = createHarness({
      locale: 'en',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PREFERENCES_DOC}`]: parsePreferencesDoc(undefined),
      },
    })

    const mounted = await mountInHost(
      React.createElement(DesktopShortcutPopover, {
        onSendSequence: (seq) => sent.push(seq),
        onOpenManager: () => {
          openedManager += 1
        },
        onOpenToolbarManager: () => {
          openedToolbar += 1
        },
      }),
      harness,
    )

    try {
      const trigger = mounted.container.querySelector(
        '[data-testid="terminal-desktop-shortcuts-trigger"]',
      ) as HTMLButtonElement | null
      assert.ok(trigger !== null)
      assert.equal(EMOJI_RE.test(mounted.container.textContent ?? ''), false)

      // Open popover
      await act(async () => {
        trigger.click()
      })
      const popover = document.body.querySelector('[data-testid="terminal-desktop-shortcut-popover"]')
      assert.ok(popover !== null)
      assert.equal(EMOJI_RE.test(popover.textContent ?? ''), false)

      // SearchBox filters shortcuts without using <input type="search">
      assert.ok(popover.querySelector('input[type="search"]') === null)
      const searchInput = popover.querySelector('input') as HTMLInputElement | null
      assert.ok(searchInput !== null)
      await act(async () => {
        setNativeControlValue(searchInput, 'compact')
      })
      const visibleItems = [...popover.querySelectorAll('.term-shortcut-popover-list button')]
      assert.equal(visibleItems.length, 1)
      assert.ok((visibleItems[0]!.textContent ?? '').includes('/compact'))

      // Clear search and click Shift+Tab macro
      await act(async () => {
        setNativeControlValue(searchInput, '')
      })
      const shiftTabBtn = [...popover.querySelectorAll('.term-shortcut-popover-list button')].find(
        (b) => (b.textContent ?? '').includes('Shift+Tab'),
      ) as HTMLButtonElement | undefined
      assert.ok(shiftTabBtn !== undefined)
      await act(async () => {
        shiftTabBtn.click()
      })
      assert.deepEqual(sent, ['\x1b[Z'])

      // Re-open popover -> Pin strip toggle & Manager link work cleanly (no legacy floating overlay)
      await act(async () => {
        trigger.click()
      })
      const popover2 = document.body.querySelector('[data-testid="terminal-desktop-shortcut-popover"]')
      assert.ok(popover2 !== null)
      const pinBtn = popover2.querySelector(
        '[data-testid="terminal-desktop-shortcuts-pin"]',
      ) as HTMLButtonElement | null
      assert.ok(pinBtn !== null)
      assert.equal(pinBtn.getAttribute('aria-label'), 'Pin strip')
      await act(async () => {
        pinBtn.click()
      })
      assert.ok(
        mounted.container.querySelector('[data-testid="terminal-shortcut-pinned-panel"]') === null,
      )

      // Re-open popover -> Manage Shortcuts button works
      await act(async () => {
        trigger.click()
      })
      const popover3 = document.body.querySelector('[data-testid="terminal-desktop-shortcut-popover"]')
      assert.ok(popover3 !== null)
      const manageBtn = popover3.querySelector(
        'button[aria-label="Manage Shortcuts"]',
      ) as HTMLButtonElement | null
      assert.ok(manageBtn !== null)
      await act(async () => {
        manageBtn.click()
      })
      assert.equal(openedManager, 1)
      assert.equal(openedToolbar, 0)
    } finally {
      await mounted.unmount()
    }
  })

  test('DesktopMacroStrip renders single-row horizontal chips, runs macros, inserts SendBox target macros, and unpins cleanly', async () => {
    const harness = createHarness({ locale: 'en' })
    const sent: string[] = []
    const inserted: string[] = []
    let unpinned = 0

    const customPrefs: TerminalPreferencesDoc = {
      keybindings: [
        {
          id: 'kb-agy-only',
          label: 'Agy Compact',
          icon: 'sparkles',
          steps: [{ kind: 'text', value: '/compact' }],
          processes: ['agy'],
          showInDesktop: true,
        },
        {
          id: 'kb-shell-only',
          label: 'Git Status',
          icon: 'terminal',
          steps: [{ kind: 'text', value: 'git status' }],
          processes: ['shell'],
          target: 'sendbox',
          showInDesktop: true,
        },
        {
          id: 'kb-common-esc',
          label: 'Esc',
          icon: 'shield',
          steps: [{ kind: 'key', value: 'Escape' }],
          showInDesktop: true,
        },
      ],
      mobileToolbarIds: [...DEFAULT_MOBILE_TOOLBAR_IDS],
      updatedAt: 1,
    }

    const { DesktopMacroStrip } = await import('../src/terminal/client/ShortcutDrawers.tsx')
    let switcherOpened = 0
    const mounted = await mountInHost(
      React.createElement(DesktopMacroStrip, {
        activePresetId: 'shell',
        preferencesOverride: customPrefs,
        onSendSequence: (seq: string) => sent.push(seq),
        onInsertToSendBox: (text: string) => inserted.push(text),
        onOpenProcessSwitcher: () => {
          switcherOpened += 1
        },
        onUnpin: () => {
          unpinned += 1
        },
      }),
      harness,
    )
    try {
      const strip = mounted.container.querySelector('[data-testid="terminal-desktop-macro-strip"]')
      assert.ok(strip !== null)
      const scopeChip = strip.querySelector<HTMLButtonElement>('[data-testid="terminal-macro-strip-scope-chip"]')
      assert.ok(scopeChip !== null && (scopeChip.textContent ?? '').includes('shell'))
      await act(async () => {
        scopeChip.click()
      })
      assert.equal(switcherOpened, 1)

      const chips = [...strip.querySelectorAll<HTMLButtonElement>('.term-desktop-macro-chip')]
      // Strip strictly shows active process ('shell') + common ('Esc'), hiding unrelated 'agy' shortcut
      assert.equal(chips.length, 2)
      assert.ok((chips[0]!.textContent ?? '').includes('Git Status'))
      assert.ok((chips[1]!.textContent ?? '').includes('Esc'))

      // Clicking sendbox-target macro calls onInsertToSendBox without firing directly to PTY
      await act(async () => {
        chips[0]!.click()
      })
      assert.deepEqual(inserted, ['git status'])
      assert.deepEqual(sent, [])

      // Clicking terminal-target common macro sends directly
      await act(async () => {
        chips[1]!.click()
      })
      assert.deepEqual(sent, ['\x1b'])

      // Unpin works
      const unpinBtn = strip.querySelector(
        '[data-testid="terminal-desktop-macro-strip-unpin"]',
      ) as HTMLButtonElement | null
      assert.ok(unpinBtn !== null)
      await act(async () => {
        unpinBtn.click()
      })
      assert.equal(unpinned, 1)
    } finally {
      await mounted.unmount()
    }
  })

  test('KeybindingManagerDrawer gates Reset Defaults with ConfirmDialog and SendBox supports ArrowUp/ArrowDown sent history recall', async () => {
    const savedCalls: unknown[] = []
    const harness = createHarness({
      locale: 'en',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PREFERENCES_DOC}`]: parsePreferencesDoc(undefined),
      },
      onAction: async (actionId, input) => {
        if (actionId === 'preferences_save') savedCalls.push(input)
        return { ok: true }
      },
    })

    // 1. TerminalShortcutsDrawer (macros tab) Reset Defaults requires confirmation
    const kbMounted = await mountInHost(
      React.createElement(TerminalShortcutsDrawer, {
        open: true,
        inline: true,
        initialTab: 'macros',
        onClose: () => {},
      }),
      harness,
    )
    try {
      const resetBtn = kbMounted.container.querySelector(
        '[data-testid="terminal-kb-reset-defaults"]',
      ) as HTMLButtonElement | null
      assert.ok(resetBtn !== null)
      await act(async () => {
        resetBtn.click()
      })
      assert.equal(savedCalls.length, 0, 'Reset Defaults must NOT overwrite without confirmation')
      const confirmBtn = [
        ...kbMounted.container.querySelectorAll<HTMLButtonElement>('button'),
      ].find((b) => b.textContent?.trim() === 'Reset Defaults' && b.className.includes('danger'))
      assert.ok(confirmBtn !== undefined)
      await act(async () => {
        confirmBtn.click()
      })
      assert.equal(savedCalls.length, 1)
    } finally {
      await kbMounted.unmount()
    }

    // 2. SendBox ArrowUp/ArrowDown recalls sent history and restores unsent draft
    const sent: string[] = []
    const sbMounted = await mountInHost(
      React.createElement(SendBox, {
        mode: 'desktop',
        onSendSequence: (seq: string) => sent.push(seq),
      }),
      harness,
    )
    try {
      const ta = sbMounted.container.querySelector(
        '[data-testid="terminal-sendbox-input"]',
      ) as HTMLTextAreaElement | null
      assert.ok(ta !== null)
      await act(async () => {
        setNativeControlValue(ta, 'pnpm test:unit')
      })
      await act(async () => {
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        await new Promise((r) => setTimeout(r, 60))
      })
      assert.equal(ta.value, '')
      // Type an unsent draft, then press ArrowUp to recall history, then ArrowDown to restore draft
      await act(async () => {
        setNativeControlValue(ta, 'draft-wip')
        ta.setSelectionRange(0, 0)
      })
      await act(async () => {
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
      })
      assert.equal(ta.value, 'pnpm test:unit')
      await act(async () => {
        ta.setSelectionRange(ta.value.length, ta.value.length)
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      assert.equal(ta.value, 'draft-wip')
    } finally {
      await sbMounted.unmount()
    }
  })

  test('KeybindingManagerDrawer and MobileToolbarManagerDrawer create, delete, reorder, and save via preferences_save', async () => {
    const harness = createHarness({
      locale: 'en',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PREFERENCES_DOC}`]: parsePreferencesDoc(undefined),
      },
    })

    // 1. TerminalShortcutsDrawer (macros tab): create new macro via template + icon + save
    const kbMounted = await mountInHost(
      React.createElement(TerminalShortcutsDrawer, {
        open: true,
        inline: true,
        initialTab: 'macros',
        onClose: () => {},
      }),
      harness,
    )

    try {
      const drawer = kbMounted.container.querySelector(
        '[data-testid="terminal-keybinding-manager-drawer"]',
      )
      assert.ok(drawer !== null)
      assert.equal(EMOJI_RE.test(drawer.textContent ?? ''), false)
      assert.ok(kbMounted.container.querySelector('select') === null)
      assert.ok(kbMounted.container.querySelector('input[type="search"]') === null)

      const newBtn = [...kbMounted.container.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('New Macro'),
      ) as HTMLButtonElement | undefined
      assert.ok(newBtn !== undefined)
      await act(async () => {
        newBtn.click()
      })

      // Click Ctrl+C quick template, edit label, pin to mobile keybar, and Save (atomic dual-field save!)
      const tplBtn = [...kbMounted.container.querySelectorAll('button')].find(
        (b) => (b.textContent ?? '').trim() === 'Ctrl+C',
      ) as HTMLButtonElement | undefined
      assert.ok(tplBtn !== undefined)
      await act(async () => {
        tplBtn.click()
      })
      const labelInput = kbMounted.container.querySelector(
        '[data-testid="terminal-kb-label-input"]',
      ) as HTMLInputElement | null
      assert.ok(labelInput !== null)
      await act(async () => {
        setNativeControlValue(labelInput, 'Interrupt Now')
      })
      const pinMobileSwitch = kbMounted.container.querySelector(
        'button[role="switch"][aria-label="Pin to mobile keybar"]',
      ) as HTMLButtonElement | null
      assert.ok(pinMobileSwitch !== null)
      await act(async () => {
        pinMobileSwitch.click()
      })
      const saveBtn = kbMounted.container.querySelector(
        '[data-testid="terminal-kb-save-btn"]',
      ) as HTMLButtonElement | null
      assert.ok(saveBtn !== null)
      await act(async () => {
        saveBtn.click()
      })

      const saveCalls = harness.actionCalls.filter((c) => c.actionId === 'preferences_save')
      assert.equal(saveCalls.length, 1)
      const savePayload = saveCalls[0]!.input as {
        keybindings: Array<{ id: string; label: string }>
        mobileToolbarIds?: string[]
      }
      const created = savePayload.keybindings.find((item) => item.label === 'Interrupt Now')
      assert.ok(created !== undefined)
      assert.ok(savePayload.mobileToolbarIds?.includes(`kb:${created.id}`))
    } finally {
      await kbMounted.unmount()
    }

    // 2. TerminalShortcutsDrawer (keybar tab): toggle item, reorder, and save
    let closedToolbar = 0
    const tbMounted = await mountInHost(
      React.createElement(TerminalShortcutsDrawer, {
        open: true,
        inline: true,
        initialTab: 'keybar',
        onClose: () => {
          closedToolbar += 1
        },
      }),
      harness,
    )

    try {
      const tbDrawer = tbMounted.container.querySelector(
        '[data-testid="terminal-toolbar-manager-drawer"]',
      )
      assert.ok(tbDrawer !== null)
      assert.equal(EMOJI_RE.test(tbDrawer.textContent ?? ''), false)

      // Toggle `ctrl-l` (`^L`) into toolbar
      const ctrlLChip = [...tbDrawer.querySelectorAll('button.helmx-toggle-chip')].find(
        (b) => (b.textContent ?? '').trim() === '^L',
      ) as HTMLButtonElement | undefined
      assert.ok(ctrlLChip !== undefined)
      await act(async () => {
        ctrlLChip.click()
      })

      // Save
      const saveBtn = [...tbMounted.container.querySelectorAll('button')].find(
        (b) => (b.textContent ?? '').trim() === 'Save',
      ) as HTMLButtonElement | undefined
      assert.ok(saveBtn !== undefined)
      await act(async () => {
        saveBtn.click()
      })
      assert.equal(closedToolbar, 1)
      const tbSave = harness.actionCalls
        .filter((c) => c.actionId === 'preferences_save')
        .at(-1)
      assert.ok(tbSave !== undefined)
      const savedIds = (tbSave.input as { mobileToolbarIds: string[] }).mobileToolbarIds
      assert.ok(savedIds.includes('ctrl-l'))
    } finally {
      await tbMounted.unmount()
    }
  })

  test('formatKeybindingStepsSummary coalesces adjacent text, detects redundant summaries, and all shortcut surfaces avoid horizontal overflow', async () => {
    // 1. Coalescing adjacent text steps & lone whitespace handling
    assert.equal(
      formatKeybindingStepsSummary([
        { kind: 'text', value: '/' },
        { kind: 'text', value: 'm' },
        { kind: 'text', value: 'o' },
        { kind: 'text', value: 'd' },
        { kind: 'text', value: 'e' },
        { kind: 'text', value: 'l' },
        { kind: 'key', value: 'Enter' },
      ]),
      '/model → ↵',
    )
    assert.equal(
      formatKeybindingStepsSummary([
        { kind: 'text', value: '/model' },
        { kind: 'text', value: ' ' },
        { kind: 'text', value: 'c' },
        { kind: 'key', value: 'Down' },
        { kind: 'key', value: 'Enter' },
        { kind: 'text', value: '你来review上面的方案' },
        { kind: 'key', value: 'Enter' },
      ]),
      '/model c → ↓ → ↵ → 你来review上面的方案 → ↵',
    )
    assert.equal(formatKeybindingStepsSummary([{ kind: 'text', value: ' ' }]), 'Space')
    assert.equal(formatKeybindingStepsSummary([]), '')

    // 2. Redundancy & compact Kbd classification
    assert.equal(isShortcutSummaryRedundant('/RESUME', '/resume'), true)
    assert.equal(isShortcutSummaryRedundant('/new', '/new'), true)
    assert.equal(isShortcutSummaryRedundant('Any', '   '), true)
    assert.equal(isShortcutSummaryRedundant('RE', '/model c → ↓ → ↵'), false)

    assert.equal(isCompactShortcutKbd([{ kind: 'key', value: 'C-l' }], 'Ctrl+L'), true)
    assert.equal(isCompactShortcutKbd([{ kind: 'key', value: 'Enter' }], '↵'), true)
    assert.equal(isCompactShortcutKbd([{ kind: 'text', value: 'yes' }], 'yes'), true)
    assert.equal(isCompactShortcutKbd([{ kind: 'text', value: '/compact' }], '/compact'), false)
    assert.equal(
      isCompactShortcutKbd(
        [
          { kind: 'text', value: 'y' },
          { kind: 'key', value: 'Enter' },
        ],
        'y → ↵',
      ),
      false,
    )

    const longMacro = {
      id: 'kb-long-review',
      label: 'RE',
      icon: 'sparkles',
      showInDesktop: true,
      steps: [
        { kind: 'text' as const, value: '/model' },
        { kind: 'text' as const, value: ' ' },
        { kind: 'text' as const, value: 'c' },
        { kind: 'key' as const, value: 'Down' },
        { kind: 'key' as const, value: 'Enter' },
        { kind: 'text' as const, value: '你来review上面的方案并给出详细修改建议' },
        { kind: 'key' as const, value: 'Enter' },
      ],
    }
    const redundantMacro = {
      id: 'kb-resume',
      label: '/RESUME',
      icon: 'play',
      showInDesktop: true,
      steps: [{ kind: 'text' as const, value: '/resume' }],
    }
    const compactCombo = {
      id: 'kb-ctrl-l',
      label: 'CTRL + L',
      icon: 'zap',
      showInDesktop: true,
      steps: [{ kind: 'key' as const, value: 'C-l' }],
    }
    const customPrefs = {
      keybindings: [longMacro, redundantMacro, compactCombo],
      mobileToolbarIds: ['kb:kb-long-review', 'kb:kb-resume', 'kb:kb-ctrl-l'],
      updatedAt: 1,
    }
    const harness = createHarness({
      locale: 'zh-CN',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PREFERENCES_DOC}`]: customPrefs,
      },
    })

    // 3. MobileShortcutDeck: no <Kbd> for long macros or redundant single-text; <Kbd> only for compact non-redundant combos
    const deckMounted = await mountInHost(
      React.createElement(MobileShortcutDeck, {
        keybindings: customPrefs.keybindings,
        runningId: null,
        onRunKeybinding: () => {},
        onClose: () => {},
      }),
      harness,
    )
    try {
      const longItem = deckMounted.container.querySelector(
        '[data-testid="terminal-shortcut-deck-item-kb-long-review"]',
      ) as HTMLButtonElement | null
      const redundantItem = deckMounted.container.querySelector(
        '[data-testid="terminal-shortcut-deck-item-kb-resume"]',
      ) as HTMLButtonElement | null
      const compactItem = deckMounted.container.querySelector(
        '[data-testid="terminal-shortcut-deck-item-kb-ctrl-l"]',
      ) as HTMLButtonElement | null
      assert.ok(longItem !== null)
      assert.ok(redundantItem !== null)
      assert.ok(compactItem !== null)

      assert.ok(longItem.querySelector('kbd') === null)
      assert.equal(
        longItem.getAttribute('title'),
        'RE — /model c → ↓ → ↵ → 你来review上面的方案并给出详细修改建议 → ↵',
      )

      assert.ok(redundantItem.querySelector('kbd') === null)
      assert.equal(redundantItem.getAttribute('title'), '/RESUME')

      const compactKbd = compactItem.querySelector('kbd')
      assert.ok(compactKbd !== null)
      assert.equal(compactKbd.textContent, 'Ctrl+L')
      assert.equal(compactItem.getAttribute('title'), 'CTRL + L — Ctrl+L')
    } finally {
      await deckMounted.unmount()
    }

    // 4. DesktopShortcutPopover (open popover): long macro uses .popover-item-meta (no <Kbd>),
    //    redundant omits meta & <Kbd>, short key combo uses trailing <Kbd>
    const popMounted = await mountInHost(
      React.createElement(DesktopShortcutPopover, {
        open: true,
        onSendSequence: () => {},
        preferencesOverride: customPrefs,
      }),
      harness,
    )
    try {
      const panel = document.body.querySelector(
        '[data-testid="terminal-desktop-shortcut-popover"]',
      )
      assert.ok(panel !== null)
      const items = [...panel.querySelectorAll('.term-shortcut-popover-list button.popover-item')]
      assert.equal(items.length, 3)

      const longPop = items[0]!
      const redundantPop = items[1]!
      const compactPop = items[2]!

      assert.ok(longPop.querySelector('kbd') === null)
      const longMeta = longPop.querySelector('.popover-item-meta')
      assert.ok(longMeta !== null)
      assert.equal(
        longMeta.textContent,
        '/model c → ↓ → ↵ → 你来review上面的方案并给出详细修改建议 → ↵',
      )
      assert.equal(
        longPop.getAttribute('title'),
        'RE — /model c → ↓ → ↵ → 你来review上面的方案并给出详细修改建议 → ↵',
      )

      assert.ok(redundantPop.querySelector('kbd') === null)
      assert.ok(redundantPop.querySelector('.popover-item-meta') === null)
      assert.equal(redundantPop.getAttribute('title'), '/RESUME')

      assert.ok(compactPop.querySelector('.popover-item-meta') === null)
      const compactPopKbd = compactPop.querySelector('.popover-item-trailing kbd')
      assert.ok(compactPopKbd !== null)
      assert.equal(compactPopKbd.textContent, 'Ctrl+L')
      assert.equal(compactPop.getAttribute('title'), 'CTRL + L — Ctrl+L')
    } finally {
      await popMounted.unmount()
    }

    // 5. TerminalShortcutsDrawer (macros tab): .term-kb-summary for long macros, .term-kb-step-chip-label & .term-kb-step-bar-label in editor
    const mgrMounted = await mountInHost(
      React.createElement(TerminalShortcutsDrawer, {
        open: true,
        inline: true,
        initialTab: 'macros',
        onClose: () => {},
        preferencesOverride: customPrefs,
      }),
      harness,
    )
    try {
      const drawer = mgrMounted.container.querySelector(
        '[data-testid="terminal-keybinding-manager-drawer"]',
      )
      assert.ok(drawer !== null)

      const rows = [...drawer.querySelectorAll('.helmx-list-row')]
      assert.equal(rows.length, 3)

      // Long macro row: uses .term-kb-summary, not <Kbd>
      assert.ok(rows[0]!.querySelector('kbd') === null)
      const longSummaryEl = rows[0]!.querySelector('.term-kb-summary')
      assert.ok(longSummaryEl !== null)
      assert.equal(
        longSummaryEl.textContent,
        '/model c → ↓ → ↵ → 你来review上面的方案并给出详细修改建议 → ↵',
      )

      // Redundant row: omits both <Kbd> and .term-kb-summary
      assert.ok(rows[1]!.querySelector('kbd') === null)
      assert.ok(rows[1]!.querySelector('.term-kb-summary') === null)

      // Compact combo row: renders <Kbd>
      const rowKbd = rows[2]!.querySelector('kbd')
      assert.ok(rowKbd !== null)
      assert.equal(rowKbd.textContent, 'Ctrl+L')

      // Click row surface on long macro -> opens multi-step editor; verify timeline chip label & selected step bar + inline edit
      const rowTrigger = rows[0]!.querySelector('button.helmx-list-row-trigger') as HTMLButtonElement | null
      assert.ok(rowTrigger !== null)
      await act(async () => {
        rowTrigger.click()
      })

      const timeline = drawer.querySelector('[data-testid="terminal-kb-timeline"]')
      assert.ok(timeline !== null)
      const chips = [...timeline.querySelectorAll('button.term-kb-step-chip')]
      assert.equal(chips.length, longMacro.steps.length)
      const longTextChip = chips[5]!
      const chipLabel = longTextChip.querySelector('.term-kb-step-chip-label')
      assert.ok(chipLabel !== null)
      assert.equal(longTextChip.getAttribute('title'), '你来review上面的方案并给出详细修改建议')

      // Select long step -> verify .term-kb-step-bar-label & inline value editor
      await act(async () => {
        longTextChip.click()
      })
      const barLabel = drawer.querySelector('.term-kb-step-bar .term-kb-step-bar-label')
      assert.ok(barLabel !== null)
      assert.ok((barLabel.textContent ?? '').startsWith('#6 · '))
      assert.equal(
        barLabel.getAttribute('title'),
        '#6 · 你来review上面的方案并给出详细修改建议',
      )
      const stepEditInput = drawer.querySelector(
        'input[aria-label="修改步骤内容"]',
      ) as HTMLInputElement | null
      assert.ok(stepEditInput !== null)
      assert.equal(stepEditInput.value, '你来review上面的方案并给出详细修改建议')
    } finally {
      await mgrMounted.unmount()
    }

    // 6. TerminalShortcutsDrawer (keybar tab): WYSIWYG wrapping keycap preview tray with zero raw code IDs
    const tbMgrMounted = await mountInHost(
      React.createElement(TerminalShortcutsDrawer, {
        open: true,
        inline: true,
        initialTab: 'keybar',
        onClose: () => {},
        preferencesOverride: customPrefs,
      }),
      harness,
    )
    try {
      const tbDrawer = tbMgrMounted.container.querySelector(
        '[data-testid="terminal-toolbar-manager-drawer"]',
      )
      assert.ok(tbDrawer !== null)
      const previewCaps = [...tbDrawer.querySelectorAll('[data-testid^="terminal-keybar-preview-item-"]')]
      assert.equal(previewCaps.length, 3)
      assert.equal(previewCaps[0]?.getAttribute('title'), 'RE')
      assert.equal(previewCaps[1]?.getAttribute('title'), '/RESUME')
      assert.equal(previewCaps[2]?.getAttribute('title'), 'CTRL + L')

      // Tapping a preview cap reveals the selected-item move/remove bar
      await act(async () => {
        ;(previewCaps[1] as HTMLButtonElement).click()
      })
      const selectedBar = tbDrawer.querySelector('[data-testid="terminal-keybar-selected-bar"]')
      assert.ok(selectedBar !== null)
      assert.ok((selectedBar.textContent ?? '').includes('/RESUME'))

      // Human-readable localized library labels (never leaks raw code IDs like `sendbox` or `arrow-up`)
      assert.equal((tbDrawer.textContent ?? '').includes('arrow-up'), false)
      assert.equal((tbDrawer.textContent ?? '').includes('sendbox'), false)

      // Custom macro chip sets title tooltip
      const macroChip = [...tbDrawer.querySelectorAll('button.helmx-toggle-chip')].find(
        (b) => b.getAttribute('title') === '/RESUME',
      )
      assert.ok(macroChip !== undefined)
    } finally {
      await tbMgrMounted.unmount()
    }
  })

  test('MobileShortcutDeck auto-closes by default, keeps multi-step macros running, and respects persisted Pin toggle', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    const sent: string[] = []
    const prefs = {
      ...parsePreferencesDoc(undefined),
      mobileToolbarIds: ['shortcuts', 'kb:kb-shift-tab', 'ctrl-c'],
    }

    const waitForCondition = async (predicate: () => boolean, timeoutMs = 3_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs
      while (!predicate()) {
        if (Date.now() > deadline) {
          throw new Error('Timed out waiting for condition')
        }
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 15))
        })
      }
    }

    const mounted = await mountInHost(
      React.createElement(MobileControls, {
        terminalId: 'term-pin-test',
        onSendSequence: (seq) => sent.push(seq),
        preferences: prefs,
      }),
      harness,
    )

    try {
      const root = mounted.container.querySelector('[data-testid="terminal-mobile-controls"]')!
      const shortcutsToggle = root.querySelector(
        '[data-testid="terminal-keybar-shortcuts-toggle"]',
      ) as HTMLButtonElement

      // 1. Open deck (default unpinned) -> clicking multi-step macro (`kb-yes-enter`) auto-closes immediately
      // while the runner finishes all steps in the background and marks the keybar toggle as running.
      await act(async () => {
        shortcutsToggle.click()
      })
      assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')
      const pinBtn = root.querySelector(
        '[data-testid="terminal-shortcut-deck-pin"]',
      ) as HTMLButtonElement | null
      assert.ok(pinBtn !== null)
      assert.equal(pinBtn.getAttribute('aria-pressed'), 'false')
      assert.equal(EMOJI_RE.test(pinBtn.getAttribute('aria-label') ?? ''), false)

      const yesEnterBtn = root.querySelector(
        '[data-testid="terminal-shortcut-deck-item-kb-yes-enter"]',
      ) as HTMLButtonElement | null
      assert.ok(yesEnterBtn !== null)
      await act(async () => {
        yesEnterBtn.click()
      })
      assert.equal(root.getAttribute('data-active-panel'), 'sendbox')
      assert.ok(mounted.container.querySelector('[data-testid="terminal-mobile-shortcut-deck"]') === null)
      assert.ok(
        document.activeElement !== mounted.container.querySelector('[data-testid="terminal-sendbox-input"]'),
        'auto-closing deck after running shortcut must restore SendBox without focusing',
      )
      assert.equal(shortcutsToggle.getAttribute('data-running'), 'true')

      await waitForCondition(() => sent.length >= 2 && shortcutsToggle.getAttribute('data-running') === null)
      assert.deepEqual(sent, ['y', '\r'])
      sent.length = 0

      // 2. Re-open deck and toggle Pin on -> subsequent clicks keep deck open for repeated taps
      await act(async () => {
        shortcutsToggle.click()
      })
      const pinBtn2 = root.querySelector(
        '[data-testid="terminal-shortcut-deck-pin"]',
      ) as HTMLButtonElement
      await act(async () => {
        pinBtn2.click()
      })
      assert.equal(pinBtn2.getAttribute('aria-pressed'), 'true')

      const shiftTabDeckBtn = root.querySelector(
        '[data-testid="terminal-shortcut-deck-item-kb-shift-tab"]',
      ) as HTMLButtonElement
      const escDeckBtn = root.querySelector(
        '[data-testid="terminal-shortcut-deck-item-kb-esc"]',
      ) as HTMLButtonElement
      await act(async () => {
        shiftTabDeckBtn.click()
        escDeckBtn.click()
      })
      assert.deepEqual(sent, ['\x1b[Z', '\x1b'])
      assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')
      sent.length = 0

      // 3. Tapping a macro button pinned directly on the keybar does not close the deck even when unpinned
      await act(async () => {
        pinBtn2.click()
      })
      assert.equal(pinBtn2.getAttribute('aria-pressed'), 'false')
      const keybarMacroBtn = root.querySelector(
        '[data-testid="terminal-keybar-kb-kb-shift-tab"]',
      ) as HTMLButtonElement
      await act(async () => {
        keybarMacroBtn.click()
      })
      assert.deepEqual(sent, ['\x1b[Z'])
      assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')
      sent.length = 0

      // Re-enable pin to verify persistence across remount
      await act(async () => {
        pinBtn2.click()
      })
      assert.equal(pinBtn2.getAttribute('aria-pressed'), 'true')
    } finally {
      await mounted.unmount()
    }

    // 4. Remount with the same UiStateStore -> transient deck starts closed (restoring SendBox),
    //    and re-opening deck proves Pin preference stayed persisted as true
    const remounted = await mountInHost(
      React.createElement(MobileControls, {
        terminalId: 'term-pin-test',
        onSendSequence: (seq) => sent.push(seq),
        preferences: prefs,
      }),
      harness,
    )
    try {
      const root = remounted.container.querySelector('[data-testid="terminal-mobile-controls"]')!
      assert.equal(root.getAttribute('data-active-panel'), 'sendbox')
      const reopenToggle = root.querySelector(
        '[data-testid="terminal-keybar-shortcuts-toggle"]',
      ) as HTMLButtonElement
      await act(async () => {
        reopenToggle.click()
      })
      const pinBtn = root.querySelector(
        '[data-testid="terminal-shortcut-deck-pin"]',
      ) as HTMLButtonElement | null
      assert.ok(pinBtn !== null)
      assert.equal(pinBtn.getAttribute('aria-pressed'), 'true')

      const shiftTabDeckBtn = root.querySelector(
        '[data-testid="terminal-shortcut-deck-item-kb-shift-tab"]',
      ) as HTMLButtonElement
      await act(async () => {
        shiftTabDeckBtn.click()
      })
      assert.deepEqual(sent, ['\x1b[Z'])
      assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')
    } finally {
      await remounted.unmount()
    }
  })

  test('Intent-first macro helpers pass backend validation, MobileControls auto-collapses on OS keyboard, and TerminalShortcutsDrawer supports lossless mode promotion & back navigation', async () => {
    // 1. Pure helpers: Command, Chord (named + multi-modifier CSI-u raw), and lossless inference
    const cmdExec = buildMacroStepsFromCommand({ text: '/review', dispatch: 'execute' })
    assert.equal(cmdExec.target, 'terminal')
    assert.equal(cmdExec.steps.length, 3)
    assert.equal(cmdExec.steps[0]?.kind, 'text')
    assert.equal(cmdExec.steps[2]?.value, 'Enter')

    const cmdSendBox = buildMacroStepsFromCommand({ text: 'explain ', dispatch: 'sendbox' })
    assert.equal(cmdSendBox.target, 'sendbox')
    assert.deepEqual(cmdSendBox.steps, [{ kind: 'text', value: 'explain ' }])

    const chordShiftTab = buildMacroStepsFromChord({ ctrl: false, alt: false, shift: true, key: 'Tab' })
    assert.deepEqual(chordShiftTab, [{ kind: 'key', value: 'BTab' }])

    const chordCtrlB = buildMacroStepsFromChord({ ctrl: true, alt: false, shift: false, key: 'b' })
    assert.deepEqual(chordCtrlB, [{ kind: 'key', value: 'C-b' }])

    // Multi-modifier chord not in ALLOWED_NAMED_KEYS encodes safely to `raw` and passes backend validation!
    const chordCtrlAltA = buildMacroStepsFromChord({ ctrl: true, alt: true, shift: false, key: 'a' })
    const chordShiftEnter = buildMacroStepsFromChord({ ctrl: false, alt: false, shift: true, key: 'Enter' })
    assert.equal(chordCtrlAltA[0]?.kind, 'raw')
    assert.equal(chordShiftEnter[0]?.kind, 'raw')
    const validated = validateKeybindingsList([
      { id: 'kb-test-1', label: 'Review', steps: cmdExec.steps },
      { id: 'kb-test-2', label: 'Ctrl+Alt+A', steps: chordCtrlAltA },
      { id: 'kb-test-3', label: 'Shift+Enter', steps: chordShiftEnter },
    ])
    assert.equal(validated.length, 3)

    const inferredCmd = inferMacroEditorDraft({ steps: cmdExec.steps, target: 'terminal' })
    assert.equal(inferredCmd.mode, 'command')
    assert.equal(inferredCmd.command.text, '/review')
    assert.equal(inferredCmd.command.dispatch, 'execute')

    const inferredChord = inferMacroEditorDraft({ steps: chordCtrlB })
    assert.equal(inferredChord.mode, 'chord')
    assert.deepEqual(inferredChord.chord, { ctrl: true, alt: false, shift: false, key: 'b' })

    assert.equal(
      suggestMacroLabel('command', { text: '/review\nline2', dispatch: 'execute' }, { ctrl: false, alt: false, shift: false, key: '' }, []),
      '/review',
    )

    // 2. MobileControls preserves user's expanded keybar & toggle even when OS keyboard is open
    //    so Ctrl/Alt/Shift in row 2 remain reachable for temporary chords (e.g. Alt + M).
    const kbHarness = createHarness({ locale: 'zh-CN' })
    const osKbMounted = await mountInHost(
      React.createElement(MobileControls, {
        terminalId: 'term-oskb',
        osKeyboardOpen: true,
        onSendSequence: () => {},
      }),
      kbHarness,
    )
    try {
      const root = osKbMounted.container.querySelector('[data-testid="terminal-mobile-controls"]')!
      assert.equal(root.getAttribute('data-expanded'), 'true')
      assert.ok(
        root.querySelector('[data-testid="terminal-mobile-keybar-keys"]')?.classList.contains('term-mobile-keybar-keys--grid'),
      )
      assert.ok(root.querySelector('[data-testid="terminal-keybar-collapse-toggle"]') !== null)
      assert.ok(root.querySelector('[data-testid="terminal-keybar-alt"]') !== null)
      assert.ok(root.querySelector('[data-testid="terminal-keybar-ctrl"]') !== null)
    } finally {
      await osKbMounted.unmount()
    }

    // 3. Unified TerminalShortcutsDrawer: Command -> Multi-Step lossless promotion, Back button, and auto-suggested label
    const drawerHarness = createHarness({
      locale: 'zh-CN',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PREFERENCES_DOC}`]: parsePreferencesDoc(undefined),
      },
    })
    let drawerClosed = 0
    const drawerMounted = await mountInHost(
      React.createElement(TerminalShortcutsDrawer, {
        open: true,
        inline: true,
        initialTab: 'macros',
        onClose: () => {
          drawerClosed += 1
        },
      }),
      drawerHarness,
    )
    try {
      const newBtn = drawerMounted.container.querySelector(
        '[data-testid="terminal-kb-new-btn"]',
      ) as HTMLButtonElement | null
      assert.ok(newBtn !== null)
      await act(async () => {
        newBtn.click()
      })

      const cmdInput = drawerMounted.container.querySelector(
        '[data-testid="terminal-kb-command-input"]',
      ) as HTMLTextAreaElement | null
      assert.ok(cmdInput !== null)
      await act(async () => {
        setNativeControlValue(cmdInput, '/review')
      })

      // Auto-suggested label reflects command automatically
      const labelInput = drawerMounted.container.querySelector(
        '[data-testid="terminal-kb-label-input"]',
      ) as HTMLInputElement | null
      assert.ok(labelInput !== null)
      assert.equal(labelInput.value, '/review')

      // Promote Command -> Multi-Step losslessly (preserves `/review` -> 40ms -> ↵)
      const seqModeBtn = [...drawerMounted.container.querySelectorAll('button')].find(
        (b) => (b.textContent ?? '').trim() === '多步序列',
      ) as HTMLButtonElement | undefined
      assert.ok(seqModeBtn !== undefined)
      await act(async () => {
        seqModeBtn.click()
      })
      const timeline = drawerMounted.container.querySelector('[data-testid="terminal-kb-timeline"]')
      assert.ok(timeline !== null)
      assert.equal(timeline.querySelectorAll('button.term-kb-step-chip').length, 3)

      // Back button returns cleanly to macro list without closing the drawer
      const backBtn = drawerMounted.container.querySelector(
        '[data-testid="terminal-kb-back-btn"]',
      ) as HTMLButtonElement | null
      assert.ok(backBtn !== null)
      await act(async () => {
        backBtn.click()
      })
      assert.equal(drawerClosed, 0)
      assert.ok(drawerMounted.container.querySelector('[data-testid="terminal-kb-new-btn"]') !== null)

      // 4. Highlighted toggle chips never render redundant check/plus selection icons (Mobile Keybar tab)
      const keybarTabBtn = drawerMounted.container.querySelector(
        '[data-testid="terminal-shortcuts-tab-keybar"]',
      ) as HTMLButtonElement | null
      assert.ok(keybarTabBtn !== null)
      await act(async () => {
        keybarTabBtn.click()
      })
      const activeChips = drawerMounted.container.querySelectorAll('button.helmx-toggle-chip--selected')
      assert.ok(activeChips.length > 0, 'keybar library should show highlighted active chips')
      for (const chip of activeChips) {
        assert.ok(
          chip.querySelector('svg.lucide-check') === null,
          'highlighted built-in chip must not render a redundant checkmark icon',
        )
        assert.ok(
          chip.querySelector('svg.lucide-plus') === null,
          'highlighted chip must not render a redundant plus icon',
        )
      }
      // Tool chip keeps its own semantic icon even when selected; modifier & key chips render clean text only
      const quickInputChip = [...drawerMounted.container.querySelectorAll('button.helmx-toggle-chip')].find(
        (b) => (b.textContent ?? '').trim() === '快捷输入',
      ) as HTMLButtonElement | undefined
      assert.ok(quickInputChip !== undefined)
      assert.ok(quickInputChip.classList.contains('helmx-toggle-chip--selected'))
      assert.ok(quickInputChip.querySelector('svg.lucide-message-square') !== null)
      const altKeybarChip = [...drawerMounted.container.querySelectorAll('button.helmx-toggle-chip')].find(
        (b) => (b.textContent ?? '').trim() === 'Alt',
      ) as HTMLButtonElement | undefined
      assert.ok(altKeybarChip !== undefined)
      assert.ok(altKeybarChip.classList.contains('helmx-toggle-chip--selected'))
      assert.ok(altKeybarChip.querySelector('svg') === null)
    } finally {
      await drawerMounted.unmount()
    }
  })

  test('SendBox preserves draft per terminal across close/reopen, mode switch, reload flush, and consumes pendingInsert once', async () => {
    // 1. parsePersistedSendBoxDraft accepts strings (including multiline/empty) and rejects non-strings
    assert.equal(parsePersistedSendBoxDraft('hello\nworld'), 'hello\nworld')
    assert.equal(parsePersistedSendBoxDraft(''), '')
    assert.equal(parsePersistedSendBoxDraft(null), undefined)
    assert.equal(parsePersistedSendBoxDraft(42), undefined)
    assert.equal(parsePersistedSendBoxDraft(['a']), undefined)

    // Map-backed localStorage mock to verify real persistence + reload + clean removal on send/clear
    const rawStorage = new Map<string, string>()
    const mockLocalStorage: UiStateStorageLike = {
      get length() {
        return rawStorage.size
      },
      key: (i) => [...rawStorage.keys()][i] ?? null,
      getItem: (k) => rawStorage.get(k) ?? null,
      setItem: (k, v) => {
        rawStorage.set(k, v)
      },
      removeItem: (k) => {
        rawStorage.delete(k)
      },
    }

    const harness = createHarness({
      locale: 'zh-CN',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PREFERENCES_DOC}`]: parsePreferencesDoc({
          keybindings: [
            {
              id: 'kb-fill-draft',
              label: 'Fill Draft',
              target: 'sendbox',
              steps: [{ kind: 'text', value: ' --watch' }],
            },
          ],
          mobileToolbarIds: ['sendbox', 'kb:kb-fill-draft'],
        }),
      },
    })
    harness.uiStore = new UiStateStore({
      localStorage: mockLocalStorage,
      sessionStorage: null,
      autoBindUnload: false,
    })

    const sent: string[] = []

    // 2. Desktop SendBox preserves draft across unmount (close) -> remount (reopen) and places caret at end
    const firstMount = await mountInHost(
      React.createElement(SendBox, {
        terminalId: 'term-draft-a',
        mode: 'desktop',
        autoFocus: true,
        onSendSequence: (seq) => sent.push(seq),
      }),
      harness,
    )
    try {
      const ta = firstMount.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(ta !== null)
      await act(async () => {
        setNativeControlValue(ta, 'pnpm test:unit\n# line 2')
      })
      assert.equal(ta.value, 'pnpm test:unit\n# line 2')
    } finally {
      await firstMount.unmount()
    }

    // Reopen SendBox on the same terminal -> draft restored + caret at end
    const reopenMount = await mountInHost(
      React.createElement(SendBox, {
        terminalId: 'term-draft-a',
        mode: 'desktop',
        autoFocus: true,
        onSendSequence: (seq) => sent.push(seq),
      }),
      harness,
    )
    try {
      const ta = reopenMount.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(ta !== null)
      assert.equal(ta.value, 'pnpm test:unit\n# line 2')
      assert.equal(ta.selectionStart, 'pnpm test:unit\n# line 2'.length)
      assert.equal(ta.selectionEnd, 'pnpm test:unit\n# line 2'.length)
    } finally {
      await reopenMount.unmount()
    }

    // 3. Another terminal has its own isolated empty draft
    const otherTerminalMount = await mountInHost(
      React.createElement(SendBox, {
        terminalId: 'term-draft-b',
        mode: 'desktop',
        onSendSequence: (seq) => sent.push(seq),
      }),
      harness,
    )
    try {
      const ta = otherTerminalMount.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(ta !== null)
      assert.equal(ta.value, '')
    } finally {
      await otherTerminalMount.unmount()
    }

    // 4. Flush debounced write & recreate UiStateStore (simulating page reload) -> draft survives reload
    harness.uiStore.flushAll()
    assert.ok(rawStorage.size > 0, 'flushed draft should be stored in localStorage')
    const reloadedHarness = createHarness({
      locale: 'zh-CN',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PREFERENCES_DOC}`]: parsePreferencesDoc({
          keybindings: [
            {
              id: 'kb-fill-draft',
              label: 'Fill Draft',
              target: 'sendbox',
              steps: [{ kind: 'text', value: ' --watch' }],
            },
          ],
          mobileToolbarIds: ['sendbox', 'kb:kb-fill-draft'],
        }),
      },
    })
    reloadedHarness.uiStore = new UiStateStore({
      localStorage: mockLocalStorage,
      sessionStorage: null,
      autoBindUnload: false,
    })

    // 5. MobileControls shares the same terminal draft across toggle off/on & macro insertion without replaying pendingInsert
    const mobileMount = await mountInHost(
      React.createElement(MobileControls, {
        terminalId: 'term-draft-a',
        visibility: 'show',
        onSendSequence: (seq) => sent.push(seq),
      }),
      reloadedHarness,
    )
    try {
      const toggleSendBoxBtn = [...mobileMount.container.querySelectorAll('button')].find(
        (b) => b.getAttribute('aria-label') === '快捷输入',
      )
      assert.ok(toggleSendBoxBtn !== undefined)

      // Mobile SendBox opens by default on mount -> reloaded draft is already there without focusing
      const ta1 = mobileMount.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(ta1 !== null)
      assert.equal(ta1.value, 'pnpm test:unit\n# line 2')
      assert.ok(document.activeElement !== ta1)

      // Edit to single-line command, close SendBox, reopen SendBox -> preserved
      await act(async () => {
        setNativeControlValue(ta1, 'pnpm vitest')
      })
      await act(async () => {
        toggleSendBoxBtn.click()
      })
      assert.ok(mobileMount.container.querySelector('[data-testid="terminal-sendbox-input"]') === null)
      await act(async () => {
        toggleSendBoxBtn.click()
      })
      const ta2 = mobileMount.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(ta2 !== null)
      assert.equal(ta2.value, 'pnpm vitest')

      // Trigger sendbox-target macro -> appends once; closing & reopening must NOT replay the macro
      const macroBtn = [...mobileMount.container.querySelectorAll('button')].find(
        (b) => (b.textContent ?? '').trim() === 'Fill Draft',
      )
      assert.ok(macroBtn !== undefined)
      await act(async () => {
        macroBtn.click()
      })
      assert.equal(ta2.value, 'pnpm vitest --watch')

      await act(async () => {
        toggleSendBoxBtn.click()
      })
      assert.ok(mobileMount.container.querySelector('[data-testid="terminal-sendbox-input"]') === null)
      await act(async () => {
        toggleSendBoxBtn.click()
      })
      const ta3 = mobileMount.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(ta3 !== null)
      assert.equal(ta3.value, 'pnpm vitest --watch')

      // Sending clears the draft and removes the persisted draft key from localStorage
      await act(async () => {
        ta3.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        await new Promise((r) => setTimeout(r, 60))
      })
      assert.equal(ta3.value, '')
      assert.equal(
        [...rawStorage.keys()].some((k) => k.includes('sendbox-draft')),
        false,
        'sending clears persisted draft key from localStorage',
      )
    } finally {
      await mobileMount.unmount()
      harness.uiStore.dispose()
      reloadedHarness.uiStore.dispose()
    }
  })

  test('extractSlashShortcutContext and filterSlashKeybindings enforce leading-only trigger, label-only ranking, preset grouping, and mode visibility', () => {
    assert.deepEqual(extractSlashShortcutContext('/'), { query: '' })
    assert.deepEqual(extractSlashShortcutContext('/com'), { query: 'com' })
    assert.deepEqual(extractSlashShortcutContext('/compact'), { query: 'compact' })
    assert.deepEqual(extractSlashShortcutContext('/代码审查'), { query: '代码审查' })

    // Paths, spaces, newlines, and mid-draft tokens never trigger
    assert.equal(extractSlashShortcutContext(''), null)
    assert.equal(extractSlashShortcutContext('/usr/local'), null)
    assert.equal(extractSlashShortcutContext('/compact focus'), null)
    assert.equal(extractSlashShortcutContext('cd /tmp'), null)
    assert.equal(extractSlashShortcutContext(' /'), null)
    assert.equal(extractSlashShortcutContext('/a\nb'), null)
    assert.equal(extractSlashShortcutContext('@src/index.ts'), null)

    const sampleBindings = [
      {
        id: 'custom-1733812345',
        label: '代码审查',
        icon: 'sparkles',
        target: 'sendbox' as const,
        steps: [{ kind: 'text' as const, value: '请检查 model 层和 status 状态机与 git diff' }],
        showInDesktop: true,
      },
      {
        id: 'kb-shift-tab',
        label: 'Shift+Tab',
        icon: 'zap',
        steps: [{ kind: 'key' as const, value: 'BTab' }],
        showInDesktop: true,
      },
      {
        id: 'kb-compact',
        label: '/compact',
        icon: 'sparkles',
        steps: [
          { kind: 'text' as const, value: '/compact' },
          { kind: 'delay' as const, value: '40', delayMs: 40 },
          { kind: 'key' as const, value: 'Enter' },
        ],
        showInDesktop: true,
        processes: ['claude'],
      },
      {
        id: 'kb-codex-check',
        label: 'check-comp',
        icon: 'code',
        steps: [{ kind: 'text' as const, value: 'check' }],
        showInDesktop: true,
        processes: ['codex'],
      },
      {
        id: 'kb-comp-exact',
        label: 'comp',
        icon: 'check',
        steps: [{ kind: 'text' as const, value: 'comp' }],
        showInDesktop: true,
      },
      {
        id: 'kb-enter',
        label: 'Enter',
        icon: 'corner-down-left',
        steps: [{ kind: 'key' as const, value: 'Enter' }],
        showInDesktop: false,
      },
    ]

    // Desktop hides showInDesktop: false; empty query hides unrelated processes; mobile keeps showInDesktop=false
    const desktopAll = filterSlashKeybindings(sampleBindings, '', { mode: 'desktop', activePresetId: 'claude' })
    assert.equal(desktopAll.flat.some((kb) => kb.id === 'kb-enter'), false)
    assert.equal(desktopAll.hasScoped, true)
    assert.deepEqual(desktopAll.others, [], 'empty slash query keeps unrelated process shortcuts hidden')
    assert.equal(desktopAll.flat.some((kb) => kb.id === 'kb-codex-check'), false)

    const mobileAll = filterSlashKeybindings(sampleBindings, '', { mode: 'mobile', activePresetId: 'claude' })
    assert.equal(mobileAll.flat.some((kb) => kb.id === 'kb-enter'), true)

    // Strictly label-only: never matches internal IDs, delay values, or long prompt steps text
    assert.equal(filterSlashKeybindings(sampleBindings, 'custom', { mode: 'desktop' }).flat.length, 0)
    assert.equal(filterSlashKeybindings(sampleBindings, '1733', { mode: 'desktop' }).flat.length, 0)
    assert.equal(filterSlashKeybindings(sampleBindings, '40ms', { mode: 'desktop' }).flat.length, 0)
    assert.equal(filterSlashKeybindings(sampleBindings, 'model', { mode: 'desktop' }).flat.length, 0)
    assert.equal(filterSlashKeybindings(sampleBindings, 'status', { mode: 'desktop' }).flat.length, 0)
    assert.equal(filterSlashKeybindings(sampleBindings, 'diff', { mode: 'desktop' }).flat.length, 0)

    // Exact > Prefix > Substring ranking inside each preset section
    const compMatches = filterSlashKeybindings(sampleBindings, 'comp', { mode: 'desktop', activePresetId: 'claude' })
    assert.deepEqual(compMatches.recommended.map((kb) => kb.id), ['kb-comp-exact', 'kb-compact'])
    assert.deepEqual(compMatches.others.map((kb) => kb.id), ['kb-codex-check'])
  })

  test('SendBox expands slotted sendbox snippets into shared TemplateSlotComposer via + menu and / completion, validates, dispatches, and supports edit-as-text', async () => {
    const sent: string[] = []
    let savedDraftText: string | null = null
    let openedManagerCount = 0
    const prefs: TerminalPreferencesDoc = {
      keybindings: [
        ...DEFAULT_AGENT_KEYBINDINGS,
        {
          id: 'kb-slot-diff',
          label: 'Diff Review',
          icon: 'sparkles',
          target: 'sendbox',
          showInDesktop: true,
          processes: ['claude'],
          steps: [
            {
              kind: 'text',
              value: 'Review {{branch:main|dev}} file {{target@file}} focus {{topic}}',
            },
          ],
        },
        {
          id: 'kb-plain-snippet',
          label: 'Git Status',
          icon: 'terminal',
          target: 'sendbox',
          showInDesktop: true,
          steps: [{ kind: 'text', value: 'git status -sb' }],
        },
      ],
      mobileToolbarIds: [...DEFAULT_MOBILE_TOOLBAR_IDS],
      updatedAt: 1,
    }

    const harness = createHarness({
      locale: 'zh-CN',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PREFERENCES_DOC}`]: prefs,
      },
    })

    const mounted = await mountInHost(
      React.createElement(SendBox, {
        mode: 'desktop',
        terminalId: 'term-slot-1',
        nodeId: 'local',
        activePresetId: 'claude',
        preferencesOverride: prefs,
        onSendSequence: (seq) => sent.push(seq),
        onOpenShortcutsManager: () => {
          openedManagerCount += 1
        },
        onSaveDraftAsMacro: (draft) => {
          savedDraftText = draft
        },
      }),
      harness,
    )

    try {
      // 1. Trigger via `/` completion -> opens shared compact TemplateSlotComposer
      const input = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(input !== null)
      await act(async () => {
        setNativeControlValue(input, '/Diff')
      })
      const slashOption = document.body.querySelector<HTMLButtonElement>(
        '[data-testid="terminal-sendbox-slash"] [role="option"]',
      )
      assert.ok(slashOption !== null, 'slotted sendbox shortcut appears in / completion')
      await act(async () => {
        slashOption.click()
      })

      const slotComposer = mounted.container.querySelector(
        '[data-testid="terminal-sendbox-template-slots"] [data-template-slot-composer="true"]',
      )
      assert.ok(slotComposer !== null, 'slotted snippet enters shared TemplateSlotComposer')
      assert.equal(slotComposer.getAttribute('data-compact'), 'true')
      assert.equal(mounted.container.querySelectorAll('select').length, 0, 'zero native <select>')
      assert.ok(slotComposer.querySelector('[data-slot-name="branch"][data-slot-kind="enum"]') !== null)
      assert.ok(slotComposer.querySelector('[data-slot-name="target"][data-slot-format="file"]') !== null)

      // 2. Clicking Send before filling required slots blocks dispatch and shows missing error
      const sendBtn = mounted.container.querySelector<HTMLButtonElement>(
        '[data-testid="terminal-sendbox-send"]',
      )
      assert.ok(sendBtn !== null && !sendBtn.disabled)
      await act(async () => {
        sendBtn.click()
        await new Promise((r) => setTimeout(r, 50))
      })
      assert.equal(sent.length, 0, 'missing required slot prevents sending')
      assert.ok((slotComposer.querySelector('.template-slot-error')?.textContent ?? '').includes('target'))

      // 3. Fill required slots and submit -> renders final text through bracketed paste + Enter
      const fileInput = slotComposer.querySelector<HTMLInputElement>('[data-slot-name="target"] input')
      const topicInput = slotComposer.querySelector<HTMLInputElement>('input[data-slot-name="topic"]')
      assert.ok(fileInput !== null && topicInput !== null)
      await act(async () => {
        setNativeControlValue(fileInput, 'src/index.ts')
        setNativeControlValue(topicInput, 'error handling')
      })
      await act(async () => {
        sendBtn.click()
        await new Promise((r) => setTimeout(r, 60))
      })

      assert.ok(
        sent.some((chunk) => chunk.includes('Review main file src/index.ts focus error handling')),
        'rendered template payload dispatched to terminal',
      )
      assert.ok(sent.includes('\r'), 'Enter submitted after paste')
      assert.ok(
        mounted.container.querySelector('[data-testid="terminal-sendbox-template-slots"]') === null,
        'sending exits TemplateSlotComposer back to plain textarea',
      )

      // 4. Open `+` menu -> pick slotted snippet -> switch to Edit as text -> save draft as snippet
      const addBtn = mounted.container.querySelector<HTMLButtonElement>(
        '[data-testid="terminal-sendbox-add-menu"]',
      )
      assert.ok(addBtn !== null, '+ menu renders when sendbox snippets exist')
      await act(async () => {
        addBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
        addBtn.click()
      })
      const snippetItem = document.body.querySelector<HTMLElement>(
        '[data-testid="terminal-sendbox-snippet-kb-slot-diff"]',
      )
      assert.ok(snippetItem !== null, 'sendbox snippet item rendered in + menu')
      await act(async () => {
        snippetItem.click()
      })
      assert.ok(
        mounted.container.querySelector('[data-testid="terminal-sendbox-template-slots"]') !== null,
      )

      const editAsTextBtn = mounted.container.querySelector<HTMLButtonElement>('.template-slot-edit-btn')
      assert.ok(editAsTextBtn !== null)
      await act(async () => {
        editAsTextBtn.click()
        await new Promise((r) => setTimeout(r, 15))
      })
      const expandedTextarea = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-sendbox-input"]',
      )
      assert.ok(expandedTextarea !== null)
      assert.equal(expandedTextarea.value, 'Review main file  focus ')

      // Save draft & manage shortcuts callbacks from + menu
      await act(async () => {
        addBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
      })
      const saveSnippetItem = document.body.querySelector<HTMLElement>(
        '[data-testid="terminal-sendbox-save-snippet"]',
      )
      assert.ok(saveSnippetItem !== null)
      await act(async () => {
        saveSnippetItem.click()
      })
      assert.equal(savedDraftText, 'Review main file  focus ')
      assert.equal(addBtn.getAttribute('data-state'), 'closed')

      await act(async () => {
        addBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
      })
      const manageItem = document.body.querySelector<HTMLElement>(
        '[data-testid="terminal-sendbox-manage-snippets"]',
      )
      assert.ok(manageItem !== null)
      await act(async () => {
        manageItem.click()
      })
      assert.equal(openedManagerCount, 1)
    } finally {
      await mounted.unmount()
      harness.uiStore.dispose()
    }
  })

  test('TerminalShortcutsDrawer seeds sendbox macro creation from SendBox draft and exposes filtered TemplateSlotBuilderPopover', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    const mounted = await mountInHost(
      React.createElement(TerminalShortcutsDrawer, {
        open: true,
        inline: true,
        initialTab: 'macros',
        initialCreateSeed: { text: 'git diff {{base:main|dev}}', process: 'claude' },
        onClose: () => {},
      }),
      harness,
    )

    try {
      const commandInput = mounted.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-kb-command-input"]',
      )
      assert.ok(commandInput !== null, 'create editor opens pre-seeded in command mode')
      assert.equal(commandInput.value, 'git diff {{base:main|dev}}')

      const insertVarTrigger = mounted.container.querySelector<HTMLButtonElement>('.helmx-md-slot-trigger')
      assert.ok(
        insertVarTrigger !== null,
        'TemplateSlotBuilderPopover trigger is shown for sendbox-target macros',
      )
    } finally {
      await mounted.unmount()
      harness.uiStore.dispose()
    }
  })

  test('Process-scoped shortcuts auto-follow activeProcess, support manual process override in DesktopShortcutPopover, and allow custom process names in TerminalShortcutsDrawer', async () => {
    const savedPayloads: unknown[] = []
    const prefs: TerminalPreferencesDoc = {
      keybindings: [
        {
          id: 'kb-common-esc',
          label: 'Esc',
          icon: 'shield',
          steps: [{ kind: 'key', value: 'Escape' }],
          showInDesktop: true,
        },
        {
          id: 'kb-pi-tree',
          label: '/tree',
          icon: 'sparkles',
          steps: [{ kind: 'text', value: '/tree' }, { kind: 'key', value: 'Enter' }],
          processes: ['pi'],
          showInDesktop: true,
        },
        {
          id: 'kb-agy-plan',
          label: '/plan',
          icon: 'code',
          steps: [{ kind: 'text', value: '/plan' }, { kind: 'key', value: 'Enter' }],
          processes: ['agy'],
          showInDesktop: true,
        },
      ],
      mobileToolbarIds: [...DEFAULT_MOBILE_TOOLBAR_IDS],
      updatedAt: 1,
    }
    const harness = createHarness({
      locale: 'zh-CN',
      docs: { [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PREFERENCES_DOC}`]: prefs },
      onAction: async (actionId, input) => {
        if (actionId === 'preferences_save') savedPayloads.push(input)
        return { ok: true }
      },
    })

    const { DesktopShortcutPopover } = await import('../src/terminal/client/ShortcutDrawers.tsx')
    function PopoverHarness(): React.JSX.Element {
      const [override, setOverride] = React.useState<string | null>(null)
      return React.createElement(DesktopShortcutPopover, {
        open: true,
        activePresetId: 'shell',
        activeProcess: 'pi',
        processOverride: override,
        onProcessOverrideChange: setOverride,
        preferencesOverride: prefs,
        onSendSequence: () => {},
      })
    }

    const popoverMount = await mountInHost(React.createElement(PopoverHarness), harness)
    try {
      const switcher = document.body.querySelector('[data-testid="terminal-desktop-process-switcher"]')
      assert.ok(switcher !== null, 'process switcher chips render when scoped shortcuts exist')
      // Auto mode follows activeProcess ('pi') -> shows /tree + Esc, hides agy /plan
      const initialTexts = [...document.body.querySelectorAll('.term-shortcut-popover-list button')].map(
        (b) => b.textContent ?? '',
      )
      assert.ok(initialTexts.some((t) => t.includes('/tree')))
      assert.ok(initialTexts.some((t) => t.includes('Esc')))
      assert.equal(initialTexts.some((t) => t.includes('/plan')), false)

      // Manual switch to `agy` -> shows /plan + Esc, hides /tree
      const agyChip = document.body.querySelector<HTMLButtonElement>('[data-testid="terminal-process-chip-agy"]')
      assert.ok(agyChip !== null)
      await act(async () => {
        agyChip.click()
      })
      const agyTexts = [...document.body.querySelectorAll('.term-shortcut-popover-list button')].map(
        (b) => b.textContent ?? '',
      )
      assert.ok(agyTexts.some((t) => t.includes('/plan')))
      assert.ok(agyTexts.some((t) => t.includes('Esc')))
      assert.equal(agyTexts.some((t) => t.includes('/tree')), false)

      // Switch to `All` -> shows all 3 shortcuts with process badges
      const allChip = document.body.querySelector<HTMLButtonElement>('[data-testid="terminal-process-chip-all"]')
      assert.ok(allChip !== null)
      await act(async () => {
        allChip.click()
      })
      const allTexts = [...document.body.querySelectorAll('.term-shortcut-popover-list button')].map(
        (b) => b.textContent ?? '',
      )
      assert.ok(allTexts.some((t) => t.includes('/tree')))
      assert.ok(allTexts.some((t) => t.includes('/plan')))
    } finally {
      await popoverMount.unmount()
    }

    // Drawer: filter by `pi`, click New Macro -> pre-fills `pi`, add custom process `vim`, save
    const drawerMount = await mountInHost(
      React.createElement(TerminalShortcutsDrawer, {
        open: true,
        inline: true,
        initialTab: 'macros',
        preferencesOverride: prefs,
        onClose: () => {},
      }),
      harness,
    )
    try {
      const piFilter = drawerMount.container.querySelector<HTMLButtonElement>(
        '[data-testid="terminal-kb-filter-pi"]',
      )
      assert.ok(piFilter !== null)
      await act(async () => {
        piFilter.click()
      })
      const newBtn = drawerMount.container.querySelector<HTMLButtonElement>('[data-testid="terminal-kb-new-btn"]')
      assert.ok(newBtn !== null)
      await act(async () => {
        newBtn.click()
      })
      const piSelectedChip = drawerMount.container.querySelector<HTMLButtonElement>(
        '[data-testid="terminal-kb-process-chip-pi"]',
      )
      assert.ok(piSelectedChip !== null && piSelectedChip.getAttribute('aria-pressed') === 'true')

      const cmdInput = drawerMount.container.querySelector<HTMLTextAreaElement>(
        '[data-testid="terminal-kb-command-input"]',
      )
      const customProcInput = drawerMount.container.querySelector<HTMLInputElement>(
        '[data-testid="terminal-kb-process-custom-input"]',
      )
      const customProcAdd = drawerMount.container.querySelector<HTMLButtonElement>(
        '[data-testid="terminal-kb-process-custom-add"]',
      )
      assert.ok(cmdInput !== null && customProcInput !== null && customProcAdd !== null)
      await act(async () => {
        setNativeControlValue(cmdInput, '/model')
        setNativeControlValue(customProcInput, '/usr/bin/VIM')
      })
      await act(async () => {
        customProcAdd.click()
      })
      const saveBtn = drawerMount.container.querySelector<HTMLButtonElement>('[data-testid="terminal-kb-save-btn"]')
      assert.ok(saveBtn !== null)
      await act(async () => {
        saveBtn.click()
      })
      assert.equal(savedPayloads.length, 1)
      const savedList = (savedPayloads[0] as { keybindings: TerminalKeybinding[] }).keybindings
      const added = savedList[savedList.length - 1]
      assert.ok(added !== undefined)
      assert.deepEqual(added.processes, ['pi', 'vim'])
    } finally {
      await drawerMount.unmount()
      harness.uiStore.dispose()
    }
  })
})
