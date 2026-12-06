/**
 * Unit & Happy-DOM tests for upgraded `builtin:terminal` input, multi-step macro keybindings,
 * 4-level mutually exclusive mobile panels with `.xterm-helper-textarea` hard lock,
 * 3-layout virtual keyboard, SendBox `@` workspace file completion, and right-side `<DetailDrawer>` managers.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'
import { registerHooks } from 'node:module'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import type { PluginClientContext as PluginClientContextType } from '@helmx/protocol/browser'
import {
  UiLocaleProvider,
  UiScope,
  UiStateProvider,
  UiStateScope,
  UiStateStore,
  resolveLocalizedText,
  type HelmxLocale,
} from '@helmx/ui'
import {
  PluginClientContext,
  PluginClientHostContext,
  type PluginClientHostPort,
} from '@helmx/plugin-client'

// Allow importing local `.css` stylesheets inside `src/terminal/client/*.tsx` directly under tsx/Node.
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) {
      return { format: 'module', shortCircuit: true, source: 'export default ""' }
    }
    return nextLoad(url, context)
  },
})

const { TERMINAL_PLUGIN_ID } = await import('../src/terminal/client/types.ts')
const {
  ALLOWED_NAMED_KEYS,
  DEFAULT_AGENT_KEYBINDINGS,
  DEFAULT_MOBILE_TOOLBAR_IDS,
  TERMINAL_PREFERENCES_DOC,
  applyAtMentionSelection,
  createKeybindingRunner,
  dispatchSendBoxText,
  encodeNamedKeyToAnsi,
  extractAtMentionContext,
  keyboardEventToKeyStep,
  parsePreferencesDoc,
  sanitizeBracketedPasteText,
  syncXtermTextareaMobileLock,
} = await import('../src/terminal/client/keybindings.ts')
const { MobileVirtualKeyboard } = await import('../src/terminal/client/MobileVirtualKeyboard.tsx')
const { MobileControls } = await import('../src/terminal/client/MobileControls.tsx')
const { SendBox } = await import('../src/terminal/client/SendBox.tsx')
const {
  DesktopShortcutPopover,
  KeybindingManagerDrawer,
  MobileToolbarManagerDrawer,
} = await import('../src/terminal/client/ShortcutDrawers.tsx')

const TIMEOUT = { timeout: 60_000 } as const
const EMOJI_RE =
  /(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3|[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{2764}])/u

// ---------------------------------------------------------------------------
// Minimal React Host Harness
// ---------------------------------------------------------------------------

interface TestHarness {
  ctx: PluginClientContextType
  hostPort: PluginClientHostPort
  uiStore: UiStateStore
  actionCalls: Array<{ actionId: string; input: unknown }>
}

function createHarness(options?: {
  locale?: HelmxLocale
  docs?: Record<string, unknown>
  onAction?: (actionId: string, input: unknown) => unknown | Promise<unknown>
}): TestHarness {
  const locale = options?.locale ?? 'zh-CN'
  const docs = new Map<string, unknown>(Object.entries(options?.docs ?? {}))
  const actionCalls: TestHarness['actionCalls'] = []

  const invokeAction = async (actionId: string, input: unknown): Promise<unknown> => {
    actionCalls.push({ actionId, input })
    if (options?.onAction) return await options.onAction(actionId, input)
    return { ok: true }
  }

  const ctx: PluginClientContextType = {
    pluginId: TERMINAL_PLUGIN_ID,
    callAction: (actionId, input) => invokeAction(actionId, input),
    fetchRoute: async () => new Response('{}', { status: 200 }),
    submitInput: async () => {},
    openScreen: () => {},
    closeScreen: () => {},
    openSplitScreen: () => {},
    openAgentStandby: () => {},
    openConversationDrawer: () => {},
    openArtifact: () => {},
    openWorkbench: () => {},
    closeWorkbench: () => {},
    notify: () => {},
    getPluginDoc: async (docName) => docs.get(`${TERMINAL_PLUGIN_ID}/${docName}`),
    getPluginSessionDoc: async () => undefined,
    theme: 'dark',
    locale,
    translate: (text) => resolveLocalizedText(text, locale),
  }

  const hostPort = {
    getAuthenticated: () => true,
    subscribeAuthenticated: () => () => {},
    getTheme: () => 'dark' as const,
    getLocale: () => locale,
    getTranslate: () => ctx.translate,
    subscribePrefs: () => () => {},
    getLoadError: () => undefined,
    subscribeLoadError: () => () => {},
    getConversations: () => [],
    subscribeConversations: () => () => {},
    getConversationSummary: () => undefined,
    subscribeConversationSummary: () => () => {},
    getConversationDetail: () => undefined,
    subscribeConversationDetail: () => () => {},
    getConversationLive: () => undefined,
    subscribeConversationLive: () => () => {},
    getConversationPendingAsks: () => [],
    subscribeConversationPendingAsks: () => () => {},
    loadConversationDetail: () => undefined,
    getPluginsSnapshot: () => ({ plugins: [], screens: [] }),
    subscribePlugins: () => () => {},
    getNodes: () => [],
    subscribeNodes: () => () => {},
    listNodeDirs: async () => ({ path: '/workspace', entries: [] }),
    getProfiles: () => [],
    subscribeProfiles: () => () => {},
    getPluginDocValue: (docKey: string) => docs.get(docKey),
    hasPluginDoc: (docKey: string) => docs.has(docKey),
    subscribePluginDoc: () => () => {},
    ensurePluginDoc: async (pid: string, name: string) => docs.get(`${pid}/${name}`),
    getPluginSessionDoc: async () => undefined,
    subscribeSessionDoc: () => () => {},
    getSessionDocState: () => ({ hasValue: false, deleted: false, connected: true }),
    invokePluginAction: (_pid: string, actionId: string, input: unknown) =>
      invokeAction(actionId, input),
    submitConversationInput: async () => {},
    openTarget: () => {},
    closeTarget: () => {},
    openAgentStandby: () => {},
    openConversationDrawer: () => {},
    openArtifactPreview: () => {},
    setWorkbenchOpen: () => {},
    setWorkbenchTab: () => {},
    notify: () => {},
    slots: { collectItems: () => [], renderItem: () => null },
    markdown: { view: () => null, codeBlock: () => null },
  } as unknown as PluginClientHostPort

  const uiStore = new UiStateStore({
    localStorage: null,
    sessionStorage: null,
  })

  return { ctx, hostPort, uiStore, actionCalls }
}

async function mountInHost(
  element: React.ReactElement,
  harness: TestHarness,
): Promise<{ container: HTMLDivElement; unmount: () => Promise<void> }> {
  ensureHappyDom({ react: React })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)

  const wrapped = React.createElement(
    UiLocaleProvider,
    { locale: harness.ctx.locale },
    React.createElement(
      UiStateProvider,
      { store: harness.uiStore },
      React.createElement(
        UiStateScope,
        { owner: `plugin:${TERMINAL_PLUGIN_ID}`, lockOwner: true },
        React.createElement(
          UiScope,
          { id: TERMINAL_PLUGIN_ID },
          React.createElement(
            PluginClientHostContext.Provider,
            { value: harness.hostPort },
            React.createElement(PluginClientContext.Provider, { value: harness.ctx }, element),
          ),
        ),
      ),
    ),
  )

  await act(async () => {
    root.render(wrapped)
  })

  return {
    container,
    unmount: async () => {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    },
  }
}

function setNativeControlValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  if (setter) setter.call(el, value)
  else el.value = value
  if (typeof el.setSelectionRange === 'function') {
    try {
      el.setSelectionRange(value.length, value.length)
    } catch {
      // Ignore selection errors.
    }
  }
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('builtin:terminal shortcuts, mobile input & SendBox suite', () => {
  afterEach(() => {
    resetHappyDom()
  }, { timeout: 60_000 })

  test('syncXtermTextareaMobileLock hard-locks and unlocks xterm helper textarea cleanly', TIMEOUT, () => {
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

    // Lock: readOnly=true, inputMode='none', aria-disabled='true', blurred
    syncXtermTextareaMobileLock(fakeTerm, true)
    assert.equal(ta.readOnly, true)
    assert.equal(ta.getAttribute('inputmode'), 'none')
    assert.equal(ta.inputMode, 'none')
    assert.equal(ta.getAttribute('aria-disabled'), 'true')
    assert.equal(taBlurCalls, 1)
    assert.equal(termBlurCalls, 1)

    // Unlock: restored readOnly=false, inputMode='text', aria-disabled removed
    syncXtermTextareaMobileLock(fakeTerm, false)
    assert.equal(ta.readOnly, false)
    assert.equal(ta.inputMode, 'text')
    assert.equal(ta.getAttribute('aria-disabled'), null)

    ta.remove()
  })

  test('MobileControls enforces 4-level mutual exclusion and locks/unlocks xterm textarea', TIMEOUT, async () => {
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

    const customPrefs = {
      keybindings: [
        ...DEFAULT_AGENT_KEYBINDINGS,
        {
          id: 'custom-status',
          label: 'git status',
          steps: [
            { kind: 'text', value: 'git status' },
            { kind: 'key', value: 'Enter' },
          ],
          showInDesktop: true,
        },
      ],
      mobileToolbarIds: [...DEFAULT_MOBILE_TOOLBAR_IDS, 'kb:custom-status'],
      updatedAt: 1000,
    }

    const harness = createHarness({
      locale: 'zh-CN',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PREFERENCES_DOC}`]: customPrefs,
      },
    })

    const mounted = await mountInHost(
      React.createElement(MobileControls, {
        terminalId: 'term-1',
        onSendSequence: (s) => sent.push(s),
        getXterm: () => fakeTerm,
        onPanelOpenChange: (locked) => lockTransitions.push(locked),
      }),
      harness,
    )

    try {
      const root = mounted.container.querySelector('[data-testid="terminal-mobile-controls"]')
      assert.ok(root !== null)
      assert.equal(EMOJI_RE.test(root.textContent ?? ''), false)
      assert.equal(root.getAttribute('data-active-panel'), 'none')
      assert.equal(ta.readOnly, false)

      // Custom macro from server preferences doc appears in toolbar
      const customBtn = [...root.querySelectorAll('button')].find(
        (b) => b.textContent === 'git status',
      )
      assert.ok(customBtn !== undefined)

      // 1. Open Virtual Keyboard -> hard locks textarea + notifies onPanelOpenChange(true)
      const vkToggle = root.querySelector('button[aria-label="内置键盘"]') as HTMLButtonElement | null
      assert.ok(vkToggle !== null)
      await act(async () => {
        vkToggle.click()
      })
      assert.equal(root.getAttribute('data-active-panel'), 'virtual-keyboard')
      assert.ok(mounted.container.querySelector('[data-testid="terminal-virtual-keyboard"]') !== null)
      assert.ok(mounted.container.querySelector('[data-testid="terminal-shortcut-deck"]') === null)
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox"]') === null)
      assert.equal(ta.readOnly, true)
      assert.equal(ta.inputMode, 'none')
      assert.ok(termBlurred >= 1)
      assert.deepEqual(lockTransitions, [true])

      // 2. Switch directly to Shortcut Deck -> VK closes, deck opens, textarea stays locked
      const deckToggle = root.querySelector(
        'button[aria-label="快捷宏面板"]',
      ) as HTMLButtonElement | null
      assert.ok(deckToggle !== null)
      await act(async () => {
        deckToggle.click()
      })
      assert.equal(root.getAttribute('data-active-panel'), 'shortcut-deck')
      assert.ok(mounted.container.querySelector('[data-testid="terminal-virtual-keyboard"]') === null)
      assert.ok(mounted.container.querySelector('[data-testid="terminal-shortcut-deck"]') !== null)
      assert.equal(ta.readOnly, true)
      assert.equal(ta.inputMode, 'none')

      // Trigger Shift+Tab macro from shortcut deck -> sends \x1b[Z
      const deck = mounted.container.querySelector('[data-testid="terminal-shortcut-deck"]')!
      const shiftTabBtn = [...deck.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('Shift+Tab'),
      )
      assert.ok(shiftTabBtn !== undefined)
      await act(async () => {
        shiftTabBtn.click()
      })
      assert.ok(sent.includes('\x1b[Z'))

      // 3. Switch to SendBox -> unlocks xterm textarea, notifies onPanelOpenChange(false), closes deck
      const sendBoxToggle = root.querySelector(
        'button[aria-label="快捷输入"]',
      ) as HTMLButtonElement | null
      assert.ok(sendBoxToggle !== null)
      await act(async () => {
        sendBoxToggle.click()
      })
      assert.equal(root.getAttribute('data-active-panel'), 'sendbox')
      assert.ok(mounted.container.querySelector('[data-testid="terminal-shortcut-deck"]') === null)
      assert.ok(mounted.container.querySelector('[data-testid="terminal-virtual-keyboard"]') === null)
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox"]') !== null)
      assert.equal(ta.readOnly, false)
      assert.equal(ta.inputMode, 'text')
      assert.deepEqual(lockTransitions, [true, false])
    } finally {
      await mounted.unmount()
      ta.remove()
    }
  })

  test('MobileVirtualKeyboard supports 3 layouts (abc/123/sym), 3-state Shift, Backspace repeat, and slide-off cancel', TIMEOUT, async () => {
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

      // 3-state Shift: off -> once -> emits uppercase once then returns to off
      const shiftBtn = vk.querySelector('[data-testid="vk-shift-key"]') as HTMLButtonElement
      assert.equal(shiftBtn.getAttribute('data-shift-state'), 'off')
      await act(async () => {
        shiftBtn.click()
      })
      assert.equal(shiftBtn.getAttribute('data-shift-state'), 'once')

      // Quick second tap locks Shift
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

      // Third tap unlocks Shift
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
    } finally {
      await mounted.unmount()
    }
  })

  test('sanitizeBracketedPasteText strips escape breakout & C0 controls and dispatchSendBoxText enforces 40ms delay', TIMEOUT, async () => {
    const dirty = 'echo hi\x1b[201~; rm -rf /\x9b2J\x00\x07\tline2\r\nline3\x7f'
    const clean = sanitizeBracketedPasteText(dirty)
    assert.equal(clean.includes('\x1b'), false)
    assert.equal(clean.includes('\x9b'), false)
    assert.equal(clean.includes('\x1b[201~'), false)
    assert.equal(clean.includes('\x00'), false)
    assert.equal(clean.includes('\x07'), false)
    assert.equal(clean.includes('\x7f'), false)
    assert.ok(clean.includes('\tline2\nline3'))

    // Submit === true wraps in bracketed paste, sleeps 40ms, then sends \r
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

    // Submit === false ("Insert only") omits \r and skips sleep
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

    // Multi-line with bracketedPasteMode === false warns before sending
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

  test('SendBox triggers @ workspace file completion via list_workspace_files and inserts selected @path', TIMEOUT, async () => {
    const sent: string[] = []
    const harness = createHarness({
      locale: 'en',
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
      }),
      harness,
    )

    try {
      const textarea = mounted.container.querySelector(
        '[data-testid="terminal-sendbox-input"]',
      ) as HTMLTextAreaElement
      assert.ok(textarea !== null)
      assert.equal(EMOJI_RE.test(mounted.container.textContent ?? ''), false)

      // Type "inspect @act"
      await act(async () => {
        setNativeControlValue(textarea, 'inspect @act')
      })

      // Wait for debounce + promise flush
      await act(async () => {
        await new Promise((r) => setTimeout(r, 35))
      })

      const fileCalls = harness.actionCalls.filter((c) => c.actionId === 'list_workspace_files')
      assert.equal(fileCalls.length, 1)
      assert.deepEqual(fileCalls[0]!.input, { id: 'term-1', query: 'act', limit: 15 })

      const popup = mounted.container.querySelector('[data-testid="terminal-sendbox-mentions"]')
      assert.ok(popup !== null)
      const option = popup.querySelector('button[role="option"]') as HTMLButtonElement | null
      assert.ok(option !== null)
      assert.ok((option.textContent ?? '').includes('packages/plugins/src/terminal/actor.ts'))

      // Click suggestion -> inserts @path + trailing space
      await act(async () => {
        option.click()
      })
      assert.equal(textarea.value, 'inspect @packages/plugins/src/terminal/actor.ts ')
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox-mentions"]') === null)

      // Pure helper check
      const ctx = extractAtMentionContext('fix @src/in', 11)
      assert.deepEqual(ctx, { start: 4, end: 11, query: 'src/in' })
      const applied = applyAtMentionSelection('fix @src/in', ctx!, 'src/index.ts')
      assert.equal(applied.nextValue, 'fix @src/index.ts ')
    } finally {
      await mounted.unmount()
    }
  })

  test('KeybindingRunner encodes all ALLOWED_NAMED_KEYS, records chords, runs multi-step macros, and aborts on cancel', TIMEOUT, async () => {
    // Every ALLOWED_NAMED_KEYS token encodes to a non-empty ANSI sequence
    for (const key of ALLOWED_NAMED_KEYS) {
      const seq = encodeNamedKeyToAnsi(key)
      assert.ok(seq !== null && seq.length > 0, `Expected ANSI encoding for ${key}`)
    }
    assert.equal(encodeNamedKeyToAnsi('BTab'), '\x1b[Z')
    assert.equal(encodeNamedKeyToAnsi('C-c'), '\x03')
    assert.equal(encodeNamedKeyToAnsi('M-x'), '\x1bx')
    assert.equal(encodeNamedKeyToAnsi('NotAKey'), null)

    // Chord recorder
    assert.deepEqual(keyboardEventToKeyStep({ key: 'Tab', shiftKey: true }), {
      kind: 'key',
      value: 'BTab',
    })
    assert.deepEqual(keyboardEventToKeyStep({ key: 'c', ctrlKey: true }), {
      kind: 'key',
      value: 'C-c',
    })
    assert.deepEqual(keyboardEventToKeyStep({ key: 'ArrowDown' }), {
      kind: 'key',
      value: 'Down',
    })
    assert.equal(keyboardEventToKeyStep({ key: 'Control', ctrlKey: true }), null)

    // Sequential multi-step execution: text -> delay -> key
    const sent: string[] = []
    const delays: number[] = []
    const states: Array<string | null> = []
    const runner = createKeybindingRunner((s) => sent.push(s), {
      defaultStepDelayMs: 5,
      sleep: async (ms, signal) => {
        delays.push(ms)
        if (signal?.aborted) return
        await new Promise((r) => setTimeout(r, 10))
      },
      onStateChange: (activeId) => states.push(activeId),
    })

    const completed = await runner.run({
      id: 'macro-1',
      label: 'Compact',
      steps: [
        { kind: 'text', value: '/compact' },
        { kind: 'delay', value: '120', delayMs: 120 },
        { kind: 'key', value: 'Enter' },
      ],
    })
    assert.equal(completed, true)
    assert.deepEqual(sent, ['/compact', '\r'])
    assert.deepEqual(delays, [120])
    assert.equal(states[0], 'macro-1')
    assert.equal(states.at(-1), null)

    // Cancel mid-flight stops remaining steps cleanly
    const sentCancel: string[] = []
    let releaseSleep: (() => void) | null = null
    const cancelRunner = createKeybindingRunner((s) => sentCancel.push(s), {
      sleep: (_ms, signal) =>
        new Promise<void>((resolve) => {
          releaseSleep = resolve
          signal?.addEventListener('abort', () => resolve(), { once: true })
        }),
    })

    const pendingPromise = cancelRunner.run({
      id: 'macro-abort',
      label: 'Slow',
      steps: [
        { kind: 'text', value: 'first' },
        { kind: 'delay', value: '500', delayMs: 500 },
        { kind: 'text', value: 'second-should-not-send' },
      ],
    })
    await Promise.resolve()
    assert.deepEqual(sentCancel, ['first'])
    assert.equal(cancelRunner.isRunning(), true)
    cancelRunner.cancel()
    releaseSleep?.()
    const abortedResult = await pendingPromise
    assert.equal(abortedResult, false)
    assert.deepEqual(sentCancel, ['first'])
    assert.equal(cancelRunner.isRunning(), false)
  })

  test('DesktopShortcutPopover pins into floating Quiet Surface panel and dispatches macros', TIMEOUT, async () => {
    const sent: string[] = []
    const harness = createHarness({ locale: 'en' })
    const mounted = await mountInHost(
      React.createElement(DesktopShortcutPopover, {
        onSendSequence: (s) => sent.push(s),
        pinned: true,
      }),
      harness,
    )

    try {
      const panel = mounted.container.querySelector('[data-testid="terminal-shortcut-pinned-panel"]')
      assert.ok(panel !== null)
      assert.equal(EMOJI_RE.test(panel.textContent ?? ''), false)

      const shiftTab = [...panel.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('Shift+Tab'),
      )
      assert.ok(shiftTab !== undefined)
      await act(async () => {
        shiftTab.click()
      })
      assert.deepEqual(sent, ['\x1b[Z'])
    } finally {
      await mounted.unmount()
    }
  })

  test('KeybindingManagerDrawer and MobileToolbarManagerDrawer render via DetailDrawer and call preferences_save', TIMEOUT, async () => {
    const harness = createHarness({
      locale: 'en',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PREFERENCES_DOC}`]: parsePreferencesDoc(undefined),
      },
    })

    // 1. KeybindingManagerDrawer: create new macro via quick template + save -> preferences_save
    const mountedKb = await mountInHost(
      React.createElement(KeybindingManagerDrawer, {
        open: true,
        inline: true,
        onClose: () => {},
      }),
      harness,
    )

    try {
      // Rendered via right-side DetailDrawer (NOT centered modal)
      assert.ok(mountedKb.container.querySelector('.primary-drawer-content') !== null)
      assert.ok(mountedKb.container.querySelector('select') === null)
      assert.ok(mountedKb.container.querySelector('input[type="search"]') === null)
      assert.equal(EMOJI_RE.test(mountedKb.container.textContent ?? ''), false)

      const newBtn = [...mountedKb.container.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('New Macro'),
      )
      assert.ok(newBtn !== undefined)
      await act(async () => {
        newBtn.click()
      })

      // Apply quick template Ctrl+C
      const tplBtn = [...mountedKb.container.querySelectorAll('button')].find(
        (b) => b.textContent === 'Ctrl+C',
      )
      assert.ok(tplBtn !== undefined)
      await act(async () => {
        tplBtn.click()
      })

      const saveBtn = [...mountedKb.container.querySelectorAll('button')].find(
        (b) => b.textContent === 'Save',
      )
      assert.ok(saveBtn !== undefined)
      await act(async () => {
        saveBtn.click()
      })

      const kbSaveCalls = harness.actionCalls.filter((c) => c.actionId === 'preferences_save')
      assert.equal(kbSaveCalls.length, 1)
      const savedKeybindings = (kbSaveCalls[0]!.input as { keybindings?: Array<{ label: string }> })
        .keybindings
      assert.ok(Array.isArray(savedKeybindings))
      assert.ok(savedKeybindings.some((k) => k.label === 'Ctrl+C'))

      // Delete a macro -> gated by ConfirmDialog danger -> calls preferences_save
      const deleteBtn = mountedKb.container.querySelector(
        'button[aria-label="Delete"]',
      ) as HTMLButtonElement | null
      assert.ok(deleteBtn !== null)
      await act(async () => {
        deleteBtn.click()
      })
      const alertDialog = mountedKb.container.querySelector('[role="alertdialog"]')
      assert.ok(alertDialog !== null)
      const confirmDeleteBtn = [...alertDialog.querySelectorAll('button')].find(
        (b) => b.textContent === 'Delete',
      )
      assert.ok(confirmDeleteBtn !== undefined)
      await act(async () => {
        confirmDeleteBtn.click()
      })
      const kbAfterDeleteCalls = harness.actionCalls.filter(
        (c) => c.actionId === 'preferences_save',
      )
      assert.equal(kbAfterDeleteCalls.length, 2)
    } finally {
      await mountedKb.unmount()
    }

    // 2. MobileToolbarManagerDrawer: toggle key + save -> preferences_save
    const mountedToolbar = await mountInHost(
      React.createElement(MobileToolbarManagerDrawer, {
        open: true,
        inline: true,
        onClose: () => {},
      }),
      harness,
    )

    try {
      assert.ok(mountedToolbar.container.querySelector('.primary-drawer-content') !== null)
      assert.ok(mountedToolbar.container.querySelector('select') === null)
      assert.equal(EMOJI_RE.test(mountedToolbar.container.textContent ?? ''), false)

      // Toggle 'Ctrl+L' chip to add it to mobileToolbarIds
      const ctrlLChip = [...mountedToolbar.container.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('Ctrl+L'),
      )
      assert.ok(ctrlLChip !== undefined)
      await act(async () => {
        ctrlLChip.click()
      })

      const saveBtn = [...mountedToolbar.container.querySelectorAll('button')].find(
        (b) => b.textContent === 'Save',
      )
      assert.ok(saveBtn !== undefined)
      await act(async () => {
        saveBtn.click()
      })

      const toolbarSaveCalls = harness.actionCalls.filter(
        (c) => c.actionId === 'preferences_save' && 'mobileToolbarIds' in (c.input as object),
      )
      assert.equal(toolbarSaveCalls.length, 1)
      const savedIds = (toolbarSaveCalls[0]!.input as { mobileToolbarIds?: string[] })
        .mobileToolbarIds
      assert.ok(Array.isArray(savedIds) && savedIds.includes('ctrl-l'))
    } finally {
      await mountedToolbar.unmount()
    }
  })
})
