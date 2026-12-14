/**
 * Coordinate context-menu integration unit tests for built-in plugins:
 * 1. `builtin:notes` (`NotesSidebar` folder/file tree rows + `NoteStreamView` cards);
 * 2. `builtin:terminal` (`TerminalSidebar` rows in `TerminalWorkspaceScreen` + `TerminalOverviewStage` cards);
 * 3. `builtin:port-forward` (`PortForwardRuleList` + `PortForwardManagerScreen` rule rows).
 *
 * Covers:
 * - Zero extra DOM when closed;
 * - Equivalent menu items & single-state mutual exclusion between left-click `...` and right-click;
 * - `[data-context-menu-open="true"]` lifecycle;
 * - Guardrails: editable `<input>` passthrough, active text selection passthrough, pointer `Shift+Right-click` passthrough;
 * - Nested tree row propagation isolation (no parent bubbling);
 * - Keyboard `ContextMenu` / `Shift+F10` anchor geometry fallback;
 * - Focus return to originating trigger button on close and yielding focus to follow-up `<ConfirmDialog>` / `<ModalDialog>`.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import type {
  NodeInfo,
  PluginClientContext as PluginClientContextType,
} from '@helmx/protocol/browser'
import {
  ConfirmDialog,
  ScreenHostContext,
  UiLocaleProvider,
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
  type PluginClientHostPort,
} from '@helmx/plugin-client'
import {
  createFakeXtermAddonConstructors,
  createTerminalHostPort,
  registerTerminalCssStub,
} from './helpers/terminal-test-harness.js'

registerTerminalCssStub()

const { NotesSidebar } = await import('../src/notes/client/NotesSidebar.tsx')
const { NoteStreamView } = await import('../src/notes/client/NoteStreamView.tsx')
const {
  BUILTIN_DEFAULT_PRESETS,
  TERMINAL_PLUGIN_ID,
  TERMINAL_PRESETS_DOC,
  TERMINAL_SESSIONS_DOC,
  TERMINAL_SUMMARY_DOC,
  defaultAgentSignal,
} = await import('../src/terminal/client/types.ts')
const { TerminalWorkspaceScreen } = await import('../src/terminal/client/screen.tsx')
const { TerminalOverviewStage } = await import('../src/terminal/client/TerminalOverviewStage.tsx')
const { PortForwardRuleList } = await import('../src/port-forward/client/list.tsx')
const { PortForwardManagerScreen } = await import('../src/port-forward/client/manager.tsx')
const { PF_RULES_DOC, PF_RUNTIME_DOC, synthesizeMappingRow } = await import(
  '../src/port-forward/client/models.ts'
)
import type { NoteSummary, NoteTreeNode } from '../src/notes/client/models.ts'
import type { TerminalListItem } from '../src/terminal/client/types.ts'
import type { PortForwardRule, SynthesizedPortForwardRow } from '../src/port-forward/client/models.ts'

const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

let activeRoot: Root | null = null
let activeHost: HTMLElement | null = null

afterEach(() => {
  window.getSelection()?.removeAllRanges()
  if (activeRoot !== null) {
    act(() => activeRoot?.unmount())
    activeRoot = null
  }
  if (activeHost !== null) {
    activeHost.remove()
    activeHost = null
  }
  resetHappyDom({ react: React })
})

async function settleMenuClose(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => window.setTimeout(resolve, 0))
  })
}

function makePluginCtx(
  pluginId: string,
  options: {
    locale?: HelmxLocale
    onAction?: (actionId: string, input: unknown) => Promise<unknown> | unknown
  } = {},
): PluginClientContextType {
  const locale = options.locale ?? 'en'
  return {
    pluginId,
    callAction: async (actionId, input) => (await options.onAction?.(actionId, input)) ?? {},
    fetchRoute: async () => {
      throw new Error('fetchRoute not used')
    },
    submitInput: async () => {},
    openScreen: () => {},
    openSplitScreen: () => {},
    openAgentStandby: () => {},
    openConversationDrawer: () => {},
    openArtifact: () => {},
    openWorkbench: () => {},
    closeWorkbench: () => {},
    notify: () => {},
    getPluginDoc: async () => undefined,
    getPluginSessionDoc: async () => undefined,
    theme: 'dark',
    locale,
    translate: (text) => resolveLocalizedText(text, locale),
  }
}

function makeHostPort(options: {
  locale?: HelmxLocale
  docs?: Record<string, unknown>
  nodes?: NodeInfo[]
} = {}): PluginClientHostPort {
  return createTerminalHostPort({
    locale: options.locale ?? 'en',
    docs: options.docs,
    nodes: options.nodes ?? [{ id: 'local', kind: 'local', online: true, hostname: 'hub' }],
  }).hostPort
}

async function mountWithProviders(
  pluginCtx: PluginClientContextType,
  element: React.ReactElement,
  hostPort: PluginClientHostPort = makeHostPort(),
): Promise<HTMLElement> {
  ensureHappyDom()
  const host = document.createElement('div')
  document.body.appendChild(host)
  activeHost = host
  activeRoot = createRoot(host)
  const store = new UiStateStore()
  await act(async () => {
    activeRoot!.render(
      e(
        UiLocaleProvider,
        { initialLocale: pluginCtx.locale },
        e(
          UiStateProvider,
          { store },
          e(
            UiStateScope,
            { owner: pluginCtx.pluginId },
            e(
              PluginClientHostContext.Provider,
              { value: hostPort },
              e(PluginClientContext.Provider, { value: pluginCtx }, element),
            ),
          ),
        ),
      ),
    )
  })
  return host
}

function dispatchContextMenu(
  target: EventTarget,
  init: MouseEventInit = {},
): MouseEvent {
  const ev = new MouseEvent('contextmenu', {
    clientX: 160,
    clientY: 88,
    button: 2,
    bubbles: true,
    cancelable: true,
    ...init,
  })
  target.dispatchEvent(ev)
  return ev
}

function getVisibleMenuItemTexts(): string[] {
  return [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].map(
    (el) => el.textContent?.trim() ?? '',
  )
}

function clickVisibleMenuItem(label: string): void {
  const item = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (el) => (el.textContent?.trim() ?? '') === label,
  )
  assert.ok(item !== undefined, `Expected menu item "${label}" to be mounted`)
  item.click()
}

function selectTextInside(node: Node): void {
  const range = document.createRange()
  range.selectNodeContents(node)
  const sel = window.getSelection()!
  sel.removeAllRanges()
  sel.addRange(range)
}

describe('built-in plugin context menus', () => {
  test('NotesSidebar: folder/file right-click matches button menu, isolates nested tree rows, respects input/Shift guardrails, restores focus & yields to ConfirmDialog', async () => {
    const events: string[] = []
    const tree: NoteTreeNode[] = [
      {
        kind: 'dir',
        name: 'projects',
        path: 'projects',
        count: 2,
        children: [
          {
            kind: 'dir',
            name: 'helmx',
            path: 'projects/helmx',
            count: 1,
            children: [
              {
                kind: 'file',
                name: 'roadmap.md',
                path: 'projects/helmx/roadmap.md',
                title: 'Roadmap',
              },
            ],
          },
        ],
      },
    ]

    function NotesSidebarHarness() {
      const [pendingDelete, setPendingDelete] = useState<string | null>(null)
      return e(
        'div',
        {
          onContextMenu: () => {
            events.push('outer-bubbled')
          },
        },
        e(NotesSidebar, {
          locale: 'en',
          vaults: [
            {
              id: 'default',
              label: 'Default',
              nodeId: 'local',
              path: '/vault',
              isDefault: true,
              exists: true,
              online: true,
              autoCommit: true,
            },
          ],
          activeVaultId: 'default',
          tree,
          totalNoteCount: 2,
          folder: '',
          selectedPath: '',
          query: '',
          expandedDirs: new Set(['projects', 'projects/helmx']),
          onSelectVault: () => {},
          onOpenLinkFolder: () => {},
          onOpenManageVaults: () => {},
          onQueryChange: () => {},
          onSelectAllNotes: () => {},
          onToggleDir: () => {},
          onSelectFolder: () => {},
          onSelectNote: () => {},
          onOpenNotePinned: () => {},
          onOpenNoteSplit: (path) => events.push(`split:${path}`),
          onResetFilters: () => {},
          onCreateNoteInFolder: (dir) => events.push(`new-note:${dir}`),
          onRequestCreateFolder: (dir) => events.push(`new-dir:${dir}`),
          onRequestRenameFolder: (dir) => events.push(`rename-dir:${dir}`),
          onRequestDeleteFolder: (dir) => {
            events.push(`delete-dir:${dir}`)
            setPendingDelete(dir)
          },
          onRequestRenameNote: (path) => events.push(`rename-note:${path}`),
          onRequestMoveNote: (path) => events.push(`move-note:${path}`),
          onRequestDeleteNote: (path) => {
            events.push(`delete-note:${path}`)
            setPendingDelete(path)
          },
        }),
        e(ConfirmDialog, {
          open: pendingDelete !== null,
          onOpenChange: (open) => {
            if (!open) setPendingDelete(null)
          },
          title: 'Confirm delete',
          description: `Delete ${pendingDelete ?? ''}?`,
          confirmText: 'Delete',
          cancelText: 'Cancel',
          danger: true,
          onConfirm: () => setPendingDelete(null),
        }),
      )
    }

    const host = await mountWithProviders(makePluginCtx('builtin:notes'), e(NotesSidebarHarness))
    assert.equal(document.body.querySelectorAll('.helmx-context-menu-anchor').length, 0)

    const dirRows = [...host.querySelectorAll<HTMLDivElement>('.notes-tree-dir-row')]
    assert.equal(dirRows.length, 2)
    const parentDirRow = dirRows[0]!
    const childDirRow = dirRows[1]!
    const fileRow = host.querySelector<HTMLDivElement>('.notes-tree-file-row')!
    const childDirBtn = childDirRow.querySelector<HTMLButtonElement>('.notes-tree-dir-btn')!
    const fileBtn = fileRow.querySelector<HTMLButtonElement>('.notes-tree-file')!

    // 1. Left-click `...` on child folder captures canonical menu items
    const childMoreBtn = childDirRow.querySelector<HTMLButtonElement>('.notes-tree-more-btn')!
    await act(async () => {
      childMoreBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    const btnFolderItems = getVisibleMenuItemTexts()
    assert.deepEqual(btnFolderItems, ['New note here', 'New subfolder', 'Rename / Move', 'Delete folder'])

    // 2. Right-clicking child folder closes `...` menu, opens identical coordinate menu, and does NOT bubble to parent
    let childEv!: MouseEvent
    await act(async () => {
      childEv = dispatchContextMenu(childDirRow, { clientX: 142, clientY: 94 })
    })
    assert.equal(childEv.defaultPrevented, true)
    assert.equal(childDirRow.getAttribute('data-context-menu-open'), 'true')
    assert.equal(parentDirRow.getAttribute('data-context-menu-open'), null)
    assert.deepEqual(events, [], 'nested folder right-click must not bubble to outer handler')
    assert.deepEqual(getVisibleMenuItemTexts(), btnFolderItems)

    // Selecting Rename / Move runs action and restores focus to .notes-tree-dir-btn
    await act(async () => {
      clickVisibleMenuItem('Rename / Move')
    })
    await settleMenuClose()
    assert.deepEqual(events, ['rename-dir:projects/helmx'])
    assert.equal(childDirRow.getAttribute('data-context-menu-open'), null)
    assert.ok(document.activeElement === childDirBtn, 'focus must return to child folder trigger button')

    // 3. Right-click file row -> Delete opens ConfirmDialog and yields focus into alertdialog
    await act(async () => {
      dispatchContextMenu(fileRow, { clientX: 155, clientY: 132 })
    })
    assert.equal(fileRow.getAttribute('data-context-menu-open'), 'true')
    assert.deepEqual(getVisibleMenuItemTexts(), ['Open in right panel', 'Rename', 'Move to...', 'Delete'])
    await act(async () => {
      clickVisibleMenuItem('Delete')
    })
    await settleMenuClose()
    assert.deepEqual(events, ['rename-dir:projects/helmx', 'delete-note:projects/helmx/roadmap.md'])
    const alertDialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    assert.ok(alertDialog !== null, 'ConfirmDialog must open from right-click Delete')
    assert.ok(
      alertDialog.contains(document.activeElement),
      'PointDropdownMenu must yield focus to follow-up ConfirmDialog instead of stealing focus back',
    )
    const cancelBtn = [...alertDialog.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Cancel',
    )!
    await act(async () => {
      cancelBtn.click()
    })
    await settleMenuClose()

    // 4. Keyboard ContextMenu / Shift+F10 on file row falls back to button bounding rect (never (0, 0))
    fileBtn.getBoundingClientRect = () =>
      ({ left: 32, top: 120, right: 210, bottom: 148, width: 178, height: 28, x: 32, y: 120, toJSON: () => ({}) }) as DOMRect
    await act(async () => {
      dispatchContextMenu(fileBtn, { clientX: 0, clientY: 0, button: 0, shiftKey: true })
    })
    const anchor = document.body.querySelector<HTMLElement>('.helmx-context-menu-anchor')!
    assert.ok(anchor !== null)
    assert.equal(anchor.style.getPropertyValue('--helmx-context-x'), '32px')
    assert.equal(anchor.style.getPropertyValue('--helmx-context-y'), '148px')
    await act(async () => {
      clickVisibleMenuItem('Open in right panel')
    })
    await settleMenuClose()
    assert.equal(events.at(-1), 'split:projects/helmx/roadmap.md')
    assert.ok(document.activeElement === fileBtn)

    // 5. Guardrails: Shift + Right-click passes through; editable <input> inside row/sidebar passes through
    let shiftEv!: MouseEvent
    await act(async () => {
      shiftEv = dispatchContextMenu(fileRow, { shiftKey: true, clientX: 160, clientY: 130, button: 2 })
    })
    assert.equal(shiftEv.defaultPrevented, false)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)

    const inlineRenameInput = document.createElement('input')
    fileRow.appendChild(inlineRenameInput)
    let inputEv!: MouseEvent
    await act(async () => {
      inputEv = dispatchContextMenu(inlineRenameInput, { clientX: 160, clientY: 130, button: 2 })
    })
    assert.equal(inputEv.defaultPrevented, false, 'editable input inside row must allow native paste/cut menu')
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)
    inlineRenameInput.remove()
  })

  test('NoteStreamView: card right-click opens equivalent menu, yields to ConfirmDialog, and bypasses active text selection & Shift+Right-click', async () => {
    const events: string[] = []
    const notes: NoteSummary[] = [
      {
        path: 'topics/guide.md',
        title: 'Architecture Guide',
        folder: 'topics',
        excerpt: 'Selectable excerpt text inside note stream card.',
        preview: 'Selectable excerpt text inside note stream card.',
        modifiedAt: 1_760_000_000_000,
      },
    ]

    function StreamHarness() {
      const [confirmPath, setConfirmPath] = useState<string | null>(null)
      return e(
        React.Fragment,
        null,
        e(NoteStreamView, {
          locale: 'en',
          folder: '',
          totalNoteCount: 1,
          notes,
          query: '',
          globalSearchMatchCount: 0,
          onSelectFolder: () => {},
          onSelectAllNotes: () => {},
          onOpenNotePinned: () => {},
          onResetFilters: () => {},
          onRescueSearchInAllNotes: () => {},
          onCreateNote: () => {},
          onOpenAssistant: () => {},
          onRequestRenameNote: (path) => events.push(`rename:${path}`),
          onRequestMoveNote: (path) => events.push(`move:${path}`),
          onRequestDeleteNote: (path) => {
            events.push(`delete:${path}`)
            setConfirmPath(path)
          },
        }),
        e(ConfirmDialog, {
          open: confirmPath !== null,
          onOpenChange: (open) => {
            if (!open) setConfirmPath(null)
          },
          title: 'Delete note',
          description: `Delete ${confirmPath ?? ''}?`,
          confirmText: 'Delete',
          cancelText: 'Cancel',
          danger: true,
          onConfirm: () => setConfirmPath(null),
        }),
      )
    }

    const host = await mountWithProviders(makePluginCtx('builtin:notes'), e(StreamHarness))
    const card = host.querySelector<HTMLElement>('.notes-card')!
    const cardMain = card.querySelector<HTMLButtonElement>('.notes-card-main')!
    const excerptEl = card.querySelector<HTMLElement>('.notes-card-excerpt')!

    // 1. Active text selection inside card passes through native Copy context menu
    selectTextInside(excerptEl)
    let selEv!: MouseEvent
    await act(async () => {
      selEv = dispatchContextMenu(excerptEl, { clientX: 200, clientY: 140 })
    })
    assert.equal(selEv.defaultPrevented, false, 'active selection inside card must allow native copy menu')
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)
    window.getSelection()?.removeAllRanges()

    // 2. Right-click opens equivalent menu & Rename restores focus to .notes-card-main
    await act(async () => {
      dispatchContextMenu(card, { clientX: 220, clientY: 160 })
    })
    assert.equal(card.getAttribute('data-context-menu-open'), 'true')
    assert.deepEqual(getVisibleMenuItemTexts(), ['Rename', 'Move to...', 'Delete'])
    await act(async () => {
      clickVisibleMenuItem('Rename')
    })
    await settleMenuClose()
    assert.deepEqual(events, ['rename:topics/guide.md'])
    assert.equal(card.getAttribute('data-context-menu-open'), null)
    assert.ok(document.activeElement === cardMain)

    // 3. Delete yields focus to ConfirmDialog
    await act(async () => {
      dispatchContextMenu(card, { clientX: 220, clientY: 160 })
    })
    await act(async () => {
      clickVisibleMenuItem('Delete')
    })
    await settleMenuClose()
    const alertDialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    assert.ok(alertDialog !== null)
    assert.ok(alertDialog.contains(document.activeElement))
  })

  test('Terminal sidebar & TerminalOverviewStage: right-click matches button menu, respects text selection & Shift guardrails, restores focus & yields to ConfirmDialog', async () => {
    const runningItem: TerminalListItem = {
      id: 'term-run',
      title: 'Build Runner',
      nodeId: 'local',
      cwd: '/workspace/app',
      presetId: 'shell',
      processState: 'running',
      generation: 1,
      attachedClients: 1,
      unreadAttention: false,
      agentSignal: defaultAgentSignal(),
      createdAt: 1_760_000_000_000,
      lastActivityAt: 1_760_000_010_000,
    }
    const exitedItem: TerminalListItem = {
      id: 'term-exit',
      title: 'Finished Job',
      nodeId: 'local',
      cwd: '/workspace/job',
      presetId: 'shell',
      processState: 'exited',
      exitCode: 1,
      generation: 2,
      attachedClients: 0,
      unreadAttention: false,
      agentSignal: defaultAgentSignal(),
      createdAt: 1_760_000_000_000,
      lastActivityAt: 1_760_000_005_000,
    }

    // --- Part A: TerminalOverviewStage ---
    const overviewEvents: string[] = []

    function OverviewHarness() {
      const [pendingClose, setPendingClose] = useState<TerminalListItem | null>(null)
      return e(
        React.Fragment,
        null,
        e(TerminalOverviewStage, {
          items: [runningItem, exitedItem],
          presets: BUILTIN_DEFAULT_PRESETS,
          nodeNames: new Map([['local', 'Local']]),
          groupBy: 'status',
          collapsedGroups: {},
          onToggleGroup: () => {},
          selectedNodeFilter: 'all',
          selectedProjectFilter: 'all',
          statusFilter: 'all',
          searchQuery: '',
          onSelectTerminal: (id) => overviewEvents.push(`select:${id}`),
          onOpenSplitTerminal: (id) => overviewEvents.push(`split:${id}`),
          onRequestRestart: (item) => overviewEvents.push(`restart:${item.id}`),
          onRequestNewFromTerminal: (item) => overviewEvents.push(`new-from:${item.id}`),
          onRequestRename: (item) => overviewEvents.push(`rename:${item.id}`),
          onRequestClose: (item) => {
            overviewEvents.push(`close:${item.id}`)
            setPendingClose(item)
          },
          onResetFilters: () => {},
        }),
        e(ConfirmDialog, {
          open: pendingClose !== null,
          onOpenChange: (open) => {
            if (!open) setPendingClose(null)
          },
          title: 'Close terminal',
          description: `Close ${pendingClose?.title ?? ''}?`,
          confirmText: 'Close',
          cancelText: 'Cancel',
          danger: true,
          onConfirm: () => setPendingClose(null),
        }),
      )
    }

    const overviewHost = await mountWithProviders(
      makePluginCtx(TERMINAL_PLUGIN_ID),
      e(OverviewHarness),
    )
    const exitedCard = overviewHost.querySelector<HTMLElement>(
      '[data-testid="terminal-overview-card"][data-terminal-id="term-exit"]',
    )!
    const exitedTrigger = exitedCard.querySelector<HTMLButtonElement>('.helmx-triage-card-open')!
    const subtitleEl = exitedCard.querySelector<HTMLElement>('.helmx-triage-card-sub')!

    // Active text selection inside overview card passes through native Copy context menu
    selectTextInside(subtitleEl)
    let cardSelEv!: MouseEvent
    await act(async () => {
      cardSelEv = dispatchContextMenu(subtitleEl, { clientX: 260, clientY: 180 })
    })
    assert.equal(cardSelEv.defaultPrevented, false)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)
    window.getSelection()?.removeAllRanges()

    // Compare button `...` menu items with right-click menu items
    const overviewMoreBtn = exitedCard.querySelector<HTMLButtonElement>(
      '[data-testid="terminal-overview-actions-term-exit"]',
    )!
    await act(async () => {
      overviewMoreBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    const overviewBtnLabels = getVisibleMenuItemTexts()
    assert.ok(overviewBtnLabels.includes('Restart'), 'exited terminal card menu includes Restart')

    await act(async () => {
      dispatchContextMenu(exitedCard, { clientX: 240, clientY: 160 })
    })
    assert.equal(exitedCard.getAttribute('data-context-menu-open'), 'true')
    assert.deepEqual(getVisibleMenuItemTexts(), overviewBtnLabels)

    await act(async () => {
      clickVisibleMenuItem('Restart')
    })
    await settleMenuClose()
    assert.deepEqual(overviewEvents, ['restart:term-exit'])
    assert.equal(exitedCard.getAttribute('data-context-menu-open'), null)
    assert.ok(document.activeElement === exitedTrigger)

    // Close terminal opens ConfirmDialog and yields focus
    await act(async () => {
      dispatchContextMenu(exitedCard, { clientX: 240, clientY: 160 })
    })
    await act(async () => {
      document.body
        .querySelector<HTMLElement>('[data-testid="terminal-overview-close-term-exit"]')!
        .click()
    })
    await settleMenuClose()
    const overviewAlert = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    assert.ok(overviewAlert !== null)
    assert.ok(overviewAlert.contains(document.activeElement))

    // Unmount OverviewHarness before mounting full TerminalWorkspaceScreen
    act(() => activeRoot?.unmount())
    activeRoot = null
    activeHost?.remove()
    activeHost = null

    // --- Part B: TerminalSidebar inside TerminalWorkspaceScreen ---
    const splitTargets: string[] = []
    const termHarness = createTerminalHostPort({
      locale: 'en',
      docs: {
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SESSIONS_DOC}`]: { items: [runningItem, exitedItem] },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_SUMMARY_DOC}`]: {
          total: 2,
          running: 1,
          attention: 0,
          byNode: { local: { total: 2, running: 1, attention: 0 } },
        },
        [`${TERMINAL_PLUGIN_ID}/${TERMINAL_PRESETS_DOC}`]: { items: BUILTIN_DEFAULT_PRESETS },
      },
      nodes: [{ id: 'local', kind: 'local', online: true, hostname: 'hub' }],
    })
    const termCtx: PluginClientContextType = {
      ...termHarness.ctx,
      openSplitScreen: (target) => {
        splitTargets.push(target)
      },
    }
    const fakeXterm = createFakeXtermAddonConstructors().ctors
    const sidebarSlot = document.createElement('div')
    document.body.appendChild(sidebarSlot)
    const screenHostState: ScreenHostState = {
      hosted: true,
      active: true,
      multiDocHosted: false,
      sidebarSlot,
    }
    try {
      await mountWithProviders(
        termCtx,
        e(
          ScreenHostContext.Provider,
          { value: screenHostState },
          e(TerminalWorkspaceScreen, {
            pluginId: TERMINAL_PLUGIN_ID,
            screenId: 'workspace',
            params: { id: 'term-run' },
            setParams: () => {},
            inlineDrawer: true,
            xtermCtors: fakeXterm,
          }),
        ),
        termHarness.hostPort,
      )

      const sidebarRows = [...sidebarSlot.querySelectorAll<HTMLDivElement>('.helmx-working-set-list .helmx-working-set-row')]
      assert.equal(sidebarRows.length, 2)
      const runRow = sidebarSlot.querySelector<HTMLDivElement>('[data-terminal-row-id="term-run"]')!
      const runRowMain = runRow.querySelector<HTMLButtonElement>('.helmx-working-set-row-open')!

      // Compare left-click `...` button menu with right-click menu
      const moreBtn = runRow.querySelector<HTMLButtonElement>('[data-testid="terminal-sidebar-actions-term-run"]')!
      await act(async () => {
        moreBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
      })
      const sidebarBtnLabels = getVisibleMenuItemTexts()

      // Right-click sidebar row closes button menu, opens identical coordinate menu, stamps data-context-menu-open="true"
      await act(async () => {
        dispatchContextMenu(runRow, { clientX: 110, clientY: 145 })
      })
      assert.equal(runRow.getAttribute('data-context-menu-open'), 'true')
      assert.deepEqual(getVisibleMenuItemTexts(), sidebarBtnLabels)
      const splitItem = document.body.querySelector<HTMLElement>('[data-testid="terminal-sidebar-split-term-run"]')
      assert.ok(splitItem !== null)
      await act(async () => {
        splitItem.click()
      })
      await settleMenuClose()
      assert.equal(splitTargets.length, 1)
      assert.equal(runRow.getAttribute('data-context-menu-open'), null)
      assert.ok(document.activeElement === runRowMain, 'focus returns to .helmx-working-set-row-open')

      // Shift + Right-click passes through on sidebar row
      let sidebarShiftEv!: MouseEvent
      await act(async () => {
        sidebarShiftEv = dispatchContextMenu(runRow, { shiftKey: true, clientX: 110, clientY: 145 })
      })
      assert.equal(sidebarShiftEv.defaultPrevented, false)

      // Right-click -> Rename opens ModalDialog and yields focus
      await act(async () => {
        dispatchContextMenu(runRow, { clientX: 110, clientY: 145 })
      })
      await act(async () => {
        document.body
          .querySelector<HTMLElement>('[data-testid="terminal-sidebar-rename-term-run"]')!
          .click()
      })
      await settleMenuClose()
      const renameDialog = document.body.querySelector<HTMLElement>('[role="dialog"]')
      assert.ok(renameDialog !== null, 'Rename opens ModalDialog')
      assert.ok(renameDialog.contains(document.activeElement), 'focus stays inside Rename dialog')
      const renameCancel = [...renameDialog.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.textContent?.trim() === 'Cancel',
      )!
      await act(async () => {
        renameCancel.click()
      })
      await settleMenuClose()

      // Right-click -> Close terminal on running session opens ConfirmDialog and yields focus
      await act(async () => {
        dispatchContextMenu(runRow, { clientX: 110, clientY: 145 })
      })
      await act(async () => {
        document.body
          .querySelector<HTMLElement>('[data-testid="terminal-sidebar-close-term-run"]')!
          .click()
      })
      await settleMenuClose()
      const closeConfirm = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
      assert.ok(closeConfirm !== null, 'running terminal Close opens ConfirmDialog')
      assert.ok(closeConfirm.contains(document.activeElement), 'focus stays inside ConfirmDialog')
    } finally {
      sidebarSlot.remove()
    }
  })

  test('PortForwardRuleList & PortForwardManagerScreen: row right-click opens Edit/Start-Stop/Delete menu, respects busy/selection/Shift guardrails, restores focus & yields to ConfirmDialog', async () => {
    const nodes: NodeInfo[] = [{ id: 'local', kind: 'local', online: true, hostname: 'hub' }]
    const rules: PortForwardRule[] = [
      {
        id: 'pf-1',
        name: 'redis-local',
        nodeId: 'local',
        listenHost: '127.0.0.1',
        listenPort: 16379,
        targetHost: '127.0.0.1',
        targetPort: 6379,
        enabled: true,
        createdAt: 1000,
        updatedAt: 1000,
      },
      {
        id: 'pf-2',
        name: 'metrics-paused',
        nodeId: 'local',
        listenHost: '127.0.0.1',
        listenPort: 19100,
        targetHost: '127.0.0.1',
        targetPort: 9100,
        enabled: false,
        createdAt: 1001,
        updatedAt: 1001,
      },
    ]
    const runtimeById = new Map([
      ['pf-1', { listenerState: 'listening' as const, activeConnections: 1, totalConnections: 3 }],
      ['pf-2', { listenerState: 'stopped' as const, activeConnections: 0, totalConnections: 0 }],
    ])
    const rows: SynthesizedPortForwardRow[] = rules.map((r) =>
      synthesizeMappingRow(r, runtimeById, nodes),
    )

    // --- Part A: Isolated PortForwardRuleList ---
    const listEvents: string[] = []
    const listHost = await mountWithProviders(
      makePluginCtx('builtin:port-forward'),
      e(PortForwardRuleList, {
        rows,
        hasRules: true,
        nodes,
        editingId: undefined,
        busy: false,
        pendingKey: undefined,
        onResetFilters: () => {},
        onToggle: (row, next) => listEvents.push(`toggle:${row.id}:${next}`),
        onRequestDelete: (row) => listEvents.push(`delete:${row.id}`),
        onSelect: (id) => listEvents.push(`edit:${id}`),
      }),
    )

    const enabledRow = listHost.querySelector<HTMLElement>('[data-rule-id="pf-1"]')!
    const stoppedRow = listHost.querySelector<HTMLElement>('[data-rule-id="pf-2"]')!
    const enabledTrigger = enabledRow.querySelector<HTMLButtonElement>('.helmx-list-row-trigger')!
    const stoppedTrigger = stoppedRow.querySelector<HTMLButtonElement>('.helmx-list-row-trigger')!
    const routeCode = enabledRow.querySelector<HTMLElement>('.pf-route-listen')!

    // Touch/keyboard row controls remain intact alongside right-click menu
    assert.equal(listHost.querySelectorAll('[role="switch"]').length, 2)
    assert.equal(listHost.querySelectorAll('button[aria-label="Delete"]').length, 2)

    // Active text selection inside row passes through native Copy menu
    selectTextInside(routeCode)
    let selEv!: MouseEvent
    await act(async () => {
      selEv = dispatchContextMenu(routeCode, { clientX: 180, clientY: 100 })
    })
    assert.equal(selEv.defaultPrevented, false)
    assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)
    window.getSelection()?.removeAllRanges()

    // Shift + Right-click passes through
    let shiftEv!: MouseEvent
    await act(async () => {
      shiftEv = dispatchContextMenu(enabledRow, { shiftKey: true, clientX: 180, clientY: 100 })
    })
    assert.equal(shiftEv.defaultPrevented, false)

    // Enabled row right-click shows Edit / Stop / Delete and restores focus to .helmx-list-row-trigger
    await act(async () => {
      dispatchContextMenu(enabledRow, { clientX: 190, clientY: 105 })
    })
    assert.equal(enabledRow.getAttribute('data-context-menu-open'), 'true')
    assert.deepEqual(getVisibleMenuItemTexts(), ['Edit', 'Stop', 'Delete'])
    await act(async () => {
      clickVisibleMenuItem('Stop')
    })
    await settleMenuClose()
    assert.deepEqual(listEvents, ['toggle:pf-1:false'])
    assert.equal(enabledRow.getAttribute('data-context-menu-open'), null)
    assert.ok(document.activeElement === enabledTrigger)

    // Stopped row right-click shows Edit / Start / Delete
    await act(async () => {
      dispatchContextMenu(stoppedRow, { clientX: 190, clientY: 155 })
    })
    assert.deepEqual(getVisibleMenuItemTexts(), ['Edit', 'Start', 'Delete'])
    await act(async () => {
      clickVisibleMenuItem('Edit')
    })
    await settleMenuClose()
    assert.deepEqual(listEvents, ['toggle:pf-1:false', 'edit:pf-2'])
    assert.ok(document.activeElement === stoppedTrigger)

    // Busy state disables Start/Stop and Delete items inside row context menu
    act(() => activeRoot?.unmount())
    activeRoot = null
    activeHost?.remove()
    activeHost = null

    const busyHost = await mountWithProviders(
      makePluginCtx('builtin:port-forward'),
      e(PortForwardRuleList, {
        rows,
        hasRules: true,
        nodes,
        editingId: undefined,
        busy: true,
        pendingKey: 'delete:pf-1',
        onResetFilters: () => {},
        onToggle: () => assert.fail('busy must disable Stop/Start'),
        onRequestDelete: () => assert.fail('busy must disable Delete'),
        onSelect: () => {},
      }),
    )
    const busyRow = busyHost.querySelector<HTMLElement>('[data-rule-id="pf-1"]')!
    await act(async () => {
      dispatchContextMenu(busyRow, { clientX: 190, clientY: 105 })
    })
    const busyMenuItems = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    assert.equal(busyMenuItems.length, 3)
    assert.equal(busyMenuItems[1]!.getAttribute('aria-disabled'), 'true')
    assert.equal(busyMenuItems[2]!.getAttribute('aria-disabled'), 'true')

    // --- Part B: Integrated PortForwardManagerScreen Delete -> ConfirmDialog focus hand-off ---
    act(() => activeRoot?.unmount())
    activeRoot = null
    activeHost?.remove()
    activeHost = null

    const actionCalls: Array<{ actionId: string; input: unknown }> = []
    const mgrHost = await mountWithProviders(
      makePluginCtx('builtin:port-forward', {
        onAction: (actionId, input) => {
          actionCalls.push({ actionId, input })
          return {}
        },
      }),
      e(PortForwardManagerScreen, {
        pluginId: 'builtin:port-forward',
        screenId: 'main',
        isSplit: false,
        params: {},
        setParams: () => {},
        inlineDrawer: true,
      }),
      makeHostPort({
        docs: {
          [`builtin:port-forward/${PF_RULES_DOC}`]: { items: rules },
          [`builtin:port-forward/${PF_RUNTIME_DOC}`]: {
            byId: {
              'pf-1': { listenerState: 'listening', activeConnections: 1, totalConnections: 3 },
              'pf-2': { listenerState: 'stopped', activeConnections: 0, totalConnections: 0 },
            },
          },
        },
        nodes,
      }),
    )

    const pfRow = mgrHost.querySelector<HTMLElement>('[data-rule-id="pf-1"]')!
    await act(async () => {
      dispatchContextMenu(pfRow, { clientX: 200, clientY: 120 })
    })
    await act(async () => {
      clickVisibleMenuItem('Delete')
    })
    await settleMenuClose()
    const pfAlert = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    assert.ok(pfAlert !== null, 'PortForwardManagerScreen Delete opens ConfirmDialog')
    assert.ok(
      pfAlert.contains(document.activeElement),
      'PointDropdownMenu yields focus to PortForward ConfirmDialog',
    )
    const confirmDeleteBtn = [...pfAlert.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.className.includes('btn-danger'),
    )!
    await act(async () => {
      confirmDeleteBtn.click()
    })
    await settleMenuClose()
    assert.deepEqual(actionCalls, [{ actionId: 'delete', input: { id: 'pf-1' } }])
  })
})
