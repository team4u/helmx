/**
 * DOM & helper tests covering P0/P1/P2 WebUI message rendering and interaction
 * improvements across mobile and desktop:
 * - Narrow-viewport fork opening (no forced split <= 860px vs desktop split);
 * - Markdown GFM task lists, local ImageLightboxModal, nested link button guard;
 * - CodeBlock soft-wrap toggle and Markdown table horizontal overflow fade attrs;
 * - Bash copy gate and Edit/Write/Read clickable workspace paths;
 * - ThinkingRow explicit userOverride preservation & streaming stick-to-bottom;
 * - Timeline scroll-bottom pill, editing entry highlight, long-human clamp,
 *   attachment-only human pill/copy omission, lastEditableHumanInput;
 * - AssistantTurnView multi-segment Copy all + Radix metadata popover;
 * - Composer image thumbnail preview + pure-attachment-only send enablement.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationSummary, Profile, ToolEditDiff } from '@helmx/protocol/browser'
import {
  ensureHappyDom,
  flushMacrotask,
  flushMicrotasks,
  mountDomRoot,
  resetHappyDom,
  waitForCondition,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { makeTestStore, type TestStoreOverrides } from './helpers/store.js'
import { firstChangedDiffLine } from '../src/conversation/tool-body-model.js'
import {
  EMPTY_STANDBY_DRAFT,
  resetStandbyDrafts,
  type StandbyDraftState,
} from '../src/conversation/standby-model.js'
import {
  lastEditableHumanInput,
  shouldClampSettledHumanText,
  type AssistantTurn,
  type EditRequestTarget,
  type HumanInputItem,
} from '../src/conversation/timeline-model.js'

ensureHappyDom()

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { conversationsApi } = await import('../src/lib/api.js')
const { useTimelineEntryActions } = await import('../src/conversation/timeline-actions.js')
const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
const { StandardCodeBlock } = await import('../src/conversation/StandardCodeBlock.js')
const { ToolExpandedBody } = await import('../src/conversation/ToolExpandedBody.js')
const { ThinkingRow } = await import('../src/conversation/TimelineRows.js')
const { ConversationTimeline } = await import('../src/conversation/ConversationTimeline.js')
const { TimelineHumanMessage } = await import('../src/conversation/TimelineHumanMessage.js')
const { AssistantTurnView } = await import('../src/conversation/AssistantTurn.js')
const { ComposerInputShell } = await import('../src/conversation/ComposerInputShell.js')
const { ComposerSendControls } = await import('../src/conversation/ComposerSendControls.js')
const { StandbyComposer } = await import('../src/conversation/agent-standby/StandbyComposer.js')
const { ImageLightboxModal } = await import('../src/conversation/ImageLightboxModal.js')
const { FilePreviewBody } = await import('../src/conversation/FilePreviewBody.js')

const e = React.createElement
const mountedRoots: MountedDomRoot[] = []

function makeConversation(overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id: 1,
    title: 'Test Conversation',
    profileId: 'assistant',
    tags: [],
    cwd: '/repo',
    model: 'openai/gpt-5',
    thinkingLevel: 'off',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_060_000,
    ...overrides,
  }
}

function makeMountedStore(overrides: TestStoreOverrides = {}) {
  const conv = makeConversation()
  return makeTestStore({
    locale: 'en',
    conversations: [conv],
    conversationDetails: { 1: { ...conv, entries: [] } },
    ...overrides,
  })
}

async function mountWithStore(
  node: React.ReactElement,
  overrides: TestStoreOverrides = {},
) {
  const store = makeMountedStore(overrides)
  const mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, node))
  mountedRoots.push(mounted)
  await flushMicrotasks()
  return { store, ...mounted }
}

describe('WebUI conversation UX improvements', () => {
  afterEach(() => {
    for (const root of mountedRoots.splice(0)) {
      root.unmount()
    }
    resetStandbyDrafts()
    resetHappyDom()
  })

  it('forks into main pane on narrow <= 860px viewport and splits on desktop', async () => {
    const origMatchMedia = window.matchMedia
    const origFork = conversationsApi.fork
    let isNarrow = true

    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (query: string) => ({
        matches: isNarrow && query.includes('860px'),
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    })
    ;(conversationsApi as unknown as { fork: typeof conversationsApi.fork }).fork = async () =>
      makeConversation({ id: 99, title: 'Forked Thread' })

    try {
      const conv = makeConversation()
      const store = makeMountedStore({
        conversations: [conv],
        rightTarget: null,
      })
      const openCalls: Array<{ target: unknown; opts: unknown }> = []
      const origOpenTarget = store.actions.openTarget
      ;(store.actions as unknown as { openTarget: (t: unknown, o?: unknown) => void }).openTarget = (
        target,
        opts,
      ) => {
        openCalls.push({ target, opts })
        origOpenTarget(target as Parameters<typeof origOpenTarget>[0], opts as Parameters<typeof origOpenTarget>[1])
      }

      let triggerFork: ((entryId: string) => Promise<void>) | undefined
      function Harness() {
        const actions = useTimelineEntryActions(conv, () => {})
        triggerFork = actions.forkFromHere
        return e('div', null, 'harness')
      }

      const mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(Harness)))
      mountedRoots.push(mounted)
      await flushMicrotasks()

      await act(async () => {
        await triggerFork?.('e1')
      })
      assert.deepEqual(openCalls[0], {
        target: { kind: 'conversation', conversationId: 99 },
        opts: { split: false },
      })

      isNarrow = false
      await act(async () => {
        await triggerFork?.('e2')
      })
      assert.deepEqual(openCalls[1], {
        target: { kind: 'conversation', conversationId: 99 },
        opts: { split: true },
      })
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, value: origMatchMedia })
      ;(conversationsApi as unknown as { fork: typeof conversationsApi.fork }).fork = origFork
    }
  })

  it('renders GFM task lists, opens local ImageLightboxModal, and avoids button-in-link nesting', async () => {
    const markdown = [
      '- [x] Completed check',
      '- [ ] Pending check',
      '',
      '![Architecture](https://example.com/arch.png)',
      '',
      '[![Linked Thumb](https://example.com/thumb.png)](https://example.com/target)',
    ].join('\n')

    const { store, host } = await mountWithStore(
      e(MarkdownView, { text: markdown, conversationId: 1 }),
    )

    const taskList = host.querySelector('ul.contains-task-list')
    assert.ok(taskList !== null, 'GFM task list container rendered')
    const taskCheckboxes = host.querySelectorAll('li.task-list-item input[type="checkbox"]')
    assert.equal(taskCheckboxes.length, 2)
    assert.equal((taskCheckboxes[0] as HTMLInputElement).checked, true)
    assert.equal((taskCheckboxes[1] as HTMLInputElement).checked, false)

    // Linked image stays a plain <img> inside <a> — no nested <button>
    const outerLink = host.querySelector('a[href="https://example.com/target"]')
    assert.ok(outerLink !== null, 'outer link rendered')
    assert.ok(outerLink.querySelector('button') === null)
    assert.ok(outerLink.querySelector('img[alt="Linked Thumb"]') !== null)

    // Standalone external image wraps in .msg-md-img-btn and opens local lightbox
    const imgBtn = host.querySelector('button.msg-md-img-btn') as HTMLButtonElement | null
    assert.ok(imgBtn !== null, 'external standalone image button rendered')

    await act(async () => {
      imgBtn.click()
      await flushMicrotasks()
    })

    const lightboxStage = document.body.querySelector('.image-lightbox-stage')
    assert.ok(lightboxStage !== null, 'local ImageLightboxModal opened in portal')
    assert.equal(store.getSnapshot().activeModal, null, 'URL-hash activeModal unchanged')

    const openOrigLink = document.body.querySelector('a.image-lightbox-open-link') as HTMLAnchorElement | null
    assert.equal(openOrigLink?.getAttribute('href'), 'https://example.com/arch.png')
  })

  it('toggles soft line wrap in StandardCodeBlock and updates MarkdownTableWrap overflow attrs', async () => {
    const code = 'const veryLongLine = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"'
    const md = [
      '| ColA | ColB | ColC |',
      '| --- | --- | --- |',
      '| 1 | 2 | 3 |',
    ].join('\n')

    const { host } = await mountWithStore(
      e('div', null,
        e(StandardCodeBlock, { language: 'ts', code }),
        e(MarkdownView, { text: md, conversationId: 1 }),
      ),
    )

    const wrapBtn = host.querySelector('button.code-block-wrap-btn') as HTMLButtonElement | null
    const pre = host.querySelector('.code-block-wrap pre')
    assert.ok(wrapBtn !== null && pre !== null)
    assert.equal(wrapBtn.getAttribute('aria-pressed'), 'false')
    assert.equal(pre.classList.contains('code-block-pre-wrap'), false)

    await act(async () => {
      wrapBtn.click()
      await flushMicrotasks()
    })
    assert.equal(wrapBtn.getAttribute('aria-pressed'), 'true')
    assert.equal(pre.classList.contains('code-block-pre-wrap'), true)

    const tableWrap = host.querySelector('.msg-md-table-wrap')
    const tableScroll = host.querySelector('.msg-md-table-scroll') as HTMLDivElement | null
    assert.ok(tableWrap !== null && tableScroll !== null, 'table wrapped in overflow container')

    let currentScrollLeft = 0
    Object.defineProperties(tableScroll, {
      clientWidth: { configurable: true, get: () => 200 },
      scrollWidth: { configurable: true, get: () => 500 },
      scrollLeft: {
        configurable: true,
        get: () => currentScrollLeft,
        set: (v: number) => { currentScrollLeft = v },
      },
    })

    await act(async () => {
      tableScroll.dispatchEvent(new Event('scroll'))
      await flushMicrotasks()
    })
    assert.equal(tableWrap.getAttribute('data-overflow-left'), null)
    assert.equal(tableWrap.getAttribute('data-overflow-right'), 'true')

    currentScrollLeft = 40
    await act(async () => {
      tableScroll.dispatchEvent(new Event('scroll'))
      await flushMicrotasks()
    })
    assert.equal(tableWrap.getAttribute('data-overflow-left'), 'true')
    assert.equal(tableWrap.getAttribute('data-overflow-right'), 'true')

    currentScrollLeft = 300
    await act(async () => {
      tableScroll.dispatchEvent(new Event('scroll'))
      await flushMicrotasks()
    })
    assert.equal(tableWrap.getAttribute('data-overflow-left'), 'true')
    assert.equal(tableWrap.getAttribute('data-overflow-right'), null)
  })

  it('enforces Bash copy gate and renders clickable workspace paths on Edit/Write/Read', async () => {
    const origClipboard = navigator.clipboard
    const copiedTexts: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (txt: string) => {
          copiedTexts.push(txt)
        },
      },
    })

    const diff: ToolEditDiff = {
      rows: [
        { kind: 'context', oldLine: 10, newLine: 10, text: 'context' },
        { kind: 'add', newLine: 11, text: 'added line' },
      ],
      addedLines: 1,
      removedLines: 0,
      firstChangedLine: 11,
      truncated: false,
    }
    assert.equal(firstChangedDiffLine(diff), 11)

    try {
      const { store, host } = await mountWithStore(
        e('div', null,
          e('div', { className: 'case-bash-ok' },
            e(ToolExpandedBody, {
              conversationId: 1,
              tool: {
                key: 'bash-ok',
                toolName: 'bash',
                input: { command: 'echo hi' },
                resultText: 'full output\n',
                isError: false,
                status: 'done',
              },
            }),
          ),
          e('div', { className: 'case-bash-trunc' },
            e(ToolExpandedBody, {
              conversationId: 1,
              tool: {
                key: 'bash-trunc',
                toolName: 'bash',
                input: { command: 'cat huge' },
                resultText: 'partial...',
                resultTruncation: { truncated: true, totalLines: 100, totalChars: 9999 },
                isError: false,
                status: 'done',
              },
            }),
          ),
          e(ToolExpandedBody, {
            conversationId: 1,
            tool: {
              key: 'edit-1',
              toolName: 'edit',
              input: { path: '/repo/src/app.ts' },
              presentationMeta: {
                path: '/repo/src/app.ts',
                nodeId: 'local',
                replaced: true,
                diff,
              },
              isError: false,
              status: 'done',
            },
          }),
          e(ToolExpandedBody, {
            conversationId: 1,
            tool: {
              key: 'write-outside',
              toolName: 'write',
              input: { path: '/outside/secret.txt', content: 'abc' },
              isError: false,
              status: 'done',
            },
          }),
          e(ToolExpandedBody, {
            conversationId: 1,
            tool: {
              key: 'read-offset',
              toolName: 'read',
              input: { path: 'src/index.ts', offset: 42 },
              resultText: 'code',
              isError: false,
              status: 'done',
            },
          }),
        ),
      )

      const okCopyBtn = host.querySelector('.case-bash-ok .trace-code-head button') as HTMLButtonElement | null
      const truncCopyBtn = host.querySelector('.case-bash-trunc .trace-code-head button') as HTMLButtonElement | null
      assert.ok(okCopyBtn !== null && truncCopyBtn !== null)
      assert.equal(okCopyBtn.disabled, false)
      assert.equal(truncCopyBtn.disabled, true)

      await act(async () => {
        okCopyBtn.click()
        await flushMicrotasks()
      })
      assert.deepEqual(copiedTexts, ['full output\n'])

      const pathLinks = host.querySelectorAll('button.trace-path-link')
      assert.equal(pathLinks.length, 3, 'all workspace and outside-cwd node paths (/repo/src/app.ts, /outside/secret.txt & src/index.ts) are clickable')
      assert.ok(host.textContent?.includes('/outside/secret.txt'))

      const origFetch = globalThis.fetch
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input)
        const isIndex = url.includes('src%2Findex.ts')
        const rel = isIndex ? 'src/index.ts' : 'src/app.ts'
        return new Response(new Blob(['export const a = 1\n'], { type: 'text/plain; charset=utf-8' }), {
          status: 200,
          headers: {
            'x-helmx-resolved-path': encodeURIComponent(`/repo/${rel}`),
            'x-helmx-inside-cwd': '1',
            'x-helmx-workspace-path': encodeURIComponent(rel),
          },
        })
      }) as typeof fetch
      try {
        await act(async () => {
          ;(pathLinks[0] as HTMLButtonElement).click()
          await flushMicrotasks()
        })
        assert.equal(store.getSnapshot().activeModal, null)
        assert.deepEqual(store.getSnapshot().rightStage.tabs, [
          {
            kind: 'file',
            conversationId: 1,
            path: 'src/app.ts',
            startLine: 11,
          },
        ])
        assert.equal(store.getSnapshot().rightStage.previewKey, 'file:1:src/app.ts')

        await act(async () => {
          ;(pathLinks[2] as HTMLButtonElement).click()
          await flushMicrotasks()
        })
        assert.equal(store.getSnapshot().activeModal, null)
        assert.deepEqual(store.getSnapshot().rightStage.tabs, [
          {
            kind: 'file',
            conversationId: 1,
            path: 'src/index.ts',
            startLine: 42,
          },
        ])
        assert.equal(store.getSnapshot().rightStage.previewKey, 'file:1:src/index.ts')
      } finally {
        globalThis.fetch = origFetch
      }
    } finally {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: origClipboard })
    }
  })

  it('preserves explicit ThinkingRow user expansion across settlement and sticks to bottom while streaming', async () => {
    const mounted = await mountWithStore(
      e('div', null,
        e(ThinkingRow, {
          text: 'initial reasoning',
          conversationId: 1,
          active: true,
          defaultOpen: false,
        }),
        e(ThinkingRow, {
          text: 'auto reasoning',
          conversationId: 1,
          active: true,
          defaultOpen: false,
        }),
      ),
    )
    const { store } = mounted

    const getTriggers = () => mounted.host.querySelectorAll('.trace-group > .helmx-timeline-row-container .helmx-timeline-row button.helmx-timeline-row-body')
    const getBodies = () => mounted.host.querySelectorAll('.thinking-expanded-body')

    // Active rows start expanded (userOverride === null). Collapse then re-open row 0
    // so row 0 holds explicit userOverride === true while row 1 remains untouched (null).
    assert.equal(getBodies().length, 2)
    await act(async () => {
      ;(getTriggers()[0] as HTMLElement).click()
      await flushMicrotasks()
    })
    assert.equal(getBodies().length, 1)
    await act(async () => {
      ;(getTriggers()[0] as HTMLElement).click()
      await flushMicrotasks()
    })
    assert.equal(getBodies().length, 2)

    const userOpenedBody = getBodies()[0] as HTMLDivElement
    let mockScrollTop = 0
    let mockScrollHeight = 500
    Object.defineProperties(userOpenedBody, {
      clientHeight: { configurable: true, get: () => 200 },
      scrollHeight: { configurable: true, get: () => mockScrollHeight },
      scrollTop: {
        configurable: true,
        get: () => mockScrollTop,
        set: (v: number) => { mockScrollTop = v },
      },
    })

    // Streaming appends text -> sticks to bottom
    mockScrollHeight = 700
    await mounted.rerender(
      e(HostStoreProviders, { value: store },
        e('div', null,
          e(ThinkingRow, {
            text: 'initial reasoning\nmore streaming tokens',
            conversationId: 1,
            active: true,
            defaultOpen: false,
          }),
          e(ThinkingRow, {
            text: 'auto reasoning\nmore auto tokens',
            conversationId: 1,
            active: true,
            defaultOpen: false,
          }),
        ),
      ),
    )
    await flushMicrotasks()
    assert.equal(mockScrollTop, 700, 'scrolls to bottom while stickToBottom is true')

    // User scrolls away > 24px -> pauses stick-to-bottom
    mockScrollTop = 100
    await act(async () => {
      userOpenedBody.dispatchEvent(new Event('scroll'))
      await flushMicrotasks()
    })
    mockScrollHeight = 900
    await mounted.rerender(
      e(HostStoreProviders, { value: store },
        e('div', null,
          e(ThinkingRow, {
            text: 'initial reasoning\neven more tokens',
            conversationId: 1,
            active: true,
            defaultOpen: false,
          }),
          e(ThinkingRow, {
            text: 'auto reasoning\nmore auto tokens',
            conversationId: 1,
            active: true,
            defaultOpen: false,
          }),
        ),
      ),
    )
    await flushMicrotasks()
    assert.equal(mockScrollTop, 100, 'does not yank scrollTop when user scrolled up')

    // Transition active: true -> false:
    // - first row (explicit userOverride === true) stays expanded!
    // - second row (untouched userOverride === null) auto-collapses!
    await mounted.rerender(
      e(HostStoreProviders, { value: store },
        e('div', null,
          e(ThinkingRow, {
            text: 'initial reasoning\neven more tokens',
            conversationId: 1,
            active: false,
            defaultOpen: false,
          }),
          e(ThinkingRow, {
            text: 'auto reasoning\nmore auto tokens',
            conversationId: 1,
            active: false,
            defaultOpen: false,
          }),
        ),
      ),
    )
    await flushMicrotasks()
    assert.equal(getBodies().length, 1, 'explicit user expansion preserved; untouched active thinking collapsed')
    assert.ok(getBodies()[0]?.textContent?.includes('initial reasoning'))
  })

  it('renders scroll-bottom status pill, highlights editing message, clamps long settled human text, and handles attachment-only items', async () => {
    assert.equal(shouldClampSettledHumanText('short'), false)
    assert.equal(shouldClampSettledHumanText('x'.repeat(901)), true)
    assert.equal(shouldClampSettledHumanText(Array.from({ length: 15 }, (_, i) => `l${i}`).join('\n')), true)

    const longText = Array.from({ length: 16 }, (_, i) => `Line ${i + 1}: details`).join('\n')
    const conv = makeConversation({ status: 'working', unread: true })
    const entries: ConversationEntry[] = [
      {
        kind: 'helmx.input',
        id: '10',
        createdAt: 1_700_000_001_000,
        data: { text: 'Editable target message', origin: 'human' },
      },
      {
        kind: 'helmx.input',
        id: '11',
        createdAt: 1_700_000_002_000,
        data: { text: longText, origin: 'human' },
      },
      {
        kind: 'helmx.input',
        id: '12',
        createdAt: 1_700_000_003_000,
        data: {
          text: '',
          attachments: [{ id: 'att-only', name: 'only.png', mimeType: 'image/png', size: 123 }],
          origin: 'human',
        },
      },
    ]

    const editableLatest = lastEditableHumanInput(entries)
    assert.deepEqual(editableLatest, {
      text: '',
      entryId: 12,
      attachments: [{ id: 'att-only', name: 'only.png', mimeType: 'image/png', size: 123 }],
    })

    const { host } = await mountWithStore(
      e(ConversationTimeline, {
        conversation: conv,
        detailEntries: entries,
        editingEntryId: 10,
        onRequestEdit: () => {},
      }),
      {
        conversations: [conv],
        conversationDetails: { 1: { ...conv, entries } },
      },
    )

    // Scroll timeline away from bottom (wheel up + scroll >240px from bottom) to reveal status pill
    const timelineEl = host.querySelector('.timeline-scroll') as HTMLDivElement | null
    assert.ok(timelineEl !== null)
    Object.defineProperties(timelineEl, {
      clientHeight: { configurable: true, get: () => 300 },
      scrollHeight: { configurable: true, get: () => 1200 },
      scrollTop: { configurable: true, get: () => 50, set: () => {} },
    })
    await act(async () => {
      timelineEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }))
      timelineEl.dispatchEvent(new Event('scroll'))
      await flushMicrotasks()
    })

    const pillBtn = host.querySelector('.timeline-scroll-bottom-btn')
    assert.ok(pillBtn !== null, 'scroll bottom button visible')
    assert.ok(pillBtn.classList.contains('timeline-scroll-bottom-btn--pill'), 'shows compact pill when working/unread')
    assert.ok(pillBtn.querySelector('.timeline-scroll-bottom-dot') !== null)
    assert.ok(pillBtn.querySelector('.timeline-scroll-bottom-label') !== null)

    // Editing highlight + released containment
    const editingRow = host.querySelector('.timeline-human-wrap[data-entry-id="10"]')
    assert.ok(editingRow?.querySelector('.msg-human-pill-editing') !== null)
    assert.ok(editingRow?.querySelector('.msg-editing-tag') !== null)

    // Long settled human message clamped by default, expands on click
    const longRow = host.querySelector('.timeline-human-wrap[data-entry-id="11"]')
    assert.ok(longRow?.querySelector('.msg-human-body-clamped') !== null)
    const clampBtn = longRow?.querySelector('.msg-human-clamp-btn') as HTMLButtonElement | null
    assert.ok(clampBtn !== null)
    assert.equal(clampBtn.getAttribute('aria-expanded'), 'false')
    await act(async () => {
      clampBtn.click()
      await flushMicrotasks()
    })
    assert.equal(clampBtn.getAttribute('aria-expanded'), 'true')
    assert.ok(longRow?.querySelector('.msg-human-body-clamped') === null)

    // Attachment-only human message omits empty .msg-human-pill and Copy button
    const attachOnlyRow = host.querySelector('.timeline-human-wrap[data-entry-id="12"]')
    assert.ok(attachOnlyRow !== null)
    assert.ok(attachOnlyRow.querySelector('.msg-human-pill') === null)
    assert.ok(attachOnlyRow.querySelector('.msg-attachments-wrap') !== null)
    assert.ok(attachOnlyRow.querySelector('.msg-hover-bar button[aria-label="Copy"]') === null)
  })

  it('auto-expands clamped human message on highlight and leaves queued agent collapse untouched', async () => {
    const longText = 'z'.repeat(950)
    const conv = makeConversation()
    const queuedItem: HumanInputItem = {
      kind: 'human',
      key: 'q1',
      entryId: 'q1',
      inputId: 'sub-1',
      text: Array.from({ length: 12 }, (_, i) => `Agent report line ${i}`).join('\n'),
      origin: 'agent',
      queuedMode: 'followUp',
      fallback: false,
    }
    const settledItem: HumanInputItem = {
      kind: 'human',
      key: 'h1',
      entryId: '20',
      text: longText,
      origin: 'human',
      fallback: false,
    }

    const { host } = await mountWithStore(
      e('div', null,
        e(TimelineHumanMessage, {
          item: settledItem,
          conversation: conv,
          isHighlighted: true,
          onRequestEdit: () => {},
          onForkFromHere: async () => {},
          onWithdrawQueuedEdit: async () => {},
        }),
        e(TimelineHumanMessage, {
          item: queuedItem,
          conversation: conv,
          onRequestEdit: () => {},
          onForkFromHere: async () => {},
          onWithdrawQueuedEdit: async () => {},
        }),
      ),
    )

    // Highlighted settled message expanded automatically
    const rows = host.querySelectorAll('.msg-human-row')
    assert.ok(rows[0] !== undefined)
    assert.ok(rows[0].querySelector('.msg-human-body-clamped') === null)
    assert.equal(rows[0].querySelector('.msg-human-clamp-btn')?.getAttribute('aria-expanded'), 'true')

    // Queued agent message still uses .msg-human-pill-collapsible (unchanged mechanism)
    assert.ok(rows[1] !== undefined)
    assert.ok(rows[1].querySelector('.msg-human-pill-collapsible') !== null)
    assert.ok(rows[1].querySelector('.msg-human-clamp-btn') === null)
  })

  it('renders integrated CopyButton dropdown on multi-segment AssistantTurnView and metadata Popover', async () => {
    const origClipboard = navigator.clipboard
    const copied: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text)
        },
      },
    })

    try {
      const conv = makeConversation()
      const multiTurn: AssistantTurn = {
        kind: 'assistant',
        key: 't1',
        entryIds: ['a1'],
        live: false,
        startedAt: 1_700_000_000_000,
        settledAt: 1_700_000_005_000,
        durationMs: 5000,
        model: { provider: 'openai', model: 'gpt-5', thinkingLevel: 'high' },
        segments: [
          { kind: 'text', key: 's1', text: 'First step intro' },
          { kind: 'text', key: 's2', text: 'Final answer' },
        ],
      }

      const { store, host, rerender } = await mountWithStore(
        e(AssistantTurnView, {
          turn: multiTurn,
          conversation: conv,
          onForkFromHere: async () => {},
        }),
      )

      // Single copy button (merged menu trigger), zero separate .msg-copy-all-btn
      assert.ok(host.querySelector('button.msg-copy-all-btn') === null)
      const menuTrigger = host.querySelector('.msg-ai-footer .msg-hover-bar button.helmx-copy-menu-trigger') as HTMLButtonElement | null
      assert.ok(menuTrigger !== null)
      assert.equal(menuTrigger.getAttribute('aria-haspopup'), 'menu')

      await act(async () => {
        menuTrigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
        await flushMicrotasks()
      })
      await waitForCondition(() => document.body.querySelectorAll('[role="menuitem"]').length === 2)
      const firstMenuItems = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      assert.ok(firstMenuItems[0]?.textContent?.includes('Copy final reply'))
      assert.ok(firstMenuItems[1]?.textContent?.includes('Copy full response'))

      await act(async () => {
        firstMenuItems[0]!.click()
        await flushMicrotasks()
      })
      assert.equal(copied[0], 'Final answer')
      // Radix closes the menu and returns focus to the trigger from a deferred `setTimeout(0)`; let that finish
      // before re-opening, otherwise the pending close swallows the next pointerdown and the menu never reappears.
      await flushMacrotask()

      await act(async () => {
        menuTrigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
        await flushMicrotasks()
      })
      await waitForCondition(() => document.body.querySelectorAll('[role="menuitem"]').length === 2)
      const secondMenuItems = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      await act(async () => {
        secondMenuItems[1]!.click()
        await flushMicrotasks()
      })
      assert.equal(copied[1], 'First step intro\n\nFinal answer')
      // Radix FocusScope returns focus to the closed menu's trigger from a deferred `setTimeout(0)`; flush that
      // macrotask now so the late `focusin` cannot land after the Popover opens and dismiss it as "focus outside".
      await flushMacrotask()

      const metaTrigger = host.querySelector('button.msg-meta-trigger') as HTMLButtonElement | null
      assert.ok(metaTrigger !== null)
      await act(async () => {
        metaTrigger.click()
        await flushMicrotasks()
      })

      await waitForCondition(() => document.body.querySelector('.msg-meta-popover') !== null)
      const pop = document.body.querySelector('.msg-meta-popover')
      assert.ok(pop?.textContent?.includes('openai/gpt-5'))
      assert.ok(pop?.textContent?.includes('high'))

      // Single-segment AssistantTurnView collapses back to direct one-click copy
      const singleTurn: AssistantTurn = {
        ...multiTurn,
        key: 't2',
        segments: [{ kind: 'text', key: 's1', text: 'Only reply' }],
      }
      await rerender(
        e(HostStoreProviders, { value: store },
          e(AssistantTurnView, {
            turn: singleTurn,
            conversation: conv,
            onForkFromHere: async () => {},
          }),
        ),
      )
      await flushMicrotasks()
      const directCopyBtn = host.querySelector('.msg-ai-footer .msg-hover-bar button[aria-label="Copy"]') as HTMLButtonElement | null
      assert.ok(directCopyBtn !== null)
      assert.equal(directCopyBtn.getAttribute('aria-haspopup'), null)
      await act(async () => {
        directCopyBtn.click()
        await flushMicrotasks()
      })
      assert.equal(copied[2], 'Only reply')
    } finally {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: origClipboard })
    }
  })

  it('previews Composer image thumbnail in ImageLightboxModal and enables pure-attachment sends', async () => {
    const emptyDraft: StandbyDraftState = {
      ...EMPTY_STANDBY_DRAFT,
      model: 'openai/gpt-5',
      uploaded: [
        { artifactId: 'up-1', name: 'snap.png', size: 512, mimeType: 'image/png' },
      ],
    }

    const profile: Profile = { id: 'assistant', name: 'Assistant' }
    const textareaRef = React.createRef<HTMLTextAreaElement | null>()

    const { host } = await mountWithStore(
      e('div', null,
        e(ComposerInputShell, {
          attachments: [
            {
              key: 'img-1',
              name: 'preview.png',
              size: 4096,
              icon: 'image',
              previewUrl: 'blob:local-preview',
              onRemove: () => {},
            },
          ],
          draft: {
            textareaRef,
            ariaLabel: 'Message',
            value: '',
            placeholder: 'Ask',
            onTextChange: () => {},
            onKeyUp: () => {},
            onClick: () => {},
            onKeyDown: () => {},
            onPaste: () => {},
          },
          dnd: {
            dragging: false,
            onDragEnter: () => {},
            onDragOver: () => {},
            onDragLeave: () => {},
            onDrop: () => {},
          },
          plusMenu: {
            fileInputRef: React.createRef<HTMLInputElement | null>(),
            uploadButtonLabel: 'Upload',
            onOpenFilePicker: () => {},
            onFileInputChange: () => {},
          },
          completions: {
            slashOpen: false,
            popoverQuery: '',
            slashMenuItems: [],
            onPickSlash: () => {},
            onCloseSlash: () => {},
            completionOpen: false,
            completionTrigger: '@',
            completionSnapshot: {
              hasSources: false,
              items: [],
              total: 0,
              truncated: false,
              loading: false,
              errors: [],
            },
            onPickCompletion: () => {},
            onCloseCompletion: () => {},
          },
          slots: {
            modelPicker: e('span', null, 'model'),
            sendControls: e(ComposerSendControls, {
              working: false,
              editingEntryId: null,
              sending: false,
              uploading: 0,
              envBlocker: { blocked: false, reason: null },
              text: '',
              hasAttachments: true,
              send: async () => {},
              abortTurn: async () => {},
            }),
          },
        }),
        e(StandbyComposer, {
          draftKey: 'primary:assistant',
          draft: emptyDraft,
          profile,
          modelDefaults: { defaultModel: 'openai/gpt-5', defaultThinkingLevel: 'off' },
          envError: null,
          anchored: false,
          anchoredConversation: undefined,
          runningCommand: null,
          slashPluginCommands: [],
          onRunPluginCommand: () => {},
          textareaRef: React.createRef<HTMLTextAreaElement | null>(),
          onSend: () => {},
          onAddFiles: () => {},
          onResetEnvToDefault: () => {},
        }),
      ),
      {
        profiles: [profile],
        models: [{ id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', available: true, thinkingLevels: ['off', 'high'] }],
      },
    )

    // Thumbnail preview button opens local ImageLightboxModal
    const thumbPreviewBtn = host.querySelector('button.composer-att-thumb-btn') as HTMLButtonElement | null
    assert.ok(thumbPreviewBtn !== null, 'image thumbnail preview button rendered')
    await act(async () => {
      thumbPreviewBtn.click()
      await flushMicrotasks()
    })
    assert.ok(document.body.querySelector('.image-lightbox-stage') !== null, 'composer preview opens ImageLightboxModal')

    // Both active ComposerSendControls and StandbyComposer allow empty-text send when attachments exist
    const sendBtns = host.querySelectorAll('button.btn-send')
    assert.equal(sendBtns.length, 2)
    assert.equal((sendBtns[0] as HTMLButtonElement).disabled, false)
    assert.equal((sendBtns[1] as HTMLButtonElement).disabled, false)
  })

  it('P2-3：折叠长人类消息保留可见预览区非 inert，并在内部可聚焦控件聚焦时自动展开', async () => {
    const conv = makeConversation()
    const clampedWithLink: HumanInputItem = {
      kind: 'human',
      key: 'h-focus',
      entryId: '30',
      text: `${'a'.repeat(920)}\n\n[Open Link](https://example.com/docs)`,
      origin: 'human',
      fallback: false,
    }
    const { host } = await mountWithStore(
      e(TimelineHumanMessage, {
        item: clampedWithLink,
        conversation: conv,
        onRequestEdit: () => {},
        onForkFromHere: async () => {},
        onWithdrawQueuedEdit: async () => {},
      }),
    )
    const bodyWrap = host.querySelector<HTMLElement>('.msg-human-body-wrap')
    const clampBtn = host.querySelector<HTMLButtonElement>('.msg-human-clamp-btn')
    const link = host.querySelector<HTMLAnchorElement>('.msg-human-body-wrap a')
    assert.ok(bodyWrap !== null && clampBtn !== null && link !== null)
    assert.ok(bodyWrap.classList.contains('msg-human-body-clamped'))
    assert.equal(bodyWrap.hasAttribute('inert'), false, '可见预览区不得加 inert')
    assert.equal(clampBtn.getAttribute('aria-expanded'), 'false')

    await act(async () => {
      link.focus()
      await flushMicrotasks()
    })
    assert.equal(clampBtn.getAttribute('aria-expanded'), 'true', '内部链接获得焦点时应自动展开')
    assert.equal(bodyWrap.classList.contains('msg-human-body-clamped'), false)
  })

  it('P3-1：Composer + 触发器回归 IconButton size="sm" 共享 28px 档位且保留 .composer-plus-trigger', async () => {
    const { host } = await mountWithStore(
      e(ComposerInputShell, {
        attachments: [],
        shortcuts: { panel: 'primary', active: true },
        draft: {
          textareaRef: React.createRef<HTMLTextAreaElement | null>(),
          ariaLabel: 'Draft',
          value: '',
          placeholder: 'Type…',
          onTextChange: () => {},
          onKeyUp: () => {},
          onClick: () => {},
          onKeyDown: () => {},
          onPaste: () => {},
        },
        dnd: {
          dragging: false,
          onDragEnter: () => {},
          onDragOver: () => {},
          onDragLeave: () => {},
          onDrop: () => {},
        },
        plusMenu: {
          fileInputRef: React.createRef<HTMLInputElement | null>(),
          uploadButtonLabel: 'Upload',
          onOpenFilePicker: () => {},
          onFileInputChange: () => {},
          renderSlot: () => null,
        },
        completions: {
          slashOpen: false,
          popoverQuery: '',
          slashMenuItems: [],
          onPickSlash: () => {},
          onCloseSlash: () => {},
          completionOpen: false,
          completionTrigger: '@',
          completionSnapshot: {
            hasSources: false,
            items: [],
            total: 0,
            truncated: false,
            loading: false,
            errors: [],
          },
          onPickCompletion: () => {},
          onCloseCompletion: () => {},
        },
        slots: {
          modelPicker: e('span', null, 'model'),
          sendControls: e(ComposerSendControls, {
            working: false,
            editingEntryId: null,
            sending: false,
            uploading: 0,
            envBlocker: { blocked: false, reason: null },
            text: '',
            hasAttachments: false,
            send: async () => {},
            abortTurn: async () => {},
          }),
        },
      }),
    )
    const plusBtn = host.querySelector<HTMLButtonElement>('button.composer-plus-trigger')
    assert.ok(plusBtn !== null)
    assert.equal(plusBtn.classList.contains('composer-icon-button'), false, '不再携带旧 26px 覆写类')
    assert.equal(plusBtn.classList.contains('btn-icon-sm'), true, '使用共享 IconButton size="sm" 28px 档位')
  })

  it('zooms ImageLightboxModal and FilePreviewBody images via crisp layout dimensions instead of CSS scale() bitmap stretch', async () => {
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    Object.defineProperties(HTMLElement.prototype, {
      clientWidth: { configurable: true, get: () => 1048 },
      clientHeight: { configurable: true, get: () => 648 },
    })

    try {
      const { host } = await mountWithStore(
        e('div', null,
          e(ImageLightboxModal, {
            src: 'blob:lightbox-hires',
            alt: 'Architecture HD',
            inline: true,
            onClose: () => {},
          }),
          e(FilePreviewBody, {
            name: 'chart.png',
            mime: 'image/png',
            blobUrl: 'blob:artifact-hires',
            text: null,
            textState: 'idle',
            isTextLike: false,
            markdown: false,
            view: 'rich',
            language: '',
            markdownPreviewRef: { current: null },
          }),
        ),
      )

      const lightboxImg = host.querySelector<HTMLImageElement>('img.image-lightbox-img')!
      const artifactImg = host.querySelector<HTMLImageElement>('img.preview-modal-image')!
      assert.ok(lightboxImg !== null && artifactImg !== null)

      for (const img of [lightboxImg, artifactImg]) {
        Object.defineProperties(img, {
          naturalWidth: { configurable: true, value: 2400 },
          naturalHeight: { configurable: true, value: 1200 },
        })
      }

      await act(async () => {
        lightboxImg.dispatchEvent(new Event('load'))
        artifactImg.dispatchEvent(new Event('load'))
        await flushMicrotasks()
      })

      const lightboxPlane = host.querySelector<HTMLDivElement>('.image-lightbox-stage .helmx-zoom-plane')!
      const artifactPlane = host.querySelector<HTMLDivElement>('.preview-modal-image-stage .helmx-zoom-plane')!
      assert.ok(lightboxPlane.classList.contains('helmx-zoom-plane-sized'), 'lightbox switches to layout-sized plane')
      assert.ok(artifactPlane.classList.contains('helmx-zoom-plane-sized'), 'file preview switches to layout-sized plane')
      assert.equal(lightboxPlane.style.width, '1000px')
      assert.equal(lightboxPlane.style.height, '500px')
      assert.equal(lightboxPlane.style.transform, 'translate(0px, 0px)')

      const lightboxZoomIn = host.querySelector<HTMLButtonElement>('.image-lightbox-stage button[aria-label*="Zoom in"], .image-lightbox-stage button[aria-label*="放大"]')!
      const artifactZoomIn = host.querySelector<HTMLButtonElement>('.preview-modal-image-stage button[aria-label*="Zoom in"], .preview-modal-image-stage button[aria-label*="放大"]')!
      assert.ok(lightboxZoomIn !== null && artifactZoomIn !== null)

      await act(async () => {
        lightboxZoomIn.click()
        artifactZoomIn.click()
      })

      assert.equal(lightboxPlane.style.width, '1200px', 'lightbox zoom-in expands layout width directly (1000 * 1.2)')
      assert.equal(lightboxPlane.style.height, '600px', 'lightbox zoom-in expands layout height directly (500 * 1.2)')
      assert.equal(lightboxPlane.style.transform, 'translate(0px, 0px)', 'lightbox transform keeps pure translate without scale()')
      assert.equal(artifactPlane.style.width, '1200px', 'artifact zoom-in expands layout width directly (1000 * 1.2)')
      assert.equal(artifactPlane.style.height, '600px', 'artifact zoom-in expands layout height directly (500 * 1.2)')
      assert.equal(artifactPlane.style.transform, 'translate(0px, 0px)', 'artifact transform keeps pure translate without scale()')
    } finally {
      if (origClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth)
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth
      if (origClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientHeight
    }
  })

  it('TimelineHumanMessage renders in-place .msg-human-skill-chip-inline for leading /skill:<id> tokens (single / multiple / bare), keeps agent text raw, and preserves Copy/Edit', async () => {
    const conv = makeConversation({ id: 77 })
    const openedTargets: Array<{ target: unknown; opts: unknown }> = []
    const editRequests: EditRequestTarget[] = []
    const origClipboard = navigator.clipboard
    const copiedTexts: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copiedTexts.push(text)
        },
      },
    })

    try {
      const store = makeMountedStore({
        locale: 'zh-CN',
        conversations: [conv],
        skills: [
          {
            id: 'git-commit',
            name: 'Git Commit',
            description: 'Generate commit message',
            references: [],
            source: 'data',
          },
          {
            id: 'review',
            name: 'Code Review',
            description: 'Review changes',
            references: [],
            source: 'data',
          },
        ],
      })
      store.actions.openTarget = ((target: unknown, opts: unknown) => {
        openedTargets.push({ target, opts })
      }) as typeof store.actions.openTarget

      const mounted = await mountDomRoot(
        e(
          HostStoreProviders,
          { value: store },
          e(
            'div',
            { 'data-helmx-panel': 'split' },
            e(TimelineHumanMessage, {
              item: {
                kind: 'human',
                key: 'h-skill-with-body',
                entryId: '101',
                text: '/skill:git-commit 请帮我检查 staged diff',
                origin: 'human',
                fallback: false,
              },
              conversation: conv,
              onRequestEdit: (target) => editRequests.push(target),
              onForkFromHere: async () => {},
              onWithdrawQueuedEdit: async () => {},
            }),
            e(TimelineHumanMessage, {
              item: {
                kind: 'human',
                key: 'h-skill-multi',
                entryId: '102',
                text: '/skill:git-commit /skill:review 请审查',
                origin: 'human',
                fallback: false,
              },
              conversation: conv,
              onRequestEdit: (target) => editRequests.push(target),
              onForkFromHere: async () => {},
              onWithdrawQueuedEdit: async () => {},
            }),
            e(TimelineHumanMessage, {
              item: {
                kind: 'human',
                key: 'h-skill-bare',
                entryId: '103',
                text: '/skill:git-commit',
                origin: 'human',
                fallback: false,
              },
              conversation: conv,
              onRequestEdit: (target) => editRequests.push(target),
              onForkFromHere: async () => {},
              onWithdrawQueuedEdit: async () => {},
            }),
            e(TimelineHumanMessage, {
              item: {
                kind: 'human',
                key: 'h-skill-unknown-id',
                entryId: '104',
                text: '/skill:unknown-skill do it',
                origin: 'human',
                fallback: false,
              },
              conversation: conv,
              onRequestEdit: (target) => editRequests.push(target),
              onForkFromHere: async () => {},
              onWithdrawQueuedEdit: async () => {},
            }),
            e(TimelineHumanMessage, {
              item: {
                kind: 'human',
                key: 'h-skill-mid-sentence',
                entryId: '105',
                text: '请看 /skill:git-commit',
                origin: 'human',
                fallback: false,
              },
              conversation: conv,
              onRequestEdit: (target) => editRequests.push(target),
              onForkFromHere: async () => {},
              onWithdrawQueuedEdit: async () => {},
            }),
            e(TimelineHumanMessage, {
              item: {
                kind: 'human',
                key: 'h-agent-raw',
                entryId: '106',
                text: '/skill:git-commit automated report',
                origin: 'agent',
                fallback: false,
              },
              conversation: conv,
              onRequestEdit: () => {},
              onForkFromHere: async () => {},
              onWithdrawQueuedEdit: async () => {},
            }),
          ),
        ),
      )
      mountedRoots.push(mounted)
      await flushMicrotasks()
      const { host } = mounted

      const rows = host.querySelectorAll('.msg-human-row')
      assert.equal(rows.length, 6)

      // 1. Single skill + remainder: one chip rendered in place inside the Markdown body, no chip row above
      const row1 = rows[0]!
      assert.ok(row1.querySelector('.msg-human-leading-chips') === null, 'skill chips no longer render in a chips row above the body')
      const body1 = row1.querySelector('.msg-ai-body')
      assert.ok(body1 !== null, 'renders remainder Markdown body')
      const chip1 = body1.querySelector<HTMLButtonElement>('button.msg-human-skill-chip.msg-human-skill-chip-inline')
      assert.ok(chip1 !== null, 'renders in-place .msg-human-skill-chip-inline inside .msg-ai-body')
      assert.equal(chip1.textContent?.trim(), 'Git Commit (git-commit)')
      assert.equal(chip1.title, '查看技能：/skill:git-commit')
      // Whitespace after the last chip is kept as the separator before the prose
      assert.equal(body1.textContent?.trim(), 'Git Commit (git-commit) 请帮我检查 staged diff')
      assert.ok(!body1.textContent?.includes('/skill:'), 'the raw /skill: token is replaced by the chip label')
      assert.equal(body1.textContent?.trim().endsWith('请帮我检查 staged diff'), true)

      await act(async () => {
        chip1.click()
      })
      assert.equal(openedTargets.length, 0, 'skill chip click opens preview modal instead of navigating directly')
      assert.deepEqual(store.getSnapshot().activeModal, {
        kind: 'skill-preview',
        skillId: 'git-commit',
        conversationId: 77,
      })

      // Copy & Edit remain 100% lossless (original text including the raw token)
      const copyBtn = row1.querySelector<HTMLButtonElement>('.msg-hover-bar button[aria-label*="复制"], .msg-hover-bar button[aria-label*="Copy"]')
      assert.ok(copyBtn !== null, 'copy button present')
      await act(async () => {
        copyBtn.click()
      })
      assert.equal(copiedTexts[0], '/skill:git-commit 请帮我检查 staged diff')

      const editBtn = row1.querySelector<HTMLButtonElement>('.msg-hover-bar button[aria-label*="编辑"], .msg-hover-bar button[aria-label*="Edit"]')
      assert.ok(editBtn !== null, 'edit button present')
      await act(async () => {
        editBtn.click()
      })
      assert.deepEqual(editRequests[0], {
        text: '/skill:git-commit 请帮我检查 staged diff',
        entryId: 101,
      })

      // 2. Multiple leading skills: chips in invocation order, body keeps only the task text
      const row2 = rows[1]!
      const chips2 = [...row2.querySelectorAll<HTMLButtonElement>('.msg-ai-body button.msg-human-skill-chip-inline')]
      assert.equal(chips2.length, 2)
      assert.equal(chips2[0]!.textContent?.trim(), 'Git Commit (git-commit)')
      assert.equal(chips2[0]!.title, '查看技能：/skill:git-commit')
      assert.equal(chips2[1]!.textContent?.trim(), 'Code Review (review)')
      assert.equal(chips2[1]!.title, '查看技能：/skill:review')
      assert.ok(chips2[0]!.nextElementSibling === chips2[1], 'chips are adjacent siblings (whitespace between them dropped)')
      assert.equal(row2.querySelector('.msg-ai-body')?.textContent?.trim(), 'Git Commit (git-commit)Code Review (review) 请审查')

      // 3. Bare /skill:git-commit renders a paragraph containing only the chip
      const row3 = rows[2]!
      const body3 = row3.querySelector('.msg-ai-body')
      assert.ok(body3 !== null)
      assert.equal(body3.querySelectorAll('button.msg-human-skill-chip-inline').length, 1)
      assert.equal(body3.textContent?.trim(), 'Git Commit (git-commit)')

      // 4. Unknown skill id still renders a chip labelled with the raw id
      const chip4 = rows[3]!.querySelector<HTMLButtonElement>('.msg-ai-body button.msg-human-skill-chip-inline')
      assert.ok(chip4 !== null)
      assert.equal(chip4.textContent?.trim(), 'unknown-skill')
      assert.equal(rows[3]!.querySelector('.msg-ai-body')?.textContent?.trim().endsWith('do it'), true)

      // 5. Mid-sentence /skill: is never converted (no chip, raw text kept)
      const row5 = rows[4]!
      assert.ok(row5.querySelector('button.msg-human-skill-chip-inline') === null)
      assert.equal(row5.querySelector('.msg-ai-body')?.textContent?.trim(), '请看 /skill:git-commit')

      // 6. origin='agent' never converts a leading /skill: into a chip
      const row6 = rows[5]!
      assert.ok(row6.querySelector('button.msg-human-skill-chip-inline') === null)
      assert.equal(row6.querySelector('.msg-ai-body')?.textContent?.trim(), '/skill:git-commit automated report')
    } finally {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: origClipboard })
    }
  })

  it('TimelineHumanMessage renders structured references alongside .msg-human-skill-chip, opens workspace preview and target split nav, and preserves Copy/Edit', async () => {
    const conv = makeConversation({ id: 77, cwd: '/repo' })
    const previewRequests: Array<Record<string, unknown>> = []
    const openTargetRequests: Array<{ target: unknown; opts: unknown }> = []
    const editRequests: EditRequestTarget[] = []
    const origClipboard = navigator.clipboard
    const copiedTexts: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copiedTexts.push(text)
        },
      },
    })

    try {
      const store = makeMountedStore({
        locale: 'zh-CN',
        conversations: [conv],
        skills: [
          {
            id: 'git-commit',
            name: 'Git Commit',
            description: 'Generate commit message',
            references: [],
            source: 'data',
          },
        ],
      })
      ;(store.actions as unknown as { openFilePreview: (req: Record<string, unknown>) => void }).openFilePreview = (req) => {
        previewRequests.push(req)
      }
      ;(store.actions as unknown as { openTarget: (target: unknown, opts?: unknown) => void }).openTarget = (target, opts) => {
        openTargetRequests.push({ target, opts })
      }

      const workspaceRef = {
        provider: 'core:workspace',
        id: 'src/app.ts#L10-L20',
        label: 'App Entry',
        hint: 'src/app.ts',
        icon: 'file-code',
      }
      const pluginTargetRef = {
        provider: 'plugin:docs',
        id: 'topics/overview.md',
        label: 'Vault Overview',
        hint: 'Docs · topics/overview.md',
        icon: 'book-open',
        target: 'screen:plugin:docs/library?path=topics%2Foverview.md',
      }
      const staticRef = {
        provider: 'plugin:misc',
        id: 'item-1',
        label: 'Static Ref',
      }
      const combinedText = '/skill:git-commit\n请检查改动'
      const externalText = '[Docs](https://example.com/docs)\n\nCheck online'

      const mounted = await mountDomRoot(
        e(
          HostStoreProviders,
          { value: store },
          e(
            'div',
            { 'data-helmx-panel': 'split' },
            e(TimelineHumanMessage, {
              item: {
                kind: 'human',
                key: 'h-skill-and-refs',
                entryId: '201',
                text: combinedText,
                origin: 'human',
                references: [workspaceRef, pluginTargetRef],
                fallback: false,
              },
              conversation: conv,
              onRequestEdit: (target) => editRequests.push(target),
              onForkFromHere: async () => {},
              onWithdrawQueuedEdit: async () => {},
            }),
            e(TimelineHumanMessage, {
              item: {
                kind: 'human',
                key: 'h-ref-only',
                entryId: '202',
                text: '',
                origin: 'human',
                references: [pluginTargetRef, staticRef],
                fallback: false,
              },
              conversation: conv,
              onRequestEdit: () => {},
              onForkFromHere: async () => {},
              onWithdrawQueuedEdit: async () => {},
            }),
            e(TimelineHumanMessage, {
              item: {
                kind: 'human',
                key: 'h-external',
                entryId: '203',
                text: externalText,
                origin: 'human',
                fallback: false,
              },
              conversation: conv,
              onRequestEdit: () => {},
              onForkFromHere: async () => {},
              onWithdrawQueuedEdit: async () => {},
            }),
          ),
        ),
      )
      mountedRoots.push(mounted)
      await flushMicrotasks()
      const { host } = mounted
      const rows = host.querySelectorAll('.msg-human-row')
      assert.equal(rows.length, 3)

      // 1. Reference chips stay in .msg-human-leading-chips; the leading /skill: token renders in place inside the body
      const row1 = rows[0]!
      const chipsRow = row1.querySelector('.msg-human-leading-chips')
      assert.ok(chipsRow !== null)
      assert.equal(chipsRow.querySelectorAll('.msg-human-skill-chip').length, 0, 'chips row only holds reference chips')
      const refChips = [...row1.querySelectorAll<HTMLButtonElement>('button.msg-human-file-chip')]
      assert.equal(refChips.length, 2, 'renders both reference chips')
      assert.equal(refChips[0]!.textContent?.trim(), 'App Entry')
      assert.equal(refChips[0]!.getAttribute('title'), 'App Entry — src/app.ts')
      assert.equal(refChips[1]!.textContent?.trim(), 'Vault Overview')
      assert.equal(refChips[1]!.getAttribute('title'), 'Vault Overview — Docs · topics/overview.md')
      const body1 = row1.querySelector('.msg-ai-body')
      assert.ok(body1 !== null, 'renders Markdown body')
      const skillChip = body1.querySelector<HTMLButtonElement>('button.msg-human-skill-chip-inline')
      assert.ok(skillChip !== null, 'renders in-place .msg-human-skill-chip-inline inside .msg-ai-body')
      assert.equal(skillChip.textContent?.trim(), 'Git Commit (git-commit)')
      assert.equal(body1.textContent?.trim(), 'Git Commit (git-commit)\n请检查改动')

      // Clicking core:workspace ref prefetches and calls openFilePreview with parsed line range
      const origFetch = globalThis.fetch
      globalThis.fetch = (async () =>
        new Response(new Blob(['export {}\n'], { type: 'text/plain; charset=utf-8' }), {
          status: 200,
          headers: {
            'x-helmx-resolved-path': encodeURIComponent('/repo/src/app.ts'),
            'x-helmx-inside-cwd': '1',
            'x-helmx-workspace-path': encodeURIComponent('src/app.ts'),
          },
        })) as typeof fetch
      try {
        await act(async () => {
          refChips[0]!.click()
          await flushMicrotasks()
        })
      } finally {
        globalThis.fetch = origFetch
      }
      assert.deepEqual(previewRequests[0], {
        conversationId: 77,
        path: 'src/app.ts',
        startLine: 10,
        endLine: 20,
      })

      // Clicking target-bearing ref calls openTarget(target, { split: true })
      await act(async () => {
        refChips[1]!.click()
      })
      assert.deepEqual(openTargetRequests[0], {
        target: 'screen:plugin:docs/library?path=topics%2Foverview.md',
        opts: { split: true },
      })

      const copyBtn = row1.querySelector<HTMLButtonElement>('.msg-hover-bar button[aria-label*="复制"], .msg-hover-bar button[aria-label*="Copy"]')
      assert.ok(copyBtn !== null)
      await act(async () => {
        copyBtn.click()
      })
      assert.equal(copiedTexts[0], combinedText)

      const editBtn = row1.querySelector<HTMLButtonElement>('.msg-hover-bar button[aria-label*="编辑"], .msg-hover-bar button[aria-label*="Edit"]')
      assert.ok(editBtn !== null)
      await act(async () => {
        editBtn.click()
      })
      assert.deepEqual(editRequests[0], {
        text: combinedText,
        entryId: 201,
        references: [workspaceRef, pluginTargetRef],
      })

      // 2. Reference-only message renders pill with chips, static chip for targetless ref, and no empty Markdown body
      const row2 = rows[1]!
      assert.equal(row2.querySelector('button.msg-human-file-chip')?.textContent?.trim(), 'Vault Overview')
      const staticChip = row2.querySelector<HTMLElement>('span.msg-human-file-chip-static')
      assert.ok(staticChip !== null, 'targetless reference renders static span instead of dead button')
      assert.equal(staticChip.textContent?.trim(), 'Static Ref')
      assert.equal(staticChip.getAttribute('title'), 'item-1')
      assert.ok(row2.querySelector('.msg-ai-body') === null)

      // 3. External link stays in Markdown body (never promoted to reference chip)
      const row3 = rows[2]!
      assert.ok(row3.querySelector('.msg-human-file-chip') === null)
      assert.ok(row3.querySelector('.msg-ai-body a[href="https://example.com/docs"]') !== null)
    } finally {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: origClipboard })
    }
  })
})
