/**
 * `builtin:notes` `multiDocHosted: true` single-layer workspace tab mode & shared SWR
 * vault/index cache DOM tests (plus `multiDocHosted: false` split-pane fallback check).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, beforeEach, describe, test } from 'vitest'
import * as React from 'react'
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type {
  CloseScreenOptions,
  ConversationSummary,
  OpenAgentStandbyOptions,
  OpenScreenOptions,
  PluginClientContext as PluginClientContextType,
  PluginSummary,
} from '@helmx/protocol/browser'
import {
  KeepAliveBoundary,
  ScreenHostContext,
  UiStateProvider,
  UiStateScope,
  UiStateStore,
  resolveLocalizedText,
  type HelmxLocale,
  type MarkdownEditorLoader,
  type ScreenBeforeTabCloseHandler,
  type ScreenHostState,
  type ScreenTabMetaUpdate,
} from '@helmx/ui'
import {
  PluginClientContext,
  PluginClientHostContext,
  ScreenParamsContext,
  type PluginClientHostPort,
} from '@helmx/plugin-client'
import {
  importBuiltinClientModule,
  setBuiltinClientStub,
} from './helpers/builtin-clients.js'
import { flushMacrotask, waitForCondition } from './helpers/dom-harness.js'
import {
  MODIFIED_OVERVIEW_MS,
  NOTES_UI_STATE_OWNER,
  SAMPLE_INDEX,
  SAMPLE_NOTES,
  TestMarkdownView,
  buttonByText,
  clickMenuItemByText,
  createDeferred,
  createDomWysiwygLoader,
  createHarness,
  e,
  enterNoteEdit,
  getNotesComponents,
  loadNotesComponents,
  noteLineMeta,
  openDropdownMenu,
  setTextareaValue,
  setWysiwygBody,
  waitForProseMirror,
} from './helpers/notes-client-harness.js'

interface MultiDocHarnessOptions {
  locale?: HelmxLocale
  multiDocHosted?: boolean
  isSplit?: boolean
  initialActive?: boolean
  wrapInActivity?: boolean
  conversations?: ConversationSummary[]
  editorLoader?: MarkdownEditorLoader
  autoSaveDelayMs?: number
  onAction: (actionId: string, input: Record<string, unknown>) => unknown
  onFetchRoute?: (path: string, init?: RequestInit) => Promise<Response>
}

function createMultiDocHarness(options: MultiDocHarnessOptions) {
  const logs = {
    actions: [] as Array<{ actionId: string; input: Record<string, unknown> }>,
    fetches: [] as Array<{ path: string; method: string }>,
    openScreens: [] as Array<{ target: string; options?: OpenScreenOptions }>,
    closeScreens: [] as Array<{ target: string; options?: CloseScreenOptions }>,
    splitScreens: [] as string[],
    standbyCalls: [] as Array<{ profileId: string; options?: OpenAgentStandbyOptions }>,
    notices: [] as Array<{ message: string; tone: string }>,
    paramUpdates: [] as Array<{ patch: Record<string, string | undefined>; push?: boolean }>,
    tabMetaUpdates: [] as ScreenTabMetaUpdate[],
    pinCount: 0,
    closeTabCalls: [] as Array<{ force?: boolean } | undefined>,
  }

  let beforeTabCloseHandler: ScreenBeforeTabCloseHandler | null = null
  const locale = options.locale ?? 'en'
  const conversations = options.conversations ?? []
  const noopUnsub = () => () => {}
  const emptyAsks: [] = []
  const pluginsSnapshot = {
    plugins: [
      {
        id: 'builtin:notes',
        name: { en: 'Notes', 'zh-CN': '笔记' },
        version: '0.3.0',
        enabled: true,
        builtin: true,
        status: 'active',
      } as unknown as PluginSummary,
    ],
    screens: [],
  }
  const docState = { hasValue: false, deleted: false, connected: true, value: undefined }

  const fetchRoute = async (routePath: string, init?: RequestInit): Promise<Response> => {
    logs.fetches.push({ path: routePath, method: (init?.method ?? 'GET').toUpperCase() })
    if (options.onFetchRoute !== undefined) {
      return options.onFetchRoute(routePath, init)
    }
    throw new Error(`Unexpected fetchRoute: ${routePath}`)
  }

  const port: PluginClientHostPort = {
    getAuthenticated: () => true,
    subscribeAuthenticated: noopUnsub,
    getTheme: () => 'dark',
    getLocale: () => locale,
    subscribePrefs: noopUnsub,
    getConversations: () => conversations,
    subscribeConversations: noopUnsub,
    getConversationSummary: (id) => conversations.find((c) => c.id === id),
    subscribeConversationSummary: noopUnsub,
    getConversationDetail: () => undefined,
    subscribeConversationDetail: noopUnsub,
    getConversationLive: () => undefined,
    subscribeConversationLive: noopUnsub,
    getConversationPendingAsks: () => emptyAsks,
    subscribeConversationPendingAsks: noopUnsub,
    getLoadError: () => undefined,
    subscribeLoadError: noopUnsub,
    getPluginsSnapshot: () => pluginsSnapshot,
    subscribePlugins: noopUnsub,
    getPluginDocValue: () => undefined,
    subscribePluginDoc: noopUnsub,
    ensurePluginDoc: async () => undefined,
    getPluginSessionDoc: async () => undefined,
    subscribeSessionDoc: noopUnsub,
    getSessionDocState: () => docState,
    invokePluginAction: async (_pluginId, actionId, input) => {
      const rec = (input ?? {}) as Record<string, unknown>
      logs.actions.push({ actionId, input: rec })
      return options.onAction(actionId, rec)
    },
    fetchPluginRoute: (_pluginId, routePath, init) => fetchRoute(routePath, init),
    submitConversationInput: async () => {},
    openTarget: (target, opts) => {
      if (opts?.split === true) {
        logs.splitScreens.push(target)
      } else {
        const cleanOpts: OpenScreenOptions | undefined =
          opts?.tabMode !== undefined || opts?.history !== undefined || opts?.replaceTarget !== undefined
            ? {
                ...(opts.tabMode !== undefined ? { tabMode: opts.tabMode } : {}),
                ...(opts.history !== undefined ? { history: opts.history } : {}),
                ...(opts.replaceTarget !== undefined ? { replaceTarget: opts.replaceTarget } : {}),
              }
            : undefined
        logs.openScreens.push({ target, ...(cleanOpts !== undefined ? { options: cleanOpts } : {}) })
      }
    },
    closeTarget: (target, opts) => {
      logs.closeScreens.push({ target, ...(opts !== undefined ? { options: opts } : {}) })
    },
    openAgentStandby: (profileId, opts) => {
      logs.standbyCalls.push({ profileId, ...(opts !== undefined ? { options: opts } : {}) })
    },
    openConversationDrawer: () => {},
    openArtifactPreview: () => {},
    setWorkbenchOpen: () => {},
    setWorkbenchTab: () => {},
    notify: (message, tone) => {
      logs.notices.push({ message, tone })
    },
    loadConversationDetail: () => undefined,
    slots: {
      collectItems: () => [],
      renderItem: () => null,
    },
    markdown: {
      view: TestMarkdownView,
      codeBlock: ({ code }: { code: string }) => e('pre', null, code),
    },
  }

  const ctx: PluginClientContextType = {
    pluginId: 'builtin:notes',
    callAction: (actionId, input) => port.invokePluginAction('builtin:notes', actionId, input),
    fetchRoute,
    submitInput: async () => {},
    openScreen: (target, opts) => port.openTarget(target, opts),
    closeScreen: (target, opts) => port.closeTarget?.(target, opts),
    openSplitScreen: (target) => port.openTarget(target, { split: true }),
    openAgentStandby: (profileId, opts) => port.openAgentStandby(profileId, opts),
    openConversationDrawer: () => {},
    openArtifact: () => {},
    openWorkbench: () => {},
    closeWorkbench: () => {},
    notify: (message, tone = 'info') => port.notify(message, tone),
    getPluginDoc: async () => undefined,
    getPluginSessionDoc: async () => undefined,
    theme: 'dark',
    locale,
    translate: (text) => resolveLocalizedText(text, locale),
  }

  const activeEditorLoader = options.editorLoader ?? createDomWysiwygLoader()

  const mount = async (initialParams: Record<string, string> = {}) => {
    const host = document.createElement('div')
    document.body.appendChild(host)

    const topbarActionsSlot = document.createElement('div')
    topbarActionsSlot.className = 'pane-actions test-topbar-actions'
    host.appendChild(topbarActionsSlot)

    const sidebarSlot = document.createElement('div')
    sidebarSlot.className = 'sidebar-plugin-slot'
    host.appendChild(sidebarSlot)

    const stageHost = document.createElement('div')
    stageHost.className = 'test-stage-host'
    host.appendChild(stageHost)

    const root = createRoot(stageHost)
    const uiStateStore = new UiStateStore({ autoBindUnload: false })
    let currentParams = { ...initialParams }
    let setActiveExternal: ((next: boolean) => void) | null = null
    let rerenderExternal: (() => void) | null = null
    let unmounted = false

    const NotesLibraryScreen = getNotesComponents().NotesLibraryScreen

    function Wrapper() {
      const [params, setParamsState] = useState<Record<string, string>>(initialParams)
      const [tabActive, setTabActive] = useState<boolean>(options.initialActive !== false)
      const [, setTick] = useState(0)
      setActiveExternal = setTabActive
      rerenderExternal = () => setTick((n) => n + 1)

      const setParams = (patch: Record<string, string | undefined>, opts?: { push?: boolean }) => {
        logs.paramUpdates.push({ patch, ...(opts?.push !== undefined ? { push: opts.push } : {}) })
        setParamsState((prev) => {
          const next = { ...prev }
          for (const [k, v] of Object.entries(patch)) {
            if (v === undefined || v === '') delete next[k]
            else next[k] = v
          }
          currentParams = next
          return next
        })
      }

      const screenHostValue: ScreenHostState = {
        hosted: true,
        multiDocHosted: options.multiDocHosted !== false,
        active: tabActive,
        headerActionsSlot: topbarActionsSlot,
        sidebarSlot: options.isSplit === true ? null : sidebarSlot,
        sidebarPluginId: 'builtin:notes',
        onTabMetaChange: (meta) => {
          logs.tabMetaUpdates.push(meta)
        },
        setBeforeTabClose: (handler) => {
          beforeTabCloseHandler = handler
        },
        onPinTab: () => {
          logs.pinCount += 1
        },
        onCloseTab: (opts) => {
          logs.closeTabCalls.push(opts)
        },
      }

      const screenNode = e(NotesLibraryScreen, {
        pluginId: 'builtin:notes',
        screenId: 'library',
        isSplit: options.isSplit === true,
        params,
        setParams,
        inlineDrawer: true,
        editorLoader: activeEditorLoader,
        ...(options.autoSaveDelayMs !== undefined
          ? { autoSaveDelayMs: options.autoSaveDelayMs }
          : {}),
      })

      return e(
        UiStateProvider,
        { store: uiStateStore },
        e(
          UiStateScope,
          { owner: NOTES_UI_STATE_OWNER, lockOwner: true },
          e(
            ScreenHostContext.Provider,
            { value: screenHostValue },
            e(
              PluginClientHostContext.Provider,
              { value: port },
              e(
                PluginClientContext.Provider,
                { value: ctx },
                e(
                  ScreenParamsContext.Provider,
                  { value: { isSplit: options.isSplit === true, params, setParams } },
                  options.wrapInActivity === true
                    ? e(KeepAliveBoundary, { active: tabActive, children: screenNode })
                    : screenNode,
                ),
              ),
            ),
          ),
        ),
      )
    }

    await act(async () => {
      root.render(e(Wrapper))
    })
    await flushMacrotask()
    await act(async () => {})

    return {
      host,
      topbarActionsSlot,
      sidebarSlot,
      stageHost,
      getParams: () => currentParams,
      getBeforeTabClose: () => beforeTabCloseHandler,
      setActive: async (next: boolean) => {
        await act(async () => {
          setActiveExternal?.(next)
        })
        await flushMacrotask()
        await act(async () => {})
      },
      rerender: async () => {
        await act(async () => {
          rerenderExternal?.()
        })
        await flushMacrotask()
        await act(async () => {})
      },
      unmount: () => {
        if (unmounted) return
        unmounted = true
        act(() => root.unmount())
        uiStateStore.dispose()
        host.remove()
      },
    }
  }

  return { logs, port, ctx, mount }
}

describe('notes-client-multidoc', () => {
  let resetNotesCacheForTests: () => void = () => {}

  beforeAll(async () => {
    await loadNotesComponents()
    const cacheMod = await importBuiltinClientModule('builtin:notes', 'notes-cache.ts')
    resetNotesCacheForTests = cacheMod['resetNotesCacheForTests'] as () => void
  })

  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    resetNotesCacheForTests()
  })

  test('multiDocHosted Base List Tab: omits inner TabStrip, opens peer note tabs via ctx.openScreen, updates folders/tags in-tab, and + New Note seeds one-shot edit mode', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const freshContent = '---\ntitle: ""\n---\n\n'
    const createdDoc = {
      path: 'inbox/2026-12/fresh-note.md',
      title: 'fresh-note',
      content: freshContent,
      ...noteLineMeta(freshContent),
      tags: [],
      modifiedAt: MODIFIED_OVERVIEW_MS + 5000,
      size: 20,
      sha256: 'sha-fresh-1',
    }
    let indexData = structuredClone(SAMPLE_INDEX)

    const listHarness = createMultiDocHarness({
      locale: 'en',
      autoSaveDelayMs: 60_000,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(indexData)
        if (actionId === 'create') {
          indexData = {
            ...indexData,
            notes: [
              {
                path: createdDoc.path,
                title: createdDoc.title,
                excerpt: '',
                tags: [],
                modifiedAt: createdDoc.modifiedAt,
                size: createdDoc.size,
                folder: 'inbox/2026-12',
              },
              ...indexData.notes,
            ],
          }
          return structuredClone(createdDoc)
        }
        if (actionId === 'read') {
          const p = String(input['path'] ?? '')
          return p === createdDoc.path ? structuredClone(createdDoc) : structuredClone(SAMPLE_NOTES[p])
        }
        return {}
      },
    })

    const mountedList = await listHarness.mount({})
    try {
      const { stageHost, sidebarSlot, topbarActionsSlot } = mountedList

      // Zero inner TabStrip, tabIcon reported as book-open, no beforeClose handler on base list tab
      assert.ok(stageHost.querySelector('.notes-tabstrip') === null, 'must never render inner TabStrip')
      assert.equal(mountedList.getBeforeTabClose(), null, 'base list tab must not register beforeClose guard')
      assert.ok(
        listHarness.logs.tabMetaUpdates.some((m) => m.icon === 'book-open'),
        'base list tab must report book-open tabIcon',
      )
      assert.ok(topbarActionsSlot.querySelector('button[aria-label="Refresh"]') !== null)
      assert.ok(buttonByText(topbarActionsSlot, 'Assistant') !== null)
      assert.ok(buttonByText(topbarActionsSlot, 'New Note') !== null)

      // Expand topics folder in sidebar
      const topicsRow = [...sidebarSlot.querySelectorAll('.notes-tree-dir-row')].find(
        (row) => (row.querySelector('.notes-tree-label')?.textContent ?? '') === 'topics',
      )
      assert.ok(topicsRow !== undefined)
      await act(async () => {
        ;(topicsRow.querySelector('.notes-tree-chevron') as HTMLButtonElement).click()
      })
      const overviewFileBtn = [...sidebarSlot.querySelectorAll('.notes-tree-file')].find((el) =>
        (el.textContent ?? '').includes('Vault Overview'),
      ) as HTMLButtonElement | undefined
      assert.ok(overviewFileBtn !== undefined)

      // Desktop single-click opens pinned peer workspace tab via ctx.openScreen
      await act(async () => {
        overviewFileBtn.click()
      })
      assert.equal(listHarness.logs.openScreens.length, 1)
      assert.deepEqual(listHarness.logs.openScreens[0], {
        target: 'screen:builtin:notes/library?path=topics%2Foverview.md',
        options: { tabMode: 'pinned', history: 'push' },
      })
      assert.equal(mountedList.getParams()['path'], undefined, 'list tab URL path must stay empty')
      assert.ok(stageHost.querySelector('.notes-tabstrip') === null, 'still zero inner TabStrip')

      // Double-click and Cmd-click open pinned peer workspace tab
      await act(async () => {
        overviewFileBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      })
      assert.deepEqual(listHarness.logs.openScreens.at(-1), {
        target: 'screen:builtin:notes/library?path=topics%2Foverview.md',
        options: { tabMode: 'pinned', history: 'push' },
      })

      await act(async () => {
        overviewFileBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }))
      })
      assert.deepEqual(listHarness.logs.openScreens.at(-1), {
        target: 'screen:builtin:notes/library?path=topics%2Foverview.md',
        options: { tabMode: 'pinned', history: 'push' },
      })

      // Stream card click opens pinned peer workspace tab
      const cardBtn = [...stageHost.querySelectorAll('.notes-card-main')].find((el) =>
        (el.textContent ?? '').includes('Linked Guide'),
      ) as HTMLButtonElement | undefined
      assert.ok(cardBtn !== undefined)
      await act(async () => {
        cardBtn.click()
      })
      assert.deepEqual(listHarness.logs.openScreens.at(-1), {
        target: 'screen:builtin:notes/library?path=topics%2Flinked.md',
        options: { tabMode: 'pinned', history: 'push' },
      })

      // Clicking a folder updates in-tab params via setParams (no ctx.openScreen)
      const openCountBeforeFolder = listHarness.logs.openScreens.length
      await act(async () => {
        ;(topicsRow.querySelector('.notes-tree-dir-btn') as HTMLButtonElement).click()
      })
      assert.equal(mountedList.getParams()['folder'], 'topics')
      assert.equal(listHarness.logs.openScreens.length, openCountBeforeFolder)

      // + New Note creates note, records pendingInitialEditByTabKey, refreshes cache, and opens pinned peer tab
      await act(async () => {
        buttonByText(topbarActionsSlot, 'New Note').click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.deepEqual(listHarness.logs.openScreens.at(-1), {
        target: 'screen:builtin:notes/library?path=inbox%2F2026-12%2Ffresh-note.md',
        options: { tabMode: 'pinned', history: 'push' },
      })
    } finally {
      mountedList.unmount()
    }

    // Mounting the newly created Document Tab enters Edit mode immediately with zero read RPC!
    const docHarness = createMultiDocHarness({
      locale: 'en',
      autoSaveDelayMs: 60_000,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(indexData)
        if (actionId === 'read') return structuredClone(createdDoc)
        return {}
      },
    })
    const mountedNewDoc = await docHarness.mount({ path: createdDoc.path })
    try {
      await waitForProseMirror(mountedNewDoc.stageHost)
      assert.equal(
        docHarness.logs.actions.filter((a) => a.actionId === 'read').length,
        0,
        'seeded newly created note enters edit mode immediately without redundant read RPC',
      )
      assert.ok(buttonByText(mountedNewDoc.topbarActionsSlot, 'Done') !== null)
      assert.ok(docHarness.logs.pinCount >= 1)
    } finally {
      mountedNewDoc.unmount()
    }

    // One-shot flag was consumed: remounting the same path opens in Reading mode cleanly
    const remountHarness = createMultiDocHarness({
      locale: 'en',
      onAction: (actionId) => {
        if (actionId === 'index') return structuredClone(indexData)
        if (actionId === 'read') return structuredClone(createdDoc)
        return {}
      },
    })
    const mountedAgain = await remountHarness.mount({ path: createdDoc.path })
    try {
      assert.ok(mountedAgain.stageHost.querySelector('.helmx-md-host .ProseMirror') === null, 'remount must open in Reading mode')
      assert.ok(mountedAgain.topbarActionsSlot.querySelector('button[aria-label="Note actions"]') !== null)
    } finally {
      mountedAgain.unmount()
    }
  })

  test('multiDocHosted Document Tab: non-blocking immediate note read, tabMeta bridge, compact docTopbarActions, pinTab on edit, peer navigation, and delete closes host tab', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const deferredIndex = createDeferred<typeof SAMPLE_INDEX>()
    const richOverviewContent =
      '# Vault Overview\n\n## Architecture\n\nSee [Linked Guide](./linked.md).\n\n## Roadmap\n\nNext steps.'
    const richOverview = {
      ...SAMPLE_NOTES['topics/overview.md']!,
      content: richOverviewContent,
      ...noteLineMeta(richOverviewContent),
    }

    const harness = createMultiDocHarness({
      locale: 'en',
      autoSaveDelayMs: 60_000,
      onAction: (actionId, input) => {
        if (actionId === 'index') return deferredIndex.promise
        if (actionId === 'read') {
          const p = String(input['path'] ?? '')
          return p === 'topics/overview.md'
            ? structuredClone(richOverview)
            : structuredClone(SAMPLE_NOTES[p])
        }
        if (actionId === 'delete') {
          return { path: String(input['path'] ?? ''), deleted: true, deletedAssets: [], retainedAssets: [] }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/overview.md' })
    try {
      const { stageHost, topbarActionsSlot } = mounted

      // Note renders immediately even while full index load is still pending!
      assert.ok(stageHost.querySelector('.notes-tabstrip') === null, 'zero inner TabStrip in doc tab')
      assert.ok(
        (stageHost.textContent ?? '').includes('Vault Overview'),
        'Document Tab must render note content without waiting for full index load',
      )

      // Tab metadata pushed to host: title, file-text icon, path tooltip, clean dirty=false
      const lastMeta = harness.logs.tabMetaUpdates.at(-1)
      assert.deepEqual(lastMeta, {
        title: 'Vault Overview',
        icon: 'file-text',
        tooltip: 'topics/overview.md',
        dirty: false,
      })

      // Compact Reading docTopbarActions: Outline + Copy full note + ... NoteMenu (max 3 buttons);
      // Edit lives only inside the menu: the single entry that works for touch as well as desktop
      const topbarButtons = [...topbarActionsSlot.querySelectorAll('button')]
      assert.ok(topbarButtons.length <= 3, `expected <= 3 topbar controls, got ${topbarButtons.length}`)
      assert.ok(topbarActionsSlot.querySelector('button[aria-label="Document outline"]') !== null)
      const copyContentBtn = topbarActionsSlot.querySelector('button[aria-label="Copy full note"]') as HTMLButtonElement | null
      assert.ok(copyContentBtn !== null, 'Reading topbar must expose 1-click Copy full note button')
      assert.equal(
        topbarButtons.some((b) => b.getAttribute('aria-label') === 'Edit'),
        false,
        'Reading topbar must not render a standalone Edit button',
      )
      const moreBtn = topbarActionsSlot.querySelector('button[aria-label="Note actions"]') as HTMLButtonElement | null
      assert.ok(moreBtn !== null)

      // 1-click Copy full note button copies clean Markdown content
      const copiedPayloads: string[] = []
      const origClipboardDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            copiedPayloads.push(text)
          },
        },
      })
      try {
        await act(async () => {
          copyContentBtn.click()
        })
        await flushMacrotask()
        await act(async () => {})
        assert.equal(copiedPayloads.length, 1)
        assert.ok(copiedPayloads[0]!.includes('# Vault Overview'))
        assert.ok(copiedPayloads[0]!.includes('See [Linked Guide](./linked.md).'))
        assert.equal(copiedPayloads[0]!.includes('tags:'), false, 'clean copy strips YAML frontmatter')
      } finally {
        if (origClipboardDesc !== undefined) {
          Object.defineProperty(navigator, 'clipboard', origClipboardDesc)
        } else {
          delete (navigator as unknown as { clipboard?: unknown }).clipboard
        }
      }

      // Open ... NoteMenu in Reading mode: check Ask AI, Edit, Version History, Copy full note, Copy path, Reload, New Note, Assistant, All Notes, Delete
      await openDropdownMenu(moreBtn)
      const readingMenuLabels = [...stageHost.querySelectorAll('[role="menuitem"]')].map(
        (el) => el.textContent ?? '',
      )
      for (const expected of [
        'Ask AI',
        'Edit',
        'Version History',
        'Copy full note',
        'Copy path',
        'Reload from disk',
        'New Note',
        'Open Notes Assistant',
        'All Notes',
        'Delete',
      ]) {
        assert.ok(
          readingMenuLabels.some((label) => label.includes(expected)),
          `Reading NoteMenu must include "${expected}", got: ${readingMenuLabels.join(' | ')}`,
        )
      }
      // Clicking "All Notes" in menu routes to base list tab via ctx.openScreen (replaceable directory slot)
      await clickMenuItemByText(stageHost, 'All Notes')
      assert.deepEqual(harness.logs.openScreens.at(-1), {
        target: 'screen:builtin:notes/library',
        options: { history: 'push' },
      })

      // Clicking internal relative markdown link opens pinned peer note tab
      const linkedAnchor = [...stageHost.querySelectorAll('a')].find((a) =>
        (a.textContent ?? '').includes('Linked Guide'),
      ) as HTMLAnchorElement | undefined
      assert.ok(linkedAnchor !== undefined)
      await act(async () => {
        linkedAnchor.click()
      })
      assert.deepEqual(harness.logs.openScreens.at(-1), {
        target: 'screen:builtin:notes/library?path=topics%2Flinked.md',
        options: { tabMode: 'pinned', history: 'push' },
      })

      // Clicking folder breadcrumb and #tag opens list tab with folder/tag params via ctx.openScreen
      const folderCrumb = stageHost.querySelector('.notes-reader-folder-crumb .notes-breadcrumb-btn') as HTMLButtonElement | null
      assert.ok(folderCrumb !== null)
      await act(async () => {
        folderCrumb.click()
      })
      assert.deepEqual(harness.logs.openScreens.at(-1), {
        target: 'screen:builtin:notes/library?folder=topics',
        options: { history: 'push' },
      })

      const tagBtn = stageHost.querySelector('.notes-reader-tag') as HTMLButtonElement | null
      assert.ok(tagBtn !== null)
      await act(async () => {
        tagBtn.click()
      })
      assert.deepEqual(harness.logs.openScreens.at(-1), {
        target: 'screen:builtin:notes/library?tag=guide',
        options: { history: 'push' },
      })

      // Entering Edit mode calls onPinTab() and switches topbar to Done + Editing NoteMenu
      assert.equal(harness.logs.pinCount, 0)
      await enterNoteEdit(topbarActionsSlot)
      await waitForProseMirror(stageHost)
      assert.equal(harness.logs.pinCount, 1, 'entering Edit mode must call pinHostTab()')
      assert.ok(buttonByText(topbarActionsSlot, 'Done') !== null)

      // Open ... NoteMenu in Editing mode: Ask AI / Edit / New Note / All Notes are omitted
      const editMoreBtn = topbarActionsSlot.querySelector('button[aria-label="Note actions"]') as HTMLButtonElement | null
      assert.ok(editMoreBtn !== null)
      await openDropdownMenu(editMoreBtn)
      const editingMenuLabels = [...stageHost.querySelectorAll('[role="menuitem"]')].map(
        (el) => el.textContent ?? '',
      )
      assert.ok(editingMenuLabels.some((l) => l.includes('Version History')))
      assert.ok(editingMenuLabels.some((l) => l.includes('Copy full note')))
      assert.ok(editingMenuLabels.some((l) => l.includes('Copy path')))
      assert.ok(editingMenuLabels.some((l) => l.includes('Reload from disk')))
      assert.ok(editingMenuLabels.some((l) => l.includes('Delete')))
      assert.equal(editingMenuLabels.some((l) => l.includes('Ask AI')), false)
      assert.equal(editingMenuLabels.some((l) => l.includes('Edit')), false)

      // Resolve pending index before delete
      await act(async () => {
        deferredIndex.resolve(structuredClone(SAMPLE_INDEX))
      })
      await flushMacrotask()
      await act(async () => {})

      // Delete active note -> Confirm -> calls closeHostTab({ force: true })
      await clickMenuItemByText(stageHost, 'Delete')
      await act(async () => {
        const confirmBtn = [...stageHost.querySelectorAll('[role="alertdialog"] button')].find(
          (b) => (b.textContent ?? '').trim() === 'Delete',
        ) as HTMLButtonElement | undefined
        assert.ok(confirmBtn !== undefined)
        confirmBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok(
        harness.logs.actions.some((a) => a.actionId === 'delete'),
        'delete action must be called',
      )
      assert.deepEqual(harness.logs.closeTabCalls, [{ force: true }])
    } finally {
      mounted.unmount()
    }
  })

  test('multiDocHosted onBeforeTabClose: flushes clean/savable edits, vetoes & confirms discard on 409 conflict, then forces closeTab', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const editorCounters = { mounts: 0, destroys: 0 }
    let failSaveWithConflict = false

    const harness = createMultiDocHarness({
      locale: 'en',
      autoSaveDelayMs: 60_000,
      editorLoader: createDomWysiwygLoader(editorCounters),
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
        if (actionId === 'save') {
          if (failSaveWithConflict) {
            throw Object.assign(new Error('409 conflict'), { code: 'conflict', status: 409 })
          }
          return {
            path: String(input['path'] ?? ''),
            content: String(input['content'] ?? ''),
            sha256: 'sha-saved-2',
            modifiedAt: MODIFIED_OVERVIEW_MS + 2000,
            size: String(input['content'] ?? '').length,
          }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/overview.md' })
    try {
      const { stageHost, topbarActionsSlot } = mounted
      const beforeClose = mounted.getBeforeTabClose()
      assert.ok(beforeClose !== null, 'document tab must register onBeforeTabClose')

      // 1) Clean tab returns true immediately
      assert.equal(await beforeClose(), true)

      // 2) Enter edit mode (WYSIWYG), make dirty, verify tabDirty=true
      await enterNoteEdit(topbarActionsSlot)
      await waitForProseMirror(stageHost)
      const boldBtn = stageHost.querySelector('button[aria-label="Bold"]') as HTMLButtonElement | null
      assert.ok(boldBtn !== null)
      await act(async () => {
        boldBtn.click()
      })
      assert.equal(harness.logs.tabMetaUpdates.at(-1)?.dirty, true, 'dirty edit must report tabDirty=true')

      // 2b) When save succeeds, beforeClose flushes dirty edits and returns true; host unmount destroys editor
      failSaveWithConflict = false
      let flushedCloseAllowed = false
      await act(async () => {
        flushedCloseAllowed = await mounted.getBeforeTabClose()!()
      })
      assert.equal(flushedCloseAllowed, true, 'savable dirty edit must flush cleanly and allow close')
      assert.ok(stageHost.querySelector('[role="alertdialog"]') === null)
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'save').length, 1)
      mounted.unmount()
      assert.equal(editorCounters.destroys, 1, 'host unmount after allowed close must destroy editor')
    } finally {
      mounted.unmount()
    }

    // 3) Conflict veto + Keep editing + Discard flow in fresh mount
    const conflictCounters = { mounts: 0, destroys: 0 }
    failSaveWithConflict = true
    const conflictHarness = createMultiDocHarness({
      locale: 'en',
      autoSaveDelayMs: 60_000,
      editorLoader: createDomWysiwygLoader(conflictCounters),
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
        if (actionId === 'save') {
          throw Object.assign(new Error('409 conflict'), { code: 'conflict', status: 409 })
        }
        return {}
      },
    })
    const mountedConflict = await conflictHarness.mount({ path: 'topics/overview.md' })
    try {
      const { stageHost, topbarActionsSlot } = mountedConflict
      await enterNoteEdit(topbarActionsSlot)
      await waitForProseMirror(stageHost)
      const boldBtn = stageHost.querySelector('button[aria-label="Bold"]') as HTMLButtonElement | null
      assert.ok(boldBtn !== null)
      await act(async () => {
        boldBtn.click()
      })

      let allowed = true
      await act(async () => {
        allowed = await mountedConflict.getBeforeTabClose()!()
      })
      assert.equal(allowed, false, 'failed/conflicted save must veto host tab close')
      assert.ok(
        stageHost.querySelector('[role="alertdialog"]') !== null,
        'vetoed close must open Discard unsaved changes ConfirmDialog',
      )

      // 4) Cancel keeps tab open without calling onCloseTab
      await act(async () => {
        buttonByText(stageHost, 'Keep editing').click()
      })
      assert.equal(conflictHarness.logs.closeTabCalls.length, 0)

      // 5) Re-trigger close veto and confirm Discard -> destroys editor & calls onCloseTab({ force: true })
      const destroysBefore = conflictCounters.destroys
      await act(async () => {
        allowed = await mountedConflict.getBeforeTabClose()!()
      })
      assert.equal(allowed, false)
      await act(async () => {
        buttonByText(stageHost, 'Discard changes').click()
      })
      assert.ok(conflictCounters.destroys > destroysBefore, 'confirming discard must destroy editor')
      assert.deepEqual(conflictHarness.logs.closeTabCalls, [{ force: true }])
    } finally {
      mountedConflict.unmount()
    }
  })

  test('Shared SWR cache dedupes concurrent vault/index fetches across kept-alive tabs and syncs updates on meta.rev', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    let indexCalls = 0
    let vaultsCalls = 0
    let currentIndex = structuredClone(SAMPLE_INDEX)

    const onAction = (actionId: string, input: Record<string, unknown>) => {
      if (actionId === 'vaults') {
        vaultsCalls += 1
        return {
          vaults: [
            {
              id: 'default',
              label: 'Default Vault',
              nodeId: 'local',
              path: '/tmp-vault/notes',
              isDefault: true,
              exists: true,
              online: true,
            },
          ],
        }
      }
      if (actionId === 'index') {
        indexCalls += 1
        return structuredClone(currentIndex)
      }
      if (actionId === 'read') {
        return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
      }
      return {}
    }

    const listHarness = createMultiDocHarness({ locale: 'en', onAction })
    const docHarness = createMultiDocHarness({ locale: 'en', onAction })

    const mountedList = await listHarness.mount({})
    const mountedDoc = await docHarness.mount({ path: 'topics/overview.md' })
    try {
      assert.equal(indexCalls, 1, 'second kept-alive Notes tab must reuse shared SWR index with 0 extra RPCs')
      assert.equal(vaultsCalls, 1, 'second kept-alive Notes tab must reuse shared SWR vaults with 0 extra RPCs')

      // External meta.rev bump updates shared cache once and syncs both tabs
      currentIndex = {
        ...structuredClone(SAMPLE_INDEX),
        notes: [
          {
            path: 'topics/brand-new.md',
            title: 'Brand New From Sync',
            excerpt: 'Synced across tabs.',
            tags: ['sync'],
            modifiedAt: MODIFIED_OVERVIEW_MS + 9000,
            size: 40,
            folder: 'topics',
          },
          ...SAMPLE_INDEX.notes,
        ],
      }
      setBuiltinClientStub({ docs: { meta: { rev: 2 } }, conversations: [] })
      await mountedList.rerender()
      await mountedDoc.rerender()
      await waitForCondition(() => (mountedList.stageHost.textContent ?? '').includes('Brand New From Sync'))
      assert.equal(indexCalls, 2, 'meta.rev bump must deduplicate index refresh to 1 RPC across tabs')
    } finally {
      mountedDoc.unmount()
      mountedList.unmount()
    }
  })

  test('Hidden <Activity> tab (active: false) gates N/E/A single-key shortcuts and flushes dirty edits on hide; split pane (multiDocHosted: false) keeps inner TabStrip', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const harness = createMultiDocHarness({
      locale: 'en',
      initialActive: false,
      autoSaveDelayMs: 60_000,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
        if (actionId === 'save') {
          return {
            path: String(input['path'] ?? ''),
            content: String(input['content'] ?? ''),
            sha256: 'sha-flushed-on-hide',
            modifiedAt: MODIFIED_OVERVIEW_MS + 3000,
            size: String(input['content'] ?? '').length,
          }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/overview.md' })
    try {
      // While active === false, N / E / A shortcuts MUST be ignored
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true, cancelable: true }))
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }))
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, cancelable: true }))
      })
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'create').length, 0)
      assert.equal(harness.logs.standbyCalls.length, 0)
      assert.ok(mounted.stageHost.querySelector('.helmx-md-host .ProseMirror') === null, 'E must not enter edit while hidden')

      // Activating the tab re-enables E shortcut -> enters edit mode & pins host tab
      await mounted.setActive(true)
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true, cancelable: true }))
      })
      await waitForProseMirror(mounted.stageHost)
      assert.equal(harness.logs.pinCount, 1)

      // Make dirty in WYSIWYG, then hide tab (active: true -> false) -> auto-flushes save!
      await setWysiwygBody(mounted.stageHost, '# Vault Overview\n\nFlushed when hidden.')
      await mounted.setActive(false)
      await waitForCondition(() => harness.logs.actions.some((a) => a.actionId === 'save'))
    } finally {
      mounted.unmount()
    }

    // Split-pane (`multiDocHosted: false`, `isSplit: true`) keeps inner TabStrip + Folders Popover
    const splitHarness = createHarness({
      locale: 'en',
      isSplit: true,
      hostedSidebar: false,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
        return {}
      },
    })
    const mountedSplit = await splitHarness.mount({ path: 'topics/overview.md' })
    try {
      assert.ok(
        mountedSplit.stageHost.querySelector('.notes-tabstrip') !== null,
        'split pane must preserve inner <TabStrip variant="panel">',
      )
      assert.ok(
        mountedSplit.stageHost.querySelector('.notes-folders-popover-trigger') !== null,
        'split pane must preserve Folders Popover trigger',
      )
    } finally {
      mountedSplit.unmount()
    }
  })

  test('Real React <Activity mode="hidden"> keep-alive: preserves live editor across hide->show, flushes on hide, vetoes hidden dirty close into ConfirmDialog, and pins active preview note on sidebar double-click', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const editorCounters = { mounts: 0, destroys: 0 }
    let failSave = false
    let saveCalls = 0

    const harness = createMultiDocHarness({
      locale: 'en',
      wrapInActivity: true,
      autoSaveDelayMs: 60_000,
      editorLoader: createDomWysiwygLoader(editorCounters),
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
        if (actionId === 'save') {
          saveCalls += 1
          if (failSave) {
            throw Object.assign(new Error('409 conflict'), { code: 'conflict', status: 409 })
          }
          return {
            path: String(input['path'] ?? ''),
            content: String(input['content'] ?? ''),
            sha256: `sha-activity-${saveCalls}`,
            modifiedAt: MODIFIED_OVERVIEW_MS + saveCalls * 1000,
            size: String(input['content'] ?? '').length,
          }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/overview.md' })
    try {
      const { stageHost, sidebarSlot, topbarActionsSlot } = mounted

      // 1) Double-clicking the active preview note in NotesSidebar calls pinHostTab()
      const overviewBtn = [...sidebarSlot.querySelectorAll('.notes-tree-file')].find((el) =>
        (el.textContent ?? '').includes('Vault Overview'),
      ) as HTMLButtonElement | undefined
      assert.ok(overviewBtn !== undefined, 'active note ancestor should be expanded in sidebar')
      assert.equal(harness.logs.pinCount, 0)
      await act(async () => {
        overviewBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      })
      assert.equal(harness.logs.pinCount, 1, 'double-clicking active preview note must pin host tab')

      // 2) Enter WYSIWYG edit mode, make dirty, hide via real <Activity mode="hidden"> -> auto-flushes save AND preserves live editor!
      await enterNoteEdit(topbarActionsSlot)
      await waitForProseMirror(stageHost)
      assert.equal(editorCounters.mounts, 1)
      assert.equal(editorCounters.destroys, 0)

      const boldBtn = stageHost.querySelector('button[aria-label="Bold"]') as HTMLButtonElement | null
      assert.ok(boldBtn !== null)
      await act(async () => {
        boldBtn.click()
      })
      assert.equal(saveCalls, 0)

      await mounted.setActive(false)
      await waitForCondition(() => saveCalls === 1)
      assert.equal(
        editorCounters.destroys,
        0,
        'hiding an editing note in <Activity mode="hidden"> must NOT destroy live Milkdown editor',
      )

      // 3) Show tab again -> same live editor survived (no remount, no destroy)
      await mounted.setActive(true)
      assert.equal(editorCounters.mounts, 1)
      assert.equal(editorCounters.destroys, 0)
      assert.ok(stageHost.querySelector('.helmx-md-host .ProseMirror') !== null)

      // 4) Make dirty again with save conflict, hide via <Activity mode="hidden">, then close while hidden -> MUST veto (false), NOT silently discard!
      failSave = true
      const boldBtnAfterShow = stageHost.querySelector('button[aria-label="Bold"]') as HTMLButtonElement | null
      assert.ok(boldBtnAfterShow !== null)
      await act(async () => {
        boldBtnAfterShow.click()
      })
      await mounted.setActive(false)
      await waitForCondition(() => saveCalls === 2)

      let hiddenCloseAllowed = true
      await act(async () => {
        hiddenCloseAllowed = await mounted.getBeforeTabClose()!()
      })
      assert.equal(
        hiddenCloseAllowed,
        false,
        'hidden dirty note tab with failed save MUST veto onBeforeTabClose even under <Activity mode="hidden">',
      )

      // 5) Host activates vetoed tab -> ConfirmDialog is visible -> Discard destroys editor & calls force closeTab
      await mounted.setActive(true)
      assert.ok(
        stageHost.querySelector('[role="alertdialog"]') !== null,
        'activating vetoed tab must reveal Discard unsaved changes ConfirmDialog',
      )
      await act(async () => {
        buttonByText(stageHost, 'Discard changes').click()
      })
      assert.equal(editorCounters.destroys, 1, 'confirming discard must destroy the surviving editor')
      assert.deepEqual(harness.logs.closeTabCalls, [{ force: true }])
    } finally {
      mounted.unmount()
    }
  })

  test('KeepAliveBoundary hidden unmount destroys live editor deterministically and preserves VaultAssetBlobCache across hide->show before revoking on unmount', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const editorCounters = { mounts: 0, destroys: 0 }
    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    let urlSeq = 0
    const origCreateObjectURL = URL.createObjectURL
    const origRevokeObjectURL = URL.revokeObjectURL
    URL.createObjectURL = () => {
      urlSeq += 1
      const url = `blob:keepalive-asset-${urlSeq}`
      createdUrls.push(url)
      return url
    }
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url)
    }

    const notePath = 'inbox/2026-04/20260412-1030-idea.md'
    const imageContent = '---\ntitle: "KeepAlive Image Note"\n---\n\n![Arch](../../assets/2026-04/arch-demo.png)'
    const imageNote = {
      ...SAMPLE_NOTES[notePath]!,
      title: 'KeepAlive Image Note',
      content: imageContent,
      ...noteLineMeta(imageContent),
    }

    try {
      const harness = createMultiDocHarness({
        locale: 'en',
        wrapInActivity: true,
        autoSaveDelayMs: 60_000,
        editorLoader: createDomWysiwygLoader(editorCounters),
        onAction: (actionId, input) => {
          if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
          if (actionId === 'read') {
            return String(input['path'] ?? '') === notePath
              ? structuredClone(imageNote)
              : structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
          }
          return {}
        },
        onFetchRoute: async (routePath, init) => {
          const method = (init?.method ?? 'GET').toUpperCase()
          if (method === 'GET' && routePath.startsWith('/assets?')) {
            return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
              status: 200,
              headers: {
                'content-type': 'image/png',
                'content-disposition': 'inline; filename="arch-demo.png"',
              },
            })
          }
          return new Response('{}', { status: 404 })
        },
      })

      const mounted = await harness.mount({ path: notePath })
      try {
        const { stageHost, topbarActionsSlot } = mounted

        // 1) Embedded image resolves via VaultAssetBlobCache on initial mount
        await waitForCondition(() => stageHost.querySelector('img.test-resolved-md-img') !== null)
        const initialImg = stageHost.querySelector('img.test-resolved-md-img') as HTMLImageElement
        assert.equal(initialImg.getAttribute('src'), 'blob:keepalive-asset-1')
        assert.equal(harness.logs.fetches.length, 1)
        assert.equal(createdUrls.length, 1)
        assert.equal(revokedUrls.length, 0)

        // 2) Hide via <KeepAliveBoundary active={false}> -> VaultAssetBlobCache MUST NOT revoke blob URLs
        await mounted.setActive(false)
        assert.equal(
          revokedUrls.length,
          0,
          'hiding <KeepAliveBoundary> must NOT revoke cached VaultAssetBlobCache blob URLs',
        )

        // 3) Return to tab (<KeepAliveBoundary active={true}>) -> reuses cached blob URL with zero refetch
        await mounted.setActive(true)
        await waitForCondition(() => stageHost.querySelector('img.test-resolved-md-img') !== null)
        const returnedImg = stageHost.querySelector('img.test-resolved-md-img') as HTMLImageElement
        assert.equal(returnedImg.getAttribute('src'), 'blob:keepalive-asset-1')
        assert.equal(harness.logs.fetches.length, 1, 'returning from hidden tab must NOT refetch cached asset')
        assert.equal(createdUrls.length, 1, 'returning from hidden tab must NOT recreate blob URL')
        assert.equal(revokedUrls.length, 0)

        // 4) Enter WYSIWYG edit mode (clean), hide via <KeepAliveBoundary active={false}> -> editor stays alive
        await enterNoteEdit(topbarActionsSlot)
        await waitForProseMirror(stageHost)
        assert.equal(editorCounters.mounts, 1)
        assert.equal(editorCounters.destroys, 0)

        await mounted.setActive(false)
        assert.equal(editorCounters.destroys, 0, 'hiding clean editing tab must keep editor alive')
        assert.equal(revokedUrls.length, 0, 'hiding editing tab must keep blob cache alive')

        // 5) Unmount the hidden <KeepAliveBoundary> (e.g. closing or evicting hidden tab) -> MUST deterministically
        //    destroy the live editor AND revoke all cached blob URLs!
        mounted.unmount()
        assert.equal(
          editorCounters.destroys,
          1,
          'unmounting a hidden <KeepAliveBoundary> must deterministically destroy the live Milkdown editor',
        )
        assert.deepEqual(
          revokedUrls,
          ['blob:keepalive-asset-1'],
          'unmounting a hidden <KeepAliveBoundary> must deterministically revoke cached blob URLs',
        )
      } finally {
        mounted.unmount()
      }
    } finally {
      URL.createObjectURL = origCreateObjectURL
      URL.revokeObjectURL = origRevokeObjectURL
    }
  })

  test('multiDocHosted filename title rename replaces workspace tab in-place via replaceTarget and surfaces 409 already_exists inline', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const noteStore = structuredClone(SAMPLE_NOTES)
    const indexStore = structuredClone(SAMPLE_INDEX)

    const harness = createMultiDocHarness({
      locale: 'en',
      autoSaveDelayMs: 60_000,
      editorLoader: createDomWysiwygLoader({ mounts: 0, destroys: 0 }),
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(indexStore)
        if (actionId === 'read') return structuredClone(noteStore[String(input['path'] ?? '')])
        if (actionId === 'rename') {
          const oldPath = String(input['path'] ?? '')
          const title = String(input['title'] ?? '')
          if (title === 'Linked Guide') {
            throw Object.assign(new Error('already exists'), { code: 'already_exists', status: 409 })
          }
          const newPath = `topics/${title}.md`
          const prev = noteStore[oldPath]!
          delete noteStore[oldPath]
          noteStore[newPath] = { ...prev, path: newPath, title }
          indexStore.notes = indexStore.notes.map((n) => (n.path === oldPath ? { ...n, path: newPath, title } : n))
          return {
            oldPath,
            path: newPath,
            title,
            updatedLinks: [],
            sha256: prev.sha256,
            modifiedAt: MODIFIED_OVERVIEW_MS + 2000,
            size: prev.content.length,
          }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/overview.md' })
    try {
      const { stageHost, topbarActionsSlot } = mounted
      await enterNoteEdit(topbarActionsSlot)
      await waitForProseMirror(stageHost)

      const titleInput = stageHost.querySelector('textarea.notes-wysiwyg-title-input') as HTMLTextAreaElement
      assert.ok(titleInput !== null)

      // 1) Duplicate filename -> inline 409 error without losing draft or navigating
      await act(async () => {
        setTextareaValue(titleInput, 'Linked Guide')
      })
      await act(async () => {
        titleInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(harness.logs.openScreens.length, 0)
      const errEl = stageHost.querySelector('.notes-wysiwyg-title-error')
      assert.ok(errEl !== null && (errEl.textContent ?? '').includes('already exists'))
      assert.equal(titleInput.value, 'Linked Guide')

      // 2) Valid title -> atomic notes.rename + in-place workspace tab replacement via replaceTarget
      await act(async () => {
        setTextareaValue(titleInput, 'System Architecture')
      })
      await act(async () => {
        titleInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      await flushMacrotask()
      await act(async () => {})

      assert.equal(harness.logs.openScreens.length, 1)
      assert.deepEqual(harness.logs.openScreens[0], {
        target: 'screen:builtin:notes/library?path=topics%2FSystem%20Architecture.md',
        options: {
          tabMode: 'pinned',
          history: 'replace',
          replaceTarget: 'screen:builtin:notes/library?path=topics%2Foverview.md',
        },
      })
    } finally {
      mounted.unmount()
    }
  })

  test('multiDocHosted Document Tab `...` menu Move to... creates folder on the fly, invokes rename(newPath), and replaces workspace tab via replaceTarget', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const noteStore = structuredClone(SAMPLE_NOTES)
    const indexStore = structuredClone(SAMPLE_INDEX)

    const harness = createMultiDocHarness({
      locale: 'en',
      autoSaveDelayMs: 60_000,
      editorLoader: createDomWysiwygLoader({ mounts: 0, destroys: 0 }),
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(indexStore)
        if (actionId === 'read') return structuredClone(noteStore[String(input['path'] ?? '')])
        if (actionId === 'create_folder') {
          const p = String(input['path'] ?? '')
          indexStore.tree.push({ name: p, path: p, kind: 'dir', count: 0, children: [] })
          return { path: p, created: true }
        }
        if (actionId === 'rename') {
          const oldPath = String(input['path'] ?? '')
          const newPath = String(input['newPath'] ?? '')
          const prev = noteStore[oldPath]!
          delete noteStore[oldPath]
          noteStore[newPath] = { ...prev, path: newPath }
          return {
            oldPath,
            path: newPath,
            title: prev.title,
            updatedLinks: [],
            sha256: prev.sha256,
            modifiedAt: MODIFIED_OVERVIEW_MS + 2000,
            size: prev.content.length,
          }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/overview.md' })
    try {
      const { stageHost, topbarActionsSlot } = mounted
      const menuBtn = topbarActionsSlot.querySelector('button[aria-label="Note actions"]') as HTMLButtonElement | null
      assert.ok(menuBtn !== null)
      await openDropdownMenu(menuBtn)
      await clickMenuItemByText(stageHost, 'Move to...')

      // Click "+ New folder" inside MoveNoteDialog, type `projects/q4`, click Move
      await act(async () => {
        buttonByText(stageHost, 'New folder').click()
      })
      const newFolderInput = stageHost.querySelector('.helmx-modal input[placeholder="e.g. projects/alpha"]') as HTMLInputElement | null
      assert.ok(newFolderInput !== null)
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
        setter?.call(newFolderInput, 'projects/q4')
        newFolderInput.dispatchEvent(new Event('input', { bubbles: true }))
        newFolderInput.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await act(async () => {
        buttonByText(stageHost, 'Move').click()
      })
      await flushMacrotask()
      await act(async () => {})

      assert.deepEqual(
        harness.logs.actions.find((a) => a.actionId === 'create_folder')?.input,
        { path: 'projects/q4' },
      )
      assert.deepEqual(
        harness.logs.actions.find((a) => a.actionId === 'rename')?.input,
        { path: 'topics/overview.md', newPath: 'projects/q4/overview.md' },
      )
      assert.deepEqual(harness.logs.openScreens[0], {
        target: 'screen:builtin:notes/library?path=projects%2Fq4%2Foverview.md',
        options: {
          tabMode: 'pinned',
          history: 'replace',
          replaceTarget: 'screen:builtin:notes/library?path=topics%2Foverview.md',
        },
      })
    } finally {
      mounted.unmount()
    }
  })

  test('offers a Close tab action alongside Retry when reading a deleted or missing note fails', async () => {
    const harness = createMultiDocHarness({
      locale: 'en',
      onAction: async (actionId) => {
        if (actionId === 'read') {
          throw new Error('Note not found: topics/deleted.md')
        }
        return undefined
      },
    })

    const mounted = await harness.mount({ path: 'topics/deleted.md' })
    const { stageHost } = mounted
    try {
      await flushMacrotask()
      await act(async () => {})
      assert.ok(
        stageHost.textContent?.includes('Note not found: topics/deleted.md'),
        'renders read error message',
      )
      const closeBtn = buttonByText(stageHost, 'Close tab')
      await act(async () => {
        closeBtn.click()
      })
      assert.equal(harness.logs.closeTabCalls.length, 1, 'Close tab closes the stale host tab')
    } finally {
      mounted.unmount()
    }
  })
})
