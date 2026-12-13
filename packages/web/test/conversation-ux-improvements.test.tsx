/**
 * DOM & helper tests covering WebUI message rendering and interaction improvements
 * across mobile and desktop: fork viewport routing, GFM tasks/lightbox, soft-wrap/tables,
 * Bash copy gate + clickable tool paths, ThinkingRow override/stick-to-bottom,
 * scroll-bottom pill/editing/clamping, AssistantTurn copy/meta, Composer thumbnails/plus,
 * zoom plane, and leading /skill + structured references.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationSummary, Profile, ToolEditDiff } from '@helmx/protocol/browser'
import {
  actClick,
  ensureHappyDom,
  flushMacrotask,
  flushMicrotasks,
  mountDomRoot,
  resetHappyDom,
  waitForCondition,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { withFetchStub } from './helpers/fetch-stub.js'
import {
  makeConversation as makeBaseConv,
  makePlugin,
  makeSkill,
  makeTestStore,
  type TestStoreOverrides,
} from './helpers/fixtures.js'
import { firstChangedDiffLine } from '../src/conversation/tool-body-model.js'
import { EMPTY_STANDBY_DRAFT, resetStandbyDrafts, type StandbyDraftState } from '../src/conversation/standby-model.js'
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
const noop = () => {}
const asyncNoop = async () => {}

const makeConversation = (overrides: Partial<ConversationSummary> = {}) =>
  makeBaseConv({
    id: 1,
    title: 'Test Conversation',
    cwd: '/repo',
    model: 'openai/gpt-5',
    thinkingLevel: 'off',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_060_000,
    ...overrides,
  })

function makeMountedStore(overrides: TestStoreOverrides = {}) {
  const conv = makeConversation()
  return makeTestStore({
    locale: 'en',
    conversations: [conv],
    conversationDetails: { 1: { ...conv, entries: [] } },
    ...overrides,
  })
}

async function mountWithStore(node: React.ReactElement, overrides: TestStoreOverrides = {}) {
  const store = makeMountedStore(overrides)
  const mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, node))
  mountedRoots.push(mounted)
  await flushMicrotasks()
  return { store, ...mounted }
}

async function withMockClipboard<T>(fn: (copied: string[]) => Promise<T>): Promise<T> {
  const orig = navigator.clipboard
  const copied: string[] = []
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => { copied.push(text) } },
  })
  try {
    return await fn(copied)
  } finally {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: orig })
  }
}

const humanRow = (
  item: HumanInputItem,
  conversation: ConversationSummary,
  extra: Partial<React.ComponentProps<typeof TimelineHumanMessage>> = {},
) =>
  e(TimelineHumanMessage, {
    item,
    conversation,
    onRequestEdit: noop,
    onForkFromHere: asyncNoop,
    onWithdrawQueuedEdit: asyncNoop,
    ...extra,
  })

function makeShellProps(
  overrides: Partial<React.ComponentProps<typeof ComposerInputShell>> = {},
): React.ComponentProps<typeof ComposerInputShell> {
  return {
    attachments: [],
    draft: {
      textareaRef: React.createRef<HTMLTextAreaElement | null>(),
      ariaLabel: 'Message',
      value: '',
      placeholder: 'Ask',
      onTextChange: noop,
      onKeyUp: noop,
      onClick: noop,
      onKeyDown: noop,
      onPaste: noop,
    },
    dnd: { dragging: false, onDragEnter: noop, onDragOver: noop, onDragLeave: noop, onDrop: noop },
    plusMenu: {
      fileInputRef: React.createRef<HTMLInputElement | null>(),
      uploadButtonLabel: 'Upload',
      onOpenFilePicker: noop,
      onFileInputChange: noop,
    },
    completions: {
      slashOpen: false,
      popoverQuery: '',
      slashMenuItems: [],
      onPickSlash: noop,
      onCloseSlash: noop,
      completionOpen: false,
      completionTrigger: '@',
      completionSnapshot: { hasSources: false, items: [], total: 0, truncated: false, loading: false, errors: [] },
      onPickCompletion: noop,
      onCloseCompletion: noop,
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
        send: asyncNoop,
        abortTurn: asyncNoop,
      }),
    },
    ...overrides,
  }
}

describe('WebUI conversation UX improvements', () => {
  afterEach(() => {
    for (const root of mountedRoots.splice(0)) root.unmount()
    resetStandbyDrafts()
    resetHappyDom()
  })

  it('forks into main pane on narrow <= 860px viewport and splits on desktop', async () => {
    const origMatchMedia = window.matchMedia
    const origFork = conversationsApi.fork
    let isNarrow = true

    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (media: string) => ({
        matches: isNarrow && media.includes('860px'),
        media,
        onchange: null,
        addListener: noop,
        removeListener: noop,
        addEventListener: noop,
        removeEventListener: noop,
        dispatchEvent: () => false,
      }),
    })
    ;(conversationsApi as unknown as { fork: typeof conversationsApi.fork }).fork = async () =>
      makeConversation({ id: 99, title: 'Forked Thread' })

    try {
      const conv = makeConversation()
      const store = makeMountedStore({ conversations: [conv], rightTarget: null })
      const openCalls: Array<{ target: unknown; opts: unknown }> = []
      const origOpenTarget = store.actions.openTarget
      ;(store.actions as unknown as { openTarget: (t: unknown, o?: unknown) => void }).openTarget = (target, opts) => {
        openCalls.push({ target, opts })
        origOpenTarget(target as Parameters<typeof origOpenTarget>[0], opts as Parameters<typeof origOpenTarget>[1])
      }

      let triggerFork: ((entryId: string) => Promise<void>) | undefined
      function Harness() {
        triggerFork = useTimelineEntryActions(conv, noop).forkFromHere
        return e('div', null, 'harness')
      }

      const mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, e(Harness)))
      mountedRoots.push(mounted)
      await flushMicrotasks()

      await act(async () => { await triggerFork?.('e1') })
      assert.deepEqual(openCalls[0], { target: { kind: 'conversation', conversationId: 99 }, opts: { split: false } })

      isNarrow = false
      await act(async () => { await triggerFork?.('e2') })
      assert.deepEqual(openCalls[1], { target: { kind: 'conversation', conversationId: 99 }, opts: { split: true } })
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

    const { store, host } = await mountWithStore(e(MarkdownView, { text: markdown, conversationId: 1 }))

    assert.ok(host.querySelector('ul.contains-task-list') !== null)
    const boxes = [...host.querySelectorAll<HTMLInputElement>('li.task-list-item input[type="checkbox"]')]
    assert.deepEqual(boxes.map((b) => b.checked), [true, false])

    const outerLink = host.querySelector('a[href="https://example.com/target"]')!
    assert.ok(outerLink !== null && outerLink.querySelector('button') === null)
    assert.ok(outerLink.querySelector('img[alt="Linked Thumb"]') !== null)

    await actClick(host.querySelector<HTMLButtonElement>('button.msg-md-img-btn'))
    await flushMicrotasks()
    assert.ok(document.body.querySelector('.image-lightbox-stage') !== null)
    assert.equal(store.getSnapshot().activeModal, null)
    assert.equal(
      document.body.querySelector<HTMLAnchorElement>('a.image-lightbox-open-link')?.getAttribute('href'),
      'https://example.com/arch.png',
    )
  })

  it('toggles soft line wrap in StandardCodeBlock and updates MarkdownTableWrap overflow attrs', async () => {
    const code = 'const veryLongLine = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"'
    const md = '| ColA | ColB | ColC |\n| --- | --- | --- |\n| 1 | 2 | 3 |'

    const { host } = await mountWithStore(e(
      'div',
      null,
      e(StandardCodeBlock, { language: 'ts', code }),
      e(MarkdownView, { text: md, conversationId: 1 }),
    ))

    const wrapBtn = host.querySelector<HTMLButtonElement>('button.code-block-wrap-btn')!
    const pre = host.querySelector('.code-block-wrap pre')!
    assert.equal(wrapBtn.getAttribute('aria-pressed'), 'false')
    assert.equal(pre.classList.contains('code-block-pre-wrap'), false)

    await actClick(wrapBtn)
    await flushMicrotasks()
    assert.equal(wrapBtn.getAttribute('aria-pressed'), 'true')
    assert.equal(pre.classList.contains('code-block-pre-wrap'), true)

    const tableWrap = host.querySelector('.msg-md-table-wrap')!
    const tableScroll = host.querySelector<HTMLDivElement>('.msg-md-table-scroll')!
    let currentScrollLeft = 0
    Object.defineProperties(tableScroll, {
      clientWidth: { configurable: true, get: () => 200 },
      scrollWidth: { configurable: true, get: () => 500 },
      scrollLeft: { configurable: true, get: () => currentScrollLeft, set: (v: number) => { currentScrollLeft = v } },
    })

    for (const [pos, left, right] of [[0, null, 'true'], [40, 'true', 'true'], [300, 'true', null]] as const) {
      currentScrollLeft = pos
      await act(async () => {
        tableScroll.dispatchEvent(new Event('scroll'))
        await flushMicrotasks()
      })
      assert.equal(tableWrap.getAttribute('data-overflow-left'), left)
      assert.equal(tableWrap.getAttribute('data-overflow-right'), right)
    }
  })

  it('enforces Bash copy gate and renders clickable workspace paths on Edit/Write/Read', async () => {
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

    await withMockClipboard(async (copiedTexts) => {
      const { store, host } = await mountWithStore(
        e(
          'div',
          null,
          e('div', { className: 'case-bash-ok' }, e(ToolExpandedBody, {
            conversationId: 1,
            tool: {
              key: 'bash-ok',
              toolName: 'bash',
              input: { command: 'echo hi' },
              resultText: 'full output\n',
              isError: false,
              status: 'done',
            },
          })),
          e('div', { className: 'case-bash-trunc' }, e(ToolExpandedBody, {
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
          })),
          e(ToolExpandedBody, {
            conversationId: 1,
            tool: {
              key: 'edit-1',
              toolName: 'edit',
              input: { path: '/repo/src/app.ts' },
              presentationMeta: { path: '/repo/src/app.ts', nodeId: 'local', replaced: true, diff },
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

      const okCopyBtn = host.querySelector<HTMLButtonElement>('.case-bash-ok .trace-code-head button')!
      const truncCopyBtn = host.querySelector<HTMLButtonElement>('.case-bash-trunc .trace-code-head button')!
      assert.equal(okCopyBtn.disabled, false)
      assert.equal(truncCopyBtn.disabled, true)

      await actClick(okCopyBtn)
      await flushMicrotasks()
      assert.deepEqual(copiedTexts, ['full output\n'])

      const pathLinks = host.querySelectorAll<HTMLButtonElement>('button.trace-path-link')
      assert.equal(pathLinks.length, 3)
      assert.ok(host.textContent?.includes('/outside/secret.txt'))

      await withFetchStub(async (input) => {
        const rel = String(input).includes('src%2Findex.ts') ? 'src/index.ts' : 'src/app.ts'
        return new Response(new Blob(['export const a = 1\n'], { type: 'text/plain; charset=utf-8' }), {
          status: 200,
          headers: {
            'x-helmx-resolved-path': encodeURIComponent(`/repo/${rel}`),
            'x-helmx-inside-cwd': '1',
            'x-helmx-workspace-path': encodeURIComponent(rel),
          },
        })
      }, async () => {
        await actClick(pathLinks[0])
        await flushMicrotasks()
        assert.equal(store.getSnapshot().activeModal, null)
        assert.deepEqual(
          store.getSnapshot().rightStage.tabs,
          [{ kind: 'file', conversationId: 1, path: 'src/app.ts', startLine: 11 }],
        )
        assert.equal(store.getSnapshot().rightStage.previewKey, 'file:1:src/app.ts')

        await actClick(pathLinks[2])
        await flushMicrotasks()
        assert.equal(store.getSnapshot().activeModal, null)
        assert.deepEqual(
          store.getSnapshot().rightStage.tabs,
          [{ kind: 'file', conversationId: 1, path: 'src/index.ts', startLine: 42 }],
        )
        assert.equal(store.getSnapshot().rightStage.previewKey, 'file:1:src/index.ts')
      })
    })
  })

  it('preserves explicit ThinkingRow user expansion across settlement and sticks to bottom while streaming', async () => {
    const pairUi = (t1: string, t2: string, active: boolean) =>
      e('div', null,
        e(ThinkingRow, { text: t1, conversationId: 1, active, defaultOpen: false }),
        e(ThinkingRow, { text: t2, conversationId: 1, active, defaultOpen: false }),
      )
    const mounted = await mountWithStore(pairUi('initial reasoning', 'auto reasoning', true))
    const { store } = mounted
    const getTriggers = () =>
      mounted.host.querySelectorAll(
        '.trace-group > .helmx-timeline-row-container .helmx-timeline-row button.helmx-timeline-row-body'
      )
    const getBodies = () => mounted.host.querySelectorAll('.thinking-expanded-body')

    assert.equal(getBodies().length, 2)
    await actClick(getTriggers()[0])
    await flushMicrotasks()
    assert.equal(getBodies().length, 1)
    await actClick(getTriggers()[0])
    await flushMicrotasks()
    assert.equal(getBodies().length, 2)

    const userOpenedBody = getBodies()[0] as HTMLDivElement
    let mockScrollTop = 0
    let mockScrollHeight = 500
    Object.defineProperties(userOpenedBody, {
      clientHeight: { configurable: true, get: () => 200 },
      scrollHeight: { configurable: true, get: () => mockScrollHeight },
      scrollTop: { configurable: true, get: () => mockScrollTop, set: (v: number) => { mockScrollTop = v } },
    })

    mockScrollHeight = 700
    await mounted.rerender(e(
      HostStoreProviders,
      { value: store },
      pairUi('initial reasoning\nmore streaming tokens', 'auto reasoning\nmore auto tokens', true),
    ))
    await flushMicrotasks()
    assert.equal(mockScrollTop, 700)

    mockScrollTop = 100
    await act(async () => {
      userOpenedBody.dispatchEvent(new Event('scroll'))
      await flushMicrotasks()
    })
    mockScrollHeight = 900
    await mounted.rerender(e(
      HostStoreProviders,
      { value: store },
      pairUi('initial reasoning\neven more tokens', 'auto reasoning\nmore auto tokens', true),
    ))
    await flushMicrotasks()
    assert.equal(mockScrollTop, 100)

    await mounted.rerender(e(
      HostStoreProviders,
      { value: store },
      pairUi('initial reasoning\neven more tokens', 'auto reasoning\nmore auto tokens', false),
    ))
    await flushMicrotasks()
    assert.equal(getBodies().length, 1)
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
      { kind: 'helmx.input', id: '11', createdAt: 1_700_000_002_000, data: { text: longText, origin: 'human' } },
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
    assert.deepEqual(lastEditableHumanInput(entries), {
      text: '',
      entryId: 12,
      attachments: [{ id: 'att-only', name: 'only.png', mimeType: 'image/png', size: 123 }],
    })

    const { host } = await mountWithStore(
      e(ConversationTimeline, { conversation: conv, detailEntries: entries, editingEntryId: 10, onRequestEdit: noop }),
      { conversations: [conv], conversationDetails: { 1: { ...conv, entries } } },
    )

    const timelineEl = host.querySelector<HTMLDivElement>('.timeline-scroll')!
    Object.defineProperties(timelineEl, {
      clientHeight: { configurable: true, get: () => 300 },
      scrollHeight: { configurable: true, get: () => 1200 },
      scrollTop: { configurable: true, get: () => 50, set: noop },
    })
    await act(async () => {
      timelineEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }))
      timelineEl.dispatchEvent(new Event('scroll'))
      await flushMicrotasks()
    })

    const pillBtn = host.querySelector('.timeline-scroll-bottom-btn')!
    assert.ok(pillBtn.classList.contains('timeline-scroll-bottom-btn--pill'))
    assert.ok(pillBtn.querySelector('.timeline-scroll-bottom-dot') !== null)
    assert.ok(pillBtn.querySelector('.timeline-scroll-bottom-label') !== null)

    const editingRow = host.querySelector('.timeline-human-wrap[data-entry-id="10"]')!
    assert.ok(editingRow.querySelector('.msg-human-pill-editing') !== null)
    assert.ok(editingRow.querySelector('.msg-editing-tag') !== null)

    const longRow = host.querySelector('.timeline-human-wrap[data-entry-id="11"]')!
    assert.ok(longRow.querySelector('.msg-human-body-clamped') !== null)
    const clampBtn = longRow.querySelector<HTMLButtonElement>('.msg-human-clamp-btn')!
    assert.equal(clampBtn.getAttribute('aria-expanded'), 'false')
    await actClick(clampBtn)
    await flushMicrotasks()
    assert.equal(clampBtn.getAttribute('aria-expanded'), 'true')
    assert.ok(longRow.querySelector('.msg-human-body-clamped') === null)

    const attachOnlyRow = host.querySelector('.timeline-human-wrap[data-entry-id="12"]')!
    assert.ok(attachOnlyRow.querySelector('.msg-human-pill') === null)
    assert.ok(attachOnlyRow.querySelector('.msg-attachments-wrap') !== null)
    assert.ok(attachOnlyRow.querySelector('.msg-hover-bar button[aria-label="Copy"]') === null)
  })

  it('auto-expands clamped human message on highlight and leaves queued agent collapse untouched', async () => {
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
      text: 'z'.repeat(950),
      origin: 'human',
      fallback: false,
    }

    const { host } = await mountWithStore(e(
      'div',
      null,
      humanRow(settledItem, conv, { isHighlighted: true }),
      humanRow(queuedItem, conv),
    ))
    const rows = host.querySelectorAll('.msg-human-row')
    assert.ok(rows[0]!.querySelector('.msg-human-body-clamped') === null)
    assert.equal(rows[0]!.querySelector('.msg-human-clamp-btn')?.getAttribute('aria-expanded'), 'true')
    assert.ok(rows[1]!.querySelector('.msg-human-pill-collapsible') !== null)
    assert.ok(rows[1]!.querySelector('.msg-human-clamp-btn') === null)
  })

  it('renders integrated CopyButton dropdown on multi-segment AssistantTurnView and metadata Popover', async () => {
    await withMockClipboard(async (copied) => {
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

      const { store, host, rerender } = await mountWithStore(e(
        AssistantTurnView,
        { turn: multiTurn, conversation: conv, onForkFromHere: asyncNoop },
      ))

      assert.ok(host.querySelector('button.msg-copy-all-btn') === null)
      const menuTrigger =
        host.querySelector<HTMLButtonElement>('.msg-ai-footer .msg-hover-bar button.helmx-copy-menu-trigger')!
      assert.equal(menuTrigger.getAttribute('aria-haspopup'), 'menu')

      const openCopyMenu = async () => {
        await act(async () => {
          menuTrigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
          await flushMicrotasks()
        })
        await waitForCondition(() => document.body.querySelectorAll('[role="menuitem"]').length === 2)
        return [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      }

      const firstItems = await openCopyMenu()
      assert.ok(firstItems[0]?.textContent?.includes('Copy final reply'))
      assert.ok(firstItems[1]?.textContent?.includes('Copy full response'))
      await actClick(firstItems[0])
      await flushMicrotasks()
      assert.equal(copied[0], 'Final answer')
      await flushMacrotask()

      const secondItems = await openCopyMenu()
      await actClick(secondItems[1])
      await flushMicrotasks()
      assert.equal(copied[1], 'First step intro\n\nFinal answer')
      await flushMacrotask()

      await actClick(host.querySelector<HTMLButtonElement>('button.msg-meta-trigger'))
      await flushMicrotasks()
      await waitForCondition(() => document.body.querySelector('.msg-meta-popover') !== null)
      const pop = document.body.querySelector('.msg-meta-popover')!
      assert.ok(pop.textContent?.includes('openai/gpt-5') && pop.textContent?.includes('high'))

      const singleTurn: AssistantTurn = {
        ...multiTurn,
        key: 't2',
        segments: [{ kind: 'text', key: 's1', text: 'Only reply' }],
      }
      await rerender(e(
        HostStoreProviders,
        { value: store },
        e(AssistantTurnView, { turn: singleTurn, conversation: conv, onForkFromHere: asyncNoop }),
      ))
      await flushMicrotasks()
      const directCopyBtn =
        host.querySelector<HTMLButtonElement>('.msg-ai-footer .msg-hover-bar button[aria-label="Copy"]')!
      assert.equal(directCopyBtn.getAttribute('aria-haspopup'), null)
      await actClick(directCopyBtn)
      await flushMicrotasks()
      assert.equal(copied[2], 'Only reply')
    })
  })

  it('previews Composer image thumbnail in ImageLightboxModal and enables pure-attachment sends', async () => {
    const emptyDraft: StandbyDraftState = {
      ...EMPTY_STANDBY_DRAFT,
      model: 'openai/gpt-5',
      uploaded: [{ artifactId: 'up-1', name: 'snap.png', size: 512, mimeType: 'image/png' }],
    }
    const profile: Profile = { id: 'assistant', name: 'Assistant' }

    const { host } = await mountWithStore(
      e(
        'div',
        null,
        e(ComposerInputShell, makeShellProps({
          attachments: [{
            key: 'img-1',
            name: 'preview.png',
            size: 4096,
            icon: 'image',
            previewUrl: 'blob:local-preview',
            onRemove: noop,
          }],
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
              send: asyncNoop,
              abortTurn: asyncNoop,
            }),
          },
        })),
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
          onRunPluginCommand: noop,
          textareaRef: React.createRef<HTMLTextAreaElement | null>(),
          onSend: noop,
          onAddFiles: noop,
          showShortcuts: true,
        }),
      ),
      {
        profiles: [profile],
        models: [{
          id: 'openai/gpt-5',
          provider: 'openai',
          modelId: 'gpt-5',
          available: true,
          thinkingLevels: ['off', 'high'],
        }],
      },
    )

    await actClick(host.querySelector<HTMLButtonElement>('button.composer-att-thumb-btn'))
    await flushMicrotasks()
    assert.ok(document.body.querySelector('.image-lightbox-stage') !== null)

    const sendBtns = [...host.querySelectorAll<HTMLButtonElement>('button.btn-send')]
    assert.deepEqual(sendBtns.map((b) => b.disabled), [false, false])
  })

  it('P2-3：折叠长人类消息保留可见预览区非 inert，并在内部可聚焦控件聚焦时自动展开', async () => {
    const clampedWithLink: HumanInputItem = {
      kind: 'human',
      key: 'h-focus',
      entryId: '30',
      text: `${'a'.repeat(920)}\n\n[Open Link](https://example.com/docs)`,
      origin: 'human',
      fallback: false,
    }
    const { host } = await mountWithStore(humanRow(clampedWithLink, makeConversation()))
    const bodyWrap = host.querySelector<HTMLElement>('.msg-human-body-wrap')!
    const clampBtn = host.querySelector<HTMLButtonElement>('.msg-human-clamp-btn')!
    const link = host.querySelector<HTMLAnchorElement>('.msg-human-body-wrap a')!
    assert.ok(bodyWrap.classList.contains('msg-human-body-clamped'))
    assert.equal(bodyWrap.hasAttribute('inert'), false)
    assert.equal(clampBtn.getAttribute('aria-expanded'), 'false')

    await act(async () => {
      link.focus()
      await flushMicrotasks()
    })
    assert.equal(clampBtn.getAttribute('aria-expanded'), 'true')
    assert.equal(bodyWrap.classList.contains('msg-human-body-clamped'), false)
  })

  it('P3-1：Composer + 触发器回归 IconButton size="sm" 共享 28px 档位且保留 .composer-plus-trigger', async () => {
    const base = makeShellProps({ shortcuts: { panel: 'primary', active: true } })
    const { host } = await mountWithStore(e(
      ComposerInputShell,
      { ...base, plusMenu: { ...base.plusMenu, renderSlot: () => null } },
    ))
    const plusBtn = host.querySelector<HTMLButtonElement>('button.composer-plus-trigger')!
    assert.equal(plusBtn.classList.contains('composer-icon-button'), false)
    assert.equal(plusBtn.classList.contains('btn-icon-sm'), true)
  })

  it('zooms ImageLightboxModal and FilePreviewBody images via crisp layout dimensions instead of CSS scale() bitmap stretch', async () => {
    const origW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    const origH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    Object.defineProperties(HTMLElement.prototype, {
      clientWidth: { configurable: true, get: () => 1048 },
      clientHeight: { configurable: true, get: () => 648 },
    })

    try {
      const { host } = await mountWithStore(
        e(
          'div',
          null,
          e(ImageLightboxModal, { src: 'blob:lightbox-hires', alt: 'Architecture HD', inline: true, onClose: noop }),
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
      for (const img of [lightboxImg, artifactImg]) {
        Object.defineProperties(
          img,
          { naturalWidth: { configurable: true, value: 2400 }, naturalHeight: { configurable: true, value: 1200 } },
        )
      }
      await act(async () => {
        lightboxImg.dispatchEvent(new Event('load'))
        artifactImg.dispatchEvent(new Event('load'))
        await flushMicrotasks()
      })

      const lightboxPlane = host.querySelector<HTMLDivElement>('.image-lightbox-stage .helmx-zoom-plane')!
      const artifactPlane = host.querySelector<HTMLDivElement>('.preview-modal-image-stage .helmx-zoom-plane')!
      for (const plane of [lightboxPlane, artifactPlane]) {
        assert.ok(plane.classList.contains('helmx-zoom-plane-sized'))
        assert.equal(plane.style.width, '1000px')
        assert.equal(plane.style.height, '500px')
        assert.equal(plane.style.transform, 'translate(0px, 0px)')
      }

      const zoomInSel = 'button[aria-label*="Zoom in"], button[aria-label*="放大"]'
      await actClick(host.querySelector<HTMLButtonElement>(`.image-lightbox-stage ${zoomInSel}`))
      await actClick(host.querySelector<HTMLButtonElement>(`.preview-modal-image-stage ${zoomInSel}`))
      for (const plane of [lightboxPlane, artifactPlane]) {
        assert.equal(plane.style.width, '1200px')
        assert.equal(plane.style.height, '600px')
        assert.equal(plane.style.transform, 'translate(0px, 0px)')
      }
    } finally {
      if (origW) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origW)
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth
      if (origH) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origH)
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientHeight
    }
  })

  it('TimelineHumanMessage renders .msg-human-skill-chip in .msg-human-leading-chips above the body for leading /skill:<id> tokens (single / multiple / bare), keeps agent text raw, and preserves Copy/Edit', async () => {
    const conv = makeConversation({ id: 77 })
    const openedTargets: Array<{ target: unknown; opts: unknown }> = []
    const editRequests: EditRequestTarget[] = []

    await withMockClipboard(async (copiedTexts) => {
      const store = makeMountedStore({
        locale: 'zh-CN',
        conversations: [conv],
        skills: [
          makeSkill({ id: 'git-commit', name: 'Git Commit', description: 'Generate commit message', source: 'data' }),
          makeSkill({ id: 'review', name: 'Code Review', description: 'Review changes', source: 'data' }),
        ],
      })
      store.actions.openTarget =
        ((
          target: unknown,
          opts: unknown,
        ) => { openedTargets.push({ target, opts }) }) as typeof store.actions.openTarget

      const items: HumanInputItem[] = [
        {
          kind: 'human',
          key: 'h-skill-with-body',
          entryId: '101',
          text: '/skill:git-commit 请帮我检查 staged diff',
          origin: 'human',
          fallback: false,
        },
        {
          kind: 'human',
          key: 'h-skill-multi',
          entryId: '102',
          text: '/skill:git-commit /skill:review 请审查',
          origin: 'human',
          fallback: false,
        },
        {
          kind: 'human',
          key: 'h-skill-bare',
          entryId: '103',
          text: '/skill:git-commit',
          origin: 'human',
          fallback: false,
        },
        {
          kind: 'human',
          key: 'h-skill-unknown-id',
          entryId: '104',
          text: '/skill:unknown-skill do it',
          origin: 'human',
          fallback: false,
        },
        {
          kind: 'human',
          key: 'h-skill-mid-sentence',
          entryId: '105',
          text: '请看 /skill:git-commit',
          origin: 'human',
          fallback: false,
        },
        {
          kind: 'human',
          key: 'h-agent-raw',
          entryId: '106',
          text: '/skill:git-commit automated report',
          origin: 'agent',
          fallback: false,
        },
      ]

      const mounted = await mountDomRoot(
        e(
          HostStoreProviders,
          { value: store },
          e(
            'div',
            { 'data-helmx-panel': 'split' },
            ...items.map((item) => humanRow(item, conv, { onRequestEdit: (t) => editRequests.push(t) })),
          ),
        ),
      )
      mountedRoots.push(mounted)
      await flushMicrotasks()

      const rows = mounted.host.querySelectorAll('.msg-human-row')
      assert.equal(rows.length, 6)

      const chip1 = rows[0]!.querySelector<HTMLButtonElement>('.msg-human-leading-chips button.msg-human-skill-chip')!
      assert.equal(chip1.textContent?.trim(), 'Git Commit (git-commit)')
      assert.equal(chip1.title, '查看技能：/skill:git-commit')
      const body1 = rows[0]!.querySelector('.msg-ai-body')!
      assert.ok(body1.querySelector('.msg-human-skill-chip') === null)
      assert.equal(body1.textContent?.trim(), '请帮我检查 staged diff')

      await actClick(chip1)
      assert.equal(openedTargets.length, 0)
      assert.deepEqual(
        store.getSnapshot().activeModal,
        { kind: 'skill-preview', skillId: 'git-commit', conversationId: 77 },
      )

      await actClick(
        rows[0]!.querySelector<HTMLButtonElement>(
          '.msg-hover-bar button[aria-label*="复制"], .msg-hover-bar button[aria-label*="Copy"]'
        )
      )
      assert.equal(copiedTexts[0], '/skill:git-commit 请帮我检查 staged diff')

      await actClick(
        rows[0]!.querySelector<HTMLButtonElement>(
          '.msg-hover-bar button[aria-label*="编辑"], .msg-hover-bar button[aria-label*="Edit"]'
        )
      )
      assert.deepEqual(editRequests[0], { text: '/skill:git-commit 请帮我检查 staged diff', entryId: 101 })

      const chips2 =
        [...rows[1]!.querySelectorAll<HTMLButtonElement>('.msg-human-leading-chips button.msg-human-skill-chip')]
      assert.deepEqual(chips2.map((c) => [c.textContent?.trim(), c.title]), [
        ['Git Commit (git-commit)', '查看技能：/skill:git-commit'],
        ['Code Review (review)', '查看技能：/skill:review'],
      ])
      assert.equal(rows[1]!.querySelector('.msg-ai-body')?.textContent?.trim(), '请审查')

      const chips3 =
        [...rows[2]!.querySelectorAll<HTMLButtonElement>('.msg-human-leading-chips button.msg-human-skill-chip')]
      assert.equal(chips3.length, 1)
      assert.equal(chips3[0]!.textContent?.trim(), 'Git Commit (git-commit)')
      assert.ok(rows[2]!.querySelector('.msg-ai-body') === null)

      assert.equal(
        rows[3]!.querySelector<HTMLButtonElement>(
          '.msg-human-leading-chips button.msg-human-skill-chip'
        )?.textContent?.trim(),
        'unknown-skill',
      )
      assert.equal(rows[3]!.querySelector('.msg-ai-body')?.textContent?.trim(), 'do it')

      assert.ok(rows[4]!.querySelector('button.msg-human-skill-chip') === null)
      assert.equal(rows[4]!.querySelector('.msg-ai-body')?.textContent?.trim(), '请看 /skill:git-commit')

      assert.ok(rows[5]!.querySelector('button.msg-human-skill-chip') === null)
      assert.equal(rows[5]!.querySelector('.msg-ai-body')?.textContent?.trim(), '/skill:git-commit automated report')
    })
  })

  it('TimelineHumanMessage renders structured references alongside .msg-human-skill-chip, opens workspace preview and target split nav, and preserves Copy/Edit', async () => {
    const conv = makeConversation({ id: 77, cwd: '/repo' })
    const previewRequests: Array<Record<string, unknown>> = []
    const openTargetRequests: Array<{ target: unknown; opts: unknown }> = []
    const editRequests: EditRequestTarget[] = []

    await withMockClipboard(async (copiedTexts) => {
      const store = makeMountedStore({
        locale: 'zh-CN',
        conversations: [conv],
        plugins: [makePlugin({ id: 'plugin:docs' })],
        uiContributions: [
          {
            pluginId: 'plugin:docs',
            surface: 'screen',
            spec: { id: 'library', label: 'Docs', client: { module: 'index.tsx', export: 'Library' } },
          },
        ],
        skills: [makeSkill({
          id: 'git-commit',
          name: 'Git Commit',
          description: 'Generate commit message',
          source: 'data',
        })],
      })
      ;(store.actions as unknown as { openFilePreview: (req: Record<string, unknown>) => void }).openFilePreview =
        (req) => { previewRequests.push(req) }
      ;(store.actions as unknown as { openTarget: (target: unknown, opts?: unknown) => void }).openTarget =
        (target, opts) => { openTargetRequests.push({ target, opts }) }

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
      const staticRef = { provider: 'plugin:misc', id: 'item-1', label: 'Static Ref' }
      const combinedText = '/skill:git-commit\n请检查改动'

      const items: HumanInputItem[] = [
        {
          kind: 'human',
          key: 'h-skill-and-refs',
          entryId: '201',
          text: combinedText,
          origin: 'human',
          references: [workspaceRef, pluginTargetRef],
          fallback: false,
        },
        {
          kind: 'human',
          key: 'h-ref-only',
          entryId: '202',
          text: '',
          origin: 'human',
          references: [pluginTargetRef, staticRef],
          fallback: false,
        },
        {
          kind: 'human',
          key: 'h-external',
          entryId: '203',
          text: '[Docs](https://example.com/docs)\n\nCheck online',
          origin: 'human',
          fallback: false,
        },
      ]

      const mounted = await mountDomRoot(
        e(
          HostStoreProviders,
          { value: store },
          e(
            'div',
            { 'data-helmx-panel': 'split' },
            ...items.map((item) => humanRow(item, conv, { onRequestEdit: (t) => editRequests.push(t) })),
          ),
        ),
      )
      mountedRoots.push(mounted)
      await flushMicrotasks()

      const rows = mounted.host.querySelectorAll('.msg-human-row')
      assert.equal(rows.length, 3)

      const chipsRow = rows[0]!.querySelector('.msg-human-leading-chips')!
      assert.equal(
        chipsRow.querySelector<HTMLButtonElement>('button.msg-human-skill-chip')?.textContent?.trim(),
        'Git Commit (git-commit)',
      )
      const refChips = [...chipsRow.querySelectorAll<HTMLButtonElement>('button.msg-human-file-chip')]
      assert.deepEqual(refChips.map((c) => [c.textContent?.trim(), c.getAttribute('title')]), [
        ['App Entry', 'App Entry — src/app.ts'],
        ['Vault Overview', 'Vault Overview — Docs · topics/overview.md'],
      ])
      const body1 = rows[0]!.querySelector('.msg-ai-body')!
      assert.ok(body1.querySelector('.msg-human-skill-chip') === null && body1.textContent?.trim() === '请检查改动')

      await withFetchStub(async () =>
        new Response(new Blob(['export {}\n'], { type: 'text/plain; charset=utf-8' }), {
          status: 200,
          headers: {
            'x-helmx-resolved-path': encodeURIComponent('/repo/src/app.ts'),
            'x-helmx-inside-cwd': '1',
            'x-helmx-workspace-path': encodeURIComponent('src/app.ts'),
          },
        }),
      async () => {
        await actClick(refChips[0])
        await flushMicrotasks()
      })
      assert.deepEqual(previewRequests[0], { conversationId: 77, path: 'src/app.ts', startLine: 10, endLine: 20 })

      await actClick(refChips[1])
      assert.deepEqual(
        openTargetRequests[0],
        { target: 'screen:plugin:docs/library?path=topics%2Foverview.md', opts: { split: true } },
      )

      await actClick(
        rows[0]!.querySelector<HTMLButtonElement>(
          '.msg-hover-bar button[aria-label*="复制"], .msg-hover-bar button[aria-label*="Copy"]'
        )
      )
      assert.equal(copiedTexts[0], combinedText)
      await actClick(
        rows[0]!.querySelector<HTMLButtonElement>(
          '.msg-hover-bar button[aria-label*="编辑"], .msg-hover-bar button[aria-label*="Edit"]'
        )
      )
      assert.deepEqual(
        editRequests[0],
        { text: combinedText, entryId: 201, references: [workspaceRef, pluginTargetRef] },
      )

      assert.equal(rows[1]!.querySelector('button.msg-human-file-chip')?.textContent?.trim(), 'Vault Overview')
      const staticChip = rows[1]!.querySelector<HTMLElement>('span.msg-human-file-chip-static')!
      assert.equal(staticChip.textContent?.trim(), 'Static Ref')
      assert.equal(staticChip.getAttribute('title'), 'item-1')
      assert.ok(rows[1]!.querySelector('.msg-ai-body') === null)

      assert.ok(rows[2]!.querySelector('.msg-human-file-chip') === null)
      assert.ok(rows[2]!.querySelector('.msg-ai-body a[href="https://example.com/docs"]') !== null)
    })
  })
})
