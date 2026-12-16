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
  mockMatchMedia,
  mountDomRoot,
  resetHappyDom,
  waitForCondition,
  withMockClipboard,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { withFetchStub } from './helpers/fetch-stub.js'
import {
  makeConversation as makeBaseConv,
  makePlugin,
  makeSkill,
  makeTestStore,
  stubStoreActions,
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
  makeBaseConv({ id: 1, title: 'Test Conversation', cwd: '/repo', model: 'openai/gpt-5', thinkingLevel: 'off', createdAt: 1_700_000_000_000, updatedAt: 1_700_000_060_000, ...overrides })

function makeMountedStore(overrides: TestStoreOverrides = {}) {
  const conv = makeConversation()
  return makeTestStore({ locale: 'en', conversations: [conv], conversationDetails: { 1: { ...conv, entries: [] } }, ...overrides })
}

async function mountWithStore(node: React.ReactElement, overrides: TestStoreOverrides = {}) {
  const store = makeMountedStore(overrides)
  const mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, node))
  mountedRoots.push(mounted)
  await flushMicrotasks()
  return { store, ...mounted }
}

const humanRow = (item: HumanInputItem, conversation: ConversationSummary, extra: Partial<React.ComponentProps<typeof TimelineHumanMessage>> = {}) =>
  e(TimelineHumanMessage, { item, conversation, onRequestEdit: noop, onForkFromHere: asyncNoop, onWithdrawQueuedEdit: asyncNoop, ...extra })

/** 历史消息的「更多」菜单（Radix 浮层挂 document.body）；按中英文标签任一匹配菜单项。 */
const openMsgMenu = async (scope: Element) => {
  const btn = scope.querySelector<HTMLButtonElement>('.msg-more-trigger')!
  await act(async () => { btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
  await flushMicrotasks()
  await waitForCondition(() => document.body.querySelector('[role="menu"]') !== null)
}
const msgMenuItem = (...labels: string[]) =>
  [...document.body.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')].find((el) => labels.includes((el.querySelector('.helmx-dropdown-item-label')?.textContent ?? el.textContent ?? '').trim()))!
const pickMsgMenuItem = async (...labels: string[]) => { await actClick(msgMenuItem(...labels)); await flushMacrotask(0) }

function makeShellProps(overrides: Partial<React.ComponentProps<typeof ComposerInputShell>> = {}): React.ComponentProps<typeof ComposerInputShell> {
  return {
    attachments: [],
    draft: { textareaRef: React.createRef<HTMLTextAreaElement | null>(), ariaLabel: 'Message', value: '', placeholder: 'Ask', onTextChange: noop, onKeyUp: noop, onClick: noop, onKeyDown: noop, onPaste: noop },
    dnd: { dragging: false, onDragEnter: noop, onDragOver: noop, onDragLeave: noop, onDrop: noop },
    plusMenu: { fileInputRef: React.createRef<HTMLInputElement | null>(), uploadButtonLabel: 'Upload', onOpenFilePicker: noop, onFileInputChange: noop },
    completions: { slashOpen: false, popoverQuery: '', slashMenuItems: [], detectPopover: noop, onPickSlash: noop, onCloseSlash: noop, completionOpen: false, completionTrigger: '@', completionSnapshot: { hasSources: false, items: [], total: 0, truncated: false, loading: false, errors: [] }, onPickCompletion: noop, onCloseCompletion: noop },
    slots: {
      modelPicker: e('span', null, 'model'),
      sendControls: e(ComposerSendControls, { working: false, editingEntryId: null, sending: false, uploading: 0, envBlocker: { blocked: false, reason: null }, text: '', hasAttachments: false, send: asyncNoop, abortTurn: asyncNoop }),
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

  it('forks by viewport width, renders GFM tasks/lightbox/soft-wrap/table overflow, and enforces Bash copy gate + clickable tool paths', async () => {
    // 1. Fork routing: narrow <= 860px -> main pane; desktop -> split
    const origFork = conversationsApi.fork
    let isNarrow = true
    const mm = mockMatchMedia((media) => isNarrow && media.includes('860px'))
    ;(conversationsApi as unknown as { fork: typeof conversationsApi.fork }).fork = async () => makeConversation({ id: 99, title: 'Forked Thread' })
    try {
      const conv = makeConversation()
      const store = makeMountedStore({ conversations: [conv], rightTarget: null })
      const openCalls: Array<{ target: unknown; opts: unknown }> = []
      const origOpen = store.actions.openTarget
      stubStoreActions(store, {
        openTarget: ((target: unknown, opts?: unknown) => { openCalls.push({ target, opts }); origOpen(target as Parameters<typeof origOpen>[0], opts as Parameters<typeof origOpen>[1]) }) as typeof store.actions.openTarget,
      })
      let triggerFork: ((entryId: string) => Promise<void>) | undefined
      function Harness() { triggerFork = useTimelineEntryActions(conv, noop).forkFromHere; return e('div', null, 'harness') }
      const m = await mountDomRoot(e(HostStoreProviders, { value: store }, e(Harness)))
      mountedRoots.push(m)
      await flushMicrotasks()
      await act(async () => { await triggerFork?.('e1') })
      isNarrow = false
      await act(async () => { await triggerFork?.('e2') })
      assert.deepEqual(openCalls, [
        { target: { kind: 'conversation', conversationId: 99 }, opts: { split: false } },
        { target: { kind: 'conversation', conversationId: 99 }, opts: { split: true } },
      ])
    } finally {
      mm.restore()
      ;(conversationsApi as unknown as { fork: typeof conversationsApi.fork }).fork = origFork
    }

    // 2. GFM tasks, lightbox, button-in-link guard, StandardCodeBlock wrap, MarkdownTableWrap overflow
    const markdown = [
      '- [x] Completed check', '- [ ] Pending check', '',
      '![Architecture](https://example.com/arch.png)', '',
      '[![Linked Thumb](https://example.com/thumb.png)](https://example.com/target)', '',
      '| ColA | ColB | ColC |', '| --- | --- | --- |', '| 1 | 2 | 3 |',
    ].join('\n')
    const { store: mdStore, host: mdHost } = await mountWithStore(e('div', null,
      e(StandardCodeBlock, { language: 'ts', code: 'const veryLongLine = "' + 'a'.repeat(60) + '"' }),
      e(MarkdownView, { text: markdown, conversationId: 1 }),
    ))
    assert.ok(mdHost.querySelector('ul.contains-task-list') !== null)
    assert.deepEqual([...mdHost.querySelectorAll<HTMLInputElement>('li.task-list-item input[type="checkbox"]')].map((b) => b.checked), [true, false])
    const outerLink = mdHost.querySelector('a[href="https://example.com/target"]')!
    assert.ok(outerLink.querySelector('button') === null && outerLink.querySelector('img[alt="Linked Thumb"]') !== null)

    await actClick(mdHost.querySelector<HTMLButtonElement>('button.msg-md-img-btn'))
    await flushMicrotasks()
    assert.ok(document.body.querySelector('.image-lightbox-stage') !== null && mdStore.getSnapshot().activeModal === null)
    assert.equal(document.body.querySelector<HTMLAnchorElement>('a.image-lightbox-open-link')?.getAttribute('href'), 'https://example.com/arch.png')

    const wrapBtn = mdHost.querySelector<HTMLButtonElement>('button.code-block-wrap-btn')!
    const pre = mdHost.querySelector('.code-block-wrap pre')!
    assert.ok(wrapBtn.getAttribute('aria-pressed') === 'false' && !pre.classList.contains('code-block-pre-wrap'))
    await actClick(wrapBtn)
    await flushMicrotasks()
    assert.ok(wrapBtn.getAttribute('aria-pressed') === 'true' && pre.classList.contains('code-block-pre-wrap'))

    const tableWrap = mdHost.querySelector('.msg-md-table-wrap')!
    const tableScroll = mdHost.querySelector<HTMLDivElement>('.msg-md-table-scroll')!
    let scrollLeft = 0
    Object.defineProperties(tableScroll, { clientWidth: { configurable: true, get: () => 200 }, scrollWidth: { configurable: true, get: () => 500 }, scrollLeft: { configurable: true, get: () => scrollLeft, set: (v: number) => { scrollLeft = v } } })
    for (const [pos, left, right] of [[0, null, 'true'], [40, 'true', 'true'], [300, 'true', null]] as const) {
      scrollLeft = pos
      await act(async () => { tableScroll.dispatchEvent(new Event('scroll')); await flushMicrotasks() })
      assert.deepEqual([tableWrap.getAttribute('data-overflow-left'), tableWrap.getAttribute('data-overflow-right')], [left, right])
    }

    // 3. Bash copy gate + clickable Edit/Write/Read workspace paths
    const diff: ToolEditDiff = { rows: [{ kind: 'context', oldLine: 10, newLine: 10, text: 'context' }, { kind: 'add', newLine: 11, text: 'added line' }], addedLines: 1, removedLines: 0, firstChangedLine: 11, truncated: false }
    assert.equal(firstChangedDiffLine(diff), 11)
    await withMockClipboard(async ({ copied }) => {
      const { store, host } = await mountWithStore(e('div', null,
        e('div', { className: 'case-bash-ok' }, e(ToolExpandedBody, { conversationId: 1, tool: { key: 'bash-ok', toolName: 'bash', input: { command: 'echo hi' }, resultText: 'full output\n', isError: false, status: 'done' } })),
        e('div', { className: 'case-bash-trunc' }, e(ToolExpandedBody, { conversationId: 1, tool: { key: 'bash-trunc', toolName: 'bash', input: { command: 'cat huge' }, resultText: 'partial...', resultTruncation: { truncated: true, totalLines: 100, totalChars: 9999 }, isError: false, status: 'done' } })),
        e(ToolExpandedBody, { conversationId: 1, tool: { key: 'edit-1', toolName: 'edit', input: { path: '/repo/src/app.ts' }, presentationMeta: { path: '/repo/src/app.ts', nodeId: 'local', replaced: true, diff }, isError: false, status: 'done' } }),
        e(ToolExpandedBody, { conversationId: 1, tool: { key: 'write-outside', toolName: 'write', input: { path: '/outside/secret.txt', content: 'abc' }, isError: false, status: 'done' } }),
        e(ToolExpandedBody, { conversationId: 1, tool: { key: 'read-offset', toolName: 'read', input: { path: 'src/index.ts', offset: 42 }, resultText: 'code', isError: false, status: 'done' } }),
      ))
      const okBtn = host.querySelector<HTMLButtonElement>('.case-bash-ok .trace-code-head button')!
      assert.deepEqual([okBtn.disabled, host.querySelector<HTMLButtonElement>('.case-bash-trunc .trace-code-head button')!.disabled], [false, true])
      await actClick(okBtn)
      await flushMicrotasks()
      assert.deepEqual(copied, ['full output\n'])

      const pathLinks = host.querySelectorAll<HTMLButtonElement>('button.trace-path-link')
      assert.ok(pathLinks.length === 3 && host.textContent?.includes('/outside/secret.txt'))
      await withFetchStub(async (input) => {
        const rel = String(input).includes('src%2Findex.ts') ? 'src/index.ts' : 'src/app.ts'
        return new Response(new Blob(['export const a = 1\n'], { type: 'text/plain; charset=utf-8' }), {
          status: 200, headers: { 'x-helmx-resolved-path': encodeURIComponent(`/repo/${rel}`), 'x-helmx-inside-cwd': '1', 'x-helmx-workspace-path': encodeURIComponent(rel) },
        })
      }, async () => {
        await actClick(pathLinks[0])
        await flushMicrotasks()
        assert.deepEqual([store.getSnapshot().activeModal, store.getSnapshot().rightStage.tabs, store.getSnapshot().rightStage.previewKey],
          [null, [{ kind: 'file', conversationId: 1, path: 'src/app.ts', startLine: 11 }], 'file:1:src/app.ts'])
        await actClick(pathLinks[2])
        await flushMicrotasks()
        assert.deepEqual([store.getSnapshot().activeModal, store.getSnapshot().rightStage.tabs, store.getSnapshot().rightStage.previewKey],
          [null, [{ kind: 'file', conversationId: 1, path: 'src/index.ts', startLine: 42 }], 'file:1:src/index.ts'])
      })
    })
  })

  it('ThinkingRow override/stick-to-bottom, scroll-bottom pill, editing highlight, clamping/focus/highlight auto-expand, and attachment-only row', async () => {
    // ThinkingRow
    const pairUi = (t1: string, t2: string, active: boolean) =>
      e('div', null, e(ThinkingRow, { text: t1, conversationId: 1, active, defaultOpen: false }), e(ThinkingRow, { text: t2, conversationId: 1, active, defaultOpen: false }))
    const m = await mountWithStore(pairUi('initial reasoning', 'auto reasoning', true))
    const getTriggers = () => m.host.querySelectorAll('.trace-group > .helmx-timeline-row-container .helmx-timeline-row button.helmx-timeline-row-body')
    const getBodies = () => m.host.querySelectorAll('.thinking-expanded-body')
    assert.equal(getBodies().length, 2)
    await actClick(getTriggers()[0])
    await flushMicrotasks()
    assert.equal(getBodies().length, 1)
    await actClick(getTriggers()[0])
    await flushMicrotasks()
    assert.equal(getBodies().length, 2)

    const body0 = getBodies()[0] as HTMLDivElement
    let mockTop = 0
    let mockH = 500
    Object.defineProperties(body0, { clientHeight: { configurable: true, get: () => 200 }, scrollHeight: { configurable: true, get: () => mockH }, scrollTop: { configurable: true, get: () => mockTop, set: (v: number) => { mockTop = v } } })
    mockH = 700
    await m.rerender(e(HostStoreProviders, { value: m.store }, pairUi('initial reasoning\nmore streaming tokens', 'auto reasoning\nmore auto tokens', true)))
    await flushMicrotasks()
    assert.equal(mockTop, 700)
    mockTop = 100
    await act(async () => { body0.dispatchEvent(new Event('scroll')); await flushMicrotasks() })
    mockH = 900
    await m.rerender(e(HostStoreProviders, { value: m.store }, pairUi('initial reasoning\neven more tokens', 'auto reasoning\nmore auto tokens', true)))
    await flushMicrotasks()
    assert.equal(mockTop, 100)
    await m.rerender(e(HostStoreProviders, { value: m.store }, pairUi('initial reasoning\neven more tokens', 'auto reasoning\nmore auto tokens', false)))
    await flushMicrotasks()
    assert.ok(getBodies().length === 1 && getBodies()[0]?.textContent?.includes('initial reasoning'))

    // Scroll-bottom pill, editing highlight, clamping, attachment-only row
    assert.deepEqual([shouldClampSettledHumanText('short'), shouldClampSettledHumanText('x'.repeat(901)), shouldClampSettledHumanText(Array.from({ length: 15 }, (_, i) => `l${i}`).join('\n'))], [false, true, true])
    const longText = Array.from({ length: 16 }, (_, i) => `Line ${i + 1}: details`).join('\n')
    const conv = makeConversation({ status: 'working', unread: true })
    const entries: ConversationEntry[] = [
      { kind: 'helmx.input', id: '10', createdAt: 1_700_000_001_000, data: { text: 'Editable target message', origin: 'human' } },
      { kind: 'helmx.input', id: '11', createdAt: 1_700_000_002_000, data: { text: longText, origin: 'human' } },
      { kind: 'helmx.input', id: '12', createdAt: 1_700_000_003_000, data: { text: '', attachments: [{ id: 'att-only', name: 'only.png', mimeType: 'image/png', size: 123 }], origin: 'human' } },
    ]
    assert.deepEqual(lastEditableHumanInput(entries), { text: '', entryId: 12, attachments: [{ id: 'att-only', name: 'only.png', mimeType: 'image/png', size: 123 }] })

    const { host } = await mountWithStore(
      e(ConversationTimeline, { conversation: conv, detailEntries: entries, editingEntryId: 10, onRequestEdit: noop }),
      { conversations: [conv], conversationDetails: { 1: { ...conv, entries } } },
    )
    const tl = host.querySelector<HTMLDivElement>('.timeline-scroll')!
    Object.defineProperties(tl, { clientHeight: { configurable: true, get: () => 300 }, scrollHeight: { configurable: true, get: () => 1200 }, scrollTop: { configurable: true, get: () => 50, set: noop } })
    await act(async () => { tl.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true })); tl.dispatchEvent(new Event('scroll')); await flushMicrotasks() })
    const pillBtn = host.querySelector('.timeline-scroll-bottom-btn')!
    assert.ok(pillBtn.classList.contains('timeline-scroll-bottom-btn--pill') && pillBtn.querySelector('.timeline-scroll-bottom-dot') !== null && pillBtn.querySelector('.timeline-scroll-bottom-label') !== null)

    const editRow = host.querySelector('.timeline-human-wrap[data-entry-id="10"]')!
    assert.ok(editRow.querySelector('.msg-human-pill-editing') !== null && editRow.querySelector('.msg-editing-tag') !== null)
    const longRow = host.querySelector('.timeline-human-wrap[data-entry-id="11"]')!
    const clampBtn = longRow.querySelector<HTMLButtonElement>('.msg-human-clamp-btn')!
    assert.ok(longRow.querySelector('.msg-human-body-clamped') !== null && clampBtn.getAttribute('aria-expanded') === 'false')
    await actClick(clampBtn)
    await flushMicrotasks()
    assert.ok(clampBtn.getAttribute('aria-expanded') === 'true' && longRow.querySelector('.msg-human-body-clamped') === null)
    const attRow = host.querySelector('.timeline-human-wrap[data-entry-id="12"]')!
    assert.ok(attRow.querySelector('.msg-human-pill') === null && attRow.querySelector('.msg-attachments-wrap') !== null && attRow.querySelector('.msg-hover-bar button[aria-label="Copy"]') === null)

    // Highlight auto-expand, queued agent collapse preserved, focus-inside auto-expand (non-inert)
    const { host: clampHost } = await mountWithStore(e('div', null,
      humanRow({ kind: 'human', key: 'h1', entryId: '20', text: 'z'.repeat(950), origin: 'human', fallback: false }, conv, { isHighlighted: true }),
      humanRow({ kind: 'human', key: 'q1', entryId: 'q1', inputId: 'sub-1', text: Array.from({ length: 12 }, (_, i) => `Agent report line ${i}`).join('\n'), origin: 'agent', queuedMode: 'followUp', fallback: false }, conv),
      humanRow({ kind: 'human', key: 'h-focus', entryId: '30', text: `${'a'.repeat(920)}\n\n[Open Link](https://example.com/docs)`, origin: 'human', fallback: false }, conv),
    ))
    const rows = clampHost.querySelectorAll('.msg-human-row')
    assert.ok(rows[0]!.querySelector('.msg-human-body-clamped') === null && rows[0]!.querySelector('.msg-human-clamp-btn')?.getAttribute('aria-expanded') === 'true')
    assert.ok(rows[1]!.querySelector('.msg-human-pill-collapsible') !== null && rows[1]!.querySelector('.msg-human-clamp-btn') === null)
    const focusBody = rows[2]!.querySelector<HTMLElement>('.msg-human-body-wrap')!
    const focusClamp = rows[2]!.querySelector<HTMLButtonElement>('.msg-human-clamp-btn')!
    assert.ok(focusBody.classList.contains('msg-human-body-clamped') && !focusBody.hasAttribute('inert') && focusClamp.getAttribute('aria-expanded') === 'false')
    await act(async () => { rows[2]!.querySelector<HTMLAnchorElement>('.msg-human-body-wrap a')!.focus(); await flushMicrotasks() })
    assert.ok(focusClamp.getAttribute('aria-expanded') === 'true' && !focusBody.classList.contains('msg-human-body-clamped'))
  })

  it('AssistantTurnView copy dropdown/meta popover, Composer thumbnails/pure-attachment/+ button, and crisp layout zoom plane', async () => {
    await withMockClipboard(async ({ copied }) => {
      const conv = makeConversation()
      const multiTurn: AssistantTurn = {
        kind: 'assistant', key: 't1', entryIds: ['a1'], live: false, startedAt: 1_700_000_000_000, settledAt: 1_700_000_005_000, durationMs: 5000,
        model: { provider: 'openai', model: 'gpt-5', thinkingLevel: 'high' },
        segments: [{ kind: 'text', key: 's1', text: 'First step intro' }, { kind: 'text', key: 's2', text: 'Final answer' }],
      }
      // 最新轮：复制下拉与元信息浮层保持内联（历史轮收进「更多」菜单，见 timeline-message-footer.test）。
      const { store, host, rerender } = await mountWithStore(e(AssistantTurnView, { turn: multiTurn, conversation: conv, isLatestTurn: true, onForkFromHere: asyncNoop }))
      assert.ok(host.querySelector('button.msg-copy-all-btn') === null)
      const menuTrigger = host.querySelector<HTMLButtonElement>('.msg-ai-footer .msg-hover-bar button.helmx-copy-menu-trigger')!
      assert.equal(menuTrigger.getAttribute('aria-haspopup'), 'menu')

      const openCopyMenu = async () => {
        await act(async () => { menuTrigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })); await flushMicrotasks() })
        await waitForCondition(() => document.body.querySelectorAll('[role="menuitem"]').length === 2)
        return [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      }
      const firstItems = await openCopyMenu()
      assert.ok(firstItems[0]?.textContent?.includes('Copy final reply') && firstItems[1]?.textContent?.includes('Copy full response'))
      await actClick(firstItems[0])
      await flushMicrotasks()
      assert.equal(copied[0], 'Final answer')
      await flushMacrotask()
      await actClick((await openCopyMenu())[1])
      await flushMicrotasks()
      assert.equal(copied[1], 'First step intro\n\nFinal answer')
      await flushMacrotask()

      await actClick(host.querySelector<HTMLButtonElement>('button.msg-meta-trigger'))
      await waitForCondition(() => document.body.querySelector('.msg-meta-popover') !== null)
      const pop = document.body.querySelector('.msg-meta-popover')!
      assert.ok(pop.textContent?.includes('openai/gpt-5') && pop.textContent?.includes('high'))

      await rerender(e(HostStoreProviders, { value: store }, e(AssistantTurnView, { turn: { ...multiTurn, key: 't2', segments: [{ kind: 'text', key: 's1', text: 'Only reply' }] }, conversation: conv, isLatestTurn: true, onForkFromHere: asyncNoop })))
      await flushMicrotasks()
      const directCopy = host.querySelector<HTMLButtonElement>('.msg-ai-footer .msg-hover-bar button[aria-label="Copy"]')!
      assert.equal(directCopy.getAttribute('aria-haspopup'), null)
      await actClick(directCopy)
      await flushMicrotasks()
      assert.equal(copied[2], 'Only reply')
    })

    // Composer thumbnail lightbox, pure-attachment sends, and IconButton size="sm" plus trigger
    const emptyDraft: StandbyDraftState = { ...EMPTY_STANDBY_DRAFT, model: 'openai/gpt-5', uploaded: [{ artifactId: 'up-1', name: 'snap.png', size: 512, mimeType: 'image/png' }] }
    const profile: Profile = { id: 'assistant', name: 'Assistant' }
    const baseShell = makeShellProps({
      shortcuts: { panel: 'primary', active: true },
      attachments: [{ key: 'img-1', name: 'preview.png', size: 4096, icon: 'image', previewUrl: 'blob:local-preview', onRemove: noop }],
      slots: {
        modelPicker: e('span', null, 'model'),
        sendControls: e(ComposerSendControls, { working: false, editingEntryId: null, sending: false, uploading: 0, envBlocker: { blocked: false, reason: null }, text: '', hasAttachments: true, send: asyncNoop, abortTurn: asyncNoop }),
      },
    })
    const { host: cHost } = await mountWithStore(e('div', null,
      e(ComposerInputShell, { ...baseShell, plusMenu: { ...baseShell.plusMenu, renderSlot: () => null } }),
      e(StandbyComposer, {
        draftKey: 'primary:assistant', draft: emptyDraft, profile, modelDefaults: { defaultModel: 'openai/gpt-5', defaultThinkingLevel: 'off' },
        envError: null, anchored: false, anchoredConversation: undefined, runningCommand: null, slashPluginCommands: [], onRunPluginCommand: noop,
        textareaRef: React.createRef<HTMLTextAreaElement | null>(), onSend: noop, onAddFiles: noop,
      }),
    ), { profiles: [profile], models: [{ id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', available: true, thinkingLevels: ['off', 'high'] }] })

    const plusBtn = cHost.querySelector<HTMLButtonElement>('button.composer-plus-trigger')!
    assert.ok(!plusBtn.classList.contains('composer-icon-button') && plusBtn.classList.contains('btn-icon-sm'))
    await actClick(cHost.querySelector<HTMLButtonElement>('button.composer-att-thumb-btn'))
    await flushMicrotasks()
    assert.ok(document.body.querySelector('.image-lightbox-stage') !== null)
    assert.deepEqual([...cHost.querySelectorAll<HTMLButtonElement>('button.btn-send')].map((b) => b.disabled), [false, false])

    // Crisp layout zoom plane on ImageLightboxModal and FilePreviewBody
    const origW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    const origH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    Object.defineProperties(HTMLElement.prototype, { clientWidth: { configurable: true, get: () => 1048 }, clientHeight: { configurable: true, get: () => 648 } })
    try {
      const { host: zHost } = await mountWithStore(e('div', null,
        e(ImageLightboxModal, { src: 'blob:lightbox-hires', alt: 'Architecture HD', inline: true, onClose: noop }),
        e(FilePreviewBody, { name: 'chart.png', mime: 'image/png', blobUrl: 'blob:artifact-hires', text: null, textState: 'idle', isTextLike: false, markdown: false, view: 'rich', language: '', markdownPreviewRef: { current: null } }),
      ))
      const imgs = [zHost.querySelector<HTMLImageElement>('img.image-lightbox-img')!, zHost.querySelector<HTMLImageElement>('img.preview-modal-image')!]
      for (const img of imgs) Object.defineProperties(img, { naturalWidth: { configurable: true, value: 2400 }, naturalHeight: { configurable: true, value: 1200 } })
      await act(async () => { for (const img of imgs) img.dispatchEvent(new Event('load')); await flushMicrotasks() })
      const planes = [zHost.querySelector<HTMLDivElement>('.image-lightbox-stage .helmx-zoom-plane')!, zHost.querySelector<HTMLDivElement>('.preview-modal-image-stage .helmx-zoom-plane')!]
      for (const pl of planes) assert.deepEqual([pl.classList.contains('helmx-zoom-plane-sized'), pl.style.width, pl.style.height, pl.style.transform], [true, '1000px', '500px', 'translate(0px, 0px)'])
      const zoomInSel = 'button[aria-label*="Zoom in"], button[aria-label*="放大"]'
      await actClick(zHost.querySelector<HTMLButtonElement>(`.image-lightbox-stage ${zoomInSel}`))
      await actClick(zHost.querySelector<HTMLButtonElement>(`.preview-modal-image-stage ${zoomInSel}`))
      for (const pl of planes) assert.deepEqual([pl.style.width, pl.style.height, pl.style.transform], ['1200px', '600px', 'translate(0px, 0px)'])
    } finally {
      if (origW) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origW)
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth
      if (origH) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origH)
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientHeight
    }
  })

  it('TimelineHumanMessage leading /skill chips + structured references (preview, split nav, Copy/Edit preservation)', async () => {
    const conv = makeConversation({ id: 77, cwd: '/repo' })
    const previewReqs: unknown[] = []
    const openReqs: Array<{ target: unknown; opts: unknown }> = []
    const editReqs: EditRequestTarget[] = []

    await withMockClipboard(async ({ copied }) => {
      const store = makeMountedStore({
        locale: 'zh-CN', conversations: [conv],
        plugins: [makePlugin({ id: 'plugin:docs' })],
        uiContributions: [{ pluginId: 'plugin:docs', surface: 'screen', spec: { id: 'library', label: 'Docs', client: { module: 'index.tsx', export: 'Library' } } }],
        skills: [
          makeSkill({ id: 'git-commit', name: 'Git Commit', description: 'Generate commit message', source: 'data' }),
          makeSkill({ id: 'review', name: 'Code Review', description: 'Review changes', source: 'data' }),
        ],
      })
      stubStoreActions(store, {
        openFilePreview: ((req: unknown) => { previewReqs.push(req) }) as typeof store.actions.openFilePreview,
        openTarget: ((target: unknown, opts?: unknown) => { openReqs.push({ target, opts }) }) as typeof store.actions.openTarget,
      })

      const wsRef = { provider: 'core:workspace', id: 'src/app.ts#L10-L20', label: 'App Entry', hint: 'src/app.ts', icon: 'file-code' }
      const docRef = { provider: 'plugin:docs', id: 'topics/overview.md', label: 'Vault Overview', hint: 'Docs · topics/overview.md', icon: 'book-open', target: 'screen:plugin:docs/library?path=topics%2Foverview.md' }
      const staticRef = { provider: 'plugin:misc', id: 'item-1', label: 'Static Ref' }
      const combinedText = '/skill:git-commit\n请检查改动'
      const mkItem = (key: string, entryId: string, text: string, extra: Partial<HumanInputItem> = {}): HumanInputItem => ({
        kind: 'human', key, entryId, text, origin: 'human', fallback: false, ...extra,
      })
      const items: HumanInputItem[] = [
        mkItem('h-skill-with-body', '101', '/skill:git-commit 请帮我检查 staged diff'),
        mkItem('h-skill-multi', '102', '/skill:git-commit /skill:review 请审查'),
        mkItem('h-skill-bare', '103', '/skill:git-commit'),
        mkItem('h-skill-unknown-id', '104', '/skill:unknown-skill do it'),
        mkItem('h-skill-mid', '105', '请看 /skill:git-commit'),
        mkItem('h-agent-raw', '106', '/skill:git-commit automated report', { origin: 'agent' }),
        mkItem('h-skill-refs', '201', combinedText, { references: [wsRef, docRef] }),
        mkItem('h-ref-only', '202', '', { references: [docRef, staticRef] }),
        mkItem('h-external', '203', '[Docs](https://example.com/docs)\n\nCheck online'),
      ]
      const m = await mountDomRoot(e(HostStoreProviders, { value: store }, e('div', { 'data-helmx-panel': 'split' }, ...items.map((item) => humanRow(item, conv, { onRequestEdit: (t) => editReqs.push(t) })))))
      mountedRoots.push(m)
      await flushMicrotasks()

      const rows = m.host.querySelectorAll('.msg-human-row')
      assert.equal(rows.length, 9)

      // Row 0: single /skill chip + skill-preview modal + Copy/Edit raw text
      const chip0 = rows[0]!.querySelector<HTMLButtonElement>('.msg-human-leading-chips button.msg-human-skill-chip')!
      assert.deepEqual([chip0.textContent?.trim(), chip0.title, rows[0]!.querySelector('.msg-ai-body')?.textContent?.trim()], ['Git Commit (git-commit)', '查看技能：/skill:git-commit', '请帮我检查 staged diff'])
      assert.ok(rows[0]!.querySelector('.msg-ai-body .msg-human-skill-chip') === null)
      await actClick(chip0)
      assert.deepEqual([openReqs.length, store.getSnapshot().activeModal], [0, { kind: 'skill-preview', skillId: 'git-commit', conversationId: 77 }])
      await openMsgMenu(rows[0]!); await pickMsgMenuItem('复制消息', 'Copy message')
      await openMsgMenu(rows[0]!); await pickMsgMenuItem('编辑并重发', 'Edit and resend')
      assert.deepEqual([copied[0], editReqs[0]], ['/skill:git-commit 请帮我检查 staged diff', { text: '/skill:git-commit 请帮我检查 staged diff', entryId: 101 }])

      // Rows 1..5: multi, bare, unknown, mid-sentence, agent-raw
      assert.deepEqual([...rows[1]!.querySelectorAll<HTMLButtonElement>('.msg-human-leading-chips button.msg-human-skill-chip')].map((c) => [c.textContent?.trim(), c.title]),
        [['Git Commit (git-commit)', '查看技能：/skill:git-commit'], ['Code Review (review)', '查看技能：/skill:review']])
      assert.equal(rows[1]!.querySelector('.msg-ai-body')?.textContent?.trim(), '请审查')
      assert.ok(rows[2]!.querySelectorAll('.msg-human-leading-chips button.msg-human-skill-chip').length === 1 && rows[2]!.querySelector('.msg-ai-body') === null)
      assert.deepEqual([rows[3]!.querySelector('.msg-human-skill-chip')?.textContent?.trim(), rows[3]!.querySelector('.msg-ai-body')?.textContent?.trim()], ['unknown-skill', 'do it'])
      assert.ok(rows[4]!.querySelector('button.msg-human-skill-chip') === null && rows[4]!.querySelector('.msg-ai-body')?.textContent?.trim() === '请看 /skill:git-commit')
      assert.ok(rows[5]!.querySelector('button.msg-human-skill-chip') === null && rows[5]!.querySelector('.msg-ai-body')?.textContent?.trim() === '/skill:git-commit automated report')

      // Row 6: skill + structured refs (workspace file preview + target split nav + Copy/Edit)
      const chipsRow = rows[6]!.querySelector('.msg-human-leading-chips')!
      assert.equal(chipsRow.querySelector('button.msg-human-skill-chip')?.textContent?.trim(), 'Git Commit (git-commit)')
      const refChips = [...chipsRow.querySelectorAll<HTMLButtonElement>('button.msg-human-file-chip')]
      assert.deepEqual(refChips.map((c) => [c.textContent?.trim(), c.getAttribute('title')]), [['App Entry', 'App Entry — src/app.ts'], ['Vault Overview', 'Vault Overview — Docs · topics/overview.md']])
      assert.ok(rows[6]!.querySelector('.msg-ai-body .msg-human-skill-chip') === null && rows[6]!.querySelector('.msg-ai-body')?.textContent?.trim() === '请检查改动')

      await withFetchStub(async () => new Response(new Blob(['export {}\n'], { type: 'text/plain; charset=utf-8' }), {
        status: 200, headers: { 'x-helmx-resolved-path': encodeURIComponent('/repo/src/app.ts'), 'x-helmx-inside-cwd': '1', 'x-helmx-workspace-path': encodeURIComponent('src/app.ts') },
      }), async () => { await actClick(refChips[0]); await flushMicrotasks() })
      assert.deepEqual(previewReqs[0], { conversationId: 77, path: 'src/app.ts', startLine: 10, endLine: 20 })
      await actClick(refChips[1])
      assert.deepEqual(openReqs[0], { target: 'screen:plugin:docs/library?path=topics%2Foverview.md', opts: { split: true } })
      await openMsgMenu(rows[6]!); await pickMsgMenuItem('复制消息', 'Copy message')
      await openMsgMenu(rows[6]!); await pickMsgMenuItem('编辑并重发', 'Edit and resend')
      assert.deepEqual([copied[1], editReqs[1]], [combinedText, { text: combinedText, entryId: 201, references: [wsRef, docRef] }])

      // Rows 7..8: ref-only + static ref, external link unaffected
      assert.equal(rows[7]!.querySelector('button.msg-human-file-chip')?.textContent?.trim(), 'Vault Overview')
      const stChip = rows[7]!.querySelector<HTMLElement>('span.msg-human-file-chip-static')!
      assert.ok(stChip.textContent?.trim() === 'Static Ref' && stChip.getAttribute('title') === 'item-1' && rows[7]!.querySelector('.msg-ai-body') === null)
      assert.ok(rows[8]!.querySelector('.msg-human-file-chip') === null && rows[8]!.querySelector('.msg-ai-body a[href="https://example.com/docs"]') !== null)
    })
  })
})
