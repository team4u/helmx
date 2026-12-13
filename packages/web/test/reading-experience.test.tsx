import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { KeepAliveBoundary, ModalMinimizedBar, ModalWindowProvider } from '@helmx/ui'
import {
  CORE_CONVERSATION_REF_PROVIDER,
  CORE_WORKSPACE_REF_PROVIDER,
  type ContextReference,
  type ConversationEntry,
  type ConversationSummary,
  type PluginSummary,
  type PluginUiContribution,
} from '@helmx/protocol'
import {
  CODE_BLOCK_AUTO_FOLD_LINES,
  CODE_BLOCK_COLLAPSE_OFFER_LINES,
  extractUnifiedDiffPaths,
  resolveCodeBlockChangeLink,
  resolveCodeBlockFoldState,
  suggestCodeDownloadFilename,
} from '../src/conversation/code-block-model.js'
import { resolveContextReferenceAction } from '../src/conversation/context-references.js'
import { findWorkspaceChangesWorkbenchTab } from '../src/conversation/workbench-model.js'
import { ConversationTimeline, type OutlineScrollRequest } from '../src/conversation/ConversationTimeline.js'
import { ConversationVisibilityContext } from '../src/conversation/conversation-visibility-context.js'
import { MarkdownView } from '../src/conversation/MarkdownView.js'
import { countNewTimelineMessages, resolveActiveReadingContext } from '../src/conversation/reading-context-model.js'
import { StandardCodeBlock } from '../src/conversation/StandardCodeBlock.js'
import { extractTableMetrics } from '../src/conversation/table-export-model.js'
import { TimelineHumanMessage } from '../src/conversation/TimelineHumanMessage.js'
import { buildTimelineItems } from '../src/conversation/timeline-model.js'
import { TurnTouchedFilesContext } from '../src/conversation/turn-touched-files-context.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { actClick, actKey, flushMacrotask, mountDomRoot } from './helpers/dom-harness.js'
import { withFetchStub } from './helpers/fetch-stub.js'
import { makeConversation } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const e = React.createElement
const enT = createWebTranslator('en')

function makeConv(id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return makeConversation(id, {
    title: '长文本阅读测试',
    cwd: '/workspace/demo',
    model: 'faux/model',
    completionSeq: 2,
    ...overrides,
  })
}

function humanEntry(
  id: string,
  text: string,
  extra: Record<string, unknown> = {},
): ConversationEntry {
  return {
    id,
    kind: 'helmx.input',
    data: { id: `in-${id}`, text, origin: 'human', ...extra },
    createdAt: 1000,
  }
}

function assistantEntry(id: string, text: string): ConversationEntry {
  return {
    id,
    kind: 'pi.assistant',
    model: [{ role: 'assistant', content: [{ type: 'text', text }] }],
  }
}

class FakeIO {
  static instances: FakeIO[] = []
  readonly targets = new Set<Element>()
  constructor(private readonly cb: (entries: unknown[]) => void) {
    FakeIO.instances.push(this)
  }
  observe(target: Element): void {
    this.targets.add(target)
  }
  unobserve(): void {}
  disconnect(): void {}
  deliver(entries: Array<{ target: Element; isIntersecting: boolean }>): void {
    this.cb(entries.map((entry) => ({ ...entry, intersectionRatio: entry.isIntersecting ? 1 : 0 })))
  }
}

function stubCreateObjectUrl(): { calls: Blob[]; restore: () => void } {
  const origCreate = URL.createObjectURL
  const origRevoke = URL.revokeObjectURL
  const origClick = HTMLAnchorElement.prototype.click
  const calls: Blob[] = []
  URL.createObjectURL = ((blob: Blob) => {
    calls.push(blob)
    return `blob:test/${calls.length}`
  }) as typeof URL.createObjectURL
  URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL
  HTMLAnchorElement.prototype.click = function () {}
  return {
    calls,
    restore: () => {
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
      HTMLAnchorElement.prototype.click = origClick
    },
  }
}

describe('reading-experience', () => {
  afterEach(() => {
    FakeIO.instances = []
  })

  test('pure models: reading-context, code-block-model, table-export, and changes capability guard', () => {
    const items = buildTimelineItems([
      humanEntry('1', '请先解释微内核与插件边界，再给出迁移方案。'),
      assistantEntry('2', '# 架构概览\n\n第一段\n\n## 扩展机制\n\n第二段'),
    ])
    const ctx = resolveActiveReadingContext(items, { entryId: '2', headingIndex: 1 }, enT)
    assert.ok(ctx !== undefined)
    assert.equal(ctx.question?.entryId, '1')
    assert.equal(ctx.question?.turnIndex, 1)
    assert.equal(ctx.turnHeadings.length, 2)
    assert.equal(ctx.activeHeadingText, '扩展机制')

    const nextItems = buildTimelineItems([
      humanEntry('1', '请先解释微内核与插件边界，再给出迁移方案。'),
      assistantEntry('2', '# 架构概览\n\n第一段\n\n## 扩展机制\n\n第二段'),
      humanEntry('3', '追问细节'),
      assistantEntry('4', '补充说明'),
    ])
    assert.equal(countNewTimelineMessages(items, nextItems), 2)

    const shortLines = Array.from({ length: CODE_BLOCK_COLLAPSE_OFFER_LINES - 1 }, (_, i) => `l${i}`).join('\n')
    const midLines = Array.from({ length: CODE_BLOCK_COLLAPSE_OFFER_LINES }, (_, i) => `l${i}`).join('\n')
    const longLines = Array.from({ length: CODE_BLOCK_AUTO_FOLD_LINES }, (_, i) => `l${i}`).join('\n')
    assert.equal(resolveCodeBlockFoldState(shortLines).offerCollapse, false)
    assert.equal(resolveCodeBlockFoldState(midLines).offerCollapse, true)
    assert.equal(resolveCodeBlockFoldState(midLines).defaultCollapsed, false)
    assert.equal(resolveCodeBlockFoldState(longLines).defaultCollapsed, true)
    assert.equal(resolveCodeBlockFoldState(longLines, { disableAutoFold: true }).defaultCollapsed, false)

    const diff = 'diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-a\n+b'
    assert.deepEqual(extractUnifiedDiffPaths(diff), ['src/app.ts'])
    assert.equal(suggestCodeDownloadFilename(diff, 'diff'), 'app.ts.diff')
    assert.equal(suggestCodeDownloadFilename('const x = 1', 'typescript'), 'snippet.ts')

    const touched = [
      {
        conversationId: 1,
        path: 'src/app.ts',
        displayPath: 'src/app.ts',
        outsideCwd: false,
        kind: 'edit' as const,
        addedLines: 3,
        removedLines: 1,
      },
    ]
    assert.equal(resolveCodeBlockChangeLink(diff, 'diff', touched)?.touchedFile?.addedLines, 3)
    assert.equal(resolveCodeBlockChangeLink('// src/app.ts\nconst x = 1', 'ts', touched)?.path, 'src/app.ts')
    assert.equal(resolveCodeBlockChangeLink('const x = 1', 'ts', touched), null)

    const decoyPlugin: PluginSummary = {
      id: 'third-party-changes',
      name: 'Fake Changes',
      enabled: true,
      hooks: [],
      actions: [],
      tools: [],
    }
    const realChangesPlugin: PluginSummary = {
      id: 'builtin:changes',
      name: 'Changes',
      enabled: true,
      hooks: [],
      actions: ['inspect_workspace', 'inspect_workspace_file'],
      tools: [],
    }
    const panelContributions: PluginUiContribution[] = [
      {
        pluginId: 'third-party-changes',
        surface: 'workbench.panel',
        spec: {
          id: 'changes',
          label: 'Decoy',
          icon: 'file-diff',
          order: 1,
          layout: 'full-bleed',
          preferredWidth: 'wide',
          client: { module: 'index.tsx', export: 'Decoy' },
        },
      },
      {
        pluginId: 'builtin:changes',
        surface: 'workbench.panel',
        spec: {
          id: 'changes',
          label: 'Changes',
          icon: 'file-diff',
          order: 25,
          layout: 'full-bleed',
          preferredWidth: 'wide',
          purpose: 'workspace-changes',
          client: { module: 'workbench.tsx', export: 'ChangesWorkbenchPanel' },
        },
      },
    ]
    const fakeStore = makeTestStore({
      plugins: [decoyPlugin, realChangesPlugin],
      uiContributions: panelContributions,
    })
    assert.equal(
      findWorkspaceChangesWorkbenchTab({ groupedUi: fakeStore.getSnapshot().groupedUi, plugins: [decoyPlugin] }),
      undefined,
      'decoy plugin claiming spec.id === changes without inspection actions must be rejected',
    )
    assert.equal(
      findWorkspaceChangesWorkbenchTab({ groupedUi: fakeStore.getSnapshot().groupedUi, plugins: [decoyPlugin, realChangesPlugin] }),
      'plugin:builtin:changes/changes',
    )

    const table = document.createElement('table')
    table.innerHTML =
      '<thead><tr><th>Col A</th><th>"Quoted", B</th></tr></thead><tbody><tr><td>1</td><td>a, b</td></tr></tbody>'
    const metrics = extractTableMetrics(table)
    assert.equal(metrics.rows, 2)
    assert.equal(metrics.cols, 2)
    assert.equal(metrics.csv, 'Col A,"""Quoted"", B"\n1,"a, b"')
    table.rows[1]!.cells[0]!.textContent = 'before\rafter\r\nnext\nlast'
    assert.equal(extractTableMetrics(table).csv, 'Col A,"""Quoted"", B"\nbefore after next last,"a, b"')
  })

  test('counts only tail entries when history prepends, compaction ends, and steered input rekeys a turn', () => {
    const prevEntries = [humanEntry('ask', 'Current question'), assistantEntry('reply', 'Answer')]
    const older = [humanEntry('earlier', 'Earlier question'), assistantEntry('earlier-reply', 'Earlier answer')]
    const newInput = humanEntry('steer', 'New context', { origin: 'agent' })
    const prevItems = buildTimelineItems(prevEntries, { compacting: true })
    const settled = prevItems.find((item) => item.kind === 'assistant')!
    const [question] = prevItems
    const [steer] = buildTimelineItems([newInput])
    assert.ok(settled.kind === 'assistant' && question !== undefined && steer !== undefined)
    const split = { ...settled, key: `turn:${steer.key}` }
    assert.equal(countNewTimelineMessages(prevItems, [question, settled, steer, split], prevEntries, [...prevEntries, newInput]), 1)
    assert.equal(countNewTimelineMessages(prevItems, [question, steer, split], prevEntries, [...prevEntries, newInput]), 1)
    assert.equal(countNewTimelineMessages(
      prevItems, [...buildTimelineItems(older), question, steer, split], prevEntries, [...older, ...prevEntries, newInput],
    ), 1)
    const unsaved = { ...settled, entryIds: [], live: true }
    assert.equal(countNewTimelineMessages([question, unsaved], [question, unsaved, steer, {
      ...split, entryIds: [], live: true, turnKey: unsaved.key,
    }]), 1)
  })

  test('ConversationTimeline reading bar: sticky question, long-reply outline popover, jump & return point', async () => {
    const entries: ConversationEntry[] = [
      humanEntry('101', '核心问题是长对话定位与返回'),
      assistantEntry('102', '# 第一章\n\n背景\n\n## 第二章\n\n深入方案\n\n## 第三章\n\n验证收口'),
    ]
    const conv = makeConv(201)
    const store = makeTestStore({
      conversations: [conv],
      conversationDetails: { [conv.id]: { ...conv, entries } },
    })

    const savedIO = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver
    ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver =
      FakeIO as unknown as typeof IntersectionObserver
    const origGBCR = Element.prototype.getBoundingClientRect
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView
    const scrolledEls: HTMLElement[] = []
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolledEls.push(this)
    }

    let scrollTop = 0
    let historyHeight = 0
    try {
      const mounted = await mountDomRoot(
        e(
          HostStoreProviders,
          { value: store },
          e(ConversationTimeline, {
            conversation: conv,
            detailEntries: entries,
            onRequestEdit: () => {},
          }),
        ),
      )
      try {
        const scroller = mounted.host.querySelector<HTMLElement>('.timeline-scroll')!
        const qWrap = mounted.host.querySelector<HTMLElement>('[data-entry-id="101"]')!
        const aWrap = mounted.host.querySelector<HTMLElement>('[data-entry-id="102"]')!
        const headings = [...aWrap.querySelectorAll<HTMLElement>('.msg-ai-body h1, .msg-ai-body h2')]
        assert.equal(headings.length, 3)

        Object.defineProperties(scroller, {
          scrollHeight: { configurable: true, get: () => 5000 },
          clientHeight: { configurable: true, get: () => 600 },
          scrollTop: {
            configurable: true,
            get: () => scrollTop,
            set: (v: number) => {
              scrollTop = Math.max(0, Math.min(v, 4400))
            },
          },
        })
        scroller.scrollTo = ((opts?: ScrollToOptions) => {
          if (opts?.top !== undefined) scrollTop = opts.top
        }) as HTMLElement['scrollTo']

        Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
          if (this === scroller) {
            return { top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
          }
          if (this === qWrap) {
            const top = 0 - scrollTop
            return { top, bottom: top + 120, left: 0, right: 800, width: 800, height: 120, x: 0, y: top, toJSON: () => ({}) } as DOMRect
          }
          if (this === headings[0]) {
            const top = 160 - scrollTop
            return { top, bottom: top + 28, left: 0, right: 800, width: 800, height: 28, x: 0, y: top, toJSON: () => ({}) } as DOMRect
          }
          if (this === headings[1]) {
            const top = 800 + historyHeight - scrollTop
            return { top, bottom: top + 28, left: 0, right: 800, width: 800, height: 28, x: 0, y: top, toJSON: () => ({}) } as DOMRect
          }
          if (this === headings[2]) {
            const top = 1600 - scrollTop
            return { top, bottom: top + 28, left: 0, right: 800, width: 800, height: 28, x: 0, y: top, toJSON: () => ({}) } as DOMRect
          }
          return origGBCR.call(this)
        }

        // Scroll up past question (`bottom = 120 - 820 = -700 <= 40`)
        scrollTop = 820
        await act(async () => {
          const wheel = new Event('wheel', { bubbles: true })
          Object.defineProperty(wheel, 'deltaY', { value: -120 })
          scroller.dispatchEvent(wheel)
          scroller.dispatchEvent(new Event('scroll'))
          FakeIO.instances.at(-1)?.deliver([
            { target: qWrap, isIntersecting: true },
            { target: aWrap, isIntersecting: true },
          ])
        })
        await flushMacrotask(30)

        const qBtn = mounted.host.querySelector<HTMLButtonElement>('.timeline-reading-question-btn')
        assert.ok(qBtn !== null, 'reading bar shows sticky question when question scrolled out of view')
        assert.match(qBtn.textContent ?? '', /核心问题是长对话定位与返回/)

        const sectionBtn = mounted.host.querySelector<HTMLButtonElement>('.timeline-reading-section-btn')
        assert.ok(sectionBtn !== null, 'reading bar shows reply outline trigger for >=2 headings')
        assert.match(sectionBtn.textContent ?? '', /第二章/)

        await actClick(sectionBtn)
        const options = [...document.querySelectorAll<HTMLButtonElement>('.timeline-reading-outline-list [role="option"]')]
        assert.equal(options.length, 3)

        // Keyboard navigate from 第二章 (idx 1) down to 第三章 (idx 2) and select via Enter
        const listPopover = document.querySelector<HTMLElement>('.timeline-reading-outline-popover')!
        await actKey(listPopover, 'ArrowDown')
        await actKey(listPopover, 'Enter')
        assert.ok(scrolledEls.at(-1) === headings[2])

        const returnBtn = mounted.host.querySelector<HTMLButtonElement>('.timeline-reading-return-btn')
        assert.ok(returnBtn !== null, 'return button appears after reading jump')
        assert.ok(returnBtn.querySelector('svg.lucide-corner-up-left') !== null, 'return button renders corner-up-left icon')
        historyHeight = 240
        scrollTop = 1600
        await actClick(returnBtn)
        assert.equal(scrollTop, 1060, 'return follows the original heading after layout above it changes')
        assert.ok(mounted.host.querySelector('.timeline-reading-return-btn') === null)
      } finally {
        mounted.unmount()
      }
    } finally {
      ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = savedIO
      Element.prototype.getBoundingClientRect = origGBCR
      HTMLElement.prototype.scrollIntoView = origScrollIntoView
    }
  })

  test('ConversationTimeline unread pill: ignores loadEarlier prepend, surfaces new message count in 33..240px zone, error notice & card reveal', async () => {
    const conv = makeConv(202, { status: 'error' })
    const e1 = humanEntry('10', '最早一问')
    const e2 = assistantEntry('11', '较早回答')
    const e3 = humanEntry('12', '当前提问')
    const e4 = assistantEntry('13', '当前回答')
    const entries: ConversationEntry[] = [e3, e4]
    const store = makeTestStore({
      conversations: [conv],
      conversationDetails: { [conv.id]: { ...conv, entries } },
    })

    const mounted = await mountDomRoot(
      e(
        HostStoreProviders,
        { value: store },
        e(ConversationTimeline, {
          conversation: conv,
          detailEntries: entries,
          onRequestEdit: () => {},
        }),
      ),
    )
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView
    const scrolled: HTMLElement[] = []
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this)
    }

    try {
      const scroller = mounted.host.querySelector<HTMLElement>('.timeline-scroll')!
      let scrollTop = 880
      Object.defineProperties(scroller, {
        scrollHeight: { configurable: true, get: () => 1600 },
        clientHeight: { configurable: true, get: () => 600 },
        scrollTop: {
          configurable: true,
          get: () => scrollTop,
          set: (v: number) => {
            scrollTop = Math.max(0, Math.min(v, 1000))
          },
        },
      })
      scroller.scrollTo = ((opts?: ScrollToOptions) => {
        if (opts?.top !== undefined) scrollTop = opts.top
      }) as HTMLElement['scrollTo']

      // Move up so distanceFromBottom = 120 (within 33..240px near-bottom zone)
      await act(async () => {
        const wheel = new Event('wheel', { bubbles: true })
        Object.defineProperty(wheel, 'deltaY', { value: -120 })
        scroller.dispatchEvent(wheel)
        scrollTop = 880
        scroller.dispatchEvent(new Event('scroll'))
      })
      assert.ok(mounted.host.querySelector('.timeline-scroll-bottom-btn') === null, 'no pill when idle at 120px')

      // Prepend older history while scrolled up -> MUST NOT show unread updates
      const prepended = [e1, e2, e3, e4]
      await mounted.rerender(
        e(
          HostStoreProviders,
          { value: store },
          e(ConversationTimeline, {
            conversation: conv,
            detailEntries: prepended,
            onRequestEdit: () => {},
          }),
        ),
      )
      assert.ok(
        mounted.host.querySelector('.timeline-scroll-bottom-btn') === null,
        'loadEarlier/prepend must not falsely trigger new-updates pill',
      )

      // Append 2 real incoming messages (trigger/assistant, not human send) while scrolled 120px from bottom -> shows count pill
      const appended = [
        ...prepended,
        {
          id: '14',
          kind: 'helmx.input' as const,
          data: { id: 'in-14', text: '定时触发更新', origin: 'trigger' as const },
          createdAt: 1000,
        },
        assistantEntry('15', '新回复'),
      ]
      await mounted.rerender(
        e(
          HostStoreProviders,
          { value: store },
          e(ConversationTimeline, {
            conversation: conv,
            detailEntries: appended,
            onRequestEdit: () => {},
          }),
        ),
      )
      const pill = mounted.host.querySelector<HTMLButtonElement>('.timeline-scroll-bottom-btn--pill')
      assert.ok(pill !== null, 'new updates pill becomes visible inside 33..240px when unread updates arrive')
      assert.match(pill.textContent ?? '', /2/)

      // Clicking pill clears unread count & hides pill
      await actClick(pill)
      assert.ok(mounted.host.querySelector('.timeline-scroll-bottom-btn') === null)

      // Highlighting an unmatched entry on an error conversation falls back to scrolling TurnErrorNotice
      await act(async () => {
        store.actions.openTarget({ kind: 'conversation', conversationId: conv.id }, { highlightEntryId: 'missing-error-entry' })
      })
      await flushMacrotask(10)
      const errWrap = mounted.host.querySelector<HTMLElement>('.timeline-error-notice-wrap')!
      assert.ok(scrolled.includes(errWrap), 'error notice fallback scrolled into view')

      // Outline jump with cardId dispatches helmx:reveal-outline-card
      const aWrap = mounted.host.querySelector<HTMLElement>('[data-entry-id="15"]')!
      const revealPayloads: unknown[] = []
      aWrap.addEventListener('helmx:reveal-outline-card', (ev) => {
        revealPayloads.push((ev as CustomEvent).detail)
      })
      const req: OutlineScrollRequest = { entryId: '15', cardId: 'batch-tool-1', tick: 1 }
      await mounted.rerender(
        e(
          HostStoreProviders,
          { value: store },
          e(ConversationTimeline, {
            conversation: conv,
            detailEntries: appended,
            outlineScrollRequest: req,
            onRequestEdit: () => {},
          }),
        ),
      )
      assert.deepEqual(revealPayloads, [{ cardId: 'batch-tool-1' }])
    } finally {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView
      mounted.unmount()
    }
  })

  test('MarkdownView wide table: hidden on narrow tables, expands dockable fullscreen ModalDialog & CSV export on wide tables', async () => {
    const store = makeTestStore()
    const md = '| A | B | C | D |\n|---|---|---|---|\n| 1 | 2 | 3 | "hi,all" |'
    const tree = (text: string) => e(HostStoreProviders, { value: store }, e(MarkdownView, { text, conversationId: 1, streaming: true }))
    const mounted = await mountDomRoot(tree(md))
    const dlStub = stubCreateObjectUrl()
    try {
      const scroller = mounted.host.querySelector<HTMLElement>('.msg-md-table-scroll')!
      Object.defineProperties(scroller, {
        clientWidth: { configurable: true, get: () => 280 },
        scrollWidth: { configurable: true, get: () => 680 },
        scrollLeft: { configurable: true, get: () => 0 },
      })
      await act(async () => {
        window.dispatchEvent(new Event('resize'))
      })

      const expandBtn = mounted.host.querySelector<HTMLButtonElement>('.msg-md-table-expand-btn')
      assert.ok(expandBtn !== null, 'wide table action bar renders when scrollWidth > clientWidth + 2')
      await actClick(expandBtn)

      const modal = document.querySelector<HTMLElement>('.helmx-modal-fullscreen')
      assert.ok(modal !== null, 'fullscreen wide-table modal opens')
      const scrollRegion = modal.querySelector<HTMLElement>('.msg-md-table-modal-scroll')!
      assert.equal(scrollRegion.dataset.freezeFirstCol, 'true')

      const toggleChips = [...modal.querySelectorAll<HTMLButtonElement>('.helmx-toggle-chip')]
      assert.equal(toggleChips.length, 2)
      await actClick(toggleChips[0]!)
      assert.equal(scrollRegion.dataset.freezeFirstCol, undefined)
      await actClick(toggleChips[1]!)
      assert.equal(scrollRegion.dataset.wrapCells, 'true')
      await mounted.rerender(tree(`${md}\n| 4 | 5 | 6 | streamed |`))
      assert.ok(document.querySelector('.helmx-modal-fullscreen') === modal)
      assert.match(modal.textContent ?? '', /4 cols × 3 rows/)
      assert.match(scrollRegion.textContent ?? '', /streamed/)

      const downloadBtn = [...modal.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.getAttribute('aria-label')?.includes('Download CSV'),
      )
      assert.ok(downloadBtn !== undefined)
      await actClick(downloadBtn)
      assert.equal(dlStub.calls.length, 1)
      assert.match(dlStub.calls[0]!.type, /text\/csv/)
      assert.equal(await dlStub.calls[0]!.text(), 'A,B,C,D\n1,2,3,"""hi,all"""\n4,5,6,streamed')
    } finally {
      dlStub.restore()
      mounted.unmount()
    }
  })

  test('wide table closes on Activity hide and inert split, unregisters minimized windows and returns focus', async () => {
    const store = makeTestStore()
    const md = '| Name | Result |\n|---|---|\n| 1 | Wide |'
    const tree = (staged: boolean, inert = false) => e(
      HostStoreProviders, { value: store },
      e(ModalWindowProvider, null,
        e(KeepAliveBoundary, { active: staged,
          children: e(ConversationVisibilityContext.Provider, { value: { conversationId: 1, staged } },
            e('section', { inert, 'data-conversation-staged': staged ? 'true' : 'false' },
              e(MarkdownView, { text: md, conversationId: 1 }),
            ),
          ),
        }),
        e('button', { type: 'button', 'data-helmx-panel': 'primary', tabIndex: 0 }, 'Other pane'),
        e(ModalMinimizedBar),
      ),
    )
    const mounted = await mountDomRoot(tree(true))
    try {
      const scroller = mounted.host.querySelector<HTMLElement>('.msg-md-table-scroll')!
      Object.defineProperties(scroller, { clientWidth: { value: 280 }, scrollWidth: { value: 680 } })
      await act(async () => { window.dispatchEvent(new Event('resize')) })
      const expand = mounted.host.querySelector<HTMLButtonElement>('.msg-md-table-expand-btn')!
      const expandTable = async () => {
        await act(async () => expand.focus())
        await actClick(expand)
        assert.ok(document.querySelector('.helmx-modal-fullscreen') !== null)
      }
      await expandTable()
      await mounted.rerender(tree(false))
      assert.ok(document.querySelector('.helmx-modal-fullscreen') === null)
      await act(async () => { await flushMacrotask() })
      assert.ok(document.activeElement === mounted.host.querySelector('[data-helmx-panel]'))
      await mounted.rerender(tree(true))
      assert.ok(document.querySelector('.helmx-modal-fullscreen') === null, 'waking does not reopen the table')
      await expandTable()
      const minimize = document.querySelector<HTMLButtonElement>('.helmx-modal-fullscreen button[aria-label="Minimize"]')!
      assert.ok(minimize !== null)
      await actClick(minimize)
      assert.ok(document.querySelector('[data-modal-restore-id]') !== null)
      await mounted.rerender(tree(true, true))
      await act(async () => { await flushMacrotask() })
      assert.ok(document.querySelector('[data-modal-restore-id]') === null)
      await mounted.rerender(tree(true))
      await expandTable()
    } finally {
      mounted.unmount()
    }
  })

  test('StandardCodeBlock: preview auto-fold >=36 lines, collapse/download, touched-file & safe changes workbench jump', async () => {
    const realChangesPlugin: PluginSummary = {
      id: 'builtin:changes',
      name: 'Changes',
      enabled: true,
      hooks: [],
      actions: ['inspect_workspace', 'inspect_workspace_file'],
      tools: [],
    }
    const store = makeTestStore({
      conversations: [makeConv(1)],
      plugins: [realChangesPlugin],
      uiContributions: [
        {
          pluginId: 'builtin:changes',
          surface: 'workbench.panel',
          spec: {
            id: 'changes',
            label: 'Changes',
            icon: 'file-diff',
            order: 25,
            layout: 'full-bleed',
            preferredWidth: 'wide',
            purpose: 'workspace-changes',
            client: { module: 'workbench.tsx', export: 'ChangesWorkbenchPanel' },
          },
        },
      ],
    })
    const dlStub = stubCreateObjectUrl()
    const longDiff = [
      '--- a/src/feature.ts',
      '+++ b/src/feature.ts',
      '@@ -1,3 +1,3 @@',
      ...Array.from({ length: 40 }, (_, i) => `+line ${i + 1}`),
    ].join('\n')

    const mounted = await mountDomRoot(
      e(
        HostStoreProviders,
        { value: store },
        e(
          TurnTouchedFilesContext.Provider,
          {
            value: [
              {
                conversationId: 1,
                path: 'src/feature.ts',
                displayPath: 'src/feature.ts',
                outsideCwd: false,
                kind: 'edit' as const,
                addedLines: 40,
                removedLines: 0,
              },
            ],
          },
          e(StandardCodeBlock, { language: 'diff', code: longDiff, conversationId: 1 }),
        ),
      ),
    )
    try {
      const wrap = mounted.host.querySelector<HTMLElement>('.code-block-wrap')!
      assert.equal(wrap.dataset.foldMode, 'preview', 'long block defaults to preview fold')
      assert.ok(mounted.host.querySelector('.code-block-line-meta')?.textContent?.includes('43'))
      const expandBar = mounted.host.querySelector<HTMLButtonElement>('.code-block-expand-bar')
      assert.ok(expandBar !== null)

      await actClick(expandBar)
      assert.equal(wrap.dataset.foldMode, 'expanded')

      const dlBtn = mounted.host.querySelector<HTMLButtonElement>('button[aria-label*="Download"]')!
      await actClick(dlBtn)
      assert.equal(dlStub.calls.length, 1)

      const changesBtn = mounted.host.querySelector<HTMLButtonElement>('button.code-block-changes-btn')!
      assert.ok(changesBtn !== null)
      await actClick(changesBtn)
      const nav = store.getNavSlice()
      assert.equal(nav.workbenchTab, 'plugin:builtin:changes/changes')
      assert.deepEqual(nav.workbenchParams, {
        conversationId: 1,
        tab: 'plugin:builtin:changes/changes',
        params: { scope: 'working', file: 'src/feature.ts' },
      })
    } finally {
      dlStub.restore()
      mounted.unmount()
    }
  })

  test('TimelineHumanMessage context references: artifact preview, workspace #L, Mod+Click pin, split pane & disabled screen degradation', async () => {
    const conv = makeConv(10)
    const otherConv = makeConv(11, { title: '另一个会话' })
    const refs: ContextReference[] = [
      { provider: CORE_WORKSPACE_REF_PROVIDER, id: 'src/main.ts#L10-L25', label: 'main.ts#L10-25' },
      { provider: 'builtin:mentions', id: 'artifact:art-42', label: 'design.md', target: 'artifact:art-42#L2-L8' },
      { provider: CORE_CONVERSATION_REF_PROVIDER, id: '11', label: '#11 会话' },
      { provider: 'third-party:notes', id: 'screen:third-party/notes', label: 'Notes', target: 'screen:third-party/notes' },
    ]
    const store = makeTestStore({
      conversations: [conv, otherConv],
      primaryTarget: { kind: 'conversation', conversationId: conv.id },
      plugins: [{ id: 'builtin:mentions', name: 'Mentions', enabled: true, hooks: [], actions: [], tools: [] }],
      uiContributions: [
        {
          pluginId: 'builtin:mentions',
          surface: 'screen',
          spec: { id: 'ok-screen', label: 'OK', client: { module: 's.tsx', export: 'S' } },
        },
      ],
    })

    // Also unit check resolveContextReferenceAction on artifact:#L
    assert.deepEqual(
      resolveContextReferenceAction(refs[1]!, store.getSnapshot().plugins, store.getSnapshot().groupedUi),
      { kind: 'artifact', artifactId: 'art-42' },
    )

    const item = buildTimelineItems([
      humanEntry('901', '请参考上下文', { references: refs }),
    ])[0]!
    assert.equal(item.kind, 'human')

    const origMatchMedia = window.matchMedia
    window.matchMedia = ((query: string) => ({
      matches: query.includes('min-width'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia
    const mounted = await mountDomRoot(
      e(
        HostStoreProviders,
        { value: store },
        e(
          'div',
          { 'data-helmx-panel': 'split' },
          e(TimelineHumanMessage, {
            conversation: conv,
            item,
            onRequestEdit: () => {},
            onForkFromHere: async () => {},
            onWithdrawQueuedEdit: async () => {},
          }),
        ),
      ),
    )
    try {
      const disabledLink = mounted.host.querySelector<HTMLElement>('[role="link"][aria-disabled="true"]')
      assert.ok(disabledLink !== null, 'missing/disabled plugin screen target degrades to aria-disabled="true"')

      const chipButtons = [...mounted.host.querySelectorAll<HTMLButtonElement>('button.msg-human-file-chip')]
      assert.equal(chipButtons.length, 3)

      // Artifact ref click opens artifact preview tab on right stage
      await actClick(chipButtons[1]!)
      const navAfterArtifact = store.getNavSlice()
      assert.equal(navAfterArtifact.rightOpen, true)
      assert.deepEqual(navAfterArtifact.rightStage.tabs[0], {
        kind: 'artifact',
        artifactId: 'art-42',
        conversationId: conv.id,
      })

      // Mod+Click workspace ref opens & pins tab on right stage with line range
      await withFetchStub(
        async () =>
          new Response(
            JSON.stringify({
              ok: true,
              workspacePath: 'src/main.ts',
              resolvedPath: 'src/main.ts',
              insideCwd: true,
              content: 'export const ok = 1\n',
              mime: 'text/typescript',
              size: 20,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        async () => {
          await actClick(chipButtons[0]!, { metaKey: true })
          await flushMacrotask(10)
        },
      )
      const navAfterWs = store.getNavSlice()
      assert.deepEqual(navAfterWs.rightStage.tabs.at(-1), {
        kind: 'file',
        conversationId: conv.id,
        path: 'src/main.ts',
        startLine: 10,
        endLine: 25,
      })
      assert.notEqual(
        navAfterWs.rightStage.previewKey,
        navAfterWs.rightStage.activeKey,
        'Mod+Click pins workspace preview tab without marking active tab as preview',
      )

      // Conversation ref click opens split view
      await actClick(chipButtons[2]!)
      assert.deepEqual(store.getNavSlice().rightTarget, {
        kind: 'conversation',
        conversationId: 11,
      })
    } finally {
      window.matchMedia = origMatchMedia
      mounted.unmount()
    }
  })
})
