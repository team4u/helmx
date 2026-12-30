import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { KeepAliveBoundary, MobilePreviewBar, MobilePreviewProvider } from '@helmx/ui'
import {
  CORE_CONVERSATION_REF_PROVIDER,
  workspaceBinding, workspaceFileRef,
  type ContextReference,
  type ConversationEntry,
  type ConversationSummary,
  type PluginSummary,
  type PluginUiContribution,
} from '@helmx/protocol'
import {
  CODE_BLOCK_AUTO_FOLD_LINES,
  CODE_BLOCK_FOLD_PREVIEW_LINES,
  extractUnifiedDiffPaths,
  resolveCodeBlockChangeLink,
  resolveCodeBlockFoldState,
  suggestCodeDownloadFilename,
} from '../src/conversation/code-block-model.js'
import { resolveContextReferenceAction } from '../src/conversation/context-references.js'
import { findWorkspaceChangesWorkbenchTab } from '../src/conversation/workbench-model.js'
import type { OutlineScrollRequest } from '../src/conversation/ConversationTimeline.js'
import { TimelineFixture as ConversationTimeline } from './helpers/timeline-fixture.js'
import { ConversationVisibilityContext } from '../src/conversation/conversation-visibility-context.js'
import { MarkdownView } from '../src/conversation/MarkdownView.js'
import { newTimelineMessages } from '../src/conversation/timeline-unread-model.js'
import { StandardCodeBlock } from '../src/conversation/StandardCodeBlock.js'
import { extractTableMetrics } from '../src/conversation/table-export-model.js'
import { TimelineHumanMessage } from '../src/conversation/TimelineHumanMessage.js'
import { buildTimelineItems } from '../src/conversation/timeline-model.js'
import { TurnTouchedFilesContext } from '../src/conversation/turn-touched-files-context.js'
import { pinElementViewportTop } from '../src/lib/dom-scroll.js'
import { actClick, actEvent, actKey, buttonByText, flushMacrotask, flushMicrotasks, makeRect, mockMatchMedia, waitForCondition, withMockClipboard, withMountedRoot } from './helpers/dom-harness.js'
import { actPointerDown, getByLabel, queryAllByRole } from './helpers/dom-interactions.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makeConversation, makeTestStore, stubStoreActions } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'

const e = React.createElement

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation(id, { title: '长文本阅读测试', cwd: '/workspace/demo', model: 'faux/model', completionSeq: 2, ...overrides })
const humanEntry = (id: number, text: string, extra: Record<string, unknown> = {}): ConversationEntry =>
  ({ id, kind: 'helmx.input', data: { id: `in-${id}`, text, origin: 'human', ...extra }, createdAt: 1000 })
const assistantEntry = (id: number, text: string): ConversationEntry =>
  ({ id, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text }] }] })

class FakeIO {
  static instances: FakeIO[] = []
  readonly targets = new Set<Element>()
  constructor(private readonly cb: (entries: unknown[]) => void) { FakeIO.instances.push(this) }
  observe(target: Element) { this.targets.add(target) }
  unobserve() {}
  disconnect() {}
  deliver(entries: Array<{ target: Element; isIntersecting: boolean }>) {
    this.cb(entries.map((ent) => ({ ...ent, intersectionRatio: ent.isIntersecting ? 1 : 0 })))
  }
}

function stubCreateObjectUrl() {
  const { createObjectURL: origCreate, revokeObjectURL: origRevoke } = URL
  const origClick = HTMLAnchorElement.prototype.click
  const calls: Blob[] = []
  URL.createObjectURL = ((blob: Blob) => { calls.push(blob); return `blob:test/${calls.length}` }) as typeof URL.createObjectURL
  URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL
  HTMLAnchorElement.prototype.click = function () {}
  return { calls, restore: () => { URL.createObjectURL = origCreate; URL.revokeObjectURL = origRevoke; HTMLAnchorElement.prototype.click = origClick } }
}

const realChangesPlugin: PluginSummary = { id: 'builtin:changes', name: 'Changes', enabled: true, hooks: [], actions: ['inspect_workspace', 'inspect_workspace_file'], tools: [] }
const realChangesPanel: PluginUiContribution = {
  pluginId: 'builtin:changes', surface: 'workbench.panel',
  spec: { id: 'changes', label: 'Changes', icon: 'file-diff', order: 25, layout: 'full-bleed', preferredWidth: 'wide', purpose: 'workspace-changes', client: { module: 'workbench.tsx', export: 'ChangesWorkbenchPanel' } },
}

test('StandardCodeBlock enlarges the full snippet and restores focus without changing inline folding', async () => {
  const store = makeTestStore({ locale: 'en' })
  const lastLine = CODE_BLOCK_AUTO_FOLD_LINES + 3
  const code = Array.from({ length: lastLine + 1 }, (_, i) => `const line${i} = ${i}`).join('\n')
  await withMountedRoot(e(HostStoreProviders, { value: store }, e('div', null,
    e(StandardCodeBlock, { language: 'ts', code }),
    e(StandardCodeBlock, { language: 'ts', code: 'const other = 1', hideHeader: true }),
  )), async ({ host }) => {
    const [inline, headless] = host.querySelectorAll<HTMLElement>('.code-block-wrap')
    const enlarge = inline!.querySelector<HTMLButtonElement>('button[aria-label="Enlarge code block"]')!
    const inlineBody = inline!.querySelector('.code-block-body')!
    assert.equal(inline!.dataset.foldMode, 'preview')
    assert.doesNotMatch(inlineBody.textContent ?? '', new RegExp(`line${lastLine}`))
    assert.ok(headless!.querySelector('.code-block-enlarge-btn') === null)

    await actClick(enlarge)
    const zoom = document.querySelector<HTMLElement>('.code-block-zoom[role="dialog"]')!
    assert.ok(zoom.classList.contains('helmx-modal-lg'))
    assert.match(zoom.querySelector('.code-block-zoom-body')?.textContent ?? '', new RegExp(`line${lastLine}`))
    await actClick(zoom.querySelector('button[aria-label="Enable word wrap"]'))
    assert.equal(inline!.querySelector('.code-block-wrap-btn')?.getAttribute('aria-pressed'), 'true')
    await actClick(zoom.querySelector('button[aria-label="Fullscreen"]'))
    assert.ok(zoom.classList.contains('helmx-modal-fullscreen'))
    await actKey(zoom, 'Escape')
    await flushMacrotask()
    assert.ok(document.querySelector('.code-block-zoom') === null && document.activeElement === enlarge)
    assert.equal(inline!.dataset.foldMode, 'preview')
  })
})

describe('reading-experience', () => {
  afterEach(() => { FakeIO.instances = [] })

  test('pure models: unread tail counting, code-block-model, table-export, and changes capability guard', () => {
    const items = buildTimelineItems([
      humanEntry(1, '请先解释微内核与插件边界，再给出迁移方案。'),
      assistantEntry(2, '# 架构概览\n\n第一段\n\n## 扩展机制\n\n第二段'),
    ])
    const nextItems = buildTimelineItems([humanEntry(1, '请先解释微内核与插件边界，再给出迁移方案。'), assistantEntry(2, '# 架构概览\n\n第一段\n\n## 扩展机制\n\n第二段'), humanEntry(3, '追问细节'), assistantEntry(4, '补充说明')])
    assert.equal(newTimelineMessages(items, nextItems).length, 2)

    const mkLines = (n: number) => Array.from({ length: n }, (_, i) => `l${i}`).join('\n')
    assert.deepEqual([
      resolveCodeBlockFoldState(mkLines(CODE_BLOCK_FOLD_PREVIEW_LINES)).offerCollapse,
      resolveCodeBlockFoldState(mkLines(CODE_BLOCK_FOLD_PREVIEW_LINES + 1)).offerCollapse,
      resolveCodeBlockFoldState(mkLines(CODE_BLOCK_FOLD_PREVIEW_LINES + 1)).defaultCollapsed,
      resolveCodeBlockFoldState(mkLines(CODE_BLOCK_AUTO_FOLD_LINES)).defaultCollapsed,
      resolveCodeBlockFoldState(mkLines(CODE_BLOCK_AUTO_FOLD_LINES), { disableAutoFold: true }).defaultCollapsed,
    ], [false, true, false, true, false])

    const diff = 'diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-a\n+b'
    assert.deepEqual(extractUnifiedDiffPaths(diff), ['src/app.ts'])
    assert.deepEqual([suggestCodeDownloadFilename(diff, 'diff'), suggestCodeDownloadFilename('const x = 1', 'typescript')], ['app.ts.diff', 'snippet.ts'])

    const touched = [{ key: 'src/app.ts', conversationId: 1, path: 'src/app.ts', displayPath: 'src/app.ts', outsideCwd: false, kind: 'edit' as const, addedLines: 3, removedLines: 1 }]
    assert.deepEqual([
      resolveCodeBlockChangeLink(diff, 'diff', touched)?.touchedFile?.addedLines,
      resolveCodeBlockChangeLink('// src/app.ts\nconst x = 1', 'ts', touched)?.path,
      resolveCodeBlockChangeLink('const x = 1', 'ts', touched),
    ], [3, 'src/app.ts', null])

    const decoyPlugin: PluginSummary = { id: 'third-party-changes', name: 'Fake Changes', enabled: true, hooks: [], actions: [], tools: [] }
    const fakeStore = makeTestStore({
      plugins: [decoyPlugin, realChangesPlugin],
      uiContributions: [
        { pluginId: 'third-party-changes', surface: 'workbench.panel', spec: { id: 'changes', label: 'Decoy', icon: 'file-diff', order: 1, layout: 'full-bleed', preferredWidth: 'wide', client: { module: 'index.tsx', export: 'Decoy' } } },
        realChangesPanel,
      ],
    })
    assert.equal(findWorkspaceChangesWorkbenchTab({ groupedUi: fakeStore.getSnapshot().groupedUi, plugins: [decoyPlugin] }), undefined)
    assert.equal(findWorkspaceChangesWorkbenchTab({ groupedUi: fakeStore.getSnapshot().groupedUi, plugins: [decoyPlugin, realChangesPlugin] }), 'plugin:builtin:changes/changes')

    const table = Object.assign(document.createElement('table'), { innerHTML: '<thead><tr><th>Col A</th><th>"Quoted", B</th></tr></thead><tbody><tr><td>1</td><td>a, b</td></tr></tbody>' })
    assert.deepEqual(extractTableMetrics(table), { rows: 2, cols: 2, csv: 'Col A,"""Quoted"", B"\n1,"a, b"' })
    table.rows[1]!.cells[0]!.textContent = 'before\rafter\r\nnext\nlast'
    assert.equal(extractTableMetrics(table).csv, 'Col A,"""Quoted"", B"\nbefore after next last,"a, b"')

    // Tail counting with prepend/compaction/steer rekey
    const prevEntries = [humanEntry(3, 'Current question'), assistantEntry(4, 'Answer')]
    const older = [humanEntry(1, 'Earlier question'), assistantEntry(2, 'Earlier answer')]
    const newInput = humanEntry(5, 'New context', { origin: 'agent' })
    const prevItems = buildTimelineItems(prevEntries, { compacting: true })
    const settled = prevItems.find((i) => i.kind === 'assistant')!
    const [question] = prevItems
    const [steer] = buildTimelineItems([newInput])
    assert.ok(settled.kind === 'assistant' && question && steer)
    const split = { ...settled, key: `turn:${steer.key}` }
    assert.equal(newTimelineMessages(prevItems, [question, settled, steer, split], prevEntries, [...prevEntries, newInput]).length, 1)
    assert.equal(newTimelineMessages(prevItems, [question, steer, split], prevEntries, [...prevEntries, newInput]).length, 1)
    assert.equal(newTimelineMessages(prevItems, [...buildTimelineItems(older), question, steer, split], prevEntries, [...older, ...prevEntries, newInput]).length, 1)
    const unsaved = { ...settled, entryIds: [], live: true }
    assert.equal(newTimelineMessages([question, unsaved], [question, unsaved, steer, { ...split, entryIds: [], live: true, turnKey: unsaved.key }]).length, 1)
  })

  test('ConversationTimeline: unread pill / error fallback / card reveal', async () => {
    const savedIO = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver
    ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = FakeIO as unknown as typeof IntersectionObserver
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView
    const scrolledEls: HTMLElement[] = []
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) { scrolledEls.push(this) }
    try {
      // Unread pill ignores loadEarlier prepend, counts real appends in 33..240px zone, error notice fallback & card reveal
      const conv2 = makeConv(202, { status: 'error' })
      const [e1, e2, e3, e4] = [humanEntry(10, '最早一问'), assistantEntry(11, '较早回答'), humanEntry(12, '当前提问'), assistantEntry(13, '当前回答')]
      const store2 = makeTestStore({ conversations: [conv2], conversationDetails: { [conv2.id]: { ...conv2, entries: [e3, e4] } } })
      const renderTl = (detailEntries: ConversationEntry[], outlineScrollRequest?: OutlineScrollRequest) =>
        e(HostStoreProviders, { value: store2 }, e(ConversationTimeline, { conversation: conv2, detailEntries, outlineScrollRequest, onRequestEdit: () => {} }))
      await withMountedRoot(renderTl([e3, e4]), async ({ host, rerender }) => {
        const scroller = host.querySelector<HTMLElement>('.timeline-scroll')!
        let top2 = 880
        Object.defineProperties(scroller, { scrollHeight: { configurable: true, get: () => 1600 }, clientHeight: { configurable: true, get: () => 600 }, scrollTop: { configurable: true, get: () => top2, set: (v: number) => { top2 = Math.max(0, Math.min(v, 1000)) } } })
        scroller.scrollTo = ((opts?: ScrollToOptions) => { if (opts?.top !== undefined) top2 = opts.top }) as HTMLElement['scrollTo']
        await actEvent(scroller, new WheelEvent('wheel', { deltaY: -120, bubbles: true }))
        top2 = 880
        await actEvent(scroller, new Event('scroll'))
        assert.ok(host.querySelector('.timeline-scroll-bottom-btn') === null)

        const prepended = [e1, e2, e3, e4]
        await rerender(renderTl(prepended))
        assert.ok(host.querySelector('.timeline-scroll-bottom-btn') === null)

        const appended = [...prepended, { id: 14, kind: 'helmx.input' as const, data: { id: 'in-14', text: '定时触发更新', origin: 'trigger' as const }, createdAt: 1000 }, assistantEntry(15, '新回复')]
        await rerender(renderTl(appended))
        const pill = host.querySelector<HTMLButtonElement>('.timeline-scroll-bottom-btn--pill')!
        assert.match(pill.textContent ?? '', /2/)
        await actClick(pill)
        assert.ok(host.querySelector('.timeline-scroll-bottom-btn') === null)

        await act(async () => { store2.actions.openTarget({ kind: 'conversation', conversationId: conv2.id }, { highlightEntryId: 99999 }) })
        await flushMacrotask(10)
        assert.ok(scrolledEls.includes(host.querySelector<HTMLElement>('.timeline-error-notice-wrap')!))

        const aWrap = host.querySelector<HTMLElement>('[data-entry-id="15"]')!
        await rerender(renderTl(appended, { entryId: '15', cardId: 'missing-card', tick: 1 }))
        await waitForCondition(() => scrolledEls.includes(aWrap))
      })
    } finally {
      ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = savedIO
      HTMLElement.prototype.scrollIntoView = origScrollIntoView
    }
  })

  test('markdown table copy-source: hover chip (whole-doc & settled block path & quoted table), hidden while streaming, bar chip + modal copy menu on wide tables', async () => {
    const store = makeTestStore()
    const md = '| Name | Value |\n| --- | ---: |\n| a | 1 |'
    const tree = (text: string, streaming?: boolean) => e(HostStoreProviders, { value: store }, e(MarkdownView, { text, conversationId: 1, streaming }))
    await withMockClipboard(async (clipboard) => {
      // 整篇路径（从未流式）按正文切片；悬浮入口为图标态，aria-label / title 具名
      await withMountedRoot(tree(md), async ({ host }) => {
        const wrap = host.querySelector<HTMLElement>('.msg-md-table-wrap')!
        const chip = host.querySelector<HTMLButtonElement>('.msg-md-table-actions button')!
        assert.ok(wrap.getAttribute('data-table-copy') === 'true')
        assert.ok(chip.classList.contains('btn-ghost') && chip.classList.contains('btn-icon-xs') && chip.getAttribute('aria-label') === 'Copy source' && chip.getAttribute('title') === 'Copy source')
        assert.ok(host.querySelector('.msg-md-table-bar') === null)
        await actClick(chip); await flushMicrotasks()
        assert.deepEqual([clipboard.lastText(), chip.getAttribute('data-copied')], [md, 'true'])
      })

      // 流式末块仍在生成时不提供复制；流式结束后留在分块路径，仍按块原文切片
      await withMountedRoot(tree(md, true), async ({ host, rerender }) => {
        assert.ok(host.querySelector('.msg-md-table-wrap')?.getAttribute('data-table-copy') === null)
        assert.ok(host.querySelector('.msg-md-table-actions') === null && host.querySelector('.msg-md-table-bar') === null)
        await rerender(tree(md, false))
        assert.ok(host.querySelector('.msg-md-table-wrap')?.getAttribute('data-table-copy') === 'true')
        await actClick(host.querySelector<HTMLButtonElement>('.msg-md-table-actions button')!); await flushMicrotasks()
        assert.equal(clipboard.lastText(), md)
      })

      // 引用块内的表格：续行 `> ` 剥离后复制
      await withMountedRoot(tree('> | a | b |\n> | --- | --- |\n> | 1 | 2 |'), async ({ host }) => {
        assert.ok(host.querySelector('blockquote') !== null)
        await actClick(host.querySelector<HTMLButtonElement>('.msg-md-table-actions button')!); await flushMicrotasks()
        assert.equal(clipboard.lastText(), '| a | b |\n| --- | --- |\n| 1 | 2 |')
      })

      // 宽表：复制入口进入顶栏；展开弹层提供「复制源码 / 复制 CSV」菜单
      const wideMd = '| A | B | C | D |\n| --- | --- | --- | --- |\n| 1 | 2 | 3 | 4 |'
      await withMountedRoot(tree(wideMd), async ({ host }) => {
        const scroller = host.querySelector<HTMLElement>('.msg-md-table-scroll')!
        Object.defineProperties(scroller, { clientWidth: { configurable: true, get: () => 280 }, scrollWidth: { configurable: true, get: () => 680 }, scrollLeft: { configurable: true, get: () => 0 } })
        await actEvent(window, new Event('resize'))
        const bar = host.querySelector<HTMLElement>('.msg-md-table-bar')!
        assert.ok(bar !== null && host.querySelector('.msg-md-table-actions') === null)
        assert.ok(host.querySelector('.msg-md-table-wrap')?.getAttribute('data-table-copy') === 'true')
        const barCopy = buttonByText(bar, /^Copy source$/)
        const barExpand = host.querySelector<HTMLButtonElement>('.msg-md-table-expand-btn')!
        assert.ok(barCopy !== null && barCopy.classList.contains('btn-ghost') && barExpand.classList.contains('btn-ghost'))
        await actClick(barCopy); await flushMicrotasks()
        assert.equal(clipboard.lastText(), wideMd)
        await actClick(host.querySelector<HTMLButtonElement>('.msg-md-table-expand-btn')!)
        const trigger = document.querySelector<HTMLButtonElement>('.helmx-modal-fullscreen .helmx-copy-menu-trigger')!
        assert.ok(trigger !== null && trigger.textContent === 'Copy')
        await actPointerDown(trigger)
        await waitForCondition(() => queryAllByRole(document, 'menuitem').length === 2)
        const items = queryAllByRole(document, 'menuitem')
        assert.deepEqual(items.map((el) => el.textContent), ['Copy source', 'Copy CSV'])
        await actClick(items[0]!); await flushMicrotasks()
        assert.equal(clipboard.lastText(), wideMd)
      })
    })
  })

  test('wide table modal (streaming/CSV/Activity hide/inert suspension), StandardCodeBlock auto-fold/fold viewport pin/changes jump, and TimelineHumanMessage context refs', async t => {
    const store = makeTestStore()
    const md = '| A | B | C | D |\n|---|---|---|---|\n| 1 | 2 | 3 | "hi,all" |'
    const tree = (text: string) => e(HostStoreProviders, { value: store }, e(MarkdownView, { text, conversationId: 1, streaming: true }))
    const dlStub = stubCreateObjectUrl()
    await withMountedRoot(tree(md), async ({ host, rerender }) => {
      const scroller = host.querySelector<HTMLElement>('.msg-md-table-scroll')!
      Object.defineProperties(scroller, { clientWidth: { configurable: true, get: () => 280 }, scrollWidth: { configurable: true, get: () => 680 }, scrollLeft: { configurable: true, get: () => 0 } })
      await actEvent(window, new Event('resize'))
      await actClick(host.querySelector<HTMLButtonElement>('.msg-md-table-expand-btn')!)

      const modal = document.querySelector<HTMLElement>('.helmx-modal-fullscreen')!
      const scrollRegion = modal.querySelector<HTMLElement>('.msg-md-table-modal-scroll')!
      assert.equal(scrollRegion.dataset.freezeFirstCol, 'true')
      const chips = [...modal.querySelectorAll<HTMLButtonElement>('.helmx-toggle-chip')]
      assert.equal(chips.length, 2)
      await actClick(chips[0]!)
      assert.equal(scrollRegion.dataset.freezeFirstCol, undefined)
      await actClick(chips[1]!)
      assert.equal(scrollRegion.dataset.wrapCells, 'true')
      await rerender(tree(`${md}\n| 4 | 5 | 6 | streamed |`))
      assert.ok(document.querySelector('.helmx-modal-fullscreen') === modal && /4 cols × 3 rows/.test(modal.textContent ?? '') && /streamed/.test(scrollRegion.textContent ?? ''))
      await actClick(getByLabel(modal, 'Download CSV', { selector: 'button' }))
      assert.ok(dlStub.calls.length === 1 && /text\/csv/.test(dlStub.calls[0]!.type) && (await dlStub.calls[0]!.text()) === 'A,B,C,D\n1,2,3,"""hi,all"""\n4,5,6,streamed')
    })

    // Closing an inert split removes its suspended table preview.
    const media = mockMatchMedia(query => query.includes('max-width: 860px'))
    t.onTestFinished(media.restore)
    const kaTree = (staged: boolean, inert = false) => e(HostStoreProviders, { value: store },
      e(MobilePreviewProvider, null,
        e(KeepAliveBoundary, { active: staged, children: e(ConversationVisibilityContext.Provider, { value: { conversationId: 1, staged } }, e('section', { inert, 'data-conversation-staged': String(staged) }, e(MarkdownView, { text: '| Name | Result |\n|---|---|\n| 1 | Wide |', conversationId: 1 }))) }),
        e('button', { type: 'button', 'data-helmx-panel': 'primary', tabIndex: 0 }, 'Other pane'),
        e(MobilePreviewBar),
      ))
    await withMountedRoot(kaTree(true), async ({ host, rerender }) => {
      const scroller = host.querySelector<HTMLElement>('.msg-md-table-scroll')!
      Object.defineProperties(scroller, { clientWidth: { value: 280 }, scrollWidth: { value: 680 } })
      await actEvent(window, new Event('resize'))
      const expand = host.querySelector<HTMLButtonElement>('.msg-md-table-expand-btn')!
      const openTbl = async () => { await act(async () => expand.focus()); await actClick(expand); assert.ok(document.querySelector('.helmx-modal-fullscreen') !== null) }
      await openTbl()
      await rerender(kaTree(false))
      assert.ok(document.querySelector('.helmx-modal-fullscreen') === null)
      await flushMacrotask()
      assert.ok(document.activeElement === host.querySelector('[data-helmx-panel]'))
      await rerender(kaTree(true))
      assert.ok(document.querySelector('.helmx-modal-fullscreen') === null)
      await openTbl()
      await actClick(document.querySelector<HTMLButtonElement>('.helmx-modal-fullscreen button[aria-label="Suspend preview"]')!)
      assert.ok(document.querySelector('[data-resume-preview]') !== null)
      await rerender(kaTree(true, true))
      await flushMacrotask()
      assert.ok(document.querySelector('[data-resume-preview]') === null)
      await rerender(kaTree(true))
      await openTbl()
    })

    media.restore()

    // StandardCodeBlock auto-fold, fold viewport pin, download & changes workbench jump
    const cbStore = makeTestStore({ conversations: [makeConv(1)], plugins: [realChangesPlugin], uiContributions: [realChangesPanel] })
    // 关联文件链接的打开请求经 openFilePreview spy 记录（须在挂载前替换，hook 闭包在首次渲染即捕获）
    const fileCalls: Array<{ conversationId: number; path: string; mode?: string; source?: HTMLElement }> = []
    const restoreOpenFile = stubStoreActions(cbStore, { openFilePreview: (opts) => { fileCalls.push(opts) } })
    const longDiff = ['--- a/src/feature.ts', '+++ b/src/feature.ts', '@@ -1,3 +1,3 @@', ...Array.from({ length: 40 }, (_, i) => `+line ${i + 1}`)].join('\n')
    try {
      await withMountedRoot(e(HostStoreProviders, { value: cbStore },
        e(TurnTouchedFilesContext.Provider, { value: [{ key: 'src/feature.ts', conversationId: 1, path: 'src/feature.ts', displayPath: 'src/feature.ts', outsideCwd: false, kind: 'edit' as const, addedLines: 40, removedLines: 0 }] },
          e('div', { className: 'fake-scroller', style: { overflowY: 'auto' } }, e(StandardCodeBlock, { language: 'diff', code: longDiff, conversationId: 1 })))), async ({ host }) => {
        const wrap = host.querySelector<HTMLElement>('.code-block-wrap')!
        const body = host.querySelector<HTMLElement>('.code-block-body')!
        const foldBtn = host.querySelector<HTMLButtonElement>('button.code-block-collapse-btn')!
        // 模拟时间线滚动几何：块自然位置随 scrollTop 上移，头部 sticky 在 -20px，展开块高 900 / 预览块高 300
        const scroller = host.querySelector<HTMLElement>('.fake-scroller')!
        let scrollTop = 0
        const scrollWrites: number[] = []
        Object.defineProperty(scroller, 'scrollTop', { configurable: true, get: () => scrollTop, set: (v: number) => { scrollTop = v; scrollWrites.push(v) } })
        const header = wrap.querySelector<HTMLElement>('.code-block-header')!
        const headerTop = (): number => {
          const natural = 1000 - scrollTop
          const height = wrap.dataset.foldMode === 'expanded' ? 900 : 300
          return natural > -20 ? natural : natural + height >= 6 ? -20 : natural + height - 26
        }
        header.getBoundingClientRect = () => makeRect(0, 26, { top: headerTop() })
        assert.ok(wrap.dataset.foldMode === 'preview' && host.querySelector('.code-block-line-meta')?.textContent?.includes('43'))
        assert.ok(foldBtn.getAttribute('aria-expanded') === 'false' && foldBtn.getAttribute('aria-label') === 'Expand code block')
        assert.ok(body.textContent!.includes('+line 11') && !body.textContent!.includes('+line 12'))
        await actClick(host.querySelector<HTMLButtonElement>('.code-block-expand-bar')!)
        assert.equal(wrap.dataset.foldMode, 'expanded')
        assert.ok(body.textContent!.includes('+line 40') && foldBtn.getAttribute('aria-expanded') === 'true')
        // 展开后再点头部折叠：回到 14 行预览而不是零行，再点一次重新展开
        await actClick(foldBtn)
        assert.ok(wrap.dataset.foldMode === 'preview' && body.textContent!.includes('+line 11') && !body.textContent!.includes('+line 12'))
        assert.ok(host.querySelector('.code-block-expand-bar') !== null && foldBtn.getAttribute('aria-label') === 'Expand code block')
        await actClick(foldBtn)
        assert.ok(wrap.dataset.foldMode === 'expanded' && body.textContent!.includes('+line 40'))
        // 头部没离开原位时绝不碰滚动位置
        assert.deepEqual(scrollWrites, [])
        // 在展开的长块里向下滚动后从 sticky 头部折叠：钉回头部，而不是让视口停在代码块下方的内容上
        scrollTop = 1400
        assert.ok(headerTop() === -20)
        await actClick(foldBtn)
        assert.ok(wrap.dataset.foldMode === 'preview' && headerTop() === -20)
        assert.deepEqual(scrollWrites, [1294])
        await actClick(host.querySelector<HTMLButtonElement>('button[aria-label*="Download"]')!)
        assert.equal(dlStub.calls.length, 2)
        await actClick(host.querySelector<HTMLButtonElement>('button.code-block-changes-btn')!)
        assert.deepEqual([cbStore.getNavSlice().workbenchTab, cbStore.getNavSlice().workbenchParams],
          ['plugin:builtin:changes/changes', { conversationId: 1, tab: 'plugin:builtin:changes/changes', params: { scope: 'working', file: 'src/feature.ts' } }])

        // 关联文件链接：普通点击不传 mode（宿主默认文件弹窗）；Shift / Ctrl 单击传 mode: 'pinned'
        await withFetchStub(async () => new Response(new Blob(['ok\n'], { type: 'text/plain; charset=utf-8' }), { status: 200 }), async () => {
          await actClick(host.querySelector<HTMLButtonElement>('button.code-block-change-link'))
          await waitForCondition(() => fileCalls.length === 1)
          await actClick(host.querySelector<HTMLButtonElement>('button.code-block-change-link'), { shiftKey: true })
          await waitForCondition(() => fileCalls.length === 2)
          await actClick(host.querySelector<HTMLButtonElement>('button.code-block-change-link'), { metaKey: true })
          await waitForCondition(() => fileCalls.length === 3)
        })
        const source = host.querySelector('button.code-block-change-link')
        assert.ok(fileCalls.every((call) => (call as { source?: HTMLElement }).source === source))
        assert.deepEqual(fileCalls.map(({ source: _source, ...request }) => request), [
          { conversationId: 1, path: 'src/feature.ts' },
          { conversationId: 1, path: 'src/feature.ts', mode: 'pinned' },
          { conversationId: 1, path: 'src/feature.ts', mode: 'pinned' },
        ])
      })
    } finally { dlStub.restore(); restoreOpenFile() }

    // pinElementViewportTop：内层滚到头时由外层补齐，非滚动祖先跳过
    const outer = Object.assign(document.createElement('div'), { className: 'pin-outer' }); outer.style.overflowY = 'auto'
    const middle = document.createElement('div')
    const inner = Object.assign(document.createElement('div'), { className: 'pin-inner' }); inner.style.overflowY = 'auto'
    const pinned = document.createElement('div')
    inner.appendChild(pinned); middle.appendChild(inner); outer.appendChild(middle); document.body.appendChild(outer)
    let innerTop = 200, outerTop = 500
    Object.defineProperty(inner, 'scrollTop', { configurable: true, get: () => innerTop, set: (v: number) => { innerTop = Math.max(0, v) } })
    Object.defineProperty(outer, 'scrollTop', { configurable: true, get: () => outerTop, set: (v: number) => { outerTop = Math.max(0, v) } })
    pinned.getBoundingClientRect = () => makeRect(0, 20, { top: 100 - innerTop - outerTop })
    pinElementViewportTop(pinned, -20)
    assert.deepEqual([innerTop, outerTop, pinned.getBoundingClientRect().top], [0, 120, -20])
    outer.remove()

    // TimelineHumanMessage context references
    const [conv, otherConv] = [makeConv(10), makeConv(11, { title: '另一个会话' })]
    const refs: ContextReference[] = [
      { ...workspaceFileRef(conv, 'src/main.ts'), range: { startLine: 10, endLine: 25 }, expectedRevision: 'a'.repeat(64), label: 'main.ts#L10-25' },
      { provider: 'builtin:mentions', kind: 'artifact', id: '10/art-42', range: { startLine: 2, endLine: 8 }, label: 'design.md', target: 'artifact:art-42' },
      { provider: CORE_CONVERSATION_REF_PROVIDER, kind: 'conversation', id: '11', label: '#11 会话' },
      { provider: 'third-party:notes', kind: 'note', id: 'screen:third-party/notes', label: 'Notes', target: 'screen:third-party/notes' },
    ]
    const refStore = makeTestStore({
      conversations: [conv, otherConv], primaryTarget: { kind: 'conversation', conversationId: conv.id },
      plugins: [{ id: 'builtin:mentions', name: 'Mentions', enabled: true, hooks: [], actions: [], tools: [] }],
      uiContributions: [{ pluginId: 'builtin:mentions', surface: 'screen', spec: { id: 'ok-screen', label: 'OK', client: { module: 's.tsx', export: 'S' } } }],
    })
    assert.deepEqual(resolveContextReferenceAction(refs[1]!, refStore.getSnapshot().plugins, refStore.getSnapshot().groupedUi), { kind: 'artifact', artifactId: 'art-42' })
    const item = buildTimelineItems([humanEntry(901, '请参考上下文', { references: refs })])[0]!
    assert.equal(item.kind, 'human')
    const mm = mockMatchMedia((q) => q.includes('min-width'))
    try {
      await withMountedRoot(e(HostStoreProviders, { value: refStore }, e('div', { 'data-helmx-panel': 'split' }, e(TimelineHumanMessage, { conversation: conv, item, onRequestEdit: () => {}, onForkFromHere: async () => {}, onWithdrawQueuedEdit: async () => {} }))), async ({ host }) => {
        assert.ok(host.querySelector('[role="link"][aria-disabled="true"]') !== null)
        const chipBtns = [...host.querySelectorAll<HTMLButtonElement>('button.msg-human-file-chip')]
        assert.equal(chipBtns.length, 3)
        await actClick(chipBtns[1]!)
        assert.equal(refStore.getNavSlice().rightOpen, false)
        assert.deepEqual(refStore.getNavSlice().activeModal, { kind: 'artifact', artifactId: 'art-42', conversationId: conv.id })
        await withFetchStub(async () => new Response('export const ok = 1\n', { headers: { 'x-helmx-file-revision': 'a'.repeat(64) } }), async () => {
          await actClick(chipBtns[0]!, { metaKey: true })
          await flushMacrotask(10)
        })
        assert.deepEqual(refStore.getNavSlice().rightStage.tabs.at(-1), { kind: 'file', conversationId: conv.id, path: 'src/main.ts', startLine: 10, endLine: 25, binding: workspaceBinding(conv), expectedRevision: 'a'.repeat(64) })
        assert.notEqual(refStore.getNavSlice().rightStage.previewKey, refStore.getNavSlice().rightStage.activeKey)
        await actClick(chipBtns[2]!, { ctrlKey: true })
        assert.deepEqual(refStore.getNavSlice().primaryTarget, { kind: 'conversation', conversationId: 11 })
      })
    } finally { mm.restore() }
  })
})
