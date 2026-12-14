/**
 * `builtin:notes` AI-Native Knowledge Hub widgets DOM & pure-helper tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, beforeEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { renderToString } from 'react-dom/server'
import type { ComposerMenuSlotProps, PreviewToolbarSlotProps } from '@helmx/protocol/browser'
import {
  DropdownMenuContent,
  DropdownMenuRoot,
  KeepAliveBoundary,
  ModalDockStageSlot,
  ModalWindowProvider,
  ModalWindowRegistry,
  UiLocaleProvider,
} from '@helmx/ui'
import { PluginClientContext } from '@helmx/plugin-client'
import {
  actClick,
  actKey,
  buttonByText,
  ensureHappyDom,
  flushMacrotask,
  resetHappyDom,
  withMountedRoot,
} from './helpers/dom-harness.js'
import { makeConversation, makeSpyHost } from './helpers/fixtures.js'
import { importBuiltinClientModule, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'

ensureHappyDom()

const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

interface HeadingItem {
  id: string
  level: 2 | 3 | 4
  text: string
  line: number
}

type SelectionLineRangeResult = {
  kind: 'exact';
  startLine: number;
  endLine: number
} | { kind: 'excerpt'; excerpt: string }

interface CompiledModules {
  extractMarkdownHeadings: (markdown: string) => HeadingItem[]
  slugifyHeadingText: (text: string) => string
  locateSelectionLineRange: (rawContent: string, selectedText: string) => SelectionLineRangeResult
  formatSelectionQuote: (selectedText: string, sourceLabel?: string) => string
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

describe('notes-hub-widgets', () => {
  beforeAll(async () => {
    mountSharedPluginNamespaces()
    const [toc, quote, outline, askBar, backlinks, completer, rewrite, history, capture, previewSave] = await Promise.all([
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
      extractMarkdownHeadings: toc['extractMarkdownHeadings'] as CompiledModules['extractMarkdownHeadings'],
      slugifyHeadingText: toc['slugifyHeadingText'] as CompiledModules['slugifyHeadingText'],
      locateSelectionLineRange: quote['locateSelectionLineRange'] as CompiledModules['locateSelectionLineRange'],
      formatSelectionQuote: quote['formatSelectionQuote'] as CompiledModules['formatSelectionQuote'],
      NoteOutlinePopover: outline['NoteOutlinePopover'] as CompiledModules['NoteOutlinePopover'],
      SelectionAskBar: askBar['SelectionAskBar'] as CompiledModules['SelectionAskBar'],
      NoteBacklinksSection: backlinks['NoteBacklinksSection'] as CompiledModules['NoteBacklinksSection'],
      NoteLinkCompleter: completer['NoteLinkCompleter'] as CompiledModules['NoteLinkCompleter'],
      SelectionRewriteCard: rewrite['SelectionRewriteCard'] as CompiledModules['SelectionRewriteCard'],
      NoteHistoryDrawer: history['NoteHistoryDrawer'] as CompiledModules['NoteHistoryDrawer'],
      ComposerCaptureMenuItem: capture['ComposerCaptureMenuItem'] as CompiledModules['ComposerCaptureMenuItem'],
      PreviewSaveToNotesButton: previewSave['PreviewSaveToNotesButton'] as CompiledModules['PreviewSaveToNotesButton'],
    }
  })

  beforeEach(() => resetHappyDom())

  test('extractMarkdownHeadings ignores fenced code blocks and non-H2..H4 headings with deterministic slugs', () => {
    const md = [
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

    assert.deepEqual(mods.extractMarkdownHeadings(md), [
      { id: '架构-设计', level: 2, text: '架构 设计', line: 2 },
      { id: 'api-contract', level: 3, text: 'API Contract', line: 10 },
      { id: 'deep-detail', level: 4, text: 'Deep Detail', line: 11 },
      { id: '架构-设计-2', level: 2, text: '架构 设计', line: 13 },
      { id: '架构-设计-3', level: 2, text: '架构 设计', line: 14 },
    ])
  })

  test('locateSelectionLineRange returns exact 1-based lines only when strictly unique, and honest excerpt fallback on 0 or >=2 matches', () => {
    const raw = [
      '## Overview',
      'We use **two-tier** `cache_key` lookup via [CacheSpec](specs/cache.md).',
      'Second line continues the explanation cleanly.',
      'Repeated phrase appears here.',
      'Repeated phrase appears here.',
    ].join('\n')

    assert.deepEqual(mods.locateSelectionLineRange(raw, 'two-tier cache_key lookup via CacheSpec'), {
      kind: 'exact',
      startLine: 2,
      endLine: 2,
    })
    assert.deepEqual(mods.locateSelectionLineRange(raw, 'lookup via CacheSpec.\nSecond line continues'), {
      kind: 'exact',
      startLine: 2,
      endLine: 3,
    })
    assert.deepEqual(mods.locateSelectionLineRange(raw, 'Repeated phrase appears here.'), {
      kind: 'excerpt',
      excerpt: 'Repeated phrase appears here.',
    })
    assert.deepEqual(mods.locateSelectionLineRange(raw, 'Non-existent passage'), {
      kind: 'excerpt',
      excerpt: 'Non-existent passage',
    })
    assert.equal(mods.formatSelectionQuote('line 1\nline 2'), '> line 1\n> line 2')
  })

  test('NoteOutlinePopover hides below threshold, renders compact sm trigger with count badge, filters headings, supports keyboard jump & smooth scroll', async () => {
    await withMountedRoot(
      e(
        mods.NoteOutlinePopover,
        { headings: [{ id: 'only', level: 2, text: 'Only Heading', line: 1 }], locale: 'zh-CN' },
      ),
      ({ host }) => assert.equal(host.innerHTML, ''),
    )

    const headings: HeadingItem[] = [
      { id: 'overview', level: 2, text: 'Overview', line: 2 },
      { id: 'cache-layer', level: 3, text: 'Cache Layer', line: 8 },
      { id: 'failure-modes', level: 4, text: 'Failure Modes', line: 15 },
    ]
    const scrollTargetContainer = document.createElement('div')
    const targetH3 = document.createElement('h3')
    targetH3.textContent = 'Cache Layer'
    let scrolledOpts: unknown = null
    targetH3.scrollIntoView = ((opts?: ScrollIntoViewOptions) => void (scrolledOpts = opts)) as typeof targetH3.scrollIntoView
    scrollTargetContainer.appendChild(targetH3)
    document.body.appendChild(scrollTargetContainer)

    const selected: HeadingItem[] = []
    try {
      await withMountedRoot(
        e(mods.NoteOutlinePopover, {
          headings,
          activeHeadingId: 'overview',
          locale: 'zh-CN',
          containerRef: { current: scrollTargetContainer },
          portalContainer: document.body,
          onSelectHeading: (item: HeadingItem) => selected.push(item),
        }),
        async ({ host }) => {
          const trigger = host.querySelector<HTMLButtonElement>('[data-notes-outline-trigger="true"]')!
          assert.ok(trigger !== null && trigger.textContent?.includes('大纲') && trigger.textContent?.includes('3'))
          assert.ok(trigger.querySelector('.notes-outline-count') !== null)
          assert.ok(!EMOJI_RE.test(host.textContent ?? ''))

          await actClick(trigger)
          assert.ok(document.body.querySelector<HTMLInputElement>('.notes-outline-popover input') !== null)
          const allOptions = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
          assert.equal(allOptions.length, 3)
          assert.equal(allOptions[0]!.getAttribute('aria-current'), 'location')

          await actClick(allOptions[1])
          assert.equal(selected.length, 1)
          assert.equal(selected[0]!.id, 'cache-layer')
          assert.deepEqual(scrolledOpts, { behavior: 'smooth', block: 'start' })
        },
      )
    } finally {
      scrollTargetContainer.remove()
    }
  })

  test('SelectionAskBar renders floating 28px sm Ask AI action, clamps edges/top-flip, supports bottom-dock dismiss, and preserves selection on pointerdown', async () => {
    const asked: string[] = []
    let dismissed = 0
    const onAskSelection = (t: string) => asked.push(t)
    const onDismiss = () => void (dismissed += 1)

    await withMountedRoot(
      e(mods.SelectionAskBar, { open: false, selectionText: 'Important insight', locale: 'zh-CN', onAskSelection }),
      ({ host }) => assert.equal(host.innerHTML, ''),
    )

    const origInnerWidth = window.innerWidth
    const origInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 768, configurable: true })
    try {
      await withMountedRoot(
        e(mods.SelectionAskBar, {
          open: true,
          selectionText: '  Important insight  ',
          placement: 'floating',
          anchorRect: { top: 120, bottom: 142, left: 240 },
          locale: 'zh-CN',
          onAskSelection,
          onDismiss,
        }),
        async ({ host, rerender }) => {
          const toolbar = host.querySelector<HTMLElement>('[data-notes-selection-bar="true"]')!
          assert.equal(toolbar.getAttribute('data-placement'), 'floating')
          assert.ok(toolbar.className.includes('notes-selection-ask-bar--floating'))
          assert.equal(toolbar.style.getPropertyValue('--notes-sel-top'), '76px')
          assert.equal(toolbar.style.getPropertyValue('--notes-sel-left'), '240px')
          assert.equal(toolbar.style.top, '')
          assert.equal(toolbar.style.left, '')

          const buttons = host.querySelectorAll<HTMLButtonElement>('button')
          assert.equal(buttons.length, 1)
          assert.ok(buttons[0]!.textContent?.includes('问 AI'))
          assert.ok(!EMOJI_RE.test(host.textContent ?? ''))

          for (const btn of buttons) {
            const pdEvent = new Event('pointerdown', { bubbles: true, cancelable: true })
            act(() => void btn.dispatchEvent(pdEvent))
            assert.equal(pdEvent.defaultPrevented, true)
          }

          await actClick(buttons[0])
          assert.deepEqual(asked, ['Important insight'])
          await actKey(document, 'Escape')
          assert.equal(dismissed, 1)

          await rerender(
            e(mods.SelectionAskBar, {
              open: true,
              selectionText: 'Near top-right edge',
              placement: 'floating',
              anchorRect: { top: 20, bottom: 42, left: 980 },
              locale: 'zh-CN',
              onAskSelection,
              onDismiss,
            }),
          )
          const clampedToolbar = host.querySelector<HTMLElement>('[data-notes-selection-bar="true"]')!
          assert.equal(clampedToolbar.style.getPropertyValue('--notes-sel-top'), '50px')
          assert.equal(clampedToolbar.style.getPropertyValue('--notes-sel-left'), '912px')

          await rerender(
            e(mods.SelectionAskBar, {
              open: true,
              selectionText: 'Mobile touch selection',
              placement: 'bottom-dock',
              anchorRect: { top: 120, bottom: 142, left: 240 },
              locale: 'zh-CN',
              onAskSelection,
              onDismiss,
            }),
          )
          const dockToolbar = host.querySelector<HTMLElement>('[data-notes-selection-bar="true"]')!
          assert.equal(dockToolbar.getAttribute('data-placement'), 'bottom-dock')
          assert.ok(dockToolbar.className.includes('notes-selection-ask-bar--bottom-dock'))
          assert.equal(dockToolbar.style.getPropertyValue('--notes-sel-top'), '')
          assert.equal(dockToolbar.style.getPropertyValue('--notes-sel-left'), '')

          const dockButtons = host.querySelectorAll<HTMLButtonElement>('button')
          assert.equal(dockButtons.length, 2)
          const dismissPd = new Event('pointerdown', { bubbles: true, cancelable: true })
          act(() => {
            dockButtons[1]!.dispatchEvent(dismissPd)
            dockButtons[1]!.click()
          })
          assert.equal(dismissPd.defaultPrevented, true)
          assert.equal(dismissed, 2)
        },
      )
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true })
      Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true })
    }
  })

  test('NoteBacklinksSection returns null when empty, collapses/expands, renders cross-vault badge, and opens clicked note', async () => {
    await withMountedRoot(
      e(mods.NoteBacklinksSection, { locale: 'zh-CN', backlinks: [], onOpenNote: () => {} }),
      ({ host }) => assert.equal(host.innerHTML, ''),
    )

    const opened: Array<{ vault: string; path: string }> = []
    await withMountedRoot(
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
      async ({ host }) => {
        const toggle = host.querySelector<HTMLButtonElement>('.notes-backlinks-toggle')!
        assert.ok(toggle.textContent?.includes('提及此篇的笔记 (2)'))
        assert.equal(toggle.getAttribute('aria-expanded'), 'true')

        const rows = host.querySelectorAll<HTMLButtonElement>('.notes-backlink-row')
        assert.equal(rows.length, 2)
        assert.ok(rows[1]!.textContent?.includes('工作库'))
        assert.ok(!EMOJI_RE.test(host.textContent ?? ''))

        await actClick(rows[1])
        assert.deepEqual(opened, [{ vault: 'work', path: 'specs/api.md' }])

        await actClick(toggle)
        assert.equal(toggle.getAttribute('aria-expanded'), 'false')
        assert.equal(host.querySelectorAll('.notes-backlink-row').length, 0)
      },
    )
  })

  test('NoteLinkCompleter supports ArrowDown/Enter/Escape keyboard nav with IME guard and never outputs WikiLink syntax', async () => {
    const picked: Array<{ vault: string; path: string; title: string }> = []
    let closedCount = 0
    const items = [
      { vault: 'default', path: 'topics/cache.md', title: 'Cache Design' },
      { vault: 'work', vaultLabel: 'Work Docs', path: 'specs/auth.md', title: 'Auth Spec' },
    ]

    await withMountedRoot(
      e(mods.NoteLinkCompleter, {
        open: true,
        query: 'spec',
        items,
        loading: false,
        locale: 'zh-CN',
        currentVaultId: 'default',
        onPick: (item: { vault: string; path: string; title: string }) => picked.push(item),
        onClose: () => void (closedCount += 1),
      }),
      async ({ host }) => {
        const options = host.querySelectorAll<HTMLButtonElement>('[role="option"]')
        assert.equal(options.length, 2)
        assert.equal(options[0]!.getAttribute('aria-selected'), 'true')
        assert.ok(options[1]!.textContent?.includes('Work Docs'))
        assert.ok(!EMOJI_RE.test(host.textContent ?? ''))

        act(() => {
          const composingEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
          Object.defineProperty(composingEvent, 'isComposing', { value: true })
          document.dispatchEvent(composingEvent)
        })
        assert.equal(picked.length, 0)

        await actKey(document, 'ArrowDown')
        assert.equal(options[1]!.getAttribute('aria-selected'), 'true')
        await actKey(document, 'Enter')
        assert.equal(picked.length, 1)
        assert.equal(picked[0]!.path, 'specs/auth.md')
        await actKey(document, 'Escape')
        assert.equal(closedCount, 1)
      },
    )
  })

  test('SelectionRewriteCard triggers presets, previews line diff without mutating draft until Accept is clicked', async () => {
    const runs: string[] = []
    const accepted: string[] = []
    let discarded = 0

    await withMountedRoot(
      e(mods.SelectionRewriteCard, {
        open: true,
        originalText: 'Old line one\nKeep line two',
        proposedText: 'Concise line one\nKeep line two',
        loading: false,
        instruction: '',
        onInstructionChange: () => {},
        onRunPreset: (val: string) => runs.push(val),
        onAccept: (val: string) => accepted.push(val),
        onDiscard: () => void (discarded += 1),
        locale: 'zh-CN',
      }),
      async ({ host }) => {
        const text = host.textContent ?? ''
        assert.ok(text.includes('精简去水') && text.includes('去 AI 味润色') && text.includes('转为要点'))
        assert.ok(!EMOJI_RE.test(text))
        assert.equal(host.querySelectorAll('[data-diff-kind="remove"]').length, 1)
        assert.equal(host.querySelectorAll('[data-diff-kind="add"]').length, 1)
        assert.equal(accepted.length, 0)

        await actClick(buttonByText(host, '去 AI 味润色'))
        assert.deepEqual(runs, ['polish'])
        assert.equal(accepted.length, 0)

        await actClick(buttonByText(host, '采纳'))
        assert.deepEqual(accepted, ['Concise line one\nKeep line two'])

        await actClick(buttonByText(host, '放弃'))
        assert.equal(discarded, 1)
      },
    )
  })

  test('NoteHistoryDrawer opens directly docked on desktop, preserves docked across KeepAliveBoundary, and gates restore behind ConfirmDialog', async () => {
    let initCalls = 0
    const selectedRevs: string[] = []
    const restoredRevs: string[] = []
    const registry = new ModalWindowRegistry({ canDock: true })
    const baseProps = {
      open: true,
      inline: true,
      onClose: () => {},
      locale: 'zh-CN',
      noteTitle: 'System Design',
      notePath: 'topics/design.md',
      initializingGit: false,
      loadingHistory: false,
      loadingRevision: false,
      restoring: false,
      onSelectRev: (rev: string) => selectedRevs.push(rev),
      onInitGit: () => void (initCalls += 1),
      onRestore: (rev: string) => restoredRevs.push(rev),
    }

    const wrap = (active: boolean, child: React.ReactElement) => (
      <UiLocaleProvider locale="zh-CN">
        <ModalWindowProvider registry={registry} canDock>
          <KeepAliveBoundary active={active}>{child}</KeepAliveBoundary>
          <ModalDockStageSlot />
        </ModalWindowProvider>
      </UiLocaleProvider>
    )

    await withMountedRoot(
      wrap(
        true,
        e(mods.NoteHistoryDrawer, {
          ...baseProps,
          gitAvailable: false,
          canInitGit: true,
          entries: [],
          selectedRev: null,
          selectedContent: null,
          currentContent: 'Current body',
        }),
      ),
      async ({ host, rerender }) => {
        await actClick(buttonByText(host, '初始化 Git'))
        assert.equal(initCalls, 1)

        const readyEl = e(mods.NoteHistoryDrawer, {
          ...baseProps,
          gitAvailable: true,
          canInitGit: false,
          entries: [
            {
              rev: 'abcdef1234567',
              shortRev: 'abcdef1',
              date: '2026-12-04',
              timestamp: 1_796_371_200_000,
              author: 'Alice',
              subject: 'Refine architecture section',
            },
            {
              rev: '1234567abcdef',
              shortRev: '1234567',
              date: '2026-12-03',
              timestamp: 1_796_284_800_000,
              author: 'Alice',
              subject: 'Initial draft',
            },
          ],
          selectedRev: 'abcdef1234567',
          selectedContent: 'Historical body\nUnchanged line',
          currentContent: 'Current body\nUnchanged line',
        })

        await rerender(wrap(true, readyEl))
        assert.ok(host.querySelector('.notes-history-panel') !== null)
        assert.ok(host.querySelector('.notes-history-sidebar') === null)
        assert.ok(host.querySelector('.notes-history-rev-select-wrap') !== null)
        assert.ok(host.querySelector('[data-window-mode="docked"]') !== null)
        assert.ok(registry.getSnapshot().dockedEntry !== null)
        assert.equal(host.querySelectorAll('[data-diff-kind="add"]').length, 1)
        assert.equal(host.querySelectorAll('[data-diff-kind="remove"]').length, 1)
        assert.equal(host.querySelector('.helmx-diff-surface')?.classList.contains('is-wrap'), true)
        assert.ok(host.querySelectorAll('.helmx-diff-word-add').length > 0)
        assert.ok(host.querySelectorAll('.helmx-diff-word-remove').length > 0)
        assert.ok(!EMOJI_RE.test(host.textContent ?? ''))

        // Step to older revision via toolbar pager button
        const nextRevBtn = host.querySelector<HTMLButtonElement>('button[aria-label="更早版本"]')!
        assert.ok(nextRevBtn !== null)
        await actClick(nextRevBtn)
        assert.deepEqual(selectedRevs, ['1234567abcdef'])

        // Toggle wrap off and back on
        const unwrapBtn = host.querySelector<HTMLButtonElement>('button[aria-label="取消换行"]')!
        assert.ok(unwrapBtn !== null)
        await actClick(unwrapBtn)
        assert.equal(host.querySelector('.helmx-diff-surface')?.classList.contains('is-wrap'), false)
        await actClick(host.querySelector<HTMLButtonElement>('button[aria-label="自动换行"]')!)
        assert.equal(host.querySelector('.helmx-diff-surface')?.classList.contains('is-wrap'), true)

        // Switching tabs away and back preserves docked state instead of reverting to centered modal
        await rerender(wrap(false, readyEl))
        assert.equal(registry.getSnapshot().dockedEntry, null)
        await rerender(wrap(true, readyEl))
        assert.ok(registry.getSnapshot().dockedEntry !== null)
        assert.ok(host.querySelector('[data-window-mode="docked"]') !== null)

        await actClick(buttonByText(host, '恢复到此版本'))
        assert.equal(restoredRevs.length, 0)
        await actClick(buttonByText(host, /^确认恢复$/))
        assert.deepEqual(restoredRevs, ['abcdef1234567'])
      },
    )
  })

  test('ComposerCaptureMenuItem hides when conversation is undefined and silently captures with notification only (no split screen)', async () => {
    const ctx = makeSpyHost({
      pluginId: 'builtin:notes',
      locale: 'zh-CN',
      callAction: async () => ({
        vault: 'default',
        path: 'inbox/2026-12/architecture-review.md',
        title: 'Architecture Review',
        target: 'screen:builtin:notes/library?path=inbox%2F2026-12%2Farchitecture-review.md',
      }),
    })
    const wrapMenu = (child: React.ReactElement) =>
      e(
        PluginClientContext.Provider,
        { value: ctx },
        e(DropdownMenuRoot, { open: true }, e(DropdownMenuContent, { portalled: false }, child)),
      )

    await withMountedRoot(wrapMenu(e(mods.ComposerCaptureMenuItem, { conversation: undefined })), ({ host }) =>
      assert.ok(host.querySelector('[data-notes-capture-menu-item="true"]') === null),
    )

    let menuClosed = 0
    await withMountedRoot(
      wrapMenu(
        e(mods.ComposerCaptureMenuItem, {
          conversation: makeConversation(42, { title: 'Architecture Review', cwd: '/workspace/demo' }),
          onCloseMenu: () => void (menuClosed += 1),
        }),
      ),
      async ({ host }) => {
        const item = host.querySelector<HTMLElement>('[data-notes-capture-menu-item="true"]')!
        assert.ok(item !== null && !EMOJI_RE.test(item.textContent ?? ''))

        await actClick(item)
        await flushMacrotask()
        assert.equal(menuClosed, 1)
        assert.equal(ctx.actionCalls.length, 1)
        assert.equal(ctx.actionCalls[0]!.actionId, 'capture_conversation')
        assert.deepEqual(ctx.actionCalls[0]!.input, { conversationId: 42 })
        assert.equal(ctx.notifyCalls.length, 1)
        assert.equal(ctx.notifyCalls[0]!.tone, 'info')
        assert.ok(ctx.notifyCalls[0]!.message.includes('Architecture Review'))
        assert.ok(ctx.notifyCalls[0]!.message.includes('inbox/2026-12/architecture-review.md'))
        assert.deepEqual(ctx.openSplitScreenCalls, [])
      },
    )
  })

  test('PreviewSaveToNotesButton gates visibility honestly, saves single-vault in one click, opens note on second click, and offers multi-vault menu', async () => {
    const baseCtx = makeSpyHost({
      pluginId: 'builtin:notes',
      locale: 'zh-CN',
      callAction: async (actionId) =>
        actionId === 'vaults'
          ? { vaults: [{ id: 'default', label: 'Default Vault', nodeId: 'local', isDefault: true, online: true }] }
          : {
              vault: 'default',
              path: 'inbox/2026-12/plan.md',
              title: 'plan',
              target: 'screen:builtin:notes/library?path=inbox%2F2026-12%2Fplan.md',
            },
    })

    for (const hiddenProps of [
      {
        source: { kind: 'artifact' as const, artifactId: 'a1', conversationId: 7 },
        name: 'a.json',
        mime: 'application/json',
        markdown: false,
        loaded: true,
        surface: 'modal' as const,
      },
      {
        source: { kind: 'artifact' as const, artifactId: 'a1', conversationId: 7 },
        name: 'a.md',
        mime: 'text/markdown',
        markdown: true,
        loaded: false,
        surface: 'modal' as const,
      },
      {
        source: { kind: 'artifact' as const, artifactId: 'a1', conversationId: 7 },
        name: 'a.md',
        mime: 'text/markdown',
        markdown: true,
        loaded: true,
        textExceeded: true,
        surface: 'modal' as const,
      },
      {
        source: { kind: 'artifact' as const, artifactId: 'a1' },
        name: 'a.md',
        mime: 'text/markdown',
        markdown: true,
        loaded: true,
        surface: 'modal' as const,
      },
    ]) {
      await withMountedRoot(
        e(PluginClientContext.Provider, { value: baseCtx }, e(mods.PreviewSaveToNotesButton, hiddenProps)),
        ({ host }) => assert.ok(host.querySelector('[data-notes-preview-save="true"]') === null),
      )
    }

    await withMountedRoot(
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
      async ({ host, rerender }) => {
        await flushMacrotask()
        const saveBtn = host.querySelector<HTMLButtonElement>('[data-notes-preview-save="true"]')!
        assert.match(saveBtn.textContent ?? '', /转为笔记/)
        assert.ok(!EMOJI_RE.test(saveBtn.textContent ?? ''))

        await actClick(saveBtn)
        await flushMacrotask()
        assert.deepEqual(baseCtx.actionCalls.find((c) => c.actionId === 'import')?.input, {
          artifactId: 'art-plan',
          conversationId: 7,
        })
        assert.equal(baseCtx.notifyCalls.length, 1)
        assert.equal(baseCtx.notifyCalls[0]!.tone, 'info')
        assert.ok(baseCtx.notifyCalls[0]!.message.includes('inbox/2026-12/plan.md'))

        await actClick(host.querySelector<HTMLButtonElement>('[data-notes-preview-open="true"]'))
        assert.deepEqual(
          baseCtx.openScreenCalls.map((c) => c.target),
          ['screen:builtin:notes/library?path=inbox%2F2026-12%2Fplan.md'],
        )

        await rerender(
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
        await flushMacrotask()
        await actClick(host.querySelector<HTMLButtonElement>('[data-notes-preview-save="true"]'))
        await flushMacrotask()
        assert.deepEqual(baseCtx.actionCalls.filter((c) => c.actionId === 'import').at(-1)?.input, {
          sourcePath: 'docs/other.md',
          conversationId: 7,
          nodeId: 'remote-1',
        })
      },
    )

    const multiCtx = makeSpyHost({
      pluginId: 'builtin:notes',
      locale: 'en',
      callAction: async (actionId) =>
        actionId === 'vaults'
          ? {
              vaults: [
                { id: 'default', label: 'Default Vault', nodeId: 'local', isDefault: true, online: true },
                { id: 'work', label: 'Work Docs', nodeId: 'mac-mini', isDefault: false, online: true },
                { id: 'offline-v', label: 'Offline', nodeId: 'down', isDefault: false, online: false },
              ],
            }
          : {
            vault: 'work',
            path: 'spec.md',
            title: 'spec',
            target: 'screen:builtin:notes/library?vault=work&path=spec.md',
          },
    })
    await withMountedRoot(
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
      async ({ host }) => {
        await flushMacrotask()
        assert.equal(host.querySelector('[data-notes-preview-save="true"]')?.getAttribute('aria-haspopup'), 'menu')
      },
    )
  })

  test('All hub widgets render safely via SSR renderToString with zero Emoji', () => {
    const ctx = makeSpyHost({ pluginId: 'builtin:notes', locale: 'en' })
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
            e(
              mods.SelectionAskBar,
              { open: true, selectionText: 'Selected passage', locale: 'en', onAskSelection: () => {} },
            ),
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

    for (const label of [
      'Outline',
      'Ask AI',
      'Mentioned by (1)',
      'Link to note',
      'Rewrite selection',
      'Save to Notes',
    ]) {
      assert.ok(html.includes(label))
    }
    assert.ok(!EMOJI_RE.test(html))
  })
})
