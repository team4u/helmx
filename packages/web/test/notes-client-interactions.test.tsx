/**
 * `builtin:notes` compiled client TSX interactive DOM tests (`NotesLibraryScreen`):
 * - Zero Emoji, zero native `<select>`, zero `<input type="search">`, zero nested `<button>`,
 *   and SSR `renderToString` safety;
 * - Unified All Notes card stream (mixed `inbox/` + `topics/` ordered by `modifiedAt`,
 *   card timestamps strictly showing `modifiedAt` rather than stale `capturedAt`),
 *   sibling folder badge drill-down, dynamically folder-scoped pill tag tabs, and
 *   incremental "Show more" pagination for >80 items;
 * - Unified sidebar tree including `inbox/`, independent 24x24px chevron expand/collapse
 *   (never interrupting editing or changing right pane) vs directory label select+auto-expand,
 *   and keyboard `ArrowUp`/`ArrowDown` roving navigation;
 * - Unified Reader & Editor pane: always-visible back button, clickable parent folder
 *   breadcrumb, separate `modifiedAt` and `capturedAt`, relative `.md` link push navigation,
 *   no double-click-to-edit, collapsible `Original record`, `extraFields` `KvGrid`,
 *   Edit + `Cmd/Ctrl+S` CAS save + `409 conflict` + `ConfirmDialog danger` delete;
 * - Dirty-draft `<ConfirmDialog danger>` blocking navigation away until confirmed;
 * - Auto-return to stream on typing search while reading (skipped while editing),
 *   and cross-folder search rescue button preserving `query`;
 * - Narrow/split `mobileNavOpen` default `detail`, toggle button, and auto-close on selection;
 * - Live `meta.rev` auto-refresh preserving open editor state & original `sha256`.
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

interface TestWysiwygActiveState {
  headingLevel: 0 | 1 | 2 | 3 | 4 | 5 | 6
  bold: boolean
  italic: boolean
  strike: boolean
  inlineCode: boolean
  codeBlock: boolean
  bulletList: boolean
  orderedList: boolean
  taskList: boolean
  blockquote: boolean
  linkHref: string | null
}

interface TestWysiwygOptions {
  container: HTMLElement
  initialMarkdown: string
  editable?: boolean
  signal?: AbortSignal
  onUserMarkdownChange: (markdown: string) => void
  onSelectionChange?: (state: TestWysiwygActiveState) => void
  onSave?: () => void
  onLinkClick?: (href: string, event: MouseEvent) => void
}

interface TestEditorLoader {
  load: () => Promise<{ createWysiwygEditor: (opts: TestWysiwygOptions) => Promise<unknown> }>
  reset: () => void
}

interface NotesClientComponents {
  NotesLibraryScreen: (
    p: Partial<ScreenProps> & { inlineDrawer?: boolean; editorLoader?: TestEditorLoader },
  ) => React.ReactElement
}

let components: NotesClientComponents

/**
 * Deterministic `happy-dom` WYSIWYG runtime fixture (avoids ProseMirror `SelectionReader`
 * background DOM polling intervals that keep Node's event loop open in `happy-dom`, while
 * exercising `NoteWysiwygEditor`'s full lifecycle, toolbar commands, link clicks, and `Mod+S`).
 */
function createDomWysiwygLoader(): TestEditorLoader {
  const emptyState: TestWysiwygActiveState = {
    headingLevel: 0,
    bold: false,
    italic: false,
    strike: false,
    inlineCode: false,
    codeBlock: false,
    bulletList: false,
    orderedList: false,
    taskList: false,
    blockquote: false,
    linkHref: null,
  }

  return {
    reset: () => {},
    load: async () => ({
      createWysiwygEditor: async (opts: TestWysiwygOptions) => {
        let destroyed = false
        let currentMd = opts.initialMarkdown
        let currentState: TestWysiwygActiveState = { ...emptyState }

        const pm = document.createElement('div')
        pm.className = 'ProseMirror notes-wysiwyg-prosemirror'
        pm.setAttribute('contenteditable', String(opts.editable !== false))

        const renderDomFromMarkdown = (md: string): void => {
          pm.replaceChildren()
          const p = document.createElement('p')
          const linkRe = /\[([^\]]+)\]\(([^)]+)\)/g
          let lastIdx = 0
          let match: RegExpExecArray | null
          while ((match = linkRe.exec(md)) !== null) {
            if (match.index > lastIdx) {
              p.appendChild(document.createTextNode(md.slice(lastIdx, match.index)))
            }
            const a = document.createElement('a')
            a.setAttribute('href', match[2]!)
            a.textContent = match[1]!
            p.appendChild(a)
            lastIdx = match.index + match[0].length
          }
          if (lastIdx < md.length) {
            p.appendChild(document.createTextNode(md.slice(lastIdx)))
          }
          pm.appendChild(p)
        }

        renderDomFromMarkdown(currentMd)

        const onKeyDown = (ev: KeyboardEvent): void => {
          if (destroyed) return
          if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') {
            ev.preventDefault()
            ev.stopPropagation()
            opts.onSave?.()
          }
        }

        const onClick = (ev: MouseEvent): void => {
          if (destroyed) return
          const target = ev.target
          if (!(target instanceof Element)) return
          const anchor = target.closest('a[href]')
          if (anchor instanceof HTMLAnchorElement) {
            const href = anchor.getAttribute('href')
            if (href !== null && href !== '') {
              ev.preventDefault()
              if (ev.metaKey || ev.ctrlKey) {
                opts.onLinkClick?.(href, ev)
              }
            }
          }
        }

        pm.addEventListener('keydown', onKeyDown)
        pm.addEventListener('click', onClick)
        opts.container.replaceChildren(pm)

        const mutate = (nextMd: string, patchState?: Partial<TestWysiwygActiveState>): void => {
          if (destroyed) return
          currentMd = nextMd
          if (patchState) {
            currentState = { ...currentState, ...patchState }
          }
          renderDomFromMarkdown(currentMd)
          opts.onSelectionChange?.(currentState)
          opts.onUserMarkdownChange(currentMd)
        }

        const noop = (): void => {}
        return {
          toggleHeading: (level: 1 | 2 | 3) => {
            const prefix = `${'#'.repeat(level)} `
            mutate(`${prefix}${currentMd.replace(/^#{1,6}\s+/, '')}`, { headingLevel: level })
          },
          toggleBold: () => {
            const nextBold = !currentState.bold
            mutate(nextBold ? `**${currentMd}**` : currentMd.replace(/^\*\*|\*\*$/g, ''), { bold: nextBold })
          },
          toggleItalic: noop,
          toggleStrike: noop,
          toggleInlineCode: noop,
          insertCodeBlock: noop,
          toggleBulletList: noop,
          toggleOrderedList: noop,
          toggleTaskList: noop,
          toggleBlockquote: noop,
          insertHr: noop,
          setLink: (href: string) => {
            const trimmed = href.trim()
            mutate(
              trimmed === '' ? currentMd : `${currentMd} [${trimmed}](${trimmed})`,
              { linkHref: trimmed === '' ? null : trimmed },
            )
          },
          insertTable: noop,
          undo: noop,
          redo: noop,
          setEditable: (nextEditable: boolean) => {
            pm.setAttribute('contenteditable', String(nextEditable))
          },
          focus: () => pm.focus(),
          getActiveState: () => currentState,
          getMarkdown: () => currentMd,
          destroy: () => {
            destroyed = true
            pm.removeEventListener('keydown', onKeyDown)
            pm.removeEventListener('click', onClick)
            pm.remove()
          },
        }
      },
    }),
  }
}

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

function formatExpectedLocalMinute(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

async function waitForProseMirror(host: ParentNode): Promise<HTMLElement> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const pm = host.querySelector('.notes-wysiwyg-host .ProseMirror') as HTMLElement | null
    if (pm !== null) return pm
    await flushMacrotask()
    await act(async () => {})
  }
  assert.fail('Timed out waiting for Headless Milkdown .ProseMirror to mount')
}

async function switchEditorMode(host: ParentNode, modeLabel: string): Promise<void> {
  const modeWrap = host.querySelector('.notes-wysiwyg-toolbar-mode')
  assert.ok(modeWrap !== null, 'expected .notes-wysiwyg-toolbar-mode')
  const btn = buttonByText(modeWrap, modeLabel)
  await act(async () => {
    btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    btn.click()
  })
  await act(async () => {})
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

const MODIFIED_OVERVIEW_MS = Date.parse('2026-04-15T14:20:00Z')
const MODIFIED_IDEA_MS = Date.parse('2026-04-14T09:45:00Z')
const CAPTURED_IDEA_ISO = '2026-03-01T08:15:00Z'
const MODIFIED_LINKED_MS = Date.parse('2026-04-13T11:10:00Z')
const MODIFIED_BOOK_MS = Date.parse('2026-04-11T08:00:00Z')

const SAMPLE_INDEX = {
  vaultDir: '/tmp-vault/notes',
  notes: [
    {
      path: 'topics/overview.md',
      title: 'Vault Overview',
      excerpt: 'Read the linked guide for details.',
      tags: ['guide'],
      modifiedAt: MODIFIED_OVERVIEW_MS,
      size: 180,
      folder: 'topics',
    },
    {
      path: 'inbox/2026-04/20260412-1030-idea.md',
      title: 'Quick Architecture Idea',
      excerpt: 'Separate mechanism from policy cleanly.',
      tags: ['arch', 'helmx'],
      capturedAt: CAPTURED_IDEA_ISO,
      modifiedAt: MODIFIED_IDEA_MS,
      size: 240,
      folder: 'inbox/2026-04',
    },
    {
      path: 'topics/linked.md',
      title: 'Linked Guide',
      excerpt: 'Arrived via relative Markdown link.',
      tags: ['guide'],
      modifiedAt: MODIFIED_LINKED_MS,
      size: 90,
      folder: 'topics',
    },
    {
      path: 'inbox/2026-04/20260411-0800-book.md',
      title: 'Reading Clipping',
      excerpt: 'Short quote worth revisiting later.',
      tags: ['reading'],
      capturedAt: '2026-04-11T08:00:00Z',
      modifiedAt: MODIFIED_BOOK_MS,
      size: 120,
      folder: 'inbox/2026-04',
    },
  ],
  tree: [
    {
      name: 'inbox',
      path: 'inbox',
      kind: 'dir',
      count: 2,
      children: [
        {
          name: '2026-04',
          path: 'inbox/2026-04',
          kind: 'dir',
          count: 2,
          children: [
            {
              name: '20260411-0800-book.md',
              path: 'inbox/2026-04/20260411-0800-book.md',
              kind: 'file',
              title: 'Reading Clipping',
              modifiedAt: MODIFIED_BOOK_MS,
            },
            {
              name: '20260412-1030-idea.md',
              path: 'inbox/2026-04/20260412-1030-idea.md',
              kind: 'file',
              title: 'Quick Architecture Idea',
              modifiedAt: MODIFIED_IDEA_MS,
            },
          ],
        },
      ],
    },
    {
      name: 'topics',
      path: 'topics',
      kind: 'dir',
      count: 2,
      children: [
        {
          name: 'linked.md',
          path: 'topics/linked.md',
          kind: 'file',
          title: 'Linked Guide',
          modifiedAt: MODIFIED_LINKED_MS,
        },
        {
          name: 'overview.md',
          path: 'topics/overview.md',
          kind: 'file',
          title: 'Vault Overview',
          modifiedAt: MODIFIED_OVERVIEW_MS,
        },
      ],
    },
  ],
  tags: [
    { tag: 'guide', count: 2 },
    { tag: 'arch', count: 1 },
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
  extraFields?: Array<{ key: string; value?: string; items?: string[] }>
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
    capturedAt: CAPTURED_IDEA_ISO,
    modifiedAt: MODIFIED_IDEA_MS,
    size: 240,
    sha256: 'sha-idea-1',
  },
  'inbox/2026-04/20260411-0800-book.md': {
    path: 'inbox/2026-04/20260411-0800-book.md',
    title: 'Reading Clipping',
    content: '# Reading Clipping\n\nShort quote worth revisiting later.',
    body: '# Reading Clipping\n\nShort quote worth revisiting later.',
    tags: ['reading'],
    capturedAt: '2026-04-11T08:00:00Z',
    modifiedAt: MODIFIED_BOOK_MS,
    size: 120,
    sha256: 'sha-book-1',
  },
  'topics/overview.md': {
    path: 'topics/overview.md',
    title: 'Vault Overview',
    content: '# Vault Overview\n\nSee [Linked Guide](./linked.md) and [External](https://example.com).',
    body: '# Vault Overview\n\nSee [Linked Guide](./linked.md) and [External](https://example.com).',
    tags: ['guide'],
    modifiedAt: MODIFIED_OVERVIEW_MS,
    size: 180,
    sha256: 'sha-overview-1',
  },
  'topics/linked.md': {
    path: 'topics/linked.md',
    title: 'Linked Guide',
    content: '# Linked Guide\n\nArrived via relative Markdown link.',
    body: '# Linked Guide\n\nArrived via relative Markdown link.',
    tags: ['guide'],
    modifiedAt: MODIFIED_LINKED_MS,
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
    editorLoader?: TestEditorLoader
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

    const activeEditorLoader = options.editorLoader ?? createDomWysiwygLoader()

    const mount = async (initialParams: Record<string, string> = {}) => {
      const host = document.createElement('div')
      document.body.appendChild(host)
      const root = createRoot(host)
      let currentParams = { ...initialParams }
      let rerenderExternal: (() => void) | null = null
      let unmounted = false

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
                editorLoader: activeEditorLoader,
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
          if (unmounted) return
          unmounted = true
          act(() => root.unmount())
          host.remove()
        },
      }
    }

    return { logs, port, ctx, mount }
  }

  test('Unified stream: zero Emoji/native controls/nested buttons, mixed inbox+topics sorted by modifiedAt, sibling folder badge drill-down, scoped tag pills', TIMEOUT, async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const harness = createHarness({
      locale: 'en',
      conversations: [],
      onAction: (actionId) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        return {}
      },
    })

    const mounted = await harness.mount({})
    try {
      const { host } = mounted
      assert.equal(EMOJI_RE.test(host.textContent ?? ''), false, 'must render zero Emoji')
      assert.equal(host.querySelectorAll('select').length, 0, 'must render zero native <select>')
      assert.equal(host.querySelectorAll('input[type="search"]').length, 0, 'must render zero <input type="search">')
      assert.equal(host.querySelectorAll('button button').length, 0, 'must render zero nested <button>')
      assert.equal(host.querySelectorAll('.segmented-control').length, 0, 'topbar must not render legacy Captures/Documents SegmentedControl')

      // Topbar CTA opens agent:notes in split pane when no notes conversation exists yet
      await act(async () => {
        buttonByText(host, 'Open Notes Assistant').click()
      })
      assert.deepEqual(harness.logs.splitScreens, ['agent:notes'])

      // All Notes stream shows mixed inbox/ + topics/ cards ordered by modifiedAt desc
      const titles = [...host.querySelectorAll('.notes-card-title')].map((el) => el.textContent)
      assert.deepEqual(titles, [
        'Vault Overview',
        'Quick Architecture Idea',
        'Linked Guide',
        'Reading Clipping',
      ])

      // Card timestamp displays modifiedAt (NOT older capturedAt)
      const ideaCard = [...host.querySelectorAll('.notes-card')].find((el) =>
        (el.textContent ?? '').includes('Quick Architecture Idea'),
      )
      assert.ok(ideaCard !== undefined)
      const ideaCardTime = ideaCard.querySelector('.notes-card-time')?.textContent ?? ''
      assert.equal(ideaCardTime, formatExpectedLocalMinute(MODIFIED_IDEA_MS))
      assert.notEqual(ideaCardTime, formatExpectedLocalMinute(Date.parse(CAPTURED_IDEA_ISO)))

      // Sibling folder badge click drills into inbox/2026-04 (replace, no push: true)
      const folderBadge = ideaCard.querySelector('.notes-card-folder') as HTMLButtonElement | null
      assert.ok(folderBadge !== null, 'card must expose sibling folder badge button')
      assert.equal(folderBadge.textContent?.trim(), 'inbox/2026-04')
      await act(async () => {
        folderBadge.click()
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['folder'], 'inbox/2026-04')
      assert.equal(harness.logs.paramUpdates.at(-1)?.push, undefined, 'folder update must use replace')

      // Tag pills are dynamically scoped to inbox/2026-04 (arch, helmx, reading; NO guide!)
      const tabLabels = [...host.querySelectorAll('[role="tab"]')].map((el) => el.textContent ?? '')
      assert.ok(tabLabels.some((label) => label.includes('arch')))
      assert.ok(tabLabels.some((label) => label.includes('reading')))
      assert.equal(
        tabLabels.some((label) => label.includes('guide')),
        false,
        'tag pills must be scoped to active folder only',
      )

      // Clicking a tag pill updates URL `tag` via replace and filters cards
      const readingTab = [...host.querySelectorAll('[role="tab"]')].find((el) =>
        (el.textContent ?? '').includes('reading'),
      ) as HTMLElement | undefined
      assert.ok(readingTab !== undefined)
      await act(async () => {
        readingTab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
        readingTab.click()
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['tag'], 'reading')
      assert.equal(harness.logs.paramUpdates.at(-1)?.push, undefined, 'tag update must use replace')
      assert.equal(host.querySelectorAll('.notes-card').length, 1)

      // Clicking All Notes in breadcrumb resets folder
      const breadcrumbAllBtn = host.querySelector('.notes-breadcrumb .notes-breadcrumb-btn') as HTMLButtonElement | null
      assert.ok(breadcrumbAllBtn !== null)
      await act(async () => {
        breadcrumbAllBtn.click()
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['folder'], undefined)
    } finally {
      mounted.unmount()
    }
  })

  test('Incremental rendering: renders 80 cards initially and loads remaining batch on Show more', TIMEOUT, async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const manyNotes = Array.from({ length: 95 }, (_, idx) => ({
      path: `inbox/2026-04/note-${String(idx + 1).padStart(3, '0')}.md`,
      title: `Bulk Note ${idx + 1}`,
      excerpt: `Excerpt for bulk note ${idx + 1}`,
      tags: ['bulk'],
      modifiedAt: 1776000000000 - idx * 60_000,
      size: 64,
      folder: 'inbox/2026-04',
    }))
    const bigIndex = {
      vaultDir: '/tmp-vault/notes',
      notes: manyNotes,
      tree: [
        {
          name: 'inbox',
          path: 'inbox',
          kind: 'dir',
          count: 95,
          children: [
            {
              name: '2026-04',
              path: 'inbox/2026-04',
              kind: 'dir',
              count: 95,
              children: manyNotes.map((n) => ({
                name: n.path.split('/').at(-1)!,
                path: n.path,
                kind: 'file',
                title: n.title,
                modifiedAt: n.modifiedAt,
              })),
            },
          ],
        },
      ],
      tags: [{ tag: 'bulk', count: 95 }],
    }

    const harness = createHarness({
      locale: 'zh-CN',
      onAction: (actionId) => (actionId === 'index' ? bigIndex : {}),
    })
    const mounted = await harness.mount({})
    try {
      const { host } = mounted
      assert.equal(host.querySelectorAll('.notes-card').length, 80, 'should render initial batch of 80 cards')
      const moreBtn = buttonByText(host, '显示更多 (剩余 15 条)')
      await act(async () => {
        moreBtn.click()
      })
      assert.equal(host.querySelectorAll('.notes-card').length, 95, 'clicking Show more should render all 95 cards')
      assert.ok(host.querySelector('.notes-stream-more') === null, 'Show more button disappears when all cards shown')
    } finally {
      mounted.unmount()
    }
  })

  test('Sidebar tree ergonomics: inbox included, independent chevron toggle vs folder-name select+auto-expand, ArrowUp/ArrowDown navigation', TIMEOUT, async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const harness = createHarness({
      locale: 'en',
      onAction: (actionId) => (actionId === 'index' ? structuredClone(SAMPLE_INDEX) : {}),
    })

    const mounted = await harness.mount({})
    try {
      const { host } = mounted
      assert.equal(host.querySelectorAll('button button').length, 0, 'sidebar must have zero nested <button>')

      // Top fixed All Notes entry highlighted initially with total count 4
      const allNotesBtn = host.querySelector('.notes-all-notes-btn') as HTMLButtonElement | null
      assert.ok(allNotesBtn !== null)
      assert.equal(allNotesBtn.getAttribute('aria-current'), 'page')
      assert.ok((allNotesBtn.textContent ?? '').includes('4'))

      // Unified tree includes both `inbox` and `topics`
      const dirLabels = [...host.querySelectorAll('.notes-tree-dir-btn .notes-tree-label')].map(
        (el) => el.textContent,
      )
      assert.ok(dirLabels.includes('inbox'), 'sidebar tree must include inbox/')
      assert.ok(dirLabels.includes('topics'), 'sidebar tree must include topics/')

      // Chevron toggle ONLY collapses topics without changing right pane (`folder` stays '')
      const topicsRow = [...host.querySelectorAll('.notes-tree-dir-row')].find((row) =>
        (row.querySelector('.notes-tree-label')?.textContent ?? '') === 'topics',
      )
      assert.ok(topicsRow !== undefined)
      const topicsChevron = topicsRow.querySelector('.notes-tree-chevron') as HTMLButtonElement | null
      const topicsLabelBtn = topicsRow.querySelector('.notes-tree-dir-btn') as HTMLButtonElement | null
      assert.ok(topicsChevron !== null && topicsLabelBtn !== null)
      assert.equal(topicsChevron.getAttribute('aria-expanded'), 'true')

      await act(async () => {
        topicsChevron.click()
      })
      assert.equal(topicsChevron.getAttribute('aria-expanded'), 'false')
      assert.equal(mounted.getParams()['folder'], undefined, 'chevron toggle must NOT change folder scope')
      assert.equal(
        [...host.querySelectorAll('.notes-tree-file')].some((el) => (el.textContent ?? '').includes('Vault Overview')),
        false,
        'collapsing topics hides its child files',
      )

      // Clicking collapsed directory label selects folder AND auto-expands it!
      await act(async () => {
        topicsLabelBtn.click()
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['folder'], 'topics')
      assert.equal(topicsChevron.getAttribute('aria-expanded'), 'true', 'selecting collapsed folder must auto-expand it')
      assert.equal(
        [...host.querySelectorAll('.notes-tree-file')].some((el) => (el.textContent ?? '').includes('Vault Overview')),
        true,
      )

      // Keyboard ArrowDown / ArrowUp roves focus across visible nav items
      const navItems = [...host.querySelectorAll('.notes-nav-item')] as HTMLElement[]
      assert.ok(navItems.length >= 3)
      await act(async () => {
        navItems[0]!.focus()
        navItems[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      assert.ok(document.activeElement === navItems[1], 'ArrowDown moves focus to next visible sidebar item')
      await act(async () => {
        navItems[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
      })
      assert.ok(document.activeElement === navItems[0], 'ArrowUp moves focus back to previous visible sidebar item')
    } finally {
      mounted.unmount()
    }
  })

  test('Reader & Editor: always-visible back button, relative .md push navigation, no dblclick-to-edit, collapsible raw record, Cmd+S CAS save, 409 conflict & delete', TIMEOUT, async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    let failConflictOnce = true
    const noteStore = structuredClone(SAMPLE_NOTES)
    let indexData = structuredClone(SAMPLE_INDEX)

    const harness = createHarness({
      locale: 'en',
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
            throw Object.assign(new Error('modified on disk'), { code: 'conflict', status: 409 })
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
            notes: indexData.notes.filter((n) => n.path !== p),
          }
          return { path: p, deleted: true }
        }
        return {}
      },
    })

    const mounted = await harness.mount({})
    try {
      const { host } = mounted

      // Open note from card stream -> pushes URL `path`
      const overviewCardMain = [...host.querySelectorAll('.notes-card-main')].find((el) =>
        (el.textContent ?? '').includes('Vault Overview'),
      ) as HTMLButtonElement | undefined
      assert.ok(overviewCardMain !== undefined)
      await act(async () => {
        overviewCardMain.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(mounted.getParams()['path'], 'topics/overview.md')
      assert.equal(harness.logs.paramUpdates.at(-1)?.push, true, 'opening note from stream must push history')

      // Always-visible back button present in reader header
      const backBtn = host.querySelector('.notes-reader-back') as HTMLButtonElement | null
      assert.ok(backBtn !== null && (backBtn.textContent ?? '').includes('All Notes'))

      // Double-clicking on reading body must NOT enter edit mode
      const mdBody = host.querySelector('.notes-markdown-body') as HTMLElement | null
      assert.ok(mdBody !== null)
      await act(async () => {
        mdBody.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      })
      assert.ok(host.querySelector('textarea') === null, 'double-click on reading body must preserve text selection and not enter edit mode')

      // Clicking relative `.md` link pushes `topics/linked.md`
      const relLink = [...host.querySelectorAll('a')].find((a) => a.getAttribute('href') === './linked.md')
      assert.ok(relLink !== undefined)
      await act(async () => {
        relLink.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(mounted.getParams()['path'], 'topics/linked.md')
      assert.equal(harness.logs.paramUpdates.at(-1)?.push, true, 'relative .md link navigation must push history')
      assert.ok((host.textContent ?? '').includes('Arrived via relative Markdown link.'))

      // Back button returns to stream
      await act(async () => {
        (host.querySelector('.notes-reader-back') as HTMLButtonElement).click()
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['path'], undefined)
      assert.equal(host.querySelectorAll('.notes-card').length, 4)

      // Open inbox idea note to check separate modifiedAt + capturedAt + collapsible raw record + CAS save + delete
      const ideaCardMain = [...host.querySelectorAll('.notes-card-main')].find((el) =>
        (el.textContent ?? '').includes('Quick Architecture Idea'),
      ) as HTMLButtonElement | undefined
      assert.ok(ideaCardMain !== undefined)
      await act(async () => {
        ideaCardMain.click()
      })
      await flushMacrotask()
      await act(async () => {})

      const readerMetaText = host.querySelector('.notes-reader-meta')?.textContent ?? ''
      assert.ok(readerMetaText.includes(formatExpectedLocalMinute(MODIFIED_IDEA_MS)), 'reader shows modifiedAt')
      assert.ok(readerMetaText.includes(formatExpectedLocalMinute(Date.parse(CAPTURED_IDEA_ISO))), 'reader shows capturedAt separately when present')
      assert.equal((host.textContent ?? '').includes('Original spoken ramble verbatim.'), false, 'raw record starts collapsed')

      await act(async () => {
        buttonByText(host, 'Original record').click()
      })
      assert.ok((host.textContent ?? '').includes('Original spoken ramble verbatim.'))

      // Edit -> starts in WYSIWYG mode, switch to Source mode (zero false-dirty) -> Cmd/Ctrl+S -> 409 conflict -> Save retry succeeds with expectedSha256
      await act(async () => {
        buttonByText(host, 'Edit').click()
      })
      await waitForProseMirror(host)
      assert.equal(buttonByText(host, 'Save').disabled, true, 'WYSIWYG hydration must not mark draft dirty')
      await switchEditorMode(host, 'Source')
      assert.equal(buttonByText(host, 'Save').disabled, true, 'switching WYSIWYG -> Source before edits must not mark draft dirty')

      const editor = host.querySelector('textarea.notes-wysiwyg-source-textarea') as HTMLTextAreaElement | null
      assert.ok(editor !== null)
      await act(async () => {
        setTextareaValue(editor, '# Updated Architecture Idea\n\nEdited body.')
      })
      await act(async () => {
        editor.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }))
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok((host.textContent ?? '').includes('Modified on disk'), '409 conflict shows warning callout')

      await act(async () => {
        buttonByText(host, 'Save').click()
      })
      await flushMacrotask()
      await act(async () => {})
      const saveCalls = harness.logs.actions.filter((a) => a.actionId === 'save')
      assert.equal(saveCalls.length, 2)
      assert.equal(saveCalls[1]!.input['expectedSha256'], 'sha-idea-1')

      // Delete triggers ConfirmDialog danger -> confirming deletes note and returns to stream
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

  test('Dirty-draft guard: ConfirmDialog blocks navigation (note/folder/back) until confirmed while chevron toggle never interrupts editing', TIMEOUT, async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const harness = createHarness({
      locale: 'en',
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/overview.md' })
    try {
      const { host } = mounted
      await act(async () => {
        buttonByText(host, 'Edit').click()
      })
      await waitForProseMirror(host)
      await switchEditorMode(host, 'Source')
      const editor = host.querySelector('textarea.notes-wysiwyg-source-textarea') as HTMLTextAreaElement | null
      assert.ok(editor !== null)
      await act(async () => {
        setTextareaValue(editor, '# Unsaved dirty draft')
      })

      // 1. Clicking sidebar chevron MUST collapse folder without opening ConfirmDialog or interrupting edit
      const inboxChevron = [...host.querySelectorAll('.notes-tree-dir-row')]
        .find((row) => (row.querySelector('.notes-tree-label')?.textContent ?? '') === 'inbox')
        ?.querySelector('.notes-tree-chevron') as HTMLButtonElement | null
      assert.ok(inboxChevron !== null)
      await act(async () => {
        inboxChevron.click()
      })
      assert.equal((host.textContent ?? '').includes('Discard unsaved changes?'), false)
      assert.equal(mounted.getParams()['path'], 'topics/overview.md')
      assert.equal(editor.value, '# Unsaved dirty draft')

      // 2. Clicking another note in sidebar opens dirty-draft ConfirmDialog; cancelling preserves draft
      const linkedRow = [...host.querySelectorAll('.notes-tree-file')].find((el) =>
        (el.textContent ?? '').includes('Linked Guide'),
      ) as HTMLButtonElement | undefined
      assert.ok(linkedRow !== undefined)
      await act(async () => {
        linkedRow.click()
      })
      await act(async () => {})
      assert.ok((host.textContent ?? '').includes('Discard unsaved changes?'))
      assert.equal(mounted.getParams()['path'], 'topics/overview.md', 'navigation must be blocked before confirmation')

      await act(async () => {
        buttonByText(host, 'Keep editing').click()
      })
      await act(async () => {})
      assert.equal((host.textContent ?? '').includes('Discard unsaved changes?'), false)
      assert.equal(mounted.getParams()['path'], 'topics/overview.md')
      assert.equal((host.querySelector('textarea') as HTMLTextAreaElement).value, '# Unsaved dirty draft')

      // 3. Clicking a folder label also triggers ConfirmDialog
      const topicsDirBtn = [...host.querySelectorAll('.notes-tree-dir-btn')].find((el) =>
        (el.textContent ?? '').includes('topics'),
      ) as HTMLButtonElement | undefined
      assert.ok(topicsDirBtn !== undefined)
      await act(async () => {
        topicsDirBtn.click()
      })
      await act(async () => {})
      assert.ok((host.textContent ?? '').includes('Discard unsaved changes?'))
      await act(async () => {
        buttonByText(host, 'Keep editing').click()
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['path'], 'topics/overview.md')

      // 4. Clicking Back triggers ConfirmDialog; confirming discards edits and returns to stream
      await act(async () => {
        (host.querySelector('.notes-reader-back') as HTMLButtonElement).click()
      })
      await act(async () => {})
      assert.ok((host.textContent ?? '').includes('Discard unsaved changes?'))
      await act(async () => {
        buttonByText(host, 'Discard changes').click()
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['path'], undefined, 'confirming discard completes pending back navigation')
      assert.equal(host.querySelectorAll('.notes-card').length, 4)
    } finally {
      mounted.unmount()
    }
  })

  test('Auto-search return & cross-folder search rescue', TIMEOUT, async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const harness = createHarness({
      locale: 'zh-CN',
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
        return {}
      },
    })

    const mounted = await harness.mount({ folder: 'topics', path: 'topics/overview.md' })
    try {
      const { host } = mounted
      const searchInput = host.querySelector('input[type="text"]') as HTMLInputElement | null
      assert.ok(searchInput !== null)

      // While editing, typing search MUST NOT clear selectedPath
      await act(async () => {
        buttonByText(host, '编辑').click()
      })
      await act(async () => {
        setInputValue(searchInput, 'Architecture')
      })
      assert.equal(mounted.getParams()['path'], 'topics/overview.md', 'search input must not close active editor')

      // Exit edit, clear query, then type search while reading -> auto-clears path to stream!
      await act(async () => {
        buttonByText(host, '取消').click()
      })
      await act(async () => {
        setInputValue(searchInput, '')
      })
      await act(async () => {
        setInputValue(searchInput, 'Architecture')
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['path'], undefined, 'typing search while reading must return to card stream')

      // Currently scoped to `topics` (0 matches for Architecture), while All Notes has 1 match!
      assert.equal(host.querySelectorAll('.notes-card').length, 0)
      const rescueBtn = buttonByText(host, '在全部笔记中查看 1 条匹配')
      await act(async () => {
        rescueBtn.click()
      })
      await act(async () => {})

      // Rescue clears `folder` while preserving `query` -> shows the matching card immediately!
      assert.equal(mounted.getParams()['folder'], undefined)
      assert.equal(searchInput.value, 'Architecture')
      assert.equal(host.querySelectorAll('.notes-card').length, 1)
      assert.ok((host.querySelector('.notes-card-title')?.textContent ?? '').includes('Quick Architecture Idea'))
    } finally {
      mounted.unmount()
    }
  })

  test('Narrow mobileNavOpen: defaults to detail, toggles to master, auto-closes on selection', TIMEOUT, async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const harness = createHarness({
      locale: 'zh-CN',
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
        return {}
      },
    })

    const mounted = await harness.mount({})
    try {
      const { host } = mounted
      const md = host.querySelector('.helmx-master-detail') as HTMLElement | null
      assert.ok(md !== null)
      assert.equal(md.getAttribute('data-mobile-pane'), 'detail', 'narrow viewport must open directly on detail stream')

      // Click narrow Folders toggle -> opens master sidebar
      const toggleBtn = host.querySelector('.notes-mobile-nav-toggle') as HTMLButtonElement | null
      assert.ok(toggleBtn !== null)
      await act(async () => {
        toggleBtn.click()
      })
      assert.equal(md.getAttribute('data-mobile-pane'), 'master')
      assert.equal(toggleBtn.getAttribute('aria-pressed'), 'true')

      // Chevron toggle inside sidebar must NOT close mobileNavOpen
      const topicsChevron = [...host.querySelectorAll('.notes-tree-dir-row')]
        .find((row) => (row.querySelector('.notes-tree-label')?.textContent ?? '') === 'topics')
        ?.querySelector('.notes-tree-chevron') as HTMLButtonElement | null
      assert.ok(topicsChevron !== null)
      await act(async () => {
        topicsChevron.click()
      })
      assert.equal(md.getAttribute('data-mobile-pane'), 'master', 'chevron toggle must keep mobile sidebar open')

      // Selecting a folder closes mobileNavOpen back to detail
      const topicsBtn = [...host.querySelectorAll('.notes-tree-dir-btn')].find((el) =>
        (el.textContent ?? '').includes('topics'),
      ) as HTMLButtonElement | undefined
      assert.ok(topicsBtn !== undefined)
      await act(async () => {
        topicsBtn.click()
      })
      await act(async () => {})
      assert.equal(md.getAttribute('data-mobile-pane'), 'detail', 'selecting a folder must close mobile sidebar')

      // Re-open sidebar and select a file -> also auto-closes to detail
      await act(async () => {
        toggleBtn.click()
      })
      assert.equal(md.getAttribute('data-mobile-pane'), 'master')
      const overviewRow = [...host.querySelectorAll('.notes-tree-file')].find((el) =>
        (el.textContent ?? '').includes('Vault Overview'),
      ) as HTMLButtonElement | undefined
      assert.ok(overviewRow !== undefined)
      await act(async () => {
        overviewRow.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(md.getAttribute('data-mobile-pane'), 'detail', 'selecting a file must close mobile sidebar')
      assert.equal(mounted.getParams()['path'], 'topics/overview.md')
    } finally {
      mounted.unmount()
    }
  })

  test('Live meta.rev auto-refresh & split CTA routing: refreshes reader silently while preserving open editor & original sha256', TIMEOUT, async () => {
    const notesConv = makeNotesConv(7, 'notes')
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [notesConv] })

    let serverOverviewBody = '# Vault Overview\n\nInitial server body.'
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

    const mounted = await harness.mount({ path: 'topics/overview.md' })
    try {
      const { host } = mounted

      // Split CTA routes to existing top-level human notes conversation via openScreen
      await act(async () => {
        buttonByText(host, 'Open Notes Assistant').click()
      })
      assert.deepEqual(harness.logs.screens, ['conversation:profile:notes'])
      assert.equal(harness.logs.splitScreens.length, 0)

      // Live meta.rev increment while reading silently refreshes index & open note
      const indexCountBefore = harness.logs.actions.filter((a) => a.actionId === 'index').length
      serverOverviewBody = '# Vault Overview\n\nUpdated silently after assistant turn.'
      setBuiltinClientStub({ docs: { meta: { rev: 2 } }, conversations: [notesConv] })
      await mounted.rerender()
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'index').length, indexCountBefore + 1)
      assert.ok((host.textContent ?? '').includes('Updated silently after assistant turn.'))

      // Entering Edit mode (clean or dirty) MUST skip meta.rev & manual Refresh note refetches
      await act(async () => {
        buttonByText(host, 'Edit').click()
      })
      await waitForProseMirror(host)
      await switchEditorMode(host, 'Source')
      const editor = host.querySelector('textarea.notes-wysiwyg-source-textarea') as HTMLTextAreaElement | null
      assert.ok(editor !== null)
      const readCountBeforeCleanEditRev = harness.logs.actions.filter((a) => a.actionId === 'read').length
      serverOverviewBody = '# Vault Overview\n\nDisk changed while clean editor is open.'
      setBuiltinClientStub({ docs: { meta: { rev: 3 } }, conversations: [notesConv] })
      await mounted.rerender()
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'read').length, readCountBeforeCleanEditRev)

      await act(async () => {
        buttonByText(host, 'Refresh').click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'read').length, readCountBeforeCleanEditRev)
      assert.equal(buttonByText(host, 'Save').disabled, true)

      // Dirty draft preserved across meta.rev increment & saves with original sha256
      await act(async () => {
        setTextareaValue(editor, 'My unsaved local draft text')
      })
      setBuiltinClientStub({ docs: { meta: { rev: 4 } }, conversations: [notesConv] })
      await mounted.rerender()
      assert.equal(editor.value, 'My unsaved local draft text')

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

  test('Open Notes Assistant CTA: ignores derived @notes subagent and helmx-owned sessions', TIMEOUT, async () => {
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
      assert.deepEqual(harness.logs.splitScreens, ['agent:notes'])
    } finally {
      mounted.unmount()
    }
  })

  test('NoteBodySurface renders custom extraFields inside KvGrid card with Badge pills', TIMEOUT, async () => {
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
      modifiedAt: MODIFIED_OVERVIEW_MS,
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

    const mounted = await harness.mount({ path: 'topics/clipping.md' })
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
    assert.ok(html.includes('全部笔记'))
    assert.equal(EMOJI_RE.test(html), false)
  })

  test('WYSIWYG editor integration: inline frontmatter title Input, single rawRecord preview, Mod+S single-fire save preserving extraFields & rawRecord, and unclosed YAML guard', TIMEOUT, async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const richContent = [
      '---',
      'title: "Quick Architecture Idea"',
      'tags: ["arch", "helmx"]',
      'source: "https://helmx.dev/design"',
      '---',
      '',
      'Separate mechanism from policy cleanly.',
      '',
      '---',
      '',
      '### 原始记录',
      '',
      'Original spoken ramble verbatim.',
    ].join('\n')
    const noteStore: Record<string, typeof SAMPLE_NOTES[string]> = {
      ...structuredClone(SAMPLE_NOTES),
      'inbox/2026-04/20260412-1030-idea.md': {
        ...SAMPLE_NOTES['inbox/2026-04/20260412-1030-idea.md']!,
        content: richContent,
        extraFields: [{ key: 'source', value: 'https://helmx.dev/design' }],
      },
    }

    const harness = createHarness({
      locale: 'en',
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') {
          const p = String(input['path'] ?? '')
          return structuredClone(noteStore[p])
        }
        if (actionId === 'save') {
          const p = String(input['path'] ?? '')
          const content = String(input['content'] ?? '')
          noteStore[p] = {
            ...noteStore[p]!,
            content,
            title: 'Refined Architecture Idea',
            sha256: 'sha-idea-saved',
          }
          return { path: p, sha256: 'sha-idea-saved', modifiedAt: MODIFIED_IDEA_MS + 1000, size: content.length }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'inbox/2026-04/20260412-1030-idea.md' })
    try {
      const { host } = mounted
      await act(async () => {
        buttonByText(host, 'Edit').click()
      })
      const pm = await waitForProseMirror(host)
      assert.equal(EMOJI_RE.test(host.textContent ?? ''), false, 'WYSIWYG editor must render zero Emoji')
      assert.equal(buttonByText(host, 'Save').disabled, true, 'initial WYSIWYG mount must not be dirty')

      // `### 原始记录` must be rendered ONLY ONCE (by NoteWysiwygEditor, never duplicated by NoteBodySurface)
      assert.equal(host.querySelectorAll('.notes-raw-record-toggle').length, 0, 'reading rawRecord toggle must not mount while editing')
      assert.equal(host.querySelectorAll('.notes-wysiwyg-raw-toggle').length, 1, 'WYSIWYG rawRecord toggle must mount once')
      assert.equal((host.textContent ?? '').includes('Original spoken ramble verbatim.'), false, 'rawRecord preview starts collapsed')
      await act(async () => {
        ;(host.querySelector('.notes-wysiwyg-raw-toggle') as HTMLButtonElement).click()
      })
      assert.ok((host.textContent ?? '').includes('Original spoken ramble verbatim.'))

      // Switching WYSIWYG -> Source -> WYSIWYG before any edit preserves exact original content with zero false-dirty
      await switchEditorMode(host, 'Source')
      const sourceTextarea = host.querySelector('textarea.notes-wysiwyg-source-textarea') as HTMLTextAreaElement | null
      assert.ok(sourceTextarea !== null)
      assert.equal(sourceTextarea.value, richContent)
      assert.equal(buttonByText(host, 'Save').disabled, true, 'zero-edit mode switch must keep isDirty false')

      // Unclosed YAML frontmatter in Source mode blocks switching back to WYSIWYG with warning Callout
      await act(async () => {
        setTextareaValue(sourceTextarea, '---\ntitle: "Broken YAML\n\nBody text')
      })
      await switchEditorMode(host, 'WYSIWYG')
      assert.ok(host.querySelector('textarea.notes-wysiwyg-source-textarea') !== null, 'unclosed YAML must stay in Source mode')
      assert.ok((host.textContent ?? '').includes('Unclosed YAML frontmatter'), 'unclosed YAML must render warning Callout')

      // Restoring valid content clears warning and allows switching back to WYSIWYG cleanly
      await act(async () => {
        setTextareaValue(sourceTextarea, richContent)
      })
      assert.equal((host.textContent ?? '').includes('Unclosed YAML frontmatter'), false, 'closing YAML clears warning Callout')
      await switchEditorMode(host, 'WYSIWYG')
      const pmRestored = await waitForProseMirror(host)
      assert.equal(buttonByText(host, 'Save').disabled, true)

      // Formatting toolbar Bold button mutates body in WYSIWYG mode & highlights active state
      const boldBtn = host.querySelector('button[aria-label="Bold"]') as HTMLButtonElement | null
      assert.ok(boldBtn !== null, 'WYSIWYG toolbar must render Bold IconButton')
      await act(async () => {
        boldBtn.click()
      })
      assert.equal(boldBtn.getAttribute('aria-pressed'), 'true', 'Bold button reflects active selection state')
      assert.equal(buttonByText(host, 'Save').disabled, false, 'toolbar formatting marks draft dirty')

      // Inline frontmatter title <Input> updates saved title while preserving custom extraFields & ### 原始记录
      const titleInput = host.querySelector('input.notes-wysiwyg-title-input') as HTMLInputElement | null
      assert.ok(titleInput !== null, 'note with frontmatter title must render inline title Input')
      assert.equal(titleInput.value, 'Quick Architecture Idea')
      await act(async () => {
        setInputValue(titleInput, 'Refined Architecture Idea')
      })
      assert.equal(buttonByText(host, 'Save').disabled, false, 'editing inline title Input marks note dirty')

      // Defense-in-depth: a bubbling Mod+S event already handled (defaultPrevented) by child must NOT trigger root save
      await act(async () => {
        const preHandled = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true })
        preHandled.preventDefault()
        titleInput.dispatchEvent(preHandled)
      })
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'save').length, 0)

      // Mod+S inside ProseMirror must invoke `save` ONCE (no duplicate bubbling call)
      await act(async () => {
        pmRestored.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }))
      })
      await flushMacrotask()
      await act(async () => {})

      const saveCalls = harness.logs.actions.filter((a) => a.actionId === 'save')
      assert.equal(saveCalls.length, 1, 'Mod+S inside ProseMirror must trigger save exactly once')
      const savedContent = String(saveCalls[0]!.input['content'] ?? '')
      assert.ok(savedContent.includes('title: "Refined Architecture Idea"'), 'frontmatter title must be updated')
      assert.ok(savedContent.includes('source: "https://helmx.dev/design"'), 'custom extraFields must be preserved verbatim')
      assert.ok(savedContent.includes('tags: ["arch", "helmx"]'), 'tags line must be preserved verbatim')
      assert.ok(savedContent.includes('**Separate mechanism from policy cleanly.**'), 'toolbar bold mutation must be saved in body')
      assert.ok(savedContent.endsWith('---\n\n### 原始记录\n\nOriginal spoken ramble verbatim.'), 'trailing rawRecord must be preserved verbatim')
      assert.ok(pm !== null)
    } finally {
      mounted.unmount()
    }
  })

  test('WYSIWYG Mod+Click link navigation: plain click edits text without navigating, Mod+Click navigates and respects dirty-draft ConfirmDialog', TIMEOUT, async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const harness = createHarness({
      locale: 'en',
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/overview.md' })
    try {
      const { host } = mounted
      await act(async () => {
        buttonByText(host, 'Edit').click()
      })
      const pm = await waitForProseMirror(host)
      const linkInPm = [...pm.querySelectorAll('a')].find((a) => a.getAttribute('href') === './linked.md')
      assert.ok(linkInPm !== undefined, 'ProseMirror must render relative link ./linked.md')

      // 1. Plain click without Mod key must NOT navigate away from editor
      await act(async () => {
        linkInPm.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['path'], 'topics/overview.md', 'plain click inside WYSIWYG link must not navigate')

      // 2. Make draft dirty via toolbar Bold command or Source edit, then Mod+Click -> guarded by ConfirmDialog!
      await switchEditorMode(host, 'Source')
      const textarea = host.querySelector('textarea.notes-wysiwyg-source-textarea') as HTMLTextAreaElement
      await act(async () => {
        setTextareaValue(textarea, '# Vault Overview\n\nModified draft with [Linked Guide](./linked.md).')
      })
      await switchEditorMode(host, 'WYSIWYG')
      const pmDirty = await waitForProseMirror(host)
      const dirtyLink = [...pmDirty.querySelectorAll('a')].find((a) => a.getAttribute('href') === './linked.md')
      assert.ok(dirtyLink !== undefined)

      await act(async () => {
        dirtyLink.dispatchEvent(new MouseEvent('click', { ctrlKey: true, bubbles: true, cancelable: true }))
      })
      await act(async () => {})
      assert.ok((host.textContent ?? '').includes('Discard unsaved changes?'), 'Mod+Click while dirty must open ConfirmDialog')
      assert.equal(mounted.getParams()['path'], 'topics/overview.md', 'dirty navigation blocked until confirmed')

      await act(async () => {
        buttonByText(host, 'Discard changes').click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(mounted.getParams()['path'], 'topics/linked.md', 'confirming discard navigates to linked note')
      assert.equal(harness.logs.paramUpdates.at(-1)?.push, true, 'Mod+Click relative .md link pushes history')
    } finally {
      mounted.unmount()
    }
  })

  test('WYSIWYG graceful fallback: loader failure displays warning Callout and falls back to working Source Textarea', TIMEOUT, async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const failingLoader: TestEditorLoader = {
      load: async () => {
        throw new Error('Milkdown chunk load failed')
      },
      reset: () => {},
    }
    const noteStore = structuredClone(SAMPLE_NOTES)
    const harness = createHarness({
      locale: 'en',
      editorLoader: failingLoader,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(noteStore[String(input['path'] ?? '')])
        if (actionId === 'save') {
          const p = String(input['path'] ?? '')
          const content = String(input['content'] ?? '')
          noteStore[p] = { ...noteStore[p]!, content, body: content, sha256: 'sha-fallback-2' }
          return { path: p, sha256: 'sha-fallback-2', modifiedAt: MODIFIED_OVERVIEW_MS + 1000, size: content.length }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/overview.md' })
    try {
      const { host } = mounted
      await act(async () => {
        buttonByText(host, 'Edit').click()
      })
      await flushMacrotask()
      await act(async () => {})

      assert.ok((host.textContent ?? '').includes('Switched to Source mode'), 'loader failure must render fallback warning Callout')
      assert.ok((host.textContent ?? '').includes('Milkdown chunk load failed'), 'fallback Callout must display diagnostic message')

      const fallbackTextarea = host.querySelector('textarea.notes-wysiwyg-source-textarea') as HTMLTextAreaElement | null
      assert.ok(fallbackTextarea !== null, 'must automatically fall back to Source Textarea')
      assert.equal(fallbackTextarea.value, SAMPLE_NOTES['topics/overview.md']!.content)

      await act(async () => {
        setTextareaValue(fallbackTextarea, '# Fallback Edited Overview\n\nSaved cleanly from fallback source mode.')
      })
      await act(async () => {
        fallbackTextarea.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }))
      })
      await flushMacrotask()
      await act(async () => {})

      const saveCalls = harness.logs.actions.filter((a) => a.actionId === 'save')
      assert.equal(saveCalls.length, 1, 'Cmd/Ctrl+S in fallback Source mode must save cleanly')
      assert.equal(saveCalls[0]!.input['content'], '# Fallback Edited Overview\n\nSaved cleanly from fallback source mode.')
    } finally {
      mounted.unmount()
    }
  })

  test('Real Headless Milkdown createWysiwygEditor in happy-dom: initializes with onSelectionChange without crashing and survives StrictMode abort-then-remount race on shared container', TIMEOUT, async () => {
    const runtimeMod = (await importBuiltinClientModule(
      'builtin:notes',
      'markdown-wysiwyg-runtime.ts',
    )) as {
      createWysiwygEditor: (opts: TestWysiwygOptions) => Promise<{
        toggleHeading: (level: 1 | 2 | 3) => void
        toggleBold: () => void
        getActiveState: () => TestWysiwygActiveState
        getMarkdown: () => string
        destroy: () => void
      }>
    }

    const container = document.createElement('div')
    document.body.appendChild(container)
    try {
      const userChanges1: string[] = []
      const selectionStates1: TestWysiwygActiveState[] = []
      const abort1 = new AbortController()

      const userChanges2: string[] = []
      const selectionStates2: TestWysiwygActiveState[] = []
      const abort2 = new AbortController()

      // Simulate React StrictMode / rapid remount: start instance 1, abort it mid-flight, and
      // immediately mount instance 2 into the exact same host container.
      const p1 = runtimeMod.createWysiwygEditor({
        container,
        initialMarkdown: '# First Aborted\n\nStale body.',
        signal: abort1.signal,
        onUserMarkdownChange: (md) => userChanges1.push(md),
        onSelectionChange: (st) => selectionStates1.push(st),
      })
      abort1.abort()

      const p2 = runtimeMod.createWysiwygEditor({
        container,
        initialMarkdown: '# Vault Overview\n\nSee [Linked Guide](./linked.md) and **bold** text.',
        signal: abort2.signal,
        onUserMarkdownChange: (md) => userChanges2.push(md),
        onSelectionChange: (st) => selectionStates2.push(st),
      })

      const [inst1, inst2] = await Promise.all([p1, p2])
      try {
        // Instance 1 cleanup must NOT wipe out instance 2's live ProseMirror DOM!
        assert.equal(container.querySelectorAll('.notes-wysiwyg-mount').length, 1, 'only live instance wrapper must remain')
        const pm = container.querySelector('.ProseMirror') as HTMLElement | null
        assert.ok(pm !== null, 'second instance .ProseMirror must stay mounted in container')
        assert.ok((pm.textContent ?? '').includes('Vault Overview'), 'live ProseMirror renders second instance markdown')
        assert.equal(userChanges1.length, 0, 'aborted instance must never emit user changes')
        assert.equal(userChanges2.length, 0, 'initial Milkdown hydration must never emit false-dirty user changes')
        assert.ok(selectionStates2.length >= 1, 'real Milkdown must emit initial onSelectionChange cleanly')

        // Real imperative Milkdown command mutates ProseMirror doc and fires onUserMarkdownChange
        inst2.toggleHeading(2)
        assert.equal(inst2.getActiveState().headingLevel, 2)
        assert.ok(userChanges2.length >= 1, 'imperative command after hydration emits onUserMarkdownChange')
        assert.ok(inst2.getMarkdown().includes('## Vault Overview'))
      } finally {
        inst1.destroy()
        inst2.destroy()
      }

      assert.equal(container.querySelectorAll('.notes-wysiwyg-mount').length, 0, 'destroy removes per-instance mount wrapper cleanly')
    } finally {
      container.remove()
    }
  })
})
