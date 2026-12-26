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
import { DropdownMenuContent, DropdownMenuRoot, KeepAliveBoundary, ModalDockStageSlot, ModalWindowProvider, ModalWindowRegistry, UiLocaleProvider } from '@helmx/ui'
import { PluginClientContext } from '@helmx/plugin-client'
import { actClick, actKey, buttonByText, ensureHappyDom, flushMacrotask, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation, makeSpyHost } from './helpers/fixtures.js'
import { importBuiltinClientModule, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'

ensureHappyDom()
const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u
const noop = () => {}
interface HeadingItem { id: string; level: 2 | 3 | 4; text: string; line: number }
type SelectionLineRangeResult = { kind: 'exact'; startLine: number; endLine: number } | { kind: 'excerpt'; excerpt: string }

interface CompiledModules {
  extractMarkdownHeadings: (md: string) => HeadingItem[]
  locateSelectionLineRange: (raw: string, sel: string) => SelectionLineRangeResult
  formatSelectionQuote: (sel: string, label?: string) => string
  NoteOutlinePopover: React.ComponentType<Record<string, unknown>>
  NoteBacklinksSection: React.ComponentType<Record<string, unknown>>
  NoteLinkCompleter: React.ComponentType<Record<string, unknown>>
  NoteHistoryDrawer: React.ComponentType<Record<string, unknown>>
  ComposerCaptureMenuItem: React.ComponentType<ComposerMenuSlotProps & { onCaptured?: (r: unknown) => void }>
  PreviewSaveToNotesButton: React.ComponentType<PreviewToolbarSlotProps & { onImported?: (r: unknown) => void }>
}
let mods: CompiledModules

describe('notes-hub-widgets', () => {
  beforeAll(async () => {
    mountSharedPluginNamespaces()
    const [toc, quote, outline, backlinks, completer, history, capture, previewSave] = await Promise.all([
      'toc.ts', 'selection-quote.ts', 'NoteOutlinePopover.tsx', 'NoteBacklinksSection.tsx', 'NoteLinkCompleter.tsx',
      'NoteHistoryDrawer.tsx', 'ComposerCaptureMenuItem.tsx', 'PreviewSaveToNotesButton.tsx',
    ].map((f) => importBuiltinClientModule('builtin:notes', f)))
    mods = {
      extractMarkdownHeadings: toc!['extractMarkdownHeadings'] as CompiledModules['extractMarkdownHeadings'],
      locateSelectionLineRange: quote!['locateSelectionLineRange'] as CompiledModules['locateSelectionLineRange'],
      formatSelectionQuote: quote!['formatSelectionQuote'] as CompiledModules['formatSelectionQuote'],
      NoteOutlinePopover: outline!['NoteOutlinePopover'] as CompiledModules['NoteOutlinePopover'],
      NoteBacklinksSection: backlinks!['NoteBacklinksSection'] as CompiledModules['NoteBacklinksSection'],
      NoteLinkCompleter: completer!['NoteLinkCompleter'] as CompiledModules['NoteLinkCompleter'],
      NoteHistoryDrawer: history!['NoteHistoryDrawer'] as CompiledModules['NoteHistoryDrawer'],
      ComposerCaptureMenuItem: capture!['ComposerCaptureMenuItem'] as CompiledModules['ComposerCaptureMenuItem'],
      PreviewSaveToNotesButton: previewSave!['PreviewSaveToNotesButton'] as CompiledModules['PreviewSaveToNotesButton'],
    }
  })
  beforeEach(() => resetHappyDom())

  test('extractMarkdownHeadings uses renderer slugs for all heading levels and skips fenced code blocks', () => {
    const md = '# Document heading\n## 架构 **设计**\n```markdown\n## Ignored Inside Backtick Fence\n### Also Ignored\n```\n~~~\n## Ignored Inside Tilde Fence\n~~~\n### `API` [Contract](spec.md)\n#### Deep Detail\n##### Deep heading\n## 架构 设计\n## 架构 设计'
    assert.deepEqual(mods.extractMarkdownHeadings(md), [
      { id: 'document-heading', level: 1, text: 'Document heading', line: 1 },
      { id: '架构-设计', level: 2, text: '架构 设计', line: 2 }, { id: 'api-contract', level: 3, text: 'API Contract', line: 10 },
      { id: 'deep-detail', level: 4, text: 'Deep Detail', line: 11 }, { id: 'deep-heading', level: 5, text: 'Deep heading', line: 12 },
      { id: '架构-设计-1', level: 2, text: '架构 设计', line: 13 }, { id: '架构-设计-2', level: 2, text: '架构 设计', line: 14 },
    ])
  })

  test('locateSelectionLineRange returns exact 1-based lines only when strictly unique, and honest excerpt fallback on 0 or >=2 matches', () => {
    const raw = '## Overview\nWe use **two-tier** `cache_key` lookup via [CacheSpec](specs/cache.md).\nSecond line continues the explanation cleanly.\nRepeated phrase appears here.\nRepeated phrase appears here.'
    for (const [sel, expected] of [
      ['two-tier cache_key lookup via CacheSpec', { kind: 'exact', startLine: 2, endLine: 2 }],
      ['lookup via CacheSpec.\nSecond line continues', { kind: 'exact', startLine: 2, endLine: 3 }],
      ['Repeated phrase appears here.', { kind: 'excerpt', excerpt: 'Repeated phrase appears here.' }],
      ['Non-existent passage', { kind: 'excerpt', excerpt: 'Non-existent passage' }],
    ] as const) assert.deepEqual(mods.locateSelectionLineRange(raw, sel), expected)
    assert.equal(mods.formatSelectionQuote('line 1\nline 2'), '> line 1\n> line 2')
  })

  test('NoteOutlinePopover hides below threshold, renders a compact sm trigger, filters headings, supports jump & smooth scroll', async () => {
    await withMountedRoot(e(mods.NoteOutlinePopover, { headings: [{ id: 'only', level: 2, text: 'Only Heading', line: 1 }], locale: 'zh-CN' }), ({ host }) => assert.equal(host.innerHTML, ''))
    const headings: HeadingItem[] = [{ id: 'overview', level: 2, text: 'Overview', line: 2 }, { id: 'cache-layer', level: 3, text: 'Cache Layer', line: 8 }, { id: 'failure-modes', level: 4, text: 'Failure Modes', line: 15 }]
    const scrollBox = document.createElement('div'); const targetH3 = Object.assign(document.createElement('h3'), { textContent: 'Cache Layer' })
    let scrolledOpts: unknown = null; targetH3.scrollIntoView = ((o?: ScrollIntoViewOptions) => void (scrolledOpts = o)) as typeof targetH3.scrollIntoView
    scrollBox.appendChild(targetH3); document.body.appendChild(scrollBox)
    const selected: HeadingItem[] = []
    try {
      await withMountedRoot(e(mods.NoteOutlinePopover, { headings, activeHeadingId: 'overview', locale: 'zh-CN', containerRef: { current: scrollBox }, portalContainer: document.body, onSelectHeading: (i: HeadingItem) => { selected.push(i) } }), async ({ host }) => {
        const trigger = host.querySelector<HTMLButtonElement>('[data-notes-outline-trigger="true"]')!
        assert.ok(trigger.textContent === '大纲' && trigger.getAttribute('aria-label') === '文档大纲' && !EMOJI_RE.test(host.textContent ?? ''))
        await actClick(trigger)
        assert.ok(document.body.querySelector<HTMLInputElement>('.notes-outline-popover input') !== null)
        const opts = document.body.querySelectorAll<HTMLButtonElement>('.notes-outline-item')
        assert.ok(opts.length === 3 && opts[0]!.getAttribute('aria-current') === 'location')
        await actClick(opts[1]); assert.deepEqual(selected.map((s) => s.id), ['cache-layer']); assert.deepEqual(scrolledOpts, { behavior: 'smooth', block: 'start' })
      })
    } finally { scrollBox.remove() }
  })

  test('NoteBacklinksSection returns null when empty, collapses/expands, renders cross-vault badge, and opens clicked note', async () => {
    await withMountedRoot(e(mods.NoteBacklinksSection, { locale: 'zh-CN', backlinks: [], onOpenNote: noop }), ({ host }) => assert.equal(host.innerHTML, ''))
    const opened: Array<{ vault: string; path: string }> = []
    await withMountedRoot(e(mods.NoteBacklinksSection, {
      locale: 'zh-CN', currentVaultId: 'default', vaultLabels: { default: '默认', work: '工作库' },
      backlinks: [{ vault: 'default', path: 'topics/index.md', title: '索引页', line: 3, excerpt: '引用了当前设计说明' }, { vault: 'work', path: 'specs/api.md', title: 'API 规范', line: 8, excerpt: '' }],
      onOpenNote: (vault: string, path: string) => opened.push({ vault, path }),
    }), async ({ host }) => {
      const toggle = host.querySelector<HTMLButtonElement>('.notes-backlinks-toggle')!
      assert.ok(toggle.textContent?.includes('提及此篇的笔记 (2)') && toggle.getAttribute('aria-expanded') === 'true')
      const rows = host.querySelectorAll<HTMLButtonElement>('.notes-backlink-row')
      assert.ok(rows.length === 2 && rows[1]!.textContent?.includes('工作库') && !EMOJI_RE.test(host.textContent ?? ''))
      await actClick(rows[1]); assert.deepEqual(opened, [{ vault: 'work', path: 'specs/api.md' }])
      await actClick(toggle); assert.ok(toggle.getAttribute('aria-expanded') === 'false' && host.querySelectorAll('.notes-backlink-row').length === 0)
    })
  })

  test('NoteLinkCompleter supports ArrowDown/Enter/Escape keyboard nav with IME guard and never outputs WikiLink syntax', async () => {
    const picked: Array<{ path: string }> = []; let closedCount = 0
    await withMountedRoot(e(mods.NoteLinkCompleter, {
      open: true, query: 'spec', loading: false, locale: 'zh-CN', currentVaultId: 'default',
      items: [{ vault: 'default', path: 'topics/cache.md', title: 'Cache Design' }, { vault: 'work', vaultLabel: 'Work Docs', path: 'specs/auth.md', title: 'Auth Spec' }],
      onPick: (item: { path: string }) => picked.push(item), onClose: () => void (closedCount += 1),
    }), async ({ host }) => {
      const options = host.querySelectorAll<HTMLButtonElement>('[role="option"]')
      assert.ok(options.length === 2 && options[0]!.getAttribute('aria-selected') === 'true' && options[1]!.textContent?.includes('Work Docs') && !EMOJI_RE.test(host.textContent ?? ''))
      act(() => { document.dispatchEvent(Object.defineProperty(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }), 'isComposing', { value: true })) })
      assert.equal(picked.length, 0)
      await actKey(document, 'ArrowDown'); assert.equal(options[1]!.getAttribute('aria-selected'), 'true')
      await actKey(document, 'Enter'); assert.deepEqual(picked.map((p) => p.path), ['specs/auth.md'])
      await actKey(document, 'Escape'); assert.equal(closedCount, 1)
    })
  })

  test('NoteHistoryDrawer opens directly docked on desktop, preserves docked across KeepAliveBoundary, and gates restore behind ConfirmDialog', async () => {
    let initCalls = 0; const [selectedRevs, restoredRevs]: [string[], string[]] = [[], []]
    const registry = new ModalWindowRegistry({ canDock: true })
    const entries = [
      { rev: 'abcdef1234567', shortRev: 'abcdef1', date: '2026-12-04', timestamp: 1_796_371_200_000, author: 'Alice', subject: 'Refine architecture section' },
      { rev: '1234567abcdef', shortRev: '1234567', date: '2026-12-03', timestamp: 1_796_284_800_000, author: 'Alice', subject: 'Initial draft' },
    ]
    const ctx = makeSpyHost({ pluginId: 'builtin:notes', locale: 'zh-CN', callAction: async id => id === 'history'
      ? { gitAvailable: !!initCalls, canInitGit: !initCalls, entries: initCalls ? entries : [] }
      : { content: 'Historical body\nUnchanged line' } })
    const store = {
      closeHistory: noop, selectHistoryRev: (rev: string) => selectedRevs.push(rev),
      writeHistory: (_id: number, restore?: { rev: string }) => restore ? restoredRevs.push(restore.rev) : initCalls++,
    }
    const drawer = (id: number, content: string) => e(mods.NoteHistoryDrawer, {
      store, history: { id }, inline: true, locale: 'zh-CN', vaultId: 'default', notePath: 'topics/design.md', note: { title: 'System Design', content },
    })
    const wrap = (active: boolean, child: React.ReactElement) => (
      <PluginClientContext.Provider value={ctx}><UiLocaleProvider locale="zh-CN"><ModalWindowProvider registry={registry} canDock>
        <KeepAliveBoundary active={active}>{child}</KeepAliveBoundary><ModalDockStageSlot />
      </ModalWindowProvider></UiLocaleProvider></PluginClientContext.Provider>
    )
    await withMountedRoot(wrap(true, drawer(1, 'Current body')), async ({ host, rerender }) => {
      await actClick(buttonByText(host, '初始化 Git')); assert.equal(initCalls, 1)
      const readyEl = drawer(2, 'Current body\nUnchanged line')
      await rerender(wrap(true, readyEl))
      assert.ok(host.querySelector('.notes-history-panel') !== null && host.querySelector('.notes-history-sidebar') === null && host.querySelector('.notes-history-rev-select-wrap') !== null && host.querySelector('[data-window-mode="docked"]') !== null)
      assert.ok(registry.getSnapshot().dockedEntry !== null && !EMOJI_RE.test(host.textContent ?? '') && host.querySelector('.helmx-diff-surface')?.classList.contains('is-wrap'))
      assert.ok(host.querySelectorAll('[data-diff-kind="add"]').length === 1 && host.querySelectorAll('[data-diff-kind="remove"]').length === 1 && host.querySelectorAll('.helmx-diff-word-add').length > 0 && host.querySelectorAll('.helmx-diff-word-remove').length > 0)

      await actClick(host.querySelector<HTMLButtonElement>('button[aria-label="更早版本"]')!); assert.deepEqual(selectedRevs, ['1234567abcdef'])
      await actClick(host.querySelector<HTMLButtonElement>('button[aria-label="取消换行"]')!); assert.equal(host.querySelector('.helmx-diff-surface')?.classList.contains('is-wrap'), false)
      await actClick(host.querySelector<HTMLButtonElement>('button[aria-label="自动换行"]')!); assert.equal(host.querySelector('.helmx-diff-surface')?.classList.contains('is-wrap'), true)

      await rerender(wrap(false, readyEl)); assert.equal(registry.getSnapshot().dockedEntry, null)
      await rerender(wrap(true, readyEl)); assert.ok(registry.getSnapshot().dockedEntry !== null && host.querySelector('[data-window-mode="docked"]') !== null)

      await actClick(buttonByText(host, '恢复到此版本')); assert.equal(restoredRevs.length, 0)
      await actClick(buttonByText(host, /^确认恢复$/)); assert.deepEqual(restoredRevs, ['abcdef1234567'])
    })
  })

  test('ComposerCaptureMenuItem hides when conversation is undefined and silently captures with notification only (no split screen)', async () => {
    const ctx = makeSpyHost({ pluginId: 'builtin:notes', locale: 'zh-CN', callAction: async () => ({ vault: 'default', path: 'inbox/2026-12/architecture-review.md', title: 'Architecture Review', target: 'screen:builtin:notes/library?path=inbox%2F2026-12%2Farchitecture-review.md' }) })
    const wrapMenu = (child: React.ReactElement) => e(PluginClientContext.Provider, { value: ctx }, e(DropdownMenuRoot, { open: true }, e(DropdownMenuContent, { portalled: false }, child)))
    await withMountedRoot(wrapMenu(e(mods.ComposerCaptureMenuItem, { conversation: undefined })), ({ host }) => assert.ok(host.querySelector('[data-notes-capture-menu-item="true"]') === null))
    let menuClosed = 0
    await withMountedRoot(wrapMenu(e(mods.ComposerCaptureMenuItem, { conversation: makeConversation(42, { title: 'Architecture Review', cwd: '/workspace/demo' }), onCloseMenu: () => void (menuClosed += 1) })), async ({ host }) => {
      const item = host.querySelector<HTMLElement>('[data-notes-capture-menu-item="true"]')!
      assert.ok(item !== null && !EMOJI_RE.test(item.textContent ?? ''))
      await actClick(item); await flushMacrotask()
      assert.equal(menuClosed, 1); assert.deepEqual(ctx.actionCalls.map((c) => [c.actionId, c.input]), [['capture_conversation', { conversationId: 42 }]])
      assert.ok(ctx.notifyCalls.length === 1 && ctx.notifyCalls[0]!.tone === 'success' && ctx.notifyCalls[0]!.message.includes('Architecture Review') && ctx.notifyCalls[0]!.message.includes('inbox/2026-12/architecture-review.md'))
      assert.deepEqual(ctx.openSplitScreenCalls, [])
    })
  })

  test('PreviewSaveToNotesButton gates visibility honestly, saves single-vault in one click, opens note on second click, and offers multi-vault menu', async () => {
    const baseCtx = makeSpyHost({
      pluginId: 'builtin:notes', locale: 'zh-CN',
      callAction: async (id) => id === 'vaults' ? { vaults: [{ id: 'default', label: 'Default Vault', nodeId: 'local', isDefault: true, online: true }] }
        : { vault: 'default', path: 'inbox/2026-12/plan.md', title: 'plan', target: 'screen:builtin:notes/library?path=inbox%2F2026-12%2Fplan.md' },
    })
    const baseArt: PreviewToolbarSlotProps = { source: { kind: 'artifact', artifactId: 'a1', conversationId: 7 }, name: 'a.md', mime: 'text/markdown', markdown: true, loaded: true, surface: 'modal' }
    for (const ov of [{ name: 'a.json', mime: 'application/json', markdown: false }, { loaded: false }, { textExceeded: true }, { source: { kind: 'artifact' as const, artifactId: 'a1' } }]) {
      await withMountedRoot(e(PluginClientContext.Provider, { value: baseCtx }, e(mods.PreviewSaveToNotesButton, { ...baseArt, ...ov })), ({ host }) => assert.ok(host.querySelector('[data-notes-preview-save="true"]') === null))
    }

    const feedback: Array<{ message: string; tone: string }> = []
    const onFeedback: NonNullable<PreviewToolbarSlotProps['onFeedback']> = (message, tone) => feedback.push({ message, tone })
    await withMountedRoot(e(PluginClientContext.Provider, { value: baseCtx }, e(mods.PreviewSaveToNotesButton, { ...baseArt, onFeedback, source: { kind: 'artifact', artifactId: 'art-plan', conversationId: 7 }, name: 'plan.md' })), async ({ host, rerender }) => {
      await flushMacrotask()
      const saveBtn = host.querySelector<HTMLButtonElement>('[data-notes-preview-save="true"]')!
      assert.match(saveBtn.textContent ?? '', /转为笔记/); assert.ok(!EMOJI_RE.test(saveBtn.textContent ?? ''))
      await actClick(saveBtn); await flushMacrotask()
      assert.deepEqual(baseCtx.actionCalls.find((c) => c.actionId === 'import')?.input, { artifactId: 'art-plan', conversationId: 7 })
      assert.equal(feedback[0]?.tone, 'success')
      assert.match(feedback[0]?.message ?? '', /inbox\/2026-12\/plan\.md/)
      assert.deepEqual(baseCtx.notifyCalls, [])
      await actClick(host.querySelector<HTMLButtonElement>('[data-notes-preview-open="true"]'))
      assert.deepEqual(baseCtx.openScreenCalls.map((c) => c.target), ['screen:builtin:notes/library?path=inbox%2F2026-12%2Fplan.md'])

      await rerender(e(PluginClientContext.Provider, { value: baseCtx }, e(mods.PreviewSaveToNotesButton, { ...baseArt, source: { kind: 'workspace-file', conversationId: 7, path: 'docs/other.md', nodeId: 'remote-1' }, name: 'other.md', surface: 'surface' })))
      await flushMacrotask(); await actClick(host.querySelector<HTMLButtonElement>('[data-notes-preview-save="true"]')); await flushMacrotask()
      assert.deepEqual(baseCtx.actionCalls.filter((c) => c.actionId === 'import').at(-1)?.input, { sourcePath: 'docs/other.md', conversationId: 7, nodeId: 'remote-1' })
    })

    const multiCtx = makeSpyHost({
      pluginId: 'builtin:notes', locale: 'en',
      callAction: async (id) => id === 'vaults' ? { vaults: [{ id: 'default', label: 'Default Vault', nodeId: 'local', isDefault: true, online: true }, { id: 'work', label: 'Work Docs', nodeId: 'mac-mini', isDefault: false, online: true }, { id: 'offline-v', label: 'Offline', nodeId: 'down', isDefault: false, online: false }] }
        : { vault: 'work', path: 'spec.md', title: 'spec', target: 'screen:builtin:notes/library?vault=work&path=spec.md' },
    })
    await withMountedRoot(e(UiLocaleProvider, { locale: 'en' }, e(PluginClientContext.Provider, { value: multiCtx }, e(mods.PreviewSaveToNotesButton, { ...baseArt, source: { kind: 'artifact', artifactId: 'art-spec', conversationId: 9 }, name: 'spec.md' }))), async ({ host }) => {
      await flushMacrotask(); assert.equal(host.querySelector('[data-notes-preview-save="true"]')?.getAttribute('aria-haspopup'), 'menu')
    })
  })

  test('All hub widgets render safely via SSR renderToString with zero Emoji', () => {
    const html = renderToString(e(UiLocaleProvider, { locale: 'en' }, e(PluginClientContext.Provider, { value: makeSpyHost({ pluginId: 'builtin:notes', locale: 'en' }) }, e(React.Fragment, null,
      e(mods.NoteOutlinePopover, { headings: [{ id: 'a', level: 2, text: 'Alpha', line: 1 }, { id: 'b', level: 3, text: 'Beta', line: 5 }], locale: 'en' }),
      e(mods.NoteBacklinksSection, { locale: 'en', backlinks: [{ vault: 'default', path: 'a.md', title: 'Alpha Note', line: 1, excerpt: '' }], onOpenNote: noop }),
      e(mods.NoteLinkCompleter, { open: true, query: 'alpha', items: [{ vault: 'default', path: 'a.md', title: 'Alpha Note' }], loading: false, locale: 'en', onPick: noop, onClose: noop }),
      e(mods.PreviewSaveToNotesButton, { source: { kind: 'artifact', artifactId: 'art-ssr', conversationId: 1 }, name: 'doc.md', mime: 'text/markdown', markdown: true, loaded: true, surface: 'modal' }),
    ))))
    for (const label of ['Outline', 'Mentioned by (1)', 'Insert note link', 'Save to Notes']) assert.ok(html.includes(label))
    assert.ok(!EMOJI_RE.test(html))
  })
})
