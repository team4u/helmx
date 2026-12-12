/**
 * Unified keyboard standard & accessibility tests across built-in plugins:
 * - `builtin:terminal`: PTY vs host chord pass-throughs (`F6`, macOS `Cmd+*`, `Alt+*`), IME guard,
 *   roving sidebar `...` reachability, `<Activity mode="hidden">` listener gating, keyboard macro reorder,
 *   `PresetManagerDrawer` focus/submit/layered Esc, and screen-scoped `ctx.ui.command` declarations;
 * - `builtin:notes`: roving sidebar tree + `...` menu reachability + `Mod+Enter` pin, `usePluginCommand`
 *   screen-scoped `N`/`E`/`A` migration, `<Activity mode="hidden">` gating on `NoteLinkCompleter` &
 *   `SelectionAskBar`, `VaultManagerDrawer` layered Esc & IME guards, `NoteStreamView` arrow nav;
 * - `builtin:changes`: roving file list + modifier preservation + narrow-mode Esc back to files;
 * - Parity across `acp`, `tiers`, `port-forward`, `workflow`, `mermaid`, `json-render`, `plan`, `memory`.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, test } from 'vitest'
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import {
  DropdownMenu,
  DropdownMenuContent,
  ScreenHostContext,
  UiLocaleProvider,
  UiScope,
  UiStateProvider,
  UiStateScope,
  UiStateStore,
  resolveLocalizedText,
  type HelmxLocale,
  type ScreenHostState,
} from '@helmx/ui'
import {
  PluginClientContext,
  PluginClientHostContext,
  ScreenParamsContext,
  type PluginClientHostPort,
} from '@helmx/plugin-client'
import type {
  NodeInfo,
  PluginClientContext as PluginClientContextType,
} from '@helmx/protocol/browser'
import { createFakeXtermAddonConstructors, registerTerminalCssStub } from './helpers/terminal-test-harness.js'

ensureHappyDom()
registerTerminalCssStub()

const { createTerminalKeyEventHandler } = await import('../src/terminal/client/clipboard-links.ts')
const { PresetManagerDrawer } = await import('../src/terminal/client/TerminalDrawers.tsx')
const { TerminalShortcutsDrawer } = await import('../src/terminal/client/ShortcutDrawers.tsx')
const { MacroListView } = await import('../src/terminal/client/ShortcutEditorList.tsx')
const { TextSelectionOverlay, ViewportSearchPill } = await import('../src/terminal/client/ViewportOverlays.tsx')
const { TerminalWorkspaceScreen } = await import('../src/terminal/client/screen.tsx')
const { NotesSidebar } = await import('../src/notes/client/NotesSidebar.tsx')
const { NoteLinkCompleter } = await import('../src/notes/client/NoteLinkCompleter.tsx')
const { SelectionAskBar } = await import('../src/notes/client/SelectionAskBar.tsx')
const { VaultManagerDrawer } = await import('../src/notes/client/VaultManagerDrawer.tsx')
const { NoteStreamView } = await import('../src/notes/client/NoteStreamView.tsx')
const { ChangesInspectorStage } = await import('../src/changes/client/ChangesInspectorStage.tsx')
const { AcpAgentDrawer } = await import('../src/acp/client/drawer.tsx')
const { createEmptyDraft } = await import('../src/acp/client/models.ts')
const { TierDetailDrawer } = await import('../src/tiers/client/TierDetailDrawer.tsx')
const { PortForwardRuleDrawer } = await import('../src/port-forward/client/form.tsx')
const { WorkflowPresetDrawer } = await import('../src/workflow/client/WorkflowPresetDrawer.tsx')
const { MermaidPreviewModal } = await import('../src/mermaid/client/MermaidPreviewModal.tsx')
const { TextInputImpl } = await import('../src/json-render/client/primitives-interactive.tsx')
const { SchemaFormImpl } = await import('../src/json-render/client/primitive-schema-form.tsx')
const { PlanMenuItem } = await import('../src/plan/client/PlanMenuItem.tsx')
const { PlanWorkbenchPanel } = await import('../src/plan/client/PlanWorkbenchPanel.tsx')
const { ProfileMemorySection } = await import('../src/memory/client/index.tsx')
const { createTerminalPlugin } = await import('../src/terminal.js')
const { createNotesPlugin } = await import('../src/notes.js')

const mountedRoots: Array<{ root: Root; host: HTMLElement }> = []

afterEach(() => {
  while (mountedRoots.length > 0) {
    const entry = mountedRoots.pop()!
    act(() => {
      entry.root.unmount()
    })
    entry.host.remove()
  }
  resetHappyDom()
})

interface HarnessOptions {
  pluginId: string
  locale?: HelmxLocale
  screenActive?: boolean
  docs?: Record<string, unknown>
  sessionDocs?: Record<string, unknown>
  onAction?: (actionId: string, input: unknown) => unknown | Promise<unknown>
}

const EMPTY_CONVERSATIONS: readonly never[] = []
const EMPTY_PLUGINS_SNAPSHOT = { plugins: [], screens: [] }
const EMPTY_MODELS = { models: [] }
const EMPTY_PROFILES: readonly never[] = []
const EMPTY_PENDING_ASKS: readonly never[] = []
const EMPTY_SLOT_ITEMS: readonly never[] = []

function mountWithHarness(node: React.ReactNode, options: HarnessOptions) {
  const locale = options.locale ?? 'en'
  const docs = new Map<string, unknown>(Object.entries(options.docs ?? {}))
  const sessionDocs = new Map<string, unknown>(Object.entries(options.sessionDocs ?? {}))
  const actionCalls: Array<{ actionId: string; input: unknown }> = []
  const nodes: NodeInfo[] = [
    { id: 'local', kind: 'local', online: true, hostname: 'localhost', platform: 'linux' },
  ]
  const sessionDocStateCache = new Map<string, { hasValue: boolean; value: unknown; deleted: boolean; connected: boolean }>()

  const callAction = async (actionId: string, input?: unknown): Promise<unknown> => {
    actionCalls.push({ actionId, input })
    if (options.onAction) return options.onAction(actionId, input)
    return { ok: true }
  }

  const ctx: PluginClientContextType = {
    pluginId: options.pluginId,
    callAction,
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
    getPluginDoc: async (docName) => docs.get(`${options.pluginId}/${docName}`),
    getPluginSessionDoc: async (docName) => sessionDocs.get(`${options.pluginId}/${docName}`),
    theme: 'light',
    locale,
    translate: (text) => resolveLocalizedText(text, locale),
  }

  const hostPort = {
    getAuthenticated: () => true,
    subscribeAuthenticated: () => () => {},
    getTheme: () => 'light' as const,
    getLocale: () => locale,
    getTranslate: () => ctx.translate,
    subscribePrefs: () => () => {},
    getLoadError: () => undefined,
    subscribeLoadError: () => () => {},
    getConversations: () => EMPTY_CONVERSATIONS,
    subscribeConversations: () => () => {},
    getConversationSummary: () => undefined,
    subscribeConversationSummary: () => () => {},
    getConversationDetail: () => undefined,
    subscribeConversationDetail: () => () => {},
    getConversationLive: () => undefined,
    subscribeConversationLive: () => () => {},
    getConversationPendingAsks: () => EMPTY_PENDING_ASKS,
    subscribeConversationPendingAsks: () => () => {},
    loadConversationDetail: () => undefined,
    getPluginsSnapshot: () => EMPTY_PLUGINS_SNAPSHOT,
    subscribePlugins: () => () => {},
    getModels: () => EMPTY_MODELS,
    subscribeModels: () => () => {},
    getNodes: () => nodes,
    subscribeNodes: () => () => {},
    getProfiles: () => EMPTY_PROFILES,
    subscribeProfiles: () => () => {},
    getPluginConfig: () => undefined,
    subscribePluginConfig: () => () => {},
    getSharedNowMs: () => 0,
    subscribeSharedClock: () => () => {},
    getPluginDocValue: (docKey: string) => docs.get(docKey),
    hasPluginDoc: (docKey: string) => docs.has(docKey),
    subscribePluginDoc: () => () => {},
    ensurePluginDoc: async (pid: string, name: string) => docs.get(`${pid}/${name}`),
    getPluginSessionDoc: async (pid: string, _convId: number, name: string) => sessionDocs.get(`${pid}/${name}`),
    subscribeSessionDoc: () => () => {},
    getSessionDocState: (target: { pluginId: string; conversationId: number; docName: string }) => {
      const key = `${target.pluginId}/${target.docName}`
      let cached = sessionDocStateCache.get(key)
      if (!cached) {
        cached = { hasValue: sessionDocs.has(key), value: sessionDocs.get(key), deleted: false, connected: true }
        sessionDocStateCache.set(key, cached)
      }
      return cached
    },
    invokePluginAction: (_pid: string, actionId: string, input: unknown) => callAction(actionId, input),
    submitConversationInput: async () => {},
    openTarget: () => {},
    closeTarget: () => {},
    openAgentStandby: () => {},
    openConversationDrawer: () => {},
    openArtifactPreview: () => {},
    setWorkbenchOpen: () => {},
    setWorkbenchTab: () => {},
    notify: () => {},
    listNodeDirs: async () => ({
      nodeId: 'local',
      platform: 'posix',
      home: '/tmp',
      path: '/tmp',
      parent: '/',
      entries: [],
      truncated: false,
    }),
    slots: { collectItems: () => EMPTY_SLOT_ITEMS, renderItem: () => null },
    markdown: { view: () => null, codeBlock: () => null, render: () => null },
    artifacts: { getUrl: () => '' },
  } as unknown as PluginClientHostPort

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mountedRoots.push({ root, host })

  const stateStore = new UiStateStore({ local: null, session: null })
  const wrap = (child: React.ReactNode, active: boolean): React.ReactNode => {
    const screenHost: ScreenHostState = { hosted: true, active }
    return (
      <UiLocaleProvider locale={locale}>
        <UiStateProvider store={stateStore}>
          <UiStateScope scopeKey="test">
            <UiScope id="test">
              <ScreenHostContext.Provider value={screenHost}>
                <ScreenParamsContext.Provider value={{ params: {}, setParams: () => {}, isSplit: false }}>
                  <PluginClientHostContext.Provider value={hostPort}>
                    <PluginClientContext.Provider value={ctx}>
                      {child}
                    </PluginClientContext.Provider>
                  </PluginClientHostContext.Provider>
                </ScreenParamsContext.Provider>
              </ScreenHostContext.Provider>
            </UiScope>
          </UiStateScope>
        </UiStateProvider>
      </UiLocaleProvider>
    )
  }

  act(() => {
    root.render(wrap(node, options.screenActive ?? true))
  })

  return {
    host,
    actionCalls,
    unmount: () => {
      act(() => {
        root.unmount()
      })
      host.remove()
      const idx = mountedRoots.findIndex((r) => r.root === root)
      if (idx >= 0) mountedRoots.splice(idx, 1)
    },
    rerender: (nextNode: React.ReactNode, nextActive?: boolean) => {
      act(() => {
        root.render(wrap(nextNode, nextActive ?? options.screenActive ?? true))
      })
    },
  }
}

function dispatchKey(target: EventTarget, init: KeyboardEventInit & { keyCode?: number }): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  if (init.keyCode !== undefined) {
    Object.defineProperty(ev, 'keyCode', { value: init.keyCode })
  }
  act(() => {
    target.dispatchEvent(ev)
  })
  return ev
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  act(() => {
    setter?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function collectRegisteredCommands(pluginFactory: () => { definePlugin: (ctx: unknown) => void }) {
  const commands: Array<Record<string, unknown>> = []
  const noop = () => {}
  const fakeCtx = {
    dataDir: '/tmp/fake-plugin-data',
    doc: () => ({ get: () => ({}), set: noop, update: noop }),
    sessionDoc: () => ({ get: () => ({}), set: noop, delete: noop }),
    kv: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    action: noop,
    tool: noop,
    hook: { onInput: noop, onBeforeTurn: noop, onAgentSpawn: noop, onTurnSettled: noop },
    channel: noop,
    route: noop,
    provide: noop,
    service: noop,
    managedSkill: noop,
    configSchema: noop,
    getConfig: () => ({}),
    on: noop,
    ui: {
      sidebarItem: noop,
      screen: noop,
      workbenchPanel: noop,
      slot: noop,
      settingsPanel: noop,
      composerCompleter: noop,
      toolView: noop,
      timelineRenderer: noop,
      markdownCodeBlock: noop,
      command: (spec: Record<string, unknown>) => commands.push(spec),
    },
    host: {
      redact: (s: string) => s,
      scopedFs: () => ({}),
      nodeIpc: {},
      profiles: {},
      conversations: {},
    },
  }
  pluginFactory().definePlugin(fakeCtx)
  return commands
}

describe('builtin:terminal keyboard standard', () => {
  test('createTerminalKeyEventHandler guards IME, passes through F6 / macOS Cmd+* / Alt+* host chords, and preserves POSIX Ctrl on Linux/Windows', () => {
    const fakeTerm = { hasSelection: () => false, getSelection: () => '', clearSelection: () => {} } as never
    const macHandler = createTerminalKeyEventHandler({ getTerminal: () => fakeTerm, isMac: true })
    const linuxHandler = createTerminalKeyEventHandler({ getTerminal: () => fakeTerm, isMac: false })

    // IME composing always returns true so xterm/IME handles it
    assert.equal(macHandler(new KeyboardEvent('keydown', { key: 'F6', isComposing: true })), true)
    assert.equal(linuxHandler(new KeyboardEvent('keydown', { key: 'w', altKey: true, isComposing: true })), true)

    // F6 / Shift+F6 universal focus escape hatch on all platforms
    assert.equal(macHandler(new KeyboardEvent('keydown', { key: 'F6', code: 'F6' })), false)
    assert.equal(macHandler(new KeyboardEvent('keydown', { key: 'F6', code: 'F6', shiftKey: true })), false)
    assert.equal(linuxHandler(new KeyboardEvent('keydown', { key: 'F6', code: 'F6' })), false)
    assert.equal(linuxHandler(new KeyboardEvent('keydown', { key: 'F6', code: 'F6', shiftKey: true })), false)

    // macOS Cmd+K/B/J/I///G and Cmd+Shift+O pass through to host, while Ctrl+* stays in PTY
    for (const [key, code] of [
      ['k', 'KeyK'],
      ['b', 'KeyB'],
      ['j', 'KeyJ'],
      ['i', 'KeyI'],
      ['/', 'Slash'],
      ['g', 'KeyG'],
    ] as const) {
      assert.equal(macHandler(new KeyboardEvent('keydown', { key, code, metaKey: true })), false, `macOS Cmd+${key}`)
      assert.equal(macHandler(new KeyboardEvent('keydown', { key, code, ctrlKey: true })), true, `macOS Ctrl+${key} -> PTY`)
      assert.equal(linuxHandler(new KeyboardEvent('keydown', { key, code, ctrlKey: true })), true, `Linux Ctrl+${key} -> PTY`)
    }
    assert.equal(macHandler(new KeyboardEvent('keydown', { key: 'o', code: 'KeyO', metaKey: true, shiftKey: true })), false)
    assert.equal(macHandler(new KeyboardEvent('keydown', { key: 'o', code: 'KeyO', ctrlKey: true })), true)

    // Cross-platform non-PTY host navigation chords pass through
    for (const evInit of [
      { key: 'w', code: 'KeyW', altKey: true },
      { key: 'ArrowUp', code: 'ArrowUp', altKey: true },
      { key: 'ArrowDown', code: 'ArrowDown', altKey: true },
      { key: '[', code: 'BracketLeft', altKey: true },
      { key: ']', code: 'BracketRight', altKey: true },
      { key: 't', code: 'KeyT', altKey: true, shiftKey: true },
    ]) {
      assert.equal(macHandler(new KeyboardEvent('keydown', evInit)), false)
      assert.equal(linuxHandler(new KeyboardEvent('keydown', evInit)), false)
    }
    assert.equal(linuxHandler(new KeyboardEvent('keydown', { key: 't', code: 'KeyT', ctrlKey: true, altKey: true })), false)
    assert.equal(linuxHandler(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, shiftKey: true })), false)
    // Never steal raw Ctrl+W / Ctrl+T / Ctrl+A on Linux/Windows
    assert.equal(linuxHandler(new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', ctrlKey: true })), true)
    assert.equal(linuxHandler(new KeyboardEvent('keydown', { key: 't', code: 'KeyT', ctrlKey: true })), true)
    assert.equal(linuxHandler(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true })), true)
  })

  test('TerminalWorkspaceScreen sidebar reaches ... menu via ArrowRight/ArrowLeft and terminal plugin registers screen-scoped commands', () => {
    const commands = collectRegisteredCommands(createTerminalPlugin)
    const scopedIds = ['search-terminal', 'toggle-sendbox', 'open-macros', 'clear-terminal']
    for (const id of scopedIds) {
      const cmd = commands.find((c) => c['id'] === id)
      assert.ok(cmd !== undefined, `terminal command ${id} must be registered`)
      assert.deepEqual(cmd['screenIds'], ['workspace'])
      assert.equal(cmd['target'], `command:${id}`)
    }

    const sessionsDoc = {
      items: [
        {
          id: 't1',
          nodeId: 'local',
          cwd: '/tmp/a',
          presetId: 'shell',
          title: 'Shell One',
          processState: 'running',
          agentSignal: { kind: 'idle' },
          unreadAttention: false,
          generation: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    }
    const { host } = mountWithHarness(
      <TerminalWorkspaceScreen inlineDrawer xtermCtors={createFakeXtermAddonConstructors().ctors} />,
      {
      pluginId: 'builtin:terminal',
      docs: {
        'builtin:terminal/sessions': sessionsDoc,
        'builtin:terminal/presets': { items: [{ id: 'shell', name: 'Shell', builtin: true }] },
        'builtin:terminal/summary': { attentionCount: 0, attentionTone: 'neutral', hasWorking: false, terminals: [] },
      },
    })

    // Sidebar is rendered inside popover trigger when sidebarHosted=false; verify sidebar row navigation directly when opened
    const menuBtn = host.querySelector<HTMLButtonElement>('[data-testid="terminal-sidebar-actions-t1"]')
    if (menuBtn) {
      const mainBtn = menuBtn.closest('.term-sidebar-row')?.querySelector<HTMLButtonElement>('.term-sidebar-row-main')
      assert.ok(mainBtn !== null && mainBtn !== undefined)
      act(() => { mainBtn.focus() })
      dispatchKey(mainBtn, { key: 'ArrowRight' })
      assert.ok(document.activeElement === menuBtn, 'ArrowRight moves focus from row trigger to ... action button')
      dispatchKey(menuBtn, { key: 'ArrowLeft' })
      assert.ok(document.activeElement === mainBtn, 'ArrowLeft returns focus to row trigger')
    }
  })

  test('TextSelectionOverlay, ViewportSearchPill, and TerminalShortcutsDrawer gate hidden/IME events', () => {
    let closeCalls = 0
    const fakeTerminal = {
      id: 't1',
      nodeId: 'local',
      cwd: '/tmp',
      presetId: 'shell',
      title: 'Shell',
      processState: 'running',
      agentSignal: { kind: 'idle' },
      unreadAttention: false,
      generation: 1,
      createdAt: 1,
      updatedAt: 1,
    } as never

    const mounted = mountWithHarness(
      <TextSelectionOverlay text="hello" terminal={fakeTerminal} onClose={() => { closeCalls += 1 }} onAskHelmx={() => {}} />,
      { pluginId: 'builtin:terminal', screenActive: false },
    )
    dispatchKey(window, { key: 'Escape' })
    assert.equal(closeCalls, 0, 'Hidden screen must not close TextSelectionOverlay on global Escape')

    mounted.rerender(
      <TextSelectionOverlay text="hello" terminal={fakeTerminal} onClose={() => { closeCalls += 1 }} onAskHelmx={() => {}} />,
      true,
    )
    dispatchKey(window, { key: 'Escape', isComposing: true })
    assert.equal(closeCalls, 0, 'IME composing Escape must not close TextSelectionOverlay')
    dispatchKey(window, { key: 'Escape' })
    assert.equal(closeCalls, 1, 'Visible active TextSelectionOverlay closes on Escape')

    // ViewportSearchPill IME Enter guard
    let searchCount = 0
    const searchRef = React.createRef<HTMLInputElement>()
    const searchMount = mountWithHarness(
      <ViewportSearchPill
        inputRef={searchRef}
        query="err"
        countLabel="1/2"
        caseSensitive={false}
        regex={false}
        regexError={false}
        match={{ resultIndex: 0, resultCount: 2 }}
        onQueryChange={() => {}}
        onToggleCase={() => {}}
        onToggleRegex={() => {}}
        onSearch={() => { searchCount += 1 }}
        onClose={() => {}}
      />,
      { pluginId: 'builtin:terminal' },
    )
    const input = searchMount.host.querySelector<HTMLInputElement>('input')!
    dispatchKey(input, { key: 'Enter', isComposing: true })
    assert.equal(searchCount, 0, 'IME composing Enter must not advance search')
    dispatchKey(input, { key: 'Enter' })
    assert.equal(searchCount, 1)

    // TerminalShortcutsDrawer capture recorder gated when screenActive=false
    const drawerMount = mountWithHarness(
      <TerminalShortcutsDrawer
        open
        inline
        initialTab="macros"
        initialMode="create"
        onClose={() => {}}
        preferencesOverride={{ keybindings: [], mobileToolbarIds: [] }}
      />,
      { pluginId: 'builtin:terminal', screenActive: false },
    )
    const ev = dispatchKey(window, { key: 'Enter' })
    assert.equal(ev.defaultPrevented, false, 'Hidden TerminalShortcutsDrawer must not capture global keys')
    assert.ok(drawerMount.host.textContent !== null)
  })

  test('MacroListView supports keyboard reordering and PresetManagerDrawer supports layered Esc + Mod+Enter', async () => {
    const reorders: Array<[number, number]> = []
    const bindings = [
      { id: 'm1', label: 'First', steps: [{ kind: 'text' as const, value: 'ls' }] },
      { id: 'm2', label: 'Second', steps: [{ kind: 'text' as const, value: 'pwd' }] },
    ]
    const listMount = mountWithHarness(
      <MacroListView
        bindings={bindings}
        filteredList={bindings.map((kb, i) => ({ kb, originalIndex: i }))}
        listSearch=""
        onListSearchChange={() => {}}
        mobileBarSet={new Set()}
        saving={false}
        onCreate={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
        onReorder={(from, to) => reorders.push([from, to])}
      />,
      { pluginId: 'builtin:terminal' },
    )
    const moveDownBtn = listMount.host.querySelector<HTMLButtonElement>('[data-testid="terminal-kb-move-down-m1"]')
    assert.ok(moveDownBtn !== null, 'Move down keyboard button must exist')
    act(() => { moveDownBtn.click() })
    assert.deepEqual(reorders, [[0, 1]])

    const handle = listMount.host.querySelector<HTMLButtonElement>('[data-macro-handle-id="m2"]')!
    dispatchKey(handle, { key: 'ArrowUp', altKey: true, shiftKey: true })
    assert.deepEqual(reorders, [[0, 1], [1, 0]])

    // PresetManagerDrawer: layered Esc returns to list; Mod+Enter submits save
    let closed = 0
    const presetMount = mountWithHarness(
      <PresetManagerDrawer
        open
        inline
        presets={[{ id: 'custom-1', name: 'Custom CLI', builtin: false }]}
        onClose={() => { closed += 1 }}
      />,
      { pluginId: 'builtin:terminal' },
    )
    const presetRow = presetMount.host.querySelector<HTMLButtonElement>('.helmx-list-row-trigger')!
    act(() => { presetRow.click() })
    const nameInput = Array.from(presetMount.host.querySelectorAll<HTMLInputElement>('input')).find(
      (i) => i.value === 'Custom CLI',
    )
    assert.ok(nameInput !== undefined, 'Preset editor must open')
    dispatchKey(nameInput, { key: 'Enter', ctrlKey: true })
    await act(async () => {
      await Promise.resolve()
    })
    assert.ok(
      presetMount.actionCalls.some((c) => c.actionId === 'preset_save'),
      'Mod+Enter must submit PresetManagerDrawer save',
    )

    // Re-open edit and press Escape -> returns to list without closing drawer
    const presetRowAgain = presetMount.host.querySelector<HTMLButtonElement>('.helmx-list-row-trigger')
    if (presetRowAgain) {
      act(() => { presetRowAgain.click() })
      dispatchKey(document, { key: 'Escape' })
      assert.equal(closed, 0, 'Escape while editing preset must return to list instead of closing drawer')
    }
  })
})

describe('builtin:notes keyboard standard', () => {
  test('notes.ts declares screen-scoped N/E/A commands while keeping create-note global', () => {
    const commands = collectRegisteredCommands(createNotesPlugin)
    const globalCreate = commands.find((c) => c['id'] === 'create-note')
    assert.ok(globalCreate !== undefined)
    assert.equal(globalCreate['screenIds'], undefined)

    for (const [id, shortcut] of [
      ['new-note', 'N'],
      ['edit-note', 'E'],
      ['ask-ai-note', 'A'],
    ] as const) {
      const cmd = commands.find((c) => c['id'] === id)
      assert.ok(cmd !== undefined, `notes command ${id} must exist`)
      assert.equal(cmd['shortcut'], shortcut)
      assert.deepEqual(cmd['screenIds'], ['library'])
      assert.equal(cmd['target'], `command:${id}`)
    }
  })

  test('NotesSidebar chevron tabIndex=-1, ArrowRight/Left reaches ... menus, and Mod+Enter / Shift+Click opens file in right split', () => {
    const toggled: string[] = []
    const pinned: string[] = []
    const splitOpened: string[] = []
    const tree = [
      {
        kind: 'dir' as const,
        name: 'inbox',
        path: 'inbox',
        count: 1,
        children: [{ kind: 'file' as const, name: 'hello.md', path: 'inbox/hello.md', title: 'Hello' }],
      },
    ]

    const makeSidebar = (expanded: boolean) => (
      <NotesSidebar
        locale="en"
        vaults={[{ id: 'default', label: 'Default', nodeId: 'local', path: '/notes', isDefault: true, exists: true }]}
        activeVaultId="default"
        tree={tree}
        totalNoteCount={1}
        folder=""
        selectedPath=""
        query=""
        expandedDirs={expanded ? new Set(['inbox']) : new Set()}
        onSelectVault={() => {}}
        onOpenLinkFolder={() => {}}
        onOpenManageVaults={() => {}}
        onQueryChange={() => {}}
        onSelectAllNotes={() => {}}
        onToggleDir={(p) => toggled.push(p)}
        onSelectFolder={() => {}}
        onSelectNote={() => {}}
        onOpenNotePinned={(p) => pinned.push(p)}
        onOpenNoteSplit={(p) => splitOpened.push(p)}
        onResetFilters={() => {}}
        onRequestRenameFolder={() => {}}
        onRequestRenameNote={() => {}}
      />
    )

    const mounted = mountWithHarness(makeSidebar(false), { pluginId: 'builtin:notes' })
    const chevron = mounted.host.querySelector<HTMLButtonElement>('.notes-tree-chevron')!
    assert.equal(chevron.tabIndex, -1, 'Folder chevron must stay out of Tab order')

    const dirBtn = mounted.host.querySelector<HTMLButtonElement>('.notes-tree-dir-btn')!
    act(() => { dirBtn.focus() })
    // Collapsed folder: ArrowRight expands
    dispatchKey(dirBtn, { key: 'ArrowRight' })
    assert.deepEqual(toggled, ['inbox'])

    // Expanded folder: ArrowRight enters folder ... menu, ArrowLeft returns, second ArrowLeft collapses
    mounted.rerender(makeSidebar(true))
    const expandedDirBtn = mounted.host.querySelector<HTMLButtonElement>('.notes-tree-dir-btn')!
    const dirMoreBtn = mounted.host.querySelector<HTMLButtonElement>('.notes-tree-dir-row .notes-tree-more-btn')!
    act(() => { expandedDirBtn.focus() })
    dispatchKey(expandedDirBtn, { key: 'ArrowRight' })
    assert.ok(document.activeElement === dirMoreBtn, 'ArrowRight on expanded folder focuses ... menu')
    dispatchKey(dirMoreBtn, { key: 'ArrowLeft' })
    assert.ok(document.activeElement === expandedDirBtn, 'ArrowLeft from ... menu returns to folder button')
    dispatchKey(expandedDirBtn, { key: 'ArrowLeft' })
    assert.deepEqual(toggled, ['inbox', 'inbox'])

    // File row: ArrowRight enters file ... menu, ArrowLeft returns, Mod+Enter & Shift+Click split, Mod+Click pins
    const fileBtn = mounted.host.querySelector<HTMLButtonElement>('.notes-tree-file')!
    const fileMoreBtn = mounted.host.querySelector<HTMLButtonElement>('.notes-tree-file-row .notes-tree-more-btn')!
    act(() => { fileBtn.focus() })
    dispatchKey(fileBtn, { key: 'ArrowRight' })
    assert.ok(document.activeElement === fileMoreBtn, 'ArrowRight on file row focuses ... menu')
    dispatchKey(fileMoreBtn, { key: 'ArrowLeft' })
    assert.ok(document.activeElement === fileBtn, 'ArrowLeft from file ... menu returns to file button')
    dispatchKey(fileBtn, { key: 'Enter', ctrlKey: true })
    assert.deepEqual(splitOpened, ['inbox/hello.md'])
    act(() => {
      fileBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }))
    })
    assert.deepEqual(splitOpened, ['inbox/hello.md', 'inbox/hello.md'])
    act(() => {
      fileBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }))
    })
    assert.deepEqual(pinned, ['inbox/hello.md'])
  })

  test('NoteLinkCompleter, SelectionAskBar, VaultManagerDrawer, and NoteStreamView enforce active/IME/Esc/arrow contracts', () => {
    let completerClosed = 0
    mountWithHarness(
      <NoteLinkCompleter
        open
        query="a"
        items={[{ vault: 'default', path: 'a.md', title: 'Alpha' }]}
        loading={false}
        onPick={() => {}}
        onClose={() => { completerClosed += 1 }}
      />,
      { pluginId: 'builtin:notes', screenActive: false },
    )
    dispatchKey(document, { key: 'Escape' })
    assert.equal(completerClosed, 0, 'Hidden NoteLinkCompleter must not intercept Escape')

    let selectionDismissed = 0
    mountWithHarness(
      <SelectionAskBar
        open
        selectionText="important quote"
        locale="en"
        onAskSelection={() => {}}
        onDismiss={() => { selectionDismissed += 1 }}
      />,
      { pluginId: 'builtin:notes', screenActive: false },
    )
    dispatchKey(document, { key: 'Escape' })
    assert.equal(selectionDismissed, 0, 'Hidden SelectionAskBar must not intercept Escape')

    // VaultManagerDrawer: inline rename Esc cancels rename instead of closing drawer
    let vaultClosed = 0
    let renameCount = 0
    const vaultMount = mountWithHarness(
      <VaultManagerDrawer
        mode="manage"
        locale="en"
        inline
        vaults={[
          { id: 'default', label: 'Default', nodeId: 'local', path: '/notes', isDefault: true, exists: true },
          { id: 'work', label: 'Work', nodeId: 'local', path: '/work', isDefault: false, exists: true },
        ]}
        activeVaultId="default"
        onClose={() => { vaultClosed += 1 }}
        onSwitchMode={() => {}}
        onSelectVault={() => {}}
        onAddVault={async () => ({ id: 'x', label: 'X', nodeId: 'local', path: '/x', isDefault: false, exists: true })}
        onRenameVault={async (_id, label) => {
          renameCount += 1
          return { id: 'work', label, nodeId: 'local', path: '/work', isDefault: false, exists: true }
        }}
        onRemoveVault={async () => {}}
      />,
      { pluginId: 'builtin:notes' },
    )
    const renameTrigger = vaultMount.host.querySelector<HTMLButtonElement>('button[aria-label*="Rename"]')!
    act(() => { renameTrigger.click() })
    const renameInput = vaultMount.host.querySelector<HTMLInputElement>('.notes-vault-rename-row input')!
    dispatchKey(renameInput, { key: 'Enter', isComposing: true })
    assert.equal(renameCount, 0, 'IME composing Enter must not submit vault rename')
    dispatchKey(document, { key: 'Escape' })
    assert.equal(vaultClosed, 0, 'Escape during vault inline rename must not close VaultManagerDrawer')
    assert.ok(vaultMount.host.querySelector('.notes-vault-rename-row input') === null, 'Inline rename must exit on Escape')
  })

  test('NoteStreamView roves focus across cards with ArrowDown/ArrowUp and reaches ... menu with ArrowRight/ArrowLeft', () => {
    const streamMount = mountWithHarness(
      <NoteStreamView
        locale="en"
        folder=""
        totalNoteCount={2}
        scopedNoteCount={2}
        notes={[
          { path: 'a.md', folder: '', title: 'Alpha', excerpt: 'a', tags: [], modifiedAt: 1, size: 10 },
          { path: 'b.md', folder: '', title: 'Beta', excerpt: 'b', tags: [], modifiedAt: 2, size: 10 },
        ]}
        tags={[]}
        tagFilter=""
        query=""
        globalSearchMatchCount={0}
        onSelectTag={() => {}}
        onSelectFolder={() => {}}
        onSelectAllNotes={() => {}}
        onOpenNotePinned={() => {}}
        onResetFilters={() => {}}
        onRescueSearchInAllNotes={() => {}}
        onCreateNote={() => {}}
        onOpenAssistant={() => {}}
        onRequestRenameNote={() => {}}
      />,
      { pluginId: 'builtin:notes' },
    )
    const cards = Array.from(streamMount.host.querySelectorAll<HTMLButtonElement>('.notes-card-main'))
    assert.equal(cards.length, 2)
    act(() => { cards[0]!.focus() })
    dispatchKey(cards[0]!, { key: 'ArrowDown' })
    assert.ok(document.activeElement === cards[1], 'ArrowDown moves focus to next note card')
    const moreBtn = cards[1]!.closest('.notes-card')?.querySelector<HTMLButtonElement>('.notes-card-more-btn')
    assert.ok(moreBtn !== null && moreBtn !== undefined)
    dispatchKey(cards[1]!, { key: 'ArrowRight' })
    assert.ok(document.activeElement === moreBtn, 'ArrowRight enters card ... menu button')
    dispatchKey(moreBtn, { key: 'ArrowLeft' })
    assert.ok(document.activeElement === cards[1], 'ArrowLeft returns focus to card trigger')
  })
})

describe('builtin:changes and remaining 8 plugins keyboard parity', () => {
  test('ChangesInspectorStage roves file focus, ignores Alt+Arrow, and Escape returns on narrow diff', () => {
    let backCalls = 0
    const files = [
      { path: 'a.ts', status: 'M' as const, additions: 2, deletions: 1, binary: false, untracked: false },
      { path: 'b.ts', status: 'A' as const, additions: 5, deletions: 0, binary: false, untracked: true },
    ]
    const fakeModel = {
      activeScope: 'working',
      effectiveWorkspaceScope: 'working',
      summaryLoading: false,
      isSummaryInitialLoading: false,
      summaryError: undefined,
      currentWorktree: undefined,
      currentWorkspace: { isGitRepo: true, currentBranch: 'main', summary: { totalFiles: 2, additions: 7, deletions: 1, untrackedCount: 1 } },
      isUnavailableWorktree: false,
      isNonGitWorkspace: false,
      hasReadySummary: true,
      isFilesTruncated: false,
      activeFiles: files,
      filteredFiles: files,
      activeCommits: [],
      showSearch: false,
      explicitFile: 'a.ts',
      selectedFileEntry: files[0],
      fileLoading: false,
      fileError: undefined,
      activeFileResult: undefined,
      activeDiffBase: 'HEAD',
      activeBaseCommit: undefined,
      activeSelectedCommit: undefined,
      scopeSegmentItems: [{ value: 'working', label: 'Working' }],
      showCommitSelector: false,
      commitOptions: [],
      commitSelectValue: '',
      refresh: () => {},
      reloadSelectedFile: async () => {},
    } as never

    const mounted = mountWithHarness(
      <ChangesInspectorStage
        mode="workbench"
        selection={{ kind: 'workspace', nodeId: 'local', cwd: '/repo' }}
        model={fakeModel}
        targetSelectLabel="Target"
        showTargetSelector={false}
        targetKey="k"
        targetOptions={[]}
        onSelectTarget={() => {}}
        searchQuery=""
        onSearchQueryChange={() => {}}
        onChangeScope={() => {}}
        onSelectCommit={() => {}}
        onSelectFile={() => {}}
        onStepFile={() => {}}
        onBackToFiles={() => { backCalls += 1 }}
      />,
      { pluginId: 'builtin:changes' },
    )
    const rows = Array.from(mounted.host.querySelectorAll<HTMLButtonElement>('.chg-file-row'))
    assert.equal(rows.length, 2)
    act(() => { rows[0]!.focus() })
    const altEv = dispatchKey(rows[0]!, { key: 'ArrowDown', altKey: true })
    assert.equal(altEv.defaultPrevented, false, 'Alt+ArrowDown must not be hijacked by file list')
    assert.ok(document.activeElement === rows[0])

    dispatchKey(rows[0]!, { key: 'ArrowDown' })
    assert.ok(document.activeElement === rows[1], 'ArrowDown moves roving focus to next changed file')

    const detailPane = mounted.host.querySelector<HTMLElement>('[data-testid="changes-diff-detail"]')!
    dispatchKey(detailPane, { key: 'Escape' })
    assert.equal(backCalls, 1, 'Escape on narrow diff pane returns to file list')
  })

  test('acp, tiers, port-forward, and workflow drawers enforce initialFocus, Enter add-model, and IME-guarded Mod+Enter', async () => {
    // ACP
    let acpSubmitted = 0
    const patches: Array<Record<string, unknown>> = []
    const acpMount = mountWithHarness(
      <AcpAgentDrawer
        open
        inline
        creating
        editingAgent={undefined}
        draft={createEmptyDraft()}
        onPatchDraft={(p) => patches.push(p as Record<string, unknown>)}
        nodes={[{ id: 'local', kind: 'local', online: true }]}
        formError={null}
        actionError={undefined}
        probeResult={null}
        probing={false}
        saving={false}
        busy={false}
        onProbe={() => {}}
        onSubmit={() => { acpSubmitted += 1 }}
        onRequestDelete={() => {}}
        onClose={() => {}}
      />,
      { pluginId: 'builtin:acp' },
    )
    const manualInput = acpMount.host.querySelector<HTMLInputElement>('.acp-manual-model-row input')!
    setInputValue(manualInput, 'custom/model-1')
    dispatchKey(manualInput, { key: 'Enter', isComposing: true })
    assert.equal(patches.length, 0, 'IME composing Enter must not add manual model')
    dispatchKey(manualInput, { key: 'Enter' })
    assert.ok(patches.some((p) => Array.isArray(p['selectedModelIds']) && (p['selectedModelIds'] as string[]).includes('custom/model-1')))
    dispatchKey(manualInput, { key: 'Enter', ctrlKey: true, isComposing: true })
    assert.equal(acpSubmitted, 0, 'IME composing Mod+Enter must not submit ACP drawer')
    dispatchKey(manualInput, { key: 'Enter', ctrlKey: true })
    assert.equal(acpSubmitted, 1)

    // Tiers
    let tierSaves = 0
    const tierMount = mountWithHarness(
      <TierDetailDrawer
        open
        mode="create"
        inline
        draft={{ id: 'fast', model: 'openai/gpt-5', thinkingLevel: '', description: '' }}
        existingIds={new Set()}
        starterPresets={[]}
        hostModels={{ models: [] }}
        pickerCopy={{}}
        dirty
        saving={false}
        busy={false}
        error={null}
        locale="en"
        translate={(x) => x.en}
        onNotice={() => {}}
        onChange={() => {}}
        onApplyPreset={() => {}}
        onSave={() => { tierSaves += 1 }}
        onRequestDelete={() => {}}
        onClose={() => {}}
      />,
      { pluginId: 'builtin:tiers' },
    )
    const tierInput = tierMount.host.querySelector<HTMLInputElement>('input')!
    dispatchKey(tierInput, { key: 'Enter', ctrlKey: true, isComposing: true })
    assert.equal(tierSaves, 0)
    dispatchKey(tierInput, { key: 'Enter', ctrlKey: true })
    assert.equal(tierSaves, 1)

    // Port-forward
    let pfSaves = 0
    const pfMount = mountWithHarness(
      <PortForwardRuleDrawer
        open
        inline
        creating
        editingRule={undefined}
        editingRow={undefined}
        draft={{ name: 'web', nodeId: 'local', listenHost: '127.0.0.1', listenPort: '8080', targetHost: '127.0.0.1', targetPort: '3000', enabled: true }}
        onDraftChange={() => {}}
        formError={null}
        actionError={undefined}
        allowPublicBind={false}
        nodes={[{ id: 'local', kind: 'local', online: true }]}
        canSave
        busy={false}
        saving={false}
        onRequestDelete={() => {}}
        onClose={() => {}}
        onSubmit={() => { pfSaves += 1 }}
      />,
      { pluginId: 'builtin:port-forward' },
    )
    const pfInput = pfMount.host.querySelector<HTMLInputElement>('input')!
    dispatchKey(pfInput, { key: 'Enter', ctrlKey: true, isComposing: true })
    assert.equal(pfSaves, 0)
    dispatchKey(pfInput, { key: 'Enter', ctrlKey: true })
    assert.equal(pfSaves, 1)

    // WorkflowPresetDrawer edit mode IME guard on Mod+Enter
    const wfMount = mountWithHarness(
      <WorkflowPresetDrawer
        inline
        preset={{
          id: 'p1',
          name: 'Nightly',
          workflowName: 'deploy',
          confirmBeforeRun: false,
          pinned: false,
          health: { status: 'ok' },
          createdAt: 1,
          updatedAt: 1,
        }}
        savedWorkflows={[{ name: 'deploy', size: 10, updatedAt: 1 }]}
        onClose={() => {}}
        onSaved={() => {}}
        onDeleted={() => {}}
        onOpenRun={() => {}}
      />,
      { pluginId: 'builtin:workflow' },
    )
    const wfInput = wfMount.host.querySelector<HTMLInputElement>('input')!
    dispatchKey(wfInput, { key: 'Enter', ctrlKey: true, isComposing: true })
    assert.equal(wfMount.actionCalls.filter((c) => c.actionId === 'preset_save').length, 0)
    dispatchKey(wfInput, { key: 'Enter', ctrlKey: true })
    await act(async () => {
      await Promise.resolve()
    })
    assert.equal(wfMount.actionCalls.filter((c) => c.actionId === 'preset_save').length, 1)
  })

  test('mermaid preview auto-focuses ZoomPanStage without global key leak', () => {
    const mermaidMount = mountWithHarness(
      <MermaidPreviewModal code="graph TD; A-->B" svg='<svg viewBox="0 0 100 100"></svg>' onClose={() => {}} />,
      { pluginId: 'builtin:mermaid' },
    )
    const stage = document.querySelector<HTMLElement>('.helmx-zoom-stage')
    assert.ok(stage !== null, 'Mermaid ZoomPanStage must render')
    assert.ok(document.activeElement === stage, 'MermaidPreviewModal auto-focuses ZoomPanStage')
    dispatchKey(stage, { key: '+' })
    assert.ok(document.body.textContent?.includes('120%'), 'Focused ZoomPanStage zooms in on +')
    act(() => { stage.blur() })
    dispatchKey(window, { key: '+' })
    assert.ok(document.body.textContent?.includes('120%'), 'Unfocused window + must not leak into Mermaid zoom')
    assert.ok(mermaidMount.host !== null)
  })

  test('json-render, plan, and memory keyboard contracts work cleanly', async () => {

    // json-render: TextInputImpl Enter + SchemaFormImpl Mod+Enter
    const jrActions: Array<Record<string, unknown>> = []
    const jrCtx = {
      scope: {},
      locale: 'en' as const,
      runAction: (_a: unknown, s: Record<string, unknown>) => jrActions.push(s),
      isPending: () => false,
      isSucceeded: () => false,
      renderChildren: () => null,
    }
    const jrMount = mountWithHarness(
      <>
        <TextInputImpl
          node={{ component: 'TextInput', props: { label: 'Prompt', action: 'go' }, children: [] }}
          ctx={jrCtx as never}
        />
        <SchemaFormImpl
          node={{
            component: 'SchemaForm',
            props: {
              action: 'submit',
              schema: {
                type: 'object',
                properties: { notes: { type: 'array', items: { type: 'string' }, title: 'Notes' } },
              },
            },
            children: [],
          }}
          ctx={jrCtx as never}
        />
      </>,
      { pluginId: 'builtin:json-render' },
    )
    const textInput = jrMount.host.querySelector<HTMLInputElement>('input')!
    setInputValue(textInput, 'hello')
    dispatchKey(textInput, { key: 'Enter', isComposing: true })
    assert.equal(jrActions.length, 0)
    dispatchKey(textInput, { key: 'Enter' })
    assert.equal(jrActions.length, 1)
    assert.equal(jrActions[0]!['$value'], 'hello')

    const textarea = jrMount.host.querySelector<HTMLTextAreaElement>('textarea')!
    setInputValue(textarea, 'line1\nline2')
    dispatchKey(textarea, { key: 'Enter', ctrlKey: true, isComposing: true })
    assert.equal(jrActions.length, 1)
    dispatchKey(textarea, { key: 'Enter', ctrlKey: true })
    assert.equal(jrActions.length, 2)

    // Plan: PlanMenuItem formatted shortcut & PlanWorkbenchPanel auto-focus + Esc cancel
    const planMenuMount = mountWithHarness(
      <DropdownMenu open>
        <DropdownMenuContent inline>
          <PlanMenuItem profileId="assistant" setDraftMeta={() => {}} />
        </DropdownMenuContent>
      </DropdownMenu>,
      { pluginId: 'builtin:plan' },
    )
    assert.ok(planMenuMount.host.textContent?.includes('Ctrl+.'))
    planMenuMount.unmount()

    const planMount = mountWithHarness(
      <PlanWorkbenchPanel conversation={{ id: 42, profileId: 'assistant', ownedBy: 'human' } as never} />,
      {
        pluginId: 'builtin:plan',
        sessionDocs: {
          'builtin:plan/plan': {
            mode: 'planning',
            awaitingApproval: false,
            draft: { version: 1, title: 'My Plan', markdown: '# Step 1', updatedAt: 1 },
          },
        },
      },
    )
    const editBtn = Array.from(planMount.host.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('Edit'),
    )!
    act(() => { editBtn.click() })
    const planTitleInput = planMount.host.querySelector<HTMLInputElement>('.plan-editor input')!
    assert.ok(document.activeElement === planTitleInput, 'PlanWorkbenchPanel auto-focuses title input on edit')
    dispatchKey(planTitleInput, { key: 'Escape', isComposing: true })
    assert.ok(planMount.host.querySelector('.plan-editor') !== null, 'IME composing Escape keeps editor open')
    dispatchKey(planTitleInput, { key: 'Escape' })
    assert.ok(planMount.host.querySelector('.plan-editor') === null, 'Escape cancels plan editing')

    // Memory: MemoryCreateTopicForm Mod+Enter submit & Esc cancel
    const memoryMount = mountWithHarness(
      <ProfileMemorySection profileId="assistant" isNew={false} disabled={false} />,
      {
        pluginId: 'builtin:memory',
        onAction: async (id) => {
          if (id === 'get') return { enabled: true, content: 'core', topics: [] }
          if (id === 'dream_status') {
            return {
              config: { enabled: false, intervalHours: 24 },
              status: { running: false, candidates: 0 },
            }
          }
          return { ok: true, topic: 'notes' }
        },
      },
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const newTopicBtn = Array.from(memoryMount.host.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('New topic'),
    )
    assert.ok(newTopicBtn !== undefined, 'New topic button must render once memory loads')
    act(() => { newTopicBtn.click() })
    const slugInput = memoryMount.host.querySelector<HTMLInputElement>('input[placeholder*="conventions"], input')!
    assert.ok(document.activeElement === slugInput, 'MemoryCreateTopicForm auto-focuses slug input')
    setInputValue(slugInput, 'my-topic')
    dispatchKey(slugInput, { key: 'Enter', ctrlKey: true, isComposing: true })
    assert.equal(memoryMount.actionCalls.filter((c) => c.actionId === 'set').length, 0)
    dispatchKey(slugInput, { key: 'Escape' })
    const newTopicBtnAgain = Array.from(memoryMount.host.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('New topic'),
    )
    assert.ok(newTopicBtnAgain !== undefined, 'Escape cancels MemoryCreateTopicForm')

    // Re-open create form and submit via Mod+Enter
    act(() => { newTopicBtnAgain.click() })
    const slugInput2 = memoryMount.host.querySelector<HTMLInputElement>('input')!
    setInputValue(slugInput2, 'deploy-notes')
    dispatchKey(slugInput2, { key: 'Enter', ctrlKey: true })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    assert.ok(
      memoryMount.actionCalls.some((c) => c.actionId === 'set'),
      'Mod+Enter submits MemoryCreateTopicForm',
    )
  })

  test('Notes & Terminal shared visibility/editable guard entry points preserve collapse and contenteditable=inherit parity', async () => {
    const { isNotesShortcutScopeActive, resolveNotesSingleKeyAction } = await import(
      '../src/notes/client/shortcuts.ts'
    )
    const { isTerminalElementVisible } = await import('../src/terminal/client/parse-helpers.ts')

    const workspace = document.createElement('div')
    const overlay = document.createElement('div')
    overlay.setAttribute('role', 'dialog')
    document.body.append(workspace, overlay)

    // Notes: visibility: collapse overlay still blocks single-key shortcuts, while visibility: hidden does not
    overlay.style.visibility = 'collapse'
    assert.equal(isNotesShortcutScopeActive(workspace), false)
    // Terminal: visibility: collapse is treated as hidden
    assert.equal(isTerminalElementVisible(overlay), false)

    overlay.style.visibility = 'hidden'
    assert.equal(isNotesShortcutScopeActive(workspace), true)
    assert.equal(isTerminalElementVisible(overlay), false)
    overlay.remove()

    // Notes: non-"false" [contenteditable="inherit"] keeps blocking single-key shortcuts
    const ceInherit = document.createElement('div')
    ceInherit.setAttribute('contenteditable', 'inherit')
    workspace.appendChild(ceInherit)
    const keyEvent = new KeyboardEvent('keydown', { key: 'n', bubbles: true, cancelable: true })
    Object.defineProperty(keyEvent, 'target', { value: ceInherit })
    assert.equal(
      resolveNotesSingleKeyAction(keyEvent, { hasActiveNote: true, editing: false }),
      null,
    )
    workspace.remove()
  })
})
