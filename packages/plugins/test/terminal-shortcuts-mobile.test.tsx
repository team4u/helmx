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
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { UiStateStore, type UiStateStorageLike } from '@helmx/ui'
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import {
  actClick,
  actFlush,
  actKey,
  actType,
  createTerminalHostPort as createHarness,
  makeKeybindingItem,
  mustQuery,
  registerTerminalCssStub,
  setNativeControlValue,
  withMountedTerminal,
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
  DesktopMacroStrip,
  DesktopShortcutPopover,
  TerminalShortcutsDrawer,
} = await import('../src/terminal/client/ShortcutDrawers.tsx')

const EMOJI_RE =
  /(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3|[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{2764}])/u

function mustButtonByText(root: ParentNode, text: string, selector = 'button'): HTMLButtonElement {
  const btn = [...root.querySelectorAll<HTMLButtonElement>(selector)].find(
    (b) => (b.textContent ?? '').trim() === text,
  )
  assert.ok(btn !== undefined, `Expected button with text "${text}"`)
  return btn
}

function makeWorkspaceFilesHarness(files: Array<{ path: string; name: string; dir: string; icon: string }>) {
  return createHarness({
    locale: 'zh-CN',
    onAction: async (actionId, input) => {
      if (actionId === 'list_workspace_files') {
        const q = (input as { query?: string }).query ?? ''
        return { items: files.filter((item) => item.path.includes(q)) }
      }
      return { ok: true }
    },
  })
}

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
    for (const [mode, dbl, expected] of [
      ['off', false, 'once'],
      ['once', true, 'locked'],
      ['once', false, 'off'],
      ['locked', false, 'off'],
    ] as const) {
      assert.equal(advanceMobileModifierMode(mode, dbl), expected)
    }

    // Ctrl / Alt / Shift combinations (letters, Tab, Arrows, Backspace, Enter)
    type ModState = 'off' | 'once' | 'locked'
    const modCases: ReadonlyArray<[string, { ctrl: ModState; alt: ModState; shift: ModState }, string]> = [
      ['a', { ctrl: 'once', alt: 'off', shift: 'off' }, '\x01'],
      ['c', { ctrl: 'locked', alt: 'off', shift: 'off' }, '\x03'],
      ['z', { ctrl: 'once', alt: 'off', shift: 'off' }, '\x1a'],
      ['x', { ctrl: 'off', alt: 'once', shift: 'off' }, '\x1bx'],
      ['k', { ctrl: 'off', alt: 'off', shift: 'once' }, 'K'],
      ['\t', { ctrl: 'off', alt: 'off', shift: 'once' }, '\x1b[Z'],
      ['\x1b[A', { ctrl: 'off', alt: 'off', shift: 'once' }, '\x1b[1;2A'],
      ['\x1b[C', { ctrl: 'once', alt: 'off', shift: 'off' }, '\x1b[1;5C'],
      ['\x7f', { ctrl: 'once', alt: 'off', shift: 'off' }, '\x08'],
      ['\x7f', { ctrl: 'off', alt: 'once', shift: 'off' }, '\x1b\x7f'],
      ['\r', { ctrl: 'off', alt: 'once', shift: 'off' }, '\x1b\r'],
      ['\r', { ctrl: 'off', alt: 'off', shift: 'once' }, '\x1b[13;2u'],
      ['\r', { ctrl: 'once', alt: 'off', shift: 'off' }, '\n'],
    ]
    for (const [input, mods, expected] of modCases) {
      assert.equal(applyMobileModifiersToInput(input, mods), expected)
    }

    // consumeOneShotModifiers clears `once` but preserves `locked`
    const consumed = consumeOneShotModifiers({ ctrl: 'once', alt: 'locked', shift: 'off' })
    assert.deepEqual(consumed, { ctrl: 'off', alt: 'locked', shift: 'off' })
    assert.ok(consumeOneShotModifiers(consumed) === consumed)

    // IME-bypass diff extractor
    for (const [prev, next, expected] of [
      ['abc', 'abcd', 'd'],
      ['abc', 'ab', '\x7f'],
      ['abc', 'abc\n', '\r'],
      ['abc', 'abcde', null],
    ] as const) {
      assert.equal(extractSendBoxModifiedInput(prev, next), expected)
    }

    // Preferences & pin parsers
    const defaults = parsePreferencesDoc(undefined)
    assert.equal(defaults.keybindings.length, DEFAULT_AGENT_KEYBINDINGS.length)
    assert.deepEqual(DEFAULT_MOBILE_TOOLBAR_IDS, [
      'shortcuts', 'sendbox', 'esc', 'tab', 'ctrl', 'alt', 'shift',
      'arrow-left', 'arrow-down', 'arrow-up', 'arrow-right', 'enter', 'shift-tab', 'ctrl-c',
    ])
    assert.deepEqual(defaults.mobileToolbarIds, [...DEFAULT_MOBILE_TOOLBAR_IDS])
    assert.equal(parseDesktopShortcutPinned(true), true)
    assert.equal(parseDesktopShortcutPinned('invalid'), undefined)
    assert.equal(formatKeybindingStepsSummary(DEFAULT_AGENT_KEYBINDINGS[1]!.steps), 'y → 40ms → ↵')

    // Abortable keybinding runner with 40ms implicit delay
    const sent: string[] = []
    const delays: number[] = []
    const ok = await createKeybindingRunner((seq) => sent.push(seq), {
      sleep: async (ms) => { delays.push(ms) },
    }).run([{ kind: 'text', value: 'y' }, { kind: 'key', value: 'Enter' }])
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
    let kbCreateOpened = 0

    const harness = createHarness({ locale: 'zh-CN' })
    try {
      await withMountedTerminal(
        React.createElement(MobileControls, {
          terminalId: 'term-1',
          onSendSequence: (s) => sent.push(s),
          onOpenSelectMode: () => { selectOpened += 1 },
          onOpenToolbarManager: () => { toolbarMgrOpened += 1 },
          onOpenKeybindingManager: () => { kbMgrOpened += 1 },
          onOpenKeybindingCreate: () => { kbCreateOpened += 1 },
          getXterm: () => fakeTerm,
          onPanelOpenChange: (locked) => lockTransitions.push(locked),
          onActivePanelChange: (panel) => panelTransitions.push(panel),
        }),
        harness,
        async ({ container }) => {
          const root = mustQuery(container, '[data-testid="terminal-mobile-controls"]')
          assert.equal(EMOJI_RE.test(root.textContent ?? ''), false)
          assert.equal(root.getAttribute('data-active-panel'), 'sendbox')
          assert.equal(root.getAttribute('data-expanded'), 'true')
          assert.equal(ta.readOnly, true)
          assert.equal(ta.inputMode, 'none')
          const initialSendBoxInput = mustQuery<HTMLTextAreaElement>(
            container,
            '[data-testid="terminal-sendbox-input"]',
          )
          assert.ok(
            document.activeElement !== initialSendBoxInput,
            'default SendBox on new terminal must NOT auto-focus (avoids popping soft keyboard)',
          )

          // Balanced 7x2 CSS Grid by default (exact 14-key Quiet Surface order) with zero permanent gear clutter
          const keysWrap = mustQuery(root, '[data-testid="terminal-mobile-keybar-keys"]')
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
          for (const [idx, label, svgClass] of [
            [7, 'Left', 'lucide-arrow-left'],
            [8, 'Down', 'lucide-arrow-down'],
            [9, 'Up', 'lucide-arrow-up'],
            [10, 'Right', 'lucide-arrow-right'],
            [11, '回车', 'lucide-corner-down-left'],
          ] as const) {
            const arrowBtn = cells[idx]
            assert.ok(arrowBtn !== undefined)
            assert.equal(arrowBtn.getAttribute('aria-label'), label)
            assert.equal(arrowBtn.getAttribute('title'), label)
            assert.ok(arrowBtn.classList.contains('term-keycap--icon'))
            const svg = mustQuery(arrowBtn, 'svg', `${label} should render an SVG icon`)
            assert.ok(svg.classList.contains(svgClass), `${label} should render ${svgClass}`)
            assert.equal(svg.getAttribute('width'), '14')
            assert.equal(svg.getAttribute('height'), '14')
          }
          assert.equal(cells[12]?.textContent, 'S-Tab')
          assert.equal(cells[13]?.textContent, '^C')

          // Only a slim Collapse Chevron on the right when idle (no permanent Settings Gear clutter)
          const collapseBtn = mustQuery<HTMLButtonElement>(root, '[data-testid="terminal-keybar-collapse-toggle"]')
          assert.ok(root.querySelector('[data-testid="terminal-keybar-settings-btn"]') === null)
          assert.equal(collapseBtn.getAttribute('aria-expanded'), 'true')

          await actClick(collapseBtn)
          assert.equal(root.getAttribute('data-expanded'), 'false')
          assert.ok(keysWrap.classList.contains('term-mobile-keybar-keys--scroll'))
          await actClick(collapseBtn)
          assert.equal(root.getAttribute('data-expanded'), 'true')

          // Alt + Shift 3-modifier interaction with toolbar keys
          const altBtn = mustQuery<HTMLButtonElement>(root, '[data-testid="terminal-keybar-alt"]')
          const shiftBtn = mustQuery<HTMLButtonElement>(root, '[data-testid="terminal-keybar-shift"]')
          await actClick(shiftBtn)
          assert.equal(shiftBtn.getAttribute('data-modifier-mode'), 'once')
          await actClick(mustButtonByText(keysWrap, 'Tab', 'button.term-keycap'))
          assert.deepEqual(sent, ['\x1b[Z'])
          assert.equal(shiftBtn.getAttribute('data-modifier-mode'), 'off')
          sent.length = 0

          // 1. Open Unified Bottom Deck -> preserves user's expanded keybar preference & toggle, hard-locks textarea
          const shortcutsToggle = mustQuery<HTMLButtonElement>(root, '[data-testid="terminal-keybar-shortcuts-toggle"]')
          await actClick(shortcutsToggle)
          assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')
          assert.equal(root.getAttribute('data-expanded'), 'true')
          assert.ok(keysWrap.classList.contains('term-mobile-keybar-keys--grid'))
          assert.ok(root.querySelector('[data-testid="terminal-keybar-collapse-toggle"]') !== null)
          assert.equal(ta.readOnly, true)
          assert.equal(ta.inputMode, 'none')
          assert.ok(termBlurred >= 1)
          assert.deepEqual(lockTransitions, [true])

          // Switch to `功能键` tab inside unified deck; verify sticky modifiers, keybar customize, sequences
          const deckEl = mustQuery(container, '[data-testid="terminal-mobile-shortcut-deck"]')
          await actClick(mustButtonByText(deckEl, '功能键', '.term-deck-tabs button'))
          assert.ok(deckEl.querySelector('[data-testid="terminal-deck-fn-panel"]') !== null)
          const fnModAlt = mustQuery<HTMLButtonElement>(deckEl, '[data-testid="terminal-deck-fn-mod-alt"]')
          mustQuery<HTMLButtonElement>(deckEl, '[data-testid="terminal-deck-fn-mod-ctrl"]')
          await actClick(fnModAlt)
          assert.equal(fnModAlt.getAttribute('data-modifier-mode'), 'once')
          assert.equal(altBtn.getAttribute('data-modifier-mode'), 'once')
          await actClick(mustQuery<HTMLButtonElement>(deckEl, '[data-testid="terminal-deck-fn-tab"]'))
          assert.deepEqual(sent, ['\x1b\t'])
          assert.equal(fnModAlt.getAttribute('data-modifier-mode'), 'off')
          assert.equal(altBtn.getAttribute('data-modifier-mode'), 'off')
          sent.length = 0

          await actClick(mustQuery<HTMLButtonElement>(deckEl, '[data-testid="terminal-deck-customize-keybar"]'))
          assert.equal(toolbarMgrOpened, 1)

          await actClick(mustQuery<HTMLButtonElement>(deckEl, '[data-testid="terminal-deck-fn-ctrl-z"]'))
          await actClick(mustQuery<HTMLButtonElement>(deckEl, '[data-testid="terminal-deck-fn-sym-pipe"]'))
          assert.deepEqual(sent, ['\x1a', '|'])
          sent.length = 0

          // Switch inside unified deck to `裸键` (Raw ABC) tab -> renders synced MobileVirtualKeyboard with Ctrl/Alt
          await actClick(mustButtonByText(deckEl, '裸键', '.term-deck-tabs button'))
          assert.equal(root.getAttribute('data-active-panel'), 'virtual-keyboard')
          const vkSynced = mustQuery(container, '[data-testid="terminal-virtual-keyboard"]')
          assert.ok(container.querySelector('[data-testid="terminal-sendbox"]') === null)

          // Embedded virtual keyboard exposes synced Ctrl & Alt for temporary chords (e.g. Alt+m -> \x1bm)
          const vkAltBtn = mustQuery<HTMLButtonElement>(vkSynced, '[data-testid="vk-alt-key"]')
          mustQuery<HTMLButtonElement>(vkSynced, '[data-testid="vk-ctrl-key"]')
          await actClick(vkAltBtn)
          assert.equal(vkAltBtn.getAttribute('data-modifier-mode'), 'once')
          assert.equal(altBtn.getAttribute('data-modifier-mode'), 'once')
          await actClick(mustButtonByText(vkSynced, 'm'))
          assert.deepEqual(sent, ['\x1bm'])
          assert.equal(vkAltBtn.getAttribute('data-modifier-mode'), 'off')
          assert.equal(altBtn.getAttribute('data-modifier-mode'), 'off')
          sent.length = 0

          // Unified Shift sync: tapping keybar Shift immediately turns embedded virtual keyboard uppercase!
          await actClick(shiftBtn)
          await actClick(mustButtonByText(vkSynced, 'A'))
          assert.deepEqual(sent, ['A'])
          assert.equal(shiftBtn.getAttribute('data-modifier-mode'), 'off')
          sent.length = 0

          // Ctrl single-tap -> 'once'; double-tap within 350ms -> 'locked' with bottom lock bar
          const ctrlBtn = mustQuery<HTMLButtonElement>(root, '[data-testid="terminal-keybar-ctrl"]')
          assert.equal(ctrlBtn.getAttribute('data-ctrl-mode'), 'off')
          await actClick(ctrlBtn)
          assert.equal(ctrlBtn.getAttribute('data-ctrl-mode'), 'once')
          assert.ok(ctrlBtn.querySelector('.term-keycap-lock-bar') === null)
          await actClick(ctrlBtn)
          assert.equal(ctrlBtn.getAttribute('data-ctrl-mode'), 'locked')
          assert.ok(ctrlBtn.querySelector('.term-keycap-lock-bar') !== null)

          // Locked Ctrl persists across multiple keystrokes in embedded Virtual Keyboard
          await actClick(mustButtonByText(vkSynced, 'a'))
          await actClick(mustButtonByText(vkSynced, 'c'))
          assert.deepEqual(sent, ['\x01', '\x03'])
          assert.equal(ctrlBtn.getAttribute('data-ctrl-mode'), 'locked')
          sent.length = 0
          await actClick(ctrlBtn)
          assert.equal(ctrlBtn.getAttribute('data-ctrl-mode'), 'off')

          // 2. Switch back to `快捷宏` tab inside deck -> keeps xterm hard-locked
          await actClick(mustButtonByText(deckEl, '快捷宏', '.term-deck-tabs button'))
          assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')
          assert.ok(container.querySelector('[data-testid="terminal-virtual-keyboard"]') === null)
          assert.ok(container.querySelector('[data-testid="terminal-sendbox"]') === null)
          const deck = mustQuery(container, '[data-testid="terminal-mobile-shortcut-deck"]')
          assert.ok(deck.querySelector('[data-testid="terminal-shortcut-deck-grid"]') !== null)
          assert.equal(ta.readOnly, true)
          assert.equal(ta.getAttribute('inputmode'), 'none')
          assert.equal(ta.inputMode, 'none')
          assert.equal(panelTransitions.at(-1), 'shortcuts')

          // Create & Manage buttons open Unified Manager Drawer; clicking a shortcut dispatches & auto-closes by default
          await actClick(mustQuery<HTMLButtonElement>(deck, '[data-testid="terminal-shortcut-deck-create"]'))
          assert.equal(kbCreateOpened, 1)

          await actClick(mustQuery<HTMLButtonElement>(deck, '[data-testid="terminal-shortcut-deck-manage"]'))
          assert.equal(kbMgrOpened, 1)

          await actClick(mustQuery<HTMLButtonElement>(deck, '[data-testid="terminal-shortcut-deck-item-kb-shift-tab"]'))
          assert.deepEqual(sent, ['\x1b[Z'])
          assert.equal(root.getAttribute('data-active-panel'), 'sendbox')
          assert.equal(root.getAttribute('data-expanded'), 'true')
          assert.ok(container.querySelector('[data-testid="terminal-mobile-shortcut-deck"]') === null)
          const restoredSendBoxInput = mustQuery<HTMLTextAreaElement>(
            container,
            '[data-testid="terminal-sendbox-input"]',
          )
          assert.ok(
            document.activeElement !== restoredSendBoxInput,
            'restoring SendBox after deck shortcut must NOT auto-focus textarea',
          )
          assert.equal(ta.readOnly, true)
          assert.equal(ta.inputMode, 'none')
          sent.length = 0

          // Re-open `shortcuts` and switch directly to `sendbox` -> closes deck, focuses SendBox, locks xterm
          await actClick(shortcutsToggle)
          assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')
          assert.equal(ta.readOnly, true)
          assert.equal(ta.inputMode, 'none')

          const sendBoxToggle = mustQuery<HTMLButtonElement>(root, '[data-testid="terminal-keybar-sendbox-toggle"]')
          await actClick(sendBoxToggle)
          assert.equal(root.getAttribute('data-active-panel'), 'sendbox')
          assert.equal(root.getAttribute('data-expanded'), 'true')
          assert.ok(container.querySelector('[data-testid="terminal-mobile-shortcut-deck"]') === null)
          assert.ok(container.querySelector('[data-testid="terminal-sendbox"]') !== null)
          assert.ok(
            document.activeElement === container.querySelector('[data-testid="terminal-sendbox-input"]'),
            'explicitly tapping SendBox toggle focuses textarea',
          )
          assert.equal(ta.readOnly, true)
          assert.equal(ta.getAttribute('inputmode'), 'none')
          assert.equal(ta.inputMode, 'none')
          assert.deepEqual(lockTransitions, [true, false, true, false])
          assert.equal(panelTransitions.at(-1), 'sendbox')

          // 4. Close SendBox explicitly -> activePanel returns to 'none' and unlocks xterm textarea
          await actClick(sendBoxToggle)
          assert.equal(root.getAttribute('data-active-panel'), 'none')
          assert.ok(container.querySelector('[data-testid="terminal-sendbox"]') === null)
          assert.equal(ta.readOnly, false)
          assert.equal(ta.inputMode, 'text')

          // 5. Open `shortcuts` directly from `'none'` -> hard-locks & blurs xterm textarea
          const blurBeforeDeck = termBlurred
          await actClick(shortcutsToggle)
          assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')
          assert.equal(ta.readOnly, true)
          assert.equal(ta.getAttribute('inputmode'), 'none')
          assert.equal(ta.inputMode, 'none')
          assert.ok(termBlurred > blurBeforeDeck)

          // 6. Close `shortcuts` when user explicitly disabled SendBox -> stays in `'none'` and unlocks xterm textarea
          await actClick(shortcutsToggle)
          assert.equal(root.getAttribute('data-active-panel'), 'none')
          assert.equal(ta.readOnly, false)
          assert.equal(ta.inputMode, 'text')
        },
      )
    } finally {
      ta.remove()
    }

    // 7. User-configured toolbar items (`kb:kb-yes-enter` macro, `select`, `enter`, `backspace`, and arrows)
    await withMountedTerminal(
      React.createElement(MobileControls, {
        terminalId: 'term-1',
        onSendSequence: (s) => sent.push(s),
        onOpenSelectMode: () => { selectOpened += 1 },
        preferences: {
          ...parsePreferencesDoc(undefined),
          mobileToolbarIds: [
            'kb:kb-yes-enter', 'select', 'enter', 'backspace',
            'arrow-up', 'arrow-down', 'arrow-left', 'arrow-right',
          ],
        },
      }),
      createHarness({ locale: 'en' }),
      async ({ container }) => {
        const customRoot = mustQuery(container, '[data-testid="terminal-mobile-controls"]')
        await actClick(mustQuery<HTMLButtonElement>(customRoot, '[data-testid="terminal-keybar-kb-kb-yes-enter"]'))
        assert.deepEqual(sent, ['y'])
        await actFlush(60)
        assert.deepEqual(sent, ['y', '\r'])
        sent.length = 0

        await actClick(mustQuery<HTMLButtonElement>(customRoot, '[data-testid="terminal-keybar-select-btn"]'))
        assert.equal(selectOpened, 1)

        for (const [ariaLabel, svgClass, expectedSeq] of [
          ['Enter', 'lucide-corner-down-left', '\r'],
          ['Backspace', 'lucide-delete', '\x7f'],
          ['Up', 'lucide-arrow-up', '\x1b[A'],
          ['Down', 'lucide-arrow-down', '\x1b[B'],
          ['Left', 'lucide-arrow-left', '\x1b[D'],
          ['Right', 'lucide-arrow-right', '\x1b[C'],
        ] as const) {
          const btn = mustQuery<HTMLButtonElement>(
            customRoot,
            `button.term-keycap.term-keycap--icon[aria-label="${ariaLabel}"]`,
            `${ariaLabel} should render as .term-keycap--icon`,
          )
          assert.equal(btn.getAttribute('title'), ariaLabel)
          assert.equal((btn.textContent ?? '').trim(), '')
          const svg = mustQuery(btn, 'svg', `${ariaLabel} should render an <svg> icon`)
          assert.ok(svg.classList.contains(svgClass), `${ariaLabel} should use ${svgClass}`)
          assert.equal(svg.getAttribute('width'), '14')
          assert.equal(svg.getAttribute('height'), '14')
          await actClick(btn)
          assert.equal(sent.at(-1), expectedSeq)
        }
        sent.length = 0
      },
    )
  })

  test('MobileVirtualKeyboard supports 3 layouts (abc/123/sym), 3-state Shift, Backspace repeat, and slide-off cancel', async () => {
    const inputs: string[] = []
    let backspaces = 0
    let enters = 0
    await withMountedTerminal(
      React.createElement(MobileVirtualKeyboard, {
        onInput: (seq) => inputs.push(seq),
        onBackspace: () => { backspaces += 1 },
        onEnter: () => { enters += 1 },
      }),
      createHarness({ locale: 'en' }),
      async ({ container }) => {
        const vk = mustQuery(container, '[data-testid="terminal-virtual-keyboard"]')
        assert.equal(EMOJI_RE.test(vk.textContent ?? ''), false)
        assert.equal(vk.getAttribute('data-layout'), 'abc')

        // 3-state Shift: off -> once -> locked -> off
        const shiftBtn = mustQuery<HTMLButtonElement>(vk, '[data-testid="vk-shift-key"]')
        assert.equal(shiftBtn.getAttribute('data-shift-state'), 'off')
        await actClick(shiftBtn)
        assert.equal(shiftBtn.getAttribute('data-shift-state'), 'once')
        await actClick(shiftBtn)
        assert.equal(shiftBtn.getAttribute('data-shift-state'), 'locked')

        const keyA = mustButtonByText(vk, 'A')
        await actClick(keyA)
        await actClick(keyA)
        assert.deepEqual(inputs, ['A', 'A'])
        assert.equal(shiftBtn.getAttribute('data-shift-state'), 'locked')
        await actClick(shiftBtn)
        assert.equal(shiftBtn.getAttribute('data-shift-state'), 'off')

        // Pointer slide-off cancels character press (>20px movement)
        const keyQ = mustButtonByText(vk, 'q')
        const beforeCount = inputs.length
        await act(async () => {
          const downEv = new PointerEvent('pointerdown', {
            bubbles: true, cancelable: true, pointerId: 7, clientX: 10, clientY: 10,
          })
          keyQ.dispatchEvent(downEv)
          assert.equal(downEv.defaultPrevented, true)
          keyQ.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 7, clientX: 45, clientY: 10 }))
          keyQ.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 7, clientX: 45, clientY: 10 }))
        })
        assert.equal(inputs.length, beforeCount)

        // Switch to 123 layout -> verify digits -> switch to sym layout -> verify brackets/backtick
        await actClick(mustQuery<HTMLButtonElement>(vk, '[data-testid="vk-layout-toggle"]'))
        assert.equal(vk.getAttribute('data-layout'), '123')
        assert.ok([...vk.querySelectorAll('button')].some((b) => b.textContent === '9'))

        await actClick(mustQuery<HTMLButtonElement>(vk, '[data-testid="vk-sym-toggle"]'))
        assert.equal(vk.getAttribute('data-layout'), 'sym')
        assert.ok([...vk.querySelectorAll('button')].some((b) => b.textContent === '|'))
        assert.ok([...vk.querySelectorAll('button')].some((b) => b.textContent === '`'))

        // Backspace hold repeat (350ms delay + 70ms interval)
        const bsBtn = mustQuery<HTMLButtonElement>(vk, '[data-testid="vk-backspace-key"]')
        await act(async () => {
          bsBtn.dispatchEvent(new PointerEvent('pointerdown', {
            bubbles: true, cancelable: true, pointerId: 9, clientX: 50, clientY: 50,
          }))
        })
        assert.equal(backspaces, 1)
        await actFlush(460)
        await act(async () => {
          bsBtn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 9 }))
        })
        assert.ok(backspaces >= 2)

        // Enter key calls onEnter
        await actClick(mustQuery<HTMLButtonElement>(vk, 'button[aria-label="Enter"]'))
        assert.equal(enters, 1)

        // Bottom 4th row: FN mode switches middle into 4 arrow keys (← ↓ ↑ →)
        const fnToggle = mustQuery<HTMLButtonElement>(vk, '[data-testid="vk-fn-toggle"]')
        assert.ok(vk.querySelector('[data-testid="vk-fn-arrows"]') === null)
        await actClick(fnToggle)
        assert.equal(vk.getAttribute('data-layout'), 'fn')
        const fnArrows = mustQuery(vk, '[data-testid="vk-fn-arrows"]')
        const arrowButtons = [...fnArrows.querySelectorAll('button')]
        assert.deepEqual(arrowButtons.map((b) => b.textContent), ['←', '↓', '↑', '→'])
        const beforeArrows = inputs.length
        await actClick(arrowButtons[1]!)
        assert.equal(inputs[beforeArrows], '\x1b[B')
      },
    )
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
    const harness = makeWorkspaceFilesHarness([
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
    ])

    await withMountedTerminal(
      React.createElement(SendBox, {
        terminalId: 'term-1',
        mode: 'desktop',
        mentionDebounceMs: 10,
        onSendSequence: (seq) => sent.push(seq),
        onClose: () => { closeCount += 1 },
      }),
      harness,
      async ({ container }) => {
        const textarea = mustQuery<HTMLTextAreaElement>(container, '[data-testid="terminal-sendbox-input"]')
        assert.equal(EMOJI_RE.test(container.textContent ?? ''), false)
        assert.ok(container.querySelector('.term-sendbox-row') !== null)
        assert.ok(container.querySelector('.term-sendbox-footer') === null)
        assert.ok(container.querySelector('[data-testid="terminal-sendbox-mention-trigger"]') !== null)
        assert.ok(container.querySelector('button[aria-label="收起输入栏"]') === null)
        assert.ok(container.querySelector('button[aria-label="Hide quick input"]') === null)
        assert.equal(container.querySelectorAll('.term-sendbox-row button').length, 3)
        assert.ok(textarea.placeholder.includes('@'))

        const sendBtn = mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-sendbox-send"]')
        const splitMenuTrigger = mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-sendbox-send-menu"]')
        assert.equal(sendBtn.disabled, true)
        assert.equal(splitMenuTrigger.disabled, true)

        // Typing '@' triggers workspace file autocomplete
        await actType(textarea, '@', 30)
        assert.ok(document.body.querySelector('[data-testid="terminal-sendbox-mentions"]') !== null)

        // Escape first closes mentions popover WITHOUT closing SendBox
        await actKey(textarea, 'Escape')
        assert.ok(document.body.querySelector('[data-testid="terminal-sendbox-mentions"]') === null)
        assert.equal(closeCount, 0)

        // Type "inspect @act" -> triggers filtered workspace file lookup
        await actType(textarea, 'inspect @act', 35)
        const fileCalls = harness.actionCalls.filter((c) => c.actionId === 'list_workspace_files')
        assert.ok(fileCalls.some((c) => (c.input as { query?: string }).query === 'act'))

        const popup = mustQuery(document.body, '[data-testid="terminal-sendbox-mentions"]')
        const option = mustQuery<HTMLButtonElement>(popup, 'button[role="option"]')
        assert.ok((option.textContent ?? '').includes('packages/plugins/src/terminal/actor.ts'))

        await actClick(option)
        assert.equal(textarea.value, 'inspect @packages/plugins/src/terminal/actor.ts ')
        assert.ok(document.body.querySelector('[data-testid="terminal-sendbox-mentions"]') === null)

        // Primary split-send button dispatches text + 40ms + \r (`enter: true`)
        assert.equal(sendBtn.disabled, false)
        assert.equal(splitMenuTrigger.disabled, false)
        await actClick(sendBtn, 60)
        assert.equal(sent.length, 2)
        assert.ok(sent[0]!.includes('inspect @packages/plugins/src/terminal/actor.ts '))
        assert.equal(sent[1], '\r')
        assert.equal(textarea.value, '')
        sent.length = 0

        // Split dropdown trigger reveals "发送" and "仅插入"; clicking "仅插入" dispatches WITHOUT \r
        await actType(textarea, 'git status --short')
        assert.equal(splitMenuTrigger.disabled, false)
        await act(async () => {
          splitMenuTrigger.dispatchEvent(
            new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }),
          )
        })
        const dropdown = mustQuery(document.body, '[data-testid="terminal-sendbox-send-dropdown"]')
        const menuSend = mustQuery(dropdown, '[data-testid="terminal-sendbox-menu-send"]')
        const menuInsert = mustQuery(dropdown, '[data-testid="terminal-sendbox-menu-insert"]')
        assert.ok((menuSend.textContent ?? '').includes('发送'))
        assert.ok((menuInsert.textContent ?? '').includes('仅插入'))

        await actClick(menuInsert, 60)
        assert.deepEqual(sent, ['\x1b[200~git status --short\x1b[201~'])
        assert.equal(textarea.value, '')
        sent.length = 0

        // Clicking "发送" inside the split dropdown dispatches WITH \r (`enter: true`)
        await actType(textarea, 'pwd')
        await act(async () => {
          splitMenuTrigger.dispatchEvent(
            new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }),
          )
        })
        await actClick(mustQuery(document.body, '[data-testid="terminal-sendbox-menu-send"]'), 60)
        assert.deepEqual(sent, ['\x1b[200~pwd\x1b[201~', '\r'])
        assert.equal(textarea.value, '')

        // Escape with mentions closed dismisses SendBox on desktop
        await actKey(textarea, 'Escape')
        assert.equal(closeCount, 1)

        // Pure helper check
        const ctx = extractAtMentionContext('fix @src/in', 11)
        assert.deepEqual(ctx, { start: 4, end: 11, query: 'src/in' })
        assert.equal(applyAtMentionSelection('fix @src/in', ctx!, 'src/index.ts').nextValue, 'fix @src/index.ts ')
      },
    )
  })

  test('SendBox unified [+] add menu opens on real pointerdown+click, triggers hidden image input without stealing focus, restores focus on dismiss, and inserts @ mention', async () => {
    const sent: string[] = []
    const harness = makeWorkspaceFilesHarness([
      {
        path: 'packages/plugins/src/terminal/client/SendBox.tsx',
        name: 'SendBox.tsx',
        dir: 'packages/plugins/src/terminal/client',
        icon: 'file-code',
      },
    ])

    await withMountedTerminal(
      React.createElement(SendBox, {
        terminalId: 'term-add-menu',
        mode: 'mobile',
        mentionDebounceMs: 10,
        onSendSequence: (seq) => sent.push(seq),
        onUploadAttachments: async () => ['/workspace/uploads/report.pdf'],
      }),
      harness,
      async ({ container }) => {
        const textarea = mustQuery<HTMLTextAreaElement>(container, '[data-testid="terminal-sendbox-input"]')
        const addMenuBtn = mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-sendbox-add-menu"]')
        const fileInput = mustQuery<HTMLInputElement>(container, '[data-testid="terminal-sendbox-file-input"]')
        assert.equal(fileInput.getAttribute('accept'), null)
        assert.equal(addMenuBtn.querySelector('svg')?.getAttribute('width'), '18')
        const splitRoot = mustQuery(container, '[data-testid="terminal-sendbox-split-send"]')
        const sendBtn = mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-sendbox-send"]')
        assert.ok(splitRoot.classList.contains('helmx-split-btn--sm'))
        assert.ok(splitRoot.classList.contains('helmx-split-btn--icon-only'))
        assert.equal(sendBtn.textContent?.trim(), '')

        let textareaFocusCalls = 0
        const origTextareaFocus = textarea.focus.bind(textarea)
        textarea.focus = () => { textareaFocusCalls += 1; origTextareaFocus() }

        let fileInputClickCalls = 0
        const origFileInputClick = fileInput.click.bind(fileInput)
        fileInput.click = () => { fileInputClickCalls += 1; origFileInputClick() }

        const openAddMenu = async (): Promise<void> => {
          await act(async () => {
            addMenuBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
            addMenuBtn.click()
          })
        }

        // 1. Real pointerdown + click opens the [+] menu with both items
        await openAddMenu()
        const attachFileItem = mustQuery(document.body, '[data-testid="terminal-sendbox-attach-file"]')
        mustQuery(document.body, '[data-testid="terminal-sendbox-mention-trigger"]')

        // 2. Clicking "上传附件" triggers hidden <input type="file">.click() and skips close auto-focus on textarea
        textareaFocusCalls = 0
        await actClick(attachFileItem, 15)
        assert.equal(fileInputClickCalls, 1)
        assert.equal(textareaFocusCalls, 0)
        assert.ok(document.activeElement !== textarea)
        assert.ok(document.activeElement !== addMenuBtn)
        assert.ok(document.body.querySelector('[data-testid="terminal-sendbox-attach-file"]') === null)

        // 3. Re-opening and dismissing with Escape restores focus to textarea
        await openAddMenu()
        const reopenedAttach = mustQuery(document.body, '[data-testid="terminal-sendbox-attach-file"]')
        textareaFocusCalls = 0
        await actKey(reopenedAttach, 'Escape')
        await actFlush(15)
        assert.ok(document.body.querySelector('[data-testid="terminal-sendbox-attach-file"]') === null)
        assert.ok(textareaFocusCalls >= 1, 'dismissing [+] menu should return focus to textarea')

        // 4. Re-opening and clicking "@ 文件" inserts '@' and opens workspace file autocomplete
        await openAddMenu()
        const reopenedMention = mustQuery(document.body, '[data-testid="terminal-sendbox-mention-trigger"]')
        textareaFocusCalls = 0
        await actClick(reopenedMention, 35)
        assert.equal(textarea.value, '@')
        assert.ok(textareaFocusCalls >= 1, 'selecting @ mention should focus textarea')
        const mentionsPopup = mustQuery(document.body, '[data-testid="terminal-sendbox-mentions"]')
        assert.ok((mentionsPopup.textContent ?? '').includes('packages/plugins/src/terminal/client/SendBox.tsx'))
        assert.equal(sent.length, 0)
      },
    )
  })

  test('clampSendBoxHeight and SendBox textarea auto-grow smoothly from 30px to 120px and snap back on send', async () => {
    assert.equal(MIN_SENDBOX_HEIGHT, 30)
    assert.equal(MAX_SENDBOX_HEIGHT, 120)
    const clampCases = [
      [0, 30], [-10, 30], [Number.NaN, 30], [22, 30], [30, 30], [74, 74], [120, 120], [240, 120],
    ] as const
    for (const [val, expected] of clampCases) {
      assert.equal(clampSendBoxHeight(val), expected)
    }

    const sent: string[] = []
    await withMountedTerminal(
      React.createElement(SendBox, { terminalId: 'term-1', mode: 'mobile', onSendSequence: (seq) => sent.push(seq) }),
      createHarness({ locale: 'zh-CN' }),
      async ({ container }) => {
        const textarea = mustQuery<HTMLTextAreaElement>(container, '[data-testid="terminal-sendbox-input"]')
        let mockScrollHeight = 28
        Object.defineProperty(textarea, 'scrollHeight', { get: () => mockScrollHeight, configurable: true })

        assert.equal(textarea.style.height, '30px')
        assert.equal(textarea.style.overflowY, 'hidden')

        mockScrollHeight = 76
        await actType(textarea, 'line 1\nline 2\nline 3')
        assert.equal(textarea.style.height, '76px')
        assert.equal(textarea.style.overflowY, 'hidden')

        mockScrollHeight = 180
        await actType(textarea, 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7')
        assert.equal(textarea.style.height, '120px')
        assert.equal(textarea.style.overflowY, 'auto')

        mockScrollHeight = 28
        await actClick(mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-sendbox-send"]'), 60)
        assert.equal(sent.length, 2)
        assert.equal(textarea.value, '')
        assert.equal(textarea.style.height, '30px')
        assert.equal(textarea.style.overflowY, 'hidden')
      },
    )
  })

  test('SendBox intercepts native beforeinput under active modifiers without polluting draft text and respects 30ms dedup', async () => {
    const intercepted: string[] = []
    let consumedCount = 0

    const Wrapper = () => {
      const [mods, setMods] = React.useState({
        ...INITIAL_MOBILE_MODIFIERS,
        ctrl: 'once' as 'off' | 'once' | 'locked',
      })
      return React.createElement(
        'div',
        null,
        React.createElement('button', {
          type: 'button',
          'data-testid': 'lock-alt',
          onClick: () => setMods({ ctrl: 'off', alt: 'locked', shift: 'off' }),
        }, 'Lock Alt'),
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

    await withMountedTerminal(
      React.createElement(Wrapper),
      createHarness({ locale: 'zh-CN' }),
      async ({ container }) => {
      const textarea = mustQuery<HTMLTextAreaElement>(container, '[data-testid="terminal-sendbox-input"]')
      assert.ok(container.querySelector('[data-testid="terminal-sendbox-modifier-banner"]') !== null)

      const fireBeforeInput = async (init: InputEventInit): Promise<InputEvent> => {
        const ev = new InputEvent('beforeinput', { cancelable: true, bubbles: true, ...init })
        await act(async () => { textarea.dispatchEvent(ev) })
        return ev
      }

      assert.equal((await fireBeforeInput({ inputType: 'insertText', data: 'c' })).defaultPrevented, true)
      assert.deepEqual(intercepted, ['\x03'])
      assert.equal(consumedCount, 1)
      assert.equal(textarea.value, '')
      assert.ok(container.querySelector('[data-testid="terminal-sendbox-modifier-banner"]') === null)

      await actClick(mustQuery<HTMLButtonElement>(container, '[data-testid="lock-alt"]'), 40)
      assert.equal((await fireBeforeInput({ inputType: 'deleteContentBackward' })).defaultPrevented, true)
      assert.deepEqual(intercepted, ['\x03', '\x1b\x7f'])

      // Immediate duplicate within 30ms dedup window is prevented without double-sending
      assert.equal((await fireBeforeInput({ inputType: 'insertText', data: 'x' })).defaultPrevented, true)
      assert.deepEqual(intercepted, ['\x03', '\x1b\x7f'])

      // After >35ms dedup window, insertLineBreak sends '\x1b\r' and stays locked
      await actFlush(40)
      assert.equal((await fireBeforeInput({ inputType: 'insertLineBreak' })).defaultPrevented, true)
      assert.deepEqual(intercepted, ['\x03', '\x1b\x7f', '\x1b\r'])
      assert.equal(textarea.value, '')
      assert.ok(container.querySelector('[data-testid="terminal-sendbox-modifier-banner"]') !== null)
    })
  })

  test('DesktopShortcutPopover supports search filter, pin/unpin persisted panel, one-click run, and manager links', async () => {
    const sent: string[] = []
    let openedCreate = 0
    let openedManager = 0
    let openedToolbar = 0
    const harness = createHarness({
      locale: 'en',
      docs: { [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PREFERENCES_DOC}`]: parsePreferencesDoc(undefined) },
    })

    await withMountedTerminal(
      React.createElement(DesktopShortcutPopover, {
        onSendSequence: (seq) => sent.push(seq),
        onOpenCreate: () => { openedCreate += 1 },
        onOpenManager: () => { openedManager += 1 },
        onOpenToolbarManager: () => { openedToolbar += 1 },
      }),
      harness,
      async ({ container }) => {
        const trigger = mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-desktop-shortcuts-trigger"]')
        assert.equal(EMOJI_RE.test(container.textContent ?? ''), false)

        await actClick(trigger)
        const popover = mustQuery(document.body, '[data-testid="terminal-desktop-shortcut-popover"]')
        assert.equal(EMOJI_RE.test(popover.textContent ?? ''), false)

        // SearchBox filters shortcuts without using <input type="search">
        assert.ok(popover.querySelector('input[type="search"]') === null)
        const searchInput = mustQuery<HTMLInputElement>(popover, 'input')
        await actType(searchInput, 'compact')
        const visibleItems = [...popover.querySelectorAll('.term-shortcut-popover-list button')]
        assert.equal(visibleItems.length, 1)
        assert.ok((visibleItems[0]!.textContent ?? '').includes('/compact'))

        // Clear search and click Shift+Tab macro
        await actType(searchInput, '')
        const shiftTabBtn = [...popover.querySelectorAll<HTMLButtonElement>('.term-shortcut-popover-list button')].find(
          (b) => (b.textContent ?? '').includes('Shift+Tab'),
        )
        assert.ok(shiftTabBtn !== undefined)
        await actClick(shiftTabBtn)
        assert.deepEqual(sent, ['\x1b[Z'])

        // Re-open popover -> Pin strip toggle & Manager link work cleanly (no legacy floating overlay)
        await actClick(trigger)
        const popover2 = mustQuery(document.body, '[data-testid="terminal-desktop-shortcut-popover"]')
        const pinBtn = mustQuery<HTMLButtonElement>(popover2, '[data-testid="terminal-desktop-shortcuts-pin"]')
        assert.equal(pinBtn.getAttribute('aria-label'), 'Pin strip')
        await actClick(pinBtn)
        assert.ok(container.querySelector('[data-testid="terminal-shortcut-pinned-panel"]') === null)

        // Re-open popover -> Quick Create (+) & Manage Shortcuts buttons work cleanly
        await actClick(trigger)
        const popoverCreate = mustQuery(document.body, '[data-testid="terminal-desktop-shortcut-popover"]')
        await actClick(mustQuery<HTMLButtonElement>(popoverCreate, '[data-testid="terminal-desktop-shortcuts-create"]'))
        assert.equal(openedCreate, 1)

        await actClick(trigger)
        const popover3 = mustQuery(document.body, '[data-testid="terminal-desktop-shortcut-popover"]')
        await actClick(mustQuery<HTMLButtonElement>(popover3, 'button[aria-label="Manage Shortcuts"]'))
        assert.equal(openedManager, 1)
        assert.equal(openedToolbar, 0)
      },
    )
  })

  test('DesktopMacroStrip renders single-row horizontal chips, runs macros, inserts SendBox target macros, and unpins cleanly', async () => {
    const sent: string[] = []
    const inserted: string[] = []
    let unpinned = 0
    let switcherOpened = 0
    const customPrefs: TerminalPreferencesDoc = {
      keybindings: [
        makeKeybindingItem({
          id: 'kb-agy-only', label: 'Agy Compact', icon: 'sparkles',
          steps: [{ kind: 'text', value: '/compact' }], processes: ['agy'],
        }),
        makeKeybindingItem({
          id: 'kb-shell-only', label: 'Git Status',
          steps: [{ kind: 'text', value: 'git status' }], processes: ['shell'], target: 'sendbox',
        }),
        makeKeybindingItem({
          id: 'kb-common-esc', label: 'Esc', icon: 'shield', steps: [{ kind: 'key', value: 'Escape' }],
        }),
      ],
      mobileToolbarIds: [...DEFAULT_MOBILE_TOOLBAR_IDS],
      updatedAt: 1,
    }

    await withMountedTerminal(
      React.createElement(DesktopMacroStrip, {
        activePresetId: 'shell',
        preferencesOverride: customPrefs,
        onSendSequence: (seq: string) => sent.push(seq),
        onInsertToSendBox: (text: string) => inserted.push(text),
        onOpenProcessSwitcher: () => { switcherOpened += 1 },
        onUnpin: () => { unpinned += 1 },
      }),
      createHarness({ locale: 'en' }),
      async ({ container }) => {
        const strip = mustQuery(container, '[data-testid="terminal-desktop-macro-strip"]')
        const scopeChip = mustQuery<HTMLButtonElement>(strip, '[data-testid="terminal-macro-strip-scope-chip"]')
        assert.ok((scopeChip.textContent ?? '').includes('shell'))
        await actClick(scopeChip)
        assert.equal(switcherOpened, 1)

        const chips = [...strip.querySelectorAll<HTMLButtonElement>('.term-desktop-macro-chip')]
        assert.equal(chips.length, 2)
        assert.ok((chips[0]!.textContent ?? '').includes('Git Status'))
        assert.ok((chips[1]!.textContent ?? '').includes('Esc'))

        await actClick(chips[0]!)
        assert.deepEqual(inserted, ['git status'])
        assert.deepEqual(sent, [])

        await actClick(chips[1]!)
        assert.deepEqual(sent, ['\x1b'])

        await actClick(mustQuery<HTMLButtonElement>(strip, '[data-testid="terminal-desktop-macro-strip-unpin"]'))
        assert.equal(unpinned, 1)
      },
    )
  })

  test('KeybindingManagerDrawer gates Reset Defaults with ConfirmDialog and SendBox supports ArrowUp/ArrowDown sent history recall', async () => {
    const savedCalls: unknown[] = []
    const harness = createHarness({
      locale: 'en',
      docs: { [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PREFERENCES_DOC}`]: parsePreferencesDoc(undefined) },
      onAction: async (actionId, input) => {
        if (actionId === 'preferences_save') savedCalls.push(input)
        return { ok: true }
      },
    })

    // 1. TerminalShortcutsDrawer (macros tab) Reset Defaults requires confirmation
    await withMountedTerminal(
      React.createElement(TerminalShortcutsDrawer, {
        open: true, inline: true, initialTab: 'macros', onClose: () => {},
      }),
      harness,
      async ({ container }) => {
        await actClick(mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-kb-reset-defaults"]'))
        assert.equal(savedCalls.length, 0, 'Reset Defaults must NOT overwrite without confirmation')
        const confirmBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
          (b) => b.textContent?.trim() === 'Reset Defaults' && b.className.includes('danger'),
        )
        assert.ok(confirmBtn !== undefined)
        await actClick(confirmBtn)
        assert.equal(savedCalls.length, 1)
      },
    )

    // 2. SendBox ArrowUp/ArrowDown recalls sent history and restores unsent draft
    const sent: string[] = []
    await withMountedTerminal(
      React.createElement(SendBox, { mode: 'desktop', onSendSequence: (seq: string) => sent.push(seq) }),
      harness,
      async ({ container }) => {
        const ta = mustQuery<HTMLTextAreaElement>(container, '[data-testid="terminal-sendbox-input"]')
        await actType(ta, 'pnpm test:unit')
        await actKey(ta, 'Enter')
        await actFlush(60)
        assert.equal(ta.value, '')
        await act(async () => {
          setNativeControlValue(ta, 'draft-wip')
          ta.setSelectionRange(0, 0)
        })
        await actKey(ta, 'ArrowUp')
        assert.equal(ta.value, 'pnpm test:unit')
        await act(async () => {
          ta.setSelectionRange(ta.value.length, ta.value.length)
          ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
        })
        assert.equal(ta.value, 'draft-wip')
      },
    )
  })

  test('KeybindingManagerDrawer and MobileToolbarManagerDrawer create, delete, reorder, and save via preferences_save', async () => {
    const harness = createHarness({
      locale: 'en',
      docs: { [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PREFERENCES_DOC}`]: parsePreferencesDoc(undefined) },
    })

    // 1. TerminalShortcutsDrawer (macros tab): create new macro via template + icon + save
    await withMountedTerminal(
      React.createElement(TerminalShortcutsDrawer, {
        open: true, inline: true, initialTab: 'macros', onClose: () => {},
      }),
      harness,
      async ({ container }) => {
        const drawer = mustQuery(container, '[data-testid="terminal-keybinding-manager-drawer"]')
        assert.equal(EMOJI_RE.test(drawer.textContent ?? ''), false)
        assert.ok(container.querySelector('select') === null)
        assert.ok(container.querySelector('input[type="search"]') === null)

        const newBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
          (b.textContent ?? '').includes('New Macro'),
        )
        assert.ok(newBtn !== undefined)
        await actClick(newBtn)
        await actClick(mustButtonByText(container, 'Ctrl+C'))
        await actType(
          mustQuery<HTMLInputElement>(container, '[data-testid="terminal-kb-label-input"]'),
          'Interrupt Now',
        )
        await actClick(
          mustQuery<HTMLButtonElement>(container, 'button[role="switch"][aria-label="Pin to mobile keybar"]'),
        )
        await actClick(mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-kb-save-btn"]'))

        const saveCalls = harness.actionCalls.filter((c) => c.actionId === 'preferences_save')
        assert.equal(saveCalls.length, 1)
        const savePayload = saveCalls[0]!.input as {
          keybindings: Array<{ id: string; label: string }>
          mobileToolbarIds?: string[]
        }
        const created = savePayload.keybindings.find((item) => item.label === 'Interrupt Now')
        assert.ok(created !== undefined)
        assert.ok(savePayload.mobileToolbarIds?.includes(`kb:${created.id}`))
      },
    )

    // 2. TerminalShortcutsDrawer (keybar tab): toggle item, reorder, and save
    let closedToolbar = 0
    await withMountedTerminal(
      React.createElement(TerminalShortcutsDrawer, {
        open: true,
        inline: true,
        initialTab: 'keybar',
        onClose: () => { closedToolbar += 1 },
      }),
      harness,
      async ({ container }) => {
        const tbDrawer = mustQuery(container, '[data-testid="terminal-toolbar-manager-drawer"]')
        assert.equal(EMOJI_RE.test(tbDrawer.textContent ?? ''), false)
        await actClick(mustButtonByText(tbDrawer, '^L', 'button.helmx-toggle-chip'))
        await actClick(mustButtonByText(container, 'Save'))
        assert.equal(closedToolbar, 1)
        const tbSave = harness.actionCalls.filter((c) => c.actionId === 'preferences_save').at(-1)
        assert.ok(tbSave !== undefined)
        assert.ok((tbSave.input as { mobileToolbarIds: string[] }).mobileToolbarIds.includes('ctrl-l'))
      },
    )
  })

  test('formatKeybindingStepsSummary coalesces adjacent text, detects redundant summaries, and all shortcut surfaces avoid horizontal overflow', async () => {
    // 1. Coalescing adjacent text steps & lone whitespace handling
    assert.equal(
      formatKeybindingStepsSummary([
        { kind: 'text', value: '/' }, { kind: 'text', value: 'm' }, { kind: 'text', value: 'o' },
        { kind: 'text', value: 'd' }, { kind: 'text', value: 'e' }, { kind: 'text', value: 'l' },
        { kind: 'key', value: 'Enter' },
      ]),
      '/model → ↵',
    )
    assert.equal(
      formatKeybindingStepsSummary([
        { kind: 'text', value: '/model' }, { kind: 'text', value: ' ' }, { kind: 'text', value: 'c' },
        { kind: 'key', value: 'Down' }, { kind: 'key', value: 'Enter' },
        { kind: 'text', value: '你来review上面的方案' }, { kind: 'key', value: 'Enter' },
      ]),
      '/model c → ↓ → ↵ → 你来review上面的方案 → ↵',
    )
    assert.equal(formatKeybindingStepsSummary([{ kind: 'text', value: ' ' }]), 'Space')
    assert.equal(formatKeybindingStepsSummary([]), '')

    // 2. Redundancy & compact Kbd classification
    for (const [label, summary, expected] of [
      ['/RESUME', '/resume', true], ['/new', '/new', true], ['Any', '   ', true], ['RE', '/model c → ↓ → ↵', false],
    ] as const) {
      assert.equal(isShortcutSummaryRedundant(label, summary), expected)
    }
    for (const [steps, summary, expected] of [
      [[{ kind: 'key' as const, value: 'C-l' }], 'Ctrl+L', true],
      [[{ kind: 'key' as const, value: 'Enter' }], '↵', true],
      [[{ kind: 'text' as const, value: 'yes' }], 'yes', true],
      [[{ kind: 'text' as const, value: '/compact' }], '/compact', false],
      [[{ kind: 'text' as const, value: 'y' }, { kind: 'key' as const, value: 'Enter' }], 'y → ↵', false],
    ] as const) {
      assert.equal(isCompactShortcutKbd([...steps], summary), expected)
    }

    const longSummary = '/model c → ↓ → ↵ → 你来review上面的方案并给出详细修改建议 → ↵'
    const longMacro = makeKeybindingItem({
      id: 'kb-long-review',
      label: 'RE',
      icon: 'sparkles',
      steps: [
        { kind: 'text', value: '/model' }, { kind: 'text', value: ' ' }, { kind: 'text', value: 'c' },
        { kind: 'key', value: 'Down' }, { kind: 'key', value: 'Enter' },
        { kind: 'text', value: '你来review上面的方案并给出详细修改建议' }, { kind: 'key', value: 'Enter' },
      ],
    })
    const redundantMacro = makeKeybindingItem({
      id: 'kb-resume', label: '/RESUME', icon: 'play', steps: [{ kind: 'text', value: '/resume' }],
    })
    const compactCombo = makeKeybindingItem({
      id: 'kb-ctrl-l', label: 'CTRL + L', icon: 'zap', steps: [{ kind: 'key', value: 'C-l' }],
    })
    const customPrefs = {
      keybindings: [longMacro, redundantMacro, compactCombo],
      mobileToolbarIds: ['kb:kb-long-review', 'kb:kb-resume', 'kb:kb-ctrl-l'],
      updatedAt: 1,
    }
    const harness = createHarness({
      locale: 'zh-CN',
      docs: { [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PREFERENCES_DOC}`]: customPrefs },
    })

    // 3. MobileShortcutDeck: compact label-only flow chips (no kbd/icon bloat when idle; loader only while running)
    await withMountedTerminal(
      React.createElement(MobileShortcutDeck, {
        keybindings: customPrefs.keybindings, runningId: 'kb-ctrl-l', onRunKeybinding: () => {}, onClose: () => {},
      }),
      harness,
      ({ container }) => {
        const longItem = mustQuery<HTMLButtonElement>(
          container, '[data-testid="terminal-shortcut-deck-item-kb-long-review"]',
        )
        const redundantItem = mustQuery<HTMLButtonElement>(
          container, '[data-testid="terminal-shortcut-deck-item-kb-resume"]',
        )
        const compactItem = mustQuery<HTMLButtonElement>(
          container, '[data-testid="terminal-shortcut-deck-item-kb-ctrl-l"]',
        )
        assert.ok(longItem.querySelector('kbd') === null)
        assert.ok(longItem.querySelector('svg') === null)
        assert.equal(longItem.textContent?.trim(), 'RE')
        assert.equal(longItem.getAttribute('title'), `RE — ${longSummary}`)
        assert.ok(redundantItem.querySelector('kbd') === null)
        assert.ok(redundantItem.querySelector('svg') === null)
        assert.equal(redundantItem.textContent?.trim(), '/RESUME')
        assert.equal(redundantItem.getAttribute('title'), '/RESUME')
        assert.ok(compactItem.querySelector('kbd') === null)
        assert.ok(compactItem.classList.contains('term-shortcut-deck-item--running'))
        assert.ok(compactItem.querySelector('svg.term-shortcut-running-spin') !== null)
        assert.equal(compactItem.textContent?.trim(), 'CTRL + L')
        assert.equal(compactItem.getAttribute('title'), 'CTRL + L — Ctrl+L')
      },
    )

    // 4. DesktopShortcutPopover: compact label-only flow chips matching MobileShortcutDeck with full summary tooltips
    await withMountedTerminal(
      React.createElement(DesktopShortcutPopover, {
        open: true, onSendSequence: () => {}, preferencesOverride: customPrefs,
      }),
      harness,
      () => {
        const panel = mustQuery(document.body, '[data-testid="terminal-desktop-shortcut-popover"]')
        const items = [...panel.querySelectorAll('.term-shortcut-popover-grid button.term-shortcut-popover-chip')]
        assert.equal(items.length, 3)
        const [longPop, redundantPop, compactPop] = items as [Element, Element, Element]
        assert.ok(longPop.querySelector('kbd') === null)
        assert.ok(longPop.querySelector('svg') === null)
        assert.equal(longPop.textContent?.trim(), 'RE')
        assert.equal(longPop.getAttribute('title'), `RE — ${longSummary}`)
        assert.ok(redundantPop.querySelector('kbd') === null)
        assert.ok(redundantPop.querySelector('svg') === null)
        assert.equal(redundantPop.textContent?.trim(), '/RESUME')
        assert.equal(redundantPop.getAttribute('title'), '/RESUME')
        assert.ok(compactPop.querySelector('kbd') === null)
        assert.ok(compactPop.querySelector('svg') === null)
        assert.equal(compactPop.textContent?.trim(), 'CTRL + L')
        assert.equal(compactPop.getAttribute('title'), 'CTRL + L — Ctrl+L')
      },
    )

    // 5. TerminalShortcutsDrawer (macros tab)
    await withMountedTerminal(
      React.createElement(TerminalShortcutsDrawer, {
        open: true, inline: true, initialTab: 'macros', onClose: () => {}, preferencesOverride: customPrefs,
      }),
      harness,
      async ({ container }) => {
        const drawer = mustQuery(container, '[data-testid="terminal-keybinding-manager-drawer"]')
        const rows = [...drawer.querySelectorAll('.helmx-list-row')]
        assert.equal(rows.length, 3)
        assert.ok(rows[0]!.querySelector('kbd') === null)
        assert.equal(mustQuery(rows[0]!, '.term-kb-summary').textContent, longSummary)
        assert.ok(rows[1]!.querySelector('kbd') === null)
        assert.ok(rows[1]!.querySelector('.term-kb-summary') === null)
        assert.equal(mustQuery(rows[2]!, 'kbd').textContent, 'Ctrl+L')

        await actClick(mustQuery<HTMLButtonElement>(rows[0]!, 'button.helmx-list-row-trigger'))
        const timeline = mustQuery(drawer, '[data-testid="terminal-kb-timeline"]')
        const chips = [...timeline.querySelectorAll<HTMLButtonElement>('button.term-kb-step-chip')]
        assert.equal(chips.length, longMacro.steps.length)
        const longTextChip = chips[5]!
        mustQuery(longTextChip, '.term-kb-step-chip-label')
        assert.equal(longTextChip.getAttribute('title'), '你来review上面的方案并给出详细修改建议')

        await actClick(longTextChip)
        const barLabel = mustQuery(drawer, '.term-kb-step-bar .term-kb-step-bar-label')
        assert.ok((barLabel.textContent ?? '').startsWith('#6 · '))
        assert.equal(barLabel.getAttribute('title'), '#6 · 你来review上面的方案并给出详细修改建议')
        assert.equal(
          mustQuery<HTMLInputElement>(drawer, 'input[aria-label="修改步骤内容"]').value,
          '你来review上面的方案并给出详细修改建议',
        )
      },
    )

    // 6. TerminalShortcutsDrawer (keybar tab)
    await withMountedTerminal(
      React.createElement(TerminalShortcutsDrawer, {
        open: true, inline: true, initialTab: 'keybar', onClose: () => {}, preferencesOverride: customPrefs,
      }),
      harness,
      async ({ container }) => {
        const tbDrawer = mustQuery(container, '[data-testid="terminal-toolbar-manager-drawer"]')
        const previewCaps = [
          ...tbDrawer.querySelectorAll<HTMLButtonElement>('[data-testid^="terminal-keybar-preview-item-"]'),
        ]
        assert.equal(previewCaps.length, 3)
        assert.deepEqual(previewCaps.map((c) => c.getAttribute('title')), ['RE', '/RESUME', 'CTRL + L'])

        await actClick(previewCaps[1]!)
        const selectedBar = mustQuery(tbDrawer, '[data-testid="terminal-keybar-selected-bar"]')
        assert.ok((selectedBar.textContent ?? '').includes('/RESUME'))
        assert.equal((tbDrawer.textContent ?? '').includes('arrow-up'), false)
        assert.equal((tbDrawer.textContent ?? '').includes('sendbox'), false)
        assert.ok(
          [...tbDrawer.querySelectorAll('button.helmx-toggle-chip')].some((b) => b.getAttribute('title') === '/RESUME'),
        )
      },
    )
  })

  test('MobileShortcutDeck auto-closes by default, keeps multi-step macros running, and respects persisted Pin toggle', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    const sent: string[] = []
    const prefs = { ...parsePreferencesDoc(undefined), mobileToolbarIds: ['shortcuts', 'kb:kb-shift-tab', 'ctrl-c'] }

    const waitUntil = async (predicate: () => boolean, timeoutMs = 3_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
        await actFlush(15)
      }
    }

    await withMountedTerminal(
      React.createElement(MobileControls, {
        terminalId: 'term-pin-test', onSendSequence: (seq) => sent.push(seq), preferences: prefs,
      }),
      harness,
      async ({ container }) => {
        const root = mustQuery(container, '[data-testid="terminal-mobile-controls"]')
        const shortcutsToggle = mustQuery<HTMLButtonElement>(root, '[data-testid="terminal-keybar-shortcuts-toggle"]')

        // 1. Open deck (default unpinned) -> clicking multi-step macro auto-closes while runner finishes
        await actClick(shortcutsToggle)
        assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')
        const pinBtn = mustQuery<HTMLButtonElement>(root, '[data-testid="terminal-shortcut-deck-pin"]')
        assert.equal(pinBtn.getAttribute('aria-pressed'), 'false')
        assert.equal(EMOJI_RE.test(pinBtn.getAttribute('aria-label') ?? ''), false)

        await actClick(mustQuery<HTMLButtonElement>(root, '[data-testid="terminal-shortcut-deck-item-kb-yes-enter"]'))
        assert.equal(root.getAttribute('data-active-panel'), 'sendbox')
        assert.ok(container.querySelector('[data-testid="terminal-mobile-shortcut-deck"]') === null)
        assert.ok(
          document.activeElement !== container.querySelector('[data-testid="terminal-sendbox-input"]'),
          'auto-closing deck after running shortcut must restore SendBox without focusing',
        )
        assert.equal(shortcutsToggle.getAttribute('data-running'), 'true')

        await waitUntil(() => sent.length >= 2 && shortcutsToggle.getAttribute('data-running') === null)
        assert.deepEqual(sent, ['y', '\r'])
        sent.length = 0

        // 2. Re-open deck and toggle Pin on -> subsequent clicks keep deck open for repeated taps
        await actClick(shortcutsToggle)
        const pinBtn2 = mustQuery<HTMLButtonElement>(root, '[data-testid="terminal-shortcut-deck-pin"]')
        await actClick(pinBtn2)
        assert.equal(pinBtn2.getAttribute('aria-pressed'), 'true')

        await actClick(mustQuery<HTMLButtonElement>(root, '[data-testid="terminal-shortcut-deck-item-kb-shift-tab"]'))
        await actClick(mustQuery<HTMLButtonElement>(root, '[data-testid="terminal-shortcut-deck-item-kb-esc"]'))
        assert.deepEqual(sent, ['\x1b[Z', '\x1b'])
        assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')
        sent.length = 0

        // 3. Tapping a macro button pinned directly on the keybar does not close the deck even when unpinned
        await actClick(pinBtn2)
        assert.equal(pinBtn2.getAttribute('aria-pressed'), 'false')
        await actClick(mustQuery<HTMLButtonElement>(root, '[data-testid="terminal-keybar-kb-kb-shift-tab"]'))
        assert.deepEqual(sent, ['\x1b[Z'])
        assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')
        sent.length = 0

        // Re-enable pin to verify persistence across remount
        await actClick(pinBtn2)
        assert.equal(pinBtn2.getAttribute('aria-pressed'), 'true')
      },
    )

    // 4. Remount with the same UiStateStore -> transient deck starts closed, Pin stayed persisted as true
    await withMountedTerminal(
      React.createElement(MobileControls, {
        terminalId: 'term-pin-test', onSendSequence: (seq) => sent.push(seq), preferences: prefs,
      }),
      harness,
      async ({ container }) => {
        const root = mustQuery(container, '[data-testid="terminal-mobile-controls"]')
        assert.equal(root.getAttribute('data-active-panel'), 'sendbox')
        await actClick(mustQuery<HTMLButtonElement>(root, '[data-testid="terminal-keybar-shortcuts-toggle"]'))
        assert.equal(
          mustQuery<HTMLButtonElement>(root, '[data-testid="terminal-shortcut-deck-pin"]').getAttribute('aria-pressed'),
          'true',
        )
        await actClick(mustQuery<HTMLButtonElement>(root, '[data-testid="terminal-shortcut-deck-item-kb-shift-tab"]'))
        assert.deepEqual(sent, ['\x1b[Z'])
        assert.equal(root.getAttribute('data-active-panel'), 'shortcuts')
      },
    )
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
    await withMountedTerminal(
      React.createElement(MobileControls, { terminalId: 'term-oskb', osKeyboardOpen: true, onSendSequence: () => {} }),
      createHarness({ locale: 'zh-CN' }),
      ({ container }) => {
        const root = mustQuery(container, '[data-testid="terminal-mobile-controls"]')
        assert.equal(root.getAttribute('data-expanded'), 'true')
        assert.ok(
          root.querySelector('[data-testid="terminal-mobile-keybar-keys"]')
            ?.classList.contains('term-mobile-keybar-keys--grid'),
        )
        mustQuery(root, '[data-testid="terminal-keybar-collapse-toggle"]')
        mustQuery(root, '[data-testid="terminal-keybar-alt"]')
        mustQuery(root, '[data-testid="terminal-keybar-ctrl"]')
      },
    )

    // 3. Unified TerminalShortcutsDrawer: Command -> Multi-Step lossless promotion, Back button, and auto-suggested label
    const drawerHarness = createHarness({
      locale: 'zh-CN',
      docs: { [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PREFERENCES_DOC}`]: parsePreferencesDoc(undefined) },
    })
    let drawerClosed = 0
    await withMountedTerminal(
      React.createElement(TerminalShortcutsDrawer, {
        open: true, inline: true, initialTab: 'macros', onClose: () => { drawerClosed += 1 },
      }),
      drawerHarness,
      async ({ container }) => {
        await actClick(mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-kb-new-btn"]'))
        await actType(mustQuery<HTMLTextAreaElement>(container, '[data-testid="terminal-kb-command-input"]'), '/review')
        assert.equal(mustQuery<HTMLInputElement>(container, '[data-testid="terminal-kb-label-input"]').value, '/review')

        await actClick(mustButtonByText(container, '多步序列'))
        const timeline = mustQuery(container, '[data-testid="terminal-kb-timeline"]')
        assert.equal(timeline.querySelectorAll('button.term-kb-step-chip').length, 3)

        await actClick(mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-kb-back-btn"]'))
        assert.equal(drawerClosed, 0)
        mustQuery(container, '[data-testid="terminal-kb-new-btn"]')

        // 4. Highlighted toggle chips never render redundant check/plus selection icons (Mobile Keybar tab)
        await actClick(mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-shortcuts-tab-keybar"]'))
        const activeChips = container.querySelectorAll('button.helmx-toggle-chip--selected')
        assert.ok(activeChips.length > 0, 'keybar library should show highlighted active chips')
        for (const chip of activeChips) {
          assert.ok(chip.querySelector('svg.lucide-check') === null, 'no redundant check icon')
          assert.ok(chip.querySelector('svg.lucide-plus') === null, 'no redundant plus icon')
        }
        const quickInputChip = mustButtonByText(container, '快捷输入', 'button.helmx-toggle-chip')
        assert.ok(quickInputChip.classList.contains('helmx-toggle-chip--selected'))
        assert.ok(quickInputChip.querySelector('svg.lucide-message-square') !== null)
        const altKeybarChip = mustButtonByText(container, 'Alt', 'button.helmx-toggle-chip')
        assert.ok(altKeybarChip.classList.contains('helmx-toggle-chip--selected'))
        assert.ok(altKeybarChip.querySelector('svg') === null)
      },
    )
  })

  test('SendBox preserves draft per terminal across close/reopen, mode switch, reload flush, and consumes pendingInsert once', async () => {
    for (const [val, expected] of [
      ['hello\nworld', 'hello\nworld'], ['', ''], [null, undefined], [42, undefined], [['a'], undefined],
    ] as const) {
      assert.equal(parsePersistedSendBoxDraft(val), expected)
    }

    const rawStorage = new Map<string, string>()
    const mockLocalStorage: UiStateStorageLike = {
      get length() { return rawStorage.size },
      key: (i) => [...rawStorage.keys()][i] ?? null,
      getItem: (k) => rawStorage.get(k) ?? null,
      setItem: (k, v) => { rawStorage.set(k, v) },
      removeItem: (k) => { rawStorage.delete(k) },
    }
    const makeDraftHarness = () => {
      const h = createHarness({
        locale: 'zh-CN',
        docs: {
          [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PREFERENCES_DOC}`]: parsePreferencesDoc({
            keybindings: [{
              id: 'kb-fill-draft', label: 'Fill Draft', target: 'sendbox', steps: [{ kind: 'text', value: ' --watch' }],
            }],
            mobileToolbarIds: ['sendbox', 'kb:kb-fill-draft'],
          }),
        },
      })
      h.uiStore = new UiStateStore({ localStorage: mockLocalStorage, sessionStorage: null, autoBindUnload: false })
      return h
    }

    const harness = makeDraftHarness()
    const reloadedHarness = makeDraftHarness()
    const sent: string[] = []

    try {
      await withMountedTerminal(
        React.createElement(SendBox, {
          terminalId: 'term-draft-a', mode: 'desktop', autoFocus: true, onSendSequence: (seq) => sent.push(seq),
        }),
        harness,
        async ({ container }) => {
          const ta = mustQuery<HTMLTextAreaElement>(container, '[data-testid="terminal-sendbox-input"]')
          await actType(ta, 'pnpm test:unit\n# line 2')
          assert.equal(ta.value, 'pnpm test:unit\n# line 2')
        },
      )

      await withMountedTerminal(
        React.createElement(SendBox, {
          terminalId: 'term-draft-a', mode: 'desktop', autoFocus: true, onSendSequence: (seq) => sent.push(seq),
        }),
        harness,
        ({ container }) => {
          const ta = mustQuery<HTMLTextAreaElement>(container, '[data-testid="terminal-sendbox-input"]')
          assert.equal(ta.value, 'pnpm test:unit\n# line 2')
          assert.equal(ta.selectionStart, 'pnpm test:unit\n# line 2'.length)
          assert.equal(ta.selectionEnd, 'pnpm test:unit\n# line 2'.length)
        },
      )

      await withMountedTerminal(
        React.createElement(SendBox, {
          terminalId: 'term-draft-b', mode: 'desktop', onSendSequence: (seq) => sent.push(seq),
        }),
        harness,
        ({ container }) => {
          assert.equal(mustQuery<HTMLTextAreaElement>(container, '[data-testid="terminal-sendbox-input"]').value, '')
        },
      )

      harness.uiStore.flushAll()
      assert.ok(rawStorage.size > 0, 'flushed draft should be stored in localStorage')
      const reloadedAfterFlush = makeDraftHarness()
      try {
        await withMountedTerminal(
          React.createElement(MobileControls, {
            terminalId: 'term-draft-a', visibility: 'show', onSendSequence: (seq) => sent.push(seq),
          }),
          reloadedAfterFlush,
          async ({ container }) => {
            const toggleSendBoxBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
              (b) => b.getAttribute('aria-label') === '快捷输入',
            )
            assert.ok(toggleSendBoxBtn !== undefined)
            const ta1 = mustQuery<HTMLTextAreaElement>(container, '[data-testid="terminal-sendbox-input"]')
            assert.equal(ta1.value, 'pnpm test:unit\n# line 2')
            assert.ok(document.activeElement !== ta1)

            await actType(ta1, 'pnpm vitest')
            await actClick(toggleSendBoxBtn)
            assert.ok(container.querySelector('[data-testid="terminal-sendbox-input"]') === null)
            await actClick(toggleSendBoxBtn)
            const ta2 = mustQuery<HTMLTextAreaElement>(container, '[data-testid="terminal-sendbox-input"]')
            assert.equal(ta2.value, 'pnpm vitest')

            await actClick(mustButtonByText(container, 'Fill Draft'))
            assert.equal(ta2.value, 'pnpm vitest --watch')

            await actClick(toggleSendBoxBtn)
            assert.ok(container.querySelector('[data-testid="terminal-sendbox-input"]') === null)
            await actClick(toggleSendBoxBtn)
            const ta3 = mustQuery<HTMLTextAreaElement>(container, '[data-testid="terminal-sendbox-input"]')
            assert.equal(ta3.value, 'pnpm vitest --watch')

            await actKey(ta3, 'Enter')
            await actFlush(60)
            assert.equal(ta3.value, '')
            assert.equal(
              [...rawStorage.keys()].some((k) => k.includes('sendbox-draft')),
              false,
              'sending clears persisted draft key from localStorage',
            )
          },
        )
      } finally {
        reloadedAfterFlush.uiStore.dispose()
      }
    } finally {
      harness.uiStore.dispose()
      reloadedHarness.uiStore.dispose()
    }
  })

  test('extractSlashShortcutContext and filterSlashKeybindings enforce leading-only trigger, label-only ranking, preset grouping, and mode visibility', () => {
    for (const [input, expected] of [
      ['/', { query: '' }], ['/com', { query: 'com' }],
      ['/compact', { query: 'compact' }], ['/代码审查', { query: '代码审查' }],
      ['', null], ['/usr/local', null], ['/compact focus', null],
      ['cd /tmp', null], [' /', null], ['/a\nb', null], ['@src/index.ts', null],
    ] as const) {
      assert.deepEqual(extractSlashShortcutContext(input), expected)
    }

    const sampleBindings = [
      makeKeybindingItem({
        id: 'custom-1733812345', label: '代码审查', icon: 'sparkles', target: 'sendbox',
        steps: [{ kind: 'text', value: '请检查 model 层和 status 状态机与 git diff' }],
      }),
      makeKeybindingItem({
        id: 'kb-shift-tab', label: 'Shift+Tab', icon: 'zap', steps: [{ kind: 'key', value: 'BTab' }],
      }),
      makeKeybindingItem({
        id: 'kb-compact', label: '/compact', icon: 'sparkles', processes: ['claude'],
        steps: [
          { kind: 'text', value: '/compact' },
          { kind: 'delay', value: '40', delayMs: 40 },
          { kind: 'key', value: 'Enter' },
        ],
      }),
      makeKeybindingItem({
        id: 'kb-codex-check', label: 'check-comp', icon: 'code', processes: ['codex'],
        steps: [{ kind: 'text', value: 'check' }],
      }),
      makeKeybindingItem({
        id: 'kb-comp-exact', label: 'comp', icon: 'check', steps: [{ kind: 'text', value: 'comp' }],
      }),
      makeKeybindingItem({
        id: 'kb-enter', label: 'Enter', icon: 'corner-down-left', showInDesktop: false,
        steps: [{ kind: 'key', value: 'Enter' }],
      }),
    ]

    const desktopAll = filterSlashKeybindings(sampleBindings, '', { mode: 'desktop', activePresetId: 'claude' })
    assert.equal(desktopAll.flat.some((kb) => kb.id === 'kb-enter'), false)
    assert.equal(desktopAll.hasScoped, true)
    assert.deepEqual(desktopAll.others, [], 'empty slash query keeps unrelated process shortcuts hidden')
    assert.equal(desktopAll.flat.some((kb) => kb.id === 'kb-codex-check'), false)

    const mobileAll = filterSlashKeybindings(sampleBindings, '', { mode: 'mobile', activePresetId: 'claude' })
    assert.equal(mobileAll.flat.some((kb) => kb.id === 'kb-enter'), true)

    for (const q of ['custom', '1733', '40ms', 'model', 'status', 'diff']) {
      assert.equal(filterSlashKeybindings(sampleBindings, q, { mode: 'desktop' }).flat.length, 0)
    }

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
        makeKeybindingItem({
          id: 'kb-slot-diff', label: 'Diff Review', icon: 'sparkles', target: 'sendbox', processes: ['claude'],
          steps: [{ kind: 'text', value: 'Review {{branch:main|dev}} file {{target@file}} focus {{topic}}' }],
        }),
        makeKeybindingItem({
          id: 'kb-plain-snippet', label: 'Git Status', target: 'sendbox',
          steps: [{ kind: 'text', value: 'git status -sb' }],
        }),
      ],
      mobileToolbarIds: [...DEFAULT_MOBILE_TOOLBAR_IDS],
      updatedAt: 1,
    }
    const harness = createHarness({
      locale: 'zh-CN',
      docs: { [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PREFERENCES_DOC}`]: prefs },
    })

    try {
      await withMountedTerminal(
        React.createElement(SendBox, {
          mode: 'desktop', terminalId: 'term-slot-1', nodeId: 'local', activePresetId: 'claude',
          preferencesOverride: prefs,
          onSendSequence: (seq) => sent.push(seq),
          onOpenShortcutsManager: () => { openedManagerCount += 1 },
          onSaveDraftAsMacro: (draft) => { savedDraftText = draft },
        }),
        harness,
        async ({ container }) => {
          // 1. Trigger via `/` completion -> opens shared compact TemplateSlotComposer
          await actType(mustQuery<HTMLTextAreaElement>(container, '[data-testid="terminal-sendbox-input"]'), '/Diff')
          await actClick(
            mustQuery<HTMLButtonElement>(document.body, '[data-testid="terminal-sendbox-slash"] [role="option"]'),
          )

          const slotComposer = mustQuery(
            container, '[data-testid="terminal-sendbox-template-slots"] [data-template-slot-composer="true"]',
          )
          assert.equal(slotComposer.getAttribute('data-compact'), 'true')
          assert.equal(container.querySelectorAll('select').length, 0, 'zero native <select>')
          mustQuery(slotComposer, '[data-slot-name="branch"][data-slot-kind="enum"]')
          mustQuery(slotComposer, '[data-slot-name="target"][data-slot-format="file"]')

          // 2. Clicking Send before filling required slots blocks dispatch and shows missing error
          const sendBtn = mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-sendbox-send"]')
          assert.equal(sendBtn.disabled, false)
          await actClick(sendBtn, 50)
          assert.equal(sent.length, 0, 'missing required slot prevents sending')
          assert.ok((slotComposer.querySelector('.template-slot-error')?.textContent ?? '').includes('target'))

          // 3. Fill required slots and submit
          await actType(mustQuery<HTMLInputElement>(slotComposer, '[data-slot-name="target"] input'), 'src/index.ts')
          await actType(mustQuery<HTMLInputElement>(slotComposer, 'input[data-slot-name="topic"]'), 'error handling')
          await actClick(sendBtn, 60)
          assert.ok(sent.some((chunk) => chunk.includes('Review main file src/index.ts focus error handling')))
          assert.ok(sent.includes('\r'))
          assert.ok(container.querySelector('[data-testid="terminal-sendbox-template-slots"]') === null)

          // 4. Open `+` menu -> pick slotted snippet -> Edit as text -> save draft & manage shortcuts
          const addBtn = mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-sendbox-add-menu"]')
          await act(async () => {
            addBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
            addBtn.click()
          })
          await actClick(mustQuery(document.body, '[data-testid="terminal-sendbox-snippet-kb-slot-diff"]'))
          mustQuery(container, '[data-testid="terminal-sendbox-template-slots"]')

          await actClick(mustQuery<HTMLButtonElement>(container, '.template-slot-edit-btn'), 15)
          assert.equal(
            mustQuery<HTMLTextAreaElement>(container, '[data-testid="terminal-sendbox-input"]').value,
            'Review main file  focus ',
          )

          await act(async () => {
            addBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
          })
          await actClick(mustQuery(document.body, '[data-testid="terminal-sendbox-save-snippet"]'))
          assert.equal(savedDraftText, 'Review main file  focus ')
          assert.equal(addBtn.getAttribute('data-state'), 'closed')

          await act(async () => {
            addBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
          })
          await actClick(mustQuery(document.body, '[data-testid="terminal-sendbox-manage-snippets"]'))
          assert.equal(openedManagerCount, 1)
        },
      )
    } finally {
      harness.uiStore.dispose()
    }
  })

  test('TerminalShortcutsDrawer seeds sendbox macro creation from SendBox draft and exposes filtered TemplateSlotBuilderPopover', async () => {
    const harness = createHarness({ locale: 'zh-CN' })
    try {
      await withMountedTerminal(
        React.createElement(TerminalShortcutsDrawer, {
          open: true, inline: true, initialTab: 'macros',
          initialCreateSeed: { text: 'git diff {{base:main|dev}}', process: 'claude' },
          onClose: () => {},
        }),
        harness,
        ({ container }) => {
          const commandInput = mustQuery<HTMLTextAreaElement>(
            container, '[data-testid="terminal-kb-command-input"]', 'create editor opens pre-seeded in command mode',
          )
          assert.equal(commandInput.value, 'git diff {{base:main|dev}}')
          mustQuery<HTMLButtonElement>(
            container, '.helmx-md-slot-trigger', 'TemplateSlotBuilderPopover shown for sendbox macros',
          )
        },
      )
    } finally {
      harness.uiStore.dispose()
    }
  })

  test('Process-scoped shortcuts auto-follow activeProcess, support manual process override in DesktopShortcutPopover, and allow custom process names in TerminalShortcutsDrawer', async () => {
    const savedPayloads: unknown[] = []
    const prefs: TerminalPreferencesDoc = {
      keybindings: [
        makeKeybindingItem({
          id: 'kb-common-esc', label: 'Esc', icon: 'shield', steps: [{ kind: 'key', value: 'Escape' }],
        }),
        makeKeybindingItem({
          id: 'kb-pi-tree', label: '/tree', icon: 'sparkles', processes: ['pi'],
          steps: [{ kind: 'text', value: '/tree' }, { kind: 'key', value: 'Enter' }],
        }),
        makeKeybindingItem({
          id: 'kb-agy-plan', label: '/plan', icon: 'code', processes: ['agy'],
          steps: [{ kind: 'text', value: '/plan' }, { kind: 'key', value: 'Enter' }],
        }),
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

    function PopoverHarness(): React.JSX.Element {
      const [override, setOverride] = React.useState<string | null>(null)
      return React.createElement(DesktopShortcutPopover, {
        open: true, activePresetId: 'shell', activeProcess: 'pi',
        processOverride: override, onProcessOverrideChange: setOverride,
        preferencesOverride: prefs, onSendSequence: () => {},
      })
    }

    const listTexts = () =>
      [...document.body.querySelectorAll('.term-shortcut-popover-list button')].map((b) => b.textContent ?? '')

    try {
      await withMountedTerminal(React.createElement(PopoverHarness), harness, async () => {
        mustQuery(
          document.body, '[data-testid="terminal-desktop-process-switcher"]', 'process switcher chips render',
        )
        const initialTexts = listTexts()
        assert.ok(initialTexts.some((t) => t.includes('/tree')))
        assert.ok(initialTexts.some((t) => t.includes('Esc')))
        assert.equal(initialTexts.some((t) => t.includes('/plan')), false)

        await actClick(mustQuery<HTMLButtonElement>(document.body, '[data-testid="terminal-process-chip-agy"]'))
        const agyTexts = listTexts()
        assert.ok(agyTexts.some((t) => t.includes('/plan')))
        assert.ok(agyTexts.some((t) => t.includes('Esc')))
        assert.equal(agyTexts.some((t) => t.includes('/tree')), false)

        await actClick(mustQuery<HTMLButtonElement>(document.body, '[data-testid="terminal-process-chip-all"]'))
        const allTexts = listTexts()
        assert.ok(allTexts.some((t) => t.includes('/tree')))
        assert.ok(allTexts.some((t) => t.includes('/plan')))
      })

      await withMountedTerminal(
        React.createElement(TerminalShortcutsDrawer, {
          open: true, inline: true, initialTab: 'macros', preferencesOverride: prefs, onClose: () => {},
        }),
        harness,
        async ({ container }) => {
          await actClick(mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-kb-filter-pi"]'))
          await actClick(mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-kb-new-btn"]'))
          const piSelectedChip = mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-kb-process-chip-pi"]')
          assert.equal(piSelectedChip.getAttribute('aria-pressed'), 'true')

          await actType(
            mustQuery<HTMLTextAreaElement>(container, '[data-testid="terminal-kb-command-input"]'),
            '/model',
          )
          await actType(
            mustQuery<HTMLInputElement>(container, '[data-testid="terminal-kb-process-custom-input"]'),
            '/usr/bin/VIM',
          )
          await actClick(mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-kb-process-custom-add"]'))
          await actClick(mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-kb-save-btn"]'))

          assert.equal(savedPayloads.length, 1)
          const savedList = (savedPayloads[0] as { keybindings: TerminalKeybinding[] }).keybindings
          assert.deepEqual(savedList.at(-1)?.processes, ['pi', 'vim'])
        },
      )
    } finally {
      harness.uiStore.dispose()
    }
  })

  test('real @xterm/xterm on touch devices leaves touchstart/touchmove/touchend un-prevented so closing SendBox restores tap-to-focus keyboard and avoids phantom arrow keys', async () => {
    ensureHappyDom()
    const win = window as unknown as Record<string, unknown>
    const hadOwnOnTouchStart = Object.prototype.hasOwnProperty.call(win, 'ontouchstart')
    const prevOnTouchStart = win['ontouchstart']
    const navProto = Object.getPrototypeOf(navigator) as Record<string, unknown>
    const prevMaxTouchDesc = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints')
    const prevProtoMaxTouchDesc = Object.getOwnPropertyDescriptor(navProto, 'maxTouchPoints')
    const canvasProto = HTMLCanvasElement.prototype as unknown as Record<string, unknown>
    const prevGetContextDesc = Object.getOwnPropertyDescriptor(canvasProto, 'getContext')
    const offscreenCtor = (globalThis as Record<string, unknown>)['OffscreenCanvas'] as
      | { prototype?: Record<string, unknown> }
      | undefined
    const offscreenProto = offscreenCtor?.prototype
    const prevOffscreenGetContextDesc = offscreenProto
      ? Object.getOwnPropertyDescriptor(offscreenProto, 'getContext')
      : undefined
    const fakeCanvasCtx = () => ({
      font: '',
      measureText: (text: string) => ({ width: text.length * 8 }),
      clearRect: () => {},
      fillRect: () => {},
      fillText: () => {},
      save: () => {},
      restore: () => {},
      scale: () => {},
    })

    Object.defineProperty(win, 'ontouchstart', { value: null, configurable: true, writable: true })
    Object.defineProperty(navigator, 'maxTouchPoints', { value: 5, configurable: true })
    Object.defineProperty(canvasProto, 'getContext', {
      configurable: true,
      writable: true,
      value: fakeCanvasCtx,
    })
    if (offscreenProto) {
      Object.defineProperty(offscreenProto, 'getContext', {
        configurable: true,
        writable: true,
        value: fakeCanvasCtx,
      })
    }

    const makeTouch = (target: EventTarget, x: number, y: number, id = 1) => ({
      identifier: id,
      target,
      clientX: x,
      clientY: y,
      pageX: x,
      pageY: y,
      screenX: x,
      screenY: y,
      radiusX: 1,
      radiusY: 1,
      rotationAngle: 0,
      force: 1,
    })

    const makeTouchList = (items: ReadonlyArray<ReturnType<typeof makeTouch>>) => {
      const list = [...items] as unknown as TouchList & { item: (i: number) => Touch | null }
      list.item = (i: number) => (items[i] as unknown as Touch | undefined) ?? null
      return list
    }

    const makeDocTouchEvent = (
      type: 'touchstart' | 'touchmove' | 'touchend',
      target: EventTarget,
      x: number,
      y: number,
    ): Event => {
      const ev = new Event(type, { bubbles: true, cancelable: true })
      const touch = makeTouch(target, x, y)
      const activeList = type === 'touchend' ? makeTouchList([]) : makeTouchList([touch])
      const changedList = makeTouchList([touch])
      Object.defineProperty(ev, 'touches', { value: activeList, configurable: true })
      Object.defineProperty(ev, 'targetTouches', { value: activeList, configurable: true })
      Object.defineProperty(ev, 'changedTouches', { value: changedList, configurable: true })
      return ev
    }

    const req = createRequire(import.meta.url)
    const xtermPkgDir = path.dirname(req.resolve('@xterm/xterm/package.json'))
    const xtermMjsUrl = `${pathToFileURL(path.join(xtermPkgDir, 'lib/xterm.mjs')).href}?touch-guard=${Date.now()}`
    const xtermJsPath = path.join(xtermPkgDir, 'lib/xterm.js')

    const xtermMjsMod = (await import(xtermMjsUrl)) as { Terminal: typeof import('@xterm/xterm').Terminal }
    // Load CJS entry fresh as well so both module and main outputs are verified under touch detection.
    delete req.cache[xtermJsPath]
    const xtermCjsMod = req(xtermJsPath) as { Terminal: typeof import('@xterm/xterm').Terminal }

    const verifyTerminalEntry = async (
      TerminalCtor: typeof import('@xterm/xterm').Terminal,
      label: string,
    ): Promise<void> => {
      const host = document.createElement('div')
      document.body.appendChild(host)
      const term = new TerminalCtor({ cols: 80, rows: 24, scrollback: 0 })
      const emittedData: string[] = []
      const dataSub = term.onData((data) => emittedData.push(data))
      const harness = createHarness({ locale: 'zh-CN' })
      try {
        term.open(host)
        const screenEl = mustQuery<HTMLElement>(host, '.xterm-screen', `${label}: .xterm-screen exists`)
        const textarea = term.textarea
        assert.ok(textarea !== undefined && textarea !== null, `${label}: helper textarea exists`)

        // 1. Touch tap must NOT be defaultPrevented by xterm Gesture so mobile browsers synthesize mousedown/click.
        const tapStart = makeDocTouchEvent('touchstart', screenEl, 40, 40)
        screenEl.dispatchEvent(tapStart)
        assert.equal(tapStart.defaultPrevented, false, `${label}: touchstart must not call preventDefault()`)

        const tapEnd = makeDocTouchEvent('touchend', screenEl, 40, 40)
        screenEl.dispatchEvent(tapEnd)
        assert.equal(tapEnd.defaultPrevented, false, `${label}: touchend must not call preventDefault()`)

        // 2. Horizontal swipe (e.g. sidebar drawer gesture) with slight vertical jitter must NOT be
        //    intercepted or translated into phantom Up/Down arrow keys (\x1b[A / \x1b[B) on scrollback:0.
        const swipeStart = makeDocTouchEvent('touchstart', screenEl, 20, 100)
        const swipeMove = makeDocTouchEvent('touchmove', screenEl, 120, 140)
        const swipeEnd = makeDocTouchEvent('touchend', screenEl, 120, 140)
        screenEl.dispatchEvent(swipeStart)
        screenEl.dispatchEvent(swipeMove)
        screenEl.dispatchEvent(swipeEnd)
        assert.equal(swipeMove.defaultPrevented, false, `${label}: horizontal touchmove must not be prevented by xterm`)
        assert.deepEqual(emittedData, [], `${label}: swipe must not inject phantom arrow keys into PTY`)

        // 3. Full MobileControls flow: SendBox starts open (textarea locked) -> user closes SendBox ->
        //    mobile tap synthesizes mousedown/click only when touch events aren't prevented -> textarea focuses.
        await withMountedTerminal(
          React.createElement(MobileControls, {
            visibility: 'show',
            isVisible: true,
            defaultSendBoxOpen: true,
            terminalId: `term-touch-${label}`,
            getXterm: () => term,
            onSendSequence: () => {},
          }),
          harness,
          async ({ container }) => {
            assert.equal(textarea.readOnly, true, `${label}: textarea locked while SendBox open`)
            assert.equal(textarea.inputMode, 'none')

            await actClick(mustQuery<HTMLButtonElement>(container, '[data-testid="terminal-keybar-sendbox-toggle"]'))
            assert.equal(textarea.readOnly, false, `${label}: textarea unlocked after closing SendBox`)
            assert.equal(textarea.inputMode, 'text')
            textarea.blur()
            assert.ok(document.activeElement !== textarea)

            const ts = makeDocTouchEvent('touchstart', screenEl, 60, 60)
            screenEl.dispatchEvent(ts)
            const te = makeDocTouchEvent('touchend', screenEl, 60, 60)
            screenEl.dispatchEvent(te)
            // Mirror mobile browser rule: compatibility mousedown/mouseup/click are synthesized
            // ONLY when neither touchstart nor touchend was defaultPrevented.
            if (!ts.defaultPrevented && !te.defaultPrevented) {
              screenEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
              screenEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }))
              screenEl.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
            }
            assert.ok(
              document.activeElement === textarea,
              `${label}: tapping terminal after closing SendBox must focus xterm textarea to open OS keyboard`,
            )
          },
        )
      } finally {
        harness.uiStore.dispose()
        dataSub.dispose()
        term.dispose()
        host.remove()
      }
    }

    try {
      await verifyTerminalEntry(xtermMjsMod.Terminal, 'xterm.mjs')
      await verifyTerminalEntry(xtermCjsMod.Terminal, 'xterm.js')
    } finally {
      delete req.cache[xtermJsPath]
      if (hadOwnOnTouchStart) {
        Object.defineProperty(win, 'ontouchstart', { value: prevOnTouchStart, configurable: true, writable: true })
      } else {
        delete win['ontouchstart']
      }
      if (prevMaxTouchDesc) {
        Object.defineProperty(navigator, 'maxTouchPoints', prevMaxTouchDesc)
      } else {
        delete (navigator as unknown as Record<string, unknown>)['maxTouchPoints']
        if (prevProtoMaxTouchDesc) Object.defineProperty(navProto, 'maxTouchPoints', prevProtoMaxTouchDesc)
      }
      if (prevGetContextDesc) {
        Object.defineProperty(canvasProto, 'getContext', prevGetContextDesc)
      } else {
        delete canvasProto['getContext']
      }
      if (offscreenProto) {
        if (prevOffscreenGetContextDesc) {
          Object.defineProperty(offscreenProto, 'getContext', prevOffscreenGetContextDesc)
        } else {
          delete offscreenProto['getContext']
        }
      }
    }
  })
})
