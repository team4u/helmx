/**
 * Coordinate context-menu integration unit tests for built-in plugins:
 * `builtin:notes`, `builtin:terminal`, and `builtin:port-forward`.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createReactDomHarness } from '@helmx/test-kit/dom'
import type { NodeInfo, PluginClientContext as PluginClientContextType } from '@helmx/protocol/browser'
import {
  ConfirmDialog,
  ScreenHostContext,
  UiLocaleProvider,
  UiStateProvider,
  UiStateScope,
  UiStateStore,
  type ScreenHostState,
} from '@helmx/ui'
import { createPluginClientContext, PluginClientContext, PluginClientHostContext } from '@helmx/plugin-client'
import { createFakeXtermAddonConstructors, createTerminalHostPort, makeTerminalViewItem } from './helpers/terminal-test-harness.js'

const { NotesSidebar } = await import('../src/notes/client/NotesSidebar.tsx')
const { NoteStreamView } = await import('../src/notes/client/NoteStreamView.tsx')
const { BUILTIN_DEFAULT_PRESETS, TERMINAL_PLUGIN_ID, TERMINAL_PRESETS_DOC, TERMINAL_SESSIONS_DOC, TERMINAL_SUMMARY_DOC } =
  await import('../src/terminal/client/types.ts')
const { TerminalWorkspaceScreen } = await import('../src/terminal/client/screen.tsx')
const { TerminalOverviewStage } = await import('../src/terminal/client/TerminalOverviewStage.tsx')
const { PortForwardRuleList } = await import('../src/port-forward/client/list.tsx')
const { PortForwardManagerScreen } = await import('../src/port-forward/client/manager.tsx')
const { PF_RULES_DOC, PF_RUNTIME_DOC, synthesizeMappingRow } = await import('../src/port-forward/client/models.ts')
import type { NoteSummary, NoteTreeNode } from '../src/notes/client/models.ts'
import type { TerminalListItem } from '../src/terminal/client/types.ts'
import type { PortForwardRule } from '../src/port-forward/client/models.ts'

const e = React.createElement
const noop = () => {}
const dom = createReactDomHarness<Root, React.ReactElement>({ react: React, act, loadCreateRoot: async () => createRoot, syncUnmount: true })
let mounted: Awaited<ReturnType<typeof dom.mountDomRoot>> | undefined

afterEach(async () => {
  window.getSelection()?.removeAllRanges()
  await mounted?.unmount()
  mounted = undefined
  dom.resetHappyDom()
})

const settleMenuClose = () => act(async () => { await new Promise((r) => window.setTimeout(r, 0)) })
const localNodes: NodeInfo[] = [{ id: 'local', kind: 'local', online: true, hostname: 'hub' }]

async function mountWithProviders(
  pluginId: string, element: React.ReactElement,
  overrides: Partial<PluginClientContextType> = {},
  hostPort = createTerminalHostPort({ locale: 'en', nodes: localNodes }).hostPort,
) {
  await mounted?.unmount()
  const ctx = {
    ...createPluginClientContext(hostPort, pluginId, undefined),
    callAction: async () => ({}),
    fetchRoute: async () => { throw new Error('fetchRoute not used') },
    ...overrides,
  }
  mounted = await dom.mountDomRoot(
    <UiLocaleProvider locale={ctx.locale}>
      <UiStateProvider store={new UiStateStore()}>
        <UiStateScope owner={pluginId}>
          <PluginClientHostContext.Provider value={hostPort}>
            <PluginClientContext.Provider value={ctx}>{element}</PluginClientContext.Provider>
          </PluginClientHostContext.Provider>
        </UiStateScope>
      </UiStateProvider>
    </UiLocaleProvider>,
  )
  return mounted.container
}

const openContextMenu = async (target: EventTarget, init: MouseEventInit = {}): Promise<MouseEvent> => {
  const ev = new MouseEvent('contextmenu', { clientX: 160, clientY: 88, button: 2, bubbles: true, cancelable: true, ...init })
  await act(async () => { target.dispatchEvent(ev) })
  return ev
}

const menuLabels = (): string[] => [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((el) => el.textContent?.trim() ?? '')

const clickAndSettle = async (item: HTMLElement) => {
  await dom.actClick(item)
  await settleMenuClose()
}

const clickMenuItem = async (label: string) => {
  const item = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => (el.textContent?.trim() ?? '') === label)
  assert.ok(item !== undefined, `Expected menu item "${label}"`)
  await clickAndSettle(item)
}

const openButtonMenu = async (btn: HTMLElement) => {
  await act(async () => { btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
  return menuLabels()
}

const assertSelectionBypass = async (node: HTMLElement, clientX: number, clientY: number) => {
  const range = document.createRange()
  range.selectNodeContents(node)
  const sel = window.getSelection()!
  sel.removeAllRanges()
  sel.addRange(range)
  assert.equal((await openContextMenu(node, { clientX, clientY })).defaultPrevented, false)
  assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)
  sel.removeAllRanges()
}

const assertDialogHasFocus = (role: 'alertdialog' | 'dialog'): HTMLElement => {
  const dlg = document.body.querySelector<HTMLElement>(`[role="${role}"]`)!
  assert.ok(dlg !== null && dlg.contains(document.activeElement))
  return dlg
}

describe('built-in plugin context menus', () => {
  test('NotesSidebar: right-click matches button menu, isolates nested rows, respects guardrails, restores focus & yields to ConfirmDialog', async () => {
    const events: string[] = []
    const tree: NoteTreeNode[] = [{
      kind: 'dir', name: 'projects', path: 'projects', count: 2,
      children: [{ kind: 'dir', name: 'helmx', path: 'projects/helmx', count: 1, children: [{ kind: 'file', name: 'roadmap.md', path: 'projects/helmx/roadmap.md', title: 'Roadmap' }] }],
    }]

    function Harness() {
      const [pendingDelete, setPendingDelete] = useState<string | null>(null)
      return e('div', { onContextMenu: () => events.push('outer-bubbled') },
        e(NotesSidebar, {
          locale: 'en', vaults: [{ id: 'default', label: 'Default', nodeId: 'local', path: '/vault', isDefault: true, exists: true, online: true }],
          activeVaultId: 'default', tree, totalNoteCount: 2, folder: '', selectedPath: '', query: '',
          expandedDirs: new Set(['projects', 'projects/helmx']),
          onSelectVault: noop, onOpenLinkFolder: noop, onOpenManageVaults: noop, onQueryChange: noop, onSelectAllNotes: noop,
          onToggleDir: noop, onSelectFolder: noop, onSelectNote: noop, onRefresh: noop, refreshing: false, onResetFilters: noop,
          onOpenNoteSplit: (p) => events.push(`split:${p}`), onCreateNoteInFolder: (d) => events.push(`new-note:${d}`),
          onRequestCreateFolder: (d) => events.push(`new-dir:${d}`), onRequestRenameFolder: (d) => events.push(`rename-dir:${d}`),
          onRequestDeleteFolder: (d) => { events.push(`delete-dir:${d}`); setPendingDelete(d) },
          onRequestRenameNote: (p) => events.push(`rename-note:${p}`), onRequestMoveNote: (p) => events.push(`move-note:${p}`),
          onRequestDeleteNote: (p) => { events.push(`delete-note:${p}`); setPendingDelete(p) },
        }),
        e(ConfirmDialog, {
          open: pendingDelete !== null, onOpenChange: (o) => { if (!o) setPendingDelete(null) },
          title: 'Confirm delete', description: `Delete ${pendingDelete ?? ''}?`, confirmText: 'Delete', cancelText: 'Cancel', danger: true,
          onConfirm: () => setPendingDelete(null),
        }),
      )
    }

    const host = await mountWithProviders('builtin:notes', e(Harness))
    assert.equal(document.body.querySelectorAll('.helmx-context-menu-anchor').length, 0)
    const [parentDirRow, childDirRow] = [...host.querySelectorAll<HTMLDivElement>('.notes-tree-dir-row')]
    const fileRow = host.querySelector<HTMLDivElement>('.notes-tree-file-row')!
    const childDirBtn = childDirRow!.querySelector<HTMLButtonElement>('.notes-tree-dir-btn')!
    const fileBtn = fileRow.querySelector<HTMLButtonElement>('.notes-tree-file')!

    const btnFolderItems = await openButtonMenu(childDirRow!.querySelector<HTMLButtonElement>('.notes-tree-more-btn')!)
    assert.deepEqual(btnFolderItems, ['New note here', 'New subfolder', 'Rename / Move', 'Delete folder'])

    const childEv = await openContextMenu(childDirRow!, { clientX: 142, clientY: 94 })
    assert.equal(childEv.defaultPrevented, true)
    assert.equal(childDirRow!.getAttribute('data-context-menu-open'), 'true')
    assert.equal(parentDirRow!.getAttribute('data-context-menu-open'), null)
    assert.deepEqual(events, [])
    assert.deepEqual(menuLabels(), btnFolderItems)

    await clickMenuItem('Rename / Move')
    assert.deepEqual(events, ['rename-dir:projects/helmx'])
    assert.equal(childDirRow!.getAttribute('data-context-menu-open'), null)
    assert.ok(document.activeElement === childDirBtn)

    await openContextMenu(fileRow, { clientX: 155, clientY: 132 })
    assert.equal(fileRow.getAttribute('data-context-menu-open'), 'true')
    assert.deepEqual(menuLabels(), ['Open in right panel', 'Rename', 'Move to...', 'Delete'])
    await clickMenuItem('Delete')
    assert.deepEqual(events, ['rename-dir:projects/helmx', 'delete-note:projects/helmx/roadmap.md'])
    const alertDialog = assertDialogHasFocus('alertdialog')
    await clickAndSettle([...alertDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Cancel')!)

    // Keyboard Shift+F10 anchor fallback
    fileBtn.getBoundingClientRect = () => ({ left: 32, top: 120, right: 210, bottom: 148, width: 178, height: 28, x: 32, y: 120, toJSON: () => ({}) }) as DOMRect
    await openContextMenu(fileBtn, { clientX: 0, clientY: 0, button: 0, shiftKey: true })
    const anchor = document.body.querySelector<HTMLElement>('.helmx-context-menu-anchor')!
    assert.deepEqual([anchor.style.getPropertyValue('--helmx-context-x'), anchor.style.getPropertyValue('--helmx-context-y')], ['32px', '148px'])
    await clickMenuItem('Open in right panel')
    assert.equal(events.at(-1), 'split:projects/helmx/roadmap.md')
    assert.ok(document.activeElement === fileBtn)

    // Guardrails: Shift+Right-click & editable input
    assert.equal((await openContextMenu(fileRow, { shiftKey: true, clientX: 160, clientY: 130 })).defaultPrevented, false)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)
    const inp = document.createElement('input')
    fileRow.appendChild(inp)
    assert.equal((await openContextMenu(inp, { clientX: 160, clientY: 130 })).defaultPrevented, false)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)
    inp.remove()
  })

  test('NoteStreamView: card right-click opens menu, yields to ConfirmDialog, and bypasses active selection', async () => {
    const events: string[] = []
    const notes: NoteSummary[] = [{ path: 'topics/guide.md', title: 'Architecture Guide', folder: 'topics', excerpt: 'Selectable excerpt text.', preview: 'Selectable excerpt text.', size: 24, modifiedAt: 1_760_000_000_000 }]
    function StreamHarness() {
      const [confirmPath, setConfirmPath] = useState<string | null>(null)
      return e(React.Fragment, null,
        e(NoteStreamView, {
          locale: 'en', folder: '', totalNoteCount: 1, notes, query: '', globalSearchMatchCount: 0,
          onSelectFolder: noop, onSelectAllNotes: noop, onOpenNotePinned: noop, onResetFilters: noop,
          onRescueSearchInAllNotes: noop, onCreateNote: noop, onOpenAssistant: noop,
          onRequestRenameNote: (p) => events.push(`rename:${p}`), onRequestMoveNote: (p) => events.push(`move:${p}`),
          onRequestDeleteNote: (p) => { events.push(`delete:${p}`); setConfirmPath(p) },
        }),
        e(ConfirmDialog, {
          open: confirmPath !== null, onOpenChange: (o) => { if (!o) setConfirmPath(null) },
          title: 'Delete note', description: `Delete ${confirmPath ?? ''}?`, confirmText: 'Delete', cancelText: 'Cancel', danger: true,
          onConfirm: () => setConfirmPath(null),
        }),
      )
    }

    const host = await mountWithProviders('builtin:notes', e(StreamHarness))
    const card = host.querySelector<HTMLElement>('.notes-card')!
    const cardMain = card.querySelector<HTMLButtonElement>('.notes-card-main')!
    const excerpt = card.querySelector<HTMLElement>('.notes-card-preview')!

    await assertSelectionBypass(excerpt, 200, 140)

    await openContextMenu(card, { clientX: 220, clientY: 160 })
    assert.equal(card.getAttribute('data-context-menu-open'), 'true')
    assert.deepEqual(menuLabels(), ['Rename', 'Move to...', 'Delete'])
    await clickMenuItem('Rename')
    assert.deepEqual(events, ['rename:topics/guide.md'])
    assert.equal(card.getAttribute('data-context-menu-open'), null)
    assert.ok(document.activeElement === cardMain)

    await openContextMenu(card, { clientX: 220, clientY: 160 })
    await clickMenuItem('Delete')
    assertDialogHasFocus('alertdialog')
  })

  test('Terminal sidebar & TerminalOverviewStage: right-click matches button menu, respects guardrails, restores focus & yields to dialogs', async () => {
    const runningItem = makeTerminalViewItem({
      id: 'term-run', title: 'Build Runner', cwd: '/workspace/app', processState: 'running',
      createdAt: 1_760_000_000_000, lastActivityAt: 1_760_000_010_000,
    })
    const exitedItem = makeTerminalViewItem({
      id: 'term-exit', title: 'Finished Job', cwd: '/workspace/job', processState: 'exited', exitCode: 1,
      generation: 2, attachedClients: 0, createdAt: 1_760_000_000_000, lastActivityAt: 1_760_000_005_000,
    })

    // Part A: TerminalOverviewStage
    const overviewEvents: string[] = []
    function OverviewHarness() {
      const [pendingClose, setPendingClose] = useState<TerminalListItem | null>(null)
      return e(React.Fragment, null,
        e(TerminalOverviewStage, {
          items: [runningItem, exitedItem], presets: BUILTIN_DEFAULT_PRESETS, nodeNames: new Map([['local', 'Local']]),
          groupBy: 'status', collapsedGroups: {}, onToggleGroup: noop, selectedNodeFilter: 'all', selectedProjectFilter: 'all',
          statusFilter: 'all', searchQuery: '', onResetFilters: noop,
          onSelectTerminal: (id) => overviewEvents.push(`select:${id}`), onOpenSplitTerminal: (id) => overviewEvents.push(`split:${id}`),
          onRequestRestart: (i) => overviewEvents.push(`restart:${i.id}`), onRequestNewFromTerminal: (i) => overviewEvents.push(`new-from:${i.id}`),
          onRequestRename: (i) => overviewEvents.push(`rename:${i.id}`),
          onRequestClose: (i) => { overviewEvents.push(`close:${i.id}`); setPendingClose(i) },
        }),
        e(ConfirmDialog, {
          open: pendingClose !== null, onOpenChange: (o) => { if (!o) setPendingClose(null) },
          title: 'Close terminal', description: `Close ${pendingClose?.title ?? ''}?`, confirmText: 'Close', cancelText: 'Cancel', danger: true,
          onConfirm: () => setPendingClose(null),
        }),
      )
    }

    const overviewHost = await mountWithProviders(TERMINAL_PLUGIN_ID, e(OverviewHarness))
    const exitedCard = overviewHost.querySelector<HTMLElement>('[data-testid="terminal-overview-card"][data-terminal-id="term-exit"]')!
    const exitedTrigger = exitedCard.querySelector<HTMLButtonElement>('.helmx-triage-card-open')!
    const subtitleEl = exitedCard.querySelector<HTMLElement>('.helmx-triage-card-sub')!

    await assertSelectionBypass(subtitleEl, 260, 180)

    const overviewBtnLabels = await openButtonMenu(exitedCard.querySelector<HTMLButtonElement>('[data-testid="terminal-overview-actions-term-exit"]')!)
    assert.ok(overviewBtnLabels.includes('Restart'))
    await openContextMenu(exitedCard, { clientX: 240, clientY: 160 })
    assert.equal(exitedCard.getAttribute('data-context-menu-open'), 'true')
    assert.deepEqual(menuLabels(), overviewBtnLabels)
    await clickMenuItem('Restart')
    assert.deepEqual(overviewEvents, ['restart:term-exit'])
    assert.equal(exitedCard.getAttribute('data-context-menu-open'), null)
    assert.ok(document.activeElement === exitedTrigger)

    await openContextMenu(exitedCard, { clientX: 240, clientY: 160 })
    await clickAndSettle(document.body.querySelector<HTMLElement>('[data-testid="terminal-overview-close-term-exit"]')!)
    assertDialogHasFocus('alertdialog')

    // Part B: TerminalSidebar inside TerminalWorkspaceScreen
    const splitTargets: string[] = []
    const termHarness = createTerminalHostPort({
      locale: 'en',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: { items: [runningItem, exitedItem] },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: { total: 2, running: 1, attention: 0, byNode: { local: { total: 2, running: 1, attention: 0 } } },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: BUILTIN_DEFAULT_PRESETS },
      },
      nodes: localNodes,
    })
    const sidebarSlot = document.createElement('div')
    document.body.appendChild(sidebarSlot)
    try {
      await mountWithProviders(
        TERMINAL_PLUGIN_ID,
        e(ScreenHostContext.Provider, { value: { hosted: true, active: true, multiDocHosted: false, sidebarSlot } satisfies ScreenHostState },
          e(TerminalWorkspaceScreen, { pluginId: TERMINAL_PLUGIN_ID, screenId: 'workspace', params: { id: 'term-run' }, setParams: noop, inlineDialog: true, xtermCtors: createFakeXtermAddonConstructors().ctors })),
        { ...termHarness.ctx, openSplitScreen: (t) => splitTargets.push(t) }, termHarness.hostPort,
      )
      assert.equal(sidebarSlot.querySelectorAll('.helmx-working-set-list .helmx-working-set-row').length, 2)
      const runRow = sidebarSlot.querySelector<HTMLDivElement>('[data-terminal-row-id="term-run"]')!
      const runRowMain = runRow.querySelector<HTMLButtonElement>('.helmx-working-set-row-open')!

      const sidebarLabels = await openButtonMenu(runRow.querySelector<HTMLButtonElement>('[data-testid="terminal-sidebar-actions-term-run"]')!)
      await openContextMenu(runRow, { clientX: 110, clientY: 145 })
      assert.equal(runRow.getAttribute('data-context-menu-open'), 'true')
      assert.deepEqual(menuLabels(), sidebarLabels)
      await clickAndSettle(document.body.querySelector<HTMLElement>('[data-testid="terminal-sidebar-split-term-run"]')!)
      assert.equal(splitTargets.length, 1)
      assert.equal(runRow.getAttribute('data-context-menu-open'), null)
      assert.ok(document.activeElement === runRowMain)

      assert.equal((await openContextMenu(runRow, { shiftKey: true, clientX: 110, clientY: 145 })).defaultPrevented, false)

      await openContextMenu(runRow, { clientX: 110, clientY: 145 })
      await clickAndSettle(document.body.querySelector<HTMLElement>('[data-testid="terminal-sidebar-rename-term-run"]')!)
      const renameDlg = assertDialogHasFocus('dialog')
      await clickAndSettle([...renameDlg.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Cancel')!)

      await openContextMenu(runRow, { clientX: 110, clientY: 145 })
      await clickAndSettle(document.body.querySelector<HTMLElement>('[data-testid="terminal-sidebar-close-term-run"]')!)
      assertDialogHasFocus('alertdialog')
    } finally {
      sidebarSlot.remove()
    }
  })

  test('PortForwardRuleList & PortForwardManagerScreen: right-click actions, guardrails, busy state & ConfirmDialog yield', async () => {
    const nodes = localNodes
    const rules: PortForwardRule[] = [
      { id: 'pf-1', name: 'redis-local', nodeId: 'local', listenHost: '127.0.0.1', listenPort: 16379, targetHost: '127.0.0.1', targetPort: 6379, enabled: true, createdAt: 1000, updatedAt: 1000 },
      { id: 'pf-2', name: 'metrics-paused', nodeId: 'local', listenHost: '127.0.0.1', listenPort: 19100, targetHost: '127.0.0.1', targetPort: 9100, enabled: false, createdAt: 1001, updatedAt: 1001 },
    ]
    const runtime = {
      'pf-1': { listenerState: 'listening' as const, activeConnections: 1, totalConnections: 3 },
      'pf-2': { listenerState: 'stopped' as const, activeConnections: 0, totalConnections: 0 },
    }
    const rows = rules.map((r) => synthesizeMappingRow(r, runtime, nodes))

    // Part A: Isolated PortForwardRuleList
    const listEvents: string[] = []
    const listHost = await mountWithProviders(
      'builtin:port-forward',
      e(PortForwardRuleList, {
        rows, hasRules: true, nodes, editingId: undefined, busy: false, pendingKey: undefined, onResetFilters: noop,
        onToggle: (row, next) => listEvents.push(`toggle:${row.id}:${next}`),
        onRequestDelete: (row) => listEvents.push(`delete:${row.id}`),
        onSelect: (id) => listEvents.push(`edit:${id}`),
      }),
    )
    const enabledRow = listHost.querySelector<HTMLElement>('[data-rule-id="pf-1"]')!
    const stoppedRow = listHost.querySelector<HTMLElement>('[data-rule-id="pf-2"]')!
    assert.deepEqual([listHost.querySelectorAll('[role="switch"]').length, listHost.querySelectorAll('button[aria-label="Delete"]').length], [2, 2])

    const routeCode = enabledRow.querySelector<HTMLElement>('.pf-route-listen')!
    await assertSelectionBypass(routeCode, 180, 100)
    assert.equal((await openContextMenu(enabledRow, { shiftKey: true, clientX: 180, clientY: 100 })).defaultPrevented, false)

    await openContextMenu(enabledRow, { clientX: 190, clientY: 105 })
    assert.equal(enabledRow.getAttribute('data-context-menu-open'), 'true')
    assert.deepEqual(menuLabels(), ['Edit', 'Stop', 'Delete'])
    await clickMenuItem('Stop')
    assert.deepEqual(listEvents, ['toggle:pf-1:false'])
    assert.equal(enabledRow.getAttribute('data-context-menu-open'), null)
    assert.ok(document.activeElement === enabledRow.querySelector<HTMLButtonElement>('.helmx-list-row-trigger'))

    await openContextMenu(stoppedRow, { clientX: 190, clientY: 155 })
    assert.deepEqual(menuLabels(), ['Edit', 'Start', 'Delete'])
    await clickMenuItem('Edit')
    assert.deepEqual(listEvents, ['toggle:pf-1:false', 'edit:pf-2'])
    assert.ok(document.activeElement === stoppedRow.querySelector<HTMLButtonElement>('.helmx-list-row-trigger'))

    // Busy disables Start/Stop & Delete
    const busyHost = await mountWithProviders(
      'builtin:port-forward',
      e(PortForwardRuleList, {
        rows, hasRules: true, nodes, editingId: undefined, busy: true, pendingKey: 'delete:pf-1', onResetFilters: noop,
        onToggle: () => assert.fail('busy must disable Stop/Start'), onRequestDelete: () => assert.fail('busy must disable Delete'), onSelect: noop,
      }),
    )
    await openContextMenu(busyHost.querySelector<HTMLElement>('[data-rule-id="pf-1"]')!, { clientX: 190, clientY: 105 })
    const busyItems = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    assert.deepEqual([busyItems.length, busyItems[1]!.getAttribute('aria-disabled'), busyItems[2]!.getAttribute('aria-disabled')], [3, 'true', 'true'])

    // Part B: PortForwardManagerScreen Delete -> ConfirmDialog
    const actionCalls: Array<{ actionId: string; input: unknown }> = []
    const notices: Array<{ message: string; tone?: string }> = []
    const pluginId = 'builtin:port-forward'
    const docs = { [`${pluginId}/${PF_RULES_DOC}`]: { items: rules }, [`${pluginId}/${PF_RUNTIME_DOC}`]: { byId: runtime } }
    const mgrHost = await mountWithProviders(
      pluginId, e(PortForwardManagerScreen, { pluginId, screenId: 'main', isSplit: false, params: {}, setParams: noop, inlineDialog: true }),
      {
        async callAction(actionId, input) {
          actionCalls.push({ actionId, input })
          if (actionCalls.length === 1) throw new Error('Listener is busy')
          return {}
        },
        notify: (message, tone) => notices.push({ message, tone }),
      },
      createTerminalHostPort({ locale: 'en', docs, nodes }).hostPort,
    )
    const confirmDeletion = async () => {
      await openContextMenu(mgrHost.querySelector<HTMLElement>('[data-rule-id="pf-1"]')!, { clientX: 200, clientY: 120 })
      await clickMenuItem('Delete')
      const pfAlert = assertDialogHasFocus('alertdialog')
      await clickAndSettle([...pfAlert.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.className.includes('btn-danger'))!)
    }
    await confirmDeletion()
    assert.match(mgrHost.textContent ?? '', /Listener is busy/)
    assert.deepEqual(notices, [])

    await confirmDeletion()
    assert.deepEqual(actionCalls, Array(2).fill({ actionId: 'delete', input: { id: 'pf-1' } }))
    assert.doesNotMatch(mgrHost.textContent ?? '', /Listener is busy/)
    assert.deepEqual(notices, [{ message: 'Deleted mapping "redis-local"', tone: 'success' }])
  })
})
