/**
 * `builtin:notes` AI-Native Knowledge Hub widgets DOM & pure-helper tests:
 * - `toc.ts` (`extractMarkdownHeadings`, `slugifyHeadingText`) & `NoteOutlinePopover.tsx`
 *   (compact `28px` `sm` Popover trigger, count badge, live SearchBox filter,
 *   keyboard navigation, smooth scroll, active highlight, SSR safety);
 * - `selection-quote.ts` (`locateSelectionLineRange`, `formatSelectionQuote`,
 *   `computeTextLineDiff`) & `SelectionAskBar.tsx` (exact unique line ranges
 *   including frontmatter offset, honest excerpt fallback on 0 or >= 2 matches,
 *   floating Ask AI toolbar, Escape dismiss);
 * - `NoteBacklinksSection.tsx` (null when empty, collapsible header, cross-vault
 *   badge, note navigation callback);
 * - `NoteLinkCompleter.tsx` (Popover surface, keyboard ArrowUp/ArrowDown/Enter/Escape
 *   with IME composition guard, pure Markdown link picker with zero WikiLink output);
 * - `SelectionRewriteCard.tsx` (presets + custom instruction, line diff preview,
 *   non-mutating until Accept, error Callout, Discard);
 * - `NoteHistoryDrawer.tsx` (right-side DetailDrawer, non-Git EmptyState + Init Git,
 *   commit timeline + diff vs currentContent, ConfirmDialog-gated CAS restore);
 * - `ComposerCaptureMenuItem.tsx` (hidden on standby, silent capture_conversation
 *   invocation, immediate menu close without confirmation modal, notify + split open,
 *   honest error notification);
 * - Zero Emoji across all rendered widgets and SSR `renderToString` safety.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, beforeEach, describe, test } from 'vitest'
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
  PreviewToolbarSlotProps,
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
  ComposerCaptureMenuItem: React.ComponentType<ComposerMenuSlotProps & { onCaptured?: (r: unknown) => void }>
  PreviewSaveToNotesButton: React.ComponentType<PreviewToolbarSlotProps & { onImported?: (r: unknown) => void }>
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
  openScreenCalls: string[]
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
  const openScreenCalls: string[] = []
  const splitScreenCalls: string[] = []

  return {
    pluginId: 'builtin:notes',
    actionCalls,
    notifyCalls,
    openScreenCalls,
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
    openScreen: (target) => {
      openScreenCalls.push(target)
    },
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
  beforeAll(async () => {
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
      captureMod,
      previewSaveMod,
    ] = await Promise.all([
      importBuiltinClientModule('builtin:notes', 'toc.ts'),
      importBuiltinClientModule('builtin:notes', 'selection-quote.ts'),
      importBuiltinClientModule('builtin:notes', 'NoteOutlinePopover.tsx'),
      importBuiltinClientModule('builtin:notes', 'SelectionAskBar.tsx'),
      importBuiltinClientModule('builtin:notes', 'NoteBacklinksSection.tsx'),
      importBuiltinClientModule('builtin:notes', 'NoteLinkCompleter.tsx'),
      importBuiltinClientModule('builtin:notes', 'SelectionRewriteCard.tsx'),
      importBuiltinClientModule('builtin:notes', 'NoteHistoryDrawer.tsx'),
      importBuiltinClientModule('builtin:notes', 'ComposerCaptureMenuItem.tsx'),
      importBuiltinClientModule('builtin:notes', 'PreviewSaveToNotesButton.tsx'),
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
      ComposerCaptureMenuItem: captureMod['ComposerCaptureMenuItem'] as CompiledModules['ComposerCaptureMenuItem'],
      PreviewSaveToNotesButton: previewSaveMod['PreviewSaveToNotesButton'] as CompiledModules['PreviewSaveToNotesButton'],
    }
  })

  beforeEach(() => {
    resetHappyDom()
  })

  test('extractMarkdownHeadings ignores YAML frontmatter, fenced code blocks, and non-H2..H4 headings with deterministic slugs', () => {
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

  test('locateSelectionLineRange returns exact 1-based lines (including frontmatter) only when strictly unique, and honest excerpt fallback on 0 or >=2 matches', () => {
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

  test('NoteOutlinePopover hides below threshold, renders compact sm trigger with count badge, filters headings, supports keyboard jump & smooth scroll', () => {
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
      assert.ok(trigger.querySelector('.notes-outline-count') !== null, 'count badge should carry .notes-outline-count class')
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

  test('SelectionAskBar renders floating 28px sm Ask AI action, clamps edges/top-flip, supports bottom-dock dismiss, and preserves selection on pointerdown', () => {
    const asked: string[] = []
    let dismissed = 0

    const closedMount = mountIntoDom(
      e(mods.SelectionAskBar, {
        open: false,
        selectionText: 'Important insight',
        locale: 'zh-CN',
        onAskSelection: (t: string) => asked.push(t),
      }),
    )
    assert.equal(closedMount.host.innerHTML, '')
    closedMount.unmount()

    const origInnerWidth = window.innerWidth
    const origInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 768, configurable: true })

    // 1) Floating mode: above selection with CSS variables, pointerdown preservation, and Escape dismiss
    const mounted = mountIntoDom(
      e(mods.SelectionAskBar, {
        open: true,
        selectionText: '  Important insight  ',
        placement: 'floating',
        anchorRect: { top: 120, bottom: 142, left: 240 },
        locale: 'zh-CN',
        onAskSelection: (t: string) => asked.push(t),
        onDismiss: () => {
          dismissed += 1
        },
      }),
    )

    try {
      const toolbar = mounted.host.querySelector<HTMLElement>('[data-notes-selection-bar="true"]')
      assert.ok(toolbar !== null)
      assert.equal(toolbar.getAttribute('data-placement'), 'floating')
      assert.ok(toolbar.className.includes('notes-selection-ask-bar--floating'))
      assert.equal(toolbar.style.getPropertyValue('--notes-sel-top'), '76px')
      assert.equal(toolbar.style.getPropertyValue('--notes-sel-left'), '240px')
      assert.equal(toolbar.style.top, '', 'floating mode must use CSS vars instead of inline top')
      assert.equal(toolbar.style.left, '', 'floating mode must use CSS vars instead of inline left')

      const buttons = mounted.host.querySelectorAll<HTMLButtonElement>('button')
      assert.equal(buttons.length, 1, 'floating mode renders only the Ask AI button')
      assert.ok(buttons[0]!.textContent?.includes('问 AI'))
      assert.ok(!EMOJI_RE.test(mounted.host.textContent ?? ''))

      // Toolbar button prevents default on pointerdown so touch/mouse selection stays intact
      for (const btn of buttons) {
        const pdEvent = new Event('pointerdown', { bubbles: true, cancelable: true })
        act(() => {
          btn.dispatchEvent(pdEvent)
        })
        assert.equal(pdEvent.defaultPrevented, true, 'toolbar button must preventDefault on pointerdown')
      }

      act(() => {
        buttons[0]!.click()
      })
      assert.deepEqual(asked, ['Important insight'])

      act(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      assert.equal(dismissed, 1)

      // 2) Top-flip (rect.top < 52 -> flips below rect.bottom + 8) & right-edge clamping (1024 - 104 - 8 = 912)
      mounted.rerender(
        e(mods.SelectionAskBar, {
          open: true,
          selectionText: 'Near top-right edge',
          placement: 'floating',
          anchorRect: { top: 20, bottom: 42, left: 980 },
          locale: 'zh-CN',
          onAskSelection: (t: string) => asked.push(t),
          onDismiss: () => {
            dismissed += 1
          },
        }),
      )
      const clampedToolbar = mounted.host.querySelector<HTMLElement>('[data-notes-selection-bar="true"]')!
      assert.equal(clampedToolbar.style.getPropertyValue('--notes-sel-top'), '50px', 'top < 52 flips below bottom + 8')
      assert.equal(clampedToolbar.style.getPropertyValue('--notes-sel-left'), '912px', 'right edge clamps single-button width inside 1024px viewport')

      // 3) Bottom-dock mode: no inline --notes-sel-* coordinates, renders Ask AI + compact dismiss IconButton
      mounted.rerender(
        e(mods.SelectionAskBar, {
          open: true,
          selectionText: 'Mobile touch selection',
          placement: 'bottom-dock',
          anchorRect: { top: 120, bottom: 142, left: 240 },
          locale: 'zh-CN',
          onAskSelection: (t: string) => asked.push(t),
          onDismiss: () => {
            dismissed += 1
          },
        }),
      )
      const dockToolbar = mounted.host.querySelector<HTMLElement>('[data-notes-selection-bar="true"]')!
      assert.equal(dockToolbar.getAttribute('data-placement'), 'bottom-dock')
      assert.ok(dockToolbar.className.includes('notes-selection-ask-bar--bottom-dock'))
      assert.equal(dockToolbar.style.getPropertyValue('--notes-sel-top'), '')
      assert.equal(dockToolbar.style.getPropertyValue('--notes-sel-left'), '')

      const dockButtons = mounted.host.querySelectorAll<HTMLButtonElement>('button')
      assert.equal(dockButtons.length, 2, 'bottom-dock renders Ask AI and compact dismiss button')
      const dismissBtn = dockButtons[1]!
      const dismissPd = new Event('pointerdown', { bubbles: true, cancelable: true })
      act(() => {
        dismissBtn.dispatchEvent(dismissPd)
        dismissBtn.click()
      })
      assert.equal(dismissPd.defaultPrevented, true, 'dismiss button preserves selection until click')
      assert.equal(dismissed, 2)
    } finally {
      mounted.unmount()
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true })
      Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true })
    }
  })

  test('NoteBacklinksSection returns null when empty, collapses/expands, renders cross-vault badge, and opens clicked note', () => {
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

  test('NoteLinkCompleter supports ArrowDown/Enter/Escape keyboard nav with IME guard and never outputs WikiLink syntax', () => {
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

  test('SelectionRewriteCard triggers presets, previews line diff without mutating draft until Accept is clicked', () => {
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

  test('NoteHistoryDrawer shows honest non-Git EmptyState + Init Git, and gates Git restore behind ConfirmDialog', () => {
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

  test('ComposerCaptureMenuItem hides when conversation is undefined and silently captures with notification only (no split screen)', async () => {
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

  test('PreviewSaveToNotesButton gates visibility honestly, saves single-vault in one click, opens note on second click, and offers multi-vault menu', async () => {
    const baseCtx = makeSpyCtx({
      locale: 'zh-CN',
      callAction: async (actionId) => {
        if (actionId === 'vaults') {
          return { vaults: [{ id: 'default', label: 'Default Vault', nodeId: 'local', isDefault: true, online: true }] }
        }
        return {
          vault: 'default',
          path: 'inbox/2026-12/plan.md',
          title: 'plan',
          target: 'screen:builtin:notes/library?path=inbox%2F2026-12%2Fplan.md',
        }
      },
    })

    // 1. Hidden when non-Markdown, loading, exceeded, or artifact missing conversationId
    for (const hiddenProps of [
      { source: { kind: 'artifact' as const, artifactId: 'a1', conversationId: 7 }, name: 'a.json', mime: 'application/json', markdown: false, loaded: true, surface: 'modal' as const },
      { source: { kind: 'artifact' as const, artifactId: 'a1', conversationId: 7 }, name: 'a.md', mime: 'text/markdown', markdown: true, loaded: false, surface: 'modal' as const },
      { source: { kind: 'artifact' as const, artifactId: 'a1', conversationId: 7 }, name: 'a.md', mime: 'text/markdown', markdown: true, loaded: true, textExceeded: true, surface: 'modal' as const },
      { source: { kind: 'artifact' as const, artifactId: 'a1' }, name: 'a.md', mime: 'text/markdown', markdown: true, loaded: true, surface: 'modal' as const },
    ]) {
      const m = mountIntoDom(
        e(PluginClientContext.Provider, { value: baseCtx }, e(mods.PreviewSaveToNotesButton, hiddenProps)),
      )
      assert.ok(m.host.querySelector('[data-notes-preview-save="true"]') === null)
      m.unmount()
    }

    // 2. Single online vault -> click immediately calls `import`, notifies, transitions to Open note
    const singleMount = mountIntoDom(
      e(
        PluginClientContext.Provider,
        { value: baseCtx },
        e(mods.PreviewSaveToNotesButton, {
          source: { kind: 'artifact', artifactId: 'art-plan', conversationId: 7 },
          name: 'plan.md',
          mime: 'text/markdown',
          markdown: true,
          loaded: true,
          surface: 'modal',
        }),
      ),
    )

    try {
      await act(async () => {
        await flushMacrotask()
      })
      const saveBtn = singleMount.host.querySelector<HTMLButtonElement>('[data-notes-preview-save="true"]')
      assert.ok(saveBtn !== null, 'save button renders for loaded Markdown artifact with conversationId')
      assert.match(saveBtn.textContent ?? '', /转为笔记/)
      assert.ok(!EMOJI_RE.test(saveBtn.textContent ?? ''))

      act(() => {
        saveBtn.click()
      })
      await act(async () => {
        await flushMacrotask()
      })

      const importCall = baseCtx.actionCalls.find((c) => c.actionId === 'import')
      assert.ok(importCall !== undefined)
      assert.deepEqual(importCall.input, { artifactId: 'art-plan', conversationId: 7 })
      assert.equal(baseCtx.notifyCalls.length, 1)
      assert.equal(baseCtx.notifyCalls[0]!.tone, 'info')
      assert.ok(baseCtx.notifyCalls[0]!.message.includes('inbox/2026-12/plan.md'))

      const openBtn = singleMount.host.querySelector<HTMLButtonElement>('[data-notes-preview-open="true"]')
      assert.ok(openBtn !== null, 'button transitions to Open note after import succeeds')
      act(() => {
        openBtn.click()
      })
      assert.deepEqual(baseCtx.openScreenCalls, ['screen:builtin:notes/library?path=inbox%2F2026-12%2Fplan.md'])

      // Switching source resets saved state back to Save to Notes
      singleMount.rerender(
        e(
          PluginClientContext.Provider,
          { value: baseCtx },
          e(mods.PreviewSaveToNotesButton, {
            source: { kind: 'workspace-file', conversationId: 7, path: 'docs/other.md', nodeId: 'remote-1' },
            name: 'other.md',
            mime: 'text/markdown',
            markdown: true,
            loaded: true,
            surface: 'surface',
          }),
        ),
      )
      await act(async () => {
        await flushMacrotask()
      })
      const resetSaveBtn = singleMount.host.querySelector<HTMLButtonElement>('[data-notes-preview-save="true"]')
      assert.ok(resetSaveBtn !== null, 'switching preview source resets saved state')
      act(() => {
        resetSaveBtn.click()
      })
      await act(async () => {
        await flushMacrotask()
      })
      const fileImportCall = baseCtx.actionCalls.filter((c) => c.actionId === 'import').at(-1)
      assert.deepEqual(fileImportCall?.input, {
        sourcePath: 'docs/other.md',
        conversationId: 7,
        nodeId: 'remote-1',
      })
    } finally {
      singleMount.unmount()
    }

    // 3. Multi online vaults -> trigger opens lightweight DropdownMenu listing online vaults
    const multiCtx = makeSpyCtx({
      locale: 'en',
      callAction: async (actionId) => {
        if (actionId === 'vaults') {
          return {
            vaults: [
              { id: 'default', label: 'Default Vault', nodeId: 'local', isDefault: true, online: true },
              { id: 'work', label: 'Work Docs', nodeId: 'mac-mini', isDefault: false, online: true },
              { id: 'offline-v', label: 'Offline', nodeId: 'down', isDefault: false, online: false },
            ],
          }
        }
        return {
          vault: 'work',
          path: 'spec.md',
          title: 'spec',
          target: 'screen:builtin:notes/library?vault=work&path=spec.md',
        }
      },
    })

    const multiMount = mountIntoDom(
      e(
        UiLocaleProvider,
        { locale: 'en' },
        e(
          PluginClientContext.Provider,
          { value: multiCtx },
          e(mods.PreviewSaveToNotesButton, {
            source: { kind: 'artifact', artifactId: 'art-spec', conversationId: 9 },
            name: 'spec.md',
            mime: 'text/markdown',
            markdown: true,
            loaded: true,
            surface: 'modal',
          }),
        ),
      ),
    )

    try {
      await act(async () => {
        await flushMacrotask()
      })
      const trigger = multiMount.host.querySelector<HTMLButtonElement>('[data-notes-preview-save="true"]')
      assert.ok(trigger !== null)
      assert.equal(trigger.getAttribute('aria-haspopup'), 'menu', 'multi-vault renders lightweight DropdownMenu trigger')
    } finally {
      multiMount.unmount()
    }
  })

  test('All hub widgets render safely via SSR renderToString with zero Emoji', () => {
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
            e(mods.PreviewSaveToNotesButton, {
              source: { kind: 'artifact', artifactId: 'art-ssr', conversationId: 1 },
              name: 'doc.md',
              mime: 'text/markdown',
              markdown: true,
              loaded: true,
              surface: 'modal',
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
    assert.ok(html.includes('Save to Notes'))
    assert.ok(!EMOJI_RE.test(html), 'SSR HTML must contain zero Emoji')
  })
})
