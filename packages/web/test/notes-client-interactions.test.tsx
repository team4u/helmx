/**
 * `builtin:notes` compiled client TSX interactive DOM tests (`NotesLibraryScreen`):
 * - Zero Emoji, zero native `<select>`, zero `<input type="search">` across all views;
 * - Topbar Refresh + Open Notes Assistant CTA (routes to `openSplitScreen('agent:notes')`
 *   when no notes conversation exists, `openSplitScreen('conversation:profile:notes')` when
 *   one exists, and `openScreen(...)` when already mounted in split pane);
 * - Captures view: pill tag tabs (`Tabs variant="pills"` + `TabCount`) syncing URL `tag`,
 *   `SearchBox` live filtering, capture card click opening right-side `DetailDrawer`,
 *   collapsible `Original record` (`### 原始记录`), lightweight Edit + `Cmd/Ctrl+S` CAS save,
 *   `409 conflict` warning + Reload latest, and `<ConfirmDialog danger>` delete;
 * - Docs view: `SegmentedControl` view switch, `<MasterDetail>` folder tree expand/collapse
 *   + recent list, `MarkdownView` `onLinkClick` intercepting relative `.md` links in-page;
 * - Live `meta.rev` auto-refresh silently refreshes list & open reader while strictly
 *   preserving unsaved editor drafts;
 * - SSR `renderToString` safety check.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { before, describe, test } from 'node:test'
import * as React from 'react'
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import type {
  ConversationSummary,
  PluginClientContext as PluginClientContextType,
  PluginSummary,
  ScreenProps,
} from '@helmx/protocol/browser'
import type { MarkdownViewProps, PluginClientHostPort } from '@helmx/plugin-client'
import { resolveLocalizedText, type HelmxLocale } from '@helmx/ui'
import {
  PluginClientContext,
  PluginClientHostContext,
  ScreenParamsContext,
} from '@helmx/plugin-client'
import {
  importBuiltinClientModule,
  mountSharedPluginNamespaces,
  setBuiltinClientStub,
} from './helpers/builtin-clients.js'
import { flushMacrotask } from './helpers/dom-harness.js'

const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

const TIMEOUT = { timeout: 60_000 } as const
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

interface NotesClientComponents {
  NotesLibraryScreen: (p: Partial<ScreenProps> & { inlineDrawer?: boolean }) => React.ReactElement
}

let components: NotesClientComponents

function makeNotesConv(id: number, profileId = 'notes'): ConversationSummary {
  return {
    id,
    title: 'Notes chat',
    profileId,
    tags: [],
    ownedBy: 'human',
    cwd: '/vault/notes',
    model: 'faux/faux-1',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 1,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1000,
    updatedAt: 1000,
  }
}

function buttonByText(scope: ParentNode, text: string): HTMLButtonElement {
  const buttons = [...scope.querySelectorAll('button')] as HTMLButtonElement[]
  const found = buttons.find((b) => (b.textContent ?? '').includes(text))
  assert.ok(
    found !== undefined,
    `Expected button containing "${text}", got: ${buttons.map((b) => b.textContent).join(' | ')}`,
  )
  return found
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
  assert.ok(setter, 'HTMLTextAreaElement.value setter required')
  setter.call(textarea, value)
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  assert.ok(setter, 'HTMLInputElement.value setter required')
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

/**
 * Lightweight test MarkdownView that parses inline `[label](href)` links into real `<a>`
 * elements wired to `onLinkClick`, so DOM tests exercise true relative `.md` link clicks.
 */
function TestMarkdownView({ text, className, onLinkClick }: MarkdownViewProps): React.ReactElement {
  const parts: React.ReactNode[] = []
  const linkRe = /\[([^\]]+)\]\(([^)]+)\)/g
  let lastIdx = 0
  let match: RegExpExecArray | null
  let key = 0
  while ((match = linkRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parts.push(text.slice(lastIdx, match.index))
    }
    const label = match[1]!
    const href = match[2]!
    parts.push(
      e(
        'a',
        {
          key: `link-${key++}`,
          href,
          onClick: (ev: React.MouseEvent<HTMLAnchorElement>) => {
            onLinkClick?.(href, ev)
          },
        },
        label,
      ),
    )
    lastIdx = match.index + match[0].length
  }
  if (lastIdx < text.length) {
    parts.push(text.slice(lastIdx))
  }
  return e('div', { className: className ?? 'msg-ai-body' }, ...parts)
}

const SAMPLE_INDEX = {
  vaultDir: '/tmp-vault/notes',
  captures: [
    {
      path: 'inbox/2026-04/20260412-1030-idea.md',
      title: 'Quick Architecture Idea',
      excerpt: 'Separate mechanism from policy cleanly.',
      tags: ['arch', 'helmx'],
      capturedAt: '2026-04-12T10:30:00Z',
      modifiedAt: 1775990000000,
      size: 240,
      isCapture: true,
      folder: 'inbox/2026-04',
    },
    {
      path: 'inbox/2026-04/20260411-0800-book.md',
      title: 'Reading Clipping',
      excerpt: 'Short quote worth revisiting later.',
      tags: ['reading'],
      capturedAt: '2026-04-11T08:00:00Z',
      modifiedAt: 1775890000000,
      size: 120,
      isCapture: true,
      folder: 'inbox/2026-04',
    },
  ],
  tree: [
    {
      name: 'topics',
      path: 'topics',
      kind: 'dir',
      count: 2,
      children: [
        {
          name: 'overview.md',
          path: 'topics/overview.md',
          kind: 'file',
          title: 'Vault Overview',
          modifiedAt: 1775995000000,
        },
        {
          name: 'linked.md',
          path: 'topics/linked.md',
          kind: 'file',
          title: 'Linked Guide',
          modifiedAt: 1775994000000,
        },
      ],
    },
  ],
  recent: [
    {
      path: 'topics/overview.md',
      title: 'Vault Overview',
      excerpt: 'Read the linked guide for details.',
      tags: ['guide'],
      modifiedAt: 1775995000000,
      size: 180,
      isCapture: false,
      folder: 'topics',
    },
    {
      path: 'inbox/2026-04/20260412-1030-idea.md',
      title: 'Quick Architecture Idea',
      excerpt: 'Separate mechanism from policy cleanly.',
      tags: ['arch', 'helmx'],
      capturedAt: '2026-04-12T10:30:00Z',
      modifiedAt: 1775990000000,
      size: 240,
      isCapture: true,
      folder: 'inbox/2026-04',
    },
  ],
  tags: [
    { tag: 'arch', count: 1 },
    { tag: 'guide', count: 1 },
    { tag: 'helmx', count: 1 },
    { tag: 'reading', count: 1 },
  ],
}

const SAMPLE_NOTES: Record<string, {
  path: string
  title: string
  content: string
  body: string
  rawRecord?: string
  tags: string[]
  capturedAt?: string
  modifiedAt: number
  size: number
  sha256: string
}> = {
  'inbox/2026-04/20260412-1030-idea.md': {
    path: 'inbox/2026-04/20260412-1030-idea.md',
    title: 'Quick Architecture Idea',
    content: '---\ntitle: "Quick Architecture Idea"\ntags: ["arch", "helmx"]\n---\n\nSeparate mechanism from policy cleanly.\n\n---\n\n### 原始记录\n\nOriginal spoken ramble verbatim.',
    body: 'Separate mechanism from policy cleanly.',
    rawRecord: 'Original spoken ramble verbatim.',
    tags: ['arch', 'helmx'],
    capturedAt: '2026-04-12T10:30:00Z',
    modifiedAt: 1775990000000,
    size: 240,
    sha256: 'sha-idea-1',
  },
  'topics/overview.md': {
    path: 'topics/overview.md',
    title: 'Vault Overview',
    content: '# Vault Overview\n\nSee [Linked Guide](./linked.md) and [External](https://example.com).',
    body: '# Vault Overview\n\nSee [Linked Guide](./linked.md) and [External](https://example.com).',
    tags: ['guide'],
    modifiedAt: 1775995000000,
    size: 180,
    sha256: 'sha-overview-1',
  },
  'topics/linked.md': {
    path: 'topics/linked.md',
    title: 'Linked Guide',
    content: '# Linked Guide\n\nArrived via relative Markdown link.',
    body: '# Linked Guide\n\nArrived via relative Markdown link.',
    tags: ['guide'],
    modifiedAt: 1775994000000,
    size: 90,
    sha256: 'sha-linked-1',
  },
}

describe('notes-client-interactions', () => {
  before(async () => {
    mountSharedPluginNamespaces()
    const mod = await importBuiltinClientModule('builtin:notes', 'screen.tsx')
    components = {
      NotesLibraryScreen: mod['NotesLibraryScreen'] as NotesClientComponents['NotesLibraryScreen'],
    }
  }, TIMEOUT)

  function createHarness(options: {
    locale?: HelmxLocale
    isSplit?: boolean
    conversations?: ConversationSummary[]
    onAction: (actionId: string, input: Record<string, unknown>) => unknown
  }) {
    const logs = {
      actions: [] as Array<{ actionId: string; input: Record<string, unknown> }>,
      screens: [] as string[],
      splitScreens: [] as string[],
      notices: [] as Array<{ message: string; tone: string }>,
      paramUpdates: [] as Array<{ patch: Record<string, string | undefined>; push?: boolean }>,
    }
    const conversations = options.conversations ?? []
    const plugins: PluginSummary[] = [
      {
        id: 'builtin:notes',
        name: { en: 'Notes', 'zh-CN': '笔记与速记' },
        version: '0.1.0',
        enabled: true,
        builtin: true,
        status: 'active',
      } as unknown as PluginSummary,
    ]
    const noopUnsub = () => () => {}
    const emptyAsks: [] = []
    const pluginsSnapshot = { plugins, screens: [] }
    const docState = { hasValue: false, deleted: false, connected: true, value: undefined }
    const locale = options.locale ?? 'en'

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
      submitConversationInput: async () => {},
      openTarget: (target, opts) => {
        if (opts?.split === true) logs.splitScreens.push(target)
        else logs.screens.push(target)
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
      fetchRoute: async () => {
        throw new Error('fetchRoute unused')
      },
      submitInput: async () => {},
      openScreen: (target) => port.openTarget(target),
      openSplitScreen: (target) => port.openTarget(target, { split: true }),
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

    const mount = async (initialParams: Record<string, string> = {}) => {
      const host = document.createElement('div')
      document.body.appendChild(host)
      const root = createRoot(host)
      let currentParams = { ...initialParams }
      let rerenderExternal: (() => void) | null = null

      function Wrapper() {
        const [params, setParamsState] = useState<Record<string, string>>(initialParams)
        const [, setTick] = useState(0)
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
        return e(
          PluginClientHostContext.Provider,
          { value: port },
          e(
            PluginClientContext.Provider,
            { value: ctx },
            e(
              ScreenParamsContext.Provider,
              { value: { isSplit: options.isSplit === true, params, setParams } },
              e(components.NotesLibraryScreen, {
                pluginId: 'builtin:notes',
                screenId: 'library',
                isSplit: options.isSplit === true,
                params,
                setParams,
                inlineDrawer: true,
              }),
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
        getParams: () => currentParams,
        rerender: async () => {
          await act(async () => {
            rerenderExternal?.()
          })
          await flushMacrotask()
          await act(async () => {})
        },
        unmount: () => {
          act(() => root.unmount())
          host.remove()
        },
      }
    }

    return { logs, port, ctx, mount }
  }

  test('Captures view: zero Emoji/native controls, tag pills + search filtering, DetailDrawer + collapsible raw record, CAS conflict & Cmd+S save, ConfirmDialog delete', TIMEOUT, async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    let failConflictOnce = true
    let noteStore = structuredClone(SAMPLE_NOTES)
    let indexData = structuredClone(SAMPLE_INDEX)

    const harness = createHarness({
      locale: 'en',
      conversations: [],
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(indexData)
        if (actionId === 'read') {
          const p = String(input['path'] ?? '')
          const found = noteStore[p]
          if (!found) throw new Error(`not found: ${p}`)
          return structuredClone(found)
        }
        if (actionId === 'save') {
          if (failConflictOnce) {
            failConflictOnce = false
            const conflictErr = Object.assign(new Error('modified on disk'), { code: 'conflict', status: 409 })
            throw conflictErr
          }
          const p = String(input['path'] ?? '')
          const content = String(input['content'] ?? '')
          noteStore[p] = {
            ...noteStore[p]!,
            content,
            body: content,
            sha256: 'sha-idea-2',
          }
          return { path: p, sha256: 'sha-idea-2', modifiedAt: 1775999000000, size: content.length }
        }
        if (actionId === 'delete') {
          const p = String(input['path'] ?? '')
          delete noteStore[p]
          indexData = {
            ...indexData,
            captures: indexData.captures.filter((c) => c.path !== p),
            recent: indexData.recent.filter((c) => c.path !== p),
          }
          return { path: p, deleted: true }
        }
        return {}
      },
    })

    const mounted = await harness.mount({})
    try {
      const { host } = mounted
      assert.equal(EMOJI_RE.test(host.textContent ?? ''), false, 'must render zero Emoji')
      assert.equal(host.querySelectorAll('select').length, 0, 'must render zero native <select>')
      assert.equal(host.querySelectorAll('input[type="search"]').length, 0, 'must render zero <input type="search">')

      // Topbar CTA opens agent:notes in split pane when no notes conversation exists yet
      await act(async () => {
        buttonByText(host, 'Open Notes Assistant').click()
      })
      assert.deepEqual(harness.logs.splitScreens, ['agent:notes'])

      // Tag pill filter updates URL `tag` param and filters capture cards
      const readingTab = [...host.querySelectorAll('[role="tab"]')].find((el) =>
        (el.textContent ?? '').includes('reading'),
      ) as HTMLElement | undefined
      assert.ok(readingTab !== undefined, 'should render reading tag pill tab')
      await act(async () => {
        readingTab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
        readingTab.click()
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['tag'], 'reading')
      assert.equal(host.querySelectorAll('.notes-capture-item').length, 1)

      // Reset back to All tag
      const allTab = [...host.querySelectorAll('[role="tab"]')].find((el) =>
        (el.textContent ?? '').includes('All'),
      ) as HTMLElement | undefined
      assert.ok(allTab !== undefined)
      await act(async () => {
        allTab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
        allTab.click()
      })
      await act(async () => {})
      assert.equal(host.querySelectorAll('.notes-capture-item').length, 2)

      // SearchBox filters live
      const searchInput = host.querySelector('input[type="text"]') as HTMLInputElement | null
      assert.ok(searchInput !== null)
      await act(async () => {
        setInputValue(searchInput, 'Architecture')
      })
      assert.equal(host.querySelectorAll('.notes-capture-item').length, 1)
      await act(async () => {
        setInputValue(searchInput, '')
      })
      assert.equal(host.querySelectorAll('.notes-capture-item').length, 2)

      // Click capture card -> opens DetailDrawer & loads note
      const ideaCard = [...host.querySelectorAll('.notes-capture-item')].find((el) =>
        (el.textContent ?? '').includes('Quick Architecture Idea'),
      ) as HTMLButtonElement | undefined
      assert.ok(ideaCard !== undefined)
      await act(async () => {
        ideaCard.click()
      })
      await flushMacrotask()
      await act(async () => {})

      assert.equal(mounted.getParams()['path'], 'inbox/2026-04/20260412-1030-idea.md')
      assert.ok((host.textContent ?? '').includes('Separate mechanism from policy cleanly.'))
      assert.equal((host.textContent ?? '').includes('Original spoken ramble verbatim.'), false, 'raw record starts collapsed')

      // Expand collapsible Original record block
      await act(async () => {
        buttonByText(host, 'Original record').click()
      })
      assert.ok((host.textContent ?? '').includes('Original spoken ramble verbatim.'))

      // Enter Edit mode -> modify text -> Cmd+S triggers 409 conflict callout
      await act(async () => {
        buttonByText(host, 'Edit').click()
      })
      const editor = host.querySelector('textarea') as HTMLTextAreaElement | null
      assert.ok(editor !== null)
      await act(async () => {
        setTextareaValue(editor, '# Updated Architecture Idea\n\nEdited body.')
      })
      await act(async () => {
        editor.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }))
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok((host.textContent ?? '').includes('Modified on disk'), '409 conflict should show warning callout')

      // Save again succeeds (second attempt) with expectedSha256
      await act(async () => {
        buttonByText(host, 'Save').click()
      })
      await flushMacrotask()
      await act(async () => {})
      const saveCalls = harness.logs.actions.filter((a) => a.actionId === 'save')
      assert.equal(saveCalls.length, 2)
      assert.equal(saveCalls[1]!.input['expectedSha256'], 'sha-idea-1')

      // Delete triggers ConfirmDialog danger -> confirming deletes note and closes drawer
      await act(async () => {
        buttonByText(host, 'Delete').click()
      })
      await act(async () => {})
      assert.ok((host.textContent ?? '').includes('Delete note?'))
      const confirmButtons = [...host.querySelectorAll('button')].filter((b) => (b.textContent ?? '').trim() === 'Delete')
      assert.ok(confirmButtons.length >= 2)
      await act(async () => {
        confirmButtons[confirmButtons.length - 1]!.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'delete').length, 1)
      assert.equal(mounted.getParams()['path'], undefined)
    } finally {
      mounted.unmount()
    }
  })

  test('Docs view & live meta.rev refresh: MasterDetail tree navigation, relative .md onLinkClick, split CTA routing, and unsaved draft preservation', TIMEOUT, async () => {
    const notesConv = makeNotesConv(7, 'notes')
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [notesConv] })

    let serverOverviewBody = '# Vault Overview\n\nSee [Linked Guide](./linked.md) and [External](https://example.com).'
    const harness = createHarness({
      locale: 'en',
      isSplit: true,
      conversations: [notesConv],
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') {
          const p = String(input['path'] ?? '')
          if (p === 'topics/overview.md') {
            return {
              ...SAMPLE_NOTES['topics/overview.md']!,
              content: serverOverviewBody,
              body: serverOverviewBody,
            }
          }
          return structuredClone(SAMPLE_NOTES[p])
        }
        return {}
      },
    })

    const mounted = await harness.mount({ tab: 'docs', path: 'topics/overview.md' })
    try {
      const { host } = mounted

      // When mounted in split pane with an existing notes conversation, CTA calls openScreen('conversation:profile:notes')
      await act(async () => {
        buttonByText(host, 'Open Notes Assistant').click()
      })
      assert.deepEqual(harness.logs.screens, ['conversation:profile:notes'])
      assert.equal(harness.logs.splitScreens.length, 0)

      // MasterDetail renders folder tree and loaded overview doc
      assert.ok(host.querySelector('.helmx-master-detail') !== null)
      assert.ok((host.textContent ?? '').includes('Vault Overview'))

      // Clicking relative `.md` link intercepts in-page and navigates to `topics/linked.md`
      const relLink = [...host.querySelectorAll('a')].find((a) => a.getAttribute('href') === './linked.md')
      assert.ok(relLink !== undefined, 'should render relative markdown link')
      await act(async () => {
        relLink.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(mounted.getParams()['path'], 'topics/linked.md')
      assert.ok((host.textContent ?? '').includes('Arrived via relative Markdown link.'))

      // Navigate back to overview via tree row click
      const overviewRow = [...host.querySelectorAll('.notes-tree-file')].find((el) =>
        (el.textContent ?? '').includes('Vault Overview'),
      ) as HTMLButtonElement | undefined
      assert.ok(overviewRow !== undefined)
      await act(async () => {
        overviewRow.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(mounted.getParams()['path'], 'topics/overview.md')

      // Live meta.rev increment while reading silently refreshes index & open note
      const indexCountBefore = harness.logs.actions.filter((a) => a.actionId === 'index').length
      serverOverviewBody = '# Vault Overview\n\nUpdated silently after assistant turn.'
      setBuiltinClientStub({ docs: { meta: { rev: 2 } }, conversations: [notesConv] })
      await mounted.rerender()
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'index').length, indexCountBefore + 1)
      assert.ok((host.textContent ?? '').includes('Updated silently after assistant turn.'))

      // Entering Edit mode (even BEFORE typing any changes) MUST skip meta.rev & manual Refresh
      // note refetches so activeNote.sha256 is never silently swapped to bypass 409 CAS checks.
      await act(async () => {
        buttonByText(host, 'Edit').click()
      })
      const editor = host.querySelector('textarea') as HTMLTextAreaElement | null
      assert.ok(editor !== null)
      const readCountBeforeCleanEditRev = harness.logs.actions.filter((a) => a.actionId === 'read').length
      serverOverviewBody = '# Vault Overview\n\nDisk changed while clean editor is open.'
      setBuiltinClientStub({ docs: { meta: { rev: 3 } }, conversations: [notesConv] })
      await mounted.rerender()
      assert.equal(
        harness.logs.actions.filter((a) => a.actionId === 'read').length,
        readCountBeforeCleanEditRev,
        'meta.rev must not refetch active note while editor is open (even when not dirty)',
      )
      await act(async () => {
        buttonByText(host, 'Refresh').click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(
        harness.logs.actions.filter((a) => a.actionId === 'read').length,
        readCountBeforeCleanEditRev,
        'manual Refresh must not swap activeNote.sha256 while editor is open',
      )
      assert.equal(
        buttonByText(host, 'Save').disabled,
        true,
        'clean editor must not falsely turn dirty after background disk updates',
      )

      // Live meta.rev increment while editing dirty draft MUST NOT clobber user's unsaved text
      await act(async () => {
        setTextareaValue(editor, 'My unsaved local draft text')
      })
      const readCountBeforeDirtyRev = harness.logs.actions.filter((a) => a.actionId === 'read').length
      serverOverviewBody = '# Vault Overview\n\nDisk changed while editing.'
      setBuiltinClientStub({ docs: { meta: { rev: 4 } }, conversations: [notesConv] })
      await mounted.rerender()
      assert.equal(
        harness.logs.actions.filter((a) => a.actionId === 'read').length,
        readCountBeforeDirtyRev,
        'must not refetch active note while user has unsaved draft edits',
      )
      assert.equal(editor.value, 'My unsaved local draft text', 'unsaved draft must remain intact')

      // Saving sends the original sha256 captured when the note was opened, never a silently-swapped digest
      await act(async () => {
        buttonByText(host, 'Save').click()
      })
      await flushMacrotask()
      await act(async () => {})
      const saveCall = harness.logs.actions.find((a) => a.actionId === 'save')
      assert.ok(saveCall !== undefined)
      assert.equal(saveCall.input['expectedSha256'], 'sha-overview-1')
    } finally {
      mounted.unmount()
    }
  })

  test('Open Notes Assistant CTA: ignores derived @notes subagent and helmx-owned sessions, opening agent:notes standby page instead', TIMEOUT, async () => {
    const derivedSubagentConv: ConversationSummary = {
      ...makeNotesConv(11, 'notes'),
      parentConversationId: 1,
      ownedBy: 'helmx',
    }
    const automatedTopLevelConv: ConversationSummary = {
      ...makeNotesConv(12, 'notes'),
      ownedBy: 'helmx',
    }
    const nonHumanNotesConvs = [derivedSubagentConv, automatedTopLevelConv]
    setBuiltinClientStub({ docs: { meta: { rev: 0 } }, conversations: nonHumanNotesConvs })

    const harness = createHarness({
      locale: 'en',
      isSplit: false,
      conversations: nonHumanNotesConvs,
      onAction: (actionId) => (actionId === 'index' ? structuredClone(SAMPLE_INDEX) : {}),
    })

    const mounted = await harness.mount({})
    try {
      await act(async () => {
        buttonByText(mounted.host, 'Open Notes Assistant').click()
      })
      assert.deepEqual(
        harness.logs.splitScreens,
        ['agent:notes'],
        'CTA must open agent:notes standby page when only derived/helmx-owned notes sessions exist',
      )
    } finally {
      mounted.unmount()
    }
  })

  test('NoteBodySurface renders custom extraFields inside KvGrid card with Badge pills and hides when absent', TIMEOUT, async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 0 } }, conversations: [] })
    const extraNote = {
      path: 'topics/clipping.md',
      title: 'Clipping With Source',
      content: '---\ntitle: Clipping With Source\nsource: https://example.com\n---\n\nBody text.',
      body: 'Body text.',
      tags: ['arch'],
      extraFields: [
        { key: 'source', value: 'https://example.com' },
        { key: 'reviewers', items: ['alice', 'bob'] },
      ],
      modifiedAt: 1775990000000,
      size: 128,
      sha256: 'sha-extra-1',
    }
    const harness = createHarness({
      locale: 'en',
      conversations: [],
      onAction: (actionId) => {
        if (actionId === 'index') return SAMPLE_INDEX
        if (actionId === 'read') return extraNote
        return {}
      },
    })

    const mounted = await harness.mount({ tab: 'docs', path: 'topics/clipping.md' })
    try {
      const card = mounted.host.querySelector('.notes-extra-meta-card')
      assert.ok(card !== null, 'extraFields must render notes-extra-meta-card')
      assert.ok(card.querySelector('.kv-grid') !== null)
      assert.ok(card.textContent?.includes('source'))
      assert.ok(card.textContent?.includes('https://example.com'))
      const badges = Array.from(card.querySelectorAll('.badge')).map((el) => el.textContent)
      assert.deepEqual(badges, ['alice', 'bob'])
    } finally {
      mounted.unmount()
    }
  })

  test('SSR renderToString: renders safely without browser DOM globals', TIMEOUT, () => {
    setBuiltinClientStub({ docs: { meta: { rev: 0 } }, conversations: [] })
    const harness = createHarness({
      locale: 'zh-CN',
      onAction: () => SAMPLE_INDEX,
    })
    const html = renderToString(
      e(
        PluginClientHostContext.Provider,
        { value: harness.port },
        e(
          PluginClientContext.Provider,
          { value: harness.ctx },
          e(components.NotesLibraryScreen, {
            pluginId: 'builtin:notes',
            screenId: 'library',
            isSplit: false,
            params: {},
            setParams: () => {},
            inlineDrawer: true,
          }),
        ),
      ),
    )
    assert.ok(html.includes('笔记库'))
    assert.equal(EMOJI_RE.test(html), false)
  })
})
