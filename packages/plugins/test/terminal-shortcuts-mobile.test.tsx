/**
 * Unit & Happy-DOM tests for `builtin:terminal` Quiet Surface input suite:
 * - Precision 7x2 mobile keybar (`data-expanded="true"`), Ctrl single-tap (`once`) &
 *   double-tap (`locked`), `y+↵` 40ms send, standard `Keyboard` icon, collapse toggle;
 * - Strict 3-level mutual exclusion (`none` / `sendbox` / `virtual-keyboard`) with
 *   `.xterm-helper-textarea` hard lock (`readOnly=true`, `inputMode='none'`, `blur()`);
 * - 3-layout virtual keyboard (`abc` / `123` / `sym` + `fn`), 3-state Shift, Backspace repeat,
 *   slide-off cancel;
 * - Composer-grade floating desktop & mobile `SendBox` (`@` button + restrained mentions popover,
 *   circular `arrow-up` Send button, `Escape` dismissal, bracketed-paste sanitization & 40ms delay).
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
  applyAtMentionSelection,
  dispatchSendBoxText,
  extractAtMentionContext,
  sanitizeBracketedPasteText,
  syncXtermTextareaMobileLock,
} = await import('../src/terminal/client/keybindings.ts')
const { MobileVirtualKeyboard } = await import('../src/terminal/client/MobileVirtualKeyboard.tsx')
const { MobileControls } = await import('../src/terminal/client/MobileControls.tsx')
const { SendBox } = await import('../src/terminal/client/SendBox.tsx')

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

describe('builtin:terminal precision 7x2 mobile keybar, virtual keyboard & Composer SendBox', () => {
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

  test('MobileControls renders precision 7x2 grid (14 cells), Ctrl single/double-tap lock, y+Enter 40ms send, collapse toggle, and 3-level mutual exclusion with xterm lock', TIMEOUT, async () => {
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
    let selectOpened = 0

    const harness = createHarness({ locale: 'zh-CN' })
    const mounted = await mountInHost(
      React.createElement(MobileControls, {
        terminalId: 'term-1',
        onSendSequence: (s) => sent.push(s),
        onOpenSelectMode: () => {
          selectOpened += 1
        },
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
      assert.equal(root.getAttribute('data-expanded'), 'true')
      assert.equal(ta.readOnly, false)

      // Precision 7x2 grid has exactly 14 equal-width cells
      const keysWrap = root.querySelector('[data-testid="terminal-mobile-keybar-keys"]')
      assert.ok(keysWrap !== null)
      assert.ok(keysWrap.classList.contains('term-mobile-keybar-keys--grid'))
      const cells = [...keysWrap.querySelectorAll('button.term-keycap')]
      assert.equal(cells.length, 14)

      // Collapse toggle switches to single-row scroll strip and back
      const collapseBtn = root.querySelector(
        '[data-testid="terminal-keybar-collapse-toggle"]',
      ) as HTMLButtonElement | null
      assert.ok(collapseBtn !== null)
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

      // y+↵ sends 'y', waits 40ms, then sends '\r'
      const yesEnterBtn = root.querySelector(
        '[data-testid="terminal-keybar-yes-enter"]',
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

      // Select button invokes onOpenSelectMode
      const selectBtn = root.querySelector(
        '[data-testid="terminal-keybar-select-btn"]',
      ) as HTMLButtonElement | null
      assert.ok(selectBtn !== null)
      await act(async () => {
        selectBtn.click()
      })
      assert.equal(selectOpened, 1)

      // 1. Open Virtual Keyboard -> hard locks textarea + renders standard Keyboard icon
      const vkToggle = root.querySelector(
        '[data-testid="terminal-keybar-vk-toggle"]',
      ) as HTMLButtonElement | null
      assert.ok(vkToggle !== null)
      assert.ok(vkToggle.querySelector('svg') !== null)
      await act(async () => {
        vkToggle.click()
      })
      assert.equal(root.getAttribute('data-active-panel'), 'virtual-keyboard')
      assert.ok(mounted.container.querySelector('[data-testid="terminal-virtual-keyboard"]') !== null)
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox"]') === null)
      assert.equal(ta.readOnly, true)
      assert.equal(ta.inputMode, 'none')
      assert.ok(termBlurred >= 1)
      assert.deepEqual(lockTransitions, [true])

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

      // Quick second tap locks Ctrl
      await act(async () => {
        ctrlBtn.click()
      })
      assert.equal(ctrlBtn.getAttribute('data-ctrl-mode'), 'locked')
      assert.ok(ctrlBtn.querySelector('.term-keycap-lock-bar') !== null)

      // Locked Ctrl persists across multiple keystrokes in Virtual Keyboard
      const vk = mounted.container.querySelector('[data-testid="terminal-virtual-keyboard"]')!
      const keyA = [...vk.querySelectorAll('button')].find((b) => b.textContent === 'a')!
      const keyC = [...vk.querySelectorAll('button')].find((b) => b.textContent === 'c')!
      await act(async () => {
        keyA.click()
        keyC.click()
      })
      assert.deepEqual(sent, ['\x01', '\x03'])
      assert.equal(ctrlBtn.getAttribute('data-ctrl-mode'), 'locked')

      // Tap locked Ctrl -> returns to 'off'
      await act(async () => {
        ctrlBtn.click()
      })
      assert.equal(ctrlBtn.getAttribute('data-ctrl-mode'), 'off')

      // 2. Switch directly to SendBox -> closes VK, unlocks xterm textarea, notifies onPanelOpenChange(false)
      const sendBoxToggle = root.querySelector(
        '[data-testid="terminal-keybar-sendbox-toggle"]',
      ) as HTMLButtonElement | null
      assert.ok(sendBoxToggle !== null)
      await act(async () => {
        sendBoxToggle.click()
      })
      assert.equal(root.getAttribute('data-active-panel'), 'sendbox')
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

  test('Composer-grade SendBox supports @ file button, workspace file mentions, circular arrow-up Send, and Escape dismissal', TIMEOUT, async () => {
    const sent: string[] = []
    let closeCount = 0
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

      // Clicking @ file trigger inserts '@' and opens mentions popover
      const atBtn = mounted.container.querySelector(
        '[data-testid="terminal-sendbox-at-btn"]',
      ) as HTMLButtonElement | null
      assert.ok(atBtn !== null)
      await act(async () => {
        atBtn.click()
      })
      assert.equal(textarea.value, '@')
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30))
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox-mentions"]') !== null)

      // Escape first closes mentions popover WITHOUT closing SendBox
      await act(async () => {
        textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox-mentions"]') === null)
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

      const popup = mounted.container.querySelector('[data-testid="terminal-sendbox-mentions"]')
      assert.ok(popup !== null)
      const option = popup.querySelector('button[role="option"]') as HTMLButtonElement | null
      assert.ok(option !== null)
      assert.ok((option.textContent ?? '').includes('packages/plugins/src/terminal/actor.ts'))

      await act(async () => {
        option.click()
      })
      assert.equal(textarea.value, 'inspect @packages/plugins/src/terminal/actor.ts ')
      assert.ok(mounted.container.querySelector('[data-testid="terminal-sendbox-mentions"]') === null)

      // Circular solid Send button dispatches text + 40ms + \r
      const sendBtn = mounted.container.querySelector(
        '[data-testid="terminal-sendbox-send"]',
      ) as HTMLButtonElement | null
      assert.ok(sendBtn !== null)
      assert.equal(sendBtn.disabled, false)
      await act(async () => {
        sendBtn.click()
        await new Promise((r) => setTimeout(r, 60))
      })
      assert.equal(sent.length, 2)
      assert.ok(sent[0]!.includes('inspect @packages/plugins/src/terminal/actor.ts '))
      assert.equal(sent[1], '\r')

      // Escape with mentions closed dismisses SendBox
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
})
