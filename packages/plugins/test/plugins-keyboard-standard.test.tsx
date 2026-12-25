/**
 * Unified keyboard standard & accessibility tests across built-in plugins.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, test } from 'vitest'
import type { CommandSpec, HelmxPluginContext, PluginDefinition } from '@helmx/protocol'
import { createProxyMock, makeConversationSummary } from '@helmx/test-kit'
import { ensureHappyDom, resetHappyDom, setNativeControlValue } from '@helmx/test-kit/dom'
import {
  DropdownMenu,
  DropdownMenuContent,
  ScreenHostContext,
  SelectionAskBar,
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
import type { NodeInfo, PluginClientContext as PluginClientContextType } from '@helmx/protocol/browser'
import { createFakeXtermAddonConstructors, makeTerminalViewItem } from './helpers/terminal-test-harness.js'

ensureHappyDom()
const { createTerminalKeyEventHandler } = await import('../src/terminal/client/clipboard-links.ts')
const { PresetManagerDialog } = await import('../src/terminal/client/TerminalDialogs.tsx')
const { TerminalShortcutsDialog } = await import('../src/terminal/client/ShortcutDialogs.tsx')
const { MacroListView } = await import('../src/terminal/client/ShortcutEditorList.tsx')
const { TextSelectionOverlay, ViewportSearchPill } = await import('../src/terminal/client/ViewportOverlays.tsx')
const { TerminalWorkspaceScreen } = await import('../src/terminal/client/screen.tsx')
const { NotesSidebar } = await import('../src/notes/client/NotesSidebar.tsx')
const { NoteLinkCompleter } = await import('../src/notes/client/NoteLinkCompleter.tsx')
const { VaultManagerDialog } = await import('../src/notes/client/VaultManagerDialog.tsx')
const { NoteStreamView } = await import('../src/notes/client/NoteStreamView.tsx')
const { ChangesInspectorStage } = await import('../src/changes/client/ChangesInspectorStage.tsx')
const { AcpAgentDialog } = await import('../src/acp/client/agent-dialog.tsx')
const { createEmptyDraft } = await import('../src/acp/client/models.ts')
const { TierDetailDialog } = await import('../src/tiers/client/TierDetailDialog.tsx')
const { PortForwardRuleDialog } = await import('../src/port-forward/client/form.tsx')
const { WorkflowPresetDialog } = await import('../src/workflow/client/WorkflowPresetDialog.tsx')
const { MermaidPreviewModal } = await import('../src/mermaid/client/MermaidPreviewModal.tsx')
const { TextInputImpl } = await import('../src/openui/client/primitives-interactive.tsx')
const { SchemaFormImpl } = await import('../src/openui/client/primitive-schema-form.tsx')
const { PlanMenuItem } = await import('../src/plan/client/PlanMenuItem.tsx')
const { PlanWorkbenchPanel } = await import('../src/plan/client/PlanWorkbenchPanel.tsx')
const { ProfileMemorySection } = await import('../src/memory/client/index.tsx')
const { createTerminalPlugin } = await import('../src/terminal.js')
const { createNotesPlugin } = await import('../src/notes.js')

const mountedRoots: Array<{ root: Root; host: HTMLElement }> = []
const EMPTY: never[] = []
const EMPTY_PLUGINS = { plugins: [], screens: [] }
const EMPTY_MODELS = { models: [] }
const noop = () => {}
const unsub = () => noop

afterEach(() => {
  while (mountedRoots.length > 0) {
    const entry = mountedRoots.pop()!
    act(() => { entry.root.unmount() })
    entry.host.remove()
  }
  resetHappyDom()
})

function mountWithHarness(
  node: React.ReactNode,
  options: {
    pluginId: string
    locale?: HelmxLocale
    screenActive?: boolean
    docs?: Record<string, unknown>
    sessionDocs?: Record<string, unknown>
    onAction?: (actionId: string, input: unknown) => unknown | Promise<unknown>
  },
) {
  const locale = options.locale ?? 'en'
  const docs = new Map<string, unknown>(Object.entries(options.docs ?? {}))
  const sessionDocs = new Map<string, unknown>(Object.entries(options.sessionDocs ?? {}))
  const actionCalls: Array<{ actionId: string; input: unknown }> = []
  const nodes: NodeInfo[] = [{ id: 'local', kind: 'local', online: true, hostname: 'localhost', platform: 'linux' }]
  const sdCache = new Map<string, { hasValue: boolean; value: unknown; deleted: boolean; connected: boolean }>()

  const callAction = async (actionId: string, input?: unknown): Promise<unknown> => {
    actionCalls.push({ actionId, input })
    return options.onAction ? options.onAction(actionId, input) : { ok: true }
  }
  const translate = (text: Parameters<typeof resolveLocalizedText>[0]) => resolveLocalizedText(text, locale)
  const ctx: PluginClientContextType = {
    pluginId: options.pluginId, callAction, fetchRoute: async () => new Response('{}', { status: 200 }),
    submitInput: async () => {}, openScreen: noop, closeScreen: noop, openSplitScreen: noop,
    openAgentStandby: noop, openConversationInSplit: noop, openArtifact: noop, openWorkbench: noop,
    closeWorkbench: noop, notify: noop, theme: 'light', locale, translate,
    getPluginDoc: async (n) => docs.get(`${options.pluginId}/${n}`),
    getPluginSessionDoc: async (n) => sessionDocs.get(`${options.pluginId}/${n}`),
  }
  const hostPort: PluginClientHostPort = {
    getAuthenticated: () => true, subscribeAuthenticated: unsub, getTheme: () => 'light' as const,
    getLocale: () => locale, getTranslate: () => translate, subscribePrefs: unsub, getLoadError: () => undefined,
    subscribeLoadError: unsub, getConversations: () => EMPTY, subscribeConversations: unsub,
    getConversationSummary: () => undefined, subscribeConversationSummary: unsub, getConversationDetail: () => undefined,
    subscribeConversationDetail: unsub, getConversationLive: () => undefined, subscribeConversationLive: unsub,
    getConversationPendingAsks: () => EMPTY, subscribeConversationPendingAsks: unsub, loadConversationDetail: () => undefined,
    getPluginsSnapshot: () => EMPTY_PLUGINS, subscribePlugins: unsub, getModels: () => EMPTY_MODELS, subscribeModels: unsub,
    getNodes: () => nodes, subscribeNodes: unsub, getProfiles: () => EMPTY, subscribeProfiles: unsub,
    getPluginDocValue: (k: string) => docs.get(k), hasPluginDoc: (k: string) => docs.has(k), subscribePluginDoc: unsub,
    ensurePluginDoc: async (pid: string, n: string) => docs.get(`${pid}/${n}`),
    getPluginSessionDoc: async (pid, n) => sessionDocs.get(`${pid}/${n}`),
    subscribeSessionDoc: unsub,
    getSessionDocState: (t: { pluginId: string; conversationId: number; docName: string }) => {
      const k = `${t.pluginId}/${t.docName}`
      let c = sdCache.get(k)
      if (!c) sdCache.set(k, (c = { hasValue: sessionDocs.has(k), value: sessionDocs.get(k), deleted: false, connected: true }))
      return c
    },
    subscribeActionCatalog: () => () => {},
    isActionCatalogReady: () => true,
    getActionManifest: () => undefined,
    invokePluginAction: (_pid: string, id: string, input: unknown) => callAction(id, input),
    submitConversationInput: async () => {}, openTarget: noop, closeTarget: noop, openAgentStandby: noop,
    openConversationInSplit: noop, openArtifactPreview: noop, setWorkbenchOpen: noop, setWorkbenchTab: noop, notify: noop,
    listNodeDirs: async () => ({ nodeId: 'local', platform: 'posix', home: '/tmp', path: '/tmp', parent: '/', entries: [], truncated: false }),
    slots: { collectItems: () => EMPTY, renderItem: () => null },
    markdown: { view: () => null, codeBlock: () => null },
    groupActivity: ({ children }) => children(undefined),
    groupComposer: () => null, conversationActivityLine: () => null,
  }

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  mountedRoots.push({ root, host })
  const stateStore = new UiStateStore({ localStorage: null, sessionStorage: null })
  const wrap = (child: React.ReactNode, active: boolean) => (
    <UiLocaleProvider locale={locale}>
      <UiStateProvider store={stateStore}>
        <UiStateScope scopeKey="test">
          <UiScope scopeId={options.pluginId}>
            <ScreenHostContext.Provider value={{ hosted: true, active } satisfies ScreenHostState}>
              <ScreenParamsContext.Provider value={{ params: {}, setParams: noop, isSplit: false }}>
                <PluginClientHostContext.Provider value={hostPort}>
                  <PluginClientContext.Provider value={ctx}>{child}</PluginClientContext.Provider>
                </PluginClientHostContext.Provider>
              </ScreenParamsContext.Provider>
            </ScreenHostContext.Provider>
          </UiScope>
        </UiStateScope>
      </UiStateProvider>
    </UiLocaleProvider>
  )
  act(() => { root.render(wrap(node, options.screenActive ?? true)) })
  return {
    host, actionCalls,
    unmount: () => {
      act(() => { root.unmount() })
      host.remove()
      const idx = mountedRoots.findIndex((r) => r.root === root)
      if (idx >= 0) mountedRoots.splice(idx, 1)
    },
    rerender: (next: React.ReactNode, nextActive?: boolean) => {
      act(() => { root.render(wrap(next, nextActive ?? options.screenActive ?? true)) })
    },
  }
}

function dispatchKey(target: EventTarget, init: KeyboardEventInit & { keyCode?: number }): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  if (init.keyCode !== undefined) Object.defineProperty(ev, 'keyCode', { value: init.keyCode })
  act(() => { target.dispatchEvent(ev) })
  return ev
}

const setInput = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  act(() => { setNativeControlValue(el, value) })
}

async function collectRegisteredCommands(pluginFactory: () => PluginDefinition) {
  const commands: CommandSpec[] = []
  await pluginFactory().definePlugin(createProxyMock<HelmxPluginContext>({
    dataDir: '/tmp/fake-plugin-data',
    doc: () => ({ get: () => ({}), set: noop, update: noop }),
    sessionDoc: () => ({ get: () => ({}), set: noop, delete: noop }),
    kv: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    action: noop, tool: noop,
    hook: { onInput: noop, onBeforeTurn: noop, onAgentSpawn: noop, onTurnSettled: noop },
    channel: noop, route: noop, provide: noop, service: noop, managedSkill: noop,
    configSchema: noop, getConfig: () => ({}), on: noop,
    ui: {
      sidebarItem: noop, screen: noop, workbenchPanel: noop, slot: noop, settingsPanel: noop,
      composerCompleter: noop, toolView: noop, timelineRenderer: noop, markdownCodeBlock: noop,
      command: (spec: CommandSpec) => commands.push(spec),
    },
    host: { redact: (s: string) => s, scopedFs: () => ({}), nodeIpc: {}, profiles: {}, conversations: {} },
  }))
  return commands
}

describe('builtin:terminal keyboard standard', () => {
  test('createTerminalKeyEventHandler guards IME, passes through F6/Cmd/Alt host chords, and preserves POSIX Ctrl', () => {
    const fakeTerm = { hasSelection: () => false, getSelection: () => '', clearSelection: noop } as never
    const mac = createTerminalKeyEventHandler({ getTerminal: () => fakeTerm, isMac: true })
    const linux = createTerminalKeyEventHandler({ getTerminal: () => fakeTerm, isMac: false })

    assert.equal(mac(new KeyboardEvent('keydown', { key: 'F6', isComposing: true })), true)
    assert.equal(linux(new KeyboardEvent('keydown', { key: 'w', altKey: true, isComposing: true })), true)

    for (const shiftKey of [false, true]) {
      assert.equal(mac(new KeyboardEvent('keydown', { key: 'F6', code: 'F6', shiftKey })), false)
      assert.equal(linux(new KeyboardEvent('keydown', { key: 'F6', code: 'F6', shiftKey })), false)
    }

    for (const [key, code] of [['k', 'KeyK'], ['b', 'KeyB'], ['j', 'KeyJ'], ['i', 'KeyI'], ['/', 'Slash'], ['g', 'KeyG']] as const) {
      assert.equal(mac(new KeyboardEvent('keydown', { key, code, metaKey: true })), false)
      assert.equal(mac(new KeyboardEvent('keydown', { key, code, ctrlKey: true })), true)
      assert.equal(linux(new KeyboardEvent('keydown', { key, code, ctrlKey: true })), true)
    }
    assert.equal(mac(new KeyboardEvent('keydown', { key: 'o', code: 'KeyO', metaKey: true, shiftKey: true })), false)
    assert.equal(mac(new KeyboardEvent('keydown', { key: 'o', code: 'KeyO', ctrlKey: true })), true)

    for (const evInit of [
      { key: 'w', code: 'KeyW', altKey: true }, { key: 'ArrowUp', code: 'ArrowUp', altKey: true },
      { key: 'ArrowDown', code: 'ArrowDown', altKey: true }, { key: '[', code: 'BracketLeft', altKey: true },
      { key: ']', code: 'BracketRight', altKey: true }, { key: 't', code: 'KeyT', altKey: true, shiftKey: true },
      { key: 'a', code: 'KeyA', altKey: true, shiftKey: true }, { key: 'Å', code: 'KeyA', altKey: true, shiftKey: true },
      { key: 'f', code: 'KeyF', altKey: true, shiftKey: true },
    ]) {
      assert.equal(mac(new KeyboardEvent('keydown', evInit)), false)
      assert.equal(linux(new KeyboardEvent('keydown', evInit)), false)
    }
    assert.equal(linux(new KeyboardEvent('keydown', { key: 't', code: 'KeyT', ctrlKey: true, altKey: true })), false)
    assert.equal(linux(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, shiftKey: true })), false)
    for (const [key, code] of [['w', 'KeyW'], ['t', 'KeyT'], ['a', 'KeyA']] as const) {
      assert.equal(linux(new KeyboardEvent('keydown', { key, code, ctrlKey: true })), true)
    }
  })

  test('Terminal commands, sidebar ArrowRight/Left, hidden/IME gating, MacroListView reorder, and PresetManagerDialog', async () => {
    const commands = await collectRegisteredCommands(createTerminalPlugin)
    for (const id of ['search-terminal', 'toggle-sendbox', 'open-macros', 'clear-terminal']) {
      const cmd = commands.find((c) => c['id'] === id)
      assert.ok(cmd !== undefined)
      assert.deepEqual(cmd['screenIds'], ['workspace'])
      assert.equal(cmd['target'], `command:${id}`)
    }

    const fakeTerminal = makeTerminalViewItem({ id: 't1', cwd: '/tmp/a', title: 'Shell One', createdAt: 1 })

    const { host } = mountWithHarness(
      <TerminalWorkspaceScreen inlineDialog xtermCtors={createFakeXtermAddonConstructors().ctors} />,
      {
        pluginId: 'builtin:terminal',
        docs: {
          'builtin:terminal/sessions': { items: [fakeTerminal] },
          'builtin:terminal/presets': { items: [{ id: 'shell', name: 'Shell', builtin: true }] },
          'builtin:terminal/summary': { attentionCount: 0, attentionTone: 'neutral', hasWorking: false, terminals: [] },
        },
      },
    )
    const menuBtn = host.querySelector<HTMLButtonElement>('[data-testid="terminal-sidebar-actions-t1"]')
    if (menuBtn) {
      const mainBtn = menuBtn.closest('.helmx-working-set-row')?.querySelector<HTMLButtonElement>('.helmx-working-set-row-open')
      assert.ok(mainBtn !== null && mainBtn !== undefined)
      act(() => { mainBtn.focus() })
      dispatchKey(mainBtn, { key: 'ArrowRight' })
      assert.ok(document.activeElement === menuBtn)
      dispatchKey(menuBtn, { key: 'ArrowLeft' })
      assert.ok(document.activeElement === mainBtn)
    }

    // TextSelectionOverlay / ViewportSearchPill / TerminalShortcutsDialog
    let closeCalls = 0
    const selMount = mountWithHarness(
      <TextSelectionOverlay text="hello" terminal={fakeTerminal} onClose={() => { closeCalls += 1 }} onAskHelmx={noop} />,
      { pluginId: 'builtin:terminal', screenActive: false },
    )
    dispatchKey(window, { key: 'Escape' })
    assert.equal(closeCalls, 0)
    selMount.rerender(<TextSelectionOverlay text="hello" terminal={fakeTerminal} onClose={() => { closeCalls += 1 }} onAskHelmx={noop} />, true)
    dispatchKey(window, { key: 'Escape', isComposing: true })
    assert.equal(closeCalls, 0)
    dispatchKey(window, { key: 'Escape' })
    assert.equal(closeCalls, 1)

    let searchCount = 0
    const searchMount = mountWithHarness(
      <ViewportSearchPill
        inputRef={React.createRef<HTMLInputElement>()} query="err" countLabel="1/2"
        caseSensitive={false} regex={false} regexError={false} match={{ resultIndex: 0, resultCount: 2 }}
        onQueryChange={noop} onToggleCase={noop} onToggleRegex={noop} onSearch={() => { searchCount += 1 }} onClose={noop}
      />,
      { pluginId: 'builtin:terminal' },
    )
    const sInput = searchMount.host.querySelector<HTMLInputElement>('input')!
    dispatchKey(sInput, { key: 'Enter', isComposing: true })
    assert.equal(searchCount, 0)
    dispatchKey(sInput, { key: 'Enter' })
    assert.equal(searchCount, 1)

    const drawerMount = mountWithHarness(
      <TerminalShortcutsDialog open inline initialTab="macros" initialMode="create" onClose={noop} preferencesOverride={{ keybindings: [], mobileToolbarIds: [], updatedAt: 1 }} />,
      { pluginId: 'builtin:terminal', screenActive: false },
    )
    assert.equal(dispatchKey(window, { key: 'Enter' }).defaultPrevented, false)
    assert.ok(drawerMount.host.textContent !== null)

    // MacroListView reorder & PresetManagerDialog Mod+Enter / layered Esc
    const reorders: Array<[number, number]> = []
    const bindings = [
      { id: 'm1', label: 'First', steps: [{ kind: 'text' as const, value: 'ls' }] },
      { id: 'm2', label: 'Second', steps: [{ kind: 'text' as const, value: 'pwd' }] },
    ]
    const listMount = mountWithHarness(
      <MacroListView
        bindings={bindings} filteredList={bindings.map((kb, i) => ({ kb, originalIndex: i }))}
        listSearch="" onListSearchChange={noop} mobileBarSet={new Set()} saving={false}
        onCreate={noop} onEdit={noop} onDelete={noop} onReorder={(from, to) => reorders.push([from, to])}
      />,
      { pluginId: 'builtin:terminal' },
    )
    const moveDownBtn = listMount.host.querySelector<HTMLButtonElement>('[data-testid="terminal-kb-move-down-m1"]')!
    act(() => { moveDownBtn.click() })
    dispatchKey(listMount.host.querySelector<HTMLButtonElement>('[data-macro-handle-id="m2"]')!, { key: 'ArrowUp', altKey: true, shiftKey: true })
    assert.deepEqual(reorders, [[0, 1], [1, 0]])

    let closed = 0
    const presetMount = mountWithHarness(
      <PresetManagerDialog open inline presets={[{ id: 'custom-1', name: 'Custom CLI', builtin: false }]} onClose={() => { closed += 1 }} />,
      { pluginId: 'builtin:terminal' },
    )
    act(() => { presetMount.host.querySelector<HTMLButtonElement>('.helmx-list-row-trigger')!.click() })
    const nameInput = [...presetMount.host.querySelectorAll<HTMLInputElement>('input')].find((i) => i.value === 'Custom CLI')!
    dispatchKey(nameInput, { key: 'Enter', ctrlKey: true })
    await act(async () => { await Promise.resolve() })
    assert.ok(presetMount.actionCalls.some((c) => c.actionId === 'preset_save'))
    const rowAgain = presetMount.host.querySelector<HTMLButtonElement>('.helmx-list-row-trigger')
    if (rowAgain) {
      act(() => { rowAgain.click() })
      dispatchKey(document, { key: 'Escape' })
      assert.equal(closed, 0)
    }
  })
})

describe('builtin:notes keyboard standard', () => {
  test('commands, NotesSidebar roving and navigation, hidden completer/selection, VaultManagerDialog Esc/IME, and NoteStreamView roving', async () => {
    const commands = await collectRegisteredCommands(createNotesPlugin)
    assert.equal(commands.find((c) => c['id'] === 'create-note')?.['screenIds'], undefined)
    for (const [id, shortcut] of [['new-note', 'N'], ['edit-note', 'E'], ['ask-ai-note', 'A'], ['note-history', 'H']] as const) {
      const cmd = commands.find((c) => c['id'] === id)!
      assert.deepEqual({ shortcut: cmd['shortcut'], screenIds: cmd['screenIds'], target: cmd['target'] }, { shortcut, screenIds: ['library'], target: `command:${id}` })
    }

    const toggled: string[] = []
    const primaryOpened: string[] = []
    const splitOpened: string[] = []
    const tree = [{ kind: 'dir' as const, name: 'inbox', path: 'inbox', count: 1, children: [{ kind: 'file' as const, name: 'hello.md', path: 'inbox/hello.md', title: 'Hello' }] }]
    const makeSidebar = (expanded: boolean) => (
      <NotesSidebar
        locale="en" vaults={[{ id: 'default', label: 'Default', nodeId: 'local', path: '/notes', isDefault: true, exists: true, online: true }]}
        activeVaultId="default" tree={tree} totalNoteCount={1} folder="" selectedPath="" query=""
        expandedDirs={expanded ? new Set(['inbox']) : new Set()}
        onSelectVault={noop} onRefresh={noop} refreshing={false} onOpenLinkFolder={noop} onOpenManageVaults={noop} onQueryChange={noop}
        onSelectAllNotes={noop} onToggleDir={(p) => toggled.push(p)} onSelectFolder={noop}
        onSelectNote={(p) => primaryOpened.push(p)} onOpenNoteSplit={(p) => splitOpened.push(p)}
        onResetFilters={noop} onRequestRenameFolder={noop} onRequestRenameNote={noop}
      />
    )
    const sb = mountWithHarness(makeSidebar(false), { pluginId: 'builtin:notes' })
    assert.equal(sb.host.querySelector<HTMLButtonElement>('.notes-tree-chevron')!.tabIndex, -1)
    const dirBtn = sb.host.querySelector<HTMLButtonElement>('.notes-tree-dir-btn')!
    act(() => { dirBtn.focus() })
    dispatchKey(dirBtn, { key: 'ArrowRight' })
    assert.deepEqual(toggled, ['inbox'])

    sb.rerender(makeSidebar(true))
    const expDir = sb.host.querySelector<HTMLButtonElement>('.notes-tree-dir-btn')!
    const dirMore = sb.host.querySelector<HTMLButtonElement>('.notes-tree-dir-row .notes-tree-more-btn')!
    act(() => { expDir.focus() })
    dispatchKey(expDir, { key: 'ArrowRight' })
    assert.ok(document.activeElement === dirMore)
    dispatchKey(dirMore, { key: 'ArrowLeft' })
    assert.ok(document.activeElement === expDir)
    dispatchKey(expDir, { key: 'ArrowLeft' })
    assert.deepEqual(toggled, ['inbox', 'inbox'])

    const fileBtn = sb.host.querySelector<HTMLButtonElement>('.notes-tree-file')!
    const fileMore = sb.host.querySelector<HTMLButtonElement>('.notes-tree-file-row .notes-tree-more-btn')!
    act(() => { fileBtn.focus() })
    dispatchKey(fileBtn, { key: 'ArrowRight' })
    assert.ok(document.activeElement === fileMore)
    dispatchKey(fileMore, { key: 'ArrowLeft' })
    assert.ok(document.activeElement === fileBtn)
    dispatchKey(fileBtn, { key: 'Enter', ctrlKey: true })
    assert.deepEqual(splitOpened, ['inbox/hello.md'])
    assert.deepEqual(primaryOpened, [])
    assert.ok(document.activeElement === fileBtn)

    act(() => { fileBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true })) })
    assert.deepEqual(splitOpened, ['inbox/hello.md', 'inbox/hello.md'])
    assert.deepEqual(primaryOpened, [])
    assert.ok(document.activeElement === fileBtn)

    act(() => { fileBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true })) })
    assert.deepEqual(primaryOpened, ['inbox/hello.md'])
    assert.equal(splitOpened.length, 2)
    sb.unmount()

    // Hidden NoteLinkCompleter / SelectionAskBar + VaultManagerDialog inline rename Esc/IME
    let completerClosed = 0
    let selDismissed = 0
    const hiddenMount = mountWithHarness(
      <>
        <NoteLinkCompleter open query="a" items={[{ vault: 'default', path: 'a.md', title: 'Alpha' }]} loading={false} onPick={noop} onClose={() => { completerClosed += 1 }} />
        <SelectionAskBar open selectionText="important quote" locale="en" onAskSelection={noop} onDismiss={() => { selDismissed += 1 }} />
      </>,
      { pluginId: 'builtin:notes', screenActive: false },
    )
    dispatchKey(document, { key: 'Escape' })
    assert.deepEqual([completerClosed, selDismissed], [0, 0])
    hiddenMount.unmount()

    let vaultClosed = 0
    let renameCount = 0
    const vaultMount = mountWithHarness(
      <VaultManagerDialog
        mode="manage" locale="en" inline
        vaults={[
          { id: 'default', label: 'Default', nodeId: 'local', path: '/notes', isDefault: true, exists: true, online: true },
          { id: 'work', label: 'Work', nodeId: 'local', path: '/work', isDefault: false, exists: true, online: true },
        ]}
        activeVaultId="default" onClose={() => { vaultClosed += 1 }} onSwitchMode={noop} onSelectVault={noop}
        onAddVault={async () => ({ id: 'x', label: 'X', nodeId: 'local', path: '/x', isDefault: false, exists: true, online: true })}
        onRenameVault={async (_id, label) => { renameCount += 1; return { id: 'work', label, nodeId: 'local', path: '/work', isDefault: false, exists: true, online: true } }}
        onRemoveVault={async () => {}}
      />,
      { pluginId: 'builtin:notes' },
    )
    act(() => { vaultMount.host.querySelector<HTMLButtonElement>('button[aria-label*="Rename"]')!.click() })
    const rInput = vaultMount.host.querySelector<HTMLInputElement>('.notes-vault-rename-row input')!
    dispatchKey(rInput, { key: 'Enter', isComposing: true })
    assert.equal(renameCount, 0)
    dispatchKey(document, { key: 'Escape' })
    assert.equal(vaultClosed, 0)
    assert.ok(vaultMount.host.querySelector('.notes-vault-rename-row input') === null)
    vaultMount.unmount()

    // NoteStreamView arrow navigation
    const streamMount = mountWithHarness(
      <NoteStreamView
        locale="en" folder="" totalNoteCount={2}
        notes={[
          { path: 'a.md', folder: '', title: 'Alpha', excerpt: 'a', modifiedAt: 1, size: 10 },
          { path: 'b.md', folder: '', title: 'Beta', excerpt: 'b', modifiedAt: 2, size: 10 },
        ]}
        query="" globalSearchMatchCount={0}
        onSelectFolder={noop} onSelectAllNotes={noop} onOpenNotePinned={noop}
        onResetFilters={noop} onRescueSearchInAllNotes={noop} onCreateNote={noop} onOpenAssistant={noop} onRequestRenameNote={noop}
      />,
      { pluginId: 'builtin:notes' },
    )
    const cards = [...streamMount.host.querySelectorAll<HTMLButtonElement>('.notes-card-main')]
    assert.equal(cards.length, 2)
    act(() => { cards[0]!.focus() })
    dispatchKey(cards[0]!, { key: 'ArrowDown' })
    assert.ok(document.activeElement === cards[1])
    const cardMore = cards[1]!.closest('.notes-card')!.querySelector<HTMLButtonElement>('.notes-card-more-btn')!
    dispatchKey(cards[1]!, { key: 'ArrowRight' })
    assert.ok(document.activeElement === cardMore)
    dispatchKey(cardMore, { key: 'ArrowLeft' })
    assert.ok(document.activeElement === cards[1])
  })
})

describe('builtin:changes and remaining 8 plugins keyboard parity', () => {
  test('ChangesInspectorStage, ACP/Tiers/PortForward/Workflow drawers, Mermaid, openui, Plan, and Memory keyboard contracts', async () => {
    // 1. ChangesInspectorStage
    let backCalls = 0
    const files = [
      { path: 'a.ts', status: 'M' as const, additions: 2, deletions: 1, binary: false, untracked: false },
      { path: 'b.ts', status: 'A' as const, additions: 5, deletions: 0, binary: false, untracked: true },
    ]
    const chgMount = mountWithHarness(
      <ChangesInspectorStage
        mode="workbench" selection={{ kind: 'workspace', conversationId: 1 }}
        model={{
          worktreeEnabled: false, worktrees: [], scopedWorktrees: [], currentWorktree: undefined,
          scopedConversationId: 1, fileOpenConversationId: 1, fileOpenRootPath: '/repo', targetKey: 'conv:1',
          activeScope: 'working', effectiveWorkspaceScope: 'working', effectiveCommit: undefined, effectiveBase: undefined,
          isTurnScope: false, turnChanges: [], selectedTurnGroup: undefined, turnOptions: [], turnSelectValue: '',
          isTurnLoading: false, isTurnEmpty: false, selectedFileOutsideCwd: false,
          summaryScopeKey: 'working', summaryLoading: false, isSummaryInitialLoading: false, summaryError: undefined,
          currentWorkspace: {
            isGitRepo: true, nodeId: 'local', cwd: '/repo', repoRoot: '/repo', currentBranch: 'main',
            scope: 'working', diffBase: 'HEAD', commits: [], commitsTruncated: false, files, filesTruncated: false,
            summary: { totalFiles: 2, additions: 7, deletions: 1, untrackedCount: 1, dirtyFileCount: 2 },
          },
          isUnavailableWorktree: false, isNonGitWorkspace: false, hasReadySummary: true, isFilesTruncated: false,
          activeFiles: files, filteredFiles: files, activeCommits: [], showSearch: false,
          explicitFile: files[0], requestedFilePath: 'a.ts', isExplicitFileMissing: false, selectedFileEntry: files[0],
          activeFileCacheKey: 'a.ts', fileError: undefined, activeFileResult: undefined, activeBaseCommit: undefined, activeSelectedCommit: undefined,
          fileLoading: false, activeDiffBase: 'HEAD', scopeSegmentItems: [{ value: 'working', label: 'Working' }],
          showCommitSelector: false, commitOptions: [], commitSelectValue: '', refresh: noop, reloadSelectedFile: async () => {},
        }}
        targetSelectLabel="Target" showTargetSelector={false} targetKey="conv:1" targetOptions={[]}
        onSelectTarget={noop} searchQuery="" onSearchQueryChange={noop} onChangeScope={noop}
        onSelectCommit={noop} onSelectFile={noop} onStepFile={noop} onBackToFiles={() => { backCalls += 1 }}
      />,
      { pluginId: 'builtin:changes' },
    )
    const rows = [...chgMount.host.querySelectorAll<HTMLButtonElement>('.chg-file-row')]
    assert.equal(rows.length, 2)
    act(() => { rows[0]!.focus() })
    assert.equal(dispatchKey(rows[0]!, { key: 'ArrowDown', altKey: true }).defaultPrevented, false)
    assert.ok(document.activeElement === rows[0])
    dispatchKey(rows[0]!, { key: 'ArrowDown' })
    assert.ok(document.activeElement === rows[1])
    dispatchKey(chgMount.host.querySelector<HTMLElement>('[data-testid="changes-diff-detail"]')!, { key: 'Escape' })
    assert.equal(backCalls, 1)
    chgMount.unmount()

    // 2. ACP / Tiers / Port-forward / Workflow drawers IME-guarded Mod+Enter
    let acpSubmitted = 0
    const patches: Array<Record<string, unknown>> = []
    const acpMount = mountWithHarness(
      <AcpAgentDialog
        open inline creating editingAgent={undefined} draft={createEmptyDraft()}
        onPatchDraft={(p) => patches.push(p as Record<string, unknown>)}
        nodes={[{ id: 'local', kind: 'local', online: true }]} formError={null} actionError={undefined}
        probeResult={null} probing={false} saving={false} busy={false}
        onProbe={noop} onSubmit={() => { acpSubmitted += 1 }} onRequestDelete={noop} onClose={noop}
      />,
      { pluginId: 'builtin:acp' },
    )
    const manualIn = acpMount.host.querySelector<HTMLInputElement>('.acp-manual-model-row input')!
    setInput(manualIn, 'custom/model-1')
    dispatchKey(manualIn, { key: 'Enter', isComposing: true })
    assert.equal(patches.length, 0)
    dispatchKey(manualIn, { key: 'Enter' })
    assert.ok(patches.some((p) => Array.isArray(p['selectedModelIds']) && (p['selectedModelIds'] as string[]).includes('custom/model-1')))
    dispatchKey(manualIn, { key: 'Enter', ctrlKey: true, isComposing: true })
    assert.equal(acpSubmitted, 0)
    dispatchKey(manualIn, { key: 'Enter', ctrlKey: true })
    assert.equal(acpSubmitted, 1)
    acpMount.unmount()

    let tierSaves = 0
    const tierMount = mountWithHarness(
      <TierDetailDialog
        open mode="create" inline draft={{ id: 'fast', model: 'openai/gpt-5', thinkingLevel: '', suggestedThinkingLevel: '', description: '' }}
        existingIds={new Set()} starterPresets={[]} hostModels={{ models: [] }} pickerCopy={{}}
        dirty saving={false} busy={false} error={null} locale="en" translate={(x) => resolveLocalizedText(x, 'en')}
        onChange={noop} onApplyPreset={noop} onSave={() => { tierSaves += 1 }} onRequestDelete={noop} onClose={noop}
      />,
      { pluginId: 'builtin:tiers' },
    )
    const tierIn = tierMount.host.querySelector<HTMLInputElement>('input')!
    dispatchKey(tierIn, { key: 'Enter', ctrlKey: true, isComposing: true })
    assert.equal(tierSaves, 0)
    dispatchKey(tierIn, { key: 'Enter', ctrlKey: true })
    assert.equal(tierSaves, 1)
    tierMount.unmount()

    let pfSaves = 0
    const pfMount = mountWithHarness(
      <PortForwardRuleDialog
        open inline creating editingRule={undefined} editingRow={undefined}
        draft={{ name: 'web', nodeId: 'local', listenHost: '127.0.0.1', listenPort: '8080', targetHost: '127.0.0.1', targetPort: '3000', enabled: true }}
        onDraftChange={noop} formError={null} actionError={undefined} allowPublicBind={false}
        nodes={[{ id: 'local', kind: 'local', online: true }]} canSave busy={false} saving={false}
        onRequestDelete={noop} onClose={noop} onSubmit={() => { pfSaves += 1 }}
      />,
      { pluginId: 'builtin:port-forward' },
    )
    const pfIn = pfMount.host.querySelector<HTMLInputElement>('input')!
    dispatchKey(pfIn, { key: 'Enter', ctrlKey: true, isComposing: true })
    assert.equal(pfSaves, 0)
    dispatchKey(pfIn, { key: 'Enter', ctrlKey: true })
    assert.equal(pfSaves, 1)
    pfMount.unmount()

    const wfMount = mountWithHarness(
      <WorkflowPresetDialog
        inline
        preset={{ id: 'p1', name: 'Nightly', workflowName: 'deploy', confirmBeforeRun: false, pinned: false, health: { status: 'ok' }, createdAt: 1, updatedAt: 1 }}
        savedWorkflows={[{ name: 'deploy', size: 10, updatedAt: 1 }]}
        onClose={noop} onSaved={noop} onDeleted={noop} onOpenRun={noop}
      />,
      { pluginId: 'builtin:workflow' },
    )
    const wfIn = wfMount.host.querySelector<HTMLInputElement>('input')!
    dispatchKey(wfIn, { key: 'Enter', ctrlKey: true, isComposing: true })
    assert.equal(wfMount.actionCalls.filter((c) => c.actionId === 'preset_save').length, 0)
    dispatchKey(wfIn, { key: 'Enter', ctrlKey: true })
    await act(async () => { await Promise.resolve() })
    assert.equal(wfMount.actionCalls.filter((c) => c.actionId === 'preset_save').length, 1)
    wfMount.unmount()

    // 3. Mermaid ZoomPanStage auto-focus without global leak
    const mermaidMount = mountWithHarness(
      <MermaidPreviewModal code="graph TD; A-->B" svg='<svg viewBox="0 0 100 100"></svg>' onClose={noop} />,
      { pluginId: 'builtin:mermaid' },
    )
    const stage = document.querySelector<HTMLElement>('.helmx-zoom-stage')!
    assert.ok(stage !== null && document.activeElement === stage)
    dispatchKey(stage, { key: '+' })
    assert.ok(document.body.textContent?.includes('120%'))
    act(() => { stage.blur() })
    dispatchKey(window, { key: '+' })
    assert.ok(document.body.textContent?.includes('120%'))
    mermaidMount.unmount()

    // 4. openui TextInputImpl & SchemaFormImpl
    const cardActions: Array<Record<string, unknown>> = []
    const cardCtx = { scope: {}, locale: 'en' as const, runAction: (_a: unknown, s: Record<string, unknown>) => cardActions.push(s), isPending: () => false, isSucceeded: () => false, renderChildren: () => null }
    const cardMount = mountWithHarness(
      <>
        <TextInputImpl node={{ props: { label: 'Prompt', action: 'go' } }} ctx={cardCtx} />
        <SchemaFormImpl
          node={{ props: { action: 'submit', schema: { type: 'object', properties: { notes: { type: 'array', items: { type: 'string' }, title: 'Notes' } } } } }}
          ctx={cardCtx}
        />
      </>,
      { pluginId: 'builtin:openui' },
    )
    const txtIn = cardMount.host.querySelector<HTMLInputElement>('input')!
    setInput(txtIn, 'hello')
    dispatchKey(txtIn, { key: 'Enter', isComposing: true })
    assert.equal(cardActions.length, 0)
    dispatchKey(txtIn, { key: 'Enter' })
    assert.deepEqual({ len: cardActions.length, val: cardActions[0]!['$value'] }, { len: 1, val: 'hello' })
    const ta = cardMount.host.querySelector<HTMLTextAreaElement>('textarea')!
    setInput(ta, 'line1\nline2')
    dispatchKey(ta, { key: 'Enter', ctrlKey: true, isComposing: true })
    assert.equal(cardActions.length, 1)
    dispatchKey(ta, { key: 'Enter', ctrlKey: true })
    assert.equal(cardActions.length, 2)
    cardMount.unmount()

    // 5. Plan menu shortcut & PlanWorkbenchPanel auto-focus + Esc
    const planMenu = mountWithHarness(
      <DropdownMenu open><DropdownMenuContent inline><PlanMenuItem profileId="assistant" setDraftMeta={noop} /></DropdownMenuContent></DropdownMenu>,
      { pluginId: 'builtin:plan' },
    )
    assert.ok(planMenu.host.textContent?.includes('Ctrl+.'))
    planMenu.unmount()

    const planMount = mountWithHarness(
      <PlanWorkbenchPanel conversation={makeConversationSummary({ id: 42, profileId: 'assistant', ownedBy: 'human' })} />,
      { pluginId: 'builtin:plan', sessionDocs: { 'builtin:plan/plan': { mode: 'planning', awaitingApproval: false, draft: { version: 1, title: 'My Plan', markdown: '# Step 1', updatedAt: 1 } } } },
    )
    act(() => { [...planMount.host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('Edit'))!.click() })
    const planTitle = planMount.host.querySelector<HTMLInputElement>('.plan-editor input')!
    assert.ok(document.activeElement === planTitle)
    dispatchKey(planTitle, { key: 'Escape', isComposing: true })
    assert.ok(planMount.host.querySelector('.plan-editor') !== null)
    dispatchKey(planTitle, { key: 'Escape' })
    assert.ok(planMount.host.querySelector('.plan-editor') === null)
    planMount.unmount()

    // 6. Memory create topic form Mod+Enter & Esc
    const memMount = mountWithHarness(
      <ProfileMemorySection profileId="assistant" isNew={false} disabled={false} />,
      {
        pluginId: 'builtin:memory',
        onAction: async (id, input) =>
          id === 'get' ? { ...input as object, enabled: true, content: 'core', topics: [] }
            : id === 'dream_status' ? { config: { enabled: false, hour: 3, timezone: 'UTC' }, running: [], profiles: [{ profileId: 'assistant', candidateCount: 0 }] }
              : { ok: true, topic: 'notes' },
      },
    )
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    const findNewTopic = () => [...memMount.host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('New topic'))
    act(() => { findNewTopic()!.click() })
    const slugIn = memMount.host.querySelector<HTMLInputElement>('input[placeholder*="conventions"], input')!
    assert.ok(document.activeElement === slugIn)
    setInput(slugIn, 'my-topic')
    dispatchKey(slugIn, { key: 'Enter', ctrlKey: true, isComposing: true })
    assert.equal(memMount.actionCalls.filter((c) => c.actionId === 'set').length, 0)
    dispatchKey(slugIn, { key: 'Escape' })
    assert.ok(findNewTopic() !== undefined)
    act(() => { findNewTopic()!.click() })
    const slugIn2 = memMount.host.querySelector<HTMLInputElement>('input')!
    setInput(slugIn2, 'deploy-notes')
    dispatchKey(slugIn2, { key: 'Enter', ctrlKey: true })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    assert.ok(memMount.actionCalls.some((c) => c.actionId === 'set'))
  })
})
