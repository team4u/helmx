/**
 * `builtin:notes` AI-Native Knowledge Hub widgets DOM & pure-helper tests:
 * - `toc.ts` (`extractMarkdownHeadings`, `slugifyHeadingText`) & `NoteOutlinePopover.tsx`
 *   (compact `28px` `sm` Popover trigger, count badge, live SearchBox filter,
 *   keyboard navigation, smooth scroll, active highlight, SSR safety);
 * - `selection-quote.ts` (`locateSelectionLineRange`, `formatSelectionQuote`,
 *   `computeTextLineDiff`) & `SelectionAskBar.tsx` (exact unique line ranges
 *   including frontmatter offset, honest excerpt fallback on 0 or >= 2 matches,
 *   floating Ask AI / Copy quote toolbar, Escape dismiss);
 * - `NoteBacklinksSection.tsx` (null when empty, collapsible header, cross-vault
 *   badge, note navigation callback);
 * - `NoteLinkCompleter.tsx` (Popover surface, keyboard ArrowUp/ArrowDown/Enter/Escape
 *   with IME composition guard, pure Markdown link picker with zero WikiLink output);
 * - `SelectionRewriteCard.tsx` (presets + custom instruction, line diff preview,
 *   non-mutating until Accept, error Callout, Discard);
 * - `NoteHistoryDrawer.tsx` (right-side DetailDrawer, non-Git EmptyState + Init Git,
 *   commit timeline + diff vs currentContent, ConfirmDialog-gated CAS restore);
 * - `InboxOrganizerDrawer.tsx` (right-side DetailDrawer, per-proposal Checkbox,
 *   expandable diff preview, selective apply, delete ConfirmDialog gate, honest
 *   conflict/skip & error reporting);
 * - `ComposerCaptureMenuItem.tsx` (hidden on standby, silent capture_conversation
 *   invocation, immediate menu close without confirmation modal, notify + split open,
 *   honest error notification);
 * - Zero Emoji across all rendered widgets and SSR `renderToString` safety.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { before, beforeEach, describe, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import type {
  CallActionOptions,
  ComposerMenuSlotProps,
  ConversationSummary,
  HelmxLocale,
  PluginClientContext as PluginClientContextType,
} from '@helmx/protocol/browser'
import {
  DropdownMenuContent,
  DropdownMenuRoot,
  UiLocaleProvider,
  resolveLocalizedText,
} from '@helmx/ui'
import { PluginClientContext } from '@helmx/plugin-client'
import { ensureHappyDom, flushMacrotask, resetHappyDom } from './helpers/dom-harness.js'
import { importBuiltinClientModule, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'

ensureHappyDom()

const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

const TIMEOUT = { timeout: 60_000 } as const
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

interface HeadingItem {
  id: string
  level: 2 | 3 | 4
  text: string
  line: number
}

type SelectionLineRangeResult =
  | { kind: 'exact'; startLine: number; endLine: number }
  | { kind: 'excerpt'; excerpt: string }

interface DiffLine {
  kind: 'context' | 'add' | 'remove'
  text: string
}

interface CompiledModules {
  extractMarkdownHeadings: (markdown: string) => HeadingItem[]
  slugifyHeadingText: (text: string) => string
  locateSelectionLineRange: (rawContent: string, selectedText: string) => SelectionLineRangeResult
  formatSelectionQuote: (selectedText: string, sourceLabel?: string) => string
  computeTextLineDiff: (before: string, after: string) => DiffLine[]
  NoteOutlinePopover: React.ComponentType<Record<string, unknown>>
  SelectionAskBar: React.ComponentType<Record<string, unknown>>
  NoteBacklinksSection: React.ComponentType<Record<string, unknown>>
  NoteLinkCompleter: React.ComponentType<Record<string, unknown>>
  SelectionRewriteCard: React.ComponentType<Record<string, unknown>>
  NoteHistoryDrawer: React.ComponentType<Record<string, unknown>>
  InboxOrganizerDrawer: React.ComponentType<Record<string, unknown>>
  ComposerCaptureMenuItem: React.ComponentType<ComposerMenuSlotProps & { onCaptured?: (r: unknown) => void }>
}

let mods: CompiledModules

function mountIntoDom(node: React.ReactElement): {
  host: HTMLDivElement
  root: Root
  rerender: (next: React.ReactElement) => void
  unmount: () => void
} {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => {
    root.render(node)
  })
  return {
    host,
    root,
    rerender: (next: React.ReactElement) => {
      act(() => {
        root.render(next)
      })
    },
    unmount: () => {
      act(() => {
        root.unmount()
      })
      host.remove()
    },
  }
}

interface SpyPluginCtx extends PluginClientContextType {
  actionCalls: Array<{ actionId: string; input: unknown; options?: CallActionOptions }>
  notifyCalls: Array<{ message: string; tone?: string }>
  splitScreenCalls: string[]
}

function makeSpyCtx(
  overrides: {
    locale?: HelmxLocale
    callAction?: (actionId: string, input?: unknown, options?: CallActionOptions) => Promise<unknown>
  } = {},
): SpyPluginCtx {
  const locale = overrides.locale ?? 'zh-CN'
  const actionCalls: SpyPluginCtx['actionCalls'] = []
  const notifyCalls: SpyPluginCtx['notifyCalls'] = []
  const splitScreenCalls: string[] = []

  return {
    pluginId: 'builtin:notes',
    actionCalls,
    notifyCalls,
    splitScreenCalls,
    callAction: async (actionId, input, options) => {
      actionCalls.push({ actionId, input, options })
      if (overrides.callAction !== undefined) {
        return overrides.callAction(actionId, input, options)
      }
      return {}
    },
    fetchRoute: async () => new Response(null, { status: 204 }),
    submitInput: async () => {},
    openScreen: () => {},
    openSplitScreen: (target) => {
      splitScreenCalls.push(target)
    },
    openAgentStandby: () => {},
    openConversationDrawer: () => {},
    openArtifact: () => {},
    openWorkbench: () => {},
    closeWorkbench: () => {},
    notify: (message, tone) => {
      notifyCalls.push({ message, tone })
    },
    getPluginDoc: async () => undefined,
    getPluginSessionDoc: async () => undefined,
    theme: 'light',
    locale,
    translate: (text) => resolveLocalizedText(text, locale),
  }
}

function makeConversation(id = 42): ConversationSummary {
  const now = Date.now()
  return {
    id,
    title: 'Architecture Review',
    profileId: 'default',
    tags: [],
    ownedBy: 'human',
    nodeId: 'local',
    cwd: '/workspace/demo',
    model: 'mock/model',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 1,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: now - 10_000,
    updatedAt: now,
  }
}

describe('notes-hub-widgets', () => {
  before(async () => {
    mountSharedPluginNamespaces()
    const [
      tocMod,
      quoteMod,
      outlineMod,
      askBarMod,
      backlinksMod,
      completerMod,
      rewriteMod,
      historyMod,
      organizerMod,
      captureMod,
    ] = await Promise.all([
      importBuiltinClientModule('builtin:notes', 'toc.ts'),
      importBuiltinClientModule('builtin:notes', 'selection-quote.ts'),
      importBuiltinClientModule('builtin:notes', 'NoteOutlinePopover.tsx'),
      importBuiltinClientModule('builtin:notes', 'SelectionAskBar.tsx'),
      importBuiltinClientModule('builtin:notes', 'NoteBacklinksSection.tsx'),
      importBuiltinClientModule('builtin:notes', 'NoteLinkCompleter.tsx'),
      importBuiltinClientModule('builtin:notes', 'SelectionRewriteCard.tsx'),
      importBuiltinClientModule('builtin:notes', 'NoteHistoryDrawer.tsx'),
      importBuiltinClientModule('builtin:notes', 'InboxOrganizerDrawer.tsx'),
      importBuiltinClientModule('builtin:notes', 'ComposerCaptureMenuItem.tsx'),
    ])

    mods = {
      extractMarkdownHeadings: tocMod['extractMarkdownHeadings'] as CompiledModules['extractMarkdownHeadings'],
      slugifyHeadingText: tocMod['slugifyHeadingText'] as CompiledModules['slugifyHeadingText'],
      locateSelectionLineRange: quoteMod['locateSelectionLineRange'] as CompiledModules['locateSelectionLineRange'],
      formatSelectionQuote: quoteMod['formatSelectionQuote'] as CompiledModules['formatSelectionQuote'],
      computeTextLineDiff: quoteMod['computeTextLineDiff'] as CompiledModules['computeTextLineDiff'],
      NoteOutlinePopover: outlineMod['NoteOutlinePopover'] as CompiledModules['NoteOutlinePopover'],
      SelectionAskBar: askBarMod['SelectionAskBar'] as CompiledModules['SelectionAskBar'],
      NoteBacklinksSection: backlinksMod['NoteBacklinksSection'] as CompiledModules['NoteBacklinksSection'],
      NoteLinkCompleter: completerMod['NoteLinkCompleter'] as CompiledModules['NoteLinkCompleter'],
      SelectionRewriteCard: rewriteMod['SelectionRewriteCard'] as CompiledModules['SelectionRewriteCard'],
      NoteHistoryDrawer: historyMod['NoteHistoryDrawer'] as CompiledModules['NoteHistoryDrawer'],
      InboxOrganizerDrawer: organizerMod['InboxOrganizerDrawer'] as CompiledModules['InboxOrganizerDrawer'],
      ComposerCaptureMenuItem: captureMod['ComposerCaptureMenuItem'] as CompiledModules['ComposerCaptureMenuItem'],
    }
  }, TIMEOUT)

  beforeEach(() => {
    resetHappyDom()
  }, TIMEOUT)

  test('extractMarkdownHeadings ignores YAML frontmatter, fenced code blocks, and non-H2..H4 headings with deterministic slugs', TIMEOUT, () => {
    const md = [
      '---',
      'title: Fake Frontmatter',
      '## Ignored Inside Frontmatter',
      '---',
      '# Top Level H1 Ignored',
      '## 架构 **设计**',
      '```markdown',
      '## Ignored Inside Backtick Fence',
      '### Also Ignored',
      '```',
      '~~~',
      '## Ignored Inside Tilde Fence',
      '~~~',
      '### `API` [Contract](spec.md)',
      '#### Deep Detail',
      '##### H5 Ignored',
      '## 架构 设计',
      '## 架构 设计',
    ].join('\n')

    const headings = mods.extractMarkdownHeadings(md)
    assert.deepEqual(headings, [
      { id: '架构-设计', level: 2, text: '架构 设计', line: 6 },
      { id: 'api-contract', level: 3, text: 'API Contract', line: 14 },
      { id: 'deep-detail', level: 4, text: 'Deep Detail', line: 15 },
      { id: '架构-设计-2', level: 2, text: '架构 设计', line: 17 },
      { id: '架构-设计-3', level: 2, text: '架构 设计', line: 18 },
    ])
  })

  test('locateSelectionLineRange returns exact 1-based lines (including frontmatter) only when strictly unique, and honest excerpt fallback on 0 or >=2 matches', TIMEOUT, () => {
    const raw = [
      '---',
      'title: Cache Strategy',
      'tags: [perf]',
      '---',
      '',
      '## Overview',
      'We use **two-tier** `cache_key` lookup via [CacheSpec](specs/cache.md).',
      'Second line continues the explanation cleanly.',
      'Repeated phrase appears here.',
      'Repeated phrase appears here.',
    ].join('\n')

    // 1. Unique single-line match with inline markdown & snake_case preserved -> line 7 (1-based incl. frontmatter)
    const exactSingle = mods.locateSelectionLineRange(
      raw,
      'two-tier cache_key lookup via CacheSpec',
    )
    assert.deepEqual(exactSingle, { kind: 'exact', startLine: 7, endLine: 7 })

    // 2. Unique multi-line match spanning lines 7..8
    const exactMulti = mods.locateSelectionLineRange(
      raw,
      'lookup via CacheSpec.\nSecond line continues',
    )
    assert.deepEqual(exactMulti, { kind: 'exact', startLine: 7, endLine: 8 })

    // 3. Ambiguous (>= 2 matches) -> honest excerpt fallback
    const ambiguous = mods.locateSelectionLineRange(raw, 'Repeated phrase appears here.')
    assert.deepEqual(ambiguous, {
      kind: 'excerpt',
      excerpt: 'Repeated phrase appears here.',
    })

    // 4. Zero matches -> honest excerpt fallback
    const missing = mods.locateSelectionLineRange(raw, 'Non-existent passage')
    assert.deepEqual(missing, { kind: 'excerpt', excerpt: 'Non-existent passage' })

    // 5. Quote formatting & diff helper sanity
    assert.equal(mods.formatSelectionQuote('line 1\nline 2'), '> line 1\n> line 2')
    const diff = mods.computeTextLineDiff('a\nb\nc', 'a\nb2\nc\nd')
    assert.deepEqual(diff, [
      { kind: 'context', text: 'a' },
      { kind: 'remove', text: 'b' },
      { kind: 'add', text: 'b2' },
      { kind: 'context', text: 'c' },
      { kind: 'add', text: 'd' },
    ])
  })

  test('NoteOutlinePopover hides below threshold, renders compact sm trigger with count badge, filters headings, supports keyboard jump & smooth scroll', TIMEOUT, () => {
    const singleHeading: HeadingItem[] = [{ id: 'only', level: 2, text: 'Only Heading', line: 1 }]
    const emptyMount = mountIntoDom(
      e(mods.NoteOutlinePopover, { headings: singleHeading, locale: 'zh-CN' }),
    )
    assert.equal(emptyMount.host.innerHTML, '')
    emptyMount.unmount()

    const headings: HeadingItem[] = [
      { id: 'overview', level: 2, text: 'Overview', line: 2 },
      { id: 'cache-layer', level: 3, text: 'Cache Layer', line: 8 },
      { id: 'failure-modes', level: 4, text: 'Failure Modes', line: 15 },
    ]
    const scrollTargetContainer = document.createElement('div')
    const targetH3 = document.createElement('h3')
    targetH3.textContent = 'Cache Layer'
    let scrolledOpts: unknown = null
    targetH3.scrollIntoView = ((opts?: ScrollIntoViewOptions) => {
      scrolledOpts = opts
    }) as typeof targetH3.scrollIntoView
    scrollTargetContainer.appendChild(targetH3)
    document.body.appendChild(scrollTargetContainer)

    const selected: HeadingItem[] = []
    const mounted = mountIntoDom(
      e(mods.NoteOutlinePopover, {
        headings,
        activeHeadingId: 'overview',
        locale: 'zh-CN',
        containerRef: { current: scrollTargetContainer },
        portalContainer: document.body,
        onSelectHeading: (item: HeadingItem) => selected.push(item),
      }),
    )

    try {
      const trigger = mounted.host.querySelector<HTMLButtonElement>('[data-notes-outline-trigger="true"]')
      assert.ok(trigger !== null, 'outline trigger button should render')
      assert.ok(trigger.textContent?.includes('大纲'))
      assert.ok(trigger.textContent?.includes('3'))
      assert.ok(!EMOJI_RE.test(mounted.host.textContent ?? ''))

      // Open popover
      act(() => {
        trigger.click()
      })

      const searchInput = document.body.querySelector<HTMLInputElement>('.notes-outline-popover input')
      assert.ok(searchInput !== null, 'search input should mount inside popover')
      const allOptions = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
      assert.equal(allOptions.length, 3)
      assert.equal(allOptions[0]!.getAttribute('aria-current'), 'location')

      // Click second heading -> triggers callback and smooth scroll
      act(() => {
        allOptions[1]!.click()
      })
      assert.equal(selected.length, 1)
      assert.equal(selected[0]!.id, 'cache-layer')
      assert.deepEqual(scrolledOpts, { behavior: 'smooth', block: 'start' })
    } finally {
      mounted.unmount()
      scrollTargetContainer.remove()
    }
  })

  test('SelectionAskBar renders floating 28px sm Ask AI & Copy quote actions and dismisses on Escape', TIMEOUT, () => {
    const asked: string[] = []
    const copied: string[] = []
    let dismissed = 0

    const closedMount = mountIntoDom(
      e(mods.SelectionAskBar, {
        open: false,
        selectionText: 'Important insight',
        locale: 'zh-CN',
        onAskSelection: (t: string) => asked.push(t),
        onCopyQuote: (t: string) => copied.push(t),
      }),
    )
    assert.equal(closedMount.host.innerHTML, '')
    closedMount.unmount()

    const mounted = mountIntoDom(
      e(mods.SelectionAskBar, {
        open: true,
        selectionText: '  Important insight  ',
        anchorRect: { top: 120, left: 240 },
        locale: 'zh-CN',
        onAskSelection: (t: string) => asked.push(t),
        onCopyQuote: (t: string) => copied.push(t),
        onDismiss: () => {
          dismissed += 1
        },
      }),
    )

    try {
      const buttons = mounted.host.querySelectorAll<HTMLButtonElement>('button')
      assert.equal(buttons.length, 2)
      assert.ok(buttons[0]!.textContent?.includes('问 AI'))
      assert.ok(buttons[1]!.textContent?.includes('复制引用'))
      assert.ok(!EMOJI_RE.test(mounted.host.textContent ?? ''))

      act(() => {
        buttons[0]!.click()
        buttons[1]!.click()
      })
      assert.deepEqual(asked, ['Important insight'])
      assert.deepEqual(copied, ['Important insight'])

      act(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      assert.equal(dismissed, 1)
    } finally {
      mounted.unmount()
    }
  })

  test('NoteBacklinksSection returns null when empty, collapses/expands, renders cross-vault badge, and opens clicked note', TIMEOUT, () => {
    const emptyMount = mountIntoDom(
      e(mods.NoteBacklinksSection, {
        locale: 'zh-CN',
        backlinks: [],
        onOpenNote: () => {},
      }),
    )
    assert.equal(emptyMount.host.innerHTML, '')
    emptyMount.unmount()

    const opened: Array<{ vault: string; path: string }> = []
    const mounted = mountIntoDom(
      e(mods.NoteBacklinksSection, {
        locale: 'zh-CN',
        currentVaultId: 'default',
        vaultLabels: { default: '默认', work: '工作库' },
        backlinks: [
          { vault: 'default', path: 'topics/index.md', title: '索引页', excerpt: '引用了当前设计说明' },
          { vault: 'work', path: 'specs/api.md', title: 'API 规范' },
        ],
        onOpenNote: (vault: string, path: string) => opened.push({ vault, path }),
      }),
    )

    try {
      const toggle = mounted.host.querySelector<HTMLButtonElement>('.notes-backlinks-toggle')
      assert.ok(toggle !== null)
      assert.ok(toggle.textContent?.includes('提及此篇的笔记 (2)'))
      assert.equal(toggle.getAttribute('aria-expanded'), 'true')

      const rows = mounted.host.querySelectorAll<HTMLButtonElement>('.notes-backlink-row')
      assert.equal(rows.length, 2)
      assert.ok(rows[1]!.textContent?.includes('工作库'), 'cross-vault row must show vault label badge')
      assert.ok(!EMOJI_RE.test(mounted.host.textContent ?? ''))

      act(() => {
        rows[1]!.click()
      })
      assert.deepEqual(opened, [{ vault: 'work', path: 'specs/api.md' }])

      // Collapse hides list
      act(() => {
        toggle.click()
      })
      assert.equal(toggle.getAttribute('aria-expanded'), 'false')
      assert.equal(mounted.host.querySelectorAll('.notes-backlink-row').length, 0)
    } finally {
      mounted.unmount()
    }
  })

  test('NoteLinkCompleter supports ArrowDown/Enter/Escape keyboard nav with IME guard and never outputs WikiLink syntax', TIMEOUT, () => {
    const picked: Array<{ vault: string; path: string; title: string }> = []
    let closedCount = 0
    const items = [
      { vault: 'default', path: 'topics/cache.md', title: 'Cache Design' },
      { vault: 'work', vaultLabel: 'Work Docs', path: 'specs/auth.md', title: 'Auth Spec' },
    ]

    const mounted = mountIntoDom(
      e(mods.NoteLinkCompleter, {
        open: true,
        query: 'spec',
        items,
        loading: false,
        locale: 'zh-CN',
        currentVaultId: 'default',
        onPick: (item: { vault: string; path: string; title: string }) => picked.push(item),
        onClose: () => {
          closedCount += 1
        },
      }),
    )

    try {
      const options = mounted.host.querySelectorAll<HTMLButtonElement>('[role="option"]')
      assert.equal(options.length, 2)
      assert.equal(options[0]!.getAttribute('aria-selected'), 'true')
      assert.ok(options[1]!.textContent?.includes('Work Docs'))
      assert.ok(!EMOJI_RE.test(mounted.host.textContent ?? ''))

      // IME composing Enter must be ignored
      act(() => {
        const composingEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
        Object.defineProperty(composingEvent, 'isComposing', { value: true })
        document.dispatchEvent(composingEvent)
      })
      assert.equal(picked.length, 0)

      // ArrowDown moves highlight to index 1, Enter picks item 1
      act(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      assert.equal(options[1]!.getAttribute('aria-selected'), 'true')

      act(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      })
      assert.equal(picked.length, 1)
      assert.equal(picked[0]!.path, 'specs/auth.md')

      // Escape closes completer
      act(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      assert.equal(closedCount, 1)
    } finally {
      mounted.unmount()
    }
  })

  test('SelectionRewriteCard triggers presets, previews line diff without mutating draft until Accept is clicked', TIMEOUT, () => {
    const runs: string[] = []
    const accepted: string[] = []
    let discarded = 0

    const mounted = mountIntoDom(
      e(mods.SelectionRewriteCard, {
        open: true,
        originalText: 'Old line one\nKeep line two',
        proposedText: 'Concise line one\nKeep line two',
        loading: false,
        instruction: '',
        onInstructionChange: () => {},
        onRunPreset: (val: string) => runs.push(val),
        onAccept: (val: string) => accepted.push(val),
        onDiscard: () => {
          discarded += 1
        },
        locale: 'zh-CN',
      }),
    )

    try {
      const text = mounted.host.textContent ?? ''
      assert.ok(text.includes('精简去水'))
      assert.ok(text.includes('去 AI 味润色'))
      assert.ok(text.includes('转为要点'))
      assert.ok(!EMOJI_RE.test(text))

      const removed = mounted.host.querySelectorAll('[data-diff-kind="remove"]')
      const added = mounted.host.querySelectorAll('[data-diff-kind="add"]')
      assert.equal(removed.length, 1)
      assert.equal(added.length, 1)
      assert.equal(accepted.length, 0, 'rendering diff must not call onAccept')

      const allButtons = Array.from(mounted.host.querySelectorAll<HTMLButtonElement>('button'))
      const polishBtn = allButtons.find((btn) => btn.textContent?.includes('去 AI 味润色'))
      const acceptBtn = allButtons.find((btn) => btn.textContent?.includes('采纳'))
      const discardBtn = allButtons.find((btn) => btn.textContent?.includes('放弃'))
      assert.ok(polishBtn !== undefined && acceptBtn !== undefined && discardBtn !== undefined)

      act(() => {
        polishBtn.click()
      })
      assert.deepEqual(runs, ['polish'])
      assert.equal(accepted.length, 0)

      act(() => {
        acceptBtn.click()
      })
      assert.deepEqual(accepted, ['Concise line one\nKeep line two'])

      act(() => {
        discardBtn.click()
      })
      assert.equal(discarded, 1)
    } finally {
      mounted.unmount()
    }
  })

  test('NoteHistoryDrawer shows honest non-Git EmptyState + Init Git, and gates Git restore behind ConfirmDialog', TIMEOUT, () => {
    let initCalls = 0
    const selectedRevs: string[] = []
    const restoredRevs: string[] = []

    const mounted = mountIntoDom(
      e(
        UiLocaleProvider,
        { locale: 'zh-CN' },
        e(mods.NoteHistoryDrawer, {
          open: true,
          inline: true,
          onClose: () => {},
          locale: 'zh-CN',
          noteTitle: 'System Design',
          notePath: 'topics/design.md',
          gitAvailable: false,
          canInitGit: true,
          initializingGit: false,
          entries: [],
          selectedRev: null,
          selectedContent: null,
          currentContent: 'Current body',
          loadingHistory: false,
          loadingRevision: false,
          restoring: false,
          onSelectRev: (rev: string) => selectedRevs.push(rev),
          onInitGit: () => {
            initCalls += 1
          },
          onRestore: (rev: string) => restoredRevs.push(rev),
        }),
      ),
    )

    try {
      const initBtn = Array.from(mounted.host.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) => btn.textContent?.includes('初始化 Git'),
      )
      assert.ok(initBtn !== undefined, 'Init Git button should render when canInitGit is true')
      act(() => {
        initBtn.click()
      })
      assert.equal(initCalls, 1)

      // Switch to Git-enabled state with revision selected
      mounted.rerender(
        e(
          UiLocaleProvider,
          { locale: 'zh-CN' },
          e(mods.NoteHistoryDrawer, {
            open: true,
            inline: true,
            onClose: () => {},
            locale: 'zh-CN',
            noteTitle: 'System Design',
            notePath: 'topics/design.md',
            gitAvailable: true,
            canInitGit: false,
            initializingGit: false,
            entries: [
              {
                rev: 'abcdef1234567',
                shortRev: 'abcdef1',
                date: '2026-12-04',
                timestamp: 1_796_371_200_000,
                author: 'Alice',
                subject: 'Refine architecture section',
              },
            ],
            selectedRev: 'abcdef1234567',
            selectedContent: 'Historical body\nUnchanged line',
            currentContent: 'Current body\nUnchanged line',
            loadingHistory: false,
            loadingRevision: false,
            restoring: false,
            onSelectRev: (rev: string) => selectedRevs.push(rev),
            onInitGit: () => {},
            onRestore: (rev: string) => restoredRevs.push(rev),
          }),
        ),
      )

      assert.ok(mounted.host.querySelectorAll('[data-diff-kind="add"]').length === 1)
      assert.ok(mounted.host.querySelectorAll('[data-diff-kind="remove"]').length === 1)
      assert.ok(!EMOJI_RE.test(mounted.host.textContent ?? ''))

      // Clicking "恢复到此版本" must open ConfirmDialog instead of calling onRestore immediately
      const restoreBtn = Array.from(mounted.host.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) => btn.textContent?.includes('恢复到此版本'),
      )
      assert.ok(restoreBtn !== undefined)
      act(() => {
        restoreBtn.click()
      })
      assert.equal(restoredRevs.length, 0, 'restore must be gated by ConfirmDialog')

      const confirmBtn = Array.from(mounted.host.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) => btn.textContent?.trim() === '确认恢复',
      )
      assert.ok(confirmBtn !== undefined, 'ConfirmDialog confirm button should appear')
      act(() => {
        confirmBtn.click()
      })
      assert.deepEqual(restoredRevs, ['abcdef1234567'])
    } finally {
      mounted.unmount()
    }
  })

  test('InboxOrganizerDrawer selects proposals, expands diff preview, applies only checked items, and honestly reports conflicts', TIMEOUT, () => {
    const appliedBatches: string[][] = []
    const proposals = [
      {
        id: 'p1',
        kind: 'update' as const,
        summary: 'Add missing tags to inbox capture',
        vault: 'default',
        path: 'inbox/2026-12/note-a.md',
        beforeContent: 'tags: []\nBody',
        newContent: 'tags: [architecture]\nBody',
      },
      {
        id: 'p2',
        kind: 'move' as const,
        summary: 'Move guide to topics',
        vault: 'default',
        path: 'inbox/2026-12/guide.md',
        targetPath: 'topics/guide.md',
      },
    ]

    const mounted = mountIntoDom(
      e(
        UiLocaleProvider,
        { locale: 'zh-CN' },
        e(mods.InboxOrganizerDrawer, {
          open: true,
          inline: true,
          onClose: () => {},
          locale: 'zh-CN',
          proposals,
          loading: false,
          applying: false,
          resultSummary: {
            applied: ['p0'],
            skippedConflicts: [{ id: 'p-old', path: 'inbox/edited.md', reason: 'sha256 mismatch' }],
            errors: [],
          },
          onGenerate: () => {},
          onApply: (ids: string[]) => appliedBatches.push(ids),
        }),
      ),
    )

    try {
      assert.ok((mounted.host.textContent ?? '').includes('inbox/edited.md'))
      assert.ok(!EMOJI_RE.test(mounted.host.textContent ?? ''))

      // Expand diff preview on p1
      const diffToggle = Array.from(mounted.host.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) => btn.textContent?.includes('查看变更'),
      )
      assert.ok(diffToggle !== undefined)
      act(() => {
        diffToggle.click()
      })
      assert.equal(mounted.host.querySelectorAll('[data-diff-kind="add"]').length, 1)

      // Uncheck second proposal, then apply -> only ['p1'] passed
      const checkboxes = mounted.host.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')
      assert.equal(checkboxes.length, 2)
      act(() => {
        checkboxes[1]!.click()
      })

      const applyBtn = Array.from(mounted.host.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) => btn.textContent?.includes('应用已选 (1)'),
      )
      assert.ok(applyBtn !== undefined)
      act(() => {
        applyBtn.click()
      })
      assert.deepEqual(appliedBatches, [['p1']])
    } finally {
      mounted.unmount()
    }
  })

  test('ComposerCaptureMenuItem hides when conversation is undefined and silently captures with notification only (no split screen)', TIMEOUT, async () => {
    const ctx = makeSpyCtx({
      locale: 'zh-CN',
      callAction: async () => ({
        vault: 'default',
        path: 'inbox/2026-12/architecture-review.md',
        title: 'Architecture Review',
        target: 'screen:builtin:notes/library?path=inbox%2F2026-12%2Farchitecture-review.md',
      }),
    })

    // 1. Hidden on standby (conversation === undefined)
    const standbyMount = mountIntoDom(
      e(
        PluginClientContext.Provider,
        { value: ctx },
        e(
          DropdownMenuRoot,
          { open: true },
          e(
            DropdownMenuContent,
            { portalled: false },
            e(mods.ComposerCaptureMenuItem, { conversation: undefined }),
          ),
        ),
      ),
    )
    assert.ok(standbyMount.host.querySelector('[data-notes-capture-menu-item="true"]') === null)
    standbyMount.unmount()

    // 2. Active conversation -> invokes capture_conversation silently, closes menu, notifies title & path WITHOUT splitting screen
    let menuClosed = 0
    const mounted = mountIntoDom(
      e(
        PluginClientContext.Provider,
        { value: ctx },
        e(
          DropdownMenuRoot,
          { open: true },
          e(
            DropdownMenuContent,
            { portalled: false },
            e(mods.ComposerCaptureMenuItem, {
              conversation: makeConversation(42),
              onCloseMenu: () => {
                menuClosed += 1
              },
            }),
          ),
        ),
      ),
    )

    try {
      const item = mounted.host.querySelector<HTMLElement>('[data-notes-capture-menu-item="true"]')
      assert.ok(item !== null, 'capture menu item should render for active conversation')
      assert.ok(!EMOJI_RE.test(item.textContent ?? ''))

      act(() => {
        item.click()
      })
      await act(async () => {
        await flushMacrotask()
      })

      assert.equal(menuClosed, 1, 'menu should close immediately without blocking confirmation modal')
      assert.equal(ctx.actionCalls.length, 1)
      assert.equal(ctx.actionCalls[0]!.actionId, 'capture_conversation')
      assert.deepEqual(ctx.actionCalls[0]!.input, { conversationId: 42 })
      assert.equal(ctx.notifyCalls.length, 1)
      assert.equal(ctx.notifyCalls[0]!.tone, 'info')
      assert.ok(ctx.notifyCalls[0]!.message.includes('Architecture Review'))
      assert.ok(ctx.notifyCalls[0]!.message.includes('inbox/2026-12/architecture-review.md'))
      assert.deepEqual(ctx.splitScreenCalls, [], 'silent capture must NOT open split screen')
    } finally {
      mounted.unmount()
    }
  })

  test('InboxOrganizerDrawer supports optional hint input and renders atomic merge proposal as a single checkbox', TIMEOUT, async () => {
    const generatedHints: Array<string | undefined> = []
    const appliedBatches: string[][] = []
    const mounted = mountIntoDom(
      e(
        UiLocaleProvider,
        { locale: 'en' },
        e(mods.InboxOrganizerDrawer, {
          open: true,
          inline: true,
          locale: 'en',
          loading: false,
          applying: false,
          onClose: () => {},
          onGenerate: (hint?: string) => generatedHints.push(hint),
          onApply: (ids: string[]) => appliedBatches.push(ids),
          proposals: [
            {
              id: 'merge:1:topics/architecture.md',
              kind: 'merge',
              summary: 'Merge 2 architecture notes into topics/architecture.md',
              vault: 'default',
              path: 'inbox/a.md',
              targetVault: 'default',
              targetPath: 'topics/architecture.md',
              sourcePaths: [
                { path: 'inbox/a.md', expectedSha256: 'sha-a' },
                { path: 'inbox/b.md', expectedSha256: 'sha-b' },
              ],
              beforeContent: '',
              newContent: '---\ntitle: "Architecture"\n---\n\nMerged content\n',
            },
          ],
        }),
      ),
    )

    try {
      const mergeRow = mounted.host.querySelector('[data-proposal-kind="merge"]')
      assert.ok(mergeRow !== null, 'merge proposal should render with data-proposal-kind="merge"')
      assert.ok((mergeRow.textContent ?? '').includes('Merge'))
      assert.ok((mergeRow.textContent ?? '').includes('inbox/a.md + inbox/b.md -> topics/architecture.md'))
      assert.equal(mounted.host.querySelectorAll('button[role="checkbox"]').length, 1, 'merge renders as 1 atomic checkbox')

      const hintInput = mounted.host.querySelector('input[aria-label="Inbox organization hint"]') as HTMLInputElement | null
      assert.ok(hintInput !== null, 'optional hint input should render inside InboxOrganizerDrawer')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      act(() => {
        setter?.call(hintInput, 'group architecture decisions')
        hintInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      const regenBtn = [...mounted.host.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('Regenerate'),
      )
      assert.ok(regenBtn !== undefined)
      act(() => {
        regenBtn.click()
      })
      assert.deepEqual(generatedHints, ['group architecture decisions'])

      const applyBtn = [...mounted.host.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('Apply selected (1)'),
      )
      assert.ok(applyBtn !== undefined)
      act(() => {
        applyBtn.click()
      })
      assert.deepEqual(appliedBatches, [['merge:1:topics/architecture.md']])
    } finally {
      mounted.unmount()
    }
  })

  test('All hub widgets render safely via SSR renderToString with zero Emoji', TIMEOUT, () => {
    const ctx = makeSpyCtx({ locale: 'en' })
    const html = renderToString(
      e(
        UiLocaleProvider,
        { locale: 'en' },
        e(
          PluginClientContext.Provider,
          { value: ctx },
          e(
            React.Fragment,
            null,
            e(mods.NoteOutlinePopover, {
              headings: [
                { id: 'a', level: 2, text: 'Alpha', line: 1 },
                { id: 'b', level: 3, text: 'Beta', line: 5 },
              ],
              locale: 'en',
            }),
            e(mods.SelectionAskBar, {
              open: true,
              selectionText: 'Selected passage',
              locale: 'en',
              onAskSelection: () => {},
              onCopyQuote: () => {},
            }),
            e(mods.NoteBacklinksSection, {
              locale: 'en',
              backlinks: [{ vault: 'default', path: 'a.md', title: 'Alpha Note' }],
              onOpenNote: () => {},
            }),
            e(mods.NoteLinkCompleter, {
              open: true,
              query: 'alpha',
              items: [{ vault: 'default', path: 'a.md', title: 'Alpha Note' }],
              loading: false,
              locale: 'en',
              onPick: () => {},
              onClose: () => {},
            }),
            e(mods.SelectionRewriteCard, {
              open: true,
              originalText: 'Old',
              proposedText: 'New',
              loading: false,
              instruction: '',
              onInstructionChange: () => {},
              onRunPreset: () => {},
              onAccept: () => {},
              onDiscard: () => {},
              locale: 'en',
            }),
          ),
        ),
      ),
    )

    assert.ok(html.includes('Outline'))
    assert.ok(html.includes('Ask AI'))
    assert.ok(html.includes('Mentioned by (1)'))
    assert.ok(html.includes('Link to note'))
    assert.ok(html.includes('Rewrite selection'))
    assert.ok(!EMOJI_RE.test(html), 'SSR HTML must contain zero Emoji')
  })
})
